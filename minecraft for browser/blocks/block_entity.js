"use strict";
import { getBlockStateProp, hasBlockStateProp, getRawBlockId, getRawLocalState, packRawBlock } from '../blockstate.js';
import { encodeWorldBlockKey as encodeBlockKey } from '../world/tick_scheduler.js';
import { cloneEnchantments, hasEnchantments } from '../world/enchantment_engine.js';
import { getBlockConfiguration } from './registry.js';
import { extractItemMeta } from './definitions/shared.js';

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

function applyItemMeta(target, durability = null, enchantments = null, itemMeta = null) {
    const resolvedDur = (Number.isInteger(durability) && durability >= 0)
        ? durability
        : ((itemMeta && Number.isInteger(itemMeta.durability) && itemMeta.durability >= 0) ? itemMeta.durability : null);
    if (resolvedDur !== null) {
        target.durability = resolvedDur;
    }
    const resolvedEnch = cloneEnchantments(enchantments || (itemMeta ? itemMeta.enchantments : null));
    if (resolvedEnch) {
        target.enchantments = resolvedEnch;
    }
    if (itemMeta && typeof itemMeta.customName === "string" && itemMeta.customName.length > 0) {
        target.customName = itemMeta.customName;
    }
    if (itemMeta && Number.isInteger(itemMeta.repairCost) && itemMeta.repairCost > 0) {
        target.repairCost = itemMeta.repairCost;
    }
    return target;
}

function hasIncomingItemMeta(durability = null, enchantments = null, itemMeta = null) {
    if (Number.isInteger(durability) && durability >= 0) return true;
    if (enchantments && Object.keys(enchantments).length > 0) return true;
    if (!itemMeta || typeof itemMeta !== "object") return false;
    if (Number.isInteger(itemMeta.durability) && itemMeta.durability >= 0) return true;
    if (itemMeta.enchantments && Object.keys(itemMeta.enchantments).length > 0) return true;
    if (typeof itemMeta.customName === "string" && itemMeta.customName.length > 0) return true;
    if (Number.isInteger(itemMeta.repairCost) && itemMeta.repairCost > 0) return true;
    return false;
}

function hasSlotItemMeta(slot) {
    if (!slot || typeof slot !== "object") return false;
    if (Number.isInteger(slot.durability) && slot.durability >= 0) return true;
    if (hasEnchantments(slot)) return true;
    if (typeof slot.customName === "string" && slot.customName.length > 0) return true;
    if (Number.isInteger(slot.repairCost) && slot.repairCost > 0) return true;
    return false;
}

