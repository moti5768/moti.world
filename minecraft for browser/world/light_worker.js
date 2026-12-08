"use strict";
import { unpackSparseVoxels, packSparseLight } from './sparse_chunk.js';

/* ======================================================
   【新規チャンク初期ライト計算 Web Worker】(world/light_worker.js)
   - 疎ボクセルを受信して再利用スクラッチで計算し、疎ライトマップをゼロコピー返却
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
const _voxelScratch = new Uint16Array(TOTAL_CELLS);
const _lightScratch = new Uint8Array(TOTAL_CELLS);

let opacityByRaw = null;
let emissionByRaw = null;

function computeInitialLightMap(voxelData) {
    const lightData = _lightScratch;
    lightData.fill(0);
    if (!opacityByRaw || !emissionByRaw || voxelData.length < TOTAL_CELLS) {
        return lightData;
    }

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

            // 地表以深は日光判定を一切行わず発光ブロックのみ高速スキャン
            if (y >= 0) {
                const em = emissionByRaw;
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

    // 1-C: チャンク内部 天空光 BFS（6方向アンロールでループ・分岐オーバーヘッドを削減）
    while (head < tail) {
        const idx = queue[head & LIGHT_RING_MASK] | 0;
        head++;
        const skyLight = lightData[idx] >>> 4;
        if (skyLight <= 1) continue;

        const y = idx & 255;
        const z = (idx >> 8) & 15;
        const x = idx >> 12;

        if (x < 15) {
            const nIdx = (idx + CS_CH) | 0;
            const nOp = opacityByRaw[voxelData[nIdx]];
            if (nOp < 15) {
                const nextSky = skyLight - (nOp > 1 ? nOp : 1);
                if (nextSky > (lightData[nIdx] >>> 4)) {
                    lightData[nIdx] = nextSky << 4;
                    pushLocal(nIdx);
                }
            }
        }
        if (x > 0) {
            const nIdx = (idx - CS_CH) | 0;
            const nOp = opacityByRaw[voxelData[nIdx]];
            if (nOp < 15) {
                const nextSky = skyLight - (nOp > 1 ? nOp : 1);
                if (nextSky > (lightData[nIdx] >>> 4)) {
                    lightData[nIdx] = nextSky << 4;
                    pushLocal(nIdx);
                }
            }
        }
        if (y < 255) {
            const nIdx = (idx + 1) | 0;
            const nOp = opacityByRaw[voxelData[nIdx]];
            if (nOp < 15) {
                const nextSky = skyLight - (nOp > 1 ? nOp : 1);
                if (nextSky > (lightData[nIdx] >>> 4)) {
                    lightData[nIdx] = nextSky << 4;
                    pushLocal(nIdx);
                }
            }
        }
        if (y > 0) {
            const nIdx = (idx - 1) | 0;
            const nOp = opacityByRaw[voxelData[nIdx]];
            if (nOp < 15) {
                const nextSky = (skyLight === 15) ? (15 - nOp) : (skyLight - (nOp > 1 ? nOp : 1));
                if (nextSky > (lightData[nIdx] >>> 4)) {
                    lightData[nIdx] = nextSky << 4;
                    pushLocal(nIdx);
                }
            }
        }
        if (z < 15) {
            const nIdx = (idx + CH) | 0;
            const nOp = opacityByRaw[voxelData[nIdx]];
            if (nOp < 15) {
                const nextSky = skyLight - (nOp > 1 ? nOp : 1);
                if (nextSky > (lightData[nIdx] >>> 4)) {
                    lightData[nIdx] = nextSky << 4;
                    pushLocal(nIdx);
                }
            }
        }
        if (z > 0) {
            const nIdx = (idx - CH) | 0;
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

        const y = idx & 255;
        const z = (idx >> 8) & 15;
        const x = idx >> 12;

        if (x < 15) {
            const nIdx = (idx + CS_CH) | 0;
            const nOp = opacityByRaw[voxelData[nIdx]];
            if (nOp < 15) {
                const nextBlk = blockLight - (nOp > 1 ? nOp : 1);
                if (nextBlk > (lightData[nIdx] & 15)) {
                    lightData[nIdx] = (lightData[nIdx] & 0xF0) | nextBlk;
                    pushLocal(nIdx);
                }
            }
        }
        if (x > 0) {
            const nIdx = (idx - CS_CH) | 0;
            const nOp = opacityByRaw[voxelData[nIdx]];
            if (nOp < 15) {
                const nextBlk = blockLight - (nOp > 1 ? nOp : 1);
                if (nextBlk > (lightData[nIdx] & 15)) {
                    lightData[nIdx] = (lightData[nIdx] & 0xF0) | nextBlk;
                    pushLocal(nIdx);
                }
            }
        }
        if (y < 255) {
            const nIdx = (idx + 1) | 0;
            const nOp = opacityByRaw[voxelData[nIdx]];
            if (nOp < 15) {
                const nextBlk = blockLight - (nOp > 1 ? nOp : 1);
                if (nextBlk > (lightData[nIdx] & 15)) {
                    lightData[nIdx] = (lightData[nIdx] & 0xF0) | nextBlk;
                    pushLocal(nIdx);
                }
            }
        }
        if (y > 0) {
            const nIdx = (idx - 1) | 0;
            const nOp = opacityByRaw[voxelData[nIdx]];
            if (nOp < 15) {
                const nextBlk = blockLight - (nOp > 1 ? nOp : 1);
                if (nextBlk > (lightData[nIdx] & 15)) {
                    lightData[nIdx] = (lightData[nIdx] & 0xF0) | nextBlk;
                    pushLocal(nIdx);
                }
            }
        }
        if (z < 15) {
            const nIdx = (idx + CH) | 0;
            const nOp = opacityByRaw[voxelData[nIdx]];
            if (nOp < 15) {
                const nextBlk = blockLight - (nOp > 1 ? nOp : 1);
                if (nextBlk > (lightData[nIdx] & 15)) {
                    lightData[nIdx] = (lightData[nIdx] & 0xF0) | nextBlk;
                    pushLocal(nIdx);
                }
            }
        }
        if (z > 0) {
            const nIdx = (idx - CH) | 0;
            const nOp = opacityByRaw[voxelData[nIdx]];
            if (nOp < 15) {
                const nextBlk = blockLight - (nOp > 1 ? nOp : 1);
                if (nextBlk > (lightData[nIdx] & 15)) {
                    lightData[nIdx] = (lightData[nIdx] & 0xF0) | nextBlk;
                    pushLocal(nIdx);
                }
            }
        }
    }

    return lightData;
}

let lightGen = -1;
let hasLightCenter = false;
let lightCenterCx = 0;
let lightCenterCz = 0;
let lightMaxR2 = 0;

self.onmessage = function (e) {
    const msg = e.data;
    if (!msg) return;

    if (msg.type === "init") {
        opacityByRaw = new Uint8Array(msg.opacityByRaw);
        emissionByRaw = new Uint8Array(msg.emissionByRaw);
        lightGen = -1;
        hasLightCenter = false;
        return;
    }

    if (msg.type === "center") {
        lightGen = msg.gen | 0;
        lightCenterCx = msg.pCx | 0;
        lightCenterCz = msg.pCz | 0;
        lightMaxR2 = Number(msg.maxRetainR2) || 0;
        hasLightCenter = lightMaxR2 > 0;
        return;
    }

    if (msg.type === "compute") {
        if (hasLightCenter && msg.gen === lightGen) {
            const dx = (msg.cx | 0) - lightCenterCx;
            const dz = (msg.cz | 0) - lightCenterCz;
            if ((dx * dx + dz * dz) > lightMaxR2) {
                self.postMessage({ type: "cancelled", gen: msg.gen, key: msg.key });
                return;
            }
        }

        const rawIn = new Uint16Array(msg.voxelBuffer);
        const voxelData = msg.isSparse
            ? unpackSparseVoxels(rawIn, _voxelScratch)
            : rawIn;
        const lightData = computeInitialLightMap(voxelData);
        const packedLight = packSparseLight(lightData);
        self.postMessage(
            {
                type: "light",
                gen: msg.gen,
                reqId: msg.reqId,
                key: msg.key,
                cx: msg.cx,
                cz: msg.cz,
                isSparse: true,
                buffer: packedLight.buffer
            },
            [packedLight.buffer]
        );
    }
};