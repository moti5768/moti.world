"use strict";
import { createJavaChunkRandom } from './features_core.js';
import { DIMENSION_IDS, WORLD_TYPE_IDS } from './dimensions.js';

/* ======================================================
   【ディメンション＆特殊ワールド地形・装飾コア】(world/dimension_terrain.js)
   - Flat / Redstone Flat / Void ワールド生成
   - Old Nether (Java 1.10 以前 Hell 単一バイオーム): 3D洞窟・溶岩海(Y=31)・岩盤天井・ソウルサンド＆砂利海岸・グロウストーン塊・炎・キノコ
   - The End (Java 1.10 準拠): エンドストーン中央島＋黒曜石の柱10本＋外島
   ====================================================== */

const NETHER_LAVA_LEVEL = 31;

// ネザー装飾用の方向オフセット（0..4: +Y以外の5方向 / 0..5: 全6方向・ゼロGC）
const NETHER_DIR_X = new Int8Array([1, -1, 0, 0, 0, 0]);
const NETHER_DIR_Y = new Int8Array([0, 0, 0, 0, -1, 1]);
const NETHER_DIR_Z = new Int8Array([0, 0, 1, -1, 0, 0]);

// 3D ハッシュ補間ノイズ（Worker / メインスレッド完全決定論・ゼロGC）
function hash3(ix, iy, iz, seed) {
    let h = Math.imul(ix | 0, 374761393) ^ Math.imul(iy | 0, 668265263) ^ Math.imul(iz | 0, 1274126177) ^ Math.imul(seed | 0, 1597334677);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296.0;
}

function fade(t) {
    return t * t * (3.0 - 2.0 * t);
}

function valueNoise3D(x, y, z, seed) {
    const ix = Math.floor(x) | 0;
    const iy = Math.floor(y) | 0;
    const iz = Math.floor(z) | 0;
    const fx = fade(x - ix);
    const fy = fade(y - iy);
    const fz = fade(z - iz);

    const n000 = hash3(ix, iy, iz, seed);
    const n100 = hash3(ix + 1, iy, iz, seed);
    const n010 = hash3(ix, iy + 1, iz, seed);
    const n110 = hash3(ix + 1, iy + 1, iz, seed);
    const n001 = hash3(ix, iy, iz + 1, seed);
    const n101 = hash3(ix + 1, iy, iz + 1, seed);
    const n011 = hash3(ix, iy + 1, iz + 1, seed);
    const n111 = hash3(ix + 1, iy + 1, iz + 1, seed);

    const x00 = n000 + (n100 - n000) * fx;
    const x10 = n010 + (n110 - n010) * fx;
    const x01 = n001 + (n101 - n001) * fx;
    const x11 = n011 + (n111 - n011) * fx;

    const y0 = x00 + (x10 - x00) * fy;
    const y1 = x01 + (x11 - x01) * fy;
    return (y0 + (y1 - y0) * fz) * 2.0 - 1.0;
}

function fbm3D(x, y, z, seed, octaves = 3) {
    let sum = 0.0;
    let amp = 0.5;
    let freq = 1.0;
    let norm = 0.0;
    for (let i = 0; i < octaves; i++) {
        sum += valueNoise3D(x * freq, y * freq, z * freq, (seed + i * 1013) | 0) * amp;
        norm += amp;
        amp *= 0.5;
        freq *= 2.0;
    }
    return sum / norm;
}

// 5 x 17 x 5 粗グリッド（Java ChunkProviderHell 準拠の 4x8x4 トリリニア補間用再利用バッファ）
const _netherDensityGrid = new Float32Array(5 * 17 * 5);

// ジ・エンド黒曜石の柱 10 本（半径 43m 円周上、Java 1.10 準拠の高さ・太さバリエーション）
const END_PILLARS = Object.freeze(
    Array.from({ length: 10 }, (_, i) => {
        const angle = (i / 10) * Math.PI * 2.0;
        const cx = Math.round(Math.cos(angle) * 43.0);
        const cz = Math.round(Math.sin(angle) * 43.0);
        const radius = 2 + (i % 3 === 0 ? 1 : 0);
        const height = 76 + ((i * 3) % 10) * 3;
        return Object.freeze({ x: cx, z: cz, r: radius, topY: height });
    })
);

