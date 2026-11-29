"use strict";
import {
    MOUNT_SUPPORT_DX, MOUNT_SUPPORT_DY, MOUNT_SUPPORT_DZ,
    STATE_SCHEMAS, getSchemaDefaultState,
    resolveStateSchema, computeTransformMask, normalizeStateValue, compileAndRegisterBlockState,
    getBlockStateProp, hasBlockStateProp, getRawBlockId, getRawLocalState,
    setBlockStateProp, cycleBlockStateProp
} from '../blockstate.js';
import { createBox, getSelectionBoxesForConfig } from './collision.js';

/* ======================================================
   【ブロック登録レジストリ＆配置・支持ルール】(blocks/registry.js)
   - BLOCK_CONFIG / BLOCK_TYPES / ID_TO_KEY を一元管理
   - blocks/definitions/*.js から defineBlock() / defineBlocks() で登録する
   ====================================================== */

export const BLOCK_CONFIG = {};
export const BLOCK_TYPES = {};
const ID_TO_KEY = {};
export const blockConfigLookup = {};
const _blockRegisterListeners = [];

export function onBlockRegistered(listener) {
    if (typeof listener === "function") _blockRegisterListeners.push(listener);
}

export function idToKey(id) {
    return ID_TO_KEY[id] || "SKY";
}

export function keyToId(key) {
    return BLOCK_TYPES[key] ?? 0;
}

export function getBlockConfiguration(blockID) {
    return blockConfigLookup[blockID] || null;
}

export function usesConnectionMeta(blockId) {
    const cfg = blockConfigLookup[blockId & 0xFFF];
    return !!(cfg && cfg.autoSyncConnection === true);
}

export function isRedstoneComponent(blockId) {
    const cfg = blockConfigLookup[blockId & 0xFFF];
    return !!(cfg && cfg.redstoneConnectsWire !== false);
}

export function getSelectionBoxesReadOnly(blockId, meta = 0) {
    return getSelectionBoxesForConfig(blockConfigLookup[blockId], meta);
}

// --- データ駆動・配置メタ計算ストラテジーレジストリ ---
const LADDER_SUPPORT_DX = [0, -1, 0, 1];
const LADDER_SUPPORT_DZ = [-1, 0, 1, 0];

function _calcUpperHalfBit(rawNormal, intersectPoint) {
    if (rawNormal.y < -0.5) return 1;
    if (Math.abs(rawNormal.y) < 0.5) {
        let fractionY = intersectPoint.y - Math.floor(intersectPoint.y);
        if (fractionY < 0) fractionY += 1;
        if (fractionY > 0.49999) return 1;
    }
    return 0;
}

