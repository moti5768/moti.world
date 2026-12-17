"use strict";
import * as THREE from '../../build/three.module.js';
import { BufferGeometryUtils } from '../../jsm/utils/BufferGeometryUtils.js';
import { getBlockStateProp, getBlockStateRawProp } from '../../blockstate.js';
import { getSideConnections } from '../collision.js';

/* ======================================================
   【ブロックジオメトリビルダー＆キャッシュ】(blocks/models/geometry_builders.js)
   - カスタム形状（階段・スラブ・フェンス・板ガラス・レッドストーン等）のジオメトリ生成を一元管理
   - Step 2 の Java Edition JSON モデルコンパイラも同じレジストリ (registerGeometryBuilder) に接続可能
   ====================================================== */

const cachedBlockGeometries = {};
const cachedCustomGeometries = {};
const SHARED_PLANE = new THREE.PlaneGeometry(1, 1);

/**
 * 片面 PlaneGeometry 等を FrontSide 用に表裏両面ジオメトリへ複製する（UV完全一致・背面カリングでZファイティングゼロ）
 */
function makeDoubleSidedPlane(geom, matIdx = 0, separateGroups = false) {
    const posAttr = geom.attributes.position;
    const normAttr = geom.attributes.normal;
    const uvAttr = geom.attributes.uv;
    const idxAttr = geom.index;
    if (!posAttr || !normAttr || !uvAttr || !idxAttr) return geom;

    const vc = posAttr.count;
    const ic = idxAttr.count;
    const pos = new Float32Array(vc * 6);
    const norm = new Float32Array(vc * 6);
    const uv = new Float32Array(vc * 4);
    const idx = new Uint16Array(ic * 2);

    pos.set(posAttr.array, 0);
    pos.set(posAttr.array, vc * 3);
    norm.set(normAttr.array, 0);
    for (let i = 0, len = vc * 3; i < len; i++) {
        norm[len + i] = -normAttr.array[i];
    }
    uv.set(uvAttr.array, 0);
    uv.set(uvAttr.array, vc * 2);

    const srcIdx = idxAttr.array;
    idx.set(srcIdx, 0);
    for (let i = 0; i + 2 < ic; i += 3) {
        idx[ic + i] = srcIdx[i] + vc;
        idx[ic + i + 1] = srcIdx[i + 2] + vc;
        idx[ic + i + 2] = srcIdx[i + 1] + vc;
    }

    const out = new THREE.BufferGeometry();
    out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    out.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
    out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    out.setIndex(new THREE.BufferAttribute(idx, 1));
    out.clearGroups();
    if (separateGroups) {
        out.addGroup(0, ic, matIdx);
        out.addGroup(ic, ic, matIdx);
    } else {
        out.addGroup(0, ic * 2, matIdx);
    }
    return out;
}

function adjustSideUVs(geom, scaleY = 0.5) {
    const normals = geom.attributes.normal.array;
    const uvs = geom.attributes.uv.array;
    for (let i = 0, j = 0; i < normals.length; i += 3, j++) {
        if (Math.abs(normals[i + 1]) < 0.1) uvs[j * 2 + 1] *= scaleY;
    }
    geom.attributes.uv.needsUpdate = true;
}

function adjustSideUVsForCarpet(geom, scaleY = 0.0625) {
    const normals = geom.attributes.normal.array;
    const uvs = geom.attributes.uv.array;
    const count = uvs.length >> 1;
    for (let i = 0; i < count; i++) {
        const ny = normals[i * 3 + 1];
        if (Math.abs(ny) < 0.9) {
            uvs[i * 2 + 1] *= scaleY;
        }
    }
    geom.attributes.uv.needsUpdate = true;
}

/**
 * three.js r128 の mergeBufferGeometries(..., true) が group.materialIndex を配列添字(0,1,2...)で
 * 強制上書きする仕様を回避し、各パーツが指定した materialIndex を 100% 保持して結合するヘルパー
 */
export function mergeGeometriesPreservingGroups(geometries) {
    if (!geometries || geometries.length === 0) return null;
    if (geometries.length === 1) return geometries[0];

    const preservedGroups = [];
    let indexOffset = 0;

    for (let i = 0; i < geometries.length; i++) {
        const g = geometries[i];
        const count = g.index ? g.index.count : g.attributes.position.count;
        if (g.groups && g.groups.length > 0) {
            for (let j = 0; j < g.groups.length; j++) {
                const gr = g.groups[j];
                const gCount = Number.isFinite(gr.count) ? Math.min(gr.count, count - gr.start) : (count - gr.start);
                if (gCount > 0) {
                    preservedGroups.push({
                        start: indexOffset + gr.start,
                        count: gCount,
                        materialIndex: gr.materialIndex
                    });
                }
            }
        } else if (count > 0) {
            preservedGroups.push({ start: indexOffset, count, materialIndex: 0 });
        }
        indexOffset += count;
    }

    const merged = BufferGeometryUtils.mergeBufferGeometries(geometries, false);
    if (!merged) return null;

    merged.clearGroups();
    for (let i = 0; i < preservedGroups.length; i++) {
        const gr = preservedGroups[i];
        merged.addGroup(gr.start, gr.count, gr.materialIndex);
    }
    return merged;
}

/**
 * ジオメトリの各三角形を法線方向 (0:+X..5:-Z) × materialIndex ごとに並べ替えて group 分割する
 * （chunk_mesher / mesh_worker の BakedModel 面別シェーディング＆隣接ライト参照へ完全適合）
 */
function splitGroupsByFaceNormal(geom) {
    if (!geom || !geom.index || !geom.attributes.normal) return geom;
    const indexArr = geom.index.array;
    const normArr = geom.attributes.normal.array;
    const totalIdx = indexArr.length;
    const origGroups = (geom.groups && geom.groups.length > 0)
        ? geom.groups
        : [{ start: 0, count: totalIdx, materialIndex: 0 }];

    const buckets = new Map();
    for (let g = 0; g < origGroups.length; g++) {
        const grp = origGroups[g];
        const end = Math.min(grp.start + grp.count, totalIdx);
        const matIdx = grp.materialIndex | 0;
        for (let i = grp.start; i + 2 < end; i += 3) {
            const vi = indexArr[i] * 3;
            const nx = normArr[vi];
            const ny = normArr[vi + 1];
            const nz = normArr[vi + 2];
            const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz);
            let dir;
            if (ax >= ay && ax >= az) dir = nx > 0 ? 0 : 1;
            else if (ay >= ax && ay >= az) dir = ny > 0 ? 2 : 3;
            else dir = nz > 0 ? 4 : 5;

            const bKey = (dir << 16) | (matIdx & 0xFFFF);
            let list = buckets.get(bKey);
            if (!list) {
                list = [];
                buckets.set(bKey, list);
            }
            list.push(indexArr[i], indexArr[i + 1], indexArr[i + 2]);
        }
    }

    const newIdx = (indexArr instanceof Uint32Array)
        ? new Uint32Array(totalIdx)
        : new Uint16Array(totalIdx);
    geom.clearGroups();
    let offset = 0;
    for (const [bKey, list] of buckets.entries()) {
        const count = list.length;
        if (count === 0) continue;
        const matIdx = bKey & 0xFFFF;
        for (let k = 0; k < count; k++) newIdx[offset + k] = list[k];
        geom.addGroup(offset, count, matIdx);
        offset += count;
    }
    geom.setIndex(new THREE.BufferAttribute(newIdx, 1));
    return geom;
}

// リピーター・コンパレーター共通の土台プレート (16x2x16)
function createDiodeBaseGeometry() {
    const base = new THREE.BoxGeometry(1.0, 0.125, 1.0);
    base.translate(0.5, 0.0625, 0.5);

    const bNorm = base.attributes.normal;
    const bUv = base.attributes.uv;
    const bIdx = base.index;
    base.clearGroups();
    for (let i = 0; i < bIdx.count; i += 6) {
        const ny = bNorm.array[bIdx.array[i] * 3 + 1];
        base.addGroup(i, 6, ny > 0.5 ? 2 : (ny < -0.5 ? 3 : 0));
    }
    for (let vIdx = 0; vIdx < bUv.count; vIdx++) {
        const ny = bNorm.getY(vIdx);
        const u = bUv.getX(vIdx), v = bUv.getY(vIdx);
        if (ny > 0.5) bUv.setXY(vIdx, 1.0 - v, u);
        else if (ny > -0.5) bUv.setXY(vIdx, u, v * 0.125);
    }
    bUv.needsUpdate = true;
    return base;
}

// リピーター・コンパレーター共通の透過プレート＋2x2キャップ式トーチピン
// capY: トーチ芯の上端高さ (通常=7/16, コンパレーター前面ON=5/16, 前面OFF=4/16)
function addDiodeTorchPin(parts, px, pz, capY, matIdx, halfThick = 0.0625) {
    const planeH = capY;
    const vStart = (12 / 16) - planeH;

    const cap = new THREE.PlaneGeometry(0.125, 0.125);
    cap.rotateX(-Math.PI / 2);
    cap.translate(px, capY, pz);
    const cUv = cap.attributes.uv;
    for (let i = 0; i < cUv.count; i++) {
        cUv.setXY(i, (7 / 16) + cUv.getX(i) * (2 / 16), (8 / 16) + cUv.getY(i) * (2 / 16));
    }
    cUv.needsUpdate = true;
    cap.clearGroups();
    cap.addGroup(0, cap.index.count, matIdx);
    parts.push(cap);

    const makeSide = (rotY, ox, oz) => {
        const g = new THREE.PlaneGeometry(6 / 16, planeH);
        if (rotY !== 0) g.rotateY(rotY);
        g.translate(px + ox, (2 / 16) + planeH * 0.5, pz + oz);
        const uv = g.attributes.uv;
        for (let i = 0; i < uv.count; i++) {
            uv.setXY(i, (5 / 16) + uv.getX(i) * (6 / 16), vStart + uv.getY(i) * planeH);
        }
        uv.needsUpdate = true;
        g.clearGroups();
        g.addGroup(0, g.index.count, matIdx);
        return g;
    };

    parts.push(
        makeSide(0, 0, halfThick),
        makeSide(Math.PI, 0, -halfThick),
        makeSide(Math.PI / 2, halfThick, 0),
        makeSide(-Math.PI / 2, -halfThick, 0)
    );
}

