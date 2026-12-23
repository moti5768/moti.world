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
    // 2. ブロック選択黒枠（共有 EdgesGeometry ＋ ゼロ GC プール）
    // --------------------------------------------------
    const selectionGroup = new THREE.Group();
    selectionGroup.visible = false;
    scene.add(selectionGroup);

    const selectionLineMaterial = new THREE.LineBasicMaterial({
        color: 0x000000,
        linewidth: 1,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1
    });
    const selectionUnitEdges = (() => {
        const unitBox = new THREE.BoxGeometry(1, 1, 1);
        const edges = new THREE.EdgesGeometry(unitBox);
        unitBox.dispose();
        return edges;
    })();

    const selectionLinePool = [];
    const _rotatedBox = new THREE.Box3();
    const _selBoxSize = new THREE.Vector3();
    const _selBoxCenter = new THREE.Vector3();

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
        if (!selectionGroup.visible) return;
        for (let i = 0; i < selectionLinePool.length; i++) {
            selectionLinePool[i].visible = false;
        }
        selectionGroup.visible = false;
        _lastSelRawVoxel = -1;
        _lastSelWireMask = -1;
    }

    function setSelectionLineAt(index, worldX, worldY, worldZ, box3) {
        box3.getSize(_selBoxSize);
        box3.getCenter(_selBoxCenter);

        let line = selectionLinePool[index];
        if (!line) {
            line = new THREE.LineSegments(selectionUnitEdges, selectionLineMaterial);
            line.frustumCulled = false;
            selectionLinePool.push(line);
            selectionGroup.add(line);
        }
        line.scale.set(_selBoxSize.x + 0.002, _selBoxSize.y + 0.002, _selBoxSize.z + 0.002);
        line.position.set(worldX + _selBoxCenter.x, worldY + _selBoxCenter.y, worldZ + _selBoxCenter.z);
        line.visible = true;
    }

    function updateBlockSelection(hit, forceRebuild = false) {
        if (!hit || hit.blockId === blockTypes.SKY) {
            clearSelection();
            return;
        }

        const { x, y, z, rawVoxel, blockId, metadata } = hit;
        const isWire = !!(blockTypes.REDSTONE_WIRE && blockId === blockTypes.REDSTONE_WIRE && typeof getWireConnectionMask === "function");
        const wireMask = isWire ? getWireConnectionMask(x, y, z) : -1;
        if (
            !forceRebuild &&
            selectionGroup.visible &&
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
        const boxCount = baseBoxes.length;

        for (let i = 0; i < boxCount; i++) {
            if (tMeta === 0) {
                _rotatedBox.copy(baseBoxes[i]);
            } else {
                applyRotationToCollisionBox(baseBoxes[i], tMeta, _rotatedBox);
            }
            setSelectionLineAt(i, x, y, z, _rotatedBox);
        }
        for (let i = boxCount; i < selectionLinePool.length; i++) {
            selectionLinePool[i].visible = false;
        }

        selectionGroup.visible = true;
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