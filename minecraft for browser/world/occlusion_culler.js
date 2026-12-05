"use strict";
import * as THREE from '../build/three.module.js';
import { getRawBlockId } from '../blockstate.js';

/* ======================================================
   【Java Edition 準拠 セクション可視グラフ & BFS オクルージョンカリング】
   (world/occlusion_culler.js)
   - VisGraph: 16x16x16 セクション内の 6面間通り抜け可視性 (15bit) を高速フラッドフィル計算
   - Cave Culling BFS: カメラ現在セクションから視錐台＋可視グラフ＋単調方向制限で到達可能セクションのみ描画
   - 地上にいる間の地下洞窟セクション・壁/山の裏側セクションを完全カリング
   ====================================================== */

// 6方向定数: 0:+X, 1:-X, 2:+Y, 3:-Y, 4:+Z, 5:-Z
const DIR_DX = new Int8Array([1, -1, 0, 0, 0, 0]);
const DIR_DY = new Int8Array([0, 0, 1, -1, 0, 0]);
const DIR_DZ = new Int8Array([0, 0, 0, 0, 1, -1]);
const OPPOSITE_DIR = new Uint8Array([1, 0, 3, 2, 5, 4]);

// 6面のうち異なる2面のペア (15組) を 15bit 整数へマップするテーブル
const PAIR_BIT = new Uint16Array(36);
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

// --- VisGraph フラッドフィル用再利用バッファ（完全ゼロGC） ---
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
 * ※Minecraft Java Edition VisGraph.resolve() 準拠
 */
