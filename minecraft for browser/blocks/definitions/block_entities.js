"use strict";
import {
    getBlockStateProp,
    setBlockStateProp,
    getRawBlockId,
    getRawLocalState,
    packRawBlock
} from '../../blockstate.js';
import { defineBlocks } from '../registry.js';
import { openBlockContainer } from './shared.js';

// facing 4方向（placementRule="facing_horizontal" のビット順に厳密一致）
const FACING_VALUES = ['west', 'south', 'east', 'north'];
const CHEST_RIGHT_DX = [0, 1, 0, -1];
const CHEST_RIGHT_DZ = [1, 0, -1, 0];
const DOUBLE_CHEST_VARIANT = Object.freeze({ textures: { all: "textures/entity/chest/double_normal.png" } });

function getChestSideOffsets(facing) {
    const idx = FACING_VALUES.indexOf(facing);
    if (idx < 0) return null;
    const rdx = CHEST_RIGHT_DX[idx];
    const rdz = CHEST_RIGHT_DZ[idx];
    return { ldx: -rdx, ldz: -rdz, rdx, rdz };
}

function getMatchingChestMeta(px, y, pz, blockId, facing, expectedType, getRaw) {
    const raw = getRaw(px, y, pz);
    if (raw <= 0 || getRawBlockId(raw) !== blockId) return -1;
    const meta = getRawLocalState(raw);
    if (
        getBlockStateProp(blockId, meta, "facing") !== facing ||
        getBlockStateProp(blockId, meta, "type") !== expectedType
    ) {
        return -1;
    }
    return meta;
}

function findChestPartner(x, y, z, blockId, state, expectedPartnerType, getRaw) {
    const type = getBlockStateProp(blockId, state, "type");
    if (type === "single") return null;
    const facing = getBlockStateProp(blockId, state, "facing");
    const off = getChestSideOffsets(facing);
    if (!off) return null;

    const px = (type === "left") ? (x + off.rdx) : (x + off.ldx);
    const pz = (type === "left") ? (z + off.rdz) : (z + off.ldz);
    const pMeta = getMatchingChestMeta(px, y, pz, blockId, facing, expectedPartnerType, getRaw);
    if (pMeta < 0) return null;
    return { x: px, y, z: pz, meta: pMeta, selfType: type };
}

function buildDirectionalFaceVariants(frontOffTex, sideTex, topTex, bottomTex, frontOnTex = null, litLight = 0) {
    const variants = {};
    for (let i = 0; i < FACING_VALUES.length; i++) {
        const f = FACING_VALUES[i];
        const baseTex = { top: topTex, bottom: bottomTex, side: sideTex, [f]: frontOffTex };
        if (frontOnTex) {
            variants[`facing=${f},lit=false`] = { textures: baseTex, lightLevel: 0, isLightSource: false };
            variants[`facing=${f},lit=true`] = {
                textures: { top: topTex, bottom: bottomTex, side: sideTex, [f]: frontOnTex },
                lightLevel: litLight,
                isLightSource: litLight > 0
            };
        } else {
            variants[`facing=${f}`] = { textures: baseTex };
        }
    }
    return variants;
}

