/* Переиспользуемые компоненты: карточка тайтла, горизонтальный ряд. */

import { esc, icon } from './ui.js';
import { history } from './store.js';

export function coverUrl(item, ...sizes) {
  const c = item?.cover || {};
  for (const s of sizes) if (c[s]) return c[s];
  return c.md || c.default || c.thumbnail || '';
}

export const slugOf = (item) => item.slugUrl || item.slug_url || item.slug || '';

/** Ссылка на страницу тайтла (с указанием сайта сети, если он известен). */
export function mangaHref(slugUrl, site) {
  const s = `#/manga/${encodeURIComponent(slugUrl)}`;
  return site ? `${s}?site=${encodeURIComponent(String(site))}` : s;
}

/** Ссылка на читалку. */
export function readHrefFor(slugUrl, volume, number, branchId, site, extra = '') {
  const b = branchId == null ? '-' : encodeURIComponent(String(branchId));
  const q = [];
  if (site) q.push(`site=${encodeURIComponent(String(site))}`);
  if (extra) q.push(extra);
  return `#/read/${encodeURIComponent(slugUrl)}/${encodeURIComponent(String(volume ?? '0'))}/${encodeURIComponent(String(number ?? '0'))}/${b}${q.length ? '?' + q.join('&') : ''}`;
}

/**
 * Карточка тайтла.
 * opts: { history, progress, sub, fav, remove, href, action: { href, label, icon } }
 */
export function card(item, opts = {}) {
  const slugUrl = slugOf(item);
  const cover = opts.cover || coverUrl(item);
  const title = opts.title || item.rus_name || item.name || '';
  const type = (typeof item.type === 'object' ? item.type?.label : item.type) || '';
  let rating = item.rating?.averageFormated ?? item.rating ?? '';
  if (typeof rating === 'object') rating = '';
  const href = opts.href || mangaHref(slugUrl, item.site ?? item._site);
  const h = opts.history || item._history;
  let progress = null;
  if (opts.progress != null) progress = opts.progress;
  else if (h && h.pages) progress = h.page / h.pages;
  const sub = opts.sub || (h ? h.chapterLabel : '') || '';
  const action = opts.action
    ? `<span class="card__action" data-href="${opts.action.href}" title="${esc(opts.action.label)}">${icon(opts.action.icon || 'play', 'icon--sm')}<span>${esc(opts.action.label)}</span></span>`
    : '';
  return `<div class="card ${opts.class || ''}" data-slug="${esc(slugUrl)}">
    <a class="card__cover" href="${href}" title="${esc(title)}">
      <img data-src="${esc(cover)}" alt="${esc(title)}">
      ${type ? `<span class="card__type">${esc(type)}</span>` : ''}
      ${rating ? `<span class="card__rating ${action ? 'card__rating--top' : ''}">${icon('star')}${esc(rating)}</span>` : ''}
      ${opts.fav ? `<span class="card__badge">${icon('heart')}</span>` : ''}
      ${progress != null ? `<div class="card__progress"><i style="width:${Math.max(3, Math.round(progress * 100))}%"></i></div>` : ''}
      ${action}
    </a>
    ${opts.remove ? `<button class="card__remove" data-action="remove" data-slug="${esc(slugUrl)}" title="Убрать">${icon('x', 'icon--sm')}</button>` : ''}
    <a class="card__title" href="${href}">${esc(title)}</a>
    ${sub ? `<div class="card__sub">${esc(sub)}</div>` : ''}
  </div>`;
}

/**
 * Карточка тайтла из закладок сайта: показывает локальный прогресс, если он есть,
 * иначе — позицию с сайта (item_number) с кнопкой продолжения.
 */
export function bookmarkCard(item) {
  const slugUrl = slugOf(item);
  const st = item.site;
  const h = history.get(slugUrl);
  const n = item.userBookmark?.meta?.item_number;
  if (h) return card(item, { history: h });
  return card(item, {
    sub: n ? `Глава ${n} · с сайта` : '',
    action: n ? { href: `${mangaHref(slugUrl, st)}${st ? '&' : '?'}at=${encodeURIComponent(n)}`, label: `Глава ${n}` } : null,
  });
}

export function row(key, title, items, opts = {}) {
  const render = opts.cardFn || ((i) => card(i, { fav: opts.fav, history: opts.history }));
  const cards = items.map(render).join('');
  return `<section class="row fade-in" data-row="${esc(key)}">
    <div class="row__head">
      <h2>${icon(opts.icon || 'book')} ${esc(title)}</h2>
      ${opts.more ? `<a class="row__more" href="${opts.more}">Ещё ${icon('chevronRight', 'icon--sm')}</a>` : ''}
      ${opts.action || ''}
    </div>
    <div class="row__wrap">
      <button class="row__arrow row__arrow--l" data-action="scroll-l" aria-label="Назад">${icon('chevronLeft')}</button>
      <div class="row__scroll">${cards}</div>
      <button class="row__arrow row__arrow--r" data-action="scroll-r" aria-label="Вперёд">${icon('chevronRight')}</button>
    </div>
  </section>`;
}

export function grid(items, opts = {}) {
  const render = opts.cardFn || ((i) => card(i, opts));
  return `<div class="grid ${opts.wide ? 'grid--wide' : ''}">${items.map(render).join('')}</div>`;
}

/** Клик по стрелкам рядов, кнопкам удаления и кнопкам-действиям обрабатывается глобально. */
export function installGlobalActions(root) {
  root.addEventListener(
    'click',
    (ev) => {
      const act = ev.target.closest('.card__action');
      if (act && act.dataset.href) {
        ev.preventDefault();
        ev.stopPropagation();
        location.href = act.dataset.href;
        return;
      }
    },
    true
  );
  root.addEventListener('click', (ev) => {
    const el = ev.target.closest('[data-action]');
    if (!el) return;
    const action = el.dataset.action;
    if (action === 'scroll-l' || action === 'scroll-r') {
      const wrap = el.closest('.row__wrap');
      const sc = wrap?.querySelector('.row__scroll');
      if (!sc) return;
      sc.scrollBy({ left: (action === 'scroll-l' ? -1 : 1) * sc.clientWidth * 0.8, behavior: 'smooth' });
    }
  });
}
