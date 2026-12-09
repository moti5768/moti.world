"use strict";
import * as THREE from '../build/three.module.js';
import { isTgaPath, decodeTgaToCanvas } from './materials.js';

/* ======================================================
   【2Dアイテム 3D押し出しメッシュ＆テクスチャ共有キャッシュ】(blocks/item_2d_mesh.js)
   - ドロップアイテム / 一人称手持ち / 三人称アバター / モブ手持ち の4系統で完全共有
   - PNG / TGA / 縦長スプライト先頭フレーム切出し / ティント / 2層オーバーレイ対応
   - Java Edition ItemModelGenerator 準拠の 1/16厚 押し出しジオメトリ（面シェーディング付き）
   ====================================================== */

const EXTRUDE_DEPTH = 1.0 / 16.0;
const HALF_DEPTH = EXTRUDE_DEPTH * 0.5;

const _extruded2DCache = new Map();

export const FALLBACK_2D_ITEM_GEO = (() => {
    const g = new THREE.PlaneGeometry(1, 1);
    const col = new Float32Array(g.attributes.position.count * 3);
    col.fill(1.0);
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    return g;
})();

function buildExtruded2DGeometry(drawable) {
    const w = Math.min(32, Math.max(1, (drawable.naturalWidth || drawable.width) | 0));
    const h = Math.min(32, Math.max(1, (drawable.naturalHeight || drawable.height) | 0));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return { geometry: FALLBACK_2D_ITEM_GEO, isGrayscale: false };

    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(drawable, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;

    let opaquePixels = 0;
    let maxChroma = 0;
    const isOpaque = (px, py) => {
        if (px < 0 || px >= w || py < 0 || py >= h) return false;
        return data[((py * w + px) << 2) + 3] >= 128;
    };

    for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 128) continue;
        opaquePixels++;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const diff = Math.max(r, g, b) - Math.min(r, g, b);
        if (diff > maxChroma) maxChroma = diff;
    }
    const isGrayscale = (opaquePixels > 0 && maxChroma <= 12);

    const pos = [];
    const uv = [];
    const col = [];
    const idx = [];
    let vCount = 0;

    function pushQuad(
        x0, y0, z0, u0, v0,
        x1, y1, z1, u1, v1,
        x2, y2, z2, u2, v2,
        x3, y3, z3, u3, v3,
        shade
    ) {
        const base = vCount;
        pos.push(
            x0, y0, z0,
            x1, y1, z1,
            x2, y2, z2,
            x3, y3, z3
        );
        uv.push(
            u0, v0,
            u1, v1,
            u2, v2,
            u3, v3
        );
        for (let k = 0; k < 4; k++) {
            col.push(shade, shade, shade);
        }
        idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
        vCount += 4;
    }

    // 表面 (+Z) と 裏面 (-Z)
    pushQuad(
        -0.5, -0.5, HALF_DEPTH, 0, 0,
        0.5, -0.5, HALF_DEPTH, 1, 0,
        0.5, 0.5, HALF_DEPTH, 1, 1,
        -0.5, 0.5, HALF_DEPTH, 0, 1,
        1.0
    );
    pushQuad(
        0.5, -0.5, -HALF_DEPTH, 1, 0,
        -0.5, -0.5, -HALF_DEPTH, 0, 0,
        -0.5, 0.5, -HALF_DEPTH, 0, 1,
        0.5, 0.5, -HALF_DEPTH, 1, 1,
        0.9
    );

    // 不透明ピクセルの外周エッジに厚み側面を追加
    for (let py = 0; py < h; py++) {
        const y1 = 0.5 - py / h;
        const y0 = 0.5 - (py + 1) / h;
        const vC = 1.0 - (py + 0.5) / h;

        for (let px = 0; px < w; px++) {
            if (!isOpaque(px, py)) continue;

            const x0 = -0.5 + px / w;
            const x1 = -0.5 + (px + 1) / w;
            const uC = (px + 0.5) / w;

            if (!isOpaque(px - 1, py)) {
                pushQuad(x0, y0, -HALF_DEPTH, uC, vC, x0, y0, HALF_DEPTH, uC, vC, x0, y1, HALF_DEPTH, uC, vC, x0, y1, -HALF_DEPTH, uC, vC, 0.78);
            }
            if (!isOpaque(px + 1, py)) {
                pushQuad(x1, y0, HALF_DEPTH, uC, vC, x1, y0, -HALF_DEPTH, uC, vC, x1, y1, -HALF_DEPTH, uC, vC, x1, y1, HALF_DEPTH, uC, vC, 0.78);
            }
            if (!isOpaque(px, py - 1)) {
                pushQuad(x0, y1, HALF_DEPTH, uC, vC, x1, y1, HALF_DEPTH, uC, vC, x1, y1, -HALF_DEPTH, uC, vC, x0, y1, -HALF_DEPTH, uC, vC, 1.0);
            }
            if (!isOpaque(px, py + 1)) {
                pushQuad(x0, y0, -HALF_DEPTH, uC, vC, x1, y0, -HALF_DEPTH, uC, vC, x1, y0, HALF_DEPTH, uC, vC, x0, y0, HALF_DEPTH, uC, vC, 0.58);
            }
        }
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geom.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geom.setAttribute('color', new THREE.BufferAttribute(new Float32Array(col), 3));
    geom.setIndex(idx);
    geom.computeBoundingSphere();

    return { geometry: geom, isGrayscale };
}