const PLACEMENT_STRATEGIES = {
    default_state: (cfg) => (cfg.defaultState ?? 0) & (cfg.stateMask ?? 0xFFF),
    wall_ladder: (
        cfg,
        camDir,
        rawNormal,
        intersectPoint,
        wx = null,
        wy = null,
        wz = null,
        getBlockIdFn = null,
        getRawFn = null
    ) => {
        let preferred = -1;
        if (Math.abs(rawNormal.y) <= 0.5) {
            if (rawNormal.z > 0.5) preferred = 0;       // 北壁 (-Z)
            else if (rawNormal.z < -0.5) preferred = 2; // 南壁 (+Z)
            else if (rawNormal.x > 0.5) preferred = 1;  // 西壁 (-X)
            else if (rawNormal.x < -0.5) preferred = 3; // 東壁 (+X)
        }

        // Java Edition LadderBlock#getStateForPlacement 準拠:
        // クリック面に貼れない場合は視線方向に近い壁の順で隣接壁へフォールバック
        if (wx !== null && wy !== null && wz !== null && typeof getBlockIdFn === "function") {
            if (preferred >= 0 && canPlaceBlockAt(cfg.id, preferred, wx, wy, wz, getBlockIdFn, getRawFn)) {
                return preferred;
            }
            const xPrimary = camDir.x >= 0 ? 3 : 1;
            const xOpposite = xPrimary === 3 ? 1 : 3;
            const zPrimary = camDir.z >= 0 ? 2 : 0;
            const zOpposite = zPrimary === 2 ? 0 : 2;
            const order = (Math.abs(camDir.x) >= Math.abs(camDir.z))
                ? [xPrimary, zPrimary, zOpposite, xOpposite]
                : [zPrimary, xPrimary, xOpposite, zOpposite];

            for (let i = 0; i < 4; i++) {
                const dir = order[i];
                if (dir !== preferred && canPlaceBlockAt(cfg.id, dir, wx, wy, wz, getBlockIdFn, getRawFn)) {
                    return dir;
                }
            }
            return -1;
        }

        return preferred;
    },
    vine: (
        cfg,
        camDir,
        rawNormal,
        intersectPoint,
        wx = null,
        wy = null,
        wz = null,
        getBlockIdFn = null,
        getRawFn = null
    ) => {
        // bit0:north(-Z壁), bit1:south(+Z壁), bit2:east(+X壁), bit3:west(-X壁), bit4:up(+Y天井)
        let preferred = 0;
        if (rawNormal.z > 0.5) preferred = 1;
        else if (rawNormal.z < -0.5) preferred = 2;
        else if (rawNormal.x < -0.5) preferred = 4;
        else if (rawNormal.x > 0.5) preferred = 8;
        else if (rawNormal.y < -0.5) preferred = 16;

        if (wx !== null && wy !== null && wz !== null && typeof getBlockIdFn === "function") {
            if (preferred !== 0 && canPlaceBlockAt(cfg.id, preferred, wx, wy, wz, getBlockIdFn, getRawFn)) {
                return preferred;
            }
            const xPrimary = camDir.x >= 0 ? 4 : 8;
            const xOpposite = xPrimary === 4 ? 8 : 4;
            const zPrimary = camDir.z >= 0 ? 2 : 1;
            const zOpposite = zPrimary === 2 ? 1 : 2;
            const order = (Math.abs(camDir.x) >= Math.abs(camDir.z))
                ? [xPrimary, zPrimary, zOpposite, xOpposite, 16]
                : [zPrimary, xPrimary, xOpposite, zOpposite, 16];

            for (let i = 0; i < order.length; i++) {
                const bit = order[i];
                if (bit !== preferred && canPlaceBlockAt(cfg.id, bit, wx, wy, wz, getBlockIdFn, getRawFn)) {
                    return bit;
                }
            }
            return -1;
        }

        return preferred > 0 ? preferred : 1;
    },
    mount_floor_or_wall: (
        cfg,
        camDir,
        rawNormal,
        intersectPoint,
        wx = null,
        wy = null,
        wz = null,
        getBlockIdFn = null,
        getRawFn = null
    ) => {
        const baseFlags = (cfg.defaultState ?? 0) & ~7;
        let preferred = -1;
        if (rawNormal.y > 0.5) preferred = baseFlags | 0;       // floor
        else if (rawNormal.x > 0.5) preferred = baseFlags | 1;  // east
        else if (rawNormal.x < -0.5) preferred = baseFlags | 2; // west
        else if (rawNormal.z > 0.5) preferred = baseFlags | 3;  // south
        else if (rawNormal.z < -0.5) preferred = baseFlags | 4; // north

        // Java Edition StandingAndWallBlockItem 準拠: クリック面に置けない場合は床→隣接壁の順でフォールバック
        if (wx !== null && wy !== null && wz !== null && typeof getBlockIdFn === "function") {
            if (preferred >= 0 && canPlaceBlockAt(cfg.id, preferred, wx, wy, wz, getBlockIdFn, getRawFn)) {
                return preferred;
            }
            const floorMeta = baseFlags | 0;
            if (preferred !== floorMeta && canPlaceBlockAt(cfg.id, floorMeta, wx, wy, wz, getBlockIdFn, getRawFn)) {
                return floorMeta;
            }
            for (let m = 1; m <= 4; m++) {
                const wallMeta = baseFlags | m;
                if (wallMeta !== preferred && canPlaceBlockAt(cfg.id, wallMeta, wx, wy, wz, getBlockIdFn, getRawFn)) {
                    return wallMeta;
                }
            }
            return -1;
        }

        return preferred;
    },
    mount_floor_wall_or_ceiling: (
        cfg,
        camDir,
        rawNormal,
        intersectPoint,
        wx = null,
        wy = null,
        wz = null,
        getBlockIdFn = null,
        getRawFn = null
    ) => {
        const baseFlags = (cfg.defaultState ?? 0) & ~7;
        let preferred = -1;
        if (rawNormal.y > 0.5) preferred = baseFlags | 0;       // floor
        else if (rawNormal.y < -0.5) preferred = baseFlags | 5; // ceiling
        else if (rawNormal.x > 0.5) preferred = baseFlags | 1;  // east
        else if (rawNormal.x < -0.5) preferred = baseFlags | 2; // west
        else if (rawNormal.z > 0.5) preferred = baseFlags | 3;  // south
        else if (rawNormal.z < -0.5) preferred = baseFlags | 4; // north

        // クリック面に置けない場合は 床 → 天井 → 隣接4壁面 の順でフォールバック
        if (wx !== null && wy !== null && wz !== null && typeof getBlockIdFn === "function") {
            if (preferred >= 0 && canPlaceBlockAt(cfg.id, preferred, wx, wy, wz, getBlockIdFn, getRawFn)) {
                return preferred;
            }
            const floorMeta = baseFlags | 0;
            if (preferred !== floorMeta && canPlaceBlockAt(cfg.id, floorMeta, wx, wy, wz, getBlockIdFn, getRawFn)) {
                return floorMeta;
            }
            const ceilingMeta = baseFlags | 5;
            if (preferred !== ceilingMeta && canPlaceBlockAt(cfg.id, ceilingMeta, wx, wy, wz, getBlockIdFn, getRawFn)) {
                return ceilingMeta;
            }
            for (let m = 1; m <= 4; m++) {
                const wallMeta = baseFlags | m;
                if (wallMeta !== preferred && canPlaceBlockAt(cfg.id, wallMeta, wx, wy, wz, getBlockIdFn, getRawFn)) {
                    return wallMeta;
                }
            }
            return -1;
        }

        return preferred;
    },
    axis_log: (cfg, camDir, rawNormal) => {
        const ax = Math.abs(rawNormal.x);
        const ay = Math.abs(rawNormal.y);
        const az = Math.abs(rawNormal.z);
        if (ax > ay && ax > az) return 1;
        if (az > ay && az > ax) return 2;
        return 0;
    },
    facing_horizontal: (cfg, camDir) => {
        const base = (cfg.defaultState ?? 0) & ~3;
        if (Math.abs(camDir.x) > Math.abs(camDir.z)) {
            return base | (camDir.x > 0 ? 0 : 2);
        }
        return base | (camDir.z < 0 ? 1 : 3);
    },
    facing_6dir: (cfg, camDir) => {
        const ax = Math.abs(camDir.x);
        const ay = Math.abs(camDir.y);
        const az = Math.abs(camDir.z);
        let dirName = "north";
        if (ay > ax && ay > az) {
            dirName = camDir.y < 0 ? "up" : "down";
        } else if (ax > az) {
            dirName = camDir.x > 0 ? "west" : "east";
        } else {
            dirName = camDir.z > 0 ? "north" : "south";
        }
        return setBlockStateProp(cfg.id, cfg.defaultState ?? 0, "facing", dirName);
    },
    half_slab: (cfg, camDir, rawNormal, intersectPoint) => {
        return (_calcUpperHalfBit(rawNormal, intersectPoint) << 2);
    },
    slab: (cfg, camDir, rawNormal, intersectPoint) => {
        const isTop = _calcUpperHalfBit(rawNormal, intersectPoint) === 1;
        return setBlockStateProp(cfg.id, 0, "type", isTop ? "top" : "bottom");
    },
    directional_half: (cfg, camDir, rawNormal, intersectPoint) => {
        const lookX = -camDir.x;
        const lookZ = -camDir.z;
        let direction = 0;
        if (Math.abs(lookX) > Math.abs(lookZ)) {
            direction = (lookX > 0) ? 2 : 0;
        } else {
            direction = (lookZ > 0) ? 1 : 3;
        }
        return direction | (_calcUpperHalfBit(rawNormal, intersectPoint) << 2);
    }
};

