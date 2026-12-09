// Sámara Adventures — actualización automática y modo offline.
// Conserva la caché de instalaciones anteriores.
const CACHE = 'samara-kiosk-v2';
const INDEX = new URL('index.html', self.registration.scope).href;
const CORE = ['manifest.webmanifest', 'icon-192.png', 'icon-512.png'];
const REV_META = /(<meta name="catalog-content-revision" content=")[^"]*(")/;
const IMAGE_RE = /(?:https:\/\/[^\s'"<>(),]+\/|images\/)[^\s'"<>(),]+\.(?:webp|jpe?g|png|gif|svg|avif)(?:\?[^\s'"<>(),]*)?/gi;
let checking;
let preparing;
let assetRevision = '';

async function revision(html) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(html));
  return Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, '0')).join('');
}
async function validIndex(response) {
  if (!response || !response.ok) throw new Error('Catalog unavailable');
  const html = await response.clone().text();
  if (!html.includes('Sámara Adventures') || !html.includes('tour-oceanseafari')) throw new Error('Invalid catalog');
  return { response, html, hash: await revision(html) };
}
async function downloadIndex() {
  return validIndex(await fetch(INDEX, { cache: 'no-store', credentials: 'same-origin' }));
}
async function storedIndex(cache) {
  return validIndex(await cache.match(INDEX));
}
async function saveIndex(cache, result) {
  await cache.put(INDEX, result.response.clone());
}
function pageResponse(result) {
  const html = result.html.replace(REV_META, (_, start, end) => start + result.hash + end);
  const headers = new Headers(result.response.headers);
  for (const key of ['content-length', 'content-encoding', 'etag', 'last-modified']) headers.delete(key);
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  return new Response(html, { status: 200, headers });
}
async function navigation() {
  const cache = await caches.open(CACHE);
  try {
    const result = await downloadIndex();
    await saveIndex(cache, result);
    return pageResponse(result);
  } catch {
    try { return pageResponse(await storedIndex(cache)); }
    catch { return new Response('Catálogo no disponible sin conexión. / Offline catalog unavailable.', {status: 503, headers:{'Content-Type':'text/plain; charset=utf-8'}}); }
  }
}
function fetchLatest() {
  if (!checking) checking = (async () => {
    const cache = await caches.open(CACHE);
    const result = await downloadIndex();
    await saveIndex(cache, result);
    return result;
  })().finally(() => { checking = null; });
  return checking;
}
async function prepare() {
  if (preparing) return preparing;
  preparing = (async () => {
    const cache = await caches.open(CACHE);
    let result;
    try { result = await storedIndex(cache); }
    catch { result = await fetchLatest(); }
    const assets = [...new Set([...CORE, ...(result.html.match(IMAGE_RE) || [])])];
    let failed = 0;
    for (let i = 0; i < assets.length; i += 6) {
      await Promise.all(assets.slice(i, i + 6).map(async path => {
        try {
          const url = new URL(path, self.registration.scope);
          const req = new Request(url, { mode: url.origin === self.location.origin ? 'same-origin' : 'no-cors' });
          if (await cache.match(req)) return;
          const response = await fetch(req);
          if (!response.ok && response.type !== 'opaque') throw new Error('Unavailable');
          await cache.put(req, response);
        } catch { failed++; }
      }));
    }
    if (!failed) assetRevision = result.hash;
    return { type: 'offline-status', failed };
  })().finally(() => { preparing = null; });
  return preparing;
}
self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(CACHE);
  try { await saveIndex(cache, await downloadIndex()); }
  catch { await storedIndex(cache); }
  await Promise.allSettled(CORE.map(async path => {
    const url = new URL(path, self.registration.scope);
    if (!(await cache.match(url))) await cache.add(url);
  }));
  await self.skipWaiting();
})()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('message', event => {
  if (event.data?.type === 'SKIP_WAITING') {
    event.waitUntil(self.skipWaiting()); return;
  }
  if (event.data?.type === 'prepare') {
    event.waitUntil(prepare().then(result => event.source?.postMessage(result)).catch(() => event.source?.postMessage({type:'offline-status',failed:1})));
    return;
  }
  if (event.data?.type !== 'CHECK_CATALOG_UPDATE') return;
  event.waitUntil((async () => {
    try {
      const result = await fetchLatest();
      if (event.data.revision !== result.hash) {
        event.source?.postMessage({type:'catalog-update-ready',revision:result.hash});
      }
      if (assetRevision !== result.hash) {
        const prepared = await prepare();
        event.source?.postMessage(prepared);
      }
    } catch { /* Offline: keep existing version and retry on the next check. */ }
  })());
});
self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (req.mode === 'navigate' && [INDEX, self.registration.scope].includes(url.origin + url.pathname)) {
    event.respondWith(navigation()); return;
  }
  // Refresh same-origin images in the background, preserving instant offline display.
  // The first load of a newly named picture obtains its current network version.
  if (req.destination === 'image' || /\.(?:webp|jpe?g|png|gif|svg|avif)$/i.test(url.pathname)) {
    const cached = caches.open(CACHE).then(c => c.match(req));
    const refresh = (async () => {
      const c = await caches.open(CACHE);
      const response = await fetch(req, {cache:'no-cache'});
      if (response.ok || response.type === 'opaque') await c.put(req, response.clone());
      return response;
    })();
    event.waitUntil(refresh.then(()=>{},()=>{}));
    event.respondWith((async () => (await cached) || await refresh.catch(()=>Response.error()))());
    return;
  }
  // Keep the existing offline support for static files; never cache arbitrary external pages.
  if (['style','font','script','manifest'].includes(req.destination)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const response = await fetch(req);
        if (response.ok || response.type === 'opaque') await cache.put(req,response.clone());
        return response;
      } catch { return (await cache.match(req)) || Response.error(); }
    })());
  }
});
