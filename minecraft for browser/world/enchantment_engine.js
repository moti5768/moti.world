"use strict";

/* ======================================================
   【Java Edition 1.10 準拠 エンチャントエンジン】(world/enchantment_engine.js)
   - 全21種エンチャント定義・対応装備・排他競合・最大レベル
   - 本棚カウント (5x3x5, 最大15個) ＆ Lv.1〜30 の 3 枠抽選
   - 採掘効率 / 耐久力 / 幸運 / 攻撃力 / 防具軽減(EPF) の純関数計算
   ====================================================== */

export const ENCHANTMENTS = Object.freeze({
    // --- 防具系 ---
    protection: Object.freeze({
        id: "protection",
        name: "ダメージ軽減",
        maxLevel: 4,
        weight: 10,
        categories: ["helmet", "chestplate", "leggings", "boots"],
        conflictGroup: "protection",
        minCost: (lv) => 1 + (lv - 1) * 11,
        maxCost: (lv) => 1 + (lv - 1) * 11 + 20
    }),
    fire_protection: Object.freeze({
        id: "fire_protection",
        name: "火炎耐性",
        maxLevel: 4,
        weight: 5,
        categories: ["helmet", "chestplate", "leggings", "boots"],
        conflictGroup: "protection",
        minCost: (lv) => 10 + (lv - 1) * 8,
        maxCost: (lv) => 10 + (lv - 1) * 8 + 12
    }),
    feather_falling: Object.freeze({
        id: "feather_falling",
        name: "落下耐性",
        maxLevel: 4,
        weight: 5,
        categories: ["boots"],
        conflictGroup: null,
        minCost: (lv) => 5 + (lv - 1) * 6,
        maxCost: (lv) => 5 + (lv - 1) * 6 + 10
    }),
    blast_protection: Object.freeze({
        id: "blast_protection",
        name: "爆発耐性",
        maxLevel: 4,
        weight: 2,
        categories: ["helmet", "chestplate", "leggings", "boots"],
        conflictGroup: "protection",
        minCost: (lv) => 5 + (lv - 1) * 8,
        maxCost: (lv) => 5 + (lv - 1) * 8 + 12
    }),
    projectile_protection: Object.freeze({
        id: "projectile_protection",
        name: "飛び道具耐性",
        maxLevel: 4,
        weight: 5,
        categories: ["helmet", "chestplate", "leggings", "boots"],
        conflictGroup: "protection",
        minCost: (lv) => 3 + (lv - 1) * 6,
        maxCost: (lv) => 3 + (lv - 1) * 6 + 15
    }),
    respiration: Object.freeze({
        id: "respiration",
        name: "水中呼吸",
        maxLevel: 3,
        weight: 2,
        categories: ["helmet"],
        conflictGroup: null,
        minCost: (lv) => 10 * lv,
        maxCost: (lv) => 10 * lv + 30
    }),
    aqua_affinity: Object.freeze({
        id: "aqua_affinity",
        name: "水中採掘",
        maxLevel: 1,
        weight: 2,
        categories: ["helmet"],
        conflictGroup: null,
        minCost: () => 1,
        maxCost: () => 41
    }),

    // --- 剣・斧系 ---
    sharpness: Object.freeze({
        id: "sharpness",
        name: "ダメージ増加",
        maxLevel: 5,
        weight: 10,
        categories: ["sword", "axe"],
        conflictGroup: "damage",
        minCost: (lv) => 1 + (lv - 1) * 11,
        maxCost: (lv) => 1 + (lv - 1) * 11 + 20
    }),
    smite: Object.freeze({
        id: "smite",
        name: "アンデッド特効",
        maxLevel: 5,
        weight: 5,
        categories: ["sword", "axe"],
        conflictGroup: "damage",
        minCost: (lv) => 5 + (lv - 1) * 8,
        maxCost: (lv) => 5 + (lv - 1) * 8 + 20
    }),
    bane_of_arthropods: Object.freeze({
        id: "bane_of_arthropods",
        name: "虫特効",
        maxLevel: 5,
        weight: 5,
        categories: ["sword", "axe"],
        conflictGroup: "damage",
        minCost: (lv) => 5 + (lv - 1) * 8,
        maxCost: (lv) => 5 + (lv - 1) * 8 + 20
    }),
    knockback: Object.freeze({
        id: "knockback",
        name: "ノックバック",
        maxLevel: 2,
        weight: 5,
        categories: ["sword"],
        conflictGroup: null,
        minCost: (lv) => 5 + 20 * (lv - 1),
        maxCost: (lv) => 5 + 20 * (lv - 1) + 50
    }),
    fire_aspect: Object.freeze({
        id: "fire_aspect",
        name: "火属性",
        maxLevel: 2,
        weight: 2,
        categories: ["sword"],
        conflictGroup: null,
        minCost: (lv) => 10 + 20 * (lv - 1),
        maxCost: (lv) => 10 + 20 * (lv - 1) + 50
    }),
    looting: Object.freeze({
        id: "looting",
        name: "ドロップ増加",
        maxLevel: 3,
        weight: 2,
        categories: ["sword"],
        conflictGroup: null,
        minCost: (lv) => 15 + (lv - 1) * 9,
        maxCost: (lv) => 15 + (lv - 1) * 9 + 50
    }),

    // --- 採掘ツール・共通 ---
    efficiency: Object.freeze({
        id: "efficiency",
        name: "効率強化",
        maxLevel: 5,
        weight: 10,
        categories: ["pickaxe", "shovel", "axe", "shears"],
        conflictGroup: null,
        minCost: (lv) => 1 + 10 * (lv - 1),
        maxCost: (lv) => 1 + 10 * (lv - 1) + 50
    }),
    silk_touch: Object.freeze({
        id: "silk_touch",
        name: "シルクタッチ",
        maxLevel: 1,
        weight: 1,
        categories: ["pickaxe", "shovel", "axe"],
        conflictGroup: "fortune_silk",
        minCost: () => 15,
        maxCost: () => 65
    }),
    unbreaking: Object.freeze({
        id: "unbreaking",
        name: "耐久力",
        maxLevel: 3,
        weight: 5,
        categories: ["pickaxe", "shovel", "axe", "hoe", "sword", "bow", "fishing_rod", "shears", "flint_and_steel", "helmet", "chestplate", "leggings", "boots"],
        conflictGroup: null,
        minCost: (lv) => 5 + (lv - 1) * 8,
        maxCost: (lv) => 5 + (lv - 1) * 8 + 50
    }),
    fortune: Object.freeze({
        id: "fortune",
        name: "幸運",
        maxLevel: 3,
        weight: 2,
        categories: ["pickaxe", "shovel", "axe"],
        conflictGroup: "fortune_silk",
        minCost: (lv) => 15 + (lv - 1) * 9,
        maxCost: (lv) => 15 + (lv - 1) * 9 + 50
    }),

    // --- 弓系 ---
    power: Object.freeze({
        id: "power",
        name: "射撃ダメージ増加",
        maxLevel: 5,
        weight: 10,
        categories: ["bow"],
        conflictGroup: null,
        minCost: (lv) => 1 + (lv - 1) * 10,
        maxCost: (lv) => 1 + (lv - 1) * 10 + 15
    }),
    punch: Object.freeze({
        id: "punch",
        name: "パンチ",
        maxLevel: 2,
        weight: 2,
        categories: ["bow"],
        conflictGroup: null,
        minCost: (lv) => 12 + (lv - 1) * 20,
        maxCost: (lv) => 12 + (lv - 1) * 20 + 25
    }),
    flame: Object.freeze({
        id: "flame",
        name: "フレイム",
        maxLevel: 1,
        weight: 2,
        categories: ["bow"],
        conflictGroup: null,
        minCost: () => 20,
        maxCost: () => 50
    }),
    infinity: Object.freeze({
        id: "infinity",
        name: "無限",
        maxLevel: 1,
        weight: 1,
        categories: ["bow"],
        conflictGroup: null,
        minCost: () => 20,
        maxCost: () => 50
    }),

    // --- 釣り竿系 ---
    luck_of_the_sea: Object.freeze({
        id: "luck_of_the_sea",
        name: "宝釣り",
        maxLevel: 3,
        weight: 2,
        categories: ["fishing_rod"],
        conflictGroup: null,
        minCost: (lv) => 15 + (lv - 1) * 9,
        maxCost: (lv) => 15 + (lv - 1) * 9 + 50
    }),
    lure: Object.freeze({
        id: "lure",
        name: "入れ食い",
        maxLevel: 3,
        weight: 2,
        categories: ["fishing_rod"],
        conflictGroup: null,
        minCost: (lv) => 15 + (lv - 1) * 9,
        maxCost: (lv) => 15 + (lv - 1) * 9 + 50
    })
});

