"use strict";
import {
    getBlockStateProp,
    setBlockStateProp,
    getRawBlockId,
    getRawLocalState,
    packRawBlock
} from '../../blockstate.js';
import { defineBlocks } from '../registry.js';

// facing 4方向（プレイヤー側を正面に向ける: placementRule="facing_horizontal" 準拠）
const FACING_VALUES = ['west', 'south', 'east', 'north'];

// 各 facing に正対したときの「プレイヤーから見て右(+Zローカル)」方向のワールド差分
const CHEST_RIGHT_DX = [0, 1, 0, -1]; // west->+Z, south->+X, east->-Z, north->-X
const CHEST_RIGHT_DZ = [1, 0, -1, 0];

function getChestSideOffsets(facing) {
    const idx = FACING_VALUES.indexOf(facing);
    if (idx < 0) return null;
    const rdx = CHEST_RIGHT_DX[idx];
    const rdz = CHEST_RIGHT_DZ[idx];
    return { ldx: -rdx, ldz: -rdz, rdx, rdz };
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
        textures: {
            all: "textures/entity/chest/normal.png"
        },
        stateVariants: {
            "type=single": { textures: { all: "textures/entity/chest/normal.png" } },
            "type=left": { textures: { all: "textures/entity/chest/double_normal.png" } },
            "type=right": { textures: { all: "textures/entity/chest/double_normal.png" } }
        },
        previewOptions: { rotation: { x: 0, y: 90, z: 0 }, scale: 2.3 },
        hardness: 2.5,

        // 設置時: 左右どちらかに同じ向きの単体チェストがあればラージチェストとして結合
        onPlace: ({ x, y, z, blockId, state, getRaw }) => {
            const facing = getBlockStateProp(blockId, state, "facing");
            const off = getChestSideOffsets(facing);
            if (!off) return setBlockStateProp(blockId, state, "type", "single");

            const isSinglePartner = (px, pz) => {
                const raw = getRaw(px, y, pz);
                if (raw <= 0 || getRawBlockId(raw) !== blockId) return false;
                const meta = getRawLocalState(raw);
                return (
                    getBlockStateProp(blockId, meta, "facing") === facing &&
                    getBlockStateProp(blockId, meta, "type") === "single"
                );
            };

            if (isSinglePartner(x + off.ldx, z + off.ldz)) {
                return setBlockStateProp(blockId, state, "type", "right");
            }
            if (isSinglePartner(x + off.rdx, z + off.rdz)) {
                return setBlockStateProp(blockId, state, "type", "left");
            }
            return setBlockStateProp(blockId, state, "type", "single");
        },

        // 設置直後: 結合相手の単体チェストも対応する left / right 状態へ同期
        onAfterPlace: ({ x, y, z, blockId, state, getRaw, setBlock }) => {
            const type = getBlockStateProp(blockId, state, "type");
            if (type === "single") return;
            const facing = getBlockStateProp(blockId, state, "facing");
            const off = getChestSideOffsets(facing);
            if (!off) return;

            const px = (type === "left") ? (x + off.rdx) : (x + off.ldx);
            const pz = (type === "left") ? (z + off.rdz) : (z + off.ldz);
            const partnerType = (type === "left") ? "right" : "left";

            const pRaw = getRaw(px, y, pz);
            if (pRaw > 0 && getRawBlockId(pRaw) === blockId) {
                const pMeta = getRawLocalState(pRaw);
                if (
                    getBlockStateProp(blockId, pMeta, "facing") === facing &&
                    getBlockStateProp(blockId, pMeta, "type") === "single"
                ) {
                    const nextPMeta = setBlockStateProp(blockId, pMeta, "type", partnerType);
                    setBlock(px, y, pz, packRawBlock(blockId, nextPMeta), {
                        notifyNC: false,
                        notifyRedstone: false
                    });
                }
            }
        },

        // 破壊時: 結合相手を単体チェストへ復帰（相手の中身はそのまま維持）
        onDestroy: ({ x, y, z, blockId, state, getRaw, setBlock }) => {
            const type = getBlockStateProp(blockId, state, "type");
            if (type === "single") return;
            const facing = getBlockStateProp(blockId, state, "facing");
            const off = getChestSideOffsets(facing);
            if (!off) return;

            const px = (type === "left") ? (x + off.rdx) : (x + off.ldx);
            const pz = (type === "left") ? (z + off.rdz) : (z + off.ldz);
            const expectedPartnerType = (type === "left") ? "right" : "left";

            const pRaw = getRaw(px, y, pz);
            if (pRaw > 0 && getRawBlockId(pRaw) === blockId) {
                const pMeta = getRawLocalState(pRaw);
                if (
                    getBlockStateProp(blockId, pMeta, "facing") === facing &&
                    getBlockStateProp(blockId, pMeta, "type") === expectedPartnerType
                ) {
                    const nextPMeta = setBlockStateProp(blockId, pMeta, "type", "single");
                    setBlock(px, y, pz, packRawBlock(blockId, nextPMeta), {
                        notifyNC: false,
                        notifyRedstone: false
                    });
                }
            }
        },

        onInteract: ({ x, y, z, blockId, state, blockEntity, getRaw, openContainer }) => {
            if (!blockEntity || typeof openContainer !== "function") return "consumed";

            const type = getBlockStateProp(blockId, state, "type");
            const facing = getBlockStateProp(blockId, state, "facing");
            const off = getChestSideOffsets(facing);

            if (type !== "single" && off) {
                const px = (type === "left") ? (x + off.rdx) : (x + off.ldx);
                const pz = (type === "left") ? (z + off.rdz) : (z + off.ldz);
                const expectedPartnerType = (type === "left") ? "right" : "left";
                const pRaw = getRaw(px, y, pz);

                if (pRaw > 0 && getRawBlockId(pRaw) === blockId) {
                    const pMeta = getRawLocalState(pRaw);
                    if (
                        getBlockStateProp(blockId, pMeta, "facing") === facing &&
                        getBlockStateProp(blockId, pMeta, "type") === expectedPartnerType
                    ) {
                        // 常に左チェストを上段(0..26)、右チェストを下段(27..53)で開く
                        openContainer(blockEntity, { x: px, y, z: pz }, type === "right");
                        return "consumed";
                    }
                }
            }

            openContainer(blockEntity);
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
        onInteract: ({ blockEntity, openContainer }) => {
            if (blockEntity && typeof openContainer === "function") {
                openContainer(blockEntity);
            }
            return "consumed";
        }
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
            if (typeof openCraftingTable === "function") {
                openCraftingTable();
            }
            return "consumed";
        }
    }
});