/* Точка входа: маршрутизация, верхняя панель, авторизация. */

import * as store from './store.js';
import { authStatus, login, logout, onAuthChanged, get, openExternal, isDesktop, getNotificationsCount, invalidateConstants, getNotifications, markNotificationRead, markAllNotificationsRead, notifyNotificationsChanged } from './api.js';
import { esc, icon, toast, errorBox, bindActions, emptyBox } from './ui.js';
import { installGlobalActions } from './components.js';
import * as home from './views/home.js';
import * as catalog from './views/catalog.js';
import * as title from './views/title.js';
import * as reader from './views/reader.js';
import * as library from './views/library.js';
import * as bookmarks from './views/bookmarks.js';
import * as notifications from './views/notifications.js';
import * as downloadsView from './views/downloads.js';
import { notifRowHtml } from './views/notifications.js';
import { initDownloads } from './downloads.js';

const view = document.getElementById('view');
const topbar = document.getElementById('topbar');

const ROUTES = [
  { re: /^\/?$/, view: home },
  { re: /^\/catalog\/?$/, view: catalog },
  { re: /^\/bookmarks\/?$/, view: bookmarks },
  { re: /^\/notifications\/?$/, view: notifications },
  { re: /^\/downloads\/?$/, view: downloadsView },
  { re: /^\/manga\/([^/]+)\/?$/, view: title },
  { re: /^\/read\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)\/?$/, view: reader },
  { re: /^\/library\/?$/, view: library },
];

let cleanup = null;

function parseHash() {
  const raw = (location.hash || '').replace(/^#/, '') || '/';
  const [path, qs] = raw.split('?');
  const query = Object.fromEntries(new URLSearchParams(qs || ''));
  return { path: path.startsWith('/') ? path : '/' + path, query };
}

async function navigate() {
  const { path, query } = parseHash();
  let route = null;
  let params = [];
  for (const r of ROUTES) {
    const m = path.match(r.re);
    if (m) {
      route = r;
      params = m.slice(1);
      break;
    }
  }
  if (cleanup) {
    try {
      cleanup();
    } catch {
      /* игнорируем */
    }
    cleanup = null;
  }
  if (!route || route.view !== reader) window.scrollTo(0, 0);
  renderNav(path);
  syncSearch(query);

  if (!route) {
    view.innerHTML = `<div class="container">${errorBox(new Error('Страница не найдена'), 'На главную')}</div>`;
    bindActions(view, { retry: () => (location.hash = '#/') });
    return;
  }
  try {
    cleanup = (await route.view.mount(view, params, query)) || null;
  } catch (e) {
    view.innerHTML = `<div class="container">${errorBox(e)}</div>`;
    bindActions(view, { retry: () => navigate() });
  }
}

// ---------------------------------------------------------------------------
// Верхняя панель
// ---------------------------------------------------------------------------

function renderTopbar() {
  topbar.innerHTML = `
    <a class="brand" href="#/"><span class="brand__mark">${icon('book')}</span><span class="brand__text" id="brand-text">Manga<b>Lib</b></span></a>
    <nav class="nav">
      <a href="#/" data-nav="/">${icon('home', 'icon--sm')} Главная</a>
      <a href="#/catalog" data-nav="/catalog">${icon('grid', 'icon--sm')} Каталог</a>
      <a href="#/bookmarks" data-nav="/bookmarks">${icon('bookmark', 'icon--sm')} Закладки</a>
      <a href="#/library" data-nav="/library">${icon('book', 'icon--sm')} Библиотека</a>
    </nav>
    <div class="site" id="site-switch"></div>
    <form class="search" id="search" role="search">
      ${icon('search')}
      <input id="search-input" type="search" placeholder="Поиск манги, манхвы, маньи…" autocomplete="off" spellcheck="false">
      <button type="button" class="search__clear" data-action="clear-search" title="Очистить">${icon('x', 'icon--sm')}</button>
    </form>
    <div class="topbar__spacer"></div>
    <div class="topbar__actions" id="auth-area"></div>`;

  const form = topbar.querySelector('#search');
  const input = topbar.querySelector('#search-input');
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const q = input.value.trim();
    if (q) location.hash = `#/catalog?q=${encodeURIComponent(q)}`;
  });
  input.addEventListener('input', () => form.classList.toggle('has-value', !!input.value));

  bindActions(topbar, {
    'clear-search': () => {
      input.value = '';
      form.classList.remove('has-value');
      input.focus();
    },
    login: () => doLogin(),
    logout: () => doLogout(),
    notifications: () => toggleNotifPop(),
    'notif-close': () => closeNotifPop(),
    'notif-refresh': () => loadNotifPop(true),
    'notif-read-all': () => markAllRead(),
    'notif-open-all': () => {
      closeNotifPop();
      location.hash = '#/notifications';
    },
    'notif-mode': (el) => {
      notifCache.read = el.dataset.read === 'all' ? 'all' : 'unread';
      loadNotifPop(true);
    },
    'user-menu': () => {
      closeNotifPop();
      topbar.querySelector('#user-menu')?.classList.toggle('is-open');
    },
    'site-menu': () => topbar.querySelector('#site-menu')?.classList.toggle('is-open'),
    'site-set': (el) => {
      store.setSite(el.dataset.id);
      invalidateConstants();
      renderSiteSwitch();
      topbar.querySelector('#site-menu')?.classList.remove('is-open');
      if (parseHash().path === '/') navigate();
      else location.hash = '#/';
    },
    profile: () => {
      const u = store.user.data;
      if (u?.username) openExternal(`https://mangalib.me/ru/user/${encodeURIComponent(u.username)}`);
    },
  });
  document.addEventListener('click', (ev) => {
    if (!ev.target.closest('.user')) topbar.querySelector('#user-menu')?.classList.remove('is-open');
    if (!ev.target.closest('.site')) topbar.querySelector('#site-menu')?.classList.remove('is-open');
    if (!ev.target.closest('.pop-wrap')) closeNotifPop();
  });
  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') closeNotifPop();
  });
  renderAuthArea();
  renderSiteSwitch();
}

