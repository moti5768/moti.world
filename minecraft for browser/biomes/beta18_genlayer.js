"use strict";

/* ======================================================
   【Minecraft Beta 1.8 準拠 GenLayer バイオーム分布エンジン】
   (biomes/beta18_genlayer.js)
   - 本家 Beta 1.8 (Adventure Update) の GenLayer パイプラインを忠実再現
   - 構成: Ocean / Plains / Desert / Extreme Hills / Forest / Taiga / Swampland / River
   - 大陸形成 → バイオーム割当 → 6段ズーム → 領域境界の川生成 → Smooth → Voronoi 4倍補間
   - メインスレッド(script.js) / Web Worker(terrain_worker.js) 共通 ES モジュール
   ====================================================== */

// 既存ワールド・feature_rules.js 互換のバイオームID定義
export const BETA18_IDS = Object.freeze({
    PLAINS: 0,
    TAIGA: 1,         // 旧 SNOWY_TUNDRA 互換枠
    FOREST: 2,
    DESERT: 3,
    EXTREME_HILLS: 4, // 旧 MOUNTAINS 互換枠
    RIVER: 5,
    OCEAN: 6,
    SWAMPLAND: 7,
    FLOWER_FOREST: 8
});

// Java Edition 1.7〜1.12 気候帯別バイオームプール（現在定義済みの9バイオーム枠へ厳密マッピング）
const WARM_BIOMES = new Int32Array([
    BETA18_IDS.DESERT,
    BETA18_IDS.DESERT,
    BETA18_IDS.DESERT,
    BETA18_IDS.PLAINS,
    BETA18_IDS.PLAINS
]);
const TEMPERATE_BIOMES = new Int32Array([
    BETA18_IDS.FOREST,
    BETA18_IDS.FOREST,
    BETA18_IDS.EXTREME_HILLS,
    BETA18_IDS.PLAINS,
    BETA18_IDS.FOREST,
    BETA18_IDS.SWAMPLAND
]);
const COOL_BIOMES = new Int32Array([
    BETA18_IDS.FOREST,
    BETA18_IDS.EXTREME_HILLS,
    BETA18_IDS.TAIGA,
    BETA18_IDS.PLAINS
]);
const FREEZING_BIOMES = new Int32Array([
    BETA18_IDS.TAIGA
]);

// --- Java Edition GenLayer.java 完全準拠 64bit 符号付き LCG（BigInt レス・ゼロ GC 実装） ---
// 6364136223846793005 = 0x5851F42D_4C957F2D / 1442695040888963407 = 0x14057B7E_F767814F
const JAVA_LCG_MUL_HI = 0x5851F42D | 0;
const JAVA_LCG_MUL_LO = 0x4C957F2D >>> 0;
const JAVA_LCG_ADD_HI = 0x14057B7E | 0;
const JAVA_LCG_ADD_LO = 0xF767814F >>> 0;

let _lcgHi = 0;
let _lcgLo = 0;

function mulAdd64(ah, al, bh, bl, ch, cl) {
    const a0 = al & 0xFFFF;
    const a1 = al >>> 16;
    const b0 = bl & 0xFFFF;
    const b1 = bl >>> 16;

    const c00 = a0 * b0;
    const c01 = a0 * b1;
    const c10 = a1 * b0;
    const c11 = a1 * b1;

    const mid = (c00 >>> 16) + (c01 & 0xFFFF) + (c10 & 0xFFFF);
    const prodLo = ((c00 & 0xFFFF) | ((mid & 0xFFFF) << 16)) >>> 0;
    const prodHi = ((mid >>> 16) + (c01 >>> 16) + (c10 >>> 16) + c11 + Math.imul(ah, bl) + Math.imul(al, bh)) | 0;

    const sumLo = prodLo + (cl >>> 0);
    _lcgLo = sumLo >>> 0;
    _lcgHi = (prodHi + ch + (sumLo >= 4294967296 ? 1 : 0)) | 0;
}

function stepJavaLayerSeed(sh, sl, addH, addL) {
    mulAdd64(sh, sl, JAVA_LCG_MUL_HI, JAVA_LCG_MUL_LO, JAVA_LCG_ADD_HI, JAVA_LCG_ADD_LO);
    mulAdd64(sh, sl, _lcgHi, _lcgLo, addH, addL);
}

/**
 * Java Edition net.minecraft.world.gen.layer.IntCache 準拠の Int32Array 再利用プール
 * （GenLayer 22段の毎チャンク配列確保・GCスパイクをゼロ化）
 */
function createIntCache() {
    let largeSize = 256;
    const freeSmall = [];
    const inUseSmall = [];
    const freeLarge = [];
    const inUseLarge = [];

    return {
        get(size) {
            if (size <= 256) {
                const arr = freeSmall.length > 0 ? freeSmall.pop() : new Int32Array(256);
                inUseSmall.push(arr);
                return arr;
            }
            if (size > largeSize) {
                largeSize = size;
                freeLarge.length = 0;
                inUseLarge.length = 0;
                const arr = new Int32Array(largeSize);
                inUseLarge.push(arr);
                return arr;
            }
            const arr = freeLarge.length > 0 ? freeLarge.pop() : new Int32Array(largeSize);
            inUseLarge.push(arr);
            return arr;
        },
        reset() {
            if (freeLarge.length > 32) freeLarge.length = 32;
            while (inUseSmall.length > 0) {
                const a = inUseSmall.pop();
                if (freeSmall.length < 64) freeSmall.push(a);
            }
            while (inUseLarge.length > 0) {
                const a = inUseLarge.pop();
                if (freeLarge.length < 64) freeLarge.push(a);
            }
        }
    };
}