function generateFlatChunk(worldType, cx, cz, outData, blockIds, outBiome24) {
    outData.fill(0);
    const BEDROCK = blockIds.BEDROCK || 0;
    const DIRT = blockIds.DIRT || 0;
    const GRASS = blockIds.GRASS || 0;
    const STONE = blockIds.STONE || 0;
    const SANDSTONE = blockIds.SANDSTONE || STONE;

    if (worldType === WORLD_TYPE_IDS.VOID) {
        if (outBiome24) outBiome24.fill(0);
        // 初期地点 (0, 63, 0) 周囲に 3x3 の石足場のみ配置
        const baseX = cx << 4;
        const baseZ = cz << 4;
        for (let lx = 0; lx < 16; lx++) {
            const wx = baseX + lx;
            if (wx < -1 || wx > 1) continue;
            for (let lz = 0; lz < 16; lz++) {
                const wz = baseZ + lz;
                if (wz < -1 || wz > 1) continue;
                outData[63 | (lz << 8) | (lx << 12)] = STONE;
            }
        }
        return outData;
    }

    if (worldType === WORLD_TYPE_IDS.FLAT_REDSTONE) {
        if (outBiome24) outBiome24.fill(3); // Desert (乾燥・雨なし)
        for (let lx = 0; lx < 16; lx++) {
            const xOff = lx << 12;
            for (let lz = 0; lz < 16; lz++) {
                const col = xOff | (lz << 8);
                outData[col] = BEDROCK;
                outData[col | 1] = STONE;
                outData[col | 2] = STONE;
                outData[col | 3] = STONE;
                outData.fill(SANDSTONE, col + 4, col + 56);
            }
        }
        return outData;
    }

    // Classic Superflat (Java Edition 準拠: Y=0 岩盤, Y=1..2 土, Y=3 草)
    if (outBiome24) outBiome24.fill(0); // Plains
    for (let lx = 0; lx < 16; lx++) {
        const xOff = lx << 12;
        for (let lz = 0; lz < 16; lz++) {
            const col = xOff | (lz << 8);
            outData[col] = BEDROCK;
            outData[col | 1] = DIRT;
            outData[col | 2] = DIRT;
            outData[col | 3] = GRASS;
        }
    }
    return outData;
}

/**
 * 旧ネザー (Java 1.10 以前 Hell バイオーム) ベース地形生成
 * - 5x17x5 3Dノイズ密度場 -> 4x8x4 トリリニア補間
 * - Y=0..4 岩盤床 / Y=123..127 岩盤天井 / Y=31 溶岩海 / ソウルサンド＆砂利海岸
 */
