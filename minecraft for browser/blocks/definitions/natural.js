"use strict";
import {
    getBlockStateProp,
    setBlockStateProp,
    packRawBlock,
    getRawBlockId,
    getRawLocalState
} from '../../blockstate.js';
import { getCustomCollision } from '../collision.js';
import {
    BLOCK_TYPES,
    SUPPORT_TYPES,
    canSupportTop,
    defineBlocks,
    getBlockConfiguration,
    getValidVineFaceMask
} from '../registry.js';
import {
    WORLD_HEIGHT,
    isSoilBlock,
    getMaxLight,
    canSurviveVerticalPair,
    placeVerticalPairUpper,
    destroyVerticalPair,
    tryGrowVerticalPlant
} from './shared.js';

function isSnowBlock(id) {
    return id === BLOCK_TYPES.SNOW || (BLOCK_TYPES.SNOW_LAYER && id === BLOCK_TYPES.SNOW_LAYER);
}

function isCactusBlockedByNeighbor(blockId) {
    if (blockId === BLOCK_TYPES.SKY || blockId === BLOCK_TYPES.WATER) return false;
    if (blockId === BLOCK_TYPES.LAVA) return true;
    const cfg = getBlockConfiguration(blockId);
    return !!(cfg && (cfg.collision !== false || cfg.isOpaqueCube === true));
}

function hasCactusBlockingNeighbor(x, y, z, getBlockId) {
    return (
        isCactusBlockedByNeighbor(getBlockId(x + 1, y, z)) ||
        isCactusBlockedByNeighbor(getBlockId(x - 1, y, z)) ||
        isCactusBlockedByNeighbor(getBlockId(x, y, z + 1)) ||
        isCactusBlockedByNeighbor(getBlockId(x, y, z - 1))
    );
}

function stoneVariant(name, texture, fallbackTexture, creativeTab = null) {
    const def = {
        name,
        hardness: 1.5,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        textures: { all: texture },
        fallbackTexture
    };
    if (creativeTab) def.creativeTab = creativeTab;
    return def;
}

function plant(name, texture, size, offsetY, overwrite = false, extra = null) {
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
        selectionOffset: { x: 0.5, y: offsetY, z: 0.5 },
        ...extra
    };
}

// Java Edition DoublePlantBlock 準拠（上下ペア自動設置＆連鎖破壊）
function doublePlantBlock(name, bottomTex, topTex, { biomeTint = null, overwrite = false, extra = null } = {}) {
    return {
        ...plant(name, bottomTex, 0.8, 0.5, overwrite),
        creativeTab: "natural",
        biomeTint,
        properties: { half: ['lower', 'upper'] },
        defaultState: { half: "lower" },
        previewState: { half: "upper" },
        previewTexture: topTex,
        stateVariants: {
            "half=lower": { biomeTint, textures: { all: bottomTex } },
            "half=upper": { biomeTint, textures: { all: topTex } }
        },
        canSurvive: (cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) =>
            canSurviveVerticalPair(
                cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn,
                (gx, gy, gz, gId) => isSoilBlock(gId(gx, gy, gz))
            ),
        onAfterPlace: placeVerticalPairUpper,
        onDestroy: destroyVerticalPair,
        ...extra
    };
}

function advanceSaplingStage({ x, y, z, blockId, state, setBlock, growFeature }, featureName) {
    const stage = getBlockStateProp(blockId, state, "stage") | 0;
    if (stage === 0) {
        setBlock(x, y, z, packRawBlock(blockId, setBlockStateProp(blockId, state, "stage", 1)), true);
    } else if (typeof growFeature === "function") {
        growFeature(featureName, x, y, z);
    }
}

