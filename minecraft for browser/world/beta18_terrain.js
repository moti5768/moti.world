"use strict";
import { createBeta18BiomeGenerator, BETA18_IDS } from '../biomes/beta18_genlayer.js';

/* ======================================================
   【Minecraft Beta 1.8 準拠 3D密度地形エンジン】(world/beta18_terrain.js)
   - ChunkProviderGenerate 準拠: 5x17x5 密度グリッド + 4x8x4 トリリニア補間
   - 5x5 パラボリック重み (10 / sqrt(dx^2 + dz^2 + 0.2)) によるバイオーム高度ブレンド
   - Extreme Hills の雄大な丘陵・絶壁・オーバーハングと、なだらかな平原・浅瀬湿地・深海を両立
   - replaceBlocksForBiome 準拠の表土置換（上向き面は草・土、絶壁や天井は石が自然露出）
   - メインスレッド(script.js) / Web Worker(terrain_worker.js) 100% 共有
   ====================================================== */

// 5x5 パラボリック重みテーブル（本家 Beta 1.8 parabolicField 準拠）
const PARABOLIC_WEIGHTS = new Float32Array(25);
for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
        PARABOLIC_WEIGHTS[(dx + 2) * 5 + (dz + 2)] = 10.0 / Math.sqrt(dx * dx + dz * dz + 0.2);
    }
}

const CAVE_SCALE_XZ = 0.02;
const CAVE_SCALE_Y = 0.025;
const CAVE_THRESHOLD = 0.08;
const OFF_X = 1234 * CAVE_SCALE_XZ;
const OFF_Y = 5678 * CAVE_SCALE_Y;
const OFF_Z = 9101 * CAVE_SCALE_XZ;

const D_SX = 5;
const D_SY = 17; // 0..16 -> Y=0..128 (8ブロック間隔)
const D_SZ = 5;

const C_SX = 5;
const C_SY = 33; // 0..32 -> Y=0..128 (4ブロック間隔・洞窟ノイズ補間用)
const C_SZ = 5;

// Minecraft Java Edition (BiomeDecorator / WorldGenMinable) 準拠の鉱脈・地下ポケット設定
const ORE_VEIN_SPECS = [
    { key: "DIRT", size: 33, count: 10, minY: 0, maxY: 128, triangular: false, salt: 0x10101 },
    { key: "GRAVEL", size: 33, count: 8, minY: 0, maxY: 128, triangular: false, salt: 0x20203 },
    { key: "COAL_ORE", size: 17, count: 20, minY: 0, maxY: 128, triangular: false, salt: 0x30305 },
    { key: "IRON_ORE", size: 9, count: 20, minY: 0, maxY: 64, triangular: false, salt: 0x40407 },
    { key: "GOLD_ORE", size: 9, count: 2, minY: 0, maxY: 32, triangular: false, salt: 0x5050B },
    { key: "REDSTONE_ORE", size: 8, count: 8, minY: 0, maxY: 16, triangular: false, salt: 0x6060D },
    { key: "DIAMOND_ORE", size: 8, count: 1, minY: 0, maxY: 16, triangular: false, salt: 0x6860F },
    { key: "LAPIS_ORE", size: 7, count: 1, minY: 0, maxY: 32, triangular: true, salt: 0x70711 }
];

const INV_2_32 = 1.0 / 4294967296.0;

let _veinRngState = 0;

function seedVeinRng(cx, cz, seedMix, salt) {
    _veinRngState = (Math.imul(cx | 0, 374761393) ^ Math.imul(cz | 0, 668265263) ^ (seedMix | 0) ^ (salt | 0)) | 0;
}

function nextVeinRng() {
    _veinRngState = (_veinRngState + 0x6D2B79F5) | 0;
    let t = Math.imul(_veinRngState ^ (_veinRngState >>> 15), 1 | _veinRngState);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0);
}

// 鉱脈サイズ別 sin((l / size) * PI) 事前計算キャッシュ（ゼロ再計算・元式とビット一致）
const _oreSinCache = new Map();
function getOreSinTable(size) {
    let tbl = _oreSinCache.get(size);
    if (tbl !== undefined) return tbl;
    tbl = new Float64Array(size + 1);
    for (let l = 0; l <= size; l++) {
        tbl[l] = Math.sin((l / size) * Math.PI);
    }
    _oreSinCache.set(size, tbl);
    return tbl;
}

/**
 * Java Edition WorldGenMinable#generate 準拠の楕円体スイープ鉱脈を outData（自チャンク範囲）へ書き込む
 */