export function registerPlacementRule(name, fn) {
    if (name && typeof fn === "function") PLACEMENT_STRATEGIES[name] = fn;
}

export function calculatePlacementMeta(
    blockId,
    camDir,
    rawNormal,
    intersectPoint,
    wx = null,
    wy = null,
    wz = null,
    getBlockIdFn = null,
    getRawFn = null
) {
    const cfg = blockConfigLookup[blockId & 0xFFF];
    if (!cfg) return 0;

    if (typeof cfg.calculatePlacementMeta === "function") {
        return cfg.calculatePlacementMeta(cfg, camDir, rawNormal, intersectPoint, wx, wy, wz, getBlockIdFn, getRawFn);
    }
    const strategy = PLACEMENT_STRATEGIES[cfg.placementRule] || PLACEMENT_STRATEGIES.default_state;
    return strategy(cfg, camDir, rawNormal, intersectPoint, wx, wy, wz, getBlockIdFn, getRawFn);
}

// Java Edition 準拠: 上面支持判定（フル不透明・グロウストーン・上付き/ダブルスラブ・上付き階段）
function hasFullTopSupport(wx, wy, wz, getBlockIdFn, getRawFn) {
    if (wy < 0 || wy >= 256) return false;
    if (typeof getRawFn === "function") {
        const raw = getRawFn(wx, wy, wz);
        const id = getRawBlockId(raw);
        if (id === BLOCK_TYPES.SKY) return false;
        if (BLOCK_TYPES.GLOWSTONE && id === BLOCK_TYPES.GLOWSTONE) return true;
        const cfg = blockConfigLookup[id];
        if (!cfg) return false;
        if (cfg.isOpaqueCube === true) return true;
        const state = getRawLocalState(raw);
        if (cfg.isSlab === true) {
            if (hasBlockStateProp(id, "type")) {
                return getBlockStateProp(id, state, "type") !== "bottom";
            }
            return ((state >> 2) & 1) !== 0;
        }
        if (cfg.isStairs === true && hasBlockStateProp(id, "half")) {
            return getBlockStateProp(id, state, "half") === "top";
        }
        return false;
    }
    const supportId = getBlockIdFn(wx, wy, wz) & 0xFFF;
    const supportCfg = blockConfigLookup[supportId];
    return !!(supportCfg && supportCfg.isOpaqueCube === true);
}

