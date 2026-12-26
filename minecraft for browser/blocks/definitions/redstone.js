"use strict";
import {
    getBlockStateProp,
    setBlockStateProp,
    getRawBlockId,
    getRawLocalState,
    packRawBlock
} from '../../blockstate.js';
import { getCustomCollision } from '../collision.js';
import {
    BLOCK_TYPES,
    SUPPORT_TYPES,
    canSupportSide,
    defineBlocks,
    registerPlacementRule
} from '../registry.js';
import { FACING_4, DIR4_DX, DIR4_DZ } from './shared.js';

function buttonBlock(name, pressTicks, options = {}) {
    return {
        name,
        blockstateFolder: "buttons",
        blockstateFile: name,
        redstoneRole: "button",
        redstoneConductive: false,
        redstoneConnectsWire: "all",
        redstoneDevice: true,
        buttonPressTicks: pressTicks,
        properties: {
            mount: ['floor', 'east', 'west', 'south', 'north', 'ceiling'],
            powered: false
        },
        placementRule: "mount_floor_wall_or_ceiling",
        supportRule: "mount_opaque",
        collision: false,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        hardness: 0.5,
        previewOptions: { rotation: { x: 0, y: 0, z: 0 }, scale: 4.2 },
        onInteract: ({ blockId, state, scheduleTick }) => {
            if (getBlockStateProp(blockId, state, "powered")) return "consumed";
            scheduleTick(pressTicks, "redstone_device", 0, 0);
            return setBlockStateProp(blockId, state, "powered", true);
        },
        ...options
    };
}

function pressurePlateBlock(name, holdTicks = 20, options = {}) {
    return {
        name,
        blockstateFolder: "pressure_plate",
        blockstateFile: name,
        redstoneRole: "pressure_plate",
        redstoneConductive: false,
        redstoneConnectsWire: "all",
        redstoneDevice: true,
        plateHoldTicks: holdTicks,
        properties: { powered: false },
        placementRule: "default_state",
        supportRule: "floor_opaque",
        collision: false,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        hardness: 0.5,
        onEntityStep: ({ blockId, state, setState, scheduleTick }) => {
            if (!getBlockStateProp(blockId, state, "powered")) {
                setState(setBlockStateProp(blockId, state, "powered", true));
                scheduleTick(holdTicks, "redstone_device", 0, 0);
            }
        },
        ...options
    };
}

function weightedPressurePlateBlock(name, texture, fallbackTexture, maxWeight, options = {}) {
    return {
        name,
        creativeTab: "redstone",
        redstoneRole: "pressure_plate",
        redstoneConductive: false,
        redstoneConnectsWire: "all",
        redstoneDevice: true,
        plateMaxWeight: maxWeight,
        plateHoldTicks: 10,
        pistonPushReaction: "destroy",
        properties: { power: { min: 0, max: 15, default: 0 } },
        defaultState: { power: 0 },
        previewState: { power: 0 },
        placementRule: "default_state",
        supportRule: "floor_opaque",
        shapeMode: "raw",
        transformMask: 0,
        geometryType: "pressure_plate",
        selectionPreset: "pressure_plate",
        textures: { all: texture },
        fallbackTexture,
        collision: false,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        hardness: 0.5,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        onEntityStep: ({ x, y, z, blockId, state, setState, scheduleTick, countEntities }) => {
            const curPower = getBlockStateProp(blockId, state, "power") | 0;
            if (curPower > 0) return;
            const cnt = typeof countEntities === "function" ? (countEntities(x, y, z) | 0) : 1;
            if (cnt <= 0) return;
            const clamped = cnt > maxWeight ? maxWeight : cnt;
            const nextPower = ((clamped * 15 + maxWeight - 1) / maxWeight) | 0;
            if (nextPower > 0) {
                setState(setBlockStateProp(blockId, state, "power", nextPower));
                scheduleTick(10, "redstone_device", 0, 0);
            }
        },
        ...options
    };
}

