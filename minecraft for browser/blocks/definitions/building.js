"use strict";
import {
    getBlockStateProp,
    setBlockStateProp,
    getRawBlockId,
    getRawLocalState,
    packRawBlock
} from '../../blockstate.js';
import { getCustomCollision, getFenceCollisionBoxes, getPaneCollisionBoxes } from '../collision.js';
import { BLOCK_TYPES, defineBlocks, getBlockConfiguration, idToKey, keyToId, registerPlacementRule } from '../registry.js';
import {
    COLOR_SPECS_16,
    FACING_4,
    DIR4_DX,
    DIR4_DZ,
    getHorizontalFacingIdx,
    isUpperHalfClick
} from './shared.js';
import { clearConnectedNetherPortal, activateOrClearEndPortal } from '../../world/portal_system.js';

const cube = (name, texture, extra = null) => ({
    name,
    textures: { all: texture },
    ...extra
});

const oreBlock = (name, texture) => cube(name, texture, { hardness: 3.0 });

const mineralBlock = (name, texture, fallbackTexture, hardness, minToolTier) =>
    cube(name, texture, {
        hardness,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier,
        fallbackTexture
    });

const carpetBlock = (name, texture) => ({
    name,
    hardness: 0.1,
    textures: { all: texture },
    geometryType: "carpet",
    transparent: true,
    lightOpacity: 0,
    customCollision: () => getCustomCollision("carpet"),
    Gamma: 0.8,
    cullAdjacentFaces: false,
    screenFill: false,
    selectionSize: { x: 1, y: 0.0625, z: 1 },
    selectionOffset: { x: 0.5, y: 0.03125, z: 0.5 }
});

const fenceBlock = (name, texture) => ({
    name,
    textures: { all: texture },
    geometryType: "fence",
    transparent: true,
    lightOpacity: 0,
    customCollision: (meta) => getFenceCollisionBoxes(meta),
    cullAdjacentFaces: false,
    screenFill: false,
    hardness: 2.0
});

const STAIRS_SHAPES = ['straight', 'inner_left', 'inner_right', 'outer_left', 'outer_right'];

registerPlacementRule("stairs", (cfg, camDir, rawNormal, intersectPoint) => {
    let meta = setBlockStateProp(cfg.id, 0, "facing", FACING_4[getHorizontalFacingIdx(camDir)]);
    meta = setBlockStateProp(cfg.id, meta, "half", isUpperHalfClick(rawNormal, intersectPoint) ? "top" : "bottom");
    return setBlockStateProp(cfg.id, meta, "shape", "straight");
});

function readNeighborStairs(getRaw, wx, wy, wz) {
    const raw = getRaw(wx, wy, wz);
    if (raw <= 0) return null;
    const nId = getRawBlockId(raw);
    const nCfg = getBlockConfiguration(nId);
    if (!nCfg || nCfg.isStairs !== true) return null;
    const nMeta = getRawLocalState(raw);
    return {
        facingIdx: FACING_4.indexOf(getBlockStateProp(nId, nMeta, "facing")),
        half: getBlockStateProp(nId, nMeta, "half")
    };
}

// Java Edition StairBlock#getStairsShape 準拠
function computeStairsShape(x, y, z, facingIdx, half, getRaw) {
    const oppIdx = (facingIdx + 2) & 3;
    const leftIdx = (facingIdx + 3) & 3;

    const canTakeShape = (sideDirIdx) => {
        const s = readNeighborStairs(getRaw, x + DIR4_DX[sideDirIdx], y, z + DIR4_DZ[sideDirIdx]);
        return !s || s.facingIdx !== facingIdx || s.half !== half;
    };

    const front = readNeighborStairs(getRaw, x + DIR4_DX[facingIdx], y, z + DIR4_DZ[facingIdx]);
    if (front && front.half === half && front.facingIdx >= 0 && front.facingIdx !== facingIdx && front.facingIdx !== oppIdx) {
        if (canTakeShape((front.facingIdx + 2) & 3)) {
            return (front.facingIdx === leftIdx) ? "outer_left" : "outer_right";
        }
    }

    const back = readNeighborStairs(getRaw, x + DIR4_DX[oppIdx], y, z + DIR4_DZ[oppIdx]);
    if (back && back.half === half && back.facingIdx >= 0 && back.facingIdx !== facingIdx && back.facingIdx !== oppIdx) {
        if (canTakeShape(back.facingIdx)) {
            return (back.facingIdx === leftIdx) ? "inner_left" : "inner_right";
        }
    }

    return "straight";
}

const stairs = (name, texture, options = {}) => ({
    name,
    blockstateFolder: "stairs",
    blockstateFile: name,
    fallbackTexture: texture,
    isStairs: true,
    properties: {
        facing: FACING_4,
        half: ['bottom', 'top'],
        shape: STAIRS_SHAPES
    },
    placementRule: "stairs",
    collision: true,
    transparent: true,
    lightOpacity: 0,
    cullAdjacentFaces: false,
    screenFill: false,
    hardness: 2.0,
    onPlace: ({ x, y, z, blockId, state, getRaw }) => {
        const facingIdx = FACING_4.indexOf(getBlockStateProp(blockId, state, "facing"));
        if (facingIdx < 0) return state;
        const shape = computeStairsShape(x, y, z, facingIdx, getBlockStateProp(blockId, state, "half"), getRaw);
        return setBlockStateProp(blockId, state, "shape", shape);
    },
    onNeighborChange: ({ x, y, z, blockId, state, getRaw }) => {
        const facingIdx = FACING_4.indexOf(getBlockStateProp(blockId, state, "facing"));
        if (facingIdx < 0) return null;
        const nextShape = computeStairsShape(x, y, z, facingIdx, getBlockStateProp(blockId, state, "half"), getRaw);
        return getBlockStateProp(blockId, state, "shape") !== nextShape
            ? setBlockStateProp(blockId, state, "shape", nextShape)
            : null;
    },
    ...options
});