function renderSiteSwitch() {
  const el = topbar.querySelector('#site-switch');
  if (!el) return;
  const cur = store.siteById(store.site.current);
  const brand = topbar.querySelector('#brand-text');
  if (brand) brand.innerHTML = `${esc(cur.name.replace(/Lib$/, ''))}<b>Lib</b>`;
  el.innerHTML = `<button class="sitebtn" data-action="site-menu" title="Сайт сети SocialLIB">
      <span class="dot" style="background:${cur.color};color:${cur.color}"></span>${esc(cur.name)} ${icon('chevronDown', 'icon--sm')}
    </button>
    <div class="menu" id="site-menu">
      <div class="menu__hint">Сайт</div>
      ${store.SITES.map(
        (x) =>
          `<button class="menu__item" data-action="site-set" data-id="${x.id}"><span class="dot" style="background:${x.color}"></span>${esc(x.name)}${x.isText ? '<span class="faint" style="margin-left:auto;font-size:11px">ранобе</span>' : ''}${x.id === cur.id ? `<span class="menu__check">${icon('check', 'icon--sm')}</span>` : ''}</button>`
      ).join('')}
    </div>`;
}

function renderNav(path) {
  topbar.querySelectorAll('[data-nav]').forEach((a) => {
    const base = a.dataset.nav;
    a.classList.toggle('is-active', base === '/' ? path === '/' : path.startsWith(base));
  });
}

function syncSearch(query) {
  const input = topbar.querySelector('#search-input');
  const form = topbar.querySelector('#search');
  if (!input) return;
  const q = parseHash().path.startsWith('/catalog') ? query.q || '' : '';
  if (input.value !== q) input.value = q;
  form.classList.toggle('has-value', !!q);
}

function renderAuthArea() {
  const area = topbar.querySelector('#auth-area');
  if (!area) return;
  const u = store.user.data;
  if (u) {
    const avatar = u.avatar?.url || '';
    area.innerHTML = `<div class="pop-wrap">${bellHtml()}<div class="notifpop hidden" id="notifpop"></div></div><div class="user">
      <button class="user__btn" data-action="user-menu">
        ${avatar ? `<img class="user__avatar" src="${esc(avatar)}" alt="">` : `<span class="user__avatar">${icon('user', 'icon--sm')}</span>`}
        ${u.premium?.enabled ? `<span class="user__premium">PRO</span>` : ''}
        <span class="user__name">${esc(u.username || 'Профиль')}</span>
        ${icon('chevronDown', 'icon--sm')}
      </button>
      <div class="menu" id="user-menu">
        <button class="menu__item" data-action="profile">${icon('user', 'icon--sm')} Профиль на сайте</button>
        <div class="menu__sep"></div>
        <button class="menu__item menu__item--danger" data-action="logout">${icon('logout', 'icon--sm')} Выйти</button>
      </div>
    </div>`;
  } else {
    area.innerHTML = `<button class="btn btn--primary" data-action="login" id="login-btn">${icon('login', 'icon--sm')} Войти</button>`;
  }
}

