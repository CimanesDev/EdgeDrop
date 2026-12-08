'use strict';
/* What Fling remembers on this PC: who sent each file, in which session, received links,
   and the user's settings. Files themselves always stay in the save folder. */

const History = (() => {
  const KEY = 'flingHistory';
  const CLEARED = 'flingClearedAt';
  const LIMIT = 1500;
  let entries = [];
  try { entries = JSON.parse(localStorage.getItem(KEY)) || []; } catch { entries = []; }
  if (!Array.isArray(entries)) entries = [];
  let clearedAt = Number(localStorage.getItem(CLEARED)) || 0;

  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(entries.slice(-LIMIT))); } catch {}
  }

  return {
    add(entry) {
      entries.push(entry);
      if (entries.length > LIMIT) entries = entries.slice(-LIMIT);
      save();
    },
    /** The most recent record of a saved file name, if Fling received it. */
    forFile(name) {
      for (let index = entries.length - 1; index >= 0; index--) {
        const entry = entries[index];
        if ((entry.kind === 'file' || entry.kind === 'folder') && entry.name === name) return entry;
      }
      return null;
    },
    links() { return entries.filter((entry) => (entry.kind === 'link' || entry.kind === 'text') && entry.at > clearedAt); },
    removeLink(at) { entries = entries.filter((entry) => !(entry.kind === 'link' && entry.at === at)); save(); },
    get clearedAt() { return clearedAt; },
    /** Hide everything received so far from the app. Returns an undo function. */
    clear() {
      const before = clearedAt;
      clearedAt = Date.now();
      try { localStorage.setItem(CLEARED, String(clearedAt)); } catch {}
      return () => {
        clearedAt = before;
        try { localStorage.setItem(CLEARED, String(before)); } catch {}
      };
    }
  };
})();

const Settings = (() => {
  const KEY = 'flingSettings';
  const defaults = { edgePreview: true, minimalEdge: false, autoAccept: false, tray: false, updates: true };
  let values = { ...defaults };
  try { values = { ...defaults, ...JSON.parse(localStorage.getItem(KEY)) }; } catch {}
  const sync = () => window.edgeDrop?.settings?.({ edgePreview: values.edgePreview, tray: values.tray })?.catch(() => {});
  return {
    get: (key) => values[key],
    set(key, value) {
      values[key] = value;
      try { localStorage.setItem(KEY, JSON.stringify(values)); } catch {}
      sync();
    },
    sync
  };
})();
