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
   【ブロック登録レジストリ＆統一配置・面支持エンジン】(blocks/registry.js)
   - BLOCK_CONFIG / BLOCK_TYPES / ID_TO_KEY を一元管理
   - Java Edition SupportType (FULL / RIGID / CENTER) 準拠の面支持判定を一本化
   - どのモジュールからも isFaceSturdy / canSupportTop / canSupportSide / canSupportBottom を共通利用可能
   ====================================================== */

export const BLOCK_CONFIG = {};
export const BLOCK_TYPES = {};
const ID_TO_KEY = {};
export const blockConfigLookup = {};
const _blockRegisterListeners = [];

export const SUPPORT_TYPES = Object.freeze({
    FULL: "full",     // 面全体が隙間なく埋まっている（石・木材・ガラス・上付きスラブ上面・階段背面など）
    RIGID: "rigid",   // 縁を含めて剛性がある面（FULL ＋ ホッパー上面：レール・リピーター・コンパレーター等）
    CENTER: "center"  // 中央に支持柱がある面（FULL ＋ フェンス・板ガラス上面：松明・トーチ・感圧板等）
});

const WORLD_HEIGHT = 256;
const LADDER_SUPPORT_DX = [0, -1, 0, 1];
const LADDER_SUPPORT_DZ = [-1, 0, 1, 0];
const LADDER_SUPPORT_FACE = ['south', 'east', 'north', 'west'];
const MOUNT_SUPPORT_FACE = [null, 'east', 'west', 'south', 'north', null];

// ======================================================
// 1. レジストリ基本 API
// ======================================================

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

// ======================================================
// 2. 統一面支持判定エンジン（Single Source of Truth）
// ======================================================

/**
 * ガラス・氷・モブスポナー等の「透過フルキューブ」判定
 * （葉・チェスト・サボテン・フェンス・階段・スラブ・ドア等は除外）
 */
function isTransparentFullCube(cfg) {
    if (!cfg || cfg.collision === false) return false;
    if (cfg.isOpaqueCube === true) return false;
    if (cfg.blockstateFolder) return false;
    if (cfg.geometryType && cfg.geometryType !== "cube") return false;
    if (cfg.isSlab === true || cfg.isStairs === true || cfg.isSnowLayer === true) return false;
    if (cfg.redstoneRole === "piston" || cfg.redstoneRole === "door" || cfg.redstoneRole === "trapdoor") return false;
    return true;
}

const _readBlockOut = { id: 0, meta: 0, hasMeta: false };

function readBlockIdAndMeta(wx, wy, wz, getBlockIdFn, getRawFn) {
    if (wy < 0 || wy >= WORLD_HEIGHT) return false;
    if (typeof getRawFn === "function") {
        const raw = getRawFn(wx, wy, wz);
        if (raw <= 0) return false;
        _readBlockOut.id = getRawBlockId(raw);
        _readBlockOut.meta = getRawLocalState(raw);
        _readBlockOut.hasMeta = true;
        return true;
    }
    if (typeof getBlockIdFn === "function") {
        const id = getBlockIdFn(wx, wy, wz) & 0xFFF;
        if (id <= 0) return false;
        _readBlockOut.id = id;
        _readBlockOut.meta = 0;
        _readBlockOut.hasMeta = false;
        return true;
    }
    return false;
}

/**
 * 指定ブロック (id, meta) の指定面が、指定 SupportType (FULL / RIGID / CENTER) を満たすか判定する純粋関数
 * @param {object} cfg
 * @param {number} meta
 * @param {boolean} hasMeta
 * @param {'up'|'down'|'north'|'south'|'east'|'west'} face - 支える側の面（例: 下ブロックの上面なら 'up'）
 * @param {'full'|'rigid'|'center'} supportType
 * @param {boolean} allowTransparentCube
 */
