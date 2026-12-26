"use strict";
import * as THREE from '../build/three.module.js';
import { hasBlockStateProp, getBlockStateProp } from '../blockstate.js';

/* ======================================================
   【ブロック衝突判定・選択枠・回転変換モジュール】(blocks/collision.js)
   - 全ボックスを事前計算・フリーズしてランタイムゼロGCを維持
   - registerCollisionPreset / registerSelectionPreset で新形状を後から拡張可能
   ====================================================== */

export function createBox(x1, y1, z1, x2, y2, z2) {
    const box = new THREE.Box3();
    // 引数の中で小さい方を min に、大きい方を max にセットする
    box.min.set(Math.min(x1, x2), Math.min(y1, y2), Math.min(z1, z2));
    box.max.set(Math.max(x1, x2), Math.max(y1, y2), Math.max(z1, z2));
    return box;
}

// --- カスタム衝突判定キャッシュ ---
const CUSTOM_COLLISION_CACHE = {
    stairs: Object.freeze([createBox(0, 0, 0, 1, 0.5, 1), createBox(0.5, 0.5, 0, 1, 1, 1)]),
    slab: Object.freeze([createBox(0, 0, 0, 1, 0.5, 1)]),
    cross: Object.freeze([createBox(0.25, 0, 0.25, 0.75, 1, 0.75)]),
    carpet: Object.freeze([createBox(0, 0, 0, 1, 0.0625, 1)]),
    ladder: Object.freeze([createBox(0, 0, 0, 1, 1, 0.125)]),
    wire: Object.freeze([createBox(0, 0, 0, 1, 0.0625, 1)]),
    torch: Object.freeze([createBox(0.375, 0, 0.375, 0.625, 0.625, 0.625)]),
    redstone_torch: Object.freeze([createBox(0.375, 0, 0.375, 0.625, 0.625, 0.625)]),
    lever: Object.freeze([createBox(0.25, 0, 0.25, 0.75, 0.5, 0.75)]),
    repeater: Object.freeze([createBox(0, 0, 0, 1, 0.125, 1)]),
    comparator: Object.freeze([createBox(0, 0, 0, 1, 0.125, 1)]),
    chest: Object.freeze([createBox(0.0625, 0, 0.0625, 0.9375, 0.875, 0.9375)]),
    bed: Object.freeze([createBox(0, 0, 0, 1, 9 / 16, 1)]),
    farmland: Object.freeze([createBox(0, 0, 0, 1, 15 / 16, 1)]),
    enchanting_table: Object.freeze([createBox(0, 0, 0, 1, 12 / 16, 1)]),
    flower_pot: Object.freeze([createBox(5 / 16, 0, 5 / 16, 11 / 16, 6 / 16, 11 / 16)]),
    // Java Edition SoulSandBlock.COLLISION_SHAPE: Block.box(0, 0, 0, 16, 14, 16)
    soul_sand: Object.freeze([createBox(0, 0, 0, 1, 14 / 16, 1)]),
    // Java Edition CactusBlock.COLLISION_SHAPE: Block.box(1, 0, 1, 15, 15, 15)
    cactus: Object.freeze([createBox(1 / 16, 0, 1 / 16, 15 / 16, 15 / 16, 15 / 16)]),
    // Java Edition 1.10 BlockAnvil 準拠 (Z軸長: X=2..14, Y=0..16, Z=0..16 / 向き回転は getTransformMeta が自動適用)
    anvil: Object.freeze([createBox(2 / 16, 0, 0, 14 / 16, 1, 1)]),
    // Java Edition DaylightDetectorBlock 準拠: 高さ 6/16 (0.375)
    daylight_detector: Object.freeze([createBox(0, 0, 0, 1, 6 / 16, 1)]),
    // Java Edition 1.10 BlockCauldron 準拠: 内底(y=0..4/16) + 外周4壁(厚み2/16)のバスタブ形状
    cauldron: Object.freeze([
        createBox(0, 0, 0, 1, 4 / 16, 1),
        createBox(0, 0, 0, 1, 1, 2 / 16),
        createBox(0, 0, 14 / 16, 1, 1, 1),
        createBox(0, 0, 2 / 16, 2 / 16, 1, 14 / 16),
        createBox(14 / 16, 0, 2 / 16, 1, 1, 14 / 16)
    ])
};

// Java Edition CactusBlock.OUTLINE_SHAPE: Block.box(1, 0, 1, 15, 16, 15)
const CACTUS_SELECTION_BOXES = Object.freeze([
    createBox(1 / 16, 0, 1 / 16, 15 / 16, 1, 15 / 16)
]);

