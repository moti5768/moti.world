"use strict";
import * as THREE from '../build/three.module.js';

/* ======================================================
   【テクスチャ＆跨ブロック共有マテリアルプール】(blocks/materials.js)
   - 非アトラス個別テクスチャ運用を前提とした重複排除キャッシュ
   - 全ブロック共有 Uniform (SHARED_SKY_UNIFORM / SHARED_BRIGHTNESS_UNIFORM) で O(1) 昼夜・明るさ更新
   ====================================================== */

const ERROR_TEXTURE = (() => {
    const canvas = document.createElement('canvas');
    canvas.width = 2;
    canvas.height = 2;
    const ctx = canvas.getContext('2d');
    if (ctx) {
        ctx.fillStyle = '#ff00ff';
        ctx.fillRect(0, 0, 1, 1);
        ctx.fillRect(1, 1, 1, 1);
        ctx.fillStyle = '#000000';
        ctx.fillRect(1, 0, 1, 1);
        ctx.fillRect(0, 1, 1, 1);
    }
    const tex = new THREE.CanvasTexture(canvas);
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.needsUpdate = true;
    return tex;
})();

const loadingManager = new THREE.LoadingManager();
loadingManager.maxConnections = 16;

const textureLoader = new THREE.TextureLoader(loadingManager);
const textureCache = new Map();
const failedTextureCache = new Set();

const _tgaPxTmp = new Uint8Array(4);

export function isTgaPath(path) {
    return typeof path === "string" && /\.tga(\?.*)?$/i.test(path);
}

/**
 * TGA バイナリ (非圧縮/RLE・24/32bit TrueColor・8/16bit Grayscale) を Canvas へデコード
 */
export function decodeTgaToCanvas(arrayBuffer) {
    const data = new Uint8Array(arrayBuffer);
    if (data.length < 18) throw new Error("Invalid TGA header");

    const idLength = data[0];
    const colorMapType = data[1];
    const imageType = data[2];
    const colorMapLen = data[5] | (data[6] << 8);
    const colorMapDepth = data[7];
    const width = data[12] | (data[13] << 8);
    const height = data[14] | (data[15] << 8);
    const pixelDepth = data[16];
    const descriptor = data[17];

    const isTrueColor = (imageType === 2 || imageType === 10);
    const isGray = (imageType === 3 || imageType === 11);
    const isRle = (imageType === 10 || imageType === 11);
    if ((!isTrueColor && !isGray) || width <= 0 || height <= 0) {
        throw new Error(`Unsupported TGA format (type=${imageType}, ${width}x${height})`);
    }

    const bpp = pixelDepth >> 3;
    if (bpp < 1 || bpp > 4) {
        throw new Error(`Unsupported TGA bit depth: ${pixelDepth}`);
    }

    let offset = 18 + idLength + (colorMapType ? colorMapLen * ((colorMapDepth + 7) >> 3) : 0);
    const topOrigin = (descriptor & 0x20) !== 0;
    const rightOrigin = (descriptor & 0x10) !== 0;
    const totalPixels = width * height;
    const rgba = new Uint8ClampedArray(totalPixels * 4);

    const readPixel = () => {
        if (isGray) {
            const v = data[offset++];
            _tgaPxTmp[0] = v;
            _tgaPxTmp[1] = v;
            _tgaPxTmp[2] = v;
            _tgaPxTmp[3] = (bpp >= 2) ? data[offset++] : 255;
        } else if (bpp === 4) {
            const b = data[offset++];
            const g = data[offset++];
            const r = data[offset++];
            const a = data[offset++];
            _tgaPxTmp[0] = r;
            _tgaPxTmp[1] = g;
            _tgaPxTmp[2] = b;
            _tgaPxTmp[3] = a;
        } else if (bpp === 3) {
            const b = data[offset++];
            const g = data[offset++];
            const r = data[offset++];
            _tgaPxTmp[0] = r;
            _tgaPxTmp[1] = g;
            _tgaPxTmp[2] = b;
            _tgaPxTmp[3] = 255;
        } else if (bpp === 2) {
            const lo = data[offset++];
            const hi = data[offset++];
            const p16 = lo | (hi << 8);
            _tgaPxTmp[0] = (((p16 >> 10) & 31) * 255 / 31) | 0;
            _tgaPxTmp[1] = (((p16 >> 5) & 31) * 255 / 31) | 0;
            _tgaPxTmp[2] = ((p16 & 31) * 255 / 31) | 0;
            _tgaPxTmp[3] = 255;
        } else {
            const v = data[offset++];
            _tgaPxTmp[0] = v;
            _tgaPxTmp[1] = v;
            _tgaPxTmp[2] = v;
            _tgaPxTmp[3] = 255;
        }
    };

    const writePixelAt = (idx) => {
        const row = (idx / width) | 0;
        const col = idx - row * width;
        const dstY = topOrigin ? row : (height - 1 - row);
        const dstX = rightOrigin ? (width - 1 - col) : col;
        const d4 = (dstY * width + dstX) << 2;
        rgba[d4] = _tgaPxTmp[0];
        rgba[d4 + 1] = _tgaPxTmp[1];
        rgba[d4 + 2] = _tgaPxTmp[2];
        rgba[d4 + 3] = _tgaPxTmp[3];
    };

    let pixelIdx = 0;
    if (isRle) {
        while (pixelIdx < totalPixels && offset < data.length) {
            const header = data[offset++];
            const runLen = (header & 0x7F) + 1;
            if ((header & 0x80) !== 0) {
                readPixel();
                for (let k = 0; k < runLen && pixelIdx < totalPixels; k++, pixelIdx++) {
                    writePixelAt(pixelIdx);
                }
            } else {
                for (let k = 0; k < runLen && pixelIdx < totalPixels && offset < data.length; k++, pixelIdx++) {
                    readPixel();
                    writePixelAt(pixelIdx);
                }
            }
        }
    } else {
        for (; pixelIdx < totalPixels && offset < data.length; pixelIdx++) {
            readPixel();
            writePixelAt(pixelIdx);
        }
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
        ctx.putImageData(new ImageData(rgba, width, height), 0, 0);
    }
    canvas.complete = true;
    return canvas;
}