function evaluateBlockFaceSturdy(cfg, meta, hasMeta, face, supportType, allowTransparentCube) {
    if (!cfg || cfg.id === BLOCK_TYPES.SKY) return false;

    // 1. ブロック定義側のカスタム判定フックがあれば最優先（将来の特殊形状はここだけで拡張可能）
    if (typeof cfg.isFaceSturdy === "function") {
        return !!cfg.isFaceSturdy(cfg, meta, face, supportType, { hasMeta, allowTransparentCube });
    }

    // 2. 宣言的プロファイル指定 (supportProfile: "none" | "full" | "rigid_top" | "center_top")
    if (cfg.supportProfile === "none") return false;
    if (cfg.supportProfile === "full") return true;
    if (cfg.supportProfile === "rigid_top") {
        return face === "up" && supportType === SUPPORT_TYPES.RIGID;
    }
    if (cfg.supportProfile === "center_top") {
        return face === "up" && supportType === SUPPORT_TYPES.CENTER;
    }

    // 3. 基本フルブロック判定（不透明フルブロック / グロウストーン / 透過フルキューブ）
    if (cfg.isOpaqueCube === true) return true;
    if (BLOCK_TYPES.GLOWSTONE && cfg.id === BLOCK_TYPES.GLOWSTONE) return true;
    if (allowTransparentCube && isTransparentFullCube(cfg)) return true;

    // 4. 非フルブロックの特殊支持（ホッパー上面 = RIGID、フェンス・板ガラス上面 = CENTER）
    if (face === "up") {
        if (supportType === SUPPORT_TYPES.RIGID && cfg.geometryType === "hopper") {
            return true;
        }
        if (supportType === SUPPORT_TYPES.CENTER && (cfg.geometryType === "fence" || cfg.geometryType === "pane")) {
            return true;
        }
    }

    // 以下は BlockState (meta) に依存する形状判定（全面 FULL として RIGID/CENTER も包含）
    if (!hasMeta) return false;
    const id = cfg.id;

    // 5. スラブ（double: 全面 / top: 上面 / bottom: 下面）
    if (cfg.isSlab === true) {
        let slabType = "bottom";
        if (hasBlockStateProp(id, "type")) {
            slabType = getBlockStateProp(id, meta, "type");
        } else {
            slabType = ((meta >> 2) & 1) !== 0 ? "top" : "bottom";
        }
        if (slabType === "double") return true;
        if (face === "up") return slabType === "top";
        if (face === "down") return slabType === "bottom";
        return false;
    }

    // 6. 階段（half=top で上面、half=bottom で下面、facing 一致かつ外角以外で側面）
    if (cfg.isStairs === true) {
        if (face === "up" && hasBlockStateProp(id, "half")) {
            return getBlockStateProp(id, meta, "half") === "top";
        }
        if (face === "down" && hasBlockStateProp(id, "half")) {
            return getBlockStateProp(id, meta, "half") === "bottom";
        }
        if (face !== "up" && face !== "down" && hasBlockStateProp(id, "facing")) {
            if (getBlockStateProp(id, meta, "facing") === face) {
                const shape = hasBlockStateProp(id, "shape") ? getBlockStateProp(id, meta, "shape") : "straight";
                return shape !== "outer_left" && shape !== "outer_right";
            }
        }
        return false;
    }

    // 7. 閉じているトラップドア（half=top で上面 / half=bottom で下面）
    if (cfg.redstoneRole === "trapdoor" && hasBlockStateProp(id, "half") && hasBlockStateProp(id, "open")) {
        if (getBlockStateProp(id, meta, "open")) return false;
        const half = getBlockStateProp(id, meta, "half");
        if (face === "up") return half === "top";
        if (face === "down") return half === "bottom";
        return false;
    }

    // 8. 8段積もった雪の層（全面 FULL）
    if (cfg.isSnowLayer === true && hasBlockStateProp(id, "layers")) {
        return (getBlockStateProp(id, meta, "layers") | 0) >= 8;
    }

    // 9. ピストン本体・ピストンヘッド
    if (cfg.redstoneRole === "piston") {
        if (BLOCK_TYPES.PISTON_HEAD && id === BLOCK_TYPES.PISTON_HEAD) {
            return hasBlockStateProp(id, "facing") && getBlockStateProp(id, meta, "facing") === face;
        }
        if (hasBlockStateProp(id, "extended")) {
            if (!getBlockStateProp(id, meta, "extended")) return true;
            return hasBlockStateProp(id, "facing") && getBlockStateProp(id, meta, "facing") !== face;
        }
    }

    return false;
}

