"use strict";
import { defineBlocks } from '../registry.js';

/* ======================================================
   【サバイバル用素材・ツール定義】(blocks/definitions/tools.js)
   - Minecraft Java Edition Tiers.java 完全準拠:
     * WOOD   : level=0, speed=2.0, attackBonus=0
     * STONE  : level=1, speed=4.0, attackBonus=1
     * IRON   : level=2, speed=6.0, attackBonus=2
     * DIAMOND: level=3, speed=8.0, attackBonus=3
     * GOLD   : level=0, speed=12.0, attackBonus=0
   - textures/items/*.png を直接参照
   ====================================================== */

const TIER_SPECS = {
    wood: {
        prefix: "WOODEN",
        filePrefix: "wood",
        toolTier: 0,
        durability: 59,
        speed: 2.0,
        damage: { sword: 4, axe: 7, pickaxe: 2, shovel: 2.5, hoe: 1 }
    },
    stone: {
        prefix: "STONE",
        filePrefix: "stone",
        toolTier: 1,
        durability: 131,
        speed: 4.0,
        damage: { sword: 5, axe: 9, pickaxe: 3, shovel: 3.5, hoe: 1 }
    },
    iron: {
        prefix: "IRON",
        filePrefix: "iron",
        toolTier: 2,
        durability: 250,
        speed: 6.0,
        damage: { sword: 6, axe: 9, pickaxe: 4, shovel: 4.5, hoe: 1 }
    },
    gold: {
        prefix: "GOLDEN",
        filePrefix: "gold",
        toolTier: 0,
        durability: 32,
        speed: 12.0,
        damage: { sword: 4, axe: 7, pickaxe: 2, shovel: 2.5, hoe: 1 }
    },
    diamond: {
        prefix: "DIAMOND",
        filePrefix: "diamond",
        toolTier: 3,
        durability: 1561,
        speed: 8.0,
        damage: { sword: 7, axe: 9, pickaxe: 5, shovel: 5.5, hoe: 1 }
    }
};

function makeMaterialItem(name, texturePath, extra = null) {
    return {
        name,
        creativeTab: "tools",
        isItemOnly: true,
        maxStackSize: 64,
        geometryType: "none",
        collision: false,
        transparent: true,
        previewType: "2D",
        itemIcon: texturePath,
        textures: {},
        ...extra
    };
}

function makeFoodItem(name, texturePath, nutrition, saturationMod, extra = null) {
    return {
        name,
        creativeTab: "tools",
        isItemOnly: true,
        isFood: true,
        foodNutrition: nutrition,
        foodSaturation: nutrition * saturationMod * 2.0, // Java Edition FoodData#eat 準拠
        eatDuration: 1.6,                                // 32 ticks @ 20TPS
        maxStackSize: 64,
        geometryType: "none",
        collision: false,
        transparent: true,
        previewType: "2D",
        itemIcon: texturePath,
        textures: {},
        ...extra
    };
}

function makeToolItem(tierKey, toolType) {
    const spec = TIER_SPECS[tierKey];
    const name = `${spec.prefix.toLowerCase()}_${toolType}`;
    return {
        name,
        creativeTab: "tools",
        isItemOnly: true,
        isTool: true,
        isHandheld: true,
        toolType,
        toolTier: spec.toolTier,
        maxDurability: spec.durability,
        miningSpeed: toolType === "sword" ? 1.5 : spec.speed,
        attackDamage: spec.damage[toolType] ?? 1,
        maxStackSize: 1,
        geometryType: "none",
        collision: false,
        transparent: true,
        previewType: "2D",
        itemIcon: `textures/items/${spec.filePrefix}_${toolType}.png`,
        textures: {}
    };
}

