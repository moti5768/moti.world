"use strict";

/* ======================================================
   【バイオーム気温・降雪・凍結判定 共通モジュール】(biomes/biome_climate.js)
   - Three.js 非依存のため、メインスレッド / 装飾Worker / 天候システムで完全共有
   - Java Edition Biome#getHeightAdjustedTemperature 準拠 (Y=256 上限対応)
   ====================================================== */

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