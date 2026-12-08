'use strict';
const api = window.edgeDrop;
const el = (id) => document.getElementById(id);
let current;

function sending(busy) {
  el('acceptNotice').disabled = busy;
  el('declineNotice').disabled = busy;
}

api.onNotice((offer) => {
  current = offer;
  sending(false);
  el('noticeTitle').textContent = `File from ${offer.sender}`;
  el('noticeName').textContent = offer.name;
  el('noticeMeta').textContent = `${readableSize(offer.size)} · wants to send you this`;
  el('noticeStatus').textContent = '';
  showThumbnail(el('noticeImage'), el('noticeType'), offer);
});

function respond(accept) {
  if (!current) return;
  const id = current.id;
  sending(true);
  void api.decide(id, accept).catch((error) => {
    if (current?.id === id) { sending(false); el('noticeMeta').textContent = error.message; }
  });
}

api.onDecisionResult(({ id, error }) => {
  if (current?.id !== id) return;
  if (error) {
    sending(false);
    el('noticeMeta').textContent = error;
    el('noticeStatus').textContent = error;
  } else {
    current = null;
    void api.dismissNotice().catch(console.error);
  }
});
el('acceptNotice').onclick = () => respond(true);
el('declineNotice').onclick = () => respond(false);
el('review').onclick = () => void api.showHome().catch(console.error);
el('dismiss').onclick = () => void api.dismissNotice().catch(console.error);
