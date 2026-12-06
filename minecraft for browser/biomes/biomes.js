"use strict";
import { BLOCK_TYPES } from '../blocks.js';
import { BETA18_IDS } from './beta18_genlayer.js';

/**
 * バイオームID定義（Minecraft Beta 1.8 全8バイオーム ＋ 既存エイリアス互換）
 */
export const BIOME_TYPES = {
    PLAINS: BETA18_IDS.PLAINS,               // 0
    TAIGA: BETA18_IDS.TAIGA,                 // 1
    SNOWY_TUNDRA: BETA18_IDS.TAIGA,          // 1 (後方互換エイリアス)
    FOREST: BETA18_IDS.FOREST,               // 2
    DESERT: BETA18_IDS.DESERT,               // 3
    EXTREME_HILLS: BETA18_IDS.EXTREME_HILLS, // 4
    MOUNTAINS: BETA18_IDS.EXTREME_HILLS,     // 4 (後方互換エイリアス)
    RIVER: BETA18_IDS.RIVER,                 // 5
    OCEAN: BETA18_IDS.OCEAN,                 // 6
    SWAMPLAND: BETA18_IDS.SWAMPLAND,         // 7
    FLOWER_FOREST: BETA18_IDS.FLOWER_FOREST  // 8
};

/**
 * Minecraft Beta 1.8 準拠バイオーム設定
 * - minHeight / maxHeight: Beta 1.8 BiomeGenBase と同等の基準高度・起伏スケール
 * - grassColor / foliageColor: バイオーム着色＆草オーバーレイ用カラー
 */
export const BIOME_CONFIG = {
    [BIOME_TYPES.PLAINS]: {
        id: 0,
        name: 'Plains',
        temperature: 0.8,
        hasPrecipitation: true,
        topBlock: BLOCK_TYPES.GRASS,
        fillerBlock: BLOCK_TYPES.DIRT,
        minHeight: 0.12,
        maxHeight: 0.22,
        baseHeight: 65,
        heightVariation: 4,
        noiseScale: 0.008,
        grassColor: 0x91BD59,
        foliageColor: 0x77AB2F,
        waterColor: 0x3F76E4
    },
    [BIOME_TYPES.TAIGA]: {
        id: 1,
        name: 'Taiga',
        temperature: 0.05,
        hasPrecipitation: true,
        topBlock: BLOCK_TYPES.GRASS,
        fillerBlock: BLOCK_TYPES.DIRT,
        minHeight: 0.20,
        maxHeight: 0.45,
        baseHeight: 66,
        heightVariation: 9,
        noiseScale: 0.011,
        grassColor: 0x86B783,
        foliageColor: 0x68A464,
        waterColor: 0x3D57D6
    },
    [BIOME_TYPES.FOREST]: {
        id: 2,
        name: 'Forest',
        temperature: 0.7,
        hasPrecipitation: true,
        topBlock: BLOCK_TYPES.GRASS,
        fillerBlock: BLOCK_TYPES.DIRT,
        minHeight: 0.16,
        maxHeight: 0.40,
        baseHeight: 66,
        heightVariation: 8,
        noiseScale: 0.012,
        grassColor: 0x79C05A,
        foliageColor: 0x59AE30,
        waterColor: 0x3F76E4
    },
    [BIOME_TYPES.DESERT]: {
        id: 3,
        name: 'Desert',
        temperature: 2.0,
        hasPrecipitation: false,
        topBlock: BLOCK_TYPES.SAND,
        fillerBlock: BLOCK_TYPES.SAND,
        minHeight: 0.12,
        maxHeight: 0.22,
        baseHeight: 65,
        heightVariation: 4,
        noiseScale: 0.008,
        grassColor: 0xBFB755,
        foliageColor: 0xAEA42A,
        waterColor: 0x3F76E4
    },
    [BIOME_TYPES.EXTREME_HILLS]: {
        id: 4,
        name: 'Extreme Hills',
        temperature: 0.2,
        hasPrecipitation: true,
        topBlock: BLOCK_TYPES.GRASS,
        fillerBlock: BLOCK_TYPES.DIRT,
        minHeight: 0.48,
        maxHeight: 1.55,
        baseHeight: 74,
        heightVariation: 30,
        noiseScale: 0.012,
        grassColor: 0x8AB689,
        foliageColor: 0x6DA36B,
        waterColor: 0x3F76E4
    },
    [BIOME_TYPES.RIVER]: {
        id: 5,
        name: 'River',
        temperature: 0.5,
        hasPrecipitation: true,
        topBlock: BLOCK_TYPES.DIRT,
        fillerBlock: BLOCK_TYPES.DIRT,
        minHeight: -0.50,
        maxHeight: 0.08,
        baseHeight: 55,
        heightVariation: 2,
        noiseScale: 0.008,
        grassColor: 0x8EB971,
        foliageColor: 0x71A74D,
        waterColor: 0x3F76E4
    },
    [BIOME_TYPES.OCEAN]: {
        id: 6,
        name: 'Ocean',
        temperature: 0.5,
        hasPrecipitation: true,
        topBlock: BLOCK_TYPES.SAND,
        fillerBlock: BLOCK_TYPES.DIRT,
        minHeight: -1.00,
        maxHeight: 0.30,
        baseHeight: 46,
        heightVariation: 6,
        noiseScale: 0.010,
        grassColor: 0x8EB971,
        foliageColor: 0x71A74D,
        waterColor: 0x3F76E4
    },
    [BIOME_TYPES.SWAMPLAND]: {
        id: 7,
        name: 'Swampland',
        temperature: 0.8,
        hasPrecipitation: true,
        topBlock: BLOCK_TYPES.GRASS,
        fillerBlock: BLOCK_TYPES.DIRT,
        minHeight: -0.14,
        maxHeight: 0.15,
        baseHeight: 61,
        heightVariation: 3,
        noiseScale: 0.010,
        grassColor: 0x6A7039,
        foliageColor: 0x6A7039,
        waterColor: 0x617B64
    },
    [BIOME_TYPES.FLOWER_FOREST]: {
        id: 8,
        name: 'Flower Forest',
        temperature: 0.7,
        hasPrecipitation: true,
        topBlock: BLOCK_TYPES.GRASS,
        fillerBlock: BLOCK_TYPES.DIRT,
        minHeight: 0.16,
        maxHeight: 0.48,
        baseHeight: 67,
        heightVariation: 10,
        noiseScale: 0.012,
        grassColor: 0x79C05A,
        foliageColor: 0x59AE30,
        waterColor: 0x3F76E4
    }
};

