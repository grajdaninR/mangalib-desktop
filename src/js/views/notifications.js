/* Уведомления о новых главах: что вышло у тайтлов, на которые подписан пользователь. */

import { getNotifications, markNotificationRead, markAllNotificationsRead, notifyNotificationsChanged } from '../api.js';
import { bindActions, emptyBox, errorBox, esc, icon, lazyImages, loading, timeAgo, formatDate, toast } from '../ui.js';
import { user, siteById } from '../store.js';
import { readHrefFor, mangaHref } from '../components.js';

/** Ссылка из уведомления: сразу в читалку нужной главы (или на страницу тайтла). */
export function notifHref(n) {
  const d = n.data || {};
  const media = d.media;
  const ch = d.chapter;
  if (!media) return '#/';
  const st = media.site;
  if (!ch) return mangaHref(media.slug_url, st);
  return readHrefFor(media.slug_url, ch.volume ?? '0', ch.number ?? '0', ch.branch_id, st);
}

export function notifChapterLabel(n) {
  const ch = n.data?.chapter;
  if (!ch) {
    const count = n.data?.count;
    return count ? `Вышло глав: ${count}` : 'Обновление тайтла';
  }
  const vol = String(ch.volume ?? '0');
  const num = String(ch.number ?? '');
  const base = vol !== '0' ? `Том ${vol} · Глава ${num}` : `Глава ${num}`;
  return ch.name ? `${base} — ${ch.name}` : base;
}

function dayKey(iso) {
  const d = new Date(iso);
  const now = new Date();
  const same = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (same(d, now)) return 'Сегодня';
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (same(d, y)) return 'Вчера';
  return d.toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'long' });
}

/** Будущая глава ещё не вышла (запланирована). */
const isUpcoming = (n) => {
  const exp = n.data?.chapter?.expired_at;
  return !!exp && new Date(exp).getTime() > Date.now();
};

/** Разметка одной строки уведомления (используется и на странице, и во всплывающей панели). */
export function notifRowHtml(n, read) {
  const d = n.data || {};
  const media = d.media || {};
  const team = (d.teams || []).map((t) => t.name).filter(Boolean).join(' · ') || d.user?.username || '';
  const cover = media.cover?.thumbnail || media.cover?.default || '';
  const unread = n.is_read === false || (n.is_read == null && read === 'unread');
  const upcoming = isUpcoming(n);
  const when = upcoming ? `выйдет ${formatDate(d.chapter.expired_at)}` : timeAgo(new Date(n.created_at).getTime());
  const siteInfo = siteById(media.site);
  const siteTag = media.site && media.site !== 1 ? `<span class="notif__site" style="color:${siteInfo.color};border-color:${siteInfo.color}">${esc(siteInfo.name)}</span>` : '';
  return `<a class="notif ${unread ? 'is-unread' : ''}" href="${notifHref(n)}" data-id="${n.id}">
    <div class="notif__cover">${cover ? `<img src="${esc(cover)}" alt="">` : ''}</div>
    <div class="notif__body">
      <div class="notif__title">${esc(media.rus_name || media.name || '')} ${siteTag}</div>
      <div class="notif__chapter">${icon('book', 'icon--sm')}<span>${esc(notifChapterLabel(n))}</span>${upcoming ? ` <span class="chip chip--static" style="padding:1px 6px;font-size:11px">скоро</span>` : ''}</div>
      <div class="notif__meta">${team ? `<span>${esc(team)}</span>` : ''}<span>${esc(when)}</span></div>
    </div>
    <span class="notif__dot" title="Не прочитано"></span>
  </a>`;
}