// ======================================================
// 【ランタイムテクスチャアトラス】(手元 PNG 無改変で 512x512 メモリ結合)
// ======================================================
const ATLAS_TILE_SIZE = 16;
const ATLAS_GRID = 32; // 32x32 = 最大 1,024 タイル (512x512px)
const ATLAS_SIZE = ATLAS_TILE_SIZE * ATLAS_GRID;
const ATLAS_INV_GRID = 1.0 / ATLAS_GRID;

const _atlasCanvas = document.createElement('canvas');
_atlasCanvas.width = ATLAS_SIZE;
_atlasCanvas.height = ATLAS_SIZE;
const _atlasCtx = _atlasCanvas.getContext('2d');
if (_atlasCtx) {
    _atlasCtx.imageSmoothingEnabled = false;
}

const RUNTIME_ATLAS_TEXTURE = new THREE.CanvasTexture(_atlasCanvas);
RUNTIME_ATLAS_TEXTURE.magFilter = THREE.NearestFilter;
RUNTIME_ATLAS_TEXTURE.minFilter = THREE.NearestFilter;
RUNTIME_ATLAS_TEXTURE.generateMipmaps = false;
RUNTIME_ATLAS_TEXTURE.wrapS = THREE.ClampToEdgeWrapping;
RUNTIME_ATLAS_TEXTURE.wrapT = THREE.ClampToEdgeWrapping;
RUNTIME_ATLAS_TEXTURE.needsUpdate = true;

const ATLAS_HAS_OVERLAY_UNIFORM = { value: 0.0 };
const _atlasPathToSlot = new Map();
const _atlasOverlayPathToSlot = new Map();
let _atlasNextSlot = 1; // 0 は未割当予約

function drawImageToAtlasSlot(slot, img) {
    if (!_atlasCtx || !img || slot <= 0 || slot >= ATLAS_GRID * ATLAS_GRID) return;
    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    if (w <= 0 || h <= 0) return;

    const col = slot & (ATLAS_GRID - 1);
    const row = slot >> 5;
    const dstX = col * ATLAS_TILE_SIZE;
    const dstY = (ATLAS_GRID - 1 - row) * ATLAS_TILE_SIZE;
    const srcH = (h > w && (h % w) === 0) ? w : h;

    _atlasCtx.clearRect(dstX, dstY, ATLAS_TILE_SIZE, ATLAS_TILE_SIZE);
    _atlasCtx.drawImage(img, 0, 0, w, srcH, dstX, dstY, ATLAS_TILE_SIZE, ATLAS_TILE_SIZE);
    RUNTIME_ATLAS_TEXTURE.needsUpdate = true;
}

/**
 * Java Edition TextureAtlas#tick 準拠: アニメーション済み 16x16 キャンバスをランタイムアトラスへ動的転送
 */
export function syncRuntimeAtlasAnimatedTile(texPath, sourceCanvas) {
    if (!texPath || !sourceCanvas) return;
    const slot = _atlasPathToSlot.get(texPath);
    if (slot !== undefined) {
        drawImageToAtlasSlot(slot, sourceCanvas);
    }
}

function applyImageToBlockTexture(targetTex, image, texPath = null) {
    const w = image ? (image.naturalWidth || image.width || 0) : 0;
    const h = image ? (image.naturalHeight || image.height || 0) : 0;
    const isPot = w > 0 && h > 0 && (w & (w - 1)) === 0 && (h & (h - 1)) === 0;

    targetTex.image = image;
    targetTex.magFilter = THREE.NearestFilter;
    targetTex.minFilter = isPot ? THREE.NearestMipmapNearestFilter : THREE.NearestFilter;
    targetTex.generateMipmaps = isPot;
    targetTex.wrapS = THREE.RepeatWrapping;
    targetTex.wrapT = THREE.RepeatWrapping;
    targetTex.needsUpdate = true;

    if (texPath) {
        const slot = _atlasPathToSlot.get(texPath);
        if (slot !== undefined) {
            drawImageToAtlasSlot(slot, image);
        }
    }
}