// ---------------------------------------------------------------------------
// Колокольчик: счётчик непрочитанных новых глав
// ---------------------------------------------------------------------------

let notifCount = 0;

function bellHtml() {
  const label = notifCount > 99 ? '99+' : String(notifCount);
  return `<button class="iconbtn" data-action="notifications" title="Новые главы">${icon('bell')}<span class="iconbtn__badge ${notifCount ? '' : 'hidden'}" id="notif-badge">${label}</span></button>`;
}

async function refreshNotifCount() {
  if (!store.user.data) {
    notifCount = 0;
  } else {
    try {
      const c = await getNotificationsCount();
      notifCount = Number(c?.unread?.chapter) || 0;
    } catch {
      return; // оставляем прежнее значение при сетевой ошибке
    }
  }
  const b = topbar.querySelector('#notif-badge');
  if (b) {
    b.textContent = notifCount > 99 ? '99+' : String(notifCount);
    b.classList.toggle('hidden', !notifCount);
  }
}

// Всплывающая панель уведомлений под колокольчиком
let notifCache = { at: 0, read: 'unread', items: null, total: null };

function closeNotifPop() {
  topbar.querySelector('#notifpop')?.classList.add('hidden');
}

async function toggleNotifPop() {
  const pop = topbar.querySelector('#notifpop');
  if (!pop) return;
  if (!pop.classList.contains('hidden')) {
    pop.classList.add('hidden');
    return;
  }
  topbar.querySelector('#user-menu')?.classList.remove('is-open');
  pop.classList.remove('hidden');
  if (!pop.dataset.bound) {
    pop.addEventListener('click', onNotifPopClick);
    pop.dataset.bound = '1';
  }
  refreshNotifCount();
  await loadNotifPop();
}

async function loadNotifPop(force = false) {
  const pop = topbar.querySelector('#notifpop');
  if (!pop) return;
  const read = notifCache.read;
  const fresh = notifCache.items && notifCache.read === read && Date.now() - notifCache.at < 60000;
  if (!force && fresh) {
    renderNotifPop(notifCache.items, notifCache.total);
    return;
  }
  pop.innerHTML = `<div class="notifpop__head"><div><b>Новые главы</b></div><div class="notifpop__tools"><span class="spinner spinner--sm"></span></div></div>
    <div class="notifpop__body"><div class="center" style="padding:26px">${icon('book', 'icon--lg')}</div></div>`;
  try {
    const res = await getNotifications({ read, page: 1 });
    const items = res.data || [];
    notifCache = { at: Date.now(), read, items, total: res.meta?.total ?? null };
    if (pop.classList.contains('hidden')) return;
    renderNotifPop(items, notifCache.total);
  } catch (e) {
    if (pop.classList.contains('hidden')) return;
    pop.innerHTML = `<div class="notifpop__head"><div><b>Новые главы</b></div><div class="notifpop__tools">
        <button class="btn btn--ghost btn--sm" data-action="notif-close" title="Закрыть">${icon('x', 'icon--sm')}</button></div></div>
      <div class="notifpop__body">${errorBox(e)}</div>`;
  }
}

function renderNotifPop(items, total) {
  const pop = topbar.querySelector('#notifpop');
  if (!pop) return;
  const read = notifCache.read;
  pop.innerHTML = `
    <div class="notifpop__head">
      <div><b>Новые главы</b>${read === 'unread' && total != null ? ` <span class="faint">· ${total}</span>` : ''}</div>
      <div class="notifpop__tools">
        <div class="seg seg--sm">
          <button class="${read === 'unread' ? 'is-active' : ''}" data-action="notif-mode" data-read="unread">Новые</button>
          <button class="${read === 'all' ? 'is-active' : ''}" data-action="notif-mode" data-read="all">Все</button>
        </div>
        <button class="btn btn--ghost btn--sm btn--icon" data-action="notif-refresh" title="Обновить">${icon('refresh', 'icon--sm')}</button>
        <button class="btn btn--ghost btn--sm btn--icon" data-action="notif-read-all" title="Отметить все прочитанными">${icon('check', 'icon--sm')}</button>
        <a class="btn btn--ghost btn--sm btn--icon" href="#/notifications" data-action="notif-open-all" title="Открыть полностью">${icon('external', 'icon--sm')}</a>
        <button class="btn btn--ghost btn--sm btn--icon" data-action="notif-close" title="Закрыть">${icon('x', 'icon--sm')}</button>
      </div>
    </div>
    <div class="notifpop__body">${
      items.length
        ? items.map((n) => notifRowHtml(n, read)).join('')
        : emptyBox('check', 'Новых глав нет', 'Как только у тайтлов из закладок выйдут главы, они появятся здесь.')
    }</div>`;
}

