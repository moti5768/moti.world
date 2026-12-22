"use strict";
import * as THREE from '../build/three.module.js';

/* ======================================================
   【Java Sodium 方式 遠景リージョン統合バッチャー】(world/far_region_batcher.js)
   - 遠景チャンク (mergeFar) を 4x4 チャンク (64x64ブロック) 単位で 1 メッシュへ結合
   - 複数チャンクの同マテリアル (opaque / cutout / water / translucent) を 1 グループへ集約し、
     草花・水を一切削らずに遠景 Draw calls を約 1/8〜1/12 へ削減
   - OcclusionCuller の各チャンク可視判定と連動して山裏・視界外リージョンを自動非表示
   ====================================================== */

function releaseUploadedTypedArray() {
    this.array = null;
}

function encodeRegionKey(rx, rz) {
    return ((rx & 0xFFFF) << 16) | (rz & 0xFFFF);
}

function wrapPayloadBucket(b) {
    if (!b || !b.groups || b.groups.length === 0 || !b.pos || !b.col || !b.bCol || !b.uv || !b.idx) return null;
    const pos = new Float32Array(b.pos);
    return {
        pos,
        col: new Uint8Array(b.col),
        bCol: new Uint8Array(b.bCol),
        atlas: b.atlas ? new Uint8Array(b.atlas) : null,
        uv: new Float32Array(b.uv),
        idx: b.isUint16Idx ? new Uint16Array(b.idx) : new Uint32Array(b.idx),
        vCount: (pos.length / 3) | 0,
        groups: b.groups
    };
}

function disposeRegionGroup(group, scene) {
    if (!group) return;
    if (group.parent) group.parent.remove(group);
    else if (scene) scene.remove(group);

    for (let i = 0; i < group.children.length; i++) {
        const child = group.children[i];
        if (child && child.geometry) {
            child.geometry.dispose();
            child.geometry = null;
        }
        if (child) child.material = null;
    }
    group.children.length = 0;
}

