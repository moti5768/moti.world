"use strict";
import * as THREE from '../build/three.module.js';
import {
    getRawBlockId,
    getRawLocalState,
    getTransformMeta,
    getBlockStateProp,
    getBlockStateRawProp,
    hasBlockStateProp
} from '../blockstate.js';
import {
    getBlockGeometry,
    getCustomGeometryMatrix,
    getLogRotationMatrixReadOnly
} from '../blocks.js';
import { computeSectionVisibilityMask, VIS_ALL } from './occlusion_culler.js';
import { packSparseVoxels, packSparseLight } from './sparse_chunk.js';
import { getRuntimeAtlasBinding } from '../blocks/materials.js';

/* ======================================================
   【16x16x16 セクション チャンクメッシャー】(world/chunk_mesher.js)
   - 3軸 2D Greedy Meshing（不透明・葉キューブ統合）＋ 液体水平面 Greedy Meshing
   - 内側コア葉の動的不透明化（外側Fancy透過＋内部Opaqueコア）
   - aBiomeColor 頂点属性によるバイオーム着色＆草側面オーバーレイ対応
   - カスタム形状テンプレート事前ベイクキャッシュ（ゼロGC）
   - Uint8正規化カラー ＆ onUpload JS配列即時解放
   - 3x3 隣接チャンク境界ビュー・欠損マスク管理
   ====================================================== */

// 4近傍の未ロード／ライト未計算状態を表すビットマスク定数
export const NEIGHBOR_BIT_PX = 1 << 0; // +X (cx + 1, cz)
export const NEIGHBOR_BIT_NX = 1 << 1; // -X (cx - 1, cz)
export const NEIGHBOR_BIT_PZ = 1 << 2; // +Z (cx, cz + 1)
export const NEIGHBOR_BIT_NZ = 1 << 3; // -Z (cx, cz - 1)

const FACE_FW = new Float32Array([0.8, 0.8, 1.0, 0.5, 0.65, 0.65]);
const LIQUID_HEIGHTS = new Float32Array([0.0, 0.12, 0.22, 0.33, 0.44, 0.55, 0.66, 0.77, 0.88, 1.0]);
// Java Edition 準拠の4段階 Ambient Occlusion 減衰係数 (Smooth Lighting と併用して自然な立体感を維持)
const AO_CURVE = new Float32Array([0.58, 0.72, 0.86, 1.0]);

const CUBE_VERTICES = new Int8Array([
    1, 0, 1, 1, 0, 0, 1, 1, 0, 1, 1, 1, // 0: px
    0, 0, 0, 0, 0, 1, 0, 1, 1, 0, 1, 0, // 1: nx
    0, 1, 1, 1, 1, 1, 1, 1, 0, 0, 1, 0, // 2: py
    0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1, // 3: ny
    0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 1, // 4: pz
    1, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1, 0  // 5: nz
]);

const CUBE_NORMALS = new Int8Array([
    1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0,   // 0: px
    -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, // 1: nx
    0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0,   // 2: py
    0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, // 3: ny
    0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1,   // 4: pz
    0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1  // 5: nz
]);

const CUBE_UVS = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);

const _CONN_OFFSETS_DX = [0, 0, 1, -1];
const _CONN_OFFSETS_DZ = [-1, 1, 0, 0];
const _CONN_BITS = [3, 2, 1, 0]; // 北(3), 南(2), 東(1), 西(0)

const MAX_MESH_BATCH_POOL = 24;
const MAX_POOLED_BATCH_VERTS = 8192;

// three.js r128 最適化: WebGL バッファ転送完了直後に JS 側 TypedArray を解放し二重メモリ常駐をゼロ化
function releaseUploadedTypedArray() {
    this.array = null;
}

// フェード終了時の共有 originMat 復帰（単一・配列マテリアル両対応、クロージャ生成ゼロ）
function finalizeChunkMeshFade() {
    if (!this.material) return;
    if (Array.isArray(this.material)) {
        for (let i = 0; i < this.material.length; i++) {
            const m = this.material[i];
            const o = m && m.userData && m.userData.originMat;
            if (o) {
                m.dispose();
                this.material[i] = o;
            }
        }
    } else {
        const o = this.material.userData && this.material.userData.originMat;
        if (o) {
            this.material.dispose();
            this.material = o;
        }
    }
}

function createFadeCloneMaterial(originMat) {
    const fadeMat = originMat.clone();
    fadeMat.vertexColors = true;
    fadeMat.transparent = true;
    fadeMat.opacity = 0;
    fadeMat.depthWrite = false;
    if (fadeMat.color && originMat.color) fadeMat.color.copy(originMat.color);
    fadeMat.userData = {
        originMat,
        realOpacity: originMat.opacity !== undefined ? originMat.opacity : 1.0,
        shaderUniforms: originMat.userData ? originMat.userData.shaderUniforms : null
    };
    if (originMat.customProgramCacheKey) fadeMat.customProgramCacheKey = originMat.customProgramCacheKey;
    if (originMat.onBeforeCompile) fadeMat.onBeforeCompile = originMat.onBeforeCompile;
    return fadeMat;
}

const _opaqueLeafMatCache = new WeakMap();

/**
 * 6方向すべてを囲まれた「内側の葉コア」専用の完全不透明マテリアルを生成・キャッシュする
 */
function getOpaqueLeafMaterial(originMat) {
    if (!originMat) return null;
    let opaqueMat = _opaqueLeafMatCache.get(originMat);
    if (opaqueMat) return opaqueMat;

    opaqueMat = originMat.clone();
    opaqueMat.transparent = false;
    opaqueMat.alphaTest = 0;
    opaqueMat.opacity = 1.0;
    opaqueMat.depthWrite = true;
    opaqueMat.side = THREE.FrontSide;
    opaqueMat.vertexColors = true;
    if (opaqueMat.color && originMat.color) opaqueMat.color.copy(originMat.color);

    const origUserData = originMat.userData || {};
    opaqueMat.userData = {
        ...origUserData,
        isShared: true,
        isOpaqueLeafCore: true
    };

    const hasBiomeTint = !!(origUserData.shaderUniforms && origUserData.shaderUniforms.biomeTintMode > 0);
    const origCompile = originMat.onBeforeCompile;
    const origKey = originMat.customProgramCacheKey;
    opaqueMat.customProgramCacheKey = () => {
        const baseKey = (typeof origKey === "function") ? origKey.call(originMat) : "basic";
        return `${baseKey}_leafcore`;
    };
    opaqueMat.onBeforeCompile = (shader, renderer) => {
        if (typeof origCompile === "function") {
            origCompile.call(opaqueMat, shader, renderer);
        }
        // #include <map_fragment> 内のバイオーム着色後に実行されるよう #include <color_fragment> 直前へ差し込む
        const coreFillRgb = hasBiomeTint ? '( vBiomeTint * 0.16 )' : 'vec3( 0.05, 0.11, 0.03 )';
        shader.fragmentShader = shader.fragmentShader.replace(
            '#include <color_fragment>',
            `#ifdef USE_MAP
            if ( texelColor.a < 0.5 ) {
                diffuseColor.rgb = diffuse * ${coreFillRgb};
                diffuseColor.a = opacity;
            }
            #endif
            #include <color_fragment>`
        );
    };

    _opaqueLeafMatCache.set(originMat, opaqueMat);
    return opaqueMat;
}