class GenLayerBase {
    constructor(salt, parent = null) {
        const s = salt | 0;
        const sHi = s >> 31;
        const sLo = s >>> 0;
        stepJavaLayerSeed(sHi, sLo, sHi, sLo);
        stepJavaLayerSeed(_lcgHi, _lcgLo, sHi, sLo);
        stepJavaLayerSeed(_lcgHi, _lcgLo, sHi, sLo);
        this.baseSeedHi = _lcgHi;
        this.baseSeedLo = _lcgLo;
        this.parent = parent;
        this.intCache = null;
        this.worldGenSeedHi = 0;
        this.worldGenSeedLo = 0;
        this.chunkSeedHi = 0;
        this.chunkSeedLo = 0;
    }

    initIntCache(cache) {
        if (this.intCache === cache) return;
        this.intCache = cache;
        if (this.parent) {
            this.parent.initIntCache(cache);
        }
    }

    _alloc(size) {
        return this.intCache ? this.intCache.get(size) : new Int32Array(size);
    }

    _cropArea(tmp, tmpW, tmpH, offX, offZ, areaW, areaH) {
        if (offX === 0 && offZ === 0 && tmpW === areaW && tmpH >= areaH) {
            return tmp;
        }
        const out = this._alloc(areaW * areaH);
        for (let z = 0; z < areaH; z++) {
            const srcRow = (z + offZ) * tmpW + offX;
            out.set(tmp.subarray(srcRow, srcRow + areaW), z * areaW);
        }
        return out;
    }

    initWorldGenSeed(worldSeed) {
        let wsHi, wsLo;
        if (typeof worldSeed === "bigint") {
            wsLo = Number(worldSeed & 0xFFFFFFFFn) >>> 0;
            wsHi = Number((worldSeed >> 32n) & 0xFFFFFFFFn) | 0;
        } else {
            const ws = Math.trunc(worldSeed || 0);
            wsHi = Math.floor(ws / 4294967296) | 0;
            wsLo = ws >>> 0;
        }
        const bHi = this.baseSeedHi;
        const bLo = this.baseSeedLo;
        stepJavaLayerSeed(wsHi, wsLo, bHi, bLo);
        stepJavaLayerSeed(_lcgHi, _lcgLo, bHi, bLo);
        stepJavaLayerSeed(_lcgHi, _lcgLo, bHi, bLo);
        this.worldGenSeedHi = _lcgHi;
        this.worldGenSeedLo = _lcgLo;
        if (this.parent) {
            this.parent.initWorldGenSeed(worldSeed);
        }
    }

    initChunkSeed(x, z) {
        const bx = x | 0;
        const bz = z | 0;
        const bxHi = bx >> 31;
        const bxLo = bx >>> 0;
        const bzHi = bz >> 31;
        const bzLo = bz >>> 0;
        stepJavaLayerSeed(this.worldGenSeedHi, this.worldGenSeedLo, bxHi, bxLo);
        stepJavaLayerSeed(_lcgHi, _lcgLo, bzHi, bzLo);
        stepJavaLayerSeed(_lcgHi, _lcgLo, bxHi, bxLo);
        stepJavaLayerSeed(_lcgHi, _lcgLo, bzHi, bzLo);
        this.chunkSeedHi = _lcgHi;
        this.chunkSeedLo = _lcgLo;
    }

    nextInt(bound) {
        let i;
        if ((bound & (bound - 1)) === 0) {
            i = ((this.chunkSeedHi << 8) | (this.chunkSeedLo >>> 24)) & (bound - 1);
        } else {
            i = (this.chunkSeedHi * 256 + (this.chunkSeedLo >>> 24)) % bound;
            if (i < 0) i += bound;
        }
        stepJavaLayerSeed(this.chunkSeedHi, this.chunkSeedLo, this.worldGenSeedHi, this.worldGenSeedLo);
        this.chunkSeedHi = _lcgHi;
        this.chunkSeedLo = _lcgLo;
        return i | 0;
    }
}

/**
 * 分岐合流ノード (continent / riverZoom2) 向けの固定タイルキャッシュ
 * - 同一呼び出し内の重複計算(3回->1回)と隣接チャンク間の再計算をゼロ化
 * - 全レイヤーは座標に対する純粋関数のため、出力はキャッシュなしと 100% 完全一致
 */
class GenLayerTileCache extends GenLayerBase {
    constructor(parent, tileShift = 2, maxTiles = 32) {
        super(0, parent);
        this.tileShift = tileShift;
        this.tileSize = 1 << tileShift;
        this.tileMask = this.tileSize - 1;
        this.maxTiles = maxTiles;
        this.tiles = new Map();
    }

    initWorldGenSeed(worldSeed) {
        this.tiles.clear();
        if (this.parent) {
            this.parent.initWorldGenSeed(worldSeed);
        }
    }

    _getTile(tx, tz) {
        const key = ((tx & 0xFFFF) << 16) | (tz & 0xFFFF);
        let tile = this.tiles.get(key);
        if (tile !== undefined) {
            this.tiles.delete(key);
            this.tiles.set(key, tile);
            return tile;
        }
        const ts = this.tileSize;
        const raw = this.parent.getInts(tx << this.tileShift, tz << this.tileShift, ts, ts);
        const len = ts * ts;
        tile = new Int32Array(len);
        tile.set(raw.subarray(0, len));
        if (this.tiles.size >= this.maxTiles) {
            this.tiles.delete(this.tiles.keys().next().value);
        }
        this.tiles.set(key, tile);
        return tile;
    }

