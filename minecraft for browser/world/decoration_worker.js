"use strict";
import { createBeta18TerrainEngine } from './beta18_terrain.js';
import { generateSpecialChunkBaseTerrain, applyNetherChunkDecorations } from './dimension_terrain.js';
import { packSparseVoxels, unpackSparseVoxels } from './sparse_chunk.js';
import { isSnowyAt } from '../biomes/biome_climate.js';
import { FeatureRules as SHARED_FEATURE_RULES } from '../feature_rules.js';
import {
    createJavaChunkRandom,
    sampleJavaPlantNoise,
    createFeaturesEngine
} from './features_core.js';

/* ======================================================
   【装飾・積雪専用バックグラウンド Web Worker】(world/decoration_worker.js)
   - 方式A（単一Worker・内部キャッシュ型）で3x3越境書き込みの競合を完全ゼロ化
   - world/features_core.js / biomes/biome_climate.js / feature_rules.js を完全共有
   ====================================================== */

const CHUNK_HEIGHT = 256;
const terrainEngine = createBeta18TerrainEngine();

let currentGen = -1;
let currentSeed = 0;
let currentDimension = "overworld";
let currentWorldType = "default";
let SEA_LEVEL = 62;
let BLOCK_TYPES = null;
let BIOME_LIST = null;
let FEATURE_RULES = SHARED_FEATURE_RULES;
let MOB_TYPES = null;
let Features = null;
let pickJavaFlower = null;

let rawToBlockId = null;
let rawToLocalState = null;
let isOpaqueBlock = null;
let isLeavesBlock = null;
let repTbl = null;
let nonSurfaceTbl = null;
let logAxisRaw = null;
let doublePlantRaw = null;
let vineFaceRaw = null;
let chestFacingRaw = null;
let snowLayerRaw = 0;
let snowyGrassRaw = 0;
let dungeonLootPool = [];

let hasCenter = false;
let centerCx = 0;
let centerCz = 0;
let maxRetainR2 = 0;

// Worker 内部チャンク保持マップ: key -> { key, cx, cz, data, biome24, featuresDone, decoratedDone, playerMod, sentToMain }
const chunkMap = new Map();

// applyFeaturesOnlyWorker / applySnowLayerWorker が直接参照するブロックIDショートカット
let ID_SKY = 0, ID_GRASS = 0, ID_SAND = 0, ID_GRAVEL = 0, ID_CLAY = 0;
let ID_COBBLE = 0, ID_CHEST = 0, ID_SPAWNER = 0;
let ID_WATER = 0, ID_LAVA = 0, ID_ICE = 0;
let ID_TALLGRASS = 0, ID_FERN = 0, ID_DOUBLE_TALLGRASS = 0, ID_LARGE_FERN = 0;
let ID_MUSHROOM_RED = 0, ID_MUSHROOM_BROWN = 0, ID_VINE = 0, ID_SNOW_LAYER = 0;

// 再利用スクラッチバッファ（ゼロGC）
const _decoTopY = new Int16Array(256);
const _decoLandY = new Int16Array(256);
const _gridSlots = new Array(9).fill(null);
const _gridFlat = new Array(9).fill(null);
const _replayBaseScratch = new Uint16Array(65536);

function encodeChunkKey(cx, cz) {
    return ((cx & 0xFFFF) << 16) | (cz & 0xFFFF);
}

function getRawBlockId(raw) {
    return rawToBlockId[raw & 0xFFFF];
}

function getRawLocalState(raw) {
    return rawToLocalState[raw & 0xFFFF];
}

function calcMaxSyFromSparse(sparse) {
    if (!sparse || sparse.length < 2) return 15;
    const activeMask = (sparse[0] | sparse[1]) & 0xFFFF;
    return activeMask !== 0 ? (31 - Math.clz32(activeMask)) : 0;
}

// ======================================================
// チャンクキャッシュ管理 ＆ 装飾／積雪実行
// ======================================================
// 直近利用チャンクをフラット配列で保持する LRU キャッシュ（最大 128 チャンク = 16MB、外周展開時の展開/圧縮スラッシングを根絶）
const MAX_RESIDENT_FLAT = 128;
const flatPool = [];
const flatLru = new Set();

function touchFlatLru(entry) {
    if (flatLru.has(entry)) flatLru.delete(entry);
    flatLru.add(entry);
}

function syncSparseFromFlat(entry) {
    if (!entry || !entry.flatData) return;
    if (entry.flatDirty || !entry.sparseData) {
        entry.sparseData = packSparseVoxels(entry.flatData, entry.maxSy);
        entry.flatDirty = false;
    }
}

function packEntryForTransfer(entry) {
    if (entry.flatData) {
        if (!entry.flatDirty && entry.sparseData) {
            const existing = entry.sparseData;
            entry.sparseData = null;
            return existing;
        }
        entry.sparseData = null;
        entry.flatDirty = true;
        return packSparseVoxels(entry.flatData, entry.maxSy);
    }
    return new Uint16Array(entry.sparseData);
}

function releaseFlatFromEntry(entry, saveSparse = true) {
    if (!entry || !entry.flatData) return;
    if (saveSparse) {
        syncSparseFromFlat(entry);
    }
    flatLru.delete(entry);
    if (flatPool.length < MAX_RESIDENT_FLAT) {
        flatPool.push(entry.flatData);
    }
    entry.flatData = null;
}

function trimFlatLru() {
    while (flatLru.size > MAX_RESIDENT_FLAT) {
        const oldest = flatLru.values().next().value;
        releaseFlatFromEntry(oldest, true);
    }
}

function ensureFlatData(entry) {
    if (entry.flatData) {
        touchFlatLru(entry);
        return entry.flatData;
    }
    const buf = flatPool.length > 0 ? flatPool.pop() : new Uint16Array(65536);
    if (entry.sparseData) {
        unpackSparseVoxels(entry.sparseData, buf);
    } else {
        buf.fill(0);
    }
    entry.flatData = buf;
    entry.flatDirty = false;
    touchFlatLru(entry);
    return buf;
}

function ensureEntryBiome24(entry) {
    let biome24 = entry.biome24;
    if (!biome24) {
        const area = terrainEngine.getBiomeArea((entry.cx << 4) - 4, (entry.cz << 4) - 4, 24, 24);
        biome24 = new Uint8Array(576);
        biome24.set(area);
        entry.biome24 = biome24;
    }
    return biome24;
}

