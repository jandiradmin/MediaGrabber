'use strict';
importScripts('settings.js', 'ytdlp.js');

// Клик по иконке: открываем страницу результатов рядом с текущей вкладкой.
chrome.action.onClicked.addListener((tab) => {
  chrome.tabs.create({
    url: chrome.runtime.getURL(`grabber.html?tab=${tab.id}`),
    index: tab.index + 1,
    openerTabId: tab.id,
  });
});

// Скачивание из панели над видео → Загрузки/<название вкладки>/<файл>
function sanitize(s, max = 100) {
  s = String(s || '').replace(/[\u0000-\u001f\u007f<>:"/\\|?*~]/g, '_').replace(/\s+/g, ' ').trim().replace(/^[.\s]+|[.\s]+$/g, '');
  return (s.length > max ? s.slice(0, max).trim() : s) || 'video';
}

function downloadPath(tab, url, name) {
  if (!name) {
    name = 'video.mp4';
    try {
      const seg = new URL(url).pathname.split('/').filter(Boolean).pop();
      if (seg) name = decodeURIComponent(seg);
    } catch { /* noop */ }
  }
  name = sanitize(name, 120);
  if (!/\.[a-z0-9]{2,5}$/i.test(name)) name += '.mp4';
  return `${sanitize(tab?.title)}/${name}`;
}

// Offscreen-документ: там склеиваются дорожки и создаётся blob-ссылка.
async function ensureOffscreen() {
  const have = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (have.length) return;
  try {
    await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['BLOBS'], justification: 'Склейка видео и звука в один файл' });
  } catch (e) {
    if (!/single offscreen/i.test(e.message)) throw e; // уже создаётся параллельным запросом
  }
}

const pendingBlobs = new Map(); // downloadId -> blob url
chrome.downloads.onChanged.addListener((d) => {
  const url = pendingBlobs.get(d.id);
  if (!url || !d.state || d.state.current === 'in_progress') return;
  pendingBlobs.delete(d.id);
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'revoke', url }).catch(() => {});
});

async function downloadMerged(tab, msg) {
  await ensureOffscreen();
  const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'mux', video: msg.video, audio: msg.audio });
  if (!r?.ok) throw new Error(`склейка не удалась: ${r?.error || 'нет ответа'}`);
  const path = downloadPath(tab, '', msg.name);
  const id = await chrome.downloads.download({ url: r.url, filename: path, conflictAction: 'uniquify', saveAs: false });
  pendingBlobs.set(id, r.url);
  return { ok: true, path, size: r.size };
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.target === 'offscreen') return; // это сообщения для offscreen.js
  if (msg?.type === 'ig-prog') { igAddProgressive(sender.tab?.id, msg.urls).then(() => reply({ ok: true })); return true; }
  if (msg?.type === 'ig-resolve') { igResolve(sender.tab?.id, msg.duration).then(reply); return true; }
  if (msg?.type === 'options') { chrome.runtime.openOptionsPage(); return; }
  if (msg?.type === 'ytdlp') {
    const tabId = sender.tab?.id;
    const frameId = sender.frameId || 0;
    runYtdlp({ url: msg.url, title: sender.tab?.title, action: msg.action, src: msg.src }, (m) => {
      chrome.tabs.sendMessage(tabId, { type: 'ytdlp-update', id: msg.id, text: ytdlpText(m, msg.action), msg: m }, { frameId }).catch(() => {});
    });
    reply({ ok: true });
    return;
  }
  if (msg?.type === 'download-merged') {
    downloadMerged(sender.tab, msg).then(reply, (e) => reply({ ok: false, error: e.message }));
    return true;
  }
  if (msg?.type !== 'download') return;
  const path = downloadPath(sender.tab, msg.url, msg.name);
  chrome.downloads.download({ url: msg.url, filename: path, conflictAction: 'uniquify', saveAs: false })
    .then(() => reply({ ok: true, path }), (e) => reply({ ok: false, error: e.message }));
  return true;
});

