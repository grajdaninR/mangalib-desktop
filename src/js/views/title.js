/* Страница тайтла: информация, описание, список глав. */

import { get, post, openExternal, getBookmark, setBookmark, removeBookmark, getFolders, foldersForSite, invalidateFolders } from '../api.js';
import { bindActions, emptyBox, errorBox, esc, icon, lazyImages, loading, toast } from '../ui.js';
import { favorites, history, user, site as siteState, siteById } from '../store.js';
import { coverUrl, readHrefFor } from '../components.js';

const FIELDS = [
  'background', 'eng_name', 'otherNames', 'summary', 'releaseDate', 'country', 'views',
  'rate_avg', 'rate', 'genres', 'tags', 'teams', 'user', 'franchise', 'authors', 'publisher',
  'moderated', 'metadata', 'metadata.count', 'chap_count', 'status_id', 'close_view',
];

export const chapterLabel = (c) => {
  if (!c) return '';
  const vol = String(c.volume ?? '0');
  const num = String(c.number ?? '');
  if (num === '0') return c.name ? `Экстра · ${c.name}` : 'Экстра';
  return vol !== '0' ? `Том ${vol} · Глава ${num}` : `Глава ${num}`;
};

export const readHref = (slugUrl, c, branchId, siteId) =>
  readHrefFor(slugUrl, c?.volume ?? '0', c?.number ?? '0', branchId, siteId);

export const primaryBranch = (c) => c?.branches?.[0]?.branch_id ?? null;

function renderDoc(doc) {
  if (!doc || !Array.isArray(doc.content)) return '';
  const walk = (nodes) =>
    (nodes || [])
      .map((n) => {
        if (!n) return '';
        if (n.type === 'text') return esc(n.text);
        if (n.type === 'hardBreak') return '<br>';
        if (n.type === 'paragraph') return `<p>${walk(n.content)}</p>`;
        if (n.type === 'heading') return `<p><b>${walk(n.content)}</b></p>`;
        if (n.type === 'link') {
          const href = esc(n.attrs?.href || '');
          return `<a href="${href}" data-ext="1" target="_blank" rel="noopener">${walk(n.content)}</a>`;
        }
        if (n.type === 'mention') return esc(n.attrs?.label || n.attrs?.id || '');
        if (n.content) return walk(n.content);
        return '';
      })
      .join('');
  return walk(doc.content);
}

const names = (v) => {
  if (!v) return [];
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : x?.name || x?.label || '')).filter(Boolean);
  if (typeof v === 'string') return v.split(',').map((s) => s.trim()).filter(Boolean);
  return [];
};

function groupVolumes(chapters) {
  const map = new Map();
  for (const c of chapters) {
    const v = String(c.volume ?? '0');
    if (!map.has(v)) map.set(v, []);
    map.get(v).push(c);
  }
  return [...map.keys()]
    .sort((a, b) => Number(a) - Number(b))
    .map((k) => ({ key: k, items: map.get(k) }));
}

function pickStart(list) {
  return list.find((c) => String(c.number) !== '0' && c.branches?.length) || list.find((c) => c.branches?.length) || list[0];
}

function branchTeam(b) {
  const t = (b?.teams || []).map((x) => x.name).filter(Boolean);
  if (t.length) return t.join(' · ');
  return b?.user?.username ? b.user.username : 'Перевод';
}

export async function mount(root, params, query) {
  const slug = decodeURIComponent(params[0]);
  const site = Number(query?.site) || siteState.current || 1;
  const siteInfo = siteById(site);
  root.innerHTML = `<div class="container">${loading('Загрузка тайтла…')}</div>`;

  let m;
  let chapters;
  let bm = null;
  let folders = [];
  try {
    const [d, c, b, f] = await Promise.all([
      get(`/manga/${encodeURIComponent(slug)}`, { fields: FIELDS }, site),
      get(`/manga/${encodeURIComponent(slug)}/chapters`, null, site),
      user.data ? getBookmark(slug, site).catch(() => null) : Promise.resolve(null),
      user.data ? getFolders(false, site).catch(() => []) : Promise.resolve([]),
    ]);
    m = d.data;
    chapters = (Array.isArray(c.data) ? c.data : []).slice().sort((a, b) => (a.index || 0) - (b.index || 0));
    bm = b;
    folders = foldersForSite(f, site);
  } catch (e) {
    root.innerHTML = `<div class="container">${errorBox(e)}</div>`;
    const un = bindActions(root, { retry: () => mount(root, params, query) });
    return () => un();
  }
  if (!m) {
    root.innerHTML = `<div class="container">${emptyBox('alert', 'Тайтл не найден')}</div>`;
    return;
  }
  // Переход к главе по позиции из закладки сайта (например, «Глава 106» в папке «Читаю»)
  if (query?.at) {
    const target = chapters.find((x) => String(x.index) === String(query.at));
    if (target) {
      location.replace(readHref(m.slug_url || m.slug, target, primaryBranch(target), m.site || site));
      return;
    }
  }
  document.title = `${m.rus_name || m.name} — ${siteInfo.name}`;
  return render(root, m, chapters, bm, folders, m.site || site);
}

