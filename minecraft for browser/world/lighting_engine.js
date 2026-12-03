"use strict";
import {
    getRawBlockId,
    getRawLocalState,
    getBlockLightEmissionForState
} from '../blockstate.js';

/* ======================================================
   【15段階 マイクラ準拠 ライティングエンジン】(world/lighting_engine.js)
   - SkyLight (上位4bit) / BlockLight (下位4bit) 統合管理
   - 2フェーズ インクリメンタル光源更新（削除BFS -> 加算BFS）
   - 隣接チャンク到着時の境界差分光同期（全再計算ゼロ）
   ====================================================== */

export const LIGHT_LEVEL_FACTORS = new Float32Array(16);
for (let i = 0; i <= 15; i++) {
    // Java Edition DimensionType#fillBrightnessRamp (Overworld: ambientLight = 0.0)
    // ※明るさスライダー(0%〜100%)に応じた notGamma 補正はシェーダー側でリアルタイム適用する
    const f = i / 15.0;
    LIGHT_LEVEL_FACTORS[i] = f / (4.0 - 3.0 * f);
}

/**
 * Java Edition LightTexture#updateLightTexture 準拠のガンマ補間 (gamma: 0.0=暗い 〜 1.0=明るい)
 */
export function applyJavaGamma(rawLevel, gamma = 0.5) {
    const g = gamma < 0.0 ? 0.0 : (gamma > 1.0 ? 1.0 : gamma);
    const base = Math.max(0.0, Math.min(1.0, rawLevel)) * 0.96 + 0.03;
    const inv = 1.0 - base;
    const notGamma = 1.0 - inv * inv * inv * inv;
    const lit = base * (1.0 - g) + notGamma * g;
    return Math.max(0.0, Math.min(1.0, lit * 0.96 + 0.03));
}

const LIGHT_DIR_DX = new Int8Array([1, -1, 0, 0, 0, 0]);
const LIGHT_DIR_DY = new Int8Array([0, 0, 1, -1, 0, 0]);
const LIGHT_DIR_DZ = new Int8Array([0, 0, 0, 0, 1, -1]);

// オーバーフローを構造的に防ぐリングバッファ（初期ライト構築用: 131072）
const LIGHT_RING_SIZE = 131072;
const LIGHT_RING_MASK = LIGHT_RING_SIZE - 1;

// 2フェーズ インクリメンタル光源エンジン用リングバッファ（ワールド座標ベース: 32768）
const INC_RING_SIZE = 32768;
const INC_RING_MASK = INC_RING_SIZE - 1;

