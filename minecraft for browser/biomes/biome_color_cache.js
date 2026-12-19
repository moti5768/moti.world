"use strict";
import { BIOME_CONFIG, BIOME_COUNT } from './biomes.js';
import { blendBiomeArea24 } from './biome_blender.js';

/* ======================================================
   【バイオーム色パレット＆LRU ブレンドキャッシュ】(biomes/biome_color_cache.js)
   - 草・葉・水の RGB パレット事前計算＆均一チャンク用エントリ共有
   - 24x24 バイオーム配列取得・境界ブレンド (blendBiomeArea24) の LRU キャッシュ
   - 遠方チャンクのキャッシュ回収 (evictDistant) ＆座標バイオーム高速参照
   ====================================================== */

const MAX_BIOME_COLOR_CACHE = 2048;

export function createBiomeColorCache(deps) {
    const {
        encodeChunkKey,
        getFixedBiomeId,
        getBiomeIdAt,
        getBiomeArea,
        workerBiomeAreaCache
    } = deps;

    // バイオーム別 RGB パレット事前計算
    const grassPalette = new Uint8Array(BIOME_COUNT * 3);
    const foliagePalette = new Uint8Array(BIOME_COUNT * 3);
    const waterPalette = new Uint8Array(BIOME_COUNT * 3);
    for (let i = 0; i < BIOME_COUNT; i++) {
        const b = BIOME_CONFIG[i] || BIOME_CONFIG[0];
        const gc = b.grassColor ?? 0x91BD59;
        const fc = b.foliageColor ?? 0x77AB2F;
        const wc = b.waterColor ?? 0x3F76E4;
        const p3 = i * 3;
        grassPalette[p3] = (gc >> 16) & 255;
        grassPalette[p3 + 1] = (gc >> 8) & 255;
        grassPalette[p3 + 2] = gc & 255;
        foliagePalette[p3] = (fc >> 16) & 255;
        foliagePalette[p3 + 1] = (fc >> 8) & 255;
        foliagePalette[p3 + 2] = fc & 255;
        waterPalette[p3] = (wc >> 16) & 255;
        waterPalette[p3 + 1] = (wc >> 8) & 255;
        waterPalette[p3 + 2] = wc & 255;
    }

    const palettes = Object.freeze({
        grass: grassPalette,
        foliage: foliagePalette,
        water: waterPalette
    });

    const cache = new Map();
    const uniformEntries = new Array(BIOME_COUNT).fill(null);

    function getUniformEntry(biomeId) {
        const bId = (biomeId >= 0 && biomeId < BIOME_COUNT) ? biomeId : 0;
        let entry = uniformEntries[bId];
        if (entry !== null) return entry;

        const ids = new Uint8Array(256);
        ids.fill(bId);
        const pureFlags = new Uint8Array(256);
        pureFlags.fill(1);
        const grassVerts = new Uint8Array(289 * 3);
        const foliageVerts = new Uint8Array(289 * 3);
        const waterVerts = new Uint8Array(289 * 3);
        const grassCell = new Uint8Array(256 * 3);
        const foliageCell = new Uint8Array(256 * 3);
        const waterCell = new Uint8Array(256 * 3);

        const p3 = bId * 3;
        const gr = grassPalette[p3], gg = grassPalette[p3 + 1], gb = grassPalette[p3 + 2];
        const fr = foliagePalette[p3], fg = foliagePalette[p3 + 1], fb = foliagePalette[p3 + 2];
        const wr = waterPalette[p3], wg = waterPalette[p3 + 1], wb = waterPalette[p3 + 2];

        for (let i = 0; i < 289 * 3; i += 3) {
            grassVerts[i] = gr; grassVerts[i + 1] = gg; grassVerts[i + 2] = gb;
            foliageVerts[i] = fr; foliageVerts[i + 1] = fg; foliageVerts[i + 2] = fb;
            waterVerts[i] = wr; waterVerts[i + 1] = wg; waterVerts[i + 2] = wb;
        }
        for (let i = 0; i < 256 * 3; i += 3) {
            grassCell[i] = gr; grassCell[i + 1] = gg; grassCell[i + 2] = gb;
            foliageCell[i] = fr; foliageCell[i + 1] = fg; foliageCell[i + 2] = fb;
            waterCell[i] = wr; waterCell[i + 1] = wg; waterCell[i + 2] = wb;
        }

        entry = {
            isUniform: true,
            ids,
            pureFlags,
            grassVerts,
            foliageVerts,
            waterVerts,
            grassCell,
            foliageCell,
            waterCell,
            grassPalette,
            foliagePalette,
            waterPalette
        };
        uniformEntries[bId] = entry;
        return entry;
    }

    function getBiomeAt(wx, wz) {
        const fixedId = getFixedBiomeId();
        if (fixedId >= 0) {
            return BIOME_CONFIG[fixedId] || BIOME_CONFIG[0];
        }
        const ix = wx | 0;
        const iz = wz | 0;
        const cEntry = cache.get(encodeChunkKey(ix >> 4, iz >> 4));
        if (cEntry && cEntry.ids) {
            const bId = cEntry.ids[((iz & 15) << 4) | (ix & 15)];
            return BIOME_CONFIG[bId] || BIOME_CONFIG[0];
        }
        const bId = getBiomeIdAt(ix, iz);
        return BIOME_CONFIG[bId] || BIOME_CONFIG[0];
    }

    function getBiomeTintColorAt(wx, wz, tintType = "grass") {
        const b = getBiomeAt(Math.floor(wx), Math.floor(wz));
        if (tintType === "water") {
            return (b && b.waterColor !== undefined) ? b.waterColor : 0x3F76E4;
        }
        if (tintType === "foliage") {
            return (b && b.foliageColor !== undefined) ? b.foliageColor : 0x77AB2F;
        }
        return (b && b.grassColor !== undefined) ? b.grassColor : 0x91BD59;
    }

    function getChunkBiome24(cx, cz) {
        const key = encodeChunkKey(cx, cz);
        let area = workerBiomeAreaCache.get(key);
        if (area !== undefined) return area;

        const fixedId = getFixedBiomeId();
        area = new Uint8Array(576);
        if (fixedId >= 0) {
            area.fill(fixedId);
        } else {
            const raw = getBiomeArea((cx << 4) - 4, (cz << 4) - 4, 24, 24);
            for (let i = 0; i < 576; i++) area[i] = raw[i];
        }
        workerBiomeAreaCache.set(key, area);
        return area;
    }

    function getChunkBiomeColors(cx, cz) {
        const key = encodeChunkKey(cx, cz);
        const cached = cache.get(key);
        if (cached !== undefined) {
            // LRU: 参照されたチャンクを末尾へ移動し、足元付近が先に追い出されるのを防ぐ
            cache.delete(key);
            cache.set(key, cached);
            return cached;
        }

        const area = getChunkBiome24(cx, cz);
        const rawFirst = area[0] | 0;
        let allSame = true;
        for (let i = 1; i < 576; i++) {
            if ((area[i] | 0) !== rawFirst) {
                allSame = false;
                break;
            }
        }

        if (allSame) {
            const uniformEntry = getUniformEntry(rawFirst);
            if (cache.size >= MAX_BIOME_COLOR_CACHE) {
                cache.delete(cache.keys().next().value);
            }
            cache.set(key, uniformEntry);
            return uniformEntry;
        }

        const entry = {
            isUniform: false,
            ids: new Uint8Array(256),
            pureFlags: new Uint8Array(256),
            grassVerts: new Uint8Array(289 * 3),
            foliageVerts: new Uint8Array(289 * 3),
            waterVerts: new Uint8Array(289 * 3),
            grassCell: new Uint8Array(256 * 3),
            foliageCell: new Uint8Array(256 * 3),
            waterCell: new Uint8Array(256 * 3),
            grassPalette,
            foliagePalette,
            waterPalette
        };

        blendBiomeArea24(area, grassPalette, foliagePalette, waterPalette, entry);

        if (cache.size >= MAX_BIOME_COLOR_CACHE) {
            cache.delete(cache.keys().next().value);
        }
        cache.set(key, entry);
        return entry;
    }

    function evictDistant(pCx, pCz, loadedChunks, isWithinRetainDistance, maxEvict) {
        let evicted = 0;
        for (const key of cache.keys()) {
            if (loadedChunks.has(key)) continue;
            const cx = key >> 16;
            const cz = (key << 16) >> 16;
            if (!isWithinRetainDistance(cx, cz, pCx, pCz)) {
                cache.delete(key);
                if (++evicted >= maxEvict) break;
            }
        }
        return evicted;
    }

    return {
        get size() { return cache.size; },
        has: (key) => cache.has(key),
        get: (key) => cache.get(key),
        clear: () => cache.clear(),
        getPalettes: () => palettes,
        getBiomeAt,
        getBiomeTintColorAt,
        getChunkBiome24,
        getChunkBiomeColors,
        evictDistant
    };
}