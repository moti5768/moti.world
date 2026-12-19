"use strict";
import { unpackSparseVoxels, packSparseLight } from './sparse_chunk.js';
import { computeChunkInternalLightMap } from './initial_light_core.js';

/* ======================================================
   【新規チャンク初期ライト計算 Web Worker】(world/light_worker.js)
   - world/initial_light_core.js をメインスレッドと 100% 共有
   - 疎ボクセルを受信して再利用スクラッチで計算し、疎ライトマップをゼロコピー返却
   ====================================================== */

const TOTAL_CELLS = 16 * 256 * 16; // 65536
const _voxelScratch = new Uint16Array(TOTAL_CELLS);
const _lightScratch = new Uint8Array(TOTAL_CELLS);

let opacityByRaw = null;
let emissionByRaw = null;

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
        lightGen = (msg.gen !== undefined) ? (msg.gen | 0) : -1;
        hasLightCenter = false;
        return;
    }

    if (msg.type === "resetGen") {
        lightGen = (msg.gen !== undefined) ? (msg.gen | 0) : -1;
        hasLightCenter = false;
        return;
    }

    if (msg.type === "center") {
        const nextGen = msg.gen | 0;
        if (lightGen >= 0 && nextGen < lightGen) return;
        lightGen = nextGen;
        lightCenterCx = msg.pCx | 0;
        lightCenterCz = msg.pCz | 0;
        lightMaxR2 = Number(msg.maxRetainR2) || 0;
        hasLightCenter = lightMaxR2 > 0;
        return;
    }

    if (msg.type === "compute") {
        if (!opacityByRaw || !emissionByRaw || (lightGen >= 0 && (msg.gen | 0) !== lightGen)) {
            self.postMessage({ type: "cancelled", gen: msg.gen, key: msg.key });
            return;
        }
        if (hasLightCenter && (msg.gen | 0) === lightGen) {
            const dx = (msg.cx | 0) - lightCenterCx;
            const dz = (msg.cz | 0) - lightCenterCz;
            if ((dx * dx + dz * dz) > lightMaxR2) {
                self.postMessage({ type: "cancelled", gen: msg.gen, key: msg.key });
                return;
            }
        }

        const rawIn = new Uint16Array(msg.voxelBuffer);
        let skyUniformFromSy = 16;
        if (msg.isSparse && rawIn.length >= 2) {
            const activeMask = (rawIn[0] | rawIn[1]) & 0xFFFF;
            skyUniformFromSy = activeMask !== 0 ? Math.min(16, (31 - Math.clz32(activeMask)) + 2) : 0;
        }
        const voxelData = msg.isSparse
            ? unpackSparseVoxels(rawIn, _voxelScratch)
            : rawIn;
        const lightData = computeChunkInternalLightMap(voxelData, _lightScratch, opacityByRaw, emissionByRaw);
        const packedLight = packSparseLight(lightData, skyUniformFromSy);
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