// チェスト type別ボックス (0:single, 1:left[+Z連結], 2:right[-Z連結])
const CHEST_BOXES_BY_TYPE = Object.freeze([
    Object.freeze([createBox(1 / 16, 0, 1 / 16, 15 / 16, 14 / 16, 15 / 16)]),
    Object.freeze([createBox(1 / 16, 0, 1 / 16, 15 / 16, 14 / 16, 1.0)]),
    Object.freeze([createBox(1 / 16, 0, 0.0, 15 / 16, 14 / 16, 15 / 16)])
]);

// Java Edition CropBlock.SHAPE_BY_AGE 準拠: age(0..7) ごとの選択枠
const CROP_SELECTION_BOXES = Object.freeze(
    Array.from({ length: 8 }, (_, age) =>
        Object.freeze([createBox(0, -1 / 16, 0, 1, ((age + 1) * 2 - 1) / 16, 1)])
    )
);

// Java Edition SnowLayerBlock.SHAPE_BY_LAYER 準拠:
// 選択枠は layers * 2/16、物理衝突は (layers - 1) * 2/16 (1層目は空配列で沈み込み通行)
const SNOW_LAYER_SELECTION_BOXES = Object.freeze(
    Array.from({ length: 8 }, (_, meta) =>
        Object.freeze([createBox(0, 0, 0, 1, ((meta + 1) * 2) / 16, 1)])
    )
);

const SNOW_LAYER_COLLISION_BOXES = Object.freeze(
    Array.from({ length: 8 }, (_, meta) =>
        meta === 0
            ? Object.freeze([])
            : Object.freeze([createBox(0, 0, 0, 1, (meta * 2) / 16, 1)])
    )
);

// meta別(長さ16配列)衝突判定キャッシュ（Java JSONモデル自動導出・ボタン/ドア等用）
const CUSTOM_COLLISION_BY_META = {};

// カスタム選択枠リゾルバ（長さ16のmeta別配列・固定配列・関数のすべてに対応）
const CUSTOM_SELECTION_PRESETS = {};

// デフォルトボックスを定数化して再利用
export const DEFAULT_BOX_ARRAY = Object.freeze([createBox(0, 0, 0, 1, 1, 1)]);

export function registerCollisionPreset(type, boxesOrByMeta) {
    if (!type || !Array.isArray(boxesOrByMeta)) return;
    if (boxesOrByMeta.length > 0 && Array.isArray(boxesOrByMeta[0])) {
        CUSTOM_COLLISION_BY_META[type] = Object.freeze(boxesOrByMeta);
    } else {
        CUSTOM_COLLISION_CACHE[type] = Object.freeze(boxesOrByMeta);
    }
}

export function registerSelectionPreset(name, resolverOrBoxes) {
    if (!name || !resolverOrBoxes) return;
    CUSTOM_SELECTION_PRESETS[name] = resolverOrBoxes;
}

function cloneCollisionArray(baseBoxes) {
    const len = baseBoxes.length;
    const result = new Array(len);
    for (let i = 0; i < len; i++) {
        result[i] = new THREE.Box3().copy(baseBoxes[i]);
    }
    return result;
}

export function getCustomCollision(type) {
    const boxes = CUSTOM_COLLISION_CACHE[type] || DEFAULT_BOX_ARRAY;
    return cloneCollisionArray(boxes);
}

export const getSideConnections = (meta) => ({
    n: (meta >> 3) & 1,
    s: (meta >> 2) & 1,
    e: (meta >> 1) & 1,
    w: meta & 1
});

const FENCE_BOXES_PRECOMPUTED = Array.from({ length: 16 }, (_, meta) => {
    const boxes = [];
    boxes.push(createBox(0.25, 0, 0.25, 0.75, 1.5, 0.75));
    const n = (meta >> 3) & 1, s = (meta >> 2) & 1, e = (meta >> 1) & 1, w = meta & 1;
    if (n) boxes.push(createBox(0.375, 0, 0, 0.625, 1.5, 0.375));
    if (s) boxes.push(createBox(0.375, 0, 0.625, 0.625, 1.5, 1.0));
    if (e) boxes.push(createBox(0.625, 0, 0.375, 1.0, 1.5, 0.625));
    if (w) boxes.push(createBox(0, 0, 0.375, 0.375, 1.5, 0.625));
    return Object.freeze(boxes);
});

export function getFenceCollisionBoxes(meta) {
    return cloneCollisionArray(FENCE_BOXES_PRECOMPUTED[meta & 15]);
}

const PANE_BOXES_PRECOMPUTED = Array.from({ length: 16 }, (_, meta) => {
    const boxes = [];
    const thick = 0.125; // 厚み（2/16ブロック）
    const center = 0.5;
    const half = thick / 2;

    boxes.push(createBox(center - half, 0, center - half, center + half, 1, center + half));

    const n = (meta >> 3) & 1;
    const s = (meta >> 2) & 1;
    const e = (meta >> 1) & 1;
    const w = meta & 1;

    if (n) boxes.push(createBox(center - half, 0, 0, center + half, 1, center - half));
    if (s) boxes.push(createBox(center - half, 0, center + half, center + half, 1, 1));
    if (e) boxes.push(createBox(center + half, 0, center - half, 1, 1, center + half));
    if (w) boxes.push(createBox(0, 0, center - half, center - half, 1, center + half));

    return Object.freeze(boxes);
});

