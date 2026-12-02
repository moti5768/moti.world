"use strict";
import * as THREE from '../build/three.module.js';
import { getRawBlockId } from '../blockstate.js';

/* ======================================================
   【ドロップアイテム管理エンジン】(entities/item_entity_manager.js)
   - Minecraft Java Edition ItemEntity.java 準拠
   - 20TPS 重力(-0.04) / 空気抵抗(0.98) / 地上摩擦(0.588) / 水中浮力
   - 3Dブロック(0.25倍) & 2Dピクセル押し出し(1/16厚・0.5倍) の回転・上下浮遊
   - 同種スタック自動合体(最大64)・プレイヤー吸着回収・6000 ticks(5分)デスポーン
   - セーブ＆ロード (exportState / importState) 対応
   ====================================================== */

const ITEM_GRAVITY = 0.04;
const ITEM_DRAG_AIR = 0.98;
const ITEM_GROUND_FRICTION = 0.6 * 0.98; // 0.588
const ITEM_WATER_DRAG = 0.99;
const ITEM_HALF_WIDTH = 0.125;           // Java Edition 当たり判定 0.25 x 0.25
const ITEM_HEIGHT = 0.25;
const MAX_STACK_SIZE = 64;
const MAX_ITEM_ENTITIES = 128;
const DESPAWN_AGE_TICKS = 6000;          // 5分 (20TPS x 300s)
const MERGE_CHECK_INTERVAL = 5;          // 5 ticks ごとに近傍スタック合体判定
const MERGE_RADIUS_SQ = 0.85 * 0.85;
const PICKUP_XZ_RANGE = 1.15;            // プレイヤー AABB 拡張 +1.0 相当
const PICKUP_Y_RANGE = 0.75;
const MAGNET_RANGE_SQ = 1.65 * 1.65;

const EXTRUDE_DEPTH = 1.0 / 16.0;
const HALF_DEPTH = EXTRUDE_DEPTH * 0.5;
const DEFAULT_GRASS_HEX = 0x91BD59;
const DEFAULT_FOLIAGE_HEX = 0x77AB2F;

// 2D 押し出しジオメトリ＆テクスチャ共有キャッシュ
const _drop2DCache = new Map();
const _drop2DFallbackGeo = (() => {
    const g = new THREE.PlaneGeometry(1, 1);
    const col = new Float32Array(g.attributes.position.count * 3);
    col.fill(1.0);
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    return g;
})();

function buildExtruded2DGeometry(img) {
    const w = Math.min(32, Math.max(1, img.width | 0));
    const h = Math.min(32, Math.max(1, img.height | 0));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return { geometry: _drop2DFallbackGeo, isGrayscale: false };

    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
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
        const diff = Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]);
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
        pos.push(x0, y0, z0, x1, y1, z1, x2, y2, z2, x3, y3, z3);
        uv.push(u0, v0, u1, v1, u2, v2, u3, v3);
        for (let k = 0; k < 4; k++) col.push(shade, shade, shade);
        idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
        vCount += 4;
    }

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
    geom.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geom.setIndex(idx);
    geom.computeBoundingSphere();
    return { geometry: geom, isGrayscale };
}

function tintDropLayerCanvas(img, tintHex) {
    const w = img.naturalWidth || img.width || 16;
    const h = img.naturalHeight || img.height || 16;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);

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