function loadBlockImageByPath(path, onLoaded, onError) {
    if (isTgaPath(path)) {
        fetch(path)
            .then((res) => {
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                return res.arrayBuffer();
            })
            .then((buf) => {
                const canvas = decodeTgaToCanvas(buf);
                onLoaded(canvas);
            })
            .catch(() => {
                if (typeof onError === "function") onError();
            });
        return;
    }

    textureLoader.load(
        path,
        (tex) => onLoaded(tex.image),
        undefined,
        () => {
            if (typeof onError === "function") onError();
        }
    );
}

export function cachedLoadTexture(path, fallback = null) {
    if (!path || path === "" || path === "none" || failedTextureCache.has(path)) {
        if (fallback && fallback !== path && !failedTextureCache.has(fallback)) {
            return cachedLoadTexture(fallback, null);
        }
        return ERROR_TEXTURE;
    }

    if (textureCache.has(path)) return textureCache.get(path);

    const placeholder = new THREE.Texture();
    placeholder.image = ERROR_TEXTURE.image;
    placeholder.magFilter = THREE.NearestFilter;
    placeholder.minFilter = THREE.NearestFilter;
    placeholder.generateMipmaps = false;
    placeholder.wrapS = THREE.RepeatWrapping;
    placeholder.wrapT = THREE.RepeatWrapping;
    placeholder.needsUpdate = true;

    textureCache.set(path, placeholder);

    loadBlockImageByPath(
        path,
        (img) => {
            applyImageToBlockTexture(placeholder, img, path);
        },
        () => {
            console.error(`[Texture] Failed to load: ${path}`);
            failedTextureCache.add(path);

            if (fallback && fallback !== path && !failedTextureCache.has(fallback)) {
                loadBlockImageByPath(
                    fallback,
                    (fbImg) => {
                        applyImageToBlockTexture(placeholder, fbImg, path);
                    },
                    () => {
                        failedTextureCache.add(fallback);
                    }
                );
            }
        }
    );

    return placeholder;
}

// 草側面オーバーレイ用: 画像が存在しない場合は自動フォールバック（赤黒エラーを出さない）
const optionalOverlayCache = new Map();
const EMPTY_OVERLAY_TEX = (() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const tex = new THREE.CanvasTexture(canvas);
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return tex;
})();

function loadOptionalOverlayTexture(path) {
    if (!path) return null;
    if (optionalOverlayCache.has(path)) return optionalOverlayCache.get(path);

    const entry = {
        texUniform: { value: EMPTY_OVERLAY_TEX },
        ready: { value: 0.0 }
    };
    optionalOverlayCache.set(path, entry);

    loadBlockImageByPath(
        path,
        (img) => {
            const tex = new THREE.Texture();
            applyImageToBlockTexture(tex, img);
            entry.texUniform.value = tex;
            entry.ready.value = 1.0;
            const ovSlot = _atlasOverlayPathToSlot.get(path);
            if (ovSlot !== undefined) {
                drawImageToAtlasSlot(ovSlot, img);
                ATLAS_HAS_OVERLAY_UNIFORM.value = 1.0;
            }
        },
        () => {
            // 未配置時は grass_side.png 緑領域の自動オーバーレイへフォールバック
            entry.ready.value = 0.0;
        }
    );
    return entry;
}

// 全ブロックマテリアルで共有する単一 Uniform（昼夜・明るさ変更を O(1) で全チャンクへ即時反映）
export const SHARED_SKY_UNIFORM = { value: 1.0 };
export const SHARED_BRIGHTNESS_UNIFORM = { value: 1.0 }; // 手持ち2Dアイテム等の後方互換用
export const SHARED_GAMMA_UNIFORM = { value: 0.5 };      // Java Edition 明るさ設定 (0.0=暗い 〜 1.0=明るい)

const DEFAULT_GRASS_TINT = new THREE.Color(0x91BD59);
const DEFAULT_FOLIAGE_TINT = new THREE.Color(0x77AB2F);
const DEFAULT_WATER_TINT = new THREE.Color(0x3F76E4);

