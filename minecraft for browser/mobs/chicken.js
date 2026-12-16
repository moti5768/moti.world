"use strict";

// ニワトリ (ChickenModel.java - 64x32、羽ばたき低速落下対応)
export const CHICKEN_DEF = {
    id: "minecraft:chicken",
    name: "Chicken",
    category: "creature",
    modelType: "chicken",
    width: 0.4,
    height: 0.7,
    eyeHeight: 0.644,
    shadowRadius: 0.3,
    maxHealth: 4.0,
    moveSpeed: 0.25,
    jumpSpeed: 0.42,
    aiType: "wander",
    lookRange: 6.0,
    fleeOnHurt: true,
    slowFall: true,
    canDespawn: false,
    spawnWeight: 10,
    spawnGroupMin: 2,
    spawnGroupMax: 4,
    texture: "textures/entity/chicken.png",
    defaultTexSize: [64, 32],
    breedItems: ["WHEAT_SEEDS"],
    xpReward: [1, 3],
    drops: [
        { key: "RAW_CHICKEN", cookedKey: "COOKED_CHICKEN", min: 1, max: 1 },
        { key: "FEATHER", min: 0, max: 2 }
    ],
    parts: [
        { role: "head", pivot: [0, 9, 4], offset: [0, 3, 0.5], pxSize: [4, 6, 3], uv: [0, 0], color: 0xf4f4f4 },
        { role: "beak", parent: "head", offset: [0, 3, 3], pxSize: [4, 2, 2], uv: [14, 0], color: 0xd9a032 },
        { role: "wattle", parent: "head", offset: [0, 1, 2], pxSize: [2, 2, 2], uv: [14, 4], color: 0xb82828 },
        { role: "body", pivot: [0, 8, 0], offset: [0, 0, 0], pxSize: [6, 8, 6], uv: [0, 9], rotX: Math.PI / 2, color: 0xeeeeee },
        { role: "wingR", pivot: [-3.5, 11, 0], offset: [0, -2, 0], pxSize: [1, 4, 6], uv: [24, 13], color: 0xe6e6e6 },
        { role: "wingL", pivot: [3.5, 11, 0], offset: [0, -2, 0], pxSize: [1, 4, 6], uv: [24, 13], color: 0xe6e6e6 },
        { role: "legBR", pivot: [-1.5, 5, 1], offset: [0, -2.5, 0], pxSize: [3, 5, 3], uv: [26, 0], alphaTest: 0.5, doubleSide: true, color: 0xd9a032 },
        { role: "legBL", pivot: [1.5, 5, 1], offset: [0, -2.5, 0], pxSize: [3, 5, 3], uv: [26, 0], alphaTest: 0.5, doubleSide: true, color: 0xd9a032 }
    ],
    animateParts(parts, ctx) {
        const { ent, t, legAngle } = ctx;
        if (parts.legBR) parts.legBR.rotation.set(legAngle, 0, 0);
        if (parts.legBL) parts.legBL.rotation.set(-legAngle, 0, 0);
        const interpFlap = ent.prevFlap + (ent.flap - ent.prevFlap) * t;
        const interpFlapSpeed = ent.prevFlapSpeed + (ent.flapSpeed - ent.prevFlapSpeed) * t;
        const wingAngle = (Math.sin(interpFlap) + 1.0) * interpFlapSpeed;
        if (parts.wingR) parts.wingR.rotation.z = -wingAngle;
        if (parts.wingL) parts.wingL.rotation.z = wingAngle;
    }
};