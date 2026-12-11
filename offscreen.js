'use strict';
// Скрытый документ: качает дорожки, склеивает их (mux.js) и отдаёт blob-ссылку
// для chrome.downloads (в service worker URL.createObjectURL недоступен).
const urls = new Set();

async function fetchBuf(url) {
  const r = await fetch(url, { credentials: 'omit' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.target !== 'offscreen') return;
  if (msg.type === 'mux') {
    Promise.all([fetchBuf(msg.video), fetchBuf(msg.audio)])
      .then(([v, a]) => {
        const blob = new Blob(globalThis.muxFmp4(v, a), { type: 'video/mp4' });
        const url = URL.createObjectURL(blob);
        urls.add(url);
        reply({ ok: true, url, size: blob.size });
      })
      .catch((e) => reply({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'revoke') {
    if (urls.delete(msg.url)) URL.revokeObjectURL(msg.url);
    reply({ ok: true, left: urls.size });
  }
});