export function getPaneCollisionBoxes(meta) {
    return cloneCollisionArray(PANE_BOXES_PRECOMPUTED[meta & 15]);
}

// フェンスの選択・視線判定用ボックス（物理衝突用の高さ1.5と分離し、見た目の高さ1.0に一致させる）
const FENCE_SELECTION_BOXES_PRECOMPUTED = Array.from({ length: 16 }, (_, meta) => {
    const boxes = [];
    boxes.push(createBox(0.375, 0, 0.375, 0.625, 1.0, 0.625));
    const n = (meta >> 3) & 1, s = (meta >> 2) & 1, e = (meta >> 1) & 1, w = meta & 1;
    if (n) boxes.push(createBox(0.4375, 0.375, 0, 0.5625, 0.9375, 0.375));
    if (s) boxes.push(createBox(0.4375, 0.375, 0.625, 0.5625, 0.9375, 1.0));
    if (e) boxes.push(createBox(0.625, 0.375, 0.4375, 1.0, 0.9375, 0.5625));
    if (w) boxes.push(createBox(0, 0.375, 0.4375, 0.375, 0.9375, 0.5625));
    return Object.freeze(boxes);
});

const WATER_SELECTION_BOXES_BY_LEVEL = Object.freeze(
    Array.from({ length: 16 }, (_, meta) => {
        const isFalling = ((meta >> 3) & 1) !== 0;
        const h = isFalling ? 1.0 : Math.max(0.12, ((8 - (meta & 7)) / 8) * 0.88);
        return Object.freeze([createBox(0, 0, 0, 1, h, 1)]);
    })
);

// 床(0)＋壁4方向(1..4)の精密選択枠ボックス（事前計算・ゼロGC）
const TORCH_SELECTION_BOXES = Object.freeze([
    Object.freeze([createBox(0.375, 0.0, 0.375, 0.625, 0.625, 0.625)]),       // 0: floor
    Object.freeze([createBox(0.0, 0.1875, 0.34375, 0.3125, 0.8125, 0.65625)]), // 1: east (西壁付き)
    Object.freeze([createBox(0.6875, 0.1875, 0.34375, 1.0, 0.8125, 0.65625)]), // 2: west (東壁付き)
    Object.freeze([createBox(0.34375, 0.1875, 0.0, 0.65625, 0.8125, 0.3125)]), // 3: south (北壁付き)
    Object.freeze([createBox(0.34375, 0.1875, 0.6875, 0.65625, 0.8125, 1.0)])  // 4: north (南壁付き)
]);

const LEVER_SELECTION_BOXES = Object.freeze([
    Object.freeze([createBox(0.25, 0.0, 0.25, 0.75, 0.625, 0.75)]),      // 0: floor
    Object.freeze([createBox(0.0, 0.1875, 0.25, 0.4375, 0.8125, 0.75)]), // 1: east (西壁付き)
    Object.freeze([createBox(0.5625, 0.1875, 0.25, 1.0, 0.8125, 0.75)]), // 2: west (東壁付き)
    Object.freeze([createBox(0.25, 0.1875, 0.0, 0.75, 0.8125, 0.4375)]), // 3: south (北壁付き)
    Object.freeze([createBox(0.25, 0.1875, 0.5625, 0.75, 0.8125, 1.0)]), // 4: north (南壁付き)
    Object.freeze([createBox(0.25, 0.375, 0.25, 0.75, 1.0, 0.75)])       // 5: ceiling (天井付き)
]);

const VINE_SELECTION_BOXES = Object.freeze(
    Array.from({ length: 32 }, (_, meta) => {
        const boxes = [];
        const t = 1 / 16;
        if (meta & 1) boxes.push(createBox(0, 0, 0, 1, 1, t));         // north
        if (meta & 2) boxes.push(createBox(0, 0, 1 - t, 1, 1, 1));     // south
        if (meta & 4) boxes.push(createBox(1 - t, 0, 0, 1, 1, 1));     // east
        if (meta & 8) boxes.push(createBox(0, 0, 0, t, 1, 1));         // west
        if (meta & 16) boxes.push(createBox(0, 1 - t, 0, 1, 1, 1));    // up
        if (boxes.length === 0) boxes.push(createBox(0, 0, 0, 1, 1, t));
        return Object.freeze(boxes);
    })
);

