"use strict";

// スケルトン (SkeletonModel.java - 64x32、細身2px手足・弓矢遠距離攻撃・日光炎上)
export const SKELETON_DEF = {
    id: "minecraft:skeleton",
    name: "Skeleton",
    category: "monster",
    modelType: "skeleton",
    width: 0.6,
    height: 1.99,
    eyeHeight: 1.74,
    shadowRadius: 0.5,
    maxHealth: 20.0,
    moveSpeed: 0.25,
    jumpSpeed: 0.42,
    aiType: "skeleton",
    chaseRange: 16.0,
    rangedRange: 15.0,
    rangedCooldown: 40,
    lookRange: 8.0,
    burnsInSunlight: true,
    canDespawn: true,
    spawnWeight: 100,
    spawnGroupMin: 1,
    spawnGroupMax: 4,
    cutout: true,
    texture: "textures/entity/skeleton/skeleton.png",
    defaultTexSize: [64, 32],
    heldItem: {
        parent: "armR",
        texture: "textures/items/bow_standby.png",
        pullTextures: [
            "textures/items/bow_pulling_0.png",
            "textures/items/bow_pulling_1.png",
            "textures/items/bow_pulling_2.png"
        ],
        pos: [-0.5, -10.5, 1.5],
        scale: 0.85,
        idleRot: [-0.25, Math.PI * 0.5, Math.PI * 0.75], // 待機時: 体の側面に沿って前後横向き＋下向き（プレイヤーへ面を向けない）
        aimRot: [0, Math.PI * 0.5, Math.PI * 0.75]       // 敵対時: 縦構え・正面照準
    },
    xpReward: [5, 5],
    drops: [
        { key: "ARROW", min: 0, max: 2 },
        { key: "BONE", min: 0, max: 2 }
    ],
    parts: [
        { role: "head", pivot: [0, 24, 0], offset: [0, 4, 0], pxSize: [8, 8, 8], uv: [0, 0], color: 0xd8d8d8 },
        { role: "body", pivot: [0, 24, 0], offset: [0, -6, 0], pxSize: [8, 12, 4], uv: [16, 16], color: 0xc8c8c8 },
        { role: "armR", pivot: [-5, 22, 0], offset: [0, -5, 0], pxSize: [2, 12, 2], uv: [40, 16], color: 0xc4c4c4 },
        { role: "armL", pivot: [5, 22, 0], offset: [0, -5, 0], pxSize: [2, 12, 2], uv: [40, 16], mirror: true, color: 0xc4c4c4 },
        { role: "legBR", pivot: [-2, 12, 0], offset: [0, -6, 0], pxSize: [2, 12, 2], uv: [0, 16], color: 0xbcbcbc },
        { role: "legBL", pivot: [2, 12, 0], offset: [0, -6, 0], pxSize: [2, 12, 2], uv: [0, 16], mirror: true, color: 0xbcbcbc }
    ],
    animateParts(parts, ctx) {
        const { ent, isRiding, legAngle, ageInTicks } = ctx;
        if (isRiding) {
            if (parts.legBR) { parts.legBR.rotation.order = "ZYX"; parts.legBR.rotation.set(-1.4137, -0.314, -0.0785); }
            if (parts.legBL) { parts.legBL.rotation.order = "ZYX"; parts.legBL.rotation.set(-1.4137, 0.314, 0.0785); }
        } else {
            if (parts.legBR) parts.legBR.rotation.set(legAngle, 0, 0);
            if (parts.legBL) parts.legBL.rotation.set(-legAngle, 0, 0);
        }

        const breathX = Math.sin(ageInTicks * 0.067) * 0.05;
        const breathZ = Math.cos(ageInTicks * 0.09) * 0.05 + 0.05;
        const heldGroup = ent.mesh.userData.heldItemGroup;
        const setHeldStage = ent.mesh.userData.setHeldItemStage;
        const hi = ent.def.heldItem;

        if (ent.bowAiming) {
            if (parts.armR) {
                parts.armR.rotation.x = -Math.PI * 0.5 + (ent.headPitch * 0.6) + breathX;
                parts.armR.rotation.z = -breathZ;
            }
            if (parts.armL) {
                parts.armL.rotation.x = -Math.PI * 0.48 + (ent.headPitch * 0.6) - breathX;
                parts.armL.rotation.z = breathZ + 0.15;
            }
            if (heldGroup && hi && hi.aimRot) {
                heldGroup.rotation.set(hi.aimRot[0], hi.aimRot[1], hi.aimRot[2]);
            }
            if (typeof setHeldStage === "function") {
                const cdMax = Math.max(1, ent.def.rangedCooldown || 40);
                const drawRatio = 1.0 - (ent.rangedCooldown / cdMax);
                const stage = drawRatio >= 0.80 ? 2 : (drawRatio >= 0.55 ? 1 : (drawRatio >= 0.25 ? 0 : -1));
                setHeldStage(stage);
            }
        } else {
            const rideArm = isRiding ? -(Math.PI / 5) : 0;
            if (parts.armR) {
                parts.armR.rotation.x = -legAngle * 0.7 + rideArm + breathX;
                parts.armR.rotation.z = -breathZ;
            }
            if (parts.armL) {
                parts.armL.rotation.x = legAngle * 0.7 + rideArm - breathX;
                parts.armL.rotation.z = breathZ;
            }
            if (heldGroup && hi && hi.idleRot) {
                heldGroup.rotation.set(hi.idleRot[0], hi.idleRot[1], hi.idleRot[2]);
            }
            if (typeof setHeldStage === "function") setHeldStage(-1);
        }
    }
};