async function onNotifPopClick(ev) {
  const row = ev.target.closest('.notif');
  if (row && !ev.target.closest('[data-action]')) {
    // Открытие уведомления: помечаем прочитанным и закрываем панель (ссылка сработает сама)
    if (row.classList.contains('is-unread')) {
      row.classList.remove('is-unread');
      markNotificationRead(row.dataset.id).catch(() => {});
      notifCache.items = (notifCache.items || []).filter((n) => String(n.id) !== String(row.dataset.id));
      notifCache.total = Math.max(0, (notifCache.total ?? 1) - 1);
      refreshNotifCount();
    }
    closeNotifPop();
  }
}

async function markAllRead() {
  if (!confirm('Отметить все уведомления о новых главах прочитанными?')) return;
  try {
    await markAllNotificationsRead('chapter');
    toast('Все уведомления отмечены прочитанными', 'success');
    notifCache = { at: 0, read: 'unread', items: null, total: null };
    refreshNotifCount();
    notifyNotificationsChanged();
    if (!topbar.querySelector('#notifpop')?.classList.contains('hidden')) loadNotifPop(true);
  } catch (e) {
    toast(e.message || String(e), 'error');
  }
}

// ---------------------------------------------------------------------------
// Авторизация
// ---------------------------------------------------------------------------

async function doLogin() {
  const btn = topbar.querySelector('#login-btn');
  const original = btn?.innerHTML;
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner spinner--sm"></span> Ждём входа…`;
  }
  try {
    const res = await login();
    if (res?.cancelled) {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = original;
      }
      return;
    }
    await refreshUser();
    toast(store.user.data ? `Вы вошли как ${store.user.data.username}` : 'Вход выполнен', 'success');
    navigate();
  } catch (e) {
    toast(typeof e === 'string' ? e : e.message || String(e), 'error', 6000);
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = original;
    }
  }
}

async function doLogout() {
  try {
    await logout();
  } catch {
    /* токен всё равно удалится локально при следующем запуске */
  }
  store.setUser(null);
  store.setAuthorized(false);
  renderAuthArea();
  toast('Вы вышли из аккаунта', 'info', 2500);
  navigate();
}

export async function refreshUser() {
  const st = await authStatus().catch(() => ({ authorized: false }));
  const was = !!store.user.data;
  store.setAuthorized(!!st.authorized);
  if (st.authorized) {
    try {
      const r = await get('/auth/me');
      store.setUser(r.data || null);
    } catch {
      store.setUser(null);
    }
  } else {
    store.setUser(null);
  }
  renderAuthArea();
  refreshNotifCount();
  // Если страница зависит от входа (закладки, ряд «Читаю» на главной) — перерисовать её
  if (was !== !!store.user.data) {
    const p = parseHash().path;
    if (p === '/' || p.startsWith('/bookmarks') || p.startsWith('/notifications')) navigate();
  }
}

document.addEventListener('ml:login', () => doLogin());
document.addEventListener('ml:notifications', () => refreshNotifCount());
setInterval(() => refreshNotifCount(), 10 * 60 * 1000);
onAuthChanged((payload) => {
  if (payload?.authorized === false) {
    store.setUser(null);
    store.setAuthorized(false);
    notifCount = 0;
    renderAuthArea();
  }
});

// ---------------------------------------------------------------------------
// Запуск
// ---------------------------------------------------------------------------

async function boot() {
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  renderTopbar();
  installGlobalActions(topbar);
  installGlobalActions(view);
  initDownloads();
  if (!isDesktop) {
    const warn = document.createElement('div');
    warn.className = 'signin-banner';
    warn.style.margin = '16px 24px';
    warn.innerHTML = `${icon('alert')}<div class="signin-banner__text"><b>Интерфейс запущен в браузере</b><span>Запросы к API и вход работают только внутри приложения MangaLib.</span></div>`;
    document.body.insertBefore(warn, view);
  }
  window.addEventListener('hashchange', navigate);
  // Глубокая ссылка из аргумента запуска (MangaLib.exe "#/manga/..." или URL сайта).
  if (isDesktop) {
    const route = await window.__TAURI__.core.invoke('launch_route').catch(() => null);
    if (route && route.startsWith('#')) {
      refreshUser();
      location.hash = route;
      return;
    }
  }
  await refreshUser();
  await navigate();
}

boot();