const slab = (name, textures, options = {}) => ({
    name,
    blockstateFolder: "halfblock",
    blockstateFile: name,
    fallbackTexture: typeof textures === "string"
        ? textures
        : (textures.top || textures.side || textures.all || "textures/blocks/stone.png"),
    isSlab: true,
    properties: { type: ['bottom', 'top', 'double'] },
    placementRule: "slab",
    collision: true,
    transparent: true,
    lightOpacity: 0,
    cullAdjacentFaces: false,
    screenFill: false,
    hardness: 1.5,
    ...options
});

defineBlocks({
    STONE: cube("stone", "textures/blocks/stone.png", { hardness: 1.5 }),
    COBBLE_STONE: cube("cobblestone", "textures/blocks/cobblestone.png", { hardness: 2.0 }),
    COBBLE_STONE_MOSSY: cube("cobblestone_mossy", "textures/blocks/cobblestone_mossy.png", { hardness: 2.0 }),
    COAL_ORE: oreBlock("coal_ore", "textures/blocks/coal_ore.png"),
    IRON_ORE: oreBlock("iron_ore", "textures/blocks/iron_ore.png"),
    GOLD_ORE: oreBlock("gold_ore", "textures/blocks/gold_ore.png"),
    REDSTONE_ORE: oreBlock("redstone_ore", "textures/blocks/redstone_ore.png"),
    LAPIS_ORE: oreBlock("lapis_ore", "textures/blocks/lapis_ore.png"),
    EMERALD_ORE: oreBlock("emerald_ore", "textures/blocks/emerald_ore.png"),
    PLANKS_OAK: cube("planks_oak", "textures/blocks/planks_oak.png", { hardness: 2.0 }),
    PLANKS_BIRCH: cube("planks_birch", "textures/blocks/planks_birch.png", { hardness: 2.0 }),
    PLANKS_SPRUCE: cube("planks_spruce", "textures/blocks/planks_spruce.png", { hardness: 2.0 }),
    BRICK: cube("brick", "textures/blocks/brick.png", { hardness: 2.0 }),
    BEDROCK: cube("bedrock", "textures/blocks/bedrock.png", { hardness: -1, pistonPushReaction: "block" }),
    GLOWSTONE: cube("glowstone", "textures/blocks/glowstone.png", {
        lightLevel: 15,
        hardness: 0.3,
        transparent: true,
        lightOpacity: 15,
        screenFill: false,
        redstoneConductive: false
    }),
    GLASS: cube("glass", "textures/blocks/glass.png", {
        hardness: 0.3,
        transparent: true,
        lightOpacity: 0,
        screenFill: false
    }),

    STONE_STAIRS: stairs("stone_stairs", "textures/blocks/stone.png"),
    COBBLESTONE_STAIRS: stairs("cobblestone_stairs", "textures/blocks/cobblestone.png"),
    PLANKS_OAK_STAIRS: stairs("planks_oak_stairs", "textures/blocks/planks_oak.png"),
    PLANKS_BIRCH_STAIRS: stairs("planks_birch_stairs", "textures/blocks/planks_birch.png"),
    PLANKS_SPRUCE_STAIRS: stairs("planks_spruce_stairs", "textures/blocks/planks_spruce.png"),

    STONE_SLAB: slab("stone_slab", "textures/blocks/stone.png"),
    COBBLESTONE_SLAB: slab("cobblestone_slab", "textures/blocks/cobblestone.png"),
    SMOOTHSTONE_SLAB: slab("smoothstone_slab", {
        top: "textures/blocks/stone_slab_top.png",
        bottom: "textures/blocks/stone_slab_top.png",
        side: "textures/blocks/stone_slab_side.png"
    }),
    BRICK_SLAB: slab("brick_slab", "textures/blocks/brick.png"),
    PLANKS_OAK_SLAB: slab("planks_oak_slab", "textures/blocks/planks_oak.png"),
    PLANKS_BIRCH_SLAB: slab("planks_birch_slab", "textures/blocks/planks_birch.png"),
    PLANKS_SPRUCE_SLAB: slab("planks_spruce_slab", "textures/blocks/planks_spruce.png"),

    LADDER: {
        name: "ladder",
        hardness: 0.4,
        textures: { all: "textures/blocks/ladder.png" },
        geometryType: "ladder",
        transparent: true,
        collision: true,
        isLadder: true,
        cullAdjacentFaces: false,
        screenFill: false,
        previewType: "2D",
        lightOpacity: 0,
        customCollision: () => getCustomCollision("ladder"),
        selectionSize: { x: 1, y: 1, z: 0.125 },
        selectionOffset: { x: 0.5, y: 0.5, z: 0.0625 }
    },

    PLANKS_OAK_FENCE: fenceBlock("planks_oak_fence", "textures/blocks/planks_oak.png"),
    PLANKS_BIRCH_FENCE: fenceBlock("planks_birch_fence", "textures/blocks/planks_birch.png"),
    PLANKS_SPRUCE_FENCE: fenceBlock("planks_spruce_fence", "textures/blocks/planks_spruce.png"),

    GLASS_PANE: {
        name: "glass_pane",
        textures: {
            top: "textures/blocks/glass_pane_top.png",
            bottom: "textures/blocks/glass_pane_top.png",
            side: "textures/blocks/glass.png"
        },
        geometryType: "pane",
        transparent: true,
        lightOpacity: 0,
        customCollision: (meta) => getPaneCollisionBoxes(meta),
        cullAdjacentFaces: false,
        screenFill: false,
        previewType: "2D",
        hardness: 0.3
    },

    TORCH: {
        name: "torch",
        redstoneConductive: false,
        properties: { mount: ['floor', 'east', 'west', 'south', 'north'] },
        placementRule: "mount_floor_or_wall",
        supportRule: "mount_opaque",
        shapeMode: "propRaw:mount",
        selectionPreset: "torch",
        geometryType: "torch",
        alphaCutout: true,
        textures: { all: "textures/blocks/torch_on.png" },
        lightLevel: 14,
        collision: false,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        previewType: "2D",
        hardness: 0.0
    }
});

