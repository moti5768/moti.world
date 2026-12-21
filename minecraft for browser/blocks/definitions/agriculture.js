"use strict";
import {
    getBlockStateProp,
    setBlockStateProp,
    packRawBlock,
    getRawBlockId,
    getRawLocalState
} from '../../blockstate.js';
import { getCustomCollision } from '../collision.js';
import { BLOCK_TYPES, defineBlocks, getBlockConfiguration } from '../registry.js';
import { WORLD_HEIGHT, getMaxLight, simpleItem } from './shared.js';

function isNearWaterForFarmland(x, y, z, getBlockId) {
    for (let dy = 0; dy <= 1; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
            for (let dz = -4; dz <= 4; dz++) {
                if (getBlockId(x + dx, y + dy, z + dz) === BLOCK_TYPES.WATER) return true;
            }
        }
    }
    return false;
}

const NON_SOLID_ABOVE_FARMLAND = new Set([
    "fence",
    "pane",
    "fence_gate",
    "carpet",
    "ladder",
    "repeater",
    "comparator"
]);

function isSolidAboveFarmland(aboveId) {
    if (aboveId <= 0 || aboveId === BLOCK_TYPES.SKY) return false;
    const cfg = getBlockConfiguration(aboveId);
    if (!cfg) return false;
    if (cfg.isOpaqueCube === true) return true;
    return cfg.collision !== false && !NON_SOLID_ABOVE_FARMLAND.has(cfg.geometryType);
}

// Java Edition CropBlock#getGrowthSpeed 準拠
function getCropGrowthSpeed(cropId, x, y, z, getRaw) {
    let speed = 1.0;
    const fy = y - 1;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
            const fRaw = getRaw(x + dx, fy, z + dz);
            if (fRaw <= 0 || getRawBlockId(fRaw) !== BLOCK_TYPES.FARMLAND) continue;
            const moisture = getBlockStateProp(BLOCK_TYPES.FARMLAND, getRawLocalState(fRaw), "moisture") | 0;
            speed += ((moisture > 0) ? 3.0 : 1.0) * ((dx !== 0 || dz !== 0) ? 0.25 : 1.0);
        }
    }

    const isSame = (wx, wz) => getRawBlockId(getRaw(wx, y, wz)) === cropId;
    const sameNS = isSame(x, z - 1) || isSame(x, z + 1);
    const sameEW = isSame(x - 1, z) || isSame(x + 1, z);
    if (
        (sameNS && sameEW) ||
        isSame(x - 1, z - 1) || isSame(x + 1, z - 1) || isSame(x - 1, z + 1) || isSame(x + 1, z + 1)
    ) {
        speed *= 0.5;
    }
    return speed;
}

const FARMLAND_DRY_TEX = Object.freeze({
    top: "textures/blocks/farmland_dry.png",
    side: "textures/blocks/dirt.png",
    bottom: "textures/blocks/dirt.png"
});
const FARMLAND_WET_VARIANT = Object.freeze({
    textures: Object.freeze({
        top: "textures/blocks/farmland_wet.png",
        side: "textures/blocks/dirt.png",
        bottom: "textures/blocks/dirt.png"
    })
});
const FARMLAND_VARIANTS = { "moisture=0": { textures: FARMLAND_DRY_TEX } };
for (let m = 1; m <= 7; m++) FARMLAND_VARIANTS[`moisture=${m}`] = FARMLAND_WET_VARIANT;

const WHEAT_STAGE_VARIANTS = {};
for (let age = 0; age <= 7; age++) {
    WHEAT_STAGE_VARIANTS[`age=${age}`] = { textures: { all: `textures/blocks/wheat_stage_${age}.png` } };
}