    getInts(areaX, areaZ, areaW, areaH) {
        const ts = this.tileSize;
        const sh = this.tileShift;
        const mask = this.tileMask;
        const tx0 = areaX >> sh;
        const tz0 = areaZ >> sh;
        const tx1 = (areaX + areaW - 1) >> sh;
        const tz1 = (areaZ + areaH - 1) >> sh;

        if (tx0 === tx1 && tz0 === tz1) {
            const tile = this._getTile(tx0, tz0);
            const offX = areaX & mask;
            const offZ = areaZ & mask;
            if (offX === 0 && offZ === 0 && areaW === ts && areaH <= ts) {
                return tile;
            }
            const out = this._alloc(areaW * areaH);
            for (let z = 0; z < areaH; z++) {
                const src = (offZ + z) * ts + offX;
                out.set(tile.subarray(src, src + areaW), z * areaW);
            }
            return out;
        }

        const out = this._alloc(areaW * areaH);
        for (let tz = tz0; tz <= tz1; tz++) {
            const tileZStart = tz << sh;
            const zMin = tileZStart > areaZ ? tileZStart : areaZ;
            const zMax = (tileZStart + ts) < (areaZ + areaH) ? (tileZStart + ts) : (areaZ + areaH);
            for (let tx = tx0; tx <= tx1; tx++) {
                const tile = this._getTile(tx, tz);
                const tileXStart = tx << sh;
                const xMin = tileXStart > areaX ? tileXStart : areaX;
                const xMax = (tileXStart + ts) < (areaX + areaW) ? (tileXStart + ts) : (areaX + areaW);
                const spanW = xMax - xMin;
                const srcX = xMin - tileXStart;
                const dstX = xMin - areaX;
                for (let wz = zMin; wz < zMax; wz++) {
                    const src = (wz - tileZStart) * ts + srcX;
                    out.set(tile.subarray(src, src + spanW), (wz - areaZ) * areaW + dstX);
                }
            }
        }
        return out;
    }
}

/**
 * 1. GenLayerIsland: 大陸の種（1/10で陸地、原点(0,0)は必ず陸地）
 */
class GenLayerIsland extends GenLayerBase {
    constructor(salt) {
        super(salt, null);
    }

    getInts(areaX, areaZ, areaW, areaH) {
        const out = this._alloc(areaW * areaH);
        for (let z = 0; z < areaH; z++) {
            const wz = areaZ + z;
            const row = z * areaW;
            for (let x = 0; x < areaW; x++) {
                this.initChunkSeed(areaX + x, wz);
                out[row + x] = (this.nextInt(10) === 0) ? 1 : 0;
            }
        }
        // スポーン付近が完全な外洋にならないよう (0,0) を陸地固定（Beta 1.8 準拠）
        if (areaX <= 0 && areaX + areaW > 0 && areaZ <= 0 && areaZ + areaH > 0) {
            out[(-areaZ) * areaW + (-areaX)] = 1;
        }
        return out;
    }
}

/**
 * 2. GenLayerZoom / GenLayerFuzzyZoom: 2倍拡大（Fuzzy=4隅均等 / Normal=最頻値優先）
 */
class GenLayerZoom extends GenLayerBase {
    constructor(salt, parent, fuzzy = false) {
        super(salt, parent);
        this.fuzzy = fuzzy;
    }

    _choose2(a, b) {
        return this.nextInt(2) === 0 ? a : b;
    }

    _modeOrRandom(a, b, c, d) {
        if (b === c && c === d) return b;
        if (a === b && a === c) return a;
        if (a === b && a === d) return a;
        if (a === c && a === d) return a;
        if (a === b && c !== d) return a;
        if (a === c && b !== d) return a;
        if (a === d && b !== c) return a;
        if (b === c && a !== d) return b;
        if (b === d && a !== c) return b;
        if (c === d && a !== b) return c;
        const r = this.nextInt(4);
        return r === 0 ? a : (r === 1 ? b : (r === 2 ? c : d));
    }

    getInts(areaX, areaZ, areaW, areaH) {
        const pxMin = areaX >> 1;
        const pzMin = areaZ >> 1;
        const pxMax = ((areaX + areaW - 1) >> 1) + 1;
        const pzMax = ((areaZ + areaH - 1) >> 1) + 1;
        const pw = pxMax - pxMin + 1;
        const ph = pzMax - pzMin + 1;

        const parentInts = this.parent.getInts(pxMin, pzMin, pw, ph);
        const tmpW = (pw - 1) << 1;
        const tmpH = (ph - 1) << 1;
        const tmp = this._alloc(tmpW * tmpH);

        for (let iz = 0; iz < ph - 1; iz++) {
            const pRow0 = iz * pw;
            const pRow1 = pRow0 + pw;
            const tRow0 = (iz << 1) * tmpW;
            const tRow1 = tRow0 + tmpW;
            const seedZ = (pzMin + iz) << 1;

            let ul = parentInts[pRow0];
            let dl = parentInts[pRow1];

            for (let ix = 0; ix < pw - 1; ix++) {
                const ur = parentInts[pRow0 + ix + 1];
                const dr = parentInts[pRow1 + ix + 1];
                const tx = ix << 1;

                if (ul === ur && ul === dl && ul === dr) {
                    tmp[tRow0 + tx] = ul;
                    tmp[tRow1 + tx] = ul;
                    tmp[tRow0 + tx + 1] = ul;
                    tmp[tRow1 + tx + 1] = ul;
                    ul = ur;
                    dl = dr;
                    continue;
                }

                this.initChunkSeed((pxMin + ix) << 1, seedZ);

                tmp[tRow0 + tx] = ul;
                tmp[tRow1 + tx] = this._choose2(ul, dl);
                tmp[tRow0 + tx + 1] = this._choose2(ul, ur);
                if (this.fuzzy) {
                    const r = this.nextInt(4);
                    tmp[tRow1 + tx + 1] = r === 0 ? ul : (r === 1 ? ur : (r === 2 ? dl : dr));
                } else {
                    tmp[tRow1 + tx + 1] = this._modeOrRandom(ul, ur, dl, dr);
                }

                ul = ur;
                dl = dr;
            }
        }

        return this._cropArea(tmp, tmpW, tmpH, areaX & 1, areaZ & 1, areaW, areaH);
    }

