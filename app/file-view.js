'use strict';
const $ = (id) => document.getElementById(id);

function readableSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function extensionOf(name) {
  return name?.match(/\.([a-z\d]{1,8})$/i)?.[1].toLowerCase() || '';
}

const FILE_KINDS = {
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'ico', 'heic', 'tif', 'tiff'],
  video: ['mp4', 'webm', 'mov', 'm4v', 'ogv', 'mkv', 'avi'],
  audio: ['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus', 'weba'],
  pdf: ['pdf'],
  text: ['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'log', 'xml', 'yml', 'yaml', 'ini', 'cfg', 'conf', 'toml',
    'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rs', 'c', 'h', 'cpp', 'hpp', 'cs', 'java', 'kt', 'go', 'rb',
    'php', 'swift', 'sql', 'sh', 'ps1', 'bat', 'cmd', 'html', 'htm', 'css', 'scss', 'vue', 'svelte', 'lua', 'r', 'tex'],
  doc: ['doc', 'docx', 'odt', 'rtf', 'pages', 'xls', 'xlsx', 'ods', 'numbers', 'ppt', 'pptx', 'odp', 'key', 'epub'],
  archive: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz']
};

function kindOf(name) {
  const ext = extensionOf(name);
  for (const [kind, list] of Object.entries(FILE_KINDS)) if (list.includes(ext)) return kind;
  return 'file';
}

/** The library filter bucket a file belongs to. */
function bucketOf(name) {
  const kind = kindOf(name);
  if (kind === 'image' || kind === 'video' || kind === 'audio') return kind;
  if (kind === 'pdf' || kind === 'text' || kind === 'doc') return 'doc';
  return 'other';
}

const KIND_ICONS = {
  image: '<path d="M4 15l4-4 3 3 2-2 3 3"/><rect x="3" y="3.5" width="14" height="13" rx="2.5"/><circle cx="12.8" cy="7.4" r="1.3"/>',
  video: '<rect x="2.5" y="5" width="11" height="10" rx="2.2"/><path d="M13.5 9l4-2.3v6.6l-4-2.3"/>',
  audio: '<path d="M7.5 14.5V5l8-1.6v9.6"/><circle cx="5.6" cy="14.6" r="2"/><circle cx="13.6" cy="13" r="2"/>',
  pdf: '<path d="M5 2.5h6.5L16 7v10a.5.5 0 0 1-.5.5h-10A1 1 0 0 1 4.5 16.5V3.5a1 1 0 0 1 .5-1z"/><path d="M11.5 2.5V7H16M7 11h6M7 14h4"/>',
  text: '<path d="M7 6.5L3.5 10 7 13.5M13 6.5l3.5 3.5-3.5 3.5M11 5l-2 10"/>',
  doc: '<path d="M5 2.5h6.5L16 7v10a.5.5 0 0 1-.5.5h-10A1 1 0 0 1 4.5 16.5V3.5a1 1 0 0 1 .5-1z"/><path d="M11.5 2.5V7H16M7 10.5h6M7 13.5h6"/>',
  archive: '<rect x="3" y="4" width="14" height="12.5" rx="2"/><path d="M3 8h14M10 4v2M10 9.5v1.5M10 12.5V14"/>',
  file: '<path d="M5 2.5h6.5L16 7v10a.5.5 0 0 1-.5.5h-10A1 1 0 0 1 4.5 16.5V3.5a1 1 0 0 1 .5-1z"/><path d="M11.5 2.5V7H16"/>'
};

/** Fill a .file-mark with an icon and extension label. The name is only used through textContent. */
function paintMark(mark, name) {
  const kind = kindOf(name);
  mark.dataset.kind = kind;
  mark.innerHTML = `<svg viewBox="0 0 20 20" aria-hidden="true">${KIND_ICONS[kind]}</svg><b></b>`;
  mark.querySelector('b').textContent = (extensionOf(name) || 'file').slice(0, 5).toUpperCase();
}