function generateOldNetherChunk(cx, cz, seed, outData, blockIds, outBiome24) {
    outData.fill(0);
    if (outBiome24) outBiome24.fill(9); // Hell

    const BEDROCK = blockIds.BEDROCK || 0;
    const NETHERRACK = blockIds.NETHERRACK || blockIds.STONE || 0;
    const SOUL_SAND = blockIds.SOUL_SAND || blockIds.DIRT || NETHERRACK;
    const GRAVEL = blockIds.GRAVEL || NETHERRACK;
    const LAVA = blockIds.LAVA || 0;

    const baseX = cx << 4;
    const baseZ = cz << 4;
    const s1 = (seed ^ 0x6E657468) | 0;
    const s2 = (seed ^ 0x3A9C1B2D) | 0;
    const sCoast = (seed ^ 0x4C17A855) | 0;

    // 1. 粗密度グリッド (5x17x5: dx=0..4, dy=0..16, dz=0..4) を計算
    for (let gx = 0; gx < 5; gx++) {
        const wx = (baseX + gx * 4) * 0.032;
        for (let gz = 0; gz < 5; gz++) {
            const wz = (baseZ + gz * 4) * 0.032;
            const idxXZ = (gx * 5 + gz) * 17;
            for (let gy = 0; gy < 17; gy++) {
                // 上端(gy=16: Y=128)と下端(gy=0: Y=0)は必ずネザーラックで閉じ、中段(gy=4..12)に大空洞を作る
                const wy = gy * 0.28;
                let heightBias = Math.cos((gy / 16.0) * Math.PI * 2.0) * 0.52;
                if (gy <= 2) heightBias += (3 - gy) * 0.45;
                if (gy >= 14) heightBias += (gy - 13) * 0.50;
                // 溶岩海面(Y=32, gy=4)付近は広い湖ができやすいよう空洞側へわずかに寄せる
                if (gy >= 4 && gy <= 7) heightBias -= 0.14;

                const mainNoise = fbm3D(wx, wy, wz, s1, 3);
                const detailNoise = valueNoise3D(wx * 2.1, wy * 2.2, wz * 2.1, s2) * 0.25;
                _netherDensityGrid[idxXZ + gy] = mainNoise + detailNoise + heightBias;
            }
        }
    }

    // 2. 4x8x4 ブロックごとにトリリニア補間してネザーラック・溶岩海を充填（凸包早期スキップ＋一括充填）
    for (let gx = 0; gx < 4; gx++) {
        const gx0 = gx * 5;
        const gx1 = (gx + 1) * 5;
        const xBase = gx << 2;
        for (let gz = 0; gz < 4; gz++) {
            const zBase = gz << 2;
            const i00 = (gx0 + gz) * 17;
            const i10 = (gx1 + gz) * 17;
            const i01 = (gx0 + gz + 1) * 17;
            const i11 = (gx1 + gz + 1) * 17;

            for (let gy = 0; gy < 16; gy++) {
                const d000 = _netherDensityGrid[i00 + gy];
                const d100 = _netherDensityGrid[i10 + gy];
                const d010 = _netherDensityGrid[i00 + gy + 1];
                const d110 = _netherDensityGrid[i10 + gy + 1];
                const d001 = _netherDensityGrid[i01 + gy];
                const d101 = _netherDensityGrid[i11 + gy];
                const d011 = _netherDensityGrid[i01 + gy + 1];
                const d111 = _netherDensityGrid[i11 + gy + 1];

                const yBase = gy << 3;

                // 8隅すべてが > 0 なら内部 128 ブロックすべて NETHERRACK で確定
                if (d000 > 0.0 && d100 > 0.0 && d010 > 0.0 && d110 > 0.0 && d001 > 0.0 && d101 > 0.0 && d011 > 0.0 && d111 > 0.0) {
                    const yEndFill = yBase + 8;
                    for (let sx = 0; sx < 4; sx++) {
                        const xShift = (xBase + sx) << 12;
                        for (let sz = 0; sz < 4; sz++) {
                            const colStart = xShift | ((zBase + sz) << 8);
                            outData.fill(NETHERRACK, colStart + yBase, colStart + yEndFill);
                        }
                    }
                    continue;
                }

                // 8隅すべてが <= 0 なら非固体確定（溶岩海面超は完全スキップ、以下は LAVA 一括充填）
                if (d000 <= 0.0 && d100 <= 0.0 && d010 <= 0.0 && d110 <= 0.0 && d001 <= 0.0 && d101 <= 0.0 && d011 <= 0.0 && d111 <= 0.0) {
                    if (yBase <= NETHER_LAVA_LEVEL) {
                        const yEndLava = (yBase + 8 <= NETHER_LAVA_LEVEL + 1) ? (yBase + 8) : (NETHER_LAVA_LEVEL + 1);
                        for (let sx = 0; sx < 4; sx++) {
                            const xShift = (xBase + sx) << 12;
                            for (let sz = 0; sz < 4; sz++) {
                                const colStart = xShift | ((zBase + sz) << 8);
                                outData.fill(LAVA, colStart + yBase, colStart + yEndLava);
                            }
                        }
                    }
                    continue;
                }

                for (let sy = 0; sy < 8; sy++) {
                    const fy = sy * 0.125;
                    const c00 = d000 + (d010 - d000) * fy;
                    const c10 = d100 + (d110 - d100) * fy;
                    const c01 = d001 + (d011 - d001) * fy;
                    const c11 = d101 + (d111 - d101) * fy;
                    const wy = yBase + sy;

                    for (let sx = 0; sx < 4; sx++) {
                        const fx = sx * 0.25;
                        const a0 = c00 + (c10 - c00) * fx;
                        const a1 = c01 + (c11 - c01) * fx;
                        const xOff = ((xBase + sx) << 12) | wy;

                        for (let sz = 0; sz < 4; sz++) {
                            const fz = sz * 0.25;
                            const density = a0 + (a1 - a0) * fz;
                            const idx = xOff | ((zBase + sz) << 8);

                            if (density > 0.0) {
                                outData[idx] = NETHERRACK;
                            } else if (wy <= NETHER_LAVA_LEVEL) {
                                outData[idx] = LAVA;
                            }
                        }
                    }
                }
            }
        }
    }

    // 3. 海岸ソウルサンド＆砂利の層 + 岩盤床(Y=0..4)＆岩盤天井(Y=123..127)
    const rng = createJavaChunkRandom((seed ^ 0x1A2B3C4D) >>> 0, cx, cz);
    for (let lx = 0; lx < 16; lx++) {
        const wx = baseX + lx;
        const xOff = lx << 12;
        for (let lz = 0; lz < 16; lz++) {
            const wz = baseZ + lz;
            const col = xOff | (lz << 8);

            const soulN = valueNoise3D(wx * 0.04, 0.5, wz * 0.04, sCoast);
            const gravN = valueNoise3D(wx * 0.04, 17.5, wz * 0.04, sCoast);
            const useSoulSand = soulN + (rng.nextDouble() * 0.2) > 0.22;
            const useGravel = !useSoulSand && (gravN + (rng.nextDouble() * 0.2) > 0.28);

            if (useSoulSand || useGravel) {
                const beachBlock = useSoulSand ? SOUL_SAND : GRAVEL;
                for (let y = 35; y >= 29; y--) {
                    if (outData[col | y] === NETHERRACK && (outData[col | (y + 1)] === 0 || outData[col | (y + 1)] === LAVA)) {
                        const depth = 2 + rng.nextInt(3);
                        for (let d = 0; d < depth && (y - d) >= 5; d++) {
                            if (outData[col | (y - d)] === NETHERRACK) {
                                outData[col | (y - d)] = beachBlock;
                            }
                        }
                        break;
                    }
                }
            }

            // 岩盤床 (Y=0 確定, Y=1..4 ランダム) & 岩盤天井 (Y=127 確定, Y=123..126 ランダム)
            outData[col] = BEDROCK;
            for (let y = 1; y <= 4; y++) {
                if (rng.nextInt(5) >= y) outData[col | y] = BEDROCK;
            }
            outData[col | 127] = BEDROCK;
            for (let y = 123; y <= 126; y++) {
                if (rng.nextInt(5) >= (127 - y)) outData[col | y] = BEDROCK;
            }
        }
    }

    return outData;
}