// 形状ごとのビルダー関数マップ（ストラテジーパターン）
const GEOMETRY_BUILDERS = {
    cube: () => {
        const geom = new THREE.BoxGeometry(1, 1, 1);
        geom.translate(0.5, 0.5, 0.5);
        return geom;
    },
    slab: () => {
        const slabGeom = new THREE.BoxGeometry(1, 0.5, 1);
        slabGeom.translate(0.5, 0.25, 0.5);
        const posAttr = slabGeom.getAttribute('position');
        const normAttr = slabGeom.getAttribute('normal');
        const uvAttr = slabGeom.getAttribute('uv');
        const indexAttr = slabGeom.index;

        slabGeom.clearGroups();
        for (let i = 0; i < indexAttr.count; i += 6) {
            const vertexIndex = indexAttr.array[i] * 3;
            const nx = normAttr.array[vertexIndex];
            const ny = normAttr.array[vertexIndex + 1];
            const nz = normAttr.array[vertexIndex + 2];

            let matIdx = 0;
            if (nx > 0.5) matIdx = 0;
            else if (nx < -0.5) matIdx = 1;
            else if (ny > 0.5) matIdx = 2;
            else if (ny < -0.5) matIdx = 3;
            else if (nz > 0.5) matIdx = 4;
            else if (nz < -0.5) matIdx = 5;

            slabGeom.addGroup(i, 6, matIdx);

            for (let f = 0; f < 6; f++) {
                const idx = indexAttr.array[i + f];
                const vx = posAttr.array[idx * 3];
                const vy = posAttr.array[idx * 3 + 1];
                const vz = posAttr.array[idx * 3 + 2];
                let u = 0, v = 0;
                switch (matIdx) {
                    case 0: u = 1.0 - vz; v = vy; break;
                    case 1: u = vz; v = vy; break;
                    case 2: u = vx; v = 1.0 - vz; break;
                    case 3: u = vx; v = vz; break;
                    case 4: u = vx; v = vy; break;
                    case 5: u = 1.0 - vx; v = vy; break;
                }
                uvAttr.array[idx * 2] = u;
                uvAttr.array[idx * 2 + 1] = v;
            }
        }
        uvAttr.needsUpdate = true;
        return slabGeom;
    },
    stairs: () => {
        const lower = new THREE.BoxGeometry(1, 0.5, 1);
        lower.translate(0.5, 0.25, 0.5);
        const upper = new THREE.BoxGeometry(0.5, 0.5, 1);
        upper.translate(0.75, 0.75, 0.5);

        const merged = BufferGeometryUtils.mergeBufferGeometries([lower, upper], true);
        lower.dispose();
        upper.dispose();
        const posAttr = merged.getAttribute('position');
        const normAttr = merged.getAttribute('normal');
        const uvAttr = merged.getAttribute('uv');
        const indexAttr = merged.index;

        merged.clearGroups();
        for (let i = 0; i < indexAttr.count; i += 6) {
            const vertexIndex = indexAttr.array[i] * 3;
            const nx = normAttr.array[vertexIndex];
            const ny = normAttr.array[vertexIndex + 1];
            const nz = normAttr.array[vertexIndex + 2];

            let matIdx = 0;
            if (nx > 0.5) matIdx = 0;
            else if (nx < -0.5) matIdx = 1;
            else if (ny > 0.5) matIdx = 2;
            else if (ny < -0.5) matIdx = 3;
            else if (nz > 0.5) matIdx = 4;
            else if (nz < -0.5) matIdx = 5;

            merged.addGroup(i, 6, matIdx);

            for (let f = 0; f < 6; f++) {
                const idx = indexAttr.array[i + f];
                const vx = posAttr.array[idx * 3];
                const vy = posAttr.array[idx * 3 + 1];
                const vz = posAttr.array[idx * 3 + 2];
                let u = 0, v = 0;
                switch (matIdx) {
                    case 0: u = 1.0 - vz; v = vy; break;
                    case 1: u = vz; v = vy; break;
                    case 2: case 3: u = vx; v = vz; break;
                    case 4: u = vx; v = vy; break;
                    case 5: u = 1.0 - vx; v = vy; break;
                }
                uvAttr.array[idx * 2] = u;
                uvAttr.array[idx * 2 + 1] = v;
            }
        }
        uvAttr.needsUpdate = true;
        return merged;
    },
    cross: () => {
        const p1 = SHARED_PLANE.clone();
        p1.rotateY(THREE.MathUtils.degToRad(45));
        const p2 = SHARED_PLANE.clone();
        p2.rotateY(THREE.MathUtils.degToRad(-45));
        const single = BufferGeometryUtils.mergeBufferGeometries([p1, p2], false);
        p1.dispose();
        p2.dispose();
        single.translate(0.5, 0.5, 0.5);
        const geom = makeDoubleSidedPlane(single, 0, false);
        single.dispose();
        return geom;
    },
    fence: (config, meta) => {
        const { n, s, e, w } = getSideConnections(meta);
        const geometries = [];

        const post = new THREE.BoxGeometry(0.25, 1, 0.25);
        post.translate(0.5, 0.5, 0.5);
        geometries.push(post);

        const barWidth = 0.125;
        const barHeight = 0.1875;

        const createBar = (x, z, bw, bd) => {
            const b1 = new THREE.BoxGeometry(bw, barHeight, bd);
            const b2 = b1.clone();
            b1.translate(x, 0.375 + (barHeight / 2), z);
            b2.translate(x, 0.75 + (barHeight / 2), z);
            return [b1, b2];
        };

        if (n) geometries.push(...createBar(0.5, 0.25, barWidth, 0.5));
        if (s) geometries.push(...createBar(0.5, 0.75, barWidth, 0.5));
        if (e) geometries.push(...createBar(0.75, 0.5, 0.5, barWidth));
        if (w) geometries.push(...createBar(0.25, 0.5, 0.5, barWidth));

        const geom = BufferGeometryUtils.mergeBufferGeometries(geometries, false);
        for (let i = 0; i < geometries.length; i++) geometries[i].dispose();
        geom.clearGroups();
        geom.addGroup(0, geom.index.count, 0);
        const posAttr = geom.getAttribute('position');
        const normAttr = geom.getAttribute('normal');
        const uvAttr = geom.getAttribute('uv');

        for (let i = 0; i < posAttr.count; i++) {
            const nx = Math.abs(normAttr.getX(i));
            const ny = Math.abs(normAttr.getY(i));

            let u, v;
            if (ny > 0.5) {
                u = posAttr.getX(i);
                v = posAttr.getZ(i);
            } else if (nx > 0.5) {
                u = posAttr.getZ(i);
                v = posAttr.getY(i);
            } else {
                u = posAttr.getX(i);
                v = posAttr.getY(i);
            }
            uvAttr.setXY(i, u, v);
        }
        uvAttr.needsUpdate = true;
        return splitGroupsByFaceNormal(geom);
    },
    fence_gate: (config, meta = 0) => {
        const hasId = !!(config && typeof config.id === "number");
        const facingName = hasId
            ? getBlockStateProp(config.id, meta, "facing")
            : (['north', 'east', 'south', 'west'][meta & 3] || 'north');
        const isOpen = hasId
            ? !!getBlockStateProp(config.id, meta, "open")
            : (((meta >> 2) & 1) !== 0);

        const parts = [];
        const addBoxPx = (x0, y0, z0, x1, y1, z1) => {
            const b = new THREE.BoxGeometry((x1 - x0) / 16, (y1 - y0) / 16, (z1 - z0) / 16);
            b.translate((x0 + x1) / 32, (y0 + y1) / 32, (z0 + z1) / 32);
            parts.push(b);
        };

        // 外側の固定柱2本（基準向き north: 門扉は X=0..16, Z=7..9）
        addBoxPx(0, 5, 7, 2, 16, 9);
        addBoxPx(14, 5, 7, 16, 16, 9);

        if (!isOpen) {
            // 閉状態: 中央合わせ柱＋左右上下の横桟
            addBoxPx(6, 6, 7, 10, 15, 9);
            addBoxPx(2, 12, 7, 6, 15, 9);
            addBoxPx(2, 6, 7, 6, 9, 9);
            addBoxPx(10, 12, 7, 14, 15, 9);
            addBoxPx(10, 6, 7, 14, 9, 9);
        } else {
            // 開状態: facing(north=-Z) 方向へ両開き
            addBoxPx(0, 6, 1, 2, 15, 3);
            addBoxPx(0, 12, 3, 2, 15, 7);
            addBoxPx(0, 6, 3, 2, 9, 7);
            addBoxPx(14, 6, 1, 16, 15, 3);
            addBoxPx(14, 12, 3, 16, 15, 7);
            addBoxPx(14, 6, 3, 16, 9, 7);
        }

        const geom = BufferGeometryUtils.mergeBufferGeometries(parts, false);
        for (let i = 0; i < parts.length; i++) parts[i].dispose();

        const posAttr = geom.getAttribute('position');
        const normAttr = geom.getAttribute('normal');
        const uvAttr = geom.getAttribute('uv');
        for (let i = 0; i < posAttr.count; i++) {
            const nx = Math.abs(normAttr.getX(i));
            const ny = Math.abs(normAttr.getY(i));
            let u, v;
            if (ny > 0.5) {
                u = posAttr.getX(i);
                v = posAttr.getZ(i);
            } else if (nx > 0.5) {
                u = posAttr.getZ(i);
                v = posAttr.getY(i);
            } else {
                u = posAttr.getX(i);
                v = posAttr.getY(i);
            }
            uvAttr.setXY(i, u, v);
        }
        uvAttr.needsUpdate = true;

        let rotY = 0;
        if (facingName === "east") rotY = -Math.PI / 2;
        else if (facingName === "south") rotY = Math.PI;
        else if (facingName === "west") rotY = Math.PI / 2;
        if (rotY !== 0) {
            geom.translate(-0.5, 0, -0.5);
            geom.rotateY(rotY);
            geom.translate(0.5, 0, 0.5);
        }

        geom.clearGroups();
        geom.addGroup(0, geom.index.count, 0);
        return splitGroupsByFaceNormal(geom);
    },
    pane: (config, meta) => {
        const { n, s, e, w } = getSideConnections(meta);
        const thick = 0.125;
        const halfThick = thick / 2;
        const cMin = 0.5 - halfThick; // 7/16
        const cMax = 0.5 + halfThick; // 9/16
        const MAT_GLASS = 0; // side -> glass.png
        const MAT_FRAME = 2; // top  -> glass_pane_top.png

        const hasNS = (n || s);
        const hasEW = (e || w);

        // (dir << 8) | matIdx 単位でグループ化（getBakedCustomTemplate の面別シェーディング＆カリングへ完全適合）
        const buckets = new Map();
        const pushQuad = (dir, matIdx, x1, y1, z1, x2, y2, z2, uvRotateTop = false) => {
            const bKey = (dir << 8) | matIdx;
            let b = buckets.get(bKey);
            if (!b) {
                b = { matIdx, pos: [], norm: [], uv: [], idx: [], vCount: 0 };
                buckets.set(bKey, b);
            }

            let corners, nx = 0, ny = 0, nz = 0;
            if (dir === 0) { // +X (east)
                nx = 1;
                corners = [[x2, y2, z2], [x2, y2, z1], [x2, y1, z1], [x2, y1, z2]];
            } else if (dir === 1) { // -X (west)
                nx = -1;
                corners = [[x1, y2, z1], [x1, y2, z2], [x1, y1, z2], [x1, y1, z1]];
            } else if (dir === 2) { // +Y (up)
                ny = 1;
                corners = [[x1, y2, z1], [x2, y2, z1], [x2, y2, z2], [x1, y2, z2]];
            } else if (dir === 3) { // -Y (down)
                ny = -1;
                corners = [[x1, y1, z2], [x2, y1, z2], [x2, y1, z1], [x1, y1, z1]];
            } else if (dir === 4) { // +Z (south)
                nz = 1;
                corners = [[x1, y2, z2], [x2, y2, z2], [x2, y1, z2], [x1, y1, z2]];
            } else { // -Z (north)
                nz = -1;
                corners = [[x2, y2, z1], [x1, y2, z1], [x1, y1, z1], [x2, y1, z1]];
            }

            const vBase = b.vCount;
            for (let k = 0; k < 4; k++) {
                const wx = corners[k][0];
                const wy = corners[k][1];
                const wz = corners[k][2];
                b.pos.push(wx, wy, wz);
                b.norm.push(nx, ny, nz);

                let u, v;
                if (dir === 2 || dir === 3) {
                    u = uvRotateTop ? wz : wx;
                    v = uvRotateTop ? wx : wz;
                } else if (dir === 0 || dir === 1) {
                    u = wz;
                    v = wy;
                } else {
                    u = wx;
                    v = wy;
                }
                b.uv.push(u, v);
            }
            b.idx.push(vBase, vBase + 3, vBase + 2, vBase, vBase + 2, vBase + 1);
            b.vCount += 4;
        };

        // 1. 中央コア柱 (7/16..9/16): 接続方向の面は出力せず、直交壁と面一になる面は MAT_GLASS で継ぎ目を消去
        const centerTopRot = (hasEW && !hasNS);
        pushQuad(2, MAT_FRAME, cMin, 0, cMin, cMax, 1, cMax, centerTopRot);
        pushQuad(3, MAT_FRAME, cMin, 0, cMin, cMax, 1, cMax, centerTopRot);
        if (!n) pushQuad(5, hasEW ? MAT_GLASS : MAT_FRAME, cMin, 0, cMin, cMax, 1, cMax);
        if (!s) pushQuad(4, hasEW ? MAT_GLASS : MAT_FRAME, cMin, 0, cMin, cMax, 1, cMax);
        if (!e) pushQuad(0, hasNS ? MAT_GLASS : MAT_FRAME, cMin, 0, cMin, cMax, 1, cMax);
        if (!w) pushQuad(1, hasNS ? MAT_GLASS : MAT_FRAME, cMin, 0, cMin, cMax, 1, cMax);

        // 2. 北アーム (-Z: 0..7/16) ※中央と接する +Z 内側面は省略
        if (n) {
            pushQuad(0, MAT_GLASS, cMin, 0, 0, cMax, 1, cMin);
            pushQuad(1, MAT_GLASS, cMin, 0, 0, cMax, 1, cMin);
            pushQuad(2, MAT_FRAME, cMin, 0, 0, cMax, 1, cMin, false);
            pushQuad(3, MAT_FRAME, cMin, 0, 0, cMax, 1, cMin, false);
            pushQuad(5, MAT_FRAME, cMin, 0, 0, cMax, 1, cMin);
        }

        // 3. 南アーム (+Z: 9/16..1) ※中央と接する -Z 内側面は省略
        if (s) {
            pushQuad(0, MAT_GLASS, cMin, 0, cMax, cMax, 1, 1);
            pushQuad(1, MAT_GLASS, cMin, 0, cMax, cMax, 1, 1);
            pushQuad(2, MAT_FRAME, cMin, 0, cMax, cMax, 1, 1, false);
            pushQuad(3, MAT_FRAME, cMin, 0, cMax, cMax, 1, 1, false);
            pushQuad(4, MAT_FRAME, cMin, 0, cMax, cMax, 1, 1);
        }

        // 4. 西アーム (-X: 0..7/16) ※中央と接する +X 内側面は省略
        if (w) {
            pushQuad(4, MAT_GLASS, 0, 0, cMin, cMin, 1, cMax);
            pushQuad(5, MAT_GLASS, 0, 0, cMin, cMin, 1, cMax);
            pushQuad(2, MAT_FRAME, 0, 0, cMin, cMin, 1, cMax, true);
            pushQuad(3, MAT_FRAME, 0, 0, cMin, cMin, 1, cMax, true);
            pushQuad(1, MAT_FRAME, 0, 0, cMin, cMin, 1, cMax);
        }

        // 5. 東アーム (+X: 9/16..1) ※中央と接する -X 内側面は省略
        if (e) {
            pushQuad(4, MAT_GLASS, cMax, 0, cMin, 1, 1, cMax);
            pushQuad(5, MAT_GLASS, cMax, 0, cMin, 1, 1, cMax);
            pushQuad(2, MAT_FRAME, cMax, 0, cMin, 1, 1, cMax, true);
            pushQuad(3, MAT_FRAME, cMax, 0, cMin, 1, 1, cMax, true);
            pushQuad(0, MAT_FRAME, cMax, 0, cMin, 1, 1, cMax);
        }

        let totalVerts = 0;
        let totalIndices = 0;
        for (const b of buckets.values()) {
            totalVerts += b.vCount;
            totalIndices += b.idx.length;
        }

        const posArr = new Float32Array(totalVerts * 3);
        const normArr = new Float32Array(totalVerts * 3);
        const uvArr = new Float32Array(totalVerts * 2);
        const idxArr = new Uint16Array(totalIndices);
        const geom = new THREE.BufferGeometry();

        let vOff = 0;
        let iOff = 0;
        for (const b of buckets.values()) {
            posArr.set(b.pos, vOff * 3);
            normArr.set(b.norm, vOff * 3);
            uvArr.set(b.uv, vOff * 2);
            const ic = b.idx.length;
            for (let k = 0; k < ic; k++) {
                idxArr[iOff + k] = b.idx[k] + vOff;
            }
            geom.addGroup(iOff, ic, b.matIdx);
            vOff += b.vCount;
            iOff += ic;
        }

        geom.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
        geom.setAttribute('normal', new THREE.BufferAttribute(normArr, 3));
        geom.setAttribute('uv', new THREE.BufferAttribute(uvArr, 2));
        geom.setIndex(new THREE.BufferAttribute(idxArr, 1));
        return geom;
    },
    water: (config, meta = 0) => {
        const isFalling = ((meta >> 3) & 1) !== 0;
        if (isFalling) {
            const geom = new THREE.BoxGeometry(1, 1, 1);
            geom.translate(0.5, 0.5, 0.5);
            return geom;
        }
        const level = meta & 7;
        const height = Math.max(0.12, ((8 - level) / 8) * 0.88);
        const geom = new THREE.BoxGeometry(1, height, 1);
        geom.translate(0.5, height * 0.5, 0.5);
        adjustSideUVs(geom, height);
        return geom;
    },
    leaves: () => {
        const geom = new THREE.BoxGeometry(1, 1, 1);
        geom.translate(0.5, 0.5, 0.5);
        return geom;
    },
    slime_block: () => {
        // Java Edition models/block/slime_block.json 完全準拠:
        // 先に内側コア [3..13] (UV 3..13)、後に外側シェル [0..16] (UV 0..16) を6面別グループで構築
        const pos = [];
        const norm = [];
        const uv = [];
        const idx = [];
        const geom = new THREE.BufferGeometry();
        let vBase = 0;

        const appendCube = (min, max, u0, u1) => {
            const faces = [
                { n: [1, 0, 0], c: [[max, max, max], [max, max, min], [max, min, min], [max, min, max]] },
                { n: [-1, 0, 0], c: [[min, max, min], [min, max, max], [min, min, max], [min, min, min]] },
                { n: [0, 1, 0], c: [[min, max, min], [max, max, min], [max, max, max], [min, max, max]] },
                { n: [0, -1, 0], c: [[min, min, max], [max, min, max], [max, min, min], [min, min, min]] },
                { n: [0, 0, 1], c: [[min, max, max], [max, max, max], [max, min, max], [min, min, max]] },
                { n: [0, 0, -1], c: [[max, max, min], [min, max, min], [min, min, min], [max, min, min]] }
            ];
            for (let f = 0; f < 6; f++) {
                const fd = faces[f];
                const iStart = idx.length;
                for (let k = 0; k < 4; k++) {
                    pos.push(fd.c[k][0], fd.c[k][1], fd.c[k][2]);
                    norm.push(fd.n[0], fd.n[1], fd.n[2]);
                }
                uv.push(u0, u1, u1, u1, u1, u0, u0, u0);
                idx.push(vBase, vBase + 3, vBase + 2, vBase, vBase + 2, vBase + 1);
                geom.addGroup(iStart, 6, 0);
                vBase += 4;
            }
        };

        // 1. 内側コアキューブ (3/16 .. 13/16)
        appendCube(3 / 16, 13 / 16, 3 / 16, 13 / 16);
        // 2. 外側スライムシェル (0 .. 1)
        appendCube(0, 1, 0, 1);

        geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
        geom.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
        geom.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
        geom.setIndex(idx);
        return geom;
    },
    cactus: () => {
        // Java Edition models/block/cactus.json 完全準拠:
        // - 上面/底面: [0..1] x [0..1] (UV 0..1)
        // - 南北側面 (+Z/-Z): Z を 1/16 内側へ配置しつつ X 幅を 0..1 (UV 0..1) にして左右端のトゲを突き出す
        // - 東西側面 (+X/-X): X を 1/16 内側へ配置しつつ Z 幅を 0..1 (UV 0..1) にして前後端のトゲを突き出す
        const inset = 1 / 16;
        const max = 15 / 16;
        const fullUvs = [[0, 1], [1, 1], [1, 0], [0, 0]];

        const faces = [
            { dir: 0, matIdx: 0, n: [1, 0, 0], uvs: fullUvs, c: [[max, 1, 1], [max, 1, 0], [max, 0, 0], [max, 0, 1]] },
            { dir: 1, matIdx: 1, n: [-1, 0, 0], uvs: fullUvs, c: [[inset, 1, 0], [inset, 1, 1], [inset, 0, 1], [inset, 0, 0]] },
            { dir: 2, matIdx: 2, n: [0, 1, 0], uvs: fullUvs, c: [[0, 1, 0], [1, 1, 0], [1, 1, 1], [0, 1, 1]] },
            { dir: 3, matIdx: 3, n: [0, -1, 0], uvs: fullUvs, c: [[0, 0, 1], [1, 0, 1], [1, 0, 0], [0, 0, 0]] },
            { dir: 4, matIdx: 4, n: [0, 0, 1], uvs: fullUvs, c: [[0, 1, max], [1, 1, max], [1, 0, max], [0, 0, max]] },
            { dir: 5, matIdx: 5, n: [0, 0, -1], uvs: fullUvs, c: [[1, 1, inset], [0, 1, inset], [0, 0, inset], [1, 0, inset]] }
        ];

        const pos = new Float32Array(24 * 3);
        const norm = new Float32Array(24 * 3);
        const uv = new Float32Array(24 * 2);
        const idx = new Uint16Array(36);
        const geom = new THREE.BufferGeometry();

        for (let f = 0; f < 6; f++) {
            const fd = faces[f];
            const vBase = f * 4;
            for (let k = 0; k < 4; k++) {
                const vi = vBase + k;
                const p3 = vi * 3;
                const u2 = vi * 2;
                pos[p3] = fd.c[k][0];
                pos[p3 + 1] = fd.c[k][1];
                pos[p3 + 2] = fd.c[k][2];
                norm[p3] = fd.n[0];
                norm[p3 + 1] = fd.n[1];
                norm[p3 + 2] = fd.n[2];
                uv[u2] = fd.uvs[k][0];
                uv[u2 + 1] = fd.uvs[k][1];
            }
            const iBase = f * 6;
            idx[iBase] = vBase;
            idx[iBase + 1] = vBase + 3;
            idx[iBase + 2] = vBase + 2;
            idx[iBase + 3] = vBase;
            idx[iBase + 4] = vBase + 2;
            idx[iBase + 5] = vBase + 1;
            geom.addGroup(iBase, 6, fd.matIdx);
        }

        geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        geom.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
        geom.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
        geom.setIndex(new THREE.BufferAttribute(idx, 1));
        return geom;
    },
    carpet: () => {
        const geom = new THREE.BoxGeometry(1, 0.0625, 1);
        geom.translate(0.5, 0.03125, 0.5);
        adjustSideUVsForCarpet(geom, 0.0625);
        return geom;
    },
    snow_layer: (config, meta = 0) => {
        // meta: 0..7 -> 1..8層 (高さ 2/16 .. 16/16 ブロック)
        const layers = (meta & 7) + 1;
        const h = (layers * 2) / 16;
        const geom = new THREE.BoxGeometry(1, h, 1);
        geom.translate(0.5, h * 0.5, 0.5);

        const posAttr = geom.getAttribute('position');
        const normAttr = geom.getAttribute('normal');
        const uvAttr = geom.getAttribute('uv');
        const indexAttr = geom.index;

        geom.clearGroups();
        for (let i = 0; i < indexAttr.count; i += 6) {
            const vi = indexAttr.array[i] * 3;
            const nx = normAttr.array[vi];
            const ny = normAttr.array[vi + 1];
            const nz = normAttr.array[vi + 2];

            let matIdx = 0;
            if (nx > 0.5) matIdx = 0;
            else if (nx < -0.5) matIdx = 1;
            else if (ny > 0.5) matIdx = 2;
            else if (ny < -0.5) matIdx = 3;
            else if (nz > 0.5) matIdx = 4;
            else if (nz < -0.5) matIdx = 5;

            geom.addGroup(i, 6, matIdx);

            for (let f = 0; f < 6; f++) {
                const idx = indexAttr.array[i + f];
                const vx = posAttr.array[idx * 3];
                const vy = posAttr.array[idx * 3 + 1];
                const vz = posAttr.array[idx * 3 + 2];
                let u = 0, v = 0;
                switch (matIdx) {
                    case 0: u = 1.0 - vz; v = vy; break;
                    case 1: u = vz; v = vy; break;
                    case 2: u = vx; v = 1.0 - vz; break;
                    case 3: u = vx; v = vz; break;
                    case 4: u = vx; v = vy; break;
                    case 5: u = 1.0 - vx; v = vy; break;
                }
                uvAttr.array[idx * 2] = u;
                uvAttr.array[idx * 2 + 1] = v;
            }
        }
        uvAttr.needsUpdate = true;
        return geom;
    },
    farmland: () => {
        // Java Edition template_farmland.json 準拠: 高さ 15/16 ブロック
        const h = 15 / 16;
        const geom = new THREE.BoxGeometry(1, h, 1);
        geom.translate(0.5, h * 0.5, 0.5);
        const posAttr = geom.getAttribute('position');
        const normAttr = geom.getAttribute('normal');
        const uvAttr = geom.getAttribute('uv');
        const indexAttr = geom.index;

        geom.clearGroups();
        for (let i = 0; i < indexAttr.count; i += 6) {
            const vi = indexAttr.array[i] * 3;
            const nx = normAttr.array[vi];
            const ny = normAttr.array[vi + 1];
            const nz = normAttr.array[vi + 2];

            let matIdx = 0;
            if (nx > 0.5) matIdx = 0;
            else if (nx < -0.5) matIdx = 1;
            else if (ny > 0.5) matIdx = 2;
            else if (ny < -0.5) matIdx = 3;
            else if (nz > 0.5) matIdx = 4;
            else if (nz < -0.5) matIdx = 5;

            geom.addGroup(i, 6, matIdx);

            for (let f = 0; f < 6; f++) {
                const idx = indexAttr.array[i + f];
                const vx = posAttr.array[idx * 3];
                const vy = posAttr.array[idx * 3 + 1];
                const vz = posAttr.array[idx * 3 + 2];
                let u = 0, v = 0;
                switch (matIdx) {
                    case 0: u = 1.0 - vz; v = vy; break;
                    case 1: u = vz; v = vy; break;
                    case 2: u = vx; v = 1.0 - vz; break;
                    case 3: u = vx; v = vz; break;
                    case 4: u = vx; v = vy; break;
                    case 5: u = 1.0 - vx; v = vy; break;
                }
                uvAttr.array[idx * 2] = u;
                uvAttr.array[idx * 2 + 1] = v;
            }
        }
        uvAttr.needsUpdate = true;
        return geom;
    },
    crop: () => {
        // Java Edition block/crop.json 完全準拠: 井桁状(#)の4枚板 (y = -1/16 .. 15/16) を表裏ペアで出力
        const y0 = -1 / 16;
        const y1 = 15 / 16;
        const p1 = 4 / 16;
        const p2 = 12 / 16;

        const pos = [];
        const norm = [];
        const uv = [];
        const idx = [];
        let vBase = 0;

        const addDoubleSidedQuad = (c0, c1, c2, c3, n) => {
            // 表面
            pos.push(c0[0], c0[1], c0[2], c1[0], c1[1], c1[2], c2[0], c2[1], c2[2], c3[0], c3[1], c3[2]);
            for (let k = 0; k < 4; k++) norm.push(n[0], n[1], n[2]);
            uv.push(0, 1, 1, 1, 1, 0, 0, 0);
            idx.push(vBase, vBase + 3, vBase + 2, vBase, vBase + 2, vBase + 1);
            vBase += 4;

            // 裏面
            pos.push(c1[0], c1[1], c1[2], c0[0], c0[1], c0[2], c3[0], c3[1], c3[2], c2[0], c2[1], c2[2]);
            for (let k = 0; k < 4; k++) norm.push(-n[0], -n[1], -n[2]);
            uv.push(0, 1, 1, 1, 1, 0, 0, 0);
            idx.push(vBase, vBase + 3, vBase + 2, vBase, vBase + 2, vBase + 1);
            vBase += 4;
        };

        // X = 4/16, 12/16 の2枚
        addDoubleSidedQuad([p1, y1, 0], [p1, y1, 1], [p1, y0, 1], [p1, y0, 0], [1, 0, 0]);
        addDoubleSidedQuad([p2, y1, 1], [p2, y1, 0], [p2, y0, 0], [p2, y0, 1], [-1, 0, 0]);
        // Z = 4/16, 12/16 の2枚
        addDoubleSidedQuad([0, y1, p1], [1, y1, p1], [1, y0, p1], [0, y0, p1], [0, 0, 1]);
        addDoubleSidedQuad([1, y1, p2], [0, y1, p2], [0, y0, p2], [1, y0, p2], [0, 0, -1]);

        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
        geom.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
        geom.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
        geom.setIndex(idx);
        geom.clearGroups();
        geom.addGroup(0, idx.length, 0);
        return geom;
    },
    ladder: () => {
        const front = new THREE.PlaneGeometry(1, 1);
        front.translate(0.5, 0.5, 0.05);
        const geom = makeDoubleSidedPlane(front, 0, true);
        front.dispose();
        return geom;
    },
    wire: (config, meta = 0) => {
        const n = (meta >> 3) & 1;
        const s = (meta >> 2) & 1;
        const e = (meta >> 1) & 1;
        const w = meta & 1;
        const upN = (meta >> 7) & 1;
        const upS = (meta >> 6) & 1;
        const upE = (meta >> 5) & 1;
        const upW = (meta >> 4) & 1;

        const geoms = [];
        const hasEW = (e || w);
        const hasNS = (n || s);

        const makeHorizQuad = (x0, z0, x1, z1, yPos, matIdx, uvFn) => {
            const g = new THREE.PlaneGeometry(x1 - x0, z1 - z0);
            g.rotateX(-Math.PI / 2);
            g.translate((x0 + x1) * 0.5, yPos, (z0 + z1) * 0.5);
            const pos = g.attributes.position;
            const uv = g.attributes.uv;
            for (let i = 0; i < pos.count; i++) {
                uvFn(uv, i, pos.getX(i), pos.getZ(i));
            }
            uv.needsUpdate = true;
            const ds = makeDoubleSidedPlane(g, matIdx, false);
            g.dispose();
            return ds;
        };

        if (!hasEW && !hasNS) {
            geoms.push(makeHorizQuad(0.0, 0.0, 1.0, 1.0, 0.015, 2, (uv, i, px, pz) => {
                uv.setXY(i, px, 1.0 - pz);
            }));
        } else if (hasEW && !hasNS) {
            geoms.push(makeHorizQuad(0.0, 0.0, 1.0, 1.0, 0.015, 0, (uv, i, px, pz) => {
                uv.setXY(i, px, 1.0 - pz);
            }));
        } else if (!hasEW && hasNS) {
            geoms.push(makeHorizQuad(0.0, 0.0, 1.0, 1.0, 0.015, 0, (uv, i, px, pz) => {
                uv.setXY(i, pz, px);
            }));
        } else {
            const x0 = w ? 0.0 : (3 / 16);
            const x1 = e ? 1.0 : (13 / 16);
            const z0 = n ? 0.0 : (3 / 16);
            const z1 = s ? 1.0 : (13 / 16);
            geoms.push(makeHorizQuad(x0, z0, x1, z1, 0.015, 2, (uv, i, px, pz) => {
                uv.setXY(i, px, 1.0 - pz);
            }));
        }

        const makeUpQuad = (rotY, tx, tz) => {
            const g = new THREE.PlaneGeometry(1.0, 1.0);
            if (rotY !== 0) g.rotateY(rotY);
            g.translate(tx, 0.5, tz);
            const uv = g.attributes.uv;
            for (let i = 0; i < uv.count; i++) {
                const u = uv.getX(i), v = uv.getY(i);
                uv.setXY(i, v, u);
            }
            uv.needsUpdate = true;
            const ds = makeDoubleSidedPlane(g, 0, false);
            g.dispose();
            return ds;
        };

        if (upE) geoms.push(makeUpQuad(-Math.PI / 2, 0.984, 0.5));
        if (upW) geoms.push(makeUpQuad(Math.PI / 2, 0.016, 0.5));
        if (upS) geoms.push(makeUpQuad(Math.PI, 0.5, 0.984));
        if (upN) geoms.push(makeUpQuad(0, 0.5, 0.016));

        const mergedWire = mergeGeometriesPreservingGroups(geoms);
        if (geoms.length > 1) {
            for (let i = 0; i < geoms.length; i++) geoms[i].dispose();
        }
        return mergedWire;
    },
    torch: (config, meta = 0) => {
        const mount = Math.min(meta & 7, 4);
        const geom = new THREE.BoxGeometry(0.125, 0.625, 0.125);
        const uv = geom.attributes.uv;
        const norm = geom.attributes.normal;
        const u0 = 7 / 16, u1 = 9 / 16;
        for (let i = 0; i < uv.count; i++) {
            const ny = norm.getY(i);
            const su = uv.getX(i), sv = uv.getY(i);
            if (ny > 0.5) uv.setXY(i, u0 + su * (u1 - u0), (8 / 16) + sv * (2 / 16));
            else if (ny < -0.5) uv.setXY(i, u0 + su * (u1 - u0), sv * (2 / 16));
            else uv.setXY(i, u0 + su * (u1 - u0), sv * (10 / 16));
        }
        uv.needsUpdate = true;

        geom.translate(0, 0.3125, 0);
        if (mount === 0) geom.translate(0.5, 0.0, 0.5);
        else if (mount === 1) { geom.rotateZ(-0.40); geom.translate(0.0625, 0.20, 0.5); }
        else if (mount === 2) { geom.rotateZ(0.40); geom.translate(0.9375, 0.20, 0.5); }
        else if (mount === 3) { geom.rotateX(0.40); geom.translate(0.5, 0.20, 0.0625); }
        else if (mount === 4) { geom.rotateX(-0.40); geom.translate(0.5, 0.20, 0.9375); }

        geom.clearGroups();
        geom.addGroup(0, geom.index.count, 0);
        return splitGroupsByFaceNormal(geom);
    },
    redstone_torch: (config, meta = 0) => {
        const mount = Math.min(meta & 7, 4);
        const u0 = 7 / 16, u1 = 9 / 16;

        const makeCap = (rotX, ty, vMin, vSpan) => {
            const g = new THREE.PlaneGeometry(0.125, 0.125);
            g.rotateX(rotX);
            g.translate(0, ty, 0);
            const uv = g.attributes.uv;
            for (let i = 0; i < uv.count; i++) {
                uv.setXY(i, u0 + uv.getX(i) * (u1 - u0), vMin + uv.getY(i) * vSpan);
            }
            uv.needsUpdate = true;
            g.clearGroups();
            g.addGroup(0, g.index.count, 0);
            return g;
        };

        const makeSidePlate = (rotY, tx, tz) => {
            const g = new THREE.PlaneGeometry(0.5, 0.75);
            if (rotY !== 0) g.rotateY(rotY);
            g.translate(tx, 0.375, tz);
            const uv = g.attributes.uv;
            for (let i = 0; i < uv.count; i++) {
                uv.setXY(i, (4 / 16) + uv.getX(i) * (8 / 16), uv.getY(i) * (12 / 16));
            }
            uv.needsUpdate = true;
            g.clearGroups();
            g.addGroup(0, g.index.count, 0);
            return g;
        };

        const parts = [
            makeCap(-Math.PI / 2, 0.625, 8 / 16, 2 / 16),
            makeCap(Math.PI / 2, 0.0, 0, 2 / 16),
            makeSidePlate(0, 0, 0.0625),
            makeSidePlate(Math.PI, 0, -0.0625),
            makeSidePlate(Math.PI / 2, 0.0625, 0),
            makeSidePlate(-Math.PI / 2, -0.0625, 0)
        ];

        const geom = mergeGeometriesPreservingGroups(parts);
        for (let i = 0; i < parts.length; i++) parts[i].dispose();

        if (mount === 0) geom.translate(0.5, 0.0, 0.5);
        else if (mount === 1) { geom.rotateZ(-0.40); geom.translate(0.0625, 0.20, 0.5); }
        else if (mount === 2) { geom.rotateZ(0.40); geom.translate(0.9375, 0.20, 0.5); }
        else if (mount === 3) { geom.rotateX(0.40); geom.translate(0.5, 0.20, 0.0625); }
        else if (mount === 4) { geom.rotateX(-0.40); geom.translate(0.5, 0.20, 0.9375); }

        return geom;
    },
    lever: (config, meta = 0) => {
        const mount = Math.min(meta & 7, 5);
        const isOn = ((meta >> 3) & 1) !== 0;

        const base = new THREE.BoxGeometry(0.375, 0.1875, 0.50);
        const bNorm = base.attributes.normal;
        const bUv = base.attributes.uv;
        for (let i = 0; i < bUv.count; i++) {
            const nx = Math.abs(bNorm.getX(i));
            const ny = Math.abs(bNorm.getY(i));
            const su = bUv.getX(i), sv = bUv.getY(i);
            if (ny > 0.5) bUv.setXY(i, (5 / 16) + su * (6 / 16), (4 / 16) + sv * (8 / 16));
            else if (nx > 0.5) bUv.setXY(i, (4 / 16) + su * (8 / 16), sv * (3 / 16));
            else bUv.setXY(i, (5 / 16) + su * (6 / 16), sv * (3 / 16));
        }
        bUv.needsUpdate = true;
        base.translate(0, 0.09375, 0);
        base.clearGroups();
        base.addGroup(0, base.index.count, 0);

        const handle = new THREE.BoxGeometry(0.125, 0.625, 0.125);
        const uv = handle.attributes.uv;
        const norm = handle.attributes.normal;
        const u0 = 7 / 16, u1 = 9 / 16;
        for (let i = 0; i < uv.count; i++) {
            const ny = norm.getY(i);
            const su = uv.getX(i), sv = uv.getY(i);
            if (ny > 0.5) uv.setXY(i, u0 + su * (u1 - u0), (8 / 16) + sv * (2 / 16));
            else if (ny < -0.5) uv.setXY(i, u0 + su * (u1 - u0), sv * (2 / 16));
            else uv.setXY(i, u0 + su * (u1 - u0), sv * (10 / 16));
        }
        uv.needsUpdate = true;
        handle.translate(0, 0.3125, 0);
        handle.rotateX(isOn ? 0.65 : -0.65);
        handle.translate(0, 0.125, 0);
        handle.clearGroups();
        handle.addGroup(0, handle.index.count, 2);

        const merged = mergeGeometriesPreservingGroups([base, handle]);
        base.dispose();
        handle.dispose();

        if (mount === 0) {
            merged.translate(0.5, 0.0, 0.5);
        } else if (mount === 1) {
            merged.rotateX(Math.PI / 2);
            merged.rotateY(Math.PI / 2);
            merged.translate(0.0, 0.5, 0.5);
        } else if (mount === 2) {
            merged.rotateX(Math.PI / 2);
            merged.rotateY(-Math.PI / 2);
            merged.translate(1.0, 0.5, 0.5);
        } else if (mount === 3) {
            merged.rotateX(Math.PI / 2);
            merged.translate(0.5, 0.5, 0.0);
        } else if (mount === 4) {
            merged.rotateX(Math.PI / 2);
            merged.rotateY(Math.PI);
            merged.translate(0.5, 0.5, 1.0);
        } else if (mount === 5) {
            merged.rotateX(Math.PI);
            merged.translate(0.5, 1.0, 0.5);
        }

        return splitGroupsByFaceNormal(merged);
    },
    repeater: (config, meta = 0) => {
        const hasId = !!(config && typeof config.id === "number");
        const delayIdx = hasId
            ? (getBlockStateRawProp(config.id, meta, "delay") & 3)
            : (meta & 3);
        const isLocked = hasId
            ? !!getBlockStateProp(config.id, meta, "locked")
            : false;

        const parts = [createDiodeBaseGeometry()];
        addDiodeTorchPin(parts, 13 / 16, 8 / 16, 7 / 16, 4, 0.0625);

        const delayPinX = [9 / 16, 7 / 16, 5 / 16, 3 / 16][delayIdx];
        if (isLocked) {
            // Java Edition 準拠: 遅延ピン位置に幅2px・高さ2px・長さ12pxの岩盤バー (matIdx = 5)
            const bar = new THREE.BoxGeometry(2 / 16, 2 / 16, 12 / 16);
            const norm = bar.attributes.normal;
            const uv = bar.attributes.uv;
            for (let i = 0; i < uv.count; i++) {
                const nx = Math.abs(norm.getX(i));
                const ny = Math.abs(norm.getY(i));
                const su = uv.getX(i), sv = uv.getY(i);
                if (ny > 0.5) uv.setXY(i, (7 / 16) + su * (2 / 16), (2 / 16) + sv * (12 / 16));
                else if (nx > 0.5) uv.setXY(i, (2 / 16) + su * (12 / 16), (7 / 16) + sv * (2 / 16));
                else uv.setXY(i, (7 / 16) + su * (2 / 16), (7 / 16) + sv * (2 / 16));
            }
            uv.needsUpdate = true;
            bar.translate(delayPinX, 3 / 16, 0.5);
            bar.clearGroups();
            bar.addGroup(0, bar.index.count, 5);
            parts.push(bar);
        } else {
            addDiodeTorchPin(parts, delayPinX, 8 / 16, 7 / 16, 4, 0.0628);
        }

        const merged = mergeGeometriesPreservingGroups(parts);
        for (let i = 0; i < parts.length; i++) parts[i].dispose();
        return merged;
    },
    comparator: (config, meta = 0) => {
        const hasId = !!(config && typeof config.id === "number");
        const isPowered = hasId ? !!getBlockStateProp(config.id, meta, "powered") : false;
        const isSubtract = hasId ? (getBlockStateProp(config.id, meta, "mode") === "subtract") : false;

        // matIdx: 4 = redstone_torch_off, 5 = redstone_torch_on
        const rearMat = isPowered ? 5 : 4;
        const frontMat = isSubtract ? 5 : 4;
        const frontCapY = isSubtract ? (5 / 16) : (4 / 16);

        const parts = [createDiodeBaseGeometry()];
        addDiodeTorchPin(parts, 4 / 16, 5 / 16, 7 / 16, rearMat, 0.0625);
        addDiodeTorchPin(parts, 4 / 16, 11 / 16, 7 / 16, rearMat, 0.0626);
        addDiodeTorchPin(parts, 13 / 16, 8 / 16, frontCapY, frontMat, 0.0627);

        const merged = mergeGeometriesPreservingGroups(parts);
        for (let i = 0; i < parts.length; i++) parts[i].dispose();
        return merged;
    },
    chest: (config, meta = 0) => {
        const chestType = meta & 3; // 0:single, 1:left(+Z連結), 2:right(-Z連結)
        const { base, lid, lock } = createRawChestParts(chestType);
        const merged = mergeGeometriesPreservingGroups([base, lid, lock]);
        base.dispose();
        lid.dispose();
        lock.dispose();
        return merged;
    },
    hopper: (config, meta = 0) => {
        // meta: facing インデックス (0:down, 1:north, 2:east, 3:south, 4:west)
        // matIdx: 0=hopper_outside(side), 2=hopper_top(top), 3=hopper_inside(bottom)
        const facingIdx = meta & 7;
        const parts = [];

        const addPxBox = (x0, y0, z0, x1, y1, z1, topMatIdx = 0) => {
            const b = new THREE.BoxGeometry((x1 - x0) / 16, (y1 - y0) / 16, (z1 - z0) / 16);
            b.translate((x0 + x1) / 32, (y0 + y1) / 32, (z0 + z1) / 32);

            const pos = b.attributes.position;
            const norm = b.attributes.normal;
            const uv = b.attributes.uv;
            const idx = b.index;
            b.clearGroups();

            for (let i = 0; i < idx.count; i += 6) {
                const vi = idx.array[i] * 3;
                const nx = norm.array[vi];
                const ny = norm.array[vi + 1];
                const nz = norm.array[vi + 2];
                const matIdx = ny > 0.5 ? topMatIdx : 0;
                b.addGroup(i, 6, matIdx);

                for (let f = 0; f < 6; f++) {
                    const k = idx.array[i + f];
                    const vx = pos.array[k * 3];
                    const vy = pos.array[k * 3 + 1];
                    const vz = pos.array[k * 3 + 2];
                    let u = 0, v = 0;
                    if (Math.abs(ny) > 0.5) { u = vx; v = 1.0 - vz; }
                    else if (Math.abs(nx) > 0.5) { u = vz; v = vy; }
                    else { u = vx; v = vy; }
                    uv.array[k * 2] = u;
                    uv.array[k * 2 + 1] = v;
                }
            }
            uv.needsUpdate = true;
            parts.push(b);
        };

        // 1. 上部4辺のリム壁 (y = 10..16, 上面は hopper_top = matIdx 2)
        addPxBox(0, 10, 0, 16, 16, 2, 2);
        addPxBox(0, 10, 14, 16, 16, 16, 2);
        addPxBox(0, 10, 2, 2, 16, 14, 2);
        addPxBox(14, 10, 2, 16, 16, 14, 2);

        // 2. 内底板 (y = 10..11, 上面は hopper_inside = matIdx 3)
        addPxBox(2, 10, 2, 14, 11, 14, 3);

        // 3. 中段漏斗ボディ (y = 4..10)
        addPxBox(4, 4, 4, 12, 10, 12, 0);

        // 4. 注ぎ口 (0:down, 1:north[-Z], 2:east[+X], 3:south[+Z], 4:west[-X])
        if (facingIdx === 1) {
            addPxBox(6, 4, 0, 10, 8, 4, 0);
        } else if (facingIdx === 2) {
            addPxBox(12, 4, 6, 16, 8, 10, 0);
        } else if (facingIdx === 3) {
            addPxBox(6, 4, 12, 10, 8, 16, 0);
        } else if (facingIdx === 4) {
            addPxBox(0, 4, 6, 4, 8, 10, 0);
        } else {
            addPxBox(6, 0, 6, 10, 4, 10, 0);
        }

        const merged = mergeGeometriesPreservingGroups(parts);
        for (let i = 0; i < parts.length; i++) parts[i].dispose();
        return splitGroupsByFaceNormal(merged);
    },
    rail: (config, meta = 0) => {
        // shape: 0=N-S, 1=E-W, 2=asc_E, 3=asc_W, 4=asc_N, 5=asc_S, 6=SE, 7=SW, 8=NW, 9=NE
        const shape = meta & 15;
        const y0 = 1 / 16;
        // 坂道の上端を 1.0575 にすることで法線が常に +Y 優先となり平地レールと明度が完全一致
        const y1 = 1.0575;

        let yNW = y0, yNE = y0, ySE = y0, ySW = y0;
        if (shape === 2) { yNE = y1; ySE = y1; }       // ascending_east (+X上が高)
        else if (shape === 3) { yNW = y1; ySW = y1; }  // ascending_west (-X上が高)
        else if (shape === 4) { yNW = y1; yNE = y1; }  // ascending_north (-Z上が高)
        else if (shape === 5) { ySW = y1; ySE = y1; }  // ascending_south (+Z上が高)

        // 4頂点 [NW, NE, SE, SW] に対応する UV (rail_normal=縦N-S, rail_normal_turned=SEカーブ基準)
        let uvs;
        if (shape === 1 || shape === 2 || shape === 3) {
            uvs = [[0, 0], [0, 1], [1, 1], [1, 0]]; // E-W 90度回転
        } else if (shape === 7) {
            uvs = [[0, 0], [0, 1], [1, 1], [1, 0]]; // south_west
        } else if (shape === 8) {
            uvs = [[1, 0], [0, 0], [0, 1], [1, 1]]; // north_west
        } else if (shape === 9) {
            uvs = [[1, 1], [1, 0], [0, 0], [0, 1]]; // north_east
        } else {
            uvs = [[0, 1], [1, 1], [1, 0], [0, 0]]; // north_south / asc_N / asc_S / south_east
        }

        const corners = [
            [0, yNW, 0],
            [1, yNE, 0],
            [1, ySE, 1],
            [0, ySW, 1]
        ];

        // 表面(+Y) と 裏面(-Y) の2グループ（下から見上げても透けない）
        const pos = new Float32Array(24);
        const norm = new Float32Array(24);
        const uv = new Float32Array(16);
        const idx = new Uint16Array([
            0, 3, 2, 0, 2, 1, // 表面 (+Y)
            4, 6, 7, 4, 5, 6  // 裏面 (-Y)
        ]);

        for (let k = 0; k < 4; k++) {
            const c = corners[k];
            const u = uvs[k];
            const p3 = k * 3;
            const u2 = k * 2;
            pos[p3] = c[0]; pos[p3 + 1] = c[1]; pos[p3 + 2] = c[2];
            norm[p3] = 0; norm[p3 + 1] = 1; norm[p3 + 2] = 0;
            uv[u2] = u[0]; uv[u2 + 1] = u[1];

            const bp3 = (k + 4) * 3;
            const bu2 = (k + 4) * 2;
            pos[bp3] = c[0]; pos[bp3 + 1] = c[1] - 0.004; pos[bp3 + 2] = c[2];
            norm[bp3] = 0; norm[bp3 + 1] = -1; norm[bp3 + 2] = 0;
            uv[bu2] = u[0]; uv[bu2 + 1] = u[1];
        }

        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        geom.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
        geom.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
        geom.setIndex(new THREE.BufferAttribute(idx, 1));
        geom.clearGroups();
        geom.addGroup(0, 6, 0);
        geom.addGroup(6, 6, 0);
        return geom;
    },
    bed: (config, meta = 0) => {
        const hasId = !!(config && typeof config.id === "number");
        const dirName = hasId ? getBlockStateProp(config.id, meta, "bedDir") : "north";
        const isHead = hasId ? (getBlockStateProp(config.id, meta, "part") === "head") : true;

        // 6方向ごとにグループ分離（getBakedCustomTemplate の面別シェーディング＆ライト参照を正確に適用）
        // dir: 0:+X, 1:-X, 2:+Y, 3:-Y, 4:+Z, 5:-Z
        const dirNormals = [
            [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]
        ];
        const buckets = Array.from({ length: 6 }, () => ({ pos: [], norm: [], uv: [], idx: [], vCount: 0 }));

        const addQuad = (dir, c0, c1, c2, c3, u0, v0, u1, v1, u2, v2, u3, v3) => {
            const b = buckets[dir];
            const n = dirNormals[dir];
            const base = b.vCount;
            b.pos.push(
                c0[0], c0[1], c0[2],
                c1[0], c1[1], c1[2],
                c2[0], c2[1], c2[2],
                c3[0], c3[1], c3[2]
            );
            for (let k = 0; k < 4; k++) b.norm.push(n[0], n[1], n[2]);
            b.uv.push(
                u0 / 64, 1.0 - v0 / 64,
                u1 / 64, 1.0 - v1 / 64,
                u2 / 64, 1.0 - v2 / 64,
                u3 / 64, 1.0 - v3 / 64
            );
            b.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
            b.vCount += 4;
        };

        // マットレス本体（高さ y = 3/16 .. 9/16、基準向き: north = -Z が頭端, +Z が足端）
        const y0 = 3 / 16;
        const y1 = 9 / 16;

        if (isHead) {
            // +Y (上面: 枕が -Z 側、赤毛布が +Z 側)
            addQuad(2, [0, y1, 0], [0, y1, 1], [1, y1, 1], [1, y1, 0], 6, 6, 6, 22, 22, 22, 22, 6);
            // -Y (底面: 木目)
            addQuad(3, [0, y0, 1], [0, y0, 0], [1, y0, 0], [1, y0, 1], 28, 22, 28, 6, 44, 6, 44, 22);
            // -Z (頭端側面: 上辺 y1 が py=6 で上面の白枕へ接続、下辺 y0 が py=0 で木枠)
            addQuad(5, [1, y1, 0], [1, y0, 0], [0, y0, 0], [0, y1, 0], 22, 6, 22, 0, 6, 0, 6, 6);
            // +Z (足パーツとの接続面: プレビュー時にも赤く表示)
            addQuad(4, [0, y1, 1], [0, y0, 1], [1, y0, 1], [1, y1, 1], 6, 22, 6, 16, 22, 16, 22, 22);
            // -X (西側面: 展開図 [0..6, 6..22] を 90° 回転して上面左辺 px=6 へ接続)
            addQuad(1, [0, y1, 0], [0, y0, 0], [0, y0, 1], [0, y1, 1], 6, 6, 0, 6, 0, 22, 6, 22);
            // +X (東側面: 展開図 [22..28, 6..22] を 90° 回転して上面右辺 px=22 へ接続)
            addQuad(0, [1, y1, 1], [1, y0, 1], [1, y0, 0], [1, y1, 0], 22, 22, 28, 22, 28, 6, 22, 6);
        } else {
            // +Y (上面: 赤い掛け布団)
            addQuad(2, [0, y1, 0], [0, y1, 1], [1, y1, 1], [1, y1, 0], 6, 28, 6, 44, 22, 44, 22, 28);
            // -Y (底面: 木目)
            addQuad(3, [0, y0, 1], [0, y0, 0], [1, y0, 0], [1, y0, 1], 28, 44, 28, 28, 44, 28, 44, 44);
            // +Z (足端側面: [22..38, 22..28] ※上辺 y1 が py=28 で赤毛布側、下辺 y0 が py=22 で木枠側)
            addQuad(4, [0, y1, 1], [0, y0, 1], [1, y0, 1], [1, y1, 1], 22, 28, 22, 22, 38, 22, 38, 28);
            // -Z (頭パーツとの接続面)
            addQuad(5, [1, y1, 0], [1, y0, 0], [0, y0, 0], [0, y1, 0], 22, 28, 22, 34, 6, 34, 6, 28);
            // -X (西側面: [0..6, 28..44])
            addQuad(1, [0, y1, 0], [0, y0, 0], [0, y0, 1], [0, y1, 1], 6, 28, 0, 28, 0, 44, 6, 44);
            // +X (東側面: [22..28, 28..44])
            addQuad(0, [1, y1, 1], [1, y0, 1], [1, y0, 0], [1, y1, 0], 22, 44, 28, 44, 28, 28, 22, 28);
        }

        // 木製の脚 (3x3x3 px、高さ y = 0 .. 3/16)
        const addLeg = (lx0, lz0, lu, lv) => {
            const lx1 = lx0 + 3 / 16;
            const lz1 = lz0 + 3 / 16;
            const ly0 = 0;
            const ly1 = 3 / 16;
            addQuad(5, [lx1, ly1, lz0], [lx1, ly0, lz0], [lx0, ly0, lz0], [lx0, ly1, lz0], lu + 3, lv + 3, lu + 3, lv + 6, lu + 6, lv + 6, lu + 6, lv + 3);
            addQuad(4, [lx0, ly1, lz1], [lx0, ly0, lz1], [lx1, ly0, lz1], [lx1, ly1, lz1], lu + 9, lv + 3, lu + 9, lv + 6, lu + 12, lv + 6, lu + 12, lv + 3);
            addQuad(1, [lx0, ly1, lz0], [lx0, ly0, lz0], [lx0, ly0, lz1], [lx0, ly1, lz1], lu, lv + 3, lu, lv + 6, lu + 3, lv + 6, lu + 3, lv + 3);
            addQuad(0, [lx1, ly1, lz1], [lx1, ly0, lz1], [lx1, ly0, lz0], [lx1, ly1, lz0], lu + 6, lv + 3, lu + 6, lv + 6, lu + 9, lv + 6, lu + 9, lv + 3);
            addQuad(3, [lx0, ly0, lz1], [lx0, ly0, lz0], [lx1, ly0, lz0], [lx1, ly0, lz1], lu + 6, lv, lu + 6, lv + 3, lu + 9, lv + 3, lu + 9, lv);
        };

        if (isHead) {
            addLeg(0, 0, 50, 0);
            addLeg(13 / 16, 0, 50, 6);
        } else {
            addLeg(0, 13 / 16, 50, 12);
            addLeg(13 / 16, 13 / 16, 50, 18);
        }

        let totalVerts = 0;
        let totalIndices = 0;
        for (let d = 0; d < 6; d++) {
            totalVerts += buckets[d].vCount;
            totalIndices += buckets[d].idx.length;
        }

        const posArr = new Float32Array(totalVerts * 3);
        const normArr = new Float32Array(totalVerts * 3);
        const uvArr = new Float32Array(totalVerts * 2);
        const idxArr = new Uint16Array(totalIndices);
        const geom = new THREE.BufferGeometry();

        let vOff = 0;
        let iOff = 0;
        for (let d = 0; d < 6; d++) {
            const b = buckets[d];
            if (b.vCount === 0) continue;
            posArr.set(b.pos, vOff * 3);
            normArr.set(b.norm, vOff * 3);
            uvArr.set(b.uv, vOff * 2);
            const ic = b.idx.length;
            for (let k = 0; k < ic; k++) idxArr[iOff + k] = b.idx[k] + vOff;
            geom.addGroup(iOff, ic, 0);
            vOff += b.vCount;
            iOff += ic;
        }

        geom.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
        geom.setAttribute('normal', new THREE.BufferAttribute(normArr, 3));
        geom.setAttribute('uv', new THREE.BufferAttribute(uvArr, 2));
        geom.setIndex(new THREE.BufferAttribute(idxArr, 1));

        // ブロック中心 (0.5, 0, 0.5) 基準で bedDir 方向へ回転（法線も自動で回転）
        let rotY = 0;
        if (dirName === "east") rotY = -Math.PI / 2;
        else if (dirName === "south") rotY = Math.PI;
        else if (dirName === "west") rotY = Math.PI / 2;

        if (rotY !== 0) {
            geom.translate(-0.5, 0, -0.5);
            geom.rotateY(rotY);
            geom.translate(0.5, 0, 0.5);
        }
        return geom;
    },
    bed_item: () => {
        // インベントリ・ホットバー・手持ち・ドロップ専用の 2マス長フルベッドモデル (1.0 x 9/16 x 2.0)
        const pos = [];
        const norm = [];
        const uv = [];
        const idx = [];
        let vBase = 0;

        const addQuad = (c0, c1, c2, c3, n, u0, v0, u1, v1, u2, v2, u3, v3) => {
            pos.push(
                c0[0], c0[1], c0[2],
                c1[0], c1[1], c1[2],
                c2[0], c2[1], c2[2],
                c3[0], c3[1], c3[2]
            );
            for (let k = 0; k < 4; k++) norm.push(n[0], n[1], n[2]);
            uv.push(
                u0 / 64, 1.0 - v0 / 64,
                u1 / 64, 1.0 - v1 / 64,
                u2 / 64, 1.0 - v2 / 64,
                u3 / 64, 1.0 - v3 / 64
            );
            idx.push(vBase, vBase + 1, vBase + 2, vBase, vBase + 2, vBase + 3);
            vBase += 4;
        };

        const y0 = 3 / 16;
        const y1 = 9 / 16;

        // 1. 頭側半分 (z = 0 .. 1、継ぎ目の +Z 内面は省略)
        addQuad([0, y1, 0], [0, y1, 1], [1, y1, 1], [1, y1, 0], [0, 1, 0], 6, 6, 6, 22, 22, 22, 22, 6);
        addQuad([0, y0, 1], [0, y0, 0], [1, y0, 0], [1, y0, 1], [0, -1, 0], 28, 22, 28, 6, 44, 6, 44, 22);
        addQuad([1, y1, 0], [1, y0, 0], [0, y0, 0], [0, y1, 0], [0, 0, -1], 22, 6, 22, 0, 6, 0, 6, 6);
        addQuad([0, y1, 0], [0, y0, 0], [0, y0, 1], [0, y1, 1], [-1, 0, 0], 6, 6, 0, 6, 0, 22, 6, 22);
        addQuad([1, y1, 1], [1, y0, 1], [1, y0, 0], [1, y1, 0], [1, 0, 0], 22, 22, 28, 22, 28, 6, 22, 6);

        // 2. 足側半分 (z = 1 .. 2、継ぎ目の -Z 内面は省略)
        addQuad([0, y1, 1], [0, y1, 2], [1, y1, 2], [1, y1, 1], [0, 1, 0], 6, 28, 6, 44, 22, 44, 22, 28);
        addQuad([0, y0, 2], [0, y0, 1], [1, y0, 1], [1, y0, 2], [0, -1, 0], 28, 44, 28, 28, 44, 28, 44, 44);
        addQuad([0, y1, 2], [0, y0, 2], [1, y0, 2], [1, y1, 2], [0, 0, 1], 22, 28, 22, 22, 38, 22, 38, 28);
        addQuad([0, y1, 1], [0, y0, 1], [0, y0, 2], [0, y1, 2], [-1, 0, 0], 6, 28, 0, 28, 0, 44, 6, 44);
        addQuad([1, y1, 2], [1, y0, 2], [1, y0, 1], [1, y1, 1], [1, 0, 0], 22, 44, 28, 44, 28, 28, 22, 28);

        // 3. 四隅の木製脚 4本
        const addLeg = (lx0, lz0, lu, lv) => {
            const lx1 = lx0 + 3 / 16;
            const lz1 = lz0 + 3 / 16;
            const ly0 = 0;
            const ly1 = 3 / 16;
            addQuad([lx1, ly1, lz0], [lx1, ly0, lz0], [lx0, ly0, lz0], [lx0, ly1, lz0], [0, 0, -1], lu + 3, lv + 3, lu + 3, lv + 6, lu + 6, lv + 6, lu + 6, lv + 3);
            addQuad([lx0, ly1, lz1], [lx0, ly0, lz1], [lx1, ly0, lz1], [lx1, ly1, lz1], [0, 0, 1], lu + 9, lv + 3, lu + 9, lv + 6, lu + 12, lv + 6, lu + 12, lv + 3);
            addQuad([lx0, ly1, lz0], [lx0, ly0, lz0], [lx0, ly0, lz1], [lx0, ly1, lz1], [-1, 0, 0], lu, lv + 3, lu, lv + 6, lu + 3, lv + 6, lu + 3, lv + 3);
            addQuad([lx1, ly1, lz1], [lx1, ly0, lz1], [lx1, ly0, lz0], [lx1, ly1, lz0], [1, 0, 0], lu + 6, lv + 3, lu + 6, lv + 6, lu + 9, lv + 6, lu + 9, lv + 3);
            addQuad([lx0, ly0, lz1], [lx0, ly0, lz0], [lx1, ly0, lz0], [lx1, ly0, lz1], [0, -1, 0], lu + 6, lv, lu + 6, lv + 3, lu + 9, lv + 3, lu + 9, lv);
        };

        addLeg(0, 0, 50, 0);
        addLeg(13 / 16, 0, 50, 6);
        addLeg(0, 29 / 16, 50, 12);
        addLeg(13 / 16, 29 / 16, 50, 18);

        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
        geom.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
        geom.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
        geom.setIndex(idx);
        geom.clearGroups();
        geom.addGroup(0, idx.length, 0);
        return geom;
    },
    fire: (config, meta = 1) => {
        // Minecraft Java Edition blockstates/fire.json + template_fire_side / template_fire_floor / template_fire_up 完全準拠
        // meta bit0:床(1), bit1:+X(2), bit2:-X(4), bit3:+Z(8), bit4:-Z(16), bit5:+Y天井(32)
        const mask = (meta & 63) || 1;
        const pos = [];
        const norm = [];
        const uv = [];
        const idx = [];
        let vCount = 0;

        const addQuad = (c0, c1, c2, c3, nx, ny, nz, flipU = false) => {
            const base = vCount;
            pos.push(
                c0[0], c0[1], c0[2],
                c1[0], c1[1], c1[2],
                c2[0], c2[1], c2[2],
                c3[0], c3[1], c3[2]
            );
            for (let k = 0; k < 4; k++) norm.push(nx, ny, nz);
            if (flipU) {
                uv.push(1, 1, 0, 1, 0, 0, 1, 0);
            } else {
                uv.push(0, 1, 1, 1, 1, 0, 0, 0);
            }
            idx.push(base, base + 3, base + 2, base, base + 2, base + 1);
            vCount += 4;

            const backBase = vCount;
            pos.push(
                c1[0], c1[1], c1[2],
                c0[0], c0[1], c0[2],
                c3[0], c3[1], c3[2],
                c2[0], c2[1], c2[2]
            );
            for (let k = 0; k < 4; k++) norm.push(-nx, -ny, -nz);
            if (flipU) {
                uv.push(0, 1, 1, 1, 1, 0, 0, 0);
            } else {
                uv.push(1, 1, 0, 1, 0, 0, 1, 0);
            }
            idx.push(backBase, backBase + 3, backBase + 2, backBase, backBase + 2, backBase + 1);
            vCount += 4;
        };

        const h = 22.4 / 16; // 1.4 ブロック（本家 template_fire_side / floor 共通高さ）
        const e = 0.01;      // 外周壁オフセット（Zファイティング回避）

        if (mask & 1) {
            // 1. 外周4面（template_fire_side.json 準拠: ブロック4辺へ完全垂直に配置）
            addQuad([e, h, 0.0], [e, h, 1.0], [e, 0.0, 1.0], [e, 0.0, 0.0], -1, 0, 0, false);
            addQuad([1.0 - e, h, 1.0], [1.0 - e, h, 0.0], [1.0 - e, 0.0, 0.0], [1.0 - e, 0.0, 1.0], 1, 0, 0, true);
            addQuad([1.0, h, e], [0.0, h, e], [0.0, 0.0, e], [1.0, 0.0, e], 0, 0, -1, false);
            addQuad([0.0, h, 1.0 - e], [1.0, h, 1.0 - e], [1.0, 0.0, 1.0 - e], [0.0, 0.0, 1.0 - e], 0, 0, 1, true);

            // 2. 内側4面（template_fire_floor.json 準拠: 各辺から中央へ 22.5° 内向き傾斜して交差）
            const rad = 22.5 * Math.PI / 180;
            const topY = h * Math.cos(rad);
            const tilt = h * Math.sin(rad);
            const eIn = 0.02;

            addQuad([eIn + tilt, topY, 0.0], [eIn + tilt, topY, 1.0], [eIn, 0.0, 1.0], [eIn, 0.0, 0.0], 1, 0, 0, true);
            addQuad([1.0 - eIn - tilt, topY, 1.0], [1.0 - eIn - tilt, topY, 0.0], [1.0 - eIn, 0.0, 0.0], [1.0 - eIn, 0.0, 1.0], -1, 0, 0, false);
            addQuad([1.0, topY, eIn + tilt], [0.0, topY, eIn + tilt], [0.0, 0.0, eIn], [1.0, 0.0, eIn], 0, 0, 1, true);
            addQuad([0.0, topY, 1.0 - eIn - tilt], [1.0, topY, 1.0 - eIn - tilt], [1.0, 0.0, 1.0 - eIn], [0.0, 0.0, 1.0 - eIn], 0, 0, -1, false);
        }
        if (mask & 2) { // +X 壁貼り付き（垂直）
            addQuad([1.0 - e, h, 1.0], [1.0 - e, h, 0.0], [1.0 - e, 0.0, 0.0], [1.0 - e, 0.0, 1.0], -1, 0, 0, false);
        }
        if (mask & 4) { // -X 壁貼り付き（垂直）
            addQuad([e, h, 0.0], [e, h, 1.0], [e, 0.0, 1.0], [e, 0.0, 0.0], 1, 0, 0, false);
        }
        if (mask & 8) { // +Z 壁貼り付き（垂直）
            addQuad([0.0, h, 1.0 - e], [1.0, h, 1.0 - e], [1.0, 0.0, 1.0 - e], [0.0, 0.0, 1.0 - e], 0, 0, -1, false);
        }
        if (mask & 16) { // -Z 壁貼り付き（垂直）
            addQuad([1.0, h, e], [0.0, h, e], [0.0, 0.0, e], [1.0, 0.0, e], 0, 0, 1, false);
        }
        if (mask & 32) { // +Y 天井貼り付き（template_fire_up.json 準拠）
            addQuad([0.0, 0.99, 0.0], [1.0, 0.99, 0.0], [1.0, 0.75, 1.0], [0.0, 0.75, 1.0], 0, -1, 0, false);
            addQuad([1.0, 0.99, 1.0], [0.0, 0.99, 1.0], [0.0, 0.75, 0.0], [1.0, 0.75, 0.0], 0, -1, 0, true);
        }

        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
        geom.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
        geom.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
        geom.setIndex(idx);
        geom.clearGroups();
        geom.addGroup(0, idx.length, 0);
        return geom;
    },
    vine: (config, meta = 1) => {
        // bit0:north(-Z壁), bit1:south(+Z壁), bit2:east(+X壁), bit3:west(-X壁), bit4:up(+Y天井)
        const mask = (meta & 31) || 1;
        const pos = [];
        const norm = [];
        const uv = [];
        const idx = [];
        let vCount = 0;

        const addQuad = (c0, c1, c2, c3, nx, ny, nz) => {
            const base = vCount;
            pos.push(
                c0[0], c0[1], c0[2],
                c1[0], c1[1], c1[2],
                c2[0], c2[1], c2[2],
                c3[0], c3[1], c3[2]
            );
            for (let k = 0; k < 4; k++) norm.push(nx, ny, nz);
            uv.push(0, 1, 1, 1, 1, 0, 0, 0);
            idx.push(base, base + 3, base + 2, base, base + 2, base + 1);
            vCount += 4;

            const backBase = vCount;
            pos.push(
                c1[0], c1[1], c1[2],
                c0[0], c0[1], c0[2],
                c3[0], c3[1], c3[2],
                c2[0], c2[1], c2[2]
            );
            for (let k = 0; k < 4; k++) norm.push(-nx, -ny, -nz);
            uv.push(1, 1, 0, 1, 0, 0, 1, 0);
            idx.push(backBase, backBase + 3, backBase + 2, backBase, backBase + 2, backBase + 1);
            vCount += 4;
        };

        const e = 0.02;
        if (mask & 1) { // north (-Z 壁)
            addQuad([0, 1, e], [1, 1, e], [1, 0, e], [0, 0, e], 0, 0, 1);
        }
        if (mask & 2) { // south (+Z 壁)
            addQuad([1, 1, 1 - e], [0, 1, 1 - e], [0, 0, 1 - e], [1, 0, 1 - e], 0, 0, -1);
        }
        if (mask & 4) { // east (+X 壁)
            addQuad([1 - e, 1, 0], [1 - e, 1, 1], [1 - e, 0, 1], [1 - e, 0, 0], -1, 0, 0);
        }
        if (mask & 8) { // west (-X 壁)
            addQuad([e, 1, 1], [e, 1, 0], [e, 0, 0], [e, 0, 1], 1, 0, 0);
        }
        if (mask & 16) { // up (+Y 天井)
            addQuad([0, 1 - e, 0], [1, 1 - e, 0], [1, 1 - e, 1], [0, 1 - e, 1], 0, -1, 0);
        }

        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
        geom.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
        geom.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
        geom.setIndex(idx);
        geom.clearGroups();
        geom.addGroup(0, idx.length, 0);
        return geom;
    },
    soul_sand: () => {
        const geom = new THREE.BoxGeometry(1, 1, 1);
        geom.translate(0.5, 0.5, 0.5);
        return geom;
    },
    enchanting_table: () => {
        // Java Edition models/block/enchanting_table.json 準拠: 高さ 12/16 (0.75) ブロック
        const h = 12 / 16;
        const geom = new THREE.BoxGeometry(1, h, 1);
        geom.translate(0.5, h * 0.5, 0.5);
        const posAttr = geom.getAttribute('position');
        const normAttr = geom.getAttribute('normal');
        const uvAttr = geom.getAttribute('uv');
        const indexAttr = geom.index;

        geom.clearGroups();
        for (let i = 0; i < indexAttr.count; i += 6) {
            const vi = indexAttr.array[i] * 3;
            const nx = normAttr.array[vi];
            const ny = normAttr.array[vi + 1];
            const nz = normAttr.array[vi + 2];

            let matIdx = 0;
            if (nx > 0.5) matIdx = 0;
            else if (nx < -0.5) matIdx = 1;
            else if (ny > 0.5) matIdx = 2;
            else if (ny < -0.5) matIdx = 3;
            else if (nz > 0.5) matIdx = 4;
            else if (nz < -0.5) matIdx = 5;

            geom.addGroup(i, 6, matIdx);

            for (let f = 0; f < 6; f++) {
                const idx = indexAttr.array[i + f];
                const vx = posAttr.array[idx * 3];
                const vy = posAttr.array[idx * 3 + 1];
                const vz = posAttr.array[idx * 3 + 2];
                let u = 0, v = 0;
                switch (matIdx) {
                    case 0: u = 1.0 - vz; v = vy; break;
                    case 1: u = vz; v = vy; break;
                    case 2: u = vx; v = 1.0 - vz; break;
                    case 3: u = vx; v = vz; break;
                    case 4: u = vx; v = vy; break;
                    case 5: u = 1.0 - vx; v = vy; break;
                }
                uvAttr.array[idx * 2] = u;
                uvAttr.array[idx * 2 + 1] = v;
            }
        }
        uvAttr.needsUpdate = true;
        return geom;
    },
    end_portal_frame: (config, meta = 0) => {
        // Java Edition models/block/end_portal_frame.json / end_portal_frame_filled.json 準拠
        // matIdx: 0=side(endframe_side), 2=top(endframe_top), 3=bottom(end_stone), 4=eye(endframe_eye)
        // ※ 4方向の向き回転は blockstate.js の getTransformMeta へ一元化（二重回転による相殺を防止）
        const hasId = !!(config && typeof config.id === "number");
        const hasEye = hasId
            ? !!getBlockStateProp(config.id, meta, "eye")
            : (((meta >> 2) & 1) !== 0);

        const parts = [];
        const baseH = 13 / 16;
        const base = new THREE.BoxGeometry(1, baseH, 1);
        base.translate(0.5, baseH * 0.5, 0.5);

        const bPos = base.getAttribute('position');
        const bNorm = base.getAttribute('normal');
        const bUv = base.getAttribute('uv');
        const bIdx = base.index;
        base.clearGroups();
        for (let i = 0; i < bIdx.count; i += 6) {
            const vi = bIdx.array[i] * 3;
            const nx = bNorm.array[vi];
            const ny = bNorm.array[vi + 1];
            const nz = bNorm.array[vi + 2];
            const matIdx = ny > 0.5 ? 2 : (ny < -0.5 ? 3 : 0);
            base.addGroup(i, 6, matIdx);

            for (let f = 0; f < 6; f++) {
                const k = bIdx.array[i + f];
                const vx = bPos.array[k * 3];
                const vy = bPos.array[k * 3 + 1];
                const vz = bPos.array[k * 3 + 2];
                let u = 0, v = 0;
                if (ny > 0.5) { u = vx; v = 1.0 - vz; }
                else if (ny < -0.5) { u = vx; v = vz; }
                else if (nx > 0.5) { u = 1.0 - vz; v = vy; }
                else if (nx < -0.5) { u = vz; v = vy; }
                else if (nz > 0.5) { u = vx; v = vy; }
                else { u = 1.0 - vx; v = vy; }
                bUv.array[k * 2] = u;
                bUv.array[k * 2 + 1] = v;
            }
        }
        bUv.needsUpdate = true;
        parts.push(base);

        if (hasEye) {
            const eyeBox = new THREE.BoxGeometry(8 / 16, 3 / 16, 8 / 16);
            eyeBox.translate(0.5, 14.5 / 16, 0.5);
            const eNorm = eyeBox.getAttribute('normal');
            const eUv = eyeBox.getAttribute('uv');
            for (let i = 0; i < eUv.count; i++) {
                const ny = eNorm.getY(i);
                const su = eUv.getX(i);
                const sv = eUv.getY(i);
                // endframe_eye.png (16x16) の中央 8x8 領域 [4..12, 4..12] のみを切り抜く
                const u = (4 + su * 8) / 16;
                const v = (Math.abs(ny) >= 0.5)
                    ? ((4 + sv * 8) / 16)
                    : ((4 + sv * 3) / 16);
                eUv.setXY(i, u, v);
            }
            eUv.needsUpdate = true;
            eyeBox.clearGroups();
            eyeBox.addGroup(0, eyeBox.index.count, 4);
            parts.push(eyeBox);
        }

        const merged = mergeGeometriesPreservingGroups(parts);
        if (parts.length > 1) {
            for (let i = 0; i < parts.length; i++) parts[i].dispose();
        }

        return splitGroupsByFaceNormal(merged);
    },
    flower_pot: (config, meta = 0) => {
        // Java Edition models/block/flower_pot.json 準拠:
        // matIdx: 0=side(flower_pot), 2=top(植えた植物テクスチャ), 3=bottom(dirt)
        const parts = [];
        const addWorldUvBox = (x0, y0, z0, x1, y1, z1, matIdx) => {
            const b = new THREE.BoxGeometry((x1 - x0) / 16, (y1 - y0) / 16, (z1 - z0) / 16);
            b.translate((x0 + x1) / 32, (y0 + y1) / 32, (z0 + z1) / 32);
            const pos = b.getAttribute('position');
            const norm = b.getAttribute('normal');
            const uv = b.getAttribute('uv');
            for (let i = 0; i < pos.count; i++) {
                const nx = Math.abs(norm.getX(i));
                const ny = Math.abs(norm.getY(i));
                const vx = pos.getX(i), vy = pos.getY(i), vz = pos.getZ(i);
                if (ny > 0.5) uv.setXY(i, vx, 1.0 - vz);
                else if (nx > 0.5) uv.setXY(i, vz, vy);
                else uv.setXY(i, vx, vy);
            }
            uv.needsUpdate = true;
            b.clearGroups();
            b.addGroup(0, b.index.count, matIdx);
            parts.push(b);
        };

        // 1. 鉢の外壁4枚 (5..11 x 0..6 x 5..11) + 底板 (6..10 x 0..1 x 6..10)
        addWorldUvBox(5, 0, 5, 6, 6, 11, 0);
        addWorldUvBox(10, 0, 5, 11, 6, 11, 0);
        addWorldUvBox(6, 0, 5, 10, 6, 6, 0);
        addWorldUvBox(6, 0, 10, 10, 6, 11, 0);
        addWorldUvBox(6, 0, 6, 10, 1, 10, 0);

        // 2. 内底の土 (6..10 x 1..4 x 6..10)
        addWorldUvBox(6, 1, 6, 10, 4, 10, 3);

        // 3. 植えられた植物 (meta: 0=empty, 1..17=cross植物, 18=cactus)
        const contentIdx = meta & 31;
        if (contentIdx === 18) {
            // サボテン: 鉢中央から生える 4x12x4 px の角柱
            const cBox = new THREE.BoxGeometry(4 / 16, 12 / 16, 4 / 16);
            cBox.translate(0.5, 10 / 16, 0.5);
            cBox.clearGroups();
            cBox.addGroup(0, cBox.index.count, 2);
            parts.push(cBox);
        } else if (contentIdx > 0) {
            // 花・苗木・キノコ・枯れ木: 鉢の土(y=4/16)から伸びる交差クロスプレーン
            const p1 = new THREE.PlaneGeometry(0.75, 0.75);
            p1.rotateY(Math.PI / 4);
            const p2 = new THREE.PlaneGeometry(0.75, 0.75);
            p2.rotateY(-Math.PI / 4);
            const crossSingle = BufferGeometryUtils.mergeBufferGeometries([p1, p2], false);
            p1.dispose();
            p2.dispose();
            crossSingle.translate(0.5, 10 / 16, 0.5);
            const crossDouble = makeDoubleSidedPlane(crossSingle, 2, false);
            crossSingle.dispose();
            parts.push(crossDouble);
        }

        const merged = mergeGeometriesPreservingGroups(parts);
        for (let i = 0; i < parts.length; i++) parts[i].dispose();
        return splitGroupsByFaceNormal(merged);
    },
    tripwire_hook: (config, meta = 0) => {
        // Java Edition models/block/tripwire_hook*.json 準拠
        // meta: bits 0..1=facing(0:north,1:east,2:south,3:west), bit2=attached, bit3=powered
        // matIdx: 0=木製土台・レバー(planks_oak), 2=中抜き鉄リング(stone), 3=張られた糸(trip_wire)
        const facingIdx = meta & 3;
        const isAttached = ((meta >> 2) & 1) !== 0;
        const isPowered = ((meta >> 3) & 1) !== 0;

        const parts = [];
        const addBoxPx = (x0, y0, z0, x1, y1, z1, matIdx, rotX = 0, pivotY = 0, pivotZ = 0) => {
            const b = new THREE.BoxGeometry((x1 - x0) / 16, (y1 - y0) / 16, (z1 - z0) / 16);
            b.translate((x0 + x1) / 32, (y0 + y1) / 32, (z0 + z1) / 32);
            const pos = b.attributes.position;
            const norm = b.attributes.normal;
            const uv = b.attributes.uv;
            for (let i = 0; i < pos.count; i++) {
                const nx = Math.abs(norm.getX(i));
                const ny = Math.abs(norm.getY(i));
                const vx = pos.getX(i), vy = pos.getY(i), vz = pos.getZ(i);
                if (ny > 0.5) uv.setXY(i, vx, 1.0 - vz);
                else if (nx > 0.5) uv.setXY(i, vz, vy);
                else uv.setXY(i, vx, vy);
            }
            uv.needsUpdate = true;
            if (rotX !== 0) {
                b.translate(0, -pivotY / 16, -pivotZ / 16);
                b.rotateX(rotX);
                b.translate(0, pivotY / 16, pivotZ / 16);
            }
            b.clearGroups();
            b.addGroup(0, b.index.count, matIdx);
            parts.push(b);
        };

        // 基準向き north(-Z突き出し): 壁は +Z (z=16px) 側、選択枠は [5..11, 0..10, 10..16]
        // 1. 木製ベース (4x8x2 px・Java Edition 準拠 y=1..9)
        addBoxPx(6, 1, 14, 10, 9, 16, 0);

        // 2. 木製レバー軸 + 先端の中抜き3D鉄リング（同じ支点 (8, 5.5, 14) で一体回転）
        // 全状態とも下向き角度（未接続 -0.25 -> 接続 -0.45 -> 起動 -0.68）
        const leverTilt = isPowered ? -0.68 : (isAttached ? -0.45 : -0.25);
        addBoxPx(7.4, 4.9, 11.0, 8.6, 6.1, 14.5, 0, leverTilt, 5.5, 14);

        // 中央に 1.4x1.1 px の穴が開いた鉄リング（外寸 2.6x2.3 px, 厚み 0.7 px）
        addBoxPx(6.7, 5.15, 10.5, 9.3, 5.85, 11.1, 2, leverTilt, 5.5, 14); // 根元辺
        addBoxPx(6.7, 5.15, 8.8, 9.3, 5.85, 9.4, 2, leverTilt, 5.5, 14);   // 先端辺
        addBoxPx(6.7, 5.15, 9.4, 7.3, 5.85, 10.5, 2, leverTilt, 5.5, 14);  // 左辺
        addBoxPx(8.7, 5.15, 9.4, 9.3, 5.85, 10.5, 2, leverTilt, 5.5, 14);  // 右辺

        // 3. 接続時はリング先端からブロック前端 (z=0, y=1.5/16) へ糸を隙間なく接続
        if (isAttached) {
            const ringL = 4.9;
            const hookY = Math.max(1.5 / 16, (5.5 + ringL * Math.sin(leverTilt)) / 16);
            const hookZ = (14 - ringL * Math.cos(leverTilt)) / 16;
            const edgeY = 1.5 / 16;
            const halfW = 0.5 / 16;
            const vMin = 12 / 16;
            const vMax = 14 / 16;

            const wirePos = new Float32Array([
                // 表面 (+Y)
                0.5 - halfW, edgeY, 0.0,
                0.5 + halfW, edgeY, 0.0,
                0.5 + halfW, hookY, hookZ,
                0.5 - halfW, hookY, hookZ,
                // 裏面 (-Y)
                0.5 - halfW, edgeY, 0.0,
                0.5 + halfW, edgeY, 0.0,
                0.5 + halfW, hookY, hookZ,
                0.5 - halfW, hookY, hookZ
            ]);
            const wireNorm = new Float32Array([
                0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0,
                0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0
            ]);
            const wireUv = new Float32Array([
                0.0, vMin, 0.0, vMax, hookZ, vMax, hookZ, vMin,
                0.0, vMin, 0.0, vMax, hookZ, vMax, hookZ, vMin
            ]);
            const wireIdx = new Uint16Array([
                0, 3, 2, 0, 2, 1,
                4, 6, 7, 4, 5, 6
            ]);

            const wg = new THREE.BufferGeometry();
            wg.setAttribute('position', new THREE.BufferAttribute(wirePos, 3));
            wg.setAttribute('normal', new THREE.BufferAttribute(wireNorm, 3));
            wg.setAttribute('uv', new THREE.BufferAttribute(wireUv, 2));
            wg.setIndex(new THREE.BufferAttribute(wireIdx, 1));
            wg.clearGroups();
            wg.addGroup(0, 12, 3);
            parts.push(wg);
        }

        const merged = mergeGeometriesPreservingGroups(parts);
        for (let i = 0; i < parts.length; i++) parts[i].dispose();

        let rotY = 0;
        if (facingIdx === 1) rotY = -Math.PI / 2;     // east
        else if (facingIdx === 2) rotY = Math.PI;     // south
        else if (facingIdx === 3) rotY = Math.PI / 2; // west
        if (rotY !== 0) {
            merged.translate(-0.5, 0, -0.5);
            merged.rotateY(rotY);
            merged.translate(0.5, 0, 0.5);
        }
        return splitGroupsByFaceNormal(merged);
    },
    tripwire: (config, meta = 0) => {
        // meta: bit0=powered, bit1=attached, bit2=north, bit3=south, bit4=east, bit5=west
        const isAttached = ((meta >> 1) & 1) !== 0;
        const n = ((meta >> 2) & 1) !== 0;
        const s = ((meta >> 3) & 1) !== 0;
        const e = ((meta >> 4) & 1) !== 0;
        const w = ((meta >> 5) & 1) !== 0;

        // Java Edition 準拠:
        // attached=true  -> y=1.5/16, 幅 1.0px (trip_wire.png y=2..4 -> v=12/16..14/16)
        // attached=false -> y=0.75/16, 幅 1.0px (trip_wire.png y=0..2 -> v=14/16..16/16)
        const y = isAttached ? (1.5 / 16) : (0.75 / 16);
        const halfW = 0.5 / 16;
        const vMin = isAttached ? (12 / 16) : (14 / 16);
        const vSpan = 2 / 16;
        const parts = [];

        const addStrand = (x0, z0, x1, z1, alongX) => {
            const g = new THREE.PlaneGeometry(x1 - x0, z1 - z0);
            g.rotateX(-Math.PI / 2);
            g.translate((x0 + x1) * 0.5, y, (z0 + z1) * 0.5);
            const uv = g.attributes.uv;
            for (let i = 0; i < uv.count; i++) {
                const su = uv.getX(i);
                const sv = uv.getY(i);
                if (alongX) {
                    uv.setXY(i, su, vMin + sv * vSpan);
                } else {
                    uv.setXY(i, sv, vMin + su * vSpan);
                }
            }
            uv.needsUpdate = true;
            const ds = makeDoubleSidedPlane(g, 0, false);
            g.dispose();
            parts.push(ds);
        };

        if (!n && !s && !e && !w) {
            // 単独設置時: 中央に短い十字表示
            addStrand(0.5 - halfW, 0.25, 0.5 + halfW, 0.75, false);
            addStrand(0.25, 0.5 - halfW, 0.75, 0.5 + halfW, true);
        } else {
            if (n || s) addStrand(0.5 - halfW, n ? 0.0 : (0.5 - halfW), 0.5 + halfW, s ? 1.0 : (0.5 + halfW), false);
            if (e || w) addStrand(w ? 0.0 : (0.5 - halfW), 0.5 - halfW, e ? 1.0 : (0.5 + halfW), 0.5 + halfW, true);
        }

        const merged = mergeGeometriesPreservingGroups(parts);
        if (parts.length > 1) {
            for (let i = 0; i < parts.length; i++) parts[i].dispose();
        }
        return merged;
    },
    nether_portal: (config, meta = 0) => {
        // Java Edition 1.10 models/block/nether_portal_ns.json / nether_portal_ew.json 準拠
        // axis='x' (meta bit0 === 0): 東西方向に広がる板 (z = 6/16 .. 10/16)
        // axis='z' (meta bit0 === 1): 南北方向に広がる板 (x = 6/16 .. 10/16)
        const hasId = !!(config && typeof config.id === "number");
        const axis = hasId ? getBlockStateProp(config.id, meta, "axis") : ((meta & 1) ? "z" : "x");
        const minT = 6 / 16;
        const maxT = 10 / 16;

        const pos = [];
        const norm = [];
        const uv = [];
        const idx = [];
        let vBase = 0;

        const addQuad = (c0, c1, c2, c3, nx, ny, nz) => {
            pos.push(
                c0[0], c0[1], c0[2],
                c1[0], c1[1], c1[2],
                c2[0], c2[1], c2[2],
                c3[0], c3[1], c3[2]
            );
            for (let k = 0; k < 4; k++) norm.push(nx, ny, nz);
            uv.push(0, 1, 1, 1, 1, 0, 0, 0);
            idx.push(vBase, vBase + 3, vBase + 2, vBase, vBase + 2, vBase + 1);
            vBase += 4;
        };

        if (axis === "z") {
            addQuad([maxT, 1, 1], [maxT, 1, 0], [maxT, 0, 0], [maxT, 0, 1], 1, 0, 0);
            addQuad([minT, 1, 0], [minT, 1, 1], [minT, 0, 1], [minT, 0, 0], -1, 0, 0);
        } else {
            addQuad([0, 1, maxT], [1, 1, maxT], [1, 0, maxT], [0, 0, maxT], 0, 0, 1);
            addQuad([1, 1, minT], [0, 1, minT], [0, 0, minT], [1, 0, minT], 0, 0, -1);
        }

        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
        geom.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
        geom.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
        geom.setIndex(idx);
        geom.clearGroups();
        geom.addGroup(0, idx.length, 0);
        return splitGroupsByFaceNormal(geom);
    },
    end_portal: () => {
        // Java Edition 1.10 BlockEndPortal 準拠: 上面 y = 12/16 (0.75) + 下面 y = 0.0
        const topY = 12 / 16;
        const pos = new Float32Array([
            // +Y (上面)
            0, topY, 0, 1, topY, 0, 1, topY, 1, 0, topY, 1,
            // -Y (下面)
            0, 0, 1, 1, 0, 1, 1, 0, 0, 0, 0, 0
        ]);
        const norm = new Float32Array([
            0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0,
            0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0
        ]);
        const uv = new Float32Array([
            0, 1, 1, 1, 1, 0, 0, 0,
            0, 1, 1, 1, 1, 0, 0, 0
        ]);
        const idx = new Uint16Array([
            0, 3, 2, 0, 2, 1,
            4, 7, 6, 4, 6, 5
        ]);

        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        geom.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
        geom.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
        geom.setIndex(new THREE.BufferAttribute(idx, 1));
        geom.clearGroups();
        geom.addGroup(0, 12, 0);
        return splitGroupsByFaceNormal(geom);
    }
};