function onBeforeCompileBlock(shader, mat) {
    const u = mat.userData && mat.userData.shaderUniforms;
    const biomeTintMode = (u && u.biomeTintMode) ? u.biomeTintMode : 0; // 0:なし, 1:全面着色, 2:側面オーバーレイ
    const defaultTint = (u && u.defaultBiomeTint) ? u.defaultBiomeTint : DEFAULT_GRASS_TINT;

    shader.uniforms.u_skyFactor = SHARED_SKY_UNIFORM;
    shader.uniforms.u_gamma = SHARED_GAMMA_UNIFORM;
    shader.uniforms.u_isLightSource = (u && u.u_isLightSource) ? u.u_isLightSource : { value: 0.0 };

    if (biomeTintMode > 0) {
        shader.uniforms.u_defaultBiomeTint = { value: defaultTint };
    }
    if (biomeTintMode === 2 && u && u.overlayEntry) {
        shader.uniforms.u_overlayMap = u.overlayEntry.texUniform;
        shader.uniforms.u_hasOverlayMap = u.overlayEntry.ready;
    }

    const vertexHeader = `
        uniform float u_skyFactor;
        uniform float u_gamma;
        uniform float u_isLightSource;
        ${biomeTintMode > 0 ? `
        attribute vec3 aBiomeColor;
        uniform vec3 u_defaultBiomeTint;
        varying vec3 vBiomeTint;
        ` : ''}
    `;

    const vertexInjection = `
        #include <color_vertex>
        float skyRaw = vColor.r;
        float blockRaw = vColor.g;
        // vColor.b > 0 なら新フォーマット(方向シェード×AO分離)、0 なら手持ち/ドロップ等の後方互換パス
        float dirShade = (vColor.b > 0.004) ? vColor.b : 1.0;

        if (u_isLightSource > 0.5) {
            vColor.rgb = vec3(mix(0.88, 1.0, dirShade));
        } else {
            // Java Edition LightTexture#updateLightTexture 準拠:
            // 夜空の微青み + 松明光の微暖色を合成 -> 暗所フロア -> notGamma 補間 -> 最終方向シェード×AO乗算
            vec3 skyTint = mix(vec3(0.76, 0.84, 1.0), vec3(1.0), u_skyFactor);
            vec3 blkTint = vec3(1.0, 0.93, 0.82);
            vec3 baseCol = max(skyTint * (skyRaw * u_skyFactor), blkTint * blockRaw);
            baseCol = clamp(baseCol * 0.96 + vec3(0.03), 0.0, 1.0);
            vec3 invCol = vec3(1.0) - baseCol;
            vec3 notGamma = vec3(1.0) - invCol * invCol * invCol * invCol;
            vec3 litCol = mix(baseCol, notGamma, clamp(u_gamma, 0.0, 1.0));
            litCol = clamp(litCol * 0.96 + vec3(0.03), 0.0, 1.0);
            vColor.rgb = litCol * dirShade;
        }
        ${biomeTintMode > 0 ? `
        vBiomeTint = (dot(aBiomeColor, aBiomeColor) > 0.0001) ? aBiomeColor : u_defaultBiomeTint;
        ` : ''}
    `;

    shader.vertexShader = (vertexHeader + shader.vertexShader)
        .replace('#include <color_vertex>', vertexInjection)
        .replace(
            '#include <fog_vertex>',
            `#ifdef USE_FOG
                fogDepth = length( mvPosition.xyz );
            #endif`
        );

    if (biomeTintMode === 1) {
        shader.fragmentShader = `
            varying vec3 vBiomeTint;
            ${shader.fragmentShader}
        `.replace(
            '#include <map_fragment>',
            `#include <map_fragment>
            #ifdef USE_MAP
            float maxC = max(texelColor.r, max(texelColor.g, texelColor.b));
            float minC = min(texelColor.r, min(texelColor.g, texelColor.b));
            // グレースケールテクスチャはそのまま乗算、既存緑テクスチャは最大チャンネル基準で明度を揃えてバイオーム色へ置換
            float isGray = step(maxC - minC, 0.04);
            float lum = clamp(maxC * 1.35, 0.0, 1.0);
            vec3 tinted = mix(vec3(lum) * vBiomeTint, texelColor.rgb * vBiomeTint, isGray);
            diffuseColor.rgb = diffuse * tinted;
            #endif`
        );
    } else if (biomeTintMode === 2) {
        shader.fragmentShader = `
            varying vec3 vBiomeTint;
            uniform sampler2D u_overlayMap;
            uniform float u_hasOverlayMap;
            ${shader.fragmentShader}
        `.replace(
            '#include <map_fragment>',
            `#include <map_fragment>
            #ifdef USE_MAP
            if (u_hasOverlayMap > 0.5) {
                vec4 ov = texture2D(u_overlayMap, vUv);
                vec3 ovCol = ov.rgb * vBiomeTint;
                diffuseColor.rgb = diffuse * mix(texelColor.rgb, ovCol, ov.a);
            } else {
                // grass_side_overlay.png 未配置時: 側面の緑フチ領域のみ自動抽出してバイオーム着色
                float isGreenEdge = step(texelColor.r * 1.06, texelColor.g) * step(texelColor.b * 1.06, texelColor.g);
                if (isGreenEdge > 0.5) {
                    float lum = clamp(dot(texelColor.rgb, vec3(0.32, 0.58, 0.10)) * 1.35, 0.0, 1.0);
                    diffuseColor.rgb = diffuse * (vec3(lum) * vBiomeTint);
                }
            }
            #endif`
        );
    }
}

const BLOCK_MATERIALS_CACHE = new Map();
const GLOBAL_BLOCK_MATERIAL_POOL = new Map();
const STATE_MATERIALS_CACHE = new Map();
const FACE_ORDER = ["east", "west", "top", "bottom", "south", "north"];
const _shaderKeyNone = () => 'mc_block_light_v5_0';
const _shaderKeyTint = () => 'mc_block_light_v5_1';
const _shaderKeyOverlay = () => 'mc_block_light_v5_2';