function repeaterBlock(name, isPowered) {
    return {
        name,
        itemdisplay: !isPowered,
        redstoneRole: "repeater",
        redstoneConductive: false,
        redstoneConnectsWire: "axis",
        redstoneDevice: true,
        repeaterPowered: isPowered,
        properties: {
            facing: ['east', 'north', 'west', 'south'],
            delay: [2, 4, 6, 8],
            locked: false
        },
        interactCycle: "delay",
        placementRule: "facing_horizontal",
        supportRule: "floor_opaque",
        shapeMode: "raw",
        geometryType: "repeater",
        alphaCutout: true,
        textures: {
            top: isPowered ? "textures/blocks/repeater_on.png" : "textures/blocks/repeater_off.png",
            side: "textures/blocks/stone_slab_side.png",
            bottom: "textures/blocks/stone_slab_top.png",
            south: isPowered ? "textures/blocks/redstone_torch_on.png" : "textures/blocks/redstone_torch_off.png",
            north: "textures/blocks/bedrock.png"
        },
        lightLevel: 0,
        isLightSource: false,
        collision: true,
        transparent: true,
        lightOpacity: 0,
        customCollision: () => getCustomCollision("repeater"),
        cullAdjacentFaces: false,
        screenFill: false,
        hardness: 0.0,
        selectionSize: { x: 1, y: 0.125, z: 1 },
        selectionOffset: { x: 0.5, y: 0.0625, z: 0.5 }
    };
}

const COMPARATOR_BASE_TEX = Object.freeze({
    side: "textures/blocks/stone_slab_side.png",
    bottom: "textures/blocks/stone_slab_top.png",
    south: "textures/blocks/redstone_torch_off.png",
    north: "textures/blocks/redstone_torch_on.png"
});
const COMPARATOR_OFF_TEX = Object.freeze({ top: "textures/blocks/comparator_off.png", ...COMPARATOR_BASE_TEX });
const COMPARATOR_ON_TEX = Object.freeze({ top: "textures/blocks/comparator_on.png", ...COMPARATOR_BASE_TEX });

