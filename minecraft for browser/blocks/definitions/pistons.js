"use strict";
import {
    getBlockStateProp,
    setBlockStateProp,
    getTransformMeta,
    getRawBlockId,
    getRawLocalState,
    packRawBlock
} from '../../blockstate.js';
import {
    createBox,
    getCollisionBoxesReadOnly,
    applyRotationToCollisionBox
} from '../collision.js';
import {
    BLOCK_TYPES,
    defineBlocks,
    getBlockConfiguration
} from '../registry.js';
import { encodeWorldBlockKey } from '../../world/tick_scheduler.js';
import { WORLD_HEIGHT } from './shared.js';

export const PISTON_FACINGS = ['north', 'east', 'south', 'west', 'up', 'down'];
export const PISTON_DX = [0, 1, 0, -1, 0, 0];
export const PISTON_DY = [0, 0, 0, 0, 1, -1];
export const PISTON_DZ = [-1, 0, 1, 0, 0, 0];
// Java Edition EnumFacing.values() 順: DOWN, UP, NORTH, SOUTH, WEST, EAST
const BRANCH_DX = [0, 0, 0, 0, -1, 1];
const BRANCH_DY = [-1, 1, 0, 0, 0, 0];
const BRANCH_DZ = [0, 0, -1, 1, 0, 0];

const MAX_PUSH_BLOCKS = 12;
const PISTON_MOVE_TICKS = 2;
const MAX_BLOCK_EVENTS_PER_TICK = 65536;
const SILENT_WRITE = Object.freeze({ notifyNC: false, notifyPP: false, notifyRedstone: false, notifyFluid: false });
const ACTION_EXTEND = 0;
const ACTION_CONTRACT = 1;
const ACTION_DROP = 2;

let _deps = {
    getRaw: null,
    setBlock: null,
    notifyBlock: null,
    getEngine: null,
    getCurrentTick: null,
    isHandlingScheduledTicks: null,
    canActivateChunk: null,
    onBreakBlock: null,
    onMoveEntities: null,
    idToKey: null,
    keyToId: null
};

function isPistonAreaReady(x, z) {
    if (typeof _deps.canActivateChunk === "function") {
        return !!_deps.canActivateChunk((x | 0) >> 4, (z | 0) >> 4);
    }
    return true;
}

const _movingBlocks = new Map();
const _pendingBlockEvents = [];
const _pendingEventKeys = new Set();
const _pendingContractKeys = new Set();
const _deferredEventsBuf = [];
const _dueMovingKeysBuf = [];
const _resToMoveSet = new Set();
const _resToDestroySet = new Set();
const _reorderTmp = [];
const _applyDestKeySet = new Set();
const _applyDestroyedKeySet = new Set();
let _pistonAnimatorCallback = null;

export function registerPistonAnimator(fn) {
    _pistonAnimatorCallback = (typeof fn === "function") ? fn : null;
}

function pistonCoordKey(x, y, z) {
    return encodeWorldBlockKey(x | 0, y | 0, z | 0);
}

// 48bit 座標キー + 5bit (action:2bit, facingIdx:3bit) = 53bit 安全整数キー（文字列割り当てゼロ）
function encodePistonEventKey(x, y, z, action, facingIdx) {
    return pistonCoordKey(x, y, z) * 32 + (((action & 3) << 3) | (facingIdx & 7));
}

function isPistonId(id) {
    return id === BLOCK_TYPES.PISTON || id === BLOCK_TYPES.STICKY_PISTON;
}

function isCoordInTransit(wx, wy, wz) {
    return _movingBlocks.size > 0 && _movingBlocks.has(pistonCoordKey(wx, wy, wz));
}

function isCoordMovingBlock(wx, wy, wz) {
    if (_movingBlocks.size === 0) return false;
    const mb = _movingBlocks.get(pistonCoordKey(wx, wy, wz));
    return !!(mb && !mb.finished && !mb.isSourcePiston);
}

const _mbRotBox = createBox(0, 0, 0, 1, 1, 1);
const _mbBoundsOut = { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 };
const MB_COLL_EPS = 1e-6;

function isFastFullCubeMoving(cfg) {
    const gType = cfg.geometryType;
    return !gType || gType === "cube" || gType === "leaves" || (cfg.isFullCube === true && !cfg.customCollision);
}

function computeMovingBlockBounds(mb, out) {
    const id = getRawBlockId(mb.movedRaw);
    const cfg = getBlockConfiguration(id);
    if (!cfg || cfg.collision === false) return false;

    const shift = mb.progress - 1.0;
    const ox = mb.x + mb.dx * shift;
    const oy = mb.y + mb.dy * shift;
    const oz = mb.z + mb.dz * shift;

    if (isFastFullCubeMoving(cfg)) {
        out.minX = ox; out.minY = oy; out.minZ = oz;
        out.maxX = ox + 1.0; out.maxY = oy + 1.0; out.maxZ = oz + 1.0;
        return true;
    }

    const meta = getRawLocalState(mb.movedRaw);
    const relBoxes = getCollisionBoxesReadOnly(cfg.geometryType, meta);
    if (!relBoxes || relBoxes.length === 0) return false;
    const tMeta = getTransformMeta(id, meta);

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < relBoxes.length; i++) {
        let src = relBoxes[i];
        if (tMeta !== 0) {
            applyRotationToCollisionBox(src, tMeta, _mbRotBox);
            src = _mbRotBox;
        }
        const bx0 = mb.isHead ? Math.max(0, src.min.x) : src.min.x;
        const by0 = mb.isHead ? Math.max(0, src.min.y) : src.min.y;
        const bz0 = mb.isHead ? Math.max(0, src.min.z) : src.min.z;
        const bx1 = mb.isHead ? Math.min(1, src.max.x) : src.max.x;
        const by1 = mb.isHead ? Math.min(1, src.max.y) : src.max.y;
        const bz1 = mb.isHead ? Math.min(1, src.max.z) : src.max.z;
        if (bx0 < minX) minX = bx0;
        if (by0 < minY) minY = by0;
        if (bz0 < minZ) minZ = bz0;
        if (bx1 > maxX) maxX = bx1;
        if (by1 > maxY) maxY = by1;
        if (bz1 > maxZ) maxZ = bz1;
    }
    if (minX >= maxX || minY >= maxY || minZ >= maxZ) return false;
    out.minX = ox + minX; out.minY = oy + minY; out.minZ = oz + minZ;
    out.maxX = ox + maxX; out.maxY = oy + maxY; out.maxZ = oz + maxZ;
    return true;
}

function collectMovingCollisionBoxes(
    sMinX, sMinY, sMinZ, sMaxX, sMaxY, sMaxZ,
    outBuf, startCount, maxCount,
    ignoreX = 0x7FFFFFFF, ignoreY = 0x7FFFFFFF, ignoreZ = 0x7FFFFFFF
) {
    if (_movingBlocks.size === 0 || startCount >= maxCount) return startCount;
    let count = startCount;
    let ptr = count * 6;

    for (const mb of _movingBlocks.values()) {
        if (mb.finished || mb.isSourcePiston) continue;
        if (mb.x === ignoreX && mb.y === ignoreY && mb.z === ignoreZ) continue;

        const id = getRawBlockId(mb.movedRaw);
        const cfg = getBlockConfiguration(id);
        if (!cfg || cfg.collision === false) continue;

        const shift = mb.progress - 1.0;
        const ox = mb.x + mb.dx * shift;
        const oy = mb.y + mb.dy * shift;
        const oz = mb.z + mb.dz * shift;

        if (ox + 1.0 <= sMinX || ox >= sMaxX || oy + 1.5 <= sMinY || oy >= sMaxY || oz + 1.0 <= sMinZ || oz >= sMaxZ) {
            continue;
        }

        if (isFastFullCubeMoving(cfg)) {
            if (oy + 1.0 <= sMinY) continue;
            if (count >= maxCount) return count;
            outBuf[ptr] = ox;
            outBuf[ptr + 1] = oy;
            outBuf[ptr + 2] = oz;
            outBuf[ptr + 3] = ox + 1.0;
            outBuf[ptr + 4] = oy + 1.0;
            outBuf[ptr + 5] = oz + 1.0;
            ptr += 6;
            count++;
            continue;
        }

        const meta = getRawLocalState(mb.movedRaw);
        const relBoxes = getCollisionBoxesReadOnly(cfg.geometryType, meta);
        const tMeta = getTransformMeta(id, meta);
        for (let i = 0, len = relBoxes.length; i < len; i++) {
            if (count >= maxCount) return count;
            let src = relBoxes[i];
            if (tMeta !== 0) {
                applyRotationToCollisionBox(src, tMeta, _mbRotBox);
                src = _mbRotBox;
            }
            const bMinX = ox + (mb.isHead ? Math.max(0, src.min.x) : src.min.x);
            const bMinY = oy + (mb.isHead ? Math.max(0, src.min.y) : src.min.y);
            const bMinZ = oz + (mb.isHead ? Math.max(0, src.min.z) : src.min.z);
            const bMaxX = ox + (mb.isHead ? Math.min(1, src.max.x) : src.max.x);
            const bMaxY = oy + (mb.isHead ? Math.min(1, src.max.y) : src.max.y);
            const bMaxZ = oz + (mb.isHead ? Math.min(1, src.max.z) : src.max.z);
            if (bMaxX <= sMinX || bMinX >= sMaxX || bMaxY <= sMinY || bMinY >= sMaxY || bMaxZ <= sMinZ || bMinZ >= sMaxZ) {
                continue;
            }
            outBuf[ptr] = bMinX;
            outBuf[ptr + 1] = bMinY;
            outBuf[ptr + 2] = bMinZ;
            outBuf[ptr + 3] = bMaxX;
            outBuf[ptr + 4] = bMaxY;
            outBuf[ptr + 5] = bMaxZ;
            ptr += 6;
            count++;
        }
    }
    return count;
}

