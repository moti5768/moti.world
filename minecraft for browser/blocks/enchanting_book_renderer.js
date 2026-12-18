"use strict";
import * as THREE from '../build/three.module.js';

/* ======================================================
   【エンチャントテーブル 3D浮遊本レンダラー】(blocks/enchanting_book_renderer.js)
   - Minecraft Java Edition 1.10 ModelBook / TileEntityEnchantmentTableRenderer 準拠
   - 64x32 enchanting_table_book.png の正規ピクセルUVマッピング（表紙・背表紙・ページ束・めくりページ）
   - 台上面(y+0.75)より上で浮遊上下・プレイヤー追尾回転・自動開閉・ページめくり
   ====================================================== */

const _bookCullSphere = new THREE.Sphere();
const _lightRgbTmp = { r: 1.0, g: 1.0, b: 1.0 };
const S = 1.0 / 16.0;
const DEG2RAD = Math.PI / 180.0;

/**
 * Three.js BoxGeometry の 6面 (+X, -X, +Y, -Y, +Z, -Z) へピクセル単位の UV を割り当てる
 * faceRects: [[px0, py0, px1, py1], ...] (画像左上原点・px0>px1 で左右反転可)
 */
function setBoxFaceUVs(geo, faceRects, texW = 64, texH = 32) {
    const uvAttr = geo.attributes.uv;
    const epsU = 0.0004;
    const epsV = 0.0008;
    for (let f = 0; f < 6; f++) {
        const rect = faceRects[f];
        const [px0, py0, px1, py1] = rect;
        const flipX = px0 > px1;
        const u0 = (px0 / texW) + (flipX ? -epsU : epsU);
        const u1 = (px1 / texW) + (flipX ? epsU : -epsU);
        const vTop = 1.0 - (py0 / texH) - epsV;
        const vBot = 1.0 - (py1 / texH) + epsV;
        const base = f * 4;
        uvAttr.setXY(base + 0, u0, vTop);
        uvAttr.setXY(base + 1, u1, vTop);
        uvAttr.setXY(base + 2, u0, vBot);
        uvAttr.setXY(base + 3, u1, vBot);
    }
    uvAttr.needsUpdate = true;
}

/**
 * Java Edition ModelBox 標準展開 (u, v, w, h, d) を Three.js BoxGeometry へ適用
 */
function applyMinecraftBoxUV(geo, u, v, w, h, d, texW = 64, texH = 32) {
    setBoxFaceUVs(geo, [
        [u + d + w, v + d, u + d + w + d, v + d + h],               // 0: +X
        [u, v + d, u + d, v + d + h],                               // 1: -X
        [u + d, v, u + d + w, v + d],                               // 2: +Y
        [u + d + w, v, u + d + w + w, v + d],                       // 3: -Y
        [u + d, v + d, u + d + w, v + d + h],                       // 4: +Z
        [u + d + w + d, v + d, u + d + w + d + w, v + d + h]        // 5: -Z
    ], texW, texH);
}

/**
 * テクスチャ未配置時用の 64x32 Java Edition 1.10 正規レイアウトフォールバック画像
 */
function createFallbackBookTexture() {
    const c = document.createElement("canvas");
    c.width = 64;
    c.height = 32;
    const ctx = c.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, 64, 32);

    const drawCover = (ox, oy) => {
        ctx.fillStyle = "#7a1c1c";
        ctx.fillRect(ox, oy, 6, 10);
        ctx.fillStyle = "#d9a938";
        ctx.fillRect(ox, oy, 6, 1);
        ctx.fillRect(ox, oy + 9, 6, 1);
        ctx.fillRect(ox, oy, 1, 10);
        ctx.fillRect(ox + 5, oy, 1, 10);
    };
    // 右表紙 表(0,0)・裏(6,0) / 左表紙 表(16,0)・裏(22,0)
    drawCover(0, 0);
    ctx.fillStyle = "#5c1414";
    ctx.fillRect(6, 0, 6, 10);
    drawCover(16, 0);
    ctx.fillStyle = "#5c1414";
    ctx.fillRect(22, 0, 6, 10);

    // 背表紙 (12,0) 2x10
    ctx.fillStyle = "#4d1111";
    ctx.fillRect(12, 0, 2, 10);
    ctx.fillStyle = "#e0b341";
    ctx.fillRect(12, 1, 2, 1);
    ctx.fillRect(12, 8, 2, 1);

    // 右・左ページ束 (0..24, 10..19) & めくりページ (24..34, 10..18)
    ctx.fillStyle = "#e8dcb8";
    ctx.fillRect(0, 10, 34, 9);
    ctx.fillStyle = "#c9ba8e";
    ctx.fillRect(0, 10, 24, 1);
    ctx.fillRect(0, 11, 1, 8);
    ctx.fillRect(6, 11, 1, 8);
    ctx.fillRect(12, 11, 1, 8);
    ctx.fillRect(18, 11, 1, 8);
    ctx.fillStyle = "#6e5c44";
    for (const px of [2, 8, 14, 20, 25, 30]) {
        ctx.fillRect(px, 12, 3, 1);
        ctx.fillRect(px, 14, 3, 1);
        ctx.fillRect(px, 16, 2, 1);
    }

    const tex = new THREE.CanvasTexture(c);
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return tex;
}