export function computeSectionVisibilityMask(voxelData, sy, isOpaqueBlock) {
    const yStart = sy << 4;

    if (++_visStamp >= 0x7FFFFFFF) {
        _visVisited.fill(0);
        _visStamp = 1;
    }
    const stamp = _visStamp;

    let visMask = 0;
    let nonOpaqueCount = 0;

    // 1. まず外周6面上の非不透明セルのみを始点にフラッドフィルを実行
    // （内部に閉じた空洞は外周に触れないため通り抜けには一切寄与しない）
    const floodFrom = (sx, syLocal, sz) => {
        const startIdx = (sx << 8) | (sz << 4) | syLocal;
        if (_visVisited[startIdx] === stamp) return;

        const vIdx0 = (sx << 12) | (sz << 8) | (yStart + syLocal);
        const bid0 = getRawBlockId(voxelData[vIdx0]);
        if (isOpaqueBlock[bid0] === 1) return;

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

            // +X
            if (x < 15) {
                const ni = cur + 256;
                if (_visVisited[ni] !== stamp) {
                    const b = getRawBlockId(voxelData[((x + 1) << 12) | (z << 8) | (yStart + y)]);
                    if (isOpaqueBlock[b] === 0) {
                        _visVisited[ni] = stamp;
                        _visQueue[tail++] = ni;
                    }
                }
            }
            // -X
            if (x > 0) {
                const ni = cur - 256;
                if (_visVisited[ni] !== stamp) {
                    const b = getRawBlockId(voxelData[((x - 1) << 12) | (z << 8) | (yStart + y)]);
                    if (isOpaqueBlock[b] === 0) {
                        _visVisited[ni] = stamp;
                        _visQueue[tail++] = ni;
                    }
                }
            }
            // +Y
            if (y < 15) {
                const ni = cur + 1;
                if (_visVisited[ni] !== stamp) {
                    const b = getRawBlockId(voxelData[(x << 12) | (z << 8) | (yStart + y + 1)]);
                    if (isOpaqueBlock[b] === 0) {
                        _visVisited[ni] = stamp;
                        _visQueue[tail++] = ni;
                    }
                }
            }
            // -Y
            if (y > 0) {
                const ni = cur - 1;
                if (_visVisited[ni] !== stamp) {
                    const b = getRawBlockId(voxelData[(x << 12) | (z << 8) | (yStart + y - 1)]);
                    if (isOpaqueBlock[b] === 0) {
                        _visVisited[ni] = stamp;
                        _visQueue[tail++] = ni;
                    }
                }
            }
            // +Z
            if (z < 15) {
                const ni = cur + 16;
                if (_visVisited[ni] !== stamp) {
                    const b = getRawBlockId(voxelData[(x << 12) | ((z + 1) << 8) | (yStart + y)]);
                    if (isOpaqueBlock[b] === 0) {
                        _visVisited[ni] = stamp;
                        _visQueue[tail++] = ni;
                    }
                }
            }
            // -Z
            if (z > 0) {
                const ni = cur - 16;
                if (_visVisited[ni] !== stamp) {
                    const b = getRawBlockId(voxelData[(x << 12) | ((z - 1) << 8) | (yStart + y)]);
                    if (isOpaqueBlock[b] === 0) {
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

export function createOcclusionCuller(deps) {
    const {
        CHUNK_SIZE,
        SECTION_HEIGHT,
        SECTIONS_PER_CHUNK,
        BEDROCK_LEVEL,
        encodeChunkKey
    } = deps;

    const _frustum = new THREE.Frustum();
    const _projScreenMatrix = new THREE.Matrix4();
    const _secBox = new THREE.Box3();

    // BFS 用再利用フラットバッファ（グリッド規模に合わせて自動拡張し RD=32 でも溢れゼロ・通常時ゼロGC）
    let _queueCap = 0;
    let _qCx = new Int32Array(0);
    let _qSy = new Int8Array(0);
    let _qCz = new Int32Array(0);
    let _qNodeIdx = new Int32Array(0);

    // 相対チャンクグリッド用キャッシュ（必要時に自動拡張）
    let _gridRadius = 0;
    let _gridSpan = 0;
    let _gridStamp = 1;
    let _nodeStamp = new Uint32Array(0);
    let _nodeEnteredFaces = new Uint8Array(0);
    let _chunkRefGrid = [];

    const stats = {
        totalSections: 0,
        renderedSections: 0
    };

    // 遠方カスタム詳細メッシュ（草花・松明等）のカリング距離（8チャンク = 128ブロック超で自動非表示）
    const DETAIL_CULL_DIST_SQ = 8 * 8;

    // 差分実行・グリッド再利用・前フレーム表示リスト用キャッシュ（ゼロGC）
    let _sceneVersion = 0;
    let _lastSceneVersion = -1;
    let _lastGridVersion = -1;
    let _lastGridStartCx = 0x7FFFFFFF;
    let _lastGridStartCz = 0x7FFFFFFF;
    let _lastGridSpan = 0;
    let _lastChunkCount = -1;
    let _cachedTotalSections = 0;

    let _lastCamX = NaN;
    let _lastCamY = NaN;
    let _lastCamZ = NaN;
    let _lastQX = NaN;
    let _lastQY = NaN;
    let _lastQZ = NaN;
    let _lastQW = NaN;
    let _lastFov = NaN;
    let _lastAspect = NaN;
    let _lastRenderDist = -1;
    let _lastDisableOcclusion = false;
    let _usingFallback = true;

    const _prevVisibleChunks = [];
    const _prevVisibleSections = [];

    function invalidate() {
        _sceneVersion++;
    }

    function countAndHideChunkSections(chunk) {
        if (!chunk) return 0;
        chunk.visible = false;
        let count = 0;
        const sections = chunk.userData.sections;
        if (sections) {
            for (let sy = 0; sy < SECTIONS_PER_CHUNK; sy++) {
                const sec = sections[sy];
                if (sec) {
                    sec.visible = false;
                    count++;
                }
            }
        }
        chunk.userData._cullerSecCount = count;
        return count;
    }

    function canPatchGridIncrementally() {
        return !_usingFallback && _gridSpan > 0 && _lastGridVersion === _sceneVersion;
    }

    function notifyChunkAdded(chunk) {
        if (!chunk || !canPatchGridIncrementally()) {
            invalidate();
            return;
        }
        const secCount = countAndHideChunkSections(chunk);
        _cachedTotalSections += secCount;
        _lastChunkCount++;

        const gx = chunk.userData.cx - _lastGridStartCx + _gridRadius;
        const gz = chunk.userData.cz - _lastGridStartCz + _gridRadius;
        if (gx >= 0 && gx < _gridSpan && gz >= 0 && gz < _gridSpan) {
            _chunkRefGrid[gx * _gridSpan + gz] = chunk;
        }
        _sceneVersion++;
        _lastGridVersion = _sceneVersion;
    }

    function notifyChunkReplaced(oldChunk, newChunk) {
        if (!oldChunk) {
            notifyChunkAdded(newChunk);
            return;
        }
        if (!newChunk || !canPatchGridIncrementally()) {
            invalidate();
            return;
        }
        const oldCount = oldChunk.userData._cullerSecCount | 0;
        const newCount = countAndHideChunkSections(newChunk);
        _cachedTotalSections = Math.max(0, _cachedTotalSections - oldCount + newCount);

        const gx = newChunk.userData.cx - _lastGridStartCx + _gridRadius;
        const gz = newChunk.userData.cz - _lastGridStartCz + _gridRadius;
        if (gx >= 0 && gx < _gridSpan && gz >= 0 && gz < _gridSpan) {
            _chunkRefGrid[gx * _gridSpan + gz] = newChunk;
        }
        _sceneVersion++;
        _lastGridVersion = _sceneVersion;
    }

    function notifyChunkRemoved(chunk) {
        if (!chunk || !canPatchGridIncrementally()) {
            invalidate();
            return;
        }
        const oldCount = chunk.userData._cullerSecCount | 0;
        _cachedTotalSections = Math.max(0, _cachedTotalSections - oldCount);
        _lastChunkCount = Math.max(0, _lastChunkCount - 1);

        const gx = chunk.userData.cx - _lastGridStartCx + _gridRadius;
        const gz = chunk.userData.cz - _lastGridStartCz + _gridRadius;
        if (gx >= 0 && gx < _gridSpan && gz >= 0 && gz < _gridSpan) {
            const cell = gx * _gridSpan + gz;
            if (_chunkRefGrid[cell] === chunk) {
                _chunkRefGrid[cell] = null;
            }
        }
        _sceneVersion++;
        _lastGridVersion = _sceneVersion;
    }

    function notifyChunkMutated(chunk) {
        if (!chunk || !canPatchGridIncrementally()) {
            invalidate();
            return;
        }
        const oldCount = chunk.userData._cullerSecCount | 0;
        const newCount = countAndHideChunkSections(chunk);
        _cachedTotalSections = Math.max(0, _cachedTotalSections - oldCount + newCount);
        _sceneVersion++;
        _lastGridVersion = _sceneVersion;
    }

    function reset() {
        _sceneVersion++;
        _lastSceneVersion = -1;
        _lastGridVersion = -1;
        _lastChunkCount = -1;
        _lastDisableOcclusion = false;
        _usingFallback = true;
        _cachedTotalSections = 0;
        _prevVisibleChunks.length = 0;
        _prevVisibleSections.length = 0;
        _chunkRefGrid.fill(null);
    }

    function ensureGridCapacity(radius) {
        if (radius <= _gridRadius) return;
        _gridRadius = radius;
        _gridSpan = radius * 2 + 1;
        const totalChunks = _gridSpan * _gridSpan;
        const totalNodes = totalChunks * SECTIONS_PER_CHUNK;
        _chunkRefGrid = new Array(totalChunks).fill(null);
        _nodeStamp = new Uint32Array(totalNodes);
        _nodeEnteredFaces = new Uint8Array(totalNodes);
        _queueCap = totalNodes;
        _qCx = new Int32Array(totalNodes);
        _qSy = new Int8Array(totalNodes);
        _qCz = new Int32Array(totalNodes);
        _qNodeIdx = new Int32Array(totalNodes);
        _gridStamp = 1;
    }

    function fallbackFrustumOnly(loadedChunks, startCx = NaN, startCz = NaN) {
        let total = 0;
        let rendered = 0;
        const hasCenter = Number.isFinite(startCx) && Number.isFinite(startCz);

        for (const chunk of loadedChunks.values()) {
            const bbox = chunk.userData.boundingBox;
            const colVisible = bbox ? _frustum.intersectsBox(bbox) : false;
            chunk.visible = colVisible;
            const sections = chunk.userData.sections;
            if (!sections) continue;

            const dcx = hasCenter ? (chunk.userData.cx - startCx) : 0;
            const dcz = hasCenter ? (chunk.userData.cz - startCz) : 0;
            const detailVisible = !hasCenter || (dcx * dcx + dcz * dcz) <= DETAIL_CULL_DIST_SQ;

            for (let sy = 0; sy < SECTIONS_PER_CHUNK; sy++) {
                const sec = sections[sy];
                if (!sec) continue;
                total++;
                if (!colVisible) {
                    sec.visible = false;
                    continue;
                }
                const sbox = sec.userData.boundingBox;
                const vis = sbox ? _frustum.intersectsBox(sbox) : true;
                sec.visible = vis;
                if (vis) {
                    const detailMesh = sec.userData.customDetailMesh;
                    if (detailMesh) detailMesh.visible = detailVisible;
                    rendered++;
                }
            }
        }

        stats.totalSections = total;
        stats.renderedSections = rendered;
    }

    /**
      * Java Edition SectionOcclusionGraph 準拠の可視セクション決定（差分実行＆グリッド再利用版）
      * - 静止フレームは 0ms でスキップ
      * - 同一チャンク内の視点回転時は全チャンク走査を省き、前フレーム表示分のみリセット
      */
    function update(loadedChunks, camera, renderDistance, disableOcclusion = false) {
        const camPos = camera.position;
        const camQ = camera.quaternion;
        const chunkCount = loadedChunks.size;
        const skipOcclusion = !!disableOcclusion;

        // 1. カメラ姿勢・描画設定・チャンク構成が一切変わっていなければ即スキップ（静止時 0ms）
        if (
            _lastSceneVersion === _sceneVersion &&
            _lastChunkCount === chunkCount &&
            _lastRenderDist === renderDistance &&
            _lastDisableOcclusion === skipOcclusion &&
            Math.abs(camPos.x - _lastCamX) < 1e-4 &&
            Math.abs(camPos.y - _lastCamY) < 1e-4 &&
            Math.abs(camPos.z - _lastCamZ) < 1e-4 &&
            Math.abs(camQ.x - _lastQX) < 1e-5 &&
            Math.abs(camQ.y - _lastQY) < 1e-5 &&
            Math.abs(camQ.z - _lastQZ) < 1e-5 &&
            Math.abs(camQ.w - _lastQW) < 1e-5 &&
            camera.fov === _lastFov &&
            camera.aspect === _lastAspect
        ) {
            return stats;
        }

        camera.updateMatrixWorld();
        _projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        _frustum.setFromProjectionMatrix(_projScreenMatrix);

        const startCx = Math.floor(camPos.x) >> 4;
        const startCz = Math.floor(camPos.z) >> 4;
        const rawStartSy = Math.floor((camPos.y - BEDROCK_LEVEL) / SECTION_HEIGHT);
        const startSy = rawStartSy < 0 ? 0 : (rawStartSy >= SECTIONS_PER_CHUNK ? SECTIONS_PER_CHUNK - 1 : rawStartSy);

        // Java Edition LevelRenderer#setupRender 準拠: スペクテイターで固体ブロック内へ入った時は
        // VisGraph カリングを解除し、地中の洞窟や周囲空間をフラスタムカリングのみで描画する
        if (skipOcclusion) {
            _lastGridVersion = -1;
            _usingFallback = true;
            _prevVisibleChunks.length = 0;
            _prevVisibleSections.length = 0;
            fallbackFrustumOnly(loadedChunks, startCx, startCz);
            _lastSceneVersion = _sceneVersion;
            _lastChunkCount = chunkCount;
            _lastRenderDist = renderDistance;
            _lastDisableOcclusion = true;
            _lastCamX = camPos.x;
            _lastCamY = camPos.y;
            _lastCamZ = camPos.z;
            _lastQX = camQ.x;
            _lastQY = camQ.y;
            _lastQZ = camQ.z;
            _lastQW = camQ.w;
            _lastFov = camera.fov;
            _lastAspect = camera.aspect;
            return stats;
        }

        const startChunk = loadedChunks.get(encodeChunkKey(startCx, startCz));
        if (!startChunk) {
            _lastSceneVersion = -1;
            _lastGridVersion = -1;
            _lastDisableOcclusion = false;
            _usingFallback = true;
            _prevVisibleChunks.length = 0;
            _prevVisibleSections.length = 0;
            fallbackFrustumOnly(loadedChunks, startCx, startCz);
            return stats;
        }

        const radius = Math.max(renderDistance + 2, 4);
        ensureGridCapacity(radius);

        if (++_gridStamp >= 0x7FFFFFFF) {
            _nodeStamp.fill(0);
            _gridStamp = 1;
        }
        const stamp = _gridStamp;
        const span = _gridSpan;
        const gridHalf = _gridRadius;

        const needGridRebuild = (
            _lastGridVersion !== _sceneVersion ||
            _lastChunkCount !== chunkCount ||
            _lastGridStartCx !== startCx ||
            _lastGridStartCz !== startCz ||
            _lastGridSpan !== span
        );

        let totalSections = 0;

        if (needGridRebuild) {
            // チャンク構成変化・チャンク境界跨ぎ時のみ全チャンク走査＋参照グリッド再構築
            _prevVisibleChunks.length = 0;
            _prevVisibleSections.length = 0;
            _chunkRefGrid.fill(null);

            for (const chunk of loadedChunks.values()) {
                const cSecCount = countAndHideChunkSections(chunk);
                totalSections += cSecCount;

                const gx = chunk.userData.cx - startCx + gridHalf;
                const gz = chunk.userData.cz - startCz + gridHalf;
                if (gx >= 0 && gx < span && gz >= 0 && gz < span) {
                    _chunkRefGrid[gx * span + gz] = chunk;
                }
            }

            _cachedTotalSections = totalSections;
            _lastGridVersion = _sceneVersion;
            _lastGridStartCx = startCx;
            _lastGridStartCz = startCz;
            _lastGridSpan = span;
        } else {
            // 同一チャンク内の視点回転・微小移動時は前フレームで見えていた分だけリセット（RD=32で数万回ループを削減）
            for (let i = 0; i < _prevVisibleChunks.length; i++) {
                _prevVisibleChunks[i].visible = false;
            }
            for (let i = 0; i < _prevVisibleSections.length; i++) {
                _prevVisibleSections[i].visible = false;
            }
            _prevVisibleChunks.length = 0;
            _prevVisibleSections.length = 0;
            totalSections = _cachedTotalSections;
        }

        // 2. カメラ現在セクションを始点として最短距離順 BFS 展開
        let renderedSections = 0;
        let head = 0;
        let tail = 0;

        const startCell = gridHalf * span + gridHalf;
        const startNodeIdx = (startCell << 4) | startSy;
        _nodeStamp[startNodeIdx] = stamp;
        _nodeEnteredFaces[startNodeIdx] = 0xFF; // 始点マーク（全6方向へ無制限展開）

        _qCx[tail] = startCx;
        _qSy[tail] = startSy;
        _qCz[tail] = startCz;
        _qNodeIdx[tail] = startNodeIdx;
        tail++;

        const startMergeSy = startChunk.userData.mergedFar ? (startChunk.userData.mergedSurfaceStartSy ?? 0) : SECTIONS_PER_CHUNK;
        const startSecIdx = (startSy >= startMergeSy) ? startMergeSy : startSy;
        const startSec = startChunk.userData.sections ? startChunk.userData.sections[startSecIdx] : null;
        if (startSec) {
            if (!startChunk.visible) {
                startChunk.visible = true;
                _prevVisibleChunks.push(startChunk);
            }
            startSec.visible = true;
            if (startSec.userData.customDetailMesh) {
                startSec.userData.customDetailMesh.visible = true;
            }
            _prevVisibleSections.push(startSec);
            renderedSections++;
        }

        while (head < tail) {
            const cx = _qCx[head];
            const sy = _qSy[head];
            const cz = _qCz[head];
            const curNodeIdx = _qNodeIdx[head];
            head++;

            const curEntered = _nodeEnteredFaces[curNodeIdx];
            const isStart = (curEntered === 0xFF);

            const gx = cx - startCx + gridHalf;
            const gz = cz - startCz + gridHalf;
            const chunk = _chunkRefGrid[gx * span + gz];
            if (!chunk) continue;

            const visArr = chunk.userData.sectionVis;
            const curVisMask = visArr ? visArr[sy] : VIS_ALL;

            // 完全遮断ブロック塊なら他方向へ一切通り抜けられない
            if (!isStart && curVisMask === VIS_NONE) continue;

            const dxFromCam = cx - startCx;
            const dyFromCam = sy - startSy;
            const dzFromCam = cz - startCz;
            const nearCamCur = (
                dxFromCam >= -1 && dxFromCam <= 1 &&
                dyFromCam >= -1 && dyFromCam <= 1 &&
                dzFromCam >= -1 && dzFromCam <= 1
            );

            for (let d = 0; d < 6; d++) {
                // カメラ相対単調性ルール: 一度離れた軸をカメラ側へ逆戻りしない（最短距離順を厳密保証）
                if (!nearCamCur) {
                    if (d === 0 && dxFromCam < 0) continue;
                    if (d === 1 && dxFromCam > 0) continue;
                    if (d === 2 && dyFromCam < 0) continue;
                    if (d === 3 && dyFromCam > 0) continue;
                    if (d === 4 && dzFromCam < 0) continue;
                    if (d === 5 && dzFromCam > 0) continue;
                }

                // VisGraph 通り抜け判定（合流済みの全進入面のうち1つでも d へ抜けられれば通過）
                if (!isStart) {
                    if (curVisMask === VIS_ALL) {
                        // 進入元1面だけから同じ面へ戻る動きを除外
                        if (curEntered === (1 << d)) continue;
                    } else {
                        let canPass = false;
                        for (let f = 0; f < 6; f++) {
                            if (((curEntered >> f) & 1) !== 0 && f !== d && (curVisMask & PAIR_BIT[f * 6 + d]) !== 0) {
                                canPass = true;
                                break;
                            }
                        }
                        if (!canPass) continue;
                    }
                }

                const ncx = cx + DIR_DX[d];
                const nsy = sy + DIR_DY[d];
                const ncz = cz + DIR_DZ[d];

                if (nsy < 0 || nsy >= SECTIONS_PER_CHUNK) continue;

                const ngx = ncx - startCx + gridHalf;
                const ngz = ncz - startCz + gridHalf;
                if (ngx < 0 || ngx >= span || ngz < 0 || ngz >= span) continue;

                const nCell = ngx * span + ngz;
                const nChunk = _chunkRefGrid[nCell];
                if (!nChunk) continue;

                const enterBit = 1 << OPPOSITE_DIR[d];
                const nNodeIdx = (nCell << 4) | nsy;

                // すでに訪問済みならキューへ再投入せず、進入面ビットのみ合流させる
                if (_nodeStamp[nNodeIdx] === stamp) {
                    _nodeEnteredFaces[nNodeIdx] |= enterBit;
                    continue;
                }

                const nearCamNext = (
                    Math.abs(ncx - startCx) <= 1 &&
                    Math.abs(nsy - startSy) <= 1 &&
                    Math.abs(ncz - startCz) <= 1
                );

                // 経路探索用の視錐台チェック（視錐台エッジ掠めによる欠け防止のため ±1 ブロックの安全マージン）
                if (!nearCamNext) {
                    const bx = ncx * CHUNK_SIZE;
                    const by = BEDROCK_LEVEL + nsy * SECTION_HEIGHT;
                    const bz = ncz * CHUNK_SIZE;
                    _secBox.min.set(bx - 1, by - 1, bz - 1);
                    _secBox.max.set(bx + CHUNK_SIZE + 1, by + SECTION_HEIGHT + 1, bz + CHUNK_SIZE + 1);
                    if (!_frustum.intersectsBox(_secBox)) continue;
                }

                _nodeStamp[nNodeIdx] = stamp;
                _nodeEnteredFaces[nNodeIdx] = enterBit;

                const mergeSy = nChunk.userData.mergedFar ? (nChunk.userData.mergedSurfaceStartSy ?? 0) : SECTIONS_PER_CHUNK;
                const secIdx = (nsy >= mergeSy) ? mergeSy : nsy;
                const targetSec = nChunk.userData.sections ? nChunk.userData.sections[secIdx] : null;
                if (targetSec && !targetSec.visible) {
                    const sbox = targetSec.userData.boundingBox;
                    if (nearCamNext || !sbox || _frustum.intersectsBox(sbox)) {
                        if (!nChunk.visible) {
                            nChunk.visible = true;
                            _prevVisibleChunks.push(nChunk);
                        }
                        targetSec.visible = true;
                        const detailMesh = targetSec.userData.customDetailMesh;
                        if (detailMesh) {
                            const dcx = ncx - startCx;
                            const dcz = ncz - startCz;
                            detailMesh.visible = (dcx * dcx + dcz * dcz) <= DETAIL_CULL_DIST_SQ;
                        }
                        _prevVisibleSections.push(targetSec);
                        renderedSections++;
                    }
                }

                if (tail < _queueCap) {
                    _qCx[tail] = ncx;
                    _qSy[tail] = nsy;
                    _qCz[tail] = ncz;
                    _qNodeIdx[tail] = nNodeIdx;
                    tail++;
                }
            }
        }

        _lastSceneVersion = _sceneVersion;
        _lastChunkCount = chunkCount;
        _lastRenderDist = renderDistance;
        _lastDisableOcclusion = false;
        _usingFallback = false;
        _lastCamX = camPos.x;
        _lastCamY = camPos.y;
        _lastCamZ = camPos.z;
        _lastQX = camQ.x;
        _lastQY = camQ.y;
        _lastQZ = camQ.z;
        _lastQW = camQ.w;
        _lastFov = camera.fov;
        _lastAspect = camera.aspect;

        stats.totalSections = totalSections;
        stats.renderedSections = renderedSections;
        return stats;
    }

    /**
     * エンティティの垂直範囲 (minY..maxY) がオクルージョン可視セクションに1つでも重なるか O(1) 判定
     */
    function isBoxSectionVisible(wx, minY, maxY, wz) {
        if (_usingFallback || _gridSpan <= 0) return true;

        const cx = Math.floor(wx) >> 4;
        const cz = Math.floor(wz) >> 4;
        const gx = cx - _lastGridStartCx + _gridRadius;
        const gz = cz - _lastGridStartCz + _gridRadius;
        if (gx < 0 || gx >= _gridSpan || gz < 0 || gz >= _gridSpan) return false;

        let sy0 = Math.floor((minY - BEDROCK_LEVEL) / SECTION_HEIGHT);
        let sy1 = Math.floor((maxY - BEDROCK_LEVEL) / SECTION_HEIGHT);
        if (sy1 < 0 || sy0 >= SECTIONS_PER_CHUNK) return true;
        if (sy0 < 0) sy0 = 0;
        if (sy1 >= SECTIONS_PER_CHUNK) sy1 = SECTIONS_PER_CHUNK - 1;

        const cellShift = (gx * _gridSpan + gz) << 4;
        const stamp = _gridStamp;
        for (let sy = sy0; sy <= sy1; sy++) {
            if (_nodeStamp[cellShift | sy] === stamp) return true;
        }
        return false;
    }

    return {
        update,
        invalidate,
        notifyChunkAdded,
        notifyChunkReplaced,
        notifyChunkRemoved,
        notifyChunkMutated,
        reset,
        isBoxSectionVisible,
        get stats() { return stats; }
    };
}