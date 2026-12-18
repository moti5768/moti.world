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
     * 白樺系・全16色羊毛/カーペット・ツタ・シダ・全花類を自動網羅
     * 予約Tick遅延: 30 + rng(10) ticks (1.5〜2.0秒)
     * age (0..15) 進行・雨による自然消火・高湿度バイオーム補正・無限燃焼土台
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
    // 木材・ハーフ・階段・フェンス (ignite: 5, burn: 20)
    PLANKS_OAK: { ignite: 5, burn: 20 },
    PLANKS_OAK_SLAB: { ignite: 5, burn: 20 },
    PLANKS_OAK_STAIRS: { ignite: 5, burn: 20 },
    PLANKS_OAK_FENCE: { ignite: 5, burn: 20 },
    PLANKS_BIRCH: { ignite: 5, burn: 20 },
    PLANKS_BIRCH_SLAB: { ignite: 5, burn: 20 },
    PLANKS_BIRCH_STAIRS: { ignite: 5, burn: 20 },
    PLANKS_BIRCH_FENCE: { ignite: 5, burn: 20 },
    // 原木 (ignite: 5, burn: 5)
    LOG_OAK: { ignite: 5, burn: 5 },
    LOG_BIRCH: { ignite: 5, burn: 5 },
    // 葉 (ignite: 30, burn: 60)
    LEAVES_OAK: { ignite: 30, burn: 60 },
    LEAVES_BIRCH: { ignite: 30, burn: 60 },
    // 植物・花・2マス植物 (ignite: 60, burn: 100)
    TALLGRASS: { ignite: 60, burn: 100 },
    FERN: { ignite: 60, burn: 100 },
    DOUBLE_TALLGRASS: { ignite: 60, burn: 100 },
    LARGE_FERN: { ignite: 60, burn: 100 },
    FLOWER: { ignite: 60, burn: 100 },
    FLOWER_ROSE: { ignite: 60, burn: 100 },
    FLOWER_BLUE_ORCHID: { ignite: 60, burn: 100 },
    FLOWER_ALLIUM: { ignite: 60, burn: 100 },
    FLOWER_HOUSTONIA: { ignite: 60, burn: 100 },
    FLOWER_TULIP_RED: { ignite: 60, burn: 100 },
    FLOWER_TULIP_ORANGE: { ignite: 60, burn: 100 },
    FLOWER_TULIP_WHITE: { ignite: 60, burn: 100 },
    FLOWER_TULIP_PINK: { ignite: 60, burn: 100 },
    FLOWER_OXEYE_DAISY: { ignite: 60, burn: 100 },
    ROSE_BUSH: { ignite: 60, burn: 100 },
    PEONY: { ignite: 60, burn: 100 },
    SUNFLOWER: { ignite: 60, burn: 100 },
    LILAC: { ignite: 60, burn: 100 },
    DEADBUSH: { ignite: 60, burn: 100 },
    // ツタ (ignite: 15, burn: 100)
    VINE: { ignite: 15, burn: 100 },
    // 羊毛・カーペット・その他 Java 版標準可燃物
    WHITE_WOOL: { ignite: 30, burn: 60 },
    WHITE_WOOL_CARPET: { ignite: 60, burn: 20 },
    TNT: { ignite: 15, burn: 100 },
    BOOKSHELF: { ignite: 30, burn: 20 },
    COAL_BLOCK: { ignite: 5, burn: 5 },
    HAY_BLOCK: { ignite: 60, burn: 20 },
    DRIED_KELP_BLOCK: { ignite: 30, burn: 60 },
    COMPOSTER: { ignite: 5, burn: 20 },
    BEEHIVE: { ignite: 5, burn: 20 },
    TARGET: { ignite: 15, burn: 20 },
    LECTERN: { ignite: 30, burn: 20 },
    SCAFFOLDING: { ignite: 60, burn: 60 }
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
        isRaining = () => false,
        isRainingAt = () => false,
        isHumidAt = () => false,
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

    // 1. 全ブロック定義から Java Edition 準拠の系統別可燃性を自動登録
    //    （白樺・16色羊毛/カーペット・花類・将来木種を漏れなく網羅、ドア/チェスト/苗木等は不燃維持）
    if (blockTypes) {
        for (const [key, rawId] of Object.entries(blockTypes)) {
            const id = rawId | 0;
            if (id <= 0 || id >= igniteOddsById.length) continue;
            const cfg = blockConfigFastArray ? blockConfigFastArray[id] : null;

            // ネザー木材（真紅・歪んだ木）は不燃
            if (key.includes("CRIMSON") || key.includes("WARPED")) continue;

            if (key.startsWith("LOG_") || (cfg && cfg.isLog === true)) {
                registerFlammable(id, 5, 5);
            } else if (key.startsWith("LEAVES_") || (cfg && cfg.geometryType === "leaves")) {
                registerFlammable(id, 30, 60);
            } else if (key.endsWith("_WOOL_CARPET") || key.endsWith("_CARPET")) {
                registerFlammable(id, 60, 20);
            } else if (key.endsWith("_WOOL")) {
                registerFlammable(id, 30, 60);
            } else if (
                key.endsWith("_FENCE_GATE") ||
                (
                    key.startsWith("PLANKS_") &&
                    !key.includes("DOOR") &&
                    !key.includes("BUTTON") &&
                    !key.includes("PRESSURE_PLATE")
                )
            ) {
                registerFlammable(id, 5, 20);
            } else if (key.startsWith("FLOWER")) {
                registerFlammable(id, 60, 100);
            }
        }
    }

    // 2. 標準可燃物・無限燃焼土台を一括登録
    for (const [k, odds] of Object.entries(DEFAULT_FLAMMABLES)) {
        registerFlammable(k, odds.ignite, odds.burn);
    }
    for (let i = 0; i < DEFAULT_INFINITE_BASES.length; i++) {
        registerInfiniteBurnBase(DEFAULT_INFINITE_BASES[i]);
    }

    // 3. 個別ブロック定義側の明示 flammable 指定がある場合は最優先で上書き
    if (blockConfigFastArray) {
        for (let id = 1; id < igniteOddsById.length && id < blockConfigFastArray.length; id++) {
            const cfg = blockConfigFastArray[id];
            if (!cfg) continue;
            if (cfg.flammable === false) {
                igniteOddsById[id] = 0;
                burnOddsById[id] = 0;
            } else if (cfg.flammable && typeof cfg.flammable === "object") {
                registerFlammable(id, cfg.flammable.ignite, cfg.flammable.burn);
            }
        }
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

    function scheduleFireTickIfUnscheduled(wx, wy, wz) {
        if (!tickScheduler) return;
        if (typeof tickScheduler.hasScheduled === "function" && tickScheduler.hasScheduled(wx, wy, wz, "fire")) {
            return;
        }
        scheduleFireTick(wx, wy, wz);
    }

    function makeFireRaw(age) {
        const clampedAge = Math.max(0, Math.min(15, age | 0));
        const meta = setBlockStateProp(blockTypes.FIRE, 0, "age", clampedAge);
        return packRawBlock(blockTypes.FIRE, meta);
    }

    /**
     * Java Edition FireBlock#isNearRain 準拠:
     * 自身の座標または水平4隣接に雨が当たっているか判定
     */
    function isNearRain(wx, wy, wz) {
        return (
            isRainingAt(wx, wy, wz) ||
            isRainingAt(wx - 1, wy, wz) ||
            isRainingAt(wx + 1, wy, wz) ||
            isRainingAt(wx, wy, wz - 1) ||
            isRainingAt(wx, wy, wz + 1)
        );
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

        if (nextInt(Math.max(1, chanceBound)) < burnOdds) {
            // Java Edition FireBlock#checkBurnOut: TNT が燃え尽きた場合は即座に着火させる
            if (blockTypes.TNT && id === blockTypes.TNT && typeof onIgniteTnt === "function") {
                onIgniteTnt(nx, ny, nz, 80);
                return;
            }
            // 雨が当たっていない場合のみ一定確率で炎が燃え移り、それ以外は燃え尽きて消滅
            if (nextInt(fireAge + 10) < 5 && !isRainingAt(nx, ny, nz)) {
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
        const rainingNow = !!isRaining();

        // 2. Java Edition 準拠: 雨による自然消火（無限燃焼土台の上以外、確率 20% + age * 3%）
        if (!isInfinite && rainingNow && isNearRain(x, y, z) && nextInt(100) < (20 + age * 3)) {
            setWorldBlock(x, y, z, blockTypes.SKY);
            return;
        }

        // 3. age 進行 (0..15)
        const nextAge = Math.min(15, age + Math.floor(nextInt(3) / 2));
        if (nextAge !== age) {
            const nextRaw = makeFireRaw(nextAge);
            if (typeof setBlockSilent === "function") {
                setBlockSilent(x, y, z, nextRaw);
            } else {
                setWorldBlock(x, y, z, nextRaw, { notifyNC: false, notifyPP: false, notifyRedstone: false, notifyFluid: false });
            }
        }

        // 4. 自然鎮火判定（無限燃焼土台の上以外）
        if (!isInfinite) {
            if (!hasValidFlammableNeighbor(x, y, z)) {
                if (!isSolidFireSupportRaw(belowRaw) || age > 3) {
                    setWorldBlock(x, y, z, blockTypes.SKY);
                } else {
                    // Java Edition 準拠: 隣接に可燃物がない孤立炎は延焼せず次回チェックのみ予約して終了
                    scheduleFireTick(x, y, z);
                }
                return;
            }
            if (age === 15 && getIgniteOdds(belowId) === 0 && nextInt(4) === 0) {
                setWorldBlock(x, y, z, blockTypes.SKY);
                return;
            }
        }

        // 5. 次回の炎Tickを予約
        scheduleFireTick(x, y, z);

        // 6. 高湿度バイオーム補正（沼地・ジャングル等: 燃え尽き上限 -50 / 延焼率 1/2）
        const isHumid = !!isHumidAt(x, z);
        const humidDelta = isHumid ? -50 : 0;

        // 7. 6近傍の可燃ブロックに対する焼失＆燃え移り判定 (checkBurnOut)
        for (let i = 0; i < 6; i++) {
            checkBurnOut(
                x + DIRS_6_DX[i],
                y + DIRS_6_DY[i],
                z + DIRS_6_DZ[i],
                DIRS_6_BURN_BOUND[i] + humidDelta,
                age
            );
        }

        // 8. 3x6x3 (dx:-1..1, dz:-1..1, dy:-1..4) 範囲への火の延焼 (Java Edition FireBlock#tick 完全準拠)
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

                    let spreadChance = Math.floor((encourage + 40 + difficulty * 7) / (age + 30));
                    if (isHumid) {
                        spreadChance >>= 1;
                    }
                    if (
                        spreadChance > 0 &&
                        nextInt(heightPenalty) <= spreadChance &&
                        (!rainingNow || !isNearRain(nx, ny, nz))
                    ) {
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
            scheduleFireTickIfUnscheduled(wx, wy, wz);
        }
        for (let i = 0; i < 6; i++) {
            const nx = wx + DIRS_6_DX[i];
            const ny = wy + DIRS_6_DY[i];
            const nz = wz + DIRS_6_DZ[i];
            const nRaw = getWorldRawLoaded(nx, ny, nz);
            if (nRaw > 0 && getRawBlockId(nRaw) === FIRE) {
                scheduleFireTickIfUnscheduled(nx, ny, nz);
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