"use strict";
import {
    getBlockStateProp, setBlockStateProp,
    getRawBlockId, getRawLocalState, packRawBlock
} from '../../blockstate.js';
import {
    BLOCK_TYPES, defineBlocks, getBlockConfiguration, registerPlacementRule
} from '../registry.js';
import { doorBlock, trapdoorBlock } from './doors.js';

const FENCE_GATE_FACINGS = ['north', 'east', 'south', 'west'];

registerPlacementRule("fence_gate", (cfg, camDir) => {
    let facingIdx = 0;
    if (Math.abs(camDir.x) > Math.abs(camDir.z)) {
        facingIdx = camDir.x > 0 ? 1 : 3; // east(1) or west(3)
    } else {
        facingIdx = camDir.z > 0 ? 2 : 0; // south(2) or north(0)
    }
    let meta = 0;
    meta = setBlockStateProp(cfg.id, meta, "facing", FENCE_GATE_FACINGS[facingIdx]);
    meta = setBlockStateProp(cfg.id, meta, "open", false);
    meta = setBlockStateProp(cfg.id, meta, "powered", false);
    return meta;
});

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
        properties: {
            facing: FENCE_GATE_FACINGS,
            open: false,
            powered: false
        },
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
        onRedstoneUpdate: ({ x, y, z, id, meta, power, setBlock }) => {
            const isPowered = power > 0;
            const wasPowered = getBlockStateProp(id, meta, "powered");
            if (isPowered === wasPowered) return;

            let nextMeta = setBlockStateProp(id, meta, "powered", isPowered);
            if (getBlockStateProp(id, nextMeta, "open") !== isPowered) {
                nextMeta = setBlockStateProp(id, nextMeta, "open", isPowered);
            }
            setBlock(x, y, z, packRawBlock(id, nextMeta));
        },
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

const DISPENSER_FACINGS = ['north', 'east', 'south', 'west', 'up', 'down'];

function buildSixDirMachineVariants(frontHorizTex, frontVertTex) {
    const topTex = "textures/blocks/furnace_top.png";
    const sideTex = "textures/blocks/furnace_side.png";
    const variants = {};
    for (let i = 0; i < 4; i++) {
        const f = DISPENSER_FACINGS[i];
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
    variants["facing=up"] = {
        textures: {
            top: frontVertTex,
            bottom: topTex,
            north: topTex,
            south: topTex,
            east: topTex,
            west: topTex
        }
    };
    variants["facing=down"] = {
        textures: {
            top: topTex,
            bottom: frontVertTex,
            north: topTex,
            south: topTex,
            east: topTex,
            west: topTex
        }
    };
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
        properties: {
            facing: DISPENSER_FACINGS,
            triggered: false
        },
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
        onInteract: ({ blockEntity, openContainer }) => {
            if (blockEntity && typeof openContainer === "function") {
                openContainer(blockEntity);
            }
            return "consumed";
        }
    };
}

const HOPPER_FACINGS = ['down', 'north', 'east', 'south', 'west'];

// Java Edition HopperBlock#getStateForPlacement 準拠: クリックしたブロック面側へ注ぎ口を向ける
registerPlacementRule("hopper", (cfg, camDir, rawNormal) => {
    let facing = 'down';
    if (rawNormal) {
        if (rawNormal.x > 0.5) facing = 'west';
        else if (rawNormal.x < -0.5) facing = 'east';
        else if (rawNormal.z > 0.5) facing = 'north';
        else if (rawNormal.z < -0.5) facing = 'south';
        else facing = 'down';
    }
    let meta = 0;
    meta = setBlockStateProp(cfg.id, meta, "facing", facing);
    meta = setBlockStateProp(cfg.id, meta, "enabled", true);
    return meta;
});

