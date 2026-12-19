"use strict";
import {
    cloneEnchantments,
    getEnchantmentLevel,
    rollUnbreakingConsumesDurability,
    isItemStackableWith
} from '../world/enchantment_engine.js';

/* ======================================================
   【プレイヤーデータモデル】(entities/player_data.js)
   - Minecraft Java Edition playerdata (NBT) 準拠のフィールド構造
   - 既存 script.js の player.position / velocity / hotbar と双方向同期
   ====================================================== */

export const GAME_MODES = Object.freeze({
    SURVIVAL: 0,
    CREATIVE: 1,
    ADVENTURE: 2,
    SPECTATOR: 3
});

export function createPlayerData(options = null) {
    const MAX_STACK_SIZE = 64;
    const getMaxStackSizeFn = (options && typeof options.getMaxStackSize === "function")
        ? options.getMaxStackSize
        : null;
    const getArmorInfoFn = (options && typeof options.getArmorInfo === "function")
        ? options.getArmorInfo
        : null;

    function getMaxStackForKey(key) {
        if (!key || !getMaxStackSizeFn) return MAX_STACK_SIZE;
        const limit = getMaxStackSizeFn(String(key));
        return (Number.isInteger(limit) && limit > 0) ? limit : MAX_STACK_SIZE;
    }

    function getArmorInfoForKey(key) {
        if (!key || !getArmorInfoFn) return null;
        return getArmorInfoFn(String(key)) || null;
    }

    const data = {
        uuid: generateUuidV4(),
        name: "Player",
        dimension: "minecraft:overworld",
        gameMode: GAME_MODES.CREATIVE,

        // バイタル・経験値（サバイバル拡張用）
        health: 20.0,
        maxHealth: 20.0,
        foodLevel: 20,
        foodSaturationLevel: 5.0,
        air: 300,
        maxAir: 300,
        xpLevel: 0,
        xpProgress: 0.0,
        xpTotal: 0,
        enchantSeed: ((Math.random() * 0x7fffffff) | 0) || 1,
        score: 0,
        fireTicks: 0,
        fallDistance: 0.0,

        // 位置・視点・リスポーン地点・能力（Java Edition NBT 準拠）
        pos: [0, 64, 0],
        motion: [0, 0, 0],
        rotation: [0, 0],
        onGround: false,
        spawnPoint: null, // { x, y, z, dimension } | null
        abilities: {
            mayfly: true,
            flying: false,
            instabuild: true,
            invulnerable: true,
            flySpeed: 0.05,
            walkSpeed: 0.1
        },

        // インベントリ（ホットバー 0..8 + メイン 9..35 = 計36スロット）＋ 防具4スロット (0:頭, 1:胴, 2:脚, 3:足)
        selectedItemSlot: 0,
        inventory: new Array(36).fill(null),
        armor: new Array(4).fill(null)
    };

    function reset() {
        data.dimension = "minecraft:overworld";
        data.gameMode = GAME_MODES.CREATIVE;
        data.health = 20.0;
        data.maxHealth = 20.0;
        data.foodLevel = 20;
        data.foodSaturationLevel = 5.0;
        data.air = 300;
        data.xpLevel = 0;
        data.xpProgress = 0.0;
        data.xpTotal = 0;
        data.enchantSeed = ((Math.random() * 0x7fffffff) | 0) || 1;
        data.score = 0;
        data.fireTicks = 0;
        data.fallDistance = 0.0;
        data.pos = [0, 64, 0];
        data.motion = [0, 0, 0];
        data.rotation = [0, 0];
        data.onGround = false;
        data.spawnPoint = null;
        data.abilities.flying = false;
        data.selectedItemSlot = 0;
        data.inventory.fill(null);
        data.armor.fill(null);
    }

    /**
     * script.js のランタイム状態から PlayerData を最新化（セーブ直前・定期同期用）
     */
    function syncFromRuntime(runtime) {
        if (!runtime) return;
        if (runtime.position) {
            data.pos[0] = runtime.position.x;
            data.pos[1] = runtime.position.y;
            data.pos[2] = runtime.position.z;
        }
        if (runtime.velocity) {
            data.motion[0] = runtime.velocity.x;
            data.motion[1] = runtime.velocity.y;
            data.motion[2] = runtime.velocity.z;
        }
        if (Number.isFinite(runtime.yaw)) data.rotation[0] = runtime.yaw;
        if (Number.isFinite(runtime.pitch)) data.rotation[1] = runtime.pitch;
        if (typeof runtime.onGround === "boolean") data.onGround = runtime.onGround;
        if (typeof runtime.flightMode === "boolean") data.abilities.flying = runtime.flightMode;
        if (Number.isInteger(runtime.selectedHotbarIndex)) {
            data.selectedItemSlot = Math.max(0, Math.min(8, runtime.selectedHotbarIndex));
        }
        if (Array.isArray(runtime.hotbarKeys)) {
            for (let i = 0; i < 9; i++) {
                const key = runtime.hotbarKeys[i];
                if (!key) {
                    data.inventory[i] = null;
                } else {
                    const existing = data.inventory[i];
                    if (existing && existing.key === key && existing.count > 0) {
                        // 実インベントリのスタック個数を維持
                        existing.id = `minecraft:${key.toLowerCase()}`;
                    } else {
                        const maxStack = getMaxStackForKey(key);
                        const fallbackCount = (data.gameMode === GAME_MODES.CREATIVE) ? 1 : maxStack;
                        data.inventory[i] = { id: `minecraft:${key.toLowerCase()}`, key, count: fallbackCount };
                    }
                }
            }
        }
    }

    /**
     * IndexedDB 保存用のシリアライズデータ (Java Edition playerdata NBT 風 JSON)
     */
    function exportNBT() {
        const compactInv = [];
        for (let slot = 0; slot < data.inventory.length; slot++) {
            const item = data.inventory[slot];
            if (item && item.key && item.count > 0) {
                const entry = { Slot: slot, id: item.id, key: item.key, Count: item.count };
                if (Number.isInteger(item.durability) && item.durability >= 0) {
                    entry.durability = item.durability;
                }
                const clonedEnch = cloneEnchantments(item.enchantments);
                if (clonedEnch) entry.enchantments = clonedEnch;
                if (typeof item.customName === "string" && item.customName.length > 0) {
                    entry.customName = item.customName;
                }
                if (Number.isInteger(item.repairCost) && item.repairCost > 0) {
                    entry.repairCost = item.repairCost;
                }
                compactInv.push(entry);
            }
        }
        return {
            DataVersion: 1,
            UUID: data.uuid,
            Name: data.name,
            Dimension: data.dimension,
            playerGameType: data.gameMode,
            Health: data.health,
            MaxHealth: data.maxHealth,
            foodLevel: data.foodLevel,
            foodSaturationLevel: data.foodSaturationLevel,
            Air: data.air,
            XpLevel: data.xpLevel,
            XpP: data.xpProgress,
            XpTotal: data.xpTotal,
            EnchantSeed: data.enchantSeed | 0,
            Score: data.score,
            Pos: [...data.pos],
            Motion: [...data.motion],
            Rotation: [...data.rotation],
            OnGround: data.onGround,
            abilities: { ...data.abilities },
            SpawnPoint: data.spawnPoint ? { ...data.spawnPoint } : null,
            SelectedItemSlot: data.selectedItemSlot,
            Inventory: compactInv,
            Armor: data.armor.map((item, slot) => {
                if (!item || !item.key || item.count <= 0) return null;
                const rec = { Slot: slot, id: item.id, key: item.key, Count: 1 };
                if (Number.isInteger(item.durability) && item.durability >= 0) {
                    rec.durability = item.durability;
                }
                const clonedEnch = cloneEnchantments(item.enchantments);
                if (clonedEnch) rec.enchantments = clonedEnch;
                if (typeof item.customName === "string" && item.customName.length > 0) {
                    rec.customName = item.customName;
                }
                if (Number.isInteger(item.repairCost) && item.repairCost > 0) {
                    rec.repairCost = item.repairCost;
                }
                return rec;
            })
        };
    }

    /**
     * IndexedDB から読み込んだ NBT 風データを復元
     */
    function importNBT(nbt) {
        reset();
        if (!nbt || typeof nbt !== "object") return;
        if (typeof nbt.UUID === "string") data.uuid = nbt.UUID;
        if (typeof nbt.Name === "string") data.name = nbt.Name;
        if (typeof nbt.Dimension === "string") data.dimension = nbt.Dimension;
        if (Number.isInteger(nbt.playerGameType)) data.gameMode = nbt.playerGameType;
        if (Number.isFinite(nbt.Health)) data.health = nbt.Health;
        if (Number.isFinite(nbt.MaxHealth)) data.maxHealth = nbt.MaxHealth;
        if (Number.isFinite(nbt.foodLevel)) data.foodLevel = nbt.foodLevel;
        if (Number.isFinite(nbt.foodSaturationLevel)) data.foodSaturationLevel = nbt.foodSaturationLevel;
        if (Number.isFinite(nbt.Air)) data.air = nbt.Air;
        if (Number.isFinite(nbt.XpLevel)) data.xpLevel = nbt.XpLevel;
        if (Number.isFinite(nbt.XpP)) data.xpProgress = nbt.XpP;
        if (Number.isFinite(nbt.XpTotal)) data.xpTotal = nbt.XpTotal;
        if (Number.isInteger(nbt.EnchantSeed)) data.enchantSeed = nbt.EnchantSeed;
        if (Number.isFinite(nbt.Score)) data.score = nbt.Score;
        if (Array.isArray(nbt.Pos) && nbt.Pos.length === 3) data.pos = [...nbt.Pos];
        if (Array.isArray(nbt.Motion) && nbt.Motion.length === 3) data.motion = [...nbt.Motion];
        if (Array.isArray(nbt.Rotation) && nbt.Rotation.length === 2) data.rotation = [...nbt.Rotation];
        if (typeof nbt.OnGround === "boolean") data.onGround = nbt.OnGround;
        if (nbt.abilities && typeof nbt.abilities === "object") {
            Object.assign(data.abilities, nbt.abilities);
        }
        if (
            nbt.SpawnPoint &&
            Number.isFinite(nbt.SpawnPoint.x) &&
            Number.isFinite(nbt.SpawnPoint.y) &&
            Number.isFinite(nbt.SpawnPoint.z)
        ) {
            data.spawnPoint = {
                x: Math.floor(nbt.SpawnPoint.x),
                y: Math.floor(nbt.SpawnPoint.y),
                z: Math.floor(nbt.SpawnPoint.z),
                dimension: nbt.SpawnPoint.dimension || "minecraft:overworld"
            };
        }
        if (Number.isInteger(nbt.SelectedItemSlot)) {
            data.selectedItemSlot = Math.max(0, Math.min(8, nbt.SelectedItemSlot));
        }
        const overflowItems = [];
        if (Array.isArray(nbt.Inventory)) {
            for (let i = 0; i < nbt.Inventory.length; i++) {
                const it = nbt.Inventory[i];
                if (!it || !Number.isInteger(it.Slot)) continue;
                if (it.Slot >= 0 && it.Slot < data.inventory.length && it.key) {
                    const strKey = String(it.key);
                    const maxStack = getMaxStackForKey(strKey);
                    const rawCount = Math.max(0, it.Count | 0);
                    if (rawCount <= 0) continue;
                    const keepCount = Math.min(maxStack, rawCount);
                    const rec = {
                        id: it.id || `minecraft:${strKey.toLowerCase()}`,
                        key: strKey,
                        count: keepCount
                    };
                    if (Number.isInteger(it.durability) && it.durability >= 0) {
                        rec.durability = it.durability;
                    }
                    const ench = cloneEnchantments(it.enchantments);
                    if (ench) rec.enchantments = ench;
                    if (typeof it.customName === "string" && it.customName.length > 0) {
                        rec.customName = it.customName;
                    }
                    if (Number.isInteger(it.repairCost) && it.repairCost > 0) {
                        rec.repairCost = it.repairCost;
                    }
                    data.inventory[it.Slot] = rec;
                    if (rawCount > keepCount) {
                        overflowItems.push({ key: strKey, count: rawCount - keepCount });
                    }
                }
            }
        }
        // 旧セーブでスタック状態になっていたツール等を紛失せず空きスロットへ自動分離
        for (let i = 0; i < overflowItems.length; i++) {
            addItem(overflowItems[i].key, overflowItems[i].count);
        }
        if (Array.isArray(nbt.Armor)) {
            for (let i = 0; i < 4 && i < nbt.Armor.length; i++) {
                const ar = nbt.Armor[i];
                if (!ar || !ar.key) continue;
                const strKey = String(ar.key);
                const rec = {
                    id: ar.id || `minecraft:${strKey.toLowerCase()}`,
                    key: strKey,
                    count: 1
                };
                if (Number.isInteger(ar.durability) && ar.durability >= 0) {
                    rec.durability = ar.durability;
                }
                const arEnch = cloneEnchantments(ar.enchantments);
                if (arEnch) rec.enchantments = arEnch;
                if (typeof ar.customName === "string" && ar.customName.length > 0) {
                    rec.customName = ar.customName;
                }
                if (Number.isInteger(ar.repairCost) && ar.repairCost > 0) {
                    rec.repairCost = ar.repairCost;
                }
                data.armor[i] = rec;
            }
        }
    }

    function getSlot(slotIdx) {
        if (slotIdx < 0 || slotIdx >= data.inventory.length) return null;
        const item = data.inventory[slotIdx];
        return (item && item.key && item.count > 0) ? item : null;
    }

    function applyExtraItemMeta(rec, extraMeta) {
        if (!extraMeta || typeof extraMeta !== "object") return;
        if (typeof extraMeta.customName === "string" && extraMeta.customName.length > 0) {
            rec.customName = extraMeta.customName;
        }
        if (Number.isInteger(extraMeta.repairCost) && extraMeta.repairCost > 0) {
            rec.repairCost = extraMeta.repairCost;
        }
    }

    function setSlot(slotIdx, key, count = 1, durability = null, enchantments = null, extraMeta = null) {
        if (slotIdx < 0 || slotIdx >= data.inventory.length) return null;
        const n = count | 0;
        if (!key || n <= 0) {
            data.inventory[slotIdx] = null;
            return null;
        }
        const maxStack = getMaxStackForKey(key);
        const clamped = Math.max(1, Math.min(maxStack, n));
        const rec = { id: `minecraft:${String(key).toLowerCase()}`, key: String(key), count: clamped };
        if (Number.isInteger(durability) && durability >= 0) {
            rec.durability = durability;
        }
        const clonedEnch = cloneEnchantments(enchantments);
        if (clonedEnch) {
            rec.enchantments = clonedEnch;
        }
        applyExtraItemMeta(rec, extraMeta);
        data.inventory[slotIdx] = rec;
        return rec;
    }

    function clearSlot(slotIdx) {
        if (slotIdx < 0 || slotIdx >= data.inventory.length) return;
        data.inventory[slotIdx] = null;
    }

    /**
     * アイテムをインベントリへ追加（Java Edition 準拠: maxStackSize を厳守し、ツール・エンチャント品は個別格納）
     * @returns {{ added: number, remaining: number }}
     */
    function addItem(key, count = 1, durability = null, enchantments = null, extraMeta = null) {
        if (!key) return { added: 0, remaining: Math.max(0, count | 0) };
        const strKey = String(key);
        const maxStack = getMaxStackForKey(strKey);
        let remaining = Math.max(0, count | 0);
        const initial = remaining;
        if (remaining <= 0) return { added: 0, remaining: 0 };

        const hasCustomDurability = Number.isInteger(durability) && durability >= 0;
        const clonedEnch = cloneEnchantments(enchantments);
        const probe = { key: strKey };
        if (clonedEnch) probe.enchantments = clonedEnch;
        applyExtraItemMeta(probe, extraMeta);

        // 1. スタック可能かつ同一メタの既存スタックへ合体 (0..8 ホットバー優先 -> 9..35 メイン)
        if (maxStack > 1 && !hasCustomDurability && !clonedEnch) {
            for (let i = 0; i < data.inventory.length && remaining > 0; i++) {
                const cur = data.inventory[i];
                if (cur && cur.count < maxStack && isItemStackableWith(cur, probe)) {
                    const space = maxStack - cur.count;
                    const put = Math.min(space, remaining);
                    cur.count += put;
                    remaining -= put;
                }
            }
        }

        // 2. 空きスロットへ新規格納 (maxStack=1 のツール・エンチャント品は1スロット1個ずつ配置)
        for (let i = 0; i < data.inventory.length && remaining > 0; i++) {
            if (!data.inventory[i]) {
                const put = Math.min(maxStack, remaining);
                setSlot(i, strKey, put, hasCustomDurability ? durability : null, clonedEnch, extraMeta);
                remaining -= put;
            }
        }

        return { added: initial - remaining, remaining };
    }

    function consumeSlot(slotIdx, amount = 1) {
        const cur = getSlot(slotIdx);
        if (!cur) return 0;
        const take = Math.min(cur.count, Math.max(0, amount | 0));
        cur.count -= take;
        if (cur.count <= 0) {
            data.inventory[slotIdx] = null;
        }
        return take;
    }

    function countItem(key) {
        if (!key) return 0;
        let total = 0;
        for (let i = 0; i < data.inventory.length; i++) {
            const cur = data.inventory[i];
            if (cur && cur.key === key && cur.count > 0) total += cur.count;
        }
        return total;
    }

    /**
     * 指定キーのアイテムをインベントリ全体から必要個数だけ取り出す（レシピ自動配置用）
     */
    function takeItem(key, amount = 1) {
        let need = Math.max(0, amount | 0);
        if (!key || need <= 0) return 0;
        if (countItem(key) < need) return 0;

        let taken = 0;
        // メインインベントリ(9..35)から優先消費し、足りなければホットバー(0..8)から消費
        for (let pass = 0; pass < 2 && need > 0; pass++) {
            const start = pass === 0 ? 9 : 0;
            const end = pass === 0 ? data.inventory.length : 9;
            for (let i = start; i < end && need > 0; i++) {
                const cur = data.inventory[i];
                if (cur && cur.key === key && cur.count > 0) {
                    const sub = Math.min(cur.count, need);
                    cur.count -= sub;
                    if (cur.count <= 0) data.inventory[i] = null;
                    taken += sub;
                    need -= sub;
                }
            }
        }
        return taken;
    }

    function getArmorSlot(armorIdx) {
        if (armorIdx < 0 || armorIdx >= 4) return null;
        const item = data.armor[armorIdx];
        return (item && item.key && item.count > 0) ? item : null;
    }

    function setArmorSlot(armorIdx, key, durability = null, enchantments = null, extraMeta = null) {
        if (armorIdx < 0 || armorIdx >= 4) return null;
        if (!key) {
            data.armor[armorIdx] = null;
            return null;
        }
        const strKey = String(key);
        const rec = { id: `minecraft:${strKey.toLowerCase()}`, key: strKey, count: 1 };
        if (Number.isInteger(durability) && durability >= 0) {
            rec.durability = durability;
        }
        const clonedEnch = cloneEnchantments(enchantments);
        if (clonedEnch) {
            rec.enchantments = clonedEnch;
        }
        applyExtraItemMeta(rec, extraMeta);
        data.armor[armorIdx] = rec;
        return rec;
    }

    function clearArmorSlot(armorIdx) {
        if (armorIdx < 0 || armorIdx >= 4) return;
        data.armor[armorIdx] = null;
    }

    /**
     * 現在装備中の防具から Java Edition 準拠の総防御力・防具強度(toughness)を集計
     */
    function getArmorSummary() {
        let defense = 0;
        let toughness = 0;
        let equippedCount = 0;
        for (let i = 0; i < 4; i++) {
            const item = getArmorSlot(i);
            if (!item) continue;
            const info = getArmorInfoForKey(item.key);
            if (!info) continue;
            defense += info.defense;
            toughness += info.toughness;
            equippedCount++;
        }
        return { defense, toughness, equippedCount };
    }

    /**
     * Java Edition Inventory#hurtArmor 準拠:
     * 被弾時に装備中の全防具へ耐久ダメージを与える（耐久力エンチャント軽減対応）
     * @returns {string[]} 耐久0で壊れた防具キーの配列
     */
    function damageArmor(rawDamage) {
        if (data.gameMode !== GAME_MODES.SURVIVAL || rawDamage <= 0) return [];
        const baseWear = Math.max(1, Math.floor(rawDamage / 4));
        const brokenKeys = [];
        for (let i = 0; i < 4; i++) {
            const item = getArmorSlot(i);
            if (!item) continue;
            const info = getArmorInfoForKey(item.key);
            const maxDur = (info && info.maxDurability > 0) ? info.maxDurability : 0;
            if (maxDur <= 0) continue;

            const unbreakingLv = getEnchantmentLevel(item, "unbreaking");
            let actualWear = 0;
            for (let w = 0; w < baseWear; w++) {
                if (rollUnbreakingConsumesDurability(unbreakingLv, true)) actualWear++;
            }
            if (actualWear <= 0) continue;

            const curDur = Number.isInteger(item.durability) ? item.durability : maxDur;
            const nextDur = curDur - actualWear;
            if (nextDur <= 0) {
                brokenKeys.push(item.key);
                data.armor[i] = null;
            } else {
                item.durability = nextDur;
            }
        }
        return brokenKeys;
    }

    /**
     * ホットバー選択スロットの防具を対応部位へ装着（既に装着中なら交換・エンチャント保持）
     */
    function equipArmorFromSlot(slotIdx, fallbackKey = null) {
        const isCreative = (data.gameMode === GAME_MODES.CREATIVE);
        const held = getSlot(slotIdx);
        const keyToEquip = (held && held.key) ? held.key : fallbackKey;
        if (!keyToEquip) return null;

        const info = getArmorInfoForKey(keyToEquip);
        if (!info || info.slot < 0 || info.slot > 3) return null;

        const targetSlot = info.slot;
        const prevEquipped = getArmorSlot(targetSlot);
        const nextDur = (held && Number.isInteger(held.durability)) ? held.durability : info.maxDurability;
        const nextEnch = (held && held.enchantments) ? held.enchantments : null;

        setArmorSlot(targetSlot, keyToEquip, nextDur, nextEnch, held);
        if (!isCreative) {
            if (prevEquipped) {
                setSlot(
                    slotIdx,
                    prevEquipped.key,
                    1,
                    Number.isInteger(prevEquipped.durability) ? prevEquipped.durability : null,
                    prevEquipped.enchantments || null,
                    prevEquipped
                );
            } else {
                clearSlot(slotIdx);
            }
        }
        return {
            armorSlot: targetSlot,
            equippedKey: keyToEquip,
            swappedKey: prevEquipped ? prevEquipped.key : null,
            summary: getArmorSummary()
        };
    }

    function getXpNeededForNextLevel(level = data.xpLevel) {
        const lv = Math.max(0, level | 0);
        if (lv >= 30) return 112 + (lv - 30) * 9;
        if (lv >= 15) return 37 + (lv - 15) * 5;
        return 7 + lv * 2;
    }

    function addExperience(points) {
        const add = Math.max(0, points | 0);
        if (add <= 0) return { gained: 0, leveledUp: false, level: data.xpLevel | 0 };

        const prevLevel = Math.max(0, data.xpLevel | 0);
        data.xpTotal = Math.max(0, data.xpTotal | 0) + add;
        data.score = Math.max(0, data.score | 0) + add;

        let rem = add;
        let level = prevLevel;
        let progress = Number.isFinite(data.xpProgress) ? Math.max(0, Math.min(0.999999, data.xpProgress)) : 0;

        while (rem > 0) {
            const needed = getXpNeededForNextLevel(level);
            const currentPts = progress * needed;
            const toNext = needed - currentPts;
            if (rem >= toNext - 1e-6) {
                rem -= toNext;
                level++;
                progress = 0;
            } else {
                progress = (currentPts + rem) / needed;
                rem = 0;
            }
        }

        data.xpLevel = level;
        data.xpProgress = Math.max(0, Math.min(0.999999, progress));
        return { gained: add, leveledUp: level > prevLevel, level };
    }

    function spendExperienceLevels(levels) {
        const cost = Math.max(0, levels | 0);
        if (cost <= 0) return true;
        if (data.gameMode === GAME_MODES.CREATIVE) return true;
        const curLv = Math.max(0, data.xpLevel | 0);
        if (curLv < cost) return false;
        data.xpLevel = curLv - cost;
        return true;
    }

    function rerollEnchantSeed() {
        data.enchantSeed = ((Math.random() * 0x7fffffff) | 0) || 1;
        return data.enchantSeed;
    }

    function resetExperience() {
        data.xpLevel = 0;
        data.xpProgress = 0.0;
        data.xpTotal = 0;
    }

    return {
        data,
        reset,
        syncFromRuntime,
        exportNBT,
        importNBT,
        getXpNeededForNextLevel,
        addExperience,
        spendExperienceLevels,
        rerollEnchantSeed,
        resetExperience,
        getSlot,
        setSlot,
        clearSlot,
        getArmorSlot,
        setArmorSlot,
        clearArmorSlot,
        getArmorSummary,
        damageArmor,
        equipArmorFromSlot,
        addItem,
        consumeSlot,
        countItem,
        takeItem,
        setGameMode(mode) {
            data.gameMode = mode;
            data.abilities.mayfly = (mode === GAME_MODES.CREATIVE || mode === GAME_MODES.SPECTATOR);
            data.abilities.instabuild = (mode === GAME_MODES.CREATIVE);
            data.abilities.invulnerable = (mode === GAME_MODES.CREATIVE || mode === GAME_MODES.SPECTATOR);
        }
    };
}

function generateUuidV4() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
    }
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        return (c === "x" ? r : ((r & 3) | 8)).toString(16);
    });
}