"use strict";

// クモ (SpiderModel.java - 64x32、横長当たり判定・8本脚・壁登り・飛びかかり・昼間中立)
export const SPIDER_DEF = {
    id: "minecraft:spider",
    name: "Spider",
    category: "monster",
    modelType: "spider",
    width: 1.4,
    height: 0.9,
    eyeHeight: 0.65,
    shadowRadius: 0.8,
    maxHealth: 16.0,
    moveSpeed: 0.30,
    jumpSpeed: 0.42,
    aiType: "spider",
    chaseRange: 16.0,
    lookRange: 8.0,
    attackDamage: 2.0,
    attackRange: 1.9,
    attackCooldown: 20,
    climbsWalls: true,
    neutralInDaylight: true,
    burnsInSunlight: false,
    canDespawn: true,
    spawnWeight: 100,
    spawnGroupMin: 1,
    spawnGroupMax: 4,
    texture: "textures/entity/spider/spider.tga",
    emissiveTexture: "textures/entity/spider/spider_eyes.png",
    emissiveFallbackTextures: ["textures/entity/spider_eyes.png"],
    emissiveExtractRedFallback: true,
    defaultTexSize: [64, 32],
    xpReward: [5, 5],
    drops: [{ key: "STRING", min: 0, max: 2 }],
    parts: [
        { role: "head", pivot: [0, 9, 3], offset: [0, 0, 4], pxSize: [8, 8, 8], uv: [32, 4], color: 0x342d27 },
        { role: "eyesHead", parent: "head", overlay: true, emissive: true, offset: [0, 0, 4], pxSize: [8, 8, 8], uv: [32, 4], inflate: 0.08, color: 0xff2222 },
        { role: "body", pivot: [0, 9, 0], offset: [0, 0, 0], pxSize: [6, 6, 6], uv: [0, 0], color: 0x2e2823 },
        { role: "body1", parent: "body", offset: [0, 0, -9], pxSize: [10, 8, 12], uv: [0, 12], color: 0x26211d },
        // 8本脚 (SpiderModel.java 準拠: 右脚 -X / 左脚 +X、YXZ 回転順で接地＆ハの字開き)
        { role: "legR0", pivot: [-4, 9, -2], offset: [-7, 0, 0], pxSize: [16, 2, 2], uv: [18, 0], rotOrder: "YXZ", rotY: -Math.PI / 4, rotZ: Math.PI / 4, color: 0x2b2520 },
        { role: "legL0", pivot: [4, 9, -2], offset: [7, 0, 0], pxSize: [16, 2, 2], uv: [18, 0], rotOrder: "YXZ", rotY: Math.PI / 4, rotZ: -Math.PI / 4, color: 0x2b2520 },
        { role: "legR1", pivot: [-4, 9, -1], offset: [-7, 0, 0], pxSize: [16, 2, 2], uv: [18, 0], rotOrder: "YXZ", rotY: -Math.PI / 8, rotZ: 0.581195, color: 0x2b2520 },
        { role: "legL1", pivot: [4, 9, -1], offset: [7, 0, 0], pxSize: [16, 2, 2], uv: [18, 0], rotOrder: "YXZ", rotY: Math.PI / 8, rotZ: -0.581195, color: 0x2b2520 },
        { role: "legR2", pivot: [-4, 9, 0], offset: [-7, 0, 0], pxSize: [16, 2, 2], uv: [18, 0], rotOrder: "YXZ", rotY: Math.PI / 8, rotZ: 0.581195, color: 0x2b2520 },
        { role: "legL2", pivot: [4, 9, 0], offset: [7, 0, 0], pxSize: [16, 2, 2], uv: [18, 0], rotOrder: "YXZ", rotY: -Math.PI / 8, rotZ: -0.581195, color: 0x2b2520 },
        { role: "legR3", pivot: [-4, 9, 1], offset: [-7, 0, 0], pxSize: [16, 2, 2], uv: [18, 0], rotOrder: "YXZ", rotY: Math.PI / 4, rotZ: Math.PI / 4, color: 0x2b2520 },
        { role: "legL3", pivot: [4, 9, 1], offset: [7, 0, 0], pxSize: [16, 2, 2], uv: [18, 0], rotOrder: "YXZ", rotY: -Math.PI / 4, rotZ: -Math.PI / 4, color: 0x2b2520 }
    ],
    animateParts(parts, ctx) {
        const { limbSwing, limbSwingAmount } = ctx;
        const c0 = -Math.cos(limbSwing * 0.6662 * 2.0 + 0.0) * 0.4 * limbSwingAmount;
        const c1 = -Math.cos(limbSwing * 0.6662 * 2.0 + Math.PI) * 0.4 * limbSwingAmount;
        const c2 = -Math.cos(limbSwing * 0.6662 * 2.0 + Math.PI * 0.5) * 0.4 * limbSwingAmount;
        const c3 = -Math.cos(limbSwing * 0.6662 * 2.0 + Math.PI * 1.5) * 0.4 * limbSwingAmount;
        const s0 = Math.abs(Math.sin(limbSwing * 0.6662 + 0.0) * 0.4) * limbSwingAmount;
        const s1 = Math.abs(Math.sin(limbSwing * 0.6662 + Math.PI) * 0.4) * limbSwingAmount;
        const s2 = Math.abs(Math.sin(limbSwing * 0.6662 + Math.PI * 0.5) * 0.4) * limbSwingAmount;
        const s3 = Math.abs(Math.sin(limbSwing * 0.6662 + Math.PI * 1.5) * 0.4) * limbSwingAmount;

        if (parts.legR0) { parts.legR0.rotation.y = -Math.PI / 4 + c0; parts.legR0.rotation.z = Math.PI / 4 - s0; }
        if (parts.legL0) { parts.legL0.rotation.y = Math.PI / 4 - c0; parts.legL0.rotation.z = -Math.PI / 4 + s0; }
        if (parts.legR1) { parts.legR1.rotation.y = -Math.PI / 8 + c1; parts.legR1.rotation.z = 0.581195 - s1; }
        if (parts.legL1) { parts.legL1.rotation.y = Math.PI / 8 - c1; parts.legL1.rotation.z = -0.581195 + s1; }
        if (parts.legR2) { parts.legR2.rotation.y = Math.PI / 8 + c2; parts.legR2.rotation.z = 0.581195 - s2; }
        if (parts.legL2) { parts.legL2.rotation.y = -Math.PI / 8 - c2; parts.legL2.rotation.z = -0.581195 + s2; }
        if (parts.legR3) { parts.legR3.rotation.y = Math.PI / 4 + c3; parts.legR3.rotation.z = Math.PI / 4 - s3; }
        if (parts.legL3) { parts.legL3.rotation.y = -Math.PI / 4 - c3; parts.legL3.rotation.z = -Math.PI / 4 + s3; }
    }
};