defineBlocks({
    DROPPER: dispenserMachineBlock(
        "dropper",
        "dropper",
        "minecraft:dropper",
        "textures/blocks/dropper_front_horizontal.png",
        "textures/blocks/dropper_front_vertical.png"
    ),
    DISPENSER: dispenserMachineBlock(
        "dispenser",
        "dispenser",
        "minecraft:dispenser",
        "textures/blocks/dispenser_front_horizontal.png",
        "textures/blocks/dispenser_front_vertical.png"
    ),
    HOPPER: {
        name: "hopper",
        creativeTab: "redstone",
        blockEntityType: "minecraft:hopper",
        redstoneRole: "hopper",
        redstoneDevice: true,
        redstoneConductive: false,
        redstoneConnectsWire: false,
        properties: {
            facing: HOPPER_FACINGS,
            enabled: true
        },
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
        onInteract: ({ blockEntity, openContainer }) => {
            if (blockEntity && typeof openContainer === "function") {
                openContainer(blockEntity);
            }
            return "consumed";
        },
        onRedstoneUpdate: ({ x, y, z, id, meta, power, setBlock }) => {
            const shouldEnable = (power === 0);
            if (getBlockStateProp(id, meta, "enabled") !== shouldEnable) {
                const nextMeta = setBlockStateProp(id, meta, "enabled", shouldEnable);
                setBlock(x, y, z, packRawBlock(id, nextMeta));
            }
        }
    }
});

// ======================================================
// 【レール 4 種（通常・パワード・ディテクター・アクティベーター）】
// ======================================================
const RAIL_SHAPES_ALL = [
    'north_south', 'east_west',
    'ascending_east', 'ascending_west', 'ascending_north', 'ascending_south',
    'south_east', 'south_west', 'north_west', 'north_east'
];
const RAIL_SHAPES_STRAIGHT = [
    'north_south', 'east_west',
    'ascending_east', 'ascending_west', 'ascending_north', 'ascending_south'
];

// 各 shape が持つ2つの接続方向ビット (bit0:N, bit1:S, bit2:E, bit3:W)
const RAIL_SHAPE_CONN_MASK = {
    north_south: 1 | 2,
    east_west: 4 | 8,
    ascending_east: 4 | 8,
    ascending_west: 4 | 8,
    ascending_north: 1 | 2,
    ascending_south: 1 | 2,
    south_east: 2 | 4,
    south_west: 2 | 8,
    north_west: 1 | 8,
    north_east: 1 | 4
};

export function isRailBlockId(id) {
    return (
        (BLOCK_TYPES.RAIL && id === BLOCK_TYPES.RAIL) ||
        (BLOCK_TYPES.POWERED_RAIL && id === BLOCK_TYPES.POWERED_RAIL) ||
        (BLOCK_TYPES.DETECTOR_RAIL && id === BLOCK_TYPES.DETECTOR_RAIL) ||
        (BLOCK_TYPES.ACTIVATOR_RAIL && id === BLOCK_TYPES.ACTIVATOR_RAIL)
    );
}

function isSolidRailSupport(wx, wy, wz, getBlockIdFn, getRawFn) {
    if (wy < 0 || wy >= 256) return false;
    const bid = getBlockIdFn(wx, wy, wz);
    if (bid <= 0 || bid === BLOCK_TYPES.SKY) return false;
    const cfg = getBlockConfiguration(bid);
    if (!cfg) return false;
    if (cfg.isOpaqueCube === true) return true;
    if (cfg.isSlab === true && typeof getRawFn === "function") {
        const raw = getRawFn(wx, wy, wz);
        const sType = getBlockStateProp(bid, getRawLocalState(raw), "type");
        return sType === "top" || sType === "double";
    }
    return false;
}

function hasRailInCol(rx, ry, rz, getBlockIdFn) {
    if (ry >= 0 && ry < 256 && isRailBlockId(getBlockIdFn(rx, ry, rz))) return true;
    if (ry + 1 < 256 && isRailBlockId(getBlockIdFn(rx, ry + 1, rz))) return true;
    if (ry - 1 >= 0 && isRailBlockId(getBlockIdFn(rx, ry - 1, rz))) return true;
    return false;
}

function findRailInCol(rx, ry, rz, getRawFn) {
    const ys = [ry, ry + 1, ry - 1];
    for (let i = 0; i < 3; i++) {
        const cy = ys[i];
        if (cy < 0 || cy >= 256) continue;
        const raw = getRawFn(rx, cy, rz);
        if (raw > 0 && isRailBlockId(getRawBlockId(raw))) {
            return { x: rx, y: cy, z: rz, id: getRawBlockId(raw), meta: getRawLocalState(raw) };
        }
    }
    return null;
}