/** Ссылка на сайт сети для тайтла. */
export const siteUrl = (m, slugUrl, site) => {
  const s = siteById(site);
  return `https://${s.host}/ru/${s.model}/${slugUrl}`;
};

const folderName = (folders, id) => folders.find((f) => f.id === id)?.name || 'Закладка';

function bookmarkDropdown(bm, folders) {
  return `<div class="drop" id="bm-wrap">
    <button class="btn btn--lg ${bm ? 'is-active' : ''}" data-action="bm-toggle">${icon('bookmark')} <span id="bm-label">${bm ? esc(folderName(folders, bm.status)) : 'В закладки'}</span> ${icon('chevronDown', 'icon--sm')}</button>
    <div class="menu" id="bm-menu">
      <div class="menu__hint">${bm ? 'Переместить в папку' : 'Добавить в папку'}</div>
      ${folders
        .map(
          (f) =>
            `<button class="menu__item" data-action="bm-set" data-id="${f.id}"><span class="dot" style="background:${esc(f.color || '#888')}"></span>${esc(f.name)}${bm && bm.status === f.id ? `<span class="menu__check">${icon('check', 'icon--sm')}</span>` : ''}</button>`
        )
        .join('')}
      ${bm ? `<div class="menu__sep"></div><button class="menu__item menu__item--danger" data-action="bm-del">${icon('x', 'icon--sm')} Убрать из закладок</button>` : ''}
    </div>
  </div>`;
}