/**
 * ワールド座標 (wx, wy, wz) のブロックの指定面が支持可能か判定する統一 API
 * @param {number} wx
 * @param {number} wy
 * @param {number} wz
 * @param {'up'|'down'|'north'|'south'|'east'|'west'} face
 * @param {'full'|'rigid'|'center'} [supportType='full']
 * @param {Function} getBlockIdFn
 * @param {Function|null} [getRawFn=null]
 * @param {{ allowTransparentCube?: boolean }} [options=null]
 */
function _isFaceSturdyDirect(wx, wy, wz, face, supportType, getBlockIdFn, getRawFn, allowTransparent = true) {
    if (!readBlockIdAndMeta(wx, wy, wz, getBlockIdFn, getRawFn)) return false;
    const id = _readBlockOut.id;
    const meta = _readBlockOut.meta;
    const hasMeta = _readBlockOut.hasMeta;
    const cfg = blockConfigLookup[id];
    if (!cfg) return false;
    return evaluateBlockFaceSturdy(cfg, meta, hasMeta, face, supportType, allowTransparent);
}

export function isFaceSturdy(
    wx,
    wy,
    wz,
    face,
    supportType = SUPPORT_TYPES.FULL,
    getBlockIdFn = null,
    getRawFn = null,
    options = null
) {
    const allowTransparent = (options && typeof options.allowTransparentCube === "boolean")
        ? options.allowTransparentCube
        : true;
    return _isFaceSturdyDirect(wx, wy, wz, face, supportType, getBlockIdFn, getRawFn, allowTransparent);
}

// 他モジュール（redstone_mechanisms.js / natural.js / doors.js / redstone_engine.js 等）向けショートカット API
export function canSupportTop(wx, wy, wz, supportType = SUPPORT_TYPES.FULL, getBlockIdFn = null, getRawFn = null, options = null) {
    return isFaceSturdy(wx, wy, wz, "up", supportType, getBlockIdFn, getRawFn, options);
}

export function canSupportBottom(wx, wy, wz, supportType = SUPPORT_TYPES.FULL, getBlockIdFn = null, getRawFn = null, options = null) {
    return isFaceSturdy(wx, wy, wz, "down", supportType, getBlockIdFn, getRawFn, options);
}

export function canSupportSide(wx, wy, wz, face, supportType = SUPPORT_TYPES.FULL, getBlockIdFn = null, getRawFn = null, options = null) {
    return isFaceSturdy(wx, wy, wz, face, supportType, getBlockIdFn, getRawFn, options);
}

// 既存互換ヘルパー（オプションオブジェクト生成なしで直渡し）
export function hasFullTopSupport(wx, wy, wz, getBlockIdFn, getRawFn, allowTransparentCube = true) {
    return _isFaceSturdyDirect(wx, wy, wz, "up", SUPPORT_TYPES.FULL, getBlockIdFn, getRawFn, allowTransparentCube);
}

export function hasRigidTopSupport(wx, wy, wz, getBlockIdFn, getRawFn, allowTransparentCube = true) {
    return _isFaceSturdyDirect(wx, wy, wz, "up", SUPPORT_TYPES.RIGID, getBlockIdFn, getRawFn, allowTransparentCube);
}

export function hasCenterTopSupport(wx, wy, wz, getBlockIdFn, getRawFn, allowTransparentCube = true) {
    return _isFaceSturdyDirect(wx, wy, wz, "up", SUPPORT_TYPES.CENTER, getBlockIdFn, getRawFn, allowTransparentCube);
}

export function hasFullSideSupport(wx, wy, wz, getBlockIdFn, getRawFn, sideDir = null, allowTransparentCube = true) {
    return _isFaceSturdyDirect(wx, wy, wz, sideDir || "north", SUPPORT_TYPES.FULL, getBlockIdFn, getRawFn, allowTransparentCube);
}

export function hasFullBottomSupport(wx, wy, wz, getBlockIdFn, getRawFn, allowTransparentCube = true) {
    return _isFaceSturdyDirect(wx, wy, wz, "down", SUPPORT_TYPES.FULL, getBlockIdFn, getRawFn, allowTransparentCube);
}

// ======================================================
// 3. ツタ支持ヘルパー（Java Edition VineBlock 準拠）
// ======================================================

