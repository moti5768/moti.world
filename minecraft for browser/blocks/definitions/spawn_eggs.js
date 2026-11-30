"use strict";
import { defineBlocks } from '../registry.js';
import { MOB_TYPES } from '../../entities/mob_registry.js';

// スポーンエッグ1行量産ヘルパー（Java Edition SpawnEggItem 準拠の2色合成）
function spawnEgg(name, mobType, baseColor, spotColor, options = {}) {
    return {
        name,
        creativeTab: "mobs",
        geometryType: "none",
        collision: false,
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        previewType: "2D",
        maxStackSize: 64,
        isSpawnEgg: true,
        spawnMobType: mobType,
        itemIcon: {
            texture: "textures/items/spawn_egg.png",
            color: baseColor,
            overlay: "textures/items/spawn_egg_overlay.png",
            overlayColor: spotColor
        },
        ...options
    };
}

defineBlocks({
    PIG_SPAWN_EGG: spawnEgg("pig_spawn_egg", MOB_TYPES.PIG, 0xF0A5A2, 0xDB635F),
    SHEEP_SPAWN_EGG: spawnEgg("sheep_spawn_egg", MOB_TYPES.SHEEP, 0xE7E7E7, 0xFFB5B5),
    COW_SPAWN_EGG: spawnEgg("cow_spawn_egg", MOB_TYPES.COW, 0x443626, 0xA1A1A1),
    CHICKEN_SPAWN_EGG: spawnEgg("chicken_spawn_egg", MOB_TYPES.CHICKEN, 0xA1A1A1, 0xFF0000),
    ZOMBIE_SPAWN_EGG: spawnEgg("zombie_spawn_egg", MOB_TYPES.ZOMBIE, 0x00AFAF, 0x799C65),
    CREEPER_SPAWN_EGG: spawnEgg("creeper_spawn_egg", MOB_TYPES.CREEPER, 0x0DA70B, 0x000000),
    SKELETON_SPAWN_EGG: spawnEgg("skeleton_spawn_egg", MOB_TYPES.SKELETON, 0xC1C1C1, 0x494949),
    SPIDER_SPAWN_EGG: spawnEgg("spider_spawn_egg", MOB_TYPES.SPIDER, 0x342D27, 0xA80E0E)
});