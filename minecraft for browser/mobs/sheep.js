"use strict";

// Minecraft Java Edition DyeColor.java 準拠 16色パレット (0..15)
export const SHEEP_COLORS = Object.freeze([
    Object.freeze({ id: 0, name: "white", woolKey: "WHITE_WOOL", dyeKey: "WHITE_DYE", hex: 0xF9FFFE }),
    Object.freeze({ id: 1, name: "orange", woolKey: "ORANGE_WOOL", dyeKey: "ORANGE_DYE", hex: 0xF9801D }),
    Object.freeze({ id: 2, name: "magenta", woolKey: "MAGENTA_WOOL", dyeKey: "MAGENTA_DYE", hex: 0xC74EBD }),
    Object.freeze({ id: 3, name: "light_blue", woolKey: "LIGHT_BLUE_WOOL", dyeKey: "LIGHT_BLUE_DYE", hex: 0x3AB3DA }),
    Object.freeze({ id: 4, name: "yellow", woolKey: "YELLOW_WOOL", dyeKey: "YELLOW_DYE", hex: 0xFED83D }),
    Object.freeze({ id: 5, name: "lime", woolKey: "LIME_WOOL", dyeKey: "LIME_DYE", hex: 0x80C71F }),
    Object.freeze({ id: 6, name: "pink", woolKey: "PINK_WOOL", dyeKey: "PINK_DYE", hex: 0xF38BAA }),
    Object.freeze({ id: 7, name: "gray", woolKey: "GRAY_WOOL", dyeKey: "GRAY_DYE", hex: 0x474F52 }),
    Object.freeze({ id: 8, name: "light_gray", woolKey: "LIGHT_GRAY_WOOL", dyeKey: "LIGHT_GRAY_DYE", hex: 0x9D9D97 }),
    Object.freeze({ id: 9, name: "cyan", woolKey: "CYAN_WOOL", dyeKey: "CYAN_DYE", hex: 0x169C9C }),
    Object.freeze({ id: 10, name: "purple", woolKey: "PURPLE_WOOL", dyeKey: "PURPLE_DYE", hex: 0x8932B8 }),
    Object.freeze({ id: 11, name: "blue", woolKey: "BLUE_WOOL", dyeKey: "BLUE_DYE", hex: 0x3C44AA }),
    Object.freeze({ id: 12, name: "brown", woolKey: "BROWN_WOOL", dyeKey: "BROWN_DYE", hex: 0x835432 }),
    Object.freeze({ id: 13, name: "green", woolKey: "GREEN_WOOL", dyeKey: "GREEN_DYE", hex: 0x5E7C16 }),
    Object.freeze({ id: 14, name: "red", woolKey: "RED_WOOL", dyeKey: "RED_DYE", hex: 0xB02E26 }),
    Object.freeze({ id: 15, name: "black", woolKey: "BLACK_WOOL", dyeKey: "BLACK_DYE", hex: 0x1D1D21 })
]);

// Java Edition Sheep#getRandomSheepColor 完全準拠 (白81.836% / 黒5% / 灰5% / 薄灰5% / 茶3% / ピンク0.164%)
export function rollNaturalSheepColor() {
    const r = Math.random() * 100.0;
    if (r < 5.0) return 15;
    if (r < 10.0) return 7;
    if (r < 15.0) return 8;
    if (r < 18.0) return 12;
    if (r < 18.164) return 6;
    return 0;
}

// 羊 (SheepModel.java + SheepFurModel.java - 64x64統合版 / 64x32+sheep_fur.png 両対応)
export const SHEEP_DEF = {
    id: "minecraft:sheep",
    name: "Sheep",
    category: "creature",
    modelType: "quadruped",
    width: 0.9,
    height: 1.3,
    eyeHeight: 1.235,
    shadowRadius: 0.7,
    maxHealth: 8.0,
    moveSpeed: 0.23,
    jumpSpeed: 0.42,
    aiType: "wander",
    lookRange: 6.0,
    fleeOnHurt: true,
    canDespawn: false,
    spawnWeight: 12,
    spawnGroupMin: 2,
    spawnGroupMax: 4,
    texture: "textures/entity/sheep/sheep.tga",
    overlayTint: 0xffffff,
    defaultTexSize: [64, 64],
    breedItems: ["WHEAT"],
    xpReward: [1, 3],
    drops: [{ key: "WHITE_WOOL", min: 1, max: 1 }],
    parts: [
        // 素体 (sheep.png 上半分 y=0..31)
        { role: "head", pivot: [0, 18, 8], offset: [0, 1, 2], pxSize: [6, 6, 8], uv: [0, 0], color: 0xe6d4be },
        { role: "body", pivot: [0, 19, -2], offset: [0, 2, 4], pxSize: [8, 16, 6], uv: [28, 8], rotX: Math.PI / 2, color: 0xf2f2f2 },
        { role: "legFR", pivot: [-3, 12, 5], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0xdcc7ae },
        { role: "legFL", pivot: [3, 12, 5], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0xdcc7ae },
        { role: "legBR", pivot: [-3, 12, -7], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0xdcc7ae },
        { role: "legBL", pivot: [3, 12, -7], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0xdcc7ae },
        // 羊毛コート (64x64 sheep.png 下半分 y=32..63 または 64x32 sheep_fur.png を自動適用)
        { role: "furHead", parent: "head", overlay: true, offset: [0, 1, 1], pxSize: [6, 6, 6], uv: [0, 0], uv64: [0, 32], inflate: 0.6, color: 0xffffff },
        { role: "furBody", parent: "body", overlay: true, offset: [0, 2, 4], pxSize: [8, 16, 6], uv: [28, 8], uv64: [28, 40], inflate: 1.75, color: 0xffffff },
        { role: "furLegFR", parent: "legFR", overlay: true, offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], uv64: [0, 48], inflate: 0.5, color: 0xffffff },
        { role: "furLegFL", parent: "legFL", overlay: true, offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], uv64: [0, 48], inflate: 0.5, color: 0xffffff },
        { role: "furLegBR", parent: "legBR", overlay: true, offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], uv64: [0, 48], inflate: 0.5, color: 0xffffff },
        { role: "furLegBL", parent: "legBL", overlay: true, offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], uv64: [0, 48], inflate: 0.5, color: 0xffffff }
    ]
};