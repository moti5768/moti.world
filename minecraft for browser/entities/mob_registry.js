"use strict";
import * as THREE from '../build/three.module.js';

/* ======================================================
   【モブ定義レジストリ＆Java Edition準拠3Dモデル生成】(entities/mob_registry.js)
   - Minecraft Java Edition EntityType / ModelPart 準拠
   - 関節ピボット階層 + Box UV自動展開 (64x32 / 64x64 自動判別)
   - テクスチャ未配置時は単色フォールバック、ロード完了時に自動切替
   ====================================================== */

export const MOB_TYPES = Object.freeze({
    PIG: "minecraft:pig",
    SHEEP: "minecraft:sheep",
    COW: "minecraft:cow",
    CHICKEN: "minecraft:chicken",
    ZOMBIE: "minecraft:zombie",
    CREEPER: "minecraft:creeper",
    SKELETON: "minecraft:skeleton",
    SPIDER: "minecraft:spider"
});

// Minecraft Java Edition DyeColor.java 準拠 16色パレット (0..15)
export const SHEEP_COLORS = Object.freeze([
    Object.freeze({ id: 0, name: "white", woolKey: "WHITE_WOOL", dyeKey: "WHITE_DYE", hex: 0xF9FFFE }),
    Object.freeze({ id: 1, name: "orange", woolKey: "ORANGE_WOOL", dyeKey: "ORANGE_DYE", hex: 0xF9801D }),
    Object.freeze({ id: 2, name: "magenta", woolKey: "MAGENTA_WOOL", dyeKey: "MAGENTA_DYE", hex: 0xC74EBD }),
    Object.freeze({ id: 3, name: "light_blue", woolKey: "LIGHT_BLUE_WOOL", dyeKey: "LIGHT_BLUE_DYE", hex: 0x3AB3DA }),
    Object.freeze({ id: 4, name: "yellow", woolKey: "YELLOW_WOOL", dyeKey: "YELLOW_DYE", hex: 0xFED83D }),
    Object.freeze({ id: 5, name: "lime", woolKey: "LIME_WOOL", dyeKey: "LIME_DYE", hex: 0x80C71F }),
    Object.freeze({ id: 6, name: "pink", woolKey: "PINK_WOOL", dyeKey: "PINK_DYE", hex: 0xF38BAA }),
    Object.freeze({ id: 7, name: "gray", woolKey: "GRAY_WOOL", dyeKey: "GRAY_DYE", hex: 0x474F52 }),
    Object.freeze({ id: 8, name: "light_gray", woolKey: "LIGHT_GRAY_WOOL", dyeKey: "LIGHT_GRAY_DYE", hex: 0x9D9D97 }),
    Object.freeze({ id: 9, name: "cyan", woolKey: "CYAN_WOOL", dyeKey: "CYAN_DYE", hex: 0x169C9C }),
    Object.freeze({ id: 10, name: "purple", woolKey: "PURPLE_WOOL", dyeKey: "PURPLE_DYE", hex: 0x8932B8 }),
    Object.freeze({ id: 11, name: "blue", woolKey: "BLUE_WOOL", dyeKey: "BLUE_DYE", hex: 0x3C44AA }),
    Object.freeze({ id: 12, name: "brown", woolKey: "BROWN_WOOL", dyeKey: "BROWN_DYE", hex: 0x835432 }),
    Object.freeze({ id: 13, name: "green", woolKey: "GREEN_WOOL", dyeKey: "GREEN_DYE", hex: 0x5E7C16 }),
    Object.freeze({ id: 14, name: "red", woolKey: "RED_WOOL", dyeKey: "RED_DYE", hex: 0xB02E26 }),
    Object.freeze({ id: 15, name: "black", woolKey: "BLACK_WOOL", dyeKey: "BLACK_DYE", hex: 0x1D1D21 })
]);

const _mobDefinitions = new Map();
const _textureLoader = new THREE.TextureLoader();
const _entityTextureCache = new Map(); // path -> { texture, state: "loading"|"loaded"|"error", width, height, waiters }

/**
 * Minecraft Java Edition ModelPart.Cube 準拠の Box UV ジオメトリ生成
 * - サイズ (pw, ph, pd) と UV原点 (u, v) はピクセル単位 (16px = 1ブロック)
 * - ジオメトリは (offsetX, offsetY, offsetZ) で関節ピボット基準にオフセット済み
 */
function createMinecraftPartGeometry(part, texW, texH) {
    const pw = part.pxSize[0];
    const ph = part.pxSize[1];
    const pd = part.pxSize[2];
    const inflate = part.inflate ?? 0;

    const w = (pw + inflate * 2) / 16;
    const h = (ph + inflate * 2) / 16;
    const d = (pd + inflate * 2) / 16;

    const geom = new THREE.BoxGeometry(w, h, d);
    applyMinecraftBoxUVs(geom, pw, ph, pd, part.uv[0], part.uv[1], texW, texH, part.mirror === true);

    if (part.offset) {
        geom.translate(part.offset[0] / 16, part.offset[1] / 16, part.offset[2] / 16);
    }
    return geom;
}

/**
 * Three.js BoxGeometry 6面順序 [+X, -X, +Y, -Y, +Z, -Z] へ
 * Minecraft 展開図 (+Z正面基準) の UV を厳密マッピング
 */
function applyMinecraftBoxUVs(geom, w, h, d, u, v, texW, texH, mirror = false, vertOffset = 0) {
    const uvAttr = geom.attributes.uv;

    // 各面 [px0, py0, px1, py1] (左上原点、Y下向き)
    const faceRects = [
        [u + d + w, v + d, u + d + w + d, v + d + h], // 0: +X (モブの左側面)
        [u, v + d, u + d, v + d + h], // 1: -X (モブの右側面)
        [u + d, v, u + d + w, v + d], // 2: +Y (上面)
        [u + d + w, v + d, u + d + w + w, v], // 3: -Y (底面: 前後反転)
        [u + d, v + d, u + d + w, v + d + h], // 4: +Z (正面)
        [u + d + w + d, v + d, u + d + w + d + w, v + d + h]  // 5: -Z (背面)
    ];

    if (mirror) {
        const tmp = faceRects[0];
        faceRects[0] = faceRects[1];
        faceRects[1] = tmp;
        for (let f = 0; f < 6; f++) {
            const r = faceRects[f];
            const t = r[0];
            r[0] = r[2];
            r[2] = t;
        }
    }

    // 1/512 ピクセル分だけ内側へ寄せてドット絵の境界滲みを防止
    const epsU = 0.0005;
    const epsV = 0.0005;

    for (let f = 0; f < 6; f++) {
        const [px0, py0, px1, py1] = faceRects[f];
        let u0 = px0 / texW;
        let u1 = px1 / texW;
        let vTop = 1.0 - (py0 / texH);
        let vBot = 1.0 - (py1 / texH);

        if (u1 > u0) { u0 += epsU; u1 -= epsU; } else { u0 -= epsU; u1 += epsU; }
        if (vTop > vBot) { vBot += epsV; vTop -= epsV; } else { vTop += epsV; vBot -= epsV; }

        const baseV = vertOffset + f * 4;
        for (let k = 0; k < 4; k++) {
            // BoxGeometry の標準各面頂点順: 0:(0,1), 1:(1,1), 2:(0,0), 3:(1,0)
            const isRight = (k === 1 || k === 3);
            const isTop = (k === 0 || k === 1);
            uvAttr.setXY(baseV + k, isRight ? u1 : u0, isTop ? vTop : vBot);
        }
    }
    uvAttr.needsUpdate = true;
}

const _mobGeomCache = new Map();

function mergePartBoxGeometries(partsList, texW, texH) {
    if (partsList.length === 1) {
        const p = partsList[0];
        return {
            geom: createMinecraftPartGeometry(p, texW, texH),
            subParts: [{ partDef: p, vertOffset: 0 }]
        };
    }

    const tempGeoms = [];
    const subParts = [];
    let totalVerts = 0;
    let totalIndices = 0;

    for (let i = 0; i < partsList.length; i++) {
        const p = partsList[i];
        const g = createMinecraftPartGeometry(p, texW, texH);
        const vc = g.attributes.position.count;
        const ic = g.index ? g.index.count : vc;
        subParts.push({ partDef: p, vertOffset: totalVerts });
        tempGeoms.push(g);
        totalVerts += vc;
        totalIndices += ic;
    }

    const pos = new Float32Array(totalVerts * 3);
    const norm = new Float32Array(totalVerts * 3);
    const uv = new Float32Array(totalVerts * 2);
    const idx = new Uint16Array(totalIndices);

    let vOff = 0;
    let iOff = 0;
    for (let i = 0; i < tempGeoms.length; i++) {
        const g = tempGeoms[i];
        const vc = g.attributes.position.count;
        pos.set(g.attributes.position.array, vOff * 3);
        norm.set(g.attributes.normal.array, vOff * 3);
        uv.set(g.attributes.uv.array, vOff * 2);

        if (g.index) {
            const srcIdx = g.index.array;
            for (let k = 0; k < srcIdx.length; k++) {
                idx[iOff++] = srcIdx[k] + vOff;
            }
        } else {
            for (let k = 0; k < vc; k++) {
                idx[iOff++] = vOff + k;
            }
        }
        vOff += vc;
        g.dispose();
    }

    const merged = new THREE.BufferGeometry();
    merged.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    merged.setAttribute("normal", new THREE.BufferAttribute(norm, 3));
    merged.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    merged.setIndex(new THREE.BufferAttribute(idx, 1));
    merged.computeBoundingSphere();
    return { geom: merged, subParts };
}

