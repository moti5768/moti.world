"use strict";
import { getRawBlockId, getRawLocalState, packRawBlock } from '../blockstate.js';
import { encodeWorldBlockKey as encodeBlockKey } from '../world/tick_scheduler.js';

/* ======================================================
   【BlockEntity (旧 TileEntity) 管理エンジン】(blocks/block_entity.js)
   - Minecraft Java Edition BlockEntity / AbstractFurnaceBlockEntity 完全準拠
   - かまど: 実燃料スロット・RecipeEngine 連携・200 ticks 精錬・進行度巻き戻し・lit 自動同期
   - ブロック破壊時の格納アイテムドロップ・コンパレーターアナログ信号・IndexedDB 永続化
   ====================================================== */

const _blockEntityTypes = new Map();

export function registerBlockEntityType(typeId, spec) {
    if (!typeId || !spec || typeof spec !== "object") return null;
    const entry = Object.freeze({
        id: typeId,
        createData: typeof spec.createData === "function" ? spec.createData : () => ({}),
        tick: typeof spec.tick === "function" ? spec.tick : null,
        serialize: typeof spec.serialize === "function" ? spec.serialize : (data) => structuredCloneSafe(data),
        deserialize: typeof spec.deserialize === "function" ? spec.deserialize : (saved) => structuredCloneSafe(saved),
        onRemoved: typeof spec.onRemoved === "function" ? spec.onRemoved : null
    });
    _blockEntityTypes.set(typeId, entry);
    return entry;
}

export function getBlockEntityType(typeId) {
    return _blockEntityTypes.get(typeId) || null;
}

function structuredCloneSafe(obj) {
    return obj ? JSON.parse(JSON.stringify(obj)) : {};
}

function sanitizeSlotItem(raw) {
    if (!raw || typeof raw.key !== "string" || !raw.key) return null;
    const count = raw.count | 0;
    if (count <= 0) return null;
    const item = { key: raw.key, count: Math.min(64, count) };
    if (Number.isInteger(raw.durability) && raw.durability >= 0) {
        item.durability = raw.durability;
    }
    return item;
}

// 後方互換フォールバック用（RecipeEngine 未注入時のみ参照）
export const SMELTING_RECIPES = {
    COBBLE_STONE: "STONE",
    SAND: "GLASS",
    IRON_ORE: "IRON_INGOT",
    GOLD_ORE: "GOLD_INGOT",
    COAL_ORE: "COAL",
    LOG_OAK: "CHARCOAL",
    REDSTONE_ORE: "REDSTONE_WIRE",
    STONE_SLAB: "SMOOTHSTONE_SLAB"
};

export function registerSmeltingRecipe(inputKey, outputKey) {
    if (inputKey && outputKey) SMELTING_RECIPES[inputKey] = outputKey;
}

// ======================================================
// 標準 BlockEntityType 登録（チェスト・コンパレーター・かまど）
// ======================================================
registerBlockEntityType("minecraft:chest", {
    createData: () => ({
        customName: "",
        slots: new Array(27).fill(null)
    }),
    deserialize: (saved) => {
        const slots = new Array(27).fill(null);
        if (saved && Array.isArray(saved.slots)) {
            for (let i = 0; i < 27; i++) {
                slots[i] = sanitizeSlotItem(saved.slots[i]);
            }
        }
        return {
            customName: (saved && typeof saved.customName === "string") ? saved.customName : "",
            slots
        };
    },
    onRemoved: (be, ctx) => {
        if (!be.data || !Array.isArray(be.data.slots) || typeof ctx.dropSlotItem !== "function") return;
        for (let i = 0; i < be.data.slots.length; i++) {
            const item = be.data.slots[i];
            if (item && item.key && item.count > 0) {
                ctx.dropSlotItem(item.key, be.x, be.y, be.z, item.count);
            }
        }
    }
});

registerBlockEntityType("minecraft:comparator", {
    createData: () => ({
        outputSignal: 0
    })
});

