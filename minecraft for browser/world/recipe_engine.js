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

    const _shapelessUsed = new Uint8Array(9);

    function matchesShapeless(recipe, nonEmptyKeys) {
        const len = nonEmptyKeys.length;
        if (recipe.ingredients.length !== len || len > _shapelessUsed.length) return false;
        _shapelessUsed.fill(0, 0, len);

        const dfs = (ingIdx) => {
            if (ingIdx >= recipe.ingredients.length) return true;
            const choices = recipe.ingredients[ingIdx];
            for (let i = 0; i < len; i++) {
                if (_shapelessUsed[i]) continue;
                if (choices.includes(nonEmptyKeys[i])) {
                    _shapelessUsed[i] = 1;
                    if (dfs(ingIdx + 1)) return true;
                    _shapelessUsed[i] = 0;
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
      * 弓・矢・羊毛クラフト＆生肉精錬の Java Edition 準拠ビルトイン補完
      * （recipes/recipes.json 側に同名レシピや同一入力の精錬定義がある場合はそちらを優先）
      */
    function registerBuiltinSurvivalRecipes() {
        let added = 0;

        // 1. 弓 (3x3: 棒×3 + 糸×3 / 左右反転配置も matchGrid で自動対応)
        if (registerRecipe({
            id: "builtin_bow",
            type: "crafting_shaped",
            pattern: [" ST", "S T", " ST"],
            key: { S: "STICK", T: "STRING" },
            result: { key: "BOW", count: 1 }
        })) added++;

        // 2. 矢 ×4 (3x3: 火打石 + 棒 + 羽)
        if (registerRecipe({
            id: "builtin_arrow",
            type: "crafting_shaped",
            pattern: ["F", "S", "E"],
            key: { F: "FLINT", S: "STICK", E: "FEATHER" },
            result: { key: "ARROW", count: 4 }
        })) added++;

        // 3. 白色の羊毛 (2x2: 糸×4)
        if (registerRecipe({
            id: "builtin_wool_from_string",
            type: "crafting_shaped",
            pattern: ["SS", "SS"],
            key: { S: "STRING" },
            result: { key: "WHITE_WOOL", count: 1 }
        })) added++;

        // 3.5. ハサミ (2x2: 鉄インゴット×2 斜め配置)
        if (registerRecipe({
            id: "builtin_shears",
            type: "crafting_shaped",
            pattern: [" I", "I "],
            key: { I: "IRON_INGOT" },
            result: { key: "SHEARS", count: 1 }
        })) added++;

        // 3.6. 釣り竿 (3x3: 棒×3 + 糸×2 / 左右反転自動対応)
        if (registerRecipe({
            id: "builtin_fishing_rod",
            type: "crafting_shaped",
            pattern: ["  S", " ST", "S T"],
            key: { S: "STICK", T: "STRING" },
            result: { key: "FISHING_ROD", count: 1 }
        })) added++;

        // 3.7. ボート3種 (板材×5 U字配置 / 最新Java版準拠 ＆ 燃料400 ticks)
        const boatSpecs = [
            ["oak", "PLANKS_OAK", "OAK_BOAT"],
            ["birch", "PLANKS_BIRCH", "BIRCH_BOAT"],
            ["spruce", "PLANKS_SPRUCE", "SPRUCE_BOAT"]
        ];
        for (let i = 0; i < boatSpecs.length; i++) {
            const [wood, plankKey, boatKey] = boatSpecs[i];
            if (registerRecipe({
                id: `builtin_${wood}_boat`,
                type: "crafting_shaped",
                pattern: ["P P", "PPP"],
                key: { P: plankKey },
                result: { key: boatKey, count: 1 }
            })) added++;
            if (!fuelBurnTicks.has(boatKey)) {
                registerFuel(boatKey, 400);
            }
        }

        // 4. 生肉・生魚 → 焼き肉・焼き魚のかまど精錬 (200 ticks = 10秒, exp 0.35)
        const meatSmelts = [
            { id: "builtin_smelt_porkchop", ingredient: "PORKCHOP", result: "COOKED_PORKCHOP" },
            { id: "builtin_smelt_beef", ingredient: "BEEF", result: "COOKED_BEEF" },
            { id: "builtin_smelt_chicken", ingredient: "RAW_CHICKEN", result: "COOKED_CHICKEN" },
            { id: "builtin_smelt_fish", ingredient: "RAW_FISH", result: "COOKED_FISH" },
            { id: "builtin_smelt_salmon", ingredient: "RAW_SALMON", result: "COOKED_SALMON" }
        ];
        for (let i = 0; i < meatSmelts.length; i++) {
            const m = meatSmelts[i];
            if (!smeltingMap.has(m.ingredient)) {
                if (registerSmeltingRecipe({
                    id: m.id,
                    ingredient: m.ingredient,
                    result: m.result,
                    experience: 0.35,
                    cookingTime: 200
                })) added++;
            }
        }

        // 5. 弓・釣り竿の燃料登録 (Java Edition 準拠: 300 ticks = 1.5個分)
        if (!fuelBurnTicks.has("BOW")) {
            registerFuel("BOW", 300);
        }
        if (!fuelBurnTicks.has("FISHING_ROD")) {
            registerFuel("FISHING_ROD", 300);
        }

        // 6. 染料生成（花・骨・サボテン精錬・ラピス精錬）＆ 混色レシピ
        const dyeCraftRecipes = [
            { id: "builtin_dye_yellow_from_flower", ingredients: ["FLOWER"], result: { key: "YELLOW_DYE", count: 1 } },
            { id: "builtin_dye_red_from_rose", ingredients: ["FLOWER_ROSE"], result: { key: "RED_DYE", count: 1 } },
            { id: "builtin_dye_light_blue_from_orchid", ingredients: ["FLOWER_BLUE_ORCHID"], result: { key: "LIGHT_BLUE_DYE", count: 1 } },
            { id: "builtin_dye_magenta_from_allium", ingredients: ["FLOWER_ALLIUM"], result: { key: "MAGENTA_DYE", count: 1 } },
            { id: "builtin_dye_light_gray_from_houstonia", ingredients: ["FLOWER_HOUSTONIA"], result: { key: "LIGHT_GRAY_DYE", count: 1 } },
            { id: "builtin_dye_red_from_tulip_red", ingredients: ["FLOWER_TULIP_RED"], result: { key: "RED_DYE", count: 1 } },
            { id: "builtin_dye_orange_from_tulip_orange", ingredients: ["FLOWER_TULIP_ORANGE"], result: { key: "ORANGE_DYE", count: 1 } },
            { id: "builtin_dye_light_gray_from_tulip_white", ingredients: ["FLOWER_TULIP_WHITE"], result: { key: "LIGHT_GRAY_DYE", count: 1 } },
            { id: "builtin_dye_pink_from_tulip_pink", ingredients: ["FLOWER_TULIP_PINK"], result: { key: "PINK_DYE", count: 1 } },
            { id: "builtin_dye_light_gray_from_oxeye_daisy", ingredients: ["FLOWER_OXEYE_DAISY"], result: { key: "LIGHT_GRAY_DYE", count: 1 } },
            { id: "builtin_dye_red_from_rose_bush", ingredients: ["ROSE_BUSH"], result: { key: "RED_DYE", count: 2 } },
            { id: "builtin_dye_pink_from_peony", ingredients: ["PEONY"], result: { key: "PINK_DYE", count: 2 } },
            { id: "builtin_bone_meal_from_bone", ingredients: ["BONE"], result: { key: "BONE_MEAL", count: 3 } },
            { id: "builtin_dye_white_from_bone_meal", ingredients: ["BONE_MEAL"], result: { key: "WHITE_DYE", count: 1 } },
            { id: "builtin_dye_blue_from_lapis", ingredients: ["LAPIS_LAZULI"], result: { key: "BLUE_DYE", count: 1 } },
            { id: "builtin_dye_orange", ingredients: ["RED_DYE", "YELLOW_DYE"], result: { key: "ORANGE_DYE", count: 2 } },
            { id: "builtin_dye_pink", ingredients: ["RED_DYE", "WHITE_DYE"], result: { key: "PINK_DYE", count: 2 } },
            { id: "builtin_dye_lime", ingredients: ["GREEN_DYE", "WHITE_DYE"], result: { key: "LIME_DYE", count: 2 } },
            { id: "builtin_dye_light_blue", ingredients: ["BLUE_DYE", "WHITE_DYE"], result: { key: "LIGHT_BLUE_DYE", count: 2 } },
            { id: "builtin_dye_cyan", ingredients: ["BLUE_DYE", "GREEN_DYE"], result: { key: "CYAN_DYE", count: 2 } },
            { id: "builtin_dye_purple", ingredients: ["BLUE_DYE", "RED_DYE"], result: { key: "PURPLE_DYE", count: 2 } },
            { id: "builtin_dye_magenta", ingredients: ["PURPLE_DYE", "PINK_DYE"], result: { key: "MAGENTA_DYE", count: 2 } },
            { id: "builtin_dye_gray", ingredients: ["BLACK_DYE", "WHITE_DYE"], result: { key: "GRAY_DYE", count: 2 } },
            { id: "builtin_dye_light_gray", ingredients: ["GRAY_DYE", "WHITE_DYE"], result: { key: "LIGHT_GRAY_DYE", count: 2 } }
        ];
        for (let i = 0; i < dyeCraftRecipes.length; i++) {
            const d = dyeCraftRecipes[i];
            if (registerRecipe({
                id: d.id,
                type: "crafting_shapeless",
                ingredients: d.ingredients,
                result: d.result
            })) added++;
        }

        // サボテン精錬 -> 緑の染料 / ラピス鉱石精錬 -> 青の染料
        if (!smeltingMap.has("CACTUS")) {
            if (registerSmeltingRecipe({
                id: "builtin_smelt_cactus_green",
                ingredient: "CACTUS",
                result: "GREEN_DYE",
                experience: 1.0,
                cookingTime: 200
            })) added++;
        }
        if (!smeltingMap.has("LAPIS_ORE")) {
            if (registerSmeltingRecipe({
                id: "builtin_smelt_lapis_blue",
                ingredient: "LAPIS_ORE",
                result: "LAPIS_LAZULI",
                experience: 0.2,
                cookingTime: 200
            })) added++;
        }

        // 7. 16色羊毛・カーペット・テラコッタ・色付きガラス・色付き板ガラス一括登録
        const woolColors = [
            "WHITE", "ORANGE", "MAGENTA", "LIGHT_BLUE",
            "YELLOW", "LIME", "PINK", "GRAY",
            "LIGHT_GRAY", "CYAN", "PURPLE", "BLUE",
            "BROWN", "GREEN", "RED", "BLACK"
        ];
        const allWoolKeys = woolColors.map((c) => `${c}_WOOL`);
        const allCarpetKeys = woolColors.map((c) => `${c}_WOOL_CARPET`);
        for (let i = 0; i < woolColors.length; i++) {
            const c = woolColors[i];
            const lower = c.toLowerCase();
            const targetWool = `${c}_WOOL`;
            const targetCarpet = `${c}_WOOL_CARPET`;
            const targetTerracotta = `${c}_TERRACOTTA`;
            const targetGlass = `${c}_STAINED_GLASS`;
            const targetGlassPane = `${c}_STAINED_GLASS_PANE`;

            // Java 1.10 準拠: 白は骨粉、青はラピスラズリも直接染色素材として受理
            const dyeSpec = (c === "WHITE")
                ? ["WHITE_DYE", "BONE_MEAL"]
                : (c === "BLUE" ? ["BLUE_DYE", "LAPIS_LAZULI"] : `${c}_DYE`);

            const sourceWools = allWoolKeys.filter((wk) => wk !== targetWool);
            if (registerRecipe({
                id: `builtin_dye_wool_${lower}`,
                type: "crafting_shapeless",
                ingredients: [sourceWools, dyeSpec],
                result: { key: targetWool, count: 1 }
            })) added++;

            // 8. 16色カーペット作成 (2x2対応: 同色羊毛×2 -> カーペット×3)
            const hasShapedCarpet = recipes.some(
                (r) => r.type === "crafting_shaped" && r.result.key === targetCarpet
            );
            if (!hasShapedCarpet) {
                if (registerRecipe({
                    id: `builtin_carpet_${lower}`,
                    type: "crafting_shaped",
                    pattern: ["WW"],
                    key: { W: targetWool },
                    result: { key: targetCarpet, count: 3 }
                })) added++;
            }

            // 9. 16色カーペット染色 (任意色カーペット + 染料 -> 対象色カーペット×1)
            const sourceCarpets = allCarpetKeys.filter((ck) => ck !== targetCarpet);
            if (registerRecipe({
                id: `builtin_dye_carpet_${lower}`,
                type: "crafting_shapeless",
                ingredients: [sourceCarpets, dyeSpec],
                result: { key: targetCarpet, count: 1 }
            })) added++;

            // 9.5. 16色テラコッタ染色 (無染色テラコッタ×8 + 染料×1 -> 対象色テラコッタ×8)
            if (registerRecipe({
                id: `builtin_dye_terracotta_${lower}`,
                type: "crafting_shaped",
                pattern: ["TTT", "TDT", "TTT"],
                key: { T: "TERRACOTTA", D: dyeSpec },
                result: { key: targetTerracotta, count: 8 }
            })) added++;

            // 9.6. 16色色付きガラス染色 (ガラス×8 + 染料×1 -> 対象色ガラス×8)
            if (registerRecipe({
                id: `builtin_dye_stained_glass_${lower}`,
                type: "crafting_shaped",
                pattern: ["GGG", "GDG", "GGG"],
                key: { G: "GLASS", D: dyeSpec },
                result: { key: targetGlass, count: 8 }
            })) added++;

            // 9.7. 16色色付き板ガラス (同色色付きガラス×6 -> 対象色板ガラス×16)
            if (registerRecipe({
                id: `builtin_stained_glass_pane_${lower}`,
                type: "crafting_shaped",
                pattern: ["GGG", "GGG"],
                key: { G: targetGlass },
                result: { key: targetGlassPane, count: 16 }
            })) added++;

            // 10. 羊毛(100 ticks)＆カーペット(67 ticks)燃料 (Java Edition 準拠)
            if (!fuelBurnTicks.has(targetWool)) {
                registerFuel(targetWool, 100);
            }
            if (!fuelBurnTicks.has(targetCarpet)) {
                registerFuel(targetCarpet, 67);
            }
        }

        // 11. 赤色ベッド (Beta 1.8 基準: 任意の16色羊毛×3 + 任意の板材×3 -> RED_BED ×1)
        if (registerRecipe({
            id: "builtin_red_bed",
            type: "crafting_shaped",
            pattern: ["WWW", "PPP"],
            key: {
                W: allWoolKeys,
                P: ["PLANKS_OAK", "PLANKS_BIRCH", "PLANKS_SPRUCE"]
            },
            result: { key: "RED_BED", count: 1 }
        })) added++;

        // 12. バケツ (鉄インゴット×3)
        if (registerRecipe({
            id: "builtin_bucket",
            type: "crafting_shaped",
            pattern: ["I I", " I "],
            key: { I: "IRON_INGOT" },
            result: { key: "BUCKET", count: 1 }
        })) added++;

        // 13. 火打石と打ち金 (不定形: 鉄インゴット + 火打石)
        if (registerRecipe({
            id: "builtin_flint_and_steel",
            type: "crafting_shapeless",
            ingredients: ["IRON_INGOT", "FLINT"],
            result: { key: "FLINT_AND_STEEL", count: 1 }
        })) added++;

        // 14. TNT (火薬×5 + 砂×4)
        if (registerRecipe({
            id: "builtin_tnt",
            type: "crafting_shaped",
            pattern: ["GSG", "SGS", "GSG"],
            key: { G: "GUNPOWDER", S: "SAND" },
            result: { key: "TNT", count: 1 }
        })) added++;

        // 15. 溶岩バケツの燃料登録 (Java Edition 準拠: 20,000 ticks = 100個分)
        if (!fuelBurnTicks.has("LAVA_BUCKET")) {
            registerFuel("LAVA_BUCKET", 20000);
        }

        // 16. パン (小麦×3 横一列 -> パン×1)
        if (registerRecipe({
            id: "builtin_bread",
            type: "crafting_shaped",
            pattern: ["WWW"],
            key: { W: "WHEAT" },
            result: { key: "BREAD", count: 1 }
        })) added++;

        // 16.5. 雪の層 (雪ブロック×3 横一列 -> 雪の層×6 / Java Edition 準拠) ＆ 雪玉2x2 -> 雪ブロック
        if (registerRecipe({
            id: "builtin_snow_layer",
            type: "crafting_shaped",
            pattern: ["SSS"],
            key: { S: "SNOW" },
            result: { key: "SNOW_LAYER", count: 6 }
        })) added++;
        if (registerRecipe({
            id: "builtin_snow_block_from_snowball",
            type: "crafting_shaped",
            pattern: ["SS", "SS"],
            key: { S: "SNOWBALL" },
            result: { key: "SNOW", count: 1 }
        })) added++;

        // 16.6. 磨かれた花崗岩・閃緑岩・安山岩 (2x2 -> ×4) ＆ 石種合成レシピ (Java Edition 1.8〜1.12.2 準拠)
        const polishedStoneRecipes = [
            { id: "builtin_polished_granite", raw: "GRANITE", polished: "POLISHED_GRANITE" },
            { id: "builtin_polished_diorite", raw: "DIORITE", polished: "POLISHED_DIORITE" },
            { id: "builtin_polished_andesite", raw: "ANDESITE", polished: "POLISHED_ANDESITE" }
        ];
        for (let i = 0; i < polishedStoneRecipes.length; i++) {
            const st = polishedStoneRecipes[i];
            if (registerRecipe({
                id: st.id,
                type: "crafting_shaped",
                pattern: ["SS", "SS"],
                key: { S: st.raw },
                result: { key: st.polished, count: 4 }
            })) added++;
        }
        if (registerRecipe({
            id: "builtin_andesite_from_diorite",
            type: "crafting_shapeless",
            ingredients: ["DIORITE", "COBBLE_STONE"],
            result: { key: "ANDESITE", count: 2 }
        })) added++;
        if (registerRecipe({
            id: "builtin_diorite_from_quartz",
            type: "crafting_shaped",
            pattern: ["CQ", "QC"],
            key: { C: "COBBLE_STONE", Q: "QUARTZ" },
            result: { key: "DIORITE", count: 2 }
        })) added++;
        if (registerRecipe({
            id: "builtin_granite_from_diorite",
            type: "crafting_shapeless",
            ingredients: ["DIORITE", "QUARTZ"],
            result: { key: "GRANITE", count: 1 }
        })) added++;

        // 17. Java Edition 準拠 防具16種（革・鉄・金・ダイヤ × 頭・胴・脚・足）
        const armorTiers = [
            { prefix: "LEATHER", material: "LEATHER" },
            { prefix: "IRON", material: "IRON_INGOT" },
            { prefix: "GOLDEN", material: "GOLD_INGOT" },
            { prefix: "DIAMOND", material: "DIAMOND" }
        ];
        const armorShapes = [
            { suffix: "HELMET", pattern: ["MMM", "M M"] },
            { suffix: "CHESTPLATE", pattern: ["M M", "MMM", "MMM"] },
            { suffix: "LEGGINGS", pattern: ["MMM", "M M", "M M"] },
            { suffix: "BOOTS", pattern: ["M M", "M M"] }
        ];
        for (let t = 0; t < armorTiers.length; t++) {
            const tier = armorTiers[t];
            for (let s = 0; s < armorShapes.length; s++) {
                const shape = armorShapes[s];
                if (registerRecipe({
                    id: `builtin_${tier.prefix.toLowerCase()}_${shape.suffix.toLowerCase()}`,
                    type: "crafting_shaped",
                    pattern: shape.pattern,
                    key: { M: tier.material },
                    result: { key: `${tier.prefix}_${shape.suffix}`, count: 1 }
                })) added++;
            }
        }

        // 18. 松（Spruce）木材関連クラフト＆精錬＆燃料レシピ（Java Edition 準拠）
        const spruceCraftRecipes = [
            {
                id: "builtin_planks_spruce",
                type: "crafting_shapeless",
                ingredients: ["LOG_SPRUCE"],
                result: { key: "PLANKS_SPRUCE", count: 4 }
            },
            {
                id: "builtin_planks_spruce_stairs",
                type: "crafting_shaped",
                pattern: ["P  ", "PP ", "PPP"],
                key: { P: "PLANKS_SPRUCE" },
                result: { key: "PLANKS_SPRUCE_STAIRS", count: 4 }
            },
            {
                id: "builtin_planks_spruce_slab",
                type: "crafting_shaped",
                pattern: ["PPP"],
                key: { P: "PLANKS_SPRUCE" },
                result: { key: "PLANKS_SPRUCE_SLAB", count: 6 }
            },
            {
                id: "builtin_planks_spruce_fence",
                type: "crafting_shaped",
                pattern: ["PSP", "PSP"],
                key: { P: "PLANKS_SPRUCE", S: "STICK" },
                result: { key: "PLANKS_SPRUCE_FENCE", count: 3 }
            },
            ...(!recipeIds.has("stick") ? [{
                id: "builtin_stick_from_spruce",
                type: "crafting_shaped",
                pattern: ["P", "P"],
                key: { P: ["PLANKS_OAK", "PLANKS_BIRCH", "PLANKS_SPRUCE"] },
                result: { key: "STICK", count: 4 }
            }] : []),
            ...(!recipeIds.has("crafting_table") ? [{
                id: "builtin_crafting_table_spruce",
                type: "crafting_shaped",
                pattern: ["PP", "PP"],
                key: { P: ["PLANKS_OAK", "PLANKS_BIRCH", "PLANKS_SPRUCE"] },
                result: { key: "CRAFTING_TABLE", count: 1 }
            }] : []),
            ...(!recipeIds.has("chest") ? [{
                id: "builtin_chest_spruce",
                type: "crafting_shaped",
                pattern: ["PPP", "P P", "PPP"],
                key: { P: ["PLANKS_OAK", "PLANKS_BIRCH", "PLANKS_SPRUCE"] },
                result: { key: "CHEST", count: 1 }
            }] : [])
        ];
        for (let i = 0; i < spruceCraftRecipes.length; i++) {
            if (registerRecipe(spruceCraftRecipes[i])) added++;
        }
        if (!recipeIds.has("wooden_pickaxe")) {
            added += registerToolSet({
                id: "builtin_wood_spruce",
                prefix: "WOODEN",
                material: ["PLANKS_OAK", "PLANKS_BIRCH", "PLANKS_SPRUCE"]
            });
        }

        if (!smeltingMap.has("LOG_SPRUCE")) {
            if (registerSmeltingRecipe({
                id: "builtin_smelt_spruce_charcoal",
                ingredient: "LOG_SPRUCE",
                result: "CHARCOAL",
                experience: 0.15,
                cookingTime: 200
            })) added++;
        }
        const spruceFuels = [
            ["LOG_SPRUCE", 300],
            ["PLANKS_SPRUCE", 300],
            ["PLANKS_SPRUCE_STAIRS", 300],
            ["PLANKS_SPRUCE_FENCE", 300],
            ["PLANKS_SPRUCE_SLAB", 150],
            ["SAPLING_SPRUCE", 100]
        ];
        for (let i = 0; i < spruceFuels.length; i++) {
            if (!fuelBurnTicks.has(spruceFuels[i][0])) {
                registerFuel(spruceFuels[i][0], spruceFuels[i][1]);
            }
        }

        // 18.5. 紙・本（recipes.json に未登録の場合のみ Java Edition 準拠で自動補完）
        if (!recipes.some((r) => r.result.key === "PAPER")) {
            if (registerRecipe({
                id: "builtin_paper",
                type: "crafting_shaped",
                pattern: ["RRR"],
                key: { R: "SUGAR_CANE" },
                result: { key: "PAPER", count: 3 }
            })) added++;
        }
        if (!recipes.some((r) => r.result.key === "BOOK")) {
            if (registerRecipe({
                id: "builtin_book",
                type: "crafting_shapeless",
                ingredients: ["PAPER", "PAPER", "PAPER", "LEATHER"],
                result: { key: "BOOK", count: 1 }
            })) added++;
        }

        // 19. エンチャント台・ジュークボックス・石レンガ・フラワーポット（Java Edition 準拠）
        const extraBlockRecipes = [
            {
                id: "builtin_enchanting_table",
                type: "crafting_shaped",
                pattern: [" B ", "DOD", "OOO"],
                key: { B: "BOOK", D: "DIAMOND", O: "OBSIDIAN" },
                result: { key: "ENCHANTING_TABLE", count: 1 }
            },
            {
                id: "builtin_anvil",
                type: "crafting_shaped",
                pattern: ["BBB", " I ", "III"],
                key: { B: "IRON_BLOCK", I: "IRON_INGOT" },
                result: { key: "ANVIL", count: 1 }
            },
            {
                id: "builtin_jukebox",
                type: "crafting_shaped",
                pattern: ["PPP", "PDP", "PPP"],
                key: { P: ["PLANKS_OAK", "PLANKS_BIRCH", "PLANKS_SPRUCE"], D: "DIAMOND" },
                result: { key: "JUKEBOX", count: 1 }
            },
            {
                id: "builtin_stone_bricks",
                type: "crafting_shaped",
                pattern: ["SS", "SS"],
                key: { S: "STONE" },
                result: { key: "STONE_BRICKS", count: 4 }
            },
            {
                id: "builtin_mossy_stone_bricks",
                type: "crafting_shapeless",
                ingredients: ["STONE_BRICKS", "VINE"],
                result: { key: "MOSSY_STONE_BRICKS", count: 1 }
            },
            {
                id: "builtin_flower_pot",
                type: "crafting_shaped",
                pattern: ["B B", " B "],
                key: { B: ["BRICK_ITEM", "BRICK"] },
                result: { key: "FLOWER_POT", count: 1 }
            },
            {
                id: "builtin_tripwire_hook",
                type: "crafting_shaped",
                pattern: ["I", "S", "P"],
                key: { I: "IRON_INGOT", S: "STICK", P: ["PLANKS_OAK", "PLANKS_BIRCH", "PLANKS_SPRUCE"] },
                result: { key: "TRIPWIRE_HOOK", count: 2 }
            },
            ...(!recipeIds.has("cauldron") ? [{
                id: "builtin_cauldron",
                type: "crafting_shaped",
                pattern: ["I I", "I I", "III"],
                key: { I: "IRON_INGOT" },
                result: { key: "CAULDRON", count: 1 }
            }] : [])
        ];
        for (let i = 0; i < extraBlockRecipes.length; i++) {
            if (registerRecipe(extraBlockRecipes[i])) added++;
        }
        if (!smeltingMap.has("STONE_BRICKS")) {
            if (registerSmeltingRecipe({
                id: "builtin_smelt_cracked_stone_bricks",
                ingredient: "STONE_BRICKS",
                result: "CRACKED_STONE_BRICKS",
                experience: 0.1,
                cookingTime: 200
            })) added++;
        }

        return added;
    }

    /**
      * recipes/recipes.json（統合データ）をロードする
      * ※ externalFiles 配列が定義されている場合のみ追加 JSON を読み込み、不要な index.json の 404 を防止
      */
    async function loadExternalRecipes(basePath = "recipes") {
        let loaded = 0;
        try {
            const bundleRes = await fetch(`${basePath}/recipes.json`, { cache: "no-cache" });
            if (bundleRes.ok) {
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
            }
        } catch (_) { }
        loaded += registerBuiltinSurvivalRecipes();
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