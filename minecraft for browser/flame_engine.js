"use strict";
import {
    getRawBlockId,
    getRawLocalState,
    getBlockStateProp,
    setBlockStateProp,
    hasBlockStateProp,
    packRawBlock
} from './blockstate.js';

/* ======================================================
   【炎・延焼・燃焼エンジン】(flame_engine.js)
   - Minecraft Java Edition FireBlock.java / LavaFluid.java 完全準拠:
     * igniteOdds (着火しやすさ) / burnOdds (燃え尽きやすさ) の2軸テーブル
     * 予約Tick遅延: 30 + rng(10) ticks (1.5〜2.0秒)
     * age (0..15) 進行・自動消火・無限燃焼土台 (Netherrack等)
     * 6近傍の焼失＆燃え移り判定 (側面 chanceBound=300 / 上下 chanceBound=250)
     * 3x6x3 (dx:-1..1, dz:-1..1, dy:-1..4) 空間への高さペナルティ付き延焼
     * 溶岩からのランダムTick自然着火 (LavaFluid#randomTick 準拠)
   - registerFlammable / registerInfiniteBurnBase によるプラグイン拡張対応
   ====================================================== */

const DIRS_6_DX = [1, -1, 0, 0, 0, 0];
const DIRS_6_DY = [0, 0, 1, -1, 0, 0];
const DIRS_6_DZ = [0, 0, 0, 0, 1, -1];
// Java Edition FireBlock#checkBurnOut: 側面=300, 上下=250
const DIRS_6_BURN_BOUND = [300, 300, 250, 250, 300, 300];

// Java Edition FireBlock.bootStrap() 準拠の標準可燃ブロック定義
const DEFAULT_FLAMMABLES = {
    PLANKS_OAK: { ignite: 5, burn: 20 },
    PLANKS_OAK_SLAB: { ignite: 5, burn: 20 },
    PLANKS_OAK_STAIRS: { ignite: 5, burn: 20 },
    PLANKS_OAK_FENCE: { ignite: 5, burn: 20 },
    LOG_OAK: { ignite: 5, burn: 5 },
    LEAVES_OAK: { ignite: 30, burn: 60 },
    WHITE_WOOL: { ignite: 30, burn: 60 },
    WHITE_WOOL_CARPET: { ignite: 60, burn: 20 },
    TALLGRASS: { ignite: 60, burn: 100 },
    FLOWER: { ignite: 60, burn: 100 },
    FLOWER_ROSE: { ignite: 60, burn: 100 },
    DEADBUSH: { ignite: 60, burn: 100 },
    TNT: { ignite: 15, burn: 100 }
};

// 将来のネザー実装でも自動で無限燃焼が効くよう標準登録
const DEFAULT_INFINITE_BASES = ["NETHERRACK", "MAGMA_BLOCK"];

