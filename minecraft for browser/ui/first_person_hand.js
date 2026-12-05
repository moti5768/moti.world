"use strict";
import * as THREE from '../build/three.module.js';
import { isTgaPath, decodeTgaToCanvas } from '../blocks/materials.js';

/* ======================================================
   【一人称 手持ちアイテム＆素手レンダラー】(ui/first_person_hand.js)
   - Minecraft Java Edition ソースコード完全準拠:
     * ItemInHandRenderer.java (renderPlayerArm / applyItemArmTransform / applyItemArmAttackTransform / tick)
     * PlayerModel.java (right_arm: offset(-5, 2, 0), box(-3, -2, -2, 4, 12, 4))
     * LivingEntity.java (swingDuration = 6 ticks @ 20TPS, 半分未満の再リセット禁止)
     * models/block/block.json & models/item/generated.json (firstperson_righthand)
     * GameRenderer.java (手持ち専用 FOV 70°)
   ====================================================== */

const EXTRUDE_DEPTH = 1.0 / 16.0;
const HALF_DEPTH = EXTRUDE_DEPTH * 0.5;
const TICK_DT = 1.0 / 20.0;        // Java Edition 固定 20 TPS
const SWING_DURATION_TICKS = 6;    // LivingEntity#getCurrentSwingDuration() 基本値
const EQUIP_STEP_PER_TICK = 0.4;   // ItemInHandRenderer#tick() 毎tick変化量
const DEG2RAD = Math.PI / 180.0;

const DEFAULT_GRASS_HEX = 0x91BD59;
const DEFAULT_FOLIAGE_HEX = 0x77AB2F;

// 2D テクスチャごとのピクセル押し出しジオメトリキャッシュ
const _extruded2DCache = new Map();
const _flatFallbackGeo = (() => {
    const g = new THREE.PlaneGeometry(1, 1);
    const count = g.attributes.position.count;
    const col = new Float32Array(count * 3);
    col.fill(1.0);
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    return g;
})();

/**
 * 2Dアイテム画像から Java Edition ItemModelGenerator 準拠の 1/16厚 3D押し出しジオメトリを生成
 */