function getOrBuildMobGeometryCache(mobDef) {
    const cacheKey = `${mobDef.id}|${mobDef.texture || ""}|${mobDef.overlayTexture || ""}`;
    const cached = _mobGeomCache.get(cacheKey);
    if (cached) return cached;

    const defaultTexW = mobDef.defaultTexSize ? mobDef.defaultTexSize[0] : 64;
    const defaultTexH = mobDef.defaultTexSize ? mobDef.defaultTexSize[1] : 32;
    const grouped = new Map();
    const rootOrder = [];

    for (let i = 0; i < mobDef.parts.length; i++) {
        const p = mobDef.parts[i];
        const groupRole = p.parent || p.role;
        if (!p.parent) rootOrder.push(p);

        const isOverlay = p.overlay === true;
        const isEmissive = p.emissive === true;
        const useCutout = isOverlay || isEmissive || mobDef.cutout === true;
        const alphaTestVal = (p.alphaTest !== undefined) ? p.alphaTest : (useCutout ? 0.5 : 0);
        const doubleSideVal = (useCutout || p.doubleSide === true);
        const bucket = isEmissive
            ? "emissive"
            : (isOverlay ? "overlay" : ((alphaTestVal > 0 || doubleSideVal) ? "base_cutout" : "base_opaque"));

        const slotKey = `${groupRole}|${bucket}|${alphaTestVal}|${doubleSideVal ? 1 : 0}`;
        let entry = grouped.get(slotKey);
        if (!entry) {
            entry = {
                groupRole,
                bucket,
                alphaTest: alphaTestVal,
                doubleSide: doubleSideVal,
                fallbackColor: p.color ?? 0xffffff,
                parts: []
            };
            grouped.set(slotKey, entry);
        }
        entry.parts.push(p);
    }

    const slots = [];
    for (const entry of grouped.values()) {
        const built = mergePartBoxGeometries(entry.parts, defaultTexW, defaultTexH);
        slots.push({
            groupRole: entry.groupRole,
            bucket: entry.bucket,
            alphaTest: entry.alphaTest,
            doubleSide: entry.doubleSide,
            fallbackColor: entry.fallbackColor,
            geom: built.geom,
            subParts: built.subParts
        });
    }

    const record = {
        rootOrder,
        slots,
        baseUvApplied: false,
        overlayUvApplied: false,
        emissiveUvApplied: false
    };
    _mobGeomCache.set(cacheKey, record);
    return record;
}

function decodeTgaToDataTexture(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    if (bytes.length < 18) throw new Error("Invalid TGA header");

    const idLength = bytes[0];
    const colorMapType = bytes[1];
    const imageType = bytes[2];
    const colorMapLen = bytes[5] | (bytes[6] << 8);
    const colorMapDepth = bytes[7];
    const width = bytes[12] | (bytes[13] << 8);
    const height = bytes[14] | (bytes[15] << 8);
    const bpp = bytes[16];
    const descriptor = bytes[17];

    if (width <= 0 || height <= 0) throw new Error("Invalid TGA dimensions");
    if (imageType !== 2 && imageType !== 10 && imageType !== 3 && imageType !== 11) {
        throw new Error(`Unsupported TGA imageType: ${imageType}`);
    }

    const bytesPerPixel = bpp >> 3;
    if (bytesPerPixel !== 1 && bytesPerPixel !== 3 && bytesPerPixel !== 4) {
        throw new Error(`Unsupported TGA bpp: ${bpp}`);
    }

    const colorMapBytes = (colorMapType !== 0) ? colorMapLen * Math.ceil(colorMapDepth / 8) : 0;
    let offset = 18 + idLength + colorMapBytes;

    const totalPixels = width * height;
    const rgba = new Uint8Array(totalPixels * 4);
    const originTop = (descriptor & 0x20) !== 0;
    const originRight = (descriptor & 0x10) !== 0;

    let r = 0, g = 0, b = 0, a = 255;
    const readNext = () => {
        if (bytesPerPixel === 4) {
            b = bytes[offset++];
            g = bytes[offset++];
            r = bytes[offset++];
            a = bytes[offset++];
        } else if (bytesPerPixel === 3) {
            b = bytes[offset++];
            g = bytes[offset++];
            r = bytes[offset++];
            a = 255;
        } else {
            r = g = b = bytes[offset++];
            a = 255;
        }
    };

    const writePixel = (pixelIdx) => {
        const row = (pixelIdx / width) | 0;
        const col = pixelIdx - row * width;
        // WebGL の DataTexture は row=0 が UV v=0.0 (下端) のため、左上原点の TGA は上下反転配置する
        const dstRow = originTop ? (height - 1 - row) : row;
        const dstCol = originRight ? (width - 1 - col) : col;
        const di = (dstRow * width + dstCol) * 4;
        rgba[di] = r;
        rgba[di + 1] = g;
        rgba[di + 2] = b;
        rgba[di + 3] = a;
    };

    const isRle = (imageType === 10 || imageType === 11);
    let pIdx = 0;

    if (!isRle) {
        while (pIdx < totalPixels && offset + bytesPerPixel <= bytes.length) {
            readNext();
            writePixel(pIdx++);
        }
    } else {
        while (pIdx < totalPixels && offset < bytes.length) {
            const header = bytes[offset++];
            const count = (header & 0x7F) + 1;
            if ((header & 0x80) !== 0) {
                readNext();
                for (let k = 0; k < count && pIdx < totalPixels; k++) {
                    writePixel(pIdx++);
                }
            } else {
                for (let k = 0; k < count && pIdx < totalPixels; k++) {
                    readNext();
                    writePixel(pIdx++);
                }
            }
        }
    }

    const tex = new THREE.DataTexture(rgba, width, height, THREE.RGBAFormat);
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.flipY = false;
    tex.needsUpdate = true;
    return { tex, width, height };
}

function loadEntityTexture(path, onLoaded, onError = null) {
    if (!path) return;
    let entry = _entityTextureCache.get(path);
    if (entry) {
        if (entry.state === "loaded") {
            onLoaded(entry.texture, entry.width, entry.height);
        } else if (entry.state === "loading") {
            entry.waiters.push({ onLoaded, onError });
        } else if (entry.state === "error" && onError) {
            onError();
        }
        return;
    }

    entry = {
        texture: null,
        state: "loading",
        width: 64,
        height: 32,
        waiters: [{ onLoaded, onError }]
    };
    _entityTextureCache.set(path, entry);

    if (path.toLowerCase().endsWith(".tga")) {
        fetch(path)
            .then((res) => {
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                return res.arrayBuffer();
            })
            .then((buf) => {
                const { tex, width, height } = decodeTgaToDataTexture(buf);
                entry.texture = tex;
                entry.width = width;
                entry.height = height;
                entry.state = "loaded";

                for (let i = 0; i < entry.waiters.length; i++) {
                    entry.waiters[i].onLoaded(tex, entry.width, entry.height);
                }
                entry.waiters.length = 0;
            })
            .catch(() => {
                entry.state = "error";
                for (let i = 0; i < entry.waiters.length; i++) {
                    if (entry.waiters[i].onError) entry.waiters[i].onError();
                }
                entry.waiters.length = 0;
            });
        return;
    }

    _textureLoader.load(
        path,
        (tex) => {
            tex.magFilter = THREE.NearestFilter;
            tex.minFilter = THREE.NearestFilter;
            tex.generateMipmaps = false;
            tex.wrapS = THREE.ClampToEdgeWrapping;
            tex.wrapT = THREE.ClampToEdgeWrapping;
            tex.needsUpdate = true;

            const img = tex.image;
            entry.texture = tex;
            entry.width = (img && (img.naturalWidth || img.width)) || 64;
            entry.height = (img && (img.naturalHeight || img.height)) || 32;
            entry.state = "loaded";

            for (let i = 0; i < entry.waiters.length; i++) {
                entry.waiters[i].onLoaded(tex, entry.width, entry.height);
            }
            entry.waiters.length = 0;
        },
        undefined,
        () => {
            entry.state = "error";
            for (let i = 0; i < entry.waiters.length; i++) {
                if (entry.waiters[i].onError) entry.waiters[i].onError();
            }
            entry.waiters.length = 0;
        }
    );
}

const _emissiveEyeTexCache = new Map();

function buildEmissiveEyesTexture(cacheKey, img, mode) {
    if (_emissiveEyeTexCache.has(cacheKey)) {
        return _emissiveEyeTexCache.get(cacheKey);
    }

    try {
        const w = (img && (img.naturalWidth || img.width)) || 0;
        const h = (img && (img.naturalHeight || img.height)) || 0;
        if (w <= 0 || h <= 0) return null;

        // 1. TGA 等から生成された THREE.DataTexture (img.data が RGBA 配列) の直接処理
        if (img.data && img.data.length >= w * h * 4) {
            const src = img.data;
            const out = new Uint8Array(w * h * 4);
            let litPixels = 0;

            for (let i = 0; i < out.length; i += 4) {
                const r = src[i], g = src[i + 1], b = src[i + 2], a = src[i + 3];
                if (mode === "extractRed") {
                    // Bedrock TGA (目の alpha=0) と Java 形式 (alpha=255) の両方から赤い目ピクセルを抽出
                    if (r >= 90 && r > g * 1.5 && r > b * 1.5) {
                        out[i] = r;
                        out[i + 1] = g;
                        out[i + 2] = b;
                        out[i + 3] = 255;
                        litPixels++;
                    }
                } else {
                    if (a >= 128 && (r + g + b) >= 18) {
                        out[i] = r;
                        out[i + 1] = g;
                        out[i + 2] = b;
                        out[i + 3] = 255;
                        litPixels++;
                    }
                }
            }

            if (litPixels === 0) {
                _emissiveEyeTexCache.set(cacheKey, null);
                return null;
            }

            const tex = new THREE.DataTexture(out, w, h, THREE.RGBAFormat);
            tex.magFilter = THREE.NearestFilter;
            tex.minFilter = THREE.NearestFilter;
            tex.generateMipmaps = false;
            tex.wrapS = THREE.ClampToEdgeWrapping;
            tex.wrapT = THREE.ClampToEdgeWrapping;
            tex.flipY = false;
            tex.needsUpdate = true;

            const result = { tex, width: w, height: h };
            _emissiveEyeTexCache.set(cacheKey, result);
            return result;
        }

        // 2. 通常の HTMLImageElement / HTMLCanvasElement (PNG 等) の処理
        const isDrawable =
            (typeof HTMLImageElement !== "undefined" && img instanceof HTMLImageElement) ||
            (typeof HTMLCanvasElement !== "undefined" && img instanceof HTMLCanvasElement) ||
            (typeof ImageBitmap !== "undefined" && img instanceof ImageBitmap);
        if (!isDrawable) {
            _emissiveEyeTexCache.set(cacheKey, null);
            return null;
        }

        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) return null;

        ctx.imageSmoothingEnabled = false;
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);

        const imgData = ctx.getImageData(0, 0, w, h);
        const d = imgData.data;
        let litPixels = 0;
        for (let i = 0; i < d.length; i += 4) {
            const r = d[i], g = d[i + 1], b = d[i + 2], a = d[i + 3];
            if (mode === "extractRed") {
                if (r >= 90 && r > g * 1.5 && r > b * 1.5) {
                    d[i + 3] = 255;
                    litPixels++;
                } else {
                    d[i] = 0; d[i + 1] = 0; d[i + 2] = 0; d[i + 3] = 0;
                }
            } else {
                if (a < 128 || (r + g + b) < 18) {
                    d[i] = 0; d[i + 1] = 0; d[i + 2] = 0; d[i + 3] = 0;
                } else {
                    d[i + 3] = 255;
                    litPixels++;
                }
            }
        }
        if (litPixels === 0) {
            _emissiveEyeTexCache.set(cacheKey, null);
            return null;
        }
        ctx.putImageData(imgData, 0, 0);

        const tex = new THREE.CanvasTexture(canvas);
        tex.magFilter = THREE.NearestFilter;
        tex.minFilter = THREE.NearestFilter;
        tex.generateMipmaps = false;
        tex.wrapS = THREE.ClampToEdgeWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.needsUpdate = true;

        const result = { tex, width: w, height: h };
        _emissiveEyeTexCache.set(cacheKey, result);
        return result;
    } catch (err) {
        console.warn("[MobRegistry] Emissive eye texture generation skipped:", err);
        _emissiveEyeTexCache.set(cacheKey, null);
        return null;
    }
}

