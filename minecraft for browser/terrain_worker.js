"use strict";
import { createBeta18TerrainEngine } from './world/beta18_terrain.js';
import { generateSpecialChunkBaseTerrain } from './world/dimension_terrain.js';
import { packSparseVoxels } from './world/sparse_chunk.js';

/* ======================================================
   【基本地形生成 Web Worker】(terrain_worker.js)
   - world/beta18_terrain.js / world/dimension_terrain.js を script.js と 100% 共有
   - 再利用スクラッチでゼロGC生成 → 疎セクション圧縮して Transferable 返却
   ====================================================== */

const terrainEngine = createBeta18TerrainEngine();
const _terrainScratch = new Uint16Array(65536);
let SEA_LEVEL = 62;
let BLOCK_IDS = null;
let BIOME_LIST = null;
let currentGen = -1;
let currentSeed = 0;
let currentDimension = "overworld";
let currentWorldType = "default";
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
        currentSeed = msg.seed >>> 0;
        currentDimension = msg.dimension || "overworld";
        currentWorldType = msg.worldType || "default";
        hasCenter = false;
        terrainEngine.setSeed(currentSeed);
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
        if (!BLOCK_IDS || !BIOME_LIST || msg.gen !== currentGen) {
            self.postMessage({ type: "cancelled", gen: msg.gen, key: msg.key });
            return;
        }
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

        const biome24 = new Uint8Array(576);
        const handledSpecial = generateSpecialChunkBaseTerrain(
            currentDimension,
            currentWorldType,
            cx,
            cz,
            currentSeed,
            _terrainScratch,
            BLOCK_IDS,
            biome24
        );
        if (!handledSpecial) {
            terrainEngine.generateChunkBaseTerrain(
                cx,
                cz,
                _terrainScratch,
                SEA_LEVEL,
                BLOCK_IDS,
                BIOME_LIST,
                biome24
            );
        }
        // ワールドタイプごとの最高生成セクションまでに絞って空セクション走査を省略
        let maxPackSy = 7;
        if (currentDimension === "overworld") {
            if (currentWorldType === "flat") maxPackSy = 0;
            else if (currentWorldType === "flat_redstone" || currentWorldType === "void") maxPackSy = 3;
        }
        const packed = packSparseVoxels(_terrainScratch, maxPackSy);
        self.postMessage({
            type: "chunk",
            gen: msg.gen,
            key: msg.key,
            cx,
            cz,
            isPrimary: !!msg.isPrimary,
            isSparse: true,
            buffer: packed.buffer,
            biome24Buffer: biome24.buffer
        }, [packed.buffer, biome24.buffer]);
    }
};