"use strict";
import {
    getBlockStateProp,
    setBlockStateProp,
    hasBlockStateProp,
    getRawBlockId,
    getRawLocalState,
    packRawBlock
} from '../../blockstate.js';
import { BLOCK_TYPES, getBlockConfiguration } from '../registry.js';
import { cloneEnchantments } from '../../world/enchantment_engine.js';

export const WORLD_HEIGHT = 256;

// 16色共通テーブル: [dyeColor, KEY_PREFIX, name_prefix, block_tex_color, dye_item_file]
export const COLOR_SPECS_16 = Object.freeze([
    Object.freeze([0, "WHITE", "white", "white", "dye_powder_white_new.png"]),
    Object.freeze([1, "ORANGE", "orange", "orange", "dye_powder_orange.png"]),
    Object.freeze([2, "MAGENTA", "magenta", "magenta", "dye_powder_magenta.png"]),
    Object.freeze([3, "LIGHT_BLUE", "light_blue", "light_blue", "dye_powder_light_blue.png"]),
    Object.freeze([4, "YELLOW", "yellow", "yellow", "dye_powder_yellow.png"]),
    Object.freeze([5, "LIME", "lime", "lime", "dye_powder_lime.png"]),
    Object.freeze([6, "PINK", "pink", "pink", "dye_powder_pink.png"]),
    Object.freeze([7, "GRAY", "gray", "gray", "dye_powder_gray.png"]),
    Object.freeze([8, "LIGHT_GRAY", "light_gray", "silver", "dye_powder_silver.png"]),
    Object.freeze([9, "CYAN", "cyan", "cyan", "dye_powder_cyan.png"]),
    Object.freeze([10, "PURPLE", "purple", "purple", "dye_powder_purple.png"]),
    Object.freeze([11, "BLUE", "blue", "blue", "dye_powder_blue_new.png"]),
    Object.freeze([12, "BROWN", "brown", "brown", "dye_powder_brown_new.png"]),
    Object.freeze([13, "GREEN", "green", "green", "dye_powder_green.png"]),
    Object.freeze([14, "RED", "red", "red", "dye_powder_red.png"]),
    Object.freeze([15, "BLACK", "black", "black", "dye_powder_black_new.png"])
]);

// 水平4方向テーブル（north, east, south, west 順）
export const FACING_4 = Object.freeze(['north', 'east', 'south', 'west']);
export const DIR4_DX = Object.freeze([0, 1, 0, -1]);
export const DIR4_DZ = Object.freeze([-1, 0, 1, 0]);

// チェスト・かまど向き配列 (placementRule="facing_horizontal" のビット順) とラージチェスト左右オフセット
export const CHEST_FACING_VALUES = Object.freeze(['west', 'south', 'east', 'north']);
const _CHEST_SIDE_OFFSETS = Object.freeze({
    west: Object.freeze({ ldx: 0, ldz: -1, rdx: 0, rdz: 1 }),
    south: Object.freeze({ ldx: -1, ldz: 0, rdx: 1, rdz: 0 }),
    east: Object.freeze({ ldx: 0, ldz: 1, rdx: 0, rdz: -1 }),
    north: Object.freeze({ ldx: 1, ldz: 0, rdx: -1, rdz: 0 })
});

export function getChestSideOffsets(facing) {
    return _CHEST_SIDE_OFFSETS[facing] || null;
}

/**
 * 視線ベクトルから水平4方向インデックス (0:north, 1:east, 2:south, 3:west) を算出
 */
export function getHorizontalFacingIdx(camDir) {
    if (Math.abs(camDir.x) > Math.abs(camDir.z)) {
        return camDir.x > 0 ? 1 : 3;
    }
    return camDir.z > 0 ? 2 : 0;
}

/**
 * 階段・トラップドア共通: クリック面と交点から上付き(top)配置か判定
 */
export function isUpperHalfClick(rawNormal, intersectPoint) {
    if (rawNormal.y < -0.5) return true;
    if (Math.abs(rawNormal.y) < 0.5) {
        let fracY = intersectPoint.y - Math.floor(intersectPoint.y);
        if (fracY < 0) fracY += 1;
        return fracY > 0.49999;
    }
    return false;
}