function sanitizeSlotItem(raw) {
    if (!raw || typeof raw.key !== "string" || !raw.key) return null;
    const count = raw.count | 0;
    if (count <= 0) return null;
    const item = { key: raw.key, count: Math.min(64, count) };
    return applyItemMeta(item, raw.durability ?? null, raw.enchantments ?? null, raw);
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
function createSlotContainerSpec(slotCount) {
    return {
        createData: () => ({
            customName: "",
            slots: new Array(slotCount).fill(null)
        }),
        deserialize: (saved) => {
            const slots = new Array(slotCount).fill(null);
            if (saved && Array.isArray(saved.slots)) {
                for (let i = 0; i < slotCount; i++) {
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
                    ctx.dropSlotItem(item.key, be.x, be.y, be.z, item.count, extractItemMeta(item));
                }
            }
        }
    };
}

registerBlockEntityType("minecraft:chest", createSlotContainerSpec(27));

registerBlockEntityType("minecraft:comparator", {
    createData: () => ({
        outputSignal: 0
    })
});

registerBlockEntityType("minecraft:dispenser", createSlotContainerSpec(9));
registerBlockEntityType("minecraft:dropper", createSlotContainerSpec(9));

const HOPPER_DIR_MAP = {
    down: { dx: 0, dy: -1, dz: 0, targetSide: "up" },
    north: { dx: 0, dy: 0, dz: -1, targetSide: "south" },
    east: { dx: 1, dy: 0, dz: 0, targetSide: "west" },
    south: { dx: 0, dy: 0, dz: 1, targetSide: "north" },
    west: { dx: -1, dy: 0, dz: 0, targetSide: "east" }
};

registerBlockEntityType("minecraft:hopper", {
    createData: () => ({
        customName: "",
        transferCooldown: 0,
        slots: new Array(5).fill(null)
    }),
    deserialize: (saved) => {
        const slots = new Array(5).fill(null);
        if (saved && Array.isArray(saved.slots)) {
            for (let i = 0; i < 5; i++) {
                slots[i] = sanitizeSlotItem(saved.slots[i]);
            }
        }
        return {
            customName: (saved && typeof saved.customName === "string") ? saved.customName : "",
            transferCooldown: Math.max(0, (saved && saved.transferCooldown) | 0),
            slots
        };
    },
    onRemoved: (be, ctx) => {
        if (!be.data || !Array.isArray(be.data.slots) || typeof ctx.dropSlotItem !== "function") return;
        for (let i = 0; i < be.data.slots.length; i++) {
            const item = be.data.slots[i];
            if (item && item.key && item.count > 0) {
                ctx.dropSlotItem(item.key, be.x, be.y, be.z, item.count, extractItemMeta(item));
            }
        }
    },
    tick: (be, ctx) => {
        const d = be.data;
        if (!d || !Array.isArray(d.slots)) return;
        be._lastTickId = ctx.getTickId();
        if (d.transferCooldown > 0) {
            d.transferCooldown--;
        }
        if (d.transferCooldown > 0) return;

        const selfRaw = ctx.getRaw(be.x, be.y, be.z);
        if (selfRaw <= 0) return;
        const selfId = getRawBlockId(selfRaw);
        const selfMeta = getRawLocalState(selfRaw);
        if (!getBlockStateProp(selfId, selfMeta, "enabled")) return;

        let pushed = false;
        let pulled = false;
        const slots = d.slots;

        // 1. 搬出 (Push): 向いている先のコンテナへ 1 個押し出す
        const facing = getBlockStateProp(selfId, selfMeta, "facing") || "down";
        const dir = HOPPER_DIR_MAP[facing] || HOPPER_DIR_MAP.down;
        const tx = be.x + dir.dx;
        const ty = be.y + dir.dy;
        const tz = be.z + dir.dz;

        if (ty >= 0 && ty < 256) {
            for (let i = 0; i < slots.length; i++) {
                const s = slots[i];
                if (!s || !s.key || s.count <= 0) continue;
                const sMeta = extractItemMeta(s);
                let moved = ctx.insertItem(tx, ty, tz, s.key, 1, s.durability ?? null, dir.targetSide, s.enchantments ?? null, be, sMeta);
                if (moved < 0 && typeof ctx.insertIntoMinecart === "function") {
                    moved = ctx.insertIntoMinecart(tx, ty, tz, s.key, 1, s.durability ?? null, s.enchantments ?? null, sMeta);
                }
                if (moved > 0) {
                    s.count -= moved;
                    if (s.count <= 0) slots[i] = null;
                    pushed = true;
                    break;
                }
                if (moved < 0) break; // 出力先にブロックコンテナもコンテナ付きトロッコも無し
            }
        }

        // 2. 搬入 (Pull): 真上のコンテナ -> コンテナ付きトロッコ -> ドロップアイテム の順で吸い込む
        const aboveY = be.y + 1;
        if (aboveY < 256) {
            const aboveBE = ctx.getEntity(be.x, aboveY, be.z);
            if (aboveBE && !ctx.isContainerBlocked(aboveBE) && (aboveBE.type === "minecraft:furnace" || Array.isArray(aboveBE.data?.slots))) {
                const extracted = ctx.extractMatchingItem(
                    be.x, aboveY, be.z,
                    (candKey, candDur, candEnch, candMeta) => ctx.canAcceptInSlots(slots, candKey, candDur, candEnch, candMeta),
                    "down"
                );
                if (extracted) {
                    ctx.insertItem(
                        be.x, be.y, be.z,
                        extracted.key, extracted.count,
                        extracted.durability ?? null, "up",
                        extracted.enchantments ?? null, be, extractItemMeta(extracted)
                    );
                    pulled = true;
                }
            } else {
                let pulledFromCart = false;
                if (typeof ctx.extractFromMinecart === "function") {
                    const extractedCart = ctx.extractFromMinecart(
                        be.x, aboveY, be.z,
                        (candKey, candDur, candEnch, candMeta) => ctx.canAcceptInSlots(slots, candKey, candDur, candEnch, candMeta)
                    );
                    if (extractedCart) {
                        ctx.insertItem(
                            be.x, be.y, be.z,
                            extractedCart.key, extractedCart.count,
                            extractedCart.durability ?? null, "up",
                            extractedCart.enchantments ?? null, be, extractItemMeta(extractedCart)
                        );
                        pulled = true;
                        pulledFromCart = true;
                    }
                }
                if (!pulledFromCart && typeof ctx.pullWorldItem === "function") {
                    const pulledItem = ctx.pullWorldItem(
                        be.x, be.y + 0.625, be.z,
                        be.x + 1.0, be.y + 2.0, be.z + 1.0,
                        (itemKey, availCount, itemMeta = null) =>
                            ctx.insertItem(
                                be.x, be.y, be.z,
                                itemKey, availCount,
                                itemMeta?.durability ?? null, "up",
                                itemMeta?.enchantments ?? null, be, itemMeta
                            )
                    );
                    if (pulledItem) {
                        pulled = true;
                    }
                }
            }
        }

        if (pushed || pulled) {
            d.transferCooldown = 8; // Java Edition 完全準拠: 8 game ticks (0.4秒 / 毎秒 2.5 個)
            // pulled 時は自ホッパーへの ctx.insertItem 内で既に markTouched / onInventoryChanged 済みのため重複発火を回避
            if (pushed && !pulled) {
                ctx.markTouched(be);
                if (typeof ctx.onInventoryChanged === "function") {
                    ctx.onInventoryChanged(be.x, be.y, be.z);
                }
            }
        }
    }
});
registerBlockEntityType("minecraft:furnace", {
    createData: () => ({
        burnTime: 0,
        burnDuration: 0,
        cookTime: 0,
        cookTimeTotal: 200, // Java Edition 標準: 200 ticks (10秒)
        storedXp: 0,        // 精錬完了ごとに蓄積する経験値（取り出し・破壊時に放出）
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
            storedXp: (Number.isFinite(s.storedXp) && s.storedXp > 0) ? s.storedXp : 0,
            input: sanitizeSlotItem(s.input),
            fuel,
            output: sanitizeSlotItem(s.output)
        };
    },
    onRemoved: (be, ctx) => {
        const d = be.data;
        if (!d || typeof ctx.dropSlotItem !== "function") return;
        if (d.input && d.input.key && d.input.count > 0) ctx.dropSlotItem(d.input.key, be.x, be.y, be.z, d.input.count, extractItemMeta(d.input));
        if (d.fuel && d.fuel.key && d.fuel.count > 0) ctx.dropSlotItem(d.fuel.key, be.x, be.y, be.z, d.fuel.count, extractItemMeta(d.fuel));
        if (d.output && d.output.key && d.output.count > 0) ctx.dropSlotItem(d.output.key, be.x, be.y, be.z, d.output.count, extractItemMeta(d.output));
        if (d.storedXp > 0 && typeof ctx.spawnXpOrbs === "function") {
            const whole = Math.floor(d.storedXp);
            const frac = d.storedXp - whole;
            const totalXp = whole + (Math.random() < frac ? 1 : 0);
            d.storedXp = 0;
            if (totalXp > 0) ctx.spawnXpOrbs(be.x + 0.5, be.y + 0.5, be.z + 0.5, totalXp);
        }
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
            (!d.output || (d.output.key === recipe.resultKey && d.output.count < maxOutStack && !hasSlotItemMeta(d.output)))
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
                const recipeXp = Number.isFinite(recipe.experience) ? recipe.experience : 0.1;
                if (recipeXp > 0) {
                    d.storedXp = (Number.isFinite(d.storedXp) ? d.storedXp : 0) + recipeXp;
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
            ctx.markTouched(be);
            ctx.setBlockProp(be.x, be.y, be.z, "lit", isLit, true);
        }
        if (invChanged) {
            ctx.markTouched(be);
            if (typeof ctx.onInventoryChanged === "function") {
                ctx.onInventoryChanged(be.x, be.y, be.z);
            }
        }
    }
});

function normalizeSpawnerMobType(raw) {
    if (typeof raw !== "string" || !raw.trim()) return "minecraft:pig";
    const s = raw.trim().toLowerCase();
    return s.includes(":") ? s : `minecraft:${s}`;
}

registerBlockEntityType("minecraft:mob_spawner", {
    createData: () => ({
        mobType: "minecraft:pig",
        delay: 20,
        spin: 0,
        prevSpin: 0
    }),
    serialize: (data) => ({
        mobType: normalizeSpawnerMobType(data && data.mobType),
        delay: Math.max(0, (data && data.delay) | 0)
    }),
    deserialize: (saved) => {
        const s = saved || {};
        return {
            mobType: normalizeSpawnerMobType(s.mobType),
            delay: Math.max(0, (s.delay | 0) || 20),
            spin: 0,
            prevSpin: 0
        };
    },
    tick: (be, ctx) => {
        const d = be.data;
        if (!d || typeof ctx.getPlayerPosition !== "function") return;

        d.mobType = normalizeSpawnerMobType(d.mobType);
        d.prevSpin = d.spin || 0;

        const pPos = ctx.getPlayerPosition();
        if (!pPos) return;

        const cx = be.x + 0.5;
        const cy = be.y + 0.5;
        const cz = be.z + 0.5;
        const dx = pPos.x - cx;
        const dy = pPos.y - cy;
        const dz = pPos.z - cz;
        // Java Edition MobSpawnerBaseLogic#isNearPlayer 準拠: 16ブロック以内でのみ稼働＆回転
        if (dx * dx + dy * dy + dz * dz > 256.0) return;

        // Java Edition BaseSpawner#clientTick 準拠: スポーン直前(delay小)ほど高速回転
        d.spin = (d.prevSpin + 1000.0 / (d.delay + 200.0)) % 360.0;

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

            if (typeof ctx.canSpawnerSpawnAt === "function") {
                if (!ctx.canSpawnerSpawnAt(d.mobType, sx, sy, sz)) continue;
            } else {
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

        // Java Edition 準拠: 湧き成功時は 200..799 ticks 待機、条件未達時は 20 ticks 後に再チェック
        d.delay = spawnedAny
            ? (200 + ((Math.random() * 600) | 0))
            : 20;
    }
});

registerBlockEntityType("minecraft:enchanting_table", {
    createData: () => ({
        tickCount: 0,
        open: 0,
        openPrev: 0,
        rot: 0,
        rotPrev: 0,
        targetRot: 0,
        pageFlip: 0,
        pageFlipPrev: 0,
        flipTarget: 0,
        flipSpeed: 0
    }),
    serialize: () => ({}),
    deserialize: () => ({
        tickCount: 0,
        open: 0,
        openPrev: 0,
        rot: 0,
        rotPrev: 0,
        targetRot: 0,
        pageFlip: 0,
        pageFlipPrev: 0,
        flipTarget: 0,
        flipSpeed: 0
    }),
    tick: (be, ctx) => {
        const d = be.data;
        if (!d) return;

        d.tickCount = (d.tickCount + 1) | 0;
        d.openPrev = d.open;
        d.rotPrev = d.rot;
        d.pageFlipPrev = d.pageFlip;

        const pPos = (typeof ctx.getPlayerPosition === "function") ? ctx.getPlayerPosition() : null;
        let nearPlayer = false;
        if (pPos) {
            const dx = pPos.x - (be.x + 0.5);
            const dy = pPos.y - (be.y + 0.5);
            const dz = pPos.z - (be.z + 0.5);
            if ((dx * dx + dy * dy + dz * dz) <= 9.0) {
                nearPlayer = true;
                d.targetRot = Math.atan2(dz, dx);
                d.open += 0.1;
                if (d.open < 0.5 || Math.floor(Math.random() * 40) === 0) {
                    const prevTarget = d.flipTarget;
                    do {
                        d.flipTarget += (Math.floor(Math.random() * 4) - Math.floor(Math.random() * 4));
                    } while (prevTarget === d.flipTarget);
                }
            }
        }

        if (!nearPlayer) {
            d.targetRot += 0.02;
            d.open -= 0.1;
        }

        while (d.rot >= Math.PI) d.rot -= Math.PI * 2;
        while (d.rot < -Math.PI) d.rot += Math.PI * 2;
        while (d.targetRot >= Math.PI) d.targetRot -= Math.PI * 2;
        while (d.targetRot < -Math.PI) d.targetRot += Math.PI * 2;

        let diff = d.targetRot - d.rot;
        while (diff >= Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        d.rot += diff * 0.4;

        if (d.open < 0.0) d.open = 0.0;
        else if (d.open > 1.0) d.open = 1.0;

        let f = (d.flipTarget - d.pageFlip) * 0.4;
        if (f < -0.2) f = -0.2;
        else if (f > 0.2) f = 0.2;
        d.flipSpeed += (f - d.flipSpeed) * 0.9;
        d.pageFlip += d.flipSpeed;

        // 周囲の本棚からエンチャント台へ吸い込まれる紫のルーン粒子演出（Java Edition 1.10 準拠）
        if (nearPlayer && ctx.bookshelfBlockId > 0 && typeof ctx.spawnEffectParticle === "function" && Math.random() < 0.25) {
            const ox = (Math.random() < 0.5 ? -2 : 2);
            const oz = ((Math.random() * 5) | 0) - 2;
            const swap = Math.random() < 0.5;
            const dx = swap ? ox : oz;
            const dz = swap ? oz : ox;
            const sx = be.x + dx;
            const sz = be.z + dz;
            const sy = be.y + (Math.random() < 0.5 ? 0 : 1);
            const raw = ctx.getRaw(sx, sy, sz);
            if (raw > 0 && getRawBlockId(raw) === ctx.bookshelfBlockId) {
                const midX = be.x + Math.trunc(dx / 2);
                const midZ = be.z + Math.trunc(dz / 2);
                if (ctx.getRaw(midX, be.y, midZ) === 0 && (sy === be.y || ctx.getRaw(midX, sy, midZ) === 0)) {
                    ctx.spawnEffectParticle(
                        "redstone",
                        sx + 0.5,
                        sy + 0.8,
                        sz + 0.5,
                        (be.x + 0.5 - (sx + 0.5)) * 0.05,
                        (be.y + 1.15 - (sy + 0.8)) * 0.05,
                        (be.z + 0.5 - (sz + 0.5)) * 0.05,
                        0.85
                    );
                }
            }
        }
    }
});

registerBlockEntityType("minecraft:daylight_detector", {
    createData: () => ({}),
    serialize: () => ({}),
    deserialize: () => ({}),
    tick: (be, ctx) => {
        // Java Edition 1.10.2 TileEntityDaylightDetector#update 準拠: 20 game ticks (1秒) ごとに更新
        if ((ctx.getTickId() % 20) !== 0) return;
        if (typeof ctx.updateDaylightDetector === "function") {
            ctx.updateDaylightDetector(be.x, be.y, be.z);
        }
    }
});

// Java Edition 1.10 準拠: レコード別コンパレーター出力強度 (1..12)
const MUSIC_DISC_SIGNAL_MAP = Object.freeze({
    RECORD_13: 1,
    RECORD_CAT: 2,
    RECORD_BLOCKS: 3,
    RECORD_CHIRP: 4,
    RECORD_FAR: 5,
    RECORD_MALL: 6,
    RECORD_MELLOHI: 7,
    RECORD_STAL: 8,
    RECORD_STRAD: 9,
    RECORD_WARD: 10,
    RECORD_11: 11,
    RECORD_WAIT: 12
});

registerBlockEntityType("minecraft:jukebox", {
    createData: () => ({
        recordKey: null
    }),
    serialize: (data) => ({
        recordKey: (data && typeof data.recordKey === "string" && data.recordKey) ? data.recordKey : null
    }),
    deserialize: (saved) => ({
        recordKey: (saved && typeof saved.recordKey === "string" && saved.recordKey) ? saved.recordKey : null
    }),
    onRemoved: (be, ctx) => {
        const recKey = be.data && be.data.recordKey;
        if (recKey && typeof ctx.dropSlotItem === "function") {
            ctx.dropSlotItem(recKey, be.x, be.y, be.z, 1);
        }
    }
});

export function createBlockEntityManager(deps) {
    const {
        isChunkLoaded,
        getWorldRawLoaded,
        setBlockFromWorldTick,
        setWorldBlock = null,
        setBlockStateProp,
        bookshelfBlockId = 0,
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
        canSpawnerSpawnAt = null,
        spawnMob = null,
        spawnEffectParticle = null,
        pullWorldItem = null,
        insertIntoMinecart = null,
        extractFromMinecart = null,
        onSpawnXpOrbs = null,
        updateDaylightDetector = null
    } = deps;

    const entitiesByKey = new Map();
    const entitiesByChunk = new Map(); // Map<chunkKey, Set<BlockEntity>>
    const tickingSet = new Set();
    const spawnerSet = new Set();
    const enchantingTableSet = new Set();
    let _managerTickId = 0;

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
        setBlockProp: (wx, wy, wz, propName, value, notifyNeighbors = false) => {
            const raw = getWorldRawLoaded(wx, wy, wz);
            if (raw <= 0) return false;
            const id = getRawBlockId(raw);
            const meta = getRawLocalState(raw);
            const nextMeta = setBlockStateProp(id, meta, propName, value);
            if (nextMeta === meta) return false;
            const nextRaw = packRawBlock(id, nextMeta);
            if (notifyNeighbors && typeof setWorldBlock === "function") {
                return setWorldBlock(wx, wy, wz, nextRaw, { persist: true });
            }
            return setBlockFromWorldTick(wx, wy, wz, nextRaw, true);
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
        bookshelfBlockId,
        getMaxStack,
        dropSlotItem: (key, wx, wy, wz, count, itemMeta = null) => {
            if (typeof onDropItem === "function") onDropItem(key, wx, wy, wz, count, itemMeta);
        },
        onMessage,
        onInventoryChanged,
        getPlayerPosition,
        getWorldLightCell,
        getSkyLightFactor,
        isSolidAt,
        countNearbyMobs,
        canSpawnerSpawnAt,
        spawnMob,
        spawnEffectParticle,
        pullWorldItem,
        insertIntoMinecart,
        extractFromMinecart,
        spawnXpOrbs: (x, y, z, xp) => {
            if (typeof onSpawnXpOrbs === "function") onSpawnXpOrbs(x, y, z, xp);
        },
        updateDaylightDetector,
        getEntity: (wx, wy, wz) => get(wx, wy, wz),
        markTouched: (be) => markTouched(be),
        getTickId: () => _managerTickId,
        isContainerBlocked: (be) => isChestBlocked(be),
        insertItem: (wx, wy, wz, key, count, durability, fromSide, enchantments = null, sourceHopper = null, itemMeta = null) =>
            insertItem(wx, wy, wz, key, count, durability, fromSide, enchantments, sourceHopper, itemMeta),
        extractMatchingItem: (wx, wy, wz, canAcceptFn, fromSide) => extractMatchingItem(wx, wy, wz, canAcceptFn, fromSide),
        canAcceptInSlots: (slots, key, durability, enchantments = null, itemMeta = null) => canAcceptInSlots(slots, key, durability, enchantments, itemMeta)
    };

    const CHEST_FACING_LIST = ['west', 'south', 'east', 'north'];
    const CHEST_RIGHT_DX = [0, 1, 0, -1];
    const CHEST_RIGHT_DZ = [1, 0, -1, 0];

    function getLargeChestPartner(be) {
        if (!be || be.type !== "minecraft:chest") return null;
        const raw = getWorldRawLoaded(be.x, be.y, be.z);
        if (raw <= 0) return null;
        const id = getRawBlockId(raw);
        const meta = getRawLocalState(raw);
        const type = getBlockStateProp(id, meta, "type");
        if (type !== "left" && type !== "right") return null;
        const facing = getBlockStateProp(id, meta, "facing");
        const fIdx = CHEST_FACING_LIST.indexOf(facing);
        if (fIdx < 0) return null;
        const rdx = CHEST_RIGHT_DX[fIdx];
        const rdz = CHEST_RIGHT_DZ[fIdx];
        const px = (type === "left") ? (be.x + rdx) : (be.x - rdx);
        const pz = (type === "left") ? (be.z + rdz) : (be.z - rdz);
        const partner = get(px, be.y, pz);
        if (!partner || partner.type !== "minecraft:chest") return null;
        return partner;
    }

    function isOpaqueCubeAt(wx, wy, wz) {
        if (wy < 0 || wy >= 256) return false;
        const raw = getWorldRawLoaded(wx, wy, wz);
        if (raw <= 0) return false;
        const id = getRawBlockId(raw);
        const cfg = getBlockConfiguration(id);
        if (!cfg) return false;
        if (cfg.isOpaqueCube === true) return true;
        return !!(
            cfg.isSlab === true &&
            hasBlockStateProp(id, "type") &&
            getBlockStateProp(id, getRawLocalState(raw), "type") === "double"
        );
    }

    function isChestBlocked(be) {
        if (!be || be.type !== "minecraft:chest") return false;
        if (isOpaqueCubeAt(be.x, be.y + 1, be.z)) return true;
        const partner = getLargeChestPartner(be);
        if (partner && isOpaqueCubeAt(partner.x, partner.y + 1, partner.z)) return true;
        return false;
    }

    function canAcceptInSlots(slots, key, durability = null, enchantments = null, itemMeta = null) {
        if (!Array.isArray(slots) || !key) return false;
        const maxStack = getMaxStack(key);
        const canMerge = !hasIncomingItemMeta(durability, enchantments, itemMeta);
        for (let i = 0; i < slots.length; i++) {
            const dst = slots[i];
            if (!dst) return true;
            if (canMerge && maxStack > 1 && dst.key === key && dst.count < maxStack && !hasSlotItemMeta(dst)) return true;
        }
        return false;
    }

    function insertIntoSlotTargets(targets, key, count, durability = null, enchantments = null, itemMeta = null) {
        const maxStack = getMaxStack(key);
        let rem = count | 0;
        const canMerge = !hasIncomingItemMeta(durability, enchantments, itemMeta);
        const touchedTargets = [];

        const markTargetHit = (target) => {
            if (!touchedTargets.includes(target)) touchedTargets.push(target);
        };

        // Pass 1: ラージチェスト全体を含め、既存の通常スタックへの結合を優先する
        if (canMerge && maxStack > 1) {
            for (let t = 0; t < targets.length && rem > 0; t++) {
                const target = targets[t];
                const slots = target.data.slots;
                for (let i = 0; i < slots.length && rem > 0; i++) {
                    const dst = slots[i];
                    if (dst && dst.key === key && dst.count < maxStack && !hasSlotItemMeta(dst)) {
                        const put = Math.min(maxStack - dst.count, rem);
                        dst.count += put;
                        rem -= put;
                        markTargetHit(target);
                    }
                }
            }
        }

        // Pass 2: 残りを空きスロットへ配置する
        for (let t = 0; t < targets.length && rem > 0; t++) {
            const target = targets[t];
            const slots = target.data.slots;
            for (let i = 0; i < slots.length && rem > 0; i++) {
                if (!slots[i]) {
                    const put = Math.min(maxStack, rem);
                    const item = applyItemMeta({ key, count: put }, durability, enchantments, itemMeta);
                    slots[i] = item;
                    rem -= put;
                    markTargetHit(target);
                }
            }
        }

        return { moved: (count | 0) - rem, touchedTargets };
    }

    /**
     * 指定座標のコンテナへアイテムを搬入する（ドロッパー・ホッパー共通）
     * @param {string} fromSide - 搬入元の面 ("up"|"down"|"north"|"south"|"east"|"west")
     * @returns {number} 実際に搬入できた個数（コンテナでない場合は -1）
     */
    function insertItem(wx, wy, wz, key, count = 1, durability = null, fromSide = "side", enchantments = null, sourceHopper = null, itemMeta = null) {
        if (!key || count <= 0) return 0;
        const be = get(wx, wy, wz);
        if (!be || !be.data) return -1;

        if (be.type === "minecraft:furnace") {
            const d = be.data;
            const maxStack = getMaxStack(key);
            const targetProp = (fromSide === "up") ? "input" : (fromSide === "down" ? null : "fuel");
            if (!targetProp) return 0;
            if (targetProp === "fuel" && tickCtx.getFuelBurnTicks(key) <= 0) return 0;

            const cur = d[targetProp];
            const canMerge = !hasIncomingItemMeta(durability, enchantments, itemMeta);
            let moved = 0;
            if (!cur) {
                moved = Math.min(maxStack, count | 0);
                d[targetProp] = applyItemMeta({ key, count: moved }, durability, enchantments, itemMeta);
            } else if (canMerge && cur.key === key && cur.count < maxStack && !hasSlotItemMeta(cur)) {
                moved = Math.min(maxStack - cur.count, count | 0);
                cur.count += moved;
            }
            if (moved > 0) {
                markTouched(be);
                if (typeof onInventoryChanged === "function") onInventoryChanged(be.x, be.y, be.z);
            }
            return moved;
        }

        if (Array.isArray(be.data.slots)) {
            if (be.type === "minecraft:chest" && isChestBlocked(be)) return -1;
            let wasEmptyHopper = false;
            if (be.type === "minecraft:hopper") {
                wasEmptyHopper = true;
                for (let i = 0; i < be.data.slots.length; i++) {
                    const s = be.data.slots[i];
                    if (s && s.count > 0) {
                        wasEmptyHopper = false;
                        break;
                    }
                }
            }

            const targets = [be];
            if (be.type === "minecraft:chest") {
                const partner = getLargeChestPartner(be);
                if (partner && Array.isArray(partner.data.slots)) {
                    targets.push(partner);
                }
            }

            const { moved, touchedTargets } = insertIntoSlotTargets(targets, key, count, durability, enchantments, itemMeta);
            if (moved > 0) {
                // Java Edition 1.10.2 TileEntityHopper#insertStack (!mayTransfer() = transferCooldown <= 8) 準拠:
                // 空だったホッパーに別ホッパー等から押し込まれた際、残りクールダウンが8以下なら
                // 同Tick処理済みは 7gt / 未処理は 8gt へ必ず再設定する（1gt即押し戻しを防止）
                if (wasEmptyHopper && (be.data.transferCooldown | 0) <= 8 && sourceHopper !== be) {
                    const alreadyTicked = !!(sourceHopper && (be._lastTickId | 0) >= (sourceHopper._lastTickId | 0));
                    be.data.transferCooldown = alreadyTicked ? 7 : 8;
                }
                for (let i = 0; i < touchedTargets.length; i++) {
                    markTouched(touchedTargets[i]);
                }
                if (typeof onInventoryChanged === "function") {
                    for (let i = 0; i < targets.length; i++) {
                        const t = targets[i];
                        onInventoryChanged(t.x, t.y, t.z);
                    }
                }
            }
            return moved;
        }

        return -1;
    }

    const FURNACE_EXTRACT_DOWN = Object.freeze(["output", "fuel"]);
    const FURNACE_EXTRACT_SIDE = Object.freeze(["output"]);

    function extractItemInternal(wx, wy, wz, maxCount, fromSide, canAcceptFn) {
        const limit = maxCount | 0;
        if (limit <= 0) return null;
        const be = get(wx, wy, wz);
        if (!be || !be.data) return null;
        const hasFilter = (typeof canAcceptFn === "function");

        if (be.type === "minecraft:furnace") {
            const d = be.data;
            const cands = (fromSide === "down") ? FURNACE_EXTRACT_DOWN : FURNACE_EXTRACT_SIDE;
            for (let c = 0; c < cands.length; c++) {
                const slotName = cands[c];
                const src = d[slotName];
                if (!src || !src.key || src.count <= 0) continue;
                if (slotName === "fuel" && src.key !== "BUCKET") continue;
                if (hasFilter && !canAcceptFn(src.key, src.durability ?? null, src.enchantments ?? null, extractItemMeta(src))) continue;
                const take = Math.min(limit, src.count);
                const out = applyItemMeta({ key: src.key, count: take }, src.durability ?? null, src.enchantments ?? null, src);
                src.count -= take;
                if (src.count <= 0) d[slotName] = null;
                markTouched(be);
                if (typeof onInventoryChanged === "function") onInventoryChanged(be.x, be.y, be.z);
                return out;
            }
            return null;
        }

        if (Array.isArray(be.data.slots)) {
            if (be.type === "minecraft:chest" && isChestBlocked(be)) return null;
            const targets = [be];
            if (be.type === "minecraft:chest") {
                const partner = getLargeChestPartner(be);
                if (partner && Array.isArray(partner.data.slots)) targets.push(partner);
            }
            for (let t = 0; t < targets.length; t++) {
                const target = targets[t];
                const slots = target.data.slots;
                for (let i = 0; i < slots.length; i++) {
                    const src = slots[i];
                    if (!src || !src.key || src.count <= 0) continue;
                    if (hasFilter && !canAcceptFn(src.key, src.durability ?? null, src.enchantments ?? null, extractItemMeta(src))) continue;
                    const take = Math.min(limit, src.count);
                    const out = applyItemMeta({ key: src.key, count: take }, src.durability ?? null, src.enchantments ?? null, src);
                    src.count -= take;
                    if (src.count <= 0) slots[i] = null;
                    markTouched(target);
                    if (typeof onInventoryChanged === "function") {
                        for (let n = 0; n < targets.length; n++) {
                            onInventoryChanged(targets[n].x, targets[n].y, targets[n].z);
                        }
                    }
                    return out;
                }
            }
        }
        return null;
    }

    /**
     * 指定座標のコンテナからアイテムを最大 maxCount 個取り出す（ホッパー吸い出し用）
     * @returns {{ key: string, count: number, durability?: number, enchantments?: Object, customName?: string, repairCost?: number } | null}
     */
    function extractItem(wx, wy, wz, maxCount = 1, fromSide = "down") {
        return extractItemInternal(wx, wy, wz, maxCount, fromSide, null);
    }

    function extractMatchingItem(wx, wy, wz, canAcceptFn, fromSide = "down") {
        return extractItemInternal(wx, wy, wz, 1, fromSide, canAcceptFn);
    }

    /**
     * Java Edition AbstractContainerMenu.getRedstoneSignalFromContainer 準拠:
     * 指定座標にコンテナ系 BlockEntity があれば充填率 0..15 を返す（対象外は -1）
     */
    function getAnalogSignal(wx, wy, wz) {
        const be = get(wx, wy, wz);
        if (!be || !be.data) return -1;

        if (Array.isArray(be.data.slots)) {
            if (be.type === "minecraft:chest" && isChestBlocked(be)) return 0;
            const slotLists = [be.data.slots];
            if (be.type === "minecraft:chest") {
                const partner = getLargeChestPartner(be);
                if (partner && Array.isArray(partner.data?.slots)) {
                    slotLists.push(partner.data.slots);
                }
            }
            let totalSlots = 0;
            let nonEmpty = 0;
            let fillSum = 0;
            for (let li = 0; li < slotLists.length; li++) {
                const slots = slotLists[li];
                totalSlots += slots.length;
                for (let i = 0; i < slots.length; i++) {
                    const s = slots[i];
                    if (s && s.count > 0) {
                        nonEmpty++;
                        fillSum += Math.min(1.0, s.count / getMaxStack(s.key));
                    }
                }
            }
            if (totalSlots === 0) return 0;
            return nonEmpty === 0 ? 0 : (Math.floor((fillSum / totalSlots) * 14) + 1);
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

        if (be.type === "minecraft:jukebox") {
            const recKey = be.data && be.data.recordKey;
            return (recKey && MUSIC_DISC_SIGNAL_MAP[recKey]) ? MUSIC_DISC_SIGNAL_MAP[recKey] : 0;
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
        if (typeId === "minecraft:mob_spawner") spawnerSet.add(be);
        if (typeId === "minecraft:enchanting_table") enchantingTableSet.add(be);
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
            spawnerSet.delete(be);
            enchantingTableSet.delete(be);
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
        spawnerSet.delete(be);
        enchantingTableSet.delete(be);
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
        _managerTickId++;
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
        spawnerSet.clear();
        enchantingTableSet.clear();
    }

    function exportState() {
        const out = [];
        for (const be of entitiesByKey.values()) {
            const entry = {
                id: be.type,
                x: be.x,
                y: be.y,
                z: be.z,
                data: be.spec.serialize(be.data)
            };
            if (be.natural) entry.natural = true;
            out.push(entry);
        }
        return out;
    }

    function importState(savedList) {
        clear();
        if (!Array.isArray(savedList)) return;
        for (let i = 0; i < savedList.length; i++) {
            const s = savedList[i];
            if (!s || typeof s.id !== "string") continue;
            create(s.x | 0, s.y | 0, s.z | 0, s.id, s.data || null, s.natural ? { natural: true } : null);
        }
    }

    /**
     * かまどに蓄積された精錬 XP を整数化して取り出す（Java Edition AbstractFurnaceBlockEntity 準拠）
     */
    function consumeFurnaceXp(be) {
        if (!be || be.type !== "minecraft:furnace" || !be.data) return 0;
        const stored = Number.isFinite(be.data.storedXp) ? be.data.storedXp : 0;
        if (stored <= 0) return 0;
        const whole = Math.floor(stored);
        const frac = stored - whole;
        const xp = whole + (Math.random() < frac ? 1 : 0);
        be.data.storedXp = 0;
        markTouched(be);
        return xp;
    }

    return {
        get count() { return entitiesByKey.size; },
        getSpawners: () => spawnerSet,
        getEnchantingTables: () => enchantingTableSet,
        create,
        get,
        remove,
        markTouched,
        evictNaturalInChunk,
        tick,
        clear,
        insertItem,
        extractItem,
        extractMatchingItem,
        consumeFurnaceXp,
        getAnalogSignal,
        exportState,
        importState,
        registerType: registerBlockEntityType
    };
}