export function createChunkMesher(deps) {
    const {
        CHUNK_SIZE,
        CHUNK_HEIGHT,
        SECTION_HEIGHT,
        SECTIONS_PER_CHUNK,
        BEDROCK_LEVEL,
        BLOCK_TYPES,
        LIGHT_LEVEL_FACTORS,
        encodeChunkKey,
        isOpaqueBlock,
        isGreedyCubeBlock,
        isCustomGeometryBlock,
        cullSameBlock,
        isLogBlock,
        isLeavesBlock,
        getChunkBiomeColors,
        blockConfigFastArray,
        getBlockMaterialsFast,
        getChunkVoxelData,
        getLoadedVoxelData,
        isChunkDecorated,
        captureBaseChunkData,
        getLightMap,
        generateChunkLightMap,
        getWireConnectionMask,
        getFireConnectionMask = null,
        hasActiveBlockAnimations,
        isCoordHiddenByAnimation,
        isSmoothLightingEnabled = () => true,
        onSectionBuilt
    } = deps;

    const CH_H = CHUNK_HEIGHT;
    const CH_S = CHUNK_SIZE;
    const STRIDE_Z = CH_H;
    const STRIDE_X = CH_H * CH_S;

    // 再利用一時ベクトル・行列
    const _v1 = new THREE.Vector3();
    const _n1 = new THREE.Vector3();
    const _m1 = new THREE.Matrix4();
    const _r1 = new THREE.Matrix4();
    const _mTemp = new THREE.Matrix4();
    const _dirVectors = [
        new THREE.Vector3(1, 0, 0),  // 0: px
        new THREE.Vector3(-1, 0, 0), // 1: nx
        new THREE.Vector3(0, 1, 0),  // 2: py
        new THREE.Vector3(0, -1, 0), // 3: ny
        new THREE.Vector3(0, 0, 1),  // 4: pz
        new THREE.Vector3(0, 0, -1)  // 5: nz
    ];

    // 再利用スクラッチバッチプール
    const _meshBatchPool = [];
    const _opaqueBatchMap = new Map();
    const _waterBatchMap = new Map();
    const _translucentBatchMap = new Map();

    // 2D Greedy Meshing 用再利用バッファ
    const _greedyMaskPos = new Int32Array(16 * CH_H);
    const _greedyMaskNeg = new Int32Array(16 * CH_H);
    const _greedyMatToId = new Map();
    const _greedyIdToMat = [null]; // 1-based（0 は「面なし」予約）
    const _greedyMatUsesBiome = new Uint8Array(4096);
    const _syncCustomIdx = new Uint16Array(4096);

    // カスタム形状テンプレート事前ベイクキャッシュ
    const _bakedCustomTemplateCache = new Map();

    // AO 遮蔽ビットテーブル (bit0: 下半分遮蔽 / bit1: 上半分遮蔽)
    // フルブロック・ダブルスラブ=3、下付きスラブ・通常階段=1、上付きスラブ・逆さ階段=2
    const AO_BIT_BOTTOM = 1;
    const AO_BIT_TOP = 2;
    const _rawAOBits = new Uint8Array(65536);
    let _rawAOBitsReady = false;

    function ensureRawAOBits() {
        if (_rawAOBitsReady) return _rawAOBits;
        _rawAOBits.fill(0);
        const maxId = blockConfigFastArray.length;
        for (let raw = 1; raw < 65536; raw++) {
            const id = getRawBlockId(raw) | 0;
            if (id <= 0 || id >= maxId) continue;
            const cfg = blockConfigFastArray[id];
            if (!cfg) continue;

            if (isOpaqueBlock[id] === 1 || (isLeavesBlock && isLeavesBlock[id] === 1)) {
                _rawAOBits[raw] = AO_BIT_BOTTOM | AO_BIT_TOP;
                continue;
            }
            const meta = getRawLocalState(raw) | 0;
            if (cfg.isSlab === true && hasBlockStateProp(id, "type")) {
                const slabType = getBlockStateProp(id, meta, "type");
                if (slabType === "double") _rawAOBits[raw] = AO_BIT_BOTTOM | AO_BIT_TOP;
                else if (slabType === "top") _rawAOBits[raw] = AO_BIT_TOP;
                else _rawAOBits[raw] = AO_BIT_BOTTOM;
                continue;
            }
            if (cfg.isStairs === true) {
                // 階段は上付き(half=top)でも背面下半分が地面に接地し上面が直射日光を遮るため上下ともAO遮蔽あり
                _rawAOBits[raw] = AO_BIT_BOTTOM | AO_BIT_TOP;
            }
        }
        _rawAOBitsReady = true;
        return _rawAOBits;
    }

    /**
     * 横向き原木・階段・ハーフブロック等カスタム形状の 1 頂点に対する AO (0..3) を算出
     * @param {number} vx,vy,vz - ブロック内ローカル頂点座標 (0..1)
     * @param {number} wdx,wdy,wdz - 面のワールド軸方向法線 (-1|0|1)
     */
    function computeCustomVertexAO(x, y, z, vx, vy, vz, wdx, wdy, wdz, isStairs, getRawFn, aoBitsTable) {
        const isBlocked = (ax, ay, az, mask) => ((aoBitsTable[getRawFn(ax, ay, az)] & mask) !== 0) ? 1 : 0;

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
                const s1 = (ox !== 0) ? isBlocked(nx + ox, ny, nz, mask) : 0;
                const s2 = (oz !== 0) ? isBlocked(nx, ny, nz + oz, mask) : 0;
                const c = (ox !== 0 && oz !== 0)
                    ? ((s1 & s2) ? 1 : isBlocked(nx + ox, ny, nz + oz, mask))
                    : 0;
                return (s1 & s2) ? 0 : (3 - (s1 + s2 + c));
            }

            const hMask = (vy <= 0.51) ? AO_BIT_BOTTOM : AO_BIT_TOP;
            const vMask = (oy < 0) ? AO_BIT_TOP : AO_BIT_BOTTOM;

            if (wdx !== 0) {
                const s1 = (oy !== 0) ? isBlocked(nx, ny + oy, nz, vMask) : 0;
                const s2 = (oz !== 0) ? isBlocked(nx, ny, nz + oz, hMask) : 0;
                const c = (oy !== 0 && oz !== 0)
                    ? ((s1 & s2) ? 1 : isBlocked(nx, ny + oy, nz + oz, vMask))
                    : 0;
                return (s1 & s2) ? 0 : (3 - (s1 + s2 + c));
            } else {
                const s1 = (oy !== 0) ? isBlocked(nx, ny + oy, nz, vMask) : 0;
                const s2 = (ox !== 0) ? isBlocked(nx + ox, ny, nz, hMask) : 0;
                const c = (oy !== 0 && ox !== 0)
                    ? ((s1 & s2) ? 1 : isBlocked(nx + ox, ny + oy, nz, vMask))
                    : 0;
                return (s1 & s2) ? 0 : (3 - (s1 + s2 + c));
            }
        }

        // ブロック内部面（下付きスラブ上面・階段の下段踏面や蹴上げ面など）
        let occ = 0;
        if (wdy !== 0) {
            const sideMask = (wdy > 0) ? AO_BIT_TOP : AO_BIT_BOTTOM;
            const s1 = (ox !== 0) ? isBlocked(x + ox, y, z, sideMask) : 0;
            const s2 = (oz !== 0) ? isBlocked(x, y, z + oz, sideMask) : 0;
            const c = (ox !== 0 && oz !== 0)
                ? ((s1 & s2) ? 1 : isBlocked(x + ox, y, z + oz, sideMask))
                : 0;
            occ = (s1 & s2) ? 3 : (s1 + s2 + c);
            // 階段の下段踏面と背もたれの接合線（内角）へ自然なセルフ AO を付与
            if (isStairs && ((vx > 0.45 && vx < 0.55) || (vz > 0.45 && vz < 0.55))) {
                occ += 1;
            }
        } else {
            const hMask = (vy <= 0.51) ? AO_BIT_BOTTOM : AO_BIT_TOP;
            const vMask = (oy < 0) ? AO_BIT_TOP : AO_BIT_BOTTOM;
            const s1 = (oy !== 0) ? isBlocked(x, y + oy, z, vMask) : 0;
            const s2 = (wdx !== 0)
                ? ((oz !== 0) ? isBlocked(x, y, z + oz, hMask) : 0)
                : ((ox !== 0) ? isBlocked(x + ox, y, z, hMask) : 0);
            occ = s1 + s2;
            // 階段の蹴上げ面と下段踏面の接合線（内角）へ自然なセルフ AO を付与
            if (isStairs && vy > 0.45 && vy < 0.55) {
                occ += 1;
            }
        }
        return occ >= 3 ? 0 : (3 - occ);
    }

    const _OPEN_LIGHT_DX = [1, -1, 0, 0, 0, 0];
    const _OPEN_LIGHT_DY = [0, 0, 1, -1, 0, 0];
    const _OPEN_LIGHT_DZ = [0, 0, 0, 0, 1, -1];

    function sampleOpenNeighborLight(x, y, z, getFn, getLightFn) {
        let maxSky = 0;
        let maxBlk = 0;
        for (let i = 0; i < 6; i++) {
            const nx = x + _OPEN_LIGHT_DX[i];
            const ny = y + _OPEN_LIGHT_DY[i];
            const nz = z + _OPEN_LIGHT_DZ[i];
            const nt = getFn(nx, ny, nz);
            if (nt !== 0 && isOpaqueBlock[nt] === 1) continue;
            const lv = getLightFn(nx, ny, nz);
            const s = (lv >> 4) & 15;
            const b = lv & 15;
            if (s > maxSky) maxSky = s;
            if (b > maxBlk) maxBlk = b;
        }
        return (maxSky << 4) | maxBlk;
    }

    // 3x3 隣接チャンク参照用再利用バッファ（index = (dx + 1) * 3 + (dz + 1)、中央は 4）
    const _boundaryVoxelGrid = new Array(9).fill(null);
    const _boundaryLightGrid = new Array(9).fill(null);

    // 液体（水・溶岩）の水平面 (+Y / -Y) 2D Greedy Meshing 用再利用バッファ（ゼロGC）
    const _liquidTopMask = new Int32Array(4096); // (ly << 8) | (z << 4) | x
    const _liquidBotMask = new Int32Array(4096);
    const _liquidStyleMap = new Map();
    const _liquidStyles = [null]; // 1-based（0 は「面なし」予約）
    const _liquidFlatInfoCache = new Map();
    const _smoothS = new Uint8Array(4);
    const _smoothB = new Uint8Array(4);

    // 葉ブロックの内側コア判定用スタンプキャッシュ（完全ゼロGC）
    const _secInnerLeafState = new Uint32Array(4096);
    let _innerLeafStamp = 2;

    function acquireMeshBatch() {
        if (_meshBatchPool.length > 0) {
            const b = _meshBatchPool.pop();
            b.vCount = 0;
            b.iCount = 0;
            return b;
        }
        const initV = 512;
        const initI = 768;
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

    function fillBatchAtlas(batch, vBase, count, binding) {
        if (!binding) return;
        const arr = batch.atlas;
        const ax = binding.col, ay = binding.row, az = binding.mode, aw = binding.aux;
        let p = vBase * 4;
        for (let i = 0; i < count; i++) {
            arr[p++] = ax;
            arr[p++] = ay;
            arr[p++] = az;
            arr[p++] = aw;
        }
    }

    function ensureBatchCapacity(batch, addVerts, addIndices) {
        const needV = batch.vCount + addVerts;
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

        const needI = batch.iCount + addIndices;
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

    function getOrAcquireBatch(batchMap, mat) {
        let b = batchMap.get(mat);
        if (b === undefined) {
            b = acquireMeshBatch();
            batchMap.set(mat, b);
        }
        return b;
    }

    function releaseBatchMap(batchMap) {
        for (const batch of batchMap.values()) {
            batch.vCount = 0;
            batch.iCount = 0;
            if (_meshBatchPool.length < MAX_MESH_BATCH_POOL && batch.vCap <= MAX_POOLED_BATCH_VERTS) {
                _meshBatchPool.push(batch);
            }
        }
        batchMap.clear();
    }

    function getGreedyMatId(mat) {
        let id = _greedyMatToId.get(mat);
        if (id === undefined) {
            id = _greedyIdToMat.length;
            _greedyIdToMat.push(mat);
            _greedyMatToId.set(mat, id);
            if (id < _greedyMatUsesBiome.length) {
                const su = mat && mat.userData && mat.userData.shaderUniforms;
                _greedyMatUsesBiome[id] = (su && su.biomeTintMode > 0) ? 1 : 0;
            }
        }
        return id;
    }

    function getConnectionMaskLocal(lx, ly, lz, targetGeometryType, getRawFn) {
        let mask = 0;
        for (let i = 0; i < 4; i++) {
            const neighborRaw = getRawFn(lx + _CONN_OFFSETS_DX[i], ly, lz + _CONN_OFFSETS_DZ[i]);
            const neighborId = getRawBlockId(neighborRaw);
            if (neighborId === 0) continue;

            if (isOpaqueBlock[neighborId] === 1) {
                mask |= (1 << _CONN_BITS[i]);
                continue;
            }
            const cfg = blockConfigFastArray[neighborId];
            if (!cfg) continue;
            if (cfg.geometryType === targetGeometryType) {
                mask |= (1 << _CONN_BITS[i]);
                continue;
            }
            if (
                cfg.isSlab === true &&
                hasBlockStateProp(neighborId, "type") &&
                getBlockStateProp(neighborId, getRawLocalState(neighborRaw), "type") === "double"
            ) {
                mask |= (1 << _CONN_BITS[i]);
            }
        }
        return mask;
    }

    function resolveDynamicShapeMeta(type, cfg, meta, x, y, z, aboveType, getFn, getRawFn) {
        const mode = cfg.shapeMode;
        if (!mode || mode === "static") return 0;
        if (mode === "raw") return meta;
        if (mode === "connect_fence") return getConnectionMaskLocal(x, y, z, "fence", getRawFn);
        if (mode === "connect_pane") return getConnectionMaskLocal(x, y, z, "pane", getRawFn);
        if (mode === "connect_wire") return getWireConnectionMask(x, y, z, getRawFn);
        if (mode === "connect_fire") return typeof getFireConnectionMask === "function" ? getFireConnectionMask(x, y, z, getRawFn) : 1;
        if (mode === "liquid") return (aboveType === type) ? 8 : (meta & 0xF);
        if (mode.startsWith("propRaw:")) {
            return getBlockStateRawProp(type, meta, mode.slice(8));
        }
        return meta;
    }

    function getBakedCustomTemplate(type, cfg, shapeMeta, transformMeta) {
        const key = type * 65536 + ((shapeMeta & 0xFFF) << 4) + (transformMeta & 0xF);
        const cached = _bakedCustomTemplateCache.get(key);
        if (cached !== undefined) return cached;

        const srcGeom = getBlockGeometry(cfg.geometryType, cfg, shapeMeta);
        if (!srcGeom) {
            _bakedCustomTemplateCache.set(key, null);
            return null;
        }

        const posAttr = srcGeom.getAttribute('position');
        const normAttr = srcGeom.getAttribute('normal');
        const uvAttr = srcGeom.getAttribute('uv');
        const indexAttr = srcGeom.index;
        const totalIdxCount = indexAttr ? indexAttr.count : posAttr.count;
        const groups = (srcGeom.groups && srcGeom.groups.length > 0)
            ? srcGeom.groups
            : [{ start: 0, count: totalIdxCount, materialIndex: 0 }];

        getCustomGeometryMatrix(transformMeta, _m1, _r1, _mTemp);
        _mTemp.makeTranslation(0.5, 0.5, 0.5);
        _m1.premultiply(_mTemp);

        const isUpsideDown = ((transformMeta >> 2) & 1) !== 0;
        const isCross = (cfg.geometryType === "cross");
        const isFire = (cfg.geometryType === "fire");
        const isFence = (cfg.geometryType === "fence");
        const isVine = (cfg.geometryType === "vine");
        const useSelfLight = isCross || isFire || isFence || isVine || (cfg.isLadder === true);
        const bakedGroups = [];

        for (let g = 0; g < groups.length; g++) {
            const grp = groups[g];
            const start = grp.start;
            const end = Math.min(start + grp.count, totalIdxCount);
            const idxCount = end - start;
            if (idxCount <= 0) continue;

            const vertRemap = new Map();
            const localIndices = new Uint16Array(idxCount);
            const origVertIndices = [];

            for (let k = 0; k < idxCount; k++) {
                const oldIdx = indexAttr ? indexAttr.array[start + k] : (start + k);
                let newIdx = vertRemap.get(oldIdx);
                if (newIdx === undefined) {
                    newIdx = origVertIndices.length;
                    vertRemap.set(oldIdx, newIdx);
                    origVertIndices.push(oldIdx);
                }
                localIndices[k] = newIdx;
            }

            const vertCount = origVertIndices.length;
            const bPos = new Float32Array(vertCount * 3);
            const bUv = new Float32Array(vertCount * 2);

            const firstOld = origVertIndices[0] * 3;
            const fnx = normAttr ? normAttr.array[firstOld] : 0;
            const fny = normAttr ? normAttr.array[firstOld + 1] : 1;
            const fnz = normAttr ? normAttr.array[firstOld + 2] : 0;
            const ax = Math.abs(fnx), ay = Math.abs(fny), az = Math.abs(fnz);
            let dir;
            if (ax >= ay && ax >= az) dir = fnx > 0 ? 0 : 1;
            else if (ay >= ax && ay >= az) dir = fny > 0 ? 2 : 3;
            else dir = fnz > 0 ? 4 : 5;

            _v1.copy(_dirVectors[dir]).applyMatrix4(_r1);
            const wdx = Math.round(_v1.x);
            const wdy = Math.round(_v1.y);
            const wdz = Math.round(_v1.z);

            let fw = 1.0;
            if (!isCross && !isFire && !isVine) {
                if (wdy > 0.5) fw = 1.0;
                else if (wdy < -0.5) fw = 0.5;
                else if (Math.abs(wdz) > 0.5) fw = 0.65;
                else fw = 0.8;
            }

            let minX = Infinity, maxX = -Infinity;
            let minY = Infinity, maxY = -Infinity;
            let minZ = Infinity, maxZ = -Infinity;

            for (let vi = 0; vi < vertCount; vi++) {
                const oi = origVertIndices[vi];
                const o3 = oi * 3;
                const o2 = oi * 2;
                const d3 = vi * 3;
                const d2 = vi * 2;

                _v1.set(posAttr.array[o3], posAttr.array[o3 + 1], posAttr.array[o3 + 2]).applyMatrix4(_m1);
                bPos[d3] = _v1.x;
                bPos[d3 + 1] = _v1.y;
                bPos[d3 + 2] = _v1.z;

                if (_v1.x < minX) minX = _v1.x;
                if (_v1.x > maxX) maxX = _v1.x;
                if (_v1.y < minY) minY = _v1.y;
                if (_v1.y > maxY) maxY = _v1.y;
                if (_v1.z < minZ) minZ = _v1.z;
                if (_v1.z > maxZ) maxZ = _v1.z;

                const ony = normAttr ? normAttr.array[o3 + 1] : 1;
                let u = uvAttr ? uvAttr.array[o2] : 0;
                let v = uvAttr ? uvAttr.array[o2 + 1] : 0;
                if (isUpsideDown && Math.abs(ony) < 0.1) {
                    u = 1.0 - u;
                    v = 1.0 - v;
                }
                bUv[d2] = u;
                bUv[d2 + 1] = v;
            }

            const cellReceivesLight = (cfg.transparent === true) && (cfg.lightOpacity === undefined || cfg.lightOpacity < 15);
            let grpSelfLight = useSelfLight;

            if (!grpSelfLight && cellReceivesLight && cfg.geometryType !== "water") {
                const isFlushBoundary =
                    (wdx > 0 && maxX >= 0.999) ||
                    (wdx < 0 && minX <= 0.001) ||
                    (wdy > 0 && maxY >= 0.999) ||
                    (wdy < 0 && minY <= 0.001) ||
                    (wdz > 0 && maxZ >= 0.999) ||
                    (wdz < 0 && minZ <= 0.001);
                if (!isFlushBoundary) {
                    grpSelfLight = true;
                }
            }

            bakedGroups.push({
                pos: bPos,
                uv: bUv,
                idx: localIndices,
                vertCount,
                idxCount,
                matIdx: grp.materialIndex,
                dir,
                wdx,
                wdy,
                wdz,
                fw255: fw * 255.0,
                useSelfLight: grpSelfLight,
                cellReceivesLight
            });
        }

        _bakedCustomTemplateCache.set(key, bakedGroups);
        return bakedGroups;
    }

    /**
     * 液体テンプレートの上面(+Y)・下面(-Y)が水平フル幅(0..1)か自動解析しキャッシュする
     */
    function getLiquidFlatInfo(type, shapeMeta, transformMeta, bakedGroups) {
        const key = type * 65536 + ((shapeMeta & 0xFFF) << 4) + (transformMeta & 0xF);
        const cached = _liquidFlatInfoCache.get(key);
        if (cached !== undefined) return cached;

        let topGrp = null, topCount = 0;
        let botGrp = null, botCount = 0;

        for (let g = 0; g < bakedGroups.length; g++) {
            const grp = bakedGroups[g];
            if (grp.dir === 2) { topGrp = grp; topCount++; }
            else if (grp.dir === 3) { botGrp = grp; botCount++; }
        }

        const analyzeFace = (grp, count) => {
            if (count !== 1 || !grp || grp.vertCount < 4) return null;
            const p = grp.pos;
            const y0 = p[1];
            let minX = p[0], maxX = p[0];
            let minZ = p[2], maxZ = p[2];
            for (let i = 0, len = grp.vertCount * 3; i < len; i += 3) {
                const vx = p[i], vy = p[i + 1], vz = p[i + 2];
                if (Math.abs(vy - y0) > 1e-4) return null; // 斜め水面は Greedy 対象外
                if (vx < minX) minX = vx;
                if (vx > maxX) maxX = vx;
                if (vz < minZ) minZ = vz;
                if (vz > maxZ) maxZ = vz;
            }
            if (minX > 0.001 || maxX < 0.999 || minZ > 0.001 || maxZ < 0.999) return null;
            return { yOff: y0, matIdx: grp.matIdx, fw255: grp.fw255 };
        };

        const info = {
            top: analyzeFace(topGrp, topCount),
            bot: analyzeFace(botGrp, botCount)
        };
        _liquidFlatInfoCache.set(key, info);
        return info;
    }

    function getLiquidStyleId(mat, yOff, fw255, isWaterBatch) {
        const yMilli = Math.round(yOff * 1000);
        const key = `${getGreedyMatId(mat)}_${yMilli}_${isWaterBatch ? 1 : 0}`;
        let id = _liquidStyleMap.get(key);
        if (id === undefined) {
            // Greedy クワッドの UV リピート (0..w, 0..h) が正しくタイルされるよう保証
            if (mat.map && (mat.map.wrapS !== THREE.RepeatWrapping || mat.map.wrapT !== THREE.RepeatWrapping)) {
                mat.map.wrapS = THREE.RepeatWrapping;
                mat.map.wrapT = THREE.RepeatWrapping;
                mat.map.needsUpdate = true;
            }
            id = _liquidStyles.length;
            _liquidStyles.push({ mat, yOff, fw255, isWaterBatch });
            _liquidStyleMap.set(key, id);
        }
        return id;
    }

    /**
     * 液体（水・溶岩）の水平面 (+Y / -Y) 2D Greedy Meshing 共通出力ヘルパー
     */
    function flushLiquidGreedyMasks(liquidTopLayerMask, liquidBotLayerMask, baseX, baseZ, yStart, biomeTintTable) {
        if (liquidTopLayerMask === 0 && liquidBotLayerMask === 0) return;

        const emitLiquidSlice = (maskBuf, isTop, ly) => {
            const layerOff = ly << 8;
            const yWorldBase = BEDROCK_LEVEL + yStart + ly;

            for (let z = 0; z < CH_S; z = (z + 1) | 0) {
                const rowOff = layerOff | (z << 4);
                for (let x = 0; x < CH_S;) {
                    const key = maskBuf[rowOff | x];
                    if (key === 0) { x++; continue; }

                    const isGradLiq = (((key >>> 8) & 15) === 15);
                    let w = 1;
                    if (!isGradLiq) {
                        while (x + w < CH_S && maskBuf[rowOff | (x + w)] === key) w++;
                    }

                    let h = 1;
                    if (!isGradLiq) {
                        outerLiq: while (z + h < CH_S) {
                            const nextRow = layerOff | ((z + h) << 4);
                            for (let k = 0; k < w; k++) {
                                if (maskBuf[nextRow | (x + k)] !== key) break outerLiq;
                            }
                            h++;
                        }
                    }

                    for (let dz = 0; dz < h; dz++) {
                        const clrRow = layerOff | ((z + dz) << 4);
                        for (let dx = 0; dx < w; dx++) maskBuf[clrRow | (x + dx)] = 0;
                    }

                    const style = _liquidStyles[key >>> 12];
                    const biomeIdx = (key >>> 8) & 15;
                    if (style) {
                        const batch = getOrAcquireBatch(style.isWaterBatch ? _waterBatchMap : _opaqueBatchMap, style.mat);
                        ensureBatchCapacity(batch, 4, 6);

                        const light = key & 0xFF;
                        let sByte = (LIGHT_LEVEL_FACTORS[(light >> 4) & 15] * 255.0 + 0.5) | 0;
                        let bByte = (LIGHT_LEVEL_FACTORS[light & 15] * 255.0 + 0.5) | 0;
                        let fwByte = (style.fw255 + 0.5) | 0;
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
                        const x0 = baseX + x;
                        const z0 = baseZ + z;
                        const yPos = yWorldBase + style.yOff;

                        if (isTop) {
                            pos[p0] = x0; pos[p0 + 1] = yPos; pos[p0 + 2] = z0 + h;
                            pos[p0 + 3] = x0 + w; pos[p0 + 4] = yPos; pos[p0 + 5] = z0 + h;
                            pos[p0 + 6] = x0 + w; pos[p0 + 7] = yPos; pos[p0 + 8] = z0;
                            pos[p0 + 9] = x0; pos[p0 + 10] = yPos; pos[p0 + 11] = z0;
                        } else {
                            pos[p0] = x0; pos[p0 + 1] = yPos; pos[p0 + 2] = z0;
                            pos[p0 + 3] = x0 + w; pos[p0 + 4] = yPos; pos[p0 + 5] = z0;
                            pos[p0 + 6] = x0 + w; pos[p0 + 7] = yPos; pos[p0 + 8] = z0 + h;
                            pos[p0 + 9] = x0; pos[p0 + 10] = yPos; pos[p0 + 11] = z0 + h;
                        }

                        for (let k = 0; k < 12; k += 3) {
                            col[p0 + k] = sByte;
                            col[p0 + k + 1] = bByte;
                            col[p0 + k + 2] = fwByte;
                        }

                        if (biomeIdx === 15 && biomeTintTable && biomeTintTable.waterVerts) {
                            const wv = biomeTintTable.waterVerts;
                            const k00 = (z * 17 + x) * 3;
                            const k10 = k00 + 3;
                            const k01 = ((z + 1) * 17 + x) * 3;
                            const k11 = k01 + 3;
                            if (isTop) {
                                bCol[p0] = wv[k01]; bCol[p0 + 1] = wv[k01 + 1]; bCol[p0 + 2] = wv[k01 + 2];
                                bCol[p0 + 3] = wv[k11]; bCol[p0 + 4] = wv[k11 + 1]; bCol[p0 + 5] = wv[k11 + 2];
                                bCol[p0 + 6] = wv[k10]; bCol[p0 + 7] = wv[k10 + 1]; bCol[p0 + 8] = wv[k10 + 2];
                                bCol[p0 + 9] = wv[k00]; bCol[p0 + 10] = wv[k00 + 1]; bCol[p0 + 11] = wv[k00 + 2];
                            } else {
                                bCol[p0] = wv[k00]; bCol[p0 + 1] = wv[k00 + 1]; bCol[p0 + 2] = wv[k00 + 2];
                                bCol[p0 + 3] = wv[k10]; bCol[p0 + 4] = wv[k10 + 1]; bCol[p0 + 5] = wv[k10 + 2];
                                bCol[p0 + 6] = wv[k11]; bCol[p0 + 7] = wv[k11 + 1]; bCol[p0 + 8] = wv[k11 + 2];
                                bCol[p0 + 9] = wv[k01]; bCol[p0 + 10] = wv[k01 + 1]; bCol[p0 + 11] = wv[k01 + 2];
                            }
                        } else {
                            let br = 255, bg = 255, bb = 255;
                            if (biomeIdx > 0 && biomeTintTable && biomeTintTable.waterPalette) {
                                const pi = (biomeIdx - 1) * 3;
                                if (pi + 2 < biomeTintTable.waterPalette.length) {
                                    br = biomeTintTable.waterPalette[pi];
                                    bg = biomeTintTable.waterPalette[pi + 1];
                                    bb = biomeTintTable.waterPalette[pi + 2];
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
                        uv[u0 + 4] = w; uv[u0 + 5] = h;
                        uv[u0 + 6] = 0; uv[u0 + 7] = h;

                        idx[i0] = vBase; idx[i0 + 1] = vBase + 1; idx[i0 + 2] = vBase + 2;
                        idx[i0 + 3] = vBase; idx[i0 + 4] = vBase + 2; idx[i0 + 5] = vBase + 3;

                        batch.vCount = vBase + 4;
                        batch.iCount = i0 + 6;
                    }

                    x += w;
                }
            }
        };

        for (let ly = 0; ly < SECTION_HEIGHT; ly++) {
            if (((liquidTopLayerMask >> ly) & 1) !== 0) emitLiquidSlice(_liquidTopMask, true, ly);
            if (((liquidBotLayerMask >> ly) & 1) !== 0) emitLiquidSlice(_liquidBotMask, false, ly);
        }
    }

    function buildCombinedMeshFromBatches(batchMap, renderOrder, useFadeIn, baseX, baseZ, maxY, minY = 0) {
        let totalVerts = 0;
        let totalIndices = 0;
        let hasAtlas = false;

        for (const [originMat, batch] of batchMap.entries()) {
            if (batch.vCount > 0 && batch.iCount > 0) {
                totalVerts += batch.vCount;
                totalIndices += batch.iCount;
                if (originMat && originMat.userData && originMat.userData.isRuntimeAtlas) {
                    hasAtlas = true;
                }
            }
        }

        if (totalVerts === 0 || totalIndices === 0) return null;

        const finalPos = new Float32Array(totalVerts * 3);
        const finalCol = new Uint8Array(totalVerts * 3);
        const finalBCol = new Uint8Array(totalVerts * 3);
        const finalAtlas = hasAtlas ? new Uint8Array(totalVerts * 4) : null;
        const finalUv = new Float32Array(totalVerts * 2);
        const finalIdx = (totalVerts <= 65535)
            ? new Uint16Array(totalIndices)
            : new Uint32Array(totalIndices);

        const geom = new THREE.BufferGeometry();
        const materials = [];

        let vOffset = 0;
        let iOffset = 0;

        for (let pass = 0; pass < 2; pass++) {
            const wantCutout = (pass === 1);
            for (const [originMat, batch] of batchMap.entries()) {
                if ((originMat.alphaTest > 0) !== wantCutout) continue;
                const vc = batch.vCount;
                const ic = batch.iCount;
                if (vc === 0 || ic === 0) continue;

                const v3 = vc * 3;
                const v4 = vc * 4;
                const v2 = vc * 2;
                finalPos.set(batch.pos.subarray(0, v3), vOffset * 3);
                finalCol.set(batch.col.subarray(0, v3), vOffset * 3);
                finalBCol.set(batch.bCol.subarray(0, v3), vOffset * 3);
                if (hasAtlas) {
                    finalAtlas.set(batch.atlas.subarray(0, v4), vOffset * 4);
                }
                finalUv.set(batch.uv.subarray(0, v2), vOffset * 2);

                const srcIdx = batch.idx;
                for (let k = 0; k < ic; k++) {
                    finalIdx[iOffset + k] = srcIdx[k] + vOffset;
                }

                if ((renderOrder === 10 || renderOrder === 11) && originMat.transparent && !originMat.depthWrite) {
                    originMat.depthWrite = true;
                    originMat.needsUpdate = true;
                }
                const matIndex = materials.length;
                materials.push(useFadeIn ? createFadeCloneMaterial(originMat) : originMat);
                geom.addGroup(iOffset, ic, matIndex);

                vOffset += vc;
                iOffset += ic;
            }
        }

        geom.setAttribute('position', new THREE.BufferAttribute(finalPos, 3).onUpload(releaseUploadedTypedArray));
        geom.setAttribute('color', new THREE.BufferAttribute(finalCol, 3, true).onUpload(releaseUploadedTypedArray));
        geom.setAttribute('aBiomeColor', new THREE.BufferAttribute(finalBCol, 3, true).onUpload(releaseUploadedTypedArray));
        if (hasAtlas) {
            geom.setAttribute('aAtlas', new THREE.BufferAttribute(finalAtlas, 4, false).onUpload(releaseUploadedTypedArray));
        }
        geom.setAttribute('uv', new THREE.BufferAttribute(finalUv, 2).onUpload(releaseUploadedTypedArray));
        geom.setIndex(new THREE.BufferAttribute(finalIdx, 1).onUpload(releaseUploadedTypedArray));

        const boxMinY = BEDROCK_LEVEL + minY;
        const boxMaxY = BEDROCK_LEVEL + ((maxY + 1) < CH_H ? (maxY + 1) : CH_H);
        const cxS = baseX + 8.0;
        const cyS = (boxMinY + boxMaxY) * 0.5;
        const czS = baseZ + 8.0;
        const halfH = (boxMaxY - boxMinY) * 0.5;
        const radius = Math.sqrt(64.0 + halfH * halfH + 64.0);
        geom.boundingBox = new THREE.Box3(
            new THREE.Vector3(baseX, boxMinY, baseZ),
            new THREE.Vector3(baseX + CH_S, boxMaxY, baseZ + CH_S)
        );
        geom.boundingSphere = new THREE.Sphere(new THREE.Vector3(cxS, cyS, czS), radius);

        const meshMat = (materials.length === 1) ? materials[0] : materials;
        const mesh = new THREE.Mesh(geom, meshMat);
        mesh.renderOrder = renderOrder;
        mesh.frustumCulled = false;
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        if (useFadeIn) {
            mesh.userData.finalizeFade = finalizeChunkMeshFade;
        }
        return mesh;
    }

    function populateChunkBoundaryView(cx, cz, centerVoxelData, centerLightMap) {
        let missingNeighborMask = 0;

        for (let dx = -1; dx <= 1; dx++) {
            for (let dz = -1; dz <= 1; dz++) {
                const gridIdx = (dx + 1) * 3 + (dz + 1);
                if (dx === 0 && dz === 0) {
                    _boundaryVoxelGrid[4] = centerVoxelData;
                    _boundaryLightGrid[4] = centerLightMap;
                    continue;
                }

                const nKey = encodeChunkKey(cx + dx, cz + dz);
                const nVoxel = getLoadedVoxelData(nKey);
                const nLight = getLightMap(nKey);

                _boundaryVoxelGrid[gridIdx] = nVoxel;
                _boundaryLightGrid[gridIdx] = nLight;

                if (!nVoxel || !nLight) {
                    if (dx === 1 && dz === 0) missingNeighborMask |= NEIGHBOR_BIT_PX;
                    else if (dx === -1 && dz === 0) missingNeighborMask |= NEIGHBOR_BIT_NX;
                    else if (dx === 0 && dz === 1) missingNeighborMask |= NEIGHBOR_BIT_PZ;
                    else if (dx === 0 && dz === -1) missingNeighborMask |= NEIGHBOR_BIT_NZ;
                }
            }
        }

        return missingNeighborMask;
    }

    function recomputeChunkBoundingBox(container) {
        const baseX = container.userData.cx * CH_S;
        const baseZ = container.userData.cz * CH_S;
        const sections = container.userData.sections;

        let minY = CH_H;
        let maxY = -1;
        if (sections) {
            for (let sy = 0; sy < SECTIONS_PER_CHUNK; sy++) {
                const sec = sections[sy];
                if (!sec || !sec.userData.boundingBox) continue;
                const sb = sec.userData.boundingBox;
                if (sb.min.y < minY) minY = sb.min.y;
                if (sb.max.y > maxY) maxY = sb.max.y;
            }
        }

        if (maxY < minY) {
            container.userData.boundingBox = null;
        } else if (container.userData.boundingBox) {
            container.userData.boundingBox.min.set(baseX, minY, baseZ);
            container.userData.boundingBox.max.set(baseX + CH_S, maxY, baseZ + CH_S);
        } else {
            container.userData.boundingBox = new THREE.Box3(
                new THREE.Vector3(baseX, minY, baseZ),
                new THREE.Vector3(baseX + CH_S, maxY, baseZ + CH_S)
            );
        }
    }

    /**
     * 16x16x16 セクションの 6面間通り抜け可視マスク(15bit)を算出
     * （完全空気セクションは即 VIS_ALL、石の塊セクションはメッシュ空でも正確に VIS_NONE を返す）
     */
    function computeSectionVisibility(voxelData, sy) {
        const yStart = sy << 4;
        let hasAnyBlock = false;

        outer: for (let x = 0; x < CH_S; x = (x + 1) | 0) {
            const xOff = x << 12;
            for (let z = 0; z < CH_S; z = (z + 1) | 0) {
                const b = xOff | (z << 8) | yStart;
                if (
                    (voxelData[b] | voxelData[b + 1] | voxelData[b + 2] | voxelData[b + 3] |
                        voxelData[b + 4] | voxelData[b + 5] | voxelData[b + 6] | voxelData[b + 7] |
                        voxelData[b + 8] | voxelData[b + 9] | voxelData[b + 10] | voxelData[b + 11] |
                        voxelData[b + 12] | voxelData[b + 13] | voxelData[b + 14] | voxelData[b + 15]) !== 0
                ) {
                    hasAnyBlock = true;
                    break outer;
                }
            }
        }

        if (!hasAnyBlock) return VIS_ALL;
        return computeSectionVisibilityMask(voxelData, sy, isOpaqueBlock);
    }

    /**
     * 16x16x16 サブチャンク (sy = 0..15) 単体のメッシュを生成する
     * ※呼び出し前に populateChunkBoundaryView(cx, cz, voxelData, lightMap) を実行済みであること
     */
    function buildChunkSectionMesh(cx, cz, sy, voxelData, lightMap, useInstancing = false, useFadeIn = false, precomputedBiomeColors = null) {
        const baseX = cx * CH_S;
        const baseZ = cz * CH_S;
        const yStart = sy << 4;
        const yEnd = yStart + SECTION_HEIGHT - 1;

        let secMinY = CH_H;
        let secMaxY = -1;
        for (let x = 0; x < CH_S; x = (x + 1) | 0) {
            const xOff = x << 12;
            for (let z = 0; z < CH_S; z = (z + 1) | 0) {
                const colBase = xOff | (z << 8);
                let yMax = yEnd;
                while (yMax >= yStart && voxelData[colBase | yMax] === 0) yMax--;
                if (yMax < yStart) continue;
                let yMin = yStart;
                while (yMin < yMax && voxelData[colBase | yMin] === 0) yMin++;
                if (yMin < secMinY) secMinY = yMin;
                if (yMax > secMaxY) secMaxY = yMax;
            }
        }
        if (secMaxY < 0) return null;

        const hasPistonAnim = hasActiveBlockAnimations();
        const H_MAX = CH_H - 1;

        function getRawLocal(x, y, z) {
            if (y < 0 || y >= CH_H) return 0;
            if (hasPistonAnim && isCoordHiddenByAnimation(baseX + x, BEDROCK_LEVEL + y, baseZ + z)) return 0;

            if (((x | z) & ~15) === 0) {
                return voxelData[y | (z << 8) | (x << 12)];
            }

            const dx = (x >> 4) + 1;
            const dz = (z >> 4) + 1;
            if (dx < 0 || dx > 2 || dz < 0 || dz > 2) return 0;

            const nData = _boundaryVoxelGrid[dx * 3 + dz];
            if (!nData) return 0;

            return nData[y | ((z & 15) << 8) | ((x & 15) << 12)];
        }

        function get(x, y, z) {
            return getRawBlockId(getRawLocal(x, y, z));
        }

        function getLightLevel(lx, ly, lz, fallbackLight = -1) {
            if (ly < 0) return 0;
            if (ly >= CH_H) return 0xF0;

            if (((lx | lz) & ~15) === 0) {
                return lightMap[ly | (lz << 8) | (lx << 12)];
            }

            const dx = (lx >> 4) + 1;
            const dz = (lz >> 4) + 1;
            if (dx >= 0 && dx <= 2 && dz >= 0 && dz <= 2) {
                const nlMap = _boundaryLightGrid[dx * 3 + dz];
                if (nlMap) {
                    return nlMap[ly | ((lz & 15) << 8) | ((lx & 15) << 12)];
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

        _innerLeafStamp += 2;
        if (_innerLeafStamp >= 0x7FFFFFF0) {
            _secInnerLeafState.fill(0);
            _innerLeafStamp = 2;
        }
        const leafOuterStamp = _innerLeafStamp;
        const leafInnerStamp = _innerLeafStamp + 1;

        function isLeafOrOpaque(t) {
            return t !== 0 && (isOpaqueBlock[t] === 1 || (isLeavesBlock && isLeavesBlock[t] === 1));
        }

        /**
           * (x, y, z) の葉ブロックが6方向すべてを葉または不透明ブロックで囲まれているか判定
           */
        function isInnerLeafAt(x, y, z) {
            if (!isLeavesBlock) return false;
            const inSec = (((x | z) & ~15) === 0) && y >= yStart && y <= yEnd;
            let sIdx = 0;
            if (inSec) {
                sIdx = ((y - yStart) << 8) | (z << 4) | x;
                const st = _secInnerLeafState[sIdx];
                if (st === leafInnerStamp) return true;
                if (st === leafOuterStamp) return false;
            }

            let isInner;
            if (!hasPistonAnim && x > 0 && x < 15 && z > 0 && z < 15 && y > 0 && y < H_MAX) {
                const v = y | (z << 8) | (x << 12);
                isInner = (
                    isLeafOrOpaque(getRawBlockId(voxelData[v + STRIDE_X])) &&
                    isLeafOrOpaque(getRawBlockId(voxelData[v - STRIDE_X])) &&
                    isLeafOrOpaque(getRawBlockId(voxelData[v + 1])) &&
                    isLeafOrOpaque(getRawBlockId(voxelData[v - 1])) &&
                    isLeafOrOpaque(getRawBlockId(voxelData[v + STRIDE_Z])) &&
                    isLeafOrOpaque(getRawBlockId(voxelData[v - STRIDE_Z]))
                );
            } else {
                isInner = (
                    isLeafOrOpaque(get(x + 1, y, z)) &&
                    isLeafOrOpaque(get(x - 1, y, z)) &&
                    isLeafOrOpaque(get(x, y + 1, z)) &&
                    isLeafOrOpaque(get(x, y - 1, z)) &&
                    isLeafOrOpaque(get(x, y, z + 1)) &&
                    isLeafOrOpaque(get(x, y, z - 1))
                );
            }

            if (inSec) {
                _secInnerLeafState[sIdx] = isInner ? leafInnerStamp : leafOuterStamp;
            }
            return isInner;
        }

        function shouldShowFace(myType, myOpaque, myCullSame, nType, nx, ny, nz) {
            if (nType === 0) return true;
            if (isOpaqueBlock[nType] === 1) return false;
            if (isLeavesBlock && isLeavesBlock[nType] === 1 && nx !== undefined) {
                if (isInnerLeafAt(nx, ny, nz)) return false;
            }
            if (myOpaque === 1) return true;
            if (myCullSame === 1) return nType !== myType;
            return true;
        }

        const aoBitsTable = ensureRawAOBits();

        function isAOBlocked(ax, ay, az, mask = AO_BIT_BOTTOM | AO_BIT_TOP) {
            return ((aoBitsTable[getRawLocal(ax, ay, az)] & mask) !== 0) ? 1 : 0;
        }

        /**
         * Java Edition Ambient Occlusion (4頂点 × 2bit = 8bitパック) を算出
         * 内部セルは voxelData 直読み（関数呼び出し・境界判定ゼロ）で高速化
         */
        function computeFaceAOPack(faceIdx, x, y, z) {
            let s0a, s0b, c0, s1a, s1b, c1, s2a, s2b, c2, s3a, s3b, c3;

            if (!hasPistonAnim && x > 0 && x < 15 && z > 0 && z < 15 && y > 0 && y < H_MAX) {
                const baseIdx = y | (z << 8) | (x << 12);

                if (faceIdx === 2) {
                    const c = baseIdx + 1;
                    const xm = (aoBitsTable[voxelData[c - STRIDE_X]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                    const xp = (aoBitsTable[voxelData[c + STRIDE_X]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                    const zm = (aoBitsTable[voxelData[c - STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                    const zp = (aoBitsTable[voxelData[c + STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                    s0a = xm; s0b = zp; c0 = (xm & zp) ? 1 : ((aoBitsTable[voxelData[c - STRIDE_X + STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
                    s1a = xp; s1b = zp; c1 = (xp & zp) ? 1 : ((aoBitsTable[voxelData[c + STRIDE_X + STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
                    s2a = xp; s2b = zm; c2 = (xp & zm) ? 1 : ((aoBitsTable[voxelData[c + STRIDE_X - STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
                    s3a = xm; s3b = zm; c3 = (xm & zm) ? 1 : ((aoBitsTable[voxelData[c - STRIDE_X - STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
                } else if (faceIdx === 3) {
                    const c = baseIdx - 1;
                    const xm = (aoBitsTable[voxelData[c - STRIDE_X]] & AO_BIT_TOP) !== 0 ? 1 : 0;
                    const xp = (aoBitsTable[voxelData[c + STRIDE_X]] & AO_BIT_TOP) !== 0 ? 1 : 0;
                    const zm = (aoBitsTable[voxelData[c - STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0;
                    const zp = (aoBitsTable[voxelData[c + STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0;
                    s0a = xm; s0b = zm; c0 = (xm & zm) ? 1 : ((aoBitsTable[voxelData[c - STRIDE_X - STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                    s1a = xp; s1b = zm; c1 = (xp & zm) ? 1 : ((aoBitsTable[voxelData[c + STRIDE_X - STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                    s2a = xp; s2b = zp; c2 = (xp & zp) ? 1 : ((aoBitsTable[voxelData[c + STRIDE_X + STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                    s3a = xm; s3b = zp; c3 = (xm & zp) ? 1 : ((aoBitsTable[voxelData[c - STRIDE_X + STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                } else if (faceIdx === 0) {
                    const c = baseIdx + STRIDE_X;
                    const ym = (aoBitsTable[voxelData[c - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0;
                    const yp = (aoBitsTable[voxelData[c + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                    const zmBits = aoBitsTable[voxelData[c - STRIDE_Z]];
                    const zpBits = aoBitsTable[voxelData[c + STRIDE_Z]];
                    const zmB = (zmBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                    const zpB = (zpBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                    const zmT = (zmBits & AO_BIT_TOP) !== 0 ? 1 : 0;
                    const zpT = (zpBits & AO_BIT_TOP) !== 0 ? 1 : 0;
                    s0a = ym; s0b = zpB; c0 = (ym & zpB) ? 1 : ((aoBitsTable[voxelData[c - 1 + STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                    s1a = ym; s1b = zmB; c1 = (ym & zmB) ? 1 : ((aoBitsTable[voxelData[c - 1 - STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                    s2a = yp; s2b = zmT; c2 = (yp & zmT) ? 1 : ((aoBitsTable[voxelData[c + 1 - STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
                    s3a = yp; s3b = zpT; c3 = (yp & zpT) ? 1 : ((aoBitsTable[voxelData[c + 1 + STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
                } else if (faceIdx === 1) {
                    const c = baseIdx - STRIDE_X;
                    const ym = (aoBitsTable[voxelData[c - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0;
                    const yp = (aoBitsTable[voxelData[c + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                    const zmBits = aoBitsTable[voxelData[c - STRIDE_Z]];
                    const zpBits = aoBitsTable[voxelData[c + STRIDE_Z]];
                    const zmB = (zmBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                    const zpB = (zpBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                    const zmT = (zmBits & AO_BIT_TOP) !== 0 ? 1 : 0;
                    const zpT = (zpBits & AO_BIT_TOP) !== 0 ? 1 : 0;
                    s0a = ym; s0b = zmB; c0 = (ym & zmB) ? 1 : ((aoBitsTable[voxelData[c - 1 - STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                    s1a = ym; s1b = zpB; c1 = (ym & zpB) ? 1 : ((aoBitsTable[voxelData[c - 1 + STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                    s2a = yp; s2b = zpT; c2 = (yp & zpT) ? 1 : ((aoBitsTable[voxelData[c + 1 + STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
                    s3a = yp; s3b = zmT; c3 = (yp & zmT) ? 1 : ((aoBitsTable[voxelData[c + 1 - STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
                } else if (faceIdx === 4) {
                    const c = baseIdx + STRIDE_Z;
                    const xmBits = aoBitsTable[voxelData[c - STRIDE_X]];
                    const xpBits = aoBitsTable[voxelData[c + STRIDE_X]];
                    const xmB = (xmBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                    const xpB = (xpBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                    const xmT = (xmBits & AO_BIT_TOP) !== 0 ? 1 : 0;
                    const xpT = (xpBits & AO_BIT_TOP) !== 0 ? 1 : 0;
                    const ym = (aoBitsTable[voxelData[c - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0;
                    const yp = (aoBitsTable[voxelData[c + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                    s0a = xmB; s0b = ym; c0 = (xmB & ym) ? 1 : ((aoBitsTable[voxelData[c - STRIDE_X - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                    s1a = xpB; s1b = ym; c1 = (xpB & ym) ? 1 : ((aoBitsTable[voxelData[c + STRIDE_X - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                    s2a = xpT; s2b = yp; c2 = (xpT & yp) ? 1 : ((aoBitsTable[voxelData[c + STRIDE_X + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
                    s3a = xmT; s3b = yp; c3 = (xmT & yp) ? 1 : ((aoBitsTable[voxelData[c - STRIDE_X + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
                } else {
                    const c = baseIdx - STRIDE_Z;
                    const xmBits = aoBitsTable[voxelData[c - STRIDE_X]];
                    const xpBits = aoBitsTable[voxelData[c + STRIDE_X]];
                    const xmB = (xmBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                    const xpB = (xpBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                    const xmT = (xmBits & AO_BIT_TOP) !== 0 ? 1 : 0;
                    const xpT = (xpBits & AO_BIT_TOP) !== 0 ? 1 : 0;
                    const ym = (aoBitsTable[voxelData[c - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0;
                    const yp = (aoBitsTable[voxelData[c + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
                    s0a = xpB; s0b = ym; c0 = (xpB & ym) ? 1 : ((aoBitsTable[voxelData[c + STRIDE_X - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                    s1a = xmB; s1b = ym; c1 = (xmB & ym) ? 1 : ((aoBitsTable[voxelData[c - STRIDE_X - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0);
                    s2a = xmT; s2b = yp; c2 = (xmT & yp) ? 1 : ((aoBitsTable[voxelData[c - STRIDE_X + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
                    s3a = xpT; s3b = yp; c3 = (xpT & yp) ? 1 : ((aoBitsTable[voxelData[c + STRIDE_X + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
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

        releaseBatchMap(_opaqueBatchMap);
        releaseBatchMap(_waterBatchMap);
        releaseBatchMap(_translucentBatchMap);
        if (_greedyIdToMat.length >= 3800) {
            _greedyMatToId.clear();
            _greedyIdToMat.length = 1;
        }
        _liquidStyleMap.clear();
        _liquidStyles.length = 1;
        let liquidTopLayerMask = 0;
        let liquidBotLayerMask = 0;

        const useSmoothLighting = (typeof isSmoothLightingEnabled === "function") ? !!isSmoothLightingEnabled() : true;
        const biomeTintTable = precomputedBiomeColors ||
            ((typeof getChunkBiomeColors === "function") ? getChunkBiomeColors(cx, cz) : null);

        function computeFaceSmoothLights(faceIdx, x, y, z, centerLight) {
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

            const opUm = isOpaqueBlock[get(nx - ux, ny - uy, nz - uz)] === 1;
            const opUp = isOpaqueBlock[get(nx + ux, ny + uy, nz + uz)] === 1;
            const opVm = isOpaqueBlock[get(nx - vx, ny - vy, nz - vz)] === 1;
            const opVp = isOpaqueBlock[get(nx + vx, ny + vy, nz + vz)] === 1;

            const lUm = opUm ? centerLight : getLightLevel(nx - ux, ny - uy, nz - uz, centerLight);
            const lUp = opUp ? centerLight : getLightLevel(nx + ux, ny + uy, nz + uz, centerLight);
            const lVm = opVm ? centerLight : getLightLevel(nx - vx, ny - vy, nz - vz, centerLight);
            const lVp = opVp ? centerLight : getLightLevel(nx + vx, ny + vy, nz + vz, centerLight);

            const lC0 = ((opUm && opVm) || isOpaqueBlock[get(nx - ux - vx, ny - uy - vy, nz - uz - vz)] === 1)
                ? centerLight : getLightLevel(nx - ux - vx, ny - uy - vy, nz - uz - vz, centerLight);
            const lC1 = ((opUp && opVm) || isOpaqueBlock[get(nx + ux - vx, ny + uy - vy, nz + uz - vz)] === 1)
                ? centerLight : getLightLevel(nx + ux - vx, ny + uy - vy, nz + uz - vz, centerLight);
            const lC2 = ((opUp && opVp) || isOpaqueBlock[get(nx + ux + vx, ny + uy + vy, nz + uz + vz)] === 1)
                ? centerLight : getLightLevel(nx + ux + vx, ny + uy + vy, nz + uz + vz, centerLight);
            const lC3 = ((opUm && opVp) || isOpaqueBlock[get(nx - ux + vx, ny - uy + vy, nz - uz + vz)] === 1)
                ? centerLight : getLightLevel(nx - ux + vx, ny - uy + vy, nz - uz + vz, centerLight);

            // 周囲8マスすべて同一ライトなら 4頂点均一のため通常 Greedy Meshing へ流す
            if (
                lUm === centerLight && lUp === centerLight && lVm === centerLight && lVp === centerLight &&
                lC0 === centerLight && lC1 === centerLight && lC2 === centerLight && lC3 === centerLight
            ) {
                return false;
            }

            const cS = LIGHT_LEVEL_FACTORS[(centerLight >> 4) & 15];
            const cB = LIGHT_LEVEL_FACTORS[centerLight & 15];
            const sUm = LIGHT_LEVEL_FACTORS[(lUm >> 4) & 15], bUm = LIGHT_LEVEL_FACTORS[lUm & 15];
            const sUp = LIGHT_LEVEL_FACTORS[(lUp >> 4) & 15], bUp = LIGHT_LEVEL_FACTORS[lUp & 15];
            const sVm = LIGHT_LEVEL_FACTORS[(lVm >> 4) & 15], bVm = LIGHT_LEVEL_FACTORS[lVm & 15];
            const sVp = LIGHT_LEVEL_FACTORS[(lVp >> 4) & 15], bVp = LIGHT_LEVEL_FACTORS[lVp & 15];

            let v;
            v = ((cS + sUm + sVm + LIGHT_LEVEL_FACTORS[(lC0 >> 4) & 15]) * 63.75 + 0.5) | 0; _smoothS[0] = v > 255 ? 255 : v;
            v = ((cB + bUm + bVm + LIGHT_LEVEL_FACTORS[lC0 & 15]) * 63.75 + 0.5) | 0; _smoothB[0] = v > 255 ? 255 : v;
            v = ((cS + sUp + sVm + LIGHT_LEVEL_FACTORS[(lC1 >> 4) & 15]) * 63.75 + 0.5) | 0; _smoothS[1] = v > 255 ? 255 : v;
            v = ((cB + bUp + bVm + LIGHT_LEVEL_FACTORS[lC1 & 15]) * 63.75 + 0.5) | 0; _smoothB[1] = v > 255 ? 255 : v;
            v = ((cS + sUp + sVp + LIGHT_LEVEL_FACTORS[(lC2 >> 4) & 15]) * 63.75 + 0.5) | 0; _smoothS[2] = v > 255 ? 255 : v;
            v = ((cB + bUp + bVp + LIGHT_LEVEL_FACTORS[lC2 & 15]) * 63.75 + 0.5) | 0; _smoothB[2] = v > 255 ? 255 : v;
            v = ((cS + sUm + sVp + LIGHT_LEVEL_FACTORS[(lC3 >> 4) & 15]) * 63.75 + 0.5) | 0; _smoothS[3] = v > 255 ? 255 : v;
            v = ((cB + bUm + bVp + LIGHT_LEVEL_FACTORS[lC3 & 15]) * 63.75 + 0.5) | 0; _smoothB[3] = v > 255 ? 255 : v;
            return true;
        }

        function emitGreedyQuad(faceIdx, key, x0, y0, z0, w, h, smoothS = null, smoothB = null) {
            const mat = _greedyIdToMat[key >>> 20];
            if (!mat) return;
            const biomeIdx = (key >>> 16) & 15;
            const aoPack = (key >>> 8) & 0xFF;

            const atlasBind = mat.transparent ? null : getRuntimeAtlasBinding(mat);
            const batch = getOrAcquireBatch(mat.transparent ? _translucentBatchMap : _opaqueBatchMap, atlasBind ? atlasBind.atlasMat : mat);
            ensureBatchCapacity(batch, 4, 6);
            if (atlasBind) fillBatchAtlas(batch, batch.vCount, 4, atlasBind);

            let s0, b0, s1, b1, s2, b2, s3, b3;
            if (smoothS) {
                s0 = smoothS[0]; b0 = smoothB[0];
                s1 = smoothS[1]; b1 = smoothB[1];
                s2 = smoothS[2]; b2 = smoothB[2];
                s3 = smoothS[3]; b3 = smoothB[3];
            } else {
                const light = key & 0xFF;
                let sByte = (LIGHT_LEVEL_FACTORS[(light >> 4) & 15] * 255.0 + 0.5) | 0;
                let bByte = (LIGHT_LEVEL_FACTORS[light & 15] * 255.0 + 0.5) | 0;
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

            if (biomeIdx === 15 && biomeTintTable) {
                const su = mat.userData && mat.userData.shaderUniforms;
                const tintType = su && su.biomeTintType;
                const verts = (tintType === "water" && biomeTintTable.waterVerts)
                    ? biomeTintTable.waterVerts
                    : ((tintType === "foliage" || (su && su.defaultBiomeTint && su.defaultBiomeTint.getHex() === 0x77AB2F))
                        ? biomeTintTable.foliageVerts
                        : biomeTintTable.grassVerts);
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
                let br = 255, bg = 255, bb = 255;
                if (biomeIdx > 0 && biomeTintTable) {
                    const su = mat.userData && mat.userData.shaderUniforms;
                    const tintType = su && su.biomeTintType;
                    const palette = (tintType === "water" && biomeTintTable.waterPalette)
                        ? biomeTintTable.waterPalette
                        : ((tintType === "foliage" || (su && su.defaultBiomeTint && su.defaultBiomeTint.getHex() === 0x77AB2F))
                            ? biomeTintTable.foliagePalette
                            : biomeTintTable.grassPalette);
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

            // Java Edition 準拠の対角線フリップ（AO＋Smooth Light 双方の異方性・黒い筋を解消）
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
        }

        function runGreedySlice(mask, uSize, vSize, faceIdx, fixedAxisVal, yOffset = 0) {
            for (let v = 0; v < vSize; v = (v + 1) | 0) {
                const rowOff = v * uSize;
                for (let u = 0; u < uSize;) {
                    const key = mask[rowOff + u];
                    if (key === 0) { u++; continue; }

                    // 勾配方向に一様な辺のみ Greedy 結合を許可（バイオーム境界セルと角影の引き伸ばしを完全防止）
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
                        emitGreedyQuad(faceIdx, key, baseX + u, BEDROCK_LEVEL + fixedAxisVal, baseZ + v, w, h);
                    } else if (faceIdx === 0 || faceIdx === 1) {
                        emitGreedyQuad(faceIdx, key, baseX + fixedAxisVal, BEDROCK_LEVEL + yOffset + v, baseZ + u, w, h);
                    } else {
                        emitGreedyQuad(faceIdx, key, baseX + u, BEDROCK_LEVEL + yOffset + v, baseZ + fixedAxisVal, w, h);
                    }

                    u += w;
                }
            }
        }

        let syncCustomCount = 0;
        let hasAnyGreedy = false;
        let hasAnySnow = false;
        let secOpaqueCount = 0;
        const SNOW_LAYER_ID = BLOCK_TYPES.SNOW_LAYER | 0;

        // PASS 1: 3軸 2D Greedy Meshing（このセクション secMinY..secMaxY のみ最大 16 層）
        if (!useInstancing) {
            // 1-A. Y軸スライス（同時に雪・カスタム形状・横原木の存在を1パスで分類収集）
            for (let y = secMinY; y <= secMaxY; y = (y + 1) | 0) {
                let hasPos = false;
                let hasNeg = false;

                for (let z = 0; z < CH_S; z = (z + 1) | 0) {
                    const rowOff = z << 4;
                    const zShift = z << 8;
                    for (let x = 0; x < CH_S; x = (x + 1) | 0) {
                        const vIdx = y | zShift | (x << 12);
                        const raw = (hasPistonAnim && isCoordHiddenByAnimation(baseX + x, BEDROCK_LEVEL + y, baseZ + z)) ? 0 : voxelData[vIdx];
                        if (raw === 0) continue;

                        const type = getRawBlockId(raw);
                        const meta = getRawLocalState(raw);
                        if (isGreedyCubeBlock[type] === 0 || (isLogBlock[type] === 1 && meta !== 0)) {
                            if (SNOW_LAYER_ID > 0 && type === SNOW_LAYER_ID) {
                                hasAnySnow = true;
                            } else if (isCustomGeometryBlock[type] === 1 || (isLogBlock[type] === 1 && meta !== 0)) {
                                _syncCustomIdx[syncCustomCount++] = vIdx;
                            }
                            continue;
                        }

                        hasAnyGreedy = true;
                        if (isOpaqueBlock[type] === 1) secOpaqueCount++;

                        const upType = hasPistonAnim ? get(x, y + 1, z) : ((y < H_MAX) ? getRawBlockId(voxelData[vIdx + 1]) : 0);
                        const dnType = hasPistonAnim ? get(x, y - 1, z) : ((y > 0) ? getRawBlockId(voxelData[vIdx - 1]) : 0);
                        const upBlocked = (upType !== 0 && isOpaqueBlock[upType] === 1);
                        const dnBlocked = (dnType !== 0 && isOpaqueBlock[dnType] === 1);
                        if (upBlocked && dnBlocked) continue;

                        const isLeaf = !!(isLeavesBlock && isLeavesBlock[type] === 1);
                        const isInnerLeaf = isLeaf && isInnerLeafAt(x, y, z);
                        const myOp = isInnerLeaf ? 1 : isOpaqueBlock[type];
                        const myCs = cullSameBlock[type];

                        const showUp = !upBlocked && shouldShowFace(type, myOp, myCs, upType, x, y + 1, z);
                        const showDn = !dnBlocked && shouldShowFace(type, myOp, myCs, dnType, x, y - 1, z);
                        if (!showUp && !showDn) continue;

                        const mats = getBlockMaterialsFast(type, meta);
                        if (!mats) continue;

                        const cellIdx = rowOff | x;
                        const bCellIdx = (z << 4) | x;
                        const cellBiomeShift = biomeTintTable
                            ? ((biomeTintTable.pureFlags && biomeTintTable.pureFlags[bCellIdx] === 0)
                                ? (15 << 16)
                                : (((biomeTintTable.ids[bCellIdx] + 1) & 15) << 16))
                            : 0;

                        if (showUp) {
                            const baseMat = mats[2] || mats[0];
                            const m = isInnerLeaf ? getOpaqueLeafMaterial(baseMat) : baseMat;
                            const mId = getGreedyMatId(m);
                            const bShift = _greedyMatUsesBiome[mId] ? cellBiomeShift : 0;
                            const aoPack = useSmoothLighting ? computeFaceAOPack(2, x, y, z) : 0xFF;
                            const upLight = (y < H_MAX) ? lightMap[vIdx + 1] : 0xF0;
                            const fKey = (mId << 20) | bShift | (aoPack << 8) | upLight;
                            if (useSmoothLighting && computeFaceSmoothLights(2, x, y, z, upLight)) {
                                emitGreedyQuad(2, fKey, baseX + x, BEDROCK_LEVEL + y, baseZ + z, 1, 1, _smoothS, _smoothB);
                            } else {
                                _greedyMaskPos[cellIdx] = fKey;
                                hasPos = true;
                            }
                        }

                        if (showDn) {
                            const baseMat = mats[3] || mats[0];
                            const m = isInnerLeaf ? getOpaqueLeafMaterial(baseMat) : baseMat;
                            const mId = getGreedyMatId(m);
                            const bShift = _greedyMatUsesBiome[mId] ? cellBiomeShift : 0;
                            const aoPack = useSmoothLighting ? computeFaceAOPack(3, x, y, z) : 0xFF;
                            const dnLight = (y > 0) ? lightMap[vIdx - 1] : 0;
                            const fKey = (mId << 20) | bShift | (aoPack << 8) | dnLight;
                            if (useSmoothLighting && computeFaceSmoothLights(3, x, y, z, dnLight)) {
                                emitGreedyQuad(3, fKey, baseX + x, BEDROCK_LEVEL + y, baseZ + z, 1, 1, _smoothS, _smoothB);
                            } else {
                                _greedyMaskNeg[cellIdx] = fKey;
                                hasNeg = true;
                            }
                        }
                    }
                }

                if (hasPos) runGreedySlice(_greedyMaskPos, CH_S, CH_S, 2, y, 0);
                if (hasNeg) runGreedySlice(_greedyMaskNeg, CH_S, CH_S, 3, y, 0);
            }

            if (hasAnyGreedy) {
                const vSizeXZ = secMaxY - secMinY + 1;
                const sliceStep = (secOpaqueCount === 4096) ? 15 : 1;

                // 1-B. X軸スライス（完全不透明塊は x=0, 15 のみ・両隣不透明セルを即スキップ）
                for (let x = 0; x < CH_S; x = (x + sliceStep) | 0) {
                    let hasPos = false;
                    let hasNeg = false;
                    const xShift = x << 12;

                    for (let ly = 0; ly < vSizeXZ; ly = (ly + 1) | 0) {
                        const y = secMinY + ly;
                        const rowOff = ly << 4;
                        for (let z = 0; z < CH_S; z = (z + 1) | 0) {
                            const vIdx = y | (z << 8) | xShift;
                            const raw = (hasPistonAnim && isCoordHiddenByAnimation(baseX + x, BEDROCK_LEVEL + y, baseZ + z)) ? 0 : voxelData[vIdx];
                            if (raw === 0) continue;

                            const type = getRawBlockId(raw);
                            const meta = getRawLocalState(raw);
                            if (isGreedyCubeBlock[type] === 0 || (isLogBlock[type] === 1 && meta !== 0)) continue;

                            const pxType = hasPistonAnim ? get(x + 1, y, z) : ((x < 15) ? getRawBlockId(voxelData[vIdx + STRIDE_X]) : get(x + 1, y, z));
                            const nxType = hasPistonAnim ? get(x - 1, y, z) : ((x > 0) ? getRawBlockId(voxelData[vIdx - STRIDE_X]) : get(x - 1, y, z));
                            const pxBlocked = (pxType !== 0 && isOpaqueBlock[pxType] === 1);
                            const nxBlocked = (nxType !== 0 && isOpaqueBlock[nxType] === 1);
                            if (pxBlocked && nxBlocked) continue;

                            const isLeaf = !!(isLeavesBlock && isLeavesBlock[type] === 1);
                            const isInnerLeaf = isLeaf && isInnerLeafAt(x, y, z);
                            const myOp = isInnerLeaf ? 1 : isOpaqueBlock[type];
                            const myCs = cullSameBlock[type];

                            const showPx = !pxBlocked && shouldShowFace(type, myOp, myCs, pxType, x + 1, y, z);
                            const showNx = !nxBlocked && shouldShowFace(type, myOp, myCs, nxType, x - 1, y, z);
                            if (!showPx && !showNx) continue;

                            const mats = getBlockMaterialsFast(type, meta);
                            if (!mats) continue;

                            const cellIdx = rowOff | z;
                            const bCellIdx = (z << 4) | x;
                            const cellBiomeShift = biomeTintTable
                                ? ((biomeTintTable.pureFlags && biomeTintTable.pureFlags[bCellIdx] === 0)
                                    ? (15 << 16)
                                    : (((biomeTintTable.ids[bCellIdx] + 1) & 15) << 16))
                                : 0;

                            if (showPx) {
                                const baseMat = mats[0];
                                const m = isInnerLeaf ? getOpaqueLeafMaterial(baseMat) : baseMat;
                                const mId = getGreedyMatId(m);
                                const bShift = _greedyMatUsesBiome[mId] ? cellBiomeShift : 0;
                                const aoPack = useSmoothLighting ? computeFaceAOPack(0, x, y, z) : 0xFF;
                                const pxLight = (x < 15) ? lightMap[vIdx + STRIDE_X] : getLightLevel(16, y, z);
                                const fKey = (mId << 20) | bShift | (aoPack << 8) | pxLight;
                                if (useSmoothLighting && computeFaceSmoothLights(0, x, y, z, pxLight)) {
                                    emitGreedyQuad(0, fKey, baseX + x, BEDROCK_LEVEL + y, baseZ + z, 1, 1, _smoothS, _smoothB);
                                } else {
                                    _greedyMaskPos[cellIdx] = fKey;
                                    hasPos = true;
                                }
                            }

                            if (showNx) {
                                const baseMat = mats[1] || mats[0];
                                const m = isInnerLeaf ? getOpaqueLeafMaterial(baseMat) : baseMat;
                                const mId = getGreedyMatId(m);
                                const bShift = _greedyMatUsesBiome[mId] ? cellBiomeShift : 0;
                                const aoPack = useSmoothLighting ? computeFaceAOPack(1, x, y, z) : 0xFF;
                                const nxLight = (x > 0) ? lightMap[vIdx - STRIDE_X] : getLightLevel(-1, y, z);
                                const fKey = (mId << 20) | bShift | (aoPack << 8) | nxLight;
                                if (useSmoothLighting && computeFaceSmoothLights(1, x, y, z, nxLight)) {
                                    emitGreedyQuad(1, fKey, baseX + x, BEDROCK_LEVEL + y, baseZ + z, 1, 1, _smoothS, _smoothB);
                                } else {
                                    _greedyMaskNeg[cellIdx] = fKey;
                                    hasNeg = true;
                                }
                            }
                        }
                    }

                    if (hasPos) runGreedySlice(_greedyMaskPos, CH_S, vSizeXZ, 0, x, secMinY);
                    if (hasNeg) runGreedySlice(_greedyMaskNeg, CH_S, vSizeXZ, 1, x, secMinY);
                }

                // 1-C. Z軸スライス（完全不透明塊は z=0, 15 のみ・両隣不透明セルを即スキップ）
                for (let z = 0; z < CH_S; z = (z + sliceStep) | 0) {
                    let hasPos = false;
                    let hasNeg = false;
                    const zShift = z << 8;

                    for (let ly = 0; ly < vSizeXZ; ly = (ly + 1) | 0) {
                        const y = secMinY + ly;
                        const rowOff = ly << 4;
                        for (let x = 0; x < CH_S; x = (x + 1) | 0) {
                            const vIdx = y | zShift | (x << 12);
                            const raw = (hasPistonAnim && isCoordHiddenByAnimation(baseX + x, BEDROCK_LEVEL + y, baseZ + z)) ? 0 : voxelData[vIdx];
                            if (raw === 0) continue;

                            const type = getRawBlockId(raw);
                            const meta = getRawLocalState(raw);
                            if (isGreedyCubeBlock[type] === 0 || (isLogBlock[type] === 1 && meta !== 0)) continue;

                            const pzType = hasPistonAnim ? get(x, y, z + 1) : ((z < 15) ? getRawBlockId(voxelData[vIdx + STRIDE_Z]) : get(x, y, z + 1));
                            const nzType = hasPistonAnim ? get(x, y, z - 1) : ((z > 0) ? getRawBlockId(voxelData[vIdx - STRIDE_Z]) : get(x, y, z - 1));
                            const pzBlocked = (pzType !== 0 && isOpaqueBlock[pzType] === 1);
                            const nzBlocked = (nzType !== 0 && isOpaqueBlock[nzType] === 1);
                            if (pzBlocked && nzBlocked) continue;

                            const isLeaf = !!(isLeavesBlock && isLeavesBlock[type] === 1);
                            const isInnerLeaf = isLeaf && isInnerLeafAt(x, y, z);
                            const myOp = isInnerLeaf ? 1 : isOpaqueBlock[type];
                            const myCs = cullSameBlock[type];

                            const showPz = !pzBlocked && shouldShowFace(type, myOp, myCs, pzType, x, y, z + 1);
                            const showNz = !nzBlocked && shouldShowFace(type, myOp, myCs, nzType, x, y, z - 1);
                            if (!showPz && !showNz) continue;

                            const mats = getBlockMaterialsFast(type, meta);
                            if (!mats) continue;

                            const cellIdx = rowOff | x;
                            const bCellIdx = (z << 4) | x;
                            const cellBiomeShift = biomeTintTable
                                ? ((biomeTintTable.pureFlags && biomeTintTable.pureFlags[bCellIdx] === 0)
                                    ? (15 << 16)
                                    : (((biomeTintTable.ids[bCellIdx] + 1) & 15) << 16))
                                : 0;

                            if (showPz) {
                                const baseMat = mats[4] || mats[0];
                                const m = isInnerLeaf ? getOpaqueLeafMaterial(baseMat) : baseMat;
                                const mId = getGreedyMatId(m);
                                const bShift = _greedyMatUsesBiome[mId] ? cellBiomeShift : 0;
                                const aoPack = useSmoothLighting ? computeFaceAOPack(4, x, y, z) : 0xFF;
                                const pzLight = (z < 15) ? lightMap[vIdx + STRIDE_Z] : getLightLevel(x, y, 16);
                                const fKey = (mId << 20) | bShift | (aoPack << 8) | pzLight;
                                if (useSmoothLighting && computeFaceSmoothLights(4, x, y, z, pzLight)) {
                                    emitGreedyQuad(4, fKey, baseX + x, BEDROCK_LEVEL + y, baseZ + z, 1, 1, _smoothS, _smoothB);
                                } else {
                                    _greedyMaskPos[cellIdx] = fKey;
                                    hasPos = true;
                                }
                            }

                            if (showNz) {
                                const baseMat = mats[5] || mats[0];
                                const m = isInnerLeaf ? getOpaqueLeafMaterial(baseMat) : baseMat;
                                const mId = getGreedyMatId(m);
                                const bShift = _greedyMatUsesBiome[mId] ? cellBiomeShift : 0;
                                const aoPack = useSmoothLighting ? computeFaceAOPack(5, x, y, z) : 0xFF;
                                const nzLight = (z > 0) ? lightMap[vIdx - STRIDE_Z] : getLightLevel(x, y, -1);
                                const fKey = (mId << 20) | bShift | (aoPack << 8) | nzLight;
                                if (useSmoothLighting && computeFaceSmoothLights(5, x, y, z, nzLight)) {
                                    emitGreedyQuad(5, fKey, baseX + x, BEDROCK_LEVEL + y, baseZ + z, 1, 1, _smoothS, _smoothB);
                                } else {
                                    _greedyMaskNeg[cellIdx] = fKey;
                                    hasNeg = true;
                                }
                            }
                        }
                    }

                    if (hasPos) runGreedySlice(_greedyMaskPos, CH_S, vSizeXZ, 4, z, secMinY);
                    if (hasNeg) runGreedySlice(_greedyMaskNeg, CH_S, vSizeXZ, 5, z, secMinY);
                }
            }

            // PASS 1.5: SNOW_LAYER 専用 2D/1D Greedy Meshing（雪ブロックが存在するセクションのみ実行）
            if (hasAnySnow && SNOW_LAYER_ID > 0) {
                const snowMats = getBlockMaterialsFast(SNOW_LAYER_ID, 0);
                const snowMat = Array.isArray(snowMats) ? snowMats[0] : snowMats;
                if (snowMat) {
                    if (snowMat.map && (snowMat.map.wrapS !== THREE.RepeatWrapping || snowMat.map.wrapT !== THREE.RepeatWrapping)) {
                        snowMat.map.wrapS = THREE.RepeatWrapping;
                        snowMat.map.wrapT = THREE.RepeatWrapping;
                        snowMat.map.needsUpdate = true;
                    }

                    const getSnowLayersRaw = (rawVal) => {
                        if (rawVal === 0 || getRawBlockId(rawVal) !== SNOW_LAYER_ID) return 0;
                        return getBlockStateProp(SNOW_LAYER_ID, getRawLocalState(rawVal), "layers") | 0;
                    };

                    const snowAtlasBind = getRuntimeAtlasBinding(snowMat);
                    const emitSnowQuad = (faceIdx, layers, aoPack, light, x0, y0, z0, w, h) => {
                        const batch = getOrAcquireBatch(_opaqueBatchMap, snowAtlasBind ? snowAtlasBind.atlasMat : snowMat);
                        ensureBatchCapacity(batch, 4, 6);
                        if (snowAtlasBind) fillBatchAtlas(batch, batch.vCount, 4, snowAtlasBind);

                        const hVal = layers * 0.125;
                        const fw255 = FACE_FW[faceIdx] * 255.0;
                        let sByte = (LIGHT_LEVEL_FACTORS[(light >> 4) & 15] * 255.0 + 0.5) | 0;
                        let bByte = (LIGHT_LEVEL_FACTORS[light & 15] * 255.0 + 0.5) | 0;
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
                                    outerS: while (z + h < CH_S) {
                                        const nextRow = (z + h) << 4;
                                        for (let k = 0; k < w; k++) {
                                            if (mask[nextRow | (x + k)] !== key) break outerS;
                                        }
                                        h++;
                                    }
                                }
                                for (let dz = 0; dz < h; dz++) {
                                    const clrRow = (z + dz) << 4;
                                    for (let dx = 0; dx < w; dx++) mask[clrRow | (x + dx)] = 0;
                                }
                                emitSnowQuad(faceIdx, key >>> 16, aoPack, key & 0xFF, baseX + x, BEDROCK_LEVEL + yVal, baseZ + z, w, h);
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
                                emitSnowQuad(faceIdx, layers, 0xFF, light, baseX + fixedVal, BEDROCK_LEVEL + yVal, baseZ + u, w, 1);
                            } else {
                                emitSnowQuad(faceIdx, layers, 0xFF, light, baseX + u, BEDROCK_LEVEL + yVal, baseZ + fixedVal, w, 1);
                            }
                            u += w;
                        }
                    };

                    for (let y = secMinY; y <= secMaxY; y = (y + 1) | 0) {
                        let hasTop = false;
                        let hasBot = false;
                        let hasAnyRowSnow = false;

                        for (let z = 0; z < CH_S; z = (z + 1) | 0) {
                            const rowOff = z << 4;
                            const zShift = z << 8;
                            for (let x = 0; x < CH_S; x = (x + 1) | 0) {
                                const cellIdx = rowOff | x;
                                const vIdx = y | zShift | (x << 12);
                                const raw = (hasPistonAnim && isCoordHiddenByAnimation(baseX + x, BEDROCK_LEVEL + y, baseZ + z)) ? 0 : voxelData[vIdx];
                                const layers = getSnowLayersRaw(raw);
                                if (layers === 0) {
                                    _greedyMaskPos[cellIdx] = 0;
                                    _greedyMaskNeg[cellIdx] = 0;
                                    continue;
                                }
                                hasAnyRowSnow = true;

                                // 上面: layers < 8 は常に表示、layers === 8 は上が不透明ならカリング
                                const upType = hasPistonAnim ? get(x, y + 1, z) : ((y < H_MAX) ? getRawBlockId(voxelData[vIdx + 1]) : 0);
                                if (layers < 8 || isOpaqueBlock[upType] === 0) {
                                    const aoPack = useSmoothLighting ? ((layers === 8) ? computeFaceAOPack(2, x, y, z) : computeFaceAOPack(2, x, y - 1, z)) : 0xFF;
                                    const lv = (layers === 8) ? getLightLevel(x, y + 1, z) : getLightLevel(x, y, z);
                                    _greedyMaskPos[cellIdx] = (layers << 16) | (aoPack << 8) | lv;
                                    hasTop = true;
                                } else {
                                    _greedyMaskPos[cellIdx] = 0;
                                }

                                // 底面: 下が不透明または8層雪なら完全カリング
                                const dnRaw = hasPistonAnim ? getRawLocal(x, y - 1, z) : ((y > 0) ? voxelData[vIdx - 1] : 0);
                                const dnType = getRawBlockId(dnRaw);
                                if (isOpaqueBlock[dnType] === 0 && getSnowLayersRaw(dnRaw) < 8) {
                                    const aoPack = useSmoothLighting ? computeFaceAOPack(3, x, y, z) : 0xFF;
                                    _greedyMaskNeg[cellIdx] = (layers << 16) | (aoPack << 8) | getLightLevel(x, y - 1, z);
                                    hasBot = true;
                                } else {
                                    _greedyMaskNeg[cellIdx] = 0;
                                }
                            }
                        }

                        if (!hasAnyRowSnow) continue;
                        if (hasTop) runSnowSlice2D(_greedyMaskPos, 2, y);
                        if (hasBot) runSnowSlice2D(_greedyMaskNeg, 3, y);

                        // X側面 (+X / -X) 1D Greedy
                        for (let x = 0; x < CH_S; x = (x + 1) | 0) {
                            let hasPX = false, hasNX = false;
                            const xShift = x << 12;
                            for (let z = 0; z < CH_S; z = (z + 1) | 0) {
                                const vIdx = y | (z << 8) | xShift;
                                const raw = (hasPistonAnim && isCoordHiddenByAnimation(baseX + x, BEDROCK_LEVEL + y, baseZ + z)) ? 0 : voxelData[vIdx];
                                const layers = getSnowLayersRaw(raw);
                                if (layers === 0) {
                                    _greedyMaskPos[z] = 0;
                                    _greedyMaskNeg[z] = 0;
                                    continue;
                                }
                                const pxRaw = hasPistonAnim ? getRawLocal(x + 1, y, z) : ((x < 15) ? voxelData[vIdx + STRIDE_X] : getRawLocal(16, y, z));
                                if (isOpaqueBlock[getRawBlockId(pxRaw)] === 0 && getSnowLayersRaw(pxRaw) < layers) {
                                    _greedyMaskPos[z] = (layers << 8) | getLightLevel(x + 1, y, z);
                                    hasPX = true;
                                } else {
                                    _greedyMaskPos[z] = 0;
                                }
                                const nxRaw = hasPistonAnim ? getRawLocal(x - 1, y, z) : ((x > 0) ? voxelData[vIdx - STRIDE_X] : getRawLocal(-1, y, z));
                                if (isOpaqueBlock[getRawBlockId(nxRaw)] === 0 && getSnowLayersRaw(nxRaw) < layers) {
                                    _greedyMaskNeg[z] = (layers << 8) | getLightLevel(x - 1, y, z);
                                    hasNX = true;
                                } else {
                                    _greedyMaskNeg[z] = 0;
                                }
                            }
                            if (hasPX) runSnowSide1D(_greedyMaskPos, 0, y, x);
                            if (hasNX) runSnowSide1D(_greedyMaskNeg, 1, y, x);
                        }

                        // Z側面 (+Z / -Z) 1D Greedy
                        for (let z = 0; z < CH_S; z = (z + 1) | 0) {
                            let hasPZ = false, hasNZ = false;
                            const zShift = z << 8;
                            for (let x = 0; x < CH_S; x = (x + 1) | 0) {
                                const vIdx = y | zShift | (x << 12);
                                const raw = (hasPistonAnim && isCoordHiddenByAnimation(baseX + x, BEDROCK_LEVEL + y, baseZ + z)) ? 0 : voxelData[vIdx];
                                const layers = getSnowLayersRaw(raw);
                                if (layers === 0) {
                                    _greedyMaskPos[x] = 0;
                                    _greedyMaskNeg[x] = 0;
                                    continue;
                                }
                                const pzRaw = hasPistonAnim ? getRawLocal(x, y, z + 1) : ((z < 15) ? voxelData[vIdx + STRIDE_Z] : getRawLocal(x, y, 16));
                                if (isOpaqueBlock[getRawBlockId(pzRaw)] === 0 && getSnowLayersRaw(pzRaw) < layers) {
                                    _greedyMaskPos[x] = (layers << 8) | getLightLevel(x, y, z + 1);
                                    hasPZ = true;
                                } else {
                                    _greedyMaskPos[x] = 0;
                                }
                                const nzRaw = hasPistonAnim ? getRawLocal(x, y, z - 1) : ((z > 0) ? voxelData[vIdx - STRIDE_Z] : getRawLocal(x, y, -1));
                                if (isOpaqueBlock[getRawBlockId(nzRaw)] === 0 && getSnowLayersRaw(nzRaw) < layers) {
                                    _greedyMaskNeg[x] = (layers << 8) | getLightLevel(x, y, z - 1);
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
            }
        }

        // 水面コーナー高さ計算用: ガラス・氷などの透過フルキューブ際でも水面が下がらないよう固体扱い
        const isLiquidCornerSolidById = (nId) => (
            nId !== 0 && (isOpaqueBlock[nId] === 1 || (isGreedyCubeBlock[nId] === 1 && (!isLeavesBlock || isLeavesBlock[nId] === 0)))
        );

        // 面カリング用: 完全不透明ブロックのみ液体の面を隠す（ガラス・氷・スポナー越しには必ず描画）
        const isLiquidFaceOccludedById = (nId) => (
            nId !== 0 && isOpaqueBlock[nId] === 1
        );

        const isLiquidBoundaryLoaded = (nx, nz) => {
            if (((nx | nz) & ~15) === 0) return true;
            const dx = (nx >> 4) + 1;
            const dz = (nz >> 4) + 1;
            if (dx < 0 || dx > 2 || dz < 0 || dz > 2) return false;
            return _boundaryVoxelGrid[dx * 3 + dz] !== null;
        };

        const computeLiquidCornerHeightSync = (cxCorner, yVal, czCorner, myType) => {
            let sum = 0.0;
            let count = 0;
            const maxYIdx = CH_H - 1;
            for (let dx = -1; dx <= 0; dx++) {
                const nx = cxCorner + dx;
                for (let dz = -1; dz <= 0; dz++) {
                    const nz = czCorner + dz;
                    if (!isLiquidBoundaryLoaded(nx, nz)) continue;
                    if (yVal < maxYIdx && get(nx, yVal + 1, nz) === myType) return 1.0;
                    const r = getRawLocal(nx, yVal, nz);
                    const id = getRawBlockId(r);
                    if (id === myType) {
                        const m = getRawLocalState(r);
                        const rk = (((m >> 3) & 1) !== 0) ? 9 : (8 - (m & 7));
                        const h = LIQUID_HEIGHTS[rk] || 0.88;
                        if (rk >= 8) {
                            sum += h * 10.0;
                            count += 10;
                        } else {
                            sum += h;
                            count += 1;
                        }
                    } else if (!isLiquidCornerSolidById(id)) {
                        count += 1;
                    }
                }
            }
            return count > 0 ? (sum / count) : 0.88;
        };

        const emitLiquidQuadSync = (batchMap, targetMat, faceIdx, hVal, biomeIdx, light, x0, y0, z0, h1 = hVal, h2 = hVal, h3 = hVal) => {
            const batch = getOrAcquireBatch(batchMap, targetMat);
            ensureBatchCapacity(batch, 4, 6);

            let sByte = (LIGHT_LEVEL_FACTORS[(light >> 4) & 15] * 255.0 + 0.5) | 0;
            let bByte = (LIGHT_LEVEL_FACTORS[light & 15] * 255.0 + 0.5) | 0;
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
            const uvH2 = (faceIdx === 2 || faceIdx === 3) ? 1.0 : hVal;
            const uvH3 = (faceIdx === 2 || faceIdx === 3) ? 1.0 : h1;

            if (faceIdx === 2) {
                pos[p0] = x0; pos[p0 + 1] = y0 + h3; pos[p0 + 2] = z0 + 1;
                pos[p0 + 3] = x0 + 1; pos[p0 + 4] = y0 + h2; pos[p0 + 5] = z0 + 1;
                pos[p0 + 6] = x0 + 1; pos[p0 + 7] = y0 + h1; pos[p0 + 8] = z0;
                pos[p0 + 9] = x0; pos[p0 + 10] = y0 + hVal; pos[p0 + 11] = z0;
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

            if (biomeIdx === 15 && biomeTintTable && biomeTintTable.waterVerts) {
                const wv = biomeTintTable.waterVerts;
                const lx = x0 - baseX;
                const lz = z0 - baseZ;
                let k0, k1, k2, k3;
                if (faceIdx === 2) {
                    k0 = ((lz + 1) * 17 + lx) * 3;
                    k1 = ((lz + 1) * 17 + (lx + 1)) * 3;
                    k2 = (lz * 17 + (lx + 1)) * 3;
                    k3 = (lz * 17 + lx) * 3;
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
                bCol[p0] = wv[k0]; bCol[p0 + 1] = wv[k0 + 1]; bCol[p0 + 2] = wv[k0 + 2];
                bCol[p0 + 3] = wv[k1]; bCol[p0 + 4] = wv[k1 + 1]; bCol[p0 + 5] = wv[k1 + 2];
                bCol[p0 + 6] = wv[k2]; bCol[p0 + 7] = wv[k2 + 1]; bCol[p0 + 8] = wv[k2 + 2];
                bCol[p0 + 9] = wv[k3]; bCol[p0 + 10] = wv[k3 + 1]; bCol[p0 + 11] = wv[k3 + 2];
            } else {
                let br = 255, bg = 255, bb = 255;
                if (biomeIdx > 0 && biomeTintTable && biomeTintTable.waterPalette) {
                    const pi = (biomeIdx - 1) * 3;
                    if (pi + 2 < biomeTintTable.waterPalette.length) {
                        br = biomeTintTable.waterPalette[pi];
                        bg = biomeTintTable.waterPalette[pi + 1];
                        bb = biomeTintTable.waterPalette[pi + 2];
                    }
                }
                for (let k = 0; k < 12; k += 3) {
                    bCol[p0 + k] = br;
                    bCol[p0 + k + 1] = bg;
                    bCol[p0 + k + 2] = bb;
                }
            }

            uv[u0] = 0; uv[u0 + 1] = 0;
            uv[u0 + 2] = 1; uv[u0 + 3] = 0;
            uv[u0 + 4] = 1; uv[u0 + 5] = uvH2;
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

        // PASS 2: カスタム形状＆横向き原木（PASS 1 で収集した対象セルのみピンポイント処理）
        for (let ci = 0; ci < syncCustomCount; ci++) {
            const vIdx = _syncCustomIdx[ci];
            const raw = voxelData[vIdx];
            if (raw === 0) continue;

            const y = vIdx & 255;
            const z = (vIdx >> 8) & 15;
            const x = vIdx >> 12;
            const wx = baseX + x;
            const wz = baseZ + z;

            const type = getRawBlockId(raw);
            const meta = getRawLocalState(raw);

            if (isCustomGeometryBlock[type] === 1) {
                const cfg = blockConfigFastArray[type];
                if (!cfg) continue;

                const gType = cfg.geometryType;
                const isLiquid = (gType === "water");
                if (isLiquid) {
                    const allMats = getBlockMaterialsFast(type, meta);
                    const targetMat = allMats ? allMats[0] : null;
                    if (!targetMat) continue;

                    const isWaterBlock = (type === BLOCK_TYPES.WATER || cfg.isWater === true);
                    const targetBatchMap = isWaterBlock ? _waterBatchMap : _opaqueBatchMap;
                    const wy = BEDROCK_LEVEL + y;
                    const lySec = y - yStart;
                    const aboveType = (y < CH_H - 1) ? getRawBlockId(voxelData[vIdx + 1]) : 0;
                    const upSame = (aboveType === type);
                    const upOpaque = isLiquidFaceOccludedById(aboveType);
                    const myRank = upSame ? 9 : ((((meta >> 3) & 1) !== 0) ? 9 : (8 - (meta & 7)));

                    const bLiqIdx = (z << 4) | x;
                    const bIdxVal = (biomeTintTable && cfg.biomeTint)
                        ? ((biomeTintTable.pureFlags && biomeTintTable.pureFlags[bLiqIdx] === 0)
                            ? 15
                            : ((biomeTintTable.ids[bLiqIdx] + 1) & 15))
                        : 0;

                    let h00, h10, h11, h01;
                    if (upSame) {
                        h00 = h10 = h11 = h01 = 1.0;
                    } else {
                        h00 = computeLiquidCornerHeightSync(x, y, z, type);
                        h10 = computeLiquidCornerHeightSync(x + 1, y, z, type);
                        h11 = computeLiquidCornerHeightSync(x + 1, y, z + 1, type);
                        h01 = computeLiquidCornerHeightSync(x, y, z + 1, type);

                        const topLight = upOpaque ? lightMap[vIdx] : getLightLevel(x, y + 1, z);
                        const flatRef = LIQUID_HEIGHTS[myRank] || 0.88;
                        const isFlatTop = (
                            Math.abs(h00 - flatRef) < 1e-4 &&
                            Math.abs(h10 - flatRef) < 1e-4 &&
                            Math.abs(h11 - flatRef) < 1e-4 &&
                            Math.abs(h01 - flatRef) < 1e-4
                        );
                        if (isFlatTop) {
                            const sid = getLiquidStyleId(targetMat, flatRef, FACE_FW[2] * 255.0, isWaterBlock);
                            _liquidTopMask[(lySec << 8) | (z << 4) | x] = (sid << 12) | (bIdxVal << 8) | topLight;
                            liquidTopLayerMask |= (1 << lySec);
                        } else {
                            emitLiquidQuadSync(targetBatchMap, targetMat, 2, h00, bIdxVal, topLight, wx, wy, wz, h10, h11, h01);
                        }
                    }

                    const belowType = (y > 0) ? getRawBlockId(voxelData[vIdx - 1]) : 0;
                    if (belowType !== type && !isLiquidFaceOccludedById(belowType)) {
                        const sid = getLiquidStyleId(targetMat, 0.0, FACE_FW[3] * 255.0, isWaterBlock);
                        _liquidBotMask[(lySec << 8) | (z << 4) | x] = (sid << 12) | (bIdxVal << 8) | getLightLevel(x, y - 1, z);
                        liquidBotLayerMask |= (1 << lySec);
                    }

                    const showSide = (nId) => (nId !== type && !isLiquidFaceOccludedById(nId));
                    if (x < 15) {
                        if (showSide(getRawBlockId(voxelData[vIdx + STRIDE_X]))) {
                            emitLiquidQuadSync(targetBatchMap, targetMat, 0, h10, bIdxVal, getLightLevel(x + 1, y, z), wx, wy, wz, h11);
                        }
                    } else if (_boundaryVoxelGrid[7] !== null) {
                        if (showSide(get(16, y, z))) {
                            emitLiquidQuadSync(targetBatchMap, targetMat, 0, h10, bIdxVal, getLightLevel(16, y, z), wx, wy, wz, h11);
                        }
                    }
                    if (x > 0) {
                        if (showSide(getRawBlockId(voxelData[vIdx - STRIDE_X]))) {
                            emitLiquidQuadSync(targetBatchMap, targetMat, 1, h01, bIdxVal, getLightLevel(x - 1, y, z), wx, wy, wz, h00);
                        }
                    } else if (_boundaryVoxelGrid[1] !== null) {
                        if (showSide(get(-1, y, z))) {
                            emitLiquidQuadSync(targetBatchMap, targetMat, 1, h01, bIdxVal, getLightLevel(-1, y, z), wx, wy, wz, h00);
                        }
                    }
                    if (z < 15) {
                        if (showSide(getRawBlockId(voxelData[vIdx + STRIDE_Z]))) {
                            emitLiquidQuadSync(targetBatchMap, targetMat, 4, h11, bIdxVal, getLightLevel(x, y, z + 1), wx, wy, wz, h01);
                        }
                    } else if (_boundaryVoxelGrid[5] !== null) {
                        if (showSide(get(x, y, 16))) {
                            emitLiquidQuadSync(targetBatchMap, targetMat, 4, h11, bIdxVal, getLightLevel(x, y, 16), wx, wy, wz, h01);
                        }
                    }
                    if (z > 0) {
                        if (showSide(getRawBlockId(voxelData[vIdx - STRIDE_Z]))) {
                            emitLiquidQuadSync(targetBatchMap, targetMat, 5, h00, bIdxVal, getLightLevel(x, y, z - 1), wx, wy, wz, h10);
                        }
                    } else if (_boundaryVoxelGrid[3] !== null) {
                        if (showSide(get(x, y, -1))) {
                            emitLiquidQuadSync(targetBatchMap, targetMat, 5, h00, bIdxVal, getLightLevel(x, y, -1), wx, wy, wz, h10);
                        }
                    }
                    continue;
                }
                const cullAdj = cfg.cullAdjacentFaces !== false;
                const aboveType = (y < 255) ? getRawBlockId(voxelData[vIdx + 1]) : 0;
                let visMask = 63;

                if (cullAdj) {
                    const myOp = isOpaqueBlock[type];
                    const myCs = cullSameBlock[type];
                    visMask = 0;

                    if (shouldShowFace(type, myOp, myCs, (x < 15) ? getRawBlockId(voxelData[vIdx + STRIDE_X]) : get(16, y, z))) visMask |= 1;
                    if (shouldShowFace(type, myOp, myCs, (x > 0) ? getRawBlockId(voxelData[vIdx - STRIDE_X]) : get(-1, y, z))) visMask |= 2;
                    if (shouldShowFace(type, myOp, myCs, aboveType)) visMask |= 4;
                    if (shouldShowFace(type, myOp, myCs, (y > 0) ? getRawBlockId(voxelData[vIdx - 1]) : 0)) visMask |= 8;
                    if (shouldShowFace(type, myOp, myCs, (z < 15) ? getRawBlockId(voxelData[vIdx + STRIDE_Z]) : get(x, y, 16))) visMask |= 16;
                    if (shouldShowFace(type, myOp, myCs, (z > 0) ? getRawBlockId(voxelData[vIdx - STRIDE_Z]) : get(x, y, -1))) visMask |= 32;

                    if (visMask === 0) continue;
                }

                const shapeMeta = resolveDynamicShapeMeta(type, cfg, meta, x, y, z, aboveType, get, getRawLocal);
                const transformMeta = getTransformMeta(type, meta);
                const bakedGroups = getBakedCustomTemplate(type, cfg, shapeMeta, transformMeta);
                if (!bakedGroups || bakedGroups.length === 0) continue;

                const allMats = getBlockMaterialsFast(type, meta);
                if (!allMats) continue;

                const wy = BEDROCK_LEVEL + y;

                let br = 255, bg = 255, bb = 255;
                if (biomeTintTable && cfg.biomeTint) {
                    const ci = ((z << 4) | x) * 3;
                    const arr = (cfg.biomeTint === "water" && biomeTintTable.waterCell)
                        ? biomeTintTable.waterCell
                        : ((cfg.biomeTint === "foliage") ? biomeTintTable.foliageCell : biomeTintTable.grassCell);
                    br = arr[ci];
                    bg = arr[ci + 1];
                    bb = arr[ci + 2];
                }

                for (let g = 0, gLen = bakedGroups.length; g < gLen; g++) {
                    const grp = bakedGroups[g];
                    if (cullAdj && !cfg.isLadder && ((visMask >> grp.dir) & 1) === 0) continue;

                    const targetMat = allMats[grp.matIdx] || allMats[0];
                    if (!targetMat) continue;

                    const customAtlasBind = getRuntimeAtlasBinding(targetMat);
                    const batch = getOrAcquireBatch(_opaqueBatchMap, customAtlasBind ? customAtlasBind.atlasMat : targetMat);
                    const vc = grp.vertCount;
                    const ic = grp.idxCount;
                    ensureBatchCapacity(batch, vc, ic);
                    if (customAtlasBind) fillBatchAtlas(batch, batch.vCount, vc, customAtlasBind);

                    let light;
                    if (grp.useSelfLight) {
                        light = getLightLevel(x, y, z);
                    } else {
                        const lnx = x + grp.wdx;
                        const lny = y + grp.wdy;
                        const lnz = z + grp.wdz;
                        if (isOpaqueBlock[get(lnx, lny, lnz)] === 1) {
                            light = grp.cellReceivesLight
                                ? getLightLevel(x, y, z)
                                : sampleOpenNeighborLight(x, y, z, get, getLightLevel);
                        } else {
                            light = getLightLevel(lnx, lny, lnz);
                        }
                    }
                    let sByte = (LIGHT_LEVEL_FACTORS[(light >> 4) & 15] * 255.0 + 0.5) | 0;
                    let bByte = (LIGHT_LEVEL_FACTORS[light & 15] * 255.0 + 0.5) | 0;
                    let fwByte = (grp.fw255 + 0.5) | 0;
                    if (sByte > 255) sByte = 255;
                    if (bByte > 255) bByte = 255;
                    if (fwByte > 255) fwByte = 255;

                    const applyCustomAO = (
                        useSmoothLighting &&
                        !isLiquid &&
                        cfg.collision !== false &&
                        gType !== "cross" &&
                        gType !== "fire" &&
                        gType !== "vine" &&
                        !cfg.isLadder
                    );
                    const isStairsBlock = (cfg.isStairs === true);

                    const vBase = batch.vCount;
                    const bPos = batch.pos;
                    const bCol = batch.col;
                    const bBCol = batch.bCol;
                    const bUv = batch.uv;
                    const bIdx = batch.idx;
                    const gPos = grp.pos;

                    let ao0 = 3, ao1 = 3, ao2 = 3, ao3 = 3;
                    let p = vBase * 3;
                    for (let vi = 0, o = 0; vi < vc; vi++, o += 3) {
                        const gx = gPos[o];
                        const gy = gPos[o + 1];
                        const gz = gPos[o + 2];
                        let shByte = fwByte;
                        if (applyCustomAO) {
                            const vAo = computeCustomVertexAO(x, y, z, gx, gy, gz, grp.wdx, grp.wdy, grp.wdz, isStairsBlock, getRawLocal, aoBitsTable);
                            if (vi === 0) ao0 = vAo;
                            else if (vi === 1) ao1 = vAo;
                            else if (vi === 2) ao2 = vAo;
                            else if (vi === 3) ao3 = vAo;
                            shByte = (grp.fw255 * AO_CURVE[vAo] + 0.5) | 0;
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
                        p += 3;
                    }

                    bUv.set(grp.uv, vBase * 2);

                    const gIdx = grp.idx;
                    let ip = batch.iCount;
                    if (
                        applyCustomAO &&
                        vc === 4 && ic === 6 &&
                        ao0 + ao2 < ao1 + ao3 &&
                        gIdx[0] === 0 && gIdx[1] === 1 && gIdx[2] === 2 &&
                        gIdx[3] === 0 && gIdx[4] === 2 && gIdx[5] === 3
                    ) {
                        bIdx[ip++] = vBase + 1;
                        bIdx[ip++] = vBase + 2;
                        bIdx[ip++] = vBase + 3;
                        bIdx[ip++] = vBase + 1;
                        bIdx[ip++] = vBase + 3;
                        bIdx[ip++] = vBase;
                    } else {
                        for (let k = 0; k < ic; k++) {
                            bIdx[ip++] = vBase + gIdx[k];
                        }
                    }

                    batch.vCount = vBase + vc;
                    batch.iCount = ip;
                }
                continue;
            }

            if (isLogBlock[type] === 1 && meta !== 0 && !useInstancing) {
                const myOp = isOpaqueBlock[type];
                const myCs = cullSameBlock[type];
                let visMask = 0;
                if (shouldShowFace(type, myOp, myCs, (x < 15) ? getRawBlockId(voxelData[vIdx + STRIDE_X]) : get(x + 1, y, z), x + 1, y, z)) visMask |= 1;
                if (shouldShowFace(type, myOp, myCs, (x > 0) ? getRawBlockId(voxelData[vIdx - STRIDE_X]) : get(x - 1, y, z), x - 1, y, z)) visMask |= 2;
                if (shouldShowFace(type, myOp, myCs, (y < 255) ? getRawBlockId(voxelData[vIdx + 1]) : 0, x, y + 1, z)) visMask |= 4;
                if (shouldShowFace(type, myOp, myCs, (y > 0) ? getRawBlockId(voxelData[vIdx - 1]) : 0, x, y - 1, z)) visMask |= 8;
                if (shouldShowFace(type, myOp, myCs, (z < 15) ? getRawBlockId(voxelData[vIdx + STRIDE_Z]) : get(x, y, z + 1), x, y, z + 1)) visMask |= 16;
                if (shouldShowFace(type, myOp, myCs, (z > 0) ? getRawBlockId(voxelData[vIdx - STRIDE_Z]) : get(x, y, z - 1), x, y, z - 1)) visMask |= 32;
                if (visMask === 0) continue;

                const logMat = getLogRotationMatrixReadOnly(meta);
                _r1.extractRotation(logMat);
                const baseMats = getBlockMaterialsFast(type);
                if (!baseMats) continue;
                const wy = BEDROCK_LEVEL + y;

                for (let faceIdx = 0; faceIdx < 6; faceIdx++) {
                    const offset = faceIdx * 12;
                    _n1.set(CUBE_NORMALS[offset], CUBE_NORMALS[offset + 1], CUBE_NORMALS[offset + 2]).applyMatrix4(_r1);
                    const wNX = Math.round(_n1.x), wNY = Math.round(_n1.y), wNZ = Math.round(_n1.z);
                    const wBit = (wNX > 0) ? 0 : (wNX < 0) ? 1 : (wNY > 0) ? 2 : (wNY < 0) ? 3 : (wNZ > 0) ? 4 : 5;
                    if (((visMask >> wBit) & 1) === 0) continue;

                    const targetMat = baseMats[faceIdx] || baseMats[0];
                    if (!targetMat) continue;

                    const logAtlasBind = getRuntimeAtlasBinding(targetMat);
                    const batch = getOrAcquireBatch(_opaqueBatchMap, logAtlasBind ? logAtlasBind.atlasMat : targetMat);
                    ensureBatchCapacity(batch, 4, 6);
                    if (logAtlasBind) fillBatchAtlas(batch, batch.vCount, 4, logAtlasBind);

                    const fw255 = ((wNY > 0) ? 1.0 : (wNY < 0) ? 0.5 : (Math.abs(wNX) > 0) ? 0.8 : 0.65) * 255.0;
                    const light = getLightLevel(x + wNX, y + wNY, z + wNZ);
                    let sByte = (LIGHT_LEVEL_FACTORS[(light >> 4) & 15] * 255.0 + 0.5) | 0;
                    let bByte = (LIGHT_LEVEL_FACTORS[light & 15] * 255.0 + 0.5) | 0;
                    if (sByte > 255) sByte = 255;
                    if (bByte > 255) bByte = 255;

                    const vBase = batch.vCount;
                    let p = vBase * 3;
                    const bPos = batch.pos;
                    const bCol = batch.col;
                    const bBCol = batch.bCol;

                    let ao0 = 3, ao1 = 3, ao2 = 3, ao3 = 3;
                    for (let vi = 0, j = 0; vi < 4; vi++, j += 3) {
                        const oj = offset + j;
                        _v1.set(CUBE_VERTICES[oj], CUBE_VERTICES[oj + 1], CUBE_VERTICES[oj + 2]).applyMatrix4(logMat);
                        const vAo = useSmoothLighting ? computeCustomVertexAO(x, y, z, _v1.x, _v1.y, _v1.z, wNX, wNY, wNZ, false, getRawLocal, aoBitsTable) : 3;
                        if (vi === 0) ao0 = vAo;
                        else if (vi === 1) ao1 = vAo;
                        else if (vi === 2) ao2 = vAo;
                        else ao3 = vAo;
                        let shByte = (fw255 * AO_CURVE[vAo] + 0.5) | 0;
                        if (shByte > 255) shByte = 255;

                        bPos[p] = _v1.x + wx;
                        bPos[p + 1] = _v1.y + wy;
                        bPos[p + 2] = _v1.z + wz;
                        bCol[p] = sByte;
                        bCol[p + 1] = bByte;
                        bCol[p + 2] = shByte;
                        bBCol[p] = 255;
                        bBCol[p + 1] = 255;
                        bBCol[p + 2] = 255;
                        p += 3;
                    }

                    batch.uv.set(CUBE_UVS, vBase * 2);
                    const i0 = batch.iCount;
                    if (ao0 + ao2 < ao1 + ao3) {
                        batch.idx[i0] = vBase + 1;
                        batch.idx[i0 + 1] = vBase + 2;
                        batch.idx[i0 + 2] = vBase + 3;
                        batch.idx[i0 + 3] = vBase + 1;
                        batch.idx[i0 + 4] = vBase + 3;
                        batch.idx[i0 + 5] = vBase;
                    } else {
                        batch.idx[i0] = vBase;
                        batch.idx[i0 + 1] = vBase + 1;
                        batch.idx[i0 + 2] = vBase + 2;
                        batch.idx[i0 + 3] = vBase;
                        batch.idx[i0 + 4] = vBase + 2;
                        batch.idx[i0 + 5] = vBase + 3;
                    }

                    batch.vCount = vBase + 4;
                    batch.iCount = i0 + 6;
                }
            }
        }

        // PASS 2.5: 液体（水・溶岩）の水平面 2D Greedy Meshing 出力
        flushLiquidGreedyMasks(liquidTopLayerMask, liquidBotLayerMask, baseX, baseZ, yStart, biomeTintTable);

        // PASS 3: セクション統合メッシュ構築
        const opaqueMesh = buildCombinedMeshFromBatches(_opaqueBatchMap, 0, useFadeIn, baseX, baseZ, secMaxY, secMinY);
        const waterMesh = buildCombinedMeshFromBatches(_waterBatchMap, 10, useFadeIn, baseX, baseZ, secMaxY, secMinY);
        const translucentMesh = buildCombinedMeshFromBatches(_translucentBatchMap, 11, useFadeIn, baseX, baseZ, secMaxY, secMinY);

        releaseBatchMap(_opaqueBatchMap);
        releaseBatchMap(_waterBatchMap);
        releaseBatchMap(_translucentBatchMap);

        if (!opaqueMesh && !waterMesh && !translucentMesh) return null;

        const secGroup = new THREE.Object3D();
        secGroup.userData.sy = sy;
        if (opaqueMesh) secGroup.add(opaqueMesh);
        if (waterMesh) secGroup.add(waterMesh);
        if (translucentMesh) secGroup.add(translucentMesh);

        const boxMinY = BEDROCK_LEVEL + secMinY;
        const boxMaxY = BEDROCK_LEVEL + ((secMaxY + 1) < CH_H ? (secMaxY + 1) : CH_H);
        secGroup.userData.boundingBox = new THREE.Box3(
            new THREE.Vector3(baseX, boxMinY, baseZ),
            new THREE.Vector3(baseX + CH_S, boxMaxY, baseZ + CH_S)
        );
        secGroup.matrixAutoUpdate = false;
        secGroup.updateMatrix();
        secGroup.updateMatrixWorld(true);
        return secGroup;
    }

    function generateChunkMeshMultiTexture(cx, cz, useInstancing = false, useFadeIn = false) {
        const container = new THREE.Object3D();
        container.userData.cx = cx;
        container.userData.cz = cz;
        const sections = new Array(SECTIONS_PER_CHUNK).fill(null);
        const sectionVis = new Uint16Array(SECTIONS_PER_CHUNK);
        container.userData.sections = sections;
        container.userData.sectionVis = sectionVis;

        const chunkKey = encodeChunkKey(cx, cz);
        let voxelData = getChunkVoxelData(chunkKey);
        let isNewChunk = false;

        if (!voxelData || !isChunkDecorated(chunkKey)) {
            voxelData = captureBaseChunkData(cx, cz);
            isNewChunk = true;
        }

        let lightMap = getLightMap(chunkKey);
        if (!lightMap || isNewChunk) {
            lightMap = generateChunkLightMap(chunkKey, voxelData);
        }

        container.userData.missingNeighborMask = populateChunkBoundaryView(cx, cz, voxelData, lightMap);
        const chunkBiomeColors = (typeof getChunkBiomeColors === "function") ? getChunkBiomeColors(cx, cz) : null;

        for (let sy = 0; sy < SECTIONS_PER_CHUNK; sy++) {
            sectionVis[sy] = computeSectionVisibility(voxelData, sy);
            const secGroup = buildChunkSectionMesh(cx, cz, sy, voxelData, lightMap, useInstancing, useFadeIn, chunkBiomeColors);
            if (secGroup) {
                container.add(secGroup);
                sections[sy] = secGroup;
                if (typeof onSectionBuilt === "function") onSectionBuilt();
            }
        }

        recomputeChunkBoundingBox(container);
        container.matrixAutoUpdate = false;
        container.updateMatrix();
        container.updateMatrixWorld(true);
        return container;
    }

    // ======================================================
    // 【Web Worker メッシュ生成ブリッジ】(既存同期パスと100%並列共存)
    // ======================================================
    let _workerMatRegistry = [null]; // 1-based: matId -> THREE.Material

    /**
     * mesh_worker.js 初期化用の不変ルックアップテーブル一式をメインスレッドで構築する
     */
    function buildWorkerInitData(maxBlockIds, grassPalette, foliagePalette, waterPalette = null) {
        const matToId = new Map();
        const matList = [null];
        const matBiomeModes = [0]; // 0:なし, 1:grass, 2:foliage, 3:water
        const matIsTranslucentList = [0];
        const matIsCutoutList = [0];
        const matGroupMatIdList = [0];
        const matAtlasInfoList = [0, 0, 0, 0];

        // matIsTranslucentList の値: 0=不透明(renderOrder 0), 1=半透明キューブ(氷等・renderOrder 11), 2=水(renderOrder 10)
        const registerMat = (mat, bucketOverride = -1) => {
            if (!mat) return 0;
            let id = matToId.get(mat);
            if (id !== undefined) {
                if (bucketOverride >= 0) {
                    matIsTranslucentList[id] = bucketOverride;
                    if ((bucketOverride === 1 || bucketOverride === 2) && mat.transparent && !mat.depthWrite) {
                        mat.depthWrite = true;
                        mat.needsUpdate = true;
                    }
                }
                return id;
            }
            id = matList.length;
            matList.push(mat);
            matToId.set(mat, id);

            const su = mat.userData && mat.userData.shaderUniforms;
            let bMode = 0;
            if (su && su.biomeTintMode > 0) {
                if (su.biomeTintType === "water") bMode = 3;
                else if (su.biomeTintType === "foliage" || (su.defaultBiomeTint && su.defaultBiomeTint.getHex() === 0x77AB2F)) bMode = 2;
                else bMode = 1;
            }
            const bucket = bucketOverride >= 0 ? bucketOverride : (mat.transparent === true ? 1 : 0);
            if ((bucket === 1 || bucket === 2) && mat.transparent && !mat.depthWrite) {
                mat.depthWrite = true;
                mat.needsUpdate = true;
            }

            const atlasBind = (bucket === 0) ? getRuntimeAtlasBinding(mat) : null;
            matBiomeModes.push(bMode);
            matIsTranslucentList.push(bucket);
            matIsCutoutList.push(mat.alphaTest > 0 ? 1 : 0);
            matGroupMatIdList.push(id);
            if (atlasBind) {
                matAtlasInfoList.push(atlasBind.col, atlasBind.row, atlasBind.mode, atlasBind.aux);
                matGroupMatIdList[id] = registerMat(atlasBind.atlasMat, 0);
            } else {
                matAtlasInfoList.push(0, 0, 0, 0);
            }
            return id;
        };

        const rawToBlockId = new Uint16Array(65536);
        const rawFlags = new Uint8Array(65536);
        const rawToCubeStyle = new Uint16Array(65536);
        const rawToSnowLayers = new Uint8Array(65536);
        const rawToCrossMat = new Uint16Array(65536);
        const rawToBakedModel = new Uint16Array(65536);

        const bakedModelKeyToId = new Map();
        const bakedModelMetaList = [0, 0, 0, 0]; // 1-based: [groupStart, groupCount, modelFlags, biomeTint]
        const bakedGroupMetaList = [];           // 8 ints/group: [vStart, vCount, iStart, iCount, matId, dir, normalPack, flagsAndFw]
        const bakedPosList = [];
        const bakedUvList = [];
        const bakedIdxList = [];
        let bakedModelCount = 0;

        const rawConnectMask = new Uint8Array(65536);
        const connectStyleKeyToId = new Map();
        const connectBakedModelsList = [];
        let connectStyleCount = 0;

        const isThinLowPlantId = (id, cfg) => (
            (BLOCK_TYPES.TALLGRASS && id === BLOCK_TYPES.TALLGRASS) ||
            (BLOCK_TYPES.FERN && id === BLOCK_TYPES.FERN) ||
            (BLOCK_TYPES.DOUBLE_TALLGRASS && id === BLOCK_TYPES.DOUBLE_TALLGRASS) ||
            (BLOCK_TYPES.LARGE_FERN && id === BLOCK_TYPES.LARGE_FERN) ||
            (BLOCK_TYPES.DEADBUSH && id === BLOCK_TYPES.DEADBUSH) ||
            (BLOCK_TYPES.VINE && id === BLOCK_TYPES.VINE) ||
            (cfg && cfg.geometryType === "vine")
        );

        const bakeCustomModelVariant = (id, cfg, meta, shapeMeta, transformMeta) => {
            const bakedGroups = getBakedCustomTemplate(id, cfg, shapeMeta, transformMeta);
            const allMats = getBlockMaterialsFast(id, meta);
            if (!bakedGroups || bakedGroups.length === 0 || !allMats) return 0;

            const grpMatIds = new Array(bakedGroups.length);
            let matKey = "";
            let validGroups = 0;
            for (let g = 0; g < bakedGroups.length; g++) {
                const grp = bakedGroups[g];
                const targetMat = Array.isArray(allMats) ? (allMats[grp.matIdx] || allMats[0]) : allMats;
                const mId = registerMat(targetMat);
                grpMatIds[g] = mId;
                if (mId > 0) validGroups++;
                matKey += (g === 0 ? "" : ",") + mId;
            }
            if (validGroups === 0) return 0;

            const bKey = `${id}|${shapeMeta}|${transformMeta}|${matKey}`;
            let bModelId = bakedModelKeyToId.get(bKey);
            if (bModelId === undefined) {
                bModelId = ++bakedModelCount;
                const groupStart = bakedGroupMetaList.length >>> 3;
                let groupAdded = 0;

                for (let g = 0; g < bakedGroups.length; g++) {
                    const mId = grpMatIds[g];
                    if (mId <= 0) continue;
                    const grp = bakedGroups[g];
                    const vStart = (bakedPosList.length / 3) | 0;
                    const iStart = bakedIdxList.length;

                    const gPos = grp.pos;
                    for (let k = 0; k < gPos.length; k++) bakedPosList.push(gPos[k]);
                    const gUv = grp.uv;
                    for (let k = 0; k < gUv.length; k++) bakedUvList.push(gUv[k]);
                    const gIdx = grp.idx;
                    for (let k = 0; k < gIdx.length; k++) bakedIdxList.push(gIdx[k]);

                    const normalPack = ((grp.wdx + 1) & 3) | (((grp.wdy + 1) & 3) << 2) | (((grp.wdz + 1) & 3) << 4);
                    let fwByte = (grp.fw255 + 0.5) | 0;
                    if (fwByte < 0) fwByte = 0;
                    else if (fwByte > 255) fwByte = 255;
                    const flagsAndFw = fwByte | (grp.useSelfLight ? 256 : 0) | (grp.cellReceivesLight ? 512 : 0);

                    bakedGroupMetaList.push(
                        vStart, grp.vertCount, iStart, grp.idxCount,
                        mId, grp.dir, normalPack, flagsAndFw
                    );
                    groupAdded++;
                }

                let mFlags = 0;
                if (cfg.cullAdjacentFaces !== false && !cfg.isLadder) mFlags |= 1;
                if (
                    cfg.collision !== false &&
                    cfg.geometryType !== "cross" &&
                    cfg.geometryType !== "fire" &&
                    cfg.geometryType !== "vine" &&
                    !cfg.isLadder
                ) mFlags |= 2;
                if (cfg.isStairs === true) mFlags |= 4;
                if (cfg.geometryType === "cross" || cfg.geometryType === "vine") {
                    mFlags |= 8;
                    if (isThinLowPlantId(id, cfg)) mFlags |= 16;
                }

                let mBiomeTint = 0;
                if (cfg.biomeTint) {
                    if (cfg.biomeTint === "water") mBiomeTint = 3;
                    else if (cfg.biomeTint === "foliage") mBiomeTint = 2;
                    else mBiomeTint = 1;
                }

                bakedModelMetaList.push(groupStart, groupAdded, mFlags, mBiomeTint);
                bakedModelKeyToId.set(bKey, bModelId);
            }
            return bModelId;
        };

        let crossTemplatePos = null;
        let crossTemplateUv = null;
        let crossTemplateIdx = null;

        const SNOW_LAYER_ID = BLOCK_TYPES.SNOW_LAYER | 0;
        let snowMatId = 0;
        if (SNOW_LAYER_ID > 0) {
            const sMats = getBlockMaterialsFast(SNOW_LAYER_ID, 0);
            const sMat = Array.isArray(sMats) ? sMats[0] : sMats;
            if (sMat) {
                if (sMat.map && (sMat.map.wrapS !== THREE.RepeatWrapping || sMat.map.wrapT !== THREE.RepeatWrapping)) {
                    sMat.map.wrapS = THREE.RepeatWrapping;
                    sMat.map.wrapT = THREE.RepeatWrapping;
                    sMat.map.needsUpdate = true;
                }
                snowMatId = registerMat(sMat, 0);
            }
        }

        const styleKeyToId = new Map();
        const styleFaceMatsList = [0, 0, 0, 0, 0, 0];
        const styleLeafCoreMatsList = [0, 0, 0, 0, 0, 0];
        let styleCount = 0;

        for (let raw = 1; raw < 65536; raw++) {
            const id = getRawBlockId(raw) | 0;
            if (id <= 0 || id >= maxBlockIds) continue;
            const cfg = blockConfigFastArray[id];
            if (!cfg) continue;

            const meta = getRawLocalState(raw) | 0;
            rawToBlockId[raw] = id;

            // 既存の cross ジオメトリ頂点・UV・インデックスを 1 回だけ抽出（メインスレッド描画と完全一致）
            const canWorkerCross = (
                !cfg.customGeometry &&
                cfg.geometryType === "cross" &&
                (!cfg.shapeMode || cfg.shapeMode === "static")
            );
            let crossMatId = 0;
            if (canWorkerCross) {
                if (!crossTemplatePos) {
                    const cGeo = getBlockGeometry("cross", cfg, 0);
                    if (cGeo) {
                        const pAttr = cGeo.getAttribute("position");
                        const uAttr = cGeo.getAttribute("uv");
                        const iAttr = cGeo.index;
                        if (pAttr && pAttr.count > 0) {
                            getCustomGeometryMatrix(0, _m1, _r1, _mTemp);
                            _mTemp.makeTranslation(0.5, 0.5, 0.5);
                            _m1.premultiply(_mTemp);

                            const vc = pAttr.count;
                            crossTemplatePos = new Float32Array(vc * 3);
                            crossTemplateUv = new Float32Array(vc * 2);
                            for (let vi = 0; vi < vc; vi++) {
                                const o3 = vi * 3;
                                const o2 = vi * 2;
                                _v1.set(pAttr.array[o3], pAttr.array[o3 + 1], pAttr.array[o3 + 2]).applyMatrix4(_m1);
                                crossTemplatePos[o3] = _v1.x;
                                crossTemplatePos[o3 + 1] = _v1.y;
                                crossTemplatePos[o3 + 2] = _v1.z;
                                crossTemplateUv[o2] = uAttr ? uAttr.array[o2] : 0;
                                crossTemplateUv[o2 + 1] = uAttr ? uAttr.array[o2 + 1] : 0;
                            }
                            const ic = iAttr ? iAttr.count : vc;
                            crossTemplateIdx = new Uint16Array(ic);
                            for (let k = 0; k < ic; k++) {
                                crossTemplateIdx[k] = iAttr ? iAttr.array[k] : k;
                            }
                        }
                    }
                }
                if (crossTemplatePos) {
                    const cMats = getBlockMaterialsFast(id, cfg.hasStateMaterials ? meta : 0);
                    const cMat = Array.isArray(cMats) ? cMats[0] : cMats;
                    crossMatId = registerMat(cMat, 0);
                }
            }

            // 水・溶岩（geometryType === "water"）も Worker 内 2D Greedy Meshing 対象へ登録
            const canWorkerLiquid = (!cfg.customGeometry && cfg.geometryType === "water");
            let liquidMatId = 0;
            if (canWorkerLiquid) {
                const lMats = getBlockMaterialsFast(id, cfg.hasStateMaterials ? meta : 0);
                const lMat = Array.isArray(lMats) ? lMats[0] : lMats;
                if (lMat) {
                    if (lMat.map && (lMat.map.wrapS !== THREE.RepeatWrapping || lMat.map.wrapT !== THREE.RepeatWrapping)) {
                        lMat.map.wrapS = THREE.RepeatWrapping;
                        lMat.map.wrapT = THREE.RepeatWrapping;
                        lMat.map.needsUpdate = true;
                    }
                    const isWaterBlock = (id === BLOCK_TYPES.WATER || cfg.isWater === true);
                    liquidMatId = registerMat(lMat, isWaterBlock ? 2 : 0);
                }
            }

            const isSnowLayer = (SNOW_LAYER_ID > 0 && id === SNOW_LAYER_ID && snowMatId > 0);
            const isWorkerCross = (canWorkerCross && crossMatId > 0);
            const isWorkerLiquid = (canWorkerLiquid && liquidMatId > 0);
            const isLogRot = (isLogBlock[id] === 1 && meta !== 0);
            let logAxis = 0;
            if (isLogRot) {
                const lMat = getLogRotationMatrixReadOnly(meta);
                if (lMat && lMat.elements) {
                    if (Math.abs(lMat.elements[4]) > 0.5) logAxis = 1;
                    else if (Math.abs(lMat.elements[6]) > 0.5) logAxis = 2;
                }
            }
            const isWorkerRotLog = (logAxis > 0);
            const isGreedy = (isGreedyCubeBlock[id] === 1 && !isLogRot);
            let isCustom = (!isSnowLayer && !isWorkerCross && !isWorkerLiquid && !isWorkerRotLog && (isCustomGeometryBlock[id] === 1 || isLogRot));
            const isLeaf = (isLeavesBlock && isLeavesBlock[id] === 1);

            // フェンス・板ガラス用の4近傍接続属性ビット (bit0:不透明/ダブルスラブ, bit1:fence, bit2:pane)
            let cMaskBits = 0;
            if (
                isOpaqueBlock[id] === 1 ||
                (cfg.isSlab === true && hasBlockStateProp(id, "type") && getBlockStateProp(id, meta, "type") === "double")
            ) {
                cMaskBits |= 1;
            }
            if (cfg.geometryType === "fence") cMaskBits |= 2;
            else if (cfg.geometryType === "pane") cMaskBits |= 4;
            rawConnectMask[raw] = cMaskBits;

            // Java Edition BakedModel 準拠: 静的・状態回転・フェンス・板ガラスをすべて Worker へ自動統合
            if (isCustom && !isLogRot) {
                const sMode = cfg.shapeMode;
                if (!sMode || sMode === "static" || sMode === "raw" || sMode.startsWith("propRaw:")) {
                    let shapeMeta = 0;
                    if (sMode === "raw") shapeMeta = meta;
                    else if (sMode && sMode.startsWith("propRaw:")) shapeMeta = getBlockStateRawProp(id, meta, sMode.slice(8));
                    const bModelId = bakeCustomModelVariant(id, cfg, meta, shapeMeta, getTransformMeta(id, meta));
                    if (bModelId > 0) {
                        rawToBakedModel[raw] = bModelId;
                        isCustom = false;
                    }
                } else if (sMode === "connect_fence" || sMode === "connect_pane") {
                    const transformMeta = getTransformMeta(id, meta);
                    const cKey = `${id}|${cfg.hasStateMaterials ? meta : 0}|${transformMeta}`;
                    let cStyleId = connectStyleKeyToId.get(cKey);
                    if (cStyleId === undefined) {
                        const tmpIds = new Array(16);
                        let ok = true;
                        for (let cm = 0; cm < 16; cm++) {
                            const bid = bakeCustomModelVariant(id, cfg, meta, cm, transformMeta);
                            if (bid <= 0) { ok = false; break; }
                            tmpIds[cm] = bid;
                        }
                        if (ok) {
                            cStyleId = ++connectStyleCount;
                            for (let cm = 0; cm < 16; cm++) connectBakedModelsList.push(tmpIds[cm]);
                            connectStyleKeyToId.set(cKey, cStyleId);
                        } else {
                            cStyleId = 0;
                        }
                    }
                    if (cStyleId > 0) {
                        rawToBakedModel[raw] = 0x8000 | cStyleId;
                        isCustom = false;
                    }
                }
            }

            let fl = 0;
            if (isOpaqueBlock[id] === 1) fl |= 1;
            if (isGreedy) fl |= 2;
            if (isCustom) fl |= 4;
            if (cullSameBlock[id] === 1) fl |= 8;
            if (isLeaf) fl |= 16;
            if (isSnowLayer) {
                fl |= 32;
                rawToSnowLayers[raw] = getBlockStateProp(id, meta, "layers") | 0;
            }
            if (isWorkerCross) {
                fl |= 64;
                rawToCrossMat[raw] = crossMatId;
                rawToSnowLayers[raw] = isThinLowPlantId(id, cfg) ? 1 : 0;
            }
            if (isWorkerLiquid) {
                fl |= 128;
                rawToCrossMat[raw] = liquidMatId;
                rawToSnowLayers[raw] = (((meta >> 3) & 1) !== 0) ? 9 : (8 - (meta & 7));
            }
            if (isWorkerRotLog) {
                rawToSnowLayers[raw] = logAxis;
            }
            rawFlags[raw] = fl;

            if (isGreedy || isWorkerRotLog) {
                const styleKey = isWorkerRotLog
                    ? ((id << 12) | 0x800 | logAxis)
                    : (cfg.hasStateMaterials ? ((id << 12) | meta) : (id << 12));
                let sid = styleKeyToId.get(styleKey);
                if (sid === undefined) {
                    sid = ++styleCount;
                    styleKeyToId.set(styleKey, sid);
                    const mats = getBlockMaterialsFast(id, (!isWorkerRotLog && cfg.hasStateMaterials) ? meta : 0);
                    const faceRemap = isWorkerRotLog
                        ? (logAxis === 1 ? [2, 3, 0, 0, 4, 5] : [0, 1, 4, 4, 2, 3])
                        : [0, 1, 2, 3, 4, 5];
                    for (let f = 0; f < 6; f++) {
                        const rf = faceRemap[f];
                        const baseMat = Array.isArray(mats) ? (mats[rf] || mats[0]) : mats;
                        styleFaceMatsList.push(registerMat(baseMat));
                        styleLeafCoreMatsList.push(isLeaf ? registerMat(getOpaqueLeafMaterial(baseMat)) : 0);
                    }
                }
                rawToCubeStyle[raw] = sid;
            }
        }

        _workerMatRegistry = matList;

        _rawAOBitsReady = false;
        const rawAOBitsCopy = new Uint8Array(ensureRawAOBits());

        return {
            bedrockLevel: BEDROCK_LEVEL,
            lightLevelFactors: new Float32Array(LIGHT_LEVEL_FACTORS),
            grassPalette: new Uint8Array(grassPalette),
            foliagePalette: new Uint8Array(foliagePalette),
            waterPalette: new Uint8Array(waterPalette || grassPalette),
            rawToBlockId,
            rawFlags,
            rawAOBits: rawAOBitsCopy,
            rawToCubeStyle,
            rawToSnowLayers,
            rawToCrossMat,
            crossTemplatePos,
            crossTemplateUv,
            crossTemplateIdx,
            snowMatId,
            styleFaceMats: new Uint16Array(styleFaceMatsList),
            styleLeafCoreMats: new Uint16Array(styleLeafCoreMatsList),
            matBiomeMode: new Uint8Array(matBiomeModes),
            matIsTranslucent: new Uint8Array(matIsTranslucentList),
            matIsCutout: new Uint8Array(matIsCutoutList),
            matGroupMatId: new Uint16Array(matGroupMatIdList),
            matAtlasInfo: new Uint8Array(matAtlasInfoList),
            rawToBakedModel,
            bakedModelMeta: bakedModelCount > 0 ? new Int32Array(bakedModelMetaList) : null,
            bakedGroupMeta: bakedModelCount > 0 ? new Int32Array(bakedGroupMetaList) : null,
            bakedPos: bakedModelCount > 0 ? new Float32Array(bakedPosList) : null,
            bakedUv: bakedModelCount > 0 ? new Float32Array(bakedUvList) : null,
            bakedIdx: bakedModelCount > 0 ? new Uint16Array(bakedIdxList) : null,
            rawConnectMask,
            connectBakedModels: connectStyleCount > 0 ? new Uint16Array(connectBakedModelsList) : null
        };
    }

    /**
     * 1チャンク分の入力＋境界2マス余白をゼロコピー転送用にパックする
     */
    function packWorkerChunkJob(cx, cz, voxelData, lightMap, chunkBiomeColors, prepackedVoxel = null, prepackedLight = null) {
        const missingNeighborMask = populateChunkBoundaryView(cx, cz, voxelData, lightMap);
        const transferables = [];

        const voxelPacked = prepackedVoxel || packSparseVoxels(voxelData);
        const lightPacked = prepackedLight || packSparseLight(lightMap);
        transferables.push(voxelPacked.buffer, lightPacked.buffer);

        let biome24Buf = null;
        let biomeIdsBuf = null;
        let biomePureBuf = null;
        let grassVertsBuf = null;
        let foliageVertsBuf = null;
        let waterVertsBuf = null;
        if (chunkBiomeColors instanceof Uint8Array && chunkBiomeColors.length >= 576) {
            const b24Copy = new Uint8Array(576);
            b24Copy.set(chunkBiomeColors.subarray(0, 576));
            biome24Buf = b24Copy.buffer;
            transferables.push(biome24Buf);
        } else if (chunkBiomeColors && chunkBiomeColors.ids) {
            const bCopy = new Uint8Array(chunkBiomeColors.ids);
            biomeIdsBuf = bCopy.buffer;
            transferables.push(biomeIdsBuf);
            if (!chunkBiomeColors.isUniform) {
                if (chunkBiomeColors.pureFlags) {
                    const pCopy = new Uint8Array(chunkBiomeColors.pureFlags);
                    biomePureBuf = pCopy.buffer;
                    transferables.push(biomePureBuf);
                }
                if (chunkBiomeColors.grassVerts) {
                    const gCopy = new Uint8Array(chunkBiomeColors.grassVerts);
                    grassVertsBuf = gCopy.buffer;
                    transferables.push(grassVertsBuf);
                }
                if (chunkBiomeColors.foliageVerts) {
                    const fCopy = new Uint8Array(chunkBiomeColors.foliageVerts);
                    foliageVertsBuf = fCopy.buffer;
                    transferables.push(foliageVertsBuf);
                }
                if (chunkBiomeColors.waterVerts) {
                    const wCopy = new Uint8Array(chunkBiomeColors.waterVerts);
                    waterVertsBuf = wCopy.buffer;
                    transferables.push(waterVertsBuf);
                }
            }
        }

        // 疎ヘッダから最上位非空セクションを O(1) 特定し、最上位 16 層内のみで selfMaxY を厳密算出
        let selfMaxY = -1;
        const activeVoxMask = (voxelPacked.length >= 2) ? ((voxelPacked[0] | voxelPacked[1]) & 0xFFFF) : 0xFFFF;
        if (activeVoxMask !== 0) {
            const topVoxSy = 31 - Math.clz32(activeVoxMask);
            const yMinTop = topVoxSy << 4;
            const yMaxTop = yMinTop + 15;
            if (voxelPacked.length >= 2 && (voxelPacked[1] & (1 << topVoxSy)) !== 0) {
                selfMaxY = yMaxTop;
            } else {
                outerMaxY: for (let x = 0; x < 16; x++) {
                    const xBase = x << 12;
                    for (let z = 0; z < 16; z++) {
                        const xzBase = xBase | (z << 8);
                        for (let y = yMaxTop; y >= yMinTop; y--) {
                            if (y <= selfMaxY) break;
                            if (voxelData[xzBase | y] !== 0) {
                                selfMaxY = y;
                                if (selfMaxY === yMaxTop) break outerMaxY;
                                break;
                            }
                        }
                    }
                }
            }
        }

        // 隣接チャンク参照の最大高度は selfMaxY + 1（AO・葉コア・水面計算込み）のため borderH = selfMaxY + 2 で十分
        const borderH = selfMaxY >= 0 ? Math.min(CH_H, selfMaxY + 2) : 0;

        let voxPX = null, voxNX = null, voxPZ = null, voxNZ = null;
        let lightPX = null, lightNX = null, lightPZ = null, lightNZ = null;
        let voxCorners = null;
        let cornerMask = 0;
        let lightCorners = null;
        let lightCornerMask = 0;

        if (borderH > 0) {
            const border2ColLen = borderH * 32;
            const border1ColLen = borderH * 16;

            // +X / -X 隣接（2マス幅 x 16 x borderH）
            const nVoxPX = _boundaryVoxelGrid[7]; // dx=+1, dz=0 (x=0,1)
            if (nVoxPX) {
                const arr = new Uint16Array(border2ColLen);
                let dst = 0;
                for (let nx = 0; nx < 2; nx++) {
                    const xOff = nx << 12;
                    for (let z = 0; z < 16; z++) {
                        const s = xOff | (z << 8);
                        arr.set(nVoxPX.subarray(s, s + borderH), dst);
                        dst += borderH;
                    }
                }
                voxPX = arr.buffer;
                transferables.push(voxPX);
            }
            const nVoxNX = _boundaryVoxelGrid[1]; // dx=-1, dz=0 (x=14,15)
            if (nVoxNX) {
                const arr = new Uint16Array(border2ColLen);
                let dst = 0;
                for (let nx = 14; nx < 16; nx++) {
                    const xOff = nx << 12;
                    for (let z = 0; z < 16; z++) {
                        const s = xOff | (z << 8);
                        arr.set(nVoxNX.subarray(s, s + borderH), dst);
                        dst += borderH;
                    }
                }
                voxNX = arr.buffer;
                transferables.push(voxNX);
            }
            const nVoxPZ = _boundaryVoxelGrid[5]; // dx=0, dz=+1 (z=0,1)
            if (nVoxPZ) {
                const arr = new Uint16Array(border2ColLen);
                let dst = 0;
                for (let x = 0; x < 16; x++) {
                    const xOff = x << 12;
                    arr.set(nVoxPZ.subarray(xOff, xOff + borderH), dst);
                    dst += borderH;
                    const s1 = xOff | (1 << 8);
                    arr.set(nVoxPZ.subarray(s1, s1 + borderH), dst);
                    dst += borderH;
                }
                voxPZ = arr.buffer;
                transferables.push(voxPZ);
            }
            const nVoxNZ = _boundaryVoxelGrid[3]; // dx=0, dz=-1 (z=14,15)
            if (nVoxNZ) {
                const arr = new Uint16Array(border2ColLen);
                let dst = 0;
                for (let x = 0; x < 16; x++) {
                    const s0 = (x << 12) | (14 << 8);
                    arr.set(nVoxNZ.subarray(s0, s0 + borderH), dst);
                    dst += borderH;
                    const s1 = (x << 12) | (15 << 8);
                    arr.set(nVoxNZ.subarray(s1, s1 + borderH), dst);
                    dst += borderH;
                }
                voxNZ = arr.buffer;
                transferables.push(voxNZ);
            }

            // 4斜め角の1列（チャンク角のAO計算用: 4 x borderH）
            const cGridIdx = [0, 2, 6, 8]; // (-1,-1), (-1,+1), (+1,-1), (+1,+1)
            const cSrcOff = [
                (15 << 12) | (15 << 8),
                (15 << 12),
                (15 << 8),
                0
            ];
            let cornerArr = null;
            let lightCornerArr = null;
            for (let c = 0; c < 4; c++) {
                const nV = _boundaryVoxelGrid[cGridIdx[c]];
                if (nV) {
                    if (!cornerArr) cornerArr = new Uint16Array(borderH * 4);
                    cornerArr.set(nV.subarray(cSrcOff[c], cSrcOff[c] + borderH), c * borderH);
                    cornerMask |= (1 << c);
                }
                const nL = _boundaryLightGrid[cGridIdx[c]];
                if (nL) {
                    if (!lightCornerArr) lightCornerArr = new Uint8Array(borderH * 4);
                    lightCornerArr.set(nL.subarray(cSrcOff[c], cSrcOff[c] + borderH), c * borderH);
                    lightCornerMask |= (1 << c);
                }
            }
            if (cornerArr) {
                voxCorners = cornerArr.buffer;
                transferables.push(voxCorners);
            }
            if (lightCornerArr) {
                lightCorners = lightCornerArr.buffer;
                transferables.push(lightCorners);
            }

            // 4近傍の1マス幅ライト（16 x borderH）
            const nLightPX = _boundaryLightGrid[7];
            if (nLightPX) {
                const arr = new Uint8Array(border1ColLen);
                let dst = 0;
                for (let z = 0; z < 16; z++) {
                    const s = z << 8;
                    arr.set(nLightPX.subarray(s, s + borderH), dst);
                    dst += borderH;
                }
                lightPX = arr.buffer;
                transferables.push(lightPX);
            }
            const nLightNX = _boundaryLightGrid[1];
            if (nLightNX) {
                const arr = new Uint8Array(border1ColLen);
                let dst = 0;
                const x15 = 15 << 12;
                for (let z = 0; z < 16; z++) {
                    const s = x15 | (z << 8);
                    arr.set(nLightNX.subarray(s, s + borderH), dst);
                    dst += borderH;
                }
                lightNX = arr.buffer;
                transferables.push(lightNX);
            }
            const nLightPZ = _boundaryLightGrid[5];
            if (nLightPZ) {
                const arr = new Uint8Array(border1ColLen);
                let dst = 0;
                for (let x = 0; x < 16; x++) {
                    const s = x << 12;
                    arr.set(nLightPZ.subarray(s, s + borderH), dst);
                    dst += borderH;
                }
                lightPZ = arr.buffer;
                transferables.push(lightPZ);
            }
            const nLightNZ = _boundaryLightGrid[3];
            if (nLightNZ) {
                const arr = new Uint8Array(border1ColLen);
                let dst = 0;
                const z15 = 15 << 8;
                for (let x = 0; x < 16; x++) {
                    const s = (x << 12) | z15;
                    arr.set(nLightNZ.subarray(s, s + borderH), dst);
                    dst += borderH;
                }
                lightNZ = arr.buffer;
                transferables.push(lightNZ);
            }
        }

        return {
            missingNeighborMask,
            transferables,
            payload: {
                voxelBuf: voxelPacked.buffer,
                lightBuf: lightPacked.buffer,
                isSparseVoxels: true,
                isSparseLight: true,
                borderH,
                biome24Buf,
                biomeIdsBuf,
                biomePureBuf,
                grassVertsBuf,
                foliageVertsBuf,
                waterVertsBuf,
                voxPX, voxNX, voxPZ, voxNZ,
                voxCorners, cornerMask,
                lightPX, lightNX, lightPZ, lightNZ,
                lightCorners, lightCornerMask,
                missingNeighborMask
            }
        };
    }

    function buildCubeMeshFromWorkerPayload(cube, useFadeIn, baseX, baseZ, minY, maxY, renderOrder = 0) {
        if (!cube || !cube.groups || cube.groups.length === 0) return null;

        const geom = new THREE.BufferGeometry();
        const pos = new Float32Array(cube.pos);
        const col = new Uint8Array(cube.col);
        const bCol = new Uint8Array(cube.bCol);
        const atlas = cube.atlas ? new Uint8Array(cube.atlas) : null;
        const uv = new Float32Array(cube.uv);
        const idx = cube.isUint16Idx ? new Uint16Array(cube.idx) : new Uint32Array(cube.idx);

        geom.setAttribute('position', new THREE.BufferAttribute(pos, 3).onUpload(releaseUploadedTypedArray));
        geom.setAttribute('color', new THREE.BufferAttribute(col, 3, true).onUpload(releaseUploadedTypedArray));
        geom.setAttribute('aBiomeColor', new THREE.BufferAttribute(bCol, 3, true).onUpload(releaseUploadedTypedArray));
        if (atlas) {
            geom.setAttribute('aAtlas', new THREE.BufferAttribute(atlas, 4, false).onUpload(releaseUploadedTypedArray));
        }
        geom.setAttribute('uv', new THREE.BufferAttribute(uv, 2).onUpload(releaseUploadedTypedArray));
        geom.setIndex(new THREE.BufferAttribute(idx, 1).onUpload(releaseUploadedTypedArray));

        const materials = [];
        const g = cube.groups;
        for (let i = 0; i < g.length; i += 3) {
            const originMat = _workerMatRegistry[g[i + 2]];
            if (!originMat) continue;
            const matIndex = materials.length;
            materials.push(useFadeIn ? createFadeCloneMaterial(originMat) : originMat);
            geom.addGroup(g[i], g[i + 1], matIndex);
        }
        if (materials.length === 0) {
            geom.dispose();
            return null;
        }

        const boxMinY = BEDROCK_LEVEL + minY;
        const boxMaxY = BEDROCK_LEVEL + ((maxY + 1) < CH_H ? (maxY + 1) : CH_H);
        const halfH = (boxMaxY - boxMinY) * 0.5;
        geom.boundingBox = new THREE.Box3(
            new THREE.Vector3(baseX, boxMinY, baseZ),
            new THREE.Vector3(baseX + CH_S, boxMaxY, baseZ + CH_S)
        );
        geom.boundingSphere = new THREE.Sphere(
            new THREE.Vector3(baseX + 8.0, (boxMinY + boxMaxY) * 0.5, baseZ + 8.0),
            Math.sqrt(64.0 + halfH * halfH + 64.0)
        );

        const mesh = new THREE.Mesh(geom, materials.length === 1 ? materials[0] : materials);
        mesh.renderOrder = renderOrder;
        mesh.frustumCulled = false;
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        if (useFadeIn) mesh.userData.finalizeFade = finalizeChunkMeshFade;
        return mesh;
    }

    /**
     * Worker が抽出したカスタム形状・横原木座標リストのみをピンポイント構築する（PASS 1 スキップ）
     */
    function buildCustomOnlySectionMeshes(cx, cz, sy, voxelData, lightMap, customCoords, useFadeIn, biomeTintTable, minY, maxY, skipFarPlants = false) {
        const useSmoothLighting = (typeof isSmoothLightingEnabled === "function") ? !!isSmoothLightingEnabled() : true;
        const baseX = cx * CH_S;
        const baseZ = cz * CH_S;
        const yStart = sy << 4;
        const aoBitsTable = ensureRawAOBits();

        function getRawLocal(x, y, z) {
            if (y < 0 || y >= CH_H) return 0;
            if (((x | z) & ~15) === 0) return voxelData[y | (z << 8) | (x << 12)];
            const dx = (x >> 4) + 1;
            const dz = (z >> 4) + 1;
            if (dx < 0 || dx > 2 || dz < 0 || dz > 2) return 0;
            const nData = _boundaryVoxelGrid[dx * 3 + dz];
            return nData ? nData[y | ((z & 15) << 8) | ((x & 15) << 12)] : 0;
        }

        function get(x, y, z) {
            return getRawBlockId(getRawLocal(x, y, z));
        }

        function getLightLevel(lx, ly, lz) {
            if (ly < 0) return 0;
            if (ly >= CH_H) return 0xF0;
            if (((lx | lz) & ~15) === 0) return lightMap[ly | (lz << 8) | (lx << 12)];
            const dx = (lx >> 4) + 1;
            const dz = (lz >> 4) + 1;
            if (dx >= 0 && dx <= 2 && dz >= 0 && dz <= 2) {
                const nlMap = _boundaryLightGrid[dx * 3 + dz];
                if (nlMap) return nlMap[ly | ((lz & 15) << 8) | ((lx & 15) << 12)];
            }
            const clampedX = lx < 0 ? 0 : (lx > 15 ? 15 : lx);
            const clampedZ = lz < 0 ? 0 : (lz > 15 ? 15 : lz);
            const colBase = (clampedZ << 8) | (clampedX << 12);
            const selfLight = lightMap[colBase | ly];
            if (selfLight !== 0) return selfLight;
            if (ly + 1 < CH_H) {
                const aboveLight = lightMap[colBase | (ly + 1)];
                if (aboveLight !== 0) return aboveLight;
            }
            return ly >= 62 ? 0xF0 : 0;
        }

        function shouldShowFaceSimple(myType, myOpaque, myCullSame, nType) {
            if (nType === 0) return true;
            if (isOpaqueBlock[nType] === 1) return false;
            if (myOpaque === 1) return true;
            if (myCullSame === 1) return nType !== myType;
            return true;
        }

        releaseBatchMap(_opaqueBatchMap);
        releaseBatchMap(_waterBatchMap);
        if (_greedyIdToMat.length >= 3800) {
            _greedyMatToId.clear();
            _greedyIdToMat.length = 1;
        }
        _liquidStyleMap.clear();
        _liquidStyles.length = 1;
        let liquidTopLayerMask = 0;
        let liquidBotLayerMask = 0;

        for (let ci = 0; ci < customCoords.length; ci++) {
            const vIdx = customCoords[ci];
            const raw = voxelData[vIdx];
            if (raw === 0) continue;

            const y = vIdx & 255;
            const z = (vIdx >> 8) & 15;
            const x = vIdx >> 12;
            const wx = baseX + x;
            const wy = BEDROCK_LEVEL + y;
            const wz = baseZ + z;

            const type = getRawBlockId(raw);
            const meta = getRawLocalState(raw);

            if (isCustomGeometryBlock[type] === 1) {
                const cfg = blockConfigFastArray[type];
                if (!cfg) continue;

                const gType = cfg.geometryType;
                if (skipFarPlants && (gType === "cross" || gType === "vine")) continue;
                const isLiquid = (gType === "water");
                const cullAdj = cfg.cullAdjacentFaces !== false;
                const aboveType = (y < 255) ? getRawBlockId(voxelData[vIdx + 1]) : 0;
                let visMask = 63;

                if (cullAdj) {
                    const myOp = isOpaqueBlock[type];
                    const myCs = cullSameBlock[type];
                    const isLiquidOccludedBy = (nType) => (
                        isLiquid && nType !== 0 && isOpaqueBlock[nType] === 1
                    );
                    const myLiquidRank = isLiquid
                        ? ((aboveType === type || ((meta >> 3) & 1) !== 0) ? 9 : (8 - (meta & 7)))
                        : 0;

                    const showHorizFace = (nx, nz, nRaw) => {
                        const nType = getRawBlockId(nRaw);
                        if (isLiquid && nType === type) {
                            const nMeta = getRawLocalState(nRaw);
                            const nAboveType = (y < 255) ? get(nx, y + 1, nz) : 0;
                            const nRank = (nAboveType === type || ((nMeta >> 3) & 1) !== 0) ? 9 : (8 - (nMeta & 7));
                            return myLiquidRank > nRank;
                        }
                        if (isLiquidOccludedBy(nType)) return false;
                        return shouldShowFaceSimple(type, myOp, myCs, nType);
                    };

                    visMask = 0;
                    if (x < 15) {
                        if (showHorizFace(x + 1, z, voxelData[vIdx + STRIDE_X])) visMask |= 1;
                    } else if (!isLiquid || _boundaryVoxelGrid[7] !== null) {
                        if (showHorizFace(16, z, getRawLocal(16, y, z))) visMask |= 1;
                    }
                    if (x > 0) {
                        if (showHorizFace(x - 1, z, voxelData[vIdx - STRIDE_X])) visMask |= 2;
                    } else if (!isLiquid || _boundaryVoxelGrid[1] !== null) {
                        if (showHorizFace(-1, z, getRawLocal(-1, y, z))) visMask |= 2;
                    }
                    const belowType = (y > 0) ? getRawBlockId(voxelData[vIdx - 1]) : 0;
                    if (isLiquid ? (aboveType !== type) : shouldShowFaceSimple(type, myOp, myCs, aboveType)) visMask |= 4;
                    if (!isLiquidOccludedBy(belowType) && shouldShowFaceSimple(type, myOp, myCs, belowType)) visMask |= 8;
                    if (z < 15) {
                        if (showHorizFace(x, z + 1, voxelData[vIdx + STRIDE_Z])) visMask |= 16;
                    } else if (!isLiquid || _boundaryVoxelGrid[5] !== null) {
                        if (showHorizFace(x, 16, getRawLocal(x, y, 16))) visMask |= 16;
                    }
                    if (z > 0) {
                        if (showHorizFace(x, z - 1, voxelData[vIdx - STRIDE_Z])) visMask |= 32;
                    } else if (!isLiquid || _boundaryVoxelGrid[3] !== null) {
                        if (showHorizFace(x, -1, getRawLocal(x, y, -1))) visMask |= 32;
                    }
                    if (visMask === 0) continue;
                }

                const shapeMeta = resolveDynamicShapeMeta(type, cfg, meta, x, y, z, aboveType, get, getRawLocal);
                const transformMeta = getTransformMeta(type, meta);
                const bakedGroups = getBakedCustomTemplate(type, cfg, shapeMeta, transformMeta);
                if (!bakedGroups || bakedGroups.length === 0) continue;

                const allMats = getBlockMaterialsFast(type, meta);
                if (!allMats) continue;

                const isWaterBlock = (type === BLOCK_TYPES.WATER || cfg.isWater === true);
                const targetBatchMap = isWaterBlock ? _waterBatchMap : _opaqueBatchMap;
                const liqFlat = isLiquid ? getLiquidFlatInfo(type, shapeMeta, transformMeta, bakedGroups) : null;
                const lySec = y - yStart;

                let br = 255, bg = 255, bb = 255;
                if (biomeTintTable && cfg.biomeTint) {
                    const bIdx3 = ((z << 4) | x) * 3;
                    const arr = (cfg.biomeTint === "water" && biomeTintTable.waterCell)
                        ? biomeTintTable.waterCell
                        : ((cfg.biomeTint === "foliage") ? biomeTintTable.foliageCell : biomeTintTable.grassCell);
                    br = arr[bIdx3]; bg = arr[bIdx3 + 1]; bb = arr[bIdx3 + 2];
                }

                const bLiqIdx = (z << 4) | x;
                const liqBiomeShift = (biomeTintTable && cfg.biomeTint)
                    ? ((biomeTintTable.pureFlags && biomeTintTable.pureFlags[bLiqIdx] === 0)
                        ? (15 << 8)
                        : (((biomeTintTable.ids[bLiqIdx] + 1) & 15) << 8))
                    : 0;

                for (let g = 0, gLen = bakedGroups.length; g < gLen; g++) {
                    const grp = bakedGroups[g];
                    if (cullAdj && !cfg.isLadder && ((visMask >> grp.dir) & 1) === 0) continue;

                    const targetMat = allMats[grp.matIdx] || allMats[0];
                    if (!targetMat) continue;

                    if (liqFlat) {
                        if (grp.dir === 2 && liqFlat.top) {
                            const lightTop = getLightLevel(x, y + 1, z);
                            const sid = getLiquidStyleId(targetMat, liqFlat.top.yOff, liqFlat.top.fw255, isWaterBlock);
                            _liquidTopMask[(lySec << 8) | (z << 4) | x] = (sid << 12) | liqBiomeShift | lightTop;
                            liquidTopLayerMask |= (1 << lySec);
                            continue;
                        }
                        if (grp.dir === 3 && liqFlat.bot) {
                            const lightBot = getLightLevel(x, y - 1, z);
                            const sid = getLiquidStyleId(targetMat, liqFlat.bot.yOff, liqFlat.bot.fw255, isWaterBlock);
                            _liquidBotMask[(lySec << 8) | (z << 4) | x] = (sid << 12) | liqBiomeShift | lightBot;
                            liquidBotLayerMask |= (1 << lySec);
                            continue;
                        }
                    }

                    const customAtlasBind = isWaterBlock ? null : getRuntimeAtlasBinding(targetMat);
                    const batch = getOrAcquireBatch(targetBatchMap, customAtlasBind ? customAtlasBind.atlasMat : targetMat);
                    const vc = grp.vertCount;
                    const ic = grp.idxCount;
                    ensureBatchCapacity(batch, vc, ic);
                    if (customAtlasBind) fillBatchAtlas(batch, batch.vCount, vc, customAtlasBind);

                    let light;
                    if (grp.useSelfLight) {
                        light = getLightLevel(x, y, z);
                    } else {
                        const lnx = x + grp.wdx;
                        const lny = y + grp.wdy;
                        const lnz = z + grp.wdz;
                        if (isOpaqueBlock[get(lnx, lny, lnz)] === 1) {
                            light = grp.cellReceivesLight
                                ? getLightLevel(x, y, z)
                                : sampleOpenNeighborLight(x, y, z, get, getLightLevel);
                        } else {
                            light = getLightLevel(lnx, lny, lnz);
                        }
                    }
                    let sByte = (LIGHT_LEVEL_FACTORS[(light >> 4) & 15] * 255.0 + 0.5) | 0;
                    let bByte = (LIGHT_LEVEL_FACTORS[light & 15] * 255.0 + 0.5) | 0;
                    let fwByte = (grp.fw255 + 0.5) | 0;
                    if (sByte > 255) sByte = 255;
                    if (bByte > 255) bByte = 255;
                    if (fwByte > 255) fwByte = 255;

                    const applyCustomAO = (
                        useSmoothLighting &&
                        !isLiquid &&
                        cfg.collision !== false &&
                        gType !== "cross" &&
                        gType !== "fire" &&
                        gType !== "vine" &&
                        !cfg.isLadder
                    );
                    const isStairsBlock = (cfg.isStairs === true);

                    const vBase = batch.vCount;
                    const bPos = batch.pos, bCol = batch.col, bBCol = batch.bCol, bIdx = batch.idx, gPos = grp.pos;
                    let ao0 = 3, ao1 = 3, ao2 = 3, ao3 = 3;
                    let p = vBase * 3;
                    for (let vi = 0, o = 0; vi < vc; vi++, o += 3) {
                        const gx = gPos[o];
                        const gy = gPos[o + 1];
                        const gz = gPos[o + 2];
                        let shByte = fwByte;
                        if (applyCustomAO) {
                            const vAo = computeCustomVertexAO(x, y, z, gx, gy, gz, grp.wdx, grp.wdy, grp.wdz, isStairsBlock, getRawLocal, aoBitsTable);
                            if (vi === 0) ao0 = vAo;
                            else if (vi === 1) ao1 = vAo;
                            else if (vi === 2) ao2 = vAo;
                            else if (vi === 3) ao3 = vAo;
                            shByte = (grp.fw255 * AO_CURVE[vAo] + 0.5) | 0;
                            if (shByte > 255) shByte = 255;
                        }
                        bPos[p] = gx + wx; bPos[p + 1] = gy + wy; bPos[p + 2] = gz + wz;
                        bCol[p] = sByte; bCol[p + 1] = bByte; bCol[p + 2] = shByte;
                        bBCol[p] = br; bBCol[p + 1] = bg; bBCol[p + 2] = bb;
                        p += 3;
                    }
                    batch.uv.set(grp.uv, vBase * 2);
                    const gIdx = grp.idx;
                    let ip = batch.iCount;
                    if (
                        applyCustomAO &&
                        vc === 4 && ic === 6 &&
                        ao0 + ao2 < ao1 + ao3 &&
                        gIdx[0] === 0 && gIdx[1] === 1 && gIdx[2] === 2 &&
                        gIdx[3] === 0 && gIdx[4] === 2 && gIdx[5] === 3
                    ) {
                        bIdx[ip++] = vBase + 1; bIdx[ip++] = vBase + 2; bIdx[ip++] = vBase + 3;
                        bIdx[ip++] = vBase + 1; bIdx[ip++] = vBase + 3; bIdx[ip++] = vBase;
                    } else {
                        for (let k = 0; k < ic; k++) bIdx[ip++] = vBase + gIdx[k];
                    }
                    batch.vCount = vBase + vc;
                    batch.iCount = ip;
                }
            } else if (isLogBlock[type] === 1 && meta !== 0) {
                const myOp = isOpaqueBlock[type];
                const myCs = cullSameBlock[type];
                let visMask = 0;
                if (shouldShowFaceSimple(type, myOp, myCs, (x < 15) ? getRawBlockId(voxelData[vIdx + STRIDE_X]) : get(x + 1, y, z))) visMask |= 1;
                if (shouldShowFaceSimple(type, myOp, myCs, (x > 0) ? getRawBlockId(voxelData[vIdx - STRIDE_X]) : get(x - 1, y, z))) visMask |= 2;
                if (shouldShowFaceSimple(type, myOp, myCs, (y < 255) ? getRawBlockId(voxelData[vIdx + 1]) : 0)) visMask |= 4;
                if (shouldShowFaceSimple(type, myOp, myCs, (y > 0) ? getRawBlockId(voxelData[vIdx - 1]) : 0)) visMask |= 8;
                if (shouldShowFaceSimple(type, myOp, myCs, (z < 15) ? getRawBlockId(voxelData[vIdx + STRIDE_Z]) : get(x, y, z + 1))) visMask |= 16;
                if (shouldShowFaceSimple(type, myOp, myCs, (z > 0) ? getRawBlockId(voxelData[vIdx - STRIDE_Z]) : get(x, y, z - 1))) visMask |= 32;
                if (visMask === 0) continue;

                const logMat = getLogRotationMatrixReadOnly(meta);
                _r1.extractRotation(logMat);
                const baseMats = getBlockMaterialsFast(type);
                if (!baseMats) continue;

                for (let faceIdx = 0; faceIdx < 6; faceIdx++) {
                    const offset = faceIdx * 12;
                    _n1.set(CUBE_NORMALS[offset], CUBE_NORMALS[offset + 1], CUBE_NORMALS[offset + 2]).applyMatrix4(_r1);
                    const wNX = Math.round(_n1.x), wNY = Math.round(_n1.y), wNZ = Math.round(_n1.z);
                    const wBit = (wNX > 0) ? 0 : (wNX < 0) ? 1 : (wNY > 0) ? 2 : (wNY < 0) ? 3 : (wNZ > 0) ? 4 : 5;
                    if (((visMask >> wBit) & 1) === 0) continue;

                    const targetMat = baseMats[faceIdx] || baseMats[0];
                    if (!targetMat) continue;

                    const logAtlasBind = getRuntimeAtlasBinding(targetMat);
                    const batch = getOrAcquireBatch(_opaqueBatchMap, logAtlasBind ? logAtlasBind.atlasMat : targetMat);
                    ensureBatchCapacity(batch, 4, 6);
                    if (logAtlasBind) fillBatchAtlas(batch, batch.vCount, 4, logAtlasBind);

                    const fw255 = ((wNY > 0) ? 1.0 : (wNY < 0) ? 0.5 : (Math.abs(wNX) > 0) ? 0.8 : 0.65) * 255.0;
                    const light = getLightLevel(x + wNX, y + wNY, z + wNZ);
                    let sByte = (LIGHT_LEVEL_FACTORS[(light >> 4) & 15] * 255.0 + 0.5) | 0;
                    let bByte = (LIGHT_LEVEL_FACTORS[light & 15] * 255.0 + 0.5) | 0;
                    if (sByte > 255) sByte = 255;
                    if (bByte > 255) bByte = 255;

                    const vBase = batch.vCount;
                    let p = vBase * 3;
                    const bPos = batch.pos, bCol = batch.col, bBCol = batch.bCol;
                    let ao0 = 3, ao1 = 3, ao2 = 3, ao3 = 3;
                    for (let vi = 0, j = 0; vi < 4; vi++, j += 3) {
                        const oj = offset + j;
                        _v1.set(CUBE_VERTICES[oj], CUBE_VERTICES[oj + 1], CUBE_VERTICES[oj + 2]).applyMatrix4(logMat);
                        const vAo = useSmoothLighting ? computeCustomVertexAO(x, y, z, _v1.x, _v1.y, _v1.z, wNX, wNY, wNZ, false, getRawLocal, aoBitsTable) : 3;
                        if (vi === 0) ao0 = vAo;
                        else if (vi === 1) ao1 = vAo;
                        else if (vi === 2) ao2 = vAo;
                        else ao3 = vAo;
                        let shByte = (fw255 * AO_CURVE[vAo] + 0.5) | 0;
                        if (shByte > 255) shByte = 255;

                        bPos[p] = _v1.x + wx; bPos[p + 1] = _v1.y + wy; bPos[p + 2] = _v1.z + wz;
                        bCol[p] = sByte; bCol[p + 1] = bByte; bCol[p + 2] = shByte;
                        bBCol[p] = 255; bBCol[p + 1] = 255; bBCol[p + 2] = 255;
                        p += 3;
                    }
                    batch.uv.set(CUBE_UVS, vBase * 2);
                    const i0 = batch.iCount;
                    if (ao0 + ao2 < ao1 + ao3) {
                        batch.idx[i0] = vBase + 1; batch.idx[i0 + 1] = vBase + 2; batch.idx[i0 + 2] = vBase + 3;
                        batch.idx[i0 + 3] = vBase + 1; batch.idx[i0 + 4] = vBase + 3; batch.idx[i0 + 5] = vBase;
                    } else {
                        batch.idx[i0] = vBase; batch.idx[i0 + 1] = vBase + 1; batch.idx[i0 + 2] = vBase + 2;
                        batch.idx[i0 + 3] = vBase; batch.idx[i0 + 4] = vBase + 2; batch.idx[i0 + 5] = vBase + 3;
                    }
                    batch.vCount = vBase + 4;
                    batch.iCount = i0 + 6;
                }
            }
        }

        flushLiquidGreedyMasks(liquidTopLayerMask, liquidBotLayerMask, baseX, baseZ, yStart, biomeTintTable);

        const customOpaqueMesh = buildCombinedMeshFromBatches(_opaqueBatchMap, 0, useFadeIn, baseX, baseZ, maxY, minY);
        const waterMesh = buildCombinedMeshFromBatches(_waterBatchMap, 10, useFadeIn, baseX, baseZ, maxY, minY);
        releaseBatchMap(_opaqueBatchMap);
        releaseBatchMap(_waterBatchMap);
        return { customOpaqueMesh, waterMesh };
    }

    /**
       * mesh_worker.js の出力からチャンク Object3D を組み立てる（メインスレッド負荷を最小化）
       * @param {boolean} mergeFarSections - true の場合、16セクションを統合しつつ遠方カスタム詳細を分離管理
       */
    function assembleChunkFromWorkerResult(cx, cz, voxelData, lightMap, workerResult, useFadeIn = false, mergeFarSections = false, useFarRegionBatching = false) {
        const baseX = cx * CH_S;
        const baseZ = cz * CH_S;
        const container = new THREE.Object3D();
        container.userData.cx = cx;
        container.userData.cz = cz;
        const sections = new Array(SECTIONS_PER_CHUNK).fill(null);
        const hasWorkerVis = !!(workerResult && workerResult.sectionVisBuf);
        const sectionVis = hasWorkerVis
            ? new Uint16Array(workerResult.sectionVisBuf)
            : new Uint16Array(SECTIONS_PER_CHUNK);
        container.userData.sections = sections;
        container.userData.sectionVis = sectionVis;

        const currentMissing = populateChunkBoundaryView(cx, cz, voxelData, lightMap);
        const workerMissing = workerResult.missingNeighborMask | 0;
        container.userData.missingNeighborMask = workerMissing | currentMissing;

        let chunkBiomeColors = null;
        const workerSecs = workerResult.sections;
        const MERGE_SURFACE_START_SY = 3; // Y=0..47(sy=0..2)は個別維持してVisGraph地下カリングを100%保持

        if (!hasWorkerVis) {
            for (let sy = 0; sy < SECTIONS_PER_CHUNK; sy++) {
                sectionVis[sy] = computeSectionVisibility(voxelData, sy);
            }
        }

        const buildNormalSection = (sy) => {
            const ws = workerSecs[sy];
            if (!ws) return;

            const cubeMesh = ws.cube
                ? buildCubeMeshFromWorkerPayload(ws.cube, useFadeIn, baseX, baseZ, ws.minY, ws.maxY, 0)
                : null;
            const workerWaterMesh = ws.water
                ? buildCubeMeshFromWorkerPayload(ws.water, useFadeIn, baseX, baseZ, ws.minY, ws.maxY, 10)
                : null;
            const translucentMesh = ws.translucent
                ? buildCubeMeshFromWorkerPayload(ws.translucent, useFadeIn, baseX, baseZ, ws.minY, ws.maxY, 11)
                : null;

            let customOpaqueMesh = null;
            let waterMesh = null;
            if (ws.customBuf) {
                if (!chunkBiomeColors && typeof getChunkBiomeColors === "function") {
                    chunkBiomeColors = getChunkBiomeColors(cx, cz);
                }
                const customCoords = new Uint16Array(ws.customBuf);
                const built = buildCustomOnlySectionMeshes(
                    cx, cz, sy, voxelData, lightMap, customCoords, useFadeIn, chunkBiomeColors, ws.minY, ws.maxY
                );
                customOpaqueMesh = built.customOpaqueMesh;
                waterMesh = built.waterMesh;
            }

            if (!cubeMesh && !workerWaterMesh && !translucentMesh && !customOpaqueMesh && !waterMesh) return;

            const boxMinY = BEDROCK_LEVEL + ws.minY;
            const boxMaxY = BEDROCK_LEVEL + ((ws.maxY + 1) < CH_H ? (ws.maxY + 1) : CH_H);

            const secGroup = new THREE.Object3D();
            secGroup.userData.sy = sy;
            if (cubeMesh) secGroup.add(cubeMesh);
            if (customOpaqueMesh) secGroup.add(customOpaqueMesh);
            if (workerWaterMesh) secGroup.add(workerWaterMesh);
            if (waterMesh) secGroup.add(waterMesh);
            if (translucentMesh) secGroup.add(translucentMesh);

            secGroup.userData.boundingBox = new THREE.Box3(
                new THREE.Vector3(baseX, boxMinY, baseZ),
                new THREE.Vector3(baseX + CH_S, boxMaxY, baseZ + CH_S)
            );
            secGroup.matrixAutoUpdate = false;
            secGroup.updateMatrix();
            secGroup.updateMatrixWorld(true);

            container.add(secGroup);
            sections[sy] = secGroup;
            if (typeof onSectionBuilt === "function") onSectionBuilt();
        };

        if (!mergeFarSections) {
            for (let sy = 0; sy < SECTIONS_PER_CHUNK; sy++) {
                buildNormalSection(sy);
            }
        } else {
            // 1. 地下帯 (sy=0..2) は個別セクションのまま保持し、VisGraph で不可視洞窟を完全カリング
            for (let sy = 0; sy < MERGE_SURFACE_START_SY; sy++) {
                buildNormalSection(sy);
            }

            // 2. Worker 側で事前結合済みの地表〜樹木帯 (sy=3..15) をゼロコピーで即メッシュ化
            let mergedGroup = null;
            let mergedMinY = CH_H;
            let mergedMaxY = -1;

            const ensureMergedGroup = () => {
                if (!mergedGroup) {
                    mergedGroup = new THREE.Object3D();
                    mergedGroup.userData.sy = MERGE_SURFACE_START_SY;
                    mergedGroup.userData.isMergedChunk = true;
                    mergedGroup.matrixAutoUpdate = false;
                }
                return mergedGroup;
            };

            const ms = workerResult.mergedSurface;
            if (ms) {
                if (useFarRegionBatching && !useFadeIn && (ms.cube || ms.water || ms.translucent)) {
                    ensureMergedGroup();
                    if (ms.minY < mergedMinY) mergedMinY = ms.minY;
                    if (ms.maxY > mergedMaxY) mergedMaxY = ms.maxY;
                    container.userData.farRegionPayload = ms;
                } else {
                    if (ms.cube) {
                        const m = buildCubeMeshFromWorkerPayload(ms.cube, useFadeIn, baseX, baseZ, ms.minY, ms.maxY, 0);
                        if (m) {
                            ensureMergedGroup().add(m);
                            if (ms.minY < mergedMinY) mergedMinY = ms.minY;
                            if (ms.maxY > mergedMaxY) mergedMaxY = ms.maxY;
                        }
                    }
                    if (ms.water) {
                        const m = buildCubeMeshFromWorkerPayload(ms.water, useFadeIn, baseX, baseZ, ms.minY, ms.maxY, 10);
                        if (m) {
                            ensureMergedGroup().add(m);
                            if (ms.minY < mergedMinY) mergedMinY = ms.minY;
                            if (ms.maxY > mergedMaxY) mergedMaxY = ms.maxY;
                        }
                    }
                    if (ms.translucent) {
                        const m = buildCubeMeshFromWorkerPayload(ms.translucent, useFadeIn, baseX, baseZ, ms.minY, ms.maxY, 11);
                        if (m) {
                            ensureMergedGroup().add(m);
                            if (ms.minY < mergedMinY) mergedMinY = ms.minY;
                            if (ms.maxY > mergedMaxY) mergedMaxY = ms.maxY;
                        }
                    }
                }
            }

            for (let sy = MERGE_SURFACE_START_SY; sy < SECTIONS_PER_CHUNK; sy++) {
                const ws = workerSecs[sy];
                if (!ws || !ws.customBuf) continue;

                if (!chunkBiomeColors && typeof getChunkBiomeColors === "function") {
                    chunkBiomeColors = getChunkBiomeColors(cx, cz);
                }
                const customCoords = new Uint16Array(ws.customBuf);
                const built = buildCustomOnlySectionMeshes(
                    cx, cz, sy, voxelData, lightMap, customCoords, useFadeIn, chunkBiomeColors, ws.minY, ws.maxY, !!workerResult.skipPlants
                );

                if (built.customOpaqueMesh) {
                    ensureMergedGroup().add(built.customOpaqueMesh);
                }
                if (built.waterMesh) {
                    ensureMergedGroup().add(built.waterMesh);
                }
                if (built.customOpaqueMesh || built.waterMesh) {
                    if (ws.minY < mergedMinY) mergedMinY = ws.minY;
                    if (ws.maxY > mergedMaxY) mergedMaxY = ws.maxY;
                }
            }

            if (mergedGroup && mergedMaxY >= 0) {
                const mMinY = BEDROCK_LEVEL + mergedMinY;
                const mMaxY = BEDROCK_LEVEL + ((mergedMaxY + 1) < CH_H ? (mergedMaxY + 1) : CH_H);
                mergedGroup.userData.boundingBox = new THREE.Box3(
                    new THREE.Vector3(baseX, mMinY, baseZ),
                    new THREE.Vector3(baseX + CH_S, mMaxY, baseZ + CH_S)
                );
                mergedGroup.updateMatrix();
                mergedGroup.updateMatrixWorld(true);
                container.add(mergedGroup);
                sections[MERGE_SURFACE_START_SY] = mergedGroup;
                container.userData.mergedFar = true;
                container.userData.mergedSurfaceStartSy = MERGE_SURFACE_START_SY;
                if (typeof onSectionBuilt === "function") onSectionBuilt();
            }
        }

        recomputeChunkBoundingBox(container);
        container.matrixAutoUpdate = false;
        container.updateMatrix();
        container.updateMatrixWorld(true);
        return {
            container,
            needsBorderSync: ((workerMissing & ~currentMissing) !== 0)
        };
    }

    return {
        populateChunkBoundaryView,
        recomputeChunkBoundingBox,
        computeSectionVisibility,
        buildChunkSectionMesh,
        generateChunkMeshMultiTexture,
        buildWorkerInitData,
        packWorkerChunkJob,
        assembleChunkFromWorkerResult,
        getWorkerMaterialById(matId) {
            return _workerMatRegistry[matId] || null;
        },
        clearTemplateCache() {
            _bakedCustomTemplateCache.clear();
            _liquidFlatInfoCache.clear();
            _greedyMatToId.clear();
            _greedyIdToMat.length = 1;
            _rawAOBitsReady = false;
        }
    };
}