export function getOrCreateSharedBlockMaterial(texPath, config, props, override = null, faceName = null) {
    const opacity = (override && override.opacity !== undefined) ? override.opacity : (config.opacity ?? 1.0);
    const defaultColor = (override && override.defaultColor !== undefined) ? override.defaultColor : (config.defaultColor ?? 0xffffff);
    const alphaTest = props.isAlphaCutout ? 0.5 : 0;
    const depthWrite = props.isBlendTransparent ? false : true;
    const isLightSource = (override && override.isLightSource !== undefined)
        ? (override.isLightSource ? 1 : 0)
        : ((override && typeof override.lightLevel === "number")
            ? (override.lightLevel > 0 ? 1 : 0)
            : (config.lightLevel > 0 ? 1 : 0));
    const keyPath = (texPath && texPath !== "none") ? texPath : "__none__";

    let biomeTintType = (override && override.biomeTint !== undefined) ? override.biomeTint : (config.biomeTint || null);
    const biomeTintFaces = (override && override.biomeTintFaces !== undefined) ? override.biomeTintFaces : (config.biomeTintFaces || null);
    if (biomeTintType && Array.isArray(biomeTintFaces) && faceName && !biomeTintFaces.includes(faceName)) {
        biomeTintType = null;
    }
    const sideOverlayPath = (override && override.sideOverlay !== undefined) ? override.sideOverlay : (config.sideOverlay || null);

    let biomeTintMode = 0;
    let overlayEntry = null;
    if (biomeTintType) {
        if (sideOverlayPath) {
            if (faceName === "top") biomeTintMode = 1;
            else if (faceName !== "bottom") {
                biomeTintMode = 2;
                overlayEntry = loadOptionalOverlayTexture(sideOverlayPath);
            }
        } else {
            biomeTintMode = 1;
        }
    }

    const poolKey = `${keyPath}|${props.isBlendTransparent ? 1 : 0}|${opacity}|${alphaTest}|${props.side}|${depthWrite ? 1 : 0}|${isLightSource}|${defaultColor}|${biomeTintMode}|${biomeTintType || ""}|${sideOverlayPath || ""}`;
    const existing = GLOBAL_BLOCK_MATERIAL_POOL.get(poolKey);
    if (existing !== undefined) return existing;

    const mat = new THREE.MeshBasicMaterial({
        color: defaultColor,
        transparent: props.isBlendTransparent,
        opacity,
        vertexColors: true,
        side: props.side,
        depthWrite,
        alphaTest,
        map: (texPath && texPath !== "none") ? cachedLoadTexture(texPath, config.fallbackTexture) : null
    });

    mat.userData.shaderUniforms = {
        u_skyFactor: SHARED_SKY_UNIFORM,
        u_brightness: SHARED_BRIGHTNESS_UNIFORM,
        u_gamma: SHARED_GAMMA_UNIFORM,
        u_isLightSource: { value: isLightSource ? 1.0 : 0.0 },
        biomeTintMode,
        biomeTintType,
        defaultBiomeTint: (biomeTintType === "water")
            ? DEFAULT_WATER_TINT
            : ((biomeTintType === "foliage") ? DEFAULT_FOLIAGE_TINT : DEFAULT_GRASS_TINT),
        overlayEntry
    };
    mat.userData.biomeTint = (biomeTintMode === 1) ? biomeTintType : null;
    mat.userData.texPath = (texPath && texPath !== "none") ? texPath : null;
    mat.userData.sideOverlayPath = sideOverlayPath || null;
    mat.userData.isLightSource = !!isLightSource;
    mat.userData.noRuntimeAtlas = (
        config.geometryType === "chest" ||
        config.blockEntityType === "minecraft:chest" ||
        config.geometryType === "water" ||
        config.noRuntimeAtlas === true
    );
    mat.userData.isShared = true;
    mat.customProgramCacheKey = (biomeTintMode === 2) ? _shaderKeyOverlay : ((biomeTintMode === 1) ? _shaderKeyTint : _shaderKeyNone);
    mat.onBeforeCompile = (shader) => onBeforeCompileBlock(shader, mat);

    GLOBAL_BLOCK_MATERIAL_POOL.set(poolKey, mat);
    return mat;
}

