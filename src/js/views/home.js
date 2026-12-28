/* Главная страница: продолжить чтение + подборки. */

import { get, getFolderItems, READING_FOLDER_ID, getNotifications } from '../api.js';
import { row, bookmarkCard, card } from '../components.js';
import { errorBox, emptyBox, lazyImages, skeletonGrid, icon, esc } from '../ui.js';
import { history, user, site as siteState, siteById } from '../store.js';
import { notifHref } from './notifications.js';

const ROWS = [
  { key: 'popular', title: 'Популярное', icon: 'trending', query: { sort_by: 'rating_score', sort_type: 'desc' } },
  { key: 'views', title: 'Сейчас читают', icon: 'eye', query: { sort_by: 'views', sort_type: 'desc' } },
  { key: 'updated', title: 'Новые главы', icon: 'repeat', query: { sort_by: 'last_chapter_at', sort_type: 'desc' } },
  { key: 'new', title: 'Новинки', icon: 'sun', query: { sort_by: 'created_at', sort_type: 'desc' } },
  { key: 'ongoing', title: 'Онгоинги', icon: 'play', query: { sort_by: 'rating_score', sort_type: 'desc', status: [1] } },
];

function moreLink(q) {
  const p = new URLSearchParams();
  if (q.sort_by && q.sort_by !== 'rating_score') p.set('sort', q.sort_by);
  if (q.status) p.set('status', q.status.join(','));
  const s = p.toString();
  return '#/catalog' + (s ? '?' + s : '');
}

function notifChapterLabelShort(ch) {
  const num = String(ch.number ?? '');
  const base = `Глава ${num}`;
  return ch.name ? `${base} — ${ch.name}` : base;
}

function continueRow() {
  const list = history.all().slice(0, 20);
  if (!list.length) return '';
  const items = list.map((h) => ({
    slugUrl: h.slugUrl,
    rus_name: h.title,
    cover: { md: h.cover },
    type: { label: h.type },
    rating: { averageFormated: h.rating },
    _history: h,
  }));
  return row('continue', 'Продолжить чтение', items, { icon: 'book', history: true, more: '#/library' });
}

export async function mount(root) {
  const site = siteState.current;
  const siteName = siteById(site).name;
  root.innerHTML = `<div class="container">
    <div class="page-head"><h1>${icon('home')} Главная</h1><p>${esc(siteName)}</p></div>
    <div id="home-rows"><div class="grid">${skeletonGrid(10)}</div></div>
  </div>`;
  const holder = root.querySelector('#home-rows');
  const jobs = ROWS.map((r) => get('/manga', { site_id: [site], page: 1, ...r.query }));
  // Для вошедших — ряд «Читаю» из закладок сайта и «Новые главы для вас»
  const readingJob = user.data
    ? getFolderItems(READING_FOLDER_ID, 1, 'last_chapter_at', site)
        .then((r) => (r.data || []).slice(0, 20))
        .catch(() => null)
    : Promise.resolve(null);
  const notifJob = user.data
    ? getNotifications({ read: 'unread', page: 1 })
        .then((r) => (r.data || []).filter((n) => (n.data?.media?.site ?? 1) === site))
        .catch(() => null)
    : Promise.resolve(null);
  const [results, reading, notifs] = await Promise.all([Promise.allSettled(jobs), readingJob, notifJob]);

  const html = [];
  const cont = continueRow();
  if (cont) html.push(cont);
  if (reading && reading.length) {
    html.push(row('reading', 'Читаю', reading, { icon: 'bookmark', cardFn: bookmarkCard, more: '#/bookmarks' }));
  }
  if (notifs && notifs.length) {
    const seen = new Set();
    const cards = [];
    for (const n of notifs) {
      const m = n.data?.media;
      const ch = n.data?.chapter;
      if (!m || seen.has(m.id)) continue;
      seen.add(m.id);
      const vol = String(ch?.volume ?? '0');
      const label = ch ? `Глава ${ch.number}` : 'Открыть';
      cards.push({
        html: card(m, {
          sub: ch ? `${vol !== '0' ? `Том ${vol} · ` : ''}${esc(notifChapterLabelShort(ch))}` : '',
          action: { href: notifHref(n), label },
        }),
      });
      if (cards.length >= 20) break;
    }
    if (cards.length) {
      html.push(row('newchapters', 'Новые главы для вас', cards, { icon: 'bell', cardFn: (c) => c.html, more: '#/notifications' }));
    }
  }
  results.forEach((res, i) => {
    const r = ROWS[i];
    if (res.status === 'fulfilled') {
      const items = (res.value.data || []).slice(0, 20);
      if (items.length) {
        html.push(row(r.key, r.title, items, { icon: r.icon, more: moreLink(r.query) }));
      }
    } else {
      html.push(`<section class="row"><div class="row__head"><h2>${icon(r.icon)} ${r.title}</h2></div>${errorBox(res.reason)}</section>`);
    }
  });
  holder.innerHTML = html.join('') || emptyBox('book', 'Пока пусто', 'Не удалось получить данные с сервера.');
  lazyImages(holder);
}
