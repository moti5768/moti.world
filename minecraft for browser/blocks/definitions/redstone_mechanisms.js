"use strict";
import {
    getBlockStateProp,
    setBlockStateProp,
    getRawBlockId,
    getRawLocalState,
    packRawBlock
} from '../../blockstate.js';
import {
    BLOCK_TYPES,
    SUPPORT_TYPES,
    canSupportTop,
    defineBlocks,
    getBlockConfiguration,
    registerPlacementRule
} from '../registry.js';
import { doorBlock, trapdoorBlock } from './doors.js';
import {
    WORLD_HEIGHT,
    FACING_4,
    getHorizontalFacingIdx,
    openBlockContainer,
    syncRedstoneOpenable
} from './shared.js';

// ======================================================
// フェンスゲート・鉄ドア/トラップドア
// ======================================================
registerPlacementRule("fence_gate", (cfg, camDir) =>
    setBlockStateProp(cfg.id, 0, "facing", FACING_4[getHorizontalFacingIdx(camDir)])
);

function fenceGateBlock(name, texture, options = {}) {
    return {
        name,
        creativeTab: "redstone",
        textures: { all: texture },
        geometryType: "fence_gate",
        selectionPreset: "fence_gate",
        shapeMode: "raw",
        transformMask: 0,
        redstoneRole: "fence_gate",
        redstoneConductive: false,
        redstoneConnectsWire: false,
        redstoneDevice: true,
        properties: { facing: FACING_4, open: false, powered: false },
        previewState: { facing: 'south', open: false, powered: false },
        interactCycle: "open",
        placementRule: "fence_gate",
        collision: true,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        hardness: 2.0,
        harvestTool: "axe",
        onRedstoneUpdate: syncRedstoneOpenable,
        ...options
    };
}

defineBlocks({
    IRON_DOOR: doorBlock("iron_door", "textures/blocks/iron_block.png", {
        creativeTab: "redstone",
        hardness: 5.0,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        canHandOpen: false,
        itemIcon: "textures/items/door_iron.png"
    }),
    IRON_TRAPDOOR: trapdoorBlock("iron_trapdoor", "textures/blocks/iron_trapdoor.png", {
        creativeTab: "redstone",
        hardness: 5.0,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        canHandOpen: false
    }),
    OAK_FENCE_GATE: fenceGateBlock("oak_fence_gate", "textures/blocks/planks_oak.png"),
    BIRCH_FENCE_GATE: fenceGateBlock("birch_fence_gate", "textures/blocks/planks_birch.png")
});

// ======================================================
// ディスペンサー・ドロッパー・ホッパー
// ======================================================
const MACHINE_FACINGS = ['north', 'east', 'south', 'west', 'up', 'down'];

function buildSixDirMachineVariants(frontHorizTex, frontVertTex) {
    const topTex = "textures/blocks/furnace_top.png";
    const sideTex = "textures/blocks/furnace_side.png";
    const variants = {};
    for (let i = 0; i < 4; i++) {
        const f = MACHINE_FACINGS[i];
        variants[`facing=${f}`] = {
            textures: {
                top: topTex,
                bottom: topTex,
                north: f === 'north' ? frontHorizTex : sideTex,
                south: f === 'south' ? frontHorizTex : sideTex,
                east: f === 'east' ? frontHorizTex : sideTex,
                west: f === 'west' ? frontHorizTex : sideTex
            }
        };
    }
    const vertBase = { north: topTex, south: topTex, east: topTex, west: topTex };
    variants["facing=up"] = { textures: { top: frontVertTex, bottom: topTex, ...vertBase } };
    variants["facing=down"] = { textures: { top: topTex, bottom: frontVertTex, ...vertBase } };
    return variants;
}

function dispenserMachineBlock(name, role, blockEntityType, frontHorizTex, frontVertTex) {
    return {
        name,
        creativeTab: "redstone",
        blockEntityType,
        redstoneRole: role,
        redstoneDevice: true,
        redstoneConductive: true,
        redstoneConnectsWire: false,
        properties: { facing: MACHINE_FACINGS, triggered: false },
        previewState: { facing: 'south', triggered: false },
        placementRule: "facing_6dir",
        transformMask: 0,
        fallbackTexture: "textures/blocks/furnace_side.png",
        textures: {
            top: "textures/blocks/furnace_top.png",
            bottom: "textures/blocks/furnace_top.png",
            side: "textures/blocks/furnace_side.png"
        },
        stateVariants: buildSixDirMachineVariants(frontHorizTex, frontVertTex),
        hardness: 3.5,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        onInteract: openBlockContainer,
        onBlockUpdate: ({ x, y, z, engine }) => {
            // Java Edition 準拠: 上空 QC 信号が入った状態で隣接ブロックが更新されたら BUD 発火
            if (engine && typeof engine.evaluateDevice === "function") {
                engine.evaluateDevice(x, y, z);
            }
        }
    };
}