const _heldItem2DCache = new Map();
const _heldItemFallbackGeo = new THREE.PlaneGeometry(1, 1);

function buildExtrudedHeldItemGeometry(img) {
    const w = Math.min(32, Math.max(1, img.width | 0));
    const h = Math.min(32, Math.max(1, img.height | 0));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return _heldItemFallbackGeo;

    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;

    const isOpaque = (px, py) => {
        if (px < 0 || px >= w || py < 0 || py >= h) return false;
        return data[((py * w + px) << 2) + 3] >= 128;
    };

    const halfD = 1.0 / 32.0;
    const pos = [];
    const uv = [];
    const idx = [];
    let vBase = 0;

    const pushQuad = (ax, ay, az, au, av, bx, by, bz, bu, bv, cx, cy, cz, cu, cv, dx, dy, dz, du, dv) => {
        pos.push(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz);
        uv.push(au, av, bu, bv, cu, cv, du, dv);
        idx.push(vBase, vBase + 1, vBase + 2, vBase, vBase + 2, vBase + 3);
        vBase += 4;
    };

    pushQuad(-0.5, -0.5, halfD, 0, 0, 0.5, -0.5, halfD, 1, 0, 0.5, 0.5, halfD, 1, 1, -0.5, 0.5, halfD, 0, 1);
    pushQuad(0.5, -0.5, -halfD, 1, 0, -0.5, -0.5, -halfD, 0, 0, -0.5, 0.5, -halfD, 0, 1, 0.5, 0.5, -halfD, 1, 1);

    for (let py = 0; py < h; py++) {
        const y1 = 0.5 - py / h;
        const y0 = 0.5 - (py + 1) / h;
        const vC = 1.0 - (py + 0.5) / h;
        for (let px = 0; px < w; px++) {
            if (!isOpaque(px, py)) continue;
            const x0 = -0.5 + px / w;
            const x1 = -0.5 + (px + 1) / w;
            const uC = (px + 0.5) / w;

            if (!isOpaque(px - 1, py)) pushQuad(x0, y0, -halfD, uC, vC, x0, y0, halfD, uC, vC, x0, y1, halfD, uC, vC, x0, y1, -halfD, uC, vC);
            if (!isOpaque(px + 1, py)) pushQuad(x1, y0, halfD, uC, vC, x1, y0, -halfD, uC, vC, x1, y1, -halfD, uC, vC, x1, y1, halfD, uC, vC);
            if (!isOpaque(px, py - 1)) pushQuad(x0, y1, halfD, uC, vC, x1, y1, halfD, uC, vC, x1, y1, -halfD, uC, vC, x0, y1, -halfD, uC, vC);
            if (!isOpaque(px, py + 1)) pushQuad(x0, y0, -halfD, uC, vC, x1, y0, -halfD, uC, vC, x1, y0, halfD, uC, vC, x0, y0, halfD, uC, vC);
        }
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    geom.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
    geom.setIndex(idx);
    geom.computeBoundingSphere();
    return geom;
}

function loadExtrudedHeldItemEntry(path, onReady) {
    if (!path) return null;
    const cached = _heldItem2DCache.get(path);
    if (cached) {
        if (cached.ready && onReady) onReady(cached);
        else if (!cached.ready && onReady) cached.callbacks.push(onReady);
        return cached;
    }

    const entry = {
        ready: false,
        failed: false,
        texture: null,
        geometry: _heldItemFallbackGeo,
        callbacks: onReady ? [onReady] : []
    };
    _heldItem2DCache.set(path, entry);

    const img = new Image();
    img.onload = () => {
        const tex = new THREE.Texture(img);
        tex.magFilter = THREE.NearestFilter;
        tex.minFilter = THREE.NearestFilter;
        tex.generateMipmaps = false;
        tex.wrapS = THREE.ClampToEdgeWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.needsUpdate = true;

        entry.texture = tex;
        entry.geometry = buildExtrudedHeldItemGeometry(img);
        entry.ready = true;
        const cbs = entry.callbacks;
        entry.callbacks = [];
        for (let i = 0; i < cbs.length; i++) cbs[i](entry);
    };
    img.onerror = () => {
        entry.failed = true;
        entry.ready = true;
        const cbs = entry.callbacks;
        entry.callbacks = [];
        for (let i = 0; i < cbs.length; i++) cbs[i](entry);
    };
    img.src = path;
    return entry;
}

export function registerMobType(id, def) {
    if (!id || !def) return null;
    const normalized = Object.freeze({
        id,
        name: def.name || id,
        category: def.category || "creature",  // "creature" | "monster"
        modelType: def.modelType || "quadruped", // "quadruped" | "zombie" | "humanoid"
        width: def.width ?? 0.6,
        height: def.height ?? 1.8,
        maxHealth: def.maxHealth ?? 10.0,
        // Java Edition Attributes.MOVEMENT_SPEED 準拠 (Zombie: 0.23, Pig: 0.25, Sheep: 0.23)
        moveSpeed: def.moveSpeed ?? 0.23,
        jumpSpeed: def.jumpSpeed ?? 0.42,      // LivingEntity#getJumpPower (0.42)
        eyeHeight: def.eyeHeight ?? ((def.height ?? 1.8) * 0.85),
        aiType: def.aiType || "wander",        // "wander" | "chase_player"
        chaseRange: def.chaseRange ?? 16.0,
        lookRange: def.lookRange ?? 6.0,       // LookAtPlayerGoal (動物: 6.0, 敵: 8.0)
        attackDamage: def.attackDamage ?? 0,
        attackRange: def.attackRange ?? 1.6,
        attackCooldown: def.attackCooldown ?? 20,
        burnsInSunlight: def.burnsInSunlight === true,
        fleeOnHurt: def.fleeOnHurt === true,
        slowFall: def.slowFall === true,
        climbsWalls: def.climbsWalls === true,
        neutralInDaylight: def.neutralInDaylight === true,
        rangedRange: def.rangedRange ?? 15.0,
        rangedCooldown: def.rangedCooldown ?? 40,
        explodePower: def.explodePower ?? 0,
        fuseTicks: def.fuseTicks ?? 30,
        canDespawn: def.canDespawn !== undefined ? (def.canDespawn === true) : (def.category === "monster"),
        spawnWeight: def.spawnWeight ?? 0,
        spawnGroupMin: def.spawnGroupMin ?? 1,
        spawnGroupMax: def.spawnGroupMax ?? 1,
        cutout: def.cutout === true,
        texture: def.texture || null,
        overlayTexture: def.overlayTexture || null,
        overlayTint: def.overlayTint ?? 0xffffff,
        emissiveTexture: def.emissiveTexture || null,
        emissiveFallbackTextures: Object.freeze(def.emissiveFallbackTextures || []),
        emissiveExtractRedFallback: def.emissiveExtractRedFallback === true,
        defaultTexSize: def.defaultTexSize || [64, 32],
        heldItem: def.heldItem ? Object.freeze({ ...def.heldItem }) : null,
        breedItems: Object.freeze(def.breedItems || []),
        drops: Object.freeze(def.drops || []),
        parts: Object.freeze(def.parts || [])
    });
    _mobDefinitions.set(id, normalized);
    return normalized;
}

export function getMobDefinition(id) {
    return _mobDefinitions.get(id) || null;
}

export function listMobTypes() {
    return Array.from(_mobDefinitions.keys());
}

// ======================================================
// 標準モブ登録（Java Edition ソースコード準拠のモデル寸法・UV・速度）
// ======================================================

// 1. ブタ (PigModel.java / QuadrupedModel.java - 64x32)
registerMobType(MOB_TYPES.PIG, {
    name: "Pig",
    category: "creature",
    modelType: "quadruped",
    width: 0.9,
    height: 0.9,
    eyeHeight: 0.765,
    maxHealth: 10.0,
    moveSpeed: 0.25,
    jumpSpeed: 0.42,
    aiType: "wander",
    lookRange: 6.0,
    fleeOnHurt: true,
    canDespawn: false,
    spawnWeight: 10,
    spawnGroupMin: 2,
    spawnGroupMax: 4,
    texture: "textures/entity/pig/pig.png",
    defaultTexSize: [64, 32],
    breedItems: ["CARROT", "POTATO", "BEETROOT", "WHEAT"],
    drops: [{ key: "PORKCHOP", cookedKey: "COOKED_PORKCHOP", min: 1, max: 3 }],
    parts: [
        // 頭＋鼻（首関節 pivot: y=12px, z=+6px）
        { role: "head", pivot: [0, 12, 6], offset: [0, 0, 4], pxSize: [8, 8, 8], uv: [0, 0], color: 0xf4b2af },
        { role: "snout", parent: "head", offset: [0, -1.5, 8.5], pxSize: [4, 3, 1], uv: [16, 16], color: 0xe28a86 },
        // 胴体（QuadrupedModel準拠: 10x16x8 を X軸 +90° 回転して横に寝かせる）
        { role: "body", pivot: [0, 13, -2], offset: [0, 2, 3], pxSize: [10, 16, 8], uv: [28, 8], rotX: Math.PI / 2, color: 0xf0a5a2 },
        // 4本脚（股関節 pivot: y=6px、下向きに6px伸びる）
        { role: "legFR", pivot: [-3, 6, 5], offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], color: 0xe39491 },
        { role: "legFL", pivot: [3, 6, 5], offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], color: 0xe39491 },
        { role: "legBR", pivot: [-3, 6, -7], offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], color: 0xe39491 },
        { role: "legBL", pivot: [3, 6, -7], offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], color: 0xe39491 }
    ]
});