/**
 * ジ・エンド (Java 1.10 準拠) ベース地形生成
 * - 中央エンドストーン島 + 10本の黒曜石の柱 + 遠方外島(距離1000m以遠)
 */
function generateEndChunk(cx, cz, seed, outData, blockIds, outBiome24) {
    outData.fill(0);
    if (outBiome24) outBiome24.fill(10); // The End

    const END_STONE = blockIds.END_STONE || blockIds.STONE || 0;
    const OBSIDIAN = blockIds.OBSIDIAN || END_STONE;
    const BEDROCK = blockIds.BEDROCK || OBSIDIAN;
    const baseX = cx << 4;
    const baseZ = cz << 4;
    const sEnd = (seed ^ 0x454E4431) | 0;

    // 1. 中央本島 (半径 ~64m) または外島 (距離 > 1000m)
    const cxMid = baseX + 8;
    const czMid = baseZ + 8;
    const distCenterSq = cxMid * cxMid + czMid * czMid;
    if (distCenterSq < 9216) {
        for (let lx = 0; lx < 16; lx++) {
            const wx = baseX + lx;
            const wx2 = wx * wx;
            const xOff = lx << 12;
            for (let lz = 0; lz < 16; lz++) {
                const wz = baseZ + lz;
                const rSq = wx2 + wz * wz;
                if (rSq > 5184) continue;

                const edgeNoise = valueNoise3D(wx * 0.04, 0.0, wz * 0.04, sEnd) * 7.0;
                const effR = Math.sqrt(rSq) + edgeNoise;
                if (effR > 62.0) continue;

                const norm = 1.0 - (effR / 62.0);
                const topN = valueNoise3D(wx * 0.05, 3.0, wz * 0.05, sEnd) * 3.5;
                const botN = valueNoise3D(wx * 0.06, -5.0, wz * 0.06, sEnd) * 6.0;
                const topY = Math.min(68, Math.floor(56 + Math.pow(norm, 0.45) * 8 + topN));
                const botY = Math.max(20, Math.floor(56 - Math.pow(norm, 0.65) * 24 + botN));

                if (botY <= topY) {
                    const col = xOff | (lz << 8);
                    outData.fill(END_STONE, col + botY, col + topY + 1);
                }
            }
        }

        // 2. 10 本の黒曜石の柱
        for (let p = 0; p < END_PILLARS.length; p++) {
            const pil = END_PILLARS[p];
            if (pil.x + pil.r < baseX || pil.x - pil.r > baseX + 15) continue;
            if (pil.z + pil.r < baseZ || pil.z - pil.r > baseZ + 15) continue;

            const r2 = pil.r * pil.r + 1;
            for (let lx = 0; lx < 16; lx++) {
                const dx = (baseX + lx) - pil.x;
                if (Math.abs(dx) > pil.r) continue;
                const xOff = lx << 12;
                for (let lz = 0; lz < 16; lz++) {
                    const dz = (baseZ + lz) - pil.z;
                    if (dx * dx + dz * dz > r2) continue;
                    const col = xOff | (lz << 8);
                    outData.fill(OBSIDIAN, col + 36, col + pil.topY + 1);
                    if (dx === 0 && dz === 0 && pil.topY + 1 < 128) {
                        outData[col | (pil.topY + 1)] = BEDROCK;
                    }
                }
            }
        }
    } else if (distCenterSq > 1000000) {
        // 外縁エンド島
        for (let lx = 0; lx < 16; lx++) {
            const wx = baseX + lx;
            const xOff = lx << 12;
            for (let lz = 0; lz < 16; lz++) {
                const wz = baseZ + lz;
                const islandN = fbm3D(wx * 0.015, 0.5, wz * 0.015, sEnd, 2);
                if (islandN <= 0.28) continue;
                const thickness = (islandN - 0.28) * 32.0;
                const topY = Math.min(72, Math.floor(56 + thickness * 0.45));
                const botY = Math.max(32, Math.floor(56 - thickness * 0.85));
                if (botY <= topY) {
                    const col = xOff | (lz << 8);
                    outData.fill(END_STONE, col + botY, col + topY + 1);
                }
            }
        }
    }

    return outData;
}

