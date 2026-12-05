import { BLOCK_TYPES } from './blocks.js';
import { packRawBlock, setBlockStateProp } from './blockstate.js';

const ID_SKY = BLOCK_TYPES.SKY;
const ID_GRASS = BLOCK_TYPES.GRASS;
const ID_DIRT = BLOCK_TYPES.DIRT;
const ID_SAND = BLOCK_TYPES.SAND;
const ID_STONE = BLOCK_TYPES.STONE;
const ID_SNOW = BLOCK_TYPES.SNOW;
const ID_WATER = BLOCK_TYPES.WATER;
const ID_LEAVES = BLOCK_TYPES.LEAVES_OAK;
const ID_LOG = BLOCK_TYPES.LOG_OAK;
const ID_LEAVES_BIRCH = BLOCK_TYPES.LEAVES_BIRCH;
const ID_LOG_BIRCH = BLOCK_TYPES.LOG_BIRCH;
const ID_MUSHROOM_BLOCK_RED = BLOCK_TYPES.MUSHROOM_BLOCK_RED;
const ID_MUSHROOM_BLOCK_BROWN = BLOCK_TYPES.MUSHROOM_BLOCK_BROWN;
const ID_MUSHROOM_STEM = BLOCK_TYPES.MUSHROOM_STEM;
const ID_TALLGRASS = BLOCK_TYPES.TALLGRASS;
const ID_FERN = BLOCK_TYPES.FERN;
const ID_FLOWER = BLOCK_TYPES.FLOWER;
const ID_ROSE = BLOCK_TYPES.FLOWER_ROSE;
const ID_FLOWER_BLUE_ORCHID = BLOCK_TYPES.FLOWER_BLUE_ORCHID;
const ID_FLOWER_ALLIUM = BLOCK_TYPES.FLOWER_ALLIUM;
const ID_FLOWER_HOUSTONIA = BLOCK_TYPES.FLOWER_HOUSTONIA;
const ID_FLOWER_TULIP_RED = BLOCK_TYPES.FLOWER_TULIP_RED;
const ID_FLOWER_TULIP_ORANGE = BLOCK_TYPES.FLOWER_TULIP_ORANGE;
const ID_FLOWER_TULIP_WHITE = BLOCK_TYPES.FLOWER_TULIP_WHITE;
const ID_FLOWER_TULIP_PINK = BLOCK_TYPES.FLOWER_TULIP_PINK;
const ID_FLOWER_OXEYE_DAISY = BLOCK_TYPES.FLOWER_OXEYE_DAISY;
const ID_DOUBLE_TALLGRASS = BLOCK_TYPES.DOUBLE_TALLGRASS;
const ID_LARGE_FERN = BLOCK_TYPES.LARGE_FERN;
const ID_ROSE_BUSH = BLOCK_TYPES.ROSE_BUSH;
const ID_PEONY = BLOCK_TYPES.PEONY;
const ID_MUSHROOM_RED = BLOCK_TYPES.MUSHROOM_RED;
const ID_MUSHROOM_BROWN = BLOCK_TYPES.MUSHROOM_BROWN;
const ID_DEADBUSH = BLOCK_TYPES.DEADBUSH;
const ID_CACTUS = BLOCK_TYPES.CACTUS;
const ID_SUGAR_CANE = BLOCK_TYPES.SUGAR_CANE;
const ID_VINE = BLOCK_TYPES.VINE;
const ID_FARMLAND = BLOCK_TYPES.FARMLAND;
const ID_SAPLING_OAK = BLOCK_TYPES.SAPLING_OAK;
const ID_SAPLING_BIRCH = BLOCK_TYPES.SAPLING_BIRCH;

const PLAINS_FLOWER_POOL = [
    ID_FLOWER, ID_ROSE, ID_FLOWER_HOUSTONIA, ID_FLOWER_OXEYE_DAISY,
    ID_FLOWER_TULIP_RED, ID_FLOWER_TULIP_ORANGE, ID_FLOWER_TULIP_WHITE, ID_FLOWER_TULIP_PINK
].filter(Boolean);

