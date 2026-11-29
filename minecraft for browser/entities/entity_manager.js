"use strict";
import * as THREE from '../build/three.module.js';
import { getRawBlockId, getRawLocalState, getTransformMeta } from '../blockstate.js';
import { getCollisionBoxesReadOnly, applyRotationToCollisionBox } from '../blocks.js';
import { MOB_TYPES, getMobDefinition, createMobMesh, disposeMobMesh } from './mob_registry.js';

/* ======================================================
   【エンティティ・モブ管理エンジン】(entities/entity_manager.js)
   - Minecraft Java Edition LivingEntity / Mob / Entity#move 準拠
   - 解析的軸別スイープ衝突解決 (stepHeight = 0.6・フェンス1.5対応)
   - Java版 20TPS 物理 (重力0.08 / ジャンプ0.42 / 地上摩擦0.546 / 空中抵抗0.91)
   - Java版 limbSwing / limbSwingAmount (0.6662係数) 完全再現アニメーション
   ====================================================== */

// Minecraft Java Edition 20 TPS 物理定数 (LivingEntity.java 準拠)
const JAVA_GRAVITY = 0.08;
const JAVA_AIR_DRAG_Y = 0.98;
const JAVA_BLOCK_FRICTION = 0.6;
const JAVA_AIR_DRAG_XZ = 0.91;
const JAVA_GROUND_DRAG_XZ = JAVA_BLOCK_FRICTION * JAVA_AIR_DRAG_XZ; // 0.546
const JAVA_MOB_AIR_ACCEL = 0.02;         // LivingEntity#flyingSpeed
const JAVA_JUMP_VELOCITY = 0.42;         // LivingEntity#getJumpPower (最高到達高度 1.2522m)
const JAVA_WATER_ACCEL = 0.02;
const JAVA_WATER_DRAG = 0.80;
const JAVA_WATER_GRAVITY = 0.02;
const JAVA_WATER_FLOAT_UP = 0.04;        // LivingEntity#jumpInLiquid
const JAVA_LAVA_DRAG = 0.50;
const JAVA_LAVA_GRAVITY = 0.02;
const JAVA_VELOCITY_EPSILON = 0.003;

const ENTITY_STEP_HEIGHT = 0.6;
const COLL_OVERLAP_EPS = 1e-6;
const COLL_SNAP_EPS = 1e-4;
const MAX_ENTITY_COLL_BOXES = 128;

const ENTITY_HURT_INVULN_TICKS = 10;
const ENTITY_DEATH_TICKS = 20;
const MAX_ENTITIES = 64;

// Java Edition WalkNodeEvaluator / LookControl / BodyRotationControl 定数
const NODE_BLOCKED = 0;
const NODE_WATER = 1;
const NODE_WALKABLE = 2;
const MAX_HEAD_YAW_OFFSET = 75 * (Math.PI / 180);   // BodyRotationControl: ±75°
const MAX_HEAD_PITCH = 40 * (Math.PI / 180);        // Mob#getMaxHeadXRot: ±40°
const HEAD_TURN_SPEED = 10 * (Math.PI / 180);       // Mob#getHeadRotSpeed: 10°/tick
const PLAYER_EYE_HEIGHT = 1.62;

const PATH_CARDINAL_DX = [1, -1, 0, 0];
const PATH_CARDINAL_DZ = [0, 0, 1, -1];

function wrapAngle(a) {
    while (a > Math.PI) a -= Math.PI * 2;
    while (a < -Math.PI) a += Math.PI * 2;
    return a;
}

function rotlerp(current, target, maxStep) {
    let diff = wrapAngle(target - current);
    if (diff > maxStep) diff = maxStep;
    else if (diff < -maxStep) diff = -maxStep;
    return wrapAngle(current + diff);
}

