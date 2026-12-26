"use strict";
import {
    getBlockStateProp,
    setBlockStateProp,
    getRawBlockId,
    getRawLocalState,
    packRawBlock
} from '../../blockstate.js';
import { defineBlocks } from '../registry.js';
import {
    WORLD_HEIGHT,
    CHEST_FACING_VALUES,
    getChestSideOffsets,
    openBlockContainer,
    isOpaqueFullBlockRaw
} from './shared.js';

function chestBlock(name, singleTex, doubleTex, fallbackTex, extra = null) {
    const doubleVariant = Object.freeze({ textures: { all: doubleTex } });
    return {
        name,
        blockEntityType: "minecraft:chest",
        properties: {
            facing: CHEST_FACING_VALUES,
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
        fallbackTexture: fallbackTex,
        textures: { all: singleTex },
        stateVariants: {
            "type=single": { textures: { all: singleTex } },
            "type=left": doubleVariant,
            "type=right": doubleVariant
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
            // Java Edition 1.10.2 BlockChest#getLockableContainer 準拠:
            // 真上（ラージチェストは片方でも）に不透明フルブロックがある場合は開けない
            if (y + 1 < WORLD_HEIGHT && isOpaqueFullBlockRaw(getRaw(x, y + 1, z))) {
                return "consumed";
            }
            const expected = (getBlockStateProp(blockId, state, "type") === "left") ? "right" : "left";
            const partner = findChestPartner(x, y, z, blockId, state, expected, getRaw);
            if (partner) {
                if (partner.y + 1 < WORLD_HEIGHT && isOpaqueFullBlockRaw(getRaw(partner.x, partner.y + 1, partner.z))) {
                    return "consumed";
                }
                openContainer(blockEntity, { x: partner.x, y: partner.y, z: partner.z }, partner.selfType === "right");
            } else {
                openContainer(blockEntity);
            }
            return "consumed";
        },
        ...extra
    };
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
    for (let i = 0; i < CHEST_FACING_VALUES.length; i++) {
        const f = CHEST_FACING_VALUES[i];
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
    CHEST: chestBlock(
        "chest",
        "textures/entity/chest/normal.png",
        "textures/entity/chest/double_normal.png",
        "textures/entity/chest/normal.png"
    ),

    TRAPPED_CHEST: chestBlock(
        "trapped_chest",
        "textures/entity/chest/trapped.png",
        "textures/entity/chest/trapped_double.png",
        "textures/entity/chest/normal.png",
        {
            creativeTab: "redstone",
            redstoneRole: "trapped_chest",
            redstoneConnectsWire: "all"
        }
    ),

    FURNACE: {
        name: "furnace",
        blockEntityType: "minecraft:furnace",
        properties: {
            facing: CHEST_FACING_VALUES,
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