function getOrCreateChunkEntry(cx, cz) {
    const key = encodeChunkKey(cx, cz);
    let entry = chunkMap.get(key);
    if (!entry) {
        const data = flatPool.length > 0 ? flatPool.pop() : new Uint16Array(65536);
        const biome24 = new Uint8Array(576);
        const handled = generateSpecialChunkBaseTerrain(
            currentDimension, currentWorldType, cx, cz, currentSeed, data, BLOCK_TYPES, biome24
        );
        if (!handled) {
            terrainEngine.generateChunkBaseTerrain(cx, cz, data, SEA_LEVEL, BLOCK_TYPES, BIOME_LIST, biome24);
        }
        entry = {
            key,
            cx: cx | 0,
            cz: cz | 0,
            sparseData: null,
            flatData: data,
            flatDirty: true,
            maxSy: 7,
            biome24,
            featuresDone: false,
            decoratedDone: false,
            playerMod: false,
            sentToMain: false,
            receivedFeaturesMask: 0,
            overhangMask: 0
        };
        chunkMap.set(key, entry);
        touchFlatLru(entry);
    }
    return entry;
}

function recordTouchedSent(touchedMap, entry, wy, idx, packed, allowOverwrite, allowLeafOverwrite) {
    if (!entry.sentToMain || entry.playerMod) return;
    let rec = touchedMap.get(entry.key);
    if (!rec) {
        rec = { entry, minY: wy, maxY: wy, edits: [] };
        touchedMap.set(entry.key, rec);
    } else {
        if (wy < rec.minY) rec.minY = wy;
        if (wy > rec.maxY) rec.maxY = wy;
    }
    const flags = (allowOverwrite ? 1 : 0) | (allowLeafOverwrite ? 2 : 0);
    rec.edits.push(idx, packed, flags);
}

