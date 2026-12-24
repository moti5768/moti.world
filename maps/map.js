let navMode = false;              // ナビモード ON/OFF
let routingControl = null;        // ルーティングコントロール
let currentDestination = null;    // 目的地を保持
let userSelectedRoute = null;     // ユーザーが代替ルートを選択した場合に保持
let userInteracting = false;
let programMoving = false;
let currentLabel = null;
let currentLatLng = null;
let currentSpeed = 0;
// ===== マップ中心の市町村を表示 =====
let lastCenterFetch = 0;
let lastCenterKey = '';
let currentCenterController = null; // 中断用

// ====== よく使う要素 ======
const panel = document.querySelector('.panel');
const navModeBtn = document.getElementById("navModeBtn");
const cancelNavBtn = document.getElementById("cancelNavBtn");
const elEta = document.getElementById("eta");
const elCurrentAddr = document.getElementById("currentAddress");
const elDestAddr = document.getElementById("destAddress");
const elTotalDist = document.getElementById("totalDist");
const elAvgSpeed = document.getElementById("avgSpeed");
const elMaxSpeed = document.getElementById("maxSpeed");
const elMovingTime = document.getElementById("movingTime");
const elCenterLocation = document.getElementById("centerLocation");
const lastAge = document.getElementById('lastAge');

const centerToggle = document.getElementById('centerToggle');
const stopBtn = document.getElementById('stopBtn');
const restartBtn = document.getElementById('restartBtn');
const reloadBtn = document.getElementById('reloadBtn');
const searchForm = document.getElementById('searchForm');
const searchInput = document.getElementById('searchInput');
const searchResults = document.getElementById('searchResults');

const elLat = document.getElementById('lat');
const elLng = document.getElementById('lng');
const elAcc = document.getElementById('acc');
const elAlt = document.getElementById('alt');
const elSpeed = document.getElementById('speed');
const elHeading = document.getElementById('heading');

// ログUI
const logToggleBtn = document.getElementById('logToggleBtn');
const log = document.getElementById('log');
const logContainer = document.getElementById('log-container');

// ===== ログ折りたたみ =====
let logRenderDirty = false; // 折りたたみ・非表示中の未反映フラグ

logToggleBtn.addEventListener('click', () => {
    log.classList.toggle('collapsed');
    logtoggle();
});
function logtoggle() {
    const collapsed = log.classList.contains('collapsed');
    logContainer.classList.toggle('collapsed', collapsed);
    logToggleBtn.classList.toggle('is-collapsed', collapsed);
    logToggleBtn.textContent = '▼';
    if (!collapsed) {
        if (logRenderDirty) renderLogList();
        requestAnimationFrame(() => panel.scrollTo({ top: panel.scrollHeight, behavior: 'smooth' }));
    }
}
// ログ初期読み込み
log.classList.add('collapsed');
logtoggle();

// ===== マップ・トラッキング初期化 =====
let map, marker, accuracyCircle = null, watchId = null, pathSegments = [], polylines = [], logData = [];
let lastFetchTime = 0, lastPosTime = 0, follow = true, lastOrientation = null;
const LS_KEYS = { PATH: 'hp_map_path_v3', LOG: 'hp_map_log_v3' }; // 旧localStorageからの移行用
const PREF_KEYS = { DARK: 'hp_map_pref_dark', BASE: 'hp_map_pref_base' };
const IDB_CONFIG = {
    DB_NAME: 'MapRouteTrackerDB',
    DB_VERSION: 1,
    STORE_NAME: 'appState',
    KEYS: { PATH: 'pathSegments', LOG: 'logData', STATS: 'tripStats' }
};

// ===== マップ初期化 =====
async function initMap() {
    // 仮の初期座標（東京駅など）
    let initLat = 35.6812, initLng = 139.7671;
    let initialZoom = 17;
    const lastPath = pathSegments;

    // IndexedDBから復元された最後の位置があれば使用
    if (lastPath && lastPath.length && lastPath[lastPath.length - 1].length) {
        const lastPoint = lastPath[lastPath.length - 1].slice(-1)[0];
        if (lastPoint) {
            initLat = lastPoint[0];
            initLng = lastPoint[1];
            initialZoom = 17;
        }
    }

    // ===== マップ作成（Canvas描画＋省電力設定） =====
    map = L.map('map', {
        preferCanvas: true,
        zoomAnimation: true,
        fadeAnimation: true,
        markerZoomAnimation: true,
        inertia: true,
        inertiaDeceleration: 2500,
        zoomControl: false,
        attributionControl: false,
    }).setView([initLat, initLng], initialZoom);

    // --- タイルレイヤー共通オプション（通信量・メモリ・バッテリー最適化） ---
    const COMMON_TILE_OPTS = {
        detectRetina: false,
        tileSize: 256,
        updateWhenIdle: true,       // パン終了時に読み込み
        updateWhenZooming: false,   // ズーム中の途中読み込みを抑止
        keepBuffer: 1,              // 画面外バッファを最小限に
    };

    // --- タイルレイヤー定義 ---
    const osmLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        ...COMMON_TILE_OPTS,
        maxZoom: 19,
        attribution: '© OpenStreetMap contributors',
    });

    const terrainLayer = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
        ...COMMON_TILE_OPTS,
        maxZoom: 17,
        attribution: '© OpenTopoMap contributors',
    });

    const satelliteLayer = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
        ...COMMON_TILE_OPTS,
        maxZoom: 20,
        attribution: 'Tiles © Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community'
    });

    const baseLayers = { "標準": osmLayer, "地形": terrainLayer, "衛星": satelliteLayer };
    let currentBase = "標準";
    let darkMode = false;
    try {
        const savedBase = localStorage.getItem(PREF_KEYS.BASE);
        if (savedBase && baseLayers[savedBase]) currentBase = savedBase;
        darkMode = localStorage.getItem(PREF_KEYS.DARK) === '1';
    } catch { }

    // 保存されたベースレイヤーを初期表示
    baseLayers[currentBase].addTo(map);

    // レイヤー切替コントロール追加（右上）
    L.control.layers(baseLayers, null, { position: 'topright' }).addTo(map);

    // ===== コントロール =====
    L.control.zoom({ position: 'topleft' }).addTo(map);
    L.control.attribution({ position: 'bottomleft' }).addTo(map);

    // ===== ダークモード制御（設定の自動保存＆復元対応） =====
    const darkModeToggle = document.getElementById("darkModeToggle");
    const mapContainerEl = document.getElementById("map");

    function applyMapTheme() {
        mapContainerEl.classList.toggle("dark-tiles-standard", darkMode && currentBase === "標準");
        mapContainerEl.classList.toggle("dark-tiles-dim", darkMode && currentBase !== "標準");
    }

    function applyDarkModeUI() {
        document.body.classList.toggle("dark-mode", darkMode);
        if (darkModeToggle) {
            darkModeToggle.textContent = darkMode ? "☀ ライト" : "🌙 ダーク";
        }
        applyMapTheme();
    }

    // 初期テーマを適用
    applyDarkModeUI();

    // ベースレイヤー変更時は適用＋保存
    map.on("baselayerchange", (e) => {
        currentBase = e.name;
        applyMapTheme();
        try { localStorage.setItem(PREF_KEYS.BASE, currentBase); } catch { }
    });

    // ダークモードトグル
    darkModeToggle?.addEventListener("click", () => {
        darkMode = !darkMode;
        applyDarkModeUI();
        try { localStorage.setItem(PREF_KEYS.DARK, darkMode ? '1' : '0'); } catch { }
    });

    // ===== ドラッグ・ズーム開始時にユーザー操作フラグを立てる =====
    map.on('dragstart zoomstart', () => {
        if (!programMoving) userInteracting = true;
        if (currentLabel) {
            currentLabel.remove();
            currentLabel = null;
        }
    });

    // ===== ドラッグ・ズーム終了時にユーザー操作ならOFF =====
    map.on('dragend zoomend', () => {
        if (userInteracting) {
            setFollowState(false);
            userInteracting = false;
        }
    });

    map.on("moveend", updateCenterLocation);

    // 地図クリックでマーカーラベルを消去（マーカー生成ごとに重複登録しないようここで1回だけ登録）
    map.on("click", () => {
        if (currentLabel) {
            currentLabel.remove();
            currentLabel = null;
        }
    });

    // 保存済みの最終位置がある場合のみ初期住所を取得（初回起動時はstartTracking()の測位完了に任せる）
    if (lastPath && lastPath.length && lastPath[lastPath.length - 1].length) {
        const center = map.getCenter();
        fetchAddress(center.lat, center.lng).then(addr => {
            elCurrentAddr.textContent = addr;
        });
    }
}

// ===== ユーティリティ =====
function toFixedOrDash(v, d = 6) {
    // 1. 基本チェック
    if (!Number.isFinite(v)) return '---';

    // 2. 桁数のクランプ
    const digits = Math.max(0, Math.min(20, d | 0)); // Math.floorの代わりにビット論理和で高速整数化

    // 3. 変換（Number(v)は不要なので省略）
    let s = v.toFixed(digits);

    // 4. マイナスゼロ対策（正規表現を使わない高速な判定）
    // vが負の数かつ、数値として評価した時に0であれば、それは -0.00... である
    if (v < 0 && parseFloat(s) === 0) {
        s = s.slice(1); // 先頭の '-' を削るだけで、replaceより高速
    }

    return s;
}
const now = () => Date.now();
const R_EARTH = 6371000;
const TO_RAD = Math.PI / 180;

// 計算済みの cos値を保持するキャッシュ (Mapを使用し、緯度数値をキーにする)
const cosCache = new Map();

/**
 * 緯度の cos 値をキャッシュ付きで取得する内部関数
 */
function getCosLat(p) {
    const lat = p[0];
    if (cosCache.has(lat)) return cosCache.get(lat);
    const val = Math.cos(lat * TO_RAD);
    // メモリ肥大化を防ぐため、一定サイズでクリア
    if (cosCache.size > 1000) cosCache.clear();
    cosCache.set(lat, val);
    return val;
}

/**
 * 2点間の距離(m)を計算（ハバースイン公式）
 * 最適化：Math.cos の計算回数をキャッシュにより削減
 */
