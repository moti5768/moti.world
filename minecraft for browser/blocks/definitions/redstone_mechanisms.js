"use strict";
import {
    DIRECTION_VECTORS,
    DIRECTION_OPPOSITE,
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
    syncRedstoneOpenable,
    extractItemMeta
} from './shared.js';
import { encodeWorldBlockKey } from '../../world/tick_scheduler.js';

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
        onAfterPlace: ({ x, y, z, engine }) => {
            if (engine && typeof engine.evaluateDevice === "function") {
                engine.evaluateDevice(x, y, z);
            }
        },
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
    BIRCH_FENCE_GATE: fenceGateBlock("birch_fence_gate", "textures/blocks/planks_birch.png"),
    SPRUCE_FENCE_GATE: fenceGateBlock("spruce_fence_gate", "textures/blocks/planks_spruce.png")
});

// ======================================================
// ディスペンサー・ドロッパー・ホッパー・オブザーバー
// ======================================================
const MACHINE_FACINGS = ['north', 'east', 'south', 'west', 'up', 'down'];

// Java Edition ObserverBlock#getStateForPlacement 準拠:
// 視線方向（奥側）に顔（検知面）、手前側に出力面（赤い点）が向く
registerPlacementRule("observer", (cfg, camDir) => {
    let facing = 'north';
    if (camDir) {
        const ax = Math.abs(camDir.x);
        const ay = Math.abs(camDir.y);
        const az = Math.abs(camDir.z);
        if (ay > 0.7 && ay >= ax && ay >= az) {
            facing = camDir.y > 0 ? 'up' : 'down';
        } else {
            facing = FACING_4[getHorizontalFacingIdx(camDir)];
        }
    }
    return setBlockStateProp(cfg.id, setBlockStateProp(cfg.id, 0, "facing", facing), "powered", false);
});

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
        onAfterPlace: ({ x, y, z, engine }) => {
            if (engine && typeof engine.evaluateDevice === "function") {
                engine.evaluateDevice(x, y, z);
            }
        },
        onBlockUpdate: ({ x, y, z, engine }) => {
            // Java Edition 準拠: 上空 QC 信号が入った状態で隣接ブロックが更新されたら BUD 発火
            if (engine && typeof engine.evaluateDevice === "function") {
                engine.evaluateDevice(x, y, z);
            }
        }
    };
}

let _noteBlockSoundHandler = null;

export function registerNoteBlockSoundHandler(fn) {
    _noteBlockSoundHandler = (typeof fn === "function") ? fn : null;
}

function resolveNoteInstrument(belowId) {
    if (belowId <= 0 || belowId === BLOCK_TYPES.SKY) return "harp";
    const cfg = getBlockConfiguration(belowId);
    const name = (cfg && cfg.name) ? cfg.name : "";
    if (belowId === BLOCK_TYPES.SAND || belowId === BLOCK_TYPES.GRAVEL || name.includes("sand") || name.includes("gravel")) {
        return "snare";
    }
    if (belowId === BLOCK_TYPES.GLASS || belowId === BLOCK_TYPES.GLOWSTONE || name.includes("glass") || name.includes("lantern")) {
        return "hat";
    }
    if (
        (cfg && (cfg.isLog === true || cfg.harvestTool === "axe")) ||
        name.includes("planks") || name.includes("wood") || name.includes("log") || name.includes("chest") || name.includes("note_block")
    ) {
        return "bass";
    }
    if (
        (cfg && cfg.harvestTool === "pickaxe") ||
        name.includes("stone") || name.includes("obsidian") || name.includes("brick") || name.includes("ore") || name.includes("bedrock")
    ) {
        return "basedrum";
    }
    return "harp";
}

