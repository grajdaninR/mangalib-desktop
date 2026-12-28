/* Мост к Rust-слою (Tauri) и обёртки API MangaLib. */

import { site as currentSite } from './store.js';

const T = window.__TAURI__;
export const isDesktop = !!(T && T.core && T.core.invoke);
const invoke = isDesktop ? T.core.invoke.bind(T.core) : null;

export class ApiError extends Error {
  constructor(message, status = 0, payload = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
  }
}

const API_ORIGIN = 'https://api.cdnlibs.org/api';

function pickError(res) {
  return (
    res?.error ||
    res?.data?.toast?.message ||
    res?.message ||
    res?.error_description ||
    (res?.status ? `Ошибка сервера (${res.status})` : 'Неизвестная ошибка')
  );
}

function buildBrowserUrl(path, query) {
  const url = new URL(API_ORIGIN + path);
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v == null) continue;
      if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(`${k}[]`, x));
      else url.searchParams.append(k, v);
    }
  }
  return url;
}

/**
 * Выполняет запрос к API. В десктопном приложении идёт через Rust
 * (без CORS, с токеном и автообновлением), в браузере — напрямую (для отладки).
 * `site` — id сайта сети (по умолчанию текущий), попадает в заголовок Site-Id.
 */
export async function api(method, path, { query, body, site: siteId } = {}) {
  const site = Number(siteId) || currentSite.current || 1;
  let res;
  if (invoke) {
    res = await invoke('api_request', { method, path, query: query ?? null, body: body ?? null, siteId: site });
  } else {
    const r = await fetch(buildBrowserUrl(path, query), {
      method,
      headers: { 'Site-Id': String(site), Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    res = await r.json().catch(() => ({}));
    res.ok = r.ok;
    res.status = r.status;
  }
  if (!res || res.ok === false) throw new ApiError(pickError(res), res?.status ?? 0, res);
  return res;
}

export const get = (path, query, site) => api('GET', path, { query, site });
export const post = (path, body, query, site) => api('POST', path, { body, query, site });

// ---------------------------------------------------------------------------
// Авторизация
// ---------------------------------------------------------------------------

export const CANCELLED = '__cancelled__';

export async function authStatus() {
  if (!invoke) return { authorized: false };
  return invoke('auth_status');
}

/** Открывает окно входа SocialLIB и ждёт результата. */
export async function login() {
  try {
    return await invoke('auth_login');
  } catch (e) {
    if (typeof e === 'string' && e.includes('cancelled')) return { cancelled: true };
    throw new ApiError(typeof e === 'string' ? e : e?.message || String(e));
  }
}

export async function logout() {
  if (!invoke) return { authorized: false };
  return invoke('auth_logout');
}

export function onAuthChanged(handler) {
  if (!T || !T.event || !T.event.listen) return Promise.resolve(() => {});
  return T.event.listen('auth:changed', (ev) => handler(ev.payload));
}

export function openExternal(url) {
  if (invoke) invoke('open_external', { url });
  else window.open(url, '_blank', 'noopener');
}

export async function toggleFullscreen() {
  if (!T || !T.window) return;
  const win = T.window.getCurrentWindow();
  const flag = await win.isFullscreen();
  await win.setFullscreen(!flag);
}

// ---------------------------------------------------------------------------
// Закладки сайта («Читаю», «В планах», …) — папки пользователя
// ---------------------------------------------------------------------------

const MANGA_SITE_ID = 1;

let foldersPromise = null;
let foldersSite = 0;

/** Папки закладок пользователя. Требуют авторизации. Счётчики в папках зависят от сайта (Site-Id). */
export async function getFolders(force = false, siteId) {
  const site = Number(siteId) || currentSite.current || 1;
  if (!force && foldersPromise && foldersSite === site) return foldersPromise;
  foldersSite = site;
  const p = get('/auth/me', null, site)
    .then((me) => get(`/bookmarks/folder/${me.data.id}`, null, site))
    .then((r) => (Array.isArray(r.data) ? r.data : []))
    .catch((e) => {
      if (foldersPromise === p) foldersPromise = null;
      throw e;
    });
  foldersPromise = p;
  return p;
}

export function invalidateFolders() {
  foldersPromise = null;
}

export const READING_FOLDER_ID = 1;

/** Папки, в которых есть смысл для данного сайта (site_ids включает id сайта). */
export const foldersForSite = (folders, siteId) => (folders || []).filter((f) => !f.site_ids || f.site_ids.includes(Number(siteId)));

/** Текущая закладка пользователя для тайтла (или null). */
export const getBookmark = (slugUrl, site) =>
  get(`/manga/${encodeURIComponent(slugUrl)}/bookmark`, null, site).then((r) => r.data || null);

/**
 * Создаёт/обновляет закладку.
 * status — id папки; itemId/progress/itemNumber — позиция чтения (необязательно).
 */
export const setBookmark = ({ mediaSlug, status, itemId = null, progress = null, itemNumber = null, site }) =>
  post(
    '/bookmarks',
    {
      media_type: 'manga',
      media_slug: mediaSlug,
      bookmark: {
        status,
        ...(itemId != null ? { item_id: itemId, progress } : {}),
      },
      meta: itemNumber != null ? { item_number: itemNumber } : {},
    },
    null,
    site
  ).then((r) => r.data);

export const removeBookmark = (id, site) => api('DELETE', `/bookmarks/${encodeURIComponent(id)}`, { body: { media_type: 'manga' }, site });

/** Тайтлы из папки закладок (постранично) для сайта. */
export const getFolderItems = (folderId, page = 1, sortBy = 'last_chapter_at', site) =>
  get(
    '/manga',
    {
      'bookmarks': [folderId],
      'site_id': [Number(site) || currentSite.current || 1],
      page,
      sort_by: sortBy,
      sort_type: sortBy === 'name' ? 'asc' : 'desc',
      fields: ['rate', 'rate_avg', 'userBookmark'],
    },
    site
  );

// ---------------------------------------------------------------------------
// Уведомления о новых главах
// ---------------------------------------------------------------------------

/**
 * Лента уведомлений. read: unread | read | all
 */
export const getNotifications = ({ type = 'chapter', read = 'unread', page = 1 } = {}) =>
  get('/notifications', { notification_type: type, read_type: read, sort_by: 'created_at', sort_type: 'desc', page });

export const getNotificationsCount = () => get('/notifications/count').then((r) => r.data || {});

export const markNotificationRead = (id) => api('PUT', `/notifications/${encodeURIComponent(id)}`);

export const markAllNotificationsRead = (type = 'chapter') =>
  api('PUT', '/notifications/bulk', { body: { notification_type: type } });

export function notifyNotificationsChanged() {
  document.dispatchEvent(new CustomEvent('ml:notifications'));
}

// ---------------------------------------------------------------------------
// Скачивание глав для офлайн-чтения (Rust-слой)
// ---------------------------------------------------------------------------

const invokeRaw = isDesktop ? T.core.invoke.bind(T.core) : null;

/** Запускает скачивание глав. chapters: [{id, volume, number, branch_id, name, index, team}] */
export const downloadStart = (p) => invokeRaw('download_start', p);
export const downloadCancel = (slug) => invokeRaw('download_cancel', { slug });
export const downloadActive = () => invokeRaw('download_active');
export const downloadList = () => invokeRaw('download_list');
export const downloadManifest = (slug) => invokeRaw('download_manifest', { slug });
export const downloadRead = (slug, chapterId) => invokeRaw('download_read', { slug, chapterId });
/** Байты файла (страницы/обложки); пустой ArrayBuffer = файла нет. */
export const downloadFile = (slug, file, chapterId = null) => invokeRaw('download_file', { slug, chapterId, file });
export const downloadRemove = (slug, chapterIds = null) => invokeRaw('download_remove', { slug, chapterIds });
export const onDownloadEvent = (name, handler) =>
  T && T.event ? T.event.listen(name, (ev) => handler(ev.payload)) : Promise.resolve(() => {});

export function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} Б`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(0)} КБ`;
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} МБ`;
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} ГБ`;
}

