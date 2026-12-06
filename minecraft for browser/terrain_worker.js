"use strict";
import { createBeta18TerrainEngine } from './world/beta18_terrain.js';

/* ======================================================
   【基本地形生成 Web Worker】(terrain_worker.js)
   - world/beta18_terrain.js を script.js と 100% 共有
   - 生成済み Uint16Array(65536) を Transferable でゼロコピー返却
   ====================================================== */

const terrainEngine = createBeta18TerrainEngine();
let SEA_LEVEL = 62;
let BLOCK_IDS = null;
let BIOME_LIST = null;
let currentGen = -1;
let hasCenter = false;
let centerCx = 0;
let centerCz = 0;
let maxRetainR2 = 0;

self.onmessage = (e) => {
    const msg = e.data;
    if (!msg) return;

    if (msg.type === "init") {
        SEA_LEVEL = msg.seaLevel | 0;
        BLOCK_IDS = msg.blockIds;
        BIOME_LIST = msg.biomes;
        currentGen = msg.gen | 0;
        hasCenter = false;
        terrainEngine.setSeed(msg.seed);
        return;
    }

    if (msg.type === "center") {
        if (msg.gen !== currentGen) return;
        centerCx = msg.pCx | 0;
        centerCz = msg.pCz | 0;
        maxRetainR2 = Number(msg.maxRetainR2) || 0;
        hasCenter = maxRetainR2 > 0;
        return;
    }

    if (msg.type === "generate") {
        if (!BLOCK_IDS || !BIOME_LIST || msg.gen !== currentGen) return;
        const cx = msg.cx | 0;
        const cz = msg.cz | 0;

        // 待機中にプレイヤーが遠ざかった・描画距離を縮めたチャンクは計算前に即キャンセル
        if (hasCenter) {
            const dx = cx - centerCx;
            const dz = cz - centerCz;
            if ((dx * dx + dz * dz) > maxRetainR2) {
                self.postMessage({ type: "cancelled", gen: msg.gen, key: msg.key });
                return;
            }
        }

        const data = new Uint16Array(65536);
        const biome24 = new Uint8Array(576);
        terrainEngine.generateChunkBaseTerrain(
            cx,
            cz,
            data,
            SEA_LEVEL,
            BLOCK_IDS,
            BIOME_LIST,
            biome24
        );
        self.postMessage({
            type: "chunk",
            gen: msg.gen,
            key: msg.key,
            cx,
            cz,
            isPrimary: !!msg.isPrimary,
            buffer: data.buffer,
            biome24Buffer: biome24.buffer
        }, [data.buffer, biome24.buffer]);
    }
};