// 16色羊毛＆カーペット一括量産（shared.js の COLOR_SPECS_16 へ統一）
const WOOL_AND_CARPET_DEFS = {};
for (let i = 0; i < COLOR_SPECS_16.length; i++) {
    const [, keyPrefix, namePrefix, texColor] = COLOR_SPECS_16[i];
    const woolKey = `${keyPrefix}_WOOL`;
    const woolName = `${namePrefix}_wool`;
    const texPath = `textures/blocks/wool_colored_${texColor}.png`;
    WOOL_AND_CARPET_DEFS[woolKey] = cube(woolName, texPath, { hardness: 0.8 });
    WOOL_AND_CARPET_DEFS[`${woolKey}_CARPET`] = carpetBlock(`${woolName}_carpet`, texPath);
}
defineBlocks(WOOL_AND_CARPET_DEFS);

defineBlocks({
    TNT: {
        name: "tnt",
        creativeTab: "redstone",
        hardness: 0.0,
        blastResistance: 0.0,
        redstoneDevice: true,
        redstoneRole: "tnt",
        redstoneConductive: false,
        textures: {
            top: "textures/blocks/tnt_top.png",
            bottom: "textures/blocks/tnt_bottom.png",
            side: "textures/blocks/tnt_side.png"
        }
    },
    IRON_BLOCK: mineralBlock("iron_block", "textures/blocks/iron_block.png", "textures/blocks/iron_ore.png", 5.0, 1),
    GOLD_BLOCK: mineralBlock("gold_block", "textures/blocks/gold_block.png", "textures/blocks/gold_ore.png", 3.0, 2),
    DIAMOND_BLOCK: mineralBlock("diamond_block", "textures/blocks/diamond_block.png", "textures/blocks/diamond_ore.png", 5.0, 2),
    LAPIS_BLOCK: mineralBlock("lapis_block", "textures/blocks/lapis_block.png", "textures/blocks/lapis_ore.png", 3.0, 1),
    COAL_BLOCK: mineralBlock("coal_block", "textures/blocks/coal_block.png", "textures/blocks/coal_ore.png", 5.0, 0),
    EMERALD_BLOCK: mineralBlock("emerald_block", "textures/blocks/emerald_block.png", "textures/blocks/emerald_ore.png", 5.0, 2),
    MOB_SPAWNER: {
        name: "mob_spawner",
        creativeTab: "functional",
        blockEntityType: "minecraft:mob_spawner",
        hardness: 5.0,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        noDrop: true,
        transparent: true,
        alphaCutout: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        textures: { all: "textures/blocks/mob_spawner.png" },
        fallbackTexture: "textures/blocks/cobblestone_mossy.png"
    },
    BOOKSHELF: {
        name: "bookshelf",
        creativeTab: "functional",
        hardness: 1.5,
        harvestTool: "axe",
        requiresTool: false,
        minToolTier: 0,
        textures: {
            top: "textures/blocks/planks_oak.png",
            bottom: "textures/blocks/planks_oak.png",
            side: "textures/blocks/bookshelf.png"
        },
        fallbackTexture: "textures/blocks/planks_oak.png"
    },
    SLIME_BLOCK: {
        name: "slime_block",
        creativeTab: "redstone",
        hardness: 0.0,
        slipperiness: 0.8,
        isSlimeBlock: true,
        isStickyBlock: true,
        stickyGroup: "slime",
        geometryType: "slime_block",
        redstoneConductive: true,
        supportProfile: "full",
        textures: { all: "textures/blocks/slime.png" },
        fallbackTexture: "textures/blocks/wool_colored_lime.png",
        transparent: true,
        isTranslucent: true,
        opacity: 1.0,
        lightOpacity: 1,
        cullAdjacentFaces: true,
        screenFill: false
    }
});

// 4方向向き配置ルール（エンドポータルフレーム等用）
registerPlacementRule("horizontal_facing_opposite", (cfg, camDir) => {
    const facingIdx = (getHorizontalFacingIdx(camDir) + 2) & 3;
    return setBlockStateProp(cfg.id, 0, "facing", FACING_4[facingIdx]);
});

// 金床の配置ルール（Java Edition 1.10 BlockAnvil 準拠: 視線の90度回転で横長に設置）
registerPlacementRule("anvil", (cfg, camDir) => {
    const facingIdx = (getHorizontalFacingIdx(camDir) + 1) & 3;
    let meta = setBlockStateProp(cfg.id, 0, "facing", FACING_4[facingIdx]);
    return setBlockStateProp(cfg.id, meta, "damage", "intact");
});

