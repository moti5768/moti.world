"use strict";
import * as THREE from '../build/three.module.js';
import { isTgaPath, decodeTgaToCanvas } from '../blocks/materials.js';
import { ensureUiGlintStyles, syncSlotGlintOverlay } from '../blocks/enchant_glint.js';
import {
    cloneEnchantments,
    hasEnchantments,
    formatEnchantmentsTooltip,
    getEnchantmentLevel,
    rollUnbreakingConsumesDurability,
    isItemStackableWith
} from '../world/enchantment_engine.js';

/* ======================================================
   【インベントリ・36スロット持ち物・クラフト・ホットバー統合UI】(ui/inventory_ui.js)
   - 2D / 3D / 専用 itemIcon プレビュー生成と32bitハッシュキャッシュ
   - クリエイティブカタログ ＋ サバイバル 36 スロット（メイン27＋ホットバー9）
   - アイテム個数の数値表示（HUDホットバー／持ち物／クラフト／カーソル）
   - 2x2 / 3x3 クラフトグリッド ＆ レシピ一覧ワンクリック配置
   ====================================================== */

const INVENTORY_TABS = [
    { id: "all", label: "すべて" },
    { id: "building", label: "建築" },
    { id: "natural", label: "自然" },
    { id: "tools", label: "道具・素材" },
    { id: "redstone", label: "レッドストーン" },
    { id: "functional", label: "機能" },
    { id: "mobs", label: "モブ" },
    { id: "survival", label: "持ち物・クラフト" }
];
const NATURAL_FALLBACK_NAMES = new Set([
    "grass_block", "dirt", "sand", "sandstone", "snow", "gravel"
]);
const FUNCTIONAL_FALLBACK_NAMES = new Set(["torch", "glowstone"]);
const BUILDING_EXTRA_NAMES = new Set(["sandstone", "glowstone"]);

const HOTBAR_ICON_SIZE_PX = "34px";
const INVENTORY_ICON_SIZE_PX = "38px";
const MAX_STACK_SIZE = 64;
const DEFAULT_GRASS_HEX = 0x91BD59;
const DEFAULT_FOLIAGE_HEX = 0x77AB2F;
const DEFAULT_WATER_HEX = 0x3F76E4;

const _grayscaleImgCache = new WeakMap();
let _grayCheckCanvas = null;
let _grayCheckCtx = null;

function isImageGrayscale(img) {
    if (!img) return false;
    const cached = _grayscaleImgCache.get(img);
    if (cached !== undefined) return cached;

    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    if (w <= 0 || h <= 0) return false;

    try {
        if (!_grayCheckCanvas) {
            _grayCheckCanvas = document.createElement("canvas");
            _grayCheckCanvas.width = 16;
            _grayCheckCanvas.height = 16;
            _grayCheckCtx = _grayCheckCanvas.getContext("2d");
        }
        if (!_grayCheckCtx) return false;

        _grayCheckCtx.imageSmoothingEnabled = false;
        _grayCheckCtx.clearRect(0, 0, 16, 16);
        const srcH = (h > w && (h % w) === 0) ? w : h;
        _grayCheckCtx.drawImage(img, 0, 0, w, srcH, 0, 0, 16, 16);

        const data = _grayCheckCtx.getImageData(0, 0, 16, 16).data;
        let opaquePixels = 0;
        let maxChroma = 0;
        for (let i = 0; i < data.length; i += 4) {
            if (data[i + 3] < 128) continue;
            opaquePixels++;
            const diff = Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]);
            if (diff > maxChroma) maxChroma = diff;
        }
        const result = (opaquePixels > 0 && maxChroma <= 12);
        _grayscaleImgCache.set(img, result);
        return result;
    } catch (_) {
        return false;
    }
}

function resolvePreviewTintHex(cfg, maskedMeta, origMat, img, faceIdx = -1) {
    if (origMat && origMat.color && origMat.color.getHex() !== 0xffffff) {
        return origMat.color.getHex();
    }
    if (cfg && typeof cfg.resolveStateVisual === "function") {
        const vis = cfg.resolveStateVisual(maskedMeta);
        const visHex = vis?.color ?? vis?.defaultColor;
        if (typeof visHex === "number" && visHex !== 0xffffff) return visHex;
    }
    const variant = (cfg && cfg._compiledVariants) ? cfg._compiledVariants[maskedMeta] : null;
    if (variant && variant.defaultColor !== undefined && variant.defaultColor !== 0xffffff) {
        return variant.defaultColor;
    }
    if (cfg && cfg.defaultColor !== undefined && cfg.defaultColor !== 0xffffff) {
        return cfg.defaultColor;
    }

    const shaderBiomeMode = origMat?.userData?.shaderUniforms?.biomeTintMode;
    if (shaderBiomeMode !== undefined && shaderBiomeMode !== 1) {
        return 0xffffff;
    }

    const matBiomeTint = origMat?.userData?.biomeTint || origMat?.userData?.tintType || null;
    let cfgBiomeTint = cfg?.biomeTint || (cfg?.geometryType === "leaves" ? "foliage" : null);
    if (!matBiomeTint && (cfg?.sideOverlay || cfg?.name === "grass_block") && faceIdx >= 0 && faceIdx !== 2) {
        cfgBiomeTint = null;
    }

    const biomeTint = matBiomeTint || cfgBiomeTint;
    if (biomeTint) {
        if (matBiomeTint || (img ? isImageGrayscale(img) : (cfg?.geometryType === "leaves" || biomeTint === "water"))) {
            if (biomeTint === "water") return DEFAULT_WATER_HEX;
            return (biomeTint === "foliage") ? DEFAULT_FOLIAGE_HEX : DEFAULT_GRASS_HEX;
        }
    }
    return 0xffffff;
}

function createCanvas(size) {
    return Object.assign(document.createElement("canvas"), { width: size, height: size });
}

function getPreviewHash(id, size, type) {
    return (id << 16) | (size << 8) | type;
}

function resolveBlockCreativeTabs(cfg) {
    if (cfg.creativeTab) {
        return Array.isArray(cfg.creativeTab) ? cfg.creativeTab : [cfg.creativeTab];
    }

    const tabs = [];
    const name = cfg.name || "";
    const gType = cfg.geometryType || "cube";

    const hasRedstoneRole = typeof cfg.redstoneRole === "string" &&
        cfg.redstoneRole.length > 0 &&
        cfg.redstoneRole !== "none";

    if (
        hasRedstoneRole ||
        cfg.redstoneDevice === true ||
        cfg.redstonePowerOutput > 0 ||
        cfg.isStickyPiston === true
    ) {
        tabs.push("redstone");
    }

    if (
        cfg.blockEntityType ||
        cfg.isLadder === true ||
        FUNCTIONAL_FALLBACK_NAMES.has(name) ||
        cfg.redstoneRole === "door" ||
        cfg.redstoneRole === "trapdoor"
    ) {
        tabs.push("functional");
    }

    if (
        gType === "cross" ||
        gType === "water" ||
        gType === "leaves" ||
        cfg.isLog === true ||
        NATURAL_FALLBACK_NAMES.has(name) ||
        name.endsWith("_ore")
    ) {
        tabs.push("natural");
    }

    if (tabs.length === 0 || BUILDING_EXTRA_NAMES.has(name)) {
        tabs.push("building");
    }

    return tabs;
}

/**
 * playerData 未注入時用の軽量フォールバックストア（段階移行中の安全性保証）
 */
function createFallbackInventoryStore() {
    const inv = new Array(36).fill(null);
    return {
        data: { inventory: inv, selectedItemSlot: 0, gameMode: 1 },
        getSlot(i) {
            const it = inv[i];
            return (it && it.key && it.count > 0) ? it : null;
        },
        setSlot(i, key, count = 1) {
            if (i < 0 || i >= 36) return null;
            if (!key || count <= 0) {
                inv[i] = null;
                return null;
            }
            inv[i] = { id: `minecraft:${key.toLowerCase()}`, key, count: Math.min(MAX_STACK_SIZE, count | 0) };
            return inv[i];
        },
        clearSlot(i) {
            if (i >= 0 && i < 36) inv[i] = null;
        },
        addItem(key, count = 1) {
            let rem = Math.max(0, count | 0);
            const init = rem;
            for (let i = 0; i < 36 && rem > 0; i++) {
                if (inv[i] && inv[i].key === key && inv[i].count < MAX_STACK_SIZE) {
                    const put = Math.min(MAX_STACK_SIZE - inv[i].count, rem);
                    inv[i].count += put;
                    rem -= put;
                }
            }
            for (let i = 0; i < 36 && rem > 0; i++) {
                if (!inv[i]) {
                    const put = Math.min(MAX_STACK_SIZE, rem);
                    this.setSlot(i, key, put);
                    rem -= put;
                }
            }
            return { added: init - rem, remaining: rem };
        },
        consumeSlot(i, amount = 1) {
            const cur = this.getSlot(i);
            if (!cur) return 0;
            const take = Math.min(cur.count, Math.max(0, amount | 0));
            cur.count -= take;
            if (cur.count <= 0) inv[i] = null;
            return take;
        },
        countItem(key) {
            let t = 0;
            for (let i = 0; i < 36; i++) {
                if (inv[i] && inv[i].key === key) t += inv[i].count;
            }
            return t;
        },
        takeItem(key, amount = 1) {
            let need = Math.max(0, amount | 0);
            if (this.countItem(key) < need) return 0;
            let taken = 0;
            for (let pass = 0; pass < 2 && need > 0; pass++) {
                const s = pass === 0 ? 9 : 0;
                const e = pass === 0 ? 36 : 9;
                for (let i = s; i < e && need > 0; i++) {
                    if (inv[i] && inv[i].key === key) {
                        const sub = Math.min(inv[i].count, need);
                        inv[i].count -= sub;
                        if (inv[i].count <= 0) inv[i] = null;
                        taken += sub;
                        need -= sub;
                    }
                }
            }
            return taken;
        }
    };
}

