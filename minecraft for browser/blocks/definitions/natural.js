"use strict";
import { getBlockStateProp, setBlockStateProp, packRawBlock, getRawBlockId, getRawLocalState } from '../../blockstate.js';
import { createBox, getCustomCollision } from '../collision.js';
import { BLOCK_TYPES, defineBlocks, getBlockConfiguration, getValidVineFaceMask } from '../registry.js';

const CACTUS_COLLISION = Object.freeze([
    createBox(1 / 16, 0, 1 / 16, 15 / 16, 15 / 16, 15 / 16)
]);

function isCactusBlockedByNeighbor(blockId) {
    if (blockId === BLOCK_TYPES.SKY || blockId === BLOCK_TYPES.WATER) return false;
    if (blockId === BLOCK_TYPES.LAVA) return true;
    const cfg = getBlockConfiguration(blockId);
    if (!cfg) return false;
    return cfg.collision !== false || cfg.isOpaqueCube === true;
}

// クロス植物の1行量産ヘルパー
function plant(name, texture, size, offsetY, overwrite = false) {
    return {
        name,
        textures: { all: texture },
        collision: false,
        geometryType: "cross",
        transparent: true,
        lightOpacity: 0,
        overwrite,
        hardness: 0.0,
        customCollision: () => getCustomCollision("cross"),
        cullAdjacentFaces: false,
        screenFill: false,
        previewType: "2D",
        selectionSize: { x: size, y: offsetY * 2, z: size },
        selectionOffset: { x: 0.5, y: offsetY, z: 0.5 }
    };
}

function isReplaceableForDoublePlant(blockId) {
    if (blockId === BLOCK_TYPES.SKY) return true;
    const cfg = getBlockConfiguration(blockId);
    return !!(cfg && (cfg.overwrite === true || cfg.geometryType === "water"));
}

// Java Edition DoublePlantBlock 準拠の 2マス高さ植物ヘルパー（上下ペア自動設置＆連鎖破壊）
function doublePlantBlock(name, bottomTex, topTex, { biomeTint = null, overwrite = false, extra = null } = {}) {
    return {
        name,
        creativeTab: "natural",
        biomeTint,
        properties: { half: ['lower', 'upper'] },
        defaultState: { half: "lower" },
        previewState: { half: "upper" },
        previewTexture: topTex,
        textures: { all: bottomTex },
        stateVariants: {
            "half=lower": {
                biomeTint,
                textures: { all: bottomTex }
            },
            "half=upper": {
                biomeTint,
                textures: { all: topTex }
            }
        },
        collision: false,
        geometryType: "cross",
        transparent: true,
        lightOpacity: 0,
        overwrite,
        hardness: 0.0,
        customCollision: () => getCustomCollision("cross"),
        cullAdjacentFaces: false,
        screenFill: false,
        previewType: "2D",
        selectionSize: { x: 0.8, y: 1.0, z: 0.8 },
        selectionOffset: { x: 0.5, y: 0.5, z: 0.5 },
        canSurvive: (cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) => {
            const half = getBlockStateProp(cfg.id, meta, "half");
            if (half === "upper") {
                if (wy <= 0) return false;
                if (typeof getRawFn === "function") {
                    const belowRaw = getRawFn(wx, wy - 1, wz);
                    if (getRawBlockId(belowRaw) !== cfg.id) return false;
                    return getBlockStateProp(cfg.id, getRawLocalState(belowRaw), "half") === "lower";
                }
                return getBlockIdFn(wx, wy - 1, wz) === cfg.id;
            }

            if (wy <= 0 || wy >= 255) return false;
            const belowId = getBlockIdFn(wx, wy - 1, wz);
            if (
                belowId !== BLOCK_TYPES.GRASS &&
                belowId !== BLOCK_TYPES.DIRT &&
                (!BLOCK_TYPES.FARMLAND || belowId !== BLOCK_TYPES.FARMLAND)
            ) {
                return false;
            }

            const aboveId = getBlockIdFn(wx, wy + 1, wz);
            const alreadyPlaced = (getBlockIdFn(wx, wy, wz) === cfg.id);
            if (alreadyPlaced) {
                if (typeof getRawFn === "function") {
                    const aboveRaw = getRawFn(wx, wy + 1, wz);
                    if (getRawBlockId(aboveRaw) !== cfg.id) return false;
                    return getBlockStateProp(cfg.id, getRawLocalState(aboveRaw), "half") === "upper";
                }
                return aboveId === cfg.id;
            }
            return aboveId === cfg.id || isReplaceableForDoublePlant(aboveId);
        },
        onAfterPlace: ({ x, y, z, blockId, state, setBlock }) => {
            if (getBlockStateProp(blockId, state, "half") !== "lower") return;
            if (y + 1 >= 256) return;
            const upperState = setBlockStateProp(blockId, state, "half", "upper");
            setBlock(x, y + 1, z, packRawBlock(blockId, upperState), {
                notifyNC: false,
                notifyRedstone: false
            });
        },
        ...extra
    };
}