defineBlocks({
    FARMLAND: {
        name: "farmland",
        creativeTab: "natural",
        hardness: 0.6,
        geometryType: "farmland",
        properties: { moisture: { min: 0, max: 7, default: 0 } },
        textures: FARMLAND_DRY_TEX,
        stateVariants: FARMLAND_VARIANTS,
        collision: true,
        customCollision: () => getCustomCollision("farmland"),
        transparent: true,
        lightOpacity: 15,
        cullAdjacentFaces: false,
        screenFill: false,
        selectionSize: { x: 1, y: 15 / 16, z: 1 },
        selectionOffset: { x: 0.5, y: 15 / 32, z: 0.5 },

        onNeighborChange: ({ x, y, z, getBlockId }) =>
            isSolidAboveFarmland(getBlockId(x, y + 1, z)) ? { id: BLOCK_TYPES.DIRT, state: 0 } : null,

        onRandomTick: ({ x, y, z, blockId, state, getBlockId, setBlock, setWorldBlock, isRainingAt }) => {
            const turnToDirt = () => {
                if (typeof setWorldBlock === "function") {
                    setWorldBlock(x, y, z, BLOCK_TYPES.DIRT, { persist: false });
                } else {
                    setBlock(x, y, z, BLOCK_TYPES.DIRT);
                }
            };

            const aboveId = getBlockId(x, y + 1, z);
            if (isSolidAboveFarmland(aboveId)) {
                turnToDirt();
                return;
            }
            const moisture = getBlockStateProp(blockId, state, "moisture") | 0;
            const wetByRain = (typeof isRainingAt === "function") && isRainingAt(x, y + 1, z);
            if (isNearWaterForFarmland(x, y, z, getBlockId) || wetByRain) {
                if (moisture < 7) {
                    setBlock(x, y, z, packRawBlock(blockId, setBlockStateProp(blockId, state, "moisture", 7)));
                }
            } else if (moisture > 0) {
                setBlock(x, y, z, packRawBlock(blockId, setBlockStateProp(blockId, state, "moisture", moisture - 1)));
            } else {
                const aboveCfg = aboveId > 0 ? getBlockConfiguration(aboveId) : null;
                if (!aboveCfg || aboveCfg.geometryType !== "crop") {
                    turnToDirt();
                }
            }
        }
    },

    WHEAT_CROPS: {
        name: "wheat_crops",
        itemdisplay: false,
        hardness: 0.0,
        geometryType: "crop",
        selectionPreset: "crop",
        properties: { age: { min: 0, max: 7, default: 0 } },
        textures: { all: "textures/blocks/wheat_stage_0.png" },
        stateVariants: WHEAT_STAGE_VARIANTS,
        alphaCutout: true,
        collision: false,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        previewType: "2D",
        canSurvive: (cfg, meta, wx, wy, wz, getBlockIdFn) =>
            wy > 0 && wy < WORLD_HEIGHT - 1 && getBlockIdFn(wx, wy - 1, wz) === BLOCK_TYPES.FARMLAND,
        onBoneMeal: ({ x, y, z, blockId, state, setWorldBlock }) => {
            const curAge = getBlockStateProp(blockId, state, "age") | 0;
            if (curAge >= 7) return false;
            const nextAge = Math.min(7, curAge + 2 + ((Math.random() * 4) | 0));
            const nextMeta = setBlockStateProp(blockId, state, "age", nextAge);
            return !!setWorldBlock(x, y, z, packRawBlock(blockId, nextMeta));
        },
        onRandomTick: ({ x, y, z, blockId, state, skyDarken, getRaw, getLightLevel, setBlock, nextRng }) => {
            const age = getBlockStateProp(blockId, state, "age") | 0;
            if (age >= 7 || getMaxLight(getLightLevel, x, y, z, skyDarken) < 9) return;
            const bound = Math.max(1, Math.floor(25.0 / getCropGrowthSpeed(blockId, x, y, z, getRaw)) + 1);
            if ((nextRng() % bound) === 0) {
                setBlock(x, y, z, packRawBlock(blockId, setBlockStateProp(blockId, state, "age", age + 1)));
            }
        }
    },

    WHEAT_SEEDS: simpleItem("wheat_seeds", "natural", "textures/items/seeds_wheat.png", { plantsCropKey: "WHEAT_CROPS" }),
    WHEAT: simpleItem("wheat", "tools", "textures/items/wheat.png"),
    BREAD: simpleItem("bread", "tools", "textures/items/bread.png", {
        isFood: true,
        foodNutrition: 5,
        foodSaturation: 6.0,
        eatDuration: 1.6
    }),
    MELON: simpleItem("melon", "tools", "textures/items/melon.png", {
        isFood: true,
        foodNutrition: 2,
        foodSaturation: 1.2,
        eatDuration: 1.6
    })
});

const PUMPKIN_FACINGS = ['west', 'south', 'east', 'north'];

function buildPumpkinFaceVariants(frontTex, lightLevel = 0) {
    const variants = {};
    for (let i = 0; i < PUMPKIN_FACINGS.length; i++) {
        const f = PUMPKIN_FACINGS[i];
        variants[`facing=${f}`] = {
            textures: {
                top: "textures/blocks/pumpkin_top.png",
                bottom: "textures/blocks/pumpkin_top.png",
                side: "textures/blocks/pumpkin_side.png",
                [f]: frontTex
            },
            lightLevel,
            isLightSource: lightLevel > 0
        };
    }
    return variants;
}

defineBlocks({
    PUMPKIN: {
        name: "pumpkin",
        creativeTab: "natural",
        hardness: 1.0,
        harvestTool: "axe",
        requiresTool: false,
        minToolTier: 0,
        pistonPushReaction: "destroy",
        properties: { facing: PUMPKIN_FACINGS },
        previewState: { facing: "south" },
        placementRule: "facing_horizontal",
        fallbackTexture: "textures/blocks/wool_colored_orange.png",
        textures: {
            top: "textures/blocks/pumpkin_top.png",
            bottom: "textures/blocks/pumpkin_top.png",
            side: "textures/blocks/pumpkin_side.png"
        },
        stateVariants: buildPumpkinFaceVariants("textures/blocks/pumpkin_face_off.png", 0)
    },

    LIT_PUMPKIN: {
        name: "lit_pumpkin",
        creativeTab: "building",
        hardness: 1.0,
        harvestTool: "axe",
        requiresTool: false,
        minToolTier: 0,
        pistonPushReaction: "destroy",
        lightLevel: 15,
        isLightSource: true,
        properties: { facing: PUMPKIN_FACINGS },
        previewState: { facing: "south" },
        placementRule: "facing_horizontal",
        fallbackTexture: "textures/blocks/wool_colored_orange.png",
        textures: {
            top: "textures/blocks/pumpkin_top.png",
            bottom: "textures/blocks/pumpkin_top.png",
            side: "textures/blocks/pumpkin_side.png"
        },
        stateVariants: buildPumpkinFaceVariants("textures/blocks/pumpkin_face_on.png", 15)
    }
});