export function createInventoryUI(deps) {
    const {
        BLOCK_CONFIG,
        BLOCK_TYPES,
        getBlockConfiguration,
        getBlockGeometry,
        getBlockMaterialsFast,
        idToKey,
        keyToId,
        playerData = null,
        recipeEngine = null,
        getTextureAnimator = null,
        getGameMode = null,
        onActiveBlockChanged = null,
        onOpenChanged = null,
        onDropOverflow = null
    } = deps;

    const store = playerData || createFallbackInventoryStore();

    let activeBlockType = 0;
    let selectedHotbarIndex = 0;
    let isOpen = false;
    let activeInventoryTab = "all";

    // サバイバル＆クラフト UI 状態（タッチ画面付きPCはマウス優先、スマホ/タブレットのみタッチ優先）
    const isTouchPrimary = !!(
        (window.matchMedia && window.matchMedia("(pointer: coarse)").matches) ||
        ("ontouchstart" in window && !window.matchMedia?.("(pointer: fine)").matches)
    );
    let craftingGridSize = 2; // 2 (2x2) | 3 (3x3)
    let isCraftingTableSession = false;
    let craftingSlots = new Array(9).fill(null); // [{ key, count } | null]
    let currentCraftMatch = null;
    let cursorItem = null; // { key, count } | null
    let recipeBookOpen = false;
    let touchMode = isTouchPrimary ? "swap" : "normal"; // "normal" | "swap" | "one" | "half" | "quick"
    let selectedSlot = null; // { el, kind, getFn, setFn, slotIdx }
    let lastTouchTapTime = 0;

    const slotRegistry = new WeakMap();
    const dragState = {
        active: false,
        isTouch: false,
        mode: "one",          // "one" | "even"
        sourceSlot: null,
        originItem: null,
        distributableCount: 0,
        keepInSource: 0,
        slots: [],
        slotSet: new Set()
    };
    let lastLeftClickTime = 0;
    let lastLeftClickEl = null;

    const inventoryEntries = [];
    const imageCache = new Map();
    const previewCache = new Map();

    // ツールチップ管理
    let tooltipEl = null;
    let lastMouseX = 0;
    let lastMouseY = 0;

    // 3Dプレビュー用オフスクリーン描画リソース
    let shared3DCanvas = null;
    let sharedRenderer = null;
    let sharedScene = null;
    let sharedLight = null;
    let sharedCamera = null;
    const _previewBox = new THREE.Box3();
    const _previewCenter = new THREE.Vector3();
    const _previewOrigin = new THREE.Vector3(0, 0, 0);

    function isSurvivalMode() {
        const mode = (typeof getGameMode === "function") ? getGameMode() : (store.data?.gameMode ?? 1);
        return mode === 0; // GAME_MODES.SURVIVAL
    }

    function ensure3DPreviewContext() {
        if (sharedRenderer) return;
        shared3DCanvas = createCanvas(64);
        shared3DCanvas.style.display = "none";
        document.body.appendChild(shared3DCanvas);

        sharedRenderer = new THREE.WebGLRenderer({
            canvas: shared3DCanvas,
            alpha: true,
            antialias: false,
            stencil: false,
            powerPreference: "low-power"
        });
        sharedRenderer.debug.checkShaderErrors = false;
        sharedRenderer.setSize(64, 64);
        sharedRenderer.setClearColor(0x000000, 0);

        sharedScene = new THREE.Scene();
        sharedScene.add(new THREE.AmbientLight(0xffffff, 0.6));
        sharedLight = new THREE.DirectionalLight(0xffffff, 0.8);
        sharedLight.position.set(5, 5, 5);
        sharedScene.add(sharedLight);

        sharedCamera = new THREE.OrthographicCamera(-2, 2, 2, -2, 0.1, 100);
        sharedCamera.position.set(2, 2, 2);
        sharedCamera.lookAt(0, 0, 0);
    }

    function loadImage(src) {
        if (imageCache.has(src)) return Promise.resolve(imageCache.get(src));
        if (isTgaPath(src)) {
            return fetch(src)
                .then((res) => {
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    return res.arrayBuffer();
                })
                .then((buf) => {
                    const canvas = decodeTgaToCanvas(buf);
                    imageCache.set(src, canvas);
                    return canvas;
                });
        }
        return new Promise((res, rej) => {
            const img = new Image();
            img.onload = () => {
                imageCache.set(src, img);
                res(img);
            };
            img.onerror = rej;
            img.src = src;
        });
    }

    function create2DPreview({ id, textures = {}, previewTexture = null, previewOptions = {} }, size) {
        const cfg = getBlockConfiguration(id);
        const src = previewTexture || textures.all || textures.side || textures.top;
        const { x = 0, y = 0 } = previewOptions.offset || {};

        // animated 指定のある 2D アイテム（炎など）は TextureAnimator へ登録して毎 tick アニメーション再生
        const anim = (typeof getTextureAnimator === "function") ? getTextureAnimator() : null;
        if (anim && cfg && cfg.animated && src) {
            const animCfg = (cfg.animated === true) ? {} : cfg.animated;
            const animTexPath = animCfg.texture || src;
            const pMeta = (cfg.previewState !== null && cfg.previewState !== undefined)
                ? cfg.previewState
                : (cfg.defaultState ?? 0);
            const maskedMeta = pMeta & (cfg.stateMask ?? 0xFFF);
            const tintHex = resolvePreviewTintHex(cfg, maskedMeta, null, null, -1);

            const animCanvas = createCanvas(size);
            animCanvas.style.imageRendering = "pixelated";
            anim.registerCanvas(animCanvas, animTexPath, animCfg, tintHex, x, y);
            return animCanvas;
        }

        const hashKey = getPreviewHash(id, size, 0);

        if (previewCache.has(hashKey)) {
            const cached = previewCache.get(hashKey);
            const clone = createCanvas(size);
            clone.style.imageRendering = "pixelated";
            const cCtx = clone.getContext("2d");
            cCtx.imageSmoothingEnabled = false;
            cCtx.drawImage(cached, 0, 0);
            return clone;
        }

        const canvas = createCanvas(size);
        canvas.style.imageRendering = "pixelated";
        const ctx = canvas.getContext("2d");
        ctx.imageSmoothingEnabled = false;

        const drawErrorPattern = (context, s) => {
            const half = s / 2;
            context.fillStyle = "#FF00FF";
            context.fillRect(0, 0, half, half);
            context.fillRect(half, half, half, half);
            context.fillStyle = "#000000";
            context.fillRect(half, 0, half, half);
            context.fillRect(0, half, half, half);
        };

        if (!src) {
            drawErrorPattern(ctx, size);
            const cacheCanvas = createCanvas(size);
            cacheCanvas.getContext("2d").drawImage(canvas, 0, 0);
            previewCache.set(hashKey, cacheCanvas);
            return canvas;
        }

        loadImage(src).then((img) => {
            ctx.clearRect(0, 0, size, size);
            if (img.height > img.width && (img.height % img.width) === 0) {
                ctx.drawImage(img, 0, 0, img.width, img.width, x, y, size, size);
            } else {
                ctx.drawImage(img, x, y, size, size);
            }

            const pMeta = (cfg && cfg.previewState !== null && cfg.previewState !== undefined)
                ? cfg.previewState
                : (cfg?.defaultState ?? 0);
            const maskedMeta = pMeta & (cfg?.stateMask ?? 0xFFF);
            const tintHex = resolvePreviewTintHex(cfg, maskedMeta, null, img, -1);

            if (tintHex !== 0xffffff) {
                const tr = (tintHex >> 16) & 255;
                const tg = (tintHex >> 8) & 255;
                const tb = tintHex & 255;
                const imgData = ctx.getImageData(0, 0, size, size);
                const d = imgData.data;
                for (let p = 0; p < d.length; p += 4) {
                    if (d[p + 3] === 0) continue;
                    d[p] = (d[p] * tr) / 255;
                    d[p + 1] = (d[p + 1] * tg) / 255;
                    d[p + 2] = (d[p + 2] * tb) / 255;
                }
                ctx.putImageData(imgData, 0, 0);
            }

            const cacheCanvas = createCanvas(size);
            cacheCanvas.getContext("2d").drawImage(canvas, 0, 0);
            previewCache.set(hashKey, cacheCanvas);
        }).catch(() => {
            drawErrorPattern(ctx, size);
            const cacheCanvas = createCanvas(size);
            cacheCanvas.getContext("2d").drawImage(canvas, 0, 0);
            previewCache.set(hashKey, cacheCanvas);
        });

        drawErrorPattern(ctx, size);
        return canvas;
    }

    async function create3DPreview({ id, previewOptions = {}, geometryType }, size) {
        const hashKey = getPreviewHash(id, size, 1);

        if (previewCache.has(hashKey)) {
            const cached = previewCache.get(hashKey);
            const clone = createCanvas(size);
            clone.getContext("2d").drawImage(cached, 0, 0);
            return clone;
        }

        ensure3DPreviewContext();

        const previewCanvas = createCanvas(size);
        previewCanvas.style.imageRendering = "pixelated";

        if (sharedRenderer.domElement.width !== size || sharedRenderer.domElement.height !== size) {
            sharedRenderer.setSize(size, size);
        }

        const cfg = getBlockConfiguration(id);
        if (!cfg) return previewCanvas;

        const previewMeta = (cfg.previewState !== null && cfg.previewState !== undefined)
            ? cfg.previewState
            : (cfg.defaultState ?? 0);
        const maskedMeta = previewMeta & (cfg.stateMask ?? 0xFFF);
        const sharedGeom = getBlockGeometry(cfg.previewGeometryType || cfg.geometryType, cfg, maskedMeta);
        const sharedMats = getBlockMaterialsFast(id, maskedMeta);
        if (!sharedGeom || !sharedMats) return previewCanvas;

        const originalMaterials = Array.isArray(sharedMats) ? sharedMats : [sharedMats];
        const previewMaterials = originalMaterials.map((m) => new THREE.MeshBasicMaterial({
            map: m.map || null,
            color: m.color ? m.color.clone() : 0xffffff,
            side: THREE.FrontSide,
            transparent: m.transparent || false,
            opacity: m.opacity !== undefined ? m.opacity : 1,
            alphaTest: m.alphaTest || 0
        }));

        const mesh = new THREE.Mesh(
            sharedGeom,
            Array.isArray(sharedMats) ? previewMaterials : previewMaterials[0]
        );
        mesh.position.copy(_previewOrigin);

        try {
            const loadPromises = previewMaterials
                .map((m) => m.map)
                .filter((map) => map && !(map.image && map.image.complete))
                .map((map) => new Promise((resolve) => {
                    let waited = 0;
                    const checkLoaded = () => {
                        if ((map.image && map.image.complete) || waited > 3000) resolve();
                        else {
                            waited += 10;
                            setTimeout(checkLoaded, 10);
                        }
                    };
                    checkLoaded();
                }));
            await Promise.all(loadPromises);

            for (let i = 0; i < previewMaterials.length; i++) {
                const pMat = previewMaterials[i];
                const origMat = originalMaterials[i];
                const map = pMat.map;
                if (map && !map.isCanvasTexture) {
                    map.magFilter = THREE.NearestFilter;
                    map.minFilter = THREE.NearestMipmapNearestFilter;
                    map.generateMipmaps = true;
                    map.needsUpdate = true;
                }
                const faceTint = resolvePreviewTintHex(cfg, maskedMeta, origMat, map?.image || null, i);
                if (faceTint !== 0xffffff && (!origMat?.color || origMat.color.getHex() === 0xffffff)) {
                    pMat.color.setHex(faceTint);
                }
            }

            sharedLight.position.set(10, 10, 10);
            sharedLight.intensity = 0.8;
            sharedCamera.position.set(2, 2, 2);
            sharedCamera.lookAt(0, 0, 0);
            sharedCamera.updateProjectionMatrix();

            sharedScene.add(mesh);

            const rot = previewOptions.rotation || { x: 0, y: 0, z: 0 };
            mesh.rotation.set(
                THREE.MathUtils.degToRad(rot.x),
                THREE.MathUtils.degToRad(rot.y),
                THREE.MathUtils.degToRad(rot.z)
            );

            mesh.scale.setScalar(previewOptions.scale || 1);
            if (geometryType === "stairs") {
                mesh.scale.x *= -1;
            }

            mesh.position.set(0, 0, 0);
            mesh.updateMatrixWorld(true);
            _previewBox.setFromObject(mesh);
            _previewBox.getCenter(_previewCenter);
            mesh.position.sub(_previewCenter);

            if (previewOptions.offset) {
                mesh.position.x += previewOptions.offset.x || 0;
                mesh.position.y += previewOptions.offset.y || 0;
                mesh.position.z += previewOptions.offset.z || 0;
            }

            sharedRenderer.render(sharedScene, sharedCamera);

            const cacheCanvas = createCanvas(size);
            cacheCanvas.getContext("2d").drawImage(shared3DCanvas, 0, 0, size, size);
            previewCache.set(hashKey, cacheCanvas);

            const resultCanvas = createCanvas(size);
            resultCanvas.getContext("2d").drawImage(cacheCanvas, 0, 0);
            return resultCanvas;
        } finally {
            sharedScene.remove(mesh);
            mesh.geometry = null;
            mesh.material = null;
            for (let i = 0; i < previewMaterials.length; i++) {
                previewMaterials[i].dispose();
            }
        }
    }

    function tintLayerToNativeCanvas(img, tintHex) {
        const w = img.naturalWidth || img.width || 16;
        const h = img.naturalHeight || img.height || 16;
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        const cCtx = c.getContext("2d");
        cCtx.imageSmoothingEnabled = false;
        cCtx.clearRect(0, 0, w, h);
        cCtx.drawImage(img, 0, 0, w, h);

        if (typeof tintHex === "number" && tintHex !== 0xffffff) {
            const tr = (tintHex >> 16) & 255;
            const tg = (tintHex >> 8) & 255;
            const tb = tintHex & 255;
            const imgData = cCtx.getImageData(0, 0, w, h);
            const d = imgData.data;
            for (let p = 0; p < d.length; p += 4) {
                if (d[p + 3] === 0) continue;
                d[p] = (d[p] * tr) / 255;
                d[p + 1] = (d[p + 1] * tg) / 255;
                d[p + 2] = (d[p + 2] * tb) / 255;
                d[p + 3] = 255;
            }
            cCtx.putImageData(imgData, 0, 0);
        }
        return c;
    }

    async function createItemIconPreview(config, size) {
        const rawIcon = config.itemIcon;
        if (!rawIcon) return null;

        const iconCfg = (typeof rawIcon === "string") ? { texture: rawIcon } : rawIcon;
        if (!iconCfg || !iconCfg.texture) return null;

        const hashKey = getPreviewHash(config.id, size, 2);
        if (previewCache.has(hashKey)) {
            const cached = previewCache.get(hashKey);
            const clone = createCanvas(size);
            clone.style.imageRendering = "pixelated";
            const cCtx = clone.getContext("2d");
            cCtx.imageSmoothingEnabled = false;
            cCtx.drawImage(cached, 0, 0);
            return clone;
        }

        try {
            const [img, overlayImg] = await Promise.all([
                loadImage(iconCfg.texture),
                iconCfg.overlay ? loadImage(iconCfg.overlay).catch(() => null) : Promise.resolve(null)
            ]);

            let baseTintHex = 0xffffff;
            if (typeof iconCfg.color === "number") {
                baseTintHex = iconCfg.color;
            } else if (iconCfg.tint === true) {
                const pMeta = (config.previewState !== null && config.previewState !== undefined)
                    ? config.previewState
                    : (config.defaultState ?? 0);
                const maskedMeta = pMeta & (config.stateMask ?? 0xFFF);
                baseTintHex = resolvePreviewTintHex(config, maskedMeta, null, img, -1);
            }

            const composed = tintLayerToNativeCanvas(img, baseTintHex);
            if (overlayImg) {
                const overTintHex = (typeof iconCfg.overlayColor === "number") ? iconCfg.overlayColor : 0xffffff;
                const overLayer = tintLayerToNativeCanvas(overlayImg, overTintHex);
                const bCtx = composed.getContext("2d");
                bCtx.imageSmoothingEnabled = false;
                bCtx.drawImage(overLayer, 0, 0, composed.width, composed.height);
            }

            const canvas = createCanvas(size);
            canvas.style.imageRendering = "pixelated";
            const ctx = canvas.getContext("2d");
            ctx.imageSmoothingEnabled = false;

            const { x = 0, y = 0 } = iconCfg.offset || {};
            ctx.clearRect(0, 0, size, size);
            ctx.drawImage(composed, x, y, size, size);

            const cacheCanvas = createCanvas(size);
            cacheCanvas.getContext("2d").drawImage(canvas, 0, 0);
            previewCache.set(hashKey, cacheCanvas);
            return canvas;
        } catch (e) {
            return null;
        }
    }

    async function createItemPreview(blockConfig, size) {
        const config = getBlockConfiguration(blockConfig.id);
        if (!config) return createCanvas(size);

        if (config.itemIcon) {
            const iconCanvas = await createItemIconPreview(config, size);
            if (iconCanvas) return iconCanvas;
        }
        return config.previewType === "2D"
            ? create2DPreview(config, size)
            : await create3DPreview(config, size);
    }

    const createInventoryItemPreview = (blockConfig) => createItemPreview(blockConfig, 40);
    const createHotbarItemPreview = (blockConfig) => createItemPreview(blockConfig, 64);

    // --- DOM 要素参照 ---
    const inventoryContainer = document.getElementById("inventory-container");
    const inventoryPanelEl = document.getElementById("inventory-panel");
    const inventoryTabsEl = document.getElementById("inventory-tabs");
    const inventoryModeTitleEl = document.getElementById("inventory-mode-title");
    const creativeCatalogEl = document.getElementById("inventory");
    const survivalViewEl = document.getElementById("survival-inventory-view");
    const mainInvGridEl = document.getElementById("player-main-inventory");
    const hotbarInvGridEl = document.getElementById("player-hotbar-inventory");
    const armorSlotsPanelEl = document.getElementById("armor-slots-panel");
    const armorSlotsGridEl = document.getElementById("player-armor-slots");
    const armorDefenseBadgeEl = document.getElementById("armor-defense-badge");
    const craftingGridEl = document.getElementById("crafting-grid");
    const craftingOutputEl = document.getElementById("crafting-output-slot");
    const craftGridBadgeEl = document.getElementById("craft-grid-badge");
    const btnRecipeBookToggle = document.getElementById("btn-recipe-book-toggle");
    const recipeBookPanelEl = document.getElementById("recipe-book-panel");
    const recipeBookListEl = document.getElementById("recipe-book-list");
    const cursorItemEl = document.getElementById("inv-cursor-item");
    const inventoryHeaderEl = document.getElementById("inventory-header");
    const btnInventoryCloseEl = document.getElementById("btn-inventory-close");
    let invActionControlsEl = null;
    let invTouchModesEl = null;
    let invTrashBtnEl = null;

    // ホットバー(z-index: 5001)より手前にカーソル保持アイテムを表示するため body 直下へ配置
    if (cursorItemEl && cursorItemEl.parentElement !== document.body) {
        document.body.appendChild(cursorItemEl);
    }

    if (inventoryContainer) {
        inventoryContainer.style.display = "none";
        inventoryContainer.addEventListener("contextmenu", (e) => e.preventDefault());

        const handleOutsideDropOrClose = (isRightClick) => {
            // 1. PC: カーソル保持中のアイテムを UI 外クリックで投げ捨て (左=全数 / 右=1個)
            if (cursorItem && cursorItem.key && cursorItem.count > 0) {
                const bid = keyToId(cursorItem.key);
                const dropQty = isRightClick ? 1 : cursorItem.count;
                if (bid > 0 && typeof onDropOverflow === "function") {
                    onDropOverflow(bid, dropQty, cursorItem);
                }
                cursorItem.count -= dropQty;
                if (cursorItem.count <= 0) cursorItem = null;
                renderCursorItem();
                return;
            }

            // 2. スマホ: 緑枠で選択中スロットのアイテムを UI 外タップで投げ捨て
            if (selectedSlot && typeof selectedSlot.getFn === "function" && typeof selectedSlot.setFn === "function") {
                const src = selectedSlot.getFn();
                if (src && src.key && src.count > 0) {
                    const bid = keyToId(src.key);
                    const dropQty = (touchMode === "one") ? 1 : src.count;
                    if (bid > 0 && typeof onDropOverflow === "function") {
                        onDropOverflow(bid, dropQty, src);
                    }
                    const left = src.count - dropQty;
                    selectedSlot.setFn(left > 0 ? cloneItemWithDurability(src, left) : null);
                    if (left <= 0) clearTouchSelection();
                    refreshCraftingOutput();
                    syncAllInventoryViews();
                    return;
                }
                clearTouchSelection();
            }

            // 3. 何も掴んでいない・選択していない場合は UI を閉じる
            close();
        };

        inventoryContainer.addEventListener("touchend", (e) => {
            if (e.target !== inventoryContainer) return;
            e.preventDefault();
            e.stopPropagation();
            lastTouchTapTime = performance.now();
            handleOutsideDropOrClose(false);
        }, { passive: false });

        inventoryContainer.addEventListener("mousedown", (e) => {
            if (e.target !== inventoryContainer) return;
            if ((performance.now() - lastTouchTapTime) < 500) {
                e.preventDefault();
                return;
            }
            if (e.button !== 0 && e.button !== 2) return;
            e.preventDefault();
            e.stopPropagation();
            handleOutsideDropOrClose(e.button === 2);
        });
    }

    function clearTouchSelection() {
        if (selectedSlot && selectedSlot.el) {
            selectedSlot.el.classList.remove("touch-selected");
        }
        selectedSlot = null;
    }

    function ensureBedrockLayout() {
        if (!inventoryPanelEl || document.getElementById("inventory-body")) return;
        const bodyEl = document.createElement("div");
        bodyEl.id = "inventory-body";

        const mainContentEl = document.createElement("div");
        mainContentEl.id = "inventory-main-content";

        if (inventoryTabsEl) bodyEl.appendChild(inventoryTabsEl);
        if (creativeCatalogEl) mainContentEl.appendChild(creativeCatalogEl);
        if (survivalViewEl) mainContentEl.appendChild(survivalViewEl);
        bodyEl.appendChild(mainContentEl);

        inventoryPanelEl.appendChild(bodyEl);
    }

    function syncActionControlsVisibility() {
        if (!invActionControlsEl) return;
        const survival = isSurvivalMode();
        const showSurvivalView = isCraftingTableSession || survival || activeInventoryTab === "survival";
        if (invTouchModesEl) {
            invTouchModesEl.style.display = showSurvivalView ? "flex" : "none";
        }
        if (invTrashBtnEl) {
            invTrashBtnEl.style.display = survival ? "none" : "inline-flex";
        }
    }

    function ensureActionControls() {
        if (invActionControlsEl || !inventoryHeaderEl) return;
        invActionControlsEl = document.createElement("div");
        invActionControlsEl.id = "inv-action-controls";
        invActionControlsEl.className = "inv-action-controls";

        const modes = isTouchPrimary
            ? [
                ["swap", "入替"],
                ["one", "1個"],
                ["half", "半分"],
                ["quick", "即移動"]
            ]
            : [
                ["normal", "通常"],
                ["quick", "即移動"],
                ["one", "1個"],
                ["half", "半分"]
            ];

        invTouchModesEl = document.createElement("div");
        invTouchModesEl.className = "inv-touch-modes";
        for (let i = 0; i < modes.length; i++) {
            const [id, label] = modes[i];
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "inv-mode-btn" + (touchMode === id ? " active" : "");
            btn.dataset.invMode = id;
            btn.textContent = label;
            btn.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (touchMode === id) return;
                if (cursorItem && cursorItem.key && cursorItem.count > 0) {
                    returnItemToInventoryOrDrop(cursorItem.key, cursorItem.count, cursorItem.durability ?? null, cursorItem.enchantments ?? null, cursorItem);
                    cursorItem = null;
                    renderCursorItem();
                    syncAllInventoryViews();
                }
                touchMode = id;
                clearTouchSelection();
                const all = invTouchModesEl.querySelectorAll(".inv-mode-btn");
                for (let j = 0; j < all.length; j++) {
                    all[j].classList.toggle("active", all[j].dataset.invMode === touchMode);
                }
            });
            invTouchModesEl.appendChild(btn);
        }

        invTrashBtnEl = document.createElement("button");
        invTrashBtnEl.type = "button";
        invTrashBtnEl.id = "btn-inv-trash";
        invTrashBtnEl.className = "inv-trash-btn";
        invTrashBtnEl.textContent = "削除";
        invTrashBtnEl.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (isSurvivalMode()) return;
            if (cursorItem) {
                cursorItem = null;
                renderCursorItem();
                return;
            }
            if (selectedSlot && typeof selectedSlot.setFn === "function") {
                selectedSlot.setFn(null);
                clearTouchSelection();
                refreshCraftingOutput();
                syncAllInventoryViews();
                return;
            }
            store.clearSlot(selectedHotbarIndex);
            syncAllInventoryViews();
        });

        invActionControlsEl.appendChild(invTouchModesEl);
        invActionControlsEl.appendChild(invTrashBtnEl);
        if (btnInventoryCloseEl && btnInventoryCloseEl.parentElement === inventoryHeaderEl) {
            inventoryHeaderEl.insertBefore(invActionControlsEl, btnInventoryCloseEl);
        } else {
            inventoryHeaderEl.appendChild(invActionControlsEl);
        }
        syncActionControlsVisibility();
    }

    // --- ツールチップ ---
    function updateTooltipPosition(clientX, clientY) {
        if (!tooltipEl) return;
        const gap = 12;
        let x = clientX + gap;
        let y = clientY + gap;

        const tooltipWidth = tooltipEl.offsetWidth;
        if (x + tooltipWidth > window.innerWidth) {
            x = clientX - tooltipWidth - gap;
        }

        tooltipEl.style.left = x + "px";
        tooltipEl.style.top = y + "px";
    }

    function setTooltipContent(name, enchText = "", isCustomName = false) {
        if (!tooltipEl) return;
        tooltipEl.innerHTML = "";
        const titleEl = document.createElement("div");
        titleEl.textContent = name || "Unknown";
        titleEl.style.color = enchText ? "#55ffff" : "#ffffff";
        titleEl.style.fontWeight = "bold";
        if (isCustomName) titleEl.style.fontStyle = "italic";
        tooltipEl.appendChild(titleEl);

        if (enchText) {
            const lines = enchText.split("\n");
            for (let i = 0; i < lines.length; i++) {
                if (!lines[i]) continue;
                const lineEl = document.createElement("div");
                lineEl.textContent = lines[i];
                lineEl.style.color = "#c7a3ff";
                lineEl.style.fontSize = "11px";
                tooltipEl.appendChild(lineEl);
            }
        }
    }

    function updateTooltipInstant() {
        if (!tooltipEl || !isOpen) return;

        const targetEl = document.elementFromPoint(lastMouseX, lastMouseY);
        const itemEl = targetEl?.closest(".inventory-item, .inv-slot");

        if (itemEl && itemEl.dataset.blocktype) {
            const blockId = Number(itemEl.dataset.blocktype);
            const cfg = getBlockConfiguration(blockId);
            if (cfg) {
                const customName = itemEl.dataset.customName || "";
                setTooltipContent(customName || cfg.name || "Unknown", itemEl.dataset.enchText || "", customName.length > 0);
                tooltipEl.style.display = "block";
                updateTooltipPosition(lastMouseX, lastMouseY);
                return;
            }
        }
        tooltipEl.style.display = "none";
    }

    function attachTooltip(element, getBlockIdFn) {
        element.addEventListener("mouseenter", () => {
            if (!tooltipEl) return;
            const bid = typeof getBlockIdFn === "function" ? getBlockIdFn() : Number(getBlockIdFn);
            if (!bid) {
                tooltipEl.style.display = "none";
                return;
            }
            const cfg = getBlockConfiguration(bid);
            const customName = element.dataset.customName || "";
            setTooltipContent(customName || cfg?.name || "Unknown", element.dataset.enchText || "", customName.length > 0);
            tooltipEl.style.display = "block";
        });

        element.addEventListener("mouseleave", () => {
            if (!tooltipEl) return;
            tooltipEl.style.display = "none";
        });
    }

    function ensureTooltip() {
        if (tooltipEl) return;
        ensureUiGlintStyles();
        tooltipEl = document.createElement("div");
        tooltipEl.style.position = "fixed";
        tooltipEl.style.pointerEvents = "none";
        tooltipEl.style.padding = "5px 8px";
        tooltipEl.style.background = "rgba(16, 0, 24, 0.92)";
        tooltipEl.style.color = "#fff";
        tooltipEl.style.fontSize = "12px";
        tooltipEl.style.borderRadius = "4px";
        tooltipEl.style.whiteSpace = "nowrap";
        tooltipEl.style.zIndex = "9999";
        tooltipEl.style.display = "none";
        tooltipEl.style.border = "1px solid #6b38b5";
        document.body.appendChild(tooltipEl);

        if (!document.getElementById("mc-inv-drag-style")) {
            const st = document.createElement("style");
            st.id = "mc-inv-drag-style";
            st.textContent = `
                .inv-slot.drag-distribute-slot,
                .hotbar-item.drag-distribute-slot {
                    background: #9f9860 !important;
                    outline: 2px solid #ffee66 !important;
                    outline-offset: -2px;
                    z-index: 3;
                }
            `;
            document.head.appendChild(st);
        }

        document.addEventListener("mousemove", (e) => {
            lastMouseX = e.clientX;
            lastMouseY = e.clientY;
            if (cursorItemEl && cursorItem) {
                cursorItemEl.style.left = `${e.clientX}px`;
                cursorItemEl.style.top = `${e.clientY}px`;
            }
            if (isOpen && dragState.active && !dragState.isTouch) {
                const hitEl = document.elementFromPoint(e.clientX, e.clientY)?.closest(".inv-slot, .hotbar-item");
                if (hitEl) {
                    const meta = slotRegistry.get(hitEl);
                    if (meta) addSlotToDrag(meta);
                }
            }
            if (!tooltipEl || tooltipEl.style.display === "none") return;
            updateTooltipPosition(e.clientX, e.clientY);
        });

        document.addEventListener("mouseup", () => {
            if (dragState.active && !dragState.isTouch) {
                finishDragDistribution();
            }
        });
    }

    function getMaxStackForKey(key) {
        if (!key) return MAX_STACK_SIZE;
        const bid = keyToId(key);
        const cfg = bid > 0 ? getBlockConfiguration(bid) : null;
        return (cfg && Number.isInteger(cfg.maxStackSize) && cfg.maxStackSize > 0)
            ? cfg.maxStackSize
            : MAX_STACK_SIZE;
    }

    function getMaxDurabilityForKey(key) {
        if (!key) return 0;
        const bid = keyToId(key);
        const cfg = bid > 0 ? getBlockConfiguration(bid) : null;
        return (cfg && Number.isInteger(cfg.maxDurability) && cfg.maxDurability > 0)
            ? cfg.maxDurability
            : 0;
    }

    // Java Edition Item#getBarColor 準拠: HSV(ratio / 3, 1, 1) で緑(100%)→黄(50%)→赤(0%)
    function getDurabilityBarColor(ratio) {
        const clamped = Math.max(0, Math.min(1, ratio));
        const h = clamped * 2.0; // 0..2 (0:赤, 1:黄, 2:緑)
        const r = h <= 1.0 ? 255 : Math.round((2.0 - h) * 255);
        const g = h >= 1.0 ? 255 : Math.round(h * 255);
        return `rgb(${r},${g},0)`;
    }

    function updateSlotDurabilityBar(slotEl, key, durability) {
        const maxDur = getMaxDurabilityForKey(key);
        const showBar = maxDur > 0 && Number.isInteger(durability) && durability < maxDur;
        let bar = slotEl.querySelector(".slot-durability-bar");

        if (!showBar) {
            if (bar) bar.remove();
            return;
        }

        const ratio = Math.max(0, Math.min(1, durability / maxDur));
        if (!bar) {
            bar = document.createElement("div");
            bar.className = "slot-durability-bar";
            const fill = document.createElement("div");
            fill.className = "slot-durability-fill";
            bar.appendChild(fill);
            slotEl.appendChild(bar);
        }
        const fill = bar.firstElementChild;
        if (fill) {
            fill.style.width = `${Math.max(4, Math.round(ratio * 100))}%`;
            fill.style.background = getDurabilityBarColor(ratio);
        }
    }

    function cloneItemWithDurability(src, count) {
        if (!src || !src.key || count <= 0) return null;
        const out = { key: src.key, count };
        if (Number.isInteger(src.durability) && src.durability >= 0) {
            out.durability = src.durability;
        }
        const clonedEnch = cloneEnchantments(src.enchantments);
        if (clonedEnch) {
            out.enchantments = clonedEnch;
        }
        if (typeof src.customName === "string" && src.customName.length > 0) {
            out.customName = src.customName;
        }
        if (Number.isInteger(src.repairCost) && src.repairCost > 0) {
            out.repairCost = src.repairCost;
        }
        return out;
    }

    function writeStoreSlot(slotIdx, item) {
        if (!item || !item.key || item.count <= 0) {
            store.clearSlot(slotIdx);
            return;
        }
        const dur = (Number.isInteger(item.durability) && item.durability >= 0) ? item.durability : null;
        const ench = cloneEnchantments(item.enchantments);
        store.setSlot(slotIdx, item.key, item.count, dur, ench, item);
        const stored = store.getSlot(slotIdx);
        if (stored) {
            if (dur !== null) stored.durability = dur;
            if (ench) stored.enchantments = ench;
            else delete stored.enchantments;
            if (typeof item.customName === "string" && item.customName.length > 0) stored.customName = item.customName;
            else delete stored.customName;
            if (Number.isInteger(item.repairCost) && item.repairCost > 0) stored.repairCost = item.repairCost;
            else delete stored.repairCost;
        }
    }

    // --- 共通スロット描画（非同期プレビュー競合ガード ＋ 個数数値バッジ ＋ 耐久値バー） ---
    function shouldShowCountBadge(count, forceShowCount = false, maxStack = MAX_STACK_SIZE) {
        if (!Number.isFinite(count) || count <= 0) return false;
        if (maxStack <= 1 && count <= 1) return false;
        if (forceShowCount) return count >= 1;
        return isSurvivalMode() ? (count >= 1) : (count > 1);
    }

    function renderItemIntoSlot(slotEl, item, isHotbarHud = false, forceShowCount = false) {
        if (!slotEl) return;
        const key = (item && item.key && item.count > 0) ? item.key : "";
        const bid = key ? keyToId(key) : 0;
        const count = key ? (item.count | 0) : 0;
        const maxStack = getMaxStackForKey(key);
        const durability = (item && Number.isInteger(item.durability)) ? item.durability : null;
        const enchanted = !!(key && (hasEnchantments(item) || key === "ENCHANTED_BOOK"));

        slotEl.dataset.blocktype = bid > 0 ? String(bid) : "";
        slotEl.dataset.enchText = enchanted ? formatEnchantmentsTooltip(item) : "";
        slotEl.dataset.customName = (item && typeof item.customName === "string") ? item.customName : "";
        slotEl.classList.toggle("is-enchanted", enchanted);

        // 同一アイテムなら数値バッジ・耐久値バー・オーラ有無だけ即更新してキャンバス再生成を回避
        const prevKey = slotEl.dataset.renderedKey || "";
        if (prevKey === key) {
            let badge = slotEl.querySelector(".slot-count");
            if (key && shouldShowCountBadge(count, forceShowCount, maxStack)) {
                if (!badge) {
                    badge = document.createElement("span");
                    badge.className = "slot-count";
                    slotEl.appendChild(badge);
                }
                badge.textContent = String(count);
            } else if (badge) {
                badge.remove();
            }
            updateSlotDurabilityBar(slotEl, key, durability);
            syncSlotGlintOverlay(slotEl, enchanted);
            return;
        }

        slotEl.dataset.renderedKey = key;
        const token = String((Number(slotEl.dataset.renderToken || 0) + 1) | 0);
        slotEl.dataset.renderToken = token;
        slotEl.innerHTML = "";

        if (!key || bid <= 0) return;

        const cfg = getBlockConfiguration(bid);
        if (!cfg) return;

        if (shouldShowCountBadge(count, forceShowCount, maxStack)) {
            const badge = document.createElement("span");
            badge.className = "slot-count";
            badge.textContent = String(count);
            slotEl.appendChild(badge);
        }
        updateSlotDurabilityBar(slotEl, key, durability);

        const previewPromise = isHotbarHud ? createHotbarItemPreview(cfg) : createInventoryItemPreview(cfg);
        previewPromise.then((canvas) => {
            if (slotEl.dataset.renderToken !== token) return;
            if (isHotbarHud) {
                canvas.style.width = canvas.style.height = HOTBAR_ICON_SIZE_PX;
            }
            slotEl.insertBefore(canvas, slotEl.firstChild);
            syncSlotGlintOverlay(slotEl, enchanted, canvas);
        });
    }

    // --- HUD ホットバー DOM 初期化 ---
    const hotbarEl = document.getElementById("hotbar");
    const hotbarSlotEls = new Array(9);
    if (hotbarEl) {
        hotbarEl.innerHTML = "";
        hotbarEl.addEventListener("contextmenu", (e) => e.preventDefault());

        for (let i = 0; i < 9; i++) {
            const item = document.createElement("div");
            item.className = "hotbar-item";
            if (i === 0) item.classList.add("active");
            item.dataset.blocktype = "";
            item.dataset.slotIndex = String(i);
            hotbarEl.appendChild(item);
            hotbarSlotEls[i] = item;
            const hbMeta = {
                el: item,
                kind: "hotbar",
                getFn: () => store.getSlot(i),
                setFn: (next) => writeStoreSlot(i, next),
                slotIdx: i,
                armorFilterIdx: -1
            };
            slotRegistry.set(item, hbMeta);

            let hbStartX = 0;
            let hbStartY = 0;
            let hbMoved = false;
            let hbHoldTimer = null;
            let hbDragStarted = false;
            const clearHbHold = () => {
                if (hbHoldTimer !== null) {
                    clearTimeout(hbHoldTimer);
                    hbHoldTimer = null;
                }
            };

            item.addEventListener("touchstart", (e) => {
                if (e.touches.length !== 1) return;
                hbStartX = e.touches[0].clientX;
                hbStartY = e.touches[0].clientY;
                hbMoved = false;
                hbDragStarted = false;
                clearHbHold();
                if (isOpen && !selectedSlot) {
                    const cur = store.getSlot(i);
                    if (cur && cur.key && cur.count > 0) {
                        hbHoldTimer = setTimeout(() => {
                            hbHoldTimer = null;
                            if (hbMoved || dragState.active) return;
                            if (touchMode === "normal") touchMode = "one";
                            selectedSlot = hbMeta;
                            item.classList.add("touch-selected");
                            hbDragStarted = startTouchDragDistribution(hbMeta, null);
                        }, 220);
                    }
                }
            }, { passive: true });

            item.addEventListener("touchmove", (e) => {
                if (e.touches.length !== 1) return;
                const t = e.touches[0];
                const dx = t.clientX - hbStartX;
                const dy = t.clientY - hbStartY;
                const distSq = dx * dx + dy * dy;

                if (isOpen && !hbDragStarted && selectedSlot && selectedSlot.el !== item && distSq > 64) {
                    const srcMeta = slotRegistry.get(selectedSlot.el);
                    if (srcMeta && canAcceptDragItem(hbMeta, srcMeta.getFn())) {
                        clearHbHold();
                        hbMoved = true;
                        if (touchMode === "normal") touchMode = "one";
                        hbDragStarted = startTouchDragDistribution(srcMeta, hbMeta);
                    }
                }

                if (hbDragStarted && dragState.active && dragState.isTouch) {
                    e.preventDefault();
                    e.stopPropagation();
                    const hitEl = document.elementFromPoint(t.clientX, t.clientY)?.closest(".inv-slot, .hotbar-item");
                    if (hitEl) {
                        const hitMeta = slotRegistry.get(hitEl);
                        if (hitMeta) addSlotToDrag(hitMeta);
                    }
                    return;
                }

                if (!hbMoved && distSq > 144) {
                    hbMoved = true;
                    clearHbHold();
                }
            }, { passive: false });

            const onHbTouchFinish = (e, isCancel) => {
                clearHbHold();
                if (hbDragStarted || (dragState.active && dragState.isTouch)) {
                    e.preventDefault();
                    e.stopPropagation();
                    lastTouchTapTime = performance.now();
                    hbDragStarted = false;
                    finishDragDistribution();
                    return;
                }
                if (isCancel || hbMoved) return;
                e.preventDefault();
                e.stopPropagation();
                lastTouchTapTime = performance.now();
                if (!isOpen) {
                    selectSlot(i);
                    return;
                }
                if (touchMode === "normal") touchMode = "swap";
                const inCatalog = !isSurvivalMode() && !isCraftingTableSession && activeInventoryTab !== "survival";
                if (inCatalog) {
                    handleCreativeHotbarTap(item, i);
                } else {
                    handlePocketInvSlotTap(item, "hotbar", hbMeta.getFn, hbMeta.setFn, i);
                }
            };

            item.addEventListener("touchend", (e) => onHbTouchFinish(e, false), { passive: false });
            item.addEventListener("touchcancel", (e) => onHbTouchFinish(e, true), { passive: false });

            item.addEventListener("mousedown", (e) => {
                if ((performance.now() - lastTouchTapTime) < 500) {
                    e.preventDefault();
                    return;
                }
                if (!isOpen) {
                    if (e.button === 0) selectSlot(i);
                    return;
                }
                e.preventDefault();
                e.stopPropagation();
                lastMouseX = e.clientX;
                lastMouseY = e.clientY;
                if (e.button === 0 && !e.shiftKey && !cursorItem && touchMode !== "normal") {
                    const inCatalog = !isSurvivalMode() && !isCraftingTableSession && activeInventoryTab !== "survival";
                    if (inCatalog) {
                        handleCreativeHotbarTap(item, i);
                    } else {
                        handlePocketInvSlotTap(item, "hotbar", hbMeta.getFn, hbMeta.setFn, i);
                    }
                    return;
                }
                if (e.button === 0 && !cursorItem && !store.getSlot(i)) {
                    selectSlot(i);
                    return;
                }
                handleMouseSlotPress(e, hbMeta);
            });
        }
    }

    // --- サバイバル36スロット ＋ 防具4スロット DOM 参照 ---
    const ARMOR_PLACEHOLDERS = ["頭", "胴", "脚", "足"];
    const survivalSlotEls = new Array(36);
    const armorSlotEls = new Array(4);
    let craftingSlotEls = [];

    function getArmorSlotIndexForKey(key) {
        if (!key) return -1;
        const bid = keyToId(key);
        const cfg = bid > 0 ? getBlockConfiguration(bid) : null;
        return (cfg && cfg.isArmor === true && Number.isInteger(cfg.armorSlot)) ? cfg.armorSlot : -1;
    }

    function readArmorSlot(armorIdx) {
        return (typeof store.getArmorSlot === "function") ? store.getArmorSlot(armorIdx) : null;
    }

    function writeArmorSlot(armorIdx, item) {
        if (typeof store.setArmorSlot !== "function") return;
        if (!item || !item.key || item.count <= 0) {
            store.clearArmorSlot(armorIdx);
            return;
        }
        store.setArmorSlot(
            armorIdx,
            item.key,
            Number.isInteger(item.durability) ? item.durability : null,
            cloneEnchantments(item.enchantments),
            item
        );
    }

    function renderArmorSlots() {
        for (let i = 0; i < 4; i++) {
            const el = armorSlotEls[i];
            if (!el) continue;
            const item = readArmorSlot(i);
            renderItemIntoSlot(el, item, false, false);
            el.classList.toggle("is-empty-armor", !item);
        }
        if (armorDefenseBadgeEl && typeof store.getArmorSummary === "function") {
            const summary = store.getArmorSummary();
            armorDefenseBadgeEl.textContent = `防御 ${summary.defense}/20`;
        }
    }

    function renderCursorItem() {
        if (!cursorItemEl) return;
        if (!cursorItem || !cursorItem.key || cursorItem.count <= 0) {
            cursorItemEl.style.display = "none";
            cursorItemEl.innerHTML = "";
            cursorItemEl.dataset.renderedKey = "";
            return;
        }
        cursorItemEl.style.display = "flex";
        cursorItemEl.style.left = `${lastMouseX}px`;
        cursorItemEl.style.top = `${lastMouseY}px`;
        renderItemIntoSlot(cursorItemEl, cursorItem, false, true);
    }

    function notifyActiveBlockChanged() {
        if (typeof onActiveBlockChanged === "function") {
            onActiveBlockChanged(activeBlockType, selectedHotbarIndex);
        }
    }

    function syncActiveBlockFromSelectedSlot() {
        const item = store.getSlot(selectedHotbarIndex);
        const bid = item ? keyToId(item.key) : 0;
        activeBlockType = bid > 0 ? bid : 0;
        if (store.data) store.data.selectedItemSlot = selectedHotbarIndex;
        notifyActiveBlockChanged();
    }

    function renderHudHotbar() {
        for (let i = 0; i < 9; i++) {
            const el = hotbarSlotEls[i];
            if (!el) continue;
            el.classList.toggle("active", i === selectedHotbarIndex);
            renderItemIntoSlot(el, store.getSlot(i), true, false);
        }
    }

    function renderSurvivalSlots() {
        for (let i = 0; i < 36; i++) {
            const el = survivalSlotEls[i];
            if (!el) continue;
            if (i < 9) {
                el.classList.toggle("active-hotbar", i === selectedHotbarIndex);
            }
            renderItemIntoSlot(el, store.getSlot(i), false, false);
        }
    }

    function renderCraftingSlotsUI() {
        const count = craftingGridSize * craftingGridSize;
        for (let i = 0; i < count; i++) {
            renderItemIntoSlot(craftingSlotEls[i], craftingSlots[i], false, true);
        }
        if (craftingOutputEl) {
            if (currentCraftMatch) {
                craftingOutputEl.classList.add("has-result");
                renderItemIntoSlot(
                    craftingOutputEl,
                    { key: currentCraftMatch.key, count: currentCraftMatch.count },
                    false,
                    true
                );
            } else {
                craftingOutputEl.classList.remove("has-result");
                renderItemIntoSlot(craftingOutputEl, null, false, false);
            }
        }
    }

    function refreshCraftingOutput() {
        if (!recipeEngine) {
            currentCraftMatch = null;
            renderCraftingSlotsUI();
            return;
        }
        const total = craftingGridSize * craftingGridSize;
        const keys = new Array(total);
        for (let i = 0; i < total; i++) {
            keys[i] = craftingSlots[i]?.key || null;
        }
        currentCraftMatch = recipeEngine.matchGrid(keys, craftingGridSize, craftingGridSize);
        renderCraftingSlotsUI();
    }

    function syncAllInventoryViews() {
        renderHudHotbar();
        if (isOpen) {
            renderSurvivalSlots();
            renderArmorSlots();
            renderCraftingSlotsUI();
            if (recipeBookOpen) renderRecipeBookList();
        }
        syncActiveBlockFromSelectedSlot();
    }

    // --- スロット共通クリック操作（左クリック全移動・右クリック分割/1個設置・Shift高速移動・防具部位制約） ---
    function handleSlotClick(getSlotFn, setSlotFn, isRightClick, isShiftClick, slotIndexForShift = -1, armorFilterIdx = -1) {
        const cur = getSlotFn();

        // 防具スロットで Shift + 左クリック: 持ち物へ外す
        if (isShiftClick && !isRightClick && armorFilterIdx >= 0) {
            if (!cur) return;
            const { remaining } = store.addItem(cur.key, cur.count, cur.durability ?? null, cur.enchantments ?? null, cur);
            setSlotFn(remaining > 0 ? cloneItemWithDurability(cur, remaining) : null);
            syncAllInventoryViews();
            return;
        }

        // Shift + 左クリック: 防具アイテムなら空き防具スロットへ即装着、それ以外は ホットバー ⇔ メイン持ち物
        if (isShiftClick && !isRightClick && slotIndexForShift >= 0) {
            if (!cur) return;
            if (!isCraftingTableSession) {
                const targetArmorIdx = getArmorSlotIndexForKey(cur.key);
                if (targetArmorIdx >= 0 && !readArmorSlot(targetArmorIdx)) {
                    writeArmorSlot(targetArmorIdx, cloneItemWithDurability(cur, 1));
                    const left = cur.count - 1;
                    setSlotFn(left > 0 ? cloneItemWithDurability(cur, left) : null);
                    syncAllInventoryViews();
                    return;
                }
            }
            const inHotbar = slotIndexForShift < 9;
            const start = inHotbar ? 9 : 0;
            const end = inHotbar ? 36 : 9;
            const maxStack = getMaxStackForKey(cur.key);
            let remaining = cur.count;

            // 同種スタックへ合体（エンチャント・カスタム名・repairCost 一致時のみ）
            for (let i = start; i < end && remaining > 0; i++) {
                const dst = store.getSlot(i);
                if (dst && dst.count < maxStack && isItemStackableWith(dst, cur)) {
                    const put = Math.min(maxStack - dst.count, remaining);
                    dst.count += put;
                    remaining -= put;
                }
            }
            // 空きスロットへ格納
            for (let i = start; i < end && remaining > 0; i++) {
                if (!store.getSlot(i)) {
                    const put = Math.min(maxStack, remaining);
                    writeStoreSlot(i, cloneItemWithDurability(cur, put));
                    remaining -= put;
                }
            }
            setSlotFn(remaining > 0 ? cloneItemWithDurability(cur, remaining) : null);
            syncAllInventoryViews();
            return;
        }

        if (cursorItem && armorFilterIdx >= 0 && getArmorSlotIndexForKey(cursorItem.key) !== armorFilterIdx) {
            return;
        }

        if (!isRightClick) {
            // 左クリック
            if (!cursorItem) {
                if (cur) {
                    cursorItem = cloneItemWithDurability(cur, cur.count);
                    setSlotFn(null);
                }
            } else {
                const maxStack = getMaxStackForKey(cursorItem.key);
                if (!cur) {
                    setSlotFn(cloneItemWithDurability(cursorItem, cursorItem.count));
                    cursorItem = null;
                } else if (cur.count < maxStack && isItemStackableWith(cur, cursorItem)) {
                    const space = maxStack - cur.count;
                    const put = Math.min(space, cursorItem.count);
                    setSlotFn(cloneItemWithDurability(cur, cur.count + put));
                    cursorItem.count -= put;
                    if (cursorItem.count <= 0) cursorItem = null;
                } else {
                    const swap = cloneItemWithDurability(cur, cur.count);
                    setSlotFn(cloneItemWithDurability(cursorItem, cursorItem.count));
                    cursorItem = swap;
                }
            }
        } else {
            // 右クリック
            if (!cursorItem) {
                if (cur) {
                    const half = Math.ceil(cur.count / 2);
                    const left = cur.count - half;
                    cursorItem = cloneItemWithDurability(cur, half);
                    setSlotFn(left > 0 ? cloneItemWithDurability(cur, left) : null);
                }
            } else {
                const maxStack = getMaxStackForKey(cursorItem.key);
                if (!cur) {
                    setSlotFn(cloneItemWithDurability(cursorItem, 1));
                    cursorItem.count -= 1;
                    if (cursorItem.count <= 0) cursorItem = null;
                } else if (cur.count < maxStack && isItemStackableWith(cur, cursorItem)) {
                    setSlotFn(cloneItemWithDurability(cur, cur.count + 1));
                    cursorItem.count -= 1;
                    if (cursorItem.count <= 0) cursorItem = null;
                } else {
                    const swap = cloneItemWithDurability(cur, cur.count);
                    setSlotFn(cloneItemWithDurability(cursorItem, cursorItem.count));
                    cursorItem = swap;
                }
            }
        }

        renderCursorItem();
        refreshCraftingOutput();
        syncAllInventoryViews();
    }

    function handleCreativeHotbarTap(slotEl, slotIdx) {
        const cur = store.getSlot(slotIdx);

        if (!selectedSlot) {
            selectSlot(slotIdx);
            if (!cur) return;
            selectedSlot = {
                el: slotEl,
                kind: "hotbar",
                getFn: () => store.getSlot(slotIdx),
                setFn: (next) => writeStoreSlot(slotIdx, next),
                slotIdx
            };
            slotEl.classList.add("touch-selected");
            return;
        }

        if (selectedSlot.el === slotEl) {
            clearTouchSelection();
            return;
        }

        const src = selectedSlot.getFn();
        if (!src) {
            clearTouchSelection();
            selectSlot(slotIdx);
            return;
        }

        const maxStack = getMaxStackForKey(src.key);
        if (!cur) {
            writeStoreSlot(slotIdx, cloneItemWithDurability(src, src.count));
            selectedSlot.setFn(null);
        } else if (cur.count < maxStack && isItemStackableWith(cur, src)) {
            const put = Math.min(maxStack - cur.count, src.count);
            writeStoreSlot(slotIdx, cloneItemWithDurability(cur, cur.count + put));
            const left = src.count - put;
            selectedSlot.setFn(left > 0 ? cloneItemWithDurability(src, left) : null);
        } else {
            const dstCopy = cloneItemWithDurability(cur, cur.count);
            writeStoreSlot(slotIdx, cloneItemWithDurability(src, src.count));
            selectedSlot.setFn(dstCopy);
        }

        clearTouchSelection();
        selectSlot(slotIdx);
        syncAllInventoryViews();
    }

    /**
     * 統合版 (Bedrock Pocket UI) 風タップ処理（持ち物・ホットバー・2x2/3x3作業台共通）
     */
    function handlePocketInvSlotTap(slotEl, kind, getFn, setFn, slotIdx = -1, armorFilterIdx = -1) {
        const cur = getFn();

        // 1. 即移動モード: ワンタップで 防具脱着 / ホットバー⇔持ち物 / クラフト枠→持ち物
        if (touchMode === "quick") {
            clearTouchSelection();
            if (!cur) return;
            if (kind === "armor") {
                handleSlotClick(getFn, setFn, false, true, -1, armorFilterIdx);
            } else if (kind === "craft") {
                const { remaining } = store.addItem(cur.key, cur.count, cur.durability ?? null, cur.enchantments ?? null, cur);
                setFn(remaining > 0 ? cloneItemWithDurability(cur, remaining) : null);
                refreshCraftingOutput();
                syncAllInventoryViews();
            } else if (slotIdx >= 0) {
                handleSlotClick(getFn, setFn, false, true, slotIdx, -1);
            }
            return;
        }

        // 2. 入替 / 1個 / 半分モード: 1回目タップで選択(緑枠) -> 2回目タップで移動・分割・入替
        if (!selectedSlot) {
            if (!cur) return;
            selectedSlot = { el: slotEl, kind, getFn, setFn, slotIdx, armorFilterIdx };
            slotEl.classList.add("touch-selected");
            return;
        }

        if (selectedSlot.el === slotEl) {
            clearTouchSelection();
            return;
        }

        const src = selectedSlot.getFn();
        if (!src) {
            clearTouchSelection();
            return;
        }

        // 防具スロットの部位制約チェック（移動先・入替先の両方）
        if (armorFilterIdx >= 0 && getArmorSlotIndexForKey(src.key) !== armorFilterIdx) {
            clearTouchSelection();
            return;
        }
        if (cur && selectedSlot.armorFilterIdx >= 0 && getArmorSlotIndexForKey(cur.key) !== selectedSlot.armorFilterIdx) {
            clearTouchSelection();
            return;
        }

        const maxStack = getMaxStackForKey(src.key);

        if (touchMode === "one") {
            if (!cur) {
                setFn(cloneItemWithDurability(src, 1));
                const left = src.count - 1;
                selectedSlot.setFn(left > 0 ? cloneItemWithDurability(src, left) : null);
                if (left <= 0) clearTouchSelection();
            } else if (cur.count < maxStack && isItemStackableWith(cur, src)) {
                setFn(cloneItemWithDurability(cur, cur.count + 1));
                const left = src.count - 1;
                selectedSlot.setFn(left > 0 ? cloneItemWithDurability(src, left) : null);
                if (left <= 0) clearTouchSelection();
            } else {
                clearTouchSelection();
            }
            refreshCraftingOutput();
            syncAllInventoryViews();
            return;
        }

        if (touchMode === "half") {
            const half = Math.ceil(src.count / 2);
            if (!cur) {
                setFn(cloneItemWithDurability(src, half));
                const left = src.count - half;
                selectedSlot.setFn(left > 0 ? cloneItemWithDurability(src, left) : null);
            } else if (cur.count < maxStack && isItemStackableWith(cur, src)) {
                const put = Math.min(maxStack - cur.count, half);
                setFn(cloneItemWithDurability(cur, cur.count + put));
                const left = src.count - put;
                selectedSlot.setFn(left > 0 ? cloneItemWithDurability(src, left) : null);
            }
            clearTouchSelection();
            refreshCraftingOutput();
            syncAllInventoryViews();
            return;
        }

        // 入替 (swap) モード
        if (!cur) {
            setFn(cloneItemWithDurability(src, src.count));
            selectedSlot.setFn(null);
        } else if (cur.count < maxStack && isItemStackableWith(cur, src)) {
            const put = Math.min(maxStack - cur.count, src.count);
            setFn(cloneItemWithDurability(cur, cur.count + put));
            const left = src.count - put;
            selectedSlot.setFn(left > 0 ? cloneItemWithDurability(src, left) : null);
        } else {
            const dstCopy = cloneItemWithDurability(cur, cur.count);
            setFn(cloneItemWithDurability(src, src.count));
            selectedSlot.setFn(dstCopy);
        }

        clearTouchSelection();
        refreshCraftingOutput();
        syncAllInventoryViews();
    }

    function collectMatchingToCursor() {
        if (!cursorItem || !cursorItem.key) return false;
        const maxStack = getMaxStackForKey(cursorItem.key);
        if (maxStack <= 1 || cursorItem.count >= maxStack) return false;

        const targets = [];
        const craftTotal = craftingGridSize * craftingGridSize;
        for (let i = 0; i < craftTotal; i++) {
            const it = craftingSlots[i];
            if (it && it.count > 0 && isItemStackableWith(it, cursorItem)) {
                const cIdx = i;
                targets.push({ get: () => craftingSlots[cIdx], set: (v) => { craftingSlots[cIdx] = v; }, count: it.count });
            }
        }
        for (let i = 0; i < 36; i++) {
            const it = store.getSlot(i);
            if (it && it.count > 0 && isItemStackableWith(it, cursorItem)) {
                const sIdx = i;
                targets.push({ get: () => store.getSlot(sIdx), set: (v) => writeStoreSlot(sIdx, v), count: it.count });
            }
        }
        targets.sort((a, b) => a.count - b.count);

        let collected = false;
        for (let i = 0; i < targets.length && cursorItem.count < maxStack; i++) {
            const cur = targets[i].get();
            if (!cur || cur.count <= 0 || !isItemStackableWith(cur, cursorItem)) continue;
            const take = Math.min(maxStack - cursorItem.count, cur.count);
            if (take <= 0) continue;
            cursorItem.count += take;
            const left = cur.count - take;
            targets[i].set(left > 0 ? cloneItemWithDurability(cur, left) : null);
            collected = true;
        }
        if (collected) {
            renderCursorItem();
            refreshCraftingOutput();
            syncAllInventoryViews();
        }
        return collected;
    }

    function canAcceptDragItem(slotMeta, srcItem) {
        const itemKey = typeof srcItem === "string" ? srcItem : srcItem?.key;
        if (!slotMeta || !itemKey) return false;
        if (slotMeta.armorFilterIdx >= 0 && getArmorSlotIndexForKey(itemKey) !== slotMeta.armorFilterIdx) {
            return false;
        }
        const cur = slotMeta.getFn();
        if (!cur) return true;
        const maxStack = getMaxStackForKey(itemKey);
        return cur.count < maxStack && (typeof srcItem === "object" ? isItemStackableWith(cur, srcItem) : cur.key === itemKey);
    }

    function applyDragDistribution() {
        if (!dragState.active || !dragState.originItem) return;
        const origin = dragState.originItem;
        const maxStack = getMaxStackForKey(origin.key);
        const slotCount = dragState.slots.length;
        const perSlot = (slotCount === 0)
            ? 0
            : (dragState.mode === "one"
                ? 1
                : Math.max(1, Math.floor(dragState.distributableCount / slotCount)));

        let rem = dragState.distributableCount;
        for (let i = 0; i < slotCount; i++) {
            const s = dragState.slots[i];
            const baseCount = s.baseItem ? s.baseItem.count : 0;
            const canAdd = Math.max(0, maxStack - baseCount);
            const put = Math.min(perSlot, canAdd, rem);
            const nextCount = baseCount + put;
            s.meta.setFn(nextCount > 0 ? cloneItemWithDurability(origin, nextCount) : null);
            rem -= put;
        }

        if (dragState.isTouch && dragState.sourceSlot) {
            const srcLeft = dragState.keepInSource + rem;
            dragState.sourceSlot.setFn(srcLeft > 0 ? cloneItemWithDurability(origin, srcLeft) : null);
        } else {
            cursorItem = rem > 0 ? cloneItemWithDurability(origin, rem) : null;
            renderCursorItem();
        }
        refreshCraftingOutput();
        syncAllInventoryViews();
    }

    function addSlotToDrag(slotMeta) {
        if (!dragState.active || !dragState.originItem || !slotMeta) return false;
        if (dragState.slotSet.has(slotMeta.el)) return false;
        if (dragState.sourceSlot && slotMeta.el === dragState.sourceSlot.el) return false;
        if (dragState.slots.length >= dragState.distributableCount) return false;
        if (!canAcceptDragItem(slotMeta, dragState.originItem)) return false;

        const cur = slotMeta.getFn();
        const baseItem = cur ? cloneItemWithDurability(cur, cur.count) : null;
        dragState.slotSet.add(slotMeta.el);
        dragState.slots.push({ meta: slotMeta, baseItem });
        slotMeta.el.classList.add("drag-distribute-slot");
        applyDragDistribution();
        return true;
    }

    function startMouseDragDistribution(slotMeta, isRightClick) {
        if (!cursorItem || !cursorItem.key || cursorItem.count <= 0) return false;
        if (!canAcceptDragItem(slotMeta, cursorItem)) return false;

        dragState.active = true;
        dragState.isTouch = false;
        dragState.mode = isRightClick ? "one" : "even";
        dragState.sourceSlot = null;
        dragState.originItem = cloneItemWithDurability(cursorItem, cursorItem.count);
        dragState.distributableCount = cursorItem.count;
        dragState.keepInSource = 0;
        dragState.slots.length = 0;
        dragState.slotSet.clear();

        addSlotToDrag(slotMeta);
        return true;
    }

    function startTouchDragDistribution(sourceMeta, firstDestMeta = null) {
        if (!sourceMeta) return false;
        const src = sourceMeta.getFn();
        if (!src || !src.key || src.count <= 0) return false;

        const mode = (touchMode === "one") ? "one" : "even";
        const distCount = (touchMode === "half") ? Math.ceil(src.count / 2) : src.count;

        dragState.active = true;
        dragState.isTouch = true;
        dragState.mode = mode;
        dragState.sourceSlot = sourceMeta;
        dragState.originItem = cloneItemWithDurability(src, src.count);
        dragState.distributableCount = distCount;
        dragState.keepInSource = src.count - distCount;
        dragState.slots.length = 0;
        dragState.slotSet.clear();

        if (firstDestMeta) {
            addSlotToDrag(firstDestMeta);
        }
        return true;
    }

    function finishDragDistribution() {
        if (!dragState.active) return;
        const wasTouch = dragState.isTouch;
        const srcMeta = dragState.sourceSlot;
        const draggedCount = dragState.slots.length;
        for (let i = 0; i < dragState.slots.length; i++) {
            dragState.slots[i].meta.el.classList.remove("drag-distribute-slot");
        }
        dragState.active = false;
        dragState.isTouch = false;
        dragState.sourceSlot = null;
        dragState.originItem = null;
        dragState.distributableCount = 0;
        dragState.keepInSource = 0;
        dragState.slots.length = 0;
        dragState.slotSet.clear();

        if (wasTouch) {
            const remain = srcMeta ? srcMeta.getFn() : null;
            const keepSelected = (draggedCount === 0) || (touchMode === "one" && remain && remain.count > 0);
            if (!keepSelected) clearTouchSelection();
        }
    }

    function handleMouseSlotPress(e, slotMeta) {
        const isRight = (e.button === 2);
        const isShift = !!e.shiftKey;
        const now = performance.now();

        // PC 左ダブルクリック: 開いている画面内の同種アイテムを最大スタックまで一括回収
        if (
            !isRight &&
            !isShift &&
            cursorItem &&
            lastLeftClickEl === slotMeta.el &&
            (now - lastLeftClickTime) < 320 &&
            cursorItem.count < getMaxStackForKey(cursorItem.key)
        ) {
            lastLeftClickTime = 0;
            lastLeftClickEl = null;
            if (collectMatchingToCursor()) return;
        }

        // PC カーソル保持中の左/右ドラッグ分配（1スロットのみなら通常クリックと完全同一動作）
        if (!isShift && cursorItem && (e.button === 0 || e.button === 2)) {
            if (startMouseDragDistribution(slotMeta, isRight)) {
                lastLeftClickTime = 0;
                lastLeftClickEl = null;
                return;
            }
        }

        const hadCursorBefore = !!cursorItem;
        handleSlotClick(slotMeta.getFn, slotMeta.setFn, isRight, isShift, slotMeta.slotIdx, slotMeta.armorFilterIdx);
        if (!isRight && !isShift && !hadCursorBefore && cursorItem) {
            lastLeftClickTime = now;
            lastLeftClickEl = slotMeta.el;
        } else {
            lastLeftClickTime = 0;
            lastLeftClickEl = null;
        }
    }

    /**
     * PC マウス操作（左均等ドラッグ・右1個ずつドラッグ・ダブルクリック回収）と
     * スマホタッチ操作（選択後ドラッグ・220ms長押しドラッグ・スクロール両立）を統一バインド
     */
    function bindInvSlotEvents(slotEl, kind, getFn, setFn, slotIdx = -1, armorFilterIdx = -1) {
        const slotMeta = { el: slotEl, kind, getFn, setFn, slotIdx, armorFilterIdx };
        slotRegistry.set(slotEl, slotMeta);
        slotEl.addEventListener("contextmenu", (e) => e.preventDefault());

        let startX = 0;
        let startY = 0;
        let moved = false;
        let holdTimer = null;
        let touchDragStarted = false;

        const clearHoldTimer = () => {
            if (holdTimer !== null) {
                clearTimeout(holdTimer);
                holdTimer = null;
            }
        };

        slotEl.addEventListener("touchstart", (e) => {
            if (e.touches.length !== 1) return;
            startX = e.touches[0].clientX;
            startY = e.touches[0].clientY;
            moved = false;
            touchDragStarted = false;
            clearHoldTimer();

            // 未選択時にアイテム入りスロットを 220ms 長押しすると、そのままなぞり分配モードへ移行
            if (!selectedSlot) {
                const cur = getFn();
                if (cur && cur.key && cur.count > 0) {
                    holdTimer = setTimeout(() => {
                        holdTimer = null;
                        if (moved || dragState.active) return;
                        if (touchMode === "normal") touchMode = "one";
                        selectedSlot = slotMeta;
                        slotEl.classList.add("touch-selected");
                        touchDragStarted = startTouchDragDistribution(slotMeta, null);
                    }, 220);
                }
            }
        }, { passive: true });

        slotEl.addEventListener("touchmove", (e) => {
            if (e.touches.length !== 1) return;
            const t = e.touches[0];
            const dx = t.clientX - startX;
            const dy = t.clientY - startY;
            const distSq = dx * dx + dy * dy;

            // 選択済みスロットがある状態で別スロット上を 8px 以上なぞるとドラッグ分配開始
            if (!touchDragStarted && selectedSlot && selectedSlot.el !== slotEl && distSq > 64) {
                const srcMeta = slotRegistry.get(selectedSlot.el);
                if (srcMeta && canAcceptDragItem(slotMeta, srcMeta.getFn())) {
                    clearHoldTimer();
                    moved = true;
                    if (touchMode === "normal") touchMode = "one";
                    touchDragStarted = startTouchDragDistribution(srcMeta, slotMeta);
                }
            }

            if (touchDragStarted && dragState.active && dragState.isTouch) {
                e.preventDefault();
                e.stopPropagation();
                const hitEl = document.elementFromPoint(t.clientX, t.clientY)?.closest(".inv-slot, .hotbar-item");
                if (hitEl) {
                    const hitMeta = slotRegistry.get(hitEl);
                    if (hitMeta) addSlotToDrag(hitMeta);
                }
                return;
            }

            if (!moved && distSq > 144) {
                moved = true;
                clearHoldTimer();
            }
        }, { passive: false });

        const onTouchFinish = (e, isCancel) => {
            clearHoldTimer();
            if (touchDragStarted || (dragState.active && dragState.isTouch)) {
                e.preventDefault();
                e.stopPropagation();
                lastTouchTapTime = performance.now();
                touchDragStarted = false;
                finishDragDistribution();
                return;
            }
            if (isCancel || moved) return;
            e.preventDefault();
            e.stopPropagation();
            lastTouchTapTime = performance.now();
            if (touchMode === "normal") touchMode = "swap";
            handlePocketInvSlotTap(slotEl, kind, getFn, setFn, slotIdx, armorFilterIdx);
        };

        slotEl.addEventListener("touchend", (e) => onTouchFinish(e, false), { passive: false });
        slotEl.addEventListener("touchcancel", (e) => onTouchFinish(e, true), { passive: false });

        slotEl.addEventListener("mousedown", (e) => {
            if ((performance.now() - lastTouchTapTime) < 500) {
                e.preventDefault();
                return;
            }
            e.preventDefault();
            e.stopPropagation();
            lastMouseX = e.clientX;
            lastMouseY = e.clientY;
            if (e.button === 0 && !e.shiftKey && !cursorItem && touchMode !== "normal") {
                handlePocketInvSlotTap(slotEl, kind, getFn, setFn, slotIdx, armorFilterIdx);
                return;
            }
            handleMouseSlotPress(e, slotMeta);
        });
    }

    function returnItemToInventoryOrDrop(key, count, durability = null, enchantments = null, extraMeta = null) {
        if (!key || count <= 0) return;
        const { remaining } = store.addItem(key, count, durability, enchantments, extraMeta);
        if (remaining > 0 && typeof onDropOverflow === "function") {
            const bid = keyToId(key);
            if (bid > 0) {
                onDropOverflow(bid, remaining, {
                    durability,
                    enchantments,
                    customName: extraMeta?.customName || "",
                    repairCost: extraMeta?.repairCost || 0
                });
            }
        }
    }

    function returnCraftingGridToInventory() {
        for (let i = 0; i < craftingSlots.length; i++) {
            const item = craftingSlots[i];
            if (item && item.key && item.count > 0) {
                returnItemToInventoryOrDrop(item.key, item.count, item.durability ?? null, item.enchantments ?? null, item);
                craftingSlots[i] = null;
            }
        }
        currentCraftMatch = null;
    }

    function consumeOneCraftingBatch() {
        const total = craftingGridSize * craftingGridSize;
        for (let i = 0; i < total; i++) {
            const item = craftingSlots[i];
            if (!item) continue;
            item.count -= 1;
            if (item.count <= 0) craftingSlots[i] = null;
        }
    }

    function handleCraftingOutputClick(isShiftClick) {
        if (!currentCraftMatch) return;
        const resKey = currentCraftMatch.key;
        const resCount = currentCraftMatch.count;

        if (isShiftClick) {
            let guard = 0;
            while (currentCraftMatch && currentCraftMatch.key === resKey && guard < 64) {
                const { remaining } = store.addItem(resKey, resCount);
                if (remaining > 0) {
                    if (remaining < resCount) {
                        consumeOneCraftingBatch();
                        if (typeof onDropOverflow === "function") {
                            onDropOverflow(keyToId(resKey), remaining);
                        }
                    }
                    break;
                }
                consumeOneCraftingBatch();
                refreshCraftingOutput();
                guard++;
            }
            syncAllInventoryViews();
            return;
        }

        const resMaxStack = getMaxStackForKey(resKey);
        if (!cursorItem) {
            cursorItem = { key: resKey, count: resCount };
            consumeOneCraftingBatch();
        } else if (cursorItem.key === resKey && (cursorItem.count + resCount) <= resMaxStack) {
            cursorItem.count += resCount;
            consumeOneCraftingBatch();
        } else {
            return;
        }

        renderCursorItem();
        refreshCraftingOutput();
        syncAllInventoryViews();
    }

    // --- クラフトグリッド構築（2x2 / 3x3 切替） ---
    function rebuildCraftingGridDOM() {
        if (!craftingGridEl) return;
        craftingGridEl.innerHTML = "";
        craftingGridEl.className = `crafting-grid ${craftingGridSize === 3 ? "grid-3x3" : "grid-2x2"}`;
        craftingSlotEls = [];

        const total = craftingGridSize * craftingGridSize;
        for (let i = 0; i < total; i++) {
            const slotEl = document.createElement("div");
            slotEl.className = "inv-slot craft-slot";
            attachTooltip(slotEl, () => Number(slotEl.dataset.blocktype || 0));
            bindInvSlotEvents(
                slotEl,
                "craft",
                () => craftingSlots[i],
                (next) => { craftingSlots[i] = next; },
                -1
            );
            craftingGridEl.appendChild(slotEl);
            craftingSlotEls.push(slotEl);
        }

        if (craftGridBadgeEl) {
            craftGridBadgeEl.textContent = craftingGridSize === 3 ? "3×3" : "2×2";
        }
        refreshCraftingOutput();
    }

    function setCraftingGridSize(nextSize) {
        const size = nextSize === 3 ? 3 : 2;
        if (craftingGridSize === size && craftingSlotEls.length === size * size) return;
        returnCraftingGridToInventory();
        craftingGridSize = size;
        rebuildCraftingGridDOM();
        syncAllInventoryViews();
    }

    // --- レシピ一覧の描画＆ワンクリック自動配置 ---
    function getRecipeRequiredCounts(recipe) {
        const needs = new Map();
        if (recipe.type === "crafting_shaped") {
            for (let i = 0; i < recipe.cells.length; i++) {
                const choices = recipe.cells[i];
                if (!choices || choices.length === 0) continue;
                const k = choices[0];
                needs.set(k, (needs.get(k) || 0) + 1);
            }
        } else if (recipe.type === "crafting_shapeless") {
            for (let i = 0; i < recipe.ingredients.length; i++) {
                const choices = recipe.ingredients[i];
                if (!choices || choices.length === 0) continue;
                const k = choices[0];
                needs.set(k, (needs.get(k) || 0) + 1);
            }
        }
        return needs;
    }

    function canCraftRecipeNow(recipe) {
        if (!isSurvivalMode()) return true;
        const needs = getRecipeRequiredCounts(recipe);
        for (const [k, req] of needs.entries()) {
            let have = store.countItem(k);
            // クラフトグリッドに既に置かれている分も含める
            for (let i = 0; i < craftingSlots.length; i++) {
                if (craftingSlots[i]?.key === k) have += craftingSlots[i].count;
            }
            if (have < req) return false;
        }
        return true;
    }

    function fitsCurrentCraftingGrid(recipe) {
        if (!recipe) return false;
        if (recipe.type === "crafting_shapeless") {
            return recipe.ingredients.length <= (craftingGridSize * craftingGridSize);
        }
        return recipe.width <= craftingGridSize && recipe.height <= craftingGridSize;
    }

    function applyRecipeToGrid(recipe) {
        if (!recipe || !fitsCurrentCraftingGrid(recipe)) return;
        returnCraftingGridToInventory();

        if (isSurvivalMode()) {
            const needs = getRecipeRequiredCounts(recipe);
            for (const [k, req] of needs.entries()) {
                if (store.countItem(k) < req) {
                    syncAllInventoryViews();
                    return;
                }
            }
        }

        if (recipe.type === "crafting_shaped") {
            for (let y = 0; y < recipe.height; y++) {
                for (let x = 0; x < recipe.width; x++) {
                    const choices = recipe.cells[y * recipe.width + x];
                    if (!choices || choices.length === 0) continue;
                    const k = choices[0];
                    if (isSurvivalMode()) {
                        store.takeItem(k, 1);
                    }
                    craftingSlots[y * craftingGridSize + x] = { key: k, count: 1 };
                }
            }
        } else if (recipe.type === "crafting_shapeless") {
            for (let i = 0; i < recipe.ingredients.length; i++) {
                const choices = recipe.ingredients[i];
                if (!choices || choices.length === 0) continue;
                const k = choices[0];
                if (isSurvivalMode()) {
                    store.takeItem(k, 1);
                }
                craftingSlots[i] = { key: k, count: 1 };
            }
        }

        refreshCraftingOutput();
        syncAllInventoryViews();
    }

    function renderRecipeBookList() {
        if (!recipeBookListEl || !recipeEngine) return;
        recipeBookListEl.innerHTML = "";
        // Java Edition 準拠: プレイヤー持ち物(2x2)では 2x2 レシピのみ、作業台(3x3)では全レシピを表示
        const list = recipeEngine.listRecipes().filter(fitsCurrentCraftingGrid);

        // クラフト可能なレシピを先頭へ並べる
        const sorted = list.slice().sort((a, b) => {
            const ca = canCraftRecipeNow(a) ? 1 : 0;
            const cb = canCraftRecipeNow(b) ? 1 : 0;
            return cb - ca;
        });

        for (let i = 0; i < sorted.length; i++) {
            const r = sorted[i];
            const craftable = canCraftRecipeNow(r);
            const row = document.createElement("button");
            row.type = "button";
            row.className = "recipe-row" + (craftable ? " craftable" : "");

            const iconBox = document.createElement("div");
            iconBox.className = "recipe-row-icon";
            const resCfg = getBlockConfiguration(r.result.blockId);
            if (resCfg) {
                createInventoryItemPreview(resCfg).then((c) => {
                    iconBox.appendChild(c);
                });
            }

            const textBox = document.createElement("div");
            textBox.className = "recipe-row-text";

            const title = document.createElement("div");
            title.className = "recipe-row-title";
            title.textContent = `${resCfg?.name || r.result.key} ×${r.result.count}`;

            const ing = document.createElement("div");
            ing.className = "recipe-row-ing";
            const needs = getRecipeRequiredCounts(r);
            const parts = [];
            for (const [k, qty] of needs.entries()) {
                const c = getBlockConfiguration(keyToId(k));
                parts.push(`${c?.name || k}×${qty}`);
            }
            ing.textContent = parts.join(" + ");

            textBox.appendChild(title);
            textBox.appendChild(ing);
            row.appendChild(iconBox);
            row.appendChild(textBox);

            row.addEventListener("click", (e) => {
                e.stopPropagation();
                applyRecipeToGrid(r);
            });

            recipeBookListEl.appendChild(row);
        }
    }

    // --- サバイバル36スロット DOM 構築（1回のみ） ---
    function buildSurvivalSlotsDOM() {
        if (!mainInvGridEl || !hotbarInvGridEl) return;
        mainInvGridEl.innerHTML = "";
        hotbarInvGridEl.innerHTML = "";

        if (armorSlotsGridEl) {
            armorSlotsGridEl.innerHTML = "";
            for (let i = 0; i < 4; i++) {
                const slotEl = document.createElement("div");
                slotEl.className = "inv-slot armor-slot is-empty-armor";
                slotEl.dataset.armorPlaceholder = ARMOR_PLACEHOLDERS[i];
                attachTooltip(slotEl, () => Number(slotEl.dataset.blocktype || 0));
                bindInvSlotEvents(
                    slotEl,
                    "armor",
                    () => readArmorSlot(i),
                    (next) => writeArmorSlot(i, next),
                    -1,
                    i
                );
                armorSlotsGridEl.appendChild(slotEl);
                armorSlotEls[i] = slotEl;
            }
        }

        const createManagedSlot = (slotIdx) => {
            const slotEl = document.createElement("div");
            slotEl.className = "inv-slot";
            slotEl.dataset.slotIndex = String(slotIdx);
            attachTooltip(slotEl, () => Number(slotEl.dataset.blocktype || 0));
            bindInvSlotEvents(
                slotEl,
                slotIdx < 9 ? "hotbar" : "main",
                () => store.getSlot(slotIdx),
                (next) => {
                    writeStoreSlot(slotIdx, next);
                },
                slotIdx
            );
            survivalSlotEls[slotIdx] = slotEl;
            return slotEl;
        };

        // メイン持ち物 (スロット 9..35 = 27スロット)
        for (let i = 9; i < 36; i++) {
            mainInvGridEl.appendChild(createManagedSlot(i));
        }
        // ホットバー (スロット 0..8 = 9スロット)
        for (let i = 0; i < 9; i++) {
            hotbarInvGridEl.appendChild(createManagedSlot(i));
        }

        if (craftingOutputEl) {
            attachTooltip(craftingOutputEl, () => Number(craftingOutputEl.dataset.blocktype || 0));
            craftingOutputEl.addEventListener("contextmenu", (e) => e.preventDefault());

            const craftDirectToInventory = (bulk) => {
                if (!currentCraftMatch) return;
                clearTouchSelection();
                if (bulk) {
                    handleCraftingOutputClick(true);
                    return;
                }
                const resKey = currentCraftMatch.key;
                const resCount = currentCraftMatch.count;
                returnItemToInventoryOrDrop(resKey, resCount);
                consumeOneCraftingBatch();
                refreshCraftingOutput();
                syncAllInventoryViews();
            };

            craftingOutputEl.addEventListener("touchend", (e) => {
                e.preventDefault();
                e.stopPropagation();
                lastTouchTapTime = performance.now();
                craftDirectToInventory(touchMode === "quick");
            }, { passive: false });

            craftingOutputEl.addEventListener("mousedown", (e) => {
                if ((performance.now() - lastTouchTapTime) < 500) {
                    e.preventDefault();
                    return;
                }
                e.preventDefault();
                e.stopPropagation();
                lastMouseX = e.clientX;
                lastMouseY = e.clientY;
                if (e.button !== 0) return;
                if (!e.shiftKey && touchMode !== "normal") {
                    craftDirectToInventory(touchMode === "quick");
                } else {
                    handleCraftingOutputClick(!!e.shiftKey);
                }
            });
        }

        if (btnRecipeBookToggle) {
            btnRecipeBookToggle.onclick = (e) => {
                e.stopPropagation();
                recipeBookOpen = !recipeBookOpen;
                btnRecipeBookToggle.classList.toggle("active", recipeBookOpen);
                if (recipeBookPanelEl) {
                    recipeBookPanelEl.style.display = recipeBookOpen ? "flex" : "none";
                }
                if (recipeBookOpen) renderRecipeBookList();
            };
        }

        rebuildCraftingGridDOM();
    }

    function updatePanelModeVisibility() {
        const survival = isSurvivalMode();
        const lockToSurvivalView = isCraftingTableSession || survival;
        const showSurvivalView = lockToSurvivalView || activeInventoryTab === "survival";
        const currentTabDef = INVENTORY_TABS.find((t) => t.id === activeInventoryTab);

        if (inventoryTabsEl) inventoryTabsEl.style.display = lockToSurvivalView ? "none" : "flex";
        if (inventoryModeTitleEl) {
            inventoryModeTitleEl.style.display = "flex";
            inventoryModeTitleEl.textContent = isCraftingTableSession
                ? "作業台 (3×3)"
                : (survival ? "持ち物・クラフト" : (currentTabDef ? currentTabDef.label : "クリエイティブ"));
        }
        if (inventoryPanelEl) {
            // サイドタブがある間は横幅を統一し、サバイバル・作業台単体時のみコンパクト幅にする
            inventoryPanelEl.classList.toggle("survival-compact", lockToSurvivalView);
            inventoryPanelEl.classList.toggle("no-hud-hotbar", showSurvivalView);
        }
        if (creativeCatalogEl) creativeCatalogEl.style.display = showSurvivalView ? "none" : "grid";
        if (survivalViewEl) survivalViewEl.style.display = showSurvivalView ? "flex" : "none";

        // 持ち物・作業台を開いている間は画面下のHUDホットバーを隠して二重表示を防止
        if (hotbarEl) {
            hotbarEl.style.display = (isOpen && showSurvivalView) ? "none" : "";
        }

        if (armorSlotsPanelEl) {
            armorSlotsPanelEl.style.display = (showSurvivalView && !isCraftingTableSession) ? "flex" : "none";
        }
        syncActionControlsVisibility();
        if (showSurvivalView) {
            renderSurvivalSlots();
            renderArmorSlots();
            refreshCraftingOutput();
            if (recipeBookOpen) renderRecipeBookList();
        }
    }

    function setActiveInventoryTab(tabId) {
        clearTouchSelection();
        activeInventoryTab = tabId;

        const tabBtns = document.querySelectorAll("#inventory-tabs .inv-tab");
        for (let i = 0; i < tabBtns.length; i++) {
            tabBtns[i].classList.toggle("active", tabBtns[i].dataset.tab === tabId);
        }

        if (tabId !== "survival") {
            for (let i = 0; i < inventoryEntries.length; i++) {
                const entry = inventoryEntries[i];
                const visible = (tabId === "all") || entry.tabs.includes(tabId);
                entry.el.style.display = visible ? "" : "none";
            }
            if (creativeCatalogEl) creativeCatalogEl.scrollTop = 0;
        }

        if (tabId === "survival" && !isCraftingTableSession) {
            setCraftingGridSize(2);
        }
        updatePanelModeVisibility();
    }

    async function buildInventoryGrid() {
        if (!creativeCatalogEl) return;

        creativeCatalogEl.innerHTML = "";
        inventoryEntries.length = 0;

        if (inventoryTabsEl) {
            inventoryTabsEl.innerHTML = "";
            for (let i = 0; i < INVENTORY_TABS.length; i++) {
                const tab = INVENTORY_TABS[i];
                const btn = document.createElement("button");
                btn.type = "button";
                btn.className = "inv-tab" + (tab.id === activeInventoryTab ? " active" : "");
                btn.dataset.tab = tab.id;
                btn.setAttribute("role", "tab");
                btn.textContent = tab.label;
                btn.addEventListener("click", (e) => {
                    e.stopPropagation();
                    setActiveInventoryTab(tab.id);
                });
                inventoryTabsEl.appendChild(btn);
            }
        }

        const promises = Object.values(BLOCK_CONFIG).map(async (blockConfig) => {
            if (!blockConfig.itemdisplay) return null;
            const item = document.createElement("div");
            item.className = "inventory-item";
            const blockId = Number(blockConfig.id);
            item.dataset.blocktype = blockId;

            attachTooltip(item, blockId);

            const preview = await createInventoryItemPreview(blockConfig);
            preview.style.width = preview.style.height = INVENTORY_ICON_SIZE_PX;
            item.appendChild(preview);
            if (blockConfig.isEnchantedBook === true || blockConfig.alwaysGlint === true) {
                item.classList.add("is-enchanted");
                syncSlotGlintOverlay(item, true, preview);
            }

            let catStartX = 0;
            let catStartY = 0;
            let catMoved = false;

            const markCatalogActive = () => {
                for (let j = 0; j < inventoryEntries.length; j++) {
                    inventoryEntries[j].el.classList.remove("active");
                }
                item.classList.add("active");
            };

            item.addEventListener("contextmenu", (e) => e.preventDefault());

            item.addEventListener("touchstart", (e) => {
                if (e.touches.length !== 1) return;
                catStartX = e.touches[0].clientX;
                catStartY = e.touches[0].clientY;
                catMoved = false;
            }, { passive: true });

            item.addEventListener("touchmove", (e) => {
                if (catMoved || e.touches.length !== 1) return;
                const dx = e.touches[0].clientX - catStartX;
                const dy = e.touches[0].clientY - catStartY;
                if ((dx * dx + dy * dy) > 144) catMoved = true;
            }, { passive: true });

            item.addEventListener("touchend", (e) => {
                if (catMoved) return;
                e.preventDefault();
                e.stopPropagation();
                lastTouchTapTime = performance.now();
                markCatalogActive();
                const key = idToKey(blockId);
                if (!key) return;
                const targetIdx = (selectedSlot && selectedSlot.kind === "hotbar")
                    ? selectedSlot.slotIdx
                    : selectedHotbarIndex;
                store.setSlot(targetIdx, key, 1);
                clearTouchSelection();
                syncAllInventoryViews();
            }, { passive: false });

            item.addEventListener("mousedown", (e) => {
                if ((performance.now() - lastTouchTapTime) < 500) {
                    e.preventDefault();
                    return;
                }
                e.preventDefault();
                e.stopPropagation();
                lastMouseX = e.clientX;
                lastMouseY = e.clientY;
                markCatalogActive();

                const key = idToKey(blockId);
                if (!key) return;
                const maxStack = getMaxStackForKey(key);

                // PC: Java Edition クリエイティブ準拠（クリックで掴んで任意スロットへ移動 / 別アイテム持ち中は破棄）
                if (cursorItem) {
                    if (cursorItem.key === key) {
                        cursorItem.count = e.shiftKey ? maxStack : Math.min(maxStack, cursorItem.count + 1);
                    } else {
                        cursorItem = null;
                    }
                    renderCursorItem();
                    return;
                }

                if (e.button === 0) {
                    cursorItem = { key, count: e.shiftKey ? maxStack : 1 };
                    renderCursorItem();
                } else if (e.button === 2) {
                    store.setSlot(selectedHotbarIndex, key, 1);
                    syncAllInventoryViews();
                }
            });

            return { el: item, tabs: resolveBlockCreativeTabs(blockConfig) };
        });

        const entries = (await Promise.all(promises)).filter(Boolean);
        for (let i = 0; i < entries.length; i++) {
            inventoryEntries.push(entries[i]);
            creativeCatalogEl.appendChild(entries[i].el);
        }

        ensureBedrockLayout();
        ensureActionControls();
        buildSurvivalSlotsDOM();
        setActiveInventoryTab(activeInventoryTab);
    }

    async function init() {
        ensureTooltip();
        await buildInventoryGrid();
        syncAllInventoryViews();
    }

    function open() {
        if (isOpen) return;
        isCraftingTableSession = false;
        setCraftingGridSize(2);
        isOpen = true;
        if (inventoryContainer) inventoryContainer.style.display = "block";
        updatePanelModeVisibility();
        if (typeof onOpenChanged === "function") onOpenChanged(true);
        setTimeout(() => updateTooltipInstant(), 10);
    }

    function openCraftingTable() {
        if (isOpen) return;
        isCraftingTableSession = true;
        setCraftingGridSize(3);
        isOpen = true;
        if (inventoryContainer) inventoryContainer.style.display = "block";
        updatePanelModeVisibility();
        if (typeof onOpenChanged === "function") onOpenChanged(true);
        setTimeout(() => updateTooltipInstant(), 10);
    }

    function close() {
        if (!isOpen) return;
        finishDragDistribution();
        clearTouchSelection();
        isOpen = false;
        isCraftingTableSession = false;

        // カーソル保持中・クラフト枠残置中のアイテムを紛失せず持ち物へ自動返却
        if (cursorItem && cursorItem.key && cursorItem.count > 0) {
            returnItemToInventoryOrDrop(cursorItem.key, cursorItem.count, cursorItem.durability ?? null, cursorItem.enchantments ?? null, cursorItem);
            cursorItem = null;
            renderCursorItem();
        }
        returnCraftingGridToInventory();
        syncAllInventoryViews();

        if (hotbarEl) hotbarEl.style.display = "";
        if (inventoryContainer) inventoryContainer.style.display = "none";
        if (tooltipEl) tooltipEl.style.display = "none";
        if (typeof onOpenChanged === "function") onOpenChanged(false);
    }

    function selectSlot(index) {
        selectedHotbarIndex = Math.max(0, Math.min(8, index | 0));
        syncAllInventoryViews();
    }

    function stepSlot(delta) {
        selectedHotbarIndex = (((selectedHotbarIndex + (delta | 0)) % 9) + 9) % 9;
        syncAllInventoryViews();
    }

    async function setHotbarSlotKey(slotIdx, key, count = null) {
        if (slotIdx < 0 || slotIdx >= 9) return;
        if (!key) {
            store.clearSlot(slotIdx);
            syncAllInventoryViews();
            return;
        }
        const bid = keyToId(key);
        if (!bid || bid === BLOCK_TYPES.SKY) return;
        const c = (count !== null && count !== undefined) ? count : 1;
        store.setSlot(slotIdx, key, c);
        syncAllInventoryViews();
    }

    function clearHotbarSlot(slotIdx) {
        if (slotIdx < 0 || slotIdx >= 9) return;
        store.clearSlot(slotIdx);
        syncAllInventoryViews();
    }

    /**
     * Java Edition 1.10 準拠 ブロックのスポイト機能 (Pick Block / 中クリック)
     * - ホットバー(0..8)に存在: そのスロットへ即切替
     * - サバイバル: メイン持ち物(9..35)から検索し、空きホットバーまたは選択中スロットと入れ替え
     * - クリエイティブ: 選択中が空ならそこへ、埋まっていれば空きホットバーへ、満杯なら選択中を上書き
     */
    function pickBlockFromWorld(blockId) {
        const bid = blockId | 0;
        if (bid <= 0 || bid === BLOCK_TYPES.SKY) return false;
        const cfg = getBlockConfiguration(bid);
        if (!cfg || cfg.itemdisplay === false) return false;
        const key = idToKey(bid);
        if (!key) return false;

        // 1. ホットバーに既に同アイテムがあれば即フォーカス切替
        for (let i = 0; i < 9; i++) {
            const cur = store.getSlot(i);
            if (cur && cur.key === key) {
                selectSlot(i);
                return true;
            }
        }

        // ホットバーの配置先を決定（選択中が空なら選択中、そうでなければ最初の空きスロット、満杯なら選択中）
        let targetIdx = selectedHotbarIndex;
        if (store.getSlot(targetIdx)) {
            for (let i = 0; i < 9; i++) {
                if (!store.getSlot(i)) {
                    targetIdx = i;
                    break;
                }
            }
        }

        if (isSurvivalMode()) {
            // 2. サバイバル: メイン持ち物 (9..35) から最初に見つかったスタックと交換
            let foundIdx = -1;
            for (let i = 9; i < 36; i++) {
                const cur = store.getSlot(i);
                if (cur && cur.key === key) {
                    foundIdx = i;
                    break;
                }
            }
            if (foundIdx < 0) return false;

            const srcItem = store.getSlot(foundIdx);
            const dstItem = store.getSlot(targetIdx);
            const srcCopy = cloneItemWithDurability(srcItem, srcItem.count);
            const dstCopy = dstItem ? cloneItemWithDurability(dstItem, dstItem.count) : null;
            writeStoreSlot(targetIdx, srcCopy);
            writeStoreSlot(foundIdx, dstCopy);
            selectedHotbarIndex = targetIdx;
            syncAllInventoryViews();
            return true;
        }

        // 3. クリエイティブ: 対象アイテムをセットして即選択
        store.setSlot(targetIdx, key, 1);
        selectedHotbarIndex = targetIdx;
        syncAllInventoryViews();
        return true;
    }

    function addPickedBlock(blockId, count = 1) {
        const bid = blockId | 0;
        const qty = Math.max(1, count | 0);
        if (bid <= 0 || bid === BLOCK_TYPES.SKY) return false;
        const cfg = getBlockConfiguration(bid);
        if (!cfg || cfg.itemdisplay === false) return false;

        const key = idToKey(bid);
        if (!key) return false;

        const { added } = store.addItem(key, qty);
        if (added > 0) {
            syncAllInventoryViews();
            return true;
        }
        return false;
    }

    function consumeSelectedSlot(amount = 1) {
        if (!isSurvivalMode()) return true;
        const taken = store.consumeSlot(selectedHotbarIndex, amount);
        if (taken > 0) {
            syncAllInventoryViews();
            return true;
        }
        return false;
    }

    function hasItemKey(key, minCount = 1) {
        if (!key) return false;
        if (!isSurvivalMode()) return true;
        return store.countItem(key) >= Math.max(1, minCount | 0);
    }

    function consumeItemKey(key, amount = 1) {
        if (!key) return false;
        if (!isSurvivalMode()) return true;
        const qty = Math.max(1, amount | 0);
        if (store.countItem(key) < qty) return false;
        const taken = store.takeItem(key, qty);
        if (taken >= qty) {
            syncAllInventoryViews();
            return true;
        }
        return false;
    }

    /**
     * サバイバル時: 選択中ツールの耐久値を指定量消費する（0以下で破損・消去）
     */
    function damageSelectedTool(amount = 1) {
        if (!isSurvivalMode()) return { damaged: false, broken: false };
        const dmg = Math.max(0, amount | 0);
        if (dmg <= 0) return { damaged: false, broken: false };

        const cur = store.getSlot(selectedHotbarIndex);
        if (!cur || !cur.key) return { damaged: false, broken: false };

        const maxDur = getMaxDurabilityForKey(cur.key);
        if (maxDur <= 0) return { damaged: false, broken: false };

        // Java Edition 1.10 準拠: 耐久力 (Unbreaking) による耐久消費の確率軽減
        const unbreakingLv = getEnchantmentLevel(cur, "unbreaking");
        let actualDmg = 0;
        for (let i = 0; i < dmg; i++) {
            if (rollUnbreakingConsumesDurability(unbreakingLv, false)) actualDmg++;
        }
        if (actualDmg <= 0) {
            const curDurKeep = Number.isInteger(cur.durability) ? cur.durability : maxDur;
            return { damaged: false, broken: false, key: cur.key, durability: curDurKeep, maxDurability: maxDur };
        }

        const curDur = Number.isInteger(cur.durability) ? cur.durability : maxDur;
        const nextDur = curDur - actualDmg;

        if (nextDur <= 0) {
            const brokenKey = cur.key;
            store.clearSlot(selectedHotbarIndex);
            syncAllInventoryViews();
            return { damaged: true, broken: true, key: brokenKey, durability: 0, maxDurability: maxDur };
        }

        cur.durability = nextDur;
        syncAllInventoryViews();
        return { damaged: true, broken: false, key: cur.key, durability: nextDur, maxDurability: maxDur };
    }

    function dropFromSelectedSlot(dropAll = false) {
        const cur = store.getSlot(selectedHotbarIndex);
        if (!cur) return null;
        const bid = keyToId(cur.key);
        if (!bid || bid === BLOCK_TYPES.SKY) return null;

        const metaCopy = cloneItemWithDurability(cur, 1);
        if (!isSurvivalMode()) {
            return {
                blockId: bid,
                key: cur.key,
                count: dropAll ? getMaxStackForKey(cur.key) : 1,
                durability: metaCopy?.durability ?? null,
                enchantments: metaCopy?.enchantments ?? null,
                customName: metaCopy?.customName || "",
                repairCost: metaCopy?.repairCost || 0
            };
        }

        const dropCount = dropAll ? cur.count : 1;
        store.consumeSlot(selectedHotbarIndex, dropCount);
        syncAllInventoryViews();
        return {
            blockId: bid,
            key: cur.key,
            count: dropCount,
            durability: metaCopy?.durability ?? null,
            enchantments: metaCopy?.enchantments ?? null,
            customName: metaCopy?.customName || "",
            repairCost: metaCopy?.repairCost || 0
        };
    }

    function getHotbarKeys() {
        const out = new Array(9).fill("");
        for (let i = 0; i < 9; i++) {
            const cur = store.getSlot(i);
            out[i] = cur ? cur.key : "";
        }
        return out;
    }

    function exportHotbarState() {
        return {
            hotbarKeys: getHotbarKeys(),
            selectedHotbarIndex
        };
    }

    async function restoreHotbarState(savedPlayerState) {
        const hotbarKeys = Array.isArray(savedPlayerState?.hotbarKeys) ? savedPlayerState.hotbarKeys : [];

        for (let i = 0; i < 9; i++) {
            const key = hotbarKeys[i];
            if (!key || typeof key !== "string") {
                if (!store.getSlot(i)) store.clearSlot(i);
                continue;
            }
            const blockId = keyToId(key);
            if (!blockId || blockId === BLOCK_TYPES.SKY) continue;
            const cfg = getBlockConfiguration(blockId);
            if (!cfg || cfg.itemdisplay === false) continue;

            // PlayerData.importNBT で個数復元済みならそれを優先、未設定時のみ補完
            const existing = store.getSlot(i);
            if (!existing || existing.key !== key) {
                store.setSlot(i, key, 1);
            }
        }

        const rawSlot = Number(savedPlayerState?.selectedHotbarIndex);
        selectedHotbarIndex = Number.isInteger(rawSlot) ? Math.max(0, Math.min(8, rawSlot)) : 0;
        syncAllInventoryViews();

        for (let i = 0; i < inventoryEntries.length; i++) {
            const el = inventoryEntries[i].el;
            el.classList.toggle("active", activeBlockType > 0 && Number(el.dataset.blocktype) === activeBlockType);
        }
    }

    function syncFromPlayerData() {
        if (store.data && Number.isInteger(store.data.selectedItemSlot)) {
            selectedHotbarIndex = Math.max(0, Math.min(8, store.data.selectedItemSlot));
        }
        updatePanelModeVisibility();
        syncAllInventoryViews();
    }

    return {
        get isOpen() { return isOpen; },
        get activeBlockType() { return activeBlockType; },
        get selectedHotbarIndex() { return selectedHotbarIndex; },
        init,
        open,
        openCraftingTable,
        close,
        containsTarget: (target) => !!(inventoryContainer && inventoryContainer.contains(target)),
        selectSlot,
        stepSlot,
        getHotbarKeys,
        setHotbarSlotKey,
        clearHotbarSlot,
        pickBlockFromWorld,
        addPickedBlock,
        consumeSelectedSlot,
        hasItemKey,
        consumeItemKey,
        damageSelectedTool,
        dropFromSelectedSlot,
        getSelectedSlotItem: () => store.getSlot(selectedHotbarIndex),
        syncFromPlayerData,
        setGameMode: () => {
            updatePanelModeVisibility();
            syncAllInventoryViews();
        },
        exportHotbarState,
        restoreHotbarState,
        createInventoryItemPreview,
        createHotbarItemPreview
    };
}