function showThumbnail(image, mark, file, key = 'thumbnail') {
  const thumbnail = file?.[key] || '';
  if (thumbnail && image.getAttribute('src') !== thumbnail) image.src = thumbnail;
  if (!thumbnail) image.removeAttribute('src');
  image.hidden = !thumbnail;
  mark.hidden = Boolean(thumbnail);
  if (file && mark.dataset.name !== file.name) { paintMark(mark, file.name); mark.dataset.name = file.name; }
  if (!file) { mark.replaceChildren(); mark.dataset.name = ''; }
  image.onerror = () => { image.hidden = true; mark.hidden = false; };
}

const AVATAR_TONES = ['#FF6A1A', '#F59E0B', '#E2553A', '#FB8C3C', '#D9480F', '#F2994A', '#C2410C', '#EAA03B'];

function hashOf(text) {
  let hash = 2166136261;
  for (const char of text) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
  return hash >>> 0;
}

function paintAvatar(element, name) {
  const label = name ? [...name.trim()][0]?.toUpperCase() || '?' : '';
  element.textContent = label;
  element.style.setProperty('--tone', AVATAR_TONES[hashOf(name || '') % AVATAR_TONES.length]);
}

/* Verification symbols: both screens derive the same four symbols from the same code. */
const GLYPHS = [
  ['🦊', 'Fox'], ['🍊', 'Orange'], ['🚀', 'Rocket'], ['🐙', 'Octopus'], ['🌵', 'Cactus'], ['🎈', 'Balloon'],
  ['🍩', 'Donut'], ['🐢', 'Turtle'], ['⚡', 'Bolt'], ['🎸', 'Guitar'], ['🌙', 'Moon'], ['🐝', 'Bee'],
  ['🍉', 'Melon'], ['🧭', 'Compass'], ['🦉', 'Owl'], ['🎲', 'Dice'], ['🌻', 'Sunflower'], ['🐳', 'Whale'],
  ['🍕', 'Pizza'], ['🔑', 'Key'], ['🦋', 'Butterfly'], ['⛵', 'Sailboat'], ['🍄', 'Mushroom'], ['🐧', 'Penguin'],
  ['🎧', 'Headphones'], ['🌈', 'Rainbow'], ['🦁', 'Lion'], ['🍋', 'Lemon'], ['🧩', 'Puzzle'], ['🐸', 'Frog'],
  ['🔥', 'Flame'], ['🎁', 'Gift'], ['🐼', 'Panda'], ['🍒', 'Cherry'], ['🛸', 'Saucer'], ['🌲', 'Pine'],
  ['🐨', 'Koala'], ['🎯', 'Target'], ['🍪', 'Cookie'], ['🦀', 'Crab'], ['💎', 'Gem'], ['🌊', 'Wave'],
  ['🐞', 'Ladybug'], ['🎨', 'Palette'], ['🥑', 'Avocado'], ['🦄', 'Unicorn'], ['🔔', 'Bell'], ['🍀', 'Clover'],
  ['🐌', 'Snail'], ['🎺', 'Trumpet'], ['🍓', 'Berry'], ['🐬', 'Dolphin'], ['☂️', 'Umbrella'], ['🦒', 'Giraffe'],
  ['🍔', 'Burger'], ['🧲', 'Magnet'], ['🐿️', 'Squirrel'], ['🌋', 'Volcano'], ['🥕', 'Carrot'], ['🦜', 'Parrot'],
  ['🎮', 'Gamepad'], ['🍦', 'Ice cream'], ['🐘', 'Elephant'], ['⭐', 'Star']
];

function glyphsFor(code) {
  if (!/^[0-9A-F]{8}$/i.test(code || '')) return [];
  return code.match(/../g).map((pair) => GLYPHS[parseInt(pair, 16) % GLYPHS.length]);
}

function relativeTime(ms) {
  const diff = Date.now() - ms;
  if (diff < 60_000) return 'Just now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} min ago`;
  const date = new Date(ms);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return date.toLocaleDateString([], { month: 'short', day: 'numeric', year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}