function render(root, m, chapters, bm, folders, site) {
  const siteInfo = siteById(site);
  const slugUrl = m.slug_url || m.slug;
  const hist = history.get(slugUrl);
  const isFav = favorites.has(slugUrl);
  const cover = coverUrl(m, 'default', 'md', 'thumbnail');
  const bg = m.background?.url || cover;
  const summaryHtml = renderDoc(m.summary);
  const start = pickStart(chapters);
  const current = hist ? chapters.find((c) => String(c.id) === String(hist.chapterId)) || null : null;
  const currentIndex = current ? current.index : -1;
  const rating = m.rating?.averageFormated || m.rating?.average || '—';
  const votes = m.rating?.votesFormated || m.rating?.votes || '';
  const ages = m.ageRestriction?.label;

  const volumes = groupVolumes(chapters);
  const volsHtml = volumes
    .slice()
    .reverse()
    .map((v) => {
      const hasCurrent = v.items.some((c) => c.index === currentIndex);
      const open = hasCurrent || (!current && v === volumes[volumes.length - 1]);
      return `<div class="vol ${open ? 'is-open' : ''}" data-vol="${esc(v.key)}">
        <div class="vol__head" data-action="toggle-vol">Том ${esc(v.key)} <small>${v.items.length} ${plural(v.items.length, 'глава', 'главы', 'глав')}</small> ${icon('chevronDown')}</div>
        <div class="vol__list">${v.items.map((c) => chapterRow(c, currentIndex)).join('')}</div>
      </div>`;
    })
    .join('');

  const genres = (m.genres || []).map((g) => `<a class="chip chip--static" href="#/catalog?genres=${g.id}">${esc(g.name)}</a>`).join('');
  const tags = (m.tags || []).map((t) => `<a class="chip chip--static" href="#/catalog?tags=${t.id}" title="${esc(t.name)}">${esc(t.name)}</a>`).join('');
  const teams = (m.teams || []).slice(0, 12).map((t) => `<div class="team"><img src="${esc(t.cover?.thumbnail || '')}" alt="" class="team__avatar"><div><div class="team__name">${esc(t.name)}</div><div class="team__sub">${t.details?.subscriptions_count ? `${t.details.subscriptions_count} подписчиков` : 'Команда перевода'}</div></div></div>`).join('');
  const marking = (m.content_marking || []).map((x) => esc(x.label)).join(' · ');
  const authors = names(m.authors);
  const publisher = m.publisher?.name;
  const lockedCount = chapters.filter((c) => c.bundle_id).length;

  root.innerHTML = `
  <section class="title-hero">
    <div class="title-hero__bgwrap"><div class="title-hero__bg" style="background-image:url('${esc(bg)}')"></div></div>
    <div class="container title-hero__inner">
      <div class="title-cover"><img src="${esc(cover)}" alt=""></div>
      <div class="title-info">
        <div class="title-info__names">
          <h1>${esc(m.rus_name || m.name)}</h1>
          ${m.eng_name ? `<div class="eng">${esc(m.eng_name)}</div>` : ''}
          ${m.otherNames?.length ? `<div class="alt">${m.otherNames.map((n) => `<span>${esc(n)}</span>`).join('')}</div>` : ''}
        </div>
        <div class="title-meta">
          ${siteInfo.id !== 1 ? `<span class="chip chip--static" style="border-color:${siteInfo.color};color:${siteInfo.color}">${esc(siteInfo.name)}</span>` : ''}
          ${m.type?.label ? `<span class="chip chip--static">${esc(m.type.label)}</span>` : ''}
          ${m.status?.label ? `<span class="chip chip--static" style="color:var(--green)">${esc(m.status.label)}</span>` : ''}
          ${m.releaseDateString || m.releaseDate ? `<span class="chip chip--static">${esc(m.releaseDateString || m.releaseDate)}</span>` : ''}
          ${ages ? `<span class="chip chip--static">${esc(ages)}</span>` : ''}
          ${m.country?.label ? `<span class="chip chip--static">${esc(m.country.label)}</span>` : ''}
        </div>
        <div class="title-score">
          <b>${icon('star')} ${esc(rating)}</b>
          ${votes ? `<span>${esc(votes)} оценок</span>` : ''}
          ${m.views?.short ? `<span>${icon('eye', 'icon--sm')} ${esc(m.views.short)}</span>` : ''}
          ${m.items_count?.uploaded ? `<span>${icon('book', 'icon--sm')} ${m.items_count.uploaded} глав</span>` : ''}
        </div>
        <div class="title-actions">
          ${start ? `<a class="btn btn--primary btn--lg" href="${readHref(slugUrl, current || start, primaryBranch(current || start), site)}">${icon('play')} ${current ? `Продолжить · ${esc(chapterLabel(current))}` : siteInfo.isText ? 'Читать с начала' : 'Читать сначала'}</a>` : ''}
          <button class="btn btn--lg ${isFav ? 'is-active' : ''}" data-action="fav">${icon('heart')} ${isFav ? 'В избранном' : 'В избранное'}</button>
          ${user.data ? bookmarkDropdown(bm, folders) : ''}
          ${user.data ? `<button class="btn btn--lg" data-action="subscribe" id="subscribe">${icon('bell')} <span>Подписаться</span></button>` : ''}
          <button class="btn btn--lg btn--icon" data-action="open-site" title="Открыть на сайте">${icon('external')}</button>
        </div>
        ${summaryHtml ? `<div class="title-desc" id="desc">${summaryHtml}</div><button class="title-desc__toggle" data-action="toggle-desc">Показать полностью</button>` : ''}
        ${marking ? `<div class="title-marking faint">${icon('alert', 'icon--sm')} ${marking}</div>` : ''}
      </div>
    </div>
  </section>
  <div class="container title-body">
    <div>
      <section class="section">
        <div class="section__head">
          <h2>${icon('list')} Главы <small class="faint">${chapters.length}</small></h2>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn--sm" data-action="expand-all">${icon('chevronDown', 'icon--sm')} Все</button>
            <button class="btn btn--sm" data-action="collapse-all">${icon('chevronUp', 'icon--sm')} Свернуть</button>
            ${hist ? `<a class="btn btn--sm" href="${readHref(slugUrl, current, primaryBranch(current), site)}">${icon('play', 'icon--sm')} К месту чтения</a>` : ''}
          </div>
        </div>
        <div class="chapters" id="chapters">${volsHtml || emptyBox('book', 'Глав пока нет')}</div>
        ${lockedCount ? `<div class="catalog__notice" style="margin-top:14px">${icon('lock')}<div><b>${lockedCount === chapters.length ? 'Все главы тайтла платные.' : `Платных глав: ${lockedCount}.`} Они входят в наборы, которые открываются ключами на сайте.</b> Приложение не обходит оплату — такие главы можно прочитать на mangalib.me.</div></div>` : ''}
      </section>
    </div>
    <aside>
      <section class="section">
        <div class="section__head"><h2>${icon('info')} Детали</h2></div>
        <dl class="info-table">
          ${m.scanlateStatus?.label ? `<dt>Статус перевода</dt><dd>${esc(m.scanlateStatus.label)}</dd>` : ''}
          ${authors.length ? `<dt>Автор</dt><dd>${authors.map(esc).join(', ')}</dd>` : ''}
          ${publisher ? `<dt>Издатель</dt><dd>${esc(publisher)}</dd>` : ''}
          ${m.country?.label ? `<dt>Страна</dt><dd>${esc(m.country.label)}</dd>` : ''}
          ${m.releaseDate ? `<dt>Год выпуска</dt><dd>${esc(m.releaseDate)}</dd>` : ''}
          ${m.items_count?.uploaded ? `<dt>Загружено глав</dt><dd>${esc(m.items_count.uploaded)}</dd>` : ''}
          ${m.views?.formated ? `<dt>Просмотров</dt><dd>${esc(m.views.formated)}</dd>` : ''}
        </dl>
      </section>
      ${genres ? `<section class="section"><div class="section__head"><h2>${icon('layers')} Жанры</h2></div><div class="filters__chips">${genres}</div></section>` : ''}
      ${tags ? `<section class="section"><div class="section__head"><h2>${icon('tag')} Теги</h2></div><div class="filters__chips">${tags}</div></section>` : ''}
      ${teams ? `<section class="section"><div class="section__head"><h2>${icon('users')} Команды</h2></div>${teams}</section>` : ''}
    </aside>
  </div>`;

  const readByIndex = (index, branch) => {
    const c = chapters.find((x) => String(x.index) === String(index));
    if (!c) return;
    const b = branch === '-' || branch === undefined ? primaryBranch(c) : branch;
    location.hash = readHref(slugUrl, c, b, site);
  };

  // Сломанные аватары команд просто скрываем (без inline-обработчиков — их блокирует CSP)
  root.querySelectorAll('.team__avatar').forEach((img) => {
    img.addEventListener('error', () => (img.style.visibility = 'hidden'), { once: true });
  });

  function redrawBookmark() {
    const wrap = root.querySelector('#bm-wrap');
    if (wrap) wrap.outerHTML = bookmarkDropdown(bm, folders);
  }
  const onDocClick = (ev) => {
    if (!ev.target.closest('#bm-wrap')) root.querySelector('#bm-menu')?.classList.remove('is-open');
  };
  document.addEventListener('click', onDocClick);

  const unbind = bindActions(root, {
    'toggle-vol': (el) => el.closest('.vol').classList.toggle('is-open'),
    'expand-all': () => root.querySelectorAll('.vol').forEach((v) => v.classList.add('is-open')),
    'collapse-all': () => root.querySelectorAll('.vol').forEach((v) => v.classList.remove('is-open')),
    read: (el) => readByIndex(el.dataset.index),
    'read-branch': (el) => readByIndex(el.dataset.index, el.dataset.branch),
    'toggle-desc': (el) => {
      const d = root.querySelector('#desc');
      const open = d.classList.toggle('is-open');
      el.textContent = open ? 'Свернуть' : 'Показать полностью';
    },
    fav: (el) => {
      const on = favorites.toggle(m);
      el.classList.toggle('is-active', on);
      el.innerHTML = `${icon('heart')} ${on ? 'В избранном' : 'В избранное'}`;
      toast(on ? 'Добавлено в избранное' : 'Убрано из избранного', on ? 'success' : 'info', 2000);
    },
    'open-site': () => openExternal(siteUrl(m, slugUrl, site)),
    'bm-toggle': () => root.querySelector('#bm-menu')?.classList.toggle('is-open'),
    'bm-set': async (el) => {
      const btn = root.querySelector('#bm-wrap > button');
      if (btn) btn.disabled = true;
      try {
        bm = await setBookmark({ mediaSlug: slugUrl, status: Number(el.dataset.id), site });
        invalidateFolders();
        toast(`Добавлено в «${folderName(folders, bm.status)}»`, 'success');
      } catch (e) {
        toast(e.message || String(e), 'error');
      }
      redrawBookmark();
    },
    'bm-del': async () => {
      if (!bm) return;
      const name = folderName(folders, bm.status);
      const btn = root.querySelector('#bm-wrap > button');
      if (btn) btn.disabled = true;
      try {
        await removeBookmark(bm.id, site);
        invalidateFolders();
        toast(`Убрано из «${name}»`, 'info');
        bm = null;
      } catch (e) {
        toast(e.message || String(e), 'error');
      }
      redrawBookmark();
    },
    subscribe: async (el) => {
      el.disabled = true;
      try {
        const res = await post('/favorites', { source_type: m.model || 'manga', source_id: m.id });
        const on = !!res.data?.is_subscribed;
        el.classList.toggle('is-active', on);
        el.innerHTML = `${icon('bell')} <span>${on ? 'Вы подписаны' : 'Подписаться'}</span>`;
        toast(on ? 'Подписка оформлена' : 'Подписка отменена', 'success', 2000);
      } catch (e) {
        toast(e.message || String(e), 'error');
      } finally {
        el.disabled = false;
      }
    },
  });

  // Внешние ссылки из описания — в браузер
  root.querySelectorAll('a[data-ext]').forEach((a) => {
    a.addEventListener('click', (ev) => {
      ev.preventDefault();
      openExternal(a.href);
    });
  });

  // Текущее состояние подписки
  const subBtn = root.querySelector('#subscribe');
  if (subBtn && user.data) {
    get(`/favorites/${m.model || 'manga'}/${m.id}`, null, site)
      .then((r) => {
        const on = !!r.data?.is_subscribed;
        subBtn.classList.toggle('is-active', on);
        subBtn.innerHTML = `${icon('bell')} <span>${on ? 'Вы подписаны' : 'Подписаться'}</span>`;
      })
      .catch(() => {});
  }

  return () => {
    unbind();
    document.removeEventListener('click', onDocClick);
  };
}