function hasVineFaceSupport(wx, wy, wz, face, getBlockIdFn, getRawFn) {
    if (!readBlockIdAndMeta(wx, wy, wz, getBlockIdFn, getRawFn)) return false;
    const id = _readBlockOut.id;
    const meta = _readBlockOut.meta;
    const hasMeta = _readBlockOut.hasMeta;
    const cfg = blockConfigLookup[id];
    if (!cfg) return false;
    if (cfg.geometryType === "leaves") return true;
    return evaluateBlockFaceSturdy(cfg, meta, hasMeta, face, SUPPORT_TYPES.FULL, false);
}

export function getValidVineFaceMask(wx, wy, wz, meta, getBlockIdFn, getRawFn) {
    let validMask = 0;
    let aboveVineMask = 0;
    if (wy + 1 < WORLD_HEIGHT && BLOCK_TYPES.VINE && typeof getRawFn === "function") {
        const aboveRaw = getRawFn(wx, wy + 1, wz);
        if (aboveRaw > 0 && getRawBlockId(aboveRaw) === BLOCK_TYPES.VINE) {
            aboveVineMask = getRawLocalState(aboveRaw) & 15;
        }
    }

    if ((meta & 1) !== 0 && (hasVineFaceSupport(wx, wy, wz - 1, "south", getBlockIdFn, getRawFn) || (aboveVineMask & 1) !== 0)) {
        validMask |= 1;
    }
    if ((meta & 2) !== 0 && (hasVineFaceSupport(wx, wy, wz + 1, "north", getBlockIdFn, getRawFn) || (aboveVineMask & 2) !== 0)) {
        validMask |= 2;
    }
    if ((meta & 4) !== 0 && (hasVineFaceSupport(wx + 1, wy, wz, "west", getBlockIdFn, getRawFn) || (aboveVineMask & 4) !== 0)) {
        validMask |= 4;
    }
    if ((meta & 8) !== 0 && (hasVineFaceSupport(wx - 1, wy, wz, "east", getBlockIdFn, getRawFn) || (aboveVineMask & 8) !== 0)) {
        validMask |= 8;
    }
    if ((meta & 16) !== 0 && hasVineFaceSupport(wx, wy + 1, wz, "down", getBlockIdFn, getRawFn)) {
        validMask |= 16;
    }
    return validMask;
}

// ======================================================
// 4. 配置メタ計算ストラテジーレジストリ
// ======================================================

function _calcUpperHalfBit(rawNormal, intersectPoint) {
    if (rawNormal.y < -0.5) return 1;
    if (Math.abs(rawNormal.y) < 0.5) {
        let fractionY = intersectPoint.y - Math.floor(intersectPoint.y);
        if (fractionY < 0) fractionY += 1;
        if (fractionY > 0.49999) return 1;
    }
    return 0;
}

function resolveMountPlacement(cfg, rawNormal, allowCeiling, wx, wy, wz, getBlockIdFn, getRawFn) {
    const baseFlags = (cfg.defaultState ?? 0) & ~7;
    let preferred = -1;
    if (rawNormal.y > 0.5) preferred = baseFlags | 0;                      // floor
    else if (allowCeiling && rawNormal.y < -0.5) preferred = baseFlags | 5; // ceiling
    else if (rawNormal.x > 0.5) preferred = baseFlags | 1;                 // east
    else if (rawNormal.x < -0.5) preferred = baseFlags | 2;                // west
    else if (rawNormal.z > 0.5) preferred = baseFlags | 3;                 // south
    else if (rawNormal.z < -0.5) preferred = baseFlags | 4;                // north

    if (wx === null || wy === null || wz === null || typeof getBlockIdFn !== "function") {
        return preferred;
    }

    if (preferred >= 0 && canPlaceBlockAt(cfg.id, preferred, wx, wy, wz, getBlockIdFn, getRawFn)) {
        return preferred;
    }

    const candidates = allowCeiling ? [0, 5, 1, 2, 3, 4] : [0, 1, 2, 3, 4];
    for (let i = 0; i < candidates.length; i++) {
        const candMeta = baseFlags | candidates[i];
        if (candMeta !== preferred && canPlaceBlockAt(cfg.id, candMeta, wx, wy, wz, getBlockIdFn, getRawFn)) {
            return candMeta;
        }
    }
    return -1;
}