// 2. 羊 (SheepModel.java + SheepFurModel.java - 64x64統合版 / 64x32+sheep_fur.png 両対応)
registerMobType(MOB_TYPES.SHEEP, {
    name: "Sheep",
    category: "creature",
    modelType: "quadruped",
    width: 0.9,
    height: 1.3,
    eyeHeight: 1.235,
    maxHealth: 8.0,
    moveSpeed: 0.23,
    jumpSpeed: 0.42,
    aiType: "wander",
    lookRange: 6.0,
    fleeOnHurt: true,
    canDespawn: false,
    spawnWeight: 12,
    spawnGroupMin: 2,
    spawnGroupMax: 4,
    texture: "textures/entity/sheep/sheep.tga",
    overlayTint: 0xffffff,
    defaultTexSize: [64, 64],
    breedItems: ["WHEAT"],
    drops: [{ key: "WHITE_WOOL", min: 1, max: 1 }],
    parts: [
        // 素体 (sheep.png 上半分 y=0..31)
        { role: "head", pivot: [0, 18, 8], offset: [0, 1, 2], pxSize: [6, 6, 8], uv: [0, 0], color: 0xe6d4be },
        { role: "body", pivot: [0, 19, -2], offset: [0, 2, 4], pxSize: [8, 16, 6], uv: [28, 8], rotX: Math.PI / 2, color: 0xf2f2f2 },
        { role: "legFR", pivot: [-3, 12, 5], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0xdcc7ae },
        { role: "legFL", pivot: [3, 12, 5], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0xdcc7ae },
        { role: "legBR", pivot: [-3, 12, -7], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0xdcc7ae },
        { role: "legBL", pivot: [3, 12, -7], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0xdcc7ae },
        // 羊毛コート (64x64 sheep.png 下半分 y=32..63 または 64x32 sheep_fur.png を自動適用)
        { role: "furHead", parent: "head", overlay: true, offset: [0, 1, 1], pxSize: [6, 6, 6], uv: [0, 0], uv64: [0, 32], inflate: 0.6, color: 0xffffff },
        { role: "furBody", parent: "body", overlay: true, offset: [0, 2, 4], pxSize: [8, 16, 6], uv: [28, 8], uv64: [28, 40], inflate: 1.75, color: 0xffffff },
        { role: "furLegFR", parent: "legFR", overlay: true, offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], uv64: [0, 48], inflate: 0.5, color: 0xffffff },
        { role: "furLegFL", parent: "legFL", overlay: true, offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], uv64: [0, 48], inflate: 0.5, color: 0xffffff },
        { role: "furLegBR", parent: "legBR", overlay: true, offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], uv64: [0, 48], inflate: 0.5, color: 0xffffff },
        { role: "furLegBL", parent: "legBL", overlay: true, offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], uv64: [0, 48], inflate: 0.5, color: 0xffffff }
    ]
});

// 3. ゾンビ (ZombieModel.java / HumanoidModel.java - 64x32 / 64x64 自動対応)
registerMobType(MOB_TYPES.ZOMBIE, {
    name: "Zombie",
    category: "monster",
    modelType: "zombie",
    width: 0.6,
    height: 1.95,
    eyeHeight: 1.74,
    maxHealth: 20.0,
    moveSpeed: 0.23,
    jumpSpeed: 0.42,
    aiType: "chase_player",
    chaseRange: 16.0,
    lookRange: 8.0,
    attackDamage: 3.0,
    attackRange: 1.65,
    attackCooldown: 20,
    burnsInSunlight: true,
    canDespawn: true,
    spawnWeight: 100,
    spawnGroupMin: 1,
    spawnGroupMax: 4,
    texture: "textures/entity/zombie/zombie.png",
    defaultTexSize: [64, 64],
    drops: [{ key: "ROTTEN_FLESH", min: 0, max: 2 }],
    parts: [
        { role: "head", pivot: [0, 24, 0], offset: [0, 4, 0], pxSize: [8, 8, 8], uv: [0, 0], color: 0x568249 },
        { role: "body", pivot: [0, 24, 0], offset: [0, -6, 0], pxSize: [8, 12, 4], uv: [16, 16], color: 0x2b8b96 },
        { role: "armR", pivot: [-6, 22, 0], offset: [0, -4, 0], pxSize: [4, 12, 4], uv: [40, 16], color: 0x4f7843 },
        { role: "armL", pivot: [6, 22, 0], offset: [0, -4, 0], pxSize: [4, 12, 4], uv: [40, 16], uv64: [32, 48], mirror32: true, color: 0x4f7843 },
        { role: "legBR", pivot: [-2, 12, 0], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0x3a3f8f },
        { role: "legBL", pivot: [2, 12, 0], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], uv64: [16, 48], mirror32: true, color: 0x3a3f8f }
    ]
});

// 4. 牛 (CowModel.java / QuadrupedModel.java - 64x32)
registerMobType(MOB_TYPES.COW, {
    name: "Cow",
    category: "creature",
    modelType: "quadruped",
    width: 0.9,
    height: 1.4,
    eyeHeight: 1.3,
    maxHealth: 10.0,
    moveSpeed: 0.20,
    jumpSpeed: 0.42,
    aiType: "wander",
    lookRange: 6.0,
    fleeOnHurt: true,
    canDespawn: false,
    spawnWeight: 8,
    spawnGroupMin: 2,
    spawnGroupMax: 4,
    texture: "textures/entity/cow/cow.png",
    defaultTexSize: [64, 32],
    breedItems: ["WHEAT"],
    drops: [
        { key: "BEEF", cookedKey: "COOKED_BEEF", min: 1, max: 3 },
        { key: "LEATHER", min: 0, max: 2 }
    ],
    parts: [
        { role: "head", pivot: [0, 20, 8], offset: [0, 0, 3], pxSize: [8, 8, 6], uv: [0, 0], color: 0x443626 },
        { role: "hornR", parent: "head", offset: [-4.5, 3.5, 3.5], pxSize: [1, 3, 1], uv: [22, 0], color: 0xc2b8a3 },
        { role: "hornL", parent: "head", offset: [4.5, 3.5, 3.5], pxSize: [1, 3, 1], uv: [22, 0], color: 0xc2b8a3 },
        { role: "body", pivot: [0, 19, -2], offset: [0, 2, 2], pxSize: [12, 18, 10], uv: [18, 4], rotX: Math.PI / 2, color: 0x4b3b2a },
        { role: "udder", parent: "body", offset: [0, -3, 7.5], pxSize: [4, 6, 1], uv: [52, 0], color: 0xe6a8a8 },
        { role: "legFR", pivot: [-4, 12, 7], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0x3e3123 },
        { role: "legFL", pivot: [4, 12, 7], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0x3e3123 },
        { role: "legBR", pivot: [-4, 12, -6], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0x3e3123 },
        { role: "legBL", pivot: [4, 12, -6], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0x3e3123 }
    ]
});

// 5. ニワトリ (ChickenModel.java - 64x32、羽ばたき低速落下対応)
registerMobType(MOB_TYPES.CHICKEN, {
    name: "Chicken",
    category: "creature",
    modelType: "chicken",
    width: 0.4,
    height: 0.7,
    eyeHeight: 0.644,
    maxHealth: 4.0,
    moveSpeed: 0.25,
    jumpSpeed: 0.42,
    aiType: "wander",
    lookRange: 6.0,
    fleeOnHurt: true,
    slowFall: true,
    canDespawn: false,
    spawnWeight: 10,
    spawnGroupMin: 2,
    spawnGroupMax: 4,
    texture: "textures/entity/chicken.png",
    defaultTexSize: [64, 32],
    breedItems: ["WHEAT_SEEDS"],
    drops: [
        { key: "RAW_CHICKEN", cookedKey: "COOKED_CHICKEN", min: 1, max: 1 },
        { key: "FEATHER", min: 0, max: 2 }
    ],
    parts: [
        { role: "head", pivot: [0, 9, 4], offset: [0, 3, 0.5], pxSize: [4, 6, 3], uv: [0, 0], color: 0xf4f4f4 },
        { role: "beak", parent: "head", offset: [0, 3, 3], pxSize: [4, 2, 2], uv: [14, 0], color: 0xd9a032 },
        { role: "wattle", parent: "head", offset: [0, 1, 2], pxSize: [2, 2, 2], uv: [14, 4], color: 0xb82828 },
        { role: "body", pivot: [0, 8, 0], offset: [0, 0, 0], pxSize: [6, 8, 6], uv: [0, 9], rotX: Math.PI / 2, color: 0xeeeeee },
        { role: "wingR", pivot: [-3.5, 11, 0], offset: [0, -2, 0], pxSize: [1, 4, 6], uv: [24, 13], color: 0xe6e6e6 },
        { role: "wingL", pivot: [3.5, 11, 0], offset: [0, -2, 0], pxSize: [1, 4, 6], uv: [24, 13], color: 0xe6e6e6 },
        { role: "legBR", pivot: [-1.5, 5, 1], offset: [0, -2.5, 0], pxSize: [3, 5, 3], uv: [26, 0], alphaTest: 0.5, doubleSide: true, color: 0xd9a032 },
        { role: "legBL", pivot: [1.5, 5, 1], offset: [0, -2.5, 0], pxSize: [3, 5, 3], uv: [26, 0], alphaTest: 0.5, doubleSide: true, color: 0xd9a032 }
    ]
});

