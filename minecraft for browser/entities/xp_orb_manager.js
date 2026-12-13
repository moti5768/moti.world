"use strict";
import * as THREE from '../build/three.module.js';
import { getRawBlockId } from '../blockstate.js';

/* ======================================================
   【経験値オーブ管理エンジン】(entities/xp_orb_manager.js)
   - Minecraft Java Edition ExperienceOrb.java / ExperienceOrbRenderer.java 完全準拠
   - textures/entity/experience_orb.png (64x64 / 4x4 スプライト) の11段階サイズ自動切替
   - 黄緑サイン波明滅・8ブロック吸引・2gt回収間隔・水中浮上・6000gtデスポーン・セーブ対応
   ====================================================== */

const ORB_GRAVITY = 0.03;
const ORB_AIR_DRAG = 0.98;
const ORB_GROUND_FRICTION = 0.6 * 0.98;
const ORB_HALF_W = 0.15;
const ORB_HEIGHT = 0.3;
const MAX_XP_ORBS = 128;
const DESPAWN_AGE_TICKS = 6000; // 5分 (20TPS x 300s)
const ATTRACT_RADIUS = 8.0;
const ATTRACT_RADIUS_SQ = ATTRACT_RADIUS * ATTRACT_RADIUS;
const ORB_SPLIT_VALUES = [2477, 1237, 617, 307, 149, 73, 37, 17, 7, 3, 1];

function getOrbIconIndex(value) {
    if (value >= 2477) return 10;
    if (value >= 1237) return 9;
    if (value >= 617) return 8;
    if (value >= 307) return 7;
    if (value >= 149) return 6;
    if (value >= 73) return 5;
    if (value >= 37) return 4;
    if (value >= 17) return 3;
    if (value >= 7) return 2;
    if (value >= 3) return 1;
    return 0;
}

function createFallbackOrbTexture() {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, 64, 64);
    for (let icon = 0; icon < 11; icon++) {
        const col = icon & 3;
        const row = icon >> 2;
        const cx = col * 16 + 8;
        const cy = row * 16 + 8;
        const r = 3 + Math.min(4.5, icon * 0.45);
        const grad = ctx.createRadialGradient(cx, cy, 1, cx, cy, r);
        grad.addColorStop(0, "rgba(255,255,255,1)");
        grad.addColorStop(0.65, "rgba(210,210,210,0.95)");
        grad.addColorStop(1, "rgba(110,110,110,0)");
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.fill();
    }
    const tex = new THREE.CanvasTexture(canvas);
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return tex;
}

function buildOrbIconGeometries() {
    const list = new Array(11);
    for (let icon = 0; icon < 11; icon++) {
        const col = icon & 3;
        const row = icon >> 2;
        const u0 = col * 0.25;
        const u1 = (col + 1) * 0.25;
        const vTop = 1.0 - row * 0.25;
        const vBot = 1.0 - (row + 1) * 0.25;

        const geom = new THREE.PlaneGeometry(0.32, 0.32);
        const uvAttr = geom.attributes.uv;
        for (let k = 0; k < uvAttr.count; k++) {
            const su = uvAttr.getX(k);
            const sv = uvAttr.getY(k);
            uvAttr.setXY(k, u0 + su * (u1 - u0), vBot + sv * (vTop - vBot));
        }
        uvAttr.needsUpdate = true;
        list[icon] = geom;
    }
    return list;
}

