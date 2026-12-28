/* Библиотека: история чтения и избранное (хранятся локально). */

import { card, readHrefFor } from '../components.js';
import { bindActions, emptyBox, esc, icon, lazyImages, toast } from '../ui.js';
import { favorites, history, user } from '../store.js';
import { dl } from '../downloads.js';

export async function mount(root, params, query) {
  const tab = query.tab === 'favorites' ? 'favorites' : 'history';

  root.innerHTML = `<div class="container">
    <div class="page-head">
      <div><h1>${icon('bookmark')} Библиотека</h1><p>История и избранное сохраняются на этом компьютере.</p></div>
      <button class="btn btn--sm" data-action="clear">${icon('trash', 'icon--sm')} Очистить вкладку</button>
    </div>
    <div class="tabs">
      <button class="tab ${tab === 'history' ? 'is-active' : ''}" data-action="tab" data-tab="history">${icon('clock', 'icon--sm')} История <small>${history.all().length}</small></button>
      <button class="tab ${tab === 'favorites' ? 'is-active' : ''}" data-action="tab" data-tab="favorites">${icon('heart', 'icon--sm')} Избранное <small>${favorites.all().length}</small></button>
      ${user.data ? `<a class="tab" href="#/bookmarks">${icon('bookmark', 'icon--sm')} Закладки сайта</a>` : ''}
      <a class="tab" href="#/downloads" data-tab="downloads">${icon('download', 'icon--sm')} Скачанные <small id="dl-count">${dl.totalCount()}</small></a>
    </div>
    <div id="lib-body"></div>
    ${user.data ? '' : `<div class="signin-banner">${icon('login')}<div class="signin-banner__text"><b>Войдите в аккаунт MangaLib</b><span>Отметки о прочитании будут синхронизироваться с сайтом, а каталог — без ограничений для гостей.</span></div><button class="btn btn--primary" data-action="login">${icon('login', 'icon--sm')} Войти</button></div>`}
  </div>`;

  const body = root.querySelector('#lib-body');

  const render = () => {
    if (tab === 'history') {
      const list = history.all();
      body.innerHTML = list.length
        ? `<div class="grid grid--wide">${list
            .map((h) =>
              card(
                { slugUrl: h.slugUrl, rus_name: h.title, cover: { md: h.cover }, type: { label: h.type }, rating: { averageFormated: h.rating }, site: h.site },
                { history: true, remove: true, href: readHrefFor(h.slugUrl, h.volume ?? '0', h.number ?? '0', h.branchId, h.site || 1) }
              )
            )
            .join('')}</div>`
        : emptyBox('clock', 'История пуста', 'Откройте любую главу — она появится здесь, чтобы можно было продолжить с того же места.', `<a class="btn btn--primary" href="#/catalog">${icon('grid', 'icon--sm')} Перейти в каталог</a>`);
    } else {
      const list = favorites.all();
      body.innerHTML = list.length
        ? `<div class="grid grid--wide">${list
            .map((f) => card({ ...f, rus_name: f.title, cover: { md: f.cover }, type: { label: f.type }, rating: { averageFormated: f.rating } }, { fav: true, remove: true }))
            .join('')}</div>`
        : emptyBox('heart', 'В избранном пока пусто', 'Откройте страницу тайтла и нажмите «В избранное».', `<a class="btn btn--primary" href="#/catalog">${icon('grid', 'icon--sm')} Перейти в каталог</a>`);
    }
    lazyImages(body);
  };
  render();

  const unbind = bindActions(root, {
    tab: (el) => {
      location.hash = el.dataset.tab === 'favorites' ? '#/library?tab=favorites' : '#/library';
    },
    remove: (el) => {
      if (tab === 'history') history.remove(el.dataset.slug);
      else favorites.remove(el.dataset.slug);
      render();
      root.querySelectorAll('.tab small').forEach((s, i) => (s.textContent = i === 0 ? history.all().length : favorites.all().length));
    },
    clear: () => {
      if (tab === 'history') history.clear();
      else favorites.clear();
      render();
      root.querySelectorAll('.tab small').forEach((s, i) => (s.textContent = i === 0 ? history.all().length : favorites.all().length));
      toast(tab === 'history' ? 'История очищена' : 'Избранное очищено', 'info', 2000);
    },
    login: () => document.dispatchEvent(new CustomEvent('ml:login')),
  });

  return () => unbind();
}
