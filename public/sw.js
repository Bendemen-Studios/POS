// Keep authenticated API/catalogue cache intact during shell updates.
const CACHE_NAME = 'bendemen-pos-v30';
const SHELL_CACHE = 'bendemen-pos-shell-v32';
const PREVIOUS_SHELL_CACHE = 'bendemen-pos-shell-v31';
const OFFLINE_URL = '/login';
const OFFLINE_FALLBACK_URL = '/offline.html';
const NAVIGATION_TIMEOUT = 5000;
const API_TIMEOUT = 5000;
const PRODUCT_API_TIMEOUT = 180000;
const CHECKOUT_TIMEOUT = 15000;

const APP_SHELL = ['/','/login','/select-store','/pickup','/admin','/manifest.json','/favicon.ico',OFFLINE_FALLBACK_URL,'/recover.html'];
const CACHEABLE_API_PREFIXES = ['/api/auth/store-selection','/api/admin/users','/api/woocommerce/products','/api/woocommerce/customers','/api/woocommerce/orders','/api/woocommerce/pickup-order'];
const STALE_WHILE_REVALIDATE_API = new Set(['/api/admin/users','/api/woocommerce/orders','/api/woocommerce/pickup-order']);

function timeoutFetch(request, timeout = NAVIGATION_TIMEOUT) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  return fetch(request, { cache: 'no-store', signal: controller.signal }).finally(() => clearTimeout(timer));
}

async function cacheResponse(cache, request, response) {
  if (response && response.ok && response.type !== 'opaqueredirect') {
    try { await cache.put(request, response.clone()); } catch (_) {}
  }
  return response;
}

function isCacheableApi(pathname) { return CACHEABLE_API_PREFIXES.some(prefix => pathname === prefix || pathname.startsWith(`${prefix}?`)); }

async function getAuthorizedCacheKey(request) {
  const authorization = request.headers.get('Authorization');
  if (!authorization) return null;

  const url = new URL(request.url);
  // Product catalogue data is shared across POS users; all other cached API
  // responses are isolated by the signed session to avoid cross-account leaks.
  if (url.pathname === '/api/woocommerce/products') {
    // Product data and exclusions are branch-specific. Never share one cache
    // entry between stores, and never cache an unscoped admin/global request.
    // Admin exclusion-management requests contain the unfiltered source
    // catalog. Never place that privileged response in the shared POS cache.
    if (url.searchParams.get('include_excluded') === '1') return null;
    const storeId = url.searchParams.get('store_id');
    if (!storeId) return null;
    url.search = '';
    url.searchParams.set('store_id', storeId);
    return new Request(url.toString(), { method: 'GET' });
  }

  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(authorization));
    const sessionHash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    url.searchParams.delete('_sync');
    url.searchParams.delete('_');
    url.searchParams.set('__pos_session_cache', sessionHash);
    return new Request(url.toString(), { method: 'GET' });
  } catch (_) {
    return null;
  }
}

async function refreshApiCache(request, timeout = API_TIMEOUT) {
  try {
    const response = await timeoutFetch(request, timeout);
    if (response.ok) {
      const cacheKey = await getAuthorizedCacheKey(request);
      if (cacheKey) {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(cacheKey, response.clone());
      }
    }
    return response;
  } catch (_) { return null; }
}

async function onlineFirstApi(request, timeout = API_TIMEOUT) {
  if (!request.headers.get('Authorization')) {
    return new Response(JSON.stringify({ success:false, error:'Sessie ontbreekt.' }), { status:401, headers:{'Content-Type':'application/json','Cache-Control':'no-store'} });
  }
  const fresh = await refreshApiCache(request, timeout);
  if (fresh && fresh.ok) return fresh;
  if (fresh && (fresh.status === 401 || fresh.status === 403)) return fresh;
  const cacheKey = await getAuthorizedCacheKey(request);
  const cache = await caches.open(CACHE_NAME);
  const cached = cacheKey ? await cache.match(cacheKey) : null;
  if (cached) return cached;
  return new Response(JSON.stringify({ success:false, offline:true, error:'Server niet bereikbaar en geen lokale cache beschikbaar.' }), { status:503, headers:{'Content-Type':'application/json','Cache-Control':'no-store'} });
}

async function handleProductRequest(request) {
  const url = new URL(request.url);
  const forceFresh = ['refresh', 'fresh', '_sync', 'preload'].some(key => url.searchParams.has(key));
  const cacheKey = await getAuthorizedCacheKey(request);
  const cache = await caches.open(CACHE_NAME);

  // Explicit syncs must always reach the server; never answer them with an
  // older service-worker response.
  if (forceFresh) {
    const fresh = await refreshApiCache(request, PRODUCT_API_TIMEOUT);
    if (fresh && fresh.ok) return fresh;
    if (fresh && (fresh.status === 401 || fresh.status === 403)) return fresh;
    if (fresh) return fresh;
    return new Response(JSON.stringify({ success:false, offline:true, error:'Geen antwoord van de POS-server binnen 180 seconden.' }), { status:503, headers:{'Content-Type':'application/json','Cache-Control':'no-store'} });
  }

  const cached = cacheKey ? await cache.match(cacheKey) : null;
  if (cached) {
    refreshApiCache(request, PRODUCT_API_TIMEOUT).catch(() => {});
    return cached;
  }
  const fresh = await refreshApiCache(request, PRODUCT_API_TIMEOUT);
  if (fresh && fresh.ok) return fresh;
  if (fresh && (fresh.status === 401 || fresh.status === 403)) return fresh;
  return new Response(JSON.stringify({ success:false, offline:true, error:'Server niet bereikbaar en geen lokale productcache beschikbaar voor dit filiaal.' }), { status:503, headers:{'Content-Type':'application/json','Cache-Control':'no-store'} });
}