// フェンスゲート: bit0..1=facing(0:north, 1:east, 2:south, 3:west), bit2=open(0:閉=高さ1.5遮蔽, 1:開=通行可)
const FENCE_GATE_COLLISION_BOXES = Object.freeze(
    Array.from({ length: 8 }, (_, meta) => {
        if ((meta & 4) !== 0) return Object.freeze([]);
        const facing = meta & 3;
        const isNS = (facing === 0 || facing === 2);
        return Object.freeze([
            isNS
                ? createBox(0, 0, 0.375, 1, 1.5, 0.625)
                : createBox(0.375, 0, 0, 0.625, 1.5, 1)
        ]);
    })
);

const SLAB_BOTTOM_BOXES = Object.freeze([createBox(0, 0, 0, 1, 0.5, 1)]);
const SLAB_TOP_BOXES = Object.freeze([createBox(0, 0.5, 0, 1, 1, 1)]);

// フェンスゲート選択枠: 閉状態(open=0)は中央の1枚枠、開状態(open=1)は facing 方向へ両開きした左右2枚の扉枠
const FENCE_GATE_SELECTION_BOXES = Object.freeze(
    Array.from({ length: 8 }, (_, meta) => {
        const facing = meta & 3;
        const isOpen = (meta & 4) !== 0;
        if (!isOpen) {
            const isNS = (facing === 0 || facing === 2);
            return Object.freeze([
                isNS
                    ? createBox(0, 0, 0.375, 1, 1.0, 0.625)
                    : createBox(0.375, 0, 0, 0.625, 1.0, 1)
            ]);
        }
        if (facing === 0) { // north (-Z 側へ両開き)
            return Object.freeze([
                createBox(0, 5 / 16, 1 / 16, 2 / 16, 1, 9 / 16),
                createBox(14 / 16, 5 / 16, 1 / 16, 1, 1, 9 / 16)
            ]);
        }
        if (facing === 1) { // east (+X 側へ両開き)
            return Object.freeze([
                createBox(7 / 16, 5 / 16, 0, 15 / 16, 1, 2 / 16),
                createBox(7 / 16, 5 / 16, 14 / 16, 15 / 16, 1, 1)
            ]);
        }
        if (facing === 2) { // south (+Z 側へ両開き)
            return Object.freeze([
                createBox(0, 5 / 16, 7 / 16, 2 / 16, 1, 15 / 16),
                createBox(14 / 16, 5 / 16, 7 / 16, 1, 1, 15 / 16)
            ]);
        }
        // west (-X 側へ両開き)
        return Object.freeze([
            createBox(1 / 16, 5 / 16, 0, 9 / 16, 1, 2 / 16),
            createBox(1 / 16, 5 / 16, 14 / 16, 9 / 16, 1, 1)
        ]);
    })
);

// Java Edition HopperBlock 準拠: facing (0:down, 1:north, 2:east, 3:south, 4:west) ごとに注ぎ口を切り替え
const HOPPER_SPOUT_BOXES = Object.freeze([
    createBox(6 / 16, 0, 6 / 16, 10 / 16, 4 / 16, 10 / 16),       // 0: down
    createBox(6 / 16, 4 / 16, 0, 10 / 16, 8 / 16, 4 / 16),        // 1: north
    createBox(12 / 16, 4 / 16, 6 / 16, 1, 8 / 16, 10 / 16),       // 2: east
    createBox(6 / 16, 4 / 16, 12 / 16, 10 / 16, 8 / 16, 1),       // 3: south
    createBox(0, 4 / 16, 6 / 16, 4 / 16, 8 / 16, 10 / 16)         // 4: west
]);

const HOPPER_COLLISION_BASE = [
    createBox(0, 10 / 16, 0, 1, 1, 2 / 16),
    createBox(0, 10 / 16, 14 / 16, 1, 1, 1),
    createBox(0, 10 / 16, 2 / 16, 2 / 16, 1, 14 / 16),
    createBox(14 / 16, 10 / 16, 2 / 16, 1, 1, 14 / 16),
    createBox(0, 10 / 16, 0, 1, 11 / 16, 1),
    createBox(4 / 16, 4 / 16, 4 / 16, 12 / 16, 10 / 16, 12 / 16)
];

const HOPPER_COLLISION_BOXES_BY_FACING = Object.freeze(
    HOPPER_SPOUT_BOXES.map((spout) => Object.freeze([...HOPPER_COLLISION_BASE, spout]))
);

const HOPPER_SELECTION_BOXES_BY_FACING = Object.freeze(
    HOPPER_SPOUT_BOXES.map((spout) => Object.freeze([
        createBox(0, 10 / 16, 0, 1, 1, 1),
        createBox(4 / 16, 4 / 16, 4 / 16, 12 / 16, 10 / 16, 12 / 16),
        spout
    ]))
);

// Java Edition BaseRailBlock 準拠: 平地 2/16、坂道(shape 2..5) 8/16 の選択枠
const RAIL_FLAT_SELECTION_BOX = Object.freeze([createBox(0, 0, 0, 1, 2 / 16, 1)]);
const RAIL_SLOPE_SELECTION_BOX = Object.freeze([createBox(0, 0, 0, 1, 8 / 16, 1)]);

