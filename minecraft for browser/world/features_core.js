"use strict";

/* ======================================================
   【装飾アルゴリズム・Java乱数 単一ソースコア】(world/features_core.js)
   - Three.js / blocks.js / blockstate.js 非依存の純ロジックモジュール
   - メインスレッド (features.js: 苗木成長＆同期フォールバック) と
     バックグラウンド Worker (world/decoration_worker.js) で 100% 共有
   ====================================================== */

// ======================================================
// Java Edition java.util.Random (48bit LCG) & ChunkPopulation Seed
// ======================================================
// 0x5DEECE66D = (0x5DE << 24) | 0xECE66D （24bit×2分割で全演算が JS 安全整数53bit内に収束）
const JAVA_RND_M_HI = 0x5DE;
const JAVA_RND_M_LO = 0xECE66D;
const JAVA_RND_INV_24 = 1.0 / 16777216.0;
const JAVA_RND_INV_31 = 1.0 / 2147483648.0;
const JAVA_RND_INV_53 = 1.0 / 9007199254740992.0;

const _JAVA_RND_SKIP_CACHE = new Map();
const _JAVA_CHUNK_SEED_CACHE = new Map();

export class JavaRandom {
    constructor(seed = 0) {
        this._hi = 0;
        this._lo = 0;
        this.setSeed(seed);
    }

    setSeed(seed) {
        if (typeof seed === "bigint") {
            const masked = (seed ^ 0x5DEECE66Dn) & 0xFFFFFFFFFFFFn;
            this._lo = Number(masked & 0xFFFFFFn) | 0;
            this._hi = Number((masked >> 24n) & 0xFFFFFFn) | 0;
            return;
        }
        const s = Math.trunc(seed || 0);
        const q = Math.floor(s * JAVA_RND_INV_24);
        const rawLo = (s - q * 16777216) | 0;
        const rawHi = q & 0xFFFFFF;
        this._lo = (rawLo ^ JAVA_RND_M_LO) & 0xFFFFFF;
        this._hi = (rawHi ^ JAVA_RND_M_HI) & 0xFFFFFF;
    }

    next(bits) {
        const pLo = this._lo * JAVA_RND_M_LO + 11;
        const carry = Math.floor(pLo * JAVA_RND_INV_24);
        const nextLo = (pLo - carry * 16777216) | 0;
        const pHi = this._hi * JAVA_RND_M_LO + this._lo * JAVA_RND_M_HI + carry;
        const nextHi = (pHi - Math.floor(pHi * JAVA_RND_INV_24) * 16777216) | 0;
        this._hi = nextHi;
        this._lo = nextLo;

        if (bits <= 24) {
            return nextHi >>> (24 - bits);
        }
        const sh = bits - 24;
        return ((nextHi << sh) | (nextLo >>> (24 - sh))) | 0;
    }

    nextInt(bound) {
        const n = bound | 0;
        if (n <= 0) return 0;
        if ((n & -n) === n && n <= 1048576) {
            return Math.floor((n * (this.next(31) >>> 0)) * JAVA_RND_INV_31) | 0;
        }
        let bits, val;
        do {
            bits = this.next(31) >>> 0;
            val = bits % n;
        } while (((bits - val + (n - 1)) | 0) < 0);
        return val | 0;
    }

    nextFloat() {
        return (this.next(24) >>> 0) * JAVA_RND_INV_24;
    }

    nextDouble() {
        const hi = this.next(26) >>> 0;
        const lo = this.next(27) >>> 0;
        return (hi * 134217728.0 + lo) * JAVA_RND_INV_53;
    }

    nextLong() {
        const hi = BigInt(this.next(32));
        const lo = BigInt(this.next(32));
        return BigInt.asIntN(64, (hi << 32n) + lo);
    }

    /**
     * 48bit LCG の状態を厳密に steps 回進める（空振りパッチを乱数一致のまま O(1) スキップ）
     */
    skip(steps) {
        let n = steps | 0;
        if (n <= 0) return;

        let entry = _JAVA_RND_SKIP_CACHE.get(n);
        if (entry === undefined) {
            let accMHi = 0, accMLo = 1, accCHi = 0, accCLo = 0;
            let curMHi = JAVA_RND_M_HI, curMLo = JAVA_RND_M_LO, curCHi = 0, curCLo = 11;
            let k = n;

            while (k > 0) {
                if ((k & 1) !== 0) {
                    const mLo = curMLo * accMLo;
                    const mCarry = Math.floor(mLo * JAVA_RND_INV_24);
                    const nMLo = (mLo - mCarry * 16777216) | 0;
                    const mHi = curMHi * accMLo + curMLo * accMHi + mCarry;
                    const nMHi = (mHi - Math.floor(mHi * JAVA_RND_INV_24) * 16777216) | 0;

                    const cLo = curMLo * accCLo + curCLo;
                    const cCarry = Math.floor(cLo * JAVA_RND_INV_24);
                    const nCLo = (cLo - cCarry * 16777216) | 0;
                    const cHi = curMHi * accCLo + curMLo * accCHi + curCHi + cCarry;
                    const nCHi = (cHi - Math.floor(cHi * JAVA_RND_INV_24) * 16777216) | 0;

                    accMHi = nMHi; accMLo = nMLo;
                    accCHi = nCHi; accCLo = nCLo;
                }

                const c2Lo = curMLo * curCLo + curCLo;
                const c2Carry = Math.floor(c2Lo * JAVA_RND_INV_24);
                const nextCLo = (c2Lo - c2Carry * 16777216) | 0;
                const c2Hi = curMHi * curCLo + curMLo * curCHi + curCHi + c2Carry;
                const nextCHi = (c2Hi - Math.floor(c2Hi * JAVA_RND_INV_24) * 16777216) | 0;

                const m2Lo = curMLo * curMLo;
                const m2Carry = Math.floor(m2Lo * JAVA_RND_INV_24);
                const nextMLo = (m2Lo - m2Carry * 16777216) | 0;
                const m2Hi = 2 * curMHi * curMLo + m2Carry;
                const nextMHi = (m2Hi - Math.floor(m2Hi * JAVA_RND_INV_24) * 16777216) | 0;

                curMHi = nextMHi; curMLo = nextMLo;
                curCHi = nextCHi; curCLo = nextCLo;
                k >>>= 1;
            }
            entry = { mHi: accMHi, mLo: accMLo, cHi: accCHi, cLo: accCLo };
            _JAVA_RND_SKIP_CACHE.set(n, entry);
        }

        const pLo = this._lo * entry.mLo + entry.cLo;
        const carry = Math.floor(pLo * JAVA_RND_INV_24);
        const nextLo = (pLo - carry * 16777216) | 0;
        const pHi = this._hi * entry.mLo + this._lo * entry.mHi + entry.cHi + carry;
        const nextHi = (pHi - Math.floor(pHi * JAVA_RND_INV_24) * 16777216) | 0;
        this._hi = nextHi;
        this._lo = nextLo;
    }
}

/**
 * Java Edition ChunkProviderOverworld#populate 準拠のチャンク装飾シード生成
 */
export function createJavaChunkRandom(worldSeed, cx, cz) {
    let entry = _JAVA_CHUNK_SEED_CACHE.get(worldSeed);
    if (entry === undefined) {
        const ws = (typeof worldSeed === "bigint")
            ? BigInt.asIntN(64, worldSeed)
            : BigInt.asIntN(64, BigInt(Math.trunc(worldSeed || 0)));
        const initRng = new JavaRandom(ws);
        const k = (initRng.nextLong() / 2n) * 2n + 1n;
        const l = (initRng.nextLong() / 2n) * 2n + 1n;
        entry = { ws, k, l };
        if (_JAVA_CHUNK_SEED_CACHE.size >= 16) _JAVA_CHUNK_SEED_CACHE.clear();
        _JAVA_CHUNK_SEED_CACHE.set(worldSeed, entry);
    }
    const chunkSeed = BigInt.asIntN(64, BigInt(cx | 0) * entry.k + BigInt(cz | 0) * entry.l) ^ entry.ws;
    return new JavaRandom(chunkSeed);
}

// ======================================================
// Java Edition Biome.GRASS_COLOR_NOISE (NoiseGeneratorSimplex, seed=2345L)
// ======================================================
const _PLANT_NOISE = (() => {
    const rng = new JavaRandom(2345n);
    const xo = rng.nextDouble() * 256.0;
    const yo = rng.nextDouble() * 256.0;
    rng.nextDouble(); // zo
    const p = new Uint8Array(512);
    for (let i = 0; i < 256; i++) p[i] = i;
    for (let i = 0; i < 256; i++) {
        const j = rng.nextInt(256 - i) + i;
        const tmp = p[i];
        p[i] = p[j];
        p[j] = tmp;
        p[i + 256] = p[i];
    }
    const F2 = 0.5 * (Math.sqrt(3.0) - 1.0);
    const G2 = (3.0 - Math.sqrt(3.0)) / 6.0;
    const GRAD2 = [
        [1, 1], [-1, 1], [1, -1], [-1, -1],
        [1, 0], [-1, 0], [1, 0], [-1, 0],
        [0, 1], [0, -1], [0, 1], [0, -1]
    ];

    return function sample2D(xin, yin) {
        const x = xin + xo;
        const y = yin + yo;
        const s = (x + y) * F2;
        const i = Math.floor(x + s);
        const j = Math.floor(y + s);
        const t = (i + j) * G2;
        const x0 = x - (i - t);
        const y0 = y - (j - t);
        const i1 = x0 > y0 ? 1 : 0;
        const j1 = x0 > y0 ? 0 : 1;
        const x1 = x0 - i1 + G2;
        const y1 = y0 - j1 + G2;
        const x2 = x0 - 1.0 + 2.0 * G2;
        const y2 = y0 - 1.0 + 2.0 * G2;
        const ii = i & 255;
        const jj = j & 255;
        const gi0 = p[ii + p[jj]] % 12;
        const gi1 = p[ii + i1 + p[jj + j1]] % 12;
        const gi2 = p[ii + 1 + p[jj + 1]] % 12;

        let n0 = 0.0, n1 = 0.0, n2 = 0.0;
        let t0 = 0.5 - x0 * x0 - y0 * y0;
        if (t0 >= 0.0) {
            t0 *= t0;
            n0 = t0 * t0 * (GRAD2[gi0][0] * x0 + GRAD2[gi0][1] * y0);
        }
        let t1 = 0.5 - x1 * x1 - y1 * y1;
        if (t1 >= 0.0) {
            t1 *= t1;
            n1 = t1 * t1 * (GRAD2[gi1][0] * x1 + GRAD2[gi1][1] * y1);
        }
        let t2 = 0.5 - x2 * x2 - y2 * y2;
        if (t2 >= 0.0) {
            t2 *= t2;
            n2 = t2 * t2 * (GRAD2[gi2][0] * x2 + GRAD2[gi2][1] * y2);
        }
        return 70.0 * (n0 + n1 + n2);
    };
})();