defineBlocks({
    REDSTONE_WIRE: {
        name: "redstone_wire",
        redstoneRole: "wire",
        redstoneConductive: false,
        redstoneConnectsWire: "all",
        properties: { power: { min: 0, max: 15, default: 0 } },
        previewState: 15,
        itemIcon: "textures/items/redstone_dust.png",
        previewTexture: "textures/blocks/redstone_dust_dot.png",
        placementRule: "default_state",
        supportRule: "floor_redstone_wire",
        shapeMode: "connect_wire",
        geometryType: "wire",
        alphaCutout: true,
        textures: {
            top: "textures/blocks/redstone_dust_dot.png",
            side: "textures/blocks/redstone_dust_line0.png"
        },
        resolveStateVisual: (meta) => {
            const p = meta & 15;
            if (p === 0) return { defaultColor: 0x4d0000, isLightSource: false };
            const f = p / 15;
            const r = Math.round((0.40 + 0.60 * f) * 255);
            const g = Math.round(Math.max(0, f * f * 0.70 - 0.50) * 255);
            const b = Math.round(Math.max(0, f * f * 0.60 - 0.70) * 255);
            return { defaultColor: (r << 16) | (g << 8) | b, isLightSource: false };
        },
        collision: false,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        previewType: "2D",
        hardness: 0.0,
        selectionSize: { x: 1, y: 0.0625, z: 1 },
        selectionOffset: { x: 0.5, y: 0.03125, z: 0.5 }
    },

    REDSTONE_BLOCK: {
        name: "redstone_block",
        redstoneRole: "block",
        redstoneConductive: false,
        redstoneConnectsWire: "all",
        redstonePowerOutput: 15,
        textures: { all: "textures/blocks/redstone_block.png" },
        geometryType: "cube",
        hardness: 5.0
    },

    REDSTONE_LAMP: {
        name: "redstone_lamp",
        redstoneRole: "lamp",
        redstoneConductive: true,
        redstoneConnectsWire: false,
        redstoneDevice: true,
        properties: { lit: false },
        geometryType: "cube",
        textures: { all: "textures/blocks/redstone_lamp_off.png" },
        stateVariants: {
            "lit=false": {
                textures: { all: "textures/blocks/redstone_lamp_off.png" },
                lightLevel: 0,
                isLightSource: false
            },
            "lit=true": {
                textures: { all: "textures/blocks/redstone_lamp_on.png" },
                lightLevel: 15,
                isLightSource: true
            }
        },
        hardness: 0.3
    },

    LEVER: {
        name: "lever",
        redstoneRole: "lever",
        redstoneConductive: false,
        redstoneConnectsWire: "all",
        properties: {
            mount: ['floor', 'east', 'west', 'south', 'north', 'ceiling'],
            powered: false
        },
        interactCycle: "powered",
        placementRule: "mount_floor_wall_or_ceiling",
        supportRule: "mount_opaque",
        shapeMode: "raw",
        selectionPreset: "lever",
        geometryType: "lever",
        alphaCutout: true,
        textures: {
            side: "textures/blocks/cobblestone.png",
            top: "textures/blocks/lever.png"
        },
        collision: false,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        hardness: 0.5,
        selectionSize: { x: 0.5, y: 0.5, z: 0.5 },
        selectionOffset: { x: 0.5, y: 0.25, z: 0.5 }
    },

    REDSTONE_TORCH: {
        name: "redstone_torch",
        redstoneRole: "torch",
        redstoneConductive: false,
        redstoneConnectsWire: "all",
        redstoneDevice: true,
        properties: {
            mount: ['floor', 'east', 'west', 'south', 'north'],
            lit: true
        },
        previewState: { mount: 'floor', lit: true },
        placementRule: "mount_floor_or_wall",
        supportRule: "mount_opaque",
        shapeMode: "propRaw:mount",
        selectionPreset: "torch",
        geometryType: "redstone_torch",
        alphaCutout: true,
        textures: { all: "textures/blocks/redstone_torch_on.png" },
        stateVariants: {
            "lit=false": {
                textures: { all: "textures/blocks/redstone_torch_off.png" },
                lightLevel: 0,
                isLightSource: false
            },
            "lit=true": {
                textures: { all: "textures/blocks/redstone_torch_on.png" },
                lightLevel: 7,
                isLightSource: true
            }
        },
        collision: false,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        previewType: "2D",
        hardness: 0.0,
        selectionSize: { x: 0.25, y: 0.625, z: 0.25 },
        selectionOffset: { x: 0.5, y: 0.3125, z: 0.5 }
    },

    REDSTONE_REPEATER: repeaterBlock("redstone_repeater", false),
    REDSTONE_REPEATER_ON: repeaterBlock("redstone_repeater_on", true),

    REDSTONE_COMPARATOR: {
        name: "redstone_comparator",
        redstoneRole: "comparator",
        redstoneConductive: false,
        redstoneConnectsWire: "all",
        redstoneDevice: true,
        blockEntityType: "minecraft:comparator",
        pistonPushReaction: "destroy",
        properties: {
            facing: ['east', 'north', 'west', 'south'],
            mode: ['compare', 'subtract'],
            powered: false
        },
        interactCycle: "mode",
        placementRule: "facing_horizontal",
        supportRule: "floor_opaque",
        shapeMode: "raw",
        geometryType: "comparator",
        alphaCutout: true,
        textures: COMPARATOR_OFF_TEX,
        lightLevel: 0,
        isLightSource: false,
        stateVariants: {
            "powered=false": { textures: COMPARATOR_OFF_TEX, lightLevel: 0, isLightSource: false },
            "powered=true": { textures: COMPARATOR_ON_TEX, lightLevel: 0, isLightSource: false }
        },
        collision: true,
        transparent: true,
        lightOpacity: 0,
        customCollision: () => getCustomCollision("comparator"),
        cullAdjacentFaces: false,
        screenFill: false,
        hardness: 0.0,
        selectionSize: { x: 1, y: 0.125, z: 1 },
        selectionOffset: { x: 0.5, y: 0.0625, z: 0.5 }
    },

    STONE_BUTTON: buttonBlock("stone_button", 20),
    OAK_BUTTON: buttonBlock("oak_button", 30, { arrowsCanPress: true }),
    STONE_PRESSURE_PLATE: pressurePlateBlock("stone_pressure_plate", 20),
    OAK_PRESSURE_PLATE: pressurePlateBlock("oak_pressure_plate", 20),
    LIGHT_WEIGHTED_PRESSURE_PLATE: weightedPressurePlateBlock(
        "light_weighted_pressure_plate",
        "textures/blocks/gold_block.png",
        "textures/blocks/gold_ore.png",
        15
    ),
    HEAVY_WEIGHTED_PRESSURE_PLATE: weightedPressurePlateBlock(
        "heavy_weighted_pressure_plate",
        "textures/blocks/iron_block.png",
        "textures/blocks/iron_ore.png",
        150
    ),

    DAYLIGHT_DETECTOR: {
        name: "daylight_detector",
        creativeTab: "redstone",
        blockEntityType: "minecraft:daylight_detector",
        redstoneRole: "daylight_detector",
        redstoneDevice: true,
        redstoneConductive: false,
        redstoneConnectsWire: "all",
        pistonPushReaction: "block",
        properties: {
            power: { min: 0, max: 15, default: 0 },
            inverted: false
        },
        defaultState: { power: 0, inverted: false },
        previewState: { power: 0, inverted: false },
        interactCycle: "inverted",
        placementRule: "default_state",
        shapeMode: "static",
        transformMask: 0,
        geometryType: "daylight_detector",
        selectionPreset: "daylight_detector",
        textures: {
            top: "textures/blocks/daylight_detector_top.png",
            side: "textures/blocks/daylight_detector_side.png",
            bottom: "textures/blocks/daylight_detector_side.png"
        },
        stateVariants: {
            "inverted=false": {
                textures: {
                    top: "textures/blocks/daylight_detector_top.png",
                    side: "textures/blocks/daylight_detector_side.png",
                    bottom: "textures/blocks/daylight_detector_side.png"
                }
            },
            "inverted=true": {
                textures: {
                    top: "textures/blocks/daylight_detector_inverted_top.png",
                    side: "textures/blocks/daylight_detector_side.png",
                    bottom: "textures/blocks/daylight_detector_side.png"
                }
            }
        },
        collision: true,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        hardness: 0.2,
        harvestTool: "axe",
        onAfterPlace: ({ x, y, z, engine }) => {
            if (engine && typeof engine.evaluateDevice === "function") {
                engine.evaluateDevice(x, y, z);
            }
        }
    }
});

