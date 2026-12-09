"use strict";

/* ======================================================
   【8x8 バイオーム色ブレンド 共通モジュール】(biomes/biome_blender.js)
   - Three.js 非依存のため、メインスレッド(script.js) と
     Web Worker(world/mesh_worker.js) で 100% 同一アルゴリズムを共有
   - 24x24 バイオームID配列 -> 17x17 頂点カラー (草/葉/水) + 16x16 純粋判定
   - 水平8マス累積 + 垂直8マス累積の分離ボックスフィルタ (>> 6 除算ゼロ)
   ====================================================== */

// 8x8 分離ボックスフィルタ用の再利用水平和バッファ (24行 x 17列 x 3ch・ゼロGC)
const _bhGrass = new Uint16Array(24 * 17 * 3);
const _bhFoliage = new Uint16Array(24 * 17 * 3);
const _bhWater = new Uint16Array(24 * 17 * 3);

/**
 * 24x24 バイオームID配列からチャンク内のバイオーム着色テーブルを計算する
 * @param {Uint8Array} area24 - 24x24 バイオームID配列 (576要素)
 * @param {Uint8Array} grassPalette - バイオーム別草色パレット (BIOME_COUNT * 3)
 * @param {Uint8Array} foliagePalette - バイオーム別葉色パレット (BIOME_COUNT * 3)
 * @param {Uint8Array} waterPalette - バイオーム別水色パレット (BIOME_COUNT * 3)
 * @param {object} out - 出力先バッファ群 { ids, pureFlags, grassVerts, foliageVerts, waterVerts, grassCell?, foliageCell?, waterCell? }
 * @param {boolean} fillUniformArrays - true の場合、単一バイオームでも pureFlags / verts / cell 配列を埋める（メインスレッドキャッシュ用）
 * @returns {boolean} 単一バイオーム (isUniform) なら true
 */