function intersectsMovingBlockAABB(aabb) {
    if (_movingBlocks.size === 0) return false;
    const aMinX = aabb.min.x, aMinY = aabb.min.y, aMinZ = aabb.min.z;
    const aMaxX = aabb.max.x, aMaxY = aabb.max.y, aMaxZ = aabb.max.z;

    for (const mb of _movingBlocks.values()) {
        if (mb.finished || mb.isSourcePiston) continue;
        const id = getRawBlockId(mb.movedRaw);
        const cfg = getBlockConfiguration(id);
        if (!cfg || cfg.collision === false) continue;

        const shift = mb.progress - 1.0;
        const ox = mb.x + mb.dx * shift;
        const oy = mb.y + mb.dy * shift;
        const oz = mb.z + mb.dz * shift;

        if (
            aMaxX <= ox + MB_COLL_EPS || aMinX >= ox + 1.0 - MB_COLL_EPS ||
            aMaxY <= oy + MB_COLL_EPS || aMinY >= oy + 1.5 - MB_COLL_EPS ||
            aMaxZ <= oz + MB_COLL_EPS || aMinZ >= oz + 1.0 - MB_COLL_EPS
        ) {
            continue;
        }

        if (isFastFullCubeMoving(cfg)) {
            if (aMinY < oy + 1.0 - MB_COLL_EPS) return true;
            continue;
        }

        const meta = getRawLocalState(mb.movedRaw);
        const relBoxes = getCollisionBoxesReadOnly(cfg.geometryType, meta);
        const tMeta = getTransformMeta(id, meta);
        for (let i = 0, len = relBoxes.length; i < len; i++) {
            let src = relBoxes[i];
            if (tMeta !== 0) {
                applyRotationToCollisionBox(src, tMeta, _mbRotBox);
                src = _mbRotBox;
            }
            const bMinX = ox + (mb.isHead ? Math.max(0, src.min.x) : src.min.x);
            const bMinY = oy + (mb.isHead ? Math.max(0, src.min.y) : src.min.y);
            const bMinZ = oz + (mb.isHead ? Math.max(0, src.min.z) : src.min.z);
            const bMaxX = ox + (mb.isHead ? Math.min(1, src.max.x) : src.max.x);
            const bMaxY = oy + (mb.isHead ? Math.min(1, src.max.y) : src.max.y);
            const bMaxZ = oz + (mb.isHead ? Math.min(1, src.max.z) : src.max.z);
            if (
                aMaxX > bMinX + MB_COLL_EPS && aMinX < bMaxX - MB_COLL_EPS &&
                aMaxY > bMinY + MB_COLL_EPS && aMinY < bMaxY - MB_COLL_EPS &&
                aMaxZ > bMinZ + MB_COLL_EPS && aMinZ < bMaxZ - MB_COLL_EPS
            ) {
                return true;
            }
        }
    }
    return false;
}

function makePistonHeadRaw(facingName, isSticky) {
    let headMeta = setBlockStateProp(BLOCK_TYPES.PISTON_HEAD, 0, "facing", facingName);
    headMeta = setBlockStateProp(BLOCK_TYPES.PISTON_HEAD, headMeta, "type", isSticky ? "sticky" : "normal");
    return packRawBlock(BLOCK_TYPES.PISTON_HEAD, headMeta);
}

function registerMovingBlock(x, y, z, movedRaw, oldRaw, dx, dy, dz, extending, isSourcePiston, isHead, extra = null, sourcePistonKey = null) {
    const key = pistonCoordKey(x, y, z);
    _movingBlocks.set(key, {
        key,
        x, y, z,
        movedRaw,
        oldRaw,
        dx, dy, dz,
        extending,
        isSourcePiston,
        isHead,
        sourcePistonKey,
        progress: extra ? extra.progress : 0.0,
        progressO: extra ? extra.progressO : 0.0,
        lastTicked: extra ? extra.lastTicked : 0,
        finished: false
    });
}

function finishMovingBlock(key, skipNotify = false) {
    const mb = _movingBlocks.get(key);
    if (!mb || mb.finished) return false;

    mb.finished = true;
    _movingBlocks.delete(mb.key);
    if (skipNotify) return true;

    const notifyBlock = _deps.notifyBlock;
    const engine = _deps.getEngine ? _deps.getEngine() : null;
    const movedId = getRawBlockId(mb.movedRaw);
    const isPiston = mb.isSourcePiston || isPistonId(movedId);
    // Java Edition 1.11+ BlockObserver#onBlockAdded 準拠:
    // 周囲通知より先に onBlockAdded を実行し、powered=true のまま到着したオブザーバーの誤出力を防ぐ
    if (!mb.isSourcePiston && BLOCK_TYPES.OBSERVER && movedId === BLOCK_TYPES.OBSERVER) {
        if (engine && typeof engine.scheduleObserverPulse === "function") {
            engine.scheduleObserverPulse(mb.x, mb.y, mb.z);
        }
    }
    // Java Edition 1.10 TileEntityPiston#update() 完全準拠:
    // 1. setBlockState 内の BlockPistonBase#onBlockAdded 相当（到着したピストン自身を周囲通知より先に評価）
    if (isPiston) {
        checkPistonIfExtend(mb.x, mb.y, mb.z);
    }
    // 2. setBlockState 内の notifyNeighborsRespectDebug 相当（周囲6マスへ通知）
    if (typeof notifyBlock === "function") {
        notifyBlock(mb.x, mb.y, mb.z, mb.oldRaw, mb.movedRaw);
    }
    // 3. TileEntityPiston#update() 末尾の notifyBlockOfStateChange(pos) 相当（到着ブロック自身の再評価）
    if (isPiston) {
        checkPistonIfExtend(mb.x, mb.y, mb.z);
    } else if (engine && typeof engine.evaluateDevice === "function") {
        const movedCfg = getBlockConfiguration(movedId);
        if (movedCfg && movedCfg.redstoneDevice) {
            engine.evaluateDevice(mb.x, mb.y, mb.z);
        }
    }
    return true;
}

function queueBlockEvent(x, y, z, action, facingIdx) {
    const bx = x | 0, by = y | 0, bz = z | 0;
    const evKey = encodePistonEventKey(bx, by, bz, action, facingIdx);
    if (_pendingEventKeys.has(evKey)) return;
    _pendingEventKeys.add(evKey);
    _pendingBlockEvents.push(bx, by, bz, action, facingIdx, evKey);
}

function breaksWhenPushed(id) {
    if (id === BLOCK_TYPES.SKY) return true;
    const cfg = getBlockConfiguration(id);
    return !cfg || cfg.pistonPushReaction === "destroy";
}