function haversine(p1, p2) {
    if (!p1 || !p2) return 0;

    // ラジアン差分
    const dLat = (p2[0] - p1[0]) * TO_RAD;
    const dLon = (p2[1] - p1[1]) * TO_RAD;

    // sin計算（べき乗演算子 **2 よりも単純な掛け算の方がわずかに高速）
    const sLat = Math.sin(dLat / 2);
    const sLon = Math.sin(dLon / 2);

    // ハバースイン公式（cos値をキャッシュから取得）
    const a = sLat * sLat +
        getCosLat(p1) * getCosLat(p2) *
        (sLon * sLon);

    // asin より精度の安定している atan2 を採用
    return R_EARTH * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
function normalizeDeg(deg) {
    return ((deg % 360) + 360) % 360;
}

function shortestAngleDelta(fromDeg, toDeg) {
    return ((toDeg - fromDeg + 540) % 360) - 180;
}

// 0°⇔359°跨ぎ対応の適応型円周平滑化（微小ブレは抑え、大きな回転には素早く追従）
function smoothAngleDeg(prevDeg, nextDeg, minAlpha = 0.25, maxAlpha = 0.6) {
    const next = normalizeDeg(nextDeg);
    if (!Number.isFinite(prevDeg)) return next;
    const delta = shortestAngleDelta(prevDeg, next);
    const absDelta = Math.abs(delta);
    const alpha = absDelta >= 30 ? maxAlpha : (minAlpha + (maxAlpha - minAlpha) * (absDelta / 30));
    return normalizeDeg(prevDeg + delta * alpha);
}

function getScreenOrientationAngle() {
    if (screen.orientation && typeof screen.orientation.angle === 'number') {
        return screen.orientation.angle;
    }
    if (typeof window.orientation === 'number') {
        return window.orientation;
    }
    return 0;
}

function directionName(deg) {
    if (!Number.isFinite(deg)) return '---';
    const norm = normalizeDeg(deg);
    const dirs = [
        '北', '北北東', '北東', '東北東',
        '東', '東南東', '南東', '南南東',
        '南', '南南西', '南西', '西南西',
        '西', '西北西', '北西', '北北西'
    ];
    const idx = Math.round(norm / 22.5) & 15;
    return `${dirs[idx]} (${Math.round(norm)}°)`;
}
let cachedTotalDist = 0;   // 今までの合計距離を保存
let lastCalcPathLen = 0;   // 前回計算時のセグメント数
let lastCalcSegLen = 0;    // 前回計算時の最後のセグメント内の座標数
// ===== 距離・速度計算 =====
function calcTotalDistance() {
    // 1. 経路データがない場合は0を返す
    if (!pathSegments || pathSegments.length === 0) return 0;

    // 2. ログクリアなどでデータが減った場合、キャッシュをリセットする
    if (pathSegments.length < lastCalcPathLen) {
        cachedTotalDist = 0;
        lastCalcPathLen = 0;
        lastCalcSegLen = 0;
    }

    // 3. 差分計算ループ
    // 最後に計算したセグメントからループを開始（Math.maxでインデックス崩れを防止）
    for (let s = Math.max(0, lastCalcPathLen - 1); s < pathSegments.length; s++) {
        const seg = pathSegments[s];

        // 前回の続きの座標からループを開始（最初の座標i=0は計算に使わないので1から）
        const startIdx = (s === lastCalcPathLen - 1) ? Math.max(1, lastCalcSegLen) : 1;

        for (let i = startIdx; i < seg.length; i++) {
            // 新しく増えた区間だけを足していく
            cachedTotalDist += haversine(seg[i - 1], seg[i]);
        }
    }

    // 4. 次回のために現在の状態（長さ）を記録しておく
    lastCalcPathLen = pathSegments.length;
    lastCalcSegLen = pathSegments[pathSegments.length - 1].length;

    // 5. 保存しておいた合計値を返す（超高速）
    return cachedTotalDist;
}
let movingTimeMs = 0;  // 実際に移動していた累積時間[ms]
let maxSpeedKmh = 0;   // 信頼できる測位での最高速度[km/h]

function formatDurationMs(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${h}時間${m.toString().padStart(2, '0')}分`;
    return `${m}分${s.toString().padStart(2, '0')}秒`;
}

function calcAvgSpeed() {
    const dist = calcTotalDistance();
    if (dist <= 0) return 0;
    // 移動時間ベースで算出（信号待ち・放置時間による極端な低下を防止）
    if (movingTimeMs >= 1000) {
        return (dist / (movingTimeMs / 1000)) * 3.6;
    }
    return 0;
}

function updateStatsUI() {
    const dist = calcTotalDistance(); // メートル
    const avg = calcAvgSpeed();
    let distText;
    if (dist < 1000) {
        distText = dist.toFixed(1) + ' m';
    } else if (dist < 10000) {
        distText = (dist / 1000).toFixed(2) + ' km';
    } else {
        distText = (dist / 1000).toFixed(1) + ' km';
    }
    elTotalDist.textContent = distText;
    elAvgSpeed.textContent = avg.toFixed(1) + ' km/h';
    if (elMaxSpeed) elMaxSpeed.textContent = maxSpeedKmh.toFixed(1) + ' km/h';
    if (elMovingTime) elMovingTime.textContent = formatDurationMs(movingTimeMs);
}

// ===== IndexedDB ストレージ管理 =====
let dbPromise = null;

function openStorageDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
        if (!('indexedDB' in window)) {
            reject(new Error('IndexedDB未対応'));
            return;
        }
        const request = indexedDB.open(IDB_CONFIG.DB_NAME, IDB_CONFIG.DB_VERSION);
        request.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains(IDB_CONFIG.STORE_NAME)) {
                db.createObjectStore(IDB_CONFIG.STORE_NAME);
            }
        };
        request.onsuccess = (e) => {
            const db = e.target.result;
            db.onversionchange = () => {
                db.close();
                dbPromise = null;
            };
            resolve(db);
        };
        request.onerror = (e) => {
            dbPromise = null;
            reject(e.target.error || new Error('IndexedDBオープン失敗'));
        };
        request.onblocked = () => {
            console.warn('IndexedDBが別タブによりブロックされています');
        };
    });
    return dbPromise;
}

async function saveStateToIndexedDB(paths, logs, stats = null) {
    const db = await openStorageDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_CONFIG.STORE_NAME, 'readwrite');
        const store = tx.objectStore(IDB_CONFIG.STORE_NAME);
        store.put(paths, IDB_CONFIG.KEYS.PATH);
        store.put(logs, IDB_CONFIG.KEYS.LOG);
        if (stats) store.put(stats, IDB_CONFIG.KEYS.STATS);
        tx.oncomplete = () => resolve();
        tx.onerror = (e) => reject(e.target.error || new Error('IndexedDB保存失敗'));
        tx.onabort = (e) => reject(e.target.error || new Error('IndexedDB保存中断'));
    });
}

async function loadStateFromIndexedDB() {
    const db = await openStorageDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_CONFIG.STORE_NAME, 'readonly');
        const store = tx.objectStore(IDB_CONFIG.STORE_NAME);
        const pathReq = store.get(IDB_CONFIG.KEYS.PATH);
        const logReq = store.get(IDB_CONFIG.KEYS.LOG);
        const statsReq = store.get(IDB_CONFIG.KEYS.STATS);
        let paths = null;
        let logs = null;
        let stats = null;
        pathReq.onsuccess = () => { paths = pathReq.result; };
        logReq.onsuccess = () => { logs = logReq.result; };
        statsReq.onsuccess = () => { stats = statsReq.result; };
        tx.oncomplete = () => resolve({ paths, logs, stats });
        tx.onerror = (e) => reject(e.target.error || new Error('IndexedDB読込失敗'));
    });
}

async function clearIndexedDB() {
    const db = await openStorageDB();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_CONFIG.STORE_NAME, 'readwrite');
        tx.objectStore(IDB_CONFIG.STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = (e) => reject(e.target.error || new Error('IndexedDB削除失敗'));
    });
}

// ===== 保存・復元 =====
let saveTimer = null;
let isSaving = false;
let hasPendingSave = false;
const SAVE_DEBOUNCE_MS = 5000;

async function flushSaveNow() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (isSaving) {
        hasPendingSave = true;
        return;
    }
    isSaving = true;
    hasPendingSave = false;
    try {
        await saveStateToIndexedDB(pathSegments, logData, { movingTimeMs, maxSpeedKmh });
    } catch (e) {
        console.warn("IndexedDB 保存失敗", e);
    } finally {
        isSaving = false;
        if (hasPendingSave) {
            hasPendingSave = false;
            flushSaveNow();
        }
    }
}

function safeSaveLocal() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        flushSaveNow();
    }, SAVE_DEBOUNCE_MS);
}

// ===== 画面スリープ防止（Wake Lock API） =====
const wakeLockBtn = document.getElementById('wakeLockBtn');
let wakeLockSentinel = null;
let wakeLockDesired = false;

function updateWakeLockBtn() {
    if (!wakeLockBtn) return;
    if (!('wakeLock' in navigator)) {
        wakeLockBtn.textContent = '🔆 点灯:非対応';
        wakeLockBtn.classList.add('btn-pointer-none');
        return;
    }
    wakeLockBtn.textContent = wakeLockDesired ? '🔆 点灯:ON' : '🔆 点灯:OFF';
    wakeLockBtn.classList.toggle('is-active', wakeLockDesired);
}

async function requestWakeLock() {
    if (!('wakeLock' in navigator) || document.hidden) return;
    try {
        wakeLockSentinel = await navigator.wakeLock.request('screen');
        wakeLockSentinel.addEventListener('release', () => {
            wakeLockSentinel = null;
            if (!wakeLockDesired) updateWakeLockBtn();
        });
    } catch (err) {
        console.warn('Wake Lock取得失敗:', err);
        wakeLockDesired = false;
        updateWakeLockBtn();
    }
}

async function releaseWakeLock() {
    if (wakeLockSentinel) {
        try { await wakeLockSentinel.release(); } catch { }
        wakeLockSentinel = null;
    }
}

wakeLockBtn?.addEventListener('click', async () => {
    wakeLockDesired = !wakeLockDesired;
    updateWakeLockBtn();
    if (wakeLockDesired) {
        await requestWakeLock();
    } else {
        await releaseWakeLock();
    }
});
updateWakeLockBtn();

// バックグラウンド移行・ページ離脱時に即時保存／復帰時にWake Lock自動再取得
document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
        if (saveTimer || hasPendingSave) flushSaveNow();
    } else {
        if (!log.classList.contains('collapsed') && logRenderDirty) {
            renderLogList();
        }
        if (wakeLockDesired && !wakeLockSentinel) {
            requestWakeLock();
        }
    }
});

window.addEventListener("pagehide", () => {
    if (saveTimer || hasPendingSave || pathSegments.length || logData.length) {
        flushSaveNow();
    }
});

// ===== 復元関数（IndexedDB優先＋旧localStorage自動移行） =====
async function restoreLocal() {
    try {
        let loadedPaths = null;
        let loadedLogs = null;

        // 1. IndexedDBから読み込み
        try {
            const state = await loadStateFromIndexedDB();
            if (Array.isArray(state.paths)) loadedPaths = state.paths;
            if (Array.isArray(state.logs)) loadedLogs = state.logs;
            if (state.stats) {
                if (Number.isFinite(state.stats.movingTimeMs)) movingTimeMs = state.stats.movingTimeMs;
                if (Number.isFinite(state.stats.maxSpeedKmh)) maxSpeedKmh = state.stats.maxSpeedKmh;
            }
        } catch (e) {
            console.warn("IndexedDB読込エラー", e);
        }

        // 2. IndexedDBにデータがない場合、旧localStorageから自動移行
        if ((!loadedPaths || loadedPaths.length === 0) && (!loadedLogs || loadedLogs.length === 0)) {
            const rawP = localStorage.getItem(LS_KEYS.PATH);
            const rawL = localStorage.getItem(LS_KEYS.LOG);
            if (rawP && rawP !== "[]" && rawP !== "{}" && rawP.length >= 5) {
                const parsedP = JSON.parse(rawP);
                const parsedL = rawL ? JSON.parse(rawL) : [];
                if (Array.isArray(parsedP)) loadedPaths = parsedP;
                if (Array.isArray(parsedL)) loadedLogs = parsedL;
                // IndexedDBへ移行保存し、成功後に旧キーを削除
                try {
                    await saveStateToIndexedDB(loadedPaths || [], loadedLogs || []);
                    localStorage.removeItem(LS_KEYS.PATH);
                    localStorage.removeItem(LS_KEYS.LOG);
                    console.log("旧localStorageからIndexedDBへ移行完了");
                } catch (migrateErr) {
                    console.warn("IndexedDB移行保存失敗", migrateErr);
                }
            }
        }

        pathSegments = Array.isArray(loadedPaths) ? loadedPaths : [];
        logData = Array.isArray(loadedLogs) ? loadedLogs : [];

        if (logData.length > 0) {
            if (log.classList.contains('collapsed')) {
                logRenderDirty = true;
            } else {
                renderLogList();
            }
        }
    } catch (e) {
        console.warn("復元エラー", e);
    }
}

// ===== 経路ポリライン描画（セグメント別管理・過去セグメント保持・Canvas最適化） =====
const POLYLINE_STYLE = {
    color: '#9ACD32',
    weight: 8,
    opacity: 0.8,
    smoothFactor: 1.5
};

function redrawPolylines() {
    // --- 空データ（全削除時）対応 ---
    if (!pathSegments || pathSegments.length === 0) {
        for (const line of polylines) {
            if (line) {
                try { map.removeLayer(line); } catch (e) { console.warn(e); }
            }
        }
        polylines = [];
        return;
    }

    // --- セグメント数が減っていたら余分なポリラインを削除 ---
    while (polylines.length > pathSegments.length) {
        const extra = polylines.pop();
        if (extra) {
            try { map.removeLayer(extra); } catch (e) { console.warn(e); }
        }
    }

    // --- 各セグメントを個別のポリラインとして差分更新 ---
    for (let i = 0; i < pathSegments.length; i++) {
        const seg = pathSegments[i];
        if (!Array.isArray(seg) || seg.length === 0) continue;

        let line = polylines[i];
        if (!line) {
            line = L.polyline(seg, POLYLINE_STYLE).addTo(map);
            line._renderedLen = seg.length;
            polylines[i] = line;
        } else if (seg.length > line._renderedLen) {
            // 新しく追加された末尾ポイントだけを追記（過去セグメントは一切再描画しない）
            for (let j = line._renderedLen; j < seg.length; j++) {
                line.addLatLng(seg[j]);
            }
            line._renderedLen = seg.length;
        } else if (seg.length < line._renderedLen) {
            // 配列が縮小された場合のフォールバック
            line.setLatLngs(seg);
            line._renderedLen = seg.length;
        }
    }
}

// ===== UI状態同期ヘルパー =====
function setFollowState(nextFollow) {
    follow = Boolean(nextFollow);
    if (centerToggle) {
        centerToggle.textContent = `自動追尾: ${follow ? 'ON' : 'OFF'}`;
        centerToggle.classList.toggle('is-active', follow);
    }
}

function setNavModeState(nextNavMode) {
    navMode = Boolean(nextNavMode);
    if (navModeBtn) {
        navModeBtn.textContent = navMode
            ? "地図クリックで目的地を選択中…"
            : "ナビ開始(車のみ)";
        navModeBtn.classList.toggle('nav-waiting', navMode);
    }
}

function updateAccuracyCircle(lat, lng, accuracy, color) {
    if (!map || lat == null || lng == null || !Number.isFinite(accuracy) || accuracy <= 0) {
        if (accuracyCircle && map) {
            map.removeLayer(accuracyCircle);
            accuracyCircle = null;
        }
        return;
    }
    const radius = Math.min(Math.max(accuracy, 2), 500);
    if (!accuracyCircle) {
        accuracyCircle = L.circle([lat, lng], {
            radius,
            color,
            weight: 1,
            opacity: 0.45,
            fillColor: color,
            fillOpacity: 0.12,
            interactive: false
        }).addTo(map);
    } else {
        accuracyCircle.setLatLng([lat, lng]);
        accuracyCircle.setRadius(radius);
        if (accuracyCircle._lastColor !== color) {
            accuracyCircle.setStyle({ color, fillColor: color });
        }
    }
    accuracyCircle._lastColor = color;
}

// ===== マーカー更新（進行方向矢印＆パルス＋精度円＋バックグラウンド省電力版）=====
function updateMarker(lat, lng, heading, accColor, speed, animate = true, accuracy = null) {
    if (lat == null || lng == null) {
        if (marker) {
            if (marker._animId) {
                cancelAnimationFrame(marker._animId);
                marker._animId = null;
            }
            map.removeLayer(marker);
            marker = null;
        }
        updateAccuracyCircle(null, null, 0, accColor);
        return;
    }

    if (Number.isFinite(accuracy) && accuracy > 0) {
        updateAccuracyCircle(lat, lng, accuracy, accColor);
    }

    const speedKmh = (Number.isFinite(speed) ? speed : 0) * 3.6;
    const size = speedKmh > 200 ? 20 : 18;
    const validHeading = Number.isFinite(heading) ? heading : null;

    if (!marker) {
        const hasHeading = validHeading !== null;
        const initHeading = hasHeading ? validHeading : 0;
        const icon = L.divIcon({
            className: 'custom-marker user-marker',
            html: `<span class="user-pulse"></span><div class="user-dot${hasHeading ? ' has-heading' : ''}" style="background:${accColor};transform:rotate(${initHeading}deg)"></div>`,
            iconSize: [size, size],
            iconAnchor: [size / 2, size / 2]
        });
        marker = L.marker([lat, lng], { icon }).addTo(map);
        marker._div = marker.getElement()?.querySelector('.user-dot') || null;
        marker._currentHeading = hasHeading ? initHeading : null;
        marker._lastColor = accColor;
        marker._animId = null;
        marker.on("click", e => {
            showMarkerLabelLeaflet(e, "現在地");
        });
        return;
    }

    const div = marker._div || (marker._div = marker.getElement()?.querySelector('.user-dot') || null);
    if (div && marker._lastColor !== accColor) {
        div.style.background = accColor;
        marker._lastColor = accColor;
    }

    const hasHeading = validHeading !== null || Number.isFinite(marker._currentHeading);
    if (div) div.classList.toggle('has-heading', hasHeading);

    const fromHead = Number.isFinite(marker._currentHeading) ? marker._currentHeading : (validHeading ?? 0);
    const toHead = validHeading ?? fromHead;
    const deltaHead = hasHeading ? (((toHead - fromHead + 540) % 360) - 180) : 0;

    // タブ非表示中またはアニメ無効時は rAF を回さず即時更新（省電力）
    if (document.hidden || !animate) {
        if (marker._animId) {
            cancelAnimationFrame(marker._animId);
            marker._animId = null;
        }
        marker.setLatLng([lat, lng]);
        if (hasHeading) {
            marker._currentHeading = toHead;
            if (div) div.style.transform = `rotate(${toHead}deg)`;
        }
        return;
    }

    // アニメ途中でも現在の実座標から滑らかに引き継ぐ
    const from = marker.getLatLng();
    const fromLat = from.lat;
    const fromLng = from.lng;
    const dLat = lat - fromLat;
    const dLng = lng - fromLng;
    const dist = Math.hypot(dLat, dLng) * 111000;

    if (dist < 0.5 && Math.abs(deltaHead) < 1) return;

    if (marker._animId) {
        cancelAnimationFrame(marker._animId);
        marker._animId = null;
    }

    const start = performance.now();
    const duration = 400;

    function step(ts) {
        if (!marker) return;
        const t = Math.min(1, (ts - start) / duration);
        const e = t * (2 - t);
        marker.setLatLng([fromLat + dLat * e, fromLng + dLng * e]);
        if (hasHeading) {
            const curHead = fromHead + deltaHead * e;
            marker._currentHeading = curHead;
            if (div) div.style.transform = `rotate(${curHead}deg)`;
        }

        if (t < 1) {
            marker._animId = requestAnimationFrame(step);
        } else {
            marker._animId = null;
            if (hasHeading) marker._currentHeading = toHead;
        }
    }

    marker._animId = requestAnimationFrame(step);
}

function showMarkerLabelLeaflet(e, text) {
    // 古いラベルを消す
    if (currentLabel) {
        currentLabel.remove();
        currentLabel = null;
    }
    // マップ座標
    const point = map.mouseEventToContainerPoint(e.originalEvent);
    const mapEl = map.getContainer();
    const rect = mapEl.getBoundingClientRect();
    // transform の安全取得（null / none 対策）
    const transform = window.getComputedStyle(mapEl).transform;
    let scale = 1;
    const match = (transform && transform !== 'none')
        ? transform.match(/matrix\(([^,]+),/)
        : null;
    if (match) {
        const parsed = parseFloat(match[1]);
        if (!isNaN(parsed)) scale = parsed;
    }
    // scale 補正後の座標
    const x = rect.left + point.x * scale;
    const y = rect.top + point.y * scale;
    const label = document.createElement('div');
    label.textContent = text;
    label.style.position = 'absolute';
    label.style.left = `${x + 20}px`;
    label.style.top = `${y - 20}px`;
    label.style.background = 'rgba(0,0,0,0.7)';
    label.style.color = 'white';
    label.style.padding = '2px 5px';
    label.style.borderRadius = '4px';
    label.style.fontSize = '15px';
    label.style.pointerEvents = 'none';
    label.style.zIndex = 1000;
    document.body.appendChild(label);
    currentLabel = label;
}

// ===== ファイル上部（定数・キャッシュ定義エリア） =====
const ADDR_CACHE = new Map();
let lastAddressPoint = null;
let currentAddressController = null;

const JP_PREFS = [
    '北海道', '青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県',
    '茨城県', '栃木県', '群馬県', '埼玉県', '千葉県', '東京都', '神奈川県',
    '新潟県', '富山県', '石川県', '福井県', '山梨県', '長野県', '岐阜県', '静岡県', '愛知県',
    '三重県', '滋賀県', '京都府', '大阪府', '兵庫県', '奈良県', '和歌山県',
    '鳥取県', '島根県', '岡山県', '広島県', '山口県',
    '徳島県', '香川県', '愛媛県', '高知県',
    '福岡県', '佐賀県', '長崎県', '熊本県', '大分県', '宮崎県', '鹿児島県', '沖縄県'
];

// 正規表現を事前にコンパイル
const PREF_REGEX = new RegExp(JP_PREFS.join('|'));
const HOUSE_NUM_REGEX = /^\d{1,4}(-\d{1,4})*$/;
const ZIP_CODE_REGEX = /\d{3}-\d{4}/;
const BUILDING_REGEX = /ビル|マンション|ハイツ|アパート/;

/**
 * 住所取得 fetchAddress（究極安定版）
 * 安定性・堅牢性・パフォーマンス・バッテリーを同時最適化
 */
async function fetchAddress(lat, lng, options = {}) {
    const { isDest = false } = options;

    // 1. キャッシュ・近接チェック（オフライン・レート制限より先に確認）
    const cacheKey = `${lat.toFixed(4)},${lng.toFixed(4)}`;
    if (ADDR_CACHE.has(cacheKey)) {
        const cached = ADDR_CACHE.get(cacheKey);
        if (!isDest && follow && cached.city && elCenterLocation) {
            elCenterLocation.textContent = cached.city;
            lastCenterFetch = Date.now();
        }
        return cached.address;
    }

    if (!isDest && lastAddressPoint && typeof haversine === 'function') {
        const dist = haversine([lat, lng], lastAddressPoint);
        if (dist < 15 && lastAddressPoint.address) {
            return lastAddressPoint.address;
        }
    }

    // 2. オフラインチェック
    if (!navigator.onLine) return isDest ? 'オフライン' : (lastAddressPoint?.address || 'オフライン');

    // 3. 取得間隔制御（1.5秒間隔を死守。目的地取得時は残り時間だけ待機）
    const elapsed = Date.now() - lastFetchTime;
    if (elapsed < 1500) {
        if (!isDest) return lastAddressPoint?.address || elCurrentAddr.textContent || '取得間隔制御中';
        await new Promise(r => setTimeout(r, 1500 - elapsed));
    }

    // 4. 二重リクエスト防止
    if (currentAddressController) {
        return isDest ? 'リクエスト処理中' : (lastAddressPoint?.address || elCurrentAddr.textContent || 'リクエスト処理中');
    }

    lastFetchTime = Date.now();
    currentAddressController = new AbortController();
    const { signal } = currentAddressController;

    const MAX_RETRIES = 1;
    let retries = 0;

    try {
        while (retries <= MAX_RETRIES) {
            try {
                const res = await fetch(
                    `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json&accept-language=ja`,
                    { signal }
                );

                if (res.status === 429 || res.status === 403) {
                    console.warn("APIレート制限または拒否されています。");
                    return isDest ? 'API制限中' : (lastAddressPoint?.address || 'API制限中');
                }
                if (!res.ok) throw new Error(`HTTP ${res.status}`);

                const data = await res.json();
                const a = data.address || {};
                const displayName = data.display_name || '';

                // 都道府県判定
                let prefecture = displayName.match(PREF_REGEX)?.[0] || '';
                if (!prefecture) {
                    const found = JP_PREFS.find(p => displayName.includes(p.replace(/(都|道|府|県)$/, '')));
                    if (found) prefecture = found;
                }

                // 番地・建物名の抽出
                if (!a.house_number || !a.building) {
                    const parts = displayName.split(',').map(s => s.trim());
                    a.house_number ||= parts.find(p => HOUSE_NUM_REGEX.test(p) && !ZIP_CODE_REGEX.test(p));
                    a.building ||= parts.find(p => BUILDING_REGEX.test(p));
                }

                const city = a.city || a.town || a.village || a.county || '';
                const result = [
                    a.postcode, prefecture, city,
                    a.suburb || a.neighbourhood, a.road, a.house_number, a.building
                ].filter(Boolean).join(', ');

                const finalAddress = result || displayName || '住所情報なし';

                // キャッシュ保存（200件上限）
                ADDR_CACHE.set(cacheKey, { address: finalAddress, city });
                if (ADDR_CACHE.size > 200) {
                    ADDR_CACHE.delete(ADDR_CACHE.keys().next().value);
                }

                if (!isDest) {
                    lastAddressPoint = [lat, lng];
                    lastAddressPoint.address = finalAddress;
                    // 追尾中はマップ中心表示も同時更新して二重通信を防止
                    if (follow && city && elCenterLocation) {
                        elCenterLocation.textContent = city;
                        lastCenterFetch = Date.now();
                    }
                }

                return finalAddress;

            } catch (err) {
                if (err.name === 'AbortError') return isDest ? '住所取得中止' : (lastAddressPoint?.address || '住所取得中止');

                if (++retries <= MAX_RETRIES) {
                    await new Promise(r => setTimeout(r, 1000 * retries));
                } else {
                    console.error('住所取得最終エラー:', err.message);
                    return isDest ? '住所取得エラー' : (lastAddressPoint?.address || '住所取得エラー');
                }
            }
        }
    } finally {
        // 全リトライ完了後にのみロックを解除
        currentAddressController = null;
    }
}

// ===== ログ表示（軽量バッチ版・XSS対策＆二重登録修正） =====
let pendingLogs = [];
const MAX_LOG = 200;
const LOG_UPDATE_INTERVAL = 1500; // 更新間隔(ms)
let lastLogFlush = 0;

function createLogEntryElement(e) {
    const acc = Number.isFinite(e.accuracy) ? e.accuracy : 0;
    const accClass = acc < 5 ? 'acc-green' :
        acc < 15 ? 'acc-yellowgreen' :
            acc < 30 ? 'acc-orange' : 'acc-red';

    const div = document.createElement('div');
    div.className = 'log-entry';

    const timeEl = document.createElement('div');
    timeEl.className = 'time';
    timeEl.textContent = `🕒 ${new Date(e.time).toLocaleString()}`;

    const coordsEl = document.createElement('div');
    coordsEl.className = 'coords';
    const latStr = Number.isFinite(e.lat) ? e.lat.toFixed(6) : '---';
    const lngStr = Number.isFinite(e.lng) ? e.lng.toFixed(6) : '---';
    coordsEl.textContent = `(${latStr}, ${lngStr})`;

    const addrEl = document.createElement('div');
    addrEl.className = 'address';
    addrEl.textContent = `📍 ${e.address || '---'}`;

    const infoEl = document.createElement('div');
    infoEl.className = 'info';

    const accEl = document.createElement('div');
    accEl.className = `accuracy ${accClass}`;
    accEl.textContent = `精度:${acc.toFixed(1)}m`;

    const speedEl = document.createElement('div');
    speedEl.textContent = `速度:${e.speedText || '---'}`;

    const headingEl = document.createElement('div');
    headingEl.textContent = `方角:${e.headingText || '---'}`;

    infoEl.append(accEl, speedEl, headingEl);
    div.append(timeEl, coordsEl, addrEl, infoEl);
    return div;
}

function renderLogList() {
    const fragment = document.createDocumentFragment();
    const list = logData.slice(0, MAX_LOG);
    for (let i = 0; i < list.length; i++) {
        fragment.appendChild(createLogEntryElement(list[i]));
    }
    log.replaceChildren(fragment);
    pendingLogs.length = 0;
    logRenderDirty = false;
}

function flushLogs() {
    if (pendingLogs.length === 0) return;

    // タブ非表示または折りたたみ中はDOM更新をスキップ（logDataへはaddLogEntryで追加済み）
    if (document.hidden || log.classList.contains('collapsed')) {
        pendingLogs.length = 0;
        logRenderDirty = true;
        safeSaveLocal();
        updateStatsUI();
        return;
    }

    const nowTs = performance.now();
    if (nowTs - lastLogFlush < LOG_UPDATE_INTERVAL) return;
    lastLogFlush = nowTs;

    if (logRenderDirty) {
        renderLogList();
    } else {
        const fragment = document.createDocumentFragment();
        // 新しいログが一番上に来るよう逆順で追加
        for (let i = pendingLogs.length - 1; i >= 0; i--) {
            fragment.appendChild(createLogEntryElement(pendingLogs[i]));
        }
        log.prepend(fragment);
        pendingLogs.length = 0;

        // 表示上限を超えた古いログDOMを削除
        const excess = log.childElementCount - MAX_LOG;
        for (let i = 0; i < excess; i++) {
            if (log.lastChild) log.lastChild.remove();
        }
    }

    safeSaveLocal();
    updateStatsUI();
}
// 定期更新（軽量タイマー）
setInterval(flushLogs, LOG_UPDATE_INTERVAL);

function addLogEntry(e, restoreMode = false) {
    if (!restoreMode) logData.unshift(e);
    pendingLogs.push(e);
}

// ===== ダウンロード =====
function download(filename, text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    setTimeout(() => {
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
    }, 100);
}

document.getElementById('exportJsonBtn').addEventListener('click', () => download('location_log.json', JSON.stringify({
    pathSegments,
    logData,
    stats: {
        totalDistanceM: calcTotalDistance(),
        movingTimeMs,
        avgSpeedKmh: calcAvgSpeed(),
        maxSpeedKmh
    },
    savedAt: new Date().toISOString()
}, null, 2)));

// ==========================================================
// 位置情報関連 変数定義
// ==========================================================
let lastAddressTime = 0;
const MIN_ACCURACY = 40;              // 通常時の精度上限[m]
const MAX_REALISTIC_SPEED = 140;      // 現実的な最大速度[m/s] (約504 km/h)
const MAX_REALISTIC_ACCEL = 15;       // 現実的な最大加速度[m/s²] (スパイク除去用)
const WARP_DIST_THRESHOLD = 80;       // ワープ判定距離[m]
const GPS_HEADING_ON_SPEED = 1.8;     // GPS方位へ切り替える速度[m/s] (約6.5 km/h)
const GPS_HEADING_OFF_SPEED = 1.0;    // コンパスへ戻す速度[m/s] (約3.6 km/h)
const STATIC_SPEED_THRESHOLD = 0.5;   // 静止判定速度[m/s]
const ZERO_CLAMP_SPEED = 0.35;        // 0 km/h へ丸める極低速閾値[m/s] (約1.3 km/h)
const MOVE_CONFIRM_SPEED = 0.8;       // ハードウェア速度での移動開始認定[m/s] (約2.9 km/h)
const SMOOTHING_COUNT = 3;            // 座標平滑化点数

let firstPositionReceived = false;    // 初回フラグ
let smoothBuffer = [];                // 座標平滑化バッファ [{ lat, lng, acc }]
let retryAccuracyThreshold = MIN_ACCURACY;
let lastGoodUpdate = null;
let lastGoodUpdateTime = 0;
let lastAcc; // 最後の精度値

// 屋内ドリフト抑制（静止ロック状態）
let isMoving = false;
let pendingMovePoint = null;
let lastConfirmedMoveTime = 0;

// 高精度速度・方位推定（スライディングウィンドウ＋円周平滑化＋ヒステリシス）
let speedWindow = [];                 // [{ lat, lng, time, acc }]
let smoothedSpeedMs = null;
let smoothedGpsHeading = null;
let headingSource = 'compass';        // 'gps' | 'compass'

function pushSpeedWindow(lat, lng, time, acc) {
    speedWindow.push({ lat, lng, time, acc });
    // 直近6秒間（最大10点）のみ保持
    while (speedWindow.length > 10 || (speedWindow.length > 2 && time - speedWindow[0].time > 6000)) {
        speedWindow.shift();
    }
}

// 1.5〜5.0秒前の点との正確な時間差から速度と進行方位を算出
function calcWindowVelocity(lat, lng, time, acc) {
    if (speedWindow.length < 2) return { speed: 0, heading: null, valid: false };

    let ref = null;
    for (let i = speedWindow.length - 2; i >= 0; i--) {
        const dtMs = time - speedWindow[i].time;
        if (dtMs >= 1500 && dtMs <= 5500) {
            ref = speedWindow[i];
            break;
        }
    }
    if (!ref) {
        const oldest = speedWindow[0];
        const dtMs = time - oldest.time;
        if (dtMs >= 800 && dtMs <= 6000) ref = oldest;
    }
    if (!ref) return { speed: 0, heading: null, valid: false };

    const dt = (time - ref.time) / 1000;
    const dist = haversine([ref.lat, ref.lng], [lat, lng]);
    // 2点合計の測位誤差を下回る微小移動は静止ノイズとして 0 に丸める
    const noiseFloor = Math.max(2.5, (ref.acc + acc) * 0.35);
    if (dist <= noiseFloor) return { speed: 0, heading: null, valid: true };

    const rawSpeed = dist / dt;
    if (rawSpeed > MAX_REALISTIC_SPEED) return { speed: 0, heading: null, valid: false };

    const dLat = lat - ref.lat;
    const dLng = (lng - ref.lng) * Math.cos(lat * TO_RAD);
    const heading = (Math.atan2(dLng, dLat) * 180 / Math.PI + 360) % 360;
    return { speed: rawSpeed, heading, valid: true };
}

function filterSpeedMs(rawSpeed, dtSec, isHardware, acc) {
    if (!Number.isFinite(rawSpeed) || rawSpeed < 0) return smoothedSpeedMs ?? 0;

    // 極低速は即座に 0 m/s へ（停止時のレスポンス向上）
    if (rawSpeed < ZERO_CLAMP_SPEED) {
        smoothedSpeedMs = 0;
        return 0;
    }

    // 現実外のスパイク除去
    let candidate = Math.min(rawSpeed, MAX_REALISTIC_SPEED);
    if (smoothedSpeedMs !== null && dtSec > 0) {
        const accel = Math.abs(candidate - smoothedSpeedMs) / Math.max(dtSec, 0.5);
        if (accel > MAX_REALISTIC_ACCEL && acc > 20) {
            candidate = smoothedSpeedMs;
        }
    }

    // 指数移動平均（ドップラー速度は追従性重視、位置差分はノイズ抑制重視）
    const alpha = isHardware ? 0.5 : 0.35;
    smoothedSpeedMs = smoothedSpeedMs === null
        ? candidate
        : smoothedSpeedMs * (1 - alpha) + candidate * alpha;

    return smoothedSpeedMs;
}

// ==========================================================
// 位置更新メイン関数
// ==========================================================
async function handlePosition(pos) {
    // ---------- 無効データ防御 ----------
    if (!pos || !pos.coords || !Number.isFinite(pos.coords.latitude) || !Number.isFinite(pos.coords.longitude)) {
        updateMarker(null, null, 0, 'black', 0);
        return;
    }

    // ---------- 基本値取得 ----------
    const c = pos.coords;
    const lat = c.latitude;
    const lng = c.longitude;
    const acc = Number.isFinite(c.accuracy) ? c.accuracy : 0;
    const alt = Number.isFinite(c.altitude) ? c.altitude : null;
    const posTime = pos.timestamp || Date.now();
    const nowTime = Date.now();

    const isFirst = !firstPositionReceived;

    // ==========================================================
    // 1. 外れ値除外（徒歩〜新幹線まで対応）
    // ==========================================================
    if (lastGoodUpdate) {
        const dt = Math.max((posTime - lastGoodUpdateTime) / 1000, 0.1);
        const dist = haversine(lastGoodUpdate, [lat, lng]);
        const impliedSpeed = dist / dt;

        if (impliedSpeed > MAX_REALISTIC_SPEED && acc > 50) {
            return;
        }
    }

    // ==========================================================
    // 2. 精度チェック（前回の正常更新時刻と正しく比較）
    // ==========================================================
    const accChanged = (typeof lastAcc !== 'undefined' && Math.abs(acc - lastAcc) >= 0.5);
    if (!isFirst) {
        const recentlyUpdated = (nowTime - lastGoodUpdateTime) <= 5000;
        if (acc > retryAccuracyThreshold && recentlyUpdated && !accChanged) {
            return;
        }
    }

    // 外れ値・精度チェック通過後に基準点と連続エラー回数を更新
    firstPositionReceived = true;
    lastGoodUpdate = [lat, lng];
    lastGoodUpdateTime = posTime;
    lastAcc = acc;
    retryCount = 0;

    // ---------- 基準点・色 ----------
    let smoothed = [lat, lng];
    const lastSegment = pathSegments[pathSegments.length - 1];
    const prev = lastSegment && lastSegment.length ? lastSegment[lastSegment.length - 1] : null;
    if (!prev) {
        isMoving = false;
        pendingMovePoint = null;
        lastConfirmedMoveTime = 0;
    }

    const accColor =
        acc < 5 ? 'green'
            : acc < 15 ? 'yellowgreen'
                : acc < 30 ? 'orange'
                    : 'red';

    const dtFromLastSec = lastPosTime > 0 ? Math.max((posTime - lastPosTime) / 1000, 0.1) : 1;

    // ==========================================================
    // 3. 速度・方角の一次取得（ドップラー優先＋スライディングウィンドウ）
    // ==========================================================
    const hasHardwareSpeed = Number.isFinite(c.speed) && c.speed >= 0;
    const rawHwSpeed = hasHardwareSpeed ? c.speed : null;
    let gpsHeading = (Number.isFinite(c.heading) && c.heading >= 0 && c.heading <= 360) ? c.heading : null;

    // ==========================================================
    // 4. 精度重み付け平滑化＋静止ロック（屋内三角ドリフト抑制）
    // ==========================================================
    let movedConfirmed = false;
    let displayPos = prev || [lat, lng];
    let isWarp = false;
    const rawDistFromPrev = prev ? haversine(prev, [lat, lng]) : Infinity;

    if (isFirst || acc <= MIN_ACCURACY || rawDistFromPrev > 5) {
        const prevMarkerPos = marker
            ? [marker.getLatLng().lat, marker.getLatLng().lng]
            : (prev || [lat, lng]);
        const jumpDist = haversine(prevMarkerPos, [lat, lng]);
        const timeSinceLast = lastPosTime > 0 ? (posTime - lastPosTime) / 1000 : 0;
        isWarp = jumpDist > WARP_DIST_THRESHOLD;
        const wasPaused = timeSinceLast > 15;

        if (isWarp || wasPaused) {
            smoothed = [lat, lng];
            smoothBuffer = [{ lat, lng, acc }];
            speedWindow = [];
            smoothedSpeedMs = null;
            smoothedGpsHeading = null;
        } else {
            // 精度の逆二乗（1 / acc^2）による重み付け移動平均
            smoothBuffer.push({ lat, lng, acc });
            if (smoothBuffer.length > SMOOTHING_COUNT) smoothBuffer.shift();

            let sumLat = 0, sumLng = 0, sumW = 0;
            for (let i = 0; i < smoothBuffer.length; i++) {
                const p = smoothBuffer[i];
                const safeAcc = Math.max(p.acc, 1);
                const w = 1 / (safeAcc * safeAcc);
                sumLat += p.lat * w;
                sumLng += p.lng * w;
                sumW += w;
            }
            smoothed = sumW > 0 ? [sumLat / sumW, sumLng / sumW] : [lat, lng];

            // マーカーの1ステップ移動上限
            if (marker && isMoving) {
                const prevMarker = [marker.getLatLng().lat, marker.getLatLng().lng];
                const d = haversine(prevMarker, smoothed);
                const refSpeed = hasHardwareSpeed ? rawHwSpeed : currentSpeed;
                const maxStepBase = Math.min(Math.max(5, acc / 2), 50);
                const maxStepSpeedFactor = Math.min(1 + refSpeed / 5, 10);
                const maxStep = Math.min(maxStepBase * maxStepSpeedFactor, 500);
                if (d > maxStep) {
                    const ratio = maxStep / d;
                    smoothed = [
                        prevMarker[0] + (smoothed[0] - prevMarker[0]) * ratio,
                        prevMarker[1] + (smoothed[1] - prevMarker[1]) * ratio
                    ];
                }
            }
        }

        // 平滑化済み座標を速度ウィンドウへ記録
        pushSpeedWindow(smoothed[0], smoothed[1], posTime, acc);

        // ---- 静止ロック＆移動開始判定 ----
        const smoothDist = prev ? haversine(prev, smoothed) : Infinity;
        const moveThreshold = Math.max(2, acc * 0.5);
        const exitRadius = Math.max(8, acc * 1.5);
        let pointsToPush = [];

        if (isFirst || !prev) {
            pointsToPush.push(smoothed);
            movedConfirmed = true;
            isMoving = hasHardwareSpeed && rawHwSpeed >= MOVE_CONFIRM_SPEED;
            pendingMovePoint = null;
            if (isMoving) lastConfirmedMoveTime = posTime;
        } else if (isWarp) {
            pointsToPush.push(smoothed);
            movedConfirmed = true;
            isMoving = hasHardwareSpeed && rawHwSpeed >= MOVE_CONFIRM_SPEED;
            pendingMovePoint = null;
            if (isMoving) lastConfirmedMoveTime = posTime;
        } else if (isMoving) {
            const isStillByHardware = hasHardwareSpeed && rawHwSpeed < STATIC_SPEED_THRESHOLD;
            if (!isStillByHardware && smoothDist > moveThreshold) {
                pointsToPush.push(smoothed);
                movedConfirmed = true;
                lastConfirmedMoveTime = posTime;
            } else if (posTime - lastConfirmedMoveTime > 5000) {
                isMoving = false;
                pendingMovePoint = null;
            }
        } else {
            const hardwareMoving = hasHardwareSpeed && rawHwSpeed >= MOVE_CONFIRM_SPEED && smoothDist > moveThreshold;
            const unmistakableMove = smoothDist > Math.max(25, acc * 3);

            if (hardwareMoving || unmistakableMove) {
                isMoving = true;
                pendingMovePoint = null;
                lastConfirmedMoveTime = posTime;
                pointsToPush.push(smoothed);
                movedConfirmed = true;
            } else if (smoothDist > exitRadius) {
                if (pendingMovePoint) {
                    const pendingDist = haversine(prev, pendingMovePoint);
                    const latScale = Math.cos(prev[0] * TO_RAD);
                    const v1y = pendingMovePoint[0] - prev[0];
                    const v1x = (pendingMovePoint[1] - prev[1]) * latScale;
                    const v2y = smoothed[0] - prev[0];
                    const v2x = (smoothed[1] - prev[1]) * latScale;
                    const mag1 = Math.hypot(v1x, v1y);
                    const mag2 = Math.hypot(v2x, v2y);
                    const cosTheta = (mag1 > 0 && mag2 > 0) ? (v1x * v2x + v1y * v2y) / (mag1 * mag2) : 0;

                    if (smoothDist >= pendingDist + 2 && cosTheta > 0.3) {
                        isMoving = true;
                        lastConfirmedMoveTime = posTime;
                        pointsToPush.push(pendingMovePoint, smoothed);
                        pendingMovePoint = null;
                        movedConfirmed = true;
                    } else {
                        pendingMovePoint = smoothed;
                    }
                } else {
                    pendingMovePoint = smoothed;
                }
            } else {
                pendingMovePoint = null;
            }
        }

        // ---- 経路へ追記 ----
        if (pointsToPush.length > 0) {
            let seg = pathSegments[pathSegments.length - 1];
            if (!seg || seg.length === 0 || (prev && smoothDist > WARP_DIST_THRESHOLD)) {
                seg = [];
                pathSegments.push(seg);
            }
            for (const pt of pointsToPush) {
                seg.push(pt);
            }
            displayPos = pointsToPush[pointsToPush.length - 1];
            redrawPolylines();
        } else if (!isMoving) {
            displayPos = prev || smoothed;
        }
    }

    // ==========================================================
    // 5. 高精度速度確定・移動時間・最高速度の更新
    // ==========================================================
    let finalSpeedMs = 0;
    if (hasHardwareSpeed) {
        // 静止ロック中かつ極低速なら 0 固定、それ以外はドップラー速度をEMA平滑化
        const effectiveRaw = (!isMoving && rawHwSpeed < STATIC_SPEED_THRESHOLD) ? 0 : rawHwSpeed;
        finalSpeedMs = filterSpeedMs(effectiveRaw, dtFromLastSec, true, acc);
    } else if (isMoving && !isWarp) {
        // 端末速度がない場合はスライディングウィンドウ（1.5〜5.5秒差）から高精度算出
        const winVel = calcWindowVelocity(displayPos[0], displayPos[1], posTime, acc);
        if (winVel.valid) {
            finalSpeedMs = filterSpeedMs(winVel.speed, dtFromLastSec, false, acc);
            if (gpsHeading === null && winVel.heading !== null) {
                gpsHeading = winVel.heading;
            }
        } else {
            finalSpeedMs = smoothedSpeedMs ?? 0;
        }
    } else {
        smoothedSpeedMs = 0;
        finalSpeedMs = 0;
    }

    currentSpeed = finalSpeedMs;
    const speedKmh = currentSpeed * 3.6;

    // 移動時間の累積（連続した移動区間のみカウントし、放置時間や休憩を自動除外）
    if (isMoving && !isWarp && lastPosTime > 0) {
        const dtMs = posTime - lastPosTime;
        if (dtMs > 0 && dtMs <= 15000) {
            movingTimeMs += dtMs;
        }
    }

    // 最高速度の更新（精度25m以内の信頼できる走行時のみ記録）
    if (isMoving && !isWarp && acc <= 25 && speedKmh > maxSpeedKmh && speedKmh <= 500) {
        maxSpeedKmh = speedKmh;
    }

    // 移動確定時は更新間隔が6秒以上空いていても前回点から進行方位を算出（PC/Wi-Fi測位対策）
    if (gpsHeading === null && movedConfirmed && !isFirst && !isWarp && prev) {
        const movedDist = haversine(prev, displayPos);
        if (movedDist >= Math.max(2.5, acc * 0.4)) {
            const dLat = displayPos[0] - prev[0];
            const dLng = (displayPos[1] - prev[1]) * Math.cos(displayPos[0] * TO_RAD);
            gpsHeading = normalizeDeg(Math.atan2(dLng, dLat) * 180 / Math.PI);
        }
    }

    // GPS方位の円周平滑化（精度が極端に悪い点の急変を抑える）
    if (gpsHeading !== null && acc <= 50) {
        const minA = acc <= 15 ? 0.35 : 0.2;
        const maxA = acc <= 15 ? 0.7 : 0.45;
        smoothedGpsHeading = smoothAngleDeg(smoothedGpsHeading, gpsHeading, minA, maxA);
    }

    // ヒステリシス切替（境界速度でのGPS⇔コンパスバタつきを防止）
    if (currentSpeed >= GPS_HEADING_ON_SPEED && smoothedGpsHeading !== null) {
        headingSource = 'gps';
    } else if (currentSpeed <= GPS_HEADING_OFF_SPEED || smoothedGpsHeading === null) {
        headingSource = 'compass';
    }

    // コンパスも移動履歴もない静止中のPC等では 0° に固定せず null（---表示）のままにする
    let heading = null;
    if (headingSource === 'gps' && smoothedGpsHeading !== null) {
        heading = smoothedGpsHeading;
    } else if (lastOrientation !== null) {
        heading = lastOrientation;
    } else if (smoothedGpsHeading !== null) {
        heading = smoothedGpsHeading;
    } else if (marker && Number.isFinite(marker._currentHeading)) {
        heading = marker._currentHeading;
    }

    // ==========================================================
    // 6. UI・マーカー・自動追尾更新
    // ==========================================================
    elLat.textContent = toFixedOrDash(lat, 6);
    elLng.textContent = toFixedOrDash(lng, 6);
    elAcc.textContent = `${acc.toFixed(1)} m`;
    elAlt.textContent = alt === null ? '---' : `${alt.toFixed(1)} m`;
    elSpeed.textContent = `${speedKmh.toFixed(1)} km/h`;
    elHeading.textContent = directionName(heading);
    elAcc.style.color = accColor;

    // マーカー・精度円更新（初回・移動確定・色変更時）
    updateMarker(displayPos[0], displayPos[1], heading, accColor, currentSpeed, !isWarp, acc);

    // 自動追尾（タブ非表示中は描画移動をスキップして省電力）
    if (movedConfirmed && follow && map && !userInteracting && !document.hidden) {
        programMoving = true;
        if (isFirst || isWarp) {
            map.setView(displayPos, isFirst ? 17 : map.getZoom(), { animate: false });
            programMoving = false;
        } else {
            const center = map.getCenter();
            const d = haversine([center.lat, center.lng], displayPos);
            map.panTo(displayPos, {
                animate: d > 10,
                duration: d > 10 ? 0.3 : 0
            });
            map.once('moveend', () => { programMoving = false; });
        }
        updateCenterLocation();
    }

    // ==========================================================
    // 7. 住所更新（3秒間隔＆30m以上移動）
    // ==========================================================
    if (
        nowTime - lastAddressTime > 3000 &&
        (!lastAddressPoint || haversine(lastAddressPoint, displayPos) > 30)
    ) {
        fetchAddress(displayPos[0], displayPos[1]).then(addr => {
            elCurrentAddr.textContent = addr;
        });
        lastAddressTime = nowTime;
    }

    // ==========================================================
    // 8. ログ追加
    // ==========================================================
    addLogEntry({
        time: new Date().toISOString(),
        lat, lng, accuracy: acc, altitude: alt,
        speedKmh,
        speedText: `${speedKmh.toFixed(1)} km/h`,
        headingText: directionName(heading),
        address: elCurrentAddr.textContent
    });

    // ==========================================================
    // 9. ルート中のリアルタイム ETA更新
    // ==========================================================
    if (routingControl && routePath && routePath.length > 0 && currentDestination) {
        currentLatLng = marker ? marker.getLatLng() : L.latLng(displayPos[0], displayPos[1]);
        updateEtaSmart(currentLatLng.lat, currentLatLng.lng, currentSpeed);
    }

    // ==========================================================
    // 10. スタート地点マーカーの追従（Routing Machine）
    // ==========================================================
    try {
        const plan = routingControl?.getPlan?.();
        if (plan && plan._waypoints && plan._waypoints[0]) {
            plan._waypoints[0].latLng = L.latLng(displayPos[0], displayPos[1]);
            plan._updateMarkers();
        }
    } catch (err) { }

    lastPosTime = posTime;
    lastAge.textContent = '0秒前';
}


// ======== グローバル定数 ========
const MAX_DEVIATION = 30;         // ルート逸脱判定[m]
const SPEED_BUFFER_SIZE = 7;      // 速度平滑化バッファサイズ
const MIN_SPEED = 0.5;            // 停止判定速度[m/s]
const MIN_MOVE_DIST = 10;         // 小移動無視距離[m]
const ETA_ALPHA = 0.15;           // 補間係数
const ETA_UPDATE_INTERVAL = 1000; // ETA更新間隔[ms]
const DEVIATION_CHECK_MS = 5000;  // ルート逸脱チェック間隔[ms]
const DEFAULT_CAR_SPEED = 8.33;   // フォールバック速度[m/s] (約30 km/h)

// ===== アニメーション・ルート状態管理 =====
let animatedPolylines = [];       // { polyline, route }
let routePath = [];               // 正規化済みルート座標 [[lat, lng], ...]
let routeRemainDist = [];         // 各インデックスから目的地までの累積残距離[m]
let routeTotalDistance = 0;
let routeTotalTime = 0;
let routeAvgSpeed = DEFAULT_CAR_SPEED;

let speedBuffer = [];
let displayedRemainTimeSec = null;
let lastNearestIndex = null;
let navActive = false;
let routingInProgress = false;
let rerouting = false;

let etaTimerId = null;
let deviationTimerId = null;
let arrivalCancelTimerId = null;
let routingTimeoutId = null;

function resetEtaState() {
    displayedRemainTimeSec = null;
    lastNearestIndex = null;
    speedBuffer = [];
    if (arrivalCancelTimerId) {
        clearTimeout(arrivalCancelTimerId);
        arrivalCancelTimerId = null;
    }
}

// ルート座標の正規化と累積残距離の事前計算（O(1) 残距離取得用）
function buildRouteMeta(route) {
    const coords = route?.coordinates || [];
    const n = coords.length;
    routePath = new Array(n);
    for (let i = 0; i < n; i++) {
        const p = coords[i];
        routePath[i] = Array.isArray(p) ? [p[0], p[1]] : [p.lat, p.lng];
    }

    routeRemainDist = new Array(n);
    if (n > 0) {
        routeRemainDist[n - 1] = 0;
        for (let i = n - 2; i >= 0; i--) {
            routeRemainDist[i] = routeRemainDist[i + 1] + haversine(routePath[i], routePath[i + 1]);
        }
        const endPt = routePath[n - 1];
        currentDestination = L.latLng(endPt[0], endPt[1]);
    }

    routeTotalDistance = route?.summary?.totalDistance || (routeRemainDist[0] || 0);
    routeTotalTime = route?.summary?.totalTime || 0;
    routeAvgSpeed = (routeTotalDistance > 0 && routeTotalTime > 0)
        ? Math.max(3, Math.min(routeTotalDistance / routeTotalTime, 30))
        : DEFAULT_CAR_SPEED;
}

// 局所探索を優先した最寄りルート点探索（8の字ルート誤爆防止＆高速化）
function findNearestRoutePoint(current) {
    const n = routePath.length;
    if (n === 0) return { index: 0, dist: Infinity };

    let bestIdx = 0;
    let bestDist = Infinity;

    if (lastNearestIndex !== null) {
        const start = Math.max(0, lastNearestIndex - 5);
        const end = Math.min(n - 1, lastNearestIndex + 40);
        for (let i = start; i <= end; i++) {
            const d = haversine(current, routePath[i]);
            if (d < bestDist) {
                bestDist = d;
                bestIdx = i;
            }
        }
        // 前回周辺で十分近い点が見つかったら確定
        if (bestDist <= MAX_DEVIATION * 2) {
            return { index: bestIdx, dist: bestDist };
        }
    }

    // 初回または大きく離れた場合は全点探索にフォールバック
    for (let i = 0; i < n; i++) {
        const d = haversine(current, routePath[i]);
        if (d < bestDist) {
            bestDist = d;
            bestIdx = i;
        }
    }
    return { index: bestIdx, dist: bestDist };
}

// ======== スマートETA更新（O(1) 残距離・信号待ち対策） ========
function updateEtaSmart(lat, lng, speed) {
    if (!navActive || rerouting || routePath.length === 0) return;

    const current = [lat, lng];
    const { index: foundIdx, dist: minDist } = findNearestRoutePoint(current);

    let nearestIndex = foundIdx;
    // 小移動・誤差無視
    if (lastNearestIndex !== null && Math.abs(nearestIndex - lastNearestIndex) < 3 && minDist < MIN_MOVE_DIST) {
        nearestIndex = lastNearestIndex;
    }
    lastNearestIndex = nearestIndex;

    // 事前計算済みの累積配列から残距離を O(1) で取得
    const remain = routeRemainDist[nearestIndex] ?? 0;

    if (remain < 3 && minDist < 15) {
        elEta.textContent = "目的地に到着";
        displayedRemainTimeSec = 0;
        if (!arrivalCancelTimerId) {
            arrivalCancelTimerId = setTimeout(() => {
                arrivalCancelTimerId = null;
                cancelNavigation();
            }, 1500);
        }
        return;
    }

    // 走行中（MIN_SPEED以上）のみ速度バッファへ記録（信号待ちでのETA爆発を防止）
    if (Number.isFinite(speed) && speed >= MIN_SPEED) {
        speedBuffer.push(speed);
        if (speedBuffer.length > SPEED_BUFFER_SIZE) speedBuffer.shift();
    }

    const avgMovingSpeed = speedBuffer.length > 0
        ? speedBuffer.reduce((a, b) => a + b, 0) / speedBuffer.length
        : 0;

    // 走行実績があればそれを使い、未走行・信号待ち初期はルート平均速度をフォールバック
    const effectiveSpeed = avgMovingSpeed >= MIN_SPEED ? avgMovingSpeed : routeAvgSpeed;
    const remainTimeSec = remain / effectiveSpeed;

    // 補間更新
    if (displayedRemainTimeSec == null) {
        displayedRemainTimeSec = remainTimeSec;
    } else {
        displayedRemainTimeSec = displayedRemainTimeSec * (1 - ETA_ALPHA) + remainTimeSec * ETA_ALPHA;
    }

    // 表示更新（タブ非表示中はDOM書換を省略）
    if (document.hidden) return;
    const distText = remain >= 1000 ? (remain / 1000).toFixed(2) + "km" : Math.round(remain) + "m";
    const t = Math.max(0, displayedRemainTimeSec);
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const s = Math.floor(t % 60);
    const timeText = h > 0
        ? `${h}時間${m.toString().padStart(2, '0')}分`
        : `${m}分${s.toString().padStart(2, '0')}秒`;
    elEta.textContent = `${distText} / 約${timeText}`;
}

// ======== ETA タイマー（ナビ中のみ稼働） ========
function startEtaTimer() {
    if (etaTimerId) return;
    const loop = () => {
        if (!navActive) {
            etaTimerId = null;
            return;
        }
        if (!document.hidden && currentLatLng) {
            updateEtaSmart(
                currentLatLng.lat,
                currentLatLng.lng,
                Number.isFinite(currentSpeed) ? currentSpeed : 0
            );
        }
        etaTimerId = setTimeout(loop, ETA_UPDATE_INTERVAL);
    };
    etaTimerId = setTimeout(loop, ETA_UPDATE_INTERVAL);
}

function stopEtaTimer() {
    if (etaTimerId) {
        clearTimeout(etaTimerId);
        etaTimerId = null;
    }
}

// ======== ルート逸脱チェック（ナビ中のみ稼働：省電力） ========
function startDeviationWatcher() {
    if (deviationTimerId) return;
    deviationTimerId = setInterval(() => {
        if (rerouting || routingInProgress || !navActive || !marker || routePath.length === 0) return;

        const acc = lastAcc || 0;
        if (acc > 50) {
            console.log("⚠️ 精度低下中のため再ルートをスキップ (精度:", acc.toFixed(1), "m)");
            return;
        }

        const current = marker.getLatLng();
        const { dist: minDist } = findNearestRoutePoint([current.lat, current.lng]);

        if (minDist > MAX_DEVIATION && currentDestination) {
            elEta.textContent = "ルート修正中…";
            generateNavigationRoute(current, currentDestination, animatedPolylines);
        }
    }, DEVIATION_CHECK_MS);
}

function stopDeviationWatcher() {
    if (deviationTimerId) {
        clearInterval(deviationTimerId);
        deviationTimerId = null;
    }
}

// ===== エラー処理 =====
let retryTimer = null;
let retryCount = 0; // 連続エラー回数の記録用

function handleError(err) {
    console.warn('位置取得エラー', err.code, err.message);

    // 変更: 権限拒否(1)の場合はリトライしても無駄なため停止させる
    if (err.code === 1) {
        console.error("位置情報の利用が許可されていません。");
        // 必要に応じてUIでアラートを出すなどの処理を入れてください
        return;
    }

    // ✅ エラーコード3(TIMEOUT)の場合、watchPositionは裏で動き続けている
    // 電車等で強制リセット(clearWatch)を繰り返すとロックオンできないため待機する
    if (err.code === 3 && watchId !== null) {
        console.log("タイムアウトのため再起動せず待機中...");
        // 閾値だけ緩めて、次の応答を待つ
        retryAccuracyThreshold = Math.max(retryAccuracyThreshold * 1.5, 100);
        return;
    }

    if (!retryTimer) {
        retryCount++;
        // 変更: エラーが続くほど待機時間を延ばす (3秒 -> 4.5秒 -> 6.7秒... 最大60秒)
        const delay = Math.min(3000 * Math.pow(1.5, retryCount - 1), 60000);

        retryTimer = setTimeout(() => {
            retryTimer = null;
            // 精度条件を緩めて再追跡
            retryAccuracyThreshold = Math.max(retryAccuracyThreshold * 1.5, 100);
            startTracking();
        }, delay);
    }
}

// ===== 追跡開始 =====
function startTracking() {
    if (!navigator.geolocation) {
        alert('位置情報未対応');
        return;
    }

    if (watchId) {
        navigator.geolocation.clearWatch(watchId);
        watchId = null;
    }

    // 初回取得（ここは早く1点目を取るために低精度でOK）
    navigator.geolocation.getCurrentPosition(
        pos => {
            // ✅ 無条件リセットを廃止し、精度が良い場合のみリセット
            if (pos.coords && pos.coords.accuracy <= MIN_ACCURACY) {
                retryAccuracyThreshold = MIN_ACCURACY;
            }
            handlePosition(pos);
        },
        err => handleError(err),
        { enableHighAccuracy: false, timeout: 5000, maximumAge: 5000 }
    );

    // 継続監視（ナビアプリとして常に高精度を要求）
    watchId = navigator.geolocation.watchPosition(
        pos => {
            // ✅ 無条件リセットを廃止し、精度が良い場合のみリセット
            if (pos.coords && pos.coords.accuracy <= MIN_ACCURACY) {
                retryAccuracyThreshold = MIN_ACCURACY;
            }
            handlePosition(pos);
        },
        err => handleError(err),
        {
            enableHighAccuracy: true,
            timeout: 15000,
            maximumAge: 1000
        }
    );
}

// ===== 更新時間表示（10秒無応答時の速度張り付きリセット付き） =====
setInterval(() => {
    if (document.hidden) return;
    if (lastPosTime) {
        const deltaSec = Math.max(0, Math.floor((now() - lastPosTime) / 1000));
        const h = Math.floor(deltaSec / 3600), m = Math.floor((deltaSec % 3600) / 60), s = deltaSec % 60;
        let text = '';
        if (h > 0) text += `${h}時間`;
        if (m > 0 || h > 0) text += `${m}分`;
        text += `${s}秒前`;
        lastAge.textContent = text;

        // 停止後に位置イベントが止まっても前回速度が張り付かないようにリセット
        if (deltaSec >= 10 && currentSpeed > 0) {
            currentSpeed = 0;
            smoothedSpeedMs = 0;
            headingSource = 'compass';
            isMoving = false;
            elSpeed.textContent = '0.0 km/h';
        }
    }
}, 1000);

// ===== DeviceOrientation（iOS精度検証・横持ち補正・円周平滑化・省電力版） =====
let hasAbsoluteOrientation = false;
let lastOrientationRender = 0;
let lastRenderedCompassDeg = null;
let orientationListenersBound = false;

function registerOrientationListeners() {
    if (orientationListenersBound) return;
    orientationListenersBound = true;

    window.addEventListener('deviceorientationabsolute', (e) => {
        if (typeof e.alpha === 'number') {
            hasAbsoluteOrientation = true;
            onDeviceOrientation(e);
        }
    }, { passive: true });

    window.addEventListener('deviceorientation', (e) => {
        // iOS Safari (webkitCompassHeading) / absolute対応 / PC開発者ツール検証に対応
        const hasWebkit = typeof e.webkitCompassHeading === 'number' && !Number.isNaN(e.webkitCompassHeading);
        const hasFallbackAlpha = !hasAbsoluteOrientation && typeof e.alpha === 'number' &&
            (e.absolute === true || e.alpha !== 0 || e.beta !== 0 || e.gamma !== 0);
        if (hasWebkit || hasFallbackAlpha) {
            onDeviceOrientation(e);
        }
    }, { passive: true });

    // 画面の縦横回転時に即座に方位を再描画
    window.addEventListener('orientationchange', () => {
        lastOrientationRender = 0;
        lastRenderedCompassDeg = null;
    }, { passive: true });
}

async function setupDeviceOrientation() {
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
        const btn = document.createElement('button');
        btn.textContent = 'コンパス許可';
        btn.className = 'warning';
        btn.style.margin = '6px';
        panel.appendChild(btn);
        btn.addEventListener('click', async () => {
            try {
                const perm = await DeviceOrientationEvent.requestPermission();
                if (perm === 'granted') {
                    registerOrientationListeners();
                    btn.remove();
                } else {
                    alert('拒否されました');
                }
            } catch (err) {
                console.warn('コンパス許可エラー:', err);
            }
        });
    } else if (window.DeviceOrientationEvent) {
        registerOrientationListeners();
    }
}

function onDeviceOrientation(e) {
    if (!e || document.hidden) return;

    let rawHeading = null;
    let compassAcc = null;
    const screenAngle = getScreenOrientationAngle();

    if (typeof e.webkitCompassHeading === 'number' && !Number.isNaN(e.webkitCompassHeading)) {
        if (typeof e.webkitCompassAccuracy === 'number') {
            // 負値はキャリブレーション未完了のため無視
            if (e.webkitCompassAccuracy < 0) return;
            compassAcc = e.webkitCompassAccuracy;
        }
        rawHeading = normalizeDeg(e.webkitCompassHeading + screenAngle);
    } else if (typeof e.alpha === 'number') {
        rawHeading = normalizeDeg(360 - e.alpha + screenAngle);
    }
    if (rawHeading === null) return;

    // 磁気干渉が強いとき（誤差45°超）は平滑化を強めて暴れを抑える
    const lowConfidence = compassAcc !== null && compassAcc > 45;
    const minAlpha = lowConfidence ? 0.12 : 0.25;
    const maxAlpha = lowConfidence ? 0.3 : 0.6;
    lastOrientation = smoothAngleDeg(lastOrientation, rawHeading, minAlpha, maxAlpha);

    // GPS方位優先モード（走行中）はコンパスによるDOM上書きを抑止
    if (headingSource === 'gps') return;

    // 省電力スロットリング（80ms間隔 かつ 前回描画から1.5°以上の変化時のみDOM更新）
    const nowTs = performance.now();
    if (nowTs - lastOrientationRender < 80) return;
    if (lastRenderedCompassDeg !== null && Math.abs(shortestAngleDelta(lastRenderedCompassDeg, lastOrientation)) < 1.5) {
        return;
    }
    lastOrientationRender = nowTs;
    lastRenderedCompassDeg = lastOrientation;

    elHeading.textContent = directionName(lastOrientation);
    if (marker) {
        marker._currentHeading = lastOrientation;
        const div = marker._div || (marker._div = marker.getElement()?.querySelector('.user-dot') || null);
        if (div) {
            div.classList.add('has-heading');
            div.style.transform = `rotate(${lastOrientation}deg)`;
        }
    }
}

const instructionMap = {
    "Destination": "目的地",
    "Arrive at destination": "目的地に到着",
    "Start": "出発地点",
    "Merge": "合流",
    "U-turn": "Uターン",
    "Via": "経由",
    "on": "上",
    "toward": "方面",
    "heading": "方向",
    "north": "北",
    "south": "南",
    "east": "東",
    "west": "西",
    "the left": "左側",
    "the right": "右側",
    "left": "左",
    "right": "右",
    "onto": "上に"
};

// 起動時に1回だけ長い語句順で正規表現を事前コンパイル
const COMPILED_INSTRUCTION_RULES = Object.entries(instructionMap)
    .sort((a, b) => b[0].length - a[0].length)
    .map(([en, ja]) => [new RegExp(`\\b${en}\\b`, 'gi'), ja]);

function applyInstructionWordMap(text) {
    let result = text;
    for (let i = 0; i < COMPILED_INSTRUCTION_RULES.length; i++) {
        const [re, ja] = COMPILED_INSTRUCTION_RULES[i];
        result = result.replace(re, ja);
    }
    return result;
}

const patterns = [
    // ラウンドアバウト
    { re: /^Enter roundabout/i, replace: "ロータリーに入る" },
    { re: /^Exit roundabout/i, replace: "ロータリーを出る" },
    { re: /^Roundabout with (\d+) exits/i, replace: (m) => `ロータリー（${m[1]}出口）` },
    // Turn + direction + onto + road
    { re: /^Turn (?:the )?(left|right) onto (.+)/i, replace: (m) => `${m[2]} に${m[1].toLowerCase() === "left" ? "左折" : "右折"}で合流` },
    // right/left onto 単体対応（Turnなし）
    { re: /^(?:the )?(left|right) onto (.+)/i, replace: (m) => `${m[2]} に${m[1].toLowerCase() === "left" ? "左折" : "右折"}で合流` },
    // Make a + Sharp/Slight + direction
    { re: /make a sharp left/i, replace: "鋭角に左折" },
    { re: /make a sharp right/i, replace: "鋭角に右折" },
    { re: /make a slight left/i, replace: "やや左方向" },
    { re: /make a slight right/i, replace: "やや右方向" },
    // 左右折単体
    { re: /^Turn (left|right)/i, replace: (m) => m[1].toLowerCase() === "left" ? "左折" : "右折" },
    { re: /^Slight (left|right)/i, replace: (m) => "やや" + (m[1].toLowerCase() === "left" ? "左" : "右") + "方向" },
    { re: /^Sharp (left|right)/i, replace: (m) => "鋭角に" + (m[1].toLowerCase() === "left" ? "左" : "右") + "折" },
    { re: /^Keep (left|right)/i, replace: (m) => m[1].toLowerCase() === "left" ? "左側を維持" : "右側を維持" },
    // Take the ramp / Take the exit
    { re: /^Take (?:the )?ramp(?: to (.+))?/i, replace: (m) => m[1] ? `${m[1]} にランプで合流` : "ランプで合流" },
    { re: /^Take (?:the )?exit (\d+)(?: to (.+))?/i, replace: (m) => m[2] ? `${m[2]} に${m[1]}出口で合流` : `${m[1]}出口で合流` },
    // 分岐点
    { re: /at the fork/i, replace: "分岐点で" },
    // 進行方向・head対応
    { re: /^head (\w+)/i, replace: (m) => `${m[1]} 方向に進む` },
    { re: /heading (\w+)/i, replace: (m) => `${m[1]} 方向に進む` },
    // 進行方向単体
    { re: /^Continue/i, replace: "直進" },
    { re: /Go straight/i, replace: "直進" },
    { re: /Proceed/i, replace: "直進" },
    // 信号・交差点
    { re: /At traffic light/i, replace: "信号で" },
    { re: /At intersection/i, replace: "交差点で" },
    { re: /Turn at junction/i, replace: "交差点で曲がる" }
];

function translateInstructions(route) {
    if (!route?.instructions) return;
    const dirMap = { north: "北", south: "南", east: "東", west: "西" };
    route.instructions.forEach(instr => {
        const text = instr.text;
        if (!text) return;
        const parts = text.split(/,|then|and/i).map(p => p.trim()).filter(Boolean);
        const translatedParts = parts.map(part => {
            if (/You have arrived at your/i.test(part)) return "目的地に到着です";

            let match = part.match(/^(?:the )?(left|right) onto (.+)/i);
            if (match) return `${match[2]}に${match[1].toLowerCase() === "left" ? "左折" : "右折"}してください`;

            match = part.match(/^Turn (?:the )?(left|right) onto (.+)/i);
            if (match) return `${match[2]}に${match[1].toLowerCase() === "left" ? "左折" : "右折"}してください`;

            match = part.match(/^Take (?:the )?ramp(?: to (.+))?/i);
            if (match) {
                const road = match[1];
                if (!road) return "道路に入ります";
                if (/I-|Highway/i.test(road)) return `${road}高速に入ります`;
                if (/Route/i.test(road)) return `国道${road.replace(/\D/g, '')}号に入ります`;
                if (/Prefectural Road/i.test(road)) return `県道${road.replace(/\D/g, '')}号に入ります`;
                return `${road}に入ります`;
            }

            match = part.match(/^Take (?:the )?exit (\d+)(?: to (.+))?/i);
            if (match) {
                const exitNum = match[1];
                const road = match[2];
                if (!road) return `${exitNum}番出口で降ります`;
                if (/I-|Highway/i.test(road)) return `${exitNum}番出口で降りて${road}高速に入ります`;
                if (/Route/i.test(road)) return `${exitNum}番出口で降りて国道${road.replace(/\D/g, '')}号に入ります`;
                if (/Prefectural Road/i.test(road)) return `${exitNum}番出口で降りて県道${road.replace(/\D/g, '')}号に入ります`;
                return `${exitNum}番出口で降りて${road}に入ります`;
            }

            match = part.match(/^Enter (.+)/i);
            if (match) return `${match[1]}に入ります`;

            match = part.match(/^(?:head|heading) (\w+)/i);
            if (match) {
                const dirJa = dirMap[match[1].toLowerCase()] || match[1];
                return `${dirJa}方向に進みます`;
            }

            if (/straight ahead/i.test(part)) return "直進してください";

            for (const p of patterns) {
                const m = part.match(p.re);
                if (m) {
                    const replaced = typeof p.replace === "function" ? p.replace(m) : p.replace;
                    return replaced.replace(/方向$/, "方向に進みます");
                }
            }

            return applyInstructionWordMap(part);
        });
        instr.text = translatedParts.join("。次に、");
    });
}

// ===== 初期ロード =====
window.addEventListener('load', async () => {
    await restoreLocal();
    await initMap();
    setupDeviceOrientation();
    startTracking();
    redrawPolylines();
    updateStatsUI();
    setFollowState(follow);
    setNavModeState(false);
    // ナビモード切替
    navModeBtn.addEventListener("click", () => {
        setNavModeState(!navMode);
        if (navMode) {
            resetEtaState();
        }
    });
    // ===== マップクリックで目的地選択（代替ルート対応＆翻訳安定版） =====
    map.on("click", async e => {
        if (!navMode) return;
        if (!marker) {
            alert("現在地を取得中です。位置が確定したらもう一度クリックしてください。");
            return;
        }
        currentDestination = e.latlng;
        userSelectedRoute = false;
        resetEtaState();
        const start = marker.getLatLng();
        const dest = currentDestination;
        setNavModeState(false);
        await generateNavigationRoute(start, dest, animatedPolylines);
    });
    cancelNavBtn.addEventListener("click", cancelNavigation);
});

function clearAnimatedPolylines() {
    for (const p of animatedPolylines) {
        const line = p?.polyline || p;
        if (line?._animId) {
            cancelAnimationFrame(line._animId);
            line._animId = null;
        }
        if (line && map) {
            try { map.removeLayer(line); } catch { }
        }
    }
    animatedPolylines.length = 0;
}

async function cancelNavigation() {
    try {
        // --- タイマー・タイムアウト全停止 ---
        stopEtaTimer();
        stopDeviationWatcher();
        if (routingTimeoutId) {
            clearTimeout(routingTimeoutId);
            routingTimeoutId = null;
        }

        // --- 経路描画中でも強制停止 ---
        if (routingControl) {
            try {
                const container = routingControl.getContainer?.();
                if (container && container.parentNode) container.remove();
                map.removeControl(routingControl);
            } catch (err) {
                console.warn("routingControl削除時エラー:", err);
            }
            routingControl = null;
        }

        // --- アニメーション線とrAFを完全停止・削除 ---
        clearAnimatedPolylines();

        // --- 残留ルート線（Leaflet Routing Machine内部線も含む）を完全除去 ---
        map.eachLayer(layer => {
            if (layer instanceof L.Polyline) {
                const col = layer.options?.color;
                if (col === "#1976d2" || col === "#f44336" || col === "transparent") {
                    map.removeLayer(layer);
                }
            }
        });

        // --- 目的地マーカー削除（現在地マーカー除外） ---
        map.eachLayer(layer => {
            if (layer instanceof L.Marker) {
                const iconClass = layer.options.icon?.options?.className || "";
                if (layer === marker || iconClass.includes("user") || iconClass.includes("current")) return;
                if (iconClass.includes("custom-marker") || iconClass.includes("destination")) {
                    map.removeLayer(layer);
                }
            }
        });

        clearSearchMarker();

        // --- 状態リセット ---
        setNavModeState(false);
        navActive = false;
        routingInProgress = false;
        rerouting = false;
        routePath = [];
        routeRemainDist = [];
        routeTotalDistance = 0;
        routeTotalTime = 0;
        routeAvgSpeed = DEFAULT_CAR_SPEED;
        currentDestination = null;
        userSelectedRoute = false;
        resetEtaState();

        // --- UIリセット ---
        const closeBtn = document.querySelector(".leaflet-routing-close");
        if (closeBtn) closeBtn.remove();

        if (marker) {
            const { lat, lng } = marker.getLatLng();
            const address = await fetchAddress(lat, lng);
            elCurrentAddr.textContent = address;
        }

        if (elDestAddr) elDestAddr.textContent = "---";
        if (elEta) elEta.textContent = "---";

        console.log("✅ ナビキャンセル完了：ルート削除");

    } catch (err) {
        console.error("ナビキャンセル処理中エラー:", err);
    }
}

// ===== 操作ボタン =====
stopBtn.addEventListener('click', () => {
    if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
    }
    if (watchId) {
        navigator.geolocation.clearWatch(watchId);
        watchId = null;
    }
    smoothBuffer = [];
    speedWindow = [];
    smoothedSpeedMs = null;
    smoothedGpsHeading = null;
    headingSource = 'compass';
    currentSpeed = 0;
    isMoving = false;
    pendingMovePoint = null;
    elSpeed.textContent = '0.0 km/h';
    btn_toggle();
});

restartBtn.addEventListener('click', () => {
    if (!watchId) {
        smoothBuffer = [];
        startTracking();
    }
    btn_toggle();
});

reloadBtn?.addEventListener('click', async () => {
    if (confirm('再読み込みすると一部のデータ（ナビ中の情報など）が失われます。\nよろしいですか？')) {
        await flushSaveNow();
        window.location.reload();
    }
});

document.getElementById('clearBtn').addEventListener('click', async () => {
    if (!confirm('本当にクリアしますか？')) return;
    // --- 予約中の遅延保存をキャンセル ---
    clearTimeout(saveTimer);
    saveTimer = null;
    hasPendingSave = false;
    // --- ポリライン削除 ---
    if (polylines.length) {
        polylines.forEach(line => {
            try { map.removeLayer(line); } catch (e) { console.warn(e); }
        });
        polylines = [];
    }
    // --- データ・キャッシュ・速度状態初期化 ---
    pathSegments = [];
    logData = [];
    pendingLogs.length = 0;
    logRenderDirty = false;
    cachedTotalDist = 0;
    lastCalcPathLen = 0;
    lastCalcSegLen = 0;
    movingTimeMs = 0;
    maxSpeedKmh = 0;
    currentSpeed = 0;
    smoothedSpeedMs = null;
    smoothedGpsHeading = null;
    headingSource = 'compass';
    speedWindow = [];
    smoothBuffer = [];
    isMoving = false;
    pendingMovePoint = null;
    lastConfirmedMoveTime = 0;
    log.replaceChildren();
    elSpeed.textContent = '0.0 km/h';
    // --- IndexedDB 即時クリア ---
    try {
        await clearIndexedDB();
        localStorage.removeItem(LS_KEYS.PATH);
        localStorage.removeItem(LS_KEYS.LOG);
        console.log("✅ IndexedDB 即時クリア完了");
    } catch (e) {
        console.warn("⚠️ クリア保存失敗", e);
    }
    // --- 再描画・UI更新 ---
    redrawPolylines();
    updateStatsUI();
    console.log("経路・ログをすべてクリアしました");
});

centerToggle.addEventListener('click', async () => {
    setFollowState(!follow);
    if (follow && marker) {
        const pos = marker.getLatLng();
        // プログラム移動中フラグON
        programMoving = true;
        // 現在地にアニメーションで移動＆ズーム
        map.flyTo(pos, 17, { animate: true, duration: 1.2 });
        // flyToアニメーション終了後にフラグを解除
        map.once('moveend', () => {
            programMoving = false;
        });
        // 現在地の住所を更新
        const addr = await fetchAddress(pos.lat, pos.lng);
        elCurrentAddr.textContent = addr;
        // 追尾中はユーザー操作でズーム・パン可能
        map.dragging.enable();
        map.touchZoom.enable();
        map.scrollWheelZoom.enable();
        map.doubleClickZoom.enable();
        map.boxZoom.enable();
        map.keyboard.enable();
    }
});

function btn_toggle() {
    if (stopBtn.classList.contains('btn-pointer-none')) {
        stopBtn.classList.remove('btn-pointer-none');
        restartBtn.classList.add('btn-pointer-none');
    } else {
        stopBtn.classList.add('btn-pointer-none');
        restartBtn.classList.remove('btn-pointer-none');
    }
}

// ===== スムーズアニメーション関数（キャンセル対応・バックグラウンド省電力版） =====
function animateRouteSmooth(latlngs, color = "#1976d2", weight = 7, duration = 2000) {
    if (!Array.isArray(latlngs) || latlngs.length < 2) return null;

    // --- サンプリングを簡略化 ---
    const simplified = [latlngs[0]];
    const segDist = [];
    let totalDist = 0;
    const sampleDist = 15; // サンプリング間隔[m]
    for (let i = 1; i < latlngs.length; i++) {
        const prev = simplified[simplified.length - 1];
        const dist = map.distance(prev, latlngs[i]);
        if (dist >= sampleDist || i === latlngs.length - 1) {
            simplified.push(latlngs[i]);
            segDist.push(dist);
            totalDist += dist;
        }
    }
    if (simplified.length < 2) return null;

    // タブ非表示中または総距離0のときはアニメーションせず即時描画（省電力）
    if (document.hidden || totalDist <= 0) {
        return L.polyline(simplified, { color, weight, opacity: 1 }).addTo(map);
    }

    // --- ポリライン生成 ---
    const polyline = L.polyline([simplified[0]], {
        color,
        weight,
        opacity: 1
    }).addTo(map);

    // --- アニメーション制御 ---
    const segCount = segDist.length;
    const speedPerMs = totalDist / duration;
    let startTime = null;
    let currentSeg = 0;
    let traveled = 0;
    const points = [simplified[0]];

    function step(ts) {
        if (!map.hasLayer(polyline)) {
            polyline._animId = null;
            return;
        }
        if (!startTime) startTime = ts;
        const elapsed = ts - startTime;
        const targetDist = Math.min(totalDist, elapsed * speedPerMs);

        while (currentSeg < segCount && traveled + segDist[currentSeg] < targetDist) {
            traveled += segDist[currentSeg];
            points.push(simplified[++currentSeg]);
        }
        if (currentSeg < segCount) {
            const remain = targetDist - traveled;
            const ratio = segDist[currentSeg] > 0 ? remain / segDist[currentSeg] : 1;
            const a = simplified[currentSeg];
            const b = simplified[currentSeg + 1];
            if (a && b) {
                points[points.length - 1] = L.latLng(
                    a.lat + (b.lat - a.lat) * ratio,
                    a.lng + (b.lng - a.lng) * ratio
                );
            }
        }
        polyline.setLatLngs(points);
        if (elapsed < duration) {
            polyline._animId = requestAnimationFrame(step);
        } else {
            polyline._animId = null;
            polyline.setLatLngs(simplified);
        }
    }
    polyline._animId = requestAnimationFrame(step);
    return polyline;
}

// ======== ナビルート生成関数（非同期フラグ競合解消・タイムアウト保険付き） ========
async function generateNavigationRoute(start, dest, targetPolylines) {
    if (routingInProgress) return;
    routingInProgress = true;
    rerouting = true;
    navActive = false;
    stopEtaTimer();
    stopDeviationWatcher();

    // --- UI更新 ---
    elDestAddr.textContent = "住所取得中...";
    elEta.textContent = "経路計算中...";
    setNavModeState(false);

    // --- 住所取得（非同期） ---
    fetchAddress(dest.lat, dest.lng, { isDest: true }).then(addr => {
        elDestAddr.textContent = addr || "住所取得失敗";
    });

    // --- 既存ルート削除 ---
    if (routingControl) {
        try { map.removeControl(routingControl); } catch { }
        routingControl = null;
    }
    clearAnimatedPolylines();

    // ルート応答が返らないまま固まるのを防ぐタイムアウト保険（20秒）
    if (routingTimeoutId) clearTimeout(routingTimeoutId);
    routingTimeoutId = setTimeout(() => {
        routingTimeoutId = null;
        if (routingInProgress) {
            routingInProgress = false;
            rerouting = false;
            elEta.textContent = "経路取得タイムアウト";
        }
    }, 20000);

    try {
        const selectRoute = (route) => {
            buildRouteMeta(route);
            userSelectedRoute = true;
            resetEtaState();
            if (marker) {
                const pos = marker.getLatLng();
                currentLatLng = pos;
                updateEtaSmart(pos.lat, pos.lng, Number.isFinite(currentSpeed) ? currentSpeed : 0);
            }
            targetPolylines.forEach(p =>
                p.polyline?.setStyle(p.route === route
                    ? { color: "#1976d2", weight: 8 }
                    : { color: "#f44336", weight: 4 })
            );
        };

        routingControl = L.Routing.control({
            waypoints: [start, dest],
            routeWhileDragging: false,
            addWaypoints: false,
            draggableWaypoints: false,
            showAlternatives: true,
            fitSelectedRoutes: false,
            language: "en",
            lineOptions: { styles: [{ color: "transparent", weight: 25, opacity: 0 }] },
            altLineOptions: { styles: [{ color: "transparent", weight: 25, opacity: 0 }] },
            createMarker: (i, wp) => {
                if (i === 0) return null;
                const size = 20, color = "#800080";
                const markerDest = L.marker(wp.latLng, {
                    icon: L.divIcon({
                        className: "custom-marker",
                        html: `<div style="width:${size}px;height:${size}px;background:${color};
                            border:2px solid #fff;border-radius:50%;
                            box-shadow:0 0 5px rgba(0,0,0,0.3);"></div>`,
                        iconSize: [size, size],
                        iconAnchor: [size / 2, size / 2]
                    })
                });
                markerDest.on("click", () => map.flyTo(markerDest.getLatLng(), 17, { animate: true, duration: 1.2 }));
                markerDest.on("click", e => showMarkerLabelLeaflet(e, "目的地"));
                return markerDest;
            },
            position: "bottomright"
        })
            // --- 経路計算開始 ---
            .on("routingstart", () => {
                if (navActive) return;
                elEta.textContent = "経路計算中...";
            })
            // --- 経路計算完了（ここで初めてフラグ解除・ナビ開始） ---
            .on("routesfound", e => {
                if (routingTimeoutId) {
                    clearTimeout(routingTimeoutId);
                    routingTimeoutId = null;
                }
                routingInProgress = false;
                rerouting = false;

                const routes = e.routes;
                if (!routes || routes.length === 0) {
                    navActive = false;
                    elEta.textContent = "経路が見つかりません";
                    return;
                }

                // 翻訳適用
                routes.forEach(route => translateInstructions(route));

                // メインルート設定（累積残距離と平均速度を構築）
                const best = routes[0];
                buildRouteMeta(best);
                userSelectedRoute = false;
                navActive = true;

                startEtaTimer();
                startDeviationWatcher();

                // ETA初期更新
                if (marker) {
                    const startPos = marker.getLatLng();
                    currentLatLng = startPos;
                    updateEtaSmart(startPos.lat, startPos.lng, Number.isFinite(currentSpeed) ? currentSpeed : 0);
                }

                // 各ルート描画（クリック選択可能）
                routes.forEach((route, idx) => {
                    const color = idx === 0 ? "#1976d2" : "#f44336";
                    const weight = idx === 0 ? 7 : 5;
                    const animLine = animateRouteSmooth(route.coordinates, color, weight, 800);
                    if (!animLine) return;
                    targetPolylines.push({ polyline: animLine, route });
                    animLine.on("click", () => selectRoute(route));
                });

                // 翻訳安定化再試行（事前コンパイル済みルールを使用）
                let tries = 0;
                const translatePanel = () => {
                    document.querySelectorAll('.leaflet-routing-instruction').forEach(el => {
                        el.textContent = applyInstructionWordMap(el.textContent);
                    });
                };
                const tryTranslate = () => {
                    tries++;
                    const elems = document.querySelectorAll('.leaflet-routing-instruction');
                    if (elems.length > 0) translatePanel();
                    else if (tries < 10) setTimeout(tryTranslate, 400);
                };
                tryTranslate();
            })
            // --- 経路再選択（LRMパネルでクリック） ---
            .on("routeselected", e => {
                translateInstructions(e.route);
                selectRoute(e.route);
            })
            // --- 経路エラー（ここでフラグ解除） ---
            .on("routingerror", () => {
                if (routingTimeoutId) {
                    clearTimeout(routingTimeoutId);
                    routingTimeoutId = null;
                }
                routingInProgress = false;
                rerouting = false;
                navActive = false;
                elEta.textContent = "経路取得失敗";
            })
            .addTo(map);

        // --- パネル制御 ---
        const container = routingControl.getContainer();
        container.style.zIndex = "998";
        if (!document.querySelector(".leaflet-routing-close")) {
            const closeBtn = document.createElement("a");
            closeBtn.className = "leaflet-routing-close";
            closeBtn.textContent = "案内パネル表示切替";
            closeBtn.onclick = () => {
                const c = routingControl?.getContainer?.();
                if (c) c.style.display = c.style.display === "none" ? "block" : "none";
            };
            document.getElementById("map").appendChild(closeBtn);
        }
    } catch (err) {
        if (routingTimeoutId) {
            clearTimeout(routingTimeoutId);
            routingTimeoutId = null;
        }
        routingInProgress = false;
        rerouting = false;
        navActive = false;
        elEta.textContent = "経路初期化エラー";
        console.error("ナビ初期化エラー:", err);
    }
}