function saplingBlock(name, texture, featureName, extra = null) {
    return {
        ...plant(name, texture, 0.8, 0.4, false),
        properties: { stage: { min: 0, max: 1, default: 0 } },
        canSurvive: (cfg, meta, wx, wy, wz, getBlockIdFn) => {
            if (wy <= 0 || wy >= 255) return false;
            const belowId = getBlockIdFn(wx, wy - 1, wz);
            return (
                belowId === BLOCK_TYPES.GRASS ||
                belowId === BLOCK_TYPES.DIRT ||
                (BLOCK_TYPES.FARMLAND && belowId === BLOCK_TYPES.FARMLAND)
            );
        },
        onRandomTick: ({ x, y, z, blockId, state, getLightLevel, setBlock, nextRng, growFeature }) => {
            const light = getLightLevel(x, y, z);
            if (light < 0) return;
            const sky = (light >> 4) & 15;
            const blk = light & 15;
            if ((sky > blk ? sky : blk) < 9) return;
            if ((nextRng() % 3) !== 0) return;

            const stage = getBlockStateProp(blockId, state, "stage") | 0;
            if (stage === 0) {
                const nextMeta = setBlockStateProp(blockId, state, "stage", 1);
                setBlock(x, y, z, packRawBlock(blockId, nextMeta), true);
            } else if (typeof growFeature === "function") {
                growFeature(featureName, x, y, z);
            }
        },
        onBoneMeal: ({ x, y, z, blockId, state, setBlock, growFeature }) => {
            // Java Edition SaplingBlock#isBonemealSuccess 準拠: 45% の確率で成長段階が進行
            if (Math.random() >= 0.45) return true;
            const stage = getBlockStateProp(blockId, state, "stage") | 0;
            if (stage === 0) {
                const nextMeta = setBlockStateProp(blockId, state, "stage", 1);
                setBlock(x, y, z, packRawBlock(blockId, nextMeta), true);
                return true;
            }
            if (typeof growFeature === "function") {
                growFeature(featureName, x, y, z);
            }
            return true;
        },
        ...extra
    };
}

// Java Edition LeavesBlock 準拠: 葉伝いにマンハッタン距離 6 以内で原木に繋がっているかゼロGC判定
const LEAF_MAX_LOG_DIST = 6;
const LEAF_BFS_SPAN = LEAF_MAX_LOG_DIST * 2 + 1; // 13
const LEAF_BFS_CELLS = LEAF_BFS_SPAN * LEAF_BFS_SPAN * LEAF_BFS_SPAN; // 2197
const _leafVisited = new Uint32Array(LEAF_BFS_CELLS);
const _leafQueue = new Int16Array(LEAF_BFS_CELLS);
const _leafDistQueue = new Uint8Array(LEAF_BFS_CELLS);
let _leafVisitStamp = 1;
const _LEAF_DX = [1, -1, 0, 0, 0, 0];
const _LEAF_DY = [0, 0, 1, -1, 0, 0];
const _LEAF_DZ = [0, 0, 0, 0, 1, -1];