// フラワーポットに植えられる植物一覧（インデックス 0..18 が geometry_builders.js と完全一致）
export const FLOWER_POT_ENTRIES = Object.freeze([
    { state: "empty", key: null, texture: "textures/blocks/flower_pot.png" },
    { state: "flower", key: "FLOWER", texture: "textures/blocks/flower.png" },
    { state: "flower_rose", key: "FLOWER_ROSE", texture: "textures/blocks/flower_rose.png" },
    { state: "blue_orchid", key: "FLOWER_BLUE_ORCHID", texture: "textures/blocks/flower_blue_orchid.png" },
    { state: "allium", key: "FLOWER_ALLIUM", texture: "textures/blocks/flower_allium.png" },
    { state: "houstonia", key: "FLOWER_HOUSTONIA", texture: "textures/blocks/flower_houstonia.png" },
    { state: "tulip_red", key: "FLOWER_TULIP_RED", texture: "textures/blocks/flower_tulip_red.png" },
    { state: "tulip_orange", key: "FLOWER_TULIP_ORANGE", texture: "textures/blocks/flower_tulip_orange.png" },
    { state: "tulip_white", key: "FLOWER_TULIP_WHITE", texture: "textures/blocks/flower_tulip_white.png" },
    { state: "tulip_pink", key: "FLOWER_TULIP_PINK", texture: "textures/blocks/flower_tulip_pink.png" },
    { state: "oxeye_daisy", key: "FLOWER_OXEYE_DAISY", texture: "textures/blocks/flower_oxeye_daisy.png" },
    { state: "fern", key: "FERN", texture: "textures/blocks/fern.png" },
    { state: "sapling_oak", key: "SAPLING_OAK", texture: "textures/blocks/sapling_oak.png" },
    { state: "sapling_birch", key: "SAPLING_BIRCH", texture: "textures/blocks/sapling_birch.png" },
    { state: "sapling_spruce", key: "SAPLING_SPRUCE", texture: "textures/blocks/sapling_spruce.png" },
    { state: "mushroom_red", key: "MUSHROOM_RED", texture: "textures/blocks/mushroom_red.png" },
    { state: "mushroom_brown", key: "MUSHROOM_BROWN", texture: "textures/blocks/mushroom_brown.png" },
    { state: "deadbush", key: "DEADBUSH", texture: "textures/blocks/deadbush.png" },
    { state: "cactus", key: "CACTUS", texture: "textures/blocks/cactus_side.tga" }
]);

const FLOWER_POT_VARIANTS = {};
for (let i = 0; i < FLOWER_POT_ENTRIES.length; i++) {
    const e = FLOWER_POT_ENTRIES[i];
    FLOWER_POT_VARIANTS[`content=${e.state}`] = {
        textures: {
            side: "textures/blocks/flower_pot.png",
            bottom: "textures/blocks/dirt.png",
            top: e.texture
        }
    };
}