function makeEntityUuid() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
    }
    return `ent_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function createEntityManager(deps) {
    const {
        scene,
        chunkHeight = 256,
        blockTypes = null,
        isChunkLoaded,
        getWorldBlockIdLoaded,
        getWorldRawLoaded = null,
        blockConfigFastArray,
        getWorldLightCell = null,
        getSkyLightFactor = () => 1.0,
        getLightBrightnessAt = () => 1.0,
        getPlayerPosition = () => null,
        isPlayerTargetable = () => false,
        onDamagePlayer = null,
        onMobDrop = null,
        spawnEffectParticle = null
    } = deps;

    const entities = [];
    const _collBoxes = new Float64Array(MAX_ENTITY_COLL_BOXES * 6);
    const _collRotBox = new THREE.Box3();

    const _sharedRayHit = {
        entity: null,
        distance: 0,
        point: { x: 0, y: 0, z: 0 }
    };

    function isSolidBlockAt(bx, by, bz) {
        if (by < 0) return true;
        if (by >= chunkHeight) return false;
        const id = getWorldBlockIdLoaded(bx, by, bz);
        if (id <= 0) return false;
        const cfg = blockConfigFastArray[id];
        return !!(cfg && cfg.collision !== false);
    }

    /**
     * スイープ範囲内の衝突ボックスを実形状（階段・スラブ・フェンス1.5等）込みで収集
     */
    function collectEntityCollisionBoxes(sMinX, sMinY, sMinZ, sMaxX, sMaxY, sMaxZ) {
        const ix0 = Math.floor(sMinX) | 0;
        const ix1 = Math.floor(sMaxX) | 0;
        const iy0 = Math.floor(sMinY - 0.55) | 0;
        const iy1 = Math.floor(sMaxY) | 0;
        const iz0 = Math.floor(sMinZ) | 0;
        const iz1 = Math.floor(sMaxZ) | 0;

        let count = 0;
        let ptr = 0;

        for (let y = iy0; y <= iy1; y = (y + 1) | 0) {
            if (y < 0) {
                if (count >= MAX_ENTITY_COLL_BOXES) return count;
                _collBoxes[ptr] = ix0; _collBoxes[ptr + 1] = y; _collBoxes[ptr + 2] = iz0;
                _collBoxes[ptr + 3] = ix1 + 1; _collBoxes[ptr + 4] = y + 1; _collBoxes[ptr + 5] = iz1 + 1;
                ptr += 6; count++;
                continue;
            }
            if (y >= chunkHeight) continue;

            for (let x = ix0; x <= ix1; x = (x + 1) | 0) {
                for (let z = iz0; z <= iz1; z = (z + 1) | 0) {
                    const raw = getWorldRawLoaded ? getWorldRawLoaded(x, y, z) : getWorldBlockIdLoaded(x, y, z);
                    if (raw <= 0) continue;

                    const id = getWorldRawLoaded ? getRawBlockId(raw) : raw;
                    const cfg = blockConfigFastArray[id];
                    if (!cfg || cfg.collision === false) continue;

                    const gType = cfg.geometryType;
                    if (!getWorldRawLoaded || !gType || gType === "cube" || gType === "leaves") {
                        if (count >= MAX_ENTITY_COLL_BOXES) return count;
                        _collBoxes[ptr] = x;
                        _collBoxes[ptr + 1] = y;
                        _collBoxes[ptr + 2] = z;
                        _collBoxes[ptr + 3] = x + 1;
                        _collBoxes[ptr + 4] = y + 1;
                        _collBoxes[ptr + 5] = z + 1;
                        ptr += 6;
                        count++;
                        continue;
                    }

                    const meta = getRawLocalState(raw);
                    const relBoxes = getCollisionBoxesReadOnly(gType, meta);
                    const tMeta = getTransformMeta(id, meta);

                    for (let j = 0, len = relBoxes.length; j < len; j++) {
                        if (count >= MAX_ENTITY_COLL_BOXES) return count;
                        let src = relBoxes[j];
                        if (tMeta !== 0) {
                            applyRotationToCollisionBox(src, tMeta, _collRotBox);
                            src = _collRotBox;
                        }
                        _collBoxes[ptr] = x + src.min.x;
                        _collBoxes[ptr + 1] = y + src.min.y;
                        _collBoxes[ptr + 2] = z + src.min.z;
                        _collBoxes[ptr + 3] = x + src.max.x;
                        _collBoxes[ptr + 4] = y + src.max.y;
                        _collBoxes[ptr + 5] = z + src.max.z;
                        ptr += 6;
                        count++;
                    }
                }
            }
        }
        return count;
    }

    function clipAxisY(aMinX, aMinY, aMinZ, aMaxX, aMaxY, aMaxZ, dy, boxCount) {
        if (dy === 0 || boxCount === 0) return dy;
        for (let i = 0, ptr = 0; i < boxCount; i++, ptr += 6) {
            if (
                aMaxX <= _collBoxes[ptr] + COLL_OVERLAP_EPS ||
                aMinX >= _collBoxes[ptr + 3] - COLL_OVERLAP_EPS ||
                aMaxZ <= _collBoxes[ptr + 2] + COLL_OVERLAP_EPS ||
                aMinZ >= _collBoxes[ptr + 5] - COLL_OVERLAP_EPS
            ) continue;

            if (dy > 0) {
                const bMinY = _collBoxes[ptr + 1];
                if (bMinY >= aMaxY - COLL_SNAP_EPS) {
                    const diff = bMinY - aMaxY;
                    if (diff < dy) dy = diff > 0 ? diff : 0;
                }
            } else {
                const bMaxY = _collBoxes[ptr + 4];
                if (bMaxY <= aMinY + COLL_SNAP_EPS) {
                    const diff = bMaxY - aMinY;
                    if (diff > dy) dy = diff < 0 ? diff : 0;
                }
            }
        }
        return dy;
    }

    function clipAxisX(aMinX, aMinY, aMinZ, aMaxX, aMaxY, aMaxZ, dx, boxCount) {
        if (dx === 0 || boxCount === 0) return dx;
        for (let i = 0, ptr = 0; i < boxCount; i++, ptr += 6) {
            if (
                aMaxY <= _collBoxes[ptr + 1] + COLL_OVERLAP_EPS ||
                aMinY >= _collBoxes[ptr + 4] - COLL_OVERLAP_EPS ||
                aMaxZ <= _collBoxes[ptr + 2] + COLL_OVERLAP_EPS ||
                aMinZ >= _collBoxes[ptr + 5] - COLL_OVERLAP_EPS
            ) continue;

            if (dx > 0) {
                const bMinX = _collBoxes[ptr];
                if (bMinX >= aMaxX - COLL_SNAP_EPS) {
                    const diff = bMinX - aMaxX;
                    if (diff < dx) dx = diff > 0 ? diff : 0;
                }
            } else {
                const bMaxX = _collBoxes[ptr + 3];
                if (bMaxX <= aMinX + COLL_SNAP_EPS) {
                    const diff = bMaxX - aMinX;
                    if (diff > dx) dx = diff < 0 ? diff : 0;
                }
            }
        }
        return dx;
    }

    function clipAxisZ(aMinX, aMinY, aMinZ, aMaxX, aMaxY, aMaxZ, dz, boxCount) {
        if (dz === 0 || boxCount === 0) return dz;
        for (let i = 0, ptr = 0; i < boxCount; i++, ptr += 6) {
            if (
                aMaxX <= _collBoxes[ptr] + COLL_OVERLAP_EPS ||
                aMinX >= _collBoxes[ptr + 3] - COLL_OVERLAP_EPS ||
                aMaxY <= _collBoxes[ptr + 1] + COLL_OVERLAP_EPS ||
                aMinY >= _collBoxes[ptr + 4] - COLL_OVERLAP_EPS
            ) continue;

            if (dz > 0) {
                const bMinZ = _collBoxes[ptr + 2];
                if (bMinZ >= aMaxZ - COLL_SNAP_EPS) {
                    const diff = bMinZ - aMaxZ;
                    if (diff < dz) dz = diff > 0 ? diff : 0;
                }
            } else {
                const bMaxZ = _collBoxes[ptr + 5];
                if (bMaxZ <= aMinZ + COLL_SNAP_EPS) {
                    const diff = bMaxZ - aMinZ;
                    if (diff > dz) dz = diff < 0 ? diff : 0;
                }
            }
        }
        return dz;
    }

    function createEntityRecord(typeId, x, y, z, saved = null) {
        const def = getMobDefinition(typeId);
        if (!def) return null;

        const mesh = createMobMesh(def);
        mesh.position.set(x, y, z);
        scene.add(mesh);

        const yaw = saved && Number.isFinite(saved.yaw) ? saved.yaw : (Math.random() * Math.PI * 2);
        const ent = {
            uuid: (saved && typeof saved.uuid === "string") ? saved.uuid : makeEntityUuid(),
            type: typeId,
            def,
            x, y, z,
            prevX: x, prevY: y, prevZ: z,
            vx: (saved && Number.isFinite(saved.vx)) ? saved.vx : 0,
            vy: (saved && Number.isFinite(saved.vy)) ? saved.vy : 0,
            vz: (saved && Number.isFinite(saved.vz)) ? saved.vz : 0,
            yaw,
            prevYaw: yaw,
            headYaw: yaw,
            prevHeadYaw: yaw,
            headPitch: 0,
            prevHeadPitch: 0,
            headStableTicks: 0,
            onGround: false,
            horizontalCollision: false,
            inWater: false,
            inLava: false,
            fallDistance: 0,
            jumpCooldown: 0,
            health: (saved && Number.isFinite(saved.health)) ? saved.health : def.maxHealth,
            maxHealth: def.maxHealth,
            hurtTime: 0,
            deathTime: 0,
            prevDeathTime: 0,
            fireTicks: (saved && Number.isFinite(saved.fireTicks)) ? (saved.fireTicks | 0) : 0,
            attackCooldown: 0,
            panicTicks: 0,
            age: (saved && Number.isFinite(saved.age)) ? (saved.age | 0) : 0,
            // Java Edition LivingEntity 歩行アニメーション状態
            limbSwing: 0,
            prevLimbSwing: 0,
            limbSwingAmount: 0,
            prevLimbSwingAmount: 0,
            // Java Edition Goal / Navigation / LookControl 状態
            path: null,
            pathIndex: 0,
            pathStuckTicks: 0,
            pathRepathCooldown: 0,
            pathAllowsWater: false,
            strollCooldown: 20 + ((Math.random() * 60) | 0),
            lookMode: "none",         // "none" | "player" | "random"
            lookTimer: 0,
            lookTargetYaw: yaw,
            lookTargetPitch: 0,
            wantsJump: false,
            customName: (saved && typeof saved.customName === "string") ? saved.customName : "",
            mesh
        };

        entities.push(ent);
        return ent;
    }

    function spawn(typeId, x, y, z, saved = null) {
        if (entities.length >= MAX_ENTITIES) {
            removeAtIndex(0);
        }
        return createEntityRecord(typeId, x, y, z, saved);
    }

    function removeAtIndex(idx) {
        if (idx < 0 || idx >= entities.length) return;
        const ent = entities[idx];
        disposeMobMesh(ent.mesh);
        entities.splice(idx, 1);
    }

    function removeByUuid(uuid) {
        for (let i = entities.length - 1; i >= 0; i--) {
            if (entities[i].uuid === uuid) {
                removeAtIndex(i);
                return true;
            }
        }
        return false;
    }

    function clear() {
        for (let i = entities.length - 1; i >= 0; i--) {
            disposeMobMesh(entities[i].mesh);
        }
        entities.length = 0;
    }

    /**
     * 視線レイと生存モブ AABB の交差判定（Slab法・ゼロGC）
     */
    function raycastEntity(origin, dir, maxDistance) {
        const ox = origin.x, oy = origin.y, oz = origin.z;
        const dx = dir.x, dy = dir.y, dz = dir.z;
        const EPS = 1e-8;
        let bestT = maxDistance;
        let bestEnt = null;

        for (let i = 0; i < entities.length; i++) {
            const ent = entities[i];
            if (!ent.mesh.visible || ent.deathTime > 0) continue;

            const hw = ent.def.width * 0.5 + 0.1;
            const minX = ent.x - hw, maxX = ent.x + hw;
            const minY = ent.y - 0.05, maxY = ent.y + ent.def.height + 0.05;
            const minZ = ent.z - hw, maxZ = ent.z + hw;

            let tMin = 0.0;
            let tMax = bestT;

            if (Math.abs(dx) > EPS) {
                const invX = 1.0 / dx;
                let t1 = (minX - ox) * invX;
                let t2 = (maxX - ox) * invX;
                if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
                if (t1 > tMin) tMin = t1;
                if (t2 < tMax) tMax = t2;
                if (tMin > tMax) continue;
            } else if (ox < minX || ox > maxX) {
                continue;
            }

            if (Math.abs(dy) > EPS) {
                const invY = 1.0 / dy;
                let t1 = (minY - oy) * invY;
                let t2 = (maxY - oy) * invY;
                if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
                if (t1 > tMin) tMin = t1;
                if (t2 < tMax) tMax = t2;
                if (tMin > tMax) continue;
            } else if (oy < minY || oy > maxY) {
                continue;
            }

            if (Math.abs(dz) > EPS) {
                const invZ = 1.0 / dz;
                let t1 = (minZ - oz) * invZ;
                let t2 = (maxZ - oz) * invZ;
                if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
                if (t1 > tMin) tMin = t1;
                if (t2 < tMax) tMax = t2;
                if (tMin > tMax) continue;
            } else if (oz < minZ || oz > maxZ) {
                continue;
            }

            if (tMin >= 0 && tMin < bestT) {
                bestT = tMin;
                bestEnt = ent;
            }
        }

        if (!bestEnt) return null;
        _sharedRayHit.entity = bestEnt;
        _sharedRayHit.distance = bestT;
        _sharedRayHit.point.x = ox + dx * bestT;
        _sharedRayHit.point.y = oy + dy * bestT;
        _sharedRayHit.point.z = oz + dz * bestT;
        return _sharedRayHit;
    }

    /**
     * Java Edition LivingEntity#hurt 準拠のダメージ・ノックバック・パニック・死亡遷移
     */
    function damageEntity(ent, amount, options = null) {
        if (!ent || ent.deathTime > 0 || amount <= 0) return false;
        const ignoreInvuln = !!(options && options.ignoreInvuln);
        if (!ignoreInvuln && ent.hurtTime > 0) return false;

        ent.health = Math.max(0, ent.health - amount);
        ent.hurtTime = ENTITY_HURT_INVULN_TICKS;

        const kbStrength = (options && Number.isFinite(options.knockback)) ? options.knockback : 0.4;
        if (options && Number.isFinite(options.knockbackX) && Number.isFinite(options.knockbackZ)) {
            const len = Math.hypot(options.knockbackX, options.knockbackZ);
            if (len > 1e-5) {
                ent.vx = ent.vx * 0.5 + (options.knockbackX / len) * kbStrength;
                ent.vz = ent.vz * 0.5 + (options.knockbackZ / len) * kbStrength;
                if (ent.onGround || ent.inWater) {
                    ent.vy = Math.min(0.4, ent.vy * 0.5 + 0.36);
                    ent.onGround = false;
                }
            }
        }

        if (ent.health <= 0) {
            ent.deathTime = 1;
            ent.prevDeathTime = 0;
            ent.fireTicks = 0;
            return true;
        }

        if (ent.def.fleeOnHurt) {
            ent.panicTicks = 60 + ((Math.random() * 40) | 0);
            ent.path = null;
            ent.pathRepathCooldown = 0;
            ent.lookMode = "none";
        }

        return true;
    }

    function spawnDeathDropsAndSmoke(ent) {
        if (typeof spawnEffectParticle === "function") {
            const cy = ent.y + ent.def.height * 0.5;
            for (let i = 0; i < 12; i++) {
                spawnEffectParticle(
                    "smoke",
                    ent.x + (Math.random() - 0.5) * ent.def.width,
                    cy + (Math.random() - 0.5) * ent.def.height * 0.6,
                    ent.z + (Math.random() - 0.5) * ent.def.width,
                    (Math.random() - 0.5) * 0.08,
                    0.04 + Math.random() * 0.06,
                    (Math.random() - 0.5) * 0.08,
                    1.2
                );
            }
        }

        if (typeof onMobDrop === "function" && ent.def.drops && ent.def.drops.length > 0) {
            for (let i = 0; i < ent.def.drops.length; i++) {
                const d = ent.def.drops[i];
                const minC = d.min ?? 1;
                const maxC = d.max ?? minC;
                const count = minC + ((Math.random() * (maxC - minC + 1)) | 0);
                if (count > 0) {
                    onMobDrop(d.key, Math.floor(ent.x), Math.floor(ent.y), Math.floor(ent.z), count);
                }
            }
        }
    }

    /**
       * Java Edition WalkNodeEvaluator 準拠の足場評価
       * @returns {number} NODE_BLOCKED(0) | NODE_WATER(1) | NODE_WALKABLE(2)
       */
    function evaluateNodeType(bx, by, bz, needHeight) {
        if (by <= 0 || by + needHeight >= chunkHeight) return NODE_BLOCKED;
        if (!isChunkLoaded(bx >> 4, bz >> 4)) return NODE_BLOCKED;

        let hasWater = false;
        for (let dy = 0; dy < needHeight; dy++) {
            const id = getWorldBlockIdLoaded(bx, by + dy, bz);
            if (id <= 0) continue;
            if (blockTypes) {
                if (id === blockTypes.LAVA || id === blockTypes.FIRE || id === blockTypes.CACTUS) return NODE_BLOCKED;
                if (id === blockTypes.WATER) { hasWater = true; continue; }
            }
            const cfg = blockConfigFastArray[id];
            if (cfg && cfg.collision !== false) return NODE_BLOCKED;
        }
        if (hasWater) return NODE_WATER;

        const floorId = getWorldBlockIdLoaded(bx, by - 1, bz);
        if (blockTypes) {
            if (floorId === blockTypes.LAVA || floorId === blockTypes.FIRE || floorId === blockTypes.CACTUS) return NODE_BLOCKED;
            if (floorId === blockTypes.WATER) return NODE_WATER;
        }
        if (floorId <= 0) return NODE_BLOCKED;
        const floorCfg = blockConfigFastArray[floorId];
        if (!floorCfg || floorCfg.collision === false) return NODE_BLOCKED;
        if (floorCfg.geometryType === "fence") return NODE_BLOCKED;

        return NODE_WALKABLE;
    }

    /**
     * Java Edition LandRandomPos / WaterAvoidingRandomStrollGoal 準拠:
     * 水・溶岩・炎・サボテン・崖を避けた乾燥地面の目的地を最大10回サンプリング
     */
    function findRandomLandTarget(ent, maxDistXZ = 10, maxDistY = 4) {
        const sx = Math.floor(ent.x);
        const sy = Math.floor(ent.y + 0.5);
        const sz = Math.floor(ent.z);
        const needH = Math.max(1, Math.ceil(ent.def.height));

        for (let attempt = 0; attempt < 10; attempt++) {
            const tx = sx + ((Math.random() * (maxDistXZ * 2 + 1)) | 0) - maxDistXZ;
            const tz = sz + ((Math.random() * (maxDistXZ * 2 + 1)) | 0) - maxDistXZ;
            if (tx === sx && tz === sz) continue;

            // 上下 maxDistY 範囲から最初の乾燥した地面を探す
            for (let dy = maxDistY; dy >= -maxDistY; dy--) {
                const ty = sy + dy;
                if (evaluateNodeType(tx, ty, tz, needH) === NODE_WALKABLE) {
                    return { x: tx, y: ty, z: tz };
                }
            }
        }
        return null;
    }

    /**
     * 水中に入ったモブが最寄りの乾いた岸辺へ這い上がる目的地を探す
     */
    function findDryShoreTarget(ent, radius = 8) {
        const sx = Math.floor(ent.x);
        const sy = Math.floor(ent.y + 0.5);
        const sz = Math.floor(ent.z);
        const needH = Math.max(1, Math.ceil(ent.def.height));
        let best = null;
        let bestDistSq = Infinity;

        for (let dx = -radius; dx <= radius; dx++) {
            for (let dz = -radius; dz <= radius; dz++) {
                const dSq = dx * dx + dz * dz;
                if (dSq === 0 || dSq >= bestDistSq) continue;
                for (let dy = 1; dy >= -1; dy--) {
                    const ty = sy + dy;
                    if (evaluateNodeType(sx + dx, ty, sz + dz, needH) === NODE_WALKABLE) {
                        bestDistSq = dSq;
                        best = { x: sx + dx, y: ty, z: sz + dz };
                        break;
                    }
                }
            }
        }
        return best;
    }

    /**
     * 延焼中のパニックモブが消火用の最寄り水源を探す (Java Edition PanicGoal#lookForWater)
     */
    function findNearbyWaterTarget(ent, radius = 5) {
        if (!blockTypes || !blockTypes.WATER) return null;
        const sx = Math.floor(ent.x);
        const sy = Math.floor(ent.y + 0.5);
        const sz = Math.floor(ent.z);
        let best = null;
        let bestDistSq = Infinity;

        for (let dx = -radius; dx <= radius; dx++) {
            for (let dz = -radius; dz <= radius; dz++) {
                for (let dy = -2; dy <= 2; dy++) {
                    const dSq = dx * dx + dy * dy + dz * dz;
                    if (dSq >= bestDistSq) continue;
                    if (getWorldBlockIdLoaded(sx + dx, sy + dy, sz + dz) === blockTypes.WATER) {
                        bestDistSq = dSq;
                        best = { x: sx + dx, y: sy + dy, z: sz + dz };
                    }
                }
            }
        }
        return best;
    }

    /**
     * 軽量グリッド A* 経路探索 (最大48ノード展開・水ペナルティ+8・最大安全落下3マス・フェンス回避)
     */
    function computeGridPath(ent, goalX, goalY, goalZ, allowWater) {
        const sx = Math.floor(ent.x);
        const sy = Math.floor(ent.y + 0.5);
        const sz = Math.floor(ent.z);
        const needH = Math.max(1, Math.ceil(ent.def.height));

        const keyOf = (x, y, z) => `${x},${y},${z}`;
        const startKey = keyOf(sx, sy, sz);
        const startH = Math.abs(goalX - sx) + Math.abs(goalY - sy) + Math.abs(goalZ - sz);
        if (startH === 0) return null;

        const open = [{ x: sx, y: sy, z: sz, g: 0, f: startH, parent: null }];
        const gScores = new Map([[startKey, 0]]);
        const closed = new Set();

        let bestNode = open[0];
        let bestH = startH;
        let expanded = 0;
        const MAX_EXPAND = 48;

        while (open.length > 0 && expanded < MAX_EXPAND) {
            let bestIdx = 0;
            for (let i = 1; i < open.length; i++) {
                if (open[i].f < open[bestIdx].f) bestIdx = i;
            }
            const cur = open[bestIdx];
            open.splice(bestIdx, 1);

            const ck = keyOf(cur.x, cur.y, cur.z);
            if (closed.has(ck)) continue;
            closed.add(ck);
            expanded++;

            const ch = Math.abs(goalX - cur.x) + Math.abs(goalY - cur.y) + Math.abs(goalZ - cur.z);
            if (ch < bestH) {
                bestH = ch;
                bestNode = cur;
            }
            if (ch <= 1 && Math.abs(goalY - cur.y) <= 1) {
                bestNode = cur;
                break;
            }

            for (let d = 0; d < 4; d++) {
                const nx = cur.x + PATH_CARDINAL_DX[d];
                const nz = cur.z + PATH_CARDINAL_DZ[d];
                if (Math.abs(nx - sx) > 16 || Math.abs(nz - sz) > 16) continue;

                // 同じ高さ -> 1段登り -> 1〜3段降り（4段以上の崖落下は禁止）
                let ny = -1;
                let nType = NODE_BLOCKED;

                const sameType = evaluateNodeType(nx, cur.y, nz, needH);
                if (sameType === NODE_WALKABLE || (allowWater && sameType === NODE_WATER)) {
                    ny = cur.y;
                    nType = sameType;
                } else {
                    // 1マス登り（現在位置の頭上クリア確認付き）
                    const headClear = !isSolidBlockAt(cur.x, cur.y + needH, cur.z);
                    if (headClear) {
                        const upType = evaluateNodeType(nx, cur.y + 1, nz, needH);
                        if (upType === NODE_WALKABLE || (allowWater && upType === NODE_WATER)) {
                            ny = cur.y + 1;
                            nType = upType;
                        }
                    }

                    // 1〜3マス降り（水平移動先の胴体空間が空いている場合のみ）
                    if (ny < 0 && !isSolidBlockAt(nx, cur.y, nz)) {
                        for (let drop = 1; drop <= 3; drop++) {
                            const dy = cur.y - drop;
                            const dropType = evaluateNodeType(nx, dy, nz, needH);
                            if (dropType === NODE_WALKABLE || (allowWater && dropType === NODE_WATER)) {
                                ny = dy;
                                nType = dropType;
                                break;
                            }
                            if (isSolidBlockAt(nx, dy, nz)) break;
                        }
                    }
                }

                if (ny < 0) continue;
                const nk = keyOf(nx, ny, nz);
                if (closed.has(nk)) continue;

                // Java Edition WalkNodeEvaluator: WATER の通過ペナルティ +8.0
                const stepCost = (nType === NODE_WATER) ? 9.0 : (ny > cur.y ? 1.3 : 1.0);
                const tentativeG = cur.g + stepCost;
                const prevG = gScores.get(nk);
                if (prevG !== undefined && tentativeG >= prevG) continue;

                gScores.set(nk, tentativeG);
                const nh = Math.abs(goalX - nx) + Math.abs(goalY - ny) + Math.abs(goalZ - nz);
                open.push({ x: nx, y: ny, z: nz, g: tentativeG, f: tentativeG + nh, parent: cur });
            }
        }

        if (!bestNode || !bestNode.parent) return null;
        const pts = [];
        let node = bestNode;
        while (node && node.parent) {
            pts.push({ x: node.x + 0.5, y: node.y, z: node.z + 0.5 });
            node = node.parent;
        }
        pts.reverse();
        return pts;
    }

    /**
     * 移動直前のリアルタイム水・溶岩・炎・サボテン・崖ガード
     */
    function isHazardousAhead(ent, moveDirX, moveDirZ) {
        if (ent.inWater || ent.inLava || ent.pathAllowsWater) return false;
        const halfW = ent.def.width * 0.5;
        const probeDist = halfW + 0.4;
        const curBX = Math.floor(ent.x);
        const curBZ = Math.floor(ent.z);
        const fy = Math.floor(ent.y + 0.5);
        const needH = Math.max(1, Math.ceil(ent.def.height));

        const fx = Math.floor(ent.x + moveDirX * probeDist);
        const fz = Math.floor(ent.z + moveDirZ * probeDist);
        if (fx === curBX && fz === curBZ) return false;

        const frontType = evaluateNodeType(fx, fy, fz, needH);
        if (frontType === NODE_WALKABLE) return false;
        if (frontType === NODE_WATER) return true;

        // 1段上が歩ける段差なら安全
        if (evaluateNodeType(fx, fy + 1, fz, needH) === NODE_WALKABLE) return false;

        // 進行先が固体壁（行き止まり）なら段差/壁判定に委ねる
        if (isSolidBlockAt(fx, fy, fz)) return false;

        // 段差降り先を3マス下まで確認（水・溶岩・4マス以上の崖は即ブロック）
        for (let drop = 1; drop <= 3; drop++) {
            const dy = fy - drop;
            const dType = evaluateNodeType(fx, dy, fz, needH);
            if (dType === NODE_WALKABLE) return false;
            if (dType === NODE_WATER) return true;
            if (isSolidBlockAt(fx, dy, fz)) return true;
        }
        return true;
    }

    /**
     * 前方肩幅3点で1マス段差（乗り越え可能か）を検知する
     */
    function hasJumpableStepAhead(ent, moveDirX, moveDirZ) {
        const halfW = ent.def.width * 0.5;
        const probeDist = halfW + 0.35;
        const sideX = -moveDirZ * (halfW * 0.7);
        const sideZ = moveDirX * (halfW * 0.7);
        const feetY = Math.floor(ent.y + 0.05);
        const needAirLayers = Math.ceil(ent.def.height);

        const offsets = [0, 1, -1];
        for (let i = 0; i < 3; i++) {
            const s = offsets[i];
            const fx = Math.floor(ent.x + moveDirX * probeDist + sideX * s);
            const fz = Math.floor(ent.z + moveDirZ * probeDist + sideZ * s);
            if (!isSolidBlockAt(fx, feetY, fz)) continue;

            const floorId = getWorldBlockIdLoaded(fx, feetY, fz);
            const floorCfg = blockConfigFastArray[floorId];
            if (floorCfg && floorCfg.geometryType === "fence") continue;

            let clear = true;
            for (let dy = 1; dy <= needAirLayers; dy++) {
                if (isSolidBlockAt(fx, feetY + dy, fz)) {
                    clear = false;
                    break;
                }
            }
            if (clear) return true;
        }
        return false;
    }

    function updateMobAI(ent, playerPos, targetable) {
        const def = ent.def;
        let speedModifier = 1.0;
        let isChasingPlayer = false;
        ent.wantsJump = false;

        if (ent.attackCooldown > 0) ent.attackCooldown--;
        if (ent.jumpCooldown > 0) ent.jumpCooldown--;
        if (ent.pathRepathCooldown > 0) ent.pathRepathCooldown--;
        if (ent.strollCooldown > 0) ent.strollCooldown--;

        // ------------------------------------------------------
        // 1. 優先度付きゴール選択 (Float -> Panic -> MeleeAttack -> WaterAvoidingRandomStroll)
        // ------------------------------------------------------
        if (ent.inWater && ent.panicTicks <= 0 && !(def.aiType === "chase_player" && targetable)) {
            // 水中に入った場合は最寄りの乾いた岸辺へ脱出する
            if ((!ent.path || ent.pathIndex >= ent.path.length) && ent.pathRepathCooldown <= 0) {
                const shore = findDryShoreTarget(ent, 8);
                if (shore) {
                    ent.path = computeGridPath(ent, shore.x, shore.y, shore.z, true);
                    ent.pathIndex = 0;
                    ent.pathAllowsWater = true;
                }
                ent.pathRepathCooldown = 15;
            }
        } else if (ent.panicTicks > 0) {
            ent.panicTicks--;
            speedModifier = 1.25; // Java Edition PanicGoal 準拠
            if ((!ent.path || ent.pathIndex >= ent.path.length) && ent.pathRepathCooldown <= 0) {
                const target = (ent.fireTicks > 0)
                    ? (findNearbyWaterTarget(ent, 5) || findRandomLandTarget(ent, 7, 3))
                    : findRandomLandTarget(ent, 7, 3);
                if (target) {
                    const allowW = ent.fireTicks > 0 || ent.inWater;
                    ent.path = computeGridPath(ent, target.x, target.y, target.z, allowW);
                    ent.pathIndex = 0;
                    ent.pathAllowsWater = allowW;
                }
                ent.pathRepathCooldown = 12;
            }
        } else if (def.aiType === "chase_player" && targetable && playerPos) {
            const dx = playerPos.x - ent.x;
            const dy = playerPos.y - ent.y;
            const dz = playerPos.z - ent.z;
            const distSq = dx * dx + dy * dy + dz * dz;
            const rangeSq = def.chaseRange * def.chaseRange;

            if (distSq < rangeSq) {
                isChasingPlayer = true;
                if (ent.pathRepathCooldown <= 0) {
                    const ptx = Math.floor(playerPos.x);
                    const pty = Math.floor(playerPos.y + 0.5);
                    const ptz = Math.floor(playerPos.z);
                    ent.path = computeGridPath(ent, ptx, pty, ptz, true);
                    ent.pathIndex = 0;
                    ent.pathAllowsWater = true;
                    ent.pathRepathCooldown = 12;
                }

                const reach = def.attackRange + 0.3;
                if (
                    def.attackDamage > 0 &&
                    ent.attackCooldown <= 0 &&
                    distSq <= reach * reach &&
                    Math.abs(dy) <= 1.8 &&
                    typeof onDamagePlayer === "function"
                ) {
                    ent.attackCooldown = def.attackCooldown;
                    onDamagePlayer(def.attackDamage, dx, dz, def.name);
                }
            } else if (ent.pathAllowsWater && !ent.inWater) {
                ent.path = null;
                ent.pathAllowsWater = false;
            }
        }

        // 平常時の WaterAvoidingRandomStrollGoal（Java Edition: 平均120 ticks間隔で乾燥地面へ散歩）
        if (!isChasingPlayer && ent.panicTicks <= 0 && !ent.inWater) {
            const isStaringAtPlayer = (ent.lookMode === "player");
            if ((!ent.path || ent.pathIndex >= ent.path.length) && !isStaringAtPlayer && ent.strollCooldown <= 0) {
                if (Math.random() < (1 / 120)) {
                    const target = findRandomLandTarget(ent, 10, 4);
                    if (target) {
                        ent.path = computeGridPath(ent, target.x, target.y, target.z, false);
                        ent.pathIndex = 0;
                        ent.pathAllowsWater = false;
                        ent.pathStuckTicks = 0;
                    }
                    ent.strollCooldown = 25;
                }
            }
        }

        // ------------------------------------------------------
        // 2. 経路ウェイポイント追従 ＋ 水・崖リアルタイムガード
        // ------------------------------------------------------
        let wantsMove = false;
        let moveDirX = 0;
        let moveDirZ = 0;

        if (ent.path && ent.pathIndex < ent.path.length) {
            const wp = ent.path[ent.pathIndex];
            const wdx = wp.x - ent.x;
            const wdz = wp.z - ent.z;
            const wpDistSq = wdx * wdx + wdz * wdz;

            if (wpDistSq < 0.22 && Math.abs(wp.y - ent.y) <= 1.1) {
                ent.pathIndex++;
                ent.pathStuckTicks = 0;
                if (ent.pathIndex >= ent.path.length) {
                    ent.path = null;
                    ent.pathAllowsWater = false;
                    ent.strollCooldown = 40 + ((Math.random() * 80) | 0);
                }
            } else {
                const targetMoveYaw = Math.atan2(wdx, wdz);
                moveDirX = Math.sin(targetMoveYaw);
                moveDirZ = Math.cos(targetMoveYaw);

                if (isHazardousAhead(ent, moveDirX, moveDirZ)) {
                    ent.path = null;
                    ent.pathStuckTicks = 0;
                    ent.strollCooldown = 30 + ((Math.random() * 40) | 0);
                } else {
                    wantsMove = true;
                    ent.yaw = rotlerp(ent.yaw, targetMoveYaw, 0.25);

                    // ウェイポイントが段差上にある場合はジャンプ予約
                    if (ent.onGround && !ent.inWater && !ent.inLava && ent.jumpCooldown === 0 && wp.y > ent.y + 0.5) {
                        ent.wantsJump = true;
                    }

                    // 詰まり検出（20 ticks 進展が無ければ経路破棄）
                    if (Math.hypot(ent.x - ent.prevX, ent.z - ent.prevZ) < 0.01) {
                        ent.pathStuckTicks++;
                        if (ent.pathStuckTicks >= 20) {
                            ent.path = null;
                            ent.pathStuckTicks = 0;
                            ent.strollCooldown = 20;
                        }
                    } else {
                        ent.pathStuckTicks = 0;
                    }
                }
            }
        } else if (isChasingPlayer && playerPos) {
            // 至近距離で経路不要な直接接近（ただし水回避チェック済みでない至近距離）
            const dx = playerPos.x - ent.x;
            const dz = playerPos.z - ent.z;
            const horizDistSq = dx * dx + dz * dz;
            if (horizDistSq > 0.85 && horizDistSq < 9.0) {
                const targetMoveYaw = Math.atan2(dx, dz);
                ent.yaw = rotlerp(ent.yaw, targetMoveYaw, 0.25);
                moveDirX = Math.sin(ent.yaw);
                moveDirZ = Math.cos(ent.yaw);
                wantsMove = true;
            }
        }

        if (wantsMove) {
            const effSpeed = def.moveSpeed * speedModifier;
            let accel;
            if (ent.inWater || ent.inLava) {
                accel = JAVA_WATER_ACCEL;
            } else if (ent.onGround) {
                accel = effSpeed * effSpeed * 0.98;
            } else {
                accel = JAVA_MOB_AIR_ACCEL;
            }

            ent.vx += moveDirX * accel;
            ent.vz += moveDirZ * accel;

            if (ent.onGround && !ent.inWater && !ent.inLava && ent.jumpCooldown === 0) {
                const stepAhead = hasJumpableStepAhead(ent, moveDirX, moveDirZ);
                if (stepAhead || (ent.horizontalCollision && !isSolidBlockAt(Math.floor(ent.x), Math.floor(ent.y + ent.def.height + 0.5), Math.floor(ent.z)))) {
                    ent.wantsJump = true;
                }
            }
        }

        // ------------------------------------------------------
        // 3. 視線制御 (LookAtPlayerGoal + RandomLookAroundGoal + LookControl + BodyRotationControl)
        // ------------------------------------------------------
        const lookRange = def.lookRange ?? 6.0;
        let playerHorizDist = Infinity;
        let playerDx = 0;
        let playerDyEye = 0;
        let playerDz = 0;

        if (playerPos) {
            playerDx = playerPos.x - ent.x;
            playerDz = playerPos.z - ent.z;
            playerHorizDist = Math.hypot(playerDx, playerDz);
            playerDyEye = (playerPos.y + PLAYER_EYE_HEIGHT) - (ent.y + def.eyeHeight);
        }

        let desiredHeadYaw = ent.yaw;
        let desiredHeadPitch = 0;

        if (isChasingPlayer && playerPos) {
            desiredHeadYaw = Math.atan2(playerDx, playerDz);
            desiredHeadPitch = -Math.atan2(playerDyEye, Math.max(0.1, playerHorizDist));
            ent.lookMode = "none";
        } else if (ent.panicTicks > 0) {
            ent.lookMode = "none";
        } else {
            if (ent.lookMode === "player") {
                ent.lookTimer--;
                if (!playerPos || ent.lookTimer <= 0 || playerHorizDist > lookRange + 1.0) {
                    ent.lookMode = "none";
                } else {
                    desiredHeadYaw = Math.atan2(playerDx, playerDz);
                    desiredHeadPitch = -Math.atan2(playerDyEye, Math.max(0.1, playerHorizDist));
                }
            } else if (ent.lookMode === "random") {
                ent.lookTimer--;
                if (ent.lookTimer <= 0 || wantsMove) {
                    ent.lookMode = "none";
                } else {
                    desiredHeadYaw = ent.lookTargetYaw;
                    desiredHeadPitch = ent.lookTargetPitch;
                }
            }

            // Java Edition LookAtPlayerGoal (probability = 0.02 / tick, duration = 40..79 ticks)
            // ＆ RandomLookAroundGoal (probability = 0.02 / tick, duration = 20..39 ticks)
            if (ent.lookMode === "none") {
                if (playerPos && playerHorizDist <= lookRange && Math.random() < 0.02) {
                    ent.lookMode = "player";
                    ent.lookTimer = 40 + ((Math.random() * 40) | 0);
                    // 近くにいるときは自然に立ち止まってプレイヤーと目を合わせる
                    if (!isChasingPlayer && playerHorizDist <= 5.5 && Math.random() < 0.7) {
                        ent.path = null;
                        wantsMove = false;
                    }
                    desiredHeadYaw = Math.atan2(playerDx, playerDz);
                    desiredHeadPitch = -Math.atan2(playerDyEye, Math.max(0.1, playerHorizDist));
                } else if (!wantsMove && Math.random() < 0.02) {
                    ent.lookMode = "random";
                    ent.lookTimer = 20 + ((Math.random() * 20) | 0);
                    ent.lookTargetYaw = wrapAngle(ent.yaw + (Math.random() - 0.5) * 2.1);
                    ent.lookTargetPitch = (Math.random() - 0.5) * 0.25;
                    desiredHeadYaw = ent.lookTargetYaw;
                    desiredHeadPitch = ent.lookTargetPitch;
                }
            }
        }

        // LookControl: 頭は 10°/tick で滑らかに目標方向へ回転、上下 ±40° クランプ
        if (desiredHeadPitch > MAX_HEAD_PITCH) desiredHeadPitch = MAX_HEAD_PITCH;
        else if (desiredHeadPitch < -MAX_HEAD_PITCH) desiredHeadPitch = -MAX_HEAD_PITCH;

        const prevHeadY = ent.headYaw;
        ent.headYaw = rotlerp(ent.headYaw, desiredHeadYaw, HEAD_TURN_SPEED);
        ent.headPitch += Math.max(-HEAD_TURN_SPEED, Math.min(HEAD_TURN_SPEED, desiredHeadPitch - ent.headPitch));

        // Java Edition BodyRotationControl 準拠:
        // 停止中に頭だけ ±75° まで回り、10 ticks 視線が安定すると体もゆっくり頭側へ追従する
        if (wantsMove) {
            ent.headStableTicks = 0;
            const rel = wrapAngle(ent.headYaw - ent.yaw);
            if (rel > MAX_HEAD_YAW_OFFSET) ent.headYaw = wrapAngle(ent.yaw + MAX_HEAD_YAW_OFFSET);
            else if (rel < -MAX_HEAD_YAW_OFFSET) ent.headYaw = wrapAngle(ent.yaw - MAX_HEAD_YAW_OFFSET);
        } else {
            if (Math.abs(wrapAngle(ent.headYaw - prevHeadY)) > 0.04) {
                ent.headStableTicks = 0;
                const rel = wrapAngle(ent.headYaw - ent.yaw);
                if (rel > MAX_HEAD_YAW_OFFSET) ent.yaw = wrapAngle(ent.headYaw - MAX_HEAD_YAW_OFFSET);
                else if (rel < -MAX_HEAD_YAW_OFFSET) ent.yaw = wrapAngle(ent.headYaw + MAX_HEAD_YAW_OFFSET);
            } else {
                ent.headStableTicks++;
                if (ent.headStableTicks > 10) {
                    const allowed = Math.max(0, 1.0 - (ent.headStableTicks - 10) / 10.0) * MAX_HEAD_YAW_OFFSET;
                    const rel = wrapAngle(ent.headYaw - ent.yaw);
                    if (rel > allowed) ent.yaw = wrapAngle(ent.headYaw - allowed);
                    else if (rel < -allowed) ent.yaw = wrapAngle(ent.headYaw + allowed);
                }
            }
        }
    }

    function stepEntityPhysics(ent) {
        const halfW = ent.def.width * 0.5;
        const height = ent.def.height;
        const prevOnGround = ent.onGround;
        const prevY = ent.y;

        // 1. 周囲ブロック環境スキャン（水・溶岩・炎・サボテン）
        let inWater = false;
        let inLava = false;
        let inFire = false;
        let inCactus = false;

        if (blockTypes) {
            const minX = Math.floor(ent.x - halfW);
            const maxX = Math.floor(ent.x + halfW);
            const minY = Math.floor(ent.y);
            const maxY = Math.floor(ent.y + height - 0.05);
            const minZ = Math.floor(ent.z - halfW);
            const maxZ = Math.floor(ent.z + halfW);

            for (let y = minY; y <= maxY; y++) {
                if (y < 0 || y >= chunkHeight) continue;
                for (let x = minX; x <= maxX; x++) {
                    for (let z = minZ; z <= maxZ; z++) {
                        const bid = getWorldBlockIdLoaded(x, y, z);
                        if (bid === blockTypes.WATER) inWater = true;
                        else if (bid === blockTypes.LAVA) inLava = true;
                        else if (blockTypes.FIRE && bid === blockTypes.FIRE) inFire = true;
                        else if (blockTypes.CACTUS && bid === blockTypes.CACTUS) inCactus = true;
                    }
                }
            }
        }

        ent.inWater = inWater;
        ent.inLava = inLava;

        // 2. ジャンプ発火（LivingEntity#jumpFromGround: 移動前に vy = 0.42 を適用）
        if (ent.deathTime === 0 && ent.wantsJump && ent.onGround && !inWater && !inLava) {
            ent.vy = ent.def.jumpSpeed ?? JAVA_JUMP_VELOCITY;
            ent.onGround = false;
            ent.jumpCooldown = 10;
            ent.wantsJump = false;
        } else {
            ent.wantsJump = false;
        }

        // 水中・溶岩内の自動浮上 (FloatGoal)
        if (ent.deathTime === 0) {
            if (inWater) {
                ent.vy += JAVA_WATER_FLOAT_UP;
            } else if (inLava) {
                ent.vy += JAVA_WATER_FLOAT_UP;
            }
        }

        // 3. 解析的軸別スイープ衝突解決（Java Edition Entity#move 準拠、stepHeight = 0.6）
        const wasOnGroundBeforeMove = ent.onGround;
        const dx = ent.vx;
        const dy = ent.vy;
        const dz = ent.vz;

        const oMinX = ent.x - halfW, oMaxX = ent.x + halfW;
        const oMinY = ent.y, oMaxY = ent.y + height;
        const oMinZ = ent.z - halfW, oMaxZ = ent.z + halfW;

        const sMinX = (dx < 0 ? oMinX + dx : oMinX) - 0.05;
        const sMaxX = (dx > 0 ? oMaxX + dx : oMaxX) + 0.05;
        const sMinY = (dy < 0 ? oMinY + dy : oMinY) - 0.05;
        const sMaxY = (dy > 0 ? oMaxY + dy : oMaxY) + ENTITY_STEP_HEIGHT + 0.05;
        const sMinZ = (dz < 0 ? oMinZ + dz : oMinZ) - 0.05;
        const sMaxZ = (dz > 0 ? oMaxZ + dz : oMaxZ) + 0.05;

        const boxCount = collectEntityCollisionBoxes(sMinX, sMinY, sMinZ, sMaxX, sMaxY, sMaxZ);

        let resY = clipAxisY(oMinX, oMinY, oMinZ, oMaxX, oMaxY, oMaxZ, dy, boxCount);
        const yMinY = oMinY + resY;
        const yMaxY = oMaxY + resY;

        const zFirst = Math.abs(dz) > Math.abs(dx);
        let resX, resZ;
        if (zFirst) {
            resZ = clipAxisZ(oMinX, yMinY, oMinZ, oMaxX, yMaxY, oMaxZ, dz, boxCount);
            resX = clipAxisX(oMinX, yMinY, oMinZ + resZ, oMaxX, yMaxY, oMaxZ + resZ, dx, boxCount);
        } else {
            resX = clipAxisX(oMinX, yMinY, oMinZ, oMaxX, yMaxY, oMaxZ, dx, boxCount);
            resZ = clipAxisZ(oMinX + resX, yMinY, oMinZ, oMaxX + resX, yMaxY, oMaxZ, dz, boxCount);
        }

        const hitGround = (dy < 0 && Math.abs(dy - resY) > 1e-6);
        const hitCeiling = (dy > 0 && Math.abs(dy - resY) > 1e-6);
        let hitX = Math.abs(dx - resX) > 1e-6;
        let hitZ = Math.abs(dz - resZ) > 1e-6;

        // ハーフブロック・階段(<=0.6m)はジャンプなしでスムーズにステップアップ
        let steppedUp = false;
        if ((wasOnGroundBeforeMove || hitGround || inWater || inLava) && (hitX || hitZ)) {
            const upY = clipAxisY(oMinX, oMinY, oMinZ, oMaxX, oMaxY, oMaxZ, ENTITY_STEP_HEIGHT, boxCount);
            if (upY > 1e-4) {
                const upMinY = oMinY + upY;
                const upMaxY = oMaxY + upY;
                let stepX, stepZ;
                if (zFirst) {
                    stepZ = clipAxisZ(oMinX, upMinY, oMinZ, oMaxX, upMaxY, oMaxZ, dz, boxCount);
                    stepX = clipAxisX(oMinX, upMinY, oMinZ + stepZ, oMaxX, upMaxY, oMaxZ + stepZ, dx, boxCount);
                } else {
                    stepX = clipAxisX(oMinX, upMinY, oMinZ, oMaxX, upMaxY, oMaxZ, dx, boxCount);
                    stepZ = clipAxisZ(oMinX + stepX, upMinY, oMinZ, oMaxX + stepX, upMaxY, oMaxZ, dz, boxCount);
                }

                if ((stepX * stepX + stepZ * stepZ) > (resX * resX + resZ * resZ) + 1e-8) {
                    const downTarget = (dy < 0 ? dy : 0) - upY;
                    const downY = clipAxisY(
                        oMinX + stepX, upMinY, oMinZ + stepZ,
                        oMaxX + stepX, upMaxY, oMaxZ + stepZ,
                        downTarget, boxCount
                    );
                    resX = stepX;
                    resZ = stepZ;
                    resY = upY + downY;
                    hitX = Math.abs(dx - resX) > 1e-6;
                    hitZ = Math.abs(dz - resZ) > 1e-6;
                    steppedUp = true;
                }
            }
        }

        ent.x += resX;
        ent.y += resY;
        ent.z += resZ;
        ent.horizontalCollision = hitX || hitZ;

        if (hitX) ent.vx = 0;
        if (hitZ) ent.vz = 0;
        if (hitGround || hitCeiling || steppedUp) ent.vy = 0;
        ent.onGround = hitGround || steppedUp;

        // 4. 移動後フェーズ（Java Edition LivingEntity#travel: 重力・摩擦・空気抵抗・岸上がり）
        if (inWater) {
            ent.vx *= JAVA_WATER_DRAG;
            ent.vy *= JAVA_WATER_DRAG;
            ent.vz *= JAVA_WATER_DRAG;
            ent.vy -= JAVA_WATER_GRAVITY;
            // 水辺の岸へ這い上がるジャンプ
            if (ent.horizontalCollision && ent.deathTime === 0) {
                ent.vy = 0.3;
            }
        } else if (inLava) {
            ent.vx *= JAVA_LAVA_DRAG;
            ent.vy *= JAVA_LAVA_DRAG;
            ent.vz *= JAVA_LAVA_DRAG;
            ent.vy -= JAVA_LAVA_GRAVITY;
            if (ent.horizontalCollision && ent.deathTime === 0) {
                ent.vy = 0.3;
            }
        } else {
            ent.vy = (ent.vy - JAVA_GRAVITY) * JAVA_AIR_DRAG_Y;
            const dragXZ = wasOnGroundBeforeMove ? JAVA_GROUND_DRAG_XZ : JAVA_AIR_DRAG_XZ;
            ent.vx *= dragXZ;
            ent.vz *= dragXZ;
        }

        if (Math.abs(ent.vx) < JAVA_VELOCITY_EPSILON) ent.vx = 0;
        if (Math.abs(ent.vy) < JAVA_VELOCITY_EPSILON) ent.vy = 0;
        if (Math.abs(ent.vz) < JAVA_VELOCITY_EPSILON) ent.vz = 0;

        if (ent.deathTime > 0) return;

        // 5. 落下ダメージ（3マス超で1ダメージ/マス、水中リセット・溶岩半減）
        if (inWater) {
            ent.fallDistance = 0;
        } else {
            if (inLava) ent.fallDistance *= 0.5;
            if (!ent.onGround && ent.y < prevY) {
                ent.fallDistance += (prevY - ent.y);
            } else if (ent.onGround && !prevOnGround) {
                const fallDmg = Math.floor(ent.fallDistance - 3.0);
                if (fallDmg > 0) {
                    damageEntity(ent, fallDmg, { ignoreInvuln: true });
                }
                ent.fallDistance = 0;
            } else if (ent.onGround) {
                ent.fallDistance = 0;
            }
        }

        // 6. 消火・溶岩・炎・サボテン・アンデッド直射日光炎上
        if (inWater) {
            ent.fireTicks = 0;
        } else {
            if (inLava) {
                if (ent.fireTicks < 300) ent.fireTicks = 300;
                damageEntity(ent, 4);
            } else if (inFire) {
                if (ent.fireTicks < 160) ent.fireTicks = 160;
                damageEntity(ent, 1);
            }

            if (ent.def.burnsInSunlight && getSkyLightFactor() >= 0.72 && typeof getWorldLightCell === "function") {
                const headCell = getWorldLightCell(
                    Math.floor(ent.x),
                    Math.min(chunkHeight - 1, Math.floor(ent.y + height - 0.1)),
                    Math.floor(ent.z)
                );
                if (headCell >= 0 && ((headCell >> 4) & 15) === 15) {
                    if (ent.fireTicks < 160) ent.fireTicks = 160;
                }
            }
        }

        if (inCactus && ent.deathTime === 0) {
            damageEntity(ent, 1);
        }

        if (ent.fireTicks > 0 && ent.deathTime === 0) {
            ent.fireTicks--;
            if ((ent.age % 4) === 0 && typeof spawnEffectParticle === "function") {
                spawnEffectParticle(
                    "flame",
                    ent.x + (Math.random() - 0.5) * ent.def.width,
                    ent.y + Math.random() * height,
                    ent.z + (Math.random() - 0.5) * ent.def.width,
                    0, 0.04, 0, 1.0
                );
                if ((ent.age % 8) === 0) {
                    spawnEffectParticle(
                        "smoke",
                        ent.x + (Math.random() - 0.5) * ent.def.width,
                        ent.y + height * 0.7 + Math.random() * 0.3,
                        ent.z + (Math.random() - 0.5) * ent.def.width,
                        0, 0.05, 0, 1.0
                    );
                }
            }
            if (!inLava && !inFire && (ent.fireTicks % 20) === 0 && ent.fireTicks > 0) {
                damageEntity(ent, 1, { ignoreInvuln: true });
            }
        }
    }

    /**
     * 固定 20 TPS エンティティ更新
     */
    function tick() {
        const playerPos = getPlayerPosition();
        const targetable = isPlayerTargetable();

        for (let i = entities.length - 1; i >= 0; i--) {
            const ent = entities[i];
            ent.prevX = ent.x;
            ent.prevY = ent.y;
            ent.prevZ = ent.z;
            ent.prevYaw = ent.yaw;
            ent.prevHeadYaw = ent.headYaw;
            ent.prevHeadPitch = ent.headPitch;
            ent.prevDeathTime = ent.deathTime;
            ent.prevLimbSwing = ent.limbSwing;
            ent.prevLimbSwingAmount = ent.limbSwingAmount;

            const cx = Math.floor(ent.x) >> 4;
            const cz = Math.floor(ent.z) >> 4;
            if (!isChunkLoaded(cx, cz)) {
                ent.mesh.visible = false;
                continue;
            }
            ent.mesh.visible = true;
            ent.age++;

            if (ent.hurtTime > 0) ent.hurtTime--;

            if (ent.deathTime > 0) {
                ent.deathTime++;
                stepEntityPhysics(ent);
                if (ent.deathTime >= ENTITY_DEATH_TICKS) {
                    spawnDeathDropsAndSmoke(ent);
                    removeAtIndex(i);
                    continue;
                }
            } else {
                updateMobAI(ent, playerPos, targetable);
                stepEntityPhysics(ent);
            }

            if (ent.y < -32) {
                removeAtIndex(i);
                continue;
            }

            // Minecraft Java Edition LivingEntity#calculateEntityAnimation 完全準拠
            if (ent.deathTime === 0) {
                const distXZ = Math.hypot(ent.x - ent.prevX, ent.z - ent.prevZ);
                let targetAmount = distXZ * 4.0;
                if (targetAmount > 1.0) targetAmount = 1.0;
                ent.limbSwingAmount += (targetAmount - ent.limbSwingAmount) * 0.4;
                if (ent.limbSwingAmount < 0.001) ent.limbSwingAmount = 0;
                ent.limbSwing += ent.limbSwingAmount;
            } else {
                ent.limbSwingAmount *= 0.6;
            }

            // 周囲の天空光＋ブロック光＋被弾赤フラッシュを個体カラーへ反映
            const lit = getLightBrightnessAt(Math.floor(ent.x), Math.floor(ent.y + ent.def.height * 0.5), Math.floor(ent.z));
            const isHurtTint = (ent.hurtTime > 0 || ent.deathTime > 0);
            const mats = ent.mesh.userData.partMaterials;
            if (mats) {
                for (let m = 0; m < mats.length; m++) {
                    const bc = mats[m].userData.baseColor;
                    if (isHurtTint) {
                        mats[m].color.setRGB(
                            Math.min(1.0, bc.r * lit * 0.65 + 0.45),
                            bc.g * lit * 0.45,
                            bc.b * lit * 0.45
                        );
                    } else {
                        mats[m].color.setRGB(bc.r * lit, bc.g * lit, bc.b * lit);
                    }
                }
            }
        }
    }

    /**
     * 毎フレームの高 FPS 補間描画（Java Edition QuadrupedModel / ZombieModel 完全準拠）
     */
    function updateRenderInterpolation(alpha) {
        const t = alpha < 0 ? 0 : (alpha > 1 ? 1 : alpha);
        for (let i = 0; i < entities.length; i++) {
            const ent = entities[i];
            if (!ent.mesh.visible) continue;

            const rx = ent.prevX + (ent.x - ent.prevX) * t;
            const ry = ent.prevY + (ent.y - ent.prevY) * t;
            const rz = ent.prevZ + (ent.z - ent.prevZ) * t;
            ent.mesh.position.set(rx, ry, rz);

            const interpBodyYaw = ent.prevYaw + wrapAngle(ent.yaw - ent.prevYaw) * t;
            ent.mesh.rotation.y = interpBodyYaw;

            const pivot = ent.mesh.userData.visualPivot;
            if (pivot) {
                if (ent.deathTime > 0) {
                    const dtInterp = ent.prevDeathTime + (ent.deathTime - ent.prevDeathTime) * t;
                    const f = Math.min(1.0, Math.sqrt(Math.max(0, (dtInterp - 1) / (ENTITY_DEATH_TICKS - 1))));
                    pivot.rotation.z = -f * (Math.PI * 0.5);
                } else {
                    pivot.rotation.z = 0;
                }
            }

            // Java Edition setupAnim(limbSwing, limbSwingAmount, ageInTicks) 再現
            const parts = ent.mesh.userData.partGroups;
            if (!parts) continue;

            // 頭の独立した左右視線 (headYaw - bodyYaw) ＋ 上下見上げ/見下ろし (headPitch)
            if (parts.head) {
                const interpHeadYaw = ent.prevHeadYaw + wrapAngle(ent.headYaw - ent.prevHeadYaw) * t;
                let relHeadYaw = wrapAngle(interpHeadYaw - interpBodyYaw);
                if (relHeadYaw > MAX_HEAD_YAW_OFFSET) relHeadYaw = MAX_HEAD_YAW_OFFSET;
                else if (relHeadYaw < -MAX_HEAD_YAW_OFFSET) relHeadYaw = -MAX_HEAD_YAW_OFFSET;
                parts.head.rotation.y = relHeadYaw;
                parts.head.rotation.x = ent.prevHeadPitch + (ent.headPitch - ent.prevHeadPitch) * t;
            }

            const limbSwing = ent.prevLimbSwing + (ent.limbSwing - ent.prevLimbSwing) * t;
            const limbSwingAmount = ent.prevLimbSwingAmount + (ent.limbSwingAmount - ent.prevLimbSwingAmount) * t;
            const ageInTicks = Math.max(0, ent.age - 1) + t;
            const legAngle = Math.cos(limbSwing * 0.6662) * 1.4 * limbSwingAmount;

            if (ent.def.modelType === "zombie") {
                if (parts.legBR) parts.legBR.rotation.x = legAngle;
                if (parts.legBL) parts.legBL.rotation.x = -legAngle;

                // AnimationUtils#animateZombieArms 準拠（前方 -PI/2 + 緩やかな呼吸揺れ）
                const breathX = Math.sin(ageInTicks * 0.067) * 0.05;
                const breathZ = Math.cos(ageInTicks * 0.09) * 0.05 + 0.05;
                if (parts.armR) {
                    parts.armR.rotation.x = -Math.PI * 0.5 + breathX;
                    parts.armR.rotation.z = -breathZ;
                }
                if (parts.armL) {
                    parts.armL.rotation.x = -Math.PI * 0.5 - breathX;
                    parts.armL.rotation.z = breathZ;
                }
            } else {
                // QuadrupedModel#setupAnim 準拠:
                // rightHind(legBR) & leftFront(legFL) が同位相、leftHind(legBL) & rightFront(legFR) が逆位相
                if (parts.legBR) parts.legBR.rotation.x = legAngle;
                if (parts.legFL) parts.legFL.rotation.x = legAngle;
                if (parts.legBL) parts.legBL.rotation.x = -legAngle;
                if (parts.legFR) parts.legFR.rotation.x = -legAngle;
            }
        }
    }

    function isAnyEntityInBox(minX, minY, minZ, maxX, maxY, maxZ) {
        for (let i = 0; i < entities.length; i++) {
            const ent = entities[i];
            const hw = ent.def.width * 0.5;
            if (
                ent.x + hw > minX && ent.x - hw < maxX &&
                ent.y + ent.def.height > minY && ent.y < maxY &&
                ent.z + hw > minZ && ent.z - hw < maxZ
            ) {
                return true;
            }
        }
        return false;
    }

    function exportState() {
        const out = [];
        for (let i = 0; i < entities.length; i++) {
            const e = entities[i];
            out.push({
                uuid: e.uuid,
                id: e.type,
                Pos: [e.x, e.y, e.z],
                Motion: [e.vx, e.vy, e.vz],
                Rotation: [e.yaw, 0],
                Health: e.health,
                Fire: e.fireTicks,
                Age: e.age,
                CustomName: e.customName
            });
        }
        return out;
    }

    function importState(savedList) {
        clear();
        if (!Array.isArray(savedList)) return;
        for (let i = 0; i < savedList.length; i++) {
            const s = savedList[i];
            if (!s || typeof s.id !== "string" || !Array.isArray(s.Pos) || s.Pos.length < 3) continue;
            spawn(s.id, s.Pos[0], s.Pos[1], s.Pos[2], {
                uuid: s.uuid,
                vx: Array.isArray(s.Motion) ? s.Motion[0] : 0,
                vy: Array.isArray(s.Motion) ? s.Motion[1] : 0,
                vz: Array.isArray(s.Motion) ? s.Motion[2] : 0,
                yaw: Array.isArray(s.Rotation) ? s.Rotation[0] : 0,
                health: s.Health,
                fireTicks: s.Fire,
                age: s.Age,
                customName: s.CustomName
            });
        }
    }

    return {
        MOB_TYPES,
        get entities() { return entities; },
        get count() { return entities.length; },
        spawn,
        removeByUuid,
        clear,
        raycastEntity,
        damageEntity,
        tick,
        updateRenderInterpolation,
        isAnyEntityInBox,
        exportState,
        importState
    };
}