// Java Edition 準拠: 側面支持判定（フル不透明・ダブルスラブのみ）
function hasFullSideSupport(wx, wy, wz, getBlockIdFn, getRawFn) {
    if (wy < 0 || wy >= 256) return false;
    if (typeof getRawFn === "function") {
        const raw = getRawFn(wx, wy, wz);
        const id = getRawBlockId(raw);
        if (id === BLOCK_TYPES.SKY) return false;
        const cfg = blockConfigLookup[id];
        if (!cfg) return false;
        if (cfg.isOpaqueCube === true) return true;
        if (cfg.isSlab === true && hasBlockStateProp(id, "type")) {
            return getBlockStateProp(id, getRawLocalState(raw), "type") === "double";
        }
        return false;
    }
    const supportId = getBlockIdFn(wx, wy, wz) & 0xFFF;
    const supportCfg = blockConfigLookup[supportId];
    return !!(supportCfg && supportCfg.isOpaqueCube === true);
}

// Java Edition 準拠: 下面支持判定（フル不透明・グロウストーン・下付き/ダブルスラブ・下付き階段）
function hasFullBottomSupport(wx, wy, wz, getBlockIdFn, getRawFn) {
    if (wy < 0 || wy >= 256) return false;
    if (typeof getRawFn === "function") {
        const raw = getRawFn(wx, wy, wz);
        const id = getRawBlockId(raw);
        if (id === BLOCK_TYPES.SKY) return false;
        if (BLOCK_TYPES.GLOWSTONE && id === BLOCK_TYPES.GLOWSTONE) return true;
        const cfg = blockConfigLookup[id];
        if (!cfg) return false;
        if (cfg.isOpaqueCube === true) return true;
        const state = getRawLocalState(raw);
        if (cfg.isSlab === true) {
            if (hasBlockStateProp(id, "type")) {
                return getBlockStateProp(id, state, "type") !== "top";
            }
            return ((state >> 2) & 1) === 0;
        }
        if (cfg.isStairs === true && hasBlockStateProp(id, "half")) {
            return getBlockStateProp(id, state, "half") === "bottom";
        }
        return false;
    }
    const supportId = getBlockIdFn(wx, wy, wz) & 0xFFF;
    const supportCfg = blockConfigLookup[supportId];
    return !!(supportCfg && supportCfg.isOpaqueCube === true);
}