// 通常レール T字路の前回通電状態キャッシュ（信号変化時のみ分岐切替するため）
const _railPoweredCoords = new Set();

// Java Edition RailState.java 完全準拠の方向定数 (bit0:N, bit1:S, bit2:E, bit3:W)
const RAIL_DIR_INFO = [
    { bit: 1, oppBit: 2, dx: 0, dz: -1 }, // North
    { bit: 2, oppBit: 1, dx: 0, dz: 1 },  // South
    { bit: 4, oppBit: 8, dx: 1, dz: 0 },  // East
    { bit: 8, oppBit: 4, dx: -1, dz: 0 }  // West
];

/**
 * Java Edition RailState#removeSoftConnections 準拠:
 * 指定レール (rx, ry, rz) が「相手側からもこちらを向いて繋がっている」実接続方向ビットマスクと接続本数を返す
 */
function getMutualRailConnections(rx, ry, rz, shape, getRawFn) {
    const selfMask = RAIL_SHAPE_CONN_MASK[shape] || 0;
    let mutualMask = 0;
    let count = 0;
    for (let i = 0; i < 4; i++) {
        const d = RAIL_DIR_INFO[i];
        if ((selfMask & d.bit) === 0) continue;
        const nb = findRailInCol(rx + d.dx, ry, rz + d.dz, getRawFn);
        if (!nb) continue;
        const nbShape = getBlockStateProp(nb.id, nb.meta, "shape") || "north_south";
        const nbMask = RAIL_SHAPE_CONN_MASK[nbShape] || 0;
        if ((nbMask & d.oppBit) !== 0) {
            mutualMask |= d.bit;
            count++;
        }
    }
    return { mutualMask, count };
}

/**
 * Java Edition RailState#hasNeighborRail / canConnectTo 準拠:
 * 隣列 (rx, ry/ry+1/ry-1, rz) にレールがあり、そのレールがこちら (fromDirBit) へ接続可能か判定
 */
function canNeighborRailConnectFrom(rx, ry, rz, fromDirBit, getRawFn) {
    const nb = findRailInCol(rx, ry, rz, getRawFn);
    if (!nb) return false;
    const shape = getBlockStateProp(nb.id, nb.meta, "shape") || "north_south";
    const { mutualMask, count } = getMutualRailConnections(nb.x, nb.y, nb.z, shape, getRawFn);
    if ((mutualMask & fromDirBit) !== 0) return true;
    return count !== 2;
}

/**
 * Java Edition RailState#place 準拠:
 * 設置時・T字路の信号変化時の自身の形状を決定する（南東ルール・坂道・直進優先を完全一致）
 */
