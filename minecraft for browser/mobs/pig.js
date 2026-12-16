"use strict";

// ブタ (PigModel.java / QuadrupedModel.java - 64x32)
export const PIG_DEF = {
    id: "minecraft:pig",
    name: "Pig",
    category: "creature",
    modelType: "quadruped",
    width: 0.9,
    height: 0.9,
    eyeHeight: 0.765,
    shadowRadius: 0.7,
    maxHealth: 10.0,
    moveSpeed: 0.25,
    jumpSpeed: 0.42,
    aiType: "wander",
    lookRange: 6.0,
    fleeOnHurt: true,
    canDespawn: false,
    spawnWeight: 10,
    spawnGroupMin: 2,
    spawnGroupMax: 4,
    texture: "textures/entity/pig/pig.png",
    defaultTexSize: [64, 32],
    breedItems: ["CARROT", "POTATO", "BEETROOT", "WHEAT"],
    xpReward: [1, 3],
    drops: [{ key: "PORKCHOP", cookedKey: "COOKED_PORKCHOP", min: 1, max: 3 }],
    parts: [
        // 頭＋鼻（首関節 pivot: y=12px, z=+6px）
        { role: "head", pivot: [0, 12, 6], offset: [0, 0, 4], pxSize: [8, 8, 8], uv: [0, 0], color: 0xf4b2af },
        { role: "snout", parent: "head", offset: [0, -1.5, 8.5], pxSize: [4, 3, 1], uv: [16, 16], color: 0xe28a86 },
        // 胴体（QuadrupedModel準拠: 10x16x8 を X軸 +90° 回転して横に寝かせる）
        { role: "body", pivot: [0, 13, -2], offset: [0, 2, 3], pxSize: [10, 16, 8], uv: [28, 8], rotX: Math.PI / 2, color: 0xf0a5a2 },
        // 4本脚（股関節 pivot: y=6px、下向きに6px伸びる）
        { role: "legFR", pivot: [-3, 6, 5], offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], color: 0xe39491 },
        { role: "legFL", pivot: [3, 6, 5], offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], color: 0xe39491 },
        { role: "legBR", pivot: [-3, 6, -7], offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], color: 0xe39491 },
        { role: "legBL", pivot: [3, 6, -7], offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], color: 0xe39491 }
    ]
};