function cannotPushBlock(id, meta, coordKey = null) {
    const cfg = getBlockConfiguration(id);
    if (!cfg || cfg.pistonPushReaction === "block") return true;
    if (!isPistonId(id) || !getBlockStateProp(id, meta, "extended")) return false;
    // 収縮予約中のピストンは Java 1.10.2 の extended=false 先行書き込みと同じく移動可能とみなす
    return !(coordKey !== null && _pendingContractKeys.has(coordKey));
}

function isStickyBlockId(id) {
    if (id <= 0 || id === BLOCK_TYPES.SKY) return false;
    const cfg = getBlockConfiguration(id);
    return !!(cfg && cfg.isStickyBlock === true);
}

// 将来のハチミツブロック追加にもそのまま対応（異なる stickyGroup 同士はくっつかない）
function canStickToEachOther(idA, idB) {
    const cfgA = getBlockConfiguration(idA);
    const cfgB = getBlockConfiguration(idB);
    if (cfgA && cfgB && cfgA.stickyGroup && cfgB.stickyGroup) {
        return cfgA.stickyGroup === cfgB.stickyGroup;
    }
    return true;
}

/**
 * Java Edition PistonStructureResolver.java 準拠の 3D 連結押し出し／引き戻し解決
 * - スライムブロックの6方向粘着による最大12ブロックの塊移動に対応
 * - スライムに接する黒曜石・チェスト・ピストン本体は粘着を無視して滑走（ガイド壁として機能）
 * - 進行方向を黒曜石等で塞がれている場合、または12ブロック超過時は null を返す
 */
function resolvePistonStructure(px, py, pz, facingDx, facingDy, facingDz, extending, getRaw, ownHeadKey = null) {
    const pushDx = extending ? facingDx : -facingDx;
    const pushDy = extending ? facingDy : -facingDy;
    const pushDz = extending ? facingDz : -facingDz;

    const startX = extending ? (px + facingDx) : (px + facingDx * 2);
    const startY = extending ? (py + facingDy) : (py + facingDy * 2);
    const startZ = extending ? (pz + facingDz) : (pz + facingDz * 2);

    const pistonKey = pistonCoordKey(px, py, pz);
    const toMove = [];
    const toMoveSet = _resToMoveSet;
    toMoveSet.clear();
    const toDestroy = [];
    const toDestroySet = _resToDestroySet;
    toDestroySet.clear();

    const isOwnHead = (k) => (ownHeadKey !== null && k === ownHeadKey);

    if (startY < 0 || startY >= WORLD_HEIGHT) return null;
    const startKey = pistonCoordKey(startX, startY, startZ);
    if (isOwnHead(startKey)) return { toMove, toDestroy };
    if (isCoordInTransit(startX, startY, startZ)) return null;

    const startRaw = getRaw(startX, startY, startZ);
    if (startRaw < 0) return null;
    const startId = getRawBlockId(startRaw);
    if (startId === BLOCK_TYPES.SKY) return { toMove, toDestroy };

    if (breaksWhenPushed(startId)) {
        if (extending) {
            toDestroy.push({ x: startX, y: startY, z: startZ, raw: startRaw, key: startKey });
            toDestroySet.add(startKey);
        }
        return { toMove, toDestroy };
    }
    if (cannotPushBlock(startId, getRawLocalState(startRaw), startKey)) {
        return extending ? null : { toMove, toDestroy };
    }

    function addBlockLine(ox, oy, oz) {
        if (oy < 0 || oy >= WORLD_HEIGHT) return false;
        const oKey = pistonCoordKey(ox, oy, oz);
        if (oKey === pistonKey || isOwnHead(oKey) || toMoveSet.has(oKey)) return true;
        if (isCoordInTransit(ox, oy, oz)) return false;

        const oRaw = getRaw(ox, oy, oz);
        if (oRaw < 0) return false;
        const oId = getRawBlockId(oRaw);
        if (oId === BLOCK_TYPES.SKY) return true;
        if (breaksWhenPushed(oId)) {
            if (!toDestroySet.has(oKey)) {
                toDestroySet.add(oKey);
                toDestroy.push({ x: ox, y: oy, z: oz, raw: oRaw, key: oKey });
            }
            return true;
        }
        if (cannotPushBlock(oId, getRawLocalState(oRaw), oKey)) return false;

        // 1. 粘着ブロックの移動逆方向にある連結ブロック列を遡って収集（黒曜石等の不動ブロックは引っ張らず停止）
        const backChain = [{ x: ox, y: oy, z: oz, raw: oRaw, id: oId, key: oKey }];
        let prevId = oId;
        let bx = ox, by = oy, bz = oz;

        while (isStickyBlockId(prevId)) {
            bx -= pushDx;
            by -= pushDy;
            bz -= pushDz;
            if (by < 0 || by >= WORLD_HEIGHT) break;
            const bKey = pistonCoordKey(bx, by, bz);
            if (bKey === pistonKey || isOwnHead(bKey) || toMoveSet.has(bKey) || isCoordInTransit(bx, by, bz)) break;

            const bRaw = getRaw(bx, by, bz);
            if (bRaw <= 0) break;
            const bId = getRawBlockId(bRaw);
            if (bId === BLOCK_TYPES.SKY || breaksWhenPushed(bId)) break;
            if (!canStickToEachOther(prevId, bId)) break;
            if (cannotPushBlock(bId, getRawLocalState(bRaw), bKey)) break;

            backChain.push({ x: bx, y: by, z: bz, raw: bRaw, id: bId, key: bKey });
            if (toMove.length + backChain.length > MAX_PUSH_BLOCKS) return false;
            prevId = bId;
        }

        // 後ろのブロックから順に登録
        let addedCount = 0;
        for (let i = backChain.length - 1; i >= 0; i--) {
            const item = backChain[i];
            if (toMoveSet.has(item.key)) continue;
            if (toMove.length >= MAX_PUSH_BLOCKS) return false;
            toMoveSet.add(item.key);
            toMove.push(item);
            addedCount++;
        }

        // 2. 進行方向へ押し出されるブロック列を収集（空きスペースまたは破壊対象に当たるまで）
        let fx = ox, fy = oy, fz = oz;
        while (true) {
            fx += pushDx;
            fy += pushDy;
            fz += pushDz;
            if (fy < 0 || fy >= WORLD_HEIGHT) return false;

            const fKey = pistonCoordKey(fx, fy, fz);
            if (fKey === pistonKey) return false;
            if (isOwnHead(fKey)) return true;
            if (toMoveSet.has(fKey)) {
                let hitIdx = -1;
                for (let i = 0; i < toMove.length; i++) {
                    if (toMove[i].key === fKey) {
                        hitIdx = i;
                        break;
                    }
                }
                if (hitIdx >= 0 && hitIdx < toMove.length - addedCount) {
                    reorderListAtCollision(addedCount, hitIdx);
                    for (let l = 0; l <= hitIdx + addedCount && l < toMove.length; l++) {
                        if (isStickyBlockId(toMove[l].id)) {
                            if (!addBranchingBlocks(toMove[l])) return false;
                        }
                    }
                }
                return true;
            }
            if (isCoordInTransit(fx, fy, fz)) return false;

            const fRaw = getRaw(fx, fy, fz);
            if (fRaw < 0) return false;
            const fId = getRawBlockId(fRaw);
            if (fId === BLOCK_TYPES.SKY) return true;

            if (breaksWhenPushed(fId)) {
                if (!toDestroySet.has(fKey)) {
                    toDestroySet.add(fKey);
                    toDestroy.push({ x: fx, y: fy, z: fz, raw: fRaw, key: fKey });
                }
                return true;
            }
            if (cannotPushBlock(fId, getRawLocalState(fRaw), fKey)) return false;
            if (toMove.length >= MAX_PUSH_BLOCKS) return false;

            toMoveSet.add(fKey);
            toMove.push({ x: fx, y: fy, z: fz, raw: fRaw, id: fId, key: fKey });
            addedCount++;
        }
    }

    // Java Edition 1.10.2 PistonStructureHelper#reorderListAtCollision 準拠:
    // 今回追加した手前側の列(offsets個)を衝突先(index)の直前へ移し、逆順適用時に必ず奥側から確定させる
    function reorderListAtCollision(offsets, index) {
        if (offsets <= 0 || index < 0) return;
        const len = toMove.length;
        const split = len - offsets;
        if (index >= split) return;
        _reorderTmp.length = 0;
        for (let i = split; i < len; i++) _reorderTmp.push(toMove[i]);
        for (let i = split - 1; i >= index; i--) toMove[i + offsets] = toMove[i];
        for (let i = 0; i < offsets; i++) toMove[index + i] = _reorderTmp[i];
        _reorderTmp.length = 0;
    }

    function addBranchingBlocks(node) {
        for (let d = 0; d < 6; d++) {
            const bdx = BRANCH_DX[d];
            const bdy = BRANCH_DY[d];
            const bdz = BRANCH_DZ[d];
            if (
                (pushDx !== 0 && bdx !== 0) ||
                (pushDy !== 0 && bdy !== 0) ||
                (pushDz !== 0 && bdz !== 0)
            ) {
                continue;
            }
            const nx = node.x + bdx;
            const ny = node.y + bdy;
            const nz = node.z + bdz;
            if (ny < 0 || ny >= WORLD_HEIGHT) continue;

            const nKey = pistonCoordKey(nx, ny, nz);
            if (nKey === pistonKey || isOwnHead(nKey) || toMoveSet.has(nKey)) continue;
            if (isCoordInTransit(nx, ny, nz)) continue;

            const nRaw = getRaw(nx, ny, nz);
            if (nRaw <= 0) continue;
            const nId = getRawBlockId(nRaw);
            if (nId === BLOCK_TYPES.SKY || breaksWhenPushed(nId)) continue;
            if (cannotPushBlock(nId, getRawLocalState(nRaw), nKey)) continue;
            if (!canStickToEachOther(node.id, nId)) continue;

            if (!addBlockLine(nx, ny, nz)) return false;
        }
        return true;
    }

    if (!addBlockLine(startX, startY, startZ)) return null;

    for (let i = 0; i < toMove.length; i++) {
        if (isStickyBlockId(toMove[i].id)) {
            if (!addBranchingBlocks(toMove[i])) return null;
        }
    }

    return { toMove, toDestroy };
}

