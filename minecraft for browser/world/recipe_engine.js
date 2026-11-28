"use strict";

/* ======================================================
   【クラフトレシピエンジン】(world/recipe_engine.js)
   - Minecraft Java Edition crafting_shaped / crafting_shapeless 完全準拠
   - 2x2 / 3x3 グリッド両対応（任意位置シフト＋左右ミラー一致判定）
   - recipes/index.json があれば外部 JSON レシピも自動追加読込
   ====================================================== */

function stripNamespace(str) {
    if (typeof str !== "string") return "";
    const trimmed = str.trim().toLowerCase();
    const colon = trimmed.indexOf(":");
    return colon >= 0 ? trimmed.slice(colon + 1) : trimmed;
}

const BUILTIN_RECIPES = [
    // === 2x2 でもクラフト可能な基本レシピ ===
    {
        id: "oak_planks",
        type: "crafting_shapeless",
        ingredients: ["LOG_OAK"],
        result: { key: "PLANKS_OAK", count: 4 }
    },
    {
        id: "crafting_table",
        type: "crafting_shaped",
        pattern: ["PP", "PP"],
        key: { P: "PLANKS_OAK" },
        result: { key: "CRAFTING_TABLE", count: 1 }
    },
    {
        id: "sandstone",
        type: "crafting_shaped",
        pattern: ["SS", "SS"],
        key: { S: "SAND" },
        result: { key: "SANDSTONE", count: 1 }
    },
    {
        id: "torch",
        type: "crafting_shaped",
        pattern: ["C", "P"],
        key: { C: "COAL_ORE", P: "PLANKS_OAK" },
        result: { key: "TORCH", count: 4 }
    },
    {
        id: "redstone_torch",
        type: "crafting_shaped",
        pattern: ["R", "P"],
        key: { R: "REDSTONE_WIRE", P: "PLANKS_OAK" },
        result: { key: "REDSTONE_TORCH", count: 1 }
    },
    {
        id: "lever",
        type: "crafting_shaped",
        pattern: ["P", "C"],
        key: { P: "PLANKS_OAK", C: "COBBLE_STONE" },
        result: { key: "LEVER", count: 1 }
    },
    {
        id: "oak_button",
        type: "crafting_shapeless",
        ingredients: ["PLANKS_OAK"],
        result: { key: "OAK_BUTTON", count: 1 }
    },
    {
        id: "stone_button",
        type: "crafting_shapeless",
        ingredients: ["STONE"],
        result: { key: "STONE_BUTTON", count: 1 }
    },
    {
        id: "oak_pressure_plate",
        type: "crafting_shaped",
        pattern: ["PP"],
        key: { P: "PLANKS_OAK" },
        result: { key: "OAK_PRESSURE_PLATE", count: 1 }
    },
    {
        id: "stone_pressure_plate",
        type: "crafting_shaped",
        pattern: ["SS"],
        key: { S: "STONE" },
        result: { key: "STONE_PRESSURE_PLATE", count: 1 }
    },
    {
        id: "white_wool_carpet",
        type: "crafting_shaped",
        pattern: ["WW"],
        key: { W: "WHITE_WOOL" },
        result: { key: "WHITE_WOOL_CARPET", count: 3 }
    },
    {
        id: "redstone_from_block",
        type: "crafting_shapeless",
        ingredients: ["REDSTONE_BLOCK"],
        result: { key: "REDSTONE_WIRE", count: 9 }
    },
    {
        id: "sticky_piston",
        type: "crafting_shaped",
        pattern: ["L", "P"],
        key: { L: "LEAVES_OAK", P: "PISTON" },
        result: { key: "STICKY_PISTON", count: 1 }
    },
    {
        id: "mossy_cobblestone",
        type: "crafting_shapeless",
        ingredients: ["COBBLE_STONE", "TALLGRASS"],
        result: { key: "COBBLE_STONE_MOSSY", count: 1 }
    },

    // === 3x3 クラフトレシピ（建築・機能・レッドストーン） ===
    {
        id: "chest",
        type: "crafting_shaped",
        pattern: ["PPP", "P P", "PPP"],
        key: { P: "PLANKS_OAK" },
        result: { key: "CHEST", count: 1 }
    },
    {
        id: "furnace",
        type: "crafting_shaped",
        pattern: ["CCC", "C C", "CCC"],
        key: { C: "COBBLE_STONE" },
        result: { key: "FURNACE", count: 1 }
    },
    {
        id: "oak_door",
        type: "crafting_shaped",
        pattern: ["PP", "PP", "PP"],
        key: { P: "PLANKS_OAK" },
        result: { key: "OAK_DOOR", count: 3 }
    },
    {
        id: "oak_trapdoor",
        type: "crafting_shaped",
        pattern: ["PPP", "PPP"],
        key: { P: "PLANKS_OAK" },
        result: { key: "OAK_TRAPDOOR", count: 2 }
    },
    {
        id: "ladder",
        type: "crafting_shaped",
        pattern: ["P P", "PPP", "P P"],
        key: { P: "PLANKS_OAK" },
        result: { key: "LADDER", count: 3 }
    },
    {
        id: "planks_oak_fence",
        type: "crafting_shaped",
        pattern: ["PLP", "PLP"],
        key: { P: "PLANKS_OAK", L: "LOG_OAK" },
        result: { key: "PLANKS_OAK_FENCE", count: 3 }
    },
    {
        id: "glass_pane",
        type: "crafting_shaped",
        pattern: ["GGG", "GGG"],
        key: { G: "GLASS" },
        result: { key: "GLASS_PANE", count: 16 }
    },
    {
        id: "planks_oak_slab",
        type: "crafting_shaped",
        pattern: ["PPP"],
        key: { P: "PLANKS_OAK" },
        result: { key: "PLANKS_OAK_SLAB", count: 6 }
    },
    {
        id: "stone_slab",
        type: "crafting_shaped",
        pattern: ["SSS"],
        key: { S: "STONE" },
        result: { key: "STONE_SLAB", count: 6 }
    },
    {
        id: "cobblestone_slab",
        type: "crafting_shaped",
        pattern: ["CCC"],
        key: { C: "COBBLE_STONE" },
        result: { key: "COBBLESTONE_SLAB", count: 6 }
    },
    {
        id: "brick_slab",
        type: "crafting_shaped",
        pattern: ["BBB"],
        key: { B: "BRICK" },
        result: { key: "BRICK_SLAB", count: 6 }
    },
    {
        id: "smoothstone_slab",
        type: "crafting_shaped",
        pattern: ["SSS"],
        key: { S: "STONE_SLAB" },
        result: { key: "SMOOTHSTONE_SLAB", count: 6 }
    },
    {
        id: "planks_oak_stairs",
        type: "crafting_shaped",
        pattern: ["P  ", "PP ", "PPP"],
        key: { P: "PLANKS_OAK" },
        result: { key: "PLANKS_OAK_STAIRS", count: 4 }
    },
    {
        id: "stone_stairs",
        type: "crafting_shaped",
        pattern: ["S  ", "SS ", "SSS"],
        key: { S: "STONE" },
        result: { key: "STONE_STAIRS", count: 4 }
    },
    {
        id: "cobblestone_stairs",
        type: "crafting_shaped",
        pattern: ["C  ", "CC ", "CCC"],
        key: { C: "COBBLE_STONE" },
        result: { key: "COBBLESTONE_STAIRS", count: 4 }
    },
    {
        id: "redstone_block",
        type: "crafting_shaped",
        pattern: ["RRR", "RRR", "RRR"],
        key: { R: "REDSTONE_WIRE" },
        result: { key: "REDSTONE_BLOCK", count: 1 }
    },
    {
        id: "redstone_lamp",
        type: "crafting_shaped",
        pattern: [" R ", "RGR", " R "],
        key: { R: "REDSTONE_WIRE", G: "GLOWSTONE" },
        result: { key: "REDSTONE_LAMP", count: 1 }
    },
    {
        id: "redstone_repeater",
        type: "crafting_shaped",
        pattern: ["TRT", "SSS"],
        key: { T: "REDSTONE_TORCH", R: "REDSTONE_WIRE", S: "STONE" },
        result: { key: "REDSTONE_REPEATER", count: 1 }
    },
    {
        id: "redstone_comparator",
        type: "crafting_shaped",
        pattern: [" T ", "TQT", "SSS"],
        key: { T: "REDSTONE_TORCH", Q: "GLASS", S: "STONE" },
        result: { key: "REDSTONE_COMPARATOR", count: 1 }
    },
    {
        id: "piston",
        type: "crafting_shaped",
        pattern: ["PPP", "CIC", "CRC"],
        key: { P: "PLANKS_OAK", C: "COBBLE_STONE", I: "IRON_ORE", R: "REDSTONE_WIRE" },
        result: { key: "PISTON", count: 1 }
    }
];