function applyFeaturesOnlyWorker(cx, cz, outFeaturesDoneKeys, outBlockEntities, touchedSentMap, replayOnly = false) {
    const entry = getOrCreateChunkEntry(cx, cz);
    if (!replayOnly) {
        if (entry.featuresDone || entry.playerMod) return;
        entry.featuresDone = true;
        outFeaturesDoneKeys.push(entry.key);
    }

    // フラット・奈落・ジ・エンドは通常装飾なし
    if (currentDimension === "the_end" || (currentDimension === "overworld" && currentWorldType !== "default")) {
        entry.receivedFeaturesMask = 0x1FF;
        entry.overhangMask = 0;
        return;
    }

    // 旧ネザー専用装飾（グロウストーン塊・自然の炎・赤茶キノコ・壁溶岩）
    if (currentDimension === "nether") {
        if (replayOnly) return;
        const nCenterData = ensureFlatData(entry);
        const nBaseX = (cx << 4) | 0;
        const nBaseZ = (cz << 4) | 0;
        const getNetherBlock = (wx, wy, wz) => {
            if (wy < 0 || wy >= CHUNK_HEIGHT) return ID_SKY;
            const lx = wx - nBaseX;
            const lz = wz - nBaseZ;
            if (((lx | lz) & ~15) === 0) {
                return getRawBlockId(nCenterData[wy | (lz << 8) | (lx << 12)]);
            }
            const ne = getOrCreateChunkEntry(wx >> 4, wz >> 4);
            const nd = ensureFlatData(ne);
            return getRawBlockId(nd[wy | ((wz & 15) << 8) | ((wx & 15) << 12)]);
        };
        const setNetherBlock = (wx, wy, wz, bid, allowOw) => {
            if (wy < 0 || wy >= CHUNK_HEIGHT) return;
            const lx = wx - nBaseX;
            const lz = wz - nBaseZ;
            const packed = bid & 0xFFFF;
            if (((lx | lz) & ~15) === 0) {
                const idx = wy | (lz << 8) | (lx << 12);
                const oldRaw = nCenterData[idx];
                if (oldRaw !== packed && (allowOw || getRawBlockId(oldRaw) === ID_SKY)) {
                    nCenterData[idx] = packed;
                    entry.flatDirty = true;
                    const sy = wy >> 4;
                    if (sy > entry.maxSy) entry.maxSy = sy;
                }
                return;
            }
            const ne = getOrCreateChunkEntry(wx >> 4, wz >> 4);
            if (ne.playerMod) return;
            const nd = ensureFlatData(ne);
            const idx = wy | ((wz & 15) << 8) | ((wx & 15) << 12);
            const oldRaw = nd[idx];
            if (oldRaw !== packed && (allowOw || getRawBlockId(oldRaw) === ID_SKY)) {
                nd[idx] = packed;
                ne.flatDirty = true;
                const sy = wy >> 4;
                if (sy > ne.maxSy) ne.maxSy = sy;
                recordTouchedSent(touchedSentMap, ne, wy, idx, packed, allowOw, false);
            }
        };
        applyNetherChunkDecorations(cx, cz, currentSeed, BLOCK_TYPES, setNetherBlock, getNetherBlock);
        entry.receivedFeaturesMask = 0x1FF;
        entry.overhangMask = 0x1FF;
        return;
    }

    const baseX = (cx << 4) | 0;
    const baseZ = (cz << 4) | 0;
    const seaLevel = SEA_LEVEL | 0;

    let centerData;
    let biome24 = entry.biome24;
    let scanMaxSy;
    if (replayOnly) {
        centerData = _replayBaseScratch;
        const needB24 = !biome24;
        if (needB24) biome24 = new Uint8Array(576);
        terrainEngine.generateChunkBaseTerrain(cx, cz, centerData, SEA_LEVEL, BLOCK_TYPES, BIOME_LIST, needB24 ? biome24 : null);
        if (needB24) entry.biome24 = biome24;
        scanMaxSy = 7;
    } else {
        centerData = ensureFlatData(entry);
        biome24 = ensureEntryBiome24(entry);
        scanMaxSy = entry.maxSy;
    }
    const getLocalBiomeId = (lx, lz) => biome24[((lz + 4) * 24) + (lx + 4)];

    const sampleBiome = BIOME_LIST[getLocalBiomeId(8, 8)] || BIOME_LIST[0];
    const biomeRuleConfig = FEATURE_RULES[sampleBiome.id] ?? FEATURE_RULES[sampleBiome.name] ?? FEATURE_RULES['Default'];
    if (!biomeRuleConfig) return;

    let observedOverhangMask = 0;

    for (let i = 0; i < 9; i++) {
        _gridSlots[i] = null;
        _gridFlat[i] = null;
    }
    _gridSlots[4] = entry;
    _gridFlat[4] = centerData;

    const ensureSlot = (dx, dz) => {
        const slot = dx * 3 + dz;
        if (!_gridSlots[slot]) {
            const e = getOrCreateChunkEntry((cx + dx - 1) | 0, (cz + dz - 1) | 0);
            _gridSlots[slot] = e;
            _gridFlat[slot] = ensureFlatData(e);
        }
        return slot;
    };

    const getBlockWorld = (wx, wy, wz) => {
        if (wy < 0 || wy >= CHUNK_HEIGHT) return ID_SKY;
        const lx = wx - baseX;
        const lz = wz - baseZ;
        if (((lx | lz) & ~15) === 0) {
            return getRawBlockId(centerData[wy | (lz << 8) | (lx << 12)]);
        }
        const dx = (wx >> 4) - cx + 1;
        const dz = (wz >> 4) - cz + 1;
        let eData;
        if (dx >= 0 && dx <= 2 && dz >= 0 && dz <= 2) {
            eData = _gridFlat[ensureSlot(dx, dz)];
        } else {
            eData = ensureFlatData(getOrCreateChunkEntry(wx >> 4, wz >> 4));
        }
        return getRawBlockId(eData[wy | ((wz & 15) << 8) | ((wx & 15) << 12)]);
    };

    const topYArr = _decoTopY;
    const landYArr = _decoLandY;
    let hasAnyLand = false;
    let maxTopY = seaLevel;

    const scanHeights = () => {
        hasAnyLand = false;
        maxTopY = seaLevel;
        const maxScanY = Math.min(191, ((scanMaxSy + 1) << 4) - 1);
        for (let lz = 0; lz < 16; lz++) {
            const zOff = lz << 8;
            const rowOff = lz << 4;
            for (let lx = 0; lx < 16; lx++) {
                const colBase = zOff | (lx << 12);
                let topY = seaLevel + 1;
                let landY = -1;
                let foundTop = false;

                let y = maxScanY;
                while (
                    y >= 7 &&
                    (centerData[colBase | y] | centerData[colBase | (y - 1)] | centerData[colBase | (y - 2)] | centerData[colBase | (y - 3)] |
                        centerData[colBase | (y - 4)] | centerData[colBase | (y - 5)] | centerData[colBase | (y - 6)] | centerData[colBase | (y - 7)]) === 0
                ) {
                    y -= 8;
                }

                for (; y >= 1; y--) {
                    const raw = centerData[colBase | y];
                    if (raw === 0) continue;
                    if (!foundTop) {
                        topY = y + 1;
                        foundTop = true;
                    }
                    if (y < seaLevel) break;
                    const block = getRawBlockId(raw);
                    if (block === ID_WATER || block === ID_LAVA) break;
                    if (nonSurfaceTbl[block] === 0) {
                        landY = y + 1;
                        if (landY > seaLevel) hasAnyLand = true;
                        break;
                    }
                }
                topYArr[rowOff | lx] = topY;
                landYArr[rowOff | lx] = landY;
                if (topY > maxTopY) maxTopY = topY;
            }
        }
    };
    scanHeights();

    const setBlockFast = (wx, wy, wz, blockId, allowOverwrite, allowLeafOverwrite) => {
        if (wy < 0 || wy >= CHUNK_HEIGHT) return;
        const lxLocal = wx - baseX;
        const lzLocal = wz - baseZ;
        if (((lxLocal | lzLocal) & ~15) === 0) {
            const idx = (wy | (lzLocal << 8) | (lxLocal << 12)) | 0;
            const oldRaw = centerData[idx];
            const currentId = getRawBlockId(oldRaw);
            if (currentId === ID_SKY || (allowLeafOverwrite && repTbl[currentId] === 1) || allowOverwrite) {
                const packed = blockId & 0xFFFF;
                if (oldRaw === packed) return;
                centerData[idx] = packed;
                if (packed !== 0) {
                    const sy = wy >> 4;
                    if (sy > scanMaxSy) scanMaxSy = sy;
                    const cIdx = (lzLocal << 4) | lxLocal;
                    const nextTop = wy + 1;
                    if (nextTop > topYArr[cIdx]) topYArr[cIdx] = nextTop;
                    if (nextTop > maxTopY) maxTopY = nextTop;
                }
                if (!replayOnly) {
                    entry.flatDirty = true;
                    if (scanMaxSy > entry.maxSy) entry.maxSy = scanMaxSy;
                    recordTouchedSent(touchedSentMap, entry, wy, idx, packed, allowOverwrite, allowLeafOverwrite);
                }
            }
            return;
        }

        const dx = (wx >> 4) - cx + 1;
        const dz = (wz >> 4) - cz + 1;
        let nEntry;
        let dataArray;
        let oppBit = 0;
        if (dx >= 0 && dx <= 2 && dz >= 0 && dz <= 2) {
            const slot = dx * 3 + dz;
            observedOverhangMask |= (1 << slot);
            oppBit = 1 << ((2 - dx) * 3 + (2 - dz));
            const s = ensureSlot(dx, dz);
            nEntry = _gridSlots[s];
            dataArray = _gridFlat[s];
        } else {
            nEntry = getOrCreateChunkEntry(wx >> 4, wz >> 4);
            dataArray = ensureFlatData(nEntry);
        }

        // 保存済みチャンク(playerMod)は完全保護。再投影モード時は未装飾かつ未受信の隣接チャンクのみへ書き込む
        if (nEntry.playerMod) return;
        if (replayOnly && (nEntry.decoratedDone || (oppBit !== 0 && (nEntry.receivedFeaturesMask & oppBit) !== 0))) {
            return;
        }

        const idx = (wy | ((wz & 15) << 8) | ((wx & 15) << 12)) | 0;
        const oldRaw = dataArray[idx];
        const currentId = getRawBlockId(oldRaw);
        if (
            currentId !== ID_SKY &&
            !(allowLeafOverwrite && repTbl[currentId] === 1) &&
            !allowOverwrite
        ) {
            return;
        }

        const packed = blockId & 0xFFFF;
        if (oldRaw === packed) return;
        dataArray[idx] = packed;
        nEntry.flatDirty = true;
        if (packed !== 0) {
            const sy = wy >> 4;
            if (sy > nEntry.maxSy) nEntry.maxSy = sy;
        }
        recordTouchedSent(touchedSentMap, nEntry, wy, idx, packed, allowOverwrite, allowLeafOverwrite);
    };

    const isShadedFast = (wx, wy, wz) => {
        if (wy < 60) return true;
        const lx = wx - baseX;
        const lz = wz - baseZ;
        if (((lx | lz) & ~15) === 0) {
            const topY = topYArr[(lz << 4) | lx];
            if (wy + 1 >= topY) return false;
            const colBase = (lz << 8) | (lx << 12);
            const maxY = (topY - 1 < wy + 24) ? (topY - 1) : (wy + 24);
            for (let y = wy + 1; y <= maxY; y++) {
                if (centerData[colBase | y] !== 0) return true;
            }
            return false;
        }
        const maxY = (wy + 24 < 254) ? (wy + 24) : 254;
        for (let y = wy + 1; y <= maxY; y++) {
            if (getBlockWorld(wx, y, wz) !== ID_SKY) return true;
        }
        return false;
    };

    const setBlockStructure = (wx, wy, wz, bid, ow) => setBlockFast(wx, wy, wz, bid, ow, true);
    const setBlockPlant = (wx, wy, wz, bid, ow) => setBlockFast(wx, wy, wz, bid, ow, false);

    const rng = createJavaChunkRandom(currentSeed, cx, cz);
    const geoRng = createJavaChunkRandom((currentSeed ^ 0x51A7E1) >>> 0, cx, cz);

    const isOpaqueForLake = (bid) => isOpaqueBlock[bid] === 1;

    // 0-A. 小池パス
    let lakeCarved = false;
    if (ID_WATER && sampleBiome.hasPrecipitation !== false && geoRng.nextInt(4) === 0) {
        const lx = geoRng.nextInt(16), ly = geoRng.nextInt(256), lz = geoRng.nextInt(16);
        if (Features.JAVA_LAKE(baseX + lx, ly, baseZ + lz, setBlockStructure, geoRng, getBlockWorld, ID_WATER, isOpaqueForLake)) {
            lakeCarved = true;
        }
    }
    if (ID_LAVA && geoRng.nextInt(8) === 0) {
        const lx = geoRng.nextInt(16), ly = geoRng.nextInt(geoRng.nextInt(248) + 8), lz = geoRng.nextInt(16);
        if (ly < seaLevel || geoRng.nextInt(10) === 0) {
            if (Features.JAVA_LAKE(baseX + lx, ly, baseZ + lz, setBlockStructure, geoRng, getBlockWorld, ID_LAVA, isOpaqueForLake)) {
                lakeCarved = true;
            }
        }
    }
    if (lakeCarved) scanHeights();

    // 0-A2. 地下ダンジョンパス
    if (ID_COBBLE && ID_CHEST && ID_SPAWNER) {
        const canEmitBlockEntityAt = (wx, wz) => {
            const tcx = wx >> 4, tcz = wz >> 4;
            if (tcx === cx && tcz === cz) return !replayOnly;
            const tEntry = chunkMap.get(encodeChunkKey(tcx, tcz));
            if (!tEntry || tEntry.playerMod) return false;
            if (replayOnly) {
                const ddx = tcx - cx + 1, ddz = tcz - cz + 1;
                const oppBit = (ddx >= 0 && ddx <= 2 && ddz >= 0 && ddz <= 2) ? (1 << ((2 - ddx) * 3 + (2 - ddz))) : 0;
                if (tEntry.decoratedDone || (oppBit !== 0 && (tEntry.receivedFeaturesMask & oppBit) !== 0)) return false;
            }
            return true;
        };

        const dungeonCallbacks = {
            makeChestRaw: (facing) => (chestFacingRaw && chestFacingRaw[facing]) ? chestFacingRaw[facing] : ID_CHEST,
            onPlaceChest: (wx, wy, wz, dRng) => {
                const slots = new Array(27).fill(null);
                if (dungeonLootPool.length > 0) {
                    for (let r = 0; r < 8; r++) {
                        const item = dungeonLootPool[dRng.nextInt(dungeonLootPool.length)];
                        const count = item.min + dRng.nextInt(item.max - item.min + 1);
                        const slotIdx = dRng.nextInt(27);
                        slots[slotIdx] = { key: item.key, count };
                    }
                }
                if (canEmitBlockEntityAt(wx, wz)) {
                    outBlockEntities.push({ type: "minecraft:chest", x: wx, y: wy, z: wz, data: { slots } });
                }
            },
            onPlaceSpawner: (wx, wy, wz, dRng) => {
                const pick = dRng.nextInt(4);
                const mobType = (pick === 0)
                    ? MOB_TYPES.SKELETON
                    : ((pick === 3) ? MOB_TYPES.SPIDER : MOB_TYPES.ZOMBIE);
                if (canEmitBlockEntityAt(wx, wz)) {
                    outBlockEntities.push({ type: "minecraft:mob_spawner", x: wx, y: wy, z: wz, data: { mobType, delay: 20 } });
                }
            }
        };

        const maxDungeonY = maxTopY - 4;
        for (let d = 0; d < 8; d++) {
            const lx = geoRng.nextInt(16), ly = geoRng.nextInt(256), lz = geoRng.nextInt(16);
            if (ly <= 6 || ly >= maxDungeonY) continue;
            Features.JAVA_DUNGEON(baseX + lx, ly, baseZ + lz, setBlockStructure, geoRng, getBlockWorld, isOpaqueForLake, dungeonCallbacks);
        }
    }

    // 0-B. 水底ディスクパス（Java 1.10 BiomeDecorator 準拠: 湿地は砂/砂利0・粘土1）
    if (ID_WATER) {
        const sandDisks = biomeRuleConfig.sandDisksPerChunk ?? 3;
        const clayDisks = biomeRuleConfig.clayDisksPerChunk ?? 1;
        const gravelDisks = biomeRuleConfig.gravelDisksPerChunk ?? 1;
        const findWaterBedY = (lx, lz) => {
            const colBase = (lz << 8) | (lx << 12);
            const startY = Math.min(CHUNK_HEIGHT - 2, topYArr[(lz << 4) | lx] - 1);
            if (startY <= 1 || getRawBlockId(centerData[colBase | startY]) !== ID_WATER) return -1;
            const minY = Math.max(1, startY - 24);
            for (let y = startY; y >= minY; y--) {
                if (getRawBlockId(centerData[colBase | y]) !== ID_WATER) return y + 1;
            }
            return -1;
        };
        if (ID_SAND && sandDisks > 0) {
            for (let i = 0; i < sandDisks; i++) {
                const lx = geoRng.nextInt(16), lz = geoRng.nextInt(16);
                const bedWaterY = findWaterBedY(lx, lz);
                if (bedWaterY > 0) Features.JAVA_WATER_DISK(baseX + lx, bedWaterY, baseZ + lz, setBlockStructure, geoRng, getBlockWorld, ID_SAND, 7, 2, true);
            }
        }
        if (ID_CLAY && clayDisks > 0) {
            for (let i = 0; i < clayDisks; i++) {
                const lx = geoRng.nextInt(16), lz = geoRng.nextInt(16);
                const bedWaterY = findWaterBedY(lx, lz);
                if (bedWaterY > 0) Features.JAVA_WATER_DISK(baseX + lx, bedWaterY, baseZ + lz, setBlockStructure, geoRng, getBlockWorld, ID_CLAY, 4, 1, false);
            }
        }
        if (ID_GRAVEL && gravelDisks > 0) {
            for (let i = 0; i < gravelDisks; i++) {
                const lx = geoRng.nextInt(16), lz = geoRng.nextInt(16);
                const bedWaterY = findWaterBedY(lx, lz);
                if (bedWaterY > 0) Features.JAVA_WATER_DISK(baseX + lx, bedWaterY, baseZ + lz, setBlockStructure, geoRng, getBlockWorld, ID_GRAVEL, 7, 2, true);
            }
        }
    }

    // 1. 2マス植物パス
    if (biomeRuleConfig.doubleGrassPerChunk > 0 && ID_DOUBLE_TALLGRASS) {
        const plainsNoise = sampleJavaPlantNoise((baseX + 8) / 200.0, (baseZ + 8) / 200.0);
        if (plainsNoise >= -0.8) {
            for (let i = 0; i < biomeRuleConfig.doubleGrassPerChunk; i++) {
                const lx = rng.nextInt(16), lz = rng.nextInt(16);
                const topY = topYArr[(lz << 4) | lx];
                const y = rng.nextInt(topY + 32);
                if (Math.abs(y - topY) > 10) continue;
                Features.JAVA_DOUBLE_PLANT_PATCH(baseX + lx, y, baseZ + lz, setBlockPlant, rng, getBlockWorld, ID_DOUBLE_TALLGRASS);
            }
        }
    }
    if (biomeRuleConfig.largeFernPerChunk > 0 && ID_LARGE_FERN) {
        for (let i = 0; i < biomeRuleConfig.largeFernPerChunk; i++) {
            const lx = rng.nextInt(16), lz = rng.nextInt(16);
            const topY = topYArr[(lz << 4) | lx];
            const y = rng.nextInt(topY + 32);
            if (Math.abs(y - topY) > 10) continue;
            Features.JAVA_DOUBLE_PLANT_PATCH(baseX + lx, y, baseZ + lz, setBlockPlant, rng, getBlockWorld, ID_LARGE_FERN);
        }
    }
    if (biomeRuleConfig.doubleFlowerPool && biomeRuleConfig.doubleFlowerPool.length > 0 && biomeRuleConfig.doubleFlowerRange > 0) {
        const dfCount = rng.nextInt(biomeRuleConfig.doubleFlowerRange) + biomeRuleConfig.doubleFlowerMin;
        const pool = biomeRuleConfig.doubleFlowerPool;
        for (let i = 0; i < dfCount; i++) {
            const blockId = BLOCK_TYPES[pool[rng.nextInt(pool.length)]];
            if (!blockId) continue;
            for (let retry = 0; retry < 5; retry++) {
                const lx = rng.nextInt(16), lz = rng.nextInt(16);
                const topY = topYArr[(lz << 4) | lx];
                const y = rng.nextInt(topY + 32);
                if (Math.abs(y - topY) > 10) continue;
                if (Features.JAVA_DOUBLE_PLANT_PATCH(baseX + lx, y, baseZ + lz, setBlockPlant, rng, getBlockWorld, blockId)) break;
            }
        }
    }

    // 2. 樹木パス
    if (biomeRuleConfig.treesPerChunk >= 0) {
        let treeCount = biomeRuleConfig.treesPerChunk;
        if (biomeRuleConfig.extraTreeChance > 0 && rng.nextFloat() < biomeRuleConfig.extraTreeChance) treeCount++;
        if (!hasAnyLand) {
            if (treeCount > 0) rng.skip(treeCount * 2);
        } else {
            const picker = biomeRuleConfig.treePicker;
            for (let i = 0; i < treeCount; i++) {
                const lx = rng.nextInt(16), lz = rng.nextInt(16);
                const surfaceY = landYArr[(lz << 4) | lx];
                if (surfaceY <= seaLevel || surfaceY >= CHUNK_HEIGHT) continue;
                const wx = baseX + lx, wz = baseZ + lz;
                let treeKey = "OAK_TREE";
                if (picker === "forest") {
                    treeKey = (rng.nextInt(5) === 0) ? "BIRCH_TREE" : ((rng.nextInt(10) === 0) ? "BIG_OAK_TREE" : "OAK_TREE");
                } else if (picker === "taiga") {
                    treeKey = (rng.nextInt(3) === 0) ? "PINE_TREE" : "TAIGA_TREE";
                } else if (picker === "swamp") {
                    treeKey = "SWAMP_TREE";
                } else if (picker === "hills") {
                    treeKey = (rng.nextInt(3) > 0)
                        ? ((rng.nextInt(3) === 0) ? "PINE_TREE" : "TAIGA_TREE")
                        : ((rng.nextInt(10) === 0) ? "BIG_OAK_TREE" : "OAK_TREE");
                } else if (rng.nextInt(10) === 0) {
                    treeKey = "BIG_OAK_TREE";
                }
                const treeFn = Features[treeKey];
                if (treeFn) treeFn(wx, surfaceY, wz, setBlockStructure, rng.nextFloat(), getBlockWorld, wx, wz);
            }
        }
    }

    // 3. 巨大キノコパス
    const bigMushroomCount = biomeRuleConfig.bigMushroomsPerChunk || 0;
    if (bigMushroomCount > 0) {
        if (!hasAnyLand) {
            rng.skip(bigMushroomCount * 2);
        } else {
            for (let i = 0; i < bigMushroomCount; i++) {
                const lx = rng.nextInt(16), lz = rng.nextInt(16);
                const surfaceY = landYArr[(lz << 4) | lx];
                if (surfaceY <= seaLevel || surfaceY >= CHUNK_HEIGHT) continue;
                const wx = baseX + lx, wz = baseZ + lz;
                const mushFn = (rng.nextInt(2) === 0) ? Features.HUGE_RED_MUSHROOM : Features.HUGE_BROWN_MUSHROOM;
                if (mushFn) mushFn(wx, surfaceY, wz, setBlockStructure, rng.nextFloat(), getBlockWorld, wx, wz);
            }
        }
    }

    // 4. 花パス
    for (let i = 0; i < (biomeRuleConfig.flowersPerChunk || 0); i++) {
        const lx = rng.nextInt(16), lz = rng.nextInt(16);
        const topY = topYArr[(lz << 4) | lx];
        const y = rng.nextInt(topY + 32);
        if (Math.abs(y - topY) > 10) continue;
        const wx = baseX + lx, wz = baseZ + lz;
        const localRule = FEATURE_RULES[getLocalBiomeId(lx, lz)] ?? biomeRuleConfig;
        const flowerId = pickJavaFlower(localRule.flowerMode || "default", wx, wz, rng);
        if (flowerId) Features.JAVA_FLOWER_PATCH(wx, y, wz, setBlockPlant, rng, getBlockWorld, flowerId);
    }

    // 5. 草・シダパス
    for (let i = 0; i < (biomeRuleConfig.grassPerChunk || 0); i++) {
        const lx = rng.nextInt(16), lz = rng.nextInt(16);
        const topY = topYArr[(lz << 4) | lx];
        const y = rng.nextInt(Math.max(1, topY * 2));
        const grassId = (biomeRuleConfig.fernChance > 0 && rng.nextFloat() < biomeRuleConfig.fernChance)
            ? (ID_FERN || ID_TALLGRASS)
            : ID_TALLGRASS;
        Features.JAVA_GRASS_PATCH(baseX + lx, y, baseZ + lz, setBlockPlant, rng, getBlockWorld, grassId, topY);
    }

    // 6. 枯れ木パス
    for (let i = 0; i < (biomeRuleConfig.deadBushPerChunk || 0); i++) {
        const lx = rng.nextInt(16), lz = rng.nextInt(16);
        const topY = topYArr[(lz << 4) | lx];
        const y = rng.nextInt(Math.max(1, topY * 2));
        Features.JAVA_DEADBUSH_PATCH(baseX + lx, y, baseZ + lz, setBlockPlant, rng, getBlockWorld, topY);
    }

    // 7. キノコパス
    for (let i = 0; i < (biomeRuleConfig.mushroomsPerChunk || 0); i++) {
        if (rng.nextInt(4) === 0) {
            const lx = rng.nextInt(16), lz = rng.nextInt(16);
            Features.JAVA_MUSHROOM_PATCH(baseX + lx, topYArr[(lz << 4) | lx], baseZ + lz, setBlockPlant, rng, getBlockWorld, ID_MUSHROOM_BROWN, isShadedFast);
        }
        if (rng.nextInt(8) === 0) {
            const lx = rng.nextInt(16), lz = rng.nextInt(16);
            const topY = topYArr[(lz << 4) | lx];
            Features.JAVA_MUSHROOM_PATCH(baseX + lx, rng.nextInt(Math.max(1, topY * 2)), baseZ + lz, setBlockPlant, rng, getBlockWorld, ID_MUSHROOM_RED, isShadedFast);
        }
    }
    if (rng.nextInt(4) === 0) {
        const lx = rng.nextInt(16), lz = rng.nextInt(16);
        const topY = topYArr[(lz << 4) | lx];
        Features.JAVA_MUSHROOM_PATCH(baseX + lx, rng.nextInt(Math.max(1, topY * 2)), baseZ + lz, setBlockPlant, rng, getBlockWorld, ID_MUSHROOM_BROWN, isShadedFast);
    }
    if (rng.nextInt(8) === 0) {
        const lx = rng.nextInt(16), lz = rng.nextInt(16);
        const topY = topYArr[(lz << 4) | lx];
        Features.JAVA_MUSHROOM_PATCH(baseX + lx, rng.nextInt(Math.max(1, topY * 2)), baseZ + lz, setBlockPlant, rng, getBlockWorld, ID_MUSHROOM_RED, isShadedFast);
    }

    // 8. サトウキビパス
    for (let i = 0; i < (biomeRuleConfig.reedsPerChunk || 0); i++) {
        const lx = rng.nextInt(16), lz = rng.nextInt(16);
        const topY = topYArr[(lz << 4) | lx];
        const y = rng.nextInt(Math.max(1, topY * 2));
        if (Math.abs(y - topY) > 10) continue;
        Features.JAVA_REED_PATCH(baseX + lx, y, baseZ + lz, setBlockPlant, rng, getBlockWorld);
    }

    // 9. サボテンパス
    for (let i = 0; i < (biomeRuleConfig.cactiPerChunk || 0); i++) {
        const lx = rng.nextInt(16), lz = rng.nextInt(16);
        const topY = topYArr[(lz << 4) | lx];
        const y = rng.nextInt(Math.max(1, topY * 2));
        if (Math.abs(y - topY) > 10) continue;
        Features.JAVA_CACTUS_PATCH(baseX + lx, y, baseZ + lz, setBlockPlant, rng, getBlockWorld);
    }

    // 10. 湧き水・溶岩の滝パス
    if (ID_WATER || ID_LAVA) {
        const springRng = createJavaChunkRandom((currentSeed ^ 0x59A176) >>> 0, cx, cz);
        const maxSpringY = maxTopY;
        if (ID_WATER) {
            for (let i = 0; i < 50; i++) {
                const lx = springRng.nextInt(16);
                const y = springRng.nextInt(springRng.nextInt(248) + 8);
                const lz = springRng.nextInt(16);
                if (y > maxSpringY) continue;
                Features.JAVA_SPRING(baseX + lx, y, baseZ + lz, setBlockStructure, getBlockWorld, ID_WATER);
            }
        }
        if (ID_LAVA) {
            for (let i = 0; i < 20; i++) {
                const lx = springRng.nextInt(16);
                const y = springRng.nextInt(springRng.nextInt(springRng.nextInt(240) + 8) + 8);
                const lz = springRng.nextInt(16);
                if (y > maxSpringY) continue;
                Features.JAVA_SPRING(baseX + lx, y, baseZ + lz, setBlockStructure, getBlockWorld, ID_LAVA);
            }
        }
    }

    // 実績のはみ出し方向を記録し、存在している3x3隣接チャンクへ「このチャンクからの装飾受信済み」ビットを立てる
    entry.overhangMask = observedOverhangMask;
    if (!replayOnly) entry.receivedFeaturesMask |= (1 << 4);
    for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
            if (dx === 0 && dz === 0) continue;
            const nEntry = chunkMap.get(encodeChunkKey(cx + dx, cz + dz));
            if (nEntry && !nEntry.playerMod) {
                const oppSlot = (1 - dx) * 3 + (1 - dz);
                nEntry.receivedFeaturesMask |= (1 << oppSlot);
            }
        }
    }
}