/**
 * 3D 連結移動計画 (toMove / toDestroy) を安全に一括反映し、3D アニメーションと空化通知対象を返す
 */
function applyPistonStructureMove(plan, pushDx, pushDy, pushDz, extending, getRaw, setBlock, sourcePistonKey = null, checkHeadKey = null) {
    const animatedBlocks = [];
    const vacated = [];
    const movedTargets = [];
    const destKeySet = _applyDestKeySet;
    destKeySet.clear();

    // 1. 書き込み前に全移動先の旧状態スナップショットを取得
    const targetSnapshots = new Array(plan.toMove.length);
    for (let i = 0; i < plan.toMove.length; i++) {
        const b = plan.toMove[i];
        const tx = b.x + pushDx;
        const ty = b.y + pushDy;
        const tz = b.z + pushDz;
        const tKey = pistonCoordKey(tx, ty, tz);
        destKeySet.add(tKey);
        targetSnapshots[i] = { tx, ty, tz, tKey, oldTargetRaw: getRaw(tx, ty, tz) };
    }

    // 2. 破壊対象（松明・草・レール等）をドロップ処理して空気化
    const hasDestroyed = plan.toDestroy.length > 0;
    const destroyedKeySet = _applyDestroyedKeySet;
    if (hasDestroyed) {
        destroyedKeySet.clear();
        for (let i = 0; i < plan.toDestroy.length; i++) {
            const d = plan.toDestroy[i];
            destroyedKeySet.add(d.key);
            if (typeof _deps.onBreakBlock === "function") {
                _deps.onBreakBlock(d.x, d.y, d.z, d.raw);
            }
            setBlock(d.x, d.y, d.z, BLOCK_TYPES.SKY, SILENT_WRITE);
        }
    }

    // 3. どの移動先にも重ならない移動元マスを空気化
    for (let i = 0; i < plan.toMove.length; i++) {
        const b = plan.toMove[i];
        if (!destKeySet.has(b.key)) {
            setBlock(b.x, b.y, b.z, BLOCK_TYPES.SKY, SILENT_WRITE);
            vacated.push(b);
        }
    }

    // 4. Java Edition 1.10 BlockPistonBase#doMove 準拠:
    //    奥側(末尾)から逆順に書き込み＆MovingBlock(2gt)登録する
    for (let i = plan.toMove.length - 1; i >= 0; i--) {
        const b = plan.toMove[i];
        const snap = targetSnapshots[i];
        let movedRaw = b.raw;
        if (_pendingContractKeys.delete(b.key)) {
            const bId = getRawBlockId(b.raw);
            if (isPistonId(bId)) {
                movedRaw = packRawBlock(bId, setBlockStateProp(bId, getRawLocalState(b.raw), "extended", false));
            }
        }
        setBlock(snap.tx, snap.ty, snap.tz, movedRaw, SILENT_WRITE);
        // 0gt 時点で oldTargetRaw -> B36(SKY) を通知するため、2gt 到着時は B36(SKY) -> movedRaw で通知
        registerMovingBlock(
            snap.tx, snap.ty, snap.tz,
            movedRaw, BLOCK_TYPES.SKY,
            pushDx, pushDy, pushDz,
            extending, false, false, null, sourcePistonKey
        );
        if (!hasDestroyed || !destroyedKeySet.has(snap.tKey)) {
            movedTargets.push({
                x: snap.tx, y: snap.ty, z: snap.tz,
                oldRaw: snap.oldTargetRaw
            });
        }
        animatedBlocks.push({
            fromX: b.x, fromY: b.y, fromZ: b.z,
            toX: snap.tx, toY: snap.ty, toZ: snap.tz,
            raw: movedRaw
        });
    }

    const headFilledByPull = (checkHeadKey !== null && destKeySet.has(checkHeadKey));
    destKeySet.clear();
    if (hasDestroyed) destroyedKeySet.clear();

    return { animatedBlocks, vacated, movedTargets, headFilledByPull };
}

function checkPistonIfExtend(x, y, z) {
    const bx = x | 0, by = y | 0, bz = z | 0;
    const getRaw = _deps.getRaw;
    const engine = _deps.getEngine ? _deps.getEngine() : null;
    if (!getRaw || !engine || isCoordInTransit(bx, by, bz)) return;

    const raw = getRaw(bx, by, bz);
    if (raw <= 0) return;
    const id = getRawBlockId(raw);
    if (!isPistonId(id)) return;

    const meta = getRawLocalState(raw);
    const facingIdx = PISTON_FACINGS.indexOf(getBlockStateProp(id, meta, "facing"));
    if (facingIdx < 0) return;

    const dx = PISTON_DX[facingIdx], dy = PISTON_DY[facingIdx], dz = PISTON_DZ[facingIdx];
    const extended = getBlockStateProp(id, meta, "extended");
    const powered = engine.getPistonSignalAt(bx, by, bz, dx, dy, dz) > 0;

    if (powered && !extended) {
        if (resolvePistonStructure(bx, by, bz, dx, dy, dz, true, getRaw, null) !== null) {
            queueBlockEvent(bx, by, bz, ACTION_EXTEND, facingIdx);
        }
    } else if (!powered && extended) {
        // チャンク描画をチラつかせずに Java 1.10.2 と同じく移動可能扱いにするため、内部集合で収縮予約を管理する
        _pendingContractKeys.add(pistonCoordKey(bx, by, bz));
        queueBlockEvent(bx, by, bz, ACTION_CONTRACT, facingIdx);
    }
}