registerBlockEntityType("minecraft:furnace", {
    createData: () => ({
        burnTime: 0,
        burnDuration: 0,
        cookTime: 0,
        cookTimeTotal: 200, // Java Edition 標準: 200 ticks (10秒)
        input: null,        // { key, count } | null
        fuel: null,         // { key, count } | null
        output: null        // { key, count } | null
    }),
    deserialize: (saved) => {
        const s = saved || {};
        // 旧バージョンセーブデータの fuelCount を石炭スロットへ自動移行
        let fuel = sanitizeSlotItem(s.fuel);
        if (!fuel && (s.fuelCount | 0) > 0) {
            fuel = { key: "COAL", count: Math.min(64, s.fuelCount | 0) };
        }
        return {
            burnTime: Math.max(0, s.burnTime | 0),
            burnDuration: Math.max(0, s.burnDuration | 0),
            cookTime: Math.max(0, s.cookTime | 0),
            cookTimeTotal: Math.max(20, (s.cookTimeTotal | 0) || 200),
            input: sanitizeSlotItem(s.input),
            fuel,
            output: sanitizeSlotItem(s.output)
        };
    },
    onRemoved: (be, ctx) => {
        const d = be.data;
        if (!d || typeof ctx.dropSlotItem !== "function") return;
        if (d.input && d.input.key && d.input.count > 0) ctx.dropSlotItem(d.input.key, be.x, be.y, be.z, d.input.count);
        if (d.fuel && d.fuel.key && d.fuel.count > 0) ctx.dropSlotItem(d.fuel.key, be.x, be.y, be.z, d.fuel.count);
        if (d.output && d.output.key && d.output.count > 0) ctx.dropSlotItem(d.output.key, be.x, be.y, be.z, d.output.count);
    },
    tick: (be, ctx) => {
        const d = be.data;
        if (d.burnTime <= 0 && d.cookTime <= 0 && (!d.fuel || d.fuel.count <= 0)) return;
        const wasLit = d.burnTime > 0;
        let invChanged = false;

        // 1. 燃焼中の残り時間を毎 tick 1 減少（原料が無くても燃え続ける＝Java版準拠）
        if (d.burnTime > 0) {
            d.burnTime--;
        }

        // 2. 現在の原料に対する精錬レシピ解決
        const hasInput = !!(d.input && d.input.key && d.input.count > 0);
        const recipe = hasInput ? ctx.matchSmelting(d.input.key) : null;
        const maxOutStack = recipe ? ctx.getMaxStack(recipe.resultKey) : 64;
        const canBurn = !!(
            recipe &&
            (!d.output || (d.output.key === recipe.resultKey && d.output.count < maxOutStack))
        );

        // 3. 燃焼中でなく精錬可能なら、燃料スロットから1個消費して着火
        if (d.burnTime <= 0 && canBurn && d.fuel && d.fuel.key && d.fuel.count > 0) {
            const fuelTicks = ctx.getFuelBurnTicks(d.fuel.key);
            if (fuelTicks > 0) {
                d.burnTime = fuelTicks;
                d.burnDuration = fuelTicks;
                const usedFuelKey = d.fuel.key;
                d.fuel.count--;
                if (d.fuel.count <= 0) {
                    // Java Edition 準拠: 溶岩バケツ消費後は燃料スロットへ空バケツを残す
                    d.fuel = (usedFuelKey === "LAVA_BUCKET") ? { key: "BUCKET", count: 1 } : null;
                }
                invChanged = true;
            }
        }

        // 4. 精錬進行・完了・ロールバック（Java Edition AbstractFurnaceBlockEntity#serverTick 完全一致）
        if (d.burnTime > 0 && canBurn) {
            const targetTotal = Math.max(20, (recipe.cookingTime | 0) || 200);
            if (d.cookTimeTotal !== targetTotal) {
                d.cookTimeTotal = targetTotal;
            }
            d.cookTime++;
            if (d.cookTime >= d.cookTimeTotal) {
                d.cookTime = 0;
                d.input.count--;
                if (d.input.count <= 0) d.input = null;

                if (!d.output) {
                    d.output = { key: recipe.resultKey, count: 1 };
                } else {
                    d.output.count++;
                }
                invChanged = true;
            }
        } else if (!canBurn) {
            // 原料が無い・精錬不可・完成品満杯時は即時 0 リセット
            if (d.cookTime !== 0) d.cookTime = 0;
        } else if (d.cookTime > 0) {
            // 原料はあるが燃料切れになった場合は 2 ticks/tick の速度で巻き戻し
            d.cookTime = Math.max(0, d.cookTime - 2);
        }

        const isLit = d.burnTime > 0;
        if (wasLit !== isLit) {
            ctx.setBlockProp(be.x, be.y, be.z, "lit", isLit);
        }
        if (invChanged && typeof ctx.onInventoryChanged === "function") {
            ctx.onInventoryChanged(be.x, be.y, be.z);
        }
    }
});