async function handleStaleApiRequest(request) {
  if (!request.headers.get('Authorization')) {
    return new Response(JSON.stringify({ success:false, error:'Sessie ontbreekt.' }), { status:401, headers:{'Content-Type':'application/json','Cache-Control':'no-store'} });
  }
  const cacheKey = await getAuthorizedCacheKey(request);
  const cache = await caches.open(CACHE_NAME);
  const cached = cacheKey ? await cache.match(cacheKey) : null;
  if (cached) {
    refreshApiCache(request, API_TIMEOUT).catch(() => {});
    return cached;
  }
  return onlineFirstApi(request, API_TIMEOUT);
}

async function handleServerStatusRequest(request) {
  try {
    const response = await timeoutFetch(request, 5000);
    if (response.ok) return response;
    throw new Error(`server status ${response.status}`);
  } catch (_) {
    return new Response(JSON.stringify({ success:false, offline:true, error:'POS-server offline of niet bereikbaar.' }), { status:503, headers:{'Content-Type':'application/json','Cache-Control':'no-store'} });
  }
}

async function handleCheckoutRequest(request) {
  try {
    const response = await timeoutFetch(request, CHECKOUT_TIMEOUT);
    if (response.ok) return response;
    throw new Error(`checkout ${response.status}`);
  } catch (_) {
    return new Response(JSON.stringify({ success:false, offline:true, queued:true, error:'POS-server offline of niet bereikbaar. De bestelling wordt lokaal opgeslagen.' }), { status:503, headers:{'Content-Type':'application/json'} });
  }
}



function validStaticResponse(response, url) {
  if (!response || !response.ok || response.redirected) return false;
  const type = (response.headers.get('content-type') || '').toLowerCase();
  const pathname = new URL(url, self.location.origin).pathname;
  if (pathname.endsWith('.js')) return /javascript|ecmascript/.test(type);
  if (pathname.endsWith('.css')) return type.includes('text/css');
  return !type.includes('text/html');
}

async function documentAssets(response) {
  const html = await response.clone().text();
  const urls = new Set();
  const pattern = /(?:src|href)=["']([^"']+)["']/gi;
  let match;
  while ((match = pattern.exec(html))) {
    try {
      const url = new URL(match[1], self.location.origin);
      if (url.origin === self.location.origin && url.pathname.startsWith('/_next/static/') && /\.(js|css)$/.test(url.pathname)) {
        urls.add(url.toString());
      }
    } catch (_) {}
  }
  return [...urls];
}

async function findStatic(url) {
  for (const name of [SHELL_CACHE, PREVIOUS_SHELL_CACHE, CACHE_NAME]) {
    const cache = await caches.open(name);
    const cached = await cache.match(url);
    if (validStaticResponse(cached, url)) return cached;
  }
  return null;
}

async function cacheDocumentAssets(cache, response, download = true) {
  if (!response || !response.ok || response.redirected) return false;
  try {
    const urls = await documentAssets(response);
    // A Next.js shell without its JavaScript and stylesheet cannot hydrate.
    if (!urls.some(url => new URL(url).pathname.endsWith('.js')) ||
        !urls.some(url => new URL(url).pathname.endsWith('.css'))) return false;
    const complete = await Promise.all(urls.map(async url => {
      try {
        const existing = await findStatic(url);
        if (existing) { await cache.put(url, existing.clone()); return true; }
        if (!download) return false;
        const asset = await timeoutFetch(new Request(url), 8000);
        if (!validStaticResponse(asset, url)) return false;
        await cache.put(url, asset.clone());
        return true;
      } catch (_) { return false; }
    }));
    return complete.every(Boolean);
  } catch (_) { return false; }
}

const SHELL_ROUTES = new Set(['/', '/login', '/select-store', '/pickup', '/admin']);

async function saveShell(cache, url, response) {
  const pathname = new URL(url, self.location.origin).pathname;
  if (!response.ok || response.redirected) return false;
  if (SHELL_ROUTES.has(pathname) && !(await cacheDocumentAssets(cache, response))) return false;
  await cache.put(pathname, response.clone());
  return true;
}

async function warmShell(cache) {
  await Promise.allSettled(APP_SHELL.map(async url => {
    try { const response = await timeoutFetch(url, 5000); await saveShell(cache, url, response); } catch (_) {}
  }));
}