function executeExtend(x, y, z, id, meta, facingIdx, dx, dy, dz, getRaw, setBlock, notifyBlock) {
    const plan = resolvePistonStructure(x, y, z, dx, dy, dz, true, getRaw, null);
    if (!plan) return false;

    const isSticky = (id === BLOCK_TYPES.STICKY_PISTON);
    const facingName = PISTON_FACINGS[facingIdx];
    const hx = x + dx, hy = y + dy, hz = z + dz;
    const selfKey = pistonCoordKey(x, y, z);

    const oldBaseRaw = packRawBlock(id, meta);
    const oldHeadSpotRaw = getRaw(hx, hy, hz);

    const { animatedBlocks, vacated, movedTargets } = applyPistonStructureMove(plan, dx, dy, dz, true, getRaw, setBlock, selfKey);

    const headRaw = makePistonHeadRaw(facingName, isSticky);
    setBlock(hx, hy, hz, headRaw, SILENT_WRITE);
    registerMovingBlock(hx, hy, hz, headRaw, BLOCK_TYPES.SKY, dx, dy, dz, true, false, true, null, selfKey);

    // 1. 本体 extended=false のまま破壊先・移動元・全移動中ブロック(B36)・ヘッド跡地へ 0gt 通知
    //    （玉突き移動の中間座標が B36 の間に、取り付けられたリピーター・コンパレーター・粉・松明等を即破壊）
    if (typeof notifyBlock === "function") {
        for (let i = plan.toDestroy.length - 1; i >= 0; i--) {
            const d = plan.toDestroy[i];
            notifyBlock(d.x, d.y, d.z, d.raw, BLOCK_TYPES.SKY);
        }
        for (let i = vacated.length - 1; i >= 0; i--) {
            const v = vacated[i];
            if (v.x === hx && v.y === hy && v.z === hz) continue;
            notifyBlock(v.x, v.y, v.z, v.raw, BLOCK_TYPES.SKY);
        }
        for (let i = 0; i < movedTargets.length; i++) {
            const mt = movedTargets[i];
            notifyBlock(mt.x, mt.y, mt.z, mt.oldRaw, BLOCK_TYPES.SKY, true);
        }
        notifyBlock(hx, hy, hz, oldHeadSpotRaw, BLOCK_TYPES.SKY, true);
    }

    // 2. Java Edition 1.10.2 BlockPistonBase#eventReceived(id=0) 準拠:
    //    本体 extended=true の書き込みはフラグ3（周囲6マスへ NC 更新あり）で確定し、真下の QC ピストン等へ連動させる
    const extBaseRaw = packRawBlock(id, setBlockStateProp(id, meta, "extended", true));
    setBlock(x, y, z, extBaseRaw, SILENT_WRITE);

    if (_pistonAnimatorCallback) {
        _pistonAnimatorCallback({
            type: "extend", x, y, z, dx, dy, dz, facing: facingName, isSticky,
            headRaw, movedBlocks: animatedBlocks, durationTicks: PISTON_MOVE_TICKS
        });
    }
    if (typeof notifyBlock === "function") notifyBlock(x, y, z, oldBaseRaw, extBaseRaw);
    return true;
}

function executeRetract(x, y, z, id, meta, facingIdx, dx, dy, dz, action, getRaw, setBlock, notifyBlock) {
    const isSticky = (id === BLOCK_TYPES.STICKY_PISTON);
    const facingName = PISTON_FACINGS[facingIdx];
    const hx = x + dx, hy = y + dy, hz = z + dz;
    const px = x + dx * 2, py = y + dy * 2, pz = z + dz * 2;
    const selfKey = pistonCoordKey(x, y, z);
    _pendingContractKeys.delete(selfKey);
    const headKey = pistonCoordKey(hx, hy, hz);

    const headMb = _movingBlocks.get(headKey);
    if (headMb && !headMb.finished && headMb.isHead) finishMovingBlock(headKey, true);

    const oldBaseRaw = packRawBlock(id, setBlockStateProp(id, meta, "extended", true));
    const retBaseRaw = packRawBlock(id, setBlockStateProp(id, meta, "extended", false));
    const oldHeadRaw = getRaw(hx, hy, hz);
    const hasOwnHead = (
        oldHeadRaw > 0 &&
        getRawBlockId(oldHeadRaw) === BLOCK_TYPES.PISTON_HEAD &&
        getBlockStateProp(BLOCK_TYPES.PISTON_HEAD, getRawLocalState(oldHeadRaw), "facing") === facingName
    );

    // Java Edition 1.10.2 BlockPistonBase#eventReceived(id=1) 完全準拠:
    // 本体(x,y,z)を 2gt の B36 としてロックし、空引き時のヘッド跡地(hx,hy,hz)は 0gt で即 AIR にする
    setBlock(x, y, z, retBaseRaw, SILENT_WRITE);
    registerMovingBlock(x, y, z, retBaseRaw, BLOCK_TYPES.SKY, -dx, -dy, -dz, false, true, false, null, selfKey);

    let animatedBlocks = [];
    let vacated = [];
    let movedTargets = [];
    let destroyedList = [];
    let headFilledByPull = false;
    let spitKey = null;

    if (isSticky) {
        const pKey = pistonCoordKey(px, py, pz);
        const mb2 = _movingBlocks.get(pKey);
        if (mb2 && !mb2.finished && mb2.extending && mb2.dx === dx && mb2.dy === dy && mb2.dz === dz) {
            // Java Edition 1.10.2 BlockPistonBase#eventReceived(id=1) 準拠:
            // 2マス先が同方向へ伸長中の移動ブロック(B36)なら、その1ブロックを即確定して置き去りにする
            spitKey = pKey;
        } else {
            const plan = resolvePistonStructure(x, y, z, dx, dy, dz, false, getRaw, hasOwnHead ? headKey : null);
            if (plan && plan.toMove.length > 0) {
                const res = applyPistonStructureMove(plan, -dx, -dy, -dz, false, getRaw, setBlock, selfKey, headKey);
                animatedBlocks = res.animatedBlocks;
                vacated = res.vacated;
                movedTargets = res.movedTargets;
                destroyedList = plan.toDestroy;
                headFilledByPull = res.headFilledByPull;
                if (hasOwnHead && !headFilledByPull) {
                    setBlock(hx, hy, hz, BLOCK_TYPES.SKY, SILENT_WRITE);
                }
            } else if (hasOwnHead) {
                setBlock(hx, hy, hz, BLOCK_TYPES.SKY, SILENT_WRITE);
            }
        }
    } else if (hasOwnHead) {
        setBlock(hx, hy, hz, BLOCK_TYPES.SKY, SILENT_WRITE);
    }

    if (_pistonAnimatorCallback) {
        _pistonAnimatorCallback({
            type: "retract", x, y, z, dx, dy, dz, facing: facingName, isSticky,
            headRaw: makePistonHeadRaw(facingName, isSticky),
            movedBlocks: animatedBlocks, durationTicks: PISTON_MOVE_TICKS
        });
    }

    if (spitKey !== null) {
        // Java Edition 1.10.2 準拠の通知順:
        // 1. 本体 B36 化通知 -> 2. 2マス先ブロックの即確定＆通知 -> 3. ヘッド空気化＆通知
        if (typeof notifyBlock === "function") {
            notifyBlock(x, y, z, oldBaseRaw, BLOCK_TYPES.SKY, true);
        }
        finishMovingBlock(spitKey, false);
        if (hasOwnHead) {
            const curHeadRaw = getRaw(hx, hy, hz);
            if (
                curHeadRaw > 0 &&
                getRawBlockId(curHeadRaw) === BLOCK_TYPES.PISTON_HEAD &&
                getBlockStateProp(BLOCK_TYPES.PISTON_HEAD, getRawLocalState(curHeadRaw), "facing") === facingName
            ) {
                setBlock(hx, hy, hz, BLOCK_TYPES.SKY, SILENT_WRITE);
                if (typeof notifyBlock === "function") {
                    notifyBlock(hx, hy, hz, curHeadRaw, BLOCK_TYPES.SKY);
                }
            }
        }
        return;
    }

    if (typeof notifyBlock === "function") {
        notifyBlock(x, y, z, oldBaseRaw, BLOCK_TYPES.SKY, true);
        for (let i = destroyedList.length - 1; i >= 0; i--) {
            const d = destroyedList[i];
            notifyBlock(d.x, d.y, d.z, d.raw, BLOCK_TYPES.SKY);
        }
        for (let i = vacated.length - 1; i >= 0; i--) {
            const v = vacated[i];
            notifyBlock(v.x, v.y, v.z, v.raw, BLOCK_TYPES.SKY);
        }
        for (let i = 0; i < movedTargets.length; i++) {
            const mt = movedTargets[i];
            notifyBlock(mt.x, mt.y, mt.z, mt.oldRaw, BLOCK_TYPES.SKY, true);
        }
        if (hasOwnHead && !headFilledByPull) {
            notifyBlock(hx, hy, hz, oldHeadRaw, BLOCK_TYPES.SKY);
        }
    }
}