registerBlockEntityType("minecraft:mob_spawner", {
    createData: () => ({
        mobType: "zombie",
        delay: 20
    }),
    deserialize: (saved) => {
        const s = saved || {};
        return {
            mobType: (typeof s.mobType === "string" && s.mobType) ? s.mobType : "zombie",
            delay: Math.max(0, (s.delay | 0) || 20)
        };
    },
    tick: (be, ctx) => {
        const d = be.data;
        if (!d || typeof ctx.getPlayerPosition !== "function") return;

        const pPos = ctx.getPlayerPosition();
        if (!pPos) return;

        const cx = be.x + 0.5;
        const cy = be.y + 0.5;
        const cz = be.z + 0.5;
        const dx = pPos.x - cx;
        const dy = pPos.y - cy;
        const dz = pPos.z - cz;
        // Java Edition MobSpawnerBaseLogic#isNearPlayer 準拠: 16ブロック以内でのみ稼働
        if (dx * dx + dy * dy + dz * dz > 256.0) return;

        if (typeof ctx.spawnEffectParticle === "function" && Math.random() < 0.25) {
            const px = be.x + Math.random();
            const py = be.y + Math.random();
            const pz = be.z + Math.random();
            ctx.spawnEffectParticle("smoke", px, py, pz, 0, 0, 0, 0.9);
            ctx.spawnEffectParticle("flame", px, py, pz, 0, 0, 0, 0.9);
        }

        if (d.delay > 0) {
            d.delay--;
            return;
        }

        if (typeof ctx.spawnMob !== "function") {
            d.delay = 200;
            return;
        }

        // Java Edition 準拠: 周囲 9x9x9 に同種モブが 6 体以上いる場合は待機リセット
        const nearby = (typeof ctx.countNearbyMobs === "function")
            ? ctx.countNearbyMobs(d.mobType, cx, cy, cz, 4.5)
            : 0;
        if (nearby >= 6) {
            d.delay = 200 + ((Math.random() * 600) | 0);
            return;
        }

        let spawnedAny = false;
        const skyFactor = (typeof ctx.getSkyLightFactor === "function") ? ctx.getSkyLightFactor() : 1.0;

        for (let i = 0; i < 4; i++) {
            const sx = be.x + (Math.random() - Math.random()) * 4.0 + 0.5;
            const sy = be.y + ((Math.random() * 3) | 0) - 1;
            const sz = be.z + (Math.random() - Math.random()) * 4.0 + 0.5;
            const bx = Math.floor(sx);
            const by = Math.floor(sy);
            const bz = Math.floor(sz);

            if (typeof ctx.isSolidAt === "function") {
                if (ctx.isSolidAt(bx, by, bz) || ctx.isSolidAt(bx, by + 1, bz)) continue;
            }

            if (typeof ctx.getWorldLightCell === "function") {
                const cell = ctx.getWorldLightCell(bx, by, bz);
                if (cell >= 0) {
                    const blkLight = cell & 15;
                    const effSkyLight = ((cell >> 4) & 15) * skyFactor;
                    if (blkLight > 7 || effSkyLight > 7.5) continue;
                }
            }

            if (ctx.spawnMob(d.mobType, sx, sy, sz)) {
                spawnedAny = true;
                if (typeof ctx.spawnEffectParticle === "function") {
                    for (let p = 0; p < 5; p++) {
                        ctx.spawnEffectParticle(
                            "flame",
                            sx + (Math.random() - 0.5) * 0.8,
                            sy + Math.random() * 1.2,
                            sz + (Math.random() - 0.5) * 0.8,
                            0, 0.03, 0, 1.0
                        );
                    }
                }
            }
        }

        d.delay = spawnedAny
            ? (200 + ((Math.random() * 600) | 0))
            : (100 + ((Math.random() * 100) | 0));
    }
});