defineBlocks({
    STONE_BRICKS: cube("stone_bricks", "textures/blocks/stonebrick.png", {
        hardness: 1.5,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        fallbackTexture: "textures/blocks/stone.png"
    }),
    MOSSY_STONE_BRICKS: cube("mossy_stone_bricks", "textures/blocks/stonebrick_mossy.png", {
        hardness: 1.5,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        fallbackTexture: "textures/blocks/cobblestone_mossy.png"
    }),
    CRACKED_STONE_BRICKS: cube("cracked_stone_bricks", "textures/blocks/stonebrick_cracked.png", {
        hardness: 1.5,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        fallbackTexture: "textures/blocks/stonebrick.png"
    }),
    CHISELED_STONE_BRICKS: cube("chiseled_stone_bricks", "textures/blocks/stonebrick_carved.png", {
        hardness: 1.5,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        fallbackTexture: "textures/blocks/stonebrick.png"
    }),
    NETHERRACK: cube("netherrack", "textures/blocks/netherrack.png", {
        creativeTab: "natural",
        hardness: 0.4,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        fallbackTexture: "textures/blocks/cobblestone.png"
    }),
    SOUL_SAND: {
        name: "soul_sand",
        creativeTab: "natural",
        hardness: 0.5,
        harvestTool: "shovel",
        requiresTool: false,
        minToolTier: 0,
        geometryType: "soul_sand",
        isFullCube: true,
        collision: true,
        customCollision: () => getCustomCollision("soul_sand"),
        textures: { all: "textures/blocks/soul_sand.png" },
        fallbackTexture: "textures/blocks/dirt.png"
    },
    NETHER_BRICK: cube("nether_brick", "textures/blocks/nether_brick.png", {
        hardness: 2.0,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        fallbackTexture: "textures/blocks/brick.png"
    }),
    END_STONE: cube("end_stone", "textures/blocks/end_stone.png", {
        creativeTab: "natural",
        hardness: 3.0,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        fallbackTexture: "textures/blocks/sandstone_normal.png"
    }),
    JUKEBOX: {
        name: "jukebox",
        creativeTab: "functional",
        blockEntityType: "minecraft:jukebox",
        properties: { has_record: false },
        defaultState: { has_record: false },
        previewState: { has_record: false },
        hardness: 2.0,
        harvestTool: "axe",
        requiresTool: false,
        minToolTier: 0,
        pistonPushReaction: "block",
        textures: {
            top: "textures/blocks/jukebox_top.png",
            bottom: "textures/blocks/jukebox_side.png",
            side: "textures/blocks/jukebox_side.png"
        },
        fallbackTexture: "textures/blocks/planks_oak.png",
        onInteract: ({ blockId, state, activeBlockType, blockEntity, consumeHeldItem, giveItem, playSound }) => {
            if (!blockEntity || !blockEntity.data) return "consumed";
            const curKey = blockEntity.data.recordKey;
            if (curKey) {
                const recId = keyToId(curKey);
                if (recId > 0 && typeof giveItem === "function") {
                    giveItem(recId, 1);
                }
                blockEntity.data.recordKey = null;
                return setBlockStateProp(blockId, state, "has_record", false);
            }
            const heldCfg = getBlockConfiguration(activeBlockType);
            if (!heldCfg || heldCfg.isMusicDisc !== true || !heldCfg.recordSoundEvent) {
                return null;
            }
            const discKey = idToKey(activeBlockType);
            if (!discKey) return null;
            blockEntity.data.recordKey = discKey;
            if (typeof consumeHeldItem === "function") consumeHeldItem(1);
            if (typeof playSound === "function") playSound(heldCfg.recordSoundEvent);
            return setBlockStateProp(blockId, state, "has_record", true);
        }
    },
    ENCHANTING_TABLE: {
        name: "enchanting_table",
        creativeTab: "functional",
        blockEntityType: "minecraft:enchanting_table",
        hardness: 5.0,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        pistonPushReaction: "block",
        geometryType: "enchanting_table",
        collision: true,
        customCollision: () => getCustomCollision("enchanting_table"),
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        textures: {
            top: "textures/blocks/enchanting_table_top.png",
            bottom: "textures/blocks/enchanting_table_bottom.png",
            side: "textures/blocks/enchanting_table_side.png"
        },
        fallbackTexture: "textures/blocks/obsidian.png",
        onInteract: ({ x, y, z, openEnchantingTable }) => {
            if (typeof openEnchantingTable === "function") {
                openEnchantingTable({ x, y, z });
                return "consumed";
            }
            return null;
        }
    },
    ANVIL: {
        name: "anvil",
        creativeTab: "functional",
        hardness: 5.0,
        blastResistance: 1200.0,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        isFallingBlock: true,
        isAnvil: true,
        properties: {
            facing: FACING_4,
            damage: ["intact", "chipped", "damaged"]
        },
        defaultState: { facing: "north", damage: "intact" },
        previewState: { facing: "east", damage: "intact" },
        placementRule: "anvil",
        shapeMode: "raw",
        geometryType: "anvil",
        collision: true,
        customCollision: () => getCustomCollision("anvil"),
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        hasStateMaterials: true,
        textures: {
            top: "textures/blocks/anvil_top_damaged_0.png",
            bottom: "textures/blocks/anvil_base.png",
            side: "textures/blocks/anvil_base.png"
        },
        stateVariants: {
            "damage=intact": {
                textures: {
                    top: "textures/blocks/anvil_top_damaged_0.png",
                    bottom: "textures/blocks/anvil_base.png",
                    side: "textures/blocks/anvil_base.png"
                }
            },
            "damage=chipped": {
                textures: {
                    top: "textures/blocks/anvil_top_damaged_1.png",
                    bottom: "textures/blocks/anvil_base.png",
                    side: "textures/blocks/anvil_base.png"
                }
            },
            "damage=damaged": {
                textures: {
                    top: "textures/blocks/anvil_top_damaged_2.png",
                    bottom: "textures/blocks/anvil_base.png",
                    side: "textures/blocks/anvil_base.png"
                }
            }
        },
        fallbackTexture: "textures/blocks/iron_block.png",
        onInteract: ({ x, y, z, openAnvil }) => {
            if (typeof openAnvil === "function") {
                openAnvil({ x, y, z });
                return "consumed";
            }
            return null;
        }
    },
    END_PORTAL_FRAME: {
        name: "end_portal_frame",
        creativeTab: "functional",
        hardness: -1,
        pistonPushReaction: "block",
        properties: {
            facing: FACING_4,
            eye: false
        },
        defaultState: { facing: "north", eye: false },
        previewState: { facing: "north", eye: false },
        placementRule: "horizontal_facing_opposite",
        shapeMode: "raw",
        geometryType: "end_portal_frame",
        collision: true,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        textures: {
            top: "textures/blocks/endframe_top.png",
            bottom: "textures/blocks/end_stone.png",
            side: "textures/blocks/endframe_side.png",
            south: "textures/blocks/endframe_eye.png",
            front: "textures/blocks/endframe_eye.png",
            north: "textures/blocks/endframe_eye.png",
            back: "textures/blocks/endframe_eye.png"
        },
        fallbackTexture: "textures/blocks/end_stone.png",
        onInteract: ({ x, y, z, blockId, state, activeBlockType, consumeHeldItem, getRaw, setBlock }) => {
            const hasEye = !!getBlockStateProp(blockId, state, "eye");
            if (hasEye) {
                return (BLOCK_TYPES.ENDER_EYE && activeBlockType === BLOCK_TYPES.ENDER_EYE) ? "consumed" : null;
            }
            if (!BLOCK_TYPES.ENDER_EYE || activeBlockType !== BLOCK_TYPES.ENDER_EYE) {
                return null;
            }
            if (typeof consumeHeldItem === "function") consumeHeldItem(1);
            activateOrClearEndPortal(x, y, z, blockId, true, getRaw, setBlock, BLOCK_TYPES);
            return setBlockStateProp(blockId, state, "eye", true);
        },
        onDestroy: ({ x, y, z, blockId, getRaw, setBlock }) => {
            activateOrClearEndPortal(x, y, z, blockId, false, getRaw, setBlock, BLOCK_TYPES);
        }
    },
    FLOWER_POT: {
        name: "flower_pot",
        creativeTab: "functional",
        hardness: 0.0,
        pistonPushReaction: "destroy",
        itemIcon: "textures/items/flower_pot.png",
        properties: {
            content: FLOWER_POT_ENTRIES.map((e) => e.state)
        },
        defaultState: { content: "empty" },
        previewState: { content: "empty" },
        shapeMode: "raw",
        geometryType: "flower_pot",
        collision: true,
        customCollision: () => getCustomCollision("flower_pot"),
        transparent: true,
        alphaCutout: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        textures: {
            side: "textures/blocks/flower_pot.png",
            bottom: "textures/blocks/dirt.png",
            top: "textures/blocks/flower_pot.png"
        },
        stateVariants: FLOWER_POT_VARIANTS,
        fallbackTexture: "textures/blocks/brick.png",
        onInteract: ({ blockId, state, activeBlockType, consumeHeldItem, giveItem }) => {
            const curContent = getBlockStateProp(blockId, state, "content") || "empty";
            if (curContent === "empty") {
                for (let i = 1; i < FLOWER_POT_ENTRIES.length; i++) {
                    const entry = FLOWER_POT_ENTRIES[i];
                    if (entry.key && BLOCK_TYPES[entry.key] === activeBlockType) {
                        if (typeof consumeHeldItem === "function") consumeHeldItem(1);
                        return setBlockStateProp(blockId, state, "content", entry.state);
                    }
                }
                return null;
            }
            const curEntry = FLOWER_POT_ENTRIES.find((e) => e.state === curContent);
            if (curEntry && curEntry.key && BLOCK_TYPES[curEntry.key] && typeof giveItem === "function") {
                giveItem(BLOCK_TYPES[curEntry.key], 1);
            }
            return setBlockStateProp(blockId, state, "content", "empty");
        }
    },
    CAULDRON: {
        name: "cauldron",
        creativeTab: "functional",
        hardness: 2.0,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        itemIcon: "textures/items/cauldron.png",
        properties: {
            level: { min: 0, max: 3, default: 0 }
        },
        defaultState: { level: 0 },
        previewState: { level: 0 },
        shapeMode: "raw",
        transformMask: 0,
        geometryType: "cauldron",
        selectionPreset: "cauldron",
        collision: true,
        customCollision: () => getCustomCollision("cauldron"),
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        biomeTint: "water",
        biomeTintFaces: ["south"],
        textures: {
            top: "textures/blocks/cauldron_top.png",
            bottom: "textures/blocks/cauldron_bottom.png",
            side: "textures/blocks/cauldron_side.png",
            south: "textures/blocks/water_still_grey.png",
            north: "textures/blocks/cauldron_inner.png"
        },
        fallbackTexture: "textures/blocks/iron_block.png",
        onInteract: ({ blockId, state, activeBlockType, replaceHeldItem, playSound }) => {
            const level = getBlockStateProp(blockId, state, "level") | 0;
            if (BLOCK_TYPES.WATER_BUCKET && activeBlockType === BLOCK_TYPES.WATER_BUCKET) {
                if (level >= 3) return "consumed";
                if (typeof replaceHeldItem === "function") replaceHeldItem("BUCKET", 1);
                if (typeof playSound === "function") playSound("item.bucket.empty");
                return setBlockStateProp(blockId, state, "level", 3);
            }
            if (BLOCK_TYPES.BUCKET && activeBlockType === BLOCK_TYPES.BUCKET) {
                if (level < 3) return null;
                if (typeof replaceHeldItem === "function") replaceHeldItem("WATER_BUCKET", 1);
                if (typeof playSound === "function") playSound("item.bucket.fill");
                return setBlockStateProp(blockId, state, "level", 0);
            }
            if (BLOCK_TYPES.GLASS_BOTTLE && activeBlockType === BLOCK_TYPES.GLASS_BOTTLE) {
                if (level <= 0) return null;
                if (typeof replaceHeldItem === "function") replaceHeldItem("WATER_BOTTLE", 1);
                if (typeof playSound === "function") playSound("item.bucket.fill", { pitch: 1.25 });
                return setBlockStateProp(blockId, state, "level", level - 1);
            }
            if (BLOCK_TYPES.WATER_BOTTLE && activeBlockType === BLOCK_TYPES.WATER_BOTTLE) {
                if (level >= 3) return "consumed";
                if (typeof replaceHeldItem === "function") replaceHeldItem("GLASS_BOTTLE", 1);
                if (typeof playSound === "function") playSound("item.bucket.empty", { pitch: 1.25 });
                return setBlockStateProp(blockId, state, "level", level + 1);
            }
            return null;
        },
        onRandomTick: ({ x, y, z, blockId, state, setWorldBlock, nextRng, isRainingAt }) => {
            const level = getBlockStateProp(blockId, state, "level") | 0;
            if (level >= 3 || (nextRng() & 3) !== 0) return;
            if (typeof isRainingAt === "function" && isRainingAt(x, y + 1, z)) {
                const nextRaw = packRawBlock(blockId, setBlockStateProp(blockId, state, "level", level + 1));
                setWorldBlock(x, y, z, nextRaw, { persist: false });
            }
        }
    }
});