// 6. クリーパー (CreeperModel.java - 64x32、接近起爆＆膨張爆発)
registerMobType(MOB_TYPES.CREEPER, {
    name: "Creeper",
    category: "monster",
    modelType: "creeper",
    width: 0.6,
    height: 1.7,
    eyeHeight: 1.445,
    maxHealth: 20.0,
    moveSpeed: 0.25,
    jumpSpeed: 0.42,
    aiType: "creeper",
    chaseRange: 16.0,
    lookRange: 8.0,
    explodePower: 3.0,
    fuseTicks: 30,
    burnsInSunlight: false,
    canDespawn: true,
    spawnWeight: 100,
    spawnGroupMin: 1,
    spawnGroupMax: 2,
    texture: "textures/entity/creeper/creeper.png",
    defaultTexSize: [64, 32],
    drops: [{ key: "GUNPOWDER", min: 0, max: 2 }],
    parts: [
        { role: "head", pivot: [0, 18, 0], offset: [0, 4, 0], pxSize: [8, 8, 8], uv: [0, 0], color: 0x4ca64c },
        { role: "body", pivot: [0, 18, 0], offset: [0, -6, 0], pxSize: [8, 12, 4], uv: [16, 16], color: 0x3f963f },
        { role: "legFR", pivot: [-2, 6, 4], offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], color: 0x358235 },
        { role: "legFL", pivot: [2, 6, 4], offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], color: 0x358235 },
        { role: "legBR", pivot: [-2, 6, -4], offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], color: 0x358235 },
        { role: "legBL", pivot: [2, 6, -4], offset: [0, -3, 0], pxSize: [4, 6, 4], uv: [0, 16], color: 0x358235 }
    ]
});

// 7. スケルトン (SkeletonModel.java - 64x32、細身2px手足・弓矢遠距離攻撃・日光炎上)
registerMobType(MOB_TYPES.SKELETON, {
    name: "Skeleton",
    category: "monster",
    modelType: "skeleton",
    width: 0.6,
    height: 1.99,
    eyeHeight: 1.74,
    maxHealth: 20.0,
    moveSpeed: 0.25,
    jumpSpeed: 0.42,
    aiType: "skeleton",
    chaseRange: 16.0,
    rangedRange: 15.0,
    rangedCooldown: 40,
    lookRange: 8.0,
    burnsInSunlight: true,
    canDespawn: true,
    spawnWeight: 100,
    spawnGroupMin: 1,
    spawnGroupMax: 4,
    cutout: true,
    texture: "textures/entity/skeleton/skeleton.png",
    defaultTexSize: [64, 32],
    heldItem: {
        parent: "armR",
        texture: "textures/items/bow_standby.png",
        pullTextures: [
            "textures/items/bow_pulling_0.png",
            "textures/items/bow_pulling_1.png",
            "textures/items/bow_pulling_2.png"
        ],
        pos: [-0.5, -10.5, 1.5],
        scale: 0.85,
        idleRot: [-0.25, Math.PI * 0.5, Math.PI * 0.75], // 待機時: 体の側面に沿って前後横向き＋下向き（プレイヤーへ面を向けない）
        aimRot: [0, Math.PI * 0.5, Math.PI * 0.75]       // 敵対時: 縦構え・正面照準
    },
    drops: [
        { key: "ARROW", min: 0, max: 2 },
        { key: "BONE", min: 0, max: 2 }
    ],
    parts: [
        { role: "head", pivot: [0, 24, 0], offset: [0, 4, 0], pxSize: [8, 8, 8], uv: [0, 0], color: 0xd8d8d8 },
        { role: "body", pivot: [0, 24, 0], offset: [0, -6, 0], pxSize: [8, 12, 4], uv: [16, 16], color: 0xc8c8c8 },
        { role: "armR", pivot: [-5, 22, 0], offset: [0, -5, 0], pxSize: [2, 12, 2], uv: [40, 16], color: 0xc4c4c4 },
        { role: "armL", pivot: [5, 22, 0], offset: [0, -5, 0], pxSize: [2, 12, 2], uv: [40, 16], mirror: true, color: 0xc4c4c4 },
        { role: "legBR", pivot: [-2, 12, 0], offset: [0, -6, 0], pxSize: [2, 12, 2], uv: [0, 16], color: 0xbcbcbc },
        { role: "legBL", pivot: [2, 12, 0], offset: [0, -6, 0], pxSize: [2, 12, 2], uv: [0, 16], mirror: true, color: 0xbcbcbc }
    ]
});

// 8. クモ (SpiderModel.java - 64x32、横長当たり判定・8本脚・壁登り・飛びかかり・昼間中立)
registerMobType(MOB_TYPES.SPIDER, {
    name: "Spider",
    category: "monster",
    modelType: "spider",
    width: 1.4,
    height: 0.9,
    eyeHeight: 0.65,
    maxHealth: 16.0,
    moveSpeed: 0.30,
    jumpSpeed: 0.42,
    aiType: "spider",
    chaseRange: 16.0,
    lookRange: 8.0,
    attackDamage: 2.0,
    attackRange: 1.9,
    attackCooldown: 20,
    climbsWalls: true,
    neutralInDaylight: true,
    burnsInSunlight: false,
    canDespawn: true,
    spawnWeight: 100,
    spawnGroupMin: 1,
    spawnGroupMax: 4,
    texture: "textures/entity/spider/spider.tga",
    emissiveTexture: "textures/entity/spider/spider_eyes.png",
    emissiveFallbackTextures: ["textures/entity/spider_eyes.png"],
    emissiveExtractRedFallback: true,
    defaultTexSize: [64, 32],
    drops: [{ key: "STRING", min: 0, max: 2 }],
    parts: [
        { role: "head", pivot: [0, 9, 3], offset: [0, 0, 4], pxSize: [8, 8, 8], uv: [32, 4], color: 0x342d27 },
        { role: "eyesHead", parent: "head", overlay: true, emissive: true, offset: [0, 0, 4], pxSize: [8, 8, 8], uv: [32, 4], inflate: 0.08, color: 0xff2222 },
        { role: "body", pivot: [0, 9, 0], offset: [0, 0, 0], pxSize: [6, 6, 6], uv: [0, 0], color: 0x2e2823 },
        { role: "body1", parent: "body", offset: [0, 0, -9], pxSize: [10, 8, 12], uv: [0, 12], color: 0x26211d },
        // 8本脚 (SpiderModel.java 準拠: 右脚 -X / 左脚 +X、YXZ 回転順で接地＆ハの字開き)
        { role: "legR0", pivot: [-4, 9, -2], offset: [-7, 0, 0], pxSize: [16, 2, 2], uv: [18, 0], rotOrder: "YXZ", rotY: -Math.PI / 4, rotZ: Math.PI / 4, color: 0x2b2520 },
        { role: "legL0", pivot: [4, 9, -2], offset: [7, 0, 0], pxSize: [16, 2, 2], uv: [18, 0], rotOrder: "YXZ", rotY: Math.PI / 4, rotZ: -Math.PI / 4, color: 0x2b2520 },
        { role: "legR1", pivot: [-4, 9, -1], offset: [-7, 0, 0], pxSize: [16, 2, 2], uv: [18, 0], rotOrder: "YXZ", rotY: -Math.PI / 8, rotZ: 0.581195, color: 0x2b2520 },
        { role: "legL1", pivot: [4, 9, -1], offset: [7, 0, 0], pxSize: [16, 2, 2], uv: [18, 0], rotOrder: "YXZ", rotY: Math.PI / 8, rotZ: -0.581195, color: 0x2b2520 },
        { role: "legR2", pivot: [-4, 9, 0], offset: [-7, 0, 0], pxSize: [16, 2, 2], uv: [18, 0], rotOrder: "YXZ", rotY: Math.PI / 8, rotZ: 0.581195, color: 0x2b2520 },
        { role: "legL2", pivot: [4, 9, 0], offset: [7, 0, 0], pxSize: [16, 2, 2], uv: [18, 0], rotOrder: "YXZ", rotY: -Math.PI / 8, rotZ: -0.581195, color: 0x2b2520 },
        { role: "legR3", pivot: [-4, 9, 1], offset: [-7, 0, 0], pxSize: [16, 2, 2], uv: [18, 0], rotOrder: "YXZ", rotY: Math.PI / 4, rotZ: Math.PI / 4, color: 0x2b2520 },
        { role: "legL3", pivot: [4, 9, 1], offset: [7, 0, 0], pxSize: [16, 2, 2], uv: [18, 0], rotOrder: "YXZ", rotY: -Math.PI / 4, rotZ: -Math.PI / 4, color: 0x2b2520 }
    ]
});

/**
 * モブ1体分の Three.js グループを生成する（関節ピボット・UVテクスチャ・個体別ライティング対応）
 */