export async function mount(root, params, query) {
  if (!user.data) {
    root.innerHTML = `<div class="container">
      <div class="page-head"><h1>${icon('bell')} Новые главы</h1></div>
      ${emptyBox('lock', 'Нужен вход в аккаунт', 'Уведомления о новых главах приходят на ваш аккаунт MangaLib для тайтлов из закладок и подписок.', `<button class="btn btn--primary" data-action="login">${icon('login', 'icon--sm')} Войти</button>`)}
    </div>`;
    const un = bindActions(root, { login: () => document.dispatchEvent(new CustomEvent('ml:login')) });
    return () => un();
  }

  const read = query.read === 'all' ? 'all' : 'unread';
  root.innerHTML = `<div class="container container--narrow">
    <div class="page-head">
      <div><h1>${icon('bell')} Новые главы</h1><p>Вышло у тайтлов из ваших закладок и подписок.</p></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn btn--sm" data-action="refresh">${icon('refresh', 'icon--sm')} Обновить</button>
        <button class="btn btn--sm" data-action="read-all" id="read-all">${icon('check', 'icon--sm')} Все прочитано</button>
      </div>
    </div>
    <div class="tabs">
      <button class="tab ${read === 'unread' ? 'is-active' : ''}" data-action="switch" data-read="unread">${icon('bell', 'icon--sm')} Непрочитанные <small id="cnt-unread"></small></button>
      <button class="tab ${read === 'all' ? 'is-active' : ''}" data-action="switch" data-read="all">${icon('list', 'icon--sm')} Все</button>
    </div>
    <div id="nf-status">${loading('Загружаем уведомления…')}</div>
    <div id="nf-feed" class="feed"></div>
    <div id="nf-more" class="sentinel"></div>
  </div>`;

  const status = root.querySelector('#nf-status');
  const feed = root.querySelector('#nf-feed');
  const more = root.querySelector('#nf-more');
  const cntUnread = root.querySelector('#cnt-unread');

  let page = 0;
  let busy = false;
  let done = false;
  let generation = 0;

  /** Добавляет уведомления в ленту, группируя по дням (дни идут подряд). */
  const appendRows = (items) => {
    let i = 0;
    while (i < items.length) {
      const day = dayKey(items[i].created_at);
      let group = feed.querySelector(`.feed__day:last-child[data-day="${CSS.escape(day)}"]`);
      if (!group) {
        group = document.createElement('div');
        group.className = 'feed__day';
        group.dataset.day = day;
        group.innerHTML = `<div class="feed__day-title">${esc(day)}</div>`;
        feed.appendChild(group);
      }
      let html = '';
      while (i < items.length && dayKey(items[i].created_at) === day) {
        html += notifRowHtml(items[i], read);
        i++;
      }
      group.insertAdjacentHTML('beforeend', html);
    }
  };

  const loadPage = async () => {
    if (busy || done) return;
    busy = true;
    const myGen = generation;
    const next = page + 1;
    try {
      const res = await getNotifications({ read, page: next });
      if (myGen !== generation) return;
      const items = res.data || [];
      page = next;
      if (next === 1) {
        feed.innerHTML = '';
        status.innerHTML = '';
        if (cntUnread && read === 'unread') cntUnread.textContent = res.meta?.total ?? items.length;
      }
      appendRows(items);
      lazyImages(feed);
      const hasNext = !!res.meta?.has_next_page || !!res.links?.next;
      if (!hasNext) done = true;
      if (next === 1 && !items.length) {
        status.innerHTML = emptyBox('check', 'Новых глав нет', 'Как только у тайтлов из закладок выйдут главы, они появятся здесь.');
      }
    } catch (e) {
      if (myGen !== generation) return;
      if (next === 1) status.innerHTML = errorBox(e);
      done = true;
    } finally {
      busy = false;
    }
  };

  const reset = () => {
    generation++;
    page = 0;
    done = false;
    busy = false;
    feed.innerHTML = '';
    status.innerHTML = loading();
    loadPage();
  };

  const io = new IntersectionObserver((entries) => {
    if (entries.some((en) => en.isIntersecting)) loadPage();
  }, { rootMargin: '900px 0px' });
  io.observe(more);

  const unbind = bindActions(root, {
    retry: () => reset(),
    login: () => document.dispatchEvent(new CustomEvent('ml:login')),
    refresh: () => {
      notifyNotificationsChanged();
      reset();
    },
    switch: (el) => {
      location.hash = el.dataset.read === 'all' ? '#/notifications?read=all' : '#/notifications';
    },
    'read-all': async (el) => {
      if (!confirm('Отметить все уведомления о новых главах прочитанными?')) return;
      el.disabled = true;
      try {
        await markAllNotificationsRead('chapter');
        toast('Все уведомления отмечены прочитанными', 'success');
        notifyNotificationsChanged();
        reset();
      } catch (e) {
        toast(e.message || String(e), 'error');
        el.disabled = false;
      }
    },
  });

  // Открытие уведомления = прочитано
  const onClick = async (ev) => {
    const a = ev.target.closest('.notif');
    if (!a) return;
    if (a.classList.contains('is-unread')) {
      a.classList.remove('is-unread');
      markNotificationRead(a.dataset.id).catch(() => {});
      notifyNotificationsChanged();
    }
  };
  feed.addEventListener('click', onClick);

  await loadPage();
  return () => {
    io.disconnect();
    unbind();
    feed.removeEventListener('click', onClick);
  };
}
