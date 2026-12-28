/* Скачанные главы: что есть на диске, сколько места, удаление. */

import { downloadRemove, formatBytes } from '../api.js';
import { siteName } from '../store.js';
import { dl } from '../downloads.js';
import { mangaHref } from '../components.js';
import { bindActions, emptyBox, esc, icon, loading } from '../ui.js';

const chapterLabel = (c) => {
  const vol = String(c.volume ?? '0');
  const num = String(c.number ?? '');
  const base = vol !== '0' ? `Том ${vol} · Глава ${num}` : `Глава ${num}`;
  return c.name ? `${base} — ${c.name}` : base;
};

export async function mount(root) {
  root.innerHTML = `<div class="container">
    <div class="page-head">
      <div><h1>${icon('download')} Скачанные</h1><p>Главы, доступные для чтения без интернета. Качество картинок берётся из настроек читалки на момент скачивания.</p></div>
      <button class="btn btn--sm" data-action="refresh">${icon('refresh', 'icon--sm')} Обновить</button>
    </div>
    <div id="dl-status">${loading('Считаем скачанное…')}</div>
    <div id="dl-body"></div>
  </div>`;

  const status = root.querySelector('#dl-status');
  const body = root.querySelector('#dl-body');
  const expanded = new Set();

  const render = () => {
    const items = dl.items;
    if (!items.length) {
      status.innerHTML = '';
      body.innerHTML = emptyBox('download', 'Пока ничего не скачано', 'Откройте страницу тайтла и нажмите «Скачать» — выберите главы, том или всё сразу. Читать скачанное можно без интернета.', `<a class="btn btn--primary" href="#/catalog">${icon('grid', 'icon--sm')} Перейти в каталог</a>`);
      return;
    }
    const totalSize = items.reduce((n, i) => n + (i.bytesOnDisk || i.size || 0), 0);
    status.innerHTML = `<p class="catalog__count">Тайтлов: ${items.length} · глав: ${dl.totalCount()} · на диске: ${formatBytes(totalSize)}</p>`;
    body.innerHTML = `<div class="dl-list">${items
      .map((it) => {
        const t = it.title || {};
        const open = expanded.has(it.slug);
        const chapters = [...(it.chapters || [])].sort((a, b) => (a.index || 0) - (b.index || 0));
        return `<div class="dl-card" data-slug="${esc(it.slug)}">
          <a class="dl-card__cover" href="${mangaHref(it.slug, it.site)}" data-cover="${esc(it.slug)}"><span class="skeleton" style="width:100%;height:100%"></span></a>
          <div class="dl-card__main">
            <a class="dl-card__title" href="${mangaHref(it.slug, it.site)}">${esc(t.rus_name || t.name || it.slug)}</a>
            <div class="dl-card__meta">${esc(siteName(it.site))} · глав: ${it.count} · ${formatBytes(it.size)}</div>
            <div class="dl-card__actions">
              <a class="btn btn--sm btn--primary" href="${mangaHref(it.slug, it.site)}">${icon('book', 'icon--sm')} Читать</a>
              <button class="btn btn--sm" data-action="dl-toggle" data-slug="${esc(it.slug)}">${icon('list', 'icon--sm')} ${open ? 'Скрыть главы' : 'Список глав'}</button>
              <button class="btn btn--sm btn--danger" data-action="dl-remove-all" data-slug="${esc(it.slug)}">${icon('trash', 'icon--sm')} Удалить всё</button>
            </div>
            ${open ? `<ul class="dl-chapters">${chapters
              .map(
                (c) => `<li><span>${esc(chapterLabel(c))}</span><span class="faint">${c.isText ? 'текст' : `${c.pages} стр.`} · ${formatBytes(c.size)}</span><button class="btn btn--sm btn--ghost" data-action="dl-remove-chapter" data-slug="${esc(it.slug)}" data-id="${c.id}" title="Удалить">${icon('x', 'icon--sm')}</button></li>`
              )
              .join('')}</ul>` : ''}
          </div>
        </div>`;
      })
      .join('')}</div>`;
    body.querySelectorAll('[data-cover]').forEach(async (el) => {
      const url = await dl.coverUrl(el.dataset.cover);
      if (url) el.innerHTML = `<img src="${url}" alt="">`;
      else el.innerHTML = '';
    });
  };

  await dl.refresh();
  render();
  const unsub = dl.subscribe(render);

  const unbind = bindActions(root, {
    refresh: async () => {
      status.innerHTML = loading();
      dl.coverCache.clear();
      await dl.refresh();
      status.innerHTML = '';
      render();
    },
    'dl-toggle': (el) => {
      const s = el.dataset.slug;
      if (expanded.has(s)) expanded.delete(s);
      else expanded.add(s);
      render();
    },
    'dl-remove-all': async (el) => {
      const s = el.dataset.slug;
      const it = dl.bySlug(s);
      if (!confirm(`Удалить все скачанные главы «${it?.title?.rus_name || s}»?`)) return;
      await downloadRemove(s, null);
      dl.coverCache.delete(s);
      await dl.refresh();
    },
    'dl-remove-chapter': async (el) => {
      await downloadRemove(el.dataset.slug, [Number(el.dataset.id)]);
      dl.coverCache.delete(el.dataset.slug);
      await dl.refresh();
    },
  });

  return () => {
    unsub();
    unbind();
  };
}