const CENTER_CITY_CACHE = new Map();

async function updateCenterLocation() {
    if (!map || !elCenterLocation || document.hidden || !navigator.onLine) return;

    const { lat, lng } = map.getCenter();
    // 約1km四方のグリッド単位でキャッシュ（同じ市内での小移動は再通信しない）
    const key = `${lat.toFixed(2)},${lng.toFixed(2)}`;
    if (key === lastCenterKey) return;
    if (CENTER_CITY_CACHE.has(key)) {
        lastCenterKey = key;
        elCenterLocation.textContent = CENTER_CITY_CACHE.get(key);
        return;
    }

    const nowTs = Date.now();
    // 追尾中の自動移動直後や直近のNominatim通信から2秒以内はスキップ（API負荷＆バッテリー削減）
    if (nowTs - lastCenterFetch < 2000 || nowTs - lastFetchTime < 1500) return;
    lastCenterFetch = nowTs;

    currentCenterController?.abort();
    currentCenterController = new AbortController();
    try {
        const res = await fetch(
            `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json&accept-language=ja&zoom=10`,
            { signal: currentCenterController.signal }
        );
        if (!res.ok) throw new Error(res.status);
        const a = (await res.json()).address || {};
        const city = a.city || a.town || a.village || a.county || "位置取得中...";
        CENTER_CITY_CACHE.set(key, city);
        if (CENTER_CITY_CACHE.size > 100) {
            CENTER_CITY_CACHE.delete(CENTER_CITY_CACHE.keys().next().value);
        }
        lastCenterKey = key;
        elCenterLocation.textContent = city;
    } catch (err) {
        if (err.name !== "AbortError") {
            console.warn("マップ中心位置の住所取得失敗", err);
            elCenterLocation.textContent = "位置取得失敗";
        }
    } finally {
        currentCenterController = null;
    }
}

