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

/* ======================================================
   【農業ブロック＆アイテム定義】(blocks/definitions/agriculture.js)
   - Minecraft Beta 1.8 / Java Edition FarmBlock & CropBlock 準拠
   - 耕地 (FARMLAND): 周囲4マス以内の水で湿潤化・乾燥で土へ復帰・上面塞ぎで土へ戻る
   - 小麦 (WHEAT_CROPS): age 0..7 の8段階成長・光量と周囲湿潤耕地による成長速度計算
   - 種 (WHEAT_SEEDS) / 小麦 (WHEAT) / パン (BREAD)
   ====================================================== */

function isNearWaterForFarmland(x, y, z, getBlockId) {
    for (let dy = 0; dy <= 1; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
            for (let dz = -4; dz <= 4; dz++) {
                if (getBlockId(x + dx, y + dy, z + dz) === BLOCK_TYPES.WATER) {
                    return true;
                }
            }
        }
    }
    return false;
}

function isSolidAboveFarmland(aboveId) {
    if (aboveId <= 0 || aboveId === BLOCK_TYPES.SKY) return false;
    const cfg = getBlockConfiguration(aboveId);
    if (!cfg) return false;
    if (cfg.isOpaqueCube === true) return true;
    return cfg.collision !== false && cfg.geometryType !== "fence" && cfg.geometryType !== "pane";
}

/**
 * Java Edition CropBlock#getGrowthSpeed 準拠:
 * 足元と周囲3x3の耕地状態＋同作物の隣接配置から成長速度スコアを算出
 */
function getCropGrowthSpeed(cropId, x, y, z, getRaw) {
    let speed = 1.0;
    const fy = y - 1;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
            const fRaw = getRaw(x + dx, fy, z + dz);
            if (fRaw <= 0 || getRawBlockId(fRaw) !== BLOCK_TYPES.FARMLAND) continue;
            const moisture = getBlockStateProp(BLOCK_TYPES.FARMLAND, getRawLocalState(fRaw), "moisture") | 0;
            let contrib = (moisture > 0) ? 3.0 : 1.0;
            if (dx !== 0 || dz !== 0) contrib *= 0.25;
            speed += contrib;
        }
    }

    const sameN = (getRawBlockId(getRaw(x, y, z - 1)) === cropId);
    const sameS = (getRawBlockId(getRaw(x, y, z + 1)) === cropId);
    const sameW = (getRawBlockId(getRaw(x - 1, y, z)) === cropId);
    const sameE = (getRawBlockId(getRaw(x + 1, y, z)) === cropId);
    const sameNS = sameN || sameS;
    const sameEW = sameW || sameE;

    if (sameNS && sameEW) {
        speed *= 0.5;
    } else if (
        getRawBlockId(getRaw(x - 1, y, z - 1)) === cropId ||
        getRawBlockId(getRaw(x + 1, y, z - 1)) === cropId ||
        getRawBlockId(getRaw(x - 1, y, z + 1)) === cropId ||
        getRawBlockId(getRaw(x + 1, y, z + 1)) === cropId
    ) {
        speed *= 0.5;
    }

    return speed;
}

const FARMLAND_VARIANTS = {
    "moisture=0": {
        textures: {
            top: "textures/blocks/farmland_dry.png",
            side: "textures/blocks/dirt.png",
            bottom: "textures/blocks/dirt.png"
        }
    }
};
for (let m = 1; m <= 7; m++) {
    FARMLAND_VARIANTS[`moisture=${m}`] = {
        textures: {
            top: "textures/blocks/farmland_wet.png",
            side: "textures/blocks/dirt.png",
            bottom: "textures/blocks/dirt.png"
        }
    };
}

const WHEAT_STAGE_VARIANTS = {};
for (let age = 0; age <= 7; age++) {
    WHEAT_STAGE_VARIANTS[`age=${age}`] = {
        textures: { all: `textures/blocks/wheat_stage_${age}.png` }
    };
}