export function sampleJavaPlantNoise(x, z) {
    return _PLANT_NOISE(x, z);
}

const TREE_OFFSETS = [
    [-1, -1], [0, -1], [1, -1],
    [-1, 0], [1, 0],
    [-1, 1], [0, 1], [1, 1],
    [-2, 0], [2, 0], [0, -2], [0, 2]
];

const INV_2_32 = 1 / 4294967296;

function makeCoordRng(wx, wy, wz, salt) {
    let s = (Math.imul(wx | 0, 374761393) ^ Math.imul(wz | 0, 668265263) ^ Math.imul(wy | 0, 1274126177) ^ (salt | 0)) | 0;
    return () => {
        s = (s + 0x6D2B79F5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0);
    };
}

/**
 * ブロックID定義と状態パック関数を注入して Features / pickJavaFlower を生成するファクトリ
 */
export function createFeaturesEngine({
    blockTypes,
    getAxisLogRaw = null,
    getDoublePlantRaw = null,
    getVineRaw = null
}) {
    const bt = blockTypes || {};
    const ID_SKY = bt.SKY | 0;
    const ID_GRASS = bt.GRASS | 0;
    const ID_DIRT = bt.DIRT | 0;
    const ID_SAND = bt.SAND | 0;
    const ID_GRAVEL = bt.GRAVEL | 0;
    const ID_CLAY = bt.CLAY | 0;
    const ID_STONE = bt.STONE | 0;
    const ID_COBBLE = bt.COBBLE_STONE | 0;
    const ID_MOSSY_COBBLE = bt.COBBLE_STONE_MOSSY | 0;
    const ID_CHEST = bt.CHEST | 0;
    const ID_SPAWNER = bt.MOB_SPAWNER | 0;
    const ID_SNOW = bt.SNOW | 0;
    const ID_WATER = bt.WATER | 0;
    const ID_LAVA = bt.LAVA | 0;
    const ID_LEAVES = bt.LEAVES_OAK | 0;
    const ID_LOG = bt.LOG_OAK | 0;
    const ID_LEAVES_BIRCH = bt.LEAVES_BIRCH | 0;
    const ID_LOG_BIRCH = bt.LOG_BIRCH | 0;
    const ID_LEAVES_SPRUCE = bt.LEAVES_SPRUCE | 0;
    const ID_LOG_SPRUCE = bt.LOG_SPRUCE | 0;
    const ID_MUSHROOM_BLOCK_RED = bt.MUSHROOM_BLOCK_RED | 0;
    const ID_MUSHROOM_BLOCK_BROWN = bt.MUSHROOM_BLOCK_BROWN | 0;
    const ID_MUSHROOM_STEM = bt.MUSHROOM_STEM | 0;
    const ID_TALLGRASS = bt.TALLGRASS | 0;
    const ID_FERN = bt.FERN | 0;
    const ID_FLOWER = bt.FLOWER | 0;
    const ID_ROSE = bt.FLOWER_ROSE | 0;
    const ID_FLOWER_BLUE_ORCHID = bt.FLOWER_BLUE_ORCHID | 0;
    const ID_FLOWER_ALLIUM = bt.FLOWER_ALLIUM | 0;
    const ID_FLOWER_HOUSTONIA = bt.FLOWER_HOUSTONIA | 0;
    const ID_FLOWER_TULIP_RED = bt.FLOWER_TULIP_RED | 0;
    const ID_FLOWER_TULIP_ORANGE = bt.FLOWER_TULIP_ORANGE | 0;
    const ID_FLOWER_TULIP_WHITE = bt.FLOWER_TULIP_WHITE | 0;
    const ID_FLOWER_TULIP_PINK = bt.FLOWER_TULIP_PINK | 0;
    const ID_FLOWER_OXEYE_DAISY = bt.FLOWER_OXEYE_DAISY | 0;
    const ID_DOUBLE_TALLGRASS = bt.DOUBLE_TALLGRASS | 0;
    const ID_LARGE_FERN = bt.LARGE_FERN | 0;
    const ID_ROSE_BUSH = bt.ROSE_BUSH | 0;
    const ID_PEONY = bt.PEONY | 0;
    const ID_MUSHROOM_RED = bt.MUSHROOM_RED | 0;
    const ID_MUSHROOM_BROWN = bt.MUSHROOM_BROWN | 0;
    const ID_DEADBUSH = bt.DEADBUSH | 0;
    const ID_CACTUS = bt.CACTUS | 0;
    const ID_SUGAR_CANE = bt.SUGAR_CANE | 0;
    const ID_VINE = bt.VINE | 0;
    const ID_FARMLAND = bt.FARMLAND | 0;
    const ID_SAPLING_OAK = bt.SAPLING_OAK | 0;
    const ID_SAPLING_BIRCH = bt.SAPLING_BIRCH | 0;
    const ID_SAPLING_SPRUCE = bt.SAPLING_SPRUCE | 0;

    // WorldGenLakes 用 16x16x8 再利用マスク（ゼロGC）
    const _lakeGrid = new Uint8Array(16 * 16 * 8);

    const PLAINS_FLOWER_POOL = [
        ID_FLOWER, ID_ROSE, ID_FLOWER_HOUSTONIA, ID_FLOWER_OXEYE_DAISY,
        ID_FLOWER_TULIP_RED, ID_FLOWER_TULIP_ORANGE, ID_FLOWER_TULIP_WHITE, ID_FLOWER_TULIP_PINK
    ].filter(Boolean);

    const FLOWER_FOREST_POOL = [
        ID_FLOWER, ID_ROSE, ID_FLOWER_ALLIUM, ID_FLOWER_HOUSTONIA,
        ID_FLOWER_TULIP_RED, ID_FLOWER_TULIP_ORANGE, ID_FLOWER_TULIP_WHITE, ID_FLOWER_TULIP_PINK,
        ID_FLOWER_OXEYE_DAISY
    ].filter(Boolean);

    const PLAINS_TULIP_POOL = [
        ID_FLOWER_TULIP_ORANGE, ID_FLOWER_TULIP_RED, ID_FLOWER_TULIP_PINK, ID_FLOWER_TULIP_WHITE
    ].filter(Boolean);

    const PLAINS_COMMON_POOL = [
        ID_ROSE, ID_FLOWER_HOUSTONIA, ID_FLOWER_OXEYE_DAISY
    ].filter(Boolean);

    const DOUBLE_FLOWER_POOL = [ID_ROSE_BUSH, ID_PEONY].filter(Boolean);

    /**
     * Java Edition Biome#pickRandomFlower 完全準拠の花種選択
     */
    function pickJavaFlower(flowerMode, wx, wz, rng) {
        if (flowerMode === "swamp") {
            return ID_FLOWER_BLUE_ORCHID || ID_FLOWER;
        }
        if (flowerMode === "plains") {
            const d0 = _PLANT_NOISE(wx / 200.0, wz / 200.0);
            if (d0 < -0.8) {
                if (PLAINS_TULIP_POOL.length > 0) {
                    return PLAINS_TULIP_POOL[rng.nextInt(PLAINS_TULIP_POOL.length)];
                }
                return ID_FLOWER;
            }
            if (rng.nextInt(3) > 0 && PLAINS_COMMON_POOL.length > 0) {
                return PLAINS_COMMON_POOL[rng.nextInt(PLAINS_COMMON_POOL.length)];
            }
            return ID_FLOWER;
        }
        if (flowerMode === "flower_forest") {
            if (FLOWER_FOREST_POOL.length === 0) return ID_FLOWER;
            let d0 = (1.0 + _PLANT_NOISE(wx / 48.0, wz / 48.0)) / 2.0;
            if (d0 < 0.0) d0 = 0.0;
            else if (d0 > 0.9999) d0 = 0.9999;
            const idx = Math.floor(d0 * FLOWER_FOREST_POOL.length);
            return FLOWER_FOREST_POOL[idx];
        }
        // Java Biome 既定: 2/3 タンポポ、1/3 ポピー
        return (rng.nextInt(3) > 0) ? ID_FLOWER : (ID_ROSE || ID_FLOWER);
    }

    function isShadedForMushroom(wx, wy, wz, getBlock) {
        if (!getBlock) return true;
        if (wy < 60) return true;
        const maxY = Math.min(254, wy + 24);
        for (let y = wy + 1; y <= maxY; y++) {
            if ((getBlock(wx, y, wz) & 0xFFF) !== ID_SKY) return true;
        }
        return false;
    }

    function isPassableForSapling(id) {
        return (
            id === ID_SKY ||
            id === ID_LEAVES ||
            (ID_LEAVES_BIRCH && id === ID_LEAVES_BIRCH) ||
            (ID_LEAVES_SPRUCE && id === ID_LEAVES_SPRUCE) ||
            (ID_SAPLING_OAK && id === ID_SAPLING_OAK) ||
            (ID_SAPLING_BIRCH && id === ID_SAPLING_BIRCH) ||
            (ID_SAPLING_SPRUCE && id === ID_SAPLING_SPRUCE) ||
            id === ID_TALLGRASS ||
            id === ID_VINE
        );
    }

    function canGrowSaplingSoil(baseX, baseY, baseZ, getBlock) {
        if (!getBlock) return true;
        const raw = getBlock(baseX, baseY - 1, baseZ);
        if (raw < 0) return false;
        const below = raw & 0xFFF;
        return (
            below === ID_GRASS ||
            below === ID_DIRT ||
            below === ID_SNOW ||
            (ID_FARMLAND && below === ID_FARMLAND)
        );
    }

    function hasSaplingTreeClearance(baseX, baseY, baseZ, height, getBlock) {
        if (!getBlock) return true;
        if (baseY < 1 || baseY + height + 1 >= 255) return false;

        for (let dy = 1; dy <= height; dy++) {
            const radius = (dy >= height - 2) ? 1 : 0;
            for (let dx = -radius; dx <= radius; dx++) {
                for (let dz = -radius; dz <= radius; dz++) {
                    const raw = getBlock(baseX + dx, baseY + dy, baseZ + dz);
                    if (raw < 0) return false;
                    if (!isPassableForSapling(raw & 0xFFF)) return false;
                }
            }
        }
        return true;
    }

    function isStructureBlock(id) {
        return (
            id === ID_LOG ||
            id === ID_LEAVES ||
            (ID_LOG_BIRCH && id === ID_LOG_BIRCH) ||
            (ID_LEAVES_BIRCH && id === ID_LEAVES_BIRCH) ||
            (ID_LOG_SPRUCE && id === ID_LOG_SPRUCE) ||
            (ID_LEAVES_SPRUCE && id === ID_LEAVES_SPRUCE) ||
            id === ID_MUSHROOM_STEM ||
            id === ID_MUSHROOM_BLOCK_RED ||
            id === ID_MUSHROOM_BLOCK_BROWN
        );
    }

    function canGrowTreeAt(baseX, baseY, baseZ, getBlock) {
        if (!getBlock) return true;
        const below = getBlock(baseX, baseY - 1, baseZ) & 0xFFF;
        if (below !== ID_GRASS && below !== ID_DIRT && below !== ID_SNOW) {
            return false;
        }

        for (let i = 0; i < TREE_OFFSETS.length; i++) {
            const off = TREE_OFFSETS[i];
            const b0 = getBlock(baseX + off[0], baseY, baseZ + off[1]) & 0xFFF;
            const b1 = getBlock(baseX + off[0], baseY + 1, baseZ + off[1]) & 0xFFF;
            if (isStructureBlock(b0) || isStructureBlock(b1)) {
                return false;
            }
        }
        return true;
    }

    function hasStructureClearance(baseX, baseY, baseZ, radius, height, getBlock) {
        if (!getBlock) return true;
        const minY = baseY + 1;
        const maxY = Math.min(254, baseY + height + 1);
        for (let y = minY; y <= maxY; y++) {
            const r = (y < baseY + 3) ? 1 : radius;
            for (let x = -r; x <= r; x++) {
                for (let z = -r; z <= r; z++) {
                    const b = getBlock(baseX + x, y, baseZ + z) & 0xFFF;
                    if (isStructureBlock(b)) return false;
                }
            }
        }
        return true;
    }

    function placePlantPatch(lx, ly, lz, setBlock, getBlock, blockId, tries, spreadXZ, allowSand = false) {
        const bx = lx | 0;
        const by = ly | 0;
        const bz = lz | 0;
        const next = makeCoordRng(bx, by, bz, blockId * 97 + tries);

        for (let i = 0; i < tries; i++) {
            const rx = ((next() % (spreadXZ * 2 + 1)) | 0) - spreadXZ;
            const rz = ((next() % (spreadXZ * 2 + 1)) | 0) - spreadXZ;
            const ry = ((next() % 5) | 0) - 2;

            const wx = bx + rx;
            const wy = by + ry;
            const wz = bz + rz;
            if (wy <= 62 || wy >= 254) continue;

            if (getBlock) {
                if ((getBlock(wx, wy, wz) & 0xFFF) !== ID_SKY) continue;
                const below = getBlock(wx, wy - 1, wz) & 0xFFF;
                const validSoil = allowSand
                    ? (below === ID_SAND || below === ID_DIRT)
                    : (below === ID_GRASS || below === ID_DIRT);
                if (!validSoil) continue;
            }
            setBlock(wx, wy, wz, blockId, false);
        }
    }

    function placeDoublePlantPatch(lx, ly, lz, setBlock, getBlock, blockId, tries, spreadXZ) {
        if (!blockId) return;
        const bx = lx | 0;
        const by = ly | 0;
        const bz = lz | 0;
        const next = makeCoordRng(bx, by, bz, blockId * 131 + tries);
        const dp = getDoublePlantRaw ? getDoublePlantRaw(blockId) : null;
        const lowerRaw = dp ? dp.lower : blockId;
        const upperRaw = dp ? dp.upper : blockId;

        for (let i = 0; i < tries; i++) {
            const rx = ((next() % (spreadXZ * 2 + 1)) | 0) - spreadXZ;
            const rz = ((next() % (spreadXZ * 2 + 1)) | 0) - spreadXZ;
            const ry = ((next() % 5) | 0) - 2;

            const wx = bx + rx;
            const wy = by + ry;
            const wz = bz + rz;
            if (wy <= 62 || wy >= 253) continue;

            if (getBlock) {
                if ((getBlock(wx, wy, wz) & 0xFFF) !== ID_SKY) continue;
                if ((getBlock(wx, wy + 1, wz) & 0xFFF) !== ID_SKY) continue;
                const below = getBlock(wx, wy - 1, wz) & 0xFFF;
                if (below !== ID_GRASS && below !== ID_DIRT) continue;
            }
            setBlock(wx, wy, wz, lowerRaw, false);
            setBlock(wx, wy + 1, wz, upperRaw, false);
        }
    }

    function placeFlowerGradientPatch(lx, ly, lz, setBlock, getBlock, pool, tries, spreadXZ) {
        if (!pool || pool.length === 0) return;
        const bx = lx | 0;
        const by = ly | 0;
        const bz = lz | 0;
        const next = makeCoordRng(bx, by, bz, 0xF10BE4 ^ tries);
        const len = pool.length;

        for (let i = 0; i < tries; i++) {
            const rx = ((next() % (spreadXZ * 2 + 1)) | 0) - spreadXZ;
            const rz = ((next() % (spreadXZ * 2 + 1)) | 0) - spreadXZ;
            const ry = ((next() % 5) | 0) - 2;

            const wx = bx + rx;
            const wy = by + ry;
            const wz = bz + rz;
            if (wy <= 62 || wy >= 254) continue;

            if (getBlock) {
                if ((getBlock(wx, wy, wz) & 0xFFF) !== ID_SKY) continue;
                const below = getBlock(wx, wy - 1, wz) & 0xFFF;
                if (below !== ID_GRASS && below !== ID_DIRT) continue;
            }

            const wave = 0.5 + 0.5 * Math.sin(wx * 0.08 + Math.cos(wz * 0.08) * 1.4);
            const idx = Math.min(len - 1, Math.floor(wave * len));
            setBlock(wx, wy, wz, pool[idx], false);
        }
    }

    const Features = {
        // 通常オークの木（本家 Beta 1.8 WorldGenTrees 準拠: 高さ 4〜6・ワールド生成＆苗木成長共通）
        OAK_TREE: (lx, ly, lz, setBlock, rnd, getBlock, worldX = 0, worldZ = 0, options = null) => {
            const baseX = lx | 0;
            const baseY = ly | 0;
            const baseZ = lz | 0;
            const fromSapling = !!(options && options.fromSapling);

            if (fromSapling) {
                if (!canGrowSaplingSoil(baseX, baseY, baseZ, getBlock)) return false;
            } else {
                if (!canGrowTreeAt(baseX, baseY, baseZ, getBlock)) return false;
            }

            const salt = (options && Number.isFinite(options.seedSalt)) ? (options.seedSalt | 0) : 0;
            let treeHash = (Math.imul(worldX, 31) ^ Math.imul(worldZ, 16777619) ^ salt) | 0;
            treeHash = (Math.imul(treeHash ^ (treeHash >>> 16), 2246822507)) >>> 0;
            const treeRnd = treeHash * INV_2_32;

            const height = 4 + ((treeRnd * 3) | 0);
            if (fromSapling && !hasSaplingTreeClearance(baseX, baseY, baseZ, height, getBlock)) {
                return false;
            }

            if (getBlock) {
                const below = getBlock(baseX, baseY - 1, baseZ) & 0xFFF;
                if (below === ID_GRASS || below === ID_SNOW || (ID_FARMLAND && below === ID_FARMLAND)) {
                    setBlock(baseX, baseY - 1, baseZ, ID_DIRT, true);
                }
            }

            let cornerIdx = 0;

            for (let y = height - 3; y <= height; y++) {
                const dy = y - (height - 1);
                const radius = (dy >= 0) ? 1 : 2;

                for (let x = -radius; x <= radius; x++) {
                    for (let z = -radius; z <= radius; z++) {
                        const absX = Math.abs(x);
                        const absZ = Math.abs(z);

                        if (absX === radius && absZ === radius) {
                            if (dy === 1) continue;
                            const skipCorner = (treeHash & (1 << cornerIdx)) !== 0;
                            cornerIdx = (cornerIdx + 1) & 31;
                            if (skipCorner) continue;
                        }
                        setBlock(baseX + x, baseY + y, baseZ + z, ID_LEAVES, false);
                    }
                }
            }

            for (let y = 0; y < height; y++) {
                setBlock(baseX, baseY + y, baseZ, ID_LOG, true);
            }
            return true;
        },

        // 大型オークの巨木（Java Edition WorldGenBigTree 準拠: 黄金比幹＋枝分かれ＋丸型大樹冠）
        BIG_OAK_TREE: (lx, ly, lz, setBlock, rnd, getBlock, worldX = 0, worldZ = 0, options = null) => {
            const baseX = lx | 0;
            const baseY = ly | 0;
            const baseZ = lz | 0;
            const fromSapling = !!(options && options.fromSapling);

            if (fromSapling) {
                if (!canGrowSaplingSoil(baseX, baseY, baseZ, getBlock)) return false;
            } else {
                if (!canGrowTreeAt(baseX, baseY, baseZ, getBlock)) return false;
            }

            const salt = (options && Number.isFinite(options.seedSalt)) ? (options.seedSalt | 0) : 0;
            const next = makeCoordRng(worldX, baseY, worldZ, 0xB160A4 ^ salt);
            const height = 7 + (next() % 6); // 7..12
            const trunkHeight = Math.max(4, Math.floor(height * 0.618));

            if (fromSapling) {
                if (!hasSaplingTreeClearance(baseX, baseY, baseZ, height, getBlock)) return false;
            } else {
                if (!hasStructureClearance(baseX, baseY, baseZ, 3, height, getBlock)) return false;
            }

            if (getBlock) {
                const below = getBlock(baseX, baseY - 1, baseZ) & 0xFFF;
                if (below === ID_GRASS || below === ID_SNOW || (ID_FARMLAND && below === ID_FARMLAND)) {
                    setBlock(baseX, baseY - 1, baseZ, ID_DIRT, true);
                }
            }

            const branchCount = 4 + (next() % 4);
            const nodeCount = 1 + branchCount;
            const nodesX = new Int8Array(nodeCount);
            const nodesY = new Int8Array(nodeCount);
            const nodesZ = new Int8Array(nodeCount);
            const nodesBaseY = new Int8Array(nodeCount);

            nodesX[0] = 0;
            nodesY[0] = height - 1;
            nodesZ[0] = 0;
            nodesBaseY[0] = Math.max(2, trunkHeight - 1);

            const minBranchY = Math.max(4, Math.floor(height * 0.45));
            const spanBranchY = Math.max(1, (height - 1) - minBranchY);
            const angleStep = (Math.PI * 2.0) / branchCount;
            const angleOffset = (next() * INV_2_32) * Math.PI * 2.0;

            for (let b = 0; b < branchCount; b++) {
                const ang = angleOffset + b * angleStep + ((next() * INV_2_32) - 0.5) * 0.65;
                const dist = 2.0 + (next() * INV_2_32) * 1.6;
                const nx = Math.round(Math.cos(ang) * dist);
                const nz = Math.round(Math.sin(ang) * dist);
                const ny = minBranchY + (next() % spanBranchY);
                const bBase = Math.max(2, Math.min(trunkHeight - 1, ny - Math.max(1, Math.round(dist * 0.381))));

                nodesX[b + 1] = nx;
                nodesY[b + 1] = ny;
                nodesZ[b + 1] = nz;
                nodesBaseY[b + 1] = bBase;
            }

            for (let n = 0; n < nodeCount; n++) {
                const cx = baseX + nodesX[n];
                const cy = baseY + nodesY[n];
                const cz = baseZ + nodesZ[n];
                for (let dy = -2; dy <= 2; dy++) {
                    const wy = cy + dy;
                    if (wy <= 0 || wy >= 254) continue;
                    const rSq = (dy === -2 || dy === 2) ? 2.6 : 5.8;
                    const lim = (dy === -2 || dy === 2) ? 1 : 2;
                    for (let dx = -lim; dx <= lim; dx++) {
                        const dx2 = dx * dx;
                        for (let dz = -lim; dz <= lim; dz++) {
                            if (dx2 + dz * dz <= rSq) {
                                setBlock(cx + dx, wy, cz + dz, ID_LEAVES, false);
                            }
                        }
                    }
                }
            }

            const logRawX = getAxisLogRaw ? getAxisLogRaw(ID_LOG, "x") : ID_LOG;
            const logRawZ = getAxisLogRaw ? getAxisLogRaw(ID_LOG, "z") : ID_LOG;

            for (let n = 0; n < nodeCount; n++) {
                const tx = nodesX[n];
                const ty = nodesY[n];
                const tz = nodesZ[n];
                const sy = nodesBaseY[n];
                const dy = ty - sy;
                const absX = Math.abs(tx);
                const absZ = Math.abs(tz);
                const steps = Math.max(absX, Math.abs(dy), absZ);
                if (steps <= 0) continue;

                let branchLogRaw = ID_LOG;
                if (absX > 0 || absZ > 0) {
                    branchLogRaw = (absX >= absZ) ? logRawX : logRawZ;
                }

                for (let s = 0; s <= steps; s++) {
                    const ratio = s / steps;
                    const wx = baseX + Math.round(tx * ratio);
                    const wy = baseY + Math.round(sy + dy * ratio);
                    const wz = baseZ + Math.round(tz * ratio);
                    const placeRaw = (wx === baseX && wz === baseZ) ? ID_LOG : branchLogRaw;
                    setBlock(wx, wy, wz, placeRaw, true);
                }
            }

            for (let y = 0; y < trunkHeight; y++) {
                setBlock(baseX, baseY + y, baseZ, ID_LOG, true);
            }
            return true;
        },

        // 白樺の木（本家 Java Edition WorldGenForest 準拠: 高さ 5〜7・ワールド生成＆苗木成長共通）
        BIRCH_TREE: (lx, ly, lz, setBlock, rnd, getBlock, worldX = 0, worldZ = 0, options = null) => {
            if (!ID_LOG_BIRCH || !ID_LEAVES_BIRCH) return false;
            const baseX = lx | 0;
            const baseY = ly | 0;
            const baseZ = lz | 0;
            const fromSapling = !!(options && options.fromSapling);

            if (fromSapling) {
                if (!canGrowSaplingSoil(baseX, baseY, baseZ, getBlock)) return false;
            } else {
                if (!canGrowTreeAt(baseX, baseY, baseZ, getBlock)) return false;
            }

            const salt = (options && Number.isFinite(options.seedSalt)) ? (options.seedSalt | 0) : 0;
            const next = makeCoordRng(worldX, baseY, worldZ, 0xB18C4 ^ salt);
            const height = 5 + (next() % 3); // 5..7

            if (fromSapling) {
                if (!hasSaplingTreeClearance(baseX, baseY, baseZ, height, getBlock)) return false;
            } else {
                if (!hasStructureClearance(baseX, baseY, baseZ, 2, height, getBlock)) return false;
            }

            if (getBlock) {
                const below = getBlock(baseX, baseY - 1, baseZ) & 0xFFF;
                if (below === ID_GRASS || below === ID_SNOW || (ID_FARMLAND && below === ID_FARMLAND)) {
                    setBlock(baseX, baseY - 1, baseZ, ID_DIRT, true);
                }
            }

            for (let y = height - 3; y <= height; y++) {
                const dy = y - (height - 1);
                const radius = (dy >= 0) ? 1 : 2;

                for (let x = -radius; x <= radius; x++) {
                    const absX = Math.abs(x);
                    for (let z = -radius; z <= radius; z++) {
                        const absZ = Math.abs(z);
                        if (absX === radius && absZ === radius) {
                            if (dy === 1 || (next() & 1) === 0) continue;
                        }
                        setBlock(baseX + x, baseY + y, baseZ + z, ID_LEAVES_BIRCH, false);
                    }
                }
            }

            for (let y = 0; y < height; y++) {
                setBlock(baseX, baseY + y, baseZ, ID_LOG_BIRCH, true);
            }
            return true;
        },

        // タイガ針葉樹（本家 Beta 1.8 WorldGenTaiga2 準拠: 高さ 6〜9、段々円錐の葉冠・ワールド生成＆苗木成長共通）
        TAIGA_TREE: (lx, ly, lz, setBlock, rnd, getBlock, worldX = 0, worldZ = 0, options = null) => {
            const baseX = lx | 0;
            const baseY = ly | 0;
            const baseZ = lz | 0;
            const fromSapling = !!(options && options.fromSapling);

            if (fromSapling) {
                if (!canGrowSaplingSoil(baseX, baseY, baseZ, getBlock)) return false;
            } else {
                if (!canGrowTreeAt(baseX, baseY, baseZ, getBlock)) return false;
            }

            const salt = (options && Number.isFinite(options.seedSalt)) ? (options.seedSalt | 0) : 0;
            const next = makeCoordRng(worldX, baseY, worldZ, 0x7A16A ^ salt);
            const height = 6 + (next() % 4);
            const trunkTopLeafGap = 1 + (next() % 2);
            const maxLeafRadius = 2 + (next() % 2);

            if (fromSapling && !hasSaplingTreeClearance(baseX, baseY, baseZ, height, getBlock)) {
                return false;
            }

            if (getBlock) {
                const below = getBlock(baseX, baseY - 1, baseZ) & 0xFFF;
                if (below === ID_GRASS || below === ID_SNOW || (ID_FARMLAND && below === ID_FARMLAND)) {
                    setBlock(baseX, baseY - 1, baseZ, ID_DIRT, true);
                }
            }

            const leafId = ID_LEAVES_SPRUCE || ID_LEAVES;
            const logId = ID_LOG_SPRUCE || ID_LOG;

            let curRadius = next() % 2;
            let maxR = 1;
            let resetFlag = 0;

            for (let dy = 0; dy <= height - trunkTopLeafGap; dy++) {
                const y = baseY + height - dy;
                for (let x = -curRadius; x <= curRadius; x++) {
                    const absX = Math.abs(x);
                    for (let z = -curRadius; z <= curRadius; z++) {
                        const absZ = Math.abs(z);
                        if (absX === curRadius && absZ === curRadius && curRadius > 0) continue;
                        setBlock(baseX + x, y, baseZ + z, leafId, false);
                    }
                }

                if (curRadius >= maxR) {
                    curRadius = resetFlag;
                    resetFlag = 1;
                    if (++maxR > maxLeafRadius) maxR = maxLeafRadius;
                } else {
                    curRadius++;
                }
            }

            const trunkHeight = height - 1;
            for (let y = 0; y < trunkHeight; y++) {
                setBlock(baseX, baseY + y, baseZ, logId, true);
            }
            return true;
        },

        // タイガ松型針葉樹（Java Edition WorldGenTaiga1 準拠: 下半分が露出した幹＋上端の傘状葉冠）
        PINE_TREE: (lx, ly, lz, setBlock, rnd, getBlock, worldX = 0, worldZ = 0) => {
            const baseX = lx | 0;
            const baseY = ly | 0;
            const baseZ = lz | 0;

            if (!canGrowTreeAt(baseX, baseY, baseZ, getBlock)) return;

            const next = makeCoordRng(worldX, baseY, worldZ, 0x91CE1);
            const height = 7 + (next() % 5);
            const leafStart = 3 + (next() % 3);
            const maxRadius = 2 + (next() & 1);

            if (!hasStructureClearance(baseX, baseY, baseZ, 2, height, getBlock)) return;

            if (getBlock) {
                const below = getBlock(baseX, baseY - 1, baseZ) & 0xFFF;
                if (below === ID_GRASS || below === ID_SNOW) {
                    setBlock(baseX, baseY - 1, baseZ, ID_DIRT, true);
                }
            }

            const leafId = ID_LEAVES_SPRUCE || ID_LEAVES;
            const logId = ID_LOG_SPRUCE || ID_LOG;

            let curR = 0;
            for (let dy = height; dy >= leafStart; dy--) {
                const wy = baseY + dy;
                for (let x = -curR; x <= curR; x++) {
                    const absX = Math.abs(x);
                    for (let z = -curR; z <= curR; z++) {
                        const absZ = Math.abs(z);
                        if (absX === curR && absZ === curR && curR > 0) continue;
                        setBlock(baseX + x, wy, baseZ + z, leafId, false);
                    }
                }
                if (curR >= 1 && dy === leafStart + 1) {
                    curR--;
                } else if (curR < maxRadius) {
                    curR++;
                }
            }

            for (let y = 0; y < height - 1; y++) {
                setBlock(baseX, baseY + y, baseZ, logId, true);
            }
        },

        // 沼地の木（本家 Java Edition WorldGenSwamp 完全準拠: 高さ 5〜8、下2段=半径3・上2段=半径2・四隅落とし）
        SWAMP_TREE: (lx, ly, lz, setBlock, rnd, getBlock, worldX = 0, worldZ = 0) => {
            const baseX = lx | 0;
            const baseY = ly | 0;
            const baseZ = lz | 0;

            if (!canGrowTreeAt(baseX, baseY, baseZ, getBlock)) return;

            const next = makeCoordRng(worldX, baseY, worldZ, 0x5BA49);
            const height = 5 + (next() % 4);
            if (!hasStructureClearance(baseX, baseY, baseZ, 3, height, getBlock)) return;

            if (getBlock) {
                const below = getBlock(baseX, baseY - 1, baseZ) & 0xFFF;
                if (below === ID_GRASS || below === ID_SNOW) {
                    setBlock(baseX, baseY - 1, baseZ, ID_DIRT, true);
                }
            }

            for (let y = height - 3; y <= height; y++) {
                const dy = y - height;
                const radius = 2 - Math.trunc(dy / 2);

                for (let x = -radius; x <= radius; x++) {
                    const absX = Math.abs(x);
                    for (let z = -radius; z <= radius; z++) {
                        const absZ = Math.abs(z);
                        if (absX === radius && absZ === radius && radius > 0) continue;
                        setBlock(baseX + x, baseY + y, baseZ + z, ID_LEAVES, false);
                    }
                }
            }

            for (let y = 0; y < height; y++) {
                setBlock(baseX, baseY + y, baseZ, ID_LOG, true);
            }

            if (ID_VINE && getBlock) {
                const hangVine = (vx, vy, vz, faceMask) => {
                    const packed = getVineRaw ? getVineRaw(faceMask) : ID_VINE;
                    for (let step = 0; step < 4; step++) {
                        const cy = vy - step;
                        if (cy <= 62 || (getBlock(vx, cy, vz) & 0xFFF) !== ID_SKY) break;
                        setBlock(vx, cy, vz, packed, false);
                    }
                };

                for (let y = height - 3; y <= height; y++) {
                    const dy = y - height;
                    const radius = 2 - Math.trunc(dy / 2);
                    const wy = baseY + y;

                    for (let x = -radius; x <= radius; x++) {
                        for (let z = -radius; z <= radius; z++) {
                            const wx = baseX + x;
                            const wz = baseZ + z;
                            if ((getBlock(wx, wy, wz) & 0xFFF) !== ID_LEAVES) continue;

                            if ((next() & 3) === 0 && (getBlock(wx - 1, wy, wz) & 0xFFF) === ID_SKY) hangVine(wx - 1, wy, wz, 4);
                            if ((next() & 3) === 0 && (getBlock(wx + 1, wy, wz) & 0xFFF) === ID_SKY) hangVine(wx + 1, wy, wz, 8);
                            if ((next() & 3) === 0 && (getBlock(wx, wy, wz - 1) & 0xFFF) === ID_SKY) hangVine(wx, wy, wz - 1, 2);
                            if ((next() & 3) === 0 && (getBlock(wx, wy, wz + 1) & 0xFFF) === ID_SKY) hangVine(wx, wy, wz + 1, 1);
                        }
                    }
                }
            }
        },

        // 巨大赤キノコ（本家 Java Edition WorldGenBigMushroom 準拠: ドーム笠）
        HUGE_RED_MUSHROOM: (lx, ly, lz, setBlock, rnd, getBlock, worldX = 0, worldZ = 0) => {
            if (!ID_MUSHROOM_BLOCK_RED || !ID_MUSHROOM_STEM) return;
            const baseX = lx | 0;
            const baseY = ly | 0;
            const baseZ = lz | 0;

            if (!canGrowTreeAt(baseX, baseY, baseZ, getBlock)) return;

            const next = makeCoordRng(worldX, baseY, worldZ, 0x7ED15);
            const height = 4 + (next() % 3);
            if (!hasStructureClearance(baseX, baseY, baseZ, 2, height, getBlock)) return;

            if (getBlock) {
                const below = getBlock(baseX, baseY - 1, baseZ) & 0xFFF;
                if (below === ID_GRASS || below === ID_SNOW) {
                    setBlock(baseX, baseY - 1, baseZ, ID_DIRT, true);
                }
            }

            for (let y = 0; y < height; y++) {
                setBlock(baseX, baseY + y, baseZ, ID_MUSHROOM_STEM, true);
            }

            for (let y = height - 3; y <= height; y++) {
                const isTop = (y === height);
                const radius = isTop ? 1 : 2;
                for (let x = -radius; x <= radius; x++) {
                    const absX = Math.abs(x);
                    for (let z = -radius; z <= radius; z++) {
                        const absZ = Math.abs(z);
                        if (!isTop) {
                            if (absX === 2 && absZ === 2) continue;
                            if (absX < 2 && absZ < 2) continue;
                        }
                        setBlock(baseX + x, baseY + y, baseZ + z, ID_MUSHROOM_BLOCK_RED, false);
                    }
                }
            }
        },

        // 巨大茶キノコ（本家 Java Edition WorldGenBigMushroom 準拠: 7x7 平笠）
        HUGE_BROWN_MUSHROOM: (lx, ly, lz, setBlock, rnd, getBlock, worldX = 0, worldZ = 0) => {
            if (!ID_MUSHROOM_BLOCK_BROWN || !ID_MUSHROOM_STEM) return;
            const baseX = lx | 0;
            const baseY = ly | 0;
            const baseZ = lz | 0;

            if (!canGrowTreeAt(baseX, baseY, baseZ, getBlock)) return;

            const next = makeCoordRng(worldX, baseY, worldZ, 0xB8007);
            const height = 4 + (next() % 3);
            if (!hasStructureClearance(baseX, baseY, baseZ, 3, height, getBlock)) return;

            if (getBlock) {
                const below = getBlock(baseX, baseY - 1, baseZ) & 0xFFF;
                if (below === ID_GRASS || below === ID_SNOW) {
                    setBlock(baseX, baseY - 1, baseZ, ID_DIRT, true);
                }
            }

            for (let y = 0; y < height; y++) {
                setBlock(baseX, baseY + y, baseZ, ID_MUSHROOM_STEM, true);
            }

            const capY = baseY + height;
            for (let x = -3; x <= 3; x++) {
                const absX = Math.abs(x);
                for (let z = -3; z <= 3; z++) {
                    const absZ = Math.abs(z);
                    if (absX === 3 && absZ === 3) continue;
                    setBlock(baseX + x, capY, baseZ + z, ID_MUSHROOM_BLOCK_BROWN, false);
                }
            }
        },

        GRASS_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
            placePlantPatch(lx, ly, lz, setBlock, getBlock, ID_TALLGRASS, 24, 5, false);
        },

        DOUBLE_GRASS_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
            placeDoublePlantPatch(lx, ly, lz, setBlock, getBlock, ID_DOUBLE_TALLGRASS, 12, 4);
        },

        FERN_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
            placePlantPatch(lx, ly, lz, setBlock, getBlock, ID_FERN || ID_TALLGRASS, 18, 5, false);
        },

        LARGE_FERN_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
            placeDoublePlantPatch(lx, ly, lz, setBlock, getBlock, ID_LARGE_FERN, 8, 4);
        },

        FLOWER_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
            placePlantPatch(lx, ly, lz, setBlock, getBlock, ID_FLOWER, 10, 4, false);
        },

        ROSE_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
            placePlantPatch(lx, ly, lz, setBlock, getBlock, ID_ROSE, 8, 4, false);
        },

        PLAINS_FLOWER_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
            placeFlowerGradientPatch(lx, ly, lz, setBlock, getBlock, PLAINS_FLOWER_POOL, 12, 4);
        },

        FLOWER_FOREST_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
            placeFlowerGradientPatch(lx, ly, lz, setBlock, getBlock, FLOWER_FOREST_POOL, 26, 5);
        },

        SWAMP_ORCHID_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
            placePlantPatch(lx, ly, lz, setBlock, getBlock, ID_FLOWER_BLUE_ORCHID || ID_FLOWER, 10, 4, false);
        },

        DOUBLE_FLOWER_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
            if (DOUBLE_FLOWER_POOL.length === 0) return;
            const pick = DOUBLE_FLOWER_POOL[Math.floor(rnd * DOUBLE_FLOWER_POOL.length) % DOUBLE_FLOWER_POOL.length];
            placeDoublePlantPatch(lx, ly, lz, setBlock, getBlock, pick, 6, 3);
        },

        MUSHROOM_BROWN_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
            placePlantPatch(lx, ly, lz, setBlock, getBlock, ID_MUSHROOM_BROWN, 6, 3, false);
        },

        MUSHROOM_RED_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
            placePlantPatch(lx, ly, lz, setBlock, getBlock, ID_MUSHROOM_RED, 5, 3, false);
        },

        DEADBUSH_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
            placePlantPatch(lx, ly, lz, setBlock, getBlock, ID_DEADBUSH, 5, 4, true);
        },

        CACTUS_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
            if (!ID_CACTUS) return;
            const bx = lx | 0;
            const by = ly | 0;
            const bz = lz | 0;
            const next = makeCoordRng(bx, by, bz, 0xCAC705);
            let placed = 0;

            for (let i = 0; i < 4 && placed < 2; i++) {
                const wx = bx + ((next() % 11) | 0) - 5;
                const wz = bz + ((next() % 11) | 0) - 5;
                const wy = by + ((next() % 5) | 0) - 2;
                if (wy <= 62 || wy >= 251) continue;

                if (getBlock) {
                    if ((getBlock(wx, wy, wz) & 0xFFF) !== ID_SKY) continue;
                    if ((getBlock(wx, wy - 1, wz) & 0xFFF) !== ID_SAND) continue;
                    if (
                        (getBlock(wx + 1, wy, wz) & 0xFFF) !== ID_SKY ||
                        (getBlock(wx - 1, wy, wz) & 0xFFF) !== ID_SKY ||
                        (getBlock(wx, wy, wz + 1) & 0xFFF) !== ID_SKY ||
                        (getBlock(wx, wy, wz - 1) & 0xFFF) !== ID_SKY
                    ) {
                        continue;
                    }
                }

                const h = 1 + (next() % ((next() % 3) + 1));
                let grew = false;
                for (let dy = 0; dy < h; dy++) {
                    const cy = wy + dy;
                    if (getBlock) {
                        if ((getBlock(wx, cy, wz) & 0xFFF) !== ID_SKY) break;
                        if (
                            (getBlock(wx + 1, cy, wz) & 0xFFF) !== ID_SKY ||
                            (getBlock(wx - 1, cy, wz) & 0xFFF) !== ID_SKY ||
                            (getBlock(wx, cy, wz + 1) & 0xFFF) !== ID_SKY ||
                            (getBlock(wx, cy, wz - 1) & 0xFFF) !== ID_SKY
                        ) {
                            break;
                        }
                    }
                    setBlock(wx, cy, wz, ID_CACTUS, false);
                    grew = true;
                }
                if (grew) placed++;
            }
        },

        SUGAR_CANE_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
            if (!ID_SUGAR_CANE || !getBlock) return;
            const bx = lx | 0;
            const by = ly | 0;
            const bz = lz | 0;
            const next = makeCoordRng(bx, by, bz, 0x506A8C);

            for (let i = 0; i < 20; i++) {
                const wx = bx + ((next() % 9) | 0) - 4;
                const wz = bz + ((next() % 9) | 0) - 4;
                const wy = 63;
                const targetY = ((getBlock(wx, wy, wz) & 0xFFF) === ID_SKY) ? wy : (by + ((next() % 3) | 0) - 1);
                if (targetY <= 62 || targetY >= 251) continue;
                if ((getBlock(wx, targetY, wz) & 0xFFF) !== ID_SKY) continue;

                const groundY = targetY - 1;
                const below = getBlock(wx, groundY, wz) & 0xFFF;
                if (below !== ID_GRASS && below !== ID_DIRT && below !== ID_SAND) continue;

                const nearWater = (
                    (getBlock(wx + 1, groundY, wz) & 0xFFF) === ID_WATER ||
                    (getBlock(wx - 1, groundY, wz) & 0xFFF) === ID_WATER ||
                    (getBlock(wx, groundY, wz + 1) & 0xFFF) === ID_WATER ||
                    (getBlock(wx, groundY, wz - 1) & 0xFFF) === ID_WATER
                );
                if (!nearWater) continue;

                const h = 1 + (next() % ((next() % 3) + 1));
                for (let dy = 0; dy < h; dy++) {
                    const cy = targetY + dy;
                    if ((getBlock(wx, cy, wz) & 0xFFF) !== ID_SKY) break;
                    setBlock(wx, cy, wz, ID_SUGAR_CANE, false);
                }
            }
        },

        // ======================================================
        // Java Edition WorldGen* 準拠 厳密パッチ生成関数群 (JavaRandom 駆動)
        // ======================================================

        JAVA_DOUBLE_PLANT_PATCH: (lx, ly, lz, setBlock, rng, getBlock, blockId) => {
            if (!blockId) return false;
            const bx = lx | 0, by = ly | 0, bz = lz | 0;
            if (by <= 59 || by >= 256) {
                rng.skip(384);
                return false;
            }
            const dp = getDoublePlantRaw ? getDoublePlantRaw(blockId) : null;
            const lowerRaw = dp ? dp.lower : blockId;
            const upperRaw = dp ? dp.upper : blockId;
            let placed = false;

            for (let i = 0; i < 64; i++) {
                const wx = bx + rng.nextInt(8) - rng.nextInt(8);
                const wy = by + rng.nextInt(4) - rng.nextInt(4);
                const wz = bz + rng.nextInt(8) - rng.nextInt(8);
                if (wy <= 62 || wy >= 253) continue;

                if (getBlock) {
                    if ((getBlock(wx, wy, wz) & 0xFFF) !== ID_SKY) continue;
                    if ((getBlock(wx, wy + 1, wz) & 0xFFF) !== ID_SKY) continue;
                    const below = getBlock(wx, wy - 1, wz) & 0xFFF;
                    if (below !== ID_GRASS && below !== ID_DIRT) continue;
                }
                setBlock(wx, wy, wz, lowerRaw, false);
                setBlock(wx, wy + 1, wz, upperRaw, false);
                placed = true;
            }
            return placed;
        },

        JAVA_FLOWER_PATCH: (lx, ly, lz, setBlock, rng, getBlock, flowerId) => {
            if (!flowerId) return false;
            const bx = lx | 0, by = ly | 0, bz = lz | 0;
            if (by <= 59 || by >= 257) {
                rng.skip(384);
                return false;
            }
            let placed = false;

            for (let i = 0; i < 64; i++) {
                const wx = bx + rng.nextInt(8) - rng.nextInt(8);
                const wy = by + rng.nextInt(4) - rng.nextInt(4);
                const wz = bz + rng.nextInt(8) - rng.nextInt(8);
                if (wy <= 62 || wy >= 254) continue;

                if (getBlock) {
                    if ((getBlock(wx, wy, wz) & 0xFFF) !== ID_SKY) continue;
                    const below = getBlock(wx, wy - 1, wz) & 0xFFF;
                    if (below !== ID_GRASS && below !== ID_DIRT) continue;
                }
                setBlock(wx, wy, wz, flowerId, false);
                placed = true;
            }
            return placed;
        },

        JAVA_GRASS_PATCH: (lx, ly, lz, setBlock, rng, getBlock, grassId, hintTopY = 0) => {
            if (!grassId) return false;
            const bx = lx | 0, bz = lz | 0;
            let by = ly | 0;
            if (hintTopY > 0 && by > hintTopY) by = hintTopY;

            if (getBlock) {
                while (by > 0) {
                    const cur = getBlock(bx, by, bz) & 0xFFF;
                    if (
                        cur !== ID_SKY &&
                        cur !== ID_LEAVES &&
                        (!ID_LEAVES_BIRCH || cur !== ID_LEAVES_BIRCH) &&
                        (!ID_LEAVES_SPRUCE || cur !== ID_LEAVES_SPRUCE)
                    ) break;
                    by--;
                }
            }
            if (by <= 59 || by >= 257) {
                rng.skip(768);
                return false;
            }

            let placed = false;
            for (let i = 0; i < 128; i++) {
                const wx = bx + rng.nextInt(8) - rng.nextInt(8);
                const wy = by + rng.nextInt(4) - rng.nextInt(4);
                const wz = bz + rng.nextInt(8) - rng.nextInt(8);
                if (wy <= 62 || wy >= 254) continue;

                if (getBlock) {
                    if ((getBlock(wx, wy, wz) & 0xFFF) !== ID_SKY) continue;
                    const below = getBlock(wx, wy - 1, wz) & 0xFFF;
                    if (below !== ID_GRASS && below !== ID_DIRT) continue;
                }
                setBlock(wx, wy, wz, grassId, false);
                placed = true;
            }
            return placed;
        },

        JAVA_DEADBUSH_PATCH: (lx, ly, lz, setBlock, rng, getBlock, hintTopY = 0) => {
            if (!ID_DEADBUSH) return false;
            const bx = lx | 0, bz = lz | 0;
            let by = ly | 0;
            if (hintTopY > 0 && by > hintTopY) by = hintTopY;

            if (getBlock) {
                while (by > 0) {
                    const cur = getBlock(bx, by, bz) & 0xFFF;
                    if (cur !== ID_SKY && cur !== ID_LEAVES && (!ID_LEAVES_BIRCH || cur !== ID_LEAVES_BIRCH)) break;
                    by--;
                }
            }
            if (by <= 59 || by >= 257) {
                rng.skip(24);
                return false;
            }

            let placed = false;
            for (let i = 0; i < 4; i++) {
                const wx = bx + rng.nextInt(8) - rng.nextInt(8);
                const wy = by + rng.nextInt(4) - rng.nextInt(4);
                const wz = bz + rng.nextInt(8) - rng.nextInt(8);
                if (wy <= 62 || wy >= 254) continue;

                if (getBlock) {
                    if ((getBlock(wx, wy, wz) & 0xFFF) !== ID_SKY) continue;
                    const below = getBlock(wx, wy - 1, wz) & 0xFFF;
                    if (below !== ID_SAND && below !== ID_DIRT) continue;
                }
                setBlock(wx, wy, wz, ID_DEADBUSH, false);
                placed = true;
            }
            return placed;
        },

        JAVA_MUSHROOM_PATCH: (lx, ly, lz, setBlock, rng, getBlock, mushroomId, isShadedFn = null) => {
            if (!mushroomId) return false;
            const bx = lx | 0, by = ly | 0, bz = lz | 0;
            let placed = false;

            for (let i = 0; i < 64; i++) {
                const wx = bx + rng.nextInt(8) - rng.nextInt(8);
                const wy = by + rng.nextInt(4) - rng.nextInt(4);
                const wz = bz + rng.nextInt(8) - rng.nextInt(8);
                if (wy <= 1 || wy >= 254) continue;

                if (getBlock) {
                    if ((getBlock(wx, wy, wz) & 0xFFF) !== ID_SKY) continue;
                    const below = getBlock(wx, wy - 1, wz) & 0xFFF;
                    if (below !== ID_GRASS && below !== ID_DIRT && below !== ID_STONE) continue;
                    if (isShadedFn ? !isShadedFn(wx, wy, wz) : !isShadedForMushroom(wx, wy, wz, getBlock)) continue;
                }
                setBlock(wx, wy, wz, mushroomId, false);
                placed = true;
            }
            return placed;
        },

        JAVA_REED_PATCH: (lx, ly, lz, setBlock, rng, getBlock) => {
            if (!ID_SUGAR_CANE || !getBlock) return false;
            const bx = lx | 0, by = ly | 0, bz = lz | 0;
            if (by <= 62 || by >= 251) {
                rng.skip(80);
                return false;
            }
            let placed = false;

            for (let i = 0; i < 20; i++) {
                const wx = bx + rng.nextInt(4) - rng.nextInt(4);
                const wz = bz + rng.nextInt(4) - rng.nextInt(4);
                const wy = by;
                if ((getBlock(wx, wy, wz) & 0xFFF) !== ID_SKY) continue;

                const groundY = wy - 1;
                const below = getBlock(wx, groundY, wz) & 0xFFF;
                if (below !== ID_GRASS && below !== ID_DIRT && below !== ID_SAND) continue;

                const nearWater = (
                    (getBlock(wx + 1, groundY, wz) & 0xFFF) === ID_WATER ||
                    (getBlock(wx - 1, groundY, wz) & 0xFFF) === ID_WATER ||
                    (getBlock(wx, groundY, wz + 1) & 0xFFF) === ID_WATER ||
                    (getBlock(wx, groundY, wz - 1) & 0xFFF) === ID_WATER
                );
                if (!nearWater) continue;

                const h = 2 + rng.nextInt(rng.nextInt(3) + 1);
                for (let dy = 0; dy < h; dy++) {
                    const cy = wy + dy;
                    if ((getBlock(wx, cy, wz) & 0xFFF) !== ID_SKY) break;
                    setBlock(wx, cy, wz, ID_SUGAR_CANE, false);
                    placed = true;
                }
            }
            return placed;
        },

        JAVA_CACTUS_PATCH: (lx, ly, lz, setBlock, rng, getBlock) => {
            if (!ID_CACTUS || !getBlock) return false;
            const bx = lx | 0, by = ly | 0, bz = lz | 0;
            if (by <= 59 || by >= 254) {
                rng.skip(60);
                return false;
            }
            let placed = false;

            for (let i = 0; i < 10; i++) {
                const wx = bx + rng.nextInt(8) - rng.nextInt(8);
                const wy = by + rng.nextInt(4) - rng.nextInt(4);
                const wz = bz + rng.nextInt(8) - rng.nextInt(8);
                if (wy <= 62 || wy >= 251) continue;
                if ((getBlock(wx, wy, wz) & 0xFFF) !== ID_SKY) continue;
                if ((getBlock(wx, wy - 1, wz) & 0xFFF) !== ID_SAND) continue;

                const h = 1 + rng.nextInt(rng.nextInt(3) + 1);
                for (let dy = 0; dy < h; dy++) {
                    const cy = wy + dy;
                    if ((getBlock(wx, cy, wz) & 0xFFF) !== ID_SKY) break;
                    if (
                        (getBlock(wx + 1, cy, wz) & 0xFFF) !== ID_SKY ||
                        (getBlock(wx - 1, cy, wz) & 0xFFF) !== ID_SKY ||
                        (getBlock(wx, cy, wz + 1) & 0xFFF) !== ID_SKY ||
                        (getBlock(wx, cy, wz - 1) & 0xFFF) !== ID_SKY
                    ) {
                        break;
                    }
                    setBlock(wx, cy, wz, ID_CACTUS, false);
                    placed = true;
                }
            }
            return placed;
        },

        JAVA_WATER_DISK: (lx, ly, lz, setBlock, rng, getBlock, diskBlockId, maxRadius, halfHeight, replaceGrass = true) => {
            if (!diskBlockId || !getBlock) return false;
            const bx = lx | 0, by = ly | 0, bz = lz | 0;
            if (by <= 1 || by >= 253) return false;
            if ((getBlock(bx, by, bz) & 0xFFF) !== ID_WATER) return false;

            const radius = rng.nextInt(Math.max(1, maxRadius - 2)) + 2;
            const r2 = radius * radius;
            const minY = Math.max(1, by - halfHeight);
            const maxY = Math.min(254, by + halfHeight);
            let placed = false;

            for (let wx = bx - radius; wx <= bx + radius; wx++) {
                const dx = wx - bx;
                const dx2 = dx * dx;
                for (let wz = bz - radius; wz <= bz + radius; wz++) {
                    const dz = wz - bz;
                    if (dx2 + dz * dz > r2) continue;
                    for (let wy = minY; wy <= maxY; wy++) {
                        const cur = getBlock(wx, wy, wz) & 0xFFF;
                        if (cur === ID_DIRT || (replaceGrass && cur === ID_GRASS)) {
                            setBlock(wx, wy, wz, diskBlockId, true);
                            placed = true;
                        }
                    }
                }
            }
            return placed;
        },

        JAVA_LAKE: (lx, ly, lz, setBlock, rng, getBlock, liquidBlockId, isOpaqueFn) => {
            if (!liquidBlockId || !getBlock) return false;
            let ox = (lx | 0) - 8;
            let oy = ly | 0;
            let oz = (lz | 0) - 8;

            while (oy > 5 && (getBlock(ox + 8, oy, oz + 8) & 0xFFF) === ID_SKY) {
                oy--;
            }
            if (oy <= 4 || oy >= 246) return false;
            oy -= 4;

            _lakeGrid.fill(0);
            const blobCount = rng.nextInt(4) + 4;
            for (let b = 0; b < blobCount; b++) {
                const rx = rng.nextDouble() * 6.0 + 3.0;
                const ry = rng.nextDouble() * 4.0 + 2.0;
                const rz = rng.nextDouble() * 6.0 + 3.0;
                const cx = rng.nextDouble() * (16.0 - rx - 2.0) + 1.0 + rx * 0.5;
                const cy = rng.nextDouble() * (8.0 - ry - 4.0) + 2.0 + ry * 0.5;
                const cz = rng.nextDouble() * (16.0 - rz - 2.0) + 1.0 + rz * 0.5;
                const invRx = 2.0 / rx;
                const invRy = 2.0 / ry;
                const invRz = 2.0 / rz;

                for (let gx = 1; gx < 15; gx++) {
                    const dx = (gx - cx) * invRx;
                    const dx2 = dx * dx;
                    if (dx2 >= 1.0) continue;
                    for (let gz = 1; gz < 15; gz++) {
                        const dz = (gz - cz) * invRz;
                        const dxz2 = dx2 + dz * dz;
                        if (dxz2 >= 1.0) continue;
                        const baseIdx = ((gx << 4) | gz) << 3;
                        for (let gy = 1; gy < 7; gy++) {
                            const dy = (gy - cy) * invRy;
                            if (dxz2 + dy * dy < 1.0) {
                                _lakeGrid[baseIdx | gy] = 1;
                            }
                        }
                    }
                }
            }

            for (let gx = 0; gx < 16; gx++) {
                for (let gz = 0; gz < 16; gz++) {
                    const colIdx = ((gx << 4) | gz) << 3;
                    for (let gy = 0; gy < 8; gy++) {
                        if (_lakeGrid[colIdx | gy] !== 0) continue;
                        const adj = (
                            (gx < 15 && _lakeGrid[colIdx + 128 + gy] !== 0) ||
                            (gx > 0 && _lakeGrid[colIdx - 128 + gy] !== 0) ||
                            (gz < 15 && _lakeGrid[colIdx + 8 + gy] !== 0) ||
                            (gz > 0 && _lakeGrid[colIdx - 8 + gy] !== 0) ||
                            (gy < 7 && _lakeGrid[colIdx | (gy + 1)] !== 0) ||
                            (gy > 0 && _lakeGrid[colIdx | (gy - 1)] !== 0)
                        );
                        if (!adj) continue;

                        const bid = getBlock(ox + gx, oy + gy, oz + gz) & 0xFFF;
                        const isLiq = (bid === ID_WATER || bid === ID_LAVA);
                        if (gy >= 4 && isLiq) return false;
                        if (gy < 4 && bid !== liquidBlockId && (!isOpaqueFn || !isOpaqueFn(bid))) return false;
                    }
                }
            }

            for (let gx = 0; gx < 16; gx++) {
                const wx = ox + gx;
                for (let gz = 0; gz < 16; gz++) {
                    const wz = oz + gz;
                    const colIdx = ((gx << 4) | gz) << 3;
                    for (let gy = 0; gy < 8; gy++) {
                        if (_lakeGrid[colIdx | gy] === 0) continue;
                        setBlock(wx, oy + gy, wz, gy >= 4 ? ID_SKY : liquidBlockId, true);
                    }
                }
            }

            if (oy >= 56) {
                for (let gx = 0; gx < 16; gx++) {
                    const wx = ox + gx;
                    for (let gz = 0; gz < 16; gz++) {
                        const wz = oz + gz;
                        const colIdx = ((gx << 4) | gz) << 3;
                        for (let gy = 4; gy < 8; gy++) {
                            if (_lakeGrid[colIdx | gy] === 0) continue;
                            const belowY = oy + gy - 1;
                            if ((getBlock(wx, belowY, wz) & 0xFFF) === ID_DIRT && (getBlock(wx, belowY + 1, wz) & 0xFFF) === ID_SKY) {
                                setBlock(wx, belowY, wz, ID_GRASS, true);
                            }
                        }
                    }
                }
            }

            if (liquidBlockId === ID_LAVA && ID_STONE) {
                for (let gx = 0; gx < 16; gx++) {
                    const wx = ox + gx;
                    for (let gz = 0; gz < 16; gz++) {
                        const wz = oz + gz;
                        const colIdx = ((gx << 4) | gz) << 3;
                        for (let gy = 0; gy < 8; gy++) {
                            if (_lakeGrid[colIdx | gy] !== 0) continue;
                            const adj = (
                                (gx < 15 && _lakeGrid[colIdx + 128 + gy] !== 0) ||
                                (gx > 0 && _lakeGrid[colIdx - 128 + gy] !== 0) ||
                                (gz < 15 && _lakeGrid[colIdx + 8 + gy] !== 0) ||
                                (gz > 0 && _lakeGrid[colIdx - 8 + gy] !== 0) ||
                                (gy < 7 && _lakeGrid[colIdx | (gy + 1)] !== 0) ||
                                (gy > 0 && _lakeGrid[colIdx | (gy - 1)] !== 0)
                            );
                            if (!adj) continue;
                            if (gy < 4 || rng.nextInt(2) !== 0) {
                                const bid = getBlock(wx, oy + gy, wz) & 0xFFF;
                                if (isOpaqueFn && isOpaqueFn(bid)) {
                                    setBlock(wx, oy + gy, wz, ID_STONE, true);
                                }
                            }
                        }
                    }
                }
            }

            return true;
        },

        JAVA_ORE_VEIN: (lx, ly, lz, setBlock, rng, getBlock, blockId, veinSize, maxTopY = 255) => {
            if (!blockId || !getBlock || veinSize <= 0) return false;
            const bx = lx | 0, by = ly | 0, bz = lz | 0;
            if (by <= 1 || by > maxTopY + 4) return false;

            const angle = rng.nextFloat() * Math.PI;
            const sinA = Math.sin(angle) * veinSize * 0.125;
            const cosA = Math.cos(angle) * veinSize * 0.125;
            const x1 = bx + sinA;
            const x2 = bx - sinA;
            const z1 = bz + cosA;
            const z2 = bz - cosA;
            const y1 = by + rng.nextInt(3) - 2;
            const y2 = by + rng.nextInt(3) - 2;

            const invSize = 1.0 / veinSize;
            let placed = false;

            for (let i = 0; i < veinSize; i++) {
                const t = i * invSize;
                const cx = x1 + (x2 - x1) * t;
                const cy = y1 + (y2 - y1) * t;
                const cz = z1 + (z2 - z1) * t;
                const d9 = rng.nextDouble() * veinSize * 0.0625;
                const hr = ((Math.sin(Math.PI * t) + 1.0) * d9 + 1.0) * 0.5;
                if (hr <= 0.01) continue;

                const minY = Math.max(1, Math.floor(cy - hr));
                if (minY > maxTopY) continue;
                const maxY = Math.min(maxTopY, Math.floor(cy + hr));
                if (minY > maxY) continue;

                const minX = Math.floor(cx - hr);
                const maxX = Math.floor(cx + hr);
                const minZ = Math.floor(cz - hr);
                const maxZ = Math.floor(cz + hr);
                const invHr = 1.0 / hr;

                for (let wx = minX; wx <= maxX; wx++) {
                    const dx = (wx + 0.5 - cx) * invHr;
                    const dx2 = dx * dx;
                    if (dx2 >= 1.0) continue;
                    for (let wy = minY; wy <= maxY; wy++) {
                        const dy = (wy + 0.5 - cy) * invHr;
                        const dxy2 = dx2 + dy * dy;
                        if (dxy2 >= 1.0) continue;
                        for (let wz = minZ; wz <= maxZ; wz++) {
                            const dz = (wz + 0.5 - cz) * invHr;
                            if (dxy2 + dz * dz < 1.0) {
                                if ((getBlock(wx, wy, wz) & 0xFFF) === ID_STONE) {
                                    setBlock(wx, wy, wz, blockId, true);
                                    placed = true;
                                }
                            }
                        }
                    }
                }
            }
            return placed;
        },

        JAVA_SPRING: (lx, ly, lz, setBlock, getBlock, liquidBlockId) => {
            if (!liquidBlockId || !getBlock) return false;
            const bx = lx | 0, by = ly | 0, bz = lz | 0;
            if (by <= 1 || by >= 254) return false;

            if ((getBlock(bx, by + 1, bz) & 0xFFF) !== ID_STONE) return false;
            if ((getBlock(bx, by - 1, bz) & 0xFFF) !== ID_STONE) return false;

            const cur = getBlock(bx, by, bz) & 0xFFF;
            if (cur !== ID_SKY && cur !== ID_STONE) return false;

            let stoneCount = 0;
            let airCount = 0;

            const nPX = getBlock(bx + 1, by, bz) & 0xFFF;
            if (nPX === ID_STONE) stoneCount++; else if (nPX === ID_SKY) airCount++;

            const nNX = getBlock(bx - 1, by, bz) & 0xFFF;
            if (nNX === ID_STONE) stoneCount++; else if (nNX === ID_SKY) airCount++;

            const nPZ = getBlock(bx, by, bz + 1) & 0xFFF;
            if (nPZ === ID_STONE) stoneCount++; else if (nPZ === ID_SKY) airCount++;

            const nNZ = getBlock(bx, by, bz - 1) & 0xFFF;
            if (nNZ === ID_STONE) stoneCount++; else if (nNZ === ID_SKY) airCount++;

            if (stoneCount === 3 && airCount === 1) {
                setBlock(bx, by, bz, liquidBlockId, true);
                return true;
            }
            return false;
        },

        JAVA_DUNGEON: (lx, ly, lz, setBlock, rng, getBlock, isOpaqueFn, callbacks = null) => {
            if (!ID_COBBLE || !getBlock) return false;
            const bx = lx | 0, by = ly | 0, bz = lz | 0;
            if (by <= 6 || by >= 120) return false;

            const rx = rng.nextInt(2) + 2;
            const rz = rng.nextInt(2) + 2;
            const isSolid = (bid) => isOpaqueFn
                ? isOpaqueFn(bid)
                : (bid !== ID_SKY && bid !== ID_WATER && bid !== ID_LAVA);

            let openings = 0;
            for (let dx = -rx - 1; dx <= rx + 1; dx++) {
                for (let dy = -1; dy <= 4; dy++) {
                    for (let dz = -rz - 1; dz <= rz + 1; dz++) {
                        const wx = bx + dx;
                        const wy = by + dy;
                        const wz = bz + dz;
                        const bid = getBlock(wx, wy, wz) & 0xFFF;
                        if (dy === -1 && !isSolid(bid)) return false;
                        if (dy === 4 && !isSolid(bid)) return false;

                        if (
                            (dx === -rx - 1 || dx === rx + 1 || dz === -rz - 1 || dz === rz + 1) &&
                            dy === 0 &&
                            bid === ID_SKY &&
                            (getBlock(wx, wy + 1, wz) & 0xFFF) === ID_SKY
                        ) {
                            openings++;
                        }
                    }
                }
            }

            if (openings < 1 || openings > 5) return false;

            for (let dx = -rx - 1; dx <= rx + 1; dx++) {
                for (let dy = 3; dy >= -1; dy--) {
                    for (let dz = -rz - 1; dz <= rz + 1; dz++) {
                        const wx = bx + dx;
                        const wy = by + dy;
                        const wz = bz + dz;
                        const isInterior = (
                            dx !== -rx - 1 && dy !== -1 && dz !== -rz - 1 &&
                            dx !== rx + 1 && dy !== 4 && dz !== rz + 1
                        );

                        if (isInterior) {
                            if ((getBlock(wx, wy, wz) & 0xFFF) !== ID_CHEST) {
                                setBlock(wx, wy, wz, ID_SKY, true);
                            }
                        } else if (wy > 0 && !isSolid(getBlock(wx, wy - 1, wz) & 0xFFF)) {
                            setBlock(wx, wy, wz, ID_SKY, true);
                        } else if (isSolid(getBlock(wx, wy, wz) & 0xFFF)) {
                            if (dy === -1 && rng.nextInt(4) !== 0 && ID_MOSSY_COBBLE) {
                                setBlock(wx, wy, wz, ID_MOSSY_COBBLE, true);
                            } else {
                                setBlock(wx, wy, wz, ID_COBBLE, true);
                            }
                        }
                    }
                }
            }

            if (ID_CHEST) {
                const makeChestRaw = callbacks && typeof callbacks.makeChestRaw === "function"
                    ? callbacks.makeChestRaw
                    : null;
                const onPlaceChest = callbacks && typeof callbacks.onPlaceChest === "function"
                    ? callbacks.onPlaceChest
                    : null;

                for (let c = 0; c < 2; c++) {
                    for (let tries = 0; tries < 3; tries++) {
                        const cx = bx + rng.nextInt(rx * 2 + 1) - rx;
                        const cz = bz + rng.nextInt(rz * 2 + 1) - rz;
                        if ((getBlock(cx, by, cz) & 0xFFF) !== ID_SKY) continue;

                        let solidAdj = 0;
                        let facing = "south";
                        if (isSolid(getBlock(cx - 1, by, cz) & 0xFFF)) { solidAdj++; facing = "east"; }
                        if (isSolid(getBlock(cx + 1, by, cz) & 0xFFF)) { solidAdj++; facing = "west"; }
                        if (isSolid(getBlock(cx, by, cz - 1) & 0xFFF)) { solidAdj++; facing = "south"; }
                        if (isSolid(getBlock(cx, by, cz + 1) & 0xFFF)) { solidAdj++; facing = "north"; }

                        if (solidAdj === 1) {
                            const chestRaw = makeChestRaw ? makeChestRaw(facing) : ID_CHEST;
                            setBlock(cx, by, cz, chestRaw, true);
                            if (onPlaceChest) onPlaceChest(cx, by, cz, rng);
                            break;
                        }
                    }
                }
            }

            if (ID_SPAWNER) {
                setBlock(bx, by, bz, ID_SPAWNER, true);
                if (callbacks && typeof callbacks.onPlaceSpawner === "function") {
                    callbacks.onPlaceSpawner(bx, by, bz, rng);
                }
            }

            return true;
        },

        // 単体配置（後方互換維持）
        GRASS: (lx, ly, lz, setBlock, rnd, getBlock) => {
            const bx = lx | 0, by = ly | 0, bz = lz | 0;
            if (getBlock) {
                if ((getBlock(bx, by, bz) & 0xFFF) !== ID_SKY) return;
                const below = getBlock(bx, by - 1, bz) & 0xFFF;
                if (below !== ID_GRASS && below !== ID_DIRT) return;
            }
            setBlock(bx, by, bz, ID_TALLGRASS, false);
        },

        FLOWER: (lx, ly, lz, setBlock, rnd, getBlock) => {
            const bx = lx | 0, by = ly | 0, bz = lz | 0;
            if (getBlock) {
                if ((getBlock(bx, by, bz) & 0xFFF) !== ID_SKY) return;
                const below = getBlock(bx, by - 1, bz) & 0xFFF;
                if (below !== ID_GRASS && below !== ID_DIRT) return;
            }
            setBlock(bx, by, bz, ID_FLOWER, false);
        },

        FLOWER_ROSE: (lx, ly, lz, setBlock, rnd, getBlock) => {
            const bx = lx | 0, by = ly | 0, bz = lz | 0;
            if (getBlock) {
                if ((getBlock(bx, by, bz) & 0xFFF) !== ID_SKY) return;
                const below = getBlock(bx, by - 1, bz) & 0xFFF;
                if (below !== ID_GRASS && below !== ID_DIRT) return;
            }
            setBlock(bx, by, bz, ID_ROSE, false);
        },

        MUSHROOM_RED: (lx, ly, lz, setBlock, rnd, getBlock) => {
            const bx = lx | 0, by = ly | 0, bz = lz | 0;
            if (getBlock) {
                if ((getBlock(bx, by, bz) & 0xFFF) !== ID_SKY) return;
                const below = getBlock(bx, by - 1, bz) & 0xFFF;
                if (below !== ID_GRASS && below !== ID_DIRT && below !== ID_STONE) return;
            }
            setBlock(bx, by, bz, ID_MUSHROOM_RED, false);
        },

        MUSHROOM_BROWN: (lx, ly, lz, setBlock, rnd, getBlock) => {
            const bx = lx | 0, by = ly | 0, bz = lz | 0;
            if (getBlock) {
                if ((getBlock(bx, by, bz) & 0xFFF) !== ID_SKY) return;
                const below = getBlock(bx, by - 1, bz) & 0xFFF;
                if (below !== ID_GRASS && below !== ID_DIRT && below !== ID_STONE) return;
            }
            setBlock(bx, by, bz, ID_MUSHROOM_BROWN, false);
        },

        DEADBUSH: (lx, ly, lz, setBlock, rnd, getBlock) => {
            const bx = lx | 0, by = ly | 0, bz = lz | 0;
            if (getBlock) {
                if ((getBlock(bx, by, bz) & 0xFFF) !== ID_SKY) return;
                const below = getBlock(bx, by - 1, bz) & 0xFFF;
                if (below !== ID_SAND && below !== ID_DIRT && below !== ID_SNOW) return;
            }
            setBlock(bx, by, bz, ID_DEADBUSH, false);
        }
    };

    return {
        Features,
        pickJavaFlower
    };
}