function executeBlockEvent(x, y, z, action, expectedFacingIdx) {
    if (action === ACTION_CONTRACT || action === ACTION_DROP) {
        _pendingContractKeys.delete(pistonCoordKey(x, y, z));
    }
    const { getRaw, setBlock, notifyBlock, getEngine } = _deps;
    if (!getRaw || !setBlock || isCoordInTransit(x, y, z)) return;

    const raw = getRaw(x, y, z);
    if (raw <= 0) return;
    const id = getRawBlockId(raw);
    if (!isPistonId(id)) return;

    const meta = getRawLocalState(raw);
    const facingIdx = PISTON_FACINGS.indexOf(getBlockStateProp(id, meta, "facing"));
    if (facingIdx < 0 || facingIdx !== expectedFacingIdx) return;

    const dx = PISTON_DX[facingIdx], dy = PISTON_DY[facingIdx], dz = PISTON_DZ[facingIdx];
    const extended = getBlockStateProp(id, meta, "extended");

    if (action === ACTION_EXTEND && !extended) {
        // Java Edition 1.10.2 BlockPistonBase#eventReceived(id=0) 準拠: 伸長実行直前に非通電なら伸長をキャンセル
        const engine = getEngine ? getEngine() : null;
        if (engine && engine.getPistonSignalAt(x, y, z, dx, dy, dz) <= 0) return;
        executeExtend(x, y, z, id, meta, facingIdx, dx, dy, dz, getRaw, setBlock, notifyBlock);
    } else if ((action === ACTION_CONTRACT || action === ACTION_DROP) && extended) {
        // Java Edition 1.10.2 BlockPistonBase#eventReceived(id=1) 準拠:
        // 収縮実行直前に再通電されていれば収縮をキャンセルし伸びっぱなしにする
        const engine = getEngine ? getEngine() : null;
        if (engine && engine.getPistonSignalAt(x, y, z, dx, dy, dz) > 0) return;
        executeRetract(x, y, z, id, meta, facingIdx, dx, dy, dz, action, getRaw, setBlock, notifyBlock);
    }
}

function getExtendedBaseBehindHead(x, y, z, blockId, state, getRaw) {
    if (!getRaw) return null;
    const facingName = getBlockStateProp(blockId, state, "facing");
    const facingIdx = PISTON_FACINGS.indexOf(facingName);
    if (facingIdx < 0) return null;

    const bx = x - PISTON_DX[facingIdx];
    const by = y - PISTON_DY[facingIdx];
    const bz = z - PISTON_DZ[facingIdx];
    const bRaw = getRaw(bx, by, bz);
    if (bRaw <= 0) return null;

    const bId = getRawBlockId(bRaw);
    const bMeta = getRawLocalState(bRaw);
    if (
        isPistonId(bId) &&
        getBlockStateProp(bId, bMeta, "extended") &&
        getBlockStateProp(bId, bMeta, "facing") === facingName
    ) {
        return { x: bx, y: by, z: bz };
    }
    return null;
}

export const PistonEngine = {
    init(deps) {
        _deps = { ..._deps, ...deps };
    },

    isCoordInTransit,
    isCoordMovingBlock,
    collectMovingCollisionBoxes,
    intersectsMovingBlockAABB,

    getMovingBlockProgress(wx, wy, wz, out = null) {
        if (_movingBlocks.size === 0) return null;
        const mb = _movingBlocks.get(pistonCoordKey(wx, wy, wz));
        if (!mb || mb.finished) return null;
        const res = out || { progressO: 0, progress: 0 };
        res.progressO = mb.progressO;
        res.progress = mb.progress;
        return res;
    },

    cancelAt(x, y, z) {
        finishMovingBlock(pistonCoordKey(x, y, z), true);
    },

    // O(1) カーソル走査による FIFO BlockEvent 処理（配列先頭 shift の O(n) コストと一時配列GCを排除）
    runBlockEvents() {
        if (_pendingBlockEvents.length === 0) return;
        const getRaw = _deps.getRaw;
        const deferred = _deferredEventsBuf;
        deferred.length = 0;
        let readIdx = 0;
        let guard = 0;

        while (readIdx + 5 < _pendingBlockEvents.length && guard < MAX_BLOCK_EVENTS_PER_TICK) {
            const x = _pendingBlockEvents[readIdx];
            const y = _pendingBlockEvents[readIdx + 1];
            const z = _pendingBlockEvents[readIdx + 2];
            const action = _pendingBlockEvents[readIdx + 3];
            const facingIdx = _pendingBlockEvents[readIdx + 4];
            const evKey = _pendingBlockEvents[readIdx + 5];
            readIdx += 6;
            _pendingEventKeys.delete(evKey);

            if ((getRaw && getRaw(x, y, z) < 0) || !isPistonAreaReady(x, z)) {
                deferred.push(x, y, z, action, facingIdx, evKey);
                continue;
            }
            executeBlockEvent(x, y, z, action, facingIdx);
            guard++;
        }

        if (readIdx >= _pendingBlockEvents.length) {
            _pendingBlockEvents.length = 0;
        } else if (readIdx > 0) {
            _pendingBlockEvents.splice(0, readIdx);
        }

        for (let i = 0; i < deferred.length; i += 6) {
            const evKey = deferred[i + 5];
            if (_pendingEventKeys.has(evKey)) continue;
            _pendingEventKeys.add(evKey);
            _pendingBlockEvents.push(deferred[i], deferred[i + 1], deferred[i + 2], deferred[i + 3], deferred[i + 4], evKey);
        }
        deferred.length = 0;
    },

    tickMovingBlocks(currentTick) {
        if (_movingBlocks.size === 0) return;
        const getRaw = _deps.getRaw;
        const onMoveEntities = _deps.onMoveEntities;
        const dueKeys = _dueMovingKeysBuf;
        dueKeys.length = 0;
        for (const mb of _movingBlocks.values()) {
            if (mb.finished) continue;
            if ((getRaw && getRaw(mb.x, mb.y, mb.z) < 0) || !isPistonAreaReady(mb.x, mb.z)) continue;

            mb.lastTicked = currentTick;
            mb.progressO = mb.progress;
            if (mb.progressO >= 1.0) {
                dueKeys.push(mb.key);
            } else {
                mb.progress = Math.min(1.0, mb.progress + 0.5);
                // Java Edition 1.10.2 TileEntityPiston#update 準拠:
                // Phase 5 まで生き残った移動中ブロックのみエンティティを押し出す（0-tick 即確定ブロックは押さない）
                if (!mb.isSourcePiston && typeof onMoveEntities === "function") {
                    onMoveEntities(mb);
                }
            }
        }
        // Java Edition 1.10 TileEntityPiston#update 準拠:
        // 一括解放ではなく登録順に1ブロックずつ確定・通知する（スライム進行装置の誤反転・分離を防止）
        for (let i = 0; i < dueKeys.length; i++) {
            finishMovingBlock(dueKeys[i], false);
        }
        dueKeys.length = 0;
    },

    exportState(currentTick = 0) {
        const now = currentTick | 0;
        const toKey = _deps.idToKey;
        const movingBlocks = [];
        for (const mb of _movingBlocks.values()) {
            if (mb.finished) continue;
            movingBlocks.push({
                x: mb.x, y: mb.y, z: mb.z,
                movedKey: typeof toKey === "function" ? toKey(getRawBlockId(mb.movedRaw)) : null,
                movedMeta: getRawLocalState(mb.movedRaw),
                oldKey: typeof toKey === "function" ? toKey(getRawBlockId(mb.oldRaw)) : null,
                oldMeta: getRawLocalState(mb.oldRaw),
                dx: mb.dx, dy: mb.dy, dz: mb.dz,
                extending: !!mb.extending,
                isSourcePiston: !!mb.isSourcePiston,
                isHead: !!mb.isHead,
                sourcePistonKey: mb.sourcePistonKey ?? null,
                progress: mb.progress,
                progressO: mb.progressO,
                tickedThisTick: mb.lastTicked === now
            });
        }
        const pendingEvents = [];
        for (let i = 0; i < _pendingBlockEvents.length; i += 6) {
            pendingEvents.push([
                _pendingBlockEvents[i], _pendingBlockEvents[i + 1], _pendingBlockEvents[i + 2],
                _pendingBlockEvents[i + 3], _pendingBlockEvents[i + 4]
            ]);
        }
        return { movingBlocks, pendingEvents };
    },

    importState(state, currentTick = 0) {
        PistonEngine.clear();
        if (!state || typeof state !== "object") return;
        const now = currentTick | 0;
        const toId = _deps.keyToId;

        if (Array.isArray(state.movingBlocks)) {
            for (let i = 0; i < state.movingBlocks.length; i++) {
                const m = state.movingBlocks[i];
                if (!m) continue;
                let progress = Number.isFinite(m.progress) ? m.progress : 0.0;
                let progressO = Number.isFinite(m.progressO) ? m.progressO : 0.0;
                if (!Number.isFinite(m.progress) && Number.isFinite(m.remainingTicks)) {
                    const rem = Math.max(0, m.remainingTicks | 0);
                    progress = rem === 0 ? 1.0 : (rem === 1 ? 0.5 : 0.0);
                    progressO = rem === 0 ? 1.0 : 0.0;
                }
                const movedRaw = (typeof m.movedKey === "string" && typeof toId === "function")
                    ? packRawBlock(toId(m.movedKey), m.movedMeta | 0)
                    : (m.movedRaw & 0xFFFF);
                const oldRaw = (typeof m.oldKey === "string" && typeof toId === "function")
                    ? packRawBlock(toId(m.oldKey), m.oldMeta | 0)
                    : (m.oldRaw & 0xFFFF);
                registerMovingBlock(
                    m.x | 0, m.y | 0, m.z | 0, movedRaw, oldRaw,
                    m.dx | 0, m.dy | 0, m.dz | 0,
                    !!m.extending, !!m.isSourcePiston, !!m.isHead,
                    { progress, progressO, lastTicked: m.tickedThisTick ? now : 0 },
                    m.sourcePistonKey ?? null
                );
            }
        }
        if (Array.isArray(state.pendingEvents)) {
            for (let i = 0; i < state.pendingEvents.length; i++) {
                const ev = state.pendingEvents[i];
                if (Array.isArray(ev) && ev.length >= 5) {
                    const ex = ev[0] | 0;
                    const ey = ev[1] | 0;
                    const ez = ev[2] | 0;
                    const action = ev[3] | 0;
                    const facingIdx = ev[4] | 0;
                    if (action === ACTION_CONTRACT || action === ACTION_DROP) {
                        _pendingContractKeys.add(pistonCoordKey(ex, ey, ez));
                    }
                    queueBlockEvent(ex, ey, ez, action, facingIdx);
                }
            }
        }
    },

    clear() {
        _movingBlocks.clear();
        _pendingBlockEvents.length = 0;
        _pendingEventKeys.clear();
        _pendingContractKeys.clear();
    }
};