defineBlocks({
    FARMLAND: {
        name: "farmland",
        creativeTab: "natural",
        hardness: 0.6,
        geometryType: "farmland",
        properties: { moisture: { min: 0, max: 7, default: 0 } },
        textures: {
            top: "textures/blocks/farmland_dry.png",
            side: "textures/blocks/dirt.png",
            bottom: "textures/blocks/dirt.png"
        },
        stateVariants: FARMLAND_VARIANTS,
        collision: true,
        customCollision: () => getCustomCollision("farmland"),
        transparent: true,
        lightOpacity: 15,
        cullAdjacentFaces: false,
        screenFill: false,
        selectionSize: { x: 1, y: 15 / 16, z: 1 },
        selectionOffset: { x: 0.5, y: 15 / 32, z: 0.5 },

        onNeighborChange: ({ x, y, z, getBlockId }) => {
            if (isSolidAboveFarmland(getBlockId(x, y + 1, z))) {
                return { id: BLOCK_TYPES.DIRT, state: 0 };
            }
            return null;
        },

        onRandomTick: ({ x, y, z, blockId, state, getBlockId, setBlock, isRainingAt }) => {
            const aboveId = getBlockId(x, y + 1, z);
            if (isSolidAboveFarmland(aboveId)) {
                setBlock(x, y, z, BLOCK_TYPES.DIRT);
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
            } else if (!BLOCK_TYPES.WHEAT_CROPS || aboveId !== BLOCK_TYPES.WHEAT_CROPS) {
                // 乾いた耕地で作物が植わっていなければ土へ戻る
                setBlock(x, y, z, BLOCK_TYPES.DIRT);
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

        canSurvive: (cfg, meta, wx, wy, wz, getBlockIdFn) => {
            if (wy <= 0 || wy >= 255) return false;
            return getBlockIdFn(wx, wy - 1, wz) === BLOCK_TYPES.FARMLAND;
        },

        onRandomTick: ({ x, y, z, blockId, state, getRaw, getLightLevel, setBlock, nextRng }) => {
            const age = getBlockStateProp(blockId, state, "age") | 0;
            if (age >= 7) return;

            const light = getLightLevel(x, y, z);
            if (light < 0) return;
            const sky = (light >> 4) & 15;
            const blk = light & 15;
            if ((sky > blk ? sky : blk) < 9) return;

            const speed = getCropGrowthSpeed(blockId, x, y, z, getRaw);
            const bound = Math.max(1, Math.floor(25.0 / speed) + 1);
            if ((nextRng() % bound) === 0) {
                const nextMeta = setBlockStateProp(blockId, state, "age", age + 1);
                setBlock(x, y, z, packRawBlock(blockId, nextMeta));
            }
        }
    },

    WHEAT_SEEDS: {
        name: "wheat_seeds",
        creativeTab: "natural",
        isItemOnly: true,
        plantsCropKey: "WHEAT_CROPS",
        maxStackSize: 64,
        geometryType: "none",
        collision: false,
        transparent: true,
        previewType: "2D",
        itemIcon: "textures/items/seeds_wheat.png",
        textures: {}
    },

    WHEAT: {
        name: "wheat",
        creativeTab: "tools",
        isItemOnly: true,
        maxStackSize: 64,
        geometryType: "none",
        collision: false,
        transparent: true,
        previewType: "2D",
        itemIcon: "textures/items/wheat.png",
        textures: {}
    },

    BREAD: {
        name: "bread",
        creativeTab: "tools",
        isItemOnly: true,
        isFood: true,
        foodNutrition: 5,
        foodSaturation: 6.0,
        eatDuration: 1.6,
        maxStackSize: 64,
        geometryType: "none",
        collision: false,
        transparent: true,
        previewType: "2D",
        itemIcon: "textures/items/bread.png",
        textures: {}
    }
});