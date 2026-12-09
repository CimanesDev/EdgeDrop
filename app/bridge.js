'use strict';
if (window.__TAURI__) {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const on = (event) => (callback) => {
    void listen(event, ({ payload }) => callback(payload)).catch(console.error);
  };
  const call = (command, payload, options) => invoke(command, payload, options).catch((error) => {
    throw new Error(typeof error === 'string' ? error : error.message);
  });
  window.edgeDrop = {
    native: true,
    config: () => call('config'),
    choose: (recipient) => call('choose', { recipient }),
    dropTo: (recipient) => call('drop_to', { recipient }),
    lanFind: (code) => call('lan_find', { code }),
    edge: (value) => call('set_edge', { value }),
    async read(id) {
      const payload = new Uint8Array(await call('read_file', { id }));
      return payload[0] === 0 ? { digest: new TextDecoder().decode(payload.subarray(1)) } :
        { chunk: payload.subarray(1) };
    },
    write: (id, data) => call('write_file', data, { headers: { 'x-transfer': id } }),
    receive: (id, name, size) => call('receive_file', { id, name, size }),
    finish: (id, digest) => call('finish_file', { id, digest }),
    thumbnail: (id) => call('source_thumbnail', { id }),
    releaseSource: (id) => call('release_source', { id }),
    releaseIncoming: (id) => call('release_incoming', { id }),
    openLink: (url) => call('open_link', { url }),
    unpackFolder: (name) => call('unpack_folder', { name }),
    readClipboard: () => call('read_clipboard'),
    phoneOpen: (name) => call('phone_open', { name }),
    phoneStatus: () => call('phone_status'),
    phoneForget: () => call('phone_forget'),
    phoneStop: () => call('phone_stop'),
    phoneQr: (url) => call('phone_qr', { url }),
    phoneChoose: () => call('phone_choose'),
    phoneDrop: () => call('phone_drop'),
    phoneText: (text) => call('phone_text', { text }),
    phoneClipboardImage: (name) => call('phone_clipboard_image', { name }),
    onPhone: on('phone-event'),
    sendClipboardImage: (recipient, name) => call('send_clipboard_image', { recipient, name }),
    openFolder: (name) => call('library_open_folder', { name }),
    previewEdges: () => call('preview_edges'),
    checkUpdate: () => call('update_check'),
    installUpdate: () => call('update_install'),
    openUpdatePage: () => call('update_page'),
    settings: (value) => call('set_settings', { value }),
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
    onPreview: on('edge-preview'),
    onMainDragOver: on('main-drag-over'),
    onMainDrop: on('main-drop'),
    onNotice: on('incoming-notice'),
    onDecision: on('offer-decision'),
    onDecisionResult: on('offer-decision-result')
  };
}