    static magnify(baseSalt, parent, count) {
        let layer = parent;
        for (let i = 0; i < count; i++) {
            layer = new GenLayerZoom(baseSalt + i, layer, false);
        }
        return layer;
    }
}

/**
 * 3. GenLayerAddIsland: 斜め4近傍から海岸線を侵食・拡張し自然な大陸形状を作る（Java 1.7〜1.12 準拠）
 */
class GenLayerAddIsland extends GenLayerBase {
    getInts(areaX, areaZ, areaW, areaH) {
        const px = areaX - 1;
        const pz = areaZ - 1;
        const pw = areaW + 2;
        const ph = areaH + 2;
        const p = this.parent.getInts(px, pz, pw, ph);
        const out = this._alloc(areaW * areaH);

        for (let z = 0; z < areaH; z++) {
            const pRow0 = z * pw;
            const pRow1 = pRow0 + pw;
            const pRow2 = pRow1 + pw;
            const dstRow = z * areaW;
            const wz = areaZ + z;

            for (let x = 0; x < areaW; x++) {
                const nw = p[pRow0 + x];
                const ne = p[pRow0 + x + 2];
                const sw = p[pRow2 + x];
                const se = p[pRow2 + x + 2];
                const c = p[pRow1 + x + 1];

                if (c === 0 && (nw !== 0 || ne !== 0 || sw !== 0 || se !== 0)) {
                    this.initChunkSeed(areaX + x, wz);
                    let k = 1;
                    let val = 1;
                    if (nw !== 0 && this.nextInt(k++) === 0) val = nw;
                    if (ne !== 0 && this.nextInt(k++) === 0) val = ne;
                    if (sw !== 0 && this.nextInt(k++) === 0) val = sw;
                    if (se !== 0 && this.nextInt(k++) === 0) val = se;
                    if (this.nextInt(3) === 0) out[dstRow + x] = val;
                    else if (val === 4) out[dstRow + x] = 4;
                    else out[dstRow + x] = 0;
                } else if (c > 0 && (nw === 0 || ne === 0 || sw === 0 || se === 0)) {
                    this.initChunkSeed(areaX + x, wz);
                    out[dstRow + x] = (this.nextInt(5) === 0) ? (c === 4 ? 4 : 0) : c;
                } else {
                    out[dstRow + x] = c;
                }
            }
        }
        return out;
    }
}

/**
 * 3.1. GenLayerRemoveTooMuchOcean: 周囲4近傍とも海なら 1/2 で陸地化し過度な外洋を抑制
 */
class GenLayerRemoveTooMuchOcean extends GenLayerBase {
    getInts(areaX, areaZ, areaW, areaH) {
        const px = areaX - 1;
        const pz = areaZ - 1;
        const pw = areaW + 2;
        const ph = areaH + 2;
        const p = this.parent.getInts(px, pz, pw, ph);
        const out = this._alloc(areaW * areaH);

        for (let z = 0; z < areaH; z++) {
            const pRow0 = z * pw;
            const pRow1 = pRow0 + pw;
            const pRow2 = pRow1 + pw;
            const dstRow = z * areaW;
            const wz = areaZ + z;

            for (let x = 0; x < areaW; x++) {
                const c = p[pRow1 + x + 1];
                if (
                    c === 0 &&
                    p[pRow0 + x + 1] === 0 &&
                    p[pRow2 + x + 1] === 0 &&
                    p[pRow1 + x] === 0 &&
                    p[pRow1 + x + 2] === 0
                ) {
                    this.initChunkSeed(areaX + x, wz);
                    out[dstRow + x] = (this.nextInt(2) === 0) ? 1 : 0;
                } else {
                    out[dstRow + x] = c;
                }
            }
        }
        return out;
    }
}

/**
 * 3.2. GenLayerAddSnow: 陸地へ気候帯を割当 (1=温暖 4/6, 3=冷涼 1/6, 4=寒冷 1/6)
 */
class GenLayerAddSnow extends GenLayerBase {
    getInts(areaX, areaZ, areaW, areaH) {
        const p = this.parent.getInts(areaX, areaZ, areaW, areaH);
        const out = this._alloc(areaW * areaH);

        for (let z = 0; z < areaH; z++) {
            const row = z * areaW;
            const wz = areaZ + z;
            for (let x = 0; x < areaW; x++) {
                const v = p[row + x];
                if (v === 0) {
                    out[row + x] = 0;
                } else {
                    this.initChunkSeed(areaX + x, wz);
                    const r = this.nextInt(6);
                    out[row + x] = (r === 0) ? 4 : ((r === 1) ? 3 : 1);
                }
            }
        }
        return out;
    }
}

/**
 * 3.3. GenLayerEdge: 温暖(1)と寒冷(4)の境界へ温帯(2)・冷涼(3)の緩衝帯を自動挿入
 */
class GenLayerEdge extends GenLayerBase {
    constructor(salt, parent, mode) {
        super(salt, parent);
        this.mode = mode; // "COOL_WARM" | "HEAT_ICE" | "SPECIAL"
    }