registerPlacementRule("hopper", (cfg, camDir, rawNormal) => {
    let facing = 'down';
    if (rawNormal) {
        if (rawNormal.x > 0.5) facing = 'west';
        else if (rawNormal.x < -0.5) facing = 'east';
        else if (rawNormal.z > 0.5) facing = 'north';
        else if (rawNormal.z < -0.5) facing = 'south';
    }
    return setBlockStateProp(cfg.id, setBlockStateProp(cfg.id, 0, "facing", facing), "enabled", true);
});

defineBlocks({
    DROPPER: dispenserMachineBlock("dropper", "dropper", "minecraft:dropper", "textures/blocks/dropper_front_horizontal.png", "textures/blocks/dropper_front_vertical.png"),
    DISPENSER: dispenserMachineBlock("dispenser", "dispenser", "minecraft:dispenser", "textures/blocks/dispenser_front_horizontal.png", "textures/blocks/dispenser_front_vertical.png"),
    HOPPER: {
        name: "hopper",
        creativeTab: "redstone",
        blockEntityType: "minecraft:hopper",
        redstoneRole: "hopper",
        redstoneDevice: true,
        redstoneConductive: false,
        redstoneConnectsWire: false,
        properties: { facing: ['down', 'north', 'east', 'south', 'west'], enabled: true },
        defaultState: { facing: 'down', enabled: true },
        previewState: { facing: 'down', enabled: true },
        placementRule: "hopper",
        shapeMode: "propRaw:facing",
        transformMask: 0,
        geometryType: "hopper",
        selectionPreset: "hopper",
        fallbackTexture: "textures/blocks/iron_block.png",
        textures: {
            side: "textures/blocks/hopper_outside.png",
            top: "textures/blocks/hopper_top.png",
            bottom: "textures/blocks/hopper_inside.png"
        },
        collision: true,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        hardness: 3.0,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        onInteract: openBlockContainer,
        onRedstoneUpdate: ({ x, y, z, id, meta, power, setBlock }) => {
            const shouldEnable = (power === 0);
            if (getBlockStateProp(id, meta, "enabled") !== shouldEnable) {
                setBlock(x, y, z, packRawBlock(id, setBlockStateProp(id, meta, "enabled", shouldEnable)));
            }
        }
    }
});

// ======================================================
// レール 4 種 ＆ トロッコアイテム 3 種（Java Edition RailState 準拠）
// ======================================================
const RAIL_SHAPES_STRAIGHT = [
    'north_south', 'east_west',
    'ascending_east', 'ascending_west', 'ascending_north', 'ascending_south'
];
const RAIL_SHAPES_CURVED = ['south_east', 'south_west', 'north_west', 'north_east'];
const RAIL_SHAPES_ALL = [...RAIL_SHAPES_STRAIGHT, ...RAIL_SHAPES_CURVED];

const RAIL_SHAPE_CONN_MASK = Object.freeze({
    north_south: 3, east_west: 12,
    ascending_east: 12, ascending_west: 12, ascending_north: 3, ascending_south: 3,
    south_east: 6, south_west: 10, north_west: 9, north_east: 5
});

const RAIL_DIR_INFO = Object.freeze([
    { bit: 1, oppBit: 2, dx: 0, dz: -1 },
    { bit: 2, oppBit: 1, dx: 0, dz: 1 },
    { bit: 4, oppBit: 8, dx: 1, dz: 0 },
    { bit: 8, oppBit: 4, dx: -1, dz: 0 }
]);

export function isRailBlockId(id) {
    return (
        (BLOCK_TYPES.RAIL && id === BLOCK_TYPES.RAIL) ||
        (BLOCK_TYPES.POWERED_RAIL && id === BLOCK_TYPES.POWERED_RAIL) ||
        (BLOCK_TYPES.DETECTOR_RAIL && id === BLOCK_TYPES.DETECTOR_RAIL) ||
        (BLOCK_TYPES.ACTIVATOR_RAIL && id === BLOCK_TYPES.ACTIVATOR_RAIL)
    );
}

function isSolidRailSupport(wx, wy, wz, getBlockIdFn, getRawFn) {
    return canSupportTop(wx, wy, wz, SUPPORT_TYPES.RIGID, getBlockIdFn, getRawFn);
}

