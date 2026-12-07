"use strict";
import {
    getRawBlockId,
    getRawLocalState,
    getBlockLightEmissionForState
} from '../blockstate.js';
import { BIOME_CONFIG, BIOME_COUNT } from '../biomes/biomes.js';

/* ======================================================
   【チャンク非同期 Web Worker プール統合管理】(world/chunk_worker_pools.js)
   - TerrainWorkerPool: ベース地形生成 (3x3 先読み＋依存ウェイクアップ)
   - LightWorkerPool:   初期ライトマップ計算＋隣接4チャンク境界同期
   - MeshWorkerPool:    チャンクメッシュ並列構築＋至近順オフロード
   ====================================================== */

export function createChunkWorkerPools(deps) {
    const {
        MAX_BLOCK_IDS,
        SEA_LEVEL,
        BLOCK_TYPES,
        blockLightOpacity,
        blockMayEmitLight,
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
        getPendingChunkUpdates,
        getChunkMesher,
        getChunkBiomeColors,
        getBiomePalettes,
        syncBorderLightFromNeighbors,
        requestChunkUpdateMaskByKey = null,
        enqueueChunkForBuild,
        onLightReady = null,
        farMergeChunkRadius = 3,
        fastLeafChunkRadius = 3,
        farPlantChunkRadius = 6
    } = deps;

    // ------------------------------------------------------
    // 1. 基本地形生成 Web Worker プール（ゼロコピー転送・自動フォールバック）
    // ------------------------------------------------------
    const TerrainWorkerPool = (() => {
        const workers = [];
        const workerLoads = [];
        const inFlight = new Set();
        let generation = 0;
        let initialized = false;
        let available = false;

        function pickLeastBusyIdx() {
            let best = 0;
            let minLoad = workerLoads[0] || 0;
            for (let i = 1; i < workers.length; i++) {
                if (workerLoads[i] < minLoad) {
                    minLoad = workerLoads[i];
                    best = i;
                }
            }
            return best;
        }

        function buildInitPayload(seed) {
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
                    EMERALD_ORE: BLOCK_TYPES.EMERALD_ORE
                }
            };
        }

        function onWorkerMessage(e, wIdx) {
            const msg = e.data;
            if (!msg || msg.gen !== generation) return;
            if (workerLoads[wIdx] > 0) workerLoads[wIdx]--;
            if (msg.type === "cancelled") {
                inFlight.delete(msg.key);
                return;
            }
            if (msg.type !== "chunk") return;

            const key = msg.key;
            inFlight.delete(key);

            const pPos = getPlayerPosition();
            const pCx = getChunkCoord(pPos.x);
            const pCz = getChunkCoord(pPos.z);

            if (!isChunkWithinDataRetainDistance(msg.cx, msg.cz, pCx, pCz)) {
                return;
            }
            if (msg.biome24Buffer && ChunkSaveManager.workerBiomeAreaCache) {
                ChunkSaveManager.workerBiomeAreaCache.set(key, new Uint8Array(msg.biome24Buffer));
            }

            // 上書き禁止ガード: 待機中に同期生成・プレイヤー編集されたチャンクは既存データを絶対優先
            if (!ChunkSaveManager.modifiedChunks.has(key) && !ChunkSaveManager.playerModifiedKeys.has(key)) {
                ChunkSaveManager.workerBaseCache.set(key, new Uint16Array(msg.buffer));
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
                        LightWorkerPool.isPending(nKey) ||
                        MeshWorkerPool.isPending(nKey)
                    ) continue;
                    if (ChunkSaveManager.decoratedChunks.has(nKey) || TerrainWorkerPool.isAreaBaseReady(ncx, ncz)) {
                        enqueueChunkForBuild(nKey);
                    }
                }
            }
        }

        function ensureWorkers() {
            if (initialized) return;
            initialized = true;
            if (typeof Worker === "undefined") return;

            const hwCores = navigator.hardwareConcurrency || 4;
            const count = Math.min(6, Math.max(2, Math.floor(hwCores * 0.5)));
            try {
                for (let i = 0; i < count; i++) {
                    const w = new Worker("./terrain_worker.js", { type: "module" });
                    const wIdx = i;
                    w.onmessage = (e) => onWorkerMessage(e, wIdx);
                    w.onerror = (err) => {
                        console.warn("[TerrainWorker] エラー発生のため同期フォールバックへ切替:", err.message || err);
                        available = false;
                        inFlight.clear();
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

        function dispatchOne(cx, cz, isPrimary) {
            const key = encodeChunkKey(cx, cz);
            if (
                inFlight.has(key) ||
                ChunkSaveManager.modifiedChunks.has(key) ||
                ChunkSaveManager.workerBaseCache.has(key)
            ) {
                return false;
            }
            inFlight.add(key);
            const wIdx = pickLeastBusyIdx();
            workerLoads[wIdx]++;
            workers[wIdx].postMessage({ type: "generate", gen: generation, key, cx, cz, isPrimary });
            return true;
        }

        return {
            reset(seed) {
                generation++;
                inFlight.clear();
                workerLoads.fill(0);
                ChunkSaveManager.workerBaseCache.clear();
                if (ChunkSaveManager.workerBiomeAreaCache) {
                    ChunkSaveManager.workerBiomeAreaCache.clear();
                }
                ensureWorkers();
                if (!available) return;
                const payload = buildInitPayload(seed);
                for (let i = 0; i < workers.length; i++) {
                    workers[i].postMessage(payload);
                }
            },

            isAvailable() {
                return available;
            },

            updateCenter(pCx, pCz, renderDist) {
                if (!available) return;
                const maxR = Math.max(renderDist + 5.0, 10.5);
                const msg = { type: "center", gen: generation, pCx: pCx | 0, pCz: pCz | 0, maxRetainR2: maxR * maxR };
                for (let i = 0; i < workers.length; i++) {
                    workers[i].postMessage(msg);
                }
            },

            get pendingCount() {
                return inFlight.size;
            },

            request(cx, cz) {
                if (!available) return false;
                dispatchOne(cx, cz, true);
                if (inFlight.size < 96) {
                    for (let dx = -1; dx <= 1; dx++) {
                        for (let dz = -1; dz <= 1; dz++) {
                            if (dx === 0 && dz === 0) continue;
                            dispatchOne(cx + dx, cz + dz, false);
                        }
                    }
                }
                return true;
            },

            isAreaBaseReady(cx, cz) {
                for (let dx = -1; dx <= 1; dx++) {
                    for (let dz = -1; dz <= 1; dz++) {
                        const k = encodeChunkKey(cx + dx, cz + dz);
                        if (!ChunkSaveManager.modifiedChunks.has(k) && !ChunkSaveManager.workerBaseCache.has(k)) {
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

        function pickLeastBusyIdx() {
            let best = 0;
            let minLoad = workerLoads[0] || 0;
            for (let i = 1; i < workers.length; i++) {
                if (workerLoads[i] < minLoad) {
                    minLoad = workerLoads[i];
                    best = i;
                }
            }
            return best;
        }

        function buildOpticalTables() {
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
                        if (dInfo && dInfo.needsRebuild) pendingChunkUpdates.add(key);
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

            const lightData = new Uint8Array(msg.buffer);
            chunkLightCache.set(key, lightData);

            // 隣接4チャンクと双方向境界同期し、影響セクションが少数なら該当セクションだけ差分更新する
            _workerLightDirtySet.clear();
            syncBorderLightFromNeighbors(key, voxelData, _workerLightDirtySet);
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
                pendingChunkUpdates.add(key);
            } else if (isChunkWithinRenderDistance(msg.cx, msg.cz, pCx, pCz)) {
                enqueueChunkForBuild(key);
            }
        }

        function ensureWorkers() {
            if (initialized) return;
            initialized = true;
            if (typeof Worker === "undefined") return;

            const hwCores = navigator.hardwareConcurrency || 4;
            const count = Math.min(4, Math.max(2, Math.floor(hwCores * 0.35)));
            try {
                for (let i = 0; i < count; i++) {
                    const w = new Worker("./world/light_worker.js");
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
                ensureWorkers();
                if (!available) return;

                const { opacityByRaw, emissionByRaw } = buildOpticalTables();
                for (let i = 0; i < workers.length; i++) {
                    const opCopy = new Uint8Array(opacityByRaw);
                    const emCopy = new Uint8Array(emissionByRaw);
                    workers[i].postMessage(
                        { type: "init", opacityByRaw: opCopy.buffer, emissionByRaw: emCopy.buffer },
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
                return available && inFlight.size < 40;
            },

            isPending(key) {
                return inFlight.has(key);
            },

            get pendingCount() {
                return inFlight.size;
            },

            request(cx, cz, voxelData, forceRecompute = false) {
                if (!available || !voxelData) return false;
                const key = encodeChunkKey(cx, cz);
                const chunkLightCache = getChunkLightCache();
                if (inFlight.has(key)) return false;
                if (!forceRecompute && chunkLightCache.has(key)) return false;
                if (inFlight.size >= 40) return false;

                const dirtyInfo = ChunkSaveManager.chunkUpdateInfo.get(key);
                if (dirtyInfo) dirtyInfo.needsRebuild = false;

                inFlight.set(key, {
                    forceRecompute: !!forceRecompute,
                    editVer: chunkEditVersions.get(key) || 0
                });
                const copy = new Uint16Array(voxelData);
                const wIdx = pickLeastBusyIdx();
                workerLoads[wIdx]++;
                workers[wIdx].postMessage(
                    { type: "compute", gen: generation, reqId: ++reqSeq, key, cx, cz, voxelBuffer: copy.buffer },
                    [copy.buffer]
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

        function pickLeastBusyIdx() {
            let best = 0;
            let minLoad = workerLoads[0] || 0;
            for (let i = 1; i < workers.length; i++) {
                if (workerLoads[i] < minLoad) {
                    minLoad = workerLoads[i];
                    best = i;
                }
            }
            return best;
        }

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
                        if (dInfo && dInfo.needsRebuild) getPendingChunkUpdates().add(key);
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

            const hwCores = navigator.hardwareConcurrency || 4;
            const count = Math.min(4, Math.max(2, Math.floor(hwCores * 0.4)));
            try {
                for (let i = 0; i < count; i++) {
                    const w = new Worker("./world/mesh_worker.js");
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

                const transferList = [
                    cLight.buffer, cGrass.buffer, cFol.buffer, cWater.buffer,
                    cRawId.buffer, cRawFl.buffer, cAoBits.buffer, cStyle.buffer, cSnowL.buffer, cCrossMat.buffer,
                    cFace.buffer, cLeaf.buffer, cBiome.buffer, cTrans.buffer, cCutout.buffer,
                    cGroupMat.buffer, cAtlasInfo.buffer
                ];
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

                workers[i].postMessage(
                    {
                        type: "init",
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
                        matAtlasInfo: cAtlasInfo.buffer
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
                ensureWorkers();
                postInitToWorkers();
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
                return available && inFlight.size < 32;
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
                if (inFlight.size >= 32) return false;

                const dirtyInfo = ChunkSaveManager.chunkUpdateInfo.get(key);
                if (dirtyInfo) dirtyInfo.needsRebuild = false;

                const ChunkMesher = getChunkMesher();
                const chunkBiomeColors = getChunkBiomeColors(cx, cz);
                const { payload, transferables } = ChunkMesher.packWorkerChunkJob(
                    cx, cz, voxelData, lightMap, chunkBiomeColors
                );

                let mergeFar = false;
                let fastLeaves = false;
                let skipPlants = false;
                const pPos = getPlayerPosition();
                if (pPos) {
                    const dcx = cx - getChunkCoord(pPos.x);
                    const dcz = cz - getChunkCoord(pPos.z);
                    const d2 = dcx * dcx + dcz * dcz;
                    mergeFar = d2 > (farMergeChunkRadius * farMergeChunkRadius);
                    fastLeaves = d2 > (fastLeafChunkRadius * fastLeafChunkRadius);
                    skipPlants = d2 > (farPlantChunkRadius * farPlantChunkRadius);
                }

                inFlight.set(key, {
                    isRebuild: !!isRebuild,
                    editVer: chunkEditVersions.get(key) || 0
                });
                const wIdx = pickLeastBusyIdx();
                workerLoads[wIdx]++;
                workers[wIdx].postMessage(
                    { type: "mesh", gen: generation, key, cx, cz, mergeFar, fastLeaves, skipPlants, ...payload },
                    transferables
                );
                return true;
            }
        };
    })();

    return {
        TerrainWorkerPool,
        LightWorkerPool,
        MeshWorkerPool
    };
}