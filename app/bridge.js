'use strict';
if (window.__TAURI__) {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const on = (event) => (callback) => {
    void listen(event, ({ payload }) => callback(payload)).catch(console.error);
  };
  const call = (command, payload) => invoke(command, payload).catch((error) => {
    throw new Error(typeof error === 'string' ? error : error.message);
  });
  window.edgeDrop = {
    native: true,
    config: () => call('config'),
    choose: (recipient) => call('choose', { recipient }),
    dropTo: (recipient) => call('drop_to', { recipient }),
    lanFind: (code) => call('lan_find', { code }),
    edge: (value) => call('set_edge', { value }),
    async read() {
      const payload = new Uint8Array(await call('read_file'));
      return payload[0] === 0 ? { digest: new TextDecoder().decode(payload.subarray(1)) } :
        { chunk: payload.subarray(1) };
    },
    write: (data) => call('write_file', data),
    receive: (name, size) => call('receive_file', { name, size }),
    finish: (digest) => call('finish_file', { digest }),
    thumbnail: () => call('source_thumbnail'),
    releaseSource: () => call('release_source'),
    releaseIncoming: () => call('release_incoming'),
    reveal: (latest = false) => call('reveal', { latest }),
    chooseFolder: () => call('choose_folder'),
    notify: (notice) => call('notify_offer', { notice }),
    decide: (id, accept) => call('notice_decision', { id, accept }),
    decisionResult: (id, error) => call('notice_result', { id, error }),
    dismissNotice: () => call('dismiss_notice'),
    quit: () => call('quit_app'),
    demo: () => call('launch_demo'),
    showHome: () => call('show_home'),
    library: () => call('library_list'),
    libraryThumbnail: (name) => call('library_thumbnail', { name }),
    async libraryRead(name, limit) {
      return new Uint8Array(await call('library_read', limit == null ? { name } : { name, limit }));
    },
    libraryOpen: (name) => call('library_open', { name }),
    libraryReveal: (name) => call('library_reveal', { name }),
    onOffer: on('native-offer'),
    onError: on('native-error'),
    onEdge: on('edge-update'),
    onDrag: on('native-drag'),
    onDragPosition: on('edge-drag-position'),
    onApproach: on('edge-approach'),
    onMainDragOver: on('main-drag-over'),
    onMainDrop: on('main-drop'),
    onNotice: on('incoming-notice'),
    onDecision: on('offer-decision'),
    onDecisionResult: on('offer-decision-result')
  };
}