self.addEventListener('install', event => {
  // Retain the previous complete shell and cached API data until a new
  // document and its assets have been downloaded successfully.
  event.waitUntil(self.skipWaiting());
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await self.clients.claim();
    // Do not block activation on downloading an entire deployment.
    await caches.open(SHELL_CACHE);
  })());
});

async function cachedNavigation(pathname) {
  const target = await caches.open(SHELL_CACHE);
  for (const name of [SHELL_CACHE, PREVIOUS_SHELL_CACHE, CACHE_NAME]) {
    const cache = await caches.open(name);
    const cached = await cache.match(pathname, { ignoreSearch: true });
    if (cached && await cacheDocumentAssets(target, cached, false)) return cached;
  }
  for (const name of [SHELL_CACHE, PREVIOUS_SHELL_CACHE, CACHE_NAME]) {
    const offline = await (await caches.open(name)).match(OFFLINE_FALLBACK_URL);
    if (offline) return offline;
  }
  return new Response('<!doctype html><html lang="nl"><meta name="viewport" content="width=device-width, initial-scale=1"><title>BDM POS</title><body style="font-family:Arial;padding:30px"><h1>BDM POS</h1><p>De kassa kan nu niet volledig laden. Lokale bestellingen blijven bewaard.</p><button onclick="location.reload()">Opnieuw proberen</button></body></html>', { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

self.addEventListener('message', event => {
  if (event.data?.type === 'SKIP_WAITING') event.waitUntil(self.skipWaiting());
  if (event.data?.type === 'WARM_SHELL') event.waitUntil(caches.open(SHELL_CACHE).then(warmShell));
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.method === 'GET' && ['/recover.html', '/api/recover'].includes(url.pathname)) {
    event.respondWith(fetch(request, { cache: 'no-store' }).catch(() => cachedNavigation('/recover.html')));
    return;
  }
  if (request.method === 'GET' && url.pathname === '/api/admin/store' && (url.searchParams.has('_pos_health') || url.searchParams.has('healthcheck'))) { event.respondWith(handleServerStatusRequest(request)); return; }
  if (request.method === 'GET' && isCacheableApi(url.pathname) && !request.headers.get('Authorization')) {
    event.respondWith(new Response(JSON.stringify({ success:false, error:'Sessie ontbreekt.' }), { status:401, headers:{'Content-Type':'application/json','Cache-Control':'no-store'} }));
    return;
  }
  if (request.method === 'GET' && url.pathname === '/api/woocommerce/products') { event.respondWith(handleProductRequest(request)); return; }
  // Admin order pages must receive authoritative data and allow the Core worker time to respond.
  if (request.method === 'GET' && url.pathname === '/api/woocommerce/orders') { event.respondWith(fetch(request, { cache: 'no-store' })); return; }
  if (request.method === 'GET' && STALE_WHILE_REVALIDATE_API.has(url.pathname)) { event.respondWith(handleStaleApiRequest(request)); return; }
  if (request.method !== 'GET') return;
  if (url.pathname.startsWith('/api/') && isCacheableApi(url.pathname)) { event.respondWith(onlineFirstApi(request, API_TIMEOUT)); return; }
  if (url.pathname.startsWith('/api/')) { event.respondWith(fetch(request)); return; }
  if (url.pathname.startsWith('/_next/static/')) {
    event.respondWith((async () => {
      const recoveryProbe = url.searchParams.has('pos_recovery_probe');
      if (recoveryProbe) return fetch(request, { cache: 'no-store' });
      const cached = await findStatic(request.url);
      if (cached) return cached;
      const response = await fetch(request);
      if (validStaticResponse(response, request.url)) {
        try { await (await caches.open(SHELL_CACHE)).put(request, response.clone()); } catch (_) {}
      }
      return response;
    })());
    return;
  }
  if (request.mode === 'navigate') {
    if (url.searchParams.has('pos_recovered')) {
      event.respondWith(fetch(request, { cache: 'no-store' }).catch(() => cachedNavigation(url.pathname)));
      return;
    }
    // Serve online HTML immediately. Asset validation belongs to the offline
    // cache, never to the live navigation's critical path.
    const live = timeoutFetch(request, NAVIGATION_TIMEOUT).catch(() => null);
    if (SHELL_ROUTES.has(url.pathname)) {
      event.waitUntil(live.then(response => {
        if (!response || !response.ok || response.redirected) return;
        const copy = response.clone();
        return caches.open(SHELL_CACHE).then(cache => saveShell(cache, url.pathname, copy));
      }).catch(() => {}));
    }
    event.respondWith(live.then(response => {
      if (response && (response.status < 500 || !SHELL_ROUTES.has(url.pathname))) return response;
      return cachedNavigation(url.pathname);
    }));
    return;
  }
  // Do not cache arbitrary navigation/data responses or old Next.js manifests.
  if (url.pathname.startsWith('/_next/')) return;
  event.respondWith(caches.match(request).then(cached => { if (cached) return cached; return fetch(request).then(async response => { const cache = await caches.open(SHELL_CACHE); return cacheResponse(cache, request, response); }); }));
});
