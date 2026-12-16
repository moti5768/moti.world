"use strict";
import { unpackSparseVoxels, unpackSparseLight } from './sparse_chunk.js';
import { VIS_ALL, VIS_NONE, computeSectionVisibilityMaskRaw } from './vis_graph.js';
import { blendBiomeArea24 } from '../biomes/biome_blender.js';

/* ======================================================
   【新規チャンク メッシュ生成 Web Worker】(world/mesh_worker.js)
   - 16x16x16 セクション単位の 3軸 2D Greedy Meshing
   - Java Edition 準拠 4頂点 Ambient Occlusion ＋ 対角線フリップ
   - 外側 Fancy 透過 / 内側 Opaque コア葉の自動切替
   - カスタム形状・横向き原木のピンポイント座標リスト抽出
   - 頂点・カラー・UV・インデックス配列を Transferable でゼロコピー返却
   ====================================================== */

const CH_S = 16;
const CH_H = 256;
const SECTION_HEIGHT = 16;
const SECTIONS_PER_CHUNK = 16;
const STRIDE_Z = CH_H;
const STRIDE_X = CH_H * CH_S;

const FLAG_OPAQUE = 1 << 0;
const FLAG_GREEDY_CUBE = 1 << 1;
const FLAG_CUSTOM_OR_ROTLOG = 1 << 2;
const FLAG_CULL_SAME = 1 << 3;
const FLAG_LEAVES = 1 << 4;
const FLAG_SNOW_LAYER = 1 << 5;
const FLAG_CROSS = 1 << 6;
const FLAG_LIQUID = 1 << 7;
const AO_BIT_BOTTOM = 1;
const AO_BIT_TOP = 2;

const FACE_FW = new Float32Array([0.8, 0.8, 1.0, 0.5, 0.65, 0.65]);
const LIQUID_HEIGHTS = new Float32Array([0.0, 0.12, 0.22, 0.33, 0.44, 0.55, 0.66, 0.77, 0.88, 1.0]);
const AO_CURVE = new Float32Array([0.58, 0.72, 0.86, 1.0]);

// init でメインスレッドから受領する不変テーブル群
let initialized = false;
let bedrockLevel = 0;
let lightLevelFactors = null;
let grassPalette = null;
let foliagePalette = null;
let waterPalette = null;
let rawToBlockId = null;
let rawFlags = null;
let rawAOBits = null;
let rawToCubeStyle = null;
let rawToSnowLayers = null;
let rawToCrossMat = null;
let crossTemplatePos = null;
let crossTemplateUv = null;
let crossTemplateIdx = null;
let snowMatId = 0;
let styleFaceMats = null;
let styleLeafCoreMats = null;
let matBiomeMode = null; // 0:なし, 1:grass, 2:foliage, 3:water
let matIsTranslucent = null;
let matIsCutout = null;
let matGroupMatId = null;
let matAtlasInfo = null;
let rawToBakedModel = null;
let bakedModelMeta = null;
let bakedGroupMeta = null;
let bakedPos = null;
let bakedUv = null;
let bakedIdx = null;
let rawConnectMask = null;
let connectBakedModels = null;

// Worker 内再利用スクラッチバッファ（ゼロGC）
const _voxelScratch = new Uint16Array(65536);
const _voxelScratch32 = new Uint32Array(_voxelScratch.buffer, 0, 32768);
const _lightScratch = new Uint8Array(65536);
const _chunkColTopY = new Int16Array(256);
const _wBiomeIds = new Uint8Array(256);
const _wBiomePure = new Uint8Array(256);
const _wGrassVerts = new Uint8Array(289 * 3);
const _wFoliageVerts = new Uint8Array(289 * 3);
const _wWaterVerts = new Uint8Array(289 * 3);
const _wBiomeOut = {
    ids: _wBiomeIds,
    pureFlags: _wBiomePure,
    grassVerts: _wGrassVerts,
    foliageVerts: _wFoliageVerts,
    waterVerts: _wWaterVerts
};
const _greedyMaskPos = new Uint32Array(16 * SECTION_HEIGHT);
const _greedyMaskNeg = new Uint32Array(16 * SECTION_HEIGHT);
const _secInnerLeafState = new Uint32Array(4096);
const _customIdxScratch = new Uint16Array(4096);
const _crossIdxScratch = new Uint16Array(4096);
const _rotLogIdxScratch = new Uint16Array(4096);
const _bakedIdxScratch = new Uint16Array(4096);
const _liqCornerH = new Float32Array(289);
const _liqCornerKey = new Int32Array(289);
const _wSmoothS = new Uint8Array(4);
const _wSmoothB = new Uint8Array(4);
const _OPEN_DX = [1, -1, 0, 0, 0, 0];
const _OPEN_DY = [0, 0, 1, -1, 0, 0];
const _OPEN_DZ = [0, 0, 0, 0, 1, -1];
let _innerLeafStamp = 2;

// Java Edition VisGraph 準拠 6面間通り抜け可視マスク判定（world/vis_graph.js と完全共有）
function _isRawOpaqueWorker(raw) {
    return (rawFlags[raw] & FLAG_OPAQUE) !== 0;
}

const _batchPool = [];
let _matBatches = [];
const _usedMatIds = [];

function acquireBatch() {
    if (_batchPool.length > 0) {
        const b = _batchPool.pop();
        b.vCount = 0;
        b.iCount = 0;
        return b;
    }
    const initV = 1024;
    const initI = 1536;
    return {
        pos: new Float32Array(initV * 3),
        col: new Uint8Array(initV * 3),
        bCol: new Uint8Array(initV * 3),
        atlas: new Uint8Array(initV * 4),
        uv: new Float32Array(initV * 2),
        idx: new Uint32Array(initI),
        vCap: initV,
        iCap: initI,
        vCount: 0,
        iCount: 0
    };
}

function ensureBatchCap(batch, addV, addI) {
    const needV = batch.vCount + addV;
    if (needV > batch.vCap) {
        let nextV = batch.vCap;
        while (nextV < needV) nextV <<= 1;
        const nPos = new Float32Array(nextV * 3);
        const nCol = new Uint8Array(nextV * 3);
        const nBCol = new Uint8Array(nextV * 3);
        const nAtlas = new Uint8Array(nextV * 4);
        const nUv = new Float32Array(nextV * 2);
        const curV3 = batch.vCount * 3;
        const curV4 = batch.vCount * 4;
        const curV2 = batch.vCount * 2;
        if (curV3 > 0) {
            nPos.set(batch.pos.subarray(0, curV3));
            nCol.set(batch.col.subarray(0, curV3));
            nBCol.set(batch.bCol.subarray(0, curV3));
            nAtlas.set(batch.atlas.subarray(0, curV4));
            nUv.set(batch.uv.subarray(0, curV2));
        }
        batch.pos = nPos;
        batch.col = nCol;
        batch.bCol = nBCol;
        batch.atlas = nAtlas;
        batch.uv = nUv;
        batch.vCap = nextV;
    }

    const needI = batch.iCount + addI;
    if (needI > batch.iCap) {
        let nextI = batch.iCap;
        while (nextI < needI) nextI <<= 1;
        const nIdx = new Uint32Array(nextI);
        if (batch.iCount > 0) {
            nIdx.set(batch.idx.subarray(0, batch.iCount));
        }
        batch.idx = nIdx;
        batch.iCap = nextI;
    }
}

function getOrAcquireMatBatch(matId) {
    let b = _matBatches[matId];
    if (!b) {
        b = acquireBatch();
        _matBatches[matId] = b;
        _usedMatIds.push(matId);
    }
    return b;
}

function releaseUsedBatches() {
    for (let i = 0; i < _usedMatIds.length; i++) {
        const mid = _usedMatIds[i];
        const b = _matBatches[mid];
        if (b) {
            b.vCount = 0;
            b.iCount = 0;
            if (_batchPool.length < 32 && b.vCap <= 32768) {
                _batchPool.push(b);
            }
            _matBatches[mid] = null;
        }
    }
    _usedMatIds.length = 0;
}