    getInts(areaX, areaZ, areaW, areaH) {
        if (this.mode === "SPECIAL") {
            const p = this.parent.getInts(areaX, areaZ, areaW, areaH);
            const out = this._alloc(areaW * areaH);
            for (let z = 0; z < areaH; z++) {
                const row = z * areaW;
                const wz = areaZ + z;
                for (let x = 0; x < areaW; x++) {
                    let v = p[row + x];
                    if (v !== 0) {
                        this.initChunkSeed(areaX + x, wz);
                        if (this.nextInt(13) === 0) {
                            v |= ((1 + this.nextInt(15)) << 8);
                        }
                    }
                    out[row + x] = v;
                }
            }
            return out;
        }

        const px = areaX - 1;
        const pz = areaZ - 1;
        const pw = areaW + 2;
        const ph = areaH + 2;
        const p = this.parent.getInts(px, pz, pw, ph);
        const out = this._alloc(areaW * areaH);
        const isCoolWarm = (this.mode === "COOL_WARM");

        for (let z = 0; z < areaH; z++) {
            const pRow0 = z * pw;
            const pRow1 = pRow0 + pw;
            const pRow2 = pRow1 + pw;
            const dstRow = z * areaW;

            for (let x = 0; x < areaW; x++) {
                let c = p[pRow1 + x + 1];
                if (isCoolWarm && c === 1) {
                    const u = p[pRow0 + x + 1];
                    const d = p[pRow2 + x + 1];
                    const l = p[pRow1 + x];
                    const r = p[pRow1 + x + 2];
                    if (u === 3 || u === 4 || d === 3 || d === 4 || l === 3 || l === 4 || r === 3 || r === 4) {
                        c = 2;
                    }
                } else if (!isCoolWarm && c === 4) {
                    const u = p[pRow0 + x + 1];
                    const d = p[pRow2 + x + 1];
                    const l = p[pRow1 + x];
                    const r = p[pRow1 + x + 2];
                    if (u === 1 || u === 2 || d === 1 || d === 2 || l === 1 || l === 2 || r === 1 || r === 2) {
                        c = 3;
                    }
                }
                out[dstRow + x] = c;
            }
        }
        return out;
    }
}

/**
 * 4. GenLayerBiomeJava: 気候帯(1=温暖, 2=温帯, 3=冷涼, 4=寒冷)ごとに Java 1.7〜1.12 準拠でバイオーム割当
 */
class GenLayerBiomeJava extends GenLayerBase {
    getInts(areaX, areaZ, areaW, areaH) {
        const p = this.parent.getInts(areaX, areaZ, areaW, areaH);
        const out = this._alloc(areaW * areaH);

        for (let z = 0; z < areaH; z++) {
            const row = z * areaW;
            const wz = areaZ + z;
            for (let x = 0; x < areaW; x++) {
                const climate = p[row + x] & ~0xF00;

                if (climate === 1) {
                    this.initChunkSeed(areaX + x, wz);
                    out[row + x] = WARM_BIOMES[this.nextInt(WARM_BIOMES.length)];
                } else if (climate === 2) {
                    this.initChunkSeed(areaX + x, wz);
                    out[row + x] = TEMPERATE_BIOMES[this.nextInt(TEMPERATE_BIOMES.length)];
                } else if (climate === 3) {
                    this.initChunkSeed(areaX + x, wz);
                    out[row + x] = COOL_BIOMES[this.nextInt(COOL_BIOMES.length)];
                } else if (climate === 4) {
                    out[row + x] = FREEZING_BIOMES[0];
                } else {
                    out[row + x] = BETA18_IDS.OCEAN;
                }
            }
        }
        return out;
    }
}

/**
 * 4.5. GenLayerHills: Java Edition 1.7〜1.12 準拠のサブバイオーム＆変異生成
 * - (r - 2) % 29 === 1 で Forest -> Flower Forest 変異
 * - Plains 内部へ 1/3 確率（周囲3近傍以上が同バイオーム）で小森林ポケットを生成
 */
class GenLayerHills extends GenLayerBase {
    constructor(salt, biomeParent, riverParent) {
        super(salt, biomeParent);
        this.riverLayer = riverParent;
    }

    initIntCache(cache) {
        super.initIntCache(cache);
        if (this.riverLayer) {
            this.riverLayer.initIntCache(cache);
        }
    }

    initWorldGenSeed(worldSeed) {
        super.initWorldGenSeed(worldSeed);
        if (this.riverLayer) {
            this.riverLayer.initWorldGenSeed(worldSeed);
        }
    }

    getInts(areaX, areaZ, areaW, areaH) {
        const px = areaX - 1;
        const pz = areaZ - 1;
        const pw = areaW + 2;
        const ph = areaH + 2;
        const b = this.parent.getInts(px, pz, pw, ph);
        const r = this.riverLayer.getInts(px, pz, pw, ph);
        const out = this._alloc(areaW * areaH);

        for (let z = 0; z < areaH; z++) {
            const pRow0 = z * pw;
            const pRow1 = pRow0 + pw;
            const pRow2 = pRow1 + pw;
            const dstRow = z * areaW;
            const wz = areaZ + z;

            for (let x = 0; x < areaW; x++) {
                const bi = b[pRow1 + x + 1];
                if (bi !== BETA18_IDS.PLAINS && bi !== BETA18_IDS.FOREST) {
                    out[dstRow + x] = bi;
                    continue;
                }

                const ri = r[pRow1 + x + 1];
                const mod29 = ri >= 2 ? ((ri - 2) % 29) : -1;

                if (bi === BETA18_IDS.FOREST) {
                    if (mod29 === 1) {
                        out[dstRow + x] = BETA18_IDS.FLOWER_FOREST;
                    } else if (mod29 === 0) {
                        let same = 0;
                        if (b[pRow0 + x + 1] === bi) same++;
                        if (b[pRow2 + x + 1] === bi) same++;
                        if (b[pRow1 + x] === bi) same++;
                        if (b[pRow1 + x + 2] === bi) same++;
                        out[dstRow + x] = (same >= 3) ? BETA18_IDS.FLOWER_FOREST : bi;
                    } else {
                        out[dstRow + x] = bi;
                    }
                    continue;
                }

                // bi === BETA18_IDS.PLAINS
                if (mod29 === 1) {
                    out[dstRow + x] = bi;
                    continue;
                }

                this.initChunkSeed(areaX + x, wz);
                const isSpecial = (mod29 === 0);
                if (this.nextInt(3) !== 0 && !isSpecial) {
                    out[dstRow + x] = bi;
                } else if (this.nextInt(3) === 0) {
                    let same = 0;
                    if (b[pRow0 + x + 1] === bi) same++;
                    if (b[pRow2 + x + 1] === bi) same++;
                    if (b[pRow1 + x] === bi) same++;
                    if (b[pRow1 + x + 2] === bi) same++;
                    out[dstRow + x] = (same >= 3) ? BETA18_IDS.FOREST : bi;
                } else {
                    out[dstRow + x] = bi;
                }
            }
        }
        return out;
    }
}