// ===== 目的地検索（Nominatim Search API・キャッシュ＆ワンタップナビ対応） =====
const SEARCH_CACHE = new Map();
let searchController = null;
let searchMarker = null;

function clearSearchMarker() {
    if (searchMarker && map) {
        try { map.removeLayer(searchMarker); } catch { }
    }
    searchMarker = null;
}

function hideSearchResults() {
    if (!searchResults) return;
    searchResults.hidden = true;
    searchResults.replaceChildren();
}

function showSearchStatus(message) {
    if (!searchResults) return;
    const div = document.createElement('div');
    div.className = 'search-status';
    div.textContent = message;
    searchResults.replaceChildren(div);
    searchResults.hidden = false;
}

function focusSearchPlace(lat, lng, title) {
    if (!map) return;
    clearSearchMarker();
    setFollowState(false);
    programMoving = true;
    map.flyTo([lat, lng], 16, { animate: true, duration: 1.0 });
    map.once('moveend', () => { programMoving = false; });

    const size = 18;
    searchMarker = L.marker([lat, lng], {
        icon: L.divIcon({
            className: 'custom-marker search-marker',
            html: `<div style="width:${size}px;height:${size}px;background:#f57c00;border:2px solid #fff;border-radius:50%;box-shadow:0 2px 6px rgba(0,0,0,0.4);"></div>`,
            iconSize: [size, size],
            iconAnchor: [size / 2, size / 2]
        })
    }).addTo(map);
    searchMarker.on('click', (e) => showMarkerLabelLeaflet(e, title));
}

