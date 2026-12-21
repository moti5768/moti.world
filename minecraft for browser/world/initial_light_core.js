"use strict";

/* ======================================================
   【新規チャンク初期ライト計算 共通コア】(world/initial_light_core.js)
   - Three.js 非依存のため、メインスレッド(lighting_engine.js) と
     Web Worker(light_worker.js) で 100% 同一アルゴリズムを共有
   - 32bit×4 (8ブロック単位) 上空空気スキップ ＋ 256列ハイトマップ崖シード抽出
   - 6方向アンロール BFS による高速 SkyLight / BlockLight 伝播（ゼロGC）
   ====================================================== */

const CS = 16;
const CH = 256;
const CS_CH = CS * CH;            // 4096
const TOTAL_CELLS = CS * CH * CS; // 65536

const LIGHT_RING_SIZE = 131072;
const LIGHT_RING_MASK = LIGHT_RING_SIZE - 1;

const _sharedQueue = new Int32Array(LIGHT_RING_SIZE);
const _blockSeedIndices = new Int32Array(4096);
const _blockSeedLevels = new Uint8Array(4096);
const _colTopY = new Int16Array(256);

/**
 * 1チャンク内部の初期ライトマップ (SkyLight上位4bit + BlockLight下位4bit) を算出して outLightData へ書き込む
 * @param {Uint16Array} voxelData - 65536要素のボクセル配列
 * @param {Uint8Array} outLightData - 書き込み先 65536要素のライト配列
 * @param {Uint8Array} opacityByRaw - 16bit raw -> 遮光度 (0..15) テーブル
 * @param {Uint8Array} emissionByRaw - 16bit raw -> 発光度 (0..15) テーブル
 * @returns {Uint8Array} outLightData
 */
