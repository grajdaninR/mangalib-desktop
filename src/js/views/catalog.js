/* Каталог: фильтры + бесконечная сетка. */

import { get, getConstants } from '../api.js';
import { card } from '../components.js';
import { emptyBox, errorBox, esc, icon, lazyImages, loading, bindActions, toast } from '../ui.js';
import { user, site as siteState, siteById } from '../store.js';

const SORTS = [
  { value: 'rating_score', label: 'По рейтингу' },
  { value: 'views', label: 'Самые просматриваемые' },
  { value: 'created_at', label: 'Сначала новые' },
  { value: 'last_chapter_at', label: 'Недавно обновлённые' },
  { value: 'chap_count', label: 'Больше глав' },
  { value: 'name', label: 'По названию (А–Я)' },
  { value: 'random', label: 'Случайно' },
];

const MULTI_KEYS = ['types', 'status', 'genres', 'country', 'format', 'tags'];

function parseFilters(q) {
  const arr = (k) => (q[k] ? String(q[k]).split(',').map((s) => s.trim()).filter(Boolean) : []);
  const f = { q: q.q || '', sort: q.sort || 'rating_score' };
  for (const k of MULTI_KEYS) f[k] = arr(k);
  return f;
}

function toHash(f) {
  const p = new URLSearchParams();
  if (f.q) p.set('q', f.q);
  if (f.sort !== 'rating_score') p.set('sort', f.sort);
  for (const k of MULTI_KEYS) if (f[k].length) p.set(k, f[k].join(','));
  const s = p.toString();
  return '#/catalog' + (s ? '?' + s : '');
}

function chips(items, selected, group) {
  return items
    .map((it) => {
      const v = String(it.id);
      const on = selected.includes(v);
      return `<button class="chip ${on ? 'is-active' : ''}" data-action="toggle" data-group="${group}" data-value="${esc(v)}">${esc(it.label || it.name)}</button>`;
    })
    .join('');
}

