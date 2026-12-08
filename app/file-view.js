'use strict';

function readableSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function showThumbnail(image, mark, file) {
  const thumbnail = file?.thumbnail || '';
  if (thumbnail && image.getAttribute('src') !== thumbnail) image.src = thumbnail;
  if (!thumbnail) image.removeAttribute('src');
  image.hidden = !thumbnail;
  mark.hidden = Boolean(thumbnail);
  mark.textContent = file ? file.name.match(/\.([a-z\d]{1,6})$/i)?.[1].toUpperCase() || 'FILE' : '';
  image.onerror = () => { image.hidden = true; mark.hidden = false; };
}