/**
 * 5. GenLayerRiverInit: Java 1.7〜1.12 準拠（2..300000 のIDで川境界と GenLayerHills 変異を共通駆動）
 */
class GenLayerRiverInit extends GenLayerBase {
    getInts(areaX, areaZ, areaW, areaH) {
        const p = this.parent.getInts(areaX, areaZ, areaW, areaH);
        const out = this._alloc(areaW * areaH);

        for (let z = 0; z < areaH; z++) {
            const row = z * areaW;
            const wz = areaZ + z;
            for (let x = 0; x < areaW; x++) {
                const v = p[row + x];
                if (v > 0) {
                    this.initChunkSeed(areaX + x, wz);
                    out[row + x] = this.nextInt(299999) + 2;
                } else {
                    out[row + x] = 0;
                }
            }
        }
        return out;
    }
}

/**
 * 6. GenLayerRiver: riverFilter (2 + (v & 1)) 後に上下左右と値が異なる境界線だけを RIVER として抽出
 */
class GenLayerRiver extends GenLayerBase {
    _riverFilter(v) {
        return v >= 2 ? (2 + (v & 1)) : v;
    }

    getInts(areaX, areaZ, areaW, areaH) {
        const px = areaX - 1;
        const pz = areaZ - 1;
        const pw = areaW + 2;
        const ph = areaH + 2;
        const p = this.parent.getInts(px, pz, pw, ph);
        const out = this._alloc(areaW * areaH);

        for (let z = 0; z < areaH; z++) {
            const pRow0 = z * pw;
            const pRow1 = pRow0 + pw;
            const pRow2 = pRow1 + pw;
            const dstRow = z * areaW;

            for (let x = 0; x < areaW; x++) {
                const c = this._riverFilter(p[pRow1 + x + 1]);
                const l = this._riverFilter(p[pRow1 + x]);
                const r = this._riverFilter(p[pRow1 + x + 2]);
                const u = this._riverFilter(p[pRow0 + x + 1]);
                const d = this._riverFilter(p[pRow2 + x + 1]);

                if (c === 0 || l === 0 || r === 0 || u === 0 || d === 0) {
                    out[dstRow + x] = -1;
                } else if (c !== l || c !== r || c !== u || c !== d) {
                    out[dstRow + x] = BETA18_IDS.RIVER;
                } else {
                    out[dstRow + x] = -1;
                }
            }
        }
        return out;
    }
}

/**
 * 7. GenLayerSmooth: ギザギザした境界を滑らかに丸める
 */
class GenLayerSmooth extends GenLayerBase {
    getInts(areaX, areaZ, areaW, areaH) {
        const px = areaX - 1;
        const pz = areaZ - 1;
        const pw = areaW + 2;
        const ph = areaH + 2;
        const p = this.parent.getInts(px, pz, pw, ph);
        const out = this._alloc(areaW * areaH);

        for (let z = 0; z < areaH; z++) {
            const pRow0 = z * pw;
            const pRow1 = pRow0 + pw;
            const pRow2 = pRow1 + pw;
            const dstRow = z * areaW;

            for (let x = 0; x < areaW; x++) {
                const c = p[pRow1 + x + 1];
                const l = p[pRow1 + x];
                const r = p[pRow1 + x + 2];
                const u = p[pRow0 + x + 1];
                const d = p[pRow2 + x + 1];

                if (l === r && u === d) {
                    this.initChunkSeed(areaX + x, areaZ + z);
                    out[dstRow + x] = (this.nextInt(2) === 0) ? l : u;
                } else if (l === r) {
                    out[dstRow + x] = l;
                } else if (u === d) {
                    out[dstRow + x] = u;
                } else {
                    out[dstRow + x] = c;
                }
            }
        }
        return out;
    }
}

/**
 * 8. GenLayerRiverMix: バイオーム層と川層を合成（海の上には川を重ねない）
 */
class GenLayerRiverMix extends GenLayerBase {
    constructor(salt, biomeParent, riverParent) {
        super(salt, null);
        this.biomeParent = biomeParent;
        this.riverParent = riverParent;
    }

    initIntCache(cache) {
        this.biomeParent.initIntCache(cache);
        this.riverParent.initIntCache(cache);
        super.initIntCache(cache);
    }

    initWorldGenSeed(worldSeed) {
        this.biomeParent.initWorldGenSeed(worldSeed);
        this.riverParent.initWorldGenSeed(worldSeed);
        super.initWorldGenSeed(worldSeed);
    }

    getInts(areaX, areaZ, areaW, areaH) {
        const b = this.biomeParent.getInts(areaX, areaZ, areaW, areaH);
        const r = this.riverParent.getInts(areaX, areaZ, areaW, areaH);
        const out = this._alloc(areaW * areaH);

        for (let i = 0, len = areaW * areaH; i < len; i++) {
            if (b[i] === BETA18_IDS.OCEAN) {
                out[i] = BETA18_IDS.OCEAN;
            } else if (r[i] === BETA18_IDS.RIVER) {
                out[i] = BETA18_IDS.RIVER;
            } else {
                out[i] = b[i];
            }
        }
        return out;
    }
}