function buildChunkInWorker(msg) {
    const cx = msg.cx | 0;
    const cz = msg.cz | 0;
    const mergeFar = !!msg.mergeFar;
    const fastLeaves = !!msg.fastLeaves;
    const skipPlants = !!msg.skipPlants;
    const smoothLighting = (msg.smoothLighting !== false);
    const skipFarAO = !smoothLighting || !!msg.skipFarAO;
    const plantLod = msg.plantLod | 0;
    const baseX = cx * CH_S;
    const baseZ = cz * CH_S;

    // 座標(wx, wz)のみでハッシュ判定し、2マス草花や垂れ下がりツタが途中で千切れないよう一括間引き
    const shouldSkipPlantAt = (wx, wz, isLowPlant) => {
        if (skipPlants) return true;
        if (plantLod <= 0) return false;
        if (plantLod >= 3 && isLowPlant) return true;
        let h = (Math.imul(wx, 374761393) ^ Math.imul(wz, 668265263)) | 0;
        h = Math.imul(h ^ (h >>> 13), 1274126177);
        const bucket = (h >>> 24) & 3;
        if (isLowPlant) {
            return (plantLod === 1) ? ((bucket & 1) !== 0) : (bucket !== 0);
        }
        if (plantLod === 1) return false;
        return (plantLod === 2) ? ((bucket & 1) !== 0) : (bucket !== 0);
    };

    const rawVoxIn = new Uint16Array(msg.voxelBuf);
    const rawLightIn = new Uint8Array(msg.lightBuf);
    const voxelData = msg.isSparseVoxels ? unpackSparseVoxels(rawVoxIn, _voxelScratch) : rawVoxIn;
    const lightMap = msg.isSparseLight ? unpackSparseLight(rawLightIn, _lightScratch) : rawLightIn;

    let biomeIds = null;
    let biomePure = null;
    let grassVerts = null;
    let foliageVerts = null;
    let waterVerts = null;

    if (msg.biome24Buf && grassPalette && foliagePalette && waterPalette) {
        const area = new Uint8Array(msg.biome24Buf);
        const isUniform = blendBiomeArea24(
            area,
            grassPalette,
            foliagePalette,
            waterPalette,
            _wBiomeOut
        );
        biomeIds = _wBiomeIds;
        if (!isUniform) {
            biomePure = _wBiomePure;
            grassVerts = _wGrassVerts;
            foliageVerts = _wFoliageVerts;
            waterVerts = _wWaterVerts;
        }
    } else {
        biomeIds = msg.biomeIdsBuf ? new Uint8Array(msg.biomeIdsBuf) : null;
        biomePure = msg.biomePureBuf ? new Uint8Array(msg.biomePureBuf) : null;
        grassVerts = msg.grassVertsBuf ? new Uint8Array(msg.grassVertsBuf) : null;
        foliageVerts = msg.foliageVertsBuf ? new Uint8Array(msg.foliageVertsBuf) : null;
        waterVerts = msg.waterVertsBuf ? new Uint8Array(msg.waterVertsBuf) : null;
    }

    const borderH = (msg.borderH !== undefined) ? (msg.borderH | 0) : CH_H;

    const voxPX = msg.voxPX ? new Uint16Array(msg.voxPX) : null;
    const voxNX = msg.voxNX ? new Uint16Array(msg.voxNX) : null;
    const voxPZ = msg.voxPZ ? new Uint16Array(msg.voxPZ) : null;
    const voxNZ = msg.voxNZ ? new Uint16Array(msg.voxNZ) : null;
    const voxCorners = msg.voxCorners ? new Uint16Array(msg.voxCorners) : null;
    const cornerMask = msg.cornerMask | 0;

    const lightPX = msg.lightPX ? new Uint8Array(msg.lightPX) : null;
    const lightNX = msg.lightNX ? new Uint8Array(msg.lightNX) : null;
    const lightPZ = msg.lightPZ ? new Uint8Array(msg.lightPZ) : null;
    const lightNZ = msg.lightNZ ? new Uint8Array(msg.lightNZ) : null;
    const lightCorners = msg.lightCorners ? new Uint8Array(msg.lightCorners) : null;
    const lightCornerMask = msg.lightCornerMask | 0;

    function getRawPadded(x, y, z) {
        if (y < 0 || y >= CH_H) return 0;
        if (((x | z) & ~15) === 0) {
            return voxelData[y | (z << 8) | (x << 12)];
        }
        if (y >= borderH) return 0;
        if ((z & ~15) === 0) {
            if (x === 16 || x === 17) return voxPX ? voxPX[(((x - 16) << 4) | z) * borderH + y] : 0;
            if (x === -1 || x === -2) return voxNX ? voxNX[(((x + 2) << 4) | z) * borderH + y] : 0;
            return 0;
        }
        if ((x & ~15) === 0) {
            if (z === 16 || z === 17) return voxPZ ? voxPZ[((x << 1) | (z - 16)) * borderH + y] : 0;
            if (z === -1 || z === -2) return voxNZ ? voxNZ[((x << 1) | (z + 2)) * borderH + y] : 0;
            return 0;
        }
        if ((x === -1 || x === 16) && (z === -1 || z === 16) && voxCorners) {
            const cIdx = (x === 16 ? 2 : 0) | (z === 16 ? 1 : 0);
            if (((cornerMask >> cIdx) & 1) !== 0) {
                return voxCorners[cIdx * borderH + y];
            }
        }
        return 0;
    }

    function getLightPadded(lx, ly, lz, fallbackLight = -1) {
        if (ly < 0) return 0;
        if (ly >= CH_H) return 0xF0;

        if (((lx | lz) & ~15) === 0) {
            return lightMap[ly | (lz << 8) | (lx << 12)];
        }
        if (ly >= borderH) return 0xF0;
        if (lx === 16 && (lz & ~15) === 0 && lightPX) return lightPX[lz * borderH + ly];
        if (lx === -1 && (lz & ~15) === 0 && lightNX) return lightNX[lz * borderH + ly];
        if (lz === 16 && (lx & ~15) === 0 && lightPZ) return lightPZ[lx * borderH + ly];
        if (lz === -1 && (lx & ~15) === 0 && lightNZ) return lightNZ[lx * borderH + ly];
        if ((lx === -1 || lx === 16) && (lz === -1 || lz === 16) && lightCorners) {
            const cIdx = (lx === 16 ? 2 : 0) | (lz === 16 ? 1 : 0);
            if (((lightCornerMask >> cIdx) & 1) !== 0) {
                return lightCorners[cIdx * borderH + ly];
            }
        }

        if (fallbackLight >= 0) return fallbackLight;

        const clampedX = lx < 0 ? 0 : (lx > 15 ? 15 : lx);
        const clampedZ = lz < 0 ? 0 : (lz > 15 ? 15 : lz);
        const colBase = (clampedZ << 8) | (clampedX << 12);
        const selfLight = lightMap[colBase | ly];
        if (selfLight !== 0) return selfLight;
        if (ly + 1 < CH_H) {
            const aboveLight = lightMap[colBase | (ly + 1)];
            if (aboveLight !== 0) return aboveLight;
        }
        return 0;
    }

    function isLeafOrOpaqueRaw(r) {
        return r !== 0 && ((rawFlags[r] & (FLAG_OPAQUE | FLAG_LEAVES)) !== 0);
    }

    function isAOBlocked(ax, ay, az, mask = AO_BIT_BOTTOM | AO_BIT_TOP) {
        const r = getRawPadded(ax, ay, az);
        if (r === 0) return 0;
        if (rawAOBits) return ((rawAOBits[r] & mask) !== 0) ? 1 : 0;
        return ((rawFlags[r] & FLAG_OPAQUE) !== 0) ? 1 : 0;
    }

    function computeFaceAOPack(faceIdx, x, y, z) {
        let s0a, s0b, c0, s1a, s1b, c1, s2a, s2b, c2, s3a, s3b, c3;

        if (rawAOBits && x > 0 && x < 15 && z > 0 && z < 15 && y > 0 && y < 255) {
            const aoTbl = rawAOBits;
            const baseIdx = y | (z << 8) | (x << 12);

            if (faceIdx === 2) {
                const c = baseIdx + 1;
                const xm = (aoTbl[voxelData[c - STRIDE_X]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                const xp = (aoTbl[voxelData[c + STRIDE_X]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                const zm = (aoTbl[voxelData[c - STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                const zp = (aoTbl[voxelData[c + STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                s0a = xm; s0b = zp; c0 = (xm & zp) ? 1 : ((aoTbl[voxelData[c - STRIDE_X + STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
                s1a = xp; s1b = zp; c1 = (xp & zp) ? 1 : ((aoTbl[voxelData[c + STRIDE_X + STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
                s2a = xp; s2b = zm; c2 = (xp & zm) ? 1 : ((aoTbl[voxelData[c + STRIDE_X - STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
                s3a = xm; s3b = zm; c3 = (xm & zm) ? 1 : ((aoTbl[voxelData[c - STRIDE_X - STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
            } else if (faceIdx === 3) {
                const c = baseIdx - 1;
                const xm = (aoTbl[voxelData[c - STRIDE_X]] & AO_BIT_TOP) !== 0 ? 1 : 0;
                const xp = (aoTbl[voxelData[c + STRIDE_X]] & AO_BIT_TOP) !== 0 ? 1 : 0;
                const zm = (aoTbl[voxelData[c - STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0;
                const zp = (aoTbl[voxelData[c + STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0;
                s0a = xm; s0b = zm; c0 = (xm & zm) ? 1 : ((aoTbl[voxelData[c - STRIDE_X - STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                s1a = xp; s1b = zm; c1 = (xp & zm) ? 1 : ((aoTbl[voxelData[c + STRIDE_X - STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                s2a = xp; s2b = zp; c2 = (xp & zp) ? 1 : ((aoTbl[voxelData[c + STRIDE_X + STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                s3a = xm; s3b = zp; c3 = (xm & zp) ? 1 : ((aoTbl[voxelData[c - STRIDE_X + STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
            } else if (faceIdx === 0) {
                const c = baseIdx + STRIDE_X;
                const ym = (aoTbl[voxelData[c - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0;
                const yp = (aoTbl[voxelData[c + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                const zmBits = aoTbl[voxelData[c - STRIDE_Z]];
                const zpBits = aoTbl[voxelData[c + STRIDE_Z]];
                const zmB = (zmBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                const zpB = (zpBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                const zmT = (zmBits & AO_BIT_TOP) !== 0 ? 1 : 0;
                const zpT = (zpBits & AO_BIT_TOP) !== 0 ? 1 : 0;
                s0a = ym; s0b = zpB; c0 = (ym & zpB) ? 1 : ((aoTbl[voxelData[c - 1 + STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                s1a = ym; s1b = zmB; c1 = (ym & zmB) ? 1 : ((aoTbl[voxelData[c - 1 - STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                s2a = yp; s2b = zmT; c2 = (yp & zmT) ? 1 : ((aoTbl[voxelData[c + 1 - STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
                s3a = yp; s3b = zpT; c3 = (yp & zpT) ? 1 : ((aoTbl[voxelData[c + 1 + STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
            } else if (faceIdx === 1) {
                const c = baseIdx - STRIDE_X;
                const ym = (aoTbl[voxelData[c - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0;
                const yp = (aoTbl[voxelData[c + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                const zmBits = aoTbl[voxelData[c - STRIDE_Z]];
                const zpBits = aoTbl[voxelData[c + STRIDE_Z]];
                const zmB = (zmBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                const zpB = (zpBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                const zmT = (zmBits & AO_BIT_TOP) !== 0 ? 1 : 0;
                const zpT = (zpBits & AO_BIT_TOP) !== 0 ? 1 : 0;
                s0a = ym; s0b = zmB; c0 = (ym & zmB) ? 1 : ((aoTbl[voxelData[c - 1 - STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                s1a = ym; s1b = zpB; c1 = (ym & zpB) ? 1 : ((aoTbl[voxelData[c - 1 + STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                s2a = yp; s2b = zpT; c2 = (yp & zpT) ? 1 : ((aoTbl[voxelData[c + 1 + STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
                s3a = yp; s3b = zmT; c3 = (yp & zmT) ? 1 : ((aoTbl[voxelData[c + 1 - STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
            } else if (faceIdx === 4) {
                const c = baseIdx + STRIDE_Z;
                const xmBits = aoTbl[voxelData[c - STRIDE_X]];
                const xpBits = aoTbl[voxelData[c + STRIDE_X]];
                const xmB = (xmBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                const xpB = (xpBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                const xmT = (xmBits & AO_BIT_TOP) !== 0 ? 1 : 0;
                const xpT = (xpBits & AO_BIT_TOP) !== 0 ? 1 : 0;
                const ym = (aoTbl[voxelData[c - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0;
                const yp = (aoTbl[voxelData[c + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                s0a = xmB; s0b = ym; c0 = (xmB & ym) ? 1 : ((aoTbl[voxelData[c - STRIDE_X - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                s1a = xpB; s1b = ym; c1 = (xpB & ym) ? 1 : ((aoTbl[voxelData[c + STRIDE_X - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                s2a = xpT; s2b = yp; c2 = (xpT & yp) ? 1 : ((aoTbl[voxelData[c + STRIDE_X + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
                s3a = xmT; s3b = yp; c3 = (xmT & yp) ? 1 : ((aoTbl[voxelData[c - STRIDE_X + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
            } else {
                const c = baseIdx - STRIDE_Z;
                const xmBits = aoTbl[voxelData[c - STRIDE_X]];
                const xpBits = aoTbl[voxelData[c + STRIDE_X]];
                const xmB = (xmBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                const xpB = (xpBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                const xmT = (xmBits & AO_BIT_TOP) !== 0 ? 1 : 0;
                const xpT = (xpBits & AO_BIT_TOP) !== 0 ? 1 : 0;
                const ym = (aoTbl[voxelData[c - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0;
                const yp = (aoTbl[voxelData[c + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                s0a = xpB; s0b = ym; c0 = (xpB & ym) ? 1 : ((aoTbl[voxelData[c + STRIDE_X - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                s1a = xmB; s1b = ym; c1 = (xmB & ym) ? 1 : ((aoTbl[voxelData[c - STRIDE_X - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                s2a = xmT; s2b = yp; c2 = (xmT & yp) ? 1 : ((aoTbl[voxelData[c - STRIDE_X + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
                s3a = xpT; s3b = yp; c3 = (xpT & yp) ? 1 : ((aoTbl[voxelData[c + STRIDE_X + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
            }

            const ao0 = (s0a & s0b) ? 0 : (3 - (s0a + s0b + c0));
            const ao1 = (s1a & s1b) ? 0 : (3 - (s1a + s1b + c1));
            const ao2 = (s2a & s2b) ? 0 : (3 - (s2a + s2b + c2));
            const ao3 = (s3a & s3b) ? 0 : (3 - (s3a + s3b + c3));
            return ao0 | (ao1 << 2) | (ao2 << 4) | (ao3 << 6);
        }

        if (faceIdx === 2) {
            const ny = y + 1;
            const xm = isAOBlocked(x - 1, ny, z, AO_BIT_BOTTOM);
            const xp = isAOBlocked(x + 1, ny, z, AO_BIT_BOTTOM);
            const zm = isAOBlocked(x, ny, z - 1, AO_BIT_BOTTOM);
            const zp = isAOBlocked(x, ny, z + 1, AO_BIT_BOTTOM);
            s0a = xm; s0b = zp; c0 = (xm & zp) ? 1 : isAOBlocked(x - 1, ny, z + 1, AO_BIT_BOTTOM);
            s1a = xp; s1b = zp; c1 = (xp & zp) ? 1 : isAOBlocked(x + 1, ny, z + 1, AO_BIT_BOTTOM);
            s2a = xp; s2b = zm; c2 = (xp & zm) ? 1 : isAOBlocked(x + 1, ny, z - 1, AO_BIT_BOTTOM);
            s3a = xm; s3b = zm; c3 = (xm & zm) ? 1 : isAOBlocked(x - 1, ny, z - 1, AO_BIT_BOTTOM);
        } else if (faceIdx === 3) {
            const ny = y - 1;
            const xm = isAOBlocked(x - 1, ny, z, AO_BIT_TOP);
            const xp = isAOBlocked(x + 1, ny, z, AO_BIT_TOP);
            const zm = isAOBlocked(x, ny, z - 1, AO_BIT_TOP);
            const zp = isAOBlocked(x, ny, z + 1, AO_BIT_TOP);
            s0a = xm; s0b = zm; c0 = (xm & zm) ? 1 : isAOBlocked(x - 1, ny, z - 1, AO_BIT_TOP);
            s1a = xp; s1b = zm; c1 = (xp & zm) ? 1 : isAOBlocked(x + 1, ny, z - 1, AO_BIT_TOP);
            s2a = xp; s2b = zp; c2 = (xp & zp) ? 1 : isAOBlocked(x + 1, ny, z + 1, AO_BIT_TOP);
            s3a = xm; s3b = zp; c3 = (xm & zp) ? 1 : isAOBlocked(x - 1, ny, z + 1, AO_BIT_TOP);
        } else if (faceIdx === 0) {
            const nx = x + 1;
            const ym = isAOBlocked(nx, y - 1, z, AO_BIT_TOP);
            const yp = isAOBlocked(nx, y + 1, z, AO_BIT_BOTTOM);
            const zmB = isAOBlocked(nx, y, z - 1, AO_BIT_BOTTOM);
            const zpB = isAOBlocked(nx, y, z + 1, AO_BIT_BOTTOM);
            const zmT = isAOBlocked(nx, y, z - 1, AO_BIT_TOP);
            const zpT = isAOBlocked(nx, y, z + 1, AO_BIT_TOP);
            s0a = ym; s0b = zpB; c0 = (ym & zpB) ? 1 : isAOBlocked(nx, y - 1, z + 1, AO_BIT_TOP);
            s1a = ym; s1b = zmB; c1 = (ym & zmB) ? 1 : isAOBlocked(nx, y - 1, z - 1, AO_BIT_TOP);
            s2a = yp; s2b = zmT; c2 = (yp & zmT) ? 1 : isAOBlocked(nx, y + 1, z - 1, AO_BIT_BOTTOM);
            s3a = yp; s3b = zpT; c3 = (yp & zpT) ? 1 : isAOBlocked(nx, y + 1, z + 1, AO_BIT_BOTTOM);
        } else if (faceIdx === 1) {
            const nx = x - 1;
            const ym = isAOBlocked(nx, y - 1, z, AO_BIT_TOP);
            const yp = isAOBlocked(nx, y + 1, z, AO_BIT_BOTTOM);
            const zmB = isAOBlocked(nx, y, z - 1, AO_BIT_BOTTOM);
            const zpB = isAOBlocked(nx, y, z + 1, AO_BIT_BOTTOM);
            const zmT = isAOBlocked(nx, y, z - 1, AO_BIT_TOP);
            const zpT = isAOBlocked(nx, y, z + 1, AO_BIT_TOP);
            s0a = ym; s0b = zmB; c0 = (ym & zmB) ? 1 : isAOBlocked(nx, y - 1, z - 1, AO_BIT_TOP);
            s1a = ym; s1b = zpB; c1 = (ym & zpB) ? 1 : isAOBlocked(nx, y - 1, z + 1, AO_BIT_TOP);
            s2a = yp; s2b = zpT; c2 = (yp & zpT) ? 1 : isAOBlocked(nx, y + 1, z + 1, AO_BIT_BOTTOM);
            s3a = yp; s3b = zmT; c3 = (yp & zmT) ? 1 : isAOBlocked(nx, y + 1, z - 1, AO_BIT_BOTTOM);
        } else if (faceIdx === 4) {
            const nz = z + 1;
            const xmB = isAOBlocked(x - 1, y, nz, AO_BIT_BOTTOM);
            const xpB = isAOBlocked(x + 1, y, nz, AO_BIT_BOTTOM);
            const xmT = isAOBlocked(x - 1, y, nz, AO_BIT_TOP);
            const xpT = isAOBlocked(x + 1, y, nz, AO_BIT_TOP);
            const ym = isAOBlocked(x, y - 1, nz, AO_BIT_TOP);
            const yp = isAOBlocked(x, y + 1, nz, AO_BIT_BOTTOM);
            s0a = xmB; s0b = ym; c0 = (xmB & ym) ? 1 : isAOBlocked(x - 1, y - 1, nz, AO_BIT_TOP);
            s1a = xpB; s1b = ym; c1 = (xpB & ym) ? 1 : isAOBlocked(x + 1, y - 1, nz, AO_BIT_TOP);
            s2a = xpT; s2b = yp; c2 = (xpT & yp) ? 1 : isAOBlocked(x + 1, y + 1, nz, AO_BIT_BOTTOM);
            s3a = xmT; s3b = yp; c3 = (xmT & yp) ? 1 : isAOBlocked(x - 1, y + 1, nz, AO_BIT_BOTTOM);
        } else {
            const nz = z - 1;
            const xmB = isAOBlocked(x - 1, y, nz, AO_BIT_BOTTOM);
            const xpB = isAOBlocked(x + 1, y, nz, AO_BIT_BOTTOM);
            const xmT = isAOBlocked(x - 1, y, nz, AO_BIT_TOP);
            const xpT = isAOBlocked(x + 1, y, nz, AO_BIT_TOP);
            const ym = isAOBlocked(x, y - 1, nz, AO_BIT_TOP);
            const yp = isAOBlocked(x, y + 1, nz, AO_BIT_BOTTOM);
            s0a = xpB; s0b = ym; c0 = (xpB & ym) ? 1 : isAOBlocked(x + 1, y - 1, nz, AO_BIT_TOP);
            s1a = xmB; s1b = ym; c1 = (xmB & ym) ? 1 : isAOBlocked(x - 1, y - 1, nz, AO_BIT_TOP);
            s2a = xmT; s2b = yp; c2 = (xmT & yp) ? 1 : isAOBlocked(x - 1, y + 1, nz, AO_BIT_BOTTOM);
            s3a = xpT; s3b = yp; c3 = (xpT & yp) ? 1 : isAOBlocked(x + 1, y + 1, nz, AO_BIT_BOTTOM);
        }

        const ao0 = (s0a & s0b) ? 0 : (3 - (s0a + s0b + c0));
        const ao1 = (s1a & s1b) ? 0 : (3 - (s1a + s1b + c1));
        const ao2 = (s2a & s2b) ? 0 : (3 - (s2a + s2b + c2));
        const ao3 = (s3a & s3b) ? 0 : (3 - (s3a + s3b + c3));
        return ao0 | (ao1 << 2) | (ao2 << 4) | (ao3 << 6);
    }

    function sampleOpenNeighborLight(x, y, z) {
        let maxSky = 0;
        let maxBlk = 0;
        for (let i = 0; i < 6; i++) {
            const nx = x + _OPEN_DX[i];
            const ny = y + _OPEN_DY[i];
            const nz = z + _OPEN_DZ[i];
            const nr = getRawPadded(nx, ny, nz);
            if (nr !== 0 && (rawFlags[nr] & FLAG_OPAQUE) !== 0) continue;
            const lv = getLightPadded(nx, ny, nz);
            const s = (lv >> 4) & 15;
            const b = lv & 15;
            if (s > maxSky) maxSky = s;
            if (b > maxBlk) maxBlk = b;
        }
        return (maxSky << 4) | maxBlk;
    }

    function computeCustomVertexAO(x, y, z, vx, vy, vz, wdx, wdy, wdz, isStairs) {
        const isOuter = (
            (wdx > 0 && vx >= 0.999) || (wdx < 0 && vx <= 0.001) ||
            (wdy > 0 && vy >= 0.999) || (wdy < 0 && vy <= 0.001) ||
            (wdz > 0 && vz >= 0.999) || (wdz < 0 && vz <= 0.001)
        );
        const ox = (wdx !== 0) ? 0 : (vx <= 0.01 ? -1 : (vx >= 0.99 ? 1 : 0));
        const oy = (wdy !== 0) ? 0 : (vy <= 0.01 ? -1 : (vy >= 0.99 ? 1 : 0));
        const oz = (wdz !== 0) ? 0 : (vz <= 0.01 ? -1 : (vz >= 0.99 ? 1 : 0));

        if (isOuter) {
            const nx = x + wdx;
            const ny = y + wdy;
            const nz = z + wdz;
            if (wdy !== 0) {
                const mask = (wdy > 0) ? AO_BIT_BOTTOM : AO_BIT_TOP;
                const s1 = (ox !== 0) ? isAOBlocked(nx + ox, ny, nz, mask) : 0;
                const s2 = (oz !== 0) ? isAOBlocked(nx, ny, nz + oz, mask) : 0;
                const c = (ox !== 0 && oz !== 0) ? ((s1 & s2) ? 1 : isAOBlocked(nx + ox, ny, nz + oz, mask)) : 0;
                return (s1 & s2) ? 0 : (3 - (s1 + s2 + c));
            }
            const hMask = (vy <= 0.51) ? AO_BIT_BOTTOM : AO_BIT_TOP;
            const vMask = (oy < 0) ? AO_BIT_TOP : AO_BIT_BOTTOM;
            if (wdx !== 0) {
                const s1 = (oy !== 0) ? isAOBlocked(nx, ny + oy, nz, vMask) : 0;
                const s2 = (oz !== 0) ? isAOBlocked(nx, ny, nz + oz, hMask) : 0;
                const c = (oy !== 0 && oz !== 0) ? ((s1 & s2) ? 1 : isAOBlocked(nx, ny + oy, nz + oz, vMask)) : 0;
                return (s1 & s2) ? 0 : (3 - (s1 + s2 + c));
            } else {
                const s1 = (oy !== 0) ? isAOBlocked(nx, ny + oy, nz, vMask) : 0;
                const s2 = (ox !== 0) ? isAOBlocked(nx + ox, ny, nz, hMask) : 0;
                const c = (oy !== 0 && ox !== 0) ? ((s1 & s2) ? 1 : isAOBlocked(nx + ox, ny + oy, nz, vMask)) : 0;
                return (s1 & s2) ? 0 : (3 - (s1 + s2 + c));
            }
        }

        let occ = 0;
        if (wdy !== 0) {
            const sideMask = (wdy > 0) ? AO_BIT_TOP : AO_BIT_BOTTOM;
            const s1 = (ox !== 0) ? isAOBlocked(x + ox, y, z, sideMask) : 0;
            const s2 = (oz !== 0) ? isAOBlocked(x, y, z + oz, sideMask) : 0;
            const c = (ox !== 0 && oz !== 0) ? ((s1 & s2) ? 1 : isAOBlocked(x + ox, y, z + oz, sideMask)) : 0;
            occ = (s1 & s2) ? 3 : (s1 + s2 + c);
            if (isStairs && ((vx > 0.45 && vx < 0.55) || (vz > 0.45 && vz < 0.55))) occ += 1;
        } else {
            const hMask = (vy <= 0.51) ? AO_BIT_BOTTOM : AO_BIT_TOP;
            const vMask = (oy < 0) ? AO_BIT_TOP : AO_BIT_BOTTOM;
            const s1 = (oy !== 0) ? isAOBlocked(x, y + oy, z, vMask) : 0;
            const s2 = (wdx !== 0)
                ? ((oz !== 0) ? isAOBlocked(x, y, z + oz, hMask) : 0)
                : ((ox !== 0) ? isAOBlocked(x + ox, y, z, hMask) : 0);
            occ = s1 + s2;
            if (isStairs && vy > 0.45 && vy < 0.55) occ += 1;
        }
        return occ >= 3 ? 0 : (3 - occ);
    }

    // Java Edition Heightmap 準拠: 疎パック先頭ヘッダから最上位非空セクションを O(1) 特定し、空の上空走査を省略
    const activeVoxMask = (msg.isSparseVoxels && rawVoxIn.length >= 2)
        ? ((rawVoxIn[0] | rawVoxIn[1]) & 0xFFFF)
        : 0xFFFF;
    let chunkMaxY = -1;

    if (activeVoxMask !== 0) {
        const topVoxSy = 31 - Math.clz32(activeVoxMask);
        const scanStartY = ((topVoxSy + 1) << 4) - 1;
        const isTopUniform = msg.isSparseVoxels && rawVoxIn.length >= 2 && ((rawVoxIn[1] & (1 << topVoxSy)) !== 0);

        if (isTopUniform) {
            _chunkColTopY.fill(scanStartY);
            chunkMaxY = scanStartY;
        } else {
            const scanStartY32 = scanStartY >>> 1;
            const v32 = (voxelData === _voxelScratch)
                ? _voxelScratch32
                : ((voxelData.byteOffset === 0 && (voxelData.byteLength & 3) === 0)
                    ? new Uint32Array(voxelData.buffer, 0, 32768)
                    : null);
            for (let x = 0; x < CH_S; x = (x + 1) | 0) {
                const xBase = x << 12;
                const xCol = x << 4;
                for (let z = 0; z < CH_S; z = (z + 1) | 0) {
                    const xzBase = xBase | (z << 8);
                    let y = scanStartY;
                    if (v32) {
                        const minY32 = xzBase >>> 1;
                        let y32 = minY32 + scanStartY32;
                        while (y32 >= minY32 + 3 && (v32[y32] | v32[y32 - 1] | v32[y32 - 2] | v32[y32 - 3]) === 0) {
                            y32 -= 4;
                        }
                        while (y32 >= minY32 && v32[y32] === 0) y32--;
                        y = ((y32 - minY32) << 1) + 1;
                        if (y >= 0 && voxelData[xzBase | y] === 0) y--;
                    } else {
                        while (y >= 0 && voxelData[xzBase | y] === 0) y = (y - 1) | 0;
                    }
                    _chunkColTopY[xCol | z] = y;
                    if (y > chunkMaxY) chunkMaxY = y;
                }
            }
        }
    }
    const maxActiveSy = chunkMaxY >= 0 ? (chunkMaxY >> 4) : -1;

    const sectionsOut = new Array(SECTIONS_PER_CHUNK).fill(null);
    const sectionVis = new Uint16Array(SECTIONS_PER_CHUNK);
    sectionVis.fill(VIS_ALL);
    const transferables = [];
    const H_MAX = CH_H - 1;

    const MERGE_SURFACE_START_SY = 3; // Y=0..47(sy=0..2)は個別維持してVisGraph地下カリングを100%保持
    let mergedMinY = CH_H;
    let mergedMaxY = -1;
    let mergedHasGeometry = false;

    const countUsedBatchVerts = () => {
        let total = 0;
        for (let i = 0; i < _usedMatIds.length; i++) {
            const b = _matBatches[_usedMatIds[i]];
            if (b) total += b.vCount;
        }
        return total;
    };

    // マテリアル別バッチを 不透明/カットアウト(0) / 半透明キューブ(1) / 水(2) の 3 バケットへ分離パック
    const packUsedBatches = (wantBucket) => {
        let totalVerts = 0;
        let totalIndices = 0;
        for (let i = 0; i < _usedMatIds.length; i++) {
            const mid = _usedMatIds[i];
            const bucket = matIsTranslucent ? matIsTranslucent[mid] : 0;
            if (bucket !== wantBucket) continue;
            const b = _matBatches[mid];
            if (b && b.vCount > 0 && b.iCount > 0) {
                totalVerts += b.vCount;
                totalIndices += b.iCount;
            }
        }
        if (totalVerts === 0 || totalIndices === 0) return null;

        const useAtlas = (wantBucket === 0);
        const finalPos = new Float32Array(totalVerts * 3);
        const finalCol = new Uint8Array(totalVerts * 3);
        const finalBCol = new Uint8Array(totalVerts * 3);
        const finalAtlas = useAtlas ? new Uint8Array(totalVerts * 4) : null;
        const finalUv = new Float32Array(totalVerts * 2);
        const useUint16Idx = (totalVerts <= 65535);
        const finalIdx = useUint16Idx ? new Uint16Array(totalIndices) : new Uint32Array(totalIndices);
        const groups = [];

        let vOffset = 0;
        let iOffset = 0;

        for (let pass = 0; pass < 2; pass++) {
            for (let i = 0; i < _usedMatIds.length; i++) {
                const mid = _usedMatIds[i];
                const bucket = matIsTranslucent ? matIsTranslucent[mid] : 0;
                if (bucket !== wantBucket) continue;
                const isCut = (matIsCutout && matIsCutout[mid] !== 0) ? 1 : 0;
                if (isCut !== pass) continue;
                const b = _matBatches[mid];
                if (!b || b.vCount === 0 || b.iCount === 0) continue;

                const vc = b.vCount;
                const ic = b.iCount;
                finalPos.set(b.pos.subarray(0, vc * 3), vOffset * 3);
                finalCol.set(b.col.subarray(0, vc * 3), vOffset * 3);
                finalBCol.set(b.bCol.subarray(0, vc * 3), vOffset * 3);
                if (useAtlas) {
                    finalAtlas.set(b.atlas.subarray(0, vc * 4), vOffset * 4);
                }
                finalUv.set(b.uv.subarray(0, vc * 2), vOffset * 2);

                const srcIdx = b.idx;
                for (let k = 0; k < ic; k++) {
                    finalIdx[iOffset + k] = srcIdx[k] + vOffset;
                }

                groups.push(iOffset, ic, mid);
                vOffset += vc;
                iOffset += ic;
            }
        }

        if (useAtlas) {
            transferables.push(finalPos.buffer, finalCol.buffer, finalBCol.buffer, finalAtlas.buffer, finalUv.buffer, finalIdx.buffer);
        } else {
            transferables.push(finalPos.buffer, finalCol.buffer, finalBCol.buffer, finalUv.buffer, finalIdx.buffer);
        }
        return {
            pos: finalPos.buffer,
            col: finalCol.buffer,
            bCol: finalBCol.buffer,
            atlas: useAtlas ? finalAtlas.buffer : null,
            uv: finalUv.buffer,
            idx: finalIdx.buffer,
            isUint16Idx: useUint16Idx,
            groups
        };
    };

    for (let sy = 0; sy <= maxActiveSy; sy++) {
        if (((activeVoxMask >> sy) & 1) === 0) continue;
        const yStart = sy << 4;
        const yEnd = yStart + SECTION_HEIGHT - 1;

        let secMinY = CH_H;
        let secMaxY = -1;
        let customCount = 0;
        let crossCount = 0;
        let rotLogCount = 0;
        let bakedCount = 0;
        let opaqueCount = 0;
        let hasAnyGreedy = false;
        let hasAnySnow = false;
        let hasAnyLiquid = false;

        for (let x = 0; x < CH_S; x = (x + 1) | 0) {
            const xOff = x << 12;
            const xCol = x << 4;
            for (let z = 0; z < CH_S; z = (z + 1) | 0) {
                const colTop = _chunkColTopY[xCol | z];
                if (colTop < yStart) continue;
                const colBase = xOff | (z << 8);
                let yMax = colTop < yEnd ? colTop : yEnd;
                while (yMax >= yStart && voxelData[colBase | yMax] === 0) yMax--;
                if (yMax < yStart) continue;
                let yMin = yStart;
                while (yMin < yMax && voxelData[colBase | yMin] === 0) yMin++;
                if (yMin < secMinY) secMinY = yMin;
                if (yMax > secMaxY) secMaxY = yMax;

                for (let y = yMin; y <= yMax; y = (y + 1) | 0) {
                    const vIdx = colBase | y;
                    const r = voxelData[vIdx];
                    if (r === 0) continue;
                    const fl = rawFlags[r];
                    if ((fl & FLAG_OPAQUE) !== 0) opaqueCount++;
                    if ((fl & FLAG_GREEDY_CUBE) !== 0) {
                        hasAnyGreedy = true;
                    } else if ((fl & FLAG_SNOW_LAYER) !== 0) {
                        hasAnySnow = true;
                    } else if ((fl & FLAG_LIQUID) !== 0) {
                        hasAnyLiquid = true;
                    } else if ((fl & FLAG_CROSS) !== 0) {
                        _crossIdxScratch[crossCount++] = vIdx;
                    } else if ((fl & FLAG_CUSTOM_OR_ROTLOG) !== 0) {
                        _customIdxScratch[customCount++] = vIdx;
                    } else if (rawToBakedModel && rawToBakedModel[r] > 0) {
                        _bakedIdxScratch[bakedCount++] = vIdx;
                    } else if ((fl & FLAG_OPAQUE) !== 0 && rawToSnowLayers && rawToSnowLayers[r] > 0) {
                        _rotLogIdxScratch[rotLogCount++] = vIdx;
                    }
                }
            }
        }

        if (secMaxY < 0) continue;

        // 不透明0個(空中・水・葉のみ)は即VIS_ALL、4096個(地中岩塊)は即VIS_NONEでフラッドフィルを省略
        if (opaqueCount === 0) {
            sectionVis[sy] = VIS_ALL;
        } else if (opaqueCount === 4096) {
            sectionVis[sy] = VIS_NONE;
        } else {
            sectionVis[sy] = computeSectionVisibilityMaskRaw(voxelData, sy, _isRawOpaqueWorker);
        }

        let cubePayload = null;
        let translucentPayload = null;
        let waterPayload = null;
        const accumulateMerged = mergeFar && sy >= MERGE_SURFACE_START_SY;

        if (hasAnyGreedy || hasAnySnow || hasAnyLiquid || rotLogCount > 0 || bakedCount > 0 || (!skipPlants && crossCount > 0)) {
            const vertsBeforeSec = accumulateMerged ? countUsedBatchVerts() : 0;
            if (hasAnyGreedy) {
                _innerLeafStamp += 2;
                if (_innerLeafStamp >= 0x7FFFFFF0) {
                    _secInnerLeafState.fill(0);
                    _innerLeafStamp = 2;
                }
                const leafOuterStamp = _innerLeafStamp;
                const leafInnerStamp = _innerLeafStamp + 1;

                const isInnerLeafAt = (x, y, z) => {
                    const inSec = (((x | z) & ~15) === 0) && y >= yStart && y <= yEnd;
                    let sIdx = 0;
                    if (inSec) {
                        sIdx = ((y - yStart) << 8) | (z << 4) | x;
                        const st = _secInnerLeafState[sIdx];
                        if (st === leafInnerStamp) return true;
                        if (st === leafOuterStamp) return false;
                    }
                    let isInner;
                    if (x > 0 && x < 15 && z > 0 && z < 15 && y > 0 && y < H_MAX) {
                        const v = y | (z << 8) | (x << 12);
                        isInner = (
                            isLeafOrOpaqueRaw(voxelData[v + STRIDE_X]) &&
                            isLeafOrOpaqueRaw(voxelData[v - STRIDE_X]) &&
                            isLeafOrOpaqueRaw(voxelData[v + 1]) &&
                            isLeafOrOpaqueRaw(voxelData[v - 1]) &&
                            isLeafOrOpaqueRaw(voxelData[v + STRIDE_Z]) &&
                            isLeafOrOpaqueRaw(voxelData[v - STRIDE_Z])
                        );
                    } else {
                        isInner = (
                            isLeafOrOpaqueRaw(getRawPadded(x + 1, y, z)) &&
                            isLeafOrOpaqueRaw(getRawPadded(x - 1, y, z)) &&
                            isLeafOrOpaqueRaw(getRawPadded(x, y + 1, z)) &&
                            isLeafOrOpaqueRaw(getRawPadded(x, y - 1, z)) &&
                            isLeafOrOpaqueRaw(getRawPadded(x, y, z + 1)) &&
                            isLeafOrOpaqueRaw(getRawPadded(x, y, z - 1))
                        );
                    }
                    if (inSec) {
                        _secInnerLeafState[sIdx] = isInner ? leafInnerStamp : leafOuterStamp;
                    }
                    return isInner;
                };

                const shouldShowFace = (myType, myOpaque, myCullSame, nRaw, nx, ny, nz) => {
                    if (nRaw === 0) return true;
                    const nFl = rawFlags[nRaw];
                    if ((nFl & FLAG_OPAQUE) !== 0) return false;
                    if ((nFl & FLAG_LEAVES) !== 0) {
                        if (fastLeaves && ((nx | nz) & ~15) === 0) return false;
                        if (isInnerLeafAt(nx, ny, nz)) return false;
                    }
                    if (myOpaque !== 0) return true;
                    if (myCullSame !== 0) return rawToBlockId[nRaw] !== myType;
                    return true;
                };

                const isOpaquePadded = (ax, ay, az) => {
                    const r = getRawPadded(ax, ay, az);
                    return r !== 0 && (rawFlags[r] & FLAG_OPAQUE) !== 0;
                };

                const computeFaceSmoothLights = (faceIdx, x, y, z, centerLight) => {
                    let nx = x, ny = y, nz = z;
                    let ux = 0, uy = 0, uz = 0;
                    let vx = 0, vy = 0, vz = 0;
                    if (faceIdx === 2) {
                        ny = y + 1; ux = 1; vz = -1;
                    } else if (faceIdx === 3) {
                        ny = y - 1; ux = 1; vz = 1;
                    } else if (faceIdx === 0) {
                        nx = x + 1; uz = -1; vy = 1;
                    } else if (faceIdx === 1) {
                        nx = x - 1; uz = 1; vy = 1;
                    } else if (faceIdx === 4) {
                        nz = z + 1; ux = 1; vy = 1;
                    } else {
                        nz = z - 1; ux = -1; vy = 1;
                    }

                    const opUm = isOpaquePadded(nx - ux, ny - uy, nz - uz);
                    const opUp = isOpaquePadded(nx + ux, ny + uy, nz + uz);
                    const opVm = isOpaquePadded(nx - vx, ny - vy, nz - vz);
                    const opVp = isOpaquePadded(nx + vx, ny + vy, nz + vz);

                    const lUm = opUm ? centerLight : getLightPadded(nx - ux, ny - uy, nz - uz, centerLight);
                    const lUp = opUp ? centerLight : getLightPadded(nx + ux, ny + uy, nz + uz, centerLight);
                    const lVm = opVm ? centerLight : getLightPadded(nx - vx, ny - vy, nz - vz, centerLight);
                    const lVp = opVp ? centerLight : getLightPadded(nx + vx, ny + vy, nz + vz, centerLight);

                    const lC0 = ((opUm && opVm) || isOpaquePadded(nx - ux - vx, ny - uy - vy, nz - uz - vz))
                        ? centerLight : getLightPadded(nx - ux - vx, ny - uy - vy, nz - uz - vz, centerLight);
                    const lC1 = ((opUp && opVm) || isOpaquePadded(nx + ux - vx, ny + uy - vy, nz + uz - vz))
                        ? centerLight : getLightPadded(nx + ux - vx, ny + uy - vy, nz + uz - vz, centerLight);
                    const lC2 = ((opUp && opVp) || isOpaquePadded(nx + ux + vx, ny + uy + vy, nz + uz + vz))
                        ? centerLight : getLightPadded(nx + ux + vx, ny + uy + vy, nz + uz + vz, centerLight);
                    const lC3 = ((opUm && opVp) || isOpaquePadded(nx - ux + vx, ny - uy + vy, nz - uz + vz))
                        ? centerLight : getLightPadded(nx - ux + vx, ny - uy + vy, nz - uz + vz, centerLight);

                    if (
                        lUm === centerLight && lUp === centerLight && lVm === centerLight && lVp === centerLight &&
                        lC0 === centerLight && lC1 === centerLight && lC2 === centerLight && lC3 === centerLight
                    ) {
                        return false;
                    }

                    const cS = lightLevelFactors[(centerLight >> 4) & 15];
                    const cB = lightLevelFactors[centerLight & 15];
                    const sUm = lightLevelFactors[(lUm >> 4) & 15], bUm = lightLevelFactors[lUm & 15];
                    const sUp = lightLevelFactors[(lUp >> 4) & 15], bUp = lightLevelFactors[lUp & 15];
                    const sVm = lightLevelFactors[(lVm >> 4) & 15], bVm = lightLevelFactors[lVm & 15];
                    const sVp = lightLevelFactors[(lVp >> 4) & 15], bVp = lightLevelFactors[lVp & 15];

                    let v;
                    v = ((cS + sUm + sVm + lightLevelFactors[(lC0 >> 4) & 15]) * 63.75 + 0.5) | 0; _wSmoothS[0] = v > 255 ? 255 : v;
                    v = ((cB + bUm + bVm + lightLevelFactors[lC0 & 15]) * 63.75 + 0.5) | 0; _wSmoothB[0] = v > 255 ? 255 : v;
                    v = ((cS + sUp + sVm + lightLevelFactors[(lC1 >> 4) & 15]) * 63.75 + 0.5) | 0; _wSmoothS[1] = v > 255 ? 255 : v;
                    v = ((cB + bUp + bVm + lightLevelFactors[lC1 & 15]) * 63.75 + 0.5) | 0; _wSmoothB[1] = v > 255 ? 255 : v;
                    v = ((cS + sUp + sVp + lightLevelFactors[(lC2 >> 4) & 15]) * 63.75 + 0.5) | 0; _wSmoothS[2] = v > 255 ? 255 : v;
                    v = ((cB + bUp + bVp + lightLevelFactors[lC2 & 15]) * 63.75 + 0.5) | 0; _wSmoothB[2] = v > 255 ? 255 : v;
                    v = ((cS + sUm + sVp + lightLevelFactors[(lC3 >> 4) & 15]) * 63.75 + 0.5) | 0; _wSmoothS[3] = v > 255 ? 255 : v;
                    v = ((cB + bUm + bVp + lightLevelFactors[lC3 & 15]) * 63.75 + 0.5) | 0; _wSmoothB[3] = v > 255 ? 255 : v;
                    return true;
                };

                const emitGreedyQuad = (faceIdx, key, x0, y0, z0, w, h, smoothS = null, smoothB = null) => {
                    const matId = key >>> 20;
                    if (matId <= 0) return;
                    const biomeIdx = (key >>> 16) & 15;
                    const aoPack = (key >>> 8) & 0xFF;

                    const groupMatId = (matGroupMatId && matGroupMatId[matId] > 0) ? matGroupMatId[matId] : matId;
                    const batch = getOrAcquireMatBatch(groupMatId);
                    ensureBatchCap(batch, 4, 6);
                    if (matAtlasInfo) {
                        const a0 = batch.vCount * 4;
                        const mOff = matId << 2;
                        const ax = matAtlasInfo[mOff], ay = matAtlasInfo[mOff + 1], az = matAtlasInfo[mOff + 2], aw = matAtlasInfo[mOff + 3];
                        const bAtlas = batch.atlas;
                        bAtlas[a0] = ax; bAtlas[a0 + 1] = ay; bAtlas[a0 + 2] = az; bAtlas[a0 + 3] = aw;
                        bAtlas[a0 + 4] = ax; bAtlas[a0 + 5] = ay; bAtlas[a0 + 6] = az; bAtlas[a0 + 7] = aw;
                        bAtlas[a0 + 8] = ax; bAtlas[a0 + 9] = ay; bAtlas[a0 + 10] = az; bAtlas[a0 + 11] = aw;
                        bAtlas[a0 + 12] = ax; bAtlas[a0 + 13] = ay; bAtlas[a0 + 14] = az; bAtlas[a0 + 15] = aw;
                    }

                    let s0, b0, s1, b1, s2, b2, s3, b3;
                    if (smoothS) {
                        s0 = smoothS[0]; b0 = smoothB[0];
                        s1 = smoothS[1]; b1 = smoothB[1];
                        s2 = smoothS[2]; b2 = smoothB[2];
                        s3 = smoothS[3]; b3 = smoothB[3];
                    } else {
                        const light = key & 0xFF;
                        let sByte = (lightLevelFactors[(light >> 4) & 15] * 255.0 + 0.5) | 0;
                        let bByte = (lightLevelFactors[light & 15] * 255.0 + 0.5) | 0;
                        if (sByte > 255) sByte = 255;
                        if (bByte > 255) bByte = 255;
                        s0 = s1 = s2 = s3 = sByte;
                        b0 = b1 = b2 = b3 = bByte;
                    }

                    const fw255 = FACE_FW[faceIdx] * 255.0;
                    const ao0 = aoPack & 3;
                    const ao1 = (aoPack >>> 2) & 3;
                    const ao2 = (aoPack >>> 4) & 3;
                    const ao3 = (aoPack >>> 6) & 3;
                    let sh0 = (fw255 * AO_CURVE[ao0] + 0.5) | 0; if (sh0 > 255) sh0 = 255;
                    let sh1 = (fw255 * AO_CURVE[ao1] + 0.5) | 0; if (sh1 > 255) sh1 = 255;
                    let sh2 = (fw255 * AO_CURVE[ao2] + 0.5) | 0; if (sh2 > 255) sh2 = 255;
                    let sh3 = (fw255 * AO_CURVE[ao3] + 0.5) | 0; if (sh3 > 255) sh3 = 255;

                    const vBase = batch.vCount;
                    const p0 = vBase * 3;
                    const u0 = vBase * 2;
                    const i0 = batch.iCount;
                    const pos = batch.pos;
                    const col = batch.col;
                    const bCol = batch.bCol;
                    const uv = batch.uv;
                    const idx = batch.idx;

                    if (faceIdx === 2) {
                        const yTop = y0 + 1;
                        pos[p0] = x0; pos[p0 + 1] = yTop; pos[p0 + 2] = z0 + h;
                        pos[p0 + 3] = x0 + w; pos[p0 + 4] = yTop; pos[p0 + 5] = z0 + h;
                        pos[p0 + 6] = x0 + w; pos[p0 + 7] = yTop; pos[p0 + 8] = z0;
                        pos[p0 + 9] = x0; pos[p0 + 10] = yTop; pos[p0 + 11] = z0;
                    } else if (faceIdx === 3) {
                        pos[p0] = x0; pos[p0 + 1] = y0; pos[p0 + 2] = z0;
                        pos[p0 + 3] = x0 + w; pos[p0 + 4] = y0; pos[p0 + 5] = z0;
                        pos[p0 + 6] = x0 + w; pos[p0 + 7] = y0; pos[p0 + 8] = z0 + h;
                        pos[p0 + 9] = x0; pos[p0 + 10] = y0; pos[p0 + 11] = z0 + h;
                    } else if (faceIdx === 0) {
                        const xRight = x0 + 1;
                        pos[p0] = xRight; pos[p0 + 1] = y0; pos[p0 + 2] = z0 + w;
                        pos[p0 + 3] = xRight; pos[p0 + 4] = y0; pos[p0 + 5] = z0;
                        pos[p0 + 6] = xRight; pos[p0 + 7] = y0 + h; pos[p0 + 8] = z0;
                        pos[p0 + 9] = xRight; pos[p0 + 10] = y0 + h; pos[p0 + 11] = z0 + w;
                    } else if (faceIdx === 1) {
                        pos[p0] = x0; pos[p0 + 1] = y0; pos[p0 + 2] = z0;
                        pos[p0 + 3] = x0; pos[p0 + 4] = y0; pos[p0 + 5] = z0 + w;
                        pos[p0 + 6] = x0; pos[p0 + 7] = y0 + h; pos[p0 + 8] = z0 + w;
                        pos[p0 + 9] = x0; pos[p0 + 10] = y0 + h; pos[p0 + 11] = z0;
                    } else if (faceIdx === 4) {
                        const zFront = z0 + 1;
                        pos[p0] = x0; pos[p0 + 1] = y0; pos[p0 + 2] = zFront;
                        pos[p0 + 3] = x0 + w; pos[p0 + 4] = y0; pos[p0 + 5] = zFront;
                        pos[p0 + 6] = x0 + w; pos[p0 + 7] = y0 + h; pos[p0 + 8] = zFront;
                        pos[p0 + 9] = x0; pos[p0 + 10] = y0 + h; pos[p0 + 11] = zFront;
                    } else {
                        pos[p0] = x0 + w; pos[p0 + 1] = y0; pos[p0 + 2] = z0;
                        pos[p0 + 3] = x0; pos[p0 + 4] = y0; pos[p0 + 5] = z0;
                        pos[p0 + 6] = x0; pos[p0 + 7] = y0 + h; pos[p0 + 8] = z0;
                        pos[p0 + 9] = x0 + w; pos[p0 + 10] = y0 + h; pos[p0 + 11] = z0;
                    }

                    col[p0] = s0; col[p0 + 1] = b0; col[p0 + 2] = sh0;
                    col[p0 + 3] = s1; col[p0 + 4] = b1; col[p0 + 5] = sh1;
                    col[p0 + 6] = s2; col[p0 + 7] = b2; col[p0 + 8] = sh2;
                    col[p0 + 9] = s3; col[p0 + 10] = b3; col[p0 + 11] = sh3;

                    if (biomeIdx === 15) {
                        const bm = matBiomeMode[matId];
                        const verts = (bm === 3) ? waterVerts : ((bm === 2) ? foliageVerts : grassVerts);
                        if (verts) {
                            const lx = x0 - baseX;
                            const lz = z0 - baseZ;
                            let k0, k1, k2, k3;
                            if (faceIdx === 2) {
                                k0 = ((lz + 1) * 17 + lx) * 3;
                                k1 = ((lz + 1) * 17 + (lx + 1)) * 3;
                                k2 = (lz * 17 + (lx + 1)) * 3;
                                k3 = (lz * 17 + lx) * 3;
                            } else if (faceIdx === 3) {
                                k0 = (lz * 17 + lx) * 3;
                                k1 = (lz * 17 + (lx + 1)) * 3;
                                k2 = ((lz + 1) * 17 + (lx + 1)) * 3;
                                k3 = ((lz + 1) * 17 + lx) * 3;
                            } else if (faceIdx === 0) {
                                k0 = ((lz + 1) * 17 + (lx + 1)) * 3;
                                k1 = (lz * 17 + (lx + 1)) * 3;
                                k2 = k1;
                                k3 = k0;
                            } else if (faceIdx === 1) {
                                k0 = (lz * 17 + lx) * 3;
                                k1 = ((lz + 1) * 17 + lx) * 3;
                                k2 = k1;
                                k3 = k0;
                            } else if (faceIdx === 4) {
                                k0 = ((lz + 1) * 17 + lx) * 3;
                                k1 = ((lz + 1) * 17 + (lx + 1)) * 3;
                                k2 = k1;
                                k3 = k0;
                            } else {
                                k0 = (lz * 17 + (lx + 1)) * 3;
                                k1 = (lz * 17 + lx) * 3;
                                k2 = k1;
                                k3 = k0;
                            }
                            bCol[p0] = verts[k0]; bCol[p0 + 1] = verts[k0 + 1]; bCol[p0 + 2] = verts[k0 + 2];
                            bCol[p0 + 3] = verts[k1]; bCol[p0 + 4] = verts[k1 + 1]; bCol[p0 + 5] = verts[k1 + 2];
                            bCol[p0 + 6] = verts[k2]; bCol[p0 + 7] = verts[k2 + 1]; bCol[p0 + 8] = verts[k2 + 2];
                            bCol[p0 + 9] = verts[k3]; bCol[p0 + 10] = verts[k3 + 1]; bCol[p0 + 11] = verts[k3 + 2];
                        } else {
                            for (let k = 0; k < 12; k++) bCol[p0 + k] = 255;
                        }
                    } else {
                        let br = 255, bg = 255, bb = 255;
                        if (biomeIdx > 0) {
                            const bm = matBiomeMode[matId];
                            const palette = (bm === 3) ? waterPalette : ((bm === 2) ? foliagePalette : grassPalette);
                            const pi = (biomeIdx - 1) * 3;
                            if (palette && pi + 2 < palette.length) {
                                br = palette[pi];
                                bg = palette[pi + 1];
                                bb = palette[pi + 2];
                            }
                        }
                        bCol[p0] = br; bCol[p0 + 1] = bg; bCol[p0 + 2] = bb;
                        bCol[p0 + 3] = br; bCol[p0 + 4] = bg; bCol[p0 + 5] = bb;
                        bCol[p0 + 6] = br; bCol[p0 + 7] = bg; bCol[p0 + 8] = bb;
                        bCol[p0 + 9] = br; bCol[p0 + 10] = bg; bCol[p0 + 11] = bb;
                    }

                    uv[u0] = 0; uv[u0 + 1] = 0;
                    uv[u0 + 2] = w; uv[u0 + 3] = 0;
                    uv[u0 + 4] = w; uv[u0 + 5] = h;
                    uv[u0 + 6] = 0; uv[u0 + 7] = h;

                    let flipDiag;
                    if (smoothS) {
                        const l0 = ((s0 > b0 ? s0 : b0) + 32) * sh0;
                        const l1 = ((s1 > b1 ? s1 : b1) + 32) * sh1;
                        const l2 = ((s2 > b2 ? s2 : b2) + 32) * sh2;
                        const l3 = ((s3 > b3 ? s3 : b3) + 32) * sh3;
                        flipDiag = (l0 + l2) < (l1 + l3);
                    } else {
                        flipDiag = (ao0 + ao2) < (ao1 + ao3);
                    }
                    if (flipDiag) {
                        idx[i0] = vBase + 1;
                        idx[i0 + 1] = vBase + 2;
                        idx[i0 + 2] = vBase + 3;
                        idx[i0 + 3] = vBase + 1;
                        idx[i0 + 4] = vBase + 3;
                        idx[i0 + 5] = vBase;
                    } else {
                        idx[i0] = vBase;
                        idx[i0 + 1] = vBase + 1;
                        idx[i0 + 2] = vBase + 2;
                        idx[i0 + 3] = vBase;
                        idx[i0 + 4] = vBase + 2;
                        idx[i0 + 5] = vBase + 3;
                    }

                    batch.vCount = vBase + 4;
                    batch.iCount = i0 + 6;
                };

                const runGreedySlice = (mask, uSize, vSize, faceIdx, fixedAxisVal, yOffset) => {
                    for (let v = 0; v < vSize; v = (v + 1) | 0) {
                        const rowOff = v * uSize;
                        for (let u = 0; u < uSize;) {
                            const key = mask[rowOff + u];
                            if (key === 0) { u++; continue; }

                            const isBiomeGrad = (((key >>> 16) & 15) === 15);
                            const aoPack = (key >>> 8) & 0xFF;
                            const ao0 = aoPack & 3;
                            const ao1 = (aoPack >>> 2) & 3;
                            const ao2 = (aoPack >>> 4) & 3;
                            const ao3 = (aoPack >>> 6) & 3;
                            const canExpandU = !isBiomeGrad && (ao0 === ao1 && ao3 === ao2);
                            const canExpandV = !isBiomeGrad && (ao0 === ao3 && ao1 === ao2);

                            let w = 1;
                            if (canExpandU) {
                                while (u + w < uSize && mask[rowOff + u + w] === key) w++;
                            }

                            let h = 1;
                            if (canExpandV) {
                                outer: while (v + h < vSize) {
                                    const nextRow = (v + h) * uSize + u;
                                    for (let k = 0; k < w; k++) {
                                        if (mask[nextRow + k] !== key) break outer;
                                    }
                                    h++;
                                }
                            }

                            for (let dv = 0; dv < h; dv++) {
                                const clrRow = (v + dv) * uSize + u;
                                for (let du = 0; du < w; du++) {
                                    mask[clrRow + du] = 0;
                                }
                            }

                            if (faceIdx === 2 || faceIdx === 3) {
                                emitGreedyQuad(faceIdx, key, baseX + u, bedrockLevel + fixedAxisVal, baseZ + v, w, h);
                            } else if (faceIdx === 0 || faceIdx === 1) {
                                emitGreedyQuad(faceIdx, key, baseX + fixedAxisVal, bedrockLevel + yOffset + v, baseZ + u, w, h);
                            } else {
                                emitGreedyQuad(faceIdx, key, baseX + u, bedrockLevel + yOffset + v, baseZ + fixedAxisVal, w, h);
                            }

                            u += w;
                        }
                    }
                };

                const isFullOpaque = (opaqueCount === 4096);
                const sliceStep = isFullOpaque ? 15 : 1;

                // 1-A. Y軸スライス（完全不透明ブロック塊は上下の境界面2層のみ走査・両隣不透明セルを即スキップ）
                for (let y = secMinY; y <= secMaxY; y = (y + sliceStep) | 0) {
                    let hasPos = false;
                    let hasNeg = false;

                    for (let z = 0; z < CH_S; z = (z + 1) | 0) {
                        const rowOff = z << 4;
                        const zShift = z << 8;
                        for (let x = 0; x < CH_S; x = (x + 1) | 0) {
                            const vIdx = y | zShift | (x << 12);
                            const raw = voxelData[vIdx];
                            if (raw === 0) continue;
                            const fl = rawFlags[raw];
                            if ((fl & FLAG_GREEDY_CUBE) === 0) continue;

                            const upRaw = (y < H_MAX) ? voxelData[vIdx + 1] : 0;
                            const dnRaw = (y > 0) ? voxelData[vIdx - 1] : 0;
                            const upBlocked = (upRaw !== 0 && (rawFlags[upRaw] & FLAG_OPAQUE) !== 0);
                            const dnBlocked = (dnRaw !== 0 && (rawFlags[dnRaw] & FLAG_OPAQUE) !== 0);
                            if (upBlocked && dnBlocked) continue;

                            const styleId = rawToCubeStyle[raw];
                            if (styleId === 0) continue;

                            const myType = rawToBlockId[raw];
                            const isLeaf = (fl & FLAG_LEAVES) !== 0;
                            const isInnerLeaf = isLeaf && (fastLeaves || isInnerLeafAt(x, y, z));
                            const myOp = isInnerLeaf ? 1 : (fl & FLAG_OPAQUE);
                            const myCs = (fl & FLAG_CULL_SAME);

                            const showUp = !upBlocked && shouldShowFace(myType, myOp, myCs, upRaw, x, y + 1, z);
                            const showDn = (!accumulateMerged || y > 62) && !dnBlocked && shouldShowFace(myType, myOp, myCs, dnRaw, x, y - 1, z);
                            if (!showUp && !showDn) continue;

                            const cellIdx = rowOff | x;
                            const matBase = styleId * 6;
                            const matTable = isInnerLeaf ? styleLeafCoreMats : styleFaceMats;
                            const bCellIdx = (z << 4) | x;
                            const cellBiomeShift = biomeIds
                                ? ((biomePure && biomePure[bCellIdx] === 0)
                                    ? (15 << 16)
                                    : (((biomeIds[bCellIdx] + 1) & 15) << 16))
                                : 0;

                            if (showUp) {
                                const upLight = (y < H_MAX) ? lightMap[vIdx + 1] : 0xF0;
                                if (!accumulateMerged || y >= 62 || upLight !== 0 || (rawFlags[upRaw] & FLAG_LIQUID) !== 0) {
                                    const mId = matTable[matBase + 2];
                                    if (mId > 0) {
                                        const bShift = matBiomeMode[mId] > 0 ? cellBiomeShift : 0;
                                        const aoPack = (skipFarAO || (isLeaf && fastLeaves)) ? 0xFF : computeFaceAOPack(2, x, y, z);
                                        const fKey = ((mId << 20) | bShift | (aoPack << 8) | upLight) >>> 0;
                                        if (smoothLighting && !mergeFar && computeFaceSmoothLights(2, x, y, z, upLight)) {
                                            emitGreedyQuad(2, fKey, baseX + x, bedrockLevel + y, baseZ + z, 1, 1, _wSmoothS, _wSmoothB);
                                        } else {
                                            _greedyMaskPos[cellIdx] = fKey;
                                            hasPos = true;
                                        }
                                    }
                                }
                            }

                            if (showDn) {
                                const mId = matTable[matBase + 3];
                                if (mId > 0) {
                                    const bShift = matBiomeMode[mId] > 0 ? cellBiomeShift : 0;
                                    const aoPack = (skipFarAO || (isLeaf && fastLeaves)) ? 0xFF : computeFaceAOPack(3, x, y, z);
                                    const dnLight = (y > 0) ? lightMap[vIdx - 1] : 0;
                                    const fKey = ((mId << 20) | bShift | (aoPack << 8) | dnLight) >>> 0;
                                    if (smoothLighting && !mergeFar && computeFaceSmoothLights(3, x, y, z, dnLight)) {
                                        emitGreedyQuad(3, fKey, baseX + x, bedrockLevel + y, baseZ + z, 1, 1, _wSmoothS, _wSmoothB);
                                    } else {
                                        _greedyMaskNeg[cellIdx] = fKey;
                                        hasNeg = true;
                                    }
                                }
                            }
                        }
                    }

                    if (hasPos) runGreedySlice(_greedyMaskPos, CH_S, CH_S, 2, y, 0);
                    if (hasNeg) runGreedySlice(_greedyMaskNeg, CH_S, CH_S, 3, y, 0);
                }

                // 1-B. X軸スライス（完全不透明ブロック塊は x=0, 15 の境界面のみ走査・両隣不透明セルを即スキップ）
                const vSizeXZ = secMaxY - secMinY + 1;
                for (let x = 0; x < CH_S; x = (x + sliceStep) | 0) {
                    let hasPos = false;
                    let hasNeg = false;
                    const xShift = x << 12;

                    for (let ly = 0; ly < vSizeXZ; ly = (ly + 1) | 0) {
                        const y = secMinY + ly;
                        const rowOff = ly << 4;
                        for (let z = 0; z < CH_S; z = (z + 1) | 0) {
                            const vIdx = y | (z << 8) | xShift;
                            const raw = voxelData[vIdx];
                            if (raw === 0) continue;
                            const fl = rawFlags[raw];
                            if ((fl & FLAG_GREEDY_CUBE) === 0) continue;

                            const pxRaw = (x < 15) ? voxelData[vIdx + STRIDE_X] : getRawPadded(16, y, z);
                            const nxRaw = (x > 0) ? voxelData[vIdx - STRIDE_X] : getRawPadded(-1, y, z);
                            const pxBlocked = (pxRaw !== 0 && (rawFlags[pxRaw] & FLAG_OPAQUE) !== 0);
                            const nxBlocked = (nxRaw !== 0 && (rawFlags[nxRaw] & FLAG_OPAQUE) !== 0);
                            if (pxBlocked && nxBlocked) continue;

                            const styleId = rawToCubeStyle[raw];
                            if (styleId === 0) continue;

                            const myType = rawToBlockId[raw];
                            const isLeaf = (fl & FLAG_LEAVES) !== 0;
                            const isInnerLeaf = isLeaf && (fastLeaves || isInnerLeafAt(x, y, z));
                            const myOp = isInnerLeaf ? 1 : (fl & FLAG_OPAQUE);
                            const myCs = (fl & FLAG_CULL_SAME);

                            const showPx = !pxBlocked && shouldShowFace(myType, myOp, myCs, pxRaw, x + 1, y, z);
                            const showNx = !nxBlocked && shouldShowFace(myType, myOp, myCs, nxRaw, x - 1, y, z);
                            if (!showPx && !showNx) continue;

                            const cellIdx = rowOff | z;
                            const matBase = styleId * 6;
                            const matTable = isInnerLeaf ? styleLeafCoreMats : styleFaceMats;
                            const bCellIdx = (z << 4) | x;
                            const cellBiomeShift = biomeIds
                                ? ((biomePure && biomePure[bCellIdx] === 0)
                                    ? (15 << 16)
                                    : (((biomeIds[bCellIdx] + 1) & 15) << 16))
                                : 0;

                            if (showPx) {
                                const pxLight = (x < 15) ? lightMap[vIdx + STRIDE_X] : getLightPadded(16, y, z);
                                if (!accumulateMerged || y >= 62 || pxLight !== 0 || (rawFlags[pxRaw] & FLAG_LIQUID) !== 0) {
                                    const mId = matTable[matBase + 0];
                                    if (mId > 0) {
                                        const bShift = matBiomeMode[mId] > 0 ? cellBiomeShift : 0;
                                        const aoPack = (skipFarAO || (isLeaf && fastLeaves)) ? 0xFF : computeFaceAOPack(0, x, y, z);
                                        const fKey = ((mId << 20) | bShift | (aoPack << 8) | pxLight) >>> 0;
                                        if (smoothLighting && !mergeFar && computeFaceSmoothLights(0, x, y, z, pxLight)) {
                                            emitGreedyQuad(0, fKey, baseX + x, bedrockLevel + y, baseZ + z, 1, 1, _wSmoothS, _wSmoothB);
                                        } else {
                                            _greedyMaskPos[cellIdx] = fKey;
                                            hasPos = true;
                                        }
                                    }
                                }
                            }

                            if (showNx) {
                                const nxLight = (x > 0) ? lightMap[vIdx - STRIDE_X] : getLightPadded(-1, y, z);
                                if (!accumulateMerged || y >= 62 || nxLight !== 0 || (rawFlags[nxRaw] & FLAG_LIQUID) !== 0) {
                                    const mId = matTable[matBase + 1];
                                    if (mId > 0) {
                                        const bShift = matBiomeMode[mId] > 0 ? cellBiomeShift : 0;
                                        const aoPack = (skipFarAO || (isLeaf && fastLeaves)) ? 0xFF : computeFaceAOPack(1, x, y, z);
                                        const fKey = ((mId << 20) | bShift | (aoPack << 8) | nxLight) >>> 0;
                                        if (smoothLighting && !mergeFar && computeFaceSmoothLights(1, x, y, z, nxLight)) {
                                            emitGreedyQuad(1, fKey, baseX + x, bedrockLevel + y, baseZ + z, 1, 1, _wSmoothS, _wSmoothB);
                                        } else {
                                            _greedyMaskNeg[cellIdx] = fKey;
                                            hasNeg = true;
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if (hasPos) runGreedySlice(_greedyMaskPos, CH_S, vSizeXZ, 0, x, secMinY);
                    if (hasNeg) runGreedySlice(_greedyMaskNeg, CH_S, vSizeXZ, 1, x, secMinY);
                }

                // 1-C. Z軸スライス（完全不透明ブロック塊は z=0, 15 の境界面のみ走査・両隣不透明セルを即スキップ）
                for (let z = 0; z < CH_S; z = (z + sliceStep) | 0) {
                    let hasPos = false;
                    let hasNeg = false;
                    const zShift = z << 8;

                    for (let ly = 0; ly < vSizeXZ; ly = (ly + 1) | 0) {
                        const y = secMinY + ly;
                        const rowOff = ly << 4;
                        for (let x = 0; x < CH_S; x = (x + 1) | 0) {
                            const vIdx = y | zShift | (x << 12);
                            const raw = voxelData[vIdx];
                            if (raw === 0) continue;
                            const fl = rawFlags[raw];
                            if ((fl & FLAG_GREEDY_CUBE) === 0) continue;

                            const pzRaw = (z < 15) ? voxelData[vIdx + STRIDE_Z] : getRawPadded(x, y, 16);
                            const nzRaw = (z > 0) ? voxelData[vIdx - STRIDE_Z] : getRawPadded(x, y, -1);
                            const pzBlocked = (pzRaw !== 0 && (rawFlags[pzRaw] & FLAG_OPAQUE) !== 0);
                            const nzBlocked = (nzRaw !== 0 && (rawFlags[nzRaw] & FLAG_OPAQUE) !== 0);
                            if (pzBlocked && nzBlocked) continue;

                            const styleId = rawToCubeStyle[raw];
                            if (styleId === 0) continue;

                            const myType = rawToBlockId[raw];
                            const isLeaf = (fl & FLAG_LEAVES) !== 0;
                            const isInnerLeaf = isLeaf && (fastLeaves || isInnerLeafAt(x, y, z));
                            const myOp = isInnerLeaf ? 1 : (fl & FLAG_OPAQUE);
                            const myCs = (fl & FLAG_CULL_SAME);

                            const showPz = !pzBlocked && shouldShowFace(myType, myOp, myCs, pzRaw, x, y, z + 1);
                            const showNz = !nzBlocked && shouldShowFace(myType, myOp, myCs, nzRaw, x, y, z - 1);
                            if (!showPz && !showNz) continue;

                            const cellIdx = rowOff | x;
                            const matBase = styleId * 6;
                            const matTable = isInnerLeaf ? styleLeafCoreMats : styleFaceMats;
                            const bCellIdx = (z << 4) | x;
                            const cellBiomeShift = biomeIds
                                ? ((biomePure && biomePure[bCellIdx] === 0)
                                    ? (15 << 16)
                                    : (((biomeIds[bCellIdx] + 1) & 15) << 16))
                                : 0;

                            if (showPz) {
                                const pzLight = (z < 15) ? lightMap[vIdx + STRIDE_Z] : getLightPadded(x, y, 16);
                                if (!accumulateMerged || y >= 62 || pzLight !== 0 || (rawFlags[pzRaw] & FLAG_LIQUID) !== 0) {
                                    const mId = matTable[matBase + 4];
                                    if (mId > 0) {
                                        const bShift = matBiomeMode[mId] > 0 ? cellBiomeShift : 0;
                                        const aoPack = (skipFarAO || (isLeaf && fastLeaves)) ? 0xFF : computeFaceAOPack(4, x, y, z);
                                        const fKey = ((mId << 20) | bShift | (aoPack << 8) | pzLight) >>> 0;
                                        if (smoothLighting && !mergeFar && computeFaceSmoothLights(4, x, y, z, pzLight)) {
                                            emitGreedyQuad(4, fKey, baseX + x, bedrockLevel + y, baseZ + z, 1, 1, _wSmoothS, _wSmoothB);
                                        } else {
                                            _greedyMaskPos[cellIdx] = fKey;
                                            hasPos = true;
                                        }
                                    }
                                }
                            }

                            if (showNz) {
                                const nzLight = (z > 0) ? lightMap[vIdx - STRIDE_Z] : getLightPadded(x, y, -1);
                                if (!accumulateMerged || y >= 62 || nzLight !== 0 || (rawFlags[nzRaw] & FLAG_LIQUID) !== 0) {
                                    const mId = matTable[matBase + 5];
                                    if (mId > 0) {
                                        const bShift = matBiomeMode[mId] > 0 ? cellBiomeShift : 0;
                                        const aoPack = (skipFarAO || (isLeaf && fastLeaves)) ? 0xFF : computeFaceAOPack(5, x, y, z);
                                        const fKey = ((mId << 20) | bShift | (aoPack << 8) | nzLight) >>> 0;
                                        if (smoothLighting && !mergeFar && computeFaceSmoothLights(5, x, y, z, nzLight)) {
                                            emitGreedyQuad(5, fKey, baseX + x, bedrockLevel + y, baseZ + z, 1, 1, _wSmoothS, _wSmoothB);
                                        } else {
                                            _greedyMaskNeg[cellIdx] = fKey;
                                            hasNeg = true;
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if (hasPos) runGreedySlice(_greedyMaskPos, CH_S, vSizeXZ, 4, z, secMinY);
                    if (hasNeg) runGreedySlice(_greedyMaskNeg, CH_S, vSizeXZ, 5, z, secMinY);
                }
            }

            // 1-D. SNOW_LAYER 専用 2D/1D Greedy Meshing（Worker 内で cube へ完全統合）
            if (hasAnySnow && snowMatId > 0 && rawToSnowLayers) {
                const emitSnowQuad = (faceIdx, layers, aoPack, light, x0, y0, z0, w, h) => {
                    const groupSnowId = (matGroupMatId && matGroupMatId[snowMatId] > 0) ? matGroupMatId[snowMatId] : snowMatId;
                    const batch = getOrAcquireMatBatch(groupSnowId);
                    ensureBatchCap(batch, 4, 6);
                    if (matAtlasInfo) {
                        const a0 = batch.vCount * 4;
                        const mOff = snowMatId << 2;
                        const ax = matAtlasInfo[mOff], ay = matAtlasInfo[mOff + 1], az = matAtlasInfo[mOff + 2], aw = matAtlasInfo[mOff + 3];
                        const bAtlas = batch.atlas;
                        bAtlas[a0] = ax; bAtlas[a0 + 1] = ay; bAtlas[a0 + 2] = az; bAtlas[a0 + 3] = aw;
                        bAtlas[a0 + 4] = ax; bAtlas[a0 + 5] = ay; bAtlas[a0 + 6] = az; bAtlas[a0 + 7] = aw;
                        bAtlas[a0 + 8] = ax; bAtlas[a0 + 9] = ay; bAtlas[a0 + 10] = az; bAtlas[a0 + 11] = aw;
                        bAtlas[a0 + 12] = ax; bAtlas[a0 + 13] = ay; bAtlas[a0 + 14] = az; bAtlas[a0 + 15] = aw;
                    }

                    const hVal = layers * 0.125;
                    const fw255 = FACE_FW[faceIdx] * 255.0;
                    let sByte = (lightLevelFactors[(light >> 4) & 15] * 255.0 + 0.5) | 0;
                    let bByte = (lightLevelFactors[light & 15] * 255.0 + 0.5) | 0;
                    if (sByte > 255) sByte = 255;
                    if (bByte > 255) bByte = 255;

                    const ao0 = aoPack & 3;
                    const ao1 = (aoPack >>> 2) & 3;
                    const ao2 = (aoPack >>> 4) & 3;
                    const ao3 = (aoPack >>> 6) & 3;
                    let sh0 = (fw255 * AO_CURVE[ao0] + 0.5) | 0; if (sh0 > 255) sh0 = 255;
                    let sh1 = (fw255 * AO_CURVE[ao1] + 0.5) | 0; if (sh1 > 255) sh1 = 255;
                    let sh2 = (fw255 * AO_CURVE[ao2] + 0.5) | 0; if (sh2 > 255) sh2 = 255;
                    let sh3 = (fw255 * AO_CURVE[ao3] + 0.5) | 0; if (sh3 > 255) sh3 = 255;

                    const vBase = batch.vCount;
                    const p0 = vBase * 3;
                    const u0 = vBase * 2;
                    const i0 = batch.iCount;
                    const pos = batch.pos;
                    const col = batch.col;
                    const bCol = batch.bCol;
                    const uv = batch.uv;
                    const idx = batch.idx;
                    const uvH = (faceIdx === 2 || faceIdx === 3) ? h : hVal;

                    if (faceIdx === 2) {
                        const yTop = y0 + hVal;
                        pos[p0] = x0; pos[p0 + 1] = yTop; pos[p0 + 2] = z0 + h;
                        pos[p0 + 3] = x0 + w; pos[p0 + 4] = yTop; pos[p0 + 5] = z0 + h;
                        pos[p0 + 6] = x0 + w; pos[p0 + 7] = yTop; pos[p0 + 8] = z0;
                        pos[p0 + 9] = x0; pos[p0 + 10] = yTop; pos[p0 + 11] = z0;
                    } else if (faceIdx === 3) {
                        pos[p0] = x0; pos[p0 + 1] = y0; pos[p0 + 2] = z0;
                        pos[p0 + 3] = x0 + w; pos[p0 + 4] = y0; pos[p0 + 5] = z0;
                        pos[p0 + 6] = x0 + w; pos[p0 + 7] = y0; pos[p0 + 8] = z0 + h;
                        pos[p0 + 9] = x0; pos[p0 + 10] = y0; pos[p0 + 11] = z0 + h;
                    } else if (faceIdx === 0) {
                        const xRight = x0 + 1;
                        const yTop = y0 + hVal;
                        pos[p0] = xRight; pos[p0 + 1] = y0; pos[p0 + 2] = z0 + w;
                        pos[p0 + 3] = xRight; pos[p0 + 4] = y0; pos[p0 + 5] = z0;
                        pos[p0 + 6] = xRight; pos[p0 + 7] = yTop; pos[p0 + 8] = z0;
                        pos[p0 + 9] = xRight; pos[p0 + 10] = yTop; pos[p0 + 11] = z0 + w;
                    } else if (faceIdx === 1) {
                        const yTop = y0 + hVal;
                        pos[p0] = x0; pos[p0 + 1] = y0; pos[p0 + 2] = z0;
                        pos[p0 + 3] = x0; pos[p0 + 4] = y0; pos[p0 + 5] = z0 + w;
                        pos[p0 + 6] = x0; pos[p0 + 7] = yTop; pos[p0 + 8] = z0 + w;
                        pos[p0 + 9] = x0; pos[p0 + 10] = yTop; pos[p0 + 11] = z0;
                    } else if (faceIdx === 4) {
                        const zFront = z0 + 1;
                        const yTop = y0 + hVal;
                        pos[p0] = x0; pos[p0 + 1] = y0; pos[p0 + 2] = zFront;
                        pos[p0 + 3] = x0 + w; pos[p0 + 4] = y0; pos[p0 + 5] = zFront;
                        pos[p0 + 6] = x0 + w; pos[p0 + 7] = yTop; pos[p0 + 8] = zFront;
                        pos[p0 + 9] = x0; pos[p0 + 10] = yTop; pos[p0 + 11] = zFront;
                    } else {
                        const yTop = y0 + hVal;
                        pos[p0] = x0 + w; pos[p0 + 1] = y0; pos[p0 + 2] = z0;
                        pos[p0 + 3] = x0; pos[p0 + 4] = y0; pos[p0 + 5] = z0;
                        pos[p0 + 6] = x0; pos[p0 + 7] = yTop; pos[p0 + 8] = z0;
                        pos[p0 + 9] = x0 + w; pos[p0 + 10] = yTop; pos[p0 + 11] = z0;
                    }

                    col[p0] = sByte; col[p0 + 1] = bByte; col[p0 + 2] = sh0;
                    col[p0 + 3] = sByte; col[p0 + 4] = bByte; col[p0 + 5] = sh1;
                    col[p0 + 6] = sByte; col[p0 + 7] = bByte; col[p0 + 8] = sh2;
                    col[p0 + 9] = sByte; col[p0 + 10] = bByte; col[p0 + 11] = sh3;
                    for (let k = 0; k < 12; k++) bCol[p0 + k] = 255;

                    uv[u0] = 0; uv[u0 + 1] = 0;
                    uv[u0 + 2] = w; uv[u0 + 3] = 0;
                    uv[u0 + 4] = w; uv[u0 + 5] = uvH;
                    uv[u0 + 6] = 0; uv[u0 + 7] = uvH;

                    if (ao0 + ao2 < ao1 + ao3) {
                        idx[i0] = vBase + 1; idx[i0 + 1] = vBase + 2; idx[i0 + 2] = vBase + 3;
                        idx[i0 + 3] = vBase + 1; idx[i0 + 4] = vBase + 3; idx[i0 + 5] = vBase;
                    } else {
                        idx[i0] = vBase; idx[i0 + 1] = vBase + 1; idx[i0 + 2] = vBase + 2;
                        idx[i0 + 3] = vBase; idx[i0 + 4] = vBase + 2; idx[i0 + 5] = vBase + 3;
                    }

                    batch.vCount = vBase + 4;
                    batch.iCount = i0 + 6;
                };

                const runSnowSlice2D = (mask, faceIdx, yVal) => {
                    for (let z = 0; z < CH_S; z = (z + 1) | 0) {
                        const rowOff = z << 4;
                        for (let x = 0; x < CH_S;) {
                            const key = mask[rowOff | x];
                            if (key === 0) { x++; continue; }

                            const aoPack = (key >>> 8) & 0xFF;
                            const ao0 = aoPack & 3;
                            const ao1 = (aoPack >>> 2) & 3;
                            const ao2 = (aoPack >>> 4) & 3;
                            const ao3 = (aoPack >>> 6) & 3;
                            const canExpandX = (ao0 === ao1 && ao3 === ao2);
                            const canExpandZ = (ao0 === ao3 && ao1 === ao2);

                            let w = 1;
                            if (canExpandX) {
                                while (x + w < CH_S && mask[rowOff | (x + w)] === key) w++;
                            }
                            let h = 1;
                            if (canExpandZ) {
                                outerSW: while (z + h < CH_S) {
                                    const nextRow = (z + h) << 4;
                                    for (let k = 0; k < w; k++) {
                                        if (mask[nextRow | (x + k)] !== key) break outerSW;
                                    }
                                    h++;
                                }
                            }
                            for (let dz = 0; dz < h; dz++) {
                                const clrRow = (z + dz) << 4;
                                for (let dx = 0; dx < w; dx++) mask[clrRow | (x + dx)] = 0;
                            }
                            emitSnowQuad(faceIdx, key >>> 16, aoPack, key & 0xFF, baseX + x, bedrockLevel + yVal, baseZ + z, w, h);
                            x += w;
                        }
                    }
                };

                const runSnowSide1D = (mask, faceIdx, yVal, fixedVal) => {
                    for (let u = 0; u < CH_S;) {
                        const key = mask[u];
                        if (key === 0) { u++; continue; }
                        let w = 1;
                        while (u + w < CH_S && mask[u + w] === key) w++;
                        for (let k = 0; k < w; k++) mask[u + k] = 0;
                        const layers = key >>> 8;
                        const light = key & 0xFF;
                        if (faceIdx === 0 || faceIdx === 1) {
                            emitSnowQuad(faceIdx, layers, 0xFF, light, baseX + fixedVal, bedrockLevel + yVal, baseZ + u, w, 1);
                        } else {
                            emitSnowQuad(faceIdx, layers, 0xFF, light, baseX + u, bedrockLevel + yVal, baseZ + fixedVal, w, 1);
                        }
                        u += w;
                    }
                };

                const getSnowLayers = (r) => (r !== 0 && (rawFlags[r] & FLAG_SNOW_LAYER) !== 0) ? rawToSnowLayers[r] : 0;

                for (let y = secMinY; y <= secMaxY; y = (y + 1) | 0) {
                    let hasTop = false;
                    let hasBot = false;
                    let hasRowSnow = false;

                    for (let z = 0; z < CH_S; z = (z + 1) | 0) {
                        const rowOff = z << 4;
                        const zShift = z << 8;
                        for (let x = 0; x < CH_S; x = (x + 1) | 0) {
                            const cellIdx = rowOff | x;
                            const vIdx = y | zShift | (x << 12);
                            const layers = getSnowLayers(voxelData[vIdx]);
                            if (layers === 0) {
                                _greedyMaskPos[cellIdx] = 0;
                                _greedyMaskNeg[cellIdx] = 0;
                                continue;
                            }
                            hasRowSnow = true;

                            const upRaw = (y < H_MAX) ? voxelData[vIdx + 1] : 0;
                            if (layers < 8 || (rawFlags[upRaw] & FLAG_OPAQUE) === 0) {
                                const aoPack = skipFarAO ? 0xFF : ((layers === 8) ? computeFaceAOPack(2, x, y, z) : computeFaceAOPack(2, x, y - 1, z));
                                const lv = (layers === 8) ? getLightPadded(x, y + 1, z) : getLightPadded(x, y, z);
                                _greedyMaskPos[cellIdx] = ((layers << 16) | (aoPack << 8) | lv) >>> 0;
                                hasTop = true;
                            } else {
                                _greedyMaskPos[cellIdx] = 0;
                            }

                            const dnRaw = (y > 0) ? voxelData[vIdx - 1] : 0;
                            if (!accumulateMerged && (rawFlags[dnRaw] & FLAG_OPAQUE) === 0 && getSnowLayers(dnRaw) < 8) {
                                const aoPack = skipFarAO ? 0xFF : computeFaceAOPack(3, x, y, z);
                                _greedyMaskNeg[cellIdx] = ((layers << 16) | (aoPack << 8) | getLightPadded(x, y - 1, z)) >>> 0;
                                hasBot = true;
                            } else {
                                _greedyMaskNeg[cellIdx] = 0;
                            }
                        }
                    }

                    if (!hasRowSnow) continue;
                    if (hasTop) runSnowSlice2D(_greedyMaskPos, 2, y);
                    if (hasBot) runSnowSlice2D(_greedyMaskNeg, 3, y);

                    for (let x = 0; x < CH_S; x = (x + 1) | 0) {
                        let hasPX = false, hasNX = false;
                        const xShift = x << 12;
                        for (let z = 0; z < CH_S; z = (z + 1) | 0) {
                            const vIdx = y | (z << 8) | xShift;
                            const layers = getSnowLayers(voxelData[vIdx]);
                            if (layers === 0) {
                                _greedyMaskPos[z] = 0;
                                _greedyMaskNeg[z] = 0;
                                continue;
                            }
                            const pxRaw = (x < 15) ? voxelData[vIdx + STRIDE_X] : getRawPadded(16, y, z);
                            if ((rawFlags[pxRaw] & FLAG_OPAQUE) === 0 && getSnowLayers(pxRaw) < layers) {
                                _greedyMaskPos[z] = ((layers << 8) | getLightPadded(x + 1, y, z)) >>> 0;
                                hasPX = true;
                            } else {
                                _greedyMaskPos[z] = 0;
                            }
                            const nxRaw = (x > 0) ? voxelData[vIdx - STRIDE_X] : getRawPadded(-1, y, z);
                            if ((rawFlags[nxRaw] & FLAG_OPAQUE) === 0 && getSnowLayers(nxRaw) < layers) {
                                _greedyMaskNeg[z] = ((layers << 8) | getLightPadded(x - 1, y, z)) >>> 0;
                                hasNX = true;
                            } else {
                                _greedyMaskNeg[z] = 0;
                            }
                        }
                        if (hasPX) runSnowSide1D(_greedyMaskPos, 0, y, x);
                        if (hasNX) runSnowSide1D(_greedyMaskNeg, 1, y, x);
                    }

                    for (let z = 0; z < CH_S; z = (z + 1) | 0) {
                        let hasPZ = false, hasNZ = false;
                        const zShift = z << 8;
                        for (let x = 0; x < CH_S; x = (x + 1) | 0) {
                            const vIdx = y | zShift | (x << 12);
                            const layers = getSnowLayers(voxelData[vIdx]);
                            if (layers === 0) {
                                _greedyMaskPos[x] = 0;
                                _greedyMaskNeg[x] = 0;
                                continue;
                            }
                            const pzRaw = (z < 15) ? voxelData[vIdx + STRIDE_Z] : getRawPadded(x, y, 16);
                            if ((rawFlags[pzRaw] & FLAG_OPAQUE) === 0 && getSnowLayers(pzRaw) < layers) {
                                _greedyMaskPos[x] = ((layers << 8) | getLightPadded(x, y, z + 1)) >>> 0;
                                hasPZ = true;
                            } else {
                                _greedyMaskPos[x] = 0;
                            }
                            const nzRaw = (z > 0) ? voxelData[vIdx - STRIDE_Z] : getRawPadded(x, y, -1);
                            if ((rawFlags[nzRaw] & FLAG_OPAQUE) === 0 && getSnowLayers(nzRaw) < layers) {
                                _greedyMaskNeg[x] = ((layers << 8) | getLightPadded(x, y, z - 1)) >>> 0;
                                hasNZ = true;
                            } else {
                                _greedyMaskNeg[x] = 0;
                            }
                        }
                        if (hasPZ) runSnowSide1D(_greedyMaskPos, 4, y, z);
                        if (hasNZ) runSnowSide1D(_greedyMaskNeg, 5, y, z);
                    }
                }
            }

            // 1-E. 水・溶岩 (FLAG_LIQUID) 専用 2D Greedy Meshing（上面・底面）＋側面構築（Worker 完結）
            if (hasAnyLiquid && rawToSnowLayers && rawToCrossMat) {
                const emitLiquidQuad = (faceIdx, matId, hVal, biomeIdx, light, x0, y0, z0, w, h, h1 = hVal, h2 = hVal, h3 = hVal) => {
                    const batch = getOrAcquireMatBatch(matId);
                    ensureBatchCap(batch, 4, 6);

                    let sByte = (lightLevelFactors[(light >> 4) & 15] * 255.0 + 0.5) | 0;
                    let bByte = (lightLevelFactors[light & 15] * 255.0 + 0.5) | 0;
                    let fwByte = (FACE_FW[faceIdx] * 255.0 + 0.5) | 0;
                    if (sByte > 255) sByte = 255;
                    if (bByte > 255) bByte = 255;
                    if (fwByte > 255) fwByte = 255;

                    const vBase = batch.vCount;
                    const p0 = vBase * 3;
                    const u0 = vBase * 2;
                    const i0 = batch.iCount;
                    const pos = batch.pos;
                    const col = batch.col;
                    const bCol = batch.bCol;
                    const uv = batch.uv;
                    const idx = batch.idx;
                    const uvH2 = (faceIdx === 2 || faceIdx === 3) ? h : hVal;
                    const uvH3 = (faceIdx === 2 || faceIdx === 3) ? h : h1;

                    if (faceIdx === 2) {
                        pos[p0] = x0; pos[p0 + 1] = y0 + h3; pos[p0 + 2] = z0 + h;
                        pos[p0 + 3] = x0 + w; pos[p0 + 4] = y0 + h2; pos[p0 + 5] = z0 + h;
                        pos[p0 + 6] = x0 + w; pos[p0 + 7] = y0 + h1; pos[p0 + 8] = z0;
                        pos[p0 + 9] = x0; pos[p0 + 10] = y0 + hVal; pos[p0 + 11] = z0;
                    } else if (faceIdx === 3) {
                        pos[p0] = x0; pos[p0 + 1] = y0; pos[p0 + 2] = z0;
                        pos[p0 + 3] = x0 + w; pos[p0 + 4] = y0; pos[p0 + 5] = z0;
                        pos[p0 + 6] = x0 + w; pos[p0 + 7] = y0; pos[p0 + 8] = z0 + h;
                        pos[p0 + 9] = x0; pos[p0 + 10] = y0; pos[p0 + 11] = z0 + h;
                    } else if (faceIdx === 0) {
                        const xRight = x0 + 1;
                        pos[p0] = xRight; pos[p0 + 1] = y0; pos[p0 + 2] = z0 + 1;
                        pos[p0 + 3] = xRight; pos[p0 + 4] = y0; pos[p0 + 5] = z0;
                        pos[p0 + 6] = xRight; pos[p0 + 7] = y0 + hVal; pos[p0 + 8] = z0;
                        pos[p0 + 9] = xRight; pos[p0 + 10] = y0 + h1; pos[p0 + 11] = z0 + 1;
                    } else if (faceIdx === 1) {
                        pos[p0] = x0; pos[p0 + 1] = y0; pos[p0 + 2] = z0;
                        pos[p0 + 3] = x0; pos[p0 + 4] = y0; pos[p0 + 5] = z0 + 1;
                        pos[p0 + 6] = x0; pos[p0 + 7] = y0 + hVal; pos[p0 + 8] = z0 + 1;
                        pos[p0 + 9] = x0; pos[p0 + 10] = y0 + h1; pos[p0 + 11] = z0;
                    } else if (faceIdx === 4) {
                        const zFront = z0 + 1;
                        pos[p0] = x0; pos[p0 + 1] = y0; pos[p0 + 2] = zFront;
                        pos[p0 + 3] = x0 + 1; pos[p0 + 4] = y0; pos[p0 + 5] = zFront;
                        pos[p0 + 6] = x0 + 1; pos[p0 + 7] = y0 + hVal; pos[p0 + 8] = zFront;
                        pos[p0 + 9] = x0; pos[p0 + 10] = y0 + h1; pos[p0 + 11] = zFront;
                    } else {
                        pos[p0] = x0 + 1; pos[p0 + 1] = y0; pos[p0 + 2] = z0;
                        pos[p0 + 3] = x0; pos[p0 + 4] = y0; pos[p0 + 5] = z0;
                        pos[p0 + 6] = x0; pos[p0 + 7] = y0 + hVal; pos[p0 + 8] = z0;
                        pos[p0 + 9] = x0 + 1; pos[p0 + 10] = y0 + h1; pos[p0 + 11] = z0;
                    }

                    for (let k = 0; k < 12; k += 3) {
                        col[p0 + k] = sByte;
                        col[p0 + k + 1] = bByte;
                        col[p0 + k + 2] = fwByte;
                    }

                    if (biomeIdx === 15) {
                        const bm = matBiomeMode[matId];
                        const verts = (bm === 3) ? waterVerts : ((bm === 2) ? foliageVerts : grassVerts);
                        if (verts) {
                            const lx = x0 - baseX;
                            const lz = z0 - baseZ;
                            let k0, k1, k2, k3;
                            if (faceIdx === 2) {
                                k0 = ((lz + 1) * 17 + lx) * 3;
                                k1 = ((lz + 1) * 17 + (lx + 1)) * 3;
                                k2 = (lz * 17 + (lx + 1)) * 3;
                                k3 = (lz * 17 + lx) * 3;
                            } else if (faceIdx === 3) {
                                k0 = (lz * 17 + lx) * 3;
                                k1 = (lz * 17 + (lx + 1)) * 3;
                                k2 = ((lz + 1) * 17 + (lx + 1)) * 3;
                                k3 = ((lz + 1) * 17 + lx) * 3;
                            } else if (faceIdx === 0) {
                                k0 = ((lz + 1) * 17 + (lx + 1)) * 3;
                                k1 = (lz * 17 + (lx + 1)) * 3;
                                k2 = k1;
                                k3 = k0;
                            } else if (faceIdx === 1) {
                                k0 = (lz * 17 + lx) * 3;
                                k1 = ((lz + 1) * 17 + lx) * 3;
                                k2 = k1;
                                k3 = k0;
                            } else if (faceIdx === 4) {
                                k0 = ((lz + 1) * 17 + lx) * 3;
                                k1 = ((lz + 1) * 17 + (lx + 1)) * 3;
                                k2 = k1;
                                k3 = k0;
                            } else {
                                k0 = (lz * 17 + (lx + 1)) * 3;
                                k1 = (lz * 17 + lx) * 3;
                                k2 = k1;
                                k3 = k0;
                            }
                            bCol[p0] = verts[k0]; bCol[p0 + 1] = verts[k0 + 1]; bCol[p0 + 2] = verts[k0 + 2];
                            bCol[p0 + 3] = verts[k1]; bCol[p0 + 4] = verts[k1 + 1]; bCol[p0 + 5] = verts[k1 + 2];
                            bCol[p0 + 6] = verts[k2]; bCol[p0 + 7] = verts[k2 + 1]; bCol[p0 + 8] = verts[k2 + 2];
                            bCol[p0 + 9] = verts[k3]; bCol[p0 + 10] = verts[k3 + 1]; bCol[p0 + 11] = verts[k3 + 2];
                        } else {
                            for (let k = 0; k < 12; k++) bCol[p0 + k] = 255;
                        }
                    } else {
                        let br = 255, bg = 255, bb = 255;
                        if (biomeIdx > 0) {
                            const bm = matBiomeMode[matId];
                            const palette = (bm === 3) ? waterPalette : ((bm === 2) ? foliagePalette : grassPalette);
                            const pi = (biomeIdx - 1) * 3;
                            if (palette && pi + 2 < palette.length) {
                                br = palette[pi];
                                bg = palette[pi + 1];
                                bb = palette[pi + 2];
                            }
                        }
                        for (let k = 0; k < 12; k += 3) {
                            bCol[p0 + k] = br;
                            bCol[p0 + k + 1] = bg;
                            bCol[p0 + k + 2] = bb;
                        }
                    }

                    uv[u0] = 0; uv[u0 + 1] = 0;
                    uv[u0 + 2] = w; uv[u0 + 3] = 0;
                    uv[u0 + 4] = w; uv[u0 + 5] = uvH2;
                    uv[u0 + 6] = 0; uv[u0 + 7] = uvH3;

                    idx[i0] = vBase;
                    idx[i0 + 1] = vBase + 1;
                    idx[i0 + 2] = vBase + 2;
                    idx[i0 + 3] = vBase;
                    idx[i0 + 4] = vBase + 2;
                    idx[i0 + 5] = vBase + 3;

                    batch.vCount = vBase + 4;
                    batch.iCount = i0 + 6;
                };

                const runLiquidSlice2D = (mask, faceIdx, yVal) => {
                    for (let z = 0; z < CH_S; z = (z + 1) | 0) {
                        const rowOff = z << 4;
                        for (let x = 0; x < CH_S;) {
                            const key = mask[rowOff | x];
                            if (key === 0) { x++; continue; }

                            const biomeIdx = (key >>> 8) & 15;
                            const isGrad = (biomeIdx === 15);
                            let w = 1;
                            if (!isGrad) {
                                while (x + w < CH_S && mask[rowOff | (x + w)] === key) w++;
                            }
                            let h = 1;
                            if (!isGrad) {
                                outerLiqW: while (z + h < CH_S) {
                                    const nextRow = (z + h) << 4;
                                    for (let k = 0; k < w; k++) {
                                        if (mask[nextRow | (x + k)] !== key) break outerLiqW;
                                    }
                                    h++;
                                }
                            }
                            for (let dz = 0; dz < h; dz++) {
                                const clrRow = (z + dz) << 4;
                                for (let dx = 0; dx < w; dx++) mask[clrRow | (x + dx)] = 0;
                            }

                            const matId = key >>> 16;
                            const rank = (key >>> 12) & 15;
                            const hVal = LIQUID_HEIGHTS[rank] || 0.88;
                            emitLiquidQuad(faceIdx, matId, hVal, biomeIdx, key & 0xFF, baseX + x, bedrockLevel + yVal, baseZ + z, w, h);
                            x += w;
                        }
                    }
                };

                // 水面コーナー高さ計算用: ガラス・氷などの透過フルキューブ際でも水面が下がらないよう固体扱い
                const isLiquidCornerSolid = (r) => {
                    if (r === 0) return false;
                    const fl = rawFlags[r];
                    return (fl & FLAG_OPAQUE) !== 0 || ((fl & FLAG_GREEDY_CUBE) !== 0 && (fl & FLAG_LEAVES) === 0);
                };

                // 面カリング用: 完全不透明ブロックのみ液体の面を隠す（ガラス・氷・スポナー越しには必ず描画）
                const isLiquidFaceOccluded = (r) => {
                    return r !== 0 && (rawFlags[r] & FLAG_OPAQUE) !== 0;
                };

                const computeLiquidCornerHeight = (cxCorner, yVal, czCorner, myType) => {
                    let sum = 0.0;
                    let count = 0;
                    for (let dx = -1; dx <= 0; dx++) {
                        const nx = cxCorner + dx;
                        for (let dz = -1; dz <= 0; dz++) {
                            const nz = czCorner + dz;
                            if (nx < 0 || nx > 15 || nz < 0 || nz > 15) {
                                if ((nx < 0 || nx > 15) && (nz < 0 || nz > 15)) {
                                    const cIdx = (nx > 15 ? 2 : 0) | (nz > 15 ? 1 : 0);
                                    if (!voxCorners || ((cornerMask >> cIdx) & 1) === 0) continue;
                                } else {
                                    if (nx < 0 && voxNX === null) continue;
                                    if (nx > 15 && voxPX === null) continue;
                                    if (nz < 0 && voxNZ === null) continue;
                                    if (nz > 15 && voxPZ === null) continue;
                                }
                            }
                            if (yVal < H_MAX) {
                                const aboveR = getRawPadded(nx, yVal + 1, nz);
                                if (aboveR !== 0 && rawToBlockId[aboveR] === myType) return 1.0;
                            }
                            const r = getRawPadded(nx, yVal, nz);
                            if (r !== 0 && rawToBlockId[r] === myType) {
                                const rk = rawToSnowLayers[r];
                                const h = LIQUID_HEIGHTS[rk] || 0.88;
                                if (rk >= 8) {
                                    sum += h * 10.0;
                                    count += 10;
                                } else {
                                    sum += h;
                                    count += 1;
                                }
                            } else if (!isLiquidCornerSolid(r)) {
                                count += 1;
                            }
                        }
                    }
                    return count > 0 ? (sum / count) : 0.88;
                };

                const shouldShowLiquidSide = (myType, nRaw) => {
                    if (nRaw === 0) return true;
                    if (isLiquidFaceOccluded(nRaw)) return false;
                    if (rawToBlockId[nRaw] === myType) return false;
                    return true;
                };

                const getLiquidCornerHeightCached = (cxCorner, yVal, czCorner, myType) => {
                    const cIdx = czCorner * 17 + cxCorner;
                    if (_liqCornerKey[cIdx] === myType) return _liqCornerH[cIdx];
                    const h = computeLiquidCornerHeight(cxCorner, yVal, czCorner, myType);
                    _liqCornerKey[cIdx] = myType;
                    _liqCornerH[cIdx] = h;
                    return h;
                };

                for (let y = secMinY; y <= secMaxY; y = (y + 1) | 0) {
                    let hasTop = false;
                    let hasBot = false;
                    let liqCornerCacheInit = false;
                    const wyWorld = bedrockLevel + y;

                    for (let z = 0; z < CH_S; z = (z + 1) | 0) {
                        const rowOff = z << 4;
                        const zShift = z << 8;
                        const wzWorld = baseZ + z;
                        for (let x = 0; x < CH_S; x = (x + 1) | 0) {
                            const cellIdx = rowOff | x;
                            const vIdx = y | zShift | (x << 12);
                            const raw = voxelData[vIdx];
                            if (raw === 0 || (rawFlags[raw] & FLAG_LIQUID) === 0) {
                                _greedyMaskPos[cellIdx] = 0;
                                _greedyMaskNeg[cellIdx] = 0;
                                continue;
                            }

                            const matId = rawToCrossMat[raw];
                            if (matId <= 0) {
                                _greedyMaskPos[cellIdx] = 0;
                                _greedyMaskNeg[cellIdx] = 0;
                                continue;
                            }

                            const myType = rawToBlockId[raw];
                            const upRaw = (y < H_MAX) ? voxelData[vIdx + 1] : 0;
                            const upSame = (upRaw !== 0 && rawToBlockId[upRaw] === myType);
                            const upOpaque = isLiquidFaceOccluded(upRaw);
                            const myRank = upSame ? 9 : rawToSnowLayers[raw];

                            const bIdxVal = (matBiomeMode[matId] > 0 && biomeIds)
                                ? ((biomePure && biomePure[cellIdx] === 0) ? 15 : ((biomeIds[cellIdx] + 1) & 15))
                                : 0;

                            const wxWorld = baseX + x;
                            let h00, h10, h11, h01;
                            if (upSame) {
                                h00 = h10 = h11 = h01 = 1.0;
                                _greedyMaskPos[cellIdx] = 0;
                            } else {
                                if (!liqCornerCacheInit) {
                                    _liqCornerKey.fill(-1);
                                    liqCornerCacheInit = true;
                                }
                                h00 = getLiquidCornerHeightCached(x, y, z, myType);
                                h10 = getLiquidCornerHeightCached(x + 1, y, z, myType);
                                h11 = getLiquidCornerHeightCached(x + 1, y, z + 1, myType);
                                h01 = getLiquidCornerHeightCached(x, y, z + 1, myType);

                                const topLight = upOpaque ? lightMap[vIdx] : getLightPadded(x, y + 1, z);
                                const flatRef = LIQUID_HEIGHTS[myRank] || 0.88;
                                const isFlatTop = (
                                    Math.abs(h00 - flatRef) < 1e-4 &&
                                    Math.abs(h10 - flatRef) < 1e-4 &&
                                    Math.abs(h11 - flatRef) < 1e-4 &&
                                    Math.abs(h01 - flatRef) < 1e-4
                                );
                                if (isFlatTop) {
                                    _greedyMaskPos[cellIdx] = ((matId << 16) | (myRank << 12) | (bIdxVal << 8) | topLight) >>> 0;
                                    hasTop = true;
                                } else {
                                    _greedyMaskPos[cellIdx] = 0;
                                    emitLiquidQuad(2, matId, h00, bIdxVal, topLight, wxWorld, wyWorld, wzWorld, 1, 1, h10, h11, h01);
                                }
                            }

                            // 底面 (-Y)
                            const dnRaw = (y > 0) ? voxelData[vIdx - 1] : 0;
                            if (!accumulateMerged && (dnRaw === 0 || (!isLiquidFaceOccluded(dnRaw) && rawToBlockId[dnRaw] !== myType))) {
                                _greedyMaskNeg[cellIdx] = ((matId << 16) | (myRank << 12) | (bIdxVal << 8) | getLightPadded(x, y - 1, z)) >>> 0;
                                hasBot = true;
                            } else {
                                _greedyMaskNeg[cellIdx] = 0;
                            }

                            // 水平4側面（隣接チャンク未ロード境界は壁を出さない）
                            if (x < 15) {
                                if (shouldShowLiquidSide(myType, voxelData[vIdx + STRIDE_X])) {
                                    emitLiquidQuad(0, matId, h10, bIdxVal, getLightPadded(x + 1, y, z), wxWorld, wyWorld, wzWorld, 1, 1, h11);
                                }
                            } else if (voxPX !== null) {
                                if (shouldShowLiquidSide(myType, getRawPadded(16, y, z))) {
                                    emitLiquidQuad(0, matId, h10, bIdxVal, getLightPadded(16, y, z), wxWorld, wyWorld, wzWorld, 1, 1, h11);
                                }
                            }

                            if (x > 0) {
                                if (shouldShowLiquidSide(myType, voxelData[vIdx - STRIDE_X])) {
                                    emitLiquidQuad(1, matId, h01, bIdxVal, getLightPadded(x - 1, y, z), wxWorld, wyWorld, wzWorld, 1, 1, h00);
                                }
                            } else if (voxNX !== null) {
                                if (shouldShowLiquidSide(myType, getRawPadded(-1, y, z))) {
                                    emitLiquidQuad(1, matId, h01, bIdxVal, getLightPadded(-1, y, z), wxWorld, wyWorld, wzWorld, 1, 1, h00);
                                }
                            }

                            if (z < 15) {
                                if (shouldShowLiquidSide(myType, voxelData[vIdx + STRIDE_Z])) {
                                    emitLiquidQuad(4, matId, h11, bIdxVal, getLightPadded(x, y, z + 1), wxWorld, wyWorld, wzWorld, 1, 1, h01);
                                }
                            } else if (voxPZ !== null) {
                                if (shouldShowLiquidSide(myType, getRawPadded(x, y, 16))) {
                                    emitLiquidQuad(4, matId, h11, bIdxVal, getLightPadded(x, y, 16), wxWorld, wyWorld, wzWorld, 1, 1, h01);
                                }
                            }

                            if (z > 0) {
                                if (shouldShowLiquidSide(myType, voxelData[vIdx - STRIDE_Z])) {
                                    emitLiquidQuad(5, matId, h00, bIdxVal, getLightPadded(x, y, z - 1), wxWorld, wyWorld, wzWorld, 1, 1, h10);
                                }
                            } else if (voxNZ !== null) {
                                if (shouldShowLiquidSide(myType, getRawPadded(x, y, -1))) {
                                    emitLiquidQuad(5, matId, h00, bIdxVal, getLightPadded(x, y, -1), wxWorld, wyWorld, wzWorld, 1, 1, h10);
                                }
                            }
                        }
                    }

                    if (hasTop) runLiquidSlice2D(_greedyMaskPos, 2, y);
                    if (hasBot) runLiquidSlice2D(_greedyMaskNeg, 3, y);
                }
            }

            // 1-F. 草花 (cross) を cube と同じバッチへ直接統合（メッシュ数とバインド切替を削減・遠景 LOD 時は省略）
            if (!skipPlants && crossCount > 0 && rawToCrossMat && crossTemplatePos && crossTemplateUv && crossTemplateIdx) {
                const tPos = crossTemplatePos;
                const tUv = crossTemplateUv;
                const tIdx = crossTemplateIdx;
                const tVc = (tPos.length / 3) | 0;
                const tIc = tIdx.length;
                const tLen3 = tPos.length;

                for (let ci = 0; ci < crossCount; ci++) {
                    const vIdx = _crossIdxScratch[ci];
                    const raw = voxelData[vIdx];
                    const matId = rawToCrossMat[raw];
                    if (matId <= 0) continue;

                    const y = vIdx & 255;
                    const z = (vIdx >> 8) & 15;
                    const x = vIdx >> 12;
                    const wx = baseX + x;
                    const wy = bedrockLevel + y;
                    const wz = baseZ + z;

                    const isLowPlant = !!(rawToSnowLayers && rawToSnowLayers[raw] === 1);
                    if (shouldSkipPlantAt(wx, wz, isLowPlant)) continue;

                    const light = lightMap[vIdx];
                    let sByte = (lightLevelFactors[(light >> 4) & 15] * 255.0 + 0.5) | 0;
                    let bByte = (lightLevelFactors[light & 15] * 255.0 + 0.5) | 0;
                    if (sByte > 255) sByte = 255;
                    if (bByte > 255) bByte = 255;

                    let br = 255, bg = 255, bb = 255;
                    const bm = matBiomeMode[matId];
                    if (bm > 0) {
                        const bCellIdx = (z << 4) | x;
                        const verts = (bm === 3) ? waterVerts : ((bm === 2) ? foliageVerts : grassVerts);
                        if (verts && biomePure && biomePure[bCellIdx] === 0) {
                            const v00 = (z * 17 + x) * 3;
                            const v10 = v00 + 3;
                            const v01 = ((z + 1) * 17 + x) * 3;
                            const v11 = v01 + 3;
                            br = (verts[v00] + verts[v10] + verts[v01] + verts[v11] + 2) >> 2;
                            bg = (verts[v00 + 1] + verts[v10 + 1] + verts[v01 + 1] + verts[v11 + 1] + 2) >> 2;
                            bb = (verts[v00 + 2] + verts[v10 + 2] + verts[v01 + 2] + verts[v11 + 2] + 2) >> 2;
                        } else if (biomeIds) {
                            const palette = (bm === 3) ? waterPalette : ((bm === 2) ? foliagePalette : grassPalette);
                            const pi = biomeIds[bCellIdx] * 3;
                            if (palette && pi + 2 < palette.length) {
                                br = palette[pi];
                                bg = palette[pi + 1];
                                bb = palette[pi + 2];
                            }
                        }
                    }

                    const groupCrossId = (matGroupMatId && matGroupMatId[matId] > 0) ? matGroupMatId[matId] : matId;
                    const batch = getOrAcquireMatBatch(groupCrossId);
                    ensureBatchCap(batch, tVc, tIc);

                    const vBase = batch.vCount;
                    const bPos = batch.pos;
                    const bCol = batch.col;
                    const bBCol = batch.bCol;
                    const bAtlas = batch.atlas;
                    const bIdx = batch.idx;
                    const mOff = matId << 2;
                    const ax = matAtlasInfo ? matAtlasInfo[mOff] : 0;
                    const ay = matAtlasInfo ? matAtlasInfo[mOff + 1] : 0;
                    const az = matAtlasInfo ? matAtlasInfo[mOff + 2] : 0;
                    const aw = matAtlasInfo ? matAtlasInfo[mOff + 3] : 0;

                    let p = vBase * 3;
                    let ap = vBase * 4;
                    for (let o = 0; o < tLen3; o += 3) {
                        bPos[p] = tPos[o] + wx;
                        bPos[p + 1] = tPos[o + 1] + wy;
                        bPos[p + 2] = tPos[o + 2] + wz;
                        bCol[p] = sByte;
                        bCol[p + 1] = bByte;
                        bCol[p + 2] = 255;
                        bBCol[p] = br;
                        bBCol[p + 1] = bg;
                        bBCol[p + 2] = bb;
                        bAtlas[ap++] = ax;
                        bAtlas[ap++] = ay;
                        bAtlas[ap++] = az;
                        bAtlas[ap++] = aw;
                        p += 3;
                    }

                    batch.uv.set(tUv, vBase * 2);

                    let ip = batch.iCount;
                    for (let k = 0; k < tIc; k++) {
                        bIdx[ip++] = vBase + tIdx[k];
                    }

                    batch.vCount = vBase + tVc;
                    batch.iCount = ip;
                }
            }

            // 1-G. 横向き原木（巨木の枝等）を回転 UV＋AO 付きで不透明アトラス cube バッチへ直接統合
            if (rotLogCount > 0) {
                for (let ri = 0; ri < rotLogCount; ri++) {
                    const vIdx = _rotLogIdxScratch[ri];
                    const raw = voxelData[vIdx];
                    const styleId = rawToCubeStyle[raw];
                    if (styleId === 0) continue;
                    const logAxis = rawToSnowLayers[raw]; // 1: X軸横向き, 2: Z軸横向き
                    const matBase = styleId * 6;

                    const y = vIdx & 255;
                    const z = (vIdx >> 8) & 15;
                    const x = vIdx >> 12;
                    const x0 = baseX + x;
                    const y0 = bedrockLevel + y;
                    const z0 = baseZ + z;

                    for (let faceIdx = 0; faceIdx < 6; faceIdx++) {
                        const nx = x + _OPEN_DX[faceIdx];
                        const ny = y + _OPEN_DY[faceIdx];
                        const nz = z + _OPEN_DZ[faceIdx];
                        const nRaw = getRawPadded(nx, ny, nz);
                        if (nRaw !== 0 && (rawFlags[nRaw] & FLAG_OPAQUE) !== 0) continue;

                        const matId = styleFaceMats[matBase + faceIdx];
                        if (matId <= 0) continue;

                        const groupMatId = (matGroupMatId && matGroupMatId[matId] > 0) ? matGroupMatId[matId] : matId;
                        const batch = getOrAcquireMatBatch(groupMatId);
                        ensureBatchCap(batch, 4, 6);

                        const vBase = batch.vCount;
                        if (matAtlasInfo) {
                            const a0 = vBase * 4;
                            const mOff = matId << 2;
                            const ax = matAtlasInfo[mOff], ay = matAtlasInfo[mOff + 1], az = matAtlasInfo[mOff + 2], aw = matAtlasInfo[mOff + 3];
                            const bAtlas = batch.atlas;
                            bAtlas[a0] = ax; bAtlas[a0 + 1] = ay; bAtlas[a0 + 2] = az; bAtlas[a0 + 3] = aw;
                            bAtlas[a0 + 4] = ax; bAtlas[a0 + 5] = ay; bAtlas[a0 + 6] = az; bAtlas[a0 + 7] = aw;
                            bAtlas[a0 + 8] = ax; bAtlas[a0 + 9] = ay; bAtlas[a0 + 10] = az; bAtlas[a0 + 11] = aw;
                            bAtlas[a0 + 12] = ax; bAtlas[a0 + 13] = ay; bAtlas[a0 + 14] = az; bAtlas[a0 + 15] = aw;
                        }

                        const light = getLightPadded(nx, ny, nz);
                        const aoPack = (!smoothLighting || fastLeaves) ? 0xFF : computeFaceAOPack(faceIdx, x, y, z);
                        const fw255 = FACE_FW[faceIdx] * 255.0;
                        let sByte = (lightLevelFactors[(light >> 4) & 15] * 255.0 + 0.5) | 0;
                        let bByte = (lightLevelFactors[light & 15] * 255.0 + 0.5) | 0;
                        if (sByte > 255) sByte = 255;
                        if (bByte > 255) bByte = 255;

                        const ao0 = aoPack & 3;
                        const ao1 = (aoPack >>> 2) & 3;
                        const ao2 = (aoPack >>> 4) & 3;
                        const ao3 = (aoPack >>> 6) & 3;
                        let sh0 = (fw255 * AO_CURVE[ao0] + 0.5) | 0; if (sh0 > 255) sh0 = 255;
                        let sh1 = (fw255 * AO_CURVE[ao1] + 0.5) | 0; if (sh1 > 255) sh1 = 255;
                        let sh2 = (fw255 * AO_CURVE[ao2] + 0.5) | 0; if (sh2 > 255) sh2 = 255;
                        let sh3 = (fw255 * AO_CURVE[ao3] + 0.5) | 0; if (sh3 > 255) sh3 = 255;

                        const p0 = vBase * 3;
                        const u0 = vBase * 2;
                        const i0 = batch.iCount;
                        const pos = batch.pos;
                        const col = batch.col;
                        const bCol = batch.bCol;
                        const uv = batch.uv;
                        const idx = batch.idx;

                        if (faceIdx === 2) {
                            pos[p0] = x0; pos[p0 + 1] = y0 + 1; pos[p0 + 2] = z0 + 1;
                            pos[p0 + 3] = x0 + 1; pos[p0 + 4] = y0 + 1; pos[p0 + 5] = z0 + 1;
                            pos[p0 + 6] = x0 + 1; pos[p0 + 7] = y0 + 1; pos[p0 + 8] = z0;
                            pos[p0 + 9] = x0; pos[p0 + 10] = y0 + 1; pos[p0 + 11] = z0;
                        } else if (faceIdx === 3) {
                            pos[p0] = x0; pos[p0 + 1] = y0; pos[p0 + 2] = z0;
                            pos[p0 + 3] = x0 + 1; pos[p0 + 4] = y0; pos[p0 + 5] = z0;
                            pos[p0 + 6] = x0 + 1; pos[p0 + 7] = y0; pos[p0 + 8] = z0 + 1;
                            pos[p0 + 9] = x0; pos[p0 + 10] = y0; pos[p0 + 11] = z0 + 1;
                        } else if (faceIdx === 0) {
                            pos[p0] = x0 + 1; pos[p0 + 1] = y0; pos[p0 + 2] = z0 + 1;
                            pos[p0 + 3] = x0 + 1; pos[p0 + 4] = y0; pos[p0 + 5] = z0;
                            pos[p0 + 6] = x0 + 1; pos[p0 + 7] = y0 + 1; pos[p0 + 8] = z0;
                            pos[p0 + 9] = x0 + 1; pos[p0 + 10] = y0 + 1; pos[p0 + 11] = z0 + 1;
                        } else if (faceIdx === 1) {
                            pos[p0] = x0; pos[p0 + 1] = y0; pos[p0 + 2] = z0;
                            pos[p0 + 3] = x0; pos[p0 + 4] = y0; pos[p0 + 5] = z0 + 1;
                            pos[p0 + 6] = x0; pos[p0 + 7] = y0 + 1; pos[p0 + 8] = z0 + 1;
                            pos[p0 + 9] = x0; pos[p0 + 10] = y0 + 1; pos[p0 + 11] = z0;
                        } else if (faceIdx === 4) {
                            pos[p0] = x0; pos[p0 + 1] = y0; pos[p0 + 2] = z0 + 1;
                            pos[p0 + 3] = x0 + 1; pos[p0 + 4] = y0; pos[p0 + 5] = z0 + 1;
                            pos[p0 + 6] = x0 + 1; pos[p0 + 7] = y0 + 1; pos[p0 + 8] = z0 + 1;
                            pos[p0 + 9] = x0; pos[p0 + 10] = y0 + 1; pos[p0 + 11] = z0 + 1;
                        } else {
                            pos[p0] = x0 + 1; pos[p0 + 1] = y0; pos[p0 + 2] = z0;
                            pos[p0 + 3] = x0; pos[p0 + 4] = y0; pos[p0 + 5] = z0;
                            pos[p0 + 6] = x0; pos[p0 + 7] = y0 + 1; pos[p0 + 8] = z0;
                            pos[p0 + 9] = x0 + 1; pos[p0 + 10] = y0 + 1; pos[p0 + 11] = z0;
                        }

                        col[p0] = sByte; col[p0 + 1] = bByte; col[p0 + 2] = sh0;
                        col[p0 + 3] = sByte; col[p0 + 4] = bByte; col[p0 + 5] = sh1;
                        col[p0 + 6] = sByte; col[p0 + 7] = bByte; col[p0 + 8] = sh2;
                        col[p0 + 9] = sByte; col[p0 + 10] = bByte; col[p0 + 11] = sh3;
                        for (let k = 0; k < 12; k++) bCol[p0 + k] = 255;

                        const rotUv = (logAxis === 1 && faceIdx >= 2) || (logAxis === 2 && faceIdx <= 1);
                        if (rotUv) {
                            uv[u0] = 0; uv[u0 + 1] = 1;
                            uv[u0 + 2] = 0; uv[u0 + 3] = 0;
                            uv[u0 + 4] = 1; uv[u0 + 5] = 0;
                            uv[u0 + 6] = 1; uv[u0 + 7] = 1;
                        } else {
                            uv[u0] = 0; uv[u0 + 1] = 0;
                            uv[u0 + 2] = 1; uv[u0 + 3] = 0;
                            uv[u0 + 4] = 1; uv[u0 + 5] = 1;
                            uv[u0 + 6] = 0; uv[u0 + 7] = 1;
                        }

                        if (ao0 + ao2 < ao1 + ao3) {
                            idx[i0] = vBase + 1; idx[i0 + 1] = vBase + 2; idx[i0 + 2] = vBase + 3;
                            idx[i0 + 3] = vBase + 1; idx[i0 + 4] = vBase + 3; idx[i0 + 5] = vBase;
                        } else {
                            idx[i0] = vBase; idx[i0 + 1] = vBase + 1; idx[i0 + 2] = vBase + 2;
                            idx[i0 + 3] = vBase; idx[i0 + 4] = vBase + 2; idx[i0 + 5] = vBase + 3;
                        }

                        batch.vCount = vBase + 4;
                        batch.iCount = i0 + 6;
                    }
                }
            }

            // 1-H. BakedModel 汎用カスタムブロック（ツタ・サボテン・サトウキビ・階段・ハーフ・松明・チェスト・将来ブロック）を直接統合
            if (bakedCount > 0 && bakedModelMeta && bakedGroupMeta && bakedPos && bakedUv && bakedIdx) {
                const shouldShowBakedFace = (myType, myOpaque, myCullSame, nRaw) => {
                    if (nRaw === 0) return true;
                    const nFl = rawFlags[nRaw];
                    if ((nFl & FLAG_OPAQUE) !== 0) return false;
                    if (myOpaque !== 0) return true;
                    if (myCullSame !== 0) return rawToBlockId[nRaw] !== myType;
                    return true;
                };

                for (let bi = 0; bi < bakedCount; bi++) {
                    const vIdx = _bakedIdxScratch[bi];
                    const raw = voxelData[vIdx];
                    let modelId = rawToBakedModel[raw];
                    if (modelId <= 0) continue;

                    const y = vIdx & 255;
                    const z = (vIdx >> 8) & 15;
                    const x = vIdx >> 12;

                    if ((modelId & 0x8000) !== 0) {
                        if (!rawConnectMask || !connectBakedModels) continue;
                        const cStyle = (modelId & 0x7FFF) - 1;
                        const matchBits = 1 | (rawConnectMask[raw] & 6);
                        let cMask = 0;
                        if ((rawConnectMask[(z > 0) ? voxelData[vIdx - STRIDE_Z] : getRawPadded(x, y, -1)] & matchBits) !== 0) cMask |= 8;
                        if ((rawConnectMask[(z < 15) ? voxelData[vIdx + STRIDE_Z] : getRawPadded(x, y, 16)] & matchBits) !== 0) cMask |= 4;
                        if ((rawConnectMask[(x < 15) ? voxelData[vIdx + STRIDE_X] : getRawPadded(16, y, z)] & matchBits) !== 0) cMask |= 2;
                        if ((rawConnectMask[(x > 0) ? voxelData[vIdx - STRIDE_X] : getRawPadded(-1, y, z)] & matchBits) !== 0) cMask |= 1;
                        modelId = connectBakedModels[(cStyle << 4) | cMask];
                        if (modelId <= 0) continue;
                    }

                    const mOff = modelId << 2;
                    const groupStart = bakedModelMeta[mOff];
                    const groupCount = bakedModelMeta[mOff + 1];
                    const modelFlags = bakedModelMeta[mOff + 2];
                    const modelBiomeTint = bakedModelMeta[mOff + 3];
                    if (groupCount <= 0) continue;
                    if ((modelFlags & 8) !== 0 && shouldSkipPlantAt(baseX + x, baseZ + z, (modelFlags & 16) !== 0)) continue;
                    const cullAdj = (modelFlags & 1) !== 0;
                    let visMask = 63;

                    if (cullAdj) {
                        const fl = rawFlags[raw];
                        const myType = rawToBlockId[raw];
                        const myOp = fl & FLAG_OPAQUE;
                        const myCs = fl & FLAG_CULL_SAME;
                        visMask = 0;
                        if (shouldShowBakedFace(myType, myOp, myCs, (x < 15) ? voxelData[vIdx + STRIDE_X] : getRawPadded(16, y, z))) visMask |= 1;
                        if (shouldShowBakedFace(myType, myOp, myCs, (x > 0) ? voxelData[vIdx - STRIDE_X] : getRawPadded(-1, y, z))) visMask |= 2;
                        if (shouldShowBakedFace(myType, myOp, myCs, (y < H_MAX) ? voxelData[vIdx + 1] : 0)) visMask |= 4;
                        if (shouldShowBakedFace(myType, myOp, myCs, (y > 0) ? voxelData[vIdx - 1] : 0)) visMask |= 8;
                        if (shouldShowBakedFace(myType, myOp, myCs, (z < 15) ? voxelData[vIdx + STRIDE_Z] : getRawPadded(x, y, 16))) visMask |= 16;
                        if (shouldShowBakedFace(myType, myOp, myCs, (z > 0) ? voxelData[vIdx - STRIDE_Z] : getRawPadded(x, y, -1))) visMask |= 32;
                        if (visMask === 0) continue;
                    }

                    const wx = baseX + x;
                    const wy = bedrockLevel + y;
                    const wz = baseZ + z;

                    let br = 255, bg = 255, bb = 255;
                    if (modelBiomeTint > 0) {
                        const bCellIdx = (z << 4) | x;
                        const verts = (modelBiomeTint === 3) ? waterVerts : ((modelBiomeTint === 2) ? foliageVerts : grassVerts);
                        if (verts && biomePure && biomePure[bCellIdx] === 0) {
                            const v00 = (z * 17 + x) * 3;
                            const v10 = v00 + 3;
                            const v01 = ((z + 1) * 17 + x) * 3;
                            const v11 = v01 + 3;
                            br = (verts[v00] + verts[v10] + verts[v01] + verts[v11] + 2) >> 2;
                            bg = (verts[v00 + 1] + verts[v10 + 1] + verts[v01 + 1] + verts[v11 + 1] + 2) >> 2;
                            bb = (verts[v00 + 2] + verts[v10 + 2] + verts[v01 + 2] + verts[v11 + 2] + 2) >> 2;
                        } else if (biomeIds) {
                            const palette = (modelBiomeTint === 3) ? waterPalette : ((modelBiomeTint === 2) ? foliagePalette : grassPalette);
                            const pi = biomeIds[bCellIdx] * 3;
                            if (palette && pi + 2 < palette.length) {
                                br = palette[pi];
                                bg = palette[pi + 1];
                                bb = palette[pi + 2];
                            }
                        }
                    }

                    const applyAO = smoothLighting && ((modelFlags & 2) !== 0) && !fastLeaves;
                    const isStairs = (modelFlags & 4) !== 0;

                    for (let g = groupStart, gEnd = groupStart + groupCount; g < gEnd; g++) {
                        const gOff = g << 3;
                        const dir = bakedGroupMeta[gOff + 5];
                        if (cullAdj && ((visMask >> dir) & 1) === 0) continue;

                        const matId = bakedGroupMeta[gOff + 4];
                        if (matId <= 0) continue;

                        const vStart = bakedGroupMeta[gOff];
                        const vc = bakedGroupMeta[gOff + 1];
                        const iStart = bakedGroupMeta[gOff + 2];
                        const ic = bakedGroupMeta[gOff + 3];
                        const normalPack = bakedGroupMeta[gOff + 6];
                        const flagsAndFw = bakedGroupMeta[gOff + 7];

                        const wdx = (normalPack & 3) - 1;
                        const wdy = ((normalPack >>> 2) & 3) - 1;
                        const wdz = ((normalPack >>> 4) & 3) - 1;
                        const fw255 = flagsAndFw & 255;
                        const useSelfLight = (flagsAndFw & 256) !== 0;
                        const cellReceivesLight = (flagsAndFw & 512) !== 0;

                        let light;
                        if (useSelfLight) {
                            light = lightMap[vIdx];
                        } else {
                            const lnx = x + wdx;
                            const lny = y + wdy;
                            const lnz = z + wdz;
                            const lnRaw = getRawPadded(lnx, lny, lnz);
                            if (lnRaw !== 0 && (rawFlags[lnRaw] & FLAG_OPAQUE) !== 0) {
                                light = cellReceivesLight
                                    ? lightMap[vIdx]
                                    : sampleOpenNeighborLight(x, y, z);
                            } else {
                                light = getLightPadded(lnx, lny, lnz);
                            }
                        }

                        let sByte = (lightLevelFactors[(light >> 4) & 15] * 255.0 + 0.5) | 0;
                        let bByte = (lightLevelFactors[light & 15] * 255.0 + 0.5) | 0;
                        if (sByte > 255) sByte = 255;
                        if (bByte > 255) bByte = 255;

                        const groupMatId = (matGroupMatId && matGroupMatId[matId] > 0) ? matGroupMatId[matId] : matId;
                        const batch = getOrAcquireMatBatch(groupMatId);
                        ensureBatchCap(batch, vc, ic);

                        const vBase = batch.vCount;
                        const bPos = batch.pos;
                        const bCol = batch.col;
                        const bBCol = batch.bCol;
                        const bAtlas = batch.atlas;
                        const bIdx = batch.idx;
                        const aOff = matId << 2;
                        const ax = matAtlasInfo ? matAtlasInfo[aOff] : 0;
                        const ay = matAtlasInfo ? matAtlasInfo[aOff + 1] : 0;
                        const az = matAtlasInfo ? matAtlasInfo[aOff + 2] : 0;
                        const aw = matAtlasInfo ? matAtlasInfo[aOff + 3] : 0;

                        let ao0 = 3, ao1 = 3, ao2 = 3, ao3 = 3;
                        let p = vBase * 3;
                        let ap = vBase * 4;
                        for (let vi = 0, o = vStart * 3; vi < vc; vi++, o += 3) {
                            const gx = bakedPos[o];
                            const gy = bakedPos[o + 1];
                            const gz = bakedPos[o + 2];
                            let shByte = fw255;
                            if (applyAO) {
                                const vAo = computeCustomVertexAO(x, y, z, gx, gy, gz, wdx, wdy, wdz, isStairs);
                                if (vi === 0) ao0 = vAo;
                                else if (vi === 1) ao1 = vAo;
                                else if (vi === 2) ao2 = vAo;
                                else if (vi === 3) ao3 = vAo;
                                shByte = (fw255 * AO_CURVE[vAo] + 0.5) | 0;
                                if (shByte > 255) shByte = 255;
                            }
                            bPos[p] = gx + wx;
                            bPos[p + 1] = gy + wy;
                            bPos[p + 2] = gz + wz;
                            bCol[p] = sByte;
                            bCol[p + 1] = bByte;
                            bCol[p + 2] = shByte;
                            bBCol[p] = br;
                            bBCol[p + 1] = bg;
                            bBCol[p + 2] = bb;
                            bAtlas[ap++] = ax;
                            bAtlas[ap++] = ay;
                            bAtlas[ap++] = az;
                            bAtlas[ap++] = aw;
                            p += 3;
                        }

                        batch.uv.set(bakedUv.subarray(vStart * 2, (vStart + vc) * 2), vBase * 2);

                        let ip = batch.iCount;
                        if (
                            applyAO &&
                            vc === 4 && ic === 6 &&
                            ao0 + ao2 < ao1 + ao3 &&
                            bakedIdx[iStart] === 0 && bakedIdx[iStart + 1] === 1 && bakedIdx[iStart + 2] === 2 &&
                            bakedIdx[iStart + 3] === 0 && bakedIdx[iStart + 4] === 2 && bakedIdx[iStart + 5] === 3
                        ) {
                            bIdx[ip++] = vBase + 1;
                            bIdx[ip++] = vBase + 2;
                            bIdx[ip++] = vBase + 3;
                            bIdx[ip++] = vBase + 1;
                            bIdx[ip++] = vBase + 3;
                            bIdx[ip++] = vBase;
                        } else {
                            for (let k = 0; k < ic; k++) {
                                bIdx[ip++] = vBase + bakedIdx[iStart + k];
                            }
                        }

                        batch.vCount = vBase + vc;
                        batch.iCount = ip;
                    }
                }
            }

            if (accumulateMerged) {
                if (countUsedBatchVerts() > vertsBeforeSec) {
                    mergedHasGeometry = true;
                    if (secMinY < mergedMinY) mergedMinY = secMinY;
                    if (secMaxY > mergedMaxY) mergedMaxY = secMaxY;
                }
            } else {
                cubePayload = packUsedBatches(0);
                translucentPayload = packUsedBatches(1);
                waterPayload = packUsedBatches(2);
                releaseUsedBatches();
            }
        }

        let customBuf = null;
        if (customCount > 0) {
            const customArr = _customIdxScratch.slice(0, customCount);
            transferables.push(customArr.buffer);
            customBuf = customArr.buffer;
        }

        if (cubePayload || waterPayload || translucentPayload || customBuf) {
            sectionsOut[sy] = {
                sy,
                minY: secMinY,
                maxY: secMaxY,
                cube: cubePayload,
                water: waterPayload,
                translucent: translucentPayload,
                customBuf
            };
        }
    }

    let mergedSurface = null;
    if (mergeFar && mergedHasGeometry) {
        const mCube = packUsedBatches(0);
        const mTranslucent = packUsedBatches(1);
        const mWater = packUsedBatches(2);
        releaseUsedBatches();
        if (mCube || mWater || mTranslucent) {
            mergedSurface = {
                minY: mergedMinY,
                maxY: mergedMaxY,
                cube: mCube,
                water: mWater,
                translucent: mTranslucent
            };
        }
    } else if (_usedMatIds.length > 0) {
        releaseUsedBatches();
    }

    transferables.push(sectionVis.buffer);

    return {
        result: {
            type: "mesh",
            gen: msg.gen,
            key: msg.key,
            cx,
            cz,
            mergeFar,
            fastLeaves,
            skipPlants,
            smoothLighting,
            skipFarAO,
            plantLod,
            missingNeighborMask: msg.missingNeighborMask | 0,
            sections: sectionsOut,
            mergedSurface,
            sectionVisBuf: sectionVis.buffer
        },
        transferables
    };
}

let meshGen = -1;
let hasMeshCenter = false;
let meshCenterCx = 0;
let meshCenterCz = 0;
let meshMaxR2 = 0;

self.onmessage = function (e) {
    const msg = e.data;
    if (!msg) return;

    if (msg.type === "init") {
        bedrockLevel = msg.bedrockLevel | 0;
        lightLevelFactors = new Float32Array(msg.lightLevelFactors);
        grassPalette = new Uint8Array(msg.grassPalette);
        foliagePalette = new Uint8Array(msg.foliagePalette);
        waterPalette = msg.waterPalette ? new Uint8Array(msg.waterPalette) : grassPalette;
        rawToBlockId = new Uint16Array(msg.rawToBlockId);
        rawFlags = new Uint8Array(msg.rawFlags);
        rawAOBits = msg.rawAOBits ? new Uint8Array(msg.rawAOBits) : null;
        rawToCubeStyle = new Uint16Array(msg.rawToCubeStyle);
        rawToSnowLayers = msg.rawToSnowLayers ? new Uint8Array(msg.rawToSnowLayers) : null;
        rawToCrossMat = msg.rawToCrossMat ? new Uint16Array(msg.rawToCrossMat) : null;
        crossTemplatePos = msg.crossTemplatePos ? new Float32Array(msg.crossTemplatePos) : null;
        crossTemplateUv = msg.crossTemplateUv ? new Float32Array(msg.crossTemplateUv) : null;
        crossTemplateIdx = msg.crossTemplateIdx ? new Uint16Array(msg.crossTemplateIdx) : null;
        snowMatId = msg.snowMatId | 0;
        styleFaceMats = new Uint16Array(msg.styleFaceMats);
        styleLeafCoreMats = new Uint16Array(msg.styleLeafCoreMats);
        matBiomeMode = new Uint8Array(msg.matBiomeMode);
        matIsTranslucent = msg.matIsTranslucent ? new Uint8Array(msg.matIsTranslucent) : null;
        matIsCutout = msg.matIsCutout ? new Uint8Array(msg.matIsCutout) : null;
        matGroupMatId = msg.matGroupMatId ? new Uint16Array(msg.matGroupMatId) : null;
        matAtlasInfo = msg.matAtlasInfo ? new Uint8Array(msg.matAtlasInfo) : null;
        rawToBakedModel = msg.rawToBakedModel ? new Uint16Array(msg.rawToBakedModel) : null;
        bakedModelMeta = msg.bakedModelMeta ? new Int32Array(msg.bakedModelMeta) : null;
        bakedGroupMeta = msg.bakedGroupMeta ? new Int32Array(msg.bakedGroupMeta) : null;
        bakedPos = msg.bakedPos ? new Float32Array(msg.bakedPos) : null;
        bakedUv = msg.bakedUv ? new Float32Array(msg.bakedUv) : null;
        bakedIdx = msg.bakedIdx ? new Uint16Array(msg.bakedIdx) : null;
        rawConnectMask = msg.rawConnectMask ? new Uint8Array(msg.rawConnectMask) : null;
        connectBakedModels = msg.connectBakedModels ? new Uint16Array(msg.connectBakedModels) : null;
        _matBatches = new Array(matBiomeMode.length).fill(null);
        _usedMatIds.length = 0;
        meshGen = -1;
        hasMeshCenter = false;
        initialized = true;
        return;
    }

    if (msg.type === "center") {
        meshGen = msg.gen | 0;
        meshCenterCx = msg.pCx | 0;
        meshCenterCz = msg.pCz | 0;
        meshMaxR2 = Number(msg.maxUnloadR2) || 0;
        hasMeshCenter = meshMaxR2 > 0;
        return;
    }

    if (msg.type === "mesh" && initialized) {
        if (hasMeshCenter && msg.gen === meshGen) {
            const dx = (msg.cx | 0) - meshCenterCx;
            const dz = (msg.cz | 0) - meshCenterCz;
            if ((dx * dx + dz * dz) > meshMaxR2) {
                self.postMessage({ type: "cancelled", gen: msg.gen, key: msg.key });
                return;
            }
        }
        const { result, transferables } = buildChunkInWorker(msg);
        self.postMessage(result, transferables);
    }
};