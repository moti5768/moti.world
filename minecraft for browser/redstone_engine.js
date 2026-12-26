"use strict";

import {
    MOUNT_SUPPORT_DX, MOUNT_SUPPORT_DY, MOUNT_SUPPORT_DZ,
    DIRECTION_VECTORS,
    getBlockStateProp, getBlockStateRawProp, setBlockStateProp, hasBlockStateProp,
    getRawBlockId, getRawLocalState, packRawBlock
} from './blockstate.js';
import { BLOCK_TYPES, SUPPORT_TYPES, canSupportTop, canSupportSide } from './blocks.js';
import { encodeWorldBlockKey as encodeBlockKey } from './world/tick_scheduler.js';

/* ======================================================
   【レッドストーン信号伝播エンジン】(redstone_engine.js)
   - Minecraft Java Edition 強/弱動力モデル準拠
   - 2フェーズ ワイヤーネットワーク再解決（リング配線のゴースト電力防止）
   - トーチ(NOTゲート: 2ticks) / リピーター(2,4,6,8ticks + ロック) / コンパレーターの遅延駆動
   - ピストン準接続(QC/BUD)・移動中ブロック(Block 36)除外・距離2通知対応
   - 統一支持 API (canSupportTop / canSupportSide) 連携による段差ワイヤー接続
   ====================================================== */

export const REPEATER_OUT_DX = new Int8Array([1, 0, -1, 0]);
export const REPEATER_OUT_DZ = new Int8Array([0, -1, 0, 1]);
// トリップワイヤーフック facing(0:north,1:east,2:south,3:west) の取り付け先（背面）方向
const HOOK_BACK_DX = new Int8Array([0, -1, 0, 1]);
const HOOK_BACK_DZ = new Int8Array([1, 0, -1, 0]);
// Java Edition NeighborUpdater.UPDATE_ORDER 完全準拠: WEST(-X), EAST(+X), NORTH(-Z), SOUTH(+Z)
export const RS_HORIZ_DX = new Int8Array([-1, 1, 0, 0]);
export const RS_HORIZ_DZ = new Int8Array([0, 0, -1, 1]);

// Java Edition NeighborUpdater.UPDATE_ORDER 完全準拠: WEST(-X), EAST(+X), DOWN(-Y), UP(+Y), NORTH(-Z), SOUTH(+Z)
const DIR6_DX = new Int8Array([-1, 1, 0, 0, 0, 0]);
const DIR6_DY = new Int8Array([0, 0, -1, 1, 0, 0]);
const DIR6_DZ = new Int8Array([0, 0, 0, 0, -1, 1]);

// Java Edition EnumFacing.values() 完全準拠: DOWN(-Y), UP(+Y), NORTH(-Z), SOUTH(+Z), WEST(-X), EAST(+X)
// (BlockRedstoneTorch#onBlockAdded / breakBlock 等の外側ループ順)
const FACING6_DX = new Int8Array([0, 0, 0, 0, -1, 1]);
const FACING6_DY = new Int8Array([-1, 1, 0, 0, 0, 0]);
const FACING6_DZ = new Int8Array([0, 0, -1, 1, 0, 0]);

// Java Edition 更新順に沿ったマンハッタン距離2(25点)・距離3(63点)の事前計算オフセットテーブル
function buildManhattanOffsets(maxDist) {
    const out = [];
    const seen = new Set();
    const push = (dx, dy, dz) => {
        const k = ((dx + 4) << 8) | ((dy + 4) << 4) | (dz + 4);
        if (seen.has(k)) return;
        seen.add(k);
        out.push(dx, dy, dz);
    };
    push(0, 0, 0);
    for (let i = 0; i < 6; i++) push(DIR6_DX[i], DIR6_DY[i], DIR6_DZ[i]);
    if (maxDist >= 2) {
        for (let i = 0; i < 6; i++) {
            for (let j = 0; j < 6; j++) {
                push(DIR6_DX[i] + DIR6_DX[j], DIR6_DY[i] + DIR6_DY[j], DIR6_DZ[i] + DIR6_DZ[j]);
            }
        }
    }
    if (maxDist >= 3) {
        for (let dx = -2; dx <= 2; dx++) {
            for (let dy = -2; dy <= 2; dy++) {
                for (let dz = -2; dz <= 2; dz++) {
                    if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) <= maxDist) push(dx, dy, dz);
                }
            }
        }
    }
    return new Int8Array(out);
}
const MANHATTAN_DIST2 = buildManhattanOffsets(2);
const MANHATTAN_DIST3 = buildManhattanOffsets(3);

const WIRE_CONN_DX = new Int8Array([0, 0, 1, -1]); // N, S, E, W
const WIRE_CONN_DZ = new Int8Array([-1, 1, 0, 0]);
const WIRE_CONN_BITS = new Int8Array([3, 2, 1, 0]);
const WIRE_CONN_OPP_FACE = Object.freeze(['south', 'north', 'west', 'east']);

const TORCH_BURNOUT_WINDOW = 60;    // RECENT_TOGGLE_TIMER = 60 ticks (3秒)
const TORCH_BURNOUT_LIMIT = 8;      // MAX_RECENT_TOGGLES = 8 回
const MAX_WIRE_NODES = 1024;