/**
 * エンティティチェストテクスチャ専用 Box 生成 (normal.png: 64x64 / double_normal.png: 128x64)
 * faceUvs 順: [0:+X(背面), 1:-X(正面), 2:+Y(上面), 3:-Y(底面), 4:+Z(右側面), 5:-Z(左側面)]
 */
function createChestUVBox(x1, y1, z1, x2, y2, z2, faceUvs, texW = 64, texH = 64, rotateTopBottom = false) {
    const geom = new THREE.BoxGeometry(x2 - x1, y2 - y1, z2 - z1);
    const uv = geom.attributes.uv;
    for (let f = 0; f < 6; f++) {
        const [px0, py0, px1, py1] = faceUvs[f];
        const u0 = px0 / texW;
        const u1 = px1 / texW;
        const vTop = 1.0 - (py0 / texH);
        const vBot = 1.0 - (py1 / texH);
        const baseV = f * 4;
        for (let k = 0; k < 4; k++) {
            const su = uv.getX(baseV + k);
            const sv = uv.getY(baseV + k);
            if (rotateTopBottom && f === 2) {
                // +Y: Z軸(1-sv)を横UV(30px辺)、X軸(su)を縦UV(14px辺)へマッピング
                uv.setXY(baseV + k, u0 + (1.0 - sv) * (u1 - u0), vTop - su * (vTop - vBot));
            } else if (rotateTopBottom && f === 3) {
                // -Y: Z軸(sv)を横UV(30px辺)、X軸(su)を縦UV(14px辺)へマッピング
                uv.setXY(baseV + k, u0 + sv * (u1 - u0), vTop - su * (vTop - vBot));
            } else {
                uv.setXY(baseV + k, u0 + su * (u1 - u0), vBot + sv * (vTop - vBot));
            }
        }
    }
    uv.needsUpdate = true;
    geom.translate((x1 + x2) * 0.5, (y1 + y2) * 0.5, (z1 + z2) * 0.5);
    geom.clearGroups();
    for (let f = 0; f < 6; f++) {
        geom.addGroup(f * 6, 6, 0);
    }
    return geom;
}