function pistonBlock(name, fallbackTexture, isSticky) {
    const recheck = ({ x, y, z }) => checkPistonIfExtend(x, y, z);
    return {
        name,
        blockstateFolder: "pistons",
        blockstateFile: name,
        fallbackTexture,
        isStickyPiston: isSticky,
        redstoneRole: "piston",
        redstoneConductive: false,
        redstoneConnectsWire: false,
        redstoneDevice: true,
        properties: { facing: PISTON_FACINGS, extended: false },
        previewState: { facing: 'up', extended: false },
        placementRule: "facing_6dir",
        collision: true,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        hardness: 1.5,
        onAfterPlace: recheck,
        onRedstoneUpdate: recheck,
        onBlockUpdate: recheck,
        onDestroy: ({ x, y, z, blockId, state, getRaw, setBlock }) => {
            _pendingContractKeys.delete(pistonCoordKey(x, y, z));
            PistonEngine.cancelAt(x, y, z);
            if (!getBlockStateProp(blockId, state, "extended")) return;
            const facingName = getBlockStateProp(blockId, state, "facing");
            const facingIdx = PISTON_FACINGS.indexOf(facingName);
            if (facingIdx < 0) return;

            const hx = x + PISTON_DX[facingIdx];
            const hy = y + PISTON_DY[facingIdx];
            const hz = z + PISTON_DZ[facingIdx];
            PistonEngine.cancelAt(hx, hy, hz);
            const hRaw = getRaw(hx, hy, hz);
            if (
                hRaw > 0 &&
                getRawBlockId(hRaw) === BLOCK_TYPES.PISTON_HEAD &&
                getBlockStateProp(BLOCK_TYPES.PISTON_HEAD, getRawLocalState(hRaw), "facing") === facingName
            ) {
                setBlock(hx, hy, hz, BLOCK_TYPES.SKY);
            }
        }
    };
}

function forwardHeadUpdateToBase(x, y, z, blockId, state) {
    if (isCoordInTransit(x, y, z)) return;
    const getRaw = _deps.getRaw;
    const setBlock = _deps.setBlock;
    if (!getRaw) return;

    const facingName = getBlockStateProp(blockId, state, "facing");
    const facingIdx = PISTON_FACINGS.indexOf(facingName);
    if (facingIdx < 0) return;

    const bx = x - PISTON_DX[facingIdx];
    const by = y - PISTON_DY[facingIdx];
    const bz = z - PISTON_DZ[facingIdx];
    const baseMb = _movingBlocks.get(pistonCoordKey(bx, by, bz));
    // 後ろがまさに自分自身を収縮中のピストン本体(B36)なら executeRetract 側で処理するため自壊させない
    if (baseMb && !baseMb.finished && baseMb.isSourcePiston) return;
    const bRaw = (baseMb && !baseMb.finished) ? 0 : getRaw(bx, by, bz);
    if (bRaw < 0) return;

    const bId = bRaw > 0 ? getRawBlockId(bRaw) : 0;
    const bMeta = bRaw > 0 ? getRawLocalState(bRaw) : 0;
    if (isPistonId(bId) && getBlockStateProp(bId, bMeta, "facing") === facingName) {
        checkPistonIfExtend(bx, by, bz);
    } else if (typeof setBlock === "function") {
        // Java Edition 1.10.2 BlockPistonExtension#neighborChanged 準拠:
        // 後ろのピストン本体が移動・B36化・破壊で消えていればヘッドを即座に空気化する
        setBlock(x, y, z, BLOCK_TYPES.SKY);
    }
}

defineBlocks({
    PISTON: pistonBlock("piston", "textures/blocks/piston_side.png", false),
    STICKY_PISTON: pistonBlock("sticky_piston", "textures/blocks/piston_side.png", true),
    PISTON_HEAD: {
        name: "piston_head",
        itemdisplay: false,
        blockstateFolder: "pistons",
        blockstateFile: "piston_head",
        fallbackTexture: "textures/blocks/piston_side.png",
        pistonPushReaction: "block",
        redstoneRole: "piston",
        redstoneConductive: false,
        redstoneConnectsWire: false,
        redstoneDevice: true,
        properties: { facing: PISTON_FACINGS, type: ['normal', 'sticky'] },
        collision: true,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        hardness: 1.5,
        onBlockUpdate: ({ x, y, z, blockId, state }) => forwardHeadUpdateToBase(x, y, z, blockId, state),
        onRedstoneUpdate: ({ x, y, z, id, meta }) => forwardHeadUpdateToBase(x, y, z, id, meta),
        onDestroy: ({ x, y, z, blockId, state, getRaw, setBlock }) => {
            PistonEngine.cancelAt(x, y, z);
            const base = getExtendedBaseBehindHead(x, y, z, blockId, state, getRaw);
            if (base) {
                PistonEngine.cancelAt(base.x, base.y, base.z);
                setBlock(base.x, base.y, base.z, BLOCK_TYPES.SKY);
            }
        }
    }
});

/**
 * Java Edition PistonMovingBlockEntity#moveCollidedEntities 準拠:
 * ピストン移動セルと交差するプレイヤー・モブ・アイテム・投射物の押し出し＆スライム射出処理
 */