export function createBlockEntityManager(deps) {
    const {
        isChunkLoaded,
        getWorldRawLoaded,
        setBlockFromWorldTick,
        setBlockStateProp,
        recipeEngine = null,
        getMaxStackSize = null,
        onDropItem = null,
        onRemovedEntity = null,
        onMessage = null,
        onInventoryChanged = null,
        getPlayerPosition = null,
        getWorldLightCell = null,
        getSkyLightFactor = null,
        isSolidAt = null,
        countNearbyMobs = null,
        spawnMob = null,
        spawnEffectParticle = null
    } = deps;

    const entitiesByKey = new Map();
    const entitiesByChunk = new Map(); // Map<chunkKey, Set<BlockEntity>>
    const tickingSet = new Set();

    function encodeChunkKeyLocal(cx, cz) {
        return ((cx & 0xFFFF) << 16) | (cz & 0xFFFF);
    }

    function addToChunkIndex(be) {
        const cKey = encodeChunkKeyLocal(be.x >> 4, be.z >> 4);
        let bucket = entitiesByChunk.get(cKey);
        if (!bucket) {
            bucket = new Set();
            entitiesByChunk.set(cKey, bucket);
        }
        bucket.add(be);
    }

    function removeFromChunkIndex(be) {
        const cKey = encodeChunkKeyLocal(be.x >> 4, be.z >> 4);
        const bucket = entitiesByChunk.get(cKey);
        if (!bucket) return;
        bucket.delete(be);
        if (bucket.size === 0) {
            entitiesByChunk.delete(cKey);
        }
    }

    const getMaxStack = (key) => {
        if (typeof getMaxStackSize === "function") return getMaxStackSize(key);
        return 64;
    };

    const tickCtx = {
        getRaw: getWorldRawLoaded,
        setBlockProp: (wx, wy, wz, propName, value) => {
            const raw = getWorldRawLoaded(wx, wy, wz);
            if (raw <= 0) return false;
            const id = getRawBlockId(raw);
            const meta = getRawLocalState(raw);
            const nextMeta = setBlockStateProp(id, meta, propName, value);
            if (nextMeta === meta) return false;
            return setBlockFromWorldTick(wx, wy, wz, packRawBlock(id, nextMeta), true);
        },
        matchSmelting: (inputKey) => {
            if (recipeEngine && typeof recipeEngine.matchSmelting === "function") {
                return recipeEngine.matchSmelting(inputKey);
            }
            const res = SMELTING_RECIPES[inputKey];
            return res ? { inputKey, resultKey: res, cookingTime: 200, experience: 0.1 } : null;
        },
        getFuelBurnTicks: (fuelKey) => {
            if (recipeEngine && typeof recipeEngine.getFuelBurnTicks === "function") {
                return recipeEngine.getFuelBurnTicks(fuelKey);
            }
            return (fuelKey === "COAL" || fuelKey === "CHARCOAL")
                ? 1600
                : (fuelKey === "PLANKS_OAK" || fuelKey === "LOG_OAK" ? 300 : 0);
        },
        getMaxStack,
        dropSlotItem: (key, wx, wy, wz, count) => {
            if (typeof onDropItem === "function") onDropItem(key, wx, wy, wz, count);
        },
        onMessage,
        onInventoryChanged,
        getPlayerPosition,
        getWorldLightCell,
        getSkyLightFactor,
        isSolidAt,
        countNearbyMobs,
        spawnMob,
        spawnEffectParticle
    };

    /**
     * Java Edition AbstractContainerMenu.getRedstoneSignalFromContainer 準拠:
     * 指定座標にコンテナ系 BlockEntity があれば充填率 0..15 を返す（対象外は -1）
     */
    function getAnalogSignal(wx, wy, wz) {
        const be = get(wx, wy, wz);
        if (!be || !be.data) return -1;

        if (be.type === "minecraft:chest") {
            const slots = be.data.slots;
            if (!Array.isArray(slots) || slots.length === 0) return 0;
            let nonEmpty = 0;
            let fillSum = 0;
            for (let i = 0; i < slots.length; i++) {
                const s = slots[i];
                if (s && s.count > 0) {
                    nonEmpty++;
                    fillSum += Math.min(1.0, s.count / getMaxStack(s.key));
                }
            }
            return nonEmpty === 0 ? 0 : (Math.floor((fillSum / slots.length) * 14) + 1);
        }

        if (be.type === "minecraft:furnace") {
            const d = be.data;
            let nonEmpty = 0;
            let fillSum = 0;
            if (d.input && d.input.count > 0) { nonEmpty++; fillSum += Math.min(1.0, d.input.count / getMaxStack(d.input.key)); }
            if (d.fuel && d.fuel.count > 0) { nonEmpty++; fillSum += Math.min(1.0, d.fuel.count / getMaxStack(d.fuel.key)); }
            if (d.output && d.output.count > 0) { nonEmpty++; fillSum += Math.min(1.0, d.output.count / getMaxStack(d.output.key)); }
            return nonEmpty === 0 ? 0 : (Math.floor((fillSum / 3) * 14) + 1);
        }

        return -1;
    }

    function create(wx, wy, wz, typeId, initialData = null, options = null) {
        const spec = _blockEntityTypes.get(typeId);
        if (!spec) {
            console.warn(`[BlockEntity] 未登録のタイプ: ${typeId}`);
            return null;
        }
        const x = wx | 0, y = wy | 0, z = wz | 0;
        const key = encodeBlockKey(x, y, z);

        if (entitiesByKey.has(key)) {
            remove(x, y, z);
        }

        const be = {
            key,
            x, y, z,
            type: typeId,
            spec,
            natural: !!(options && options.natural),
            data: initialData ? spec.deserialize(initialData) : spec.createData()
        };
        entitiesByKey.set(key, be);
        addToChunkIndex(be);
        if (spec.tick) tickingSet.add(be);
        return be;
    }

    function markTouched(be) {
        if (be) be.natural = false;
    }

    function evictNaturalInChunk(cx, cz) {
        const cKey = encodeChunkKeyLocal(cx | 0, cz | 0);
        const bucket = entitiesByChunk.get(cKey);
        if (!bucket || bucket.size === 0) return 0;

        let removed = 0;
        for (const be of bucket) {
            if (!be.natural) continue;
            bucket.delete(be);
            entitiesByKey.delete(be.key);
            tickingSet.delete(be);
            removed++;
        }
        if (bucket.size === 0) {
            entitiesByChunk.delete(cKey);
        }
        return removed;
    }

    function get(wx, wy, wz) {
        return entitiesByKey.get(encodeBlockKey(wx | 0, wy | 0, wz | 0)) || null;
    }

    function remove(wx, wy, wz) {
        const key = encodeBlockKey(wx | 0, wy | 0, wz | 0);
        const be = entitiesByKey.get(key);
        if (!be) return false;

        entitiesByKey.delete(key);
        removeFromChunkIndex(be);
        tickingSet.delete(be);
        if (be.spec.onRemoved) {
            be.spec.onRemoved(be, tickCtx);
        }
        if (typeof onRemovedEntity === "function") {
            onRemovedEntity(be);
        }
        return true;
    }

    function tick() {
        if (tickingSet.size === 0) return;
        for (const be of tickingSet) {
            const cx = be.x >> 4;
            const cz = be.z >> 4;
            if (!isChunkLoaded(cx, cz)) continue;
            be.spec.tick(be, tickCtx);
        }
    }

    function clear() {
        entitiesByKey.clear();
        entitiesByChunk.clear();
        tickingSet.clear();
    }

    function exportState() {
        const out = [];
        for (const be of entitiesByKey.values()) {
            out.push({
                id: be.type,
                x: be.x,
                y: be.y,
                z: be.z,
                data: be.spec.serialize(be.data)
            });
        }
        return out;
    }

    function importState(savedList) {
        clear();
        if (!Array.isArray(savedList)) return;
        for (let i = 0; i < savedList.length; i++) {
            const s = savedList[i];
            if (!s || typeof s.id !== "string") continue;
            create(s.x | 0, s.y | 0, s.z | 0, s.id, s.data || null);
        }
    }

    return {
        get count() { return entitiesByKey.size; },
        create,
        get,
        remove,
        markTouched,
        evictNaturalInChunk,
        tick,
        clear,
        getAnalogSignal,
        exportState,
        importState,
        registerType: registerBlockEntityType
    };
}