function carveOreVeinInChunk(outData, baseX, baseZ, startX, startY, startZ, size, oreId, stoneId) {
    const angle = (nextVeinRng() * INV_2_32) * Math.PI;
    const dxSpan = Math.sin(angle) * size * 0.125;
    const dzSpan = Math.cos(angle) * size * 0.125;
    const x1 = startX + 0.5 + dxSpan;
    const x2 = startX + 0.5 - dxSpan;
    const z1 = startZ + 0.5 + dzSpan;
    const z2 = startZ + 0.5 - dzSpan;
    const y1 = startY + ((nextVeinRng() % 3) | 0) - 2;
    const y2 = startY + ((nextVeinRng() % 3) | 0) - 2;
    const sinTbl = getOreSinTable(size);
    const invSize = 1.0 / size;
    const scaleBase = size * 0.0625;

    for (let l = 0; l <= size; l++) {
        const t = l * invSize;
        const vx = x1 + (x2 - x1) * t;
        const vy = y1 + (y2 - y1) * t;
        const vz = z1 + (z2 - z1) * t;
        const scale = (nextVeinRng() * INV_2_32) * scaleBase;
        const rad = ((sinTbl[l] + 1.0) * scale + 1.0) * 0.5;
        if (rad <= 0) continue;

        const minBx = Math.max(baseX, Math.floor(vx - rad));
        const maxBx = Math.min(baseX + 15, Math.floor(vx + rad));
        if (minBx > maxBx) continue;

        const minBz = Math.max(baseZ, Math.floor(vz - rad));
        const maxBz = Math.min(baseZ + 15, Math.floor(vz + rad));
        if (minBz > maxBz) continue;

        const minBy = Math.max(1, Math.floor(vy - rad));
        const maxBy = Math.min(126, Math.floor(vy + rad));
        if (minBy > maxBy) continue;

        const invRad = 1.0 / rad;

        for (let bx = minBx; bx <= maxBx; bx++) {
            const ndx = (bx + 0.5 - vx) * invRad;
            const ndx2 = ndx * ndx;
            if (ndx2 >= 1.0) continue;
            const xOff = (bx - baseX) << 12;

            for (let by = minBy; by <= maxBy; by++) {
                const ndy = (by + 0.5 - vy) * invRad;
                const nxy2 = ndx2 + ndy * ndy;
                if (nxy2 >= 1.0) continue;

                for (let bz = minBz; bz <= maxBz; bz++) {
                    const ndz = (bz + 0.5 - vz) * invRad;
                    if (nxy2 + ndz * ndz >= 1.0) continue;

                    const idx = xOff | ((bz - baseZ) << 8) | by;
                    if (outData[idx] === stoneId) {
                        outData[idx] = oreId;
                    }
                }
            }
        }
    }
}

function fade(t) {
    const t3 = t * t * t;
    return t3 * (t * (t * 6 - 15) + 10);
}

function lerp(a, b, t) {
    return a + t * (b - a);
}

function clamp01(v) {
    return v < 0 ? 0 : (v > 1 ? 1 : v);
}

function grad2D(hash, x, y) {
    const v = (hash & 1) === 0 ? x : y;
    const u = (hash & 2) === 0 ? y : x;
    return (((hash & 4) === 0 ? -v : v) + ((hash & 8) === 0 ? -2.0 * u : 2.0 * u));
}

function grad3D(hash, x, y, z) {
    const h = hash & 15;
    const u = h < 8 ? x : y;
    const v = h < 4 ? y : (h === 12 || h === 14 ? x : z);
    return ((h & 1) === 0 ? u : -u) + ((h & 2) === 0 ? v : -v);
}