// Java Edition EndPortalFrameBlock 準拠: 0=アイ無し(高さ13/16), 1=アイ有り(台座+突起)
const END_PORTAL_FRAME_BOXES = Object.freeze([
    Object.freeze([createBox(0, 0, 0, 1, 13 / 16, 1)]),
    Object.freeze([
        createBox(0, 0, 0, 1, 13 / 16, 1),
        createBox(4 / 16, 13 / 16, 4 / 16, 12 / 16, 1, 12 / 16)
    ])
]);

// Java Edition TripWireHookBlock 準拠 4方向選択枠 (0:north/+Z壁, 1:east/-X壁, 2:south/-Z壁, 3:west/+X壁)
const TRIPWIRE_HOOK_SELECTION_BOXES = Object.freeze([
    Object.freeze([createBox(5 / 16, 0, 10 / 16, 11 / 16, 10 / 16, 1)]),
    Object.freeze([createBox(0, 0, 5 / 16, 6 / 16, 10 / 16, 11 / 16)]),
    Object.freeze([createBox(5 / 16, 0, 0, 11 / 16, 10 / 16, 6 / 16)]),
    Object.freeze([createBox(10 / 16, 0, 5 / 16, 1, 10 / 16, 11 / 16)])
]);

// Java Edition TripWireBlock 準拠選択枠 (0:未接続 0..8/16, 1:接続済 1/16..2.5/16)
const TRIPWIRE_SELECTION_BOXES = Object.freeze([
    Object.freeze([createBox(0, 0, 0, 1, 8 / 16, 1)]),
    Object.freeze([createBox(0, 1 / 16, 0, 1, 2.5 / 16, 1)])
]);

// Java Edition 1.10 NetherPortalBlock 準拠選択枠 (0:axis=x, 1:axis=z)
const NETHER_PORTAL_SELECTION_BOXES = Object.freeze([
    Object.freeze([createBox(0, 0, 6 / 16, 1, 1, 10 / 16)]),
    Object.freeze([createBox(6 / 16, 0, 0, 10 / 16, 1, 1)])
]);

// Java Edition 1.10 BlockEndPortal 準拠選択枠 (高さ 12/16)
const END_PORTAL_SELECTION_BOXES = Object.freeze([
    createBox(0, 0, 0, 1, 12 / 16, 1)
]);

// Java Edition 1.10.2 BlockBasePressurePlate 準拠選択枠 (0:非押下 1/16, 1:押下 0.5/16)
const PRESSURE_PLATE_SELECTION_BOXES = Object.freeze([
    Object.freeze([createBox(1 / 16, 0, 1 / 16, 15 / 16, 1 / 16, 15 / 16)]),
    Object.freeze([createBox(1 / 16, 0, 1 / 16, 15 / 16, 0.5 / 16, 15 / 16)])
]);

// レッドストーンダスト 8bit 接続マスク (bit0:W, bit1:E, bit2:S, bit3:N, bit4..7:壁登りW/E/S/N) 別の選択・レイキャスト枠
const WIRE_SELECTION_BOXES_BY_MASK = Object.freeze(
    Array.from({ length: 256 }, (_, mask) => {
        const w = mask & 1;
        const e = (mask >> 1) & 1;
        const s = (mask >> 2) & 1;
        const n = (mask >> 3) & 1;
        const upW = (mask >> 4) & 1;
        const upE = (mask >> 5) & 1;
        const upS = (mask >> 6) & 1;
        const upN = (mask >> 7) & 1;

        const hasEW = (e || w);
        const hasNS = (n || s);
        const boxes = [];

        // 床面・壁登り側面は隣接ブロック表面へのめり込み(Zファイティング)を防ぐため 0.004 だけ空気側へ寄せる
        const PAD = 0.004;
        const y0 = PAD;
        const y1 = 1 / 16;
        const xMin = upW ? PAD : 0;
        const xMax = upE ? (1 - PAD) : 1;
        const zMin = upN ? PAD : 0;
        const zMax = upS ? (1 - PAD) : 1;

        if (!hasEW && !hasNS) {
            // Java 1.10 十字ドットテクスチャに一致する十字枠（4隅切り欠き・先端はみ出しなし）
            boxes.push(createBox(0, y0, 3 / 16, 1, y1, 13 / 16));
            boxes.push(createBox(3 / 16, y0, 0, 13 / 16, y1, 1));
        } else if (hasEW && !hasNS) {
            boxes.push(createBox(xMin, y0, 3 / 16, xMax, y1, 13 / 16));
        } else if (!hasEW && hasNS) {
            boxes.push(createBox(3 / 16, y0, zMin, 13 / 16, y1, zMax));
        } else {
            // L字・T字・十字を個別アームで構成し、VoxelShape 和集合で継ぎ目ゼロの輪郭線を生成
            boxes.push(createBox(3 / 16, y0, 3 / 16, 13 / 16, y1, 13 / 16));
            if (w) boxes.push(createBox(xMin, y0, 3 / 16, 3 / 16, y1, 13 / 16));
            if (e) boxes.push(createBox(13 / 16, y0, 3 / 16, xMax, y1, 13 / 16));
            if (n) boxes.push(createBox(3 / 16, y0, zMin, 13 / 16, y1, 3 / 16));
            if (s) boxes.push(createBox(3 / 16, y0, 13 / 16, 13 / 16, y1, zMax));
        }

        if (upW) boxes.push(createBox(PAD, y1, 3 / 16, 1 / 16, 1, 13 / 16));
        if (upE) boxes.push(createBox(15 / 16, y1, 3 / 16, 1 - PAD, 1, 13 / 16));
        if (upN) boxes.push(createBox(3 / 16, y1, PAD, 13 / 16, 1, 1 / 16));
        if (upS) boxes.push(createBox(3 / 16, y1, 15 / 16, 13 / 16, 1, 1 - PAD));

        return Object.freeze(boxes);
    })
);

