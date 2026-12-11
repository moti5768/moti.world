"use strict";

/* ======================================================
   【疎セクション チャンク圧縮・展開モジュール】(world/sparse_chunk.js)
   - 16x256x16 チャンクを 16x16x16 (4,096セル) × 16セクション単位で疎パック
   - 空セクション(全0)・均一セクション(全石/全空0xF0/全暗0x00等)を 0 バイト化
   - 32bit一括スキップ＋再利用一時バッファによる 1パス高速パック・ゼロGC展開
   - メインスレッド / 全4種 Web Worker で 100% 共有
   ====================================================== */

const TOTAL_CELLS = 65536;
const SECTION_CELLS = 4096;

// ボクセル疎パック形式 (Uint16Array):
//   [0]      : dataMask    (16bit: 非均一セクションのビット)
//   [1]      : uniformMask (16bit: 非ゼロ均一セクションのビット)
//   [2..17]  : uniformVals[0..15]
//   [18..]   : dataMask で立っている各セクションの実データ (各 4096 要素)
const VOXEL_HEADER_LEN = 18;

// ライト疎パック形式 (Uint8Array):
//   [0..1]   : dataMask    (uint16 LE)
//   [2..3]   : uniformMask (uint16 LE)
//   [4..19]  : uniformVals[0..15]
//   [20..]   : dataMask で立っている各セクションの実データ (各 4096 バイト)
const LIGHT_HEADER_LEN = 20;

const _packVoxelTemp = new Uint16Array(TOTAL_CELLS);
const _packVoxelTemp32 = new Uint32Array(_packVoxelTemp.buffer);
const _uniformVoxelVals = new Uint16Array(16);

const _packLightTemp = new Uint8Array(TOTAL_CELLS);
const _packLightTemp32 = new Uint32Array(_packLightTemp.buffer);
const _uniformLightVals = new Uint8Array(16);

/**
 * 配列が疎パック済みボクセル配列か判定する（フラット 65,536 要素との安全な区別用）
 */
export function isSparseVoxelArray(arr) {
    return (arr instanceof Uint16Array) && arr.length !== TOTAL_CELLS && arr.length >= VOXEL_HEADER_LEN;
}

/**
 * フラット Uint16Array(65536) を疎セクション Uint16Array へ 1 パス圧縮する
 * @param {Uint16Array} flat
 * @param {number} maxSy - 走査する最大セクション番号 (0..15、ベース地形など上空が空確定なら 7 を指定)
 * ※返却される配列は独立した ArrayBuffer を持つため、そのまま Transferable 転送可能
 */
export function packSparseVoxels(flat, maxSy = 15) {
    let dataMask = 0;
    let uniformMask = 0;
    let writePtr = 0;
    _uniformVoxelVals.fill(0);

    const maxSec = maxSy < 15 ? (maxSy < 0 ? -1 : (maxSy | 0)) : 15;
    const v32 = (flat.byteOffset === 0 && (flat.byteLength & 3) === 0)
        ? new Uint32Array(flat.buffer, 0, TOTAL_CELLS >>> 1)
        : null;

    for (let sy = 0; sy <= maxSec; sy++) {
        const yStart = sy << 4;
        const first = flat[yStart];

        // 全空気(0)・全石・全水など均一セクションを 32bit×8 単位で早期スキップし、非均一時は分岐なし 32bit コピー
        if (v32) {
            const first32 = (first | (first << 16)) >>> 0;
            const y32Start = yStart >>> 1;
            let allSame32 = true;
            outerV: for (let x = 0; x < 16; x++) {
                const x32 = (x << 11) | y32Start;
                for (let z = 0; z < 16; z++) {
                    const b32 = x32 | (z << 7);
                    if (
                        v32[b32] !== first32 ||
                        v32[b32 + 1] !== first32 ||
                        v32[b32 + 2] !== first32 ||
                        v32[b32 + 3] !== first32 ||
                        v32[b32 + 4] !== first32 ||
                        v32[b32 + 5] !== first32 ||
                        v32[b32 + 6] !== first32 ||
                        v32[b32 + 7] !== first32
                    ) {
                        allSame32 = false;
                        break outerV;
                    }
                }
            }
            if (allSame32) {
                if (first !== 0) {
                    uniformMask |= (1 << sy);
                    _uniformVoxelVals[sy] = first;
                }
                continue;
            }

            let dst32 = writePtr >>> 1;
            for (let x = 0; x < 16; x++) {
                const x32 = (x << 11) | y32Start;
                for (let z = 0; z < 16; z++) {
                    const b32 = x32 | (z << 7);
                    _packVoxelTemp32[dst32] = v32[b32];
                    _packVoxelTemp32[dst32 + 1] = v32[b32 + 1];
                    _packVoxelTemp32[dst32 + 2] = v32[b32 + 2];
                    _packVoxelTemp32[dst32 + 3] = v32[b32 + 3];
                    _packVoxelTemp32[dst32 + 4] = v32[b32 + 4];
                    _packVoxelTemp32[dst32 + 5] = v32[b32 + 5];
                    _packVoxelTemp32[dst32 + 6] = v32[b32 + 6];
                    _packVoxelTemp32[dst32 + 7] = v32[b32 + 7];
                    dst32 += 8;
                }
            }
            writePtr += SECTION_CELLS;
            dataMask |= (1 << sy);
            continue;
        }

        let allSame = true;
        const secStart = writePtr;

        for (let x = 0; x < 16; x++) {
            const xBase = (x << 12) | yStart;
            for (let z = 0; z < 16; z++) {
                const base = xBase | (z << 8);
                for (let ly = 0; ly < 16; ly++) {
                    const v = flat[base | ly];
                    _packVoxelTemp[writePtr++] = v;
                    if (v !== first) allSame = false;
                }
            }
        }

        if (allSame) {
            writePtr = secStart;
            if (first !== 0) {
                uniformMask |= (1 << sy);
                _uniformVoxelVals[sy] = first;
            }
        } else {
            dataMask |= (1 << sy);
        }
    }

    const out = new Uint16Array(VOXEL_HEADER_LEN + writePtr);
    out[0] = dataMask;
    out[1] = uniformMask;
    out.set(_uniformVoxelVals, 2);
    if (writePtr > 0) {
        out.set(_packVoxelTemp.subarray(0, writePtr), VOXEL_HEADER_LEN);
    }
    return out;
}