function findRailInCol(rx, ry, rz, getRawFn) {
    for (let dy = 0; dy < 3; dy++) {
        const cy = ry + (dy === 0 ? 0 : (dy === 1 ? 1 : -1));
        if (cy < 0 || cy >= WORLD_HEIGHT) continue;
        const raw = getRawFn(rx, cy, rz);
        if (raw > 0 && isRailBlockId(getRawBlockId(raw))) {
            return { x: rx, y: cy, z: rz, id: getRawBlockId(raw), meta: getRawLocalState(raw) };
        }
    }
    return null;
}

function getMutualRailConnections(rx, ry, rz, shape, getRawFn) {
    const selfMask = RAIL_SHAPE_CONN_MASK[shape] || 0;
    let mutualMask = 0;
    let count = 0;
    for (let i = 0; i < 4; i++) {
        const d = RAIL_DIR_INFO[i];
        if ((selfMask & d.bit) === 0) continue;
        const nb = findRailInCol(rx + d.dx, ry, rz + d.dz, getRawFn);
        if (!nb) continue;
        const nbMask = RAIL_SHAPE_CONN_MASK[getBlockStateProp(nb.id, nb.meta, "shape") || "north_south"] || 0;
        if ((nbMask & d.oppBit) !== 0) {
            mutualMask |= d.bit;
            count++;
        }
    }
    return { mutualMask, count };
}

function canNeighborRailConnectFrom(rx, ry, rz, fromDirBit, getRawFn) {
    const nb = findRailInCol(rx, ry, rz, getRawFn);
    if (!nb) return false;
    const { mutualMask, count } = getMutualRailConnections(
        nb.x, nb.y, nb.z,
        getBlockStateProp(nb.id, nb.meta, "shape") || "north_south",
        getRawFn
    );
    return (mutualMask & fromDirBit) !== 0 || count !== 2;
}

const _poweredNormalRails = new Set();

export function clearPoweredNormalRails() {
    _poweredNormalRails.clear();
}

function railPosKey(x, y, z) {
    return `${x | 0},${y | 0},${z | 0}`;
}

function applyRailAscendingSlope(x, y, z, shape, getBlockIdFn, getRawFn) {
    if (y + 1 >= WORLD_HEIGHT) return shape;
    const idFn = getBlockIdFn || ((wx, wy, wz) => getRawBlockId(getRawFn(wx, wy, wz)));
    const hasRailAt = (wx, wy, wz) => isRailBlockId(idFn(wx, wy, wz));
    let out = shape;
    if (shape === 'north_south') {
        if (hasRailAt(x, y + 1, z - 1) && isSolidRailSupport(x, y, z - 1, idFn, getRawFn)) out = 'ascending_north';
        if (hasRailAt(x, y + 1, z + 1) && isSolidRailSupport(x, y, z + 1, idFn, getRawFn)) out = 'ascending_south';
    } else if (shape === 'east_west') {
        if (hasRailAt(x + 1, y + 1, z) && isSolidRailSupport(x + 1, y, z, idFn, getRawFn)) out = 'ascending_east';
        if (hasRailAt(x - 1, y + 1, z) && isSolidRailSupport(x - 1, y, z, idFn, getRawFn)) out = 'ascending_west';
    }
    return out;
}

function resolveSimpleRailShape(n, s, e, w, canCurve) {
    let shape = null;
    if ((n || s) && !(e || w)) shape = 'north_south';
    if ((e || w) && !(n || s)) shape = 'east_west';
    if (canCurve) {
        if (s && e && !n && !w) shape = 'south_east';
        if (s && w && !n && !e) shape = 'south_west';
        if (n && w && !s && !e) shape = 'north_west';
        if (n && e && !s && !w) shape = 'north_east';
    }
    return shape;
}

function computeJavaRailPlaceShape(x, y, z, canCurve, defaultShape, powered, getBlockIdFn, getRawFn) {
    const n = canNeighborRailConnectFrom(x, y, z - 1, 2, getRawFn);
    const s = canNeighborRailConnectFrom(x, y, z + 1, 1, getRawFn);
    const w = canNeighborRailConnectFrom(x - 1, y, z, 4, getRawFn);
    const e = canNeighborRailConnectFrom(x + 1, y, z, 8, getRawFn);

    let shape = resolveSimpleRailShape(n, s, e, w, canCurve);
    if (shape === null) {
        // Java Edition 1.10 BlockRailBase.Rail#place 準拠: 両軸とも接続可能なら east_west 優先
        if (n || s) shape = 'north_south';
        if (w || e) shape = 'east_west';

        if (canCurve) {
            if (powered) {
                if (s && e) shape = 'south_east';
                if (w && s) shape = 'south_west';
                if (e && n) shape = 'north_east';
                if (n && w) shape = 'north_west';
            } else {
                if (n && w) shape = 'north_west';
                if (e && n) shape = 'north_east';
                if (w && s) shape = 'south_west';
                if (s && e) shape = 'south_east';
            }
        }
    }
    return applyRailAscendingSlope(x, y, z, shape || defaultShape || 'north_south', getBlockIdFn, getRawFn);
}

