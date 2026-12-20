"use strict";
import * as THREE from '../build/three.module.js';
import { getRawBlockId } from '../blockstate.js';

/* ======================================================
   【最新仕様 オール付き2人乗りボート管理エンジン】(entities/boat_manager.js)
   - Minecraft Java Edition Boat.java (1.9+ / 最新オール付き2人乗り) 準拠
   - オーク / シラカバ / マツの3木種・左右パドル漕ぎアニメーション
   - 水上浮力・氷上超高速スライド(摩擦0.989)・陸上移動・衝突非破壊
   - プレイヤー＋モブ(最大2体)乗船・スニーク降船・蓄積ダメージ破壊で本体ドロップ
   ====================================================== */

const MAX_BOATS = 64;
const BOAT_HALF_W = 0.6875; // 幅 1.375m
const BOAT_HEIGHT = 0.5625; // 高さ 0.5625m
const GRAVITY = 0.04;
const PADDLE_STEP = Math.PI / 8;

const WOOD_PALETTES = Object.freeze({
    oak: { hull: 0x9c7b48, trim: 0x7c5d32, inner: 0x86673b, paddle: 0xb08d57 },
    birch: { hull: 0xd3c48e, trim: 0xb4a472, inner: 0xc2b27c, paddle: 0xdfd3a3 },
    spruce: { hull: 0x6b4b2a, trim: 0x52381e, inner: 0x5d4023, paddle: 0x7b5835 }
});

const BOAT_PX = 1.0 / 16.0;
let _sharedBoatGeos = null;

function getSharedBoatGeos() {
    if (_sharedBoatGeos) return _sharedBoatGeos;
    _sharedBoatGeos = {
        bottom: new THREE.BoxGeometry(18 * BOAT_PX, 2 * BOAT_PX, 26 * BOAT_PX),
        side: new THREE.BoxGeometry(2 * BOAT_PX, 6 * BOAT_PX, 28 * BOAT_PX),
        end: new THREE.BoxGeometry(18 * BOAT_PX, 6 * BOAT_PX, 2 * BOAT_PX),
        bench: new THREE.BoxGeometry(16 * BOAT_PX, 1.5 * BOAT_PX, 3 * BOAT_PX),
        oarShaft: new THREE.BoxGeometry(14 * BOAT_PX, 1.5 * BOAT_PX, 1.5 * BOAT_PX),
        oarBlade: new THREE.BoxGeometry(7 * BOAT_PX, 1.0 * BOAT_PX, 3.8 * BOAT_PX)
    };
    return _sharedBoatGeos;
}

function createBoatMesh(woodType = "oak") {
    const pal = WOOD_PALETTES[woodType] || WOOD_PALETTES.oak;
    const geos = getSharedBoatGeos();
    const root = new THREE.Group();

    const hullMat = new THREE.MeshBasicMaterial({ color: pal.hull });
    const trimMat = new THREE.MeshBasicMaterial({ color: pal.trim });
    const innerMat = new THREE.MeshBasicMaterial({ color: pal.inner });
    const paddleMat = new THREE.MeshBasicMaterial({ color: pal.paddle });
    const mats = [hullMat, trimMat, innerMat, paddleMat];
    for (let i = 0; i < mats.length; i++) {
        mats[i].userData.baseColor = mats[i].color.clone();
    }

    const addPart = (parent, geom, x, y, z, mat) => {
        const m = new THREE.Mesh(geom, mat);
        m.position.set(x * BOAT_PX, y * BOAT_PX, z * BOAT_PX);
        parent.add(m);
        return m;
    };

    // 船底・左右舷・船首・船尾 (長さ28px x 幅20px x 高さ9px, +Zが前)
    addPart(root, geos.bottom, 0, 1.5, 0, innerMat);        // 底板
    addPart(root, geos.side, -9, 5.5, 0, hullMat);          // 左舷
    addPart(root, geos.side, 9, 5.5, 0, hullMat);           // 右舷
    addPart(root, geos.end, 0, 5.5, 13, trimMat);           // 船首 (+Z)
    addPart(root, geos.end, 0, 5.5, -13, trimMat);          // 船尾 (-Z)
    addPart(root, geos.bench, 0, 4.5, 3, trimMat);          // 前ベンチ
    addPart(root, geos.bench, 0, 4.5, -5, trimMat);         // 後ベンチ

    // 左オール
    const paddleL = new THREE.Group();
    paddleL.position.set(-9.5 * BOAT_PX, 8.5 * BOAT_PX, 2 * BOAT_PX);
    addPart(paddleL, geos.oarShaft, -6, 0, 0, paddleMat);
    addPart(paddleL, geos.oarBlade, -14, 0, 0, trimMat);
    root.add(paddleL);

    // 右オール
    const paddleR = new THREE.Group();
    paddleR.position.set(9.5 * BOAT_PX, 8.5 * BOAT_PX, 2 * BOAT_PX);
    addPart(paddleR, geos.oarShaft, 6, 0, 0, paddleMat);
    addPart(paddleR, geos.oarBlade, 14, 0, 0, trimMat);
    root.add(paddleR);

    root.userData.paddleL = paddleL;
    root.userData.paddleR = paddleR;
    root.userData.materials = mats;
    return root;
}