export function getWireSelectionBoxesReadOnly(wireMask = 0) {
    return WIRE_SELECTION_BOXES_BY_MASK[wireMask & 255];
}

export function getCollisionBoxesReadOnly(type, meta = 0) {
    if (type === "slab") {
        // type=['bottom','top','double'] は 0/1/2、旧式 half は 0/4(反転は呼び出し側が適用)
        if (meta === 1) return SLAB_TOP_BOXES;
        if (meta === 2) return DEFAULT_BOX_ARRAY;
        return SLAB_BOTTOM_BOXES;
    }
    if (type === "fence") return FENCE_BOXES_PRECOMPUTED[meta & 15];
    if (type === "fence_gate") return FENCE_GATE_COLLISION_BOXES[meta & 7];
    if (type === "hopper") return HOPPER_COLLISION_BOXES_BY_FACING[meta & 7] || HOPPER_COLLISION_BOXES_BY_FACING[0];
    if (type === "pane") return PANE_BOXES_PRECOMPUTED[meta & 15];
    if (type === "chest") return CHEST_BOXES_BY_TYPE[(meta >> 2) & 3] || CHEST_BOXES_BY_TYPE[0];
    if (type === "snow_layer") return SNOW_LAYER_COLLISION_BOXES[meta & 7];
    if (type === "end_portal_frame") return END_PORTAL_FRAME_BOXES[(meta >> 2) & 1];
    const byMeta = CUSTOM_COLLISION_BY_META[type];
    if (byMeta) {
        const idx = (meta >= 0 && meta < byMeta.length) ? meta : 0;
        if (byMeta[idx]) return byMeta[idx];
    }
    return CUSTOM_COLLISION_CACHE[type] || DEFAULT_BOX_ARRAY;
}

/**
 * ブロック設定オブジェクトと状態値(meta)から読み取り専用の選択枠ボックス配列を返す（ゼロGC）
 */