/**
 * 疎セクション Uint16Array をフラット Uint16Array(65536) へ高速展開する
 * @param {Uint16Array} packed
 * @param {Uint16Array|null} outFlat - 再利用スクラッチを渡すとゼロGCで展開
 */
export function unpackSparseVoxels(packed, outFlat = null) {
    const out = outFlat || new Uint16Array(TOTAL_CELLS);
    if (outFlat) out.fill(0);
    if (!packed || packed.length < VOXEL_HEADER_LEN) return out;

    const dataMask = packed[0];
    const uniformMask = packed[1];
    if (dataMask === 0 && uniformMask === 0) return out;

    let readPtr = VOXEL_HEADER_LEN;

    for (let sy = 0; sy < 16; sy++) {
        const bit = 1 << sy;
        const yStart = sy << 4;

        if ((uniformMask & bit) !== 0) {
            const val = packed[2 + sy];
            for (let x = 0; x < 16; x++) {
                const xBase = (x << 12) | yStart;
                for (let z = 0; z < 16; z++) {
                    const base = xBase | (z << 8);
                    out.fill(val, base, base + 16);
                }
            }
        } else if ((dataMask & bit) !== 0) {
            for (let x = 0; x < 16; x++) {
                const xBase = (x << 12) | yStart;
                for (let z = 0; z < 16; z++) {
                    const base = xBase | (z << 8);
                    out[base] = packed[readPtr];
                    out[base + 1] = packed[readPtr + 1];
                    out[base + 2] = packed[readPtr + 2];
                    out[base + 3] = packed[readPtr + 3];
                    out[base + 4] = packed[readPtr + 4];
                    out[base + 5] = packed[readPtr + 5];
                    out[base + 6] = packed[readPtr + 6];
                    out[base + 7] = packed[readPtr + 7];
                    out[base + 8] = packed[readPtr + 8];
                    out[base + 9] = packed[readPtr + 9];
                    out[base + 10] = packed[readPtr + 10];
                    out[base + 11] = packed[readPtr + 11];
                    out[base + 12] = packed[readPtr + 12];
                    out[base + 13] = packed[readPtr + 13];
                    out[base + 14] = packed[readPtr + 14];
                    out[base + 15] = packed[readPtr + 15];
                    readPtr += 16;
                }
            }
        }
    }

    return out;
}

/**
 * フラットライトマップ Uint8Array(65536) を疎セクション Uint8Array へ 1 パス圧縮する
 * （全空 0xF0 / 全暗闇 0x00 セクションを 0 バイト化し、約75〜80%削減）
 * @param {Uint8Array} flat
 * @param {number} skyUniformFromSy - このセクション番号以上を全空(0xF0)均一として走査省略（既定16=省略なし）
 */
