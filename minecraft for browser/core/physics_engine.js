"use strict";
import * as THREE from '../build/three.module.js';
import {
    getRawBlockId,
    getRawLocalState,
    getTransformMeta
} from '../blockstate.js';
import {
    getCollisionBoxesReadOnly,
    getSelectionBoxesReadOnly,
    getWireSelectionBoxesReadOnly,
    applyRotationToCollisionBox
} from '../blocks.js';

/* ======================================================
   【プレイヤー物理・衝突解決・統一ボクセルレイキャスト】(core/physics_engine.js)
   - 解析的軸別スイープ衝突解決（段差登り・スニーク落下防止・めり込み脱出）
   - 通常 / 飛行 / 水中 / ハシゴ物理（真上・真下向き耐性 yaw 直接計算）
   - ゼロGC 3D DDA ＋ 実形状 Slab法レイキャスト
   ====================================================== */

export const COLLISION_MARGIN = 0.005;
export const PLAYER_RADIUS = 0.3;
export const PLAYER_HEIGHT = 1.8;
export const SNEAK_HEIGHT = 1.65;

// Minecraft Java Edition 20 TPS 物理定数 (LivingEntity.java / Player.java / LocalPlayer.java 準拠)
const JAVA_GRAVITY = 0.08;
const JAVA_AIR_DRAG_Y = 0.98;
const JAVA_BLOCK_FRICTION = 0.6;
const JAVA_AIR_DRAG_XZ = 0.91;
const JAVA_INPUT_DAMPING = 0.98;        // LocalPlayer#aiStep の入力係数
const JAVA_WALK_SPEED = 0.1;            // 定常 4.317 blocks/s
const JAVA_SPRINT_MULT = 1.3;           // 定常 5.612 blocks/s
const JAVA_SNEAK_INPUT_MULT = 0.3;      // 定常 1.295 blocks/s
const JAVA_USE_ITEM_INPUT_MULT = 0.2;   // LocalPlayer#aiStep (弓引き絞り・食事中の移動入力 0.2倍)
const JAVA_AIR_ACCEL = 0.02;
const JAVA_AIR_SPRINT_ACCEL = 0.026;    // 0.02 * 1.3
const JAVA_JUMP_VELOCITY = 0.42;        // 最高到達高度 1.2522 blocks
const JAVA_SPRINT_JUMP_BOOST = 0.2;     // ダッシュジャンプ水平ブースト
const JAVA_FLY_SPEED = 0.05;            // 定常 10.89 blocks/s（ダッシュ時 2倍 = 21.78 blocks/s）
const JAVA_FLY_VERTICAL_ACCEL = 0.15;   // abilities.flyingSpeed * 3.0 -> 定常 7.50 blocks/s
const JAVA_FLY_VERTICAL_DRAG = 0.6;     // Player#travel 垂直ドラッグ
const JAVA_WATER_ACCEL = 0.02;
const JAVA_WATER_SWIM_UP = 0.04;        // LivingEntity#jumpInLiquid
const JAVA_WATER_GRAVITY = 0.005;       // getFluidFallingAdjustedMovement (gravity / 16)
const JAVA_WATER_DRAG = 0.8;
const JAVA_WATER_SPRINT_DRAG = 0.9;
const JAVA_WATER_EXIT_BOOST = 0.3;      // 水面岸上がりジャンプ
const JAVA_LAVA_ACCEL = 0.02;           // LivingEntity#travel (溶岩内水平加速)
const JAVA_LAVA_SWIM_UP = 0.04;         // LivingEntity#jumpInLiquid
const JAVA_LAVA_GRAVITY = 0.02;         // gravity / 4.0 (水より重く沈降)
const JAVA_LAVA_DRAG = 0.5;             // 溶岩特有の強い粘性ドラッグ
const JAVA_FLUID_JUMP_THRESHOLD = 0.4;  // Entity#getFluidJumpThreshold (目線>0.4のプレイヤーは0.4)
const JAVA_WATER_PUSH_SCALE = 0.014;    // Entity#updateFluidHeightAndDoFluidPushing (水流押し流し)
const JAVA_LAVA_PUSH_SCALE = 0.0023333333; // Overworld 溶岩押し流し (0.007 / 3)
const JAVA_NETHER_LAVA_PUSH_SCALE = 0.007; // Nether 溶岩押し流し (Overworld の 3 倍)
const JAVA_LADDER_MAX_XZ = 0.15;
const JAVA_LADDER_MAX_DOWN = -0.15;     // 降下 3.00 blocks/s
const JAVA_LADDER_CLIMB_Y = 0.2;        // 重力後 0.1176 -> 登り 2.35 blocks/s
const JAVA_VELOCITY_EPSILON = 0.003;    // LivingEntity#aiStep ゼロカット

const MAX_STEP_HEIGHT = 0.6;
const SNEAK_BACKOFF_STEP = 0.05;
const COLL_OVERLAP_EPS = 1e-6;
const COLL_SNAP_EPS = 1e-4;
const MAX_COLL_BOXES = 512;
const PHYSICS_STEP_DT = 1;

const FLUID_FLOW_DX = new Int8Array([1, -1, 0, 0]);
const FLUID_FLOW_DZ = new Int8Array([0, 0, 1, -1]);

