'use strict';
/* Received-files library and the in-app file viewer. */

const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
  svg: 'image/svg+xml', avif: 'image/avif', ico: 'image/x-icon', tif: 'image/tiff', tiff: 'image/tiff', heic: 'image/heic',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg',
  mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac',
  flac: 'audio/flac', opus: 'audio/ogg', weba: 'audio/webm', pdf: 'application/pdf'
};
const NATIVE_THUMBS = ['png', 'jpg', 'jpeg', 'webp'];
const BROWSER_THUMBS = ['gif', 'svg', 'bmp', 'avif', 'ico'];
const TEXT_LIMIT = 512 * 1024;
const RISKY = /\.(exe|com|bat|cmd|msi|msix|msp|appx|appxbundle|ps1|psm1|psd1|vbs|vbe|js|jse|wsf|wsh|hta|scr|pif|cpl|lnk|url|reg|jar|dll|sys|inf|application|appref-ms|gadget|msc|scf|iso|img|vhdx?|chm|settingcontent-ms|library-ms|search-ms|xll|xlam|ppam|docm|xlsm|pptm|sh|py|pyw|rb|pl)$/i;

function launchable(name) { return /\.[^.]+$/.test(name) && !RISKY.test(name); }
function say(message) { if (typeof notify === 'function') notify(message); }