export function blendBiomeArea24(
    area24,
    grassPalette,
    foliagePalette,
    waterPalette,
    out,
    fillUniformArrays = false
) {
    const {
        ids,
        pureFlags,
        grassVerts,
        foliageVerts,
        waterVerts,
        grassCell = null,
        foliageCell = null,
        waterCell = null
    } = out;

    const maxB = (grassPalette.length / 3) | 0;
    const rawFirst = area24[0] | 0;
    const firstId = rawFirst < maxB ? rawFirst : 0;

    let allSame = true;
    for (let i = 1; i < 576; i++) {
        if ((area24[i] | 0) !== rawFirst) {
            allSame = false;
            break;
        }
    }

    if (allSame) {
        ids.fill(firstId);
        if (fillUniformArrays) {
            if (pureFlags) pureFlags.fill(1);
            const p3 = firstId * 3;
            const gr = grassPalette[p3], gg = grassPalette[p3 + 1], gb = grassPalette[p3 + 2];
            const fr = foliagePalette[p3], fg = foliagePalette[p3 + 1], fb = foliagePalette[p3 + 2];
            const wr = waterPalette[p3], wg = waterPalette[p3 + 1], wb = waterPalette[p3 + 2];

            for (let i = 0; i < 289 * 3; i += 3) {
                grassVerts[i] = gr; grassVerts[i + 1] = gg; grassVerts[i + 2] = gb;
                foliageVerts[i] = fr; foliageVerts[i + 1] = fg; foliageVerts[i + 2] = fb;
                waterVerts[i] = wr; waterVerts[i + 1] = wg; waterVerts[i + 2] = wb;
            }
            if (grassCell && foliageCell && waterCell) {
                for (let i = 0; i < 256 * 3; i += 3) {
                    grassCell[i] = gr; grassCell[i + 1] = gg; grassCell[i + 2] = gb;
                    foliageCell[i] = fr; foliageCell[i + 1] = fg; foliageCell[i + 2] = fb;
                    waterCell[i] = wr; waterCell[i + 1] = wg; waterCell[i + 2] = wb;
                }
            }
        }
        return true;
    }

    // 1. 水平8マス累積 (24行 x 17列)
    for (let rz = 0; rz < 24; rz++) {
        const aRow = rz * 24;
        let gr = 0, gg = 0, gb = 0, fr = 0, fg = 0, fb = 0, wr = 0, wg = 0, wb = 0;
        for (let rx = 0; rx < 8; rx++) {
            const bid = area24[aRow + rx] | 0;
            const nb = (bid < maxB ? bid : 0) * 3;
            gr += grassPalette[nb]; gg += grassPalette[nb + 1]; gb += grassPalette[nb + 2];
            fr += foliagePalette[nb]; fg += foliagePalette[nb + 1]; fb += foliagePalette[nb + 2];
            wr += waterPalette[nb]; wg += waterPalette[nb + 1]; wb += waterPalette[nb + 2];
        }
        let hOff = (rz * 17) * 3;
        _bhGrass[hOff] = gr; _bhGrass[hOff + 1] = gg; _bhGrass[hOff + 2] = gb;
        _bhFoliage[hOff] = fr; _bhFoliage[hOff + 1] = fg; _bhFoliage[hOff + 2] = fb;
        _bhWater[hOff] = wr; _bhWater[hOff + 1] = wg; _bhWater[hOff + 2] = wb;

        for (let vx = 1; vx < 17; vx++) {
            const rId = area24[aRow + vx - 1] | 0;
            const aId = area24[aRow + vx + 7] | 0;
            const remB = (rId < maxB ? rId : 0) * 3;
            const addB = (aId < maxB ? aId : 0) * 3;
            gr += grassPalette[addB] - grassPalette[remB];
            gg += grassPalette[addB + 1] - grassPalette[remB + 1];
            gb += grassPalette[addB + 2] - grassPalette[remB + 2];
            fr += foliagePalette[addB] - foliagePalette[remB];
            fg += foliagePalette[addB + 1] - foliagePalette[remB + 1];
            fb += foliagePalette[addB + 2] - foliagePalette[remB + 2];
            wr += waterPalette[addB] - waterPalette[remB];
            wg += waterPalette[addB + 1] - waterPalette[remB + 1];
            wb += waterPalette[addB + 2] - waterPalette[remB + 2];
            hOff += 3;
            _bhGrass[hOff] = gr; _bhGrass[hOff + 1] = gg; _bhGrass[hOff + 2] = gb;
            _bhFoliage[hOff] = fr; _bhFoliage[hOff + 1] = fg; _bhFoliage[hOff + 2] = fb;
            _bhWater[hOff] = wr; _bhWater[hOff + 1] = wg; _bhWater[hOff + 2] = wb;
        }
    }

    // 2. 垂直8マス累積 -> 17x17 頂点カラー (>> 6 で除算ゼロ)
    for (let vx = 0; vx < 17; vx++) {
        let gr = 0, gg = 0, gb = 0, fr = 0, fg = 0, fb = 0, wr = 0, wg = 0, wb = 0;
        for (let rz = 0; rz < 8; rz++) {
            const hOff = (rz * 17 + vx) * 3;
            gr += _bhGrass[hOff]; gg += _bhGrass[hOff + 1]; gb += _bhGrass[hOff + 2];
            fr += _bhFoliage[hOff]; fg += _bhFoliage[hOff + 1]; fb += _bhFoliage[hOff + 2];
            wr += _bhWater[hOff]; wg += _bhWater[hOff + 1]; wb += _bhWater[hOff + 2];
        }
        let vOff = vx * 3;
        grassVerts[vOff] = (gr + 32) >> 6; grassVerts[vOff + 1] = (gg + 32) >> 6; grassVerts[vOff + 2] = (gb + 32) >> 6;
        foliageVerts[vOff] = (fr + 32) >> 6; foliageVerts[vOff + 1] = (fg + 32) >> 6; foliageVerts[vOff + 2] = (fb + 32) >> 6;
        waterVerts[vOff] = (wr + 32) >> 6; waterVerts[vOff + 1] = (wg + 32) >> 6; waterVerts[vOff + 2] = (wb + 32) >> 6;

        for (let vz = 1; vz < 17; vz++) {
            const remOff = ((vz - 1) * 17 + vx) * 3;
            const addOff = ((vz + 7) * 17 + vx) * 3;
            gr += _bhGrass[addOff] - _bhGrass[remOff];
            gg += _bhGrass[addOff + 1] - _bhGrass[remOff + 1];
            gb += _bhGrass[addOff + 2] - _bhGrass[remOff + 2];
            fr += _bhFoliage[addOff] - _bhFoliage[remOff];
            fg += _bhFoliage[addOff + 1] - _bhFoliage[remOff + 1];
            fb += _bhFoliage[addOff + 2] - _bhFoliage[remOff + 2];
            wr += _bhWater[addOff] - _bhWater[remOff];
            wg += _bhWater[addOff + 1] - _bhWater[remOff + 1];
            wb += _bhWater[addOff + 2] - _bhWater[remOff + 2];

            vOff = (vz * 17 + vx) * 3;
            grassVerts[vOff] = (gr + 32) >> 6; grassVerts[vOff + 1] = (gg + 32) >> 6; grassVerts[vOff + 2] = (gb + 32) >> 6;
            foliageVerts[vOff] = (fr + 32) >> 6; foliageVerts[vOff + 1] = (fg + 32) >> 6; foliageVerts[vOff + 2] = (fb + 32) >> 6;
            waterVerts[vOff] = (wr + 32) >> 6; waterVerts[vOff + 1] = (wg + 32) >> 6; waterVerts[vOff + 2] = (wb + 32) >> 6;
        }
    }

    // 3. 16x16 セルID・純粋バイオーム判定・セル中心色（指定時のみ）
    const needCells = !!(grassCell && foliageCell && waterCell);
    for (let z = 0; z < 16; z++) {
        for (let x = 0; x < 16; x++) {
            const idx = (z << 4) | x;
            const rawId = area24[(z + 4) * 24 + (x + 4)] | 0;
            const cId = rawId < maxB ? rawId : 0;
            ids[idx] = cId;

            const v00 = (z * 17 + x) * 3;
            const v10 = v00 + 3;
            const v01 = ((z + 1) * 17 + x) * 3;
            const v11 = v01 + 3;

            if (needCells) {
                const c3 = idx * 3;
                grassCell[c3] = (grassVerts[v00] + grassVerts[v10] + grassVerts[v01] + grassVerts[v11] + 2) >> 2;
                grassCell[c3 + 1] = (grassVerts[v00 + 1] + grassVerts[v10 + 1] + grassVerts[v01 + 1] + grassVerts[v11 + 1] + 2) >> 2;
                grassCell[c3 + 2] = (grassVerts[v00 + 2] + grassVerts[v10 + 2] + grassVerts[v01 + 2] + grassVerts[v11 + 2] + 2) >> 2;

                foliageCell[c3] = (foliageVerts[v00] + foliageVerts[v10] + foliageVerts[v01] + foliageVerts[v11] + 2) >> 2;
                foliageCell[c3 + 1] = (foliageVerts[v00 + 1] + foliageVerts[v10 + 1] + foliageVerts[v01 + 1] + foliageVerts[v11 + 1] + 2) >> 2;
                foliageCell[c3 + 2] = (foliageVerts[v00 + 2] + foliageVerts[v10 + 2] + foliageVerts[v01 + 2] + foliageVerts[v11 + 2] + 2) >> 2;

                waterCell[c3] = (waterVerts[v00] + waterVerts[v10] + waterVerts[v01] + waterVerts[v11] + 2) >> 2;
                waterCell[c3 + 1] = (waterVerts[v00 + 1] + waterVerts[v10 + 1] + waterVerts[v01 + 1] + waterVerts[v11 + 1] + 2) >> 2;
                waterCell[c3 + 2] = (waterVerts[v00 + 2] + waterVerts[v10 + 2] + waterVerts[v01 + 2] + waterVerts[v11 + 2] + 2) >> 2;
            }

            if (pureFlags) {
                const p3 = cId * 3;
                const isPure =
                    grassVerts[v00] === grassPalette[p3] && grassVerts[v00 + 1] === grassPalette[p3 + 1] && grassVerts[v00 + 2] === grassPalette[p3 + 2] &&
                    grassVerts[v10] === grassPalette[p3] && grassVerts[v10 + 1] === grassPalette[p3 + 1] && grassVerts[v10 + 2] === grassPalette[p3 + 2] &&
                    grassVerts[v01] === grassPalette[p3] && grassVerts[v01 + 1] === grassPalette[p3 + 1] && grassVerts[v01 + 2] === grassPalette[p3 + 2] &&
                    grassVerts[v11] === grassPalette[p3] && grassVerts[v11 + 1] === grassPalette[p3 + 1] && grassVerts[v11 + 2] === grassPalette[p3 + 2] &&
                    foliageVerts[v00] === foliagePalette[p3] && foliageVerts[v00 + 1] === foliagePalette[p3 + 1] && foliageVerts[v00 + 2] === foliagePalette[p3 + 2] &&
                    foliageVerts[v10] === foliagePalette[p3] && foliageVerts[v10 + 1] === foliagePalette[p3 + 1] && foliageVerts[v10 + 2] === foliagePalette[p3 + 2] &&
                    foliageVerts[v01] === foliagePalette[p3] && foliageVerts[v01 + 1] === foliagePalette[p3 + 1] && foliageVerts[v01 + 2] === foliagePalette[p3 + 2] &&
                    foliageVerts[v11] === foliagePalette[p3] && foliageVerts[v11 + 1] === foliagePalette[p3 + 1] && foliageVerts[v11 + 2] === foliagePalette[p3 + 2] &&
                    waterVerts[v00] === waterPalette[p3] && waterVerts[v00 + 1] === waterPalette[p3 + 1] && waterVerts[v00 + 2] === waterPalette[p3 + 2] &&
                    waterVerts[v10] === waterPalette[p3] && waterVerts[v10 + 1] === waterPalette[p3 + 1] && waterVerts[v10 + 2] === waterPalette[p3 + 2] &&
                    waterVerts[v01] === waterPalette[p3] && waterVerts[v01 + 1] === waterPalette[p3 + 1] && waterVerts[v01 + 2] === waterPalette[p3 + 2] &&
                    waterVerts[v11] === waterPalette[p3] && waterVerts[v11 + 1] === waterPalette[p3 + 1] && waterVerts[v11 + 2] === waterPalette[p3 + 2];
                pureFlags[idx] = isPure ? 1 : 0;
            }
        }
    }

    return false;
}