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
        onDropMinecart,
        onDismount = null,
        onMessage = null
    } = deps;

    const carts = [];
    let ridingCart = null;
    let nextCartId = 1;

    const _cartGeo = buildMinecartGeometry();
    let _sharedCartTex = createFallbackMinecartTexture();
    const _cartMaterials = new Set();

    (() => {
        const loader = new THREE.TextureLoader();
        const paths = ["textures/entity/minecart.png", "textures/blocks/iron_block.png"];
        const tryLoad = (idx) => {
            if (idx >= paths.length) return;
            loader.load(
                paths[idx],
                (tex) => {
                    tex.magFilter = THREE.NearestFilter;
                    tex.minFilter = THREE.NearestFilter;
                    tex.generateMipmaps = false;
                    tex.needsUpdate = true;
                    _sharedCartTex = tex;
                    for (const mat of _cartMaterials) {
                        mat.map = tex;
                        mat.needsUpdate = true;
                    }
                },
                undefined,
                () => tryLoad(idx + 1)
            );
        };
        tryLoad(0);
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

    function createCartVisual() {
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
        scene.add(group);
        return group;
    }

    function disposeCart(cart) {
        if (!cart) return;
        if (ridingCart === cart) ridingCart = null;
        if (cart.passengerMob) dismountMob(cart, false);
        if (cart.mesh) {
            if (cart.mesh.parent) cart.mesh.parent.remove(cart.mesh);
            const mat = cart.mesh.userData && cart.mesh.userData.material;
            if (mat) {
                _cartMaterials.delete(mat);
                mat.dispose();
            }
            cart.mesh = null;
        }
    }

    function removeAtIndex(idx) {
        if (idx < 0 || idx >= carts.length) return;
        disposeCart(carts[idx]);
        carts.splice(idx, 1);
    }

    function spawn(x, y, z, options = null) {
        if (carts.length >= MAX_MINECARTS) {
            removeAtIndex(0);
        }
        const yaw = (options && Number.isFinite(options.yaw)) ? options.yaw : 0;
        const cart = {
            id: nextCartId++,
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
            passengerMob: null,
            pendingPassengerUuid: (options && typeof options.passengerUuid === "string") ? options.passengerUuid : null,
            mesh: createCartVisual()
        };
        cart.mesh.position.set(x, y, z);
        cart.mesh.rotation.set(0, yaw, 0);
        carts.push(cart);
        return cart;
    }

    function mountPlayer(cart) {
        if (!cart) return false;
        if (cart.passengerMob) {
            if (typeof onMessage === "function") {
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
        if (typeof onMessage === "function") {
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
            const offsets = [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 0, 0]];
            let placed = false;
            for (let i = 0; i < offsets.length; i++) {
                const tx = bx + offsets[i][0];
                const ty = by + offsets[i][1];
                const tz = bz + offsets[i][2];
                if (!isSolidAt(tx, ty, tz) && !isSolidAt(tx, ty + 1, tz)) {
                    player.position.set(tx + 0.5, ty + 0.05, tz + 0.5);
                    placed = true;
                    break;
                }
            }
            if (!placed) {
                player.position.set(cart.x, cart.y + 1.0, cart.z);
            }
            player.prevPosition.copy(player.position);
            player.velocity.set(0, 0, 0);
        }
        if (typeof onDismount === "function") onDismount();
        return true;
    }

    function mountMob(cart, mob) {
        if (!cart || !mob || !entityManager) return false;
        if (ridingCart === cart || cart.passengerMob || mob.ridingMinecart || mob.deathTime > 0) return false;
        cart.passengerMob = mob;
        cart.pendingPassengerUuid = null;
        mob.ridingMinecart = true;
        mob.persistent = true;
        mob.path = null;
        entityManager.syncMountedEntity(mob, cart.x, cart.y + 0.125, cart.z, cart.yaw);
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
            removeAtIndex(idx);
            if (typeof onDropMinecart === "function") onDropMinecart(cx, cy, cz);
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
        if (isActivatorRail && railPowered) {
            if (ridingCart === cart) dismountPlayer();
            if (cart.passengerMob) dismountMob(cart, true);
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

        // 10. 摩擦減衰（Java Edition 準拠: プレイヤーまたはモブ乗車中 0.997 / 空車 0.96）
        const hasPassenger = (ridingCart === cart || cart.passengerMob !== null);
        const drag = hasPassenger ? 0.997 : 0.96;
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
            if (cart.damage > 0) cart.damage = Math.max(0, cart.damage - 1);

            if (cart.y < -32) {
                removeAtIndex(i);
                continue;
            }

            // 降りているプレイヤーがトロッコに体当たりすると押し出せる
            if (player && ridingCart !== cart) {
                const dx = cart.x - player.position.x;
                const dz = cart.z - player.position.z;
                const dy = Math.abs(cart.y - player.position.y);
                const distSq = dx * dx + dz * dz;
                if (dy < 1.0 && distSq < 0.72 && distSq > 1e-4) {
                    const invD = 1.0 / Math.sqrt(distSq);
                    cart.vx += dx * invD * 0.06;
                    cart.vz += dz * invD * 0.06;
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

            // 乗車中モブの位置をトロッコへ同期 / 空車なら接触したモブを自動乗車
            if (cart.passengerMob && entityManager) {
                entityManager.syncMountedEntity(cart.passengerMob, cart.x, cart.y + 0.125, cart.z, cart.yaw);
            } else if (ridingCart !== cart && entityManager) {
                let pickedMob = null;
                entityManager.forEachEntityInBox(
                    cart.x - 0.62, cart.y - 0.1, cart.z - 0.62,
                    cart.x + 0.62, cart.y + 0.85, cart.z + 0.62,
                    (ent) => {
                        if (!pickedMob && !ent.ridingMinecart && (ent.mountCooldown | 0) <= 0 && ent.deathTime === 0) {
                            pickedMob = ent;
                        }
                    }
                );
                if (pickedMob) {
                    mountMob(cart, pickedMob);
                }
            }

            // 周囲ライトをマテリアルへ反映
            const mat = cart.mesh && cart.mesh.userData && cart.mesh.userData.material;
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
                if (cart.hurtTime > 0) {
                    mat.color.setRGB(Math.min(1.0, lr + 0.35), lg * 0.5, lb * 0.5);
                } else {
                    mat.color.setRGB(lr, lg, lb);
                }
            }
        }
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

    function exportState() {
        const out = [];
        for (let i = 0; i < carts.length; i++) {
            const c = carts[i];
            out.push({
                Pos: [c.x, c.y, c.z],
                Motion: [c.vx, c.vy, c.vz],
                Yaw: c.yaw,
                PassengerUuid: c.passengerMob ? c.passengerMob.uuid : null
            });
        }
        return out;
    }

    function importState(savedList) {
        clear();
        if (!Array.isArray(savedList)) return;
        for (let i = 0; i < savedList.length; i++) {
            const s = savedList[i];
            if (!s || !Array.isArray(s.Pos) || s.Pos.length < 3) continue;
            spawn(s.Pos[0], s.Pos[1], s.Pos[2], {
                vx: Array.isArray(s.Motion) ? s.Motion[0] : 0,
                vy: Array.isArray(s.Motion) ? s.Motion[1] : 0,
                vz: Array.isArray(s.Motion) ? s.Motion[2] : 0,
                yaw: Number.isFinite(s.Yaw) ? s.Yaw : 0,
                passengerUuid: typeof s.PassengerUuid === "string" ? s.PassengerUuid : null
            });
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
        syncRidingPlayerPosition,
        raycastMinecart,
        damageMinecart,
        isAnyMinecartInBox,
        tick,
        updateRenderInterpolation,
        exportState,
        importState,
        clear
    };
}