function hasVineSupport(wx, wy, wz, isCeiling, getBlockIdFn, getRawFn) {
    if (isCeiling ? hasFullBottomSupport(wx, wy, wz, getBlockIdFn, getRawFn) : hasFullSideSupport(wx, wy, wz, getBlockIdFn, getRawFn)) {
        return true;
    }
    if (wy < 0 || wy >= 256) return false;
    const id = (typeof getRawFn === "function")
        ? getRawBlockId(getRawFn(wx, wy, wz))
        : (getBlockIdFn(wx, wy, wz) & 0xFFF);
    const cfg = blockConfigLookup[id];
    return !!(cfg && cfg.geometryType === "leaves");
}

// Java Edition VineBlock 準拠: 各面の壁/葉/天井支持または真上ツタからの垂れ下がり継承を判定
export function getValidVineFaceMask(wx, wy, wz, meta, getBlockIdFn, getRawFn) {
    let validMask = 0;
    let aboveVineMask = 0;
    if (wy + 1 < 256 && BLOCK_TYPES.VINE && typeof getRawFn === "function") {
        const aboveRaw = getRawFn(wx, wy + 1, wz);
        if (getRawBlockId(aboveRaw) === BLOCK_TYPES.VINE) {
            aboveVineMask = getRawLocalState(aboveRaw) & 15;
        }
    }

    if ((meta & 1) !== 0 && (hasVineSupport(wx, wy, wz - 1, false, getBlockIdFn, getRawFn) || (aboveVineMask & 1) !== 0)) {
        validMask |= 1;
    }
    if ((meta & 2) !== 0 && (hasVineSupport(wx, wy, wz + 1, false, getBlockIdFn, getRawFn) || (aboveVineMask & 2) !== 0)) {
        validMask |= 2;
    }
    if ((meta & 4) !== 0 && (hasVineSupport(wx + 1, wy, wz, false, getBlockIdFn, getRawFn) || (aboveVineMask & 4) !== 0)) {
        validMask |= 4;
    }
    if ((meta & 8) !== 0 && (hasVineSupport(wx - 1, wy, wz, false, getBlockIdFn, getRawFn) || (aboveVineMask & 8) !== 0)) {
        validMask |= 8;
    }
    if ((meta & 16) !== 0 && hasVineSupport(wx, wy + 1, wz, true, getBlockIdFn, getRawFn)) {
        validMask |= 16;
    }
    return validMask;
}

// --- データ駆動・支持条件バリデータレジストリ ---
const SUPPORT_VALIDATORS = {
    none: () => true,
    wall_opaque: (cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) => {
        const dir = meta & 3;
        if (meta < 0 || dir > 3) return false;
        return hasFullSideSupport(
            wx + LADDER_SUPPORT_DX[dir], wy, wz + LADDER_SUPPORT_DZ[dir],
            getBlockIdFn, getRawFn
        );
    },
    mount_opaque: (cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) => {
        const mount = meta & 7;
        const maxMount = cfg.stateSchema?.mount?.values ? (cfg.stateSchema.mount.values.length - 1) : 4;
        if (meta < 0 || mount > maxMount || mount > 5) return false;
        const sx = wx + MOUNT_SUPPORT_DX[mount];
        const sy = wy + MOUNT_SUPPORT_DY[mount];
        const sz = wz + MOUNT_SUPPORT_DZ[mount];
        if (sy < 0 || sy >= 256) return false;
        if (mount === 0) {
            return hasFullTopSupport(sx, sy, sz, getBlockIdFn, getRawFn);
        }
        if (mount === 5) {
            return hasFullBottomSupport(sx, sy, sz, getBlockIdFn, getRawFn);
        }
        return hasFullSideSupport(sx, sy, sz, getBlockIdFn, getRawFn);
    },
    floor_opaque: (cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) => {
        if (wy <= 0) return false;
        return hasFullTopSupport(wx, wy - 1, wz, getBlockIdFn, getRawFn);
    },
    floor_non_liquid: (cfg, meta, wx, wy, wz, getBlockIdFn) => {
        if (wy <= 0) return false;
        const belowId = getBlockIdFn(wx, wy - 1, wz) & 0xFFF;
        if (belowId === BLOCK_TYPES.SKY) return false;
        const belowCfg = blockConfigLookup[belowId];
        return !!(belowCfg && belowCfg.geometryType !== "water");
    },
    soil_grass: (cfg, meta, wx, wy, wz, getBlockIdFn) => {
        if (wy <= 0) return false;
        const belowId = getBlockIdFn(wx, wy - 1, wz) & 0xFFF;
        return belowId === BLOCK_TYPES.GRASS || belowId === BLOCK_TYPES.DIRT;
    },
    soil_desert: (cfg, meta, wx, wy, wz, getBlockIdFn) => {
        if (wy <= 0) return false;
        const belowId = getBlockIdFn(wx, wy - 1, wz) & 0xFFF;
        return belowId === BLOCK_TYPES.SAND || belowId === BLOCK_TYPES.DIRT;
    },
    vine: (cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) => {
        if (meta <= 0) return false;
        return getValidVineFaceMask(wx, wy, wz, meta, getBlockIdFn, getRawFn) !== 0;
    }
};