function isLeafSupportedByLog(ox, oy, oz, getBlockId) {
    if (++_leafVisitStamp >= 0x7FFFFFF0) {
        _leafVisited.fill(0);
        _leafVisitStamp = 1;
    }
    const stamp = _leafVisitStamp;
    const center = LEAF_MAX_LOG_DIST;
    const startIdx = (center * LEAF_BFS_SPAN + center) * LEAF_BFS_SPAN + center;
    _leafVisited[startIdx] = stamp;

    let head = 0;
    let tail = 0;
    _leafQueue[tail] = startIdx;
    _leafDistQueue[tail] = 0;
    tail++;

    while (head < tail) {
        const curIdx = _leafQueue[head];
        const curDist = _leafDistQueue[head];
        head++;
        if (curDist >= LEAF_MAX_LOG_DIST) continue;

        const lz = curIdx % LEAF_BFS_SPAN;
        const tmp = (curIdx - lz) / LEAF_BFS_SPAN;
        const ly = tmp % LEAF_BFS_SPAN;
        const lx = (tmp - ly) / LEAF_BFS_SPAN;

        const wx = ox + lx - center;
        const wy = oy + ly - center;
        const wz = oz + lz - center;
        const nextDist = curDist + 1;

        for (let d = 0; d < 6; d++) {
            const nlx = lx + _LEAF_DX[d];
            const nly = ly + _LEAF_DY[d];
            const nlz = lz + _LEAF_DZ[d];
            if (
                nlx < 0 || nlx >= LEAF_BFS_SPAN ||
                nly < 0 || nly >= LEAF_BFS_SPAN ||
                nlz < 0 || nlz >= LEAF_BFS_SPAN
            ) continue;

            const nIdx = (nlx * LEAF_BFS_SPAN + nly) * LEAF_BFS_SPAN + nlz;
            if (_leafVisited[nIdx] === stamp) continue;
            _leafVisited[nIdx] = stamp;

            const ny = wy + _LEAF_DY[d];
            if (ny < 0 || ny >= 256) continue;

            const bid = getBlockId(wx + _LEAF_DX[d], ny, wz + _LEAF_DZ[d]);
            // 未ロードチャンクに接触した場合は原木がある可能性を残し誤消滅を防止
            if (bid < 0) return true;
            if (bid === BLOCK_TYPES.SKY) continue;

            const nCfg = getBlockConfiguration(bid);
            if (!nCfg) continue;
            if (nCfg.isLog === true) return true;
            if (nCfg.geometryType === "leaves" && nextDist < LEAF_MAX_LOG_DIST) {
                _leafQueue[tail] = nIdx;
                _leafDistQueue[tail] = nextDist;
                tail++;
            }
        }
    }
    return false;
}

function leavesBlock(name, texture, extra = null) {
    return {
        name,
        hardness: 0.2,
        biomeTint: "foliage",
        properties: { persistent: false },
        textures: { all: texture },
        geometryType: "leaves",
        transparent: true,
        cullAdjacentFaces: false,
        lightOpacity: 1,
        screenFill: false,
        onPlace: ({ blockId, state }) => setBlockStateProp(blockId, state, "persistent", true),
        onRandomTick: ({ x, y, z, blockId, state, getBlockId, decayBlock }) => {
            if (getBlockStateProp(blockId, state, "persistent")) return;
            if (isLeafSupportedByLog(x, y, z, getBlockId)) return;
            if (typeof decayBlock === "function") {
                decayBlock(x, y, z, blockId, state);
            }
        },
        ...extra
    };
}