/**
 * 9. GenLayerVoronoiZoom: 4ブロック解像度をボロノイ補間で 1ブロック解像度へ有機的に拡大
 */
const VORONOI_SCALE = 3.6 / 1024.0;

class GenLayerVoronoiZoom extends GenLayerBase {
    constructor(salt, parent) {
        super(salt, parent);
        this._vCap = 0;
        this._vStamp = null;
        this._vRawX = null;
        this._vRawZ = null;
        this._stampId = 0;
    }

    _ensureVoronoiScratch(count) {
        if (this._vCap < count) {
            let next = this._vCap > 0 ? this._vCap : 128;
            while (next < count) next <<= 1;
            this._vCap = next;
            this._vStamp = new Uint32Array(next);
            this._vRawX = new Int16Array(next);
            this._vRawZ = new Int16Array(next);
            this._stampId = 0;
        }
        this._stampId = (this._stampId + 1) >>> 0;
        if (this._stampId === 0) {
            this._vStamp.fill(0);
            this._stampId = 1;
        }
    }

    _ensureVertex(vi, wx, wz, curStamp) {
        if (this._vStamp[vi] !== curStamp) {
            this._vStamp[vi] = curStamp;
            this.initChunkSeed(wx, wz);
            this._vRawX[vi] = this.nextInt(1024);
            this._vRawZ[vi] = this.nextInt(1024);
        }
    }

    getInts(areaX, areaZ, areaW, areaH) {
        const ax = areaX - 2;
        const az = areaZ - 2;
        const pxMin = ax >> 2;
        const pzMin = az >> 2;
        const pxMax = ((ax + areaW - 1) >> 2) + 1;
        const pzMax = ((az + areaH - 1) >> 2) + 1;
        const pw = pxMax - pxMin + 1;
        const ph = pzMax - pzMin + 1;

        const p = this.parent.getInts(pxMin, pzMin, pw, ph);
        const tmpW = (pw - 1) << 2;
        const tmpH = (ph - 1) << 2;
        const tmp = this._alloc(tmpW * tmpH);

        this._ensureVoronoiScratch(pw * ph);
        const vRawX = this._vRawX;
        const vRawZ = this._vRawZ;
        const curStamp = this._stampId;

        for (let iz = 0; iz < ph - 1; iz++) {
            const pRow0 = iz * pw;
            const pRow1 = pRow0 + pw;
            const wz0 = (pzMin + iz) << 2;
            const wz1 = wz0 + 4;
            const baseTz = iz << 2;

            let ul = p[pRow0];
            let dl = p[pRow1];

            for (let ix = 0; ix < pw - 1; ix++) {
                const ur = p[pRow0 + ix + 1];
                const dr = p[pRow1 + ix + 1];
                const baseTx = ix << 2;

                if (ul === ur && ul === dl && ul === dr) {
                    let rowOff = baseTz * tmpW + baseTx;
                    tmp[rowOff] = ul; tmp[rowOff + 1] = ul; tmp[rowOff + 2] = ul; tmp[rowOff + 3] = ul;
                    rowOff += tmpW;
                    tmp[rowOff] = ul; tmp[rowOff + 1] = ul; tmp[rowOff + 2] = ul; tmp[rowOff + 3] = ul;
                    rowOff += tmpW;
                    tmp[rowOff] = ul; tmp[rowOff + 1] = ul; tmp[rowOff + 2] = ul; tmp[rowOff + 3] = ul;
                    rowOff += tmpW;
                    tmp[rowOff] = ul; tmp[rowOff + 1] = ul; tmp[rowOff + 2] = ul; tmp[rowOff + 3] = ul;
                    ul = ur;
                    dl = dr;
                    continue;
                }

                const wx0 = (pxMin + ix) << 2;
                const wx1 = wx0 + 4;
                const i00 = pRow0 + ix;
                const i10 = i00 + 1;
                const i01 = pRow1 + ix;
                const i11 = i01 + 1;

                // 共有頂点の決定論的ボロノイ中心点（0..1023整数）を1回だけ算出して再利用
                this._ensureVertex(i00, wx0, wz0, curStamp);
                this._ensureVertex(i10, wx1, wz0, curStamp);
                this._ensureVertex(i01, wx0, wz1, curStamp);
                this._ensureVertex(i11, wx1, wz1, curStamp);

                const x00 = vRawX[i00] * VORONOI_SCALE - 1.8;
                const z00 = vRawZ[i00] * VORONOI_SCALE - 1.8;
                const x10 = vRawX[i10] * VORONOI_SCALE + 2.2;
                const z10 = vRawZ[i10] * VORONOI_SCALE - 1.8;
                const x01 = vRawX[i01] * VORONOI_SCALE - 1.8;
                const z01 = vRawZ[i01] * VORONOI_SCALE + 2.2;
                const x11 = vRawX[i11] * VORONOI_SCALE + 2.2;
                const z11 = vRawZ[i11] * VORONOI_SCALE + 2.2;

                for (let sz = 0; sz < 4; sz++) {
                    const rowOff = (baseTz + sz) * tmpW + baseTx;
                    const dz00 = sz - z00, dz10 = sz - z10, dz01 = sz - z01, dz11 = sz - z11;
                    const dz00_2 = dz00 * dz00, dz10_2 = dz10 * dz10, dz01_2 = dz01 * dz01, dz11_2 = dz11 * dz11;

                    for (let sx = 0; sx < 4; sx++) {
                        const d00 = (sx - x00) * (sx - x00) + dz00_2;
                        const d10 = (sx - x10) * (sx - x10) + dz10_2;
                        const d01 = (sx - x01) * (sx - x01) + dz01_2;
                        const d11 = (sx - x11) * (sx - x11) + dz11_2;

                        if (d00 < d10 && d00 < d01 && d00 < d11) tmp[rowOff + sx] = ul;
                        else if (d10 < d01 && d10 < d11) tmp[rowOff + sx] = ur;
                        else if (d01 < d11) tmp[rowOff + sx] = dl;
                        else tmp[rowOff + sx] = dr;
                    }
                }

                ul = ur;
                dl = dr;
            }
        }

        return this._cropArea(tmp, tmpW, tmpH, ax & 3, az & 3, areaW, areaH);
    }
}