export function createMobMesh(mobDef) {
    const root = new THREE.Group();
    const visualPivot = new THREE.Group();
    root.add(visualPivot);

    const geomCache = getOrBuildMobGeometryCache(mobDef);
    const partMaterials = [];
    const baseMaterials = [];
    const overlayMaterials = [];
    const emissiveMaterials = [];
    const baseMeshes = [];
    const overlayMeshes = [];
    const emissiveMeshes = [];
    const partGroups = {};

    // 1. 関節ピボット階層を構築
    for (let i = 0; i < geomCache.rootOrder.length; i++) {
        const p = geomCache.rootOrder[i];
        const container = new THREE.Group();
        if (p.pivot) {
            container.position.set(p.pivot[0] / 16, p.pivot[1] / 16, p.pivot[2] / 16);
        }
        if (p.rotOrder) {
            container.rotation.order = p.rotOrder;
        } else if (p.role === "head") {
            // 水平旋回(Y) -> 上下首振り(X) の順にして斜め視線時の傾きを防止
            container.rotation.order = "YXZ";
        }
        if (p.rotX) container.rotation.x = p.rotX;
        if (p.rotY) container.rotation.y = p.rotY;
        if (p.rotZ) container.rotation.z = p.rotZ;
        visualPivot.add(container);
        partGroups[p.role] = container;
    }

    // 2. モブ 1 体内の同種パーツでマテリアルを共有（1体あたり 1〜2 マテリアルへ集約）
    const matByBucket = new Map();
    const acquireMobMaterial = (slot) => {
        const mKey = `${slot.bucket}|${slot.alphaTest}|${slot.doubleSide ? 1 : 0}`;
        let mat = matByBucket.get(mKey);
        if (mat) return mat;

        const isEmissive = (slot.bucket === "emissive");
        const isOverlay = (slot.bucket === "overlay");
        const baseColor = new THREE.Color(slot.fallbackColor);
        mat = new THREE.MeshBasicMaterial({
            color: baseColor.clone(),
            transparent: false,
            alphaTest: slot.alphaTest,
            side: slot.doubleSide ? THREE.DoubleSide : THREE.FrontSide
        });
        mat.userData.baseColor = baseColor;
        mat.userData.emissive = isEmissive;

        matByBucket.set(mKey, mat);
        partMaterials.push(mat);
        if (isEmissive) emissiveMaterials.push(mat);
        else if (isOverlay) overlayMaterials.push(mat);
        else baseMaterials.push(mat);
        return mat;
    };

    // 3. マージ＆キャッシュ済みの共有ジオメトリを各関節へマウント
    for (let i = 0; i < geomCache.slots.length; i++) {
        const slot = geomCache.slots[i];
        const container = partGroups[slot.groupRole];
        if (!container) continue;

        const mat = acquireMobMaterial(slot);
        const mesh = new THREE.Mesh(slot.geom, mat);
        mesh.userData.sharedGeometry = true;
        mesh.userData.subParts = slot.subParts;
        mesh.userData.role = slot.groupRole;

        if (slot.bucket === "emissive") {
            mesh.visible = false;
            emissiveMeshes.push(mesh);
        } else if (slot.bucket === "overlay") {
            mesh.visible = false;
            overlayMeshes.push(mesh);
        } else {
            baseMeshes.push(mesh);
        }
        container.add(mesh);
    }

    let currentOverlayTintHex = mobDef.overlayTint ?? 0xffffff;
    let overlayHidden = false;
    let overlayReady = false;
    let emissiveApplied = false;
    let emissiveFallbackNeeded = false;
    let loadedBaseTexImg = null;

    const applyOverlayTexture = (tex, texW, texH, useUv64) => {
        if (root.userData.disposed) return;
        overlayReady = true;
        if (!geomCache.overlayUvApplied) {
            geomCache.overlayUvApplied = true;
            for (let i = 0; i < overlayMeshes.length; i++) {
                const m = overlayMeshes[i];
                const subs = m.userData.subParts;
                for (let s = 0; s < subs.length; s++) {
                    const p = subs[s].partDef;
                    const uvOrigin = (useUv64 && p.uv64) ? p.uv64 : p.uv;
                    applyMinecraftBoxUVs(m.geometry, p.pxSize[0], p.pxSize[1], p.pxSize[2], uvOrigin[0], uvOrigin[1], texW, texH, p.mirror === true, subs[s].vertOffset);
                }
            }
        }
        for (let i = 0; i < overlayMeshes.length; i++) {
            overlayMeshes[i].visible = !overlayHidden;
        }
        for (let i = 0; i < overlayMaterials.length; i++) {
            const mat = overlayMaterials[i];
            mat.map = tex;
            mat.userData.baseColor.setHex(currentOverlayTintHex);
            mat.color.setHex(currentOverlayTintHex);
            mat.needsUpdate = true;
        }
    };

    const setSheepAppearance = (colorIdx, sheared) => {
        const entry = SHEEP_COLORS[colorIdx & 15] || SHEEP_COLORS[0];
        currentOverlayTintHex = entry.hex;
        overlayHidden = !!sheared;
        if (!overlayReady) return;
        for (let i = 0; i < overlayMeshes.length; i++) {
            overlayMeshes[i].visible = !overlayHidden;
        }
        for (let i = 0; i < overlayMaterials.length; i++) {
            const mat = overlayMaterials[i];
            mat.userData.baseColor.setHex(currentOverlayTintHex);
            mat.color.setHex(currentOverlayTintHex);
        }
    };

    const applyEmissiveTexture = (tex, texW, texH) => {
        if (root.userData.disposed || emissiveApplied) return;
        emissiveApplied = true;
        if (!geomCache.emissiveUvApplied) {
            geomCache.emissiveUvApplied = true;
            for (let i = 0; i < emissiveMeshes.length; i++) {
                const m = emissiveMeshes[i];
                const subs = m.userData.subParts;
                for (let s = 0; s < subs.length; s++) {
                    const p = subs[s].partDef;
                    applyMinecraftBoxUVs(m.geometry, p.pxSize[0], p.pxSize[1], p.pxSize[2], p.uv[0], p.uv[1], texW, texH, p.mirror === true, subs[s].vertOffset);
                }
            }
        }
        for (let i = 0; i < emissiveMeshes.length; i++) {
            emissiveMeshes[i].visible = true;
        }
        for (let i = 0; i < emissiveMaterials.length; i++) {
            const mat = emissiveMaterials[i];
            mat.map = tex;
            mat.userData.baseColor.setHex(0xffffff);
            mat.color.setHex(0xffffff);
            mat.needsUpdate = true;
        }
    };

    const applyRedEyesFallbackIfReady = () => {
        if (!emissiveFallbackNeeded || emissiveApplied || !loadedBaseTexImg || !mobDef.emissiveExtractRedFallback) return;
        const built = buildEmissiveEyesTexture(`red|${mobDef.texture}`, loadedBaseTexImg, "extractRed");
        if (built) applyEmissiveTexture(built.tex, built.width, built.height);
    };

    if (emissiveMeshes.length > 0) {
        const candidates = [];
        if (mobDef.emissiveTexture) candidates.push(mobDef.emissiveTexture);
        if (mobDef.emissiveFallbackTextures) {
            for (let i = 0; i < mobDef.emissiveFallbackTextures.length; i++) {
                candidates.push(mobDef.emissiveFallbackTextures[i]);
            }
        }
        const tryLoadEmissive = (idx) => {
            if (root.userData.disposed || emissiveApplied) return;
            if (idx >= candidates.length) {
                emissiveFallbackNeeded = true;
                applyRedEyesFallbackIfReady();
                return;
            }
            const path = candidates[idx];
            loadEntityTexture(
                path,
                (eTex) => {
                    if (root.userData.disposed || emissiveApplied) return;
                    if (eTex && eTex.image) {
                        const built = buildEmissiveEyesTexture(`eyes|${path}`, eTex.image, "eyesFile");
                        if (built) {
                            applyEmissiveTexture(built.tex, built.width, built.height);
                            return;
                        }
                    }
                    tryLoadEmissive(idx + 1);
                },
                () => tryLoadEmissive(idx + 1)
            );
        };
        tryLoadEmissive(0);
    }

    // メインテクスチャ適用（64x64統合羊テクスチャの下半分羊毛コート／64x32別ファイル自動判別）
    if (mobDef.texture) {
        loadEntityTexture(mobDef.texture, (tex, texW, texH) => {
            if (root.userData.disposed) return;
            loadedBaseTexImg = tex && tex.image ? tex.image : null;
            const use64 = (texH >= 64);
            if (!geomCache.baseUvApplied) {
                geomCache.baseUvApplied = true;
                for (let i = 0; i < baseMeshes.length; i++) {
                    const m = baseMeshes[i];
                    const subs = m.userData.subParts;
                    for (let s = 0; s < subs.length; s++) {
                        const p = subs[s].partDef;
                        const uvOrigin = (use64 && p.uv64) ? p.uv64 : p.uv;
                        const mirror = (!use64 && p.mirror32 === true) || (p.mirror === true);
                        applyMinecraftBoxUVs(m.geometry, p.pxSize[0], p.pxSize[1], p.pxSize[2], uvOrigin[0], uvOrigin[1], texW, texH, mirror, subs[s].vertOffset);
                    }
                }
            }
            for (let i = 0; i < baseMaterials.length; i++) {
                const mat = baseMaterials[i];
                mat.map = tex;
                mat.userData.baseColor.setHex(0xffffff);
                mat.color.setHex(0xffffff);
                mat.needsUpdate = true;
            }

            if (overlayMeshes.length > 0) {
                const firstOvPart = overlayMeshes[0].userData.subParts[0].partDef;
                if (use64 && firstOvPart.uv64) {
                    applyOverlayTexture(tex, texW, texH, true);
                } else if (mobDef.overlayTexture) {
                    loadEntityTexture(mobDef.overlayTexture, (oTex, oW, oH) => {
                        applyOverlayTexture(oTex, oW, oH, false);
                    });
                }
            }

            applyRedEyesFallbackIfReady();
        });
    } else if (mobDef.overlayTexture && overlayMeshes.length > 0) {
        loadEntityTexture(mobDef.overlayTexture, (oTex, oW, oH) => {
            applyOverlayTexture(oTex, oW, oH, false);
        });
    }

    let heldItemGroup = null;
    let setHeldItemStage = null;

    if (mobDef.heldItem && partGroups[mobDef.heldItem.parent]) {
        const hi = mobDef.heldItem;
        heldItemGroup = new THREE.Group();
        heldItemGroup.rotation.order = "XYZ";
        if (hi.pos) {
            heldItemGroup.position.set(hi.pos[0] / 16, hi.pos[1] / 16, hi.pos[2] / 16);
        }
        const initRot = hi.idleRot || [0, Math.PI * 0.5, Math.PI * 0.75];
        heldItemGroup.rotation.set(initRot[0], initRot[1], initRot[2]);
        heldItemGroup.scale.setScalar(hi.scale ?? 0.85);

        const heldBaseColor = new THREE.Color(0xffffff);
        const heldMat = new THREE.MeshBasicMaterial({
            color: heldBaseColor.clone(),
            alphaTest: 0.5,
            side: THREE.DoubleSide
        });
        heldMat.userData.baseColor = heldBaseColor;
        partMaterials.push(heldMat);

        const heldMesh = new THREE.Mesh(_heldItemFallbackGeo, heldMat);
        heldMesh.visible = false;
        heldMesh.userData.sharedGeometry = true;
        heldItemGroup.add(heldMesh);
        partGroups[hi.parent].add(heldItemGroup);

        let currentHeldPath = "";
        const applyHeldTexture = (path) => {
            if (!path || path === currentHeldPath || root.userData.disposed) return;
            currentHeldPath = path;
            loadExtrudedHeldItemEntry(path, (entry) => {
                if (root.userData.disposed || currentHeldPath !== path) return;
                if (!entry.failed && entry.texture) {
                    heldMesh.geometry = entry.geometry;
                    heldMat.map = entry.texture;
                    heldMat.needsUpdate = true;
                    heldMesh.visible = true;
                }
            });
        };

        applyHeldTexture(hi.texture);
        if (Array.isArray(hi.pullTextures)) {
            for (let i = 0; i < hi.pullTextures.length; i++) {
                loadExtrudedHeldItemEntry(hi.pullTextures[i], null);
            }
        }

        setHeldItemStage = (stage) => {
            let target = hi.texture;
            if (stage >= 0 && Array.isArray(hi.pullTextures) && hi.pullTextures.length > 0) {
                const idx = Math.min(hi.pullTextures.length - 1, stage | 0);
                if (hi.pullTextures[idx]) target = hi.pullTextures[idx];
            }
            applyHeldTexture(target);
        };
    }

    root.userData.disposed = false;
    root.userData.visualPivot = visualPivot;
    root.userData.partGroups = partGroups;
    root.userData.partMaterials = partMaterials;
    root.userData.heldItemGroup = heldItemGroup;
    root.userData.setHeldItemStage = setHeldItemStage;
    root.userData.setSheepAppearance = setSheepAppearance;
    return root;
}

