"use strict";
import {
    getBlockStateProp,
    setBlockStateProp,
    getRawBlockId,
    getRawLocalState,
    packRawBlock
} from '../blockstate.js';

/* ======================================================
   【ネザーポータル＆エンドポータル判定・開閉エンジン】(world/portal_system.js)
   - Java Edition 1.10 BlockPortal.Size 準拠（内寸 2x3〜21x21・角抜き可）
   - エンドポータル 3x3（12個の内向きフレーム・全アイ装着）自動起動／解除
   - ポータル／黒曜石破壊時の隣接ポータル連鎖消去
   ====================================================== */

const MIN_PORTAL_WIDTH = 2;
const MAX_PORTAL_WIDTH = 21;
const MIN_PORTAL_HEIGHT = 3;
const MAX_PORTAL_HEIGHT = 21;

function isPortalFillable(raw, blockTypes) {
    if (raw < 0) return false;
    if (raw === 0) return true;
    const id = getRawBlockId(raw);
    return (
        id === blockTypes.SKY ||
        (blockTypes.FIRE && id === blockTypes.FIRE) ||
        (blockTypes.NETHER_PORTAL && id === blockTypes.NETHER_PORTAL)
    );
}

/**
 * 指定座標と軸からネザーポータルの有効な黒曜石枠を計測する
 */
function findNetherPortalFrame(startX, startY, startZ, axis, getRaw, blockTypes) {
    const obsidianId = blockTypes.OBSIDIAN;
    if (!obsidianId) return null;

    const dx = axis === "x" ? 1 : 0;
    const dz = axis === "z" ? 1 : 0;
    const isObs = (x, y, z) => {
        const r = getRaw(x, y, z);
        return r > 0 && getRawBlockId(r) === obsidianId;
    };

    if (!isPortalFillable(getRaw(startX, startY, startZ), blockTypes)) return null;

    // 1. 下端（底の黒曜石の 1 マス上）まで降りる
    let bottomY = startY;
    let downSteps = 0;
    while (bottomY > 0 && downSteps < MAX_PORTAL_HEIGHT && isPortalFillable(getRaw(startX, bottomY - 1, startZ), blockTypes)) {
        bottomY--;
        downSteps++;
    }
    if (bottomY <= 0 || !isObs(startX, bottomY - 1, startZ)) return null;

    // 2. 負方向 (-dx, -dz) の壁際まで移動
    let edgeX = startX;
    let edgeZ = startZ;
    let leftSteps = 0;
    while (leftSteps < MAX_PORTAL_WIDTH && isPortalFillable(getRaw(edgeX - dx, bottomY, edgeZ - dz), blockTypes)) {
        edgeX -= dx;
        edgeZ -= dz;
        leftSteps++;
    }
    if (!isObs(edgeX - dx, bottomY, edgeZ - dz)) return null;

    // 3. 正方向 (+dx, +dz) へ幅を計測（底がすべて黒曜石であること）
    let width = 0;
    while (width <= MAX_PORTAL_WIDTH) {
        const cx = edgeX + dx * width;
        const cz = edgeZ + dz * width;
        const raw = getRaw(cx, bottomY, cz);
        if (raw > 0 && getRawBlockId(raw) === obsidianId) break;
        if (!isPortalFillable(raw, blockTypes) || !isObs(cx, bottomY - 1, cz)) return null;
        width++;
    }
    if (width < MIN_PORTAL_WIDTH || width > MAX_PORTAL_WIDTH) return null;

    // 4. 上方向へ高さを計測（左右壁＋天井がすべて黒曜石であること）
    let height = 0;
    let foundCeiling = false;
    while (height <= MAX_PORTAL_HEIGHT) {
        const y = bottomY + height;
        if (y >= 255) return null;

        let allFillable = true;
        let allObsidian = true;
        for (let w = 0; w < width; w++) {
            const raw = getRaw(edgeX + dx * w, y, edgeZ + dz * w);
            if (!isPortalFillable(raw, blockTypes)) allFillable = false;
            if (!(raw > 0 && getRawBlockId(raw) === obsidianId)) allObsidian = false;
        }

        if (allObsidian) {
            foundCeiling = true;
            break;
        }
        if (!allFillable) return null;
        if (!isObs(edgeX - dx, y, edgeZ - dz) || !isObs(edgeX + dx * width, y, edgeZ + dz * width)) {
            return null;
        }
        height++;
    }

    if (!foundCeiling || height < MIN_PORTAL_HEIGHT || height > MAX_PORTAL_HEIGHT) return null;
    return { edgeX, edgeZ, bottomY, dx, dz, width, height, axis };
}

/**
 * 火打石着火位置からネザーポータルを起動する
 */
