"use strict";

/* ======================================================
   【データ駆動 クラフト＆精錬レシピエンジン】(world/recipe_engine.js)
   - Minecraft Java Edition crafting_shaped / crafting_shapeless / smelting 完全準拠
   - レシピ定義は recipes/recipes.json（および recipes/index.json 個別JSON）へ完全分離
   - 2x2 / 3x3 グリッド両対応（任意位置シフト＋左右ミラー一致判定）
   ====================================================== */

function stripNamespace(str) {
    if (typeof str !== "string") return "";
    const trimmed = str.trim().toLowerCase();
    const colon = trimmed.indexOf(":");
    return colon >= 0 ? trimmed.slice(colon + 1) : trimmed;
}

const TOOL_SHAPES = [
    { suffix: "PICKAXE", pattern: ["MMM", " S ", " S "] },
    { suffix: "AXE", pattern: ["MM", "MS", " S"] },
    { suffix: "SHOVEL", pattern: ["M", "S", "S"] },
    { suffix: "SWORD", pattern: ["M", "M", "S"] },
    { suffix: "HOE", pattern: ["MM", " S", " S"] }
];

export function createRecipeEngine(deps) {
    const {
        keyToId,
        idToKey,
        resolveItemNameToBlockId = null
    } = deps;

    const recipes = [];
    const recipeIds = new Set();
    const smeltingMap = new Map(); // Map<inputKey, { id, inputKey, resultKey, resultBlockId, experience, cookingTime }>
    const fuelBurnTicks = new Map(); // Map<fuelKey, ticks>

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

    function registerSmeltingRecipe(raw) {
        if (!raw || typeof raw !== "object") return false;
        const inputChoices = normalizeIngredientChoices(raw.ingredient);
        const resultKey = normalizeKey(typeof raw.result === "string" ? raw.result : (raw.result?.key || raw.result?.item || ""));
        if (!inputChoices || !resultKey) return false;
        const resultBlockId = keyToId(resultKey);
        if (resultBlockId <= 0) return false;

        const cookingTime = Math.max(20, (raw.cookingtime ?? raw.cookingTime ?? 200) | 0);
        const experience = Number(raw.experience) || 0;

        for (let i = 0; i < inputChoices.length; i++) {
            const inKey = inputChoices[i];
            smeltingMap.set(inKey, {
                id: raw.id || `smelt_${inKey.toLowerCase()}`,
                inputKey: inKey,
                resultKey,
                resultBlockId,
                experience,
                cookingTime
            });
        }
        return true;
    }

    function registerFuel(keySpec, burnTicks) {
        const key = normalizeKey(keySpec);
        const ticks = burnTicks | 0;
        if (!key || ticks <= 0) return false;
        fuelBurnTicks.set(key, ticks);
        return true;
    }

    function registerRecipe(raw) {
        if (!raw || typeof raw !== "object") return false;
        const type = stripNamespace(raw.type || "");
        if (type === "smelting") {
            return registerSmeltingRecipe(raw);
        }

        const resultSpec = raw.result || {};
        const resultKey = normalizeKey(typeof resultSpec === "string" ? resultSpec : (resultSpec.key || resultSpec.item || ""));
        const resultCount = Math.max(1, Math.min(64, (resultSpec.count | 0) || 1));
        if (!resultKey) return false;
        const resultBlockId = keyToId(resultKey);
        if (resultBlockId <= 0) return false;

        const recId = raw.id || `${type}_${recipes.length}`;
        if (recipeIds.has(recId)) return false;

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

            recipeIds.add(recId);
            recipes.push({
                id: recId,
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
            recipeIds.add(recId);
            recipes.push({
                id: recId,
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

    function registerToolSet(spec) {
        if (!spec || !spec.prefix || !spec.material) return 0;
        let count = 0;
        const idPrefix = String(spec.id || spec.prefix).toLowerCase();
        for (let i = 0; i < TOOL_SHAPES.length; i++) {
            const shape = TOOL_SHAPES[i];
            const ok = registerRecipe({
                id: `${idPrefix}_${shape.suffix.toLowerCase()}`,
                type: "crafting_shaped",
                pattern: shape.pattern,
                key: { M: spec.material, S: "STICK" },
                result: { key: `${spec.prefix}_${shape.suffix}`, count: 1 }
            });
            if (ok) count++;
        }
        return count;
    }

    function registerRecipeBundle(bundle) {
        if (!bundle || typeof bundle !== "object") return 0;
        let loaded = 0;
        if (Array.isArray(bundle.crafting)) {
            for (let i = 0; i < bundle.crafting.length; i++) {
                if (registerRecipe(bundle.crafting[i])) loaded++;
            }
        }
        if (Array.isArray(bundle.toolSets)) {
            for (let i = 0; i < bundle.toolSets.length; i++) {
                loaded += registerToolSet(bundle.toolSets[i]);
            }
        }
        if (Array.isArray(bundle.smelting)) {
            for (let i = 0; i < bundle.smelting.length; i++) {
                if (registerSmeltingRecipe(bundle.smelting[i])) loaded++;
            }
        }
        if (bundle.fuels && typeof bundle.fuels === "object") {
            for (const [k, ticks] of Object.entries(bundle.fuels)) {
                registerFuel(k, ticks);
            }
        }
        return loaded;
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

    function matchSmelting(inputKey) {
        const key = normalizeKey(inputKey);
        return key ? (smeltingMap.get(key) || null) : null;
    }

    function getFuelBurnTicks(fuelKey) {
        const key = normalizeKey(fuelKey);
        return key ? (fuelBurnTicks.get(key) || 0) : 0;
    }

    /**
      * recipes/recipes.json（統合データ）をロードする
      * ※ externalFiles 配列が定義されている場合のみ追加 JSON を読み込み、不要な index.json の 404 を防止
      */
    async function loadExternalRecipes(basePath = "recipes") {
        let loaded = 0;
        try {
            const bundleRes = await fetch(`${basePath}/recipes.json`, { cache: "no-cache" });
            if (!bundleRes.ok) return 0;
            const bundleJson = await bundleRes.json();
            loaded += registerRecipeBundle(bundleJson);

            if (Array.isArray(bundleJson.externalFiles) && bundleJson.externalFiles.length > 0) {
                await Promise.all(bundleJson.externalFiles.map(async (file) => {
                    const fName = String(file || "").endsWith(".json") ? String(file) : `${file}.json`;
                    try {
                        const r = await fetch(`${basePath}/${fName}`, { cache: "no-cache" });
                        if (r.ok) {
                            const json = await r.json();
                            if (registerRecipe(json)) loaded++;
                        }
                    } catch (_) { }
                }));
            }
        } catch (_) { }
        return loaded;
    }

    return {
        registerRecipe,
        registerSmeltingRecipe,
        registerFuel,
        registerRecipeBundle,
        matchGrid,
        matchSmelting,
        getFuelBurnTicks,
        loadExternalRecipes,
        listRecipes: () => recipes,
        listSmeltingRecipes: () => Array.from(smeltingMap.values())
    };
}