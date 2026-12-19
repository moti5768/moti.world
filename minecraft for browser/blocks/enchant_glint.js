"use strict";
import * as THREE from '../build/three.module.js';

/* ======================================================
   【Java Edition 1.10 準拠 エンチャントオーラ共通エンジン】(blocks/enchant_glint.js)
   - テクスチャパス: textures/misc/enchanted_item_glint.png (1.19.4+ 自動フォールバック付)
   - RenderItem#renderEffect 完全準拠:
     * Pass 1: 回転 -50°, +X スクロール, 周期 3000ms
     * Pass 2: 回転 +10°, -X スクロール, 周期 4873ms
     * 色: 0x8040CC (アイテム) / 0x61309B (防具)
     * 合成: GL_SRC_COLOR, GL_ONE (c1^2 + c2^2 の 1パス加算で DrawCall 半減＆発色完全一致)
   ====================================================== */

export const ENCHANT_GLINT_TEXTURE_PATH = "textures/misc/enchanted_item_glint.png";
const FALLBACK_GLINT_TEXTURE_PATH = "textures/misc/enchanted_glint_item.png";

// Java 1.10 RenderItem#renderEffect (-8372020 = 0xFF8040CC)
const ITEM_GLINT_RGB = [0x80 / 255, 0x40 / 255, 0xCC / 255];
// Java 1.10 LayerArmorBase#renderEnchantedGlint (0.38F, 0.19F, 0.608F)
const ARMOR_GLINT_RGB = [0.38, 0.19, 0.608];

const _sharedTimeUniform = { value: 0 };
let _sharedGlintTexture = null;
let _itemGlintMaterial = null;
let _armorGlintMaterial = null;
let _uiGlintInitialized = false;

const _maskedItemGlintCache = new WeakMap();
const _maskedArmorGlintCache = new WeakMap();
const _canvasMaskUrlCache = new WeakMap();

function configureGlintTexture(tex) {
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    // Java Edition 本家仕様: エンチャントオーラのみ LinearFilter で滑らかに補間
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
}

function getSharedGlintTexture() {
    if (_sharedGlintTexture) return _sharedGlintTexture;
    const loader = new THREE.TextureLoader();
    const tex = loader.load(
        ENCHANT_GLINT_TEXTURE_PATH,
        () => configureGlintTexture(tex),
        undefined,
        () => {
            loader.load(FALLBACK_GLINT_TEXTURE_PATH, (fbTex) => {
                tex.image = fbTex.image;
                configureGlintTexture(tex);
            });
        }
    );
    configureGlintTexture(tex);
    _sharedGlintTexture = tex;
    return tex;
}

const GLINT_VERTEX_SHADER = `
    varying vec2 vUv;
    void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
`;

const GLINT_FRAGMENT_SHADER = `
    uniform sampler2D uGlintMap;
    uniform sampler2D uMaskMap;
    uniform float uUseMask;
    uniform float uTime;
    uniform vec3 uColor;
    uniform float uUvScale;
    varying vec2 vUv;

    vec2 rot2d(vec2 p, float a) {
        float c = cos(a);
        float s = sin(a);
        return vec2(c * p.x - s * p.y, s * p.x + c * p.y);
    }

    void main() {
        if (uUseMask > 0.5 && texture2D(uMaskMap, vUv).a < 0.5) {
            discard;
        }
        vec2 baseUv = vUv * uUvScale;
        // Pass 1: -50deg, +X scroll, period 3000ms
        vec2 uv1 = rot2d(baseUv, -0.872664626) + vec2(fract(uTime / 3.0), 0.0);
        // Pass 2: +10deg, -X scroll, period 4873ms
        vec2 uv2 = rot2d(baseUv,  0.174532925) + vec2(-fract(uTime / 4.873), 0.0);

        vec3 c1 = texture2D(uGlintMap, uv1).rgb * uColor;
        vec3 c2 = texture2D(uGlintMap, uv2).rgb * uColor;
        // Java 1.10 GL_SRC_COLOR + GL_ONE の2パス加算 (c1^2 + c2^2) を1パスで厳密再現
        vec3 outRgb = c1 * c1 + c2 * c2;
        gl_FragColor = vec4(outRgb, 1.0);
    }
`;