export function tryLightNetherPortal(wx, wy, wz, getRaw, setBlock, blockTypes) {
    const portalId = blockTypes.NETHER_PORTAL;
    if (!portalId || !blockTypes.OBSIDIAN) return false;

    const frame =
        findNetherPortalFrame(wx, wy, wz, "x", getRaw, blockTypes) ||
        findNetherPortalFrame(wx, wy, wz, "z", getRaw, blockTypes);
    if (!frame) return false;

    const meta = setBlockStateProp(portalId, 0, "axis", frame.axis);
    const packed = packRawBlock(portalId, meta);
    for (let h = 0; h < frame.height; h++) {
        const y = frame.bottomY + h;
        for (let w = 0; w < frame.width; w++) {
            setBlock(frame.edgeX + frame.dx * w, y, frame.edgeZ + frame.dz * w, packed, {
                notifyNC: false,
                notifyPP: true,
                notifyRedstone: false,
                notifyFluid: false
            });
        }
    }
    return true;
}

/**
 * 同一軸で連結しているネザーポータルを上限付き BFS で一括消去する
 */
export function clearConnectedNetherPortal(startX, startY, startZ, axis, getRaw, setBlock, blockTypes, includeStart = false) {
    const portalId = blockTypes.NETHER_PORTAL;
    if (!portalId) return;

    const dx = axis === "x" ? 1 : 0;
    const dz = axis === "z" ? 1 : 0;
    const queue = [startX, startY, startZ];
    const visited = new Set([`${startX},${startY},${startZ}`]);
    const MAX_CLEAR = 512;
    let cleared = 0;

    if (includeStart) {
        const r0 = getRaw(startX, startY, startZ);
        if (r0 > 0 && getRawBlockId(r0) === portalId) {
            setBlock(startX, startY, startZ, blockTypes.SKY, {
                notifyNC: false, notifyPP: true, notifyRedstone: false, notifyFluid: false
            });
            cleared++;
        }
    }

    const dirs = [
        [dx, 0, dz], [-dx, 0, -dz], [0, 1, 0], [0, -1, 0]
    ];

    let head = 0;
    while (head < queue.length && cleared < MAX_CLEAR) {
        const cx = queue[head++];
        const cy = queue[head++];
        const cz = queue[head++];

        for (let i = 0; i < 4; i++) {
            const nx = cx + dirs[i][0];
            const ny = cy + dirs[i][1];
            const nz = cz + dirs[i][2];
            if (ny < 0 || ny >= 256) continue;
            const k = `${nx},${ny},${nz}`;
            if (visited.has(k)) continue;
            visited.add(k);

            const nRaw = getRaw(nx, ny, nz);
            if (nRaw <= 0 || getRawBlockId(nRaw) !== portalId) continue;
            const nAxis = getBlockStateProp(portalId, getRawLocalState(nRaw), "axis");
            if (nAxis !== axis) continue;

            setBlock(nx, ny, nz, blockTypes.SKY, {
                notifyNC: false, notifyPP: true, notifyRedstone: false, notifyFluid: false
            });
            cleared++;
            queue.push(nx, ny, nz);
        }
    }
}

/**
 * 黒曜石が破壊されたとき、隣接ネザーポータルの枠が壊れていれば連結ごと消去する
 */
export function breakInvalidAdjacentNetherPortals(wx, wy, wz, getRaw, setBlock, blockTypes) {
    const portalId = blockTypes.NETHER_PORTAL;
    if (!portalId) return;

    const dirs = [
        [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]
    ];
    for (let i = 0; i < 6; i++) {
        const nx = wx + dirs[i][0];
        const ny = wy + dirs[i][1];
        const nz = wz + dirs[i][2];
        const nRaw = getRaw(nx, ny, nz);
        if (nRaw <= 0 || getRawBlockId(nRaw) !== portalId) continue;
        const axis = getBlockStateProp(portalId, getRawLocalState(nRaw), "axis");
        if (!findNetherPortalFrame(nx, ny, nz, axis, getRaw, blockTypes)) {
            clearConnectedNetherPortal(nx, ny, nz, axis, getRaw, setBlock, blockTypes, true);
        }
    }
}

/**
 * エンドポータルフレーム 12 個が内向きかつ全アイ装着か検証し、3x3 エンドポータルを開閉する
 */
