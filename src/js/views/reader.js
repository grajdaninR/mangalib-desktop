/* Читалка: «вебтун» (вертикальная лента), «постранично» (картинки) и текстовый режим (ранобе). */

import { get, post, getConstants, imageServer, pageUrl, openExternal, toggleFullscreen, getBookmark, setBookmark, READING_FOLDER_ID, downloadManifest, downloadRead, downloadFile } from '../api.js';
import { bindActions, esc, icon, errorMessage, loading, toast } from '../ui.js';
import { history, settings, updateReader, user, siteById, site as siteState } from '../store.js';
import { chapterLabel, primaryBranch, siteUrl } from './title.js';
import { readHrefFor } from '../components.js';
import { dl, startDownload } from '../downloads.js';

const chaptersCache = new Map();
const RTL_TYPES = new Set([1, 4]); // Манга, OEL-манга
const primaryBranchId = (c) => c.branches?.[0]?.id;

/** Переход между главами внутри читалки не засоряет историю навигации. */
const go = (href) => location.replace(href);

export async function mount(root, params, query) {
  const ref = {
    slugUrl: decodeURIComponent(params[0]),
    volume: decodeURIComponent(params[1] || '0'),
    number: decodeURIComponent(params[2] || '0'),
    branchParam: decodeURIComponent(params[3] || '-'),
    site: Number(query?.site) || siteState.current || 1,
  };
  const reader = new Reader(root, ref);
  await reader.start();
  return () => reader.destroy();
}

/**
 * Текст главы -> безопасный HTML.
 * API отдаёт либо HTML-строку (<p data-paragraph-index="N">…</p>),
 * либо JSON-документ в стиле ProseMirror ({type:'doc', content:[…]}).
 */
function contentToHtml(content) {
  let html = '';
  let doc = null;
  if (typeof content === 'string') {
    // Совместимость: раньше JSON-документ мог быть сохранён строкой
    const trimmed = content.trim();
    if (trimmed.startsWith('{') && trimmed.includes('"type"')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.content)) doc = parsed;
      } catch {
        /* это обычный HTML, начинающийся с "{" */
      }
    }
    html = doc ? '' : content;
  } else if (content && typeof content === 'object' && Array.isArray(content.content)) {
    doc = content;
  }
  if (doc) html = docToHtml(doc);
  return sanitizeHtml(html);
}

const MARKS = { bold: 'strong', italic: 'em', underline: 'u', strike: 's', code: 'code', subscript: 'sub', superscript: 'sup' };

