"use strict";
import * as THREE from './build/three.module.js';
import {
    STATE_SCHEMAS,
    registerStateSchema, getBlockStateProp, getBlockStateRawProp, setBlockStateProp,
    cycleBlockStateProp, hasBlockStateProp, packBlockState, unpackBlockState,
    formatBlockStateString, getTransformMeta, getBlockLightEmissionForState,
    getRawBlockId, getRawLocalState, packRawBlock, getGlobalStatePaletteStats
} from './blockstate.js';
import {
    BLOCK_CONFIG, BLOCK_TYPES, SHARED_SKY_UNIFORM, SHARED_BRIGHTNESS_UNIFORM,
    onBlockRegistered, registerCustomBlock, registerGeometryBuilder, registerPlacementRule, registerSupportRule,
    getBlockMaterials, getBlockMaterialsForState, getBlockConfiguration, getBlockGeometry,
    getCollisionBoxes, getCollisionBoxesReadOnly, getSelectionBoxesReadOnly,
    isRedstoneComponent,
    calculatePlacementMeta, canPlaceBlockAt, isSupportDependentBlock,
    getLogRotationMatrixReadOnly, applyRotationToCollisionBox, getCustomGeometryMatrix,
    idToKey, keyToId, loadBlockAssets
} from './blocks.js';
import { createRedstoneEngine } from './redstone_engine.js';
import { createFluidEngine } from './fluid_engine.js';
import { createFlameEngine } from './flame_engine.js';
import { createTextureAnimator } from './blocks/texture_animator.js';

import { createPlayerData, GAME_MODES } from './entities/player_data.js';
import { createEntityManager } from './entities/entity_manager.js';
import { createFallingBlockManager } from './entities/falling_block_manager.js';
import { createItemEntityManager } from './entities/item_entity_manager.js';
import { MOB_TYPES, getMobDefinition } from './entities/mob_registry.js';

import { createBlockEntityManager } from './blocks/block_entity.js';
import { createPistonAnimator } from './blocks/piston_animator.js';
import { createChestAnimator } from './blocks/chest_animator.js';
import { createMiningOverlay } from './blocks/mining_overlay.js';
import { PistonEngine, registerPistonAnimator } from './blocks/definitions/pistons.js';
import { createLootTableEngine } from './world/loot_table_engine.js';
import { createRecipeEngine } from './world/recipe_engine.js';

import { createContainerUI } from './ui/container_ui.js';
import { createInventoryUI } from './ui/inventory_ui.js';
import { createFirstPersonHand } from './ui/first_person_hand.js';

import {
    createMinecraftBreakParticles,
    spawnBlockCrackParticle,
    spawnBlockSprintParticle,
    spawnEffectParticle,
    updateBlockParticles
} from './particles.js';
import { setMinecraftSky, loadCloudTexture, updateCloudGrid, updateCloudTiles, updateCloudOpacity, adjustCloudLayerDepth, setCloudsEnabled } from './cloudsky.js';

import { BIOME_CONFIG, BIOME_COUNT } from './biomes/biomes.js';
import { createBeta18TerrainEngine } from './world/beta18_terrain.js';

import { Features } from './features.js';
import { FeatureRules } from './feature_rules.js';

import {
    generateWorldUid,
    saveWorldData,
    loadWorldData,
    listWorlds,
    renameWorld,
    deleteWorld
} from './world/save_manager.js';

import { TICKS_PER_DAY, getSkyLightFactor, getGameClock, createSkySystem } from './world/sky_system.js';
import { createLightingEngine, LIGHT_LEVEL_FACTORS, applyJavaGamma } from './world/lighting_engine.js';
import { SHARED_GAMMA_UNIFORM } from './blocks/materials.js';
import {
    createChunkMesher,
    NEIGHBOR_BIT_PX, NEIGHBOR_BIT_NX, NEIGHBOR_BIT_PZ, NEIGHBOR_BIT_NZ
} from './world/chunk_mesher.js';
import { createOcclusionCuller } from './world/occlusion_culler.js';
import { createInputController, addChatMessage } from './core/input_controller.js';
import { createSettingsManager } from './core/settings_manager.js';
import {
    createPhysicsEngine,
    COLLISION_MARGIN, PLAYER_RADIUS, PLAYER_HEIGHT, SNEAK_HEIGHT
} from './core/physics_engine.js';

// ======================================================
// 【ブロック属性 高速ルックアップテーブル一元管理】(MAX_BLOCK_IDS = 1024)
// ======================================================
const MAX_BLOCK_IDS = 1024;
const _isOpaqueBlock = new Uint8Array(MAX_BLOCK_IDS);
const _isRedstoneConductive = new Uint8Array(MAX_BLOCK_IDS);
const _blockConfigFastArray = new Array(MAX_BLOCK_IDS).fill(null);
const _blockMaterialsFastArray = new Array(MAX_BLOCK_IDS).fill(null);
const _isTransparentBlock = new Uint8Array(MAX_BLOCK_IDS);
const _isCustomGeometryBlock = new Uint8Array(MAX_BLOCK_IDS);
const _isGreedyCubeBlock = new Uint8Array(MAX_BLOCK_IDS);
const _cullSameBlock = new Uint8Array(MAX_BLOCK_IDS);
const _isLogBlock = new Uint8Array(MAX_BLOCK_IDS);
const _isLeavesBlock = new Uint8Array(MAX_BLOCK_IDS);
const _blockLightOpacity = new Uint8Array(MAX_BLOCK_IDS);
const _blockMayEmitLight = new Uint8Array(MAX_BLOCK_IDS);

function _syncBlockFastEntry(id, cfg) {
    if (id < 0 || id >= MAX_BLOCK_IDS) return;
    _blockConfigFastArray[id] = cfg;
    _blockMaterialsFastArray[id] = null;
    if (!cfg) {
        _isLeavesBlock[id] = 0;
        _blockLightOpacity[id] = 0;
        _blockMayEmitLight[id] = 0;
        return;
    }

    _isOpaqueBlock[id] = cfg.isOpaqueCube ? 1 : 0;
    _isRedstoneConductive[id] = cfg.redstoneConductive ? 1 : 0;
    _isTransparentBlock[id] = cfg.transparent ? 1 : 0;
    _cullSameBlock[id] = cfg.cullAdjacentFaces === true ? 1 : 0;
    _isLogBlock[id] = cfg.isLog === true ? 1 : 0;
    _isLeavesBlock[id] = (cfg.geometryType === 'leaves') ? 1 : 0;
    _blockLightOpacity[id] = (id === 0)
        ? 0
        : (!cfg.transparent ? 15 : (cfg.lightOpacity !== undefined ? cfg.lightOpacity : 1));
    _blockMayEmitLight[id] = (
        id !== 0 && (
            (cfg.lightLevel > 0) ||
            cfg.isLightSource === true ||
            cfg.hasStateMaterials === true ||
            !!cfg.stateVariants ||
            !!cfg.resolveStateVisual
        )
    ) ? 1 : 0;

    const isCubeLike = !cfg.customGeometry && (cfg.geometryType === 'cube' || cfg.geometryType === 'leaves');
    _isGreedyCubeBlock[id] = (id !== BLOCK_TYPES.SKY && isCubeLike) ? 1 : 0;
    _isCustomGeometryBlock[id] = (id !== BLOCK_TYPES.SKY && !isCubeLike && cfg.geometryType !== 'none') ? 1 : 0;
}

for (let id = 0; id < MAX_BLOCK_IDS; id++) {
    const cfg = getBlockConfiguration(id);
    if (cfg) _syncBlockFastEntry(id, cfg);
}

/* ======================================================
   【修正版・高精度ノイズ関数群】
   ====================================================== */

const p = new Uint8Array(512);
let currentSeed = 0;
// シードごとに導出する独立ノイズ空間オフセット（周期256衝突による気候相関を防止）
const _seedNoiseOffsets = {
    tempX: 13.7, tempZ: 47.3,
    humX: 91.1, humZ: 157.9,
    contX: 211.3, contZ: 73.9,
    rivX: 181.7, rivZ: 29.3
};

function applySeed(seedInput) {
    if (typeof seedInput === 'number') {
        // すでに数値（セーブデータからのロードなど）なら、そのままシードとして使う
        currentSeed = seedInput >>> 0;
    } else {
        // 文字列（新規入力）なら、ハッシュ化して数値に変換する
        let h = 2166136261 >>> 0;
        const str = (seedInput ?? Math.random()).toString();
        const len = str.length;
        for (let i = 0; i < len; i++) {
            h = Math.imul(h ^ str.charCodeAt(i), 16777619);
        }
        currentSeed = h >>> 0;
    }

    let s = currentSeed;
    const nextRand = () => {
        s |= 0; s = s + 0x6D2B79F5 | 0;
        let t = Math.imul(s ^ s >>> 15, 1 | s);
        t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
        return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };

    const base = new Uint8Array(256);
    for (let i = 0; i < 256; i++) base[i] = i;
    for (let i = 255; i > 0; i--) {
        const j = (nextRand() * (i + 1)) | 0;
        [base[i], base[j]] = [base[j], base[i]];
    }
    for (let i = 0; i < 256; i++) {
        p[i] = p[i + 256] = base[i];
    }

    // 気候・大陸度・河川それぞれの独立サンプリング座標オフセットをシードから生成
    _seedNoiseOffsets.tempX = nextRand() * 256;
    _seedNoiseOffsets.tempZ = nextRand() * 256;
    _seedNoiseOffsets.humX = nextRand() * 256;
    _seedNoiseOffsets.humZ = nextRand() * 256;
    _seedNoiseOffsets.contX = nextRand() * 256;
    _seedNoiseOffsets.contZ = nextRand() * 256;
    _seedNoiseOffsets.rivX = nextRand() * 256;
    _seedNoiseOffsets.rivZ = nextRand() * 256;

    Beta18Terrain.setSeed(currentSeed);
    terrainHeightCache.clear();
    return currentSeed;
}

/* --- パーリンノイズ計算用ヘルパー --- */

const fade = t => {
    const t3 = t * t * t;
    return t3 * (t * (t * 6 - 15) + 10);
};
const lerp = (a, b, t) => a + t * (b - a);

// 2D勾配：ビット演算を整理して方向の偏りを防ぐ
const grad2D = (hash, x, y) => {
    const v = (hash & 1) === 0 ? x : y;
    const u = (hash & 2) === 0 ? y : x;
    return (((hash & 4) === 0 ? -v : v) + ((hash & 8) === 0 ? -2.0 * u : 2.0 * u));
};

const perlinNoise2D = (x, y) => {
    // 0・負の整数境界でも正確に床関数と一致する高速座標取得
    const xi = x >= 0 ? (x | 0) : (x === (x | 0) ? (x | 0) : (x | 0) - 1);
    const yi = y >= 0 ? (y | 0) : (y === (y | 0) ? (y | 0) : (y | 0) - 1);

    let X = xi & 255;
    let Y = yi & 255;

    let xf = x - xi;
    let yf = y - yi;

    const u = fade(xf);
    const v = fade(yf);

    // ハッシュの参照を安定させる
    const aa = p[p[X] + Y];
    const ab = p[p[X] + Y + 1];
    const ba = p[p[X + 1] + Y];
    const bb = p[p[X + 1] + Y + 1];

    return lerp(
        lerp(grad2D(aa, xf, yf), grad2D(ba, xf - 1, yf), u),
        lerp(grad2D(ab, xf, yf - 1), grad2D(bb, xf - 1, yf - 1), u),
        v
    );
};

/**
 * 複数のオクターブを重ねるフラクタルパーリンノイズ
 */
/* ======================================================
   【極限最適化】フラクタルノイズ生成 (JIT・浮動小数点最適化済)
   ====================================================== */

function fractalNoise2D(x, z, octaves = 4, persistence = 0.5) {
    const nOct = octaves | 0;
    let total = 0.0;
    let amp = 1.0;
    let f = 1.0;
    let maxA = 0.0;

    for (let i = 0; i < nOct; i++) {
        // インライン展開に近い形で記述し、JIT最適化を助ける
        total += perlinNoise2D(x * f, z * f) * amp;
        maxA += amp;
        amp *= persistence;
        f *= 2.0;
    }
    return total / maxA;
}

// 3D用の勾配関数
const grad3D = (hash, x, y, z) => {
    const h = hash & 15;
    const u = h < 8 ? x : y;
    const v = h < 4 ? y : (h === 12 || h === 14 ? x : z);
    return ((h & 1) === 0 ? u : -u) + ((h & 2) === 0 ? v : -v);
};

// 3Dパーリンノイズ
const perlinNoise3D = (x, y, z) => {
    // Math.floorを排除し、負の数に対応しつつ超高速化
    // (値が丁度整数の場合の境界バグも防ぐ安全な実装)
    const xi = x >= 0 ? x | 0 : (x === (x | 0) ? x | 0 : (x | 0) - 1);
    const yi = y >= 0 ? y | 0 : (y === (y | 0) ? y | 0 : (y | 0) - 1);
    const zi = z >= 0 ? z | 0 : (z === (z | 0) ? z | 0 : (z | 0) - 1);

    // 0-255の範囲に収める
    const X = xi & 255;
    const Y = yi & 255;
    const Z = zi & 255;

    const xf = x - xi;
    const yf = y - yi;
    const zf = z - zi;

    const u = fade(xf);
    const v = fade(yf);
    const w = fade(zf);

    // 勾配計算用の差分
    const xf1 = xf - 1;
    const yf1 = yf - 1;
    const zf1 = zf - 1;

    // ハッシュ値の取得（境界外アクセスを確実に防ぐ）
    const A = (p[X] + Y) & 255;
    const AA = (p[A] + Z) & 255;
    const AB = (p[A + 1] + Z) & 255;
    const B = (p[X + 1] + Y) & 255;
    const BA = (p[B] + Z) & 255;
    const BB = (p[B + 1] + Z) & 255;

    // 補間（lerp）
    // grad3D(p[idx], ...) をそのまま呼ぶより、
    // ここで p[AA] などの値を直接渡すと関数の再帰的なルックアップが減ります
    return lerp(
        lerp(
            lerp(grad3D(p[AA], xf, yf, zf), grad3D(p[BA], xf1, yf, zf), u),
            lerp(grad3D(p[AB], xf, yf1, zf), grad3D(p[BB], xf1, yf1, zf), u),
            v
        ),
        lerp(
            lerp(grad3D(p[AA + 1], xf, yf, zf1), grad3D(p[BA + 1], xf1, yf, zf1), u),
            lerp(grad3D(p[AB + 1], xf, yf1, zf1), grad3D(p[BB + 1], xf1, yf1, zf1), u),
            v
        ),
        w
    );
};


/* ======================================================
   【定数・グローバル変数】
   ====================================================== */

let globalBrightnessMultiplier = 1.0;
let gameTime = 0;
const TIME_SPEED = 1.0;

/* ======================================================
   【新・チャンク保存管理システム (クラスなし版) - 極限最適化版】
   ====================================================== */
// --- バイオームブレンディング用定数（事前計算） ---
const BLEND_RADIUS = 4; // 9x9 広域スムージングでバイオーム境界の断崖を解消
const BLEND_SPAN = BLEND_RADIUS * 2 + 1;
const BLEND_WEIGHTS = new Float32Array(BLEND_SPAN * BLEND_SPAN);
for (let dx = -BLEND_RADIUS; dx <= BLEND_RADIUS; dx++) {
    for (let dz = -BLEND_RADIUS; dz <= BLEND_RADIUS; dz++) {
        const idx = (dx + BLEND_RADIUS) * BLEND_SPAN + (dz + BLEND_RADIUS);
        // 滑らかなガウス風減衰重み
        BLEND_WEIGHTS[idx] = 1.0 / (1.0 + 0.35 * (dx * dx + dz * dz));
    }
}

const TOTAL_WEIGHT = BLEND_WEIGHTS.reduce((a, b) => a + b, 0);
const INV_TOTAL_WEIGHT = 1.0 / TOTAL_WEIGHT;

function _clamp01(v) {
    return v < 0 ? 0 : (v > 1 ? 1 : v);
}

function _smoothstep(edge0, edge1, x) {
    const t = _clamp01((x - edge0) / (edge1 - edge0));
    return t * t * (3 - 2 * t);
}

/**
 * Minecraft Beta 1.8 準拠 GenLayer バイオーム＆高度算出
 */
const Beta18Terrain = createBeta18TerrainEngine();

const _getBiomeAt = (wx, wz) => {
    const bId = Beta18Terrain.getBiomeIdAt(wx, wz);
    return BIOME_CONFIG[bId] || BIOME_CONFIG[0];
};

export function getBiomeTintColorAt(wx, wz, tintType = "grass") {
    const b = _getBiomeAt(Math.floor(wx), Math.floor(wz));
    if (tintType === "water") {
        return (b && b.waterColor !== undefined) ? b.waterColor : 0x3F76E4;
    }
    if (tintType === "foliage") {
        return (b && b.foliageColor !== undefined) ? b.foliageColor : 0x77AB2F;
    }
    return (b && b.grassColor !== undefined) ? b.grassColor : 0x91BD59;
}

const _getRawHeightAt = (wx, wz) => {
    return Beta18Terrain.getApproxHeightAt(wx, wz, BIOME_CONFIG);
};

const chunkEditVersions = new Map();     // プレイヤー編集・Tick更新ごとのバージョン（Worker再構築の巻き戻り防止）
const _decoTouchedNeighbors = new Set(); // applyDecorations 中に越境書き込みされた隣接チャンクの一括集約用

function bumpChunkEditVersion(key) {
    chunkEditVersions.set(key, ((chunkEditVersions.get(key) || 0) + 1) | 0);
}

export const ChunkSaveManager = {
    modifiedChunks: new Map(),
    workerBaseCache: new Map(),    // Web Worker で事前生成した未装飾ベース地形の一時待機キャッシュ（回路・保存対象から完全隔離）
    playerModifiedKeys: new Set(), // プレイヤー編集済み・セーブ読込済みチャンク（自動回収から保護・永続保存対象）
    dirtySaveKeys: new Set(),      // 前回セーブ以降に新たに編集されたチャンク（高速差分セーブ対象）
    decoratedChunks: new Set(),    // applyDecorations 完了済みチャンク
    chunkUpdateInfo: new Map(),

    // 共有バッファ (メモリ再確保を防止)
    _sharedSurfaceHeights: new Int32Array(256),
    _sharedHeightMap: new Int32Array(256),
    _sharedBiomeMap: new Uint8Array(256), // オブジェクトではなくIDを格納
    _sharedPaddedBiomeMap: new Uint8Array(484),      // バイオームオブジェクト用
    _sharedPaddedHeightNoiseMap: new Float32Array(484), // 事前計算済み高さノイズ用
    _sharedDataBuffer: new Uint16Array(65536),

    getBlockIndex: function (lx, ly, lz) {
        return (ly | (lz << 8) | (lx << 12)) >>> 0;
    },

    setBlock: function (cx, cz, lx, ly, lz, blockType) {
        // 1. 垂直方向の境界チェック
        const yInt = ly | 0;
        if (yInt < 0 || yInt >= CHUNK_HEIGHT) return;

        // 2. ローカル座標が 0〜15 の範囲外で渡されても対象チャンクへ正規化
        const xRaw = lx | 0;
        const zRaw = lz | 0;
        const normCx = (cx | 0) + (xRaw >> 4);
        const normCz = (cz | 0) + (zRaw >> 4);
        const lxInt = xRaw & 15;
        const lzInt = zRaw & 15;

        // 3. キーの生成とデータ取得
        const key = encodeChunkKey(normCx, normCz);
        let dataArray = this.modifiedChunks.get(key);

        // 4. データの初期化（必要な場合のみ）＋読み取りキャッシュ無効化
        if (dataArray === undefined || !this.decoratedChunks.has(key)) {
            dataArray = this.captureBaseChunkData(normCx, normCz);
            this.modifiedChunks.set(key, dataArray);
            invalidateVoxelReadCache(key);
        }

        // 5. ブロック配置 ＋ プレイヤー編集チャンクおよび未保存差分として登録
        dataArray[this.getBlockIndex(lxInt, yInt, lzInt)] = blockType & 0xFFFF;
        bumpChunkEditVersion(key);
        this.playerModifiedKeys.add(key);
        this.dirtySaveKeys.add(key);

        // 6. 更新フラグを立てる（自チャンク）
        this._markByKey(key, yInt);

        // 7. チャンク境界の隣接更新（辺・角を厳密にマーク）
        const touchNegX = (lxInt === 0);
        const touchPosX = (lxInt === 15);
        const touchNegZ = (lzInt === 0);
        const touchPosZ = (lzInt === 15);

        if (touchNegX) {
            this._markByKey(encodeChunkKey(normCx - 1, normCz), yInt);
        } else if (touchPosX) {
            this._markByKey(encodeChunkKey(normCx + 1, normCz), yInt);
        }

        if (touchNegZ) {
            this._markByKey(encodeChunkKey(normCx, normCz - 1), yInt);
        } else if (touchPosZ) {
            this._markByKey(encodeChunkKey(normCx, normCz + 1), yInt);
        }

        // X・Z両端に同時接触している場合のみ斜め角チャンクをマーク
        if (touchNegX && touchNegZ) {
            this._markByKey(encodeChunkKey(normCx - 1, normCz - 1), yInt);
        } else if (touchNegX && touchPosZ) {
            this._markByKey(encodeChunkKey(normCx - 1, normCz + 1), yInt);
        } else if (touchPosX && touchNegZ) {
            this._markByKey(encodeChunkKey(normCx + 1, normCz - 1), yInt);
        } else if (touchPosX && touchPosZ) {
            this._markByKey(encodeChunkKey(normCx + 1, normCz + 1), yInt);
        }
    },

    _markByKey: function (key, ly) {
        let info = this.chunkUpdateInfo.get(key);
        if (info === undefined) {
            this.chunkUpdateInfo.set(key, {
                maxModifiedY: ly,
                minModifiedY: ly,
                needsRebuild: true
            });
        } else {
            if (ly > info.maxModifiedY) info.maxModifiedY = ly;
            else if (ly < info.minModifiedY) info.minModifiedY = ly;
            info.needsRebuild = true;
        }
    },

    _markChunkForUpdate: function (cx, cz, ly) {
        this._markByKey(encodeChunkKey(cx, cz), ly);
    },

    getBlock: function (cx, cz, lx, ly, lz) {
        if (ly < 0 || ly >= CHUNK_HEIGHT) return null;
        const dataArray = this.modifiedChunks.get(encodeChunkKey(cx, cz));
        if (!dataArray) return null;

        const idx = ((ly | 0) + ((lz | 0) << 8) + ((lx | 0) << 12)) >>> 0;
        return dataArray[idx];
    },

    // 1. Beta 1.8 準拠 3D密度地形の生成（terrain_worker.js と100%共有）
    generateBaseTerrain: function (cx, cz) {
        return Beta18Terrain.generateChunkBaseTerrain(
            cx,
            cz,
            this._sharedDataBuffer,
            SEA_LEVEL,
            BLOCK_TYPES,
            BIOME_CONFIG
        );
    },

    // 1. ベース地形（デコレーション無し）のみを安全に確保・取得する
    getOrCreateBaseTerrain: function (cx, cz) {
        const key = encodeChunkKey(cx, cz);
        let dataArray = this.modifiedChunks.get(key);
        if (dataArray === undefined) {
            const prebuilt = this.workerBaseCache.get(key);
            if (prebuilt !== undefined) {
                this.workerBaseCache.delete(key);
                dataArray = prebuilt;
            } else {
                const data = this.generateBaseTerrain(cx, cz);
                dataArray = new Uint16Array(data);
            }
            this.modifiedChunks.set(key, dataArray);
        }
        return dataArray;
    },

    // 2. ワールド座標系でブロックを配置（木・構造物と草花の上書き権限を分離しロード順非依存を実現）
    setBlockWorldDecoration: function (wx, wy, wz, blockId, allowOverwrite, allowLeafOverwrite = true) {
        if (wy < 0 || wy >= CHUNK_HEIGHT) return;
        const cx = wx >> 4;
        const cz = wz >> 4;
        const key = encodeChunkKey(cx, cz);
        // プレイヤー編集済み・セーブ読込済みチャンクには他チャンクからの木・草花を絶対に上書きさせない
        if (this.playerModifiedKeys.has(key)) return;

        const lx = wx & 15;
        const lz = wz & 15;

        const dataArray = this.getOrCreateBaseTerrain(cx, cz);
        const idx = (wy | (lz << 8) | (lx << 12)) | 0;
        const oldRaw = dataArray[idx];
        const currentId = getRawBlockId(oldRaw);

        const SKY = BLOCK_TYPES.SKY;
        const isLeaf = (currentId === BLOCK_TYPES.LEAVES_OAK || currentId === BLOCK_TYPES.LEAVES_BIRCH);

        if (
            currentId === SKY ||
            (allowLeafOverwrite && isLeaf) ||
            allowOverwrite
        ) {
            const packed = blockId & 0xFFFF;
            if (oldRaw === packed) return;
            dataArray[idx] = packed;
            this._markChunkForUpdate(cx, cz, wy);

            // 葉1ブロックごとの同期ライトBFSを廃止し、越境先の既ロード/ライト済チャンクだけを集約して後で1回だけ非同期更新する
            if (chunkLightCache.has(key) || loadedChunks.has(key)) {
                _decoTouchedNeighbors.add(key);
            }
        }
    },

    // 3. ワールド座標系で正確なブロックを取得（空中生成の防止）
    getBlockWorldDecoration: function (wx, wy, wz) {
        if (wy < 0 || wy >= CHUNK_HEIGHT) return BLOCK_TYPES.SKY;
        const cx = wx >> 4;
        const cz = wz >> 4;
        const lx = wx & 15;
        const lz = wz & 15;

        const dataArray = this.getOrCreateBaseTerrain(cx, cz);
        const idx = (wy | (lz << 8) | (lx << 12)) | 0;
        return getRawBlockId(dataArray[idx]);
    },

    // 4. デコレーション適用処理（高速地表探索・葉保護・決定論的乱数）
    applyDecorations: function (cx, cz) {
        const baseX = (cx << 4) | 0;
        const baseZ = (cz << 4) | 0;
        const seaLevel = SEA_LEVEL | 0;
        const selfKey = encodeChunkKey(cx, cz);
        _decoTouchedNeighbors.clear();

        const centerData = this.getOrCreateBaseTerrain(cx, cz);

        const sampleBiome = _getBiomeAt(baseX + 8, baseZ + 8);
        const biomeRuleConfig = FeatureRules[sampleBiome.id] ?? FeatureRules[sampleBiome.name] ?? FeatureRules['Default'];

        const attempts = biomeRuleConfig.attempts;
        const rules = biomeRuleConfig.rules;
        if (attempts === 0 || rules.length === 0) return;

        const getBlockWorld = (wx, wy, wz) => this.getBlockWorldDecoration(wx, wy, wz);
        // 木・構造物は葉っぱの上書きを許可、草花はSKYのみ配置（隣接チャンクの葉を突き破る非決定性を防止）
        const setBlockStructure = (wx, wy, wz, bid, ow) => this.setBlockWorldDecoration(wx, wy, wz, bid, ow, true);
        const setBlockPlant = (wx, wy, wz, bid, ow) => this.setBlockWorldDecoration(wx, wy, wz, bid, ow, false);

        const {
            SKY, WATER, LAVA, LEAVES_OAK, LOG_OAK, LEAVES_BIRCH, LOG_BIRCH,
            MUSHROOM_BLOCK_RED, MUSHROOM_BLOCK_BROWN, MUSHROOM_STEM,
            TALLGRASS, FLOWER, FLOWER_ROSE, MUSHROOM_RED, MUSHROOM_BROWN, DEADBUSH, CACTUS,
            SUGAR_CANE, VINE
        } = BLOCK_TYPES;

        for (let i = 0; i < attempts; i = (i + 1) | 0) {
            let h = Math.imul(baseX ^ (baseZ << 16), 16777619);
            h = Math.imul(h ^ (currentSeed + i), 16777619);
            h = (h ^ (h >>> 16)) >>> 0;

            const lx = ((h & 0xFFFF) * 16) >> 16;
            const lz = (((h >>> 16) & 0xFFFF) * 16) >> 16;
            const worldX = baseX + lx;
            const worldZ = baseZ + lz;

            let rnd = ((Math.imul(h, 31) >>> 0) / 4294967296);

            // 自チャンク配列を直接走査して真の地面Yを高速特定（海面と同じ高さ y=seaLevel の陸地も含め、水面は即打ち切り）
            const colBase = (lz << 8) | (lx << 12);
            let surfaceY = -1;
            for (let y = CHUNK_HEIGHT - 1; y >= seaLevel; y--) {
                const block = getRawBlockId(centerData[colBase | y]);
                if (block === SKY) continue;
                // 水・溶岩に当たったら海・川・池なのでその列はデコレーション対象外として即打ち切り
                if (block === WATER || block === LAVA) {
                    break;
                }
                if (
                    block !== LEAVES_OAK &&
                    block !== LOG_OAK &&
                    block !== LEAVES_BIRCH &&
                    block !== LOG_BIRCH &&
                    block !== MUSHROOM_BLOCK_RED &&
                    block !== MUSHROOM_BLOCK_BROWN &&
                    block !== MUSHROOM_STEM &&
                    block !== TALLGRASS &&
                    block !== FLOWER &&
                    block !== FLOWER_ROSE &&
                    block !== MUSHROOM_RED &&
                    block !== MUSHROOM_BROWN &&
                    block !== DEADBUSH &&
                    block !== CACTUS &&
                    block !== SUGAR_CANE &&
                    block !== VINE
                ) {
                    surfaceY = y + 1;
                    break;
                }
            }

            if (surfaceY <= seaLevel || surfaceY >= CHUNK_HEIGHT) continue;

            for (let j = 0; j < rules.length; j = (j + 1) | 0) {
                const rule = rules[j];
                const chance = rule.chance;

                if (rnd < chance) {
                    const featureFunc = Features[rule.feature];
                    if (featureFunc) {
                        const setter = rule.isStructure ? setBlockStructure : setBlockPlant;
                        featureFunc(worldX, surfaceY, worldZ, setter, rnd / chance, getBlockWorld, worldX, worldZ);
                    }
                    break;
                }
                rnd -= chance;
                if (rnd < 0) break;
            }
        }

        // 越境した既ロード/ライト済の隣接チャンクをまとめて1回だけ非同期再計算へ回す
        if (_decoTouchedNeighbors.size > 0) {
            for (const nKey of _decoTouchedNeighbors) {
                if (nKey === selfKey) continue;
                const nVoxel = this.modifiedChunks.get(nKey);
                if (!nVoxel) continue;
                const ncx = nKey >> 16;
                const ncz = (nKey << 16) >> 16;

                if (chunkLightCache.has(nKey)) {
                    if (LightWorkerPool.isAvailable()) {
                        if (!LightWorkerPool.request(ncx, ncz, nVoxel, true)) {
                            pendingChunkUpdates.add(nKey);
                        }
                    } else {
                        generateChunkLightMap(nKey, nVoxel);
                        if (loadedChunks.has(nKey)) pendingChunkUpdates.add(nKey);
                    }
                } else if (loadedChunks.has(nKey)) {
                    pendingChunkUpdates.add(nKey);
                }
            }
            _decoTouchedNeighbors.clear();
        }
    },

    // 5. チャンクデータ取得の入り口を整理（デコレーション完了フラグで二重適用を防止）
    captureBaseChunkData: function (cx, cz) {
        const key = encodeChunkKey(cx, cz);
        const dataArray = this.getOrCreateBaseTerrain(cx, cz);

        if (!this.decoratedChunks.has(key)) {
            this.decoratedChunks.add(key);
            this.applyDecorations(cx, cz);
        }

        return dataArray;
    },

    clearUpdateFlag: function (cx, cz) {
        const key = encodeChunkKey(cx, cz);
        const info = this.chunkUpdateInfo.get(key);
        if (info) info.needsRebuild = false;
    }
};

/**
 * パネル系・フェンス系ブロックの接続マスクを取得する共通関数
 */
function getConnectionMask(x, y, z, targetGeometryType) {
    let mask = 0;
    const neighbors = [
        { dx: 0, dz: -1, bit: 3 }, // 北
        { dx: 0, dz: 1, bit: 2 }, // 南
        { dx: 1, dz: 0, bit: 1 }, // 東
        { dx: -1, dz: 0, bit: 0 }  // 西
    ];

    for (let i = 0; i < neighbors.length; i++) {
        const { dx, dz, bit } = neighbors[i];
        const neighborRaw = getVoxelAtWorld(x + dx, y, z + dz, true);
        const neighborId = getRawBlockId(neighborRaw);

        const cfg = getBlockConfiguration(neighborId);
        if (cfg) {
            const isTarget = cfg.geometryType === targetGeometryType;
            const isOpaque = _isOpaqueBlock[neighborId] === 1;
            const isDoubleSlab = (
                cfg.isSlab === true &&
                hasBlockStateProp(neighborId, "type") &&
                getBlockStateProp(neighborId, getRawLocalState(neighborRaw), "type") === "double"
            );

            if (isTarget || isOpaque || isDoubleSlab) {
                mask |= (1 << bit);
            }
        }
    }
    return mask;
}


const MAX_CACHE_SIZE = 15000;
const terrainHeightCache = new Map();

const SEA_LEVEL = 62;             // 本家マイクラの海面(Y=62)

const CHUNK_SIZE = 16;
const CHUNK_HEIGHT = 256;
const SECTION_HEIGHT = 16;
const SECTIONS_PER_CHUNK = CHUNK_HEIGHT >> 4; // 16 セクション (sy: 0..15)

let CHUNK_VISIBLE_DISTANCE = 6;

let flightMode = false;
let wasUnderwater = false;
let wasInLava = false;

let lastFpsTime = performance.now();
let frameCount = 0;
const fpsCounter = document.getElementById("fpsCounter");

const POOL_MAX = 1024;
const BEDROCK_LEVEL = 0;

// ----- スポーン位置の動的設定 -----
const spawnX = 0;
const spawnZ = 0;

// 起動前仮高度（実高度は applySeed 後の prewarmSpawnChunks で実ボクセルから確定）
const spawnY = SEA_LEVEL + 7;

// プレイヤーデータ
const player = {
    position: new THREE.Vector3(spawnX, spawnY, spawnZ),
    prevPosition: new THREE.Vector3(spawnX, spawnY, spawnZ),
    velocity: new THREE.Vector3(0, 0, 0),
    onGround: false,
    positionIsCenter: false,
    spawnFixed: false
};

const keys = {};
let jumpRequest = false;
let dashActive = false;
let sneakActive = false;
let yaw = 0, pitch = 0;

/* ======================================================
   【シーン・カメラ・レンダラー設定】
   ====================================================== */
// フォグの色を定義（Java Edition FogRenderer 準拠の線形フォグで遠景RD=32までクリアに描画）
const fogColor = 0x78A7FF;
export const scene = new THREE.Scene();
scene.fog = new THREE.Fog(fogColor, 72, 96);
setMinecraftSky(scene);

loadCloudTexture(() => {
    updateCloudGrid(scene, camera.position);
});

let baseCameraFov = 70;
let currentRenderFov = 70;
let viewBobbingEnabled = true;
let fovEffectsEnabled = true;
let highDpiEnabled = true;
let lookSensitivityScale = 1.0;

export const camera = new THREE.PerspectiveCamera(
    baseCameraFov,                          // 視野角（設定から変更・保存可能）
    window.innerWidth / window.innerHeight, // アスペクト比
    0.1,                                    // near
    2500                                    // far
);
camera.rotation.order = "YXZ";

const SkySystem = createSkySystem({
    scene,
    camera,
    getRenderer: () => renderer,
    getPlayer: () => player,
    getRenderDistance: () => CHUNK_VISIBLE_DISTANCE,
    getBiomeTemperature: () => {
        const b = _getBiomeAt(Math.floor(player.position.x), Math.floor(player.position.z));
        return (b && typeof b.temperature === "number") ? b.temperature : 0.8;
    },
    sharedSkyUniform: SHARED_SKY_UNIFORM
});

const PhysicsEngine = createPhysicsEngine({
    CHUNK_HEIGHT,
    BLOCK_TYPES,
    player,
    camera,
    keys,
    blockConfigFastArray: _blockConfigFastArray,
    getVoxelAtWorld,
    getChunkBlock: (cx, cz, lx, ly, lz) => ChunkSaveManager.getBlock(cx, cz, lx, ly, lz),
    getChunkCoord,
    getYaw: () => yaw,
    getSneakActive: () => sneakActive,
    getDashActive: () => dashActive,
    getFlightMode: () => flightMode,
    getWasUnderwater: () => wasUnderwater,
    getWasInLava: () => wasInLava,
    getJumpRequest: () => jumpRequest,
    setJumpRequest: (v) => { jumpRequest = v; }
});

const getCurrentPlayerHeight = PhysicsEngine.getCurrentPlayerHeight;
const getPlayerAABB = PhysicsEngine.getPlayerAABB;
const getPlayerAABBAt = PhysicsEngine.getPlayerAABB;
const checkAABBCollision = PhysicsEngine.checkAABBCollision;
const resolvePlayerCollision = PhysicsEngine.resolvePlayerCollision;
const updateNormalPhysics = PhysicsEngine.updateNormalPhysics;
const updateFlightPhysics = PhysicsEngine.updateFlightPhysics;
const updateOnGround = PhysicsEngine.updateOnGround;
const isPlayerEntireBodyInWater = PhysicsEngine.isPlayerEntireBodyInWater;
const isPlayerInLava = PhysicsEngine.isPlayerInLava;
const updateUnderwaterPhysics = PhysicsEngine.updateUnderwaterPhysics;
const updateLavaPhysics = PhysicsEngine.updateLavaPhysics;
const applyPostMovePhysics = PhysicsEngine.applyPostMovePhysics;
const raycastVoxel = PhysicsEngine.raycastVoxel;
const getTargetBlockByDDA = PhysicsEngine.getTargetBlockByDDA;

let renderer;
const MAX_RENDER_PIXEL_RATIO = 2;

function getTargetPixelRatio() {
    return highDpiEnabled ? Math.min(window.devicePixelRatio || 1, MAX_RENDER_PIXEL_RATIO) : 1;
}

function initCanvas() {
    // 1. レンダラーの生成（logarithmicDepthBuffer 廃止で GPU Early-Z 有効化 ＋ r128 シェーダー同期検査オフ）
    renderer = new THREE.WebGLRenderer({
        antialias: true,
        powerPreference: "high-performance",
        stencil: false
    });
    // three.js r128 最適化: 初回シェーダーコンパイル時の同期 gl.getProgramParameter ストールを回避
    renderer.debug.checkShaderErrors = false;
    renderer.setClearColor(fogColor);
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.setPixelRatio(getTargetPixelRatio());

    // 2. HTMLのbodyに Canvas を追加
    document.body.appendChild(renderer.domElement);

    // 3. 各種イベントの紐付け（生成直後に行う）

    // --- A. マウス・クリック・タッチ系 ---
    renderer.domElement.addEventListener("mousedown", InputController.onCanvasMouseDown, false);
    InputController.bindCanvasTouchControls();

    renderer.domElement.addEventListener("click", (e) => {
        if (isInventoryOpen || isContainerOpen || InputController.pointerLocked || InventoryUI.containsTarget(e.target)) return;
        if (e.target === renderer.domElement && !("ontouchstart" in window)) {
            renderer.domElement.requestPointerLock();
        }
    });

    renderer.domElement.addEventListener("contextmenu", (e) => e.preventDefault(), false);
    // 作業台・インベントリ・チェスト等のUIメニュー上で右クリックした際にブラウザ標準メニューが出るのを防止
    window.addEventListener("contextmenu", (e) => {
        const tag = e.target && e.target.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
        e.preventDefault();
    }, false);

    // --- C. ズーム・ピンチ防止 ---
    renderer.domElement.addEventListener('wheel', e => {
        if (e.ctrlKey) e.preventDefault();
    }, { passive: false });

    renderer.domElement.addEventListener('touchmove', e => {
        if (e.touches.length > 1) e.preventDefault();
    }, { passive: false });
}
let targetCamPos = player.position.clone().add(new THREE.Vector3(0, getCurrentPlayerHeight(), 0));
camera.position.copy(targetCamPos);
// （全ブロック・雲・天体・パーティクルは自前ライトマップ＋MeshBasicMaterialで描画するため、未使用の Three.js ライトを撤去）

// 初期化部分 (script.js の上の方)
const selectionGroup = new THREE.Group();
scene.add(selectionGroup);


/* ======================================================
   【衝突判定キャッシュ（particles.js 互換）＆選択枠用 Box3 プール】
   ====================================================== */
export const blockCollisionBoxCache = new Map();
const pooledBoxArray = [];

// particles.js 互換のため初期化時にカスタム形状ボックスを事前登録
for (const cfg of Object.values(BLOCK_CONFIG)) {
    if (cfg.collision !== false && cfg.geometryType && cfg.geometryType !== "cube" && cfg.geometryType !== "none") {
        blockCollisionBoxCache.set(cfg.id, getCollisionBoxesReadOnly(cfg.geometryType, 0));
    }
}

function getPooledBox() {
    return pooledBoxArray.length ? pooledBoxArray.pop() : new THREE.Box3();
}

function releasePooledBox(b) {
    if (!b) return;
    b.makeEmpty();
    if (pooledBoxArray.length < POOL_MAX) pooledBoxArray.push(b);
}

function getTerrainHeight(worldX, worldZ) {
    const xInt = worldX | 0;
    const zInt = worldZ | 0;

    // --- 1. 高速キャッシュルックアップ ---
    // 0xFFFFパッキングは±32767の範囲で有効。広大な世界なら `${xInt},${zInt}` 等を検討。
    const key = ((xInt & 0xFFFF) << 16) | (zInt & 0xFFFF);
    const cached = terrainHeightCache.get(key);
    if (cached !== undefined) return cached;

    // --- 2. 統一ロジックによる計算 (重要) ---
    const result = _getRawHeightAt(xInt, zInt) | 0;

    // --- 3. キャッシュ管理 (GCスパイク対策維持) ---
    if (terrainHeightCache.size >= MAX_CACHE_SIZE) {
        const iter = terrainHeightCache.keys();
        for (let i = 0; i < 500; i = (i + 1) | 0) {
            const k = iter.next().value;
            if (k === undefined) break;
            terrainHeightCache.delete(k);
        }
    }

    terrainHeightCache.set(key, result);
    return result;
}

function getVoxelHash(x, y, z) {
    return encodeWorldBlockKey(x | 0, y | 0, z | 0);
}

// --- 関数の外側に配置 (読み取りキャッシュ用：1チャンク128KBのため上限64件=最大8MBに厳格制限) ---
const MAX_READONLY_CHUNK_CACHE = 64;
const chunkReadOnlyCache = new Map();
let _vC0_key = null, _vC0_data = null;
let _vC1_key = null, _vC1_data = null;

function invalidateVoxelReadCache(chunkKey) {
    if (_vC0_key === chunkKey) {
        _vC0_key = null;
        _vC0_data = null;
    }
    if (_vC1_key === chunkKey) {
        _vC1_key = null;
        _vC1_data = null;
    }
    chunkReadOnlyCache.delete(chunkKey);
}

/**
 * ワールド座標からブロックデータを取得する (超高速・データ完全保持・二重キャッシュ防止版)
 * @param {number} x, y, z - ワールド座標
 * @param {boolean} isRaw - true: メタデータ込み(16bit), false: IDのみ(12bit)
 */
export function getVoxelAtWorld(x, y, z, isRaw = false) {
    const fy = y | 0;
    if (fy & ~255) return 0;

    const fx = x | 0;
    const fz = z | 0;
    const chunkKey = encodeChunkKey(fx >> 4, fz >> 4);

    let data = null;

    if (chunkKey === _vC0_key) {
        data = _vC0_data;
    } else if (chunkKey === _vC1_key) {
        data = _vC1_data;
        _vC1_key = _vC0_key; _vC1_data = _vC0_data;
        _vC0_key = chunkKey; _vC0_data = data;
    } else {
        data = ChunkSaveManager.modifiedChunks.get(chunkKey) || chunkReadOnlyCache.get(chunkKey);

        if (!data) {
            data = ChunkSaveManager.captureBaseChunkData(fx >> 4, fz >> 4);
            if (!data) return 0;

            // modifiedChunks に未登録の配列のみ読み取りキャッシュへ格納し二重保持を防止
            if (!ChunkSaveManager.modifiedChunks.has(chunkKey)) {
                chunkReadOnlyCache.set(chunkKey, data);
                if (chunkReadOnlyCache.size > MAX_READONLY_CHUNK_CACHE) {
                    const firstKey = chunkReadOnlyCache.keys().next().value;
                    chunkReadOnlyCache.delete(firstKey);
                }
            }
        }

        _vC1_key = _vC0_key; _vC1_data = _vC0_data;
        _vC0_key = chunkKey; _vC0_data = data;
    }

    const idx = (fy | ((fz & 0xF) << 8) | ((fx & 0xF) << 12)) | 0;
    const val = data[idx] | 0;
    return isRaw ? val : getRawBlockId(val);
}

// 定数は関数外で完全に固定（JITによるインライン化を促進）
const CAVE_SCALE_XZ = 0.02;
const CAVE_SCALE_Y = 0.025;
const CAVE_THRESHOLD = 0.08;

// オフセットも事前に「加算済み」の状態で保持
const OFF_X = 1234 * CAVE_SCALE_XZ;
const OFF_Y = 5678 * CAVE_SCALE_Y;
const OFF_Z = 9101 * CAVE_SCALE_XZ;

/**
 * 最適化された洞窟判定
 */
function isCave(x, y, z, surfaceHeight, nx, ny, nz) {
    const depth = (surfaceHeight - y) | 0;
    if (depth <= 0) return false;

    // 深度に応じた閾値を先に算出（depth = 3, 4 で CAVE_THRESHOLD を超えるケースに対応）
    let currentThreshold = CAVE_THRESHOLD;
    if (depth < 5) {
        currentThreshold *= (depth * 0.16 + 0.6);
    }

    const n1 = perlinNoise3D(nx, ny, nz);
    // 正しい currentThreshold をベースに先行して高速に弾く
    if (n1 >= currentThreshold || n1 <= -currentThreshold) {
        return false;
    }

    // 2つ目のノイズ計算
    // abs(n1) を再利用して、n2が満たすべき「残り余力」を算出
    const absN1 = n1 < 0 ? -n1 : n1;
    const remaining = currentThreshold - absN1;

    const n2 = perlinNoise3D(nx + OFF_X, ny + OFF_Y, nz + OFF_Z);

    // 最終判定：abs(n2) < remaining
    return n2 < remaining && n2 > -remaining;
}

const _headOffsets = [
    [0, 0, 0], [0.2, 0, 0], [-0.2, 0, 0],
    [0, 0, 0.2], [0, 0, -0.2], [0, 0.1, 0], [0, -0.1, 0]
];

// 💡 改善：ブロックIDは0〜4095に収まるため、Mapではなく固定長配列で管理。GC発生をゼロにする
const _headCounts = new Int8Array(4096);
const _usedIds = []; // リセット用にアクセスしたIDだけを記録

function getPreciseHeadBlockType(headPos) {
    let maxCount = 0;
    let chosenID = BLOCK_TYPES.SKY;

    for (let i = 0; i < _headOffsets.length; i++) {
        const o = _headOffsets[i];
        const bx = Math.floor(headPos.x + o[0]);
        const by = Math.floor(headPos.y + o[1]);
        const bz = Math.floor(headPos.z + o[2]);
        // 💡 isRaw を false にして ID のみ (12bit) を取得する
        const id = getVoxelAtWorld(bx, by, bz, false);

        if (_headCounts[id] === 0) {
            _usedIds.push(id);
        }
        _headCounts[id]++;

        if (_headCounts[id] > maxCount) {
            maxCount = _headCounts[id];
            chosenID = id;
        }
    }

    // 💡 Map.clear() の代わりに、変更した箇所だけを 0 に戻す（超高速）
    for (let i = 0; i < _usedIds.length; i++) {
        _headCounts[_usedIds[i]] = 0;
    }
    _usedIds.length = 0;

    return chosenID;
}

// 関数の外で一度だけ取得（キャッシュ）
const _sharedHeadPos = new THREE.Vector3();
const _screenOverlayEl = document.getElementById("screenOverlayHtml");

function updateScreenOverlay() {
    const el = _screenOverlayEl; // キャッシュを使用
    if (PlayerData.data.gameMode === GAME_MODES.SPECTATOR) {
        if (el && el.style.display !== "none") {
            el.style.display = "none";
        }
        return;
    }

    const headY = player.position.y + getCurrentPlayerHeight() * 0.85;
    _sharedHeadPos.set(player.position.x, headY, player.position.z);

    const voxelID = getPreciseHeadBlockType(_sharedHeadPos);
    const config = getBlockConfiguration(voxelID);

    // --- 🟢 判定ロジック ---
    const sf = config?.screenFill;
    const isEnabled = typeof sf === 'object' ? sf.enabled !== false : !!sf;
    const texturePath = config?.textures ? (config.textures.top || config.textures.all || config.textures.side) : null;

    if (!isEnabled || !texturePath) {
        if (el.style.display !== "none") {
            el.style.display = "none";
        }
        return;
    }

    // --- 🟢 透明度の決定 ---
    let finalOpacity = "1.0";
    if (typeof sf === 'object' && sf.opacity !== undefined) {
        finalOpacity = sf.opacity.toString();
    } else if (voxelID === BLOCK_TYPES.WATER) {
        finalOpacity = "0.5";
    }

    // --- 🟢 反映（Dirty Checking） ---
    // 1. 透明度
    if (el._lastOpacity !== finalOpacity) {
        el.style.opacity = finalOpacity;
        el._lastOpacity = finalOpacity;
    }

    // 2. 背景画像／水中・溶岩フィルター
    if (voxelID === BLOCK_TYPES.WATER || config?.biomeTint === "water") {
        const wHex = getBiomeTintColorAt(player.position.x, player.position.z, "water");
        const bgColor = `#${wHex.toString(16).padStart(6, "0")}`;
        if (el._lastPath !== bgColor) {
            el.style.backgroundImage = "none";
            el.style.backgroundColor = bgColor;
            el._lastPath = bgColor;
        }
    } else if (voxelID === BLOCK_TYPES.LAVA) {
        const lavaFogColor = "#c83808";
        if (el._lastPath !== lavaFogColor) {
            el.style.backgroundImage = "none";
            el.style.backgroundColor = lavaFogColor;
            el._lastPath = lavaFogColor;
        }
    } else if (el._lastPath !== texturePath) {
        el.style.backgroundColor = "";
        el.style.backgroundImage = `url(${texturePath})`;
        el._lastPath = texturePath;
    }

    // 3. 表示状態
    if (el.style.display !== "block") {
        el.style.display = "block";
    }
}



function disposeMesh(mesh) {
    if (!mesh) return;

    // 1. 階層下の全オブジェクトを走査して VRAM リソースとクロージャ参照を完全解放
    mesh.traverse((obj) => {
        if (!obj.isMesh) return;

        if (obj.geometry) {
            obj.geometry.dispose();
            obj.geometry = null;
        }

        if (obj.material) {
            if (Array.isArray(obj.material)) {
                for (let i = 0; i < obj.material.length; i++) {
                    const mat = obj.material[i];
                    // 共有マテリアル(isShared: true)は絶対に破棄せず、一時クローン等のみ破棄
                    if (mat && !(mat.userData && mat.userData.isShared)) {
                        mat.dispose();
                    }
                }
            } else {
                const mat = obj.material;
                if (mat && !(mat.userData && mat.userData.isShared)) {
                    mat.dispose();
                }
            }
            obj.material = null;
        }

        if (obj.userData) {
            obj.userData.finalizeFade = null;
        }
    });

    // 2. シーングラフからの完全な取り除き
    while (mesh.children.length > 0) {
        mesh.remove(mesh.children[0]);
    }

    // 3. 親要素からの切り離し
    if (mesh.parent) {
        mesh.parent.remove(mesh);
    }
}

/**
 * チャンクの3段階距離判定（ロード半径 < 描画アンロード半径 < CPUデータ保持半径）
 */
function isChunkWithinRenderDistance(cx, cz, pCx, pCz) {
    const dist = CHUNK_VISIBLE_DISTANCE;
    if (dist <= 0) return cx === pCx && cz === pCz;
    const dx = cx - pCx;
    const dz = cz - pCz;
    const maxR = dist + 0.5;
    return (dx * dx + dz * dz) <= (maxR * maxR);
}

function isChunkWithinUnloadDistance(cx, cz, pCx, pCz) {
    const dist = CHUNK_VISIBLE_DISTANCE;
    if (dist <= 0) return cx === pCx && cz === pCz;
    const dx = cx - pCx;
    const dz = cz - pCz;
    // ヒステリシス(+1チャンク)により境界1歩往復での破棄・再生成スラッシングを根絶
    const maxR = dist + 1.5;
    return (dx * dx + dz * dz) <= (maxR * maxR);
}

function isChunkWithinDataRetainDistance(cx, cz, pCx, pCz) {
    const dist = CHUNK_VISIBLE_DISTANCE;
    const dx = cx - pCx;
    const dz = cz - pCz;
    // 描画アンロード範囲よりさらに外側にデータ保持マージンを確保（3x3境界参照を保証）
    const maxR = Math.max(dist + 3.0, 8.0);
    return (dx * dx + dz * dz) <= (maxR * maxR);
}

function finalizeChunkFadeImmediately(container) {
    if (!container || container.userData.fadedIn) return;
    container.userData.fadedIn = true;
    container.traverse(onMeshChildFinalize);
    for (let i = activeFadeTasks.length - 1; i >= 0; i--) {
        if (activeFadeTasks[i].object === container) {
            activeFadeTasks.splice(i, 1);
            break;
        }
    }
}

/**
 * 指定チャンク内の対象 16x16x16 セクション (syMask のビットが立っている層) のみを高速再構築する
 */
function refreshChunkSections(cx, cz, syMask) {
    const mask = syMask & 0xFFFF;
    if (mask === 0) return;

    const key = encodeChunkKey(cx, cz);
    const container = loadedChunks.get(key);

    const pCx = getChunkCoord(player.position.x);
    const pCz = getChunkCoord(player.position.z);
    if (!isChunkWithinUnloadDistance(cx, cz, pCx, pCz)) {
        if (container) unloadChunkByKey(key);
        return;
    }

    if (!container || !container.userData.sections || container.userData.mergedFar) {
        refreshChunkAt(cx, cz);
        return;
    }

    bumpChunkEditVersion(key);
    finalizeChunkFadeImmediately(container);

    let voxelData = ChunkSaveManager.modifiedChunks.get(key);
    let isNewChunk = false;
    if (!voxelData || !ChunkSaveManager.decoratedChunks.has(key)) {
        voxelData = ChunkSaveManager.captureBaseChunkData(cx, cz);
        isNewChunk = true;
    }

    let lightMap = chunkLightCache.get(key);
    if (!lightMap || isNewChunk) {
        lightMap = generateChunkLightMap(key, voxelData);
    }

    const prevMissingMask = container.userData.missingNeighborMask | 0;
    const nextMissingMask = populateChunkBoundaryView(cx, cz, voxelData, lightMap);
    // 全16セクション更新時のみフラグを上書きし、部分更新時は未更新層の欠損ビットを保持する
    container.userData.missingNeighborMask = (mask === 0xFFFF) ? nextMissingMask : (prevMissingMask | nextMissingMask);
    const sections = container.userData.sections;
    if (!container.userData.sectionVis) {
        container.userData.sectionVis = new Uint16Array(SECTIONS_PER_CHUNK);
    }
    const sectionVis = container.userData.sectionVis;

    for (let sy = 0; sy < SECTIONS_PER_CHUNK; sy++) {
        if (((mask >> sy) & 1) === 0) continue;

        sectionVis[sy] = computeSectionVisibility(voxelData, sy);
        const oldSec = sections[sy];
        const newSec = buildChunkSectionMesh(cx, cz, sy, voxelData, lightMap, false, false);
        if (newSec) {
            container.add(newSec);
            sections[sy] = newSec;
        } else {
            sections[sy] = null;
        }

        if (oldSec) {
            container.remove(oldSec);
            disposeMesh(oldSec);
        }

        chunkUpdatesInSecond++;
    }

    recomputeChunkBoundingBox(container);
    syncSingleChunkSkyLight(container);
    OcclusionCuller.invalidate();
}

function refreshChunkAt(cx, cz) {
    const key = encodeChunkKey(cx, cz);
    const oldChunk = loadedChunks.get(key);

    const pCx = getChunkCoord(player.position.x);
    const pCz = getChunkCoord(player.position.z);

    if (!isChunkWithinUnloadDistance(cx, cz, pCx, pCz)) {
        if (oldChunk) unloadChunkByKey(key);
        return;
    }

    const newChunk = generateChunkMeshMultiTexture(cx, cz, false, false);
    if (!newChunk) {
        if (oldChunk) unloadChunkByKey(key);
        return;
    }

    newChunk.userData.fadedIn = true;
    syncSingleChunkSkyLight(newChunk);

    scene.add(newChunk);
    loadedChunks.set(key, newChunk);
    OcclusionCuller.invalidate();

    if (oldChunk) {
        for (let i = activeFadeTasks.length - 1; i >= 0; i--) {
            if (activeFadeTasks[i].object === oldChunk) {
                activeFadeTasks.splice(i, 1);
                break;
            }
        }
        disposeMesh(oldChunk);
    }
}

function encodeChunkKey(cx, cz) {
    return ((cx & 0xFFFF) << 16) | (cz & 0xFFFF);
}

const _sharedChunkCoord = { cx: 0, cz: 0 };

function decodeChunkKey(key, out = _sharedChunkCoord) {
    out.cx = (key >> 16);
    out.cz = (key << 16) >> 16;
    return out;
}

// ───────────────────────────────
// 16x16x16 セクション単位 更新要求キュー（重複自動マージ・メインループ統合管理）
// ───────────────────────────────

let pendingChunkUpdates = new Set();
let chunkUpdateQueue = [];
let chunkUpdateLookup = new Set();
const chunkUpdateMasks = new Map(); // Map<chunkKey, 16bit sectionMask>
let chunkUpdateIdx = 0;

function getSectionMaskForY(wy) {
    const sy = wy >> 4;
    if (sy < 0 || sy >= SECTIONS_PER_CHUNK) return 0;
    let mask = 1 << sy;
    const ly = wy & 15;
    if (ly === 0 && sy > 0) mask |= (1 << (sy - 1));
    else if (ly === 15 && sy < SECTIONS_PER_CHUNK - 1) mask |= (1 << (sy + 1));
    return mask;
}

function requestChunkUpdateMaskByKey(key, syMask) {
    const mask = syMask & 0xFFFF;
    if (mask === 0) return;
    chunkUpdateMasks.set(key, (chunkUpdateMasks.get(key) || 0) | mask);
    if (!chunkUpdateLookup.has(key)) {
        chunkUpdateLookup.add(key);
        chunkUpdateQueue.push(key);
    }
}

/**
 * チャンク／セクション更新要求（sy 省略時は全 16 セクション、sy=0..15 指定時は該当 16x16x16 のみ）
 */
function requestChunkUpdate(cx, cz, sy = -1) {
    const key = encodeChunkKey(cx, cz);
    const mask = (sy >= 0 && sy < SECTIONS_PER_CHUNK) ? (1 << sy) : 0xFFFF;
    requestChunkUpdateMaskByKey(key, mask);
}

/**
 * 1 ブロック座標 (wx, wy, wz) の変化に伴う最小限の 16x16x16 セクション群のみを更新予約する
 */
function requestBlockSectionUpdate(wx, wy, wz) {
    if (wy < 0 || wy >= CHUNK_HEIGHT) return;
    const cx = wx >> 4;
    const cz = wz >> 4;
    const lx = wx & 15;
    const lz = wz & 15;
    const syMask = getSectionMaskForY(wy);
    if (syMask === 0) return;

    requestChunkUpdateMaskByKey(encodeChunkKey(cx, cz), syMask);
    if (lx === 0) requestChunkUpdateMaskByKey(encodeChunkKey(cx - 1, cz), syMask);
    else if (lx === 15) requestChunkUpdateMaskByKey(encodeChunkKey(cx + 1, cz), syMask);
    if (lz === 0) requestChunkUpdateMaskByKey(encodeChunkKey(cx, cz - 1), syMask);
    else if (lz === 15) requestChunkUpdateMaskByKey(encodeChunkKey(cx, cz + 1), syMask);
    if (lx === 0 && lz === 0) requestChunkUpdateMaskByKey(encodeChunkKey(cx - 1, cz - 1), syMask);
    else if (lx === 0 && lz === 15) requestChunkUpdateMaskByKey(encodeChunkKey(cx - 1, cz + 1), syMask);
    else if (lx === 15 && lz === 0) requestChunkUpdateMaskByKey(encodeChunkKey(cx + 1, cz - 1), syMask);
    else if (lx === 15 && lz === 15) requestChunkUpdateMaskByKey(encodeChunkKey(cx + 1, cz + 1), syMask);
}

/**
 * メインループ(animate)から呼ばれる差分セクション再構築（回路・ピストン・流体優先）
 */
function processChunkUpdateQueue(budgetMs = 6.0) {
    if (chunkUpdateIdx >= chunkUpdateQueue.length) return;
    const start = performance.now();

    while (chunkUpdateIdx < chunkUpdateQueue.length) {
        const key = chunkUpdateQueue[chunkUpdateIdx];
        chunkUpdateIdx++;

        if (!chunkUpdateLookup.has(key)) continue;
        chunkUpdateLookup.delete(key);
        const syMask = chunkUpdateMasks.get(key) || 0xFFFF;
        chunkUpdateMasks.delete(key);
        if (!loadedChunks.has(key)) continue;

        const cx = key >> 16;
        const cz = (key << 16) >> 16;
        if (syMask === 0xFFFF) {
            refreshChunkAt(cx, cz);
        } else {
            refreshChunkSections(cx, cz, syMask);
        }

        if ((performance.now() - start) >= budgetMs) break;
    }

    if (chunkUpdateIdx >= chunkUpdateQueue.length) {
        chunkUpdateQueue.length = 0;
        chunkUpdateIdx = 0;
    }
}

// ==========================================
// 周辺の自動チャンク生成キュー (メインループ定時バジェット駆動)
// ==========================================

// ==========================================
// 基本地形生成 Web Worker プール（最大 3 並列・ゼロコピー転送・自動フォールバック）
// ==========================================
const TerrainWorkerPool = (() => {
    const workers = [];
    const inFlight = new Set();
    let nextWorkerIdx = 0;
    let generation = 0;
    let initialized = false;
    let available = false;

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
                SAND: BLOCK_TYPES.SAND,
                SANDSTONE: BLOCK_TYPES.SANDSTONE,
                WATER: BLOCK_TYPES.WATER,
                LAVA: BLOCK_TYPES.LAVA,
                BEDROCK: BLOCK_TYPES.BEDROCK,
                GRAVEL: BLOCK_TYPES.GRAVEL,
                COAL_ORE: BLOCK_TYPES.COAL_ORE,
                IRON_ORE: BLOCK_TYPES.IRON_ORE,
                GOLD_ORE: BLOCK_TYPES.GOLD_ORE,
                REDSTONE_ORE: BLOCK_TYPES.REDSTONE_ORE,
                LAPIS_ORE: BLOCK_TYPES.LAPIS_ORE,
                EMERALD_ORE: BLOCK_TYPES.EMERALD_ORE
            }
        };
    }

    function onWorkerMessage(e) {
        const msg = e.data;
        if (!msg || msg.gen !== generation) return;
        if (msg.type === "cancelled") {
            inFlight.delete(msg.key);
            return;
        }
        if (msg.type !== "chunk") return;

        const key = msg.key;
        inFlight.delete(key);

        // 上書き禁止ガード: 待機中に同期生成・プレイヤー編集されたチャンクは既存データを絶対優先
        if (!ChunkSaveManager.modifiedChunks.has(key) && !ChunkSaveManager.playerModifiedKeys.has(key)) {
            const pCx = getChunkCoord(player.position.x);
            const pCz = getChunkCoord(player.position.z);
            if (!isChunkWithinDataRetainDistance(msg.cx, msg.cz, pCx, pCz)) {
                return;
            }
            ChunkSaveManager.workerBaseCache.set(key, new Uint16Array(msg.buffer));
        }

        // Java Edition 準拠の依存ウェイクアップ: 周囲3x3で待機していた描画範囲内チャンクを確実に再投入（欠落穴を根絶）
        const pCx = getChunkCoord(player.position.x);
        const pCz = getChunkCoord(player.position.z);
        for (let dx = -1; dx <= 1; dx++) {
            for (let dz = -1; dz <= 1; dz++) {
                const ncx = msg.cx + dx;
                const ncz = msg.cz + dz;
                if (!isChunkWithinRenderDistance(ncx, ncz, pCx, pCz)) continue;
                const nKey = encodeChunkKey(ncx, ncz);
                if (loadedChunks.has(nKey) || LightWorkerPool.isPending(nKey) || MeshWorkerPool.isPending(nKey)) continue;
                if (TerrainWorkerPool.isAreaBaseReady(ncx, ncz)) {
                    enqueueChunkForBuild(nKey);
                }
            }
        }
    }

    function ensureWorkers() {
        if (initialized) return;
        initialized = true;
        if (typeof Worker === "undefined") return;

        const count = Math.min(6, Math.max(2, (navigator.hardwareConcurrency || 4) - 1));
        try {
            for (let i = 0; i < count; i++) {
                const w = new Worker("./terrain_worker.js", { type: "module" });
                w.onmessage = onWorkerMessage;
                w.onerror = (err) => {
                    console.warn("[TerrainWorker] エラー発生のため同期フォールバックへ切替:", err.message || err);
                    available = false;
                    inFlight.clear();
                };
                workers.push(w);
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
        const w = workers[nextWorkerIdx];
        nextWorkerIdx = (nextWorkerIdx + 1) % workers.length;
        w.postMessage({ type: "generate", gen: generation, key, cx, cz, isPrimary });
        return true;
    }

    return {
        reset(seed) {
            generation++;
            inFlight.clear();
            ChunkSaveManager.workerBaseCache.clear();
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
            const maxR = Math.max(renderDist + 3.5, 8.5);
            const msg = { type: "center", gen: generation, pCx: pCx | 0, pCz: pCz | 0, maxRetainR2: maxR * maxR };
            for (let i = 0; i < workers.length; i++) {
                workers[i].postMessage(msg);
            }
        },

        get pendingCount() {
            return inFlight.size;
        },

        /**
          * 指定チャンクと周囲 3x3 (8近傍) のベース地形を Worker へ投入（木・構造物の越境による同期生成を完全防止）
          */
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

        /**
         * 指定チャンクおよび周囲 3x3 のベース地形がすべてメモリ上（modifiedChunks / workerBaseCache）に揃っているか判定
         */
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

// ==========================================
// 新規チャンク初期ライト計算 Web Worker プール（最大 2 並列・ゼロコピー転送・自動フォールバック）
// ==========================================
const LightWorkerPool = (() => {
    const workers = [];
    const inFlight = new Map(); // key -> { forceRecompute, editVer }
    let nextWorkerIdx = 0;
    let generation = 0;
    let reqSeq = 0;
    let initialized = false;
    let available = false;

    function buildOpticalTables() {
        const opacityByRaw = new Uint8Array(65536);
        const emissionByRaw = new Uint8Array(65536);
        for (let raw = 1; raw < 65536; raw++) {
            const id = getRawBlockId(raw) | 0;
            if (id <= 0 || id >= MAX_BLOCK_IDS) continue;
            opacityByRaw[raw] = _blockLightOpacity[id];
            if (_blockMayEmitLight[id] !== 0) {
                emissionByRaw[raw] = getBlockLightEmissionForState(id, getRawLocalState(raw)) & 15;
            }
        }
        return { opacityByRaw, emissionByRaw };
    }

    function onWorkerMessage(e) {
        const msg = e.data;
        if (!msg || msg.type !== "light") return;
        if (msg.gen !== generation) return;

        const key = msg.key;
        const job = inFlight.get(key);
        inFlight.delete(key);

        const forceRecompute = !!(job && job.forceRecompute);
        // 計算中にプレイヤー編集が入っていたら最新のインクリメンタルライトを保護するため破棄
        if (job && job.editVer !== (chunkEditVersions.get(key) || 0)) return;
        if (!forceRecompute && chunkLightCache.has(key)) return;

        const pCx = getChunkCoord(player.position.x);
        const pCz = getChunkCoord(player.position.z);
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

        // 隣接4チャンクと双方向境界同期し、光が流出した既ロード隣接チャンクは非同期再構築キューへ積む
        _lightDirtySet.clear();
        syncBorderLightFromNeighbors(key, voxelData, _lightDirtySet);
        for (const dKey of _lightDirtySet.keys()) {
            if (dKey !== key && loadedChunks.has(dKey)) {
                pendingChunkUpdates.add(dKey);
            }
        }
        _lightDirtySet.clear();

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

        const count = Math.min(4, Math.max(2, (navigator.hardwareConcurrency || 4) - 1));
        try {
            for (let i = 0; i < count; i++) {
                const w = new Worker("./world/light_worker.js");
                w.onmessage = onWorkerMessage;
                w.onerror = (err) => {
                    console.warn("[LightWorker] エラー発生のため同期フォールバックへ切替:", err.message || err);
                    available = false;
                    inFlight.clear();
                };
                workers.push(w);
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

        isAvailable() {
            return available;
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
            if (inFlight.has(key)) return false;
            if (!forceRecompute && chunkLightCache.has(key)) return false;
            if (inFlight.size >= 24) return false;

            const dirtyInfo = ChunkSaveManager.chunkUpdateInfo.get(key);
            if (dirtyInfo) dirtyInfo.needsRebuild = false;

            inFlight.set(key, {
                forceRecompute: !!forceRecompute,
                editVer: chunkEditVersions.get(key) || 0
            });
            const copy = new Uint16Array(voxelData);
            const w = workers[nextWorkerIdx];
            nextWorkerIdx = (nextWorkerIdx + 1) % workers.length;
            w.postMessage(
                { type: "compute", gen: generation, reqId: ++reqSeq, key, cx, cz, voxelBuffer: copy.buffer },
                [copy.buffer]
            );
            return true;
        }
    };
})();

// ==========================================
// 新規チャンク メッシュ生成 Web Worker プール（最大 3 並列・ゼロコピー転送・自動フォールバック）
// ==========================================
const MeshWorkerPool = (() => {
    const workers = [];
    const inFlight = new Map(); // key -> { isRebuild, editVer }
    const readyQueue = [];
    const readyKeys = new Set();
    let nextWorkerIdx = 0;
    let generation = 0;
    let initialized = false;
    let available = false;

    function onWorkerMessage(e) {
        const msg = e.data;
        if (!msg || msg.type !== "mesh") return;
        if (msg.gen !== generation) return;

        const key = msg.key;
        const job = inFlight.get(key);
        inFlight.delete(key);

        const isRebuild = !!(job && job.isRebuild);
        const editVer = job ? job.editVer : 0;
        if (editVer !== (chunkEditVersions.get(key) || 0)) return;
        if (readyKeys.has(key)) return;

        const pCx = getChunkCoord(player.position.x);
        const pCz = getChunkCoord(player.position.z);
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

        const count = Math.min(4, Math.max(2, (navigator.hardwareConcurrency || 4) - 1));
        try {
            for (let i = 0; i < count; i++) {
                const w = new Worker("./world/mesh_worker.js");
                w.onmessage = onWorkerMessage;
                w.onerror = (err) => {
                    console.warn("[MeshWorker] エラー発生のため同期メッシュ生成へフォールバック:", err.message || err);
                    available = false;
                    inFlight.clear();
                    readyQueue.length = 0;
                    readyKeys.clear();
                };
                workers.push(w);
            }
            available = workers.length > 0;
        } catch (err) {
            console.warn("[MeshWorker] 初期化スキップ（同期メッシュ生成を使用）:", err);
            available = false;
        }
    }

    function postInitToWorkers() {
        if (!available) return;
        const initData = ChunkMesher.buildWorkerInitData(MAX_BLOCK_IDS, _biomeGrassPalette, _biomeFoliagePalette, _biomeWaterPalette);
        for (let i = 0; i < workers.length; i++) {
            const cLight = new Float32Array(initData.lightLevelFactors);
            const cGrass = new Uint8Array(initData.grassPalette);
            const cFol = new Uint8Array(initData.foliagePalette);
            const cWater = new Uint8Array(initData.waterPalette);
            const cRawId = new Uint16Array(initData.rawToBlockId);
            const cRawFl = new Uint8Array(initData.rawFlags);
            const cStyle = new Uint16Array(initData.rawToCubeStyle);
            const cFace = new Uint16Array(initData.styleFaceMats);
            const cLeaf = new Uint16Array(initData.styleLeafCoreMats);
            const cBiome = new Uint8Array(initData.matBiomeMode);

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
                    rawToCubeStyle: cStyle.buffer,
                    styleFaceMats: cFace.buffer,
                    styleLeafCoreMats: cLeaf.buffer,
                    matBiomeMode: cBiome.buffer
                },
                [
                    cLight.buffer, cGrass.buffer, cFol.buffer, cWater.buffer,
                    cRawId.buffer, cRawFl.buffer, cStyle.buffer,
                    cFace.buffer, cLeaf.buffer, cBiome.buffer
                ]
            );
        }
    }

    return {
        reset() {
            generation++;
            inFlight.clear();
            readyQueue.length = 0;
            readyKeys.clear();
            ensureWorkers();
            postInitToWorkers();
        },

        isAvailable() {
            return available;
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

        shiftReady(pCx, pCz) {
            const len = readyQueue.length;
            if (len === 0) return null;
            // プレイヤーに最も近い完成チャンクを O(N) で選択し、足元から同心円状に途切れなく表示
            let bestIdx = 0;
            if (len > 1 && Number.isFinite(pCx)) {
                let bestD2 = Infinity;
                for (let i = 0; i < len; i++) {
                    const m = readyQueue[i];
                    const dx = m.cx - pCx;
                    const dz = m.cz - pCz;
                    const d2 = dx * dx + dz * dz;
                    if (d2 < bestD2) {
                        bestD2 = d2;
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
            if (inFlight.has(key) || readyKeys.has(key)) return false;
            if (!isRebuild && loadedChunks.has(key)) return false;
            if (inFlight.size >= 36) return false;

            // 投入時点で最新の voxelData をパックするため、それ以前の dirty フラグを消化する
            const dirtyInfo = ChunkSaveManager.chunkUpdateInfo.get(key);
            if (dirtyInfo) dirtyInfo.needsRebuild = false;

            const chunkBiomeColors = getChunkBiomeColors(cx, cz);
            const { payload, transferables } = ChunkMesher.packWorkerChunkJob(cx, cz, voxelData, lightMap, chunkBiomeColors);

            inFlight.set(key, {
                isRebuild: !!isRebuild,
                editVer: chunkEditVersions.get(key) || 0
            });
            const w = workers[nextWorkerIdx];
            nextWorkerIdx = (nextWorkerIdx + 1) % workers.length;
            w.postMessage(
                { type: "mesh", gen: generation, key, cx, cz, ...payload },
                transferables
            );
            return true;
        }
    };
})();

const FAR_MERGE_CHUNK_RADIUS = 5;   // 5チャンク(80m)以遠の地上帯(sy=3..15)をマテリアル別に本物の結合
const FAR_UNMERGE_CHUNK_RADIUS = 4; // 4チャンク以内へ近づいたら16セクションへ自動分割復帰

function enqueueChunkForBuild(key) {
    if (chunkQueueSet.has(key) || loadedChunks.has(key) || LightWorkerPool.isPending(key) || MeshWorkerPool.isPending(key)) return;
    chunkQueueSet.add(key);
    priorityBuildQueue.push(key);
}

function popNearestQueuedChunk(pCx, pCz) {
    const pLen = priorityBuildQueue.length;
    const cLen = chunkQueue.length;
    if (pLen === 0 && cLen === 0) return undefined;

    // 事前距離ソート済み chunkQueue の末尾(O(1)) と Worker 復帰済み priorityBuildQueue の最近傍(O(K)) を比較
    let bestPriIdx = -1;
    let bestPriD2 = Infinity;
    for (let i = 0; i < pLen; i++) {
        const k = priorityBuildQueue[i];
        const dx = (k >> 16) - pCx;
        const dz = ((k << 16) >> 16) - pCz;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestPriD2) {
            bestPriD2 = d2;
            bestPriIdx = i;
        }
    }

    let cTopD2 = Infinity;
    if (cLen > 0) {
        const ck = chunkQueue[cLen - 1];
        const dx = (ck >> 16) - pCx;
        const dz = ((ck << 16) >> 16) - pCz;
        cTopD2 = dx * dx + dz * dz;
    }

    let key;
    if (bestPriIdx >= 0 && bestPriD2 <= cTopD2) {
        key = priorityBuildQueue[bestPriIdx];
        priorityBuildQueue[bestPriIdx] = priorityBuildQueue[pLen - 1];
        priorityBuildQueue.pop();
    } else {
        key = chunkQueue.pop();
    }

    if (key !== undefined) chunkQueueSet.delete(key);
    return key;
}

function replaceLoadedChunkMesh(key, newMesh, oldChunk, needsBorderSync = false) {
    newMesh.userData.fadedIn = true;
    syncSingleChunkSkyLight(newMesh);
    scene.add(newMesh);
    loadedChunks.set(key, newMesh);
    OcclusionCuller.invalidate();

    if (oldChunk) {
        for (let i = activeFadeTasks.length - 1; i >= 0; i--) {
            if (activeFadeTasks[i].object === oldChunk) {
                activeFadeTasks.splice(i, 1);
                break;
            }
        }
        disposeMesh(oldChunk);
    }

    if (needsBorderSync) {
        pendingChunkUpdates.add(key);
    }
}

function commitLoadedChunkMesh(cx, cz, key, mesh, useFade, needsBorderSync = false) {
    syncSingleChunkSkyLight(mesh);
    mesh.userData.fadedIn = !useFade;

    scene.add(mesh);
    loadedChunks.set(key, mesh);
    OcclusionCuller.invalidate();

    // 保留されていた予約Tickと自然生成された露出流体を起動
    TickScheduler.onChunkLoaded(cx, cz);
    const loadedVoxels = ChunkSaveManager.modifiedChunks.get(key);
    if (loadedVoxels) FluidEngine.onChunkLoaded(cx, cz, loadedVoxels);

    // 対向する欠損ビットを持つ隣接チャンクのみライト＋メッシュ再構築キューへ登録
    checkNeighborUpdate(cx + 1, cz, NEIGHBOR_BIT_NX);
    checkNeighborUpdate(cx - 1, cz, NEIGHBOR_BIT_PX);
    checkNeighborUpdate(cx, cz + 1, NEIGHBOR_BIT_NZ);
    checkNeighborUpdate(cx, cz - 1, NEIGHBOR_BIT_PZ);

    if (needsBorderSync) {
        pendingChunkUpdates.add(key);
    }

    if (useFade) {
        startChunkFadeIn(mesh, 350);
    }
}

function processChunkQueue(isInitialBoost = false) {
    if (chunkQueue.length === 0 && priorityBuildQueue.length === 0 && MeshWorkerPool.readyCount === 0) return 0;

    const MAX_CHUNKS_PER_FRAME = isInitialBoost ? 6 : (CHUNK_VISIBLE_DISTANCE >= 16 ? 4 : 3);
    const FRAME_TIME_BUDGET = isInitialBoost ? 12.0 : 4.0;
    const startTime = performance.now();
    let tasksProcessed = 0;
    let workerDispatches = 0;
    let lightDispatches = 0;
    let meshDispatches = 0;
    const MAX_WORKER_DISPATCH_PER_FRAME = CHUNK_VISIBLE_DISTANCE >= 16 ? 20 : 12;
    const MAX_LIGHT_DISPATCH_PER_FRAME = 2; // 1フレームの applyDecorations 同期負荷を上限2チャンクに抑えてスパイク防止
    const MAX_MESH_DISPATCH_PER_FRAME = CHUNK_VISIBLE_DISTANCE >= 16 ? 8 : 6;

    const pCx = getChunkCoord(player.position.x);
    const pCz = getChunkCoord(player.position.z);

    // 描画距離0または初期スポーン待機中はフェードなしで即表示
    const useFade = !isInitialBoost && CHUNK_VISIBLE_DISTANCE > 0;
    const useWorker = !isInitialBoost && TerrainWorkerPool.isAvailable();
    const useLightWorker = !isInitialBoost && LightWorkerPool.isAvailable();
    const useMeshWorker = !isInitialBoost && MeshWorkerPool.isAvailable();

    // 1. MeshWorker で計算完了済みのチャンク（新規＆非同期再構築）を最優先で至近順に GPU 登録
    while (
        MeshWorkerPool.readyCount > 0 &&
        tasksProcessed < MAX_CHUNKS_PER_FRAME &&
        (performance.now() - startTime) < FRAME_TIME_BUDGET
    ) {
        const res = MeshWorkerPool.shiftReady(pCx, pCz);
        if (!res) break;
        const { key, cx, cz } = res;
        if (res.editVer !== (chunkEditVersions.get(key) || 0)) continue;

        const isRebuild = !!res.isRebuild;
        const oldChunk = loadedChunks.get(key);
        if (isRebuild) {
            if (!oldChunk || !isChunkWithinUnloadDistance(cx, cz, pCx, pCz)) continue;
        } else {
            if (oldChunk || !isChunkWithinRenderDistance(cx, cz, pCx, pCz)) continue;
        }

        const vData = ChunkSaveManager.modifiedChunks.get(key);
        const lMap = chunkLightCache.get(key);
        if (!vData || !lMap) continue;

        const applyFade = useFade && !isRebuild;
        const dcx = cx - pCx;
        const dcz = cz - pCz;
        const mergeFar = (dcx * dcx + dcz * dcz) > (FAR_MERGE_CHUNK_RADIUS * FAR_MERGE_CHUNK_RADIUS);
        const assembled = ChunkMesher.assembleChunkFromWorkerResult(cx, cz, vData, lMap, res, applyFade, mergeFar);
        if (assembled && assembled.container) {
            const dirtyInfo = ChunkSaveManager.chunkUpdateInfo.get(key);
            const needsSync = assembled.needsBorderSync || !!(dirtyInfo && dirtyInfo.needsRebuild);
            if (dirtyInfo) dirtyInfo.needsRebuild = false;
            if (isRebuild) {
                replaceLoadedChunkMesh(key, assembled.container, oldChunk, needsSync);
            } else {
                commitLoadedChunkMesh(cx, cz, key, assembled.container, applyFade, needsSync);
            }
        }
        tasksProcessed++;
    }

    // 2. 新規チャンクの地形・ライト・メッシュ投入（近距離順・RD=32対応）
    while (
        (chunkQueue.length > 0 || priorityBuildQueue.length > 0) &&
        tasksProcessed < MAX_CHUNKS_PER_FRAME &&
        (performance.now() - startTime) < FRAME_TIME_BUDGET
    ) {
        const key = popNearestQueuedChunk(pCx, pCz);
        if (key === undefined) continue;

        decodeChunkKey(key, _sharedChunkCoord);
        const cx = _sharedChunkCoord.cx;
        const cz = _sharedChunkCoord.cz;

        if (!isChunkWithinRenderDistance(cx, cz, pCx, pCz)) continue;
        if (loadedChunks.has(key) || LightWorkerPool.isPending(key) || MeshWorkerPool.isPending(key)) continue;

        // 本体または周囲 3x3 のベース地形が未生成なら Web Worker へ委譲（完了時に依存ウェイクアップで自動再投入）
        if (useWorker && !TerrainWorkerPool.isAreaBaseReady(cx, cz)) {
            TerrainWorkerPool.request(cx, cz);
            if (++workerDispatches >= MAX_WORKER_DISPATCH_PER_FRAME) break;
            continue;
        }

        // 通常プレイ時はデコレーション後に初期ライト計算を Web Worker へ委譲
        if (!isInitialBoost && (!ChunkSaveManager.decoratedChunks.has(key) || !chunkLightCache.has(key))) {
            const vData = ChunkSaveManager.captureBaseChunkData(cx, cz);
            if (vData && !chunkLightCache.has(key)) {
                if (useLightWorker) {
                    if (LightWorkerPool.request(cx, cz, vData)) {
                        if (++lightDispatches >= MAX_LIGHT_DISPATCH_PER_FRAME) break;
                        continue;
                    }
                    if (LightWorkerPool.isPending(key)) {
                        continue;
                    }
                    enqueueChunkForBuild(key);
                    break;
                }
                generateChunkLightMap(key, vData);
            }
            enqueueChunkForBuild(key);
            tasksProcessed++;
            break;
        }

        // 通常プレイ時はメッシュ構築を MeshWorkerPool へ委譲
        if (useMeshWorker) {
            const vData = ChunkSaveManager.modifiedChunks.get(key) || ChunkSaveManager.captureBaseChunkData(cx, cz);
            const lMap = chunkLightCache.get(key) || generateChunkLightMap(key, vData);
            if (vData && lMap) {
                if (MeshWorkerPool.request(cx, cz, vData, lMap)) {
                    if (++meshDispatches >= MAX_MESH_DISPATCH_PER_FRAME) break;
                    continue;
                }
                // inFlight 満杯時はキューへ戻して次フレームへ持ち越し（メインスレッド同期フォールバックでカクつかない）
                enqueueChunkForBuild(key);
                break;
            }
        }

        const mesh = generateChunkMeshMultiTexture(cx, cz, false, useFade);
        if (!mesh) {
            tasksProcessed++;
            continue;
        }

        commitLoadedChunkMesh(cx, cz, key, mesh, useFade, false);
        tasksProcessed++;
    }
    return tasksProcessed;
}

function checkNeighborUpdate(ncx, ncz, oppositeBit) {
    const nKey = encodeChunkKey(ncx, ncz);
    const neighborMesh = loadedChunks.get(nKey);
    if (!neighborMesh) return;

    const mask = neighborMesh.userData.missingNeighborMask | 0;
    if ((mask & oppositeBit) !== 0) {
        neighborMesh.userData.missingNeighborMask = mask & ~oppositeBit;
        pendingChunkUpdates.add(nKey);
    }
}

function onMeshChildFinalize(child) {
    if (child.isMesh && typeof child.userData.finalizeFade === "function") {
        // メソッド呼び出しだと this が child.userData になるため、必ずメッシュ本体(child)を this に束縛する
        child.userData.finalizeFade.call(child);
    }
}

// 全ブロックマテリアルが SHARED_SKY_UNIFORM を共有するため、昼夜更新は O(1) で完結する
function syncSingleChunkSkyLight(mesh) {
    if (!mesh) return;
    SHARED_SKY_UNIFORM.value = getSkyLightFactor(gameTime);
}

function updateGlobalSkyLight(time = gameTime) {
    SHARED_SKY_UNIFORM.value = getSkyLightFactor(time);
}

/* ======================================================
   【最適化版】境界ライト差分同期 ＋ チャンクメッシュ構築
   ====================================================== */
const _pendingCoordTmp = { cx: 0, cz: 0 };

function processPendingChunkUpdates(budgetMs = 3.0) {
    if (pendingChunkUpdates.size === 0) return;

    const startTime = performance.now();
    const FRAME_BUDGET = budgetMs;
    const useMeshWorker = MeshWorkerPool.isAvailable();
    const useLightWorker = LightWorkerPool.isAvailable();
    const maxDispatch = useMeshWorker ? 4 : 1;
    let processed = 0;

    for (const key of pendingChunkUpdates) {
        if (!loadedChunks.has(key)) {
            pendingChunkUpdates.delete(key);
            continue;
        }
        if (LightWorkerPool.isPending(key) || MeshWorkerPool.isPending(key)) {
            continue;
        }

        decodeChunkKey(key, _pendingCoordTmp);
        const cx = _pendingCoordTmp.cx;
        const cz = _pendingCoordTmp.cz;

        const voxelData = ChunkSaveManager.modifiedChunks.get(key) || chunkReadOnlyCache.get(key);
        if (!voxelData) {
            pendingChunkUpdates.delete(key);
            continue;
        }

        // 越境デコレーション等でライト再計算待ちのチャンクは LightWorkerPool へ非同期投入
        const dirtyInfo = ChunkSaveManager.chunkUpdateInfo.get(key);
        if (useLightWorker && (!chunkLightCache.has(key) || (dirtyInfo && dirtyInfo.needsRebuild))) {
            if (LightWorkerPool.request(cx, cz, voxelData, true)) {
                pendingChunkUpdates.delete(key);
                processed++;
                if (processed >= maxDispatch || (performance.now() - startTime) > FRAME_BUDGET) break;
                continue;
            }
            // LightWorkerPool 満杯時はキューへ残して次フレームへ持ち越し
            break;
        }

        if (!chunkLightCache.has(key)) {
            generateChunkLightMap(key, voxelData);
        } else {
            syncBorderLightFromNeighbors(key, voxelData);
        }

        if (useMeshWorker) {
            const lightMap = chunkLightCache.get(key);
            if (lightMap && MeshWorkerPool.request(cx, cz, voxelData, lightMap, true)) {
                pendingChunkUpdates.delete(key);
                processed++;
                if (processed >= maxDispatch || (performance.now() - startTime) > FRAME_BUDGET) break;
                continue;
            }
            // MeshWorkerPool 満杯時はキューへ残して次フレームへ持ち越し
            break;
        }

        pendingChunkUpdates.delete(key);
        refreshChunkAt(cx, cz);
        processed++;

        if (processed >= 1 || (performance.now() - startTime) > FRAME_BUDGET) {
            break;
        }
    }
}

/* ======================================================
   【チャンクの管理】
   ====================================================== */
// グローバル変数
const loadedChunks = new Map();       // 現在シーンに配置中のチャンク（キーは32bit整数）
let chunkQueue = [];                  // 事前距離ソート済みの新規チャンク生成キュー
const priorityBuildQueue = [];        // Worker完了で復帰した優先チャンクキュー（ソート不要）
const chunkQueueSet = new Set();      // chunkQueue / priorityBuildQueue の重複投入防止 Set
const chunkUnloadQueue = [];          // フレーム予算分散アンロード用キュー
const chunkUnloadLookup = new Set();  // アンロードキュー重複防止Set
const _unloadCoordTmp = { cx: 0, cz: 0 };
const _evictCoordTmp = { cx: 0, cz: 0 };

function _markNeighborMissingOnUnload(ncx, ncz, oppositeBit) {
    const nMesh = loadedChunks.get(encodeChunkKey(ncx, ncz));
    if (nMesh) {
        nMesh.userData.missingNeighborMask = (nMesh.userData.missingNeighborMask | 0) | oppositeBit;
    }
}

/**
 * チャンク1件をシーン・各種キュー・フェードタスク・VRAMから完全かつ安全にアンロードする
 */
function unloadChunkByKey(hashKey) {
    const mesh = loadedChunks.get(hashKey);
    if (!mesh) return;

    loadedChunks.delete(hashKey);
    OcclusionCuller.invalidate();
    pendingChunkUpdates.delete(hashKey);
    chunkUpdateLookup.delete(hashKey);
    chunkUpdateMasks.delete(hashKey);
    chunkUnloadLookup.delete(hashKey);

    // 進行中のフェードインタスクがあれば即座に解除
    for (let i = activeFadeTasks.length - 1; i >= 0; i--) {
        if (activeFadeTasks[i].object === mesh) {
            activeFadeTasks.splice(i, 1);
            break;
        }
    }

    // 残存する隣接4チャンクへ「この方向が欠損した」ビットを立て、再ロード時の境界再同期を保証
    decodeChunkKey(hashKey, _unloadCoordTmp);
    const cx = _unloadCoordTmp.cx;
    const cz = _unloadCoordTmp.cz;
    _markNeighborMissingOnUnload(cx + 1, cz, NEIGHBOR_BIT_NX);
    _markNeighborMissingOnUnload(cx - 1, cz, NEIGHBOR_BIT_PX);
    _markNeighborMissingOnUnload(cx, cz + 1, NEIGHBOR_BIT_NZ);
    _markNeighborMissingOnUnload(cx, cz - 1, NEIGHBOR_BIT_PZ);

    disposeMesh(mesh);
}

/**
 * フレーム時間予算内で範囲外チャンクを滑らかにアンロードする（描画距離縮小・高速飛行スパイク防止）
 */
function processChunkUnloadQueue() {
    if (chunkUnloadQueue.length === 0) return;

    const MAX_UNLOADS_PER_FRAME = chunkUnloadQueue.length > 64 ? 24 : 6;
    const UNLOAD_TIME_BUDGET = 2.0;
    const startTime = performance.now();
    const pCx = getChunkCoord(player.position.x);
    const pCz = getChunkCoord(player.position.z);

    let processed = 0;
    while (
        chunkUnloadQueue.length > 0 &&
        processed < MAX_UNLOADS_PER_FRAME &&
        (performance.now() - startTime) < UNLOAD_TIME_BUDGET
    ) {
        const key = chunkUnloadQueue.pop();
        chunkUnloadLookup.delete(key);

        if (!loadedChunks.has(key)) continue;

        // キュー待機中にプレイヤーが引き返して範囲内へ戻った場合はアンロードを自動キャンセル
        decodeChunkKey(key, _unloadCoordTmp);
        if (isChunkWithinUnloadDistance(_unloadCoordTmp.cx, _unloadCoordTmp.cz, pCx, pCz)) continue;

        unloadChunkByKey(key);
        processed++;
    }
}

/**
 * 遠方のCPUキャッシュ（ライトマップ・未編集チャンクデータ・読み取りキャッシュ）を予算内で定期回収する
 * ※プレイヤー編集済み・セーブ読込済みチャンク(playerModifiedKeys)のボクセルデータは絶対に消さない
 */
function evictDistantChunkCaches(pCx, pCz) {
    const MAX_EVICT_PER_MAP = CHUNK_VISIBLE_DISTANCE >= 16 ? 64 : 24;

    // 1. 遠方ライトマップ(64KB/チャンク)の回収（再訪問時にオンデマンド再構築可能）
    let evictedLight = 0;
    for (const key of chunkLightCache.keys()) {
        if (loadedChunks.has(key)) continue;
        decodeChunkKey(key, _evictCoordTmp);
        if (!isChunkWithinDataRetainDistance(_evictCoordTmp.cx, _evictCoordTmp.cz, pCx, pCz)) {
            chunkLightCache.delete(key);
            if (++evictedLight >= MAX_EVICT_PER_MAP) break;
        }
    }

    // 2. 遠方の「未編集」生成済みチャンク(128KB/チャンク)を回収しRAM無限増大を防止
    let evictedVoxels = 0;
    for (const key of ChunkSaveManager.modifiedChunks.keys()) {
        if (ChunkSaveManager.playerModifiedKeys.has(key)) continue;
        if (loadedChunks.has(key)) continue;
        decodeChunkKey(key, _evictCoordTmp);
        if (!isChunkWithinDataRetainDistance(_evictCoordTmp.cx, _evictCoordTmp.cz, pCx, pCz)) {
            ChunkSaveManager.modifiedChunks.delete(key);
            ChunkSaveManager.decoratedChunks.delete(key);
            ChunkSaveManager.chunkUpdateInfo.delete(key);
            chunkEditVersions.delete(key);
            FluidEngine.onChunkEvicted(key);
            invalidateVoxelReadCache(key);
            if (++evictedVoxels >= MAX_EVICT_PER_MAP) break;
        }
    }

    // 3. 遠方の読み取り専用キャッシュを回収
    let evictedReadOnly = 0;
    for (const key of chunkReadOnlyCache.keys()) {
        if (loadedChunks.has(key)) continue;
        decodeChunkKey(key, _evictCoordTmp);
        if (!isChunkWithinDataRetainDistance(_evictCoordTmp.cx, _evictCoordTmp.cz, pCx, pCz)) {
            invalidateVoxelReadCache(key);
            if (++evictedReadOnly >= MAX_EVICT_PER_MAP) break;
        }
    }

    // 4. 遠方の Worker 事前生成ベース地形キャッシュを回収
    let evictedWorkerBase = 0;
    for (const key of ChunkSaveManager.workerBaseCache.keys()) {
        decodeChunkKey(key, _evictCoordTmp);
        if (!isChunkWithinDataRetainDistance(_evictCoordTmp.cx, _evictCoordTmp.cz, pCx, pCz)) {
            ChunkSaveManager.workerBaseCache.delete(key);
            if (++evictedWorkerBase >= MAX_EVICT_PER_MAP) break;
        }
    }

    // 5. 遠方のバイオーム色ブレンドキャッシュを回収
    let evictedBiomeColors = 0;
    for (const key of chunkBiomeColorCache.keys()) {
        if (loadedChunks.has(key)) continue;
        decodeChunkKey(key, _evictCoordTmp);
        if (!isChunkWithinDataRetainDistance(_evictCoordTmp.cx, _evictCoordTmp.cz, pCx, pCz)) {
            chunkBiomeColorCache.delete(key);
            if (++evictedBiomeColors >= MAX_EVICT_PER_MAP) break;
        }
    }
}

// 全フェードイン中チャンクを1つの配列で統合管理（チャンクごとの rAF 乱立をゼロ化）
const activeFadeTasks = [];

/**
 * チャンクのフェードインを登録する（各一時マテリアルの realOpacity へ正確に補間し、完了時に共有 originMat へ復帰）
 */
function startChunkFadeIn(object, duration = 350) {
    if (!object || object.userData.fadedIn) return;

    const mats = [];
    const targetOpacities = [];

    object.traverse(o => {
        if (!o.isMesh || !o.material) return;
        if (Array.isArray(o.material)) {
            for (let i = 0; i < o.material.length; i++) {
                const m = o.material[i];
                if (!m || !m.userData || !m.userData.originMat) continue;
                mats.push(m);
                targetOpacities.push(m.userData.realOpacity !== undefined ? m.userData.realOpacity : m.userData.originMat.opacity);
            }
        } else {
            const m = o.material;
            if (m && m.userData && m.userData.originMat) {
                mats.push(m);
                targetOpacities.push(m.userData.realOpacity !== undefined ? m.userData.realOpacity : m.userData.originMat.opacity);
            }
        }
    });

    if (mats.length === 0 || CHUNK_VISIBLE_DISTANCE === 0) {
        object.userData.fadedIn = true;
        object.traverse(onMeshChildFinalize);
        return;
    }

    activeFadeTasks.push({
        object,
        mats,
        targetOpacities,
        startTime: performance.now(),
        invDuration: 1.0 / duration
    });
}

/**
 * メインループ(animate)から毎フレーム1回呼ばれるフェードイン一括更新
 */
function updateChunkFadeIns(now) {
    for (let i = activeFadeTasks.length - 1; i >= 0; i--) {
        const task = activeFadeTasks[i];
        const obj = task.object;

        // チャンクが途中でアンロード・差し替え済みなら即座にタスク破棄
        if (!obj || !obj.parent) {
            activeFadeTasks.splice(i, 1);
            continue;
        }

        const t = (now - task.startTime) * task.invDuration;
        if (t >= 1.0) {
            // フェード完了: 不透明・水・カスタムすべてを一括で共有 originMat へ差し替えてクローンを即 dispose()
            obj.userData.fadedIn = true;
            obj.traverse(onMeshChildFinalize);
            activeFadeTasks.splice(i, 1);
        } else {
            const clamped = t > 0 ? t : 0;
            const mats = task.mats;
            const targets = task.targetOpacities;
            for (let j = 0, len = mats.length; j < len; j++) {
                // 水なら 0 -> 0.8、不透明なら 0 -> 1.0 へ正確に補間
                mats[j].opacity = clamped * targets[j];
            }
        }
    }
}

/* ======================================================
   【新・15段階 マイクラ準拠 ライティングエンジン】（./world/lighting_engine.js へ分離済）
   ====================================================== */
// ブロック編集1回あたりに影響を受けたチャンクキーごとの 16bit セクションマスクを集約する再利用Map
const _lightDirtySet = new Map();

// 読み込み済みチャンクからのみ参照（未ロードチャンクの同期生成を厳禁）
function _getLoadedVoxelData(cx, cz) {
    const key = encodeChunkKey(cx, cz);
    return ChunkSaveManager.modifiedChunks.get(key) || chunkReadOnlyCache.get(key) || null;
}

function _getWorldRawLoaded(wx, wy, wz) {
    if (wy < 0 || wy >= CHUNK_HEIGHT) return 0;
    const vData = _getLoadedVoxelData(wx >> 4, wz >> 4);
    if (!vData) return -1;
    return vData[wy | ((wz & 15) << 8) | ((wx & 15) << 12)];
}

function _getWorldBlockIdLoaded(wx, wy, wz) {
    const raw = _getWorldRawLoaded(wx, wy, wz);
    return raw < 0 ? -1 : getRawBlockId(raw);
}

const LightingEngine = createLightingEngine({
    CHUNK_SIZE,
    CHUNK_HEIGHT,
    encodeChunkKey,
    decodeChunkKey,
    getSectionMaskForY,
    getLoadedVoxelData: _getLoadedVoxelData,
    blockLightOpacity: _blockLightOpacity,
    blockMayEmitLight: _blockMayEmitLight,
    pendingChunkUpdates
});

const chunkLightCache = LightingEngine.chunkLightCache;
const getBlockLightOpacity = LightingEngine.getBlockLightOpacity;
const getBlockLightEmission = LightingEngine.getBlockLightEmission;
const _getWorldLightCell = LightingEngine.getWorldLightCell;
const updateLightAtBlockChange = LightingEngine.updateLightAtBlockChange;
const syncBorderLightFromNeighbors = LightingEngine.syncBorderLightFromNeighbors;
const generateChunkLightMap = LightingEngine.generateChunkLightMap;

// =======================================================
// 【チャンクメッシャー】（./world/chunk_mesher.js へ分離済）
// =======================================================
// 実行時に registerCustomBlock で追加された新ブロックを先頭定義の全高速配列＆名称表へ自動同期
onBlockRegistered((key, cfg) => {
    _syncBlockFastEntry(cfg.id, cfg);
    BLOCK_NAMES[cfg.id] = key.charAt(0) + key.slice(1).toLowerCase();
});

function getBlockMaterialsFast(type, meta = 0) {
    const cfg = _blockConfigFastArray[type];
    if (cfg && cfg.hasStateMaterials) {
        return getBlockMaterialsForState(type, meta);
    }
    let mats = _blockMaterialsFastArray[type];
    if (mats === null) {
        mats = getBlockMaterials(type);
        _blockMaterialsFastArray[type] = mats;
    }
    return mats;
}

// バイオーム別 RGB パレット事前計算（0..7）
const _biomeGrassPalette = new Uint8Array(BIOME_COUNT * 3);
const _biomeFoliagePalette = new Uint8Array(BIOME_COUNT * 3);
const _biomeWaterPalette = new Uint8Array(BIOME_COUNT * 3);
for (let i = 0; i < BIOME_COUNT; i++) {
    const b = BIOME_CONFIG[i] || BIOME_CONFIG[0];
    const gc = b.grassColor ?? 0x91BD59;
    const fc = b.foliageColor ?? 0x77AB2F;
    const wc = b.waterColor ?? 0x3F76E4;
    _biomeGrassPalette[i * 3] = (gc >> 16) & 255;
    _biomeGrassPalette[i * 3 + 1] = (gc >> 8) & 255;
    _biomeGrassPalette[i * 3 + 2] = gc & 255;
    _biomeFoliagePalette[i * 3] = (fc >> 16) & 255;
    _biomeFoliagePalette[i * 3 + 1] = (fc >> 8) & 255;
    _biomeFoliagePalette[i * 3 + 2] = fc & 255;
    _biomeWaterPalette[i * 3] = (wc >> 16) & 255;
    _biomeWaterPalette[i * 3 + 1] = (wc >> 8) & 255;
    _biomeWaterPalette[i * 3 + 2] = wc & 255;
}

const MAX_BIOME_COLOR_CACHE = 2048;
const chunkBiomeColorCache = new Map();

function getChunkBiomeColors(cx, cz) {
    const key = encodeChunkKey(cx, cz);
    const cached = chunkBiomeColorCache.get(key);
    if (cached !== undefined) {
        // LRU: 参照されたチャンクを末尾へ移動し、足元付近が先に追い出されるのを防ぐ
        chunkBiomeColorCache.delete(key);
        chunkBiomeColorCache.set(key, cached);
        return cached;
    }

    const area = Beta18Terrain.getBiomeArea((cx << 4) - 1, (cz << 4) - 1, 18, 18);
    const ids = new Uint8Array(256);
    const grassCell = new Uint8Array(256 * 3);
    const foliageCell = new Uint8Array(256 * 3);
    const waterCell = new Uint8Array(256 * 3);

    for (let z = 0; z < 16; z++) {
        for (let x = 0; x < 16; x++) {
            const cId = area[(z + 1) * 18 + (x + 1)] | 0;
            const idx = (z << 4) | x;
            ids[idx] = cId;

            // 3x3 平均ブレンドで境界の草花・水色を滑らかにグラデーション
            let gr = 0, gg = 0, gb = 0, fr = 0, fg = 0, fb = 0, wr = 0, wg = 0, wb = 0;
            for (let dz = 0; dz < 3; dz++) {
                const row = (z + dz) * 18 + x;
                for (let dx = 0; dx < 3; dx++) {
                    const nb = (area[row + dx] | 0) * 3;
                    gr += _biomeGrassPalette[nb];
                    gg += _biomeGrassPalette[nb + 1];
                    gb += _biomeGrassPalette[nb + 2];
                    fr += _biomeFoliagePalette[nb];
                    fg += _biomeFoliagePalette[nb + 1];
                    fb += _biomeFoliagePalette[nb + 2];
                    wr += _biomeWaterPalette[nb];
                    wg += _biomeWaterPalette[nb + 1];
                    wb += _biomeWaterPalette[nb + 2];
                }
            }
            const c3 = idx * 3;
            grassCell[c3] = (gr / 9) | 0;
            grassCell[c3 + 1] = (gg / 9) | 0;
            grassCell[c3 + 2] = (gb / 9) | 0;
            foliageCell[c3] = (fr / 9) | 0;
            foliageCell[c3 + 1] = (fg / 9) | 0;
            foliageCell[c3 + 2] = (fb / 9) | 0;
            waterCell[c3] = (wr / 9) | 0;
            waterCell[c3 + 1] = (wg / 9) | 0;
            waterCell[c3 + 2] = (wb / 9) | 0;
        }
    }

    const entry = {
        ids,
        grassCell,
        foliageCell,
        waterCell,
        grassPalette: _biomeGrassPalette,
        foliagePalette: _biomeFoliagePalette,
        waterPalette: _biomeWaterPalette
    };
    if (chunkBiomeColorCache.size >= MAX_BIOME_COLOR_CACHE) {
        const firstKey = chunkBiomeColorCache.keys().next().value;
        chunkBiomeColorCache.delete(firstKey);
    }
    chunkBiomeColorCache.set(key, entry);
    return entry;
}

const ChunkMesher = createChunkMesher({
    CHUNK_SIZE,
    CHUNK_HEIGHT,
    SECTION_HEIGHT,
    SECTIONS_PER_CHUNK,
    BEDROCK_LEVEL,
    BLOCK_TYPES,
    LIGHT_LEVEL_FACTORS,
    encodeChunkKey,
    isOpaqueBlock: _isOpaqueBlock,
    isGreedyCubeBlock: _isGreedyCubeBlock,
    isCustomGeometryBlock: _isCustomGeometryBlock,
    cullSameBlock: _cullSameBlock,
    isLogBlock: _isLogBlock,
    isLeavesBlock: _isLeavesBlock,
    getChunkBiomeColors,
    blockConfigFastArray: _blockConfigFastArray,
    getBlockMaterialsFast,
    getChunkVoxelData: (key) => ChunkSaveManager.modifiedChunks.get(key),
    getLoadedVoxelData: (key) => ChunkSaveManager.modifiedChunks.get(key) || chunkReadOnlyCache.get(key) || null,
    isChunkDecorated: (key) => ChunkSaveManager.decoratedChunks.has(key),
    captureBaseChunkData: (cx, cz) => ChunkSaveManager.captureBaseChunkData(cx, cz),
    getLightMap: (key) => chunkLightCache.get(key) || null,
    generateChunkLightMap,
    getWireConnectionMask: (x, y, z, getRawFn) => RedstoneEngine.getWireConnectionMask(x, y, z, getRawFn),
    getFireConnectionMask: (x, y, z, getRawFn) => FlameEngine.getFireConnectionMask(x, y, z, getRawFn),
    hasActiveBlockAnimations: () => PistonAnimator.hasActiveAnimations() || ChestAnimator.hasActiveAnimations(),
    isCoordHiddenByAnimation: (wx, wy, wz) => PistonAnimator.isCoordHidden(wx, wy, wz) || ChestAnimator.isCoordHidden(wx, wy, wz),
    onSectionBuilt: () => { chunkUpdatesInSecond++; }
});

const populateChunkBoundaryView = ChunkMesher.populateChunkBoundaryView;
const recomputeChunkBoundingBox = ChunkMesher.recomputeChunkBoundingBox;
const computeSectionVisibility = ChunkMesher.computeSectionVisibility;
const buildChunkSectionMesh = ChunkMesher.buildChunkSectionMesh;
const generateChunkMeshMultiTexture = ChunkMesher.generateChunkMeshMultiTexture;

const OcclusionCuller = createOcclusionCuller({
    CHUNK_SIZE,
    SECTION_HEIGHT,
    SECTIONS_PER_CHUNK,
    BEDROCK_LEVEL,
    encodeChunkKey
});

/* ======================================================
   【最適化版】事前計算ロジック
   ====================================================== */
let lastChunk = { x: null, z: null };
let offsets = null;

/**
 * 視界範囲内の全オフセットを距離順に計算し、キャッシュする
 */
const precomputeOffsets = () => {
    const dist = CHUNK_VISIBLE_DISTANCE;
    const maxR = dist > 0 ? (dist + 0.5) : 0;
    const maxR2 = maxR * maxR;
    const o = [];

    for (let x = -dist; x <= dist; x++) {
        for (let z = -dist; z <= dist; z++) {
            const d2 = x * x + z * z;
            // 円形視界フィルタ（角の不要チャンク約28%を最初から除外）
            if (d2 > maxR2) continue;
            o.push({ dx: x, dz: z, d: d2 });
        }
    }

    // 遠い順に並べることで chunkQueue.pop() が常にプレイヤー至近チャンクから取り出す
    return o.sort((a, b) => b.d - a.d);
};

function updateChunks() {
    const pCx = getChunkCoord(player.position.x);
    const pCz = getChunkCoord(player.position.z);

    if (lastChunk.x === pCx && lastChunk.z === pCz && offsets) return;

    lastChunk.x = pCx;
    lastChunk.z = pCz;
    offsets ||= precomputeOffsets();
    TerrainWorkerPool.updateCenter(pCx, pCz, CHUNK_VISIBLE_DISTANCE);

    // 1. 事前距離ソート済みの offsets から未ロードチャンクのみを直接再構築
    chunkQueue.length = 0;
    priorityBuildQueue.length = 0;
    chunkQueueSet.clear();
    const cands = offsets;
    for (let i = 0, len = cands.length; i < len; i++) {
        const offset = cands[i];
        const cx = pCx + offset.dx;
        const cz = pCz + offset.dz;
        const hashKey = encodeChunkKey(cx, cz);

        if (!loadedChunks.has(hashKey) && !LightWorkerPool.isPending(hashKey) && !MeshWorkerPool.isPending(hashKey)) {
            chunkQueueSet.add(hashKey);
            chunkQueue.push(hashKey);
        }
    }

    // 2. ヒステリシス外のアンロード予約 ＋ 近づいた遠景結合チャンクを16セクションへ自動分割復帰
    const unmergeR2 = FAR_UNMERGE_CHUNK_RADIUS * FAR_UNMERGE_CHUNK_RADIUS;
    for (const [hashKey, chunkObj] of loadedChunks.entries()) {
        decodeChunkKey(hashKey, _sharedChunkCoord);
        if (!isChunkWithinUnloadDistance(_sharedChunkCoord.cx, _sharedChunkCoord.cz, pCx, pCz)) {
            if (!chunkUnloadLookup.has(hashKey)) {
                chunkUnloadLookup.add(hashKey);
                chunkUnloadQueue.push(hashKey);
            }
        } else if (chunkObj && chunkObj.userData.mergedFar) {
            const dcx = _sharedChunkCoord.cx - pCx;
            const dcz = _sharedChunkCoord.cz - pCz;
            if ((dcx * dcx + dcz * dcz) <= unmergeR2) {
                pendingChunkUpdates.add(hashKey);
            }
        }
    }
}

/* ======================================================
   【ブロックの破壊・設置機能】（長押し、範囲指定、プレイヤー領域禁止）
   ====================================================== */
const BLOCK_INTERACT_RANGE = 9;
/**
 * 座標からチャンク座標を求めるユーティリティ関数
 * 非負の場合はビット演算で高速に、負の場合は Math.floor を利用
 */
function getChunkCoord(val) {
    // 16マスのチャンクサイズ固定前提。負の座標も自動で正しく処理されます。
    return Math.floor(val) >> 4;
}

const _refreshedMaskTmp = new Map();
const _dirtyLightCoordTmp = { cx: 0, cz: 0 };

function updateAffectedChunks(blockPos, forceImmediate = false, dirtyLightChunks = null) {
    const bx = Math.floor(blockPos.x);
    const by = Math.floor(blockPos.y);
    const bz = Math.floor(blockPos.z);
    const cx = bx >> 4;
    const cz = bz >> 4;
    const lx = bx & 15;
    const lz = bz & 15;

    // 周囲6近傍に葉ブロックがある場合のみ、内側葉コアの透過切替(最大2マス伝播)に合わせて境界マージンを+1拡張
    const hasNearLeaf = (
        _isLeavesBlock[getVoxelAtWorld(bx + 1, by, bz, false)] === 1 ||
        _isLeavesBlock[getVoxelAtWorld(bx - 1, by, bz, false)] === 1 ||
        _isLeavesBlock[getVoxelAtWorld(bx, by + 1, bz, false)] === 1 ||
        _isLeavesBlock[getVoxelAtWorld(bx, by - 1, bz, false)] === 1 ||
        _isLeavesBlock[getVoxelAtWorld(bx, by, bz + 1, false)] === 1 ||
        _isLeavesBlock[getVoxelAtWorld(bx, by, bz - 1, false)] === 1
    );

    let baseSyMask = getSectionMaskForY(by) || 0xFFFF;
    if (hasNearLeaf && by >= 0 && by < CHUNK_HEIGHT) {
        const sy = by >> 4;
        const ly = by & 15;
        if (ly === 1 && sy > 0) baseSyMask |= (1 << (sy - 1));
        else if (ly === 14 && sy < SECTIONS_PER_CHUNK - 1) baseSyMask |= (1 << (sy + 1));
    }
    const edgeLo = hasNearLeaf ? 1 : 0;
    const edgeHi = hasNearLeaf ? 14 : 15;

    const centerKey = encodeChunkKey(cx, cz);
    _refreshedMaskTmp.clear();

    if (dirtyLightChunks === null && !chunkLightCache.has(centerKey)) {
        const centerVoxel = ChunkSaveManager.modifiedChunks.get(centerKey) ||
            ChunkSaveManager.captureBaseChunkData(cx, cz);
        if (centerVoxel) generateChunkLightMap(centerKey, centerVoxel);
    }

    // 1. 中心チャンクの対象 16x16x16 セクションを即時再構築
    const centerLightMask = (dirtyLightChunks instanceof Map) ? (dirtyLightChunks.get(centerKey) || 0) : 0;
    const centerMask = baseSyMask | centerLightMask;
    refreshChunkSections(cx, cz, centerMask);
    _refreshedMaskTmp.set(centerKey, centerMask);

    // 2. 辺・角で接触している隣接チャンクの該当セクションを即時再構築
    for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
            if (dx === 0 && dz === 0) continue;

            const matchX = (dx === 0) || (dx === -1 && lx <= edgeLo) || (dx === 1 && lx >= edgeHi);
            const matchZ = (dz === 0) || (dz === -1 && lz <= edgeLo) || (dz === 1 && lz >= edgeHi);
            if (!forceImmediate && !(matchX && matchZ)) continue;

            const nCx = cx + dx;
            const nCz = cz + dz;
            const nKey = encodeChunkKey(nCx, nCz);
            if (!loadedChunks.has(nKey)) continue;

            const nLightMask = (dirtyLightChunks instanceof Map) ? (dirtyLightChunks.get(nKey) || 0) : 0;
            const nMask = (baseSyMask | nLightMask) & ~(_refreshedMaskTmp.get(nKey) || 0);
            if (nMask === 0) continue;

            refreshChunkSections(nCx, nCz, nMask);
            _refreshedMaskTmp.set(nKey, (_refreshedMaskTmp.get(nKey) || 0) | nMask);
        }
    }

    // 3. 光源変化が及んだ他セクションを再構築（近傍4チャンクまでは即時反映で遅延ゼロ）
    if (dirtyLightChunks && dirtyLightChunks.size > 0) {
        if (dirtyLightChunks instanceof Map) {
            let immediateBudget = forceImmediate ? 64 : 4;
            for (const [dKey, dMask] of dirtyLightChunks.entries()) {
                if (!loadedChunks.has(dKey)) continue;
                const remMask = dMask & ~(_refreshedMaskTmp.get(dKey) || 0);
                if (remMask === 0) continue;
                if (immediateBudget > 0) {
                    decodeChunkKey(dKey, _dirtyLightCoordTmp);
                    refreshChunkSections(_dirtyLightCoordTmp.cx, _dirtyLightCoordTmp.cz, remMask);
                    immediateBudget--;
                } else {
                    requestChunkUpdateMaskByKey(dKey, remMask);
                }
                _refreshedMaskTmp.set(dKey, (_refreshedMaskTmp.get(dKey) || 0) | remMask);
            }
        } else {
            for (const dKey of dirtyLightChunks) {
                if (_refreshedMaskTmp.has(dKey) || !loadedChunks.has(dKey)) continue;
                decodeChunkKey(dKey, _dirtyLightCoordTmp);
                if (forceImmediate) refreshChunkAt(_dirtyLightCoordTmp.cx, _dirtyLightCoordTmp.cz);
                else requestChunkUpdate(_dirtyLightCoordTmp.cx, _dirtyLightCoordTmp.cz);
                _refreshedMaskTmp.set(dKey, 0xFFFF);
            }
        }
    }
}

const _placeRotatedBox = new THREE.Box3();

function blockIntersectsPlayer(blockPos, playerAABB, tolerance = 0.01, blockId = null, meta = 0) {
    const bx = blockPos.x;
    const by = blockPos.y;
    const bz = blockPos.z;

    if (blockId !== null) {
        const cfg = getBlockConfiguration(blockId);
        if (!cfg || cfg.collision === false) return false;

        const geomType = cfg.geometryType || "cube";
        const boxes = getCollisionBoxes(geomType, meta);
        const tMeta = getTransformMeta(blockId, meta);

        for (let i = 0; i < boxes.length; i++) {
            let box = boxes[i];
            if (tMeta !== 0) {
                applyRotationToCollisionBox(box, tMeta, _placeRotatedBox);
                box = _placeRotatedBox;
            }

            if (
                playerAABB.min.x < bx + box.max.x - tolerance &&
                playerAABB.max.x > bx + box.min.x + tolerance &&
                playerAABB.min.y < by + box.max.y - tolerance &&
                playerAABB.max.y > by + box.min.y + tolerance &&
                playerAABB.min.z < bz + box.max.z - tolerance &&
                playerAABB.max.z > bz + box.min.z + tolerance
            ) {
                return true;
            }
        }
        return false;
    }

    return (
        playerAABB.min.x < bx + 1 - tolerance &&
        playerAABB.max.x > bx + tolerance &&
        playerAABB.min.y < by + 1 - tolerance &&
        playerAABB.max.y > by + tolerance &&
        playerAABB.min.z < bz + 1 - tolerance &&
        playerAABB.max.z > bz + tolerance
    );
}

/**
 * 設置予定ブロックの実形状衝突ボックスが生存モブの AABB と重なっているか判定する（ゼロGC）
 */
function blockIntersectsAnyMob(blockPos, tolerance = 0.001, blockId = null, meta = 0) {
    const bx = blockPos.x;
    const by = blockPos.y;
    const bz = blockPos.z;

    if (blockId !== null) {
        const cfg = getBlockConfiguration(blockId);
        if (!cfg || cfg.collision === false) return false;

        const geomType = cfg.geometryType || "cube";
        const boxes = getCollisionBoxesReadOnly(geomType, meta);
        const tMeta = getTransformMeta(blockId, meta);

        for (let i = 0; i < boxes.length; i++) {
            let box = boxes[i];
            if (tMeta !== 0) {
                applyRotationToCollisionBox(box, tMeta, _placeRotatedBox);
                box = _placeRotatedBox;
            }

            const minX = bx + box.min.x + tolerance;
            const maxX = bx + box.max.x - tolerance;
            const minY = by + box.min.y + tolerance;
            const maxY = by + box.max.y - tolerance;
            const minZ = bz + box.min.z + tolerance;
            const maxZ = bz + box.max.z - tolerance;
            if (minX >= maxX || minY >= maxY || minZ >= maxZ) continue;

            if (EntityManager.isAnyEntityInBox(minX, minY, minZ, maxX, maxY, maxZ)) {
                return true;
            }
        }
        return false;
    }

    return EntityManager.isAnyEntityInBox(
        bx + tolerance,
        by + tolerance,
        bz + tolerance,
        bx + 1 - tolerance,
        by + 1 - tolerance,
        bz + 1 - tolerance
    );
}

// ブロック設置・破壊操作用の再利用作業オブジェクト
let lastPlacedKey = null;
const _workVec3_CamDir = new THREE.Vector3();
const _workVec3_Center = new THREE.Vector3();
const _workBox3 = new THREE.Box3();
const _interactBaseVec = new THREE.Vector3();
const _interactTargetVec = new THREE.Vector3();

// 配置・破壊時の隣接更新用再利用オブジェクト（ゼロGC）
const _replaceUpNormal = new THREE.Vector3(0, 1, 0);
const _placementResult = {
    bx: 0,
    by: 0,
    bz: 0,
    replacingBase: false,
    effectiveNormal: null
};

const _NEIGHBOR_6_DX = [1, -1, 0, 0, 0, 0];
const _NEIGHBOR_6_DY = [0, 0, 1, -1, 0, 0];
const _NEIGHBOR_6_DZ = [0, 0, 0, 0, 1, -1];
const _CASCADE_MAX_NODES = 64;
const _cascadeQueueX = new Int32Array(_CASCADE_MAX_NODES);
const _cascadeQueueY = new Int32Array(_CASCADE_MAX_NODES);
const _cascadeQueueZ = new Int32Array(_CASCADE_MAX_NODES);
const _cascadeVisited = new Set();
const _EMPTY_EXTRA_COORDS = Object.freeze([]);
const _particleCenterTmp = new THREE.Vector3();

function _getBlockIdForPlacement(wx, wy, wz) {
    return getVoxelAtWorld(wx, wy, wz, false);
}

function _getRawForPlacement(wx, wy, wz) {
    return getVoxelAtWorld(wx, wy, wz, true);
}

// Java Edition 準拠: 不透明ブロック・グロウストーン・上付き/ダブルスラブ・上付き階段の上へワイヤー設置を許可
registerSupportRule("floor_redstone_wire", (cfg, meta, wx, wy, wz) => {
    if (wy <= 0) return false;
    const belowRaw = _getRawForPlacement(wx, wy - 1, wz);
    const belowId = getRawBlockId(belowRaw);
    if (belowId === BLOCK_TYPES.SKY) return false;
    if (_isOpaqueBlock[belowId] === 1 || belowId === BLOCK_TYPES.GLOWSTONE) return true;

    const belowCfg = _blockConfigFastArray[belowId];
    if (!belowCfg) return false;
    const belowMeta = getRawLocalState(belowRaw);

    if (belowCfg.isSlab === true && hasBlockStateProp(belowId, "type")) {
        return getBlockStateProp(belowId, belowMeta, "type") !== "bottom";
    }
    if (belowCfg.isStairs === true && hasBlockStateProp(belowId, "half")) {
        return getBlockStateProp(belowId, belowMeta, "half") === "top";
    }
    return false;
});

registerSupportRule("fire", (cfg, meta, wx, wy, wz) => FlameEngine.canSurviveAt(wx, wy, wz));

// ブロック挙動フック用再利用コンテキスト（ゼロGC）
const _neighborHookCtx = {
    x: 0,
    y: 0,
    z: 0,
    blockId: 0,
    state: 0,
    getBlockId: _getBlockIdForPlacement,
    getRaw: _getRawForPlacement,
    getLightOpacity: getBlockLightOpacity
};

/**
 * クリック対象(base)が置換可能(overwrite: true)なら同座標へ、そうでなければ隣接座標(target)へ配置先を解決する
 */
function resolvePlacementTarget(base, target, rawNormal) {
    const baseX = Math.floor(base.x);
    const baseY = Math.floor(base.y);
    const baseZ = Math.floor(base.z);

    const baseRaw = getVoxelAtWorld(baseX, baseY, baseZ, true);
    const baseId = getRawBlockId(baseRaw);
    const baseCfg = getBlockConfiguration(baseId);

    if (baseId !== BLOCK_TYPES.SKY && baseCfg && (baseCfg.overwrite === true || baseCfg.geometryType === "water")) {
        _placementResult.bx = baseX;
        _placementResult.by = baseY;
        _placementResult.bz = baseZ;
        _placementResult.replacingBase = true;
        // クロス形状（45度平面）等の法線で向きが歪まないよう、置換時は上向き法線へ正規化
        _placementResult.effectiveNormal = (baseCfg.geometryType === "cross") ? _replaceUpNormal : rawNormal;
        return _placementResult;
    }

    _placementResult.bx = Math.floor(target.x);
    _placementResult.by = Math.floor(target.y);
    _placementResult.bz = Math.floor(target.z);
    _placementResult.replacingBase = false;
    _placementResult.effectiveNormal = rawNormal;
    return _placementResult;
}

// ======================================================
// 【統一ブロックアップデート基盤】(Minecraft Java Edition NC / PP Update 準拠)
// ======================================================
const MAX_BLOCK_UPDATE_DEPTH = 64;
let _blockUpdateDepth = 0;

const _ppUpdateCtx = {
    x: 0,
    y: 0,
    z: 0,
    blockId: 0,
    state: 0,
    fromX: 0,
    fromY: 0,
    fromZ: 0,
    dx: 0,
    dy: 0,
    dz: 0,
    oldRaw: 0,
    newRaw: 0,
    getRaw: _getWorldRawLoaded,
    getBlockId: _getWorldBlockIdLoaded,
    setBlock: null,
    scheduleTick: null
};

const _ncUpdateCtx = {
    x: 0,
    y: 0,
    z: 0,
    blockId: 0,
    state: 0,
    fromX: 0,
    fromY: 0,
    fromZ: 0,
    dx: 0,
    dy: 0,
    dz: 0,
    currentTick: 0,
    engine: null,
    getRaw: _getWorldRawLoaded,
    getBlockId: _getWorldBlockIdLoaded,
    setBlock: null,
    notifyBlock: null,
    scheduleTick: null
};

/**
 * PP アップデート（Post-Placement / BlockState 変化通知）
 * (fx, fy, fz) の BlockState が oldRaw -> newRaw へ変わったことを周囲6隣接へ通知する（オブザーバー等用）
 */
function notifyNeighborsPP(fx, fy, fz, oldRaw, newRaw) {
    if (oldRaw === newRaw || _blockUpdateDepth >= MAX_BLOCK_UPDATE_DEPTH) return;
    _blockUpdateDepth++;
    try {
        for (let i = 0; i < 6; i++) {
            const nx = fx + _NEIGHBOR_6_DX[i];
            const ny = fy + _NEIGHBOR_6_DY[i];
            const nz = fz + _NEIGHBOR_6_DZ[i];
            if (ny < 0 || ny >= CHUNK_HEIGHT) continue;

            const nRaw = _getWorldRawLoaded(nx, ny, nz);
            if (nRaw <= 0) continue;

            const nId = getRawBlockId(nRaw);
            const nCfg = _blockConfigFastArray[nId];
            if (!nCfg || typeof nCfg.onShapeUpdate !== "function") continue;

            _ppUpdateCtx.x = nx;
            _ppUpdateCtx.y = ny;
            _ppUpdateCtx.z = nz;
            _ppUpdateCtx.blockId = nId;
            _ppUpdateCtx.state = getRawLocalState(nRaw);
            _ppUpdateCtx.fromX = fx;
            _ppUpdateCtx.fromY = fy;
            _ppUpdateCtx.fromZ = fz;
            _ppUpdateCtx.dx = fx - nx;
            _ppUpdateCtx.dy = fy - ny;
            _ppUpdateCtx.dz = fz - nz;
            _ppUpdateCtx.oldRaw = oldRaw;
            _ppUpdateCtx.newRaw = newRaw;
            _ppUpdateCtx.setBlock = setWorldBlock;
            _ppUpdateCtx.scheduleTick = (delay, type = "redstone_device", priority = -1, payload = 0) => {
                TickScheduler.schedule(nx, ny, nz, delay, type, priority, payload);
            };
            nCfg.onShapeUpdate(_ppUpdateCtx);
        }
    } finally {
        _blockUpdateDepth--;
    }
}

/**
 * NC アップデート（Neighbor Changed 通知）
 * (fx, fy, fz) が変化したことを周囲6隣接の onBlockUpdate へ通知する（ピストン・BUD・落下ブロック用）
 */
function notifyNeighborsNC(fx, fy, fz) {
    if (_blockUpdateDepth >= MAX_BLOCK_UPDATE_DEPTH) return;
    _blockUpdateDepth++;
    try {
        for (let i = 0; i < 6; i++) {
            const nx = fx + _NEIGHBOR_6_DX[i];
            const ny = fy + _NEIGHBOR_6_DY[i];
            const nz = fz + _NEIGHBOR_6_DZ[i];
            if (ny < 0 || ny >= CHUNK_HEIGHT) continue;

            const nRaw = _getWorldRawLoaded(nx, ny, nz);
            if (nRaw <= 0) continue;

            const nId = getRawBlockId(nRaw);
            const nCfg = _blockConfigFastArray[nId];
            if (!nCfg || typeof nCfg.onBlockUpdate !== "function") continue;

            _ncUpdateCtx.x = nx;
            _ncUpdateCtx.y = ny;
            _ncUpdateCtx.z = nz;
            _ncUpdateCtx.blockId = nId;
            _ncUpdateCtx.state = getRawLocalState(nRaw);
            _ncUpdateCtx.fromX = fx;
            _ncUpdateCtx.fromY = fy;
            _ncUpdateCtx.fromZ = fz;
            _ncUpdateCtx.dx = fx - nx;
            _ncUpdateCtx.dy = fy - ny;
            _ncUpdateCtx.dz = fz - nz;
            _ncUpdateCtx.currentTick = worldTickCount;
            _ncUpdateCtx.engine = RedstoneEngine;
            _ncUpdateCtx.setBlock = setWorldBlock;
            _ncUpdateCtx.notifyBlock = notifyWorldBlockChanged;
            _ncUpdateCtx.scheduleTick = (delay, type = "redstone_device", priority = -1, payload = 0) => {
                TickScheduler.schedule(nx, ny, nz, delay, type, priority, payload);
            };
            nCfg.onBlockUpdate(_ncUpdateCtx);
        }
    } finally {
        _blockUpdateDepth--;
    }
}

/**
 * ワールド上のブロックを安全に書き換え、光源・チャンク・BlockEntity・NC/PPアップデート・回路・流体を一括連動させる統一API
 * （ピストン押し出し・オブザーバー・今後のコマンド/構造物変更の共通入口）
 */
function setWorldBlock(wx, wy, wz, newRaw, options = null) {
    const bx = wx | 0;
    const by = wy | 0;
    const bz = wz | 0;
    if (by < 0 || by >= CHUNK_HEIGHT) return false;

    const persist = options ? (options.persist !== false) : true;
    const notifyNC = options ? (options.notifyNC !== false) : true;
    const notifyPP = options ? (options.notifyPP !== false) : true;
    const notifyRedstone = options ? (options.notifyRedstone !== false) : true;
    const notifyFluid = options ? (options.notifyFluid !== false) : true;

    const oldRaw = _getWorldRawLoaded(bx, by, bz);
    if (oldRaw < 0) return false;

    const packed = newRaw & 0xFFFF;
    if (oldRaw === packed) return false;

    const oldId = getRawBlockId(oldRaw);
    const newId = getRawBlockId(packed);

    // ブロック書き込み・光源更新・チャンク更新・BlockEntity破棄（PP通知は下の統一手順で1回だけ実行）
    const changed = setBlockFromWorldTick(bx, by, bz, packed, persist, false);
    if (!changed) return false;

    if (oldId !== newId) {
        TickScheduler.cancelAt(bx, by, bz);
        const newCfg = _blockConfigFastArray[newId];
        if (newCfg && newCfg.blockEntityType) {
            BlockEntityManager.create(bx, by, bz, newCfg.blockEntityType);
        }
    }

    if (notifyPP) {
        notifyNeighborsPP(bx, by, bz, oldRaw, packed);
    }

    if (notifyNC && _blockUpdateDepth < MAX_BLOCK_UPDATE_DEPTH) {
        _blockUpdateDepth++;
        try {
            const extraCoords = updateNeighborBlockStates(bx, by, bz, _cascadeLightDirtySet);
            flushCascadeLightUpdates();
            notifyNeighborsNC(bx, by, bz);

            if (notifyRedstone) RedstoneEngine.onBlockChanged(bx, by, bz, oldRaw);
            if (notifyFluid) FluidEngine.onBlockChanged(bx, by, bz);
            FlameEngine.onBlockChanged(bx, by, bz);
            checkFallingBlocksNear(bx, by, bz);

            for (let i = 0; i < extraCoords.length; i++) {
                const pos = extraCoords[i];
                TickScheduler.cancelAt(pos.x, pos.y, pos.z);
                notifyNeighborsNC(pos.x, pos.y, pos.z);
                if (notifyRedstone) RedstoneEngine.onBlockChanged(pos.x, pos.y, pos.z, pos.oldRaw || 0);
                if (notifyFluid) FluidEngine.onBlockChanged(pos.x, pos.y, pos.z);
                FlameEngine.onBlockChanged(pos.x, pos.y, pos.z);
                checkFallingBlocksNear(pos.x, pos.y, pos.z);
                requestBlockSectionUpdate(pos.x, pos.y, pos.z);
            }
        } finally {
            _blockUpdateDepth--;
        }
    }

    return true;
}

/**
 * ブロックの書き換えを一切行わず、PP / NC / 隣接同期 / レッドストーン / 流体通知のみを安全に発火する
 * （ピストンの一括移動後に、連鎖動作した別ピストンの状態を上書きしないための専用通知API）
 */
function notifyWorldBlockChanged(wx, wy, wz, oldRaw = 0, newRaw = null) {
    const bx = wx | 0, by = wy | 0, bz = wz | 0;
    if (by < 0 || by >= CHUNK_HEIGHT) return;

    const currentRaw = (newRaw !== null && newRaw !== undefined)
        ? (newRaw & 0xFFFF)
        : _getWorldRawLoaded(bx, by, bz);
    if (currentRaw < 0) return;

    if ((oldRaw & 0xFFFF) !== currentRaw) {
        notifyNeighborsPP(bx, by, bz, oldRaw & 0xFFFF, currentRaw);
    }

    if (_blockUpdateDepth < MAX_BLOCK_UPDATE_DEPTH) {
        _blockUpdateDepth++;
        try {
            const extraCoords = updateNeighborBlockStates(bx, by, bz, _cascadeLightDirtySet);
            flushCascadeLightUpdates();
            notifyNeighborsNC(bx, by, bz);
            RedstoneEngine.onBlockChanged(bx, by, bz, oldRaw);
            FluidEngine.onBlockChanged(bx, by, bz);
            FlameEngine.onBlockChanged(bx, by, bz);
            checkFallingBlocksNear(bx, by, bz);

            for (let i = 0; i < extraCoords.length; i++) {
                const pos = extraCoords[i];
                TickScheduler.cancelAt(pos.x, pos.y, pos.z);
                notifyNeighborsNC(pos.x, pos.y, pos.z);
                RedstoneEngine.onBlockChanged(pos.x, pos.y, pos.z, pos.oldRaw || 0);
                FluidEngine.onBlockChanged(pos.x, pos.y, pos.z);
                FlameEngine.onBlockChanged(pos.x, pos.y, pos.z);
                checkFallingBlocksNear(pos.x, pos.y, pos.z);
                requestBlockSectionUpdate(pos.x, pos.y, pos.z);
            }
        } finally {
            _blockUpdateDepth--;
        }
    }
}

/**
 * ブロック設置・破壊後に自身および周囲6近傍の接続同期・支持チェック・宣言的 onNeighborChange を一括処理する
 * @returns {Array<{x: number, y: number, z: number}>} 追加でチャンク更新が必要になった座標リスト
 */
const _cascadeLightDirtySet = new Map();

function flushCascadeLightUpdates() {
    if (_cascadeLightDirtySet.size === 0) return;
    for (const [dKey, dMask] of _cascadeLightDirtySet.entries()) {
        if (loadedChunks.has(dKey)) {
            requestChunkUpdateMaskByKey(dKey, dMask);
        }
    }
    _cascadeLightDirtySet.clear();
}

function updateNeighborBlockStates(originX, originY, originZ, outLightDirty = _lightDirtySet) {
    _cascadeVisited.clear();
    let extraCoords = null;

    let head = 0;
    let tail = 0;

    const enqueue = (x, y, z) => {
        if (y < 0 || y >= CHUNK_HEIGHT || tail >= _CASCADE_MAX_NODES) return;
        const hash = getVoxelHash(x, y, z);
        if (_cascadeVisited.has(hash)) return;
        _cascadeVisited.add(hash);
        _cascadeQueueX[tail] = x;
        _cascadeQueueY[tail] = y;
        _cascadeQueueZ[tail] = z;
        tail++;
    };

    // 変更点自身と周囲6近傍を初期キューに積む
    enqueue(originX, originY, originZ);
    for (let i = 0; i < 6; i++) {
        enqueue(originX + _NEIGHBOR_6_DX[i], originY + _NEIGHBOR_6_DY[i], originZ + _NEIGHBOR_6_DZ[i]);
    }

    while (head < tail) {
        const wx = _cascadeQueueX[head];
        const wy = _cascadeQueueY[head];
        const wz = _cascadeQueueZ[head];
        head++;

        const raw = getVoxelAtWorld(wx, wy, wz, true);
        const id = getRawBlockId(raw);
        if (id === BLOCK_TYPES.SKY) continue;

        const meta = getRawLocalState(raw);
        const cfg = getBlockConfiguration(id);
        if (!cfg) continue;

        // 1. 宣言的 autoSyncConnection 対象ブロックの接続メタデータを保存データへ自動同期
        if (cfg.autoSyncConnection) {
            const newMask = getConnectionMask(wx, wy, wz, cfg.geometryType);
            if (newMask !== meta) {
                const cx = wx >> 4;
                const cz = wz >> 4;
                ChunkSaveManager.setBlock(cx, cz, wx & 15, wy, wz & 15, packRawBlock(id, newMask));
                if (wx !== originX || wy !== originY || wz !== originZ) {
                    if (!extraCoords) extraCoords = [];
                    extraCoords.push({ x: wx, y: wy, z: wz, oldRaw: raw });
                }
            }
            continue;
        }

        // 2. 支持依存ブロック（ハシゴ・カーペット・植物等）が支持を失っていれば破壊して周囲へ連鎖
        if (isSupportDependentBlock(id) && !canPlaceBlockAt(id, meta, wx, wy, wz, _getBlockIdForPlacement, _getRawForPlacement)) {
            const cx = wx >> 4;
            const cz = wz >> 4;
            _particleCenterTmp.set(wx + 0.5, wy + 0.5, wz + 0.5);
            createMinecraftBreakParticles(_particleCenterTmp, id, 0.8, meta);
            if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
                const drops = LootTableEngine.resolveBlockDrops(id, meta);
                for (let d = 0; d < drops.length; d++) {
                    ItemEntityManager.spawnBlockDrop(drops[d].blockId, wx, wy, wz, drops[d].count);
                }
            }
            BlockEntityManager.remove(wx, wy, wz);
            ChunkSaveManager.setBlock(cx, cz, wx & 15, wy, wz & 15, BLOCK_TYPES.SKY);
            updateLightAtBlockChange(wx, wy, wz, raw, BLOCK_TYPES.SKY, outLightDirty);

            if (wx !== originX || wy !== originY || wz !== originZ) {
                if (!extraCoords) extraCoords = [];
                extraCoords.push({ x: wx, y: wy, z: wz, oldRaw: raw });
            }

            for (let i = 0; i < 6; i++) {
                enqueue(wx + _NEIGHBOR_6_DX[i], wy + _NEIGHBOR_6_DY[i], wz + _NEIGHBOR_6_DZ[i]);
            }
            continue;
        }

        // 3. 宣言的 onNeighborChange フック（例：草ブロックの snowy 切替、将来ブロックの状態変化など）
        if (typeof cfg.onNeighborChange === "function") {
            _neighborHookCtx.x = wx;
            _neighborHookCtx.y = wy;
            _neighborHookCtx.z = wz;
            _neighborHookCtx.blockId = id;
            _neighborHookCtx.state = meta;

            const result = cfg.onNeighborChange(_neighborHookCtx);
            let nextRaw = raw;

            if (typeof result === "number" && result >= 0) {
                nextRaw = packRawBlock(id, result);
            } else if (result && typeof result === "object" && typeof result.id === "number") {
                const nextState = (result.state !== undefined) ? result.state : 0;
                nextRaw = packRawBlock(result.id, nextState);
            }

            if (nextRaw !== raw) {
                const cx = wx >> 4;
                const cz = wz >> 4;
                ChunkSaveManager.setBlock(cx, cz, wx & 15, wy, wz & 15, nextRaw);
                updateLightAtBlockChange(wx, wy, wz, raw, nextRaw, outLightDirty);

                if (wx !== originX || wy !== originY || wz !== originZ) {
                    if (!extraCoords) extraCoords = [];
                    extraCoords.push({ x: wx, y: wy, z: wz, oldRaw: raw });
                }

                for (let i = 0; i < 6; i++) {
                    enqueue(wx + _NEIGHBOR_6_DX[i], wy + _NEIGHBOR_6_DY[i], wz + _NEIGHBOR_6_DZ[i]);
                }
            }
        }
    }

    return extraCoords || _EMPTY_EXTRA_COORDS;
}

const _updatedChunkSetTmp = new Set();

// ======================================================
// 【サバイバル硬度ベース採掘＆ひび割れステートマシン】
// ======================================================
let isMiningHeld = false;
let miningCooldown = 0;
const miningState = {
    active: false,
    x: 0,
    y: 0,
    z: 0,
    blockId: 0,
    progress: 0,
    swingTimer: 0,
    particleTimer: 0
};

function resetMiningState() {
    miningState.active = false;
    miningState.progress = 0;
    miningState.swingTimer = 0;
    miningState.particleTimer = 0;
    MiningOverlay.hide();
}

// ======================================================
// 【弓の引き絞りチャージ＆発射システム】(Java Edition BowItem.java 準拠)
// ======================================================
const bowChargeState = {
    active: false,
    elapsed: 0,      // 秒（1.0秒 = 20 ticks でフルチャージ）
    pullStage: -1    // -1:待機, 0:引き始め, 1:中引き(>=0.65), 2:フル(>=0.9)
};

const _bowChargeBarWrap = (() => {
    const wrap = document.createElement("div");
    wrap.id = "mc-bow-charge-bar";
    wrap.style.cssText =
        "position:fixed;left:50%;top:calc(50% + 20px);transform:translateX(-50%);" +
        "width:52px;height:6px;background:rgba(0,0,0,0.65);border:1px solid rgba(255,255,255,0.45);" +
        "pointer-events:none;z-index:1600;display:none;";
    const fill = document.createElement("div");
    fill.style.cssText = "height:100%;width:0%;background:#e0e0e0;transition:none;";
    wrap.appendChild(fill);
    document.body.appendChild(wrap);
    return { wrap, fill };
})();

/**
 * Java Edition BowItem#getPowerForTime 完全準拠 (chargeTicks = elapsed * 20)
 */
function computeJavaBowPower(chargeSeconds) {
    let f = Math.max(0, chargeSeconds);
    f = (f * f + f * 2.0) / 3.0;
    return f > 1.0 ? 1.0 : f;
}

function updateBowChargeUI() {
    FirstPersonHand.setBowPullState(bowChargeState.active, bowChargeState.elapsed, bowChargeState.pullStage);
    if (!bowChargeState.active) {
        if (_bowChargeBarWrap.wrap.style.display !== "none") {
            _bowChargeBarWrap.wrap.style.display = "none";
        }
        return;
    }
    const power = computeJavaBowPower(bowChargeState.elapsed);
    _bowChargeBarWrap.wrap.style.display = "block";
    _bowChargeBarWrap.fill.style.width = `${Math.round(power * 100)}%`;
    _bowChargeBarWrap.fill.style.background = (power >= 0.98) ? "#ffff55" : "#e8e8e8";
}

function cancelBowCharge() {
    if (!bowChargeState.active && bowChargeState.elapsed === 0) return;
    bowChargeState.active = false;
    bowChargeState.elapsed = 0;
    bowChargeState.pullStage = -1;
    updateBowChargeUI();
}

function canStartBowCharge() {
    if (PlayerData.data.gameMode === GAME_MODES.SPECTATOR) return false;
    const cfg = _blockConfigFastArray[activeBlockType];
    if (!cfg || cfg.isBow !== true) return false;

    // スニーク中でないとき、チェスト・作業台・レバー等へ照準していればブロック操作を優先
    if (!sneakActive) {
        camera.getWorldDirection(_workVec3_CamDir);
        const hit = raycastVoxel(camera.position, _workVec3_CamDir, BLOCK_INTERACT_RANGE, false);
        if (hit) {
            const hitCfg = _blockConfigFastArray[hit.blockId];
            if (hitCfg && typeof hitCfg.onInteract === "function") return false;
        }
    }
    return true;
}

function setBowChargeHeld(active, cancelled = false) {
    if (active) {
        if (!canStartBowCharge()) return;
        if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL && !InventoryUI.hasItemKey("ARROW", 1)) {
            addChatMessage("矢がありません", "#ffaa55");
            return;
        }
        bowChargeState.active = true;
        bowChargeState.elapsed = 0;
        bowChargeState.pullStage = 0;
        updateBowChargeUI();
        return;
    }

    if (!bowChargeState.active) return;

    const heldSeconds = bowChargeState.elapsed;
    bowChargeState.active = false;
    bowChargeState.elapsed = 0;
    bowChargeState.pullStage = -1;
    updateBowChargeUI();

    if (cancelled || isPaused || isInventoryOpen || isContainerOpen) return;
    const cfg = _blockConfigFastArray[activeBlockType];
    if (!cfg || cfg.isBow !== true) return;

    const power = computeJavaBowPower(heldSeconds);
    if (power < 0.1) return;

    if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
        if (!InventoryUI.consumeItemKey("ARROW", 1)) return;
    }

    camera.getWorldDirection(_workVec3_CamDir);
    const fired = EntityManager.spawnPlayerArrow(
        camera.position.x,
        camera.position.y,
        camera.position.z,
        _workVec3_CamDir.x,
        _workVec3_CamDir.y,
        _workVec3_CamDir.z,
        power
    );
    if (fired) {
        FirstPersonHand.triggerSwing();
        if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
            const wearRes = InventoryUI.damageSelectedTool(1);
            if (wearRes && wearRes.broken) {
                addChatMessage("bow が壊れました", "#ffaa55");
            }
        }
    }
}

function updateBowCharge(delta) {
    if (!bowChargeState.active) return;
    const cfg = _blockConfigFastArray[activeBlockType];
    if (!cfg || cfg.isBow !== true || isPaused || isInventoryOpen || isContainerOpen) {
        cancelBowCharge();
        return;
    }
    bowChargeState.elapsed = Math.min(1.5, bowChargeState.elapsed + delta);
    const ratio = Math.min(1.0, bowChargeState.elapsed);
    bowChargeState.pullStage = (ratio >= 0.9) ? 2 : (ratio >= 0.65 ? 1 : 0);
    updateBowChargeUI();
}

// ======================================================
// 【食事システム ＆ Beta 1.8 / Java Edition 準拠 満腹度・体力自然回復】
// ======================================================
const eatState = {
    active: false,
    elapsed: 0,
    duration: 1.6,
    particleTimer: 0
};

function ensureHungerState() {
    const d = PlayerData.data;
    if (!Number.isFinite(d.foodSaturation)) d.foodSaturation = 5.0;
    if (!Number.isFinite(d.foodExhaustion)) d.foodExhaustion = 0.0;
    if (!Number.isFinite(d.foodTickTimer)) d.foodTickTimer = 0;
    if (!Number.isFinite(d.hungerEffectTicks)) d.hungerEffectTicks = 0;
    return d;
}

function resetPlayerHungerState() {
    const d = PlayerData.data;
    d.foodLevel = 20;
    d.foodSaturation = 5.0;
    d.foodExhaustion = 0.0;
    d.foodTickTimer = 0;
    d.hungerEffectTicks = 0;
}

function addPlayerExhaustion(amount) {
    if (PlayerData.data.gameMode !== GAME_MODES.SURVIVAL || amount <= 0) return;
    const d = ensureHungerState();
    d.foodExhaustion = Math.min(40.0, d.foodExhaustion + amount);
}

function cancelEatState() {
    if (!eatState.active && eatState.elapsed === 0) return;
    eatState.active = false;
    eatState.elapsed = 0;
    eatState.particleTimer = 0;
    FirstPersonHand.setEatState(false, 0, eatState.duration);
}

function canStartEating() {
    if (PlayerData.data.gameMode === GAME_MODES.SPECTATOR) return false;
    const cfg = _blockConfigFastArray[activeBlockType];
    if (!cfg || cfg.isFood !== true) return false;

    // サバイバル時は満腹度20未満（または alwaysEdible）のときだけ食べられる
    if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
        if (PlayerData.data.foodLevel >= 20 && cfg.alwaysEdible !== true) return false;
        const heldSlot = InventoryUI.getSelectedSlotItem();
        if (!heldSlot || heldSlot.count <= 0) return false;
    }

    // スニーク中でないとき、チェスト・かまど・作業台等へ照準していればブロック操作を優先
    if (!sneakActive) {
        camera.getWorldDirection(_workVec3_CamDir);
        const hit = raycastVoxel(camera.position, _workVec3_CamDir, BLOCK_INTERACT_RANGE, false);
        if (hit) {
            const hitCfg = _blockConfigFastArray[hit.blockId];
            if (hitCfg && typeof hitCfg.onInteract === "function") return false;
        }
    }
    return true;
}

function canStartRightHoldUse() {
    return canStartBowCharge() || canStartEating();
}

function setRightHoldUse(active, cancelled = false) {
    if (active) {
        if (canStartBowCharge()) {
            cancelEatState();
            setBowChargeHeld(true, false);
            return;
        }
        if (canStartEating()) {
            cancelBowCharge();
            const cfg = _blockConfigFastArray[activeBlockType];
            eatState.active = true;
            eatState.elapsed = 0;
            eatState.duration = (cfg && Number.isFinite(cfg.eatDuration)) ? cfg.eatDuration : 1.6;
            eatState.particleTimer = 0.25;
            FirstPersonHand.setEatState(true, 0, eatState.duration);
        }
        return;
    }

    if (bowChargeState.active) {
        setBowChargeHeld(false, cancelled);
    }
    if (eatState.active) {
        cancelEatState();
    }
}

function finishEatingHeldFood(cfg) {
    const d = ensureHungerState();
    const nutrition = cfg.foodNutrition ?? 2;
    const satAdd = cfg.foodSaturation ?? (nutrition * 0.6);

    if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
        if (!InventoryUI.consumeSelectedSlot(1)) return;
    }

    d.foodLevel = Math.min(20, (d.foodLevel | 0) + nutrition);
    d.foodSaturation = Math.min(d.foodLevel, d.foodSaturation + satAdd);

    if (cfg.hungerEffectChance && Math.random() < cfg.hungerEffectChance) {
        d.hungerEffectTicks = Math.max(d.hungerEffectTicks, 600); // 30秒間の空腹（食中毒）
        addChatMessage(`${cfg.name} を食べてお腹を壊した... (30秒)`, "#a3d955");
    } else {
        addChatMessage(`${cfg.name} を食べた (満腹度: ${d.foodLevel}/20)`, "#88ff88");
    }
    ContainerUI.updateSurvivalHUD(PlayerData.data, isEyeInWater);
}

function updateEating(delta) {
    if (!eatState.active) return;
    const cfg = _blockConfigFastArray[activeBlockType];
    if (
        !cfg ||
        cfg.isFood !== true ||
        isPaused ||
        isInventoryOpen ||
        isContainerOpen ||
        (PlayerData.data.gameMode === GAME_MODES.SURVIVAL && PlayerData.data.foodLevel >= 20 && cfg.alwaysEdible !== true)
    ) {
        cancelEatState();
        return;
    }

    eatState.elapsed += delta;
    FirstPersonHand.setEatState(true, eatState.elapsed, eatState.duration);

    // 咀嚼中の細かいクランチパーティクル
    eatState.particleTimer -= delta;
    if (eatState.particleTimer <= 0) {
        eatState.particleTimer = 0.22;
        camera.getWorldDirection(_workVec3_CamDir);
        spawnEffectParticle(
            "smoke",
            camera.position.x + _workVec3_CamDir.x * 0.55 + (Math.random() - 0.5) * 0.14,
            camera.position.y - 0.22 + _workVec3_CamDir.y * 0.45,
            camera.position.z + _workVec3_CamDir.z * 0.55 + (Math.random() - 0.5) * 0.14,
            (Math.random() - 0.5) * 0.04,
            0.03,
            (Math.random() - 0.5) * 0.04,
            0.5
        );
    }

    if (eatState.elapsed >= eatState.duration) {
        finishEatingHeldFood(cfg);
        cancelEatState();
    }
}

/**
 * 固定 20 TPS で実行する Beta 1.8 / Java Edition 準拠の満腹度・体力自然回復・空腹ダメージ
 */
function stepPlayerHungerAndRegen() {
    if (PlayerData.data.gameMode !== GAME_MODES.SURVIVAL) return;
    const d = ensureHungerState();

    // 食中毒（腐った肉・生鶏肉）による追加消耗
    if (d.hungerEffectTicks > 0) {
        d.hungerEffectTicks--;
        d.foodExhaustion += 0.005;
    }

    // 1. 消耗値 (Exhaustion) >= 4.0 で隠し満腹度 -> 満腹度の順に 1 減少
    if (d.foodExhaustion >= 4.0) {
        d.foodExhaustion -= 4.0;
        if (d.foodSaturation > 0) {
            d.foodSaturation = Math.max(0.0, d.foodSaturation - 1.0);
        } else if (d.foodLevel > 0) {
            d.foodLevel = Math.max(0, (d.foodLevel | 0) - 1);
        }
    }

    // 2. 満腹度 18 以上で 80 ticks (4秒) ごとに HP +1 自然回復
    if (d.foodLevel >= 18 && d.health > 0 && d.health < d.maxHealth) {
        d.foodTickTimer++;
        if (d.foodTickTimer >= 80) {
            d.health = Math.min(d.maxHealth, d.health + 1);
            d.foodExhaustion += 3.0;
            d.foodTickTimer = 0;
        }
    } else if (d.foodLevel <= 0) {
        // 3. 満腹度 0 で 80 ticks (4秒) ごとに空腹ダメージ -1（ノーマル準拠で HP 1 まで）
        d.foodTickTimer++;
        if (d.foodTickTimer >= 80) {
            if (d.health > 1) {
                d.health = Math.max(1, d.health - 1);
                addChatMessage(`空腹でダメージ -1 (HP: ${Math.ceil(d.health)}/20)`, "#ff8855");
            }
            d.foodTickTimer = 0;
        }
    } else {
        d.foodTickTimer = 0;
    }
}

// ======================================================
// 【Beta 1.8 準拠 ベッド就寝・朝スキップ ＆ リスポーン地点管理】
// ======================================================
const sleepState = {
    active: false,
    elapsed: 0,
    duration: 1.4,
    bedInfo: null
};

const _sleepFadeOverlayEl = (() => {
    const el = document.createElement("div");
    el.id = "mc-sleep-fade-overlay";
    el.style.cssText =
        "position:fixed;inset:0;background:#000;opacity:0;pointer-events:none;" +
        "z-index:2200;display:none;align-items:center;justify-content:center;" +
        "color:#fff;font-family:monospace,sans-serif;font-size:18px;text-shadow:2px 2px 0 #000;";
    el.textContent = "おやすみなさい...";
    document.body.appendChild(el);
    return el;
})();

function cancelSleepState() {
    sleepState.active = false;
    sleepState.elapsed = 0;
    sleepState.bedInfo = null;
    if (_sleepFadeOverlayEl.style.display !== "none") {
        _sleepFadeOverlayEl.style.display = "none";
        _sleepFadeOverlayEl.style.opacity = "0";
    }
}

function isSafeStandPos(wx, wy, wz) {
    if (wy < 1 || wy + 1 >= CHUNK_HEIGHT) return false;
    const floorId = getVoxelAtWorld(wx, wy - 1, wz, false);
    const floorCfg = _blockConfigFastArray[floorId];
    if (!floorCfg || floorCfg.collision === false) return false;
    if (floorId === BLOCK_TYPES.LAVA || (BLOCK_TYPES.CACTUS && floorId === BLOCK_TYPES.CACTUS)) return false;

    for (let dy = 0; dy <= 1; dy++) {
        const bid = getVoxelAtWorld(wx, wy + dy, wz, false);
        if (bid === BLOCK_TYPES.SKY) continue;
        if (bid === BLOCK_TYPES.LAVA || (BLOCK_TYPES.FIRE && bid === BLOCK_TYPES.FIRE) || (BLOCK_TYPES.CACTUS && bid === BLOCK_TYPES.CACTUS)) {
            return false;
        }
        const cfg = _blockConfigFastArray[bid];
        if (cfg && cfg.collision !== false) return false;
    }
    return true;
}

function findSafeBedWakePos(bx, by, bz) {
    const ring = [
        [1, 0], [-1, 0], [0, 1], [0, -1],
        [1, 1], [1, -1], [-1, 1], [-1, -1],
        [2, 0], [-2, 0], [0, 2], [0, -2]
    ];
    for (let i = 0; i < ring.length; i++) {
        const tx = bx + ring[i][0];
        const tz = bz + ring[i][1];
        if (isSafeStandPos(tx, by, tz)) return { x: tx + 0.5, y: by + 0.05, z: tz + 0.5 };
        if (isSafeStandPos(tx, by + 1, tz)) return { x: tx + 0.5, y: by + 1.05, z: tz + 0.5 };
        if (isSafeStandPos(tx, by - 1, tz)) return { x: tx + 0.5, y: by - 0.95, z: tz + 0.5 };
    }
    return { x: bx + 0.5, y: by + 0.65, z: bz + 0.5 };
}

function trySleepAtBed(bedInfo) {
    if (!bedInfo || sleepState.active) return;

    // 1. Beta 1.8 準拠: 夜間のみ就寝可能 (12542..23460 ticks)
    const t = ((gameTime % TICKS_PER_DAY) + TICKS_PER_DAY) % TICKS_PER_DAY;
    if (t < 12542 || t > 23460) {
        addChatMessage("夜しか眠れません", "#ffff55");
        return;
    }

    // 2. 距離チェック（ベッドから約4m以内）
    const dBed = Math.hypot(
        player.position.x - (bedInfo.headX + 0.5),
        player.position.y - bedInfo.headY,
        player.position.z - (bedInfo.headZ + 0.5)
    );
    if (dBed > 4.2) {
        addChatMessage("ベッドから離れすぎています", "#ffaa55");
        return;
    }

    // 3. Java Edition 準拠: 周囲 8m (高さ ±5m) 以内に敵対モブがいる場合は就寝不可
    const ents = EntityManager.entities;
    for (let i = 0; i < ents.length; i++) {
        const e = ents[i];
        if (!e || e.deathTime > 0 || !e.def || e.def.category !== "monster") continue;
        if (
            Math.abs(e.x - (bedInfo.headX + 0.5)) <= 8.0 &&
            Math.abs(e.z - (bedInfo.headZ + 0.5)) <= 8.0 &&
            Math.abs(e.y - bedInfo.headY) <= 5.0
        ) {
            addChatMessage("近くにモンスターがいるため眠れません", "#ffaa55");
            return;
        }
    }

    // 4. 就寝開始＆リスポーン地点を設定
    PlayerData.data.spawnPoint = {
        x: bedInfo.headX | 0,
        y: bedInfo.headY | 0,
        z: bedInfo.headZ | 0,
        dimension: "minecraft:overworld"
    };

    cancelBowCharge();
    cancelEatState();
    resetMiningState();
    releaseAllActiveInputs();

    sleepState.active = true;
    sleepState.elapsed = 0;
    sleepState.bedInfo = bedInfo;
    _sleepFadeOverlayEl.style.display = "flex";
    _sleepFadeOverlayEl.style.opacity = "0";
}

function updateSleeping(delta) {
    if (!sleepState.active) return;
    sleepState.elapsed += delta;

    const half = sleepState.duration * 0.65;
    const alpha = Math.min(0.92, (sleepState.elapsed / half) * 0.92);
    _sleepFadeOverlayEl.style.opacity = alpha.toFixed(3);

    if (sleepState.elapsed >= sleepState.duration) {
        const info = sleepState.bedInfo;
        // 朝 (06:00 = 0 ticks) へスキップし、全チャンクの天空光へ即時反映
        gameTime = 0;
        updateGlobalSkyLight(gameTime);
        SkySystem.update(gameTime);

        if (info) {
            const wake = findSafeBedWakePos(info.headX, info.headY, info.headZ);
            player.position.set(wake.x, wake.y, wake.z);
            player.prevPosition.copy(player.position);
            player.velocity.set(0, 0, 0);
        }

        cancelSleepState();
        addChatMessage("朝になりました（リスポーン地点を設定しました）", "#88ff88");
    }
}

/**
 * サバイバル死亡時の統一リスポーン処理（ベッド有効チェック＋初期スポーンフォールバック）
 */
function respawnPlayer() {
    PlayerData.data.health = PlayerData.data.maxHealth;
    resetPlayerHungerState();
    PlayerData.data.fireTicks = 0;
    PlayerData.data.air = PlayerData.data.maxAir;
    PlayerData.data.fallDistance = 0;
    envHurtInvulnTicks = 20;
    cancelBowCharge();
    cancelEatState();
    cancelSleepState();

    const sp = PlayerData.data.spawnPoint;
    if (sp && BLOCK_TYPES.RED_BED) {
        const bedId = getVoxelAtWorld(sp.x, sp.y, sp.z, false);
        if (bedId === BLOCK_TYPES.RED_BED) {
            const wake = findSafeBedWakePos(sp.x, sp.y, sp.z);
            player.position.set(wake.x, wake.y, wake.z);
            player.prevPosition.copy(player.position);
            player.velocity.set(0, 0, 0);
            addChatMessage("ベッドでリスポーンしました", "#ffff55");
            return;
        }
        PlayerData.data.spawnPoint = null;
        addChatMessage("リスポーン用のベッドが見つかりませんでした", "#ffaa55");
    }

    player.position.set(spawnX, Math.max(getTerrainHeight(spawnX, spawnZ), SEA_LEVEL + 2) + 2, spawnZ);
    player.prevPosition.copy(player.position);
    player.velocity.set(0, 0, 0);
    addChatMessage("リスポーンしました", "#ffff55");
}

/**
 * Java Edition BlockBehaviour / BlockTags 準拠の適正ツール・必要ティア判定
 * requiresTool=true のブロックは必要ティアの適正ツールが無いと時間 5.0倍 ＆ ドロップ無し
 */
function getBlockHarvestRule(bCfg) {
    if (!bCfg) return { tool: null, requiresTool: false, minTier: 0 };
    const n = bCfg.name || "";

    if (n === "gold_ore" || n === "redstone_ore" || n === "emerald_ore" || n === "diamond_ore") {
        return { tool: "pickaxe", requiresTool: true, minTier: 2 }; // 鉄ピッケル以上
    }
    if (n === "iron_ore" || n === "lapis_ore") {
        return { tool: "pickaxe", requiresTool: true, minTier: 1 }; // 石ピッケル以上
    }
    if (
        n === "stone" || n === "cobblestone" || n === "cobblestone_mossy" ||
        n === "coal_ore" || n === "sandstone" || n === "brick" || n === "furnace" ||
        n === "redstone_block" || n.includes("stone_stairs") || n.includes("stone_slab") ||
        n.includes("brick_slab") || n.includes("piston") || n.includes("observer") ||
        n === "stone_pressure_plate" || n === "stone_button"
    ) {
        return { tool: "pickaxe", requiresTool: true, minTier: 0 }; // 木ピッケル以上
    }
    if (n === "glowstone") {
        return { tool: "pickaxe", requiresTool: false, minTier: 0 };
    }
    if (
        bCfg.isLog || n.includes("plank") || n.includes("oak") || n.includes("birch") ||
        n === "vine" || n === "chest" || n === "crafting_table" || n === "ladder" || n.includes("mushroom_block")
    ) {
        return { tool: "axe", requiresTool: false, minTier: 0 };
    }
    if (n === "dirt" || n === "grass_block" || n === "sand" || n === "gravel" || n === "snow") {
        return { tool: "shovel", requiresTool: false, minTier: 0 };
    }
    if (n.includes("leaves") || n.includes("wool") || n === "vine") {
        return { tool: "shears", requiresTool: false, minTier: 0 };
    }
    return { tool: null, requiresTool: false, minTier: 0 };
}

function canHarvestBlockWithTool(bCfg, heldCfg) {
    const rule = getBlockHarvestRule(bCfg);
    if (!rule.requiresTool) return true;
    if (!heldCfg || heldCfg.toolType !== rule.tool) return false;
    return (heldCfg.toolTier ?? 0) >= rule.minTier;
}

/**
 * 指定座標のブロックを破壊する共通処理（クリエイティブ即時破壊＆サバイバル採掘完了の共通入口）
 */
function breakBlockAt(bx, by, bz) {
    if (by < 0 || by >= CHUNK_HEIGHT) return false;
    const cx = bx >> 4, cz = bz >> 4, lx = bx & 15, lz = bz & 15;
    const voxel = ChunkSaveManager.getBlock(cx, cz, lx, by, lz) ?? getVoxelAtWorld(bx, by, bz, true);
    const voxelIdOnly = getRawBlockId(voxel);
    const voxelMeta = getRawLocalState(voxel);
    if (voxelIdOnly === BLOCK_TYPES.SKY) return false;

    const cfg = getBlockConfiguration(voxelIdOnly);
    if (cfg?.targetblock === false) return false;

    // サバイバル時は岩盤など hardness < 0 を破壊不可
    if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL && cfg && typeof cfg.hardness === "number" && cfg.hardness < 0) {
        return false;
    }

    _workVec3_Center.set(bx + 0.5, by + 0.5, bz + 0.5);
    createMinecraftBreakParticles(_workVec3_Center, voxelIdOnly, 1.0, voxelMeta);
    FirstPersonHand.triggerSwing();

    if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
        addPlayerExhaustion(0.005);
        const heldCfg = _blockConfigFastArray[activeBlockType];
        if (canHarvestBlockWithTool(cfg, heldCfg)) {
            const drops = LootTableEngine.resolveBlockDrops(voxelIdOnly, voxelMeta, heldCfg);
            for (let i = 0; i < drops.length; i++) {
                ItemEntityManager.spawnBlockDrop(drops[i].blockId, bx, by, bz, drops[i].count);
            }
        }
        // Java Edition 準拠: hardness > 0 のブロック破壊でツール耐久値を消費（剣は2、他ツールは1）
        const blockHardness = (cfg && typeof cfg.hardness === "number") ? cfg.hardness : 1.0;
        if (blockHardness > 0 && heldCfg && heldCfg.isTool === true) {
            const wearCost = (heldCfg.toolType === "sword") ? 2 : 1;
            const wearRes = InventoryUI.damageSelectedTool(wearCost);
            if (wearRes && wearRes.broken) {
                addChatMessage(`${heldCfg.name} が壊れました`, "#ffaa55");
            }
        }
    }

    _lightDirtySet.clear();
    BlockEntityManager.remove(bx, by, bz);
    ChunkSaveManager.setBlock(cx, cz, lx, by, lz, BLOCK_TYPES.SKY);
    updateLightAtBlockChange(bx, by, bz, voxel, BLOCK_TYPES.SKY, _lightDirtySet);

    if (cfg && typeof cfg.onDestroy === "function") {
        cfg.onDestroy({
            x: bx,
            y: by,
            z: bz,
            blockId: voxelIdOnly,
            state: voxelMeta,
            getRaw: _getRawForPlacement,
            setBlock: setWorldBlock
        });
    }

    const candidateHash = getVoxelHash(bx, by, bz);
    if (lastPlacedKey === candidateHash) lastPlacedKey = null;

    TickScheduler.cancelAt(bx, by, bz);
    const extraCoords = updateNeighborBlockStates(bx, by, bz);
    notifyNeighborsPP(bx, by, bz, voxel, BLOCK_TYPES.SKY);
    notifyNeighborsNC(bx, by, bz);
    RedstoneEngine.onBlockChanged(bx, by, bz, voxel);
    FluidEngine.onBlockChanged(bx, by, bz);
    FlameEngine.onBlockChanged(bx, by, bz);
    checkFallingBlocksNear(bx, by, bz);

    updateAffectedChunks({ x: bx, y: by, z: bz }, false, _lightDirtySet);

    for (let i = 0; i < extraCoords.length; i++) {
        const pos = extraCoords[i];
        TickScheduler.cancelAt(pos.x, pos.y, pos.z);
        notifyNeighborsNC(pos.x, pos.y, pos.z);
        RedstoneEngine.onBlockChanged(pos.x, pos.y, pos.z, pos.oldRaw || 0);
        FluidEngine.onBlockChanged(pos.x, pos.y, pos.z);
        FlameEngine.onBlockChanged(pos.x, pos.y, pos.z);
        checkFallingBlocksNear(pos.x, pos.y, pos.z);
        updateAffectedChunks(pos, false, null);
    }

    updateTargetBlockDisplay(true);
    return true;
}

/**
 * サバイバルモードの毎フレーム採掘進行（硬度ベース所要時間・ひび割れ10段階・空中/水中ペナルティ）
 */
function updateSurvivalMining(delta) {
    if (miningCooldown > 0) {
        miningCooldown = Math.max(0, miningCooldown - delta);
    }

    if (
        !isMiningHeld ||
        isPaused ||
        isInventoryOpen ||
        isContainerOpen ||
        PlayerData.data.gameMode !== GAME_MODES.SURVIVAL
    ) {
        resetMiningState();
        return;
    }

    if (miningCooldown > 0) {
        MiningOverlay.hide();
        return;
    }

    camera.getWorldDirection(_workVec3_CamDir);
    const hit = raycastVoxel(camera.position, _workVec3_CamDir, BLOCK_INTERACT_RANGE, false);
    if (!hit || hit.blockId === BLOCK_TYPES.SKY) {
        resetMiningState();
        return;
    }

    const cfg = _blockConfigFastArray[hit.blockId];
    if (!cfg || cfg.targetblock === false) {
        resetMiningState();
        return;
    }

    // ターゲットが変わったら進行度をリセットし、対象ブロックの LootTable を先読み
    if (
        !miningState.active ||
        miningState.x !== hit.x ||
        miningState.y !== hit.y ||
        miningState.z !== hit.z ||
        miningState.blockId !== hit.blockId
    ) {
        miningState.active = true;
        miningState.x = hit.x;
        miningState.y = hit.y;
        miningState.z = hit.z;
        miningState.blockId = hit.blockId;
        miningState.progress = 0;
        miningState.swingTimer = 0;
        miningState.particleTimer = 0;
        LootTableEngine.prefetchBlockLoot(hit.blockId);
    }

    const hardness = (typeof cfg.hardness === "number") ? cfg.hardness : 1.0;

    // 岩盤など破壊不能ブロック (hardness < 0)
    if (hardness < 0) {
        miningState.swingTimer -= delta;
        if (miningState.swingTimer <= 0) {
            FirstPersonHand.triggerSwing();
            miningState.swingTimer = 0.25;
        }
        MiningOverlay.hide();
        return;
    }

    // 即時破壊ブロック (hardness === 0: 花・草・松明・レッドストーン等)
    if (hardness === 0) {
        breakBlockAt(hit.x, hit.y, hit.z);
        resetMiningState();
        miningCooldown = 0.15;
        return;
    }

    // Java Edition BlockBehaviour#getDestroyProgress 完全準拠:
    //   harvest可能 -> hardness * 1.5 / speedMult
    //   harvest不可 -> hardness * 5.0 / speedMult
    //   空中または水中 -> speed /= 5
    const heldCfg = _blockConfigFastArray[activeBlockType];
    const rule = getBlockHarvestRule(cfg);
    const canHarvest = canHarvestBlockWithTool(cfg, heldCfg);

    let speedMult = 1.0;
    if (heldCfg && heldCfg.isShears === true) {
        if (cfg.geometryType === "leaves") speedMult = 15.0;
        else if ((cfg.name || "").includes("wool")) speedMult = 5.0;
        else if (cfg.name === "vine") speedMult = 2.0;
    } else if (rule.tool && heldCfg && heldCfg.toolType === rule.tool) {
        speedMult = heldCfg.miningSpeed || 1.0;
    } else if (heldCfg && heldCfg.toolType === "sword" && cfg.geometryType === "leaves") {
        speedMult = 1.5;
    }

    if (!player.onGround) speedMult *= 0.2;
    if (wasUnderwater) speedMult *= 0.2;

    const baseFactor = canHarvest ? 1.5 : 5.0;
    const breakSeconds = Math.max(0.05, (hardness * baseFactor) / speedMult);

    miningState.progress += delta / breakSeconds;

    miningState.swingTimer -= delta;
    if (miningState.swingTimer <= 0) {
        FirstPersonHand.triggerSwing();
        miningState.swingTimer = 0.22;
    }

    miningState.particleTimer -= delta;
    if (miningState.particleTimer <= 0) {
        spawnBlockCrackParticle(hit.point, hit.normal, hit.blockId, hit.metadata);
        miningState.particleTimer = 0.05;
    }

    if (miningState.progress >= 1.0) {
        breakBlockAt(hit.x, hit.y, hit.z);
        resetMiningState();
        miningCooldown = 0.25; // Java Edition 準拠の 5 ticks クールダウン
        return;
    }

    const stage = Math.min(9, Math.floor(miningState.progress * 10));
    MiningOverlay.update(hit, stage);
}

const ENTITY_ATTACK_RANGE = 4.5;

/**
 * Beta 1.8 / Java Edition 準拠の手持ち攻撃力算出
 */
function getHeldAttackDamage() {
    const heldCfg = _blockConfigFastArray[activeBlockType];
    if (!heldCfg || heldCfg.isTool !== true) return 1.0;
    const tier = heldCfg.toolTier ?? 0; // 0:木, 1:石, 2:鉄, 3:ダイヤ
    if (heldCfg.toolType === "sword") {
        return [4.0, 5.0, 6.0, 7.0][tier] ?? 4.0;
    }
    if (heldCfg.toolType === "axe") {
        return [3.0, 4.0, 5.0, 6.0][tier] ?? 3.0;
    }
    if (heldCfg.toolType === "pickaxe") {
        return [2.0, 3.0, 4.0, 5.0][tier] ?? 2.0;
    }
    return 1.5;
}

/**
 * 視線上のモブへの近接攻撃（手前のブロックに遮られている場合は無効）
 * @returns {boolean} モブに命中した場合は true
 */
function tryAttackEntity() {
    if (PlayerData.data.gameMode === GAME_MODES.SPECTATOR) return false;
    camera.getWorldDirection(_workVec3_CamDir);

    const blockHit = raycastVoxel(camera.position, _workVec3_CamDir, ENTITY_ATTACK_RANGE, false);
    const maxDist = blockHit ? blockHit.distance : ENTITY_ATTACK_RANGE;
    const entHit = EntityManager.raycastEntity(camera.position, _workVec3_CamDir, maxDist);
    if (!entHit || !entHit.entity) return false;

    const ent = entHit.entity;
    let damage = getHeldAttackDamage();

    // Beta 1.8 準拠: 落下中のクリティカルヒット（1.5倍ダメージ）
    const isCritical = !player.onGround && !flightMode && !wasUnderwater && !wasInLava && player.velocity.y < -0.05;
    if (isCritical) {
        damage = Math.floor(damage * 1.5) + 1;
    }

    const kbMult = dashActive ? 0.65 : 0.42;
    const hitApplied = EntityManager.damageEntity(ent, damage, {
        knockbackX: _workVec3_CamDir.x,
        knockbackZ: _workVec3_CamDir.z,
        knockback: kbMult
    });

    FirstPersonHand.triggerSwing();

    if (hitApplied && PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
        addPlayerExhaustion(0.1);
        const heldCfg = _blockConfigFastArray[activeBlockType];
        if (heldCfg && heldCfg.isTool === true) {
            const wearCost = (heldCfg.toolType === "sword") ? 1 : 2;
            const wearRes = InventoryUI.damageSelectedTool(wearCost);
            if (wearRes && wearRes.broken) {
                addChatMessage(`${heldCfg.name} が壊れました`, "#ffaa55");
            }
        }
    }

    return true;
}

function interactWithBlock(action) {
    if (action !== "place" && action !== "destroy") return;
    if (PlayerData.data.gameMode === GAME_MODES.SPECTATOR) return;

    if (action === "destroy" && tryAttackEntity()) {
        stopInteraction("left");
        stopInteraction("touch");
        return;
    }

    if (action === "place") {
        const heldCfg = _blockConfigFastArray[activeBlockType];
        if (heldCfg && (heldCfg.isShears === true || heldCfg.isDye === true)) {
            camera.getWorldDirection(_workVec3_CamDir);
            const blockHitForMob = raycastVoxel(camera.position, _workVec3_CamDir, ENTITY_ATTACK_RANGE, false);
            const maxEntDist = blockHitForMob ? blockHitForMob.distance : ENTITY_ATTACK_RANGE;
            const res = EntityManager.interactWithEntity(camera.position, _workVec3_CamDir, maxEntDist, heldCfg);
            if (res && res.handled) {
                FirstPersonHand.triggerSwing();
                if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
                    if (res.toolWear > 0) {
                        const wearRes = InventoryUI.damageSelectedTool(res.toolWear);
                        if (wearRes && wearRes.broken) {
                            addChatMessage(`${heldCfg.name} が壊れました`, "#ffaa55");
                        }
                    }
                    if (res.consumeItem) {
                        InventoryUI.consumeSelectedSlot(1);
                    }
                }
                stopInteraction("right");
                stopInteraction("touch");
                return;
            }
        }
    }

    const EPS = 1e-6;
    const TOP_FACE_THRESHOLD = 0.9;

    // --- 1. 統一ボクセルレイキャスト（黒枠・HUD・操作で100%同一アルゴリズムを使用） ---
    camera.getWorldDirection(_workVec3_CamDir);
    const hit = raycastVoxel(camera.position, _workVec3_CamDir, BLOCK_INTERACT_RANGE, false);
    if (!hit) return;

    // --- 2. ヒット座標および配置先（置換含む）の解決 ---
    const rawNormal = hit.normal;
    _interactBaseVec.set(hit.x, hit.y, hit.z);
    _interactTargetVec.set(hit.x + rawNormal.x, hit.y + rawNormal.y, hit.z + rawNormal.z);

    let bx, by, bz;
    let effectiveNormal = rawNormal;
    let isReplacingBase = false;
    let isSlabMerge = false;

    if (action === "place") {
        const hitCfgForSlab = getBlockConfiguration(hit.blockId);
        if (
            hit.blockId === activeBlockType &&
            hitCfgForSlab && hitCfgForSlab.isSlab === true &&
            hasBlockStateProp(hit.blockId, "type")
        ) {
            const hitSlabType = getBlockStateProp(hit.blockId, hit.metadata, "type");
            if (
                (hitSlabType === "bottom" && rawNormal.y > 0.5) ||
                (hitSlabType === "top" && rawNormal.y < -0.5)
            ) {
                bx = hit.x;
                by = hit.y;
                bz = hit.z;
                effectiveNormal = rawNormal;
                isReplacingBase = true;
                isSlabMerge = true;
            }
        }

        if (!isSlabMerge) {
            const resolved = resolvePlacementTarget(_interactBaseVec, _interactTargetVec, rawNormal);
            bx = resolved.bx;
            by = resolved.by;
            bz = resolved.bz;
            effectiveNormal = resolved.effectiveNormal;
            isReplacingBase = resolved.replacingBase;
        }
    } else {
        bx = hit.x;
        by = hit.y;
        bz = hit.z;
    }

    const candidateHash = getVoxelHash(bx, by, bz);
    _workVec3_Center.set(bx + 0.5, by + 0.5, bz + 0.5);

    // ブロックデータ取得
    const cx = bx >> 4, cz = bz >> 4, lx = bx & 15, lz = bz & 15;
    let voxel = ChunkSaveManager.getBlock(cx, cz, lx, by, lz) ?? getVoxelAtWorld(bx, by, bz, true);
    const voxelIdOnly = getRawBlockId(voxel);
    const cfg = getBlockConfiguration(voxelIdOnly);

    // 側面クリック等で配置先(bx,by,bz)に既に同種の片側スラブがある場合もダブル化合体を許可
    if (
        action === "place" &&
        !isSlabMerge &&
        voxelIdOnly === activeBlockType &&
        cfg && cfg.isSlab === true &&
        hasBlockStateProp(voxelIdOnly, "type") &&
        getBlockStateProp(voxelIdOnly, getRawLocalState(voxel), "type") !== "double"
    ) {
        isSlabMerge = true;
    }

    let playerBox = null;
    try { playerBox = getPlayerAABB(); } catch (e) { }

    // ====================
    // 破壊ロジック
    // ====================
    if (action === "destroy") {
        breakBlockAt(bx, by, bz);
        return;
    }
    // ====================
    // 設置ロジック（クリックした対象ブロック hit 本体の onInteract を最優先評価）
    // ====================
    else if (action === "place") {
        // 隣の配置先マス(cfg)ではなく、実際に視線が当たっている hit.blockId 本体の onInteract を評価する
        const hitCfg = getBlockConfiguration(hit.blockId);
        if (!sneakActive && hitCfg && typeof hitCfg.onInteract === "function") {
            const hCx = hit.x >> 4, hCz = hit.z >> 4;
            const hitRaw = ChunkSaveManager.getBlock(hCx, hCz, hit.x & 15, hit.y, hit.z & 15)
                ?? getVoxelAtWorld(hit.x, hit.y, hit.z, true);
            const hitId = getRawBlockId(hitRaw);
            const currentState = getRawLocalState(hitRaw);

            let hitBE = BlockEntityManager.get(hit.x, hit.y, hit.z);
            if (!hitBE && hitCfg.blockEntityType) {
                hitBE = BlockEntityManager.create(hit.x, hit.y, hit.z, hitCfg.blockEntityType);
            }

            const nextState = hitCfg.onInteract({
                x: hit.x,
                y: hit.y,
                z: hit.z,
                blockId: hitId,
                state: currentState,
                normal: rawNormal,
                point: hit.point,
                activeBlockType,
                blockEntity: hitBE,
                openContainer: (be) => {
                    if (be && ContainerUI) ContainerUI.open(be);
                },
                openCraftingTable: () => {
                    if (InventoryUI && typeof InventoryUI.openCraftingTable === "function") {
                        InventoryUI.openCraftingTable();
                    }
                },
                trySleepAtBed,
                getBlock: _getBlockIdForPlacement,
                getRaw: _getRawForPlacement,
                setBlock: setWorldBlock,
                scheduleTick: (delay, type, priority = 0, payload = 0) =>
                    TickScheduler.schedule(hit.x, hit.y, hit.z, delay, type, priority, payload)
            });

            if (nextState === "consumed") {
                FirstPersonHand.triggerSwing();
                stopInteraction("right");
                stopInteraction("touch");
                return;
            }

            if (typeof nextState === "number" && nextState >= 0) {
                const updatedRaw = packRawBlock(hitId, nextState);
                _lightDirtySet.clear();
                ChunkSaveManager.setBlock(hCx, hCz, hit.x & 15, hit.y, hit.z & 15, updatedRaw);
                updateLightAtBlockChange(hit.x, hit.y, hit.z, hitRaw, updatedRaw, _lightDirtySet);
                updateNeighborBlockStates(hit.x, hit.y, hit.z);
                notifyNeighborsPP(hit.x, hit.y, hit.z, hitRaw, updatedRaw);
                notifyNeighborsNC(hit.x, hit.y, hit.z);
                RedstoneEngine.onBlockChanged(hit.x, hit.y, hit.z);
                checkFallingBlocksNear(hit.x, hit.y, hit.z);
                updateAffectedChunks({ x: hit.x, y: hit.y, z: hit.z }, false, _lightDirtySet);
                updateTargetBlockDisplay(true);
                FirstPersonHand.triggerSwing();
                // 1クリックで綺麗に1段階だけ切り替わるよう長押し連打を停止
                stopInteraction("right");
                stopInteraction("touch");
                return;
            }
        }

        const placeBlockId = activeBlockType;
        const newBlockCfg = getBlockConfiguration(placeBlockId);
        if (!newBlockCfg || placeBlockId === BLOCK_TYPES.SKY) return;

        // Java Edition SpawnEggItem#useOn 準拠: 右クリックで指定モブを召喚
        if (newBlockCfg.isSpawnEgg === true && newBlockCfg.spawnMobType) {
            if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
                const heldSlot = InventoryUI.getSelectedSlotItem();
                if (!heldSlot || heldSlot.count <= 0) return;
            }

            const mobDef = getMobDefinition(newBlockCfg.spawnMobType);
            const mobH = mobDef ? mobDef.height : 1.0;

            let sx, sy, sz;
            if (hitCfg && hitCfg.collision === false) {
                // 草・花など当たり判定のないブロック上は同座標へ召喚
                sx = hit.x + 0.5;
                sy = hit.y;
                sz = hit.z + 0.5;
            } else if (rawNormal.y > 0.5) {
                // 上面クリック（ハーフブロック上面の高さにも自動追従）
                sx = hit.x + 0.5;
                sy = hit.point.y;
                sz = hit.z + 0.5;
            } else if (rawNormal.y < -0.5) {
                // 下面（天井）クリック時はモブの背丈ぶん下げてめり込みを防止
                sx = hit.x + 0.5;
                sy = hit.y - mobH;
                sz = hit.z + 0.5;
            } else {
                // 側面クリック時は隣接マスの底面へ召喚
                sx = hit.x + rawNormal.x + 0.5;
                sy = hit.y;
                sz = hit.z + rawNormal.z + 0.5;
            }

            if (sy < 0 || sy >= CHUNK_HEIGHT) return;

            const spawned = EntityManager.spawn(newBlockCfg.spawnMobType, sx, sy, sz);
            if (spawned) {
                if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
                    InventoryUI.consumeSelectedSlot(1);
                }
                FirstPersonHand.triggerSwing();
            } else {
                console.warn("[SpawnEgg] 召喚失敗:", newBlockCfg.name, "mobType=", newBlockCfg.spawnMobType, "def=", mobDef);
            }
            stopInteraction("right");
            stopInteraction("touch");
            return;
        }

        if (newBlockCfg.isItemOnly === true || by < 0 || by >= CHUNK_HEIGHT) return;

        // サバイバル時は選択中スロットに1個以上在庫があることを事前確認
        if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
            const heldSlot = InventoryUI.getSelectedSlotItem();
            if (!heldSlot || heldSlot.count <= 0) return;
        }

        // 同一座標への連続長押し重複設置ガード（スラブ合体時は許可）
        if (!isSlabMerge && candidateHash === lastPlacedKey) return;

        // 置換・上書き可否判定（空気・水・overwrite属性ブロック・スラブ合体のみ許可）
        if (voxelIdOnly !== BLOCK_TYPES.SKY) {
            if (!(isSlabMerge || cfg?.geometryType === "water" || cfg?.overwrite === true)) return;
        }

        // 1) 配置メタデータ（向き・反転・接続マスク・onPlace 初期ステート）を事前確定
        let meta = isSlabMerge
            ? setBlockStateProp(placeBlockId, 0, "type", "double")
            : calculatePlacementMeta(
                placeBlockId,
                _workVec3_CamDir,
                effectiveNormal,
                hit.point,
                bx,
                by,
                bz,
                _getBlockIdForPlacement,
                _getRawForPlacement
            );
        if (meta < 0) return;

        if (newBlockCfg.autoSyncConnection) {
            meta = getConnectionMask(bx, by, bz, newBlockCfg.geometryType);
        }

        if (typeof newBlockCfg.onPlace === "function") {
            _neighborHookCtx.x = bx;
            _neighborHookCtx.y = by;
            _neighborHookCtx.z = bz;
            _neighborHookCtx.blockId = placeBlockId;
            _neighborHookCtx.state = meta;
            const placedMeta = newBlockCfg.onPlace(_neighborHookCtx);
            if (typeof placedMeta === "number" && placedMeta >= 0) {
                meta = placedMeta & (newBlockCfg.stateMask ?? 0xFFF);
            }
        }

        // 2) 支持条件（壁面・土壌・下面）チェック
        if (!canPlaceBlockAt(placeBlockId, meta, bx, by, bz, _getBlockIdForPlacement, _getRawForPlacement)) return;

        // 3) 実形状＋メタデータ適用済み衝突ボックスによるプレイヤー＆モブ干渉判定
        if (newBlockCfg.collision !== false) {
            if (playerBox && blockIntersectsPlayer({ x: bx, y: by, z: bz }, playerBox, 0.001, placeBlockId, meta)) return;
            if (blockIntersectsAnyMob({ x: bx, y: by, z: bz }, 0.001, placeBlockId, meta)) return;
        }

        // 4) スニーク時の足元設置制限（飛行中の下降Shiftは除外）
        if (playerBox && sneakActive && !flightMode && !isReplacingBase) {
            const isTopAttempt = (effectiveNormal.y > TOP_FACE_THRESHOLD) || (rawNormal.y > 0);
            if (isTopAttempt) {
                _workBox3.min.set(bx + EPS, by - 1 + EPS, bz + EPS);
                _workBox3.max.set(bx + 1 - EPS, by - EPS, bz + 1 - EPS);
                if (playerBox.intersectsBox(_workBox3)) return;
            }
        }

        // 4.5) 既存ブロックと完全同一（草に草・水に水など）なら設置も消費もしない
        const blockDataToSave = packRawBlock(placeBlockId, meta);
        if (blockDataToSave === voxel) return;

        // 5) ブロック確定書き込み ＋ BlockEntity生成 ＋ 2フェーズ インクリメンタル光源更新
        _lightDirtySet.clear();
        if (voxelIdOnly !== placeBlockId) {
            BlockEntityManager.remove(bx, by, bz);
        }
        ChunkSaveManager.setBlock(cx, cz, lx, by, lz, blockDataToSave);
        if (newBlockCfg.blockEntityType) {
            BlockEntityManager.create(bx, by, bz, newBlockCfg.blockEntityType);
        }
        updateLightAtBlockChange(bx, by, bz, voxel, blockDataToSave, _lightDirtySet);

        if (typeof newBlockCfg.onAfterPlace === "function") {
            newBlockCfg.onAfterPlace({
                x: bx,
                y: by,
                z: bz,
                blockId: placeBlockId,
                state: meta,
                getBlock: _getBlockIdForPlacement,
                getRaw: _getRawForPlacement,
                setBlock: setWorldBlock
            });
        }

        // 5.5) Java Edition BlockItem#place 準拠: ブロック確定書き込み後に1個消費
        if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
            InventoryUI.consumeSelectedSlot(1);
        }

        FirstPersonHand.triggerSwing();
        lastPlacedKey = candidateHash;
        if (isSlabMerge) {
            stopInteraction("right");
            stopInteraction("touch");
        }
    }

    // --- 5. 予約Tickキャンセル ＆ 隣接ブロック状態同期 ＆ NC/PP・レッドストーン・流体更新 ---
    const writtenRaw = ChunkSaveManager.getBlock(cx, cz, lx, by, lz) ?? BLOCK_TYPES.SKY;
    TickScheduler.cancelAt(bx, by, bz);
    const extraCoords = updateNeighborBlockStates(bx, by, bz);
    notifyNeighborsPP(bx, by, bz, voxel, writtenRaw);
    notifyNeighborsNC(bx, by, bz);
    RedstoneEngine.onBlockChanged(bx, by, bz, voxel);
    FluidEngine.onBlockChanged(bx, by, bz);
    FlameEngine.onBlockChanged(bx, by, bz);
    checkFallingBlocksNear(bx, by, bz);

    // --- 6. チャンク・UI更新（光が変わった全チャンクを含め重複なしで再構築） ---
    updateAffectedChunks({ x: bx, y: by, z: bz }, false, _lightDirtySet);

    for (let i = 0; i < extraCoords.length; i++) {
        const pos = extraCoords[i];
        TickScheduler.cancelAt(pos.x, pos.y, pos.z);
        notifyNeighborsNC(pos.x, pos.y, pos.z);
        RedstoneEngine.onBlockChanged(pos.x, pos.y, pos.z, pos.oldRaw || 0);
        FluidEngine.onBlockChanged(pos.x, pos.y, pos.z);
        FlameEngine.onBlockChanged(pos.x, pos.y, pos.z);
        checkFallingBlocksNear(pos.x, pos.y, pos.z);
        updateAffectedChunks(pos, false, null);
    }

    updateTargetBlockDisplay(true);
}

// ----------------------------------------
// 地面に着いたら連続設置ガードをリセット
// ----------------------------------------
function resetLastPlacedIfOnGround() {
    if (player && (player.onGround || flightMode)) {
        lastPlacedKey = null;
    }
}

// --- 選択管理・インベントリ・ホットバー・プレビュー（./ui/inventory_ui.js へ分離済） ---
let activeBlockType = 0;
let selectedHotbarIndex = 0;

function getSharedFireAnimationTexture() {
    if (BLOCK_TYPES.FIRE) {
        const mats = getBlockMaterials(BLOCK_TYPES.FIRE);
        if (Array.isArray(mats)) {
            for (let i = 0; i < mats.length; i++) {
                if (mats[i] && mats[i].map) return mats[i].map;
            }
        } else if (mats && mats.map) {
            return mats.map;
        }
        const cfg = getBlockConfiguration(BLOCK_TYPES.FIRE);
        if (cfg) {
            const animCfg = (cfg.animated === true || !cfg.animated) ? {} : cfg.animated;
            const path = animCfg.texture || cfg.textures?.all || cfg.textures?.side || cfg.textures?.top || "textures/blocks/fire_0.png";
            return TextureAnimator.getOrCreateTexture(path, animCfg);
        }
    }
    return TextureAnimator.getOrCreateTexture("textures/blocks/fire_0.png", {});
}

const FirstPersonHand = createFirstPersonHand({
    getBlockConfiguration,
    getBlockGeometry,
    getBlockMaterialsFast,
    getWorldLightCell: _getWorldLightCell,
    lightLevelFactors: LIGHT_LEVEL_FACTORS,
    sharedSkyUniform: SHARED_SKY_UNIFORM,
    sharedBrightnessUniform: SHARED_BRIGHTNESS_UNIFORM,
    getFireAnimationTexture: getSharedFireAnimationTexture
});

const PlayerData = createPlayerData();

const LootTableEngine = createLootTableEngine({
    BLOCK_CONFIG,
    BLOCK_TYPES,
    getBlockConfiguration,
    keyToId,
    idToKey
});

const RecipeEngine = createRecipeEngine({
    keyToId,
    idToKey,
    resolveItemNameToBlockId: LootTableEngine.resolveItemNameToBlockId
});

const MiningOverlay = createMiningOverlay({
    scene,
    basePath: "textures/environment"
});

const InventoryUI = createInventoryUI({
    BLOCK_CONFIG,
    BLOCK_TYPES,
    getBlockConfiguration,
    getBlockGeometry,
    getBlockMaterialsFast,
    idToKey,
    keyToId,
    playerData: PlayerData,
    recipeEngine: RecipeEngine,
    getTextureAnimator: () => TextureAnimator,
    getGameMode: () => PlayerData.data.gameMode,
    onActiveBlockChanged: (blockId, slotIdx) => {
        activeBlockType = blockId;
        selectedHotbarIndex = slotIdx;
        cancelBowCharge();
        cancelEatState();
        FirstPersonHand.setHeldBlock(blockId);
    },
    onOpenChanged: (opened) => {
        isInventoryOpen = opened;
        if (opened) {
            releaseAllActiveInputs();
            if (document.pointerLockElement && document.exitPointerLock) {
                document.exitPointerLock();
            }
        }
    },
    onDropOverflow: (blockId, count) => {
        camera.getWorldDirection(_workVec3_CamDir);
        ItemEntityManager.spawnPlayerThrow(
            blockId,
            camera.position.x,
            camera.position.y,
            camera.position.z,
            _workVec3_CamDir.x,
            _workVec3_CamDir.y,
            _workVec3_CamDir.z,
            count
        );
    }
});

/* ======================================================
   【ウィンドウのリサイズ・スマホ画面回転対応】
   ====================================================== */
function syncViewportSize() {
    const vv = window.visualViewport;
    const width = Math.max(1, Math.round(vv ? vv.width : window.innerWidth));
    const height = Math.max(1, Math.round(vv ? vv.height : window.innerHeight));

    // 回転時に残るブラウザの意図しないスクロールオフセットをリセット
    if (window.scrollX !== 0 || window.scrollY !== 0) {
        window.scrollTo(0, 0);
    }

    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    FirstPersonHand.setAspect(width / height);
    if (!renderer) return;

    renderer.setPixelRatio(getTargetPixelRatio());
    renderer.setSize(width, height, true);
}

window.addEventListener('resize', syncViewportSize);
window.addEventListener('orientationchange', () => {
    syncViewportSize();
    // モバイルブラウザは回転アニメーション完了後に最終サイズが確定するため遅延再同期
    setTimeout(syncViewportSize, 120);
    setTimeout(syncViewportSize, 350);
});
if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncViewportSize);
}

/* ======================================================
   【超軽量化・チャンク境界表示システム（全6面格子付き）】
   ====================================================== */

// 1. マテリアルの定義（赤＝チャンクの角枠、黄＝1マスごとの格子）
const chunkBorderFrameMaterial = new THREE.LineBasicMaterial({
    color: 0xff2222, // 赤色（チャンクの角・外枠）
    depthTest: true,  // 💡 true にして、ブロックに隠れるようにする
    depthWrite: false,
    transparent: true,
    opacity: 1.0,
    // 💡 Zファイティング（チラつき）防止
    polygonOffset: true,
    polygonOffsetFactor: -1.0,
    polygonOffsetUnits: -4.0
});

const chunkGridMaterial = new THREE.LineBasicMaterial({
    color: 0xffff44, // 黄色（1マスごとの格子）
    depthTest: true,  // 💡 true にして、ブロックに隠れるようにする
    depthWrite: false,
    transparent: true,
    opacity: 0.8,
    // 💡 Zファイティング（チラつき）防止
    polygonOffset: true,
    polygonOffsetFactor: -1.0,
    polygonOffsetUnits: -4.0
});

const chunkBorderMesh = new THREE.Group();
let showChunkBorders = false;

function initChunkBorderGeometries() {
    const size = CHUNK_SIZE; // 16
    const height = CHUNK_HEIGHT; // 256

    const frameVerts = []; // 赤い枠（外周の柱と大枠）
    const gridVerts = [];  // 黄色い枠（全6面の4マス格子）

    // --- 🟥 赤：4つの角の縦柱 ---
    frameVerts.push(0, 0, 0, 0, height, 0);
    frameVerts.push(size, 0, 0, size, height, 0);
    frameVerts.push(0, 0, size, 0, height, size);
    frameVerts.push(size, 0, size, size, height, size);

    // --- 🟥 赤：天井(Y=256) と 底面(Y=0) の大外枠 ---
    const yLevels = [0, height];
    for (const y of yLevels) {
        frameVerts.push(0, y, 0, size, y, 0);
        frameVerts.push(size, y, 0, size, y, size);
        frameVerts.push(size, y, size, 0, y, size);
        frameVerts.push(0, y, size, 0, y, 0);
    }

    // --- 🟨 黄：底面(Y=0) と 天井(Y=256) の4マス格子（水平の面） ---
    for (const y of yLevels) {
        for (let i = 4; i < size; i += 4) {
            gridVerts.push(i, y, 0, i, y, size); // Z軸に平行
            gridVerts.push(0, y, i, size, y, i); // X軸に平行
        }
    }

    // --- 🟨 黄：壁4面（側面の面）の4マス格子（垂直・水平の線） ---
    for (let y = 4; y < height; y += 4) {
        gridVerts.push(0, y, 0, size, y, 0);       // 前の面
        gridVerts.push(size, y, 0, size, y, size); // 右の面
        gridVerts.push(size, y, size, 0, y, size); // 奥の面
        gridVerts.push(0, y, size, 0, y, 0);       // 左の面
    }

    for (let i = 4; i < size; i += 4) {
        gridVerts.push(i, 0, 0, i, height, 0);       // Z=0 の壁の縦線
        gridVerts.push(i, 0, size, i, height, size); // Z=16 の壁の縦線
        gridVerts.push(0, 0, i, 0, height, i);       // X=0 の壁の縦線
        gridVerts.push(size, 0, i, size, height, i); // X=16 の壁の縦線
    }

    const frameGeo = new THREE.BufferGeometry();
    frameGeo.setAttribute('position', new THREE.Float32BufferAttribute(frameVerts, 3));
    const frameLines = new THREE.LineSegments(frameGeo, chunkBorderFrameMaterial);
    // 💡 レンダーオーダーによる強制上書きを解除
    frameLines.renderOrder = 0;

    const gridGeo = new THREE.BufferGeometry();
    gridGeo.setAttribute('position', new THREE.Float32BufferAttribute(gridVerts, 3));
    const gridLines = new THREE.LineSegments(gridGeo, chunkGridMaterial);
    gridLines.renderOrder = 0;
    chunkBorderMesh.renderOrder = 200;

    chunkBorderMesh.add(frameLines);
    chunkBorderMesh.add(gridLines);
    chunkBorderMesh.visible = false;
    scene.add(chunkBorderMesh);
}

// 初期化の実行
initChunkBorderGeometries();

// ----- グローバル：ブロック情報表示用 DOM や、Raycaster 用オブジェクト -----
const BLOCK_NAMES = Object.keys(BLOCK_TYPES).reduce((names, key) => {
    names[BLOCK_TYPES[key]] = key.charAt(0) + key.slice(1).toLowerCase();
    return names;
}, {});

// 選択枠の共有マテリアル・作業用ベクトル・Dirty Checkキャッシュ（リーク＆GC防止）
const _sharedSelectionLineMaterial = new THREE.LineBasicMaterial({
    color: 0x000000,
    linewidth: 1,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1
});
const _selBoxSize = new THREE.Vector3();
const _selBoxCenter = new THREE.Vector3();
let _lastSelX = 0x7FFFFFFF;
let _lastSelY = 0x7FFFFFFF;
let _lastSelZ = 0x7FFFFFFF;
let _lastSelRawVoxel = -1;

function clearSelectionLines() {
    for (let i = 0; i < selectionGroup.children.length; i++) {
        const child = selectionGroup.children[i];
        if (child.geometry) child.geometry.dispose();
    }
    selectionGroup.clear();
    selectionGroup.visible = false;
    _lastSelRawVoxel = -1;
}

/* ======================================================
    【最新・完全版】ブロック選択枠＆HUD情報の統一更新
   ====================================================== */
function updateBlockSelection(precomputedHit = undefined, forceRebuild = false) {
    const hit = (precomputedHit !== undefined) ? precomputedHit : getTargetBlockByDDA(BLOCK_INTERACT_RANGE);
    if (!hit) {
        if (selectionGroup.visible) clearSelectionLines();
        return;
    }

    const x = hit.x, y = hit.y, z = hit.z;
    const rawVoxel = hit.rawVoxel;
    const blockId = hit.blockId;
    const metadata = hit.metadata;

    if (blockId === BLOCK_TYPES.SKY) {
        if (selectionGroup.visible) clearSelectionLines();
        return;
    }

    // Dirty Check: 前回と完全に同じ座標・同じブロック状態ならジオメトリ再構築をスキップ
    if (
        !forceRebuild &&
        selectionGroup.visible &&
        x === _lastSelX && y === _lastSelY && z === _lastSelZ &&
        rawVoxel === _lastSelRawVoxel
    ) {
        return;
    }

    // 1. 古い枠線ジオメトリのみ破棄（マテリアルは共有のため破棄しない）
    for (let i = 0; i < selectionGroup.children.length; i++) {
        const child = selectionGroup.children[i];
        if (child.geometry) child.geometry.dispose();
    }
    selectionGroup.clear();

    const rotatedBox = getPooledBox();
    const tMeta = getTransformMeta(blockId, metadata);
    const baseBoxes = getSelectionBoxesReadOnly(blockId, metadata);

    // 2. Raycastと100%同一のボックス群から枠線を生成
    for (let i = 0; i < baseBoxes.length; i++) {
        if (tMeta === 0) {
            rotatedBox.copy(baseBoxes[i]);
        } else {
            applyRotationToCollisionBox(baseBoxes[i], tMeta, rotatedBox);
        }
        createSelectionLine(x, y, z, rotatedBox);
    }

    releasePooledBox(rotatedBox);
    selectionGroup.visible = true;
    _lastSelX = x;
    _lastSelY = y;
    _lastSelZ = z;
    _lastSelRawVoxel = rawVoxel;
}

/**
 * 枠線（LineSegments）を生成してGroupに追加するヘルパー（共有マテリアル＆共有ベクトル使用）
 */
function createSelectionLine(worldX, worldY, worldZ, box3) {
    box3.getSize(_selBoxSize);
    box3.getCenter(_selBoxCenter);

    const geom = new THREE.BoxGeometry(_selBoxSize.x + 0.001, _selBoxSize.y + 0.001, _selBoxSize.z + 0.001);
    const edges = new THREE.EdgesGeometry(geom);
    geom.dispose();

    const line = new THREE.LineSegments(edges, _sharedSelectionLineMaterial);
    line.position.set(worldX + _selBoxCenter.x, worldY + _selBoxCenter.y, worldZ + _selBoxCenter.z);
    selectionGroup.add(line);
}

let currentTargetBlockText = "None";
function updateBlockInfo(precomputedHit = undefined) {
    const hit = (precomputedHit !== undefined) ? precomputedHit : getTargetBlockByDDA(BLOCK_INTERACT_RANGE);

    if (!hit || hit.blockId === BLOCK_TYPES.SKY) {
        currentTargetBlockText = "None";
        return;
    }

    const blockId = hit.blockId;
    const blockName = BLOCK_NAMES[blockId] || "Unknown";
    const config = _blockConfigFastArray[blockId];
    const stateStr = formatBlockStateString(blockId, hit.metadata);

    currentTargetBlockText = `${blockName}${stateStr} (ID: ${blockId}) [${hit.x}, ${hit.y}, ${hit.z}]` +
        (config ? `<br>Type: ${config.geometryType}` : "");
}

/**
 * 1回のレイキャスト結果で黒枠（Selection）とデバッグ表示（BlockInfo）を同時更新する
 */
function updateTargetBlockDisplay(forceRebuild = false) {
    const hit = getTargetBlockByDDA(BLOCK_INTERACT_RANGE);
    updateBlockSelection(hit, forceRebuild);
    updateBlockInfo(hit);
}

const elem = document.getElementById("headBlockInfo");
function updateHeadBlockInfo() {
    const currentHeight = getCurrentPlayerHeight();
    const headY = player.position.y + currentHeight * 0.85;

    const hX = Math.floor(player.position.x);
    const hY = Math.floor(headY);
    const hZ = Math.floor(player.position.z);

    const cx = getChunkCoord(hX);
    const cz = getChunkCoord(hZ);

    const hLx = hX & 15;
    const hLz = hZ & 15;

    const rawValue = ChunkSaveManager.getBlock(cx, cz, hLx, hY, hLz)
        ?? getVoxelAtWorld(hX, hY, hZ, true);

    const blockId = getRawBlockId(rawValue);
    const meta = getRawLocalState(rawValue);
    const blockName = BLOCK_NAMES[blockId] || "Unknown";
    const stateStr = formatBlockStateString(blockId, meta);

    if (elem) {
        const newText = `Head Block: ${blockName}${stateStr} (ID: ${blockId})`;
        if (elem.textContent !== newText) {
            elem.textContent = newText;
        }
        if (elem.style.display !== "block") {
            elem.style.display = "block";
        }
    }
}

const clock = new THREE.Clock();

/* ======================================================
   【固定タイムステップ Tickエンジン】（60Hz物理 ＋ 20TPSワールド ＋ 予約Tick ＋ ランダムTick）
   ====================================================== */
const PHYSICS_TPS = 20;
const PHYSICS_FIXED_DT = 1.0 / PHYSICS_TPS;
const MAX_PHYSICS_STEPS_PER_FRAME = 3;

const WORLD_TPS = 20;
const WORLD_TICK_DT = 1.0 / WORLD_TPS;
const MAX_WORLD_TICKS_PER_FRAME = 3;
let simulationDistance = 4; // ランダムTick対象距離（設定から変更・保存可能）

let physicsAccumulator = 0;
let physicsStepCounter = 0;
let envHurtInvulnTicks = 0;
let isEyeInWater = false;
let worldTickAccumulator = 0;
let worldTickCount = 0;
let isInsideWorldTick = false;
let isHandlingScheduledTicks = false;
let ticksInSecond = 0;
let measuredTps = WORLD_TPS;
let chunkUpdatesInSecond = 0;
let measuredChunkUpdates = 0;

// タイマー管理用
let chunkUpdateFrameTimer = 0;
let chunkCacheEvictTimer = 0;
let blockInfoTimer = 0;

// 最適化：再利用するベクトル・フラスタム群（ゼロGC）
const _camOffset = new THREE.Vector3();
const _tempVec3 = new THREE.Vector3();
const _interpPlayerPos = new THREE.Vector3();
let smoothEyeHeight = PLAYER_HEIGHT;
const _tickLightDirtySet = new Map();
const _tickDirtyCoordTmp = { cx: 0, cz: 0 };

/**
 * ワールド座標 (wx, wy, wz) を 48bit 安全整数キーへパック（±524,288ブロックまで衝突ゼロ・ゼロGC）
 */
function encodeWorldBlockKey(wx, wy, wz) {
    const ox = (wx + 524288) & 0xFFFFF;
    const oz = (wz + 524288) & 0xFFFFF;
    const oy = wy & 0xFF;
    return ox * 268435456 + (((oz << 8) | oy) >>> 0);
}

/**
 * 【予約ブロックTickスケジューラ】（Step17レッドストーン・液体・落下ブロック共通基盤）
 */
const TickScheduler = (() => {
    const MAX_TICKS_PER_STEP = 1024;
    const buckets = new Map();        // Map<targetTick, Array<Task>>
    const activeByCoord = new Map();  // Map<coordKey, Array<Task>>（高速キャンセル＆重複抑制用）
    const deferredByChunk = new Map();// Map<chunkKey, Array<SerializedTask>>（未ロードチャンクの保留Tick）
    const handlers = new Map();       // Map<type, Function(task, currentTick)>
    const taskPool = [];
    let pendingCount = 0;

    function allocTask(x, y, z, targetTick, type, priority, payload, coordKey) {
        if (taskPool.length > 0) {
            const t = taskPool.pop();
            t.x = x; t.y = y; t.z = z;
            t.targetTick = targetTick;
            t.type = type;
            t.priority = priority;
            t.payload = payload;
            t.coordKey = coordKey;
            t.cancelled = false;
            return t;
        }
        return { x, y, z, targetTick, type, priority, payload, coordKey, cancelled: false };
    }

    function releaseTask(t) {
        t.type = null;
        t.cancelled = true;
        if (taskPool.length < 2048) taskPool.push(t);
    }

    function deferTaskForChunk(chunkKey, x, y, z, delay, type, priority, payload) {
        let list = deferredByChunk.get(chunkKey);
        if (!list) {
            list = [];
            deferredByChunk.set(chunkKey, list);
        }
        // 未ロード保留キュー側も同一座標・同一種別の二重登録を抑止
        for (let i = 0; i < list.length; i++) {
            const item = list[i];
            if (item.x === x && item.y === y && item.z === z && item.type === type) {
                return;
            }
        }
        list.push({ x, y, z, delay: delay > 1 ? (delay | 0) : 1, type, priority: priority | 0, payload: payload | 0 });
    }

    const scheduler = {
        get pendingCount() {
            return pendingCount;
        },

        registerHandler(type, fn) {
            handlers.set(type, fn);
        },

        hasScheduled(wx, wy, wz, type = null) {
            const coordKey = encodeWorldBlockKey(wx | 0, wy | 0, wz | 0);
            const coordList = activeByCoord.get(coordKey);
            if (!coordList) return false;
            for (let i = 0; i < coordList.length; i++) {
                const existing = coordList[i];
                if (!existing.cancelled && (type === null || existing.type === type)) {
                    return true;
                }
            }
            return false;
        },

        schedule(wx, wy, wz, delayTicks, type, priority = 0, payload = 0) {
            const x = wx | 0, y = wy | 0, z = wz | 0;
            if (y < 0 || y >= CHUNK_HEIGHT) return;

            const delay = delayTicks > 1 ? (delayTicks | 0) : 1;
            const baseTick = isInsideWorldTick ? worldTickCount : (worldTickCount + 1);
            const targetTick = baseTick + delay;
            const coordKey = encodeWorldBlockKey(x, y, z);

            // Minecraft Java Edition LevelTicks.hasScheduledTick 準拠:
            // 同一座標・同一種別の未消化Tickが既に存在する場合は重複登録しない（クロック倍速防止）
            let coordList = activeByCoord.get(coordKey);
            if (coordList) {
                for (let i = 0; i < coordList.length; i++) {
                    const existing = coordList[i];
                    if (!existing.cancelled && existing.type === type) {
                        return;
                    }
                }
            } else {
                coordList = [];
                activeByCoord.set(coordKey, coordList);
            }

            const task = allocTask(x, y, z, targetTick, type, priority, payload, coordKey);
            coordList.push(task);

            let bucket = buckets.get(targetTick);
            if (!bucket) {
                bucket = [];
                buckets.set(targetTick, bucket);
            }
            bucket.push(task);
            pendingCount++;
        },

        cancelAt(wx, wy, wz, type = null) {
            const coordKey = encodeWorldBlockKey(wx | 0, wy | 0, wz | 0);
            const coordList = activeByCoord.get(coordKey);
            if (!coordList) return;

            for (let i = coordList.length - 1; i >= 0; i--) {
                const task = coordList[i];
                if (type === null || task.type === type) {
                    if (!task.cancelled) {
                        task.cancelled = true;
                        if (pendingCount > 0) pendingCount--;
                    }
                    coordList.splice(i, 1);
                }
            }
            if (coordList.length === 0) activeByCoord.delete(coordKey);
        },

        onChunkLoaded(cx, cz) {
            const chunkKey = encodeChunkKey(cx, cz);
            const list = deferredByChunk.get(chunkKey);
            if (!list) return;
            deferredByChunk.delete(chunkKey);

            for (let i = 0; i < list.length; i++) {
                const item = list[i];
                scheduler.schedule(item.x, item.y, item.z, item.delay, item.type, item.priority, item.payload);
            }
        },

        exportState() {
            const out = [];
            for (const bucket of buckets.values()) {
                for (let i = 0; i < bucket.length; i++) {
                    const t = bucket[i];
                    if (t.cancelled || !t.type) continue;
                    const delay = t.targetTick - worldTickCount;
                    out.push({
                        x: t.x,
                        y: t.y,
                        z: t.z,
                        delay: delay > 1 ? delay : 1,
                        type: t.type,
                        priority: t.priority,
                        payload: t.payload
                    });
                }
            }
            for (const list of deferredByChunk.values()) {
                for (let i = 0; i < list.length; i++) {
                    const d = list[i];
                    out.push({
                        x: d.x,
                        y: d.y,
                        z: d.z,
                        delay: d.delay,
                        type: d.type,
                        priority: d.priority,
                        payload: d.payload
                    });
                }
            }
            return out;
        },

        importState(savedTicks) {
            if (!Array.isArray(savedTicks)) return;
            for (let i = 0; i < savedTicks.length; i++) {
                const item = savedTicks[i];
                if (!item || typeof item.type !== "string") continue;
                const x = item.x | 0, y = item.y | 0, z = item.z | 0;
                const delay = item.delay > 1 ? (item.delay | 0) : 1;
                const chunkKey = encodeChunkKey(x >> 4, z >> 4);

                if (loadedChunks.has(chunkKey)) {
                    scheduler.schedule(x, y, z, delay, item.type, item.priority | 0, item.payload | 0);
                } else {
                    deferTaskForChunk(chunkKey, x, y, z, delay, item.type, item.priority | 0, item.payload | 0);
                }
            }
        },

        processTick(currentTick) {
            const bucket = buckets.get(currentTick);
            if (!bucket) return;
            buckets.delete(currentTick);

            // 優先度順（数値が小さいほど高優先：Minecraft Java Edition TickPriority 準拠）
            if (bucket.length > 1) {
                bucket.sort((a, b) => a.priority - b.priority);
            }

            const limit = bucket.length < MAX_TICKS_PER_STEP ? bucket.length : MAX_TICKS_PER_STEP;
            for (let i = 0; i < limit; i++) {
                const task = bucket[i];
                if (!task.cancelled) {
                    if (pendingCount > 0) pendingCount--;
                    const coordList = activeByCoord.get(task.coordKey);
                    if (coordList) {
                        const idx = coordList.indexOf(task);
                        if (idx !== -1) coordList.splice(idx, 1);
                        if (coordList.length === 0) activeByCoord.delete(task.coordKey);
                    }

                    const chunkKey = encodeChunkKey(task.x >> 4, task.z >> 4);
                    if (!loadedChunks.has(chunkKey)) {
                        // 描画範囲外へアンロードされたチャンクは捨てずに保留し、再訪問時に再開
                        deferTaskForChunk(chunkKey, task.x, task.y, task.z, 1, task.type, task.priority, task.payload);
                    } else {
                        const handler = handlers.get(task.type);
                        if (handler) handler(task, currentTick);
                    }
                }
                releaseTask(task);
            }

            // 上限超過分は次Tickへ繰り越し（フレームスパイク防止）
            if (bucket.length > limit) {
                const nextTick = currentTick + 1;
                let nextBucket = buckets.get(nextTick);
                if (!nextBucket) {
                    nextBucket = [];
                    buckets.set(nextTick, nextBucket);
                }
                for (let i = limit; i < bucket.length; i++) {
                    const overflowTask = bucket[i];
                    if (!overflowTask.cancelled) {
                        overflowTask.targetTick = nextTick;
                        nextBucket.push(overflowTask);
                    } else {
                        releaseTask(overflowTask);
                    }
                }
            }
        },

        clear() {
            for (const bucket of buckets.values()) {
                for (let i = 0; i < bucket.length; i++) releaseTask(bucket[i]);
            }
            buckets.clear();
            activeByCoord.clear();
            deferredByChunk.clear();
            pendingCount = 0;
        }
    };

    return scheduler;
})();

/* ======================================================
   【レッドストーン信号伝播エンジン】(redstone_engine.js へ分離済)
   ====================================================== */
/**
 * プレイヤーの AABB が指定ブロック上の感圧板検出領域 (x+0.125..x+0.875, y..y+0.25, z+0.125..z+0.875) に
 * 重なっているか判定する（Minecraft Java Edition BasePressurePlateBlock.TOUCH_AABB 準拠・ゼロGC）
 */
function damagePlayerFromMob(amount, knockbackX, knockbackZ, sourceName) {
    if (PlayerData.data.gameMode !== GAME_MODES.SURVIVAL) return;
    if (envHurtInvulnTicks > 0 || amount <= 0) return;

    envHurtInvulnTicks = 10; // Java Edition 無敵時間 10 ticks
    PlayerData.data.health = Math.max(0, PlayerData.data.health - amount);
    addPlayerExhaustion(0.1);
    addChatMessage(`${sourceName} に攻撃された -${amount} (HP: ${Math.ceil(PlayerData.data.health)}/20)`, "#ff5555");

    const len = Math.hypot(knockbackX, knockbackZ);
    if (len > 1e-5) {
        player.velocity.x = player.velocity.x * 0.5 + (knockbackX / len) * 0.38;
        player.velocity.z = player.velocity.z * 0.5 + (knockbackZ / len) * 0.38;
        if (player.onGround) {
            player.velocity.y = 0.36;
            player.onGround = false;
        }
    }

    if (PlayerData.data.health <= 0) {
        respawnPlayer();
    }
}

const EntityManager = createEntityManager({
    scene,
    chunkHeight: CHUNK_HEIGHT,
    blockTypes: BLOCK_TYPES,
    isChunkLoaded: (cx, cz) => loadedChunks.has(encodeChunkKey(cx, cz)),
    getWorldBlockIdLoaded: _getWorldBlockIdLoaded,
    getWorldRawLoaded: _getWorldRawLoaded,
    blockConfigFastArray: _blockConfigFastArray,
    getWorldLightCell: _getWorldLightCell,
    getSkyLightFactor: () => SHARED_SKY_UNIFORM.value,
    getLightBrightnessAt: (wx, wy, wz) => {
        const cell = _getWorldLightCell(wx, wy, wz);
        if (cell < 0) return 1.0;
        const sky = LIGHT_LEVEL_FACTORS[(cell >> 4) & 15] * SHARED_SKY_UNIFORM.value;
        const blk = LIGHT_LEVEL_FACTORS[cell & 15];
        return applyJavaGamma(Math.max(sky, blk), SHARED_GAMMA_UNIFORM.value);
    },
    getPlayerPosition: () => (player ? player.position : null),
    getPlayerVelocity: () => (player ? player.velocity : null),
    getPlayerHeight: getCurrentPlayerHeight,
    isPlayerPushable: () => PlayerData.data.gameMode !== GAME_MODES.SPECTATOR,
    getRenderDistance: () => CHUNK_VISIBLE_DISTANCE,
    isPlayerTargetable: () => PlayerData.data.gameMode === GAME_MODES.SURVIVAL,
    onMessage: (text, color) => {
        if (typeof addChatMessage === "function") addChatMessage(text, color);
    },
    onDamagePlayer: damagePlayerFromMob,
    onMobExplode: (ex, ey, ez, power, sourceName) => {
        const radius = Math.max(1.5, power || 3.0);

        // Java Edition 準拠ブロック別爆破耐性（水・溶岩=100で水中地形破壊を完全遮断、石/丸石/レンガ=6.0）
        const getBlastResistance = (bid) => {
            if (bid === BLOCK_TYPES.BEDROCK) return 3600000.0;
            if (bid === BLOCK_TYPES.WATER || bid === BLOCK_TYPES.LAVA) return 100.0;
            const cfg = _blockConfigFastArray[bid];
            if (!cfg) return 0.0;
            if (typeof cfg.blastResistance === "number") return cfg.blastResistance;
            if (typeof cfg.hardness === "number" && cfg.hardness < 0) return 3600000.0;
            const n = cfg.name || "";
            if (
                n === "stone" || n === "cobblestone" || n === "cobblestone_mossy" ||
                n === "brick" || n === "redstone_block" ||
                n.includes("stone_stairs") || n.includes("stone_slab") || n.includes("brick_slab")
            ) return 6.0;
            if (n === "furnace" || n.endsWith("_ore") || n.includes("plank") || n.includes("fence")) return 3.0;
            if (cfg.isLog || n === "chest" || n === "crafting_table") return 2.5;
            if (n === "sandstone" || n === "white_wool") return 0.8;
            if (n === "dirt" || n === "grass_block" || n === "sand" || n === "gravel") return 0.5;
            if (n.includes("leaves") || n.includes("glass")) return 0.25;
            if (cfg.hardness === 0) return 0.0;
            return Math.max(0.0, (typeof cfg.hardness === "number" ? cfg.hardness : 1.0) * 1.5);
        };

        // 1. Java Edition Explosion#explode 準拠: 16x16x16 格子表面 1,352 本レイキャスト
        const toDestroy = new Map();
        const STEP = 0.3;
        const AIR_ATTEN = 0.225; // STEP * 0.75

        for (let gx = 0; gx < 16; gx++) {
            for (let gy = 0; gy < 16; gy++) {
                for (let gz = 0; gz < 16; gz++) {
                    if (gx !== 0 && gx !== 15 && gy !== 0 && gy !== 15 && gz !== 0 && gz !== 15) continue;

                    let dx = (gx / 15.0) * 2.0 - 1.0;
                    let dy = (gy / 15.0) * 2.0 - 1.0;
                    let dz = (gz / 15.0) * 2.0 - 1.0;
                    const invLen = STEP / Math.hypot(dx, dy, dz);
                    dx *= invLen;
                    dy *= invLen;
                    dz *= invLen;

                    let energy = radius * (0.7 + Math.random() * 0.6);
                    let rx = ex, ry = ey, rz = ez;

                    while (energy > 0.0) {
                        const bx = Math.floor(rx);
                        const by = Math.floor(ry);
                        const bz = Math.floor(rz);
                        if (by < 0 || by >= CHUNK_HEIGHT) break;

                        const raw = _getWorldRawLoaded(bx, by, bz);
                        if (raw < 0) break;

                        if (raw > 0) {
                            const bid = getRawBlockId(raw);
                            const res = getBlastResistance(bid);
                            energy -= (res + 0.3) * STEP;

                            if (
                                energy > 0.0 &&
                                by > BEDROCK_LEVEL &&
                                bid !== BLOCK_TYPES.BEDROCK &&
                                bid !== BLOCK_TYPES.WATER &&
                                bid !== BLOCK_TYPES.LAVA
                            ) {
                                const wKey = encodeWorldBlockKey(bx, by, bz);
                                if (!toDestroy.has(wKey)) {
                                    toDestroy.set(wKey, { bx, by, bz, bid, meta: getRawLocalState(raw) });
                                }
                            }
                        }

                        rx += dx;
                        ry += dy;
                        rz += dz;
                        energy -= AIR_ATTEN;
                    }
                }
            }
        }

        // 2. 破壊確定（サバイバル時は Java Edition 準拠の確率 1/power でドロップ）
        const dropChance = 1.0 / radius;
        for (const item of toDestroy.values()) {
            if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL && Math.random() < dropChance) {
                const drops = LootTableEngine.resolveBlockDrops(item.bid, item.meta);
                for (let d = 0; d < drops.length; d++) {
                    ItemEntityManager.spawnBlockDrop(drops[d].blockId, item.bx, item.by, item.bz, drops[d].count);
                }
            }
            setWorldBlock(item.bx, item.by, item.bz, BLOCK_TYPES.SKY);
        }

        // 3. 爆煙パーティクル
        for (let i = 0; i < 32; i++) {
            spawnEffectParticle(
                "smoke",
                ex + (Math.random() - 0.5) * radius * 1.4,
                ey + (Math.random() - 0.5) * radius * 1.2,
                ez + (Math.random() - 0.5) * radius * 1.4,
                (Math.random() - 0.5) * 0.25,
                0.06 + Math.random() * 0.16,
                (Math.random() - 0.5) * 0.25,
                1.6
            );
        }

        // 4. 周囲モブ＆プレイヤーへの遮蔽考慮ダメージ＋ノックバック
        const blastRadius = radius * 2.0;
        EntityManager.damageEntitiesInRadius(ex, ey, ez, blastRadius, 22);

        if (player) {
            const pdx = player.position.x - ex;
            const pdy = (player.position.y + 0.9) - ey;
            const pdz = player.position.z - ez;
            const pDist = Math.hypot(pdx, pdy, pdz);
            if (pDist < blastRadius) {
                // 簡易3点視線チェックで壁の後ろにいるプレイヤーへの爆風ダメージを減衰
                const sampleHeights = [0.25, 0.9, 1.55];
                let clearRays = 0;
                for (let s = 0; s < sampleHeights.length; s++) {
                    const tx = player.position.x - ex;
                    const ty = (player.position.y + sampleHeights[s]) - ey;
                    const tz = player.position.z - ez;
                    const dist = Math.hypot(tx, ty, tz);
                    if (dist < 0.2) { clearRays++; continue; }
                    const steps = Math.min(24, Math.ceil(dist * 3));
                    let blocked = false;
                    for (let k = 1; k < steps; k++) {
                        const f = k / steps;
                        const bid = _getWorldBlockIdLoaded(
                            Math.floor(ex + tx * f),
                            Math.floor(ey + ty * f),
                            Math.floor(ez + tz * f)
                        );
                        if (bid > 0 && _isOpaqueBlock[bid] === 1) {
                            blocked = true;
                            break;
                        }
                    }
                    if (!blocked) clearRays++;
                }

                const exposure = clearRays / sampleHeights.length;
                const distRatio = 1.0 - (pDist / blastRadius);
                const impact = distRatio * (0.15 + 0.85 * exposure);
                const dmg = Math.max(1, Math.round((impact * impact + impact) * 7.0 * radius + 1));
                damagePlayerFromMob(dmg, pdx, pdz, `${sourceName || "Creeper"} の爆発`);
                if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
                    player.velocity.y = Math.max(player.velocity.y, (0.3 + impact * 0.4) * (0.3 + 0.7 * exposure));
                    player.onGround = false;
                }
            }
        }
    },
    onMobDrop: (dropKey, wx, wy, wz, count) => {
        let bid = keyToId(dropKey);
        // 16色羊毛ブロック追加前の段階では白色羊毛へ安全フォールバック
        if (bid <= 0 && typeof dropKey === "string" && dropKey.endsWith("_WOOL") && BLOCK_TYPES.WHITE_WOOL) {
            bid = BLOCK_TYPES.WHITE_WOOL;
        }
        if (bid > 0) {
            ItemEntityManager.spawnBlockDrop(bid, wx, wy, wz, count);
        }
    },
    onSheepEatGrass: (bx, by, bz) => {
        if (_getWorldBlockIdLoaded(bx, by, bz) === BLOCK_TYPES.GRASS && BLOCK_TYPES.DIRT) {
            _particleCenterTmp.set(bx + 0.5, by + 0.85, bz + 0.5);
            createMinecraftBreakParticles(_particleCenterTmp, BLOCK_TYPES.GRASS, 0.7, 0);
            setWorldBlock(bx, by, bz, BLOCK_TYPES.DIRT);
        }
    },
    onPickupArrow: () => {
        if (PlayerData.data.gameMode === GAME_MODES.SPECTATOR) return false;
        if (PlayerData.data.gameMode !== GAME_MODES.SURVIVAL) return true;
        return InventoryUI.addPickedBlock(BLOCK_TYPES.ARROW, 1);
    },
    onProjectileTouchBlock: (bx, by, bz) => {
        triggerArrowButtonAt(bx, by, bz);
        triggerEntityStepAt(bx, by, bz);
    },
    getFireAnimationTexture: getSharedFireAnimationTexture,
    spawnEffectParticle
});

const FallingBlockManager = createFallingBlockManager({
    scene,
    chunkHeight: CHUNK_HEIGHT,
    blockTypes: BLOCK_TYPES,
    blockConfigFastArray: _blockConfigFastArray,
    getWorldRawLoaded: _getWorldRawLoaded,
    setWorldBlock,
    getBlockMaterialsFast,
    getWorldLightCell: _getWorldLightCell,
    lightLevelFactors: LIGHT_LEVEL_FACTORS,
    createBreakParticles: createMinecraftBreakParticles,
    onBreakDrop: (blockId, bx, by, bz) => {
        if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
            ItemEntityManager.spawnBlockDrop(blockId, bx, by, bz, 1);
        }
    },
    tickScheduler: TickScheduler,
    isChunkLoaded: (cx, cz) => loadedChunks.has(encodeChunkKey(cx, cz))
});

function checkFallingBlocksNear(wx, wy, wz) {
    FallingBlockManager.scheduleCheck(wx, wy, wz);
    FallingBlockManager.scheduleCheck(wx, wy + 1, wz);
    FallingBlockManager.scheduleCheck(wx, wy - 1, wz);
    FallingBlockManager.scheduleCheck(wx + 1, wy, wz);
    FallingBlockManager.scheduleCheck(wx - 1, wy, wz);
    FallingBlockManager.scheduleCheck(wx, wy, wz + 1);
    FallingBlockManager.scheduleCheck(wx, wy, wz - 1);
}

const ItemEntityManager = createItemEntityManager({
    scene,
    chunkHeight: CHUNK_HEIGHT,
    blockTypes: BLOCK_TYPES,
    blockConfigFastArray: _blockConfigFastArray,
    isChunkLoaded: (cx, cz) => loadedChunks.has(encodeChunkKey(cx, cz)),
    getWorldRawLoaded: _getWorldRawLoaded,
    getBlockConfiguration,
    getBlockGeometry,
    getBlockMaterialsFast,
    getTextureAnimator: () => TextureAnimator,
    getWorldLightCell: _getWorldLightCell,
    lightLevelFactors: LIGHT_LEVEL_FACTORS,
    sharedSkyUniform: SHARED_SKY_UNIFORM,
    sharedBrightnessUniform: SHARED_BRIGHTNESS_UNIFORM,
    idToKey,
    keyToId,
    getPlayerPosition: () => (player ? player.position : null),
    getPlayerHeight: getCurrentPlayerHeight,
    onPickupItem: (blockId, count) => InventoryUI.addPickedBlock(blockId, count)
});

let isContainerOpen = false;

const ContainerUI = createContainerUI({
    getBlockConfiguration,
    keyToId,
    idToKey,
    createPreview: (cfg) => InventoryUI.createInventoryItemPreview(cfg),
    playerData: PlayerData,
    recipeEngine: RecipeEngine,
    onSyncInventoryUI: () => InventoryUI.syncFromPlayerData(),
    onDropOverflow: (blockId, count) => {
        camera.getWorldDirection(_workVec3_CamDir);
        ItemEntityManager.spawnPlayerThrow(
            blockId,
            camera.position.x,
            camera.position.y,
            camera.position.z,
            _workVec3_CamDir.x,
            _workVec3_CamDir.y,
            _workVec3_CamDir.z,
            count
        );
    },
    onOpenChanged: (opened, be) => {
        isContainerOpen = opened;
        if (be && be.type === "minecraft:chest") {
            ChestAnimator.setOpen(be.x, be.y, be.z, opened);
        }
        if (opened) {
            releaseAllActiveInputs();
            if (document.pointerLockElement && document.exitPointerLock) {
                document.exitPointerLock();
            }
        } else if (!isPaused && !isInventoryOpen && renderer && renderer.domElement.requestPointerLock) {
            renderer.domElement.requestPointerLock();
        }
    },
    onContainerModified: (be) => {
        if (be) RedstoneEngine.onBlockChanged(be.x, be.y, be.z);
    }
});

const BlockEntityManager = createBlockEntityManager({
    isChunkLoaded: (cx, cz) => loadedChunks.has(encodeChunkKey(cx, cz)),
    getWorldRawLoaded: _getWorldRawLoaded,
    setBlockFromWorldTick,
    setBlockStateProp,
    recipeEngine: RecipeEngine,
    getMaxStackSize: (key) => {
        const bid = keyToId(key);
        const cfg = bid > 0 ? getBlockConfiguration(bid) : null;
        return (cfg && Number.isInteger(cfg.maxStackSize) && cfg.maxStackSize > 0) ? cfg.maxStackSize : 64;
    },
    onDropItem: (key, wx, wy, wz, count) => {
        if (PlayerData.data.gameMode !== GAME_MODES.SURVIVAL) return;
        const bid = keyToId(key);
        if (bid > 0) ItemEntityManager.spawnBlockDrop(bid, wx, wy, wz, count);
    },
    onMessage: (text, color) => {
        if (typeof addChatMessage === "function") addChatMessage(text, color);
    },
    onInventoryChanged: (wx, wy, wz) => {
        RedstoneEngine.onBlockChanged(wx, wy, wz);
    }
});

const PistonAnimator = createPistonAnimator({
    scene,
    getBlockConfiguration,
    getBlockGeometry,
    getBlockMaterialsFast,
    getTransformMeta,
    getCustomGeometryMatrix,
    getLogRotationMatrixReadOnly,
    getWorldLightCell: _getWorldLightCell,
    lightLevelFactors: LIGHT_LEVEL_FACTORS,
    requestChunkUpdate,
    blockTypes: BLOCK_TYPES
});
registerPistonAnimator(PistonAnimator.onPistonAction);

const ChestAnimator = createChestAnimator({
    scene,
    getWorldRawLoaded: _getWorldRawLoaded,
    getBlockMaterialsFast,
    getTransformMeta,
    getWorldLightCell: _getWorldLightCell,
    lightLevelFactors: LIGHT_LEVEL_FACTORS,
    requestBlockSectionUpdate,
    blockTypes: BLOCK_TYPES
});

function isPlayerSteppingOnBlock(wx, wy, wz) {
    if (!player) return false;
    const aabb = getPlayerAABB(player.position);
    return (
        aabb.max.x > wx + 0.125 && aabb.min.x < wx + 0.875 &&
        aabb.max.y > wy && aabb.min.y < wy + 0.25 &&
        aabb.max.z > wz + 0.125 && aabb.min.z < wz + 0.875
    );
}

/**
 * 感圧板検出領域に反応対象エンティティが乗っているか判定（Java Edition 準拠）
 * - 石の感圧板: プレイヤー・モブのみ
 * - 木の感圧板: プレイヤー・モブ・ドロップアイテム・矢
 */
function isAnyEntityOnBlock(wx, wy, wz) {
    if (isPlayerSteppingOnBlock(wx, wy, wz)) return true;
    const minX = wx + 0.125, minY = wy - 0.02, minZ = wz + 0.125;
    const maxX = wx + 0.875, maxY = wy + 0.30, maxZ = wz + 0.875;
    if (EntityManager.isAnyEntityInBox(minX, minY, minZ, maxX, maxY, maxZ)) return true;

    const bid = _getWorldBlockIdLoaded(wx, wy, wz);
    if (bid === BLOCK_TYPES.STONE_PRESSURE_PLATE) return false;

    if (ItemEntityManager.isAnyItemInBox(minX, minY, minZ, maxX, maxY, maxZ)) return true;
    if (EntityManager.isAnyProjectileInBox(minX, minY, minZ, maxX, maxY, maxZ)) return true;
    return false;
}

function isArrowPressingButtonAt(wx, wy, wz) {
    return EntityManager.isAnyProjectileInBox(
        wx - 0.05, wy - 0.05, wz - 0.05,
        wx + 1.05, wy + 1.05, wz + 1.05
    );
}

const _burnoutParticleVec = new THREE.Vector3();
const RedstoneEngine = createRedstoneEngine({
    chunkHeight: CHUNK_HEIGHT,
    isOpaqueBlock: _isOpaqueBlock,
    isRedstoneConductive: _isRedstoneConductive,
    blockConfigFastArray: _blockConfigFastArray,
    getWorldRawLoaded: _getWorldRawLoaded,
    setBlockFromWorldTick: (wx, wy, wz, newRaw) => setBlockFromWorldTick(wx, wy, wz, newRaw, true),
    setWorldBlock,
    notifyWorldBlockChanged,
    isCoordInTransit: PistonEngine.isCoordInTransit,
    tickScheduler: TickScheduler,
    getCurrentTick: () => worldTickCount,
    isEntityOnBlock: isAnyEntityOnBlock,
    isArrowPressingButton: isArrowPressingButtonAt,
    getBlockEntity: (wx, wy, wz) => BlockEntityManager.get(wx, wy, wz),
    ensureBlockEntity: (wx, wy, wz, typeId) => BlockEntityManager.get(wx, wy, wz) || BlockEntityManager.create(wx, wy, wz, typeId),
    getContainerAnalogSignal: (wx, wy, wz) => BlockEntityManager.getAnalogSignal(wx, wy, wz),
    onTorchBurnout: (wx, wy, wz) => {
        for (let i = 0; i < 5; i++) {
            spawnEffectParticle(
                "smoke",
                wx + 0.5 + (Math.random() - 0.5) * 0.3,
                wy + 0.65 + Math.random() * 0.2,
                wz + 0.5 + (Math.random() - 0.5) * 0.3,
                0, 0, 0
            );
        }
    }
});

PistonEngine.init({
    getRaw: _getWorldRawLoaded,
    setBlock: setWorldBlock,
    notifyBlock: notifyWorldBlockChanged,
    getEngine: () => RedstoneEngine,
    getCurrentTick: () => worldTickCount,
    isHandlingScheduledTicks: () => isHandlingScheduledTicks
});

/* ======================================================
   【流体シミュレーションエンジン】(fluid_engine.js へ分離済)
   ====================================================== */
const _fluidParticleVec = new THREE.Vector3();
const FluidEngine = createFluidEngine({
    chunkHeight: CHUNK_HEIGHT,
    isOpaqueBlock: _isOpaqueBlock,
    blockConfigFastArray: _blockConfigFastArray,
    getWorldRawLoaded: _getWorldRawLoaded,
    setBlockFromWorldTick: (wx, wy, wz, newRaw, srcX = wx, srcZ = wz) => {
        const srcKey = encodeChunkKey(srcX >> 4, srcZ >> 4);
        const persist = ChunkSaveManager.playerModifiedKeys.has(srcKey);
        return setBlockFromWorldTick(wx, wy, wz, newRaw, persist);
    },
    tickScheduler: TickScheduler,
    onFluidReplacedBlock: (wx, wy, wz, oldRaw) => {
        const oldId = getRawBlockId(oldRaw);
        _fluidParticleVec.set(wx + 0.5, wy + 0.5, wz + 0.5);
        createMinecraftBreakParticles(_fluidParticleVec, oldId, 0.7, getRawLocalState(oldRaw));
        RedstoneEngine.onBlockChanged(wx, wy, wz);
    }
});

const TextureAnimator = createTextureAnimator();

const FlameEngine = createFlameEngine({
    chunkHeight: CHUNK_HEIGHT,
    blockTypes: BLOCK_TYPES,
    isOpaqueBlock: _isOpaqueBlock,
    blockConfigFastArray: _blockConfigFastArray,
    getWorldRawLoaded: _getWorldRawLoaded,
    setWorldBlock,
    setBlockSilent: (wx, wy, wz, newRaw) => {
        if (wy < 0 || wy >= CHUNK_HEIGHT) return false;
        const key = encodeChunkKey(wx >> 4, wz >> 4);
        const dataArray = ChunkSaveManager.modifiedChunks.get(key);
        if (!dataArray) return false;
        dataArray[wy | ((wz & 15) << 8) | ((wx & 15) << 12)] = newRaw & 0xFFFF;
        if (ChunkSaveManager.playerModifiedKeys.has(key)) {
            ChunkSaveManager.dirtySaveKeys.add(key);
        }
        return true;
    },
    tickScheduler: TickScheduler,
    difficulty: 2
});

function setBlockFromWorldTick(wx, wy, wz, newRaw, forcePersist = false, emitPP = true) {
    if (wy < 0 || wy >= CHUNK_HEIGHT) return false;
    const cx = wx >> 4;
    const cz = wz >> 4;
    const lx = wx & 15;
    const lz = wz & 15;
    const key = encodeChunkKey(cx, cz);

    const dataArray = ChunkSaveManager.modifiedChunks.get(key);
    if (!dataArray) return false;

    const idx = wy | (lz << 8) | (lx << 12);
    const oldRaw = dataArray[idx];
    const packed = newRaw & 0xFFFF;
    if (oldRaw === packed) return false;

    // ブロック種自体が変わった時のみ BlockEntity を破棄（かまどの lit 切替等の状態変更では保持）
    if (getRawBlockId(oldRaw) !== getRawBlockId(packed)) {
        BlockEntityManager.remove(wx, wy, wz);
    }
    dataArray[idx] = packed;
    bumpChunkEditVersion(key);
    let shouldPersist = forcePersist;
    if (!shouldPersist && !ChunkSaveManager.playerModifiedKeys.has(key)) {
        const oldId = getRawBlockId(oldRaw);
        if (_isLeavesBlock[oldId] === 1 && getRawBlockId(packed) === BLOCK_TYPES.SKY) {
            if (
                ChunkSaveManager.playerModifiedKeys.has(encodeChunkKey(cx + 1, cz)) ||
                ChunkSaveManager.playerModifiedKeys.has(encodeChunkKey(cx - 1, cz)) ||
                ChunkSaveManager.playerModifiedKeys.has(encodeChunkKey(cx, cz + 1)) ||
                ChunkSaveManager.playerModifiedKeys.has(encodeChunkKey(cx, cz - 1))
            ) {
                shouldPersist = true;
            }
        }
    }
    if (shouldPersist) {
        ChunkSaveManager.playerModifiedKeys.add(key);
        ChunkSaveManager.dirtySaveKeys.add(key);
    } else if (ChunkSaveManager.playerModifiedKeys.has(key)) {
        ChunkSaveManager.dirtySaveKeys.add(key);
    }

    _tickLightDirtySet.clear();
    updateLightAtBlockChange(wx, wy, wz, oldRaw, packed, _tickLightDirtySet);

    requestBlockSectionUpdate(wx, wy, wz);

    for (const [dKey, dMask] of _tickLightDirtySet.entries()) {
        if (loadedChunks.has(dKey)) {
            requestChunkUpdateMaskByKey(dKey, dMask);
        }
    }

    if (emitPP) {
        notifyNeighborsPP(wx, wy, wz, oldRaw, packed);
    }
    if (getRawBlockId(oldRaw) !== getRawBlockId(packed)) {
        checkFallingBlocksNear(wx, wy, wz);
    }
    return true;
}

// --- ランダムTick処理（高速 xorshift32 ＆ ブロックIDハンドラテーブル） ---
let _tickRngState = 0x9E3779B9;
function nextTickRng() {
    let x = _tickRngState | 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    _tickRngState = x;
    return x >>> 0;
}

const RANDOM_TICK_HANDLERS = new Array(MAX_BLOCK_IDS).fill(null);

export function registerRandomTickHandler(blockId, fn) {
    const id = blockId & 0xFFF;
    if (id >= 0 && id < RANDOM_TICK_HANDLERS.length && typeof fn === "function") {
        RANDOM_TICK_HANDLERS[id] = fn;
    }
}

if (BLOCK_TYPES.LAVA) {
    registerRandomTickHandler(BLOCK_TYPES.LAVA, (wx, wy, wz) => {
        FlameEngine.onLavaRandomTick(wx, wy, wz);
    });
}

// ランダムTickフック用再利用コンテキスト（ゼロGC）
const _randomTickCtx = {
    x: 0,
    y: 0,
    z: 0,
    blockId: 0,
    state: 0,
    raw: 0,
    chunkHeight: CHUNK_HEIGHT,
    getBlockId: _getWorldBlockIdLoaded,
    getRaw: _getWorldRawLoaded,
    getLightOpacity: getBlockLightOpacity,
    getLightLevel: _getWorldLightCell,
    setBlock: setBlockFromWorldTick,
    nextRng: nextTickRng
};

const RANDOM_TICKS_PER_CHUNK = 12;
const _randomTickCoordTmp = { cx: 0, cz: 0 };

function processRandomTicks(pCx, pCz) {
    let chunksSampled = 0;
    const maxChunksPerTick = 48;

    for (const key of loadedChunks.keys()) {
        decodeChunkKey(key, _randomTickCoordTmp);
        const cx = _randomTickCoordTmp.cx;
        const cz = _randomTickCoordTmp.cz;
        if (Math.abs(cx - pCx) > simulationDistance || Math.abs(cz - pCz) > simulationDistance) {
            continue;
        }

        const vData = ChunkSaveManager.modifiedChunks.get(key);
        if (!vData) continue;

        const baseX = cx << 4;
        const baseZ = cz << 4;

        for (let s = 0; s < RANDOM_TICKS_PER_CHUNK; s++) {
            const r = nextTickRng();
            const lx = r & 15;
            const lz = (r >>> 4) & 15;
            const ly = 1 + ((r >>> 8) & 127); // Y=1..128 帯を高速サンプル

            const raw = vData[ly | (lz << 8) | (lx << 12)];
            if (raw === 0) continue;

            const blockId = getRawBlockId(raw);
            const cfg = _blockConfigFastArray[blockId];
            if (cfg && typeof cfg.onRandomTick === "function") {
                _randomTickCtx.x = baseX + lx;
                _randomTickCtx.y = ly;
                _randomTickCtx.z = baseZ + lz;
                _randomTickCtx.blockId = blockId;
                _randomTickCtx.state = getRawLocalState(raw);
                _randomTickCtx.raw = raw;
                cfg.onRandomTick(_randomTickCtx);
                continue;
            }

            const handler = RANDOM_TICK_HANDLERS[blockId];
            if (handler) {
                handler(baseX + lx, ly, baseZ + lz, raw);
            }
        }

        if (++chunksSampled >= maxChunksPerTick) break;
    }
}

/**
 * 固定 20 TPS 物理シミュレーション 1ステップ実行（Minecraft Java Edition 準拠）
 */
function runPhysicsStep() {
    player.prevPosition.copy(player.position);
    if (sleepState.active) {
        player.velocity.set(0, 0, 0);
        return;
    }

    const isSpectator = (PlayerData.data.gameMode === GAME_MODES.SPECTATOR);
    if (isSpectator) {
        flightMode = true;
        wasUnderwater = false;
        wasInLava = false;
        physicsStepCounter++;
        updateFlightPhysics();
        player.position.add(player.velocity);
        player.onGround = false;
        applyPostMovePhysics();
        PlayerData.data.fallDistance = 0;
        return;
    }

    const prevUnderwater = wasUnderwater;
    const prevInLava = wasInLava;
    wasUnderwater = isPlayerEntireBodyInWater();
    wasInLava = isPlayerInLava();
    physicsStepCounter++;

    // 着水時の水しぶき（Java Edition Entity#doWaterSplashEffect 準拠: 水のみ）
    if (wasUnderwater && !prevUnderwater) {
        for (let i = 0; i < 8; i++) {
            spawnEffectParticle(
                "splash",
                player.position.x + (Math.random() - 0.5) * 0.6,
                player.position.y + 0.6 + Math.random() * 0.3,
                player.position.z + (Math.random() - 0.5) * 0.6,
                (Math.random() - 0.5) * 0.14,
                0.10 + Math.random() * 0.14,
                (Math.random() - 0.5) * 0.14
            );
        }
    }

    // 溶岩突入時の煙＆火花パーティクル（水しぶきは出さない）
    if (wasInLava && !prevInLava) {
        for (let i = 0; i < 6; i++) {
            spawnEffectParticle(
                "smoke",
                player.position.x + (Math.random() - 0.5) * 0.6,
                player.position.y + 0.5 + Math.random() * 0.4,
                player.position.z + (Math.random() - 0.5) * 0.6,
                0, 0.06, 0, 1.1
            );
            if ((i & 1) === 0) {
                spawnEffectParticle(
                    "lava",
                    player.position.x + (Math.random() - 0.5) * 0.5,
                    player.position.y + 0.6 + Math.random() * 0.2,
                    player.position.z + (Math.random() - 0.5) * 0.5,
                    0, 0, 0, 1.0
                );
            }
        }
    }

    // Java Edition 準拠: 満腹度 6 (肉3個) 以下または食事中・弓引き絞り中はダッシュ不可
    if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL && (PlayerData.data.foodLevel <= 6 || eatState.active || bowChargeState.active)) {
        dashActive = false;
    }

    const jumpedThisStep = (!flightMode && keys[" "] && player.onGround && !wasUnderwater && !wasInLava);
    if (jumpedThisStep) {
        jumpRequest = true;
    }

    if (flightMode) {
        updateFlightPhysics();
    } else if (wasUnderwater) {
        updateUnderwaterPhysics();
    } else if (wasInLava) {
        updateLavaPhysics();
    } else {
        updateNormalPhysics();
    }

    const prevOnGround = player.onGround;
    resolvePlayerCollision();
    updateOnGround();
    applyPostMovePhysics();

    // Java Edition Player#checkMovementStatistics 準拠の移動＆ジャンプ満腹消耗
    if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL && !flightMode) {
        if (jumpedThisStep) {
            addPlayerExhaustion(dashActive ? 0.2 : 0.05);
        }
        const moveDistXZ = Math.hypot(player.position.x - player.prevPosition.x, player.position.z - player.prevPosition.z);
        if (moveDistXZ > 0.001) {
            if (wasUnderwater) {
                addPlayerExhaustion(0.01 * moveDistXZ);
            } else if (player.onGround && dashActive) {
                addPlayerExhaustion(0.1 * moveDistXZ);
            }
        }
    }

    // サバイバルモード時の落下ダメージ計算（Java Edition 準拠: 3マス超で1ダメージ/マス、溶岩は落下距離半減）
    if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL && !flightMode && !wasUnderwater) {
        if (wasInLava) {
            PlayerData.data.fallDistance *= 0.5;
        }
        if (!player.onGround && player.velocity.y < 0) {
            const dy = player.prevPosition.y - player.position.y;
            if (dy > 0) PlayerData.data.fallDistance += dy;
        } else if (player.onGround && !prevOnGround) {
            const dmg = Math.floor(PlayerData.data.fallDistance - 3.0);
            if (dmg > 0) {
                PlayerData.data.health = Math.max(0, PlayerData.data.health - dmg);
                addChatMessage(`落下ダメージ -${dmg} (HP: ${PlayerData.data.health}/20)`, "#ff5555");
                if (PlayerData.data.health <= 0) {
                    respawnPlayer();
                }
            }
            PlayerData.data.fallDistance = 0;
        } else if (player.onGround) {
            PlayerData.data.fallDistance = 0;
        }
    } else {
        PlayerData.data.fallDistance = 0;
    }

    // 移動パーティクル（ダッシュ足元破片・水中泡・溶岩煙＆火花・高所着地破片）
    if (!flightMode) {
        const horizSpd = Math.hypot(player.position.x - player.prevPosition.x, player.position.z - player.prevPosition.z);
        if (wasUnderwater) {
            if (horizSpd > 0.04 && (physicsStepCounter % 3) === 0) {
                spawnEffectParticle(
                    "bubble",
                    player.position.x + (Math.random() - 0.5) * 0.5,
                    player.position.y + 0.4 + Math.random() * 0.8,
                    player.position.z + (Math.random() - 0.5) * 0.5,
                    0, 0.04, 0
                );
            }
        } else if (wasInLava) {
            if ((physicsStepCounter % 5) === 0) {
                spawnEffectParticle(
                    "smoke",
                    player.position.x + (Math.random() - 0.5) * 0.5,
                    player.position.y + 0.5 + Math.random() * 0.6,
                    player.position.z + (Math.random() - 0.5) * 0.5,
                    0, 0.04, 0, 1.0
                );
                if (horizSpd > 0.02 && Math.random() < 0.45) {
                    spawnEffectParticle(
                        "lava",
                        player.position.x + (Math.random() - 0.5) * 0.5,
                        player.position.y + 0.4 + Math.random() * 0.4,
                        player.position.z + (Math.random() - 0.5) * 0.5,
                        0, 0, 0, 0.9
                    );
                }
            }
        } else if (player.onGround) {
            const belowId = _getWorldBlockIdLoaded(
                Math.floor(player.position.x),
                Math.floor(player.position.y - 0.15),
                Math.floor(player.position.z)
            );
            if (belowId > 0 && belowId !== BLOCK_TYPES.SKY) {
                if (dashActive && horizSpd > 0.14 && (physicsStepCounter & 1) === 0) {
                    spawnBlockSprintParticle(player.position.x, player.position.y, player.position.z, belowId, 1, 0.9);
                }
                if (!prevOnGround && (player.prevPosition.y - player.position.y) > 0.28) {
                    spawnBlockSprintParticle(player.position.x, player.position.y, player.position.z, belowId, 6, 1.15);
                }
            }
        }
    }

    // サバイバル時: Java Edition 準拠 環境ダメージ統合（溶岩・炎・延焼・窒息・溺死・サボテン）
    if (envHurtInvulnTicks > 0) envHurtInvulnTicks--;

    if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
        const applyEnvDamage = (amount, message, ignoreCooldown = false) => {
            if (!ignoreCooldown && envHurtInvulnTicks > 0) return false;
            envHurtInvulnTicks = 10; // Java Edition 無敵時間 10 ticks (0.5秒)
            PlayerData.data.health = Math.max(0, PlayerData.data.health - amount);
            addChatMessage(`${message} -${amount} (HP: ${Math.ceil(PlayerData.data.health)}/20)`, "#ff5555");
            if (PlayerData.data.health <= 0) {
                respawnPlayer();
            }
            return true;
        };

        const aabb = getPlayerAABB(player.position);
        const eps = 0.001;
        const ix0 = Math.floor(aabb.min.x + eps) | 0;
        const ix1 = Math.floor(aabb.max.x - eps) | 0;
        const iy0 = Math.floor(aabb.min.y + eps) | 0;
        const iy1 = Math.floor(aabb.max.y - eps) | 0;
        const iz0 = Math.floor(aabb.min.z + eps) | 0;
        const iz1 = Math.floor(aabb.max.z - eps) | 0;

        let touchedWater = false;
        let touchedLava = false;
        let touchedFire = false;
        let touchedCactus = false;

        for (let y = iy0; y <= iy1; y++) {
            for (let x = ix0; x <= ix1; x++) {
                for (let z = iz0; z <= iz1; z++) {
                    const bid = _getWorldBlockIdLoaded(x, y, z);
                    if (bid === BLOCK_TYPES.WATER) touchedWater = true;
                    else if (bid === BLOCK_TYPES.LAVA) touchedLava = true;
                    else if (BLOCK_TYPES.FIRE && bid === BLOCK_TYPES.FIRE) touchedFire = true;
                    else if (BLOCK_TYPES.CACTUS && bid === BLOCK_TYPES.CACTUS) touchedCactus = true;
                }
            }
        }

        // 1. 水に触れたら即消火（Java Edition 準拠）
        if (touchedWater || wasUnderwater) {
            PlayerData.data.fireTicks = 0;
        }

        // 2. 溶岩ダメージ (4 dmg / 10 ticks + 15秒延焼)
        if (touchedLava) {
            if (PlayerData.data.fireTicks < 300) PlayerData.data.fireTicks = 300;
            applyEnvDamage(4, "溶岩で泳ごうとした");
        }
        // 3. 炎ブロック接触ダメージ (1 dmg / 10 ticks + 8秒延焼)
        else if (touchedFire) {
            if (PlayerData.data.fireTicks < 160) PlayerData.data.fireTicks = 160;
            applyEnvDamage(1, "炎に焼かれた");
        }

        // 4. 延焼継続ダメージ (1 dmg / 20 ticks)
        if (PlayerData.data.fireTicks > 0) {
            PlayerData.data.fireTicks--;
            if (!touchedLava && !touchedFire && (PlayerData.data.fireTicks % 20) === 0 && PlayerData.data.fireTicks > 0) {
                applyEnvDamage(1, "火傷でダメージ", true);
            }
        }

        // 5. サボテン接触ダメージ (1 dmg / 10 ticks)
        if (touchedCactus) {
            applyEnvDamage(1, "サボテンに刺さった");
        }

        // 6. 窒息ダメージ (Java Edition Entity#isInWall 準拠: 目線周囲が固体フルブロックに埋没)
        const eyeY = player.position.y + getCurrentPlayerHeight() - 0.08;
        const sx0 = Math.floor(player.position.x - 0.22) | 0;
        const sx1 = Math.floor(player.position.x + 0.22) | 0;
        const sy0 = Math.floor(eyeY - 0.04) | 0;
        const sy1 = Math.floor(eyeY + 0.04) | 0;
        const sz0 = Math.floor(player.position.z - 0.22) | 0;
        const sz1 = Math.floor(player.position.z + 0.22) | 0;
        let isSuffocating = false;
        let eyeInWater = false;

        wallScan: for (let y = sy0; y <= sy1; y++) {
            for (let x = sx0; x <= sx1; x++) {
                for (let z = sz0; z <= sz1; z++) {
                    const raw = _getWorldRawLoaded(x, y, z);
                    if (raw <= 0) continue;
                    const bid = getRawBlockId(raw);
                    if (bid === BLOCK_TYPES.WATER) {
                        eyeInWater = true;
                        continue;
                    }
                    if (_isOpaqueBlock[bid] === 1) {
                        isSuffocating = true;
                        break wallScan;
                    }
                    const bCfg = _blockConfigFastArray[bid];
                    if (bCfg && bCfg.isSlab === true && hasBlockStateProp(bid, "type") &&
                        getBlockStateProp(bid, getRawLocalState(raw), "type") === "double") {
                        isSuffocating = true;
                        break wallScan;
                    }
                }
            }
        }

        if (isSuffocating) {
            applyEnvDamage(1, "壁の中で窒息した");
        }

        // 7. 水中窒息（溺死）ダメージ (Java Edition: 酸素300 ticks -> 0で20 ticksごとに2 dmg)
        isEyeInWater = eyeInWater;
        if (eyeInWater) {
            PlayerData.data.air -= 1;
            if (PlayerData.data.air <= -20) {
                PlayerData.data.air = 0;
                applyEnvDamage(2, "溺れた", true);
            }
        } else if (PlayerData.data.air < PlayerData.data.maxAir) {
            PlayerData.data.air = PlayerData.data.maxAir;
        }
    } else {
        isEyeInWater = false;
        PlayerData.data.fireTicks = 0;
        PlayerData.data.air = PlayerData.data.maxAir;
    }

    resetLastPlacedIfOnGround();
}

const _entityStepCtx = {
    x: 0,
    y: 0,
    z: 0,
    blockId: 0,
    state: 0,
    cfg: null,
    setState: null,
    scheduleTick: null
};

function triggerEntityStepAt(x, y, z) {
    if (y < 0 || y >= CHUNK_HEIGHT) return;
    const raw = _getWorldRawLoaded(x, y, z);
    if (raw <= 0) return;
    const id = getRawBlockId(raw);
    const cfg = _blockConfigFastArray[id];
    if (!cfg || typeof cfg.onEntityStep !== "function") return;
    if (!isAnyEntityOnBlock(x, y, z)) return;

    _entityStepCtx.x = x;
    _entityStepCtx.y = y;
    _entityStepCtx.z = z;
    _entityStepCtx.blockId = id;
    _entityStepCtx.state = getRawLocalState(raw);
    _entityStepCtx.cfg = cfg;
    _entityStepCtx.setState = (nextMeta) => {
        const packed = packRawBlock(id, nextMeta);
        if (setBlockFromWorldTick(x, y, z, packed, true)) {
            RedstoneEngine.onBlockChanged(x, y, z);
        }
    };
    _entityStepCtx.scheduleTick = (delay, type = "redstone_device", priority = -1, payload = 0) => {
        TickScheduler.schedule(x, y, z, delay, type, priority, payload);
    };
    cfg.onEntityStep(_entityStepCtx);
}

/**
 * プレイヤー＋全モブの足元と重なるブロックの onEntityStep フックを実行（感圧板等）
 */
function processEntityBlockSteps() {
    if (player) {
        const aabb = getPlayerAABB(player.position);
        const ix0 = Math.floor(aabb.min.x) | 0, ix1 = Math.floor(aabb.max.x) | 0;
        const iy0 = Math.floor(aabb.min.y) | 0, iy1 = Math.floor(aabb.max.y) | 0;
        const iz0 = Math.floor(aabb.min.z) | 0, iz1 = Math.floor(aabb.max.z) | 0;
        for (let y = iy0; y <= iy1; y++) {
            for (let x = ix0; x <= ix1; x++) {
                for (let z = iz0; z <= iz1; z++) {
                    triggerEntityStepAt(x, y, z);
                }
            }
        }
    }

    const ents = EntityManager.entities;
    for (let i = 0; i < ents.length; i++) {
        const e = ents[i];
        triggerEntityStepAt(Math.floor(e.x), Math.floor(e.y), Math.floor(e.z));
    }

    const droppedItems = ItemEntityManager.items;
    for (let i = 0; i < droppedItems.length; i++) {
        const it = droppedItems[i];
        triggerEntityStepAt(Math.floor(it.x), Math.floor(it.y), Math.floor(it.z));
    }

    const arrows = EntityManager.projectiles;
    for (let i = 0; i < arrows.length; i++) {
        const pr = arrows[i];
        const ax = Math.floor(pr.x), ay = Math.floor(pr.y), az = Math.floor(pr.z);
        triggerArrowButtonAt(ax, ay, az);
        triggerEntityStepAt(ax, ay, az);
        triggerEntityStepAt(ax, ay + 1, az);
    }
}

/**
 * 矢が木のボタン (OAK_BUTTON) に触れた・刺さったときに ON にし、30 ticks 後の解放チェックを予約する
 */
function triggerArrowButtonAt(x, y, z) {
    if (y < 0 || y >= CHUNK_HEIGHT) return;
    const raw = _getWorldRawLoaded(x, y, z);
    if (raw <= 0) return;
    const id = getRawBlockId(raw);
    const cfg = _blockConfigFastArray[id];
    if (!cfg || cfg.redstoneRole !== "button") return;
    if (id !== BLOCK_TYPES.OAK_BUTTON && cfg.arrowsCanPress !== true) return;
    if (!hasBlockStateProp(id, "powered")) return;

    const meta = getRawLocalState(raw);
    const holdTicks = cfg.buttonHoldTicks ?? 30;
    if (!getBlockStateProp(id, meta, "powered")) {
        const nextMeta = setBlockStateProp(id, meta, "powered", true);
        if (setBlockFromWorldTick(x, y, z, packRawBlock(id, nextMeta), true)) {
            RedstoneEngine.onBlockChanged(x, y, z, raw);
        }
    }
    TickScheduler.schedule(x, y, z, holdTicks, "redstone_device", -1, 0);
}

/**
 * 本家 Java Edition ClientLevel#doAnimateTick 準拠の周囲環境パーティクル
 * （松明の炎＆煙・燃焼中かまど・溶岩火花・通電レッドストーン火花）
 */
function spawnAmbientBlockParticles() {
    if (!player) return;
    const px = Math.floor(player.position.x) | 0;
    const py = Math.floor(player.position.y) | 0;
    const pz = Math.floor(player.position.z) | 0;

    const {
        TORCH, FURNACE, LAVA, FIRE, SKY,
        REDSTONE_TORCH, REDSTONE_WIRE, REDSTONE_REPEATER_ON, REDSTONE_BLOCK
    } = BLOCK_TYPES;

    for (let i = 0; i < 28; i++) {
        const r = nextTickRng();
        const wx = px + ((r % 29) - 14);
        const wz = pz + ((((r >>> 6) | 0) % 29) - 14);
        const wy = py + ((((r >>> 12) | 0) % 17) - 8);
        if (wy < 1 || wy >= CHUNK_HEIGHT - 1) continue;

        const raw = _getWorldRawLoaded(wx, wy, wz);
        if (raw <= 0) continue;
        const id = getRawBlockId(raw);

        if (id === TORCH) {
            if (Math.random() < 0.35) {
                const tx = wx + 0.5;
                const ty = wy + 0.7;
                const tz = wz + 0.5;
                spawnEffectParticle("smoke", tx, ty, tz, 0, 0, 0, 1.0);
                spawnEffectParticle("flame", tx, ty, tz, 0, 0, 0, 1.0);
            }
        } else if (id === REDSTONE_TORCH) {
            if (getBlockStateProp(id, getRawLocalState(raw), "lit") && Math.random() < 0.35) {
                spawnEffectParticle(
                    "redstone",
                    wx + 0.5 + (Math.random() - 0.5) * 0.2,
                    wy + 0.7 + (Math.random() - 0.5) * 0.2,
                    wz + 0.5 + (Math.random() - 0.5) * 0.2,
                    0, 0, 0, 1.0
                );
            }
        } else if (id === REDSTONE_WIRE) {
            if ((getRawLocalState(raw) & 15) > 0 && Math.random() < 0.25) {
                spawnEffectParticle(
                    "redstone",
                    wx + 0.2 + Math.random() * 0.6,
                    wy + 0.1,
                    wz + 0.2 + Math.random() * 0.6,
                    0, 0, 0, 0.9
                );
            }
        } else if (id === REDSTONE_REPEATER_ON || id === REDSTONE_BLOCK) {
            if (Math.random() < 0.2) {
                spawnEffectParticle(
                    "redstone",
                    wx + 0.2 + Math.random() * 0.6,
                    wy + (id === REDSTONE_BLOCK ? 1.05 : 0.4),
                    wz + 0.2 + Math.random() * 0.6,
                    0, 0, 0, 0.9
                );
            }
        } else if (id === FURNACE) {
            const meta = getRawLocalState(raw);
            if (getBlockStateProp(id, meta, "lit") && Math.random() < 0.4) {
                const facing = getBlockStateProp(id, meta, "facing");
                let fx = wx + 0.5, fz = wz + 0.5;
                const sideOff = Math.random() * 0.6 - 0.3;
                if (facing === "north") { fx += sideOff; fz = wz - 0.02; }
                else if (facing === "south") { fx += sideOff; fz = wz + 1.02; }
                else if (facing === "east") { fx = wx + 1.02; fz += sideOff; }
                else { fx = wx - 0.02; fz += sideOff; }
                const fy = wy + Math.random() * 0.375;
                spawnEffectParticle("smoke", fx, fy, fz, 0, 0, 0, 1.0);
                spawnEffectParticle("flame", fx, fy, fz, 0, 0, 0, 1.0);
            }
        } else if (id === LAVA) {
            if (_getWorldBlockIdLoaded(wx, wy + 1, wz) === SKY && Math.random() < 0.08) {
                const lx = wx + Math.random();
                const ly = wy + 1.0;
                const lz = wz + Math.random();
                spawnEffectParticle("lava", lx, ly, lz, 0, 0, 0, 1.0);
            }
        } else if (FIRE && id === FIRE) {
            if (Math.random() < 0.5) {
                spawnEffectParticle(
                    "smoke",
                    wx + Math.random(),
                    wy + 0.5 + Math.random() * 0.5,
                    wz + Math.random(),
                    0, 0.03, 0, 1.2
                );
            }
        }
    }
}

function runWorldTick(pCx, pCz) {
    worldTickCount++;
    ticksInSecond++;
    isInsideWorldTick = true;
    try {
        gameTime = (gameTime + TIME_SPEED) % TICKS_PER_DAY;
        TextureAnimator.tick();
        EntityManager.tick();
        FallingBlockManager.tick();
        ItemEntityManager.tick();
        BlockEntityManager.tick();
        processEntityBlockSteps();
        isHandlingScheduledTicks = true;
        try {
            TickScheduler.processTick(worldTickCount);  // Phase 1: リピーター・トーチ・ボタン
        } finally {
            isHandlingScheduledTicks = false;
        }
        PistonEngine.runBlockEvents(worldTickCount);    // Phase 2: ピストン BlockEvent 実行
        PistonEngine.tickMovingBlocks(worldTickCount);  // Phase 3: 移動中ブロック(2gt)の到着確定
        stepPlayerHungerAndRegen();
        processRandomTicks(pCx, pCz);
        spawnAmbientBlockParticles();
        ContainerUI.refreshIfOpen();
        ContainerUI.updateSurvivalHUD(PlayerData.data, isEyeInWater);
    } finally {
        isInsideWorldTick = false;
    }
}

function isOpaqueBlockAtCameraPos(wx, wy, wz) {
    const raw = _getWorldRawLoaded(Math.floor(wx), Math.floor(wy), Math.floor(wz));
    if (raw <= 0) return false;
    const bid = getRawBlockId(raw);
    if (_isOpaqueBlock[bid] === 1) return true;
    const bCfg = _blockConfigFastArray[bid];
    return !!(
        bCfg &&
        bCfg.isSlab === true &&
        hasBlockStateProp(bid, "type") &&
        getBlockStateProp(bid, getRawLocalState(raw), "type") === "double"
    );
}

function isCameraInsideSolidBlock() {
    const cx = camera.position.x;
    const cy = camera.position.y;
    const cz = camera.position.z;
    const eps = 0.12; // nearクリップ境界での1フレーム暗転・チラつきを防止
    return (
        isOpaqueBlockAtCameraPos(cx, cy, cz) ||
        isOpaqueBlockAtCameraPos(cx + eps, cy, cz) ||
        isOpaqueBlockAtCameraPos(cx - eps, cy, cz) ||
        isOpaqueBlockAtCameraPos(cx, cy + eps, cz) ||
        isOpaqueBlockAtCameraPos(cx, cy - eps, cz) ||
        isOpaqueBlockAtCameraPos(cx, cy, cz + eps) ||
        isOpaqueBlockAtCameraPos(cx, cy, cz - eps)
    );
}

/**
 * Java Edition 準拠 セクション可視グラフ(VisGraph) ＋ 視錐台 BFS オクルージョンカリング
 */
function updateChunkFrustumCulling() {
    const disableOcclusion = (PlayerData.data.gameMode === GAME_MODES.SPECTATOR) && isCameraInsideSolidBlock();
    OcclusionCuller.update(loadedChunks, camera, CHUNK_VISIBLE_DISTANCE, disableOcclusion);
}

function animate() {
    requestAnimationFrame(animate);

    let delta = clock.getDelta();
    if (delta > 0.1) delta = 0.1; // タブ復帰・スパイク対策
    const now = performance.now();

    const pCx = getChunkCoord(player.position.x);
    const pCz = getChunkCoord(player.position.z);

    // 0. -------- ロード・スポーン待機ガード --------
    if (!player.spawnFixed) {
        const spawnKey = encodeChunkKey(pCx, pCz);
        if (loadedChunks.has(spawnKey)) {
            if (player.position.y === 40) {
                const sx = Math.floor(player.position.x);
                const sz = Math.floor(player.position.z);
                let safeY = SEA_LEVEL + 2;
                for (let y = CHUNK_HEIGHT - 2; y >= 1; y--) {
                    const bid = getVoxelAtWorld(sx, y, sz, false);
                    if (bid === BLOCK_TYPES.SKY) continue;
                    const cfg = _blockConfigFastArray[bid];
                    if (cfg && (cfg.collision !== false || cfg.geometryType === "water")) {
                        safeY = y + 1.05;
                        break;
                    }
                }
                player.position.y = safeY;
            }
            player.prevPosition.copy(player.position);
            player.spawnFixed = true;
            SkySystem.update(gameTime);
        } else {
            player.velocity.y = 0;
            updateChunks();
            processChunkQueue(true);
            return;
        }
    }
    frameCount++;

    // 1. -------- 固定タイムステップ実行（ポーズ中はシミュレーション完全停止） --------
    if (!isPaused) {
        // 1-A. 固定 60Hz 物理シミュレーション（どのリフレッシュレートでも同一の移動・重力・ジャンプ）
        camera.rotation.set(pitch, yaw, 0);
        physicsAccumulator += delta;
        let physSteps = 0;
        while (physicsAccumulator >= PHYSICS_FIXED_DT && physSteps < MAX_PHYSICS_STEPS_PER_FRAME) {
            runPhysicsStep();
            physicsAccumulator -= PHYSICS_FIXED_DT;
            physSteps++;
        }
        if (physSteps >= MAX_PHYSICS_STEPS_PER_FRAME && physicsAccumulator > PHYSICS_FIXED_DT) {
            physicsAccumulator = 0; // スパイラル・オブ・デス防止
        }

        // 1-B. 固定 20 TPS ワールドロジックTick（時間進行・予約Tick・ランダムTick）
        worldTickAccumulator += delta;
        let worldSteps = 0;
        while (worldTickAccumulator >= WORLD_TICK_DT && worldSteps < MAX_WORLD_TICKS_PER_FRAME) {
            runWorldTick(getChunkCoord(player.position.x), getChunkCoord(player.position.z));
            worldTickAccumulator -= WORLD_TICK_DT;
            worldSteps++;
        }
        if (worldSteps >= MAX_WORLD_TICKS_PER_FRAME && worldTickAccumulator > WORLD_TICK_DT) {
            worldTickAccumulator = 0;
        }

        // 1-C. パーティクル・雲スクロール・ピストンアニメーション・サバイバル採掘更新
        updateBlockParticles(delta);
        updateCloudTiles(delta);
        PistonAnimator.update(delta);
        ChestAnimator.update(delta);
        updateSurvivalMining(delta);
        updateBowCharge(delta);
        updateEating(delta);
        updateSleeping(delta);
    } else {
        resetMiningState();
        cancelBowCharge();
        cancelEatState();
        cancelSleepState();
        // ポーズ中は残余アキュムレータを破棄し、再開時のワープを防止
        physicsAccumulator = 0;
        worldTickAccumulator = 0;
        player.prevPosition.copy(player.position);
    }

    // 2. -------- 補間済み時間による昼夜サイクル・天体更新 --------
    const worldTickAlpha = isPaused ? 0 : (worldTickAccumulator * WORLD_TPS);
    const renderGameTime = (gameTime + worldTickAlpha * TIME_SPEED) % TICKS_PER_DAY;
    EntityManager.updateRenderInterpolation(isPaused ? 1.0 : worldTickAlpha);
    FallingBlockManager.updateRenderInterpolation(isPaused ? 1.0 : worldTickAlpha);
    ItemEntityManager.updateRenderInterpolation(isPaused ? 1.0 : worldTickAlpha);
    const currentSkyFactor = SkySystem.update(renderGameTime);

    const curPCx = getChunkCoord(player.position.x);
    const curPCz = getChunkCoord(player.position.z);

    // 3. -------- HUD（デバッグ情報）の更新（1秒ごと） --------
    if (now - lastFpsTime > 1000) {
        const elapsedSec = (now - lastFpsTime) * 0.001;
        const fps = Math.round(frameCount / elapsedSec);
        measuredTps = isPaused ? 0 : Math.min(WORLD_TPS, Math.round((ticksInSecond / elapsedSec) * 10) / 10);

        measuredChunkUpdates = chunkUpdatesInSecond;
        const queuedUpdates = pendingChunkUpdates.size + chunkQueue.length + priorityBuildQueue.length + chunkUpdateLookup.size + TerrainWorkerPool.pendingCount + LightWorkerPool.pendingCount + MeshWorkerPool.pendingCount;
        const editedCount = ChunkSaveManager.playerModifiedKeys.size;
        const unsavedCount = ChunkSaveManager.dirtySaveKeys.size;
        const cachedChunkCount = ChunkSaveManager.modifiedChunks.size;

        const drawCalls = renderer.info.render.calls;
        const triangles = renderer.info.render.triangles;

        const targetText = (typeof currentTargetBlockText !== 'undefined') ? currentTargetBlockText : "None";
        const moveMode = flightMode ? "Flight" : (wasUnderwater ? "Swimming" : (wasInLava ? "In Lava" : "Walking"));

        const pxInt = Math.floor(player.position.x);
        const py = player.position.y;
        const pzInt = Math.floor(player.position.z);
        const biome = _getBiomeAt(pxInt, pzInt);
        const biomeName = biome ? biome.name : "Unknown";

        const safeWorldName = String(currentWorldName || "新しい世界")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;");

        fpsCounter.innerHTML = `
        <b>Minecraft test 0.0.1</b> - ${safeWorldName}<br>
        Seed: ${currentSeed}<br>
        Time: ${getGameClock(gameTime)} (${Math.floor(gameTime)} ticks)<br>
       ${fps} fps, ${measuredTps.toFixed(1)} tps, ${measuredChunkUpdates} chunk updates (${queuedUpdates} queued)<br>
        <b>Draw calls: ${drawCalls}</b> (Tri: ${triangles.toLocaleString()})<br>
        ${editedCount} edited chunks (${unsavedCount} unsaved / ${cachedChunkCount} cached)<br>
        C: ${OcclusionCuller.stats.renderedSections}/${OcclusionCuller.stats.totalSections} sections (${loadedChunks.size} chunks, Quality: ${CHUNK_VISIBLE_DISTANCE})<br>
        Dimension: Overworld<br>
        <b>Biome: ${biomeName}</b><br>
        x: ${pxInt} (C: ${curPCx})<br>
        y: ${Math.round(py)} (feet)<br>
        z: ${pzInt} (C: ${curPCz})<br>
        E: ${EntityManager.count} mobs, ${ItemEntityManager.count} items, BE: ${BlockEntityManager.count}<br>
        Mode: ${moveMode} (${PlayerData.data.gameMode === GAME_MODES.SURVIVAL ? "Survival" : (PlayerData.data.gameMode === GAME_MODES.SPECTATOR ? "Spectator" : "Creative")}) / Dash: ${dashActive ? "ON" : "OFF"}<br>
        --------------------------<br>
        TargetBlock: ${targetText}
    `;

        frameCount = 0;
        ticksInSecond = 0;
        chunkUpdatesInSecond = 0;
        lastFpsTime = now;
    }

    // 4. -------- チャンク生成・アンロード & メッシュ再構築（1フレーム統合時間予算管理） --------
    updateChunks();
    const chunkPhaseStart = performance.now();
    // 回路・ピストン・流体など視界内の動的変化を最優先で反映
    processChunkUpdateQueue(4.0);
    processChunkUnloadQueue();
    let builtChunksThisFrame = 0;
    if ((performance.now() - chunkPhaseStart) < 5.0) {
        builtChunksThisFrame = processChunkQueue(false);
    }
    updateChunkFadeIns(now);
    chunkUpdateFrameTimer += delta;
    if (chunkUpdateFrameTimer > 0.016) {
        const remPending = 6.0 - (performance.now() - chunkPhaseStart);
        if (builtChunksThisFrame === 0 && pendingChunkUpdates.size > 0 && remPending > 1.5) {
            processPendingChunkUpdates(Math.min(3.0, remPending));
        }
        chunkUpdateFrameTimer = 0;
    }
    chunkCacheEvictTimer += delta;
    if (chunkCacheEvictTimer > 0.25) {
        evictDistantChunkCaches(curPCx, curPCz);
        chunkCacheEvictTimer = 0;
    }

    if (showChunkBorders) {
        chunkBorderMesh.position.set(curPCx * CHUNK_SIZE, 0, curPCz * CHUNK_SIZE);
    }

    // 5. -------- 描画補間によるカメラ位置の更新（本家 Camera.java 準拠） --------
    const physicsAlpha = isPaused ? 1.0 : (physicsAccumulator * PHYSICS_TPS);
    _interpPlayerPos.lerpVectors(player.prevPosition, player.position, physicsAlpha);

    // スニーク・飛行による目線高さ差分のみを滑らかに補間し、ジャンプ・落下は遅延ゼロで直結
    const targetEyeHeight = getCurrentPlayerHeight() - (flightMode ? 0.15 : 0);
    const eyeLerp = 1.0 - Math.exp(-18.0 * delta);
    smoothEyeHeight = THREE.MathUtils.lerp(smoothEyeHeight, targetEyeHeight, eyeLerp);

    camera.position.set(
        _interpPlayerPos.x,
        _interpPlayerPos.y + smoothEyeHeight,
        _interpPlayerPos.z
    );

    // Java Edition 準拠の動的視野角 (FOV Effects: ダッシュ+10% / 飛行+5% / 弓チャージ最大-15%)
    let fovMult = fovEffectsEnabled
        ? (dashActive ? (flightMode ? 1.15 : 1.10) : (flightMode ? 1.05 : 1.0))
        : 1.0;
    if (fovEffectsEnabled && bowChargeState.active) {
        const pullT = Math.min(1.0, bowChargeState.elapsed);
        fovMult *= (1.0 - (pullT * pullT) * 0.15);
    }
    const targetFov = Math.max(20, Math.min(125, baseCameraFov * fovMult));
    if (Math.abs(currentRenderFov - targetFov) > 0.02) {
        currentRenderFov += (targetFov - currentRenderFov) * (1.0 - Math.exp(-14.0 * delta));
        camera.fov = currentRenderFov;
        camera.updateProjectionMatrix();
    }

    // 6. -------- ブロック選択・情報の更新 --------
    if (!isPaused) {
        blockInfoTimer += delta;
        if (blockInfoTimer > 0.05) {
            // カメラ静止中でもピストン・回路・流体・チャンク読込による変化を即時反映
            // （変化がない場合は updateBlockSelection 内の Dirty Check でジオメトリ再構築をスキップ）
            updateTargetBlockDisplay(false);
            updateHeadBlockInfo();
            blockInfoTimer = 0;
        }
    }

    // 7. -------- クラウド（雲）の描画更新 --------
    updateCloudGrid(scene, camera.position);
    updateCloudOpacity(camera.position, SkySystem.getCloudColor());
    adjustCloudLayerDepth(null, camera);

    // 8. -------- チャンク単位 精密 AABB フラスタムカリング --------
    updateChunkFrustumCulling();

    // 9. -------- 最終処理 & レンダリング --------
    const isSpectatorMode = (PlayerData.data.gameMode === GAME_MODES.SPECTATOR);
    if (isSpectatorMode && selectionGroup.visible) {
        clearSelectionLines();
    }
    updateScreenOverlay();
    if (!isSpectatorMode) {
        FirstPersonHand.update({
            delta,
            playerX: _interpPlayerPos.x,
            playerZ: _interpPlayerPos.z,
            eyeX: camera.position.x,
            eyeY: camera.position.y,
            eyeZ: camera.position.z,
            onGround: viewBobbingEnabled && player.onGround,
            flightMode,
            wasUnderwater,
            isPaused,
            isOnFire: (PlayerData.data.gameMode === GAME_MODES.SURVIVAL && PlayerData.data.fireTicks > 0)
        });
    }
    renderer.render(scene, camera);
    if (!isSpectatorMode) {
        FirstPersonHand.render(renderer);
    }
}

/* ======================================================
   【UIイベント】タイトル画面・複数ワールド選択・名前変更・削除
   ====================================================== */
const ui = {
    menu: document.getElementById('main-menu'),
    config: document.getElementById('world-config'),
    worldSelect: document.getElementById('world-select'),
    worldList: document.getElementById('world-list'),
    loading: document.getElementById('loading-screen'),
    nameInput: document.getElementById('world-name'),
    seedInput: document.getElementById('world-seed'),
    btnConfigGameMode: document.getElementById('btn-config-gamemode'),
    btnPlaySelected: document.getElementById('btn-play-selected'),
    btnWorldCreateNew: document.getElementById('btn-world-create-new'),
    btnRenameWorld: document.getElementById('btn-rename-world'),
    btnDeleteWorld: document.getElementById('btn-delete-world'),
    btnWorldSelectBack: document.getElementById('btn-world-select-back'),
    renameModal: document.getElementById('world-rename-modal'),
    renameInput: document.getElementById('world-rename-input'),
    btnRenameConfirm: document.getElementById('btn-rename-confirm'),
    btnRenameCancel: document.getElementById('btn-rename-cancel')
};

let isLaunchingWorld = false;
let configSelectedGameMode = GAME_MODES.CREATIVE;
let configReturnTarget = "menu"; // "menu" | "world-select"
let cachedWorldList = [];
let selectedWorldUid = null;

function formatWorldTimestamp(ms) {
    if (!ms || !Number.isFinite(ms)) return "-";
    const d = new Date(ms);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${y}/${m}/${day} ${hh}:${mm}`;
}

function getGameModeLabelJa(mode) {
    if (mode === GAME_MODES.SURVIVAL) return "サバイバル";
    if (mode === GAME_MODES.SPECTATOR) return "スペクテイター";
    return "クリエイティブ";
}

function syncConfigGameModeButton() {
    if (ui.btnConfigGameMode) {
        ui.btnConfigGameMode.textContent = `ゲームモード: ${getGameModeLabelJa(configSelectedGameMode)}`;
    }
}

function openWorldConfigScreen(from = "menu") {
    configReturnTarget = from;
    configSelectedGameMode = GAME_MODES.CREATIVE;
    syncConfigGameModeButton();
    if (ui.nameInput) ui.nameInput.value = "";
    if (ui.seedInput) ui.seedInput.value = "";

    ui.menu.style.display = 'none';
    if (ui.worldSelect) ui.worldSelect.style.display = 'none';
    ui.config.style.display = 'flex';
}

function updateWorldSelectButtons() {
    const hasSelection = !!selectedWorldUid && cachedWorldList.some((w) => w.worldUid === selectedWorldUid);
    if (!hasSelection) selectedWorldUid = null;
    if (ui.btnPlaySelected) ui.btnPlaySelected.disabled = !hasSelection;
    if (ui.btnRenameWorld) ui.btnRenameWorld.disabled = !hasSelection;
    if (ui.btnDeleteWorld) ui.btnDeleteWorld.disabled = !hasSelection;
}

function renderWorldListUI() {
    if (!ui.worldList) return;
    ui.worldList.innerHTML = "";

    if (cachedWorldList.length === 0) {
        const emptyEl = document.createElement("div");
        emptyEl.className = "world-list-empty";
        emptyEl.textContent = "保存された世界はまだありません。「新しい世界を作成」から始められます。";
        ui.worldList.appendChild(emptyEl);
        updateWorldSelectButtons();
        return;
    }

    for (let i = 0; i < cachedWorldList.length; i++) {
        const w = cachedWorldList[i];
        const card = document.createElement("div");
        card.className = "world-card" + (w.worldUid === selectedWorldUid ? " selected" : "");
        card.dataset.uid = w.worldUid;

        const nameEl = document.createElement("div");
        nameEl.className = "world-card-name";
        nameEl.textContent = w.name;

        const metaEl = document.createElement("div");
        metaEl.className = "world-card-meta";
        metaEl.textContent =
            `${getGameModeLabelJa(w.gameMode)} | Seed: ${w.seed} | ` +
            `更新: ${formatWorldTimestamp(w.savedAt)} | 編集チャンク: ${w.chunkCount}`;

        card.appendChild(nameEl);
        card.appendChild(metaEl);

        card.onclick = () => {
            selectedWorldUid = w.worldUid;
            const cards = ui.worldList.querySelectorAll(".world-card");
            for (let c = 0; c < cards.length; c++) {
                cards[c].classList.toggle("selected", cards[c].dataset.uid === selectedWorldUid);
            }
            updateWorldSelectButtons();
        };

        card.ondblclick = () => {
            selectedWorldUid = w.worldUid;
            launchSelectedWorld();
        };

        ui.worldList.appendChild(card);
    }

    updateWorldSelectButtons();
}

async function refreshWorldList() {
    cachedWorldList = await listWorlds();
    if (selectedWorldUid && !cachedWorldList.some((w) => w.worldUid === selectedWorldUid)) {
        selectedWorldUid = null;
    }
    if (!selectedWorldUid && cachedWorldList.length > 0) {
        selectedWorldUid = cachedWorldList[0].worldUid;
    }
    renderWorldListUI();
}

async function openWorldSelectScreen() {
    ui.menu.style.display = 'none';
    ui.config.style.display = 'none';
    if (ui.worldSelect) ui.worldSelect.style.display = 'flex';
    if (ui.worldList) {
        ui.worldList.innerHTML = '<div class="world-list-empty">読み込み中...</div>';
    }
    try {
        await refreshWorldList();
    } catch (error) {
        console.error("ワールド一覧の読み込みに失敗しました:", error);
        if (ui.worldList) {
            ui.worldList.innerHTML = '<div class="world-list-empty">ワールド一覧の読み込みに失敗しました。</div>';
        }
    }
}

function closeRenameModal() {
    if (ui.renameModal) ui.renameModal.style.display = 'none';
}

function openRenameModal() {
    if (!selectedWorldUid || !ui.renameModal || !ui.renameInput) return;
    const target = cachedWorldList.find((w) => w.worldUid === selectedWorldUid);
    if (!target) return;

    ui.renameInput.value = target.name || "";
    ui.renameModal.style.display = 'flex';
    ui.renameInput.focus();
    ui.renameInput.select();
}

async function confirmRenameWorld() {
    if (!selectedWorldUid || !ui.renameInput) return;
    const nextName = ui.renameInput.value.trim();
    if (!nextName) {
        alert("ワールド名を入力してください。");
        ui.renameInput.focus();
        return;
    }

    try {
        await renameWorld(selectedWorldUid, nextName);
        closeRenameModal();
        await refreshWorldList();
    } catch (error) {
        console.error("ワールド名の変更に失敗しました:", error);
        alert("ワールド名の変更に失敗しました。");
    }
}

async function deleteSelectedWorld() {
    if (!selectedWorldUid) return;
    const target = cachedWorldList.find((w) => w.worldUid === selectedWorldUid);
    if (!target) return;

    const ok = confirm(`ワールド「${target.name}」を完全に削除しますか？\nこの操作は取り消せません。`);
    if (!ok) return;

    try {
        await deleteWorld(selectedWorldUid);
        selectedWorldUid = null;
        await refreshWorldList();
    } catch (error) {
        console.error("ワールドの削除に失敗しました:", error);
        alert("ワールドの削除に失敗しました。");
    }
}

// 1. 新しい世界へ
document.getElementById('btn-to-world-config').onclick = () => {
    openWorldConfigScreen("menu");
};

// 2. 新規作成画面のゲームモード切替
if (ui.btnConfigGameMode) {
    ui.btnConfigGameMode.onclick = () => {
        configSelectedGameMode = (configSelectedGameMode === GAME_MODES.CREATIVE)
            ? GAME_MODES.SURVIVAL
            : GAME_MODES.CREATIVE;
        syncConfigGameModeButton();
    };
}

// 3. 新規作成画面のキャンセル
document.getElementById('btn-back-to-menu').onclick = () => {
    ui.config.style.display = 'none';
    if (configReturnTarget === "world-select" && ui.worldSelect) {
        ui.worldSelect.style.display = 'flex';
    } else {
        ui.menu.style.display = 'flex';
    }
};

// 4. 世界選択画面の各種ボタン
if (ui.btnWorldCreateNew) {
    ui.btnWorldCreateNew.onclick = () => openWorldConfigScreen("world-select");
}
if (ui.btnWorldSelectBack) {
    ui.btnWorldSelectBack.onclick = () => {
        if (ui.worldSelect) ui.worldSelect.style.display = 'none';
        ui.menu.style.display = 'flex';
    };
}
if (ui.btnRenameWorld) {
    ui.btnRenameWorld.onclick = openRenameModal;
}
if (ui.btnDeleteWorld) {
    ui.btnDeleteWorld.onclick = deleteSelectedWorld;
}
if (ui.btnRenameConfirm) {
    ui.btnRenameConfirm.onclick = confirmRenameWorld;
}
if (ui.btnRenameCancel) {
    ui.btnRenameCancel.onclick = closeRenameModal;
}
if (ui.renameInput) {
    ui.renameInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
            e.preventDefault();
            confirmRenameWorld();
        } else if (e.key === "Escape") {
            e.preventDefault();
            closeRenameModal();
        }
    });
}

/**
 * 保存された座標・視点データを安全に検証・クランプする
 */
function sanitizeSavedPosition(rawPos) {
    if (!rawPos || typeof rawPos !== 'object') {
        return { x: 0, y: 40, z: 0, yaw: 0, pitch: 0 };
    }
    const x = Number.isFinite(rawPos.x) ? Math.max(-30000000, Math.min(30000000, rawPos.x)) : 0;
    const y = Number.isFinite(rawPos.y) ? Math.max(-10, Math.min(512, rawPos.y)) : 64;
    const z = Number.isFinite(rawPos.z) ? Math.max(-30000000, Math.min(30000000, rawPos.z)) : 0;
    const savedYaw = Number.isFinite(rawPos.yaw) ? rawPos.yaw : 0;
    const savedPitch = Number.isFinite(rawPos.pitch)
        ? Math.max(-Math.PI / 2, Math.min(Math.PI / 2, rawPos.pitch))
        : 0;
    return { x, y, z, yaw: savedYaw, pitch: savedPitch };
}

/**
 * 保存されたホットバー9スロット・選択スロット・飛行状態をUIとゲーム状態へ復元する
 */
async function restorePlayerSaveState(savedPlayerState) {
    await InventoryUI.restoreHotbarState(savedPlayerState);
    if (typeof savedPlayerState?.flightMode === "boolean") {
        flightMode = savedPlayerState.flightMode;
    }
}

/**
 * スポーン周囲チャンク（半径2チャンク）をローディング画面中に事前構築し、開始直後の空中浮遊・ポップインを防ぐ
 */
async function prewarmSpawnChunks(updateProgressFn, startPct, endPct) {
    const pCx = getChunkCoord(player.position.x);
    const pCz = getChunkCoord(player.position.z);
    const radius = Math.min(CHUNK_VISIBLE_DISTANCE, 2);

    const targets = [];
    for (let dx = -radius; dx <= radius; dx++) {
        for (let dz = -radius; dz <= radius; dz++) {
            const d2 = dx * dx + dz * dz;
            if (d2 <= (radius + 0.5) * (radius + 0.5)) {
                targets.push({ cx: pCx + dx, cz: pCz + dz, d2, key: encodeChunkKey(pCx + dx, pCz + dz) });
            }
        }
    }
    // プレイヤー至近（中央）から順に処理
    targets.sort((a, b) => a.d2 - b.d2);

    const total = targets.length || 1;
    const midPct = Math.round((startPct + endPct) * 0.5);

    // Pass 1: 全対象チャンクのベース地形・デコレーション・ライトマップを先行構築（境界データ欠損を完全防止）
    for (let i = 0; i < targets.length; i++) {
        const { cx, cz, key } = targets[i];
        let vData = ChunkSaveManager.modifiedChunks.get(key);
        if (!vData || !ChunkSaveManager.decoratedChunks.has(key)) {
            vData = ChunkSaveManager.captureBaseChunkData(cx, cz);
        }
        if (vData && !chunkLightCache.has(key)) {
            generateChunkLightMap(key, vData);
        }
        if ((i & 3) === 3 || i === targets.length - 1) {
            const pct = Math.round(startPct + ((i + 1) / total) * (midPct - startPct));
            await updateProgressFn(pct);
        }
    }

    // Pass 2: 隣接データ・ライトが全て揃った状態でメッシュを一括構築＋隣接通知
    for (let i = 0; i < targets.length; i++) {
        const { cx, cz, key } = targets[i];
        if (!loadedChunks.has(key)) {
            const mesh = generateChunkMeshMultiTexture(cx, cz, false, false);
            if (mesh) {
                syncSingleChunkSkyLight(mesh);
                mesh.userData.fadedIn = true;
                scene.add(mesh);
                loadedChunks.set(key, mesh);

                TickScheduler.onChunkLoaded(cx, cz);
                const prewarmedVoxels = ChunkSaveManager.modifiedChunks.get(key);
                if (prewarmedVoxels) FluidEngine.onChunkLoaded(cx, cz, prewarmedVoxels);

                checkNeighborUpdate(cx + 1, cz, NEIGHBOR_BIT_NX);
                checkNeighborUpdate(cx - 1, cz, NEIGHBOR_BIT_PX);
                checkNeighborUpdate(cx, cz + 1, NEIGHBOR_BIT_NZ);
                checkNeighborUpdate(cx, cz - 1, NEIGHBOR_BIT_PZ);
            }
        }
        if ((i & 1) === 1 || i === targets.length - 1) {
            const pct = Math.round(midPct + ((i + 1) / total) * (endPct - midPct));
            await updateProgressFn(pct);
        }
    }
    OcclusionCuller.invalidate();

    // 新規ワールド時（y === 40）は事前生成した中央チャンクの実ボクセルから正確な地表高度へ着地させる
    if (!player.spawnFixed) {
        const sx = Math.floor(player.position.x);
        const sz = Math.floor(player.position.z);
        let safeY = SEA_LEVEL + 2;
        for (let y = CHUNK_HEIGHT - 2; y >= 1; y--) {
            const bid = getVoxelAtWorld(sx, y, sz, false);
            if (bid === BLOCK_TYPES.SKY) continue;
            const cfg = _blockConfigFastArray[bid];
            if (cfg && (cfg.collision !== false || cfg.geometryType === "water")) {
                safeY = y + 1.05;
                break;
            }
        }
        player.position.y = safeY;
        player.prevPosition.copy(player.position);
        player.spawnFixed = true;
    }

    // 周囲チャンクのロード状態を同期して残りの外周チャンクキューを準備
    lastChunk.x = null;
    lastChunk.z = null;
    updateChunks();
}

// 5. 新規ワールド生成開始
document.getElementById('btn-start-game').onclick = async () => {
    if (isLaunchingWorld) return;
    isLaunchingWorld = true;

    try {
        ui.menu.style.display = 'none';
        ui.config.style.display = 'none';
        if (ui.worldSelect) ui.worldSelect.style.display = 'none';
        ui.loading.style.display = 'flex';

        const worldName = (ui.nameInput && ui.nameInput.value.trim())
            ? ui.nameInput.value.trim().slice(0, 40)
            : "新しい世界";
        const rawSeed = ui.seedInput ? ui.seedInput.value.trim() : "";
        const seedSource = rawSeed === ""
            ? undefined
            : (/^-?\d+$/.test(rawSeed) ? Number(rawSeed) : rawSeed);
        const seed = applySeed(seedSource);

        await startGame(seed, null, null, 0, null, null, null, null, {
            worldName,
            gameMode: configSelectedGameMode,
            dimension: "overworld"
        });
    } catch (error) {
        console.error("新規ワールド生成中にエラーが発生しました:", error);
        alert("ワールドの生成に失敗しました。ページを再読み込みしてください。");
        ui.loading.style.display = 'none';
        ui.menu.style.display = 'flex';
        isLaunchingWorld = false;
    }
};

// 6. タイトル画面の「世界を選択」ボタン
document.getElementById('btn-load-saved').onclick = () => {
    if (isLaunchingWorld) return;
    openWorldSelectScreen();
};

// 7. 選択したワールドを読み込んで起動
async function launchSelectedWorld() {
    if (isLaunchingWorld || !selectedWorldUid) return;
    isLaunchingWorld = true;

    try {
        ui.config.style.display = 'none';
        ui.menu.style.display = 'none';
        if (ui.worldSelect) ui.worldSelect.style.display = 'none';
        closeRenameModal();
        ui.loading.style.display = 'flex';

        const fill = document.getElementById('loading-fill');
        if (fill) fill.style.width = '5%';

        const targetMeta = cachedWorldList.find((w) => w.worldUid === selectedWorldUid);
        const targetDim = targetMeta?.dimension || "overworld";
        const saveData = await loadWorldData(selectedWorldUid, targetDim);

        if (saveData) {
            const restoredTime = (typeof saveData.gameTime === 'number' && Number.isFinite(saveData.gameTime))
                ? ((saveData.gameTime % TICKS_PER_DAY) + TICKS_PER_DAY) % TICKS_PER_DAY
                : 6000;

            const startPos = sanitizeSavedPosition(saveData.pos);

            console.log(
                `[Load] ロード成功: Name=${saveData.worldName}, Seed=${saveData.seed}, Time=${Math.floor(restoredTime)}, ` +
                `Chunks=${saveData.chunks?.size || 0}件, Hotbar=${saveData.playerState?.hotbarKeys?.filter(Boolean).length || 0}個`
            );

            await startGame(
                saveData.seed,
                startPos,
                saveData.chunks,
                restoredTime,
                saveData.worldUid || null,
                saveData.playerState || null,
                saveData.simulationState || null,
                saveData.worldEntitiesState || null,
                {
                    worldName: saveData.worldName || "新しい世界",
                    gameMode: Number.isInteger(saveData.gameMode) ? saveData.gameMode : GAME_MODES.CREATIVE,
                    dimension: saveData.dimension || "overworld"
                }
            );
        } else {
            ui.loading.style.display = 'none';
            if (ui.worldSelect) ui.worldSelect.style.display = 'flex';
            isLaunchingWorld = false;
            alert("選択したワールドのデータが見つかりませんでした。");
        }
    } catch (error) {
        console.error("ロード中にエラーが発生しました:", error);
        ui.loading.style.display = 'none';
        if (ui.worldSelect) ui.worldSelect.style.display = 'flex';
        isLaunchingWorld = false;
        alert("データの読み込みに失敗しました。IndexedDBの状態を確認してください。");
    }
}

if (ui.btnPlaySelected) {
    ui.btnPlaySelected.onclick = launchSelectedWorld;
}

// ワールド一意識別子・名前・ディメンション管理
let currentWorldUid = null;
let currentWorldName = "新しい世界";
let currentDimension = "overworld";
let isWorldSavedToDB = false;

async function startGame(
    seed,
    savedPos = null,
    savedChunks = null,
    savedTime = 0,
    savedWorldUid = null,
    savedPlayerState = null,
    savedSimulationState = null,
    savedWorldEntitiesState = null,
    worldOptions = null
) {
    const fill = document.getElementById('loading-fill');

    const updateProgress = async (percent) => {
        if (fill) fill.style.width = `${percent}%`;
        await new Promise(resolve => requestAnimationFrame(resolve));
    };

    // 10%：開始
    ui.loading.style.display = 'flex';
    await updateProgress(10);

    initCanvas();
    SkySystem.init();

    // Java Edition 準拠の JSON モデル＆BlockState アセットを並列ロードし高速テーブルを再同期
    const jsonUpdatedBlocks = await loadBlockAssets();
    if (jsonUpdatedBlocks.length > 0) {
        ChunkMesher.clearTemplateCache();
        for (let i = 0; i < jsonUpdatedBlocks.length; i++) {
            const uCfg = jsonUpdatedBlocks[i];
            _syncBlockFastEntry(uCfg.id, uCfg);
        }
    }
    TextureAnimator.bindAllFromConfig(BLOCK_CONFIG, getBlockMaterials);

    gameTime = Number.isFinite(savedTime) ? savedTime : 0;

    // 25%：基本システム初期化完了
    await updateProgress(25);

    // --- 1. シード値とキャッシュ・ワールド所有権・データの適用 ---
    applySeed(seed);
    TerrainWorkerPool.reset(currentSeed);
    LightWorkerPool.reset();
    MeshWorkerPool.reset();
    OcclusionCuller.reset();
    chunkLightCache.clear();
    chunkBiomeColorCache.clear();
    chunkEditVersions.clear();
    _decoTouchedNeighbors.clear();
    chunkReadOnlyCache.clear();
    pendingChunkUpdates.clear();
    chunkUpdateQueue.length = 0;
    chunkUpdateIdx = 0;
    chunkUpdateLookup.clear();
    chunkUpdateMasks.clear();
    chunkQueue.length = 0;
    priorityBuildQueue.length = 0;
    chunkQueueSet.clear();
    chunkUnloadQueue.length = 0;
    chunkUnloadLookup.clear();
    _vC0_key = null; _vC0_data = null;
    _vC1_key = null; _vC1_data = null;

    const hasSavedChunks = (savedChunks instanceof Map && savedChunks.size > 0);
    const isLoadedWorld = (savedPos !== null) || (savedWorldUid !== null) || hasSavedChunks;
    currentWorldUid = isLoadedWorld ? (savedWorldUid || `legacy_${seed}`) : generateWorldUid();
    currentWorldName = (worldOptions && typeof worldOptions.worldName === "string" && worldOptions.worldName.trim())
        ? worldOptions.worldName.trim().slice(0, 40)
        : "新しい世界";
    currentDimension = (worldOptions && worldOptions.dimension) ? worldOptions.dimension : "overworld";
    isWorldSavedToDB = isLoadedWorld;

    ChunkSaveManager.playerModifiedKeys.clear();
    ChunkSaveManager.dirtySaveKeys.clear();
    ChunkSaveManager.decoratedChunks.clear();

    if (isLoadedWorld && hasSavedChunks) {
        ChunkSaveManager.modifiedChunks = savedChunks;
        for (const savedKey of savedChunks.keys()) {
            ChunkSaveManager.playerModifiedKeys.add(savedKey);
            ChunkSaveManager.decoratedChunks.add(savedKey);
        }
    } else {
        ChunkSaveManager.modifiedChunks = new Map();
    }

    // 40%：チャンクデータ復元完了
    await updateProgress(40);

    // --- 2. プレイヤー位置・視点・Tick状態の初期化 ---
    TickScheduler.clear();
    RedstoneEngine.clearAllBurnouts();
    FluidEngine.resetActivatedChunks();
    FlameEngine.reset();
    envHurtInvulnTicks = 0;
    isEyeInWater = false;
    BlockEntityManager.clear();
    PistonEngine.clear();
    PistonAnimator.clear();
    ChestAnimator.clear();
    EntityManager.clear();
    FallingBlockManager.clear();
    ItemEntityManager.clear();
    FirstPersonHand.reset();
    resetMiningState();
    cancelBowCharge();
    cancelEatState();
    cancelSleepState();
    isMiningHeld = false;
    miningCooldown = 0;
    PlayerData.reset();
    resetPlayerHungerState();
    PhysicsEngine.reset();
    wasUnderwater = false;
    wasInLava = false;

    const initialGameMode = (worldOptions && Number.isInteger(worldOptions.gameMode))
        ? worldOptions.gameMode
        : GAME_MODES.CREATIVE;
    PlayerData.setGameMode(initialGameMode);
    if (initialGameMode === GAME_MODES.SURVIVAL) {
        flightMode = false;
    }

    worldTickCount = 0;
    worldTickAccumulator = 0;
    physicsAccumulator = 0;
    physicsStepCounter = 0;
    ticksInSecond = 0;
    chunkUpdatesInSecond = 0;
    measuredChunkUpdates = 0;
    clock.getDelta();

    const startPos = savedPos ? sanitizeSavedPosition(savedPos) : { x: 0, y: 40, z: 0, yaw: 0, pitch: 0 };
    player.position.set(startPos.x, startPos.y, startPos.z);
    player.prevPosition.copy(player.position);
    player.velocity.set(0, 0, 0);
    player.spawnFixed = (savedPos !== null);
    yaw = startPos.yaw;
    pitch = startPos.pitch;

    // 50%：座標・視点確定
    await updateProgress(50);

    // --- 3. アイテムプレビュー生成＆ホットバー・プレイヤー状態復元 ---
    await InventoryUI.init();
    await restorePlayerSaveState(savedPlayerState);

    // 70%：UI・ホットバー復元完了
    await updateProgress(70);

    // --- 4. 保存されていた予約Tick（クロック・リピーター・流体）＆焼き切れ・ピストン状態を先に復元 ---
    if (savedSimulationState) {
        if (savedSimulationState.redstoneBurnouts) {
            RedstoneEngine.importBurnoutState(savedSimulationState.redstoneBurnouts);
        }
        if (savedSimulationState.pistonState) {
            PistonEngine.importState(savedSimulationState.pistonState, worldTickCount);
        }
        if (Array.isArray(savedSimulationState.scheduledTicks)) {
            TickScheduler.importState(savedSimulationState.scheduledTicks);
        }
    }

    if (savedWorldEntitiesState) {
        if (savedWorldEntitiesState.playerData) {
            PlayerData.importNBT(savedWorldEntitiesState.playerData);
        }
        if (Array.isArray(savedWorldEntitiesState.blockEntities)) {
            BlockEntityManager.importState(savedWorldEntitiesState.blockEntities);
        }
        if (Array.isArray(savedWorldEntitiesState.entities)) {
            EntityManager.importState(savedWorldEntitiesState.entities);
        }
        if (Array.isArray(savedWorldEntitiesState.items)) {
            ItemEntityManager.importState(savedWorldEntitiesState.items);
        }
    }

    if (!PlayerData.data.abilities.mayfly) {
        flightMode = false;
    }
    if (PlayerData.data.gameMode === GAME_MODES.SPECTATOR) {
        flightMode = true;
    }
    InventoryUI.syncFromPlayerData();
    ContainerUI.updateSurvivalHUD(PlayerData.data);
    await RecipeEngine.loadExternalRecipes();

    // --- 4.5. スポーン周囲チャンク事前生成（開始直後の空中浮遊・地面ポップイン防止） ---
    await prewarmSpawnChunks(updateProgress, 70, 95);

    // --- 5. 天体・カメラ初期同期 ---
    SkySystem.update(gameTime);
    smoothEyeHeight = getCurrentPlayerHeight() - (flightMode ? 0.15 : 0);
    camera.position.set(
        player.position.x,
        player.position.y + smoothEyeHeight,
        player.position.z
    );
    camera.rotation.set(pitch, yaw, 0);

    // 100%：すべてのロードが完了
    await updateProgress(100);

    setTimeout(() => {
        ui.config.style.display = 'none';
        ui.menu.style.display = 'none';
        if (ui.worldSelect) ui.worldSelect.style.display = 'none';
        closeRenameModal();
        ui.loading.style.display = 'none';
        addChatMessage(
            isLoadedWorld ? `「${currentWorldName}」をロードしました` : `「${currentWorldName}」を生成しました`,
            "#ffff00"
        );
        animate();
    }, 100);
}


/* ======================================================
   【中断・ポーズシステム】（./core/input_controller.js へ分離済）
   ====================================================== */
let isPaused = false;

function releaseAllActiveInputs() {
    InputController.releaseAllActiveInputs();
}

function stopInteraction(key = "default") {
    InputController.stopInteraction(key);
}

/* ======================================================
   保存してタイトルへ戻る
   ====================================================== */
let isSavingWorld = false;

/**
 * ホットバー構成（文字列ブロックキー配列）・選択スロット・飛行状態を収集
 */
function collectPlayerSaveState() {
    const hotbarState = InventoryUI.exportHotbarState();
    return {
        hotbarKeys: hotbarState.hotbarKeys,
        selectedHotbarIndex: hotbarState.selectedHotbarIndex,
        flightMode: !!flightMode
    };
}

/**
 * 現在のワールドを安全に保存する（手動セーブ・終了時セーブ・将来のオートセーブ共通入口）
 */
async function saveCurrentWorld() {
    if (isSavingWorld) return false;
    isSavingWorld = true;

    try {
        const s = (typeof currentSeed !== 'undefined') ? currentSeed : 0;
        const pPos = (typeof player !== 'undefined' && player.position)
            ? { x: player.position.x, y: player.position.y, z: player.position.z, yaw: yaw, pitch: pitch }
            : { x: 0, y: 64, z: 0, yaw: 0, pitch: 0 };

        const playerState = collectPlayerSaveState();
        PlayerData.syncFromRuntime({
            position: player.position,
            velocity: player.velocity,
            yaw,
            pitch,
            onGround: player.onGround,
            flightMode,
            selectedHotbarIndex,
            hotbarKeys: playerState.hotbarKeys
        });
        const simulationState = {
            scheduledTicks: TickScheduler.exportState(),
            redstoneBurnouts: RedstoneEngine.exportBurnoutState(),
            pistonState: PistonEngine.exportState(worldTickCount)
        };
        const worldEntitiesState = {
            playerData: PlayerData.exportNBT(),
            blockEntities: BlockEntityManager.exportState(),
            entities: EntityManager.exportState(),
            items: ItemEntityManager.exportState()
        };
        const result = await saveWorldData({
            seed: s,
            worldName: currentWorldName,
            gameMode: PlayerData.data.gameMode,
            dimension: currentDimension,
            playerPos: pPos,
            chunkManager: ChunkSaveManager,
            gameTime,
            worldUid: currentWorldUid,
            isAlreadySaved: isWorldSavedToDB,
            playerState,
            simulationState,
            worldEntitiesState
        });

        currentWorldUid = result.worldUid;
        currentWorldName = result.worldName;
        isWorldSavedToDB = true;

        console.log(
            `[Save] 完了 (${result.mode}): ${result.savedChunks} チャンク / ` +
            `${(result.totalBytes / 1024).toFixed(1)} KB (${result.elapsedMs.toFixed(1)} ms)`
        );
        return true;
    } finally {
        isSavingWorld = false;
    }
}

const btnSaveAndQuit = document.getElementById("btn-save-quit");

if (btnSaveAndQuit) {
    btnSaveAndQuit.onclick = async () => {
        if (isSavingWorld) return;

        const originalText = btnSaveAndQuit.textContent;
        btnSaveAndQuit.disabled = true;
        btnSaveAndQuit.textContent = "保存中...";

        try {
            const ok = await saveCurrentWorld();
            if (ok) {
                window.location.reload();
                return;
            }
        } catch (error) {
            console.error("保存失敗:", error);
            alert(
                "ワールドの保存に失敗しました（ブラウザのストレージ容量不足またはIndexedDBエラー）。\n" +
                "現在のデータは失われていません。空き容量を確認してから再度お試しください。"
            );
        }

        // 保存失敗時はリロードせず操作へ復帰し、建築データを保護する
        btnSaveAndQuit.disabled = false;
        btnSaveAndQuit.textContent = originalText;
    };
}
/* ======================================================
   保存せずにタイトルへ戻る
   ====================================================== */
const btn_noSaveAndQuit = document.getElementById("btn-nosave-quit");

if (btn_noSaveAndQuit) {
    btn_noSaveAndQuit.onclick = () => {
        window.location.reload();
    };
}

addChatMessage("Minecraft test 0.0.1", "#ffff55");

let isInventoryOpen = false;

function applyRenderDistance(val) {
    if (isNaN(val) || val < 0 || val > 32) return;
    CHUNK_VISIBLE_DISTANCE = val | 0;

    const debugEl = document.getElementById("chunkDistance");
    if (debugEl) debugEl.value = CHUNK_VISIBLE_DISTANCE;

    offsets = null;
    chunkQueue.length = 0;
    priorityBuildQueue.length = 0;
    chunkQueueSet.clear();
    lastChunk.x = null;
    lastChunk.z = null;

    // Java Edition FogRenderer#setupFog 準拠の線形フォグ距離（RD=32でも遠景がクリアに見える）
    if (typeof scene !== "undefined" && scene.fog) {
        const fogFar = Math.max(32, CHUNK_VISIBLE_DISTANCE * 16);
        if (scene.fog.isFogExp2) {
            scene.fog.density = 0.8 / fogFar;
        } else {
            const margin = Math.max(16, Math.min(64, fogFar * 0.25));
            scene.fog.near = Math.max(0, fogFar - margin);
            scene.fog.far = fogFar;
        }
    }

    if (typeof updateChunks === "function") updateChunks();
}

function applySimulationDistance(val) {
    simulationDistance = Math.max(2, Math.min(12, val | 0));
}

function applyFovSetting(val) {
    baseCameraFov = Math.max(30, Math.min(110, Number.isFinite(val) ? val : 70));
    currentRenderFov = baseCameraFov;
    camera.fov = baseCameraFov;
    camera.updateProjectionMatrix();
}

function applyBrightnessSetting(val) {
    const clamped = Math.max(0, Math.min(100, Number.isFinite(val) ? val : 50));
    const gamma = clamped / 100.0;
    SHARED_GAMMA_UNIFORM.value = gamma;
    // 手持ち2Dアイテム・素手用の後方互換係数（0%で潰れず100%で白飛びしない穏やかな範囲）
    globalBrightnessMultiplier = 0.85 + gamma * 0.25;
    SHARED_BRIGHTNESS_UNIFORM.value = globalBrightnessMultiplier;
}

function applyMouseSensitivitySetting(val) {
    const clamped = Math.max(20, Math.min(200, Number.isFinite(val) ? val : 100));
    lookSensitivityScale = clamped / 100.0;
}

function applyHighDpiSetting(enabled) {
    highDpiEnabled = !!enabled;
    if (renderer) {
        renderer.setPixelRatio(getTargetPixelRatio());
    }
}

const SettingsManager = createSettingsManager({
    onRenderDistance: applyRenderDistance,
    onSimulationDistance: applySimulationDistance,
    onFov: applyFovSetting,
    onBrightness: applyBrightnessSetting,
    onMouseSensitivity: applyMouseSensitivitySetting,
    onViewBobbing: (v) => { viewBobbingEnabled = !!v; },
    onCloudsEnabled: (v) => setCloudsEnabled(v),
    onFovEffects: (v) => { fovEffectsEnabled = !!v; },
    onHighDpi: applyHighDpiSetting
});
SettingsManager.bindUI();
SettingsManager.applyAll();

window.updateGlobalBrightnessFromUI = function () {
    const slider = document.getElementById("brightnessSlider");
    if (!slider) return;
    SettingsManager.set("brightness", parseInt(slider.value, 10));
    applyBrightnessSetting(SettingsManager.values.brightness);
};

const InputController = createInputController({
    keys,
    getRenderer: () => renderer,
    getInventoryUI: () => InventoryUI,
    getContainerUI: () => ContainerUI,
    getIsPaused: () => isPaused,
    setIsPaused: (v) => { isPaused = v; },
    getIsInventoryOpen: () => isInventoryOpen,
    getIsContainerOpen: () => isContainerOpen,
    getCanFly: () => PlayerData.data.abilities.mayfly,
    getFlightMode: () => flightMode,
    setFlightMode: (v) => { flightMode = v; },
    setDashActive: (v) => { dashActive = v; },
    setSneakActive: (v) => { sneakActive = v; },
    setJumpRequest: (v) => { jumpRequest = v; },
    addLookDelta: (dyaw, dpitch) => {
        yaw += dyaw;
        pitch = Math.min(Math.max(pitch + dpitch, -Math.PI / 2), Math.PI / 2);
    },
    onInteractBlock: (action) => interactWithBlock(action),
    onPlaceRelease: () => { lastPlacedKey = null; },
    onTapAttackEntity: () => {
        if (PlayerData.data.gameMode === GAME_MODES.SPECTATOR) return false;
        const heldCfg = _blockConfigFastArray[activeBlockType];
        // ハサミ・染料を持っているときは羊への毛刈り/染色を優先
        if (heldCfg && (heldCfg.isShears === true || heldCfg.isDye === true)) {
            camera.getWorldDirection(_workVec3_CamDir);
            const blockHit = raycastVoxel(camera.position, _workVec3_CamDir, ENTITY_ATTACK_RANGE, false);
            const maxDist = blockHit ? blockHit.distance : ENTITY_ATTACK_RANGE;
            const res = EntityManager.interactWithEntity(camera.position, _workVec3_CamDir, maxDist, heldCfg);
            if (res && res.handled) {
                FirstPersonHand.triggerSwing();
                if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
                    if (res.toolWear > 0) {
                        const wearRes = InventoryUI.damageSelectedTool(res.toolWear);
                        if (wearRes && wearRes.broken) addChatMessage(`${heldCfg.name} が壊れました`, "#ffaa55");
                    }
                    if (res.consumeItem) InventoryUI.consumeSelectedSlot(1);
                }
                return true;
            }
        }
        return tryAttackEntity();
    },
    isRightHoldUseMode: canStartRightHoldUse,
    onRightHoldStateChange: setRightHoldUse,
    isHoldMiningMode: () => PlayerData.data.gameMode === GAME_MODES.SURVIVAL,
    onMiningStateChange: (active) => {
        if (active && tryAttackEntity()) {
            isMiningHeld = false;
            resetMiningState();
            return;
        }
        isMiningHeld = !!active;
        if (!isMiningHeld) {
            resetMiningState();
        }
    },
    onDropHeldItem: (dropAll) => {
        if (PlayerData.data.gameMode === GAME_MODES.SPECTATOR) return;
        const dropped = InventoryUI.dropFromSelectedSlot(dropAll);
        if (!dropped) return;
        camera.getWorldDirection(_workVec3_CamDir);
        ItemEntityManager.spawnPlayerThrow(
            dropped.blockId,
            camera.position.x,
            camera.position.y,
            camera.position.z,
            _workVec3_CamDir.x,
            _workVec3_CamDir.y,
            _workVec3_CamDir.z,
            dropped.count
        );
        FirstPersonHand.triggerSwing();
    },
    onResumeClock: () => { clock.getDelta(); },
    onResetAccumulators: () => {
        physicsAccumulator = 0;
        worldTickAccumulator = 0;
    },
    onToggleChunkBorders: () => {
        showChunkBorders = !showChunkBorders;
        if (chunkBorderMesh) chunkBorderMesh.visible = showChunkBorders;
        addChatMessage(
            showChunkBorders ? "チャンク境界を表示しました" : "チャンク境界を非表示にしました",
            "#55ff55"
        );
    },
    onSpawnDebugMob: () => {
        const hit = getTargetBlockByDDA(12);
        const sx = hit ? (hit.x + hit.normal.x + 0.5) : (player.position.x + 2);
        const sy = hit ? (hit.y + hit.normal.y) : (player.position.y + 0.5);
        const sz = hit ? (hit.z + hit.normal.z + 0.5) : (player.position.z + 2);
        const types = [
            MOB_TYPES.PIG,
            MOB_TYPES.SHEEP,
            MOB_TYPES.COW,
            MOB_TYPES.CHICKEN,
            MOB_TYPES.ZOMBIE,
            MOB_TYPES.CREEPER,
            MOB_TYPES.SKELETON,
            MOB_TYPES.SPIDER
        ];
        const chosen = types[(Math.random() * types.length) | 0];
        const ent = EntityManager.spawn(chosen, sx, sy, sz);
        if (ent) addChatMessage(`モブを召喚しました: ${ent.def.name} (計 ${EntityManager.count} 体)`, "#55ffff");
    },
    onClearMobs: () => {
        EntityManager.clear();
        addChatMessage("全モブを削除しました", "#ff8888");
    },
    onToggleGameMode: () => {
        const cur = PlayerData.data.gameMode;
        const nextMode = (cur === GAME_MODES.CREATIVE)
            ? GAME_MODES.SURVIVAL
            : (cur === GAME_MODES.SURVIVAL ? GAME_MODES.SPECTATOR : GAME_MODES.CREATIVE);
        PlayerData.setGameMode(nextMode);
        resetMiningState();
        cancelBowCharge();
        cancelEatState();
        isMiningHeld = false;
        if (nextMode === GAME_MODES.SURVIVAL) {
            flightMode = false;
            PlayerData.data.fallDistance = 0;
        } else if (nextMode === GAME_MODES.SPECTATOR) {
            flightMode = true;
            PlayerData.data.fallDistance = 0;
        }
        InventoryUI.setGameMode();
        ContainerUI.updateSurvivalHUD(PlayerData.data);
        const label = nextMode === GAME_MODES.SURVIVAL
            ? "サバイバル"
            : (nextMode === GAME_MODES.SPECTATOR ? "スペクテイター" : "クリエイティブ");
        addChatMessage(`ゲームモードを ${label} に変更しました`, "#55ff55");
    },
    getLookSensitivity: () => lookSensitivityScale
});

/* ======================================================
   【外部プラグイン・デバッグ診断用 統一ファサード】
   ====================================================== */
window.MinecraftEngine = Object.freeze({
    BLOCK_CONFIG,
    BLOCK_TYPES,
    STATE_SCHEMAS,
    registerStateSchema,
    getBlockStateProp,
    getBlockStateRawProp,
    setBlockStateProp,
    cycleBlockStateProp,
    hasBlockStateProp,
    packBlockState,
    unpackBlockState,
    formatBlockStateString,
    getRawBlockId,
    getRawLocalState,
    packRawBlock,
    getGlobalStatePaletteStats,
    registerCustomBlock,
    registerGeometryBuilder,
    registerPlacementRule,
    registerSupportRule,
    registerRandomTickHandler,
    TickScheduler,
    RedstoneEngine,
    FluidEngine,
    FlameEngine,
    TextureAnimator,
    ChunkSaveManager,
    setWorldBlock,
    notifyNeighborsNC,
    notifyNeighborsPP,
    PlayerData,
    EntityManager,
    BlockEntityManager,
    ContainerUI,
    MOB_TYPES,
    GAME_MODES,
    spawnMob: (typeId = MOB_TYPES.PIG, x = player.position.x + 2, y = player.position.y, z = player.position.z + 2) =>
        EntityManager.spawn(typeId, x, y, z),
    saveCurrentWorld,
    getStats: () => ({
        seed: currentSeed,
        ticks: worldTickCount,
        gameTime: Math.floor(gameTime),
        loadedChunks: loadedChunks.size,
        editedChunks: ChunkSaveManager.playerModifiedKeys.size,
        unsavedChunks: ChunkSaveManager.dirtySaveKeys.size,
        pendingTicks: TickScheduler.pendingCount,
        drawCalls: renderer ? renderer.info.render.calls : 0,
        triangles: renderer ? renderer.info.render.triangles : 0
    })
});