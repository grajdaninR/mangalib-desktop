/* Закладки сайта: папки пользователя («Читаю», «В планах», …) и тайтлы в них. */

import { getFolders, getFolderItems, invalidateFolders, READING_FOLDER_ID, foldersForSite } from '../api.js';
import { bookmarkCard, grid } from '../components.js';
import { bindActions, emptyBox, errorBox, esc, icon, lazyImages, loading } from '../ui.js';
import { user, SITES, site as siteState } from '../store.js';

export async function mount(root, params, query) {
  if (!user.data) {
    root.innerHTML = `<div class="container">
      <div class="page-head"><h1>${icon('bookmark')} Закладки</h1></div>
      ${emptyBox('lock', 'Нужен вход в аккаунт', 'Закладки хранятся на MangaLib. Войдите, чтобы увидеть свои папки «Читаю», «В планах», «Прочитано» и другие.', `<button class="btn btn--primary" data-action="login">${icon('login', 'icon--sm')} Войти</button>`)}
    </div>`;
    const un = bindActions(root, { login: () => document.dispatchEvent(new CustomEvent('ml:login')) });
    return () => un();
  }

  root.innerHTML = `<div class="container">
    <div class="page-head">
      <div><h1>${icon('bookmark')} Закладки</h1><p>Папки вашего аккаунта — те же, что и на сайте.</p></div>
      <button class="btn btn--sm" data-action="refresh">${icon('refresh', 'icon--sm')} Обновить</button>
    </div>
    <div class="sitechips" id="bm-sites"></div>
    <div class="tabs" id="bm-tabs"></div>
    <div id="bm-status">${loading('Загружаем папки…')}</div>
    <div id="bm-grid" class="grid grid--wide"></div>
    <div id="bm-more" class="sentinel"></div>
  </div>`;

  const tabs = root.querySelector('#bm-tabs');
  const sitesBox = root.querySelector('#bm-sites');
  const status = root.querySelector('#bm-status');
  const gridEl = root.querySelector('#bm-grid');
  const more = root.querySelector('#bm-more');

  const site = Number(query.site) || siteState.current || 1;
  const renderSites = () => {
    sitesBox.innerHTML = SITES.map(
      (s) => `<button class="chip ${s.id === site ? 'is-active' : ''}" data-action="site" data-id="${s.id}"><span class="dot" style="background:${s.color}"></span>${esc(s.name)}</button>`
    ).join('');
  };
  renderSites();

  let folders = [];
  try {
    folders = await getFolders(false, site);
  } catch (e) {
    status.innerHTML = errorBox(e);
  }
  folders = foldersForSite(folders, site);
  if (!folders.length && !status.innerHTML) status.innerHTML = emptyBox('bookmark', 'Папок не найдено');

  let current = query.folder ? Number(query.folder) : null;
  if (!current || !folders.some((f) => f.id === current)) {
    current = folders.some((f) => f.id === READING_FOLDER_ID) ? READING_FOLDER_ID : folders[0]?.id;
  }

  const renderTabs = () => {
    tabs.innerHTML = folders
      .map((f) => {
        const active = f.id === current;
        return `<button class="tab ${active ? 'is-active' : ''}" data-action="folder" data-id="${f.id}">
          <span class="dot" style="background:${esc(f.color || '#888')}"></span>${esc(f.name)} <small>${esc(f.count ?? '')}</small>
        </button>`;
      })
      .join('');
  };
  renderTabs();

  let page = 0;
  let total = 0;
  let busy = false;
  let done = false;
  let generation = 0;

  const loadPage = async () => {
    if (busy || done || !current) return;
    busy = true;
    const myGen = generation;
    const nextPage = page + 1;
    try {
      const res = await getFolderItems(current, nextPage, 'last_chapter_at', site);
      if (myGen !== generation) return;
      const items = res.data || [];
      page = nextPage;
      if (nextPage === 1) {
        gridEl.innerHTML = '';
        status.innerHTML = '';
      }
      gridEl.insertAdjacentHTML('beforeend', items.map((i) => bookmarkCard(i)).join(''));
      lazyImages(gridEl);
      total += items.length;
      if (!res.meta?.has_next_page || !items.length) {
        done = true;
        if (nextPage === 1 && !items.length) status.innerHTML = emptyBox('bookmark', 'В этой папке пока пусто');
      }
    } catch (e) {
      if (myGen !== generation) return;
      if (nextPage === 1) status.innerHTML = errorBox(e);
      done = true;
    } finally {
      busy = false;
    }
  };

  const reset = () => {
    generation++;
    page = 0;
    total = 0;
    done = false;
    busy = false;
    gridEl.innerHTML = '';
    status.innerHTML = loading();
    renderTabs();
    const p = new URLSearchParams(location.hash.split('?')[1] || '');
    p.set('site', String(site));
    if (current) p.set('folder', String(current));
    history.replaceState(null, '', `#/bookmarks?${p.toString()}`);
    loadPage();
  };

  const io = new IntersectionObserver((entries) => {
    if (entries.some((en) => en.isIntersecting)) loadPage();
  }, { rootMargin: '900px 0px' });
  io.observe(more);

  const unbind = bindActions(root, {
    retry: () => reset(),
    login: () => document.dispatchEvent(new CustomEvent('ml:login')),
    folder: (el) => {
      current = Number(el.dataset.id);
      reset();
    },
    site: (el) => {
      location.hash = el.dataset.id === '1' ? '#/bookmarks' : `#/bookmarks?site=${el.dataset.id}`;
    },
    refresh: async () => {
      invalidateFolders();
      try {
        folders = foldersForSite(await getFolders(true, site), site);
      } catch {
        /* оставляем старый список */
      }
      if (!folders.some((f) => f.id === current)) current = folders[0]?.id;
      reset();
    },
  });

  await loadPage();
  void total;
  return () => {
    io.disconnect();
    unbind();
  };
}