export function computeChunkInternalLightMap(voxelData, outLightData, opacityByRaw, emissionByRaw) {
    if (!outLightData || outLightData.length < TOTAL_CELLS) {
        return outLightData;
    }
    outLightData.fill(0);
    if (!opacityByRaw || !emissionByRaw || !voxelData || voxelData.length < TOTAL_CELLS) {
        return outLightData;
    }

    const lightData = outLightData;
    const queue = _sharedQueue;
    let head = 0;
    let tail = 0;

    const pushLocal = (idx) => {
        if ((tail - head) < LIGHT_RING_MASK) {
            queue[tail & LIGHT_RING_MASK] = idx;
            tail++;
        }
    };

    // ======================================================
    // PHASE 1: 天空光 (SkyLight) ＋ 発光ブロック同時収集 ＋ 256列ハイトマップ記録
    // ======================================================
    let bSeedCount = 0;
    let lastSafePair = 0;
    const v32 = (voxelData.byteOffset === 0 && (voxelData.byteLength & 3) === 0)
        ? new Uint32Array(voxelData.buffer, 0, TOTAL_CELLS >>> 1)
        : null;

    // 1-A: 上空空気帯を 32bit×4 (8ブロック単位) で高速スキップ＋fill(0xF0) 一括処理
    for (let x = 0; x < 16; x = (x + 1) | 0) {
        const xBase = (x << 12) | 0;
        const xCol = x << 4;
        for (let z = 0; z < 16; z = (z + 1) | 0) {
            const xzBase = (xBase | (z << 8)) | 0;
            let y = 255;
            if (v32) {
                const minY32 = xzBase >>> 1;
                let y32 = minY32 + 127;
                while (y32 >= minY32 + 3 && (v32[y32] | v32[y32 - 1] | v32[y32 - 2] | v32[y32 - 3]) === 0) {
                    y32 -= 4;
                }
                while (y32 >= minY32 && v32[y32] === 0) y32--;
                y = ((y32 - minY32) << 1) + 1;
                if (y >= 0 && voxelData[xzBase | y] === 0) y--;
            } else {
                while (y >= 0 && voxelData[xzBase | y] === 0) y = (y - 1) | 0;
            }
            if (y < 255) {
                lightData.fill(0xF0, xzBase + y + 1, xzBase + 256);
            }

            let topY = -1;
            for (; y >= 0; y = (y - 1) | 0) {
                const idx = (xzBase | y) | 0;
                const raw = voxelData[idx];
                if (raw === 0) {
                    lightData[idx] = 0xF0;
                    continue;
                }
                const emit = emissionByRaw[raw];
                if (emit > 0 && bSeedCount < 4096) {
                    _blockSeedIndices[bSeedCount] = idx;
                    _blockSeedLevels[bSeedCount] = emit;
                    bSeedCount++;
                }
                const opacity = opacityByRaw[raw];
                if (opacity === 0) {
                    lightData[idx] = 0xF0;
                } else {
                    topY = y;
                    if (opacity < 15) {
                        const atten = 15 - opacity;
                        if (atten > 0) {
                            lightData[idx] = (atten << 4);
                            pushLocal(idx);
                        }
                    }
                    y = (y - 1) | 0;
                    break;
                }
            }
            _colTopY[xCol | z] = topY;

            // 地表以深は日光判定を一切行わず発光ブロックのみ 32bit ペア単位で高速スキャン
            if (y >= 0) {
                const em = emissionByRaw;
                if (v32) {
                    if ((y & 1) === 0) {
                        const idx0 = (xzBase + y) | 0;
                        const emit0 = em[voxelData[idx0]];
                        if (emit0 !== 0 && bSeedCount < 4096) {
                            _blockSeedIndices[bSeedCount] = idx0;
                            _blockSeedLevels[bSeedCount] = emit0;
                            bSeedCount++;
                        }
                        y = (y - 1) | 0;
                    }
                    const minI32 = xzBase >>> 1;
                    for (let i32 = (xzBase + y) >>> 1; i32 >= minI32; i32 = (i32 - 1) | 0) {
                        const pair = v32[i32];
                        if (pair !== lastSafePair && pair !== 0) {
                            const e0 = em[pair & 0xFFFF];
                            const e1 = em[pair >>> 16];
                            if ((e0 | e1) === 0) {
                                lastSafePair = pair;
                            } else {
                                if (e0 !== 0 && bSeedCount < 4096) {
                                    _blockSeedIndices[bSeedCount] = i32 << 1;
                                    _blockSeedLevels[bSeedCount] = e0;
                                    bSeedCount++;
                                }
                                if (e1 !== 0 && bSeedCount < 4096) {
                                    _blockSeedIndices[bSeedCount] = (i32 << 1) | 1;
                                    _blockSeedLevels[bSeedCount] = e1;
                                    bSeedCount++;
                                }
                            }
                        }
                    }
                } else {
                    for (let idx = (xzBase + y) | 0; idx >= xzBase; idx = (idx - 1) | 0) {
                        const emit = em[voxelData[idx]];
                        if (emit !== 0 && bSeedCount < 4096) {
                            _blockSeedIndices[bSeedCount] = idx;
                            _blockSeedLevels[bSeedCount] = emit;
                            bSeedCount++;
                        }
                    }
                }
            }
        }
    }

    // 1-A2: ハイトマップ差分による崖面シード抽出（平地・空・地下の90%超をスキップ）
    for (let x = 0; x < 16; x = (x + 1) | 0) {
        const xBase = (x << 12) | 0;
        const xCol = x << 4;
        for (let z = 0; z < 16; z = (z + 1) | 0) {
            const myTop = _colTopY[xCol | z];
            let maxNTop = myTop;
            if (x < 15 && _colTopY[(xCol + 16) | z] > maxNTop) maxNTop = _colTopY[(xCol + 16) | z];
            if (x > 0 && _colTopY[(xCol - 16) | z] > maxNTop) maxNTop = _colTopY[(xCol - 16) | z];
            if (z < 15 && _colTopY[xCol | (z + 1)] > maxNTop) maxNTop = _colTopY[xCol | (z + 1)];
            if (z > 0 && _colTopY[xCol | (z - 1)] > maxNTop) maxNTop = _colTopY[xCol | (z - 1)];

            if (maxNTop <= myTop) continue;

            const xzBase = (xBase | (z << 8)) | 0;
            for (let y = myTop + 1; y <= maxNTop; y = (y + 1) | 0) {
                const idx = (xzBase | y) | 0;
                if (
                    (x < 15 && lightData[idx + CS_CH] < 0xE0 && opacityByRaw[voxelData[idx + CS_CH]] < 15) ||
                    (x > 0 && lightData[idx - CS_CH] < 0xE0 && opacityByRaw[voxelData[idx - CS_CH]] < 15) ||
                    (z < 15 && lightData[idx + CH] < 0xE0 && opacityByRaw[voxelData[idx + CH]] < 15) ||
                    (z > 0 && lightData[idx - CH] < 0xE0 && opacityByRaw[voxelData[idx - CH]] < 15)
                ) {
                    pushLocal(idx);
                }
            }
        }
    }

    // 1-C: チャンク内部 天空光 BFS（既存輝度での事前枝刈り＋6方向アンロール）
    while (head < tail) {
        const idx = queue[head & LIGHT_RING_MASK] | 0;
        head++;
        const skyLight = lightData[idx] >>> 4;
        if (skyLight <= 1) continue;

        const maxSideSky = skyLight - 1;
        const y = idx & 255;
        const z = (idx >> 8) & 15;
        const x = idx >> 12;

        if (x < 15) {
            const nIdx = (idx + CS_CH) | 0;
            if ((lightData[nIdx] >>> 4) < maxSideSky) {
                const nOp = opacityByRaw[voxelData[nIdx]];
                if (nOp < 15) {
                    const nextSky = skyLight - (nOp > 1 ? nOp : 1);
                    if (nextSky > (lightData[nIdx] >>> 4)) {
                        lightData[nIdx] = nextSky << 4;
                        pushLocal(nIdx);
                    }
                }
            }
        }
        if (x > 0) {
            const nIdx = (idx - CS_CH) | 0;
            if ((lightData[nIdx] >>> 4) < maxSideSky) {
                const nOp = opacityByRaw[voxelData[nIdx]];
                if (nOp < 15) {
                    const nextSky = skyLight - (nOp > 1 ? nOp : 1);
                    if (nextSky > (lightData[nIdx] >>> 4)) {
                        lightData[nIdx] = nextSky << 4;
                        pushLocal(nIdx);
                    }
                }
            }
        }
        if (y < 255) {
            const nIdx = (idx + 1) | 0;
            if ((lightData[nIdx] >>> 4) < maxSideSky) {
                const nOp = opacityByRaw[voxelData[nIdx]];
                if (nOp < 15) {
                    const nextSky = skyLight - (nOp > 1 ? nOp : 1);
                    if (nextSky > (lightData[nIdx] >>> 4)) {
                        lightData[nIdx] = nextSky << 4;
                        pushLocal(nIdx);
                    }
                }
            }
        }
        if (y > 0) {
            const nIdx = (idx - 1) | 0;
            const maxDownSky = (skyLight === 15) ? 15 : maxSideSky;
            if ((lightData[nIdx] >>> 4) < maxDownSky) {
                const nOp = opacityByRaw[voxelData[nIdx]];
                if (nOp < 15) {
                    const nextSky = (skyLight === 15) ? (15 - nOp) : (skyLight - (nOp > 1 ? nOp : 1));
                    if (nextSky > (lightData[nIdx] >>> 4)) {
                        lightData[nIdx] = nextSky << 4;
                        pushLocal(nIdx);
                    }
                }
            }
        }
        if (z < 15) {
            const nIdx = (idx + CH) | 0;
            if ((lightData[nIdx] >>> 4) < maxSideSky) {
                const nOp = opacityByRaw[voxelData[nIdx]];
                if (nOp < 15) {
                    const nextSky = skyLight - (nOp > 1 ? nOp : 1);
                    if (nextSky > (lightData[nIdx] >>> 4)) {
                        lightData[nIdx] = nextSky << 4;
                        pushLocal(nIdx);
                    }
                }
            }
        }
        if (z > 0) {
            const nIdx = (idx - CH) | 0;
            if ((lightData[nIdx] >>> 4) < maxSideSky) {
                const nOp = opacityByRaw[voxelData[nIdx]];
                if (nOp < 15) {
                    const nextSky = skyLight - (nOp > 1 ? nOp : 1);
                    if (nextSky > (lightData[nIdx] >>> 4)) {
                        lightData[nIdx] = nextSky << 4;
                        pushLocal(nIdx);
                    }
                }
            }
        }
    }

    // ======================================================
    // PHASE 2: ブロック光 (BlockLight) - 発光ブロック無しなら即終了
    // ======================================================
    if (bSeedCount === 0) return lightData;

    head = 0;
    tail = 0;

    for (let i = 0; i < bSeedCount; i = (i + 1) | 0) {
        const idx = _blockSeedIndices[i];
        const lvl = _blockSeedLevels[i];
        lightData[idx] = (lightData[idx] & 0xF0) | lvl;
        pushLocal(idx);
    }

    while (head < tail) {
        const idx = queue[head & LIGHT_RING_MASK] | 0;
        head++;
        const blockLight = lightData[idx] & 15;
        if (blockLight <= 1) continue;

        const maxNextBlk = blockLight - 1;
        const y = idx & 255;
        const z = (idx >> 8) & 15;
        const x = idx >> 12;

        if (x < 15) {
            const nIdx = (idx + CS_CH) | 0;
            const cur = lightData[nIdx];
            if ((cur & 15) < maxNextBlk) {
                const nOp = opacityByRaw[voxelData[nIdx]];
                if (nOp < 15) {
                    const nextBlk = blockLight - (nOp > 1 ? nOp : 1);
                    if (nextBlk > (cur & 15)) {
                        lightData[nIdx] = (cur & 0xF0) | nextBlk;
                        pushLocal(nIdx);
                    }
                }
            }
        }
        if (x > 0) {
            const nIdx = (idx - CS_CH) | 0;
            const cur = lightData[nIdx];
            if ((cur & 15) < maxNextBlk) {
                const nOp = opacityByRaw[voxelData[nIdx]];
                if (nOp < 15) {
                    const nextBlk = blockLight - (nOp > 1 ? nOp : 1);
                    if (nextBlk > (cur & 15)) {
                        lightData[nIdx] = (cur & 0xF0) | nextBlk;
                        pushLocal(nIdx);
                    }
                }
            }
        }
        if (y < 255) {
            const nIdx = (idx + 1) | 0;
            const cur = lightData[nIdx];
            if ((cur & 15) < maxNextBlk) {
                const nOp = opacityByRaw[voxelData[nIdx]];
                if (nOp < 15) {
                    const nextBlk = blockLight - (nOp > 1 ? nOp : 1);
                    if (nextBlk > (cur & 15)) {
                        lightData[nIdx] = (cur & 0xF0) | nextBlk;
                        pushLocal(nIdx);
                    }
                }
            }
        }
        if (y > 0) {
            const nIdx = (idx - 1) | 0;
            const cur = lightData[nIdx];
            if ((cur & 15) < maxNextBlk) {
                const nOp = opacityByRaw[voxelData[nIdx]];
                if (nOp < 15) {
                    const nextBlk = blockLight - (nOp > 1 ? nOp : 1);
                    if (nextBlk > (cur & 15)) {
                        lightData[nIdx] = (cur & 0xF0) | nextBlk;
                        pushLocal(nIdx);
                    }
                }
            }
        }
        if (z < 15) {
            const nIdx = (idx + CH) | 0;
            const cur = lightData[nIdx];
            if ((cur & 15) < maxNextBlk) {
                const nOp = opacityByRaw[voxelData[nIdx]];
                if (nOp < 15) {
                    const nextBlk = blockLight - (nOp > 1 ? nOp : 1);
                    if (nextBlk > (cur & 15)) {
                        lightData[nIdx] = (cur & 0xF0) | nextBlk;
                        pushLocal(nIdx);
                    }
                }
            }
        }
        if (z > 0) {
            const nIdx = (idx - CH) | 0;
            const cur = lightData[nIdx];
            if ((cur & 15) < maxNextBlk) {
                const nOp = opacityByRaw[voxelData[nIdx]];
                if (nOp < 15) {
                    const nextBlk = blockLight - (nOp > 1 ? nOp : 1);
                    if (nextBlk > (cur & 15)) {
                        lightData[nIdx] = (cur & 0xF0) | nextBlk;
                        pushLocal(nIdx);
                    }
                }
            }
        }
    }

    return lightData;
}