const TOOL_AND_MATERIAL_DEFS = {
    STICK: makeMaterialItem("stick", "textures/items/stick.png", { isHandheld: true }),
    COAL: makeMaterialItem("coal", "textures/items/coal.png"),
    CHARCOAL: makeMaterialItem("charcoal", "textures/items/charcoal.png"),
    IRON_INGOT: makeMaterialItem("iron_ingot", "textures/items/iron_ingot.png"),
    GOLD_INGOT: makeMaterialItem("gold_ingot", "textures/items/gold_ingot.png"),
    DIAMOND: makeMaterialItem("diamond", "textures/items/diamond.png"),
    ARROW: makeMaterialItem("arrow", "textures/items/arrow.png"),
    BOW: {
        name: "bow",
        creativeTab: "tools",
        isItemOnly: true,
        isTool: true,
        isHandheld: true,
        isBow: true,
        toolType: "bow",
        maxDurability: 384,
        maxStackSize: 1,
        geometryType: "none",
        collision: false,
        transparent: true,
        previewType: "2D",
        itemIcon: "textures/items/bow_standby.png",
        pullTextures: [
            "textures/items/bow_pulling_0.png",
            "textures/items/bow_pulling_1.png",
            "textures/items/bow_pulling_2.png"
        ],
        textures: {}
    },
    // --- モブ・採掘ドロップ素材 ---
    STRING: makeMaterialItem("string", "textures/items/string.png"),
    FEATHER: makeMaterialItem("feather", "textures/items/feather.png"),
    FLINT: makeMaterialItem("flint", "textures/items/flint.png"),
    BONE: makeMaterialItem("bone", "textures/items/bone.png", { isHandheld: true }),
    BONE_MEAL: makeMaterialItem("bone_meal", "textures/items/dye_powder_white.png", { isBoneMeal: true }),
    GUNPOWDER: makeMaterialItem("gunpowder", "textures/items/gunpowder.png"),
    SLIME_BALL: makeMaterialItem("slime_ball", "textures/items/slimeball.png"),
    BOWL: makeMaterialItem("bowl", "textures/items/bowl.png"),
    SUGAR: makeMaterialItem("sugar", "textures/items/sugar.png"),
    PAPER: makeMaterialItem("paper", "textures/items/paper.png"),
    BOOK: makeMaterialItem("book", "textures/items/book_normal.png"),
    // --- Java Edition / Beta 1.8 準拠 食料 (nutrition, saturationModifier) ---
    APPLE: makeFoodItem("apple", "textures/items/apple.png", 4, 0.3),
    GOLDEN_APPLE: makeFoodItem("golden_apple", "textures/items/apple_golden.png", 4, 1.2, {
        alwaysEdible: true,
        isGoldenApple: true
    }),
    MUSHROOM_STEW: makeFoodItem("mushroom_stew", "textures/items/mushroom_stew.png", 6, 0.6, {
        maxStackSize: 1,
        returnItemKey: "BOWL"
    }),
    PORKCHOP: makeFoodItem("porkchop", "textures/items/porkchop_raw.png", 3, 0.3),
    COOKED_PORKCHOP: makeFoodItem("cooked_porkchop", "textures/items/porkchop_cooked.png", 8, 0.8),
    BEEF: makeFoodItem("beef", "textures/items/beef_raw.png", 3, 0.3),
    COOKED_BEEF: makeFoodItem("cooked_beef", "textures/items/beef_cooked.png", 8, 0.8),
    RAW_CHICKEN: makeFoodItem("chicken", "textures/items/chicken_raw.png", 2, 0.3, { hungerEffectChance: 0.3 }),
    COOKED_CHICKEN: makeFoodItem("cooked_chicken", "textures/items/chicken_cooked.png", 6, 0.6),
    ROTTEN_FLESH: makeFoodItem("rotten_flesh", "textures/items/rotten_flesh.png", 4, 0.1, { hungerEffectChance: 0.8 }),
    SHEARS: {
        name: "shears",
        creativeTab: "tools",
        isItemOnly: true,
        isTool: true,
        isHandheld: true,
        isShears: true,
        toolType: "shears",
        toolTier: 0,
        maxDurability: 238,
        miningSpeed: 5.0,
        attackDamage: 1,
        maxStackSize: 1,
        geometryType: "none",
        collision: false,
        transparent: true,
        previewType: "2D",
        itemIcon: "textures/items/shears.png",
        textures: {}
    }
};

for (const tierKey of ["wood", "stone", "iron", "gold", "diamond"]) {
    const prefix = TIER_SPECS[tierKey].prefix;
    for (const toolType of ["pickaxe", "axe", "shovel", "sword", "hoe"]) {
        TOOL_AND_MATERIAL_DEFS[`${prefix}_${toolType.toUpperCase()}`] = makeToolItem(tierKey, toolType);
    }
}

// 16色染料アイテム (DyeColor 0..15 / 羊の右クリック染色・羊毛染色クラフト対応)
const DYE_SPECS = [
    [0, "WHITE_DYE", "white_dye", "dye_powder_white_new.png"],
    [1, "ORANGE_DYE", "orange_dye", "dye_powder_orange.png"],
    [2, "MAGENTA_DYE", "magenta_dye", "dye_powder_magenta.png"],
    [3, "LIGHT_BLUE_DYE", "light_blue_dye", "dye_powder_light_blue.png"],
    [4, "YELLOW_DYE", "yellow_dye", "dye_powder_yellow.png"],
    [5, "LIME_DYE", "lime_dye", "dye_powder_lime.png"],
    [6, "PINK_DYE", "pink_dye", "dye_powder_pink.png"],
    [7, "GRAY_DYE", "gray_dye", "dye_powder_gray.png"],
    [8, "LIGHT_GRAY_DYE", "light_gray_dye", "dye_powder_silver.png"],
    [9, "CYAN_DYE", "cyan_dye", "dye_powder_cyan.png"],
    [10, "PURPLE_DYE", "purple_dye", "dye_powder_purple.png"],
    [11, "BLUE_DYE", "blue_dye", "dye_powder_blue_new.png"],
    [12, "BROWN_DYE", "brown_dye", "dye_powder_brown_new.png"],
    [13, "GREEN_DYE", "green_dye", "dye_powder_green.png"],
    [14, "RED_DYE", "red_dye", "dye_powder_red.png"],
    [15, "BLACK_DYE", "black_dye", "dye_powder_black_new.png"]
];

