"use strict";
import {
    getBlockStateProp,
    setBlockStateProp,
    getRawBlockId,
    getRawLocalState,
    packRawBlock
} from '../../blockstate.js';
import { BLOCK_TYPES, getBlockConfiguration } from '../registry.js';

export const WORLD_HEIGHT = 256;

// 水平4方向テーブル（north, east, south, west 順）
export const FACING_4 = Object.freeze(['north', 'east', 'south', 'west']);
export const DIR4_DX = Object.freeze([0, 1, 0, -1]);
export const DIR4_DZ = Object.freeze([-1, 0, 1, 0]);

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