/**
 * ドア上半分・ベッド頭側・2マス植物の上半分が占有可能な置換対象ブロックか判定
 */
export function isReplaceableBlock(blockId) {
    if (blockId === BLOCK_TYPES.SKY) return true;
    const cfg = getBlockConfiguration(blockId);
    return !!(cfg && (cfg.overwrite === true || cfg.geometryType === "water"));
}

/**
 * 指定 16bit raw ブロックが「不透明フルキューブ」または「ダブルスラブ」か判定する共通ヘルパー
 * （チェスト上面遮蔽・窒息・フェンス接続・カメラ埋没等で共用）
 */
export function isOpaqueFullBlockRaw(raw) {
    if (raw <= 0) return false;
    const id = getRawBlockId(raw);
    const cfg = getBlockConfiguration(id);
    if (!cfg) return false;
    if (cfg.isOpaqueCube === true) return true;
    return !!(
        cfg.isSlab === true &&
        hasBlockStateProp(id, "type") &&
        getBlockStateProp(id, getRawLocalState(raw), "type") === "double"
    );
}

/**
 * 植物・苗木・二段植物が育つ土壌ブロック（草・土・耕地）か判定
 */
export function isSoilBlock(blockId) {
    return (
        blockId === BLOCK_TYPES.GRASS ||
        blockId === BLOCK_TYPES.DIRT ||
        (BLOCK_TYPES.FARMLAND && blockId === BLOCK_TYPES.FARMLAND)
    );
}

/**
 * 座標の実効最大光量 max(max(0, skyLight - skyDarken), blockLight) を返す（未ロード時は -1）
 */
export function getMaxLight(getLightLevel, x, y, z, skyDarken = 0) {
    const light = getLightLevel(x, y, z);
    if (light < 0) return -1;
    let sky = ((light >> 4) & 15) - (skyDarken | 0);
    if (sky < 0) sky = 0;
    const blk = light & 15;
    return sky > blk ? sky : blk;
}

/**
 * 指定座標のブロックが同一ブロックIDかつ指定プロパティ値に一致するか判定
 */
export function matchesPartnerState(wx, wy, wz, blockId, propName, expectedVal, getBlockIdFn, getRawFn) {
    if (typeof getRawFn === "function") {
        const raw = getRawFn(wx, wy, wz);
        if (raw <= 0 || getRawBlockId(raw) !== blockId) return false;
        return getBlockStateProp(blockId, getRawLocalState(raw), propName) === expectedVal;
    }
    return getBlockIdFn(wx, wy, wz) === blockId;
}

/**
 * BlockEntity コンテナを開くだけの共通 onInteract ハンドラ
 */
export function openBlockContainer({ blockEntity, openContainer }) {
    if (blockEntity && typeof openContainer === "function") {
        openContainer(blockEntity);
    }
    return "consumed";
}

/**
 * トラップドア・フェンスゲート共通: レッドストーン信号変化で powered & open を同期
 */
export function syncRedstoneOpenable({ x, y, z, id, meta, power, setBlock }) {
    const isPowered = power > 0;
    if (isPowered === getBlockStateProp(id, meta, "powered")) return;
    let nextMeta = setBlockStateProp(id, meta, "powered", isPowered);
    if (getBlockStateProp(id, nextMeta, "open") !== isPowered) {
        nextMeta = setBlockStateProp(id, nextMeta, "open", isPowered);
    }
    setBlock(x, y, z, packRawBlock(id, nextMeta));
}

/**
 * ドア・2段植物共通: 下半分(lower)設置時に上半分(upper)を静かに配置
 */
export function placeVerticalPairUpper({ x, y, z, blockId, state, setBlock }) {
    if (y + 1 >= WORLD_HEIGHT || getBlockStateProp(blockId, state, "half") !== "lower") return;
    setBlock(x, y + 1, z, packRawBlock(blockId, setBlockStateProp(blockId, state, "half", "upper")), {
        notifyNC: false,
        notifyRedstone: false
    });
}

/**
 * ドア・2段植物共通: 片方破壊時にもう片方を消去して二重ドロップを防止
 */