export function activateOrClearEndPortal(fx, fy, fz, frameId, nextEye, getRaw, setBlock, blockTypes) {
    const endPortalId = blockTypes.END_PORTAL;
    if (!endPortalId) return;

    const candidates = [];
    for (let off = -1; off <= 1; off++) {
        candidates.push([fx + off, fz + 2]); // 北辺クリック
        candidates.push([fx + off, fz - 2]); // 南辺クリック
        candidates.push([fx + 2, fz + off]); // 西辺クリック
        candidates.push([fx - 2, fz + off]); // 東辺クリック
    }

    const checkFrame = (x, z, expectedFacing) => {
        if (x === fx && z === fz) {
            if (!nextEye) return false;
            const selfRaw = getRaw(x, fy, z);
            if (selfRaw <= 0 || getRawBlockId(selfRaw) !== frameId) return false;
            return getBlockStateProp(frameId, getRawLocalState(selfRaw), "facing") === expectedFacing;
        }
        const raw = getRaw(x, fy, z);
        if (raw <= 0 || getRawBlockId(raw) !== frameId) return false;
        const m = getRawLocalState(raw);
        return !!getBlockStateProp(frameId, m, "eye") &&
            getBlockStateProp(frameId, m, "facing") === expectedFacing;
    };

    for (let i = 0; i < candidates.length; i++) {
        const cx = candidates[i][0];
        const cz = candidates[i][1];

        if (!nextEye) {
            // アイを取り外した場合は隣接する 3x3 内のエンドポータルを消去
            const hasCenterPortal = (() => {
                const r = getRaw(cx, fy, cz);
                return r > 0 && getRawBlockId(r) === endPortalId;
            })();
            if (hasCenterPortal) {
                for (let dx = -1; dx <= 1; dx++) {
                    for (let dz = -1; dz <= 1; dz++) {
                        const r = getRaw(cx + dx, fy, cz + dz);
                        if (r > 0 && getRawBlockId(r) === endPortalId) {
                            setBlock(cx + dx, fy, cz + dz, blockTypes.SKY, {
                                notifyNC: false, notifyPP: true, notifyRedstone: false, notifyFluid: false
                            });
                        }
                    }
                }
            }
            continue;
        }

        let valid = true;
        for (let off = -1; off <= 1; off++) {
            if (!checkFrame(cx + off, cz - 2, "south")) { valid = false; break; }
            if (!checkFrame(cx + off, cz + 2, "north")) { valid = false; break; }
            if (!checkFrame(cx - 2, cz + off, "east")) { valid = false; break; }
            if (!checkFrame(cx + 2, cz + off, "west")) { valid = false; break; }
        }
        if (!valid) continue;

        for (let dx = -1; dx <= 1; dx++) {
            for (let dz = -1; dz <= 1; dz++) {
                setBlock(cx + dx, fy, cz + dz, endPortalId, {
                    notifyNC: false, notifyPP: true, notifyRedstone: false, notifyFluid: false
                });
            }
        }
        return;
    }
}

/**
 * 読み込み済み・保存済みチャンク群から指定座標付近の既存ネザーポータルを探索する
 */
export function findExistingNetherPortal(cx, cz, modifiedChunks, blockTypes, radius = 64) {
    const portalId = blockTypes.NETHER_PORTAL;
    if (!portalId || !modifiedChunks) return null;

    let best = null;
    let bestDistSq = Infinity;
    const minChunkX = (cx - radius) >> 4;
    const maxChunkX = (cx + radius) >> 4;
    const minChunkZ = (cz - radius) >> 4;
    const maxChunkZ = (cz + radius) >> 4;

    for (const [k, data] of modifiedChunks.entries()) {
        const chX = k >> 16;
        const chZ = (k << 16) >> 16;
        if (chX < minChunkX || chX > maxChunkX || chZ < minChunkZ || chZ > maxChunkZ) continue;
        const baseX = chX << 4;
        const baseZ = chZ << 4;

        for (let lx = 0; lx < 16; lx++) {
            const wx = baseX + lx;
            if (Math.abs(wx - cx) > radius) continue;
            const xOff = lx << 12;
            for (let lz = 0; lz < 16; lz++) {
                const wz = baseZ + lz;
                if (Math.abs(wz - cz) > radius) continue;
                const col = xOff | (lz << 8);
                for (let y = 2; y < 250; y++) {
                    const raw = data[col | y];
                    if (raw === 0 || getRawBlockId(raw) !== portalId) continue;
                    const dx = wx - cx;
                    const dz = wz - cz;
                    const d2 = dx * dx + dz * dz;
                    if (d2 < bestDistSq) {
                        bestDistSq = d2;
                        best = { x: wx, y, z: wz };
                    }
                    break;
                }
            }
        }
    }
    return best;
}

/**
 * 移動先に既存ポータルが無い場合の 4x5 黒曜石帰還ポータル＋安全足場を生成する
 */
export function buildNetherReturnPortal(bx, baseY, bz, chunkSaveManager, blockTypes, chunkHeight = 256) {
    const obsidian = blockTypes.OBSIDIAN;
    const portalId = blockTypes.NETHER_PORTAL;
    if (!obsidian || !portalId || !chunkSaveManager) return;

    const portalRaw = packRawBlock(portalId, setBlockStateProp(portalId, 0, "axis", "x"));
    const write = (wx, wy, wz, raw) => {
        if (wy < 1 || wy >= chunkHeight - 1) return;
        chunkSaveManager.setBlock(wx >> 4, wz >> 4, wx & 15, wy, wz & 15, raw);
    };

    for (let dx = -1; dx <= 2; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
            write(bx + dx, baseY - 1, bz + dz, obsidian);
            for (let dy = 0; dy <= 2; dy++) {
                write(bx + dx, baseY + dy, bz + dz, blockTypes.SKY);
            }
        }
    }

    for (let dx = -1; dx <= 2; dx++) {
        write(bx + dx, baseY - 1, bz, obsidian);
        write(bx + dx, baseY + 3, bz, obsidian);
    }
    for (let dy = 0; dy <= 2; dy++) {
        write(bx - 1, baseY + dy, bz, obsidian);
        write(bx + 2, baseY + dy, bz, obsidian);
        write(bx, baseY + dy, bz, portalRaw);
        write(bx + 1, baseY + dy, bz, portalRaw);
    }
}