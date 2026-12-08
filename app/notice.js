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
  const link = Boolean(offer.link);
  const text = Boolean(offer.text);
  const many = offer.count > 1;
  el('noticeTitle').textContent = text ? `Text from ${offer.sender}` : link ? `Link from ${offer.sender}` : many ? `${offer.count} files from ${offer.sender}` : `File from ${offer.sender}`;
  el('noticeName').textContent = offer.name;
  el('noticeMeta').textContent = text ? 'Copy it from Fling.' : link ? (offer.url || '') : `${readableSize(offer.size)} · wants to send you ${many ? 'these' : 'this'}`;
  el('acceptNotice').textContent = text ? 'Show in Fling' : link ? 'Open link' : many ? 'Accept all' : 'Accept & save';
  el('declineNotice').textContent = link || text ? 'Dismiss' : 'Decline';
  el('review').hidden = text;
  document.body.dataset.kind = text ? 'text' : link ? 'link' : 'file';
  el('noticeStatus').textContent = '';
  showThumbnail(el('noticeImage'), el('noticeType'), link ? { ...offer, name: 'link.url' } : text ? { ...offer, name: 'note.txt' } : offer);
});

function respond(accept) {
  if (!current) return;
  if (current.text) {
    current = null;
    if (accept) void api.showHome().catch(console.error);
    else void api.dismissNotice().catch(console.error);
    return;
  }
  if (current.link) {
    const url = current.url;
    current = null;
    if (accept && url) void api.openLink(url).catch(console.error);
    void api.dismissNotice().catch(console.error);
    return;
  }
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