function connectPlacedRailToEndpoints(x, y, z, placedShape, getBlockIdFn, getRawFn, setBlockFn) {
    const selfMask = RAIL_SHAPE_CONN_MASK[placedShape] || 0;
    for (let i = 0; i < 4; i++) {
        const d = RAIL_DIR_INFO[i];
        if ((selfMask & d.bit) === 0) continue;

        const nb = findRailInCol(x + d.dx, y, z + d.dz, getRawFn);
        if (!nb) continue;

        const nbCurShape = getBlockStateProp(nb.id, nb.meta, "shape") || "north_south";
        const { mutualMask, count } = getMutualRailConnections(nb.x, nb.y, nb.z, nbCurShape, getRawFn);
        if ((mutualMask & d.oppBit) === 0 && count >= 2) continue;

        const connMask = mutualMask | d.oppBit;
        const n = (connMask & 1) !== 0, s = (connMask & 2) !== 0;
        const e = (connMask & 4) !== 0, w = (connMask & 8) !== 0;
        const nbCanCurve = !!getBlockConfiguration(nb.id)?.railCanCurve;

        let nextShape = resolveSimpleRailShape(n, s, e, w, nbCanCurve);
        if (nextShape === null) {
            if (n || s) nextShape = 'north_south';
            if (w || e) nextShape = 'east_west';
        }
        nextShape = applyRailAscendingSlope(nb.x, nb.y, nb.z, nextShape, getBlockIdFn, getRawFn);

        if (nextShape && nextShape !== nbCurShape) {
            setBlockFn(nb.x, nb.y, nb.z, packRawBlock(nb.id, setBlockStateProp(nb.id, nb.meta, "shape", nextShape)), {
                notifyNC: false,
                notifyFluid: false
            });
        }
    }
}

// Java Edition 1.10 BlockRailBase 準拠: 単独配置時の初期向きは常に north_south
registerPlacementRule("rail", (cfg) =>
    setBlockStateProp(cfg.id, 0, "shape", "north_south")
);

function railCanSurvive(cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) {
    if (wy <= 0 || wy >= WORLD_HEIGHT) return false;
    if (!isSolidRailSupport(wx, wy - 1, wz, getBlockIdFn, getRawFn)) return false;
    const shape = getBlockStateProp(cfg.id, meta, "shape");
    if (shape === "ascending_east") return isSolidRailSupport(wx + 1, wy, wz, getBlockIdFn, getRawFn);
    if (shape === "ascending_west") return isSolidRailSupport(wx - 1, wy, wz, getBlockIdFn, getRawFn);
    if (shape === "ascending_north") return isSolidRailSupport(wx, wy, wz - 1, getBlockIdFn, getRawFn);
    if (shape === "ascending_south") return isSolidRailSupport(wx, wy, wz + 1, getBlockIdFn, getRawFn);
    return true;
}

function railCommonConfig(canCurve, previewTex) {
    return {
        creativeTab: "redstone",
        isRail: true,
        railCanCurve: canCurve,
        pistonPushReaction: "normal",
        redstoneDevice: true,
        redstoneConductive: false,
        placementRule: "rail",
        shapeMode: "propRaw:shape",
        transformMask: 0,
        geometryType: "rail",
        selectionPreset: "rail",
        previewType: "2D",
        previewTexture: previewTex,
        alphaCutout: true,
        textures: { all: previewTex },
        collision: false,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        hardness: 0.7,
        harvestTool: "pickaxe",
        canSurvive: railCanSurvive,
        onPlace: ({ x, y, z, blockId, state, getBlockId, getRaw }) => {
            const defShape = getBlockStateProp(blockId, state, "shape") || "north_south";
            return setBlockStateProp(blockId, state, "shape", computeJavaRailPlaceShape(x, y, z, canCurve, defShape, false, getBlockId, getRaw));
        },
        onAfterPlace: ({ x, y, z, blockId, state, getBlock, getRaw, setBlock }) => {
            connectPlacedRailToEndpoints(x, y, z, getBlockStateProp(blockId, state, "shape") || "north_south", getBlock, getRaw, setBlock);
        }
    };
}