function createRawChestParts(chestType = 0) {
    // 1 = left (プレイヤーから見て左半分: +Z側が接続面), 2 = right (右半分: -Z側が接続面)
    if (chestType === 1) {
        const base = createChestUVBox(
            1 / 16 + 0.0005, 0, 1 / 16 + 0.0005,
            15 / 16 - 0.0005, 10 / 16, 1.0,
            [
                [73, 33, 88, 43], // +X (背面左半分)
                [14, 33, 29, 43], // -X (正面左半分)
                [14, 19, 29, 33], // +Y (上面左半分)
                [44, 19, 59, 33], // -Y (底面左半分)
                [0, 33, 14, 43],  // +Z (接続面)
                [44, 33, 58, 43]  // -Z (左外側面)
            ],
            128, 64, true
        );
        const lid = createChestUVBox(
            1 / 16, 9 / 16, 1 / 16,
            15 / 16, 14 / 16, 1.0,
            [
                [73, 14, 88, 19],
                [14, 14, 29, 19],
                [14, 0, 29, 14],
                [44, 0, 59, 14],
                [0, 14, 14, 19],
                [44, 14, 58, 19]
            ],
            128, 64, true
        );
        const lock = createChestUVBox(
            0, 7 / 16, 15 / 16,
            1 / 16, 11 / 16, 1.0,
            [
                [5, 1, 6, 5],
                [1, 1, 2, 5],
                [1, 0, 2, 1],
                [3, 0, 4, 1],
                [0, 1, 1, 5],
                [3, 1, 4, 5]
            ],
            128, 64, true
        );
        return { base, lid, lock };
    }

    if (chestType === 2) {
        const base = createChestUVBox(
            1 / 16 + 0.0005, 0, 0.0,
            15 / 16 - 0.0005, 10 / 16, 15 / 16 - 0.0005,
            [
                [58, 33, 73, 43], // +X (背面右半分)
                [29, 33, 44, 43], // -X (正面右半分)
                [29, 19, 44, 33], // +Y (上面右半分)
                [59, 19, 74, 33], // -Y (底面右半分)
                [0, 33, 14, 43],  // +Z (右外側面)
                [44, 33, 58, 43]  // -Z (接続面)
            ],
            128, 64, true
        );
        const lid = createChestUVBox(
            1 / 16, 9 / 16, 0.0,
            15 / 16, 14 / 16, 15 / 16,
            [
                [58, 14, 73, 19],
                [29, 14, 44, 19],
                [29, 0, 44, 14],
                [59, 0, 74, 14],
                [0, 14, 14, 19],
                [44, 14, 58, 19]
            ],
            128, 64, true
        );
        const lock = createChestUVBox(
            0, 7 / 16, 0.0,
            1 / 16, 11 / 16, 1 / 16,
            [
                [4, 1, 5, 5],
                [2, 1, 3, 5],
                [2, 0, 3, 1],
                [4, 0, 5, 1],
                [0, 1, 1, 5],
                [3, 1, 4, 5]
            ],
            128, 64, true
        );
        return { base, lid, lock };
    }

    // 0 = single (64x64 normal.png)
    const base = createChestUVBox(
        1 / 16 + 0.0005, 0, 1 / 16 + 0.0005,
        15 / 16 - 0.0005, 10 / 16, 15 / 16 - 0.0005,
        [
            [42, 33, 56, 43],
            [14, 33, 28, 43],
            [14, 19, 28, 33],
            [28, 19, 42, 33],
            [0, 33, 14, 43],
            [28, 33, 42, 43]
        ],
        64, 64, false
    );
    const lid = createChestUVBox(
        1 / 16, 9 / 16, 1 / 16,
        15 / 16, 14 / 16, 15 / 16,
        [
            [42, 14, 56, 19],
            [14, 14, 28, 19],
            [14, 0, 28, 14],
            [28, 0, 42, 14],
            [0, 14, 14, 19],
            [28, 14, 42, 19]
        ],
        64, 64, false
    );
    const lock = createChestUVBox(
        0, 7 / 16, 7 / 16,
        1 / 16, 11 / 16, 9 / 16,
        [
            [4, 1, 6, 5],
            [1, 1, 3, 5],
            [1, 0, 3, 1],
            [3, 0, 5, 1],
            [0, 1, 1, 5],
            [3, 1, 4, 5]
        ],
        64, 64, false
    );
    return { base, lid, lock };
}