const FLOWER_FOREST_POOL = [
    ID_FLOWER, ID_ROSE, ID_FLOWER_ALLIUM, ID_FLOWER_HOUSTONIA,
    ID_FLOWER_TULIP_RED, ID_FLOWER_TULIP_ORANGE, ID_FLOWER_TULIP_WHITE, ID_FLOWER_TULIP_PINK,
    ID_FLOWER_OXEYE_DAISY
].filter(Boolean);

const DOUBLE_FLOWER_POOL = [ID_ROSE_BUSH, ID_PEONY].filter(Boolean);

function isPassableForSapling(id) {
    return (
        id === ID_SKY ||
        id === ID_LEAVES ||
        (ID_LEAVES_BIRCH && id === ID_LEAVES_BIRCH) ||
        (ID_SAPLING_OAK && id === ID_SAPLING_OAK) ||
        (ID_SAPLING_BIRCH && id === ID_SAPLING_BIRCH) ||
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

/**
 * 苗木成長用の 3D クリアランス判定（未ロード・天井塞ぎ・壁めり込みを防止しつつ、隣の木の葉は許容）
 */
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

function isStructureBlock(id) {
    return (
        id === ID_LOG ||
        id === ID_LEAVES ||
        (ID_LOG_BIRCH && id === ID_LOG_BIRCH) ||
        (ID_LEAVES_BIRCH && id === ID_LEAVES_BIRCH) ||
        id === ID_MUSHROOM_STEM ||
        id === ID_MUSHROOM_BLOCK_RED ||
        id === ID_MUSHROOM_BLOCK_BROWN
    );
}

/**
 * 樹冠・巨大キノコ笠の 3D 空間に既存の別構造物（木・巨大キノコ）が無いか事前確認
 */
function hasStructureClearance(baseX, baseY, baseZ, radius, height, getBlock) {
    if (!getBlock) return true;
    const minY = baseY + 1;
    const maxY = Math.min(254, baseY + height + 1);
    for (let y = minY; y <= maxY; y++) {
        // 下段は幹周囲のみ、上段（樹冠・笠の高さ）は半径いっぱいを確認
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

/**
 * 本家 Beta 1.8 WorldGenTallGrass / WorldGenFlowers 準拠の群生パッチ生成ヘルパー
 */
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
    const lowerRaw = packRawBlock(blockId, setBlockStateProp(blockId, 0, "half", "lower"));
    const upperRaw = packRawBlock(blockId, setBlockStateProp(blockId, 0, "half", "upper"));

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

/**
 * Java Edition Flower Forest / Plains 準拠の空間グラデーション花畑パッチ
 * 座標ベースの緩やかな波で同種の花が自然な群落を作りつつ多品種へ移り変わる
 */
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

export const Features = {
    // 🌳 通常オークの木（本家 Beta 1.8 WorldGenTrees 準拠: 高さ 4〜6・ワールド生成＆苗木成長共通）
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

        const leafOverwrite = !fromSapling;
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
                    setBlock(baseX + x, baseY + y, baseZ + z, ID_LEAVES, leafOverwrite);
                }
            }
        }

        for (let y = 0; y < height; y++) {
            setBlock(baseX, baseY + y, baseZ, ID_LOG, true);
        }
        return true;
    },

    // 🌳 白樺の木（本家 Java Edition WorldGenForest 準拠: 高さ 5〜7・ワールド生成＆苗木成長共通）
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

    // 🌲 タイガ針葉樹（本家 Beta 1.8 WorldGenTaiga2 準拠: 高さ 6〜9、段々円錐の葉冠）
    TAIGA_TREE: (lx, ly, lz, setBlock, rnd, getBlock, worldX = 0, worldZ = 0) => {
        const baseX = lx | 0;
        const baseY = ly | 0;
        const baseZ = lz | 0;

        if (!canGrowTreeAt(baseX, baseY, baseZ, getBlock)) return;

        const next = makeCoordRng(worldX, baseY, worldZ, 0x7A16A);
        const height = 6 + (next() % 4);          // 6..9
        const trunkTopLeafGap = 1 + (next() % 2); // 下部の枝無し高さ
        const maxLeafRadius = 2 + (next() % 2);   // 2..3

        if (getBlock) {
            const below = getBlock(baseX, baseY - 1, baseZ) & 0xFFF;
            if (below === ID_GRASS || below === ID_SNOW) {
                setBlock(baseX, baseY - 1, baseZ, ID_DIRT, true);
            }
        }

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
                    setBlock(baseX + x, y, baseZ + z, ID_LEAVES, true);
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
            setBlock(baseX, baseY + y, baseZ, ID_LOG, true);
        }
    },

    // 🌳 沼地の木（本家 Java Edition WorldGenSwamp 完全準拠: 高さ 5〜8、下2段=半径3・上2段=半径2・四隅落とし）
    SWAMP_TREE: (lx, ly, lz, setBlock, rnd, getBlock, worldX = 0, worldZ = 0) => {
        const baseX = lx | 0;
        const baseY = ly | 0;
        const baseZ = lz | 0;

        if (!canGrowTreeAt(baseX, baseY, baseZ, getBlock)) return;

        const next = makeCoordRng(worldX, baseY, worldZ, 0x5BA49);
        const height = 5 + (next() % 4); // 5..8 (Java: 5 + rand.nextInt(4))
        if (!hasStructureClearance(baseX, baseY, baseZ, 3, height, getBlock)) return;

        if (getBlock) {
            const below = getBlock(baseX, baseY - 1, baseZ) & 0xFFF;
            if (below === ID_GRASS || below === ID_SNOW) {
                setBlock(baseX, baseY - 1, baseZ, ID_DIRT, true);
            }
        }

        for (let y = height - 3; y <= height; y++) {
            const dy = y - height; // -3, -2, -1, 0
            // Java のゼロ方向整数除算と完全一致: dy=-3,-2 -> radius=3 / dy=-1,0 -> radius=2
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

        // Java Edition WorldGenSwamp 準拠: 葉の外周からツタを最大4ブロック垂らす
        if (ID_VINE && getBlock) {
            const hangVine = (vx, vy, vz, faceMask) => {
                const packed = packRawBlock(ID_VINE, faceMask);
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

                        if ((next() & 3) === 0 && (getBlock(wx - 1, wy, wz) & 0xFFF) === ID_SKY) hangVine(wx - 1, wy, wz, 4); // east(+X)葉へ付着
                        if ((next() & 3) === 0 && (getBlock(wx + 1, wy, wz) & 0xFFF) === ID_SKY) hangVine(wx + 1, wy, wz, 8); // west(-X)葉へ付着
                        if ((next() & 3) === 0 && (getBlock(wx, wy, wz - 1) & 0xFFF) === ID_SKY) hangVine(wx, wy, wz - 1, 2); // south(+Z)葉へ付着
                        if ((next() & 3) === 0 && (getBlock(wx, wy, wz + 1) & 0xFFF) === ID_SKY) hangVine(wx, wy, wz + 1, 1); // north(-Z)葉へ付着
                    }
                }
            }
        }
    },

    // 🍄 巨大赤キノコ（本家 Java Edition WorldGenBigMushroom 準拠: ドーム笠）
    HUGE_RED_MUSHROOM: (lx, ly, lz, setBlock, rnd, getBlock, worldX = 0, worldZ = 0) => {
        if (!ID_MUSHROOM_BLOCK_RED || !ID_MUSHROOM_STEM) return;
        const baseX = lx | 0;
        const baseY = ly | 0;
        const baseZ = lz | 0;

        if (!canGrowTreeAt(baseX, baseY, baseZ, getBlock)) return;

        const next = makeCoordRng(worldX, baseY, worldZ, 0x7ED15);
        const height = 4 + (next() % 3); // 4..6
        if (!hasStructureClearance(baseX, baseY, baseZ, 3, height, getBlock)) return;

        if (getBlock) {
            const below = getBlock(baseX, baseY - 1, baseZ) & 0xFFF;
            if (below === ID_GRASS || below === ID_SNOW) {
                setBlock(baseX, baseY - 1, baseZ, ID_DIRT, true);
            }
        }

        // 柄（幹）
        for (let y = 0; y < height; y++) {
            setBlock(baseX, baseY + y, baseZ, ID_MUSHROOM_STEM, true);
        }

        // ドーム状の赤キノコ笠（天面 3x3 ＋ 下3段は半径2の丸め外周）
        for (let y = height - 3; y <= height; y++) {
            const isTop = (y === height);
            const radius = isTop ? 1 : 2;
            for (let x = -radius; x <= radius; x++) {
                const absX = Math.abs(x);
                for (let z = -radius; z <= radius; z++) {
                    const absZ = Math.abs(z);
                    if (!isTop) {
                        // 四隅を欠き、内側を空洞にしたドーム外壁
                        if (absX === 2 && absZ === 2) continue;
                        if (absX < 2 && absZ < 2) continue;
                    }
                    setBlock(baseX + x, baseY + y, baseZ + z, ID_MUSHROOM_BLOCK_RED, false);
                }
            }
        }
    },

    // 🍄 巨大茶キノコ（本家 Java Edition WorldGenBigMushroom 準拠: 7x7 平笠）
    HUGE_BROWN_MUSHROOM: (lx, ly, lz, setBlock, rnd, getBlock, worldX = 0, worldZ = 0) => {
        if (!ID_MUSHROOM_BLOCK_BROWN || !ID_MUSHROOM_STEM) return;
        const baseX = lx | 0;
        const baseY = ly | 0;
        const baseZ = lz | 0;

        if (!canGrowTreeAt(baseX, baseY, baseZ, getBlock)) return;

        const next = makeCoordRng(worldX, baseY, worldZ, 0xB8007);
        const height = 4 + (next() % 3); // 4..6
        if (!hasStructureClearance(baseX, baseY, baseZ, 3, height, getBlock)) return;

        if (getBlock) {
            const below = getBlock(baseX, baseY - 1, baseZ) & 0xFFF;
            if (below === ID_GRASS || below === ID_SNOW) {
                setBlock(baseX, baseY - 1, baseZ, ID_DIRT, true);
            }
        }

        // 柄（幹）
        for (let y = 0; y < height; y++) {
            setBlock(baseX, baseY + y, baseZ, ID_MUSHROOM_STEM, true);
        }

        // 最上段に半径3（7x7・四隅欠き）の平たい茶キノコ笠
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

    // 🌿 草の群生パッチ（Beta 1.8 WorldGenTallGrass 準拠）
    GRASS_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
        placePlantPatch(lx, ly, lz, setBlock, getBlock, ID_TALLGRASS, 24, 5, false);
    },

    // 🌾 2マス高さの背の高い草パッチ
    DOUBLE_GRASS_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
        placeDoublePlantPatch(lx, ly, lz, setBlock, getBlock, ID_DOUBLE_TALLGRASS, 12, 4);
    },

    // 🌿 シダパッチ（タイガ用）
    FERN_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
        placePlantPatch(lx, ly, lz, setBlock, getBlock, ID_FERN || ID_TALLGRASS, 18, 5, false);
    },

    // 🌿 2マス高さの大きなシダパッチ（タイガ用）
    LARGE_FERN_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
        placeDoublePlantPatch(lx, ly, lz, setBlock, getBlock, ID_LARGE_FERN, 8, 4);
    },

    // 🌼 タンポポ群生パッチ（Beta 1.8 WorldGenFlowers 準拠）
    FLOWER_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
        placePlantPatch(lx, ly, lz, setBlock, getBlock, ID_FLOWER, 10, 4, false);
    },

    // 🌹 バラ群生パッチ
    ROSE_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
        placePlantPatch(lx, ly, lz, setBlock, getBlock, ID_ROSE, 8, 4, false);
    },

    // 🌷 平原向け多品種花パッチ（チューリップ4色・フランスギク・ヒナソウ・タンポポ・ポピー）
    PLAINS_FLOWER_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
        placeFlowerGradientPatch(lx, ly, lz, setBlock, getBlock, PLAINS_FLOWER_POOL, 12, 4);
    },

    // 💐 花の森バイオーム向け高密度グラデーション花畑パッチ
    FLOWER_FOREST_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
        placeFlowerGradientPatch(lx, ly, lz, setBlock, getBlock, FLOWER_FOREST_POOL, 26, 5);
    },

    // 🪻 沼地専用 ヒスイランパッチ
    SWAMP_ORCHID_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
        placePlantPatch(lx, ly, lz, setBlock, getBlock, ID_FLOWER_BLUE_ORCHID || ID_FLOWER, 10, 4, false);
    },

    // 🌺 2マス高さの花パッチ（バラの低木 / ボタン / ライラック）
    DOUBLE_FLOWER_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
        if (DOUBLE_FLOWER_POOL.length === 0) return;
        const pick = DOUBLE_FLOWER_POOL[Math.floor(rnd * DOUBLE_FLOWER_POOL.length) % DOUBLE_FLOWER_POOL.length];
        placeDoublePlantPatch(lx, ly, lz, setBlock, getBlock, pick, 6, 3);
    },

    // 🍄 キノコ群生パッチ（沼地・森林用）
    MUSHROOM_BROWN_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
        placePlantPatch(lx, ly, lz, setBlock, getBlock, ID_MUSHROOM_BROWN, 6, 3, false);
    },

    MUSHROOM_RED_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
        placePlantPatch(lx, ly, lz, setBlock, getBlock, ID_MUSHROOM_RED, 5, 3, false);
    },

    // 🥀 枯れ木パッチ（砂漠・沼地用）
    DEADBUSH_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
        placePlantPatch(lx, ly, lz, setBlock, getBlock, ID_DEADBUSH, 5, 4, true);
    },

    // 🌵 サボテン群生パッチ（砂漠用: Beta 1.8 実密度準拠・最大2本・高さ 1〜3 ブロック）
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

            // Beta 1.8 準拠の重み付き高さ（1〜3ブロック）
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

    // 🎋 サトウキビ群生パッチ（Java Edition WorldGenReed 準拠: 水辺の草/土/砂に高さ 1〜3 ブロック）
    SUGAR_CANE_PATCH: (lx, ly, lz, setBlock, rnd, getBlock) => {
        if (!ID_SUGAR_CANE || !getBlock) return;
        const bx = lx | 0;
        const by = ly | 0;
        const bz = lz | 0;
        const next = makeCoordRng(bx, by, bz, 0x506A8C);

        for (let i = 0; i < 20; i++) {
            const wx = bx + ((next() % 9) | 0) - 4;
            const wz = bz + ((next() % 9) | 0) - 4;
            const wy = 63; // 海面(Y=62)直上の水辺を優先チェック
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

            const h = 1 + (next() % ((next() % 3) + 1)); // Java Edition 準拠の重み付き高さ 1..3
            for (let dy = 0; dy < h; dy++) {
                const cy = targetY + dy;
                if ((getBlock(wx, cy, wz) & 0xFFF) !== ID_SKY) break;
                setBlock(wx, cy, wz, ID_SUGAR_CANE, false);
            }
        }
    },

    // --- 単体配置（後方互換維持） ---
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