export function packSparseLight(flat, skyUniformFromSy = 16) {
    let dataMask = 0;
    let uniformMask = 0;
    let writePtr = 0;
    _uniformLightVals.fill(0);

    const limitSy = skyUniformFromSy < 16 ? (skyUniformFromSy < 0 ? 0 : (skyUniformFromSy | 0)) : 16;
    const v32 = (flat.byteOffset === 0 && (flat.byteLength & 3) === 0)
        ? new Uint32Array(flat.buffer, 0, TOTAL_CELLS >>> 2)
        : null;

    for (let sy = 0; sy < limitSy; sy++) {
        const yStart = sy << 4;
        const first = flat[yStart];

        // 均一セクション (0xF0 / 0x00 等) を 32bit×4 単位で高速判定し、非均一時は分岐なし 32bit コピー
        if (v32) {
            const first32 = (first | (first << 8) | (first << 16) | (first << 24)) >>> 0;
            const y32Start = sy << 2;
            let allSame32 = true;
            outerL: for (let x = 0; x < 16; x++) {
                const x32 = (x << 10) | y32Start;
                for (let z = 0; z < 16; z++) {
                    const b32 = x32 | (z << 6);
                    if (
                        v32[b32] !== first32 ||
                        v32[b32 + 1] !== first32 ||
                        v32[b32 + 2] !== first32 ||
                        v32[b32 + 3] !== first32
                    ) {
                        allSame32 = false;
                        break outerL;
                    }
                }
            }
            if (allSame32) {
                if (first !== 0) {
                    uniformMask |= (1 << sy);
                    _uniformLightVals[sy] = first;
                }
                continue;
            }

            let dst32 = writePtr >>> 2;
            for (let x = 0; x < 16; x++) {
                const x32 = (x << 10) | y32Start;
                for (let z = 0; z < 16; z++) {
                    const b32 = x32 | (z << 6);
                    _packLightTemp32[dst32] = v32[b32];
                    _packLightTemp32[dst32 + 1] = v32[b32 + 1];
                    _packLightTemp32[dst32 + 2] = v32[b32 + 2];
                    _packLightTemp32[dst32 + 3] = v32[b32 + 3];
                    dst32 += 4;
                }
            }
            writePtr += SECTION_CELLS;
            dataMask |= (1 << sy);
            continue;
        }

        let allSame = true;
        const secStart = writePtr;

        for (let x = 0; x < 16; x++) {
            const xBase = (x << 12) | yStart;
            for (let z = 0; z < 16; z++) {
                const base = xBase | (z << 8);
                for (let ly = 0; ly < 16; ly++) {
                    const v = flat[base | ly];
                    _packLightTemp[writePtr++] = v;
                    if (v !== first) allSame = false;
                }
            }
        }

        if (allSame) {
            writePtr = secStart;
            if (first !== 0) {
                uniformMask |= (1 << sy);
                _uniformLightVals[sy] = first;
            }
        } else {
            dataMask |= (1 << sy);
        }
    }

    // ブロック光が届かない上空セクションは走査なしで全空(0xF0)均一として直登録
    for (let sy = limitSy; sy < 16; sy++) {
        uniformMask |= (1 << sy);
        _uniformLightVals[sy] = 0xF0;
    }

    const out = new Uint8Array(LIGHT_HEADER_LEN + writePtr);
    out[0] = dataMask & 255;
    out[1] = (dataMask >>> 8) & 255;
    out[2] = uniformMask & 255;
    out[3] = (uniformMask >>> 8) & 255;
    out.set(_uniformLightVals, 4);
    if (writePtr > 0) {
        out.set(_packLightTemp.subarray(0, writePtr), LIGHT_HEADER_LEN);
    }
    return out;
}

/**
 * 疎セクションライトマップ Uint8Array をフラット Uint8Array(65536) へ高速展開する
 */
export function unpackSparseLight(packed, outFlat = null) {
    const out = outFlat || new Uint8Array(TOTAL_CELLS);
    if (outFlat) out.fill(0);
    if (!packed || packed.length < LIGHT_HEADER_LEN) return out;

    const dataMask = packed[0] | (packed[1] << 8);
    const uniformMask = packed[2] | (packed[3] << 8);
    if (dataMask === 0 && uniformMask === 0) return out;

    let readPtr = LIGHT_HEADER_LEN;

    for (let sy = 0; sy < 16; sy++) {
        const bit = 1 << sy;
        const yStart = sy << 4;

        if ((uniformMask & bit) !== 0) {
            const val = packed[4 + sy];
            for (let x = 0; x < 16; x++) {
                const xBase = (x << 12) | yStart;
                for (let z = 0; z < 16; z++) {
                    const base = xBase | (z << 8);
                    out.fill(val, base, base + 16);
                }
            }
        } else if ((dataMask & bit) !== 0) {
            for (let x = 0; x < 16; x++) {
                const xBase = (x << 12) | yStart;
                for (let z = 0; z < 16; z++) {
                    const base = xBase | (z << 8);
                    out[base] = packed[readPtr];
                    out[base + 1] = packed[readPtr + 1];
                    out[base + 2] = packed[readPtr + 2];
                    out[base + 3] = packed[readPtr + 3];
                    out[base + 4] = packed[readPtr + 4];
                    out[base + 5] = packed[readPtr + 5];
                    out[base + 6] = packed[readPtr + 6];
                    out[base + 7] = packed[readPtr + 7];
                    out[base + 8] = packed[readPtr + 8];
                    out[base + 9] = packed[readPtr + 9];
                    out[base + 10] = packed[readPtr + 10];
                    out[base + 11] = packed[readPtr + 11];
                    out[base + 12] = packed[readPtr + 12];
                    out[base + 13] = packed[readPtr + 13];
                    out[base + 14] = packed[readPtr + 14];
                    out[base + 15] = packed[readPtr + 15];
                    readPtr += 16;
                }
            }
        }
    }

    return out;
}