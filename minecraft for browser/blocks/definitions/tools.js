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
    }
};

for (const tierKey of ["wood", "stone", "iron", "gold", "diamond"]) {
    const prefix = TIER_SPECS[tierKey].prefix;
    for (const toolType of ["pickaxe", "axe", "shovel", "sword", "hoe"]) {
        TOOL_AND_MATERIAL_DEFS[`${prefix}_${toolType.toUpperCase()}`] = makeToolItem(tierKey, toolType);
    }
}

defineBlocks(TOOL_AND_MATERIAL_DEFS);