function loadDrop2DEntry(iconSpec, onReady) {
    if (!iconSpec) return null;
    const spec = (typeof iconSpec === 'string')
        ? { cacheKey: iconSpec, texture: iconSpec, color: null, overlay: null, overlayColor: null }
        : iconSpec;
    if (!spec.texture) return null;

    const cached = _drop2DCache.get(spec.cacheKey);
    if (cached) {
        if (cached.ready && onReady) onReady(cached);
        else if (!cached.ready && onReady) cached.callbacks.push(onReady);
        return cached;
    }

    const entry = {
        ready: false,
        failed: false,
        texture: null,
        geometry: _drop2DFallbackGeo,
        isGrayscale: false,
        callbacks: onReady ? [onReady] : []
    };
    _drop2DCache.set(spec.cacheKey, entry);

    const finalize = (srcDrawable, isComposite) => {
        const tex = new THREE.Texture(srcDrawable);
        tex.magFilter = THREE.NearestFilter;
        tex.minFilter = THREE.NearestFilter;
        tex.generateMipmaps = false;
        tex.needsUpdate = true;

        const built = buildExtruded2DGeometry(srcDrawable);
        entry.texture = tex;
        entry.geometry = built.geometry;
        entry.isGrayscale = isComposite ? false : built.isGrayscale;
        entry.ready = true;

        const cbs = entry.callbacks;
        entry.callbacks = [];
        for (let i = 0; i < cbs.length; i++) cbs[i](entry);
    };

    const fail = () => {
        entry.failed = true;
        entry.ready = true;
        const cbs = entry.callbacks;
        entry.callbacks = [];
        for (let i = 0; i < cbs.length; i++) cbs[i](entry);
    };

    const img = new Image();
    img.onload = () => {
        const needsTintOrOverlay = (typeof spec.color === 'number') || !!spec.overlay;
        if (!needsTintOrOverlay) {
            finalize(img, false);
            return;
        }

        const baseCanvas = tintDropLayerCanvas(img, typeof spec.color === 'number' ? spec.color : 0xffffff);
        if (!spec.overlay) {
            finalize(baseCanvas, true);
            return;
        }

        const ovImg = new Image();
        ovImg.onload = () => {
            const ovCanvas = tintDropLayerCanvas(ovImg, typeof spec.overlayColor === 'number' ? spec.overlayColor : 0xffffff);
            const bCtx = baseCanvas.getContext('2d');
            bCtx.imageSmoothingEnabled = false;
            bCtx.drawImage(ovCanvas, 0, 0, baseCanvas.width, baseCanvas.height);
            finalize(baseCanvas, true);
        };
        ovImg.onerror = () => finalize(baseCanvas, true);
        ovImg.src = spec.overlay;
    };
    img.onerror = fail;
    img.src = spec.texture;
    return entry;
}

function cloneBlockGeometryForDrop(srcGeom) {
    const geom = srcGeom.clone();
    const posAttr = geom.getAttribute('position');
    const normAttr = geom.getAttribute('normal');
    const vCount = posAttr ? posAttr.count : 0;

    const baseShades = new Float32Array(vCount);
    const colors = new Float32Array(vCount * 3);
    const biomeColors = new Uint8Array(vCount * 3); // 0埋め -> シェーダーが標準Plains緑へ自動フォールバック

    for (let i = 0; i < vCount; i++) {
        let fw = 1.0;
        if (normAttr) {
            const ny = normAttr.getY(i);
            const nz = normAttr.getZ(i);
            if (ny > 0.5) fw = 1.0;
            else if (ny < -0.5) fw = 0.52;
            else if (Math.abs(nz) > 0.5) fw = 0.68;
            else fw = 0.84;
        }
        baseShades[i] = fw;
        const i3 = i * 3;
        colors[i3] = fw;
        colors[i3 + 1] = 0;
        colors[i3 + 2] = 0;
    }

    geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geom.setAttribute('aBiomeColor', new THREE.BufferAttribute(biomeColors, 3, true));
    return { geom, baseShades };
}