function onBeforeCompileAtlasBlock(shader) {
    shader.uniforms.u_skyFactor = SHARED_SKY_UNIFORM;
    shader.uniforms.u_gamma = SHARED_GAMMA_UNIFORM;
    shader.uniforms.u_defaultBiomeTint = { value: DEFAULT_GRASS_TINT };
    shader.uniforms.u_atlasInvGrid = { value: ATLAS_INV_GRID };
    shader.uniforms.u_atlasGrid = { value: ATLAS_GRID };
    shader.uniforms.u_hasAtlasOverlay = ATLAS_HAS_OVERLAY_UNIFORM;

    const vertexHeader = `
        uniform float u_skyFactor;
        uniform float u_gamma;
        attribute vec3 aBiomeColor;
        attribute vec4 aAtlas;
        uniform vec3 u_defaultBiomeTint;
        varying vec3 vBiomeTint;
        varying vec4 vAtlas;
    `;

    const vertexInjection = `
        #include <color_vertex>
        float skyRaw = vColor.r;
        float blockRaw = vColor.g;
        float dirShade = (vColor.b > 0.004) ? vColor.b : 1.0;
        float atlasMode = floor(aAtlas.z + 0.5);

        if (atlasMode > 4.5 && atlasMode < 5.5) {
            vColor.rgb = vec3(mix(0.88, 1.0, dirShade));
        } else {
            vec3 skyTint = mix(vec3(0.76, 0.84, 1.0), vec3(1.0), u_skyFactor);
            vec3 blkTint = vec3(1.0, 0.93, 0.82);
            vec3 baseCol = max(skyTint * (skyRaw * u_skyFactor), blkTint * blockRaw);
            baseCol = clamp(baseCol * 0.96 + vec3(0.03), 0.0, 1.0);
            vec3 invCol = vec3(1.0) - baseCol;
            vec3 notGamma = vec3(1.0) - invCol * invCol * invCol * invCol;
            vec3 litCol = mix(baseCol, notGamma, clamp(u_gamma, 0.0, 1.0));
            litCol = clamp(litCol * 0.96 + vec3(0.03), 0.0, 1.0);
            vColor.rgb = litCol * dirShade;
        }
        vBiomeTint = (dot(aBiomeColor, aBiomeColor) > 0.0001) ? aBiomeColor : u_defaultBiomeTint;
        vAtlas = aAtlas;
    `;

    shader.vertexShader = (vertexHeader + shader.vertexShader)
        .replace('#include <color_vertex>', vertexInjection)
        .replace(
            '#include <fog_vertex>',
            `#ifdef USE_FOG
                fogDepth = length( mvPosition.xyz );
            #endif`
        );

    shader.fragmentShader = `
        varying vec3 vBiomeTint;
        varying vec4 vAtlas;
        uniform float u_atlasInvGrid;
        uniform float u_atlasGrid;
        uniform float u_hasAtlasOverlay;
        ${shader.fragmentShader}
    `.replace(
        '#include <map_fragment>',
        `#ifdef USE_MAP
        vec2 tileCoord = floor(vAtlas.xy + 0.5);
        float atlasMode = floor(vAtlas.z + 0.5);
        float overlaySlot = floor(vAtlas.w + 0.5);
        vec2 localUv = clamp(fract(vUv), 0.001, 0.999);
        vec2 atlasUv = (tileCoord + localUv) * u_atlasInvGrid;
        vec4 texelColor = texture2D( map, atlasUv );
        texelColor = mapTexelToLinear( texelColor );

        if (atlasMode > 0.5 && atlasMode < 1.5) {
            float maxC = max(texelColor.r, max(texelColor.g, texelColor.b));
            float minC = min(texelColor.r, min(texelColor.g, texelColor.b));
            float isGray = step(maxC - minC, 0.04);
            float lum = clamp(maxC * 1.35, 0.0, 1.0);
            vec3 tinted = mix(vec3(lum) * vBiomeTint, texelColor.rgb * vBiomeTint, isGray);
            diffuseColor.rgb = diffuse * tinted;
            diffuseColor.a *= texelColor.a;
        } else if (atlasMode > 1.5 && atlasMode < 2.5) {
            if (u_hasAtlasOverlay > 0.5 && overlaySlot > 0.5) {
                float ovCol = mod(overlaySlot, u_atlasGrid);
                float ovRow = floor((overlaySlot + 0.5) * u_atlasInvGrid);
                vec2 ovUv = (vec2(ovCol, ovRow) + localUv) * u_atlasInvGrid;
                vec4 ov = texture2D( map, ovUv );
                ov = mapTexelToLinear( ov );
                vec3 ovColRgb = ov.rgb * vBiomeTint;
                diffuseColor.rgb = diffuse * mix(texelColor.rgb, ovColRgb, ov.a);
            } else {
                float isGreenEdge = step(texelColor.r * 1.06, texelColor.g) * step(texelColor.b * 1.06, texelColor.g);
                if (isGreenEdge > 0.5) {
                    float lum = clamp(dot(texelColor.rgb, vec3(0.32, 0.58, 0.10)) * 1.35, 0.0, 1.0);
                    diffuseColor.rgb = diffuse * (vec3(lum) * vBiomeTint);
                } else {
                    diffuseColor.rgb = diffuse * texelColor.rgb;
                }
            }
            diffuseColor.a *= texelColor.a;
        } else if (atlasMode > 2.5 && atlasMode < 3.5) {
            if (texelColor.a < 0.5) {
                diffuseColor.rgb = diffuse * (vBiomeTint * 0.16);
            } else {
                float maxC = max(texelColor.r, max(texelColor.g, texelColor.b));
                float minC = min(texelColor.r, min(texelColor.g, texelColor.b));
                float isGray = step(maxC - minC, 0.04);
                float lum = clamp(maxC * 1.35, 0.0, 1.0);
                vec3 tinted = mix(vec3(lum) * vBiomeTint, texelColor.rgb * vBiomeTint, isGray);
                diffuseColor.rgb = diffuse * tinted;
            }
            diffuseColor.a = opacity;
        } else if (atlasMode > 3.5 && atlasMode < 4.5) {
            if (texelColor.a < 0.5) {
                diffuseColor.rgb = diffuse * vec3(0.05, 0.11, 0.03);
            } else {
                diffuseColor.rgb = diffuse * texelColor.rgb;
            }
            diffuseColor.a = opacity;
        } else {
            diffuseColor *= texelColor;
        }
        #endif`
    );
}

