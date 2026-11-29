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
    ZOMBIE: "minecraft:zombie"
});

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
function applyMinecraftBoxUVs(geom, w, h, d, u, v, texW, texH, mirror = false) {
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

        const baseV = f * 4;
        for (let k = 0; k < 4; k++) {
            // BoxGeometry の標準各面頂点順: 0:(0,1), 1:(1,1), 2:(0,0), 3:(1,0)
            const isRight = (k === 1 || k === 3);
            const isTop = (k === 0 || k === 1);
            uvAttr.setXY(baseV + k, isRight ? u1 : u0, isTop ? vTop : vBot);
        }
    }
    uvAttr.needsUpdate = true;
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
        texture: def.texture || null,
        overlayTexture: def.overlayTexture || null,
        overlayTint: def.overlayTint ?? 0xffffff,
        defaultTexSize: def.defaultTexSize || [64, 32],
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
    texture: "textures/entity/pig/pig.png",
    defaultTexSize: [64, 32],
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
    texture: "textures/entity/sheep/sheep.tga",
    overlayTint: 0xffffff,
    defaultTexSize: [64, 64],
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
    texture: "textures/entity/zombie/zombie.png",
    defaultTexSize: [64, 64],
    parts: [
        { role: "head", pivot: [0, 24, 0], offset: [0, 4, 0], pxSize: [8, 8, 8], uv: [0, 0], color: 0x568249 },
        { role: "body", pivot: [0, 24, 0], offset: [0, -6, 0], pxSize: [8, 12, 4], uv: [16, 16], color: 0x2b8b96 },
        { role: "armR", pivot: [-6, 22, 0], offset: [0, -4, 0], pxSize: [4, 12, 4], uv: [40, 16], color: 0x4f7843 },
        { role: "armL", pivot: [6, 22, 0], offset: [0, -4, 0], pxSize: [4, 12, 4], uv: [40, 16], uv64: [32, 48], mirror32: true, color: 0x4f7843 },
        { role: "legBR", pivot: [-2, 12, 0], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], color: 0x3a3f8f },
        { role: "legBL", pivot: [2, 12, 0], offset: [0, -6, 0], pxSize: [4, 12, 4], uv: [0, 16], uv64: [16, 48], mirror32: true, color: 0x3a3f8f }
    ]
});

/**
 * モブ1体分の Three.js グループを生成する（関節ピボット・UVテクスチャ・個体別ライティング対応）
 */
export function createMobMesh(mobDef) {
    const root = new THREE.Group();
    const visualPivot = new THREE.Group();
    root.add(visualPivot);

    const partMaterials = [];
    const baseMaterials = [];
    const overlayMaterials = [];
    const baseMeshes = [];
    const overlayMeshes = [];
    const partGroups = {};

    const defaultTexW = mobDef.defaultTexSize ? mobDef.defaultTexSize[0] : 64;
    const defaultTexH = mobDef.defaultTexSize ? mobDef.defaultTexSize[1] : 32;

    for (let i = 0; i < mobDef.parts.length; i++) {
        const p = mobDef.parts[i];
        const isOverlay = p.overlay === true;

        let container;
        if (p.parent && partGroups[p.parent]) {
            container = partGroups[p.parent];
        } else {
            container = new THREE.Group();
            if (p.pivot) {
                container.position.set(p.pivot[0] / 16, p.pivot[1] / 16, p.pivot[2] / 16);
            }
            if (p.role === "head") {
                // 水平旋回(Y) -> 上下首振り(X) の順にして斜め視線時の傾きを防止
                container.rotation.order = "YXZ";
            }
            if (p.rotX) container.rotation.x = p.rotX;
            visualPivot.add(container);
            partGroups[p.role] = container;
        }

        const geom = createMinecraftPartGeometry(p, defaultTexW, defaultTexH);
        const baseColor = new THREE.Color(p.color ?? 0xffffff);
        const mat = new THREE.MeshBasicMaterial({
            color: baseColor.clone(),
            transparent: false,
            alphaTest: isOverlay ? 0.5 : 0,
            side: isOverlay ? THREE.DoubleSide : THREE.FrontSide
        });
        mat.userData.baseColor = baseColor;

        const mesh = new THREE.Mesh(geom, mat);
        mesh.userData.partDef = p;
        mesh.userData.role = p.role;
        if (isOverlay) {
            mesh.visible = false;
            overlayMaterials.push(mat);
            overlayMeshes.push(mesh);
        } else {
            baseMaterials.push(mat);
            baseMeshes.push(mesh);
        }

        container.add(mesh);
        partMaterials.push(mat);
    }

    const overlayTintHex = mobDef.overlayTint ?? 0xffffff;

    const applyOverlayTexture = (tex, texW, texH, useUv64) => {
        if (root.userData.disposed) return;
        for (let i = 0; i < overlayMeshes.length; i++) {
            const m = overlayMeshes[i];
            const p = m.userData.partDef;
            const uvOrigin = (useUv64 && p.uv64) ? p.uv64 : p.uv;
            applyMinecraftBoxUVs(m.geometry, p.pxSize[0], p.pxSize[1], p.pxSize[2], uvOrigin[0], uvOrigin[1], texW, texH, p.mirror === true);
            m.visible = true;
        }
        for (let i = 0; i < overlayMaterials.length; i++) {
            const mat = overlayMaterials[i];
            mat.map = tex;
            mat.userData.baseColor.setHex(overlayTintHex);
            mat.color.setHex(overlayTintHex);
            mat.needsUpdate = true;
        }
    };

    // メインテクスチャ適用（64x64統合羊テクスチャの下半分羊毛コート／64x32別ファイル自動判別）
    if (mobDef.texture) {
        loadEntityTexture(mobDef.texture, (tex, texW, texH) => {
            if (root.userData.disposed) return;
            const use64 = (texH >= 64);
            for (let i = 0; i < baseMeshes.length; i++) {
                const m = baseMeshes[i];
                const p = m.userData.partDef;
                const uvOrigin = (use64 && p.uv64) ? p.uv64 : p.uv;
                const mirror = (!use64 && p.mirror32 === true) || (p.mirror === true);
                applyMinecraftBoxUVs(m.geometry, p.pxSize[0], p.pxSize[1], p.pxSize[2], uvOrigin[0], uvOrigin[1], texW, texH, mirror);
            }
            for (let i = 0; i < baseMaterials.length; i++) {
                const mat = baseMaterials[i];
                mat.map = tex;
                mat.userData.baseColor.setHex(0xffffff);
                mat.color.setHex(0xffffff);
                mat.needsUpdate = true;
            }

            if (overlayMeshes.length > 0) {
                if (use64 && overlayMeshes[0].userData.partDef.uv64) {
                    applyOverlayTexture(tex, texW, texH, true);
                } else if (mobDef.overlayTexture) {
                    loadEntityTexture(mobDef.overlayTexture, (oTex, oW, oH) => {
                        applyOverlayTexture(oTex, oW, oH, false);
                    });
                }
            }
        });
    } else if (mobDef.overlayTexture && overlayMeshes.length > 0) {
        loadEntityTexture(mobDef.overlayTexture, (oTex, oW, oH) => {
            applyOverlayTexture(oTex, oW, oH, false);
        });
    }

    root.userData.disposed = false;
    root.userData.visualPivot = visualPivot;
    root.userData.partGroups = partGroups;
    root.userData.partMaterials = partMaterials;
    return root;
}

export function disposeMobMesh(root) {
    if (!root) return;
    root.userData.disposed = true;
    root.traverse((obj) => {
        if (obj.isMesh && obj.geometry) {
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