export function createPhysicsEngine(deps) {
    const {
        CHUNK_HEIGHT,
        BLOCK_TYPES,
        player,
        camera,
        keys,
        blockConfigFastArray,
        getVoxelAtWorld,
        getChunkBlock,
        getYaw,
        getSneakActive,
        getDashActive,
        getIsUsingItem = () => false,
        getFlightMode,
        getWasUnderwater,
        getWasInLava = () => false,
        getDimension = () => "overworld",
        getJumpRequest,
        setJumpRequest,
        getWireConnectionMask = null,
        isCoordMovingBlock = null,
        collectExtraCollisionBoxes = null,
        checkExtraAABBCollision = null
    } = deps;

    let jumpCooldown = 0;
    let lastHorizontalCollision = false;
    let lastLandedThisStep = false;
    let lastBouncedOnSlime = false;
    let pendingPhysicsMode = "normal";   // "normal" | "flight" | "water"
    let pendingGroundFriction = JAVA_AIR_DRAG_XZ;
    let pendingOnLadder = false;
    let pendingOnSlime = false;
    let pendingOnSoulSand = false;
    let pendingWaterSprint = false;
    let stepStartY = 0;
    let stepStartVelY = 0;
    let waterFluidHeight = 0;
    let lavaFluidHeight = 0;

    // --- GC防止用 再利用オブジェクト・バッファ群 ---
    const _tempAABB = new THREE.Box3();
    const _collBoxes = new Float64Array(MAX_COLL_BOXES * 6);
    const _collRotBox = new THREE.Box3();
    const _playerSizeTmp = { h: PLAYER_HEIGHT, r: PLAYER_RADIUS - COLLISION_MARGIN };
    const _backoffOut = { dx: 0, dz: 0 };

    const _vForward = new THREE.Vector3();
    const _vRight = new THREE.Vector3();
    const _ladderSizeTmp = { h: PLAYER_HEIGHT, r: PLAYER_RADIUS };
    const _ladderRotBox = new THREE.Box3();
    const _groundProbeBox = new THREE.Box3();

    const _swimLookDir = new THREE.Vector3();
    const _fluidFreeBox = new THREE.Box3();
    const _flowVecOut = { x: 0, y: 0, z: 0 };

    const _rayDirTmp = new THREE.Vector3();
    const _rayRotatedBoxTmp = new THREE.Box3();
    const _sharedRaycastHit = {
        hit: false,
        x: 0,
        y: 0,
        z: 0,
        normal: new THREE.Vector3(),
        point: new THREE.Vector3(),
        distance: 0,
        rawVoxel: 0,
        blockId: 0,
        metadata: 0
    };

    function getCurrentPlayerHeight() {
        return getSneakActive() ? SNEAK_HEIGHT : PLAYER_HEIGHT;
    }

    function getPlayerAABB(pos = player.position, size = null) {
        const h = (size !== null) ? size.h : getCurrentPlayerHeight();
        const r = (size !== null) ? size.r : (PLAYER_RADIUS - COLLISION_MARGIN);

        let feetY = pos.y;
        if (player.positionIsCenter === true) {
            feetY -= (h * 0.5);
        }

        const min = _tempAABB.min;
        const max = _tempAABB.max;

        min.x = pos.x - r;
        min.y = feetY;
        min.z = pos.z - r;

        max.x = pos.x + r;
        max.y = feetY + h;
        max.z = pos.z + r;

        return _tempAABB;
    }

    // ======================================================
    // 1. 衝突ボックス収集・解析的軸別クリップ
    // ======================================================
    function isFastFullCubeCollision(cfg) {
        const gType = cfg.geometryType;
        return !gType || gType === "cube" || gType === "leaves" || (cfg.isFullCube === true && !cfg.customCollision);
    }

    function collectCollisionBoxes(
        sMinX, sMinY, sMinZ, sMaxX, sMaxY, sMaxZ,
        ignoreX = 0x7FFFFFFF, ignoreY = 0x7FFFFFFF, ignoreZ = 0x7FFFFFFF
    ) {
        const ix0 = Math.floor(sMinX) | 0;
        const ix1 = Math.floor(sMaxX) | 0;
        const iy0 = Math.floor(sMinY - 0.55) | 0;
        const iy1 = Math.floor(sMaxY) | 0;
        const iz0 = Math.floor(sMinZ) | 0;
        const iz1 = Math.floor(sMaxZ) | 0;

        let count = 0;
        let ptr = 0;

        for (let y = iy0; y <= iy1; y = (y + 1) | 0) {
            if (y < 0 || y >= CHUNK_HEIGHT) continue;
            for (let x = ix0; x <= ix1; x = (x + 1) | 0) {
                for (let z = iz0; z <= iz1; z = (z + 1) | 0) {
                    if (x === ignoreX && y === ignoreY && z === ignoreZ) continue;
                    if (isCoordMovingBlock && isCoordMovingBlock(x, y, z)) continue;
                    const rawVoxel = getVoxelAtWorld(x, y, z, true) | 0;
                    if (rawVoxel <= 0) continue;

                    const id = getRawBlockId(rawVoxel);
                    const cfg = blockConfigFastArray[id];
                    if (!cfg || cfg.collision === false) continue;

                    const gType = cfg.geometryType;
                    if (isFastFullCubeCollision(cfg)) {
                        if (count >= MAX_COLL_BOXES) return count;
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

                    const meta = getRawLocalState(rawVoxel);
                    const relBoxes = getCollisionBoxesReadOnly(gType, meta);
                    const tMeta = getTransformMeta(id, meta);

                    for (let j = 0, len = relBoxes.length; j < len; j++) {
                        if (count >= MAX_COLL_BOXES) return count;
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

        if (typeof collectExtraCollisionBoxes === "function" && count < MAX_COLL_BOXES) {
            count = collectExtraCollisionBoxes(
                sMinX, sMinY, sMinZ, sMaxX, sMaxY, sMaxZ,
                _collBoxes, count, MAX_COLL_BOXES,
                ignoreX, ignoreY, ignoreZ
            );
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

    function hasOverlapInBuffer(minX, minY, minZ, maxX, maxY, maxZ, boxCount) {
        for (let i = 0, ptr = 0; i < boxCount; i++, ptr += 6) {
            if (
                maxX > _collBoxes[ptr] + COLL_OVERLAP_EPS &&
                minX < _collBoxes[ptr + 3] - COLL_OVERLAP_EPS &&
                maxY > _collBoxes[ptr + 1] + COLL_OVERLAP_EPS &&
                minY < _collBoxes[ptr + 4] - COLL_OVERLAP_EPS &&
                maxZ > _collBoxes[ptr + 2] + COLL_OVERLAP_EPS &&
                minZ < _collBoxes[ptr + 5] - COLL_OVERLAP_EPS
            ) {
                return true;
            }
        }
        return false;
    }

    function checkAABBCollision(aabb) {
        const aMinX = aabb.min.x, aMinY = aabb.min.y, aMinZ = aabb.min.z;
        const aMaxX = aabb.max.x, aMaxY = aabb.max.y, aMaxZ = aabb.max.z;

        const ix0 = Math.floor(aMinX) | 0;
        const ix1 = Math.floor(aMaxX) | 0;
        const iy0 = Math.floor(aMinY - 0.55) | 0;
        const iy1 = Math.floor(aMaxY) | 0;
        const iz0 = Math.floor(aMinZ) | 0;
        const iz1 = Math.floor(aMaxZ) | 0;

        for (let y = iy0; y <= iy1; y = (y + 1) | 0) {
            if (y < 0 || y >= CHUNK_HEIGHT) continue;
            for (let x = ix0; x <= ix1; x = (x + 1) | 0) {
                for (let z = iz0; z <= iz1; z = (z + 1) | 0) {
                    if (isCoordMovingBlock && isCoordMovingBlock(x, y, z)) continue;
                    const rawVoxel = getVoxelAtWorld(x, y, z, true) | 0;
                    if (rawVoxel <= 0) continue;

                    const id = getRawBlockId(rawVoxel);
                    const cfg = blockConfigFastArray[id];
                    if (!cfg || cfg.collision === false) continue;

                    const gType = cfg.geometryType;
                    if (isFastFullCubeCollision(cfg)) {
                        if (
                            aMaxX > x + COLL_OVERLAP_EPS && aMinX < x + 1 - COLL_OVERLAP_EPS &&
                            aMaxY > y + COLL_OVERLAP_EPS && aMinY < y + 1 - COLL_OVERLAP_EPS &&
                            aMaxZ > z + COLL_OVERLAP_EPS && aMinZ < z + 1 - COLL_OVERLAP_EPS
                        ) {
                            return true;
                        }
                        continue;
                    }

                    const meta = getRawLocalState(rawVoxel);
                    const relBoxes = getCollisionBoxesReadOnly(gType, meta);
                    const tMeta = getTransformMeta(id, meta);

                    for (let j = 0, len = relBoxes.length; j < len; j++) {
                        let src = relBoxes[j];
                        if (tMeta !== 0) {
                            applyRotationToCollisionBox(src, tMeta, _collRotBox);
                            src = _collRotBox;
                        }
                        if (
                            aMaxX > x + src.min.x + COLL_OVERLAP_EPS && aMinX < x + src.max.x - COLL_OVERLAP_EPS &&
                            aMaxY > y + src.min.y + COLL_OVERLAP_EPS && aMinY < y + src.max.y - COLL_OVERLAP_EPS &&
                            aMaxZ > z + src.min.z + COLL_OVERLAP_EPS && aMinZ < z + src.max.z - COLL_OVERLAP_EPS
                        ) {
                            return true;
                        }
                    }
                }
            }
        }

        if (typeof checkExtraAABBCollision === "function" && checkExtraAABBCollision(aabb)) {
            return true;
        }

        return false;
    }

    function backOffFromEdge(aMinX, aMinY, aMinZ, aMaxX, aMaxZ, dx, dz, boxCount) {
        const checkMinY = aMinY - MAX_STEP_HEIGHT;
        const checkMaxY = aMinY - 1e-4;

        while (dx !== 0 && !hasOverlapInBuffer(aMinX + dx, checkMinY, aMinZ, aMaxX + dx, checkMaxY, aMaxZ, boxCount)) {
            if (dx < SNEAK_BACKOFF_STEP && dx >= -SNEAK_BACKOFF_STEP) dx = 0;
            else if (dx > 0) dx -= SNEAK_BACKOFF_STEP;
            else dx += SNEAK_BACKOFF_STEP;
        }

        while (dz !== 0 && !hasOverlapInBuffer(aMinX, checkMinY, aMinZ + dz, aMaxX, checkMaxY, aMaxZ + dz, boxCount)) {
            if (dz < SNEAK_BACKOFF_STEP && dz >= -SNEAK_BACKOFF_STEP) dz = 0;
            else if (dz > 0) dz -= SNEAK_BACKOFF_STEP;
            else dz += SNEAK_BACKOFF_STEP;
        }

        while (dx !== 0 && dz !== 0 && !hasOverlapInBuffer(aMinX + dx, checkMinY, aMinZ + dz, aMaxX + dx, checkMaxY, aMaxZ + dz, boxCount)) {
            if (dx < SNEAK_BACKOFF_STEP && dx >= -SNEAK_BACKOFF_STEP) dx = 0;
            else if (dx > 0) dx -= SNEAK_BACKOFF_STEP;
            else dx += SNEAK_BACKOFF_STEP;

            if (dz < SNEAK_BACKOFF_STEP && dz >= -SNEAK_BACKOFF_STEP) dz = 0;
            else if (dz > 0) dz -= SNEAK_BACKOFF_STEP;
            else dz += SNEAK_BACKOFF_STEP;
        }

        _backoffOut.dx = dx;
        _backoffOut.dz = dz;
        return _backoffOut;
    }

    function isSlimeBlockUnderPlayer() {
        const fx = Math.floor(player.position.x);
        const fy = Math.floor(player.position.y - 0.05);
        const fz = Math.floor(player.position.z);
        if (fy < 0 || fy >= CHUNK_HEIGHT) return false;
        const floorId = getVoxelAtWorld(fx, fy, fz, false);
        const floorCfg = floorId > 0 ? blockConfigFastArray[floorId] : null;
        return !!(floorCfg && floorCfg.isSlimeBlock === true);
    }

    function axisSeparatedCollisionResolve(dt) {
        const pos = player.position;
        const vel = player.velocity;
        stepStartY = pos.y;
        stepStartVelY = vel.y;
        lastHorizontalCollision = false;
        lastLandedThisStep = false;
        lastBouncedOnSlime = false;

        let dx = vel.x * dt;
        let dy = vel.y * dt;
        let dz = vel.z * dt;

        if (dx === 0 && dy === 0 && dz === 0) return;

        const aabb = getPlayerAABB(pos);
        const oMinX = aabb.min.x, oMinY = aabb.min.y, oMinZ = aabb.min.z;
        const oMaxX = aabb.max.x, oMaxY = aabb.max.y, oMaxZ = aabb.max.z;

        const flightMode = getFlightMode();
        const sneakActive = getSneakActive();
        const wasUnderwater = getWasUnderwater();
        const wasInLava = getWasInLava();
        const inFluid = wasUnderwater || wasInLava;
        const allowStep = !flightMode;
        const allowSneakGuard = sneakActive && !flightMode && player.onGround;

        const sMinX = (dx < 0 ? oMinX + dx : oMinX) - 0.05;
        const sMaxX = (dx > 0 ? oMaxX + dx : oMaxX) + 0.05;
        const sMinY = (dy < 0 ? oMinY + dy : oMinY) - (allowSneakGuard ? MAX_STEP_HEIGHT : 0) - 0.05;
        const sMaxY = (dy > 0 ? oMaxY + dy : oMaxY) + (allowStep ? MAX_STEP_HEIGHT : 0) + 0.05;
        const sMinZ = (dz < 0 ? oMinZ + dz : oMinZ) - 0.05;
        const sMaxZ = (dz > 0 ? oMaxZ + dz : oMaxZ) + 0.05;

        const boxCount = collectCollisionBoxes(sMinX, sMinY, sMinZ, sMaxX, sMaxY, sMaxZ);

        if (allowSneakGuard && (dx !== 0 || dz !== 0)) {
            const backed = backOffFromEdge(oMinX, oMinY, oMinZ, oMaxX, oMaxZ, dx, dz, boxCount);
            if (backed.dx !== dx) { dx = backed.dx; vel.x = 0; }
            if (backed.dz !== dz) { dz = backed.dz; vel.z = 0; }
        }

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

        let steppedUp = false;
        if (allowStep && (player.onGround || hitGround) && (hitX || hitZ)) {
            const upY = clipAxisY(oMinX, oMinY, oMinZ, oMaxX, oMaxY, oMaxZ, MAX_STEP_HEIGHT, boxCount);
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

        pos.x += resX;
        pos.y += resY;
        pos.z += resZ;

        const landed = hitGround || steppedUp;
        lastHorizontalCollision = hitX || hitZ;
        lastLandedThisStep = landed;
        if (hitX) vel.x = 0;
        if (hitZ) vel.z = 0;

        // Java Edition SlimeBlock#updateEntityAfterFallOn 準拠: 非スニーク落下着地で反発跳ね返り
        const bouncedOnSlime = (
            hitGround &&
            !flightMode &&
            !inFluid &&
            !sneakActive &&
            stepStartVelY < -0.15 &&
            isSlimeBlockUnderPlayer()
        );
        if (bouncedOnSlime) {
            vel.y = Math.min(2.5, -stepStartVelY);
            player.onGround = false;
            lastLandedThisStep = false;
            lastBouncedOnSlime = true;
        } else {
            if (hitGround || hitCeiling || (steppedUp && !inFluid)) vel.y = 0;
            else if (steppedUp && inFluid && vel.y < 0) vel.y = 0;
            if (landed) player.onGround = true;
        }
    }

    function isColumnBlockedForPlayer(bx, bz, minY, maxY) {
        const iy0 = Math.floor(minY + 1e-4) | 0;
        const iy1 = Math.floor(maxY - 1e-4) | 0;
        for (let y = iy0; y <= iy1; y = (y + 1) | 0) {
            if (y < 0 || y >= CHUNK_HEIGHT) continue;
            if (isCoordMovingBlock && isCoordMovingBlock(bx, y, bz)) continue;
            const rawVoxel = getVoxelAtWorld(bx, y, bz, true) | 0;
            if (rawVoxel <= 0) continue;
            const id = getRawBlockId(rawVoxel);
            const cfg = blockConfigFastArray[id];
            if (!cfg || cfg.collision === false) continue;

            const gType = cfg.geometryType;
            if (isFastFullCubeCollision(cfg)) {
                return true;
            }

            const meta = getRawLocalState(rawVoxel);
            const relBoxes = getCollisionBoxesReadOnly(gType, meta);
            const tMeta = getTransformMeta(id, meta);
            for (let j = 0, len = relBoxes.length; j < len; j++) {
                let src = relBoxes[j];
                if (tMeta !== 0) {
                    applyRotationToCollisionBox(src, tMeta, _collRotBox);
                    src = _collRotBox;
                }
                if (maxY > y + src.min.y + COLL_OVERLAP_EPS && minY < y + src.max.y - COLL_OVERLAP_EPS) {
                    return true;
                }
            }
        }
        return false;
    }

    function resolvePlayerCollision() {
        axisSeparatedCollisionResolve(PHYSICS_STEP_DT);

        if (getFlightMode()) return;

        _playerSizeTmp.h = getCurrentPlayerHeight();
        _playerSizeTmp.r = PLAYER_RADIUS - COLLISION_MARGIN;
        const aabb = getPlayerAABB(player.position, _playerSizeTmp);
        if (!checkAABBCollision(aabb)) return;

        // Java Edition LocalPlayer#moveTowardsClosestSpace 準拠:
        // 上方向(+Y)へは絶対に無理やり押し上げず、水平4方向の空き空間へ穏やかに押し出す
        const px = player.position.x;
        const pz = player.position.z;
        const bx = Math.floor(px) | 0;
        const bz = Math.floor(pz) | 0;
        const minY = aabb.min.y;
        const maxY = aabb.max.y;

        const fracX = px - bx;
        const fracZ = pz - bz;
        let bestDirX = 0;
        let bestDirZ = 0;
        let bestDist = Infinity;

        if (!isColumnBlockedForPlayer(bx - 1, bz, minY, maxY) && fracX < bestDist) {
            bestDist = fracX;
            bestDirX = -1;
            bestDirZ = 0;
        }
        if (!isColumnBlockedForPlayer(bx + 1, bz, minY, maxY) && (1.0 - fracX) < bestDist) {
            bestDist = 1.0 - fracX;
            bestDirX = 1;
            bestDirZ = 0;
        }
        if (!isColumnBlockedForPlayer(bx, bz - 1, minY, maxY) && fracZ < bestDist) {
            bestDist = fracZ;
            bestDirX = 0;
            bestDirZ = -1;
        }
        if (!isColumnBlockedForPlayer(bx, bz + 1, minY, maxY) && (1.0 - fracZ) < bestDist) {
            bestDist = 1.0 - fracZ;
            bestDirX = 0;
            bestDirZ = 1;
        }

        if (bestDirX !== 0) {
            player.velocity.x = bestDirX * 0.1;
        } else if (bestDirZ !== 0) {
            player.velocity.z = bestDirZ * 0.1;
        }
    }

    /**
     * Java Edition PistonMovingBlockEntity#moveCollidedEntities 準拠:
     * ピストンによる押し出し変位を進行先の壁・天井との衝突クリップ付きで適用する（余計なジャンプ・速度加算なし）
     */
    function pushPlayerByPiston(
        moveX, moveY, moveZ,
        ignoreX = 0x7FFFFFFF, ignoreY = 0x7FFFFFFF, ignoreZ = 0x7FFFFFFF
    ) {
        if (moveX === 0 && moveY === 0 && moveZ === 0) return;

        const pos = player.position;
        const aabb = getPlayerAABB(pos);
        const oMinX = aabb.min.x, oMinY = aabb.min.y, oMinZ = aabb.min.z;
        const oMaxX = aabb.max.x, oMaxY = aabb.max.y, oMaxZ = aabb.max.z;

        const sMinX = (moveX < 0 ? oMinX + moveX : oMinX) - 0.05;
        const sMaxX = (moveX > 0 ? oMaxX + moveX : oMaxX) + 0.05;
        const sMinY = (moveY < 0 ? oMinY + moveY : oMinY) - 0.05;
        const sMaxY = (moveY > 0 ? oMaxY + moveY : oMaxY) + 0.05;
        const sMinZ = (moveZ < 0 ? oMinZ + moveZ : oMinZ) - 0.05;
        const sMaxZ = (moveZ > 0 ? oMaxZ + moveZ : oMaxZ) + 0.05;

        const boxCount = collectCollisionBoxes(
            sMinX, sMinY, sMinZ, sMaxX, sMaxY, sMaxZ,
            ignoreX, ignoreY, ignoreZ
        );

        let rx = 0, ry = 0, rz = 0;
        if (moveY !== 0) ry = clipAxisY(oMinX, oMinY, oMinZ, oMaxX, oMaxY, oMaxZ, moveY, boxCount);
        if (moveX !== 0) rx = clipAxisX(oMinX, oMinY + ry, oMinZ, oMaxX, oMaxY + ry, oMaxZ, moveX, boxCount);
        if (moveZ !== 0) rz = clipAxisZ(oMinX + rx, oMinY + ry, oMinZ, oMaxX + rx, oMaxY + ry, oMaxZ, moveZ, boxCount);

        pos.x += rx;
        pos.y += ry;
        pos.z += rz;

        if (moveY > 0 && ry > 0) {
            if (player.velocity.y < 0) player.velocity.y = 0;
            player.onGround = true;
            lastLandedThisStep = true;
        }
    }

    // ======================================================
    // 2. 移動・重力・ハシゴ・飛行・水中物理
    // ======================================================
    /**
     * 本家 Java Edition Entity#moveRelative 準拠の水平加速加算
     * （LocalPlayer#aiStep と同じく入力に 0.98 乗算、スニーク時はさらに 0.3 乗算、長さ>1 のみ正規化）
     */
    function applyJavaMoveRelative(accel, applySneakScale = false, applyUseItemScale = false) {
        let forward = 0;
        let strafe = 0;
        if (keys["w"] || keys["arrowup"]) forward += 1;
        if (keys["s"] || keys["arrowdown"]) forward -= 1;
        if (keys["a"] || keys["arrowleft"]) strafe -= 1;
        if (keys["d"] || keys["arrowright"]) strafe += 1;

        if (forward === 0 && strafe === 0) return false;

        forward *= JAVA_INPUT_DAMPING;
        strafe *= JAVA_INPUT_DAMPING;
        if (applySneakScale) {
            forward *= JAVA_SNEAK_INPUT_MULT;
            strafe *= JAVA_SNEAK_INPUT_MULT;
        }
        if (applyUseItemScale) {
            forward *= JAVA_USE_ITEM_INPUT_MULT;
            strafe *= JAVA_USE_ITEM_INPUT_MULT;
        }

        const lenSq = forward * forward + strafe * strafe;
        if (lenSq < 1e-7) return false;

        let scale = accel;
        if (lenSq > 1.0) {
            scale /= Math.sqrt(lenSq);
        }

        const yaw = getYaw();
        const sinY = Math.sin(yaw);
        const cosY = Math.cos(yaw);
        _vForward.set(-sinY, 0, -cosY);
        _vRight.set(cosY, 0, -sinY);

        player.velocity.x += (_vForward.x * forward + _vRight.x * strafe) * scale;
        player.velocity.z += (_vForward.z * forward + _vRight.z * strafe) * scale;
        return true;
    }

    function isOnLadder() {
        _ladderSizeTmp.h = getCurrentPlayerHeight();
        _ladderSizeTmp.r = PLAYER_RADIUS;

        const aabb = getPlayerAABB(player.position, _ladderSizeTmp);
        const pMinX = aabb.min.x - 0.05, pMaxX = aabb.max.x + 0.05;
        const pMinY = aabb.min.y, pMaxY = aabb.max.y;
        const pMinZ = aabb.min.z - 0.05, pMaxZ = aabb.max.z + 0.05;

        const minX = Math.floor(pMinX) | 0;
        const maxX = Math.floor(pMaxX) | 0;
        const minY = Math.floor(pMinY) | 0;
        const maxY = Math.floor(pMaxY) | 0;
        const minZ = Math.floor(pMinZ) | 0;
        const maxZ = Math.floor(pMaxZ) | 0;

        const ladderId = BLOCK_TYPES.LADDER;
        const vineId = BLOCK_TYPES.VINE;
        const ladderBoxes = getCollisionBoxesReadOnly("ladder", 0);

        for (let y = minY; y <= maxY; y = (y + 1) | 0) {
            if (y < 0 || y >= CHUNK_HEIGHT) continue;
            for (let x = minX; x <= maxX; x = (x + 1) | 0) {
                for (let z = minZ; z <= maxZ; z = (z + 1) | 0) {
                    const voxel = getVoxelAtWorld(x, y, z, true) | 0;
                    const blockId = getRawBlockId(voxel);
                    if (vineId && blockId === vineId) return true;
                    if (blockId !== ladderId) continue;

                    const meta = getRawLocalState(voxel);
                    const tMeta = getTransformMeta(ladderId, meta);
                    for (let i = 0; i < ladderBoxes.length; i++) {
                        let box = ladderBoxes[i];
                        if (tMeta !== 0) {
                            applyRotationToCollisionBox(box, tMeta, _ladderRotBox);
                            box = _ladderRotBox;
                        }
                        if (
                            pMaxX > x + box.min.x && pMinX < x + box.max.x &&
                            pMaxY > y + box.min.y && pMinY < y + box.max.y &&
                            pMaxZ > z + box.min.z && pMinZ < z + box.max.z
                        ) {
                            return true;
                        }
                    }
                }
            }
        }
        return false;
    }

    function updateNormalPhysics() {
        const dashActive = getDashActive();
        const sneakActive = getSneakActive();
        const isUsingItem = getIsUsingItem();
        const canSprint = dashActive && !sneakActive && !isUsingItem;
        const onLadder = isOnLadder();

        pendingPhysicsMode = "normal";
        pendingOnLadder = onLadder;

        // 1. 本家 LivingEntity#aiStep: ジャンプキーを離したら連打クールダウン解除、長押し時は 10 ticks 間隔
        if (!keys[" "] && !getJumpRequest()) {
            jumpCooldown = 0;
        } else if (jumpCooldown > 0) {
            jumpCooldown--;
        }

        // 2. 本家 LivingEntity#jumpFromGround: 地上ジャンプ（travel() より先に発火）
        if ((getJumpRequest() || keys[" "]) && player.onGround && jumpCooldown === 0 && !onLadder) {
            player.velocity.y = JAVA_JUMP_VELOCITY;
            if (canSprint) {
                const yaw = getYaw();
                player.velocity.x += -Math.sin(yaw) * JAVA_SPRINT_JUMP_BOOST;
                player.velocity.z += -Math.cos(yaw) * JAVA_SPRINT_JUMP_BOOST;
            }
            jumpCooldown = 10;
            setJumpRequest(false);
        } else {
            setJumpRequest(false);
        }

        // 3. 本家 LivingEntity#travel: 移動前の onGround と足元ブロックの slipperiness から摩擦と加速度を決定
        const wasOnGround = player.onGround;
        let floorFriction = JAVA_BLOCK_FRICTION;
        let floorIsSlime = false;
        let floorIsSoulSand = false;
        if (wasOnGround) {
            const fx = Math.floor(player.position.x);
            const fy = Math.floor(player.position.y - 0.05);
            const fz = Math.floor(player.position.z);
            const floorId = getVoxelAtWorld(fx, fy, fz, false);
            const floorCfg = floorId > 0 ? blockConfigFastArray[floorId] : null;
            if (floorCfg && typeof floorCfg.slipperiness === "number") {
                floorFriction = Math.max(0.4, Math.min(0.99, floorCfg.slipperiness));
            }
            floorIsSlime = !!(floorCfg && floorCfg.isSlimeBlock === true);
            floorIsSoulSand = !!(BLOCK_TYPES.SOUL_SAND && floorId === BLOCK_TYPES.SOUL_SAND);
        }
        pendingOnSlime = floorIsSlime;
        pendingOnSoulSand = floorIsSoulSand;
        pendingGroundFriction = wasOnGround ? (floorFriction * JAVA_AIR_DRAG_XZ) : JAVA_AIR_DRAG_XZ;

        let accel;
        if (wasOnGround) {
            const moveSpeed = canSprint
                ? (JAVA_WALK_SPEED * JAVA_SPRINT_MULT)
                : JAVA_WALK_SPEED;
            accel = moveSpeed * (0.21600002 / (floorFriction * floorFriction * floorFriction));
        } else {
            accel = canSprint ? JAVA_AIR_SPRINT_ACCEL : JAVA_AIR_ACCEL;
        }

        applyJavaMoveRelative(accel, sneakActive, isUsingItem);

        // 4. 本家 LivingEntity#handleOnClimbable: ハシゴ上の速度クランプ＆スニークしがみつき
        if (onLadder) {
            player.velocity.x = Math.max(-JAVA_LADDER_MAX_XZ, Math.min(JAVA_LADDER_MAX_XZ, player.velocity.x));
            player.velocity.z = Math.max(-JAVA_LADDER_MAX_XZ, Math.min(JAVA_LADDER_MAX_XZ, player.velocity.z));
            if (player.velocity.y < JAVA_LADDER_MAX_DOWN) {
                player.velocity.y = JAVA_LADDER_MAX_DOWN;
            }
            if (sneakActive && player.velocity.y < 0) {
                player.velocity.y = 0;
            }
        }
    }

    function updateFlightPhysics() {
        const dashActive = getDashActive();
        const isUsingItem = getIsUsingItem();

        pendingPhysicsMode = "flight";
        pendingOnLadder = false;
        jumpCooldown = 0;
        setJumpRequest(false);

        // 本家 Player#travel: 水平は abilities.flyingSpeed (0.05 / ダッシュ 0.10)、アイテム使用中は0.2倍減速
        const flyAccel = (dashActive && !isUsingItem) ? (JAVA_FLY_SPEED * 2.0) : JAVA_FLY_SPEED;
        applyJavaMoveRelative(flyAccel, false, isUsingItem);

        let vertDelta = 0;
        if (keys[" "] || keys["spacebar"]) vertDelta += JAVA_FLY_VERTICAL_ACCEL;
        if (keys["shift"]) vertDelta -= JAVA_FLY_VERTICAL_ACCEL;
        player.velocity.y += vertDelta;
    }

    function updateOnGround() {
        if (lastBouncedOnSlime) {
            player.onGround = false;
            return;
        }
        // Java Edition Entity#move (verticalCollisionBelow) 準拠:
        // このTick内で段差・床に着地していれば、同一Tickの水平移動で段から滑り出しても着地扱いを維持する
        if (lastLandedThisStep) {
            player.onGround = true;
            return;
        }
        const aabb = getPlayerAABB(player.position);
        _groundProbeBox.min.set(aabb.min.x, aabb.min.y - 0.002, aabb.min.z);
        _groundProbeBox.max.set(aabb.max.x, aabb.min.y + 0.001, aabb.max.z);
        player.onGround = checkAABBCollision(_groundProbeBox);
    }

    function getFluidBlockRaw(x, y, z) {
        if (y < 0 || y >= CHUNK_HEIGHT) return 0;
        const v = getChunkBlock(x >> 4, z >> 4, x & 15, y, z & 15);
        return (v !== null && v !== undefined) ? v : getVoxelAtWorld(x, y, z, true);
    }

    function getFluidSurfaceHeight(x, y, z, targetBlockId, rawVal) {
        if (y + 1 < CHUNK_HEIGHT) {
            const aboveRaw = getFluidBlockRaw(x, y + 1, z);
            if (getRawBlockId(aboveRaw) === targetBlockId) return 1.0;
        }
        const meta = getRawLocalState(rawVal);
        if (((meta >> 3) & 1) !== 0) return 8.0 / 9.0;
        return (8 - (meta & 7)) / 9.0;
    }

    function getFluidIdAtPoint(wx, wy, wz) {
        const bx = Math.floor(wx) | 0;
        const by = Math.floor(wy) | 0;
        const bz = Math.floor(wz) | 0;
        if (by < 0 || by >= CHUNK_HEIGHT) return BLOCK_TYPES.SKY;

        const raw = getFluidBlockRaw(bx, by, bz);
        if (raw <= 0) return BLOCK_TYPES.SKY;
        const id = getRawBlockId(raw);
        if (id !== BLOCK_TYPES.WATER && id !== BLOCK_TYPES.LAVA) return BLOCK_TYPES.SKY;

        const surfY = by + getFluidSurfaceHeight(bx, by, bz, id, raw);
        return (wy < surfY) ? id : BLOCK_TYPES.SKY;
    }

    function containsAnyFluid(aabb) {
        const minX = aabb.min.x + 1e-4, maxX = aabb.max.x - 1e-4;
        const minY = aabb.min.y + 1e-4, maxY = aabb.max.y - 1e-4;
        const minZ = aabb.min.z + 1e-4, maxZ = aabb.max.z - 1e-4;

        const ix0 = Math.floor(minX) | 0, ix1 = Math.floor(maxX) | 0;
        const iy0 = Math.floor(minY) | 0, iy1 = Math.floor(maxY) | 0;
        const iz0 = Math.floor(minZ) | 0, iz1 = Math.floor(maxZ) | 0;

        for (let y = iy0; y <= iy1; y = (y + 1) | 0) {
            if (y < 0 || y >= CHUNK_HEIGHT) continue;
            for (let x = ix0; x <= ix1; x = (x + 1) | 0) {
                for (let z = iz0; z <= iz1; z = (z + 1) | 0) {
                    const raw = getFluidBlockRaw(x, y, z);
                    if (raw <= 0) continue;
                    const id = getRawBlockId(raw);
                    if (id !== BLOCK_TYPES.WATER && id !== BLOCK_TYPES.LAVA) continue;
                    const surfY = y + getFluidSurfaceHeight(x, y, z, id, raw);
                    if (minY < surfY && maxY > y) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    function computeFluidFlowAt(x, y, z, targetBlockId, myHeight, myRaw, out) {
        let fx = 0.0;
        let fy = 0.0;
        let fz = 0.0;

        for (let i = 0; i < 4; i++) {
            const dx = FLUID_FLOW_DX[i];
            const dz = FLUID_FLOW_DZ[i];
            const nx = x + dx;
            const nz = z + dz;
            const nRaw = getFluidBlockRaw(nx, y, nz);
            const nId = getRawBlockId(nRaw);

            if (nId === targetBlockId) {
                const nH = getFluidSurfaceHeight(nx, y, nz, targetBlockId, nRaw);
                const diff = myHeight - nH;
                fx += dx * diff;
                fz += dz * diff;
            } else {
                const nCfg = nId > 0 ? blockConfigFastArray[nId] : null;
                if ((!nCfg || nCfg.collision === false) && y > 0) {
                    const bRaw = getFluidBlockRaw(nx, y - 1, nz);
                    if (getRawBlockId(bRaw) === targetBlockId) {
                        const bH = getFluidSurfaceHeight(nx, y - 1, nz, targetBlockId, bRaw);
                        const diff = myHeight - (bH - (8.0 / 9.0));
                        fx += dx * diff;
                        fz += dz * diff;
                    }
                }
            }
        }

        if (((getRawLocalState(myRaw) >> 3) & 1) !== 0) {
            let nearSolid = false;
            for (let i = 0; i < 4; i++) {
                const nx = x + FLUID_FLOW_DX[i];
                const nz = z + FLUID_FLOW_DZ[i];
                const id0 = getRawBlockId(getFluidBlockRaw(nx, y, nz));
                const id1 = getRawBlockId(getFluidBlockRaw(nx, y + 1, nz));
                const c0 = id0 > 0 ? blockConfigFastArray[id0] : null;
                const c1 = id1 > 0 ? blockConfigFastArray[id1] : null;
                if ((c0 && c0.collision !== false) || (c1 && c1.collision !== false)) {
                    nearSolid = true;
                    break;
                }
            }
            if (nearSolid) {
                const hLen = Math.hypot(fx, fz);
                if (hLen > 1e-6) {
                    fx /= hLen;
                    fz /= hLen;
                }
                fy -= 6.0;
            }
        }

        const len = Math.hypot(fx, fy, fz);
        if (len > 1e-6) {
            out.x = fx / len;
            out.y = fy / len;
            out.z = fz / len;
        } else {
            out.x = 0;
            out.y = 0;
            out.z = 0;
        }
    }

    /**
     * Java Edition Entity#updateFluidHeightAndDoFluidPushing 完全準拠
     * - AABB を 0.001 縮小して実水位と交差判定
     * - 飛行中でなければ水流・溶岩流の押し流しベクトルを velocity へ加算
     */
    function updateFluidHeightAndPush(targetBlockId, pushScale) {
        if (!targetBlockId) return 0;
        const aabb = getPlayerAABB();
        const minX = aabb.min.x + 0.001, maxX = aabb.max.x - 0.001;
        const minY = aabb.min.y + 0.001, maxY = aabb.max.y - 0.001;
        const minZ = aabb.min.z + 0.001, maxZ = aabb.max.z - 0.001;

        const ix0 = Math.floor(minX) | 0, ix1 = Math.floor(maxX) | 0;
        const iy0 = Math.floor(minY) | 0, iy1 = Math.floor(maxY) | 0;
        const iz0 = Math.floor(minZ) | 0, iz1 = Math.floor(maxZ) | 0;

        let maxFluidH = 0;
        let found = false;
        let pushX = 0, pushY = 0, pushZ = 0;
        let pushCount = 0;
        const canPush = !getFlightMode();

        for (let y = iy0; y <= iy1; y = (y + 1) | 0) {
            if (y < 0 || y >= CHUNK_HEIGHT) continue;
            for (let x = ix0; x <= ix1; x = (x + 1) | 0) {
                for (let z = iz0; z <= iz1; z = (z + 1) | 0) {
                    const raw = getFluidBlockRaw(x, y, z);
                    if (raw <= 0 || getRawBlockId(raw) !== targetBlockId) continue;

                    const cellH = getFluidSurfaceHeight(x, y, z, targetBlockId, raw);
                    const surfY = y + cellH;
                    if (surfY < minY) continue;

                    found = true;
                    const overlapH = surfY - minY;
                    if (overlapH > maxFluidH) maxFluidH = overlapH;

                    if (canPush) {
                        computeFluidFlowAt(x, y, z, targetBlockId, cellH, raw, _flowVecOut);
                        const weight = (overlapH < 0.4) ? overlapH : 1.0;
                        pushX += _flowVecOut.x * weight;
                        pushY += _flowVecOut.y * weight;
                        pushZ += _flowVecOut.z * weight;
                        pushCount++;
                    }
                }
            }
        }

        if (found && canPush && pushCount > 0) {
            const len = Math.hypot(pushX, pushY, pushZ);
            if (len > 1e-6) {
                const inv = (1.0 / pushCount) * pushScale;
                player.velocity.x += pushX * inv;
                player.velocity.y += pushY * inv;
                player.velocity.z += pushZ * inv;
            }
        }

        return found ? maxFluidH : 0;
    }

    function isPlayerEntireBodyInWater() {
        waterFluidHeight = updateFluidHeightAndPush(BLOCK_TYPES.WATER, JAVA_WATER_PUSH_SCALE);
        return waterFluidHeight > 0;
    }

    function isPlayerInLava() {
        const pushScale = (getDimension() === "nether") ? JAVA_NETHER_LAVA_PUSH_SCALE : JAVA_LAVA_PUSH_SCALE;
        lavaFluidHeight = updateFluidHeightAndPush(BLOCK_TYPES.LAVA, pushScale);
        return lavaFluidHeight > 0;
    }

    function isFreeForFluidExit(dx, dy, dz) {
        const aabb = getPlayerAABB(player.position);
        _fluidFreeBox.min.set(aabb.min.x + dx, aabb.min.y + dy, aabb.min.z + dz);
        _fluidFreeBox.max.set(aabb.max.x + dx, aabb.max.y + dy, aabb.max.z + dz);
        return !checkAABBCollision(_fluidFreeBox) && !containsAnyFluid(_fluidFreeBox);
    }

    function stepFluidVerticalInput(fluidHeight, swimUpAccel, sneakActive) {
        // 本家 LivingEntity#aiStep: 深水(>0.4)または浮遊中は swim up(+0.04)、浅瀬(<=0.4)接地中は通常ジャンプ(0.42)
        if (!keys[" "] && !getJumpRequest()) {
            jumpCooldown = 0;
        } else if (jumpCooldown > 0) {
            jumpCooldown--;
        }

        if (keys[" "] || getJumpRequest()) {
            if (!player.onGround || fluidHeight > JAVA_FLUID_JUMP_THRESHOLD) {
                player.velocity.y += swimUpAccel;
            } else if (jumpCooldown === 0) {
                player.velocity.y = JAVA_JUMP_VELOCITY;
                jumpCooldown = 10;
            }
        } else if (keys["shift"] || sneakActive) {
            player.velocity.y -= swimUpAccel;
        }
        setJumpRequest(false);
    }

    function updateUnderwaterPhysics() {
        const dashActive = getDashActive();
        const sneakActive = getSneakActive();
        const isUsingItem = getIsUsingItem();

        pendingPhysicsMode = "water";
        pendingOnLadder = isOnLadder();
        pendingWaterSprint = dashActive && !sneakActive && !isUsingItem;

        stepFluidVerticalInput(waterFluidHeight, JAVA_WATER_SWIM_UP, sneakActive);

        // 本家 LivingEntity#travel (水中): 水平加速 0.02
        applyJavaMoveRelative(JAVA_WATER_ACCEL, false, isUsingItem);

        if (pendingWaterSprint && waterFluidHeight > JAVA_FLUID_JUMP_THRESHOLD && (keys["w"] || keys["arrowup"])) {
            camera.getWorldDirection(_swimLookDir);
            player.velocity.y += _swimLookDir.y * 0.024;
        }
    }

    function updateLavaPhysics() {
        const sneakActive = getSneakActive();
        const isUsingItem = getIsUsingItem();

        pendingPhysicsMode = "lava";
        pendingOnLadder = isOnLadder();
        pendingWaterSprint = false;

        stepFluidVerticalInput(lavaFluidHeight, JAVA_LAVA_SWIM_UP, sneakActive);

        // 本家 LivingEntity#travel (溶岩内): 水平加速 0.02、ダッシュ泳ぎなし
        applyJavaMoveRelative(JAVA_LAVA_ACCEL, false, isUsingItem);
    }

    /**
     * 本家 Java Edition の移動後フェーズ（重力・摩擦・空気抵抗・飛行ドラッグ・ハシゴ登り・岸上がり・ゼロカット）
     */
    function applyFluidFallingGravity(vel, gravity = JAVA_WATER_GRAVITY) {
        // 本家 LivingEntity#getFluidFallingAdjustedMovement
        let nextVy = vel.y - gravity;
        if (stepStartVelY <= 0 && Math.abs(vel.y) >= JAVA_VELOCITY_EPSILON && Math.abs(nextVy) < JAVA_VELOCITY_EPSILON) {
            nextVy = -JAVA_VELOCITY_EPSILON;
        }
        vel.y = nextVy;
    }

    function applyPostMovePhysics() {
        const vel = player.velocity;

        if (pendingPhysicsMode === "flight") {
            vel.x *= JAVA_AIR_DRAG_XZ;
            vel.z *= JAVA_AIR_DRAG_XZ;
            vel.y *= JAVA_FLY_VERTICAL_DRAG;
        } else if (pendingPhysicsMode === "water") {
            if (lastHorizontalCollision && pendingOnLadder) {
                vel.y = JAVA_LADDER_CLIMB_Y;
            }
            const dragXZ = pendingWaterSprint ? JAVA_WATER_SPRINT_DRAG : JAVA_WATER_DRAG;
            vel.x *= dragXZ;
            vel.z *= dragXZ;
            vel.y *= JAVA_WATER_DRAG;

            if (!pendingWaterSprint) {
                applyFluidFallingGravity(vel);
            }

            // 本家 LivingEntity#travel: 水平衝突かつ +0.6 上方が非衝突＆非液体なら 0.3 で岸へ跳び上がる
            if (lastHorizontalCollision && isFreeForFluidExit(vel.x, vel.y + 0.6 - player.position.y + stepStartY, vel.z)) {
                vel.y = JAVA_WATER_EXIT_BOOST;
            }
        } else if (pendingPhysicsMode === "lava") {
            if (lastHorizontalCollision && pendingOnLadder) {
                vel.y = JAVA_LADDER_CLIMB_Y;
            }
            // 本家 LivingEntity#travel (溶岩): 浅瀬(<=0.4)は垂直ドラッグ0.8＋緩降下、深部(>0.4)は全軸0.5
            if (lavaFluidHeight <= JAVA_FLUID_JUMP_THRESHOLD) {
                vel.x *= JAVA_LAVA_DRAG;
                vel.y *= JAVA_WATER_DRAG;
                vel.z *= JAVA_LAVA_DRAG;
                applyFluidFallingGravity(vel, JAVA_LAVA_GRAVITY);
            } else {
                vel.x *= JAVA_LAVA_DRAG;
                vel.y *= JAVA_LAVA_DRAG;
                vel.z *= JAVA_LAVA_DRAG;
                vel.y -= JAVA_LAVA_GRAVITY;
            }

            if (lastHorizontalCollision && isFreeForFluidExit(vel.x, vel.y + 0.6 - player.position.y + stepStartY, vel.z)) {
                vel.y = JAVA_WATER_EXIT_BOOST;
            }
        } else {
            // 通常モード（地上・空中・ハシゴ）
            if (pendingOnLadder && (lastHorizontalCollision || keys[" "])) {
                vel.y = JAVA_LADDER_CLIMB_Y;
            }

            vel.y = (vel.y - JAVA_GRAVITY) * JAVA_AIR_DRAG_Y;
            if (pendingOnLadder && getSneakActive() && vel.y < 0) {
                vel.y = 0;
            }

            vel.x *= pendingGroundFriction;
            vel.z *= pendingGroundFriction;
            // Java Edition SlimeBlock#stepOn 準拠: スライムブロック上の歩行を粘着減速
            if (pendingOnSlime && !lastBouncedOnSlime && !getSneakActive() && Math.abs(vel.y) < 0.1) {
                const slimeSlow = 0.55 + Math.abs(vel.y) * 0.2;
                vel.x *= slimeSlow;
                vel.z *= slimeSlow;
            }
            // Java Edition BlockSoulSand#onEntityCollidedWithBlock 準拠: ソウルサンド上の歩行を0.4倍減速
            if (pendingOnSoulSand) {
                vel.x *= 0.4;
                vel.z *= 0.4;
            }
        }

        // 本家 LivingEntity#aiStep: 0.003 未満の微小速度をゼロカット
        if (Math.abs(vel.x) < JAVA_VELOCITY_EPSILON) vel.x = 0;
        if (Math.abs(vel.y) < JAVA_VELOCITY_EPSILON) vel.y = 0;
        if (Math.abs(vel.z) < JAVA_VELOCITY_EPSILON) vel.z = 0;
    }

    // ======================================================
    // 3. 統一ゼロGC ボクセルレイキャスト (3D DDA ＋ Slab法)
    // ======================================================
    function rayIntersectVoxelBoxes(ox, oy, oz, dx, dy, dz, bx, by, bz, blockId, metadata, maxDistance, stepNx, stepNy, stepNz, outResult) {
        const boxes = (blockId === BLOCK_TYPES.REDSTONE_WIRE && typeof getWireConnectionMask === "function")
            ? getWireSelectionBoxesReadOnly(getWireConnectionMask(bx, by, bz))
            : getSelectionBoxesReadOnly(blockId, metadata);
        const len = boxes.length;
        const tMeta = getTransformMeta(blockId, metadata);

        const EPS_DIR = 1e-8;
        let bestT = maxDistance + 1.0;
        let bestNx = 0, bestNy = 0, bestNz = 0;
        let found = false;

        for (let i = 0; i < len; i++) {
            let box = boxes[i];
            if (tMeta !== 0) {
                applyRotationToCollisionBox(box, tMeta, _rayRotatedBoxTmp);
                box = _rayRotatedBoxTmp;
            }

            const minX = bx + box.min.x, maxX = bx + box.max.x;
            const minY = by + box.min.y, maxY = by + box.max.y;
            const minZ = bz + box.min.z, maxZ = bz + box.max.z;

            let tMinX, tMaxX, nxX;
            if (dx > EPS_DIR || dx < -EPS_DIR) {
                const invX = 1.0 / dx;
                const t1 = (minX - ox) * invX;
                const t2 = (maxX - ox) * invX;
                if (t1 <= t2) { tMinX = t1; tMaxX = t2; nxX = -1; }
                else { tMinX = t2; tMaxX = t1; nxX = 1; }
            } else {
                if (ox < minX || ox > maxX) continue;
                tMinX = -Infinity; tMaxX = Infinity; nxX = 0;
            }

            let tMinY, tMaxY, nyY;
            if (dy > EPS_DIR || dy < -EPS_DIR) {
                const invY = 1.0 / dy;
                const t1 = (minY - oy) * invY;
                const t2 = (maxY - oy) * invY;
                if (t1 <= t2) { tMinY = t1; tMaxY = t2; nyY = -1; }
                else { tMinY = t2; tMaxY = t1; nyY = 1; }
            } else {
                if (oy < minY || oy > maxY) continue;
                tMinY = -Infinity; tMaxY = Infinity; nyY = 0;
            }

            let tMinZ, tMaxZ, nzZ;
            if (dz > EPS_DIR || dz < -EPS_DIR) {
                const invZ = 1.0 / dz;
                const t1 = (minZ - oz) * invZ;
                const t2 = (maxZ - oz) * invZ;
                if (t1 <= t2) { tMinZ = t1; tMaxZ = t2; nzZ = -1; }
                else { tMinZ = t2; tMaxZ = t1; nzZ = 1; }
            } else {
                if (oz < minZ || oz > maxZ) continue;
                tMinZ = -Infinity; tMaxZ = Infinity; nzZ = 0;
            }

            let tEnter = tMinX;
            let hitNx = nxX, hitNy = 0, hitNz = 0;
            if (tMinY > tEnter) {
                tEnter = tMinY;
                hitNx = 0; hitNy = nyY; hitNz = 0;
            }
            if (tMinZ > tEnter) {
                tEnter = tMinZ;
                hitNx = 0; hitNy = 0; hitNz = nzZ;
            }

            const tExit = tMaxX < tMaxY ? (tMaxX < tMaxZ ? tMaxX : tMaxZ) : (tMaxY < tMaxZ ? tMaxY : tMaxZ);
            if (tExit < 0.0 || tEnter > tExit || tEnter > maxDistance) continue;

            let tHit = tEnter;
            if (tHit < 0.0) {
                tHit = 0.0;
                if (stepNx !== 0 || stepNy !== 0 || stepNz !== 0) {
                    hitNx = stepNx; hitNy = stepNy; hitNz = stepNz;
                } else {
                    const ax = Math.abs(dx), ay = Math.abs(dy), az = Math.abs(dz);
                    if (ax >= ay && ax >= az) { hitNx = dx > 0 ? -1 : 1; hitNy = 0; hitNz = 0; }
                    else if (ay >= ax && ay >= az) { hitNx = 0; hitNy = dy > 0 ? -1 : 1; hitNz = 0; }
                    else { hitNx = 0; hitNy = 0; hitNz = dz > 0 ? -1 : 1; }
                }
            }

            if (tHit < bestT) {
                bestT = tHit;
                bestNx = hitNx;
                bestNy = hitNy;
                bestNz = hitNz;
                found = true;
            }
        }

        if (!found || bestT > maxDistance) return false;

        outResult.distance = bestT;
        outResult.normal.set(bestNx, bestNy, bestNz);
        outResult.point.set(ox + dx * bestT, oy + dy * bestT, oz + dz * bestT);
        return true;
    }

    function raycastVoxel(origin, dir, maxDistance, includeWater = false, outResult = _sharedRaycastHit) {
        outResult.hit = false;

        const ox = origin.x, oy = origin.y, oz = origin.z;
        const dx = dir.x, dy = dir.y, dz = dir.z;
        if ((dx * dx + dy * dy + dz * dz) < 1e-12) return null;

        let x = Math.floor(ox);
        let y = Math.floor(oy);
        let z = Math.floor(oz);

        const EPS_DIR = 1e-8;
        let stepX = 0, tDeltaX = Infinity, tMaxX = Infinity;
        if (dx > EPS_DIR) {
            stepX = 1;
            tDeltaX = 1.0 / dx;
            tMaxX = (x + 1.0 - ox) * tDeltaX;
        } else if (dx < -EPS_DIR) {
            stepX = -1;
            tDeltaX = -1.0 / dx;
            tMaxX = (ox - x) * tDeltaX;
        }

        let stepY = 0, tDeltaY = Infinity, tMaxY = Infinity;
        if (dy > EPS_DIR) {
            stepY = 1;
            tDeltaY = 1.0 / dy;
            tMaxY = (y + 1.0 - oy) * tDeltaY;
        } else if (dy < -EPS_DIR) {
            stepY = -1;
            tDeltaY = -1.0 / dy;
            tMaxY = (oy - y) * tDeltaY;
        }

        let stepZ = 0, tDeltaZ = Infinity, tMaxZ = Infinity;
        if (dz > EPS_DIR) {
            stepZ = 1;
            tDeltaZ = 1.0 / dz;
            tMaxZ = (z + 1.0 - oz) * tDeltaZ;
        } else if (dz < -EPS_DIR) {
            stepZ = -1;
            tDeltaZ = -1.0 / dz;
            tMaxZ = (oz - z) * tDeltaZ;
        }

        let tCurrent = 0.0;
        let stepNx = 0, stepNy = 0, stepNz = 0;
        const maxSteps = Math.ceil(maxDistance * 3) + 4;

        for (let step = 0; step < maxSteps; step++) {
            if (tCurrent > maxDistance) break;

            if (y >= 0 && y < CHUNK_HEIGHT && !(isCoordMovingBlock && isCoordMovingBlock(x, y, z))) {
                const rawVoxel = getVoxelAtWorld(x, y, z, true);
                const blockId = getRawBlockId(rawVoxel);

                if (blockId !== BLOCK_TYPES.SKY) {
                    const conf = blockConfigFastArray[blockId];
                    const isWaterTarget = includeWater && conf && conf.geometryType === "water";

                    if (conf && (conf.targetblock !== false || isWaterTarget)) {
                        const meta = getRawLocalState(rawVoxel);
                        if (rayIntersectVoxelBoxes(
                            ox, oy, oz, dx, dy, dz,
                            x, y, z, blockId, meta,
                            maxDistance, stepNx, stepNy, stepNz, outResult
                        )) {
                            outResult.hit = true;
                            outResult.x = x;
                            outResult.y = y;
                            outResult.z = z;
                            outResult.rawVoxel = rawVoxel;
                            outResult.blockId = blockId;
                            outResult.metadata = meta;
                            return outResult;
                        }
                    }
                }
            }

            if (tMaxX < tMaxY) {
                if (tMaxX < tMaxZ) {
                    tCurrent = tMaxX;
                    x += stepX;
                    tMaxX += tDeltaX;
                    stepNx = -stepX; stepNy = 0; stepNz = 0;
                } else {
                    tCurrent = tMaxZ;
                    z += stepZ;
                    tMaxZ += tDeltaZ;
                    stepNx = 0; stepNy = 0; stepNz = -stepZ;
                }
            } else {
                if (tMaxY < tMaxZ) {
                    tCurrent = tMaxY;
                    y += stepY;
                    tMaxY += tDeltaY;
                    stepNx = 0; stepNy = -stepY; stepNz = 0;
                } else {
                    tCurrent = tMaxZ;
                    z += stepZ;
                    tMaxZ += tDeltaZ;
                    stepNx = 0; stepNy = 0; stepNz = -stepZ;
                }
            }
        }

        return null;
    }

    function getTargetBlockByDDA(maxDistance, includeWater = false) {
        camera.getWorldDirection(_rayDirTmp);
        return raycastVoxel(camera.position, _rayDirTmp, maxDistance, includeWater);
    }

    return {
        getCurrentPlayerHeight,
        getPlayerAABB,
        checkAABBCollision,
        resolvePlayerCollision,
        pushPlayerByPiston,
        updateNormalPhysics,
        updateFlightPhysics,
        updateOnGround,
        isOnLadder,
        isOnSlimeBlock: isSlimeBlockUnderPlayer,
        didBounceOnSlime: () => lastBouncedOnSlime,
        isPlayerEntireBodyInWater,
        isPlayerInLava,
        getFluidIdAtPoint,
        updateUnderwaterPhysics,
        updateLavaPhysics,
        applyPostMovePhysics,
        raycastVoxel,
        getTargetBlockByDDA,
        reset() {
            jumpCooldown = 0;
            lastHorizontalCollision = false;
            lastLandedThisStep = false;
            lastBouncedOnSlime = false;
            pendingPhysicsMode = "normal";
            pendingGroundFriction = JAVA_AIR_DRAG_XZ;
            pendingOnLadder = false;
            pendingOnSlime = false;
            pendingOnSoulSand = false;
            pendingWaterSprint = false;
            stepStartY = 0;
            stepStartVelY = 0;
            waterFluidHeight = 0;
            lavaFluidHeight = 0;
        }
    };
}