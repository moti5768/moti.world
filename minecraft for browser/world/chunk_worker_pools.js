"use strict";
import {
    getRawBlockId,
    getRawLocalState,
    packRawBlock,
    setBlockStateProp,
    hasBlockStateProp,
    getBlockLightEmissionForState
} from '../blockstate.js';
import { BIOME_CONFIG, BIOME_COUNT } from '../biomes/biomes.js';
import {
    packSparseVoxels,
    unpackSparseVoxels,
    unpackSparseLight
} from './sparse_chunk.js';

/* ======================================================
   【チャンク非同期 Web Worker プール統合管理】(world/chunk_worker_pools.js)
   - TerrainWorkerPool:    ベース地形生成 (3x3 先読み＋依存ウェイクアップ)
   - DecorationWorkerPool: 装飾(木・草花・池・ダンジョン)＋積雪専用バックグラウンドWorker
   - LightWorkerPool:      初期ライトマップ計算＋隣接4チャンク境界同期
   - MeshWorkerPool:       チャンクメッシュ並列構築＋至近順オフロード
   ====================================================== */

export function createChunkWorkerPools(deps) {
    const {
        MAX_BLOCK_IDS,
        SEA_LEVEL,
        BLOCK_TYPES,
        blockLightOpacity,
        blockMayEmitLight,
        getOpticalTables = null,
        isOpaqueBlock = null,
        isLeavesBlock = null,
        blockConfigFastArray = null,
        getLogRotationMatrixReadOnly = null,
        keyToId = null,
        MOB_TYPES = null,
        FeatureRules = null,
        getBlockEntityManager = null,
        bumpChunkEditVersion = null,
        invalidateVoxelReadCache = null,
        encodeChunkKey,
        getChunkCoord,
        getPlayerPosition,
        isChunkWithinRenderDistance,
        isChunkWithinUnloadDistance,
        isChunkWithinDataRetainDistance,
        ChunkSaveManager,
        chunkEditVersions,
        getLoadedChunks,
        getChunkLightCache,
        deleteLight = null,
        getPendingChunkUpdates,
        getChunkMesher,
        getChunkBiomeColors,
        getChunkBiome24 = null,
        getBiomePalettes,
        syncBorderLightFromNeighbors,
        requestChunkUpdateMaskByKey = null,
        enqueueChunkForBuild,
        onLightReady = null,
        farMergeChunkRadius = 3,
        fastLeafChunkRadius = 3,
        farPlantChunkRadius = 6,
        isSmoothLightingEnabled = () => true
    } = deps;

    // DecorationWorker / LightWorker から届いた疎パック配列を MeshWorker へそのままゼロコピー中継する短命キャッシュ
    const MAX_SPARSE_RELAY = 512;
    const sparseVoxelRelay = new Map();
    const sparseLightRelay = new Map();

    function putSparseRelay(map, key, typedArr) {
        if (map.has(key)) map.delete(key);
        else if (map.size >= MAX_SPARSE_RELAY) {
            map.delete(map.keys().next().value);
        }
        map.set(key, typedArr);
    }

    function invalidateSparseRelay(key) {
        sparseVoxelRelay.delete(key);
        sparseLightRelay.delete(key);
    }

    function clearSparseRelay() {
        sparseVoxelRelay.clear();
        sparseLightRelay.clear();
    }

    function pickLeastBusyWorker(workerLoads) {
        let best = 0;
        let minLoad = workerLoads[0] || 0;
        for (let i = 1; i < workerLoads.length; i++) {
            if (workerLoads[i] < minLoad) {
                minLoad = workerLoads[i];
                best = i;
            }
        }
        return best;
    }

    // 論理コア数に応じた適正Worker配分（総Worker数がコア数を超過してメインスレッドのフレームタイムを圧迫するのを防止）
    const _hwCores = Math.max(2, (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 4);
    const WORKER_COUNTS = _hwCores >= 12
        ? { terrain: 3, light: 2, mesh: 3 }
        : (_hwCores >= 8
            ? { terrain: 2, light: 2, mesh: 2 }
            : (_hwCores >= 6
                ? { terrain: 2, light: 1, mesh: 2 }
                : { terrain: 1, light: 1, mesh: 1 }));

    // ------------------------------------------------------
    // 1. 基本地形生成 Web Worker プール（ゼロコピー転送・自動フォールバック）
    // ------------------------------------------------------
    const TerrainWorkerPool = (() => {
        const workers = [];
        const workerLoads = [];
        const inFlight = new Set();
        const pendingMap = new Map(); // key -> { key, cx, cz, isPrimary }
        const MAX_INFLIGHT_PER_WORKER = 3;
        const MAX_PENDING_QUEUE = 512;
        let generation = 0;
        let initialized = false;
        let available = false;
        let hasCenter = false;
        let centerCx = 0;
        let centerCz = 0;
        let maxRetainR2 = 0;
        let prewarmWaitSet = null;
        let prewarmTotal = 0;
        let prewarmDone = 0;
        let prewarmOnProgress = null;
        let prewarmResolve = null;

        function buildInitPayload(seed, dimension = "overworld", worldType = "default") {
            const biomes = [];
            for (let i = 0; i < BIOME_COUNT; i++) {
                const b = BIOME_CONFIG[i];
                biomes.push({
                    id: b.id,
                    topBlock: b.topBlock,
                    fillerBlock: b.fillerBlock,
                    minHeight: b.minHeight,
                    maxHeight: b.maxHeight,
                    baseHeight: b.baseHeight,
                    heightVariation: b.heightVariation,
                    noiseScale: b.noiseScale
                });
            }
            return {
                type: "init",
                gen: generation,
                seed: seed >>> 0,
                dimension,
                worldType,
                seaLevel: SEA_LEVEL,
                biomes,
                blockIds: {
                    SKY: BLOCK_TYPES.SKY,
                    STONE: BLOCK_TYPES.STONE,
                    DIRT: BLOCK_TYPES.DIRT,
                    GRASS: BLOCK_TYPES.GRASS,
                    SAND: BLOCK_TYPES.SAND,
                    SANDSTONE: BLOCK_TYPES.SANDSTONE,
                    WATER: BLOCK_TYPES.WATER,
                    LAVA: BLOCK_TYPES.LAVA,
                    BEDROCK: BLOCK_TYPES.BEDROCK,
                    SNOW: BLOCK_TYPES.SNOW,
                    GRAVEL: BLOCK_TYPES.GRAVEL,
                    GRANITE: BLOCK_TYPES.GRANITE,
                    DIORITE: BLOCK_TYPES.DIORITE,
                    ANDESITE: BLOCK_TYPES.ANDESITE,
                    COAL_ORE: BLOCK_TYPES.COAL_ORE,
                    IRON_ORE: BLOCK_TYPES.IRON_ORE,
                    GOLD_ORE: BLOCK_TYPES.GOLD_ORE,
                    REDSTONE_ORE: BLOCK_TYPES.REDSTONE_ORE,
                    DIAMOND_ORE: BLOCK_TYPES.DIAMOND_ORE,
                    LAPIS_ORE: BLOCK_TYPES.LAPIS_ORE,
                    EMERALD_ORE: BLOCK_TYPES.EMERALD_ORE,
                    NETHERRACK: BLOCK_TYPES.NETHERRACK,
                    SOUL_SAND: BLOCK_TYPES.SOUL_SAND,
                    NETHER_BRICK: BLOCK_TYPES.NETHER_BRICK,
                    GLOWSTONE: BLOCK_TYPES.GLOWSTONE,
                    END_STONE: BLOCK_TYPES.END_STONE,
                    OBSIDIAN: BLOCK_TYPES.OBSIDIAN
                }
            };
        }

        function finishPrewarm() {
            const resolveFn = prewarmResolve;
            prewarmWaitSet = null;
            prewarmTotal = 0;
            prewarmDone = 0;
            prewarmOnProgress = null;
            prewarmResolve = null;
            if (typeof resolveFn === "function") resolveFn();
        }

        function isAlreadyReady(key) {
            return (
                ChunkSaveManager.modifiedChunks.has(key) ||
                (ChunkSaveManager.sparseVoxelArchive && ChunkSaveManager.sparseVoxelArchive.has(key)) ||
                ChunkSaveManager.workerBaseCache.has(key) ||
                DecorationWorkerPool.hasBase(key)
            );
        }

        function pumpQueue() {
            if (!available || pendingMap.size === 0) return;
            const maxInFlight = Math.max(2, workers.length * MAX_INFLIGHT_PER_WORKER);

            while (inFlight.size < maxInFlight && pendingMap.size > 0) {
                let bestKey = undefined;
                let bestItem = null;
                let bestScore = Infinity;

                for (const [k, item] of pendingMap.entries()) {
                    if (inFlight.has(k) || isAlreadyReady(k)) {
                        pendingMap.delete(k);
                        continue;
                    }
                    if (hasCenter) {
                        const dx = item.cx - centerCx;
                        const dz = item.cz - centerCz;
                        const d2 = dx * dx + dz * dz;
                        if (d2 > maxRetainR2) {
                            pendingMap.delete(k);
                            continue;
                        }
                        const score = item.isPrimary ? (d2 * 0.85) : d2;
                        if (score < bestScore) {
                            bestScore = score;
                            bestKey = k;
                            bestItem = item;
                        }
                    } else {
                        bestKey = k;
                        bestItem = item;
                        break;
                    }
                }

                if (bestItem === null) break;
                pendingMap.delete(bestKey);
                inFlight.add(bestKey);
                const wIdx = pickLeastBusyWorker(workerLoads);
                workerLoads[wIdx]++;
                workers[wIdx].postMessage({
                    type: "generate",
                    gen: generation,
                    key: bestItem.key,
                    cx: bestItem.cx,
                    cz: bestItem.cz,
                    isPrimary: bestItem.isPrimary
                });
            }
        }

        function onWorkerMessage(e, wIdx) {
            const msg = e.data;
            if (!msg || msg.gen !== generation) return;
            if (workerLoads[wIdx] > 0) workerLoads[wIdx]--;
            if (msg.type === "cancelled") {
                inFlight.delete(msg.key);
                if (prewarmWaitSet && prewarmWaitSet.delete(msg.key)) {
                    prewarmDone++;
                    if (typeof prewarmOnProgress === "function") prewarmOnProgress(prewarmDone, prewarmTotal);
                    if (prewarmWaitSet.size === 0) finishPrewarm();
                }
                pumpQueue();
                return;
            }
            if (msg.type !== "chunk") return;

            const key = msg.key;
            inFlight.delete(key);

            // 初期ローディング(prewarmSpawnChunks)用の並列ベース地形生成
            if (prewarmWaitSet && prewarmWaitSet.has(key)) {
                if (msg.biome24Buffer && ChunkSaveManager.workerBiomeAreaCache) {
                    ChunkSaveManager.workerBiomeAreaCache.set(key, new Uint8Array(msg.biome24Buffer));
                }
                if (!ChunkSaveManager.modifiedChunks.has(key) && !ChunkSaveManager.playerModifiedKeys.has(key)) {
                    ChunkSaveManager.workerBaseCache.set(key, new Uint16Array(msg.buffer));
                }
                prewarmWaitSet.delete(key);
                prewarmDone++;
                if (typeof prewarmOnProgress === "function") prewarmOnProgress(prewarmDone, prewarmTotal);
                if (prewarmWaitSet.size === 0) finishPrewarm();
                return;
            }

            const pPos = getPlayerPosition();
            const pCx = getChunkCoord(pPos.x);
            const pCz = getChunkCoord(pPos.z);

            if (!isChunkWithinDataRetainDistance(msg.cx, msg.cz, pCx, pCz)) {
                pumpQueue();
                return;
            }
            let biome24ForDeco = null;
            if (msg.biome24Buffer) {
                const b24 = new Uint8Array(msg.biome24Buffer);
                if (ChunkSaveManager.workerBiomeAreaCache) {
                    ChunkSaveManager.workerBiomeAreaCache.set(key, b24);
                }
                if (DecorationWorkerPool.isAvailable()) {
                    biome24ForDeco = new Uint8Array(b24).buffer;
                }
            }

            // 上書き禁止ガード: 待機中に同期生成・プレイヤー編集されたチャンクは既存データを絶対優先
            if (!ChunkSaveManager.modifiedChunks.has(key) && !ChunkSaveManager.playerModifiedKeys.has(key)) {
                if (DecorationWorkerPool.isAvailable()) {
                    DecorationWorkerPool.ingestBase(msg.cx, msg.cz, key, msg.buffer, biome24ForDeco, !!msg.isSparse);
                } else {
                    ChunkSaveManager.workerBaseCache.set(key, new Uint16Array(msg.buffer));
                }
            }

            // Java Edition 準拠の 5x5 依存ウェイクアップ: 3x3 Features 完了待ちの描画範囲内チャンクを漏れなく再投入
            const loadedChunks = getLoadedChunks();
            const chunkLightCache = getChunkLightCache();
            for (let dx = -2; dx <= 2; dx++) {
                for (let dz = -2; dz <= 2; dz++) {
                    const ncx = msg.cx + dx;
                    const ncz = msg.cz + dz;
                    if (!isChunkWithinRenderDistance(ncx, ncz, pCx, pCz)) continue;
                    const nKey = encodeChunkKey(ncx, ncz);
                    if (
                        loadedChunks.has(nKey) ||
                        chunkLightCache.has(nKey) ||
                        DecorationWorkerPool.isPending(nKey) ||
                        LightWorkerPool.isPending(nKey) ||
                        MeshWorkerPool.isPending(nKey)
                    ) continue;
                    if (ChunkSaveManager.decoratedChunks.has(nKey) || TerrainWorkerPool.isAreaBaseReady(ncx, ncz)) {
                        enqueueChunkForBuild(nKey);
                    }
                }
            }

            pumpQueue();
        }

        function ensureWorkers() {
            if (initialized) return;
            initialized = true;
            if (typeof Worker === "undefined") return;

            const count = WORKER_COUNTS.terrain;
            try {
                for (let i = 0; i < count; i++) {
                    const w = new Worker("./terrain_worker.js", { type: "module" });
                    const wIdx = i;
                    w.onmessage = (e) => onWorkerMessage(e, wIdx);
                    w.onerror = (err) => {
                        console.warn("[TerrainWorker] エラー発生のため同期フォールバックへ切替:", err.message || err);
                        available = false;
                        inFlight.clear();
                        pendingMap.clear();
                        finishPrewarm();
                    };
                    workers.push(w);
                    workerLoads.push(0);
                }
                available = workers.length > 0;
            } catch (err) {
                console.warn("[TerrainWorker] 初期化スキップ（同期生成を使用）:", err);
                available = false;
            }
        }

        function enqueueOne(cx, cz, isPrimary) {
            const key = encodeChunkKey(cx, cz);
            if (inFlight.has(key) || isAlreadyReady(key)) {
                return false;
            }
            const existing = pendingMap.get(key);
            if (existing) {
                if (isPrimary) existing.isPrimary = true;
                return false;
            }
            if (pendingMap.size >= MAX_PENDING_QUEUE) {
                return false;
            }
            pendingMap.set(key, { key, cx: cx | 0, cz: cz | 0, isPrimary: !!isPrimary });
            return true;
        }

        return {
            reset(seed, dimension = "overworld", worldType = "default") {
                generation++;
                inFlight.clear();
                pendingMap.clear();
                workerLoads.fill(0);
                hasCenter = false;
                finishPrewarm();
                ChunkSaveManager.workerBaseCache.clear();
                if (ChunkSaveManager.workerBiomeAreaCache) {
                    ChunkSaveManager.workerBiomeAreaCache.clear();
                }
                ensureWorkers();
                if (!available) return;
                const payload = buildInitPayload(seed, dimension, worldType);
                for (let i = 0; i < workers.length; i++) {
                    workers[i].postMessage(payload);
                }
            },

            isAvailable() {
                return available;
            },

            prewarmBaseChunks(coords, onProgress = null) {
                if (!available || !Array.isArray(coords) || coords.length === 0) {
                    return Promise.resolve();
                }
                const targets = [];
                for (let i = 0; i < coords.length; i++) {
                    const cx = coords[i].cx | 0;
                    const cz = coords[i].cz | 0;
                    const key = encodeChunkKey(cx, cz);
                    if (inFlight.has(key) || isAlreadyReady(key)) continue;
                    targets.push({ key, cx, cz });
                }
                if (targets.length === 0) return Promise.resolve();

                return new Promise((resolve) => {
                    const myGen = generation;
                    prewarmWaitSet = new Set();
                    prewarmTotal = targets.length;
                    prewarmDone = 0;
                    prewarmOnProgress = onProgress;
                    prewarmResolve = resolve;

                    for (let i = 0; i < targets.length; i++) {
                        const t = targets[i];
                        prewarmWaitSet.add(t.key);
                        inFlight.add(t.key);
                        const wIdx = pickLeastBusyWorker(workerLoads);
                        workerLoads[wIdx]++;
                        workers[wIdx].postMessage({
                            type: "generate",
                            gen: myGen,
                            key: t.key,
                            cx: t.cx,
                            cz: t.cz,
                            isPrimary: true
                        });
                    }
                });
            },

            updateCenter(pCx, pCz, renderDist) {
                if (!available) return;
                centerCx = pCx | 0;
                centerCz = pCz | 0;
                const maxR = Math.max(renderDist + 3.5, 8.5);
                maxRetainR2 = maxR * maxR;
                hasCenter = true;
                const msg = { type: "center", gen: generation, pCx: centerCx, pCz: centerCz, maxRetainR2 };
                for (let i = 0; i < workers.length; i++) {
                    workers[i].postMessage(msg);
                }
                pumpQueue();
            },

            get pendingCount() {
                return inFlight.size + pendingMap.size;
            },

            request(cx, cz) {
                if (!available) return false;
                enqueueOne(cx, cz, true);
                for (let dx = -1; dx <= 1; dx++) {
                    for (let dz = -1; dz <= 1; dz++) {
                        if (dx === 0 && dz === 0) continue;
                        enqueueOne(cx + dx, cz + dz, false);
                    }
                }
                pumpQueue();
                return true;
            },

            isAreaBaseReady(cx, cz) {
                for (let dx = -1; dx <= 1; dx++) {
                    for (let dz = -1; dz <= 1; dz++) {
                        const k = encodeChunkKey(cx + dx, cz + dz);
                        if (
                            !ChunkSaveManager.modifiedChunks.has(k) &&
                            !(ChunkSaveManager.sparseVoxelArchive && ChunkSaveManager.sparseVoxelArchive.has(k)) &&
                            !ChunkSaveManager.workerBaseCache.has(k) &&
                            !DecorationWorkerPool.hasBase(k)
                        ) {
                            return false;
                        }
                    }
                }
                return true;
            }
        };
    })();

    // ------------------------------------------------------
    // 2. 新規チャンク初期ライト計算 Web Worker プール
    // ------------------------------------------------------
    const LightWorkerPool = (() => {
        const workers = [];
        const workerLoads = [];
        const inFlight = new Map(); // key -> { forceRecompute, editVer }
        const _workerLightDirtySet = new Map();
        let generation = 0;
        let reqSeq = 0;
        let initialized = false;
        let available = false;
        let lastSentOpticalVer = -1;

        function buildOpticalTables() {
            if (typeof getOpticalTables === "function") {
                return getOpticalTables();
            }
            const opacityByRaw = new Uint8Array(65536);
            const emissionByRaw = new Uint8Array(65536);
            for (let raw = 1; raw < 65536; raw++) {
                const id = getRawBlockId(raw) | 0;
                if (id <= 0 || id >= MAX_BLOCK_IDS) continue;
                opacityByRaw[raw] = blockLightOpacity[id];
                if (blockMayEmitLight[id] !== 0) {
                    emissionByRaw[raw] = getBlockLightEmissionForState(id, getRawLocalState(raw)) & 15;
                }
            }
            return { opacityByRaw, emissionByRaw };
        }

        function onWorkerMessage(e, wIdx) {
            const msg = e.data;
            if (!msg || msg.gen !== generation) return;
            if (workerLoads[wIdx] > 0) workerLoads[wIdx]--;
            if (msg.type === "cancelled") {
                inFlight.delete(msg.key);
                return;
            }
            if (msg.type !== "light") return;

            const key = msg.key;
            const job = inFlight.get(key);
            inFlight.delete(key);

            const chunkLightCache = getChunkLightCache();
            const loadedChunks = getLoadedChunks();
            const pendingChunkUpdates = getPendingChunkUpdates();

            const forceRecompute = !!(job && job.forceRecompute);
            // 計算中に越境デコレーションや編集が入っていた場合は破棄し、取りこぼさないよう再投入
            if (job && job.editVer !== (chunkEditVersions.get(key) || 0)) {
                const pPos0 = getPlayerPosition();
                if (pPos0) {
                    const pCx0 = getChunkCoord(pPos0.x);
                    const pCz0 = getChunkCoord(pPos0.z);
                    if (!loadedChunks.has(key) && isChunkWithinRenderDistance(msg.cx, msg.cz, pCx0, pCz0)) {
                        enqueueChunkForBuild(key);
                    } else if (loadedChunks.has(key)) {
                        const dInfo = ChunkSaveManager.chunkUpdateInfo.get(key);
                        if (forceRecompute || (dInfo && dInfo.needsRebuild)) pendingChunkUpdates.add(key);
                    }
                }
                return;
            }
            if (!forceRecompute && chunkLightCache.has(key)) return;

            const pPos = getPlayerPosition();
            const pCx = getChunkCoord(pPos.x);
            const pCz = getChunkCoord(pPos.z);
            if (!isChunkWithinDataRetainDistance(msg.cx, msg.cz, pCx, pCz)) {
                return;
            }

            const voxelData = ChunkSaveManager.modifiedChunks.get(key);
            if (!voxelData) return;

            // ライト計算中に隣接チャンクから木などが越境書き込みされた場合は古いライトを破棄して再計算
            const dirtyInfo = ChunkSaveManager.chunkUpdateInfo.get(key);
            if (dirtyInfo && dirtyInfo.needsRebuild) {
                dirtyInfo.needsRebuild = false;
                if (!LightWorkerPool.request(msg.cx, msg.cz, voxelData, forceRecompute)) {
                    if (loadedChunks.has(key)) pendingChunkUpdates.add(key);
                    else enqueueChunkForBuild(key);
                }
                return;
            }

            const rawLight = new Uint8Array(msg.buffer);
            const lightData = msg.isSparse ? unpackSparseLight(rawLight) : rawLight;
            chunkLightCache.set(key, lightData);

            // 隣接4チャンクと双方向境界同期し、影響セクションが少数なら該当セクションだけ差分更新する
            _workerLightDirtySet.clear();
            syncBorderLightFromNeighbors(key, voxelData, _workerLightDirtySet);
            if (msg.isSparse && !_workerLightDirtySet.has(key)) {
                putSparseRelay(sparseLightRelay, key, rawLight);
            } else {
                sparseLightRelay.delete(key);
            }
            for (const [dKey, dMask] of _workerLightDirtySet.entries()) {
                if (dKey === key || !loadedChunks.has(dKey)) continue;
                if (MeshWorkerPool.isPending(dKey)) continue;

                const nChunk = loadedChunks.get(dKey);
                if (
                    typeof requestChunkUpdateMaskByKey === "function" &&
                    nChunk &&
                    !nChunk.userData.mergedFar &&
                    dMask !== 0 &&
                    dMask !== 0xFFFF
                ) {
                    let bitCount = 0;
                    let m = dMask;
                    while (m) {
                        m &= (m - 1);
                        bitCount++;
                    }
                    if (bitCount <= 2) {
                        requestChunkUpdateMaskByKey(dKey, dMask);
                        continue;
                    }
                }
                pendingChunkUpdates.add(dKey);
            }
            _workerLightDirtySet.clear();

            if (typeof onLightReady === "function") {
                onLightReady(msg.cx, msg.cz);
            }
            if (loadedChunks.has(key)) {
                if (
                    !MeshWorkerPool.isAvailable() ||
                    !MeshWorkerPool.hasCapacity() ||
                    MeshWorkerPool.isPending(key) ||
                    !MeshWorkerPool.request(msg.cx, msg.cz, voxelData, lightData, true)
                ) {
                    pendingChunkUpdates.add(key);
                }
            } else if (isChunkWithinRenderDistance(msg.cx, msg.cz, pCx, pCz)) {
                let canMeshNow = MeshWorkerPool.isAvailable() && MeshWorkerPool.hasCapacity() && !MeshWorkerPool.isPending(key);
                if (canMeshNow) {
                    const dcx = msg.cx - pCx;
                    const dcz = msg.cz - pCz;
                    if ((dcx * dcx + dcz * dcz) <= (farMergeChunkRadius * farMergeChunkRadius)) {
                        const nCoords = [
                            [msg.cx + 1, msg.cz], [msg.cx - 1, msg.cz],
                            [msg.cx, msg.cz + 1], [msg.cx, msg.cz - 1]
                        ];
                        for (let ni = 0; ni < 4; ni++) {
                            const ncx = nCoords[ni][0];
                            const ncz = nCoords[ni][1];
                            if (!isChunkWithinRenderDistance(ncx, ncz, pCx, pCz)) continue;
                            const nKey = encodeChunkKey(ncx, ncz);
                            if (!chunkLightCache.has(nKey) || LightWorkerPool.isPending(nKey)) {
                                canMeshNow = false;
                                break;
                            }
                        }
                    }
                }
                if (!canMeshNow || !MeshWorkerPool.request(msg.cx, msg.cz, voxelData, lightData, false)) {
                    enqueueChunkForBuild(key);
                }
            }
        }

        function ensureWorkers() {
            if (initialized) return;
            initialized = true;
            if (typeof Worker === "undefined") return;

            const count = WORKER_COUNTS.light;
            try {
                for (let i = 0; i < count; i++) {
                    const w = new Worker("./world/light_worker.js", { type: "module" });
                    const wIdx = i;
                    w.onmessage = (e) => onWorkerMessage(e, wIdx);
                    w.onerror = (err) => {
                        console.warn("[LightWorker] エラー発生のため同期フォールバックへ切替:", err.message || err);
                        available = false;
                        inFlight.clear();
                    };
                    workers.push(w);
                    workerLoads.push(0);
                }
                available = workers.length > 0;
            } catch (err) {
                console.warn("[LightWorker] 初期化スキップ（同期計算を使用）:", err);
                available = false;
            }
        }

        return {
            reset() {
                generation++;
                inFlight.clear();
                workerLoads.fill(0);
                sparseLightRelay.clear();
                ensureWorkers();
                if (!available) return;

                const { opacityByRaw, emissionByRaw, version } = buildOpticalTables();
                const curVer = Number.isInteger(version) ? version : -1;
                if (lastSentOpticalVer >= 0 && curVer === lastSentOpticalVer) {
                    const resetMsg = { type: "resetGen", gen: generation };
                    for (let i = 0; i < workers.length; i++) {
                        workers[i].postMessage(resetMsg);
                    }
                    return;
                }
                lastSentOpticalVer = curVer;
                for (let i = 0; i < workers.length; i++) {
                    const opCopy = new Uint8Array(opacityByRaw);
                    const emCopy = new Uint8Array(emissionByRaw);
                    workers[i].postMessage(
                        { type: "init", gen: generation, opacityByRaw: opCopy.buffer, emissionByRaw: emCopy.buffer },
                        [opCopy.buffer, emCopy.buffer]
                    );
                }
            },

            updateCenter(pCx, pCz, renderDist) {
                if (!available) return;
                const maxR = Math.max(renderDist + 3.0, 6.0);
                const msg = { type: "center", gen: generation, pCx: pCx | 0, pCz: pCz | 0, maxRetainR2: maxR * maxR };
                for (let i = 0; i < workers.length; i++) {
                    workers[i].postMessage(msg);
                }
            },

            isAvailable() {
                return available;
            },

            hasCapacity() {
                return available && inFlight.size < 64;
            },

            isPending(key) {
                return inFlight.has(key);
            },

            get pendingCount() {
                return inFlight.size;
            },

            request(cx, cz, voxelData, forceRecompute = false, prepackedSparse = null) {
                if (!available || !voxelData) return false;
                const key = encodeChunkKey(cx, cz);
                const chunkLightCache = getChunkLightCache();
                if (inFlight.has(key)) return false;
                if (!forceRecompute && chunkLightCache.has(key)) return false;
                if (inFlight.size >= 64) return false;

                const dirtyInfo = ChunkSaveManager.chunkUpdateInfo.get(key);
                if (dirtyInfo) dirtyInfo.needsRebuild = false;

                inFlight.set(key, {
                    forceRecompute: !!forceRecompute,
                    editVer: chunkEditVersions.get(key) || 0
                });
                const cachedSparse = prepackedSparse || (!forceRecompute ? sparseVoxelRelay.get(key) : null);
                const packedVox = cachedSparse ? new Uint16Array(cachedSparse) : packSparseVoxels(voxelData);
                const wIdx = pickLeastBusyWorker(workerLoads);
                workerLoads[wIdx]++;
                workers[wIdx].postMessage(
                    { type: "compute", gen: generation, reqId: ++reqSeq, key, cx, cz, isSparse: true, voxelBuffer: packedVox.buffer },
                    [packedVox.buffer]
                );
                return true;
            }
        };
    })();

    // ------------------------------------------------------
    // 3. 新規チャンク メッシュ生成 Web Worker プール
    // ------------------------------------------------------
    const MeshWorkerPool = (() => {
        const workers = [];
        const workerLoads = [];
        const inFlight = new Map(); // key -> { isRebuild, editVer }
        const readyQueue = [];
        const readyKeys = new Set();
        let generation = 0;
        let initialized = false;
        let available = false;
        let lastInitTemplateVer = -1;

        function onWorkerMessage(e, wIdx) {
            const msg = e.data;
            if (!msg || msg.gen !== generation) return;
            if (workerLoads[wIdx] > 0) workerLoads[wIdx]--;
            if (msg.type === "cancelled") {
                inFlight.delete(msg.key);
                return;
            }
            if (msg.type !== "mesh") return;

            const key = msg.key;
            const job = inFlight.get(key);
            inFlight.delete(key);

            const isRebuild = !!(job && job.isRebuild);
            const editVer = job ? job.editVer : 0;
            if (editVer !== (chunkEditVersions.get(key) || 0)) {
                const loadedChunks0 = getLoadedChunks();
                const pPos0 = getPlayerPosition();
                if (pPos0) {
                    const pCx0 = getChunkCoord(pPos0.x);
                    const pCz0 = getChunkCoord(pPos0.z);
                    if (!loadedChunks0.has(key) && isChunkWithinRenderDistance(msg.cx, msg.cz, pCx0, pCz0)) {
                        enqueueChunkForBuild(key);
                    } else if (loadedChunks0.has(key)) {
                        const dInfo = ChunkSaveManager.chunkUpdateInfo.get(key);
                        if (isRebuild || (dInfo && dInfo.needsRebuild)) getPendingChunkUpdates().add(key);
                    }
                }
                return;
            }
            if (readyKeys.has(key)) return;

            const loadedChunks = getLoadedChunks();
            const pPos = getPlayerPosition();
            const pCx = getChunkCoord(pPos.x);
            const pCz = getChunkCoord(pPos.z);
            if (isRebuild) {
                if (!loadedChunks.has(key) || !isChunkWithinUnloadDistance(msg.cx, msg.cz, pCx, pCz)) return;
            } else {
                if (loadedChunks.has(key) || !isChunkWithinRenderDistance(msg.cx, msg.cz, pCx, pCz)) return;
            }

            msg.isRebuild = isRebuild;
            msg.editVer = editVer;
            readyKeys.add(key);
            readyQueue.push(msg);
        }

        function ensureWorkers() {
            if (initialized) return;
            initialized = true;
            if (typeof Worker === "undefined") return;

            const count = WORKER_COUNTS.mesh;
            try {
                for (let i = 0; i < count; i++) {
                    const w = new Worker("./world/mesh_worker.js", { type: "module" });
                    const wIdx = i;
                    w.onmessage = (e) => onWorkerMessage(e, wIdx);
                    w.onerror = (err) => {
                        console.warn("[MeshWorker] エラー発生のため同期メッシュ生成へフォールバック:", err.message || err);
                        available = false;
                        inFlight.clear();
                        readyQueue.length = 0;
                        readyKeys.clear();
                    };
                    workers.push(w);
                    workerLoads.push(0);
                }
                available = workers.length > 0;
            } catch (err) {
                console.warn("[MeshWorker] 初期化スキップ（同期メッシュ生成を使用）:", err);
                available = false;
            }
        }

        function postInitToWorkers() {
            if (!available) return;
            const ChunkMesher = getChunkMesher();
            const palettes = getBiomePalettes();
            const initData = ChunkMesher.buildWorkerInitData(
                MAX_BLOCK_IDS,
                palettes.grass,
                palettes.foliage,
                palettes.water
            );
            for (let i = 0; i < workers.length; i++) {
                const cLight = new Float32Array(initData.lightLevelFactors);
                const cGrass = new Uint8Array(initData.grassPalette);
                const cFol = new Uint8Array(initData.foliagePalette);
                const cWater = new Uint8Array(initData.waterPalette);
                const cRawId = new Uint16Array(initData.rawToBlockId);
                const cRawFl = new Uint8Array(initData.rawFlags);
                const cAoBits = new Uint8Array(initData.rawAOBits);
                const cStyle = new Uint16Array(initData.rawToCubeStyle);
                const cSnowL = new Uint8Array(initData.rawToSnowLayers);
                const cCrossMat = new Uint16Array(initData.rawToCrossMat);
                const cFace = new Uint16Array(initData.styleFaceMats);
                const cLeaf = new Uint16Array(initData.styleLeafCoreMats);
                const cBiome = new Uint8Array(initData.matBiomeMode);
                const cTrans = new Uint8Array(initData.matIsTranslucent);
                const cCutout = new Uint8Array(initData.matIsCutout);
                const cGroupMat = new Uint16Array(initData.matGroupMatId);
                const cAtlasInfo = new Uint8Array(initData.matAtlasInfo);
                const cRawBaked = new Uint16Array(initData.rawToBakedModel);
                const cRawConn = new Uint8Array(initData.rawConnectMask);
                let cConnBakedBuf = null;

                const transferList = [
                    cLight.buffer, cGrass.buffer, cFol.buffer, cWater.buffer,
                    cRawId.buffer, cRawFl.buffer, cAoBits.buffer, cStyle.buffer, cSnowL.buffer, cCrossMat.buffer,
                    cFace.buffer, cLeaf.buffer, cBiome.buffer, cTrans.buffer, cCutout.buffer,
                    cGroupMat.buffer, cAtlasInfo.buffer, cRawBaked.buffer, cRawConn.buffer
                ];
                if (initData.connectBakedModels) {
                    const cb = new Uint16Array(initData.connectBakedModels);
                    cConnBakedBuf = cb.buffer;
                    transferList.push(cConnBakedBuf);
                }
                let cCrossPosBuf = null;
                let cCrossUvBuf = null;
                let cCrossIdxBuf = null;
                if (initData.crossTemplatePos && initData.crossTemplateUv && initData.crossTemplateIdx) {
                    const cp = new Float32Array(initData.crossTemplatePos);
                    const cu = new Float32Array(initData.crossTemplateUv);
                    const ci = new Uint16Array(initData.crossTemplateIdx);
                    cCrossPosBuf = cp.buffer;
                    cCrossUvBuf = cu.buffer;
                    cCrossIdxBuf = ci.buffer;
                    transferList.push(cCrossPosBuf, cCrossUvBuf, cCrossIdxBuf);
                }

                let cBakedModelMetaBuf = null;
                let cBakedGroupMetaBuf = null;
                let cBakedPosBuf = null;
                let cBakedUvBuf = null;
                let cBakedIdxBuf = null;
                if (initData.bakedModelMeta && initData.bakedGroupMeta && initData.bakedPos && initData.bakedUv && initData.bakedIdx) {
                    const bm = new Int32Array(initData.bakedModelMeta);
                    const bg = new Int32Array(initData.bakedGroupMeta);
                    const bp = new Float32Array(initData.bakedPos);
                    const bu = new Float32Array(initData.bakedUv);
                    const bi = new Uint16Array(initData.bakedIdx);
                    cBakedModelMetaBuf = bm.buffer;
                    cBakedGroupMetaBuf = bg.buffer;
                    cBakedPosBuf = bp.buffer;
                    cBakedUvBuf = bu.buffer;
                    cBakedIdxBuf = bi.buffer;
                    transferList.push(cBakedModelMetaBuf, cBakedGroupMetaBuf, cBakedPosBuf, cBakedUvBuf, cBakedIdxBuf);
                }

                workers[i].postMessage(
                    {
                        type: "init",
                        gen: generation,
                        bedrockLevel: initData.bedrockLevel,
                        lightLevelFactors: cLight.buffer,
                        grassPalette: cGrass.buffer,
                        foliagePalette: cFol.buffer,
                        waterPalette: cWater.buffer,
                        rawToBlockId: cRawId.buffer,
                        rawFlags: cRawFl.buffer,
                        rawAOBits: cAoBits.buffer,
                        rawToCubeStyle: cStyle.buffer,
                        rawToSnowLayers: cSnowL.buffer,
                        rawToCrossMat: cCrossMat.buffer,
                        crossTemplatePos: cCrossPosBuf,
                        crossTemplateUv: cCrossUvBuf,
                        crossTemplateIdx: cCrossIdxBuf,
                        snowMatId: initData.snowMatId | 0,
                        styleFaceMats: cFace.buffer,
                        styleLeafCoreMats: cLeaf.buffer,
                        matBiomeMode: cBiome.buffer,
                        matIsTranslucent: cTrans.buffer,
                        matIsCutout: cCutout.buffer,
                        matGroupMatId: cGroupMat.buffer,
                        matAtlasInfo: cAtlasInfo.buffer,
                        rawToBakedModel: cRawBaked.buffer,
                        bakedModelMeta: cBakedModelMetaBuf,
                        bakedGroupMeta: cBakedGroupMetaBuf,
                        bakedPos: cBakedPosBuf,
                        bakedUv: cBakedUvBuf,
                        bakedIdx: cBakedIdxBuf,
                        rawConnectMask: cRawConn.buffer,
                        connectBakedModels: cConnBakedBuf
                    },
                    transferList
                );
            }
        }

        return {
            reset() {
                generation++;
                inFlight.clear();
                workerLoads.fill(0);
                readyQueue.length = 0;
                readyKeys.clear();
                clearSparseRelay();
                ensureWorkers();
                if (!available) return;

                const ChunkMesher = getChunkMesher();
                const curVer = (ChunkMesher && typeof ChunkMesher.getTemplateVersion === "function")
                    ? ChunkMesher.getTemplateVersion()
                    : -1;
                if (lastInitTemplateVer >= 0 && curVer === lastInitTemplateVer) {
                    const resetMsg = { type: "resetGen", gen: generation };
                    for (let i = 0; i < workers.length; i++) {
                        workers[i].postMessage(resetMsg);
                    }
                    return;
                }
                postInitToWorkers();
                lastInitTemplateVer = curVer;
            },

            updateCenter(pCx, pCz, renderDist) {
                if (!available) return;
                const maxR = renderDist > 0 ? (renderDist + 1.5) : 0.5;
                const maxR2 = maxR * maxR;
                const msg = { type: "center", gen: generation, pCx: pCx | 0, pCz: pCz | 0, maxUnloadR2: maxR2 };
                for (let i = 0; i < workers.length; i++) {
                    workers[i].postMessage(msg);
                }
                for (let i = readyQueue.length - 1; i >= 0; i--) {
                    const m = readyQueue[i];
                    const dx = m.cx - pCx;
                    const dz = m.cz - pCz;
                    if ((dx * dx + dz * dz) > maxR2) {
                        readyKeys.delete(m.key);
                        readyQueue[i] = readyQueue[readyQueue.length - 1];
                        readyQueue.pop();
                    }
                }
            },

            isAvailable() {
                return available;
            },

            hasCapacity() {
                return available && inFlight.size < 48;
            },

            isPending(key) {
                return inFlight.has(key) || readyKeys.has(key);
            },

            get pendingCount() {
                return inFlight.size + readyQueue.length;
            },

            get readyCount() {
                return readyQueue.length;
            },

            shiftReady(pCx, pCz, lookX = 0, lookZ = 0) {
                const len = readyQueue.length;
                if (len === 0) return null;
                let bestIdx = 0;
                if (len > 1 && Number.isFinite(pCx)) {
                    const hasLook = (lookX !== 0 || lookZ !== 0);
                    let bestScore = Infinity;
                    for (let i = 0; i < len; i++) {
                        const m = readyQueue[i];
                        const dx = m.cx - pCx;
                        const dz = m.cz - pCz;
                        const d2 = dx * dx + dz * dz;
                        let score = d2;
                        if (d2 <= 4) {
                            score = d2 * 0.1;
                        } else if (hasLook) {
                            const dot = (dx * lookX + dz * lookZ) / Math.sqrt(d2);
                            score = d2 * (dot >= 0 ? (1.0 - 0.55 * dot) : (1.0 - 1.2 * dot));
                        }
                        // 表示中チャンクのライト同期・境界再構築を新規チャンクより最優先で反映
                        if (m.isRebuild) {
                            score *= 0.25;
                        }
                        if (score < bestScore) {
                            bestScore = score;
                            bestIdx = i;
                        }
                    }
                }
                const msg = readyQueue[bestIdx];
                readyQueue[bestIdx] = readyQueue[len - 1];
                readyQueue.pop();
                readyKeys.delete(msg.key);
                return msg;
            },

            request(cx, cz, voxelData, lightMap, isRebuild = false) {
                if (!available || !voxelData || !lightMap) return false;
                const key = encodeChunkKey(cx, cz);
                const loadedChunks = getLoadedChunks();
                if (inFlight.has(key) || readyKeys.has(key)) return false;
                if (!isRebuild && loadedChunks.has(key)) return false;
                if (inFlight.size >= 48) return false;

                let prepackedVox = null;
                let prepackedLight = null;
                if (!isRebuild) {
                    prepackedVox = sparseVoxelRelay.get(key) || null;
                    if (prepackedVox) sparseVoxelRelay.delete(key);
                    prepackedLight = sparseLightRelay.get(key) || null;
                    if (prepackedLight) sparseLightRelay.delete(key);
                } else {
                    invalidateSparseRelay(key);
                }

                const ChunkMesher = getChunkMesher();
                const biomeInput = (typeof getChunkBiome24 === "function")
                    ? getChunkBiome24(cx, cz)
                    : getChunkBiomeColors(cx, cz);
                const { payload, transferables } = ChunkMesher.packWorkerChunkJob(
                    cx, cz, voxelData, lightMap, biomeInput, prepackedVox, prepackedLight
                );

                const smoothLighting = (typeof isSmoothLightingEnabled === "function") ? !!isSmoothLightingEnabled() : true;
                let mergeFar = false;
                let fastLeaves = false;
                let skipPlants = false;
                let skipFarAO = !smoothLighting;
                let plantLod = 0;
                const pPos = getPlayerPosition();
                if (pPos) {
                    const dcx = cx - getChunkCoord(pPos.x);
                    const dcz = cz - getChunkCoord(pPos.z);
                    const d2 = dcx * dcx + dcz * dcz;
                    mergeFar = d2 > (farMergeChunkRadius * farMergeChunkRadius);
                    fastLeaves = d2 > (fastLeafChunkRadius * fastLeafChunkRadius);
                    skipPlants = d2 > (farPlantChunkRadius * farPlantChunkRadius);
                    skipFarAO = !smoothLighting || (d2 > 36); // d > 6 のみAO省略、中景は角の影を維持
                    if (d2 > 100) plantLod = 3;       // d > 10: 低草・ツタ 0% / 花 25%
                    else if (d2 > 49) plantLod = 2;   // 7 < d <= 10: 低草・ツタ 25% / 花 50%
                    else if (d2 > 16) plantLod = 1;   // 4 < d <= 7: 低草・ツタ 50% / 花 100%
                }

                inFlight.set(key, {
                    isRebuild: !!isRebuild,
                    editVer: chunkEditVersions.get(key) || 0
                });
                const wIdx = pickLeastBusyWorker(workerLoads);
                workerLoads[wIdx]++;
                workers[wIdx].postMessage(
                    { type: "mesh", gen: generation, key, cx, cz, mergeFar, fastLeaves, skipPlants, smoothLighting, skipFarAO, plantLod, ...payload },
                    transferables
                );
                return true;
            }
        };
    })();

    // ------------------------------------------------------
    // 4. 装飾(木・草花・池・ダンジョン)＋積雪専用 Web Worker プール (方式A: 単一Worker)
    // ------------------------------------------------------
    const DecorationWorkerPool = (() => {
        let worker = null;
        let generation = 0;
        let initialized = false;
        let available = false;
        const inFlight = new Set();
        const workerBaseKeys = new Set();

        function buildInitPayload(seed, dimension = "overworld", worldType = "default") {
            const biomes = [];
            for (let i = 0; i < BIOME_COUNT; i++) {
                const b = BIOME_CONFIG[i];
                biomes.push({
                    id: b.id,
                    name: b.name,
                    temperature: b.temperature,
                    hasPrecipitation: b.hasPrecipitation,
                    topBlock: b.topBlock,
                    fillerBlock: b.fillerBlock,
                    minHeight: b.minHeight,
                    maxHeight: b.maxHeight,
                    baseHeight: b.baseHeight,
                    heightVariation: b.heightVariation,
                    noiseScale: b.noiseScale
                });
            }

            const rawToBlockId = new Uint16Array(65536);
            const rawToLocalState = new Uint16Array(65536);
            for (let r = 0; r < 65536; r++) {
                rawToBlockId[r] = getRawBlockId(r);
                rawToLocalState[r] = getRawLocalState(r);
            }

            const opaqueCopy = isOpaqueBlock ? new Uint8Array(isOpaqueBlock) : new Uint8Array(MAX_BLOCK_IDS);
            const leavesCopy = isLeavesBlock ? new Uint8Array(isLeavesBlock) : new Uint8Array(MAX_BLOCK_IDS);
            const repTbl = new Uint8Array(MAX_BLOCK_IDS);
            const nonSurfaceTbl = new Uint8Array(MAX_BLOCK_IDS);

            const repIds = [
                BLOCK_TYPES.LEAVES_OAK, BLOCK_TYPES.LEAVES_BIRCH, BLOCK_TYPES.LEAVES_SPRUCE,
                BLOCK_TYPES.TALLGRASS, BLOCK_TYPES.FLOWER, BLOCK_TYPES.FLOWER_ROSE,
                BLOCK_TYPES.MUSHROOM_RED, BLOCK_TYPES.MUSHROOM_BROWN, BLOCK_TYPES.DEADBUSH,
                BLOCK_TYPES.SNOW_LAYER, BLOCK_TYPES.VINE
            ];
            for (let i = 0; i < repIds.length; i++) {
                const id = repIds[i];
                if (id > 0 && id < MAX_BLOCK_IDS) repTbl[id] = 1;
            }
            const skipIds = [
                BLOCK_TYPES.LEAVES_OAK, BLOCK_TYPES.LOG_OAK,
                BLOCK_TYPES.LEAVES_BIRCH, BLOCK_TYPES.LOG_BIRCH,
                BLOCK_TYPES.LEAVES_SPRUCE, BLOCK_TYPES.LOG_SPRUCE,
                BLOCK_TYPES.MUSHROOM_BLOCK_RED, BLOCK_TYPES.MUSHROOM_BLOCK_BROWN, BLOCK_TYPES.MUSHROOM_STEM,
                BLOCK_TYPES.TALLGRASS, BLOCK_TYPES.FLOWER, BLOCK_TYPES.FLOWER_ROSE,
                BLOCK_TYPES.MUSHROOM_RED, BLOCK_TYPES.MUSHROOM_BROWN, BLOCK_TYPES.DEADBUSH,
                BLOCK_TYPES.CACTUS, BLOCK_TYPES.SUGAR_CANE, BLOCK_TYPES.VINE, BLOCK_TYPES.SNOW_LAYER
            ];
            for (let i = 0; i < skipIds.length; i++) {
                const id = skipIds[i];
                if (id > 0 && id < MAX_BLOCK_IDS) nonSurfaceTbl[id] = 1;
            }
            if (blockConfigFastArray) {
                for (let id = 1; id < MAX_BLOCK_IDS; id++) {
                    const cfg = blockConfigFastArray[id];
                    if (cfg && cfg.geometryType === "cross") {
                        nonSurfaceTbl[id] = 1;
                        if (id !== BLOCK_TYPES.SUGAR_CANE) repTbl[id] = 1;
                    }
                }
            }

            const resolveAxisRaw = (logId, axis) => {
                if (!logId) return 0;
                if (hasBlockStateProp(logId, "axis")) {
                    const meta = setBlockStateProp(logId, 0, "axis", axis);
                    if (meta !== 0) return packRawBlock(logId, meta);
                }
                if (typeof getLogRotationMatrixReadOnly === "function") {
                    for (let m = 1; m <= 15; m++) {
                        const mat = getLogRotationMatrixReadOnly(m);
                        if (!mat || !mat.elements) continue;
                        const e = mat.elements;
                        if (axis === "x" && Math.abs(e[4]) > 0.5) return packRawBlock(logId, m);
                        if (axis === "z" && Math.abs(e[6]) > 0.5) return packRawBlock(logId, m);
                    }
                }
                return logId;
            };

            const logAxisRaw = {};
            const logIds = [BLOCK_TYPES.LOG_OAK, BLOCK_TYPES.LOG_BIRCH, BLOCK_TYPES.LOG_SPRUCE];
            for (let i = 0; i < logIds.length; i++) {
                const lid = logIds[i];
                if (lid > 0) {
                    logAxisRaw[lid] = { x: resolveAxisRaw(lid, "x"), z: resolveAxisRaw(lid, "z") };
                }
            }

            const doublePlantRaw = {};
            const dpIds = [BLOCK_TYPES.DOUBLE_TALLGRASS, BLOCK_TYPES.LARGE_FERN, BLOCK_TYPES.ROSE_BUSH, BLOCK_TYPES.PEONY];
            for (let i = 0; i < dpIds.length; i++) {
                const did = dpIds[i];
                if (did > 0) {
                    doublePlantRaw[did] = {
                        lower: packRawBlock(did, setBlockStateProp(did, 0, "half", "lower")),
                        upper: packRawBlock(did, setBlockStateProp(did, 0, "half", "upper"))
                    };
                }
            }

            let vineFaceRaw = null;
            if (BLOCK_TYPES.VINE > 0) {
                vineFaceRaw = new Array(16).fill(BLOCK_TYPES.VINE);
                for (let m = 1; m < 16; m++) vineFaceRaw[m] = packRawBlock(BLOCK_TYPES.VINE, m);
            }

            let chestFacingRaw = null;
            if (BLOCK_TYPES.CHEST > 0) {
                const cid = BLOCK_TYPES.CHEST;
                const hasF = hasBlockStateProp(cid, "facing");
                chestFacingRaw = {
                    north: hasF ? packRawBlock(cid, setBlockStateProp(cid, 0, "facing", "north")) : cid,
                    south: hasF ? packRawBlock(cid, setBlockStateProp(cid, 0, "facing", "south")) : cid,
                    east: hasF ? packRawBlock(cid, setBlockStateProp(cid, 0, "facing", "east")) : cid,
                    west: hasF ? packRawBlock(cid, setBlockStateProp(cid, 0, "facing", "west")) : cid
                };
            }

            const snowLayerRaw = BLOCK_TYPES.SNOW_LAYER > 0
                ? packRawBlock(BLOCK_TYPES.SNOW_LAYER, setBlockStateProp(BLOCK_TYPES.SNOW_LAYER, 0, "layers", 1))
                : 0;
            const snowyGrassRaw = BLOCK_TYPES.GRASS > 0
                ? packRawBlock(BLOCK_TYPES.GRASS, setBlockStateProp(BLOCK_TYPES.GRASS, 0, "snowy", true))
                : 0;

            const rawLootPool = [
                { key: "IRON_INGOT", min: 1, max: 4 },
                { key: "BREAD", min: 1, max: 1 },
                { key: "WHEAT", min: 1, max: 4 },
                { key: "GUNPOWDER", min: 1, max: 4 },
                { key: "STRING", min: 1, max: 4 },
                { key: "BUCKET", min: 1, max: 1 },
                { key: "REDSTONE_WIRE", min: 1, max: 4 },
                { key: "COAL", min: 1, max: 4 },
                { key: "BONE", min: 1, max: 4 },
                { key: "GOLD_INGOT", min: 1, max: 3 },
                { key: "LEATHER", min: 1, max: 3 },
                { key: "APPLE", min: 1, max: 1 }
            ];
            const dungeonLootPool = typeof keyToId === "function"
                ? rawLootPool.filter((item) => keyToId(item.key) > 0)
                : rawLootPool;

            return {
                msg: {
                    type: "init",
                    gen: generation,
                    seed: seed >>> 0,
                    dimension,
                    worldType,
                    seaLevel: SEA_LEVEL,
                    blockTypes: { ...BLOCK_TYPES },
                    biomes,
                    featureRules: FeatureRules || {},
                    mobTypes: MOB_TYPES
                        ? { SKELETON: MOB_TYPES.SKELETON, SPIDER: MOB_TYPES.SPIDER, ZOMBIE: MOB_TYPES.ZOMBIE }
                        : { SKELETON: "skeleton", SPIDER: "spider", ZOMBIE: "zombie" },
                    rawToBlockId: rawToBlockId.buffer,
                    rawToLocalState: rawToLocalState.buffer,
                    isOpaqueBlock: opaqueCopy.buffer,
                    isLeavesBlock: leavesCopy.buffer,
                    repTbl: repTbl.buffer,
                    nonSurfaceTbl: nonSurfaceTbl.buffer,
                    logAxisRaw,
                    doublePlantRaw,
                    vineFaceRaw,
                    chestFacingRaw,
                    snowLayerRaw,
                    snowyGrassRaw,
                    dungeonLootPool
                },
                transferables: [
                    rawToBlockId.buffer, rawToLocalState.buffer,
                    opaqueCopy.buffer, leavesCopy.buffer,
                    repTbl.buffer, nonSurfaceTbl.buffer
                ]
            };
        }

        function onWorkerMessage(e) {
            const msg = e.data;
            if (!msg || msg.gen !== generation) return;
            if (msg.type === "cancelled") {
                inFlight.delete(msg.key);
                return;
            }
            if (msg.type !== "decorated") return;

            const key = msg.key;
            inFlight.delete(key);

            if (Array.isArray(msg.featuresDoneKeys)) {
                for (let i = 0; i < msg.featuresDoneKeys.length; i++) {
                    ChunkSaveManager.featuresAppliedChunks.add(msg.featuresDoneKeys[i]);
                }
            }

            if (Array.isArray(msg.blockEntities) && msg.blockEntities.length > 0 && typeof getBlockEntityManager === "function") {
                const bem = getBlockEntityManager();
                if (bem) {
                    for (let i = 0; i < msg.blockEntities.length; i++) {
                        const be = msg.blockEntities[i];
                        if (!bem.get(be.x, be.y, be.z)) {
                            bem.create(be.x, be.y, be.z, be.type, be.data, { natural: true });
                        }
                    }
                }
            }

            const loadedChunks = getLoadedChunks();
            const chunkLightCache = getChunkLightCache();
            const pendingChunkUpdates = getPendingChunkUpdates();
            const pPos = getPlayerPosition();
            const pCx = pPos ? getChunkCoord(pPos.x) : 0;
            const pCz = pPos ? getChunkCoord(pPos.z) : 0;

            if (Array.isArray(msg.touchedUpdates)) {
                const repTblMain = (typeof ChunkSaveManager._getDecoReplaceableTable === "function")
                    ? ChunkSaveManager._getDecoReplaceableTable()
                    : null;
                for (let i = 0; i < msg.touchedUpdates.length; i++) {
                    const u = msg.touchedUpdates[i];
                    if (!u.editsBuffer || ChunkSaveManager.playerModifiedKeys.has(u.key)) continue;
                    const edits = new Uint32Array(u.editsBuffer);

                    let targetFlat = ChunkSaveManager.modifiedChunks.get(u.key);
                    if (!targetFlat && ChunkSaveManager.sparseVoxelArchive && ChunkSaveManager.sparseVoxelArchive.has(u.key)) {
                        targetFlat = unpackSparseVoxels(ChunkSaveManager.sparseVoxelArchive.get(u.key));
                        ChunkSaveManager.sparseVoxelArchive.delete(u.key);
                        ChunkSaveManager.modifiedChunks.set(u.key, targetFlat);
                    }
                    if (!targetFlat) continue;

                    let changedAny = false;
                    for (let j = 0; j + 2 < edits.length; j += 3) {
                        const idx = edits[j];
                        const newRaw = edits[j + 1] & 0xFFFF;
                        const flags = edits[j + 2];
                        const allowOw = (flags & 1) !== 0;
                        const allowLeafOw = (flags & 2) !== 0;
                        const curRaw = targetFlat[idx];
                        if (curRaw === newRaw) continue;
                        const curId = getRawBlockId(curRaw);
                        if (
                            curId !== BLOCK_TYPES.SKY &&
                            !(allowLeafOw && repTblMain && repTblMain[curId] === 1) &&
                            !allowOw
                        ) {
                            continue;
                        }
                        targetFlat[idx] = newRaw;
                        changedAny = true;
                    }
                    if (!changedAny) continue;

                    invalidateSparseRelay(u.key);
                    if (typeof invalidateVoxelReadCache === "function") invalidateVoxelReadCache(u.key);
                    if (typeof bumpChunkEditVersion === "function") bumpChunkEditVersion(u.key);
                    ChunkSaveManager._markByKey(u.key, u.minY);
                    ChunkSaveManager._markByKey(u.key, u.maxY);
                    if (loadedChunks.has(u.key)) {
                        pendingChunkUpdates.add(u.key);
                    } else {
                        if (typeof deleteLight === "function") deleteLight(u.key);
                        else chunkLightCache.delete(u.key);
                        if (pPos && isChunkWithinRenderDistance(u.cx, u.cz, pCx, pCz)) {
                            enqueueChunkForBuild(u.key);
                        }
                    }
                }
            }

            if (pPos && !isChunkWithinDataRetainDistance(msg.cx, msg.cz, pCx, pCz)) {
                return;
            }

            let vData;
            let prepackedSparse = null;
            if (!ChunkSaveManager.playerModifiedKeys.has(key) && !ChunkSaveManager.decoratedChunks.has(key)) {
                const rawMain = new Uint16Array(msg.buffer);
                if (msg.isSparse) {
                    prepackedSparse = rawMain;
                    vData = unpackSparseVoxels(rawMain);
                    putSparseRelay(sparseVoxelRelay, key, rawMain);
                } else {
                    vData = rawMain;
                }
                ChunkSaveManager.modifiedChunks.set(key, vData);
                if (ChunkSaveManager.sparseVoxelArchive) ChunkSaveManager.sparseVoxelArchive.delete(key);
                if (typeof invalidateVoxelReadCache === "function") invalidateVoxelReadCache(key);
            } else {
                vData = ChunkSaveManager.modifiedChunks.get(key);
            }
            ChunkSaveManager.decoratedChunks.add(key);

            if (!vData || loadedChunks.has(key)) return;
            if (pPos && !isChunkWithinRenderDistance(msg.cx, msg.cz, pCx, pCz)) return;

            if (!chunkLightCache.has(key) && LightWorkerPool.isAvailable() && LightWorkerPool.hasCapacity() && !LightWorkerPool.isPending(key)) {
                if (LightWorkerPool.request(msg.cx, msg.cz, vData, false, prepackedSparse)) {
                    return;
                }
            }
            enqueueChunkForBuild(key);
        }

        function ensureWorker() {
            if (initialized) return;
            initialized = true;
            if (typeof Worker === "undefined" || !FeatureRules) return;

            try {
                const w = new Worker("./world/decoration_worker.js", { type: "module" });
                w.onmessage = onWorkerMessage;
                w.onerror = (err) => {
                    console.warn("[DecorationWorker] エラー発生のためメインスレッド装飾へフォールバック:", err.message || err);
                    available = false;
                    inFlight.clear();
                    workerBaseKeys.clear();
                };
                worker = w;
                available = true;
            } catch (err) {
                console.warn("[DecorationWorker] 初期化スキップ（メインスレッド装飾を使用）:", err);
                available = false;
            }
        }

        return {
            reset(seed, dimension = "overworld", worldType = "default") {
                generation++;
                inFlight.clear();
                workerBaseKeys.clear();
                sparseVoxelRelay.clear();
                ensureWorker();
                if (!available || !worker) return;
                const { msg, transferables } = buildInitPayload(seed, dimension, worldType);
                worker.postMessage(msg, transferables);
            },

            isAvailable() {
                return available;
            },

            hasCapacity() {
                return available && inFlight.size < 32;
            },

            isPending(key) {
                return inFlight.has(key);
            },

            hasBase(key) {
                return workerBaseKeys.has(key);
            },

            get pendingCount() {
                return inFlight.size;
            },

            get cachedBaseCount() {
                return workerBaseKeys.size;
            },

            updateCenter(pCx, pCz, renderDist) {
                if (!available || !worker) return;
                const maxR = Math.max(renderDist + 3.0, 6.0);
                worker.postMessage({ type: "center", gen: generation, pCx: pCx | 0, pCz: pCz | 0, maxRetainR2: maxR * maxR });
            },

            ingestBase(cx, cz, key, buffer, biome24Buffer = null, isSparse = false) {
                if (!available || !worker || workerBaseKeys.has(key)) return;
                workerBaseKeys.add(key);
                const transferables = [buffer];
                if (biome24Buffer) transferables.push(biome24Buffer);
                worker.postMessage({
                    type: "ingestBase",
                    gen: generation,
                    key,
                    cx: cx | 0,
                    cz: cz | 0,
                    isSparse: !!isSparse,
                    buffer,
                    biome24Buffer,
                    featuresDone: false,
                    decoratedDone: false,
                    playerMod: false,
                    sentToMain: false
                }, transferables);
            },

            syncFromMain(cx, cz, key, voxelData, isPlayerMod, featuresDone, decoratedDone) {
                if (!available || !worker || !voxelData || workerBaseKeys.has(key)) return;
                workerBaseKeys.add(key);
                const packed = packSparseVoxels(voxelData);
                const transferables = [packed.buffer];
                let biome24Buf = null;
                const cachedB24 = ChunkSaveManager.workerBiomeAreaCache && ChunkSaveManager.workerBiomeAreaCache.get(key);
                if (cachedB24) {
                    const bCopy = new Uint8Array(cachedB24);
                    biome24Buf = bCopy.buffer;
                    transferables.push(biome24Buf);
                }
                worker.postMessage({
                    type: "ingestBase",
                    gen: generation,
                    key,
                    cx: cx | 0,
                    cz: cz | 0,
                    isSparse: true,
                    buffer: packed.buffer,
                    biome24Buffer: biome24Buf,
                    featuresDone: !!featuresDone,
                    decoratedDone: !!decoratedDone,
                    playerMod: !!isPlayerMod,
                    sentToMain: true
                }, transferables);
            },

            markPlayerModified(key) {
                if (!available || !worker || !workerBaseKeys.has(key)) return;
                worker.postMessage({ type: "markPlayerMod", gen: generation, key });
            },

            request(cx, cz) {
                if (!available || !worker) return false;
                const key = encodeChunkKey(cx, cz);
                if (inFlight.has(key) || inFlight.size >= 32) return false;
                inFlight.add(key);
                worker.postMessage({ type: "decorate", gen: generation, key, cx: cx | 0, cz: cz | 0 });
                return true;
            },

            evictKeys(keys) {
                if (!available || !worker || !keys || keys.length === 0) return;
                for (let i = 0; i < keys.length; i++) {
                    workerBaseKeys.delete(keys[i]);
                }
                worker.postMessage({ type: "evict", gen: generation, keys });
            },

            evictDistant(pCx, pCz, isWithinRetainFn, maxPerCall = 32) {
                if (!available || !worker || workerBaseKeys.size === 0) return 0;
                const toEvict = [];
                const loadedChunks = getLoadedChunks();
                for (const key of workerBaseKeys) {
                    if (inFlight.has(key) || loadedChunks.has(key)) continue;
                    const cx = (key >> 16);
                    const cz = (key << 16) >> 16;
                    if (!isWithinRetainFn(cx, cz, pCx, pCz)) {
                        toEvict.push(key);
                        if (toEvict.length >= maxPerCall) break;
                    }
                }
                if (toEvict.length > 0) {
                    this.evictKeys(toEvict);
                }
                return toEvict.length;
            }
        };
    })();

    return {
        TerrainWorkerPool,
        DecorationWorkerPool,
        LightWorkerPool,
        MeshWorkerPool,
        invalidateSparseRelay,
        clearSparseRelay
    };
}