// ---------------------------------------------------------------------------
// Перехват сетевых запросов: ловим видео/аудио/стримы, которых нет в DOM
// (например, плееры, которые подгружают .mp4 через XHR или <video> без src).
// ---------------------------------------------------------------------------
const VIDEO_EXT = /\.(mp4|webm|mov|m4v|mkv|avi|ogv|flv|3gp|wmv)(\?|#|$)/i;
const AUDIO_EXT = /\.(mp3|wav|ogg|oga|m4a|aac|flac|opus|weba)(\?|#|$)/i;
const STREAM_EXT = /\.(m3u8|mpd)(\?|#|$)/i;
const SEGMENT_EXT = /\.(ts|m4s|m4f|aac\d*|cmfv|cmfa)(\?|#|$)/i;
const MAX_PER_TAB = 400;

const key = (tabId) => `net_${tabId}`;
let queue = Promise.resolve();
const serialize = (fn) => (queue = queue.then(fn).catch((e) => console.warn(e)));

function classify(url, ct) {
  ct = (ct || '').toLowerCase();
  if (SEGMENT_EXT.test(url) || ct.includes('mp2t')) return null; // куски стрима — не нужны
  if (ct.includes('mpegurl') || ct.includes('dash+xml') || STREAM_EXT.test(url)) return 'stream';
  if (ct.startsWith('video/') || VIDEO_EXT.test(url)) return 'video';
  if (ct.startsWith('audio/') || AUDIO_EXT.test(url)) return 'audio';
  return null;
}

// ---------------------------------------------------------------------------
// Instagram / Facebook: видео играет через blob (DASH). Плеер тянет куски
// дорожек …/xxx.mp4?…&bytestart=…&byteend=…; без этих параметров CDN отдаёт
// дорожку целиком. Параметр efg (base64 JSON) содержит xpv_asset_id (общий
// для всех дорожек ролика), duration_s, bitrate и vencode_tag (…_audio — звук).
// Готовый mp4 со звуком (video_versions) присылает ig-hook.js из JSON страницы.
// ---------------------------------------------------------------------------
const IG_HOST = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/i;
const IG_MAX_ASSETS = 150;
const igKey = (tabId) => `ig_${tabId}`;

function igInfo(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { return null; }
  if (!IG_HOST.test(u.hostname) || !/\.mp4$/i.test(u.pathname)) return null;
  const efg = u.searchParams.get('efg');
  if (!efg) return null;
  let g;
  try { g = JSON.parse(atob(efg.replace(/-/g, '+').replace(/_/g, '/'))); } catch { return null; }
  if (!g?.xpv_asset_id) return null;
  u.searchParams.delete('bytestart');
  u.searchParams.delete('byteend');
  const tag = String(g.vencode_tag || '');
  const role = /progressive/i.test(tag) ? 'prog' : /audio/i.test(tag) ? 'audio' : 'video';
  const q = /(\d{3,4})p?(?:_|$)/.exec(tag.split('.').pop() || '');
  return { url: u.href, asset: String(g.xpv_asset_id), dur: Number(g.duration_s) || 0, bitrate: Number(g.bitrate) || 0, tag, role, height: q ? Number(q[1]) : 0 };
}

const IG_NAMES = { prog: (a) => `instagram_${a}.mp4`, video: (a) => `instagram_${a}_video.mp4`, audio: (a) => `instagram_${a}_audio.m4a` };

// Обновляет дорожку ролика; в журнал для страницы результатов кладёт только лучшие.
async function igStore(tabId, info, size = 0) {
  const k = igKey(tabId);
  const assets = (await chrome.storage.session.get(k))[k] || {};
  const a = assets[info.asset] || (assets[info.asset] = { asset: info.asset, dur: 0 });
  a.dur = a.dur || info.dur;
  a.t = Date.now();
  if (info.role !== 'prog') a.played = a.t; // плеер качает куски — ролик реально проигрывается
  const prev = a[info.role];
  // видео: берём дорожку с наибольшим битрейтом; звук и готовый mp4 — первую попавшуюся
  const better = !prev || (info.role === 'video' && info.bitrate > (prev.bitrate || 0));
  const replaced = better && prev && prev.url !== info.url ? prev.url : null;
  if (better) a[info.role] = { url: info.url, bitrate: info.bitrate, height: info.height, size: size || 0 };
  else if (prev.url === info.url && size > (prev.size || 0)) prev.size = size;

  const ids = Object.keys(assets);
  if (ids.length > IG_MAX_ASSETS) {
    ids.sort((x, y) => assets[x].t - assets[y].t).slice(0, ids.length - IG_MAX_ASSETS).forEach((id) => delete assets[id]);
  }
  await chrome.storage.session.set({ [k]: assets });

  if (!better && !(size && prev.url === info.url)) return;
  const nk = key(tabId);
  const net = (await chrome.storage.session.get(nk))[nk] || {};
  if (replaced) delete net[replaced];
  const cur = a[info.role];
  if (!net[cur.url] && Object.keys(net).length >= MAX_PER_TAB) return;
  net[cur.url] = {
    url: cur.url, kind: info.role === 'audio' ? 'audio' : 'video', mime: info.role === 'audio' ? 'audio/mp4' : 'video/mp4',
    size: cur.size || 0, h: cur.height || 0, source: 'network', fname: IG_NAMES[info.role](info.asset),
    alt: info.role === 'video' ? 'Instagram: только видео, без звука' : info.role === 'audio' ? 'Instagram: только звук' : 'Instagram: видео со звуком',
  };
  await chrome.storage.session.set({ [nk]: net });
}

function igAddProgressive(tabId, urls) {
  if (tabId == null || !Array.isArray(urls)) return Promise.resolve();
  return serialize(async () => {
    for (const raw of urls.slice(0, 50)) {
      const info = igInfo(raw);
      if (info) await igStore(tabId, { ...info, role: 'prog' });
    }
  });
}

// Подбирает ролик для <video> по длительности (в efg она округлена до секунд);
// среди подходящих — тот, чьи куски плеер запрашивал последним.
async function igResolve(tabId, duration) {
  await queue;
  const k = igKey(tabId);
  const list = Object.values((await chrome.storage.session.get(k))[k] || {}).filter((a) => a.prog || a.video);
  const d = Number(duration);
  const fits = (a) => !(d > 0 && isFinite(d) && a.dur) || Math.abs(a.dur - d) <= 1.5;
  const cand = list.filter(fits).sort((x, y) => (y.played || 0) - (x.played || 0) || y.t - x.t);
  const a = cand[0];
  if (!a) return { ok: false };
  const pick = (role) => a[role] && { url: a[role].url, name: IG_NAMES[role](a.asset), height: a[role].height || 0 };
  return { ok: true, asset: a.asset, prog: pick('prog'), video: pick('video'), audio: pick('audio') };
}

chrome.webRequest.onResponseStarted.addListener(
  (d) => {
    if (d.tabId < 0 || !/^https?:/.test(d.url)) return;
    const header = (n) => d.responseHeaders?.find((h) => h.name.toLowerCase() === n)?.value || '';
    const ig = igInfo(d.url);
    if (ig) {
      const range = /\/(\d+)\s*$/.exec(header('content-range'));
      const size = range ? Number(range[1]) : (/bytestart/.test(d.url) ? 0 : Number(header('content-length')) || 0);
      serialize(() => igStore(d.tabId, ig, size));
      return;
    }
    const ct = header('content-type');
    const kind = classify(d.url, ct);
    if (!kind) return;
    // Для range-запросов реальный размер в Content-Range: bytes 0-100/123456
    const range = /\/(\d+)\s*$/.exec(header('content-range'));
    const size = Number(range ? range[1] : header('content-length')) || 0;

    serialize(async () => {
      const k = key(d.tabId);
      const data = (await chrome.storage.session.get(k))[k] || {};
      if (!data[d.url] && Object.keys(data).length >= MAX_PER_TAB) return;
      data[d.url] = { url: d.url, kind, mime: ct.split(';')[0], size: Math.max(size, data[d.url]?.size || 0), source: 'network' };
      await chrome.storage.session.set({ [k]: data });
    });
  },
  { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other', 'object'] },
  ['responseHeaders']
);

// Сброс журнала при переходе на другую страницу и при закрытии вкладки.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading' && info.url) serialize(() => chrome.storage.session.remove(key(tabId)));
});
chrome.tabs.onRemoved.addListener((tabId) => serialize(() => chrome.storage.session.remove([key(tabId), igKey(tabId)])));
