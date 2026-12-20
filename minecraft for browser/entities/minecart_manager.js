"use strict";
import * as THREE from '../build/three.module.js';
import {
    getBlockStateProp,
    setBlockStateProp,
    getRawBlockId,
    getRawLocalState,
    packRawBlock
} from '../blockstate.js';
import { applyJavaGamma } from '../world/lighting_engine.js';
import { getBlockGeometry } from '../blocks/models/geometry_builders.js';
import { cloneEnchantments, hasEnchantments } from '../world/enchantment_engine.js';
import { GAME_MODES } from './player_data.js';

/* ======================================================
   【トロッコ管理エンジン】(entities/minecart_manager.js)
   - Minecraft Java Edition AbstractMinecart.java 準拠
   - レール10形状(直線/坂道/カーブ)追従・坂道加減速・パワードレール加速/ブレーキ
   - ディテクターレール感知出力・アクティベーターレール自動降車
   - 右クリック乗車 / W・S加速 / Shift降車 / 破壊ドロップ / セーブ永続化
   ====================================================== */

const MAX_MINECARTS = 64;
const CART_MAX_SPEED = 0.4;       // Java Edition: 0.4 blocks/tick (8.0 blocks/s)
const CART_HALF_W = 0.49;
const CART_HEIGHT = 0.7;
const CART_GRAVITY = 0.04;

// Java Edition AbstractMinecart.EXITS 完全準拠: 各レール形状の2つの出口ベクトル [x, y, z]
const RAIL_EXITS = {
    north_south: [[0, 0, -1], [0, 0, 1]],
    east_west: [[-1, 0, 0], [1, 0, 0]],
    ascending_east: [[-1, 0, 0], [1, 1, 0]],
    ascending_west: [[-1, 1, 0], [1, 0, 0]],
    ascending_north: [[0, 1, -1], [0, 0, 1]],
    ascending_south: [[0, 0, -1], [0, 1, 1]],
    south_east: [[0, 0, 1], [1, 0, 0]],
    south_west: [[0, 0, 1], [-1, 0, 0]],
    north_west: [[0, 0, -1], [-1, 0, 0]],
    north_east: [[0, 0, -1], [1, 0, 0]]
};

function wrapAngle(a) {
    while (a > Math.PI) a -= Math.PI * 2;
    while (a < -Math.PI) a += Math.PI * 2;
    return a;
}

function createFallbackMinecartTexture() {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 32;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#6c6c6c";
    ctx.fillRect(0, 0, 64, 32);
    ctx.fillStyle = "#525252";
    for (let y = 0; y < 32; y += 4) ctx.fillRect(0, y, 64, 1);
    ctx.fillStyle = "#8a8a8a";
    ctx.fillRect(0, 0, 64, 2);
    ctx.fillStyle = "#3f3f3f";
    ctx.fillRect(0, 16, 64, 16);
    const tex = new THREE.CanvasTexture(canvas);
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return tex;
}

function buildMinecartGeometry() {
    // Java Edition MinecartModel.java (64x32 textures/entity/minecart.png) 完全準拠
    // 外寸: 長さ 20px (Z: -10..+10), 幅 16px (X: -8..+8), 高さ 10px (Y: 0..10)
    // faceUvs 順: [0:+X, 1:-X, 2:+Y, 3:-Y, 4:+Z, 5:-Z]
    const TEX_W = 64;
    const TEX_H = 32;
    const FACE_SHADE = [0.84, 0.84, 1.0, 0.52, 0.68, 0.68];
    const parts = [];

    const addUVBox = (x0, y0, z0, x1, y1, z1, faceUvs, rotateTopBottom = false, innerFaceIdx = -1) => {
        const g = new THREE.BoxGeometry((x1 - x0) / 16, (y1 - y0) / 16, (z1 - z0) / 16);
        const uvAttr = g.attributes.uv;
        const vCount = g.attributes.position.count;
        const colors = new Float32Array(vCount * 3);

        for (let f = 0; f < 6; f++) {
            const [px0, py0, px1, py1] = faceUvs[f];
            const u0 = px0 / TEX_W;
            const u1 = px1 / TEX_W;
            const vTop = 1.0 - (py0 / TEX_H);
            const vBot = 1.0 - (py1 / TEX_H);
            const shade = FACE_SHADE[f] * (f === innerFaceIdx ? 0.82 : 1.0);
            const baseV = f * 4;

            for (let k = 0; k < 4; k++) {
                const vi = baseV + k;
                const su = uvAttr.getX(vi);
                const sv = uvAttr.getY(vi);
                if (rotateTopBottom && f === 2) {
                    // +Y: Z方向(1-sv)を横UV、X方向(su)を縦UVへ割当
                    uvAttr.setXY(vi, u0 + (1.0 - sv) * (u1 - u0), vBot + su * (vTop - vBot));
                } else if (rotateTopBottom && f === 3) {
                    // -Y: Z方向(sv)を横UV、X方向(su)を縦UVへ割当
                    uvAttr.setXY(vi, u0 + sv * (u1 - u0), vBot + su * (vTop - vBot));
                } else {
                    uvAttr.setXY(vi, u0 + su * (u1 - u0), vBot + sv * (vTop - vBot));
                }
                const c3 = vi * 3;
                colors[c3] = shade;
                colors[c3 + 1] = shade;
                colors[c3 + 2] = shade;
            }
        }
        uvAttr.needsUpdate = true;
        g.setAttribute("color", new THREE.BufferAttribute(colors, 3));
        g.translate((x0 + x1) / 32, (y0 + y1) / 32, (z0 + z1) / 32);
        parts.push(g);
    };

    // 1. 底板 (X: -8..8 [16px], Y: 0..2 [2px], Z: -10..10 [20px])
    addUVBox(
        -8, 0, -10, 8, 2, 10,
        [
            [2, 10, 22, 12],  // +X 外側縁 (20x2)
            [2, 10, 22, 12],  // -X 外側縁 (20x2)
            [24, 12, 44, 28], // +Y 内底面 (暗い床板 20x16 回転)
            [2, 12, 22, 28],  // -Y 外底面 (明るい鉄底 20x16 回転)
            [2, 10, 18, 12],  // +Z 外側縁 (16x2)
            [2, 10, 18, 12]   // -Z 外側縁 (16x2)
        ],
        true,
        2
    );

    // 2. 前壁 (+Z側: X: -8..8 [16px], Y: 2..10 [8px], Z: 8..10 [2px])
    addUVBox(
        -8, 2, 8, 8, 10, 10,
        [
            [18, 2, 20, 10], // +X 右小口 (2x8)
            [0, 2, 2, 10],   // -X 左小口 (2x8)
            [2, 0, 18, 2],   // +Y 上リム (16x2)
            [18, 0, 34, 2],  // -Y 下端 (16x2)
            [20, 2, 36, 10], // +Z 外壁 (明るいリベット鉄板 16x8)
            [2, 2, 18, 10]   // -Z 内壁 (暗い内側面 16x8)
        ],
        false,
        5
    );

    // 3. 後壁 (-Z側: X: -8..8 [16px], Y: 2..10 [8px], Z: -10..-8 [2px])
    addUVBox(
        -8, 2, -10, 8, 10, -8,
        [
            [0, 2, 2, 10],   // +X 右小口 (2x8)
            [18, 2, 20, 10], // -X 左小口 (2x8)
            [2, 0, 18, 2],   // +Y 上リム (16x2)
            [18, 0, 34, 2],  // -Y 下端 (16x2)
            [2, 2, 18, 10],  // +Z 内壁 (暗い内側面 16x8)
            [20, 2, 36, 10]  // -Z 外壁 (明るいリベット鉄板 16x8)
        ],
        false,
        4
    );

    // 4. 右壁 (+X側: X: 6..8 [2px], Y: 2..10 [8px], Z: -8..8 [16px])
    addUVBox(
        6, 2, -8, 8, 10, 8,
        [
            [20, 2, 36, 10], // +X 外壁 (明るいリベット鉄板 16x8)
            [2, 2, 18, 10],  // -X 内壁 (暗い内側面 16x8)
            [2, 0, 18, 2],   // +Y 上リム (16x2 回転)
            [18, 0, 34, 2],  // -Y 下端 (16x2 回転)
            [0, 2, 2, 10],   // +Z 小口 (2x8)
            [18, 2, 20, 10]  // -Z 小口 (2x8)
        ],
        true,
        1
    );

    // 5. 左壁 (-X側: X: -8..-6 [2px], Y: 2..10 [8px], Z: -8..8 [16px])
    addUVBox(
        -8, 2, -8, -6, 10, 8,
        [
            [2, 2, 18, 10],  // +X 内壁 (暗い内側面 16x8)
            [20, 2, 36, 10], // -X 外壁 (明るいリベット鉄板 16x8)
            [2, 0, 18, 2],   // +Y 上リム (16x2 回転)
            [18, 0, 34, 2],  // -Y 下端 (16x2 回転)
            [18, 2, 20, 10], // +Z 小口 (2x8)
            [0, 2, 2, 10]    // -Z 小口 (2x8)
        ],
        true,
        0
    );

    let totalV = 0;
    let totalI = 0;
    for (let i = 0; i < parts.length; i++) {
        totalV += parts[i].attributes.position.count;
        totalI += parts[i].index.count;
    }

    const pos = new Float32Array(totalV * 3);
    const uv = new Float32Array(totalV * 2);
    const col = new Float32Array(totalV * 3);
    const idx = new Uint16Array(totalI);
    let vOff = 0;
    let iOff = 0;

    for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        pos.set(p.attributes.position.array, vOff * 3);
        uv.set(p.attributes.uv.array, vOff * 2);
        col.set(p.attributes.color.array, vOff * 3);
        const pIdx = p.index.array;
        for (let k = 0; k < pIdx.length; k++) {
            idx[iOff + k] = pIdx[k] + vOff;
        }
        vOff += p.attributes.position.count;
        iOff += pIdx.length;
        p.dispose();
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geom.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    geom.setAttribute("color", new THREE.BufferAttribute(col, 3));
    geom.setIndex(new THREE.BufferAttribute(idx, 1));
    geom.computeBoundingSphere();
    return geom;
}