function playNoteBlockSoundAt(wx, wy, wz, note, getRaw) {
    if (typeof getRaw !== "function" || typeof _noteBlockSoundHandler !== "function") return;
    // Java Edition 準拠: 直上が空気でない場合は発音しない（状態変化・オブザーバー検知は維持）
    if (wy + 1 < WORLD_HEIGHT) {
        const aboveRaw = getRaw(wx, wy + 1, wz);
        if (aboveRaw > 0 && getRawBlockId(aboveRaw) !== BLOCK_TYPES.SKY) return;
    }

    const belowRaw = wy > 0 ? getRaw(wx, wy - 1, wz) : 0;
    const belowId = belowRaw > 0 ? getRawBlockId(belowRaw) : 0;
    const instrument = resolveNoteInstrument(belowId);
    _noteBlockSoundHandler(instrument, note | 0, wx + 0.5, wy + 0.5, wz + 0.5);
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
        onAfterPlace: ({ x, y, z, engine }) => {
            if (engine && typeof engine.evaluateDevice === "function") {
                engine.evaluateDevice(x, y, z);
            }
        },
        onRedstoneUpdate: ({ x, y, z, id, meta, power, setBlock }) => {
            const shouldEnable = (power === 0);
            if (getBlockStateProp(id, meta, "enabled") !== shouldEnable) {
                setBlock(x, y, z, packRawBlock(id, setBlockStateProp(id, meta, "enabled", shouldEnable)));
            }
        }
    },
    OBSERVER: {
        name: "observer",
        creativeTab: "redstone",
        redstoneRole: "observer",
        redstoneDevice: true,
        redstoneConductive: false,
        redstoneConnectsWire: "back",
        pistonPushReaction: "normal",
        properties: { facing: MACHINE_FACINGS, powered: false },
        defaultState: { facing: 'south', powered: false },
        previewState: { facing: 'south', powered: false },
        placementRule: "observer",
        shapeMode: "propRaw:facing",
        transformMask: 0,
        geometryType: "observer",
        isFullCube: true,
        fallbackTexture: "textures/blocks/furnace_side.png",
        textures: {
            top: "textures/blocks/observer_top.png",
            bottom: "textures/blocks/observer_top.png",
            north: "textures/blocks/observer_front.png",
            south: "textures/blocks/observer_back.png",
            east: "textures/blocks/observer_side.png",
            west: "textures/blocks/observer_side.png"
        },
        stateVariants: {
            "powered=false": {
                textures: { south: "textures/blocks/observer_back.png" }
            },
            "powered=true": {
                textures: { south: "textures/blocks/observer_back_lit.png" }
            }
        },
        hardness: 3.0,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        onShapeUpdate: ({ blockId, state, dx, dy, dz, hasScheduled, scheduleTick }) => {
            // 顔(facing)方向のブロック状態変化(PP)のみ検知し、2gt 後に 2gt パルスを予約（Java版優先度 0）
            if (getBlockStateProp(blockId, state, "powered")) return;
            const v = DIRECTION_VECTORS[getBlockStateProp(blockId, state, "facing")];
            if (!v || dx !== v.dx || dy !== v.dy || dz !== v.dz) return;
            if (typeof hasScheduled === "function" && hasScheduled("redstone_device")) return;
            scheduleTick(2, "redstone_device", 0, 0);
        }
    },
    NOTE_BLOCK: {
        name: "note_block",
        creativeTab: "redstone",
        redstoneRole: "note_block",
        redstoneDevice: true,
        redstoneConductive: true,
        redstoneConnectsWire: false,
        pistonPushReaction: "block",
        properties: {
            note: { min: 0, max: 24, default: 0 },
            powered: false
        },
        defaultState: { note: 0, powered: false },
        previewState: { note: 0, powered: false },
        placementRule: "default_state",
        geometryType: "cube",
        fallbackTexture: "textures/blocks/planks_oak.png",
        textures: { all: "textures/blocks/noteblock.png" },
        hardness: 0.8,
        harvestTool: "axe",
        onAfterPlace: ({ x, y, z, engine }) => {
            if (engine && typeof engine.evaluateDevice === "function") {
                engine.evaluateDevice(x, y, z);
            }
        },
        onAttack: ({ x, y, z, blockId, state, getRaw }) => {
            const note = getBlockStateProp(blockId, state, "note") | 0;
            playNoteBlockSoundAt(x, y, z, note, getRaw);
        },
        onInteract: ({ x, y, z, blockId, state, getRaw }) => {
            const nextNote = ((getBlockStateProp(blockId, state, "note") | 0) + 1) % 25;
            const nextState = setBlockStateProp(blockId, state, "note", nextNote);
            playNoteBlockSoundAt(x, y, z, nextNote, getRaw);
            return nextState;
        },
        onRedstoneUpdate: ({ x, y, z, id, meta, power, getRaw, setBlock }) => {
            const isPowered = power > 0;
            const wasPowered = !!getBlockStateProp(id, meta, "powered");
            if (isPowered === wasPowered) return;
            const nextMeta = setBlockStateProp(id, meta, "powered", isPowered);
            setBlock(x, y, z, packRawBlock(id, nextMeta));
            if (isPowered) {
                const note = getBlockStateProp(id, meta, "note") | 0;
                playNoteBlockSoundAt(x, y, z, note, getRaw);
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
const _knownNormalRails = new Set();

export function clearPoweredNormalRails() {
    _poweredNormalRails.clear();
    _knownNormalRails.clear();
}

function railPosKey(x, y, z) {
    return encodeWorldBlockKey(x | 0, y | 0, z | 0);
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
        onDestroy: ({ x, y, z }) => {
            const pKey = railPosKey(x, y, z);
            _poweredNormalRails.delete(pKey);
            _knownNormalRails.delete(pKey);
        },
        onRedstoneUpdate: ({ x, y, z, id, meta, power, getRaw, setBlock, setWorldBlock }) => {
            const pKey = railPosKey(x, y, z);
            const isPowered = power > 0;
            const curShape = getBlockStateProp(id, meta, "shape") || "north_south";

            const wasKnown = _knownNormalRails.has(pKey);
            let wasPowered = _poweredNormalRails.has(pKey);

            // T字路（隣接レールがちょうど3本）のときのみ通電状態に応じて分岐切替
            let adjRails = 0;
            for (let i = 0; i < 4; i++) {
                const d = RAIL_DIR_INFO[i];
                if (findRailInCol(x + d.dx, y, z + d.dz, getRaw)) adjRails++;
            }

            if (!wasKnown && adjRails === 3) {
                // セーブ＆リロード直後の初回更新時は、現在の曲がり形状から前回通電状態を復元して切り替え漏れを防止
                const shapeOn = computeJavaRailPlaceShape(x, y, z, true, curShape, true, null, getRaw);
                const shapeOff = computeJavaRailPlaceShape(x, y, z, true, curShape, false, null, getRaw);
                if (shapeOn !== shapeOff && curShape === shapeOn) {
                    wasPowered = true;
                }
            }

            _knownNormalRails.add(pKey);
            if (isPowered) _poweredNormalRails.add(pKey);
            else _poweredNormalRails.delete(pKey);

            // Java Edition 1.10 BlockRail#updateState 準拠: 動力変化がない通常隣接更新では既存レールを曲げない
            if (isPowered === wasPowered || adjRails !== 3) return;

            const nextShape = computeJavaRailPlaceShape(x, y, z, true, curShape, isPowered, null, getRaw);
            if (nextShape !== curShape) {
                const writeBlock = setWorldBlock || setBlock;
                writeBlock(x, y, z, packRawBlock(id, setBlockStateProp(id, meta, "shape", nextShape)));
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

// ======================================================
// パワードレール・アクティベーターレール・ディテクターレール RedstoneEngine 登録
// ======================================================
function getRailStepDirs(shape) {
    if (shape === "east_west" || shape === "ascending_east" || shape === "ascending_west") {
        return { dxA: 1, dzA: 0, dxB: -1, dzB: 0, axis: "ew" };
    }
    return { dxA: 0, dzA: 1, dxB: 0, dzB: -1, axis: "ns" };
}

function getNextRailForSignal(x, y, z, shape, dx, dz, targetId, axis, getRaw) {
    const isAscendingDir =
        (shape === "ascending_east" && dx === 1) ||
        (shape === "ascending_west" && dx === -1) ||
        (shape === "ascending_south" && dz === 1) ||
        (shape === "ascending_north" && dz === -1);

    const checkAt = (ny) => {
        if (ny < 0 || ny >= WORLD_HEIGHT) return null;
        const r = getRaw(x + dx, ny, z + dz);
        if (r <= 0 || getRawBlockId(r) !== targetId) return null;
        const nMeta = getRawLocalState(r);
        const nShape = getBlockStateProp(targetId, nMeta, "shape") || "north_south";
        if (getRailStepDirs(nShape).axis !== axis) return null;
        return { x: x + dx, y: ny, z: z + dz, meta: nMeta, shape: nShape };
    };

    // Java Edition 1.10 BlockRailPowered#findPoweredRailSignal 準拠:
    // 登り坂の登り方向は y+1 のみ、平坦・下り方向は y -> y-1 のみ参照
    if (isAscendingDir) {
        return checkAt(y + 1);
    }
    return checkAt(y) || checkAt(y - 1);
}

function findRailPowerDistInDir(startNode, dx, dz, targetId, axis, engine, getRaw) {
    let cur = startNode;
    for (let step = 1; step <= 8; step++) {
        const next = getNextRailForSignal(cur.x, cur.y, cur.z, cur.shape, dx, dz, targetId, axis, getRaw);
        if (!next) return 99;
        if (engine.getTotalPowerAt(next.x, next.y, next.z) > 0) return step;
        cur = next;
    }
    return 99;
}

function syncPoweredRailChain(originX, originY, originZ, targetId, engine, setBlock, getRaw) {
    const originRaw = getRaw(originX, originY, originZ);
    if (originRaw <= 0 || getRawBlockId(originRaw) !== targetId) return;

    const originMeta = getRawLocalState(originRaw);
    const originShape = getBlockStateProp(targetId, originMeta, "shape") || "north_south";
    const { dxA, dzA, dxB, dzB, axis } = getRailStepDirs(originShape);
    const originNode = { x: originX, y: originY, z: originZ, meta: originMeta, shape: originShape };

    const MAX_RAIL_CHAIN_SIDE = 128;
    const sideB = [];
    let cur = originNode;
    for (let step = 0; step < MAX_RAIL_CHAIN_SIDE; step++) {
        const next = getNextRailForSignal(cur.x, cur.y, cur.z, cur.shape, dxB, dzB, targetId, axis, getRaw);
        if (!next) break;
        sideB.push(next);
        cur = next;
    }

    const chain = [];
    for (let i = sideB.length - 1; i >= 0; i--) chain.push(sideB[i]);
    chain.push(originNode);

    cur = originNode;
    for (let step = 0; step < MAX_RAIL_CHAIN_SIDE; step++) {
        const next = getNextRailForSignal(cur.x, cur.y, cur.z, cur.shape, dxA, dzA, targetId, axis, getRaw);
        if (!next) break;
        chain.push(next);
        cur = next;
    }

    const changed = [];
    for (let i = 0; i < chain.length; i++) {
        const node = chain[i];
        let powerDist = engine.getTotalPowerAt(node.x, node.y, node.z) > 0 ? 0 : 99;
        if (powerDist > 0) {
            const dA = findRailPowerDistInDir(node, dxA, dzA, targetId, axis, engine, getRaw);
            const dB = findRailPowerDistInDir(node, dxB, dzB, targetId, axis, engine, getRaw);
            powerDist = dA < dB ? dA : dB;
        }
        const shouldPower = powerDist <= 8;
        const curPower = !!getBlockStateProp(targetId, node.meta, "powered");
        if (curPower !== shouldPower) {
            const fromOrigin = Math.abs(node.x - originX) + Math.abs(node.z - originZ);
            changed.push({ node, shouldPower, order: powerDist * 64 + fromOrigin });
        }
    }
    if (changed.length === 0) return;

    // Java Edition 1.10 準拠: 電源（消灯時は起点）に近いレールから順に書き換え＆NC/PP/周囲回路へ通知
    changed.sort((a, b) => a.order - b.order);
    for (let i = 0; i < changed.length; i++) {
        const { node, shouldPower } = changed[i];
        const latestRaw = getRaw(node.x, node.y, node.z);
        if (latestRaw <= 0 || getRawBlockId(latestRaw) !== targetId) continue;
        const latestMeta = getRawLocalState(latestRaw);
        const nextMeta = setBlockStateProp(targetId, latestMeta, "powered", shouldPower);
        setBlock(node.x, node.y, node.z, packRawBlock(targetId, nextMeta));
    }
}

export function registerRailRedstoneRoles(redstoneEngine, deps) {
    const { getRaw, tickScheduler, isAnyMinecartInBox } = deps;
    const poweredRailHandler = {
        evaluate: ({ x, y, z, id, setBlock, setWorldBlock, engine }) => {
            syncPoweredRailChain(x, y, z, id, engine, setWorldBlock || setBlock, getRaw);
        }
    };
    redstoneEngine.registerRole("powered_rail", poweredRailHandler);
    redstoneEngine.registerRole("activator_rail", poweredRailHandler);
    redstoneEngine.registerRole("detector_rail", {
        getStrongPowerTo: ({ sx, sy, sz, tx, ty, tz, id, meta, targetIsConductor }) => {
            if (!getBlockStateProp(id, meta, "powered")) return 0;
            if (targetIsConductor) {
                return (tx === sx && ty === sy - 1 && tz === sz) ? 15 : 0;
            }
            return 15;
        },
        onScheduledTick: ({ x, y, z, id, meta, setBlock }) => {
            if (!getBlockStateProp(id, meta, "powered")) return false;
            if (isAnyMinecartInBox(x + 0.1, y, z + 0.1, x + 0.9, y + 0.8, z + 0.9)) {
                tickScheduler.schedule(x, y, z, 20, "redstone_device", 0, 0);
                return false;
            }
            const nextMeta = setBlockStateProp(id, meta, "powered", false);
            setBlock(x, y, z, packRawBlock(id, nextMeta));
            return true;
        }
    });
}

// ======================================================
// ドロッパー＆ディスペンサー RedstoneEngine 登録
// ======================================================

function pickRandomDispenserSlot(slots) {
    let picked = -1;
    let seen = 0;
    for (let i = 0; i < slots.length; i++) {
        const s = slots[i];
        if (!s || !s.key || s.count <= 0) continue;
        seen++;
        if (Math.floor(Math.random() * seen) === 0) {
            picked = i;
        }
    }
    return picked;
}

export function registerDispenserRedstoneRoles(redstoneEngine, deps) {
    const {
        blockEntityManager,
        chunkSaveManager,
        encodeChunkKey,
        tickScheduler,
        itemEntityManager,
        entityManager,
        minecartManager,
        boatManager,
        flameEngine,
        blockConfigFastArray,
        getRaw,
        getBlockId,
        setWorldBlock,
        setBlockFromWorldTick,
        keyToId,
        igniteTntBlock,
        isWaterVaporized,
        growFeatureFromSapling,
        tryEquipArmorAt,
        spawnEffectParticle,
        getSoundEngine = null
    } = deps;

    const playMachineSfx = (eventId, wx, wy, wz) => {
        const se = typeof getSoundEngine === "function" ? getSoundEngine() : null;
        if (se) se.play(eventId, { x: wx + 0.5, y: wy + 0.5, z: wz + 0.5 });
    };

    function ejectItemFromMachine(wx, wy, wz, dx, dy, dz, blockId, speed = 0.22, itemMeta = null) {
        const ox = wx + 0.5 + dx * 0.7;
        const oy = wy + (dy < 0 ? 0.2 : 0.45) + dy * 0.7;
        const oz = wz + 0.5 + dz * 0.7;
        itemEntityManager.spawn(blockId, ox, oy, oz, {
            vx: dx * speed + (Math.random() - 0.5) * 0.04,
            vy: dy * speed + (dy === 0 ? 0.12 : 0.0) + (Math.random() - 0.5) * 0.03,
            vz: dz * speed + (Math.random() - 0.5) * 0.04,
            count: 1,
            pickupDelay: 10,
            durability: itemMeta?.durability ?? null,
            enchantments: itemMeta?.enchantments ?? null,
            customName: itemMeta?.customName || "",
            repairCost: itemMeta?.repairCost || 0
        });
        for (let p = 0; p < 5; p++) {
            spawnEffectParticle(
                "smoke",
                ox + (Math.random() - 0.5) * 0.15,
                oy + (Math.random() - 0.5) * 0.15,
                oz + (Math.random() - 0.5) * 0.15,
                dx * 0.04, dy * 0.04, dz * 0.04, 0.85
            );
        }
    }

    function executeDispenserOrDropper(wx, wy, wz, id, meta, isDispenser) {
        const beType = isDispenser ? "minecraft:dispenser" : "minecraft:dropper";
        const be = blockEntityManager.get(wx, wy, wz) || blockEntityManager.create(wx, wy, wz, beType);
        if (!be || !be.data || !Array.isArray(be.data.slots)) return;

        const slots = be.data.slots;
        const slotIdx = pickRandomDispenserSlot(slots);
        if (slotIdx < 0) {
            playMachineSfx("block.dispenser.fail", wx, wy, wz);
            return;
        }

        const item = slots[slotIdx];
        const facing = getBlockStateProp(id, meta, "facing");
        const dirVec = DIRECTION_VECTORS[facing];
        if (!dirVec) return;

        const dx = dirVec.dx;
        const dy = dirVec.dy;
        const dz = dirVec.dz;
        const oppSide = DIRECTION_OPPOSITE[facing] || "side";
        const tx = wx + dx;
        const ty = wy + dy;
        const tz = wz + dz;
        if (ty < 0 || ty >= WORLD_HEIGHT) return;

        const markDirty = () => {
            blockEntityManager.markTouched(be);
            const ck = encodeChunkKey(wx >> 4, wz >> 4);
            chunkSaveManager.playerModifiedKeys.add(ck);
            chunkSaveManager.dirtySaveKeys.add(ck);
            redstoneEngine.onComparatorSourceChanged(wx, wy, wz);
        };

        const consumeOne = () => {
            item.count -= 1;
            if (item.count <= 0) slots[slotIdx] = null;
            markDirty();
        };

        const replaceOneWith = (newKey) => {
            if (item.count === 1) {
                slots[slotIdx] = { key: newKey, count: 1 };
            } else {
                item.count -= 1;
                const inserted = blockEntityManager.insertItem(wx, wy, wz, newKey, 1, null, "up");
                if (inserted <= 0) {
                    const newBid = keyToId(newKey);
                    if (newBid > 0) ejectItemFromMachine(wx, wy, wz, dx, dy, dz, newBid, 0.22);
                }
            }
            markDirty();
        };

        // 1. ドロッパー: 正面にコンテナまたはコンテナ付きトロッコがあれば 1 個転送（満杯時はドロップせず中止）
        if (!isDispenser) {
            const itemMeta = extractItemMeta(item);
            let moved = blockEntityManager.insertItem(tx, ty, tz, item.key, 1, item.durability ?? null, oppSide, item.enchantments ?? null, null, itemMeta);
            if (moved < 0) {
                const cart = minecartManager.findContainerCartInBox(tx, ty, tz, tx + 1, ty + 1, tz + 1);
                if (cart) {
                    moved = minecartManager.insertItemIntoCart(cart, item.key, 1, item.durability ?? null, item.enchantments ?? null, itemMeta);
                }
            }
            if (moved > 0) {
                playMachineSfx("block.dispenser.dispense", wx, wy, wz);
                consumeOne();
                return;
            }
            if (moved === 0) return;

            const bid = keyToId(item.key);
            if (bid > 0) {
                ejectItemFromMachine(wx, wy, wz, dx, dy, dz, bid, 0.22, itemMeta);
                playMachineSfx("block.dispenser.dispense", wx, wy, wz);
                consumeOne();
            }
            return;
        }

        // 2. ディスペンサー特殊アクション
        const bid = keyToId(item.key);
        const cfg = bid > 0 ? getBlockConfiguration(bid) : null;
        const targetRaw = getRaw(tx, ty, tz);
        const targetId = targetRaw >= 0 ? getRawBlockId(targetRaw) : -1;

        if (BLOCK_TYPES.TNT && bid === BLOCK_TYPES.TNT && targetId === BLOCK_TYPES.SKY) {
            setWorldBlock(tx, ty, tz, BLOCK_TYPES.TNT);
            igniteTntBlock(tx, ty, tz, 80);
            playMachineSfx("block.dispenser.dispense", wx, wy, wz);
            consumeOne();
            return;
        }

        const targetCfg = targetId > 0 ? blockConfigFastArray[targetId] : null;

        if (item.key === "WATER_BUCKET" || item.key === "LAVA_BUCKET") {
            const fluidId = (item.key === "WATER_BUCKET") ? BLOCK_TYPES.WATER : BLOCK_TYPES.LAVA;
            if (fluidId) {
                if (fluidId === BLOCK_TYPES.WATER && isWaterVaporized()) {
                    for (let p = 0; p < 8; p++) {
                        spawnEffectParticle(
                            "smoke",
                            tx + 0.15 + Math.random() * 0.7,
                            ty + 0.15 + Math.random() * 0.7,
                            tz + 0.15 + Math.random() * 0.7,
                            (Math.random() - 0.5) * 0.04,
                            0.05 + Math.random() * 0.04,
                            (Math.random() - 0.5) * 0.04,
                            1.0
                        );
                    }
                    playMachineSfx("block.lava.extinguish", tx, ty, tz);
                    replaceOneWith("BUCKET");
                    return;
                }
                const isFlowingSameFluid = (targetId === fluidId && (getRawLocalState(targetRaw) & 15) !== 0);
                const isOverwriteable = !!(
                    targetCfg &&
                    targetId !== fluidId &&
                    (targetCfg.overwrite === true || (BLOCK_TYPES.NETHER_PORTAL && targetId === BLOCK_TYPES.NETHER_PORTAL))
                );
                if (targetId === BLOCK_TYPES.SKY || isOverwriteable || isFlowingSameFluid) {
                    setWorldBlock(tx, ty, tz, packRawBlock(fluidId, 0));
                    playMachineSfx(fluidId === BLOCK_TYPES.LAVA ? "item.bucket.empty_lava" : "item.bucket.empty", tx, ty, tz);
                    replaceOneWith("BUCKET");
                } else {
                    playMachineSfx("block.dispenser.fail", wx, wy, wz);
                }
            }
            return;
        }

        if (item.key === "BUCKET" && targetRaw > 0 && (getRawLocalState(targetRaw) & 15) === 0) {
            if (targetId === BLOCK_TYPES.WATER && keyToId("WATER_BUCKET") > 0) {
                setWorldBlock(tx, ty, tz, BLOCK_TYPES.SKY);
                playMachineSfx("item.bucket.fill", tx, ty, tz);
                replaceOneWith("WATER_BUCKET");
                return;
            }
            if (targetId === BLOCK_TYPES.LAVA && keyToId("LAVA_BUCKET") > 0) {
                setWorldBlock(tx, ty, tz, BLOCK_TYPES.SKY);
                playMachineSfx("item.bucket.fill_lava", tx, ty, tz);
                replaceOneWith("LAVA_BUCKET");
                return;
            }
        }

        if (item.key === "GLASS_BOTTLE" && targetId === BLOCK_TYPES.WATER && keyToId("WATER_BOTTLE") > 0) {
            playMachineSfx("item.bucket.fill", tx, ty, tz);
            replaceOneWith("WATER_BOTTLE");
            return;
        }

        if (cfg && cfg.isFlintAndSteel === true) {
            let used = false;
            const canPlaceFire =
                targetId === BLOCK_TYPES.SKY ||
                !!(targetCfg && targetCfg.overwrite === true && targetId !== BLOCK_TYPES.WATER && targetId !== BLOCK_TYPES.LAVA && targetId !== BLOCK_TYPES.FIRE);
            if (BLOCK_TYPES.TNT && targetId === BLOCK_TYPES.TNT) {
                igniteTntBlock(tx, ty, tz, 80);
                used = true;
            } else if (BLOCK_TYPES.FIRE && canPlaceFire) {
                if (flameEngine.canSurviveAt(tx, ty, tz)) {
                    setWorldBlock(tx, ty, tz, BLOCK_TYPES.FIRE);
                    used = true;
                } else if (setWorldBlock(tx, ty, tz, BLOCK_TYPES.FIRE)) {
                    if (getBlockId(tx, ty, tz) === BLOCK_TYPES.FIRE) {
                        setWorldBlock(tx, ty, tz, BLOCK_TYPES.SKY);
                    } else {
                        used = true;
                    }
                }
            }
            if (used) {
                playMachineSfx("item.flintandsteel.use", tx, ty, tz);
                const maxDur = cfg.maxDurability || 64;
                const curDur = Number.isInteger(item.durability) ? item.durability : maxDur;
                if (curDur <= 1) {
                    consumeOne();
                } else {
                    item.durability = curDur - 1;
                    markDirty();
                }
            } else {
                playMachineSfx("block.dispenser.fail", wx, wy, wz);
            }
            return;
        }

        if (cfg && cfg.isBoneMeal === true) {
            let applied = false;
            if (targetRaw > 0 && targetCfg && typeof targetCfg.onBoneMeal === "function") {
                applied = !!targetCfg.onBoneMeal({
                    x: tx,
                    y: ty,
                    z: tz,
                    blockId: targetId,
                    state: getRawLocalState(targetRaw),
                    chunkHeight: WORLD_HEIGHT,
                    getBlockId,
                    setBlock: setBlockFromWorldTick,
                    setWorldBlock,
                    growFeature: growFeatureFromSapling
                });
            }
            if (applied) {
                playMachineSfx("block.dispenser.dispense", wx, wy, wz);
                const pBaseY = (targetId === BLOCK_TYPES.GRASS) ? (ty + 1.05) : (ty + 0.25);
                for (let p = 0; p < 6; p++) {
                    spawnEffectParticle(
                        "smoke",
                        tx + 0.15 + Math.random() * 0.7,
                        pBaseY + Math.random() * 0.6,
                        tz + 0.15 + Math.random() * 0.7,
                        0, 0.04, 0, 0.75
                    );
                }
                consumeOne();
            } else {
                playMachineSfx("block.dispenser.fail", wx, wy, wz);
            }
            return;
        }

        if (cfg && cfg.spawnMobType && targetId === BLOCK_TYPES.SKY) {
            if (entityManager.spawn(cfg.spawnMobType, tx + 0.5, ty, tz + 0.5)) {
                playMachineSfx("block.dispenser.dispense", wx, wy, wz);
                consumeOne();
                return;
            }
        }

        if (BLOCK_TYPES.ARROW && bid === BLOCK_TYPES.ARROW) {
            const ox = wx + 0.5 + dx * 0.7;
            const oy = wy + 0.5 + dy * 0.7;
            const oz = wz + 0.5 + dz * 0.7;
            if (entityManager.spawnDispenserArrow(ox, oy, oz, dx, dy, dz)) {
                playMachineSfx("entity.arrow.shoot", wx, wy, wz);
                consumeOne();
                return;
            }
        }

        if (cfg && (cfg.throwType === "snowball" || cfg.throwType === "egg")) {
            const ox = wx + 0.5 + dx * 0.7;
            const oy = wy + 0.5 + dy * 0.7;
            const oz = wz + 0.5 + dz * 0.7;
            if (entityManager.spawnThrowable(cfg.throwType, ox, oy, oz, dx, dy, dz, {
                fromDispenser: true,
                speed: 1.1,
                spread: 0.06
            })) {
                playMachineSfx(cfg.throwType === "egg" ? "entity.egg.throw" : "entity.snowball.throw", wx, wy, wz);
                consumeOne();
                return;
            }
        }

        if (cfg && cfg.isMinecartItem === true) {
            let railY = -1;
            let railRaw = 0;
            if (targetRaw > 0 && blockConfigFastArray[targetId]?.isRail === true) {
                railY = ty;
                railRaw = targetRaw;
            } else if (targetId === BLOCK_TYPES.SKY && ty > 0) {
                const belowRaw = getRaw(tx, ty - 1, tz);
                if (belowRaw > 0 && blockConfigFastArray[getRawBlockId(belowRaw)]?.isRail === true) {
                    railY = ty - 1;
                    railRaw = belowRaw;
                }
            }
            if (railY >= 0) {
                const rId = getRawBlockId(railRaw);
                const shape = getBlockStateProp(rId, getRawLocalState(railRaw), "shape") || "north_south";
                const isSlope = shape.startsWith("ascending_");
                const initYaw = (shape === "east_west" || shape === "ascending_east" || shape === "ascending_west")
                    ? (Math.PI * 0.5)
                    : 0;
                minecartManager.spawn(tx + 0.5, railY + (isSlope ? 0.625 : 0.0625), tz + 0.5, {
                    yaw: initYaw,
                    cartType: cfg.minecartType || "rideable"
                });
                playMachineSfx("block.dispenser.dispense", wx, wy, wz);
                consumeOne();
                return;
            }
        }

        if (cfg && cfg.isBoatItem === true && (targetId === BLOCK_TYPES.WATER || targetId === BLOCK_TYPES.SKY)) {
            const initYaw = Math.atan2(dx, dz);
            const sy = (targetId === BLOCK_TYPES.WATER) ? (ty + 0.65) : (ty + 0.1);
            boatManager.spawn(tx + 0.5, sy, tz + 0.5, {
                woodType: cfg.boatWoodType || "oak",
                yaw: initYaw
            });
            playMachineSfx("block.dispenser.dispense", wx, wy, wz);
            consumeOne();
            return;
        }

        if (cfg && cfg.isShears === true) {
            if (entityManager.shearSheepInBox(tx, ty, tz, tx + 1, ty + 1, tz + 1)) {
                const maxDur = cfg.maxDurability || 238;
                const curDur = Number.isInteger(item.durability) ? item.durability : maxDur;
                if (curDur <= 1) {
                    consumeOne();
                } else {
                    item.durability = curDur - 1;
                    markDirty();
                }
                for (let p = 0; p < 4; p++) {
                    spawnEffectParticle(
                        "smoke",
                        tx + 0.2 + Math.random() * 0.6,
                        ty + 0.3 + Math.random() * 0.5,
                        tz + 0.2 + Math.random() * 0.6,
                        0, 0.03, 0, 0.7
                    );
                }
            } else {
                playMachineSfx("block.dispenser.fail", wx, wy, wz);
            }
            return;
        }

        if (cfg && cfg.isArmor === true && Number.isInteger(cfg.armorSlot)) {
            if (typeof tryEquipArmorAt === "function" && tryEquipArmorAt(tx, ty, tz, item, cfg)) {
                playMachineSfx("block.dispenser.dispense", wx, wy, wz);
                consumeOne();
                return;
            }
        }

        if (bid > 0) {
            ejectItemFromMachine(wx, wy, wz, dx, dy, dz, bid, 0.34, extractItemMeta(item));
            playMachineSfx("block.dispenser.dispense", wx, wy, wz);
            consumeOne();
        }
    }

    function createDispenserRoleHandler(isDispenser) {
        return {
            evaluate: ({ x, y, z, id, meta, setBlock, scheduleTick, engine }) => {
                const isPowered = engine.getPistonSignalAt(x, y, z) > 0;
                const wasTriggered = !!getBlockStateProp(id, meta, "triggered");
                if (isPowered && !wasTriggered) {
                    const nextMeta = setBlockStateProp(id, meta, "triggered", true);
                    setBlock(x, y, z, packRawBlock(id, nextMeta));
                    if (typeof tickScheduler.hasScheduled !== "function" || !tickScheduler.hasScheduled(x, y, z, "redstone_device")) {
                        scheduleTick(4, 0, 0);
                    }
                } else if (!isPowered && wasTriggered) {
                    const nextMeta = setBlockStateProp(id, meta, "triggered", false);
                    setBlock(x, y, z, packRawBlock(id, nextMeta));
                }
            },
            onScheduledTick: ({ x, y, z, id, meta }) => {
                executeDispenserOrDropper(x, y, z, id, meta, isDispenser);
                return false;
            }
        };
    }

    redstoneEngine.registerRole("dropper", createDispenserRoleHandler(false));
    redstoneEngine.registerRole("dispenser", createDispenserRoleHandler(true));
}