export function registerSupportRule(name, fn) {
    if (name && typeof fn === "function") SUPPORT_VALIDATORS[name] = fn;
}

export function isSupportDependentBlock(blockId) {
    const cfg = blockConfigLookup[blockId & 0xFFF];
    if (!cfg) return false;
    return !!(cfg.supportRule && cfg.supportRule !== "none") || typeof cfg.canSurvive === "function";
}

export function canPlaceBlockAt(blockId, meta, wx, wy, wz, getBlockIdFn, getRawFn = null) {
    if (wy < 0 || wy >= 256) return false;
    const cfg = blockConfigLookup[blockId & 0xFFF];
    if (!cfg || blockId === BLOCK_TYPES.SKY) return false;

    if (typeof cfg.canSurvive === "function") {
        return !!cfg.canSurvive(cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn);
    }
    const validator = SUPPORT_VALIDATORS[cfg.supportRule || "none"];
    return validator ? validator(cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) : true;
}

// ── 共通デフォルト設定 ──
const defaultBlockConfig = {
    isOpaqueCube: true,
    itemdisplay: true,
    creativeTab: null,
    collision: true,
    geometryType: "cube",
    transparent: false,
    targetblock: true,
    screenFill: true,
    textures: {},
    customCollision: null,
    hardness: 1.0,
    Gamma: 1.0,
    lightLevel: 0,
    lightOpacity: 1,
    drop: null,
    cullAdjacentFaces: true,
    overwrite: false,
    previewType: "3D",
    previewOptions: { rotation: { x: 0, y: 0, z: 0 }, scale: 2.2 },
    fallbackTexture: "textures/blocks/missing_texture.png",
    defaultColor: 0xffffff,
    selectionSize: { x: 1, y: 1, z: 1 },
    selectionOffset: { x: 0.5, y: 0.5, z: 0.5 },

    properties: null,
    interactCycle: null,
    blockstateFolder: null,
    blockstateFile: null,
    modelFile: null,
    autoModelCollision: true,
    stateSchema: STATE_SCHEMAS.NONE,
    defaultState: null,
    previewState: null,
    previewTexture: null,
    itemIcon: null,
    selectionPreset: null,
    alphaCutout: null,
    stateVariants: null,
    resolveStateVisual: null,
    transformMask: null,
    placementRule: null,
    supportRule: null,
    shapeMode: null,
    autoSyncConnection: false,
    hasStateMaterials: false,

    redstoneConductive: null,
    redstoneConnectsWire: false,
    redstonePowerOutput: 0,
    redstoneDevice: false,
    redstoneRole: "none",

    pistonPushReaction: "normal",
    onPlace: null,
    onAfterPlace: null,
    onDestroy: null,
    onNeighborChange: null,
    onShapeUpdate: null,
    onBlockUpdate: null,
    onScheduledTick: null,
    onRandomTick: null,
    onRedstoneUpdate: null,
    onEntityStep: null,
    blockEntityType: null
};

let nextId = 0;

