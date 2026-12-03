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
            const shouldBeSnowy = (getBlockId(x, y + 1, z) === BLOCK_TYPES.SNOW);
            return setBlockStateProp(blockId, state, "snowy", shouldBeSnowy);
        },
        onNeighborChange: ({ x, y, z, blockId, state, getBlockId }) => {
            const shouldBeSnowy = (getBlockId(x, y + 1, z) === BLOCK_TYPES.SNOW);
            if (getBlockStateProp(blockId, state, "snowy") !== shouldBeSnowy) {
                return setBlockStateProp(blockId, state, "snowy", shouldBeSnowy);
            }
            return null;
        },
        onRandomTick: ({ x, y, z, blockId, state, getBlockId, getLightOpacity, getLightLevel, setBlock, nextRng, chunkHeight }) => {
            const aboveId = getBlockId(x, y + 1, z);
            if (aboveId < 0) return;

            if (aboveId === BLOCK_TYPES.SNOW) {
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
            if (targetAboveId !== BLOCK_TYPES.SNOW && getLightOpacity(targetAboveId) >= 2) return;

            const targetAboveLight = getLightLevel(tx, ty + 1, tz);
            if (targetAboveLight < 0) return;
            const tSky = (targetAboveLight >> 4) & 15;
            const tBlk = targetAboveLight & 15;
            if ((tSky > tBlk ? tSky : tBlk) < 4) return;

            const spreadMeta = setBlockStateProp(
                BLOCK_TYPES.GRASS,
                0,
                "snowy",
                targetAboveId === BLOCK_TYPES.SNOW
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
    GRAVEL: { name: "gravel", hardness: 0.6, isFallingBlock: true, textures: { all: "textures/blocks/gravel.png" } },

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

    LEAVES_OAK: {
        name: "leaves_oak",
        hardness: 0.2,
        biomeTint: "foliage",
        textures: { all: "textures/blocks/leaves_oak.png" },
        geometryType: "leaves",
        transparent: true,
        cullAdjacentFaces: false,
        lightOpacity: 1,
        screenFill: false
    },

    LEAVES_BIRCH: {
        name: "leaves_birch",
        creativeTab: "natural",
        hardness: 0.2,
        biomeTint: "foliage",
        textures: { all: "textures/blocks/leaves_birch.png" },
        geometryType: "leaves",
        transparent: true,
        cullAdjacentFaces: false,
        lightOpacity: 1,
        screenFill: false
    },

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
    TALLGRASS: { ...plant("tallgrass", "textures/blocks/tallgrass.png", 0.8, 0.4, true), biomeTint: "grass" },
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
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        collision: true,
        customCollision: () => CACTUS_COLLISION,
        selectionSize: { x: 14 / 16, y: 1, z: 14 / 16 },
        selectionOffset: { x: 0.5, y: 0.5, z: 0.5 },
        textures: {
            top: "textures/blocks/cactus_top.png",
            side: "textures/blocks/cactus_side.png",
            bottom: "textures/blocks/cactus_bottom.png"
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