// ======================================================
// トリップワイヤーフック＆トリップワイヤー (Java Edition 1.10 準拠)
// ======================================================
const TRIPWIRE_MAX_SPAN = 42; // 間に最大40個の糸 + 41マス目に対向フック
const _tripwireMetas = new Int16Array(TRIPWIRE_MAX_SPAN);

registerPlacementRule("tripwire_hook", (cfg, camDir, rawNormal) => {
    if (!rawNormal || Math.abs(rawNormal.y) > 0.5) return -1;
    let facing = null;
    if (rawNormal.z < -0.5) facing = 'north';
    else if (rawNormal.x > 0.5) facing = 'east';
    else if (rawNormal.z > 0.5) facing = 'south';
    else if (rawNormal.x < -0.5) facing = 'west';
    if (!facing) return -1;
    return setBlockStateProp(cfg.id, 0, "facing", facing);
});

function writeTripwireBlockSilent(x, y, z, raw, setBlock) {
    if (typeof setBlock !== "function") return;
    setBlock(x, y, z, raw, { notifyNC: false, notifyPP: true, notifyRedstone: false, notifyFluid: false });
}

function notifyHookNeighbors(hx, hy, hz, facingIdx, oldRaw, notifyRedstone) {
    if (typeof notifyRedstone !== "function") return;
    notifyRedstone(hx, hy, hz, oldRaw);
    notifyRedstone(hx - DIR4_DX[facingIdx], hy, hz - DIR4_DZ[facingIdx], 0);
}

