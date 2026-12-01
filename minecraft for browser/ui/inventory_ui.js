"use strict";
import * as THREE from '../build/three.module.js';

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

function computeRedstoneWireHex(power) {
    const f = Math.max(0, Math.min(15, power | 0)) / 15.0;
    const r = Math.min(1.0, f * 0.6 + (f > 0 ? 0.4 : 0.3));
    const g = Math.max(0.0, Math.min(1.0, f * f * 0.7 - 0.5));
    const b = Math.max(0.0, Math.min(1.0, f * f * 0.6 - 0.7));
    return ((Math.round(r * 255) & 255) << 16) | ((Math.round(g * 255) & 255) << 8) | (Math.round(b * 255) & 255);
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
    if (cfg && cfg.name === "redstone_wire") {
        return computeRedstoneWireHex(maskedMeta & 15);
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

    // サバイバル＆クラフト UI 状態
    let craftingGridSize = 2; // 2 (2x2) | 3 (3x3)
    let isCraftingTableSession = false;
    let craftingSlots = new Array(9).fill(null); // [{ key, count } | null]
    let currentCraftMatch = null;
    let cursorItem = null; // { key, count } | null
    let recipeBookOpen = false;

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
    const craftingGridEl = document.getElementById("crafting-grid");
    const craftingOutputEl = document.getElementById("crafting-output-slot");
    const craftGridBadgeEl = document.getElementById("craft-grid-badge");
    const btnRecipeBookToggle = document.getElementById("btn-recipe-book-toggle");
    const recipeBookPanelEl = document.getElementById("recipe-book-panel");
    const recipeBookListEl = document.getElementById("recipe-book-list");
    const cursorItemEl = document.getElementById("inv-cursor-item");

    if (inventoryContainer) inventoryContainer.style.display = "none";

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

    function updateTooltipInstant() {
        if (!tooltipEl || !isOpen) return;

        const targetEl = document.elementFromPoint(lastMouseX, lastMouseY);
        const itemEl = targetEl?.closest(".inventory-item, .inv-slot");

        if (itemEl && itemEl.dataset.blocktype) {
            const blockId = Number(itemEl.dataset.blocktype);
            const cfg = getBlockConfiguration(blockId);
            if (cfg) {
                tooltipEl.textContent = cfg.name || "Unknown";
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
            tooltipEl.textContent = cfg?.name || "Unknown";
            tooltipEl.style.display = "block";
        });

        element.addEventListener("mouseleave", () => {
            if (!tooltipEl) return;
            tooltipEl.style.display = "none";
        });
    }

    function ensureTooltip() {
        if (tooltipEl) return;
        tooltipEl = document.createElement("div");
        tooltipEl.style.position = "fixed";
        tooltipEl.style.pointerEvents = "none";
        tooltipEl.style.padding = "4px 8px";
        tooltipEl.style.background = "rgba(0,0,0,0.85)";
        tooltipEl.style.color = "#fff";
        tooltipEl.style.fontSize = "12px";
        tooltipEl.style.borderRadius = "4px";
        tooltipEl.style.whiteSpace = "nowrap";
        tooltipEl.style.zIndex = "9999";
        tooltipEl.style.display = "none";
        tooltipEl.style.border = "1px solid #555";
        document.body.appendChild(tooltipEl);

        document.addEventListener("mousemove", (e) => {
            lastMouseX = e.clientX;
            lastMouseY = e.clientY;
            if (cursorItemEl && cursorItem) {
                cursorItemEl.style.left = `${e.clientX}px`;
                cursorItemEl.style.top = `${e.clientY}px`;
            }
            if (!tooltipEl || tooltipEl.style.display === "none") return;
            updateTooltipPosition(e.clientX, e.clientY);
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
        return out;
    }

    function writeStoreSlot(slotIdx, item) {
        if (!item || !item.key || item.count <= 0) {
            store.clearSlot(slotIdx);
            return;
        }
        store.setSlot(slotIdx, item.key, item.count);
        const stored = store.getSlot(slotIdx);
        if (stored && Number.isInteger(item.durability) && item.durability >= 0) {
            stored.durability = item.durability;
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

        slotEl.dataset.blocktype = bid > 0 ? String(bid) : "";

        // 同一アイテムなら数値バッジと耐久値バーだけ即更新してキャンバス再生成を回避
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
        });
    }

    // --- HUD ホットバー DOM 初期化 ---
    const hotbarEl = document.getElementById("hotbar");
    const hotbarSlotEls = new Array(9);
    if (hotbarEl) {
        hotbarEl.innerHTML = "";
        for (let i = 0; i < 9; i++) {
            const item = document.createElement("div");
            item.className = "hotbar-item";
            if (i === 0) item.classList.add("active");
            item.dataset.blocktype = "";
            item.dataset.slotIndex = String(i);
            hotbarEl.appendChild(item);
            hotbarSlotEls[i] = item;
        }

        hotbarEl.addEventListener("click", (e) => {
            const slotEl = e.target.closest(".hotbar-item");
            if (!slotEl) return;
            const idx = Number(slotEl.dataset.slotIndex);
            if (Number.isInteger(idx) && idx >= 0 && idx < 9) {
                selectSlot(idx);
            }
        });
    }

    // --- サバイバル36スロット DOM 参照 ---
    const survivalSlotEls = new Array(36);
    let craftingSlotEls = [];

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
            renderCraftingSlotsUI();
            if (recipeBookOpen) renderRecipeBookList();
        }
        syncActiveBlockFromSelectedSlot();
    }

    // --- スロット共通クリック操作（左クリック全移動・右クリック分割/1個設置・Shift高速移動） ---
    function handleSlotClick(getSlotFn, setSlotFn, isRightClick, isShiftClick, slotIndexForShift = -1) {
        const cur = getSlotFn();

        // Shift + 左クリック: ホットバー(0..8) ⇔ メイン持ち物(9..35) へ高速移動
        if (isShiftClick && !isRightClick && slotIndexForShift >= 0) {
            if (!cur) return;
            const inHotbar = slotIndexForShift < 9;
            const start = inHotbar ? 9 : 0;
            const end = inHotbar ? 36 : 9;
            const maxStack = getMaxStackForKey(cur.key);
            let remaining = cur.count;

            // 同種スタックへ合体
            for (let i = start; i < end && remaining > 0; i++) {
                const dst = store.getSlot(i);
                if (dst && dst.key === cur.key && dst.count < maxStack) {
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
                } else if (cur.key === cursorItem.key && cur.count < maxStack) {
                    const space = maxStack - cur.count;
                    const put = Math.min(space, cursorItem.count);
                    setSlotFn({ key: cur.key, count: cur.count + put });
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
                } else if (cur.key === cursorItem.key && cur.count < maxStack) {
                    setSlotFn({ key: cur.key, count: cur.count + 1 });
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

    function returnItemToInventoryOrDrop(key, count) {
        if (!key || count <= 0) return;
        const { remaining } = store.addItem(key, count);
        if (remaining > 0 && typeof onDropOverflow === "function") {
            const bid = keyToId(key);
            if (bid > 0) onDropOverflow(bid, remaining);
        }
    }

    function returnCraftingGridToInventory() {
        for (let i = 0; i < craftingSlots.length; i++) {
            const item = craftingSlots[i];
            if (item && item.key && item.count > 0) {
                returnItemToInventoryOrDrop(item.key, item.count);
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
            slotEl.addEventListener("contextmenu", (e) => e.preventDefault());
            slotEl.addEventListener("mousedown", (e) => {
                e.preventDefault();
                e.stopPropagation();
                handleSlotClick(
                    () => craftingSlots[i],
                    (next) => { craftingSlots[i] = next; },
                    e.button === 2,
                    false,
                    -1
                );
            });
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

        const createManagedSlot = (slotIdx) => {
            const slotEl = document.createElement("div");
            slotEl.className = "inv-slot";
            slotEl.dataset.slotIndex = String(slotIdx);
            attachTooltip(slotEl, () => Number(slotEl.dataset.blocktype || 0));
            slotEl.addEventListener("contextmenu", (e) => e.preventDefault());
            slotEl.addEventListener("mousedown", (e) => {
                e.preventDefault();
                e.stopPropagation();
                handleSlotClick(
                    () => store.getSlot(slotIdx),
                    (next) => {
                        writeStoreSlot(slotIdx, next);
                    },
                    e.button === 2,
                    !!e.shiftKey,
                    slotIdx
                );
            });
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
            craftingOutputEl.addEventListener("mousedown", (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (e.button === 0) handleCraftingOutputClick(!!e.shiftKey);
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

        if (inventoryTabsEl) inventoryTabsEl.style.display = lockToSurvivalView ? "none" : "flex";
        if (inventoryModeTitleEl) {
            inventoryModeTitleEl.style.display = lockToSurvivalView ? "flex" : "none";
            inventoryModeTitleEl.textContent = isCraftingTableSession ? "作業台 (3×3)" : "持ち物・クラフト";
        }
        if (inventoryPanelEl) inventoryPanelEl.classList.toggle("survival-compact", showSurvivalView);
        if (creativeCatalogEl) creativeCatalogEl.style.display = showSurvivalView ? "none" : "grid";
        if (survivalViewEl) survivalViewEl.style.display = showSurvivalView ? "flex" : "none";

        if (showSurvivalView) {
            renderSurvivalSlots();
            refreshCraftingOutput();
            if (recipeBookOpen) renderRecipeBookList();
        }
    }

    function setActiveInventoryTab(tabId) {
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

            item.addEventListener("click", (e) => {
                e.stopPropagation();
                for (let j = 0; j < inventoryEntries.length; j++) {
                    inventoryEntries[j].el.classList.remove("active");
                }
                item.classList.add("active");
                const key = idToKey(blockId);
                if (key) {
                    const maxStack = getMaxStackForKey(key);
                    store.setSlot(selectedHotbarIndex, key, e.shiftKey ? maxStack : 1);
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
        isOpen = false;
        isCraftingTableSession = false;

        // カーソル保持中・クラフト枠残置中のアイテムを紛失せず持ち物へ自動返却
        if (cursorItem && cursorItem.key && cursorItem.count > 0) {
            returnItemToInventoryOrDrop(cursorItem.key, cursorItem.count);
            cursorItem = null;
            renderCursorItem();
        }
        returnCraftingGridToInventory();
        syncAllInventoryViews();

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
        const c = (count !== null && count !== undefined) ? count : (isSurvivalMode() ? 1 : 1);
        store.setSlot(slotIdx, key, c);
        syncAllInventoryViews();
    }

    function clearHotbarSlot(slotIdx) {
        if (slotIdx < 0 || slotIdx >= 9) return;
        store.clearSlot(slotIdx);
        syncAllInventoryViews();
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

        const curDur = Number.isInteger(cur.durability) ? cur.durability : maxDur;
        const nextDur = curDur - dmg;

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

        if (!isSurvivalMode()) {
            return { blockId: bid, key: cur.key, count: dropAll ? MAX_STACK_SIZE : 1 };
        }

        const dropCount = dropAll ? cur.count : 1;
        store.consumeSlot(selectedHotbarIndex, dropCount);
        syncAllInventoryViews();
        return { blockId: bid, key: cur.key, count: dropCount };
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
                store.setSlot(i, key, isSurvivalMode() ? 1 : 1);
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