function saplingBlock(name, texture, featureName, extra = null) {
    return {
        ...plant(name, texture, 0.8, 0.4, false),
        properties: { stage: { min: 0, max: 1, default: 0 } },
        canSurvive: (cfg, meta, wx, wy, wz, getBlockIdFn) =>
            wy > 0 && wy < WORLD_HEIGHT - 1 && isSoilBlock(getBlockIdFn(wx, wy - 1, wz)),
        onRandomTick: (ctx) => {
            if (getMaxLight(ctx.getLightLevel, ctx.x, ctx.y, ctx.z, ctx.skyDarken) < 9) return;
            if ((ctx.nextRng() % 3) !== 0) return;
            advanceSaplingStage(ctx, featureName);
        },
        onBoneMeal: (ctx) => {
            if (Math.random() < 0.45) advanceSaplingStage(ctx, featureName);
            return true;
        },
        ...extra
    };
}

// Java Edition LeavesBlock 準拠: マンハッタン距離 6 以内で原木接続をゼロGC BFS 判定
const LEAF_MAX_LOG_DIST = 6;
const LEAF_BFS_SPAN = LEAF_MAX_LOG_DIST * 2 + 1;
const LEAF_BFS_CELLS = LEAF_BFS_SPAN * LEAF_BFS_SPAN * LEAF_BFS_SPAN;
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
    let tail = 1;
    _leafQueue[0] = startIdx;
    _leafDistQueue[0] = 0;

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
            if (nlx < 0 || nlx >= LEAF_BFS_SPAN || nly < 0 || nly >= LEAF_BFS_SPAN || nlz < 0 || nlz >= LEAF_BFS_SPAN) {
                continue;
            }
            const nIdx = (nlx * LEAF_BFS_SPAN + nly) * LEAF_BFS_SPAN + nlz;
            if (_leafVisited[nIdx] === stamp) continue;
            _leafVisited[nIdx] = stamp;

            const ny = wy + _LEAF_DY[d];
            if (ny < 0 || ny >= WORLD_HEIGHT) continue;

            const bid = getBlockId(wx + _LEAF_DX[d], ny, wz + _LEAF_DZ[d]);
            if (bid < 0) return true; // 未ロードチャンク境界は誤消滅防止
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

function computeLeafDistance(x, y, z, getRaw) {
    let minDist = 7;
    for (let d = 0; d < 6; d++) {
        const ny = y + _LEAF_DY[d];
        if (ny < 0 || ny >= WORLD_HEIGHT) continue;
        const nRaw = getRaw(x + _LEAF_DX[d], ny, z + _LEAF_DZ[d]);
        if (nRaw <= 0) continue;
        const nId = getRawBlockId(nRaw);
        const nCfg = getBlockConfiguration(nId);
        if (!nCfg) continue;
        if (nCfg.isLog === true) return 1;
        if (nCfg.geometryType === "leaves") {
            const nDist = (getBlockStateProp(nId, getRawLocalState(nRaw), "distance") | 0) + 1;
            if (nDist < minDist) minDist = nDist;
        }
    }
    return minDist;
}

function leavesBlock(name, texture, extra = null) {
    return {
        name,
        hardness: 0.2,
        biomeTint: "foliage",
        // 先頭(0)を 7 にすることで既存ワールド・自然生成木の meta=0 と互換を保ちつつ、葉っぱ信号線を1gt伝播で再現
        properties: {
            distance: [7, 1, 2, 3, 4, 5, 6],
            persistent: false
        },
        defaultState: { distance: 7, persistent: false },
        previewState: { distance: 7, persistent: true },
        textures: { all: texture },
        geometryType: "leaves",
        transparent: true,
        cullAdjacentFaces: false,
        lightOpacity: 1,
        screenFill: false,
        pistonPushReaction: "destroy",
        onPlace: ({ x, y, z, blockId, state, getRaw }) => {
            const persistentState = setBlockStateProp(blockId, state, "persistent", true);
            return setBlockStateProp(blockId, persistentState, "distance", computeLeafDistance(x, y, z, getRaw));
        },
        onShapeUpdate: ({ x, y, z, blockId, state, getRaw, hasScheduled, scheduleTick }) => {
            const curDist = getBlockStateProp(blockId, state, "distance") | 0;
            const nextDist = computeLeafDistance(x, y, z, getRaw);
            if (nextDist === curDist) return;
            if (typeof hasScheduled === "function" && hasScheduled("block_tick")) return;
            scheduleTick(1, "block_tick", 0, 0);
        },
        onScheduledTick: ({ x, y, z, id, meta, getRaw, setBlock }) => {
            const curDist = getBlockStateProp(id, meta, "distance") | 0;
            const nextDist = computeLeafDistance(x, y, z, getRaw);
            if (nextDist !== curDist) {
                setBlock(x, y, z, packRawBlock(id, setBlockStateProp(id, meta, "distance", nextDist)), false);
            }
        },
        onRandomTick: ({ x, y, z, blockId, state, getBlockId, decayBlock }) => {
            if (getBlockStateProp(blockId, state, "persistent")) return;
            if ((getBlockStateProp(blockId, state, "distance") | 0) < 7) return;
            if (!isLeafSupportedByLog(x, y, z, getBlockId) && typeof decayBlock === "function") {
                decayBlock(x, y, z, blockId, state);
            }
        },
        ...extra
    };
}

