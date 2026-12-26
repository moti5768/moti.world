"use strict";
import * as THREE from './build/three.module.js';
import {
    STATE_SCHEMAS,
    registerStateSchema, getBlockStateProp, getBlockStateRawProp, setBlockStateProp,
    cycleBlockStateProp, hasBlockStateProp, packBlockState, unpackBlockState,
    formatBlockStateString, getTransformMeta,
    getRawBlockId, getRawLocalState, packRawBlock, getGlobalStatePaletteStats
} from './blockstate.js';
import {
    BLOCK_CONFIG, BLOCK_TYPES, SHARED_SKY_UNIFORM, SHARED_BRIGHTNESS_UNIFORM,
    onBlockRegistered, registerCustomBlock, registerGeometryBuilder, registerPlacementRule, registerSupportRule,
    getBlockMaterials, getBlockMaterialsForState, getBlockConfiguration, getBlockGeometry,
    getCollisionBoxesReadOnly,
    canPlaceBlockAt, isSupportDependentBlock,
    getLogRotationMatrixReadOnly, getCustomGeometryMatrix,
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
import { createXpOrbManager } from './entities/xp_orb_manager.js';
import { createMinecartManager } from './entities/minecart_manager.js';
import { createBoatManager } from './entities/boat_manager.js';
import { createFishingManager } from './entities/fishing_manager.js';
import { MOB_TYPES } from './entities/mob_registry.js';
import { createPlayerAvatar } from './entities/player_avatar.js';

import { createBlockEntityManager } from './blocks/block_entity.js';
import { createPistonAnimator } from './blocks/piston_animator.js';
import { createChestAnimator } from './blocks/chest_animator.js';
import { createEnchantingBookRenderer } from './blocks/enchanting_book_renderer.js';
import { createMiningOverlay } from './blocks/mining_overlay.js';
import { updateEnchantGlintTime } from './blocks/enchant_glint.js';
import {
    getArmorProtectionMitigationFactor,
    getEnchantmentLevel,
    hasEnchantments,
    formatEnchantmentsTooltip
} from './world/enchantment_engine.js';
import { PistonEngine, registerPistonAnimator, createPistonEntityPusher } from './blocks/definitions/pistons.js';
import {
    clearPoweredNormalRails,
    registerRailRedstoneRoles,
    registerDispenserRedstoneRoles,
    registerNoteBlockSoundHandler
} from './blocks/definitions/redstone_mechanisms.js';
import { createLootTableEngine } from './world/loot_table_engine.js';
import { createRecipeEngine } from './world/recipe_engine.js';

import { createContainerUI } from './ui/container_ui.js';
import { createInventoryUI } from './ui/inventory_ui.js';
import { createFirstPersonHand } from './ui/first_person_hand.js';
import { createDebugHud } from './ui/debug_hud.js';
import { createWorldOverlays } from './ui/world_overlays.js';

import {
    createMinecraftBreakParticles,
    spawnBlockSprintParticle,
    spawnEffectParticle,
    updateBlockParticles
} from './particles.js';
import { setMinecraftSky, loadCloudTexture, updateCloudGrid, updateCloudTiles, updateCloudOpacity, adjustCloudLayerDepth, setCloudMode } from './cloudsky.js';

import {
    BIOME_CONFIG,
    getBiomeTemperatureAt,
    isSnowyAt,
    getPrecipitationAt
} from './biomes/biomes.js';
import { createBiomeColorCache } from './biomes/biome_color_cache.js';
import { createBeta18TerrainEngine } from './world/beta18_terrain.js';

import { Features, createJavaChunkRandom, pickJavaFlower, sampleJavaPlantNoise } from './features.js';
import { FeatureRules } from './feature_rules.js';

import {
    generateWorldUid,
    saveWorldData,
    loadDimensionChunks
} from './world/save_manager.js';
import {
    DIMENSION_IDS,
    WORLD_TYPE_IDS,
    normalizeDimension,
    getDimensionConfig,
    normalizeWorldType,
    getWorldTypeConfig,
    listWorldTypes
} from './world/dimensions.js';
import {
    generateSpecialChunkBaseTerrain,
    applyNetherChunkDecorations
} from './world/dimension_terrain.js';
import {
    tryLightNetherPortal,
    clearConnectedNetherPortal,
    breakInvalidAdjacentNetherPortals,
    findExistingNetherPortal,
    buildNetherReturnPortal
} from './world/portal_system.js';

import { TICKS_PER_DAY, createSkySystem } from './world/sky_system.js';
import { createWeatherSystem } from './world/weather_system.js';
import {
    createLightingEngine,
    LIGHT_LEVEL_FACTORS,
    setDimensionAmbientLight,
    applyJavaGamma
} from './world/lighting_engine.js';
import { SHARED_GAMMA_UNIFORM } from './blocks/materials.js';
import {
    createChunkMesher,
    NEIGHBOR_BIT_PX, NEIGHBOR_BIT_NX, NEIGHBOR_BIT_PZ, NEIGHBOR_BIT_NZ
} from './world/chunk_mesher.js';
import { createOcclusionCuller } from './world/occlusion_culler.js';
import { createFarRegionBatcher } from './world/far_region_batcher.js';
import { createChunkWorkerPools } from './world/chunk_worker_pools.js';
import {
    packSparseVoxels,
    unpackSparseVoxels,
    isSparseVoxelArray
} from './world/sparse_chunk.js';
import { encodeWorldBlockKey, createTickScheduler } from './world/tick_scheduler.js';
import { createWorldMenuUI, sanitizeSavedPosition } from './ui/world_menu_ui.js';
import { createInputController, addChatMessage } from './core/input_controller.js';
import { createSettingsManager } from './core/settings_manager.js';
import { createPlayerSurvivalSystem } from './core/player_survival_system.js';
import { createBlockInteraction } from './core/block_interaction.js';
import { createExplosionEngine } from './world/explosion_engine.js';
import { createPhysicsEngine } from './core/physics_engine.js';
import { createSoundEngine } from './core/sound_engine.js';

// ======================================================
// 【ブロック属性 高速ルックアップテーブル一元管理】(MAX_BLOCK_IDS = 1024)
// ======================================================
const MAX_BLOCK_IDS = 1024;
const _isOpaqueBlock = new Uint8Array(MAX_BLOCK_IDS);
const _isRedstoneConductive = new Uint8Array(MAX_BLOCK_IDS);
const _blockConfigFastArray = new Array(MAX_BLOCK_IDS).fill(null);
const _blockMaterialsFastArray = new Array(MAX_BLOCK_IDS).fill(null);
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
   【シード管理・グローバル定数】
   ====================================================== */
let currentSeed = 0;
let globalBrightnessMultiplier = 1.0;
let gameTime = 0;
const TIME_SPEED = 1.0;

// 疎結合な機能拡張用イベントバス（サウンドエンジン・実績・防具・プラグイン用）
const EngineEvents = (() => {
    const listeners = new Map();
    return {
        on(eventName, fn) {
            if (!eventName || typeof fn !== "function") return () => { };
            let set = listeners.get(eventName);
            if (!set) {
                set = new Set();
                listeners.set(eventName, set);
            }
            set.add(fn);
            return () => set.delete(fn);
        },
        off(eventName, fn) {
            const set = listeners.get(eventName);
            if (set) set.delete(fn);
        },
        emit(eventName, payload = null) {
            const set = listeners.get(eventName);
            if (!set || set.size === 0) return;
            for (const fn of set) {
                try {
                    fn(payload);
                } catch (err) {
                    console.warn(`[EngineEvents] "${eventName}" handler error:`, err);
                }
            }
        }
    };
})();

function applySeed(seedInput) {
    if (typeof seedInput === 'number') {
        currentSeed = seedInput >>> 0;
    } else {
        let h = 2166136261 >>> 0;
        const str = (seedInput ?? Math.random()).toString();
        const len = str.length;
        for (let i = 0; i < len; i++) {
            h = Math.imul(h ^ str.charCodeAt(i), 16777619);
        }
        currentSeed = h >>> 0;
    }

    Beta18Terrain.setSeed(currentSeed);
    terrainHeightCache.clear();
    return currentSeed;
}

/* ======================================================
   【新・チャンク保存管理システム (クラスなし版) - 極限最適化版】
   ====================================================== */

/**
 * Minecraft Beta 1.8 準拠 GenLayer バイオーム＆高度算出
 */
const Beta18Terrain = createBeta18TerrainEngine();

const _getBiomeAt = (wx, wz) => BiomeColorCache.getBiomeAt(wx, wz);

export function getBiomeTintColorAt(wx, wz, tintType = "grass") {
    return BiomeColorCache.getBiomeTintColorAt(wx, wz, tintType);
}

const _getRawHeightAt = (wx, wz) => {
    return Beta18Terrain.getApproxHeightAt(wx, wz, BIOME_CONFIG);
};

const chunkEditVersions = new Map();     // プレイヤー編集・Tick更新ごとのバージョン（Worker再構築の巻き戻り防止）
const _chunkVisDirtyMasks = new Map();   // 不透明ブロック変化があったセクションの 16bit VisGraph 再計算マスク
const _decoTouchedNeighbors = new Set(); // applyDecorations 中に越境書き込みされた隣接チャンクの一括集約用

function markChunkSectionVisDirty(chunkKey, sy) {
    if (sy < 0 || sy >= 16) return;
    _chunkVisDirtyMasks.set(chunkKey, (_chunkVisDirtyMasks.get(chunkKey) || 0) | (1 << sy));
}

let invalidateSparseRelay = null;

function bumpChunkEditVersion(key) {
    chunkEditVersions.set(key, ((chunkEditVersions.get(key) || 0) + 1) | 0);
    if (invalidateSparseRelay) invalidateSparseRelay(key);
}

export const ChunkSaveManager = {
    modifiedChunks: new Map(),
    sparseVoxelArchive: new Map(),   // アンロード済み保持範囲の未編集チャンクを疎セクション圧縮(約40KB)で退避するアーカイブ
    workerBaseCache: new Map(),      // Web Worker で事前生成した未装飾ベース地形の一時待機キャッシュ（回路・保存対象から完全隔離）
    workerBiomeAreaCache: new Map(), // Web Worker / 同期生成で算出済みの 24x24 バイオーム配列キャッシュ
    playerModifiedKeys: new Set(),   // プレイヤー編集済み・セーブ読込済みチャンク（自動回収から保護・永続保存対象）
    dirtySaveKeys: new Set(),        // 前回セーブ以降に新たに編集されたチャンク（高速差分セーブ対象）
    featuresAppliedChunks: new Set(),// Phase 1: 木・草花・構造物配置済みチャンク
    decoratedChunks: new Set(),      // Phase 2: 3x3 Features 完了＋積雪パス確定済みチャンク
    receivedFeaturesMasks: new Map(),// 隣接3x3からの装飾受信済みビットマスク(9bit)
    overhangMasks: new Map(),        // 隣接3x3への実績はみ出しビットマスク(9bit)
    chunkUpdateInfo: new Map(),

    // 共有バッファ (メモリ再確保を防止)
    _sharedDataBuffer: new Uint16Array(65536),
    _replayBaseScratch: new Uint16Array(65536),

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
        const bIdx = this.getBlockIndex(lxInt, yInt, lzInt);
        const prevRaw = dataArray[bIdx];
        const nextRaw = blockType & 0xFFFF;
        dataArray[bIdx] = nextRaw;
        if (_isOpaqueBlock[getRawBlockId(prevRaw)] !== _isOpaqueBlock[getRawBlockId(nextRaw)]) {
            markChunkSectionVisDirty(key, yInt >> 4);
        }
        bumpChunkEditVersion(key);
        this.playerModifiedKeys.add(key);
        this.dirtySaveKeys.add(key);
        if (typeof DecorationWorkerPool !== "undefined") DecorationWorkerPool.markPlayerModified(key);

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
        } else if (!info.needsRebuild) {
            info.maxModifiedY = ly;
            info.minModifiedY = ly;
            info.needsRebuild = true;
        } else {
            if (ly > info.maxModifiedY) info.maxModifiedY = ly;
            else if (ly < info.minModifiedY) info.minModifiedY = ly;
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

    // 1. ディメンション＆ワールドタイプ対応のベース地形生成（terrain_worker.js と100%共有）
    generateBaseTerrain: function (cx, cz) {
        const key = encodeChunkKey(cx, cz);
        const biome24 = new Uint8Array(576);
        const handledSpecial = generateSpecialChunkBaseTerrain(
            currentDimension,
            currentWorldType,
            cx,
            cz,
            currentSeed,
            this._sharedDataBuffer,
            BLOCK_TYPES,
            biome24
        );
        const res = handledSpecial
            ? this._sharedDataBuffer
            : Beta18Terrain.generateChunkBaseTerrain(
                cx,
                cz,
                this._sharedDataBuffer,
                SEA_LEVEL,
                BLOCK_TYPES,
                BIOME_CONFIG,
                biome24
            );
        if (!BiomeColorCache.has(key)) {
            this.workerBiomeAreaCache.set(key, biome24);
        }
        return res;
    },

    // 1. ベース地形（デコレーション無し）のみを安全に確保・取得する
    getOrCreateBaseTerrain: function (cx, cz) {
        const key = encodeChunkKey(cx, cz);
        let dataArray = this.modifiedChunks.get(key);
        if (dataArray === undefined) {
            const archived = this.sparseVoxelArchive.get(key);
            if (archived !== undefined) {
                this.sparseVoxelArchive.delete(key);
                dataArray = unpackSparseVoxels(archived);
            } else {
                const prebuilt = this.workerBaseCache.get(key);
                if (prebuilt !== undefined) {
                    this.workerBaseCache.delete(key);
                    dataArray = isSparseVoxelArray(prebuilt) ? unpackSparseVoxels(prebuilt) : prebuilt;
                } else {
                    const data = this.generateBaseTerrain(cx, cz);
                    dataArray = new Uint16Array(data);
                }
            }
            this.modifiedChunks.set(key, dataArray);
        }
        return dataArray;
    },

    _decoReplaceableTable: null,

    _getDecoReplaceableTable: function () {
        let tbl = this._decoReplaceableTable;
        if (!tbl) {
            tbl = new Uint8Array(MAX_BLOCK_IDS);
            const ids = [
                BLOCK_TYPES.LEAVES_OAK,
                BLOCK_TYPES.LEAVES_BIRCH,
                BLOCK_TYPES.LEAVES_SPRUCE,
                BLOCK_TYPES.TALLGRASS,
                BLOCK_TYPES.FLOWER,
                BLOCK_TYPES.FLOWER_ROSE,
                BLOCK_TYPES.MUSHROOM_RED,
                BLOCK_TYPES.MUSHROOM_BROWN,
                BLOCK_TYPES.DEADBUSH,
                BLOCK_TYPES.SNOW_LAYER,
                BLOCK_TYPES.VINE
            ];
            for (let i = 0; i < ids.length; i++) {
                const bid = ids[i];
                if (bid > 0 && bid < MAX_BLOCK_IDS) tbl[bid] = 1;
            }
            for (let id = 1; id < MAX_BLOCK_IDS; id++) {
                const cfg = _blockConfigFastArray[id];
                if (cfg && cfg.geometryType === "cross" && id !== BLOCK_TYPES.SUGAR_CANE) {
                    tbl[id] = 1;
                }
            }
            this._decoReplaceableTable = tbl;
        }
        return tbl;
    },

    // 2. ワールド座標系でブロックを配置（木・構造物は葉・草花・雪を上書き可、草花はSKYのみ）
    setBlockWorldDecoration: function (wx, wy, wz, blockId, allowOverwrite, allowLeafOverwrite = true) {
        if (wy < 0 || wy >= CHUNK_HEIGHT) return;
        const cx = wx >> 4;
        const cz = wz >> 4;
        const key = encodeChunkKey(cx, cz);
        if (this.playerModifiedKeys.has(key)) return;

        const lx = wx & 15;
        const lz = wz & 15;

        const dataArray = this.getOrCreateBaseTerrain(cx, cz);
        const idx = (wy | (lz << 8) | (lx << 12)) | 0;
        const oldRaw = dataArray[idx];
        const currentId = getRawBlockId(oldRaw);

        const repTbl = this._getDecoReplaceableTable();
        if (
            currentId === BLOCK_TYPES.SKY ||
            (allowLeafOverwrite && repTbl[currentId] === 1) ||
            allowOverwrite
        ) {
            const packed = blockId & 0xFFFF;
            if (oldRaw === packed) return;
            dataArray[idx] = packed;
            this._markChunkForUpdate(cx, cz, wy);

            if (chunkLightCache.has(key) || loadedChunks.has(key) || LightWorkerPool.isPending(key) || MeshWorkerPool.isPending(key)) {
                bumpChunkEditVersion(key);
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

    _decoGridData: new Array(9).fill(null),
    _decoGridKey: new Int32Array(9),
    _decoGridPlayerMod: new Uint8Array(9),
    _decoGridInit: new Uint8Array(9),
    _decoNonSurfaceTable: null,
    _decoTopY: new Int16Array(256),
    _decoLandY: new Int16Array(256),

    // 4-A. Phase 1: 木・草花・構造物のみを配置（積雪は全隣接3x3のFeatures完了後に別パスで実行）
    applyFeaturesOnly: function (cx, cz, replayOnly = false) {
        const selfKey = encodeChunkKey(cx, cz);
        if (!replayOnly) {
            if (this.featuresAppliedChunks.has(selfKey) || this.playerModifiedKeys.has(selfKey)) return;
            this.featuresAppliedChunks.add(selfKey);
        }

        if (currentDimension === DIMENSION_IDS.THE_END || (currentDimension === DIMENSION_IDS.OVERWORLD && currentWorldType !== WORLD_TYPE_IDS.DEFAULT)) {
            this.receivedFeaturesMasks.set(selfKey, 0x1FF);
            this.overhangMasks.set(selfKey, 0);
            return;
        }

        if (currentDimension === DIMENSION_IDS.NETHER) {
            if (replayOnly) return;
            this.getOrCreateBaseTerrain(cx, cz);
            applyNetherChunkDecorations(
                cx, cz, currentSeed, BLOCK_TYPES,
                (wx, wy, wz, bid, ow) => this.setBlockWorldDecoration(wx, wy, wz, bid, ow, false),
                (wx, wy, wz) => this.getBlockWorldDecoration(wx, wy, wz)
            );
            this.receivedFeaturesMasks.set(selfKey, 0x1FF);
            this.overhangMasks.set(selfKey, 0x1FF);
            return;
        }

        const baseX = (cx << 4) | 0;
        const baseZ = (cz << 4) | 0;
        const seaLevel = SEA_LEVEL | 0;
        _decoTouchedNeighbors.clear();

        let centerData;
        if (replayOnly) {
            const b24 = new Uint8Array(576);
            centerData = Beta18Terrain.generateChunkBaseTerrain(
                cx, cz, this._replayBaseScratch, SEA_LEVEL, BLOCK_TYPES, BIOME_CONFIG, b24
            );
            if (!BiomeColorCache.has(selfKey) && !this.workerBiomeAreaCache.has(selfKey)) {
                this.workerBiomeAreaCache.set(selfKey, b24);
            }
        } else {
            centerData = this.getOrCreateBaseTerrain(cx, cz);
        }

        let observedOverhangMask = 0;

        const cachedBiomeEntry = BiomeColorCache.get(selfKey);
        const cachedBiomeIds = cachedBiomeEntry ? cachedBiomeEntry.ids : null;
        const cachedBiome24 = cachedBiomeIds ? null : this.workerBiomeAreaCache.get(selfKey);
        const getLocalBiomeId = (lx, lz) => {
            if (cachedBiomeIds) return cachedBiomeIds[(lz << 4) | lx];
            if (cachedBiome24) return cachedBiome24[((lz + 4) * 24) + (lx + 4)];
            return _getBiomeAt(baseX + lx, baseZ + lz).id;
        };

        const sampleBiome = BIOME_CONFIG[getLocalBiomeId(8, 8)] || BIOME_CONFIG[0];
        const biomeRuleConfig = FeatureRules[sampleBiome.id] ?? FeatureRules[sampleBiome.name] ?? FeatureRules['Default'];
        if (!biomeRuleConfig) return;

        const {
            SKY, WATER, LAVA, DIRT, SAND, GRAVEL, CLAY, GRANITE, DIORITE, ANDESITE,
            LEAVES_OAK, LOG_OAK, LEAVES_BIRCH, LOG_BIRCH, LEAVES_SPRUCE, LOG_SPRUCE,
            MUSHROOM_BLOCK_RED, MUSHROOM_BLOCK_BROWN, MUSHROOM_STEM,
            TALLGRASS, FLOWER, FLOWER_ROSE, MUSHROOM_RED, MUSHROOM_BROWN, DEADBUSH, CACTUS,
            SUGAR_CANE, VINE, SNOW_LAYER
        } = BLOCK_TYPES;

        let nonSurface = this._decoNonSurfaceTable;
        if (!nonSurface) {
            nonSurface = new Uint8Array(MAX_BLOCK_IDS);
            const skipIds = [
                LEAVES_OAK, LOG_OAK, LEAVES_BIRCH, LOG_BIRCH, LEAVES_SPRUCE, LOG_SPRUCE,
                MUSHROOM_BLOCK_RED, MUSHROOM_BLOCK_BROWN, MUSHROOM_STEM,
                TALLGRASS, FLOWER, FLOWER_ROSE, MUSHROOM_RED, MUSHROOM_BROWN,
                DEADBUSH, CACTUS, SUGAR_CANE, VINE, SNOW_LAYER
            ];
            for (let k = 0; k < skipIds.length; k++) {
                const sid = skipIds[k];
                if (sid > 0 && sid < MAX_BLOCK_IDS) nonSurface[sid] = 1;
            }
            for (let id = 1; id < MAX_BLOCK_IDS; id++) {
                const cfg = _blockConfigFastArray[id];
                if (cfg && cfg.geometryType === "cross") {
                    nonSurface[id] = 1;
                }
            }
            this._decoNonSurfaceTable = nonSurface;
        }
        const repTbl = this._getDecoReplaceableTable();

        const gridData = this._decoGridData;
        const gridKey = this._decoGridKey;
        const gridMod = this._decoGridPlayerMod;
        const gridInit = this._decoGridInit;
        gridInit.fill(0);
        gridData[4] = centerData;
        gridKey[4] = selfKey;
        gridMod[4] = 0;
        gridInit[4] = 1;

        const ensureSlot = (dx, dz) => {
            const slot = dx * 3 + dz;
            if (gridInit[slot] === 0) {
                const ncx = (cx + dx - 1) | 0;
                const ncz = (cz + dz - 1) | 0;
                const nKey = encodeChunkKey(ncx, ncz);
                gridKey[slot] = nKey;
                gridMod[slot] = this.playerModifiedKeys.has(nKey) ? 1 : 0;
                gridData[slot] = this.getOrCreateBaseTerrain(ncx, ncz);
                gridInit[slot] = 1;
            }
            return slot;
        };

        const getBlockWorld = (wx, wy, wz) => {
            if (wy < 0 || wy >= CHUNK_HEIGHT) return SKY;
            const lx = wx - baseX;
            const lz = wz - baseZ;
            if (((lx | lz) & ~15) === 0) {
                return getRawBlockId(centerData[wy | (lz << 8) | (lx << 12)]);
            }
            const dx = (wx >> 4) - cx + 1;
            const dz = (wz >> 4) - cz + 1;
            if (dx < 0 || dx > 2 || dz < 0 || dz > 2) {
                return this.getBlockWorldDecoration(wx, wy, wz);
            }
            const slot = ensureSlot(dx, dz);
            const idx = (wy | ((wz & 15) << 8) | ((wx & 15) << 12)) | 0;
            return getRawBlockId(gridData[slot][idx]);
        };

        // 16x16 列の最上段高度と陸地高度を 1 回だけ事前算出（池生成後の再同期にも共用）
        const topYArr = this._decoTopY;
        const landYArr = this._decoLandY;
        let maxTopY = seaLevel;
        const scanColumnHeights = () => {
            let foundAnyLand = false;
            maxTopY = seaLevel;
            for (let lz = 0; lz < 16; lz++) {
                const zOff = lz << 8;
                const rowOff = lz << 4;
                for (let lx = 0; lx < 16; lx++) {
                    const colBase = zOff | (lx << 12);
                    let topY = seaLevel + 1;
                    let landY = -1;
                    let foundTop = false;

                    let y = 191;
                    while (y >= 7) {
                        if (
                            (centerData[colBase | y] | centerData[colBase | (y - 1)] | centerData[colBase | (y - 2)] | centerData[colBase | (y - 3)] |
                                centerData[colBase | (y - 4)] | centerData[colBase | (y - 5)] | centerData[colBase | (y - 6)] | centerData[colBase | (y - 7)]) !== 0
                        ) {
                            break;
                        }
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
                        if (block === WATER || block === LAVA) break;
                        if (nonSurface[block] === 0) {
                            landY = y + 1;
                            if (landY > seaLevel) foundAnyLand = true;
                            break;
                        }
                    }
                    topYArr[rowOff | lx] = topY;
                    landYArr[rowOff | lx] = landY;
                    if (topY > maxTopY) maxTopY = topY;
                }
            }
            return foundAnyLand;
        };
        let hasAnyLand = scanColumnHeights();

        const setBlockFast = (wx, wy, wz, blockId, allowOverwrite, allowLeafOverwrite) => {
            if (wy < 0 || wy >= CHUNK_HEIGHT) return;
            const lxLocal = wx - baseX;
            const lzLocal = wz - baseZ;
            if (((lxLocal | lzLocal) & ~15) === 0) {
                const idx = (wy | (lzLocal << 8) | (lxLocal << 12)) | 0;
                const oldRaw = centerData[idx];
                const currentId = getRawBlockId(oldRaw);
                if (currentId === SKY || (allowLeafOverwrite && repTbl[currentId] === 1) || allowOverwrite) {
                    const packed = blockId & 0xFFFF;
                    if (oldRaw === packed) return;
                    centerData[idx] = packed;
                    if (packed !== 0) {
                        const cIdx = (lzLocal << 4) | lxLocal;
                        const nextTop = wy + 1;
                        if (nextTop > topYArr[cIdx]) topYArr[cIdx] = nextTop;
                        if (nextTop > maxTopY) maxTopY = nextTop;
                    }
                }
                return;
            }

            const dx = (wx >> 4) - cx + 1;
            const dz = (wz >> 4) - cz + 1;
            if (dx < 0 || dx > 2 || dz < 0 || dz > 2) {
                this.setBlockWorldDecoration(wx, wy, wz, blockId, allowOverwrite, allowLeafOverwrite);
                return;
            }
            const slot = ensureSlot(dx, dz);
            observedOverhangMask |= (1 << slot);
            if (gridMod[slot] !== 0) return;

            const nKey = gridKey[slot];
            const oppBit = 1 << ((2 - dx) * 3 + (2 - dz));
            if (replayOnly && (this.decoratedChunks.has(nKey) || ((this.receivedFeaturesMasks.get(nKey) || 0) & oppBit) !== 0)) {
                return;
            }

            const dataArray = gridData[slot];
            const lxW = wx & 15;
            const lzW = wz & 15;
            const idx = (wy | (lzW << 8) | (lxW << 12)) | 0;
            const oldRaw = dataArray[idx];
            const currentId = getRawBlockId(oldRaw);

            if (currentId === SKY || (allowLeafOverwrite && repTbl[currentId] === 1) || allowOverwrite) {
                const packed = blockId & 0xFFFF;
                if (oldRaw === packed) return;
                dataArray[idx] = packed;
                this._markByKey(nKey, wy);
                if (chunkLightCache.has(nKey) || loadedChunks.has(nKey) || LightWorkerPool.isPending(nKey) || MeshWorkerPool.isPending(nKey)) {
                    bumpChunkEditVersion(nKey);
                    _decoTouchedNeighbors.add(nKey);
                }
            }
        };

        // キノコの日陰判定を自チャンク内 O(1) 早期リターン化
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
                if (getBlockWorld(wx, y, wz) !== SKY) return true;
            }
            return false;
        };

        // 木・構造物は葉・草花・雪の上書きを許可し、草花はSKYのみ配置する
        const setBlockStructure = (wx, wy, wz, bid, ow) => setBlockFast(wx, wy, wz, bid, ow, true);
        const setBlockPlant = (wx, wy, wz, bid, ow) => setBlockFast(wx, wy, wz, bid, ow, false);

        const rng = createJavaChunkRandom(currentSeed, cx, cz);
        const geoRng = createJavaChunkRandom((currentSeed ^ 0x51A7E1) >>> 0, cx, cz);
        const isOpaqueForLake = (bid) => _isOpaqueBlock[bid] === 1;

        // 0-A. 地表・地下の小池パス（Java ChunkProviderOverworld#populate: 水池 1/4, 溶岩池 1/8）
        let lakeCarved = false;
        if (WATER && sampleBiome.hasPrecipitation !== false && geoRng.nextInt(4) === 0) {
            const lx = geoRng.nextInt(16);
            const ly = geoRng.nextInt(256);
            const lz = geoRng.nextInt(16);
            if (Features.JAVA_LAKE(baseX + lx, ly, baseZ + lz, setBlockStructure, geoRng, getBlockWorld, WATER, isOpaqueForLake)) {
                lakeCarved = true;
            }
        }
        if (LAVA && geoRng.nextInt(8) === 0) {
            const lx = geoRng.nextInt(16);
            const ly = geoRng.nextInt(geoRng.nextInt(248) + 8);
            const lz = geoRng.nextInt(16);
            if (ly < seaLevel || geoRng.nextInt(10) === 0) {
                if (Features.JAVA_LAKE(baseX + lx, ly, baseZ + lz, setBlockStructure, geoRng, getBlockWorld, LAVA, isOpaqueForLake)) {
                    lakeCarved = true;
                }
            }
        }

        // 池が生成されたチャンクのみ 16x16 の地表高さを再同期（池の水面への木生成を防止）
        if (lakeCarved) {
            hasAnyLand = scanColumnHeights();
        }

        // 0-A2. 地下ダンジョンパス（Java Edition 1.6.4以前 WorldGenDungeons 準拠: 8回試行）
        if (BLOCK_TYPES.COBBLE_STONE && BLOCK_TYPES.CHEST && BLOCK_TYPES.MOB_SPAWNER) {
            const chestId = BLOCK_TYPES.CHEST;
            const chestHasFacing = hasBlockStateProp(chestId, "facing");
            if (!this._dungeonLootPool) {
                const rawPool = [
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
                this._dungeonLootPool = rawPool.filter((item) => keyToId(item.key) > 0);
            }
            const lootPool = this._dungeonLootPool;

            const canEmitBlockEntityAt = (wx, wz) => {
                const tcx = wx >> 4, tcz = wz >> 4;
                if (tcx === cx && tcz === cz) return !replayOnly;
                const tKey = encodeChunkKey(tcx, tcz);
                if (this.playerModifiedKeys.has(tKey)) return false;
                if (replayOnly) {
                    const ddx = tcx - cx + 1, ddz = tcz - cz + 1;
                    const oppBit = (ddx >= 0 && ddx <= 2 && ddz >= 0 && ddz <= 2) ? (1 << ((2 - ddx) * 3 + (2 - ddz))) : 0;
                    if (this.decoratedChunks.has(tKey) || (oppBit !== 0 && ((this.receivedFeaturesMasks.get(tKey) || 0) & oppBit) !== 0)) {
                        return false;
                    }
                }
                return true;
            };

            const dungeonCallbacks = {
                makeChestRaw: (facing) => chestHasFacing
                    ? packRawBlock(chestId, setBlockStateProp(chestId, 0, "facing", facing))
                    : chestId,
                onPlaceChest: (wx, wy, wz, dRng) => {
                    if (BlockEntityManager.get(wx, wy, wz)) return;
                    const slots = new Array(27).fill(null);
                    if (lootPool.length > 0) {
                        for (let r = 0; r < 8; r++) {
                            const entry = lootPool[dRng.nextInt(lootPool.length)];
                            const count = entry.min + dRng.nextInt(entry.max - entry.min + 1);
                            const slotIdx = dRng.nextInt(27);
                            slots[slotIdx] = { key: entry.key, count };
                        }
                    }
                    if (canEmitBlockEntityAt(wx, wz)) {
                        BlockEntityManager.create(wx, wy, wz, "minecraft:chest", { slots }, { natural: true });
                    }
                },
                onPlaceSpawner: (wx, wy, wz, dRng) => {
                    if (BlockEntityManager.get(wx, wy, wz)) return;
                    const pick = dRng.nextInt(4);
                    const mobType = (pick === 0)
                        ? MOB_TYPES.SKELETON
                        : ((pick === 3) ? MOB_TYPES.SPIDER : MOB_TYPES.ZOMBIE);
                    if (canEmitBlockEntityAt(wx, wz)) {
                        BlockEntityManager.create(wx, wy, wz, "minecraft:mob_spawner", { mobType, delay: 20 }, { natural: true });
                    }
                }
            };

            const maxDungeonY = maxTopY - 4;
            for (let d = 0; d < 8; d++) {
                const lx = geoRng.nextInt(16);
                const ly = geoRng.nextInt(256);
                const lz = geoRng.nextInt(16);
                if (ly <= 6 || ly >= maxDungeonY) continue;
                Features.JAVA_DUNGEON(
                    baseX + lx, ly, baseZ + lz,
                    setBlockStructure, geoRng, getBlockWorld, isOpaqueForLake, dungeonCallbacks
                );
            }
        }

        // 0-B. 水底の砂・砂利・粘土ディスクパス（Java 1.10 BiomeDecorator 準拠: 湿地は砂/砂利0・粘土1）
        if (WATER) {
            const sandDisks = biomeRuleConfig.sandDisksPerChunk ?? 3;
            const clayDisks = biomeRuleConfig.clayDisksPerChunk ?? 1;
            const gravelDisks = biomeRuleConfig.gravelDisksPerChunk ?? 1;
            const findWaterBedY = (lx, lz) => {
                const colBase = (lz << 8) | (lx << 12);
                const startY = Math.min(CHUNK_HEIGHT - 2, topYArr[(lz << 4) | lx] - 1);
                if (startY <= 1 || getRawBlockId(centerData[colBase | startY]) !== WATER) return -1;
                const minY = Math.max(1, startY - 24);
                for (let y = startY; y >= minY; y--) {
                    if (getRawBlockId(centerData[colBase | y]) !== WATER) {
                        return y + 1;
                    }
                }
                return -1;
            };

            if (SAND && sandDisks > 0) {
                for (let i = 0; i < sandDisks; i++) {
                    const lx = geoRng.nextInt(16);
                    const lz = geoRng.nextInt(16);
                    const bedWaterY = findWaterBedY(lx, lz);
                    if (bedWaterY > 0) {
                        Features.JAVA_WATER_DISK(baseX + lx, bedWaterY, baseZ + lz, setBlockStructure, geoRng, getBlockWorld, SAND, 7, 2, true);
                    }
                }
            }
            if (CLAY && clayDisks > 0) {
                for (let i = 0; i < clayDisks; i++) {
                    const lx = geoRng.nextInt(16);
                    const lz = geoRng.nextInt(16);
                    const bedWaterY = findWaterBedY(lx, lz);
                    if (bedWaterY > 0) {
                        Features.JAVA_WATER_DISK(baseX + lx, bedWaterY, baseZ + lz, setBlockStructure, geoRng, getBlockWorld, CLAY, 4, 1, false);
                    }
                }
            }
            if (GRAVEL && gravelDisks > 0) {
                for (let i = 0; i < gravelDisks; i++) {
                    const lx = geoRng.nextInt(16);
                    const lz = geoRng.nextInt(16);
                    const bedWaterY = findWaterBedY(lx, lz);
                    if (bedWaterY > 0) {
                        Features.JAVA_WATER_DISK(baseX + lx, bedWaterY, baseZ + lz, setBlockStructure, geoRng, getBlockWorld, GRAVEL, 7, 2, true);
                    }
                }
            }
        }

        const findLandSurfaceY = (lx, lz) => landYArr[(lz << 4) | lx];
        const findHeightValue = (lx, lz) => topYArr[(lz << 4) | lx];

        // 1. 2マス植物パス（Java BiomePlains / BiomeForest / BiomeTaiga の decorate 前置処理）
        if (biomeRuleConfig.doubleGrassPerChunk > 0 && BLOCK_TYPES.DOUBLE_TALLGRASS) {
            const plainsNoise = sampleJavaPlantNoise((baseX + 8) / 200.0, (baseZ + 8) / 200.0);
            if (plainsNoise >= -0.8) {
                for (let i = 0; i < biomeRuleConfig.doubleGrassPerChunk; i++) {
                    const lx = rng.nextInt(16);
                    const lz = rng.nextInt(16);
                    const topY = findHeightValue(lx, lz);
                    const y = rng.nextInt(topY + 32);
                    if (Math.abs(y - topY) > 10) continue;
                    Features.JAVA_DOUBLE_PLANT_PATCH(
                        baseX + lx, y, baseZ + lz, setBlockPlant, rng, getBlockWorld, BLOCK_TYPES.DOUBLE_TALLGRASS
                    );
                }
            }
        }

        if (biomeRuleConfig.largeFernPerChunk > 0 && BLOCK_TYPES.LARGE_FERN) {
            for (let i = 0; i < biomeRuleConfig.largeFernPerChunk; i++) {
                const lx = rng.nextInt(16);
                const lz = rng.nextInt(16);
                const topY = findHeightValue(lx, lz);
                const y = rng.nextInt(topY + 32);
                if (Math.abs(y - topY) > 10) continue;
                Features.JAVA_DOUBLE_PLANT_PATCH(
                    baseX + lx, y, baseZ + lz, setBlockPlant, rng, getBlockWorld, BLOCK_TYPES.LARGE_FERN
                );
            }
        }

        if (biomeRuleConfig.doubleFlowerPool && biomeRuleConfig.doubleFlowerPool.length > 0 && biomeRuleConfig.doubleFlowerRange > 0) {
            const dfCount = rng.nextInt(biomeRuleConfig.doubleFlowerRange) + biomeRuleConfig.doubleFlowerMin;
            const pool = biomeRuleConfig.doubleFlowerPool;
            for (let i = 0; i < dfCount; i++) {
                const keyName = pool[rng.nextInt(pool.length)];
                const blockId = BLOCK_TYPES[keyName];
                if (!blockId) continue;
                for (let retry = 0; retry < 5; retry++) {
                    const lx = rng.nextInt(16);
                    const lz = rng.nextInt(16);
                    const topY = findHeightValue(lx, lz);
                    const y = rng.nextInt(topY + 32);
                    if (Math.abs(y - topY) > 10) continue;
                    if (Features.JAVA_DOUBLE_PLANT_PATCH(baseX + lx, y, baseZ + lz, setBlockPlant, rng, getBlockWorld, blockId)) {
                        break;
                    }
                }
            }
        }

        // 2. 樹木パス（Java BiomeDecorator: treesPerChunk + extraTreeChance）
        if (biomeRuleConfig.treesPerChunk >= 0) {
            let treeCount = biomeRuleConfig.treesPerChunk;
            if (biomeRuleConfig.extraTreeChance > 0 && rng.nextFloat() < biomeRuleConfig.extraTreeChance) {
                treeCount++;
            }
            if (!hasAnyLand) {
                if (treeCount > 0) rng.skip(treeCount * 2);
            } else {
                const picker = biomeRuleConfig.treePicker;
                for (let i = 0; i < treeCount; i++) {
                    const lx = rng.nextInt(16);
                    const lz = rng.nextInt(16);
                    const surfaceY = findLandSurfaceY(lx, lz);
                    if (surfaceY <= seaLevel || surfaceY >= CHUNK_HEIGHT) continue;

                    const wx = baseX + lx;
                    const wz = baseZ + lz;
                    let treeKey = "OAK_TREE";
                    if (picker === "forest") {
                        treeKey = (rng.nextInt(5) === 0)
                            ? "BIRCH_TREE"
                            : ((rng.nextInt(10) === 0) ? "BIG_OAK_TREE" : "OAK_TREE");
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
                    if (treeFn) {
                        treeFn(wx, surfaceY, wz, setBlockStructure, rng.nextFloat(), getBlockWorld, wx, wz);
                    }
                }
            }
        }

        // 3. 巨大キノコパス（Java BiomeDecorator: bigMushroomsPerChunk）
        const bigMushroomCount = biomeRuleConfig.bigMushroomsPerChunk || 0;
        if (bigMushroomCount > 0) {
            if (!hasAnyLand) {
                rng.skip(bigMushroomCount * 2);
            } else {
                for (let i = 0; i < bigMushroomCount; i++) {
                    const lx = rng.nextInt(16);
                    const lz = rng.nextInt(16);
                    const surfaceY = findLandSurfaceY(lx, lz);
                    if (surfaceY <= seaLevel || surfaceY >= CHUNK_HEIGHT) continue;
                    const wx = baseX + lx;
                    const wz = baseZ + lz;
                    const mushFn = (rng.nextInt(2) === 0) ? Features.HUGE_RED_MUSHROOM : Features.HUGE_BROWN_MUSHROOM;
                    if (mushFn) {
                        mushFn(wx, surfaceY, wz, setBlockStructure, rng.nextFloat(), getBlockWorld, wx, wz);
                    }
                }
            }
        }

        // 4. 花パス（Java BiomeDecorator: flowersPerChunk）
        for (let i = 0; i < (biomeRuleConfig.flowersPerChunk || 0); i++) {
            const lx = rng.nextInt(16);
            const lz = rng.nextInt(16);
            const topY = findHeightValue(lx, lz);
            const y = rng.nextInt(topY + 32);
            if (Math.abs(y - topY) > 10) continue;

            const wx = baseX + lx;
            const wz = baseZ + lz;
            const localBiomeId = getLocalBiomeId(lx, lz);
            const localRule = FeatureRules[localBiomeId] ?? biomeRuleConfig;
            const flowerId = pickJavaFlower(localRule.flowerMode || "default", wx, wz, rng);
            if (flowerId) {
                Features.JAVA_FLOWER_PATCH(wx, y, wz, setBlockPlant, rng, getBlockWorld, flowerId);
            }
        }

        // 5. 草・シダパス（Java BiomeDecorator: grassPerChunk）
        for (let i = 0; i < (biomeRuleConfig.grassPerChunk || 0); i++) {
            const lx = rng.nextInt(16);
            const lz = rng.nextInt(16);
            const topY = findHeightValue(lx, lz);
            const y = rng.nextInt(Math.max(1, topY * 2));
            const grassId = (biomeRuleConfig.fernChance > 0 && rng.nextFloat() < biomeRuleConfig.fernChance)
                ? (BLOCK_TYPES.FERN || TALLGRASS)
                : TALLGRASS;
            Features.JAVA_GRASS_PATCH(baseX + lx, y, baseZ + lz, setBlockPlant, rng, getBlockWorld, grassId, topY);
        }

        // 6. 枯れ木パス（Java BiomeDecorator: deadBushPerChunk）
        for (let i = 0; i < (biomeRuleConfig.deadBushPerChunk || 0); i++) {
            const lx = rng.nextInt(16);
            const lz = rng.nextInt(16);
            const topY = findHeightValue(lx, lz);
            const y = rng.nextInt(Math.max(1, topY * 2));
            Features.JAVA_DEADBUSH_PATCH(baseX + lx, y, baseZ + lz, setBlockPlant, rng, getBlockWorld, topY);
        }

        // 7. キノコパス（Java BiomeDecorator: mushroomsPerChunk + チャンク共通 茶1/4・赤1/8）
        for (let i = 0; i < (biomeRuleConfig.mushroomsPerChunk || 0); i++) {
            if (rng.nextInt(4) === 0) {
                const lx = rng.nextInt(16);
                const lz = rng.nextInt(16);
                const topY = findHeightValue(lx, lz);
                Features.JAVA_MUSHROOM_PATCH(baseX + lx, topY, baseZ + lz, setBlockPlant, rng, getBlockWorld, MUSHROOM_BROWN, isShadedFast);
            }
            if (rng.nextInt(8) === 0) {
                const lx = rng.nextInt(16);
                const lz = rng.nextInt(16);
                const topY = findHeightValue(lx, lz);
                const y = rng.nextInt(Math.max(1, topY * 2));
                Features.JAVA_MUSHROOM_PATCH(baseX + lx, y, baseZ + lz, setBlockPlant, rng, getBlockWorld, MUSHROOM_RED, isShadedFast);
            }
        }
        if (rng.nextInt(4) === 0) {
            const lx = rng.nextInt(16);
            const lz = rng.nextInt(16);
            const topY = findHeightValue(lx, lz);
            const y = rng.nextInt(Math.max(1, topY * 2));
            Features.JAVA_MUSHROOM_PATCH(baseX + lx, y, baseZ + lz, setBlockPlant, rng, getBlockWorld, MUSHROOM_BROWN, isShadedFast);
        }
        if (rng.nextInt(8) === 0) {
            const lx = rng.nextInt(16);
            const lz = rng.nextInt(16);
            const topY = findHeightValue(lx, lz);
            const y = rng.nextInt(Math.max(1, topY * 2));
            Features.JAVA_MUSHROOM_PATCH(baseX + lx, y, baseZ + lz, setBlockPlant, rng, getBlockWorld, MUSHROOM_RED, isShadedFast);
        }

        // 8. サトウキビパス（Java BiomeDecorator: reedsPerChunk）
        for (let i = 0; i < (biomeRuleConfig.reedsPerChunk || 0); i++) {
            const lx = rng.nextInt(16);
            const lz = rng.nextInt(16);
            const topY = findHeightValue(lx, lz);
            const y = rng.nextInt(Math.max(1, topY * 2));
            if (Math.abs(y - topY) > 10) continue;
            Features.JAVA_REED_PATCH(baseX + lx, y, baseZ + lz, setBlockPlant, rng, getBlockWorld);
        }

        // 9. サボテンパス（Java BiomeDecorator: cactiPerChunk）
        for (let i = 0; i < (biomeRuleConfig.cactiPerChunk || 0); i++) {
            const lx = rng.nextInt(16);
            const lz = rng.nextInt(16);
            const topY = findHeightValue(lx, lz);
            const y = rng.nextInt(Math.max(1, topY * 2));
            if (Math.abs(y - topY) > 10) continue;
            Features.JAVA_CACTUS_PATCH(baseX + lx, y, baseZ + lz, setBlockPlant, rng, getBlockWorld);
        }

        // 10. 湧き水・溶岩の滝パス（Java Edition BiomeDecorator / WorldGenLiquids: 水50回・溶岩20回）
        if (WATER || LAVA) {
            const springRng = createJavaChunkRandom((currentSeed ^ 0x59A176) >>> 0, cx, cz);
            const maxSpringY = maxTopY;

            if (WATER) {
                for (let i = 0; i < 50; i++) {
                    const lx = springRng.nextInt(16);
                    const y = springRng.nextInt(springRng.nextInt(248) + 8);
                    const lz = springRng.nextInt(16);
                    if (y > maxSpringY) continue;
                    Features.JAVA_SPRING(baseX + lx, y, baseZ + lz, setBlockStructure, getBlockWorld, WATER);
                }
            }
            if (LAVA) {
                for (let i = 0; i < 20; i++) {
                    const lx = springRng.nextInt(16);
                    const y = springRng.nextInt(springRng.nextInt(springRng.nextInt(240) + 8) + 8);
                    const lz = springRng.nextInt(16);
                    if (y > maxSpringY) continue;
                    Features.JAVA_SPRING(baseX + lx, y, baseZ + lz, setBlockStructure, getBlockWorld, LAVA);
                }
            }
        }

        // 実績のはみ出し方向を記録し、存在している3x3隣接チャンクへ装飾受信済みビットを立てる
        this.overhangMasks.set(selfKey, observedOverhangMask);
        if (!replayOnly) {
            this.receivedFeaturesMasks.set(selfKey, (this.receivedFeaturesMasks.get(selfKey) || 0) | (1 << 4));
        }
        for (let dx = -1; dx <= 1; dx++) {
            for (let dz = -1; dz <= 1; dz++) {
                if (dx === 0 && dz === 0) continue;
                const nKey = encodeChunkKey(cx + dx, cz + dz);
                if (!this.playerModifiedKeys.has(nKey) && (this.modifiedChunks.has(nKey) || this.workerBaseCache.has(nKey))) {
                    const oppSlot = (1 - dx) * 3 + (1 - dz);
                    this.receivedFeaturesMasks.set(nKey, (this.receivedFeaturesMasks.get(nKey) || 0) | (1 << oppSlot));
                }
            }
        }

        // 万一すでにロード／Worker 投入済みだった隣接チャンクへ越境した場合は確実に再同期
        if (_decoTouchedNeighbors.size > 0) {
            for (const nKey of _decoTouchedNeighbors) {
                if (nKey === selfKey) continue;
                if (loadedChunks.has(nKey)) {
                    pendingChunkUpdates.add(nKey);
                } else {
                    LightingEngine.deleteLight(nKey);
                    enqueueChunkForBuild(nKey);
                }
            }
            _decoTouchedNeighbors.clear();
        }
    },

    // 4-B. Phase 2: 周囲3x3の木・構造物が確定した後に1回だけ積雪パスを実行（バイオームキャッシュ共有で超軽量）
    applySnowLayer: function (cx, cz) {
        const selfKey = encodeChunkKey(cx, cz);
        if (this.decoratedChunks.has(selfKey)) return;
        this.decoratedChunks.add(selfKey);
        if (currentDimension !== DIMENSION_IDS.OVERWORLD || currentWorldType !== WORLD_TYPE_IDS.DEFAULT) return;

        const SNOW_LAYER = BLOCK_TYPES.SNOW_LAYER;
        if (!SNOW_LAYER || this.playerModifiedKeys.has(selfKey)) return;

        const centerData = this.modifiedChunks.get(selfKey);
        if (!centerData) return;

        const biomeColors = getChunkBiomeColors(cx, cz);
        if (!biomeColors || !biomeColors.ids) return;
        const bIds = biomeColors.ids;

        // Y=192 以下で積雪・凍結し得る基礎気温の理論上限（Ocean/River=0.5 等の不要走査を確実に除外）
        const maxSnowBaseTemp = 0.167 + (193 - 64) * (0.05 / 30.0);

        // 積雪・凍結の可能性ゼロの単一バイオームチャンクは O(1) で即スキップ
        if (biomeColors.isUniform) {
            const uCfg = BIOME_CONFIG[bIds[0]];
            if (!uCfg || uCfg.hasPrecipitation === false || (uCfg.temperature ?? 0.8) > maxSnowBaseTemp) {
                return;
            }
        }

        const baseX = (cx << 4) | 0;
        const baseZ = (cz << 4) | 0;
        const seaLevel = SEA_LEVEL | 0;
        const GRASS = BLOCK_TYPES.GRASS;
        const WATER = BLOCK_TYPES.WATER;
        const ICE = BLOCK_TYPES.ICE;
        const snowLayerRaw = packRawBlock(SNOW_LAYER, setBlockStateProp(SNOW_LAYER, 0, "layers", 1));
        const snowyGrassRaw = GRASS
            ? packRawBlock(GRASS, setBlockStateProp(GRASS, 0, "snowy", true))
            : 0;

        for (let lz = 0; lz < 16; lz++) {
            const wz = baseZ + lz;
            const rowOff = lz << 4;
            for (let lx = 0; lx < 16; lx++) {
                const bCfg = BIOME_CONFIG[bIds[rowOff | lx]];
                if (!bCfg || bCfg.hasPrecipitation === false) continue;
                if ((bCfg.temperature ?? 0.8) > maxSnowBaseTemp) continue;

                const wx = baseX + lx;
                const colBase = (lz << 8) | (lx << 12);
                let y = 192;
                while (y >= seaLevel + 7) {
                    if (
                        (centerData[colBase | y] | centerData[colBase | (y - 1)] | centerData[colBase | (y - 2)] | centerData[colBase | (y - 3)] |
                            centerData[colBase | (y - 4)] | centerData[colBase | (y - 5)] | centerData[colBase | (y - 6)] | centerData[colBase | (y - 7)]) !== 0
                    ) {
                        break;
                    }
                    y -= 8;
                }
                for (; y >= seaLevel; y--) {
                    const raw = centerData[colBase | y];
                    if (raw === 0) continue;

                    const topId = getRawBlockId(raw);
                    // Java Edition FreezeTopLayerFeature 準拠: 寒冷地・高地の露出水源を氷へ凍結
                    if (ICE && topId === WATER && (getRawLocalState(raw) & 15) === 0) {
                        if (isSnowyAt(bCfg, y, wx, wz)) {
                            centerData[colBase | y] = ICE;
                        }
                        break;
                    }

                    const snowY = y + 1;
                    if (snowY < CHUNK_HEIGHT && centerData[colBase | snowY] === 0) {
                        if (isSnowyAt(bCfg, snowY, wx, wz)) {
                            if (_isOpaqueBlock[topId] === 1 || _isLeavesBlock[topId] === 1) {
                                centerData[colBase | snowY] = snowLayerRaw;
                                if (topId === GRASS && snowyGrassRaw !== 0) {
                                    centerData[colBase | y] = snowyGrassRaw;
                                }
                            }
                        }
                    }
                    break;
                }
            }
        }
    },

    // 5. 同期フォールバック用チャンク取得（3x3 Features → 積雪を確実に完了させて返す）
    captureBaseChunkData: function (cx, cz) {
        const key = encodeChunkKey(cx, cz);
        const dataArray = this.getOrCreateBaseTerrain(cx, cz);

        if (!this.decoratedChunks.has(key) && !this.playerModifiedKeys.has(key)) {
            for (let dx = -1; dx <= 1; dx++) {
                for (let dz = -1; dz <= 1; dz++) {
                    const ncx = cx + dx;
                    const ncz = cz + dz;
                    const nKey = encodeChunkKey(ncx, ncz);
                    const bitInSelf = (dx + 1) * 3 + (dz + 1);
                    if (!this.featuresAppliedChunks.has(nKey) && !this.playerModifiedKeys.has(nKey)) {
                        this.applyFeaturesOnly(ncx, ncz, false);
                    } else if ((((this.receivedFeaturesMasks.get(key) || 0) >> bitInSelf) & 1) === 0) {
                        const dirToSelf = (1 - dx) * 3 + (1 - dz);
                        const nOverhang = this.overhangMasks.has(nKey) ? this.overhangMasks.get(nKey) : 0x1FF;
                        if ((nOverhang & (1 << dirToSelf)) !== 0) {
                            this.applyFeaturesOnly(ncx, ncz, true);
                        } else {
                            this.receivedFeaturesMasks.set(key, (this.receivedFeaturesMasks.get(key) || 0) | (1 << bitInSelf));
                        }
                    }
                }
            }
            this.applySnowLayer(cx, cz);
        }

        return dataArray;
    },

    clearUpdateFlag: function (cx, cz) {
        const key = encodeChunkKey(cx, cz);
        const info = this.chunkUpdateInfo.get(key);
        if (info) info.needsRebuild = false;
    }
};

// バイオーム色パレット＆LRU ブレンドキャッシュ（biomes/biome_color_cache.js へ分離）
const BiomeColorCache = createBiomeColorCache({
    encodeChunkKey,
    getFixedBiomeId: () => {
        const dimFixed = getDimensionConfig(currentDimension).fixedBiomeId;
        return dimFixed >= 0 ? dimFixed : getWorldTypeConfig(currentWorldType).fixedBiomeId;
    },
    getBiomeIdAt: (ix, iz) => Beta18Terrain.getBiomeIdAt(ix, iz),
    getBiomeArea: (x, z, w, h) => Beta18Terrain.getBiomeArea(x, z, w, h),
    workerBiomeAreaCache: ChunkSaveManager.workerBiomeAreaCache
});
const getChunkBiome24 = BiomeColorCache.getChunkBiome24;
const getChunkBiomeColors = BiomeColorCache.getChunkBiomeColors;

const _CONN_DX = [0, 0, 1, -1];
const _CONN_DZ = [-1, 1, 0, 0];
const _CONN_BITS = [3, 2, 1, 0]; // 北, 南, 東, 西

/**
 * 16bit raw ブロックが「不透明フルキューブ」または「ダブルスラブ」か O(1) 判定する共通ヘルパー
 */
function isOpaqueFullRaw(raw) {
    if (raw <= 0) return false;
    const id = getRawBlockId(raw);
    if (_isOpaqueBlock[id] === 1) return true;
    const cfg = _blockConfigFastArray[id];
    return !!(
        cfg &&
        cfg.isSlab === true &&
        hasBlockStateProp(id, "type") &&
        getBlockStateProp(id, getRawLocalState(raw), "type") === "double"
    );
}

/**
 * パネル系・フェンス系ブロックの接続マスクを取得する共通関数（ゼロGC）
 */
function getConnectionMask(x, y, z, targetGeometryType) {
    let mask = 0;

    for (let i = 0; i < 4; i++) {
        const neighborRaw = getVoxelAtWorld(x + _CONN_DX[i], y, z + _CONN_DZ[i], true);
        if (neighborRaw <= 0) continue;
        const neighborId = getRawBlockId(neighborRaw);
        const cfg = _blockConfigFastArray[neighborId];
        if (!cfg) continue;

        if (cfg.geometryType === targetGeometryType || isOpaqueFullRaw(neighborRaw)) {
            mask |= (1 << _CONN_BITS[i]);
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
let smoothLightingEnabled = true;
let lookSensitivityScale = 1.0;

export const camera = new THREE.PerspectiveCamera(
    baseCameraFov,                          // 視野角（設定から変更・保存可能）
    window.innerWidth / window.innerHeight, // アスペクト比
    0.05,                                   // near（Java Edition 0.05F 準拠: 頭上トラップドア等のニアクリップ貫通を防止）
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
        const px = Math.floor(player.position.x);
        const py = Math.floor(player.position.y);
        const pz = Math.floor(player.position.z);
        const b = _getBiomeAt(px, pz);
        return getBiomeTemperatureAt(b, py, px, pz);
    },
    getWeatherState: () => WeatherSystem.getSkyState(),
    getDimension: () => currentDimension,
    sharedSkyUniform: SHARED_SKY_UNIFORM
});

const SoundEngine = createSoundEngine({
    getListenerPosition: () => camera.position,
    getListenerYaw: () => yaw,
    getIsPaused: () => isPaused
});

document.addEventListener("click", (e) => {
    if (e.target && e.target.closest && e.target.closest(".mc-button:not(:disabled)")) {
        SoundEngine.unlock();
        SoundEngine.play("ui.button.click");
    }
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
    getIsUsingItem: () => SurvivalSystem.isActionBlockingSprint(),
    getFlightMode: () => flightMode,
    getWasUnderwater: () => wasUnderwater,
    getWasInLava: () => wasInLava,
    getDimension: () => currentDimension,
    getJumpRequest: () => jumpRequest,
    setJumpRequest: (v) => { jumpRequest = v; },
    getWireConnectionMask: (x, y, z) => RedstoneEngine.getWireConnectionMask(x, y, z),
    isCoordMovingBlock: PistonEngine.isCoordMovingBlock,
    collectExtraCollisionBoxes: (sMinX, sMinY, sMinZ, sMaxX, sMaxY, sMaxZ, outBuf, startCount, maxCount, ignoreX, ignoreY, ignoreZ) => {
        const count = MinecartManager.collectCollisionBoxes(
            sMinX, sMinY, sMinZ, sMaxX, sMaxY, sMaxZ, outBuf, startCount, maxCount
        );
        return PistonEngine.collectMovingCollisionBoxes(
            sMinX, sMinY, sMinZ, sMaxX, sMaxY, sMaxZ, outBuf, count, maxCount, ignoreX, ignoreY, ignoreZ
        );
    },
    checkExtraAABBCollision: (aabb) =>
        MinecartManager.intersectsAABB(aabb) || PistonEngine.intersectsMovingBlockAABB(aabb)
});

const getCurrentPlayerHeight = PhysicsEngine.getCurrentPlayerHeight;
// Minecraft Java Edition 1.10 完全準拠の目線高さ (立ち: 1.62 / スニーク: 1.54)
const PLAYER_EYE_HEIGHT_STAND = 1.62;
const PLAYER_EYE_HEIGHT_SNEAK = 1.54;
const getPlayerEyeHeight = () => (sneakActive ? PLAYER_EYE_HEIGHT_SNEAK : PLAYER_EYE_HEIGHT_STAND);
const getPlayerAABB = PhysicsEngine.getPlayerAABB;
const resolvePlayerCollision = PhysicsEngine.resolvePlayerCollision;
const pushPlayerByPiston = PhysicsEngine.pushPlayerByPiston;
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
const MAX_RENDER_PIXEL_RATIO = 1.5;

function getTargetPixelRatio() {
    return highDpiEnabled ? Math.min(window.devicePixelRatio || 1, MAX_RENDER_PIXEL_RATIO) : 1;
}

function initCanvas() {
    // 1. レンダラーの生成（logarithmicDepthBuffer 廃止で GPU Early-Z 有効化 ＋ 3Dステンシル影を有効化）
    renderer = new THREE.WebGLRenderer({
        antialias: (window.devicePixelRatio || 1) < 1.5,
        powerPreference: "high-performance",
        stencil: true
    });
    // three.js r128 最適化: 初回シェーダーコンパイル時の同期 gl.getProgramParameter ストールを回避
    renderer.debug.checkShaderErrors = false;
    renderer.setClearColor(fogColor);
    initDebugGlInfo(renderer);

    // 2. HTMLのbodyに Canvas を追加してから実表示領域へ同期（ノッチ裏まで隙間ゼロ）
    document.body.appendChild(renderer.domElement);
    syncViewportSize();

    // 3. 各種イベントの紐付け（生成直後に行う）

    // --- A. マウス・クリック・タッチ系 ---
    renderer.domElement.addEventListener("mousedown", InputController.onCanvasMouseDown, false);
    InputController.bindCanvasTouchControls();

    renderer.domElement.addEventListener("click", (e) => {
        if (isInventoryOpen || isContainerOpen || SurvivalSystem.isDead() || SurvivalSystem.isSleeping() || InputController.pointerLocked || InventoryUI.containsTarget(e.target)) return;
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
camera.position.set(player.position.x, player.position.y + getPlayerEyeHeight(), player.position.z);
// （全ブロック・雲・天体・パーティクルは自前ライトマップ＋MeshBasicMaterialで描画するため、未使用の Three.js ライトを撤去）

/* ======================================================
   【衝突判定キャッシュ（particles.js 互換）】
   ====================================================== */
export const blockCollisionBoxCache = new Map();

// particles.js 互換のため初期化時にカスタム形状ボックスを事前登録
for (const cfg of Object.values(BLOCK_CONFIG)) {
    if (cfg.collision !== false && cfg.geometryType && cfg.geometryType !== "cube" && cfg.geometryType !== "none") {
        blockCollisionBoxCache.set(cfg.id, getCollisionBoxesReadOnly(cfg.geometryType, 0));
    }
}

function getTerrainHeight(worldX, worldZ) {
    const xInt = worldX | 0;
    const zInt = worldZ | 0;

    // 1. 生成・読込済みチャンクがあれば実ボクセルの最上段高度を正確に返す（山岳の地下リスポーン防止）
    const vData = ChunkSaveManager.modifiedChunks.get(encodeChunkKey(xInt >> 4, zInt >> 4));
    if (vData) {
        const colBase = ((zInt & 15) << 8) | ((xInt & 15) << 12);
        for (let y = CHUNK_HEIGHT - 2; y >= 1; y--) {
            const raw = vData[colBase | y];
            if (raw === 0) continue;
            const bid = getRawBlockId(raw);
            if (bid === BLOCK_TYPES.SKY) continue;
            const cfg = _blockConfigFastArray[bid];
            if (cfg && (cfg.collision !== false || cfg.geometryType === "water")) {
                return y;
            }
        }
    }

    // 2. 未生成チャンクは高速近似キャッシュを参照
    const key = ((xInt & 0xFFFF) << 16) | (zInt & 0xFFFF);
    const cached = terrainHeightCache.get(key);
    if (cached !== undefined) return cached;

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

// --- 2エントリ LRU ボクセル読み取りキャッシュ（物理・レイキャストの連続参照を高速化） ---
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
        data = ChunkSaveManager.modifiedChunks.get(chunkKey);

        if (!data) {
            data = ChunkSaveManager.captureBaseChunkData(fx >> 4, fz >> 4);
            if (!data) return 0;
        }

        _vC1_key = _vC0_key; _vC1_data = _vC0_data;
        _vC0_key = chunkKey; _vC0_data = data;
    }

    const idx = (fy | ((fz & 0xF) << 8) | ((fx & 0xF) << 12)) | 0;
    const val = data[idx] | 0;
    return isRaw ? val : getRawBlockId(val);
}

const _headOffsets = [
    [0, 0, 0], [0.2, 0, 0], [-0.2, 0, 0],
    [0, 0, 0.2], [0, 0, -0.2], [0, 0.1, 0], [0, -0.1, 0]
];

// 💡 改善：ブロックIDは0〜4095に収まるため、Mapではなく固定長配列で管理。GC発生をゼロにする
const _headCounts = new Int8Array(4096);
const _usedIds = []; // リセット用にアクセスしたIDだけを記録

function getPreciseHeadBlockType(headPos) {
    const hx = headPos.x;
    const hy = headPos.y;
    const hz = headPos.z;
    const bx0 = Math.floor(hx - 0.2);
    const by0 = Math.floor(hy - 0.1);
    const bz0 = Math.floor(hz - 0.2);

    // 7点すべてが同一ブロック内に収まる場合は 1 回の参照で確定（結果 100% 一致）
    if (
        bx0 === Math.floor(hx + 0.2) &&
        by0 === Math.floor(hy + 0.1) &&
        bz0 === Math.floor(hz + 0.2)
    ) {
        return getVoxelAtWorld(bx0, by0, bz0, false);
    }

    let maxCount = 0;
    let chosenID = BLOCK_TYPES.SKY;

    for (let i = 0; i < _headOffsets.length; i++) {
        const o = _headOffsets[i];
        const bx = Math.floor(hx + o[0]);
        const by = Math.floor(hy + o[1]);
        const bz = Math.floor(hz + o[2]);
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
let _lastOvCamX = NaN, _lastOvCamY = NaN, _lastOvCamZ = NaN;
let _lastOvPlX = NaN, _lastOvPlY = NaN, _lastOvPlZ = NaN;
let _lastOvHeadY = NaN, _lastOvMode = -1, _lastOvEditSig = -1;
let _lastWaterFlowSide = -1;
let _lastLavaFlowSide = -1;

// カメラが水中・溶岩中に入った時だけ共有 flow マテリアルを DoubleSide 化（水外の青い箱防止と滝の裏面表示を両立）
function syncFluidFlowSide(camFluidId) {
    const inWater = (camFluidId === BLOCK_TYPES.WATER) ? 1 : 0;
    if (inWater !== _lastWaterFlowSide && BLOCK_TYPES.WATER) {
        const wMats = getBlockMaterialsFast(BLOCK_TYPES.WATER, 0);
        const wFlow = Array.isArray(wMats) ? wMats[0] : null;
        const wStill = Array.isArray(wMats) ? (wMats[2] || null) : null;
        if (wFlow && wFlow !== wStill) {
            wFlow.side = inWater ? THREE.DoubleSide : THREE.FrontSide;
            // 水面(上面)はジオメトリ側で両面出力しているため、水中 DoubleSide 時の二重ブレンドを LessDepth で防止
            wFlow.depthFunc = inWater ? THREE.LessDepth : THREE.LessEqualDepth;
        }
        _lastWaterFlowSide = inWater;
    }

    const inLava = (camFluidId === BLOCK_TYPES.LAVA) ? 1 : 0;
    if (inLava !== _lastLavaFlowSide && BLOCK_TYPES.LAVA) {
        const lMats = getBlockMaterialsFast(BLOCK_TYPES.LAVA, 0);
        const lFlow = Array.isArray(lMats) ? lMats[0] : null;
        const lStill = Array.isArray(lMats) ? (lMats[2] || null) : null;
        if (lFlow && lFlow !== lStill) {
            lFlow.side = inLava ? THREE.DoubleSide : THREE.FrontSide;
        }
        _lastLavaFlowSide = inLava;
    }
}

function updateScreenOverlay() {
    const el = _screenOverlayEl; // キャッシュを使用
    const curMode = PlayerData.data.gameMode;
    const camX = camera.position.x;
    const camY = camera.position.y;
    const camZ = camera.position.z;
    const plX = player.position.x;
    const plY = player.position.y;
    const plZ = player.position.z;
    const headY = plY + getCurrentPlayerHeight() * 0.85;
    const camKey = encodeChunkKey(Math.floor(camX) >> 4, Math.floor(camZ) >> 4);
    const plKey = encodeChunkKey(Math.floor(plX) >> 4, Math.floor(plZ) >> 4);
    const editSig = ((chunkEditVersions.get(camKey) || 0) * 31 + (chunkEditVersions.get(plKey) || 0)) | 0;

    if (
        curMode === _lastOvMode &&
        editSig === _lastOvEditSig &&
        camX === _lastOvCamX && camY === _lastOvCamY && camZ === _lastOvCamZ &&
        plX === _lastOvPlX && plY === _lastOvPlY && plZ === _lastOvPlZ &&
        headY === _lastOvHeadY
    ) {
        return;
    }
    _lastOvMode = curMode;
    _lastOvEditSig = editSig;
    _lastOvCamX = camX; _lastOvCamY = camY; _lastOvCamZ = camZ;
    _lastOvPlX = plX; _lastOvPlY = plY; _lastOvPlZ = plZ;
    _lastOvHeadY = headY;

    const camFluidId = PhysicsEngine.getFluidIdAtPoint(camX, camY, camZ);
    syncFluidFlowSide(camFluidId);

    if (curMode === GAME_MODES.SPECTATOR) {
        if (el && el.style.display !== "none") {
            el.style.display = "none";
        }
        return;
    }
    let voxelID = camFluidId;
    if (voxelID === BLOCK_TYPES.SKY) {
        _sharedHeadPos.set(plX, headY, plZ);
        const headId = getPreciseHeadBlockType(_sharedHeadPos);
        if (headId !== BLOCK_TYPES.WATER && headId !== BLOCK_TYPES.LAVA) {
            voxelID = headId;
        }
    }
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
    // 描画アンロード範囲より外側に境界保護マージンを確保しつつ過剰常駐を抑制
    const maxR = Math.max(dist + 3.5, 8.5);
    return (dx * dx + dz * dz) <= (maxR * maxR);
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
        if (container && container.userData.mergedFar && MeshWorkerPool.isAvailable()) {
            pendingChunkUpdates.add(key);
            return;
        }
        refreshChunkAt(cx, cz);
        return;
    }

    bumpChunkEditVersion(key);

    let voxelData = getOrHydrateLoadedVoxelData(key);
    let isNewChunk = false;
    if (!voxelData || !ChunkSaveManager.decoratedChunks.has(key)) {
        voxelData = ChunkSaveManager.captureBaseChunkData(cx, cz);
        isNewChunk = true;
    }

    let lightMap = LightingEngine.getOrHydrateLightMap(key);
    if (!lightMap || isNewChunk) {
        lightMap = generateChunkLightMap(key, voxelData);
    }

    const prevMissingMask = container.userData.missingNeighborMask | 0;
    const nextMissingMask = populateChunkBoundaryView(cx, cz, voxelData, lightMap);
    // 全16セクション更新時のみフラグを上書きし、部分更新時は未更新層の欠損ビットを保持する
    container.userData.missingNeighborMask = (mask === 0xFFFF) ? nextMissingMask : (prevMissingMask | nextMissingMask);
    const sections = container.userData.sections;
    let forceVisAll = isNewChunk;
    if (!container.userData.sectionVis) {
        container.userData.sectionVis = new Uint16Array(SECTIONS_PER_CHUNK);
        forceVisAll = true;
    }
    const sectionVis = container.userData.sectionVis;
    const visDirtyMask = forceVisAll ? 0xFFFF : (_chunkVisDirtyMasks.get(key) || 0);
    let needsCullerUpdate = false;

    for (let sy = 0; sy < SECTIONS_PER_CHUNK; sy++) {
        if (((mask >> sy) & 1) === 0) continue;

        if (((visDirtyMask >> sy) & 1) !== 0) {
            const nextVis = computeSectionVisibility(voxelData, sy);
            if (nextVis !== sectionVis[sy]) {
                sectionVis[sy] = nextVis;
                needsCullerUpdate = true;
            }
        }

        const oldSec = sections[sy];
        const newSec = buildChunkSectionMesh(cx, cz, sy, voxelData, lightMap, false, false);
        if (newSec) {
            container.add(newSec);
            sections[sy] = newSec;
        } else {
            sections[sy] = null;
        }

        if (oldSec && newSec && oldSec.visible) {
            newSec.visible = true;
            if (!OcclusionCuller.replaceVisibleSection(oldSec, newSec)) {
                needsCullerUpdate = true;
            }
        } else if (oldSec || newSec) {
            needsCullerUpdate = true;
        }

        if (oldSec) {
            container.remove(oldSec);
            disposeMesh(oldSec);
        }

        chunkUpdatesInSecond++;
    }

    if (visDirtyMask !== 0) {
        const remVisMask = visDirtyMask & ~mask;
        if (remVisMask === 0) _chunkVisDirtyMasks.delete(key);
        else _chunkVisDirtyMasks.set(key, remVisMask);
    }

    const updateInfo = ChunkSaveManager.chunkUpdateInfo.get(key);
    if (updateInfo && updateInfo.needsRebuild) {
        if (mask === 0xFFFF) {
            ChunkSaveManager.clearUpdateFlag(cx, cz);
        } else {
            const syMin = Math.max(0, updateInfo.minModifiedY >> 4);
            const syMax = Math.min(SECTIONS_PER_CHUNK - 1, updateInfo.maxModifiedY >> 4);
            let allCovered = true;
            for (let sy = syMin; sy <= syMax; sy++) {
                if (((mask >> sy) & 1) === 0) {
                    allCovered = false;
                    break;
                }
            }
            if (allCovered) {
                ChunkSaveManager.clearUpdateFlag(cx, cz);
            }
        }
    }

    recomputeChunkBoundingBox(container);
    syncSingleChunkSkyLight(container);
    if (needsCullerUpdate) {
        OcclusionCuller.notifyChunkMutated(container);
    }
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

    _chunkVisDirtyMasks.delete(key);
    ChunkSaveManager.clearUpdateFlag(cx, cz);
    syncSingleChunkSkyLight(newChunk);

    attachLoadedChunkMesh(cx, cz, key, newChunk, oldChunk);
    disposeMesh(oldChunk);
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

const FAR_MERGE_CHUNK_RADIUS = 3;   // 3チャンク(48m)以遠は地上帯(sy=3..15)を1メッシュへ結合してDraw calls削減
const FAR_UNMERGE_CHUNK_RADIUS = 2; // 2チャンク(32m)以内へ近づいたら16セクション分割＆Fancy葉へ自動復帰
const FAST_LEAF_CHUNK_RADIUS = 3;   // 3チャンク(48m)以遠の葉を不透明＆全隣接面カリング（Fast葉）
const FAR_PLANT_CHUNK_RADIUS = 999; // 草花・ツタは全距離で最初から描画（遠くののっぺり感＆ポップインを防止）

// 地形・装飾・ライト・メッシュの4種 Web Worker プール（world/chunk_worker_pools.js へ分離）
const {
    TerrainWorkerPool,
    DecorationWorkerPool,
    LightWorkerPool,
    MeshWorkerPool,
    invalidateSparseRelay: _invalidateSparseRelay
} = createChunkWorkerPools({
    MAX_BLOCK_IDS,
    SEA_LEVEL,
    BLOCK_TYPES,
    blockLightOpacity: _blockLightOpacity,
    blockMayEmitLight: _blockMayEmitLight,
    getOpticalTables: () => LightingEngine.getOpticalTables(),
    isOpaqueBlock: _isOpaqueBlock,
    isLeavesBlock: _isLeavesBlock,
    blockConfigFastArray: _blockConfigFastArray,
    getLogRotationMatrixReadOnly,
    keyToId,
    MOB_TYPES,
    FeatureRules,
    getBlockEntityManager: () => BlockEntityManager,
    bumpChunkEditVersion,
    invalidateVoxelReadCache,
    encodeChunkKey,
    getChunkCoord,
    getPlayerPosition: () => player.position,
    isChunkWithinRenderDistance,
    isChunkWithinUnloadDistance,
    isChunkWithinDataRetainDistance,
    ChunkSaveManager,
    chunkEditVersions,
    getLoadedChunks: () => loadedChunks,
    getChunkLightCache: () => chunkLightCache,
    deleteLight: (key) => LightingEngine.deleteLight(key),
    getPendingChunkUpdates: () => pendingChunkUpdates,
    getChunkMesher: () => ChunkMesher,
    getChunkBiomeColors,
    getChunkBiome24,
    getBiomePalettes: BiomeColorCache.getPalettes,
    syncBorderLightFromNeighbors: (key, voxelData, dirtySet) => syncBorderLightFromNeighbors(key, voxelData, dirtySet),
    requestChunkUpdateMaskByKey,
    enqueueChunkForBuild,
    onLightReady: (lcx, lcz) => {
        const k1 = encodeChunkKey(lcx + 1, lcz);
        const k2 = encodeChunkKey(lcx - 1, lcz);
        const k3 = encodeChunkKey(lcx, lcz + 1);
        const k4 = encodeChunkKey(lcx, lcz - 1);
        if (waitingNeighborLightSet.delete(k1)) enqueueChunkForBuild(k1);
        if (waitingNeighborLightSet.delete(k2)) enqueueChunkForBuild(k2);
        if (waitingNeighborLightSet.delete(k3)) enqueueChunkForBuild(k3);
        if (waitingNeighborLightSet.delete(k4)) enqueueChunkForBuild(k4);
    },
    farMergeChunkRadius: FAR_MERGE_CHUNK_RADIUS,
    fastLeafChunkRadius: FAST_LEAF_CHUNK_RADIUS,
    farPlantChunkRadius: FAR_PLANT_CHUNK_RADIUS,
    isSmoothLightingEnabled: () => smoothLightingEnabled
});
invalidateSparseRelay = _invalidateSparseRelay;

const _deferredMeshKeys = [];
const waitingNeighborLightSet = new Set();

function enqueueChunkForBuild(key) {
    if (
        chunkQueueSet.has(key) ||
        loadedChunks.has(key) ||
        DecorationWorkerPool.isPending(key) ||
        LightWorkerPool.isPending(key) ||
        MeshWorkerPool.isPending(key)
    ) return;
    chunkQueueSet.add(key);
    priorityBuildQueue.push(key);
}

let _chunkQueueSortedCx = 0x7FFFFFFF;
let _chunkQueueSortedCz = 0x7FFFFFFF;
let _chunkQueueSortedLookX = 0;
let _chunkQueueSortedLookZ = 0;

function computeChunkBuildScore(k, pCx, pCz, lookX, lookZ, hasLook, priorityBonus) {
    const dx = (k >> 16) - pCx;
    const dz = ((k << 16) >> 16) - pCz;
    const d2 = dx * dx + dz * dz;
    if (d2 <= 4) return d2 * 0.1 * priorityBonus;
    if (!hasLook) return d2 * priorityBonus;
    const dot = (dx * lookX + dz * lookZ) / Math.sqrt(d2);
    const dirWeight = dot >= 0 ? (1.0 - 0.55 * dot) : (1.0 - 1.2 * dot);
    return d2 * dirWeight * priorityBonus;
}

function invalidateChunkQueueSort() {
    _chunkQueueSortedCx = 0x7FFFFFFF;
    _chunkQueueSortedCz = 0x7FFFFFFF;
}

function ensureChunkQueueSorted(pCx, pCz, lookX, lookZ) {
    if (chunkQueue.length <= 1) return;
    const hasLook = (lookX !== 0 || lookZ !== 0);
    const lookDot = hasLook
        ? (lookX * _chunkQueueSortedLookX + lookZ * _chunkQueueSortedLookZ)
        : 1.0;

    // チャンク跨ぎ直後、または視線を約26度以上回したときだけ1回ソート（末尾が最優先）
    if (pCx === _chunkQueueSortedCx && pCz === _chunkQueueSortedCz && lookDot >= 0.90) {
        return;
    }

    _chunkQueueSortedCx = pCx;
    _chunkQueueSortedCz = pCz;
    _chunkQueueSortedLookX = lookX;
    _chunkQueueSortedLookZ = lookZ;

    chunkQueue.sort((a, b) =>
        computeChunkBuildScore(b, pCx, pCz, lookX, lookZ, hasLook, 1.0) -
        computeChunkBuildScore(a, pCx, pCz, lookX, lookZ, hasLook, 1.0)
    );
}

function popNearestQueuedChunk(pCx, pCz, lookX = 0, lookZ = 0) {
    const pLen = priorityBuildQueue.length;
    const cLen = chunkQueue.length;
    if (pLen === 0 && cLen === 0) return undefined;

    const hasLook = (lookX !== 0 || lookZ !== 0);

    // 進行中チャンク(priorityBuildQueue)のみ走査し、大規模な chunkQueue は末尾1件を O(1) 比較
    let bestPriIdx = -1;
    let bestPriScore = Infinity;
    for (let i = 0; i < pLen; i++) {
        const sc = computeChunkBuildScore(priorityBuildQueue[i], pCx, pCz, lookX, lookZ, hasLook, 0.85);
        if (sc < bestPriScore) {
            bestPriScore = sc;
            bestPriIdx = i;
        }
    }

    const bestChunkScore = (cLen > 0)
        ? computeChunkBuildScore(chunkQueue[cLen - 1], pCx, pCz, lookX, lookZ, hasLook, 1.0)
        : Infinity;

    let key;
    if (bestPriIdx >= 0 && bestPriScore <= bestChunkScore) {
        key = priorityBuildQueue[bestPriIdx];
        priorityBuildQueue[bestPriIdx] = priorityBuildQueue[pLen - 1];
        priorityBuildQueue.pop();
    } else if (cLen > 0) {
        key = chunkQueue.pop();
    }

    if (key !== undefined) chunkQueueSet.delete(key);
    return key;
}

function attachLoadedChunkMesh(cx, cz, key, mesh, prevMesh, urgentRegion = false) {
    syncSingleChunkSkyLight(mesh);
    scene.add(mesh);
    loadedChunks.set(key, mesh);
    if (mesh.userData.farRegionPayload) {
        FarRegionBatcher.setChunk(key, cx, cz, mesh, mesh.userData.farRegionPayload, urgentRegion);
        mesh.userData.farRegionPayload = null;
    } else {
        FarRegionBatcher.removeChunk(key);
    }
    if (prevMesh) {
        OcclusionCuller.notifyChunkReplaced(prevMesh, mesh);
    } else {
        OcclusionCuller.notifyChunkAdded(mesh);
    }
}

function replaceLoadedChunkMesh(key, newMesh, oldChunk, needsBorderSync = false) {
    attachLoadedChunkMesh(newMesh.userData.cx, newMesh.userData.cz, key, newMesh, oldChunk, true);
    disposeMesh(oldChunk);

    if (needsBorderSync) {
        pendingChunkUpdates.add(key);
    }
}

function commitLoadedChunkMesh(cx, cz, key, mesh, needsBorderSync = false) {
    const prevMesh = loadedChunks.get(key) || null;
    attachLoadedChunkMesh(cx, cz, key, mesh, prevMesh);

    // 保留されていた予約Tickと自然生成された露出流体を起動（遠方地下の無駄な再構築を防ぐためシミュ距離内のみ）
    TickScheduler.onChunkLoaded(cx, cz);
    const loadedVoxels = ChunkSaveManager.modifiedChunks.get(key);
    if (loadedVoxels) {
        const fluidActR = Math.max((simulationDistance | 0) + 2, 6);
        const fdx = cx - getChunkCoord(player.position.x);
        const fdz = cz - getChunkCoord(player.position.z);
        if ((fdx * fdx + fdz * fdz) <= (fluidActR * fluidActR)) {
            FluidEngine.onChunkLoaded(cx, cz, loadedVoxels);
        }
    }

    // 対向する欠損ビットを持つ隣接チャンクのみライト＋メッシュ再構築キューへ登録
    checkNeighborUpdate(cx + 1, cz, NEIGHBOR_BIT_NX);
    checkNeighborUpdate(cx - 1, cz, NEIGHBOR_BIT_PX);
    checkNeighborUpdate(cx, cz + 1, NEIGHBOR_BIT_NZ);
    checkNeighborUpdate(cx, cz - 1, NEIGHBOR_BIT_PZ);

    if (needsBorderSync) {
        pendingChunkUpdates.add(key);
    }
}

function processChunkQueue(isInitialBoost = false, isUnderLoad = false, isHighRefresh = false) {
    if (chunkQueue.length === 0 && priorityBuildQueue.length === 0 && MeshWorkerPool.readyCount === 0) return 0;

    const underLoad = !isInitialBoost && !!isUnderLoad;
    const highHz = !isInitialBoost && !!isHighRefresh;
    const MAX_COMMITS_PER_FRAME = isInitialBoost ? 8 : (underLoad ? 1 : (highHz ? 2 : (CHUNK_VISIBLE_DISTANCE >= 12 ? 6 : 4)));
    const COMMIT_TIME_BUDGET = isInitialBoost ? 12.0 : (highHz ? (underLoad ? 0.8 : 1.8) : (underLoad ? 1.5 : 4.5));
    const TOTAL_TIME_BUDGET = isInitialBoost ? 14.0 : (highHz ? (underLoad ? 1.2 : 2.6) : (underLoad ? 2.2 : 6.0));
    const MAX_DISPATCH_LOOPS = isInitialBoost ? 12 : (highHz ? (underLoad ? 8 : 28) : (underLoad ? 16 : 64));
    const startTime = performance.now();
    let commitsProcessed = 0;
    let dispatchLoops = 0;
    let syncFallbackCount = 0;
    let workerDispatches = 0;
    let decoDispatches = 0;
    let lightDispatches = 0;
    let meshDispatches = 0;
    const MAX_WORKER_DISPATCH_PER_FRAME = underLoad ? (highHz ? 4 : 6) : (highHz ? 12 : 24);
    const MAX_DECO_DISPATCH_PER_FRAME = underLoad ? (highHz ? 2 : 3) : (highHz ? 6 : 12);
    const MAX_LIGHT_DISPATCH_PER_FRAME = underLoad ? (highHz ? 2 : 3) : (highHz ? 8 : 16);
    const MAX_MESH_DISPATCH_PER_FRAME = underLoad ? (highHz ? 2 : 3) : (highHz ? 8 : 16);

    const pCx = getChunkCoord(player.position.x);
    const pCz = getChunkCoord(player.position.z);
    const lookX = -Math.sin(yaw);
    const lookZ = -Math.cos(yaw);
    const nearWaitR2 = FAR_MERGE_CHUNK_RADIUS * FAR_MERGE_CHUNK_RADIUS;

    const useWorker = !isInitialBoost && TerrainWorkerPool.isAvailable();
    const useDecoWorker = !isInitialBoost && DecorationWorkerPool.isAvailable();
    const useLightWorker = !isInitialBoost && LightWorkerPool.isAvailable();
    const useMeshWorker = !isInitialBoost && MeshWorkerPool.isAvailable();

    // 1. MeshWorker で計算完了済みのチャンク（新規＆非同期再構築）を視線前方優先で GPU 登録
    while (
        MeshWorkerPool.readyCount > 0 &&
        commitsProcessed < MAX_COMMITS_PER_FRAME &&
        (performance.now() - startTime) < COMMIT_TIME_BUDGET
    ) {
        const res = MeshWorkerPool.shiftReady(pCx, pCz, lookX, lookZ);
        if (!res) break;
        const { key, cx, cz } = res;
        if (res.editVer !== (chunkEditVersions.get(key) || 0)) continue;
        if (res.smoothLighting !== undefined && !!res.smoothLighting !== smoothLightingEnabled) {
            if (loadedChunks.has(key)) pendingChunkUpdates.add(key);
            else if (isChunkWithinRenderDistance(cx, cz, pCx, pCz)) enqueueChunkForBuild(key);
            continue;
        }

        const isRebuild = !!res.isRebuild;
        const oldChunk = loadedChunks.get(key);
        if (isRebuild) {
            if (!oldChunk || !isChunkWithinUnloadDistance(cx, cz, pCx, pCz)) continue;
        } else {
            if (oldChunk || !isChunkWithinRenderDistance(cx, cz, pCx, pCz)) continue;
        }

        const vData = getOrHydrateLoadedVoxelData(key);
        const lMap = LightingEngine.getOrHydrateLightMap(key);
        if (!vData || !lMap) continue;

        const dcx = cx - pCx;
        const dcz = cz - pCz;
        const mergeFar = (res.mergeFar !== undefined)
            ? !!res.mergeFar
            : ((dcx * dcx + dcz * dcz) > nearWaitR2);
        const assembled = ChunkMesher.assembleChunkFromWorkerResult(cx, cz, vData, lMap, res, false, mergeFar, true);
        if (assembled && assembled.container) {
            assembled.container.userData.fastLeaves = !!res.fastLeaves;
            assembled.container.userData.skipPlants = !!res.skipPlants;
            assembled.container.userData.skipFarAO = !!res.skipFarAO;
            assembled.container.userData.smoothLighting = (res.smoothLighting !== false);
            assembled.container.userData.plantLod = res.plantLod | 0;
            const dirtyInfo = ChunkSaveManager.chunkUpdateInfo.get(key);
            const wasDirty = !!(dirtyInfo && dirtyInfo.needsRebuild);
            const needsSync = assembled.needsBorderSync || wasDirty;
            // 未反映の越境変更がある場合は LightWorker 側の再計算トリガー用に needsRebuild を保持する
            if (dirtyInfo && !wasDirty) dirtyInfo.needsRebuild = false;
            if (isRebuild) {
                replaceLoadedChunkMesh(key, assembled.container, oldChunk, needsSync);
            } else {
                commitLoadedChunkMesh(cx, cz, key, assembled.container, needsSync);
            }
        }
        commitsProcessed++;
    }

    // 2. 新規チャンクの 3x3 Features → Snow → Light → Mesh 段階パイプライン（Step 1 と独立駆動）
    ensureChunkQueueSorted(pCx, pCz, lookX, lookZ);
    while (
        (chunkQueue.length > 0 || priorityBuildQueue.length > 0) &&
        dispatchLoops < MAX_DISPATCH_LOOPS &&
        (performance.now() - startTime) < TOTAL_TIME_BUDGET
    ) {
        dispatchLoops++;
        const key = popNearestQueuedChunk(pCx, pCz, lookX, lookZ);
        if (key === undefined) continue;

        decodeChunkKey(key, _sharedChunkCoord);
        const cx = _sharedChunkCoord.cx;
        const cz = _sharedChunkCoord.cz;

        if (!isChunkWithinRenderDistance(cx, cz, pCx, pCz)) continue;
        if (
            loadedChunks.has(key) ||
            DecorationWorkerPool.isPending(key) ||
            LightWorkerPool.isPending(key) ||
            MeshWorkerPool.isPending(key)
        ) continue;

        // 2-A. 周囲 3x3 の Features（木・草花・池・ダンジョン）＋積雪をバックグラウンド Worker へ委譲
        if (!isInitialBoost && !ChunkSaveManager.decoratedChunks.has(key)) {
            let waitingBase = false;
            let hitTimeBudget = false;
            let hitDispatchCap = false;
            for (let dx = -1; dx <= 1; dx++) {
                for (let dz = -1; dz <= 1; dz++) {
                    const ncx = cx + dx;
                    const ncz = cz + dz;
                    const nKey = encodeChunkKey(ncx, ncz);
                    if (ChunkSaveManager.featuresAppliedChunks.has(nKey)) continue;

                    if (useWorker && !TerrainWorkerPool.isAreaBaseReady(ncx, ncz)) {
                        if (workerDispatches < MAX_WORKER_DISPATCH_PER_FRAME) {
                            TerrainWorkerPool.request(ncx, ncz);
                            workerDispatches++;
                        } else {
                            hitDispatchCap = true;
                        }
                        waitingBase = true;
                        if (hitDispatchCap) break;
                        continue;
                    }

                    if (!useDecoWorker) {
                        ChunkSaveManager.applyFeaturesOnly(ncx, ncz);
                        if ((performance.now() - startTime) >= TOTAL_TIME_BUDGET) {
                            hitTimeBudget = true;
                            break;
                        }
                    }
                }
                if (hitTimeBudget || hitDispatchCap) break;
            }

            if (waitingBase || hitTimeBudget || hitDispatchCap) {
                if (hitTimeBudget || hitDispatchCap || TerrainWorkerPool.pendingCount >= 120) {
                    _deferredMeshKeys.push(key);
                }
                if (hitTimeBudget) break;
                continue;
            }

            if (useDecoWorker) {
                if (decoDispatches >= MAX_DECO_DISPATCH_PER_FRAME || !DecorationWorkerPool.hasCapacity()) {
                    _deferredMeshKeys.push(key);
                    continue;
                }
                // 事前生成・セーブ読込済みチャンクが 5x5 内にある場合は未同期分のみ Worker へ 1 回共有
                for (let sx = -2; sx <= 2; sx++) {
                    for (let sz = -2; sz <= 2; sz++) {
                        const scx = cx + sx;
                        const scz = cz + sz;
                        const sKey = encodeChunkKey(scx, scz);
                        if (DecorationWorkerPool.hasBase(sKey)) continue;
                        const sData = ChunkSaveManager.modifiedChunks.get(sKey);
                        if (sData) {
                            DecorationWorkerPool.syncFromMain(
                                scx, scz, sKey, sData,
                                ChunkSaveManager.playerModifiedKeys.has(sKey),
                                ChunkSaveManager.featuresAppliedChunks.has(sKey),
                                ChunkSaveManager.decoratedChunks.has(sKey)
                            );
                        } else {
                            const wb = ChunkSaveManager.workerBaseCache.get(sKey);
                            if (wb) {
                                ChunkSaveManager.workerBaseCache.delete(sKey);
                                const b24 = ChunkSaveManager.workerBiomeAreaCache.get(sKey);
                                DecorationWorkerPool.ingestBase(scx, scz, sKey, wb.buffer, b24 ? new Uint8Array(b24).buffer : null, isSparseVoxelArray(wb));
                            }
                        }
                    }
                }
                if (DecorationWorkerPool.request(cx, cz)) {
                    decoDispatches++;
                    continue;
                }
                _deferredMeshKeys.push(key);
                continue;
            }

            ChunkSaveManager.applySnowLayer(cx, cz);
        }

        // 2-B. 確定済みチャンクの初期ライト計算を Web Worker へ委譲（疎ライト残存時は即復元して再利用）
        if (!isInitialBoost && !LightingEngine.getOrHydrateLightMap(key)) {
            if (useLightWorker && (lightDispatches >= MAX_LIGHT_DISPATCH_PER_FRAME || !LightWorkerPool.hasCapacity())) {
                _deferredMeshKeys.push(key);
                continue;
            }
            const vData = ChunkSaveManager.modifiedChunks.get(key) || ChunkSaveManager.captureBaseChunkData(cx, cz);
            if (vData) {
                if (useLightWorker) {
                    if (LightWorkerPool.request(cx, cz, vData)) {
                        lightDispatches++;
                        continue;
                    }
                    if (LightWorkerPool.isPending(key)) continue;
                    _deferredMeshKeys.push(key);
                    continue;
                }
                generateChunkLightMap(key, vData);
            }
            _deferredMeshKeys.push(key);
            continue;
        }

        // 2-C. メッシュ構築を MeshWorkerPool へ委譲（近景のみ隣接ライト待ち・遠景は即描画して後から境界同期）
        if (useMeshWorker) {
            if (meshDispatches >= MAX_MESH_DISPATCH_PER_FRAME || !MeshWorkerPool.hasCapacity()) {
                _deferredMeshKeys.push(key);
                continue;
            }
            const dcxM = cx - pCx;
            const dczM = cz - pCz;
            const isNearChunk = (dcxM * dcxM + dczM * dczM) <= nearWaitR2;
            const hasMoreWork = (
                chunkQueue.length > 0 ||
                priorityBuildQueue.length > 0 ||
                TerrainWorkerPool.pendingCount > 0 ||
                DecorationWorkerPool.pendingCount > 0 ||
                LightWorkerPool.pendingCount > 0
            );
            if (isNearChunk && hasMoreWork) {
                let waitNeighbor = false;
                for (let ni = 0; ni < 4; ni++) {
                    const ncx = cx + _CONN_DX[ni];
                    const ncz = cz + _CONN_DZ[ni];
                    if (!isChunkWithinRenderDistance(ncx, ncz, pCx, pCz)) continue;
                    const nKey = encodeChunkKey(ncx, ncz);
                    if (!chunkLightCache.has(nKey) || LightWorkerPool.isPending(nKey)) {
                        waitNeighbor = true;
                        if (!loadedChunks.has(nKey) && !LightWorkerPool.isPending(nKey) && !MeshWorkerPool.isPending(nKey)) {
                            enqueueChunkForBuild(nKey);
                        }
                    }
                }
                if (waitNeighbor) {
                    waitingNeighborLightSet.add(key);
                    continue;
                }
            }
            const vData = ChunkSaveManager.modifiedChunks.get(key) || ChunkSaveManager.captureBaseChunkData(cx, cz);
            const lMap = chunkLightCache.get(key) || generateChunkLightMap(key, vData);
            if (vData && lMap) {
                if (MeshWorkerPool.request(cx, cz, vData, lMap)) {
                    meshDispatches++;
                    continue;
                }
                _deferredMeshKeys.push(key);
                continue;
            }
        }

        if (syncFallbackCount >= MAX_COMMITS_PER_FRAME) {
            _deferredMeshKeys.push(key);
            break;
        }
        const mesh = generateChunkMeshMultiTexture(cx, cz, false, false);
        if (!mesh) {
            syncFallbackCount++;
            continue;
        }

        commitLoadedChunkMesh(cx, cz, key, mesh, false);
        syncFallbackCount++;
    }

    if (_deferredMeshKeys.length > 0) {
        for (let i = 0; i < _deferredMeshKeys.length; i++) {
            enqueueChunkForBuild(_deferredMeshKeys[i]);
        }
        _deferredMeshKeys.length = 0;
    }
    if (
        waitingNeighborLightSet.size > 0 &&
        chunkQueue.length === 0 &&
        priorityBuildQueue.length === 0 &&
        TerrainWorkerPool.pendingCount === 0 &&
        DecorationWorkerPool.pendingCount === 0 &&
        LightWorkerPool.pendingCount === 0
    ) {
        for (const wKey of waitingNeighborLightSet) {
            waitingNeighborLightSet.delete(wKey);
            decodeChunkKey(wKey, _sharedChunkCoord);
            if (isChunkWithinRenderDistance(_sharedChunkCoord.cx, _sharedChunkCoord.cz, pCx, pCz)) {
                enqueueChunkForBuild(wKey);
            }
        }
    }
    return commitsProcessed + syncFallbackCount;
}

function checkNeighborUpdate(ncx, ncz, oppositeBit) {
    const nKey = encodeChunkKey(ncx, ncz);
    const neighborMesh = loadedChunks.get(nKey);
    if (!neighborMesh) return;

    const mask = neighborMesh.userData.missingNeighborMask | 0;
    if ((mask & oppositeBit) !== 0) {
        neighborMesh.userData.missingNeighborMask = mask & ~oppositeBit;
        if (!MeshWorkerPool.isPending(nKey)) {
            pendingChunkUpdates.add(nKey);
        }
    }
}

// 全ブロックマテリアルが SHARED_SKY_UNIFORM を共有するため、昼夜＆天候暗化を一貫維持する
function syncSingleChunkSkyLight(mesh) {
    if (!mesh) return;
    SHARED_SKY_UNIFORM.value = SkySystem.getCurrentSkyLightFactor(gameTime);
}

function updateGlobalSkyLight(time = gameTime) {
    SHARED_SKY_UNIFORM.value = SkySystem.getCurrentSkyLightFactor(time);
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
    const maxDispatch = useMeshWorker ? 8 : 1;
    const pCx = getChunkCoord(player.position.x);
    const pCz = getChunkCoord(player.position.z);
    let processed = 0;

    while (processed < maxDispatch && pendingChunkUpdates.size > 0 && (performance.now() - startTime) <= FRAME_BUDGET) {
        let bestKey = undefined;
        let bestD2 = Infinity;

        for (const key of pendingChunkUpdates) {
            if (!loadedChunks.has(key)) {
                pendingChunkUpdates.delete(key);
                continue;
            }
            if (LightWorkerPool.isPending(key) || MeshWorkerPool.isPending(key)) {
                continue;
            }
            decodeChunkKey(key, _pendingCoordTmp);
            const dx = _pendingCoordTmp.cx - pCx;
            const dz = _pendingCoordTmp.cz - pCz;
            const d2 = dx * dx + dz * dz;
            if (d2 < bestD2) {
                bestD2 = d2;
                bestKey = key;
            }
        }

        if (bestKey === undefined) break;

        decodeChunkKey(bestKey, _pendingCoordTmp);
        const cx = _pendingCoordTmp.cx;
        const cz = _pendingCoordTmp.cz;

        const voxelData = getOrHydrateLoadedVoxelData(bestKey);
        if (!voxelData) {
            pendingChunkUpdates.delete(bestKey);
            continue;
        }

        let existingLight = LightingEngine.getOrHydrateLightMap(bestKey);
        // 越境デコレーション等でライト再計算待ちのチャンクは LightWorkerPool へ非同期投入
        const dirtyInfo = ChunkSaveManager.chunkUpdateInfo.get(bestKey);
        if (useLightWorker && (!existingLight || (dirtyInfo && dirtyInfo.needsRebuild))) {
            if (LightWorkerPool.request(cx, cz, voxelData, true)) {
                if (dirtyInfo) dirtyInfo.needsRebuild = false;
                pendingChunkUpdates.delete(bestKey);
                processed++;
                continue;
            }
            // LightWorkerPool 満杯時はキューへ残して次フレームへ持ち越し
            break;
        }

        if (!existingLight) {
            existingLight = generateChunkLightMap(bestKey, voxelData);
        } else {
            syncBorderLightFromNeighbors(bestKey, voxelData);
        }

        if (useMeshWorker) {
            const lightMap = existingLight || LightingEngine.getOrHydrateLightMap(bestKey);
            if (lightMap && MeshWorkerPool.request(cx, cz, voxelData, lightMap, true)) {
                pendingChunkUpdates.delete(bestKey);
                processed++;
                continue;
            }
            // MeshWorkerPool 満杯時はキューへ残して次フレームへ持ち越し
            break;
        }

        pendingChunkUpdates.delete(bestKey);
        refreshChunkAt(cx, cz);
        processed++;
        break;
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
    FarRegionBatcher.removeChunk(hashKey);
    OcclusionCuller.notifyChunkRemoved(mesh);
    pendingChunkUpdates.delete(hashKey);
    chunkUpdateLookup.delete(hashKey);
    chunkUpdateMasks.delete(hashKey);
    _chunkVisDirtyMasks.delete(hashKey);
    chunkUnloadLookup.delete(hashKey);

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
function processChunkUnloadQueue(budgetMs = 2.0) {
    if (chunkUnloadQueue.length === 0) return;

    const MAX_UNLOADS_PER_FRAME = chunkUnloadQueue.length > 64 ? 24 : 6;
    const UNLOAD_TIME_BUDGET = budgetMs;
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
let _lastEvictCx = 0x7FFFFFFF;
let _lastEvictCz = 0x7FFFFFFF;
let _lastEvictRD = -1;
let _lastEvictTotalCacheSize = -1;
let _evictAllClean = false;

function canDehydrateLoadedChunk(key, cx, cz) {
    const mesh = loadedChunks.get(key);
    if (!mesh || (mesh.userData.missingNeighborMask | 0) !== 0) return false;
    if (pendingChunkUpdates.has(key) || chunkUpdateLookup.has(key)) return false;
    const dInfo = ChunkSaveManager.chunkUpdateInfo.get(key);
    if (dInfo && dInfo.needsRebuild) return false;

    const k1 = encodeChunkKey(cx + 1, cz);
    const k2 = encodeChunkKey(cx - 1, cz);
    const k3 = encodeChunkKey(cx, cz + 1);
    const k4 = encodeChunkKey(cx, cz - 1);
    if (!loadedChunks.has(k1) || !loadedChunks.has(k2) || !loadedChunks.has(k3) || !loadedChunks.has(k4)) {
        return false;
    }
    if (
        LightWorkerPool.isPending(k1) || LightWorkerPool.isPending(k2) ||
        LightWorkerPool.isPending(k3) || LightWorkerPool.isPending(k4) ||
        MeshWorkerPool.isPending(k1) || MeshWorkerPool.isPending(k2) ||
        MeshWorkerPool.isPending(k3) || MeshWorkerPool.isPending(k4)
    ) {
        return false;
    }
    return true;
}

function getTotalChunkCacheCount() {
    return (
        loadedChunks.size +
        LightWorkerPool.pendingCount +
        MeshWorkerPool.pendingCount +
        chunkLightCache.size +
        LightingEngine.sparseLightArchive.size +
        ChunkSaveManager.modifiedChunks.size +
        ChunkSaveManager.sparseVoxelArchive.size +
        ChunkSaveManager.workerBaseCache.size +
        ChunkSaveManager.workerBiomeAreaCache.size +
        BiomeColorCache.size +
        DecorationWorkerPool.cachedBaseCount
    );
}

function purgeEvictedChunkMetadata(key, cx, cz) {
    ChunkSaveManager.featuresAppliedChunks.delete(key);
    ChunkSaveManager.decoratedChunks.delete(key);
    ChunkSaveManager.receivedFeaturesMasks.delete(key);
    ChunkSaveManager.overhangMasks.delete(key);
    ChunkSaveManager.chunkUpdateInfo.delete(key);
    chunkEditVersions.delete(key);
    _chunkVisDirtyMasks.delete(key);
    FluidEngine.onChunkEvicted(key);
    BlockEntityManager.evictNaturalInChunk(cx, cz);
}

const _evictedForDecoTmp = [];

function evictDistantChunkCaches(pCx, pCz, budgetMs = 1.5) {
    const totalCacheSize = getTotalChunkCacheCount();

    if (
        _evictAllClean &&
        pCx === _lastEvictCx &&
        pCz === _lastEvictCz &&
        CHUNK_VISIBLE_DISTANCE === _lastEvictRD &&
        totalCacheSize === _lastEvictTotalCacheSize
    ) {
        return false;
    }

    const startTime = performance.now();
    let hitBudget = false;
    const MAX_EVICT_PER_MAP = CHUNK_VISIBLE_DISTANCE >= 16 ? 64 : 24;
    // Hot層（シミュ範囲＋1チャンク余裕）はフラット高速維持、その外側のロード済み遠景は疎セクション圧縮
    const hotR = Math.max((simulationDistance | 0) + 1, 5);
    const hotR2 = hotR * hotR;

    // 1-A. ライトマップ(64KB/チャンク): ロード済み遠景は疎圧縮(約12KB)、アンロード済み遠方は早期解放
    const lightRetainR = Math.max(CHUNK_VISIBLE_DISTANCE + 2.5, 6.5);
    const lightRetainR2 = lightRetainR * lightRetainR;
    let evictedLight = 0;
    for (const key of chunkLightCache.keys()) {
        if (LightWorkerPool.isPending(key) || MeshWorkerPool.isPending(key)) continue;
        decodeChunkKey(key, _evictCoordTmp);
        const dx = _evictCoordTmp.cx - pCx;
        const dz = _evictCoordTmp.cz - pCz;
        const d2 = dx * dx + dz * dz;
        if (loadedChunks.has(key)) {
            if (d2 > hotR2 && canDehydrateLoadedChunk(key, _evictCoordTmp.cx, _evictCoordTmp.cz)) {
                LightingEngine.compressLightToSparse(key);
                evictedLight++;
                if ((performance.now() - startTime) >= budgetMs) {
                    hitBudget = true;
                    break;
                }
                if (evictedLight >= MAX_EVICT_PER_MAP) break;
            }
        } else if (d2 > lightRetainR2) {
            LightingEngine.deleteLight(key);
            if (++evictedLight >= MAX_EVICT_PER_MAP) break;
        }
    }

    // 1-B. アンロード済みかつ保持範囲外の疎ライトアーカイブを解放
    if (!hitBudget && LightingEngine.sparseLightArchive.size > 0 && evictedLight < MAX_EVICT_PER_MAP) {
        for (const key of LightingEngine.sparseLightArchive.keys()) {
            if (loadedChunks.has(key) || LightWorkerPool.isPending(key) || MeshWorkerPool.isPending(key)) continue;
            decodeChunkKey(key, _evictCoordTmp);
            const dx = _evictCoordTmp.cx - pCx;
            const dz = _evictCoordTmp.cz - pCz;
            if ((dx * dx + dz * dz) > lightRetainR2) {
                LightingEngine.sparseLightArchive.delete(key);
                if (++evictedLight >= MAX_EVICT_PER_MAP) break;
            }
        }
    }

    // 2-A. 未編集ボクセル(128KB/チャンク): ロード済み遠景＆アンロード済み保持範囲を疎セクション圧縮(約40KB)へ自動退避
    const archiveR = CHUNK_VISIBLE_DISTANCE + 3.0;
    const archiveR2 = archiveR * archiveR;
    let archivedVoxels = 0;
    _evictedForDecoTmp.length = 0;
    if (!hitBudget) {
        for (const [key, dataArray] of ChunkSaveManager.modifiedChunks.entries()) {
            if (ChunkSaveManager.playerModifiedKeys.has(key)) continue;
            if (DecorationWorkerPool.isPending(key) || LightWorkerPool.isPending(key) || MeshWorkerPool.isPending(key)) continue;
            decodeChunkKey(key, _evictCoordTmp);
            const dx = _evictCoordTmp.cx - pCx;
            const dz = _evictCoordTmp.cz - pCz;
            const d2 = dx * dx + dz * dz;

            if (loadedChunks.has(key)) {
                if (d2 > hotR2 && canDehydrateLoadedChunk(key, _evictCoordTmp.cx, _evictCoordTmp.cz)) {
                    ChunkSaveManager.sparseVoxelArchive.set(key, packSparseVoxels(dataArray));
                    ChunkSaveManager.modifiedChunks.delete(key);
                    invalidateVoxelReadCache(key);
                    archivedVoxels++;
                    if ((performance.now() - startTime) >= budgetMs) {
                        hitBudget = true;
                        break;
                    }
                    if (archivedVoxels >= MAX_EVICT_PER_MAP) break;
                }
            } else if (d2 > archiveR2) {
                let didPack = false;
                if (isChunkWithinDataRetainDistance(_evictCoordTmp.cx, _evictCoordTmp.cz, pCx, pCz)) {
                    ChunkSaveManager.sparseVoxelArchive.set(key, packSparseVoxels(dataArray));
                    didPack = true;
                } else {
                    purgeEvictedChunkMetadata(key, _evictCoordTmp.cx, _evictCoordTmp.cz);
                    _evictedForDecoTmp.push(key);
                }
                ChunkSaveManager.modifiedChunks.delete(key);
                invalidateVoxelReadCache(key);
                archivedVoxels++;
                if (didPack && (performance.now() - startTime) >= budgetMs) {
                    hitBudget = true;
                    break;
                }
                if (archivedVoxels >= MAX_EVICT_PER_MAP) break;
            }
        }
    }

    // 2-B. 保持範囲外に出たアンロード済み疎アーカイブチャンクを完全回収
    let evictedVoxels = archivedVoxels;
    if (!hitBudget && ChunkSaveManager.sparseVoxelArchive.size > 0) {
        let sparseEvicted = 0;
        for (const key of ChunkSaveManager.sparseVoxelArchive.keys()) {
            if (loadedChunks.has(key)) continue;
            decodeChunkKey(key, _evictCoordTmp);
            if (!isChunkWithinDataRetainDistance(_evictCoordTmp.cx, _evictCoordTmp.cz, pCx, pCz)) {
                ChunkSaveManager.sparseVoxelArchive.delete(key);
                purgeEvictedChunkMetadata(key, _evictCoordTmp.cx, _evictCoordTmp.cz);
                _evictedForDecoTmp.push(key);
                if (++sparseEvicted >= MAX_EVICT_PER_MAP) break;
            }
        }
        evictedVoxels += sparseEvicted;
    }
    if (_evictedForDecoTmp.length > 0) {
        DecorationWorkerPool.evictKeys(_evictedForDecoTmp.slice());
        _evictedForDecoTmp.length = 0;
    }

    // 4. 遠方の Worker 事前生成ベース地形キャッシュを回収
    let evictedWorkerBase = 0;
    if (!hitBudget) {
        for (const key of ChunkSaveManager.workerBaseCache.keys()) {
            decodeChunkKey(key, _evictCoordTmp);
            if (!isChunkWithinDataRetainDistance(_evictCoordTmp.cx, _evictCoordTmp.cz, pCx, pCz)) {
                ChunkSaveManager.workerBaseCache.delete(key);
                if (++evictedWorkerBase >= MAX_EVICT_PER_MAP) break;
            }
        }
    }

    // 4.5. 遠方の未消費 24x24 バイオーム配列キャッシュを回収
    let evictedWorkerBiomes = 0;
    if (!hitBudget) {
        for (const key of ChunkSaveManager.workerBiomeAreaCache.keys()) {
            decodeChunkKey(key, _evictCoordTmp);
            if (!isChunkWithinDataRetainDistance(_evictCoordTmp.cx, _evictCoordTmp.cz, pCx, pCz)) {
                ChunkSaveManager.workerBiomeAreaCache.delete(key);
                if (++evictedWorkerBiomes >= MAX_EVICT_PER_MAP) break;
            }
        }
    }

    // 5. 遠方のバイオーム色ブレンドキャッシュを回収
    const evictedBiomeColors = hitBudget
        ? 0
        : BiomeColorCache.evictDistant(pCx, pCz, loadedChunks, isChunkWithinDataRetainDistance, MAX_EVICT_PER_MAP);

    // 6. 遠方の DecorationWorker 内部ベース／装飾キャッシュを回収
    const evictedDeco = hitBudget
        ? 0
        : DecorationWorkerPool.evictDistant(pCx, pCz, isChunkWithinDataRetainDistance, MAX_EVICT_PER_MAP);

    const evictedAny = (evictedLight | evictedVoxels | evictedWorkerBase | evictedWorkerBiomes | evictedBiomeColors | evictedDeco) !== 0;
    _lastEvictCx = pCx;
    _lastEvictCz = pCz;
    _lastEvictRD = CHUNK_VISIBLE_DISTANCE;
    _lastEvictTotalCacheSize = getTotalChunkCacheCount();
    _evictAllClean = !evictedAny && !hitBudget;
    return hitBudget;
}

/* ======================================================
   【新・15段階 マイクラ準拠 ライティングエンジン】（./world/lighting_engine.js へ分離済）
   ====================================================== */
// ブロック編集1回あたりに影響を受けたチャンクキーごとの 16bit セクションマスクを集約する再利用Map
const _lightDirtySet = new Map();

function getOrHydrateLoadedVoxelData(key) {
    let vData = ChunkSaveManager.modifiedChunks.get(key);
    if (vData !== undefined) return vData;
    if (!loadedChunks.has(key)) return null;
    const archived = ChunkSaveManager.sparseVoxelArchive.get(key);
    if (archived === undefined) return null;
    ChunkSaveManager.sparseVoxelArchive.delete(key);
    vData = unpackSparseVoxels(archived);
    ChunkSaveManager.modifiedChunks.set(key, vData);
    invalidateVoxelReadCache(key);
    return vData;
}

// 読み込み済みチャンクからのみ参照（未ロードチャンクの同期生成を厳禁・疎退避中なら透過復元）
function _getLoadedVoxelData(cx, cz) {
    return getOrHydrateLoadedVoxelData(encodeChunkKey(cx, cz));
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

// ピストン移動中(B36)の座標を 0 (空気扱い) として返す安定参照（PP通知・葉距離計算等の誤読防止）
function _getWorldRawStable(wx, wy, wz) {
    if (wy < 0 || wy >= CHUNK_HEIGHT) return 0;
    if (PistonEngine.isCoordInTransit(wx, wy, wz)) return 0;
    return _getWorldRawLoaded(wx, wy, wz);
}

function _getWorldBlockIdStable(wx, wy, wz) {
    const raw = _getWorldRawStable(wx, wy, wz);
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
const _getWorldLightCell = LightingEngine.getWorldLightCell;
const updateLightAtBlockChange = LightingEngine.updateLightAtBlockChange;
const syncBorderLightFromNeighbors = LightingEngine.syncBorderLightFromNeighbors;
const generateChunkLightMap = LightingEngine.generateChunkLightMap;

export function sampleWorldLightColor(wx, wy, wz, out, shade = 0.85, fallbackVal = 1.0) {
    const cell = _getWorldLightCell(wx, wy, wz);
    if (cell < 0) {
        out.r = fallbackVal;
        out.g = fallbackVal;
        out.b = fallbackVal;
        return out;
    }
    const skyFactor = SHARED_SKY_UNIFORM.value;
    const gamma = SHARED_GAMMA_UNIFORM.value;
    const skyVal = LIGHT_LEVEL_FACTORS[(cell >> 4) & 15] * skyFactor;
    const blkVal = LIGHT_LEVEL_FACTORS[cell & 15];
    const skyTintR = 0.76 + (1.0 - 0.76) * skyFactor;
    const skyTintG = 0.84 + (1.0 - 0.84) * skyFactor;
    out.r = applyJavaGamma(Math.max(skyTintR * skyVal, blkVal), gamma) * shade;
    out.g = applyJavaGamma(Math.max(skyTintG * skyVal, 0.93 * blkVal), gamma) * shade;
    out.b = applyJavaGamma(Math.max(skyVal, 0.82 * blkVal), gamma) * shade;
    return out;
}

// =======================================================
// 【チャンクメッシャー】（./world/chunk_mesher.js へ分離済）
// =======================================================
// 実行時に registerCustomBlock で追加された新ブロックを先頭定義の全高速配列＆名称表へ自動同期
onBlockRegistered((key, cfg) => {
    _syncBlockFastEntry(cfg.id, cfg);
    LightingEngine.invalidateOpticalTables();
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
    getChunkVoxelData: (key) => getOrHydrateLoadedVoxelData(key),
    getLoadedVoxelData: (key) => getOrHydrateLoadedVoxelData(key),
    isChunkDecorated: (key) => ChunkSaveManager.decoratedChunks.has(key),
    captureBaseChunkData: (cx, cz) => ChunkSaveManager.captureBaseChunkData(cx, cz),
    getLightMap: (key) => LightingEngine.getOrHydrateLightMap(key),
    generateChunkLightMap,
    getWireConnectionMask: (x, y, z, getRawFn) => RedstoneEngine.getWireConnectionMask(x, y, z, getRawFn),
    getFireConnectionMask: (x, y, z, getRawFn) => FlameEngine.getFireConnectionMask(x, y, z, getRawFn),
    hasActiveBlockAnimations: () => PistonAnimator.hasActiveAnimations() || ChestAnimator.hasActiveAnimations(),
    isCoordHiddenByAnimation: (wx, wy, wz) => PistonAnimator.isCoordHidden(wx, wy, wz) || ChestAnimator.isCoordHidden(wx, wy, wz),
    isSmoothLightingEnabled: () => smoothLightingEnabled,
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

const FarRegionBatcher = createFarRegionBatcher({
    scene,
    BEDROCK_LEVEL,
    CHUNK_SIZE,
    CHUNK_HEIGHT,
    regionShift: 2, // 4x4 チャンク (64x64ブロック) を 1 リージョンへ統合
    getWorkerMaterialById: (matId) => ChunkMesher.getWorkerMaterialById(matId)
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
    DecorationWorkerPool.updateCenter(pCx, pCz, CHUNK_VISIBLE_DISTANCE);
    LightWorkerPool.updateCenter(pCx, pCz, CHUNK_VISIBLE_DISTANCE);
    MeshWorkerPool.updateCenter(pCx, pCz, CHUNK_VISIBLE_DISTANCE);

    // 1. 事前距離ソート済みの offsets から未ロードチャンクのみを直接再構築
    chunkQueue.length = 0;
    priorityBuildQueue.length = 0;
    chunkQueueSet.clear();
    waitingNeighborLightSet.clear();
    invalidateChunkQueueSort();
    const cands = offsets;
    for (let i = 0, len = cands.length; i < len; i++) {
        const offset = cands[i];
        const cx = pCx + offset.dx;
        const cz = pCz + offset.dz;
        const hashKey = encodeChunkKey(cx, cz);

        if (
            !loadedChunks.has(hashKey) &&
            !DecorationWorkerPool.isPending(hashKey) &&
            !LightWorkerPool.isPending(hashKey) &&
            !MeshWorkerPool.isPending(hashKey)
        ) {
            chunkQueueSet.add(hashKey);
            chunkQueue.push(hashKey);
        }
    }

    // 2. ヒステリシス外のアンロード予約 ＋ 距離に応じた近景一括復帰＆遠方再結合
    const unmergeR2 = FAR_UNMERGE_CHUNK_RADIUS * FAR_UNMERGE_CHUNK_RADIUS;
    const demoteFarR = FAR_MERGE_CHUNK_RADIUS + 2; // 半径5チャンク(80m)超へ離れたチャンクのみ再結合
    const demoteFarR2 = demoteFarR * demoteFarR;
    for (const [hashKey, chunkObj] of loadedChunks.entries()) {
        decodeChunkKey(hashKey, _sharedChunkCoord);
        if (!isChunkWithinUnloadDistance(_sharedChunkCoord.cx, _sharedChunkCoord.cz, pCx, pCz)) {
            if (!chunkUnloadLookup.has(hashKey)) {
                chunkUnloadLookup.add(hashKey);
                chunkUnloadQueue.push(hashKey);
            }
        } else if (chunkObj) {
            const dcx = _sharedChunkCoord.cx - pCx;
            const dcz = _sharedChunkCoord.cz - pCz;
            const d2 = dcx * dcx + dcz * dcz;
            const curPlantLod = chunkObj.userData.plantLod | 0;
            const needRestoreAO = smoothLightingEnabled && !!chunkObj.userData.skipFarAO;
            if ((chunkObj.userData.mergedFar || chunkObj.userData.fastLeaves || chunkObj.userData.skipPlants || needRestoreAO || curPlantLod > 0) && d2 <= unmergeR2) {
                pendingChunkUpdates.add(hashKey);
            } else if ((curPlantLod >= 2 || needRestoreAO) && d2 <= 25) {
                pendingChunkUpdates.add(hashKey);
            } else if (!chunkObj.userData.mergedFar && d2 > demoteFarR2) {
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

    // 3. 光源変化が及んだ3x3隣接チャンクは即時反映して境界の1フレーム遅延を解消し、それ以遠のみ次フレームへ分散
    if (dirtyLightChunks && dirtyLightChunks.size > 0) {
        if (dirtyLightChunks instanceof Map) {
            for (const [dKey, dMask] of dirtyLightChunks.entries()) {
                if (!loadedChunks.has(dKey)) continue;
                const remMask = dMask & ~(_refreshedMaskTmp.get(dKey) || 0);
                if (remMask === 0) continue;
                decodeChunkKey(dKey, _dirtyLightCoordTmp);
                const isAdjChunk = Math.abs(_dirtyLightCoordTmp.cx - cx) <= 1 && Math.abs(_dirtyLightCoordTmp.cz - cz) <= 1;
                if (forceImmediate || isAdjChunk) {
                    refreshChunkSections(_dirtyLightCoordTmp.cx, _dirtyLightCoordTmp.cz, remMask);
                } else {
                    requestChunkUpdateMaskByKey(dKey, remMask);
                }
                _refreshedMaskTmp.set(dKey, (_refreshedMaskTmp.get(dKey) || 0) | remMask);
            }
        } else {
            for (const dKey of dirtyLightChunks) {
                if (_refreshedMaskTmp.has(dKey) || !loadedChunks.has(dKey)) continue;
                decodeChunkKey(dKey, _dirtyLightCoordTmp);
                const isAdjChunk = Math.abs(_dirtyLightCoordTmp.cx - cx) <= 1 && Math.abs(_dirtyLightCoordTmp.cz - cz) <= 1;
                if (forceImmediate || isAdjChunk) refreshChunkAt(_dirtyLightCoordTmp.cx, _dirtyLightCoordTmp.cz);
                else requestChunkUpdate(_dirtyLightCoordTmp.cx, _dirtyLightCoordTmp.cz);
                _refreshedMaskTmp.set(dKey, 0xFFFF);
            }
        }
    }
}

// 投げ捨て・アイテム回収用の再利用カメラ方向ベクトル（ゼロGC）
const _workVec3_CamDir = new THREE.Vector3();

// Java Edition NeighborUpdater.UPDATE_ORDER 完全準拠: WEST(-X), EAST(+X), DOWN(-Y), UP(+Y), NORTH(-Z), SOUTH(+Z)
const _NEIGHBOR_6_DX = [-1, 1, 0, 0, 0, 0];
const _NEIGHBOR_6_DY = [0, 0, -1, 1, 0, 0];
const _NEIGHBOR_6_DZ = [0, 0, 0, 0, -1, 1];
const _CASCADE_MAX_NODES = 64;
const _cascadeQueueX = new Int32Array(_CASCADE_MAX_NODES);
const _cascadeQueueY = new Int32Array(_CASCADE_MAX_NODES);
const _cascadeQueueZ = new Int32Array(_CASCADE_MAX_NODES);
const _cascadeVisited = new Set();
const _EMPTY_EXTRA_COORDS = Object.freeze([]);
const _particleCenterTmp = new THREE.Vector3();

function _getBlockIdForPlacement(wx, wy, wz) {
    if (PistonEngine.isCoordMovingBlock(wx, wy, wz)) return BLOCK_TYPES.SKY;
    return getVoxelAtWorld(wx, wy, wz, false);
}

function _getRawForPlacement(wx, wy, wz) {
    if (PistonEngine.isCoordMovingBlock(wx, wy, wz)) return BLOCK_TYPES.SKY;
    return getVoxelAtWorld(wx, wy, wz, true);
}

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

// ======================================================
// 【統一ブロックアップデート基盤】(Minecraft Java Edition NC / PP Update 準拠)
// ======================================================
const MAX_BLOCK_UPDATE_DEPTH = 64;
let _blockUpdateDepth = 0;

const B36_PP_MARKER = 0x10000;

function _scheduleRedstoneTickAt(wx, wy, wz, delay, type = "redstone_device", priority = 0, payload = 0) {
    TickScheduler.schedule(wx, wy, wz, delay, type, priority, payload);
}

function _notifyRedstoneAt(wx, wy, wz, prevRaw = 0) {
    RedstoneEngine.onBlockChanged(wx, wy, wz, prevRaw);
}

function _ppHasScheduled(type = "redstone_device") {
    return typeof TickScheduler.hasScheduled === "function"
        && TickScheduler.hasScheduled(_ppUpdateCtx.x, _ppUpdateCtx.y, _ppUpdateCtx.z, type);
}

function _ppScheduleTick(delay, type = "redstone_device", priority = 0, payload = 0) {
    TickScheduler.schedule(_ppUpdateCtx.x, _ppUpdateCtx.y, _ppUpdateCtx.z, delay, type, priority, payload);
}

function _ncScheduleTick(delay, type = "redstone_device", priority = -1, payload = 0) {
    TickScheduler.schedule(_ncUpdateCtx.x, _ncUpdateCtx.y, _ncUpdateCtx.z, delay, type, priority, payload);
}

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
    getRaw: _getWorldRawStable,
    getBlockId: _getWorldBlockIdStable,
    setBlock: setWorldBlock,
    hasScheduled: _ppHasScheduled,
    scheduleTick: _ppScheduleTick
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
    setBlock: setWorldBlock,
    notifyBlock: notifyWorldBlockChanged,
    scheduleTick: _ncScheduleTick
};

// ブロック変化により接続形(none/side/up)が変わり得る周囲ワイヤーの相対座標（真下1 + 水平4 + 段差上下8 = 13点）
const _WIRE_SHAPE_AFFECTED_DX = [0, -1, 1, 0, 0, -1, 1, 0, 0, -1, 1, 0, 0];
const _WIRE_SHAPE_AFFECTED_DY = [-1, 0, 0, 0, 0, -1, -1, -1, -1, 1, 1, 1, 1];
const _WIRE_SHAPE_AFFECTED_DZ = [0, 0, 0, -1, 1, 0, 0, -1, 1, 0, 0, -1, 1];

let _wireMaskOvX = 0;
let _wireMaskOvY = -1;
let _wireMaskOvZ = 0;
let _wireMaskOvRaw = 0;

function _getRawForWireMaskDiff(qx, qy, qz) {
    if (qx === _wireMaskOvX && qy === _wireMaskOvY && qz === _wireMaskOvZ) {
        return _wireMaskOvRaw;
    }
    const r = _getWorldRawStable(qx, qy, qz);
    return r < 0 ? 0 : r;
}

/**
 * PP アップデート（Post-Placement / BlockState 変化通知）
 * (fx, fy, fz) の BlockState が oldRaw -> newRaw へ変わったことを周囲6隣接へ通知する（オブザーバー等用）
 */
function notifyNeighborsPP(fx, fy, fz, oldRaw, newRaw, checkAdjacentWireShapes = true) {
    if (oldRaw === newRaw || _blockUpdateDepth >= MAX_BLOCK_UPDATE_DEPTH) return;
    _blockUpdateDepth++;
    try {
        for (let i = 0; i < 6; i++) {
            const nx = fx + _NEIGHBOR_6_DX[i];
            const ny = fy + _NEIGHBOR_6_DY[i];
            const nz = fz + _NEIGHBOR_6_DZ[i];
            if (ny < 0 || ny >= CHUNK_HEIGHT || PistonEngine.isCoordInTransit(nx, ny, nz)) continue;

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
            nCfg.onShapeUpdate(_ppUpdateCtx);
        }

        // 無通電ワイヤーの接続形(水平/段差上り/下り)変化を検出し、監視中のオブザーバーへ PP 更新を届ける
        const wireId = BLOCK_TYPES.REDSTONE_WIRE;
        if (checkAdjacentWireShapes && wireId) {
            const oldMasked = (oldRaw === B36_PP_MARKER) ? 0 : (oldRaw & 0xFFFF);
            const newMasked = (newRaw === B36_PP_MARKER) ? 0 : (newRaw & 0xFFFF);
            if (oldMasked !== newMasked) {
                const oldId = getRawBlockId(oldMasked);
                const newId = getRawBlockId(newMasked);
                // ワイヤー自身の電力値のみの変化では周辺ワイヤーの接続形は変わらないためスキップ
                if (!(oldId === wireId && newId === wireId)) {
                    for (let i = 0; i < 13; i++) {
                        const wx = fx + _WIRE_SHAPE_AFFECTED_DX[i];
                        const wy = fy + _WIRE_SHAPE_AFFECTED_DY[i];
                        const wz = fz + _WIRE_SHAPE_AFFECTED_DZ[i];
                        if (wy < 0 || wy >= CHUNK_HEIGHT || PistonEngine.isCoordInTransit(wx, wy, wz)) continue;

                        const wRaw = _getWorldRawLoaded(wx, wy, wz);
                        if (wRaw <= 0 || getRawBlockId(wRaw) !== wireId) continue;

                        _wireMaskOvX = fx;
                        _wireMaskOvY = fy;
                        _wireMaskOvZ = fz;
                        _wireMaskOvRaw = oldMasked;
                        const oldMask = RedstoneEngine.getWireConnectionMask(wx, wy, wz, _getRawForWireMaskDiff);

                        _wireMaskOvRaw = newMasked;
                        const newMask = RedstoneEngine.getWireConnectionMask(wx, wy, wz, _getRawForWireMaskDiff);
                        _wireMaskOvY = -1;

                        if (oldMask !== newMask) {
                            requestBlockSectionUpdate(wx, wy, wz);
                            notifyNeighborsPP(
                                wx, wy, wz,
                                wRaw | (oldMask << 16),
                                wRaw | (newMask << 16),
                                false
                            );
                        }
                    }
                }
            }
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
            if (ny < 0 || ny >= CHUNK_HEIGHT || PistonEngine.isCoordInTransit(nx, ny, nz)) continue;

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
let _isClearingNetherPortal = false;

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
    EngineEvents.emit("blockChanged", { x: bx, y: by, z: bz, oldId, newId, oldRaw, newRaw: packed });

    // ネザーポータルが水・溶岩・他ブロックで上書きされたら連結ポータル全体を一括消去
    if (
        !_isClearingNetherPortal &&
        BLOCK_TYPES.NETHER_PORTAL &&
        oldId === BLOCK_TYPES.NETHER_PORTAL &&
        newId !== BLOCK_TYPES.NETHER_PORTAL
    ) {
        const oldAxis = getBlockStateProp(BLOCK_TYPES.NETHER_PORTAL, getRawLocalState(oldRaw), "axis") || "x";
        _isClearingNetherPortal = true;
        try {
            clearConnectedNetherPortal(bx, by, bz, oldAxis, _getWorldRawLoaded, setWorldBlock, BLOCK_TYPES, false);
        } finally {
            _isClearingNetherPortal = false;
        }
    }

    // Java Edition 1.10 BlockFire#onBlockAdded 準拠: 炎ブロック配置時に黒曜石枠があればゲート起動
    if (
        BLOCK_TYPES.FIRE &&
        newId === BLOCK_TYPES.FIRE &&
        currentDimension !== DIMENSION_IDS.THE_END &&
        tryLightNetherPortal(bx, by, bz, _getWorldRawLoaded, setWorldBlock, BLOCK_TYPES)
    ) {
        return true;
    }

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

    if (notifyNC) {
        dispatchNeighborUpdates(bx, by, bz, oldRaw, persist, notifyRedstone, notifyFluid);
    }

    return true;
}

function notifyExtraRailUpdatesNC(bx, by, bz, curRaw, oldRaw) {
    const curId = curRaw > 0 ? getRawBlockId(curRaw) : 0;
    const oldId = oldRaw > 0 ? getRawBlockId(oldRaw) : 0;
    const isSignalRail = (id) => (
        (BLOCK_TYPES.POWERED_RAIL && id === BLOCK_TYPES.POWERED_RAIL) ||
        (BLOCK_TYPES.ACTIVATOR_RAIL && id === BLOCK_TYPES.ACTIVATOR_RAIL)
    );
    const activeRaw = isSignalRail(curId) ? curRaw : (isSignalRail(oldId) ? oldRaw : 0);
    if (activeRaw <= 0) return;

    const activeId = getRawBlockId(activeRaw);
    if (by > 0) notifyNeighborsNC(bx, by - 1, bz);
    const shape = getBlockStateProp(activeId, getRawLocalState(activeRaw), "shape");
    if (by + 1 < CHUNK_HEIGHT && typeof shape === "string" && shape.startsWith("ascending_")) {
        notifyNeighborsNC(bx, by + 1, bz);
    }
}

function propagateBlockChange(tx, ty, tz, prevRaw, curRaw, notifyRedstone, notifyFluid) {
    if (notifyRedstone) RedstoneEngine.onBlockChanged(tx, ty, tz, prevRaw);
    notifyNeighborsNC(tx, ty, tz);
    notifyExtraRailUpdatesNC(tx, ty, tz, curRaw, prevRaw);
    if (notifyFluid) FluidEngine.onBlockChanged(tx, ty, tz);
    FlameEngine.onBlockChanged(tx, ty, tz);
    checkFallingBlocksNear(tx, ty, tz);
}

function dispatchNeighborUpdates(bx, by, bz, oldRaw, persist = true, notifyRedstone = true, notifyFluid = true) {
    if (_blockUpdateDepth >= MAX_BLOCK_UPDATE_DEPTH) return;
    _blockUpdateDepth++;
    try {
        const rawBeforeUpdate = _getWorldRawLoaded(bx, by, bz);
        const extraCoords = updateNeighborBlockStates(bx, by, bz, _cascadeLightDirtySet, persist);
        flushCascadeLightUpdates();

        const rawAfterUpdate = _getWorldRawLoaded(bx, by, bz);
        if (rawAfterUpdate !== rawBeforeUpdate) {
            requestBlockSectionUpdate(bx, by, bz);
            if (rawBeforeUpdate >= 0 && rawAfterUpdate >= 0) {
                notifyNeighborsPP(bx, by, bz, rawBeforeUpdate, rawAfterUpdate);
            }
        }

        propagateBlockChange(bx, by, bz, oldRaw, rawAfterUpdate, notifyRedstone, notifyFluid);

        for (let i = 0; i < extraCoords.length; i++) {
            const pos = extraCoords[i];
            const prevRaw = pos.oldRaw || 0;
            const curRaw = _getWorldRawLoaded(pos.x, pos.y, pos.z);
            TickScheduler.cancelAt(pos.x, pos.y, pos.z);
            if (curRaw >= 0 && curRaw !== prevRaw) {
                notifyNeighborsPP(pos.x, pos.y, pos.z, prevRaw, curRaw);
            }
            propagateBlockChange(pos.x, pos.y, pos.z, prevRaw, curRaw, notifyRedstone, notifyFluid);
            requestBlockSectionUpdate(pos.x, pos.y, pos.z);
        }
    } finally {
        _blockUpdateDepth--;
    }
}

/**
 * 自然現象（砂落下・溶岩延焼・天候積雪）専用のブロック書き換えラッパー
 * 未編集チャンクを playerModifiedKeys に汚染させず、木の境界切断と不要な自動セーブを防ぐ
 */
function setWorldBlockNatural(wx, wy, wz, newRaw, options = null) {
    const key = encodeChunkKey((wx | 0) >> 4, (wz | 0) >> 4);
    const alreadyEdited = ChunkSaveManager.playerModifiedKeys.has(key);
    if (options) {
        return setWorldBlock(wx, wy, wz, newRaw, { ...options, persist: alreadyEdited && options.persist !== false });
    }
    return setWorldBlock(wx, wy, wz, newRaw, { persist: alreadyEdited });
}

/**
 * ブロックの書き換えを一切行わず、PP / NC / 隣接同期 / レッドストーン / 流体通知のみを安全に発火する
 * （forcePP=true で 0gt AIR -> B36 遷移のオブザーバー検知にも対応）
 */
function notifyWorldBlockChanged(wx, wy, wz, oldRaw = 0, newRaw = null, forcePP = false) {
    const bx = wx | 0, by = wy | 0, bz = wz | 0;
    if (by < 0 || by >= CHUNK_HEIGHT) return;

    const currentRaw = (newRaw !== null && newRaw !== undefined)
        ? (newRaw & 0xFFFF)
        : _getWorldRawLoaded(bx, by, bz);
    if (currentRaw < 0) return;

    const prevMasked = (oldRaw === B36_PP_MARKER) ? B36_PP_MARKER : (oldRaw & 0xFFFF);
    if (forcePP || prevMasked !== currentRaw) {
        requestBlockSectionUpdate(bx, by, bz);
        notifyNeighborsPP(bx, by, bz, prevMasked, forcePP ? B36_PP_MARKER : currentRaw);
    }

    dispatchNeighborUpdates(bx, by, bz, oldRaw, true, true, true);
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

function updateNeighborBlockStates(originX, originY, originZ, outLightDirty = _lightDirtySet, persist = true) {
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

        if (PistonEngine.isCoordMovingBlock(wx, wy, wz)) continue;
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
                if (persist) {
                    const cx = wx >> 4;
                    const cz = wz >> 4;
                    ChunkSaveManager.setBlock(cx, cz, wx & 15, wy, wz & 15, packRawBlock(id, newMask));
                } else {
                    setBlockFromWorldTick(wx, wy, wz, packRawBlock(id, newMask), false, false);
                }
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
            if (persist) {
                ChunkSaveManager.setBlock(cx, cz, wx & 15, wy, wz & 15, BLOCK_TYPES.SKY);
                updateLightAtBlockChange(wx, wy, wz, raw, BLOCK_TYPES.SKY, outLightDirty);
            } else {
                setBlockFromWorldTick(wx, wy, wz, BLOCK_TYPES.SKY, false, false);
            }
            if (typeof cfg.onDestroy === "function") {
                cfg.onDestroy({
                    x: wx,
                    y: wy,
                    z: wz,
                    blockId: id,
                    state: meta,
                    isSurvival: PlayerData.data.gameMode === GAME_MODES.SURVIVAL,
                    withShears: false,
                    getRaw: _getRawForPlacement,
                    setBlock: setWorldBlock,
                    scheduleTick: _scheduleRedstoneTickAt,
                    notifyRedstone: _notifyRedstoneAt
                });
            }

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
                if (persist) {
                    ChunkSaveManager.setBlock(cx, cz, wx & 15, wy, wz & 15, nextRaw);
                    updateLightAtBlockChange(wx, wy, wz, raw, nextRaw, outLightDirty);
                } else {
                    setBlockFromWorldTick(wx, wy, wz, nextRaw, false, false);
                }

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

// 弓チャージ・食事＆満腹度自然回復・ベッド就寝＆リスポーン（core/player_survival_system.js へ分離）
const SurvivalSystem = createPlayerSurvivalSystem({
    chunkHeight: CHUNK_HEIGHT,
    blockTypes: BLOCK_TYPES,
    blockInteractRange: BLOCK_INTERACT_RANGE,
    ticksPerDay: TICKS_PER_DAY,
    seaLevel: SEA_LEVEL,
    spawnX,
    spawnZ,
    survivalMode: GAME_MODES.SURVIVAL,
    spectatorMode: GAME_MODES.SPECTATOR,
    blockConfigFastArray: _blockConfigFastArray,
    player,
    camera,
    setLookAngles: (nextYaw, nextPitch) => {
        yaw = nextYaw;
        pitch = Math.min(Math.max(nextPitch, -Math.PI / 2), Math.PI / 2);
    },
    getActiveBlockType: () => activeBlockType,
    getSneakActive: () => sneakActive,
    getIsPaused: () => isPaused,
    getIsInventoryOpen: () => isInventoryOpen,
    getIsContainerOpen: () => isContainerOpen,
    getIsEyeInWater: () => isEyeInWater,
    getGameTime: () => gameTime,
    setGameTime: (t) => { gameTime = t; },
    updateGlobalSkyLight,
    syncSkySystem: (t) => SkySystem.update(t),
    isThundering: () => WeatherSystem.isThundering(),
    onWakeClearWeather: () => WeatherSystem.setWeather("clear"),
    getDimension: () => currentDimension,
    isBedExplosive: () => !!getDimensionConfig(currentDimension).bedExplodes,
    onBedExplode: (bedInfo) => {
        if (!bedInfo) return;
        const hx = bedInfo.headX | 0;
        const hy = bedInfo.headY | 0;
        const hz = bedInfo.headZ | 0;
        setWorldBlock(hx, hy, hz, BLOCK_TYPES.SKY);
        triggerExplosion(hx + 0.5, hy + 0.5, hz + 0.5, 5.0, "意図的なゲームデザイン");
    },
    onRespawnToOverworld: (sp) => {
        const dest = sp ? { x: sp.x + 0.5, z: sp.z + 0.5 } : { x: spawnX, z: spawnZ };
        switchDimension(DIMENSION_IDS.OVERWORLD, dest, null).then(() => {
            if (sp && BLOCK_TYPES.RED_BED && getVoxelAtWorld(sp.x, sp.y, sp.z, false) === BLOCK_TYPES.RED_BED) {
                player.position.set(sp.x + 0.5, sp.y + 0.65, sp.z + 0.5);
                player.prevPosition.copy(player.position);
                addChatMessage("オーバーワールドのベッドでリスポーンしました", "#ffff55");
            } else {
                addChatMessage("オーバーワールドにリスポーンしました", "#ffff55");
            }
        }).catch((err) => {
            console.warn("[Respawn] Overworld return error:", err);
        });
    },
    getPlayerData: () => PlayerData,
    getFirstPersonHand: () => FirstPersonHand,
    getInventoryUI: () => InventoryUI,
    getContainerUI: () => ContainerUI,
    getEntityManager: () => EntityManager,
    raycastVoxel,
    getVoxelAtWorld,
    getTerrainHeight,
    spawnEffectParticle,
    addChatMessage,
    resetMiningState: () => BlockInteraction.resetMiningState(),
    releaseAllActiveInputs,
    setEnvHurtInvulnTicks: (v) => { envHurtInvulnTicks = v; },
    keyToId,
    resolveItemNameToBlockId: (name) => LootTableEngine.resolveItemNameToBlockId(name),
    getItemEntityManager: () => ItemEntityManager,
    getSoundEngine: () => SoundEngine,
    onSpawnXpOrbs: (x, y, z, xp) => XpOrbManager.spawn(x, y, z, xp),
    getRenderer: () => renderer
});

const cancelBowCharge = SurvivalSystem.cancelBowCharge;
const cancelEatState = SurvivalSystem.cancelEatState;
const canStartRightHoldUse = SurvivalSystem.canStartRightHoldUse;
const setRightHoldUse = SurvivalSystem.setRightHoldUse;
const resetPlayerHungerState = SurvivalSystem.resetPlayerHungerState;
const addPlayerExhaustion = SurvivalSystem.addPlayerExhaustion;
const stepPlayerHungerAndRegen = SurvivalSystem.stepPlayerHungerAndRegen;
const trySleepAtBed = SurvivalSystem.trySleepAtBed;

// 爆発＆TNT着火エンジン（world/explosion_engine.js へ分離）
const ExplosionEngine = createExplosionEngine({
    chunkHeight: CHUNK_HEIGHT,
    bedrockLevel: BEDROCK_LEVEL,
    blockTypes: BLOCK_TYPES,
    isOpaqueBlock: _isOpaqueBlock,
    blockConfigFastArray: _blockConfigFastArray,
    encodeWorldBlockKey,
    getWorldRawLoaded: _getWorldRawLoaded,
    getWorldBlockIdLoaded: _getWorldBlockIdLoaded,
    setWorldBlock,
    getGameMode: () => PlayerData.data.gameMode,
    survivalModeValue: GAME_MODES.SURVIVAL,
    getLootTableEngine: () => LootTableEngine,
    getItemEntityManager: () => ItemEntityManager,
    getFallingBlockManager: () => FallingBlockManager,
    getEntityManager: () => EntityManager,
    getPlayer: () => player,
    damagePlayerFromMob,
    spawnEffectParticle,
    getSoundEngine: () => SoundEngine
});

const igniteTntBlock = ExplosionEngine.igniteTntBlock;
const triggerExplosion = ExplosionEngine.triggerExplosion;

// 採掘・設置・破壊・戦闘・バケツ/火打石操作エンジン（core/block_interaction.js へ分離）
const BlockInteraction = createBlockInteraction({
    chunkHeight: CHUNK_HEIGHT,
    blockInteractRange: BLOCK_INTERACT_RANGE,
    blockTypes: BLOCK_TYPES,
    blockConfigFastArray: _blockConfigFastArray,
    player,
    camera,
    ChunkSaveManager,
    lightDirtySet: _lightDirtySet,
    getVoxelAtWorld,
    getVoxelHash,
    getWorldRawLoaded: _getWorldRawLoaded,
    getWorldBlockIdLoaded: _getWorldBlockIdLoaded,
    getConnectionMask,
    getBlockLightOpacity,
    getPlayerAABB,
    raycastVoxel,
    setWorldBlock,
    updateLightAtBlockChange,
    updateNeighborBlockStates,
    notifyNeighborsPP,
    notifyNeighborsNC,
    checkFallingBlocksNear,
    updateAffectedChunks,
    updateTargetBlockDisplay,
    stopInteraction,
    addPlayerExhaustion,
    trySleepAtBed,
    igniteTntBlock,
    getActiveBlockType: () => activeBlockType,
    getSelectedHotbarIndex: () => selectedHotbarIndex,
    getSneakActive: () => sneakActive,
    getFlightMode: () => flightMode,
    getDashActive: () => dashActive,
    getWasUnderwater: () => wasUnderwater,
    getWasInLava: () => wasInLava,
    getIsPaused: () => isPaused,
    getIsInventoryOpen: () => isInventoryOpen,
    getIsContainerOpen: () => isContainerOpen,
    getPlayerData: () => PlayerData,
    getFirstPersonHand: () => FirstPersonHand,
    getInventoryUI: () => InventoryUI,
    getContainerUI: () => ContainerUI,
    getMiningOverlay: () => MiningOverlay,
    getLootTableEngine: () => LootTableEngine,
    getEntityManager: () => EntityManager,
    getItemEntityManager: () => ItemEntityManager,
    getBlockEntityManager: () => BlockEntityManager,
    getTickScheduler: () => TickScheduler,
    getRedstoneEngine: () => RedstoneEngine,
    getFluidEngine: () => FluidEngine,
    getFlameEngine: () => FlameEngine,
    getMinecartManager: () => MinecartManager,
    getBoatManager: () => BoatManager,
    getFishingManager: () => FishingManager,
    getSoundEngine: () => SoundEngine,
    onSpawnXpOrbs: (x, y, z, xp) => XpOrbManager.spawn(x, y, z, xp),
    growFeature: growFeatureFromSapling,
    tryLightNetherPortal: (wx, wy, wz) => {
        if (currentDimension === DIMENSION_IDS.THE_END) return false;
        return tryLightNetherPortal(wx, wy, wz, _getWorldRawLoaded, setWorldBlock, BLOCK_TYPES);
    },
    onPortalFrameBroken: (wx, wy, wz) => {
        breakInvalidAdjacentNetherPortals(wx, wy, wz, _getWorldRawLoaded, setWorldBlock, BLOCK_TYPES);
    },
    isWaterVaporized: () => !!getDimensionConfig(currentDimension).waterVaporizes
});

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

// Java Edition CameraType 準拠 (0: 1人称 / 1: 3人称後方 / 2: 3人称前方)
let cameraPerspective = 0;
const THIRD_PERSON_MAX_DIST = 4.0;
const _tpLookDir = new THREE.Vector3();
const _tpRayDir = new THREE.Vector3();
const _savedEyeCamPos = new THREE.Vector3();
const _savedEyeCamRot = new THREE.Euler(0, 0, 0, "YXZ");

const btnCameraToggle = document.getElementById("btn-camera");

function syncCameraPerspectiveButton() {
    if (!btnCameraToggle) return;
    btnCameraToggle.classList.toggle("is-third-person", cameraPerspective !== 0);
}

function cycleCameraPerspective() {
    cameraPerspective = (cameraPerspective + 1) % 3;
    syncCameraPerspectiveButton();
    const labels = ["一人称視点", "三人称視点 (後方)", "三人称視点 (前方)"];
    addChatMessage(`視点切替: ${labels[cameraPerspective]}`, "#88ddff");
}

if (btnCameraToggle) {
    let lastCamBtnTouchMs = 0;
    const handleCamToggle = () => {
        if (!renderer || isPaused || isInventoryOpen || isContainerOpen || SurvivalSystem.isDead()) return;
        cycleCameraPerspective();
    };
    btnCameraToggle.addEventListener("touchstart", (e) => {
        e.stopPropagation();
    }, { passive: true });
    btnCameraToggle.addEventListener("touchend", (e) => {
        e.preventDefault();
        e.stopPropagation();
        lastCamBtnTouchMs = performance.now();
        handleCamToggle();
    }, { passive: false });
    btnCameraToggle.addEventListener("mousedown", (e) => {
        e.stopPropagation();
    });
    btnCameraToggle.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if ((performance.now() - lastCamBtnTouchMs) < 500) return;
        handleCamToggle();
    });
}

// Java Edition PlayerModel 準拠 プレイヤー全身アバター管理（entities/player_avatar.js へ分離）
const PlayerAvatar = createPlayerAvatar({
    scene,
    player,
    chunkHeight: CHUNK_HEIGHT,
    lightLevelFactors: LIGHT_LEVEL_FACTORS,
    getYaw: () => yaw,
    getPitch: () => pitch,
    getActiveBlockType: () => activeBlockType,
    getSneakActive: () => sneakActive,
    getFlightMode: () => flightMode,
    getBlockConfiguration,
    getBlockGeometry,
    getBlockMaterialsFast,
    getWorldLightCell: _getWorldLightCell,
    sampleWorldLightColor,
    getPlayerData: () => PlayerData,
    getFirstPersonHand: () => FirstPersonHand,
    getBoatManager: () => BoatManager,
    getMinecartManager: () => MinecartManager,
    isHurt: () => (hurtCamTicks > 0 || envHurtInvulnTicks > 0)
});

const PlayerData = createPlayerData({
    getMaxStackSize: (key) => {
        const bid = keyToId(key);
        const cfg = bid > 0 ? getBlockConfiguration(bid) : null;
        return (cfg && Number.isInteger(cfg.maxStackSize) && cfg.maxStackSize > 0) ? cfg.maxStackSize : 64;
    },
    getArmorInfo: (key) => {
        const bid = keyToId(key);
        const cfg = bid > 0 ? getBlockConfiguration(bid) : null;
        if (!cfg || cfg.isArmor !== true) return null;
        return {
            slot: cfg.armorSlot | 0,
            defense: cfg.armorDefense || 0,
            toughness: cfg.armorToughness || 0,
            maxDurability: cfg.maxDurability || 0
        };
    }
});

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
        if (typeof FishingManager !== "undefined" && FishingManager) {
            FishingManager.onHeldItemChanged(blockId);
        }
        const heldSlot = PlayerData.getSlot(slotIdx);
        const isHeldEnchanted = !!(heldSlot && (hasEnchantments(heldSlot) || heldSlot.key === "ENCHANTED_BOOK"));
        FirstPersonHand.setHeldBlock(blockId, true, isHeldEnchanted);
    },
    onOpenChanged: (opened) => {
        isInventoryOpen = opened;
        if (opened) {
            releaseAllActiveInputs();
            if (document.pointerLockElement && document.exitPointerLock) {
                document.exitPointerLock();
            }
        } else if (
            !isPaused &&
            !isContainerOpen &&
            !SurvivalSystem.isDead() &&
            renderer &&
            renderer.domElement &&
            renderer.domElement.requestPointerLock &&
            !(window.matchMedia && window.matchMedia("(pointer: coarse)").matches)
        ) {
            const req = renderer.domElement.requestPointerLock();
            if (req && typeof req.catch === "function") req.catch(() => { });
        }
    },
    onDropOverflow: (blockId, count, itemMeta = null) => {
        camera.getWorldDirection(_workVec3_CamDir);
        ItemEntityManager.spawnPlayerThrow(
            blockId,
            camera.position.x,
            camera.position.y,
            camera.position.z,
            _workVec3_CamDir.x,
            _workVec3_CamDir.y,
            _workVec3_CamDir.z,
            count,
            itemMeta
        );
    }
});

/* ======================================================
   【ウィンドウのリサイズ・スマホ画面回転対応】
   ====================================================== */
function syncViewportSize() {
    const vv = window.visualViewport;
    const rect = (renderer && renderer.domElement) ? renderer.domElement.getBoundingClientRect() : null;
    const rawW = (rect && rect.width > 0) ? rect.width : (vv ? vv.width : window.innerWidth);
    const rawH = (rect && rect.height > 0) ? rect.height : (vv ? vv.height : window.innerHeight);
    const width = Math.max(1, Math.round(rawW));
    const height = Math.max(1, Math.round(rawH));

    // 回転時に残るブラウザの意図しないスクロールオフセットをリセット
    if (window.scrollX !== 0 || window.scrollY !== 0) {
        window.scrollTo(0, 0);
    }

    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    FirstPersonHand.setAspect(width / height);
    if (!renderer) return;

    renderer.setPixelRatio(getTargetPixelRatio());
    // 第3引数を false にして CSS の inset:0 / 100% 全面フィットを維持する
    renderer.setSize(width, height, false);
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

const BLOCK_NAMES = Object.keys(BLOCK_TYPES).reduce((names, key) => {
    names[BLOCK_TYPES[key]] = key.charAt(0) + key.slice(1).toLowerCase();
    return names;
}, {});

// チャンク境界表示＆ブロック選択黒枠（ui/world_overlays.js へ分離）
const WorldOverlays = createWorldOverlays({
    scene,
    chunkSize: CHUNK_SIZE,
    chunkHeight: CHUNK_HEIGHT,
    blockInteractRange: BLOCK_INTERACT_RANGE,
    blockTypes: BLOCK_TYPES,
    blockConfigFastArray: _blockConfigFastArray,
    getBlockName: (id) => BLOCK_NAMES[id] || "Unknown",
    getTargetBlockByDDA,
    getWireConnectionMask: (x, y, z) => RedstoneEngine.getWireConnectionMask(x, y, z)
});

// BlockInteraction 初期化時の巻き上げ参照を維持するため関数宣言のまま委譲
function updateTargetBlockDisplay(forceRebuild = false) {
    WorldOverlays.updateTargetBlockDisplay(forceRebuild);
}

const clock = new THREE.Clock();

/* ======================================================
   【固定タイムステップ Tickエンジン】（20TPS物理 ＋ 20TPSワールド ＋ 予約Tick ＋ ランダムTick）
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

// Java Edition GameRenderer#bobHurt 準拠 被弾カメラ傾き (10 ticks / 最大14度)
const HURT_CAM_DURATION = 10;
const HURT_CAM_MAX_ROLL = (14.0 * Math.PI) / 180.0;
let hurtCamTicks = 0;
let hurtCamPrevTicks = 0;
let hurtCamDir = 1;
let lastTrackedPlayerHealth = 20.0;

function triggerHurtCameraShake(knockbackX = 0, knockbackZ = 0) {
    hurtCamTicks = HURT_CAM_DURATION;
    hurtCamPrevTicks = HURT_CAM_DURATION;
    if (Math.abs(knockbackX) > 1e-4 || Math.abs(knockbackZ) > 1e-4) {
        // 攻撃を受けた向きとカメラ右ベクトルの内積で傾き方向を決定
        const rightX = Math.cos(yaw);
        const rightZ = -Math.sin(yaw);
        const sideDot = knockbackX * rightX + knockbackZ * rightZ;
        hurtCamDir = sideDot >= 0 ? 1 : -1;
    } else {
        hurtCamDir = -hurtCamDir;
    }
}
let worldTickAccumulator = 0;
let worldTickCount = 0;
let isInsideWorldTick = false;
let isHandlingScheduledTicks = false;
let ticksInSecond = 0;
let measuredFps = 0;
let measuredTps = WORLD_TPS;
let chunkUpdatesInSecond = 0;
let measuredChunkUpdates = 0;

// タイマー管理用
let chunkCacheEvictTimer = 0;
let blockInfoTimer = 0;
let debugHudRefreshTimer = 0;

// Java Edition 1.10 準拠 F3 デバッグ画面（ui/debug_hud.js へ分離）
const DebugHud = createDebugHud({
    fpsCounterEl: fpsCounter,
    chunkHeight: CHUNK_HEIGHT,
    ticksPerDay: TICKS_PER_DAY,
    getPlayerPosition: () => player.position,
    getYaw: () => yaw,
    getPitch: () => pitch,
    getBiomeAt: _getBiomeAt,
    getWorldLightCell: _getWorldLightCell,
    getDimensionConfig: () => getDimensionConfig(currentDimension),
    getMaxFpsCap: () => maxFpsCap,
    getCloudMode: () => (savedCloudMode ?? SettingsManager?.values?.cloudMode ?? "fancy"),
    getMeasuredFps: () => measuredFps,
    getMeasuredChunkUpdates: () => measuredChunkUpdates,
    getRenderDistance: () => CHUNK_VISIBLE_DISTANCE,
    getOcclusionStats: () => OcclusionCuller.stats,
    getChunkStats: () => ({
        queuedBuild: chunkQueue.length + priorityBuildQueue.length + TerrainWorkerPool.pendingCount + DecorationWorkerPool.pendingCount + MeshWorkerPool.pendingCount,
        queuedLight: LightWorkerPool.pendingCount,
        updateQ: chunkUpdateLookup.size + pendingChunkUpdates.size,
        loadedChunks: loadedChunks.size
    }),
    getEntityStats: () => {
        const cartCount = (MinecartManager && Array.isArray(MinecartManager.carts)) ? MinecartManager.carts.length : 0;
        const boatCount = (typeof BoatManager !== "undefined" && BoatManager) ? BoatManager.count : 0;
        return {
            mobCount: EntityManager.count,
            totalEntities: EntityManager.count + ItemEntityManager.count + cartCount + boatCount
        };
    },
    getWorldTickCount: () => worldTickCount,
    getTargetHit: () => WorldOverlays.getTargetHit(),
    getWireConnectionMask: (x, y, z) => RedstoneEngine.getWireConnectionMask(x, y, z),
    getRenderer: () => renderer
});
const initDebugGlInfo = DebugHud.initGlInfo;
const updateJavaDebugHud = DebugHud.update;

// 最適化：再利用するベクトル・マップ群（ゼロGC）
const _interpPlayerPos = new THREE.Vector3();
const _playerShadowInfo = { visible: false, x: 0, y: 0, z: 0, radius: 0.5 };
let smoothEyeHeight = PLAYER_EYE_HEIGHT_STAND;
const _tickLightDirtySet = new Map();

function canActivateChunkForSim(cx, cz) {
    if (!loadedChunks.has(encodeChunkKey(cx, cz))) return false;
    const pCx = getChunkCoord(player.position.x);
    const pCz = getChunkCoord(player.position.z);
    for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
            if (dx === 0 && dz === 0) continue;
            const ncx = cx + dx;
            const ncz = cz + dz;
            if (isChunkWithinRenderDistance(ncx, ncz, pCx, pCz) && !loadedChunks.has(encodeChunkKey(ncx, ncz))) {
                return false;
            }
        }
    }
    return true;
}

// 予約ブロックTickスケジューラ（world/tick_scheduler.js へ分離）
const TickScheduler = createTickScheduler({
    chunkHeight: CHUNK_HEIGHT,
    encodeChunkKey,
    isChunkKeyLoaded: (chunkKey) => loadedChunks.has(chunkKey),
    canActivateChunk: canActivateChunkForSim,
    getWorldTickCount: () => worldTickCount,
    getIsInsideWorldTick: () => isInsideWorldTick
});

function _scheduleBlockTickAt(wx, wy, wz, delay, type = "block_tick", priority = 0, p = 0) {
    TickScheduler.schedule(wx, wy, wz, delay, type, priority, p);
}

const _blockTickCtx = {
    x: 0,
    y: 0,
    z: 0,
    id: 0,
    meta: 0,
    cfg: null,
    payload: 0,
    currentTick: 0,
    getRaw: _getWorldRawStable,
    setBlock: setBlockFromWorldTick,
    setWorldBlock,
    scheduleTick: _scheduleBlockTickAt,
    engine: null
};

// 汎用ブロック予約 Tick ハンドラ（葉の距離伝播など非レッドストーン系ブロックの共通実行基盤）
TickScheduler.registerHandler("block_tick", (task) => {
    const bx = task.x | 0, by = task.y | 0, bz = task.z | 0;
    if (by < 0 || by >= CHUNK_HEIGHT || PistonEngine.isCoordInTransit(bx, by, bz)) return;
    const raw = _getWorldRawLoaded(bx, by, bz);
    if (raw <= 0) return;
    const id = getRawBlockId(raw);
    const cfg = _blockConfigFastArray[id];
    if (!cfg || typeof cfg.onScheduledTick !== "function") return;
    _blockTickCtx.x = bx;
    _blockTickCtx.y = by;
    _blockTickCtx.z = bz;
    _blockTickCtx.id = id;
    _blockTickCtx.meta = getRawLocalState(raw);
    _blockTickCtx.cfg = cfg;
    _blockTickCtx.payload = task.payload | 0;
    _blockTickCtx.currentTick = worldTickCount;
    _blockTickCtx.engine = RedstoneEngine;
    cfg.onScheduledTick(_blockTickCtx);
});

/* ======================================================
   【レッドストーン信号伝播エンジン】(redstone_engine.js へ分離済)
   ====================================================== */
/**
 * プレイヤーの AABB が指定ブロック上の感圧板検出領域 (x+0.125..x+0.875, y..y+0.25, z+0.125..z+0.875) に
 * 重なっているか判定する（Minecraft Java Edition BasePressurePlateBlock.TOUCH_AABB 準拠・ゼロGC）
 */
/**
 * Java Edition CombatRules#getDamageAfterAbsorb 完全準拠の防御軽減＆防具耐久消費
 */
function applyArmorMitigation(rawDamage, bypassArmor = false, damageType = "generic") {
    if (rawDamage <= 0 || PlayerData.data.gameMode !== GAME_MODES.SURVIVAL) {
        return rawDamage;
    }
    let dmg = rawDamage;
    if (!bypassArmor) {
        const { defense, toughness, equippedCount } = PlayerData.getArmorSummary();
        if (equippedCount > 0 && defense > 0) {
            const brokenKeys = PlayerData.damageArmor(rawDamage);
            for (let i = 0; i < brokenKeys.length; i++) {
                addChatMessage(`${brokenKeys[i].toLowerCase()} が壊れました`, "#ffaa55");
                SoundEngine.play("entity.item.break");
            }
            const f = 2.0 + toughness * 0.25;
            const effective = Math.max(defense * 0.2, defense - rawDamage / f);
            const clamped = Math.max(0.0, Math.min(20.0, effective));
            dmg = rawDamage * (1.0 - clamped / 25.0);
        }
    }
    // Java 1.10 準拠: 防具エンチャント軽減 (落下・火炎・爆発・飛び道具・ダメージ軽減)
    if (damageType !== "suffocation" && damageType !== "drown") {
        dmg *= getArmorProtectionMitigationFactor(PlayerData.data.armor, damageType);
    }
    return dmg;
}

function damagePlayerFromMob(amount, knockbackX, knockbackZ, sourceName, options = null) {
    if (PlayerData.data.gameMode !== GAME_MODES.SURVIVAL || SurvivalSystem.isDead()) return;
    if (envHurtInvulnTicks > 0 || amount <= 0) return;

    envHurtInvulnTicks = 10; // Java Edition 無敵時間 10 ticks
    if (options && Number.isInteger(options.fireTicks) && options.fireTicks > 0) {
        if (PlayerData.data.fireTicks < options.fireTicks) {
            PlayerData.data.fireTicks = options.fireTicks;
        }
    }
    const dmgType = (options && options.damageType)
        ? options.damageType
        : ((sourceName === "TNT" || sourceName === "クリーパー" || sourceName === "意図的なゲームデザイン") ? "explosion" : "generic");
    const finalDamage = applyArmorMitigation(amount, false, dmgType);
    PlayerData.data.health = Math.max(0, PlayerData.data.health - finalDamage);
    lastTrackedPlayerHealth = PlayerData.data.health;
    triggerHurtCameraShake(knockbackX, knockbackZ);
    SoundEngine.play("entity.player.hurt");
    EngineEvents.emit("playerDamaged", { amount: finalDamage, rawAmount: amount, sourceName, health: PlayerData.data.health });
    addPlayerExhaustion(0.1);
    const dmgDisp = Math.round(finalDamage * 10) / 10;
    addChatMessage(`${sourceName} に攻撃された -${dmgDisp} (HP: ${Math.ceil(PlayerData.data.health)}/20)`, "#ff5555");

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
        SurvivalSystem.handlePlayerDeath(`${sourceName} に倒された`);
    }
}

const EntityManager = createEntityManager({
    scene,
    chunkHeight: CHUNK_HEIGHT,
    blockTypes: BLOCK_TYPES,
    isChunkLoaded: (cx, cz) => loadedChunks.has(encodeChunkKey(cx, cz)),
    isEntitySectionVisible: (wx, minY, maxY, wz) => OcclusionCuller.isBoxSectionVisible(wx, minY, maxY, wz),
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
    getLightColorAt: (wx, wy, wz, out) => sampleWorldLightColor(wx, wy, wz, out, 0.85, 1.0),
    getPlayerPosition: () => (player ? player.position : null),
    getPlayerVelocity: () => (player ? player.velocity : null),
    getPlayerHeight: getCurrentPlayerHeight,
    getHeldItemKey: () => idToKey(activeBlockType) || "",
    isPlayerPushable: () => PlayerData.data.gameMode !== GAME_MODES.SPECTATOR,
    getRenderDistance: () => CHUNK_VISIBLE_DISTANCE,
    isNaturalSpawningEnabled: () => currentDimension === DIMENSION_IDS.OVERWORLD && currentWorldType !== WORLD_TYPE_IDS.VOID,
    isPlayerTargetable: () => PlayerData.data.gameMode === GAME_MODES.SURVIVAL,
    onMessage: (text, color) => {
        if (typeof addChatMessage === "function") addChatMessage(text, color);
    },
    onDamagePlayer: damagePlayerFromMob,
    onMobExplode: (ex, ey, ez, power, sourceName) => triggerExplosion(ex, ey, ez, power, sourceName),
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
    onMobXp: (xp, x, y, z) => {
        XpOrbManager.spawn(x, y, z, xp);
    },
    onSheepEatGrass: (bx, by, bz) => {
        if (_getWorldBlockIdLoaded(bx, by, bz) === BLOCK_TYPES.GRASS && BLOCK_TYPES.DIRT) {
            _particleCenterTmp.set(bx + 0.5, by + 0.85, bz + 0.5);
            createMinecraftBreakParticles(_particleCenterTmp, BLOCK_TYPES.GRASS, 0.7, 0);
            setWorldBlock(bx, by, bz, BLOCK_TYPES.DIRT, { persist: false });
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
    onTeleportPlayer: (tx, ty, tz, fallDmg = 5) => {
        if (!player || SurvivalSystem.isDead()) return;
        if (MinecartManager.isPlayerRiding()) MinecartManager.dismountPlayer();
        if (BoatManager.isPlayerRiding()) BoatManager.dismountPlayer();
        player.position.set(tx, ty, tz);
        player.prevPosition.copy(player.position);
        player.velocity.set(0, 0, 0);
        PlayerData.data.fallDistance = 0;
        SoundEngine.play("entity.endermen.teleport", { x: tx, y: ty, z: tz });
        if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL && fallDmg > 0) {
            PlayerData.data.health = Math.max(0, PlayerData.data.health - fallDmg);
            lastTrackedPlayerHealth = PlayerData.data.health;
            triggerHurtCameraShake(0, 0);
            addChatMessage(`エンダーパール移動ダメージ -${fallDmg} (HP: ${Math.ceil(PlayerData.data.health)}/20)`, "#cc66ff");
            if (PlayerData.data.health <= 0) {
                SurvivalSystem.handlePlayerDeath("高いところから落ちた");
            }
        }
    },
    getStrongholdTarget: (px, pz) => {
        // Java Edition 1.10 準拠: シード決定論で半径 1408〜2688m に3要塞を配置し最寄りを返す
        const baseAngle = ((currentSeed >>> 0) % 360) * (Math.PI / 180);
        let bestX = 0, bestZ = 0, bestD2 = Infinity;
        for (let k = 0; k < 3; k++) {
            const ang = baseAngle + k * ((Math.PI * 2) / 3);
            const dist = 1408 + (((currentSeed >>> (k * 5)) & 1023) * 1.25);
            const sx = Math.round(Math.cos(ang) * dist);
            const sz = Math.round(Math.sin(ang) * dist);
            const d2 = (sx - px) * (sx - px) + (sz - pz) * (sz - pz);
            if (d2 < bestD2) {
                bestD2 = d2;
                bestX = sx;
                bestZ = sz;
            }
        }
        return { x: bestX, z: bestZ };
    },
    isRainingAt: (wx, wy, wz) => WeatherSystem.isRainingAt(wx, wy, wz),
    isPrecipitationAt: (wx, wy, wz) => WeatherSystem.isPrecipitationAt(wx, wy, wz),
    isThundering: () => WeatherSystem.isThundering(),
    getFireAnimationTexture: getSharedFireAnimationTexture,
    spawnEffectParticle,
    getSpawners: () => (BlockEntityManager ? BlockEntityManager.getSpawners() : null),
    getSoundEngine: () => SoundEngine
});

const FallingBlockManager = createFallingBlockManager({
    scene,
    chunkHeight: CHUNK_HEIGHT,
    blockTypes: BLOCK_TYPES,
    blockConfigFastArray: _blockConfigFastArray,
    getWorldRawLoaded: _getWorldRawLoaded,
    setWorldBlock: setWorldBlockNatural,
    isCoordInTransit: PistonEngine.isCoordInTransit,
    getBlockMaterialsFast,
    getBlockGeometry,
    getTransformMeta,
    getWorldLightCell: _getWorldLightCell,
    lightLevelFactors: LIGHT_LEVEL_FACTORS,
    createBreakParticles: createMinecraftBreakParticles,
    onBreakDrop: (blockId, bx, by, bz) => {
        if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
            ItemEntityManager.spawnBlockDrop(blockId, bx, by, bz, 1);
        }
    },
    onAnvilLandDamage: (bx, by, bz, fallDist) => {
        // Java Edition 1.10 準拠: 落下距離に応じて最大40ダメージ
        const dmg = Math.min(40, Math.floor((fallDist - 1) * 2));
        if (dmg <= 0) return;
        const minX = bx, minY = by, minZ = bz;
        const maxX = bx + 1, maxY = by + 1, maxZ = bz + 1;
        if (player && PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
            const aabb = getPlayerAABB(player.position);
            if (aabb.max.x > minX && aabb.min.x < maxX && aabb.max.y > minY && aabb.min.y < maxY && aabb.max.z > minZ && aabb.min.z < maxZ) {
                damagePlayerFromMob(dmg, 0, 0, "落下する金床");
            }
        }
        EntityManager.forEachEntityInBox(minX, minY, minZ, maxX, maxY, maxZ, (e) => {
            EntityManager.damageEntity(e, dmg, { fromPlayer: false });
        });
    },
    onTntExplode: (ex, ey, ez, power) => triggerExplosion(ex, ey, ez, power, "TNT"),
    spawnEffectParticle,
    idToKey,
    keyToId,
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
    onPickupItem: (blockId, count, itemEnt = null) => {
        const hasMeta = !!(
            itemEnt && (
                itemEnt.enchantments ||
                Number.isInteger(itemEnt.durability) ||
                itemEnt.customName ||
                itemEnt.repairCost
            )
        );
        if (hasMeta) {
            const key = idToKey(blockId);
            if (!key) return false;
            const { added } = PlayerData.addItem(
                key,
                count,
                Number.isInteger(itemEnt.durability) ? itemEnt.durability : null,
                itemEnt.enchantments ?? null,
                itemEnt
            );
            if (added > 0) {
                InventoryUI.syncFromPlayerData();
                SoundEngine.play("entity.item.pickup");
                return true;
            }
            return false;
        }
        const picked = InventoryUI.addPickedBlock(blockId, count);
        if (picked) SoundEngine.play("entity.item.pickup");
        return picked;
    },
    spawnEffectParticle
});

const XpOrbManager = createXpOrbManager({
    scene,
    chunkHeight: CHUNK_HEIGHT,
    blockTypes: BLOCK_TYPES,
    blockConfigFastArray: _blockConfigFastArray,
    isChunkLoaded: (cx, cz) => loadedChunks.has(encodeChunkKey(cx, cz)),
    getWorldRawLoaded: _getWorldRawLoaded,
    getPlayerPosition: () => (player ? player.position : null),
    getPlayerHeight: getCurrentPlayerHeight,
    canPlayerPickup: () => !SurvivalSystem.isDead() && PlayerData.data.gameMode !== GAME_MODES.SPECTATOR,
    onPickupXp: (points) => {
        const res = PlayerData.addExperience(points);
        SoundEngine.play("entity.experience_orb.pickup");
        if (res.leveledUp) {
            addChatMessage(`レベルアップ！ Lv.${res.level}`, "#80ff20");
            SoundEngine.play("entity.player.levelup");
        }
        ContainerUI.updateSurvivalHUD(PlayerData.data, isEyeInWater);
        return true;
    }
});

let isContainerOpen = false;

const ContainerUI = createContainerUI({
    getBlockConfiguration,
    keyToId,
    idToKey,
    createPreview: (cfg) => InventoryUI.createInventoryItemPreview(cfg),
    playerData: PlayerData,
    recipeEngine: RecipeEngine,
    getWorldBlockId: _getWorldBlockIdLoaded,
    onEnchantApplied: ({ x, y, z, item }) => {
        const listStr = formatEnchantmentsTooltip(item).replace(/\n/g, " / ");
        addChatMessage(`エンチャント付与: ${listStr}`, "#d29eff");
        ContainerUI.updateSurvivalHUD(PlayerData.data, isEyeInWater);
        for (let p = 0; p < 12; p++) {
            spawnEffectParticle(
                "redstone",
                x + 0.5 + (Math.random() - 0.5) * 0.8,
                y + 1.0 + Math.random() * 0.5,
                z + 0.5 + (Math.random() - 0.5) * 0.8,
                (Math.random() - 0.5) * 0.06,
                0.04 + Math.random() * 0.04,
                (Math.random() - 0.5) * 0.06,
                1.0
            );
        }
    },
    onAnvilUsed: ({ x, y, z }) => {
        ContainerUI.updateSurvivalHUD(PlayerData.data, isEyeInWater);
        SoundEngine.play("block.anvil.use", { x: x + 0.5, y: y + 0.5, z: z + 0.5 });
        // Java Edition 1.10 準拠: サバイバルで使用するたび 12% の確率で劣化・破壊
        if (PlayerData.data.gameMode !== GAME_MODES.SURVIVAL) return;
        if (!BLOCK_TYPES.ANVIL || Math.random() >= 0.12) return;
        const raw = _getWorldRawLoaded(x, y, z);
        if (raw <= 0 || getRawBlockId(raw) !== BLOCK_TYPES.ANVIL) return;
        const meta = getRawLocalState(raw);
        const curDmg = getBlockStateProp(BLOCK_TYPES.ANVIL, meta, "damage");
        if (curDmg === "intact") {
            setWorldBlock(x, y, z, packRawBlock(BLOCK_TYPES.ANVIL, setBlockStateProp(BLOCK_TYPES.ANVIL, meta, "damage", "chipped")));
        } else if (curDmg === "chipped") {
            setWorldBlock(x, y, z, packRawBlock(BLOCK_TYPES.ANVIL, setBlockStateProp(BLOCK_TYPES.ANVIL, meta, "damage", "damaged")));
        } else {
            _particleCenterTmp.set(x + 0.5, y + 0.5, z + 0.5);
            createMinecraftBreakParticles(_particleCenterTmp, BLOCK_TYPES.ANVIL, 1.0, meta);
            setWorldBlock(x, y, z, BLOCK_TYPES.SKY);
            SoundEngine.play("block.anvil.destroy", { x: x + 0.5, y: y + 0.5, z: z + 0.5 });
            addChatMessage("金床が壊れました", "#ffaa55");
            ContainerUI.close();
        }
    },
    onSyncInventoryUI: () => InventoryUI.syncFromPlayerData(),
    onDropOverflow: (blockId, count, itemMeta = null) => {
        camera.getWorldDirection(_workVec3_CamDir);
        ItemEntityManager.spawnPlayerThrow(
            blockId,
            camera.position.x,
            camera.position.y,
            camera.position.z,
            _workVec3_CamDir.x,
            _workVec3_CamDir.y,
            _workVec3_CamDir.z,
            count,
            itemMeta
        );
    },
    onOpenChanged: (opened, be, partnerBE = null) => {
        isContainerOpen = opened;
        if (be && be.type === "minecraft:chest") {
            ChestAnimator.setOpen(be.x, be.y, be.z, opened);
            setTrappedChestOpenState(be, opened);
            SoundEngine.play(opened ? "block.chest.open" : "block.chest.close", {
                x: be.x + 0.5, y: be.y + 0.5, z: be.z + 0.5
            });
        }
        if (partnerBE && partnerBE.type === "minecraft:chest") {
            ChestAnimator.setOpen(partnerBE.x, partnerBE.y, partnerBE.z, opened);
            setTrappedChestOpenState(partnerBE, opened);
        }
        if (opened) {
            releaseAllActiveInputs();
            if (document.pointerLockElement && document.exitPointerLock) {
                document.exitPointerLock();
            }
        } else if (
            !isPaused &&
            !isInventoryOpen &&
            !SurvivalSystem.isDead() &&
            renderer &&
            renderer.domElement &&
            renderer.domElement.requestPointerLock &&
            !(window.matchMedia && window.matchMedia("(pointer: coarse)").matches)
        ) {
            const req = renderer.domElement.requestPointerLock();
            if (req && typeof req.catch === "function") req.catch(() => { });
        }
    },
    onContainerModified: (be, partnerBE = null) => {
        if (be) {
            if (be.isMinecart && be.cart) {
                const mx = Math.floor(be.cart.x);
                const my = Math.floor(be.cart.y);
                const mz = Math.floor(be.cart.z);
                RedstoneEngine.onComparatorSourceChanged(mx, my, mz);
            } else {
                BlockEntityManager.markTouched(be);
                const k = encodeChunkKey(be.x >> 4, be.z >> 4);
                ChunkSaveManager.playerModifiedKeys.add(k);
                ChunkSaveManager.dirtySaveKeys.add(k);
                RedstoneEngine.onComparatorSourceChanged(be.x, be.y, be.z);
            }
        }
        if (partnerBE) {
            BlockEntityManager.markTouched(partnerBE);
            const k = encodeChunkKey(partnerBE.x >> 4, partnerBE.z >> 4);
            ChunkSaveManager.playerModifiedKeys.add(k);
            ChunkSaveManager.dirtySaveKeys.add(k);
            RedstoneEngine.onComparatorSourceChanged(partnerBE.x, partnerBE.y, partnerBE.z);
        }
    },
    onTakeFurnaceOutput: (be) => {
        const xp = BlockEntityManager.consumeFurnaceXp(be);
        if (xp > 0) {
            XpOrbManager.spawn(be.x + 0.5, be.y + 0.9, be.z + 0.5, xp);
        }
    }
});

const FlameEngine = createFlameEngine({
    chunkHeight: CHUNK_HEIGHT,
    blockTypes: BLOCK_TYPES,
    isOpaqueBlock: _isOpaqueBlock,
    blockConfigFastArray: _blockConfigFastArray,
    getWorldRawLoaded: _getWorldRawLoaded,
    setWorldBlock: setWorldBlockNatural,
    setBlockSilent: (wx, wy, wz, newRaw) => {
        if (wy < 0 || wy >= CHUNK_HEIGHT) return false;
        const key = encodeChunkKey(wx >> 4, wz >> 4);
        const dataArray = getOrHydrateLoadedVoxelData(key);
        if (!dataArray) return false;
        dataArray[wy | ((wz & 15) << 8) | ((wx & 15) << 12)] = newRaw & 0xFFFF;
        if (ChunkSaveManager.playerModifiedKeys.has(key)) {
            ChunkSaveManager.dirtySaveKeys.add(key);
        }
        return true;
    },
    onIgniteTnt: igniteTntBlock,
    isRaining: () => WeatherSystem.isRaining(),
    isRainingAt: (wx, wy, wz) => WeatherSystem.isRainingAt(wx, wy, wz),
    isHumidAt: (wx, wz) => {
        const b = _getBiomeAt(wx, wz);
        return !!(b && (b.isHumid === true || (typeof b.name === "string" && /swamp|jungle/i.test(b.name))));
    },
    tickScheduler: TickScheduler,
    difficulty: 2
});

registerSupportRule("fire", (cfg, meta, wx, wy, wz) => FlameEngine.canSurviveAt(wx, wy, wz));

/**
 * Java Edition 1.10.2 BlockDaylightDetector#updatePower 完全準拠の日照出力計算 (0..15)
 * - ネザー・エンド（空なし）は常に 0
 * - 晴天正午(6000)の屋外: 昼モード 15 / 反転モード 0
 * - 雨天正午(6000)の屋外: 昼モード 12 / 反転モード 3
 * - 真夜中(18000)の屋外: 昼モード 0 / 反転モード 11（暗所屋根下は最大 15）
 */
function computeDaylightDetectorPower(wx, wy, wz, inverted = false) {
    if (!getDimensionConfig(currentDimension).hasCelestials) return 0;

    const cell = _getWorldLightCell(wx, wy, wz);
    const skyLight = cell >= 0 ? ((cell >> 4) & 15) : 15;
    let level = skyLight - computeSkyDarken(gameTime);

    if (inverted) {
        level = 15 - level;
    } else if (level > 0) {
        let f = ((gameTime % TICKS_PER_DAY) / TICKS_PER_DAY) - 0.25;
        if (f < 0) f += 1.0;
        const f1 = 1.0 - (Math.cos(f * Math.PI) + 1.0) * 0.5;
        let rad = (f + (f1 - f) / 3.0) * Math.PI * 2.0;
        const target = rad < Math.PI ? 0.0 : (Math.PI * 2.0);
        rad += (target - rad) * 0.2;
        level = Math.round(level * Math.cos(rad));
    }

    if (level < 0) return 0;
    if (level > 15) return 15;
    return level | 0;
}

const BlockEntityManager = createBlockEntityManager({
    isChunkLoaded: (cx, cz) => loadedChunks.has(encodeChunkKey(cx, cz)),
    getWorldRawLoaded: _getWorldRawLoaded,
    setBlockFromWorldTick,
    setWorldBlock,
    setBlockStateProp,
    bookshelfBlockId: BLOCK_TYPES.BOOKSHELF || 0,
    recipeEngine: RecipeEngine,
    getMaxStackSize: (key) => {
        const bid = keyToId(key);
        const cfg = bid > 0 ? getBlockConfiguration(bid) : null;
        return (cfg && Number.isInteger(cfg.maxStackSize) && cfg.maxStackSize > 0) ? cfg.maxStackSize : 64;
    },
    onDropItem: (key, wx, wy, wz, count, itemMeta = null) => {
        if (!key || count <= 0) return;
        let bid = keyToId(key);
        if (bid <= 0) {
            bid = LootTableEngine.resolveItemNameToBlockId(key);
        }
        if (bid > 0) ItemEntityManager.spawnBlockDrop(bid, wx, wy, wz, count, itemMeta);
    },
    onRemovedEntity: (be) => {
        if (be && be.type === "minecraft:chest") {
            ChestAnimator.cancelAt(be.x, be.y, be.z);
            const tKey = encodeWorldBlockKey(be.x | 0, be.y | 0, be.z | 0);
            if (_openTrappedChestCounts.delete(tKey)) {
                RedstoneEngine.onBlockChanged(be.x, be.y, be.z);
            }
        }
        if (
            isContainerOpen &&
            ContainerUI &&
            (ContainerUI.activeBlockEntity === be || ContainerUI.activePartnerBlockEntity === be)
        ) {
            ContainerUI.close();
        }
    },
    onMessage: (text, color) => {
        if (typeof addChatMessage === "function") addChatMessage(text, color);
    },
    onInventoryChanged: (wx, wy, wz) => {
        const cKey = encodeChunkKey(wx >> 4, wz >> 4);
        ChunkSaveManager.playerModifiedKeys.add(cKey);
        ChunkSaveManager.dirtySaveKeys.add(cKey);
        RedstoneEngine.onComparatorSourceChanged(wx, wy, wz);
    },
    getPlayerPosition: () => (player ? player.position : null),
    getWorldLightCell: _getWorldLightCell,
    getSkyLightFactor: () => SHARED_SKY_UNIFORM.value,
    isSolidAt: (wx, wy, wz) => {
        const bid = _getWorldBlockIdLoaded(wx, wy, wz);
        if (bid < 0) return true;
        if (bid === BLOCK_TYPES.SKY) return false;
        const cfg = _blockConfigFastArray[bid];
        return !!(cfg && cfg.collision !== false);
    },
    countNearbyMobs: (mobType, cx, cy, cz, range) =>
        EntityManager.countNearbyByType(mobType, cx, cy, cz, range),
    canSpawnerSpawnAt: (mobType, sx, sy, sz) =>
        EntityManager.canSpawnerSpawnAt(mobType, sx, sy, sz),
    spawnMob: (mobType, sx, sy, sz) => !!EntityManager.spawn(mobType, sx, sy, sz),
    spawnEffectParticle,
    pullWorldItem: (minX, minY, minZ, maxX, maxY, maxZ, acceptFn) =>
        ItemEntityManager.pullItemInBox(minX, minY, minZ, maxX, maxY, maxZ, acceptFn),
    insertIntoMinecart: (tx, ty, tz, key, count, durability, enchantments = null, itemMeta = null) => {
        const cart = MinecartManager.findContainerCartInBox(tx, ty, tz, tx + 1, ty + 1, tz + 1);
        if (!cart) return -1;
        return MinecartManager.insertItemIntoCart(cart, key, count, durability, enchantments, itemMeta);
    },
    extractFromMinecart: (tx, ty, tz, canAcceptFn) => {
        const cart = MinecartManager.findContainerCartInBox(tx, ty - 0.15, tz, tx + 1, ty + 1.0, tz + 1);
        if (!cart) return null;
        return MinecartManager.extractOneFromCart(cart, canAcceptFn);
    },
    onSpawnXpOrbs: (x, y, z, xp) => XpOrbManager.spawn(x, y, z, xp),
    updateDaylightDetector: (wx, wy, wz) => RedstoneEngine.evaluateDevice(wx, wy, wz)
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
    getWorldBlockIdLoaded: _getWorldBlockIdLoaded,
    isOpaqueBlock: _isOpaqueBlock,
    getBiomeTintColorAt,
    lightLevelFactors: LIGHT_LEVEL_FACTORS,
    requestChunkUpdate,
    getMovingBlockProgress: PistonEngine.getMovingBlockProgress,
    blockTypes: BLOCK_TYPES
});

const pushEntitiesForMovingBlock = createPistonEntityPusher({
    blockConfigFastArray: _blockConfigFastArray,
    getWorldBlockIdLoaded: _getWorldBlockIdLoaded,
    getPlayer: () => player,
    isPlayerPushable: () => PlayerData.data.gameMode !== GAME_MODES.SPECTATOR,
    getPlayerAABB,
    pushPlayerByPiston,
    resetPlayerFallDistance: () => { PlayerData.data.fallDistance = 0; },
    getEntityManager: () => EntityManager,
    getItemEntityManager: () => ItemEntityManager
});

registerPistonAnimator((action) => {
    PistonAnimator.onPistonAction(action);
    if (action) {
        SoundEngine.play(
            action.type === "extend" ? "block.piston.extend" : "block.piston.contract",
            { x: action.x + 0.5, y: action.y + 0.5, z: action.z + 0.5 }
        );
    }
});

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

const EnchantingBookRenderer = createEnchantingBookRenderer({
    scene,
    isChunkLoaded: (cx, cz) => loadedChunks.has(encodeChunkKey(cx, cz)),
    isSectionVisible: (wx, minY, maxY, wz) => OcclusionCuller.isBoxSectionVisible(wx, minY, maxY, wz),
    getEnchantingTables: () => BlockEntityManager.getEnchantingTables(),
    getWorldLightCell: _getWorldLightCell,
    getSkyLightFactor: () => SHARED_SKY_UNIFORM.value,
    getLightColorAt: (wx, wy, wz, out) => sampleWorldLightColor(wx, wy, wz, out, 0.85, 0.85)
});

function isPlayerSteppingOnBlock(wx, wy, wz) {
    if (!player || PlayerData.data.gameMode === GAME_MODES.SPECTATOR) return false;
    const aabb = getPlayerAABB(player.position);
    return (
        aabb.max.x > wx + 0.125 && aabb.min.x < wx + 0.875 &&
        aabb.max.y > wy && aabb.min.y < wy + 0.25 &&
        aabb.max.z > wz + 0.125 && aabb.min.z < wz + 0.875
    );
}

let _plateMobCount = 0;
function _incPlateMobCount() {
    _plateMobCount++;
}

/**
 * 重量感知板の検出領域内にある全エンティティ数をカウント（Java Edition 1.10.2 準拠・ゼロGC）
 */
function countEntitiesOnPlate(wx, wy, wz) {
    let total = 0;
    if (isPlayerSteppingOnBlock(wx, wy, wz)) total++;

    const minX = wx + 0.125, minY = wy - 0.02, minZ = wz + 0.125;
    const maxX = wx + 0.875, maxY = wy + 0.30, maxZ = wz + 0.875;

    _plateMobCount = 0;
    EntityManager.forEachEntityInBox(minX, minY, minZ, maxX, maxY, maxZ, _incPlateMobCount);
    total += _plateMobCount;

    const carts = MinecartManager.carts;
    for (let i = 0; i < carts.length; i++) {
        const c = carts[i];
        if (
            c.x + 0.49 > minX && c.x - 0.49 < maxX &&
            c.y + 0.7 > minY && c.y < maxY &&
            c.z + 0.49 > minZ && c.z - 0.49 < maxZ
        ) {
            total++;
        }
    }

    const boats = BoatManager.boats;
    for (let i = 0; i < boats.length; i++) {
        const b = boats[i];
        if (
            b.x + 0.6875 > minX && b.x - 0.6875 < maxX &&
            b.y + 0.5625 > minY && b.y < maxY &&
            b.z + 0.6875 > minZ && b.z - 0.6875 < maxZ
        ) {
            total++;
        }
    }

    const items = ItemEntityManager.items;
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (!it || it.disposed) continue;
        if (
            it.x + 0.125 > minX && it.x - 0.125 < maxX &&
            it.y + 0.25 > minY && it.y < maxY &&
            it.z + 0.125 > minZ && it.z - 0.125 < maxZ
        ) {
            total++;
        }
    }

    const projectiles = EntityManager.projectiles;
    for (let i = 0; i < projectiles.length; i++) {
        const pr = projectiles[i];
        if (
            pr.x + 0.25 > minX && pr.x - 0.25 < maxX &&
            pr.y + 0.25 > minY && pr.y - 0.25 < maxY &&
            pr.z + 0.25 > minZ && pr.z - 0.25 < maxZ
        ) {
            total++;
        }
    }

    return total;
}

/**
 * 感圧板検出領域に反応対象エンティティが乗っているか判定（Java Edition 準拠）
 * - 石の感圧板: プレイヤー・モブのみ
 * - 木・重量感知板・トリップワイヤー: プレイヤー・モブ・トロッコ・ボート・ドロップアイテム・矢
 */
function isAnyEntityOnBlock(wx, wy, wz) {
    const bid = _getWorldBlockIdLoaded(wx, wy, wz);
    const isTripwire = !!(BLOCK_TYPES.TRIPWIRE && bid === BLOCK_TYPES.TRIPWIRE);

    if (isTripwire) {
        if (player && PlayerData.data.gameMode !== GAME_MODES.SPECTATOR) {
            const aabb = getPlayerAABB(player.position);
            if (
                aabb.max.x > wx && aabb.min.x < wx + 1 &&
                aabb.max.y > wy && aabb.min.y < wy + 0.5 &&
                aabb.max.z > wz && aabb.min.z < wz + 1
            ) {
                return true;
            }
        }
    } else if (isPlayerSteppingOnBlock(wx, wy, wz)) {
        return true;
    }

    const pad = isTripwire ? 0.0 : 0.125;
    const minX = wx + pad, minY = wy - 0.02, minZ = wz + pad;
    const maxX = wx + 1.0 - pad, maxY = wy + (isTripwire ? 0.5 : 0.30), maxZ = wz + 1.0 - pad;
    if (EntityManager.isAnyEntityInBox(minX, minY, minZ, maxX, maxY, maxZ)) return true;

    // Java Edition 準拠: 石の感圧板はプレイヤー・モブのみ（トロッコ・ボート・アイテム・矢は木・重量感知板・トリップワイヤー対応）
    if (bid === BLOCK_TYPES.STONE_PRESSURE_PLATE) return false;

    if (MinecartManager.isAnyMinecartInBox(minX, minY, minZ, maxX, maxY, maxZ)) return true;
    const boats = BoatManager.boats;
    for (let i = 0; i < boats.length; i++) {
        const b = boats[i];
        if (
            b.x + 0.6875 > minX && b.x - 0.6875 < maxX &&
            b.y + 0.5625 > minY && b.y < maxY &&
            b.z + 0.6875 > minZ && b.z - 0.6875 < maxZ
        ) {
            return true;
        }
    }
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

const _openTrappedChestCounts = new Map();

function getTrappedChestPower(wx, wy, wz) {
    if (_openTrappedChestCounts.size === 0) return 0;
    const cnt = _openTrappedChestCounts.get(encodeWorldBlockKey(wx | 0, wy | 0, wz | 0)) | 0;
    return cnt > 15 ? 15 : cnt;
}

function setTrappedChestOpenState(be, opened) {
    if (!be || !BLOCK_TYPES.TRAPPED_CHEST) return;
    const x = be.x | 0, y = be.y | 0, z = be.z | 0;
    const key = encodeWorldBlockKey(x, y, z);
    const prev = _openTrappedChestCounts.get(key) | 0;
    const isTrapped = (_getWorldBlockIdLoaded(x, y, z) === BLOCK_TYPES.TRAPPED_CHEST);
    if (!isTrapped && prev === 0) return;

    const next = opened ? (prev + 1) : Math.max(0, prev - 1);
    if (next === prev) return;
    if (next > 0) _openTrappedChestCounts.set(key, next);
    else _openTrappedChestCounts.delete(key);

    RedstoneEngine.onBlockChanged(x, y, z);
    notifyNeighborsNC(x, y, z);
    if (y > 0) notifyNeighborsNC(x, y - 1, z);
}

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
    canActivateChunk: canActivateChunkForSim,
    tickScheduler: TickScheduler,
    getCurrentTick: () => worldTickCount,
    isEntityOnBlock: isAnyEntityOnBlock,
    countEntitiesOnBlock: countEntitiesOnPlate,
    isArrowPressingButton: isArrowPressingButtonAt,
    onIgniteTnt: igniteTntBlock,
    getBlockEntity: (wx, wy, wz) => BlockEntityManager.get(wx, wy, wz),
    ensureBlockEntity: (wx, wy, wz, typeId) => BlockEntityManager.get(wx, wy, wz) || BlockEntityManager.create(wx, wy, wz, typeId),
    getTrappedChestPower,
    getContainerAnalogSignal: (wx, wy, wz) => {
        const sig = BlockEntityManager.getAnalogSignal(wx, wy, wz);
        if (sig >= 0) return sig;
        const raw = _getWorldRawLoaded(wx, wy, wz);
        if (raw <= 0) return -1;
        const bid = getRawBlockId(raw);
        if (BLOCK_TYPES.CAULDRON && bid === BLOCK_TYPES.CAULDRON) {
            return getBlockStateProp(bid, getRawLocalState(raw), "level") | 0;
        }
        if (BLOCK_TYPES.END_PORTAL_FRAME && bid === BLOCK_TYPES.END_PORTAL_FRAME) {
            const meta = getRawLocalState(raw);
            if (hasBlockStateProp(bid, "eye")) {
                return getBlockStateProp(bid, meta, "eye") ? 15 : 0;
            }
            return 0;
        }
        if (BLOCK_TYPES.DETECTOR_RAIL && bid === BLOCK_TYPES.DETECTOR_RAIL) {
            return MinecartManager.getContainerComparatorSignalInBox(wx + 0.1, wy, wz + 0.1, wx + 0.9, wy + 0.8, wz + 0.9);
        }
        return -1;
    },
    computeDaylightPower: computeDaylightDetectorPower,
    getSoundEngine: () => SoundEngine,
    onTorchBurnout: (wx, wy, wz) => {
        SoundEngine.play("block.redstone_torch.burnout", { x: wx + 0.5, y: wy + 0.5, z: wz + 0.5 });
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
    isHandlingScheduledTicks: () => isHandlingScheduledTicks,
    canActivateChunk: canActivateChunkForSim,
    onMoveEntities: pushEntitiesForMovingBlock,
    idToKey,
    keyToId,
    onBreakBlock: (wx, wy, wz, raw) => {
        const id = getRawBlockId(raw);
        if (id === BLOCK_TYPES.SKY || id === BLOCK_TYPES.WATER || id === BLOCK_TYPES.LAVA) return;
        const meta = getRawLocalState(raw);
        _particleCenterTmp.set(wx + 0.5, wy + 0.5, wz + 0.5);
        createMinecraftBreakParticles(_particleCenterTmp, id, 0.8, meta);
        if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
            const drops = LootTableEngine.resolveBlockDrops(id, meta);
            for (let d = 0; d < drops.length; d++) {
                ItemEntityManager.spawnBlockDrop(drops[d].blockId, wx, wy, wz, drops[d].count);
            }
        }
        BlockEntityManager.remove(wx, wy, wz);
    }
});

const MinecartManager = createMinecartManager({
    scene,
    chunkHeight: CHUNK_HEIGHT,
    blockTypes: BLOCK_TYPES,
    blockConfigFastArray: _blockConfigFastArray,
    isChunkLoaded: (cx, cz) => loadedChunks.has(encodeChunkKey(cx, cz)),
    getWorldRawLoaded: _getWorldRawLoaded,
    setBlockFromWorldTick,
    getWorldLightCell: _getWorldLightCell,
    lightLevelFactors: LIGHT_LEVEL_FACTORS,
    sharedSkyUniform: SHARED_SKY_UNIFORM,
    sharedGammaUniform: SHARED_GAMMA_UNIFORM,
    redstoneEngine: RedstoneEngine,
    tickScheduler: TickScheduler,
    getPlayer: () => player,
    getPlayerHeight: getCurrentPlayerHeight,
    getKeys: () => keys,
    getYaw: () => yaw,
    getSneakActive: () => sneakActive,
    getGameMode: () => PlayerData.data.gameMode,
    survivalMode: GAME_MODES.SURVIVAL,
    entityManager: EntityManager,
    getMaxStackSize: (key) => {
        const bid = keyToId(key);
        const cfg = bid > 0 ? getBlockConfiguration(bid) : null;
        return (cfg && Number.isInteger(cfg.maxStackSize) && cfg.maxStackSize > 0) ? cfg.maxStackSize : 64;
    },
    pullWorldItem: (minX, minY, minZ, maxX, maxY, maxZ, acceptFn) =>
        ItemEntityManager.pullItemInBox(minX, minY, minZ, maxX, maxY, maxZ, acceptFn),
    extractContainerAbove: (ax, ay, az, canAcceptFn) => {
        const aboveBE = BlockEntityManager.get(ax, ay, az);
        if (!aboveBE || (aboveBE.type !== "minecraft:furnace" && !Array.isArray(aboveBE.data?.slots))) {
            return null;
        }
        const item = BlockEntityManager.extractMatchingItem(ax, ay, az, canAcceptFn, "down");
        return { hasContainer: true, item };
    },
    onOpenCartContainer: (cart) => {
        if (!cart || !Array.isArray(cart.slots)) return;
        ContainerUI.open({
            key: `minecart:${cart.id}`,
            isMinecart: true,
            cart,
            type: cart.cartType === "chest" ? "minecraft:chest_minecart" : "minecraft:hopper_minecart",
            x: Math.floor(cart.x),
            y: Math.floor(cart.y),
            z: Math.floor(cart.z),
            data: { slots: cart.slots }
        });
    },
    onCartInventoryChanged: (cart) => {
        if (!cart) return;
        const cx = Math.floor(cart.x), cy = Math.floor(cart.y), cz = Math.floor(cart.z);
        if (BLOCK_TYPES.DETECTOR_RAIL && _getWorldBlockIdLoaded(cx, cy, cz) === BLOCK_TYPES.DETECTOR_RAIL) {
            RedstoneEngine.onComparatorSourceChanged(cx, cy, cz);
        }
    },
    onCartDisposed: (cart) => {
        if (isContainerOpen && ContainerUI.activeBlockEntity && ContainerUI.activeBlockEntity.cart === cart) {
            ContainerUI.close();
        }
    },
    onDropMinecart: (bx, by, bz, cartType = "rideable") => {
        const dropId = (cartType === "chest" && BLOCK_TYPES.CHEST_MINECART)
            ? BLOCK_TYPES.CHEST_MINECART
            : ((cartType === "hopper" && BLOCK_TYPES.HOPPER_MINECART)
                ? BLOCK_TYPES.HOPPER_MINECART
                : BLOCK_TYPES.MINECART);
        if (dropId) {
            ItemEntityManager.spawnBlockDrop(dropId, bx, by, bz, 1);
        }
    },
    onDropItemKey: (key, bx, by, bz, count, itemMeta = null) => {
        if (!key || count <= 0) return;
        let bid = keyToId(key);
        if (bid <= 0) bid = LootTableEngine.resolveItemNameToBlockId(key);
        if (bid > 0) ItemEntityManager.spawnBlockDrop(bid, bx, by, bz, count, itemMeta);
    },
    onDismount: () => InputController.clearSneakInput(),
    spawnEffectParticle,
    onMessage: addChatMessage
});

const FishingManager = createFishingManager({
    scene,
    chunkHeight: CHUNK_HEIGHT,
    blockTypes: BLOCK_TYPES,
    blockConfigFastArray: _blockConfigFastArray,
    getWorldRawLoaded: _getWorldRawLoaded,
    getPlayer: () => player,
    getPlayerEyeHeight,
    getCamera: () => camera,
    getYaw: () => yaw,
    getPitch: () => pitch,
    getCameraPerspective: () => cameraPerspective,
    onCastStateChanged: (isCast) => FirstPersonHand.setFishingCastState(isCast),
    getActiveBlockType: () => activeBlockType,
    getSelectedSlotItem: () => InventoryUI.getSelectedSlotItem(),
    getEntityManager: () => EntityManager,
    getItemEntityManager: () => ItemEntityManager,
    getBlockConfiguration,
    keyToId,
    isRainingAt: (wx, wy, wz) => WeatherSystem.isRainingAt(wx, wy, wz),
    onDamageRod: (cost) => {
        if (PlayerData.data.gameMode !== GAME_MODES.SURVIVAL) return;
        const res = InventoryUI.damageSelectedTool(cost);
        if (res && res.broken) addChatMessage("fishing_rod が壊れました", "#ffaa55");
    },
    onSpawnXpOrbs: (x, y, z, xp) => XpOrbManager.spawn(x, y, z, xp),
    spawnEffectParticle,
    addChatMessage
});

const BoatManager = createBoatManager({
    scene,
    chunkHeight: CHUNK_HEIGHT,
    blockTypes: BLOCK_TYPES,
    blockConfigFastArray: _blockConfigFastArray,
    isChunkLoaded: (cx, cz) => loadedChunks.has(encodeChunkKey(cx, cz)),
    getWorldRawLoaded: _getWorldRawLoaded,
    getWorldLightCell: _getWorldLightCell,
    lightLevelFactors: LIGHT_LEVEL_FACTORS,
    sharedSkyUniform: SHARED_SKY_UNIFORM,
    getPlayer: () => player,
    getKeys: () => keys,
    getSneakActive: () => sneakActive,
    getGameMode: () => PlayerData.data.gameMode,
    survivalMode: GAME_MODES.SURVIVAL,
    entityManager: EntityManager,
    onDropBoat: (bx, by, bz, woodType = "oak") => {
        const key = `${String(woodType || "oak").toUpperCase()}_BOAT`;
        const bid = keyToId(key) || BLOCK_TYPES.OAK_BOAT;
        if (bid) ItemEntityManager.spawnBlockDrop(bid, bx, by, bz, 1);
    },
    onDismount: () => InputController.clearSneakInput(),
    spawnEffectParticle
});

registerRailRedstoneRoles(RedstoneEngine, {
    getRaw: _getWorldRawLoaded,
    tickScheduler: TickScheduler,
    isAnyMinecartInBox: (minX, minY, minZ, maxX, maxY, maxZ) =>
        MinecartManager.isAnyMinecartInBox(minX, minY, minZ, maxX, maxY, maxZ)
});

registerDispenserRedstoneRoles(RedstoneEngine, {
    blockEntityManager: BlockEntityManager,
    chunkSaveManager: ChunkSaveManager,
    encodeChunkKey,
    tickScheduler: TickScheduler,
    itemEntityManager: ItemEntityManager,
    entityManager: EntityManager,
    minecartManager: MinecartManager,
    boatManager: BoatManager,
    flameEngine: FlameEngine,
    blockConfigFastArray: _blockConfigFastArray,
    getRaw: _getWorldRawLoaded,
    getBlockId: _getWorldBlockIdLoaded,
    setWorldBlock,
    setBlockFromWorldTick,
    keyToId,
    igniteTntBlock,
    isWaterVaporized: () => !!getDimensionConfig(currentDimension).waterVaporizes,
    growFeatureFromSapling,
    tryEquipArmorAt: (tx, ty, tz, item, cfg) => {
        const slotIdx = cfg.armorSlot;
        if (!player || SurvivalSystem.isDead() || PlayerData.data.gameMode === GAME_MODES.SPECTATOR || PlayerData.getArmorSlot(slotIdx)) {
            return false;
        }
        const aabb = getPlayerAABB(player.position);
        if (aabb.max.x <= tx || aabb.min.x >= tx + 1 || aabb.max.y <= ty || aabb.min.y >= ty + 1 || aabb.max.z <= tz || aabb.min.z >= tz + 1) {
            return false;
        }
        const maxDur = cfg.maxDurability || 0;
        const dur = Number.isInteger(item.durability) ? item.durability : (maxDur > 0 ? maxDur : null);
        PlayerData.setArmorSlot(slotIdx, item.key, dur, item.enchantments ?? null, item);
        InventoryUI.syncFromPlayerData();
        ContainerUI.updateSurvivalHUD(PlayerData.data, isEyeInWater);
        return true;
    },
    spawnEffectParticle,
    getSoundEngine: () => SoundEngine
});

registerNoteBlockSoundHandler((instrument, note, x, y, z) => {
    SoundEngine.playNoteSound(instrument, note, x, y, z);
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
    getDimension: () => currentDimension,
    isUltraWarm: () => !!getDimensionConfig(currentDimension).waterVaporizes,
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
        if (BLOCK_TYPES.NETHER_PORTAL && oldId === BLOCK_TYPES.NETHER_PORTAL) {
            const oldAxis = getBlockStateProp(BLOCK_TYPES.NETHER_PORTAL, getRawLocalState(oldRaw), "axis") || "x";
            _isClearingNetherPortal = true;
            try {
                clearConnectedNetherPortal(wx, wy, wz, oldAxis, _getWorldRawLoaded, setWorldBlock, BLOCK_TYPES, false);
            } finally {
                _isClearingNetherPortal = false;
            }
        }
        RedstoneEngine.onBlockChanged(wx, wy, wz);
    },
    onFluidReaction: (wx, wy, wz) => {
        SoundEngine.play("block.lava.extinguish", { x: wx + 0.5, y: wy + 0.5, z: wz + 0.5 });
        for (let i = 0; i < 8; i++) {
            spawnEffectParticle(
                "smoke",
                wx + Math.random(),
                wy + 1.05 + Math.random() * 0.2,
                wz + Math.random(),
                (Math.random() - 0.5) * 0.03,
                0.05 + Math.random() * 0.04,
                (Math.random() - 0.5) * 0.03,
                1.1
            );
        }
    }
});

const TextureAnimator = createTextureAnimator();

/**
 * 雨・雪を遮る最上段ブロックの直上 Y 座標を高速算出（Java Edition MOTION_BLOCKING 相当）
 */
function getRainBlockingTopY(wx, wz) {
    const vData = _getLoadedVoxelData(wx >> 4, wz >> 4);
    if (!vData) return CHUNK_HEIGHT;
    const colBase = ((wz & 15) << 8) | ((wx & 15) << 12);
    const { WATER, LAVA } = BLOCK_TYPES;

    let y = CHUNK_HEIGHT - 1;
    while (y >= 7) {
        if (
            (vData[colBase | y] | vData[colBase | (y - 1)] | vData[colBase | (y - 2)] | vData[colBase | (y - 3)] |
                vData[colBase | (y - 4)] | vData[colBase | (y - 5)] | vData[colBase | (y - 6)] | vData[colBase | (y - 7)]) !== 0
        ) {
            break;
        }
        y -= 8;
    }

    for (; y >= 0; y--) {
        const raw = vData[colBase | y];
        if (raw === 0) continue;
        const id = getRawBlockId(raw);
        if (_isOpaqueBlock[id] === 1 || _isLeavesBlock[id] === 1 || id === WATER || id === LAVA) {
            return y + 1;
        }
        const cfg = _blockConfigFastArray[id];
        if (cfg && cfg.collision !== false) {
            return y + 1;
        }
    }
    return 0;
}

const WeatherSystem = createWeatherSystem({
    scene,
    chunkHeight: CHUNK_HEIGHT,
    blockTypes: BLOCK_TYPES,
    getPlayerPosition: () => (player ? player.position : null),
    getBiomeAt: _getBiomeAt,
    getPrecipitationAt,
    getRainBlockingTopY,
    getWorldRawLoaded: _getWorldRawLoaded,
    getWorldLightCell: _getWorldLightCell,
    setWorldBlock: setWorldBlockNatural,
    isOpaqueBlock: _isOpaqueBlock,
    isLeavesBlock: _isLeavesBlock,
    setBlockStateProp,
    packRawBlock,
    getRawBlockId,
    getRawLocalState,
    spawnEffectParticle,
    getSkyLightFactor: () => SHARED_SKY_UNIFORM.value,
    onLightningStrike: (lx, ly, lz) => {
        SoundEngine.play("entity.lightning.thunder", { x: lx + 0.5, y: ly, z: lz + 0.5 });
        SoundEngine.play("entity.lightning.impact", { x: lx + 0.5, y: ly, z: lz + 0.5 });
        EntityManager.strikeEntitiesWithLightning(lx, ly, lz);
        if (player && PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
            const dx = player.position.x - (lx + 0.5);
            const dz = player.position.z - (lz + 0.5);
            if (
                Math.abs(dx) <= 3.3 &&
                Math.abs(dz) <= 3.3 &&
                player.position.y + getCurrentPlayerHeight() >= ly - 3.0 &&
                player.position.y <= ly + 6.0
            ) {
                if (PlayerData.data.fireTicks < 160) PlayerData.data.fireTicks = 160;
                damagePlayerFromMob(5, dx, dz, "雷");
            }
        }
    },
    addChatMessage
});

function setBlockFromWorldTick(wx, wy, wz, newRaw, forcePersist = false, emitPP = true) {
    if (wy < 0 || wy >= CHUNK_HEIGHT) return false;
    const cx = wx >> 4;
    const cz = wz >> 4;
    const lx = wx & 15;
    const lz = wz & 15;
    const key = encodeChunkKey(cx, cz);

    const dataArray = getOrHydrateLoadedVoxelData(key);
    if (!dataArray) return false;

    const idx = wy | (lz << 8) | (lx << 12);
    const oldRaw = dataArray[idx];
    const packed = newRaw & 0xFFFF;
    if (oldRaw === packed) return false;

    dataArray[idx] = packed;
    const oldBlockId = getRawBlockId(oldRaw);
    const newBlockId = getRawBlockId(packed);
    if (oldBlockId === newBlockId && newBlockId > 0) {
        const bCfg = _blockConfigFastArray[newBlockId];
        const role = bCfg ? bCfg.redstoneRole : null;
        if (role === "door" || role === "trapdoor" || role === "fence_gate") {
            const oldMeta = getRawLocalState(oldRaw);
            const newMeta = getRawLocalState(packed);
            const isUpperDoor = (role === "door" && hasBlockStateProp(newBlockId, "half") && getBlockStateProp(newBlockId, newMeta, "half") === "upper");
            if (!isUpperDoor && hasBlockStateProp(newBlockId, "open")) {
                const wasOpen = !!getBlockStateProp(newBlockId, oldMeta, "open");
                const isOpen = !!getBlockStateProp(newBlockId, newMeta, "open");
                if (wasOpen !== isOpen) {
                    const isIron = String(bCfg.name || "").includes("iron");
                    const evPrefix = role === "door"
                        ? (isIron ? "block.iron_door" : "block.wooden_door")
                        : (role === "trapdoor" ? (isIron ? "block.iron_trapdoor" : "block.wooden_trapdoor") : "block.fence_gate");
                    SoundEngine.play(`${evPrefix}.${isOpen ? "open" : "close"}`, {
                        x: wx + 0.5, y: wy + 0.5, z: wz + 0.5
                    });
                }
            }
        } else if (role === "tripwire_hook") {
            const oldMeta = getRawLocalState(oldRaw);
            const newMeta = getRawLocalState(packed);
            const wasPow = !!getBlockStateProp(newBlockId, oldMeta, "powered");
            const isPow = !!getBlockStateProp(newBlockId, newMeta, "powered");
            const wasAtt = !!getBlockStateProp(newBlockId, oldMeta, "attached");
            const isAtt = !!getBlockStateProp(newBlockId, newMeta, "attached");
            if (wasPow !== isPow) {
                SoundEngine.play(isPow ? "block.tripwire.click_on" : "block.tripwire.click_off", {
                    x: wx + 0.5, y: wy + 0.5, z: wz + 0.5
                });
            } else if (!wasAtt && isAtt) {
                SoundEngine.play("block.tripwire.attach", {
                    x: wx + 0.5, y: wy + 0.5, z: wz + 0.5
                });
            }
        }
    }
    if (_isOpaqueBlock[oldBlockId] !== _isOpaqueBlock[newBlockId]) {
        markChunkSectionVisDirty(key, wy >> 4);
    }
    // ブロック種自体が変わった時のみ BlockEntity を破棄（書き換え後に中身を安全にドロップ）
    if (oldBlockId !== newBlockId) {
        BlockEntityManager.remove(wx, wy, wz);
    }
    bumpChunkEditVersion(key);
    let shouldPersist = forcePersist;
    if (!shouldPersist && !ChunkSaveManager.playerModifiedKeys.has(key)) {
        if (_isLeavesBlock[oldBlockId] === 1 && newBlockId === BLOCK_TYPES.SKY) {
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
        DecorationWorkerPool.markPlayerModified(key);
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
    if (oldBlockId !== newBlockId) {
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

/**
 * 苗木成長をワールド生成の Features (features.js) へ統一して実行する共通ブリッジ
 * - 葉の配置時は既存建築ブロック（石・木材・チェスト等）を絶対に上書きしない
 * - すべての変更を setBlockFromWorldTick 経由で永続保存＆光源＆チャンク更新する
 */
function growFeatureFromSapling(featureName, wx, wy, wz) {
    const featureFn = Features[featureName];
    if (typeof featureFn !== "function") return false;

    const {
        SKY, TALLGRASS, VINE,
        SAPLING_OAK, SAPLING_BIRCH, SAPLING_SPRUCE,
        LEAVES_OAK, LEAVES_BIRCH, LEAVES_SPRUCE
    } = BLOCK_TYPES;
    const isReplaceable = (id) => (
        id === SKY ||
        id === TALLGRASS ||
        id === VINE ||
        (SAPLING_OAK && id === SAPLING_OAK) ||
        (SAPLING_BIRCH && id === SAPLING_BIRCH) ||
        (SAPLING_SPRUCE && id === SAPLING_SPRUCE)
    );

    const safeSetter = (bx, by, bz, packed, allowOverwrite) => {
        const curId = _getWorldBlockIdLoaded(bx, by, bz);
        if (curId < 0) return;
        if (allowOverwrite) {
            setBlockFromWorldTick(bx, by, bz, packed, true);
        } else if (
            isReplaceable(curId) ||
            curId === LEAVES_OAK ||
            (LEAVES_BIRCH && curId === LEAVES_BIRCH) ||
            (LEAVES_SPRUCE && curId === LEAVES_SPRUCE)
        ) {
            if (isReplaceable(curId)) {
                setBlockFromWorldTick(bx, by, bz, packed, true);
            }
        }
    };

    return !!featureFn(
        wx | 0,
        wy | 0,
        wz | 0,
        safeSetter,
        Math.random(),
        _getWorldBlockIdLoaded,
        wx | 0,
        wz | 0,
        { fromSapling: true, seedSalt: nextTickRng() }
    );
}

function decayBlockFromRandomTick(wx, wy, wz, blockId, state) {
    if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
        const drops = LootTableEngine.resolveBlockDrops(blockId, state);
        for (let i = 0; i < drops.length; i++) {
            ItemEntityManager.spawnBlockDrop(drops[i].blockId, wx, wy, wz, drops[i].count);
        }
    }
    setWorldBlock(wx, wy, wz, BLOCK_TYPES.SKY, { persist: false });
}

// Java Edition 1.10 World#calculateSkylightSubtracted 準拠 (0: 晴天昼 .. 11: 真夜中)
function computeSkyDarken(time) {
    let f = ((time % TICKS_PER_DAY) / TICKS_PER_DAY) - 0.25;
    if (f < 0) f += 1.0;
    const f1 = 1.0 - (Math.cos(f * Math.PI) + 1.0) * 0.5;
    const angle = f + (f1 - f) / 3.0;
    let d0 = 1.0 - (Math.cos(angle * Math.PI * 2.0) * 2.0 + 0.5);
    if (d0 < 0.0) d0 = 0.0;
    else if (d0 > 1.0) d0 = 1.0;

    let brightness = 1.0 - d0;
    if (WeatherSystem.isRaining()) brightness *= (1.0 - 5.0 / 16.0);
    if (WeatherSystem.isThundering()) brightness *= (1.0 - 5.0 / 16.0);
    return Math.round((1.0 - brightness) * 11.0) | 0;
}

// ランダムTickフック用再利用コンテキスト（ゼロGC）
const _randomTickCtx = {
    x: 0,
    y: 0,
    z: 0,
    blockId: 0,
    state: 0,
    raw: 0,
    skyDarken: 0,
    chunkHeight: CHUNK_HEIGHT,
    getBlockId: _getWorldBlockIdLoaded,
    getRaw: _getWorldRawLoaded,
    getLightOpacity: getBlockLightOpacity,
    getLightLevel: _getWorldLightCell,
    setBlock: setBlockFromWorldTick,
    setWorldBlock,
    decayBlock: decayBlockFromRandomTick,
    nextRng: nextTickRng,
    growFeature: growFeatureFromSapling,
    isRainingAt: (wx, wy, wz) => WeatherSystem.isRainingAt(wx, wy, wz)
};

// Java Edition ServerLevel#tickChunk 準拠: 実ブロックが存在する 16x16x16 セクションごとに randomTickSpeed=3 回サンプル (全高度 Y=1..255 対応)
const RANDOM_TICK_SPEED = 3;
let _randomTickCursor = 0;

function processRandomTicks(pCx, pCz) {
    _randomTickCtx.skyDarken = computeSkyDarken(gameTime);
    const simDist = simulationDistance | 0;
    const span = simDist * 2 + 1;
    const totalCandidates = span * span;
    const maxChunksPerTick = 48;
    let chunksSampled = 0;

    const startIdx = _randomTickCursor % totalCandidates;
    let step = 0;

    for (; step < totalCandidates && chunksSampled < maxChunksPerTick; step++) {
        const idx = (startIdx + step) % totalCandidates;
        const cx = pCx + (((idx / span) | 0) - simDist);
        const cz = pCz + ((idx % span) - simDist);
        const key = encodeChunkKey(cx, cz);

        const chunkObj = loadedChunks.get(key);
        if (!chunkObj) continue;
        const vData = ChunkSaveManager.modifiedChunks.get(key);
        if (!vData) continue;

        const baseX = cx << 4;
        const baseZ = cz << 4;
        const sections = chunkObj.userData.sections;
        const isMergedFar = !!chunkObj.userData.mergedFar;

        let syMin = 0;
        let syMax = SECTIONS_PER_CHUNK - 1;
        if (isMergedFar && chunkObj.userData.boundingBox) {
            const bbox = chunkObj.userData.boundingBox;
            syMin = Math.max(0, Math.floor((bbox.min.y - BEDROCK_LEVEL) / SECTION_HEIGHT));
            syMax = Math.min(SECTIONS_PER_CHUNK - 1, Math.floor((bbox.max.y - 1 - BEDROCK_LEVEL) / SECTION_HEIGHT));
        }

        for (let sy = syMin; sy <= syMax; sy++) {
            if (!isMergedFar && sections && !sections[sy]) continue;
            const yBase = sy << 4;

            for (let s = 0; s < RANDOM_TICK_SPEED; s++) {
                const r = nextTickRng();
                const lx = r & 15;
                const lz = (r >>> 4) & 15;
                const ly = yBase | ((r >>> 8) & 15);
                if (ly <= 0) continue;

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
        }

        chunksSampled++;
    }

    _randomTickCursor = (startIdx + step) % totalCandidates;
}

let _playerStepDistAccum = 0;

/**
 * 固定 20 TPS 物理シミュレーション 1ステップ実行（Minecraft Java Edition 準拠）
 */
function runPhysicsStep() {
    hurtCamPrevTicks = hurtCamTicks;
    if (hurtCamTicks > 0) hurtCamTicks--;

    player.prevPosition.copy(player.position);
    if (SurvivalSystem.isSleeping() || SurvivalSystem.isDead()) {
        if (MinecartManager.isPlayerRiding()) MinecartManager.dismountPlayer();
        if (BoatManager.isPlayerRiding()) BoatManager.dismountPlayer();
        player.velocity.set(0, 0, 0);
        lastTrackedPlayerHealth = PlayerData.data.health;
        return;
    }
    if (BoatManager.isPlayerRiding()) {
        if (sneakActive || keys["shift"]) {
            BoatManager.dismountPlayer();
        } else {
            BoatManager.syncRidingPlayerPosition(player);
            PlayerData.data.fallDistance = 0;
            PlayerAvatar.stepTick();
            return;
        }
    }
    if (MinecartManager.isPlayerRiding()) {
        if (sneakActive || keys["shift"]) {
            MinecartManager.dismountPlayer();
        } else {
            MinecartManager.syncRidingPlayerPosition(player);
            PlayerData.data.fallDistance = 0;
            PlayerAvatar.stepTick();
            return;
        }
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
        SoundEngine.play("entity.player.splash");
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

    // Java Edition 準拠: 弓引き絞り中・食事中はゲームモード問わずダッシュ不可、サバイバル時は満腹度 6 (肉3個) 以下も不可
    if (
        SurvivalSystem.isActionBlockingSprint() ||
        (PlayerData.data.gameMode === GAME_MODES.SURVIVAL && PlayerData.data.foodLevel <= 6)
    ) {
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

    // サバイバルモード時の落下ダメージ計算（Java Edition 準拠: 3マス超で1ダメージ/マス、水中・ハシゴ・スライム反発は0）
    if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL && !flightMode && !wasUnderwater && !PhysicsEngine.isOnLadder()) {
        if (wasInLava) {
            PlayerData.data.fallDistance *= 0.5;
        }
        if (PhysicsEngine.didBounceOnSlime()) {
            PlayerData.data.fallDistance = 0;
        } else if (!player.onGround && player.velocity.y < 0) {
            const dy = player.prevPosition.y - player.position.y;
            if (dy > 0) PlayerData.data.fallDistance += dy;
        } else if (player.onGround && !prevOnGround) {
            const landedOnSlimeNoSneak = !sneakActive && PhysicsEngine.isOnSlimeBlock();
            // Java Edition FarmBlock#fallOn 準拠: ジャンプ・高所から耕地へ着地すると土へ戻る
            if (PlayerData.data.fallDistance > 0.75 && BLOCK_TYPES.FARMLAND) {
                const fx = Math.floor(player.position.x);
                const fy = Math.floor(player.position.y - 0.1);
                const fz = Math.floor(player.position.z);
                if (_getWorldBlockIdLoaded(fx, fy, fz) === BLOCK_TYPES.FARMLAND) {
                    setWorldBlock(fx, fy, fz, BLOCK_TYPES.DIRT);
                }
            }
            if (!landedOnSlimeNoSneak) {
                const rawFallDmg = Math.floor(PlayerData.data.fallDistance - 3.0);
                if (rawFallDmg > 0) {
                    const dmg = applyArmorMitigation(rawFallDmg, true, "fall");
                    PlayerData.data.health = Math.max(0, PlayerData.data.health - dmg);
                    SoundEngine.play(rawFallDmg > 4 ? "entity.player.big_fall" : "entity.player.small_fall");
                    const dmgDisp = Math.round(dmg * 10) / 10;
                    addChatMessage(`落下ダメージ -${dmgDisp} (HP: ${Math.ceil(PlayerData.data.health)}/20)`, "#ff5555");
                    if (PlayerData.data.health <= 0) {
                        SurvivalSystem.handlePlayerDeath("高いところから落ちた");
                    }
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
            if (horizSpd > 0.04 && (physicsStepCounter % 8) === 0) {
                SoundEngine.play("entity.player.swim", { minIntervalMs: 320 });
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
                const belowCfg = _blockConfigFastArray[belowId];
                if (horizSpd > 0.01 && !sneakActive) {
                    _playerStepDistAccum += horizSpd;
                    if (_playerStepDistAccum >= 1.65) {
                        _playerStepDistAccum = 0;
                        SoundEngine.playBlockSound(belowCfg, "step");
                    }
                }
                if (dashActive && horizSpd > 0.14 && (physicsStepCounter & 1) === 0) {
                    spawnBlockSprintParticle(player.position.x, player.position.y, player.position.z, belowId, 1, 0.9);
                }
                if (!prevOnGround && (player.prevPosition.y - player.position.y) > 0.28) {
                    spawnBlockSprintParticle(player.position.x, player.position.y, player.position.z, belowId, 6, 1.15);
                    SoundEngine.playBlockSound(belowCfg, "fall");
                }
            }
        }
    }

    // サバイバル時: Java Edition 準拠 環境ダメージ統合（溶岩・炎・延焼・窒息・溺死・サボテン）
    if (envHurtInvulnTicks > 0) envHurtInvulnTicks--;

    if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
        const applyEnvDamage = (amount, message, ignoreCooldown = false, bypassArmor = false, damageType = "generic") => {
            if (!ignoreCooldown && envHurtInvulnTicks > 0) return false;
            envHurtInvulnTicks = 10; // Java Edition 無敵時間 10 ticks (0.5秒)
            const finalDmg = applyArmorMitigation(amount, bypassArmor, damageType);
            PlayerData.data.health = Math.max(0, PlayerData.data.health - finalDmg);
            SoundEngine.play("entity.player.hurt");
            const dmgDisp = Math.round(finalDmg * 10) / 10;
            addChatMessage(`${message} -${dmgDisp} (HP: ${Math.ceil(PlayerData.data.health)}/20)`, "#ff5555");
            if (PlayerData.data.health <= 0) {
                SurvivalSystem.handlePlayerDeath(message);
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
        let cauldronLevel = 0;
        let cauldronX = 0, cauldronY = 0, cauldronZ = 0, cauldronMeta = 0;

        for (let y = iy0; y <= iy1; y++) {
            for (let x = ix0; x <= ix1; x++) {
                for (let z = iz0; z <= iz1; z++) {
                    const raw = _getWorldRawLoaded(x, y, z);
                    if (raw <= 0) continue;
                    const bid = getRawBlockId(raw);
                    if (bid === BLOCK_TYPES.WATER) touchedWater = true;
                    else if (bid === BLOCK_TYPES.LAVA) touchedLava = true;
                    else if (BLOCK_TYPES.FIRE && bid === BLOCK_TYPES.FIRE) touchedFire = true;
                    else if (BLOCK_TYPES.CACTUS && bid === BLOCK_TYPES.CACTUS) touchedCactus = true;
                    else if (
                        cauldronLevel === 0 &&
                        BLOCK_TYPES.CAULDRON &&
                        bid === BLOCK_TYPES.CAULDRON &&
                        PlayerData.data.fireTicks > 0
                    ) {
                        const cMeta = getRawLocalState(raw);
                        const cLvl = getBlockStateProp(bid, cMeta, "level") | 0;
                        if (
                            cLvl > 0 &&
                            aabb.max.x > x + 2 / 16 && aabb.min.x < x + 14 / 16 &&
                            aabb.max.z > z + 2 / 16 && aabb.min.z < z + 14 / 16 &&
                            aabb.min.y < y + (6 + 3 * cLvl) / 16
                        ) {
                            cauldronLevel = cLvl;
                            cauldronX = x; cauldronY = y; cauldronZ = z; cauldronMeta = cMeta;
                        }
                    }
                }
            }
        }

        // 1. 水・雨・水入り大釜に触れたら即消火（Java Edition Entity#isInWaterOrRain / BlockCauldron 準拠）
        if (touchedWater || wasUnderwater) {
            PlayerData.data.fireTicks = 0;
        } else if (PlayerData.data.fireTicks > 0 && WeatherSystem.isRaining()) {
            const rx = Math.floor(player.position.x);
            const rz = Math.floor(player.position.z);
            const footY = Math.floor(player.position.y);
            const headBlockY = Math.floor(player.position.y + getCurrentPlayerHeight());
            if (WeatherSystem.isRainingAt(rx, footY, rz) || WeatherSystem.isRainingAt(rx, headBlockY, rz)) {
                PlayerData.data.fireTicks = 0;
            }
        } else if (cauldronLevel > 0 && !touchedLava && !touchedFire && PlayerData.data.fireTicks > 0) {
            PlayerData.data.fireTicks = 0;
            const cId = BLOCK_TYPES.CAULDRON;
            const nextMeta = setBlockStateProp(cId, cauldronMeta, "level", cauldronLevel - 1);
            setWorldBlock(cauldronX, cauldronY, cauldronZ, packRawBlock(cId, nextMeta));
            SoundEngine.play("block.lava.extinguish", { x: cauldronX + 0.5, y: cauldronY + 0.5, z: cauldronZ + 0.5 });
            for (let p = 0; p < 6; p++) {
                spawnEffectParticle(
                    "smoke",
                    cauldronX + 0.2 + Math.random() * 0.6,
                    cauldronY + (6 + 3 * cauldronLevel) / 16 + Math.random() * 0.15,
                    cauldronZ + 0.2 + Math.random() * 0.6,
                    0, 0.04, 0, 0.9
                );
            }
        }

        // 2. 溶岩ダメージ (4 dmg / 10 ticks + 15秒延焼)
        if (touchedLava) {
            if (PlayerData.data.fireTicks < 300) PlayerData.data.fireTicks = 300;
            applyEnvDamage(4, "溶岩で泳ごうとした", false, false, "fire");
        }
        // 3. 炎ブロック接触ダメージ (1 dmg / 10 ticks + 8秒延焼)
        else if (touchedFire) {
            if (PlayerData.data.fireTicks < 160) PlayerData.data.fireTicks = 160;
            applyEnvDamage(1, "炎に焼かれた", false, false, "fire");
        }

        // 4. 延焼継続ダメージ (1 dmg / 20 ticks)
        if (PlayerData.data.fireTicks > 0) {
            PlayerData.data.fireTicks--;
            if (!touchedLava && !touchedFire && (PlayerData.data.fireTicks % 20) === 0 && PlayerData.data.fireTicks > 0) {
                applyEnvDamage(1, "火傷でダメージ", true, true, "fire");
            }
        }

        // 5. サボテン接触ダメージ (1 dmg / 10 ticks)
        if (touchedCactus) {
            applyEnvDamage(1, "サボテンに刺さった");
        }

        // 5.5. マグマブロック踏みつけダメージ (Java Edition 1.10 準拠: スニーク・飛行時は回避、1 dmg / 10 ticks)
        if (
            BLOCK_TYPES.MAGMA &&
            player.onGround &&
            !flightMode &&
            !sneakActive
        ) {
            const standId = _getWorldBlockIdLoaded(
                Math.floor(player.position.x),
                Math.floor(player.position.y - 0.2),
                Math.floor(player.position.z)
            );
            if (standId === BLOCK_TYPES.MAGMA) {
                applyEnvDamage(1, "床は溶岩だった", false, false, "fire");
            }
        }

        // 6. 窒息ダメージ (Java Edition Entity#isInWall 準拠: 目線周囲が固体フルブロックに埋没)
        const eyeY = player.position.y + getPlayerEyeHeight();
        const sx0 = Math.floor(player.position.x - 0.22) | 0;
        const sx1 = Math.floor(player.position.x + 0.22) | 0;
        const sy0 = Math.floor(eyeY - 0.04) | 0;
        const sy1 = Math.floor(eyeY + 0.04) | 0;
        const sz0 = Math.floor(player.position.z - 0.22) | 0;
        const sz1 = Math.floor(player.position.z + 0.22) | 0;
        let isSuffocating = false;
        const eyeInWater = (PhysicsEngine.getFluidIdAtPoint(player.position.x, eyeY, player.position.z) === BLOCK_TYPES.WATER);

        wallScan: for (let y = sy0; y <= sy1; y++) {
            for (let x = sx0; x <= sx1; x++) {
                for (let z = sz0; z <= sz1; z++) {
                    if (isOpaqueFullRaw(_getWorldRawStable(x, y, z))) {
                        isSuffocating = true;
                        break wallScan;
                    }
                }
            }
        }

        if (isSuffocating) {
            applyEnvDamage(1, "壁の中で窒息した", false, true, "suffocation");
        }

        // 7. 水中窒息（溺死）ダメージ (水中呼吸エンチャントで酸素減少確率 1/(lv+1))
        isEyeInWater = eyeInWater;
        if (eyeInWater) {
            const respLv = getEnchantmentLevel(PlayerData.getArmorSlot(0), "respiration");
            if (respLv <= 0 || Math.random() < (1.0 / (respLv + 1))) {
                PlayerData.data.air -= 1;
            }
            if (PlayerData.data.air <= -20) {
                PlayerData.data.air = 0;
                applyEnvDamage(2, "溺れた", true, true, "drown");
            }
        } else if (PlayerData.data.air < PlayerData.data.maxAir) {
            PlayerData.data.air = PlayerData.data.maxAir;
        }
    } else {
        isEyeInWater = false;
        PlayerData.data.fireTicks = 0;
        PlayerData.data.air = PlayerData.data.maxAir;
    }

    // 落下・溶岩・炎・サボテン・窒息・溺死・空腹など全ダメージ源で被弾カメラ揺れを発火
    if (PlayerData.data.health < lastTrackedPlayerHealth - 1e-4) {
        triggerHurtCameraShake(0, 0);
    }
    lastTrackedPlayerHealth = PlayerData.data.health;

    stepPlayerPortalCheck();
    PlayerAvatar.stepTick();
    BlockInteraction.resetLastPlacedIfOnGround();
}

let portalTimeTicks = 0;
let mustLeavePortal = false;

function stepPlayerPortalCheck() {
    if (isSwitchingDimension || !player) return;
    const netherPortalId = BLOCK_TYPES.NETHER_PORTAL;
    const endPortalId = BLOCK_TYPES.END_PORTAL;
    if (!netherPortalId && !endPortalId) return;

    const aabb = getPlayerAABB(player.position);
    const eps = 0.01;
    const ix0 = Math.floor(aabb.min.x + eps) | 0;
    const ix1 = Math.floor(aabb.max.x - eps) | 0;
    const iy0 = Math.floor(aabb.min.y + eps) | 0;
    const iy1 = Math.floor(aabb.max.y - eps) | 0;
    const iz0 = Math.floor(aabb.min.z + eps) | 0;
    const iz1 = Math.floor(aabb.max.z - eps) | 0;

    let inNether = false;
    let inEnd = false;
    for (let y = iy0; y <= iy1; y++) {
        for (let x = ix0; x <= ix1; x++) {
            for (let z = iz0; z <= iz1; z++) {
                const bid = _getWorldBlockIdLoaded(x, y, z);
                if (netherPortalId && bid === netherPortalId) inNether = true;
                else if (endPortalId && bid === endPortalId) inEnd = true;
            }
        }
    }

    if (!inNether && !inEnd) {
        mustLeavePortal = false;
        portalTimeTicks = 0;
        return;
    }
    if (mustLeavePortal) return;

    if (inEnd) {
        portalTimeTicks = 0;
        const destDim = (currentDimension === DIMENSION_IDS.THE_END)
            ? DIMENSION_IDS.OVERWORLD
            : DIMENSION_IDS.THE_END;
        switchDimension(destDim, null, { viaPortal: "end" }).catch((err) => {
            console.warn("[Portal] End transition error:", err);
        });
        return;
    }

    portalTimeTicks++;
    const requiredTicks = (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) ? 80 : 10;
    if (portalTimeTicks >= requiredTicks) {
        portalTimeTicks = 0;
        const destDim = (currentDimension === DIMENSION_IDS.NETHER)
            ? DIMENSION_IDS.OVERWORLD
            : DIMENSION_IDS.NETHER;
        switchDimension(destDim, null, { viaPortal: "nether" }).catch((err) => {
            console.warn("[Portal] Nether transition error:", err);
        });
    }
}

function _entityStepSetState(nextMeta) {
    const sx = _entityStepCtx.x;
    const sy = _entityStepCtx.y;
    const sz = _entityStepCtx.z;
    const sid = _entityStepCtx.blockId;
    const scfg = _entityStepCtx.cfg;
    const packed = packRawBlock(sid, nextMeta);
    if (setBlockFromWorldTick(sx, sy, sz, packed, true)) {
        if (scfg.redstoneRole === "pressure_plate") {
            if (scfg.plateMaxWeight > 0) {
                if ((getBlockStateProp(sid, nextMeta, "power") | 0) > 0) {
                    SoundEngine.play("block.stone_pressureplate.click_on", {
                        x: sx + 0.5, y: sy + 0.5, z: sz + 0.5, pitch: 0.9
                    });
                }
            } else if (getBlockStateProp(sid, nextMeta, "powered")) {
                const isWood = String(scfg.name || "").includes("oak");
                SoundEngine.play(isWood ? "block.wood_pressureplate.click_on" : "block.stone_pressureplate.click_on", {
                    x: sx + 0.5, y: sy + 0.5, z: sz + 0.5
                });
            }
        }
        RedstoneEngine.onBlockChanged(sx, sy, sz);
    }
}

function _entityStepScheduleTick(delay, type = "redstone_device", priority = 0, payload = 0) {
    TickScheduler.schedule(_entityStepCtx.x, _entityStepCtx.y, _entityStepCtx.z, delay, type, priority, payload);
}

const _entityStepCtx = {
    x: 0,
    y: 0,
    z: 0,
    blockId: 0,
    state: 0,
    cfg: null,
    getRaw: _getWorldRawLoaded,
    setBlock: setWorldBlock,
    setState: _entityStepSetState,
    scheduleTick: _entityStepScheduleTick,
    scheduleAt: _scheduleRedstoneTickAt,
    notifyRedstone: _notifyRedstoneAt,
    countEntities: countEntitiesOnPlate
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
    cfg.onEntityStep(_entityStepCtx);
}

/**
 * プレイヤー＋全モブの足元と重なるブロックの onEntityStep フックを実行（感圧板・トリップワイヤー・木のボタン等）
 */
function processEntityBlockSteps() {
    if (player) {
        const aabb = getPlayerAABB(player.position);
        const ix0 = Math.floor(aabb.min.x) | 0, ix1 = Math.floor(aabb.max.x) | 0;
        const iy0 = Math.floor(aabb.min.y) | 0, iy1 = Math.floor(aabb.max.y) | 0;
        const iz0 = Math.floor(aabb.min.z) | 0, iz1 = Math.floor(aabb.max.z) | 0;
        for (let x = ix0; x <= ix1; x++) {
            for (let z = iz0; z <= iz1; z++) {
                for (let y = iy0; y <= iy1; y++) {
                    triggerEntityStepAt(x, y, z);
                }
            }
        }
    }

    const ents = EntityManager.entities;
    for (let i = 0; i < ents.length; i++) {
        const e = ents[i];
        const ex = Math.floor(e.x), ez = Math.floor(e.z);
        const ey0 = Math.floor(e.y);
        const ey1 = Math.floor(e.y + Math.max(0.1, (e.def?.height || 1.0) - 0.05));
        for (let ey = ey0; ey <= ey1; ey++) {
            triggerEntityStepAt(ex, ey, ez);
        }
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

    const carts = MinecartManager.carts;
    for (let i = 0; i < carts.length; i++) {
        const c = carts[i];
        triggerEntityStepAt(Math.floor(c.x), Math.floor(c.y), Math.floor(c.z));
    }

    const boats = BoatManager.boats;
    for (let i = 0; i < boats.length; i++) {
        const b = boats[i];
        const by = Math.floor(b.y);
        const bx0 = Math.floor(b.x - 0.6875) | 0, bx1 = Math.floor(b.x + 0.6875) | 0;
        const bz0 = Math.floor(b.z - 0.6875) | 0, bz1 = Math.floor(b.z + 0.6875) | 0;
        for (let bx = bx0; bx <= bx1; bx++) {
            for (let bz = bz0; bz <= bz1; bz++) {
                triggerEntityStepAt(bx, by, bz);
            }
        }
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
    if (!cfg || cfg.redstoneRole !== "button" || cfg.arrowsCanPress !== true) return;
    if (!hasBlockStateProp(id, "powered")) return;

    const meta = getRawLocalState(raw);
    const holdTicks = cfg.buttonPressTicks ?? cfg.buttonHoldTicks ?? 30;
    if (!getBlockStateProp(id, meta, "powered")) {
        const nextMeta = setBlockStateProp(id, meta, "powered", true);
        if (setBlockFromWorldTick(x, y, z, packRawBlock(id, nextMeta), true)) {
            SoundEngine.play("block.wood_button.click_on", { x: x + 0.5, y: y + 0.5, z: z + 0.5 });
            RedstoneEngine.onBlockChanged(x, y, z, raw);
        }
    }
    TickScheduler.schedule(x, y, z, holdTicks, "redstone_device", 0, 0);
}

let _ambientParticleFlags = null;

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
        TORCH, FURNACE, LAVA, FIRE, SKY, MOB_SPAWNER,
        REDSTONE_TORCH, REDSTONE_WIRE, REDSTONE_REPEATER_ON, REDSTONE_BLOCK
    } = BLOCK_TYPES;

    if (!_ambientParticleFlags) {
        _ambientParticleFlags = new Uint8Array(MAX_BLOCK_IDS);
        const ids = [
            TORCH, FURNACE, LAVA, FIRE, MOB_SPAWNER,
            REDSTONE_TORCH, REDSTONE_WIRE, REDSTONE_REPEATER_ON, REDSTONE_BLOCK
        ];
        for (let k = 0; k < ids.length; k++) {
            const bid = ids[k];
            if (bid > 0 && bid < MAX_BLOCK_IDS) _ambientParticleFlags[bid] = 1;
        }
    }
    const ambFlags = _ambientParticleFlags;

    for (let i = 0; i < 28; i++) {
        const r = nextTickRng();
        const wx = px + ((r % 29) - 14);
        const wz = pz + ((((r >>> 6) | 0) % 29) - 14);
        const wy = py + ((((r >>> 12) | 0) % 17) - 8);
        if (wy < 1 || wy >= CHUNK_HEIGHT - 1) continue;

        const raw = _getWorldRawLoaded(wx, wy, wz);
        if (raw <= 0) continue;
        const id = getRawBlockId(raw);
        if (ambFlags[id] === 0) continue;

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
        } else if (MOB_SPAWNER && id === MOB_SPAWNER) {
            if (Math.random() < 0.45) {
                const sx = wx + Math.random();
                const sy = wy + Math.random();
                const sz = wz + Math.random();
                spawnEffectParticle("smoke", sx, sy, sz, 0, 0, 0, 0.9);
                spawnEffectParticle("flame", sx, sy, sz, 0, 0, 0, 0.9);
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
        if (getDimensionConfig(currentDimension).hasWeather) {
            WeatherSystem.tick();
        }
        TextureAnimator.tick();

        // Java Edition 1.10.2 WorldServer#tick() 準拠のフェーズ順:
        // Phase 1: 予約ブロック Tick（リピーター・トーチ・コンパレーター・ボタン・ディスペンサー・流体）
        isHandlingScheduledTicks = true;
        try {
            TickScheduler.processTick(worldTickCount);
        } finally {
            isHandlingScheduledTicks = false;
        }
        // Phase 2: ランダム Tick
        processRandomTicks(pCx, pCz);
        // Phase 3: ピストン BlockEvent 実行
        PistonEngine.runBlockEvents(worldTickCount);
        // Phase 4: エンティティ更新 ＆ 感圧板・トリップワイヤー・木のボタン接触判定
        EntityManager.tick();
        FallingBlockManager.tick();
        ItemEntityManager.tick();
        XpOrbManager.tick();
        MinecartManager.tick();
        BoatManager.tick();
        FishingManager.tick();
        processEntityBlockSteps();
        // Phase 5: TileEntity 更新（Java 1.10.2 準拠: 既存のホッパー・かまど等 -> 新規生成された移動中ブロック2gt到着確定）
        BlockEntityManager.tick();
        PistonEngine.tickMovingBlocks(worldTickCount);

        stepPlayerHungerAndRegen();
        spawnAmbientBlockParticles();
        ContainerUI.refreshIfOpen();
        ContainerUI.updateSurvivalHUD(PlayerData.data, isEyeInWater);
        if ((worldTickCount - lastAutoSaveTick) >= AUTOSAVE_INTERVAL_TICKS) {
            tryBackgroundAutoSave();
        }
    } finally {
        isInsideWorldTick = false;
    }
}

function isOpaqueBlockAtCameraPos(wx, wy, wz) {
    return isOpaqueFullRaw(_getWorldRawStable(Math.floor(wx), Math.floor(wy), Math.floor(wz)));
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

let lastCpuFrameMs = 4.0;
let emaFrameMs = 16.67;
let maxFpsCap = 0;
let lastRenderedFrameMs = 0;

function animate() {
    requestAnimationFrame(animate);
    if (isSwitchingDimension) {
        clock.getDelta();
        physicsAccumulator = 0;
        worldTickAccumulator = 0;
        return;
    }
    const frameCpuStart = performance.now();
    if (maxFpsCap > 0) {
        const targetMs = 1000.0 / maxFpsCap;
        const minInterval = targetMs - Math.min(1.5, targetMs * 0.12);
        if ((frameCpuStart - lastRenderedFrameMs) < minInterval) {
            return;
        }
        lastRenderedFrameMs = frameCpuStart;
    }

    let delta = clock.getDelta();
    const rawFrameMs = delta * 1000.0;
    if (rawFrameMs >= 3.0 && rawFrameMs <= 50.0) {
        emaFrameMs = emaFrameMs * 0.9 + rawFrameMs * 0.1;
    }
    if (delta > 0.1) delta = 0.1; // タブ復帰・スパイク対策
    const now = frameCpuStart;
    const isHighRefresh = (emaFrameMs < 11.5) && (maxFpsCap === 0 || maxFpsCap >= 90);

    const pCx = getChunkCoord(player.position.x);
    const pCz = getChunkCoord(player.position.z);

    // 0. -------- ロード・スポーン待機ガード --------
    if (!player.spawnFixed) {
        const spawnKey = encodeChunkKey(pCx, pCz);
        if (loadedChunks.has(spawnKey)) {
            if (player.position.y === 40) {
                player.position.y = findSafeDimensionSpawnY(
                    Math.floor(player.position.x),
                    Math.floor(player.position.z)
                );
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

    // 1. -------- 固定タイムステップ実行（ポーズ・ディメンション切替中はシミュレーション完全停止） --------
    if (!isPaused && !isSwitchingDimension) {
        // 1-A. 固定 20 TPS 物理シミュレーション（どのリフレッシュレートでも同一の移動・重力・ジャンプ）
        camera.rotation.set(pitch, yaw, 0);
        physicsAccumulator += delta;
        let physSteps = 0;
        while (physicsAccumulator >= PHYSICS_FIXED_DT && physSteps < MAX_PHYSICS_STEPS_PER_FRAME && !isSwitchingDimension) {
            runPhysicsStep();
            physicsAccumulator -= PHYSICS_FIXED_DT;
            physSteps++;
        }
        if (isSwitchingDimension) {
            physicsAccumulator = 0;
            worldTickAccumulator = 0;
            return;
        }
        if (physSteps >= MAX_PHYSICS_STEPS_PER_FRAME && physicsAccumulator > PHYSICS_FIXED_DT) {
            physicsAccumulator = 0; // スパイラル・オブ・デス防止
        }

        // 1-B. 固定 20 TPS ワールドロジックTick（時間進行・予約Tick・ランダムTick）
        worldTickAccumulator += delta;
        let worldSteps = 0;
        while (worldTickAccumulator >= WORLD_TICK_DT && worldSteps < MAX_WORLD_TICKS_PER_FRAME && !isSwitchingDimension) {
            runWorldTick(getChunkCoord(player.position.x), getChunkCoord(player.position.z));
            worldTickAccumulator -= WORLD_TICK_DT;
            worldSteps++;
        }
        if (isSwitchingDimension) {
            physicsAccumulator = 0;
            worldTickAccumulator = 0;
            return;
        }
        if (worldSteps >= MAX_WORLD_TICKS_PER_FRAME && worldTickAccumulator > WORLD_TICK_DT) {
            worldTickAccumulator = 0;
        }

        // 1-C. パーティクル・雲スクロール・ピストンアニメーション更新
        updateBlockParticles(delta);
        updateCloudTiles(delta);
        PistonAnimator.update(delta, worldTickAccumulator * WORLD_TPS);
        ChestAnimator.update(delta);
        if (!SurvivalSystem.isDead()) {
            BlockInteraction.updateSurvivalMining(delta);
        } else {
            BlockInteraction.resetMiningState();
        }
        SurvivalSystem.update(delta);
    } else {
        BlockInteraction.resetMiningState();
        SurvivalSystem.cancelAll();
        // ポーズ中は残余アキュムレータを破棄し、再開時のワープを防止
        physicsAccumulator = 0;
        worldTickAccumulator = 0;
        player.prevPosition.copy(player.position);
    }

    // 2. -------- 補間済み時間による昼夜サイクル・天体更新 --------
    updateEnchantGlintTime(now);
    SoundEngine.updateStreamingAudio();
    const worldTickAlpha = isPaused ? 0 : (worldTickAccumulator * WORLD_TPS);
    const renderGameTime = (gameTime + worldTickAlpha * TIME_SPEED) % TICKS_PER_DAY;
    FallingBlockManager.updateRenderInterpolation(isPaused ? 1.0 : worldTickAlpha);
    ItemEntityManager.updateRenderInterpolation(isPaused ? 1.0 : worldTickAlpha);
    MinecartManager.updateRenderInterpolation(isPaused ? 1.0 : worldTickAlpha);
    BoatManager.updateRenderInterpolation(isPaused ? 1.0 : worldTickAlpha);
    FishingManager.updateRenderInterpolation(isPaused ? 1.0 : worldTickAlpha);
    SkySystem.update(renderGameTime);

    const curPCx = getChunkCoord(player.position.x);
    const curPCz = getChunkCoord(player.position.z);

    // 3. -------- HUD（Java Edition 1.10 準拠 F3 デバッグ情報）の更新 --------
    if (now - lastFpsTime > 1000) {
        const elapsedSec = (now - lastFpsTime) * 0.001;
        measuredFps = Math.round(frameCount / elapsedSec);
        measuredTps = isPaused ? 0 : Math.min(WORLD_TPS, Math.round((ticksInSecond / elapsedSec) * 10) / 10);
        measuredChunkUpdates = chunkUpdatesInSecond;

        frameCount = 0;
        ticksInSecond = 0;
        chunkUpdatesInSecond = 0;
        lastFpsTime = now;
    }
    debugHudRefreshTimer += delta;
    if (debugHudRefreshTimer >= 0.05) {
        debugHudRefreshTimer = 0;
        updateJavaDebugHud();
    }

    // 4. -------- チャンク生成・アンロード & メッシュ再構築（60Hz/120Hz 自動時間予算管理） --------
    updateChunks();
    const chunkPhaseStart = performance.now();
    const isFrameUnderLoad = isHighRefresh
        ? ((lastCpuFrameMs > 4.8) || (rawFrameMs > 11.5))
        : ((lastCpuFrameMs > 10.0) || (rawFrameMs > 22.0));
    // 回路・ピストン・流体など視界内の動的変化を最優先で反映
    const updateBudget = isHighRefresh ? (isFrameUnderLoad ? 0.7 : 1.6) : (isFrameUnderLoad ? 1.5 : 3.5);
    processChunkUpdateQueue(updateBudget);
    processChunkUnloadQueue(isHighRefresh ? 0.8 : 2.0);
    const queueGateBudget = isHighRefresh ? (isFrameUnderLoad ? 1.2 : 2.8) : (isFrameUnderLoad ? 2.5 : 6.5);
    if ((performance.now() - chunkPhaseStart) < queueGateBudget) {
        processChunkQueue(false, isFrameUnderLoad, isHighRefresh);
    }
    if (pendingChunkUpdates.size > 0) {
        const pendingTotalBudget = isHighRefresh ? (isFrameUnderLoad ? 1.6 : 3.4) : (isFrameUnderLoad ? 3.2 : 8.0);
        const pendingCap = isHighRefresh ? (isFrameUnderLoad ? 0.6 : 1.4) : (isFrameUnderLoad ? 1.2 : 3.2);
        const remPending = pendingTotalBudget - (performance.now() - chunkPhaseStart);
        if (remPending > 0.3) {
            processPendingChunkUpdates(Math.min(pendingCap, remPending));
        }
    }
    chunkCacheEvictTimer += delta;
    if (chunkCacheEvictTimer > 0.25) {
        const evictBudget = isHighRefresh ? (isFrameUnderLoad ? 0.4 : 0.7) : (isFrameUnderLoad ? 0.8 : 1.5);
        const hitEvictBudget = evictDistantChunkCaches(curPCx, curPCz, evictBudget);
        chunkCacheEvictTimer = hitEvictBudget ? 0.20 : 0;
    }

    WorldOverlays.syncChunkBorder(curPCx, curPCz);

    // 5. -------- 描画補間によるカメラ位置の更新（本家 Camera.java 準拠） --------
    const physicsAlpha = isPaused ? 1.0 : (physicsAccumulator * PHYSICS_TPS);
    _interpPlayerPos.lerpVectors(player.prevPosition, player.position, physicsAlpha);

    // スニーク・トロッコ乗車・ベッド就寝による目線高さ差分のみを滑らかに補間し、ジャンプ・落下は遅延ゼロで直結（Java Edition 1.62m 準拠）
    const isRidingCart = MinecartManager.isPlayerRiding() || BoatManager.isPlayerRiding();
    const isSleepingNow = SurvivalSystem.isSleeping();
    const targetEyeHeight = isSleepingNow
        ? 0.25
        : (getPlayerEyeHeight() - (isRidingCart ? 0.38 : 0));
    const eyeLerp = 1.0 - Math.exp(-18.0 * delta);
    smoothEyeHeight = THREE.MathUtils.lerp(smoothEyeHeight, targetEyeHeight, eyeLerp);

    camera.position.set(
        _interpPlayerPos.x,
        _interpPlayerPos.y + smoothEyeHeight,
        _interpPlayerPos.z
    );

    let hurtRoll = 0;
    if (hurtCamTicks > 0 || hurtCamPrevTicks > 0) {
        const interpHurt = hurtCamPrevTicks + (hurtCamTicks - hurtCamPrevTicks) * physicsAlpha;
        if (interpHurt > 0) {
            const f = Math.max(0, Math.min(1, interpHurt / HURT_CAM_DURATION));
            hurtRoll = Math.sin(f * f * f * f * Math.PI) * HURT_CAM_MAX_ROLL * hurtCamDir;
        }
    }
    camera.rotation.set(pitch, yaw, hurtRoll);

    // Java Edition 準拠の動的視野角 (FOV Effects: ダッシュ+10% / 飛行+5% / 弓チャージ最大-15%)
    let fovMult = fovEffectsEnabled
        ? (dashActive ? (flightMode ? 1.15 : 1.10) : (flightMode ? 1.05 : 1.0))
        : 1.0;
    if (fovEffectsEnabled) {
        fovMult *= SurvivalSystem.getBowFovMultiplier();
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
            blockInfoTimer = 0;
        }
    }

    // 6.5. -------- プレイヤー3Dモデル更新 & 3人称カメラ配置（壁めり込み防止レイキャスト付き） --------
    const isSpectatorMode = (PlayerData.data.gameMode === GAME_MODES.SPECTATOR);
    const isThirdPerson = (cameraPerspective !== 0) && !isSpectatorMode;

    _savedEyeCamPos.copy(camera.position);
    _savedEyeCamRot.copy(camera.rotation);

    if (isThirdPerson) {
        const cosP = Math.cos(pitch);
        _tpLookDir.set(-Math.sin(yaw) * cosP, Math.sin(pitch), -Math.cos(yaw) * cosP);
        if (cameraPerspective === 1) {
            _tpRayDir.copy(_tpLookDir).negate();
        } else {
            _tpRayDir.copy(_tpLookDir);
        }

        let camDist = THIRD_PERSON_MAX_DIST;
        const camWallHit = raycastVoxel(_savedEyeCamPos, _tpRayDir, THIRD_PERSON_MAX_DIST, false);
        if (camWallHit && camWallHit.distance < camDist) {
            camDist = Math.max(0.25, camWallHit.distance - 0.22);
        }

        camera.position.set(
            _savedEyeCamPos.x + _tpRayDir.x * camDist,
            _savedEyeCamPos.y + _tpRayDir.y * camDist,
            _savedEyeCamPos.z + _tpRayDir.z * camDist
        );
        if (cameraPerspective === 2) {
            camera.rotation.set(-pitch, yaw + Math.PI, -_savedEyeCamRot.z);
        }
    }

    PlayerAvatar.updateRender(
        _interpPlayerPos.x,
        _interpPlayerPos.y,
        _interpPlayerPos.z,
        physicsAlpha,
        isThirdPerson && !SurvivalSystem.isDead(),
        isRidingCart
    );

    const activeDimCfg = getDimensionConfig(currentDimension);
    // 6.8. -------- 天候（雨・雪・稲妻）の描画更新 --------
    if (activeDimCfg.hasWeather) {
        WeatherSystem.updateRender(camera.position, isPaused ? 0 : delta, isPaused ? 1.0 : worldTickAlpha);
    }

    // 7. -------- クラウド（雲）の描画更新 --------
    if (activeDimCfg.hasClouds) {
        updateCloudGrid(scene, camera.position);
        updateCloudOpacity(camera.position, SkySystem.getCloudColor());
        adjustCloudLayerDepth(null, camera);
    }

    // 8. -------- チャンク単位 精密 AABB フラスタムカリング ＆ 遠景4x4リージョン同期 --------
    const farRegionBudget = isHighRefresh ? (isFrameUnderLoad ? 0.6 : 1.3) : (isFrameUnderLoad ? 1.5 : 3.5);
    FarRegionBatcher.flushDirtyRegions(farRegionBudget);
    updateChunkFrustumCulling();
    FarRegionBatcher.syncVisibility();
    _playerShadowInfo.visible = isThirdPerson && !SurvivalSystem.isDead() && !isRidingCart;
    _playerShadowInfo.x = _interpPlayerPos.x;
    _playerShadowInfo.y = _interpPlayerPos.y;
    _playerShadowInfo.z = _interpPlayerPos.z;
    EntityManager.updateRenderInterpolation(isPaused ? 1.0 : worldTickAlpha, camera, OcclusionCuller.getFrustum(), _playerShadowInfo);
    EnchantingBookRenderer.updateRenderInterpolation(isPaused ? 1.0 : worldTickAlpha, camera, OcclusionCuller.getFrustum());
    XpOrbManager.updateRenderInterpolation(isPaused ? 1.0 : worldTickAlpha, camera);

    // 9. -------- 最終処理 & レンダリング --------
    if (isSpectatorMode || isSleepingNow) {
        WorldOverlays.clearSelection();
    }
    updateScreenOverlay();
    if (!isSpectatorMode && !isSleepingNow) {
        FirstPersonHand.update({
            delta,
            playerX: _interpPlayerPos.x,
            playerZ: _interpPlayerPos.z,
            eyeX: _savedEyeCamPos.x,
            eyeY: _savedEyeCamPos.y,
            eyeZ: _savedEyeCamPos.z,
            onGround: viewBobbingEnabled && player.onGround,
            flightMode,
            wasUnderwater,
            isPaused,
            isOnFire: (PlayerData.data.gameMode === GAME_MODES.SURVIVAL && PlayerData.data.fireTicks > 0)
        });
    }
    renderer.render(scene, camera);
    if (!isSpectatorMode && !isThirdPerson && !isSleepingNow) {
        FirstPersonHand.render(renderer);
    }

    // 描画完了後にカメラを目線位置へ復元（クリック設置・破壊・攻撃・弓射撃の起点を正確に維持）
    if (isThirdPerson) {
        camera.position.copy(_savedEyeCamPos);
        camera.rotation.copy(_savedEyeCamRot);
    }

    const frameCpuMs = performance.now() - frameCpuStart;
    lastCpuFrameMs = lastCpuFrameMs * 0.7 + frameCpuMs * 0.3;
}

/* ======================================================
   【UIイベント】タイトル画面・複数ワールド選択・名前変更・削除（ui/world_menu_ui.js へ分離）
   ====================================================== */
const WorldMenuUI = createWorldMenuUI({
    applySeed,
    startGame
});

/**
 * 保存されたホットバー9スロット・選択スロット・飛行状態をUIとゲーム状態へ復元する
 */
async function restorePlayerSaveState(savedPlayerState) {
    await InventoryUI.restoreHotbarState(savedPlayerState);
    if (typeof savedPlayerState?.flightMode === "boolean") {
        flightMode = savedPlayerState.flightMode;
    }
    if (Number.isInteger(savedPlayerState?.cameraPerspective)) {
        const p = savedPlayerState.cameraPerspective;
        cameraPerspective = (p >= 0 && p <= 2) ? p : 0;
        syncCameraPerspectiveButton();
    }
}

/**
 * スポーン周囲3x3チャンクを並列ベース地形生成＋高速構築し、初期生成時間とポップインを両立抑制する
 */
async function prewarmSpawnChunks(updateProgressFn, startPct, endPct) {
    const pCx = getChunkCoord(player.position.x);
    const pCz = getChunkCoord(player.position.z);
    const radius = Math.min(CHUNK_VISIBLE_DISTANCE, 1);

    const targets = [];
    const targetKeySet = new Set();
    for (let dx = -radius; dx <= radius; dx++) {
        for (let dz = -radius; dz <= radius; dz++) {
            const cx = pCx + dx;
            const cz = pCz + dz;
            const key = encodeChunkKey(cx, cz);
            targetKeySet.add(key);
            targets.push({ cx, cz, d2: dx * dx + dz * dz, key });
        }
    }
    // 視界内のプレイヤー編集済みチャンク（回路・建築物）も同時に事前ロードして位相ズレを防止
    let extraEdited = 0;
    for (const modKey of ChunkSaveManager.playerModifiedKeys) {
        if (targetKeySet.has(modKey) || extraEdited >= 32) continue;
        decodeChunkKey(modKey, _sharedChunkCoord);
        const cx = _sharedChunkCoord.cx;
        const cz = _sharedChunkCoord.cz;
        if (!isChunkWithinRenderDistance(cx, cz, pCx, pCz)) continue;
        const dx = cx - pCx;
        const dz = cz - pCz;
        targetKeySet.add(modKey);
        targets.push({ cx, cz, d2: dx * dx + dz * dz, key: modKey });
        extraEdited++;
    }
    // プレイヤー至近（中央）から順に処理
    targets.sort((a, b) => a.d2 - b.d2);

    const total = targets.length || 1;
    const baseEndPct = Math.round(startPct + (endPct - startPct) * 0.40);
    const midPct = Math.round(startPct + (endPct - startPct) * 0.72);

    // Pass 0: 依存する周囲5x5(最大25チャンク)のベース地形を TerrainWorkerPool で全コア並列生成
    if (TerrainWorkerPool.isAvailable()) {
        const baseRadius = radius + 1;
        const baseCoords = [];
        for (let dx = -baseRadius; dx <= baseRadius; dx++) {
            for (let dz = -baseRadius; dz <= baseRadius; dz++) {
                baseCoords.push({ cx: pCx + dx, cz: pCz + dz, d2: dx * dx + dz * dz });
            }
        }
        baseCoords.sort((a, b) => a.d2 - b.d2);
        let lastPct = startPct;
        await TerrainWorkerPool.prewarmBaseChunks(baseCoords, (done, tot) => {
            const pct = Math.round(startPct + (done / Math.max(1, tot)) * (baseEndPct - startPct));
            if (pct > lastPct) {
                lastPct = pct;
                WorldMenuUI.setLoadingProgress(pct);
            }
        });
        await updateProgressFn(baseEndPct);
    }

    // Pass 1: 対象3x3チャンクのデコレーション・ライトマップを構築（ベース地形は並列生成済み）
    for (let i = 0; i < targets.length; i++) {
        const { cx, cz, key } = targets[i];
        let vData = ChunkSaveManager.modifiedChunks.get(key);
        if (!vData || !ChunkSaveManager.decoratedChunks.has(key)) {
            vData = ChunkSaveManager.captureBaseChunkData(cx, cz);
        }
        if (vData && !chunkLightCache.has(key)) {
            generateChunkLightMap(key, vData);
        }
        if ((i & 2) === 2 || i === targets.length - 1) {
            const pct = Math.round(baseEndPct + ((i + 1) / total) * (midPct - baseEndPct));
            await updateProgressFn(pct);
        }
    }

    // Pass 2: 隣接データ・ライトが全て揃った状態でメッシュを一括構築＋隣接通知
    const newlyLoadedTargets = [];
    for (let i = 0; i < targets.length; i++) {
        const { cx, cz, key } = targets[i];
        if (!loadedChunks.has(key)) {
            const mesh = generateChunkMeshMultiTexture(cx, cz, false, false);
            if (mesh) {
                syncSingleChunkSkyLight(mesh);
                scene.add(mesh);
                loadedChunks.set(key, mesh);
                newlyLoadedTargets.push(targets[i]);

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

    // 全対象チャンクが loadedChunks へ登録された後に一斉起動（回路の片側先行発火を防止）
    for (let i = 0; i < newlyLoadedTargets.length; i++) {
        const { cx, cz, key } = newlyLoadedTargets[i];
        TickScheduler.onChunkLoaded(cx, cz);
        const prewarmedVoxels = ChunkSaveManager.modifiedChunks.get(key);
        if (prewarmedVoxels) FluidEngine.onChunkLoaded(cx, cz, prewarmedVoxels);
    }
    OcclusionCuller.invalidate();

    // 新規ワールド・ディメンション移動時は安全足場へ着地させる（ネザーは岩盤天井下 Y=33..115 を探索）
    if (!player.spawnFixed) {
        const sx = Math.floor(player.position.x);
        const sz = Math.floor(player.position.z);
        player.position.y = findSafeDimensionSpawnY(sx, sz);
        player.prevPosition.copy(player.position);
        player.spawnFixed = true;
    }

    // 周囲チャンクのロード状態を同期して残りの外周チャンクキューを準備
    lastChunk.x = null;
    lastChunk.z = null;
    updateChunks();
}

// ワールド一意識別子・名前・ディメンション・ワールドタイプ管理
let currentWorldUid = null;
let currentWorldName = "新しい世界";
let currentDimension = DIMENSION_IDS.OVERWORLD;
let currentWorldType = WORLD_TYPE_IDS.DEFAULT;
let dimensionStatesCache = {};
let isSwitchingDimension = false;
let savedCloudMode = null;
let isWorldSavedToDB = false;

function applyDimensionFog(dim = currentDimension) {
    if (typeof scene === "undefined" || !scene.fog) return;
    const dimCfg = getDimensionConfig(dim);
    const baseFar = Math.max(32, CHUNK_VISIBLE_DISTANCE * 16);
    if (scene.fog.isFogExp2) {
        scene.fog.density = 0.8 / baseFar;
    } else if (!dimCfg.hasCelestials && dimCfg.maxFogDist > 0) {
        const fogFar = Math.min(baseFar, dimCfg.maxFogDist);
        const fogNear = dimCfg.minFogNear > 0 ? Math.min(fogFar * 0.35, dimCfg.minFogNear) : Math.max(0, fogFar * 0.22);
        scene.fog.near = fogNear;
        scene.fog.far = fogFar;
    } else {
        const margin = Math.max(16, Math.min(64, baseFar * 0.25));
        scene.fog.near = Math.max(0, baseFar - margin);
        scene.fog.far = baseFar;
    }
    scene.fog.color.setHex(dimCfg.fogColor);
    if (renderer) renderer.setClearColor(dimCfg.fogColor);
}

function findSafeDimensionSpawnY(sx, sz, avoidWaterAndLeaves = false) {
    if (currentDimension === DIMENSION_IDS.NETHER) {
        for (let y = 96; y >= 33; y--) {
            const floorId = getVoxelAtWorld(sx, y - 1, sz, false);
            const body0 = getVoxelAtWorld(sx, y, sz, false);
            const body1 = getVoxelAtWorld(sx, y + 1, sz, false);
            if (floorId === BLOCK_TYPES.SKY || floorId === BLOCK_TYPES.LAVA || floorId === BLOCK_TYPES.BEDROCK) continue;
            const fCfg = _blockConfigFastArray[floorId];
            if (fCfg && fCfg.collision !== false && body0 === BLOCK_TYPES.SKY && body1 === BLOCK_TYPES.SKY) {
                return y + 0.05;
            }
        }
        // 溶岩海上などで安全地面が無い場合は Y=64 にネザーラックの安全足場 (3x3) を確保
        const platY = 64;
        const padBlock = BLOCK_TYPES.NETHERRACK || BLOCK_TYPES.COBBLE_STONE;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dz = -1; dz <= 1; dz++) {
                ChunkSaveManager.setBlock((sx + dx) >> 4, (sz + dz) >> 4, (sx + dx) & 15, platY - 1, (sz + dz) & 15, padBlock);
                ChunkSaveManager.setBlock((sx + dx) >> 4, (sz + dz) >> 4, (sx + dx) & 15, platY, (sz + dz) & 15, BLOCK_TYPES.SKY);
                ChunkSaveManager.setBlock((sx + dx) >> 4, (sz + dz) >> 4, (sx + dx) & 15, platY + 1, (sz + dz) & 15, BLOCK_TYPES.SKY);
            }
        }
        return platY + 0.05;
    }

    const startY = (currentDimension === DIMENSION_IDS.THE_END) ? 120 : (CHUNK_HEIGHT - 2);
    for (let y = startY; y >= 1; y--) {
        const bid = getVoxelAtWorld(sx, y, sz, false);
        if (bid === BLOCK_TYPES.SKY) continue;
        if (avoidWaterAndLeaves && (_isLeavesBlock[bid] === 1 || bid === BLOCK_TYPES.WATER || bid === BLOCK_TYPES.LAVA)) {
            continue;
        }
        const cfg = _blockConfigFastArray[bid];
        if (cfg && (cfg.collision !== false || cfg.geometryType === "water")) {
            return y + 1.05;
        }
    }
    if (avoidWaterAndLeaves && currentDimension === DIMENSION_IDS.OVERWORLD) {
        return SEA_LEVEL + 1.05;
    }
    return getWorldTypeConfig(currentWorldType).defaultSpawnY;
}

function applyDimensionEnvironment(dim) {
    const dimCfg = getDimensionConfig(dim);
    setDimensionAmbientLight(dimCfg.ambientLight);
    if (!dimCfg.hasWeather) {
        WeatherSystem.reset();
    }
    if (dimCfg.hasClouds) {
        if (savedCloudMode !== null) setCloudMode(savedCloudMode);
    } else {
        setCloudMode("off");
    }
    applyDimensionFog(dim);
    if (typeof SkySystem.snapBiomeColor === "function") {
        SkySystem.snapBiomeColor();
    }
}

function clearRuntimeDimensionChunksAndEntities() {
    for (const key of Array.from(loadedChunks.keys())) {
        unloadChunkByKey(key);
    }
    TerrainWorkerPool.reset(currentSeed, currentDimension, currentWorldType);
    DecorationWorkerPool.reset(currentSeed, currentDimension, currentWorldType);
    LightWorkerPool.reset();
    MeshWorkerPool.reset();
    OcclusionCuller.reset();
    FarRegionBatcher.clear();
    LightingEngine.clear();
    BiomeColorCache.clear();
    chunkEditVersions.clear();
    _chunkVisDirtyMasks.clear();
    _decoTouchedNeighbors.clear();
    pendingChunkUpdates.clear();
    chunkUpdateQueue.length = 0;
    chunkUpdateIdx = 0;
    chunkUpdateLookup.clear();
    chunkUpdateMasks.clear();
    chunkQueue.length = 0;
    priorityBuildQueue.length = 0;
    chunkQueueSet.clear();
    waitingNeighborLightSet.clear();
    chunkUnloadQueue.length = 0;
    chunkUnloadLookup.clear();
    _vC0_key = null; _vC0_data = null;
    _vC1_key = null; _vC1_data = null;

    ChunkSaveManager.modifiedChunks = new Map();
    ChunkSaveManager.sparseVoxelArchive.clear();
    ChunkSaveManager.workerBaseCache.clear();
    ChunkSaveManager.workerBiomeAreaCache.clear();
    ChunkSaveManager.chunkUpdateInfo.clear();
    ChunkSaveManager.playerModifiedKeys.clear();
    ChunkSaveManager.dirtySaveKeys.clear();
    ChunkSaveManager.featuresAppliedChunks.clear();
    ChunkSaveManager.decoratedChunks.clear();
    ChunkSaveManager.receivedFeaturesMasks.clear();
    ChunkSaveManager.overhangMasks.clear();

    TickScheduler.clear();
    RedstoneEngine.clearAllBurnouts();
    _openTrappedChestCounts.clear();
    clearPoweredNormalRails();
    FluidEngine.resetActivatedChunks();
    FlameEngine.reset();
    BlockEntityManager.clear();
    PistonEngine.clear();
    PistonAnimator.clear();
    ChestAnimator.clear();
    EnchantingBookRenderer.clear();
    EntityManager.clear();
    FallingBlockManager.clear();
    ItemEntityManager.clear();
    XpOrbManager.clear();
    MinecartManager.clear();
    BoatManager.clear();
    FishingManager.clear();
    _lastOvMode = -1;
    _lastOvEditSig = -1;
    _lastWaterFlowSide = -1;
    _lastLavaFlowSide = -1;
    syncFluidFlowSide(BLOCK_TYPES.SKY);
    lastChunk.x = null;
    lastChunk.z = null;
}

function exportDimensionRuntimeState() {
    return {
        blockEntities: BlockEntityManager.exportState(),
        entities: EntityManager.exportState(),
        items: ItemEntityManager.exportState(),
        minecarts: MinecartManager.exportState(),
        boats: BoatManager.exportState(),
        fallingBlocks: FallingBlockManager.exportState(),
        xpOrbs: XpOrbManager.exportState(),
        scheduledTicks: TickScheduler.exportState(),
        redstoneBurnouts: RedstoneEngine.exportBurnoutState(),
        pistonState: PistonEngine.exportState(worldTickCount)
    };
}

function importDimensionRuntimeState(state) {
    if (!state || typeof state !== "object") return;
    if (Array.isArray(state.blockEntities)) BlockEntityManager.importState(state.blockEntities);
    if (Array.isArray(state.entities)) EntityManager.importState(state.entities);
    if (Array.isArray(state.items)) ItemEntityManager.importState(state.items);
    if (Array.isArray(state.minecarts)) MinecartManager.importState(state.minecarts);
    if (Array.isArray(state.boats)) BoatManager.importState(state.boats);
    if (state.fallingBlocks) FallingBlockManager.importState(state.fallingBlocks);
    if (Array.isArray(state.xpOrbs)) XpOrbManager.importState(state.xpOrbs);
    if (state.redstoneBurnouts) RedstoneEngine.importBurnoutState(state.redstoneBurnouts);
    if (state.pistonState) PistonEngine.importState(state.pistonState, worldTickCount);
    if (Array.isArray(state.scheduledTicks)) TickScheduler.importState(state.scheduledTicks);
}

async function switchDimension(targetDim, targetCoords = null, options = null) {
    const nextDim = normalizeDimension(targetDim);
    if (isSwitchingDimension || nextDim === currentDimension) return false;
    isSwitchingDimension = true;
    const prevDim = currentDimension;
    const viaPortal = options && options.viaPortal ? options.viaPortal : null;

    try {
        if (isContainerOpen) ContainerUI.close();
        if (isInventoryOpen) InventoryUI.close();
        if (MinecartManager.isPlayerRiding()) MinecartManager.dismountPlayer();
        if (BoatManager.isPlayerRiding()) BoatManager.dismountPlayer();
        BlockInteraction.resetAll();
        SurvivalSystem.cancelAll();
        releaseAllActiveInputs();

        // 1. シミュレーションの残余アキュムレータを即破棄し、現在ディメンションの全動的状態とチャンクを同一Tickで凍結保存
        physicsAccumulator = 0;
        worldTickAccumulator = 0;
        const savedOk = await saveCurrentWorld(true);
        if (!savedOk) {
            console.warn("[Dimension] 移動前のディメンション保存が完了できなかったため移動を中断しました");
            return false;
        }

        // 2. 座標変換（Java Edition 準拠: Overworld ⇔ Nether は X/Z が 1:8、The End は中央島 (0, 0)）
        let destX = player.position.x;
        let destZ = player.position.z;
        if (targetCoords && Number.isFinite(targetCoords.x) && Number.isFinite(targetCoords.z)) {
            destX = targetCoords.x;
            destZ = targetCoords.z;
        } else if (nextDim === DIMENSION_IDS.THE_END) {
            destX = 0.5;
            destZ = 0.5;
        } else if (prevDim === DIMENSION_IDS.OVERWORLD && nextDim === DIMENSION_IDS.NETHER) {
            destX = player.position.x / 8.0;
            destZ = player.position.z / 8.0;
        } else if (prevDim === DIMENSION_IDS.NETHER && nextDim === DIMENSION_IDS.OVERWORLD) {
            destX = player.position.x * 8.0;
            destZ = player.position.z * 8.0;
        }

        // 3. 新ディメンションへ切替・環境光＆霧＆Workerプール再初期化
        currentDimension = nextDim;
        wasUnderwater = false;
        wasInLava = false;
        isEyeInWater = false;
        PlayerData.data.fallDistance = 0;
        applyDimensionEnvironment(currentDimension);
        clearRuntimeDimensionChunksAndEntities();

        // 4. 移動先ディメンションの保存済みチャンク＆動的状態を復元
        const savedDimChunks = await loadDimensionChunks(currentWorldUid, currentDimension);
        if (savedDimChunks && savedDimChunks.size > 0) {
            ChunkSaveManager.modifiedChunks = savedDimChunks;
            for (const savedKey of savedDimChunks.keys()) {
                ChunkSaveManager.playerModifiedKeys.add(savedKey);
                ChunkSaveManager.featuresAppliedChunks.add(savedKey);
                ChunkSaveManager.decoratedChunks.add(savedKey);
                ChunkSaveManager.receivedFeaturesMasks.set(savedKey, 0x1FF);
                ChunkSaveManager.overhangMasks.set(savedKey, 0x1FF);
            }
        }

        importDimensionRuntimeState(dimensionStatesCache[currentDimension]);

        // 5. プレイヤー位置セット＆帰還ポータル/安全足場配置＆周辺3x3事前生成
        const destBx = Math.floor(destX);
        const destBz = Math.floor(destZ);
        player.velocity.set(0, 0, 0);
        portalTimeTicks = 0;
        mustLeavePortal = !!viaPortal;

        if (viaPortal === "nether" && (currentDimension === DIMENSION_IDS.NETHER || currentDimension === DIMENSION_IDS.OVERWORLD)) {
            const existing = findExistingNetherPortal(destBx, destBz, ChunkSaveManager.modifiedChunks, BLOCK_TYPES, 64);
            if (existing) {
                player.position.set(existing.x + 0.5, existing.y + 0.05, existing.z + 0.5);
                player.spawnFixed = true;
            } else {
                const baseY = Math.floor(findSafeDimensionSpawnY(destBx, destBz, true));
                buildNetherReturnPortal(destBx, baseY, destBz, ChunkSaveManager, BLOCK_TYPES, CHUNK_HEIGHT);
                player.position.set(destBx + 0.5, baseY + 0.05, destBz + 0.5);
                player.spawnFixed = true;
            }
        } else if (viaPortal === "end" && currentDimension === DIMENSION_IDS.THE_END) {
            const safeY = findSafeDimensionSpawnY(destBx, destBz, true);
            const floorY = Math.floor(safeY) - 1;
            if (BLOCK_TYPES.OBSIDIAN && getVoxelAtWorld(destBx, floorY, destBz, false) === BLOCK_TYPES.SKY) {
                for (let ox = -1; ox <= 1; ox++) {
                    for (let oz = -1; oz <= 1; oz++) {
                        ChunkSaveManager.setBlock((destBx + ox) >> 4, (destBz + oz) >> 4, (destBx + ox) & 15, floorY, (destBz + oz) & 15, BLOCK_TYPES.OBSIDIAN);
                    }
                }
            }
            player.position.set(destBx + 0.5, safeY, destBz + 0.5);
            player.spawnFixed = true;
        } else {
            player.position.set(destX, 64, destZ);
            player.spawnFixed = false;
        }
        player.prevPosition.copy(player.position);

        await prewarmSpawnChunks(async () => { }, 0, 100);
        SkySystem.update(gameTime);
        updateTargetBlockDisplay(true);
        clock.getDelta();
        physicsAccumulator = 0;
        worldTickAccumulator = 0;
        addChatMessage(`ディメンション移動: ${getDimensionConfig(currentDimension).displayName}`, "#aa88ff");
        return true;
    } finally {
        isSwitchingDimension = false;
    }
}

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
    const updateProgress = async (percent) => {
        WorldMenuUI.setLoadingProgress(percent);
        await new Promise(resolve => requestAnimationFrame(resolve));
    };

    // 10%：開始
    WorldMenuUI.showLoading(10);
    await updateProgress(10);

    initCanvas();
    SkySystem.init();
    WeatherSystem.init();
    SoundEngine.preloadCommonSounds();

    // Java Edition 準拠の JSON モデル＆BlockState アセットを並列ロードし高速テーブルを再同期
    const jsonUpdatedBlocks = await loadBlockAssets();
    if (jsonUpdatedBlocks.length > 0) {
        ChunkMesher.clearTemplateCache();
        for (let i = 0; i < jsonUpdatedBlocks.length; i++) {
            const uCfg = jsonUpdatedBlocks[i];
            _syncBlockFastEntry(uCfg.id, uCfg);
        }
        LightingEngine.invalidateOpticalTables();
    }
    TextureAnimator.bindAllFromConfig(BLOCK_CONFIG, getBlockMaterials);

    gameTime = Number.isFinite(savedTime) ? savedTime : 0;

    // 25%：基本システム初期化完了
    await updateProgress(25);

    // --- 1. シード値・ディメンション・ワールドタイプとキャッシュの適用 ---
    currentDimension = normalizeDimension(worldOptions && worldOptions.dimension);
    currentWorldType = normalizeWorldType(worldOptions && worldOptions.worldType);
    dimensionStatesCache = (worldOptions && worldOptions.dimensionStates && typeof worldOptions.dimensionStates === "object")
        ? { ...worldOptions.dimensionStates }
        : {};
    applyDimensionEnvironment(currentDimension);
    applySeed(seed);
    clearRuntimeDimensionChunksAndEntities();
    lastCpuFrameMs = 4.0;

    const hasSavedChunks = (savedChunks instanceof Map && savedChunks.size > 0);
    const isLoadedWorld = (savedPos !== null) || (savedWorldUid !== null) || hasSavedChunks;
    currentWorldUid = isLoadedWorld ? (savedWorldUid || `legacy_${seed}`) : generateWorldUid();
    currentWorldName = (worldOptions && typeof worldOptions.worldName === "string" && worldOptions.worldName.trim())
        ? worldOptions.worldName.trim().slice(0, 40)
        : "新しい世界";
    isWorldSavedToDB = isLoadedWorld;

    if (isLoadedWorld && hasSavedChunks) {
        ChunkSaveManager.modifiedChunks = savedChunks;
        for (const savedKey of savedChunks.keys()) {
            ChunkSaveManager.playerModifiedKeys.add(savedKey);
            ChunkSaveManager.featuresAppliedChunks.add(savedKey);
            ChunkSaveManager.decoratedChunks.add(savedKey);
            ChunkSaveManager.receivedFeaturesMasks.set(savedKey, 0x1FF);
            ChunkSaveManager.overhangMasks.set(savedKey, 0x1FF);
        }
    }

    // 40%：チャンクデータ復元完了
    await updateProgress(40);

    // --- 2. プレイヤー位置・視点・Tick状態の初期化 ---
    WeatherSystem.reset();
    envHurtInvulnTicks = 0;
    isEyeInWater = false;
    FirstPersonHand.reset();
    cameraPerspective = 0;
    syncCameraPerspectiveButton();
    PlayerAvatar.reset(0);
    BlockInteraction.resetAll();
    SurvivalSystem.cancelAll();
    SurvivalSystem.hideDeathScreen();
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

    // --- 4. 保存されていた予約Tick・ピストン・エンティティ・天候状態を復元 ---
    if (savedWorldEntitiesState && savedWorldEntitiesState.playerData) {
        PlayerData.importNBT(savedWorldEntitiesState.playerData);
    }
    if (savedSimulationState && savedSimulationState.weatherState) {
        WeatherSystem.importState(savedSimulationState.weatherState);
    }
    importDimensionRuntimeState(savedWorldEntitiesState);
    importDimensionRuntimeState(savedSimulationState);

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
    hurtCamTicks = 0;
    hurtCamPrevTicks = 0;
    lastTrackedPlayerHealth = PlayerData.data.health;
    SkySystem.update(gameTime);
    smoothEyeHeight = getPlayerEyeHeight() - ((MinecartManager.isPlayerRiding() || BoatManager.isPlayerRiding()) ? 0.38 : 0);
    camera.position.set(
        player.position.x,
        player.position.y + smoothEyeHeight,
        player.position.z
    );
    camera.rotation.set(pitch, yaw, 0);

    // 100%：すべてのロードが完了
    await updateProgress(100);

    setTimeout(() => {
        WorldMenuUI.hideAllMenus();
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
let activeSavePromise = null;

/**
- ホットバー構成（文字列ブロックキー配列）・選択スロット・飛行状態を収集
 */
function collectPlayerSaveState() {
    const hotbarState = InventoryUI.exportHotbarState();
    return {
        hotbarKeys: hotbarState.hotbarKeys,
        selectedHotbarIndex: hotbarState.selectedHotbarIndex,
        flightMode: !!flightMode,
        cameraPerspective: cameraPerspective | 0
    };
}

/**
- 現在のワールドを安全に保存する（手動セーブ・終了時セーブ・ディメンション移動・オートセーブ共通入口）
 */
async function saveCurrentWorld(waitIfBusy = false) {
    if (isSavingWorld) {
        if (!waitIfBusy || !activeSavePromise) return false;
        try {
            await activeSavePromise;
        } catch (_) { }
        if (isSavingWorld) return false;
    }
    isSavingWorld = true;

    const runSave = (async () => {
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
        const dimRuntimeState = exportDimensionRuntimeState();
        const simulationState = {
            scheduledTicks: dimRuntimeState.scheduledTicks,
            redstoneBurnouts: dimRuntimeState.redstoneBurnouts,
            pistonState: dimRuntimeState.pistonState,
            weatherState: WeatherSystem.exportState()
        };
        const worldEntitiesState = {
            playerData: PlayerData.exportNBT(),
            blockEntities: dimRuntimeState.blockEntities,
            entities: dimRuntimeState.entities,
            items: dimRuntimeState.items,
            fallingBlocks: dimRuntimeState.fallingBlocks,
            minecarts: dimRuntimeState.minecarts,
            boats: dimRuntimeState.boats,
            xpOrbs: dimRuntimeState.xpOrbs
        };
        dimensionStatesCache[currentDimension] = dimRuntimeState;
        const result = await saveWorldData({
            seed: s,
            worldName: currentWorldName,
            gameMode: PlayerData.data.gameMode,
            dimension: currentDimension,
            worldType: currentWorldType,
            dimensionStates: dimensionStatesCache,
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
    })();

    activeSavePromise = runSave;
    try {
        return await runSave;
    } finally {
        if (activeSavePromise === runSave) activeSavePromise = null;
        isSavingWorld = false;
    }
}

const AUTOSAVE_INTERVAL_TICKS = 1200; // 60秒 (20 TPS × 60)
let lastAutoSaveTick = 0;

function tryBackgroundAutoSave() {
    if (!isWorldSavedToDB || isSavingWorld) return;
    if (!renderer || !player.spawnFixed) return;
    if (ChunkSaveManager.dirtySaveKeys.size === 0) return;

    lastAutoSaveTick = worldTickCount;
    saveCurrentWorld().catch((err) => {
        console.warn("[AutoSave] 失敗:", err);
    });
}

document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
        tryBackgroundAutoSave();
    }
});

const btnSaveAndQuit = document.getElementById("btn-save-quit");

if (btnSaveAndQuit) {
    btnSaveAndQuit.onclick = async () => {
        if (isSavingWorld) return;

        const originalText = btnSaveAndQuit.textContent;
        btnSaveAndQuit.disabled = true;
        btnSaveAndQuit.textContent = "保存中...";

        try {
            const ok = await saveCurrentWorld(true);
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

    offsets = null;
    chunkQueue.length = 0;
    priorityBuildQueue.length = 0;
    chunkQueueSet.clear();
    lastChunk.x = null;
    lastChunk.z = null;

    // ディメンション別フォグ距離を即時反映（Overworld / Nether / The End）
    applyDimensionFog(currentDimension);

    if (renderer && typeof updateChunks === "function") updateChunks();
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

function applySmoothLightingSetting(enabled) {
    const next = !!enabled;
    const changed = (smoothLightingEnabled !== next);
    smoothLightingEnabled = next;
    if (!changed || !renderer || loadedChunks.size === 0) return;

    const pCx = getChunkCoord(player.position.x);
    const pCz = getChunkCoord(player.position.z);
    for (const [key, chunkObj] of loadedChunks.entries()) {
        decodeChunkKey(key, _sharedChunkCoord);
        const dx = _sharedChunkCoord.cx - pCx;
        const dz = _sharedChunkCoord.cz - pCz;
        // 半径6チャンク以内、またはAO付きで生成済みのチャンクだけ再構築（最遠景の無駄な再生成を回避）
        if ((dx * dx + dz * dz) <= 36 || (chunkObj && !chunkObj.userData.skipFarAO)) {
            pendingChunkUpdates.add(key);
        }
    }
}

function applyHudScaleSetting(val) {
    const scale = Math.max(0.7, Math.min(1.3, (Number.isFinite(val) ? val : 100) / 100.0));
    document.documentElement.style.setProperty("--hud-scale", scale.toFixed(2));
}

function applyFpsCapSetting(cap) {
    maxFpsCap = (cap === 30 || cap === 60 || cap === 120) ? cap : 0;
    lastRenderedFrameMs = 0;
}

function applyShowDebugHudSetting(show) {
    DebugHud.setVisible(show);
}

function applyShowCrosshairSetting(show) {
    const ch = document.getElementById("crosshair");
    if (ch) {
        ch.style.display = show ? "block" : "none";
    }
}

let _inputControllerReady = false;

const SettingsManager = createSettingsManager({
    onRenderDistance: applyRenderDistance,
    onSimulationDistance: applySimulationDistance,
    onFov: applyFovSetting,
    onBrightness: applyBrightnessSetting,
    onHudScale: applyHudScaleSetting,
    onFpsCap: applyFpsCapSetting,
    onMouseSensitivity: applyMouseSensitivitySetting,
    onViewBobbing: (v) => { viewBobbingEnabled = !!v; },
    onCloudMode: (mode) => {
        savedCloudMode = mode;
        if (getDimensionConfig(currentDimension).hasClouds) {
            setCloudMode(mode);
        }
    },
    onFovEffects: (v) => { fovEffectsEnabled = !!v; },
    onHighDpi: applyHighDpiSetting,
    onSmoothLighting: applySmoothLightingSetting,
    onShowDebugHud: applyShowDebugHudSetting,
    onShowCrosshair: applyShowCrosshairSetting,
    onSoundSettingsChanged: (s) => {
        SoundEngine.setAllVolumes({
            master: s.soundMaster / 100,
            records: s.soundRecords / 100,
            weather: s.soundWeather / 100,
            block: s.soundBlock / 100,
            hostile: s.soundHostile / 100,
            neutral: s.soundNeutral / 100,
            player: s.soundPlayer / 100,
            ambient: s.soundAmbient / 100
        });
    },
    onSoundTestClick: () => {
        SoundEngine.unlock();
        SoundEngine.play("ui.button.click");
    },
    onTouchSettingsChanged: (s) => {
        if (_inputControllerReady) {
            InputController.applyTouchSettings(s);
        }
    },
    onOpenTouchLayoutEditor: () => {
        if (_inputControllerReady) {
            InputController.openTouchLayoutEditor();
        }
    },
    onControlSettingsChanged: (s) => {
        if (_inputControllerReady) {
            InputController.applyControlSettings(s);
        }
    }
});
SettingsManager.bindUI();
SettingsManager.applyAll();

/**
 * ワールド上のブロック状態からスポイト(中クリック)で取得すべきアイテムIDを解決する（Java 1.10 準拠）
 */
function resolvePickBlockId(blockId, metadata = 0) {
    const bid = blockId | 0;
    if (bid <= 0 || bid === BLOCK_TYPES.SKY) return 0;

    // ピストンヘッドは粘着/通常をメタデータから判別して対応する本体を返す
    if (BLOCK_TYPES.PISTON_HEAD && bid === BLOCK_TYPES.PISTON_HEAD) {
        const isSticky = hasBlockStateProp(bid, "type") &&
            getBlockStateProp(bid, metadata, "type") === "sticky";
        return (isSticky && BLOCK_TYPES.STICKY_PISTON) ? BLOCK_TYPES.STICKY_PISTON : (BLOCK_TYPES.PISTON || 0);
    }
    if (BLOCK_TYPES.REDSTONE_REPEATER_ON && bid === BLOCK_TYPES.REDSTONE_REPEATER_ON) {
        return BLOCK_TYPES.REDSTONE_REPEATER || bid;
    }
    if (BLOCK_TYPES.WHEAT_CROPS && bid === BLOCK_TYPES.WHEAT_CROPS) {
        return BLOCK_TYPES.WHEAT_SEEDS || 0;
    }
    if (BLOCK_TYPES.TRIPWIRE && bid === BLOCK_TYPES.TRIPWIRE) {
        return BLOCK_TYPES.STRING || 0;
    }

    const cfg = _blockConfigFastArray[bid];
    if (!cfg) return 0;
    if (cfg.pickItemKey) {
        const mapped = keyToId(cfg.pickItemKey);
        if (mapped > 0) return mapped;
    }
    if (cfg.itemdisplay === false) return 0;
    return bid;
}

const InputController = createInputController({
    keys,
    getRenderer: () => renderer,
    getInventoryUI: () => InventoryUI,
    getContainerUI: () => ContainerUI,
    getIsPaused: () => isPaused,
    setIsPaused: (v) => { isPaused = v; },
    getIsInventoryOpen: () => isInventoryOpen,
    getIsContainerOpen: () => isContainerOpen,
    getIsSleeping: () => SurvivalSystem.isSleeping(),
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
    onInteractBlock: (action) => {
        if (SurvivalSystem.isDead()) return;
        BlockInteraction.interactWithBlock(action);
    },
    onPickBlock: () => {
        if (SurvivalSystem.isDead() || PlayerData.data.gameMode === GAME_MODES.SPECTATOR) return;
        const hit = getTargetBlockByDDA(BLOCK_INTERACT_RANGE);
        if (!hit || hit.blockId === BLOCK_TYPES.SKY) return;
        const pickId = resolvePickBlockId(hit.blockId, hit.metadata);
        if (pickId > 0) {
            InventoryUI.pickBlockFromWorld(pickId);
        }
    },
    onPlaceRelease: () => BlockInteraction.clearLastPlaced(),
    onTapAttackEntity: () => (SurvivalSystem.isDead() ? false : BlockInteraction.handleTapAttackEntity()),
    onSwingHand: () => {
        if (SurvivalSystem.isDead() || PlayerData.data.gameMode === GAME_MODES.SPECTATOR) return;
        FirstPersonHand.triggerSwing();
    },
    isRightHoldUseMode: () => (!SurvivalSystem.isDead() && canStartRightHoldUse()),
    onRightHoldStateChange: (active, cancelled) => {
        if (SurvivalSystem.isDead() && active) return;
        setRightHoldUse(active, cancelled);
    },
    isHoldMiningMode: () => (!SurvivalSystem.isDead() && PlayerData.data.gameMode === GAME_MODES.SURVIVAL),
    onMiningStateChange: (active) => {
        if (SurvivalSystem.isDead()) {
            BlockInteraction.setMiningHeld(false);
            return;
        }
        if (active && BlockInteraction.tryAttackEntity()) {
            BlockInteraction.setMiningHeld(false);
            return;
        }
        BlockInteraction.setMiningHeld(active);
    },
    onDropHeldItem: (dropAll) => {
        if (SurvivalSystem.isDead() || PlayerData.data.gameMode === GAME_MODES.SPECTATOR) return;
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
            dropped.count,
            dropped
        );
        FirstPersonHand.triggerSwing();
    },
    onResumeClock: () => { clock.getDelta(); },
    onResetAccumulators: () => {
        physicsAccumulator = 0;
        worldTickAccumulator = 0;
    },
    onCycleCameraMode: cycleCameraPerspective,
    onToggleChunkBorders: () => {
        const visible = WorldOverlays.toggleChunkBorders();
        addChatMessage(
            visible ? "チャンク境界を表示しました" : "チャンク境界を非表示にしました",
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
        BlockInteraction.setMiningHeld(false);
        SurvivalSystem.cancelAll();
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
    onCycleWeather: () => WeatherSystem.cycleWeather(),
    getLookSensitivity: () => lookSensitivityScale,
    isCapturingKeybind: () => SettingsManager.isCapturingKeybind,
    onSaveTouchLayout: (layout) => SettingsManager.saveTouchLayout(layout)
});
_inputControllerReady = true;
InputController.applyControlSettings(SettingsManager.values);
InputController.applyTouchSettings(SettingsManager.values);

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
    SoundEngine,
    ChunkSaveManager,
    setWorldBlock,
    notifyNeighborsNC,
    notifyNeighborsPP,
    PlayerData,
    EntityManager,
    BoatManager,
    FishingManager,
    BlockEntityManager,
    ContainerUI,
    MOB_TYPES,
    GAME_MODES,
    spawnMob: (typeId = MOB_TYPES.PIG, x = player.position.x + 2, y = player.position.y, z = player.position.z + 2) =>
        EntityManager.spawn(typeId, x, y, z),
    cycleCameraPerspective,
    getCameraPerspective: () => cameraPerspective,
    switchDimension,
    getDimension: () => currentDimension,
    getWorldType: () => currentWorldType,
    listWorldTypes,
    setWeather: (mode, durationTicks) => WeatherSystem.setWeather(mode, durationTicks),
    cycleWeather: () => WeatherSystem.cycleWeather(),
    strikeLightning: (wx, wy, wz) => WeatherSystem.strikeLightning(wx, wy, wz),
    on: EngineEvents.on,
    off: EngineEvents.off,
    emit: EngineEvents.emit,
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