function applyFaceShadeColors(geom) {
    const posAttr = geom.attributes.position;
    const normAttr = geom.attributes.normal;
    const vCount = posAttr.count;
    const colors = new Float32Array(vCount * 3);
    for (let i = 0; i < vCount; i++) {
        let shade = 0.84;
        if (normAttr) {
            const nx = Math.abs(normAttr.getX(i));
            const ny = normAttr.getY(i);
            const nz = Math.abs(normAttr.getZ(i));
            if (ny > 0.5) shade = 1.0;
            else if (ny < -0.5) shade = 0.52;
            else if (nz >= nx) shade = 0.68;
            else shade = 0.84;
        }
        const c3 = i * 3;
        colors[c3] = shade;
        colors[c3 + 1] = shade;
        colors[c3 + 2] = shade;
    }
    geom.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    return geom;
}

function createSolidFallbackTexture(hexColor) {
    const canvas = document.createElement("canvas");
    canvas.width = 4;
    canvas.height = 4;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = hexColor;
    ctx.fillRect(0, 0, 4, 4);
    const tex = new THREE.CanvasTexture(canvas);
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return tex;
}

function buildChestCargoGeometry() {
    // geometry_builders.js の正規単体チェスト (64x64 normal.png UV) を Java Edition 準拠 0.75倍で車載
    const geom = getBlockGeometry("chest", null, 0).clone();
    geom.translate(-0.5, 0, -0.5);
    geom.scale(0.75, 0.75, 0.75);
    geom.translate(0, 3 / 16, 0);
    applyFaceShadeColors(geom);
    geom.computeBoundingSphere();
    return geom;
}

function buildHopperCargoGeometry() {
    // geometry_builders.js の正規3Dホッパー (matIdx: 0=outside, 2=top, 3=inside) を車載内寸へ精密配置
    const geom = getBlockGeometry("hopper", null, 0).clone();
    geom.translate(-0.5, 0, -0.5);
    geom.scale(0.74, 0.74, 0.74);
    geom.translate(0, 2.2 / 16, 0);
    applyFaceShadeColors(geom);
    geom.computeBoundingSphere();
    return geom;
}

