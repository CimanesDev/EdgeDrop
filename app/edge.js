'use strict';
// One slot per person seated on this side of the screen. The edge splits evenly
// between them, top to bottom, so where a file is let go decides who gets it.
const edgeApi = window.edgeDrop;
const slots = document.getElementById('slots');
let people = [];
let fileName = '';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function build() {
  const share = 100 / Math.max(1, people.length);
  slots.replaceChildren(...people.map((person, index) => {
    const slot = el('div', 'edge-slot');
    slot.dataset.person = person.id;
    slot.style.top = `${index * share}%`;
    slot.style.height = `${share}%`;
    const ghost = el('div', 'edge-ghost');
    const row = el('div', 'ghost-row');
    const dot = el('span', 'ghost-dot', [...person.name][0]?.toUpperCase() || '');
    const lines = el('div', 'ghost-lines');
    lines.append(el('span', 'ghost-line'), el('span', 'ghost-line short'));
    row.append(dot, lines);
    ghost.append(row, el('div', 'ghost-file'), el('p', 'ghost-hint', person.name));
    const card = el('article', 'edge-card');
    const top = el('div', 'edge-top');
    const avatar = el('span', 'avatar');
    paintAvatar(avatar, person.name);
    const copy = el('div');
    copy.append(el('p', 'edge-kicker', 'Send to'), el('strong', 'edge-name', person.name));
    top.append(avatar, copy);
    card.append(top, el('p', 'edge-file'), el('p', 'edge-release', 'Let go to send. They’ll be asked to accept.'));
    slot.append(ghost, card, el('span', 'edge-line'));
    return slot;
  }));
}

// y is in this window's coordinates. With one person the card follows the pointer.
function point(y, hot) {
  const index = Math.min(people.length - 1, Math.max(0, Math.floor(y / innerHeight * people.length)));
  [...slots.children].forEach((slot, i) => {
    const near = i === index;
    slot.classList.toggle('near', near);
    slot.classList.toggle('hot', near && hot);
    const top = slot.offsetTop;
    slot.style.setProperty('--y', `${near ? y - top : slot.offsetHeight / 2}px`);
    const file = slot.querySelector('.edge-file');
    file.textContent = near && hot ? fileName : '';
    const hint = slot.querySelector('.ghost-hint');
    const name = people[i]?.name || '';
    hint.textContent = near ? (Number(getComputedStyle(document.body).getPropertyValue('--p')) >= 1
      ? `Drop on ${name}` : `${name} · keep going`) : name;
  });
}

function reset() {
  document.body.classList.remove('show');
  document.body.style.setProperty('--p', '0');
  fileName = '';
  for (const slot of slots.children) slot.classList.remove('near', 'hot');
}

edgeApi.onEdge((state) => {
  document.body.dataset.side = state.side;
  const next = JSON.stringify(state.people);
  if (next !== JSON.stringify(people)) {
    people = state.people;
    build();
  }
});
// While a drag heads for the edge, skeletons peek out and fill in with distance.
edgeApi.onApproach(({ progress, y }) => {
  document.body.style.setProperty('--p', progress.toFixed(3));
  document.body.classList.add('show');
  point(y, false);
});
edgeApi.onDrag((active) => { if (!active) reset(); });
// The file is over this window itself: the nearest skeleton completes into the real target.
edgeApi.onDragPosition(({ y, name, kind }) => {
  if (name) fileName = name;
  if (kind) {
    for (const note of document.querySelectorAll('.edge-release')) {
      note.textContent = kind === 'link' ? 'Let go to send this link.' : 'Let go to send. They’ll be asked to accept.';
    }
  }
  document.body.style.setProperty('--p', '1');
  document.body.classList.add('show');
  point(y, true);
});

// "Preview screen edges": show where the edge appears, even before anyone has joined.
let saved = null;
edgeApi.onPreview?.((on) => {
  if (on) {
    if (!people.length) { saved = people; people = [{ id: 'preview', name: 'Fling' }]; build(); }
    fileName = 'Fling’s edge appears here';
    document.body.style.setProperty('--p', '1');
    document.body.classList.add('show');
    point(innerHeight / 2, true);
  } else {
    if (saved) { people = saved; saved = null; build(); }
    reset();
  }
});

// Settings → Minimal screen edge: just an orange line along the edge, no names.
// Fling's windows share one origin, so the setting arrives through localStorage.
function applyStyle() {
  let minimal = false;
  try { minimal = Boolean(JSON.parse(localStorage.getItem('flingSettings'))?.minimalEdge); } catch {}
  document.body.classList.toggle('minimal', minimal);
}
addEventListener('storage', (event) => { if (event.key === 'flingSettings') applyStyle(); });
applyStyle();