export const BIOME_ID_TO_NAME = {
    0: 'Plains',
    1: 'Taiga',
    2: 'Forest',
    3: 'Desert',
    4: 'Extreme Hills',
    5: 'River',
    6: 'Ocean',
    7: 'Swampland',
    8: 'Flower Forest'
};

export const BIOME_COUNT = 9;

// Java Edition Biome#getHeightAdjustedTemperature 準拠定数 (Y=256 上限対応)
export const SNOW_TEMPERATURE_THRESHOLD = 0.15;
const TEMP_LAPSE_START_Y = 64;
const TEMP_LAPSE_PER_BLOCK = 0.05 / 30.0; // 30ブロック上昇で -0.05（Extreme Hills 0.20 -> Y=94で0.15）

// 高地の雪境界線を自然な波打ち(±7〜9ブロック)にする軽量決定論2Dノイズ (-1..+1)
function sampleTemperatureNoise2D(wx, wz) {
    const sx = wx * 0.05;
    const sz = wz * 0.05;
    return (
        Math.sin(sx * 1.13 + sz * 0.47) * 0.5 +
        Math.cos(sx * 0.59 - sz * 1.27) * 0.35 +
        Math.sin((sx + sz) * 0.83) * 0.15
    );
}

/**
 * バイオーム設定とワールド座標 (wx, wy, wz) から高度補正込みの気温を算出する
 */
export function getBiomeTemperatureAt(biome, wy, wx = 0, wz = 0) {
    const baseTemp = (biome && typeof biome.temperature === "number") ? biome.temperature : 0.8;
    if (wy <= TEMP_LAPSE_START_Y) return baseTemp;
    const noiseOffset = sampleTemperatureNoise2D(wx, wz) * 0.015;
    return baseTemp - ((wy - TEMP_LAPSE_START_Y) * TEMP_LAPSE_PER_BLOCK) + noiseOffset;
}

/**
 * 指定気温で雪（降雪・積雪）になるか判定する
 */
export function isSnowyTemperature(temp) {
    return temp < SNOW_TEMPERATURE_THRESHOLD;
}

/**
 * 座標 (wx, wy, wz) が降雪・凍結温度かを判定（境界帯 ±0.016 外は三角関数をスキップ）
 */
export function isSnowyAt(biome, wy, wx = 0, wz = 0) {
    const baseTemp = (biome && typeof biome.temperature === "number") ? biome.temperature : 0.8;
    if (wy <= TEMP_LAPSE_START_Y) return baseTemp < SNOW_TEMPERATURE_THRESHOLD;
    const rawTemp = baseTemp - ((wy - TEMP_LAPSE_START_Y) * TEMP_LAPSE_PER_BLOCK);
    if (rawTemp >= SNOW_TEMPERATURE_THRESHOLD + 0.016) return false;
    if (rawTemp < SNOW_TEMPERATURE_THRESHOLD - 0.016) return true;
    return (rawTemp + sampleTemperatureNoise2D(wx, wz) * 0.015) < SNOW_TEMPERATURE_THRESHOLD;
}

/**
 * 指定バイオーム・座標の降水タイプ ("none" | "rain" | "snow") を返す
 */
export function getPrecipitationAt(biome, wy, wx = 0, wz = 0) {
    if (!biome || biome.hasPrecipitation === false) return "none";
    return isSnowyAt(biome, wy, wx, wz) ? "snow" : "rain";
}

export function determineBiome() {
    return BIOME_CONFIG[BIOME_TYPES.PLAINS];
}