function computeJavaRailPlaceShape(x, y, z, canCurve, defaultShape, powered, getBlockIdFn, getRawFn) {
    // 相手から見た自セル方向 (北の相手からは南=2, 南→北=1, 東→西=8, 西→東=4)
    const n = canNeighborRailConnectFrom(x, y, z - 1, 2, getRawFn);
    const s = canNeighborRailConnectFrom(x, y, z + 1, 1, getRawFn);
    const w = canNeighborRailConnectFrom(x - 1, y, z, 4, getRawFn);
    const e = canNeighborRailConnectFrom(x + 1, y, z, 8, getRawFn);

    const hasNS = n || s;
    const hasEW = w || e;
    let shape = null;

    if (hasNS && !hasEW) shape = 'north_south';
    if (hasEW && !hasNS) shape = 'east_west';

    if (canCurve) {
        if (s && e && !n && !w) shape = 'south_east';
        if (s && w && !n && !e) shape = 'south_west';
        if (n && w && !s && !e) shape = 'north_west';
        if (n && e && !s && !w) shape = 'north_east';
    }

    if (shape === null) {
        if (hasNS && hasEW) shape = defaultShape || 'north_south';
        else if (hasNS) shape = 'north_south';
        else if (hasEW) shape = 'east_west';

        if (canCurve) {
            // Java Edition 準拠の T 字路・十字路優先順（南東ルール）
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

    if (shape === 'north_south') {
        if (y + 1 < 256 && isRailBlockId(getBlockIdFn(x, y + 1, z - 1)) && isSolidRailSupport(x, y, z - 1, getBlockIdFn, getRawFn)) {
            shape = 'ascending_north';
        }
        if (y + 1 < 256 && isRailBlockId(getBlockIdFn(x, y + 1, z + 1)) && isSolidRailSupport(x, y, z + 1, getBlockIdFn, getRawFn)) {
            shape = 'ascending_south';
        }
    }
    if (shape === 'east_west') {
        if (y + 1 < 256 && isRailBlockId(getBlockIdFn(x + 1, y + 1, z)) && isSolidRailSupport(x + 1, y, z, getBlockIdFn, getRawFn)) {
            shape = 'ascending_east';
        }
        if (y + 1 < 256 && isRailBlockId(getBlockIdFn(x - 1, y + 1, z)) && isSolidRailSupport(x - 1, y, z, getBlockIdFn, getRawFn)) {
            shape = 'ascending_west';
        }
    }

    return shape || defaultShape || 'north_south';
}

/**
 * Java Edition RailState#connectTo 準拠:
 * 新設レールが選んだ2方向にある相手レールだけを対象に、相手の既存実接続＋新設レール方向のみから形状を更新する
 */
function connectPlacedRailToEndpoints(x, y, z, placedShape, getBlockIdFn, getRawFn, setBlockFn) {
    const selfMask = RAIL_SHAPE_CONN_MASK[placedShape] || 0;

    for (let i = 0; i < 4; i++) {
        const d = RAIL_DIR_INFO[i];
        if ((selfMask & d.bit) === 0) continue;

        const nb = findRailInCol(x + d.dx, y, z + d.dz, getRawFn);
        if (!nb) continue;

        const nbCfg = getBlockConfiguration(nb.id);
        const nbCanCurve = !!nbCfg?.railCanCurve;
        const nbCurShape = getBlockStateProp(nb.id, nb.meta, "shape") || "north_south";

        // 相手の既存実接続（removeSoftConnections 相当）を調べ、2本未満または既にこちら向きなら接続
        const { mutualMask, count } = getMutualRailConnections(nb.x, nb.y, nb.z, nbCurShape, getRawFn);
        const alreadyPointsHere = (mutualMask & d.oppBit) !== 0;
        if (!alreadyPointsHere && count >= 2) continue;

        const connMask = mutualMask | d.oppBit;
        const n = (connMask & 1) !== 0;
        const s = (connMask & 2) !== 0;
        const e = (connMask & 4) !== 0;
        const w = (connMask & 8) !== 0;

        let nextShape = null;
        if (n || s) nextShape = 'north_south';
        if (w || e) nextShape = 'east_west';

        if (nbCanCurve) {
            if (s && e && !n && !w) nextShape = 'south_east';
            if (s && w && !n && !e) nextShape = 'south_west';
            if (n && w && !s && !e) nextShape = 'north_west';
            if (n && e && !s && !w) nextShape = 'north_east';
        }

        if (nextShape === 'north_south') {
            if (nb.y + 1 < 256 && isRailBlockId(getBlockIdFn(nb.x, nb.y + 1, nb.z - 1)) && isSolidRailSupport(nb.x, nb.y, nb.z - 1, getBlockIdFn, getRawFn)) {
                nextShape = 'ascending_north';
            }
            if (nb.y + 1 < 256 && isRailBlockId(getBlockIdFn(nb.x, nb.y + 1, nb.z + 1)) && isSolidRailSupport(nb.x, nb.y, nb.z + 1, getBlockIdFn, getRawFn)) {
                nextShape = 'ascending_south';
            }
        }
        if (nextShape === 'east_west') {
            if (nb.y + 1 < 256 && isRailBlockId(getBlockIdFn(nb.x + 1, nb.y + 1, nb.z)) && isSolidRailSupport(nb.x + 1, nb.y, nb.z, getBlockIdFn, getRawFn)) {
                nextShape = 'ascending_east';
            }
            if (nb.y + 1 < 256 && isRailBlockId(getBlockIdFn(nb.x - 1, nb.y + 1, nb.z)) && isSolidRailSupport(nb.x - 1, nb.y, nb.z, getBlockIdFn, getRawFn)) {
                nextShape = 'ascending_west';
            }
        }

        if (nextShape && nextShape !== nbCurShape) {
            const nextMeta = setBlockStateProp(nb.id, nb.meta, "shape", nextShape);
            setBlockFn(nb.x, nb.y, nb.z, packRawBlock(nb.id, nextMeta), {
                notifyNC: false,
                notifyFluid: false
            });
        }
    }
}

registerPlacementRule("rail", (cfg, camDir) => {
    const isEW = Math.abs(camDir.x) > Math.abs(camDir.z);
    return setBlockStateProp(cfg.id, 0, "shape", isEW ? "east_west" : "north_south");
});

function railCanSurvive(cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) {
    if (wy <= 0 || wy >= 256) return false;
    if (!isSolidRailSupport(wx, wy - 1, wz, getBlockIdFn, getRawFn)) return false;
    const shape = getBlockStateProp(cfg.id, meta, "shape");
    if (shape === "ascending_east" && !isSolidRailSupport(wx + 1, wy, wz, getBlockIdFn, getRawFn)) return false;
    if (shape === "ascending_west" && !isSolidRailSupport(wx - 1, wy, wz, getBlockIdFn, getRawFn)) return false;
    if (shape === "ascending_north" && !isSolidRailSupport(wx, wy, wz - 1, getBlockIdFn, getRawFn)) return false;
    if (shape === "ascending_south" && !isSolidRailSupport(wx, wy, wz + 1, getBlockIdFn, getRawFn)) return false;
    return true;
}

function railCommonHooks(canCurve) {
    return {
        canSurvive: railCanSurvive,
        onPlace: ({ x, y, z, blockId, state, getBlockId, getRaw }) => {
            const defaultShape = getBlockStateProp(blockId, state, "shape") || "north_south";
            const nextShape = computeJavaRailPlaceShape(x, y, z, canCurve, defaultShape, false, getBlockId, getRaw);
            return setBlockStateProp(blockId, state, "shape", nextShape);
        },
        onAfterPlace: ({ x, y, z, blockId, state, getBlock, getRaw, setBlock }) => {
            const placedShape = getBlockStateProp(blockId, state, "shape") || "north_south";
            connectPlacedRailToEndpoints(x, y, z, placedShape, getBlock, getRaw, setBlock);
        }
    };
}

function specialRailBlock(name, role, offTex, onTex, extra = null) {
    return {
        name,
        creativeTab: "redstone",
        isRail: true,
        railCanCurve: false,
        redstoneRole: role,
        redstoneDevice: true,
        redstoneConductive: false,
        redstoneConnectsWire: (role === "detector_rail") ? "all" : false,
        properties: {
            shape: RAIL_SHAPES_STRAIGHT,
            powered: false
        },
        defaultState: { shape: 'north_south', powered: false },
        previewState: { shape: 'north_south', powered: false },
        placementRule: "rail",
        shapeMode: "propRaw:shape",
        transformMask: 0,
        geometryType: "rail",
        selectionPreset: "rail",
        previewType: "2D",
        previewTexture: offTex,
        alphaCutout: true,
        textures: { all: offTex },
        stateVariants: {
            "powered=false": { textures: { all: offTex } },
            "powered=true": { textures: { all: onTex } }
        },
        collision: false,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        hardness: 0.7,
        harvestTool: "pickaxe",
        ...railCommonHooks(false),
        ...extra
    };
}

defineBlocks({
    RAIL: {
        name: "rail",
        creativeTab: "redstone",
        isRail: true,
        railCanCurve: true,
        redstoneDevice: true,
        redstoneConductive: false,
        redstoneConnectsWire: false,
        properties: {
            shape: RAIL_SHAPES_ALL
        },
        defaultState: { shape: 'north_south' },
        previewState: { shape: 'north_south' },
        placementRule: "rail",
        shapeMode: "propRaw:shape",
        transformMask: 0,
        geometryType: "rail",
        selectionPreset: "rail",
        previewType: "2D",
        previewTexture: "textures/blocks/rail_normal.png",
        alphaCutout: true,
        textures: { all: "textures/blocks/rail_normal.png" },
        stateVariants: {
            "shape=north_south": { textures: { all: "textures/blocks/rail_normal.png" } },
            "shape=east_west": { textures: { all: "textures/blocks/rail_normal.png" } },
            "shape=ascending_east": { textures: { all: "textures/blocks/rail_normal.png" } },
            "shape=ascending_west": { textures: { all: "textures/blocks/rail_normal.png" } },
            "shape=ascending_north": { textures: { all: "textures/blocks/rail_normal.png" } },
            "shape=ascending_south": { textures: { all: "textures/blocks/rail_normal.png" } },
            "shape=south_east": { textures: { all: "textures/blocks/rail_normal_turned.png" } },
            "shape=south_west": { textures: { all: "textures/blocks/rail_normal_turned.png" } },
            "shape=north_west": { textures: { all: "textures/blocks/rail_normal_turned.png" } },
            "shape=north_east": { textures: { all: "textures/blocks/rail_normal_turned.png" } }
        },
        collision: false,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        hardness: 0.7,
        harvestTool: "pickaxe",
        onRedstoneUpdate: ({ x, y, z, id, meta, power, getRaw, setBlock }) => {
            const isPowered = power > 0;
            const posKey = `${x},${y},${z}`;
            const wasPowered = _railPoweredCoords.has(posKey);
            if (isPowered === wasPowered) return;
            if (isPowered) _railPoweredCoords.add(posKey);
            else _railPoweredCoords.delete(posKey);

            // Java Edition RailBlock#updateState 準拠: 接続可能な隣接レールが3本(T字路)のときだけ切替
            let connCandidates = 0;
            if (canNeighborRailConnectFrom(x, y, z - 1, 2, getRaw)) connCandidates++;
            if (canNeighborRailConnectFrom(x, y, z + 1, 1, getRaw)) connCandidates++;
            if (canNeighborRailConnectFrom(x + 1, y, z, 8, getRaw)) connCandidates++;
            if (canNeighborRailConnectFrom(x - 1, y, z, 4, getRaw)) connCandidates++;
            if (connCandidates !== 3) return;

            const curShape = getBlockStateProp(id, meta, "shape") || "north_south";
            const getBlockIdFn = (wx, wy, wz) => getRawBlockId(getRaw(wx, wy, wz));
            const nextShape = computeJavaRailPlaceShape(x, y, z, true, curShape, isPowered, getBlockIdFn, getRaw);
            if (nextShape !== curShape) {
                const nextMeta = setBlockStateProp(id, meta, "shape", nextShape);
                setBlock(x, y, z, packRawBlock(id, nextMeta));
            }
        },
        onDestroy: ({ x, y, z }) => {
            _railPoweredCoords.delete(`${x},${y},${z}`);
        },
        ...railCommonHooks(true)
    },

    POWERED_RAIL: specialRailBlock(
        "powered_rail",
        "powered_rail",
        "textures/blocks/rail_golden.png",
        "textures/blocks/rail_golden_powered.png"
    ),

    DETECTOR_RAIL: specialRailBlock(
        "detector_rail",
        "detector_rail",
        "textures/blocks/rail_detector.png",
        "textures/blocks/rail_detector_powered.png"
    ),

    ACTIVATOR_RAIL: specialRailBlock(
        "activator_rail",
        "activator_rail",
        "textures/blocks/rail_activator.png",
        "textures/blocks/rail_activator_powered.png"
    ),

    MINECART: {
        name: "minecart",
        creativeTab: "redstone",
        isItemOnly: true,
        isMinecartItem: true,
        maxStackSize: 1,
        itemIcon: "textures/items/minecart_normal.png",
        fallbackTexture: "textures/blocks/iron_block.png",
        geometryType: "none",
        collision: false,
        transparent: true,
        screenFill: false
    }
});