const ENCHANTMENT_LIST = Object.freeze(Object.values(ENCHANTMENTS));
const ROMAN_NUMERALS = ["", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X"];

export function toRomanNumeral(level) {
    const n = level | 0;
    if (n <= 0) return "";
    return (n < ROMAN_NUMERALS.length) ? ROMAN_NUMERALS[n] : String(n);
}

export function normalizeEnchantments(rawList) {
    if (!Array.isArray(rawList) || rawList.length === 0) return null;
    const merged = new Map();
    for (let i = 0; i < rawList.length; i++) {
        const entry = rawList[i];
        if (!entry || typeof entry.id !== "string") continue;
        const def = ENCHANTMENTS[entry.id];
        if (!def) continue;
        const lv = Math.max(1, Math.min(def.maxLevel, entry.level | 0));
        const prev = merged.get(def.id) || 0;
        if (lv > prev) merged.set(def.id, lv);
    }
    if (merged.size === 0) return null;
    const out = [];
    for (const [id, level] of merged.entries()) {
        out.push({ id, level });
    }
    return out;
}

export function cloneEnchantments(rawList) {
    const norm = normalizeEnchantments(rawList);
    return norm ? norm.map((e) => ({ id: e.id, level: e.level })) : null;
}

export function hasEnchantments(item) {
    return !!(item && Array.isArray(item.enchantments) && item.enchantments.length > 0);
}

export function getEnchantmentLevel(itemOrList, enchId) {
    const list = Array.isArray(itemOrList) ? itemOrList : (itemOrList && itemOrList.enchantments);
    if (!Array.isArray(list) || list.length === 0) return 0;
    for (let i = 0; i < list.length; i++) {
        if (list[i] && list[i].id === enchId) {
            return Math.max(0, list[i].level | 0);
        }
    }
    return 0;
}

export function formatEnchantmentLabel(ench) {
    if (!ench || !ench.id) return "";
    const def = ENCHANTMENTS[ench.id];
    const name = def ? def.name : ench.id;
    if (def && def.maxLevel === 1) return name;
    return `${name} ${toRomanNumeral(ench.level)}`;
}

export function formatEnchantmentsTooltip(itemOrList) {
    const list = Array.isArray(itemOrList) ? itemOrList : (itemOrList && itemOrList.enchantments);
    if (!Array.isArray(list) || list.length === 0) return "";
    const lines = [];
    for (let i = 0; i < list.length; i++) {
        const txt = formatEnchantmentLabel(list[i]);
        if (txt) lines.push(txt);
    }
    return lines.join("\n");
}

export function serializeEnchantmentsSig(rawList) {
    if (!Array.isArray(rawList) || rawList.length === 0) return "";
    let out = "";
    for (let i = 0; i < rawList.length; i++) {
        const e = rawList[i];
        if (e && e.id) out += `${e.id}:${e.level};`;
    }
    return out;
}

// ======================================================
// 装備カテゴリ・エンチャント適性値 (Java Edition 1.10 準拠)
// ======================================================
export function getItemEnchantCategory(cfg) {
    if (!cfg) return null;
    if (cfg.isBook === true || cfg.name === "book") return "book";
    if (cfg.isEnchantedBook === true || cfg.name === "enchanted_book") return "enchanted_book";
    if (cfg.isArmor === true) {
        if (cfg.armorSlot === 0) return "helmet";
        if (cfg.armorSlot === 1) return "chestplate";
        if (cfg.armorSlot === 2) return "leggings";
        if (cfg.armorSlot === 3) return "boots";
    }
    if (cfg.isBow === true) return "bow";
    if (cfg.isFishingRod === true) return "fishing_rod";
    if (cfg.isShears === true) return "shears";
    if (cfg.isFlintAndSteel === true) return "flint_and_steel";
    if (cfg.isTool === true && typeof cfg.toolType === "string") {
        if (
            cfg.toolType === "sword" ||
            cfg.toolType === "pickaxe" ||
            cfg.toolType === "axe" ||
            cfg.toolType === "shovel" ||
            cfg.toolType === "hoe"
        ) {
            return cfg.toolType;
        }
    }
    return null;
}

export function getItemEnchantability(cfg) {
    if (!cfg) return 0;
    if (cfg.isBook === true || cfg.name === "book") return 1;
    const name = String(cfg.name || "").toLowerCase();
    if (cfg.isArmor === true) {
        if (name.startsWith("golden_")) return 25;
        if (name.startsWith("leather_")) return 15;
        if (name.startsWith("diamond_")) return 10;
        if (name.startsWith("iron_")) return 9;
        return 10;
    }
    if (cfg.isBow === true || cfg.isFishingRod === true) return 1;
    if (cfg.isShears === true || cfg.isFlintAndSteel === true) return 1;
    if (cfg.isTool === true) {
        if (name.startsWith("golden_")) return 22;
        if (name.startsWith("wooden_")) return 15;
        if (name.startsWith("iron_")) return 14;
        if (name.startsWith("diamond_")) return 10;
        if (name.startsWith("stone_")) return 5;
        return 10;
    }
    return 0;
}

export function canEnchantItem(cfg, existingEnchantments = null) {
    if (Array.isArray(existingEnchantments) && existingEnchantments.length > 0) return false;
    return getItemEnchantCategory(cfg) !== null && getItemEnchantability(cfg) > 0;
}

// ======================================================
// 本棚カウント (Java Edition 1.10 ContainerEnchantment 準拠: 5x3x5, 最大15個)
// ======================================================
export function countBookshelvesAround(tx, ty, tz, getBlockIdFn, bookshelfId, airId = 0) {
    if (typeof getBlockIdFn !== "function" || !bookshelfId) return 0;
    let power = 0;

    for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dz === 0) continue;
            // 間の1マス空間（高さ0と1）がどちらも空気であること
            if (getBlockIdFn(tx + dx, ty, tz + dz) !== airId) continue;
            if (getBlockIdFn(tx + dx, ty + 1, tz + dz) !== airId) continue;

            if (getBlockIdFn(tx + dx * 2, ty, tz + dz * 2) === bookshelfId) power++;
            if (getBlockIdFn(tx + dx * 2, ty + 1, tz + dz * 2) === bookshelfId) power++;

            if (dx !== 0 && dz !== 0) {
                if (getBlockIdFn(tx + dx * 2, ty, tz + dz) === bookshelfId) power++;
                if (getBlockIdFn(tx + dx * 2, ty + 1, tz + dz) === bookshelfId) power++;
                if (getBlockIdFn(tx + dx, ty, tz + dz * 2) === bookshelfId) power++;
                if (getBlockIdFn(tx + dx, ty + 1, tz + dz * 2) === bookshelfId) power++;
            }
        }
    }
    return Math.min(15, power);
}