export function createXpOrbManager(deps) {
    const {
        scene,
        chunkHeight = 256,
        blockTypes,
        blockConfigFastArray,
        isChunkLoaded,
        getWorldRawLoaded,
        getPlayerPosition,
        getPlayerHeight,
        canPlayerPickup = () => true,
        onPickupXp = null
    } = deps;

    const orbs = [];
    const _orbGeos = buildOrbIconGeometries();
    let _sharedOrbTex = createFallbackOrbTexture();
    const _orbMaterials = new Set();
    let playerPickupCooldown = 0;

    (() => {
        const loader = new THREE.TextureLoader();
        loader.load(
            "textures/entity/experience_orb.png",
            (tex) => {
                tex.magFilter = THREE.NearestFilter;
                tex.minFilter = THREE.NearestFilter;
                tex.generateMipmaps = false;
                tex.wrapS = THREE.ClampToEdgeWrapping;
                tex.wrapT = THREE.ClampToEdgeWrapping;
                tex.needsUpdate = true;
                _sharedOrbTex = tex;
                for (const mat of _orbMaterials) {
                    mat.map = tex;
                    mat.needsUpdate = true;
                }
            }
        );
    })();

    function isSolidBlockAt(bx, by, bz) {
        if (by < 0) return true;
        if (by >= chunkHeight) return false;
        const raw = getWorldRawLoaded(bx, by, bz);
        if (raw <= 0) return false;
        const cfg = blockConfigFastArray[getRawBlockId(raw)];
        return !!(cfg && cfg.collision !== false);
    }

    function isInWaterAt(x, y, z) {
        const by = Math.floor(y) | 0;
        if (by < 0 || by >= chunkHeight) return false;
        const raw = getWorldRawLoaded(Math.floor(x) | 0, by, Math.floor(z) | 0);
        if (raw <= 0) return false;
        return getRawBlockId(raw) === blockTypes.WATER;
    }

    function collidesSolid(cx, botY, cz) {
        const minX = Math.floor(cx - ORB_HALF_W);
        const maxX = Math.floor(cx + ORB_HALF_W);
        const minY = Math.floor(botY);
        const maxY = Math.floor(botY + ORB_HEIGHT - 0.001);
        const minZ = Math.floor(cz - ORB_HALF_W);
        const maxZ = Math.floor(cz + ORB_HALF_W);

        for (let y = minY; y <= maxY; y++) {
            for (let x = minX; x <= maxX; x++) {
                for (let z = minZ; z <= maxZ; z++) {
                    if (isSolidBlockAt(x, y, z)) return true;
                }
            }
        }
        return false;
    }

    function disposeOrb(orb) {
        if (!orb || orb.disposed) return;
        orb.disposed = true;
        if (orb.mesh && orb.mesh.parent) {
            orb.mesh.parent.remove(orb.mesh);
        }
        if (orb.mat) {
            _orbMaterials.delete(orb.mat);
            orb.mat.dispose();
            orb.mat = null;
        }
        orb.mesh = null;
    }

    function removeAtIndex(idx) {
        if (idx < 0 || idx >= orbs.length) return;
        disposeOrb(orbs[idx]);
        orbs.splice(idx, 1);
    }

    function spawnSingleOrb(x, y, z, value, options = null) {
        const val = Math.max(1, value | 0);
        if (orbs.length >= MAX_XP_ORBS) {
            removeAtIndex(0);
        }

        const icon = getOrbIconIndex(val);
        const mat = new THREE.MeshBasicMaterial({
            map: _sharedOrbTex,
            color: 0xaaff22,
            transparent: true,
            opacity: 0.92,
            alphaTest: 0.05,
            depthWrite: false,
            side: THREE.DoubleSide
        });
        _orbMaterials.add(mat);

        const mesh = new THREE.Mesh(_orbGeos[icon], mat);
        mesh.position.set(x, y + 0.16, z);
        scene.add(mesh);

        const vx = (options && Number.isFinite(options.vx)) ? options.vx : ((Math.random() - 0.5) * 0.22);
        const vy = (options && Number.isFinite(options.vy)) ? options.vy : (0.14 + Math.random() * 0.14);
        const vz = (options && Number.isFinite(options.vz)) ? options.vz : ((Math.random() - 0.5) * 0.22);
        const age = (options && Number.isInteger(options.age)) ? Math.max(0, options.age) : 0;

        const orb = {
            value: val,
            icon,
            x, y, z,
            prevX: x, prevY: y, prevZ: z,
            vx, vy, vz,
            onGround: false,
            age,
            colorPhase: Math.random() * Math.PI * 2,
            disposed: false,
            mat,
            mesh
        };
        orbs.push(orb);
        return orb;
    }

    /**
     * 指定経験値量を Java Edition 準拠のオーブ値へ自動分割してスポーンさせる
     */
    function spawn(x, y, z, totalXp) {
        let rem = totalXp | 0;
        if (rem <= 0) return 0;

        let spawnedCount = 0;
        while (rem > 0 && spawnedCount < 32) {
            let chunk = 1;
            for (let i = 0; i < ORB_SPLIT_VALUES.length; i++) {
                if (rem >= ORB_SPLIT_VALUES[i]) {
                    chunk = ORB_SPLIT_VALUES[i];
                    break;
                }
            }
            spawnSingleOrb(x, y, z, chunk);
            rem -= chunk;
            spawnedCount++;
        }
        return spawnedCount;
    }

    function stepOrbPhysics(orb) {
        const inWater = isInWaterAt(orb.x, orb.y + 0.1, orb.z);
        if (inWater) {
            orb.vx *= 0.99;
            orb.vz *= 0.99;
            orb.vy = Math.min(0.06, orb.vy + 0.006);
        } else {
            orb.vy -= ORB_GRAVITY;
        }

        const nextY = orb.y + orb.vy;
        if (!collidesSolid(orb.x, nextY, orb.z)) {
            orb.y = nextY;
            orb.onGround = false;
        } else {
            if (orb.vy < 0) {
                orb.y = Math.floor(orb.y);
                orb.onGround = true;
            }
            orb.vy = 0;
        }

        const nextX = orb.x + orb.vx;
        if (!collidesSolid(nextX, orb.y + 0.005, orb.z)) {
            orb.x = nextX;
        } else {
            orb.vx *= -0.35;
        }

        const nextZ = orb.z + orb.vz;
        if (!collidesSolid(orb.x, orb.y + 0.005, nextZ)) {
            orb.z = nextZ;
        } else {
            orb.vz *= -0.35;
        }

        const dragXZ = orb.onGround ? ORB_GROUND_FRICTION : ORB_AIR_DRAG;
        orb.vx *= dragXZ;
        orb.vz *= dragXZ;
        orb.vy *= ORB_AIR_DRAG;

        if (orb.onGround && orb.vy < 0) orb.vy *= -0.5;
        if (Math.abs(orb.vx) < 0.001) orb.vx = 0;
        if (Math.abs(orb.vz) < 0.001) orb.vz = 0;
    }

    function tick() {
        if (playerPickupCooldown > 0) playerPickupCooldown--;
        const playerPos = getPlayerPosition ? getPlayerPosition() : null;
        const pHeight = getPlayerHeight ? getPlayerHeight() : 1.8;
        const canPickup = !!(playerPos && canPlayerPickup());

        for (let i = orbs.length - 1; i >= 0; i--) {
            const orb = orbs[i];
            orb.prevX = orb.x;
            orb.prevY = orb.y;
            orb.prevZ = orb.z;

            const cx = Math.floor(orb.x) >> 4;
            const cz = Math.floor(orb.z) >> 4;
            if (!isChunkLoaded(cx, cz)) {
                if (orb.mesh) orb.mesh.visible = false;
                continue;
            }
            if (orb.mesh) orb.mesh.visible = true;

            orb.age++;
            if (orb.age >= DESPAWN_AGE_TICKS || orb.y < -32) {
                removeAtIndex(i);
                continue;
            }

            if (canPickup) {
                const targetY = playerPos.y + pHeight * 0.5;
                const dx = playerPos.x - orb.x;
                const dy = targetY - (orb.y + 0.15);
                const dz = playerPos.z - orb.z;
                const distSq = dx * dx + dy * dy + dz * dz;

                // Java Edition 準拠: 8ブロック以内で距離の2乗に応じた強力な吸い寄せ
                if (distSq < ATTRACT_RADIUS_SQ && distSq > 0.0001) {
                    const dist = Math.sqrt(distSq);
                    const factor = 1.0 - dist / ATTRACT_RADIUS;
                    const pull = factor * factor * 0.1;
                    orb.vx += (dx / dist) * pull;
                    orb.vy += (dy / dist) * pull;
                    orb.vz += (dz / dist) * pull;
                }

                // プレイヤー接触で回収 (2gt クールダウンで連続吸収感を再現)
                if (
                    orb.age >= 4 &&
                    playerPickupCooldown === 0 &&
                    Math.abs(dx) <= 0.85 &&
                    Math.abs(dz) <= 0.85 &&
                    orb.y >= playerPos.y - 0.4 &&
                    orb.y <= playerPos.y + pHeight + 0.4
                ) {
                    const accepted = (typeof onPickupXp === "function") ? onPickupXp(orb.value) : true;
                    if (accepted) {
                        playerPickupCooldown = 2;
                        removeAtIndex(i);
                        continue;
                    }
                }
            }

            stepOrbPhysics(orb);
        }
    }

    function updateRenderInterpolation(alpha, camera = null) {
        if (orbs.length === 0) return;
        const t = alpha < 0 ? 0 : (alpha > 1 ? 1 : alpha);
        const camQuat = (camera && camera.quaternion) ? camera.quaternion : null;

        for (let i = 0; i < orbs.length; i++) {
            const orb = orbs[i];
            if (!orb.mesh || !orb.mesh.visible) continue;

            const rx = orb.prevX + (orb.x - orb.prevX) * t;
            const ry = orb.prevY + (orb.y - orb.prevY) * t;
            const rz = orb.prevZ + (orb.z - orb.prevZ) * t;
            orb.mesh.position.set(rx, ry + 0.16, rz);
            if (camQuat) orb.mesh.quaternion.copy(camQuat);

            // Java Edition ExperienceOrbRenderer.java 準拠の黄緑サイン波明滅
            const f = (orb.age + t + orb.colorPhase) * 0.5;
            const r = (Math.sin(f) + 1.0) * 0.5;
            const b = (Math.sin(f + 4.1887903) + 1.0) * 0.1;
            orb.mat.color.setRGB(r, 1.0, b);
        }
    }

    function exportState() {
        const out = [];
        for (let i = 0; i < orbs.length; i++) {
            const o = orbs[i];
            out.push({
                Value: o.value,
                Pos: [o.x, o.y, o.z],
                Motion: [o.vx, o.vy, o.vz],
                Age: o.age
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
            spawnSingleOrb(s.Pos[0], s.Pos[1], s.Pos[2], Number.isInteger(s.Value) ? s.Value : 1, {
                vx: Array.isArray(s.Motion) ? s.Motion[0] : 0,
                vy: Array.isArray(s.Motion) ? s.Motion[1] : 0,
                vz: Array.isArray(s.Motion) ? s.Motion[2] : 0,
                age: Number.isInteger(s.Age) ? s.Age : 0
            });
        }
    }

    function clear() {
        for (let i = orbs.length - 1; i >= 0; i--) {
            disposeOrb(orbs[i]);
        }
        orbs.length = 0;
        playerPickupCooldown = 0;
    }

    return {
        get count() { return orbs.length; },
        spawn,
        tick,
        updateRenderInterpolation,
        exportState,
        importState,
        clear
    };
}