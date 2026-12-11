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

const D_SX = 5;
const D_SY = 17; // 0..16 -> Y=0..128 (8ブロック間隔)
const D_SZ = 5;

// Java Edition MapGenCaves / MapGenRavine 準拠: 周囲 ±8 チャンクから貫通するワーム型洞窟＆渓谷
const CAVE_CARVE_RANGE = 8;
const _ravineWallScale = new Float32Array(128);

// Minecraft Java Edition 1.8〜1.12.2 (BiomeDecorator / WorldGenMinable) 準拠の鉱脈・地下ポケット設定
const ORE_VEIN_SPECS = [
    { key: "DIRT", size: 33, count: 10, minY: 0, maxY: 128, triangular: false, salt: 0x10101 },
    { key: "GRAVEL", size: 33, count: 8, minY: 0, maxY: 128, triangular: false, salt: 0x20203 },
    { key: "GRANITE", size: 33, count: 10, minY: 0, maxY: 80, triangular: false, salt: 0x24205 },
    { key: "DIORITE", size: 33, count: 10, minY: 0, maxY: 80, triangular: false, salt: 0x28207 },
    { key: "ANDESITE", size: 33, count: 10, minY: 0, maxY: 80, triangular: false, salt: 0x2C209 },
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
function carveOreVeinInChunk(outData, baseX, baseZ, startX, startY, startZ, size, oreId, stoneId, maxStoneY = 126) {
    const angle = (nextVeinRng() * INV_2_32) * Math.PI;
    const dxSpan = Math.sin(angle) * size * 0.125;
    const dzSpan = Math.cos(angle) * size * 0.125;
    const scaleBase = size * 0.0625;
    const maxRad = scaleBase + 1.0;

    const absDx = dxSpan < 0 ? -dxSpan : dxSpan;
    if (startX + 0.5 + absDx + maxRad < baseX || startX + 0.5 - absDx - maxRad >= baseX + 16) return;
    const absDz = dzSpan < 0 ? -dzSpan : dzSpan;
    if (startZ + 0.5 + absDz + maxRad < baseZ || startZ + 0.5 - absDz - maxRad >= baseZ + 16) return;

    const x1 = startX + 0.5 + dxSpan;
    const x2 = startX + 0.5 - dxSpan;
    const z1 = startZ + 0.5 + dzSpan;
    const z2 = startZ + 0.5 - dzSpan;
    const y1 = startY + ((nextVeinRng() % 3) | 0) - 2;
    const y2 = startY + ((nextVeinRng() % 3) | 0) - 2;
    const sinTbl = getOreSinTable(size);
    const invSize = 1.0 / size;
    const capY = maxStoneY < 126 ? maxStoneY : 126;

    for (let l = 0; l <= size; l++) {
        const t = l * invSize;
        const vx = x1 + (x2 - x1) * t;
        const vy = y1 + (y2 - y1) * t;
        const vz = z1 + (z2 - z1) * t;
        const scale = (nextVeinRng() * INV_2_32) * scaleBase;
        const rad = ((sinTbl[l] + 1.0) * scale + 1.0) * 0.5;
        if (rad <= 0) continue;

        const minBy = Math.max(1, Math.floor(vy - rad));
        const maxBy = Math.min(capY, Math.floor(vy + rad));
        if (minBy > maxBy) continue;

        const minBx = Math.max(baseX, Math.floor(vx - rad));
        const maxBx = Math.min(baseX + 15, Math.floor(vx + rad));
        if (minBx > maxBx) continue;

        const minBz = Math.max(baseZ, Math.floor(vz - rad));
        const maxBz = Math.min(baseZ + 15, Math.floor(vz + rad));
        if (minBz > maxBz) continue;

        const invRad = 1.0 / rad;

        for (let bx = minBx; bx <= maxBx; bx++) {
            const ndx = (bx + 0.5 - vx) * invRad;
            const ndx2 = ndx * ndx;
            if (ndx2 >= 1.0) continue;
            const xOff = (bx - baseX) << 12;

            for (let bz = minBz; bz <= maxBz; bz++) {
                const ndz = (bz + 0.5 - vz) * invRad;
                const nxz2 = ndx2 + ndz * ndz;
                if (nxz2 >= 1.0) continue;
                const colBase = xOff | ((bz - baseZ) << 8);

                for (let by = minBy; by <= maxBy; by++) {
                    const ndy = (by + 0.5 - vy) * invRad;
                    if (nxz2 + ndy * ndy >= 1.0) continue;

                    const idx = colBase | by;
                    if (outData[idx] === stoneId) {
                        outData[idx] = oreId;
                    }
                }
            }
        }
    }
}

let _carveOuterRng = 0;

function nextCarveHash(s) {
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
}

function seedCarveOuterRng(cx, cz, seedMix, salt) {
    _carveOuterRng = (Math.imul(cx | 0, 374761393) ^ Math.imul(cz | 0, 668265263) ^ (seedMix | 0) ^ (salt | 0)) | 0;
}

function nextCarveOuterU32() {
    _carveOuterRng = (_carveOuterRng + 0x6D2B79F5) | 0;
    return nextCarveHash(_carveOuterRng);
}

/**
 * Java Edition MapGenCaves 準拠: 分岐トンネル＆円形ドーム空洞のゼロGCカービング
 */
function carveCaveTunnel(
    outData, baseX, baseZ, tunnelSeed,
    startX, startY, startZ, width, yaw, pitch,
    startStep, maxSteps, heightScale,
    skyId, stoneId, dirtId, grassId, sandId, sandstoneId, waterId, lavaId,
    snowId = 0, gravelId = 0, forceSteep = false, noSplit = false
) {
    let s = tunnelSeed | 0;
    const chunkCenterX = baseX + 8.0;
    const chunkCenterZ = baseZ + 8.0;
    let curX = startX;
    let curY = startY;
    let curZ = startZ;
    let yawVel = 0.0;
    let pitchVel = 0.0;

    if (maxSteps <= 0) {
        const j = CAVE_CARVE_RANGE * 16 - 16;
        s = (s + 0x6D2B79F5) | 0;
        maxSteps = j - ((nextCarveHash(s) % (j >> 2)) | 0);
    }

    let isRoom = false;
    if (startStep === -1) {
        startStep = maxSteps >> 1;
        isRoom = true;
    }

    // 開始座標から最大到達可能距離でも自チャンクへ届かない場合は円形距離で即終了（部屋・四隅の遠方トンネルを丸ごと省略）
    const initDx = startX - chunkCenterX;
    const initDz = startZ - chunkCenterZ;
    const remInit = isRoom ? 1 : (maxSteps - startStep);
    const maxHorizR = 1.5 + (width > 1.0 ? width : 1.0);
    const maxInitDist = remInit + 17.0 + maxHorizR * 2.0;
    if (initDx * initDx + initDz * initDz > maxInitDist * maxInitDist) {
        return;
    }

    s = (s + 0x6D2B79F5) | 0;
    const splitStep = ((nextCarveHash(s) % Math.max(1, maxSteps >> 1)) | 0) + (maxSteps >> 2);
    s = (s + 0x6D2B79F5) | 0;
    const steepFlag = forceSteep || (nextCarveHash(s) % 6) === 0;

    const maxReach = width + 2.0 + 16.0;
    const maxReachSq = maxReach * maxReach;
    const broadMargin = 16.0 + (1.5 + (width > 0 ? width : 0)) * 2.0;
    const piOverMaxSteps = Math.PI / maxSteps;

    for (let step = startStep; step < maxSteps; step++) {
        const cosP = Math.cos(pitch);
        curX += Math.cos(yaw) * cosP;
        curY += Math.sin(pitch);
        curZ += Math.sin(yaw) * cosP;

        pitch *= steepFlag ? 0.92 : 0.7;
        pitch += pitchVel * 0.1;
        yaw += yawVel * 0.1;
        pitchVel *= 0.9;
        yawVel *= 0.75;

        s = (s + 0x6D2B79F5) | 0; const rP1 = nextCarveHash(s) * INV_2_32;
        s = (s + 0x6D2B79F5) | 0; const rP2 = nextCarveHash(s) * INV_2_32;
        s = (s + 0x6D2B79F5) | 0; const rP3 = nextCarveHash(s) * INV_2_32;
        pitchVel += (rP1 - rP2) * rP3 * 2.0;

        s = (s + 0x6D2B79F5) | 0; const rY1 = nextCarveHash(s) * INV_2_32;
        s = (s + 0x6D2B79F5) | 0; const rY2 = nextCarveHash(s) * INV_2_32;
        s = (s + 0x6D2B79F5) | 0; const rY3 = nextCarveHash(s) * INV_2_32;
        yawVel += (rY1 - rY2) * rY3 * 4.0;

        const dcx = curX - chunkCenterX;
        const dcz = curZ - chunkCenterZ;
        const distSq = dcx * dcx + dcz * dcz;

        if (!isRoom && step === splitStep && width > 1.0 && maxSteps > 0) {
            if (noSplit) return;
            const maxSplitDist = (maxSteps - step) + 22.0;
            if (distSq > maxSplitDist * maxSplitDist) {
                return;
            }
            s = (s + 0x6D2B79F5) | 0; const seedL = nextCarveHash(s) | 0;
            s = (s + 0x6D2B79F5) | 0; const widthL = nextCarveHash(s) * INV_2_32 * 0.5 + 0.5;
            s = (s + 0x6D2B79F5) | 0; const seedR = nextCarveHash(s) | 0;
            s = (s + 0x6D2B79F5) | 0; const widthR = nextCarveHash(s) * INV_2_32 * 0.5 + 0.5;

            carveCaveTunnel(
                outData, baseX, baseZ, seedL,
                curX, curY, curZ, widthL, yaw - Math.PI * 0.5, pitch / 3.0,
                step, maxSteps, 1.0,
                skyId, stoneId, dirtId, grassId, sandId, sandstoneId, waterId, lavaId,
                snowId, gravelId, false
            );
            carveCaveTunnel(
                outData, baseX, baseZ, seedR,
                curX, curY, curZ, widthR, yaw + Math.PI * 0.5, pitch / 3.0,
                step, maxSteps, 1.0,
                skyId, stoneId, dirtId, grassId, sandId, sandstoneId, waterId, lavaId,
                snowId, gravelId, false
            );
            return;
        }

        const rem = maxSteps - step;
        if (distSq - rem * rem > maxReachSq) {
            return;
        }

        let doCarve = isRoom;
        if (!doCarve) {
            s = (s + 0x6D2B79F5) | 0;
            doCarve = (nextCarveHash(s) & 3) !== 0;
        }
        if (!doCarve) continue;

        if (
            dcx < -broadMargin || dcx > broadMargin ||
            dcz < -broadMargin || dcz > broadMargin
        ) {
            continue;
        }

        const horizR = 1.5 + Math.sin(step * piOverMaxSteps) * width;
        const vertR = horizR * heightScale;
        const exactMargin = 16.0 + horizR * 2.0;
        if (
            dcx < -exactMargin || dcx > exactMargin ||
            dcz < -exactMargin || dcz > exactMargin
        ) {
            continue;
        }

        let minX = Math.floor(curX - horizR) - baseX - 1;
        let maxX = Math.floor(curX + horizR) - baseX + 1;
        let minY = Math.floor(curY - vertR) - 1;
        let maxY = Math.floor(curY + vertR) + 1;
        let minZ = Math.floor(curZ - horizR) - baseZ - 1;
        let maxZ = Math.floor(curZ + horizR) - baseZ + 1;

        if (minX < 0) minX = 0;
        if (maxX > 16) maxX = 16;
        if (minY < 1) minY = 1;
        if (maxY > 127) maxY = 127;
        if (minZ < 0) minZ = 0;
        if (maxZ > 16) maxZ = 16;

        if (minX >= maxX || minY >= maxY || minZ >= maxZ) {
            if (isRoom) break;
            continue;
        }

        let hitWater = false;
        waterCheckC: for (let lx = minX; lx < maxX; lx++) {
            const xOff = lx << 12;
            for (let lz = minZ; lz < maxZ; lz++) {
                const colBase = xOff | (lz << 8);
                const isEdge = (lx === minX || lx === maxX - 1 || lz === minZ || lz === maxZ - 1);
                for (let y = maxY; y >= minY - 1; y--) {
                    if (y >= 0 && y < 128 && outData[colBase | y] === waterId) {
                        hitWater = true;
                        break waterCheckC;
                    }
                    if (y !== minY - 1 && !isEdge) {
                        y = minY;
                    }
                }
            }
        }

        if (!hitWater) {
            const invH = 1.0 / horizR;
            const invV = 1.0 / vertR;
            for (let lx = minX; lx < maxX; lx++) {
                const nx = (lx + baseX + 0.5 - curX) * invH;
                const nx2 = nx * nx;
                if (nx2 >= 1.0) continue;
                const xOff = lx << 12;

                for (let lz = minZ; lz < maxZ; lz++) {
                    const nz = (lz + baseZ + 0.5 - curZ) * invH;
                    const nxz2 = nx2 + nz * nz;
                    if (nxz2 >= 1.0) continue;
                    const colBase = xOff | (lz << 8);

                    let dugGrass = false;
                    for (let y = maxY - 1; y >= minY; y--) {
                        const ny = (y + 0.5 - curY) * invV;
                        if (ny > -0.7 && nxz2 + ny * ny < 1.0) {
                            const idx = colBase | y;
                            const cur = outData[idx];
                            if (cur === grassId) dugGrass = true;
                            if (
                                cur === stoneId || cur === dirtId || cur === grassId ||
                                cur === sandId || cur === sandstoneId ||
                                (snowId !== 0 && cur === snowId) || (gravelId !== 0 && cur === gravelId)
                            ) {
                                if (y < 11) {
                                    outData[idx] = lavaId;
                                } else {
                                    outData[idx] = skyId;
                                    if (dugGrass && y > 1 && outData[colBase | (y - 1)] === dirtId) {
                                        outData[colBase | (y - 1)] = grassId;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        if (isRoom) break;
    }
}

/**
 * Java Edition MapGenRavine 準拠: 段々壁面プロファイル付きの深い渓谷カービング
 */
function carveRavineTunnel(
    outData, baseX, baseZ, ravineSeed,
    startX, startY, startZ, width, yaw, pitch,
    maxSteps, heightScale,
    skyId, stoneId, dirtId, grassId, sandId, sandstoneId, waterId, lavaId,
    snowId = 0, gravelId = 0
) {
    let s = ravineSeed | 0;
    const chunkCenterX = baseX + 8.0;
    const chunkCenterZ = baseZ + 8.0;
    let curX = startX;
    let curY = startY;
    let curZ = startZ;
    let yawVel = 0.0;
    let pitchVel = 0.0;

    if (maxSteps <= 0) {
        const j = CAVE_CARVE_RANGE * 16 - 16;
        s = (s + 0x6D2B79F5) | 0;
        maxSteps = j - ((nextCarveHash(s) % (j >> 2)) | 0);
    }

    // 開始座標から最大到達可能距離でも自チャンクへ届かない場合は円形距離で壁面生成ごと省略
    const initDx = startX - chunkCenterX;
    const initDz = startZ - chunkCenterZ;
    const maxRavineDist = maxSteps + 17.0 + (1.5 + width) * 2.0;
    if (initDx * initDx + initDz * initDz > maxRavineDist * maxRavineDist) {
        return;
    }

    let ledgeScale = 1.0;
    for (let y = 0; y < 128; y++) {
        s = (s + 0x6D2B79F5) | 0;
        if (y === 0 || (nextCarveHash(s) % 3) === 0) {
            s = (s + 0x6D2B79F5) | 0; const f1 = nextCarveHash(s) * INV_2_32;
            s = (s + 0x6D2B79F5) | 0; const f2 = nextCarveHash(s) * INV_2_32;
            ledgeScale = 1.0 + f1 * f2;
        }
        _ravineWallScale[y] = ledgeScale * ledgeScale;
    }

    const maxReach = width + 2.0 + 16.0;
    const maxReachSq = maxReach * maxReach;
    const broadMargin = 16.0 + (1.5 + (width > 0 ? width : 0)) * 2.0;
    const piOverMaxSteps = Math.PI / maxSteps;

    for (let step = 0; step < maxSteps; step++) {
        // 乱数系列を完全一致させるため先に2回消費し、Math.sin はチャンク到達時のみ計算
        s = (s + 0x6D2B79F5) | 0; const rHoriz = nextCarveHash(s);
        s = (s + 0x6D2B79F5) | 0; const rVert = nextCarveHash(s);

        const cosP = Math.cos(pitch);
        curX += Math.cos(yaw) * cosP;
        curY += Math.sin(pitch);
        curZ += Math.sin(yaw) * cosP;

        pitch *= 0.7;
        pitch += pitchVel * 0.05;
        yaw += yawVel * 0.05;
        pitchVel *= 0.8;
        yawVel *= 0.5;

        s = (s + 0x6D2B79F5) | 0; const rP1 = nextCarveHash(s) * INV_2_32;
        s = (s + 0x6D2B79F5) | 0; const rP2 = nextCarveHash(s) * INV_2_32;
        s = (s + 0x6D2B79F5) | 0; const rP3 = nextCarveHash(s) * INV_2_32;
        pitchVel += (rP1 - rP2) * rP3 * 2.0;

        s = (s + 0x6D2B79F5) | 0; const rY1 = nextCarveHash(s) * INV_2_32;
        s = (s + 0x6D2B79F5) | 0; const rY2 = nextCarveHash(s) * INV_2_32;
        s = (s + 0x6D2B79F5) | 0; const rY3 = nextCarveHash(s) * INV_2_32;
        yawVel += (rY1 - rY2) * rY3 * 4.0;

        const dcx = curX - chunkCenterX;
        const dcz = curZ - chunkCenterZ;
        const rem = maxSteps - step;
        if (dcx * dcx + dcz * dcz - rem * rem > maxReachSq) {
            return;
        }

        if (
            dcx < -broadMargin || dcx > broadMargin ||
            dcz < -broadMargin || dcz > broadMargin
        ) {
            continue;
        }

        const baseHorizR = 1.5 + Math.sin(step * piOverMaxSteps) * width;
        const horizR = baseHorizR * (rHoriz * INV_2_32 * 0.25 + 0.75);
        const vertR = (baseHorizR * heightScale) * (rVert * INV_2_32 * 0.25 + 0.75);
        const exactMargin = 16.0 + horizR * 2.0;
        if (
            dcx < -exactMargin || dcx > exactMargin ||
            dcz < -exactMargin || dcz > exactMargin
        ) {
            continue;
        }

        let minX = Math.floor(curX - horizR) - baseX - 1;
        let maxX = Math.floor(curX + horizR) - baseX + 1;
        let minY = Math.floor(curY - vertR) - 1;
        let maxY = Math.floor(curY + vertR * 1.75) + 1;
        let minZ = Math.floor(curZ - horizR) - baseZ - 1;
        let maxZ = Math.floor(curZ + horizR) - baseZ + 1;

        if (minX < 0) minX = 0;
        if (maxX > 16) maxX = 16;
        if (minY < 1) minY = 1;
        if (maxY > 127) maxY = 127;
        if (minZ < 0) minZ = 0;
        if (maxZ > 16) maxZ = 16;

        if (minX >= maxX || minY >= maxY || minZ >= maxZ) continue;

        let hitWater = false;
        waterCheckR: for (let lx = minX; lx < maxX; lx++) {
            const xOff = lx << 12;
            for (let lz = minZ; lz < maxZ; lz++) {
                const colBase = xOff | (lz << 8);
                const isEdge = (lx === minX || lx === maxX - 1 || lz === minZ || lz === maxZ - 1);
                for (let y = maxY; y >= minY - 1; y--) {
                    if (y >= 0 && y < 128 && outData[colBase | y] === waterId) {
                        hitWater = true;
                        break waterCheckR;
                    }
                    if (y !== minY - 1 && !isEdge) {
                        y = minY;
                    }
                }
            }
        }

        if (!hitWater) {
            const invH = 1.0 / horizR;
            const invV = 1.0 / vertR;
            for (let lx = minX; lx < maxX; lx++) {
                const nx = (lx + baseX + 0.5 - curX) * invH;
                const nx2 = nx * nx;
                if (nx2 >= 1.0) continue;
                const xOff = lx << 12;

                for (let lz = minZ; lz < maxZ; lz++) {
                    const nz = (lz + baseZ + 0.5 - curZ) * invH;
                    const nxz2 = nx2 + nz * nz;
                    if (nxz2 >= 1.0) continue;
                    const colBase = xOff | (lz << 8);

                    let dugGrass = false;
                    for (let y = maxY - 1; y >= minY; y--) {
                        const ny = (y + 0.5 - curY) * invV;
                        if (nxz2 * _ravineWallScale[y] + (ny * ny) * (1.0 / 6.0) < 1.0) {
                            const idx = colBase | y;
                            const cur = outData[idx];
                            if (cur === grassId) dugGrass = true;
                            if (
                                cur === stoneId || cur === dirtId || cur === grassId ||
                                cur === sandId || cur === sandstoneId ||
                                (snowId !== 0 && cur === snowId) || (gravelId !== 0 && cur === gravelId)
                            ) {
                                if (y < 11) {
                                    outData[idx] = lavaId;
                                } else {
                                    outData[idx] = skyId;
                                    if (dugGrass && y > 1 && outData[colBase | (y - 1)] === dirtId) {
                                        outData[colBase | (y - 1)] = grassId;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

const EMPTY_CARVE_LIST = Object.freeze([]);
const MAX_CARVE_ORIGIN_CACHE = 1024;

function traceCaveTunnel(
    entries, tunnelSeed,
    startX, startY, startZ, width, yaw, pitch,
    startStep, maxSteps, heightScale, forceSteep
) {
    let s = tunnelSeed | 0;
    let curX = startX;
    let curY = startY;
    let curZ = startZ;
    let curYaw = yaw;
    let curPitch = pitch;
    let yawVel = 0.0;
    let pitchVel = 0.0;

    let resolvedMaxSteps = maxSteps;
    if (resolvedMaxSteps <= 0) {
        const j = CAVE_CARVE_RANGE * 16 - 16;
        s = (s + 0x6D2B79F5) | 0;
        resolvedMaxSteps = j - ((nextCarveHash(s) % (j >> 2)) | 0);
    }

    let isRoom = false;
    let resolvedStartStep = startStep;
    if (resolvedStartStep === -1) {
        resolvedStartStep = resolvedMaxSteps >> 1;
        isRoom = true;
    }

    s = (s + 0x6D2B79F5) | 0;
    const splitStep = ((nextCarveHash(s) % Math.max(1, resolvedMaxSteps >> 1)) | 0) + (resolvedMaxSteps >> 2);
    s = (s + 0x6D2B79F5) | 0;
    const steepFlag = forceSteep || (nextCarveHash(s) % 6) === 0;

    const piOverMaxSteps = Math.PI / resolvedMaxSteps;
    let minX = 0x7FFFFFFF;
    let maxX = -0x7FFFFFFF;
    let minZ = 0x7FFFFFFF;
    let maxZ = -0x7FFFFFFF;

    for (let step = resolvedStartStep; step < resolvedMaxSteps; step++) {
        const cosP = Math.cos(curPitch);
        curX += Math.cos(curYaw) * cosP;
        curY += Math.sin(curPitch);
        curZ += Math.sin(curYaw) * cosP;

        curPitch *= steepFlag ? 0.92 : 0.7;
        curPitch += pitchVel * 0.1;
        curYaw += yawVel * 0.1;
        pitchVel *= 0.9;
        yawVel *= 0.75;

        s = (s + 0x6D2B79F5) | 0; const rP1 = nextCarveHash(s) * INV_2_32;
        s = (s + 0x6D2B79F5) | 0; const rP2 = nextCarveHash(s) * INV_2_32;
        s = (s + 0x6D2B79F5) | 0; const rP3 = nextCarveHash(s) * INV_2_32;
        pitchVel += (rP1 - rP2) * rP3 * 2.0;

        s = (s + 0x6D2B79F5) | 0; const rY1 = nextCarveHash(s) * INV_2_32;
        s = (s + 0x6D2B79F5) | 0; const rY2 = nextCarveHash(s) * INV_2_32;
        s = (s + 0x6D2B79F5) | 0; const rY3 = nextCarveHash(s) * INV_2_32;
        yawVel += (rY1 - rY2) * rY3 * 4.0;

        if (!isRoom && step === splitStep && width > 1.0 && resolvedMaxSteps > 0) {
            if (minX <= maxX) {
                entries.push({
                    isRavine: false,
                    minX, maxX, minZ, maxZ,
                    seed: tunnelSeed,
                    startX, startY, startZ, width, yaw, pitch,
                    startStep, maxSteps, heightScale, forceSteep
                });
            }
            s = (s + 0x6D2B79F5) | 0; const seedL = nextCarveHash(s) | 0;
            s = (s + 0x6D2B79F5) | 0; const widthL = nextCarveHash(s) * INV_2_32 * 0.5 + 0.5;
            s = (s + 0x6D2B79F5) | 0; const seedR = nextCarveHash(s) | 0;
            s = (s + 0x6D2B79F5) | 0; const widthR = nextCarveHash(s) * INV_2_32 * 0.5 + 0.5;

            traceCaveTunnel(
                entries, seedL,
                curX, curY, curZ, widthL, curYaw - Math.PI * 0.5, curPitch / 3.0,
                step, resolvedMaxSteps, 1.0, false
            );
            traceCaveTunnel(
                entries, seedR,
                curX, curY, curZ, widthR, curYaw + Math.PI * 0.5, curPitch / 3.0,
                step, resolvedMaxSteps, 1.0, false
            );
            return;
        }

        let doCarve = isRoom;
        if (!doCarve) {
            s = (s + 0x6D2B79F5) | 0;
            doCarve = (nextCarveHash(s) & 3) !== 0;
        }
        if (!doCarve) continue;

        const horizR = 1.5 + Math.sin(step * piOverMaxSteps) * width;
        const vertR = horizR * heightScale;
        const y0 = Math.floor(curY - vertR) - 1;
        const y1 = Math.floor(curY + vertR) + 1;
        if (y1 > 1 && y0 < 127) {
            const x0 = Math.floor(curX - horizR) - 1;
            const x1 = Math.floor(curX + horizR) + 1;
            const z0 = Math.floor(curZ - horizR) - 1;
            const z1 = Math.floor(curZ + horizR) + 1;
            if (x0 < minX) minX = x0;
            if (x1 > maxX) maxX = x1;
            if (z0 < minZ) minZ = z0;
            if (z1 > maxZ) maxZ = z1;
        }

        if (isRoom) break;
    }

    if (minX <= maxX) {
        entries.push({
            isRavine: false,
            minX, maxX, minZ, maxZ,
            seed: tunnelSeed,
            startX, startY, startZ, width, yaw, pitch,
            startStep, maxSteps, heightScale, forceSteep
        });
    }
}

function traceRavineTunnel(
    entries, ravineSeed,
    startX, startY, startZ, width, yaw, pitch,
    maxSteps, heightScale
) {
    let s = ravineSeed | 0;
    let curX = startX;
    let curY = startY;
    let curZ = startZ;
    let curYaw = yaw;
    let curPitch = pitch;
    let yawVel = 0.0;
    let pitchVel = 0.0;

    let resolvedMaxSteps = maxSteps;
    if (resolvedMaxSteps <= 0) {
        const j = CAVE_CARVE_RANGE * 16 - 16;
        s = (s + 0x6D2B79F5) | 0;
        resolvedMaxSteps = j - ((nextCarveHash(s) % (j >> 2)) | 0);
    }

    // carveRavineTunnel の壁面テーブル生成と同回数だけ乱数状態を進める
    for (let y = 0; y < 128; y++) {
        s = (s + 0x6D2B79F5) | 0;
        if (y === 0 || (nextCarveHash(s) % 3) === 0) {
            s = (s + 0x6D2B79F5) | 0;
            s = (s + 0x6D2B79F5) | 0;
        }
    }

    const piOverMaxSteps = Math.PI / resolvedMaxSteps;
    let minX = 0x7FFFFFFF;
    let maxX = -0x7FFFFFFF;
    let minZ = 0x7FFFFFFF;
    let maxZ = -0x7FFFFFFF;

    for (let step = 0; step < resolvedMaxSteps; step++) {
        s = (s + 0x6D2B79F5) | 0; const rHoriz = nextCarveHash(s);
        s = (s + 0x6D2B79F5) | 0; const rVert = nextCarveHash(s);

        const cosP = Math.cos(curPitch);
        curX += Math.cos(curYaw) * cosP;
        curY += Math.sin(curPitch);
        curZ += Math.sin(curYaw) * cosP;

        curPitch *= 0.7;
        curPitch += pitchVel * 0.05;
        curYaw += yawVel * 0.05;
        pitchVel *= 0.8;
        yawVel *= 0.5;

        s = (s + 0x6D2B79F5) | 0; const rP1 = nextCarveHash(s) * INV_2_32;
        s = (s + 0x6D2B79F5) | 0; const rP2 = nextCarveHash(s) * INV_2_32;
        s = (s + 0x6D2B79F5) | 0; const rP3 = nextCarveHash(s) * INV_2_32;
        pitchVel += (rP1 - rP2) * rP3 * 2.0;

        s = (s + 0x6D2B79F5) | 0; const rY1 = nextCarveHash(s) * INV_2_32;
        s = (s + 0x6D2B79F5) | 0; const rY2 = nextCarveHash(s) * INV_2_32;
        s = (s + 0x6D2B79F5) | 0; const rY3 = nextCarveHash(s) * INV_2_32;
        yawVel += (rY1 - rY2) * rY3 * 4.0;

        const baseHorizR = 1.5 + Math.sin(step * piOverMaxSteps) * width;
        const horizR = baseHorizR * (rHoriz * INV_2_32 * 0.25 + 0.75);
        const vertR = (baseHorizR * heightScale) * (rVert * INV_2_32 * 0.25 + 0.75);

        const y0 = Math.floor(curY - vertR) - 1;
        const y1 = Math.floor(curY + vertR * 1.75) + 1;
        if (y1 > 1 && y0 < 127) {
            const x0 = Math.floor(curX - horizR) - 1;
            const x1 = Math.floor(curX + horizR) + 1;
            const z0 = Math.floor(curZ - horizR) - 1;
            const z1 = Math.floor(curZ + horizR) + 1;
            if (x0 < minX) minX = x0;
            if (x1 > maxX) maxX = x1;
            if (z0 < minZ) minZ = z0;
            if (z1 > maxZ) maxZ = z1;
        }
    }

    if (minX <= maxX) {
        entries.push({
            isRavine: true,
            minX, maxX, minZ, maxZ,
            seed: ravineSeed,
            startX, startY, startZ, width, yaw, pitch,
            startStep: 0, maxSteps, heightScale, forceSteep: false
        });
    }
}

function getOrBuildCarveOriginEntries(carveOriginCache, ncx, ncz, seedMix, seaLevel) {
    const key = ((ncx & 0xFFFF) << 16) | (ncz & 0xFFFF);
    let entries = carveOriginCache.get(key);
    if (entries !== undefined) return entries;

    const nBaseX = ncx << 4;
    const nBaseZ = ncz << 4;
    entries = null;

    // 1. Java Edition 1.7.10〜1.12.2 MapGenCaves (1/7 チャンクで地下洞窟系発生)
    seedCarveOuterRng(ncx, ncz, seedMix, 0xCA7E1);
    const r1 = (nextCarveOuterU32() % 15) + 1;
    const r2 = (nextCarveOuterU32() % r1) + 1;
    let caveCount = (nextCarveOuterU32() % r2) | 0;
    if ((nextCarveOuterU32() % 7) !== 0) caveCount = 0;

    for (let i = 0; i < caveCount; i++) {
        if (entries === null) entries = [];
        const sx = nBaseX + (nextCarveOuterU32() & 15);
        const syMax = (nextCarveOuterU32() % 120) + 8;
        const sy = (nextCarveOuterU32() % syMax) | 0;
        const sz = nBaseZ + (nextCarveOuterU32() & 15);
        let tunnels = 1;

        if ((nextCarveOuterU32() & 3) === 0) {
            const roomSeed = nextCarveOuterU32() | 0;
            const roomW = 1.0 + nextCarveOuterU32() * INV_2_32 * 6.0;
            traceCaveTunnel(
                entries, roomSeed,
                sx, sy, sz, roomW, 0.0, 0.0, -1, -1, 0.5, false
            );
            tunnels += (nextCarveOuterU32() & 3);
        }

        for (let j = 0; j < tunnels; j++) {
            const yaw = nextCarveOuterU32() * INV_2_32 * Math.PI * 2.0;
            const pitch = (nextCarveOuterU32() * INV_2_32 - 0.5) * 0.25;
            let width = nextCarveOuterU32() * INV_2_32 * 2.0 + nextCarveOuterU32() * INV_2_32;
            if ((nextCarveOuterU32() % 10) === 0) {
                const f1 = nextCarveOuterU32() * INV_2_32;
                const f2 = nextCarveOuterU32() * INV_2_32;
                width *= f1 * f2 * 3.0 + 1.0;
            }
            const tunnelSeed = nextCarveOuterU32() | 0;
            traceCaveTunnel(
                entries, tunnelSeed,
                sx, sy, sz, width, yaw, pitch, 0, 0, 1.0, false
            );
        }
    }

    // 1-B. 地表洞窟口（地表帯 Y=seaLevel+3..+20 から斜め下へ潜り込む自然洞窟入口・1/12チャンク）
    seedCarveOuterRng(ncx, ncz, seedMix, 0x50FC4);
    if ((nextCarveOuterU32() % 12) === 0) {
        if (entries === null) entries = [];
        const sx = nBaseX + (nextCarveOuterU32() & 15);
        const sy = seaLevel + 3 + ((nextCarveOuterU32() % 18) | 0);
        const sz = nBaseZ + (nextCarveOuterU32() & 15);
        const yaw = nextCarveOuterU32() * INV_2_32 * Math.PI * 2.0;
        const pitch = -(0.35 + nextCarveOuterU32() * INV_2_32 * 0.35);
        const width = 1.4 + nextCarveOuterU32() * INV_2_32 * 1.6;
        const maxSteps = 56 + ((nextCarveOuterU32() % 44) | 0);
        const entranceSeed = nextCarveOuterU32() | 0;
        traceCaveTunnel(
            entries, entranceSeed,
            sx, sy, sz, width, yaw, pitch, 0, maxSteps, 1.0, true
        );
    }

    // 2. Java Edition 1.7.10〜1.12.2 MapGenRavine (1/40 チャンク: 地上露出型と地下型を両立)
    seedCarveOuterRng(ncx, ncz, seedMix, 0x8A71E);
    if ((nextCarveOuterU32() % 40) === 0) {
        if (entries === null) entries = [];
        const sx = nBaseX + (nextCarveOuterU32() & 15);
        const isSurfaceRavine = (nextCarveOuterU32() & 1) === 0;
        const sy = isSurfaceRavine
            ? (seaLevel - 14 + ((nextCarveOuterU32() % 18) | 0))
            : (((nextCarveOuterU32() % ((nextCarveOuterU32() % 40) + 8)) | 0) + 20);
        const sz = nBaseZ + (nextCarveOuterU32() & 15);
        const yaw = nextCarveOuterU32() * INV_2_32 * Math.PI * 2.0;
        const pitch = (nextCarveOuterU32() * INV_2_32 - 0.5) * 0.25;
        const width = (nextCarveOuterU32() * INV_2_32 * 2.0 + nextCarveOuterU32() * INV_2_32) * 2.0;
        const ravineSeed = nextCarveOuterU32() | 0;
        traceRavineTunnel(
            entries, ravineSeed,
            sx, sy, sz, width, yaw, pitch, 0, 3.0
        );
    }

    const result = (entries !== null && entries.length > 0) ? entries : EMPTY_CARVE_LIST;
    if (carveOriginCache.size >= MAX_CARVE_ORIGIN_CACHE) {
        const iter = carveOriginCache.keys();
        for (let k = 0; k < 128; k++) {
            const oldKey = iter.next().value;
            if (oldKey === undefined) break;
            carveOriginCache.delete(oldKey);
        }
    }
    carveOriginCache.set(key, result);
    return result;
}

function carveCavesAndRavinesForChunk(
    outData, cx, cz, seedMix, seaLevel,
    skyId, stoneId, dirtId, grassId, sandId, sandstoneId, waterId, lavaId,
    snowId = 0, gravelId = 0, carveOriginCache = null
) {
    const baseX = cx << 4;
    const baseZ = cz << 4;
    const baseXEnd = baseX + 16;
    const baseZEnd = baseZ + 16;

    for (let ox = -CAVE_CARVE_RANGE; ox <= CAVE_CARVE_RANGE; ox++) {
        const ncx = cx + ox;
        for (let oz = -CAVE_CARVE_RANGE; oz <= CAVE_CARVE_RANGE; oz++) {
            const ncz = cz + oz;
            const entries = getOrBuildCarveOriginEntries(carveOriginCache, ncx, ncz, seedMix, seaLevel);
            const len = entries.length;
            if (len === 0) continue;

            for (let i = 0; i < len; i++) {
                const e = entries[i];
                if (e.maxX <= baseX || e.minX >= baseXEnd || e.maxZ <= baseZ || e.minZ >= baseZEnd) {
                    continue;
                }
                if (e.isRavine) {
                    carveRavineTunnel(
                        outData, baseX, baseZ, e.seed,
                        e.startX, e.startY, e.startZ, e.width, e.yaw, e.pitch, e.maxSteps, e.heightScale,
                        skyId, stoneId, dirtId, grassId, sandId, sandstoneId, waterId, lavaId,
                        snowId, gravelId
                    );
                } else {
                    carveCaveTunnel(
                        outData, baseX, baseZ, e.seed,
                        e.startX, e.startY, e.startZ, e.width, e.yaw, e.pitch,
                        e.startStep, e.maxSteps, e.heightScale,
                        skyId, stoneId, dirtId, grassId, sandId, sandstoneId, waterId, lavaId,
                        snowId, gravelId, e.forceSteep, true
                    );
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
    const colBaseYBuf = new Float32Array(D_SX * D_SZ);
    const colAmpBuf = new Float32Array(D_SX * D_SZ);
    const carveOriginCache = new Map();
    let carveCacheSeaLevel = -1;
    let currentSeed = 0;

    function perlin2D(x, y) {
        let xi = x | 0; if (x < xi) xi--;
        let yi = y | 0; if (y < yi) yi--;

        const X = xi & 255;
        const Y = yi & 255;
        const xf = x - xi;
        const yf = y - yi;
        const u = xf * xf * xf * (xf * (xf * 6 - 15) + 10);
        const v = yf * yf * yf * (yf * (yf * 6 - 15) + 10);

        const pX = p[X] + Y;
        const pX1 = p[X + 1] + Y;
        const g00 = grad2D(p[pX], xf, yf);
        const g10 = grad2D(p[pX1], xf - 1, yf);
        const g01 = grad2D(p[pX + 1], xf, yf - 1);
        const g11 = grad2D(p[pX1 + 1], xf - 1, yf - 1);

        const x0 = g00 + u * (g10 - g00);
        const x1 = g01 + u * (g11 - g01);
        return x0 + v * (x1 - x0);
    }

    function fractal2D(x, z, octaves = 3, persistence = 0.5) {
        if (octaves === 2 && persistence === 0.5) {
            return (perlin2D(x, z) + perlin2D(x * 2.0, z * 2.0) * 0.5) * (1.0 / 1.5);
        }
        if (octaves === 3 && persistence === 0.5) {
            return (perlin2D(x, z) + perlin2D(x * 2.0, z * 2.0) * 0.5 + perlin2D(x * 4.0, z * 4.0) * 0.25) * (1.0 / 1.75);
        }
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
        let xi = x | 0; if (x < xi) xi--;
        let yi = y | 0; if (y < yi) yi--;
        let zi = z | 0; if (z < zi) zi--;

        const X = xi & 255;
        const Y = yi & 255;
        const Z = zi & 255;
        const xf = x - xi;
        const yf = y - yi;
        const zf = z - zi;

        const u = xf * xf * xf * (xf * (xf * 6 - 15) + 10);
        const v = yf * yf * yf * (yf * (yf * 6 - 15) + 10);
        const w = zf * zf * zf * (zf * (zf * 6 - 15) + 10);
        const xf1 = xf - 1;
        const yf1 = yf - 1;
        const zf1 = zf - 1;

        const A = p[X] + Y;
        const AA = p[A] + Z;
        const AB = p[A + 1] + Z;
        const B = p[X + 1] + Y;
        const BA = p[B] + Z;
        const BB = p[B + 1] + Z;

        const g000 = grad3D(p[AA], xf, yf, zf);
        const g100 = grad3D(p[BA], xf1, yf, zf);
        const g010 = grad3D(p[AB], xf, yf1, zf);
        const g110 = grad3D(p[BB], xf1, yf1, zf);
        const g001 = grad3D(p[AA + 1], xf, yf, zf1);
        const g101 = grad3D(p[BA + 1], xf1, yf, zf1);
        const g011 = grad3D(p[AB + 1], xf, yf1, zf1);
        const g111 = grad3D(p[BB + 1], xf1, yf1, zf1);

        const x00 = g000 + u * (g100 - g000);
        const x10 = g010 + u * (g110 - g010);
        const x01 = g001 + u * (g101 - g001);
        const x11 = g011 + u * (g111 - g011);

        const y0 = x00 + v * (x10 - x00);
        const y1 = x01 + v * (x11 - x01);
        return y0 + w * (y1 - y0);
    }

    function fractal3D(x, y, z, octaves = 3, persistence = 0.5) {
        if (octaves === 3 && persistence === 0.5) {
            return (
                perlin3D(x, y, z) +
                perlin3D(x * 2.0, y * 2.0, z * 2.0) * 0.5 +
                perlin3D(x * 4.0, y * 4.0, z * 4.0) * 0.25
            ) * (1.0 / 1.75);
        }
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
        carveOriginCache.clear();
        carveCacheSeaLevel = -1;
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
    function generateChunkBaseTerrain(cx, cz, outData, seaLevel, blockIds, biomeList, outBiome24 = null) {
        outData.fill(0);

        const baseX = (cx << 4) | 0;
        const baseZ = (cz << 4) | 0;
        const {
            SKY, STONE, DIRT, GRASS, SAND, SANDSTONE, WATER, LAVA, BEDROCK,
            SNOW, GRAVEL, EMERALD_ORE
        } = blockIds;
        const grassBlockId = GRASS || (biomeList[0] ? (biomeList[0].topBlock | 0) : 0);

        // 1. 33x33 領域の Beta 1.8 バイオームIDを一括取得（5x5パラボリック補間と内部16x16参照を共有）
        const areaBiomes = biomeGen.getArea(baseX - 8, baseZ - 8, 33, 33);
        const firstAreaBiomeId = areaBiomes[0];
        let isUniformAreaBiome = true;
        for (let i = 1; i < 1089; i++) {
            if (areaBiomes[i] !== firstAreaBiomeId) {
                isUniformAreaBiome = false;
                break;
            }
        }

        // メインスレッドのバイオーム色ブレンド用 24x24 領域 (baseX-4..baseX+19) を再利用出力
        if (outBiome24) {
            if (isUniformAreaBiome) {
                outBiome24.fill(firstAreaBiomeId);
            } else {
                for (let rz = 0; rz < 24; rz++) {
                    const srcRow = (rz + 4) * 33 + 4;
                    const dstRow = rz * 24;
                    for (let rx = 0; rx < 24; rx++) {
                        outBiome24[dstRow + rx] = areaBiomes[srcRow + rx];
                    }
                }
            }
        }

        // 2-A. 5x5 各柱の基準高度 baseY・起伏 ampScale とチャンク全体の安全上下限を事前算出
        let chunkMinSolidY = 128.0;
        let chunkMaxAirY = 0.0;
        const uniformBiome = isUniformAreaBiome ? (biomeList[firstAreaBiomeId] || biomeList[0]) : null;

        for (let gx = 0; gx < D_SX; gx++) {
            const wx = baseX + (gx << 2);
            for (let gz = 0; gz < D_SZ; gz++) {
                const wz = baseZ + (gz << 2);

                let blendedMin;
                let blendedMax;
                if (isUniformAreaBiome) {
                    blendedMin = uniformBiome.minHeight;
                    blendedMax = uniformBiome.maxHeight;
                } else {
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

                    blendedMin = minSum / wSum;
                    blendedMax = maxSum / wSum;
                }

                // 低周波の地形うねり（depthNoise）
                const depthNoise = fractal2D(wx * 0.0032 + 31.7, wz * 0.0032 + 89.1, 2);
                const baseY = 63.0 + blendedMin * 17.0 + depthNoise * (2.5 + blendedMax * 8.0);
                const ampScale = 3.6 + blendedMax * 16.5;

                const colIdx25 = gx * D_SZ + gz;
                colBaseYBuf[colIdx25] = baseY;
                colAmpBuf[colIdx25] = ampScale;

                // |terrainNoise * 1.65| <= 1.65 のため、1.85 倍外側なら符号が数学的に確定
                const colSolidY = baseY - ampScale * 0.85;
                const colAirY = baseY + ampScale * 1.85;
                if (colSolidY < chunkMinSolidY) chunkMinSolidY = colSolidY;
                if (colAirY > chunkMaxAirY) chunkMaxAirY = colAirY;
            }
        }

        // 2-B. 5x17x5 3D密度グリッドの計算（確定固体帯・確定空気帯は 3D ノイズ 7 回/点をスキップ）
        for (let gx = 0; gx < D_SX; gx++) {
            const wx = baseX + (gx << 2);
            for (let gz = 0; gz < D_SZ; gz++) {
                const wz = baseZ + (gz << 2);
                const colIdx25 = gx * D_SZ + gz;
                const baseY = colBaseYBuf[colIdx25];
                const ampScale = colAmpBuf[colIdx25];
                const colBase = colIdx25 * D_SY;

                for (let gy = 0; gy < D_SY; gy++) {
                    const wy = gy << 3; // 0, 8, 16, ..., 128

                    // 上下隣接セルも含めチャンク全柱で同符号が確定する帯域は 3D ノイズ計算を省略
                    if (wy + 8 < chunkMinSolidY) {
                        densityGrid[colBase + gy] = 10.0;
                        continue;
                    }
                    if (wy - 8 > chunkMaxAirY) {
                        densityGrid[colBase + gy] = -10.0;
                        continue;
                    }

                    // 本家 Beta 1.8 の 3D セレクター（Java版 BlendedNoise 準拠の短絡評価で不要な3Dノイズをスキップ）
                    const nSel = clamp01(0.5 + perlin3D(wx * 0.0075 + 53.1, wy * 0.015, wz * 0.0075 + 79.7) * 1.45);
                    let terrainNoise;
                    if (nSel <= 0.0) {
                        terrainNoise = fractal3D(wx * 0.011, wy * 0.020, wz * 0.011, 3);
                    } else if (nSel >= 1.0) {
                        terrainNoise = fractal3D(wx * 0.023 + 113.5, wy * 0.032, wz * 0.023 + 227.3, 3);
                    } else {
                        const nLow = fractal3D(wx * 0.011, wy * 0.020, wz * 0.011, 3);
                        const nHigh = fractal3D(wx * 0.023 + 113.5, wy * 0.032, wz * 0.023 + 227.3, 3);
                        terrainNoise = lerp(nLow, nHigh, nSel);
                    }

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

        // 4. Beta 1.8 準拠 replaceBlocksForBiome（確定空気帯・確定固体帯スキップ ＋ 表土・海底置換 ＋ 岩盤層 Y=0..4）
        const seedMix = currentSeed | 0;
        let hasExtremeHills = isUniformAreaBiome && (firstAreaBiomeId === BETA18_IDS.EXTREME_HILLS);
        let chunkMaxStoneY = 0;
        const startScanY = Math.min(127, Math.max(seaLevel + 2, ((chunkMaxAirY | 0) + 17)));
        const solidCutoffY = Math.max(1, (chunkMinSolidY | 0) - 16);

        const uIsDesert = isUniformAreaBiome && (firstAreaBiomeId === BETA18_IDS.DESERT);
        const uIsOceanOrRiver = isUniformAreaBiome && (firstAreaBiomeId === BETA18_IDS.OCEAN || firstAreaBiomeId === BETA18_IDS.RIVER);
        const uTopBlock = isUniformAreaBiome ? (uniformBiome.topBlock | 0) : 0;
        const uFillerBlock = isUniformAreaBiome ? (uniformBiome.fillerBlock | 0) : 0;

        for (let x = 0; x < 16; x = (x + 1) | 0) {
            const worldX = (baseX + x) | 0;
            const xOff = (x << 12) | 0;

            for (let z = 0; z < 16; z = (z + 1) | 0) {
                const worldZ = (baseZ + z) | 0;
                const xzOff = (xOff | (z << 8)) | 0;

                let isDesert;
                let isOceanOrRiver;
                let topBlock;
                let fillerBlock;
                if (isUniformAreaBiome) {
                    isDesert = uIsDesert;
                    isOceanOrRiver = uIsOceanOrRiver;
                    topBlock = uTopBlock;
                    fillerBlock = uFillerBlock;
                } else {
                    const bId = areaBiomes[(z + 8) * 33 + (x + 8)];
                    if (bId === BETA18_IDS.EXTREME_HILLS) hasExtremeHills = true;
                    const biome = biomeList[bId] || biomeList[0];
                    isDesert = (bId === BETA18_IDS.DESERT);
                    isOceanOrRiver = (bId === BETA18_IDS.OCEAN || bId === BETA18_IDS.RIVER);
                    topBlock = biome.topBlock | 0;
                    fillerBlock = biome.fillerBlock | 0;
                }

                let colHash = (Math.imul(worldX, 374761393) ^ Math.imul(worldZ, 668265263) ^ seedMix) | 0;
                colHash = (Math.imul(colHash ^ (colHash >>> 13), 1274126177)) >>> 0;
                const bedrockTopY = 1 + (colHash & 3);
                const surfDepth = 3 + ((colHash >>> 4) & 1); // 3〜4マスの表土層

                // 上空の確定空気帯を飛ばして地表付近からスキャン開始
                let y = startScanY;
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
                        } else {
                            if (y > chunkMaxStoneY) chunkMaxStoneY = y;
                            if (y < solidCutoffY) break;
                        }
                    }
                }

                // 岩盤層 (Y=0..bedrockTopY)
                for (let by = 0; by <= bedrockTopY; by = (by + 1) | 0) {
                    outData[xzOff | by] = BEDROCK;
                }
            }
        }

        // 5. Java Edition 1.7.10〜1.12.2 準拠 ワーム型洞窟 (MapGenCaves) ＆ 渓谷 (MapGenRavine)
        if (carveCacheSeaLevel !== seaLevel) {
            carveOriginCache.clear();
            carveCacheSeaLevel = seaLevel;
        }
        carveCavesAndRavinesForChunk(
            outData, cx, cz, seedMix, seaLevel,
            SKY, STONE, DIRT, grassBlockId, SAND, SANDSTONE, WATER, LAVA,
            SNOW | 0, GRAVEL | 0, carveOriginCache
        );

        // 6. Java Edition WorldGenMinable 準拠の鉱脈＆地下ポケット生成（クロージャゼロ・XYZ厳密境界スキップ）
        if (chunkMaxStoneY >= 1) {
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
                        if (spec.minY > chunkMaxStoneY + 2) continue;

                        const margin = Math.floor(spec.size * 0.1875 + 1.5);
                        const minReachX = baseX - margin;
                        const maxReachX = baseXMax + margin;
                        const minReachZ = baseZ - margin;
                        const maxReachZ = baseZMax + margin;
                        const maxReachY = chunkMaxStoneY + (spec.size * 0.0625 + 3.0);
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
                            if (startY > maxReachY) {
                                continue;
                            }

                            carveOreVeinInChunk(outData, baseX, baseZ, startX, startY, startZ, spec.size, oreId, STONE, chunkMaxStoneY);
                        }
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
                if (!isUniformAreaBiome && areaBiomes[(lz + 8) * 33 + (lx + 8)] !== BETA18_IDS.EXTREME_HILLS) continue;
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