export function createRecipeEngine(deps) {
    const {
        keyToId,
        idToKey,
        resolveItemNameToBlockId = null
    } = deps;

    const recipes = [];

    function normalizeKey(itemSpec) {
        if (!itemSpec) return null;
        if (typeof itemSpec === "string") {
            const directId = keyToId(itemSpec);
            if (directId > 0) return idToKey(directId);
            if (typeof resolveItemNameToBlockId === "function") {
                const resolved = resolveItemNameToBlockId(itemSpec);
                if (resolved > 0) return idToKey(resolved);
            }
            return null;
        }
        if (typeof itemSpec === "object") {
            return normalizeKey(itemSpec.key || itemSpec.item || itemSpec.tag || "");
        }
        return null;
    }

    function normalizeIngredientChoices(spec) {
        if (Array.isArray(spec)) {
            const list = spec.map(normalizeKey).filter(Boolean);
            return list.length > 0 ? list : null;
        }
        const single = normalizeKey(spec);
        return single ? [single] : null;
    }

    function registerRecipe(raw) {
        if (!raw || typeof raw !== "object") return false;
        const type = stripNamespace(raw.type || "");
        const resultSpec = raw.result || {};
        const resultKey = normalizeKey(resultSpec.key || resultSpec.item || "");
        const resultCount = Math.max(1, Math.min(64, (resultSpec.count | 0) || 1));
        if (!resultKey) return false;
        const resultBlockId = keyToId(resultKey);
        if (resultBlockId <= 0) return false;

        if (type === "crafting_shaped" && Array.isArray(raw.pattern) && raw.pattern.length > 0 && raw.key) {
            const height = raw.pattern.length;
            let width = 0;
            for (let y = 0; y < height; y++) {
                width = Math.max(width, String(raw.pattern[y] || "").length);
            }
            if (width <= 0 || height <= 0 || width > 3 || height > 3) return false;

            const cells = new Array(width * height).fill(null);
            for (let y = 0; y < height; y++) {
                const row = String(raw.pattern[y] || "");
                for (let x = 0; x < width; x++) {
                    const ch = row[x] || " ";
                    if (ch === " ") continue;
                    const choices = normalizeIngredientChoices(raw.key[ch]);
                    if (!choices) return false;
                    cells[y * width + x] = choices;
                }
            }

            recipes.push({
                id: raw.id || `shaped_${recipes.length}`,
                type: "crafting_shaped",
                width,
                height,
                cells,
                result: { blockId: resultBlockId, key: resultKey, count: resultCount }
            });
            return true;
        }

        if (type === "crafting_shapeless" && Array.isArray(raw.ingredients) && raw.ingredients.length > 0) {
            const ingredients = [];
            for (let i = 0; i < raw.ingredients.length; i++) {
                const choices = normalizeIngredientChoices(raw.ingredients[i]);
                if (!choices) return false;
                ingredients.push(choices);
            }
            recipes.push({
                id: raw.id || `shapeless_${recipes.length}`,
                type: "crafting_shapeless",
                width: ingredients.length <= 4 ? 2 : 3,
                height: ingredients.length <= 4 ? 2 : 3,
                ingredients,
                result: { blockId: resultBlockId, key: resultKey, count: resultCount }
            });
            return true;
        }

        return false;
    }

    // 標準ビルトインレシピを登録
    for (let i = 0; i < BUILTIN_RECIPES.length; i++) {
        registerRecipe(BUILTIN_RECIPES[i]);
    }

    function matchesShaped(recipe, gridKeys, gw, gh, minX, minY, boxW, boxH, mirror) {
        if (recipe.width !== boxW || recipe.height !== boxH) return false;
        for (let y = 0; y < boxH; y++) {
            for (let x = 0; x < boxW; x++) {
                const rx = mirror ? (boxW - 1 - x) : x;
                const need = recipe.cells[y * boxW + rx];
                const actual = gridKeys[(minY + y) * gw + (minX + x)] || null;
                if (!need) {
                    if (actual !== null) return false;
                } else {
                    if (!actual || !need.includes(actual)) return false;
                }
            }
        }
        return true;
    }

    function matchesShapeless(recipe, nonEmptyKeys) {
        if (recipe.ingredients.length !== nonEmptyKeys.length) return false;
        const used = new Uint8Array(nonEmptyKeys.length);

        const dfs = (ingIdx) => {
            if (ingIdx >= recipe.ingredients.length) return true;
            const choices = recipe.ingredients[ingIdx];
            for (let i = 0; i < nonEmptyKeys.length; i++) {
                if (used[i]) continue;
                if (choices.includes(nonEmptyKeys[i])) {
                    used[i] = 1;
                    if (dfs(ingIdx + 1)) return true;
                    used[i] = 0;
                }
            }
            return false;
        };

        return dfs(0);
    }

    /**
     * 指定グリッド（2x2 または 3x3 のキー配列）に一致するレシピを検索する
     */
    function matchGrid(gridKeys, gridWidth, gridHeight) {
        if (!Array.isArray(gridKeys)) return null;

        let minX = gridWidth, minY = gridHeight, maxX = -1, maxY = -1;
        const nonEmpty = [];

        for (let y = 0; y < gridHeight; y++) {
            for (let x = 0; x < gridWidth; x++) {
                const k = gridKeys[y * gridWidth + x] || null;
                if (k) {
                    nonEmpty.push(k);
                    if (x < minX) minX = x;
                    if (x > maxX) maxX = x;
                    if (y < minY) minY = y;
                    if (y > maxY) maxY = y;
                }
            }
        }

        if (nonEmpty.length === 0) return null;

        const boxW = maxX - minX + 1;
        const boxH = maxY - minY + 1;

        for (let i = 0; i < recipes.length; i++) {
            const r = recipes[i];
            if (r.type === "crafting_shaped") {
                if (
                    matchesShaped(r, gridKeys, gridWidth, gridHeight, minX, minY, boxW, boxH, false) ||
                    matchesShaped(r, gridKeys, gridWidth, gridHeight, minX, minY, boxW, boxH, true)
                ) {
                    return {
                        recipe: r,
                        blockId: r.result.blockId,
                        key: r.result.key,
                        count: r.result.count
                    };
                }
            } else if (r.type === "crafting_shapeless") {
                if (matchesShapeless(r, nonEmpty)) {
                    return {
                        recipe: r,
                        blockId: r.result.blockId,
                        key: r.result.key,
                        count: r.result.count
                    };
                }
            }
        }
        return null;
    }

    /**
     * recipes/index.json が置かれている場合、外部 JSON レシピを追加ロード
     */
    async function loadExternalRecipes(manifestPath = "recipes/index.json", basePath = "recipes") {
        try {
            const res = await fetch(manifestPath, { cache: "no-cache" });
            if (!res.ok) return 0;
            const list = await res.json();
            if (!Array.isArray(list)) return 0;

            let loaded = 0;
            await Promise.all(list.map(async (file) => {
                const fName = String(file || "").endsWith(".json") ? String(file) : `${file}.json`;
                try {
                    const r = await fetch(`${basePath}/${fName}`, { cache: "no-cache" });
                    if (r.ok) {
                        const json = await r.json();
                        if (registerRecipe(json)) loaded++;
                    }
                } catch (_) { }
            }));
            return loaded;
        } catch (_) {
            return 0;
        }
    }

    return {
        registerRecipe,
        matchGrid,
        loadExternalRecipes,
        listRecipes: () => recipes
    };
}