function applySnowLayerWorker(entry) {
    if (entry.decoratedDone) return;
    entry.decoratedDone = true;
    if (currentDimension !== "overworld" || currentWorldType !== "default") return;
    if (!ID_SNOW_LAYER || entry.playerMod) return;

    const baseX = (entry.cx << 4) | 0;
    const baseZ = (entry.cz << 4) | 0;
    const seaLevel = SEA_LEVEL | 0;

    const biome24 = ensureEntryBiome24(entry);
    const maxScanY = Math.min(192, ((entry.maxSy + 1) << 4) - 1);
    // biome_climate.js の最高高度における最大気温低下量から、積雪・凍結し得る基礎気温上限を厳密算出
    const maxSnowBaseTemp = 0.167 + Math.max(0, (maxScanY + 1) - 64) * (0.05 / 30.0);

    // 積雪・凍結の可能性ゼロのチャンク（海・川・温暖地・低山）は疎展開前に即スキップ
    let hasPotentialSnow = false;
    for (let lz = 0; lz < 16 && !hasPotentialSnow; lz++) {
        const row = (lz + 4) * 24 + 4;
        for (let lx = 0; lx < 16; lx++) {
            const bCfg = BIOME_LIST[biome24[row + lx]];
            if (bCfg && bCfg.hasPrecipitation !== false && (bCfg.temperature ?? 0.8) <= maxSnowBaseTemp) {
                hasPotentialSnow = true;
                break;
            }
        }
    }
    if (!hasPotentialSnow) return;

    const centerData = ensureFlatData(entry);

    for (let lz = 0; lz < 16; lz++) {
        const wz = baseZ + lz;
        const bRow = (lz + 4) * 24 + 4;
        for (let lx = 0; lx < 16; lx++) {
            const bCfg = BIOME_LIST[biome24[bRow + lx]];
            if (!bCfg || bCfg.hasPrecipitation === false) continue;
            if ((bCfg.temperature ?? 0.8) > maxSnowBaseTemp) continue;

            const wx = baseX + lx;
            const colBase = (lz << 8) | (lx << 12);
            let y = maxScanY;
            while (
                y >= seaLevel + 7 &&
                (centerData[colBase | y] | centerData[colBase | (y - 1)] | centerData[colBase | (y - 2)] | centerData[colBase | (y - 3)] |
                    centerData[colBase | (y - 4)] | centerData[colBase | (y - 5)] | centerData[colBase | (y - 6)] | centerData[colBase | (y - 7)]) === 0
            ) {
                y -= 8;
            }

            for (; y >= seaLevel; y--) {
                const raw = centerData[colBase | y];
                if (raw === 0) continue;

                const topId = getRawBlockId(raw);
                if (ID_ICE && topId === ID_WATER && (getRawLocalState(raw) & 15) === 0) {
                    if (isSnowyAt(bCfg, y, wx, wz)) {
                        centerData[colBase | y] = ID_ICE;
                        entry.flatDirty = true;
                    }
                    break;
                }

                const snowY = y + 1;
                if (snowY < CHUNK_HEIGHT && centerData[colBase | snowY] === 0) {
                    if (isSnowyAt(bCfg, snowY, wx, wz)) {
                        if (isOpaqueBlock[topId] === 1 || isLeavesBlock[topId] === 1) {
                            centerData[colBase | snowY] = snowLayerRaw;
                            const snowSy = snowY >> 4;
                            if (snowSy > entry.maxSy) entry.maxSy = snowSy;
                            if (topId === ID_GRASS && snowyGrassRaw !== 0) {
                                centerData[colBase | y] = snowyGrassRaw;
                            }
                            entry.flatDirty = true;
                        }
                    }
                }
                break;
            }
        }
    }
}