export function createItemEntityManager(deps) {
    const {
        scene,
        chunkHeight = 256,
        blockTypes,
        blockConfigFastArray,
        isChunkLoaded,
        getWorldRawLoaded,
        getBlockConfiguration,
        getBlockGeometry,
        getBlockMaterialsFast,
        getTextureAnimator = null,
        getWorldLightCell,
        lightLevelFactors,
        sharedSkyUniform,
        sharedBrightnessUniform,
        idToKey,
        keyToId,
        getPlayerPosition,
        getPlayerHeight,
        onPickupItem,
        spawnEffectParticle = null
    } = deps;

    const items = [];
    const _tmpBox = new THREE.Box3();
    const _tmpCenter = new THREE.Vector3();
    const _tmpSize = new THREE.Vector3();

    function resolvePreviewMeta(cfg) {
        const rawMeta = (cfg.previewState !== null && cfg.previewState !== undefined)
            ? cfg.previewState
            : (cfg.defaultState ?? 0);
        return rawMeta & (cfg.stateMask ?? 0xFFF);
    }

    function resolve2DIconSpec(cfg) {
        if (cfg.itemIcon) {
            if (typeof cfg.itemIcon === "string") {
                return { cacheKey: cfg.itemIcon, texture: cfg.itemIcon, color: null, overlay: null, overlayColor: null };
            }
            const tex = cfg.itemIcon.texture || null;
            if (!tex) return null;
            const color = (typeof cfg.itemIcon.color === "number") ? cfg.itemIcon.color : null;
            const overlay = cfg.itemIcon.overlay || null;
            const overlayColor = (typeof cfg.itemIcon.overlayColor === "number") ? cfg.itemIcon.overlayColor : null;
            const cacheKey = (color === null && !overlay)
                ? tex
                : `${tex}|${color ?? ""}|${overlay ?? ""}|${overlayColor ?? ""}`;
            return { cacheKey, texture: tex, color, overlay, overlayColor };
        }
        if (cfg.previewType === "2D") {
            const tex = cfg.previewTexture || cfg.textures?.all || cfg.textures?.side || cfg.textures?.top || null;
            return tex ? { cacheKey: tex, texture: tex, color: null, overlay: null, overlayColor: null } : null;
        }
        return null;
    }

    function resolve2DTintHex(cfg, maskedMeta, isGrayscale) {
        const variant = cfg._compiledVariants ? cfg._compiledVariants[maskedMeta] : null;
        const explicitColor = (variant && variant.defaultColor !== undefined)
            ? variant.defaultColor
            : (cfg.defaultColor ?? 0xffffff);

        if (explicitColor !== 0xffffff) {
            if (!cfg.itemIcon || (typeof cfg.itemIcon === "object" && cfg.itemIcon.tint === true)) {
                return explicitColor;
            }
        }
        if (cfg.biomeTint && isGrayscale) {
            return (cfg.biomeTint === "foliage") ? DEFAULT_FOLIAGE_HEX : DEFAULT_GRASS_HEX;
        }
        return 0xffffff;
    }

    function buildVisualForItem(ent, blockId, cfg) {
        const root = new THREE.Group();
        const spinGroup = new THREE.Group();
        root.add(spinGroup);

        ent.mesh = root;
        ent.spinGroup = spinGroup;
        ent.isLightSource = !!(cfg.lightLevel > 0 || cfg.isLightSource);
        ent.ownedGeom = null;
        ent.ownedMat = null;
        ent.baseShades = null;
        ent.tintColor = new THREE.Color(0xffffff);
        ent.mode = "block3d";
        ent.lastLightCell = -1;

        const attach3D = () => {
            const maskedMeta = resolvePreviewMeta(cfg);
            const srcGeom = getBlockGeometry(cfg.previewGeometryType || cfg.geometryType, cfg, maskedMeta);
            const mats = getBlockMaterialsFast(blockId, maskedMeta);
            if (!srcGeom || !mats) return false;

            const { geom, baseShades } = cloneBlockGeometryForDrop(srcGeom);
            const mesh = new THREE.Mesh(geom, mats);

            mesh.updateMatrixWorld(true);
            _tmpBox.setFromObject(mesh);
            _tmpBox.getCenter(_tmpCenter);
            _tmpBox.getSize(_tmpSize);
            mesh.position.sub(_tmpCenter);

            const maxDim = Math.max(_tmpSize.x, _tmpSize.y, _tmpSize.z, 1.0);
            const holder = new THREE.Group();
            holder.add(mesh);
            const dropScale = (typeof cfg.dropScale === "number" && cfg.dropScale > 0) ? cfg.dropScale : 0.25;
            holder.scale.setScalar(dropScale / maxDim);

            spinGroup.add(holder);
            ent.mode = "block3d";
            ent.ownedGeom = geom;
            ent.baseShades = baseShades;
            ent.lastLightCell = -1;
            return true;
        };

        const iconSpec = resolve2DIconSpec(cfg);
        if (iconSpec) {
            const maskedMeta = resolvePreviewMeta(cfg);
            const mat = new THREE.MeshBasicMaterial({
                color: 0xffffff,
                vertexColors: true,
                alphaTest: 0.5,
                side: THREE.DoubleSide
            });
            const mesh = new THREE.Mesh(_drop2DFallbackGeo, mat);
            mesh.scale.setScalar(0.5);
            spinGroup.add(mesh);

            ent.mode = "item2d";
            ent.ownedMat = mat;
            ent.tintColor.setHex(resolve2DTintHex(cfg, maskedMeta, false));

            const anim = (typeof getTextureAnimator === "function") ? getTextureAnimator() : null;
            if (anim && cfg.animated) {
                const animCfg = (cfg.animated === true) ? {} : cfg.animated;
                const animTex = anim.getOrCreateTexture(animCfg.texture || iconSpec.texture, animCfg);
                if (animTex) {
                    mat.map = animTex;
                    mat.needsUpdate = true;
                    ent.lastLightCell = -1;
                }
            } else {
                loadDrop2DEntry(iconSpec, (entry) => {
                    if (ent.disposed) return;
                    if (entry.failed || !entry.texture) {
                        spinGroup.remove(mesh);
                        mat.dispose();
                        ent.ownedMat = null;
                        if (cfg.geometryType !== "none") attach3D();
                        return;
                    }
                    mesh.geometry = entry.geometry;
                    mat.map = entry.texture;
                    mat.needsUpdate = true;
                    ent.tintColor.setHex(resolve2DTintHex(cfg, maskedMeta, entry.isGrayscale));
                    ent.lastLightCell = -1;
                });
            }
        } else {
            attach3D();
        }

        scene.add(root);
    }

    function disposeItemEntity(ent) {
        if (!ent || ent.disposed) return;
        ent.disposed = true;
        if (ent.mesh && ent.mesh.parent) {
            ent.mesh.parent.remove(ent.mesh);
        }
        if (ent.ownedGeom) {
            ent.ownedGeom.dispose();
            ent.ownedGeom = null;
        }
        if (ent.ownedMat) {
            ent.ownedMat.dispose();
            ent.ownedMat = null;
        }
        ent.mesh = null;
        ent.spinGroup = null;
        ent.baseShades = null;
    }

    function removeAtIndex(idx) {
        if (idx < 0 || idx >= items.length) return;
        disposeItemEntity(items[idx]);
        items.splice(idx, 1);
    }

    function isSolidBlockAt(bx, by, bz) {
        if (by < 0) return true;
        if (by >= chunkHeight) return false;
        const raw = getWorldRawLoaded(bx, by, bz);
        if (raw <= 0) return false;
        const id = getRawBlockId(raw);
        const cfg = blockConfigFastArray[id];
        return !!(cfg && cfg.collision !== false);
    }

    function isInWaterAt(x, y, z) {
        const by = Math.floor(y) | 0;
        if (by < 0 || by >= chunkHeight) return false;
        const raw = getWorldRawLoaded(Math.floor(x) | 0, by, Math.floor(z) | 0);
        if (raw <= 0) return false;
        return getRawBlockId(raw) === blockTypes.WATER;
    }

    function emitBurnSmoke(ent, count = 3) {
        if (typeof spawnEffectParticle !== "function") return;
        for (let k = 0; k < count; k++) {
            spawnEffectParticle(
                "smoke",
                ent.x + (Math.random() - 0.5) * 0.25,
                ent.y + 0.15 + Math.random() * 0.2,
                ent.z + (Math.random() - 0.5) * 0.25,
                (Math.random() - 0.5) * 0.04,
                0.05 + Math.random() * 0.04,
                (Math.random() - 0.5) * 0.04,
                0.75
            );
        }
    }

    /**
     * Java Edition ItemEntity 準拠の環境消滅判定（溶岩即焼失・炎/延焼ダメージ消滅・サボテン接触消滅）
     * @returns {boolean} 消滅した場合は true
     */
    function checkItemHazards(ent) {
        const minX = Math.floor(ent.x - 0.16);
        const maxX = Math.floor(ent.x + 0.16);
        const minY = Math.floor(ent.y - 0.02);
        const maxY = Math.floor(ent.y + ITEM_HEIGHT);
        const minZ = Math.floor(ent.z - 0.16);
        const maxZ = Math.floor(ent.z + 0.16);

        let inWater = false;
        let inLava = false;
        let inFire = false;
        let hitCactus = false;

        for (let y = minY; y <= maxY; y++) {
            if (y < 0 || y >= chunkHeight) continue;
            for (let x = minX; x <= maxX; x++) {
                for (let z = minZ; z <= maxZ; z++) {
                    const raw = getWorldRawLoaded(x, y, z);
                    if (raw <= 0) continue;
                    const id = getRawBlockId(raw);
                    if (id === blockTypes.WATER) inWater = true;
                    else if (id === blockTypes.LAVA) inLava = true;
                    else if (blockTypes.FIRE && id === blockTypes.FIRE) inFire = true;
                    else if (blockTypes.CACTUS && id === blockTypes.CACTUS) hitCactus = true;
                }
            }
        }

        if (inWater) {
            ent.fireTicks = 0;
        }
        if (inLava) {
            emitBurnSmoke(ent, 5);
            return true;
        }
        if (hitCactus) {
            emitBurnSmoke(ent, 2);
            return true;
        }
        if (inFire) {
            ent.fireTicks = 60;
            if ((ent.age & 1) === 0) {
                ent.health -= 1;
                emitBurnSmoke(ent, 1);
            }
            if (ent.health <= 0) {
                emitBurnSmoke(ent, 4);
                return true;
            }
        } else if (ent.fireTicks > 0) {
            ent.fireTicks--;
            if ((ent.fireTicks % 6) === 0) {
                ent.health -= 1;
                emitBurnSmoke(ent, 1);
                if (ent.health <= 0) {
                    emitBurnSmoke(ent, 3);
                    return true;
                }
            }
        }
        return false;
    }

    function collidesSolid(cx, botY, cz) {
        const minX = Math.floor(cx - ITEM_HALF_WIDTH);
        const maxX = Math.floor(cx + ITEM_HALF_WIDTH);
        const minY = Math.floor(botY);
        const maxY = Math.floor(botY + ITEM_HEIGHT - 0.001);
        const minZ = Math.floor(cz - ITEM_HALF_WIDTH);
        const maxZ = Math.floor(cz + ITEM_HALF_WIDTH);

        for (let y = minY; y <= maxY; y++) {
            for (let x = minX; x <= maxX; x++) {
                for (let z = minZ; z <= maxZ; z++) {
                    if (isSolidBlockAt(x, y, z)) return true;
                }
            }
        }
        return false;
    }

    function applyLightToItem(ent) {
        const bx = Math.floor(ent.x) | 0;
        const by = Math.max(0, Math.min(chunkHeight - 1, Math.floor(ent.y + 0.15) | 0));
        const bz = Math.floor(ent.z) | 0;
        const rawCell = getWorldLightCell(bx, by, bz);
        const lightCell = (rawCell >= 0) ? rawCell : 0xF0;

        if (ent.mode === "block3d" && ent.ownedGeom && ent.baseShades) {
            if (lightCell === ent.lastLightCell) return;
            ent.lastLightCell = lightCell;

            const sky = lightLevelFactors[(lightCell >> 4) & 15];
            const blk = lightLevelFactors[lightCell & 15];
            const colorAttr = ent.ownedGeom.attributes.color;
            const arr = colorAttr.array;
            const shades = ent.baseShades;
            for (let i = 0, len = shades.length; i < len; i++) {
                const fw = shades[i];
                const i3 = i * 3;
                arr[i3] = sky * fw;
                arr[i3 + 1] = blk * fw;
                arr[i3 + 2] = 0;
            }
            colorAttr.needsUpdate = true;
            return;
        }

        if (ent.mode === "item2d" && ent.ownedMat) {
            let lit = 1.0;
            if (!ent.isLightSource) {
                const skyFactor = sharedSkyUniform ? sharedSkyUniform.value : 1.0;
                const brightness = sharedBrightnessUniform ? sharedBrightnessUniform.value : 1.0;
                const sky = lightLevelFactors[(lightCell >> 4) & 15] * skyFactor;
                const blk = lightLevelFactors[lightCell & 15];
                lit = Math.max(0.08, Math.min(1.0, Math.max(sky, blk) * brightness));
            }
            ent.ownedMat.color.setRGB(
                ent.tintColor.r * lit,
                ent.tintColor.g * lit,
                ent.tintColor.b * lit
            );
        }
    }

    /**
     * ドロップアイテムを1スタック生成する
     */
    function spawn(blockId, x, y, z, options = null) {
        const bid = blockId | 0;
        if (bid <= 0 || bid === blockTypes.SKY) return null;

        const cfg = getBlockConfiguration(bid);
        if (!cfg || cfg.geometryType === "water") return null;
        if (cfg.geometryType === "none" && !resolve2DIconSpec(cfg)) return null;

        if (items.length >= MAX_ITEM_ENTITIES) {
            removeAtIndex(0);
        }

        const maxStack = (Number.isInteger(cfg.maxStackSize) && cfg.maxStackSize > 0) ? cfg.maxStackSize : MAX_STACK_SIZE;
        const vx = (options && Number.isFinite(options.vx)) ? options.vx : ((Math.random() - 0.5) * 0.16);
        const vy = (options && Number.isFinite(options.vy)) ? options.vy : 0.2;
        const vz = (options && Number.isFinite(options.vz)) ? options.vz : ((Math.random() - 0.5) * 0.16);
        const count = Math.max(1, Math.min(maxStack, (options && Number.isInteger(options.count)) ? options.count : 1));
        const pickupDelay = (options && Number.isInteger(options.pickupDelay)) ? Math.max(0, options.pickupDelay) : 10;
        const age = (options && Number.isInteger(options.age)) ? Math.max(0, options.age) : 0;

        const ent = {
            blockId: bid,
            count,
            x, y, z,
            prevX: x, prevY: y, prevZ: z,
            vx, vy, vz,
            onGround: false,
            age,
            pickupDelay,
            health: 5,
            fireTicks: 0,
            bobOffset: Math.random() * Math.PI * 2,
            disposed: false,
            mesh: null,
            spinGroup: null
        };

        buildVisualForItem(ent, bid, cfg);
        ent.mesh.position.set(x, y + 0.25, z);
        applyLightToItem(ent);
        items.push(ent);
        return ent;
    }

    /**
     * ブロック破壊時の標準ドロップ（ブロック中心付近から小さく跳ねる）
     */
    function spawnBlockDrop(blockId, bx, by, bz, count = 1) {
        const ox = bx + 0.5 + (Math.random() - 0.5) * 0.3;
        const oy = by + 0.35 + (Math.random() - 0.5) * 0.15;
        const oz = bz + 0.5 + (Math.random() - 0.5) * 0.3;
        return spawn(blockId, ox, oy, oz, {
            vx: (Math.random() - 0.5) * 0.16,
            vy: 0.2,
            vz: (Math.random() - 0.5) * 0.16,
            count,
            pickupDelay: 10
        });
    }

    /**
     * プレイヤーの Q キー投げ捨て（Java Edition Player#drop 準拠: 40 ticks 回収猶予）
     */
    function spawnPlayerThrow(blockId, eyeX, eyeY, eyeZ, dirX, dirY, dirZ, count = 1) {
        const spreadAngle = Math.random() * Math.PI * 2;
        const spreadMag = 0.02 * Math.random();
        return spawn(blockId, eyeX, eyeY - 0.3, eyeZ, {
            vx: dirX * 0.3 + Math.cos(spreadAngle) * spreadMag,
            vy: dirY * 0.3 + 0.1 + (Math.random() - Math.random()) * 0.04,
            vz: dirZ * 0.3 + Math.sin(spreadAngle) * spreadMag,
            count,
            pickupDelay: 40
        });
    }

    function stepItemPhysics(ent) {
        const inWater = isInWaterAt(ent.x, ent.y + 0.1, ent.z);

        // 重力または水中浮力
        if (inWater) {
            ent.vx *= ITEM_WATER_DRAG;
            ent.vz *= ITEM_WATER_DRAG;
            ent.vy = Math.min(0.06, ent.vy + 0.008);
        } else {
            ent.vy -= ITEM_GRAVITY;
        }

        // Y軸移動・着地
        const nextY = ent.y + ent.vy;
        if (!collidesSolid(ent.x, nextY, ent.z)) {
            ent.y = nextY;
            ent.onGround = false;
        } else {
            if (ent.vy < 0) {
                ent.y = Math.floor(ent.y);
                ent.onGround = true;
            }
            ent.vy = 0;
        }

        // X軸移動
        const nextX = ent.x + ent.vx;
        if (!collidesSolid(nextX, ent.y + 0.005, ent.z)) {
            ent.x = nextX;
        } else {
            ent.vx *= -0.35;
        }

        // Z軸移動
        const nextZ = ent.z + ent.vz;
        if (!collidesSolid(ent.x, ent.y + 0.005, nextZ)) {
            ent.z = nextZ;
        } else {
            ent.vz *= -0.35;
        }

        // 摩擦・空気抵抗（Java Edition ItemEntity#tick 準拠）
        const dragXZ = ent.onGround ? ITEM_GROUND_FRICTION : ITEM_DRAG_AIR;
        ent.vx *= dragXZ;
        ent.vz *= dragXZ;
        ent.vy *= ITEM_DRAG_AIR;

        if (ent.onGround && ent.vy < 0) {
            ent.vy *= -0.5;
        }
        if (Math.abs(ent.vx) < 0.001) ent.vx = 0;
        if (Math.abs(ent.vz) < 0.001) ent.vz = 0;
        if (Math.abs(ent.vy) < 0.001 && ent.onGround) ent.vy = 0;
    }

    function tryMergeNearbyItems() {
        for (let i = items.length - 1; i >= 0; i--) {
            const a = items[i];
            if (!a) continue;
            const cfgA = blockConfigFastArray[a.blockId];
            const maxStack = (cfgA && Number.isInteger(cfgA.maxStackSize) && cfgA.maxStackSize > 0) ? cfgA.maxStackSize : MAX_STACK_SIZE;
            if (a.count >= maxStack) continue;

            for (let j = i - 1; j >= 0; j--) {
                const b = items[j];
                if (!b || b.blockId !== a.blockId || b.count >= maxStack) continue;

                const dx = a.x - b.x;
                const dy = a.y - b.y;
                const dz = a.z - b.z;
                if ((dx * dx + dy * dy + dz * dz) > MERGE_RADIUS_SQ) continue;

                // 大きい方のスタックへ合体（同数なら古い方 b へ合体）
                const target = (b.count >= a.count) ? b : a;
                const sourceIdx = (target === b) ? i : j;
                const source = items[sourceIdx];

                const space = maxStack - target.count;
                const moved = Math.min(space, source.count);
                if (moved <= 0) continue;

                target.count += moved;
                target.pickupDelay = Math.max(target.pickupDelay, source.pickupDelay);
                target.age = Math.min(target.age, source.age);
                source.count -= moved;

                if (source.count <= 0) {
                    removeAtIndex(sourceIdx);
                    if (sourceIdx === i) break;
                    i--;
                }
            }
        }
    }

    let mergeTickCounter = 0;

    function tick() {
        const playerPos = getPlayerPosition ? getPlayerPosition() : null;
        const pHeight = getPlayerHeight ? getPlayerHeight() : 1.8;

        for (let i = items.length - 1; i >= 0; i--) {
            const ent = items[i];
            ent.prevX = ent.x;
            ent.prevY = ent.y;
            ent.prevZ = ent.z;

            const cx = Math.floor(ent.x) >> 4;
            const cz = Math.floor(ent.z) >> 4;
            if (!isChunkLoaded(cx, cz)) {
                if (ent.mesh) ent.mesh.visible = false;
                continue;
            }
            if (ent.mesh) ent.mesh.visible = true;

            ent.age++;
            if (ent.pickupDelay > 0) ent.pickupDelay--;

            if (ent.age >= DESPAWN_AGE_TICKS || ent.y < -32) {
                removeAtIndex(i);
                continue;
            }

            // プレイヤーへの吸着＆回収判定
            if (playerPos && ent.pickupDelay === 0) {
                const targetY = playerPos.y + pHeight * 0.45;
                const dx = playerPos.x - ent.x;
                const dy = targetY - (ent.y + 0.15);
                const dz = playerPos.z - ent.z;
                const distSq = dx * dx + dy * dy + dz * dz;

                if (
                    Math.abs(dx) <= PICKUP_XZ_RANGE &&
                    Math.abs(dz) <= PICKUP_XZ_RANGE &&
                    ent.y >= playerPos.y - 0.5 &&
                    ent.y <= playerPos.y + pHeight + PICKUP_Y_RANGE
                ) {
                    const accepted = (typeof onPickupItem === "function")
                        ? onPickupItem(ent.blockId, ent.count)
                        : true;
                    if (accepted) {
                        removeAtIndex(i);
                        continue;
                    }
                } else if (distSq < MAGNET_RANGE_SQ && distSq > 0.0001) {
                    const invDist = 1.0 / Math.sqrt(distSq);
                    ent.vx += dx * invDist * 0.08;
                    ent.vy += dy * invDist * 0.08;
                    ent.vz += dz * invDist * 0.08;
                }
            }

            stepItemPhysics(ent);
            if (checkItemHazards(ent)) {
                removeAtIndex(i);
                continue;
            }
            applyLightToItem(ent);
        }

        mergeTickCounter++;
        if (mergeTickCounter >= MERGE_CHECK_INTERVAL) {
            mergeTickCounter = 0;
            if (items.length > 1) tryMergeNearbyItems();
        }
    }

    function updateRenderInterpolation(alpha) {
        const t = alpha < 0 ? 0 : (alpha > 1 ? 1 : alpha);
        for (let i = 0; i < items.length; i++) {
            const ent = items[i];
            if (!ent.mesh || !ent.mesh.visible) continue;

            const rx = ent.prevX + (ent.x - ent.prevX) * t;
            const ry = ent.prevY + (ent.y - ent.prevY) * t;
            const rz = ent.prevZ + (ent.z - ent.prevZ) * t;

            // Java Edition ItemEntityRenderer 準拠: 上下サイン波浮遊(0.1ブロック振幅) + 緩やかなY軸回転
            const renderAge = ent.age + t;
            const bobY = Math.sin(renderAge * 0.1 + ent.bobOffset) * 0.1 + 0.1;
            const rotY = renderAge * 0.05 + ent.bobOffset;

            ent.mesh.position.set(rx, ry + 0.16 + bobY, rz);
            if (ent.spinGroup) {
                ent.spinGroup.rotation.y = rotY;
            }
        }
    }

    function exportState() {
        const out = [];
        for (let i = 0; i < items.length; i++) {
            const e = items[i];
            const key = idToKey(e.blockId);
            if (!key || key === "SKY") continue;
            out.push({
                key,
                count: e.count,
                Pos: [e.x, e.y, e.z],
                Motion: [e.vx, e.vy, e.vz],
                Age: e.age,
                PickupDelay: e.pickupDelay
            });
        }
        return out;
    }

    function importState(savedList) {
        clear();
        if (!Array.isArray(savedList)) return;
        for (let i = 0; i < savedList.length; i++) {
            const s = savedList[i];
            if (!s || typeof s.key !== "string" || !Array.isArray(s.Pos) || s.Pos.length < 3) continue;
            const bid = keyToId(s.key);
            if (!bid || bid === blockTypes.SKY) continue;
            spawn(bid, s.Pos[0], s.Pos[1], s.Pos[2], {
                vx: Array.isArray(s.Motion) ? s.Motion[0] : 0,
                vy: Array.isArray(s.Motion) ? s.Motion[1] : 0,
                vz: Array.isArray(s.Motion) ? s.Motion[2] : 0,
                count: Number.isInteger(s.count) ? s.count : 1,
                age: Number.isInteger(s.Age) ? s.Age : 0,
                pickupDelay: Number.isInteger(s.PickupDelay) ? s.PickupDelay : 10
            });
        }
    }

    function isAnyItemInBox(minX, minY, minZ, maxX, maxY, maxZ) {
        for (let i = 0; i < items.length; i++) {
            const ent = items[i];
            if (!ent || ent.disposed) continue;
            if (
                ent.x + ITEM_HALF_WIDTH > minX && ent.x - ITEM_HALF_WIDTH < maxX &&
                ent.y + ITEM_HEIGHT > minY && ent.y < maxY &&
                ent.z + ITEM_HALF_WIDTH > minZ && ent.z - ITEM_HALF_WIDTH < maxZ
            ) {
                return true;
            }
        }
        return false;
    }

    function clear() {
        for (let i = items.length - 1; i >= 0; i--) {
            disposeItemEntity(items[i]);
        }
        items.length = 0;
        mergeTickCounter = 0;
    }

    return {
        get count() { return items.length; },
        get items() { return items; },
        spawn,
        spawnBlockDrop,
        spawnPlayerThrow,
        tick,
        updateRenderInterpolation,
        isAnyItemInBox,
        exportState,
        importState,
        clear
    };
}