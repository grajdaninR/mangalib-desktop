/* Менеджер скачиваний: состояние, события прогресса из Rust, плавающая панель. */

import { downloadList, downloadFile, downloadCancel, downloadStart, onDownloadEvent, formatBytes, getConstants, imageServer } from './api.js';
import { settings } from './store.js';
import { coverUrl } from './components.js';
import { esc, icon, toast } from './ui.js';

export const dl = {
  items: [],
  active: new Map(), // slug -> { total, done, failed, pages, current, label }
  listeners: new Set(),
  coverCache: new Map(), // slug -> objectURL

  bySlug(slug) {
    return this.items.find((i) => i.slug === slug) || null;
  },
  chapterIds(slug) {
    const it = this.bySlug(slug);
    return new Set((it?.chapters || []).map((c) => String(c.id)));
  },
  isDownloaded(slug, chapterId) {
    return this.chapterIds(slug).has(String(chapterId));
  },
  totalCount() {
    return this.items.reduce((n, i) => n + (i.count || 0), 0);
  },
  totalSize() {
    return this.items.reduce((n, i) => n + (i.size || 0), 0);
  },

  async refresh() {
    try {
      this.items = (await downloadList()) || [];
    } catch {
      this.items = [];
    }
    this.notify();
    return this.items;
  },

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  },
  notify() {
    // События прогресса идут пачками — перерисовываем не чаще ~10 раз в секунду
    clearTimeout(this._notifyTimer);
    this._notifyTimer = setTimeout(() => this.notifyNow(), 100);
  },
  notifyNow() {
    clearTimeout(this._notifyTimer);
    // Копия: слушатели могут отписаться/подписаться во время рассылки
    for (const fn of [...this.listeners]) fn();
    document.dispatchEvent(new CustomEvent('ml:downloads'));
  },

  /** Локальная обложка (blob URL) для офлайн-отображения. */
  async coverUrl(slug) {
    if (this.coverCache.has(slug)) return this.coverCache.get(slug);
    const it = this.bySlug(slug);
    if (!it || !it.cover) return null;
    try {
      const buf = await downloadFile(slug, it.cover);
      if (!buf || !buf.byteLength) return null;
      const url = URL.createObjectURL(new Blob([buf], { type: 'image/jpeg' }));
      this.coverCache.set(slug, url);
      return url;
    } catch {
      return null;
    }
  },
};

/** Список глав в компактном виде — хранится в manifest для офлайн-страницы тайтла. */
export const trimChapters = (list) =>
  list.map((c) => ({
    id: c.id,
    index: c.index,
    item_number: c.item_number,
    volume: c.volume,
    number: c.number,
    name: c.name,
    bundle_id: c.bundle_id ?? null,
    branches: (c.branches || []).map((b) => ({
      id: b.id,
      branch_id: b.branch_id ?? null,
      teams: (b.teams || []).map((t) => ({ name: t.name })),
      user: b.user?.username ? { username: b.user.username } : null,
    })),
  }));

/** Первая (или указанная) ветка главы в виде спецификации для Rust-загрузчика. */
export function chapterSpec(c, branch) {
  const b = branch || c.branches?.[0];
  if (!b) return null;
  const team = (b.teams || []).map((t) => t.name).filter(Boolean).join(' · ') || b.user?.username || null;
  return {
    id: b.id,
    volume: String(c.volume ?? '0'),
    number: String(c.number ?? ''),
    branch_id: b.branch_id == null ? null : String(b.branch_id),
    name: c.name || null,
    index: c.index,
    team,
  };
}

/**
 * Запускает фоновое скачивание глав.
 * m — тайтл (нужны id, rus_name, cover, type), list — главы с branches.
 */