self.onmessage = (e) => {
    const msg = e.data;
    if (!msg) return;

    if (msg.type === "init") {
        currentGen = msg.gen | 0;
        currentSeed = msg.seed >>> 0;
        currentDimension = msg.dimension || "overworld";
        currentWorldType = msg.worldType || "default";
        SEA_LEVEL = msg.seaLevel | 0;
        BLOCK_TYPES = msg.blockTypes;
        BIOME_LIST = msg.biomes;
        FEATURE_RULES = (msg.featureRules && Object.keys(msg.featureRules).length > 0)
            ? msg.featureRules
            : SHARED_FEATURE_RULES;
        MOB_TYPES = msg.mobTypes;
        rawToBlockId = new Uint16Array(msg.rawToBlockId);
        rawToLocalState = new Uint16Array(msg.rawToLocalState);
        isOpaqueBlock = new Uint8Array(msg.isOpaqueBlock);
        isLeavesBlock = new Uint8Array(msg.isLeavesBlock);
        repTbl = new Uint8Array(msg.repTbl);
        nonSurfaceTbl = new Uint8Array(msg.nonSurfaceTbl);
        logAxisRaw = msg.logAxisRaw || {};
        doublePlantRaw = msg.doublePlantRaw || {};
        vineFaceRaw = msg.vineFaceRaw || null;
        chestFacingRaw = msg.chestFacingRaw || null;
        snowLayerRaw = msg.snowLayerRaw | 0;
        snowyGrassRaw = msg.snowyGrassRaw | 0;
        dungeonLootPool = msg.dungeonLootPool || [];

        const bt = BLOCK_TYPES;
        ID_SKY = bt.SKY | 0; ID_GRASS = bt.GRASS | 0;
        ID_SAND = bt.SAND | 0; ID_GRAVEL = bt.GRAVEL | 0; ID_CLAY = bt.CLAY | 0;
        ID_COBBLE = bt.COBBLE_STONE | 0; ID_CHEST = bt.CHEST | 0; ID_SPAWNER = bt.MOB_SPAWNER | 0;
        ID_WATER = bt.WATER | 0; ID_LAVA = bt.LAVA | 0; ID_ICE = bt.ICE | 0;
        ID_TALLGRASS = bt.TALLGRASS | 0; ID_FERN = bt.FERN | 0;
        ID_DOUBLE_TALLGRASS = bt.DOUBLE_TALLGRASS | 0; ID_LARGE_FERN = bt.LARGE_FERN | 0;
        ID_MUSHROOM_RED = bt.MUSHROOM_RED | 0; ID_MUSHROOM_BROWN = bt.MUSHROOM_BROWN | 0;
        ID_VINE = bt.VINE | 0; ID_SNOW_LAYER = bt.SNOW_LAYER | 0;

        const engine = createFeaturesEngine({
            blockTypes: BLOCK_TYPES,
            getAxisLogRaw: (logId, axis) => (logAxisRaw[logId] && logAxisRaw[logId][axis]) || logId,
            getDoublePlantRaw: (blockId) => doublePlantRaw[blockId] || null,
            getVineRaw: (faceMask) => (vineFaceRaw && vineFaceRaw[faceMask]) || ID_VINE
        });
        Features = engine.Features;
        pickJavaFlower = engine.pickJavaFlower;

        for (const entry of flatLru) {
            if (entry.flatData && flatPool.length < MAX_RESIDENT_FLAT) {
                flatPool.push(entry.flatData);
            }
            entry.flatData = null;
        }
        flatLru.clear();
        chunkMap.clear();
        hasCenter = false;
        terrainEngine.setSeed(currentSeed);
        return;
    }

    if (msg.gen !== currentGen) return;

    if (msg.type === "center") {
        centerCx = msg.pCx | 0;
        centerCz = msg.pCz | 0;
        maxRetainR2 = Number(msg.maxRetainR2) || 0;
        hasCenter = maxRetainR2 > 0;
        return;
    }

    if (msg.type === "ingestBase") {
        const key = msg.key;
        const existing = chunkMap.get(key);
        if (existing) {
            if (!existing.biome24 && msg.biome24Buffer) {
                existing.biome24 = new Uint8Array(msg.biome24Buffer);
            }
            return;
        }
        const incoming = new Uint16Array(msg.buffer);
        const sparseData = msg.isSparse ? incoming : packSparseVoxels(incoming);
        const isMod = !!msg.playerMod;
        const isDeco = !!msg.decoratedDone;
        const isFeat = !!msg.featuresDone || isMod;
        chunkMap.set(key, {
            key,
            cx: msg.cx | 0,
            cz: msg.cz | 0,
            sparseData,
            flatData: null,
            flatDirty: false,
            maxSy: calcMaxSyFromSparse(sparseData),
            biome24: msg.biome24Buffer ? new Uint8Array(msg.biome24Buffer) : null,
            featuresDone: isFeat,
            decoratedDone: isDeco,
            playerMod: isMod,
            sentToMain: !!msg.sentToMain,
            receivedFeaturesMask: (isDeco || isMod) ? 0x1FF : 0,
            overhangMask: isFeat ? 0x1FF : 0
        });
        return;
    }

    if (msg.type === "markPlayerMod") {
        const entry = chunkMap.get(msg.key);
        if (entry) entry.playerMod = true;
        return;
    }

    if (msg.type === "evict") {
        const keys = msg.keys;
        if (Array.isArray(keys)) {
            for (let i = 0; i < keys.length; i++) {
                const entry = chunkMap.get(keys[i]);
                if (entry) {
                    releaseFlatFromEntry(entry, false);
                    chunkMap.delete(keys[i]);
                }
            }
        }
        return;
    }

    if (msg.type === "decorate") {
        const cx = msg.cx | 0;
        const cz = msg.cz | 0;
        const key = msg.key;

        if (hasCenter) {
            const dx = cx - centerCx;
            const dz = cz - centerCz;
            if ((dx * dx + dz * dz) > maxRetainR2) {
                self.postMessage({ type: "cancelled", gen: msg.gen, key });
                return;
            }
        }

        const outFeaturesDoneKeys = [];
        const outBlockEntities = [];
        const touchedSentMap = new Map();

        const centerEntry = getOrCreateChunkEntry(cx, cz);
        if (!centerEntry.decoratedDone && !centerEntry.playerMod) {
            for (let dx = -1; dx <= 1; dx++) {
                for (let dz = -1; dz <= 1; dz++) {
                    const ncx = cx + dx;
                    const ncz = cz + dz;
                    const nEntry = getOrCreateChunkEntry(ncx, ncz);
                    const bitInCenter = (dx + 1) * 3 + (dz + 1);
                    if (!nEntry.featuresDone && !nEntry.playerMod) {
                        applyFeaturesOnlyWorker(ncx, ncz, outFeaturesDoneKeys, outBlockEntities, touchedSentMap, false);
                    } else if (((centerEntry.receivedFeaturesMask >> bitInCenter) & 1) === 0) {
                        const dirToCenter = (1 - dx) * 3 + (1 - dz);
                        if ((nEntry.overhangMask & (1 << dirToCenter)) !== 0) {
                            applyFeaturesOnlyWorker(ncx, ncz, outFeaturesDoneKeys, outBlockEntities, touchedSentMap, true);
                        } else {
                            centerEntry.receivedFeaturesMask |= (1 << bitInCenter);
                        }
                    }
                }
            }
            applySnowLayerWorker(centerEntry);
        }
        centerEntry.sentToMain = true;
        touchedSentMap.delete(key);

        // LRU 内に展開保持中のチャンクは二重コピーせず転送用疎パックを直接生成してゼロコピー送信
        const transferables = [];
        const outPacked = packEntryForTransfer(centerEntry);
        transferables.push(outPacked.buffer);

        const touchedUpdates = [];
        for (const rec of touchedSentMap.values()) {
            if (rec.edits.length === 0) continue;
            const editArr = new Uint32Array(rec.edits);
            transferables.push(editArr.buffer);
            touchedUpdates.push({
                key: rec.entry.key,
                cx: rec.entry.cx,
                cz: rec.entry.cz,
                minY: rec.minY,
                maxY: rec.maxY,
                editsBuffer: editArr.buffer
            });
        }

        // 上限を超えた古いチャンクのみ疎パックへ退避
        trimFlatLru();

        self.postMessage({
            type: "decorated",
            gen: msg.gen,
            key,
            cx,
            cz,
            isSparse: true,
            buffer: outPacked.buffer,
            featuresDoneKeys: outFeaturesDoneKeys,
            blockEntities: outBlockEntities,
            touchedUpdates
        }, transferables);
    }
};