/**
 * Java Edition 1.10 BlockTripWireHook#calculateState 準拠:
 * フックから正面方向へ最大 41 マス走査し、対向フックと間の糸の attached / powered を一括同期
 */
function calculateTripwireHookState(hx, hy, hz, hookId, hookMeta, opts = null) {
    const getRaw = opts && opts.getRaw;
    const setBlock = opts && opts.setBlock;
    if (typeof getRaw !== "function" || typeof setBlock !== "function") return;

    const beingRemoved = !!(opts && opts.beingRemoved);
    const triggeredByBreak = !!(opts && opts.triggeredByBreak);
    const ignoreX = opts && Number.isInteger(opts.ignoreX) ? opts.ignoreX : 0x7FFFFFFF;
    const ignoreZ = opts && Number.isInteger(opts.ignoreZ) ? opts.ignoreZ : 0x7FFFFFFF;
    const scheduleTick = opts && opts.scheduleTick;
    const notifyRedstone = opts && opts.notifyRedstone;

    const fIdx = hookMeta & 3;
    const dx = DIR4_DX[fIdx];
    const dz = DIR4_DZ[fIdx];
    const oppIdx = (fIdx + 2) & 3;

    const wasAttached = !!getBlockStateProp(hookId, hookMeta, "attached");
    const wasPowered = !!getBlockStateProp(hookId, hookMeta, "powered");

    let canAttach = !beingRemoved;
    let shouldPower = false;
    let otherDist = 0;
    const wireMetas = _tripwireMetas;
    wireMetas.fill(-1);

    for (let dist = 1; dist < TRIPWIRE_MAX_SPAN; dist++) {
        const wx = hx + dx * dist;
        const wz = hz + dz * dist;
        if (wx === ignoreX && wz === ignoreZ) {
            if (triggeredByBreak) shouldPower = true;
            canAttach = false;
            continue;
        }
        const raw = getRaw(wx, hy, wz);
        if (raw < 0) return;
        if (raw === 0) {
            canAttach = false;
            break;
        }
        const bid = getRawBlockId(raw);
        if (bid === hookId) {
            if ((getRawLocalState(raw) & 3) === oppIdx) {
                otherDist = dist;
            } else {
                canAttach = false;
            }
            break;
        }
        if (bid === BLOCK_TYPES.TRIPWIRE) {
            const wMeta = getRawLocalState(raw);
            wireMetas[dist] = wMeta;
            if (getBlockStateProp(bid, wMeta, "powered")) {
                shouldPower = true;
            }
        } else {
            canAttach = false;
            break;
        }
    }

    const nextAttached = canAttach && (otherDist > 1);
    const nextPowered = (shouldPower && nextAttached) || (triggeredByBreak && wasAttached);

    // 1. 間の糸の attached フラグを先に同期（レッドストーン通知前に _tripwireMetas の読み取りを完了）
    const maxWireDist = otherDist > 0 ? otherDist : TRIPWIRE_MAX_SPAN;
    for (let dist = 1; dist < maxWireDist; dist++) {
        const wMeta = wireMetas[dist];
        if (wMeta < 0) continue;
        const curWireAttached = !!getBlockStateProp(BLOCK_TYPES.TRIPWIRE, wMeta, "attached");
        if (curWireAttached !== nextAttached) {
            const wx = hx + dx * dist;
            const wz = hz + dz * dist;
            const nextWireMeta = setBlockStateProp(BLOCK_TYPES.TRIPWIRE, wMeta, "attached", nextAttached);
            writeTripwireBlockSilent(wx, hy, wz, packRawBlock(BLOCK_TYPES.TRIPWIRE, nextWireMeta), setBlock);
        }
    }

    // 2. 対向フックの状態同期
    let otherNotify = false;
    let ox = 0, oz = 0, otherOldRaw = 0;
    let hasOtherHook = false;
    if (otherDist > 1) {
        ox = hx + dx * otherDist;
        oz = hz + dz * otherDist;
        otherOldRaw = getRaw(ox, hy, oz);
        if (otherOldRaw > 0 && getRawBlockId(otherOldRaw) === hookId) {
            hasOtherHook = true;
            const otherOldMeta = getRawLocalState(otherOldRaw);
            let otherNewMeta = setBlockStateProp(hookId, otherOldMeta, "attached", nextAttached);
            otherNewMeta = setBlockStateProp(hookId, otherNewMeta, "powered", nextPowered);
            if (otherNewMeta !== otherOldMeta) {
                writeTripwireBlockSilent(ox, hy, oz, packRawBlock(hookId, otherNewMeta), setBlock);
                otherNotify = true;
            }
        }
    }

    // 3. 自身フックの状態同期
    let selfNotify = false;
    const selfOldRaw = packRawBlock(hookId, hookMeta);
    if (!beingRemoved) {
        let selfNewMeta = setBlockStateProp(hookId, hookMeta, "attached", nextAttached);
        selfNewMeta = setBlockStateProp(hookId, selfNewMeta, "powered", nextPowered);
        if (selfNewMeta !== hookMeta) {
            writeTripwireBlockSilent(hx, hy, hz, packRawBlock(hookId, selfNewMeta), setBlock);
            selfNotify = true;
        } else if (wasPowered && !nextPowered) {
            selfNotify = true;
        }
    }

    // 4. 全ブロック状態を一貫反映してからレッドストーン通知＆解放Tick予約を実行
    if (hasOtherHook) {
        if (otherNotify) notifyHookNeighbors(ox, hy, oz, oppIdx, otherOldRaw, notifyRedstone);
        if (nextPowered && typeof scheduleTick === "function") {
            scheduleTick(ox, hy, oz, 10, "redstone_device", 0, 0);
        }
    }
    if (!beingRemoved) {
        if (selfNotify) notifyHookNeighbors(hx, hy, hz, fIdx, selfOldRaw, notifyRedstone);
        if (nextPowered && typeof scheduleTick === "function") {
            scheduleTick(hx, hy, hz, 10, "redstone_device", 0, 0);
        }
    }
}