export async function mount(root, params, query) {
  const f = parseFilters(query);
  const isSearch = !!f.q;
  const site = siteState.current;
  const siteInfo = siteById(site);

  root.innerHTML = `<div class="container catalog">
    <aside class="filters is-open" id="filters">${loading('Фильтры…')}</aside>
    <div class="catalog__main">
      <div class="page-head">
        <div><h1>${icon(isSearch ? 'search' : 'grid')} ${isSearch ? `Поиск: «${esc(f.q)}»` : 'Каталог'}</h1><p class="catalog__count" id="cat-count">${esc(siteInfo.name)}</p></div>
        <div class="catalog__toolbar"><button class="btn" data-action="toggle-filters">${icon('filter', 'icon--sm')} Фильтры</button></div>
      </div>
      <div id="cat-notice"></div>
      <div id="cat-status">${loading()}</div>
      <div class="grid" id="cat-grid"></div>
      <div id="cat-more" class="sentinel"></div>
    </div>
  </div>`;

  const grid = root.querySelector('#cat-grid');
  const more = root.querySelector('#cat-more');
  const count = root.querySelector('#cat-count');
  const notice = root.querySelector('#cat-notice');
  const status = root.querySelector('#cat-status');

  let constants = null;
  try {
    constants = await getConstants(site);
  } catch (e) {
    /* фильтры не критичны */
  }

  const filters = root.querySelector('#filters');
  if (constants) {
    filters.innerHTML = `
      <div class="filters__head"><h3>Фильтры</h3><button class="btn btn--ghost btn--sm" data-action="reset">${icon('x', 'icon--sm')} Сбросить</button></div>
      <div class="filters__group"><label>Сортировка</label>
        <select class="select" data-filter="sort">${SORTS.map((s) => `<option value="${s.value}" ${s.value === f.sort ? 'selected' : ''}>${s.label}</option>`).join('')}</select>
      </div>
      <div class="filters__group"><label>Тип</label><div class="filters__chips">${chips(constants.types, f.types, 'types')}</div></div>
      <div class="filters__group"><label>Статус</label><div class="filters__chips">${chips(constants.status, f.status, 'status')}</div></div>
      <div class="filters__group"><label>Жанры</label><div class="filters__chips">${chips(constants.genres, f.genres, 'genres')}</div></div>
      <div class="filters__group"><label>Формат</label><div class="filters__chips">${chips(constants.format, f.format, 'format')}</div></div>
      <div class="filters__group"><label>Страна</label><div class="filters__chips">${chips(constants.mediaCountry, f.country, 'country')}</div></div>
      ${f.tags.length ? `<div class="filters__group"><label>Теги</label><div class="filters__chips">${f.tags.map((t) => `<button class="chip is-active" data-action="toggle" data-group="tags" data-value="${esc(t)}">Тег #${esc(t)} ✕</button>`).join('')}</div></div>` : ''}`;
  } else {
    filters.innerHTML = `<div class="filters__head"><h3>Фильтры</h3></div><p class="muted" style="font-size:13px;margin:0">Не удалось загрузить список фильтров.</p>`;
  }

  let page = 0;
  let busy = false;
  let done = false;
  let total = 0;

  const loadPage = async () => {
    if (busy || done) return;
    busy = true;
    const nextPage = page + 1;
    try {
      const q = { page: nextPage, site_id: [site], sort_by: f.sort, sort_type: f.sort === 'name' ? 'asc' : 'desc', fields: ['rate', 'rate_avg', 'userBookmark'] };
      if (f.q) q.q = f.q;
      for (const k of MULTI_KEYS) if (f[k].length) q[k] = f[k];
      const res = await get('/manga', q);
      const items = res.data || [];
      page = nextPage;
      if (nextPage === 1) {
        grid.innerHTML = '';
        status.innerHTML = '';
        count.textContent = siteInfo.name;
      }
      grid.insertAdjacentHTML('beforeend', items.map((i) => card(i, { fav: false })).join(''));
      lazyImages(grid);
      total += items.length;
      count.textContent = total ? `${siteInfo.name} · найдено: ${total}${res.meta?.has_next_page ? '+' : ''}` : siteInfo.name;
      const limited = res.meta?.catalog_limited === true;
      notice.innerHTML = limited
        ? `<div class="catalog__notice">${icon('lock')}<div><b>Каталог ограничен для гостей.</b> ${user.data ? '' : '<a href="#" data-action="login">Войдите</a>, чтобы увидеть больше результатов.'}</div></div>`
        : '';
      if (!res.meta?.has_next_page || !items.length) {
        done = true;
        if (nextPage === 1 && !items.length) {
          grid.innerHTML = emptyBox('search', 'Ничего не найдено', 'Попробуйте изменить запрос или сбросить фильтры.', `<button class="btn" data-action="reset">${icon('refresh', 'icon--sm')} Сбросить фильтры</button>`);
        }
      }
    } catch (e) {
      if (nextPage === 1) {
        status.innerHTML = errorBox(e);
        count.textContent = '';
      } else toast(e.message || String(e), 'error');
      done = true;
    } finally {
      busy = false;
    }
  };

  const io = new IntersectionObserver((entries) => {
    if (entries.some((en) => en.isIntersecting)) loadPage();
  }, { rootMargin: '900px 0px' });
  io.observe(more);

  const unbind = bindActions(root, {
    retry: () => {
      done = false;
      page = 0;
      total = 0;
      status.innerHTML = loading();
      loadPage();
    },
    'toggle-filters': () => filters.classList.toggle('is-open'),
    reset: () => {
      const clean = { ...f, sort: 'rating_score' };
      for (const k of MULTI_KEYS) clean[k] = [];
      location.hash = toHash(clean);
    },
    toggle: (el) => {
      const g = el.dataset.group;
      const v = el.dataset.value;
      const next = { ...f, [g]: f[g].includes(v) ? f[g].filter((x) => x !== v) : [...f[g], v] };
      location.hash = toHash(next);
    },
    login: () => document.dispatchEvent(new CustomEvent('ml:login')),
  });
  const onChange = (ev) => {
    const sel = ev.target.closest('select[data-filter="sort"]');
    if (sel) location.hash = toHash({ ...f, sort: sel.value });
  };
  root.addEventListener('change', onChange);

  await loadPage();

  return () => {
    io.disconnect();
    unbind();
    root.removeEventListener('change', onChange);
  };
}