export function createFarRegionBatcher(deps) {
    const {
        scene,
        BEDROCK_LEVEL = 0,
        CHUNK_SIZE = 16,
        CHUNK_HEIGHT = 256,
        regionShift = 2, // 2 => 4x4 チャンク (64x64), 1 => 2x2 チャンク (32x32)
        getWorkerMaterialById
    } = deps;

    const REGION_CHUNKS = 1 << regionShift;
    const REGION_BLOCKS = CHUNK_SIZE * REGION_CHUNKS;

    const regions = new Map();       // Map<regionKey, RegionEntry>
    const chunkToRegion = new Map(); // Map<chunkKey, regionKey>
    const dirtyRegions = new Map();  // Map<regionKey, dirtySinceMs>

    const _matCountsTmp = new Map();
    const _matWriteOffTmp = new Map();

    function buildMergedBucketMesh(region, bucketName, renderOrder, hasAtlas) {
        _matCountsTmp.clear();

        let totalVerts = 0;
        let totalIndices = 0;
        let minY = CHUNK_HEIGHT;
        let maxY = -1;

        for (const entry of region.chunks.values()) {
            const b = entry[bucketName];
            if (!b || b.vCount === 0) continue;

            let validBucketIndices = 0;
            const g = b.groups;
            for (let i = 0; i < g.length; i += 3) {
                const gCount = g[i + 1];
                const matId = g[i + 2];
                if (gCount <= 0 || !getWorkerMaterialById(matId)) continue;
                _matCountsTmp.set(matId, (_matCountsTmp.get(matId) || 0) + gCount);
                validBucketIndices += gCount;
            }
            if (validBucketIndices === 0) continue;

            totalVerts += b.vCount;
            totalIndices += validBucketIndices;
            if (entry.minY < minY) minY = entry.minY;
            if (entry.maxY > maxY) maxY = entry.maxY;
        }

        if (totalVerts === 0 || totalIndices === 0) return null;

        // 不透明→カットアウト順（水バケットは flow側面→still水面 順）に並べて描画崩れを防止
        const sortWaterFlowFirst = (renderOrder === 10);
        const orderedMatIds = [];
        for (let pass = 0; pass < 2; pass++) {
            const wantSecond = (pass === 1);
            for (const matId of _matCountsTmp.keys()) {
                const mat = getWorkerMaterialById(matId);
                if (!mat) continue;
                const isSecond = sortWaterFlowFirst
                    ? !(mat.userData && /flow/i.test(mat.userData.texPath || ""))
                    : (mat.alphaTest > 0);
                if (isSecond === wantSecond) {
                    orderedMatIds.push(matId);
                }
            }
        }
        if (orderedMatIds.length === 0) return null;

        const finalPos = new Float32Array(totalVerts * 3);
        const finalCol = new Uint8Array(totalVerts * 3);
        const finalBCol = new Uint8Array(totalVerts * 3);
        const finalAtlas = hasAtlas ? new Uint8Array(totalVerts * 4) : null;
        const finalUv = new Float32Array(totalVerts * 2);
        const finalIdx = (totalVerts <= 65535)
            ? new Uint16Array(totalIndices)
            : new Uint32Array(totalIndices);

        const geom = new THREE.BufferGeometry();
        const materials = [];
        _matWriteOffTmp.clear();

        let iCursor = 0;
        for (let m = 0; m < orderedMatIds.length; m++) {
            const matId = orderedMatIds[m];
            const mat = getWorkerMaterialById(matId);
            const count = _matCountsTmp.get(matId) || 0;
            if (!mat || count <= 0) continue;
            const matIndex = materials.length;
            materials.push(mat);
            _matWriteOffTmp.set(matId, iCursor);
            geom.addGroup(iCursor, count, matIndex);
            iCursor += count;
        }

        let vOffset = 0;
        for (const entry of region.chunks.values()) {
            const b = entry[bucketName];
            if (!b || b.vCount === 0) continue;

            const g = b.groups;
            let hasValidGroup = false;
            for (let i = 0; i < g.length; i += 3) {
                if (g[i + 1] > 0 && _matWriteOffTmp.has(g[i + 2])) {
                    hasValidGroup = true;
                    break;
                }
            }
            if (!hasValidGroup) continue;

            finalPos.set(b.pos, vOffset * 3);
            finalCol.set(b.col, vOffset * 3);
            finalBCol.set(b.bCol, vOffset * 3);
            if (finalAtlas && b.atlas) {
                finalAtlas.set(b.atlas, vOffset * 4);
            }
            finalUv.set(b.uv, vOffset * 2);

            const srcIdx = b.idx;
            for (let i = 0; i < g.length; i += 3) {
                const gStart = g[i];
                const gCount = g[i + 1];
                const matId = g[i + 2];
                const dstStart = _matWriteOffTmp.get(matId);
                if (dstStart === undefined || gCount <= 0) continue;

                for (let k = 0; k < gCount; k++) {
                    finalIdx[dstStart + k] = srcIdx[gStart + k] + vOffset;
                }
                _matWriteOffTmp.set(matId, dstStart + gCount);
            }

            vOffset += b.vCount;
        }

        geom.setAttribute('position', new THREE.BufferAttribute(finalPos, 3).onUpload(releaseUploadedTypedArray));
        geom.setAttribute('color', new THREE.BufferAttribute(finalCol, 3, true).onUpload(releaseUploadedTypedArray));
        geom.setAttribute('aBiomeColor', new THREE.BufferAttribute(finalBCol, 3, true).onUpload(releaseUploadedTypedArray));
        if (finalAtlas) {
            geom.setAttribute('aAtlas', new THREE.BufferAttribute(finalAtlas, 4, false).onUpload(releaseUploadedTypedArray));
        }
        geom.setAttribute('uv', new THREE.BufferAttribute(finalUv, 2).onUpload(releaseUploadedTypedArray));
        geom.setIndex(new THREE.BufferAttribute(finalIdx, 1).onUpload(releaseUploadedTypedArray));

        const baseX = region.rx * REGION_BLOCKS;
        const baseZ = region.rz * REGION_BLOCKS;
        const boxMinY = BEDROCK_LEVEL + minY;
        const boxMaxY = BEDROCK_LEVEL + ((maxY + 1) < CHUNK_HEIGHT ? (maxY + 1) : CHUNK_HEIGHT);
        const halfXZ = REGION_BLOCKS * 0.5;
        const halfH = (boxMaxY - boxMinY) * 0.5;
        geom.boundingBox = new THREE.Box3(
            new THREE.Vector3(baseX, boxMinY, baseZ),
            new THREE.Vector3(baseX + REGION_BLOCKS, boxMaxY, baseZ + REGION_BLOCKS)
        );
        geom.boundingSphere = new THREE.Sphere(
            new THREE.Vector3(baseX + halfXZ, (boxMinY + boxMaxY) * 0.5, baseZ + halfXZ),
            Math.sqrt(halfXZ * halfXZ * 2.0 + halfH * halfH)
        );

        const mesh = new THREE.Mesh(geom, materials.length === 1 ? materials[0] : materials);
        mesh.renderOrder = renderOrder;
        mesh.frustumCulled = false;
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        return mesh;
    }

    function rebuildRegion(region) {
        const oldGroup = region.group;

        if (region.chunks.size === 0) {
            if (oldGroup) disposeRegionGroup(oldGroup, scene);
            region.group = null;
            return;
        }

        const cubeMesh = buildMergedBucketMesh(region, "cube", 0, true);
        const waterMesh = buildMergedBucketMesh(region, "water", 10, false);
        const translucentMesh = buildMergedBucketMesh(region, "translucent", 11, false);

        if (!cubeMesh && !waterMesh && !translucentMesh) {
            if (oldGroup) disposeRegionGroup(oldGroup, scene);
            region.group = null;
            return;
        }

        const newGroup = new THREE.Object3D();
        newGroup.matrixAutoUpdate = false;
        if (cubeMesh) newGroup.add(cubeMesh);
        if (waterMesh) newGroup.add(waterMesh);
        if (translucentMesh) newGroup.add(translucentMesh);
        newGroup.updateMatrix();
        newGroup.updateMatrixWorld(true);
        newGroup.visible = oldGroup ? oldGroup.visible : true;

        scene.add(newGroup);
        region.group = newGroup;

        if (oldGroup) {
            disposeRegionGroup(oldGroup, scene);
        }
    }

    function removeChunk(chunkKey) {
        const rKey = chunkToRegion.get(chunkKey);
        if (rKey === undefined) return;
        chunkToRegion.delete(chunkKey);

        const region = regions.get(rKey);
        if (!region) return;
        region.chunks.delete(chunkKey);

        if (region.chunks.size === 0) {
            dirtyRegions.delete(rKey);
            if (region.group) {
                disposeRegionGroup(region.group, scene);
                region.group = null;
            }
            regions.delete(rKey);
        } else {
            // 近景昇格や再構築後の二重描画(Z-fighting・水面二重合成)を防ぐため今フレーム即反映
            dirtyRegions.set(rKey, 0);
        }
    }

    function setChunk(chunkKey, cx, cz, container, payload, urgent = false) {
        if (!payload || (!payload.cube && !payload.water && !payload.translucent)) {
            removeChunk(chunkKey);
            return;
        }

        const rx = cx >> regionShift;
        const rz = cz >> regionShift;
        const rKey = encodeRegionKey(rx, rz);
        const prevRKey = chunkToRegion.get(chunkKey);
        if (prevRKey !== undefined && prevRKey !== rKey) {
            removeChunk(chunkKey);
        }

        let region = regions.get(rKey);
        if (!region) {
            region = {
                key: rKey,
                rx,
                rz,
                chunks: new Map(),
                group: null
            };
            regions.set(rKey, region);
        }

        const entry = {
            key: chunkKey,
            container,
            minY: payload.minY | 0,
            maxY: payload.maxY | 0,
            cube: wrapPayloadBucket(payload.cube),
            water: wrapPayloadBucket(payload.water),
            translucent: wrapPayloadBucket(payload.translucent)
        };

        if (!entry.cube && !entry.water && !entry.translucent) {
            removeChunk(chunkKey);
            return;
        }

        region.chunks.set(chunkKey, entry);
        chunkToRegion.set(chunkKey, rKey);
        if (urgent) {
            dirtyRegions.set(rKey, 0);
        } else if (!dirtyRegions.has(rKey)) {
            dirtyRegions.set(rKey, performance.now());
        }
    }

    function flushDirtyRegions(budgetMs = 3.5, debounceMs = 60) {
        if (dirtyRegions.size === 0) return 0;
        const start = performance.now();
        let rebuilt = 0;

        // Pass 1: 削除・近景⇔遠景切替の緊急リージョンを今フレーム内に必ず反映（二重描画・瞬間消滅をゼロ化）
        for (const [rKey, dirtySince] of dirtyRegions.entries()) {
            if (dirtySince !== 0) continue;
            dirtyRegions.delete(rKey);
            const region = regions.get(rKey);
            if (region) {
                rebuildRegion(region);
                rebuilt++;
            }
        }

        // Pass 2: 新規到着チャンクの通常更新は 60ms デバウンス＋時間予算内で一括再結合
        for (const [rKey, dirtySince] of dirtyRegions.entries()) {
            const region = regions.get(rKey);
            if (!region) {
                dirtyRegions.delete(rKey);
                continue;
            }
            if (region.group !== null && region.chunks.size < (REGION_CHUNKS * REGION_CHUNKS) && (start - dirtySince) < debounceMs) {
                continue;
            }
            if (rebuilt >= 2 && (performance.now() - start) >= budgetMs) break;
            dirtyRegions.delete(rKey);
            rebuildRegion(region);
            rebuilt++;
        }
        return rebuilt;
    }

    function syncVisibility() {
        if (regions.size === 0) return;
        for (const region of regions.values()) {
            const grp = region.group;
            if (!grp) continue;
            let anyVisible = false;
            for (const entry of region.chunks.values()) {
                const c = entry.container;
                if (!c || !c.visible) continue;
                const sy = c.userData.mergedSurfaceStartSy ?? 3;
                const sec = c.userData.sections ? c.userData.sections[sy] : null;
                if (sec && sec.visible) {
                    anyVisible = true;
                    break;
                }
            }
            grp.visible = anyVisible;
        }
    }

    function clear() {
        for (const region of regions.values()) {
            if (region.group) {
                disposeRegionGroup(region.group, scene);
                region.group = null;
            }
        }
        regions.clear();
        chunkToRegion.clear();
        dirtyRegions.clear();
    }

    return {
        setChunk,
        removeChunk,
        flushDirtyRegions,
        syncVisibility,
        clear,
        get regionCount() { return regions.size; },
        get chunkCount() { return chunkToRegion.size; }
    };
}