for (let i = 0; i < DYE_SPECS.length; i++) {
    const [dyeColor, key, name, texFile] = DYE_SPECS[i];
    TOOL_AND_MATERIAL_DEFS[key] = makeMaterialItem(name, `textures/items/${texFile}`, {
        isDye: true,
        dyeColor
    });
}

TOOL_AND_MATERIAL_DEFS.FLINT_AND_STEEL = {
    name: "flint_and_steel",
    creativeTab: "tools",
    isItemOnly: true,
    isTool: true,
    isHandheld: true,
    isFlintAndSteel: true,
    maxDurability: 64,
    maxStackSize: 1,
    geometryType: "none",
    collision: false,
    transparent: true,
    previewType: "2D",
    itemIcon: "textures/items/flint_and_steel.png",
    textures: {}
};

TOOL_AND_MATERIAL_DEFS.BUCKET = makeMaterialItem("bucket", "textures/items/bucket_empty.png", {
    isBucket: true,
    bucketFluid: null,
    maxStackSize: 16
});

TOOL_AND_MATERIAL_DEFS.WATER_BUCKET = makeMaterialItem("water_bucket", "textures/items/bucket_water.png", {
    isBucket: true,
    bucketFluid: "WATER",
    maxStackSize: 1
});

TOOL_AND_MATERIAL_DEFS.LAVA_BUCKET = makeMaterialItem("lava_bucket", "textures/items/bucket_lava.png", {
    isBucket: true,
    bucketFluid: "LAVA",
    maxStackSize: 1
});

// --- 防具素材 & Java Edition ArmorMaterials.java 完全準拠 16種防具 ---
TOOL_AND_MATERIAL_DEFS.LEATHER = makeMaterialItem("leather", "textures/items/leather.png");

// armorSlot: 0=頭(helmet), 1=胴(chestplate), 2=脚(leggings), 3=足(boots)
const ARMOR_TIER_SPECS = [
    {
        prefix: "LEATHER",
        filePrefix: "leather",
        toughness: 0.0,
        durability: [55, 80, 75, 65],
        defense: [1, 3, 2, 1],
        iconColor: 0xA06540, // Java Edition デフォルト革色
        iconFiles: [
            "textures/items/leather_helmet.tga",
            "textures/items/leather_chestplate.png",
            "textures/items/leather_leggings.tga",
            "textures/items/leather_boots.tga"
        ]
    },
    {
        prefix: "IRON",
        filePrefix: "iron",
        toughness: 0.0,
        durability: [165, 240, 225, 195],
        defense: [2, 6, 5, 2]
    },
    {
        prefix: "GOLDEN",
        filePrefix: "gold",
        toughness: 0.0,
        durability: [77, 112, 105, 91],
        defense: [2, 5, 3, 1]
    },
    {
        prefix: "DIAMOND",
        filePrefix: "diamond",
        toughness: 2.0,
        durability: [363, 528, 495, 429],
        defense: [3, 8, 6, 3]
    }
];

const ARMOR_SLOT_NAMES = ["helmet", "chestplate", "leggings", "boots"];

for (let t = 0; t < ARMOR_TIER_SPECS.length; t++) {
    const tier = ARMOR_TIER_SPECS[t];
    for (let s = 0; s < 4; s++) {
        const piece = ARMOR_SLOT_NAMES[s];
        const key = `${tier.prefix}_${piece.toUpperCase()}`;
        const name = `${tier.prefix.toLowerCase()}_${piece}`;
        const texPath = tier.iconFiles ? tier.iconFiles[s] : `textures/items/${tier.filePrefix}_${piece}.png`;
        const itemIcon = (tier.iconColor !== undefined)
            ? { texture: texPath, color: tier.iconColor }
            : texPath;

        TOOL_AND_MATERIAL_DEFS[key] = {
            name,
            creativeTab: "tools",
            isItemOnly: true,
            isArmor: true,
            armorSlot: s,
            armorDefense: tier.defense[s],
            armorToughness: tier.toughness,
            maxDurability: tier.durability[s],
            maxStackSize: 1,
            geometryType: "none",
            collision: false,
            transparent: true,
            previewType: "2D",
            itemIcon,
            textures: {}
        };
    }
}

defineBlocks(TOOL_AND_MATERIAL_DEFS);