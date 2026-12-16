"use strict";

// クリーパー (CreeperModel.java - 64x32、接近起爆＆膨張爆発)
export const CREEPER_DEF = {
    id: "minecraft:creeper",
    name: "Creeper",
    category: "monster",
    modelType: "creeper",
    width: 0.6,
    height: 1.7,
    eyeHeight: 1.445,
    shadowRadius: 0.5,
    maxHealth: 20.0,
    moveSpeed: 0.25,
    jumpSpeed: 0.42,
    aiType: "creeper",
    chaseRange: 16.0,
    lookRange: 8.0,
    explodePower: 3.0,
    fuseTicks: 30,
    burnsInSunlight: false,
    canDespawn: true,
    spawnWeight: 100,
    spawnGroupMin: 1,
    spawnGroupMax: 2,
    texture: "textures/entity/creeper/creeper.png",
    defaultTexSize: [64, 32],
    xpReward: [5, 5],
    drops: [{ key: "GUNPOWDER", min: 0, max: 2 }],
    parts: [
        { role: "head", pivot: [0, 18, 0], offset: [0, 4, 0], pxSize: [8, 8, 8], uv: [0, 0], color: 0x4ca64c },
        { role: "body", pivot: [0, 18, 0], offset: [0, -6, 0], pxSize: [8, 12, 4], uv: [16, 16], color: 0x3f963f },
        { role: "legFR", pivot: [-2, 6, 4], offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], color: 0x358235 },
        { role: "legFL", pivot: [2, 6, 4], offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], color: 0x358235 },
        { role: "legBR", pivot: [-2, 6, -4], offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], color: 0x358235 },
        { role: "legBL", pivot: [2, 6, -4], offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], color: 0x358235 }
    ]
};