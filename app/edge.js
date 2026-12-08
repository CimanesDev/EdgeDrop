'use strict';
const edgeApi = window.edgeDrop;
const card = document.getElementById('edgeButton');
const label = document.getElementById('edgeLabel');
const arrow = document.getElementById('arrow');
const file = document.getElementById('edgeFile');
const ghost = document.getElementById('edgeGhost');
const ghostHint = document.getElementById('ghostHint');
let recipient = '';

function place(element, y) {
  element.style.top = `${Math.max(7, Math.min(innerHeight - 129, y - 60))}px`;
}

edgeApi.onEdge((state) => {
  recipient = state.name;
  label.textContent = state.name;
  arrow.textContent = state.side === 'left' ? '←' : '→';
  document.body.dataset.side = state.side;
});
// While a drag heads for the edge, a skeleton peeks out and fills in with distance.
edgeApi.onApproach?.(({ progress, y }) => {
  ghost.style.setProperty('--p', progress.toFixed(3));
  place(ghost, y);
  ghost.classList.add('show');
  ghostHint.textContent = progress >= 1 ? `Drop on ${recipient}` : `Keep going to send to ${recipient}`;
});
edgeApi.onDrag((active) => {
  if (active) return;
  card.classList.remove('hot');
  ghost.classList.remove('show', 'done');
  ghost.style.setProperty('--p', '0');
});
// The file is over the edge window itself: the skeleton completes into the real target.
edgeApi.onDragPosition(({ y, name }) => {
  place(card, y);
  place(ghost, y);
  ghost.style.setProperty('--p', '1');
  ghost.classList.add('done');
  file.textContent = name;
  card.classList.add('hot');
});