const Library = {
  files: [],
  folder: '',
  filter: 'all',
  query: '',
  loaded: false,
  fresh: new Set(),
  thumbs: new Map(),
  pending: new Map(),
  observer: null,
  page: 0,
  pageSize: 12,
  layoutKey: '',

  async refresh() {
    if (!api?.library) return;
    try {
      const { folder, files } = await api.library();
      this.folder = folder;
      this.files = files;
      this.loaded = true;
      const keys = new Set(files.map((file) => this.key(file)));
      for (const [key, value] of this.thumbs) {
        if (!keys.has(key)) {
          if (value?.startsWith('blob:')) URL.revokeObjectURL(value);
          this.thumbs.delete(key);
        }
      }
    } catch (error) { say(error.message); }
    this.render();
    if (typeof update === 'function') update();
  },

  key(file) { return `${file.name}|${file.modified}|${file.size}`; },

  from: '',
  session: '',

  /** Files and links still shown in the app (Clear hides them here; files stay on disk). */
  items() {
    const cleared = History.clearedAt;
    const files = this.files.filter((file) => file.modified > cleared).map((file) => {
      const entry = History.forFile(file.name);
      return { ...file, from: entry?.from || '', session: entry?.session || '' };
    });
    const links = History.links().map((entry) => ({ link: true, text: entry.kind === 'text' ? entry.text : null,
      name: entry.kind === 'text' ? entry.text.slice(0, 80) : entry.title || entry.url, url: entry.url || '',
      title: entry.title, from: entry.from, session: entry.session, modified: entry.at, size: 0 }));
    return [...files, ...links].sort((a, b) => b.modified - a.modified);
  },

  visible() {
    const query = this.query.trim().toLowerCase();
    return this.items().filter((item) =>
      (this.filter === 'all' || (item.link ? this.filter === 'link'
        : item.folder ? this.filter === 'other' : bucketOf(item.name) === this.filter)) &&
      (!this.from || item.from === this.from) && (!this.session || item.session === this.session) &&
      (!query || item.name.toLowerCase().includes(query) || (item.url || '').toLowerCase().includes(query) ||
        (item.text || '').toLowerCase().includes(query)));
  },

  /** Fill the From and Session dropdowns from what is on show. */
  renderFilters(items) {
    const fill = (control, key, label) => {
      const values = [...new Set(items.map((item) => item[key]).filter(Boolean))].sort();
      if (this[key] && !values.includes(this[key])) values.unshift(this[key]);
      options(control, [['', label], ...values.map((value) => [value, value])], this[key]);
      control.value = this[key];
      control.hidden = values.length < 2 && !this[key];
    };
    fill($('filterFrom'), 'from', 'Anyone');
    fill($('filterSession'), 'session', 'Any session');
  },

  /** Fit whole cards into the visible area so the library never scrolls. */
  layout() {
    const wrap = $('gridWrap');
    const width = wrap.clientWidth, height = wrap.clientHeight;
    if (!width || !height) return false;
    const gap = 12;
    const cols = Math.max(1, Math.floor((width + gap) / (168 + gap)));
    const colWidth = (width - gap * (cols - 1)) / cols;
    const cardHeight = Math.min(250, Math.max(148, colWidth * 0.62 + 50));
    const rows = Math.max(1, Math.floor((height + gap) / (cardHeight + gap)));
    const key = `${cols}x${rows}`;
    const grid = $('libraryGrid');
    grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
    grid.style.height = `${rows * cardHeight + (rows - 1) * gap}px`;
    const changed = key !== this.layoutKey;
    this.layoutKey = key;
    this.pageSize = cols * rows;
    return changed;
  },

  render() {
    const grid = $('libraryGrid');
    this.layout();
    const all = this.visible();
    const pages = Math.max(1, Math.ceil(all.length / this.pageSize));
    this.page = Math.min(this.page, pages - 1);
    const start = this.page * this.pageSize;
    const list = all.slice(start, start + this.pageSize);
    $('libraryPager').hidden = pages < 2;
    $('pagerText').textContent = `${start + 1}–${start + list.length} of ${all.length}`;
    $('pagePrev').disabled = this.page === 0;
    $('pageNext').disabled = this.page >= pages - 1;
    const items = this.items();
    const total = items.length;
    const fileCount = items.filter((item) => !item.link).length;
    const linkCount = total - fileCount;
    this.renderFilters(items);
    $('libraryClear').disabled = !total;
    $('libraryCount').hidden = !total;
    $('libraryCount').textContent = total > 99 ? '99+' : String(total);
    $('librarySummary').textContent = total
      ? [fileCount ? `${fileCount} file${fileCount === 1 ? '' : 's'} · ${readableSize(items.reduce((sum, item) => sum + item.size, 0))}` : '',
        linkCount ? `${linkCount} ${linkCount === 1 ? 'link or note' : 'links & notes'}` : ''].filter(Boolean).join(' · ')
      : 'Files and links your group sends you.';
    for (const button of $('libraryFilters').querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.kind === this.filter));
    }
    $('libraryEmpty').hidden = all.length > 0;
    grid.hidden = all.length === 0;
    $('libraryEmptyTitle').textContent = total ? 'No matches' : 'Nothing here yet';
    $('libraryEmptyHint').textContent = total ? 'Try another search or filter.'
      : History.clearedAt ? 'Cleared. Your files are still in your save folder.'
        : 'Files you accept land here. Open them right inside Fling.';
    this.observer ||= new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        this.observer.unobserve(entry.target);
        this.loadThumb(entry.target);
      }
    }, { root: null, rootMargin: '200px' });
    const existing = new Map([...grid.children].map((card) => [card.dataset.key, card]));
    const cards = list.map((file, index) => {
      const key = file.link ? `link|${file.modified}` : this.key(file);
      let card = existing.get(key);
      if (!card) {
        card = file.text != null ? this.textCard(file) : file.link ? this.linkCard(file) : file.folder ? this.folderCard(file) : this.card(file);
        if (!file.link && !file.folder) this.observer.observe(card);
      }
      card.querySelector('.card-from').textContent = file.from ? `From ${file.from === 'Your phone' ? 'your phone' : file.from}` : '';
      card.dataset.index = String(start + index);
      card.querySelector('.card-time').textContent = relativeTime(file.modified);
      card.classList.toggle('is-new', this.fresh.has(file.name));
      return card;
    });
    grid.replaceChildren(...cards);
  },

  card(file) {
    const card = document.createElement('button');
    card.className = 'file-card';
    card.dataset.key = this.key(file);
    card.dataset.name = file.name;
    card.title = file.name;
    card.innerHTML = '<span class="card-media"><span class="file-mark xl"></span><img alt="" hidden><pre class="card-snippet" hidden></pre></span>' +
      '<span class="card-badge">New</span><span class="card-body"><strong class="card-name"></strong>' +
      '<span class="card-meta"><span class="card-size"></span><span class="card-time"></span></span><span class="card-from"></span></span>';
    paintMark(card.querySelector('.file-mark'), file.name);
    card.querySelector('.card-media').dataset.kind = kindOf(file.name);
    card.querySelector('.card-name').textContent = file.name;
    card.querySelector('.card-size').textContent = readableSize(file.size);
    card.setAttribute('aria-label', `${file.name}, ${readableSize(file.size)}`);
    card.onclick = () => {
      const files = this.visible().filter((item) => !item.link && !item.folder);
      Viewer.open(files, Math.max(0, files.findIndex((item) => item.name === file.name)));
    };
    const cached = this.thumbs.get(card.dataset.key);
    if (cached) this.applyThumb(card, cached);
    return card;
  },

  folderCard(item) {
    const card = document.createElement('button');
    card.className = 'file-card folder-card';
    card.dataset.key = this.key(item);
    card.title = item.name;
    card.innerHTML = '<span class="card-media" data-kind="folder"><span class="file-mark xl"></span></span>' +
      '<span class="card-badge">New</span><span class="card-body"><strong class="card-name"></strong>' +
      '<span class="card-meta"><span class="card-size">Folder</span><span class="card-time"></span></span><span class="card-from"></span></span>';
    paintMark(card.querySelector('.file-mark'), item.name, 'folder');
    card.querySelector('.card-name').textContent = item.name;
    card.setAttribute('aria-label', `Open folder ${item.name}`);
    card.onclick = () => api.openFolder(item.name).catch((error) => say(error.message));
    return card;
  },

  textCard(item) {
    const card = document.createElement('button');
    card.className = 'file-card text-card';
    card.dataset.key = `link|${item.modified}`;
    card.title = 'Click to copy';
    card.innerHTML = '<span class="card-media" data-kind="text"><pre class="card-snippet"></pre></span>' +
      '<span class="card-body"><strong class="card-name"></strong>' +
      '<span class="card-meta"><span class="card-size">Text · click to copy</span><span class="card-time"></span></span><span class="card-from"></span></span>';
    card.querySelector('.card-snippet').textContent = item.text.slice(0, 600);
    card.querySelector('.card-name').textContent = item.text.split('\n')[0].slice(0, 80);
    card.setAttribute('aria-label', `Copy text: ${item.text.slice(0, 80)}`);
    card.onclick = () => void navigator.clipboard.writeText(item.text).then(() => say('Text copied.'));
    return card;
  },

  linkCard(item) {
    const card = document.createElement('button');
    card.className = 'file-card link-card';
    card.dataset.key = `link|${item.modified}`;
    card.title = item.url;
    let host = item.url;
    try { host = new URL(item.url).hostname.replace(/^www\./, ''); } catch {}
    card.innerHTML = '<span class="card-media" data-kind="link"><span class="link-host"></span><span class="link-url"></span></span>' +
      '<span class="card-body"><strong class="card-name"></strong>' +
      '<span class="card-meta"><span class="card-size">Link</span><span class="card-time"></span></span><span class="card-from"></span></span>';
    card.querySelector('.link-host').textContent = host;
    card.querySelector('.link-url').textContent = item.url;
    card.querySelector('.card-name').textContent = item.title || host;
    card.setAttribute('aria-label', `Open link ${item.title || item.url}`);
    card.onclick = () => api.openLink(item.url).catch((error) => say(error.message));
    card.oncontextmenu = (event) => {
      event.preventDefault();
      void navigator.clipboard.writeText(item.url).then(() => say('Link copied.'));
    };
    return card;
  },

  applyThumb(card, value) {
    if (!value) return;
    if (value.startsWith('text:')) {
      const snippet = card.querySelector('.card-snippet');
      snippet.textContent = value.slice(5);
      snippet.hidden = false;
      card.querySelector('.file-mark').classList.add('corner');
      return;
    }
    const image = card.querySelector('img');
    image.onload = () => { image.hidden = false; card.querySelector('.file-mark').hidden = true; };
    image.onerror = () => { image.hidden = true; };
    image.src = value;
  },

  async thumbFor(file) {
    const key = this.key(file);
    if (this.thumbs.has(key)) return this.thumbs.get(key);
    if (this.pending.has(key)) return this.pending.get(key);
    const ext = extensionOf(file.name);
    const job = (async () => {
      try {
        if (NATIVE_THUMBS.includes(ext)) return await api.libraryThumbnail(file.name);
        if (BROWSER_THUMBS.includes(ext) && file.size <= 3 * 1024 * 1024) {
          const bytes = await api.libraryRead(file.name);
          return URL.createObjectURL(new Blob([bytes], { type: MIME[ext] }));
        }
        if (kindOf(file.name) === 'text' && file.size > 0) {
          const bytes = await api.libraryRead(file.name, 1400);
          const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes).replace(/\r/g, '');
          return /[\u0000-\u0008\u000e-\u001f]/.test(text) ? null : 'text:' + text.split('\n').slice(0, 14).join('\n');
        }
      } catch { /* fall back to the type icon */ }
      return null;
    })();
    this.pending.set(key, job);
    const value = await job;
    this.pending.delete(key);
    this.thumbs.set(key, value);
    return value;
  },

  async loadThumb(card) {
    const file = this.files.find((item) => this.key(item) === card.dataset.key);
    if (!file) return;
    const value = await this.thumbFor(file);
    if (card.isConnected) this.applyThumb(card, value);
  },

  async openByName(name) {
    this.filter = 'all';
    if (!this.files.some((file) => file.name === name)) await this.refresh();
    const entry = this.files.find((file) => file.name === name);
    if (entry?.folder) return api.openFolder(name).catch((error) => say(error.message));
    const files = this.files.filter((file) => !file.folder);
    const index = files.findIndex((file) => file.name === name);
    if (index < 0) return say('That file is no longer in your save folder.');
    Viewer.open(files, index);
  }
};