export async function startDownload(m, slugUrl, site, allChapters, list) {
  if (dl.active.has(slugUrl)) {
    toast('Этот тайтл уже скачивается', 'error');
    return false;
  }
  if (!list.length) {
    toast('Все главы уже скачаны', 'info');
    return false;
  }
  const constants = await getConstants(site).catch(() => null);
  const serverUrl = imageServer(constants, settings.reader.quality === 'compressed' ? 'compress' : 'main');
  const specs = list.map((c) => chapterSpec(c)).filter(Boolean);
  try {
    await downloadStart({
      slug: slugUrl,
      site,
      title: {
        id: m.id,
        rus_name: m.rus_name || null,
        eng_name: m.eng_name || null,
        name: m.name || null,
        cover: coverUrl(m, 'default', 'md', 'thumbnail') || null,
        type: (typeof m.type === 'object' ? m.type?.label : m.type) || null,
      },
      chaptersList: trimChapters(allChapters),
      chapters: specs,
      serverUrl,
    });
    toast(`Скачивание начато: ${specs.length} ${plural(specs.length, 'глава', 'главы', 'глав')}`, 'success');
    return true;
  } catch (e) {
    toast(typeof e === 'string' ? e : e.message || String(e), 'error');
    return false;
  }
}

function plural(n, one, few, many) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

/** Главы, которых ещё нет на диске. */
export function notDownloaded(slugUrl, list) {
  return list.filter((c) => c.branches?.length && !dl.isDownloaded(slugUrl, c.branches[0].id));
}

// ---------------------------------------------------------------------------
// Плавающая панель активных закачек
// ---------------------------------------------------------------------------

let panelEl = null;

function renderPanel() {
  if (!panelEl) return;
  const list = [...dl.active.entries()];
  if (!list.length) {
    panelEl.classList.add('hidden');
    panelEl.innerHTML = '';
    return;
  }
  panelEl.classList.remove('hidden');
  panelEl.innerHTML = `<div class="dl-panel__head">${icon('download', 'icon--sm')} <b>Скачивание</b><span class="faint">${list.length}</span></div>` +
    list
      .map(([slug, a]) => {
        const it = dl.bySlug(slug);
        const name = it?.title?.rus_name || it?.title?.name || a.label || slug;
        const pct = a.total ? Math.round(((a.done + a.failed) / a.total) * 100) : 0;
        const cur = a.current && a.current.phase !== 'done' && a.current.phase !== 'error' ? a.current : null;
        return `<div class="dl-item" data-slug="${esc(slug)}">
          <div class="dl-item__title">${esc(name)}</div>
          <div class="dl-bar"><i style="width:${pct}%"></i></div>
          <div class="dl-item__meta">
            <span>${a.done}/${a.total} глав${a.failed ? ` · <span style="color:var(--red)">ошибок: ${a.failed}</span>` : ''}</span>
            <span>${cur ? esc(cur.label || '') : ''}</span>
          </div>
          <button class="btn btn--sm dl-item__cancel" data-action="dl-cancel" data-slug="${esc(slug)}">${icon('x', 'icon--sm')} Отменить</button>
        </div>`;
      })
      .join('');
}

function ensurePanel() {
  if (panelEl) return;
  panelEl = document.createElement('div');
  panelEl.className = 'dl-panel hidden';
  document.body.appendChild(panelEl);
  panelEl.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-action="dl-cancel"]');
    if (!b) return;
    downloadCancel(b.dataset.slug);
  });
  dl.subscribe(renderPanel);
}

export function initDownloads() {
  ensurePanel();
  dl.refresh();
  onDownloadEvent('download-started', (p) => {
    dl.active.set(p.slug, { total: p.total, done: 0, failed: 0, pages: 0, current: null });
    dl.notify();
  });
  onDownloadEvent('download-progress', (p) => {
    const a = dl.active.get(p.slug);
    if (!a) return;
    if (p.phase === 'done') {
      a.done += 1;
      a.current = null;
    } else if (p.phase === 'error') {
      a.failed += 1;
      a.current = null;
      if (p.message) toast(`${p.label}: ${p.message}`, 'error', 5000);
    } else if (p.phase === 'cancelled') {
      a.failed += 1;
      a.current = null;
    } else {
      a.current = p;
      if (p.phase === 'page') a.pages += 1;
    }
    dl.notify();
  });
  onDownloadEvent('download-summary', async (p) => {
    dl.active.delete(p.slug);
    dl.coverCache.delete(p.slug);
    await dl.refresh();
    const it = dl.bySlug(p.slug);
    const name = it?.title?.rus_name || '';
    if (p.ok && !p.failed) toast(`${name}: скачано глав — ${p.ok}`, 'success');
    else if (p.ok) toast(`${name}: скачано ${p.ok}, с ошибками ${p.failed}`, 'info', 5000);
    else if (p.failed) toast(`${name}: не удалось скачать главы`, 'error', 5000);
    dl.notify();
  });
}
