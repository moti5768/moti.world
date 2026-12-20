"use strict";
import { getBlockStateProp, hasBlockStateProp } from '../blockstate.js';
import { getEnchantmentLevel, applyFortuneOreCount } from './enchantment_engine.js';

/* ======================================================
   【ルートテーブル（ドロップ定義）エンジン】(world/loot_table_engine.js)
   - loot_tables/blocks/<block_name>.json を自動読込＆キャッシュ
   - Minecraft Java Edition / Bedrock Edition 両方の JSON 書式に対応
     (pools / rolls / weight / entries / set_count / random_chance / alternatives)
   - JSON 未配置ブロックは Java Edition 準拠フォールバックで安全に解決
   ====================================================== */

// Java版・統合版のアイテムID表記揺れを本エンジンの BLOCK_TYPES キーへ正規化するエイリアス表
const ITEM_NAME_ALIASES = Object.freeze({
    air: "SKY",
    grass: "GRASS",
    grass_block: "GRASS",
    dirt: "DIRT",
    stone: "STONE",
    cobblestone: "COBBLE_STONE",
    mossy_cobblestone: "COBBLE_STONE_MOSSY",
    cobblestone_mossy: "COBBLE_STONE_MOSSY",
    sand: "SAND",
    sandstone: "SANDSTONE",
    gravel: "GRAVEL",
    snow: "SNOW",
    snow_block: "SNOW",
    bedrock: "BEDROCK",
    oak_log: "LOG_OAK",
    log: "LOG_OAK",
    log_oak: "LOG_OAK",
    oak_leaves: "LEAVES_OAK",
    leaves: "LEAVES_OAK",
    leaves_oak: "LEAVES_OAK",
    oak_planks: "PLANKS_OAK",
    planks: "PLANKS_OAK",
    planks_oak: "PLANKS_OAK",
    oak_sapling: "SAPLING_OAK",
    sapling: "SAPLING_OAK",
    sapling_oak: "SAPLING_OAK",
    birch_log: "LOG_BIRCH",
    log_birch: "LOG_BIRCH",
    birch_leaves: "LEAVES_BIRCH",
    leaves_birch: "LEAVES_BIRCH",
    birch_planks: "PLANKS_BIRCH",
    planks_birch: "PLANKS_BIRCH",
    birch_sapling: "SAPLING_BIRCH",
    sapling_birch: "SAPLING_BIRCH",
    spruce_log: "LOG_SPRUCE",
    log_spruce: "LOG_SPRUCE",
    spruce_leaves: "LEAVES_SPRUCE",
    leaves_spruce: "LEAVES_SPRUCE",
    spruce_planks: "PLANKS_SPRUCE",
    planks_spruce: "PLANKS_SPRUCE",
    spruce_sapling: "SAPLING_SPRUCE",
    sapling_spruce: "SAPLING_SPRUCE",
    spruce_fence: "PLANKS_SPRUCE_FENCE",
    planks_spruce_fence: "PLANKS_SPRUCE_FENCE",
    spruce_stairs: "PLANKS_SPRUCE_STAIRS",
    planks_spruce_stairs: "PLANKS_SPRUCE_STAIRS",
    spruce_slab: "PLANKS_SPRUCE_SLAB",
    planks_spruce_slab: "PLANKS_SPRUCE_SLAB",
    brick: "BRICK",
    bricks: "BRICK",
    brick_block: "BRICK",
    white_wool: "WHITE_WOOL",
    wool: "WHITE_WOOL",
    white_carpet: "WHITE_WOOL_CARPET",
    carpet: "WHITE_WOOL_CARPET",
    white_wool_carpet: "WHITE_WOOL_CARPET",
    glass: "GLASS",
    glass_pane: "GLASS_PANE",
    glowstone: "GLOWSTONE",
    glowstone_dust: "GLOWSTONE",
    torch: "TORCH",
    ladder: "LADDER",
    chest: "CHEST",
    furnace: "FURNACE",
    oak_fence: "PLANKS_OAK_FENCE",
    fence: "PLANKS_OAK_FENCE",
    planks_oak_fence: "PLANKS_OAK_FENCE",
    oak_door: "OAK_DOOR",
    wooden_door: "OAK_DOOR",
    oak_trapdoor: "OAK_TRAPDOOR",
    trapdoor: "OAK_TRAPDOOR",
    stone_stairs: "STONE_STAIRS",
    cobblestone_stairs: "COBBLESTONE_STAIRS",
    oak_stairs: "PLANKS_OAK_STAIRS",
    planks_oak_stairs: "PLANKS_OAK_STAIRS",
    stone_slab: "STONE_SLAB",
    cobblestone_slab: "COBBLESTONE_SLAB",
    smooth_stone_slab: "SMOOTHSTONE_SLAB",
    smoothstone_slab: "SMOOTHSTONE_SLAB",
    brick_slab: "BRICK_SLAB",
    oak_slab: "PLANKS_OAK_SLAB",
    wooden_slab: "PLANKS_OAK_SLAB",
    planks_oak_slab: "PLANKS_OAK_SLAB",
    dandelion: "FLOWER",
    yellow_flower: "FLOWER",
    flower: "FLOWER",
    poppy: "FLOWER_ROSE",
    red_flower: "FLOWER_ROSE",
    flower_rose: "FLOWER_ROSE",
    tall_grass: "TALLGRASS",
    short_grass: "TALLGRASS",
    tallgrass: "TALLGRASS",
    dead_bush: "DEADBUSH",
    deadbush: "DEADBUSH",
    red_mushroom: "MUSHROOM_RED",
    mushroom_red: "MUSHROOM_RED",
    brown_mushroom: "MUSHROOM_BROWN",
    mushroom_brown: "MUSHROOM_BROWN",
    red_mushroom_block: "MUSHROOM_BLOCK_RED",
    brown_mushroom_block: "MUSHROOM_BLOCK_BROWN",
    mushroom_stem: "MUSHROOM_STEM",
    coal_ore: "COAL_ORE",
    coal: "COAL",
    charcoal: "CHARCOAL",
    stick: "STICK",
    iron_ore: "IRON_ORE",
    raw_iron: "IRON_ORE",
    iron_ingot: "IRON_INGOT",
    gold_ore: "GOLD_ORE",
    raw_gold: "GOLD_ORE",
    gold_ingot: "GOLD_INGOT",
    diamond: "DIAMOND",
    redstone_ore: "REDSTONE_ORE",
    lapis_ore: "LAPIS_ORE",
    lapis_lazuli: "LAPIS_LAZULI",
    emerald_ore: "EMERALD_ORE",
    emerald: "EMERALD",
    quartz: "QUARTZ",
    nether_quartz: "QUARTZ",
    redstone: "REDSTONE_WIRE",
    redstone_dust: "REDSTONE_WIRE",
    redstone_wire: "REDSTONE_WIRE",
    redstone_block: "REDSTONE_BLOCK",
    redstone_lamp: "REDSTONE_LAMP",
    lit_redstone_lamp: "REDSTONE_LAMP",
    lever: "LEVER",
    redstone_torch: "REDSTONE_TORCH",
    unlit_redstone_torch: "REDSTONE_TORCH",
    repeater: "REDSTONE_REPEATER",
    unpowered_repeater: "REDSTONE_REPEATER",
    powered_repeater: "REDSTONE_REPEATER",
    redstone_repeater: "REDSTONE_REPEATER",
    comparator: "REDSTONE_COMPARATOR",
    unpowered_comparator: "REDSTONE_COMPARATOR",
    powered_comparator: "REDSTONE_COMPARATOR",
    redstone_comparator: "REDSTONE_COMPARATOR",
    stone_button: "STONE_BUTTON",
    oak_button: "OAK_BUTTON",
    wooden_button: "OAK_BUTTON",
    stone_pressure_plate: "STONE_PRESSURE_PLATE",
    oak_pressure_plate: "OAK_PRESSURE_PLATE",
    wooden_pressure_plate: "OAK_PRESSURE_PLATE",
    piston: "PISTON",
    sticky_piston: "STICKY_PISTON",
    bow: "BOW",
    arrow: "ARROW",
    string: "STRING",
    feather: "FEATHER",
    flint: "FLINT",
    bone: "BONE",
    gunpowder: "GUNPOWDER",
    sulphur: "GUNPOWDER",
    porkchop: "PORKCHOP",
    raw_porkchop: "PORKCHOP",
    cooked_porkchop: "COOKED_PORKCHOP",
    beef: "BEEF",
    raw_beef: "BEEF",
    cooked_beef: "COOKED_BEEF",
    steak: "COOKED_BEEF",
    chicken: "RAW_CHICKEN",
    raw_chicken: "RAW_CHICKEN",
    cooked_chicken: "COOKED_CHICKEN",
    rotten_flesh: "ROTTEN_FLESH",
    shears: "SHEARS",
    orange_wool: "ORANGE_WOOL",
    magenta_wool: "MAGENTA_WOOL",
    light_blue_wool: "LIGHT_BLUE_WOOL",
    yellow_wool: "YELLOW_WOOL",
    lime_wool: "LIME_WOOL",
    pink_wool: "PINK_WOOL",
    gray_wool: "GRAY_WOOL",
    light_gray_wool: "LIGHT_GRAY_WOOL",
    cyan_wool: "CYAN_WOOL",
    purple_wool: "PURPLE_WOOL",
    blue_wool: "BLUE_WOOL",
    brown_wool: "BROWN_WOOL",
    green_wool: "GREEN_WOOL",
    red_wool: "RED_WOOL",
    black_wool: "BLACK_WOOL",
    white_dye: "WHITE_DYE",
    bone_meal: "WHITE_DYE",
    orange_dye: "ORANGE_DYE",
    magenta_dye: "MAGENTA_DYE",
    light_blue_dye: "LIGHT_BLUE_DYE",
    yellow_dye: "YELLOW_DYE",
    dandelion_yellow: "YELLOW_DYE",
    lime_dye: "LIME_DYE",
    pink_dye: "PINK_DYE",
    gray_dye: "GRAY_DYE",
    light_gray_dye: "LIGHT_GRAY_DYE",
    cyan_dye: "CYAN_DYE",
    purple_dye: "PURPLE_DYE",
    blue_dye: "BLUE_DYE",
    brown_dye: "BROWN_DYE",
    green_dye: "GREEN_DYE",
    cactus_green: "GREEN_DYE",
    red_dye: "RED_DYE",
    rose_red: "RED_DYE",
    black_dye: "BLACK_DYE",
    ink_sac: "BLACK_DYE",
    orange_carpet: "ORANGE_WOOL_CARPET",
    orange_wool_carpet: "ORANGE_WOOL_CARPET",
    magenta_carpet: "MAGENTA_WOOL_CARPET",
    magenta_wool_carpet: "MAGENTA_WOOL_CARPET",
    light_blue_carpet: "LIGHT_BLUE_WOOL_CARPET",
    light_blue_wool_carpet: "LIGHT_BLUE_WOOL_CARPET",
    yellow_carpet: "YELLOW_WOOL_CARPET",
    yellow_wool_carpet: "YELLOW_WOOL_CARPET",
    lime_carpet: "LIME_WOOL_CARPET",
    lime_wool_carpet: "LIME_WOOL_CARPET",
    pink_carpet: "PINK_WOOL_CARPET",
    pink_wool_carpet: "PINK_WOOL_CARPET",
    gray_carpet: "GRAY_WOOL_CARPET",
    gray_wool_carpet: "GRAY_WOOL_CARPET",
    light_gray_carpet: "LIGHT_GRAY_WOOL_CARPET",
    light_gray_wool_carpet: "LIGHT_GRAY_WOOL_CARPET",
    cyan_carpet: "CYAN_WOOL_CARPET",
    cyan_wool_carpet: "CYAN_WOOL_CARPET",
    purple_carpet: "PURPLE_WOOL_CARPET",
    purple_wool_carpet: "PURPLE_WOOL_CARPET",
    blue_carpet: "BLUE_WOOL_CARPET",
    blue_wool_carpet: "BLUE_WOOL_CARPET",
    brown_carpet: "BROWN_WOOL_CARPET",
    brown_wool_carpet: "BROWN_WOOL_CARPET",
    green_carpet: "GREEN_WOOL_CARPET",
    green_wool_carpet: "GREEN_WOOL_CARPET",
    red_carpet: "RED_WOOL_CARPET",
    red_wool_carpet: "RED_WOOL_CARPET",
    black_carpet: "BLACK_WOOL_CARPET",
    black_wool_carpet: "BLACK_WOOL_CARPET",
    bed: "RED_BED",
    red_bed: "RED_BED",
    tnt: "TNT",
    flint_and_steel: "FLINT_AND_STEEL",
    bucket: "BUCKET",
    water_bucket: "WATER_BUCKET",
    lava_bucket: "LAVA_BUCKET",
    farmland: "FARMLAND",
    wheat_crops: "WHEAT_CROPS",
    wheat_seeds: "WHEAT_SEEDS",
    seeds: "WHEAT_SEEDS",
    wheat: "WHEAT",
    bread: "BREAD",
    obsidian: "OBSIDIAN",
    diamond_ore: "DIAMOND_ORE",
    apple: "APPLE",
    golden_apple: "GOLDEN_APPLE",
    bowl: "BOWL",
    mushroom_stew: "MUSHROOM_STEW",
    sugar: "SUGAR",
    paper: "PAPER",
    book: "BOOK",
    bookshelf: "BOOKSHELF",
    stone_bricks: "STONE_BRICKS",
    stonebrick: "STONE_BRICKS",
    mossy_stone_bricks: "MOSSY_STONE_BRICKS",
    cracked_stone_bricks: "CRACKED_STONE_BRICKS",
    chiseled_stone_bricks: "CHISELED_STONE_BRICKS",
    netherrack: "NETHERRACK",
    soul_sand: "SOUL_SAND",
    nether_brick: "NETHER_BRICK",
    nether_bricks: "NETHER_BRICK",
    end_stone: "END_STONE",
    jukebox: "JUKEBOX",
    enchanting_table: "ENCHANTING_TABLE",
    enchantment_table: "ENCHANTING_TABLE",
    end_portal_frame: "END_PORTAL_FRAME",
    flower_pot: "FLOWER_POT",
    tripwire_hook: "TRIPWIRE_HOOK",
    tripwire: "TRIPWIRE",
    nether_portal: "NETHER_PORTAL",
    portal: "NETHER_PORTAL",
    end_portal: "END_PORTAL",
    ender_pearl: "ENDER_PEARL",
    ender_eye: "ENDER_EYE",
    eye_of_ender: "ENDER_EYE",
    snowball: "SNOWBALL",
    egg: "EGG",
    fishing_rod: "FISHING_ROD",
    fish: "RAW_FISH",
    cod: "RAW_FISH",
    cooked_fish: "COOKED_FISH",
    cooked_cod: "COOKED_FISH",
    salmon: "RAW_SALMON",
    cooked_salmon: "COOKED_SALMON",
    clownfish: "CLOWNFISH",
    pufferfish: "PUFFERFISH",
    boat: "OAK_BOAT",
    oak_boat: "OAK_BOAT",
    birch_boat: "BIRCH_BOAT",
    spruce_boat: "SPRUCE_BOAT",
    coarse_dirt: "COARSE_DIRT",
    podzol: "PODZOL",
    mycelium: "MYCELIUM",
    red_sand: "RED_SAND",
    packed_ice: "PACKED_ICE",
    quartz_ore: "QUARTZ_ORE",
    nether_quartz_ore: "QUARTZ_ORE",
    magma: "MAGMA",
    magma_block: "MAGMA",
    hardened_clay: "TERRACOTTA",
    terracotta: "TERRACOTTA",
    chiseled_sandstone: "CHISELED_SANDSTONE",
    smooth_sandstone: "SMOOTH_SANDSTONE",
    red_sandstone: "RED_SANDSTONE",
    chiseled_red_sandstone: "CHISELED_RED_SANDSTONE",
    smooth_red_sandstone: "SMOOTH_RED_SANDSTONE",
    quartz_block: "QUARTZ_BLOCK",
    chiseled_quartz_block: "CHISELED_QUARTZ_BLOCK",
    quartz_pillar: "QUARTZ_PILLAR",
    prismarine: "PRISMARINE",
    prismarine_bricks: "PRISMARINE_BRICKS",
    dark_prismarine: "DARK_PRISMARINE",
    sea_lantern: "SEA_LANTERN",
    nether_wart_block: "NETHER_WART_BLOCK",
    red_nether_brick: "RED_NETHER_BRICK",
    red_nether_bricks: "RED_NETHER_BRICK",
    bone_block: "BONE_BLOCK",
    end_bricks: "END_BRICKS",
    end_stone_bricks: "END_BRICKS",
    purpur_block: "PURPUR_BLOCK",
    purpur_pillar: "PURPUR_PILLAR",
    hay_block: "HAY_BLOCK",
    hay_bale: "HAY_BLOCK",
    sponge: "SPONGE",
    wet_sponge: "WET_SPONGE",
    melon_block: "MELON_BLOCK",
    melon: "MELON",
    melon_slice: "MELON",
    iron_bars: "IRON_BARS",
    nether_brick_fence: "NETHER_BRICK_FENCE",
    spruce_fence_gate: "SPRUCE_FENCE_GATE",
    pumpkin: "PUMPKIN",
    lit_pumpkin: "LIT_PUMPKIN",
    jack_o_lantern: "LIT_PUMPKIN"
});

