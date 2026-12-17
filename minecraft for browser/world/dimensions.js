"use strict";

/* ======================================================
   【ディメンション＆ワールドタイプ定義レジストリ】(world/dimensions.js)
   - Overworld / Old Nether (Hell) / The End の環境・空・光・座標倍率を一元管理
   - World Types: default / flat / flat_redstone / void
   ====================================================== */

export const DIMENSION_IDS = Object.freeze({
    OVERWORLD: "overworld",
    NETHER: "nether",
    THE_END: "the_end"
});

export const WORLD_TYPE_IDS = Object.freeze({
    DEFAULT: "default",
    FLAT: "flat",
    FLAT_REDSTONE: "flat_redstone",
    VOID: "void"
});

export const DIMENSION_CONFIGS = Object.freeze({
    [DIMENSION_IDS.OVERWORLD]: Object.freeze({
        id: DIMENSION_IDS.OVERWORLD,
        displayName: "Overworld",
        hasSkyLight: true,
        ambientLight: 0.0,
        hasCeiling: false,
        hasWeather: true,
        hasClouds: true,
        hasCelestials: true,
        seaLevel: 62,
        coordScale: 1.0,
        fixedBiomeId: -1,
        skyColor: 0x78A7FF,
        fogColor: 0xC0D8FF,
        voidColor: 0x182540,
        maxFogDist: 0,
        minFogNear: 0,
        skyLightFloor: 0.12,
        bedExplodes: false,
        waterVaporizes: false
    }),
    [DIMENSION_IDS.NETHER]: Object.freeze({
        id: DIMENSION_IDS.NETHER,
        displayName: "The Nether (Hell)",
        hasSkyLight: false,
        ambientLight: 0.14,
        hasCeiling: true,
        hasWeather: false,
        hasClouds: false,
        hasCelestials: false,
        seaLevel: 31,
        coordScale: 8.0,
        fixedBiomeId: 9,
        skyColor: 0x330808,
        fogColor: 0x330808,
        voidColor: 0x200404,
        maxFogDist: 96,
        minFogNear: 10,
        skyLightFloor: 0.0,
        bedExplodes: true,
        waterVaporizes: true
    }),
    [DIMENSION_IDS.THE_END]: Object.freeze({
        id: DIMENSION_IDS.THE_END,
        displayName: "The End",
        hasSkyLight: false,
        ambientLight: 0.24,
        hasCeiling: false,
        hasWeather: false,
        hasClouds: false,
        hasCelestials: false,
        seaLevel: 0,
        coordScale: 1.0,
        fixedBiomeId: 10,
        skyColor: 0x0b0812,
        fogColor: 0x161020,
        voidColor: 0x050308,
        maxFogDist: 160,
        minFogNear: 16,
        skyLightFloor: 0.22,
        bedExplodes: true,
        waterVaporizes: false
    })
});

export const WORLD_TYPE_CONFIGS = Object.freeze({
    [WORLD_TYPE_IDS.DEFAULT]: Object.freeze({
        id: WORLD_TYPE_IDS.DEFAULT,
        label: "通常 (Default)",
        fixedBiomeId: -1,
        defaultSpawnY: 69
    }),
    [WORLD_TYPE_IDS.FLAT]: Object.freeze({
        id: WORLD_TYPE_IDS.FLAT,
        label: "スーパーフラット (Flat)",
        fixedBiomeId: 0,
        defaultSpawnY: 4.05
    }),
    [WORLD_TYPE_IDS.FLAT_REDSTONE]: Object.freeze({
        id: WORLD_TYPE_IDS.FLAT_REDSTONE,
        label: "フラット・回路実験用 (Redstone Ready)",
        fixedBiomeId: 3,
        defaultSpawnY: 56.05
    }),
    [WORLD_TYPE_IDS.VOID]: Object.freeze({
        id: WORLD_TYPE_IDS.VOID,
        label: "奈落 (Void)",
        fixedBiomeId: 0,
        defaultSpawnY: 64.05
    })
});

export function normalizeDimension(dim) {
    if (dim === DIMENSION_IDS.NETHER || dim === "the_nether") return DIMENSION_IDS.NETHER;
    if (dim === DIMENSION_IDS.THE_END || dim === "end") return DIMENSION_IDS.THE_END;
    return DIMENSION_IDS.OVERWORLD;
}

export function getDimensionConfig(dim) {
    return DIMENSION_CONFIGS[normalizeDimension(dim)] || DIMENSION_CONFIGS[DIMENSION_IDS.OVERWORLD];
}

export function normalizeWorldType(wt) {
    if (wt && WORLD_TYPE_CONFIGS[wt]) return wt;
    return WORLD_TYPE_IDS.DEFAULT;
}

export function getWorldTypeConfig(wt) {
    return WORLD_TYPE_CONFIGS[normalizeWorldType(wt)] || WORLD_TYPE_CONFIGS[WORLD_TYPE_IDS.DEFAULT];
}

export function listWorldTypes() {
    return Object.values(WORLD_TYPE_CONFIGS);
}