function notifyHooksFromWire(wx, wy, wz, opts) {
    const getRaw = opts && opts.getRaw;
    if (typeof getRaw !== "function" || !BLOCK_TYPES.TRIPWIRE_HOOK) return;

    const hookId = BLOCK_TYPES.TRIPWIRE_HOOK;
    const wireId = BLOCK_TYPES.TRIPWIRE;

    // 対向する1軸につき片側のフックを1回計算すれば、対向フックと間の糸すべてが同期される
    // （両側から2回呼ぶと、糸破壊時の2回目で wasAttached=false になり powered=true が打ち消される）
    let handledAxisMask = 0; // bit0: north-south (d=0,2), bit1: east-west (d=1,3)

    for (let d = 0; d < 4; d++) {
        const axisBit = 1 << (d & 1);
        if ((handledAxisMask & axisBit) !== 0) continue;
        const dx = DIR4_DX[d];
        const dz = DIR4_DZ[d];
        const oppIdx = (d + 2) & 3;
        for (let dist = 1; dist < TRIPWIRE_MAX_SPAN; dist++) {
            const nx = wx + dx * dist;
            const nz = wz + dz * dist;
            const raw = getRaw(nx, wy, nz);
            if (raw <= 0) break;
            const bid = getRawBlockId(raw);
            if (bid === hookId) {
                const hMeta = getRawLocalState(raw);
                if ((hMeta & 3) === oppIdx) {
                    calculateTripwireHookState(nx, wy, nz, hookId, hMeta, opts);
                    handledAxisMask |= axisBit;
                }
                break;
            }
            if (bid !== wireId) break;
        }
    }
}