function tintDrawableToCanvas(drawable, tintHex) {
    const w = drawable.naturalWidth || drawable.width || 16;
    const rawH = drawable.naturalHeight || drawable.height || 16;
    const h = (rawH > w && (rawH % w) === 0) ? w : rawH;

    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(drawable, 0, 0, w, h, 0, 0, w, h);

    if (typeof tintHex === 'number' && tintHex !== 0xffffff) {
        const tr = (tintHex >> 16) & 255;
        const tg = (tintHex >> 8) & 255;
        const tb = tintHex & 255;
        const imgData = ctx.getImageData(0, 0, w, h);
        const d = imgData.data;
        for (let p = 0; p < d.length; p += 4) {
            if (d[p + 3] === 0) continue;
            d[p] = (d[p] * tr) / 255;
            d[p + 1] = (d[p + 1] * tg) / 255;
            d[p + 2] = (d[p + 2] * tb) / 255;
        }
        ctx.putImageData(imgData, 0, 0);
    }
    return c;
}

function loadDrawableByPath(url, onLoad, onError) {
    if (isTgaPath(url)) {
        fetch(url)
            .then((res) => {
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                return res.arrayBuffer();
            })
            .then((buf) => onLoad(decodeTgaToCanvas(buf)))
            .catch(onError);
        return;
    }
    const img = new Image();
    img.onload = () => onLoad(img);
    img.onerror = onError;
    img.src = url;
}

/**
 * 2Dアイテムの 3D 押し出しジオメトリ＆テクスチャを全システム共有キャッシュから取得する
 */
export function loadExtruded2DItem(iconSpec, onReady = null) {
    if (!iconSpec) return null;
    const spec = (typeof iconSpec === 'string')
        ? { texture: iconSpec, color: null, overlay: null, overlayColor: null }
        : iconSpec;
    if (!spec.texture) return null;

    // 呼び出し元の書き方揺れに関わらず同一キーへ正規化してキャッシュ命中率を最大化
    const colorVal = (typeof spec.color === 'number') ? spec.color : null;
    const overlayPath = spec.overlay || null;
    const overlayColorVal = (typeof spec.overlayColor === 'number') ? spec.overlayColor : null;
    const cacheKey = `${spec.texture}|${colorVal ?? ''}|${overlayPath ?? ''}|${overlayColorVal ?? ''}`;

    const cached = _extruded2DCache.get(cacheKey);
    if (cached) {
        if (cached.ready && onReady) onReady(cached);
        else if (!cached.ready && onReady) cached.callbacks.push(onReady);
        return cached;
    }

    const entry = {
        ready: false,
        failed: false,
        texture: null,
        geometry: FALLBACK_2D_ITEM_GEO,
        isGrayscale: false,
        callbacks: onReady ? [onReady] : []
    };
    _extruded2DCache.set(cacheKey, entry);

    const notify = () => {
        entry.ready = true;
        const cbs = entry.callbacks;
        entry.callbacks = [];
        for (let i = 0; i < cbs.length; i++) cbs[i](entry);
    };

    const finalize = (srcDrawable, isComposite) => {
        const tex = new THREE.Texture(srcDrawable);
        tex.magFilter = THREE.NearestFilter;
        tex.minFilter = THREE.NearestFilter;
        tex.generateMipmaps = false;
        tex.wrapS = THREE.ClampToEdgeWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.needsUpdate = true;

        const built = buildExtruded2DGeometry(srcDrawable);
        entry.texture = tex;
        entry.geometry = built.geometry;
        entry.isGrayscale = isComposite ? false : built.isGrayscale;
        notify();
    };

    const fail = () => {
        entry.failed = true;
        notify();
    };

    loadDrawableByPath(
        spec.texture,
        (drawable) => {
            const needsTintOrOverlay = (colorVal !== null) || !!overlayPath;
            if (!needsTintOrOverlay) {
                const w = drawable.naturalWidth || drawable.width || 0;
                const h = drawable.naturalHeight || drawable.height || 0;
                const src = (w > 0 && h > w && (h % w) === 0)
                    ? tintDrawableToCanvas(drawable, 0xffffff)
                    : drawable;
                finalize(src, false);
                return;
            }

            const baseCanvas = tintDrawableToCanvas(drawable, colorVal !== null ? colorVal : 0xffffff);
            if (!overlayPath) {
                finalize(baseCanvas, true);
                return;
            }

            loadDrawableByPath(
                overlayPath,
                (ovDrawable) => {
                    const ovCanvas = tintDrawableToCanvas(ovDrawable, overlayColorVal !== null ? overlayColorVal : 0xffffff);
                    const bCtx = baseCanvas.getContext('2d');
                    bCtx.imageSmoothingEnabled = false;
                    bCtx.drawImage(ovCanvas, 0, 0, baseCanvas.width, baseCanvas.height);
                    finalize(baseCanvas, true);
                },
                () => finalize(baseCanvas, true)
            );
        },
        fail
    );

    return entry;
}