export function createFlameEngine(deps) {
    const {
        chunkHeight = 256,
        blockTypes,
        isOpaqueBlock,
        blockConfigFastArray,
        getWorldRawLoaded,
        setWorldBlock,
        setBlockSilent = null,
        onIgniteTnt = null,
        tickScheduler,
        difficulty = 2 // 0:Peaceful, 1:Easy, 2:Normal, 3:Hard
    } = deps;

    const igniteOddsById = new Uint16Array(1024);
    const burnOddsById = new Uint16Array(1024);
    const infiniteBurnBases = new Set();

    let rngState = 0xF1AE2026;
    function nextInt(bound) {
        if (bound <= 1) return 0;
        let x = rngState | 0;
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;
        rngState = x;
        return (x >>> 0) % bound;
    }

    function resolveBlockId(keyOrId) {
        if (typeof keyOrId === "number") return keyOrId | 0;
        if (typeof keyOrId === "string" && blockTypes && blockTypes[keyOrId] !== undefined) {
            return blockTypes[keyOrId] | 0;
        }
        return -1;
    }

    function registerFlammable(keyOrId, igniteOdds, burnOdds) {
        const id = resolveBlockId(keyOrId);
        if (id <= 0 || id >= igniteOddsById.length) return false;
        igniteOddsById[id] = Math.max(0, igniteOdds | 0);
        burnOddsById[id] = Math.max(0, burnOdds | 0);
        return true;
    }

    function registerInfiniteBurnBase(keyOrId) {
        const id = resolveBlockId(keyOrId);
        if (id > 0) {
            infiniteBurnBases.add(id);
            return true;
        }
        return false;
    }

    // 標準可燃物・無限燃焼土台を一括登録
    for (const [k, odds] of Object.entries(DEFAULT_FLAMMABLES)) {
        registerFlammable(k, odds.ignite, odds.burn);
    }
    for (let i = 0; i < DEFAULT_INFINITE_BASES.length; i++) {
        registerInfiniteBurnBase(DEFAULT_INFINITE_BASES[i]);
    }

    function getIgniteOdds(id) {
        return (id > 0 && id < igniteOddsById.length) ? igniteOddsById[id] : 0;
    }

    function getBurnOdds(id) {
        return (id > 0 && id < burnOddsById.length) ? burnOddsById[id] : 0;
    }

    function isSolidFireSupportRaw(raw) {
        if (raw <= 0) return false;
        const id = getRawBlockId(raw);
        if (isOpaqueBlock[id] === 1) return true;
        const cfg = blockConfigFastArray[id];
        if (!cfg) return false;
        if (cfg.isSlab === true && hasBlockStateProp(id, "type")) {
            return getBlockStateProp(id, getRawLocalState(raw), "type") !== "bottom";
        }
        if (cfg.isStairs === true && hasBlockStateProp(id, "half")) {
            return getBlockStateProp(id, getRawLocalState(raw), "half") === "top";
        }
        return false;
    }

    function hasValidFlammableNeighbor(wx, wy, wz) {
        for (let i = 0; i < 6; i++) {
            const raw = getWorldRawLoaded(wx + DIRS_6_DX[i], wy + DIRS_6_DY[i], wz + DIRS_6_DZ[i]);
            if (raw > 0 && getIgniteOdds(getRawBlockId(raw)) > 0) return true;
        }
        return false;
    }

    /**
     * 炎の設置・存続条件（Java Edition FireBlock#canSurvive 準拠）
     */
    function canSurviveAt(wx, wy, wz) {
        if (wy <= 0 || wy >= chunkHeight) return false;
        const belowRaw = getWorldRawLoaded(wx, wy - 1, wz);
        if (belowRaw < 0) return true; // 未ロード境界では消さない
        if (isSolidFireSupportRaw(belowRaw)) return true;
        return hasValidFlammableNeighbor(wx, wy, wz);
    }

    /**
     * 描画用6bit接続マスクを算出（bit0:床, bit1:+X, bit2:-X, bit3:+Z, bit4:-Z, bit5:+Y天井）
     */
    function getFireConnectionMask(lx, ly, lz, getRawFn) {
        const belowRaw = getRawFn(lx, ly - 1, lz);
        if (isSolidFireSupportRaw(belowRaw)) {
            return 1; // 床面支持あり -> 標準の床炎モデル
        }
        let mask = 0;
        if (getIgniteOdds(getRawBlockId(getRawFn(lx + 1, ly, lz))) > 0) mask |= 2;  // +X
        if (getIgniteOdds(getRawBlockId(getRawFn(lx - 1, ly, lz))) > 0) mask |= 4;  // -X
        if (getIgniteOdds(getRawBlockId(getRawFn(lx, ly, lz + 1))) > 0) mask |= 8;  // +Z
        if (getIgniteOdds(getRawBlockId(getRawFn(lx, ly, lz - 1))) > 0) mask |= 16; // -Z
        if (getIgniteOdds(getRawBlockId(getRawFn(lx, ly + 1, lz))) > 0) mask |= 32; // +Y
        return mask !== 0 ? mask : 1;
    }

    function getMaxNeighborIgniteOdds(wx, wy, wz) {
        const selfRaw = getWorldRawLoaded(wx, wy, wz);
        if (selfRaw < 0 || getRawBlockId(selfRaw) !== blockTypes.SKY) return 0;

        let maxOdds = 0;
        for (let i = 0; i < 6; i++) {
            const raw = getWorldRawLoaded(wx + DIRS_6_DX[i], wy + DIRS_6_DY[i], wz + DIRS_6_DZ[i]);
            if (raw <= 0) continue;
            const odds = getIgniteOdds(getRawBlockId(raw));
            if (odds > maxOdds) maxOdds = odds;
        }
        return maxOdds;
    }

    function getFireTickDelay() {
        return 30 + nextInt(10); // Java Edition: 30 + rand.nextInt(10)
    }

    function scheduleFireTick(wx, wy, wz) {
        if (!tickScheduler) return;
        tickScheduler.schedule(wx, wy, wz, getFireTickDelay(), "fire", 0, 0);
    }

    function makeFireRaw(age) {
        const clampedAge = Math.max(0, Math.min(15, age | 0));
        const meta = setBlockStateProp(blockTypes.FIRE, 0, "age", clampedAge);
        return packRawBlock(blockTypes.FIRE, meta);
    }

    function tryIgniteBlock(wx, wy, wz, age = 0) {
        if (!blockTypes.FIRE || wy <= 0 || wy >= chunkHeight) return false;
        const raw = getWorldRawLoaded(wx, wy, wz);
        if (raw < 0 || getRawBlockId(raw) !== blockTypes.SKY) return false;
        if (!canSurviveAt(wx, wy, wz)) return false;

        if (setWorldBlock(wx, wy, wz, makeFireRaw(age))) {
            scheduleFireTick(wx, wy, wz);
            return true;
        }
        return false;
    }

    function checkBurnOut(nx, ny, nz, chanceBound, fireAge) {
        if (ny <= 0 || ny >= chunkHeight) return;
        const raw = getWorldRawLoaded(nx, ny, nz);
        if (raw <= 0) return;
        const id = getRawBlockId(raw);
        const burnOdds = getBurnOdds(id);
        if (burnOdds <= 0) return;

        if (nextInt(chanceBound) < burnOdds) {
            // Java Edition FireBlock#checkBurnOut: TNT が燃え尽きた場合は即座に着火させる
            if (blockTypes.TNT && id === blockTypes.TNT && typeof onIgniteTnt === "function") {
                onIgniteTnt(nx, ny, nz, 80);
                return;
            }
            // 一定確率で炎が燃え移り、残りは燃え尽きて消滅
            if (nextInt(fireAge + 10) < 5) {
                const spreadAge = Math.min(15, fireAge + Math.floor(nextInt(5) / 4));
                if (setWorldBlock(nx, ny, nz, makeFireRaw(spreadAge))) {
                    scheduleFireTick(nx, ny, nz);
                }
            } else {
                setWorldBlock(nx, ny, nz, blockTypes.SKY);
            }
        }
    }

    function handleFireTick(task) {
        const FIRE = blockTypes.FIRE;
        if (!FIRE) return;

        const { x, y, z } = task;
        const raw = getWorldRawLoaded(x, y, z);
        if (raw <= 0 || getRawBlockId(raw) !== FIRE) return;

        // 1. 支持・存続チェック
        if (!canSurviveAt(x, y, z)) {
            setWorldBlock(x, y, z, blockTypes.SKY);
            return;
        }

        const belowRaw = getWorldRawLoaded(x, y - 1, z);
        const belowId = belowRaw > 0 ? getRawBlockId(belowRaw) : 0;
        const isInfinite = infiniteBurnBases.has(belowId);
        const meta = getRawLocalState(raw);
        const age = getBlockStateProp(FIRE, meta, "age") | 0;

        // 2. age 進行 (0..15)
        const nextAge = Math.min(15, age + Math.floor(nextInt(3) / 2));
        if (nextAge !== age) {
            const nextRaw = makeFireRaw(nextAge);
            if (typeof setBlockSilent === "function") {
                setBlockSilent(x, y, z, nextRaw);
            } else {
                setWorldBlock(x, y, z, nextRaw, { notifyNC: false, notifyPP: false, notifyRedstone: false, notifyFluid: false });
            }
        }

        // 3. 自然鎮火判定（無限燃焼土台の上以外）
        if (!isInfinite) {
            if (!hasValidFlammableNeighbor(x, y, z)) {
                if (!isSolidFireSupportRaw(belowRaw) || age > 3) {
                    setWorldBlock(x, y, z, blockTypes.SKY);
                    return;
                }
            } else if (age === 15 && getIgniteOdds(belowId) === 0 && nextInt(4) === 0) {
                setWorldBlock(x, y, z, blockTypes.SKY);
                return;
            }
        }

        // 4. 次回の炎Tickを予約
        scheduleFireTick(x, y, z);

        // 5. 6近傍の可燃ブロックに対する焼失＆燃え移り判定 (checkBurnOut)
        for (let i = 0; i < 6; i++) {
            checkBurnOut(
                x + DIRS_6_DX[i],
                y + DIRS_6_DY[i],
                z + DIRS_6_DZ[i],
                DIRS_6_BURN_BOUND[i],
                age
            );
        }

        // 6. 3x6x3 (dx:-1..1, dz:-1..1, dy:-1..4) 範囲への火の延焼 (Java Edition FireBlock#tick 完全準拠)
        for (let dx = -1; dx <= 1; dx++) {
            for (let dz = -1; dz <= 1; dz++) {
                for (let dy = -1; dy <= 4; dy++) {
                    if (dx === 0 && dy === 0 && dz === 0) continue;

                    const nx = x + dx;
                    const ny = y + dy;
                    const nz = z + dz;
                    if (ny <= 0 || ny >= chunkHeight) continue;

                    const encourage = getMaxNeighborIgniteOdds(nx, ny, nz);
                    if (encourage <= 0) continue;

                    let heightPenalty = 100;
                    if (dy > 1) {
                        heightPenalty += (dy - 1) * 100;
                    }

                    const spreadChance = Math.floor((encourage + 40 + difficulty * 7) / (age + 30));
                    if (spreadChance > 0 && nextInt(heightPenalty) <= spreadChance) {
                        const spreadAge = Math.min(15, age + Math.floor(nextInt(5) / 4));
                        if (setWorldBlock(nx, ny, nz, makeFireRaw(spreadAge))) {
                            scheduleFireTick(nx, ny, nz);
                        }
                    }
                }
            }
        }
    }

    /**
     * 溶岩のランダムTickによる周囲可燃ブロックへの自然着火 (Java Edition LavaFluid#randomTick 準拠)
     */
    function onLavaRandomTick(wx, wy, wz) {
        const FIRE = blockTypes.FIRE;
        if (!FIRE) return;

        const steps = nextInt(3);
        if (steps > 0) {
            let cx = wx | 0;
            let cy = wy | 0;
            let cz = wz | 0;
            for (let s = 0; s < steps; s++) {
                cx += nextInt(3) - 1;
                cy += 1;
                cz += nextInt(3) - 1;
                if (cy <= 0 || cy >= chunkHeight) return;

                const raw = getWorldRawLoaded(cx, cy, cz);
                if (raw < 0) return;
                const id = getRawBlockId(raw);
                if (id === blockTypes.SKY) {
                    if (hasValidFlammableNeighbor(cx, cy, cz)) {
                        tryIgniteBlock(cx, cy, cz, 0);
                        return;
                    }
                } else {
                    const cfg = blockConfigFastArray[id];
                    if (cfg && cfg.collision !== false) return;
                }
            }
        } else {
            for (let k = 0; k < 3; k++) {
                const cx = (wx | 0) + nextInt(3) - 1;
                const cz = (wz | 0) + nextInt(3) - 1;
                if (wy + 1 >= chunkHeight) continue;

                const aboveRaw = getWorldRawLoaded(cx, wy + 1, cz);
                if (aboveRaw < 0 || getRawBlockId(aboveRaw) !== blockTypes.SKY) continue;

                const sideRaw = getWorldRawLoaded(cx, wy, cz);
                if (sideRaw > 0 && getIgniteOdds(getRawBlockId(sideRaw)) > 0) {
                    tryIgniteBlock(cx, wy + 1, cz, 0);
                }
            }
        }
    }

    /**
     * ブロック配置・変化時に周囲や自身の炎Tickを起動するフック
     */
    function onBlockChanged(wx, wy, wz) {
        const FIRE = blockTypes.FIRE;
        if (!FIRE) return;

        const selfRaw = getWorldRawLoaded(wx, wy, wz);
        if (selfRaw > 0 && getRawBlockId(selfRaw) === FIRE) {
            scheduleFireTick(wx, wy, wz);
        }
        for (let i = 0; i < 6; i++) {
            const nx = wx + DIRS_6_DX[i];
            const ny = wy + DIRS_6_DY[i];
            const nz = wz + DIRS_6_DZ[i];
            const nRaw = getWorldRawLoaded(nx, ny, nz);
            if (nRaw > 0 && getRawBlockId(nRaw) === FIRE) {
                scheduleFireTick(nx, ny, nz);
            }
        }
    }

    if (tickScheduler && typeof tickScheduler.registerHandler === "function") {
        tickScheduler.registerHandler("fire", handleFireTick);
    }

    return {
        registerFlammable,
        registerInfiniteBurnBase,
        getIgniteOdds,
        getBurnOdds,
        isInfiniteBurnBase: (id) => infiniteBurnBases.has(id | 0),
        canSurviveAt,
        getFireConnectionMask,
        tryIgniteBlock,
        scheduleFireTick,
        onLavaRandomTick,
        onBlockChanged,
        reset() {
            rngState = 0xF1AE2026;
        }
    };
}