defineBlocks({
    SKY: {
        id: 0,
        itemdisplay: false,
        collision: false,
        geometryType: "none",
        transparent: true,
        opacity: 1,
        overwrite: true,
        screenFill: false,
        textures: {}
    },

    GRASS: {
        name: "grass_block",
        hardness: 0.6,
        biomeTint: "grass",
        sideOverlay: "textures/blocks/grass_side_overlay.png",
        properties: { snowy: false },
        textures: {
            top: "textures/blocks/grass_top.png",
            side: "textures/blocks/grass_side.png",
            bottom: "textures/blocks/dirt.png"
        },
        stateVariants: {
            "snowy=false": {
                biomeTint: "grass",
                sideOverlay: "textures/blocks/grass_side_overlay.png",
                textures: {
                    top: "textures/blocks/grass_top.png",
                    side: "textures/blocks/grass_side.png",
                    bottom: "textures/blocks/dirt.png"
                }
            },
            "snowy=true": {
                biomeTint: null,
                sideOverlay: null,
                textures: {
                    top: "textures/blocks/snow.png",
                    side: "textures/blocks/grass_side_snowed.png",
                    bottom: "textures/blocks/dirt.png"
                }
            }
        },
        onPlace: ({ x, y, z, blockId, state, getBlockId }) => {
            const aboveId = getBlockId(x, y + 1, z);
            const shouldBeSnowy = (aboveId === BLOCK_TYPES.SNOW || (BLOCK_TYPES.SNOW_LAYER && aboveId === BLOCK_TYPES.SNOW_LAYER));
            return setBlockStateProp(blockId, state, "snowy", shouldBeSnowy);
        },
        onNeighborChange: ({ x, y, z, blockId, state, getBlockId }) => {
            const aboveId = getBlockId(x, y + 1, z);
            const shouldBeSnowy = (aboveId === BLOCK_TYPES.SNOW || (BLOCK_TYPES.SNOW_LAYER && aboveId === BLOCK_TYPES.SNOW_LAYER));
            if (getBlockStateProp(blockId, state, "snowy") !== shouldBeSnowy) {
                return setBlockStateProp(blockId, state, "snowy", shouldBeSnowy);
            }
            return null;
        },
        onRandomTick: ({ x, y, z, blockId, state, getBlockId, getLightOpacity, getLightLevel, setBlock, nextRng, chunkHeight }) => {
            const aboveId = getBlockId(x, y + 1, z);
            if (aboveId < 0) return;

            const isAboveSnow = (aboveId === BLOCK_TYPES.SNOW || (BLOCK_TYPES.SNOW_LAYER && aboveId === BLOCK_TYPES.SNOW_LAYER));
            if (isAboveSnow) {
                if (!getBlockStateProp(blockId, state, "snowy")) {
                    const nextMeta = setBlockStateProp(blockId, state, "snowy", true);
                    setBlock(x, y, z, packRawBlock(blockId, nextMeta));
                }
                return;
            }

            if (getLightOpacity(aboveId) >= 15 || aboveId === BLOCK_TYPES.WATER || aboveId === BLOCK_TYPES.LAVA) {
                setBlock(x, y, z, BLOCK_TYPES.DIRT);
                return;
            }

            if (getBlockStateProp(blockId, state, "snowy")) {
                const nextMeta = setBlockStateProp(blockId, state, "snowy", false);
                setBlock(x, y, z, packRawBlock(blockId, nextMeta));
            }

            const aboveLight = getLightLevel(x, y + 1, z);
            if (aboveLight < 0) return;
            const sky = (aboveLight >> 4) & 15;
            const blk = aboveLight & 15;
            if ((sky > blk ? sky : blk) < 9) return;

            const r = nextRng();
            const tx = x + ((r % 3) - 1);
            const tz = z + ((((r >>> 4) | 0) % 3) - 1);
            const ty = y + ((((r >>> 8) | 0) % 4) - 1);
            if (ty <= 0 || ty >= chunkHeight - 1) return;

            if (getBlockId(tx, ty, tz) !== BLOCK_TYPES.DIRT) return;

            const targetAboveId = getBlockId(tx, ty + 1, tz);
            if (targetAboveId < 0) return;
            const isTargetSnow = (targetAboveId === BLOCK_TYPES.SNOW || (BLOCK_TYPES.SNOW_LAYER && targetAboveId === BLOCK_TYPES.SNOW_LAYER));
            if (!isTargetSnow && getLightOpacity(targetAboveId) >= 2) return;

            const targetAboveLight = getLightLevel(tx, ty + 1, tz);
            if (targetAboveLight < 0) return;
            const tSky = (targetAboveLight >> 4) & 15;
            const tBlk = targetAboveLight & 15;
            if ((tSky > tBlk ? tSky : tBlk) < 4) return;

            const spreadMeta = setBlockStateProp(
                BLOCK_TYPES.GRASS,
                0,
                "snowy",
                isTargetSnow
            );
            setBlock(tx, ty, tz, packRawBlock(BLOCK_TYPES.GRASS, spreadMeta));
        }
    },

    DIRT: { name: "dirt", hardness: 0.5, textures: { all: "textures/blocks/dirt.png" } },
    SAND: { name: "sand", hardness: 0.5, isFallingBlock: true, textures: { all: "textures/blocks/sand.png" } },
    SANDSTONE: {
        name: "sandstone",
        hardness: 0.8,
        textures: {
            top: "textures/blocks/sandstone_top.png",
            side: "textures/blocks/sandstone_normal.png",
            bottom: "textures/blocks/sandstone_bottom.png"
        }
    },
    SNOW: { name: "snow", hardness: 0.2, textures: { all: "textures/blocks/snow.png" } },
    ICE: {
        name: "ice",
        creativeTab: "natural",
        hardness: 0.5,
        harvestTool: "pickaxe",
        requiresTool: false,
        minToolTier: 0,
        noDrop: true,
        slipperiness: 0.98,
        textures: { all: "textures/blocks/ice.png" },
        transparent: true,
        isTranslucent: true,
        opacity: 0.85,
        lightOpacity: 2,
        cullAdjacentFaces: true,
        screenFill: false,
        onDestroy: ({ x, y, z, isSurvival, getRaw, setBlock }) => {
            // Java Edition IceBlock#playerDestroy 準拠: サバイバル破壊時、真下に固体または液体があれば水源化
            if (!isSurvival || y <= 0 || !BLOCK_TYPES.WATER) return;
            const belowRaw = getRaw(x, y - 1, z);
            const belowId = getRawBlockId(belowRaw);
            if (belowId === BLOCK_TYPES.SKY) return;
            const belowCfg = getBlockConfiguration(belowId);
            if (belowCfg && (belowCfg.collision !== false || belowCfg.geometryType === "water")) {
                setBlock(x, y, z, packRawBlock(BLOCK_TYPES.WATER, 0));
            }
        },
        onRandomTick: ({ x, y, z, getLightLevel, setBlock, setWorldBlock }) => {
            // Java Edition IceBlock#randomTick 準拠: ブロック光(松明等) 11 以上で水源へ融解（日光では溶けない）
            const light = getLightLevel(x, y, z);
            if (light < 0) return;
            const blockLight = light & 15;
            if (blockLight > 10 && BLOCK_TYPES.WATER) {
                const waterRaw = packRawBlock(BLOCK_TYPES.WATER, 0);
                if (typeof setWorldBlock === "function") {
                    setWorldBlock(x, y, z, waterRaw, { persist: false });
                } else {
                    setBlock(x, y, z, waterRaw);
                }
            }
        }
    },
    SNOW_LAYER: {
        name: "snow_layer",
        creativeTab: "natural",
        isSnowLayer: true,
        hardness: 0.1,
        harvestTool: "shovel",
        requiresTool: true,
        minToolTier: 0,
        properties: { layers: [1, 2, 3, 4, 5, 6, 7, 8] },
        defaultState: { layers: 1 },
        previewState: { layers: 1 },
        shapeMode: "raw",
        selectionPreset: "snow_layer",
        geometryType: "snow_layer",
        textures: { all: "textures/blocks/snow.png" },
        collision: true,
        transparent: true,
        overwrite: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        previewType: "3D",
        pistonPushReaction: "destroy",
        canSurvive: (cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) => {
            if (wy <= 0 || wy >= 255) return false;
            const belowId = getBlockIdFn(wx, wy - 1, wz);
            if (belowId <= 0 || belowId === BLOCK_TYPES.SKY || belowId === BLOCK_TYPES.WATER || belowId === BLOCK_TYPES.LAVA) {
                return false;
            }
            if (belowId === BLOCK_TYPES.SNOW_LAYER) {
                if (typeof getRawFn !== "function") return false;
                const belowRaw = getRawFn(wx, wy - 1, wz);
                const belowLayers = getBlockStateProp(belowId, getRawLocalState(belowRaw), "layers") | 0;
                return belowLayers >= 8;
            }
            const belowCfg = getBlockConfiguration(belowId);
            if (!belowCfg) return false;
            if (belowCfg.isOpaqueCube === true || belowCfg.geometryType === "leaves") return true;
            if (belowCfg.isSlab === true && typeof getRawFn === "function") {
                const belowRaw = getRawFn(wx, wy - 1, wz);
                const slabType = getBlockStateProp(belowId, getRawLocalState(belowRaw), "type");
                return slabType === "top" || slabType === "double";
            }
            return false;
        },
        onRandomTick: ({ x, y, z, getLightLevel, setBlock, setWorldBlock }) => {
            // Java Edition SnowLayerBlock#randomTick 準拠: ブロック光(松明等)が11以上で融解（日光では溶けない）
            const light = getLightLevel(x, y, z);
            if (light < 0) return;
            const blockLight = light & 15;
            if (blockLight > 11) {
                if (typeof setWorldBlock === "function") {
                    setWorldBlock(x, y, z, BLOCK_TYPES.SKY, { persist: false });
                } else {
                    setBlock(x, y, z, BLOCK_TYPES.SKY);
                }
            }
        }
    },
    GRAVEL: { name: "gravel", hardness: 0.6, isFallingBlock: true, textures: { all: "textures/blocks/gravel.png" } },
    CLAY: {
        name: "clay",
        creativeTab: "natural",
        hardness: 0.6,
        harvestTool: "shovel",
        requiresTool: false,
        minToolTier: 0,
        textures: { all: "textures/blocks/clay.png" },
        fallbackTexture: "textures/blocks/gravel.png"
    },
    GRANITE: {
        name: "granite",
        creativeTab: "natural",
        hardness: 1.5,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        textures: { all: "textures/blocks/stone_granite.png" },
        fallbackTexture: "textures/blocks/stone.png"
    },
    POLISHED_GRANITE: {
        name: "polished_granite",
        hardness: 1.5,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        textures: { all: "textures/blocks/stone_granite_smooth.png" },
        fallbackTexture: "textures/blocks/stone_granite.png"
    },
    DIORITE: {
        name: "diorite",
        creativeTab: "natural",
        hardness: 1.5,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        textures: { all: "textures/blocks/stone_diorite.png" },
        fallbackTexture: "textures/blocks/stone.png"
    },
    POLISHED_DIORITE: {
        name: "polished_diorite",
        hardness: 1.5,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        textures: { all: "textures/blocks/stone_diorite_smooth.png" },
        fallbackTexture: "textures/blocks/stone_diorite.png"
    },
    ANDESITE: {
        name: "andesite",
        creativeTab: "natural",
        hardness: 1.5,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        textures: { all: "textures/blocks/stone_andesite.png" },
        fallbackTexture: "textures/blocks/stone.png"
    },
    POLISHED_ANDESITE: {
        name: "polished_andesite",
        hardness: 1.5,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        textures: { all: "textures/blocks/stone_andesite_smooth.png" },
        fallbackTexture: "textures/blocks/stone_andesite.png"
    },

    LOG_OAK: {
        name: "log_oak",
        hardness: 2.0,
        isLog: true,
        textures: {
            top: "textures/blocks/log_oak_top.png",
            bottom: "textures/blocks/log_oak_top.png",
            side: "textures/blocks/log_oak.png"
        }
    },

    LOG_BIRCH: {
        name: "log_birch",
        creativeTab: "natural",
        hardness: 2.0,
        isLog: true,
        textures: {
            top: "textures/blocks/log_birch_top.png",
            bottom: "textures/blocks/log_birch_top.png",
            side: "textures/blocks/log_birch.png"
        }
    },

    LEAVES_OAK: leavesBlock("leaves_oak", "textures/blocks/leaves_oak.png"),
    LEAVES_BIRCH: leavesBlock("leaves_birch", "textures/blocks/leaves_birch.png", { creativeTab: "natural" }),

    MUSHROOM_BLOCK_RED: {
        name: "red_mushroom_block",
        creativeTab: "natural",
        hardness: 0.2,
        textures: {
            top: "textures/blocks/mushroom_block_skin_red.png",
            side: "textures/blocks/mushroom_block_skin_red.png",
            bottom: "textures/blocks/mushroom_block_inside.png"
        }
    },

    MUSHROOM_BLOCK_BROWN: {
        name: "brown_mushroom_block",
        creativeTab: "natural",
        hardness: 0.2,
        textures: {
            top: "textures/blocks/mushroom_block_skin_brown.png",
            side: "textures/blocks/mushroom_block_skin_brown.png",
            bottom: "textures/blocks/mushroom_block_inside.png"
        }
    },

    MUSHROOM_STEM: {
        name: "mushroom_stem",
        creativeTab: "natural",
        hardness: 0.2,
        textures: {
            top: "textures/blocks/mushroom_block_inside.png",
            bottom: "textures/blocks/mushroom_block_inside.png",
            side: "textures/blocks/mushroom_block_skin_stem.png"
        }
    },

    FLOWER: plant("flower", "textures/blocks/flower.png", 0.4, 0.3, false),
    FLOWER_ROSE: plant("flower_rose", "textures/blocks/flower_rose.png", 0.4, 0.3, false),
    FLOWER_BLUE_ORCHID: { ...plant("flower_blue_orchid", "textures/blocks/flower_blue_orchid.png", 0.5, 0.35, false), creativeTab: "natural" },
    FLOWER_ALLIUM: { ...plant("flower_allium", "textures/blocks/flower_allium.png", 0.5, 0.35, false), creativeTab: "natural" },
    FLOWER_HOUSTONIA: { ...plant("flower_houstonia", "textures/blocks/flower_houstonia.png", 0.5, 0.3, false), creativeTab: "natural" },
    FLOWER_TULIP_RED: { ...plant("flower_tulip_red", "textures/blocks/flower_tulip_red.png", 0.4, 0.35, false), creativeTab: "natural" },
    FLOWER_TULIP_ORANGE: { ...plant("flower_tulip_orange", "textures/blocks/flower_tulip_orange.png", 0.4, 0.35, false), creativeTab: "natural" },
    FLOWER_TULIP_WHITE: { ...plant("flower_tulip_white", "textures/blocks/flower_tulip_white.png", 0.4, 0.35, false), creativeTab: "natural" },
    FLOWER_TULIP_PINK: { ...plant("flower_tulip_pink", "textures/blocks/flower_tulip_pink.png", 0.4, 0.35, false), creativeTab: "natural" },
    FLOWER_OXEYE_DAISY: { ...plant("flower_oxeye_daisy", "textures/blocks/flower_oxeye_daisy.png", 0.5, 0.35, false), creativeTab: "natural" },
    TALLGRASS: { ...plant("tallgrass", "textures/blocks/tallgrass.png", 0.8, 0.4, true), biomeTint: "grass" },
    FERN: { ...plant("fern", "textures/blocks/fern.png", 0.8, 0.4, true), creativeTab: "natural", biomeTint: "grass" },
    DOUBLE_TALLGRASS: doublePlantBlock(
        "double_tallgrass",
        "textures/blocks/double_plant_grass_bottom.png",
        "textures/blocks/double_plant_grass_top.png",
        { biomeTint: "grass", overwrite: true }
    ),
    LARGE_FERN: doublePlantBlock(
        "large_fern",
        "textures/blocks/double_plant_fern_bottom.tga",
        "textures/blocks/double_plant_fern_top.tga",
        {
            biomeTint: "grass",
            overwrite: true,
            extra: { previewTexture: "textures/blocks/double_plant_fern_carried.png" }
        }
    ),
    ROSE_BUSH: doublePlantBlock(
        "rose_bush",
        "textures/blocks/double_plant_rose_bottom.png",
        "textures/blocks/double_plant_rose_top.png"
    ),
    PEONY: doublePlantBlock(
        "peony",
        "textures/blocks/double_plant_paeonia_bottom.png",
        "textures/blocks/double_plant_paeonia_top.png"
    ),
    MUSHROOM_RED: plant("mushroom_red", "textures/blocks/mushroom_red.png", 0.5, 0.25, true),
    MUSHROOM_BROWN: plant("mushroom_brown", "textures/blocks/mushroom_brown.png", 0.5, 0.25, true),
    SAPLING_OAK: saplingBlock("sapling_oak", "textures/blocks/sapling_oak.png", "OAK_TREE"),
    SAPLING_BIRCH: saplingBlock("sapling_birch", "textures/blocks/sapling_birch.png", "BIRCH_TREE", { creativeTab: "natural" }),
    DEADBUSH: plant("deadbush", "textures/blocks/deadbush.png", 0.8, 0.4, false),

    CACTUS: {
        name: "cactus",
        creativeTab: "natural",
        hardness: 0.4,
        geometryType: "cactus",
        transparent: true,
        alphaCutout: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        collision: true,
        customCollision: () => CACTUS_COLLISION,
        selectionSize: { x: 14 / 16, y: 1, z: 14 / 16 },
        selectionOffset: { x: 0.5, y: 0.5, z: 0.5 },
        textures: {
            top: "textures/blocks/cactus_top.tga",
            side: "textures/blocks/cactus_side.tga",
            bottom: "textures/blocks/cactus_bottom.tga"
        },
        canSurvive: (cfg, meta, wx, wy, wz, getBlockIdFn) => {
            if (wy <= 0 || wy >= 255) return false;
            const belowId = getBlockIdFn(wx, wy - 1, wz);
            if (belowId !== BLOCK_TYPES.SAND && belowId !== BLOCK_TYPES.CACTUS) return false;
            if (isCactusBlockedByNeighbor(getBlockIdFn(wx + 1, wy, wz))) return false;
            if (isCactusBlockedByNeighbor(getBlockIdFn(wx - 1, wy, wz))) return false;
            if (isCactusBlockedByNeighbor(getBlockIdFn(wx, wy, wz + 1))) return false;
            if (isCactusBlockedByNeighbor(getBlockIdFn(wx, wy, wz - 1))) return false;
            return true;
        },
        onRandomTick: ({ x, y, z, getBlockId, setBlock, nextRng, chunkHeight }) => {
            if (y + 1 >= chunkHeight) return;
            if (getBlockId(x, y + 1, z) !== BLOCK_TYPES.SKY) return;
            // 下方向に連続するサボテンの高さを数え、最大3段まで成長
            let height = 1;
            while (height < 3 && y - height >= 0 && getBlockId(x, y - height, z) === BLOCK_TYPES.CACTUS) {
                height++;
            }
            if (height >= 3) return;
            if ((nextRng() & 15) !== 0) return;

            const ny = y + 1;
            if (
                isCactusBlockedByNeighbor(getBlockId(x + 1, ny, z)) ||
                isCactusBlockedByNeighbor(getBlockId(x - 1, ny, z)) ||
                isCactusBlockedByNeighbor(getBlockId(x, ny, z + 1)) ||
                isCactusBlockedByNeighbor(getBlockId(x, ny, z - 1))
            ) {
                return;
            }
            setBlock(x, ny, z, BLOCK_TYPES.CACTUS);
        }
    },

    SUGAR_CANE: {
        ...plant("sugar_cane", "textures/blocks/reeds.png", 0.75, 0.5, false),
        creativeTab: "natural",
        biomeTint: "grass",
        supportRule: "none",
        canSurvive: (cfg, meta, wx, wy, wz, getBlockIdFn) => {
            if (wy <= 0 || wy >= 255) return false;
            const belowId = getBlockIdFn(wx, wy - 1, wz);
            if (belowId === BLOCK_TYPES.SUGAR_CANE) return true;
            if (belowId !== BLOCK_TYPES.GRASS && belowId !== BLOCK_TYPES.DIRT && belowId !== BLOCK_TYPES.SAND) {
                return false;
            }
            const by = wy - 1;
            return (
                getBlockIdFn(wx + 1, by, wz) === BLOCK_TYPES.WATER ||
                getBlockIdFn(wx - 1, by, wz) === BLOCK_TYPES.WATER ||
                getBlockIdFn(wx, by, wz + 1) === BLOCK_TYPES.WATER ||
                getBlockIdFn(wx, by, wz - 1) === BLOCK_TYPES.WATER
            );
        },
        onRandomTick: ({ x, y, z, getBlockId, setBlock, nextRng, chunkHeight }) => {
            if (y + 1 >= chunkHeight) return;
            if (getBlockId(x, y + 1, z) !== BLOCK_TYPES.SKY) return;
            let height = 1;
            while (height < 3 && y - height >= 0 && getBlockId(x, y - height, z) === BLOCK_TYPES.SUGAR_CANE) {
                height++;
            }
            if (height >= 3) return;
            if ((nextRng() & 15) !== 0) return;
            setBlock(x, y + 1, z, BLOCK_TYPES.SUGAR_CANE);
        }
    },

    VINE: {
        name: "vine",
        creativeTab: "natural",
        biomeTint: "foliage",
        properties: {
            north: { bool: true, shift: 0 },
            south: { bool: true, shift: 1 },
            east: { bool: true, shift: 2 },
            west: { bool: true, shift: 3 },
            up: { bool: true, shift: 4 }
        },
        defaultState: { north: true },
        previewState: { north: true },
        placementRule: "vine",
        supportRule: "vine",
        shapeMode: "raw",
        selectionPreset: "vine",
        geometryType: "vine",
        textures: { all: "textures/blocks/vine.png" },
        alphaCutout: true,
        collision: false,
        transparent: true,
        overwrite: true,
        lightOpacity: 0,
        hardness: 0.2,
        cullAdjacentFaces: false,
        screenFill: false,
        previewType: "2D",
        onPlace: ({ x, y, z, state, getRaw }) => {
            const existingRaw = getRaw(x, y, z);
            if (getRawBlockId(existingRaw) === BLOCK_TYPES.VINE) {
                return (getRawLocalState(existingRaw) | state) & 31;
            }
            return state & 31;
        },
        onNeighborChange: ({ x, y, z, state, getBlockId, getRaw }) => {
            const nextMask = getValidVineFaceMask(x, y, z, state, getBlockId, getRaw);
            if (nextMask > 0 && nextMask !== (state & 31)) {
                return nextMask;
            }
            return null;
        },
        onRandomTick: ({ x, y, z, state, getBlockId, setBlock, nextRng }) => {
            if (y <= 1) return;
            if ((nextRng() & 3) !== 0) return;
            const horizMask = state & 15;
            if (horizMask === 0) return;
            if (getBlockId(x, y - 1, z) !== BLOCK_TYPES.SKY) return;
            setBlock(x, y - 1, z, packRawBlock(BLOCK_TYPES.VINE, horizMask));
        }
    },

    WATER: {
        name: "water",
        biomeTint: "water",
        properties: { level: { min: 0, max: 7, default: 0 }, falling: false },
        textures: { all: "textures/blocks/water_still_grey.png" },
        animated: { frameTime: 2 },
        collision: false,
        transparent: true,
        opacity: 0.8,
        targetblock: false,
        lightOpacity: 2,
        overwrite: true,
        cullAdjacentFaces: true,
        screenFill: { enabled: true, opacity: 0.5 },
        geometryType: "water",
        previewType: "3D"
    },

    LAVA: {
        name: "lava",
        properties: { level: { min: 0, max: 7, default: 0 }, falling: false },
        textures: { all: "textures/blocks/lava_still.png" },
        animated: { frameTime: 10, interpolate: true, pingPong: true },
        collision: false,
        transparent: true,
        opacity: 1,
        targetblock: false,
        overwrite: true,
        cullAdjacentFaces: true,
        screenFill: { enabled: true, opacity: 0.85 },
        geometryType: "water",
        lightLevel: 15,
        previewType: "3D"
    },

    FIRE: {
        name: "fire",
        creativeTab: "functional",
        properties: { age: { min: 0, max: 15, default: 0 } },
        supportRule: "fire",
        shapeMode: "connect_fire",
        geometryType: "fire",
        textures: { all: "textures/blocks/fire_0.png" },
        animated: { frameTime: 1, doubleSide: true },
        alphaCutout: true,
        collision: false,
        transparent: true,
        overwrite: true,
        lightOpacity: 0,
        lightLevel: 15,
        hardness: 0.0,
        cullAdjacentFaces: false,
        screenFill: false,
        previewType: "2D",
        selectionSize: { x: 1, y: 0.0625, z: 1 },
        selectionOffset: { x: 0.5, y: 0.03125, z: 0.5 }
    }
});