const _atlasShaderKey = () => 'mc_block_runtime_atlas_v1';

function createRuntimeAtlasMaterial(alphaTest, side) {
    const mat = new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: false,
        opacity: 1.0,
        vertexColors: true,
        side,
        depthWrite: true,
        alphaTest,
        map: RUNTIME_ATLAS_TEXTURE
    });
    mat.userData.isShared = true;
    mat.userData.isRuntimeAtlas = true;
    mat.customProgramCacheKey = _atlasShaderKey;
    mat.onBeforeCompile = onBeforeCompileAtlasBlock;
    return mat;
}

const RUNTIME_ATLAS_MATERIALS = {
    opaque: createRuntimeAtlasMaterial(0, THREE.FrontSide),
    cutoutFront: createRuntimeAtlasMaterial(0.5, THREE.FrontSide),
    cutoutDouble: createRuntimeAtlasMaterial(0.5, THREE.DoubleSide)
};

function registerRuntimeAtlasTile(texPath) {
    let slot = _atlasPathToSlot.get(texPath);
    if (slot !== undefined) return slot;
    if (_atlasNextSlot >= ATLAS_GRID * ATLAS_GRID) return 0;

    slot = _atlasNextSlot++;
    _atlasPathToSlot.set(texPath, slot);
    const cachedTex = textureCache.get(texPath);
    if (cachedTex && cachedTex.image) {
        drawImageToAtlasSlot(slot, cachedTex.image);
    }
    return slot;
}

function registerRuntimeAtlasOverlayTile(ovPath) {
    let slot = _atlasOverlayPathToSlot.get(ovPath);
    if (slot !== undefined) return slot;
    if (_atlasNextSlot >= 256) return 0;

    slot = _atlasNextSlot++;
    _atlasOverlayPathToSlot.set(ovPath, slot);
    const ovEntry = optionalOverlayCache.get(ovPath);
    if (ovEntry && ovEntry.ready.value > 0.5 && ovEntry.texUniform.value && ovEntry.texUniform.value.image) {
        drawImageToAtlasSlot(slot, ovEntry.texUniform.value.image);
        ATLAS_HAS_OVERLAY_UNIFORM.value = 1.0;
    }
    return slot;
}

const _matToAtlasBindingCache = new WeakMap();

/**
 * 静的ブロックマテリアルをランタイムアトラスへバインドする（水・氷・溶岩・アニメ・着色材は null で既存維持）
 */
export function getRuntimeAtlasBinding(mat) {
    if (!mat || !mat.map || !mat.userData || !mat.userData.isShared || mat.userData.isRuntimeAtlas || mat.userData.noRuntimeAtlas) return null;
    if (_matToAtlasBindingCache.has(mat)) return _matToAtlasBindingCache.get(mat);

    const texPath = mat.userData.texPath;
    if (!texPath || !/^textures\/blocks\//i.test(texPath) || /chest/i.test(texPath)) {
        _matToAtlasBindingCache.set(mat, null);
        return null;
    }
    if (mat.transparent === true || mat.opacity !== 1.0) {
        _matToAtlasBindingCache.set(mat, null);
        return null;
    }
    if (mat.color && mat.color.getHex() !== 0xffffff) {
        _matToAtlasBindingCache.set(mat, null);
        return null;
    }

    const isAnim = mat.userData.isAnimated === true;
    const cachedTex = textureCache.get(texPath);
    if (
        (!isAnim && (!cachedTex || mat.map !== cachedTex)) ||
        mat.map.repeat.x !== 1 || mat.map.repeat.y !== 1 ||
        mat.map.offset.x !== 0 || mat.map.offset.y !== 0
    ) {
        _matToAtlasBindingCache.set(mat, null);
        return null;
    }
    const img = mat.map.image;
    if (img && img !== ERROR_TEXTURE.image) {
        const imgW = img.naturalWidth || img.width || 0;
        const imgH = img.naturalHeight || img.height || 0;
        if (imgW > ATLAS_TILE_SIZE || (imgH > ATLAS_TILE_SIZE && (imgH % imgW) !== 0)) {
            _matToAtlasBindingCache.set(mat, null);
            return null;
        }
    }

    const slot = registerRuntimeAtlasTile(texPath);
    if (slot <= 0) {
        _matToAtlasBindingCache.set(mat, null);
        return null;
    }
    if (isAnim && img) {
        drawImageToAtlasSlot(slot, img);
    }

    const su = mat.userData.shaderUniforms;
    const biomeTintMode = (su && su.biomeTintMode) ? su.biomeTintMode : 0;
    let mode = biomeTintMode;
    if (mat.userData.isOpaqueLeafCore) {
        mode = (biomeTintMode > 0) ? 3 : 4;
    } else if (mat.userData.isLightSource) {
        mode = 5;
    }

    let aux = 0;
    if (mode === 2 && mat.userData.sideOverlayPath) {
        aux = registerRuntimeAtlasOverlayTile(mat.userData.sideOverlayPath);
    }

    let atlasMat;
    if (mat.userData.isOpaqueLeafCore || mat.alphaTest <= 0) {
        atlasMat = RUNTIME_ATLAS_MATERIALS.opaque;
    } else if (mat.side === THREE.DoubleSide) {
        atlasMat = RUNTIME_ATLAS_MATERIALS.cutoutDouble;
    } else {
        atlasMat = RUNTIME_ATLAS_MATERIALS.cutoutFront;
    }

    const binding = {
        atlasMat,
        col: slot & (ATLAS_GRID - 1),
        row: slot >> 5,
        mode,
        aux
    };
    _matToAtlasBindingCache.set(mat, binding);
    return binding;
}