// ======================================================
// 決定論的 PRNG ＆ 3枠エンチャント抽選 (Java Edition 1.10 EnchantmentHelper 準拠)
// ======================================================
function createSeededRng(seed) {
    let s = (seed | 0) ^ 0x5f3759df;
    const nextU32 = () => {
        s = (s + 0x6D2B79F5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return (t ^ (t >>> 14)) >>> 0;
    };
    return {
        nextFloat: () => nextU32() / 4294967296,
        nextInt: (bound) => (bound <= 1 ? 0 : (nextU32() % (bound | 0)))
    };
}

function areEnchantmentsCompatible(defA, defB) {
    if (!defA || !defB) return false;
    if (defA.id === defB.id) return false;
    if (defA.conflictGroup && defB.conflictGroup && defA.conflictGroup === defB.conflictGroup) {
        return false;
    }
    return true;
}

function buildApplicableCandidates(category, modifiedLevel) {
    const out = [];
    const isBook = (category === "book");
    for (let i = 0; i < ENCHANTMENT_LIST.length; i++) {
        const def = ENCHANTMENT_LIST[i];
        if (!isBook && !def.categories.includes(category)) continue;
        for (let lv = def.maxLevel; lv >= 1; lv--) {
            if (modifiedLevel >= def.minCost(lv) && modifiedLevel <= def.maxCost(lv)) {
                out.push({ def, level: lv, weight: def.weight });
                break;
            }
        }
    }
    return out;
}

function pickWeightedCandidate(candidates, rng) {
    let totalW = 0;
    for (let i = 0; i < candidates.length; i++) totalW += candidates[i].weight;
    if (totalW <= 0) return null;
    let roll = rng.nextInt(totalW);
    for (let i = 0; i < candidates.length; i++) {
        roll -= candidates[i].weight;
        if (roll < 0) return candidates[i];
    }
    return candidates[candidates.length - 1];
}

function rollEnchantmentsForSlot(category, enchantability, baseCost, rng) {
    if (baseCost <= 0 || enchantability <= 0) return [];
    const halfEnch = Math.floor(enchantability / 4) + 1;
    let modLevel = baseCost + 1 + rng.nextInt(halfEnch) + rng.nextInt(halfEnch);
    const amp = (rng.nextFloat() + rng.nextFloat() - 1.0) * 0.15;
    modLevel = Math.max(1, Math.round(modLevel + modLevel * amp));

    let candidates = buildApplicableCandidates(category, modLevel);
    if (candidates.length === 0) return [];

    const chosen = [];
    const first = pickWeightedCandidate(candidates, rng);
    if (!first) return [];
    chosen.push(first);

    // Java 1.10 準拠: (modLevel + 1) / 50 の確率で追加エンチャントを連鎖抽選
    let remLevel = modLevel;
    while (rng.nextInt(50) <= remLevel) {
        const lastDef = chosen[chosen.length - 1].def;
        candidates = candidates.filter((c) => areEnchantmentsCompatible(c.def, lastDef));
        if (candidates.length === 0) break;
        const extra = pickWeightedCandidate(candidates, rng);
        if (!extra) break;
        chosen.push(extra);
        remLevel = Math.floor(remLevel / 2);
    }

    // Java Edition 1.10 準拠: 本に複数エンチャントが付いた場合はランダムに1つ減らす
    if (category === "book" && chosen.length > 1) {
        chosen.splice(rng.nextInt(chosen.length), 1);
    }

    return chosen.map((c) => ({ id: c.def.id, level: c.level }));
}

/**
 * エンチャントテーブル用の 3 枠候補を生成する
 * @returns {Array<{ slot: number, requiredLevel: number, levelCost: number, lapisCost: number, clue: object, enchantments: Array } | null>}
 */
export function generateEnchantOffers(itemCfg, bookshelfCount, enchantSeed, existingEnchantments = null) {
    if (!canEnchantItem(itemCfg, existingEnchantments)) {
        return [null, null, null];
    }
    const category = getItemEnchantCategory(itemCfg);
    const enchantability = getItemEnchantability(itemCfg);
    const shelves = Math.max(0, Math.min(15, bookshelfCount | 0));
    const seedInt = (enchantSeed | 0);
    const costRng = createSeededRng(seedInt ^ 0x13579BDF);

    const offers = [null, null, null];
    for (let slot = 0; slot < 3; slot++) {
        const base = 1 + costRng.nextInt(8) + Math.floor(shelves / 2) + costRng.nextInt(shelves + 1);
        let reqLevel = 1;
        if (slot === 0) reqLevel = Math.max(Math.floor(base / 3), 1);
        else if (slot === 1) reqLevel = Math.floor((base * 2) / 3) + 1;
        else reqLevel = Math.max(base, shelves * 2);

        const slotRng = createSeededRng((seedInt + slot * 1009 + reqLevel * 31) ^ (category.length * 97));
        const rolled = rollEnchantmentsForSlot(category, enchantability, reqLevel, slotRng);
        if (rolled.length === 0) {
            offers[slot] = null;
            continue;
        }
        const clue = rolled[slotRng.nextInt(rolled.length)];
        offers[slot] = {
            slot,
            requiredLevel: reqLevel,
            levelCost: slot + 1,
            lapisCost: slot + 1,
            clue,
            enchantments: rolled
        };
    }
    return offers;
}

// ======================================================
// エンチャント効果計算ヘルパー (Java Edition 1.10 準拠)
// ======================================================

/**
 * 耐久力 (Unbreaking): 耐久値を実際に消費するかどうかを判定
 * - ツール/武器: 消費確率 = 1 / (level + 1)
 * - 防具:        消費確率 = 0.6 + 0.4 / (level + 1)
 */
export function rollUnbreakingConsumesDurability(unbreakingLevel, isArmor = false) {
    const lv = unbreakingLevel | 0;
    if (lv <= 0) return true;
    if (isArmor) {
        return Math.random() < (0.6 + 0.4 / (lv + 1));
    }
    return Math.random() < (1.0 / (lv + 1));
}

export function getEfficiencySpeedBonus(efficiencyLevel) {
    const lv = efficiencyLevel | 0;
    return lv > 0 ? (lv * lv + 1) : 0;
}

/**
 * 近接攻撃ボーナスダメージ (Java 1.10: Sharpness = 1 + 0.5*(lv-1), Smite/Bane = 2.5*lv)
 */
export function getMeleeEnchantBonusDamage(itemOrList, mobType = "") {
    let bonus = 0;
    const sharp = getEnchantmentLevel(itemOrList, "sharpness");
    if (sharp > 0) bonus += 0.5 * sharp + 0.5;

    const lower = String(mobType || "").toLowerCase();
    const isUndead = lower.includes("zombie") || lower.includes("skeleton");
    const isArthropod = lower.includes("spider");
    if (isUndead) {
        const smite = getEnchantmentLevel(itemOrList, "smite");
        if (smite > 0) bonus += smite * 2.5;
    }
    if (isArthropod) {
        const bane = getEnchantmentLevel(itemOrList, "bane_of_arthropods");
        if (bane > 0) bonus += bane * 2.5;
    }
    return bonus;
}

/**
 * 防具エンチャントの総 EPF (Enchantment Protection Factor, 上限20 -> 最大80%軽減)
 * damageType: "generic" | "fire" | "fall" | "explosion" | "projectile"
 */
export function getArmorProtectionMitigationFactor(armorSlots, damageType = "generic") {
    if (!Array.isArray(armorSlots)) return 1.0;
    let epf = 0;
    for (let i = 0; i < armorSlots.length; i++) {
        const item = armorSlots[i];
        if (!item || !Array.isArray(item.enchantments)) continue;
        epf += getEnchantmentLevel(item, "protection");
        if (damageType === "fire") epf += getEnchantmentLevel(item, "fire_protection") * 2;
        else if (damageType === "fall") epf += getEnchantmentLevel(item, "feather_falling") * 3;
        else if (damageType === "explosion") epf += getEnchantmentLevel(item, "blast_protection") * 2;
        else if (damageType === "projectile") epf += getEnchantmentLevel(item, "projectile_protection") * 2;
    }
    const clamped = Math.min(20, epf);
    return 1.0 - (clamped / 25.0);
}

/**
 * 幸運 (Fortune) による鉱石ドロップ個数計算 (Java 1.10 EnchantmentBonus 準拠)
 */
export function applyFortuneOreCount(baseCount, fortuneLevel) {
    const lv = fortuneLevel | 0;
    if (lv <= 0) return baseCount;
    const roll = ((Math.random() * (lv + 2)) | 0) - 1;
    const mult = roll > 0 ? (roll + 1) : 1;
    return baseCount * mult;
}

// ======================================================
// 金床 (Anvil) 合成・修繕・リネーム計算エンジン (Java Edition 1.10 ContainerRepair 準拠)
// ======================================================

/**
 * 2つのアイテムが同じスタックへ合体可能か判定（エンチャント・カスタム名・作業ペナルティ不一致は合体不可）
 */
export function isItemStackableWith(itemA, itemB) {
    if (!itemA || !itemB || itemA.key !== itemB.key) return false;
    if (hasEnchantments(itemA) || hasEnchantments(itemB)) return false;
    const nameA = (typeof itemA.customName === "string") ? itemA.customName : "";
    const nameB = (typeof itemB.customName === "string") ? itemB.customName : "";
    if (nameA !== nameB) return false;
    const rcA = Number.isInteger(itemA.repairCost) ? itemA.repairCost : 0;
    const rcB = Number.isInteger(itemB.repairCost) ? itemB.repairCost : 0;
    return rcA === rcB;
}

/**
 * 装備の材質名から金床修理に使用できる素材キー配列を返す
 */
export function getAnvilRepairMaterialKeys(cfg) {
    if (!cfg || !cfg.name) return null;
    const maxDur = Number.isInteger(cfg.maxDurability) ? cfg.maxDurability : 0;
    if (maxDur <= 0) return null;
    const n = String(cfg.name).toLowerCase();
    if (n.startsWith("wooden_")) return ["PLANKS_OAK", "PLANKS_BIRCH", "PLANKS_SPRUCE"];
    if (n.startsWith("stone_")) return ["COBBLE_STONE"];
    if (n.startsWith("iron_")) return ["IRON_INGOT"];
    if (n.startsWith("golden_")) return ["GOLD_INGOT"];
    if (n.startsWith("diamond_")) return ["DIAMOND"];
    if (n.startsWith("leather_")) return ["LEATHER"];
    return null;
}

function getAnvilEnchantMultiplier(weight, isFromBook = false) {
    let base = 8;               // Very Rare
    if (weight >= 10) base = 1; // Common
    else if (weight >= 5) base = 2; // Uncommon
    else if (weight >= 2) base = 4; // Rare
    return isFromBook ? Math.max(1, Math.floor(base / 2)) : base;
}

/**
 * Java Edition 1.10 ContainerRepair#updateRepairOutput 準拠:
 * 左スロット＋右スロット＋変更後の名前から、結果アイテム・必要経験値レベル・右スロット消費個数を算出する
 */
export function computeAnvilResult(leftItem, rightItem, rawRenameText, getCfgByKey, isCreative = false) {
    if (!leftItem || !leftItem.key || leftItem.count <= 0) return null;
    const leftCfg = typeof getCfgByKey === "function" ? getCfgByKey(leftItem.key) : null;
    if (!leftCfg) return null;

    const baseName = String(leftCfg.name || leftItem.key);
    const curCustomName = (typeof leftItem.customName === "string") ? leftItem.customName : "";
    const curDisplayName = curCustomName || baseName;
    const trimmedRename = (typeof rawRenameText === "string") ? rawRenameText.trim().slice(0, 35) : "";
    const isRenaming = (trimmedRename.length > 0 && trimmedRename !== curDisplayName) ||
        (trimmedRename.length === 0 && curCustomName.length > 0);
    const nextCustomName = isRenaming
        ? ((trimmedRename.length > 0 && trimmedRename !== baseName) ? trimmedRename : "")
        : curCustomName;

    const leftMaxDur = Number.isInteger(leftCfg.maxDurability) ? leftCfg.maxDurability : 0;
    let outDur = leftMaxDur > 0
        ? (Number.isInteger(leftItem.durability) ? leftItem.durability : leftMaxDur)
        : null;

    const leftPriorCost = Number.isInteger(leftItem.repairCost) && leftItem.repairCost > 0 ? leftItem.repairCost : 0;
    const rightPriorCost = (rightItem && Number.isInteger(rightItem.repairCost) && rightItem.repairCost > 0) ? rightItem.repairCost : 0;
    const baseWorkCost = leftPriorCost + (rightItem ? rightPriorCost : 0);

    let actionCost = 0;
    let renameCost = 0;
    let materialConsumeCount = 0;
    let modified = false;

    const outEnchMap = new Map();
    if (Array.isArray(leftItem.enchantments)) {
        for (let i = 0; i < leftItem.enchantments.length; i++) {
            const e = leftItem.enchantments[i];
            if (e && ENCHANTMENTS[e.id]) outEnchMap.set(e.id, e.level | 0);
        }
    }

    if (rightItem && rightItem.key && rightItem.count > 0) {
        if (leftItem.count > 1) return null; // 複数スタックの合成は不可（単一リネームのみ可）

        const rightCfg = typeof getCfgByKey === "function" ? getCfgByKey(rightItem.key) : null;
        const isLeftBook = !!(leftCfg.isEnchantedBook === true || leftCfg.name === "enchanted_book");
        const isRightBook = !!(
            rightCfg &&
            (rightCfg.isEnchantedBook === true || rightCfg.name === "enchanted_book") &&
            Array.isArray(rightItem.enchantments) &&
            rightItem.enchantments.length > 0
        );
        const repairMats = getAnvilRepairMaterialKeys(leftCfg);
        const isMaterialRepair = !!(repairMats && repairMats.includes(rightItem.key) && leftMaxDur > 0);
        const isSameItemCombine = (rightItem.key === leftItem.key && leftMaxDur > 0);

        if (isMaterialRepair) {
            if (outDur >= leftMaxDur) return null;
            const unitHeal = Math.max(1, Math.floor(leftMaxDur / 4));
            let needHeal = leftMaxDur - outDur;
            let used = 0;
            while (needHeal > 0 && used < rightItem.count) {
                outDur = Math.min(leftMaxDur, outDur + unitHeal);
                needHeal = leftMaxDur - outDur;
                used++;
                actionCost += 1;
            }
            if (used <= 0) return null;
            materialConsumeCount = used;
            modified = true;
        } else if (isSameItemCombine || isRightBook) {
            if (isSameItemCombine && !isLeftBook) {
                const rightDur = Number.isInteger(rightItem.durability) ? rightItem.durability : leftMaxDur;
                if (outDur < leftMaxDur) {
                    const bonus = Math.floor(leftMaxDur * 0.12);
                    const nextDur = Math.min(leftMaxDur, outDur + rightDur + bonus);
                    if (nextDur > outDur) {
                        outDur = nextDur;
                        actionCost += 2;
                        modified = true;
                    }
                }
            }

            // エンチャント合成（装備＋同装備 / 装備＋エンチャントの本 / エンチャントの本＋本）
            if (Array.isArray(rightItem.enchantments) && rightItem.enchantments.length > 0) {
                const leftCategory = getItemEnchantCategory(leftCfg);
                let anyCompatible = false;
                let anyIncompatible = false;

                for (let i = 0; i < rightItem.enchantments.length; i++) {
                    const rEnch = rightItem.enchantments[i];
                    const rDef = rEnch ? ENCHANTMENTS[rEnch.id] : null;
                    if (!rDef) continue;

                    const curLv = outEnchMap.get(rDef.id) || 0;
                    const rLv = Math.max(1, Math.min(rDef.maxLevel, rEnch.level | 0));
                    const nextLv = (curLv === rLv) ? Math.min(rDef.maxLevel, rLv + 1) : Math.max(curLv, rLv);

                    // 本＋本は全て許可、装備＋本は対応カテゴリのみ（クリエイティブ時は任意装備へ付与可）
                    let compatible = isLeftBook || isCreative || !!(leftCategory && leftCategory !== "book" && rDef.categories.includes(leftCategory));
                    if (compatible) {
                        for (const existingId of outEnchMap.keys()) {
                            if (existingId === rDef.id) continue;
                            const eDef = ENCHANTMENTS[existingId];
                            if (eDef && eDef.conflictGroup && rDef.conflictGroup && eDef.conflictGroup === rDef.conflictGroup) {
                                compatible = false;
                                break;
                            }
                        }
                    }

                    if (!compatible) {
                        anyIncompatible = true;
                        actionCost += 1;
                        continue;
                    }

                    anyCompatible = true;
                    if (nextLv > curLv) {
                        outEnchMap.set(rDef.id, nextLv);
                        modified = true;
                    }
                    actionCost += nextLv * getAnvilEnchantMultiplier(rDef.weight, isRightBook);
                }

                if (anyIncompatible && !anyCompatible && !modified) {
                    return null;
                }
            }

            if (!modified && !isRenaming) return null;
            materialConsumeCount = 1;
        } else {
            return null;
        }
    }

    if (isRenaming) {
        renameCost = 1;
        actionCost += renameCost;
        modified = true;
    }

    if (!modified) return null;

    let totalCost = baseWorkCost + actionCost;
    // Java 1.10 準拠: リネーム単体作業は最大 39 レベルにキャップ（Too Expensive を回避）
    if (renameCost > 0 && renameCost === actionCost && totalCost >= 40) {
        totalCost = 39;
    }
    if (totalCost <= 0) totalCost = 1;

    const tooExpensive = (!isCreative && totalCost >= 40);

    let nextPriorCost = leftPriorCost;
    if (rightItem && rightItem.key && rightItem.count > 0) {
        nextPriorCost = Math.max(leftPriorCost, rightPriorCost) * 2 + 1;
    } else if (!isRenaming) {
        nextPriorCost = leftPriorCost * 2 + 1;
    }

    const outEnchList = [];
    for (const [id, level] of outEnchMap.entries()) {
        outEnchList.push({ id, level });
    }

    const resultItem = {
        key: leftItem.key,
        count: leftItem.count
    };
    if (leftMaxDur > 0 && outDur !== null) {
        resultItem.durability = outDur;
    }
    if (outEnchList.length > 0) {
        resultItem.enchantments = outEnchList;
    }
    if (nextCustomName) {
        resultItem.customName = nextCustomName;
    }
    if (nextPriorCost > 0) {
        resultItem.repairCost = nextPriorCost;
    }

    return {
        resultItem,
        levelCost: totalCost,
        materialConsumeCount,
        tooExpensive
    };
}