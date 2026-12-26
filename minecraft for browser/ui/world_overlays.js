"use strict";
import * as THREE from '../build/three.module.js';
import { formatBlockStateString, getTransformMeta } from '../blockstate.js';
import { getSelectionBoxesReadOnly, getWireSelectionBoxesReadOnly, applyRotationToCollisionBox } from '../blocks.js';

/* ======================================================
   【ワールド 3D オーバーレイ表示管理】(ui/world_overlays.js)
   - チャンク境界 6 面格子ワイヤーフレーム（F3+G 相当）
   - 視線先ブロック選択黒枠（共有ジオメトリ＆ゼロ GC プール）
   - F3 デバッグ用ターゲットブロック情報キャッシュ
   ====================================================== */

export function createWorldOverlays(deps) {
    const {
        scene,
        chunkSize = 16,
        chunkHeight = 256,
        blockInteractRange = 9,
        blockTypes,
        blockConfigFastArray,
        getBlockName,
        getTargetBlockByDDA,
        getWireConnectionMask = null
    } = deps;

    // --------------------------------------------------
    // 1. チャンク境界ワイヤーフレーム（赤：外枠、黄：4マス格子）
    // --------------------------------------------------
    const chunkBorderFrameMaterial = new THREE.LineBasicMaterial({
        color: 0xff2222,
        depthTest: true,
        depthWrite: false,
        transparent: true,
        opacity: 1.0,
        polygonOffset: true,
        polygonOffsetFactor: -1.0,
        polygonOffsetUnits: -4.0
    });

    const chunkGridMaterial = new THREE.LineBasicMaterial({
        color: 0xffff44,
        depthTest: true,
        depthWrite: false,
        transparent: true,
        opacity: 0.8,
        polygonOffset: true,
        polygonOffsetFactor: -1.0,
        polygonOffsetUnits: -4.0
    });

    const chunkBorderMesh = new THREE.Group();
    let showChunkBorders = false;

    (() => {
        const size = chunkSize;
        const height = chunkHeight;
        const frameVerts = [];
        const gridVerts = [];

        frameVerts.push(0, 0, 0, 0, height, 0);
        frameVerts.push(size, 0, 0, size, height, 0);
        frameVerts.push(0, 0, size, 0, height, size);
        frameVerts.push(size, 0, size, size, height, size);

        const yLevels = [0, height];
        for (const y of yLevels) {
            frameVerts.push(0, y, 0, size, y, 0);
            frameVerts.push(size, y, 0, size, y, size);
            frameVerts.push(size, y, size, 0, y, size);
            frameVerts.push(0, y, size, 0, y, 0);
        }

        for (const y of yLevels) {
            for (let i = 4; i < size; i += 4) {
                gridVerts.push(i, y, 0, i, y, size);
                gridVerts.push(0, y, i, size, y, i);
            }
        }

        for (let y = 4; y < height; y += 4) {
            gridVerts.push(0, y, 0, size, y, 0);
            gridVerts.push(size, y, 0, size, y, size);
            gridVerts.push(size, y, size, 0, y, size);
            gridVerts.push(0, y, size, 0, y, 0);
        }

        for (let i = 4; i < size; i += 4) {
            gridVerts.push(i, 0, 0, i, height, 0);
            gridVerts.push(i, 0, size, i, height, size);
            gridVerts.push(0, 0, i, 0, height, i);
            gridVerts.push(size, 0, i, size, height, i);
        }

        const frameGeo = new THREE.BufferGeometry();
        frameGeo.setAttribute('position', new THREE.Float32BufferAttribute(frameVerts, 3));
        const frameLines = new THREE.LineSegments(frameGeo, chunkBorderFrameMaterial);
        frameLines.renderOrder = 0;

        const gridGeo = new THREE.BufferGeometry();
        gridGeo.setAttribute('position', new THREE.Float32BufferAttribute(gridVerts, 3));
        const gridLines = new THREE.LineSegments(gridGeo, chunkGridMaterial);
        gridLines.renderOrder = 0;

        chunkBorderMesh.renderOrder = 200;
        chunkBorderMesh.add(frameLines);
        chunkBorderMesh.add(gridLines);
        chunkBorderMesh.visible = false;
        scene.add(chunkBorderMesh);
    })();

    // --------------------------------------------------
    // 2. ブロック選択黒枠（VoxelShape 準拠・継ぎ目ゼロ外周輪郭線キャッシュ）
    // --------------------------------------------------
    const selectionLineMaterial = new THREE.LineBasicMaterial({
        color: 0x000000,
        linewidth: 1,
        depthTest: true,
        depthWrite: false
    });

    const _emptyOutlineGeom = new THREE.BufferGeometry();
    const selectionOutlineLine = new THREE.LineSegments(_emptyOutlineGeom, selectionLineMaterial);
    selectionOutlineLine.frustumCulled = false;
    selectionOutlineLine.visible = false;
    scene.add(selectionOutlineLine);

    const outlineGeomCache = new Map();
    const MAX_OUTLINE_CACHE = 1024;
    const COORD_EPS = 1e-4;
    const OUTLINE_EPS = 0.0015;

    function dedupeSortedCoords(raw) {
        if (raw.length === 0) return [];
        raw.sort((a, b) => a - b);
        const out = [raw[0]];
        for (let i = 1; i < raw.length; i++) {
            if (raw[i] - out[out.length - 1] > COORD_EPS) {
                out.push(raw[i]);
            }
        }
        return out;
    }

    function pushBoxWireframeFallback(verts, minX, minY, minZ, maxX, maxY, maxZ) {
        const x0 = minX - OUTLINE_EPS, x1 = maxX + OUTLINE_EPS;
        const y0 = minY - OUTLINE_EPS, y1 = maxY + OUTLINE_EPS;
        const z0 = minZ - OUTLINE_EPS, z1 = maxZ + OUTLINE_EPS;
        verts.push(
            x0, y0, z0, x1, y0, z0, x0, y1, z0, x1, y1, z0,
            x0, y0, z1, x1, y0, z1, x0, y1, z1, x1, y1, z1,
            x0, y0, z0, x0, y1, z0, x1, y0, z0, x1, y1, z0,
            x0, y0, z1, x0, y1, z1, x1, y0, z1, x1, y1, z1,
            x0, y0, z0, x0, y0, z1, x1, y0, z0, x1, y0, z1,
            x0, y1, z0, x0, y1, z1, x1, y1, z0, x1, y1, z1
        );
    }

    /**
     * 複数 Box3 の和集合から同一平面上の継ぎ目を完全除去し、外周輪郭線のみの BufferGeometry を生成する
     */
    function buildSeamlessOutlineGeometry(boxes) {
        const verts = [];
        const solidBoxes = [];
        const rawX = [];
        const rawY = [];
        const rawZ = [];

        for (let i = 0; i < boxes.length; i++) {
            const b = boxes[i];
            if (!b) continue;
            const dx = b.max.x - b.min.x;
            const dy = b.max.y - b.min.y;
            const dz = b.max.z - b.min.z;
            if (dx <= COORD_EPS || dy <= COORD_EPS || dz <= COORD_EPS) {
                pushBoxWireframeFallback(verts, b.min.x, b.min.y, b.min.z, b.max.x, b.max.y, b.max.z);
                continue;
            }
            solidBoxes.push(b);
            rawX.push(b.min.x, b.max.x);
            rawY.push(b.min.y, b.max.y);
            rawZ.push(b.min.z, b.max.z);
        }

        if (solidBoxes.length > 0) {
            const xs = dedupeSortedCoords(rawX);
            const ys = dedupeSortedCoords(rawY);
            const zs = dedupeSortedCoords(rawZ);
            const nx = xs.length - 1;
            const ny = ys.length - 1;
            const nz = zs.length - 1;

            if (nx > 0 && ny > 0 && nz > 0) {
                const solid = new Uint8Array(nx * ny * nz);
                for (let ix = 0; ix < nx; ix++) {
                    const cx = (xs[ix] + xs[ix + 1]) * 0.5;
                    for (let iy = 0; iy < ny; iy++) {
                        const cy = (ys[iy] + ys[iy + 1]) * 0.5;
                        for (let iz = 0; iz < nz; iz++) {
                            const cz = (zs[iz] + zs[iz + 1]) * 0.5;
                            for (let b = 0; b < solidBoxes.length; b++) {
                                const box = solidBoxes[b];
                                if (
                                    cx >= box.min.x - COORD_EPS && cx <= box.max.x + COORD_EPS &&
                                    cy >= box.min.y - COORD_EPS && cy <= box.max.y + COORD_EPS &&
                                    cz >= box.min.z - COORD_EPS && cz <= box.max.z + COORD_EPS
                                ) {
                                    solid[(ix * ny + iy) * nz + iz] = 1;
                                    break;
                                }
                            }
                        }
                    }
                }

                const isSolid = (ix, iy, iz) => {
                    if (ix < 0 || ix >= nx || iy < 0 || iy >= ny || iz < 0 || iz >= nz) return 0;
                    return solid[(ix * ny + iy) * nz + iz];
                };

                // 4隣接セルの占有状態から外周辺（凸角・凹角・対角接触）を判定し、共有平面の継ぎ目を除外
                const isOutlineEdge = (c00, c10, c01, c11) => {
                    const cnt = c00 + c10 + c01 + c11;
                    return cnt === 1 || cnt === 3 || (cnt === 2 && ((c00 === 1 && c11 === 1) || (c10 === 1 && c01 === 1)));
                };

                // 1. X軸平行エッジ
                for (let iy = 0; iy <= ny; iy++) {
                    for (let iz = 0; iz <= nz; iz++) {
                        let runStart = -1;
                        let runDy = 0, runDz = 0;
                        for (let ix = 0; ix <= nx; ix++) {
                            let active = false;
                            let dy = 0, dz = 0;
                            if (ix < nx) {
                                const c00 = isSolid(ix, iy - 1, iz - 1);
                                const c10 = isSolid(ix, iy, iz - 1);
                                const c01 = isSolid(ix, iy - 1, iz);
                                const c11 = isSolid(ix, iy, iz);
                                if (isOutlineEdge(c00, c10, c01, c11)) {
                                    active = true;
                                    dy = Math.sign((c00 + c01) - (c10 + c11));
                                    dz = Math.sign((c00 + c10) - (c01 + c11));
                                }
                            }
                            if (active && runStart >= 0 && dy === runDy && dz === runDz) continue;
                            if (runStart >= 0) {
                                const py = ys[iy] + runDy * OUTLINE_EPS;
                                const pz = zs[iz] + runDz * OUTLINE_EPS;
                                verts.push(xs[runStart], py, pz, xs[ix], py, pz);
                                runStart = -1;
                            }
                            if (active) {
                                runStart = ix;
                                runDy = dy;
                                runDz = dz;
                            }
                        }
                    }
                }

                // 2. Y軸平行エッジ
                for (let ix = 0; ix <= nx; ix++) {
                    for (let iz = 0; iz <= nz; iz++) {
                        let runStart = -1;
                        let runDx = 0, runDz = 0;
                        for (let iy = 0; iy <= ny; iy++) {
                            let active = false;
                            let dx = 0, dz = 0;
                            if (iy < ny) {
                                const c00 = isSolid(ix - 1, iy, iz - 1);
                                const c10 = isSolid(ix, iy, iz - 1);
                                const c01 = isSolid(ix - 1, iy, iz);
                                const c11 = isSolid(ix, iy, iz);
                                if (isOutlineEdge(c00, c10, c01, c11)) {
                                    active = true;
                                    dx = Math.sign((c00 + c01) - (c10 + c11));
                                    dz = Math.sign((c00 + c10) - (c01 + c11));
                                }
                            }
                            if (active && runStart >= 0 && dx === runDx && dz === runDz) continue;
                            if (runStart >= 0) {
                                const px = xs[ix] + runDx * OUTLINE_EPS;
                                const pz = zs[iz] + runDz * OUTLINE_EPS;
                                verts.push(px, ys[runStart], pz, px, ys[iy], pz);
                                runStart = -1;
                            }
                            if (active) {
                                runStart = iy;
                                runDx = dx;
                                runDz = dz;
                            }
                        }
                    }
                }

                // 3. Z軸平行エッジ
                for (let ix = 0; ix <= nx; ix++) {
                    for (let iy = 0; iy <= ny; iy++) {
                        let runStart = -1;
                        let runDx = 0, runDy = 0;
                        for (let iz = 0; iz <= nz; iz++) {
                            let active = false;
                            let dx = 0, dy = 0;
                            if (iz < nz) {
                                const c00 = isSolid(ix - 1, iy - 1, iz);
                                const c10 = isSolid(ix, iy - 1, iz);
                                const c01 = isSolid(ix - 1, iy, iz);
                                const c11 = isSolid(ix, iy, iz);
                                if (isOutlineEdge(c00, c10, c01, c11)) {
                                    active = true;
                                    dx = Math.sign((c00 + c01) - (c10 + c11));
                                    dy = Math.sign((c00 + c10) - (c01 + c11));
                                }
                            }
                            if (active && runStart >= 0 && dx === runDx && dy === runDy) continue;
                            if (runStart >= 0) {
                                const px = xs[ix] + runDx * OUTLINE_EPS;
                                const py = ys[iy] + runDy * OUTLINE_EPS;
                                verts.push(px, py, zs[runStart], px, py, zs[iz]);
                                runStart = -1;
                            }
                            if (active) {
                                runStart = iz;
                                runDx = dx;
                                runDy = dy;
                            }
                        }
                    }
                }
            }
        }

        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
        return geom;
    }

    function getOrBuildOutlineGeometry(cacheKey, baseBoxes, tMeta) {
        let geom = outlineGeomCache.get(cacheKey);
        if (geom) return geom;

        if (outlineGeomCache.size >= MAX_OUTLINE_CACHE) {
            for (const oldGeom of outlineGeomCache.values()) {
                oldGeom.dispose();
            }
            outlineGeomCache.clear();
        }

        let boxes = baseBoxes;
        if (tMeta !== 0) {
            boxes = new Array(baseBoxes.length);
            for (let i = 0; i < baseBoxes.length; i++) {
                const rotBox = new THREE.Box3();
                applyRotationToCollisionBox(baseBoxes[i], tMeta, rotBox);
                boxes[i] = rotBox;
            }
        }
        geom = buildSeamlessOutlineGeometry(boxes);
        outlineGeomCache.set(cacheKey, geom);
        return geom;
    }

    let _lastSelX = 0x7FFFFFFF;
    let _lastSelY = 0x7FFFFFFF;
    let _lastSelZ = 0x7FFFFFFF;
    let _lastSelRawVoxel = -1;
    let _lastSelWireMask = -1;
    let _lastInfoX = 0x7FFFFFFF;
    let _lastInfoY = 0x7FFFFFFF;
    let _lastInfoZ = 0x7FFFFFFF;
    let _lastInfoRawVoxel = -1;
    const _targetHitBuf = { x: 0, y: 0, z: 0, blockId: 0, metadata: 0, regName: "", stateStr: "" };
    let currentTargetHit = null;

    function clearSelection() {
        if (!selectionOutlineLine.visible) return;
        selectionOutlineLine.visible = false;
        _lastSelRawVoxel = -1;
        _lastSelWireMask = -1;
    }

    function updateBlockSelection(hit, forceRebuild = false) {
        if (!hit || hit.blockId === blockTypes.SKY) {
            clearSelection();
            return;
        }

        const { x, y, z, rawVoxel, blockId, metadata } = hit;
        const isWire = !!(blockTypes.REDSTONE_WIRE && blockId === blockTypes.REDSTONE_WIRE && typeof getWireConnectionMask === "function");
        const wireMask = isWire ? (getWireConnectionMask(x, y, z) & 255) : -1;
        if (
            !forceRebuild &&
            selectionOutlineLine.visible &&
            x === _lastSelX && y === _lastSelY && z === _lastSelZ &&
            rawVoxel === _lastSelRawVoxel &&
            wireMask === _lastSelWireMask
        ) {
            return;
        }

        const tMeta = getTransformMeta(blockId, metadata);
        const baseBoxes = isWire
            ? getWireSelectionBoxesReadOnly(wireMask)
            : getSelectionBoxesReadOnly(blockId, metadata);
        if (!baseBoxes || baseBoxes.length === 0) {
            clearSelection();
            return;
        }

        const cacheKey = isWire ? `wire:${wireMask}` : `blk:${blockId}:${metadata}`;
        const geom = getOrBuildOutlineGeometry(cacheKey, baseBoxes, tMeta);
        if (selectionOutlineLine.geometry !== geom) {
            selectionOutlineLine.geometry = geom;
        }
        selectionOutlineLine.position.set(x, y, z);
        selectionOutlineLine.visible = true;

        _lastSelX = x;
        _lastSelY = y;
        _lastSelZ = z;
        _lastSelRawVoxel = rawVoxel;
        _lastSelWireMask = wireMask;
    }

    function updateBlockInfo(hit) {
        if (!hit || hit.blockId === blockTypes.SKY) {
            currentTargetHit = null;
            _lastInfoRawVoxel = -1;
            return;
        }

        const x = hit.x | 0;
        const y = hit.y | 0;
        const z = hit.z | 0;
        const rawVoxel = hit.rawVoxel;
        if (
            currentTargetHit !== null &&
            x === _lastInfoX && y === _lastInfoY && z === _lastInfoZ &&
            rawVoxel === _lastInfoRawVoxel
        ) {
            return;
        }

        const blockId = hit.blockId;
        const blockName = getBlockName(blockId);
        const config = blockConfigFastArray[blockId];

        _targetHitBuf.x = x;
        _targetHitBuf.y = y;
        _targetHitBuf.z = z;
        _targetHitBuf.blockId = blockId;
        _targetHitBuf.metadata = hit.metadata | 0;
        _targetHitBuf.regName = (config && config.name) ? config.name : blockName.toLowerCase();
        _targetHitBuf.stateStr = formatBlockStateString(blockId, hit.metadata);
        currentTargetHit = _targetHitBuf;

        _lastInfoX = x;
        _lastInfoY = y;
        _lastInfoZ = z;
        _lastInfoRawVoxel = rawVoxel;
    }

    function updateTargetBlockDisplay(forceRebuild = false) {
        const hit = getTargetBlockByDDA(blockInteractRange);
        updateBlockSelection(hit, forceRebuild);
        updateBlockInfo(hit);
    }

    function syncChunkBorder(pCx, pCz) {
        if (showChunkBorders) {
            chunkBorderMesh.position.set(pCx * chunkSize, 0, pCz * chunkSize);
        }
    }

    function toggleChunkBorders() {
        showChunkBorders = !showChunkBorders;
        chunkBorderMesh.visible = showChunkBorders;
        return showChunkBorders;
    }

    return {
        updateTargetBlockDisplay,
        clearSelection,
        syncChunkBorder,
        toggleChunkBorders,
        getTargetHit: () => currentTargetHit
    };
}