function specialRailBlock(name, role, offTex, onTex) {
    return {
        name,
        ...railCommonConfig(false, offTex),
        redstoneRole: role,
        redstoneConnectsWire: (role === "detector_rail") ? "all" : false,
        properties: { shape: RAIL_SHAPES_STRAIGHT, powered: false },
        defaultState: { shape: 'north_south', powered: false },
        previewState: { shape: 'north_south', powered: false },
        stateVariants: {
            "powered=false": { textures: { all: offTex } },
            "powered=true": { textures: { all: onTex } }
        }
    };
}

function minecartItem(name, minecartType, itemIcon, fallbackTexture) {
    return {
        name,
        creativeTab: "redstone",
        isItemOnly: true,
        isMinecartItem: true,
        minecartType,
        maxStackSize: 1,
        itemIcon,
        fallbackTexture,
        geometryType: "none",
        collision: false,
        transparent: true,
        screenFill: false
    };
}

const NORMAL_RAIL_VARIANTS = {};
const RAIL_STRAIGHT_TEX = Object.freeze({ textures: { all: "textures/blocks/rail_normal.png" } });
const RAIL_CURVED_TEX = Object.freeze({ textures: { all: "textures/blocks/rail_normal_turned.png" } });
for (let i = 0; i < RAIL_SHAPES_STRAIGHT.length; i++) NORMAL_RAIL_VARIANTS[`shape=${RAIL_SHAPES_STRAIGHT[i]}`] = RAIL_STRAIGHT_TEX;
for (let i = 0; i < RAIL_SHAPES_CURVED.length; i++) NORMAL_RAIL_VARIANTS[`shape=${RAIL_SHAPES_CURVED[i]}`] = RAIL_CURVED_TEX;

defineBlocks({
    RAIL: {
        name: "rail",
        ...railCommonConfig(true, "textures/blocks/rail_normal.png"),
        redstoneConnectsWire: false,
        properties: { shape: RAIL_SHAPES_ALL },
        defaultState: { shape: 'north_south' },
        previewState: { shape: 'north_south' },
        stateVariants: NORMAL_RAIL_VARIANTS,
        onRedstoneUpdate: ({ x, y, z, id, meta, power, getRaw, setBlock }) => {
            const pKey = railPosKey(x, y, z);
            const isPowered = power > 0;
            const wasPowered = _poweredNormalRails.has(pKey);
            if (isPowered) _poweredNormalRails.add(pKey);
            else _poweredNormalRails.delete(pKey);

            // Java Edition 1.10 BlockRail#updateState 準拠: 動力変化がない通常隣接更新では既存レールを曲げない
            if (isPowered === wasPowered) return;

            // T字路（隣接レールがちょうど3本）のときのみ通電状態に応じて分岐切替
            let adjRails = 0;
            for (let i = 0; i < 4; i++) {
                const d = RAIL_DIR_INFO[i];
                if (findRailInCol(x + d.dx, y, z + d.dz, getRaw)) adjRails++;
            }
            if (adjRails !== 3) return;

            const curShape = getBlockStateProp(id, meta, "shape") || "north_south";
            const nextShape = computeJavaRailPlaceShape(x, y, z, true, curShape, isPowered, null, getRaw);
            if (nextShape !== curShape) {
                setBlock(x, y, z, packRawBlock(id, setBlockStateProp(id, meta, "shape", nextShape)));
            }
        }
    },

    POWERED_RAIL: specialRailBlock("powered_rail", "powered_rail", "textures/blocks/rail_golden.png", "textures/blocks/rail_golden_powered.png"),
    DETECTOR_RAIL: specialRailBlock("detector_rail", "detector_rail", "textures/blocks/rail_detector.png", "textures/blocks/rail_detector_powered.png"),
    ACTIVATOR_RAIL: specialRailBlock("activator_rail", "activator_rail", "textures/blocks/rail_activator.png", "textures/blocks/rail_activator_powered.png"),

    MINECART: minecartItem("minecart", "rideable", "textures/items/minecart_normal.png", "textures/blocks/iron_block.png"),
    CHEST_MINECART: minecartItem("chest_minecart", "chest", "textures/items/minecart_chest.png", "textures/blocks/planks_oak.png"),
    HOPPER_MINECART: minecartItem("hopper_minecart", "hopper", "textures/items/minecart_hopper.png", "textures/blocks/hopper_outside.png")
});