export function createLightingEngine(deps) {
    const {
        CHUNK_SIZE,
        CHUNK_HEIGHT,
        encodeChunkKey,
        decodeChunkKey,
        getSectionMaskForY,
        getLoadedVoxelData,
        blockLightOpacity,
        blockMayEmitLight,
        pendingChunkUpdates
    } = deps;

    const CS = CHUNK_SIZE;
    const CH = CHUNK_HEIGHT;
    const CS_CH = CS * CH;            // 4096
    const TOTAL_CELLS = CS * CH * CS; // 65536
    const MOVE_OFFSETS = new Int32Array([CS_CH, -CS_CH, 1, -1, CH, -CH]);

    const chunkLightCache = new Map();
    const _localLightCoord = { cx: 0, cz: 0 };

    const _sharedQueue = new Int32Array(LIGHT_RING_SIZE);
    const _blockSeedIndices = new Int32Array(4096);
    const _blockSeedLevels = new Uint8Array(4096);
    const _colTopY = new Int16Array(256);

    const _incRemX = new Int32Array(INC_RING_SIZE);
    const _incRemY = new Int32Array(INC_RING_SIZE);
    const _incRemZ = new Int32Array(INC_RING_SIZE);
    const _incRemV = new Uint8Array(INC_RING_SIZE);
    const _incAddX = new Int32Array(INC_RING_SIZE);
    const _incAddY = new Int32Array(INC_RING_SIZE);
    const _incAddZ = new Int32Array(INC_RING_SIZE);

    // 関数スコープ限定の2エントリチャンクキャッシュ（BFS中の Map.get を約90%削減・ゼロGC）
    // ※ encodeChunkKey(-1, -1) === -1 との衝突を避けるため 32bit 範囲外の番兵値を使用
    const EMPTY_CHUNK_KEY = 0x100000000;
    let _c0Key = EMPTY_CHUNK_KEY, _c0Vox = null, _c0Light = null;
    let _c1Key = EMPTY_CHUNK_KEY, _c1Vox = null, _c1Light = null;
    let _curVox = null, _curLight = null;

    function _resetChunkCache() {
        _c0Key = EMPTY_CHUNK_KEY; _c0Vox = null; _c0Light = null;
        _c1Key = EMPTY_CHUNK_KEY; _c1Vox = null; _c1Light = null;
        _curVox = null; _curLight = null;
    }

    function _loadChunkPair(cx, cz) {
        const key = encodeChunkKey(cx, cz);
        if (key === _c0Key) {
            _curVox = _c0Vox;
            _curLight = _c0Light;
            return;
        }
        if (key === _c1Key) {
            const tv = _c1Vox, tl = _c1Light;
            _c1Key = _c0Key; _c1Vox = _c0Vox; _c1Light = _c0Light;
            _c0Key = key; _c0Vox = tv; _c0Light = tl;
            _curVox = tv;
            _curLight = tl;
            return;
        }
        const vData = getLoadedVoxelData(cx, cz);
        const lMap = chunkLightCache.get(key) || null;
        _c1Key = _c0Key; _c1Vox = _c0Vox; _c1Light = _c0Light;
        _c0Key = key; _c0Vox = vData; _c0Light = lMap;
        _curVox = vData;
        _curLight = lMap;
    }

    function _markKeyDirty(outDirty, key, mask) {
        if (outDirty instanceof Map) {
            outDirty.set(key, (outDirty.get(key) || 0) | mask);
        } else {
            outDirty.add(key);
        }
    }

    function _markLightDirty(outDirty, wx, wy, wz) {
        if (!outDirty) return;
        const mask = (outDirty instanceof Map) ? getSectionMaskForY(wy) : 1;
        if (mask === 0) return;

        const cx = wx >> 4;
        const cz = wz >> 4;
        const lx = wx & 15;
        const lz = wz & 15;

        _markKeyDirty(outDirty, encodeChunkKey(cx, cz), mask);
        // チャンク境界セルのライトを参照する隣接チャンクの面も確実に再構築対象へ含める
        if (lx === 0) _markKeyDirty(outDirty, encodeChunkKey(cx - 1, cz), mask);
        else if (lx === 15) _markKeyDirty(outDirty, encodeChunkKey(cx + 1, cz), mask);
        if (lz === 0) _markKeyDirty(outDirty, encodeChunkKey(cx, cz - 1), mask);
        else if (lz === 15) _markKeyDirty(outDirty, encodeChunkKey(cx, cz + 1), mask);
    }

    function getBlockLightOpacity(blockId) {
        return blockLightOpacity[blockId];
    }

    function getBlockLightEmission(blockId, meta = 0) {
        if (blockMayEmitLight[blockId] === 0) return 0;
        return getBlockLightEmissionForState(blockId, meta);
    }

    function getWorldLightCell(wx, wy, wz) {
        if (wy < 0) return 0;
        if (wy >= CH) return 0xF0;
        const lMap = chunkLightCache.get(encodeChunkKey(wx >> 4, wz >> 4));
        if (!lMap) return -1;
        return lMap[wy | ((wz & 15) << 8) | ((wx & 15) << 12)];
    }

    function _getWorldRawFast(wx, wy, wz) {
        if (wy < 0 || wy >= CH) return 0;
        _loadChunkPair(wx >> 4, wz >> 4);
        if (!_curVox) return -1;
        return _curVox[wy | ((wz & 15) << 8) | ((wx & 15) << 12)];
    }

    function _getWorldBlockIdFast(wx, wy, wz) {
        const raw = _getWorldRawFast(wx, wy, wz);
        return raw < 0 ? -1 : getRawBlockId(raw);
    }

    function _getWorldLightFast(wx, wy, wz) {
        if (wy < 0) return 0;
        if (wy >= CH) return 0xF0;
        _loadChunkPair(wx >> 4, wz >> 4);
        if (!_curLight) return -1;
        return _curLight[wy | ((wz & 15) << 8) | ((wx & 15) << 12)];
    }

    function _setWorldSkyLight(wx, wy, wz, val, outDirtyChunks) {
        if (wy < 0 || wy >= CH) return;
        _loadChunkPair(wx >> 4, wz >> 4);
        const lMap = _curLight;
        if (!lMap) return;
        const idx = wy | ((wz & 15) << 8) | ((wx & 15) << 12);
        const prev = lMap[idx];
        const next = ((val & 15) << 4) | (prev & 15);
        if (prev !== next) {
            lMap[idx] = next;
            _markLightDirty(outDirtyChunks, wx, wy, wz);
        }
    }

    function _setWorldBlockLight(wx, wy, wz, val, outDirtyChunks) {
        if (wy < 0 || wy >= CH) return;
        _loadChunkPair(wx >> 4, wz >> 4);
        const lMap = _curLight;
        if (!lMap) return;
        const idx = wy | ((wz & 15) << 8) | ((wx & 15) << 12);
        const prev = lMap[idx];
        const next = (prev & 0xF0) | (val & 15);
        if (prev !== next) {
            lMap[idx] = next;
            _markLightDirty(outDirtyChunks, wx, wy, wz);
        }
    }

    function _runBlockLightAddBFS(addHead, addTail, outDirtyChunks) {
        while (addHead !== addTail) {
            const x = _incAddX[addHead];
            const y = _incAddY[addHead];
            const z = _incAddZ[addHead];
            addHead = (addHead + 1) & INC_RING_MASK;

            const cell = _getWorldLightFast(x, y, z);
            if (cell < 0) continue;
            const val = cell & 15;
            if (val <= 1) continue;

            for (let i = 0; i < 6; i++) {
                const nx = x + LIGHT_DIR_DX[i];
                const ny = y + LIGHT_DIR_DY[i];
                const nz = z + LIGHT_DIR_DZ[i];
                if (ny < 0 || ny >= CH) continue;

                _loadChunkPair(nx >> 4, nz >> 4);
                const nv = _curVox;
                const nl = _curLight;
                if (!nv || !nl) continue;

                const nIdx = ny | ((nz & 15) << 8) | ((nx & 15) << 12);
                const nOpacity = blockLightOpacity[getRawBlockId(nv[nIdx])];
                if (nOpacity >= 15) continue;

                const nextVal = val - (nOpacity > 1 ? nOpacity : 1);
                if (nextVal <= 0) continue;

                const prev = nl[nIdx];
                if (nextVal > (prev & 15)) {
                    nl[nIdx] = (prev & 0xF0) | (nextVal & 15);
                    _markLightDirty(outDirtyChunks, nx, ny, nz);
                    const nextTail = (addTail + 1) & INC_RING_MASK;
                    if (nextTail !== addHead) {
                        _incAddX[addTail] = nx;
                        _incAddY[addTail] = ny;
                        _incAddZ[addTail] = nz;
                        addTail = nextTail;
                    }
                }
            }
        }
    }

    function _runSkyLightAddBFS(addHead, addTail, outDirtyChunks) {
        while (addHead !== addTail) {
            const x = _incAddX[addHead];
            const y = _incAddY[addHead];
            const z = _incAddZ[addHead];
            addHead = (addHead + 1) & INC_RING_MASK;

            const cell = _getWorldLightFast(x, y, z);
            if (cell < 0) continue;
            const val = (cell >> 4) & 15;
            if (val <= 1) continue;

            for (let i = 0; i < 6; i++) {
                const nx = x + LIGHT_DIR_DX[i];
                const ny = y + LIGHT_DIR_DY[i];
                const nz = z + LIGHT_DIR_DZ[i];
                if (ny < 0 || ny >= CH) continue;

                _loadChunkPair(nx >> 4, nz >> 4);
                const nv = _curVox;
                const nl = _curLight;
                if (!nv || !nl) continue;

                const nIdx = ny | ((nz & 15) << 8) | ((nx & 15) << 12);
                const nOpacity = blockLightOpacity[getRawBlockId(nv[nIdx])];
                if (nOpacity >= 15) continue;

                const nextVal = (i === 3 && val === 15)
                    ? (15 - nOpacity)
                    : (val - (nOpacity > 1 ? nOpacity : 1));
                if (nextVal <= 0) continue;

                const prev = nl[nIdx];
                if (nextVal > ((prev >> 4) & 15)) {
                    nl[nIdx] = ((nextVal & 15) << 4) | (prev & 15);
                    _markLightDirty(outDirtyChunks, nx, ny, nz);
                    const nextTail = (addTail + 1) & INC_RING_MASK;
                    if (nextTail !== addHead) {
                        _incAddX[addTail] = nx;
                        _incAddY[addTail] = ny;
                        _incAddZ[addTail] = nz;
                        addTail = nextTail;
                    }
                }
            }
        }
    }

    function updateLightAtBlockChange(wx, wy, wz, oldRaw, newRaw, outDirtyChunks) {
        if (wy < 0 || wy >= CH) return;

        const oldId = getRawBlockId(oldRaw);
        const newId = getRawBlockId(newRaw);
        const oldOpacity = getBlockLightOpacity(oldId);
        const newOpacity = getBlockLightOpacity(newId);
        const oldEmit = getBlockLightEmission(oldId, getRawLocalState(oldRaw));
        const newEmit = getBlockLightEmission(newId, getRawLocalState(newRaw));

        if (oldOpacity === newOpacity && oldEmit === newEmit) return;

        _resetChunkCache();
        _loadChunkPair(wx >> 4, wz >> 4);
        const centerMap = _curLight;
        if (!centerMap) return;

        const centerIdx = wy | ((wz & 15) << 8) | ((wx & 15) << 12);
        const currentCell = centerMap[centerIdx];
        const currentSky = (currentCell >> 4) & 15;
        const currentBlock = currentCell & 15;

        // 1. ブロック光 (BlockLight): 削除BFS -> 加算BFS（屋外など周囲BlockLight=0時は早期スキップ）
        {
            let remHead = 0, remTail = 0;
            let addHead = 0, addTail = 0;

            const pushRem = (x, y, z, v) => {
                const nt = (remTail + 1) & INC_RING_MASK;
                if (nt === remHead) return;
                _incRemX[remTail] = x; _incRemY[remTail] = y; _incRemZ[remTail] = z; _incRemV[remTail] = v;
                remTail = nt;
            };
            const pushAdd = (x, y, z) => {
                const nt = (addTail + 1) & INC_RING_MASK;
                if (nt === addHead) return;
                _incAddX[addTail] = x; _incAddY[addTail] = y; _incAddZ[addTail] = z;
                addTail = nt;
            };

            if (currentBlock > newEmit && (oldEmit > newEmit || newOpacity > oldOpacity)) {
                _setWorldBlockLight(wx, wy, wz, 0, outDirtyChunks);
                pushRem(wx, wy, wz, currentBlock);

                while (remHead !== remTail) {
                    const x = _incRemX[remHead], y = _incRemY[remHead], z = _incRemZ[remHead], oldVal = _incRemV[remHead];
                    remHead = (remHead + 1) & INC_RING_MASK;

                    for (let i = 0; i < 6; i++) {
                        const nx = x + LIGHT_DIR_DX[i], ny = y + LIGHT_DIR_DY[i], nz = z + LIGHT_DIR_DZ[i];
                        if (ny < 0 || ny >= CH) continue;

                        const nCell = _getWorldLightFast(nx, ny, nz);
                        if (nCell < 0) continue;
                        const nVal = nCell & 15;
                        if (nVal === 0) continue;

                        const nRaw = _getWorldRawFast(nx, ny, nz);
                        const nEmit = nRaw >= 0 ? getBlockLightEmission(getRawBlockId(nRaw), getRawLocalState(nRaw)) : 0;

                        if (nVal < oldVal) {
                            if (nEmit > 0) {
                                // Java Edition 準拠: 強い外部光源が乗っていた発光ブロックは自身の nEmit へ降格してゴーストライトを防止
                                if (nVal > nEmit) {
                                    _setWorldBlockLight(nx, ny, nz, nEmit, outDirtyChunks);
                                    pushRem(nx, ny, nz, nVal);
                                }
                                pushAdd(nx, ny, nz);
                            } else {
                                _setWorldBlockLight(nx, ny, nz, 0, outDirtyChunks);
                                pushRem(nx, ny, nz, nVal);
                            }
                        } else if (nVal >= oldVal) {
                            pushAdd(nx, ny, nz);
                        }
                    }
                }
            }

            if (newEmit > 0) {
                _setWorldBlockLight(wx, wy, wz, newEmit, outDirtyChunks);
                pushAdd(wx, wy, wz);
            } else if (newOpacity < 15) {
                for (let i = 0; i < 6; i++) {
                    const nx = wx + LIGHT_DIR_DX[i], ny = wy + LIGHT_DIR_DY[i], nz = wz + LIGHT_DIR_DZ[i];
                    const nCell = _getWorldLightFast(nx, ny, nz);
                    if (nCell >= 0 && (nCell & 15) > 1) {
                        pushAdd(nx, ny, nz);
                    }
                }
            }

            if (addHead !== addTail) {
                _runBlockLightAddBFS(addHead, addTail, outDirtyChunks);
            }
        }

        // 2. 天空光 (SkyLight): 垂直直射処理 -> 削除BFS -> 加算BFS（不透明度変化なしならスキップ）
        if (oldOpacity !== newOpacity) {
            let remHead = 0, remTail = 0;
            let addHead = 0, addTail = 0;

            const pushRem = (x, y, z, v) => {
                const nt = (remTail + 1) & INC_RING_MASK;
                if (nt === remHead) return;
                _incRemX[remTail] = x; _incRemY[remTail] = y; _incRemZ[remTail] = z; _incRemV[remTail] = v;
                remTail = nt;
            };
            const pushAdd = (x, y, z) => {
                const nt = (addTail + 1) & INC_RING_MASK;
                if (nt === addHead) return;
                _incAddX[addTail] = x; _incAddY[addTail] = y; _incAddZ[addTail] = z;
                addTail = nt;
            };

            const aboveCell = (wy < CH - 1) ? _getWorldLightFast(wx, wy + 1, wz) : 0xF0;
            const aboveSky = aboveCell >= 0 ? ((aboveCell >> 4) & 15) : 15;
            const expectedDirectSky = (newOpacity >= 15) ? 0 : (aboveSky === 15 ? (15 - newOpacity) : 0);

            if (newOpacity > oldOpacity && currentSky > 0) {
                _setWorldSkyLight(wx, wy, wz, 0, outDirtyChunks);
                pushRem(wx, wy, wz, currentSky);

                if (currentSky === 15 && expectedDirectSky < 15) {
                    for (let y = wy - 1; y >= 0; y--) {
                        const c = _getWorldLightFast(wx, y, wz);
                        if (c < 0) break;
                        const s = (c >> 4) & 15;
                        if (s === 15) {
                            _setWorldSkyLight(wx, y, wz, 0, outDirtyChunks);
                            pushRem(wx, y, wz, 15);
                        } else {
                            break;
                        }
                    }
                }

                while (remHead !== remTail) {
                    const x = _incRemX[remHead], y = _incRemY[remHead], z = _incRemZ[remHead], oldVal = _incRemV[remHead];
                    remHead = (remHead + 1) & INC_RING_MASK;

                    for (let i = 0; i < 6; i++) {
                        const nx = x + LIGHT_DIR_DX[i], ny = y + LIGHT_DIR_DY[i], nz = z + LIGHT_DIR_DZ[i];
                        if (ny < 0 || ny >= CH) continue;

                        const nCell = _getWorldLightFast(nx, ny, nz);
                        if (nCell < 0) continue;
                        const nVal = (nCell >> 4) & 15;
                        if (nVal === 0) continue;

                        if ((i === 3 && oldVal === 15 && nVal === 15) || nVal < oldVal) {
                            _setWorldSkyLight(nx, ny, nz, 0, outDirtyChunks);
                            pushRem(nx, ny, nz, nVal);
                        } else if (nVal >= oldVal) {
                            pushAdd(nx, ny, nz);
                        }
                    }
                }
            }

            if (newOpacity < 15) {
                if (expectedDirectSky === 15) {
                    for (let y = wy; y >= 0; y--) {
                        const bid = _getWorldBlockIdFast(wx, y, wz);
                        if (bid < 0) break;
                        const op = getBlockLightOpacity(bid);
                        if (op >= 15) break;
                        if (op === 0) {
                            _setWorldSkyLight(wx, y, wz, 15, outDirtyChunks);
                            pushAdd(wx, y, wz);
                        } else {
                            const atten = 15 - op;
                            const c = _getWorldLightFast(wx, y, wz);
                            if (c >= 0 && atten > ((c >> 4) & 15)) {
                                _setWorldSkyLight(wx, y, wz, atten, outDirtyChunks);
                                pushAdd(wx, y, wz);
                            }
                            break;
                        }
                    }
                } else if (expectedDirectSky > 0) {
                    const c = _getWorldLightFast(wx, wy, wz);
                    if (c >= 0 && expectedDirectSky > ((c >> 4) & 15)) {
                        _setWorldSkyLight(wx, wy, wz, expectedDirectSky, outDirtyChunks);
                        pushAdd(wx, wy, wz);
                    }
                }

                for (let i = 0; i < 6; i++) {
                    const nx = wx + LIGHT_DIR_DX[i], ny = wy + LIGHT_DIR_DY[i], nz = wz + LIGHT_DIR_DZ[i];
                    const nCell = _getWorldLightFast(nx, ny, nz);
                    if (nCell >= 0 && ((nCell >> 4) & 15) > 1) {
                        pushAdd(nx, ny, nz);
                    }
                }
            }

            if (addHead !== addTail) {
                _runSkyLightAddBFS(addHead, addTail, outDirtyChunks);
            }
        }

        _resetChunkCache();
    }

    function syncBorderLightFromNeighbors(chunkKey, voxelData, outDirtyChunks = null) {
        const lightData = chunkLightCache.get(chunkKey);
        if (!lightData || !voxelData) return;

        _resetChunkCache();
        decodeChunkKey(chunkKey, _localLightCoord);
        const cx = _localLightCoord.cx | 0;
        const cz = _localLightCoord.cz | 0;
        const baseX = cx << 4;
        const baseZ = cz << 4;

        const nMaps = [
            chunkLightCache.get(encodeChunkKey(cx + 1, cz)) || null,
            chunkLightCache.get(encodeChunkKey(cx - 1, cz)) || null,
            null, null,
            chunkLightCache.get(encodeChunkKey(cx, cz + 1)) || null,
            chunkLightCache.get(encodeChunkKey(cx, cz - 1)) || null
        ];
        const nVoxels = [
            getLoadedVoxelData(cx + 1, cz),
            getLoadedVoxelData(cx - 1, cz),
            null, null,
            getLoadedVoxelData(cx, cz + 1),
            getLoadedVoxelData(cx, cz - 1)
        ];

        let skyTail = 0;
        let blkTail = 0;
        const my32 = (lightData.byteOffset === 0 && (lightData.byteLength & 3) === 0)
            ? new Uint32Array(lightData.buffer, 0, lightData.byteLength >>> 2)
            : null;

        // 1パス統合: 上空(0xF0F0F0F0)・地下(0x00000000)を32bit単位で4ブロック一括スキップ
        for (let i = 0; i < 6; i++) {
            const nm = nMaps[i];
            const nv = nVoxels[i];
            if (!nm) continue;
            const n32 = (my32 && nm.byteOffset === 0 && nm.byteLength === lightData.byteLength)
                ? new Uint32Array(nm.buffer, 0, nm.byteLength >>> 2)
                : null;

            for (let s = 0; s < 16; s++) {
                let x = 0, z = 0, nLx = 0, nLz = 0;
                if (i === 0) { x = 15; z = s; nLx = 0; nLz = s; }
                else if (i === 1) { x = 0; z = s; nLx = 15; nLz = s; }
                else if (i === 4) { x = s; z = 15; nLx = s; nLz = 0; }
                else if (i === 5) { x = s; z = 0; nLx = s; nLz = 15; }

                const myCol = (z << 8) | (x << 12);
                const nCol = (nLz << 8) | (nLx << 12);
                const myCol32 = myCol >>> 2;
                const nCol32 = nCol >>> 2;
                const myWx = baseX + x;
                const myWz = baseZ + z;
                const nWx = myWx + LIGHT_DIR_DX[i];
                const nWz = myWz + LIGHT_DIR_DZ[i];

                for (let y = 0; y < CH; y++) {
                    if (n32 && (y & 3) === 0 && my32[myCol32 + (y >>> 2)] === n32[nCol32 + (y >>> 2)]) {
                        y += 3;
                        continue;
                    }
                    const idx = myCol | y;
                    const nIdx = nCol | y;
                    let myCell = lightData[idx];
                    let nCell = nm[nIdx];
                    if (myCell === nCell) continue;

                    // --- SkyLight 双方向 ---
                    const mySky = (myCell >> 4) & 15;
                    const nSky = (nCell >> 4) & 15;
                    if (nSky > mySky + 1) {
                        const myOp = blockLightOpacity[getRawBlockId(voxelData[idx])];
                        if (myOp < 15) {
                            const nextSky = nSky - (myOp > 1 ? myOp : 1);
                            if (nextSky > mySky) {
                                myCell = (nextSky << 4) | (myCell & 15);
                                lightData[idx] = myCell;
                                _markLightDirty(outDirtyChunks, myWx, y, myWz);
                                if (skyTail < INC_RING_MASK) {
                                    _incAddX[skyTail] = myWx;
                                    _incAddY[skyTail] = y;
                                    _incAddZ[skyTail] = myWz;
                                    skyTail++;
                                }
                            }
                        }
                    } else if (nv && mySky > nSky + 1) {
                        const nOp = blockLightOpacity[getRawBlockId(nv[nIdx])];
                        if (nOp < 15) {
                            const nextSky = mySky - (nOp > 1 ? nOp : 1);
                            if (nextSky > nSky) {
                                nCell = (nextSky << 4) | (nCell & 15);
                                nm[nIdx] = nCell;
                                _markLightDirty(outDirtyChunks, nWx, y, nWz);
                                if (skyTail < INC_RING_MASK) {
                                    _incAddX[skyTail] = nWx;
                                    _incAddY[skyTail] = y;
                                    _incAddZ[skyTail] = nWz;
                                    skyTail++;
                                }
                            }
                        }
                    }

                    // --- BlockLight 双方向（シードは _incRem バッファへ一時退避しゼロGC） ---
                    const myBlk = myCell & 15;
                    const nBlk = nCell & 15;
                    if (nBlk > myBlk + 1) {
                        const myOp = blockLightOpacity[getRawBlockId(voxelData[idx])];
                        if (myOp < 15) {
                            const nextBlk = nBlk - (myOp > 1 ? myOp : 1);
                            if (nextBlk > myBlk) {
                                lightData[idx] = (myCell & 0xF0) | nextBlk;
                                _markLightDirty(outDirtyChunks, myWx, y, myWz);
                                if (blkTail < INC_RING_MASK) {
                                    _incRemX[blkTail] = myWx;
                                    _incRemY[blkTail] = y;
                                    _incRemZ[blkTail] = myWz;
                                    blkTail++;
                                }
                            }
                        }
                    } else if (nv && myBlk > nBlk + 1) {
                        const nOp = blockLightOpacity[getRawBlockId(nv[nIdx])];
                        if (nOp < 15) {
                            const nextBlk = myBlk - (nOp > 1 ? nOp : 1);
                            if (nextBlk > nBlk) {
                                nm[nIdx] = (nCell & 0xF0) | nextBlk;
                                _markLightDirty(outDirtyChunks, nWx, y, nWz);
                                if (blkTail < INC_RING_MASK) {
                                    _incRemX[blkTail] = nWx;
                                    _incRemY[blkTail] = y;
                                    _incRemZ[blkTail] = nWz;
                                    blkTail++;
                                }
                            }
                        }
                    }
                }
            }
        }

        if (skyTail > 0) {
            _runSkyLightAddBFS(0, skyTail, outDirtyChunks);
        }
        if (blkTail > 0) {
            _incAddX.set(_incRemX.subarray(0, blkTail));
            _incAddY.set(_incRemY.subarray(0, blkTail));
            _incAddZ.set(_incRemZ.subarray(0, blkTail));
            _runBlockLightAddBFS(0, blkTail, outDirtyChunks);
        }

        _resetChunkCache();
    }

    function generateChunkLightMap(chunkKey, voxelData) {
        if (!voxelData || voxelData.length < TOTAL_CELLS) {
            console.warn("generateChunkLightMap: voxelData is invalid or too small.");
            return null;
        }

        let lightData = chunkLightCache.get(chunkKey);
        if (!lightData) {
            lightData = new Uint8Array(TOTAL_CELLS);
            chunkLightCache.set(chunkKey, lightData);
        } else {
            lightData.fill(0);
        }

        const queue = _sharedQueue;
        let head = 0, tail = 0;
        const pushLocal = (idx) => {
            if ((tail - head) < LIGHT_RING_MASK) {
                queue[tail & LIGHT_RING_MASK] = idx;
                tail++;
            }
        };

        decodeChunkKey(chunkKey, _localLightCoord);
        const cx = _localLightCoord.cx | 0;
        const cz = _localLightCoord.cz | 0;
        const baseX = cx << 4;
        const baseZ = cz << 4;

        const nMaps = new Array(6);
        const nVoxels = new Array(6);
        const nKeys = new Array(6);
        for (let i = 0; i < 6; i++) {
            if (i === 2 || i === 3) continue;
            const ncx = (cx + LIGHT_DIR_DX[i]) | 0;
            const ncz = (cz + LIGHT_DIR_DZ[i]) | 0;
            const nk = encodeChunkKey(ncx, ncz);
            nKeys[i] = nk;
            nMaps[i] = chunkLightCache.get(nk) || null;
            nVoxels[i] = getLoadedVoxelData(ncx, ncz);
        }

        _resetChunkCache();

        // PHASE 1: 天空光 (SkyLight) ＋ 発光ブロック同時収集 ＋ 256列ハイトマップ記録
        let bSeedCount = 0;

        for (let x = 0; x < 16; x = (x + 1) | 0) {
            const xBase = (x << 12) | 0;
            const xCol = x << 4;
            for (let z = 0; z < 16; z = (z + 1) | 0) {
                const xzBase = (xBase | (z << 8)) | 0;
                let y = 255;
                while (y >= 0 && voxelData[xzBase | y] === 0) y = (y - 1) | 0;
                if (y < 255) {
                    lightData.fill(0xF0, xzBase + y + 1, xzBase + 256);
                }

                let topY = -1;
                for (; y >= 0; y = (y - 1) | 0) {
                    const idx = (xzBase | y) | 0;
                    const raw = voxelData[idx];
                    if (raw === 0) {
                        lightData[idx] = 0xF0;
                        continue;
                    }
                    const type = getRawBlockId(raw);
                    const emit = getBlockLightEmission(type, getRawLocalState(raw));
                    if (emit > 0 && bSeedCount < 4096) {
                        _blockSeedIndices[bSeedCount] = idx;
                        _blockSeedLevels[bSeedCount] = emit;
                        bSeedCount++;
                    }
                    const opacity = blockLightOpacity[type];
                    if (opacity === 0) {
                        lightData[idx] = 0xF0;
                    } else {
                        topY = y;
                        if (opacity < 15) {
                            const atten = 15 - opacity;
                            if (atten > 0) {
                                lightData[idx] = (atten << 4);
                                pushLocal(idx);
                            }
                        }
                        y = (y - 1) | 0;
                        break;
                    }
                }
                _colTopY[xCol | z] = topY;

                for (; y >= 0; y = (y - 1) | 0) {
                    const idx = (xzBase | y) | 0;
                    const raw = voxelData[idx];
                    if (raw !== 0) {
                        const type = getRawBlockId(raw);
                        const emit = getBlockLightEmission(type, getRawLocalState(raw));
                        if (emit > 0 && bSeedCount < 4096) {
                            _blockSeedIndices[bSeedCount] = idx;
                            _blockSeedLevels[bSeedCount] = emit;
                            bSeedCount++;
                        }
                    }
                }
            }
        }

        // 1-A2: ハイトマップ差分による崖面シード抽出（平地・空・地下の90%超を丸ごとスキップ）
        for (let x = 0; x < 16; x = (x + 1) | 0) {
            const xBase = (x << 12) | 0;
            const xCol = x << 4;
            for (let z = 0; z < 16; z = (z + 1) | 0) {
                const myTop = _colTopY[xCol | z];
                let maxNTop = myTop;
                if (x < 15 && _colTopY[(xCol + 16) | z] > maxNTop) maxNTop = _colTopY[(xCol + 16) | z];
                if (x > 0 && _colTopY[(xCol - 16) | z] > maxNTop) maxNTop = _colTopY[(xCol - 16) | z];
                if (z < 15 && _colTopY[xCol | (z + 1)] > maxNTop) maxNTop = _colTopY[xCol | (z + 1)];
                if (z > 0 && _colTopY[xCol | (z - 1)] > maxNTop) maxNTop = _colTopY[xCol | (z - 1)];

                if (maxNTop <= myTop) continue;

                const xzBase = (xBase | (z << 8)) | 0;
                for (let y = myTop + 1; y <= maxNTop; y = (y + 1) | 0) {
                    const idx = (xzBase | y) | 0;
                    if (
                        (x < 15 && lightData[idx + CS_CH] < 0xE0 && blockLightOpacity[getRawBlockId(voxelData[idx + CS_CH])] < 15) ||
                        (x > 0 && lightData[idx - CS_CH] < 0xE0 && blockLightOpacity[getRawBlockId(voxelData[idx - CS_CH])] < 15) ||
                        (z < 15 && lightData[idx + CH] < 0xE0 && blockLightOpacity[getRawBlockId(voxelData[idx + CH])] < 15) ||
                        (z > 0 && lightData[idx - CH] < 0xE0 && blockLightOpacity[getRawBlockId(voxelData[idx - CH])] < 15)
                    ) {
                        pushLocal(idx);
                    }
                }
            }
        }

        let crossSkyTail = 0;
        for (let i = 0; i < 6; i = (i + 1) | 0) {
            const nm = nMaps[i];
            const nv = nVoxels[i];
            if (!nm) continue;

            for (let s = 0; s < 16; s = (s + 1) | 0) {
                let x = 0, z = 0, nLx = 0, nLz = 0;
                if (i === 0) { x = 15; z = s; nLx = 0; nLz = s; }
                else if (i === 1) { x = 0; z = s; nLx = 15; nLz = s; }
                else if (i === 4) { x = s; z = 15; nLx = s; nLz = 0; }
                else if (i === 5) { x = s; z = 0; nLx = s; nLz = 15; }

                const myCol = (z << 8) | (x << 12);
                const nCol = (nLz << 8) | (nLx << 12);
                const nWx = baseX + x + LIGHT_DIR_DX[i];
                const nWz = baseZ + z + LIGHT_DIR_DZ[i];

                for (let y = 0; y < 256; y = (y + 1) | 0) {
                    const idx = myCol | y;
                    const nIdx = nCol | y;
                    const nSky = (nm[nIdx] >> 4) & 15;
                    const mySky = (lightData[idx] >> 4) & 15;

                    if (nSky > mySky + 1) {
                        const myOp = getBlockLightOpacity(getRawBlockId(voxelData[idx]));
                        if (myOp < 15) {
                            const nextSky = nSky - (myOp > 1 ? myOp : 1);
                            if (nextSky > mySky) {
                                lightData[idx] = (nextSky << 4) | (lightData[idx] & 15);
                                pushLocal(idx);
                            }
                        }
                    } else if (nv && mySky > nSky + 1) {
                        const nOp = getBlockLightOpacity(getRawBlockId(nv[nIdx]));
                        if (nOp < 15) {
                            const nextSky = mySky - (nOp > 1 ? nOp : 1);
                            if (nextSky > nSky) {
                                nm[nIdx] = (nextSky << 4) | (nm[nIdx] & 15);
                                if (crossSkyTail < INC_RING_MASK) {
                                    _incAddX[crossSkyTail] = nWx;
                                    _incAddY[crossSkyTail] = y;
                                    _incAddZ[crossSkyTail] = nWz;
                                    crossSkyTail++;
                                }
                                pendingChunkUpdates.add(nKeys[i]);
                            }
                        }
                    }
                }
            }
        }

        while (head < tail) {
            const idx = queue[head & LIGHT_RING_MASK] | 0;
            head++;
            const skyLight = (lightData[idx] >> 4) & 15;
            if (skyLight <= 1) continue;

            const y = idx & 255;
            const z = (idx >> 8) & 15;
            const x = idx >> 12;

            for (let i = 0; i < 6; i = (i + 1) | 0) {
                if ((i === 2 && y === 255) || (i === 3 && y === 0)) continue;

                const isBorder = (i === 0 && x === 15) || (i === 1 && x === 0) || (i === 4 && z === 15) || (i === 5 && z === 0);
                if (isBorder) {
                    const nm = nMaps[i];
                    const nv = nVoxels[i];
                    if (nm && nv) {
                        const nx = (i === 0) ? 0 : (i === 1) ? 15 : x;
                        const nz = (i === 4) ? 0 : (i === 5) ? 15 : z;
                        const nIdx = (y | (nz << 8) | (nx << 12)) | 0;
                        const nOp = getBlockLightOpacity(getRawBlockId(nv[nIdx]));
                        if (nOp < 15) {
                            const nextSky = skyLight - (nOp > 1 ? nOp : 1);
                            if (nextSky > ((nm[nIdx] >> 4) & 15)) {
                                nm[nIdx] = (nextSky << 4) | (nm[nIdx] & 15);
                                if (crossSkyTail < INC_RING_MASK) {
                                    _incAddX[crossSkyTail] = baseX + x + LIGHT_DIR_DX[i];
                                    _incAddY[crossSkyTail] = y;
                                    _incAddZ[crossSkyTail] = baseZ + z + LIGHT_DIR_DZ[i];
                                    crossSkyTail++;
                                }
                                pendingChunkUpdates.add(nKeys[i]);
                            }
                        }
                    }
                    continue;
                }

                const nIdx = (idx + MOVE_OFFSETS[i]) | 0;
                const nOp = getBlockLightOpacity(getRawBlockId(voxelData[nIdx]));
                if (nOp < 15) {
                    const nextSky = (i === 3 && skyLight === 15) ? (15 - nOp) : (skyLight - (nOp > 1 ? nOp : 1));
                    if (nextSky > ((lightData[nIdx] >> 4) & 15)) {
                        lightData[nIdx] = (nextSky << 4) | (lightData[nIdx] & 15);
                        pushLocal(nIdx);
                    }
                }
            }
        }

        if (crossSkyTail > 0) {
            _runSkyLightAddBFS(0, crossSkyTail, pendingChunkUpdates);
        }

        // PHASE 2: ブロック光 (BlockLight)
        head = 0;
        tail = 0;

        for (let i = 0; i < bSeedCount; i = (i + 1) | 0) {
            const idx = _blockSeedIndices[i];
            const lvl = _blockSeedLevels[i];
            lightData[idx] = (lightData[idx] & 0xF0) | lvl;
            pushLocal(idx);
        }

        let crossBlkTail = 0;
        for (let i = 0; i < 6; i = (i + 1) | 0) {
            const nm = nMaps[i];
            if (!nm) continue;

            for (let s = 0; s < 16; s = (s + 1) | 0) {
                let x = 0, z = 0, nLx = 0, nLz = 0;
                if (i === 0) { x = 15; z = s; nLx = 0; nLz = s; }
                else if (i === 1) { x = 0; z = s; nLx = 15; nLz = s; }
                else if (i === 4) { x = s; z = 15; nLx = s; nLz = 0; }
                else if (i === 5) { x = s; z = 0; nLx = s; nLz = 15; }

                const myCol = (z << 8) | (x << 12);
                const nCol = (nLz << 8) | (nLx << 12);

                for (let y = 0; y < 256; y = (y + 1) | 0) {
                    const nBlk = nm[nCol | y] & 15;
                    if (nBlk <= 1) continue;

                    const idx = myCol | y;
                    const myOp = getBlockLightOpacity(getRawBlockId(voxelData[idx]));
                    if (myOp >= 15) continue;

                    const nextBlk = nBlk - (myOp > 1 ? myOp : 1);
                    if (nextBlk > (lightData[idx] & 15)) {
                        lightData[idx] = (lightData[idx] & 0xF0) | nextBlk;
                        pushLocal(idx);
                    }
                }
            }
        }

        while (head < tail) {
            const idx = queue[head & LIGHT_RING_MASK] | 0;
            head++;
            const blockLight = lightData[idx] & 15;
            if (blockLight <= 1) continue;

            const y = idx & 255;
            const z = (idx >> 8) & 15;
            const x = idx >> 12;

            for (let i = 0; i < 6; i = (i + 1) | 0) {
                if ((i === 2 && y === 255) || (i === 3 && y === 0)) continue;

                const isBorder = (i === 0 && x === 15) || (i === 1 && x === 0) || (i === 4 && z === 15) || (i === 5 && z === 0);
                if (isBorder) {
                    const nm = nMaps[i];
                    const nv = nVoxels[i];
                    if (nm && nv) {
                        const nx = (i === 0) ? 0 : (i === 1) ? 15 : x;
                        const nz = (i === 4) ? 0 : (i === 5) ? 15 : z;
                        const nIdx = (y | (nz << 8) | (nx << 12)) | 0;
                        const nOp = getBlockLightOpacity(getRawBlockId(nv[nIdx]));
                        if (nOp < 15) {
                            const nextBlk = blockLight - (nOp > 1 ? nOp : 1);
                            if (nextBlk > (nm[nIdx] & 15)) {
                                nm[nIdx] = (nm[nIdx] & 0xF0) | nextBlk;
                                if (crossBlkTail < INC_RING_MASK) {
                                    _incAddX[crossBlkTail] = baseX + x + LIGHT_DIR_DX[i];
                                    _incAddY[crossBlkTail] = y;
                                    _incAddZ[crossBlkTail] = baseZ + z + LIGHT_DIR_DZ[i];
                                    crossBlkTail++;
                                }
                                pendingChunkUpdates.add(nKeys[i]);
                            }
                        }
                    }
                    continue;
                }

                const nIdx = (idx + MOVE_OFFSETS[i]) | 0;
                const nOp = getBlockLightOpacity(getRawBlockId(voxelData[nIdx]));
                if (nOp < 15) {
                    const nextBlk = blockLight - (nOp > 1 ? nOp : 1);
                    if (nextBlk > (lightData[nIdx] & 15)) {
                        lightData[nIdx] = (lightData[nIdx] & 0xF0) | nextBlk;
                        pushLocal(nIdx);
                    }
                }
            }
        }

        if (crossBlkTail > 0) {
            _runBlockLightAddBFS(0, crossBlkTail, pendingChunkUpdates);
        }

        _resetChunkCache();
        return lightData;
    }

    return {
        chunkLightCache,
        getBlockLightOpacity,
        getBlockLightEmission,
        getWorldLightCell,
        updateLightAtBlockChange,
        syncBorderLightFromNeighbors,
        generateChunkLightMap,
        clear() {
            _resetChunkCache();
            chunkLightCache.clear();
        }
    };
}