function stripNamespace(str) {
    if (typeof str !== "string") return "";
    const trimmed = str.trim().toLowerCase();
    const colon = trimmed.indexOf(":");
    return colon >= 0 ? trimmed.slice(colon + 1) : trimmed;
}

function rollNumberSpec(spec, defaultVal = 1) {
    if (typeof spec === "number" && Number.isFinite(spec)) {
        return Math.round(spec);
    }
    if (spec && typeof spec === "object") {
        if (typeof spec.value === "number") return Math.round(spec.value);
        const min = Number.isFinite(spec.min) ? spec.min : defaultVal;
        const max = Number.isFinite(spec.max) ? spec.max : min;
        if (max <= min) return Math.round(min);
        return Math.floor(min + Math.random() * (max - min + 1));
    }
    return defaultVal;
}

export function createLootTableEngine(deps) {
    const {
        BLOCK_CONFIG,
        BLOCK_TYPES,
        getBlockConfiguration,
        keyToId,
        idToKey,
        basePath = "loot_tables/blocks"
    } = deps;

    // ブロック定義の name -> key 高速逆引きマップ
    const nameToKeyMap = new Map();
    for (const [k, cfg] of Object.entries(BLOCK_CONFIG)) {
        if (cfg && typeof cfg.name === "string") {
            nameToKeyMap.set(cfg.name.toLowerCase(), k);
        }
    }

    // 読込済み JSON キャッシュ: Map<blockName, object | null>
    const tableCache = new Map();
    const inflightFetches = new Set();
    const manifestFiles = new Set(); // loot_tables/index.json に登録済みのファイルのみ fetch 許可

    function resolveItemNameToBlockId(rawName) {
        const clean = stripNamespace(rawName);
        if (!clean) return 0;

        // 1. エイリアス表
        const aliasKey = ITEM_NAME_ALIASES[clean];
        if (aliasKey) {
            const bid = keyToId(aliasKey);
            if (bid > 0) return bid;
        }

        // 2. BLOCK_CONFIG の name 直接一致
        const mappedKey = nameToKeyMap.get(clean);
        if (mappedKey) {
            const bid = keyToId(mappedKey);
            if (bid > 0) return bid;
        }

        // 3. 大文字キー直接一致
        const directId = keyToId(clean.toUpperCase());
        return directId > 0 ? directId : 0;
    }

    function evaluateConditions(conditions) {
        if (!Array.isArray(conditions) || conditions.length === 0) return true;
        for (let i = 0; i < conditions.length; i++) {
            const c = conditions[i];
            if (!c || typeof c !== "object") continue;
            const kind = stripNamespace(c.condition || "");

            if (kind === "random_chance" || kind === "random_chance_with_looting") {
                const chance = Number(c.chance);
                if (Number.isFinite(chance) && Math.random() >= chance) return false;
            } else if (kind === "inverted") {
                if (c.term && evaluateConditions([c.term])) return false;
            }
        }
        return true;
    }

    function applyFunctions(baseCount, functions) {
        let count = baseCount;
        if (!Array.isArray(functions)) return count;

        for (let i = 0; i < functions.length; i++) {
            const fn = functions[i];
            if (!fn || typeof fn !== "object") continue;
            if (!evaluateConditions(fn.conditions)) continue;

            const kind = stripNamespace(fn.function || "");
            if (kind === "set_count") {
                const rolled = rollNumberSpec(fn.count, 1);
                count = fn.add === true ? (count + rolled) : rolled;
            }
        }
        return Math.max(0, count | 0);
    }

    function evaluateEntry(entry, outDrops) {
        if (!entry || typeof entry !== "object") return false;
        if (!evaluateConditions(entry.conditions)) return false;

        const kind = stripNamespace(entry.type || "item");
        if (kind === "empty") return true;

        if (kind === "alternatives" && Array.isArray(entry.children)) {
            for (let i = 0; i < entry.children.length; i++) {
                if (evaluateEntry(entry.children[i], outDrops)) return true;
            }
            return false;
        }

        if (kind === "group" && Array.isArray(entry.children)) {
            let any = false;
            for (let i = 0; i < entry.children.length; i++) {
                if (evaluateEntry(entry.children[i], outDrops)) any = true;
            }
            return any;
        }

        if (kind === "item") {
            const bid = resolveItemNameToBlockId(entry.name);
            if (bid <= 0 || bid === BLOCK_TYPES.SKY) return false;
            const count = applyFunctions(1, entry.functions);
            if (count <= 0) return false;
            outDrops.push({ blockId: bid, key: idToKey(bid), count });
            return true;
        }

        return false;
    }

    function evaluateLootTableJson(json, outDrops) {
        if (!json || !Array.isArray(json.pools)) return;

        for (let p = 0; p < json.pools.length; p++) {
            const pool = json.pools[p];
            if (!pool || !Array.isArray(pool.entries) || pool.entries.length === 0) continue;
            if (!evaluateConditions(pool.conditions)) continue;

            const rolls = Math.max(0, rollNumberSpec(pool.rolls, 1));
            let totalWeight = 0;
            for (let e = 0; e < pool.entries.length; e++) {
                const w = Number(pool.entries[e]?.weight);
                totalWeight += (Number.isFinite(w) && w > 0) ? w : 1;
            }
            if (totalWeight <= 0) continue;

            for (let r = 0; r < rolls; r++) {
                let pick = Math.random() * totalWeight;
                let chosen = pool.entries[pool.entries.length - 1];
                for (let e = 0; e < pool.entries.length; e++) {
                    const w = Number(pool.entries[e]?.weight);
                    pick -= (Number.isFinite(w) && w > 0) ? w : 1;
                    if (pick <= 0) {
                        chosen = pool.entries[e];
                        break;
                    }
                }
                const beforeLen = outDrops.length;
                evaluateEntry(chosen, outDrops);
                // プール全体に functions がある場合は新規追加分へ適用
                if (Array.isArray(pool.functions) && outDrops.length > beforeLen) {
                    for (let k = beforeLen; k < outDrops.length; k++) {
                        outDrops[k].count = applyFunctions(outDrops[k].count, pool.functions);
                    }
                }
            }
        }
    }

    /**
       * loot_tables/blocks/<name>.json を非同期先読みしてキャッシュする
       * ※ loot_tables/index.json に登録されたファイルのみ通信し、未配置ブロックの 404 を防止
       */
    function prefetchBlockLoot(blockId) {
        const cfg = getBlockConfiguration(blockId);
        if (!cfg || !cfg.name) return;
        const blockName = cfg.name.toLowerCase();
        if (!manifestFiles.has(blockName)) return;
        if (tableCache.has(blockName) || inflightFetches.has(blockName)) return;

        inflightFetches.add(blockName);
        fetch(`${basePath}/${blockName}.json`, { cache: "no-cache" })
            .then((res) => (res.ok ? res.json() : null))
            .then((json) => {
                tableCache.set(blockName, json || null);
            })
            .catch(() => {
                tableCache.set(blockName, null);
            })
            .finally(() => {
                inflightFetches.delete(blockName);
            });
    }

    /**
     * 任意の loot_tables/index.json（ファイル名配列）が置かれている場合は一括先読み
     */
    async function preloadManifest(manifestPath = "loot_tables/index.json") {
        try {
            const res = await fetch(manifestPath, { cache: "no-cache" });
            if (!res.ok) return 0;
            const list = await res.json();
            if (!Array.isArray(list)) return 0;

            let loaded = 0;
            await Promise.all(list.map(async (entry) => {
                const name = String(entry || "").replace(/\.json$/i, "").toLowerCase();
                if (!name) return;
                manifestFiles.add(name);
                if (tableCache.has(name)) return;
                try {
                    const r = await fetch(`${basePath}/${name}.json`, { cache: "no-cache" });
                    if (r.ok) {
                        tableCache.set(name, await r.json());
                        loaded++;
                    } else {
                        tableCache.set(name, null);
                    }
                } catch (_) {
                    tableCache.set(name, null);
                }
            }));
            return loaded;
        } catch (_) {
            return 0;
        }
    }

    /**
     * JSON 未配置時の Java Edition 準拠デフォルトドロップ解決
     */
    function resolveFallbackDrops(blockId, meta, heldCfg = null, heldEnchantments = null) {
        const bid = blockId | 0;
        const withShears = !!(heldCfg && heldCfg.isShears === true);
        const silkTouch = getEnchantmentLevel(heldEnchantments, "silk_touch") > 0;
        const fortune = getEnchantmentLevel(heldEnchantments, "fortune");
        if (bid <= 0 || bid === BLOCK_TYPES.SKY) return [];
        if (
            bid === BLOCK_TYPES.BEDROCK ||
            bid === BLOCK_TYPES.WATER ||
            bid === BLOCK_TYPES.LAVA ||
            bid === BLOCK_TYPES.FIRE ||
            bid === BLOCK_TYPES.PISTON_HEAD ||
            (BLOCK_TYPES.MOB_SPAWNER && bid === BLOCK_TYPES.MOB_SPAWNER) ||
            (BLOCK_TYPES.END_PORTAL_FRAME && bid === BLOCK_TYPES.END_PORTAL_FRAME) ||
            (BLOCK_TYPES.NETHER_PORTAL && bid === BLOCK_TYPES.NETHER_PORTAL) ||
            (BLOCK_TYPES.END_PORTAL && bid === BLOCK_TYPES.END_PORTAL)
        ) {
            return [];
        }
        const cfg = getBlockConfiguration(bid);
        if (!cfg) return [];
        const bName = (cfg.name || "").toLowerCase();
        if (
            bid === BLOCK_TYPES.GLASS ||
            bid === BLOCK_TYPES.GLASS_PANE ||
            (BLOCK_TYPES.ICE && bid === BLOCK_TYPES.ICE) ||
            (BLOCK_TYPES.PACKED_ICE && bid === BLOCK_TYPES.PACKED_ICE) ||
            bName.endsWith("_stained_glass") ||
            bName.endsWith("_stained_glass_pane")
        ) {
            return silkTouch ? [{ blockId: bid, key: idToKey(bid), count: 1 }] : [];
        }

        // ドア・2マス植物は上半分破壊時の二重ドロップを防止
        if (hasBlockStateProp(bid, "half") && getBlockStateProp(bid, meta, "half") === "upper") {
            return [];
        }

        if (bid === BLOCK_TYPES.TALLGRASS || (BLOCK_TYPES.FERN && bid === BLOCK_TYPES.FERN)) {
            if (withShears) return [{ blockId: bid, key: idToKey(bid), count: 1 }];
            if (BLOCK_TYPES.WHEAT_SEEDS && Math.random() < 0.125) {
                return [{ blockId: BLOCK_TYPES.WHEAT_SEEDS, key: "WHEAT_SEEDS", count: 1 }];
            }
            return [];
        }
        if (
            (BLOCK_TYPES.DOUBLE_TALLGRASS && bid === BLOCK_TYPES.DOUBLE_TALLGRASS) ||
            (BLOCK_TYPES.LARGE_FERN && bid === BLOCK_TYPES.LARGE_FERN)
        ) {
            if (withShears) {
                const shearDropId = (bid === BLOCK_TYPES.LARGE_FERN && BLOCK_TYPES.FERN)
                    ? BLOCK_TYPES.FERN
                    : BLOCK_TYPES.TALLGRASS;
                return shearDropId ? [{ blockId: shearDropId, key: idToKey(shearDropId), count: 2 }] : [];
            }
            if (BLOCK_TYPES.WHEAT_SEEDS && Math.random() < 0.125) {
                return [{ blockId: BLOCK_TYPES.WHEAT_SEEDS, key: "WHEAT_SEEDS", count: 1 }];
            }
            return [];
        }
        if (bid === BLOCK_TYPES.DEADBUSH || (BLOCK_TYPES.VINE && bid === BLOCK_TYPES.VINE)) {
            return withShears ? [{ blockId: bid, key: idToKey(bid), count: 1 }] : [];
        }

        // ベッドは頭側破壊時の二重ドロップを防止（常に足側から1個だけドロップ）
        if (cfg.geometryType === "bed" && hasBlockStateProp(bid, "part")) {
            if (getBlockStateProp(bid, meta, "part") === "head") {
                return [];
            }
        }

        // ダブルスラブは 2 個ドロップ
        if (cfg.isSlab === true && hasBlockStateProp(bid, "type")) {
            const count = (getBlockStateProp(bid, meta, "type") === "double") ? 2 : 1;
            return [{ blockId: bid, key: idToKey(bid), count }];
        }

        if (silkTouch) {
            const isSilkTarget = (
                bid === BLOCK_TYPES.STONE ||
                bid === BLOCK_TYPES.GRASS ||
                (BLOCK_TYPES.PODZOL && bid === BLOCK_TYPES.PODZOL) ||
                (BLOCK_TYPES.MYCELIUM && bid === BLOCK_TYPES.MYCELIUM) ||
                bid === BLOCK_TYPES.GRAVEL ||
                bid === BLOCK_TYPES.SNOW ||
                (BLOCK_TYPES.ICE && bid === BLOCK_TYPES.ICE) ||
                (BLOCK_TYPES.BOOKSHELF && bid === BLOCK_TYPES.BOOKSHELF) ||
                bid === BLOCK_TYPES.GLOWSTONE ||
                (BLOCK_TYPES.SEA_LANTERN && bid === BLOCK_TYPES.SEA_LANTERN) ||
                bid === BLOCK_TYPES.COAL_ORE ||
                bid === BLOCK_TYPES.REDSTONE_ORE ||
                (BLOCK_TYPES.DIAMOND_ORE && bid === BLOCK_TYPES.DIAMOND_ORE) ||
                (BLOCK_TYPES.EMERALD_ORE && bid === BLOCK_TYPES.EMERALD_ORE) ||
                (BLOCK_TYPES.LAPIS_ORE && bid === BLOCK_TYPES.LAPIS_ORE) ||
                (BLOCK_TYPES.QUARTZ_ORE && bid === BLOCK_TYPES.QUARTZ_ORE) ||
                (BLOCK_TYPES.MELON_BLOCK && bid === BLOCK_TYPES.MELON_BLOCK) ||
                bid === BLOCK_TYPES.MUSHROOM_BLOCK_RED ||
                bid === BLOCK_TYPES.MUSHROOM_BLOCK_BROWN ||
                bid === BLOCK_TYPES.MUSHROOM_STEM ||
                cfg.geometryType === "leaves"
            );
            if (isSilkTarget) {
                return [{ blockId: bid, key: idToKey(bid), count: 1 }];
            }
        }

        if (bid === BLOCK_TYPES.STONE) {
            const cobble = BLOCK_TYPES.COBBLE_STONE;
            return [{ blockId: cobble, key: idToKey(cobble), count: 1 }];
        }
        if (
            bid === BLOCK_TYPES.GRASS ||
            (BLOCK_TYPES.PODZOL && bid === BLOCK_TYPES.PODZOL) ||
            (BLOCK_TYPES.MYCELIUM && bid === BLOCK_TYPES.MYCELIUM)
        ) {
            const dirt = BLOCK_TYPES.DIRT;
            return [{ blockId: dirt, key: idToKey(dirt), count: 1 }];
        }
        if (bid === BLOCK_TYPES.GRAVEL && BLOCK_TYPES.FLINT) {
            // Java Edition 1.10 準拠: 幸運により火打石確率上昇 (0:10%, 1:14%, 2:25%, 3+:100%)
            const flintChance = fortune >= 3 ? 1.0 : (fortune === 2 ? 0.25 : (fortune === 1 ? 0.14 : 0.10));
            const dropId = (Math.random() < flintChance) ? BLOCK_TYPES.FLINT : BLOCK_TYPES.GRAVEL;
            return [{ blockId: dropId, key: idToKey(dropId), count: 1 }];
        }
        if (bid === BLOCK_TYPES.SNOW && BLOCK_TYPES.SNOWBALL) {
            return [{ blockId: BLOCK_TYPES.SNOWBALL, key: "SNOWBALL", count: 4 }];
        }
        if (BLOCK_TYPES.SNOW_LAYER && bid === BLOCK_TYPES.SNOW_LAYER && BLOCK_TYPES.SNOWBALL) {
            const layers = hasBlockStateProp(bid, "layers")
                ? Math.max(1, getBlockStateProp(bid, meta, "layers") | 0)
                : 1;
            return [{ blockId: BLOCK_TYPES.SNOWBALL, key: "SNOWBALL", count: layers }];
        }
        if (
            bid === BLOCK_TYPES.LEAVES_OAK ||
            (BLOCK_TYPES.LEAVES_BIRCH && bid === BLOCK_TYPES.LEAVES_BIRCH) ||
            (BLOCK_TYPES.LEAVES_SPRUCE && bid === BLOCK_TYPES.LEAVES_SPRUCE)
        ) {
            if (withShears) {
                return [{ blockId: bid, key: idToKey(bid), count: 1 }];
            }
            const leafDrops = [];
            if (Math.random() < 0.05) {
                const sapling = (bid === BLOCK_TYPES.LEAVES_OAK)
                    ? BLOCK_TYPES.SAPLING_OAK
                    : (bid === BLOCK_TYPES.LEAVES_BIRCH ? BLOCK_TYPES.SAPLING_BIRCH : BLOCK_TYPES.SAPLING_SPRUCE);
                if (sapling) {
                    leafDrops.push({ blockId: sapling, key: idToKey(sapling), count: 1 });
                }
            }
            // Java Edition 準拠: オークの葉は 0.5% の確率でリンゴをドロップ（シラカバ・松からは出ない）
            if (bid === BLOCK_TYPES.LEAVES_OAK && BLOCK_TYPES.APPLE && Math.random() < 0.005) {
                leafDrops.push({ blockId: BLOCK_TYPES.APPLE, key: "APPLE", count: 1 });
            }
            return leafDrops;
        }

        if (BLOCK_TYPES.BOOKSHELF && bid === BLOCK_TYPES.BOOKSHELF && BLOCK_TYPES.BOOK) {
            return [{ blockId: BLOCK_TYPES.BOOK, key: "BOOK", count: 3 }];
        }

        if (BLOCK_TYPES.FLOWER_POT && bid === BLOCK_TYPES.FLOWER_POT) {
            const potDrops = [{ blockId: bid, key: "FLOWER_POT", count: 1 }];
            const content = hasBlockStateProp(bid, "content")
                ? getBlockStateProp(bid, meta, "content")
                : "empty";
            if (content && content !== "empty") {
                const plantKeyMap = {
                    flower: "FLOWER",
                    flower_rose: "FLOWER_ROSE",
                    blue_orchid: "FLOWER_BLUE_ORCHID",
                    allium: "FLOWER_ALLIUM",
                    houstonia: "FLOWER_HOUSTONIA",
                    tulip_red: "FLOWER_TULIP_RED",
                    tulip_orange: "FLOWER_TULIP_ORANGE",
                    tulip_white: "FLOWER_TULIP_WHITE",
                    tulip_pink: "FLOWER_TULIP_PINK",
                    oxeye_daisy: "FLOWER_OXEYE_DAISY",
                    fern: "FERN",
                    sapling_oak: "SAPLING_OAK",
                    sapling_birch: "SAPLING_BIRCH",
                    sapling_spruce: "SAPLING_SPRUCE",
                    mushroom_red: "MUSHROOM_RED",
                    mushroom_brown: "MUSHROOM_BROWN",
                    deadbush: "DEADBUSH",
                    cactus: "CACTUS"
                };
                const pKey = plantKeyMap[content];
                const pId = pKey ? keyToId(pKey) : 0;
                if (pId > 0) potDrops.push({ blockId: pId, key: pKey, count: 1 });
            }
            return potDrops;
        }

        if (BLOCK_TYPES.FARMLAND && bid === BLOCK_TYPES.FARMLAND && BLOCK_TYPES.DIRT) {
            return [{ blockId: BLOCK_TYPES.DIRT, key: "DIRT", count: 1 }];
        }

        if (BLOCK_TYPES.WHEAT_CROPS && bid === BLOCK_TYPES.WHEAT_CROPS) {
            const age = hasBlockStateProp(bid, "age") ? (getBlockStateProp(bid, meta, "age") | 0) : 0;
            const out = [];
            if (age >= 7) {
                if (BLOCK_TYPES.WHEAT) out.push({ blockId: BLOCK_TYPES.WHEAT, key: "WHEAT", count: 1 });
                if (BLOCK_TYPES.WHEAT_SEEDS) {
                    // Java Edition 準拠: 完熟小麦は種を二項分布(n=3, p=0.57)で0〜3個ドロップ
                    let seeds = 0;
                    for (let k = 0; k < 3; k++) {
                        if (Math.random() < 0.57) seeds++;
                    }
                    if (seeds > 0) out.push({ blockId: BLOCK_TYPES.WHEAT_SEEDS, key: "WHEAT_SEEDS", count: seeds });
                }
            } else if (BLOCK_TYPES.WHEAT_SEEDS) {
                out.push({ blockId: BLOCK_TYPES.WHEAT_SEEDS, key: "WHEAT_SEEDS", count: 1 });
            }
            return out;
        }
        if (bid === BLOCK_TYPES.MUSHROOM_STEM) {
            return [];
        }
        if (bid === BLOCK_TYPES.MUSHROOM_BLOCK_RED || bid === BLOCK_TYPES.MUSHROOM_BLOCK_BROWN) {
            // Java Edition 準拠: UniformInt(-6, 2) を 0..2 にクランプ（7/9で0個、1/9で1個、1/9で2個）
            const count = Math.floor(Math.random() * 9) - 6;
            if (count <= 0) return [];
            const dropId = (bid === BLOCK_TYPES.MUSHROOM_BLOCK_RED)
                ? BLOCK_TYPES.MUSHROOM_RED
                : BLOCK_TYPES.MUSHROOM_BROWN;
            return [{ blockId: dropId, key: idToKey(dropId), count }];
        }
        if (BLOCK_TYPES.TRIPWIRE && bid === BLOCK_TYPES.TRIPWIRE && BLOCK_TYPES.STRING) {
            return [{ blockId: BLOCK_TYPES.STRING, key: "STRING", count: 1 }];
        }
        if (bid === BLOCK_TYPES.REDSTONE_REPEATER_ON) {
            const rep = BLOCK_TYPES.REDSTONE_REPEATER;
            return [{ blockId: rep, key: idToKey(rep), count: 1 }];
        }
        if (bid === BLOCK_TYPES.COAL_ORE && BLOCK_TYPES.COAL) {
            const coal = BLOCK_TYPES.COAL;
            return [{ blockId: coal, key: idToKey(coal), count: applyFortuneOreCount(1, fortune) }];
        }
        if (bid === BLOCK_TYPES.REDSTONE_ORE) {
            const dust = BLOCK_TYPES.REDSTONE_WIRE;
            const count = 4 + ((Math.random() * (2 + fortune)) | 0); // Java 1.10: 4..(5+fortune)
            return [{ blockId: dust, key: idToKey(dust), count }];
        }
        if (BLOCK_TYPES.DIAMOND_ORE && bid === BLOCK_TYPES.DIAMOND_ORE && BLOCK_TYPES.DIAMOND) {
            return [{ blockId: BLOCK_TYPES.DIAMOND, key: "DIAMOND", count: applyFortuneOreCount(1, fortune) }];
        }
        if (BLOCK_TYPES.EMERALD_ORE && bid === BLOCK_TYPES.EMERALD_ORE && BLOCK_TYPES.EMERALD) {
            return [{ blockId: BLOCK_TYPES.EMERALD, key: "EMERALD", count: applyFortuneOreCount(1, fortune) }];
        }
        if (BLOCK_TYPES.LAPIS_ORE && bid === BLOCK_TYPES.LAPIS_ORE && (BLOCK_TYPES.LAPIS_LAZULI || BLOCK_TYPES.BLUE_DYE)) {
            const dropId = BLOCK_TYPES.LAPIS_LAZULI || BLOCK_TYPES.BLUE_DYE;
            const dropKey = BLOCK_TYPES.LAPIS_LAZULI ? "LAPIS_LAZULI" : "BLUE_DYE";
            const baseCount = 4 + ((Math.random() * 6) | 0); // Java 1.10: 4..9 * fortune乗数
            return [{ blockId: dropId, key: dropKey, count: applyFortuneOreCount(baseCount, fortune) }];
        }
        if (BLOCK_TYPES.QUARTZ_ORE && bid === BLOCK_TYPES.QUARTZ_ORE && BLOCK_TYPES.QUARTZ) {
            return [{ blockId: BLOCK_TYPES.QUARTZ, key: "QUARTZ", count: applyFortuneOreCount(1, fortune) }];
        }
        if (BLOCK_TYPES.MELON_BLOCK && bid === BLOCK_TYPES.MELON_BLOCK && BLOCK_TYPES.MELON) {
            // Java Edition 1.10 BlockMelon 準拠: 3..7個 + 幸運(0..fortune)、上限9個
            const baseCount = 3 + ((Math.random() * 5) | 0);
            const bonus = fortune > 0 ? ((Math.random() * (fortune + 1)) | 0) : 0;
            return [{ blockId: BLOCK_TYPES.MELON, key: "MELON", count: Math.min(9, baseCount + bonus) }];
        }

        return [{ blockId: bid, key: idToKey(bid), count: 1 }];
    }

    /**
     * ブロック破壊時のドロップ一覧を同期解決する
     * @returns {Array<{ blockId: number, key: string, count: number }>}
     */
    function resolveBlockDrops(blockId, meta = 0, heldCfg = null, heldEnchantments = null) {
        const bid = blockId | 0;
        const cfg = getBlockConfiguration(bid);
        if (!cfg || bid === BLOCK_TYPES.SKY) return [];

        // ドア・2マス植物の上半分・ベッド頭側は JSON 有無に関わらず二重ドロップ防止
        if (hasBlockStateProp(bid, "half") && getBlockStateProp(bid, meta, "half") === "upper") {
            return [];
        }
        if (cfg.geometryType === "bed" && hasBlockStateProp(bid, "part")) {
            if (getBlockStateProp(bid, meta, "part") === "head") return [];
        }

        // ハサミでの葉・草・シダ・ツタ回収は JSON 定義より優先してドロップ
        if (heldCfg && heldCfg.isShears === true) {
            if (
                cfg.geometryType === "leaves" ||
                bid === BLOCK_TYPES.TALLGRASS ||
                (BLOCK_TYPES.FERN && bid === BLOCK_TYPES.FERN) ||
                bid === BLOCK_TYPES.DEADBUSH ||
                (BLOCK_TYPES.VINE && bid === BLOCK_TYPES.VINE)
            ) {
                return [{ blockId: bid, key: idToKey(bid), count: 1 }];
            }
            if (
                (BLOCK_TYPES.DOUBLE_TALLGRASS && bid === BLOCK_TYPES.DOUBLE_TALLGRASS) ||
                (BLOCK_TYPES.LARGE_FERN && bid === BLOCK_TYPES.LARGE_FERN)
            ) {
                const shearDropId = (bid === BLOCK_TYPES.LARGE_FERN && BLOCK_TYPES.FERN)
                    ? BLOCK_TYPES.FERN
                    : BLOCK_TYPES.TALLGRASS;
                return shearDropId ? [{ blockId: shearDropId, key: idToKey(shearDropId), count: 2 }] : [];
            }
        }

        // シルクタッチ／幸運が有効な場合はフォールバックのエンチャント分岐を優先適用
        const hasDropEnchant = (
            getEnchantmentLevel(heldEnchantments, "silk_touch") > 0 ||
            getEnchantmentLevel(heldEnchantments, "fortune") > 0
        );
        if (hasDropEnchant) {
            return resolveFallbackDrops(bid, meta, heldCfg, heldEnchantments);
        }

        const blockName = (cfg.name || "").toLowerCase();
        if (blockName && !tableCache.has(blockName)) {
            prefetchBlockLoot(bid);
        }

        const customJson = blockName ? tableCache.get(blockName) : null;
        if (customJson) {
            const drops = [];
            evaluateLootTableJson(customJson, drops);
            return drops.filter((d) => d && d.blockId > 0 && d.count > 0);
        }

        return resolveFallbackDrops(bid, meta, heldCfg, heldEnchantments);
    }

    /**
     * Java Edition 準拠のブロック破壊時ドロップ経験値 (XP) を返す
     */
    function resolveBlockXp(blockId) {
        const bid = blockId | 0;
        if (bid <= 0) return 0;
        if (BLOCK_TYPES.COAL_ORE && bid === BLOCK_TYPES.COAL_ORE) {
            return (Math.random() * 3) | 0; // 0〜2
        }
        if (BLOCK_TYPES.REDSTONE_ORE && bid === BLOCK_TYPES.REDSTONE_ORE) {
            return 1 + ((Math.random() * 5) | 0); // 1〜5
        }
        if (
            (BLOCK_TYPES.LAPIS_ORE && bid === BLOCK_TYPES.LAPIS_ORE) ||
            (BLOCK_TYPES.QUARTZ_ORE && bid === BLOCK_TYPES.QUARTZ_ORE)
        ) {
            return 2 + ((Math.random() * 4) | 0); // 2〜5
        }
        if (
            (BLOCK_TYPES.DIAMOND_ORE && bid === BLOCK_TYPES.DIAMOND_ORE) ||
            (BLOCK_TYPES.EMERALD_ORE && bid === BLOCK_TYPES.EMERALD_ORE)
        ) {
            return 3 + ((Math.random() * 5) | 0); // 3〜7
        }
        if (BLOCK_TYPES.MOB_SPAWNER && bid === BLOCK_TYPES.MOB_SPAWNER) {
            return 15 + ((Math.random() * 15) | 0) + ((Math.random() * 15) | 0); // 15〜43
        }
        return 0;
    }

    return {
        resolveItemNameToBlockId,
        prefetchBlockLoot,
        preloadManifest,
        resolveBlockDrops,
        resolveBlockXp
    };
}