async function startNavToSearchPlace(lat, lng, displayName) {
    hideSearchResults();
    clearSearchMarker();
    if (!marker) {
        alert("現在地を取得中です。位置が確定してからもう一度お試しください。");
        return;
    }
    const start = marker.getLatLng();
    const dest = L.latLng(lat, lng);
    currentDestination = dest;
    userSelectedRoute = false;
    resetEtaState();
    await generateNavigationRoute(start, dest, animatedPolylines);
    if (displayName && elDestAddr) {
        elDestAddr.textContent = displayName;
    }
}

function renderSearchCandidates(items) {
    if (!searchResults) return;
    if (!items.length) {
        showSearchStatus('該当する場所が見つかりませんでした');
        return;
    }

    const fragment = document.createDocumentFragment();
    for (const item of items) {
        const lat = parseFloat(item.lat);
        const lng = parseFloat(item.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

        const name = item.name || item.display_name?.split(',')[0] || '名称なし';
        const fullAddr = item.display_name || '';

        const row = document.createElement('div');
        row.className = 'search-item';

        const info = document.createElement('div');
        info.className = 'search-item-info';

        const nameEl = document.createElement('div');
        nameEl.className = 'search-item-name';
        nameEl.textContent = name;

        const subEl = document.createElement('div');
        subEl.className = 'search-item-sub';
        subEl.textContent = fullAddr;

        info.append(nameEl, subEl);
        info.addEventListener('click', () => {
            focusSearchPlace(lat, lng, name);
            hideSearchResults();
        });

        const navBtn = document.createElement('button');
        navBtn.type = 'button';
        navBtn.className = 'search-item-nav';
        navBtn.textContent = 'ナビ';
        navBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            startNavToSearchPlace(lat, lng, name);
        });

        row.append(info, navBtn);
        fragment.appendChild(row);
    }

    searchResults.replaceChildren(fragment);
    searchResults.hidden = false;
}

