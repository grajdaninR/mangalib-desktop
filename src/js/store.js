/* Локальное состояние: настройки, история чтения, избранное. */

const NS = 'mangalib.desktop/';

function load(key, def) {
  try {
    const raw = localStorage.getItem(NS + key);
    if (raw == null) return def;
    const v = JSON.parse(raw);
    return v ?? def;
  } catch {
    return def;
  }
}

function save(key, value) {
  try {
    localStorage.setItem(NS + key, JSON.stringify(value));
  } catch {
    /* квота — игнорируем */
  }
}

export const isAuthorized = () => load('authorized', false);
export const setAuthorized = (v) => save('authorized', !!v);

// ---------------------------------------------------------------------------
// Сайты сети SocialLIB
// ---------------------------------------------------------------------------

export const SITES = [
  { id: 1, name: 'MangaLib', host: 'mangalib.me', model: 'manga', color: '#ff7a1a', isText: false },
  { id: 3, name: 'RanobeLib', host: 'ranobelib.me', model: 'ranobe', color: '#5aa9ff', isText: true },
  { id: 4, name: 'HentaiLib', host: 'hentailib.me', model: 'manga', color: '#ff4d8d', isText: false },
  { id: 2, name: 'SlashLib', host: 'slashlib.me', model: 'manga', color: '#b051ff', isText: false },
];

export const siteById = (id) => SITES.find((s) => s.id === Number(id)) || SITES[0];
export const siteName = (id) => siteById(id).name;

/** Текущий сайт (контекст каталога, главной, поиска). */
export const site = { current: load('site', 1) };
if (!SITES.some((s) => s.id === site.current)) site.current = 1;

export function setSite(id) {
  const s = siteById(id);
  if (s.id === site.current) return;
  site.current = s.id;
  save('site', s.id);
  document.dispatchEvent(new CustomEvent('ml:site'));
}

// ---------------------------------------------------------------------------
// Настройки
// ---------------------------------------------------------------------------

const DEFAULT_SETTINGS = {
  reader: {
    mode: 'vertical',      // vertical | paged
    direction: 'auto',     // auto | ltr | rtl
    quality: 'original',   // original | compressed
    width: 'auto',         // auto | full | original
    fit: 'contain',        // contain | width | original (для постраничного режима)
    markViewed: true,      // отправлять на сервер отметку о прочитании
    syncBookmarks: 'auto', // auto — синхронизировать прогресс и добавлять в «Читаю»; sync — только синхронизировать; off
    text: {                // текстовая читалка (ранобе)
      fontSize: 18,
      font: 'serif',
      lineHeight: 1.75,
      width: 760,
    },
  },
};

export const settings = load('settings', DEFAULT_SETTINGS);
if (!settings.reader) settings.reader = { ...DEFAULT_SETTINGS.reader };
settings.reader = { ...DEFAULT_SETTINGS.reader, ...settings.reader };
settings.reader.text = { ...DEFAULT_SETTINGS.reader.text, ...(settings.reader.text || {}) };

export function saveSettings() {
  save('settings', settings);
}

export function updateReader(patch) {
  Object.assign(settings.reader, patch);
  saveSettings();
}

// ---------------------------------------------------------------------------
// Пользователь
// ---------------------------------------------------------------------------

export const user = { data: null };
export const setUser = (u) => {
  user.data = u;
  if (u) {
    setAuthorized(true);
    save('user', u);
  } else {
    save('user', null);
  }
};
export const cachedUser = () => load('user', null);

// ---------------------------------------------------------------------------
// История чтения
// ---------------------------------------------------------------------------

const HISTORY_LIMIT = 300;

export const history = {
  all() {
    const list = load('history', []);
    return Array.isArray(list) ? list : [];
  },
  get(slugUrl) {
    return this.all().find((h) => h.slugUrl === slugUrl) || null;
  },
  update(entry) {
    const list = this.all().filter((h) => h.slugUrl !== entry.slugUrl);
    entry.updatedAt = Date.now();
    list.unshift(entry);
    save('history', list.slice(0, HISTORY_LIMIT));
    document.dispatchEvent(new CustomEvent('ml:history'));
  },
  remove(slugUrl) {
    save('history', this.all().filter((h) => h.slugUrl !== slugUrl));
    document.dispatchEvent(new CustomEvent('ml:history'));
  },
  clear() {
    save('history', []);
    document.dispatchEvent(new CustomEvent('ml:history'));
  },
};

// ---------------------------------------------------------------------------
// Избранное
// ---------------------------------------------------------------------------

export const favorites = {
  all() {
    const list = load('favorites', []);
    return Array.isArray(list) ? list : [];
  },
  has(slugUrl) {
    return this.all().some((f) => f.slugUrl === slugUrl);
  },
  toggle(item) {
    const list = this.all();
    const idx = list.findIndex((f) => f.slugUrl === item.slugUrl);
    if (idx >= 0) {
      list.splice(idx, 1);
      save('favorites', list);
      document.dispatchEvent(new CustomEvent('ml:favorites'));
      return false;
    }
    list.unshift({
      id: item.id,
      slugUrl: item.slugUrl,
      slug: item.slug,
      site: item.site || site.current,
      title: item.rus_name || item.name,
      cover: item.cover?.md || item.cover?.default || item.cover?.thumbnail || '',
      type: item.type?.label || '',
      rating: item.rating?.averageFormated || '',
      addedAt: Date.now(),
    });
    save('favorites', list);
    document.dispatchEvent(new CustomEvent('ml:favorites'));
    return true;
  },
  remove(slugUrl) {
    save('favorites', this.all().filter((f) => f.slugUrl !== slugUrl));
    document.dispatchEvent(new CustomEvent('ml:favorites'));
  },
  clear() {
    save('favorites', []);
    document.dispatchEvent(new CustomEvent('ml:favorites'));
  },
};
