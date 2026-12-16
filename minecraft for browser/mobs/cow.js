"use strict";

// 牛 (CowModel.java / QuadrupedModel.java - 64x32)
export const COW_DEF = {
    id: "minecraft:cow",
    name: "Cow",
    category: "creature",
    modelType: "quadruped",
    width: 0.9,
    height: 1.4,
    eyeHeight: 1.3,
    shadowRadius: 0.7,
    maxHealth: 10.0,
    moveSpeed: 0.20,
    jumpSpeed: 0.42,
    aiType: "wander",
    lookRange: 6.0,
    fleeOnHurt: true,
    canDespawn: false,
    spawnWeight: 8,
    spawnGroupMin: 2,
    spawnGroupMax: 4,
    texture: "textures/entity/cow/cow.png",
    defaultTexSize: [64, 32],
    breedItems: ["WHEAT"],
    xpReward: [1, 3],
    drops: [
        { key: "BEEF", cookedKey: "COOKED_BEEF", min: 1, max: 3 },
        { key: "LEATHER", min: 0, max: 2 }
    ],
    parts: [
        { role: "head", pivot: [0, 20, 8], offset: [0, 0, 3], pxSize: [8, 8, 6], uv: [0, 0], color: 0x443626 },
        { role: "hornR", parent: "head", offset: [-4.5, 3.5, 3.5], pxSize: [1, 3, 1], uv: [22, 0], color: 0xc2b8a3 },
        { role: "hornL", parent: "head", offset: [4.5, 3.5, 3.5], pxSize: [1, 3, 1], uv: [22, 0], color: 0xc2b8a3 },
        { role: "body", pivot: [0, 19, -2], offset: [0, 2, 2], pxSize: [12, 18, 10], uv: [18, 4], rotX: Math.PI / 2, color: 0x4b3b2a },
        { role: "udder", parent: "body", offset: [0, -3, 7.5], pxSize: [4, 6, 1], uv: [52, 0], color: 0xe6a8a8 },
        { role: "legFR", pivot: [-4, 12, 7], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0x3e3123 },
        { role: "legFL", pivot: [4, 12, 7], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0x3e3123 },
        { role: "legBR", pivot: [-4, 12, -6], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0x3e3123 },
        { role: "legBL", pivot: [4, 12, -6], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0x3e3123 }
    ]
};