// Minecraft Java Edition PlayerModel.java 準拠 (Classic 4px腕・64x64 / 64x32 自動判別・第2レイヤー対応)
const PLAYER_MODEL_DEF = Object.freeze({
    id: "minecraft:player",
    name: "Player",
    modelType: "humanoid",
    width: 0.6,
    height: 1.8,
    texture: "textures/entity/steve.png",
    defaultTexSize: [64, 64],
    parts: Object.freeze([
        // 基本レイヤー
        { role: "head", pivot: [0, 24, 0], offset: [0, 4, 0], pxSize: [8, 8, 8], uv: [0, 0], color: 0xc89575 },
        { role: "body", pivot: [0, 24, 0], offset: [0, -6, 0], pxSize: [8, 12, 4], uv: [16, 16], color: 0x2899a4 },
        { role: "armR", pivot: [-6, 22, 0], offset: [0, -4, 0], pxSize: [4, 12, 4], uv: [40, 16], color: 0xc89575 },
        { role: "armL", pivot: [6, 22, 0], offset: [0, -4, 0], pxSize: [4, 12, 4], uv: [40, 16], uv64: [32, 48], mirror32: true, color: 0xc89575 },
        { role: "legBR", pivot: [-2, 12, 0], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0x3b3fb0 },
        { role: "legBL", pivot: [2, 12, 0], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], uv64: [16, 48], mirror32: true, color: 0x3b3fb0 },
        // 第2レイヤー（64x64 スキンの帽子・ジャケット・袖・ズボン）
        { role: "hat", parent: "head", overlay: true, offset: [0, 4, 0], pxSize: [8, 8, 8], uv: [32, 0], uv64: [32, 0], inflate: 0.5, color: 0xffffff },
        { role: "jacket", parent: "body", overlay: true, offset: [0, -6, 0], pxSize: [8, 12, 4], uv: [16, 32], uv64: [16, 32], inflate: 0.25, color: 0xffffff },
        { role: "sleeveR", parent: "armR", overlay: true, offset: [0, -4, 0], pxSize: [4, 12, 4], uv: [40, 32], uv64: [40, 32], inflate: 0.25, color: 0xffffff },
        { role: "sleeveL", parent: "armL", overlay: true, offset: [0, -4, 0], pxSize: [4, 12, 4], uv: [48, 48], uv64: [48, 48], inflate: 0.25, color: 0xffffff },
        { role: "pantsR", parent: "legBR", overlay: true, offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 32], uv64: [0, 32], inflate: 0.25, color: 0xffffff },
        { role: "pantsL", parent: "legBL", overlay: true, offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 48], uv64: [0, 48], inflate: 0.25, color: 0xffffff }
    ])
});

const PLAYER_ARMOR_TIERS = Object.freeze({
    LEATHER: {
        tint: 0xA06540,
        fallbackColor: 0xA06540,
        layer1: [
            "textures/models/armor/leather_layer_1.png",
            "textures/models/armor/cloth_1.png",
            "textures/models/armor/leather_1.png",
            "textures/models/armor/leather_1.tga"
        ],
        layer2: [
            "textures/models/armor/leather_layer_2.png",
            "textures/models/armor/cloth_2.png",
            "textures/models/armor/leather_2.png",
            "textures/models/armor/leather_2.tga"
        ]
    },
    IRON: {
        tint: 0xffffff,
        fallbackColor: 0xd0d4d8,
        layer1: [
            "textures/models/armor/iron_layer_1.png",
            "textures/models/armor/iron_1.png"
        ],
        layer2: [
            "textures/models/armor/iron_layer_2.png",
            "textures/models/armor/iron_2.png"
        ]
    },
    GOLDEN: {
        tint: 0xffffff,
        fallbackColor: 0xf2d04e,
        layer1: [
            "textures/models/armor/gold_layer_1.png",
            "textures/models/armor/gold_1.png"
        ],
        layer2: [
            "textures/models/armor/gold_layer_2.png",
            "textures/models/armor/gold_2.png"
        ]
    },
    DIAMOND: {
        tint: 0xffffff,
        fallbackColor: 0x52e5df,
        layer1: [
            "textures/models/armor/diamond_layer_1.png",
            "textures/models/armor/diamond_1.png"
        ],
        layer2: [
            "textures/models/armor/diamond_layer_2.png",
            "textures/models/armor/diamond_2.png"
        ]
    }
});

// Java Edition HumanoidArmorLayer 準拠の防具パーツ定義（テクスチャ用 64x32 UV ＋ 未配置時フォールバック形状）
const PLAYER_ARMOR_SLOT_PARTS = Object.freeze([
    // 0: Helmet (layer 1, inflate 1.0)
    Object.freeze({
        layer: 1,
        textured: Object.freeze([
            { parent: "head", offset: [0, 4, 0], pxSize: [8, 8, 8], uv: [0, 0], inflate: 1.0 }
        ]),
        fallback: Object.freeze([
            { parent: "head", offset: [0, 6.2, 0], pxSize: [8, 4.2, 8], uv: [0, 0], inflate: 0.9 }
        ])
    }),
    // 1: Chestplate (layer 1, inflate 1.0)
    Object.freeze({
        layer: 1,
        textured: Object.freeze([
            { parent: "body", offset: [0, -6, 0], pxSize: [8, 12, 4], uv: [16, 16], inflate: 1.0 },
            { parent: "armR", offset: [0, -4, 0], pxSize: [4, 12, 4], uv: [40, 16], inflate: 1.0 },
            { parent: "armL", offset: [0, -4, 0], pxSize: [4, 12, 4], uv: [40, 16], mirror: true, inflate: 1.0 }
        ]),
        fallback: Object.freeze([
            { parent: "body", offset: [0, -5.5, 0], pxSize: [8, 11, 4], uv: [16, 16], inflate: 0.9 },
            { parent: "armR", offset: [0, -0.8, 0], pxSize: [4, 5.2, 4], uv: [40, 16], inflate: 0.9 },
            { parent: "armL", offset: [0, -0.8, 0], pxSize: [4, 5.2, 4], uv: [40, 16], mirror: true, inflate: 0.9 }
        ])
    }),
    // 2: Leggings (layer 2, inflate 0.5)
    Object.freeze({
        layer: 2,
        textured: Object.freeze([
            { parent: "body", offset: [0, -6, 0], pxSize: [8, 12, 4], uv: [16, 16], inflate: 0.5 },
            { parent: "legBR", offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], inflate: 0.5 },
            { parent: "legBL", offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], mirror: true, inflate: 0.5 }
        ]),
        fallback: Object.freeze([
            { parent: "body", offset: [0, -10.0, 0], pxSize: [8, 4.0, 4], uv: [16, 16], inflate: 0.55 },
            { parent: "legBR", offset: [0, -4.0, 0], pxSize: [4, 8.0, 4], uv: [0, 16], inflate: 0.5 },
            { parent: "legBL", offset: [0, -4.0, 0], pxSize: [4, 8.0, 4], uv: [0, 16], mirror: true, inflate: 0.5 }
        ])
    }),
    // 3: Boots (layer 1, inflate 1.0)
    Object.freeze({
        layer: 1,
        textured: Object.freeze([
            { parent: "legBR", offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], inflate: 1.0 },
            { parent: "legBL", offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], mirror: true, inflate: 1.0 }
        ]),
        fallback: Object.freeze([
            { parent: "legBR", offset: [0, -9.5, 0], pxSize: [4, 5.0, 4], uv: [0, 16], inflate: 0.9 },
            { parent: "legBL", offset: [0, -9.5, 0], pxSize: [4, 5.0, 4], uv: [0, 16], mirror: true, inflate: 0.9 }
        ])
    })
]);

const _armorTexCache = new Map();

function loadArmorLayerTexture(tierKey, layerNum, onResult) {
    const cacheKey = `${tierKey}|${layerNum}`;
    const existing = _armorTexCache.get(cacheKey);
    if (existing) {
        if (existing.state === "loaded" || existing.state === "none") {
            onResult(existing.texture, existing.width, existing.height);
        } else {
            existing.waiters.push(onResult);
        }
        return;
    }

    const spec = PLAYER_ARMOR_TIERS[tierKey];
    const paths = spec ? (layerNum === 2 ? spec.layer2 : spec.layer1) : [];
    const entry = { state: "loading", texture: null, width: 64, height: 32, waiters: [onResult] };
    _armorTexCache.set(cacheKey, entry);

    const finish = (tex, w, h) => {
        entry.state = tex ? "loaded" : "none";
        entry.texture = tex || null;
        entry.width = w || 64;
        entry.height = h || 32;
        const cbs = entry.waiters;
        entry.waiters = [];
        for (let i = 0; i < cbs.length; i++) cbs[i](entry.texture, entry.width, entry.height);
    };

    const tryNext = (idx) => {
        if (idx >= paths.length) {
            finish(null, 64, 32);
            return;
        }
        loadEntityTexture(
            paths[idx],
            (tex, w, h) => finish(tex, w, h),
            () => tryNext(idx + 1)
        );
    };
    tryNext(0);
}