/**
 * Beta 1.8 GenLayer バイオームパイプラインを生成する（チャンク領域キャッシュ付き）
 */
export function createBeta18BiomeGenerator(seed = 0, biomeSize = 4) {
    // 1. 大陸・海洋・気候帯の土台生成（Java Edition 1.7〜1.12 initializeAllBiomeGenerators 準拠）
    let continent = new GenLayerIsland(1);
    continent = new GenLayerZoom(2000, continent, true); // FuzzyZoom
    continent = new GenLayerAddIsland(1, continent);
    continent = new GenLayerZoom(2001, continent, false);
    continent = new GenLayerAddIsland(2, continent);
    continent = new GenLayerAddIsland(50, continent);
    continent = new GenLayerAddIsland(70, continent);
    continent = new GenLayerRemoveTooMuchOcean(2, continent);
    continent = new GenLayerAddSnow(2, continent);
    continent = new GenLayerAddIsland(3, continent);
    continent = new GenLayerEdge(2, continent, "COOL_WARM");
    continent = new GenLayerEdge(2, continent, "HEAT_ICE");
    continent = new GenLayerEdge(3, continent, "SPECIAL");
    continent = new GenLayerZoom(2002, continent, false);
    continent = new GenLayerZoom(2003, continent, false);
    continent = new GenLayerAddIsland(4, continent);
    continent = new GenLayerTileCache(continent, 2, 32); // 4x4 タイル (1024x1024ブロック分) をキャッシュ

    // 2. 川＆変異共通シード層 (riverInit)
    const riverInit = new GenLayerRiverInit(100, continent);
    const riverZoom2 = new GenLayerTileCache(GenLayerZoom.magnify(1000, riverInit, 2), 3, 32); // 8x8 タイル (512x512ブロック分) をキャッシュ

    // 3. バイオームブランチ（気候帯割当 → 2段ズーム → GenLayerHills変異 → biomeSize段ズーム → Smooth）
    let biomeLayer = new GenLayerBiomeJava(200, continent);
    biomeLayer = GenLayerZoom.magnify(1000, biomeLayer, 2);
    biomeLayer = new GenLayerHills(1000, biomeLayer, riverZoom2);
    biomeLayer = GenLayerZoom.magnify(1000, biomeLayer, biomeSize);
    biomeLayer = new GenLayerSmooth(1000, biomeLayer);

    // 4. 川ブランチ（riverZoom2 からさらに biomeSize 段ズーム → 境界川抽出 → Smooth）
    let riverLayer = GenLayerZoom.magnify(1000, riverZoom2, biomeSize);
    riverLayer = new GenLayerRiver(1, riverLayer);
    riverLayer = new GenLayerSmooth(1000, riverLayer);

    // 5. 合成 ＋ 4倍ボロノイ補間
    const riverMix = new GenLayerRiverMix(100, biomeLayer, riverLayer);
    const finalLayer = new GenLayerVoronoiZoom(10, riverMix);
    const intCache = createIntCache();
    finalLayer.initIntCache(intCache);

    // 16x16 チャンク単位キャッシュ（Uint8Array で省メモリ保持・IntCache再利用からの完全隔離）
    const MAX_CACHE = 256;
    const chunkCache = new Map();

    function setSeed(newSeed) {
        finalLayer.initWorldGenSeed(Math.trunc(newSeed || 0));
        intCache.reset();
        chunkCache.clear();
    }

    setSeed(seed);

    return {
        setSeed,

        /**
         * 任意矩形領域 (areaX..areaX+areaW-1, areaZ..areaZ+areaH-1) のバイオームID配列を一括取得
         * インデックス = (zLocal * areaW) + xLocal
         */
        getArea(areaX, areaZ, areaW, areaH) {
            intCache.reset();
            const w = areaW | 0;
            const h = areaH | 0;
            const raw = finalLayer.getInts(areaX | 0, areaZ | 0, w, h);
            const len = w * h;
            return raw.length === len ? raw : raw.subarray(0, len);
        },

        /**
         * 1ブロック座標 (wx, wz) のバイオームIDを取得（16x16チャンク単位キャッシュ付き）
         */
        getBiomeIdAt(wx, wz) {
            const x = wx | 0;
            const z = wz | 0;
            const cx = x >> 4;
            const cz = z >> 4;
            const key = ((cx & 0xFFFF) << 16) | (cz & 0xFFFF);

            let arr = chunkCache.get(key);
            if (arr) {
                chunkCache.delete(key);
                chunkCache.set(key, arr);
            } else {
                intCache.reset();
                const pooled = finalLayer.getInts(cx << 4, cz << 4, 16, 16);
                arr = new Uint8Array(256);
                for (let i = 0; i < 256; i++) arr[i] = pooled[i];
                if (chunkCache.size >= MAX_CACHE) {
                    chunkCache.delete(chunkCache.keys().next().value);
                }
                chunkCache.set(key, arr);
            }
            return arr[((z & 15) << 4) | (x & 15)];
        }
    };
}