function compileBlockConfig(config) {
    const id = (config.id !== undefined) ? config.id : nextId++;
    if (id >= nextId) nextId = id + 1;

    const gType = config.geometryType ?? "cube";
    const isTransparent = config.transparent === true;
    const isFullCube = (gType === "cube") || config.isLog === true;
    const isSky = (id === 0 && config.geometryType === "none");
    const isOpaqueCube = (!isSky && !isTransparent && isFullCube);

    const stateSchema = resolveStateSchema(config);
    const transformMask = computeTransformMask(stateSchema, config.transformMask);
    const schemaDefault = getSchemaDefaultState(stateSchema);
    const defaultState = normalizeStateValue(stateSchema, config.defaultState, schemaDefault);
    const previewState = (config.previewState !== undefined && config.previewState !== null)
        ? normalizeStateValue(stateSchema, config.previewState, defaultState)
        : null;

    let onInteract = config.onInteract ?? null;
    if (!onInteract && typeof config.interactCycle === "string") {
        const cycleProp = config.interactCycle;
        onInteract = ({ blockId, state }) => cycleBlockStateProp(blockId, state, cycleProp);
    }

    let placementRule = config.placementRule;
    if (!placementRule) {
        if (config.isLadder) placementRule = "wall_ladder";
        else if (config.isLog) placementRule = "axis_log";
        else if (config.directional) placementRule = "directional_half";
        else if (config.isSlab) placementRule = "half_slab";
        else placementRule = "default_state";
    }

    let supportRule = config.supportRule;
    if (!supportRule) {
        if (config.isLadder) supportRule = "wall_opaque";
        else if (gType === "carpet") supportRule = "floor_non_liquid";
        else if (gType === "cross") {
            if (config.name === "mushroom_red" || config.name === "mushroom_brown") supportRule = "floor_opaque";
            else if (config.name === "deadbush") supportRule = "soil_desert";
            else supportRule = "soil_grass";
        } else {
            supportRule = "none";
        }
    }

    let shapeMode = config.shapeMode;
    if (!shapeMode) {
        if (gType === "fence") shapeMode = "connect_fence";
        else if (gType === "pane") shapeMode = "connect_pane";
        else if (gType === "wire") shapeMode = "connect_wire";
        else if (gType === "water") shapeMode = "liquid";
        else shapeMode = "static";
    }

    const autoSyncConnection = config.autoSyncConnection ?? (shapeMode === "connect_fence" || shapeMode === "connect_pane");
    const hasStateMaterials = config.hasStateMaterials ?? !!(config.stateVariants || config.resolveStateVisual);
    const redstoneConductive = (config.redstoneConductive !== undefined && config.redstoneConductive !== null)
        ? !!config.redstoneConductive
        : isOpaqueCube;

    const cfg = {
        ...defaultBlockConfig,
        ...config,
        id,
        isOpaqueCube,
        stateSchema,
        transformMask,
        defaultState,
        previewState,
        onInteract,
        placementRule,
        supportRule,
        shapeMode,
        autoSyncConnection,
        hasStateMaterials,
        redstoneConductive
    };

    compileAndRegisterBlockState(cfg);

    if (cfg.selectionSize && gType !== "cube" && gType !== "stairs" && gType !== "fence" && gType !== "pane") {
        const s = cfg.selectionSize;
        const o = cfg.selectionOffset || { x: 0.5, y: 0.5, z: 0.5 };
        cfg._selectionBoxes = Object.freeze([
            createBox(
                o.x - s.x * 0.5, o.y - s.y * 0.5, o.z - s.z * 0.5,
                o.x + s.x * 0.5, o.y + s.y * 0.5, o.z + s.z * 0.5
            )
        ]);
    }

    blockConfigLookup[id] = cfg;
    return cfg;
}

export function defineBlock(key, config, notify = false) {
    if (!key || BLOCK_CONFIG[key]) return BLOCK_CONFIG[key] || null;
    const cfg = compileBlockConfig(config);
    BLOCK_CONFIG[key] = cfg;
    BLOCK_TYPES[key] = cfg.id;
    ID_TO_KEY[cfg.id] = key;
    if (notify) {
        for (let i = 0; i < _blockRegisterListeners.length; i++) {
            _blockRegisterListeners[i](key, cfg);
        }
    }
    return cfg;
}

export function defineBlocks(defs) {
    const keys = Object.keys(defs);
    for (let i = 0; i < keys.length; i++) {
        defineBlock(keys[i], defs[keys[i]], false);
    }
}

export function registerCustomBlock(key, config) {
    return defineBlock(key, config, true);
}