// ---------------------------------------------------------------------------
// Константы (жанры, типы, серверы картинок и т.д.)
// ---------------------------------------------------------------------------

const CONST_FIELDS = [
  'imageServers', 'genres', 'types', 'status', 'scanlateStatus',
  'ageRestriction', 'mediaCountry', 'contentMarking', 'format',
];

const FALLBACK_SERVERS = {
  1: { main: 'https://img2.imglib.info', secondary: 'https://img3.cdnrulib.link', compress: 'https://img3.cdnlibs.org' },
  2: { main: 'https://img2.hentaicdn.org', secondary: 'https://img2.hentaicdn.org', compress: 'https://img3.hentaicdn.org' },
  3: { main: 'https://img2.imglib.info', secondary: 'https://img3.cdnrulib.link', compress: 'https://img3.cdnlibs.org' },
  4: { main: 'https://img2h.hentaicdn.org', secondary: 'https://img2h.hentaicdn.org', compress: 'https://img3h.hentaicdn.org' },
};

const constantsCache = new Map();

/** Константы (жанры, типы, серверы картинок…) для сайта сети. */
export function getConstants(siteId = currentSite.current, force = false) {
  const site = Number(siteId) || 1;
  if (force) constantsCache.delete(site);
  if (constantsCache.has(site)) return constantsCache.get(site);
  const p = get('/constants', { fields: CONST_FIELDS }, site)
    .then((r) => {
      const data = r.data || {};
      // Оставляем только то, что относится к выбранному сайту
      const ours = (list) => (Array.isArray(list) ? list.filter((x) => !x.site_ids || x.site_ids.includes(site)) : []);
      return {
        site,
        raw: data,
        imageServers: data.imageServers || [],
        genres: ours(data.genres),
        types: ours(data.types).filter((t) => t.id && (!t.site_ids || t.site_ids.includes(site))),
        status: ours(data.status),
        scanlateStatus: ours(data.scanlateStatus),
        ageRestriction: ours(data.ageRestriction),
        mediaCountry: ours(data.mediaCountry),
        contentMarking: data.contentMarking || [],
        format: ours(data.format),
      };
    })
    .catch((e) => {
      constantsCache.delete(site);
      throw e;
    });
  constantsCache.set(site, p);
  return p;
}

export function invalidateConstants() {
  constantsCache.clear();
}

export function imageServer(constants, kind) {
  const list = (constants?.imageServers || []).filter((s) => !s.site_ids || s.site_ids.includes(constants.site));
  const found = list.find((s) => s.id === kind)?.url;
  if (found) return found;
  const fb = FALLBACK_SERVERS[constants?.site] || FALLBACK_SERVERS[1];
  return fb[kind] || fb.main;
}

/**
 * Полный URL страницы главы.
 * Внутренние страницы (`external: 0`) приходят путём относительно сервера картинок:
 * "//manga/<slug>/chapters/<id>/<file>" -> "https://img2.imglib.info//manga/...".
 */
export function pageUrl(page, serverUrl, site = 1) {
  if (!page) return '';
  const u = String(page.url || page.image || '');
  if (!u) return '';
  if (/^https?:\/\//i.test(u)) return u;
  if (page.external && /^\/\/[a-z0-9.-]+\.[a-z]{2,}(\/|$)/i.test(u)) return `https:${u}`;
  const fb = FALLBACK_SERVERS[Number(site)] || FALLBACK_SERVERS[1];
  return `${serverUrl || fb.main}${u}`;
}
