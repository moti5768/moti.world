"use strict";

/* ======================================================
   【チャンクメッシャー共通計算コア】(world/mesher_core.js)
   - Three.js 非依存のため、メインスレッド(chunk_mesher.js) と
     Web Worker(mesh_worker.js) で 100% 同一の AO / Smooth Light 計算を共有
   ====================================================== */

const STRIDE_Z = 256;
const STRIDE_X = 4096;

export const AO_BIT_BOTTOM = 1;
export const AO_BIT_TOP = 2;

export const FACE_FW = new Float32Array([0.8, 0.8, 1.0, 0.5, 0.65, 0.65]);
export const LIQUID_HEIGHTS = new Float32Array([0.0, 0.12, 0.22, 0.33, 0.44, 0.55, 0.66, 0.77, 0.88, 1.0]);
export const AO_CURVE = new Float32Array([0.58, 0.72, 0.86, 1.0]);

/**
 * Java Edition Ambient Occlusion (4頂点 × 2bit = 8bitパック) を算出
 * 内部セルは voxelData 直読みで高速化し、チャンク境界のみ isAOBlocked へフォールバックする
 */
export function computeFaceAOPackCore(faceIdx, x, y, z, voxelData, aoBitsTable, allowInnerFast, isAOBlocked) {
    let s0a, s0b, c0, s1a, s1b, c1, s2a, s2b, c2, s3a, s3b, c3;

    if (allowInnerFast && aoBitsTable && x > 0 && x < 15 && z > 0 && z < 15 && y > 0 && y < 255) {
        const baseIdx = y | (z << 8) | (x << 12);

        if (faceIdx === 2) {
            const c = baseIdx + 1;
            const xm = (aoBitsTable[voxelData[c - STRIDE_X]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
            const xp = (aoBitsTable[voxelData[c + STRIDE_X]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
            const zm = (aoBitsTable[voxelData[c - STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
            const zp = (aoBitsTable[voxelData[c + STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
            s0a = xm; s0b = zp; c0 = (xm & zp) ? 1 : ((aoBitsTable[voxelData[c - STRIDE_X + STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
            s1a = xp; s1b = zp; c1 = (xp & zp) ? 1 : ((aoBitsTable[voxelData[c + STRIDE_X + STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
            s2a = xp; s2b = zm; c2 = (xp & zm) ? 1 : ((aoBitsTable[voxelData[c + STRIDE_X - STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
            s3a = xm; s3b = zm; c3 = (xm & zm) ? 1 : ((aoBitsTable[voxelData[c - STRIDE_X - STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
        } else if (faceIdx === 3) {
            const c = baseIdx - 1;
            const xm = (aoBitsTable[voxelData[c - STRIDE_X]] & AO_BIT_TOP) !== 0 ? 1 : 0;
            const xp = (aoBitsTable[voxelData[c + STRIDE_X]] & AO_BIT_TOP) !== 0 ? 1 : 0;
            const zm = (aoBitsTable[voxelData[c - STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0;
            const zp = (aoBitsTable[voxelData[c + STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0;
            s0a = xm; s0b = zm; c0 = (xm & zm) ? 1 : ((aoBitsTable[voxelData[c - STRIDE_X - STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
            s1a = xp; s1b = zm; c1 = (xp & zm) ? 1 : ((aoBitsTable[voxelData[c + STRIDE_X - STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
            s2a = xp; s2b = zp; c2 = (xp & zp) ? 1 : ((aoBitsTable[voxelData[c + STRIDE_X + STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
            s3a = xm; s3b = zp; c3 = (xm & zp) ? 1 : ((aoBitsTable[voxelData[c - STRIDE_X + STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
        } else if (faceIdx === 0) {
            const c = baseIdx + STRIDE_X;
            const ym = (aoBitsTable[voxelData[c - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0;
            const yp = (aoBitsTable[voxelData[c + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
            const zmBits = aoBitsTable[voxelData[c - STRIDE_Z]];
            const zpBits = aoBitsTable[voxelData[c + STRIDE_Z]];
            const zmB = (zmBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
            const zpB = (zpBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
            const zmT = (zmBits & AO_BIT_TOP) !== 0 ? 1 : 0;
            const zpT = (zpBits & AO_BIT_TOP) !== 0 ? 1 : 0;
            s0a = ym; s0b = zpB; c0 = (ym & zpB) ? 1 : ((aoBitsTable[voxelData[c - 1 + STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
            s1a = ym; s1b = zmB; c1 = (ym & zmB) ? 1 : ((aoBitsTable[voxelData[c - 1 - STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
            s2a = yp; s2b = zmT; c2 = (yp & zmT) ? 1 : ((aoBitsTable[voxelData[c + 1 - STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
            s3a = yp; s3b = zpT; c3 = (yp & zpT) ? 1 : ((aoBitsTable[voxelData[c + 1 + STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
        } else if (faceIdx === 1) {
            const c = baseIdx - STRIDE_X;
            const ym = (aoBitsTable[voxelData[c - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0;
            const yp = (aoBitsTable[voxelData[c + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
            const zmBits = aoBitsTable[voxelData[c - STRIDE_Z]];
            const zpBits = aoBitsTable[voxelData[c + STRIDE_Z]];
            const zmB = (zmBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
            const zpB = (zpBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
            const zmT = (zmBits & AO_BIT_TOP) !== 0 ? 1 : 0;
            const zpT = (zpBits & AO_BIT_TOP) !== 0 ? 1 : 0;
            s0a = ym; s0b = zmB; c0 = (ym & zmB) ? 1 : ((aoBitsTable[voxelData[c - 1 - STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
            s1a = ym; s1b = zpB; c1 = (ym & zpB) ? 1 : ((aoBitsTable[voxelData[c - 1 + STRIDE_Z]] & AO_BIT_TOP) !== 0 ? 1 : 0);
            s2a = yp; s2b = zpT; c2 = (yp & zpT) ? 1 : ((aoBitsTable[voxelData[c + 1 + STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
            s3a = yp; s3b = zmT; c3 = (yp & zmT) ? 1 : ((aoBitsTable[voxelData[c + 1 - STRIDE_Z]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
        } else if (faceIdx === 4) {
            const c = baseIdx + STRIDE_Z;
            const xmBits = aoBitsTable[voxelData[c - STRIDE_X]];
            const xpBits = aoBitsTable[voxelData[c + STRIDE_X]];
            const xmB = (xmBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
            const xpB = (xpBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
            const xmT = (xmBits & AO_BIT_TOP) !== 0 ? 1 : 0;
            const xpT = (xpBits & AO_BIT_TOP) !== 0 ? 1 : 0;
            const ym = (aoBitsTable[voxelData[c - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0;
            const yp = (aoBitsTable[voxelData[c + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
            s0a = xmB; s0b = ym; c0 = (xmB & ym) ? 1 : ((aoBitsTable[voxelData[c - STRIDE_X - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0);
            s1a = xpB; s1b = ym; c1 = (xpB & ym) ? 1 : ((aoBitsTable[voxelData[c + STRIDE_X - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0);
            s2a = xpT; s2b = yp; c2 = (xpT & yp) ? 1 : ((aoBitsTable[voxelData[c + STRIDE_X + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
            s3a = xmT; s3b = yp; c3 = (xmT & yp) ? 1 : ((aoBitsTable[voxelData[c - STRIDE_X + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
        } else {
            const c = baseIdx - STRIDE_Z;
            const xmBits = aoBitsTable[voxelData[c - STRIDE_X]];
            const xpBits = aoBitsTable[voxelData[c + STRIDE_X]];
            const xmB = (xmBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
            const xpB = (xpBits & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
            const xmT = (xmBits & AO_BIT_TOP) !== 0 ? 1 : 0;
            const xpT = (xpBits & AO_BIT_TOP) !== 0 ? 1 : 0;
            const ym = (aoBitsTable[voxelData[c - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0;
            const yp = (aoBitsTable[voxelData[c + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0;
            s0a = xpB; s0b = ym; c0 = (xpB & ym) ? 1 : ((aoBitsTable[voxelData[c + STRIDE_X - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0);
            s1a = xmB; s1b = ym; c1 = (xmB & ym) ? 1 : ((aoBitsTable[voxelData[c - STRIDE_X - 1]] & AO_BIT_TOP) !== 0 ? 1 : 0);
            s2a = xmT; s2b = yp; c2 = (xmT & yp) ? 1 : ((aoBitsTable[voxelData[c - STRIDE_X + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
            s3a = xpT; s3b = yp; c3 = (xpT & yp) ? 1 : ((aoBitsTable[voxelData[c + STRIDE_X + 1]] & AO_BIT_BOTTOM) !== 0 ? 1 : 0);
        }

        const ao0 = (s0a & s0b) ? 0 : (3 - (s0a + s0b + c0));
        const ao1 = (s1a & s1b) ? 0 : (3 - (s1a + s1b + c1));
        const ao2 = (s2a & s2b) ? 0 : (3 - (s2a + s2b + c2));
        const ao3 = (s3a & s3b) ? 0 : (3 - (s3a + s3b + c3));
        return ao0 | (ao1 << 2) | (ao2 << 4) | (ao3 << 6);
    }

    if (faceIdx === 2) {
        const ny = y + 1;
        const xm = isAOBlocked(x - 1, ny, z, AO_BIT_BOTTOM);
        const xp = isAOBlocked(x + 1, ny, z, AO_BIT_BOTTOM);
        const zm = isAOBlocked(x, ny, z - 1, AO_BIT_BOTTOM);
        const zp = isAOBlocked(x, ny, z + 1, AO_BIT_BOTTOM);
        s0a = xm; s0b = zp; c0 = (xm & zp) ? 1 : isAOBlocked(x - 1, ny, z + 1, AO_BIT_BOTTOM);
        s1a = xp; s1b = zp; c1 = (xp & zp) ? 1 : isAOBlocked(x + 1, ny, z + 1, AO_BIT_BOTTOM);
        s2a = xp; s2b = zm; c2 = (xp & zm) ? 1 : isAOBlocked(x + 1, ny, z - 1, AO_BIT_BOTTOM);
        s3a = xm; s3b = zm; c3 = (xm & zm) ? 1 : isAOBlocked(x - 1, ny, z - 1, AO_BIT_BOTTOM);
    } else if (faceIdx === 3) {
        const ny = y - 1;
        const xm = isAOBlocked(x - 1, ny, z, AO_BIT_TOP);
        const xp = isAOBlocked(x + 1, ny, z, AO_BIT_TOP);
        const zm = isAOBlocked(x, ny, z - 1, AO_BIT_TOP);
        const zp = isAOBlocked(x, ny, z + 1, AO_BIT_TOP);
        s0a = xm; s0b = zm; c0 = (xm & zm) ? 1 : isAOBlocked(x - 1, ny, z - 1, AO_BIT_TOP);
        s1a = xp; s1b = zm; c1 = (xp & zm) ? 1 : isAOBlocked(x + 1, ny, z - 1, AO_BIT_TOP);
        s2a = xp; s2b = zp; c2 = (xp & zp) ? 1 : isAOBlocked(x + 1, ny, z + 1, AO_BIT_TOP);
        s3a = xm; s3b = zp; c3 = (xm & zp) ? 1 : isAOBlocked(x - 1, ny, z + 1, AO_BIT_TOP);
    } else if (faceIdx === 0) {
        const nx = x + 1;
        const ym = isAOBlocked(nx, y - 1, z, AO_BIT_TOP);
        const yp = isAOBlocked(nx, y + 1, z, AO_BIT_BOTTOM);
        const zmB = isAOBlocked(nx, y, z - 1, AO_BIT_BOTTOM);
        const zpB = isAOBlocked(nx, y, z + 1, AO_BIT_BOTTOM);
        const zmT = isAOBlocked(nx, y, z - 1, AO_BIT_TOP);
        const zpT = isAOBlocked(nx, y, z + 1, AO_BIT_TOP);
        s0a = ym; s0b = zpB; c0 = (ym & zpB) ? 1 : isAOBlocked(nx, y - 1, z + 1, AO_BIT_TOP);
        s1a = ym; s1b = zmB; c1 = (ym & zmB) ? 1 : isAOBlocked(nx, y - 1, z - 1, AO_BIT_TOP);
        s2a = yp; s2b = zmT; c2 = (yp & zmT) ? 1 : isAOBlocked(nx, y + 1, z - 1, AO_BIT_BOTTOM);
        s3a = yp; s3b = zpT; c3 = (yp & zpT) ? 1 : isAOBlocked(nx, y + 1, z + 1, AO_BIT_BOTTOM);
    } else if (faceIdx === 1) {
        const nx = x - 1;
        const ym = isAOBlocked(nx, y - 1, z, AO_BIT_TOP);
        const yp = isAOBlocked(nx, y + 1, z, AO_BIT_BOTTOM);
        const zmB = isAOBlocked(nx, y, z - 1, AO_BIT_BOTTOM);
        const zpB = isAOBlocked(nx, y, z + 1, AO_BIT_BOTTOM);
        const zmT = isAOBlocked(nx, y, z - 1, AO_BIT_TOP);
        const zpT = isAOBlocked(nx, y, z + 1, AO_BIT_TOP);
        s0a = ym; s0b = zmB; c0 = (ym & zmB) ? 1 : isAOBlocked(nx, y - 1, z - 1, AO_BIT_TOP);
        s1a = ym; s1b = zpB; c1 = (ym & zpB) ? 1 : isAOBlocked(nx, y - 1, z + 1, AO_BIT_TOP);
        s2a = yp; s2b = zpT; c2 = (yp & zpT) ? 1 : isAOBlocked(nx, y + 1, z + 1, AO_BIT_BOTTOM);
        s3a = yp; s3b = zmT; c3 = (yp & zmT) ? 1 : isAOBlocked(nx, y + 1, z - 1, AO_BIT_BOTTOM);
    } else if (faceIdx === 4) {
        const nz = z + 1;
        const xmB = isAOBlocked(x - 1, y, nz, AO_BIT_BOTTOM);
        const xpB = isAOBlocked(x + 1, y, nz, AO_BIT_BOTTOM);
        const xmT = isAOBlocked(x - 1, y, nz, AO_BIT_TOP);
        const xpT = isAOBlocked(x + 1, y, nz, AO_BIT_TOP);
        const ym = isAOBlocked(x, y - 1, nz, AO_BIT_TOP);
        const yp = isAOBlocked(x, y + 1, nz, AO_BIT_BOTTOM);
        s0a = xmB; s0b = ym; c0 = (xmB & ym) ? 1 : isAOBlocked(x - 1, y - 1, nz, AO_BIT_TOP);
        s1a = xpB; s1b = ym; c1 = (xpB & ym) ? 1 : isAOBlocked(x + 1, y - 1, nz, AO_BIT_TOP);
        s2a = xpT; s2b = yp; c2 = (xpT & yp) ? 1 : isAOBlocked(x + 1, y + 1, nz, AO_BIT_BOTTOM);
        s3a = xmT; s3b = yp; c3 = (xmT & yp) ? 1 : isAOBlocked(x - 1, y + 1, nz, AO_BIT_BOTTOM);
    } else {
        const nz = z - 1;
        const xmB = isAOBlocked(x - 1, y, nz, AO_BIT_BOTTOM);
        const xpB = isAOBlocked(x + 1, y, nz, AO_BIT_BOTTOM);
        const xmT = isAOBlocked(x - 1, y, nz, AO_BIT_TOP);
        const xpT = isAOBlocked(x + 1, y, nz, AO_BIT_TOP);
        const ym = isAOBlocked(x, y - 1, nz, AO_BIT_TOP);
        const yp = isAOBlocked(x, y + 1, nz, AO_BIT_BOTTOM);
        s0a = xpB; s0b = ym; c0 = (xpB & ym) ? 1 : isAOBlocked(x + 1, y - 1, nz, AO_BIT_TOP);
        s1a = xmB; s1b = ym; c1 = (xmB & ym) ? 1 : isAOBlocked(x - 1, y - 1, nz, AO_BIT_TOP);
        s2a = xmT; s2b = yp; c2 = (xmT & yp) ? 1 : isAOBlocked(x - 1, y + 1, nz, AO_BIT_BOTTOM);
        s3a = xpT; s3b = yp; c3 = (xpT & yp) ? 1 : isAOBlocked(x + 1, y + 1, nz, AO_BIT_BOTTOM);
    }

    const ao0 = (s0a & s0b) ? 0 : (3 - (s0a + s0b + c0));
    const ao1 = (s1a & s1b) ? 0 : (3 - (s1a + s1b + c1));
    const ao2 = (s2a & s2b) ? 0 : (3 - (s2a + s2b + c2));
    const ao3 = (s3a & s3b) ? 0 : (3 - (s3a + s3b + c3));
    return ao0 | (ao1 << 2) | (ao2 << 4) | (ao3 << 6);
}

/**
 * 階段・ハーフブロック・横向き原木などカスタム形状の 1 頂点に対する AO (0..3) を算出
 */
export function computeCustomVertexAOCore(x, y, z, vx, vy, vz, wdx, wdy, wdz, isStairs, isAOBlocked) {
    const isOuter = (
        (wdx > 0 && vx >= 0.999) || (wdx < 0 && vx <= 0.001) ||
        (wdy > 0 && vy >= 0.999) || (wdy < 0 && vy <= 0.001) ||
        (wdz > 0 && vz >= 0.999) || (wdz < 0 && vz <= 0.001)
    );
    const ox = (wdx !== 0) ? 0 : (vx <= 0.01 ? -1 : (vx >= 0.99 ? 1 : 0));
    const oy = (wdy !== 0) ? 0 : (vy <= 0.01 ? -1 : (vy >= 0.99 ? 1 : 0));
    const oz = (wdz !== 0) ? 0 : (vz <= 0.01 ? -1 : (vz >= 0.99 ? 1 : 0));

    if (isOuter) {
        const nx = x + wdx;
        const ny = y + wdy;
        const nz = z + wdz;
        if (wdy !== 0) {
            const mask = (wdy > 0) ? AO_BIT_BOTTOM : AO_BIT_TOP;
            const s1 = (ox !== 0) ? isAOBlocked(nx + ox, ny, nz, mask) : 0;
            const s2 = (oz !== 0) ? isAOBlocked(nx, ny, nz + oz, mask) : 0;
            const c = (ox !== 0 && oz !== 0) ? ((s1 & s2) ? 1 : isAOBlocked(nx + ox, ny, nz + oz, mask)) : 0;
            return (s1 & s2) ? 0 : (3 - (s1 + s2 + c));
        }
        const hMask = (vy <= 0.51) ? AO_BIT_BOTTOM : AO_BIT_TOP;
        const vMask = (oy < 0) ? AO_BIT_TOP : AO_BIT_BOTTOM;
        if (wdx !== 0) {
            const s1 = (oy !== 0) ? isAOBlocked(nx, ny + oy, nz, vMask) : 0;
            const s2 = (oz !== 0) ? isAOBlocked(nx, ny, nz + oz, hMask) : 0;
            const c = (oy !== 0 && oz !== 0) ? ((s1 & s2) ? 1 : isAOBlocked(nx, ny + oy, nz + oz, vMask)) : 0;
            return (s1 & s2) ? 0 : (3 - (s1 + s2 + c));
        } else {
            const s1 = (oy !== 0) ? isAOBlocked(nx, ny + oy, nz, vMask) : 0;
            const s2 = (ox !== 0) ? isAOBlocked(nx + ox, ny, nz, hMask) : 0;
            const c = (oy !== 0 && ox !== 0) ? ((s1 & s2) ? 1 : isAOBlocked(nx + ox, ny + oy, nz, vMask)) : 0;
            return (s1 & s2) ? 0 : (3 - (s1 + s2 + c));
        }
    }

    let occ = 0;
    if (wdy !== 0) {
        const sideMask = (wdy > 0) ? AO_BIT_TOP : AO_BIT_BOTTOM;
        const s1 = (ox !== 0) ? isAOBlocked(x + ox, y, z, sideMask) : 0;
        const s2 = (oz !== 0) ? isAOBlocked(x, y, z + oz, sideMask) : 0;
        const c = (ox !== 0 && oz !== 0) ? ((s1 & s2) ? 1 : isAOBlocked(x + ox, y, z + oz, sideMask)) : 0;
        occ = (s1 & s2) ? 3 : (s1 + s2 + c);
        if (isStairs && ((vx > 0.45 && vx < 0.55) || (vz > 0.45 && vz < 0.55))) occ += 1;
    } else {
        const hMask = (vy <= 0.51) ? AO_BIT_BOTTOM : AO_BIT_TOP;
        const vMask = (oy < 0) ? AO_BIT_TOP : AO_BIT_BOTTOM;
        const s1 = (oy !== 0) ? isAOBlocked(x, y + oy, z, vMask) : 0;
        const s2 = (wdx !== 0)
            ? ((oz !== 0) ? isAOBlocked(x, y, z + oz, hMask) : 0)
            : ((ox !== 0) ? isAOBlocked(x + ox, y, z, hMask) : 0);
        occ = s1 + s2;
        if (isStairs && vy > 0.45 && vy < 0.55) occ += 1;
    }
    return occ >= 3 ? 0 : (3 - occ);
}

/**
 * 4頂点の Smooth Lighting 平均値を算出し outSmoothS / outSmoothB へ書き込む
 * @returns {boolean} 周囲8マスに輝度差があれば true（均一なら false で通常 Greedy へ流す）
 */
export function computeFaceSmoothLightsCore(
    faceIdx, x, y, z, centerLight,
    isOpaqueAt, getLightAt, lightLevelFactors,
    outSmoothS, outSmoothB
) {
    let nx = x, ny = y, nz = z;
    let ux = 0, uy = 0, uz = 0;
    let vx = 0, vy = 0, vz = 0;
    if (faceIdx === 2) {
        ny = y + 1; ux = 1; vz = -1;
    } else if (faceIdx === 3) {
        ny = y - 1; ux = 1; vz = 1;
    } else if (faceIdx === 0) {
        nx = x + 1; uz = -1; vy = 1;
    } else if (faceIdx === 1) {
        nx = x - 1; uz = 1; vy = 1;
    } else if (faceIdx === 4) {
        nz = z + 1; ux = 1; vy = 1;
    } else {
        nz = z - 1; ux = -1; vy = 1;
    }

    const opUm = isOpaqueAt(nx - ux, ny - uy, nz - uz);
    const opUp = isOpaqueAt(nx + ux, ny + uy, nz + uz);
    const opVm = isOpaqueAt(nx - vx, ny - vy, nz - vz);
    const opVp = isOpaqueAt(nx + vx, ny + vy, nz + vz);

    const lUm = opUm ? centerLight : getLightAt(nx - ux, ny - uy, nz - uz, centerLight);
    const lUp = opUp ? centerLight : getLightAt(nx + ux, ny + uy, nz + uz, centerLight);
    const lVm = opVm ? centerLight : getLightAt(nx - vx, ny - vy, nz - vz, centerLight);
    const lVp = opVp ? centerLight : getLightAt(nx + vx, ny + vy, nz + vz, centerLight);

    const lC0 = ((opUm && opVm) || isOpaqueAt(nx - ux - vx, ny - uy - vy, nz - uz - vz))
        ? centerLight : getLightAt(nx - ux - vx, ny - uy - vy, nz - uz - vz, centerLight);
    const lC1 = ((opUp && opVm) || isOpaqueAt(nx + ux - vx, ny + uy - vy, nz + uz - vz))
        ? centerLight : getLightAt(nx + ux - vx, ny + uy - vy, nz + uz - vz, centerLight);
    const lC2 = ((opUp && opVp) || isOpaqueAt(nx + ux + vx, ny + uy + vy, nz + uz + vz))
        ? centerLight : getLightAt(nx + ux + vx, ny + uy + vy, nz + uz + vz, centerLight);
    const lC3 = ((opUm && opVp) || isOpaqueAt(nx - ux + vx, ny - uy + vy, nz - uz + vz))
        ? centerLight : getLightAt(nx - ux + vx, ny - uy + vy, nz - uz + vz, centerLight);

    if (
        lUm === centerLight && lUp === centerLight && lVm === centerLight && lVp === centerLight &&
        lC0 === centerLight && lC1 === centerLight && lC2 === centerLight && lC3 === centerLight
    ) {
        return false;
    }

    const cS = lightLevelFactors[(centerLight >> 4) & 15];
    const cB = lightLevelFactors[centerLight & 15];
    const sUm = lightLevelFactors[(lUm >> 4) & 15], bUm = lightLevelFactors[lUm & 15];
    const sUp = lightLevelFactors[(lUp >> 4) & 15], bUp = lightLevelFactors[lUp & 15];
    const sVm = lightLevelFactors[(lVm >> 4) & 15], bVm = lightLevelFactors[lVm & 15];
    const sVp = lightLevelFactors[(lVp >> 4) & 15], bVp = lightLevelFactors[lVp & 15];

    let v;
    v = ((cS + sUm + sVm + lightLevelFactors[(lC0 >> 4) & 15]) * 63.75 + 0.5) | 0; outSmoothS[0] = v > 255 ? 255 : v;
    v = ((cB + bUm + bVm + lightLevelFactors[lC0 & 15]) * 63.75 + 0.5) | 0; outSmoothB[0] = v > 255 ? 255 : v;
    v = ((cS + sUp + sVm + lightLevelFactors[(lC1 >> 4) & 15]) * 63.75 + 0.5) | 0; outSmoothS[1] = v > 255 ? 255 : v;
    v = ((cB + bUp + bVm + lightLevelFactors[lC1 & 15]) * 63.75 + 0.5) | 0; outSmoothB[1] = v > 255 ? 255 : v;
    v = ((cS + sUp + sVp + lightLevelFactors[(lC2 >> 4) & 15]) * 63.75 + 0.5) | 0; outSmoothS[2] = v > 255 ? 255 : v;
    v = ((cB + bUp + bVp + lightLevelFactors[lC2 & 15]) * 63.75 + 0.5) | 0; outSmoothB[2] = v > 255 ? 255 : v;
    v = ((cS + sUm + sVp + lightLevelFactors[(lC3 >> 4) & 15]) * 63.75 + 0.5) | 0; outSmoothS[3] = v > 255 ? 255 : v;
    v = ((cB + bUm + bVp + lightLevelFactors[lC3 & 15]) * 63.75 + 0.5) | 0; outSmoothB[3] = v > 255 ? 255 : v;
    return true;
}

/**
 * 1クワッド(4頂点)分のバイオーム着色カラーを bCol (Uint8Array) へ書き込む共通関数
 */
export function writeFaceBiomeColorCore(bCol, p0, faceIdx, biomeIdx, lx, lz, verts, palette) {
    if (biomeIdx === 15 && verts) {
        let k0, k1, k2, k3;
        if (faceIdx === 2) {
            k0 = ((lz + 1) * 17 + lx) * 3;
            k1 = ((lz + 1) * 17 + (lx + 1)) * 3;
            k2 = (lz * 17 + (lx + 1)) * 3;
            k3 = (lz * 17 + lx) * 3;
        } else if (faceIdx === 3) {
            k0 = (lz * 17 + lx) * 3;
            k1 = (lz * 17 + (lx + 1)) * 3;
            k2 = ((lz + 1) * 17 + (lx + 1)) * 3;
            k3 = ((lz + 1) * 17 + lx) * 3;
        } else if (faceIdx === 0) {
            k0 = ((lz + 1) * 17 + (lx + 1)) * 3;
            k1 = (lz * 17 + (lx + 1)) * 3;
            k2 = k1;
            k3 = k0;
        } else if (faceIdx === 1) {
            k0 = (lz * 17 + lx) * 3;
            k1 = ((lz + 1) * 17 + lx) * 3;
            k2 = k1;
            k3 = k0;
        } else if (faceIdx === 4) {
            k0 = ((lz + 1) * 17 + lx) * 3;
            k1 = ((lz + 1) * 17 + (lx + 1)) * 3;
            k2 = k1;
            k3 = k0;
        } else {
            k0 = (lz * 17 + (lx + 1)) * 3;
            k1 = (lz * 17 + lx) * 3;
            k2 = k1;
            k3 = k0;
        }
        bCol[p0] = verts[k0]; bCol[p0 + 1] = verts[k0 + 1]; bCol[p0 + 2] = verts[k0 + 2];
        bCol[p0 + 3] = verts[k1]; bCol[p0 + 4] = verts[k1 + 1]; bCol[p0 + 5] = verts[k1 + 2];
        bCol[p0 + 6] = verts[k2]; bCol[p0 + 7] = verts[k2 + 1]; bCol[p0 + 8] = verts[k2 + 2];
        bCol[p0 + 9] = verts[k3]; bCol[p0 + 10] = verts[k3 + 1]; bCol[p0 + 11] = verts[k3 + 2];
        return;
    }

    let br = 255, bg = 255, bb = 255;
    if (biomeIdx > 0 && biomeIdx < 15 && palette) {
        const pi = (biomeIdx - 1) * 3;
        if (pi + 2 < palette.length) {
            br = palette[pi];
            bg = palette[pi + 1];
            bb = palette[pi + 2];
        }
    }
    bCol[p0] = br; bCol[p0 + 1] = bg; bCol[p0 + 2] = bb;
    bCol[p0 + 3] = br; bCol[p0 + 4] = bg; bCol[p0 + 5] = bb;
    bCol[p0 + 6] = br; bCol[p0 + 7] = bg; bCol[p0 + 8] = bb;
    bCol[p0 + 9] = br; bCol[p0 + 10] = bg; bCol[p0 + 11] = bb;
}

/**
 * 液体（水・溶岩）1面分の頂点・カラー・バイオーム色・流れ方向UV・インデックスを書き込む共通関数
 * ※呼び出し前に batch の容量を (4頂点, doubleSided ? 12 : 6 インデックス) 確保しておくこと
 */
export function emitLiquidQuadCore(
    batch, faceIdx, hVal, biomeIdx, light,
    x0, y0, z0, w, h, h1, h2, h3,
    flowX, flowZ, lx, lz,
    lightLevelFactors, verts, palette, doubleSided
) {
    let sByte = (lightLevelFactors[(light >> 4) & 15] * 255.0 + 0.5) | 0;
    let bByte = (lightLevelFactors[light & 15] * 255.0 + 0.5) | 0;
    let fwByte = (FACE_FW[faceIdx] * 255.0 + 0.5) | 0;
    if (sByte > 255) sByte = 255;
    if (bByte > 255) bByte = 255;
    if (fwByte > 255) fwByte = 255;

    const vBase = batch.vCount;
    const p0 = vBase * 3;
    const u0 = vBase * 2;
    const i0 = batch.iCount;
    const pos = batch.pos;
    const col = batch.col;
    const uv = batch.uv;
    const idx = batch.idx;
    const uvH2 = (faceIdx === 2 || faceIdx === 3) ? h : hVal;
    const uvH3 = (faceIdx === 2 || faceIdx === 3) ? h : h1;

    if (faceIdx === 2) {
        pos[p0] = x0; pos[p0 + 1] = y0 + h3; pos[p0 + 2] = z0 + h;
        pos[p0 + 3] = x0 + w; pos[p0 + 4] = y0 + h2; pos[p0 + 5] = z0 + h;
        pos[p0 + 6] = x0 + w; pos[p0 + 7] = y0 + h1; pos[p0 + 8] = z0;
        pos[p0 + 9] = x0; pos[p0 + 10] = y0 + hVal; pos[p0 + 11] = z0;
    } else if (faceIdx === 3) {
        pos[p0] = x0; pos[p0 + 1] = y0; pos[p0 + 2] = z0;
        pos[p0 + 3] = x0 + w; pos[p0 + 4] = y0; pos[p0 + 5] = z0;
        pos[p0 + 6] = x0 + w; pos[p0 + 7] = y0; pos[p0 + 8] = z0 + h;
        pos[p0 + 9] = x0; pos[p0 + 10] = y0; pos[p0 + 11] = z0 + h;
    } else if (faceIdx === 0) {
        const xRight = x0 + 1;
        pos[p0] = xRight; pos[p0 + 1] = y0; pos[p0 + 2] = z0 + 1;
        pos[p0 + 3] = xRight; pos[p0 + 4] = y0; pos[p0 + 5] = z0;
        pos[p0 + 6] = xRight; pos[p0 + 7] = y0 + hVal; pos[p0 + 8] = z0;
        pos[p0 + 9] = xRight; pos[p0 + 10] = y0 + h1; pos[p0 + 11] = z0 + 1;
    } else if (faceIdx === 1) {
        pos[p0] = x0; pos[p0 + 1] = y0; pos[p0 + 2] = z0;
        pos[p0 + 3] = x0; pos[p0 + 4] = y0; pos[p0 + 5] = z0 + 1;
        pos[p0 + 6] = x0; pos[p0 + 7] = y0 + hVal; pos[p0 + 8] = z0 + 1;
        pos[p0 + 9] = x0; pos[p0 + 10] = y0 + h1; pos[p0 + 11] = z0;
    } else if (faceIdx === 4) {
        const zFront = z0 + 1;
        pos[p0] = x0; pos[p0 + 1] = y0; pos[p0 + 2] = zFront;
        pos[p0 + 3] = x0 + 1; pos[p0 + 4] = y0; pos[p0 + 5] = zFront;
        pos[p0 + 6] = x0 + 1; pos[p0 + 7] = y0 + hVal; pos[p0 + 8] = zFront;
        pos[p0 + 9] = x0; pos[p0 + 10] = y0 + h1; pos[p0 + 11] = zFront;
    } else {
        pos[p0] = x0 + 1; pos[p0 + 1] = y0; pos[p0 + 2] = z0;
        pos[p0 + 3] = x0; pos[p0 + 4] = y0; pos[p0 + 5] = z0;
        pos[p0 + 6] = x0; pos[p0 + 7] = y0 + hVal; pos[p0 + 8] = z0;
        pos[p0 + 9] = x0 + 1; pos[p0 + 10] = y0 + h1; pos[p0 + 11] = z0;
    }

    col[p0] = sByte; col[p0 + 1] = bByte; col[p0 + 2] = fwByte;
    col[p0 + 3] = sByte; col[p0 + 4] = bByte; col[p0 + 5] = fwByte;
    col[p0 + 6] = sByte; col[p0 + 7] = bByte; col[p0 + 8] = fwByte;
    col[p0 + 9] = sByte; col[p0 + 10] = bByte; col[p0 + 11] = fwByte;

    writeFaceBiomeColorCore(batch.bCol, p0, faceIdx, biomeIdx, lx, lz, verts, palette);

    if (faceIdx === 2 && (Math.abs(flowX) > 1e-4 || Math.abs(flowZ) > 1e-4)) {
        const fLen = Math.hypot(flowX, flowZ);
        const fx = flowX / fLen;
        const fz = flowZ / fLen;
        uv[u0] = 0.5 + 0.5 * fz + 0.5 * fx; uv[u0 + 1] = 0.5 + 0.5 * fx - 0.5 * fz;
        uv[u0 + 2] = 0.5 - 0.5 * fz + 0.5 * fx; uv[u0 + 3] = 0.5 - 0.5 * fx - 0.5 * fz;
        uv[u0 + 4] = 0.5 - 0.5 * fz - 0.5 * fx; uv[u0 + 5] = 0.5 - 0.5 * fx + 0.5 * fz;
        uv[u0 + 6] = 0.5 + 0.5 * fz - 0.5 * fx; uv[u0 + 7] = 0.5 + 0.5 * fx + 0.5 * fz;
    } else {
        uv[u0] = 0; uv[u0 + 1] = 0;
        uv[u0 + 2] = w; uv[u0 + 3] = 0;
        uv[u0 + 4] = w; uv[u0 + 5] = uvH2;
        uv[u0 + 6] = 0; uv[u0 + 7] = uvH3;
    }

    idx[i0] = vBase;
    idx[i0 + 1] = vBase + 1;
    idx[i0 + 2] = vBase + 2;
    idx[i0 + 3] = vBase;
    idx[i0 + 4] = vBase + 2;
    idx[i0 + 5] = vBase + 3;
    if (doubleSided) {
        idx[i0 + 6] = vBase;
        idx[i0 + 7] = vBase + 2;
        idx[i0 + 8] = vBase + 1;
        idx[i0 + 9] = vBase;
        idx[i0 + 10] = vBase + 3;
        idx[i0 + 11] = vBase + 2;
    }

    batch.vCount = vBase + 4;
    batch.iCount = i0 + (doubleSided ? 12 : 6);
}