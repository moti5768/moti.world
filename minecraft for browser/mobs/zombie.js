"use strict";

// ゾンビ (ZombieModel.java / HumanoidModel.java - 64x32 / 64x64 自動対応)
export const ZOMBIE_DEF = {
    id: "minecraft:zombie",
    name: "Zombie",
    category: "monster",
    modelType: "zombie",
    width: 0.6,
    height: 1.95,
    eyeHeight: 1.74,
    shadowRadius: 0.5,
    maxHealth: 20.0,
    moveSpeed: 0.23,
    jumpSpeed: 0.42,
    aiType: "chase_player",
    chaseRange: 16.0,
    lookRange: 8.0,
    attackDamage: 3.0,
    attackRange: 1.65,
    attackCooldown: 20,
    burnsInSunlight: true,
    canDespawn: true,
    spawnWeight: 100,
    spawnGroupMin: 1,
    spawnGroupMax: 4,
    texture: "textures/entity/zombie/zombie.png",
    defaultTexSize: [64, 64],
    xpReward: [5, 5],
    drops: [{ key: "ROTTEN_FLESH", min: 0, max: 2 }],
    parts: [
        { role: "head", pivot: [0, 24, 0], offset: [0, 4, 0], pxSize: [8, 8, 8], uv: [0, 0], color: 0x568249 },
        { role: "body", pivot: [0, 24, 0], offset: [0, -6, 0], pxSize: [8, 12, 4], uv: [16, 16], color: 0x2b8b96 },
        { role: "armR", pivot: [-6, 22, 0], offset: [0, -4, 0], pxSize: [4, 12, 4], uv: [40, 16], color: 0x4f7843 },
        { role: "armL", pivot: [6, 22, 0], offset: [0, -4, 0], pxSize: [4, 12, 4], uv: [40, 16], uv64: [32, 48], mirror32: true, color: 0x4f7843 },
        { role: "legBR", pivot: [-2, 12, 0], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0x3a3f8f },
        { role: "legBL", pivot: [2, 12, 0], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], uv64: [16, 48], mirror32: true, color: 0x3a3f8f }
    ],
    initSpawnerPose(parts) {
        if (parts.armR) parts.armR.rotation.x = -Math.PI * 0.5;
        if (parts.armL) parts.armL.rotation.x = -Math.PI * 0.5;
    },
    animateParts(parts, ctx) {
        const { isRiding, legAngle, ageInTicks } = ctx;
        if (isRiding) {
            if (parts.legBR) { parts.legBR.rotation.order = "ZYX"; parts.legBR.rotation.set(-1.4137, -0.314, -0.0785); }
            if (parts.legBL) { parts.legBL.rotation.order = "ZYX"; parts.legBL.rotation.set(-1.4137, 0.314, 0.0785); }
        } else {
            if (parts.legBR) parts.legBR.rotation.set(legAngle, 0, 0);
            if (parts.legBL) parts.legBL.rotation.set(-legAngle, 0, 0);
        }

        // AnimationUtils#animateZombieArms 準拠（前方 -PI/2 + 緩やかな呼吸揺れ）
        const breathX = Math.sin(ageInTicks * 0.067) * 0.05;
        const breathZ = Math.cos(ageInTicks * 0.09) * 0.05 + 0.05;
        if (parts.armR) {
            parts.armR.rotation.x = -Math.PI * 0.5 + breathX;
            parts.armR.rotation.z = -breathZ;
        }
        if (parts.armL) {
            parts.armL.rotation.x = -Math.PI * 0.5 - breathX;
            parts.armL.rotation.z = breathZ;
        }
    }
};