// ネザーポータル手動配置ルール（プレイヤー視線と垂直方向に板を配置）
registerPlacementRule("nether_portal", (cfg, camDir) => {
    const fIdx = getHorizontalFacingIdx(camDir);
    const axis = (fIdx === 0 || fIdx === 2) ? "x" : "z";
    return setBlockStateProp(cfg.id, 0, "axis", axis);
});

defineBlocks({
    NETHER_PORTAL: {
        name: "nether_portal",
        creativeTab: "functional",
        hardness: -1,
        noDrop: true,
        pistonPushReaction: "block",
        lightLevel: 11,
        isLightSource: true,
        properties: { axis: ["x", "z"] },
        defaultState: { axis: "x" },
        previewState: { axis: "x" },
        placementRule: "nether_portal",
        shapeMode: "raw",
        transformMask: 0,
        geometryType: "nether_portal",
        selectionPreset: "nether_portal",
        previewType: "2D",
        collision: false,
        transparent: true,
        isTranslucent: true,
        opacity: 0.85,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: { enabled: true, opacity: 0.45 },
        animated: { frameTime: 1 },
        textures: { all: "textures/blocks/portal.png" },
        fallbackTexture: "textures/blocks/wool_colored_purple.png",
        onDestroy: ({ x, y, z, blockId, state, getRaw, setBlock }) => {
            const axis = getBlockStateProp(blockId, state, "axis") || "x";
            clearConnectedNetherPortal(x, y, z, axis, getRaw, setBlock, BLOCK_TYPES, false);
        }
    },
    END_PORTAL: {
        name: "end_portal",
        creativeTab: "functional",
        hardness: -1,
        noDrop: true,
        pistonPushReaction: "block",
        fluidPassable: false,
        lightLevel: 15,
        isLightSource: true,
        geometryType: "end_portal",
        selectionPreset: "end_portal",
        previewType: "2D",
        collision: false,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        textures: { all: "textures/entity/end_portal.png" },
        fallbackTexture: "textures/blocks/obsidian.png"
    }
});