function computeTripwireConnections(wx, wy, wz, blockId, baseMeta, getRaw) {
    const hookId = BLOCK_TYPES.TRIPWIRE_HOOK;
    const checkDir = (dx, dz, expectHookFacingIdx) => {
        const raw = getRaw(wx + dx, wy, wz + dz);
        if (raw <= 0) return false;
        const bid = getRawBlockId(raw);
        if (bid === blockId) return true;
        if (hookId && bid === hookId) {
            return (getRawLocalState(raw) & 3) === expectHookFacingIdx;
        }
        return false;
    };

    let m = baseMeta;
    m = setBlockStateProp(blockId, m, "north", checkDir(0, -1, 2)); // 北にある南向きフック
    m = setBlockStateProp(blockId, m, "south", checkDir(0, 1, 0));  // 南にある北向きフック
    m = setBlockStateProp(blockId, m, "east", checkDir(1, 0, 3));   // 東にある西向きフック
    m = setBlockStateProp(blockId, m, "west", checkDir(-1, 0, 1));  // 西にある東向きフック
    return m;
}

defineBlocks({
    TRIPWIRE_HOOK: {
        name: "tripwire_hook",
        creativeTab: "redstone",
        redstoneRole: "tripwire_hook",
        redstoneDevice: true,
        redstoneConductive: false,
        redstoneConnectsWire: "all",
        pistonPushReaction: "destroy",
        properties: {
            facing: FACING_4,
            attached: { bool: true, shift: 2 },
            powered: { bool: true, shift: 3 }
        },
        defaultState: { facing: "north", attached: false, powered: false },
        previewState: { facing: "north", attached: false, powered: false },
        placementRule: "tripwire_hook",
        shapeMode: "raw",
        transformMask: 0,
        geometryType: "tripwire_hook",
        selectionPreset: "tripwire_hook",
        itemIcon: "textures/blocks/trip_wire_source.png",
        collision: false,
        transparent: true,
        alphaCutout: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        hardness: 0.0,
        textures: {
            side: "textures/blocks/planks_oak.png",
            top: "textures/blocks/stone.png",
            bottom: "textures/blocks/trip_wire.png"
        },
        fallbackTexture: "textures/blocks/planks_oak.png",
        canSurvive: (cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) => {
            const fIdx = meta & 3;
            const facingName = FACING_4[fIdx];
            return canSupportSide(
                wx - DIR4_DX[fIdx], wy, wz - DIR4_DZ[fIdx],
                facingName, SUPPORT_TYPES.FULL, getBlockIdFn, getRawFn
            );
        },
        onAfterPlace: ({ x, y, z, blockId, state, getRaw, setBlock, scheduleTick, notifyRedstone }) => {
            calculateTripwireHookState(x, y, z, blockId, state, {
                getRaw, setBlock, scheduleTick, notifyRedstone
            });
        },
        onDestroy: ({ x, y, z, blockId, state, getRaw, setBlock, scheduleTick, notifyRedstone }) => {
            calculateTripwireHookState(x, y, z, blockId, state, {
                beingRemoved: true, getRaw, setBlock, scheduleTick, notifyRedstone
            });
        },
        onScheduledTick: ({ x, y, z, id, meta, getRaw, setWorldBlock, scheduleTick, engine }) => {
            calculateTripwireHookState(x, y, z, id, meta, {
                getRaw,
                setBlock: setWorldBlock,
                scheduleTick,
                notifyRedstone: (wx, wy, wz, prevRaw) => engine.onBlockChanged(wx, wy, wz, prevRaw)
            });
            return false;
        }
    },

    TRIPWIRE: {
        name: "tripwire",
        itemdisplay: false,
        creativeTab: "redstone",
        redstoneRole: "tripwire",
        redstoneDevice: true,
        redstoneConductive: false,
        redstoneConnectsWire: false,
        pistonPushReaction: "destroy",
        properties: {
            powered: { bool: true, shift: 0 },
            attached: { bool: true, shift: 1 },
            north: { bool: true, shift: 2 },
            south: { bool: true, shift: 3 },
            east: { bool: true, shift: 4 },
            west: { bool: true, shift: 5 },
            disarmed: { bool: true, shift: 6 }
        },
        defaultState: { powered: false, attached: false, north: false, south: false, east: false, west: false, disarmed: false },
        previewState: { powered: false, attached: true, north: true, south: true, east: false, west: false, disarmed: false },
        placementRule: "default_state",
        shapeMode: "raw",
        transformMask: 0,
        geometryType: "tripwire",
        selectionPreset: "tripwire",
        collision: false,
        transparent: true,
        alphaCutout: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        hardness: 0.0,
        textures: { all: "textures/blocks/trip_wire.png" },
        fallbackTexture: "textures/blocks/wool_colored_white.png",
        onPlace: ({ x, y, z, blockId, state, getRaw }) =>
            computeTripwireConnections(x, y, z, blockId, state, getRaw),
        onAfterPlace: ({ x, y, z, getRaw, setBlock, scheduleTick, notifyRedstone }) => {
            notifyHooksFromWire(x, y, z, { getRaw, setBlock, scheduleTick, notifyRedstone });
        },
        onNeighborChange: ({ x, y, z, blockId, state, getRaw }) => {
            const nextMeta = computeTripwireConnections(x, y, z, blockId, state, getRaw);
            return nextMeta !== state ? nextMeta : null;
        },
        onBeforeBreak: ({ blockId, state, withShears }) => {
            if (!withShears || getBlockStateProp(blockId, state, "disarmed")) return null;
            return setBlockStateProp(blockId, state, "disarmed", true);
        },
        onDestroy: ({ x, y, z, state, withShears, getRaw, setBlock, scheduleTick, notifyRedstone }) => {
            const wasAttached = !!getBlockStateProp(BLOCK_TYPES.TRIPWIRE, state, "attached");
            if (!wasAttached) return;
            const isDisarmed = !!getBlockStateProp(BLOCK_TYPES.TRIPWIRE, state, "disarmed");
            notifyHooksFromWire(x, y, z, {
                ignoreX: x,
                ignoreZ: z,
                triggeredByBreak: !(isDisarmed || withShears),
                getRaw,
                setBlock,
                scheduleTick,
                notifyRedstone
            });
        },
        onEntityStep: ({ x, y, z, blockId, state, setState, scheduleTick, getRaw, setBlock, scheduleAt, notifyRedstone }) => {
            if (!getBlockStateProp(blockId, state, "powered")) {
                setState(setBlockStateProp(blockId, state, "powered", true));
                scheduleTick(10, "redstone_device", 0, 0);
                notifyHooksFromWire(x, y, z, {
                    getRaw,
                    setBlock,
                    scheduleTick: scheduleAt,
                    notifyRedstone
                });
            }
        },
        onScheduledTick: ({ x, y, z, id, meta, getRaw, setBlock, setWorldBlock, scheduleTick, isEntityOnBlock, engine }) => {
            if (!getBlockStateProp(id, meta, "powered")) return false;
            if (isEntityOnBlock(x, y, z)) {
                scheduleTick(x, y, z, 10, "redstone_device", 0, 0);
                return false;
            }
            const nextMeta = setBlockStateProp(id, meta, "powered", false);
            setBlock(x, y, z, packRawBlock(id, nextMeta));
            notifyHooksFromWire(x, y, z, {
                getRaw,
                setBlock: setWorldBlock,
                scheduleTick,
                notifyRedstone: (wx, wy, wz, prevRaw) => engine.onBlockChanged(wx, wy, wz, prevRaw)
            });
            return false;
        }
    }
});