function createGlintShaderMaterial(rgb, uvScale, maskTexture = null, side = THREE.FrontSide) {
    const glintTex = getSharedGlintTexture();
    return new THREE.ShaderMaterial({
        uniforms: {
            uGlintMap: { value: glintTex },
            uMaskMap: { value: maskTexture || glintTex },
            uUseMask: { value: maskTexture ? 1.0 : 0.0 },
            uTime: _sharedTimeUniform,
            uColor: { value: new THREE.Vector3(rgb[0], rgb[1], rgb[2]) },
            uUvScale: { value: uvScale }
        },
        vertexShader: GLINT_VERTEX_SHADER,
        fragmentShader: GLINT_FRAGMENT_SHADER,
        transparent: true,
        depthWrite: false,
        depthTest: true,
        blending: THREE.CustomBlending,
        blendEquation: THREE.AddEquation,
        blendSrc: THREE.OneFactor,
        blendDst: THREE.OneFactor,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
        side
    });
}

/**
 * 3D アイテム用共有マテリアル（不透明3Dブロック用）
 */
export function getItemGlintMaterial() {
    if (!_itemGlintMaterial) {
        _itemGlintMaterial = createGlintShaderMaterial(ITEM_GLINT_RGB, 0.5, null, THREE.FrontSide);
    }
    return _itemGlintMaterial;
}

/**
 * アルファ抜き2D押し出しアイテム用マテリアル（本体テクスチャの透明領域を1px単位でdiscard）
 */
export function getMaskedItemGlintMaterial(maskTexture) {
    if (!maskTexture) return getItemGlintMaterial();
    let mat = _maskedItemGlintCache.get(maskTexture);
    if (!mat) {
        mat = createGlintShaderMaterial(ITEM_GLINT_RGB, 0.5, maskTexture, THREE.FrontSide);
        _maskedItemGlintCache.set(maskTexture, mat);
    }
    return mat;
}

/**
 * 3D 防具用共有マテリアル（フォールバック無地防具用）
 */
export function getArmorGlintMaterial() {
    if (!_armorGlintMaterial) {
        _armorGlintMaterial = createGlintShaderMaterial(ARMOR_GLINT_RGB, 1.0, null, THREE.FrontSide);
    }
    return _armorGlintMaterial;
}

/**
 * アルファ抜き防具テクスチャ用マテリアル（ヘルメット顔面や袖・足首の透明部分を1px単位でdiscard）
 */
export function getMaskedArmorGlintMaterial(maskTexture) {
    if (!maskTexture) return getArmorGlintMaterial();
    let mat = _maskedArmorGlintCache.get(maskTexture);
    if (!mat) {
        mat = createGlintShaderMaterial(ARMOR_GLINT_RGB, 1.0, maskTexture, THREE.DoubleSide);
        _maskedArmorGlintCache.set(maskTexture, mat);
    }
    return mat;
}

/**
 * animate() から毎フレーム1回呼ぶだけで全 3D エンチャントオーラのスクロールを一括更新
 */
export function updateEnchantGlintTime(nowMs = performance.now()) {
    _sharedTimeUniform.value = nowMs * 0.001;
}

/**
 * 2D UI 用に enchanted_item_glint.png へ Java 1.10 の (rgb * 0x8040CC)^2 発色を1回だけ焼き込み、
 * CSS 変数 --mc-glint-tex へセットする（以後は GPU コンポジタのみで 60-120FPS 駆動）
 */
function loadTintedUiGlintTexture(src, onFail = null) {
    const img = new Image();
    img.onload = () => {
        try {
            const w = img.naturalWidth || img.width || 128;
            const h = img.naturalHeight || img.height || 128;
            const c = document.createElement("canvas");
            c.width = w;
            c.height = h;
            const ctx = c.getContext("2d");
            ctx.drawImage(img, 0, 0, w, h);
            const imgData = ctx.getImageData(0, 0, w, h);
            const d = imgData.data;
            const rTint = ITEM_GLINT_RGB[0];
            const gTint = ITEM_GLINT_RGB[1];
            const bTint = ITEM_GLINT_RGB[2];
            for (let i = 0; i < d.length; i += 4) {
                const rr = (d[i] / 255) * rTint;
                const gg = (d[i + 1] / 255) * gTint;
                const bb = (d[i + 2] / 255) * bTint;
                // GL_SRC_COLOR の二乗カーブを焼き込み、暗部の濁りを完全除去
                d[i] = Math.min(255, Math.round(rr * rr * 255));
                d[i + 1] = Math.min(255, Math.round(gg * gg * 255));
                d[i + 2] = Math.min(255, Math.round(bb * bb * 255));
                d[i + 3] = 255;
            }
            ctx.putImageData(imgData, 0, 0);
            const url = c.toDataURL("image/png");
            document.documentElement.style.setProperty("--mc-glint-tex", `url("${url}")`);
        } catch (_) {
            document.documentElement.style.setProperty("--mc-glint-tex", `url("${src}")`);
        }
    };
    img.onerror = () => {
        if (typeof onFail === "function") onFail();
    };
    img.src = src;
}