export function getSelectionBoxesForConfig(cfg, meta = 0) {
    if (!cfg) return DEFAULT_BOX_ARRAY;

    const preset = cfg.selectionPreset || cfg.geometryType;
    if (preset === "slab") {
        if (typeof cfg.id === "number" && hasBlockStateProp(cfg.id, "type")) {
            const slabType = getBlockStateProp(cfg.id, meta, "type");
            if (slabType === "double") return DEFAULT_BOX_ARRAY;
            if (slabType === "top") return SLAB_TOP_BOXES;
            return SLAB_BOTTOM_BOXES;
        }
        // 旧式 half(bit2) スラブは 0..0.5 を返し、world_overlays 側の tMeta 反転へ委譲
        return SLAB_BOTTOM_BOXES;
    }
    if (preset === "fence") return FENCE_SELECTION_BOXES_PRECOMPUTED[meta & 15];
    if (preset === "fence_gate") return FENCE_GATE_SELECTION_BOXES[meta & 7];
    if (preset === "hopper") return HOPPER_SELECTION_BOXES_BY_FACING[meta & 7] || HOPPER_SELECTION_BOXES_BY_FACING[0];
    if (preset === "rail") {
        const shapeIdx = cfg.railCanCurve ? (meta & 15) : (meta & 7);
        return (shapeIdx >= 2 && shapeIdx <= 5) ? RAIL_SLOPE_SELECTION_BOX : RAIL_FLAT_SELECTION_BOX;
    }
    if (preset === "pane") return PANE_BOXES_PRECOMPUTED[meta & 15];
    if (preset === "torch" || preset === "redstone_torch") return TORCH_SELECTION_BOXES[Math.min(meta & 7, 4)];
    if (preset === "lever") return LEVER_SELECTION_BOXES[Math.min(meta & 7, 5)];
    if (preset === "stairs") return CUSTOM_COLLISION_CACHE.stairs;
    if (preset === "chest") return CHEST_BOXES_BY_TYPE[(meta >> 2) & 3] || CHEST_BOXES_BY_TYPE[0];
    if (preset === "bed") return CUSTOM_COLLISION_CACHE.bed;
    if (preset === "farmland") return CUSTOM_COLLISION_CACHE.farmland;
    if (preset === "enchanting_table") return CUSTOM_COLLISION_CACHE.enchanting_table;
    if (preset === "anvil") return CUSTOM_COLLISION_CACHE.anvil;
    if (preset === "daylight_detector") return CUSTOM_COLLISION_CACHE.daylight_detector;
    if (preset === "flower_pot") return CUSTOM_COLLISION_CACHE.flower_pot;
    if (preset === "end_portal_frame") return END_PORTAL_FRAME_BOXES[(meta >> 2) & 1];
    if (preset === "tripwire_hook") return TRIPWIRE_HOOK_SELECTION_BOXES[meta & 3];
    if (preset === "tripwire") return TRIPWIRE_SELECTION_BOXES[(meta >> 1) & 1];
    if (preset === "nether_portal") return NETHER_PORTAL_SELECTION_BOXES[meta & 1];
    if (preset === "end_portal") return END_PORTAL_SELECTION_BOXES;
    if (preset === "pressure_plate") return PRESSURE_PLATE_SELECTION_BOXES[(meta & 15) > 0 ? 1 : 0];
    if (preset === "soul_sand" || preset === "cauldron") return DEFAULT_BOX_ARRAY;
    if (preset === "crop") return CROP_SELECTION_BOXES[meta & 7];
    if (preset === "snow_layer") return SNOW_LAYER_SELECTION_BOXES[meta & 7];
    if (preset === "cactus") return CACTUS_SELECTION_BOXES;
    if (preset === "vine") return VINE_SELECTION_BOXES[meta & 31];
    if (preset === "water") return WATER_SELECTION_BOXES_BY_LEVEL[meta & 15];

    const customPreset = CUSTOM_SELECTION_PRESETS[preset];
    if (customPreset) {
        if (typeof customPreset === "function") return customPreset(meta, cfg);
        if (customPreset.length > 0 && Array.isArray(customPreset[0])) {
            const idx = (meta >= 0 && meta < customPreset.length) ? meta : 0;
            return customPreset[idx] || DEFAULT_BOX_ARRAY;
        }
        return customPreset;
    }
    if (cfg._selectionBoxes) return cfg._selectionBoxes;

    return DEFAULT_BOX_ARRAY;
}

export function getCollisionBoxes(type, meta = 0) {
    return cloneCollisionArray(getCollisionBoxesReadOnly(type, meta));
}

// --- 回転・反転変換（90度単位の解析的スワップでゼロGC・ループレス高速化） ---
export function applyRotationToCollisionBox(relBox, metaData, targetBox) {
    const rotation = metaData & 3;
    const isUpsideDown = (metaData & 4) !== 0;

    const minX = relBox.min.x;
    const minY = relBox.min.y;
    const minZ = relBox.min.z;
    const maxX = relBox.max.x;
    const maxY = relBox.max.y;
    const maxZ = relBox.max.z;

    const outMinY = isUpsideDown ? (1.0 - maxY) : minY;
    const outMaxY = isUpsideDown ? (1.0 - minY) : maxY;

    if (rotation === 0) {
        targetBox.min.set(minX, outMinY, minZ);
        targetBox.max.set(maxX, outMaxY, maxZ);
    } else if (rotation === 1) {
        targetBox.min.set(minZ, outMinY, 1.0 - maxX);
        targetBox.max.set(maxZ, outMaxY, 1.0 - minX);
    } else if (rotation === 2) {
        targetBox.min.set(1.0 - maxX, outMinY, 1.0 - maxZ);
        targetBox.max.set(1.0 - minX, outMaxY, 1.0 - minZ);
    } else {
        targetBox.min.set(1.0 - maxZ, outMinY, minX);
        targetBox.max.set(1.0 - minZ, outMaxY, maxX);
    }
}

const ROT_Y_TABLE = [0, Math.PI / 2, Math.PI, Math.PI * 1.5];
export function getCustomGeometryMatrix(meta, outTransformMat, outRotationMat, tempMat) {
    outTransformMat.makeTranslation(-0.5, -0.5, -0.5);
    outRotationMat.identity();

    if ((meta >> 2) & 1) {
        outRotationMat.makeRotationX(Math.PI);
    }

    const angle = ROT_Y_TABLE[meta & 3];
    if (angle > 0) {
        tempMat.makeRotationY(angle);
        outRotationMat.premultiply(tempMat);
    }

    outTransformMat.premultiply(outRotationMat);
}