export function createEnchantingBookRenderer(deps) {
    const {
        scene,
        isChunkLoaded,
        isSectionVisible = null,
        getEnchantingTables,
        getWorldLightCell = null,
        getSkyLightFactor = () => 1.0,
        getLightColorAt = null
    } = deps;

    const bookEntries = new Map();
    const sharedMatsToUpdate = new Set();

    // --- 共有ジオメトリ（Java Edition 1.10 ModelBook の 64x32 UV を厳密再現） ---
    const coverRightGeo = new THREE.BoxGeometry(6 * S, 10 * S, 0.25 * S);
    setBoxFaceUVs(coverRightGeo, [
        [0, 0, 1, 10],   // +X
        [5, 0, 6, 10],   // -X
        [0, 0, 6, 1],    // +Y
        [0, 9, 6, 10],   // -Y
        [0, 0, 6, 10],   // +Z (外側表紙)
        [6, 0, 12, 10]   // -Z (内側表紙)
    ], 64, 32);

    const coverLeftGeo = new THREE.BoxGeometry(6 * S, 10 * S, 0.25 * S);
    setBoxFaceUVs(coverLeftGeo, [
        [16, 0, 17, 10], // +X
        [21, 0, 22, 10], // -X
        [16, 0, 22, 1],  // +Y
        [16, 9, 22, 10], // -Y
        [22, 0, 28, 10], // +Z (内側表紙)
        [16, 0, 22, 10]  // -Z (外側表紙)
    ], 64, 32);

    const spineGeo = new THREE.BoxGeometry(0.3 * S, 10 * S, 2 * S);
    setBoxFaceUVs(spineGeo, [
        [12, 0, 14, 10], // +X (背表紙外側)
        [12, 0, 14, 10], // -X (背表紙内側)
        [12, 0, 14, 1],  // +Y
        [12, 9, 14, 10], // -Y
        [12, 0, 13, 10], // +Z
        [13, 0, 14, 10]  // -Z
    ], 64, 32);

    const pagesRightGeo = new THREE.BoxGeometry(5 * S, 8 * S, 1 * S);
    applyMinecraftBoxUV(pagesRightGeo, 0, 10, 5, 8, 1, 64, 32);

    const pagesLeftGeo = new THREE.BoxGeometry(5 * S, 8 * S, 1 * S);
    applyMinecraftBoxUV(pagesLeftGeo, 12, 10, 5, 8, 1, 64, 32);

    const flipPageGeo = new THREE.BoxGeometry(5 * S, 8 * S, 0.08 * S);
    setBoxFaceUVs(flipPageGeo, [
        [24, 10, 25, 18], // +X
        [28, 10, 29, 18], // -X
        [24, 10, 29, 11], // +Y
        [24, 17, 29, 18], // -Y
        [24, 10, 29, 18], // +Z (めくりページ表)
        [29, 10, 34, 18]  // -Z (めくりページ裏)
    ], 64, 32);

    let sharedBookTex = createFallbackBookTexture();
    const loader = new THREE.TextureLoader();
    const texPaths = [
        "textures/entity/enchanting_table_book.png",
        "textures/entity/enchanting_table_book_shadow.png"
    ];
    const tryLoadTex = (idx) => {
        if (idx >= texPaths.length) return;
        loader.load(
            texPaths[idx],
            (tex) => {
                tex.magFilter = THREE.NearestFilter;
                tex.minFilter = THREE.NearestFilter;
                tex.generateMipmaps = false;
                tex.needsUpdate = true;
                sharedBookTex = tex;
                for (const m of sharedMatsToUpdate) {
                    m.map = tex;
                    m.needsUpdate = true;
                }
            },
            undefined,
            () => tryLoadTex(idx + 1)
        );
    };
    tryLoadTex(0);

    function createBookInstance(wx, wy, wz) {
        const root = new THREE.Group();
        root.position.set(wx + 0.5, wy + 1.06, wz + 0.5);

        // ローカル -X (見開き面) が真上かつ手前(+18°)へ傾く Java Edition 準拠の読書姿勢
        const bookTilt = new THREE.Group();
        bookTilt.rotation.z = -72 * DEG2RAD;
        root.add(bookTilt);

        const bookMat = new THREE.MeshBasicMaterial({
            map: sharedBookTex,
            color: 0xffffff
        });
        sharedMatsToUpdate.add(bookMat);

        // 背表紙 (X=0, Z=[-1S..+1S])
        const spine = new THREE.Mesh(spineGeo, bookMat);
        bookTilt.add(spine);

        // 右表紙 (ピボット z=+1S, 内側=-Z が開くと上を向く)
        const coverR = new THREE.Group();
        coverR.position.set(0, 0, 1 * S);
        const coverRMesh = new THREE.Mesh(coverRightGeo, bookMat);
        coverRMesh.position.set(-3 * S, 0, 0);
        coverR.add(coverRMesh);
        bookTilt.add(coverR);

        // 右ページ束 (右表紙の内側にぴったり沿う)
        const pagesR = new THREE.Group();
        const pagesRMesh = new THREE.Mesh(pagesRightGeo, bookMat);
        pagesRMesh.position.set(-2.5 * S, 0, 0.5 * S);
        pagesR.add(pagesRMesh);
        bookTilt.add(pagesR);

        // 左表紙 (ピボット z=-1S, 内側=+Z が開くと上を向く)
        const coverL = new THREE.Group();
        coverL.position.set(0, 0, -1 * S);
        const coverLMesh = new THREE.Mesh(coverLeftGeo, bookMat);
        coverLMesh.position.set(-3 * S, 0, 0);
        coverL.add(coverLMesh);
        bookTilt.add(coverL);

        // 左ページ束 (左表紙の内側にぴったり沿う)
        const pagesL = new THREE.Group();
        const pagesLMesh = new THREE.Mesh(pagesLeftGeo, bookMat);
        pagesLMesh.position.set(-2.5 * S, 0, -0.5 * S);
        pagesL.add(pagesLMesh);
        bookTilt.add(pagesL);

        // めくりページ 2 枚
        const flipR = new THREE.Group();
        const flipRMesh = new THREE.Mesh(flipPageGeo, bookMat);
        flipRMesh.position.set(-2.5 * S, 0, 0);
        flipR.add(flipRMesh);
        bookTilt.add(flipR);

        const flipL = new THREE.Group();
        const flipLMesh = new THREE.Mesh(flipPageGeo, bookMat);
        flipLMesh.position.set(-2.5 * S, 0, 0);
        flipL.add(flipLMesh);
        bookTilt.add(flipL);

        scene.add(root);
        return {
            root,
            bookTilt,
            coverR,
            coverL,
            pagesR,
            pagesL,
            flipR,
            flipL,
            bookMat,
            lastLightCell: -2,
            lastSkyQ: -1
        };
    }

    function disposeEntry(rec) {
        if (!rec) return;
        if (rec.root && rec.root.parent) rec.root.parent.remove(rec.root);
        if (rec.bookMat) {
            sharedMatsToUpdate.delete(rec.bookMat);
            rec.bookMat.dispose();
        }
    }

    function updateRenderInterpolation(alpha, camera = null, sharedFrustum = null) {
        if (typeof getEnchantingTables !== "function") return;
        const tables = getEnchantingTables();
        if (!tables || tables.size === 0) {
            if (bookEntries.size > 0) clear();
            return;
        }

        const t = alpha < 0 ? 0 : (alpha > 1 ? 1 : alpha);
        const refPos = camera && camera.position ? camera.position : null;
        const maxDistSq = 36.0 * 36.0;
        const skyQ = (getSkyLightFactor() * 255.0 + 0.5) | 0;
        const activeKeys = new Set();

        for (const be of tables) {
            const cx = be.x >> 4;
            const cz = be.z >> 4;
            if (!isChunkLoaded(cx, cz)) continue;
            activeKeys.add(be.key);

            const wx = be.x + 0.5;
            const wy = be.y + 1.06;
            const wz = be.z + 0.5;

            let rec = bookEntries.get(be.key);
            if (!rec) {
                rec = createBookInstance(be.x, be.y, be.z);
                bookEntries.set(be.key, rec);
            }

            if (refPos) {
                const dx = wx - refPos.x;
                const dy = wy - refPos.y;
                const dz = wz - refPos.z;
                if ((dx * dx + dy * dy + dz * dz) > maxDistSq) {
                    rec.root.visible = false;
                    continue;
                }
            }
            if (sharedFrustum) {
                _bookCullSphere.center.set(wx, wy, wz);
                _bookCullSphere.radius = 0.85;
                if (!sharedFrustum.intersectsSphere(_bookCullSphere)) {
                    rec.root.visible = false;
                    continue;
                }
            }
            if (isSectionVisible && !isSectionVisible(wx, be.y, be.y + 1.8, wz)) {
                rec.root.visible = false;
                continue;
            }

            rec.root.visible = true;
            const d = be.data;
            const tickVal = (d.tickCount || 0) + t;

            // 台上面(be.y + 0.75)より十分高い位置で優雅に上下浮遊（めり込み防止）
            rec.root.position.set(wx, wy + Math.sin(tickVal * 0.1) * 0.045, wz);

            // プレイヤー方向へ見開き正面(-X)を向ける最短回転補間
            let rotDiff = (d.rot || 0) - (d.rotPrev || 0);
            while (rotDiff >= Math.PI) rotDiff -= Math.PI * 2;
            while (rotDiff < -Math.PI) rotDiff += Math.PI * 2;
            const rot = (d.rotPrev || 0) + rotDiff * t;
            rec.root.rotation.y = Math.PI - rot;

            // 本の開閉＆ページめくり角度 (Java 1.10 ModelBook 準拠)
            const open = (d.openPrev || 0) + ((d.open || 0) - (d.openPrev || 0)) * t;
            const flip = (d.pageFlipPrev || 0) + ((d.pageFlip || 0) - (d.pageFlipPrev || 0)) * t;
            const frac = (v) => v - Math.floor(v);
            const f1 = Math.max(0.0, Math.min(1.0, frac(flip + 0.25) * 1.6 - 0.3));
            const f2 = Math.max(0.0, Math.min(1.0, frac(flip + 0.75) * 1.6 - 0.3));

            const coverAngle = (Math.sin(tickVal * 0.02) * 0.1 + 1.2) * open;
            rec.coverR.rotation.y = coverAngle;
            rec.coverL.rotation.y = -coverAngle;
            rec.pagesR.rotation.y = coverAngle;
            rec.pagesL.rotation.y = -coverAngle;

            const showFlips = open > 0.08;
            rec.flipR.visible = showFlips;
            rec.flipL.visible = showFlips;
            if (showFlips) {
                rec.flipR.rotation.y = coverAngle - coverAngle * 2.0 * f1;
                rec.flipL.rotation.y = coverAngle - coverAngle * 2.0 * f2;
            }

            // 光量更新（Dirty Check）
            const curCell = (typeof getWorldLightCell === "function") ? getWorldLightCell(be.x, be.y + 1, be.z) : -2;
            if (curCell !== rec.lastLightCell || skyQ !== rec.lastSkyQ) {
                rec.lastLightCell = curCell;
                rec.lastSkyQ = skyQ;
                if (typeof getLightColorAt === "function") {
                    const rgb = getLightColorAt(be.x, be.y + 1, be.z, _lightRgbTmp);
                    const lr = Math.min(1.0, rgb.r / 0.85);
                    const lg = Math.min(1.0, rgb.g / 0.85);
                    const lb = Math.min(1.0, rgb.b / 0.85);
                    rec.bookMat.color.setRGB(lr, lg, lb);
                }
            }
        }

        for (const [k, rec] of bookEntries.entries()) {
            if (!activeKeys.has(k)) {
                disposeEntry(rec);
                bookEntries.delete(k);
            }
        }
    }

    function clear() {
        for (const rec of bookEntries.values()) {
            disposeEntry(rec);
        }
        bookEntries.clear();
    }

    return {
        updateRenderInterpolation,
        clear
    };
}