function plural(n, one, few, many) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

function chapterRow(c, currentIndex) {
  const isCur = c.index === currentIndex;
  const isRead = currentIndex >= 0 && c.index < currentIndex;
  const branches = c.branches || [];
  const locked = !!c.bundle_id;
  const lockIcon = `<span class="chapter__lock" title="Платная глава">${icon('lock', 'icon--sm')}</span>`;
  const cls = `chapter ${isCur ? 'is-current' : ''} ${isRead ? 'is-read' : ''} ${locked ? 'chapter--locked' : ''}`;
  const num = String(c.number ?? '');
  const numText = num === '0' ? '—' : num;
  if (branches.length > 1) {
    return `<div class="${cls}" data-index="${c.index}">
      <div class="chapter__num">${esc(numText)}</div>
      <div class="chapter__main">
        <div class="chapter__name">${esc(c.name || '')} ${locked ? lockIcon : ''}</div>
        <div class="chapter__branches">${branches
          .map((b) => `<button class="chip" data-action="read-branch" data-index="${c.index}" data-branch="${b.branch_id ?? '-'}">${esc(branchTeam(b))}</button>`)
          .join('')}</div>
      </div>
      <div class="chapter__check">${icon('check')}</div>
    </div>`;
  }
  const team = branchTeam(branches[0]);
  return `<button class="${cls}" data-action="read" data-index="${c.index}">
    <div class="chapter__num">${esc(numText)}</div>
    <div class="chapter__name">${esc(c.name || '')} ${locked ? lockIcon : ''}${team ? `<small>${esc(team)}</small>` : ''}</div>
    <div class="chapter__check">${icon('check')}</div>
  </button>`;
}
