// Instagram (MAIN world): ищет готовые mp4 со звуком ("video_versions") в JSON,
// который приходит в разметке страницы и в ответах fetch/XHR, и передаёт их в
// overlay.js через postMessage. Сами ответы не меняет.
(() => {
  if (window.__mgIgHook) return;
  window.__mgIgHook = true;

  const RE = /"video_versions":(\[[^\]]*\])/g;
  const seen = new Set();

  function scan(text) {
    if (typeof text !== 'string' || !text.includes('"video_versions"')) return;
    const out = [];
    RE.lastIndex = 0;
    let m;
    while ((m = RE.exec(text))) {
      let arr;
      try { arr = JSON.parse(m[1]); } catch { continue; }
      // первый элемент — лучшее качество
      const url = arr?.[0]?.url;
      if (url && !seen.has(url)) { seen.add(url); out.push(url); }
    }
    if (out.length) window.postMessage({ __mgIg: true, urls: out }, location.origin);
  }

  // overlay.js запускается позже (document_idle) и просит прислать уже найденное
  window.addEventListener('message', (e) => {
    if (e.source === window && e.data?.__mgIgReq && seen.size) window.postMessage({ __mgIg: true, urls: [...seen] }, location.origin);
  });

  const wanted =(url) => /\/(graphql|api\/v1)\//.test(String(url || ''));

  const origFetch = window.fetch;
  window.fetch = function (...args) {
    const p = origFetch.apply(this, args);
    try {
      const url = args[0] instanceof Request ? args[0].url : args[0];
      if (wanted(url)) p.then((r) => r.clone().text()).then(scan).catch(() => {});
    } catch { /* noop */ }
    return p;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    if (wanted(url)) {
      this.addEventListener('load', () => {
        try { if (this.responseType === '' || this.responseType === 'text') scan(this.responseText); } catch { /* noop */ }
      });
    }
    return origOpen.call(this, method, url, ...rest);
  };

  const scanScripts = () => {
    for (const s of document.querySelectorAll('script[type="application/json"], script:not([src])')) scan(s.textContent);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scanScripts, { once: true });
  else scanScripts();
})();