/**
 * 特殊ディメンション / 特殊ワールドタイプ用の共通ベース地形生成エントリ
 * @returns {boolean} true = この関数で生成完了, false = 標準 Overworld Beta18Terrain を使用すべき
 */
export function generateSpecialChunkBaseTerrain(dimension, worldType, cx, cz, seed, outData, blockIds, outBiome24 = null) {
    if (dimension === DIMENSION_IDS.NETHER) {
        generateOldNetherChunk(cx, cz, seed, outData, blockIds, outBiome24);
        return true;
    }
    if (dimension === DIMENSION_IDS.THE_END) {
        generateEndChunk(cx, cz, seed, outData, blockIds, outBiome24);
        return true;
    }
    if (worldType && worldType !== WORLD_TYPE_IDS.DEFAULT) {
        generateFlatChunk(worldType, cx, cz, outData, blockIds, outBiome24);
        return true;
    }
    return false;
}

/**
 * 旧ネザー専用装飾パス（天井グロウストーン塊・自然の炎・赤茶キノコ・壁溶岩湧き出し）
 */
export function applyNetherChunkDecorations(cx, cz, seed, blockTypes, setBlockFn, getBlockFn) {
    if (!blockTypes) return;
    const ID_SKY = blockTypes.SKY | 0;
    const ID_NETHERRACK = blockTypes.NETHERRACK | 0;
    const ID_GLOWSTONE = blockTypes.GLOWSTONE | 0;
    const ID_FIRE = blockTypes.FIRE | 0;
    const ID_LAVA = blockTypes.LAVA | 0;
    const ID_MUSH_RED = blockTypes.MUSHROOM_RED | 0;
    const ID_MUSH_BROWN = blockTypes.MUSHROOM_BROWN | 0;
    if (!ID_NETHERRACK) return;

    const baseX = cx << 4;
    const baseZ = cz << 4;
    const rng = createJavaChunkRandom((seed ^ 0x7E74E801) >>> 0, cx, cz);

    // 1. 天井のグロウストーン塊（Java WorldGenGlowStone1 準拠: 10回試行）
    if (ID_GLOWSTONE) {
        for (let g = 0; g < 10; g++) {
            const ox = baseX + rng.nextInt(16);
            const oy = 4 + rng.nextInt(120);
            const oz = baseZ + rng.nextInt(16);
            if (getBlockFn(ox, oy, oz) !== ID_SKY) continue;
            if (getBlockFn(ox, oy + 1, oz) !== ID_NETHERRACK) continue;

            setBlockFn(ox, oy, oz, ID_GLOWSTONE, true);
            for (let s = 0; s < 48; s++) {
                const gx = ox + rng.nextInt(7) - rng.nextInt(7);
                const gy = oy - rng.nextInt(9);
                const gz = oz + rng.nextInt(7) - rng.nextInt(7);
                if (gy <= 4 || gy >= 123) continue;
                if (getBlockFn(gx, gy, gz) !== ID_SKY) continue;

                let adjGlow = 0;
                for (let d = 0; d < 6; d++) {
                    if (getBlockFn(gx + NETHER_DIR_X[d], gy + NETHER_DIR_Y[d], gz + NETHER_DIR_Z[d]) === ID_GLOWSTONE) {
                        if (++adjGlow > 1) break;
                    }
                }
                if (adjGlow === 1) {
                    setBlockFn(gx, gy, gz, ID_GLOWSTONE, true);
                }
            }
        }
    }

    // 2. 自然の炎パッチ（Java WorldGenFire 準拠）
    if (ID_FIRE) {
        const fireClusters = rng.nextInt(rng.nextInt(10) + 1) + 1;
        for (let f = 0; f < fireClusters; f++) {
            const cxF = baseX + rng.nextInt(16);
            const cyF = 4 + rng.nextInt(120);
            const czF = baseZ + rng.nextInt(16);
            for (let k = 0; k < 24; k++) {
                const fx = cxF + rng.nextInt(7) - rng.nextInt(7);
                const fy = cyF + rng.nextInt(4) - rng.nextInt(4);
                const fz = czF + rng.nextInt(7) - rng.nextInt(7);
                if (fy <= 32 || fy >= 122) continue;
                if (getBlockFn(fx, fy, fz) === ID_SKY && getBlockFn(fx, fy - 1, fz) === ID_NETHERRACK) {
                    setBlockFn(fx, fy, fz, ID_FIRE, false);
                }
            }
        }
    }

    // 3. 赤・茶キノコ（ネザー洞窟内）
    const placeNetherMushroom = (mushId) => {
        if (!mushId) return;
        const mx0 = baseX + rng.nextInt(16);
        const my0 = 10 + rng.nextInt(108);
        const mz0 = baseZ + rng.nextInt(16);
        for (let k = 0; k < 16; k++) {
            const mx = mx0 + rng.nextInt(7) - rng.nextInt(7);
            const my = my0 + rng.nextInt(4) - rng.nextInt(4);
            const mz = mz0 + rng.nextInt(7) - rng.nextInt(7);
            if (my <= 32 || my >= 122) continue;
            if (getBlockFn(mx, my, mz) === ID_SKY && getBlockFn(mx, my - 1, mz) === ID_NETHERRACK) {
                setBlockFn(mx, my, mz, mushId, false);
            }
        }
    };
    if (rng.nextInt(2) === 0) placeNetherMushroom(ID_MUSH_BROWN);
    if (rng.nextInt(2) === 0) placeNetherMushroom(ID_MUSH_RED);

    // 4. 壁の溶岩湧き出し（Java WorldGenHellLava 準拠: 8回試行）
    if (ID_LAVA) {
        for (let i = 0; i < 8; i++) {
            const lx = baseX + rng.nextInt(16);
            const ly = 10 + rng.nextInt(108);
            const lz = baseZ + rng.nextInt(16);
            if (getBlockFn(lx, ly + 1, lz) !== ID_NETHERRACK) continue;
            const cur = getBlockFn(lx, ly, lz);
            if (cur !== ID_SKY && cur !== ID_NETHERRACK) continue;

            let nCount = 0;
            let aCount = 0;
            for (let c = 0; c < 5; c++) {
                const b = getBlockFn(lx + NETHER_DIR_X[c], ly + NETHER_DIR_Y[c], lz + NETHER_DIR_Z[c]);
                if (b === ID_NETHERRACK) nCount++;
                else if (b === ID_SKY) aCount++;
            }
            if (nCount === 4 && aCount === 1) {
                setBlockFn(lx, ly, lz, ID_LAVA, true);
            }
        }
    }
}