const APP_CACHE = 'map-route-app-v4';
const CDN_CACHE = 'map-route-cdn-v1';
const TILE_CACHE = 'map-route-tiles-v1';
const MAX_TILE_CACHE_ENTRIES = 300;

const APP_ASSETS = [
    './map.html',
    './map.css',
    './map.js',
    './manifest.json',
    './icon/map.png'
];

const CDN_ASSETS = [
    'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.min.css',
    'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.min.js',
    'https://cdn.jsdelivr.net/npm/leaflet-routing-machine@3.2.12/dist/leaflet-routing-machine.min.css',
    'https://cdn.jsdelivr.net/npm/leaflet-routing-machine@3.2.12/dist/leaflet-routing-machine.min.js'
];

// リアルタイムAPIはキャッシュせずそのまま通信する
const BYPASS_HOSTS = [
    'nominatim.openstreetmap.org',
    'msearch.gsi.go.jp',
    'router.project-osrm.org',
    'routing.openstreetmap.de'
];

// 地図タイル配信元
const TILE_HOSTS = [
    'tile.openstreetmap.org',
    'tile.opentopomap.org',
    'server.arcgisonline.com'
];

function isHostMatch(hostname, list) {
    return list.some(domain => hostname === domain || hostname.endsWith('.' + domain));
}

async function trimTileCache() {
    try {
        const cache = await caches.open(TILE_CACHE);
        const keys = await cache.keys();
        if (keys.length <= MAX_TILE_CACHE_ENTRIES) return;
        const removeCount = keys.length - MAX_TILE_CACHE_ENTRIES;
        for (let i = 0; i < removeCount; i++) {
            await cache.delete(keys[i]);
        }
    } catch { }
}

self.addEventListener('install', (event) => {
    event.waitUntil((async () => {
        const appCache = await caches.open(APP_CACHE);
        await Promise.allSettled(APP_ASSETS.map(url => appCache.add(url)));

        const cdnCache = await caches.open(CDN_CACHE);
        await Promise.allSettled(CDN_ASSETS.map(url => cdnCache.add(url)));

        await self.skipWaiting();
    })());
});

self.addEventListener('activate', (event) => {
    const validCaches = new Set([APP_CACHE, CDN_CACHE, TILE_CACHE]);
    event.waitUntil((async () => {
        const keys = await caches.keys();
        await Promise.all(
            keys.filter(key => !validCaches.has(key)).map(key => caches.delete(key))
        );
        await self.clients.claim();
    })());
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;

    const url = new URL(req.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

    // 1. 住所検索・ルート探索APIは常にネットワーク直通
    if (isHostMatch(url.hostname, BYPASS_HOSTS)) {
        return;
    }

    // 2. 地図タイル：キャッシュ優先（未取得なら取得してキャッシュ、上限超過分を整理）
    if (isHostMatch(url.hostname, TILE_HOSTS)) {
        event.respondWith((async () => {
            const cache = await caches.open(TILE_CACHE);
            const cached = await cache.match(req);
            if (cached) return cached;

            try {
                const res = await fetch(req);
                if (res && (res.ok || res.type === 'opaque')) {
                    cache.put(req, res.clone()).then(() => trimTileCache());
                }
                return res;
            } catch {
                return new Response('', { status: 504, statusText: 'Offline Tile' });
            }
        })());
        return;
    }

    // 3. 固定バージョンCDN（Leaflet等）：キャッシュ優先
    if (url.hostname === 'cdn.jsdelivr.net') {
        event.respondWith((async () => {
            const cache = await caches.open(CDN_CACHE);
            const cached = await cache.match(req);
            if (cached) return cached;

            const res = await fetch(req);
            if (res && (res.ok || res.type === 'opaque')) {
                cache.put(req, res.clone());
            }
            return res;
        })());
        return;
    }

    // 4. 同一オリジンのアプリ本体（map.html / map.css / map.js 等）：ネットワーク優先＋オフライン時キャッシュ
    if (url.origin === self.location.origin) {
        event.respondWith((async () => {
            const cache = await caches.open(APP_CACHE);
            try {
                const res = await fetch(req);
                if (res && res.ok) {
                    cache.put(req, res.clone());
                }
                return res;
            } catch {
                const cached = await cache.match(req);
                if (cached) return cached;
                if (req.mode === 'navigate') {
                    const fallback = await cache.match('./map.html');
                    if (fallback) return fallback;
                }
                return new Response('オフラインです', {
                    status: 503,
                    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
                });
            }
        })());
    }
});