/**
 * チェスト開閉アニメーション用パーツジオメトリ（chestType: 0=single, 1=left, 2=right）
 */
export function buildChestPartGeometries(chestType = 0) {
    const { base, lid, lock } = createRawChestParts(chestType & 3);
    base.translate(-0.5, 0, -0.5);

    const lidCombined = mergeGeometriesPreservingGroups([lid, lock]);
    lid.dispose();
    lock.dispose();
    // 背面ヒンジ (15/16, 9/16, 8/16) を回転原点へ移動
    lidCombined.translate(-15 / 16, -9 / 16, -0.5);

    return { baseGeom: base, lidGeom: lidCombined };
}
/**
 * 外部モジュールから新しいカスタムジオメトリ形状ビルダーを登録する拡張API
 */
export function registerGeometryBuilder(type, builderFn) {
    if (type && typeof builderFn === "function") {
        GEOMETRY_BUILDERS[type] = builderFn;
        // 既存キャッシュに同名ビルダーの古い形状があればクリア
        const prefix = `${type}_`;
        for (const key in cachedBlockGeometries) {
            if (key.startsWith(prefix)) delete cachedBlockGeometries[key];
        }
    }
}

/**
 * 指定タイプのブロックジオメトリを取得する
 */
export function getBlockGeometry(type, config, meta = 0) {
    if (config?.customGeometry) {
        if (!cachedCustomGeometries[config.id]) {
            const customGeom = typeof config.customGeometry === "function"
                ? config.customGeometry()
                : config.customGeometry;
            customGeom.computeBoundingBox();
            customGeom.computeVertexNormals();
            cachedCustomGeometries[config.id] = customGeom;
        }
        return cachedCustomGeometries[config.id];
    }

    const cacheKey = typeof type === 'number' ? (type << 12) | (meta & 0xFFF) : `${type}_${meta}`;
    if (cachedBlockGeometries[cacheKey]) return cachedBlockGeometries[cacheKey];

    const builder = GEOMETRY_BUILDERS[type] || GEOMETRY_BUILDERS["cube"];
    const geom = builder(config, meta);

    geom.computeBoundingBox();
    geom.computeVertexNormals();

    cachedBlockGeometries[cacheKey] = geom;
    return geom;
}

export function clearBlockGeometryCache() {
    for (const key in cachedBlockGeometries) delete cachedBlockGeometries[key];
    for (const key in cachedCustomGeometries) delete cachedCustomGeometries[key];
}