export function createRedstoneEngine(deps) {
    const {
        chunkHeight = 256,
        isRedstoneConductive,
        blockConfigFastArray,
        getWorldRawLoaded,
        setBlockFromWorldTick,
        setWorldBlock = null,
        notifyWorldBlockChanged = null,
        isCoordInTransit = null,
        canActivateChunk = null,
        tickScheduler,
        getCurrentTick = () => 0,
        onTorchBurnout = null,
        isEntityOnBlock = () => false,
        countEntitiesOnBlock = null,
        isArrowPressingButton = () => false,
        onIgniteTnt = null,
        getBlockEntity = null,
        ensureBlockEntity = null,
        getContainerAnalogSignal = null,
        getTrappedChestPower = null,
        computeDaylightPower = null,
        getSoundEngine = null
    } = deps;

    const _torchToggleHistory = new Map(); // Map<coordKey, { x, y, z, ticks: number[] }>

    const _wireX = new Int32Array(MAX_WIRE_NODES);
    const _wireY = new Int32Array(MAX_WIRE_NODES);
    const _wireZ = new Int32Array(MAX_WIRE_NODES);
    const _wireOldPower = new Uint8Array(MAX_WIRE_NODES);
    const _wireNewPower = new Uint8Array(MAX_WIRE_NODES);
    const _wireVisited = new Map();

    const _bfsQueue = new Int32Array(MAX_WIRE_NODES * 4);
    const _deviceCoordsX = new Int32Array(512);
    const _deviceCoordsY = new Int32Array(512);
    const _deviceCoordsZ = new Int32Array(512);
    const _deviceVisited = new Set();
    const _pistonWaveVisited = new Set();
    const _risingWaveVisited = new Set();

    const customRoles = new Map();
    let _isResolving = false;
    const _pendingResolveOrigins = [];

    // ======================================================
    // 1. 焼き切れ履歴管理 (Java Edition RedstoneTorchBlock 準拠)
    // ======================================================
    function pruneTorchToggles(wx, wy, wz, currentTick) {
        const key = encodeBlockKey(wx, wy, wz);
        const entry = _torchToggleHistory.get(key);
        if (!entry) return null;

        const list = entry.ticks;
        let writeIdx = 0;
        for (let i = 0; i < list.length; i++) {
            if ((currentTick - list[i]) <= TORCH_BURNOUT_WINDOW) {
                list[writeIdx++] = list[i];
            }
        }
        list.length = writeIdx;
        if (list.length === 0) {
            _torchToggleHistory.delete(key);
            return null;
        }
        return entry;
    }

    function isTorchToggledTooFrequently(wx, wy, wz, currentTick, addToggle) {
        let entry = pruneTorchToggles(wx, wy, wz, currentTick);
        if (addToggle) {
            if (!entry) {
                entry = { x: wx, y: wy, z: wz, ticks: [] };
                _torchToggleHistory.set(encodeBlockKey(wx, wy, wz), entry);
            }
            entry.ticks.push(currentTick);
        }
        return entry !== null && entry.ticks.length >= TORCH_BURNOUT_LIMIT;
    }

    function clearTorchBurnout(wx, wy, wz) {
        _torchToggleHistory.delete(encodeBlockKey(wx, wy, wz));
    }

    function exportBurnoutState() {
        const nowTick = getCurrentTick();
        const histories = [];
        for (const entry of _torchToggleHistory.values()) {
            const ages = [];
            for (let i = 0; i < entry.ticks.length; i++) {
                const age = nowTick - entry.ticks[i];
                if (age >= 0 && age <= TORCH_BURNOUT_WINDOW) ages.push(age);
            }
            if (ages.length > 0) histories.push({ x: entry.x, y: entry.y, z: entry.z, ages });
        }
        return { histories };
    }

    function importBurnoutState(state) {
        _torchToggleHistory.clear();
        if (!state || !Array.isArray(state.histories)) return;

        const nowTick = getCurrentTick();
        for (let i = 0; i < state.histories.length; i++) {
            const h = state.histories[i];
            if (!h || !Array.isArray(h.ages) || h.ages.length === 0) continue;
            const ticks = [];
            for (let j = 0; j < h.ages.length; j++) {
                const age = h.ages[j] | 0;
                if (age >= 0 && age <= TORCH_BURNOUT_WINDOW) ticks.push(nowTick - age);
            }
            if (ticks.length > 0) {
                const x = h.x | 0, y = h.y | 0, z = h.z | 0;
                _torchToggleHistory.set(encodeBlockKey(x, y, z), { x, y, z, ticks });
            }
        }
    }

    // ======================================================
    // 2. 基本ブロック参照・導体判定・ワイヤー接続
    // ======================================================
    function getRaw(wx, wy, wz) {
        if (wy < 0 || wy >= chunkHeight) return 0;
        if (isCoordInTransit && isCoordInTransit(wx, wy, wz)) return 0;
        const r = getWorldRawLoaded(wx, wy, wz);
        return r < 0 ? 0 : r;
    }

    function isRawConductive(raw) {
        if (raw <= 0) return false;
        const id = getRawBlockId(raw);
        if (isRedstoneConductive[id] === 1) return true;
        const cfg = blockConfigFastArray[id];
        return !!(
            cfg &&
            cfg.isSlab === true &&
            hasBlockStateProp(id, "type") &&
            getBlockStateProp(id, getRawLocalState(raw), "type") === "double"
        );
    }

    function isRedstoneConductor(wx, wy, wz) {
        return isRawConductive(getRaw(wx, wy, wz));
    }

    function isDeviceScheduled(wx, wy, wz) {
        return typeof tickScheduler.hasScheduled === "function"
            && tickScheduler.hasScheduled(wx, wy, wz, "redstone_device");
    }

    function canWireConnectToBlock(nRaw, dx, dz) {
        const nId = getRawBlockId(nRaw);
        const nCfg = blockConfigFastArray[nId];
        const mode = nCfg && nCfg.redstoneConnectsWire;
        if (!mode) return false;
        if (mode === "axis") {
            const rot = getRawLocalState(nRaw) & 3;
            const rdx = REPEATER_OUT_DX[rot];
            const rdz = REPEATER_OUT_DZ[rot];
            return (dx === rdx && dz === rdz) || (dx === -rdx && dz === -rdz);
        }
        if (mode === "back") {
            // 背面（出力面）の1方向のみ接続（オブザーバー等の方向性出力ブロック用）
            const v = DIRECTION_VECTORS[getBlockStateProp(nId, getRawLocalState(nRaw), "facing")];
            return !!(v && v.dy === 0 && dx === v.dx && dz === v.dz);
        }
        return true;
    }

    /**
     * 8bit ワイヤー接続マスク（下位4bit: 水平NSEW / 上位4bit: 1段上への壁登りNSEW）
     * Java Edition RedStoneWireBlock#getConnectingSide 準拠:
     * - 隣ブロック上面が RIGID 支持可能（不透明・ガラス・グロウストーン・上付きスラブ・ホッパー等）なら1段上へ接続
     * - 隣ブロックのこちら向き側面が FULL 支持可能なら壁登り線 (bit+4) も描画
     */
    function getWireConnectionMask(lx, ly, lz, getRawFn = getRaw) {
        let mask = 0;
        const aboveRaw = (ly < chunkHeight - 1) ? getRawFn(lx, ly + 1, lz) : 0;
        const canClimbUp = !isRawConductive(aboveRaw);

        for (let i = 0; i < 4; i++) {
            const dx = WIRE_CONN_DX[i];
            const dz = WIRE_CONN_DZ[i];
            const nx = lx + dx;
            const nz = lz + dz;
            const bit = WIRE_CONN_BITS[i];
            const sameRaw = getRawFn(nx, ly, nz);

            if (canWireConnectToBlock(sameRaw, dx, dz)) {
                mask |= (1 << bit);
                continue;
            }

            if (
                canClimbUp &&
                ly < chunkHeight - 1 &&
                getRawBlockId(getRawFn(nx, ly + 1, nz)) === BLOCK_TYPES.REDSTONE_WIRE &&
                canSupportTop(nx, ly, nz, SUPPORT_TYPES.RIGID, null, getRawFn)
            ) {
                mask |= (1 << bit);
                if (canSupportSide(nx, ly, nz, WIRE_CONN_OPP_FACE[i], SUPPORT_TYPES.FULL, null, getRawFn)) {
                    mask |= (1 << (bit + 4));
                }
                continue;
            }

            if (ly > 0 && !isRawConductive(sameRaw) && getRawBlockId(getRawFn(nx, ly - 1, nz)) === BLOCK_TYPES.REDSTONE_WIRE) {
                mask |= (1 << bit);
            }
        }
        return mask;
    }

    function doesWirePointTowards(wx, wy, wz, tx, tz) {
        const mask = getWireConnectionMask(wx, wy, wz, getRaw) & 0xF;
        if (mask === 0) return true;

        const dx = tx - wx;
        const dz = tz - wz;
        let dirBit = 0;
        if (dz === -1) dirBit = 8;
        else if (dz === 1) dirBit = 4;
        else if (dx === 1) dirBit = 2;
        else if (dx === -1) dirBit = 1;
        else return false;

        if ((mask & dirBit) !== 0) return true;
        const oppositeBit = (dirBit === 8) ? 4 : (dirBit === 4) ? 8 : (dirBit === 2) ? 1 : 2;
        return mask === oppositeBit;
    }

    // ======================================================
    // 3. 信号強度計算（強動力・弱動力・ダイオード・ピストンQC）
    // ======================================================
    function getComparatorOutputAt(wx, wy, wz) {
        if (typeof getBlockEntity === "function") {
            const be = getBlockEntity(wx, wy, wz);
            if (be && be.type === "minecraft:comparator" && be.data) {
                const v = be.data.outputSignal | 0;
                return v < 0 ? 0 : (v > 15 ? 15 : v);
            }
        }
        const raw = getRaw(wx, wy, wz);
        const id = getRawBlockId(raw);
        if (id > 0 && hasBlockStateProp(id, "powered")) {
            return getBlockStateProp(id, getRawLocalState(raw), "powered") ? 15 : 0;
        }
        return 0;
    }

    function getDirectStrongPowerTo(sx, sy, sz, tx, ty, tz, targetIsConductor = false) {
        const raw = getRaw(sx, sy, sz);
        const id = getRawBlockId(raw);
        const meta = getRawLocalState(raw);
        const cfg = blockConfigFastArray[id];
        if (!cfg) return 0;

        if (cfg.redstonePowerOutput > 0) {
            return targetIsConductor ? 0 : cfg.redstonePowerOutput;
        }

        const role = cfg.redstoneRole;
        if (role === "lever" || role === "button") {
            if (!getBlockStateProp(id, meta, "powered")) return 0;
            if (!targetIsConductor) return 15;
            const mount = Math.min(getBlockStateRawProp(id, meta, "mount"), 5);
            return (
                tx === sx + MOUNT_SUPPORT_DX[mount] &&
                ty === sy + MOUNT_SUPPORT_DY[mount] &&
                tz === sz + MOUNT_SUPPORT_DZ[mount]
            ) ? 15 : 0;
        }

        if (role === "pressure_plate") {
            const sig = cfg.plateMaxWeight > 0
                ? (getBlockStateProp(id, meta, "power") | 0)
                : (getBlockStateProp(id, meta, "powered") ? 15 : 0);
            if (sig <= 0) return 0;
            return targetIsConductor ? ((tx === sx && ty === sy - 1 && tz === sz) ? sig : 0) : sig;
        }

        if (role === "trapped_chest") {
            const sig = typeof getTrappedChestPower === "function" ? (getTrappedChestPower(sx, sy, sz) | 0) : 0;
            if (sig <= 0) return 0;
            return targetIsConductor ? ((tx === sx && ty === sy - 1 && tz === sz) ? sig : 0) : sig;
        }

        if (role === "tripwire_hook") {
            if (!getBlockStateProp(id, meta, "powered")) return 0;
            if (!targetIsConductor) return 15;
            const fIdx = getBlockStateRawProp(id, meta, "facing") & 3;
            return (tx === sx + HOOK_BACK_DX[fIdx] && ty === sy && tz === sz + HOOK_BACK_DZ[fIdx]) ? 15 : 0;
        }

        if (role === "torch") {
            if (!getBlockStateProp(id, meta, "lit")) return 0;
            const mount = Math.min(getBlockStateRawProp(id, meta, "mount"), 4);
            if (
                tx === sx + MOUNT_SUPPORT_DX[mount] &&
                ty === sy + MOUNT_SUPPORT_DY[mount] &&
                tz === sz + MOUNT_SUPPORT_DZ[mount]
            ) {
                return 0;
            }
            return targetIsConductor ? ((tx === sx && ty === sy + 1 && tz === sz) ? 15 : 0) : 15;
        }

        if (role === "repeater" && cfg.repeaterPowered) {
            const rot = getBlockStateRawProp(id, meta, "facing");
            return (tx === sx + REPEATER_OUT_DX[rot] && ty === sy && tz === sz + REPEATER_OUT_DZ[rot]) ? 15 : 0;
        }

        if (role === "comparator") {
            const outSig = getComparatorOutputAt(sx, sy, sz);
            if (outSig <= 0) return 0;
            const rot = getBlockStateRawProp(id, meta, "facing");
            return (tx === sx + REPEATER_OUT_DX[rot] && ty === sy && tz === sz + REPEATER_OUT_DZ[rot]) ? outSig : 0;
        }

        if (role === "daylight_detector") {
            // Java Edition 準拠: 全6方向へ弱動力(0..15)のみ出力し、隣接導体は強動力化しない
            return targetIsConductor ? 0 : (getBlockStateProp(id, meta, "power") | 0);
        }

        if (role === "observer") {
            // Java Edition 準拠: 背面(facing の逆方向)のみ強動力15を出力（隣接導体も強動力化）
            if (!getBlockStateProp(id, meta, "powered")) return 0;
            const v = DIRECTION_VECTORS[getBlockStateProp(id, meta, "facing")];
            return (v && tx === sx - v.dx && ty === sy - v.dy && tz === sz - v.dz) ? 15 : 0;
        }

        const custom = customRoles.get(role);
        if (custom && typeof custom.getStrongPowerTo === "function") {
            const v = custom.getStrongPowerTo({
                sx, sy, sz, tx, ty, tz, id, meta, cfg, targetIsConductor, engine: api
            }) | 0;
            return v < 0 ? 0 : (v > 15 ? 15 : v);
        }

        return 0;
    }

    function getConductorStrongPower(cx, cy, cz) {
        if (!isRedstoneConductor(cx, cy, cz)) return 0;
        let maxP = 0;
        for (let i = 0; i < 6; i++) {
            const p = getDirectStrongPowerTo(cx + DIR6_DX[i], cy + DIR6_DY[i], cz + DIR6_DZ[i], cx, cy, cz, true);
            if (p > maxP) maxP = p;
            if (maxP === 15) return 15;
        }
        return maxP;
    }

    function getConductorAnyPower(cx, cy, cz, excludeX = 0x7FFFFFFF, excludeY = 0x7FFFFFFF, excludeZ = 0x7FFFFFFF) {
        if (!isRedstoneConductor(cx, cy, cz)) return 0;

        let maxP = getConductorStrongPower(cx, cy, cz);
        if (maxP === 15) return 15;

        const upRaw = getRaw(cx, cy + 1, cz);
        if (getRawBlockId(upRaw) === BLOCK_TYPES.REDSTONE_WIRE && !(cx === excludeX && (cy + 1) === excludeY && cz === excludeZ)) {
            const wp = getRawLocalState(upRaw) & 0xF;
            if (wp > maxP) maxP = wp;
        }

        for (let d = 0; d < 4; d++) {
            const nx = cx + RS_HORIZ_DX[d];
            const nz = cz + RS_HORIZ_DZ[d];
            if (nx === excludeX && cy === excludeY && nz === excludeZ) continue;
            const nRaw = getRaw(nx, cy, nz);
            if (getRawBlockId(nRaw) === BLOCK_TYPES.REDSTONE_WIRE) {
                const wp = getRawLocalState(nRaw) & 0xF;
                if (wp > maxP && doesWirePointTowards(nx, cy, nz, cx, cz)) maxP = wp;
            }
        }
        return maxP;
    }

    /**
     * 隣接セル (wx+dx, wy+dy, wz+dz) から (wx, wy, wz) へ伝わる最大信号強度 (0..15)
     */
    function getPowerFromNeighbor(wx, wy, wz, dx, dy, dz) {
        const nx = wx + dx, ny = wy + dy, nz = wz + dz;
        if (ny < 0 || ny >= chunkHeight) return 0;

        let maxP = getDirectStrongPowerTo(nx, ny, nz, wx, wy, wz, false);
        if (maxP === 15) return 15;

        const nRaw = getRaw(nx, ny, nz);
        if (getRawBlockId(nRaw) === BLOCK_TYPES.REDSTONE_WIRE) {
            const wp = getRawLocalState(nRaw) & 0xF;
            if (wp > maxP && (dy === 1 || (dy === 0 && doesWirePointTowards(nx, ny, nz, wx, wz)))) {
                maxP = wp;
            }
        } else if (isRawConductive(nRaw)) {
            const cp = getConductorAnyPower(nx, ny, nz, wx, wy, wz);
            if (cp > maxP) maxP = cp;
        }
        return maxP;
    }

    function isSupportBlockPowered(sx, sy, sz, torchX, torchY, torchZ) {
        const sCfg = blockConfigFastArray[getRawBlockId(getRaw(sx, sy, sz))];
        if (sCfg && sCfg.redstonePowerOutput > 0) return true;
        return getConductorAnyPower(sx, sy, sz, torchX, torchY, torchZ) > 0;
    }

    function getTotalPowerAt(wx, wy, wz) {
        let maxP = isRedstoneConductor(wx, wy, wz) ? getConductorAnyPower(wx, wy, wz) : 0;
        if (maxP === 15) return 15;

        for (let i = 0; i < 6; i++) {
            const p = getPowerFromNeighbor(wx, wy, wz, DIR6_DX[i], DIR6_DY[i], DIR6_DZ[i]);
            if (p > maxP) maxP = p;
            if (maxP === 15) return 15;
        }
        return maxP;
    }

    function getExternalWireInputPower(wx, wy, wz) {
        let maxP = 0;
        for (let i = 0; i < 6; i++) {
            const nx = wx + DIR6_DX[i], ny = wy + DIR6_DY[i], nz = wz + DIR6_DZ[i];
            const direct = getDirectStrongPowerTo(nx, ny, nz, wx, wy, wz, false);
            if (direct > maxP) maxP = direct;
            if (isRedstoneConductor(nx, ny, nz)) {
                const cp = getConductorStrongPower(nx, ny, nz);
                if (cp > maxP) maxP = cp;
            }
            if (maxP === 15) return 15;
        }
        return maxP;
    }

    /**
     * 左右側面にあるダイオード（リピーター・コンパレーター）および任意でワイヤー・RSブロックからの最大信号強度
     * diodesOnly=true でリピーター側面ロック判定、false でコンパレーター側面制御入力に共用
     */
    function getSideControlSignal(cx, cy, cz, rot, diodesOnly) {
        let maxSide = 0;
        for (let i = 0; i < 2; i++) {
            const sr = (rot + (i === 0 ? 1 : 3)) & 3;
            const sx = cx + REPEATER_OUT_DX[sr];
            const sz = cz + REPEATER_OUT_DZ[sr];
            const sRaw = getRaw(sx, cy, sz);
            const sId = getRawBlockId(sRaw);
            const sCfg = blockConfigFastArray[sId];
            if (!sCfg) continue;

            let sVal = 0;
            if (!diodesOnly && sCfg.redstonePowerOutput > 0) {
                sVal = sCfg.redstonePowerOutput;
            } else if (!diodesOnly && sId === BLOCK_TYPES.REDSTONE_WIRE) {
                sVal = getRawLocalState(sRaw) & 0xF;
            } else if (sCfg.redstoneRole === "repeater" && sCfg.repeaterPowered) {
                const sOutRot = getBlockStateRawProp(sId, getRawLocalState(sRaw), "facing");
                if (sx + REPEATER_OUT_DX[sOutRot] === cx && sz + REPEATER_OUT_DZ[sOutRot] === cz) sVal = 15;
            } else if (sCfg.redstoneRole === "comparator") {
                const sOutRot = getBlockStateRawProp(sId, getRawLocalState(sRaw), "facing");
                if (sx + REPEATER_OUT_DX[sOutRot] === cx && sz + REPEATER_OUT_DZ[sOutRot] === cz) {
                    sVal = getComparatorOutputAt(sx, cy, sz);
                }
            }

            if (sVal > maxSide) maxSide = sVal;
            if (maxSide === 15) return 15;
        }
        return maxSide;
    }

    function isRepeaterReceivingInput(rx, ry, rz, rot) {
        return getPowerFromNeighbor(rx, ry, rz, -REPEATER_OUT_DX[rot], 0, -REPEATER_OUT_DZ[rot]) > 0;
    }

    function isRepeaterLocked(rx, ry, rz, rot) {
        return getSideControlSignal(rx, ry, rz, rot, true) > 0;
    }

    function clampSignal(v) {
        const n = v | 0;
        return n < 0 ? 0 : (n > 15 ? 15 : n);
    }

    function getComparatorInputSignal(cx, cy, cz, rot) {
        const dx = REPEATER_OUT_DX[rot];
        const dz = REPEATER_OUT_DZ[rot];
        const bx = cx - dx;
        const bz = cz - dz;
        const bRaw = getRaw(bx, cy, bz);
        const bId = getRawBlockId(bRaw);

        let sig = (bId === BLOCK_TYPES.REDSTONE_WIRE)
            ? (getRawLocalState(bRaw) & 0xF)
            : getDirectStrongPowerTo(bx, cy, bz, cx, cy, cz, false);

        if (sig === 0 && bId !== BLOCK_TYPES.REDSTONE_WIRE && isRawConductive(bRaw)) {
            sig = getConductorAnyPower(bx, cy, bz, cx, cy, cz);
        }

        if (typeof getContainerAnalogSignal === "function") {
            const directAnalog = getContainerAnalogSignal(bx, cy, bz);
            if (directAnalog >= 0) return clampSignal(directAnalog);
            if (sig < 15 && isRawConductive(bRaw)) {
                const throughAnalog = getContainerAnalogSignal(bx - dx, cy, bz - dz);
                if (throughAnalog >= 0) return clampSignal(throughAnalog);
            }
        }
        return clampSignal(sig);
    }

    function calculateComparatorOutput(cx, cy, cz, rot, isSubtract) {
        const rear = getComparatorInputSignal(cx, cy, cz, rot);
        if (rear === 0) return 0;
        const side = getSideControlSignal(cx, cy, cz, rot, false);
        return isSubtract ? (rear > side ? (rear - side) : 0) : (rear >= side ? rear : 0);
    }

    function isFacingDiode(rx, ry, rz, rot) {
        const oRaw = getRaw(rx + REPEATER_OUT_DX[rot], ry, rz + REPEATER_OUT_DZ[rot]);
        const oId = getRawBlockId(oRaw);
        const oCfg = blockConfigFastArray[oId];
        if (!oCfg || (oCfg.redstoneRole !== "repeater" && oCfg.redstoneRole !== "comparator")) return false;
        return getBlockStateRawProp(oId, getRawLocalState(oRaw), "facing") !== ((rot + 2) & 3);
    }

    // Java Edition 1.10 準拠:
    // - リピーター: ダイオード向き(-3) / 消灯(-2) / 点灯(-1)
    // - コンパレーター: ダイオード向き(-1) / 通常(0)
    function getDiodeTickPriority(rx, ry, rz, rot, currentPowered) {
        if (isFacingDiode(rx, ry, rz, rot)) return -3;
        return currentPowered ? -2 : -1;
    }

    function getComparatorTickPriority(cx, cy, cz, rot) {
        return isFacingDiode(cx, cy, cz, rot) ? -1 : 0;
    }

    // Java Edition 1.10 準拠:
    // 1. 本体位置の「前面方向 (fdx, fdy, fdz) を除く 5 方向」からの給電を確認
    // 2. 1マス上 (wx, wy + 1, wz) の周囲方向（直下のピストン本体 (0, -1, 0) を除く）で準接続(QC)を確認
    function getPistonSignalAt(wx, wy, wz, fdx = 0x7F, fdy = 0x7F, fdz = 0x7F) {
        for (let i = 0; i < 6; i++) {
            const dx = DIR6_DX[i], dy = DIR6_DY[i], dz = DIR6_DZ[i];
            if (dx === fdx && dy === fdy && dz === fdz) continue;
            if (getPowerFromNeighbor(wx, wy, wz, dx, dy, dz) > 0) return 15;
        }
        const upY = wy + 1;
        if (upY < chunkHeight) {
            for (let i = 0; i < 6; i++) {
                const dx = DIR6_DX[i], dy = DIR6_DY[i], dz = DIR6_DZ[i];
                if (dx === 0 && dy === -1 && dz === 0) continue;
                if (getPowerFromNeighbor(wx, upY, wz, dx, dy, dz) > 0) return 15;
            }
        }
        return 0;
    }

    // ======================================================
    // 4. デバイス評価・ネットワーク解決・予約 Tick 処理
    // ======================================================
    function buildDeviceUpdateContext(wx, wy, wz, id, meta, cfg) {
        return {
            x: wx, y: wy, z: wz, id, meta, cfg,
            power: getTotalPowerAt(wx, wy, wz),
            currentTick: getCurrentTick(),
            getRaw,
            setBlock: setBlockFromWorldTick,
            setWorldBlock: setWorldBlock || setBlockFromWorldTick,
            notifyBlock: notifyWorldBlockChanged,
            scheduleTick: (delay, priority = 0, payload = 0) =>
                tickScheduler.schedule(wx, wy, wz, delay, "redstone_device", priority, payload),
            scheduleTypedTick: (delay, type, priority = 0, payload = 0) =>
                tickScheduler.schedule(wx, wy, wz, delay, type, priority, payload),
            engine: api
        };
    }

    function evaluateDevice(wx, wy, wz) {
        const raw = getRaw(wx, wy, wz);
        const id = getRawBlockId(raw);
        const meta = getRawLocalState(raw);
        const cfg = blockConfigFastArray[id];
        if (!cfg || !cfg.redstoneDevice) return;

        const role = cfg.redstoneRole;
        if (role === "lamp") {
            const powered = getTotalPowerAt(wx, wy, wz) > 0;
            if (getBlockStateProp(id, meta, "lit") !== powered) {
                if (powered) {
                    // Java Edition 1.10.2 BlockRedstoneLight 準拠: 点灯はフラグ2（周囲ピストン等へのNC更新なし）
                    setBlockFromWorldTick(wx, wy, wz, packRawBlock(id, setBlockStateProp(id, meta, "lit", true)));
                } else if (!isDeviceScheduled(wx, wy, wz)) {
                    tickScheduler.schedule(wx, wy, wz, 4, "redstone_device", 0, 0);
                }
            }
            return;
        }

        if (role === "tnt") {
            if (getTotalPowerAt(wx, wy, wz) > 0 && typeof onIgniteTnt === "function") {
                onIgniteTnt(wx, wy, wz, 80);
            }
            return;
        }

        if (role === "button" || role === "pressure_plate" || role === "tripwire_hook" || role === "tripwire" || role === "observer") return;

        if (role === "torch") {
            const mount = Math.min(getBlockStateRawProp(id, meta, "mount"), 4);
            const targetLit = !isSupportBlockPowered(
                wx + MOUNT_SUPPORT_DX[mount], wy + MOUNT_SUPPORT_DY[mount], wz + MOUNT_SUPPORT_DZ[mount],
                wx, wy, wz
            );
            if (getBlockStateProp(id, meta, "lit") !== targetLit && !isDeviceScheduled(wx, wy, wz)) {
                tickScheduler.schedule(wx, wy, wz, 2, "redstone_device", 0, targetLit ? 1 : 0);
            }
            return;
        }

        if (role === "repeater") {
            const rot = getBlockStateRawProp(id, meta, "facing");
            const locked = isRepeaterLocked(wx, wy, wz, rot);
            let curMeta = meta;
            if (hasBlockStateProp(id, "locked") && getBlockStateProp(id, curMeta, "locked") !== locked) {
                curMeta = setBlockStateProp(id, curMeta, "locked", locked);
                setBlockFromWorldTick(wx, wy, wz, packRawBlock(id, curMeta));
            }
            if (locked) return;

            const currentPowered = !!cfg.repeaterPowered;
            const targetPowered = isRepeaterReceivingInput(wx, wy, wz, rot);
            if (currentPowered !== targetPowered && !isDeviceScheduled(wx, wy, wz)) {
                tickScheduler.schedule(
                    wx, wy, wz,
                    getBlockStateProp(id, curMeta, "delay"),
                    "redstone_device",
                    getDiodeTickPriority(wx, wy, wz, rot, currentPowered),
                    targetPowered ? 1 : 0
                );
            }
            return;
        }

        if (role === "comparator") {
            const rot = getBlockStateRawProp(id, meta, "facing");
            const currentPowered = !!getBlockStateProp(id, meta, "powered");
            const targetOut = calculateComparatorOutput(wx, wy, wz, rot, getBlockStateProp(id, meta, "mode") === "subtract");
            if ((targetOut !== getComparatorOutputAt(wx, wy, wz) || currentPowered !== (targetOut > 0)) && !isDeviceScheduled(wx, wy, wz)) {
                tickScheduler.schedule(
                    wx, wy, wz, 2, "redstone_device",
                    getComparatorTickPriority(wx, wy, wz, rot), 0
                );
            }
            return;
        }

        if (role === "daylight_detector") {
            if (typeof computeDaylightPower !== "function") return;
            const inverted = !!getBlockStateProp(id, meta, "inverted");
            const nextPower = clampSignal(computeDaylightPower(wx, wy, wz, inverted));
            const curPower = getBlockStateProp(id, meta, "power") | 0;
            if (nextPower !== curPower) {
                const nextMeta = setBlockStateProp(id, meta, "power", nextPower);
                if (setBlockFromWorldTick(wx, wy, wz, packRawBlock(id, nextMeta))) {
                    resolveFromOrigin(wx, wy, wz, raw);
                }
            }
            return;
        }

        const custom = customRoles.get(role);
        if (custom && typeof custom.evaluate === "function") {
            custom.evaluate(buildDeviceUpdateContext(wx, wy, wz, id, meta, cfg));
        } else if (typeof cfg.onRedstoneUpdate === "function") {
            cfg.onRedstoneUpdate(buildDeviceUpdateContext(wx, wy, wz, id, meta, cfg));
        }
    }

    // resolveSingleOrigin は _isResolving によりネストしないため、状態変数とヘルパーを1回だけ生成してゼロGC化
    let _wireCount = 0;
    let _devCount = 0;
    let _comparatorModeOutputChanged = false;
    let _hasRisingWires = false;
    let _risingWiresDone = false;
    let _maxRisingP = 0;
    let _minRisingP = 16;
    const _originRoleInfo = { cId: 0, pId: 0, activeId: 0, activeMeta: 0, role: null };

    function resolveOriginRoleInfo(curRaw, oldRaw) {
        const cId = getRawBlockId(curRaw);
        const cCfg = blockConfigFastArray[cId];
        const cRole = (cCfg && cCfg.redstoneRole) ? cCfg.redstoneRole : null;

        const pId = oldRaw > 0 ? getRawBlockId(oldRaw) : 0;
        const pCfg = pId > 0 ? blockConfigFastArray[pId] : null;
        const pRole = (pCfg && pCfg.redstoneRole) ? pCfg.redstoneRole : null;

        const usePrev = (cId === BLOCK_TYPES.SKY && pRole !== null);
        const activeRaw = usePrev ? oldRaw : curRaw;
        _originRoleInfo.cId = cId;
        _originRoleInfo.pId = pId;
        _originRoleInfo.activeId = getRawBlockId(activeRaw);
        _originRoleInfo.activeMeta = getRawLocalState(activeRaw);
        _originRoleInfo.role = usePrev ? pRole : cRole;
        return _originRoleInfo;
    }

    function isComparatorModeOnlyChange(cId, curRaw, pId, oldRaw) {
        return (cId === pId) && (
            getBlockStateProp(cId, getRawLocalState(curRaw), "mode") !==
            getBlockStateProp(pId, getRawLocalState(oldRaw), "mode")
        );
    }

    function pushDevice(x, y, z) {
        if (_devCount >= 512) return;
        const k = encodeBlockKey(x, y, z);
        if (_deviceVisited.has(k)) return;
        _deviceVisited.add(k);
        _deviceCoordsX[_devCount] = x;
        _deviceCoordsY[_devCount] = y;
        _deviceCoordsZ[_devCount] = z;
        _devCount++;
    }

    function addDevice(x, y, z) {
        if (y < 0 || y >= chunkHeight || _devCount >= 512) return;
        const raw = getRaw(x, y, z);
        const id = getRawBlockId(raw);
        const cfg = blockConfigFastArray[id];
        if (!cfg || !cfg.redstoneDevice) return;
        const role = cfg.redstoneRole;
        // Java Edition 1.10.2 準拠: ピストン・ドロッパー・ディスペンサー・トーチ・パワード/アクティベーターレールは
        // 距離3一括収集から除外し、実際のブロック更新(NC)到達範囲のみで評価する
        if (
            role === "piston" ||
            role === "dropper" ||
            role === "dispenser" ||
            role === "torch" ||
            role === "powered_rail" ||
            role === "activator_rail"
        ) return;
        pushDevice(x, y, z);
    }

    function addTorchAt(x, y, z) {
        if (y < 0 || y >= chunkHeight || _devCount >= 512) return;
        const cfg = blockConfigFastArray[getRawBlockId(getRaw(x, y, z))];
        if (!cfg || cfg.redstoneRole !== "torch") return;
        pushDevice(x, y, z);
    }

    function addTorchesAround(cx, cy, cz, includeCenter = false) {
        if (includeCenter) addTorchAt(cx, cy, cz);
        for (let i = 0; i < 6; i++) {
            addTorchAt(cx + DIR6_DX[i], cy + DIR6_DY[i], cz + DIR6_DZ[i]);
        }
    }

    // Java Edition 1.10.2 の各ブロック別 notifyNeighborsOfStateChange 到達範囲をトーチへ厳密適用
    function addTorchesForOrigin(bx, by, bz, curRaw, oldRaw) {
        addTorchesAround(bx, by, bz, true);

        const info = resolveOriginRoleInfo(curRaw, oldRaw);
        const { cId, pId, activeId, activeMeta, role } = info;

        if (role === "torch" || role === "wire") {
            for (let i = 0; i < 6; i++) {
                addTorchesAround(bx + FACING6_DX[i], by + FACING6_DY[i], bz + FACING6_DZ[i], false);
            }
            return;
        }
        if (role === "repeater") {
            // 遅延クリックのみ(cId === pId)は本体周囲6マスのみ、設置/破壊/ON-OFF変化時は出力先周囲6マスへも通知
            if (cId !== pId) {
                const rot = getBlockStateRawProp(activeId, activeMeta, "facing");
                addTorchesAround(bx + REPEATER_OUT_DX[rot], by, bz + REPEATER_OUT_DZ[rot], false);
            }
            return;
        }
        if (role === "comparator") {
            // モード切替のみ(compare⇔subtract)で出力変化なしは本体周囲6マスのみ、出力変化・設置/破壊時は出力先周囲6マスへも通知
            if (!isComparatorModeOnlyChange(cId, curRaw, pId, oldRaw) || _comparatorModeOutputChanged) {
                const rot = getBlockStateRawProp(activeId, activeMeta, "facing");
                addTorchesAround(bx + REPEATER_OUT_DX[rot], by, bz + REPEATER_OUT_DZ[rot], false);
            }
            return;
        }
        if (role === "observer") {
            const v = DIRECTION_VECTORS[getBlockStateProp(activeId, activeMeta, "facing")];
            if (v) addTorchesAround(bx - v.dx, by - v.dy, bz - v.dz, false);
            return;
        }
        if (role === "lever" || role === "button") {
            const mount = Math.min(getBlockStateRawProp(activeId, activeMeta, "mount"), 5);
            addTorchesAround(bx + MOUNT_SUPPORT_DX[mount], by + MOUNT_SUPPORT_DY[mount], bz + MOUNT_SUPPORT_DZ[mount], false);
            return;
        }
        if (role === "pressure_plate" || role === "detector_rail" || role === "trapped_chest") {
            addTorchesAround(bx, by - 1, bz, false);
            return;
        }
        if (role === "powered_rail" || role === "activator_rail") {
            addTorchesAround(bx, by - 1, bz, false);
            const shape = getBlockStateProp(activeId, activeMeta, "shape");
            if (typeof shape === "string" && shape.startsWith("ascending_")) {
                addTorchesAround(bx, by + 1, bz, false);
            }
            return;
        }
        if (role === "tripwire_hook") {
            const fIdx = getBlockStateRawProp(activeId, activeMeta, "facing") & 3;
            addTorchesAround(bx + HOOK_BACK_DX[fIdx], by, bz + HOOK_BACK_DZ[fIdx], false);
        }
    }

    function isRisingWireAt(wx, wy, wz) {
        const wIdx = _wireVisited.get(encodeBlockKey(wx, wy, wz));
        return wIdx !== undefined && _wireNewPower[wIdx] > _wireOldPower[wIdx];
    }

    function evalPistonAt(x, y, z, visitedSet = _pistonWaveVisited) {
        if (y < 0 || y >= chunkHeight) return;
        const cfg = blockConfigFastArray[getRawBlockId(getRaw(x, y, z))];
        if (!cfg || !cfg.redstoneDevice) return;
        const role = cfg.redstoneRole;
        if (role === "dropper" || role === "dispenser") {
            pushDevice(x, y, z);
            return;
        }
        // Java Edition 1.10.2 準拠: パワード/アクティベーターレールもピストンと同じ NC 波動順で即時評価し、
        // 直接ピストンとレール経由 BUD ピストンの 0-tick BlockEvent 登録順を一致させる
        if (role !== "piston" && role !== "powered_rail" && role !== "activator_rail") return;
        const k = encodeBlockKey(x, y, z);
        if (visitedSet.has(k)) return;
        visitedSet.add(k);
        evaluateDevice(x, y, z);
    }

    function evalPistonsAround(cx, cy, cz, includeCenter = true, visitedSet = _pistonWaveVisited, allowRisingTrigger = false) {
        if (includeCenter) {
            if (allowRisingTrigger && isRisingWireAt(cx, cy, cz)) runRisingWiresPhase();
            else evalPistonAt(cx, cy, cz, visitedSet);
        }
        for (let i = 0; i < 6; i++) {
            const nx = cx + DIR6_DX[i];
            const ny = cy + DIR6_DY[i];
            const nz = cz + DIR6_DZ[i];
            if (allowRisingTrigger && isRisingWireAt(nx, ny, nz)) {
                runRisingWiresPhase();
            } else {
                evalPistonAt(nx, ny, nz, visitedSet);
            }
        }
    }

    // Java Edition BlockRedstoneTorch#onBlockAdded / breakBlock 準拠:
    // 1. D-U-N-S-W-E 各隣接点の周囲6マス (W-E-D-U-N-S) -> 2. トーチ自身の直接周囲6マス (W-E-D-U-N-S)
    // 途中で上昇ワイヤーに当たった瞬間にワイヤー更新を再帰実行する
    function evalTorchPistons(bx, by, bz, allowRisingTrigger = false) {
        for (let i = 0; i < 6; i++) {
            const ax = bx + FACING6_DX[i];
            const ay = by + FACING6_DY[i];
            const az = bz + FACING6_DZ[i];
            if (allowRisingTrigger && isRisingWireAt(ax, ay, az)) {
                runRisingWiresPhase();
            }
            for (let j = 0; j < 6; j++) {
                const nx = ax + DIR6_DX[j];
                const ny = ay + DIR6_DY[j];
                const nz = az + DIR6_DZ[j];
                if (allowRisingTrigger && isRisingWireAt(nx, ny, nz)) {
                    runRisingWiresPhase();
                } else {
                    evalPistonAt(nx, ny, nz);
                }
            }
        }
        for (let i = 0; i < 6; i++) {
            const nx = bx + DIR6_DX[i];
            const ny = by + DIR6_DY[i];
            const nz = bz + DIR6_DZ[i];
            if (allowRisingTrigger && isRisingWireAt(nx, ny, nz)) {
                runRisingWiresPhase();
            } else {
                evalPistonAt(nx, ny, nz);
            }
        }
    }

    // Java Edition BlockRedstoneWire 距離2更新 (直接周囲6マス -> 各隣接点の周囲6マス)
    function evalWirePistonsDist2(wx, wy, wz, visitedSet = _pistonWaveVisited) {
        for (let i = 0; i < 6; i++) {
            evalPistonsAround(wx + FACING6_DX[i], wy + FACING6_DY[i], wz + FACING6_DZ[i], false, visitedSet, false);
        }
    }

    function evalDirectionalOutput(bx, by, bz, cId, odx, ody, odz, allowRisingTrigger) {
        // 出力先自身 -> 出力先の周囲5マス(自身を除く W-E-D-U-N-S) の順で通知し、上昇ワイヤーに当たったら即再帰
        const ox = bx + odx, oy = by + ody, oz = bz + odz;
        if (allowRisingTrigger && isRisingWireAt(ox, oy, oz)) {
            runRisingWiresPhase();
        } else {
            evalPistonAt(ox, oy, oz);
        }
        for (let i = 0; i < 6; i++) {
            const nx = ox + DIR6_DX[i];
            const ny = oy + DIR6_DY[i];
            const nz = oz + DIR6_DZ[i];
            if (nx === bx && ny === by && nz === bz) continue;
            if (allowRisingTrigger && isRisingWireAt(nx, ny, nz)) {
                runRisingWiresPhase();
            } else {
                evalPistonAt(nx, ny, nz);
            }
        }
        if (cId === BLOCK_TYPES.SKY) {
            evalPistonsAround(bx, by, bz, false, _pistonWaveVisited, allowRisingTrigger);
        }
    }

    // Java Edition 1.10 の各ブロック別 NC 更新順序を完全再現
    function evalPistonsForOrigin(bx, by, bz, curRaw, oldRaw, allowRisingTrigger = false) {
        // 破壊時 (curRaw === SKY) は Java 1.10 の breakBlock が markAndNotifyBlock より先に走る
        const info = resolveOriginRoleInfo(curRaw, oldRaw);
        const { cId, pId, activeId, activeMeta, role } = info;

        if (role === "torch") {
            evalTorchPistons(bx, by, bz, allowRisingTrigger);
            return;
        }
        if (role === "repeater") {
            // 遅延クリックのみ(cId === pId)は出力先(距離2)へ通知せず、設置/破壊/ON-OFF変化時のみ出力先周囲へ通知
            if (cId !== pId) {
                const rot = getBlockStateRawProp(activeId, activeMeta, "facing");
                evalDirectionalOutput(bx, by, bz, cId, REPEATER_OUT_DX[rot], 0, REPEATER_OUT_DZ[rot], allowRisingTrigger);
            }
            return;
        }
        if (role === "comparator") {
            // モード切替のみ(compare⇔subtract)で出力変化なしは出力先(距離2)へ通知せず、出力変化・設置/破壊時のみ出力先周囲へ通知
            if (!isComparatorModeOnlyChange(cId, curRaw, pId, oldRaw) || _comparatorModeOutputChanged) {
                const rot = getBlockStateRawProp(activeId, activeMeta, "facing");
                evalDirectionalOutput(bx, by, bz, cId, REPEATER_OUT_DX[rot], 0, REPEATER_OUT_DZ[rot], allowRisingTrigger);
            }
            return;
        }
        if (role === "observer") {
            const v = DIRECTION_VECTORS[getBlockStateProp(activeId, activeMeta, "facing")];
            if (v) evalDirectionalOutput(bx, by, bz, cId, -v.dx, -v.dy, -v.dz, allowRisingTrigger);
            return;
        }
        if (role === "wire") {
            evalPistonsAround(bx, by, bz, false, _pistonWaveVisited, false);
            evalWirePistonsDist2(bx, by, bz);
            return;
        }
        if (role === "lever" || role === "button") {
            evalPistonsAround(bx, by, bz, false, _pistonWaveVisited, allowRisingTrigger);
            const mount = Math.min(getBlockStateRawProp(activeId, activeMeta, "mount"), 5);
            evalPistonsAround(bx + MOUNT_SUPPORT_DX[mount], by + MOUNT_SUPPORT_DY[mount], bz + MOUNT_SUPPORT_DZ[mount], false, _pistonWaveVisited, allowRisingTrigger);
            return;
        }
        if (role === "pressure_plate" || role === "detector_rail" || role === "trapped_chest") {
            evalPistonsAround(bx, by, bz, false, _pistonWaveVisited, allowRisingTrigger);
            evalPistonsAround(bx, by - 1, bz, false, _pistonWaveVisited, allowRisingTrigger);
            return;
        }
        if (role === "powered_rail" || role === "activator_rail") {
            evalPistonsAround(bx, by, bz, false, _pistonWaveVisited, allowRisingTrigger);
            evalPistonsAround(bx, by - 1, bz, false, _pistonWaveVisited, allowRisingTrigger);
            const shape = getBlockStateProp(activeId, activeMeta, "shape");
            if (typeof shape === "string" && shape.startsWith("ascending_")) {
                evalPistonsAround(bx, by + 1, bz, false, _pistonWaveVisited, allowRisingTrigger);
            }
            return;
        }
        if (role === "tripwire_hook") {
            evalPistonsAround(bx, by, bz, false, _pistonWaveVisited, allowRisingTrigger);
            const fIdx = getBlockStateRawProp(activeId, activeMeta, "facing") & 3;
            evalPistonsAround(bx + HOOK_BACK_DX[fIdx], by, bz + HOOK_BACK_DZ[fIdx], false, _pistonWaveVisited, allowRisingTrigger);
            return;
        }

        // 通常ブロック・レッドストーンブロック・ピストン等: 直接周囲6マス (W-E-D-U-N-S) のみ
        evalPistonsAround(bx, by, bz, false, _pistonWaveVisited, allowRisingTrigger);
    }

    function addWire(x, y, z) {
        if (y < 0 || y >= chunkHeight || _wireCount >= MAX_WIRE_NODES) return -1;
        const raw = getRaw(x, y, z);
        if (getRawBlockId(raw) !== BLOCK_TYPES.REDSTONE_WIRE) return -1;
        const k = encodeBlockKey(x, y, z);
        const existing = _wireVisited.get(k);
        if (existing !== undefined) return existing;

        const idx = _wireCount++;
        _wireVisited.set(k, idx);
        _wireX[idx] = x;
        _wireY[idx] = y;
        _wireZ[idx] = z;
        _wireOldPower[idx] = getRawLocalState(raw) & 0xF;
        _wireNewPower[idx] = 0;
        return idx;
    }

    function relaxWireNode(nx, ny, nz, nextP, qTail) {
        const nIdx = _wireVisited.get(encodeBlockKey(nx, ny, nz));
        if (nIdx !== undefined && nextP > _wireNewPower[nIdx]) {
            _wireNewPower[nIdx] = nextP;
            if (qTail < _bfsQueue.length) _bfsQueue[qTail++] = nIdx;
        }
        return qTail;
    }

    function runRisingWiresPhase() {
        if (!_hasRisingWires || _risingWiresDone) return;
        _risingWiresDone = true;
        for (let p = _maxRisingP; p >= _minRisingP; p--) {
            let anyAtLevel = false;
            for (let idx = 0; idx < _wireCount; idx++) {
                if (_wireNewPower[idx] === p && _wireNewPower[idx] > _wireOldPower[idx]) {
                    setBlockFromWorldTick(_wireX[idx], _wireY[idx], _wireZ[idx], packRawBlock(BLOCK_TYPES.REDSTONE_WIRE, p & 0xF));
                    anyAtLevel = true;
                }
            }
            if (!anyAtLevel) continue;

            _risingWaveVisited.clear();
            // 同電力レベルの直接隣接(距離1: 横・上ピストン)を先に評価してから、距離2(ブロック越し・QC)を評価
            for (let idx = 0; idx < _wireCount; idx++) {
                if (_wireNewPower[idx] === p && _wireNewPower[idx] > _wireOldPower[idx]) {
                    evalPistonsAround(_wireX[idx], _wireY[idx], _wireZ[idx], false, _risingWaveVisited, false);
                }
            }
            for (let idx = 0; idx < _wireCount; idx++) {
                if (_wireNewPower[idx] === p && _wireNewPower[idx] > _wireOldPower[idx]) {
                    evalWirePistonsDist2(_wireX[idx], _wireY[idx], _wireZ[idx], _risingWaveVisited);
                }
            }
        }
    }

    function resolveSingleOrigin(originX, originY, originZ, prevRaw = 0) {
        _wireVisited.clear();
        _deviceVisited.clear();
        _wireCount = 0;
        _devCount = 0;
        _comparatorModeOutputChanged = false;

        let originCurRaw = getRaw(originX, originY, originZ);
        // Java Edition 1.10.2 BlockRedstoneComparator#onBlockActivated 準拠:
        // compare⇔subtract のモード切替時は 2gt 待機せず即座に出力強度・powered を再計算して反映する
        if (prevRaw > 0 && originCurRaw > 0) {
            const oId = getRawBlockId(originCurRaw);
            const pId = getRawBlockId(prevRaw);
            if (oId === pId && blockConfigFastArray[oId]?.redstoneRole === "comparator") {
                const oMeta = getRawLocalState(originCurRaw);
                const pMeta = getRawLocalState(prevRaw);
                if (getBlockStateProp(oId, oMeta, "mode") !== getBlockStateProp(pId, pMeta, "mode")) {
                    const rot = getBlockStateRawProp(oId, oMeta, "facing");
                    const be = typeof ensureBlockEntity === "function"
                        ? ensureBlockEntity(originX, originY, originZ, "minecraft:comparator")
                        : (typeof getBlockEntity === "function" ? getBlockEntity(originX, originY, originZ) : null);
                    const oldOut = (be && be.data)
                        ? (be.data.outputSignal | 0)
                        : getComparatorOutputAt(originX, originY, originZ);
                    const newOut = calculateComparatorOutput(
                        originX, originY, originZ, rot,
                        getBlockStateProp(oId, oMeta, "mode") === "subtract"
                    );
                    if (be && be.data) be.data.outputSignal = newOut;
                    const curPowered = !!getBlockStateProp(oId, oMeta, "powered");
                    const nextPowered = newOut > 0;
                    if (curPowered !== nextPowered) {
                        const nextRaw = packRawBlock(oId, setBlockStateProp(oId, oMeta, "powered", nextPowered));
                        setBlockFromWorldTick(originX, originY, originZ, nextRaw);
                        originCurRaw = nextRaw;
                    }
                    if (oldOut !== newOut || curPowered !== nextPowered) {
                        _comparatorModeOutputChanged = true;
                    }
                }
            }
        }
        addTorchesForOrigin(originX, originY, originZ, originCurRaw, prevRaw);

        for (let i = 0; i < MANHATTAN_DIST3.length; i += 3) {
            const x = originX + MANHATTAN_DIST3[i];
            const y = originY + MANHATTAN_DIST3[i + 1];
            const z = originZ + MANHATTAN_DIST3[i + 2];
            addWire(x, y, z);
            addDevice(x, y, z);
        }

        for (let idx = 0; idx < _wireCount; idx++) {
            const wx = _wireX[idx], wy = _wireY[idx], wz = _wireZ[idx];
            const aboveConductive = isRedstoneConductor(wx, wy + 1, wz);
            for (let d = 0; d < 4; d++) {
                const nx = wx + RS_HORIZ_DX[d];
                const nz = wz + RS_HORIZ_DZ[d];
                addWire(nx, wy, nz);
                if (!aboveConductive) addWire(nx, wy + 1, nz);
                if (!isRedstoneConductor(nx, wy, nz)) addWire(nx, wy - 1, nz);
            }
        }

        let qHead = 0, qTail = 0;
        for (let idx = 0; idx < _wireCount; idx++) {
            const extP = getExternalWireInputPower(_wireX[idx], _wireY[idx], _wireZ[idx]);
            if (extP > 0) {
                _wireNewPower[idx] = extP;
                _bfsQueue[qTail++] = idx;
            }
        }

        while (qHead < qTail) {
            const idx = _bfsQueue[qHead++];
            const curP = _wireNewPower[idx];
            if (curP <= 1) continue;
            const nextP = curP - 1;

            const wx = _wireX[idx], wy = _wireY[idx], wz = _wireZ[idx];
            const aboveConductive = isRedstoneConductor(wx, wy + 1, wz);
            const belowConductive = isRedstoneConductor(wx, wy - 1, wz);

            for (let d = 0; d < 4; d++) {
                const nx = wx + RS_HORIZ_DX[d];
                const nz = wz + RS_HORIZ_DZ[d];
                qTail = relaxWireNode(nx, wy, nz, nextP, qTail);
                if (!aboveConductive) qTail = relaxWireNode(nx, wy + 1, nz, nextP, qTail);
                if (belowConductive && !isRedstoneConductor(nx, wy, nz)) qTail = relaxWireNode(nx, wy - 1, nz, nextP, qTail);
            }
        }

        // フェーズ A: 消灯・電力低下ワイヤーを先に書き換え
        let hasFalling = false;
        let maxRisingP = 0;
        let minRisingP = 16;

        for (let idx = 0; idx < _wireCount; idx++) {
            const newP = _wireNewPower[idx];
            const oldP = _wireOldPower[idx];
            const wx = _wireX[idx], wy = _wireY[idx], wz = _wireZ[idx];

            if (newP < oldP) {
                setBlockFromWorldTick(wx, wy, wz, packRawBlock(BLOCK_TYPES.REDSTONE_WIRE, newP & 0xF));
                hasFalling = true;
            } else if (newP > oldP) {
                if (newP > maxRisingP) maxRisingP = newP;
                if (newP < minRisingP) minRisingP = newP;
            }

            const nearOrigin = (Math.abs(wx - originX) + Math.abs(wy - originY) + Math.abs(wz - originZ)) <= 2;
            if (newP !== oldP || nearOrigin) {
                const wireChanged = (newP !== oldP);
                for (let i = 0; i < MANHATTAN_DIST2.length; i += 3) {
                    const tx = wx + MANHATTAN_DIST2[i];
                    const ty = wy + MANHATTAN_DIST2[i + 1];
                    const tz = wz + MANHATTAN_DIST2[i + 2];
                    addDevice(tx, ty, tz);
                    if (wireChanged) addTorchAt(tx, ty, tz);
                }
            }
        }

        const curRaw = getRaw(originX, originY, originZ);
        _hasRisingWires = (maxRisingP >= minRisingP);
        _risingWiresDone = false;
        _maxRisingP = maxRisingP;
        _minRisingP = minRisingP;

        // フェーズ B & C
        _pistonWaveVisited.clear();
        evalPistonsForOrigin(originX, originY, originZ, curRaw, prevRaw, _hasRisingWires);
        if (hasFalling) {
            for (let idx = 0; idx < _wireCount; idx++) {
                if (_wireNewPower[idx] < _wireOldPower[idx]) {
                    evalPistonsAround(_wireX[idx], _wireY[idx], _wireZ[idx], false, _pistonWaveVisited, false);
                }
            }
            for (let idx = 0; idx < _wireCount; idx++) {
                if (_wireNewPower[idx] < _wireOldPower[idx]) {
                    evalWirePistonsDist2(_wireX[idx], _wireY[idx], _wireZ[idx]);
                }
            }
        }
        runRisingWiresPhase();

        // フェーズ D: 非ピストンデバイスを一括評価
        for (let i = 0; i < _devCount; i++) {
            evaluateDevice(_deviceCoordsX[i], _deviceCoordsY[i], _deviceCoordsZ[i]);
        }
    }

    function resolveFromOrigin(originX, originY, originZ, prevRaw = 0) {
        if (_isResolving) {
            if (_pendingResolveOrigins.length < 4096) {
                _pendingResolveOrigins.push(originX, originY, originZ, prevRaw);
            }
            return;
        }

        _isResolving = true;
        try {
            resolveSingleOrigin(originX, originY, originZ, prevRaw);
            let qHead = 0;
            let guard = 0;
            while (qHead + 3 < _pendingResolveOrigins.length && guard < 1024) {
                resolveSingleOrigin(
                    _pendingResolveOrigins[qHead],
                    _pendingResolveOrigins[qHead + 1],
                    _pendingResolveOrigins[qHead + 2],
                    _pendingResolveOrigins[qHead + 3]
                );
                qHead += 4;
                guard++;
            }
        } finally {
            _pendingResolveOrigins.length = 0;
            _isResolving = false;
        }
    }

    function handleScheduledDeviceTick(task, currentTick = getCurrentTick()) {
        const { x, y, z, payload } = task;
        if (typeof canActivateChunk === "function" && !canActivateChunk((x | 0) >> 4, (z | 0) >> 4)) {
            tickScheduler.schedule(x, y, z, 1, task.type || "redstone_device", task.priority | 0, payload | 0);
            return;
        }
        const raw = getRaw(x, y, z);
        const id = getRawBlockId(raw);
        const meta = getRawLocalState(raw);
        const cfg = blockConfigFastArray[id];
        if (!cfg || !cfg.redstoneDevice) return;

        const role = cfg.redstoneRole;
        if (role === "lamp") {
            if (getBlockStateProp(id, meta, "lit") && getTotalPowerAt(x, y, z) === 0) {
                // Java Edition 1.10.2 BlockRedstoneLight 準拠: 消灯はフラグ2（周囲ピストン等へのNC更新なし）
                setBlockFromWorldTick(x, y, z, packRawBlock(id, setBlockStateProp(id, meta, "lit", false)));
            }
            return;
        }

        if (role === "torch") {
            const mount = Math.min(getBlockStateRawProp(id, meta, "mount"), 4);
            const hasSignal = isSupportBlockPowered(
                x + MOUNT_SUPPORT_DX[mount], y + MOUNT_SUPPORT_DY[mount], z + MOUNT_SUPPORT_DZ[mount],
                x, y, z
            );
            pruneTorchToggles(x, y, z, currentTick);

            if (getBlockStateProp(id, meta, "lit")) {
                if (hasSignal) {
                    setBlockFromWorldTick(x, y, z, packRawBlock(id, setBlockStateProp(id, meta, "lit", false)));
                    // 先に切替履歴を加算・焼き切れ確定させてから周囲へ伝播（単体160gt自己復帰予約は行わない）
                    const burnedOut = isTorchToggledTooFrequently(x, y, z, currentTick, true);
                    if (burnedOut && typeof onTorchBurnout === "function") {
                        onTorchBurnout(x, y, z);
                    }
                    resolveFromOrigin(x, y, z, raw);
                }
            } else if (!hasSignal && !isTorchToggledTooFrequently(x, y, z, currentTick, false)) {
                setBlockFromWorldTick(x, y, z, packRawBlock(id, setBlockStateProp(id, meta, "lit", true)));
                resolveFromOrigin(x, y, z, raw);
            }
            return;
        }

        if (role === "repeater") {
            const rot = getBlockStateRawProp(id, meta, "facing");
            if (isRepeaterLocked(x, y, z, rot)) return;

            const curPowered = !!cfg.repeaterPowered;
            const desiredPowered = isRepeaterReceivingInput(x, y, z, rot);
            if (curPowered && !desiredPowered) {
                setBlockFromWorldTick(x, y, z, packRawBlock(BLOCK_TYPES.REDSTONE_REPEATER, meta));
                resolveFromOrigin(x, y, z, raw);
            } else if (!curPowered) {
                setBlockFromWorldTick(x, y, z, packRawBlock(BLOCK_TYPES.REDSTONE_REPEATER_ON, meta));
                if (!desiredPowered) {
                    tickScheduler.schedule(
                        x, y, z,
                        getBlockStateProp(id, meta, "delay"),
                        "redstone_device",
                        -1,
                        0
                    );
                }
                resolveFromOrigin(x, y, z, raw);
            }
            return;
        }

        if (role === "comparator") {
            const rot = getBlockStateRawProp(id, meta, "facing");
            const be = typeof ensureBlockEntity === "function"
                ? ensureBlockEntity(x, y, z, "minecraft:comparator")
                : (typeof getBlockEntity === "function" ? getBlockEntity(x, y, z) : null);

            const oldOut = (be && be.data) ? (be.data.outputSignal | 0) : 0;
            const newOut = calculateComparatorOutput(x, y, z, rot, getBlockStateProp(id, meta, "mode") === "subtract");
            if (be && be.data) be.data.outputSignal = newOut;

            const curPowered = !!getBlockStateProp(id, meta, "powered");
            const nextPowered = newOut > 0;
            if (curPowered !== nextPowered) {
                setBlockFromWorldTick(x, y, z, packRawBlock(id, setBlockStateProp(id, meta, "powered", nextPowered)));
            }
            if (oldOut !== newOut || curPowered !== nextPowered) resolveFromOrigin(x, y, z, raw);
            return;
        }

        if (role === "observer") {
            const curPowered = !!getBlockStateProp(id, meta, "powered");
            if (curPowered) {
                setBlockFromWorldTick(x, y, z, packRawBlock(id, setBlockStateProp(id, meta, "powered", false)));
                resolveFromOrigin(x, y, z, raw);
            } else {
                // 先に2gt後の消灯を予約してから点灯＆PP通知を飛ばし、顔合わせクロックのFIFO順序を保証（Java版優先度 0）
                tickScheduler.schedule(x, y, z, 2, "redstone_device", 0, 0);
                setBlockFromWorldTick(x, y, z, packRawBlock(id, setBlockStateProp(id, meta, "powered", true)));
                resolveFromOrigin(x, y, z, raw);
            }
            return;
        }

        if (role === "button") {
            if (getBlockStateProp(id, meta, "powered")) {
                if (cfg.arrowsCanPress === true && isArrowPressingButton(x, y, z)) {
                    const holdTicks = cfg.buttonPressTicks ?? cfg.buttonHoldTicks ?? 30;
                    tickScheduler.schedule(x, y, z, holdTicks, "redstone_device", 0, 0);
                } else {
                    setBlockFromWorldTick(x, y, z, packRawBlock(id, setBlockStateProp(id, meta, "powered", false)));
                    const se = typeof getSoundEngine === "function" ? getSoundEngine() : null;
                    if (se) {
                        const isWood = String(cfg.name || "").includes("oak");
                        se.play(isWood ? "block.wood_button.click_off" : "block.stone_button.click_off", {
                            x: x + 0.5, y: y + 0.5, z: z + 0.5
                        });
                    }
                    resolveFromOrigin(x, y, z, raw);
                }
            }
            return;
        }

        if (role === "pressure_plate") {
            if (cfg.plateMaxWeight > 0) {
                const curPower = getBlockStateProp(id, meta, "power") | 0;
                if (curPower > 0) {
                    const cnt = typeof countEntitiesOnBlock === "function" ? (countEntitiesOnBlock(x, y, z) | 0) : 0;
                    const maxW = cfg.plateMaxWeight;
                    const nextPower = cnt > 0
                        ? (((Math.min(cnt, maxW) * 15 + maxW - 1) / maxW) | 0)
                        : 0;
                    if (nextPower !== curPower) {
                        setBlockFromWorldTick(x, y, z, packRawBlock(id, setBlockStateProp(id, meta, "power", nextPower)));
                        if (nextPower === 0) {
                            const se = typeof getSoundEngine === "function" ? getSoundEngine() : null;
                            if (se) {
                                se.play("block.stone_pressureplate.click_off", {
                                    x: x + 0.5, y: y + 0.5, z: z + 0.5, pitch: 0.75
                                });
                            }
                        }
                        resolveFromOrigin(x, y, z, raw);
                    }
                    if (nextPower > 0) {
                        tickScheduler.schedule(x, y, z, cfg.plateHoldTicks ?? 10, "redstone_device", 0, 0);
                    }
                }
                return;
            }
            if (getBlockStateProp(id, meta, "powered")) {
                if (isEntityOnBlock(x, y, z)) {
                    tickScheduler.schedule(x, y, z, cfg.plateHoldTicks ?? 20, "redstone_device", 0, 0);
                } else {
                    setBlockFromWorldTick(x, y, z, packRawBlock(id, setBlockStateProp(id, meta, "powered", false)));
                    const se = typeof getSoundEngine === "function" ? getSoundEngine() : null;
                    if (se) {
                        const isWood = String(cfg.name || "").includes("oak");
                        se.play(isWood ? "block.wood_pressureplate.click_off" : "block.stone_pressureplate.click_off", {
                            x: x + 0.5, y: y + 0.5, z: z + 0.5
                        });
                    }
                    resolveFromOrigin(x, y, z, raw);
                }
            }
            return;
        }

        const custom = customRoles.get(role);
        if (custom && typeof custom.onScheduledTick === "function") {
            const changed = custom.onScheduledTick({
                x, y, z, id, meta, cfg, payload, currentTick,
                setBlock: setBlockFromWorldTick,
                engine: api
            });
            if (changed) resolveFromOrigin(x, y, z, raw);
            return;
        }

        if (typeof cfg.onScheduledTick === "function") {
            const changed = cfg.onScheduledTick({
                x, y, z, id, meta, cfg, payload, currentTick,
                getRaw,
                setBlock: setBlockFromWorldTick,
                setWorldBlock: setWorldBlock || setBlockFromWorldTick,
                scheduleTick: _scheduleTypedTickAt,
                isEntityOnBlock,
                engine: api
            });
            if (changed) resolveFromOrigin(x, y, z, raw);
        }
    }

    function _scheduleTypedTickAt(wx, wy, wz, delay, type = "redstone_device", priority = 0, p = 0) {
        tickScheduler.schedule(wx, wy, wz, delay, type, priority, p);
    }

    function isComparatorBackFacing(raw, dx, dz) {
        const id = getRawBlockId(raw);
        const cfg = blockConfigFastArray[id];
        if (!cfg || cfg.redstoneRole !== "comparator") return false;
        const rot = getBlockStateRawProp(id, getRawLocalState(raw), "facing");
        return REPEATER_OUT_DX[rot] === dx && REPEATER_OUT_DZ[rot] === dz;
    }

    const api = {
        onBlockChanged(wx, wy, wz, prevRaw = 0) {
            const bx = wx | 0, by = wy | 0, bz = wz | 0;
            if (getRawBlockId(getRaw(bx, by, bz)) !== BLOCK_TYPES.REDSTONE_TORCH) {
                clearTorchBurnout(bx, by, bz);
            }
            resolveFromOrigin(bx, by, bz, prevRaw);
        },
        // Java Edition 1.10.2 World#updateComparatorOutputLevel 準拠:
        // コンテナ中身変化時は水平4方向（距離1、および不透明導体越し距離2）のコンパレーターのみを再評価し、
        // 周囲のピストン・ドロッパー・ディスペンサー等への不要なブロック更新(NC)を飛ばさない
        onComparatorSourceChanged(wx, wy, wz) {
            const bx = wx | 0, by = wy | 0, bz = wz | 0;
            if (by < 0 || by >= chunkHeight) return;
            for (let d = 0; d < 4; d++) {
                const dx = RS_HORIZ_DX[d];
                const dz = RS_HORIZ_DZ[d];
                const nx = bx + dx;
                const nz = bz + dz;
                const nRaw = getRaw(nx, by, nz);
                if (nRaw <= 0) continue;
                if (isComparatorBackFacing(nRaw, dx, dz)) {
                    evaluateDevice(nx, by, nz);
                } else if (isRawConductive(nRaw)) {
                    const nx2 = nx + dx;
                    const nz2 = nz + dz;
                    const n2Raw = getRaw(nx2, by, nz2);
                    if (n2Raw > 0 && isComparatorBackFacing(n2Raw, dx, dz)) {
                        evaluateDevice(nx2, by, nz2);
                    }
                }
            }
        },
        scheduleObserverPulse(wx, wy, wz) {
            const bx = wx | 0, by = wy | 0, bz = wz | 0;
            const raw = getRaw(bx, by, bz);
            const id = getRawBlockId(raw);
            const cfg = blockConfigFastArray[id];
            if (!cfg || cfg.redstoneRole !== "observer") return;
            const meta = getRawLocalState(raw);
            // Java Edition BlockObserver#onBlockAdded 準拠:
            // powered=true のままピストンで運ばれて到着した場合は即座に消灯してから新規 2gt パルスを予約
            if (getBlockStateProp(id, meta, "powered")) {
                setBlockFromWorldTick(bx, by, bz, packRawBlock(id, setBlockStateProp(id, meta, "powered", false)));
                resolveFromOrigin(bx, by, bz, raw);
            }
            if (!isDeviceScheduled(bx, by, bz)) {
                tickScheduler.schedule(bx, by, bz, 2, "redstone_device", 0, 0);
            }
        },
        evaluateDevice,
        handleScheduledDeviceTick,
        getWireConnectionMask,
        canWireConnectToBlock,
        getTotalPowerAt,
        getPistonSignalAt,
        isRepeaterLocked,
        getConductorStrongPower,
        getConductorAnyPower,
        exportBurnoutState,
        importBurnoutState,
        clearAllBurnouts() {
            _torchToggleHistory.clear();
        },
        registerRole(roleName, roleHandlers) {
            if (roleName && roleHandlers && typeof roleHandlers === "object") {
                customRoles.set(roleName, roleHandlers);
            }
        }
    };

    if (tickScheduler && typeof tickScheduler.registerHandler === "function") {
        tickScheduler.registerHandler("redstone_device", (task, currentTick) => handleScheduledDeviceTick(task, currentTick));
    }

    return api;
}