/**
 * インベントリ・ホットバー・コンテナ共通の Java 1.10 エンチャントオーラ CSS を1回だけ注入
 */
export function ensureUiGlintStyles() {
    if (_uiGlintInitialized) return;
    _uiGlintInitialized = true;

    if (!document.getElementById("mc-java-glint-style")) {
        const st = document.createElement("style");
        st.id = "mc-java-glint-style";
        st.textContent = `
            @keyframes mc-java-glint-p1 {
                from { background-position: 0px 0px; }
                to   { background-position: 64px 0px; }
            }
            @keyframes mc-java-glint-p2 {
                from { background-position: 0px 0px; }
                to   { background-position: -64px 0px; }
            }
            .mc-glint-overlay {
                position: absolute;
                left: 50%;
                top: 50%;
                transform: translate(-50%, -50%);
                pointer-events: none;
                overflow: hidden;
                z-index: 1;
                mix-blend-mode: screen;
                mix-blend-mode: plus-lighter;
                -webkit-mask-repeat: no-repeat;
                mask-repeat: no-repeat;
                -webkit-mask-position: center;
                mask-position: center;
                -webkit-mask-size: contain;
                mask-size: contain;
            }
            .mc-glint-overlay::before,
            .mc-glint-overlay::after {
                content: "";
                position: absolute;
                left: -70%;
                top: -70%;
                width: 240%;
                height: 240%;
                background-image: var(--mc-glint-tex, url("${ENCHANT_GLINT_TEXTURE_PATH}"));
                background-repeat: repeat;
                background-size: 64px 64px;
                will-change: background-position;
                pointer-events: none;
            }
            .mc-glint-overlay::before {
                transform: rotate(-50deg);
                animation: mc-java-glint-p1 3s linear infinite;
            }
            .mc-glint-overlay::after {
                transform: rotate(10deg);
                mix-blend-mode: screen;
                mix-blend-mode: plus-lighter;
                animation: mc-java-glint-p2 4.873s linear infinite;
            }
            .hotbar-item > .mc-glint-overlay {
                width: 34px;
                height: 34px;
            }
            .inventory-item {
                position: relative;
            }
            .inv-slot > .mc-glint-overlay,
            .inventory-item > .mc-glint-overlay {
                width: 38px;
                height: 38px;
                max-width: 86%;
                max-height: 86%;
            }
            .mc-slot > .mc-glint-overlay {
                width: 80%;
                height: 80%;
            }
            #inv-cursor-item > .mc-glint-overlay,
            #mc-container-cursor > .mc-glint-overlay {
                width: 36px;
                height: 36px;
            }
            .slot-count,
            .mc-slot-count,
            .slot-durability-bar,
            .mc-durability-bar {
                z-index: 2;
            }
        `;
        document.head.appendChild(st);
    }

    loadTintedUiGlintTexture(ENCHANT_GLINT_TEXTURE_PATH, () => {
        loadTintedUiGlintTexture(FALLBACK_GLINT_TEXTURE_PATH);
    });
}

function getMaskUrlForCanvas(canvas) {
    if (!canvas) return "";
    const cached = _canvasMaskUrlCache.get(canvas);
    if (cached !== undefined) return cached;
    try {
        const url = `url("${canvas.toDataURL("image/png")}")`;
        _canvasMaskUrlCache.set(canvas, url);
        return url;
    } catch (_) {
        return "";
    }
}

/**
 * スロット内のアイコン <canvas> のシルエットへぴったり切り抜いた Java 1.10 オーラを同期する
 */
export function syncSlotGlintOverlay(slotEl, enchanted, iconCanvas = null) {
    if (!slotEl) return;
    let overlay = slotEl.querySelector(":scope > .mc-glint-overlay");
    if (!enchanted) {
        if (overlay) overlay.remove();
        return;
    }

    const canvas = iconCanvas || slotEl.querySelector(":scope > canvas");
    if (!canvas) return;

    const maskUrl = getMaskUrlForCanvas(canvas);
    if (!maskUrl) return;

    if (!overlay) {
        overlay = document.createElement("div");
        overlay.className = "mc-glint-overlay";
        if (canvas.nextSibling) {
            slotEl.insertBefore(overlay, canvas.nextSibling);
        } else {
            slotEl.appendChild(overlay);
        }
    }

    if (overlay.dataset.maskUrl !== maskUrl) {
        overlay.dataset.maskUrl = maskUrl;
        overlay.style.webkitMaskImage = maskUrl;
        overlay.style.maskImage = maskUrl;
    }
}