/**
 * ブロック設定＋事前コンパイル済み BlockState バリアントから6面マテリアル配列を汎用生成する
 */
export function createMaterialsFromBlockConfig(config, stateOverride = null) {
    const gType = config.geometryType;
    const isWater = (gType === "water") || !!config.isWater;
    const isTranslucent = config.isTranslucent === true;
    const effOpacity = (stateOverride && stateOverride.opacity !== undefined) ? stateOverride.opacity : (config.opacity ?? 1.0);
    const isBlendTransparent = isTranslucent || (isWater && (effOpacity < 1.0));
    const isAlphaCutout = !isWater && !isTranslucent && (
        config.alphaCutout === true ||
        gType === "cross" ||
        gType === "leaves" ||
        gType === "ladder" ||
        gType === "pane" ||
        gType === "vine" ||
        (gType === "cube" && config.transparent === true)
    );

    // cross / ladder / wire / vine / 液体上面はジオメトリ側で表裏出力し、全ブロックを FrontSide へ統一
    const props = {
        isBlendTransparent,
        isAlphaCutout,
        side: THREE.FrontSide
    };

    // Java Edition JSON モデル由来: modelTextures 配列があれば各 materialIndex 分の共有マテリアル配列を生成
    if (stateOverride && Array.isArray(stateOverride.modelTextures) && stateOverride.modelTextures.length > 0) {
        const list = stateOverride.modelTextures;
        const result = new Array(list.length);
        for (let i = 0; i < list.length; i++) {
            result[i] = getOrCreateSharedBlockMaterial(list[i], config, props, stateOverride);
        }
        return result;
    }

    const textures = (stateOverride && stateOverride.textures)
        ? { ...config.textures, ...stateOverride.textures }
        : config.textures;

    const result = new Array(6);

    for (let i = 0; i < 6; i++) {
        const face = FACE_ORDER[i];
        const texPath = textures?.[face] || textures?.all ||
            ((face !== "top" && face !== "bottom") ? textures?.side : null) ||
            textures?.top || textures?.bottom || config.fallbackTexture;

        result[i] = getOrCreateSharedBlockMaterial(texPath, config, props, stateOverride, face);
    }
    return result;
}

export function getBlockMaterialsForConfig(config) {
    if (!config) return null;
    const bId = config.id & 0xFFF;
    if (BLOCK_MATERIALS_CACHE.has(bId)) return BLOCK_MATERIALS_CACHE.get(bId);

    const stateCount = config.stateCount || 1;
    const rawDefault = (config.previewState !== null && config.previewState !== undefined)
        ? config.previewState
        : (config.defaultState ?? 0);
    const defaultMeta = (rawDefault >= 0 && rawDefault < stateCount) ? rawDefault : 0;
    const override = config._compiledVariants ? config._compiledVariants[defaultMeta] : null;
    const materials = createMaterialsFromBlockConfig(config, override);
    BLOCK_MATERIALS_CACHE.set(bId, materials);
    return materials;
}

export function getBlockMaterialsForStateConfig(config, meta = 0) {
    if (!config) return null;
    if (!config.hasStateMaterials) return getBlockMaterialsForConfig(config);

    const bId = config.id & 0xFFF;
    const stateCount = config.stateCount || 1;
    const m = (meta >= 0 && meta < stateCount) ? meta : 0;
    const stateKey = (bId << 12) | (m & 0xFFF);
    const cached = STATE_MATERIALS_CACHE.get(stateKey);
    if (cached !== undefined) return cached;

    const override = config._compiledVariants ? config._compiledVariants[m] : null;
    const mats = createMaterialsFromBlockConfig(config, override);
    STATE_MATERIALS_CACHE.set(stateKey, mats);
    return mats;
}

export function invalidateBlockMaterialCache(blockId = null) {
    if (blockId === null) {
        BLOCK_MATERIALS_CACHE.clear();
        STATE_MATERIALS_CACHE.clear();
        return;
    }
    const bId = blockId & 0xFFF;
    BLOCK_MATERIALS_CACHE.delete(bId);
    for (const key of STATE_MATERIALS_CACHE.keys()) {
        if ((key >>> 12) === bId) {
            STATE_MATERIALS_CACHE.delete(key);
        }
    }
}