export function createPistonEntityPusher(deps) {
    const {
        blockConfigFastArray,
        getWorldBlockIdLoaded,
        getPlayer,
        isPlayerPushable,
        getPlayerAABB,
        pushPlayerByPiston,
        resetPlayerFallDistance,
        getEntityManager,
        getItemEntityManager
    } = deps;

    let _pBoxMinX = 0, _pBoxMaxX = 0, _pBoxMinY = 0, _pBoxMaxY = 0, _pBoxMinZ = 0, _pBoxMaxZ = 0;
    let _pDx = 0, _pDy = 0, _pDz = 0;
    let _pMinX = 0, _pMaxX = 0, _pMinY = 0, _pMaxY = 0, _pMinZ = 0, _pMaxZ = 0;
    let _pPad = 0.01;
    let _pIsSlime = false;

    function applySlimeAxisVelocity(cur, dir, speed) {
        if (!Number.isFinite(cur)) return dir * speed;
        return dir > 0 ? Math.max(cur, speed) : Math.min(cur, -speed);
    }

    function computePushAmount(eMinX, eMinY, eMinZ, eMaxX, eMaxY, eMaxZ) {
        if (eMaxX <= _pMinX || eMinX >= _pMaxX || eMaxY <= _pMinY || eMinY >= _pMaxY || eMaxZ <= _pMinZ || eMinZ >= _pMaxZ) {
            return 0;
        }
        let dist = 0;
        if (_pDx > 0) dist = (_pBoxMaxX - eMinX) + _pPad;
        else if (_pDx < 0) dist = (eMaxX - _pBoxMinX) + _pPad;
        else if (_pDy > 0) dist = (_pBoxMaxY - eMinY) + _pPad;
        else if (_pDy < 0) dist = (eMaxY - _pBoxMinY) + _pPad;
        else if (_pDz > 0) dist = (_pBoxMaxZ - eMinZ) + _pPad;
        else if (_pDz < 0) dist = (eMaxZ - _pBoxMinZ) + _pPad;
        if (dist <= 0) return 0;
        const maxPush = (_pDy !== 0) ? 1.01 : 1.62;
        return Math.min(maxPush, dist);
    }

    function pushMobInCell(e) {
        const hw = (e.def && e.def.width ? e.def.width : 0.6) * 0.5;
        const eh = (e.def && e.def.height ? e.def.height : 1.0);
        const push = computePushAmount(e.x - hw, e.y, e.z - hw, e.x + hw, e.y + eh, e.z + hw);
        if (push <= 0) return;

        const nx = e.x + _pDx * push;
        const ny = e.y + _pDy * push;
        const nz = e.z + _pDz * push;
        const footId = getWorldBlockIdLoaded(Math.floor(nx), Math.floor(ny + 0.1), Math.floor(nz));
        const headId = getWorldBlockIdLoaded(Math.floor(nx), Math.floor(ny + Math.max(0.2, eh - 0.1)), Math.floor(nz));
        const footCfg = footId > 0 ? blockConfigFastArray[footId] : null;
        const headCfg = headId > 0 ? blockConfigFastArray[headId] : null;
        const blocked = (footCfg && footCfg.isOpaqueCube === true) || (headCfg && headCfg.isOpaqueCube === true);

        if (!blocked) {
            e.x = nx;
            e.y = ny;
            e.z = nz;
            if (_pIsSlime) {
                if (_pDx !== 0) e.vx = applySlimeAxisVelocity(e.vx, _pDx, 1.0);
                if (_pDy !== 0) {
                    e.vy = applySlimeAxisVelocity(e.vy, _pDy, 1.0);
                    if (_pDy > 0) e.onGround = false;
                }
                if (_pDz !== 0) e.vz = applySlimeAxisVelocity(e.vz, _pDz, 1.0);
                e.fallDistance = 0;
            } else if (_pDy > 0) {
                if (Number.isFinite(e.vy) && e.vy < 0) e.vy = 0;
                e.onGround = true;
            }
        }
    }

    function pushEntitiesOutOfPistonBox(bx, by, bz, minX, minY, minZ, maxX, maxY, maxZ, dx, dy, dz, isSlimeBlock = false) {
        if (dx === 0 && dy === 0 && dz === 0) return;

        const eps = 1e-4;
        _pBoxMinX = minX; _pBoxMaxX = maxX;
        _pBoxMinY = minY; _pBoxMaxY = maxY;
        _pBoxMinZ = minZ; _pBoxMaxZ = maxZ;
        _pDx = dx; _pDy = dy; _pDz = dz;
        _pMinX = minX + eps; _pMaxX = maxX - eps;
        _pMinY = minY + eps; _pMaxY = maxY - eps;
        _pMinZ = minZ + eps; _pMaxZ = maxZ - eps;
        _pPad = (dy > 0) ? 0.001 : 0.01;
        _pIsSlime = isSlimeBlock;

        // 1. プレイヤー
        const pl = getPlayer();
        if (pl && isPlayerPushable()) {
            const aabb = getPlayerAABB(pl.position);
            const push = computePushAmount(aabb.min.x, aabb.min.y, aabb.min.z, aabb.max.x, aabb.max.y, aabb.max.z);
            if (push > 0) {
                pushPlayerByPiston(dx * push, dy * push, dz * push, bx, by, bz);
                if (isSlimeBlock) {
                    if (dx !== 0) pl.velocity.x = applySlimeAxisVelocity(pl.velocity.x, dx, 1.0);
                    if (dy !== 0) {
                        pl.velocity.y = applySlimeAxisVelocity(pl.velocity.y, dy, 1.0);
                        if (dy > 0) pl.onGround = false;
                    }
                    if (dz !== 0) pl.velocity.z = applySlimeAxisVelocity(pl.velocity.z, dz, 1.0);
                    resetPlayerFallDistance();
                }
            }
        }

        // 2. 近傍モブ
        const entMgr = getEntityManager();
        if (entMgr) {
            entMgr.forEachEntityInBox(_pMinX, _pMinY, _pMinZ, _pMaxX, _pMaxY, _pMaxZ, pushMobInCell);
        }

        // 3. ドロップアイテム
        const itemMgr = getItemEntityManager();
        const items = itemMgr ? itemMgr.items : null;
        if (items) {
            for (let i = 0; i < items.length; i++) {
                const it = items[i];
                if (!it) continue;
                const push = computePushAmount(it.x - 0.125, it.y, it.z - 0.125, it.x + 0.125, it.y + 0.25, it.z + 0.125);
                if (push <= 0) continue;
                it.x += dx * push;
                it.y += dy * push;
                it.z += dz * push;
                if (isSlimeBlock) {
                    if (dx !== 0) it.vx = applySlimeAxisVelocity(it.vx, dx, 0.85);
                    if (dy !== 0) it.vy = applySlimeAxisVelocity(it.vy, dy, 0.85);
                    if (dz !== 0) it.vz = applySlimeAxisVelocity(it.vz, dz, 0.85);
                } else if (dy > 0 && Number.isFinite(it.vy) && it.vy < 0) {
                    it.vy = 0;
                }
            }
        }

        // 4. 矢などの投射物
        const projectiles = entMgr ? entMgr.projectiles : null;
        if (projectiles) {
            for (let i = 0; i < projectiles.length; i++) {
                const pr = projectiles[i];
                if (!pr) continue;
                const push = computePushAmount(pr.x - 0.15, pr.y - 0.15, pr.z - 0.15, pr.x + 0.15, pr.y + 0.15, pr.z + 0.15);
                if (push <= 0) continue;
                pr.x += dx * push;
                pr.y += dy * push;
                pr.z += dz * push;
                if ("inGround" in pr) pr.inGround = false;
                if (isSlimeBlock) {
                    if (dx !== 0) pr.vx = applySlimeAxisVelocity(pr.vx, dx, 1.0);
                    if (dy !== 0) pr.vy = applySlimeAxisVelocity(pr.vy, dy, 1.0);
                    if (dz !== 0) pr.vz = applySlimeAxisVelocity(pr.vz, dz, 1.0);
                } else if (dy > 0 && Number.isFinite(pr.vy) && pr.vy < 0) {
                    pr.vy = 0;
                }
            }
        }
    }

    return function pushEntitiesForMovingBlock(mb) {
        if (!mb || mb.isSourcePiston) return;
        const dx = mb.dx | 0;
        const dy = mb.dy | 0;
        const dz = mb.dz | 0;
        if (dx === 0 && dy === 0 && dz === 0) return;
        if (!computeMovingBlockBounds(mb, _mbBoundsOut)) return;

        const bId = getRawBlockId(mb.movedRaw);
        const isSlime = !mb.isHead && !!(blockConfigFastArray[bId] && blockConfigFastArray[bId].isSlimeBlock === true);
        pushEntitiesOutOfPistonBox(
            mb.x, mb.y, mb.z,
            _mbBoundsOut.minX, _mbBoundsOut.minY, _mbBoundsOut.minZ,
            _mbBoundsOut.maxX, _mbBoundsOut.maxY, _mbBoundsOut.maxZ,
            dx, dy, dz, isSlime
        );
    };
}