const PLACEMENT_STRATEGIES = {
    default_state: (cfg) => (cfg.defaultState ?? 0) & (cfg.stateMask ?? 0xFFF),

    wall_ladder: (cfg, camDir, rawNormal, intersectPoint, wx = null, wy = null, wz = null, getBlockIdFn = null, getRawFn = null) => {
        let preferred = -1;
        if (Math.abs(rawNormal.y) <= 0.5) {
            if (rawNormal.z > 0.5) preferred = 0;       // 北壁 (-Z)
            else if (rawNormal.z < -0.5) preferred = 2; // 南壁 (+Z)
            else if (rawNormal.x > 0.5) preferred = 1;  // 西壁 (-X)
            else if (rawNormal.x < -0.5) preferred = 3; // 東壁 (+X)
        }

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

    vine: (cfg, camDir, rawNormal, intersectPoint, wx = null, wy = null, wz = null, getBlockIdFn = null, getRawFn = null) => {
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

    mount_floor_or_wall: (cfg, camDir, rawNormal, intersectPoint, wx = null, wy = null, wz = null, getBlockIdFn = null, getRawFn = null) =>
        resolveMountPlacement(cfg, rawNormal, false, wx, wy, wz, getBlockIdFn, getRawFn),

    mount_floor_wall_or_ceiling: (cfg, camDir, rawNormal, intersectPoint, wx = null, wy = null, wz = null, getBlockIdFn = null, getRawFn = null) =>
        resolveMountPlacement(cfg, rawNormal, true, wx, wy, wz, getBlockIdFn, getRawFn),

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

    half_slab: (cfg, camDir, rawNormal, intersectPoint) =>
        (_calcUpperHalfBit(rawNormal, intersectPoint) << 2),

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

// ======================================================
// 5. 支持条件バリデータレジストリ（全ルールが isFaceSturdy を参照）
// ======================================================

const SUPPORT_VALIDATORS = {
    none: () => true,

    wall_opaque: (cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) => {
        const dir = meta & 3;
        if (meta < 0 || dir > 3) return false;
        return _isFaceSturdyDirect(
            wx + LADDER_SUPPORT_DX[dir], wy, wz + LADDER_SUPPORT_DZ[dir],
            LADDER_SUPPORT_FACE[dir],
            SUPPORT_TYPES.FULL,
            getBlockIdFn,
            getRawFn,
            false
        );
    },

    mount_opaque: (cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) => {
        const mount = meta & 7;
        const maxMount = cfg.stateSchema?.mount?.values ? (cfg.stateSchema.mount.values.length - 1) : 4;
        if (meta < 0 || mount > maxMount || mount > 5) return false;

        const sx = wx + MOUNT_SUPPORT_DX[mount];
        const sy = wy + MOUNT_SUPPORT_DY[mount];
        const sz = wz + MOUNT_SUPPORT_DZ[mount];
        if (sy < 0 || sy >= WORLD_HEIGHT) return false;

        const allowTrans = cfg.mountAllowTransparent !== false;
        if (mount === 0) {
            const topType = cfg.mountSupportType ||
                ((cfg.geometryType === "torch" || cfg.geometryType === "redstone_torch")
                    ? SUPPORT_TYPES.CENTER
                    : SUPPORT_TYPES.FULL);
            return _isFaceSturdyDirect(sx, sy, sz, "up", topType, getBlockIdFn, getRawFn, allowTrans);
        }
        if (mount === 5) {
            return _isFaceSturdyDirect(sx, sy, sz, "down", SUPPORT_TYPES.FULL, getBlockIdFn, getRawFn, allowTrans);
        }
        return _isFaceSturdyDirect(sx, sy, sz, MOUNT_SUPPORT_FACE[mount], SUPPORT_TYPES.FULL, getBlockIdFn, getRawFn, allowTrans);
    },

    floor_full: (cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) => {
        if (wy <= 0) return false;
        return _isFaceSturdyDirect(wx, wy - 1, wz, "up", SUPPORT_TYPES.FULL, getBlockIdFn, getRawFn, cfg.floorAllowTransparent !== false);
    },

    floor_rigid: (cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) => {
        if (wy <= 0) return false;
        return _isFaceSturdyDirect(wx, wy - 1, wz, "up", SUPPORT_TYPES.RIGID, getBlockIdFn, getRawFn, cfg.floorAllowTransparent !== false);
    },

    floor_center: (cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) => {
        if (wy <= 0) return false;
        return _isFaceSturdyDirect(wx, wy - 1, wz, "up", SUPPORT_TYPES.CENTER, getBlockIdFn, getRawFn, cfg.floorAllowTransparent !== false);
    },

    floor_opaque: (cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) => {
        if (wy <= 0) return false;
        if (cfg.floorSupportType) {
            return _isFaceSturdyDirect(wx, wy - 1, wz, "up", cfg.floorSupportType, getBlockIdFn, getRawFn, cfg.floorAllowTransparent !== false);
        }
        if (cfg.geometryType === "cross") {
            return _isFaceSturdyDirect(wx, wy - 1, wz, "up", SUPPORT_TYPES.FULL, getBlockIdFn, getRawFn, false);
        }
        if (cfg.redstoneRole === "pressure_plate") {
            return _isFaceSturdyDirect(wx, wy - 1, wz, "up", SUPPORT_TYPES.RIGID, getBlockIdFn, getRawFn, true) ||
                _isFaceSturdyDirect(wx, wy - 1, wz, "up", SUPPORT_TYPES.CENTER, getBlockIdFn, getRawFn, true);
        }
        return _isFaceSturdyDirect(wx, wy - 1, wz, "up", SUPPORT_TYPES.RIGID, getBlockIdFn, getRawFn, true);
    },

    floor_redstone_wire: (cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) => {
        if (wy <= 0) return false;
        return _isFaceSturdyDirect(wx, wy - 1, wz, "up", SUPPORT_TYPES.RIGID, getBlockIdFn, getRawFn, true);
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
    if (wy < 0 || wy >= WORLD_HEIGHT) return false;
    const cfg = blockConfigLookup[blockId & 0xFFF];
    if (!cfg || blockId === BLOCK_TYPES.SKY) return false;

    if (typeof cfg.canSurvive === "function") {
        return !!cfg.canSurvive(cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn);
    }
    const validator = SUPPORT_VALIDATORS[cfg.supportRule || "none"];
    return validator ? validator(cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) : true;
}

// ======================================================
// 6. ブロック定義コンパイル＆登録
// ======================================================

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
    supportProfile: null,
    isFaceSturdy: null,
    floorSupportType: null,
    mountSupportType: null,
    floorAllowTransparent: true,
    mountAllowTransparent: true,
    shapeMode: null,
    autoSyncConnection: false,
    hasStateMaterials: false,

    redstoneConductive: null,
    redstoneConnectsWire: false,
    redstonePowerOutput: 0,
    redstoneDevice: false,
    redstoneRole: "none",

    pistonPushReaction: null,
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
    const isFullCube = (gType === "cube") || config.isLog === true || config.isFullCube === true;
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
        else if (gType === "torch" || gType === "redstone_torch" || gType === "lever") supportRule = "mount_opaque";
        else if (gType === "wire") supportRule = "floor_redstone_wire";
        else if (gType === "repeater" || gType === "comparator") supportRule = "floor_rigid";
        else if (gType === "vine") supportRule = "vine";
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

    // 登録時にピストン挙動 ("normal" | "destroy" | "block") を1回だけ確定し、ランタイム重複判定を削減
    let pistonPushReaction = config.pistonPushReaction ?? null;
    if (!pistonPushReaction) {
        if (config.blockEntityType || (config.hardness !== undefined && config.hardness < 0)) {
            pistonPushReaction = "block";
        } else if (
            config.overwrite === true ||
            gType === "water" ||
            (supportRule && supportRule !== "none") ||
            typeof config.canSurvive === "function"
        ) {
            pistonPushReaction = "destroy";
        } else {
            pistonPushReaction = "normal";
        }
    }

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
        redstoneConductive,
        pistonPushReaction
    };

    compileAndRegisterBlockState(cfg);

    if (cfg.selectionSize && gType !== "cube" && gType !== "stairs" && gType !== "slab" && gType !== "fence" && gType !== "pane") {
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