'use strict';
const edgeApi = window.edgeDrop;
const card = document.getElementById('edgeButton');
const label = document.getElementById('edgeLabel');
const arrow = document.getElementById('arrow');
const file = document.getElementById('edgeFile');

edgeApi.onEdge((state) => {
  label.textContent = state.name;
  arrow.textContent = state.side === 'left' ? '←' : '→';
  document.body.dataset.side = state.side;
});
edgeApi.onDrag((active) => { if (!active) card.classList.remove('hot'); });
edgeApi.onDragPosition(({ y, name }) => {
  card.style.top = `${Math.max(7, Math.min(innerHeight - 129, y - 60))}px`;
  file.textContent = name;
  card.classList.add('hot');
});