export function destroyVerticalPair({ x, y, z, blockId, state, getRaw, setBlock }) {
    const isLower = getBlockStateProp(blockId, state, "half") === "lower";
    const otherY = isLower ? (y + 1) : (y - 1);
    if (otherY < 0 || otherY >= WORLD_HEIGHT) return;
    const otherRaw = getRaw(x, otherY, z);
    if (otherRaw > 0 && getRawBlockId(otherRaw) === blockId) {
        const expectedHalf = isLower ? "upper" : "lower";
        if (getBlockStateProp(blockId, getRawLocalState(otherRaw), "half") === expectedHalf) {
            setBlock(x, otherY, z, BLOCK_TYPES.SKY);
        }
    }
}

/**
 * 2D アイテム専用定義共通ヘルパー（tools.js / agriculture.js 共通）
 */
export function simpleItem(name, creativeTab, itemIcon, extra = null) {
    return {
        name,
        creativeTab,
        isItemOnly: true,
        maxStackSize: 64,
        geometryType: "none",
        collision: false,
        transparent: true,
        previewType: "2D",
        itemIcon,
        textures: {},
        ...extra
    };
}

/**
 * ドア・2段植物共通: 上下2マス構造の生存・設置可能判定
 */
export function canSurviveVerticalPair(cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn, checkGroundFn) {
    if (getBlockStateProp(cfg.id, meta, "half") === "upper") {
        return wy > 0 && matchesPartnerState(wx, wy - 1, wz, cfg.id, "half", "lower", getBlockIdFn, getRawFn);
    }
    if (wy <= 0 || wy >= WORLD_HEIGHT - 1 || !checkGroundFn(wx, wy - 1, wz, getBlockIdFn, getRawFn)) {
        return false;
    }
    if (getBlockIdFn(wx, wy, wz) === cfg.id) {
        return matchesPartnerState(wx, wy + 1, wz, cfg.id, "half", "upper", getBlockIdFn, getRawFn);
    }
    const aboveId = getBlockIdFn(wx, wy + 1, wz);
    return aboveId === cfg.id || isReplaceableBlock(aboveId);
}

/**
 * サボテン・サトウキビ共通: Java Edition 準拠の age(0..15) カウント＋最大高さ3マスの垂直自然成長処理
 */
export function tryGrowVerticalPlant(x, y, z, blockId, state, getBlockId, setBlock, setWorldBlock, chunkHeight, canGrowAtFn = null) {
    const ny = y + 1;
    if (ny >= chunkHeight || getBlockId(x, ny, z) !== BLOCK_TYPES.SKY) return;
    let height = 1;
    while (height < 3 && y - height >= 0 && getBlockId(x, y - height, z) === blockId) height++;
    if (height >= 3) return;

    const age = getBlockStateProp(blockId, state, "age") | 0;
    if (age >= 15) {
        if (typeof canGrowAtFn !== "function" || canGrowAtFn(x, ny, z, getBlockId)) {
            const nextRaw = packRawBlock(blockId, 0);
            if (typeof setWorldBlock === "function") setWorldBlock(x, ny, z, nextRaw, { persist: false });
            else setBlock(x, ny, z, nextRaw);
        }
        setBlock(x, y, z, packRawBlock(blockId, setBlockStateProp(blockId, state, "age", 0)));
    } else {
        setBlock(x, y, z, packRawBlock(blockId, setBlockStateProp(blockId, state, "age", age + 1)));
    }
}

/**
 * アイテムスロットオブジェクトから耐久値・エンチャント・金床カスタム名・修繕コストを安全に抽出する共通ヘルパー
 */
export function extractItemMeta(raw) {
    if (!raw || typeof raw !== "object") return null;
    const meta = {};
    let hasAny = false;
    if (Number.isInteger(raw.durability) && raw.durability >= 0) {
        meta.durability = raw.durability;
        hasAny = true;
    }
    const ench = cloneEnchantments(raw.enchantments);
    if (ench) {
        meta.enchantments = ench;
        hasAny = true;
    }
    if (typeof raw.customName === "string" && raw.customName.length > 0) {
        meta.customName = raw.customName;
        hasAny = true;
    }
    if (Number.isInteger(raw.repairCost) && raw.repairCost > 0) {
        meta.repairCost = raw.repairCost;
        hasAny = true;
    }
    return hasAny ? meta : null;
}