function resolveArmorTierFromKey(itemKey) {
    if (!itemKey || typeof itemKey !== "string") return null;
    const upper = itemKey.toUpperCase();
    if (upper.startsWith("LEATHER_")) return "LEATHER";
    if (upper.startsWith("IRON_")) return "IRON";
    if (upper.startsWith("GOLDEN_") || upper.startsWith("GOLD_")) return "GOLDEN";
    if (upper.startsWith("DIAMOND_")) return "DIAMOND";
    return null;
}

const _playerHeld2DCache = new Map();

function decodeTgaBufferToCanvas2D(arrayBuffer) {
    const { tex, width, height } = decodeTgaToDataTexture(arrayBuffer);
    const src = tex.image && tex.image.data ? tex.image.data : null;
    tex.dispose();
    if (!src) throw new Error("Empty TGA data");

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    const out = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
        const srcRow = (height - 1 - y) * width * 4;
        const dstRow = y * width * 4;
        out.set(src.subarray(srcRow, srcRow + width * 4), dstRow);
    }
    if (ctx) ctx.putImageData(new ImageData(out, width, height), 0, 0);
    return canvas;
}

function tintDrawableForHeld2D(drawable, tintHex) {
    const w = drawable.naturalWidth || drawable.width || 16;
    const rawH = drawable.naturalHeight || drawable.height || 16;
    const h = (rawH > w && (rawH % w) === 0) ? w : rawH;
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(drawable, 0, 0, w, h, 0, 0, w, h);

    if (typeof tintHex === "number" && tintHex !== 0xffffff) {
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
            d[p + 3] = 255;
        }
        ctx.putImageData(imgData, 0, 0);
    }
    return c;
}

function loadDrawable2D(path) {
    if (typeof path === "string" && path.toLowerCase().endsWith(".tga")) {
        return fetch(path)
            .then((res) => {
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                return res.arrayBuffer();
            })
            .then((buf) => decodeTgaBufferToCanvas2D(buf));
    }
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = path;
    });
}

/**
 * 三人称プレイヤーの手持ち 2D アイテム用 3D 押し出しジオメトリ＆テクスチャをキャッシュ付きで取得
 * （PNG / TGA / ティント / オーバーレイ対応）
 */
export function loadPlayerHeldItemVisual(iconSpec, onReady) {
    if (!iconSpec) return null;
    const spec = (typeof iconSpec === "string")
        ? { cacheKey: iconSpec, texture: iconSpec, color: null, overlay: null, overlayColor: null }
        : iconSpec;
    if (!spec.texture) return null;

    const cacheKey = spec.cacheKey || `${spec.texture}|${spec.color ?? ""}|${spec.overlay ?? ""}|${spec.overlayColor ?? ""}`;
    const cached = _playerHeld2DCache.get(cacheKey);
    if (cached) {
        if (cached.ready && onReady) onReady(cached);
        else if (!cached.ready && onReady) cached.callbacks.push(onReady);
        return cached;
    }

    const entry = {
        ready: false,
        failed: false,
        texture: null,
        geometry: _heldItemFallbackGeo,
        callbacks: onReady ? [onReady] : []
    };
    _playerHeld2DCache.set(cacheKey, entry);

    const notify = () => {
        entry.ready = true;
        const cbs = entry.callbacks;
        entry.callbacks = [];
        for (let i = 0; i < cbs.length; i++) cbs[i](entry);
    };

    loadDrawable2D(spec.texture)
        .then(async (baseDrawable) => {
            const composed = tintDrawableForHeld2D(
                baseDrawable,
                typeof spec.color === "number" ? spec.color : 0xffffff
            );
            if (spec.overlay) {
                try {
                    const ovDrawable = await loadDrawable2D(spec.overlay);
                    const ovCanvas = tintDrawableForHeld2D(
                        ovDrawable,
                        typeof spec.overlayColor === "number" ? spec.overlayColor : 0xffffff
                    );
                    const bCtx = composed.getContext("2d");
                    bCtx.imageSmoothingEnabled = false;
                    bCtx.drawImage(ovCanvas, 0, 0, composed.width, composed.height);
                } catch (_) { }
            }

            const tex = new THREE.Texture(composed);
            tex.magFilter = THREE.NearestFilter;
            tex.minFilter = THREE.NearestFilter;
            tex.generateMipmaps = false;
            tex.wrapS = THREE.ClampToEdgeWrapping;
            tex.wrapT = THREE.ClampToEdgeWrapping;
            tex.needsUpdate = true;

            entry.texture = tex;
            entry.geometry = buildExtrudedHeldItemGeometry(composed);
            notify();
        })
        .catch(() => {
            entry.failed = true;
            notify();
        });

    return entry;
}

/**
 * Java Edition PlayerRenderer 準拠のプレイヤー3Dモデル（Steve ＋ 4部位防具レイヤー）を生成する
 */
export function createPlayerMesh(texturePath = "textures/entity/steve.png") {
    const def = (texturePath === PLAYER_MODEL_DEF.texture)
        ? PLAYER_MODEL_DEF
        : Object.freeze({ ...PLAYER_MODEL_DEF, texture: texturePath });
    const mesh = createMobMesh(def);

    // Java Edition PlayerRenderer#scale (0.9375F = 15/16) に完全一致
    if (mesh.userData.visualPivot) {
        mesh.userData.visualPivot.scale.setScalar(0.9375);
    }

    const parts = mesh.userData.partGroups || {};
    const partMaterials = mesh.userData.partMaterials || [];

    // 4部位（0:頭, 1:胴, 2:脚, 3:足）の防具メッシュを各関節グループへ直接マウント
    const armorSlots = new Array(4);
    const currentArmorKeys = ["", "", "", ""];

    for (let s = 0; s < 4; s++) {
        const slotSpec = PLAYER_ARMOR_SLOT_PARTS[s];
        const texMat = new THREE.MeshBasicMaterial({
            color: 0xffffff,
            alphaTest: 0.5,
            side: THREE.DoubleSide
        });
        texMat.userData.baseColor = new THREE.Color(0xffffff);
        partMaterials.push(texMat);

        const fbMat = new THREE.MeshBasicMaterial({
            color: 0xffffff,
            side: THREE.FrontSide
        });
        fbMat.userData.baseColor = new THREE.Color(0xffffff);
        partMaterials.push(fbMat);

        const texturedMeshes = [];
        for (let i = 0; i < slotSpec.textured.length; i++) {
            const p = slotSpec.textured[i];
            const parentGroup = parts[p.parent];
            if (!parentGroup) continue;
            const g = createMinecraftPartGeometry(p, 64, 32);
            const m = new THREE.Mesh(g, texMat);
            m.visible = false;
            m.userData.partDef = p;
            parentGroup.add(m);
            texturedMeshes.push(m);
        }

        const fallbackMeshes = [];
        for (let i = 0; i < slotSpec.fallback.length; i++) {
            const p = slotSpec.fallback[i];
            const parentGroup = parts[p.parent];
            if (!parentGroup) continue;
            const g = createMinecraftPartGeometry(p, 64, 32);
            const m = new THREE.Mesh(g, fbMat);
            m.visible = false;
            parentGroup.add(m);
            fallbackMeshes.push(m);
        }

        armorSlots[s] = {
            layer: slotSpec.layer,
            texMat,
            fbMat,
            texturedMeshes,
            fallbackMeshes,
            token: 0
        };
    }

    const setSlotVisible = (slotObj, showTextured, showFallback) => {
        for (let i = 0; i < slotObj.texturedMeshes.length; i++) {
            slotObj.texturedMeshes[i].visible = showTextured;
        }
        for (let i = 0; i < slotObj.fallbackMeshes.length; i++) {
            slotObj.fallbackMeshes[i].visible = showFallback;
        }
    };

    const setArmorKeys = (keys4) => {
        if (!Array.isArray(keys4)) return;
        for (let s = 0; s < 4; s++) {
            const nextKey = keys4[s] ? String(keys4[s]) : "";
            if (nextKey === currentArmorKeys[s]) continue;
            currentArmorKeys[s] = nextKey;

            const slotObj = armorSlots[s];
            slotObj.token++;
            const tok = slotObj.token;

            const tierKey = resolveArmorTierFromKey(nextKey);
            if (!tierKey) {
                setSlotVisible(slotObj, false, false);
                continue;
            }

            const tierSpec = PLAYER_ARMOR_TIERS[tierKey];
            // ロード完了までフォールバック3D防具を即表示し、テクスチャが揃えば自動切替
            slotObj.fbMat.userData.baseColor.setHex(tierSpec.fallbackColor);
            slotObj.fbMat.color.setHex(tierSpec.fallbackColor);
            setSlotVisible(slotObj, false, true);

            loadArmorLayerTexture(tierKey, slotObj.layer, (tex, tw, th) => {
                if (mesh.userData.disposed || slotObj.token !== tok) return;
                if (!tex) return;

                for (let i = 0; i < slotObj.texturedMeshes.length; i++) {
                    const m = slotObj.texturedMeshes[i];
                    const p = m.userData.partDef;
                    applyMinecraftBoxUVs(m.geometry, p.pxSize[0], p.pxSize[1], p.pxSize[2], p.uv[0], p.uv[1], tw, th, p.mirror === true);
                }
                slotObj.texMat.map = tex;
                slotObj.texMat.userData.baseColor.setHex(tierSpec.tint);
                slotObj.texMat.color.setHex(tierSpec.tint);
                slotObj.texMat.needsUpdate = true;
                setSlotVisible(slotObj, true, false);
            });
        }
    };

    mesh.userData.setArmorKeys = setArmorKeys;
    return mesh;
}

export function disposeMobMesh(root) {
    if (!root) return;
    root.userData.disposed = true;
    root.traverse((obj) => {
        if (obj.isMesh && obj.geometry && !(obj.userData && obj.userData.sharedGeometry)) {
            obj.geometry.dispose();
        }
    });
    const mats = root.userData.partMaterials;
    if (Array.isArray(mats)) {
        for (let i = 0; i < mats.length; i++) {
            mats[i].dispose();
        }
    }
    if (root.parent) root.parent.remove(root);
}