defineBlocks({
    CHEST: {
        name: "chest",
        blockEntityType: "minecraft:chest",
        properties: {
            facing: FACING_VALUES,
            type: ['single', 'left', 'right']
        },
        previewState: { facing: 'west', type: 'single' },
        placementRule: "facing_horizontal",
        shapeMode: "propRaw:type",
        geometryType: "chest",
        selectionPreset: "chest",
        redstoneConductive: false,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        fallbackTexture: "textures/entity/chest/normal.png",
        textures: { all: "textures/entity/chest/normal.png" },
        stateVariants: {
            "type=single": { textures: { all: "textures/entity/chest/normal.png" } },
            "type=left": DOUBLE_CHEST_VARIANT,
            "type=right": DOUBLE_CHEST_VARIANT
        },
        previewOptions: { rotation: { x: 0, y: 90, z: 0 }, scale: 2.3 },
        hardness: 2.5,

        onPlace: ({ x, y, z, blockId, state, getRaw }) => {
            const facing = getBlockStateProp(blockId, state, "facing");
            const off = getChestSideOffsets(facing);
            if (!off) return setBlockStateProp(blockId, state, "type", "single");

            if (getMatchingChestMeta(x + off.ldx, y, z + off.ldz, blockId, facing, "single", getRaw) >= 0) {
                return setBlockStateProp(blockId, state, "type", "right");
            }
            if (getMatchingChestMeta(x + off.rdx, y, z + off.rdz, blockId, facing, "single", getRaw) >= 0) {
                return setBlockStateProp(blockId, state, "type", "left");
            }
            return setBlockStateProp(blockId, state, "type", "single");
        },

        onAfterPlace: ({ x, y, z, blockId, state, getRaw, setBlock }) => {
            const partner = findChestPartner(x, y, z, blockId, state, "single", getRaw);
            if (!partner) return;
            const partnerType = (partner.selfType === "left") ? "right" : "left";
            setBlock(partner.x, partner.y, partner.z, packRawBlock(blockId, setBlockStateProp(blockId, partner.meta, "type", partnerType)), {
                notifyFluid: false
            });
        },

        onDestroy: ({ x, y, z, blockId, state, getRaw, setBlock }) => {
            const expected = (getBlockStateProp(blockId, state, "type") === "left") ? "right" : "left";
            const partner = findChestPartner(x, y, z, blockId, state, expected, getRaw);
            if (!partner) return;
            setBlock(partner.x, partner.y, partner.z, packRawBlock(blockId, setBlockStateProp(blockId, partner.meta, "type", "single")), {
                notifyFluid: false
            });
        },

        onInteract: ({ x, y, z, blockId, state, blockEntity, getRaw, openContainer }) => {
            if (!blockEntity || typeof openContainer !== "function") return "consumed";
            const expected = (getBlockStateProp(blockId, state, "type") === "left") ? "right" : "left";
            const partner = findChestPartner(x, y, z, blockId, state, expected, getRaw);
            if (partner) {
                openContainer(blockEntity, { x: partner.x, y: partner.y, z: partner.z }, partner.selfType === "right");
            } else {
                openContainer(blockEntity);
            }
            return "consumed";
        }
    },

    FURNACE: {
        name: "furnace",
        blockEntityType: "minecraft:furnace",
        properties: {
            facing: FACING_VALUES,
            lit: false
        },
        previewState: { facing: 'south', lit: false },
        placementRule: "facing_horizontal",
        fallbackTexture: "textures/blocks/furnace_side.png",
        textures: {
            top: "textures/blocks/furnace_top.png",
            bottom: "textures/blocks/furnace_top.png",
            side: "textures/blocks/furnace_side.png"
        },
        stateVariants: buildDirectionalFaceVariants(
            "textures/blocks/furnace_front_off.png",
            "textures/blocks/furnace_side.png",
            "textures/blocks/furnace_top.png",
            "textures/blocks/furnace_top.png",
            "textures/blocks/furnace_front_on.png",
            13
        ),
        hardness: 3.5,
        onInteract: openBlockContainer
    },

    CRAFTING_TABLE: {
        name: "crafting_table",
        creativeTab: "functional",
        fallbackTexture: "textures/blocks/crafting_table_front.png",
        textures: {
            top: "textures/blocks/crafting_table_top.png",
            bottom: "textures/blocks/planks_oak.png",
            north: "textures/blocks/crafting_table_front.png",
            south: "textures/blocks/crafting_table_side.png",
            east: "textures/blocks/crafting_table_side.png",
            west: "textures/blocks/crafting_table_front.png"
        },
        hardness: 2.5,
        onInteract: ({ openCraftingTable }) => {
            if (typeof openCraftingTable === "function") openCraftingTable();
            return "consumed";
        }
    }
});