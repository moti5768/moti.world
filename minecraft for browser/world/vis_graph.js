"use strict";

/* ======================================================
   【Java Edition VisGraph 準拠 セクション6面間可視性計算】(world/vis_graph.js)
   - Three.js 非依存のため、メインスレッド(occlusion_culler.js) と
     Web Worker(mesh_worker.js) で 100% 同一アルゴリズムを共有
   - 16x16x16 セクション内の外周6面間通り抜け可視性 (15bit) をゼロGCで算出
   ====================================================== */

// 6面のうち異なる2面のペア (15組) を 15bit 整数へマップするテーブル
export const PAIR_BIT = new Uint16Array(36);
let _pairBitIdx = 0;
for (let a = 0; a < 6; a++) {
    for (let b = a + 1; b < 6; b++) {
        const bit = 1 << _pairBitIdx++;
        PAIR_BIT[a * 6 + b] = bit;
        PAIR_BIT[b * 6 + a] = bit;
    }
}

export const VIS_ALL = 0x7FFF; // 全6面が相互に通り抜け可能（空気・透過セクション）
export const VIS_NONE = 0;     // 全方向遮断（完全な不透明ブロック塊）

// フラッドフィル用再利用バッファ（完全ゼロGC）
const _visVisited = new Uint32Array(4096);
const _visQueue = new Int16Array(4096);
let _visStamp = 1;

function _addFacePairs(visMask, touchMask) {
    // 立っているビットが2個未満なら他面へ通り抜け不可
    if ((touchMask & (touchMask - 1)) === 0) return visMask;
    for (let a = 0; a < 6; a++) {
        if (((touchMask >> a) & 1) === 0) continue;
        const a6 = a * 6;
        for (let b = a + 1; b < 6; b++) {
            if (((touchMask >> b) & 1) !== 0) {
                visMask |= PAIR_BIT[a6 + b];
            }
        }
    }
    return visMask;
}

/**
 * 16x16x16 セクション (sy = 0..15) の 6面間通り抜け可視ビットマスク (15bit) を計算する
 * @param {Uint16Array} voxelData - チャンク全体のボクセル配列 (65536要素)
 * @param {number} sy - セクションYインデックス (0..15)
 * @param {function(number): boolean} isRawOpaqueFn - 非ゼロの16bitボクセル値が完全不透明なら true を返す判定関数
 */
export function computeSectionVisibilityMaskRaw(voxelData, sy, isRawOpaqueFn) {
    const yStart = sy << 4;

    if (++_visStamp >= 0x7FFFFFFF) {
        _visVisited.fill(0);
        _visStamp = 1;
    }
    const stamp = _visStamp;

    let visMask = 0;
    let nonOpaqueCount = 0;

    // 外周6面上の非不透明セルのみを始点にフラッドフィルを実行
    // （内部に閉じた空洞は外周に触れないため通り抜けには一切寄与しない）
    const floodFrom = (sx, syLocal, sz) => {
        const startIdx = (sx << 8) | (sz << 4) | syLocal;
        if (_visVisited[startIdx] === stamp) return;

        const r0 = voxelData[(sx << 12) | (sz << 8) | (yStart + syLocal)];
        if (r0 !== 0 && isRawOpaqueFn(r0)) return;

        nonOpaqueCount++;
        _visVisited[startIdx] = stamp;
        let head = 0;
        let tail = 0;
        _visQueue[tail++] = startIdx;

        let touchMask = 0;

        while (head < tail) {
            const cur = _visQueue[head++];
            const x = cur >> 8;
            const z = (cur >> 4) & 15;
            const y = cur & 15;

            if (x === 15) touchMask |= 1;      // +X
            else if (x === 0) touchMask |= 2;  // -X
            if (y === 15) touchMask |= 4;      // +Y
            else if (y === 0) touchMask |= 8;  // -Y
            if (z === 15) touchMask |= 16;     // +Z
            else if (z === 0) touchMask |= 32; // -Z

            const wy = yStart + y;
            if (x < 15) {
                const ni = cur + 256;
                if (_visVisited[ni] !== stamp) {
                    const r = voxelData[((x + 1) << 12) | (z << 8) | wy];
                    if (r === 0 || !isRawOpaqueFn(r)) {
                        _visVisited[ni] = stamp;
                        _visQueue[tail++] = ni;
                    }
                }
            }
            if (x > 0) {
                const ni = cur - 256;
                if (_visVisited[ni] !== stamp) {
                    const r = voxelData[((x - 1) << 12) | (z << 8) | wy];
                    if (r === 0 || !isRawOpaqueFn(r)) {
                        _visVisited[ni] = stamp;
                        _visQueue[tail++] = ni;
                    }
                }
            }
            if (y < 15) {
                const ni = cur + 1;
                if (_visVisited[ni] !== stamp) {
                    const r = voxelData[(x << 12) | (z << 8) | (wy + 1)];
                    if (r === 0 || !isRawOpaqueFn(r)) {
                        _visVisited[ni] = stamp;
                        _visQueue[tail++] = ni;
                    }
                }
            }
            if (y > 0) {
                const ni = cur - 1;
                if (_visVisited[ni] !== stamp) {
                    const r = voxelData[(x << 12) | (z << 8) | (wy - 1)];
                    if (r === 0 || !isRawOpaqueFn(r)) {
                        _visVisited[ni] = stamp;
                        _visQueue[tail++] = ni;
                    }
                }
            }
            if (z < 15) {
                const ni = cur + 16;
                if (_visVisited[ni] !== stamp) {
                    const r = voxelData[(x << 12) | ((z + 1) << 8) | wy];
                    if (r === 0 || !isRawOpaqueFn(r)) {
                        _visVisited[ni] = stamp;
                        _visQueue[tail++] = ni;
                    }
                }
            }
            if (z > 0) {
                const ni = cur - 16;
                if (_visVisited[ni] !== stamp) {
                    const r = voxelData[(x << 12) | ((z - 1) << 8) | wy];
                    if (r === 0 || !isRawOpaqueFn(r)) {
                        _visVisited[ni] = stamp;
                        _visQueue[tail++] = ni;
                    }
                }
            }
        }

        visMask = _addFacePairs(visMask, touchMask);
    };

    // X=0, X=15 面
    for (let z = 0; z < 16; z++) {
        for (let y = 0; y < 16; y++) {
            floodFrom(0, y, z);
            if (visMask === VIS_ALL) return VIS_ALL;
            floodFrom(15, y, z);
            if (visMask === VIS_ALL) return VIS_ALL;
        }
    }
    // Y=0, Y=15 面
    for (let x = 1; x < 15; x++) {
        for (let z = 0; z < 16; z++) {
            floodFrom(x, 0, z);
            if (visMask === VIS_ALL) return VIS_ALL;
            floodFrom(x, 15, z);
            if (visMask === VIS_ALL) return VIS_ALL;
        }
    }
    // Z=0, Z=15 面
    for (let x = 1; x < 15; x++) {
        for (let y = 1; y < 15; y++) {
            floodFrom(x, y, 0);
            if (visMask === VIS_ALL) return VIS_ALL;
            floodFrom(x, y, 15);
            if (visMask === VIS_ALL) return VIS_ALL;
        }
    }

    return nonOpaqueCount === 0 ? VIS_NONE : visMask;
}