export function createBeta18TerrainEngine() {
    const p = new Uint8Array(512);
    const biomeGen = createBeta18BiomeGenerator(0, 4);
    const densityGrid = new Float32Array(D_SX * D_SY * D_SZ);
    const caveN1Grid = new Float32Array(C_SX * C_SY * C_SZ);
    const caveN2Grid = new Float32Array(C_SX * C_SY * C_SZ);
    const caveN2Stamp = new Uint32Array(C_SX * C_SY * C_SZ);
    let caveN2StampVal = 1;
    const colTopYMap = new Int16Array(256);
    const colCaveMaxYMap = new Int16Array(256);
    let currentSeed = 0;

    function perlin2D(x, y) {
        const xi = x >= 0 ? (x | 0) : (x === (x | 0) ? (x | 0) : (x | 0) - 1);
        const yi = y >= 0 ? (y | 0) : (y === (y | 0) ? (y | 0) : (y | 0) - 1);

        const X = xi & 255;
        const Y = yi & 255;
        const xf = x - xi;
        const yf = y - yi;
        const u = fade(xf);
        const v = fade(yf);

        const aa = p[p[X] + Y];
        const ab = p[p[X] + Y + 1];
        const ba = p[p[X + 1] + Y];
        const bb = p[p[X + 1] + Y + 1];

        return lerp(
            lerp(grad2D(aa, xf, yf), grad2D(ba, xf - 1, yf), u),
            lerp(grad2D(ab, xf, yf - 1), grad2D(bb, xf - 1, yf - 1), u),
            v
        );
    }

    function fractal2D(x, z, octaves = 3, persistence = 0.5) {
        let total = 0.0;
        let amp = 1.0;
        let f = 1.0;
        let maxA = 0.0;
        for (let i = 0; i < octaves; i++) {
            total += perlin2D(x * f, z * f) * amp;
            maxA += amp;
            amp *= persistence;
            f *= 2.0;
        }
        return total / maxA;
    }

    function perlin3D(x, y, z) {
        const xi = x >= 0 ? (x | 0) : (x === (x | 0) ? (x | 0) : (x | 0) - 1);
        const yi = y >= 0 ? (y | 0) : (y === (y | 0) ? (y | 0) : (y | 0) - 1);
        const zi = z >= 0 ? (z | 0) : (z === (z | 0) ? (z | 0) : (z | 0) - 1);

        const X = xi & 255;
        const Y = yi & 255;
        const Z = zi & 255;
        const xf = x - xi;
        const yf = y - yi;
        const zf = z - zi;

        const u = fade(xf);
        const v = fade(yf);
        const w = fade(zf);
        const xf1 = xf - 1;
        const yf1 = yf - 1;
        const zf1 = zf - 1;

        const A = (p[X] + Y) & 255;
        const AA = (p[A] + Z) & 255;
        const AB = (p[A + 1] + Z) & 255;
        const B = (p[X + 1] + Y) & 255;
        const BA = (p[B] + Z) & 255;
        const BB = (p[B + 1] + Z) & 255;

        return lerp(
            lerp(
                lerp(grad3D(p[AA], xf, yf, zf), grad3D(p[BA], xf1, yf, zf), u),
                lerp(grad3D(p[AB], xf, yf1, zf), grad3D(p[BB], xf1, yf1, zf), u),
                v
            ),
            lerp(
                lerp(grad3D(p[AA + 1], xf, yf, zf1), grad3D(p[BA + 1], xf1, yf, zf1), u),
                lerp(grad3D(p[AB + 1], xf, yf1, zf1), grad3D(p[BB + 1], xf1, yf1, zf1), u),
                v
            ),
            w
        );
    }

    function fractal3D(x, y, z, octaves = 3, persistence = 0.5) {
        let total = 0.0;
        let amp = 1.0;
        let f = 1.0;
        let maxA = 0.0;
        for (let i = 0; i < octaves; i++) {
            total += perlin3D(x * f, y * f, z * f) * amp;
            maxA += amp;
            amp *= persistence;
            f *= 2.0;
        }
        return total / maxA;
    }

    function isCave(y, surfaceHeight, nx, ny, nz) {
        const depth = (surfaceHeight - y) | 0;
        if (depth <= 0) return false;

        let currentThreshold = CAVE_THRESHOLD;
        if (depth < 5) {
            currentThreshold *= (depth * 0.16 + 0.6);
        }

        const n1 = perlin3D(nx, ny, nz);
        if (n1 >= currentThreshold || n1 <= -currentThreshold) return false;

        const absN1 = n1 < 0 ? -n1 : n1;
        const remaining = currentThreshold - absN1;
        const n2 = perlin3D(nx + OFF_X, ny + OFF_Y, nz + OFF_Z);

        return n2 < remaining && n2 > -remaining;
    }

    function setSeed(seedNum) {
        currentSeed = seedNum >>> 0;
        let s = currentSeed;
        const nextRand = () => {
            s |= 0;
            s = (s + 0x6D2B79F5) | 0;
            let t = Math.imul(s ^ (s >>> 15), 1 | s);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };

        const base = new Uint8Array(256);
        for (let i = 0; i < 256; i++) base[i] = i;
        for (let i = 255; i > 0; i--) {
            const j = (nextRand() * (i + 1)) | 0;
            const tmp = base[i];
            base[i] = base[j];
            base[j] = tmp;
        }
        for (let i = 0; i < 256; i++) {
            p[i] = p[i + 256] = base[i];
        }

        biomeGen.setSeed(currentSeed);
    }

    function getBiomeIdAt(wx, wz) {
        return biomeGen.getBiomeIdAt(wx, wz);
    }

    function getBiomeArea(areaX, areaZ, areaW, areaH) {
        return biomeGen.getArea(areaX, areaZ, areaW, areaH);
    }

    function getApproxHeightAt(wx, wz, biomeList) {
        const bId = biomeGen.getBiomeIdAt(wx, wz);
        const b = biomeList[bId] || biomeList[0];
        const minH = b.minHeight !== undefined ? b.minHeight : 0.12;
        const maxH = b.maxHeight !== undefined ? b.maxHeight : 0.25;
        const n = fractal2D(wx * 0.01, wz * 0.01, 3);
        return (63.0 + minH * 17.0 + n * maxH * 14.0) | 0;
    }

    /**
     * 16x256x16 チャンクの基本地形（3D密度地形＋表土置換＋洞窟＋岩盤＋鉱石）を一括生成
     */
    function generateChunkBaseTerrain(cx, cz, outData, seaLevel, blockIds, biomeList) {
        outData.fill(0);

        const baseX = (cx << 4) | 0;
        const baseZ = (cz << 4) | 0;
        const {
            SKY, STONE, DIRT, SAND, SANDSTONE, WATER, LAVA, BEDROCK, GRAVEL,
            COAL_ORE, IRON_ORE, GOLD_ORE, REDSTONE_ORE, LAPIS_ORE, EMERALD_ORE
        } = blockIds;

        // 1. 33x33 領域の Beta 1.8 バイオームIDを一括取得（5x5パラボリック補間と内部16x16参照を共有）
        const areaBiomes = biomeGen.getArea(baseX - 8, baseZ - 8, 33, 33);

        // 2. 5x17x5 3D密度グリッドの計算（本家 Beta 1.8 initializeNoiseField 準拠）
        for (let gx = 0; gx < D_SX; gx++) {
            const wx = baseX + (gx << 2);
            for (let gz = 0; gz < D_SZ; gz++) {
                const wz = baseZ + (gz << 2);

                const centerBiomeId = areaBiomes[(gz * 4 + 8) * 33 + (gx * 4 + 8)];
                const centerBiome = biomeList[centerBiomeId] || biomeList[0];
                const centerMin = centerBiome.minHeight;

                // 5x5 パラボリック重み付きバイオーム高度ブレンディング（高い山が海を不自然に引き上げない本家補正付き）
                let wSum = 0.0;
                let minSum = 0.0;
                let maxSum = 0.0;
                let wIdx = 0;

                for (let dx = -2; dx <= 2; dx++) {
                    const ax = (gx + dx) * 4 + 8;
                    for (let dz = -2; dz <= 2; dz++) {
                        const az = (gz + dz) * 4 + 8;
                        const nb = biomeList[areaBiomes[az * 33 + ax]] || biomeList[0];
                        let w = PARABOLIC_WEIGHTS[wIdx++] / (nb.minHeight + 2.0);
                        if (nb.minHeight > centerMin) w *= 0.5;
                        minSum += nb.minHeight * w;
                        maxSum += nb.maxHeight * w;
                        wSum += w;
                    }
                }

                const blendedMin = minSum / wSum;
                const blendedMax = maxSum / wSum;

                // 低周波の地形うねり（depthNoise）
                const depthNoise = fractal2D(wx * 0.0032 + 31.7, wz * 0.0032 + 89.1, 2);
                const baseY = 63.0 + blendedMin * 17.0 + depthNoise * (2.5 + blendedMax * 8.0);
                const ampScale = 3.6 + blendedMax * 16.5;

                const colBase = (gx * D_SZ + gz) * D_SY;

                for (let gy = 0; gy < D_SY; gy++) {
                    const wy = gy << 3; // 0, 8, 16, ..., 128

                    // 本家 Beta 1.8 の 3D セレクター（大地形 low + 細部崖 high を selector で補間）
                    const nLow = fractal3D(wx * 0.011, wy * 0.020, wz * 0.011, 3);
                    const nHigh = fractal3D(wx * 0.023 + 113.5, wy * 0.032, wz * 0.023 + 227.3, 3);
                    const nSel = clamp01(0.5 + perlin3D(wx * 0.0075 + 53.1, wy * 0.015, wz * 0.0075 + 79.7) * 1.45);
                    const terrainNoise = lerp(nLow, nHigh, nSel);

                    const dy = wy - baseY;
                    let falloff = dy / ampScale;
                    // 基準高度より下側は密度を強く保ち、上側の Extreme Hills ではオーバーハングを形成
                    if (dy < 0) falloff *= 2.3;

                    let density = terrainNoise * 1.65 - falloff;

                    // 天井（Y=112..128）で滑らかに空へ収束、最下層（Y=0..8）は必ず固体
                    if (gy > 13) {
                        const topT = (gy - 13) / 3.0;
                        density = density * (1.0 - topT) - 10.0 * topT;
                    } else if (gy === 0) {
                        density += 12.0;
                    }

                    densityGrid[colBase + gy] = density;
                }
            }
        }

        // 3. 4x8x4 トリリニア補間による STONE / WATER / SKY の一括充填（凸包早期スキップ＋fill一括書き込み）
        const invX = 0.25;
        const invY = 0.125;
        const invZ = 0.25;

        for (let gx = 0; gx < 4; gx++) {
            const xBase = gx << 2;
            for (let gz = 0; gz < 4; gz++) {
                const zBase = gz << 2;
                const c00 = (gx * D_SZ + gz) * D_SY;
                const c01 = (gx * D_SZ + (gz + 1)) * D_SY;
                const c10 = ((gx + 1) * D_SZ + gz) * D_SY;
                const c11 = ((gx + 1) * D_SZ + (gz + 1)) * D_SY;

                for (let gy = 0; gy < 16; gy++) {
                    const yBase = gy << 3;
                    let d00 = densityGrid[c00 + gy];
                    let d01 = densityGrid[c01 + gy];
                    let d10 = densityGrid[c10 + gy];
                    let d11 = densityGrid[c11 + gy];
                    const u00 = densityGrid[c00 + gy + 1];
                    const u01 = densityGrid[c01 + gy + 1];
                    const u10 = densityGrid[c10 + gy + 1];
                    const u11 = densityGrid[c11 + gy + 1];

                    // 8隅すべてが > 0 なら内部 128 ブロックすべて STONE で確定
                    if (d00 > 0.0 && d01 > 0.0 && d10 > 0.0 && d11 > 0.0 && u00 > 0.0 && u01 > 0.0 && u10 > 0.0 && u11 > 0.0) {
                        const yEndFill = yBase + 8;
                        for (let lx = 0; lx < 4; lx++) {
                            const xShift = (xBase + lx) << 12;
                            for (let lz = 0; lz < 4; lz++) {
                                const colStart = xShift | ((zBase + lz) << 8);
                                outData.fill(STONE, colStart + yBase, colStart + yEndFill);
                            }
                        }
                        continue;
                    }

                    // 8隅すべてが <= 0 なら内部 128 ブロックすべて非固体（海面超は完全スキップ、海面以下は WATER 一括充填）
                    if (d00 <= 0.0 && d01 <= 0.0 && d10 <= 0.0 && d11 <= 0.0 && u00 <= 0.0 && u01 <= 0.0 && u10 <= 0.0 && u11 <= 0.0) {
                        if (yBase <= seaLevel) {
                            const yEndWater = (yBase + 8 <= seaLevel + 1) ? (yBase + 8) : (seaLevel + 1);
                            for (let lx = 0; lx < 4; lx++) {
                                const xShift = (xBase + lx) << 12;
                                for (let lz = 0; lz < 4; lz++) {
                                    const colStart = xShift | ((zBase + lz) << 8);
                                    outData.fill(WATER, colStart + yBase, colStart + yEndWater);
                                }
                            }
                        }
                        continue;
                    }

                    const stepY00 = (u00 - d00) * invY;
                    const stepY01 = (u01 - d01) * invY;
                    const stepY10 = (u10 - d10) * invY;
                    const stepY11 = (u11 - d11) * invY;

                    for (let ly = 0; ly < 8; ly++) {
                        const y = yBase + ly;
                        let dx0 = d00;
                        let dx1 = d01;
                        const stepX0 = (d10 - d00) * invX;
                        const stepX1 = (d11 - d01) * invX;

                        for (let lx = 0; lx < 4; lx++) {
                            const xOff = ((xBase + lx) << 12) | y;
                            let val = dx0;
                            const stepZ = (dx1 - dx0) * invZ;

                            for (let lz = 0; lz < 4; lz++) {
                                const idx = xOff | ((zBase + lz) << 8);
                                if (val > 0.0) {
                                    outData[idx] = STONE;
                                } else if (y <= seaLevel) {
                                    outData[idx] = WATER;
                                }
                                val += stepZ;
                            }
                            dx0 += stepX0;
                            dx1 += stepX1;
                        }
                        d00 += stepY00;
                        d01 += stepY01;
                        d10 += stepY10;
                        d11 += stepY11;
                    }
                }
            }
        }

        // 4. Beta 1.8 準拠 replaceBlocksForBiome（上空スキップ ＋ 表土・海底置換 ＋ 岩盤層 Y=0..4）
        const seedMix = currentSeed | 0;
        const scaleXZ = CAVE_SCALE_XZ;
        const scaleY = CAVE_SCALE_Y;
        let chunkMaxCaveY = 0;
        let hasExtremeHills = false;

        for (let x = 0; x < 16; x = (x + 1) | 0) {
            const worldX = (baseX + x) | 0;
            const xOff = (x << 12) | 0;
            const xMap = (x << 4) | 0;

            for (let z = 0; z < 16; z = (z + 1) | 0) {
                const worldZ = (baseZ + z) | 0;
                const xzOff = (xOff | (z << 8)) | 0;

                const bId = areaBiomes[(z + 8) * 33 + (x + 8)];
                if (bId === BETA18_IDS.EXTREME_HILLS) hasExtremeHills = true;
                const biome = biomeList[bId] || biomeList[0];
                const isDesert = (bId === BETA18_IDS.DESERT);
                const isOceanOrRiver = (bId === BETA18_IDS.OCEAN || bId === BETA18_IDS.RIVER);

                let colHash = (Math.imul(worldX, 374761393) ^ Math.imul(worldZ, 668265263) ^ seedMix) | 0;
                colHash = (Math.imul(colHash ^ (colHash >>> 13), 1274126177)) >>> 0;
                const bedrockTopY = 1 + (colHash & 3);
                const surfDepth = 3 + ((colHash >>> 4) & 1); // 3〜4マスの表土層

                const topBlock = biome.topBlock | 0;
                const fillerBlock = biome.fillerBlock | 0;

                // 上空の完全空気帯を一気にスキップ
                let y = 127;
                while (y >= 1 && outData[xzOff | y] === SKY) y = (y - 1) | 0;

                let runDepth = -1;
                let sandstoneRemain = 0;
                let topSolidY = 0;

                for (; y >= 1; y = (y - 1) | 0) {
                    const idx = (xzOff | y) | 0;
                    const cur = outData[idx];

                    if (cur === SKY || cur === WATER) {
                        runDepth = -1;
                        sandstoneRemain = 0;
                        continue;
                    }

                    if (cur === STONE) {
                        if (topSolidY === 0) topSolidY = y;

                        if (runDepth === -1) {
                            runDepth = surfDepth;
                            const above = outData[(xzOff | (y + 1)) | 0];
                            if (y >= seaLevel - 1 && above === SKY) {
                                outData[idx] = topBlock;
                            } else {
                                outData[idx] = isOceanOrRiver ? (((colHash >>> 8) & 3) === 0 ? DIRT : SAND) : fillerBlock;
                            }
                        } else if (runDepth > 0) {
                            runDepth--;
                            outData[idx] = fillerBlock;
                            if (runDepth === 0 && isDesert) {
                                sandstoneRemain = 2 + ((colHash >>> 10) & 2);
                            }
                        } else if (sandstoneRemain > 0) {
                            sandstoneRemain--;
                            outData[idx] = SANDSTONE;
                        }
                    }
                }

                const colIdx = xMap | z;
                colTopYMap[colIdx] = topSolidY;
                const caveMaxY = (topSolidY <= seaLevel) ? (topSolidY - 3) : topSolidY;
                colCaveMaxYMap[colIdx] = caveMaxY;
                if (caveMaxY > chunkMaxCaveY) chunkMaxCaveY = caveMaxY;

                // 岩盤層 (Y=0..bedrockTopY)
                for (let by = 0; by <= bedrockTopY; by = (by + 1) | 0) {
                    outData[xzOff | by] = BEDROCK;
                }
            }
        }

        // 5. 高速 4x4x4 粗グリッド補間 ＋ 凸包早期スキップ ＋ n2 遅延評価による洞窟カービング（境界シームレス）
        if (chunkMaxCaveY > 5) {
            const maxGy = Math.min(32, (chunkMaxCaveY + 3) >> 2);

            // n1 のみ先行計算し、n2 は n1 凸包チェックを通過したセルの頂点だけオンデマンド計算
            for (let gx = 0; gx < C_SX; gx++) {
                const nx = (baseX + (gx << 2)) * scaleXZ;
                for (let gz = 0; gz < C_SZ; gz++) {
                    const nz = (baseZ + (gz << 2)) * scaleXZ;
                    const colBase = (gx * C_SZ + gz) * C_SY;
                    for (let gy = 1; gy <= maxGy; gy++) {
                        caveN1Grid[colBase + gy] = perlin3D(nx, (gy << 2) * scaleY, nz);
                    }
                }
            }

            if (++caveN2StampVal >= 0x7FFFFFF0) {
                caveN2Stamp.fill(0);
                caveN2StampVal = 1;
            }
            const n2Stamp = caveN2StampVal;

            const getCaveN2 = (ix, iy, iz, flatIdx) => {
                if (caveN2Stamp[flatIdx] !== n2Stamp) {
                    caveN2Stamp[flatIdx] = n2Stamp;
                    caveN2Grid[flatIdx] = perlin3D(
                        (baseX + (ix << 2)) * scaleXZ + OFF_X,
                        (iy << 2) * scaleY + OFF_Y,
                        (baseZ + (iz << 2)) * scaleXZ + OFF_Z
                    );
                }
                return caveN2Grid[flatIdx];
            };

            const posThr = CAVE_THRESHOLD;
            const negThr = -CAVE_THRESHOLD;

            for (let gx = 0; gx < 4; gx++) {
                const xBase = gx << 2;
                for (let gz = 0; gz < 4; gz++) {
                    const zBase = gz << 2;

                    // この 4x4 列の最大 caveMaxY を求め、地表より上のセルを丸ごとスキップ
                    let cellMaxCaveY = 0;
                    for (let lx = 0; lx < 4; lx++) {
                        const xMap = (xBase + lx) << 4;
                        for (let lz = 0; lz < 4; lz++) {
                            const cm = colCaveMaxYMap[xMap | (zBase + lz)];
                            if (cm > cellMaxCaveY) cellMaxCaveY = cm;
                        }
                    }
                    if (cellMaxCaveY <= 5) continue;
                    const cellMaxGy = Math.min(maxGy, (cellMaxCaveY + 3) >> 2);

                    const c00 = (gx * C_SZ + gz) * C_SY;
                    const c01 = (gx * C_SZ + (gz + 1)) * C_SY;
                    const c10 = ((gx + 1) * C_SZ + gz) * C_SY;
                    const c11 = ((gx + 1) * C_SZ + (gz + 1)) * C_SY;

                    for (let gy = 1; gy < cellMaxGy; gy++) {
                        const n1_000 = caveN1Grid[c00 + gy];
                        const n1_001 = caveN1Grid[c01 + gy];
                        const n1_100 = caveN1Grid[c10 + gy];
                        const n1_101 = caveN1Grid[c11 + gy];
                        const n1_010 = caveN1Grid[c00 + gy + 1];
                        const n1_011 = caveN1Grid[c01 + gy + 1];
                        const n1_110 = caveN1Grid[c10 + gy + 1];
                        const n1_111 = caveN1Grid[c11 + gy + 1];

                        // 8隅すべてが閾値外なら、補間結果も必ず閾値外のため 64 ブロックを一括スキップ（n2 計算も回避）
                        if (
                            (n1_000 >= posThr && n1_001 >= posThr && n1_100 >= posThr && n1_101 >= posThr &&
                                n1_010 >= posThr && n1_011 >= posThr && n1_110 >= posThr && n1_111 >= posThr) ||
                            (n1_000 <= negThr && n1_001 <= negThr && n1_100 <= negThr && n1_101 <= negThr &&
                                n1_010 <= negThr && n1_011 <= negThr && n1_110 <= negThr && n1_111 <= negThr)
                        ) {
                            continue;
                        }

                        const n2_000 = getCaveN2(gx, gy, gz, c00 + gy);
                        const n2_001 = getCaveN2(gx, gy, gz + 1, c01 + gy);
                        const n2_100 = getCaveN2(gx + 1, gy, gz, c10 + gy);
                        const n2_101 = getCaveN2(gx + 1, gy, gz + 1, c11 + gy);
                        const n2_010 = getCaveN2(gx, gy + 1, gz, c00 + gy + 1);
                        const n2_011 = getCaveN2(gx, gy + 1, gz + 1, c01 + gy + 1);
                        const n2_110 = getCaveN2(gx + 1, gy + 1, gz, c10 + gy + 1);
                        const n2_111 = getCaveN2(gx + 1, gy + 1, gz + 1, c11 + gy + 1);

                        if (
                            (n2_000 >= posThr && n2_001 >= posThr && n2_100 >= posThr && n2_101 >= posThr &&
                                n2_010 >= posThr && n2_011 >= posThr && n2_110 >= posThr && n2_111 >= posThr) ||
                            (n2_000 <= negThr && n2_001 <= negThr && n2_100 <= negThr && n2_101 <= negThr &&
                                n2_010 <= negThr && n2_011 <= negThr && n2_110 <= negThr && n2_111 <= negThr)
                        ) {
                            continue;
                        }

                        let d00_1 = n1_000, d01_1 = n1_001, d10_1 = n1_100, d11_1 = n1_101;
                        const sY00_1 = (n1_010 - n1_000) * 0.25;
                        const sY01_1 = (n1_011 - n1_001) * 0.25;
                        const sY10_1 = (n1_110 - n1_100) * 0.25;
                        const sY11_1 = (n1_111 - n1_101) * 0.25;

                        let d00_2 = n2_000, d01_2 = n2_001, d10_2 = n2_100, d11_2 = n2_101;
                        const sY00_2 = (n2_010 - n2_000) * 0.25;
                        const sY01_2 = (n2_011 - n2_001) * 0.25;
                        const sY10_2 = (n2_110 - n2_100) * 0.25;
                        const sY11_2 = (n2_111 - n2_101) * 0.25;

                        const yBase = gy << 2;
                        for (let ly = 0; ly < 4; ly++) {
                            const y = yBase + ly;
                            if (y >= 5) {
                                let dx0_1 = d00_1, dx1_1 = d01_1;
                                const sX0_1 = (d10_1 - d00_1) * 0.25;
                                const sX1_1 = (d11_1 - d01_1) * 0.25;

                                let dx0_2 = d00_2, dx1_2 = d01_2;
                                const sX0_2 = (d10_2 - d00_2) * 0.25;
                                const sX1_2 = (d11_2 - d01_2) * 0.25;

                                for (let lx = 0; lx < 4; lx++) {
                                    const x = xBase + lx;
                                    const xOff = (x << 12) | y;
                                    const xMap = x << 4;

                                    let val1 = dx0_1;
                                    const sZ1 = (dx1_1 - dx0_1) * 0.25;
                                    let val2 = dx0_2;
                                    const sZ2 = (dx1_2 - dx0_2) * 0.25;

                                    for (let lz = 0; lz < 4; lz++) {
                                        const z = zBase + lz;
                                        const colIdx = xMap | z;
                                        if (y < colCaveMaxYMap[colIdx]) {
                                            const depth = colTopYMap[colIdx] - y;
                                            const thresh = (depth < 5) ? (posThr * (depth * 0.16 + 0.6)) : posThr;
                                            const absN1 = val1 < 0 ? -val1 : val1;
                                            if (absN1 < thresh) {
                                                const rem = thresh - absN1;
                                                if (val2 < rem && val2 > -rem) {
                                                    outData[xOff | (z << 8)] = (y <= 11) ? LAVA : SKY;
                                                }
                                            }
                                        }
                                        val1 += sZ1;
                                        val2 += sZ2;
                                    }
                                    dx0_1 += sX0_1;
                                    dx1_1 += sX1_1;
                                    dx0_2 += sX0_2;
                                    dx1_2 += sX1_2;
                                }
                            }
                            d00_1 += sY00_1; d01_1 += sY01_1; d10_1 += sY10_1; d11_1 += sY11_1;
                            d00_2 += sY00_2; d01_2 += sY01_2; d10_2 += sY10_2; d11_2 += sY11_2;
                        }
                    }
                }
            }
        }

        // 6. Java Edition WorldGenMinable 準拠の鉱脈＆地下ポケット生成（クロージャゼロ・事前境界スキップ）
        const baseXMax = baseX + 15;
        const baseZMax = baseZ + 15;
        for (let ox = -1; ox <= 1; ox++) {
            const ncx = cx + ox;
            const nBaseX = ncx << 4;
            for (let oz = -1; oz <= 1; oz++) {
                const ncz = cz + oz;
                const nBaseZ = ncz << 4;

                for (let sIdx = 0; sIdx < ORE_VEIN_SPECS.length; sIdx++) {
                    const spec = ORE_VEIN_SPECS[sIdx];
                    const oreId = blockIds[spec.key];
                    if (!oreId) continue;

                    const margin = (spec.size >> 2) + 3;
                    const minReachX = baseX - margin;
                    const maxReachX = baseXMax + margin;
                    const minReachZ = baseZ - margin;
                    const maxReachZ = baseZMax + margin;
                    const spanY = spec.maxY - spec.minY;

                    for (let v = 0; v < spec.count; v++) {
                        // 鉱脈ごとに独立シードを使うため、範囲外スキップしても境界で100%一致
                        seedVeinRng(ncx, ncz, seedMix, spec.salt + Math.imul(v, 977));
                        const startX = nBaseX + (nextVeinRng() & 15);
                        const startZ = nBaseZ + (nextVeinRng() & 15);
                        if (startX < minReachX || startX > maxReachX || startZ < minReachZ || startZ > maxReachZ) {
                            continue;
                        }
                        const startY = spec.triangular
                            ? (spec.minY + ((nextVeinRng() % 16) | 0) + ((nextVeinRng() % 16) | 0))
                            : (spec.minY + ((nextVeinRng() % spanY) | 0));

                        carveOreVeinInChunk(outData, baseX, baseZ, startX, startY, startZ, spec.size, oreId, STONE);
                    }
                }
            }
        }

        // 7. 山岳 (Extreme Hills) 専用: エメラルド鉱石の単発生成（山岳を含まないチャンクは即スキップ）
        if (EMERALD_ORE && hasExtremeHills) {
            seedVeinRng(cx, cz, seedMix, 0x80817);
            const emCount = 3 + ((nextVeinRng() % 6) | 0);
            for (let i = 0; i < emCount; i++) {
                const lx = nextVeinRng() & 15;
                const lz = nextVeinRng() & 15;
                const ly = 4 + ((nextVeinRng() % 28) | 0);
                if (areaBiomes[(lz + 8) * 33 + (lx + 8)] !== BETA18_IDS.EXTREME_HILLS) continue;
                const idx = (lx << 12) | (lz << 8) | ly;
                if (outData[idx] === STONE) {
                    outData[idx] = EMERALD_ORE;
                }
            }
        }

        return outData;
    }

    return {
        setSeed,
        getBiomeIdAt,
        getBiomeArea,
        getApproxHeightAt,
        generateChunkBaseTerrain
    };
}