// ======================================================
// 追加建築・装飾ブロック（砂岩／赤い砂岩・クォーツ・プリズマリン・1.10 ネザー＆エンド・鉄格子等）
// ======================================================
defineBlocks({
    CHISELED_SANDSTONE: {
        name: "chiseled_sandstone",
        hardness: 0.8,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        textures: {
            top: "textures/blocks/sandstone_top.png",
            bottom: "textures/blocks/sandstone_bottom.png",
            side: "textures/blocks/sandstone_carved.png"
        },
        fallbackTexture: "textures/blocks/sandstone_normal.png"
    },
    SMOOTH_SANDSTONE: {
        name: "smooth_sandstone",
        hardness: 0.8,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        textures: {
            top: "textures/blocks/sandstone_top.png",
            bottom: "textures/blocks/sandstone_bottom.png",
            side: "textures/blocks/sandstone_smooth.png"
        },
        fallbackTexture: "textures/blocks/sandstone_normal.png"
    },
    RED_SANDSTONE: {
        name: "red_sandstone",
        hardness: 0.8,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        textures: {
            top: "textures/blocks/red_sandstone_top.png",
            bottom: "textures/blocks/red_sandstone_bottom.png",
            side: "textures/blocks/red_sandstone_normal.png"
        },
        fallbackTexture: "textures/blocks/sandstone_normal.png"
    },
    CHISELED_RED_SANDSTONE: {
        name: "chiseled_red_sandstone",
        hardness: 0.8,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        textures: {
            top: "textures/blocks/red_sandstone_top.png",
            bottom: "textures/blocks/red_sandstone_bottom.png",
            side: "textures/blocks/red_sandstone_carved.png"
        },
        fallbackTexture: "textures/blocks/red_sandstone_normal.png"
    },
    SMOOTH_RED_SANDSTONE: {
        name: "smooth_red_sandstone",
        hardness: 0.8,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        textures: {
            top: "textures/blocks/red_sandstone_top.png",
            bottom: "textures/blocks/red_sandstone_bottom.png",
            side: "textures/blocks/red_sandstone_smooth.png"
        },
        fallbackTexture: "textures/blocks/red_sandstone_normal.png"
    },

    QUARTZ_BLOCK: {
        name: "quartz_block",
        hardness: 0.8,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        textures: {
            top: "textures/blocks/quartz_block_top.png",
            bottom: "textures/blocks/quartz_block_bottom.png",
            side: "textures/blocks/quartz_block_side.png"
        },
        fallbackTexture: "textures/blocks/snow.png"
    },
    CHISELED_QUARTZ_BLOCK: {
        name: "chiseled_quartz_block",
        hardness: 0.8,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        textures: {
            top: "textures/blocks/quartz_block_chiseled_top.png",
            bottom: "textures/blocks/quartz_block_chiseled_top.png",
            side: "textures/blocks/quartz_block_chiseled.png"
        },
        fallbackTexture: "textures/blocks/quartz_block_side.png"
    },
    QUARTZ_PILLAR: {
        name: "quartz_pillar",
        hardness: 0.8,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        textures: {
            top: "textures/blocks/quartz_block_lines_top.png",
            bottom: "textures/blocks/quartz_block_lines_top.png",
            side: "textures/blocks/quartz_block_lines.png"
        },
        fallbackTexture: "textures/blocks/quartz_block_side.png"
    },

    PRISMARINE: cube("prismarine", "textures/blocks/prismarine_rough.png", {
        hardness: 1.5,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        animated: {
            frameTime: 300,
            interpolate: true,
            frames: [0, 1, 0, 2, 0, 3, 0, 1, 2, 1, 3, 1, 2, 0, 2, 1, 3, 2, 0, 3, 1, 3]
        },
        fallbackTexture: "textures/blocks/cobblestone.png"
    }),
    PRISMARINE_BRICKS: cube("prismarine_bricks", "textures/blocks/prismarine_bricks.png", {
        hardness: 1.5,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        fallbackTexture: "textures/blocks/stonebrick.png"
    }),
    DARK_PRISMARINE: cube("dark_prismarine", "textures/blocks/prismarine_dark.png", {
        hardness: 1.5,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        fallbackTexture: "textures/blocks/stonebrick.png"
    }),
    SEA_LANTERN: cube("sea_lantern", "textures/blocks/sea_lantern.png", {
        hardness: 0.3,
        lightLevel: 15,
        isLightSource: true,
        transparent: true,
        lightOpacity: 15,
        screenFill: false,
        redstoneConductive: false,
        animated: { frameTime: 5 },
        fallbackTexture: "textures/blocks/glowstone.png"
    }),
    NETHER_WART_BLOCK: cube("nether_wart_block", "textures/blocks/nether_wart_block.png", {
        hardness: 1.0,
        fallbackTexture: "textures/blocks/netherrack.png"
    }),
    RED_NETHER_BRICK: cube("red_nether_brick", "textures/blocks/red_nether_brick.png", {
        hardness: 2.0,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        fallbackTexture: "textures/blocks/nether_brick.png"
    }),
    BONE_BLOCK: {
        name: "bone_block",
        hardness: 2.0,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        textures: {
            top: "textures/blocks/bone_block_top.png",
            bottom: "textures/blocks/bone_block_top.png",
            side: "textures/blocks/bone_block_side.png"
        },
        fallbackTexture: "textures/blocks/quartz_block_side.png"
    },
    END_BRICKS: cube("end_bricks", "textures/blocks/end_bricks.png", {
        hardness: 0.8,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        fallbackTexture: "textures/blocks/end_stone.png"
    }),
    PURPUR_BLOCK: cube("purpur_block", "textures/blocks/purpur_block.png", {
        hardness: 1.5,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        fallbackTexture: "textures/blocks/wool_colored_purple.png"
    }),
    PURPUR_PILLAR: {
        name: "purpur_pillar",
        hardness: 1.5,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        textures: {
            top: "textures/blocks/purpur_pillar_top.png",
            bottom: "textures/blocks/purpur_pillar_top.png",
            side: "textures/blocks/purpur_pillar.png"
        },
        fallbackTexture: "textures/blocks/purpur_block.png"
    },

    HAY_BLOCK: {
        name: "hay_block",
        hardness: 0.5,
        textures: {
            top: "textures/blocks/hay_block_top.png",
            bottom: "textures/blocks/hay_block_top.png",
            side: "textures/blocks/hay_block_side.png"
        },
        fallbackTexture: "textures/blocks/wool_colored_yellow.png"
    },
    SPONGE: cube("sponge", "textures/blocks/sponge.png", {
        hardness: 0.6,
        fallbackTexture: "textures/blocks/wool_colored_yellow.png"
    }),
    WET_SPONGE: cube("wet_sponge", "textures/blocks/sponge_wet.png", {
        hardness: 0.6,
        fallbackTexture: "textures/blocks/sponge.png"
    }),
    MELON_BLOCK: {
        name: "melon_block",
        hardness: 1.0,
        harvestTool: "axe",
        requiresTool: false,
        minToolTier: 0,
        pistonPushReaction: "destroy",
        textures: {
            top: "textures/blocks/melon_top.png",
            bottom: "textures/blocks/melon_top.png",
            side: "textures/blocks/melon_side.png"
        },
        fallbackTexture: "textures/blocks/wool_colored_lime.png"
    },
    IRON_BARS: {
        name: "iron_bars",
        textures: {
            top: "textures/blocks/iron_bars.png",
            bottom: "textures/blocks/iron_bars.png",
            side: "textures/blocks/iron_bars.png"
        },
        fallbackTexture: "textures/blocks/iron_block.png",
        geometryType: "pane",
        transparent: true,
        alphaCutout: true,
        lightOpacity: 0,
        customCollision: (meta) => getPaneCollisionBoxes(meta),
        cullAdjacentFaces: false,
        screenFill: false,
        previewType: "2D",
        hardness: 5.0,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0
    },
    NETHER_BRICK_FENCE: {
        ...fenceBlock("nether_brick_fence", "textures/blocks/nether_brick.png"),
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        fallbackTexture: "textures/blocks/nether_brick.png"
    }
});