const Viewer = {
  list: [],
  index: 0,
  url: '',
  token: 0,
  returnFocus: null,

  open(list, index) {
    if (!list.length) return;
    this.list = list.slice();
    this.index = Math.max(0, Math.min(index, list.length - 1));
    if ($('viewer').hidden) this.returnFocus = document.activeElement;
    $('viewer').hidden = false;
    document.body.classList.add('viewing');
    void this.show();
    requestAnimationFrame(() => $('viewerClose').focus());
  },

  close() {
    this.token++;
    this.release();
    $('viewerStage').replaceChildren();
    $('viewer').hidden = true;
    document.body.classList.remove('viewing');
    this.returnFocus?.focus?.();
  },

  release() {
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = '';
  },

  step(delta) {
    if (this.list.length < 2) return;
    this.index = (this.index + delta + this.list.length) % this.list.length;
    void this.show();
  },

  current() { return this.list[this.index]; },

  async show() {
    const token = ++this.token;
    const file = this.current();
    const stage = $('viewerStage');
    const kind = kindOf(file.name);
    const ext = extensionOf(file.name);
    this.release();
    $('viewerName').textContent = file.name;
    $('viewerMeta').textContent = [readableSize(file.size), file.modified ? relativeTime(file.modified) : '',
      this.list.length > 1 ? `${this.index + 1} of ${this.list.length}` : ''].filter(Boolean).join('  ·  ');
    paintMark($('viewerType'), file.name);
    $('viewerOpen').hidden = !launchable(file.name);
    $('viewerPrev').hidden = $('viewerNext').hidden = this.list.length < 2;
    stage.dataset.kind = kind;
    stage.replaceChildren(this.loader());
    try {
      if (['image', 'video', 'audio', 'pdf'].includes(kind) && MIME[ext]) {
        const bytes = await api.libraryRead(file.name);
        if (token !== this.token) return;
        this.url = URL.createObjectURL(new Blob([bytes], { type: MIME[ext] }));
        stage.replaceChildren(this.media(kind, file));
      } else if (kind === 'text') {
        const bytes = await api.libraryRead(file.name, TEXT_LIMIT);
        if (token !== this.token) return;
        const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        stage.replaceChildren(/^(csv|tsv)$/.test(ext) ? this.table(text, ext === 'tsv' ? '\t' : ',', file) : this.code(text, file));
      } else stage.replaceChildren(this.fallback(file));
    } catch (error) {
      if (token === this.token) stage.replaceChildren(this.fallback(file, error.message));
    }
  },

  loader() {
    const box = document.createElement('div');
    box.className = 'viewer-loading';
    box.innerHTML = '<span class="spinner light" aria-hidden="true"></span><span>Opening…</span>';
    return box;
  },

  media(kind, file) {
    if (kind === 'image') {
      const wrap = document.createElement('div');
      wrap.className = 'viewer-image';
      const image = document.createElement('img');
      image.alt = file.name;
      image.src = this.url;
      image.onerror = () => wrap.replaceWith(this.fallback(file, 'Windows can open this image, but Fling cannot display it.'));
      image.ondblclick = () => wrap.classList.toggle('zoomed');
      wrap.append(image);
      return wrap;
    }
    if (kind === 'pdf') {
      const frame = document.createElement('iframe');
      frame.className = 'viewer-pdf';
      frame.title = file.name;
      frame.src = this.url;
      return frame;
    }
    const wrap = document.createElement('div');
    wrap.className = kind === 'audio' ? 'viewer-audio' : 'viewer-video';
    if (kind === 'audio') {
      const art = document.createElement('div');
      art.className = 'audio-art';
      art.innerHTML = '<span></span><span></span><span></span><span></span><span></span><span></span><span></span>';
      const title = document.createElement('p');
      title.textContent = file.name;
      wrap.append(art, title);
    }
    const media = document.createElement(kind);
    media.controls = true;
    media.src = this.url;
    media.preload = 'metadata';
    if (kind === 'audio') {
      media.onplay = () => wrap.classList.add('playing');
      media.onpause = media.onended = () => wrap.classList.remove('playing');
    }
    media.onerror = () => wrap.replaceWith(this.fallback(file, `Fling can’t play this ${kind} format. Try opening it in an app.`));
    wrap.append(media);
    return wrap;
  },

  code(text, file) {
    const box = document.createElement('div');
    box.className = 'viewer-text';
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    const gutter = document.createElement('pre');
    gutter.className = 'gutter';
    gutter.setAttribute('aria-hidden', 'true');
    gutter.textContent = lines.map((_, i) => i + 1).join('\n');
    const body = document.createElement('pre');
    body.className = 'body';
    body.tabIndex = 0;
    body.textContent = text;
    box.append(gutter, body);
    if (file.size > TEXT_LIMIT) box.append(this.note(`Showing the first ${readableSize(TEXT_LIMIT)} of ${readableSize(file.size)}.`));
    return box;
  },

  table(text, separator, file) {
    const rows = [];
    let row = [], cell = '', quoted = false;
    for (let i = 0; i < text.length && rows.length < 500; i++) {
      const char = text[i];
      if (quoted) {
        if (char === '"' && text[i + 1] === '"') { cell += '"'; i++; }
        else if (char === '"') quoted = false;
        else cell += char;
      } else if (char === '"') quoted = true;
      else if (char === separator) { row.push(cell); cell = ''; }
      else if (char === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
      else cell += char;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    const box = document.createElement('div');
    box.className = 'viewer-table';
    const table = document.createElement('table');
    rows.forEach((cells, index) => {
      const tr = table.insertRow();
      for (const value of cells.slice(0, 60)) {
        const td = document.createElement(index === 0 ? 'th' : 'td');
        td.textContent = value;
        tr.append(td);
      }
    });
    box.append(table);
    if (rows.length >= 500 || file.size > TEXT_LIMIT) box.append(this.note('Showing the first rows only.'));
    return box;
  },

  note(text) {
    const note = document.createElement('p');
    note.className = 'viewer-note';
    note.textContent = text;
    return note;
  },

  fallback(file, reason) {
    const box = document.createElement('div');
    box.className = 'viewer-fallback';
    const mark = document.createElement('span');
    mark.className = 'file-mark huge';
    paintMark(mark, file.name);
    const title = document.createElement('h3');
    title.textContent = file.name;
    const text = document.createElement('p');
    text.textContent = reason || (launchable(file.name)
      ? `There’s no built-in preview for .${extensionOf(file.name)} files. Open it in its usual app instead.`
      : 'This file type can run code, so Fling won’t open it. You can still find it in its folder.');
    const actions = document.createElement('div');
    actions.className = 'viewer-fallback-actions';
    if (launchable(file.name)) {
      const open = document.createElement('button');
      open.className = 'primary';
      open.textContent = 'Open in app';
      open.onclick = () => Viewer.openExternal();
      actions.append(open);
    }
    const reveal = document.createElement('button');
    reveal.className = 'viewer-btn';
    reveal.textContent = 'Show in folder';
    reveal.onclick = () => Viewer.reveal();
    actions.append(reveal);
    box.append(mark, title, text, actions);
    return box;
  },

  openExternal() {
    const file = this.current();
    if (file) api.libraryOpen(file.name).catch((error) => say(error.message));
  },

  reveal() {
    const file = this.current();
    if (file) api.libraryReveal(file.name).catch((error) => say(error.message));
  }
};

$('viewerClose').onclick = () => Viewer.close();
$('viewerPrev').onclick = () => Viewer.step(-1);
$('viewerNext').onclick = () => Viewer.step(1);
$('viewerOpen').onclick = () => Viewer.openExternal();
$('viewerReveal').onclick = () => Viewer.reveal();
$('viewer').addEventListener('click', (event) => {
  if (event.target === $('viewerStage')) Viewer.close();
});
document.addEventListener('keydown', (event) => {
  if ($('viewer').hidden) return;
  const inMedia = event.target instanceof HTMLMediaElement;
  if (event.key === 'Escape') { event.preventDefault(); Viewer.close(); }
  else if (event.key === 'ArrowLeft' && !inMedia) Viewer.step(-1);
  else if (event.key === 'ArrowRight' && !inMedia) Viewer.step(1);
  else if (event.key === 'Tab') {
    const focusable = [...$('viewer').querySelectorAll('button:not([hidden]), [tabindex="0"], video, audio')]
      .filter((element) => element.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
});
$('librarySearch').oninput = (event) => { Library.query = event.target.value; Library.page = 0; Library.render(); };
$('pagePrev').onclick = () => { Library.page--; Library.render(); };
$('pageNext').onclick = () => { Library.page++; Library.render(); };
let wheelLock = 0;
$('gridWrap').addEventListener('wheel', (event) => {
  if (Math.abs(event.deltaY) < 20 || $('libraryPager').hidden || Date.now() < wheelLock) return;
  wheelLock = Date.now() + 450;
  const next = event.deltaY > 0 ? $('pageNext') : $('pagePrev');
  if (!next.disabled) next.click();
}, { passive: true });
new ResizeObserver(() => { if (!$('viewLibrary').hidden && Library.layout()) Library.render(); }).observe($('gridWrap'));
$('libraryRefresh').onclick = () => void Library.refresh();
$('filterFrom').onchange = (event) => { Library.from = event.target.value; Library.page = 0; Library.render(); };
$('filterSession').onchange = (event) => { Library.session = event.target.value; Library.page = 0; Library.render(); };
$('libraryClear').onclick = () => {
  const undo = History.clear();
  Library.from = Library.session = '';
  Library.page = 0;
  Library.render();
  showUndo('Received list cleared. Files are still in your save folder.', () => { undo(); Library.render(); });
};
$('libraryFilters').onclick = (event) => {
  const button = event.target.closest('button[data-kind]');
  if (!button) return;
  Library.filter = button.dataset.kind;
  Library.page = 0;
  Library.render();
};