async function searchPlaces(query) {
    const trimmed = query.trim();
    if (!trimmed) {
        hideSearchResults();
        return;
    }

    if (SEARCH_CACHE.has(trimmed)) {
        renderSearchCandidates(SEARCH_CACHE.get(trimmed));
        return;
    }

    if (!navigator.onLine) {
        showSearchStatus('オフラインのため検索できません');
        return;
    }

    showSearchStatus('検索中...');

    // Nominatim レート制限遵守（直前のリクエストから1.5秒空ける）
    const elapsed = Date.now() - lastFetchTime;
    if (elapsed < 1500) {
        await new Promise(r => setTimeout(r, 1500 - elapsed));
    }

    searchController?.abort();
    searchController = new AbortController();
    lastFetchTime = Date.now();

    try {
        // 現在表示中のエリア周辺を優先しつつ日本国内を検索
        let viewboxParam = '';
        if (map) {
            const b = map.getBounds();
            viewboxParam = `&viewbox=${b.getWest().toFixed(4)},${b.getNorth().toFixed(4)},${b.getEast().toFixed(4)},${b.getSouth().toFixed(4)}`;
        }
        const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(trimmed)}&format=json&addressdetails=1&limit=5&accept-language=ja&countrycodes=jp${viewboxParam}`;
        const res = await fetch(url, { signal: searchController.signal });

        if (res.status === 429 || res.status === 403) {
            showSearchStatus('検索APIが制限中です。数秒後に再試行してください');
            return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const data = await res.json();
        const items = Array.isArray(data) ? data : [];
        SEARCH_CACHE.set(trimmed, items);
        if (SEARCH_CACHE.size > 50) {
            SEARCH_CACHE.delete(SEARCH_CACHE.keys().next().value);
        }
        renderSearchCandidates(items);
    } catch (err) {
        if (err.name !== 'AbortError') {
            console.warn('場所検索エラー:', err);
            showSearchStatus('検索に失敗しました');
        }
    } finally {
        searchController = null;
    }
}

searchForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    searchPlaces(searchInput?.value || '');
});

searchInput?.addEventListener('input', () => {
    if (!searchInput.value.trim()) {
        hideSearchResults();
        clearSearchMarker();
    }
});

// 検索ボックス外をクリックしたら候補リストを閉じる
document.addEventListener('click', (e) => {
    if (searchForm && !searchForm.contains(e.target)) {
        hideSearchResults();
    }
});

// ===== DOM camera =====
const preview = document.getElementById('preview');
const photoBtn = document.getElementById('photoBtn');
const videoBtn = document.getElementById('videoBtn');
const togglePreviewBtn = document.getElementById('togglePreview');
const camera_area = document.getElementById('camera_area');
const mapEl = document.getElementById('map');
const controls = document.getElementById('controls');
camera_area.style.pointerEvents = "none";

// ===== 状態 =====
let mediaStream = null;
let audioStream = null;
let mediaRecorder = null;
let recordedChunks = [];
let recording = false;
let firstSnapshotPosition = null;
let snapshotCount = 0;

// ===== 共通関数 =====
const setDisplay = (el, value) => el && (el.style.display = value);
const togglePointer = (el, enable) => el && (el.style.pointerEvents = enable ? "" : "none");

// ブラウザ遷移させずに自動ダウンロード
const downloadBlob = (blob, filename) => {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    setTimeout(() => {
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
    }, 100);
};

// ===== カメラ制御（写真撮影時はマイク未起動で省電力） =====
async function startCamera() {
    try {
        mediaStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: 'environment' },
            audio: false
        });
        preview.srcObject = mediaStream;
        await preview.play().catch(() => { });
        setDisplay(preview, 'block');
        setDisplay(panel, 'none');
        setDisplay(camera_area, 'block');
        setDisplay(controls, 'flex');
        mapEl.classList.add('test');
        togglePointer(camera_area, true);
    } catch {
        alert('カメラアクセスが許可されませんでした');
    }
}

function stopCamera() {
    if (recording) stopRecording();
    mediaStream?.getTracks().forEach(track => track.stop());
    mediaStream = null;
    audioStream?.getTracks().forEach(track => track.stop());
    audioStream = null;
    preview.srcObject = null;
    setDisplay(preview, 'none');
    setDisplay(panel, 'block');
    setDisplay(camera_area, 'none');
    setDisplay(controls, 'none');
    mapEl.classList.remove('test');
    togglePointer(camera_area, false);
}

// ===== 写真撮影 =====
function displaySnapshot(blobUrl) {
    const img = document.createElement('img');
    img.src = blobUrl;
    img.alt = 'Captured Image';
    Object.assign(img.style, {
        position: 'absolute',
        width: '100px',
        height: 'auto',
        border: '2px solid white',
        borderRadius: '8px',
        zIndex: `${100 + snapshotCount}`
    });

    if (!firstSnapshotPosition) {
        const rect = mapEl.getBoundingClientRect();
        const scrollLeft = window.scrollX || document.documentElement.scrollLeft;
        const scrollTop = window.scrollY || document.documentElement.scrollTop;
        firstSnapshotPosition = {
            left: rect.right + scrollLeft - 100,
            top: rect.bottom + scrollTop + 20
        };
    }
    const offsetX = -10 * snapshotCount;
    const offsetY = 10 * snapshotCount;
    img.style.left = `${firstSnapshotPosition.left + offsetX}px`;
    img.style.top = `${firstSnapshotPosition.top + offsetY}px`;

    document.body.appendChild(img);
    snapshotCount++;

    setTimeout(() => {
        img.remove();
        URL.revokeObjectURL(blobUrl); // メモリリーク防止
        snapshotCount--;
        if (snapshotCount === 0) firstSnapshotPosition = null;
    }, 3000);
}

function capturePhoto() {
    if (!mediaStream) return alert('カメラが有効になっていません');
    if (!preview.videoWidth || !preview.videoHeight) return;

    const canvas = document.createElement('canvas');
    canvas.width = preview.videoWidth;
    canvas.height = preview.videoHeight;
    canvas.getContext('2d').drawImage(preview, 0, 0, canvas.width, canvas.height);

    canvas.toBlob(blob => {
        if (!blob) return;
        const blobUrl = URL.createObjectURL(blob);
        displaySnapshot(blobUrl);
        downloadBlob(blob, 'photo.png');
    }, 'image/png');
}

// ===== 録画（iPhone Safari MP4 / Chrome WebM 自動判定＋録音オンデマンド） =====
function getSupportedVideoMime() {
    if (typeof MediaRecorder === 'undefined') return '';
    const candidates = [
        'video/mp4;codecs=avc1,mp4a.40.2',
        'video/mp4',
        'video/webm;codecs=vp9,opus',
        'video/webm;codecs=vp8,opus',
        'video/webm'
    ];
    return candidates.find(type => MediaRecorder.isTypeSupported(type)) || '';
}

function toggleRecording() {
    if (!mediaStream) return alert('カメラが有効になっていません');
    recording ? stopRecording() : startRecording();
}

async function startRecording() {
    recordedChunks = [];
    const tracks = [...mediaStream.getVideoTracks()];

    // 録画時だけマイクを取得（拒否された場合は映像のみで継続）
    try {
        audioStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        tracks.push(...audioStream.getAudioTracks());
    } catch {
        audioStream = null;
    }

    const recordStream = new MediaStream(tracks);
    const mimeType = getSupportedVideoMime();
    const options = mimeType ? { mimeType } : undefined;

    try {
        mediaRecorder = new MediaRecorder(recordStream, options);
    } catch {
        mediaRecorder = new MediaRecorder(recordStream);
    }

    mediaRecorder.ondataavailable = e => {
        if (e.data && e.data.size > 0) recordedChunks.push(e.data);
    };
    mediaRecorder.onstop = () => {
        const finalType = mediaRecorder.mimeType || mimeType || 'video/webm';
        const ext = finalType.includes('mp4') ? 'mp4' : 'webm';
        const blob = new Blob(recordedChunks, { type: finalType });
        downloadBlob(blob, `video.${ext}`);
        recordedChunks = [];
        // 録画終了後にマイクを即解放
        audioStream?.getTracks().forEach(track => track.stop());
        audioStream = null;
    };

    mediaRecorder.start();
    recording = true;
    videoBtn.classList.add('recording');
}

function stopRecording() {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
        mediaRecorder.stop();
    }
    recording = false;
    videoBtn.classList.remove('recording');
}

// ===== イベント =====
togglePreviewBtn.addEventListener('click', async () => {
    if (!mediaStream) await startCamera();
    else stopCamera();
});

photoBtn.addEventListener('click', capturePhoto);
videoBtn.addEventListener('click', toggleRecording);
document.getElementById('videoreturn').addEventListener('click', stopCamera);