const LOG_MATRICES = [
    new THREE.Matrix4(), // Axis 0: Y
    new THREE.Matrix4().makeTranslation(-0.5, -0.5, -0.5)
        .premultiply(new THREE.Matrix4().makeRotationZ(Math.PI / 2))
        .premultiply(new THREE.Matrix4().makeTranslation(0.5, 0.5, 0.5)), // Axis 1: X
    new THREE.Matrix4().makeTranslation(-0.5, -0.5, -0.5)
        .premultiply(new THREE.Matrix4().makeRotationX(Math.PI / 2))
        .premultiply(new THREE.Matrix4().makeTranslation(0.5, 0.5, 0.5)), // Axis 2: Z
];

export function getLogRotationMatrixReadOnly(metadata) {
    const axis = metadata & 3;
    return LOG_MATRICES[axis === 3 ? 0 : axis];
}

export function getLogRotationMatrix(metadata) {
    return getLogRotationMatrixReadOnly(metadata).clone();
}

const _tmpMat = new THREE.Matrix4();
const _rotMat = new THREE.Matrix4();
const _transMat = new THREE.Matrix4();
const _vec3 = new THREE.Vector3();
const _center = new THREE.Vector3(0.5, 0.5, 0.5);
const _boxPoints = Array.from({ length: 8 }, () => new THREE.Vector3());

/**
 * ブロックの中心を軸に、メタデータに応じた回転と反転を適用する
 */
export function applyMetadataTransformForConfig(target, metadata, cfg, transformMeta) {
    if (!cfg || (transformMeta === 0 && !cfg.isLog)) return;

    _tmpMat.identity();
    _rotMat.identity();

    if (cfg.isLog) {
        _tmpMat.copy(getLogRotationMatrixReadOnly(transformMeta));
        _rotMat.extractRotation(_tmpMat);
    } else {
        const rotation = transformMeta & 3;
        const isUpsideDown = (transformMeta >> 2) & 1;

        if (isUpsideDown && !cfg.isLadder) {
            _rotMat.makeRotationX(Math.PI);
        }

        if (rotation !== 0) {
            _transMat.makeRotationY(rotation * (Math.PI / 2));
            _rotMat.premultiply(_transMat);
        }

        _tmpMat.makeTranslation(-_center.x, -_center.y, -_center.z);
        _tmpMat.premultiply(_rotMat);
        _transMat.makeTranslation(_center.x, _center.y, _center.z);
        _tmpMat.premultiply(_transMat);
    }

    if (target instanceof THREE.Box3) {
        _vec3.set(-_center.x, -_center.y, -_center.z);
        target.translate(_vec3);

        _boxPoints[0].set(target.min.x, target.min.y, target.min.z);
        _boxPoints[1].set(target.min.x, target.min.y, target.max.z);
        _boxPoints[2].set(target.min.x, target.max.y, target.min.z);
        _boxPoints[3].set(target.min.x, target.max.y, target.max.z);
        _boxPoints[4].set(target.max.x, target.min.y, target.min.z);
        _boxPoints[5].set(target.max.x, target.min.y, target.max.z);
        _boxPoints[6].set(target.max.x, target.max.y, target.min.z);
        _boxPoints[7].set(target.max.x, target.max.y, target.max.z);

        target.makeEmpty();
        for (let i = 0; i < 8; i++) {
            _boxPoints[i].applyMatrix4(_rotMat);
            target.expandByPoint(_boxPoints[i]);
        }

        _vec3.set(_center.x, _center.y, _center.z);
        target.translate(_vec3);

        if (!cfg.isLog && cfg.isSlab && !cfg.directional && ((metadata >> 2) & 1)) {
            _vec3.set(0, 0.5, 0);
            target.translate(_vec3);
        }
    } else if (target instanceof THREE.Object3D) {
        target.quaternion.setFromRotationMatrix(_rotMat);

        if (!cfg.isLog && !cfg.isLadder) {
            const isUpsideDown = (metadata >> 2) & 1;
            const baseY = Math.floor(target.position.y);
            const offset = isUpsideDown ? ((cfg.isSlab && !cfg.directional) ? 0.5 : 1.0) : 0;
            target.position.y = baseY + offset;

            if (isUpsideDown && target.geometry) {
                target.geometry = target.geometry.clone();
                const uvs = target.geometry.attributes.uv.array;
                const normals = target.geometry.attributes.normal.array;
                for (let i = 0; i < uvs.length; i += 2) {
                    const ny = normals[(i / 2) * 3 + 1];
                    if (Math.abs(ny) < 0.1) {
                        uvs[i] = 1.0 - uvs[i];
                        uvs[i + 1] = 1.0 - uvs[i + 1];
                    }
                }
                target.geometry.attributes.uv.needsUpdate = true;
            }
        }
    }
}