export function createMinecartManager(deps) {
    const {
        scene,
        chunkHeight = 256,
        blockTypes,
        blockConfigFastArray,
        isChunkLoaded,
        getWorldRawLoaded,
        setBlockFromWorldTick,
        getWorldLightCell,
        lightLevelFactors,
        sharedSkyUniform,
        sharedGammaUniform,
        redstoneEngine,
        tickScheduler,
        getPlayer,
        getPlayerHeight,
        getKeys,
        getYaw,
        getSneakActive,
        getGameMode,
        survivalMode,
        entityManager = null,
        getMaxStackSize = null,
        pullWorldItem = null,
        extractContainerAbove = null,
        onDropMinecart,
        onDropItemKey = null,
        onOpenCartContainer = null,
        onCartInventoryChanged = null,
        onCartDisposed = null,
        onDismount = null,
        spawnEffectParticle = null,
        onMessage = null
    } = deps;

    const carts = [];
    let ridingCart = null;
    let nextCartId = 1;

    const _cartGeo = buildMinecartGeometry();
    const _chestCargoGeo = buildChestCargoGeometry();
    const _hopperCargoGeo = buildHopperCargoGeometry();
    let _sharedCartTex = createFallbackMinecartTexture();
    let _sharedChestCargoTex = createSolidFallbackTexture("#a37029");
    let _sharedHopperOutTex = createSolidFallbackTexture("#4c4c4c");
    let _sharedHopperTopTex = createSolidFallbackTexture("#585858");
    let _sharedHopperInTex = createSolidFallbackTexture("#323232");
    const _cartMaterials = new Set();
    const _chestCargoMaterials = new Set();
    const _hopperOutMaterials = new Set();
    const _hopperTopMaterials = new Set();
    const _hopperInMaterials = new Set();

    (() => {
        const loader = new THREE.TextureLoader();
        const configureTex = (tex) => {
            tex.magFilter = THREE.NearestFilter;
            tex.minFilter = THREE.NearestFilter;
            tex.generateMipmaps = false;
            tex.needsUpdate = true;
            return tex;
        };
        const paths = ["textures/entity/minecart.png", "textures/blocks/iron_block.png"];
        const tryLoad = (idx) => {
            if (idx >= paths.length) return;
            loader.load(
                paths[idx],
                (tex) => {
                    _sharedCartTex = configureTex(tex);
                    for (const mat of _cartMaterials) {
                        mat.map = _sharedCartTex;
                        mat.needsUpdate = true;
                    }
                },
                undefined,
                () => tryLoad(idx + 1)
            );
        };
        tryLoad(0);

        loader.load("textures/entity/chest/normal.png", (tex) => {
            _sharedChestCargoTex = configureTex(tex);
            for (const mat of _chestCargoMaterials) {
                mat.map = _sharedChestCargoTex;
                mat.needsUpdate = true;
            }
        });
        loader.load("textures/blocks/hopper_outside.png", (tex) => {
            _sharedHopperOutTex = configureTex(tex);
            for (const mat of _hopperOutMaterials) {
                mat.map = _sharedHopperOutTex;
                mat.needsUpdate = true;
            }
        });
        loader.load("textures/blocks/hopper_top.png", (tex) => {
            _sharedHopperTopTex = configureTex(tex);
            for (const mat of _hopperTopMaterials) {
                mat.map = _sharedHopperTopTex;
                mat.needsUpdate = true;
            }
        });
        loader.load("textures/blocks/hopper_inside.png", (tex) => {
            _sharedHopperInTex = configureTex(tex);
            for (const mat of _hopperInMaterials) {
                mat.map = _sharedHopperInTex;
                mat.needsUpdate = true;
            }
        });
    })();

    function isRailId(id) {
        return (
            (blockTypes.RAIL && id === blockTypes.RAIL) ||
            (blockTypes.POWERED_RAIL && id === blockTypes.POWERED_RAIL) ||
            (blockTypes.DETECTOR_RAIL && id === blockTypes.DETECTOR_RAIL) ||
            (blockTypes.ACTIVATOR_RAIL && id === blockTypes.ACTIVATOR_RAIL)
        );
    }

    function isSolidAt(bx, by, bz) {
        if (by < 0) return true;
        if (by >= chunkHeight) return false;
        const raw = getWorldRawLoaded(bx, by, bz);
        if (raw <= 0) return false;
        const id = getRawBlockId(raw);
        const cfg = blockConfigFastArray[id];
        return !!(cfg && cfg.collision !== false);
    }

    function isOpaqueAt(bx, by, bz) {
        if (by < 0 || by >= chunkHeight) return false;
        const raw = getWorldRawLoaded(bx, by, bz);
        if (raw <= 0) return false;
        const cfg = blockConfigFastArray[getRawBlockId(raw)];
        return !!(cfg && cfg.isOpaqueCube === true);
    }

    function resolveMaxStack(key) {
        if (typeof getMaxStackSize === "function" && key) {
            const n = getMaxStackSize(key);
            if (Number.isInteger(n) && n > 0) return n;
        }
        return 64;
    }

    function normalizeCartItemMeta(durability = null, enchantments = null, itemMeta = null) {
        const meta = (itemMeta && typeof itemMeta === "object") ? itemMeta : null;
        const dur = (Number.isInteger(durability) && durability >= 0)
            ? durability
            : (meta && Number.isInteger(meta.durability) && meta.durability >= 0 ? meta.durability : null);
        const ench = cloneEnchantments(enchantments || (meta ? meta.enchantments : null));
        const customName = (meta && typeof meta.customName === "string" && meta.customName.length > 0)
            ? meta.customName
            : "";
        const repairCost = (meta && Number.isInteger(meta.repairCost) && meta.repairCost > 0)
            ? meta.repairCost
            : 0;
        return { durability: dur, enchantments: ench, customName, repairCost };
    }

    function buildCartSlotMeta(slot) {
        if (!slot || typeof slot !== "object") return null;
        const meta = {};
        let hasAny = false;
        if (Number.isInteger(slot.durability) && slot.durability >= 0) {
            meta.durability = slot.durability;
            hasAny = true;
        }
        const ench = cloneEnchantments(slot.enchantments);
        if (ench) {
            meta.enchantments = ench;
            hasAny = true;
        }
        if (typeof slot.customName === "string" && slot.customName.length > 0) {
            meta.customName = slot.customName;
            hasAny = true;
        }
        if (Number.isInteger(slot.repairCost) && slot.repairCost > 0) {
            meta.repairCost = slot.repairCost;
            hasAny = true;
        }
        return hasAny ? meta : null;
    }

    function canStackWithCartSlot(slot, key, normMeta) {
        if (!slot || slot.key !== key) return false;
        if (Number.isInteger(slot.durability) || normMeta.durability !== null) return false;
        if (hasEnchantments(slot) || !!normMeta.enchantments) return false;
        if ((slot.customName || "") !== normMeta.customName) return false;
        if ((slot.repairCost || 0) !== normMeta.repairCost) return false;
        return true;
    }

    function insertItemIntoCart(cart, key, count = 1, durability = null, enchantments = null, itemMeta = null) {
        if (!cart || !Array.isArray(cart.slots) || !key || count <= 0) return 0;
        const maxStack = resolveMaxStack(key);
        const norm = normalizeCartItemMeta(durability, enchantments, itemMeta);
        let rem = count | 0;

        if (maxStack > 1 && norm.durability === null && !norm.enchantments) {
            for (let i = 0; i < cart.slots.length && rem > 0; i++) {
                const s = cart.slots[i];
                if (s && s.count < maxStack && canStackWithCartSlot(s, key, norm)) {
                    const add = Math.min(rem, maxStack - s.count);
                    s.count += add;
                    rem -= add;
                }
            }
        }
        for (let i = 0; i < cart.slots.length && rem > 0; i++) {
            if (!cart.slots[i]) {
                const put = Math.min(rem, maxStack);
                const rec = { key: String(key), count: put };
                if (norm.durability !== null) rec.durability = norm.durability;
                if (norm.enchantments) rec.enchantments = cloneEnchantments(norm.enchantments);
                if (norm.customName) rec.customName = norm.customName;
                if (norm.repairCost > 0) rec.repairCost = norm.repairCost;
                cart.slots[i] = rec;
                rem -= put;
            }
        }
        const inserted = (count | 0) - rem;
        if (inserted > 0 && typeof onCartInventoryChanged === "function") {
            onCartInventoryChanged(cart);
        }
        return inserted;
    }

    function canAcceptInCart(cart, key, durability = null, enchantments = null, itemMeta = null) {
        if (!cart || !Array.isArray(cart.slots) || !key) return false;
        const maxStack = resolveMaxStack(key);
        const norm = normalizeCartItemMeta(durability, enchantments, itemMeta);
        for (let i = 0; i < cart.slots.length; i++) {
            const s = cart.slots[i];
            if (!s) return true;
            if (maxStack > 1 && norm.durability === null && !norm.enchantments && s.count < maxStack && canStackWithCartSlot(s, key, norm)) {
                return true;
            }
        }
        return false;
    }

    function extractOneFromCart(cart, canAcceptFn = null) {
        if (!cart || !Array.isArray(cart.slots)) return null;
        for (let i = 0; i < cart.slots.length; i++) {
            const s = cart.slots[i];
            if (!s || !s.key || s.count <= 0) continue;
            const dur = Number.isInteger(s.durability) ? s.durability : null;
            const meta = buildCartSlotMeta(s);
            if (typeof canAcceptFn === "function" && !canAcceptFn(s.key, dur, meta?.enchantments ?? null, meta)) continue;
            const taken = { key: s.key, count: 1, durability: dur };
            if (meta?.enchantments) taken.enchantments = meta.enchantments;
            if (meta?.customName) taken.customName = meta.customName;
            if (meta?.repairCost > 0) taken.repairCost = meta.repairCost;
            s.count -= 1;
            if (s.count <= 0) cart.slots[i] = null;
            if (typeof onCartInventoryChanged === "function") {
                onCartInventoryChanged(cart);
            }
            return taken;
        }
        return null;
    }

    function computeCartAnalogSignal(cart) {
        if (!cart || !Array.isArray(cart.slots) || cart.slots.length === 0) return 0;
        let filledRatioSum = 0;
        let hasAny = false;
        for (let i = 0; i < cart.slots.length; i++) {
            const s = cart.slots[i];
            if (!s || !s.key || s.count <= 0) continue;
            hasAny = true;
            filledRatioSum += Math.min(1.0, s.count / resolveMaxStack(s.key));
        }
        if (!hasAny) return 0;
        return Math.min(15, 1 + Math.floor((filledRatioSum / cart.slots.length) * 14));
    }

    function dropCartContents(cart) {
        if (!cart || !Array.isArray(cart.slots) || typeof onDropItemKey !== "function") return;
        const cx = Math.floor(cart.x);
        const cy = Math.floor(cart.y + 0.3);
        const cz = Math.floor(cart.z);
        for (let i = 0; i < cart.slots.length; i++) {
            const s = cart.slots[i];
            if (s && s.key && s.count > 0) {
                onDropItemKey(s.key, cx, cy, cz, s.count, buildCartSlotMeta(s));
                cart.slots[i] = null;
            }
        }
    }

    function createCartVisual(cartType = "rideable") {
        const group = new THREE.Group();
        group.rotation.order = "YXZ";
        const mat = new THREE.MeshBasicMaterial({
            map: _sharedCartTex,
            color: 0xffffff,
            vertexColors: true
        });
        _cartMaterials.add(mat);
        const mesh = new THREE.Mesh(_cartGeo, mat);
        group.add(mesh);
        group.userData.material = mat;
        group.userData.cargoMaterials = [];

        if (cartType === "chest") {
            const cMat = new THREE.MeshBasicMaterial({
                map: _sharedChestCargoTex,
                color: 0xffffff,
                vertexColors: true
            });
            _chestCargoMaterials.add(cMat);
            const cMesh = new THREE.Mesh(_chestCargoGeo, cMat);
            group.add(cMesh);
            group.userData.cargoMaterials = [cMat];
        } else if (cartType === "hopper") {
            const hOutMat = new THREE.MeshBasicMaterial({
                map: _sharedHopperOutTex,
                color: 0xffffff,
                vertexColors: true
            });
            const hTopMat = new THREE.MeshBasicMaterial({
                map: _sharedHopperTopTex,
                color: 0xffffff,
                vertexColors: true
            });
            const hInMat = new THREE.MeshBasicMaterial({
                map: _sharedHopperInTex,
                color: 0xffffff,
                vertexColors: true
            });
            _hopperOutMaterials.add(hOutMat);
            _hopperTopMaterials.add(hTopMat);
            _hopperInMaterials.add(hInMat);
            // geometry_builders.js の hopper は matIdx 0=outside, 2=top, 3=inside を使用
            const hMesh = new THREE.Mesh(_hopperCargoGeo, [hOutMat, hOutMat, hTopMat, hInMat]);
            group.add(hMesh);
            group.userData.cargoMaterials = [hOutMat, hTopMat, hInMat];
        }

        scene.add(group);
        return group;
    }

    function disposeCart(cart) {
        if (!cart) return;
        if (typeof onCartDisposed === "function") onCartDisposed(cart);
        if (ridingCart === cart) dismountPlayer();
        if (cart.passengerMob) dismountMob(cart, true);
        if (cart.mesh) {
            if (cart.mesh.parent) cart.mesh.parent.remove(cart.mesh);
            const mat = cart.mesh.userData && cart.mesh.userData.material;
            if (mat) {
                _cartMaterials.delete(mat);
                mat.dispose();
            }
            const cMats = cart.mesh.userData && cart.mesh.userData.cargoMaterials;
            if (Array.isArray(cMats)) {
                for (let i = 0; i < cMats.length; i++) {
                    const cm = cMats[i];
                    _chestCargoMaterials.delete(cm);
                    _hopperOutMaterials.delete(cm);
                    _hopperTopMaterials.delete(cm);
                    _hopperInMaterials.delete(cm);
                    cm.dispose();
                }
            }
            cart.mesh = null;
        }
    }

    function notifyDetectorComparator(tx, ty, tz) {
        if (!redstoneEngine) return;
        if (typeof redstoneEngine.onComparatorSourceChanged === "function") {
            redstoneEngine.onComparatorSourceChanged(tx, ty, tz);
        } else if (typeof redstoneEngine.onBlockChanged === "function") {
            redstoneEngine.onBlockChanged(tx, ty, tz);
        }
    }

    function removeAtIndex(idx) {
        if (idx < 0 || idx >= carts.length) return;
        const removed = carts[idx];
        const prevDetectorPos = removed ? removed.lastDetectorPos : null;
        disposeCart(removed);
        carts.splice(idx, 1);
        if (prevDetectorPos) {
            notifyDetectorComparator(prevDetectorPos.x, prevDetectorPos.y, prevDetectorPos.z);
        }
    }

    function spawn(x, y, z, options = null) {
        if (carts.length >= MAX_MINECARTS) {
            removeAtIndex(0);
        }
        const yaw = (options && Number.isFinite(options.yaw)) ? options.yaw : 0;
        const rawType = (options && typeof options.cartType === "string") ? options.cartType : "rideable";
        const cartType = (rawType === "chest" || rawType === "hopper") ? rawType : "rideable";
        const slotCount = (cartType === "chest") ? 27 : (cartType === "hopper" ? 5 : 0);
        const slots = slotCount > 0 ? new Array(slotCount).fill(null) : null;

        if (slots && options && Array.isArray(options.slots)) {
            for (let i = 0; i < options.slots.length; i++) {
                const entry = options.slots[i];
                if (!entry || !entry.key || (entry.count | 0) <= 0) continue;
                const sIdx = Number.isInteger(entry.Slot) ? entry.Slot : i;
                if (sIdx < 0 || sIdx >= slotCount) continue;
                const rec = { key: String(entry.key), count: Math.min(resolveMaxStack(entry.key), entry.count | 0) };
                if (Number.isInteger(entry.durability) && entry.durability >= 0) rec.durability = entry.durability;
                const ench = cloneEnchantments(entry.enchantments);
                if (ench) rec.enchantments = ench;
                if (typeof entry.customName === "string" && entry.customName.length > 0) rec.customName = entry.customName;
                if (Number.isInteger(entry.repairCost) && entry.repairCost > 0) rec.repairCost = entry.repairCost;
                slots[sIdx] = rec;
            }
        }

        const cart = {
            id: nextCartId++,
            cartType,
            x, y, z,
            prevX: x, prevY: y, prevZ: z,
            vx: (options && Number.isFinite(options.vx)) ? options.vx : 0,
            vy: (options && Number.isFinite(options.vy)) ? options.vy : 0,
            vz: (options && Number.isFinite(options.vz)) ? options.vz : 0,
            yaw,
            prevYaw: yaw,
            pitch: 0,
            prevPitch: 0,
            hurtTime: 0,
            damage: 0,
            fireTicks: 0,
            slots,
            hopperEnabled: (cartType === "hopper") ? (options && typeof options.enabled === "boolean" ? options.enabled : true) : false,
            lastDetectorPos: null,
            lastAnalogSignal: -1,
            passengerMob: null,
            pendingPassengerUuid: (cartType === "rideable" && options && typeof options.passengerUuid === "string") ? options.passengerUuid : null,
            mesh: createCartVisual(cartType)
        };
        cart.mesh.position.set(x, y, z);
        cart.mesh.rotation.set(0, yaw, 0);
        carts.push(cart);
        return cart;
    }

    function mountPlayer(cart, options = null) {
        if (!cart || cart.cartType !== "rideable") return false;
        if (cart.passengerMob) {
            if (!(options && options.silent) && typeof onMessage === "function") {
                onMessage("このトロッコにはモブが乗っています", "#ffaa55");
            }
            return false;
        }
        ridingCart = cart;
        const player = getPlayer();
        if (player) {
            player.position.set(cart.x, cart.y + 0.02, cart.z);
            player.prevPosition.copy(player.position);
            player.velocity.set(0, 0, 0);
            player.onGround = true;
        }
        if (!(options && options.silent) && typeof onMessage === "function") {
            onMessage("トロッコに乗車しました（Shift で降車）", "#88ddff");
        }
        return true;
    }

    function dismountPlayer() {
        if (!ridingCart) return false;
        const cart = ridingCart;
        ridingCart = null;
        const player = getPlayer();
        if (player) {
            // トロッコ周囲の安全な空きブロックを探して降車
            const bx = Math.floor(cart.x);
            const by = Math.floor(cart.y + 0.2);
            const bz = Math.floor(cart.z);
            const offsets = [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];
            let placed = false;
            for (let i = 0; i < offsets.length; i++) {
                const tx = bx + offsets[i][0];
                const ty = by + offsets[i][1];
                const tz = bz + offsets[i][2];
                if (!isSolidAt(tx, ty, tz) && !isSolidAt(tx, ty + 1, tz)) {
                    const outY = (i === 0) ? Math.max(ty + 0.05, cart.y + CART_HEIGHT + 0.05) : (ty + 0.05);
                    player.position.set(tx + 0.5, outY, tz + 0.5);
                    placed = true;
                    break;
                }
            }
            if (!placed) {
                player.position.set(cart.x, cart.y + CART_HEIGHT + 0.1, cart.z);
            }
            player.prevPosition.copy(player.position);
            player.velocity.set(0, 0, 0);
        }
        if (typeof onDismount === "function") onDismount();
        return true;
    }

    function mountMob(cart, mob) {
        if (!cart || !mob || !entityManager || cart.cartType !== "rideable") return false;
        if (ridingCart === cart || cart.passengerMob || mob.ridingMinecart || mob.deathTime > 0) return false;
        cart.passengerMob = mob;
        cart.pendingPassengerUuid = null;
        mob.ridingMinecart = true;
        mob.persistent = true;
        mob.path = null;
        entityManager.syncMountedEntity(mob, cart.x, cart.y + 0.125, cart.z, cart.yaw, true);
        mob.prevX = mob.x;
        mob.prevY = mob.y;
        mob.prevZ = mob.z;
        mob.prevBodyYaw = mob.bodyYaw;
        mob.prevHeadYaw = mob.headYaw;
        return true;
    }

    function dismountMob(cart, safePlace = true) {
        if (!cart || !cart.passengerMob) return false;
        const mob = cart.passengerMob;
        cart.passengerMob = null;
        mob.ridingMinecart = false;
        mob.mountCooldown = 40; // 2秒間は再乗車しない
        if (safePlace && mob.deathTime === 0 && entityManager) {
            const bx = Math.floor(cart.x);
            const by = Math.floor(cart.y + 0.2);
            const bz = Math.floor(cart.z);
            const offsets = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]];
            let tx = cart.x, ty = cart.y + 0.5, tz = cart.z;
            for (let i = 0; i < offsets.length; i++) {
                const cx = bx + offsets[i][0];
                const cy = by + offsets[i][1];
                const cz = bz + offsets[i][2];
                if (!isSolidAt(cx, cy, cz) && !isSolidAt(cx, cy + 1, cz)) {
                    tx = cx + 0.5;
                    ty = cy + 0.05;
                    tz = cz + 0.5;
                    break;
                }
            }
            entityManager.syncMountedEntity(mob, tx, ty, tz, mob.bodyYaw);
        }
        return true;
    }

    function raycastMinecart(origin, dir, maxDistance) {
        const ox = origin.x, oy = origin.y, oz = origin.z;
        const dx = dir.x, dy = dir.y, dz = dir.z;
        const EPS = 1e-8;
        let bestT = maxDistance;
        let bestCart = null;

        for (let i = 0; i < carts.length; i++) {
            const c = carts[i];
            if (!c.mesh || !c.mesh.visible) continue;
            const minX = c.x - CART_HALF_W - 0.08, maxX = c.x + CART_HALF_W + 0.08;
            const minY = c.y - 0.05, maxY = c.y + CART_HEIGHT + 0.1;
            const minZ = c.z - CART_HALF_W - 0.08, maxZ = c.z + CART_HALF_W + 0.08;

            let tMin = 0.0;
            let tMax = bestT;

            if (Math.abs(dx) > EPS) {
                let t1 = (minX - ox) / dx, t2 = (maxX - ox) / dx;
                if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
                if (t1 > tMin) tMin = t1;
                if (t2 < tMax) tMax = t2;
                if (tMin > tMax) continue;
            } else if (ox < minX || ox > maxX) continue;

            if (Math.abs(dy) > EPS) {
                let t1 = (minY - oy) / dy, t2 = (maxY - oy) / dy;
                if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
                if (t1 > tMin) tMin = t1;
                if (t2 < tMax) tMax = t2;
                if (tMin > tMax) continue;
            } else if (oy < minY || oy > maxY) continue;

            if (Math.abs(dz) > EPS) {
                let t1 = (minZ - oz) / dz, t2 = (maxZ - oz) / dz;
                if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
                if (t1 > tMin) tMin = t1;
                if (t2 < tMax) tMax = t2;
                if (tMin > tMax) continue;
            } else if (oz < minZ || oz > maxZ) continue;

            if (tMin >= 0 && tMin < bestT) {
                bestT = tMin;
                bestCart = c;
            }
        }
        return bestCart ? { cart: bestCart, distance: bestT } : null;
    }

    function interactMinecart(cart) {
        if (!cart) return false;
        if (cart.cartType === "chest" || cart.cartType === "hopper") {
            if (typeof onOpenCartContainer === "function") {
                onOpenCartContainer(cart);
            } else if (typeof onMessage === "function") {
                const label = cart.cartType === "chest" ? "チェスト付きトロッコ" : "ホッパー付きトロッコ";
                const total = (cart.slots || []).reduce((acc, s) => acc + (s ? s.count : 0), 0);
                onMessage(`${label}（収容アイテム: ${total}個）`, "#88ddff");
            }
            return true;
        }
        if (ridingCart === cart) return dismountPlayer();
        return mountPlayer(cart);
    }

    function damageMinecart(cart, amount = 40) {
        const idx = carts.indexOf(cart);
        if (idx < 0) return false;
        const isSurvival = getGameMode() === survivalMode;
        if (!isSurvival) {
            removeAtIndex(idx);
            return true;
        }
        cart.hurtTime = 10;
        cart.damage += amount;
        if (cart.damage >= 40) {
            const cx = Math.floor(cart.x), cy = Math.floor(cart.y), cz = Math.floor(cart.z);
            const cType = cart.cartType;
            dropCartContents(cart);
            removeAtIndex(idx);
            if (typeof onDropMinecart === "function") onDropMinecart(cx, cy, cz, cType);
            return true;
        }
        return true;
    }

    function triggerDetectorRailAt(bx, by, bz, raw) {
        const id = getRawBlockId(raw);
        if (!blockTypes.DETECTOR_RAIL || id !== blockTypes.DETECTOR_RAIL) return;
        const meta = getRawLocalState(raw);
        if (!getBlockStateProp(id, meta, "powered")) {
            const nextMeta = setBlockStateProp(id, meta, "powered", true);
            if (setBlockFromWorldTick(bx, by, bz, packRawBlock(id, nextMeta), true)) {
                redstoneEngine.onBlockChanged(bx, by, bz, raw);
            }
        }
        tickScheduler.schedule(bx, by, bz, 20, "redstone_device", -1, 0);
    }

    function stepMinecartOnTrack(cart, bx, by, bz, railRaw) {
        const railId = getRawBlockId(railRaw);
        const railMeta = getRawLocalState(railRaw);
        const shape = getBlockStateProp(railId, railMeta, "shape") || "north_south";
        const isPoweredRail = !!(blockTypes.POWERED_RAIL && railId === blockTypes.POWERED_RAIL);
        const isActivatorRail = !!(blockTypes.ACTIVATOR_RAIL && railId === blockTypes.ACTIVATOR_RAIL);
        const railPowered = (isPoweredRail || isActivatorRail)
            ? !!getBlockStateProp(railId, railMeta, "powered")
            : false;

        if (blockTypes.DETECTOR_RAIL && railId === blockTypes.DETECTOR_RAIL) {
            triggerDetectorRailAt(bx, by, bz, railRaw);
        }
        if (isActivatorRail) {
            if (cart.cartType === "hopper") {
                // Java Edition MinecartHopper#activateMinecart 準拠: ONで停止、OFFで再開
                cart.hopperEnabled = !railPowered;
            } else if (railPowered) {
                if (ridingCart === cart) dismountPlayer();
                if (cart.passengerMob) dismountMob(cart, true);
            }
        }

        const exits = RAIL_EXITS[shape] || RAIL_EXITS.north_south;
        const e0 = exits[0], e1 = exits[1];
        const startX = bx + 0.5 + e0[0] * 0.5;
        const startZ = bz + 0.5 + e0[2] * 0.5;
        const endX = bx + 0.5 + e1[0] * 0.5;
        const endZ = bz + 0.5 + e1[2] * 0.5;
        const segX = endX - startX;
        const segZ = endZ - startZ;
        const segLenSq = segX * segX + segZ * segZ;
        const segLen = Math.sqrt(segLenSq) || 1.0;
        const dirX = segX / segLen;
        const dirZ = segZ / segLen;
        const isCurve = (segX !== 0 && segZ !== 0);

        // 1. 坂道による重力加減速 (Java Edition: 1/128 = 0.0078125)
        const slopeAcc = 0.0078125;
        if (shape === "ascending_east") cart.vx -= slopeAcc;
        else if (shape === "ascending_west") cart.vx += slopeAcc;
        else if (shape === "ascending_north") cart.vz += slopeAcc;
        else if (shape === "ascending_south") cart.vz -= slopeAcc;

        // 2. 乗車中の前後キーによる緩やかな自走推進
        if (ridingCart === cart) {
            const keys = getKeys();
            let fwd = 0;
            if (keys["w"] || keys["arrowup"]) fwd += 1;
            if (keys["s"] || keys["arrowdown"]) fwd -= 1;
            if (fwd !== 0) {
                const pyaw = getYaw();
                cart.vx += -Math.sin(pyaw) * fwd * 0.012;
                cart.vz += -Math.cos(pyaw) * fwd * 0.012;
            }
        }

        // 3. パワードレール OFF: 強力ブレーキ
        if (isPoweredRail && !railPowered) {
            const spd = Math.hypot(cart.vx, cart.vz);
            if (spd < 0.03) {
                cart.vx = 0;
                cart.vy = 0;
                cart.vz = 0;
            } else {
                cart.vx *= 0.5;
                cart.vy = 0;
                cart.vz *= 0.5;
            }
        }

        // 4. レール線分方向へ速度を射影（連続カーブの直交突入も入口→出口方向へ自動解決）
        const rawSpeed = Math.hypot(cart.vx, cart.vz);
        if (rawSpeed > 1e-5) {
            const dot = cart.vx * dirX + cart.vz * dirZ;
            let dirSign;
            if (isCurve && Math.abs(dot) < rawSpeed * 0.25) {
                const d0Sq = (cart.x - startX) * (cart.x - startX) + (cart.z - startZ) * (cart.z - startZ);
                const d1Sq = (cart.x - endX) * (cart.x - endX) + (cart.z - endZ) * (cart.z - endZ);
                dirSign = (d0Sq <= d1Sq) ? 1 : -1;
            } else {
                dirSign = (dot < 0) ? -1 : 1;
            }
            const clampedSpd = Math.min(CART_MAX_SPEED, rawSpeed);
            cart.vx = dirX * clampedSpd * dirSign;
            cart.vz = dirZ * clampedSpd * dirSign;
        }

        // 5. パワードレール ON: 加速＆壁際からの自動発進
        if (isPoweredRail && railPowered) {
            const curSpd = Math.hypot(cart.vx, cart.vz);
            if (curSpd > 0.01) {
                const boost = 0.06;
                cart.vx += (cart.vx / curSpd) * boost;
                cart.vz += (cart.vz / curSpd) * boost;
            } else {
                if (shape === "east_west" || shape === "ascending_east" || shape === "ascending_west") {
                    const blkW = isOpaqueAt(bx - 1, by, bz);
                    const blkE = isOpaqueAt(bx + 1, by, bz);
                    if (blkW && !blkE) cart.vx = 0.06;
                    else if (blkE && !blkW) cart.vx = -0.06;
                } else {
                    const blkN = isOpaqueAt(bx, by, bz - 1);
                    const blkS = isOpaqueAt(bx, by, bz + 1);
                    if (blkN && !blkS) cart.vz = 0.06;
                    else if (blkS && !blkN) cart.vz = -0.06;
                }
            }
        }

        const nextSpd = Math.hypot(cart.vx, cart.vz);
        if (nextSpd > CART_MAX_SPEED) {
            const s = CART_MAX_SPEED / nextSpd;
            cart.vx *= s;
            cart.vz *= s;
        }

        // 6. 移動前に現在位置をレール中心線上へ乗せる（クランプ無し＝出口を素直に通過）
        if (segX === 0) {
            cart.x = bx + 0.5;
        } else if (segZ === 0) {
            cart.z = bz + 0.5;
        } else {
            const t0 = ((cart.x - startX) * segX + (cart.z - startZ) * segZ) / segLenSq;
            cart.x = startX + segX * t0;
            cart.z = startZ + segZ * t0;
        }

        // 7. 壁衝突チェック付き移動（カーブ外周の壁ブロック誤検知を防止）
        const climbingUp = (
            (shape === "ascending_east" && cart.vx > 0) ||
            (shape === "ascending_west" && cart.vx < 0) ||
            (shape === "ascending_north" && cart.vz < 0) ||
            (shape === "ascending_south" && cart.vz > 0)
        );
        const wallY = climbingUp ? (by + 1) : by;

        const isWallBlock = (wx, wy, wz) => {
            if (!isSolidAt(wx, wy, wz)) return false;
            const r = getWorldRawLoaded(wx, wy, wz);
            return !(r > 0 && isRailId(getRawBlockId(r)));
        };

        const nextX = cart.x + cart.vx;
        const nextZ = cart.z + cart.vz;

        if (isCurve) {
            const dstBx = Math.floor(nextX);
            const dstBz = Math.floor(nextZ);
            if ((dstBx !== bx || dstBz !== bz) && isWallBlock(dstBx, wallY, dstBz)) {
                cart.vx = 0;
                cart.vz = 0;
            } else {
                cart.x = nextX;
                cart.z = nextZ;
            }
        } else {
            if (cart.vx !== 0) {
                const px = Math.floor(nextX + Math.sign(cart.vx) * 0.45);
                if (px !== bx && isWallBlock(px, wallY, bz)) {
                    cart.vx = 0;
                } else {
                    cart.x = nextX;
                }
            }
            if (cart.vz !== 0) {
                const pz = Math.floor(nextZ + Math.sign(cart.vz) * 0.45);
                if (pz !== bz && isWallBlock(bx, wallY, pz)) {
                    cart.vz = 0;
                } else {
                    cart.z = nextZ;
                }
            }
        }

        // 8. 移動後もレール中心線上へ再射影（クランプ無し）
        if (segX === 0) {
            cart.x = bx + 0.5;
        } else if (segZ === 0) {
            cart.z = bz + 0.5;
        } else {
            const t1 = ((cart.x - startX) * segX + (cart.z - startZ) * segZ) / segLenSq;
            cart.x = startX + segX * t1;
            cart.z = startZ + segZ * t1;
        }

        // 9. 坂道 Y 高度更新（登り切って隣ブロックへ出た瞬間に +1 へ繋ぐ）
        let slopeY = 0.0625;
        const fracX = Math.max(0, Math.min(1, cart.x - bx));
        const fracZ = Math.max(0, Math.min(1, cart.z - bz));
        if (shape === "ascending_east") slopeY = 0.0625 + fracX;
        else if (shape === "ascending_west") slopeY = 0.0625 + (1.0 - fracX);
        else if (shape === "ascending_north") slopeY = 0.0625 + (1.0 - fracZ);
        else if (shape === "ascending_south") slopeY = 0.0625 + fracZ;

        const newBx = Math.floor(cart.x);
        const newBz = Math.floor(cart.z);
        if (e0[1] !== 0 && newBx === bx + e0[0] && newBz === bz + e0[2]) {
            cart.y = by + e0[1] + 0.0625;
        } else if (e1[1] !== 0 && newBx === bx + e1[0] && newBz === bz + e1[2]) {
            cart.y = by + e1[1] + 0.0625;
        } else {
            cart.y = by + slopeY;
        }
        cart.vy = 0;

        // 10. 摩擦減衰（Java Edition 準拠: 乗員あり 0.997 / コンテナ車は積載率連動 0.98〜0.96 / 空車 0.96）
        const hasPassenger = (ridingCart === cart || cart.passengerMob !== null);
        let drag = hasPassenger ? 0.997 : 0.96;
        if (cart.cartType === "chest" || cart.cartType === "hopper") {
            const sig = computeCartAnalogSignal(cart);
            drag = 0.98 - (sig / 15) * 0.02;
        }
        cart.vx *= drag;
        cart.vz *= drag;
        if (Math.abs(cart.vx) < 0.001) cart.vx = 0;
        if (Math.abs(cart.vz) < 0.001) cart.vz = 0;

        // 11. カート向き (yaw) と 坂道ピッチ (pitch) 更新
        if (Math.hypot(cart.vx, cart.vz) > 0.002) {
            cart.yaw = Math.atan2(cart.vx, cart.vz);
        } else {
            const trackYaw = Math.atan2(dirX, dirZ);
            const trackYawOpp = wrapAngle(trackYaw + Math.PI);
            const dA = Math.abs(wrapAngle(trackYaw - cart.yaw));
            const dB = Math.abs(wrapAngle(trackYawOpp - cart.yaw));
            cart.yaw = (dA <= dB) ? trackYaw : trackYawOpp;
        }

        if (e0[1] !== 0 || e1[1] !== 0) {
            const upDx = (e1[1] > e0[1]) ? e1[0] : e0[0];
            const upDz = (e1[1] > e0[1]) ? e1[2] : e0[2];
            const facingDot = Math.sin(cart.yaw) * upDx + Math.cos(cart.yaw) * upDz;
            cart.pitch = facingDot >= 0 ? -(Math.PI / 4) : (Math.PI / 4);
        } else {
            cart.pitch = 0;
        }
    }

    function stepMinecartOffTrack(cart) {
        cart.vy -= CART_GRAVITY;
        cart.vx *= 0.5;
        cart.vz *= 0.5;
        cart.pitch = 0;

        const nextY = cart.y + cart.vy;
        const bx = Math.floor(cart.x);
        const bz = Math.floor(cart.z);
        if (cart.vy < 0 && isSolidAt(bx, Math.floor(nextY), bz)) {
            cart.y = Math.floor(nextY) + 1.0;
            cart.vy = 0;
        } else {
            cart.y = nextY;
        }

        const nx = cart.x + cart.vx;
        if (!isSolidAt(Math.floor(nx + Math.sign(cart.vx) * CART_HALF_W), Math.floor(cart.y + 0.2), bz)) {
            cart.x = nx;
        } else {
            cart.vx = 0;
        }

        const nz = cart.z + cart.vz;
        if (!isSolidAt(Math.floor(cart.x), Math.floor(cart.y + 0.2), Math.floor(nz + Math.sign(cart.vz) * CART_HALF_W))) {
            cart.z = nz;
        } else {
            cart.vz = 0;
        }

        if (Math.abs(cart.vx) < 0.001) cart.vx = 0;
        if (Math.abs(cart.vz) < 0.001) cart.vz = 0;
    }

    function emitCartSmoke(cart, count = 2) {
        if (typeof spawnEffectParticle !== "function") return;
        for (let k = 0; k < count; k++) {
            spawnEffectParticle(
                "smoke",
                cart.x + (Math.random() - 0.5) * 0.65,
                cart.y + 0.35 + Math.random() * 0.35,
                cart.z + (Math.random() - 0.5) * 0.65,
                (Math.random() - 0.5) * 0.03,
                0.05 + Math.random() * 0.04,
                (Math.random() - 0.5) * 0.03,
                0.95
            );
        }
    }

    /**
     * Java Edition AbstractMinecart 準拠の環境破壊判定（サボテン即破壊・溶岩/炎での燃焼破壊）
     * @returns {boolean} 破壊・消滅した場合は true
     */
    function checkMinecartHazards(cart, idx) {
        const minX = Math.floor(cart.x - 0.52);
        const maxX = Math.floor(cart.x + 0.52);
        const minY = Math.floor(cart.y - 0.02);
        const maxY = Math.floor(cart.y + CART_HEIGHT);
        const minZ = Math.floor(cart.z - 0.52);
        const maxZ = Math.floor(cart.z + 0.52);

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
            cart.fireTicks = 0;
        }

        // 1. サボテン接触: Java Edition 準拠で中身と本体を即座にアイテム化（回収機構の定番挙動）
        if (hitCactus) {
            const dx = Math.floor(cart.x), dy = Math.floor(cart.y), dz = Math.floor(cart.z);
            const cType = cart.cartType;
            emitCartSmoke(cart, 3);
            dropCartContents(cart);
            removeAtIndex(idx);
            if (typeof onDropMinecart === "function") onDropMinecart(dx, dy, dz, cType);
            return true;
        }

        // 2. 溶岩接触: 高速燃焼ダメージで破壊（アイテム化しない＝溶岩内で即焼失）
        if (inLava) {
            cart.fireTicks = 160;
            cart.hurtTime = 6;
            cart.damage += 12;
            emitCartSmoke(cart, 2);
            if (cart.damage >= 40) {
                emitCartSmoke(cart, 6);
                removeAtIndex(idx);
                return true;
            }
            return false;
        }

        // 3. 炎接触 / 延焼中: 継続ダメージで破壊消滅
        if (inFire) {
            cart.fireTicks = 100;
            cart.hurtTime = 4;
            cart.damage += 4;
            if ((cart.damage & 1) === 0) emitCartSmoke(cart, 1);
            if (cart.damage >= 40) {
                emitCartSmoke(cart, 5);
                removeAtIndex(idx);
                return true;
            }
        } else if (cart.fireTicks > 0) {
            cart.fireTicks--;
            if ((cart.fireTicks % 5) === 0) {
                cart.hurtTime = 4;
                cart.damage += 4;
                emitCartSmoke(cart, 1);
                if (cart.damage >= 40) {
                    emitCartSmoke(cart, 5);
                    removeAtIndex(idx);
                    return true;
                }
            }
        }

        return false;
    }

    function tick() {
        const player = getPlayer();

        // 乗車中に Shift (スニーク) 入力があれば降車
        if (ridingCart && (getSneakActive() || getKeys()["shift"])) {
            dismountPlayer();
        }

        for (let i = carts.length - 1; i >= 0; i--) {
            const cart = carts[i];
            cart.prevX = cart.x;
            cart.prevY = cart.y;
            cart.prevZ = cart.z;
            cart.prevYaw = cart.yaw;
            cart.prevPitch = cart.pitch;

            const cx = Math.floor(cart.x) >> 4;
            const cz = Math.floor(cart.z) >> 4;
            if (!isChunkLoaded(cx, cz)) {
                if (cart.mesh) cart.mesh.visible = false;
                continue;
            }
            if (cart.mesh) cart.mesh.visible = true;

            if (cart.hurtTime > 0) cart.hurtTime--;
            if (cart.damage > 0 && cart.fireTicks <= 0) cart.damage = Math.max(0, cart.damage - 1);

            if (cart.y < -32) {
                removeAtIndex(i);
                continue;
            }

            // プレイヤーがトロッコの上に立っているか / 横から接触して押しているか判定（スペクテイター除外）
            let playerStandingOnCart = false;
            if (player && ridingCart !== cart && getGameMode() !== GAME_MODES.SPECTATOR) {
                const pHeight = typeof getPlayerHeight === "function" ? getPlayerHeight() : 1.8;
                const dx = cart.x - player.position.x;
                const dz = cart.z - player.position.z;
                const cartTop = cart.y + CART_HEIGHT;
                const horizPad = CART_HALF_W + 0.30;

                if (
                    Math.abs(dx) <= horizPad &&
                    Math.abs(dz) <= horizPad &&
                    player.position.y >= cartTop - 0.14 &&
                    player.position.y <= cartTop + 0.18
                ) {
                    playerStandingOnCart = true;
                } else if (
                    player.position.y < cartTop - 0.08 &&
                    player.position.y + pHeight > cart.y + 0.05 &&
                    Math.abs(dx) < CART_HALF_W + 0.36 &&
                    Math.abs(dz) < CART_HALF_W + 0.36
                ) {
                    const distSq = dx * dx + dz * dz;
                    if (distSq > 1e-4) {
                        const invD = 1.0 / Math.sqrt(distSq);
                        const nx = dx * invD;
                        const nz = dz * invD;
                        cart.vx += nx * 0.065;
                        cart.vz += nz * 0.065;
                        // 走行中トロッコがプレイヤーにぶつかった場合はプレイヤーも押し出す
                        if (Math.hypot(cart.vx, cart.vz) > 0.08) {
                            player.velocity.x -= nx * 0.05;
                            player.velocity.z -= nz * 0.05;
                        }
                    }
                }
            }

            // 現在座標または1マス下にレールがあるか検出
            const bx = Math.floor(cart.x);
            let by = Math.floor(cart.y);
            const bz = Math.floor(cart.z);
            let railRaw = getWorldRawLoaded(bx, by, bz);
            if (!(railRaw > 0 && isRailId(getRawBlockId(railRaw))) && by > 0) {
                const belowRaw = getWorldRawLoaded(bx, by - 1, bz);
                if (belowRaw > 0 && isRailId(getRawBlockId(belowRaw))) {
                    by = by - 1;
                    railRaw = belowRaw;
                }
            }

            // セーブデータからのモブ乗車復元
            if (cart.pendingPassengerUuid && !cart.passengerMob && entityManager) {
                const savedMob = entityManager.getByUuid(cart.pendingPassengerUuid);
                if (savedMob) {
                    mountMob(cart, savedMob);
                } else {
                    cart.pendingPassengerUuid = null;
                }
            }

            // 乗車中モブが倒された・消滅した場合は解除
            if (cart.passengerMob) {
                const m = cart.passengerMob;
                if (m.deathTime > 0 || !entityManager || entityManager.getByUuid(m.uuid) !== m) {
                    dismountMob(cart, false);
                }
            }

            if (railRaw > 0 && isRailId(getRawBlockId(railRaw))) {
                stepMinecartOnTrack(cart, bx, by, bz, railRaw);
            } else {
                stepMinecartOffTrack(cart);
            }

            // トロッコ上面に立っているプレイヤーを車体の移動に合わせて運搬
            if (playerStandingOnCart && player && ridingCart !== cart) {
                const moveX = cart.x - cart.prevX;
                const moveY = cart.y - cart.prevY;
                const moveZ = cart.z - cart.prevZ;
                if (Math.abs(moveX) > 1e-5 || Math.abs(moveY) > 1e-5 || Math.abs(moveZ) > 1e-5) {
                    const tx = player.position.x + moveX;
                    const ty = player.position.y + moveY;
                    const tz = player.position.z + moveZ;
                    const footY = Math.floor(ty + 0.1);
                    const headY = Math.floor(ty + 1.6);
                    if (!isSolidAt(Math.floor(tx), footY, Math.floor(tz)) && !isSolidAt(Math.floor(tx), headY, Math.floor(tz))) {
                        player.position.x = tx;
                        player.position.y = Math.max(ty, cart.y + CART_HEIGHT);
                        player.position.z = tz;
                    }
                }
            }

            // ホッパー付きトロッコ: 有効時は真上のコンテナから高速吸い出し、無ければ周囲ドロップを吸い込む
            if (cart.cartType === "hopper" && cart.hopperEnabled) {
                let suckedFromBlock = false;
                if (typeof extractContainerAbove === "function") {
                    const ax = Math.floor(cart.x);
                    const ay = Math.floor(cart.y + 1.0);
                    const az = Math.floor(cart.z);
                    const res = extractContainerAbove(
                        ax, ay, az,
                        (key, dur, ench, itemMeta) => canAcceptInCart(cart, key, dur, ench, itemMeta)
                    );
                    if (res && res.hasContainer) {
                        suckedFromBlock = true;
                        if (res.item) {
                            insertItemIntoCart(
                                cart,
                                res.item.key,
                                res.item.count,
                                res.item.durability ?? null,
                                res.item.enchantments ?? null,
                                res.item
                            );
                        }
                    }
                }
                if (!suckedFromBlock && typeof pullWorldItem === "function") {
                    pullWorldItem(
                        cart.x - 0.85, cart.y - 0.05, cart.z - 0.85,
                        cart.x + 0.85, cart.y + 2.0, cart.z + 0.85,
                        (key, count, itemMeta) => insertItemIntoCart(
                            cart,
                            key,
                            count,
                            itemMeta?.durability ?? null,
                            itemMeta?.enchantments ?? null,
                            itemMeta
                        )
                    );
                }
            }

            // コンテナ付きトロッコがディテクターレール上へ進入/退出/積載変化したらコンパレーターへ通知
            if (cart.cartType === "chest" || cart.cartType === "hopper") {
                const curBx = Math.floor(cart.x);
                let curBy = Math.floor(cart.y);
                const curBz = Math.floor(cart.z);
                let curRaw = getWorldRawLoaded(curBx, curBy, curBz);
                let onDetector = !!(blockTypes.DETECTOR_RAIL && curRaw > 0 && getRawBlockId(curRaw) === blockTypes.DETECTOR_RAIL);
                if (!onDetector && curBy > 0) {
                    const belowRaw = getWorldRawLoaded(curBx, curBy - 1, curBz);
                    if (blockTypes.DETECTOR_RAIL && belowRaw > 0 && getRawBlockId(belowRaw) === blockTypes.DETECTOR_RAIL) {
                        curBy -= 1;
                        onDetector = true;
                    }
                }
                const sig = onDetector ? computeCartAnalogSignal(cart) : -1;
                const prevPos = cart.lastDetectorPos;
                const movedOff = !!(prevPos && (!onDetector || prevPos.x !== curBx || prevPos.y !== curBy || prevPos.z !== curBz));
                if (movedOff) {
                    notifyDetectorComparator(prevPos.x, prevPos.y, prevPos.z);
                    cart.lastDetectorPos = null;
                }
                if (onDetector) {
                    if (!prevPos || movedOff || cart.lastAnalogSignal !== sig) {
                        cart.lastDetectorPos = { x: curBx, y: curBy, z: curBz };
                        cart.lastAnalogSignal = sig;
                        notifyDetectorComparator(curBx, curBy, curBz);
                    }
                } else {
                    cart.lastAnalogSignal = -1;
                }
            }

            // 乗車中モブの位置をトロッコへ同期 / 空の通常トロッコなら接触モブを自動乗車 / それ以外は押し返す
            if (cart.passengerMob && entityManager) {
                entityManager.syncMountedEntity(cart.passengerMob, cart.x, cart.y + 0.125, cart.z, cart.yaw, false);
            }
            if (entityManager) {
                const isOccupied = (cart.cartType !== "rideable" || ridingCart === cart || cart.passengerMob !== null);
                let pickedMob = null;
                entityManager.forEachEntityInBox(
                    cart.x - 0.62, cart.y - 0.1, cart.z - 0.62,
                    cart.x + 0.62, cart.y + 0.85, cart.z + 0.62,
                    (ent) => {
                        if (ent === cart.passengerMob || ent.ridingMinecart || ent.deathTime > 0) return;
                        if (!isOccupied && !pickedMob && (ent.mountCooldown | 0) <= 0) {
                            pickedMob = ent;
                            return;
                        }
                        // 満車・コンテナ付きトロッコ・再乗車クールダウン中のモブはすり抜けさせず相互押し出し
                        const mdx = ent.x - cart.x;
                        const mdz = ent.z - cart.z;
                        const mDistSq = mdx * mdx + mdz * mdz;
                        const minSep = CART_HALF_W + (ent.def.width * 0.5);
                        if (mDistSq < minSep * minSep && mDistSq > 1e-4) {
                            const invD = 1.0 / Math.sqrt(mDistSq);
                            const push = 0.08;
                            ent.vx += mdx * invD * push;
                            ent.vz += mdz * invD * push;
                            cart.vx -= mdx * invD * 0.025;
                            cart.vz -= mdz * invD * 0.025;
                        }
                    }
                );
                if (pickedMob) {
                    mountMob(cart, pickedMob);
                }
            }

            // 炎・溶岩・サボテンによる燃焼・破壊チェック
            if (checkMinecartHazards(cart, i)) {
                continue;
            }

            // 周囲ライトを車体＆車載コンテナの全マテリアルへ反映
            const mat = cart.mesh && cart.mesh.userData && cart.mesh.userData.material;
            const cargoMats = cart.mesh && cart.mesh.userData && cart.mesh.userData.cargoMaterials;
            if (mat) {
                const cell = getWorldLightCell(Math.floor(cart.x), Math.max(0, Math.min(chunkHeight - 1, Math.floor(cart.y + 0.5))), Math.floor(cart.z));
                let lr = 0.85, lg = 0.85, lb = 0.85;
                if (cell >= 0) {
                    const skyF = sharedSkyUniform ? sharedSkyUniform.value : 1.0;
                    const gamma = sharedGammaUniform ? sharedGammaUniform.value : 0.5;
                    const skyVal = lightLevelFactors[(cell >> 4) & 15] * skyF;
                    const blkVal = lightLevelFactors[cell & 15];
                    lr = applyJavaGamma(Math.max((0.76 + 0.24 * skyF) * skyVal, blkVal), gamma) * 0.85;
                    lg = applyJavaGamma(Math.max((0.84 + 0.16 * skyF) * skyVal, 0.93 * blkVal), gamma) * 0.85;
                    lb = applyJavaGamma(Math.max(skyVal, 0.82 * blkVal), gamma) * 0.85;
                }
                let rr = lr, rg = lg, rb = lb;
                if (cart.hurtTime > 0) {
                    rr = Math.min(1.0, lr + 0.35);
                    rg = lg * 0.5;
                    rb = lb * 0.5;
                } else if (cart.fireTicks > 0) {
                    rr = Math.min(1.0, lr + 0.25);
                    rg = Math.min(1.0, lg * 0.78 + 0.12);
                    rb = lb * 0.45;
                }
                mat.color.setRGB(rr, rg, rb);
                if (Array.isArray(cargoMats)) {
                    for (let m = 0; m < cargoMats.length; m++) {
                        cargoMats[m].color.setRGB(rr, rg, rb);
                    }
                }
            }
        }

        // Java Edition AbstractMinecart#push 準拠: トロッコ同士の衝突押し出し＆速度交換
        const cartCount = carts.length;
        const minCartSep = CART_HALF_W * 2.0; // 0.98m
        const minCartSepSq = minCartSep * minCartSep;
        for (let i = 0; i < cartCount; i++) {
            const a = carts[i];
            if (!a.mesh || !a.mesh.visible) continue;
            for (let j = i + 1; j < cartCount; j++) {
                const b = carts[j];
                if (!b.mesh || !b.mesh.visible) continue;
                if (Math.abs(a.y - b.y) >= CART_HEIGHT) continue;

                let dx = b.x - a.x;
                let dz = b.z - a.z;
                const dSq = dx * dx + dz * dz;
                if (dSq >= minCartSepSq) continue;

                let nx = 1.0, nz = 0.0, dist = 0.001;
                if (dSq > 1e-6) {
                    dist = Math.sqrt(dSq);
                    nx = dx / dist;
                    nz = dz / dist;
                }

                // 重なり分の位置分離
                const overlap = (minCartSep - dist) * 0.5;
                a.x -= nx * overlap;
                a.z -= nz * overlap;
                b.x += nx * overlap;
                b.z += nz * overlap;

                // 法線方向の速度交換＋反発（止まっているトロッコへの玉突き推進＆正面衝突跳ね返り）
                const rvx = b.vx - a.vx;
                const rvz = b.vz - a.vz;
                const relNormal = rvx * nx + rvz * nz;
                if (relNormal < 0) {
                    const impulse = -relNormal * 0.85;
                    a.vx -= nx * impulse;
                    a.vz -= nz * impulse;
                    b.vx += nx * impulse;
                    b.vz += nz * impulse;
                } else {
                    const push = 0.035;
                    a.vx -= nx * push;
                    a.vz -= nz * push;
                    b.vx += nx * push;
                    b.vz += nz * push;
                }
            }
        }
    }

    /**
     * プレイヤー物理エンジン (physics_engine.js) 用のハード衝突ボックス収集（ゼロGC）
     */
    function collectCollisionBoxes(sMinX, sMinY, sMinZ, sMaxX, sMaxY, sMaxZ, outBuf, startCount, maxCount) {
        let count = startCount;
        let ptr = count * 6;
        for (let i = 0; i < carts.length && count < maxCount; i++) {
            const c = carts[i];
            if (!c.mesh || !c.mesh.visible || c === ridingCart) continue;
            const cMinX = c.x - CART_HALF_W;
            const cMaxX = c.x + CART_HALF_W;
            const cMinY = c.y;
            const cMaxY = c.y + CART_HEIGHT;
            const cMinZ = c.z - CART_HALF_W;
            const cMaxZ = c.z + CART_HALF_W;
            if (
                cMaxX <= sMinX || cMinX >= sMaxX ||
                cMaxY <= sMinY || cMinY >= sMaxY ||
                cMaxZ <= sMinZ || cMinZ >= sMaxZ
            ) continue;
            outBuf[ptr] = cMinX;
            outBuf[ptr + 1] = cMinY;
            outBuf[ptr + 2] = cMinZ;
            outBuf[ptr + 3] = cMaxX;
            outBuf[ptr + 4] = cMaxY;
            outBuf[ptr + 5] = cMaxZ;
            ptr += 6;
            count++;
        }
        return count;
    }

    function intersectsAABB(aabb) {
        const eps = 1e-6;
        const aMinX = aabb.min.x, aMinY = aabb.min.y, aMinZ = aabb.min.z;
        const aMaxX = aabb.max.x, aMaxY = aabb.max.y, aMaxZ = aabb.max.z;
        for (let i = 0; i < carts.length; i++) {
            const c = carts[i];
            if (!c.mesh || !c.mesh.visible || c === ridingCart) continue;
            if (
                aMaxX > c.x - CART_HALF_W + eps && aMinX < c.x + CART_HALF_W - eps &&
                aMaxY > c.y + eps && aMinY < c.y + CART_HEIGHT - eps &&
                aMaxZ > c.z - CART_HALF_W + eps && aMinZ < c.z + CART_HALF_W - eps
            ) {
                return true;
            }
        }
        return false;
    }

    function syncRidingPlayerPosition(playerObj) {
        if (!ridingCart || !playerObj) return false;
        playerObj.position.set(ridingCart.x, ridingCart.y + 0.02, ridingCart.z);
        playerObj.velocity.set(0, 0, 0);
        playerObj.onGround = true;
        return true;
    }

    function updateRenderInterpolation(alpha) {
        const t = alpha < 0 ? 0 : (alpha > 1 ? 1 : alpha);
        for (let i = 0; i < carts.length; i++) {
            const c = carts[i];
            if (!c.mesh || !c.mesh.visible) continue;
            const rx = c.prevX + (c.x - c.prevX) * t;
            const ry = c.prevY + (c.y - c.prevY) * t;
            const rz = c.prevZ + (c.z - c.prevZ) * t;
            const rYaw = c.prevYaw + wrapAngle(c.yaw - c.prevYaw) * t;
            const rPitch = c.prevPitch + (c.pitch - c.prevPitch) * t;
            const wobble = c.hurtTime > 0 ? Math.sin(c.hurtTime * 1.4) * 0.12 : 0;
            c.mesh.position.set(rx, ry, rz);
            c.mesh.rotation.set(rPitch, rYaw, wobble);
        }
    }

    function isAnyMinecartInBox(minX, minY, minZ, maxX, maxY, maxZ) {
        for (let i = 0; i < carts.length; i++) {
            const c = carts[i];
            if (
                c.x + CART_HALF_W > minX && c.x - CART_HALF_W < maxX &&
                c.y + CART_HEIGHT > minY && c.y < maxY &&
                c.z + CART_HALF_W > minZ && c.z - CART_HALF_W < maxZ
            ) {
                return true;
            }
        }
        return false;
    }

    function findContainerCartInBox(minX, minY, minZ, maxX, maxY, maxZ) {
        for (let i = 0; i < carts.length; i++) {
            const c = carts[i];
            if (c.cartType !== "chest" && c.cartType !== "hopper") continue;
            if (
                c.x + CART_HALF_W > minX && c.x - CART_HALF_W < maxX &&
                c.y + CART_HEIGHT + 0.25 > minY && c.y < maxY &&
                c.z + CART_HALF_W > minZ && c.z - CART_HALF_W < maxZ
            ) {
                return c;
            }
        }
        return null;
    }

    function getContainerComparatorSignalInBox(minX, minY, minZ, maxX, maxY, maxZ) {
        const cart = findContainerCartInBox(minX, minY, minZ, maxX, maxY, maxZ);
        return cart ? computeCartAnalogSignal(cart) : 0;
    }

    function exportState() {
        const out = [];
        for (let i = 0; i < carts.length; i++) {
            const c = carts[i];
            const rec = {
                CartType: c.cartType,
                Pos: [c.x, c.y, c.z],
                Motion: [c.vx, c.vy, c.vz],
                Yaw: c.yaw,
                PlayerRiding: ridingCart === c,
                PassengerUuid: c.passengerMob ? c.passengerMob.uuid : null
            };
            if (c.cartType === "hopper") {
                rec.Enabled = !!c.hopperEnabled;
            }
            if (Array.isArray(c.slots)) {
                const compact = [];
                for (let s = 0; s < c.slots.length; s++) {
                    const item = c.slots[s];
                    if (item && item.key && item.count > 0) {
                        const slotRec = { Slot: s, key: item.key, count: item.count };
                        if (Number.isInteger(item.durability) && item.durability >= 0) slotRec.durability = item.durability;
                        const ench = cloneEnchantments(item.enchantments);
                        if (ench) slotRec.enchantments = ench;
                        if (typeof item.customName === "string" && item.customName.length > 0) slotRec.customName = item.customName;
                        if (Number.isInteger(item.repairCost) && item.repairCost > 0) slotRec.repairCost = item.repairCost;
                        compact.push(slotRec);
                    }
                }
                rec.Slots = compact;
            }
            out.push(rec);
        }
        return out;
    }

    function importState(savedList) {
        clear();
        if (!Array.isArray(savedList)) return;
        for (let i = 0; i < savedList.length; i++) {
            const s = savedList[i];
            if (!s || !Array.isArray(s.Pos) || s.Pos.length < 3) continue;
            const cart = spawn(s.Pos[0], s.Pos[1], s.Pos[2], {
                cartType: typeof s.CartType === "string" ? s.CartType : "rideable",
                enabled: typeof s.Enabled === "boolean" ? s.Enabled : true,
                slots: Array.isArray(s.Slots) ? s.Slots : null,
                vx: Array.isArray(s.Motion) ? s.Motion[0] : 0,
                vy: Array.isArray(s.Motion) ? s.Motion[1] : 0,
                vz: Array.isArray(s.Motion) ? s.Motion[2] : 0,
                yaw: Number.isFinite(s.Yaw) ? s.Yaw : 0,
                passengerUuid: typeof s.PassengerUuid === "string" ? s.PassengerUuid : null
            });
            if (cart && cart.cartType === "rideable" && s.PlayerRiding === true) {
                mountPlayer(cart, { silent: true });
            }
        }
    }

    function clear() {
        ridingCart = null;
        for (let i = carts.length - 1; i >= 0; i--) {
            disposeCart(carts[i]);
        }
        carts.length = 0;
    }

    return {
        get count() { return carts.length; },
        get carts() { return carts; },
        isPlayerRiding: () => ridingCart !== null,
        getRidingCart: () => ridingCart,
        spawn,
        mountPlayer,
        dismountPlayer,
        interactMinecart,
        insertItemIntoCart,
        extractOneFromCart,
        findContainerCartInBox,
        getContainerComparatorSignalInBox,
        syncRidingPlayerPosition,
        raycastMinecart,
        damageMinecart,
        isAnyMinecartInBox,
        collectCollisionBoxes,
        intersectsAABB,
        tick,
        updateRenderInterpolation,
        exportState,
        importState,
        clear
    };
}