const GRASS_NORMAL_TEX = Object.freeze({
    top: "textures/blocks/grass_top.png",
    side: "textures/blocks/grass_side.png",
    bottom: "textures/blocks/dirt.png"
});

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
        textures: GRASS_NORMAL_TEX,
        stateVariants: {
            "snowy=false": {
                biomeTint: "grass",
                sideOverlay: "textures/blocks/grass_side_overlay.png",
                textures: GRASS_NORMAL_TEX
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
        onPlace: ({ x, y, z, blockId, state, getBlockId }) =>
            setBlockStateProp(blockId, state, "snowy", isSnowBlock(getBlockId(x, y + 1, z))),
        onNeighborChange: ({ x, y, z, blockId, state, getBlockId }) => {
            const snowy = isSnowBlock(getBlockId(x, y + 1, z));
            return getBlockStateProp(blockId, state, "snowy") !== snowy
                ? setBlockStateProp(blockId, state, "snowy", snowy)
                : null;
        },
        onBoneMeal: ({ x, y, z, chunkHeight = WORLD_HEIGHT, getBlockId, setWorldBlock }) => {
            if (y + 1 >= chunkHeight || getBlockId(x, y + 1, z) !== BLOCK_TYPES.SKY) return false;
            let placedAny = false;
            for (let attempt = 0; attempt < 24; attempt++) {
                const gx = x + ((Math.random() * 5) | 0) - 2;
                const gz = z + ((Math.random() * 5) | 0) - 2;
                const gy = y + 1 + ((Math.random() * 3) | 0) - 1;
                if (gy <= 1 || gy >= chunkHeight - 1) continue;
                if (getBlockId(gx, gy, gz) !== BLOCK_TYPES.SKY) continue;
                if (getBlockId(gx, gy - 1, gz) !== BLOCK_TYPES.GRASS) continue;
                let plantId = BLOCK_TYPES.TALLGRASS || 0;
                if (Math.random() < 0.12) {
                    plantId = (Math.random() < 0.5 && BLOCK_TYPES.FLOWER)
                        ? BLOCK_TYPES.FLOWER
                        : (BLOCK_TYPES.FLOWER_ROSE || plantId);
                }
                if (plantId > 0 && setWorldBlock(gx, gy, gz, plantId)) {
                    placedAny = true;
                }
            }
            return placedAny;
        },
        onRandomTick: ({ x, y, z, blockId, state, skyDarken, getBlockId, getLightOpacity, getLightLevel, setBlock, nextRng, chunkHeight }) => {
            const aboveId = getBlockId(x, y + 1, z);
            if (aboveId < 0) return;

            if (isSnowBlock(aboveId)) {
                if (!getBlockStateProp(blockId, state, "snowy")) {
                    setBlock(x, y, z, packRawBlock(blockId, setBlockStateProp(blockId, state, "snowy", true)));
                }
                return;
            }
            if (getLightOpacity(aboveId) >= 15 || aboveId === BLOCK_TYPES.WATER || aboveId === BLOCK_TYPES.LAVA) {
                setBlock(x, y, z, BLOCK_TYPES.DIRT);
                return;
            }
            if (getBlockStateProp(blockId, state, "snowy")) {
                setBlock(x, y, z, packRawBlock(blockId, setBlockStateProp(blockId, state, "snowy", false)));
            }
            if (getMaxLight(getLightLevel, x, y + 1, z, skyDarken) < 9) return;

            const r = nextRng();
            const tx = x + ((r % 3) - 1);
            const tz = z + ((((r >>> 4) | 0) % 3) - 1);
            const ty = y + ((((r >>> 8) | 0) % 4) - 1);
            if (ty <= 0 || ty >= chunkHeight - 1 || getBlockId(tx, ty, tz) !== BLOCK_TYPES.DIRT) return;

            const targetAboveId = getBlockId(tx, ty + 1, tz);
            if (targetAboveId < 0) return;
            const isTargetSnow = isSnowBlock(targetAboveId);
            if (!isTargetSnow && getLightOpacity(targetAboveId) >= 2) return;
            if (getMaxLight(getLightLevel, tx, ty + 1, tz, skyDarken) < 4) return;

            setBlock(tx, ty, tz, packRawBlock(BLOCK_TYPES.GRASS, setBlockStateProp(BLOCK_TYPES.GRASS, 0, "snowy", isTargetSnow)));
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
        lightOpacity: 3,
        cullAdjacentFaces: true,
        screenFill: false,
        onDestroy: ({ x, y, z, isSurvival, getRaw, setBlock }) => {
            if (!isSurvival || y <= 0 || !BLOCK_TYPES.WATER) return;
            const belowId = getRawBlockId(getRaw(x, y - 1, z));
            if (belowId === BLOCK_TYPES.SKY) return;
            const belowCfg = getBlockConfiguration(belowId);
            if (belowCfg && (belowCfg.collision !== false || belowCfg.geometryType === "water")) {
                setBlock(x, y, z, packRawBlock(BLOCK_TYPES.WATER, 0));
            }
        },
        onRandomTick: ({ x, y, z, getLightLevel, setBlock, setWorldBlock }) => {
            const light = getLightLevel(x, y, z);
            if (light < 0 || (light & 15) <= 10 || !BLOCK_TYPES.WATER) return;
            const waterRaw = packRawBlock(BLOCK_TYPES.WATER, 0);
            if (typeof setWorldBlock === "function") setWorldBlock(x, y, z, waterRaw, { persist: false });
            else setBlock(x, y, z, waterRaw);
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
            if (wy <= 0 || wy >= WORLD_HEIGHT - 1) return false;
            // 統一支持 API (FULL 上面・透過キューブ除外) ＋ 葉ブロック許可
            if (canSupportTop(wx, wy - 1, wz, SUPPORT_TYPES.FULL, getBlockIdFn, getRawFn, { allowTransparentCube: false })) {
                return true;
            }
            const belowCfg = getBlockConfiguration(getBlockIdFn(wx, wy - 1, wz));
            return !!(belowCfg && belowCfg.geometryType === "leaves");
        },
        onRandomTick: ({ x, y, z, getLightLevel, setBlock, setWorldBlock }) => {
            const light = getLightLevel(x, y, z);
            if (light < 0 || (light & 15) <= 11) return;
            if (typeof setWorldBlock === "function") setWorldBlock(x, y, z, BLOCK_TYPES.SKY, { persist: false });
            else setBlock(x, y, z, BLOCK_TYPES.SKY);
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
    GRANITE: stoneVariant("granite", "textures/blocks/stone_granite.png", "textures/blocks/stone.png", "natural"),
    POLISHED_GRANITE: stoneVariant("polished_granite", "textures/blocks/stone_granite_smooth.png", "textures/blocks/stone_granite.png"),
    DIORITE: stoneVariant("diorite", "textures/blocks/stone_diorite.png", "textures/blocks/stone.png", "natural"),
    POLISHED_DIORITE: stoneVariant("polished_diorite", "textures/blocks/stone_diorite_smooth.png", "textures/blocks/stone_diorite.png"),
    ANDESITE: stoneVariant("andesite", "textures/blocks/stone_andesite.png", "textures/blocks/stone.png", "natural"),
    POLISHED_ANDESITE: stoneVariant("polished_andesite", "textures/blocks/stone_andesite_smooth.png", "textures/blocks/stone_andesite.png"),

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
    LOG_SPRUCE: {
        name: "log_spruce",
        creativeTab: "natural",
        hardness: 2.0,
        isLog: true,
        textures: {
            top: "textures/blocks/log_spruce_top.png",
            bottom: "textures/blocks/log_spruce_top.png",
            side: "textures/blocks/log_spruce.png"
        }
    },

    LEAVES_OAK: leavesBlock("leaves_oak", "textures/blocks/leaves_oak.png"),
    LEAVES_BIRCH: leavesBlock("leaves_birch", "textures/blocks/leaves_birch.png", { creativeTab: "natural" }),
    LEAVES_SPRUCE: leavesBlock("leaves_spruce", "textures/blocks/leaves_spruce.png", { creativeTab: "natural" }),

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

    FLOWER: plant("flower", "textures/blocks/flower.png", 0.4, 0.3),
    FLOWER_ROSE: plant("flower_rose", "textures/blocks/flower_rose.png", 0.4, 0.3),
    ...Object.fromEntries([
        ["FLOWER_BLUE_ORCHID", "flower_blue_orchid", 0.5, 0.35],
        ["FLOWER_ALLIUM", "flower_allium", 0.5, 0.35],
        ["FLOWER_HOUSTONIA", "flower_houstonia", 0.5, 0.3],
        ["FLOWER_TULIP_RED", "flower_tulip_red", 0.4, 0.35],
        ["FLOWER_TULIP_ORANGE", "flower_tulip_orange", 0.4, 0.35],
        ["FLOWER_TULIP_WHITE", "flower_tulip_white", 0.4, 0.35],
        ["FLOWER_TULIP_PINK", "flower_tulip_pink", 0.4, 0.35],
        ["FLOWER_OXEYE_DAISY", "flower_oxeye_daisy", 0.5, 0.35]
    ].map(([key, name, size, oy]) => [key, plant(name, `textures/blocks/${name}.png`, size, oy, false, { creativeTab: "natural" })])),
    TALLGRASS: plant("tallgrass", "textures/blocks/tallgrass.png", 0.8, 0.4, true, { biomeTint: "grass" }),
    FERN: plant("fern", "textures/blocks/fern.png", 0.8, 0.4, true, { creativeTab: "natural", biomeTint: "grass" }),
    DOUBLE_TALLGRASS: doublePlantBlock("double_tallgrass", "textures/blocks/double_plant_grass_bottom.png", "textures/blocks/double_plant_grass_top.png", { biomeTint: "grass", overwrite: true }),
    LARGE_FERN: doublePlantBlock("large_fern", "textures/blocks/double_plant_fern_bottom.tga", "textures/blocks/double_plant_fern_top.tga", {
        biomeTint: "grass",
        overwrite: true,
        extra: { previewTexture: "textures/blocks/double_plant_fern_carried.png" }
    }),
    ROSE_BUSH: doublePlantBlock("rose_bush", "textures/blocks/double_plant_rose_bottom.png", "textures/blocks/double_plant_rose_top.png"),
    PEONY: doublePlantBlock("peony", "textures/blocks/double_plant_paeonia_bottom.png", "textures/blocks/double_plant_paeonia_top.png"),
    MUSHROOM_RED: plant("mushroom_red", "textures/blocks/mushroom_red.png", 0.5, 0.25, false),
    MUSHROOM_BROWN: plant("mushroom_brown", "textures/blocks/mushroom_brown.png", 0.5, 0.25, false),
    SAPLING_OAK: saplingBlock("sapling_oak", "textures/blocks/sapling_oak.png", "OAK_TREE"),
    SAPLING_BIRCH: saplingBlock("sapling_birch", "textures/blocks/sapling_birch.png", "BIRCH_TREE", { creativeTab: "natural" }),
    SAPLING_SPRUCE: saplingBlock("sapling_spruce", "textures/blocks/sapling_spruce.png", "TAIGA_TREE", { creativeTab: "natural" }),
    DEADBUSH: plant("deadbush", "textures/blocks/deadbush.png", 0.8, 0.4),

    CACTUS: {
        name: "cactus",
        creativeTab: "natural",
        hardness: 0.4,
        properties: { age: { min: 0, max: 15, default: 0 } },
        geometryType: "cactus",
        transparent: true,
        alphaCutout: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        collision: true,
        customCollision: () => getCustomCollision("cactus"),
        selectionSize: { x: 14 / 16, y: 1, z: 14 / 16 },
        selectionOffset: { x: 0.5, y: 0.5, z: 0.5 },
        textures: {
            top: "textures/blocks/cactus_top.tga",
            side: "textures/blocks/cactus_side.tga",
            bottom: "textures/blocks/cactus_bottom.tga"
        },
        canSurvive: (cfg, meta, wx, wy, wz, getBlockIdFn) => {
            if (wy <= 0 || wy >= WORLD_HEIGHT - 1) return false;
            const belowId = getBlockIdFn(wx, wy - 1, wz);
            if (belowId !== BLOCK_TYPES.SAND && belowId !== BLOCK_TYPES.CACTUS) return false;
            return !hasCactusBlockingNeighbor(wx, wy, wz, getBlockIdFn);
        },
        onRandomTick: ({ x, y, z, blockId, state, getBlockId, setBlock, setWorldBlock, chunkHeight }) =>
            tryGrowVerticalPlant(
                x, y, z, blockId, state, getBlockId, setBlock, setWorldBlock, chunkHeight,
                (nx, ny, nz, gId) => !hasCactusBlockingNeighbor(nx, ny, nz, gId)
            )
    },

    SUGAR_CANE: {
        ...plant("sugar_cane", "textures/blocks/reeds.png", 0.75, 0.5),
        creativeTab: "natural",
        biomeTint: "grass",
        properties: { age: { min: 0, max: 15, default: 0 } },
        supportRule: "none",
        canSurvive: (cfg, meta, wx, wy, wz, getBlockIdFn) => {
            if (wy <= 0 || wy >= WORLD_HEIGHT - 1) return false;
            const belowId = getBlockIdFn(wx, wy - 1, wz);
            if (belowId === BLOCK_TYPES.SUGAR_CANE) return true;
            if (belowId !== BLOCK_TYPES.GRASS && belowId !== BLOCK_TYPES.DIRT && belowId !== BLOCK_TYPES.SAND) return false;
            const by = wy - 1;
            return (
                getBlockIdFn(wx + 1, by, wz) === BLOCK_TYPES.WATER ||
                getBlockIdFn(wx - 1, by, wz) === BLOCK_TYPES.WATER ||
                getBlockIdFn(wx, by, wz + 1) === BLOCK_TYPES.WATER ||
                getBlockIdFn(wx, by, wz - 1) === BLOCK_TYPES.WATER
            );
        },
        onRandomTick: ({ x, y, z, blockId, state, getBlockId, setBlock, setWorldBlock, chunkHeight }) =>
            tryGrowVerticalPlant(x, y, z, blockId, state, getBlockId, setBlock, setWorldBlock, chunkHeight)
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
            return (getRawBlockId(existingRaw) === BLOCK_TYPES.VINE)
                ? ((getRawLocalState(existingRaw) | state) & 31)
                : (state & 31);
        },
        onNeighborChange: ({ x, y, z, state, getBlockId, getRaw }) => {
            const nextMask = getValidVineFaceMask(x, y, z, state, getBlockId, getRaw);
            return (nextMask > 0 && nextMask !== (state & 31)) ? nextMask : null;
        },
        onRandomTick: ({ x, y, z, state, getBlockId, setBlock, nextRng }) => {
            if (y <= 1 || (nextRng() & 3) !== 0) return;
            const horizMask = state & 15;
            if (horizMask !== 0 && getBlockId(x, y - 1, z) === BLOCK_TYPES.SKY) {
                setBlock(x, y - 1, z, packRawBlock(BLOCK_TYPES.VINE, horizMask));
            }
        }
    },

    WATER: {
        name: "water",
        biomeTint: "water",
        properties: { level: { min: 0, max: 7, default: 0 }, falling: false },
        textures: {
            top: "textures/blocks/water_still_grey.png",
            bottom: "textures/blocks/water_still_grey.png",
            side: "textures/blocks/water_flow_grey.png"
        },
        animated: {
            frameTime: 2,
            side: { frameTime: 1, cropHalf: true }
        },
        collision: false,
        transparent: true,
        opacity: 0.8,
        targetblock: false,
        lightOpacity: 3,
        overwrite: true,
        cullAdjacentFaces: true,
        screenFill: { enabled: true, opacity: 0.5 },
        geometryType: "water",
        previewType: "3D"
    },

    LAVA: {
        name: "lava",
        properties: { level: { min: 0, max: 7, default: 0 }, falling: false },
        textures: {
            top: "textures/blocks/lava_still.png",
            bottom: "textures/blocks/lava_still.png",
            side: "textures/blocks/lava_flow.png"
        },
        animated: {
            frameTime: 4,
            interpolate: true,
            pingPong: true,
            side: { frameTime: 3, interpolate: true, cropHalf: true }
        },
        collision: false,
        transparent: true,
        opacity: 1,
        targetblock: false,
        lightOpacity: 15,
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
    },

    OBSIDIAN: {
        name: "obsidian",
        creativeTab: "natural",
        textures: { all: "textures/blocks/obsidian.png" },
        fallbackTexture: "textures/blocks/cobblestone.png",
        hardness: 50.0,
        blastResistance: 1200.0,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 3,
        pistonPushReaction: "block",
        redstoneConductive: true
    },

    COARSE_DIRT: {
        name: "coarse_dirt",
        creativeTab: "natural",
        hardness: 0.5,
        harvestTool: "shovel",
        requiresTool: false,
        minToolTier: 0,
        textures: { all: "textures/blocks/coarse_dirt.png" },
        fallbackTexture: "textures/blocks/dirt.png"
    },

    PODZOL: {
        name: "podzol",
        creativeTab: "natural",
        hardness: 0.5,
        harvestTool: "shovel",
        requiresTool: false,
        minToolTier: 0,
        properties: { snowy: false },
        textures: {
            top: "textures/blocks/dirt_podzol_top.png",
            side: "textures/blocks/dirt_podzol_side.png",
            bottom: "textures/blocks/dirt.png"
        },
        stateVariants: {
            "snowy=false": {
                textures: {
                    top: "textures/blocks/dirt_podzol_top.png",
                    side: "textures/blocks/dirt_podzol_side.png",
                    bottom: "textures/blocks/dirt.png"
                }
            },
            "snowy=true": {
                textures: {
                    top: "textures/blocks/snow.png",
                    side: "textures/blocks/grass_side_snowed.png",
                    bottom: "textures/blocks/dirt.png"
                }
            }
        },
        fallbackTexture: "textures/blocks/dirt.png",
        onPlace: ({ x, y, z, blockId, state, getBlockId }) =>
            setBlockStateProp(blockId, state, "snowy", isSnowBlock(getBlockId(x, y + 1, z))),
        onNeighborChange: ({ x, y, z, blockId, state, getBlockId }) => {
            const snowy = isSnowBlock(getBlockId(x, y + 1, z));
            return getBlockStateProp(blockId, state, "snowy") !== snowy
                ? setBlockStateProp(blockId, state, "snowy", snowy)
                : null;
        }
    },

    MYCELIUM: {
        name: "mycelium",
        creativeTab: "natural",
        hardness: 0.6,
        harvestTool: "shovel",
        requiresTool: false,
        minToolTier: 0,
        properties: { snowy: false },
        textures: {
            top: "textures/blocks/mycelium_top.png",
            side: "textures/blocks/mycelium_side.png",
            bottom: "textures/blocks/dirt.png"
        },
        stateVariants: {
            "snowy=false": {
                textures: {
                    top: "textures/blocks/mycelium_top.png",
                    side: "textures/blocks/mycelium_side.png",
                    bottom: "textures/blocks/dirt.png"
                }
            },
            "snowy=true": {
                textures: {
                    top: "textures/blocks/snow.png",
                    side: "textures/blocks/grass_side_snowed.png",
                    bottom: "textures/blocks/dirt.png"
                }
            }
        },
        fallbackTexture: "textures/blocks/dirt.png",
        onPlace: ({ x, y, z, blockId, state, getBlockId }) =>
            setBlockStateProp(blockId, state, "snowy", isSnowBlock(getBlockId(x, y + 1, z))),
        onNeighborChange: ({ x, y, z, blockId, state, getBlockId }) => {
            const snowy = isSnowBlock(getBlockId(x, y + 1, z));
            return getBlockStateProp(blockId, state, "snowy") !== snowy
                ? setBlockStateProp(blockId, state, "snowy", snowy)
                : null;
        },
        onRandomTick: ({ x, y, z, blockId, state, skyDarken, getBlockId, getLightOpacity, getLightLevel, setBlock, nextRng, chunkHeight }) => {
            const aboveId = getBlockId(x, y + 1, z);
            if (aboveId < 0) return;

            if (isSnowBlock(aboveId)) {
                if (!getBlockStateProp(blockId, state, "snowy")) {
                    setBlock(x, y, z, packRawBlock(blockId, setBlockStateProp(blockId, state, "snowy", true)));
                }
                return;
            }
            if (getLightOpacity(aboveId) >= 15 || aboveId === BLOCK_TYPES.WATER || aboveId === BLOCK_TYPES.LAVA) {
                setBlock(x, y, z, BLOCK_TYPES.DIRT);
                return;
            }
            if (getBlockStateProp(blockId, state, "snowy")) {
                setBlock(x, y, z, packRawBlock(blockId, setBlockStateProp(blockId, state, "snowy", false)));
            }
            if (getMaxLight(getLightLevel, x, y + 1, z, skyDarken) < 9) return;

            const r = nextRng();
            const tx = x + ((r % 3) - 1);
            const tz = z + ((((r >>> 4) | 0) % 3) - 1);
            const ty = y + ((((r >>> 8) | 0) % 4) - 1);
            if (ty <= 0 || ty >= chunkHeight - 1 || getBlockId(tx, ty, tz) !== BLOCK_TYPES.DIRT) return;

            const targetAboveId = getBlockId(tx, ty + 1, tz);
            if (targetAboveId < 0) return;
            const isTargetSnow = isSnowBlock(targetAboveId);
            if (!isTargetSnow && getLightOpacity(targetAboveId) >= 2) return;
            if (getMaxLight(getLightLevel, tx, ty + 1, tz, skyDarken) < 4) return;

            setBlock(tx, ty, tz, packRawBlock(BLOCK_TYPES.MYCELIUM, setBlockStateProp(BLOCK_TYPES.MYCELIUM, 0, "snowy", isTargetSnow)));
        }
    },

    RED_SAND: {
        name: "red_sand",
        creativeTab: "natural",
        hardness: 0.5,
        harvestTool: "shovel",
        requiresTool: false,
        minToolTier: 0,
        isFallingBlock: true,
        textures: { all: "textures/blocks/red_sand.png" },
        fallbackTexture: "textures/blocks/sand.png"
    },

    PACKED_ICE: {
        name: "packed_ice",
        creativeTab: "natural",
        hardness: 0.5,
        harvestTool: "pickaxe",
        requiresTool: false,
        minToolTier: 0,
        slipperiness: 0.98,
        textures: { all: "textures/blocks/ice_packed.png" },
        fallbackTexture: "textures/blocks/ice.png"
    },

    QUARTZ_ORE: {
        name: "quartz_ore",
        creativeTab: "natural",
        hardness: 3.0,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        textures: { all: "textures/blocks/quartz_ore.png" },
        fallbackTexture: "textures/blocks/netherrack.png"
    },

    MAGMA: {
        name: "magma",
        creativeTab: "natural",
        hardness: 0.5,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        lightLevel: 3,
        isLightSource: true,
        animated: { frameTime: 8, interpolate: true, frames: [0, 1, 2] },
        textures: { all: "textures/blocks/magma.png" },
        fallbackTexture: "textures/blocks/netherrack.png"
    }
});