/** Преобразует JSON-документ в HTML; блокам присваивает последовательные data-paragraph-index. */
function docToHtml(doc) {
  let counter = 0;
  const escText = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const inline = (nodes) => (nodes || []).map((n) => {
    if (!n) return '';
    if (n.type === 'text') {
      let out = escText(n.text);
      for (const m of n.marks || []) {
        const tag = MARKS[m.type];
        if (m.type === 'link' && /^https?:\/\//i.test(m.attrs?.href || '')) out = `<a href="${escText(m.attrs.href)}">${out}</a>`;
        else if (tag) out = `<${tag}>${out}</${tag}>`;
      }
      return out;
    }
    if (n.type === 'hardBreak') return '<br>';
    if (n.type === 'image' && /^https?:\/\//i.test(n.attrs?.src || '')) return `<img src="${escText(n.attrs.src)}" alt="${escText(n.attrs.alt || '')}">`;
    if (Array.isArray(n.content)) return inline(n.content);
    return '';
  }).join('');

  const block = (n) => {
    counter += 1;
    const idx = ` data-paragraph-index="${counter}"`;
    if (!n) return '';
    switch (n.type) {
      case 'paragraph':
        return `<p${idx}>${inline(n.content)}</p>`;
      case 'heading': {
        const level = Math.min(6, Math.max(1, Number(n.attrs?.level) || 2));
        return `<h${level}${idx}>${inline(n.content)}</h${level}>`;
      }
      case 'blockquote':
        return `<blockquote${idx}>${inline(n.content)}</blockquote>`;
      case 'horizontalRule':
        return `<hr${idx}>`;
      case 'bulletList':
      case 'orderedList': {
        const tag = n.type === 'orderedList' ? 'ol' : 'ul';
        return `<${tag}${idx}>${(n.content || []).map((li) => `<li>${inline(li.content)}</li>`).join('')}</${tag}>`;
      }
      case 'codeBlock':
        return `<pre${idx}><code>${escText(inlineText(n.content))}</code></pre>`;
      default:
        // Неизвестный блок — разворачиваем содержимое в абзац
        return `<p${idx}>${inline(n.content)}</p>`;
    }
  };
  return (doc.content || []).map(block).join('');
}

function inlineText(nodes) {
  return (nodes || []).map((n) => (n?.type === 'text' ? n.text : n?.type === 'hardBreak' ? '\n' : inlineText(n?.content))).join('');
}

/** Оставляет в HTML главы только безопасные теги и атрибуты. */
function sanitizeHtml(html) {
  const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
  const ALLOWED = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BR', 'HR', 'STRONG', 'B', 'EM', 'I', 'U', 'S', 'SPAN', 'BLOCKQUOTE', 'UL', 'OL', 'LI', 'A', 'IMG', 'DIV', 'SUP', 'SUB', 'SMALL', 'CODE', 'PRE', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH']);
  const DROP = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'FORM', 'INPUT', 'BUTTON', 'VIDEO', 'AUDIO']);
  const elements = [...doc.body.querySelectorAll('*')].reverse();
  for (const el of elements) {
    if (DROP.has(el.tagName)) {
      el.remove();
      continue;
    }
    if (!ALLOWED.has(el.tagName)) {
      const frag = document.createDocumentFragment();
      while (el.firstChild) frag.appendChild(el.firstChild);
      el.replaceWith(frag);
      continue;
    }
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      const ok =
        name === 'data-paragraph-index' ||
        (el.tagName === 'A' && name === 'href' && /^https?:\/\//i.test(attr.value)) ||
        (el.tagName === 'IMG' && ((name === 'src' && /^https?:\/\//i.test(attr.value)) || name === 'alt'));
      if (!ok) el.removeAttribute(attr.name);
    }
  }
  return doc.body.innerHTML;
}

class Reader {
  constructor(root, ref) {
    this.root = root;
    this.ref = ref;
    this.site = ref.site;
    this.siteInfo = siteById(ref.site);
    this.ref.branchId = ref.branchParam === '-' || ref.branchParam === '' || ref.branchParam === 'null' ? null : ref.branchParam;
    this.s = settings.reader;
    this.chapters = [];
    this.chapter = null;
    this.index = -1;
    this.pages = [];
    this.page = 0;
    this.isText = false;
    this.textHtml = '';
    this.alive = true;
    this.io = null;
    this.hideTimer = null;
    this.uiHidden = false;
    this.viewedSent = false;
    this.saveTimer = null;
    this.cleanup = [];
  }

  // ------------------------------------------------------------------ запуск

  async start() {
    document.body.classList.add('reading');
    this.renderShell();
    try {
      const [constants, chapters, manga, manifest] = await Promise.all([
        getConstants(this.site).catch(() => null),
        this.loadChapters(),
        get(`/manga/${encodeURIComponent(this.ref.slugUrl)}`, { fields: ['rate', 'rate_avg'] }, this.site)
          .then((r) => r.data)
          .catch(() => null),
        downloadManifest(this.ref.slugUrl).catch(() => null),
      ]);
      if (!this.alive) return;
      this.constants = constants;
      this.manga = manga || (manifest?.title ? { ...manifest.title, cover: { default: manifest.title.cover, md: manifest.title.cover }, type: { label: manifest.title.type } } : null);
      this.chapters = chapters;
      // Какие главы есть на диске (для офлайн-переходов и пометки в списке)
      this.downloadedIds = new Set(Object.keys(manifest?.chapters || {}));
      this.dir = this.s.direction === 'auto' ? (RTL_TYPES.has(manga?.type?.id) ? 'rtl' : 'ltr') : this.s.direction;
      this.index = chapters.findIndex((c) => String(c.volume) === this.ref.volume && String(c.number) === this.ref.number);
      document.title = `${this.manga?.rus_name || this.manga?.name || ''} — ${this.siteInfo.name}`;
      this.renderChrome();
      await this.loadChapter();
    } catch (e) {
      if (this.alive) this.showError(e);
    }
  }

  async loadChapters() {
    const key = this.ref.slugUrl;
    if (!chaptersCache.has(key)) {
      let list;
      try {
        const r = await get(`/manga/${encodeURIComponent(key)}/chapters`, null, this.site);
        list = Array.isArray(r.data) ? r.data : [];
      } catch (e) {
        // Без сети берём список глав из скачанной копии
        const manifest = await downloadManifest(key).catch(() => null);
        list = Array.isArray(manifest?.chaptersList) ? manifest.chaptersList : null;
        if (!list) throw e;
        this.offline = true;
      }
      list = list.slice().sort((a, b) => (a.index || 0) - (b.index || 0));
      chaptersCache.set(key, list);
      if (chaptersCache.size > 12) chaptersCache.delete(chaptersCache.keys().next().value);
    }
    return chaptersCache.get(key);
  }

  chapterHref(i, branchId) {
    const c = this.chapters[i];
    return readHrefFor(this.ref.slugUrl, c?.volume ?? '0', c?.number ?? '0', branchId, this.site);
  }

  // Выбирает ветку перевода для соседней главы: ту же команду, если она есть.
  neighborBranch(c) {
    if (!c) return null;
    const same = this.ref.branchId != null ? c.branches?.find((b) => String(b.branch_id) === String(this.ref.branchId)) : null;
    return same ? same.branch_id : primaryBranch(c);
  }

  neighbor(dir) {
    let i = this.index;
    while (true) {
      i += dir;
      if (i < 0 || i >= this.chapters.length) return null;
      const c = this.chapters[i];
      if (!c.branches?.length) continue;
      const branchId = this.neighborBranch(c);
      // Офлайн: листаем только скачанные главы
      if (this.offline) {
        const b = c.branches.find((x) => String(x.branch_id) === String(branchId)) || c.branches[0];
        if (!this.downloadedIds?.has(String(b.id))) continue;
      }
      return { c, i, branchId };
    }
  }

  // ----------------------------------------------------------------- загрузка

  async loadChapter() {
    const c = this.chapters[this.index];
    if (!c) {
      this.showError(new Error('Глава не найдена. Возможно, у неё другой номер или том.'));
      return;
    }
    const body = this.root.querySelector('#reader-body');
    body.innerHTML = loading(`Загружаем ${chapterLabel(c)}…`);
    this.pages = [];
    this.isText = false;
    this.isLocal = false;
    this.viewedSent = false;
    try {
      // Скачанная глава? Читаем с диска, без сети.
      const local = await this.readLocal(c);
      if (!this.alive) return;
      if (local) {
        this.chapter = { ...(local.meta || {}), id: local.meta?.id ?? primaryBranchId(c) };
        this.isLocal = true;
        if (Array.isArray(local.pages) && local.pages.length) {
          this.pages = local.pages.map((p) => ({ local: p.file, width: p.width, height: p.height }));
        } else {
          // Текст: строка HTML или JSON-документ (как отдаёт API)
          const content = local.content;
          const hasText = typeof content === 'string' ? content.trim().length > 0 : !!(content && typeof content === 'object');
          if (hasText) {
            this.isText = true;
            this.textHtml = contentToHtml(content);
          }
        }
      } else {
        const q = { volume: c.volume, number: c.number };
        if (this.ref.branchId != null) q.branch_id = this.ref.branchId;
        const res = await get(`/manga/${encodeURIComponent(this.ref.slugUrl)}/chapter`, q, this.site);
        if (!this.alive) return;
        this.chapter = res.data || { ...c };
        this.pages = Array.isArray(res.data?.pages) ? res.data.pages : [];
        // Текстовая глава (ранобе): страниц нет, но есть текст в content (HTML или JSON-документ)
        const content = res.data?.content;
        const hasContent = typeof content === 'string' ? content.trim().length > 0 : !!(content && typeof content === 'object');
        if (!this.pages.length && hasContent) {
          this.isText = true;
          this.textHtml = contentToHtml(content);
        }
      }
      if (!this.pages.length && !this.isText) {
        const bundle = !this.isLocal && this.chapter?.bundle;
        body.innerHTML = `<div class="reader__notice">
          ${icon('lock', 'icon--lg')}
          <h3>В этой главе нет доступного содержимого</h3>
          <p class="muted">${bundle ? 'Глава входит в платный набор и открывается ключом на сайте.' : 'Возможно, глава ещё не загружена или доступна только после входа.'}</p>
          <div style="display:flex;gap:10px">
            ${user.data ? '' : `<button class="btn btn--primary" data-action="login">${icon('login', 'icon--sm')} Войти</button>`}
            <button class="btn" data-action="open-site">${icon('external', 'icon--sm')} Открыть на сайте</button>
          </div>
        </div>`;
        this.renderChrome();
        return;
      }
      const h = history.get(this.ref.slugUrl);
      this.resume = h && String(h.chapterId) === String(this.chapter.id) ? h : null;
      this.page = this.isText ? this.resume?.page || 1 : this.resume?.page ? Math.min(this.resume.page, this.pages.length) : 1;
      this.renderBody();
      this.renderChrome();
      // Позиция чтения — в закладку на сайте (если тайтл уже там)
      this.syncBookmark(false);
    } catch (e) {
      if (!this.alive) return;
      if (this.offline) {
        body.innerHTML = `<div class="reader__notice">
          ${icon('download', 'icon--lg')}
          <h3>Эта глава не скачана</h3>
          <p class="muted">Сейчас нет подключения к серверу, а этой главы нет на диске. Без интернета доступны только скачанные главы — они отмечены значком в списке.</p>
          <div style="display:flex;gap:10px">
            <button class="btn btn--primary" data-action="back">${icon('arrowLeft', 'icon--sm')} К списку глав</button>
          </div>
        </div>`;
        this.renderChrome();
        return;
      }
      this.showError(e);
    }
  }
  async readLocal(c) {
    if (!this.downloadedIds?.size || !c?.branches?.length) return null;
    const same = this.ref.branchId != null ? c.branches.find((b) => String(b.branch_id) === String(this.ref.branchId)) : null;
    const branch = same || c.branches[0];
    if (!this.downloadedIds.has(String(branch.id))) return null;
    const local = await downloadRead(this.ref.slugUrl, branch.id).catch(() => null);
    const hasPages = Array.isArray(local?.pages) && local.pages.length > 0;
    const hasText = local?.content != null && (typeof local.content === 'string' ? local.content.trim().length > 0 : typeof local.content === 'object');
    return local && (hasPages || hasText) ? local : null;
  }

  /** objectURL локальной страницы (с кэшем на время чтения главы). */
  async localUrl(i) {
    const p = this.pages[i];
    if (!p?.local) return '';
    if (!this.blobUrls) this.blobUrls = new Map();
    if (this.blobUrls.has(p.local)) return this.blobUrls.get(p.local);
    const buf = await downloadFile(this.ref.slugUrl, p.local, this.chapter.id);
    if (!buf || !buf.byteLength) throw new Error('Файл страницы не найден');
    const ext = (p.local.split('.').pop() || 'jpg').toLowerCase();
    const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : ext === 'avif' ? 'image/avif' : 'image/jpeg';
    const url = URL.createObjectURL(new Blob([buf], { type: mime }));
    this.blobUrls.set(p.local, url);
    return url;
  }

  serverFor(page, attempt = 0) {
    const order = this.s.quality === 'compressed' ? ['compress', 'main', 'secondary'] : ['main', 'secondary', 'compress'];
    const kind = order[Math.min(attempt, order.length - 1)];
    return imageServer(this.constants, kind);
  }

  // ----------------------------------------------------------------- разметка

  renderShell() {
    this.root.innerHTML = `<div class="reader" id="reader" data-mode="${this.s.mode}" data-width="${this.s.width}">
      <div class="reader__bar">
        <button class="btn btn--icon btn--ghost" data-action="back" title="Назад (Esc)">${icon('arrowLeft')}</button>
        <div class="reader__title" id="rtitle"></div>
        <select class="select" id="rselect" title="Выбрать главу"></select>
        <div class="drop" id="rdl-wrap">
          <button class="btn btn--icon btn--ghost" data-action="dl-menu" id="rdl-btn" title="Скачать для чтения без интернета">${icon('download')}</button>
          <div class="menu" id="rdl-menu">
            <div class="menu__hint">Скачать для офлайн-чтения</div>
            <button class="menu__item" data-action="dl-chapters" data-count="1">${icon('download', 'icon--sm')} Эта глава</button>
            <button class="menu__item" data-action="dl-chapters" data-count="5">${icon('download', 'icon--sm')} Эта и ещё 4 главы</button>
            <button class="menu__item" data-action="dl-chapters" data-count="10">${icon('download', 'icon--sm')} Эта и ещё 9 глав</button>
            <a class="menu__item" href="#/downloads">${icon('book', 'icon--sm')} Скачанные</a>
          </div>
        </div>
        <button class="btn btn--icon btn--ghost" data-action="settings" title="Настройки чтения">${icon('settings')}</button>
        <button class="btn btn--icon btn--ghost" data-action="site" title="Открыть на сайте">${icon('external')}</button>
        <button class="btn btn--icon btn--ghost" data-action="fullscreen" title="Во весь экран (F)">${icon('maximize')}</button>
      </div>
      <div class="reader__body" id="reader-body">${loading('Загрузка…')}</div>
      <div class="reader__bottom">
        <button class="btn" data-action="prev">${icon('chevronLeft', 'icon--sm')} Пред.</button>
        <div class="reader__pageinfo" id="rpageinfo"></div>
        <button class="btn" data-action="next">След. ${icon('chevronRight', 'icon--sm')}</button>
      </div>
      <div class="reader__progress"><i id="rprogress"></i></div>
      <div class="popover hidden" id="rsettings"></div>
    </div>`;
    this.el = this.root.querySelector('#reader');
    this.body = this.root.querySelector('#reader-body');
    this.bindEvents();
  }

  renderChrome() {
    const c = this.chapters[this.index];
    const title = this.root.querySelector('#rtitle');
    title.innerHTML = `${esc(this.manga?.rus_name || this.manga?.name || '')}<small>${c ? esc(chapterLabel(c)) : ''}</small>${this.isLocal ? `<span class="reader__offline" title="Глава прочитана с диска — интернет не нужен">${icon('download', 'icon--sm')} офлайн</span>` : ''}`;
    const sel = this.root.querySelector('#rselect');
    if (!sel.dataset.filled && this.chapters.length) {
      const groups = new Map();
      for (const ch of this.chapters) {
        const v = String(ch.volume ?? '0');
        if (!groups.has(v)) groups.set(v, []);
        groups.get(v).push(ch);
      }
      sel.innerHTML = [...groups.keys()]
        .sort((a, b) => Number(a) - Number(b))
        .map((v) => `<optgroup label="${v === '0' ? 'Без тома' : `Том ${v}`}">${groups
          .get(v)
          .map((ch) => `<option value="${ch.index}" ${ch.index === this.index ? 'selected' : ''}>${esc(chapterLabel(ch))}${ch.name ? ` — ${esc(ch.name)}` : ''}</option>`)
          .join('')}</optgroup>`)
        .join('');
      sel.dataset.filled = '1';
    } else if (this.chapters.length) {
      sel.value = String(this.index);
    }
    const prev = this.neighbor(-1);
    const next = this.neighbor(1);
    this.root.querySelector('[data-action="prev"]').disabled = !prev;
    this.root.querySelector('[data-action="next"]').disabled = !next;
    const dlBtn = this.root.querySelector('#rdl-btn');
    if (dlBtn) {
      dlBtn.classList.toggle('is-active', !!this.isLocal);
      dlBtn.title = this.isLocal ? 'Глава скачана — доступна без интернета' : 'Скачать для чтения без интернета';
    }
    this.renderSettings();
    this.updatePageInfo();
  }

  /** Скачать текущую главу и N-1 следующих (ещё не скачанных). */
  async downloadChapters(n) {
    if (!this.manga || this.index < 0) return;
    const list = [];
    for (const c of this.chapters.slice(this.index)) {
      if (list.length >= n) break;
      if (!c.branches?.length) continue;
      const same = this.ref.branchId != null ? c.branches.find((b) => String(b.branch_id) === String(this.ref.branchId)) : null;
      const b = same || c.branches[0];
      if (dl.isDownloaded(this.ref.slugUrl, b.id)) continue;
      list.push({ ...c, branches: [b] });
    }
    this.root.querySelector('#rdl-menu')?.classList.remove('is-open');
    await startDownload(this.manga, this.ref.slugUrl, this.site, this.chapters, list);
  }

  seg(key, options, current, label) {
    return `<div class="popover__group"><label>${label}</label><div class="seg" data-seg="${key}">${options
      .map(([v, t]) => `<button class="${String(v) === String(current) ? 'is-active' : ''}" data-set="${key}" data-value="${v}">${t}</button>`)
      .join('')}</div></div>`;
  }

  renderSettings() {
    const box = this.root.querySelector('#rsettings');
    if (!box) return;
    if (this.isText) {
      const t = this.s.text;
      box.innerHTML = `
        ${this.seg('font', [['serif', 'С засечками'], ['sans', 'Без засечек']], t.font, 'Шрифт')}
        ${this.seg('fontSize', [[16, '16'], [18, '18'], [20, '20'], [22, '22'], [24, '24']], t.fontSize, 'Размер текста')}
        ${this.seg('lineHeight', [[1.5, 'Плотно'], [1.75, 'Обычно'], [2, 'Свободно']], t.lineHeight, 'Междустрочный интервал')}
        ${this.seg('width', [[700, 'Узкая'], [860, 'Средняя'], [1040, 'Широкая']], t.width, 'Ширина текста')}
        ${user.data ? this.seg('syncBookmarks', [['auto', 'Синхр. + «Читаю»'], ['sync', 'Только синхр.'], ['off', 'Выкл']], this.s.syncBookmarks, 'Закладки сайта') : ''}
        <div class="faint" style="font-size:12px;line-height:1.5">Клавиши: ← → — смена главы, Пробел — прокрутка, F — во весь экран, Esc — назад.</div>`;
    } else {
      const paged = this.s.mode === 'paged';
      box.innerHTML = `
        ${this.seg('mode', [['vertical', 'Вебтун'], ['paged', 'Страницы']], this.s.mode, 'Режим чтения')}
        ${paged ? this.seg('direction', [['ltr', '← Слева направо'], ['rtl', 'Справа налево →']], this.s.direction === 'auto' ? this.dir : this.s.direction, 'Направление') : ''}
        ${paged ? this.seg('fit', [['contain', 'Целиком'], ['width', 'По ширине'], ['original', 'Оригинал']], this.s.fit, 'Вписать страницу') : ''}
        ${!paged ? this.seg('width', [['auto', 'Авто'], ['full', 'Вся ширина'], ['original', 'Оригинал']], this.s.width, 'Ширина ленты') : ''}
        ${this.seg('quality', [['original', 'Оригинал'], ['compressed', 'Сжатые']], this.s.quality, 'Качество картинок')}
        ${user.data ? this.seg('syncBookmarks', [['auto', 'Синхр. + «Читаю»'], ['sync', 'Только синхр.'], ['off', 'Выкл']], this.s.syncBookmarks, 'Закладки сайта') : ''}
        ${user.data ? `<label class="chk"><input type="checkbox" id="rmark" ${this.s.markViewed ? 'checked' : ''}> Отмечать прочитанное на сайте</label>` : ''}
        <div class="faint" style="font-size:12px;line-height:1.5">Клавиши: ← → — страница/глава, Пробел — листать, F — во весь экран, Esc — назад.</div>`;
      box.querySelector('#rmark')?.addEventListener('change', (ev) => {
        updateReader({ markViewed: ev.target.checked });
        this.s = settings.reader;
      });
    }
    box.querySelectorAll('[data-set]').forEach((b) => b.addEventListener('click', () => this.applySetting(b.dataset.set, b.dataset.value)));
  }

  applySetting(key, value) {
    const textKeys = new Set(['font', 'fontSize', 'lineHeight', 'width']);
    if (this.isText && textKeys.has(key)) {
      const v = isNaN(Number(value)) ? value : Number(value);
      updateReader({ text: { ...this.s.text, [key]: v } });
      this.s = settings.reader;
      this.applyTextStyle();
    } else {
      updateReader({ [key]: value });
      this.s = settings.reader;
      if (key === 'direction') this.dir = value === 'auto' ? (RTL_TYPES.has(this.manga?.type?.id) ? 'rtl' : 'ltr') : value;
      if (key === 'mode' && !this.isText) {
        this.el.dataset.mode = value;
        this.renderBody();
      } else if (key === 'quality') {
        this.renderBody(true);
      } else if (!this.isText) {
        this.el.dataset.mode = this.s.mode;
        this.el.dataset.width = this.s.width;
        this.el.classList.toggle('reader--fit-width', this.s.fit === 'width');
        this.el.classList.toggle('reader--original', this.s.fit === 'original');
      }
    }
    this.renderSettings();
    this.updatePageInfo();
  }

  // --------------------------------------------------------------- тело (режимы)

  renderBody(keepPage = false) {
    if (!this.pages.length && !this.isText) return;
    this.cleanupBody();
    if (!keepPage) this.page = this.page || 1;
    if (this.isText) this.renderText();
    else if (this.s.mode === 'paged') this.renderPaged();
    else this.renderVertical();
    this.el.dataset.mode = this.isText ? 'text' : this.s.mode;
    this.el.dataset.width = this.s.width;
    this.el.classList.toggle('reader--fit-width', this.s.fit === 'width');
    this.el.classList.toggle('reader--original', this.s.fit === 'original');
  }

  cleanupBody() {
    for (const fn of this.cleanup.splice(0)) fn();
    this.io?.disconnect();
    this.io = null;
  }

  endBar() {
    const prevN = this.neighbor(-1);
    const nextN = this.neighbor(1);
    return `<div class="reader__end">
        <button class="btn" data-action="prev" ${prevN ? '' : 'disabled'}>${icon('chevronLeft', 'icon--sm')} Пред. глава</button>
        <div class="reader__end-info">${nextN ? `Дальше — ${esc(chapterLabel(nextN.c))}` : 'Это последняя глава'}</div>
        <button class="btn btn--primary" data-action="next" ${nextN ? '' : 'disabled'}>След. глава ${icon('chevronRight', 'icon--sm')}</button>
      </div>`;
  }

  /** Общее для лент: восстановление позиции и отслеживание прокрутки. */
  setupScroll(scroller, pageEls) {
    this.scroller = scroller;
    this.pageEls = pageEls;
    const idx = Math.max(0, Math.min(this.page, pageEls.length) - 1);
    const frac = this.resume && this.resume.page === idx + 1 ? Number(this.resume.scroll) || 0 : 0;
    if (idx > 0 || frac > 0) {
      const target = pageEls[idx];
      const go = () => {
        scroller.scrollTop = target.offsetTop + frac * target.offsetHeight - 56;
      };
      requestAnimationFrame(go);
      setTimeout(go, 150);
    } else {
      scroller.scrollTop = 0;
    }
    const onScroll = () => this.onScroll();
    scroller.addEventListener('scroll', onScroll, { passive: true });
    this.cleanup.push(() => scroller.removeEventListener('scroll', onScroll));
    this.updatePageInfo();
  }

  renderText() {
    this.body.innerHTML = `<div class="reader__scroll" id="rscroll">
      <article class="text-reader" id="rtext" lang="ru" data-font="${esc(this.s.text.font)}">${this.textHtml}</article>
      ${this.endBar()}
    </div>`;
    const scroller = this.body.querySelector('#rscroll');
    const article = this.body.querySelector('#rtext');
    this.applyTextStyle(article);
    // «Страницы» в тексте — абзацы (или любые блоки, если разметки с индексами нет)
    let els = [...article.querySelectorAll('[data-paragraph-index]')];
    if (!els.length) els = [...article.querySelectorAll('p, h1, h2, h3, h4, h5, h6, li, img, blockquote')];
    if (!els.length) els = [article];
    this.pages = els.map(() => ({}));
    this.page = Math.min(this.page || 1, els.length);
    this.setupScroll(scroller, els);
    // Ссылки внутри текста — в браузер; выделение текста разрешено
    const onClick = (ev) => {
      const a = ev.target.closest('a');
      if (a && a.href) {
        ev.preventDefault();
        openExternal(a.href);
      }
    };
    article.addEventListener('click', onClick);
    this.cleanup.push(() => article.removeEventListener('click', onClick));
  }

  applyTextStyle(article) {
    const t = this.s.text;
    const el = article || this.body.querySelector('#rtext');
    if (!el) return;
    el.dataset.font = t.font;
    el.style.setProperty('--tr-size', `${t.fontSize}px`);
    el.style.setProperty('--tr-lh', String(t.lineHeight));
    el.style.setProperty('--tr-width', `${t.width}px`);
  }

  renderVertical() {
    const widthMode = this.s.width;
    this.body.innerHTML = `<div class="reader__scroll" id="rscroll"><div class="reader__pages" id="rpages">${this.pages
      .map((p, i) => {
        const w = Number(p.width) || 0;
        const hgt = Number(p.height) || 0;
        const styles = [];
        if (widthMode === 'original' && w) styles.push(`width:${w}px`);
        if (w && hgt) styles.push(`aspect-ratio:${w}/${hgt}`);
        return `<div class="page" data-i="${i}"${styles.length ? ` style="${styles.join(';')}"` : ''}>
          <div class="page__ph"><span class="spinner spinner--sm"></span></div>
          <img alt="" decoding="async" data-i="${i}">
        </div>`;
      })
      .join('')}</div>${this.endBar()}</div>`;
    const scroller = this.body.querySelector('#rscroll');
    const pagesEls = [...this.body.querySelectorAll('.page')];

    // Ленивая загрузка: первая страница сразу, остальные при приближении.
    const load = (el) => {
      const i = Number(el.dataset.i);
      const img = el.querySelector('img');
      if (!img || img.dataset.started) return;
      img.dataset.started = '1';
      const attempt = Number(img.dataset.attempt || 0);
      img.onerror = () => {
        if (attempt < 2) {
          img.dataset.attempt = attempt + 1;
          img.dataset.started = '';
          load(el);
        } else {
          el.classList.add('is-error');
          el.querySelector('.page__ph').innerHTML = `<div class="page__ph"><div style="display:flex;flex-direction:column;align-items:center;gap:8px"><span>Не загрузилась</span><button class="btn btn--sm page__retry" data-action="retry-page" data-i="${i}">Повторить</button></div></div>`;
        }
      };
      img.onload = () => {
        img.classList.add('is-loaded');
        el.style.aspectRatio = '';
        el.querySelector('.page__ph')?.remove();
      };
      if (this.pages[i].local) {
        this.localUrl(i)
          .then((u) => {
            img.src = u;
          })
          .catch(() => img.onerror());
        return;
      }
      img.src = pageUrl(this.pages[i], this.serverFor(this.pages[i], attempt), this.site);
    };
    this.loadPageEl = load;

    this.io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) if (e.isIntersecting) load(e.target);
      },
      { root: scroller, rootMargin: '1400px 0px' }
    );
    pagesEls.forEach((el) => this.io.observe(el));
    pagesEls.slice(0, 2).forEach(load);

    this.setupScroll(scroller, pagesEls);

    const onClick = (ev) => {
      if (ev.target.closest('button, a, .reader__end')) return;
      this.toggleUiByClick();
    };
    scroller.addEventListener('click', onClick);
    this.cleanup.push(() => scroller.removeEventListener('click', onClick));
  }

  renderPaged() {
    this.body.innerHTML = `<div class="reader__stage" id="rstage"><img id="rimg" alt="" draggable="false"></div>
      <div class="hit hit--l" data-action="hit-l"></div>
      <div class="hit hit--c" data-action="hit-c"></div>
      <div class="hit hit--r" data-action="hit-r"></div>
      <div class="reader__counter" id="rcounter"></div>`;
    this.img = this.body.querySelector('#rimg');
    this.img.onerror = () => {
      const attempt = Number(this.img.dataset.attempt || 0);
      if (attempt < 2) {
        this.img.dataset.attempt = attempt + 1;
        this.setImg(this.page);
      } else {
        this.img.classList.add('is-loaded');
        this.img.style.opacity = '0.05';
        toastImageError();
      }
    };
    this.img.onload = () => this.img.classList.add('is-loaded');
    this.showPage(this.page);
    // Клик по центру — показать/скрыть панель, по краям — листать.
    const onClick = (ev) => {
      const hit = ev.target.closest('.hit');
      if (!hit) return;
      const a = hit.dataset.action;
      if (a === 'hit-c') this.toggleUiByClick();
      else {
        const left = a === 'hit-l';
        const forward = this.dir === 'rtl' ? left : !left;
        this.navPage(forward ? 1 : -1);
      }
    };
    this.body.addEventListener('click', onClick);
    this.cleanup.push(() => this.body.removeEventListener('click', onClick));
    this.updatePageInfo();
  }

  setImg(n) {
    const p = this.pages[n - 1];
    const attempt = Number(this.img.dataset.attempt || 0);
    this.img.classList.remove('is-loaded');
    this.img.style.opacity = '';
    if (p?.local) {
      this.localUrl(n - 1)
        .then((u) => {
          this.img.src = u;
        })
        .catch(() => this.img.onerror());
      return;
    }
    this.img.src = pageUrl(p, this.serverFor(p, attempt), this.site);
  }

  showPage(n, preload = true) {
    const total = this.pages.length;
    n = Math.max(1, Math.min(total, n));
    if (n !== this.page) this.img.dataset.attempt = '0';
    this.page = n;
    this.setImg(n);
    if (preload) {
      for (const k of [1, 2, 3, -1]) {
        const j = n - 1 + k;
        if (j >= 0 && j < total) {
          if (this.pages[j].local) {
            this.localUrl(j).catch(() => {});
          } else {
            const im = new Image();
            im.src = pageUrl(this.pages[j], this.serverFor(this.pages[j]), this.site);
          }
        }
      }
    }
    this.updatePageInfo();
    this.scheduleSave();
    if (n === total) this.markViewed();
  }

  navPage(dir) {
    const next = this.page + dir;
    if (next < 1) {
      const p = this.neighbor(-1);
      if (p) go(this.chapterHref(p.i, p.branchId));
      return;
    }
    if (next > this.pages.length) {
      const n = this.neighbor(1);
      if (n) go(this.chapterHref(n.i, n.branchId));
      return;
    }
    this.showPage(next);
  }

  navChapter(dir) {
    const n = this.neighbor(dir);
    if (n) go(this.chapterHref(n.i, n.branchId));
  }

  // ------------------------------------------------------------------ скролл

  onScroll() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = null;
      const sc = this.scroller;
      const els = this.pageEls;
      if (!sc || !els) return;
      const ref = sc.getBoundingClientRect().top + 70;
      let cur = 1;
      for (let i = 0; i < els.length; i++) {
        if (els[i].getBoundingClientRect().top <= ref) cur = i + 1;
        else break;
      }
      if (cur !== this.page) {
        this.page = cur;
        this.updatePageInfo();
      }
      const max = sc.scrollHeight - sc.clientHeight;
      this.setProgress(max > 0 ? sc.scrollTop / max : 1);
      if (max > 0 && sc.scrollTop >= max - 40) this.markViewed();
      this.scheduleSave();
    });
  }

  setProgress(v) {
    const bar = this.root.querySelector('#rprogress');
    if (bar) bar.style.width = `${Math.round(Math.max(0, Math.min(1, v)) * 100)}%`;
  }

  updatePageInfo() {
    const info = this.root.querySelector('#rpageinfo');
    const counter = this.root.querySelector('#rcounter');
    const total = this.pages.length;
    const text = total ? (this.isText ? `Абзац ${this.page} / ${total}` : `${this.page} / ${total}`) : '';
    if (info) info.textContent = text;
    if (counter) counter.textContent = `${this.page} / ${total}`;
    if (!this.isText && this.s.mode === 'paged') this.setProgress(this.page / total);
  }

  // ------------------------------------------------------------------ история

  scrollFrac() {
    const el = this.pageEls?.[this.page - 1];
    const sc = this.scroller;
    if (!el || !sc) return 0;
    const h = el.offsetHeight || 1;
    const top = el.getBoundingClientRect().top - sc.getBoundingClientRect().top;
    return Math.max(0, Math.min(1, -top / h));
  }

  scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveProgress(), 700);
  }

  saveProgress() {
    clearTimeout(this.saveTimer);
    if (!this.chapter || !this.pages.length || this.index < 0) return;
    const c = this.chapters[this.index];
    const m = this.manga || {};
    const prev = history.get(this.ref.slugUrl);
    const cover = m.cover?.md || m.cover?.default || prev?.cover || '';
    const type = (typeof m.type === 'object' ? m.type?.label : m.type) || prev?.type || '';
    const rating = m.rating?.averageFormated || prev?.rating || '';
    history.update({
      slugUrl: this.ref.slugUrl,
      site: this.site,
      title: m.rus_name || m.name || prev?.title || this.ref.slugUrl,
      cover,
      type,
      rating,
      chapterId: this.chapter.id,
      chapterIndex: this.index,
      chapterLabel: chapterLabel(c),
      volume: c.volume,
      number: c.number,
      branchId: this.ref.branchId,
      page: this.page,
      pages: this.pages.length,
      scroll: this.s.mode === 'vertical' || this.isText ? this.scrollFrac() : 0,
      mode: this.isText ? 'text' : this.s.mode,
    });
  }

  async markViewed() {
    if (this.viewedSent || !user.data || !this.chapter?.id) return;
    this.viewedSent = true;
    if (this.s.markViewed) {
      try {
        await post(`/manga/${encodeURIComponent(this.ref.slugUrl)}/chapters/${this.chapter.id}/view`, {}, null, this.site);
      } catch {
        /* не критично */
      }
    }
    // Дочитали главу — можно добавить тайтл в «Читаю», как это делает сайт
    this.syncBookmark(true);
  }

  /**
   * Синхронизация позиции чтения с закладками сайта.
   * allowAdd — разрешено ли создавать закладку в «Читаю», если её ещё нет.
   */
  async syncBookmark(allowAdd) {
    const mode = this.s.syncBookmarks;
    if (!user.data || mode === 'off' || !this.chapter?.id || this.index < 0) return;
    if (this.bookmark === undefined) this.bookmark = await getBookmark(this.ref.slugUrl, this.site).catch(() => null);
    if (!this.bookmark && !(mode === 'auto' && allowAdd)) return;
    const status = this.bookmark?.status || READING_FOLDER_ID;
    try {
      const data = await setBookmark({
        mediaSlug: this.ref.slugUrl,
        status,
        itemId: this.chapter.id,
        progress: null,
        itemNumber: this.index,
        site: this.site,
      });
      if (data) this.bookmark = data;
    } catch {
      /* закладки — не критичная функция */
    }
  }

  // ------------------------------------------------------------------ прочее

  toggleUi(force) {
    const next = typeof force === 'boolean' ? force : !this.uiHidden;
    if (next === this.uiHidden) return;
    this.uiHidden = next;
    this.el.classList.toggle('hide-ui', this.uiHidden);
    if (!this.uiHidden) this.scheduleHide();
  }

  /** Клик по экрану: показывает/прячет панель, но не сразу после показа движением мыши. */
  toggleUiByClick() {
    if (Date.now() - (this.lastReveal || 0) < 600) return;
    this.toggleUi();
  }

  scheduleHide() {
    clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      if (!this.el.classList.contains('is-hover')) this.toggleUi();
    }, 4000);
  }

  showError(e) {
    this.body.innerHTML = `<div class="reader__notice">
      ${icon('alert', 'icon--lg')}
      <h3>Не удалось открыть главу</h3>
      <p class="muted">${esc(errorMessage(e))}</p>
      <div style="display:flex;gap:10px">
        <button class="btn btn--primary" data-action="retry">${icon('refresh', 'icon--sm')} Повторить</button>
        <button class="btn" data-action="back">${icon('arrowLeft', 'icon--sm')} Назад</button>
      </div>
    </div>`;
  }

  bindEvents() {
    const onKey = (ev) => {
      if (ev.target.closest('select, input, textarea')) return;
      const paged = !this.isText && this.s.mode === 'paged';
      switch (ev.key) {
        case 'Escape':
          if (!this.root.querySelector('#rsettings').classList.contains('hidden')) {
            this.root.querySelector('#rsettings').classList.add('hidden');
          } else this.back();
          break;
        case 'ArrowRight':
          ev.preventDefault();
          if (paged) {
            if (ev.shiftKey) this.navChapter(1);
            else this.navPage(this.dir === 'rtl' ? -1 : 1);
          } else this.navChapter(1);
          break;
        case 'ArrowLeft':
          ev.preventDefault();
          if (paged) {
            if (ev.shiftKey) this.navChapter(-1);
            else this.navPage(this.dir === 'rtl' ? 1 : -1);
          } else this.navChapter(-1);
          break;
        case ' ':
        case 'PageDown':
          ev.preventDefault();
          if (paged) this.navPage(1);
          else this.scrollByPage(1);
          break;
        case 'PageUp':
          ev.preventDefault();
          if (paged) this.navPage(-1);
          else this.scrollByPage(-1);
          break;
        case 'Home':
          if (paged) this.showPage(1);
          else this.scroller?.scrollTo({ top: 0 });
          break;
        case 'End':
          if (paged) this.showPage(this.pages.length);
          else this.scroller?.scrollTo({ top: this.scroller.scrollHeight });
          break;
        case 'f':
        case 'F':
        case 'а':
        case 'А':
          toggleFullscreen();
          break;
        case 'm':
        case 'M':
        case 'ь':
        case 'Ь':
          if (!this.isText) this.applySetting('mode', this.s.mode === 'paged' ? 'vertical' : 'paged');
          break;
        default:
          return;
      }
    };
    window.addEventListener('keydown', onKey);
    this.cleanupGlobal = () => window.removeEventListener('keydown', onKey);

    const onMove = () => {
      if (this.uiHidden) {
        this.toggleUi(false);
        this.lastReveal = Date.now();
      } else this.scheduleHide();
    };
    this.el.addEventListener('mousemove', onMove);
    const onEnter = () => this.el.classList.add('is-hover');
    const onLeave = () => this.el.classList.remove('is-hover');
    this.el.querySelector('.reader__bar').addEventListener('mouseenter', onEnter);
    this.el.querySelector('.reader__bar').addEventListener('mouseleave', onLeave);
    this.el.querySelector('.reader__bottom').addEventListener('mouseenter', onEnter);
    this.el.querySelector('.reader__bottom').addEventListener('mouseleave', onLeave);
    this.cleanupHover = () => {
      this.el?.removeEventListener('mousemove', onMove);
    };

    const siteLink = () => openExternal(siteUrl(this.manga || {}, this.ref.slugUrl, this.site));
    this.unbind = bindActions(this.el, {
      back: () => this.back(),
      retry: () => this.loadChapter(),
      'dl-menu': () => this.root.querySelector('#rdl-menu')?.classList.toggle('is-open'),
      'dl-chapters': (el) => this.downloadChapters(Number(el.dataset.count) || 1),
      'retry-page': (el) => {
        const pageEl = this.pageEls?.[Number(el.dataset.i)];
        if (!pageEl) return;
        const img = pageEl.querySelector('img');
        img.dataset.attempt = 0;
        img.dataset.started = '';
        pageEl.classList.remove('is-error');
        pageEl.querySelector('.page__ph').innerHTML = `<div class="page__ph"><span class="spinner spinner--sm"></span></div>`;
        this.loadPageEl(pageEl);
      },
      prev: () => (this.s.mode === 'paged' && !this.isText ? this.navPage(-1) : this.navChapter(-1)),
      next: () => (this.s.mode === 'paged' && !this.isText ? this.navPage(1) : this.navChapter(1)),
      settings: () => this.root.querySelector('#rsettings').classList.toggle('hidden'),
      fullscreen: () => toggleFullscreen(),
      site: siteLink,
      'open-site': siteLink,
      login: () => document.dispatchEvent(new CustomEvent('ml:login')),
    });

    const sel = this.root.querySelector('#rselect');
    const onSelect = () => {
      const i = Number(sel.value);
      if (!Number.isNaN(i) && i !== this.index) {
        const c = this.chapters[i];
        const keep = this.ref.branchId != null && c.branches?.some((b) => String(b.branch_id) === String(this.ref.branchId));
        go(this.chapterHref(i, keep ? this.ref.branchId : primaryBranch(c)));
      }
    };
    sel.addEventListener('change', onSelect);
    this.cleanupSelect = () => sel.removeEventListener('change', onSelect);

    this.el.addEventListener('click', (ev) => {
      if (!ev.target.closest('#rsettings, [data-action="settings"]')) this.root.querySelector('#rsettings').classList.add('hidden');
      if (!ev.target.closest('#rdl-wrap')) this.root.querySelector('#rdl-menu')?.classList.remove('is-open');
    });
    // Когда глава доскачалась — подсвечиваем кнопку скачивания
    this.cleanupDl = dl.subscribe(() => {
      if (!this.alive || !this.chapter?.id) return;
      const on = dl.isDownloaded(this.ref.slugUrl, this.chapter.id);
      this.isLocal = this.isLocal || on;
      const b = this.root.querySelector('#rdl-btn');
      if (b) {
        b.classList.toggle('is-active', on);
        b.title = on ? 'Глава скачана — доступна без интернета' : 'Скачать для чтения без интернета';
      }
    });
    this.scheduleHide();
  }

  scrollByPage(dir) {
    const sc = this.scroller;
    if (!sc) return;
    sc.scrollBy({ top: dir * Math.round(window.innerHeight * 0.85), behavior: 'smooth' });
  }

  back() {
    this.saveProgress();
    location.hash = `#/manga/${encodeURIComponent(this.ref.slugUrl)}?site=${this.site}`;
  }

  destroy() {
    this.alive = false;
    this.saveProgress();
    clearTimeout(this.hideTimer);
    clearTimeout(this.saveTimer);
    if (this._raf) cancelAnimationFrame(this._raf);
    if (this.blobUrls) {
      for (const u of this.blobUrls.values()) URL.revokeObjectURL(u);
      this.blobUrls = null;
    }
    this.cleanupBody();
    this.cleanupGlobal?.();
    this.cleanupHover?.();
    this.cleanupSelect?.();
    this.cleanupDl?.();
    this.unbind?.();
    document.body.classList.remove('reading');
    document.title = `${this.siteInfo.name}`;
  }
}

let toastShown = 0;
function toastImageError() {
  if (Date.now() - toastShown < 5000) return;
  toastShown = Date.now();
  toast('Страница не загрузилась. Попробуйте сменить качество в настройках.', 'error');
}