function disposeBoatMesh(mesh) {
    if (!mesh) return;
    if (mesh.parent) mesh.parent.remove(mesh);
    const mats = mesh.userData.materials || [];
    for (let i = 0; i < mats.length; i++) mats[i].dispose();
}

export function createBoatManager(deps) {
    const {
        scene,
        chunkHeight = 256,
        blockTypes,
        blockConfigFastArray,
        isChunkLoaded,
        getWorldRawLoaded,
        getWorldLightCell,
        lightLevelFactors,
        sharedSkyUniform,
        getPlayer,
        getKeys,
        getSneakActive,
        getGameMode,
        survivalMode = 0,
        entityManager = null,
        onDropBoat = null,
        onDismount = null,
        spawnEffectParticle = null
    } = deps;

    const boats = [];
    let nextBoatId = 1;
    let ridingBoat = null;

    function isSolidAt(bx, by, bz) {
        if (by < 0) return true;
        if (by >= chunkHeight) return false;
        const raw = getWorldRawLoaded(bx, by, bz);
        if (raw <= 0) return false;
        const id = getRawBlockId(raw);
        const cfg = blockConfigFastArray[id];
        return !!(cfg && cfg.collision !== false);
    }

    function isWaterAt(bx, by, bz) {
        if (by < 0 || by >= chunkHeight) return false;
        const raw = getWorldRawLoaded(bx, by, bz);
        if (raw <= 0) return false;
        return getRawBlockId(raw) === blockTypes.WATER;
    }

    function collidesSolid(cx, feetY, cz) {
        const minX = Math.floor(cx - BOAT_HALF_W);
        const maxX = Math.floor(cx + BOAT_HALF_W);
        const minY = Math.floor(feetY + 0.05);
        const maxY = Math.floor(feetY + BOAT_HEIGHT - 0.05);
        const minZ = Math.floor(cz - BOAT_HALF_W);
        const maxZ = Math.floor(cz + BOAT_HALF_W);

        for (let y = minY; y <= maxY; y++) {
            for (let x = minX; x <= maxX; x++) {
                for (let z = minZ; z <= maxZ; z++) {
                    if (isSolidAt(x, y, z)) return true;
                }
            }
        }
        return false;
    }

    function getGroundFriction(boat) {
        const fy = Math.floor(boat.y - 0.08);
        if (fy < 0 || fy >= chunkHeight) return 0.45;
        const raw = getWorldRawLoaded(Math.floor(boat.x), fy, Math.floor(boat.z));
        if (raw <= 0) return 0.45;
        const id = getRawBlockId(raw);
        if (blockTypes.ICE && id === blockTypes.ICE) return 0.989; // Java版 氷ボートスライダー
        const cfg = blockConfigFastArray[id];
        return (cfg && typeof cfg.slipperiness === "number") ? Math.min(0.989, cfg.slipperiness) : 0.45;
    }

    function spawn(x, y, z, options = null) {
        if (boats.length >= MAX_BOATS) {
            removeAtIndex(0);
        }
        const woodType = (options && WOOD_PALETTES[options.woodType]) ? options.woodType : "oak";
        const yaw = (options && Number.isFinite(options.yaw)) ? options.yaw : 0;
        const mesh = createBoatMesh(woodType);
        mesh.position.set(x, y, z);
        mesh.rotation.y = yaw;
        scene.add(mesh);

        const boat = {
            id: nextBoatId++,
            woodType,
            x, y, z,
            prevX: x, prevY: y, prevZ: z,
            vx: (options && Number.isFinite(options.vx)) ? options.vx : 0,
            vy: (options && Number.isFinite(options.vy)) ? options.vy : 0,
            vz: (options && Number.isFinite(options.vz)) ? options.vz : 0,
            yaw,
            prevYaw: yaw,
            yawVel: 0,
            paddleLeft: 0,
            prevPaddleLeft: 0,
            paddleRight: 0,
            prevPaddleRight: 0,
            onGround: false,
            inWater: false,
            damage: 0,
            hurtTime: 0,
            passengerUuids: [], // モブUUID (プレイヤー含め最大2席)
            lastLightCell: -2,
            lastSkyQ: -1,
            mesh
        };
        boats.push(boat);
        return boat;
    }

    function releaseMobPassengers(boat) {
        if (!boat || !entityManager || boat.passengerUuids.length === 0) return;
        for (let i = 0; i < boat.passengerUuids.length; i++) {
            const mob = entityManager.getByUuid(boat.passengerUuids[i]);
            if (mob) {
                mob.ridingMinecart = false;
                mob.mountCooldown = 40;
            }
        }
        boat.passengerUuids.length = 0;
    }

    function removeAtIndex(idx) {
        if (idx < 0 || idx >= boats.length) return;
        const boat = boats[idx];
        if (ridingBoat === boat) dismountPlayer();
        releaseMobPassengers(boat);
        disposeBoatMesh(boat.mesh);
        boats.splice(idx, 1);
    }

    function dismountPlayer() {
        if (!ridingBoat) return;
        const boat = ridingBoat;
        ridingBoat = null;
        const player = getPlayer();
        if (player) {
            player.position.set(boat.x, boat.y + 0.65, boat.z);
            player.prevPosition.copy(player.position);
            player.velocity.set(0, 0.12, 0);
        }
        if (typeof onDismount === "function") onDismount();
    }

    function interactBoat(boat) {
        if (!boat) return false;
        if (ridingBoat === boat) {
            dismountPlayer();
            return true;
        }
        if (boat.passengerUuids.length >= 2) return false;
        if (ridingBoat) dismountPlayer();
        ridingBoat = boat;
        syncRidingPlayerPosition(getPlayer());
        return true;
    }

    function damageBoat(boat, amount = 20) {
        if (!boat) return false;
        const isCreative = (getGameMode() !== survivalMode);
        boat.damage += isCreative ? 100 : amount;
        boat.hurtTime = 10;
        if (boat.damage >= 40) {
            const idx = boats.indexOf(boat);
            const bx = Math.floor(boat.x), by = Math.floor(boat.y + 0.2), bz = Math.floor(boat.z);
            const woodType = boat.woodType;
            removeAtIndex(idx);
            if (!isCreative && typeof onDropBoat === "function") {
                onDropBoat(bx, by, bz, woodType);
            }
            return true;
        }
        return false;
    }

    function raycastBoat(origin, dir, maxDistance) {
        const ox = origin.x, oy = origin.y, oz = origin.z;
        const dx = dir.x, dy = dir.y, dz = dir.z;
        const EPS = 1e-8;
        let bestT = maxDistance;
        let bestBoat = null;

        for (let i = 0; i < boats.length; i++) {
            const b = boats[i];
            if (!b.mesh.visible) continue;
            const minX = b.x - BOAT_HALF_W, maxX = b.x + BOAT_HALF_W;
            const minY = b.y, maxY = b.y + BOAT_HEIGHT + 0.1;
            const minZ = b.z - BOAT_HALF_W, maxZ = b.z + BOAT_HALF_W;

            let tMin = 0.0, tMax = bestT;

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
                bestBoat = b;
            }
        }
        return bestBoat ? { boat: bestBoat, distance: bestT } : null;
    }

    function syncRidingPlayerPosition(player) {
        if (!ridingBoat || !player) return;
        const offset = (ridingBoat.passengerUuids.length > 0) ? 0.25 : 0.0;
        player.position.set(
            ridingBoat.x + Math.sin(ridingBoat.yaw) * offset,
            ridingBoat.y + 0.22,
            ridingBoat.z + Math.cos(ridingBoat.yaw) * offset
        );
        player.velocity.set(ridingBoat.vx, ridingBoat.vy, ridingBoat.vz);
        player.onGround = true;
    }

    function stepBoat(boat) {
        boat.prevX = boat.x;
        boat.prevY = boat.y;
        boat.prevZ = boat.z;
        boat.prevYaw = boat.yaw;
        boat.prevPaddleLeft = boat.paddleLeft;
        boat.prevPaddleRight = boat.paddleRight;

        if (boat.hurtTime > 0) boat.hurtTime--;
        if (boat.damage > 0) boat.damage = Math.max(0, boat.damage - 1);

        // 水面・水中判定
        const bx = Math.floor(boat.x);
        const by = Math.floor(boat.y);
        const bz = Math.floor(boat.z);
        const waterHere = isWaterAt(bx, by, bz);
        const waterAbove = isWaterAt(bx, by + 1, bz);
        const waterBelow = isWaterAt(bx, by - 1, bz);
        boat.inWater = waterHere || waterAbove;

        // 操縦入力 (プレイヤー乗車時)
        let rowL = false;
        let rowR = false;
        if (ridingBoat === boat) {
            if (getSneakActive()) {
                dismountPlayer();
            } else {
                const keys = getKeys();
                const fwd = !!(keys["w"] || keys["arrowup"]);
                const back = !!(keys["s"] || keys["arrowdown"]);
                const left = !!(keys["a"] || keys["arrowleft"]);
                const right = !!(keys["d"] || keys["arrowright"]);

                let accel = 0;
                if (left) { boat.yawVel += 0.0175; rowR = true; }
                if (right) { boat.yawVel -= 0.0175; rowL = true; }
                if (right !== left && !fwd && !back) accel += 0.005;
                if (fwd) { accel += 0.04; rowL = true; rowR = true; }
                if (back) { accel -= 0.005; rowL = true; rowR = true; }

                boat.yaw += boat.yawVel;
                boat.vx += Math.sin(boat.yaw) * accel;
                boat.vz += Math.cos(boat.yaw) * accel;
            }
        } else {
            boat.yaw += boat.yawVel;
        }

        if (rowL) boat.paddleLeft += PADDLE_STEP;
        if (rowR) boat.paddleRight += PADDLE_STEP;

        // 浮力＆重力
        let friction = 0.9;
        if (boat.inWater) {
            const targetY = waterAbove ? (by + 1.0) : (by + 0.62);
            const diffY = targetY - boat.y;
            boat.vy = (boat.vy + Math.max(-0.04, Math.min(0.08, diffY * 0.25))) * 0.72;
            friction = 0.90;
            boat.onGround = false;
        } else if (boat.onGround) {
            friction = getGroundFriction(boat);
            boat.vy = Math.max(0, boat.vy);
        } else if (waterBelow && (boat.y - by) < 0.15) {
            boat.vy = 0;
            friction = 0.90;
        } else {
            boat.vy -= GRAVITY;
            friction = 0.90;
        }

        // X/Z/Y 軸別衝突移動
        const nextY = boat.y + boat.vy;
        if (!collidesSolid(boat.x, nextY, boat.z)) {
            boat.y = nextY;
            boat.onGround = false;
        } else {
            if (boat.vy < 0) boat.onGround = true;
            boat.vy = 0;
        }

        const nextX = boat.x + boat.vx;
        if (!collidesSolid(nextX, boat.y, boat.z)) {
            boat.x = nextX;
        } else {
            boat.vx = 0;
        }

        const nextZ = boat.z + boat.vz;
        if (!collidesSolid(boat.x, boat.y, nextZ)) {
            boat.z = nextZ;
        } else {
            boat.vz = 0;
        }

        boat.vx *= friction;
        boat.vz *= friction;
        boat.yawVel *= friction;
        if (Math.abs(boat.vx) < 0.0008) boat.vx = 0;
        if (Math.abs(boat.vz) < 0.0008) boat.vz = 0;
        if (Math.abs(boat.yawVel) < 0.0005) boat.yawVel = 0;

        // 水しぶき演出
        const spd = Math.hypot(boat.vx, boat.vz);
        if (boat.inWater && spd > 0.12 && typeof spawnEffectParticle === "function" && Math.random() < 0.45) {
            spawnEffectParticle(
                "splash",
                boat.x - Math.sin(boat.yaw) * 0.7 + (Math.random() - 0.5) * 0.6,
                boat.y + 0.12,
                boat.z - Math.cos(boat.yaw) * 0.7 + (Math.random() - 0.5) * 0.6,
                0, 0.06, 0, 0.85
            );
        }

        // 乗船中モブ同期 ＆ 近傍モブの自動乗船（最大2席）
        if (entityManager) {
            for (let p = boat.passengerUuids.length - 1; p >= 0; p--) {
                const mob = entityManager.getByUuid(boat.passengerUuids[p]);
                if (!mob || mob.deathTime > 0 || !mob.chunkActive) {
                    if (mob) mob.ridingMinecart = false;
                    boat.passengerUuids.splice(p, 1);
                }
            }
            const usedSeats = (ridingBoat === boat ? 1 : 0) + boat.passengerUuids.length;
            if (usedSeats < 2) {
                entityManager.forEachEntityInBox(
                    boat.x - 0.75, boat.y, boat.z - 0.75,
                    boat.x + 0.75, boat.y + 0.8, boat.z + 0.75,
                    (mob) => {
                        if (((ridingBoat === boat ? 1 : 0) + boat.passengerUuids.length) >= 2) return;
                        if (mob.ridingMinecart || mob.mountCooldown > 0 || mob.def.width > 1.3) return;
                        mob.ridingMinecart = true;
                        boat.passengerUuids.push(mob.uuid);
                    }
                );
            }
            for (let p = 0; p < boat.passengerUuids.length; p++) {
                const mob = entityManager.getByUuid(boat.passengerUuids[p]);
                if (!mob) continue;
                const seatOff = (ridingBoat === boat || p === 1) ? -0.35 : 0.25;
                entityManager.syncMountedEntity(
                    mob,
                    boat.x + Math.sin(boat.yaw) * seatOff,
                    boat.y + 0.24,
                    boat.z + Math.cos(boat.yaw) * seatOff,
                    boat.yaw,
                    false
                );
            }
        }
    }

    function tick() {
        for (let i = boats.length - 1; i >= 0; i--) {
            const b = boats[i];
            const cx = Math.floor(b.x) >> 4;
            const cz = Math.floor(b.z) >> 4;
            if (!isChunkLoaded(cx, cz)) {
                b.mesh.visible = false;
                continue;
            }
            b.mesh.visible = true;
            stepBoat(b);
            if (b.y < -32) {
                removeAtIndex(i);
            }
        }
    }

    function updateRenderInterpolation(alpha) {
        const t = alpha < 0 ? 0 : (alpha > 1 ? 1 : alpha);
        const skyFactor = sharedSkyUniform ? sharedSkyUniform.value : 1.0;

        for (let i = 0; i < boats.length; i++) {
            const b = boats[i];
            if (!b.mesh.visible) continue;

            const rx = b.prevX + (b.x - b.prevX) * t;
            const ry = b.prevY + (b.y - b.prevY) * t;
            const rz = b.prevZ + (b.z - b.prevZ) * t;
            const rYaw = b.prevYaw + (b.yaw - b.prevYaw) * t;

            b.mesh.position.set(rx, ry, rz);
            b.mesh.rotation.y = rYaw;
            b.mesh.rotation.z = b.hurtTime > 0 ? Math.sin(b.hurtTime * 1.5) * 0.14 : 0;

            // パドル漕ぎアニメーション (Java Edition BoatModel 準拠)
            const pL = b.prevPaddleLeft + (b.paddleLeft - b.prevPaddleLeft) * t;
            const pR = b.prevPaddleRight + (b.paddleRight - b.prevPaddleRight) * t;
            if (b.mesh.userData.paddleL) {
                b.mesh.userData.paddleL.rotation.y = Math.sin(pL) * 0.55;
                b.mesh.userData.paddleL.rotation.z = 0.25 + (Math.cos(pL) * 0.25);
            }
            if (b.mesh.userData.paddleR) {
                b.mesh.userData.paddleR.rotation.y = -Math.sin(pR) * 0.55;
                b.mesh.userData.paddleR.rotation.z = -0.25 - (Math.cos(pR) * 0.25);
            }

            // 環境光適用（Dirty Check で静止・定常時の無駄更新を削減）
            const cell = getWorldLightCell(Math.floor(rx), Math.max(0, Math.min(chunkHeight - 1, Math.floor(ry + 0.5))), Math.floor(rz));
            const skyQ = (skyFactor * 255.0 + 0.5) | 0;
            if (cell !== b.lastLightCell || skyQ !== b.lastSkyQ) {
                b.lastLightCell = cell;
                b.lastSkyQ = skyQ;
                let lit = 0.85;
                if (cell >= 0) {
                    const sky = lightLevelFactors[(cell >> 4) & 15] * skyFactor;
                    const blk = lightLevelFactors[cell & 15];
                    lit = Math.max(0.22, Math.min(1.0, Math.max(sky, blk)));
                }
                const mats = b.mesh.userData.materials;
                if (mats) {
                    for (let m = 0; m < mats.length; m++) {
                        const bc = mats[m].userData.baseColor;
                        mats[m].color.setRGB(bc.r * lit, bc.g * lit, bc.b * lit);
                    }
                }
            }
        }
    }

    function clear() {
        for (let i = boats.length - 1; i >= 0; i--) {
            removeAtIndex(i);
        }
        ridingBoat = null;
    }

    function exportState() {
        return boats.map((b) => ({
            woodType: b.woodType,
            Pos: [b.x, b.y, b.z],
            Motion: [b.vx, b.vy, b.vz],
            yaw: b.yaw
        }));
    }

    function importState(savedList) {
        clear();
        if (!Array.isArray(savedList)) return;
        for (let i = 0; i < savedList.length; i++) {
            const s = savedList[i];
            if (!s || !Array.isArray(s.Pos) || s.Pos.length < 3) continue;
            spawn(s.Pos[0], s.Pos[1], s.Pos[2], {
                woodType: s.woodType || "oak",
                vx: Array.isArray(s.Motion) ? s.Motion[0] : 0,
                vy: Array.isArray(s.Motion) ? s.Motion[1] : 0,
                vz: Array.isArray(s.Motion) ? s.Motion[2] : 0,
                yaw: Number.isFinite(s.yaw) ? s.yaw : 0
            });
        }
    }

    return {
        get boats() { return boats; },
        get count() { return boats.length; },
        spawn,
        interactBoat,
        damageBoat,
        raycastBoat,
        isPlayerRiding: () => !!ridingBoat,
        getRidingBoat: () => ridingBoat,
        dismountPlayer,
        syncRidingPlayerPosition,
        tick,
        updateRenderInterpolation,
        clear,
        exportState,
        importState
    };
}