// ======================================================
// テラコッタ（無染色＋16色）・16色色付きガラス・16色色付き板ガラス一括量産
// ======================================================
const COLORED_BUILDING_DEFS = {
    TERRACOTTA: cube("terracotta", "textures/blocks/hardened_clay.png", {
        hardness: 1.25,
        harvestTool: "pickaxe",
        requiresTool: true,
        minToolTier: 0,
        fallbackTexture: "textures/blocks/clay.png"
    })
};

for (let i = 0; i < COLOR_SPECS_16.length; i++) {
    const [, keyPrefix, namePrefix, texColor] = COLOR_SPECS_16[i];
    const woolFallback = `textures/blocks/wool_colored_${texColor}.png`;
    const glassTex = `textures/blocks/glass_${texColor}.png`;
    const glassPaneTopTex = `textures/blocks/glass_pane_top_${texColor}.png`;

    COLORED_BUILDING_DEFS[`${keyPrefix}_TERRACOTTA`] = cube(
        `${namePrefix}_terracotta`,
        `textures/blocks/hardened_clay_stained_${texColor}.png`,
        {
            hardness: 1.25,
            harvestTool: "pickaxe",
            requiresTool: true,
            minToolTier: 0,
            fallbackTexture: woolFallback
        }
    );

    COLORED_BUILDING_DEFS[`${keyPrefix}_STAINED_GLASS`] = cube(
        `${namePrefix}_stained_glass`,
        glassTex,
        {
            hardness: 0.3,
            transparent: true,
            isTranslucent: true,
            opacity: 1.0,
            lightOpacity: 0,
            cullAdjacentFaces: true,
            screenFill: false,
            fallbackTexture: "textures/blocks/glass.png"
        }
    );

    COLORED_BUILDING_DEFS[`${keyPrefix}_STAINED_GLASS_PANE`] = {
        name: `${namePrefix}_stained_glass_pane`,
        textures: {
            top: glassPaneTopTex,
            bottom: glassPaneTopTex,
            side: glassTex
        },
        fallbackTexture: "textures/blocks/glass.png",
        geometryType: "pane",
        transparent: true,
        isTranslucent: true,
        opacity: 1.0,
        lightOpacity: 0,
        customCollision: (meta) => getPaneCollisionBoxes(meta),
        cullAdjacentFaces: false,
        screenFill: false,
        previewType: "2D",
        hardness: 0.3
    };
}

defineBlocks(COLORED_BUILDING_DEFS);