function buildExtruded2DGeometry(img) {
    const w = Math.min(32, Math.max(1, img.width | 0));
    const h = Math.min(32, Math.max(1, img.height | 0));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return { geometry: _flatFallbackGeo, isGrayscale: false };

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
                pushQuad(
                    x0, y0, -HALF_DEPTH, uC, vC,
                    x0, y0, HALF_DEPTH, uC, vC,
                    x0, y1, HALF_DEPTH, uC, vC,
                    x0, y1, -HALF_DEPTH, uC, vC,
                    0.78
                );
            }
            if (!isOpaque(px + 1, py)) {
                pushQuad(
                    x1, y0, HALF_DEPTH, uC, vC,
                    x1, y0, -HALF_DEPTH, uC, vC,
                    x1, y1, -HALF_DEPTH, uC, vC,
                    x1, y1, HALF_DEPTH, uC, vC,
                    0.78
                );
            }
            if (!isOpaque(px, py - 1)) {
                pushQuad(
                    x0, y1, HALF_DEPTH, uC, vC,
                    x1, y1, HALF_DEPTH, uC, vC,
                    x1, y1, -HALF_DEPTH, uC, vC,
                    x0, y1, -HALF_DEPTH, uC, vC,
                    1.0
                );
            }
            if (!isOpaque(px, py + 1)) {
                pushQuad(
                    x0, y0, -HALF_DEPTH, uC, vC,
                    x1, y0, -HALF_DEPTH, uC, vC,
                    x1, y0, HALF_DEPTH, uC, vC,
                    x0, y0, HALF_DEPTH, uC, vC,
                    0.58
                );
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

function tintImageLayerCanvas(img, tintHex) {
    const w = img.naturalWidth || img.width || 16;
    const h = (img.height > img.width && (img.height % img.width) === 0) ? w : (img.naturalHeight || img.height || 16);
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h, 0, 0, w, h);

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

function loadExtruded2DEntry(iconSpec, onReady) {
    if (!iconSpec) return null;
    const spec = (typeof iconSpec === 'string')
        ? { cacheKey: iconSpec, texture: iconSpec, color: null, overlay: null, overlayColor: null }
        : iconSpec;
    if (!spec.texture) return null;

    const cached = _extruded2DCache.get(spec.cacheKey);
    if (cached) {
        if (cached.ready && onReady) onReady(cached);
        else if (!cached.ready && onReady) cached.callbacks.push(onReady);
        return cached;
    }

    const entry = {
        ready: false,
        failed: false,
        texture: null,
        geometry: _flatFallbackGeo,
        isGrayscale: false,
        callbacks: onReady ? [onReady] : []
    };
    _extruded2DCache.set(spec.cacheKey, entry);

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

    const loadDrawable = (url, onLoad, onError) => {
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
    };

    loadDrawable(
        spec.texture,
        (img) => {
            const needsTintOrOverlay = (typeof spec.color === 'number') || !!spec.overlay;
            if (!needsTintOrOverlay) {
                let srcDrawable = img;
                if (img.height > img.width && (img.height % img.width) === 0) {
                    srcDrawable = tintImageLayerCanvas(img, 0xffffff);
                }
                finalize(srcDrawable, false);
                return;
            }

            const baseCanvas = tintImageLayerCanvas(img, typeof spec.color === 'number' ? spec.color : 0xffffff);
            if (!spec.overlay) {
                finalize(baseCanvas, true);
                return;
            }

            loadDrawable(
                spec.overlay,
                (ovImg) => {
                    const ovCanvas = tintImageLayerCanvas(ovImg, typeof spec.overlayColor === 'number' ? spec.overlayColor : 0xffffff);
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

/**
 * 3Dブロックジオメトリを複製し、面法線ベースの方向シェーディング係数と color / aBiomeColor 属性を付与
 */
function cloneBlockGeometryForHand(srcGeom) {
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
            const nx = normAttr.getX(i);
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

/**
 * 本家 Java Edition PlayerModel.rightArm を 1/16 ブロック単位で完全再現
 *   PartPose.offset(-5.0F, 2.0F, 0.0F)
 *   CubeListBuilder.addBox(-3.0F, -2.0F, -2.0F, 4.0F, 12.0F, 4.0F)
 *   -> X: [-8/16, -4/16] (中心 -0.375, 幅 0.25)
 *   -> Y: [ 0/16, 12/16] (肩=0.0 -> 拳=0.75, 長さ 0.75)
 *   -> Z: [-2/16, +2/16] (中心 0.0, 厚み 0.25)
 */
function applyFirstPersonArmUVs(geom, u, v, texW, texH) {
    const w = 4, h = 12, d = 4;
    const uvAttr = geom.attributes.uv;
    // renderPlayerArm 座標系では -Y が肩(袖)、+Y が拳先端
    const faceRects = [
        [u + d + w + d, v + d, u + d + w + d + w, v + d + h], // 0: +X (腕下面)
        [u, v + d, u + d, v + d + h],                         // 1: -X (腕上面/外側)
        [u + d + w, v, u + d + w + w, v + d],                 // 2: +Y (拳の先端)
        [u + d, v, u + d + w, v + d],                         // 3: -Y (肩の断面)
        [u + d, v + d, u + d + w, v + d + h],                 // 4: +Z (正面)
        [u + d + w, v + d, u + d + w + d, v + d + h]          // 5: -Z (腕内側)
    ];

    const eps = 0.0005;
    for (let f = 0; f < 6; f++) {
        const [px0, py0, px1, py1] = faceRects[f];
        let u0 = px0 / texW + eps;
        let u1 = px1 / texW - eps;
        const vShoulder = 1.0 - (py0 / texH) - eps;
        const vFist = 1.0 - (py1 / texH) + eps;
        const baseV = f * 4;
        for (let k = 0; k < 4; k++) {
            const isRight = (k === 1 || k === 3);
            const isPlusY = (k === 0 || k === 1);
            // 側面は +Y 側(k=0,1) に拳(vFist)、-Y 側(k=2,3) に肩(vShoulder) を配置
            const vCoord = (f === 2 || f === 3)
                ? (isPlusY ? vShoulder : vFist)
                : (isPlusY ? vFist : vShoulder);
            uvAttr.setXY(baseV + k, isRight ? u1 : u0, vCoord);
        }
    }
    uvAttr.needsUpdate = true;
}

function createJavaPlayerRightArm(skinTexturePath = "textures/entity/steve.png") {
    const group = new THREE.Group();
    const partMaterials = [];

    const addArmShadingColors = (geo) => {
        const norm = geo.attributes.normal;
        const count = geo.attributes.position.count;
        const col = new Float32Array(count * 3);
        for (let i = 0; i < count; i++) {
            const nx = norm.getX(i);
            const ny = norm.getY(i);
            const nz = norm.getZ(i);
            let fw = 0.75;
            if (nx < -0.5) fw = 1.0;        // 腕の上面
            else if (nz < -0.5) fw = 0.80;  // 腕の左側面（内側）
            else if (ny > 0.5) fw = 0.85;   // 拳の先端
            else if (nz > 0.5) fw = 0.72;   // 腕の右側面（外側）
            else fw = 0.58;                 // 腕の下面・肩断面
            col[i * 3] = fw;
            col[i * 3 + 1] = fw;
            col[i * 3 + 2] = fw;
        }
        geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    };

    // 右腕本体 (4x12x4 px: Y = 0.00[肩] .. 0.75[拳])
    const baseGeo = new THREE.BoxGeometry(4 / 16, 12 / 16, 4 / 16);
    addArmShadingColors(baseGeo);
    applyFirstPersonArmUVs(baseGeo, 40, 16, 64, 64);

    const baseColor = new THREE.Color(0xc89575);
    const baseMat = new THREE.MeshBasicMaterial({
        color: baseColor.clone(),
        vertexColors: true
    });
    baseMat.userData.baseColor = baseColor.clone();
    partMaterials.push(baseMat);

    const baseMesh = new THREE.Mesh(baseGeo, baseMat);
    baseMesh.position.set(-6 / 16, 6 / 16, 0);
    group.add(baseMesh);

    // 第2レイヤー袖 (64x64 スキン用: inflate 0.25px)
    const sleeveGeo = new THREE.BoxGeometry(4.5 / 16, 12.5 / 16, 4.5 / 16);
    addArmShadingColors(sleeveGeo);
    applyFirstPersonArmUVs(sleeveGeo, 40, 32, 64, 64);

    const sleeveColor = new THREE.Color(0xffffff);
    const sleeveMat = new THREE.MeshBasicMaterial({
        color: sleeveColor.clone(),
        vertexColors: true,
        alphaTest: 0.5,
        side: THREE.DoubleSide
    });
    sleeveMat.userData.baseColor = sleeveColor.clone();
    partMaterials.push(sleeveMat);

    const sleeveMesh = new THREE.Mesh(sleeveGeo, sleeveMat);
    sleeveMesh.position.set(-6 / 16, 6 / 16, 0);
    sleeveMesh.visible = false;
    group.add(sleeveMesh);

    if (skinTexturePath) {
        const loader = new THREE.TextureLoader();
        loader.load(skinTexturePath, (tex) => {
            tex.magFilter = THREE.NearestFilter;
            tex.minFilter = THREE.NearestFilter;
            tex.generateMipmaps = false;
            tex.wrapS = THREE.ClampToEdgeWrapping;
            tex.wrapT = THREE.ClampToEdgeWrapping;
            tex.needsUpdate = true;

            const img = tex.image;
            const tw = (img && (img.naturalWidth || img.width)) || 64;
            const th = (img && (img.naturalHeight || img.height)) || 64;

            applyFirstPersonArmUVs(baseGeo, 40, 16, tw, th);
            baseMat.map = tex;
            baseMat.userData.baseColor.setHex(0xffffff);
            baseMat.color.setHex(0xffffff);
            baseMat.needsUpdate = true;

            if (th >= 64) {
                applyFirstPersonArmUVs(sleeveGeo, 40, 32, tw, th);
                sleeveMat.map = tex;
                sleeveMat.needsUpdate = true;
                sleeveMesh.visible = true;
            }
        });
    }

    group.userData.partMaterials = partMaterials;
    return group;
}

export function createFirstPersonHand(deps) {
    const {
        getBlockConfiguration,
        getBlockGeometry,
        getBlockMaterialsFast,
        getWorldLightCell,
        lightLevelFactors,
        sharedSkyUniform,
        sharedBrightnessUniform,
        getFireAnimationTexture = null
    } = deps;

    // Java Edition GameRenderer#renderItemInHand 準拠: 手持ち専用カメラは常に FOV 70°
    const handScene = new THREE.Scene();
    const handCamera = new THREE.PerspectiveCamera(
        70,
        window.innerWidth / Math.max(1, window.innerHeight),
        0.05,
        20
    );

    const bobRoot = new THREE.Group();
    const poseRoot = new THREE.Group();
    poseRoot.matrixAutoUpdate = false;
    bobRoot.add(poseRoot);
    handScene.add(bobRoot);

    // Java Edition ScreenEffectRenderer#renderFire 準拠: 一人称 fire_0 炎上オーバーレイ（ボビング無し）
    const fireOverlayGroup = new THREE.Group();
    fireOverlayGroup.visible = false;
    const fireOverlayGeo = new THREE.PlaneGeometry(1.0, 0.9);
    const fireOverlayMat = new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.9,
        alphaTest: 0.05,
        depthTest: false,
        depthWrite: false,
        side: THREE.DoubleSide
    });
    for (let i = 0; i < 2; i++) {
        const sign = (i === 0) ? 1 : -1;
        const holder = new THREE.Group();
        holder.position.set(sign * 0.24, -0.27, 0.0);
        holder.rotation.y = -sign * 10.0 * DEG2RAD;
        const plane = new THREE.Mesh(fireOverlayGeo, fireOverlayMat);
        plane.position.set(0, 0, -0.5);
        plane.renderOrder = 100;
        holder.add(plane);
        fireOverlayGroup.add(holder);
    }
    handScene.add(fireOverlayGroup);

    function ensureFireOverlayTexture() {
        if (fireOverlayMat.map) return true;
        if (typeof getFireAnimationTexture === "function") {
            const tex = getFireAnimationTexture();
            if (tex) {
                fireOverlayMat.map = tex;
                fireOverlayMat.needsUpdate = true;
                return true;
            }
        }
        return false;
    }

    const bareArm = createJavaPlayerRightArm();
    const _tmpBox = new THREE.Box3();
    const _tmpCenter = new THREE.Vector3();
    const _tmpSize = new THREE.Vector3();

    // PoseStack 再現用の再利用行列（ゼロGC）
    const _poseMat = new THREE.Matrix4();
    const _stepMat = new THREE.Matrix4();
    const _axisX = new THREE.Vector3(1, 0, 0);
    const _axisY = new THREE.Vector3(0, 1, 0);
    const _axisZ = new THREE.Vector3(0, 0, 1);

    function mulTranslate(x, y, z) {
        _stepMat.makeTranslation(x, y, z);
        _poseMat.multiply(_stepMat);
    }
    function mulRotateAxisDeg(axis, deg) {
        if (deg === 0) return;
        _stepMat.makeRotationAxis(axis, deg * DEG2RAD);
        _poseMat.multiply(_stepMat);
    }
    function mulScale(x, y, z) {
        _stepMat.makeScale(x, y, z);
        _poseMat.multiply(_stepMat);
    }

    // 表示中／切替先ブロックID
    let displayedBlockId = -1;
    let targetBlockId = 0;
    let buildToken = 0;
    let activeMode = "arm"; // "arm" | "block3d" | "item2d"
    let activeMesh = null;
    let activeBlockGeom = null;
    let activeBlockShades = null;
    let active2DMaterial = null;
    let active2DTintColor = new THREE.Color(0xffffff);
    let activeIsLightSource = false;
    let lastLightCell = -1;

    // 弓引き絞り＆食事アニメーション状態
    let activeItemConfig = null;
    let bowPullActive = false;
    let bowPullElapsed = 0.0;
    let bowPullStage = -1;
    let appliedBowTexPath = "";
    let eatActive = false;
    let eatElapsed = 0.0;
    let eatDurationSec = 1.6;
    const _sharedUseActionState = {
        bowActive: false,
        bowElapsed: 0.0,
        bowStage: -1,
        eatActive: false,
        eatElapsed: 0.0,
        eatDuration: 1.6
    };

    // Java Edition 20 TPS 離散アニメーション状態（o* が前Tick値、現在値との線形補間で滑らか描画）
    let tickAccum = 0.0;
    let mainHandHeight = 1.0;
    let oMainHandHeight = 1.0;

    let swinging = false;
    let swingTime = 0;
    let attackAnim = 0.0;
    let oAttackAnim = 0.0;

    // 歩行ボビング状態
    let bobPhase = 0;
    let bobStrength = 0;
    let hasPrevPos = false;
    let prevPlayerX = 0;
    let prevPlayerZ = 0;

    function clearCurrentHeldModel() {
        while (poseRoot.children.length > 0) {
            poseRoot.remove(poseRoot.children[0]);
        }
        if (activeBlockGeom) {
            activeBlockGeom.dispose();
            activeBlockGeom = null;
        }
        if (active2DMaterial) {
            active2DMaterial.dispose();
            active2DMaterial = null;
        }
        activeBlockShades = null;
        activeMesh = null;
        activeItemConfig = null;
        appliedBowTexPath = "";
        activeIsLightSource = false;
        lastLightCell = -1;
    }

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

    function attach3DBlockModel(blockId, cfg) {
        const maskedMeta = resolvePreviewMeta(cfg);
        const srcGeom = getBlockGeometry(cfg.previewGeometryType || cfg.geometryType, cfg, maskedMeta);
        const mats = getBlockMaterialsFast(blockId, maskedMeta);
        if (!srcGeom || !mats) {
            attachBareArm();
            return;
        }

        const { geom, baseShades } = cloneBlockGeometryForHand(srcGeom);
        const mesh = new THREE.Mesh(geom, mats);

        mesh.updateMatrixWorld(true);
        _tmpBox.setFromObject(mesh);
        _tmpBox.getCenter(_tmpCenter);
        _tmpBox.getSize(_tmpSize);
        mesh.position.sub(_tmpCenter);

        const maxDim = Math.max(_tmpSize.x, _tmpSize.y, _tmpSize.z, 1.0);
        const holder = new THREE.Group();
        holder.add(mesh);

        // 本家 models/block/block.json の firstperson_righthand:
        //   rotation: [0, 45, 0], translation: [0, 0, 0], scale: [0.4, 0.4, 0.4]
        holder.rotation.order = 'YXZ';
        holder.rotation.set(0, 45 * DEG2RAD, 0);
        holder.position.set(0, 0, 0);
        const handScale = (typeof cfg.handScale === "number" && cfg.handScale > 0) ? cfg.handScale : 0.4;
        holder.scale.setScalar(handScale / maxDim);

        poseRoot.add(holder);
        activeMode = "block3d";
        activeMesh = holder;
        activeBlockGeom = geom;
        activeBlockShades = baseShades;
        activeIsLightSource = !!(cfg.lightLevel > 0 || cfg.isLightSource);
        lastLightCell = -1;
    }

    function attach2DItemModel(blockId, cfg, iconSpec, token) {
        const maskedMeta = resolvePreviewMeta(cfg);
        const mat = new THREE.MeshBasicMaterial({
            color: 0xffffff,
            vertexColors: true,
            alphaTest: 0.5,
            side: THREE.DoubleSide
        });

        const mesh = new THREE.Mesh(_flatFallbackGeo, mat);

        // 本家 models/item/generated.json の firstperson_righthand:
        //   rotation: [0, -90, 25], translation: [1.13/16, 3.2/16, 1.13/16], scale: [0.68, 0.68, 0.68]
        mesh.rotation.order = 'YXZ';
        mesh.position.set(1.13 / 16, 3.2 / 16, 1.13 / 16);
        mesh.rotation.set(0, -90 * DEG2RAD, 25 * DEG2RAD);
        mesh.scale.setScalar(0.68);

        poseRoot.add(mesh);
        activeMode = "item2d";
        activeMesh = mesh;
        activeItemConfig = cfg;
        appliedBowTexPath = iconSpec.texture || "";
        active2DMaterial = mat;
        active2DTintColor.setHex(resolve2DTintHex(cfg, maskedMeta, false));
        activeIsLightSource = !!(cfg.lightLevel > 0 || cfg.isLightSource);
        lastLightCell = -1;

        if (cfg.isBow === true && Array.isArray(cfg.pullTextures)) {
            for (let i = 0; i < cfg.pullTextures.length; i++) {
                loadExtruded2DEntry(cfg.pullTextures[i], null);
            }
        }

        loadExtruded2DEntry(iconSpec, (entry) => {
            if (token !== buildToken) return;
            if (entry.failed || !entry.texture) {
                clearCurrentHeldModel();
                if (cfg.geometryType !== "none") attach3DBlockModel(blockId, cfg);
                else attachBareArm();
                return;
            }
            mesh.geometry = entry.geometry;
            mat.map = entry.texture;
            mat.needsUpdate = true;
            active2DTintColor.setHex(resolve2DTintHex(cfg, maskedMeta, entry.isGrayscale));
            lastLightCell = -1;
        });
    }

    function attachBareArm() {
        poseRoot.add(bareArm);
        activeMode = "arm";
        activeMesh = bareArm;
        activeIsLightSource = false;
        lastLightCell = -1;
    }

    function applyHeldModel(blockId) {
        displayedBlockId = blockId | 0;
        buildToken++;
        const token = buildToken;

        clearCurrentHeldModel();

        if (displayedBlockId <= 0) {
            attachBareArm();
            return;
        }

        const cfg = getBlockConfiguration(displayedBlockId);
        if (!cfg) {
            attachBareArm();
            return;
        }

        const iconSpec = resolve2DIconSpec(cfg);
        if (iconSpec) {
            attach2DItemModel(displayedBlockId, cfg, iconSpec, token);
            return;
        }
        if (cfg.geometryType === "none") {
            attachBareArm();
            return;
        }
        attach3DBlockModel(displayedBlockId, cfg);
    }

    function setHeldBlock(blockId, playEquipAnim = true) {
        const nextId = (blockId | 0);
        targetBlockId = nextId;

        if (!playEquipAnim || !activeMesh) {
            mainHandHeight = 1.0;
            oMainHandHeight = 1.0;
            applyHeldModel(nextId);
            return;
        }
        // ItemInHandRenderer#tick() が displayedBlockId !== targetBlockId を検知して
        // 0.4/tick で下げ、height < 0.1 で差し替えて再び 0.4/tick で持ち上げる
    }

    function syncBowPullVisual() {
        if (activeMode !== "item2d" || !activeMesh || !active2DMaterial || !activeItemConfig || activeItemConfig.isBow !== true) {
            return;
        }
        const pullList = Array.isArray(activeItemConfig.pullTextures) ? activeItemConfig.pullTextures : null;
        const standbyPath = (typeof activeItemConfig.itemIcon === "string")
            ? activeItemConfig.itemIcon
            : (activeItemConfig.itemIcon && activeItemConfig.itemIcon.texture) || "";

        let targetPath = standbyPath;
        if (bowPullActive && pullList && bowPullStage >= 0) {
            const idx = Math.min(pullList.length - 1, bowPullStage);
            if (pullList[idx]) targetPath = pullList[idx];
        }

        if (!targetPath || targetPath === appliedBowTexPath) return;
        appliedBowTexPath = targetPath;
        const token = buildToken;
        loadExtruded2DEntry(targetPath, (entry) => {
            if (token !== buildToken || appliedBowTexPath !== targetPath) return;
            if (!entry.failed && entry.texture && activeMesh && active2DMaterial) {
                activeMesh.geometry = entry.geometry;
                active2DMaterial.map = entry.texture;
                active2DMaterial.needsUpdate = true;
            }
        });
    }

    function setBowPullState(active, elapsedSec = 0, pullStage = -1) {
        bowPullActive = !!active;
        bowPullElapsed = bowPullActive ? Math.max(0, elapsedSec || 0) : 0;
        bowPullStage = bowPullActive ? (pullStage | 0) : -1;
        syncBowPullVisual();
    }

    function setEatState(active, elapsedSec = 0, durationSec = 1.6) {
        eatActive = !!active;
        eatElapsed = eatActive ? Math.max(0, elapsedSec || 0) : 0;
        eatDurationSec = (Number.isFinite(durationSec) && durationSec > 0.1) ? durationSec : 1.6;
    }

    /**
     * 本家 Java Edition LivingEntity#swing() 準拠:
     * スイングが半分(3 ticks)以上進むまでは連打・長押しでもリセットしない
     */
    function triggerSwing() {
        if (!swinging || swingTime >= (SWING_DURATION_TICKS >> 1) || swingTime < 0) {
            swingTime = -1;
            swinging = true;
        }
    }

    function stepJavaHandTick() {
        // 1. LivingEntity#updateSwingTime() 完全準拠 (6 ticks @ 20TPS = 0.30秒)
        oAttackAnim = attackAnim;
        if (swinging) {
            swingTime++;
            if (swingTime >= SWING_DURATION_TICKS) {
                swingTime = 0;
                swinging = false;
            }
        } else {
            swingTime = 0;
        }
        attackAnim = swingTime / SWING_DURATION_TICKS;

        // 2. ItemInHandRenderer#tick() 完全準拠 (0.4F / tick)
        oMainHandHeight = mainHandHeight;
        const targetHeight = (displayedBlockId === targetBlockId) ? 1.0 : 0.0;
        const diff = targetHeight - mainHandHeight;
        const clamped = Math.max(-EQUIP_STEP_PER_TICK, Math.min(EQUIP_STEP_PER_TICK, diff));
        mainHandHeight += clamped;

        if (mainHandHeight < 0.1 && displayedBlockId !== targetBlockId) {
            applyHeldModel(targetBlockId);
        }
    }

    function getInterpolatedSwingProgress(partialTick) {
        let f = attackAnim - oAttackAnim;
        if (f < 0.0) f += 1.0;
        return oAttackAnim + f * partialTick;
    }

    function updatePoseMatrix(equipProgress, swingProgress) {
        const f = 1.0; // HumanoidArm.RIGHT
        _poseMat.identity();

        if (activeMode === "arm") {
            // === 本家 ItemInHandRenderer#renderPlayerArm 完全一致 ===
            const f1 = Math.sqrt(swingProgress);
            const f2 = -0.3 * Math.sin(f1 * Math.PI);
            const f3 = 0.4 * Math.sin(f1 * Math.PI * 2.0);
            const f4 = -0.4 * Math.sin(swingProgress * Math.PI);

            mulTranslate(
                f * (f2 + 0.64000005),
                f3 + -0.6 + equipProgress * -0.6,
                f4 + -0.71999997
            );
            mulRotateAxisDeg(_axisY, f * 45.0);

            const f5 = Math.sin(swingProgress * swingProgress * Math.PI);
            const f6 = Math.sin(f1 * Math.PI);
            mulRotateAxisDeg(_axisY, f * f6 * 70.0);
            mulRotateAxisDeg(_axisZ, f * f5 * -20.0);

            mulTranslate(f * -1.0, 3.6, 3.5);
            mulRotateAxisDeg(_axisZ, f * 120.0);
            mulRotateAxisDeg(_axisX, 200.0);
            mulRotateAxisDeg(_axisY, f * -135.0);
            mulTranslate(f * 5.6, 0.0, 0.0);
        } else if (activeMode === "item2d" && eatActive && activeItemConfig && activeItemConfig.isFood === true) {
            // === 本家 ItemInHandRenderer#applyEatTransform + applyItemArmTransform 完全一致 ===
            const totalTicks = eatDurationSec * 20.0;
            const remTicks = Math.max(0.0, totalTicks - eatElapsed * 20.0);
            const f1 = Math.max(0.0, Math.min(1.0, remTicks / totalTicks));
            if (f1 < 0.8) {
                const crunchBob = Math.abs(Math.cos((remTicks / 4.0) * Math.PI) * 0.1);
                mulTranslate(0.0, crunchBob, 0.0);
            }
            const f3 = 1.0 - Math.pow(f1, 27.0);
            mulTranslate(f * f3 * 0.6, f3 * -0.5, 0.0);
            mulRotateAxisDeg(_axisY, f * f3 * 90.0);
            mulRotateAxisDeg(_axisX, f3 * 10.0);
            mulRotateAxisDeg(_axisZ, f * f3 * 30.0);

            // applyItemArmTransform
            mulTranslate(f * 0.56, -0.52 + equipProgress * -0.6, -0.72);
        } else {
            // === 本家 ItemInHandRenderer#renderArmWithItem (通常ブロック/アイテム) 完全一致 ===
            const sqrtSwing = Math.sqrt(swingProgress);
            const tx = -0.4 * Math.sin(sqrtSwing * Math.PI);
            const ty = 0.2 * Math.sin(sqrtSwing * Math.PI * 2.0);
            const tz = -0.2 * Math.sin(swingProgress * Math.PI);
            mulTranslate(f * tx, ty, tz);

            // applyItemArmTransform
            mulTranslate(f * 0.56, -0.52 + equipProgress * -0.6, -0.72);

            if (activeMode === "item2d" && bowPullActive && activeItemConfig && activeItemConfig.isBow === true) {
                // Java Edition ItemInHandRenderer#renderArmWithItem (UseAnim.BOW) 準拠
                mulTranslate(f * -0.2785682, 0.18344387, 0.15731531);
                mulRotateAxisDeg(_axisX, -13.935);
                mulRotateAxisDeg(_axisY, f * 35.3);
                mulRotateAxisDeg(_axisZ, f * -9.785);

                const useTicks = bowPullElapsed * 20.0;
                let pull = useTicks / 20.0;
                pull = (pull * pull + pull * 2.0) / 3.0;
                if (pull > 1.0) pull = 1.0;

                if (pull > 0.1) {
                    const wobble = Math.sin((useTicks - 0.1) * 1.3);
                    const shake = (pull - 0.1) * wobble;
                    mulTranslate(0.0, shake * 0.004, 0.0);
                }

                mulTranslate(0.0, 0.0, pull * 0.04);
                mulScale(1.0, 1.0, 1.0 + pull * 0.2);
                mulRotateAxisDeg(_axisY, f * -45.0);
            } else {
                // applyItemArmAttackTransform
                const f4 = Math.sin(swingProgress * swingProgress * Math.PI);
                mulRotateAxisDeg(_axisY, f * (45.0 + f4 * -20.0));
                const f5 = Math.sin(sqrtSwing * Math.PI);
                mulRotateAxisDeg(_axisZ, f * f5 * -20.0);
                mulRotateAxisDeg(_axisX, f5 * -80.0);
                mulRotateAxisDeg(_axisY, f * -45.0);
            }
        }

        poseRoot.matrix.copy(_poseMat);
        poseRoot.matrixWorldNeedsUpdate = true;
    }

    function setAspect(aspect) {
        if (!Number.isFinite(aspect) || aspect <= 0) return;
        handCamera.aspect = aspect;
        handCamera.updateProjectionMatrix();
    }

    function updateLighting(eyeX, eyeY, eyeZ) {
        const bx = Math.floor(eyeX) | 0;
        const by = Math.max(0, Math.min(255, Math.floor(eyeY) | 0));
        const bz = Math.floor(eyeZ) | 0;

        const rawCell = getWorldLightCell(bx, by, bz);
        const lightCell = (rawCell >= 0) ? rawCell : 0xF0;

        const skyFactor = sharedSkyUniform ? sharedSkyUniform.value : 1.0;
        const brightness = sharedBrightnessUniform ? sharedBrightnessUniform.value : 1.0;

        if (activeMode === "block3d" && activeBlockGeom && activeBlockShades) {
            if (lightCell === lastLightCell) return;
            lastLightCell = lightCell;

            const sky = lightLevelFactors[(lightCell >> 4) & 15];
            const blk = lightLevelFactors[lightCell & 15];
            const colorAttr = activeBlockGeom.attributes.color;
            const arr = colorAttr.array;
            const shades = activeBlockShades;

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

        let lit = 1.0;
        if (!activeIsLightSource) {
            const sky = lightLevelFactors[(lightCell >> 4) & 15] * skyFactor;
            const blk = lightLevelFactors[lightCell & 15];
            lit = Math.max(0.08, Math.min(1.0, Math.max(sky, blk) * brightness));
        }

        if (activeMode === "item2d" && active2DMaterial) {
            active2DMaterial.color.setRGB(
                active2DTintColor.r * lit,
                active2DTintColor.g * lit,
                active2DTintColor.b * lit
            );
        } else if (activeMode === "arm") {
            const mats = bareArm.userData.partMaterials;
            for (let i = 0; i < mats.length; i++) {
                const bc = mats[i].userData.baseColor;
                mats[i].color.setRGB(bc.r * lit, bc.g * lit, bc.b * lit);
            }
        }
    }

    function update({ delta, playerX, playerZ, eyeX, eyeY, eyeZ, onGround, flightMode, wasUnderwater, isPaused, isOnFire = false }) {
        if (!activeMesh) setHeldBlock(0, false);

        const dt = Math.min(0.1, Math.max(0, delta || 0));

        if (!isPaused) {
            // 1. Java Edition 固定 20 TPS でスイング・切替進行をステップ実行
            tickAccum += dt;
            let steps = 0;
            while (tickAccum >= TICK_DT && steps < 4) {
                stepJavaHandTick();
                tickAccum -= TICK_DT;
                steps++;
            }
            if (tickAccum > TICK_DT) tickAccum = 0;

            // 2. 歩行ボビング（水平移動距離ベース）
            let speed = 0;
            if (hasPrevPos && dt > 0.0001) {
                const dx = playerX - prevPlayerX;
                const dz = playerZ - prevPlayerZ;
                speed = Math.hypot(dx, dz) / dt;
            }
            prevPlayerX = playerX;
            prevPlayerZ = playerZ;
            hasPrevPos = true;

            const isWalking = onGround && !flightMode && !wasUnderwater && speed > 0.35;
            const targetStrength = isWalking ? Math.min(1.0, speed / 4.3) : 0.0;
            bobStrength += (targetStrength - bobStrength) * Math.min(1.0, dt * 10.0);
            if (bobStrength > 0.002) {
                bobPhase += dt * (6.8 + Math.min(speed, 7.0) * 0.55);
            }
        }

        const partialTick = isPaused ? 0.0 : (tickAccum / TICK_DT);
        const interpHeight = oMainHandHeight + (mainHandHeight - oMainHandHeight) * partialTick;
        const equipProgress = 1.0 - interpHeight;
        const swingProgress = getInterpolatedSwingProgress(partialTick);

        // ボビング姿勢（GameRenderer#bobView 相当の控えめな揺れ）
        const bobX = Math.sin(bobPhase) * 0.032 * bobStrength;
        const bobY = -Math.abs(Math.cos(bobPhase)) * 0.036 * bobStrength;
        const bobRoll = -Math.sin(bobPhase) * 0.025 * bobStrength;
        bobRoot.position.set(bobX, bobY, 0);
        bobRoot.rotation.set(0, 0, bobRoll);

        // 本家 Java Edition 変換行列を適用
        updatePoseMatrix(equipProgress, swingProgress);
        updateLighting(eyeX, eyeY, eyeZ);

        // プレイヤー延焼時のみ fire_0 オーバーレイを表示
        if (isOnFire && ensureFireOverlayTexture()) {
            fireOverlayGroup.visible = true;
        } else {
            fireOverlayGroup.visible = false;
        }
    }

    function render(renderer) {
        if (!renderer || !activeMesh) return;
        const prevAutoClear = renderer.autoClear;
        const prevAutoReset = renderer.info.autoReset;
        renderer.autoClear = false;
        renderer.info.autoReset = false;
        renderer.clearDepth();
        renderer.render(handScene, handCamera);
        renderer.info.autoReset = prevAutoReset;
        renderer.autoClear = prevAutoClear;
    }

    function reset() {
        tickAccum = 0.0;
        mainHandHeight = 1.0;
        oMainHandHeight = 1.0;
        swinging = false;
        swingTime = 0;
        attackAnim = 0.0;
        oAttackAnim = 0.0;
        bobPhase = 0;
        bobStrength = 0;
        hasPrevPos = false;
        lastLightCell = -1;
        bowPullActive = false;
        bowPullElapsed = 0.0;
        bowPullStage = -1;
        appliedBowTexPath = "";
        eatActive = false;
        eatElapsed = 0.0;
        fireOverlayGroup.visible = false;
    }

    return {
        setHeldBlock,
        setBowPullState,
        setEatState,
        triggerSwing,
        getSwingProgress: () => getInterpolatedSwingProgress(tickAccum / TICK_DT),
        getUseActionState: () => {
            _sharedUseActionState.bowActive = bowPullActive;
            _sharedUseActionState.bowElapsed = bowPullElapsed;
            _sharedUseActionState.bowStage = bowPullStage;
            _sharedUseActionState.eatActive = eatActive;
            _sharedUseActionState.eatElapsed = eatElapsed;
            _sharedUseActionState.eatDuration = eatDurationSec;
            return _sharedUseActionState;
        },
        setAspect,
        update,
        render,
        reset
    };
}