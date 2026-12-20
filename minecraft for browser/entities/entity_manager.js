"use strict";
import * as THREE from '../build/three.module.js';
import { getRawBlockId, getRawLocalState, getTransformMeta } from '../blockstate.js';
import { getCollisionBoxesReadOnly, applyRotationToCollisionBox } from '../blocks.js';
import { MOB_TYPES, SHEEP_COLORS, rollNaturalSheepColor, getMobDefinition, listMobTypes, createMobMesh, disposeMobMesh } from './mob_registry.js';
import { createEntityShadowRenderer } from './entity_shadows.js';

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
const MAX_ENTITIES = 256;
const PLAYER_COLLISION_RADIUS = 0.3;
const ENTITY_PUSH_STRENGTH = 0.08;        // Java Edition Entity#push (0.05 x 相互2回相当)

// Java Edition / Beta 1.8 NaturalSpawner ＆ Mob#checkDespawn 準拠定数
const SPAWN_MIN_DIST = 24.0;
const SPAWN_MIN_DIST_SQ = SPAWN_MIN_DIST * SPAWN_MIN_DIST;
const SPAWN_MAX_DIST = 112.0;
const DESPAWN_RANDOM_DIST_SQ = 32.0 * 32.0;
const DESPAWN_INSTANT_DIST_SQ = 128.0 * 128.0;
const DESPAWN_IDLE_THRESHOLD_TICKS = 600; // 30秒 (20TPS)
const MOB_CAP_MONSTER = 32;
const MOB_CAP_CREATURE = 24;
const MOB_CAP_CREATURE_TOTAL = 40;          // ワールド全体で同時に保持する動物上限
const CREATURE_CAP_RADIUS_SQ = 96.0 * 96.0; // プレイヤー周囲96m内の動物密度でキャップ判定
const CREATURE_CLEANUP_DIST_SQ = 144.0 * 144.0; // 144m超の未保護野生動物を整理
const ENTITY_RENDER_MAX_DIST = 48.0;        // 高高度・遠方モブの過剰Draw callsを抑える実用描画距離 (48m)
const MONSTER_SPAWN_INTERVAL = 4;           // 4 ticks (0.2秒) ごとに敵湧き抽選
const CREATURE_SPAWN_INTERVAL = 40;         // 40 ticks (2秒) ごとに動物湧き抽選

// エンティティ視錐台カリング＆モブ固有アニメーション用再利用オブジェクト（ゼロGC）
const _entFrustum = new THREE.Frustum();
const _entProjScreenMat = new THREE.Matrix4();
const _entCullSphere = new THREE.Sphere();
const _mobAnimCtx = {
    ent: null,
    t: 0,
    isRiding: false,
    limbSwing: 0,
    limbSwingAmount: 0,
    ageInTicks: 0,
    legAngle: 0
};

// Java Edition WalkNodeEvaluator / MoveControl / LookControl / BodyRotationControl 定数
const NODE_BLOCKED = 0;
const NODE_WATER = 1;
const NODE_DANGER = 2;      // 溶岩・炎・サボテン隣接8マス (DANGER_FIRE / DANGER_OTHER)
const NODE_LEAVES = 3;      // 葉ブロック上 (通行可だが高コスト・散歩先除外)
const NODE_WALKABLE = 4;
const MAX_HEAD_YAW_OFFSET = 75 * (Math.PI / 180);   // BodyRotationControl: ±75°
const MAX_HEAD_PITCH = 40 * (Math.PI / 180);        // Mob#getMaxHeadXRot: ±40°
const HEAD_TURN_SPEED = 10 * (Math.PI / 180);       // 停止時 LookControl: 10°/tick
const MOVE_HEAD_TURN_SPEED = 20 * (Math.PI / 180);  // 移動時の頭追従: 20°/tick
const MOVE_YAW_TURN_SPEED = 24 * (Math.PI / 180);   // 移動方向の旋回上限: 24°/tick
const BODY_TURN_LERP = 0.3;                         // Java Edition LivingEntity#tickHeadTurn 準拠 (残差30%)
const BODY_TURN_MAX_SPEED = 16 * (Math.PI / 180);   // 描画胴体の最大回転速度: 16°/tick
const PLAYER_EYE_HEIGHT = 1.62;

// 0..3: 東西南北 (コスト1.0) / 4..7: 斜め4方向 (コスト√2)
const PATH_DIR_DX = [1, -1, 0, 0, 1, 1, -1, -1];
const PATH_DIR_DZ = [0, 0, 1, -1, 1, -1, 1, -1];
const PATH_DIR_COST = [1.0, 1.0, 1.0, 1.0, 1.41421356, 1.41421356, 1.41421356, 1.41421356];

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
        isEntitySectionVisible = null,
        getWorldBlockIdLoaded,
        getWorldRawLoaded = null,
        blockConfigFastArray,
        getWorldLightCell = null,
        getSkyLightFactor = () => 1.0,
        isRainingAt = () => false,
        isPrecipitationAt = () => false,
        isThundering = () => false,
        getLightBrightnessAt = () => 1.0,
        getLightColorAt = null,
        getPlayerPosition = () => null,
        getPlayerVelocity = () => null,
        getPlayerHeight = () => 1.8,
        getHeldItemKey = () => "",
        isPlayerPushable = () => true,
        getRenderDistance = () => 6,
        isNaturalSpawningEnabled = () => true,
        isPlayerTargetable = () => false,
        onMessage = null,
        onDamagePlayer = null,
        onMobExplode = null,
        onMobDrop = null,
        onMobXp = null,
        onPickupArrow = null,
        onSheepEatGrass = null,
        onProjectileTouchBlock = null,
        onTeleportPlayer = null,
        getStrongholdTarget = null,
        getFireAnimationTexture = null,
        spawnEffectParticle = null,
        getSpawners = null,
        getSoundEngine = null
    } = deps;

    const playSfx = (eventId, opts = null) => {
        const se = typeof getSoundEngine === "function" ? getSoundEngine() : null;
        if (se) se.play(eventId, opts);
    };
    const playMobSfx = (mobType, action, x, y, z, extra = null) => {
        const se = typeof getSoundEngine === "function" ? getSoundEngine() : null;
        if (se) se.playMobSound(mobType, action, x, y, z, extra);
    };

    const entities = [];
    const projectiles = [];
    const entitiesByUuid = new Map();  // O(1) UUID 参照 (ボート・トロッコ・釣り・反撃AI共用)
    const entitiesByChunk = new Map(); // Java Edition EntitySectionStorage 準拠: Map<chunkKey, Array<Entity>>
    const spawnerVisuals = new Map();  // Map<blockKey, { mobType, mesh, lastLightCell, lastSkyQ }>
    const _activeSpawnerKeys = new Set();
    const shadowRenderer = createEntityShadowRenderer({
        scene,
        chunkHeight,
        isChunkLoaded,
        getWorldBlockIdLoaded,
        blockConfigFastArray,
        getBlockTopY,
        getBlockBottomY,
        getLightBrightnessAt
    });
    const MAX_MOB_HALF_WIDTH = 0.85;   // 最大モブ(Spider width=1.4 -> 半径0.7) + 余裕
    let nextEntityRuntimeId = 1;
    const _entLightRgb = { r: 1.0, g: 1.0, b: 1.0 };

    function encodeEntityChunkKey(cx, cz) {
        return ((cx & 0xFFFF) << 16) | (cz & 0xFFFF);
    }

    function addToEntityChunkIndex(ent) {
        const cKey = encodeEntityChunkKey(Math.floor(ent.x) >> 4, Math.floor(ent.z) >> 4);
        ent._chunkKey = cKey;
        let bucket = entitiesByChunk.get(cKey);
        if (!bucket) {
            bucket = [];
            entitiesByChunk.set(cKey, bucket);
        }
        bucket.push(ent);
    }

    function removeFromEntityChunkIndex(ent) {
        const cKey = ent._chunkKey;
        if (cKey === undefined) return;
        const bucket = entitiesByChunk.get(cKey);
        if (bucket) {
            const idx = bucket.indexOf(ent);
            if (idx !== -1) {
                bucket[idx] = bucket[bucket.length - 1];
                bucket.pop();
            }
            if (bucket.length === 0) {
                entitiesByChunk.delete(cKey);
            }
        }
        ent._chunkKey = undefined;
    }

    function syncEntityChunkIndex(ent) {
        const nextKey = encodeEntityChunkKey(Math.floor(ent.x) >> 4, Math.floor(ent.z) >> 4);
        if (ent._chunkKey === nextKey) return;
        removeFromEntityChunkIndex(ent);
        ent._chunkKey = nextKey;
        let bucket = entitiesByChunk.get(nextKey);
        if (!bucket) {
            bucket = [];
            entitiesByChunk.set(nextKey, bucket);
        }
        bucket.push(ent);
    }

    // A* 経路探索用 固定長再利用バッファ（文字列キー・Map・Set・ノード生成を完全ゼロ化）
    const PF_HALF_XZ = 23;
    const PF_SPAN_XZ = PF_HALF_XZ * 2 + 1; // 47
    const PF_HALF_Y = 16;
    const PF_SPAN_Y = 32;
    const PF_CELLS = PF_SPAN_XZ * PF_SPAN_XZ * PF_SPAN_Y; // 70,688
    const PF_HEAP_CAP = 4096;
    const _pfStamp = new Uint32Array(PF_CELLS);
    const _pfState = new Uint8Array(PF_CELLS); // 1: open, 2: closed
    const _pfG = new Float32Array(PF_CELLS);
    const _pfParent = new Int32Array(PF_CELLS);
    const _pfHeapIdx = new Int32Array(PF_HEAP_CAP);
    const _pfHeapF = new Float32Array(PF_HEAP_CAP);
    let _pfStampVal = 1;

    function sampleEntityLightRgb(wx, wy, wz) {
        if (typeof getLightColorAt === "function") {
            return getLightColorAt(wx, wy, wz, _entLightRgb);
        }
        const lit = getLightBrightnessAt(wx, wy, wz) * 0.85;
        _entLightRgb.r = lit;
        _entLightRgb.g = lit;
        _entLightRgb.b = lit;
        return _entLightRgb;
    }
    let monsterSpawnTimer = 20;
    let creatureSpawnTimer = 40;
    let pathExpandBudgetUsed = 0;
    const MAX_PATH_EXPAND_PER_TICK = 1200;

    // ======================================================
    // Java Edition ArrowRenderer.java 準拠 矢エンティティモデル＆テクスチャ
    // - 長さ 16px x 幅 5px の十字交差プレーン2枚 (45° / -45°) ＋ 後端羽根断面 5x5px
    // - テクスチャ未配置時は 32x32 本家配色ドット絵を Canvas 自動生成
    // ======================================================
    function createFallbackArrowTexture() {
        const canvas = document.createElement("canvas");
        canvas.width = 32;
        canvas.height = 32;
        const ctx = canvas.getContext("2d");
        ctx.imageSmoothingEnabled = false;
        ctx.clearRect(0, 0, 32, 32);

        const px = (x, y, c) => { ctx.fillStyle = c; ctx.fillRect(x, y, 1, 1); };
        const featherLight = "#e6e6e6";
        const featherShade = "#c6c6c6";
        const woodMain = "#8a6234";
        const woodDark = "#6b4922";
        const tipLight = "#d8d8d8";
        const tipMid = "#9a9a9a";
        const tipDark = "#666666";

        // 側面 UV (0..15, 0..4): 左(x=0)=後端羽根 -> 右(x=15)=鉄の矢じり
        for (let x = 0; x <= 3; x++) {
            px(x, 0, x === 0 ? featherShade : featherLight);
            px(x, 1, x === 1 ? featherLight : featherShade);
            px(x, 3, x === 1 ? featherLight : featherShade);
            px(x, 4, x === 0 ? featherShade : featherLight);
        }
        px(4, 1, featherLight);
        px(4, 3, featherLight);

        // 木軸 (y=2, x=1..12)
        for (let x = 1; x <= 12; x++) {
            px(x, 2, (x & 1) === 0 ? woodMain : woodDark);
        }

        // 鉄の矢じり (x=12..15)
        px(12, 1, tipDark); px(12, 3, tipDark);
        px(13, 1, tipMid); px(13, 2, tipMid); px(13, 3, tipMid);
        px(14, 1, tipLight); px(14, 2, tipLight); px(14, 3, tipLight);
        px(15, 2, tipLight);

        // 後端羽根断面 UV (0..4, 5..9)
        for (let i = 0; i < 5; i++) {
            px(2, 5 + i, i === 2 ? woodMain : (i === 0 || i === 4 ? featherShade : featherLight));
            px(i, 7, i === 2 ? woodMain : (i === 0 || i === 4 ? featherShade : featherLight));
        }
        px(1, 6, featherShade); px(3, 6, featherShade);
        px(1, 8, featherShade); px(3, 8, featherShade);

        const tex = new THREE.CanvasTexture(canvas);
        tex.magFilter = THREE.NearestFilter;
        tex.minFilter = THREE.NearestFilter;
        tex.generateMipmaps = false;
        tex.wrapS = THREE.ClampToEdgeWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.needsUpdate = true;
        return tex;
    }

    function buildJavaArrowGeometry() {
        // Java Edition: scale = 0.05625 (16px = 0.90ブロック, 5px = 0.28125ブロック)
        const s = 0.05625;
        const halfLen = 8.0 * s;     // 0.45 (+Z=先端, -Z=後端)
        const halfW = 2.5 * s;       // 0.140625
        const capZ = -7.0 * s;       // 後端から 1px 内側の羽根断面位置
        const d = halfW * Math.SQRT1_2;

        // 32x32 テクスチャ UV (Three.js は下原点なので v = 1 - py/32)
        const uS0 = 0.0 / 32.0, uS1 = 16.0 / 32.0;
        const vS0 = 1.0 - 5.0 / 32.0, vS1 = 1.0 - 0.0 / 32.0;
        const uC0 = 0.0 / 32.0, uC1 = 5.0 / 32.0;
        const vC0 = 1.0 - 10.0 / 32.0, vC1 = 1.0 - 5.0 / 32.0;

        const pos = [];
        const uv = [];
        const idx = [];
        let vBase = 0;

        const pushQuad = (ax, ay, az, au, av, bx, by, bz, bu, bv, cx, cy, cz, cu, cv, dx, dy, dz, du, dv) => {
            pos.push(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz);
            uv.push(au, av, bu, bv, cu, cv, du, dv);
            idx.push(vBase, vBase + 1, vBase + 2, vBase, vBase + 2, vBase + 3);
            vBase += 4;
        };

        // 1. 45° 傾斜プレーン (+X,+Y) <-> (-X,-Y)
        pushQuad(
            -d, -d, -halfLen, uS0, vS0,
            -d, -d, halfLen, uS1, vS0,
            d, d, halfLen, uS1, vS1,
            d, d, -halfLen, uS0, vS1
        );
        // 2. -45° 傾斜プレーン (-X,+Y) <-> (+X,-Y)
        pushQuad(
            d, -d, -halfLen, uS0, vS0,
            d, -d, halfLen, uS1, vS0,
            -d, d, halfLen, uS1, vS1,
            -d, d, -halfLen, uS0, vS1
        );
        // 3. 後端の十字羽根キャップ (45° 回転正方形)
        pushQuad(
            0, -halfW, capZ, uC0, vC0,
            halfW, 0, capZ, uC1, vC0,
            0, halfW, capZ, uC1, vC1,
            -halfW, 0, capZ, uC0, vC1
        );

        const geom = new THREE.BufferGeometry();
        geom.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
        geom.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
        geom.setIndex(idx);
        geom.computeBoundingSphere();
        return geom;
    }

    const _arrowGeo = buildJavaArrowGeometry();
    let _sharedArrowTex = createFallbackArrowTexture();
    const _arrowMaterials = new Set();

    // 実テクスチャ (Java / Bedrock 定番パス) があれば自動で差し替え
    (() => {
        const loader = new THREE.TextureLoader();
        const paths = [
            "textures/entity/projectiles/arrow.png",
            "textures/entity/arrows.png",
            "textures/entity/arrow.png"
        ];
        const tryLoad = (idx) => {
            if (idx >= paths.length) return;
            loader.load(
                paths[idx],
                (tex) => {
                    tex.magFilter = THREE.NearestFilter;
                    tex.minFilter = THREE.NearestFilter;
                    tex.generateMipmaps = false;
                    tex.wrapS = THREE.ClampToEdgeWrapping;
                    tex.wrapT = THREE.ClampToEdgeWrapping;
                    tex.needsUpdate = true;
                    _sharedArrowTex = tex;
                    for (const mat of _arrowMaterials) {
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

    function createArrowMesh() {
        const group = new THREE.Group();
        group.rotation.order = "YXZ";

        const visual = new THREE.Group();
        const mat = new THREE.MeshBasicMaterial({
            map: _sharedArrowTex,
            color: 0xffffff,
            alphaTest: 0.5,
            side: THREE.DoubleSide
        });
        _arrowMaterials.add(mat);

        const mesh = new THREE.Mesh(_arrowGeo, mat);
        visual.add(mesh);
        group.add(visual);
        group.userData.visual = visual;
        group.userData.material = mat;
        return group;
    }

    function removeProjectileAt(idx) {
        if (idx < 0 || idx >= projectiles.length) return;
        const pr = projectiles[idx];
        if (pr && pr.mesh) {
            if (pr.mesh.parent) pr.mesh.parent.remove(pr.mesh);
            const mat = pr.mesh.userData && pr.mesh.userData.material;
            const texEntry = pr.mesh.userData && pr.mesh.userData.texEntry;
            if (mat) {
                _arrowMaterials.delete(mat);
                if (texEntry && texEntry.mats) texEntry.mats.delete(mat);
                mat.dispose();
            }
        }
        projectiles.splice(idx, 1);
    }

    // ======================================================
    // Java Edition EntityRenderDispatcher#renderFlame 準拠 モブ炎上オーバーレイ
    // - 既存ブロック用 fire_0 のライブアニメーションテクスチャをそのまま共有（GC・追加ロードゼロ）
    // ======================================================
    function buildEntityFireGeometry() {
        const pos = [];
        const uv = [];
        const idx = [];
        let vBase = 0;

        const pushQuad = (ax, ay, az, au, av, bx, by, bz, bu, bv, cx, cy, cz, cu, cv, dx, dy, dz, du, dv) => {
            pos.push(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz);
            uv.push(au, av, bu, bv, cu, cv, du, dv);
            idx.push(vBase, vBase + 1, vBase + 2, vBase, vBase + 2, vBase + 3);
            vBase += 4;
        };

        // 1. 手前下段の炎（カメラ向き、上部をわずかに内側へ傾ける）
        pushQuad(
            -0.50, 0.00, 0.28, 0, 0,
            0.50, 0.00, 0.28, 1, 0,
            0.46, 0.82, 0.16, 1, 1,
            -0.46, 0.82, 0.16, 0, 1
        );
        // 2. 中〜上段の炎（背の高いモブの胴体〜頭部まで自然に覆う・左右反転）
        pushQuad(
            -0.44, 0.26, 0.12, 1, 0,
            0.44, 0.26, 0.12, 0, 0,
            0.40, 1.04, 0.02, 0, 1,
            -0.40, 1.04, 0.02, 1, 1
        );
        // 3. 背面側の炎（斜めや真上から見ても体を包み込む厚み）
        pushQuad(
            -0.48, 0.00, -0.24, 1, 0,
            0.48, 0.00, -0.24, 0, 0,
            0.42, 0.90, -0.14, 0, 1,
            -0.42, 0.90, -0.14, 1, 1
        );

        const geom = new THREE.BufferGeometry();
        geom.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
        geom.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
        geom.setIndex(idx);
        geom.computeBoundingSphere();
        return geom;
    }

    const _entityFireGeo = buildEntityFireGeometry();
    const _entityFireMat = new THREE.MeshBasicMaterial({
        color: 0xffffff,
        alphaTest: 0.5,
        side: THREE.DoubleSide
    });

    function ensureEntityFireTexture() {
        if (_entityFireMat.map) return true;
        if (typeof getFireAnimationTexture === "function") {
            const tex = getFireAnimationTexture();
            if (tex) {
                _entityFireMat.map = tex;
                _entityFireMat.needsUpdate = true;
                return true;
            }
        }
        return false;
    }

    function ensureEntityFireMesh(ent) {
        if (ent.mesh.userData.fireGroup) return ent.mesh.userData.fireGroup;
        const fireGroup = new THREE.Group();
        const fireMesh = new THREE.Mesh(_entityFireGeo, _entityFireMat);
        fireMesh.userData.sharedGeometry = true;
        fireGroup.add(fireMesh);

        const fw = Math.max(0.75, ent.def.width * 1.4);
        const fh = Math.max(0.85, ent.def.height * 0.95);
        fireGroup.scale.set(fw, fh, fw);
        fireGroup.visible = false;

        ent.mesh.add(fireGroup);
        ent.mesh.userData.fireGroup = fireGroup;
        return fireGroup;
    }

    function spawnSkeletonArrow(shooter, targetX, targetY, targetZ) {
        if (projectiles.length >= 64) {
            removeProjectileAt(0);
        }

        const ox = shooter.x;
        const oy = shooter.y + shooter.def.eyeHeight - 0.1;
        const oz = shooter.z;
        const dx = targetX - ox;
        const dz = targetZ - oz;
        const horizDist = Math.hypot(dx, dz);
        // Java Edition Skeleton#performRangedAttack 準拠の放物線仰角補正 (+horizDist * 0.2)
        const dy = (targetY - oy) + horizDist * 0.2;
        const dist = Math.hypot(dx, dy, dz);
        if (dist < 1e-4) return;

        const speed = 1.6;
        const spread = 0.07; // ノーマル難易度相当のわずかなバラつき
        const vx = (dx / dist) * speed + (Math.random() - 0.5) * spread;
        const vy = (dy / dist) * speed + (Math.random() - 0.5) * spread;
        const vz = (dz / dist) * speed + (Math.random() - 0.5) * spread;

        const mesh = createArrowMesh();
        mesh.position.set(ox, oy, oz);
        mesh.rotation.y = Math.atan2(vx, vz);
        mesh.rotation.x = -Math.atan2(vy, Math.hypot(vx, vz));
        scene.add(mesh);
        playSfx("entity.arrow.shoot", { x: ox, y: oy, z: oz });

        projectiles.push({
            ownerUuid: shooter.uuid,
            ownerName: shooter.def.name,
            isPlayerArrow: false,
            canPickup: false,
            isCrit: false,
            x: ox, y: oy, z: oz,
            prevX: ox, prevY: oy, prevZ: oz,
            vx, vy, vz,
            inGround: false,
            stuckBx: 0, stuckBy: 0, stuckBz: 0,
            shakeTime: 0,
            prevShakeTime: 0,
            age: 0,
            groundTicks: 0,
            baseDamage: 2.0,
            _lastLightCell: -2,
            _lastSkyQ: -1,
            mesh
        });
    }

    /**
     * Java Edition BowItem#releaseUsing / AbstractArrow 準拠のプレイヤー矢発射
     * @param {number} chargeRatio - 0.1〜1.0 のチャージ率（1.0で最大初速3.0＆クリティカル）
     */
    function spawnPlayerArrow(ox, oy, oz, dirX, dirY, dirZ, chargeRatio = 1.0, enchantOpts = null) {
        if (projectiles.length >= 64) {
            removeProjectileAt(0);
        }

        const power = Math.max(0.1, Math.min(1.0, chargeRatio));
        const len = Math.hypot(dirX, dirY, dirZ);
        if (len < 1e-5) return false;

        const speed = power * 3.0; // Java Edition: 最大 3.0 blocks/tick
        const spread = 0.015;
        const vx = (dirX / len) * speed + (Math.random() - 0.5) * spread;
        const vy = (dirY / len) * speed + (Math.random() - 0.5) * spread;
        const vz = (dirZ / len) * speed + (Math.random() - 0.5) * spread;

        // 目の少し前方・下側から射出して視界かぶりを防止
        const sx = ox + (dirX / len) * 0.35;
        const sy = oy - 0.1 + (dirY / len) * 0.35;
        const sz = oz + (dirZ / len) * 0.35;

        const mesh = createArrowMesh();
        mesh.position.set(sx, sy, sz);
        mesh.rotation.y = Math.atan2(vx, vz);
        mesh.rotation.x = -Math.atan2(vy, Math.hypot(vx, vz));
        scene.add(mesh);

        const powerLv = (enchantOpts && enchantOpts.powerLevel > 0) ? (enchantOpts.powerLevel | 0) : 0;
        const punchLv = (enchantOpts && enchantOpts.punchLevel > 0) ? (enchantOpts.punchLevel | 0) : 0;
        const flameLv = (enchantOpts && enchantOpts.flameLevel > 0) ? (enchantOpts.flameLevel | 0) : 0;
        const canPickup = (!enchantOpts || enchantOpts.canPickup !== false);

        projectiles.push({
            ownerUuid: "__player__",
            ownerName: "Player",
            isPlayerArrow: true,
            canPickup,
            isCrit: power >= 0.98,
            punchLevel: punchLv,
            flameLevel: flameLv,
            x: sx, y: sy, z: sz,
            prevX: sx, prevY: sy, prevZ: sz,
            vx, vy, vz,
            inGround: false,
            stuckBx: 0, stuckBy: 0, stuckBz: 0,
            shakeTime: 0,
            prevShakeTime: 0,
            age: 0,
            groundTicks: 0,
            baseDamage: 2.0 + (powerLv > 0 ? (powerLv * 0.5 + 0.5) : 0),
            _lastLightCell: -2,
            _lastSkyQ: -1,
            mesh
        });
        return true;
    }

    /**
     * Java Edition Dispenser 準拠の矢エンティティ発射
     */
    function spawnDispenserArrow(ox, oy, oz, dirX, dirY, dirZ) {
        if (projectiles.length >= 64) {
            removeProjectileAt(0);
        }
        const len = Math.hypot(dirX, dirY, dirZ);
        if (len < 1e-5) return false;

        const speed = 1.1;
        const spread = 0.06;
        const vx = (dirX / len) * speed + (Math.random() - 0.5) * spread;
        const vy = (dirY / len) * speed + (Math.random() - 0.5) * spread;
        const vz = (dirZ / len) * speed + (Math.random() - 0.5) * spread;

        const mesh = createArrowMesh();
        mesh.position.set(ox, oy, oz);
        mesh.rotation.y = Math.atan2(vx, vz);
        mesh.rotation.x = -Math.atan2(vy, Math.hypot(vx, vz));
        scene.add(mesh);

        projectiles.push({
            ownerUuid: "__dispenser__",
            ownerName: "ディスペンサー",
            isPlayerArrow: false,
            canPickup: true,
            isCrit: false,
            x: ox, y: oy, z: oz,
            prevX: ox, prevY: oy, prevZ: oz,
            vx, vy, vz,
            inGround: false,
            stuckBx: 0, stuckBy: 0, stuckBz: 0,
            shakeTime: 0,
            prevShakeTime: 0,
            age: 0,
            groundTicks: 0,
            baseDamage: 2.0,
            _lastLightCell: -2,
            _lastSkyQ: -1,
            mesh
        });
        return true;
    }

    // --- 雪玉・卵・エンダーパール・エンダーアイ 投擲スプライト＆テクスチャキャッシュ ---
    const _throwableTexCache = new Map();
    const _throwableTexLoader = new THREE.TextureLoader();

    function createFallbackThrowableTexture(kind) {
        const c = document.createElement("canvas");
        c.width = 16;
        c.height = 16;
        const ctx = c.getContext("2d");
        ctx.imageSmoothingEnabled = false;
        ctx.clearRect(0, 0, 16, 16);

        const pal = {
            snowball: { rim: "#b8d6df", mid: "#e8f6fa", hi: "#ffffff" },
            egg: { rim: "#b7a278", mid: "#dfd0aa", hi: "#f3ead0" },
            ender_pearl: { rim: "#0c3730", mid: "#1b7a6b", hi: "#7cf2dc" },
            ender_eye: { rim: "#174b38", mid: "#4ec95b", hi: "#c7ff70" }
        }[kind] || { rim: "#999", mid: "#ccc", hi: "#fff" };

        ctx.fillStyle = pal.rim;
        ctx.fillRect(5, 3, 6, 10);
        ctx.fillRect(3, 5, 10, 6);
        ctx.fillRect(4, 4, 8, 8);
        ctx.fillStyle = pal.mid;
        ctx.fillRect(5, 4, 6, 8);
        ctx.fillRect(4, 5, 8, 6);
        ctx.fillStyle = pal.hi;
        ctx.fillRect(5, 5, 3, 3);
        if (kind === "ender_eye") {
            ctx.fillStyle = "#111111";
            ctx.fillRect(7, 6, 2, 4);
        }

        const tex = new THREE.CanvasTexture(c);
        tex.magFilter = THREE.NearestFilter;
        tex.minFilter = THREE.NearestFilter;
        tex.generateMipmaps = false;
        tex.needsUpdate = true;
        return tex;
    }

    function getThrowableTexture(kind) {
        let entry = _throwableTexCache.get(kind);
        if (entry) return entry;
        entry = { tex: createFallbackThrowableTexture(kind), mats: new Set() };
        _throwableTexCache.set(kind, entry);
        _throwableTexLoader.load(
            `textures/items/${kind}.png`,
            (loadedTex) => {
                loadedTex.magFilter = THREE.NearestFilter;
                loadedTex.minFilter = THREE.NearestFilter;
                loadedTex.generateMipmaps = false;
                loadedTex.needsUpdate = true;
                entry.tex = loadedTex;
                for (const m of entry.mats) {
                    m.map = loadedTex;
                    m.needsUpdate = true;
                }
            },
            undefined,
            () => { }
        );
        return entry;
    }

    function createThrowableSprite(kind) {
        const entry = getThrowableTexture(kind);
        const mat = new THREE.SpriteMaterial({
            map: entry.tex,
            color: 0xffffff,
            transparent: true,
            alphaTest: 0.1
        });
        entry.mats.add(mat);
        const sprite = new THREE.Sprite(mat);
        sprite.scale.set(0.45, 0.45, 1);
        sprite.userData.material = mat;
        sprite.userData.texEntry = entry;
        return sprite;
    }

    /**
     * Java Edition 1.10 準拠の投擲エンティティ生成 (snowball / egg / ender_pearl / ender_eye)
     */
    function spawnThrowable(kind, ox, oy, oz, dirX, dirY, dirZ, options = null) {
        if (kind !== "snowball" && kind !== "egg" && kind !== "ender_pearl" && kind !== "ender_eye") {
            return false;
        }
        if (projectiles.length >= 64) {
            removeProjectileAt(0);
        }

        const len = Math.hypot(dirX, dirY, dirZ);
        if (len < 1e-5) return false;
        const nx = dirX / len, ny = dirY / len, nz = dirZ / len;
        const fromDispenser = !!(options && options.fromDispenser);

        const sx = ox + nx * 0.35;
        const sy = oy - (fromDispenser ? 0.0 : 0.1) + ny * 0.35;
        const sz = oz + nz * 0.35;

        const mesh = createThrowableSprite(kind);
        mesh.position.set(sx, sy, sz);
        scene.add(mesh);

        if (kind === "ender_eye") {
            const target = (typeof getStrongholdTarget === "function")
                ? getStrongholdTarget(sx, sz)
                : { x: 0, z: 0 };
            projectiles.push({
                kind: "ender_eye",
                isSprite: true,
                ownerUuid: "__player__",
                isPlayerThrown: true,
                x: sx, y: sy, z: sz,
                prevX: sx, prevY: sy, prevZ: sz,
                startY: sy,
                targetX: Number.isFinite(target?.x) ? target.x : 0,
                targetZ: Number.isFinite(target?.z) ? target.z : 0,
                vx: nx * 0.2,
                vy: 0.14,
                vz: nz * 0.2,
                surviveDrop: Math.random() < 0.8, // Java 1.10: 80%回収 / 20%破損
                inGround: false,
                shakeTime: 0,
                prevShakeTime: 0,
                age: 0,
                groundTicks: 0,
                mesh
            });
            return true;
        }

        const speed = (options && Number.isFinite(options.speed)) ? options.speed : 1.5;
        const spread = (options && Number.isFinite(options.spread)) ? options.spread : 0.017;
        projectiles.push({
            kind,
            isSprite: true,
            ownerUuid: fromDispenser ? "__dispenser__" : "__player__",
            isPlayerThrown: !fromDispenser,
            x: sx, y: sy, z: sz,
            prevX: sx, prevY: sy, prevZ: sz,
            vx: nx * speed + (Math.random() - 0.5) * spread,
            vy: ny * speed + (Math.random() - 0.5) * spread,
            vz: nz * speed + (Math.random() - 0.5) * spread,
            inGround: false,
            shakeTime: 0,
            prevShakeTime: 0,
            age: 0,
            groundTicks: 0,
            mesh
        });
        return true;
    }

    function hasLineOfSight(x0, y0, z0, x1, y1, z1) {
        const dx = x1 - x0;
        const dy = y1 - y0;
        const dz = z1 - z0;
        const dist = Math.hypot(dx, dy, dz);
        if (dist < 0.4) return true;
        const steps = Math.min(48, Math.ceil(dist * 2.5));
        for (let s = 1; s < steps; s++) {
            const f = s / steps;
            if (isSolidBlockAt(Math.floor(x0 + dx * f), Math.floor(y0 + dy * f), Math.floor(z0 + dz * f))) {
                return false;
            }
        }
        return true;
    }

    function stepProjectiles(playerPos, targetable) {
        const pHeight = getPlayerHeight();
        for (let i = projectiles.length - 1; i >= 0; i--) {
            const pr = projectiles[i];
            pr.prevX = pr.x;
            pr.prevY = pr.y;
            pr.prevZ = pr.z;
            pr.prevShakeTime = pr.shakeTime;
            if (pr.shakeTime > 0) pr.shakeTime--;
            pr.age++;

            // 0-A. エンダーアイの要塞誘導飛行 (Java Edition 1.10 EntityEnderEye 準拠)
            if (pr.kind === "ender_eye") {
                const edx = pr.targetX - pr.x;
                const edz = pr.targetZ - pr.z;
                const distXZ = Math.hypot(edx, edz);
                if (distXZ > 1.0) {
                    const ang = Math.atan2(edz, edx);
                    const curSpd = Math.hypot(pr.vx, pr.vz);
                    const nextSpd = curSpd + (0.35 - curSpd) * 0.05;
                    pr.vx = Math.cos(ang) * nextSpd;
                    pr.vz = Math.sin(ang) * nextSpd;
                    pr.vy = (pr.y < pr.startY + 4.0)
                        ? (pr.vy + (0.14 - pr.vy) * 0.15)
                        : (pr.vy * 0.85);
                } else {
                    pr.vx *= 0.8;
                    pr.vz *= 0.8;
                    pr.vy = (pr.y > pr.startY - 2.0) ? -0.08 : 0.0;
                }
                pr.x += pr.vx;
                pr.y += pr.vy;
                pr.z += pr.vz;

                if (typeof spawnEffectParticle === "function" && (pr.age & 1) === 0) {
                    spawnEffectParticle("redstone", pr.x, pr.y, pr.z, 0, 0.01, 0, 0.9);
                    spawnEffectParticle("smoke", pr.x, pr.y, pr.z, 0, 0.02, 0, 0.6);
                }
                if (pr.age >= 80) {
                    if (typeof spawnEffectParticle === "function") {
                        for (let p = 0; p < 10; p++) {
                            spawnEffectParticle(
                                "smoke",
                                pr.x + (Math.random() - 0.5) * 0.5,
                                pr.y + (Math.random() - 0.5) * 0.5,
                                pr.z + (Math.random() - 0.5) * 0.5,
                                (Math.random() - 0.5) * 0.08,
                                0.04 + Math.random() * 0.06,
                                (Math.random() - 0.5) * 0.08,
                                0.95
                            );
                        }
                    }
                    if (pr.surviveDrop && typeof onMobDrop === "function") {
                        onMobDrop("ENDER_EYE", Math.floor(pr.x), Math.floor(pr.y), Math.floor(pr.z), 1);
                    }
                    removeProjectileAt(i);
                }
                continue;
            }

            // 0-B. 雪玉・卵・エンダーパールの投擲物理＆着弾効果 (Java Edition 1.10 EntityThrowable 準拠)
            if (pr.kind === "snowball" || pr.kind === "egg" || pr.kind === "ender_pearl") {
                if (pr.age >= 200 || pr.y < -32) {
                    removeProjectileAt(i);
                    continue;
                }

                const curSpeed = Math.hypot(pr.vx, pr.vy, pr.vz);
                const steps = Math.max(3, Math.min(10, Math.ceil(curSpeed * 3.0)));
                const sdx = pr.vx / steps, sdy = pr.vy / steps, sdz = pr.vz / steps;
                let impacted = false;
                let impactX = pr.x, impactY = pr.y, impactZ = pr.z;

                for (let s = 0; s < steps; s++) {
                    const nx = pr.x + sdx;
                    const ny = pr.y + sdy;
                    const nz = pr.z + sdz;

                    if (isSolidBlockAt(Math.floor(nx), Math.floor(ny), Math.floor(nz))) {
                        impactX = pr.x;
                        impactY = pr.y;
                        impactZ = pr.z;
                        impacted = true;
                        break;
                    }

                    // モブ命中判定（0ダメージ＋ノックバック＋赤フラッシュ＋パニック/敵対反応）
                    const reach = MAX_MOB_HALF_WIDTH + 0.18;
                    const minCx = Math.floor(nx - reach) >> 4, maxCx = Math.floor(nx + reach) >> 4;
                    const minCz = Math.floor(nz - reach) >> 4, maxCz = Math.floor(nz + reach) >> 4;
                    throwHitSearch: for (let cx = minCx; cx <= maxCx; cx++) {
                        for (let cz = minCz; cz <= maxCz; cz++) {
                            const bucket = entitiesByChunk.get(encodeEntityChunkKey(cx, cz));
                            if (!bucket) continue;
                            for (let eIdx = 0; eIdx < bucket.length; eIdx++) {
                                const ent = bucket[eIdx];
                                if (!ent.chunkActive || ent.deathTime > 0) continue;
                                const hw = ent.def.width * 0.5 + 0.14;
                                if (
                                    nx >= ent.x - hw && nx <= ent.x + hw &&
                                    ny >= ent.y && ny <= ent.y + ent.def.height &&
                                    nz >= ent.z - hw && nz <= ent.z + hw
                                ) {
                                    ent.hurtTime = ENTITY_HURT_INVULN_TICKS;
                                    const kLen = Math.hypot(pr.vx, pr.vz);
                                    if (!ent.ridingMinecart && kLen > 1e-5) {
                                        ent.vx = ent.vx * 0.5 + (pr.vx / kLen) * 0.35;
                                        ent.vz = ent.vz * 0.5 + (pr.vz / kLen) * 0.35;
                                        if (ent.onGround || ent.inWater) {
                                            ent.vy = Math.min(0.36, ent.vy * 0.5 + 0.28);
                                            ent.onGround = false;
                                        }
                                    }
                                    if (ent.def.fleeOnHurt) {
                                        ent.panicTicks = 60 + ((Math.random() * 40) | 0);
                                        ent.path = null;
                                    } else if (ent.def.neutralInDaylight) {
                                        ent.hostileTicks = 600;
                                    }
                                    impactX = nx;
                                    impactY = ny;
                                    impactZ = nz;
                                    impacted = true;
                                    break throwHitSearch;
                                }
                            }
                        }
                    }
                    if (impacted) break;

                    pr.x = nx;
                    pr.y = ny;
                    pr.z = nz;
                }

                if (impacted) {
                    if (typeof spawnEffectParticle === "function") {
                        const pCount = (pr.kind === "ender_pearl") ? 14 : 7;
                        const pType = (pr.kind === "ender_pearl") ? "redstone" : "smoke";
                        for (let p = 0; p < pCount; p++) {
                            spawnEffectParticle(
                                pType,
                                impactX + (Math.random() - 0.5) * 0.5,
                                impactY + (Math.random() - 0.5) * 0.5,
                                impactZ + (Math.random() - 0.5) * 0.5,
                                (Math.random() - 0.5) * 0.1,
                                0.04 + Math.random() * 0.08,
                                (Math.random() - 0.5) * 0.1,
                                0.9
                            );
                        }
                    }
                    if (pr.kind === "egg" && Math.random() < 0.125) {
                        const chickCount = (Math.random() < (1 / 32)) ? 4 : 1;
                        for (let c = 0; c < chickCount; c++) {
                            spawn(MOB_TYPES.CHICKEN, impactX, Math.max(1, impactY), impactZ, {
                                isBaby: true,
                                babyAgeTicks: 24000
                            });
                        }
                    } else if (pr.kind === "ender_pearl" && pr.isPlayerThrown && typeof onTeleportPlayer === "function") {
                        let safeX = impactX;
                        let safeY = impactY;
                        let safeZ = impactZ;
                        const bx = Math.floor(safeX), bz = Math.floor(safeZ);
                        if (isSolidBlockAt(bx, Math.floor(safeY), bz)) safeY = Math.floor(safeY) + 1.05;
                        else if (isSolidBlockAt(bx, Math.floor(safeY + 1.0), bz)) safeY = Math.floor(safeY) - 1.0;
                        const fy = Math.floor(safeY);
                        const hy = Math.floor(safeY + 1.0);
                        // プレイヤー半径(0.3m)ぶん横壁から逃がして着地時のめり込み・窒息を防止
                        const pad = 0.34;
                        if (isSolidBlockAt(Math.floor(safeX + pad), fy, bz) || isSolidBlockAt(Math.floor(safeX + pad), hy, bz)) {
                            safeX = Math.min(safeX, Math.floor(safeX + pad) - pad);
                        }
                        if (isSolidBlockAt(Math.floor(safeX - pad), fy, bz) || isSolidBlockAt(Math.floor(safeX - pad), hy, bz)) {
                            safeX = Math.max(safeX, Math.floor(safeX - pad) + 1.0 + pad);
                        }
                        if (isSolidBlockAt(bx, fy, Math.floor(safeZ + pad)) || isSolidBlockAt(bx, hy, Math.floor(safeZ + pad))) {
                            safeZ = Math.min(safeZ, Math.floor(safeZ + pad) - pad);
                        }
                        if (isSolidBlockAt(bx, fy, Math.floor(safeZ - pad)) || isSolidBlockAt(bx, hy, Math.floor(safeZ - pad))) {
                            safeZ = Math.max(safeZ, Math.floor(safeZ - pad) + 1.0 + pad);
                        }
                        onTeleportPlayer(safeX, Math.max(1, Math.min(chunkHeight - 2, safeY)), safeZ, 5);
                    }
                    removeProjectileAt(i);
                    continue;
                }

                const curBid = getWorldBlockIdLoaded(Math.floor(pr.x), Math.floor(pr.y), Math.floor(pr.z));
                const drag = (blockTypes && curBid === blockTypes.WATER) ? 0.8 : 0.99;
                pr.vx *= drag;
                pr.vy = pr.vy * drag - 0.03;
                pr.vz *= drag;

                const sMat = pr.mesh.userData && pr.mesh.userData.material;
                if (sMat) {
                    const lrgb = sampleEntityLightRgb(Math.floor(pr.x), Math.floor(pr.y), Math.floor(pr.z));
                    const minLit = (pr.kind === "ender_pearl") ? 0.45 : 0.0;
                    sMat.color.setRGB(
                        Math.max(minLit, Math.min(1.0, lrgb.r / 0.85)),
                        Math.max(minLit, Math.min(1.0, lrgb.g / 0.85)),
                        Math.max(minLit, Math.min(1.0, lrgb.b / 0.85))
                    );
                }
                continue;
            }

            if (pr.inGround) {
                pr.groundTicks++;
                // 刺さっているブロックが破壊されたら再び落下する（Java Edition 準拠）
                if (!isSolidBlockAt(pr.stuckBx, pr.stuckBy, pr.stuckBz)) {
                    pr.inGround = false;
                    pr.groundTicks = 0;
                    pr.vx = (Math.random() - 0.5) * 0.04;
                    pr.vy = -0.05;
                    pr.vz = (Math.random() - 0.5) * 0.04;
                    continue;
                }

                // プレイヤーが撃った刺さり矢に近づくと回収
                if (pr.canPickup && pr.groundTicks >= 3 && playerPos && typeof onPickupArrow === "function") {
                    const pdx = playerPos.x - pr.x;
                    const pdy = (playerPos.y + pHeight * 0.45) - pr.y;
                    const pdz = playerPos.z - pr.z;
                    if (Math.abs(pdx) <= 1.15 && Math.abs(pdz) <= 1.15 && Math.abs(pdy) <= 1.25) {
                        if (onPickupArrow()) {
                            removeProjectileAt(i);
                            continue;
                        }
                    }
                }

                if (pr.groundTicks >= 1200) { // 60秒でデスポーン
                    removeProjectileAt(i);
                    continue;
                }

                const mat = pr.mesh.userData && pr.mesh.userData.material;
                if (mat) {
                    const px = Math.floor(pr.x), py = Math.floor(pr.y), pz = Math.floor(pr.z);
                    const curCell = (typeof getWorldLightCell === "function") ? getWorldLightCell(px, py, pz) : -2;
                    const skyQ = (getSkyLightFactor() * 255.0 + 0.5) | 0;
                    if (curCell !== pr._lastLightCell || skyQ !== pr._lastSkyQ || (pr.groundTicks % 20) === 0) {
                        pr._lastLightCell = curCell;
                        pr._lastSkyQ = skyQ;
                        const lrgb = sampleEntityLightRgb(px, py, pz);
                        mat.color.setRGB(lrgb.r, lrgb.g, lrgb.b);
                    }
                }
                continue;
            }

            if (pr.age >= 240 || pr.y < -32) {
                removeProjectileAt(i);
                continue;
            }

            if (typeof spawnEffectParticle === "function" && (pr.age & 1) === 0) {
                if (pr.isCrit) spawnEffectParticle("smoke", pr.x, pr.y, pr.z, 0, 0, 0, 0.55);
                if (pr.flameLevel > 0) spawnEffectParticle("flame", pr.x, pr.y, pr.z, 0, 0, 0, 0.85);
            }

            // 速度に応じたサブステップ判定（初速3.0でも薄い壁やモブをすり抜けない）
            const curSpeed = Math.hypot(pr.vx, pr.vy, pr.vz);
            const steps = Math.max(4, Math.min(12, Math.ceil(curSpeed * 3.0)));
            const sdx = pr.vx / steps;
            const sdy = pr.vy / steps;
            const sdz = pr.vz / steps;
            let hitSomething = false;

            for (let s = 0; s < steps; s++) {
                const nx = pr.x + sdx;
                const ny = pr.y + sdy;
                const nz = pr.z + sdz;

                // 1. ブロック衝突判定（非衝突ブロックの木のボタン・感圧板通過も即時通知）
                const hitBx = Math.floor(nx);
                const hitBy = Math.floor(ny);
                const hitBz = Math.floor(nz);
                if (typeof onProjectileTouchBlock === "function") {
                    onProjectileTouchBlock(hitBx, hitBy, hitBz);
                }
                if (isSolidBlockAt(hitBx, hitBy, hitBz)) {
                    const invS = curSpeed > 1e-5 ? (1.0 / curSpeed) : 0;
                    const pullBack = 0.28; // 矢の先端(+0.45)が約0.17m食い込み、軸と羽根が綺麗に見える深さ
                    pr.x = nx - pr.vx * invS * pullBack;
                    pr.y = ny - pr.vy * invS * pullBack;
                    pr.z = nz - pr.vz * invS * pullBack;
                    pr.prevX = pr.x;
                    pr.prevY = pr.y;
                    pr.prevZ = pr.z;
                    pr.stuckBx = hitBx;
                    pr.stuckBy = hitBy;
                    pr.stuckBz = hitBz;
                    pr.mesh.rotation.y = Math.atan2(pr.vx, pr.vz);
                    pr.mesh.rotation.x = -Math.atan2(pr.vy, Math.hypot(pr.vx, pr.vz));
                    pr.vx = 0;
                    pr.vy = 0;
                    pr.vz = 0;
                    pr.isCrit = false;
                    pr.inGround = true;
                    pr.shakeTime = 7;
                    pr.prevShakeTime = 7;
                    playSfx("entity.arrow.hit", { x: pr.x, y: pr.y, z: pr.z });
                    if (typeof onProjectileTouchBlock === "function") {
                        onProjectileTouchBlock(Math.floor(pr.x), Math.floor(pr.y), Math.floor(pr.z));
                    }
                    hitSomething = true;
                    break;
                }

                // 2. プレイヤー命中判定（自分が撃った直後の矢は除外）
                if (targetable && playerPos && (!pr.isPlayerArrow || pr.age >= 5) && pr.age >= 1) {
                    const prPad = PLAYER_COLLISION_RADIUS + 0.12;
                    if (
                        nx >= playerPos.x - prPad && nx <= playerPos.x + prPad &&
                        ny >= playerPos.y && ny <= playerPos.y + pHeight &&
                        nz >= playerPos.z - prPad && nz <= playerPos.z + prPad
                    ) {
                        const dmg = Math.max(1, Math.ceil(curSpeed * pr.baseDamage));
                        if (typeof onDamagePlayer === "function") {
                            onDamagePlayer(dmg, pr.vx, pr.vz, `${pr.ownerName} の矢`, {
                                damageType: "projectile",
                                fireTicks: pr.flameLevel > 0 ? 100 : 0
                            });
                        }
                        removeProjectileAt(i);
                        hitSomething = true;
                        break;
                    }
                }

                // 3. モブ命中判定（プレイヤー矢は即時、敵矢は2 ticks後から同士討ち対応・チャンク限定 O(1)）
                if (pr.isPlayerArrow || pr.age >= 2) {
                    let hitMob = false;
                    const arrowReach = MAX_MOB_HALF_WIDTH + 0.16;
                    const minCx = Math.floor(nx - arrowReach) >> 4;
                    const maxCx = Math.floor(nx + arrowReach) >> 4;
                    const minCz = Math.floor(nz - arrowReach) >> 4;
                    const maxCz = Math.floor(nz + arrowReach) >> 4;

                    arrowHitSearch: for (let cx = minCx; cx <= maxCx; cx++) {
                        for (let cz = minCz; cz <= maxCz; cz++) {
                            const bucket = entitiesByChunk.get(encodeEntityChunkKey(cx, cz));
                            if (!bucket) continue;

                            for (let eIdx = 0; eIdx < bucket.length; eIdx++) {
                                const ent = bucket[eIdx];
                                if (!ent.chunkActive || ent.deathTime > 0 || ent.uuid === pr.ownerUuid) continue;
                                const hw = ent.def.width * 0.5 + 0.14;
                                if (
                                    nx >= ent.x - hw && nx <= ent.x + hw &&
                                    ny >= ent.y && ny <= ent.y + ent.def.height &&
                                    nz >= ent.z - hw && nz <= ent.z + hw
                                ) {
                                    let dmg = Math.max(1, Math.ceil(curSpeed * pr.baseDamage));
                                    if (pr.isCrit) {
                                        dmg += ((Math.random() * (Math.floor(dmg * 0.5) + 2)) | 0);
                                    }
                                    damageEntity(ent, dmg, {
                                        ignoreInvuln: false,
                                        fromPlayer: !!pr.isPlayerArrow,
                                        attackerUuid: (!pr.isPlayerArrow && pr.ownerUuid && !pr.ownerUuid.startsWith("__")) ? pr.ownerUuid : null,
                                        knockbackX: pr.vx,
                                        knockbackZ: pr.vz,
                                        knockback: 0.45 + Math.min(0.35, curSpeed * 0.12) + (pr.punchLevel || 0) * 0.45,
                                        fireTicks: pr.flameLevel > 0 ? 100 : 0
                                    });
                                    playSfx(pr.isPlayerArrow ? "entity.arrow.hit_player" : "entity.arrow.hit", { x: ent.x, y: ent.y + 0.5, z: ent.z });
                                    removeProjectileAt(i);
                                    hitMob = true;
                                    hitSomething = true;
                                    break arrowHitSearch;
                                }
                            }
                        }
                    }
                    if (hitMob) break;
                }

                pr.x = nx;
                pr.y = ny;
                pr.z = nz;
            }

            if (hitSomething) continue;

            // Java Edition AbstractArrow 準拠: 空気抵抗 0.99（水中 0.6）・重力 0.05
            const curBid = getWorldBlockIdLoaded(Math.floor(pr.x), Math.floor(pr.y), Math.floor(pr.z));
            const drag = (blockTypes && curBid === blockTypes.WATER) ? 0.6 : 0.99;
            pr.vx *= drag;
            pr.vy = pr.vy * drag - 0.05;
            pr.vz *= drag;

            const mat = pr.mesh.userData && pr.mesh.userData.material;
            if (mat) {
                const lrgb = sampleEntityLightRgb(Math.floor(pr.x), Math.floor(pr.y), Math.floor(pr.z));
                mat.color.setRGB(lrgb.r, lrgb.g, lrgb.b);
            }
        }
    }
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

    function getGroundSlipperiness(ent) {
        const by = Math.floor(ent.y - 0.2);
        if (by < 0 || by >= chunkHeight) return JAVA_BLOCK_FRICTION;
        const id = getWorldBlockIdLoaded(Math.floor(ent.x), by, Math.floor(ent.z));
        if (id <= 0) return JAVA_BLOCK_FRICTION;
        const cfg = blockConfigFastArray[id];
        return (cfg && typeof cfg.slipperiness === "number") ? cfg.slipperiness : JAVA_BLOCK_FRICTION;
    }

    function isFastFullCubeCollision(cfg) {
        const gType = cfg.geometryType;
        return !gType || gType === "cube" || gType === "leaves" || (cfg.isFullCube === true && !cfg.customCollision);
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
                    if (!getWorldRawLoaded || isFastFullCubeCollision(cfg)) {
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
            runtimeId: nextEntityRuntimeId++,
            _chunkKey: undefined,
            type: typeId,
            def,
            x, y, z,
            prevX: x, prevY: y, prevZ: z,
            vx: (saved && Number.isFinite(saved.vx)) ? saved.vx : 0,
            vy: (saved && Number.isFinite(saved.vy)) ? saved.vy : 0,
            vz: (saved && Number.isFinite(saved.vz)) ? saved.vz : 0,
            yaw,
            prevYaw: yaw,
            bodyYaw: yaw,
            prevBodyYaw: yaw,
            headYaw: yaw,
            prevHeadYaw: yaw,
            headPitch: 0,
            prevHeadPitch: 0,
            headStableTicks: 0,
            onGround: false,
            horizontalCollision: false,
            inWater: false,
            inLava: false,
            inFire: false,
            inCactus: false,
            fallDistance: 0,
            jumpCooldown: 0,
            health: (saved && Number.isFinite(saved.health)) ? saved.health : def.maxHealth,
            maxHealth: def.maxHealth,
            hurtTime: 0,
            lastHurtByPlayerTicks: 0,
            deathTime: 0,
            prevDeathTime: 0,
            fireTicks: (saved && Number.isFinite(saved.fireTicks)) ? (saved.fireTicks | 0) : 0,
            diedOnFire: false,
            attackCooldown: 0,
            panicTicks: 0,
            revengeTargetUuid: null,
            revengeTimer: 0,
            age: (saved && Number.isFinite(saved.age)) ? (saved.age | 0) : 0,
            // Java Edition LivingEntity 歩行アニメーション状態
            limbSwing: 0,
            prevLimbSwing: 0,
            limbSwingAmount: 0,
            prevLimbSwingAmount: 0,
            // Java Edition Goal / Navigation / LookControl 状態
            path: null,
            pathIndex: 0,
            pathGoalType: "none",     // "none" | "escape" | "panic" | "shelter" | "combat" | "breed" | "tempt" | "follow" | "stroll"
            pathStuckTicks: 0,
            pathRepathCooldown: 0,
            pathAllowsWater: false,
            pathTargetIsWater: false,
            strollCooldown: 20 + ((Math.random() * 60) | 0),
            lookMode: "none",         // "none" | "player" | "random"
            lookTimer: 0,
            lookTargetYaw: yaw,
            lookTargetPitch: 0,
            wantsJump: false,
            // クリーパー起爆状態 (Java Edition Creeper#swell / ignited)
            swell: 0,
            prevSwell: 0,
            swelling: false,
            ignited: false,
            pendingExplode: false,
            // ニワトリ羽ばたき＆産卵状態 (Java Edition Chicken#flap / eggTime)
            flap: 0,
            prevFlap: 0,
            flapSpeed: 0,
            prevFlapSpeed: 0,
            eggLayTimer: (typeId === MOB_TYPES.CHICKEN) ? (6000 + ((Math.random() * 6000) | 0)) : 0,
            // スケルトン弓AI＆クモ敵対/飛びかかり状態
            rangedCooldown: 20,
            strafeDir: Math.random() < 0.5 ? 1 : -1,
            strafeTimer: 20,
            bowAiming: false,
            hostileTicks: 0,
            leapCooldown: 0,
            // 羊の16色カラー・毛刈り・草食い再生状態 (Java Edition Sheep.java 準拠)
            woolColor: (typeId === MOB_TYPES.SHEEP)
                ? ((saved && Number.isInteger(saved.woolColor)) ? (saved.woolColor & 15) : rollNaturalSheepColor())
                : 0,
            sheared: (typeId === MOB_TYPES.SHEEP) ? !!(saved && saved.sheared) : false,
            eatGrassTicks: 0,
            // Java Edition Animal / AgeableMob 準拠 繁殖＆成長状態
            isBaby: !!(saved && saved.isBaby),
            babyAgeTicks: (saved && Number.isFinite(saved.babyAgeTicks))
                ? Math.max(0, saved.babyAgeTicks | 0)
                : ((saved && saved.isBaby) ? 24000 : 0),
            inLoveTicks: 0,
            breedCooldown: (saved && Number.isFinite(saved.breedCooldown)) ? Math.max(0, saved.breedCooldown | 0) : 0,
            noActionTime: 0,
            ambientSoundTimer: 80 + ((Math.random() * 140) | 0),
            stepDistAccum: 0,
            ridingMinecart: false,
            mountCooldown: 0,
            chunkActive: true,
            persistent: !!(saved && saved.persistent),
            customName: (saved && typeof saved.customName === "string") ? saved.customName : "",
            _lastLightCell: -2,
            _lastSkyQ: -1,
            _lastTintState: -1,
            _lastLR: -1,
            _lastLG: -1,
            _lastLB: -1,
            mesh
        };

        if (typeId === MOB_TYPES.SHEEP && typeof mesh.userData.setSheepAppearance === "function") {
            mesh.userData.setSheepAppearance(ent.woolColor, ent.sheared);
        }

        entities.push(ent);
        entitiesByUuid.set(ent.uuid, ent);
        addToEntityChunkIndex(ent);
        return ent;
    }

    function spawn(typeId, x, y, z, saved = null) {
        if (entities.length >= MAX_ENTITIES) {
            if (!saved && typeof onMessage === "function") {
                onMessage(`エンティティの上限 (${MAX_ENTITIES}体) に達しているため召喚できません`, "#ff5555");
            }
            return null;
        }
        return createEntityRecord(typeId, x, y, z, saved);
    }

    function removeAtIndex(idx) {
        if (idx < 0 || idx >= entities.length) return;
        const ent = entities[idx];
        entitiesByUuid.delete(ent.uuid);
        removeFromEntityChunkIndex(ent);
        disposeMobMesh(ent.mesh);
        entities.splice(idx, 1);
    }

    function removeByUuid(uuid) {
        const ent = uuid ? entitiesByUuid.get(uuid) : null;
        if (!ent) return false;
        const idx = entities.indexOf(ent);
        if (idx >= 0) {
            removeAtIndex(idx);
            return true;
        }
        entitiesByUuid.delete(uuid);
        return false;
    }

    function clear() {
        for (let i = entities.length - 1; i >= 0; i--) {
            disposeMobMesh(entities[i].mesh);
        }
        entities.length = 0;
        entitiesByUuid.clear();
        entitiesByChunk.clear();
        for (const rec of spawnerVisuals.values()) {
            disposeMobMesh(rec.mesh);
        }
        spawnerVisuals.clear();
        shadowRenderer.clear();
        for (let i = projectiles.length - 1; i >= 0; i--) {
            removeProjectileAt(i);
        }
        monsterSpawnTimer = 20;
        creatureSpawnTimer = 40;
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

        const endX = ox + dx * maxDistance;
        const endZ = oz + dz * maxDistance;
        const pad = MAX_MOB_HALF_WIDTH + 0.15;
        const minCx = Math.floor((ox < endX ? ox : endX) - pad) >> 4;
        const maxCx = Math.floor((ox > endX ? ox : endX) + pad) >> 4;
        const minCz = Math.floor((oz < endZ ? oz : endZ) - pad) >> 4;
        const maxCz = Math.floor((oz > endZ ? oz : endZ) + pad) >> 4;

        for (let cx = minCx; cx <= maxCx; cx++) {
            for (let cz = minCz; cz <= maxCz; cz++) {
                const bucket = entitiesByChunk.get(encodeEntityChunkKey(cx, cz));
                if (!bucket) continue;

                for (let i = 0; i < bucket.length; i++) {
                    const ent = bucket[i];
                    if (!ent.chunkActive || ent.deathTime > 0) continue;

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
        if (options && options.fromPlayer) {
            ent.lastHurtByPlayerTicks = 100; // Java Edition 準拠: 5秒以内の死亡でXPドロップ
            ent.lastLootingLevel = (options.lootingLevel > 0) ? (options.lootingLevel | 0) : 0;
        }
        if (options && options.fireTicks > 0 && ent.fireTicks < options.fireTicks) {
            ent.fireTicks = options.fireTicks | 0;
        }
        ent.noActionTime = 0;

        const kbStrength = (options && Number.isFinite(options.knockback)) ? options.knockback : 0.4;
        if (!ent.ridingMinecart && options && Number.isFinite(options.knockbackX) && Number.isFinite(options.knockbackZ)) {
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

        const voicePitch = ent.isBaby ? 1.5 : 1.0;
        if (ent.health <= 0) {
            ent.diedOnFire = (ent.fireTicks > 0);
            ent.deathTime = 1;
            ent.prevDeathTime = 0;
            ent.fireTicks = 0;
            playMobSfx(ent.type, "death", ent.x, ent.y + ent.def.height * 0.5, ent.z, { pitch: voicePitch });
            return true;
        }
        playMobSfx(ent.type, "hurt", ent.x, ent.y + ent.def.height * 0.5, ent.z, { pitch: voicePitch });

        if (ent.def.fleeOnHurt) {
            ent.panicTicks = 60 + ((Math.random() * 40) | 0);
            ent.path = null;
            ent.pathRepathCooldown = 0;
            ent.lookMode = "none";
        } else {
            if (ent.def.neutralInDaylight) {
                // 昼間中立のクモは攻撃されると30秒間反撃敵対
                ent.hostileTicks = 600;
            }
            // Java Edition HurtByTargetGoal 準拠: 他のモブ（スケルトンの誤射など）から攻撃されたら反撃
            if (
                options &&
                typeof options.attackerUuid === "string" &&
                options.attackerUuid &&
                options.attackerUuid !== ent.uuid
            ) {
                ent.revengeTargetUuid = options.attackerUuid;
                ent.revengeTimer = 300; // 15秒間は同士討ち反撃を継続
                ent.path = null;
                ent.pathRepathCooldown = 0;
            }
        }

        return true;
    }

    function damageEntitiesInRadius(ex, ey, ez, radius, maxDamage) {
        const rSq = radius * radius;
        const searchR = radius + MAX_MOB_HALF_WIDTH;
        const minCx = Math.floor(ex - searchR) >> 4;
        const maxCx = Math.floor(ex + searchR) >> 4;
        const minCz = Math.floor(ez - searchR) >> 4;
        const maxCz = Math.floor(ez + searchR) >> 4;

        for (let cx = minCx; cx <= maxCx; cx++) {
            for (let cz = minCz; cz <= maxCz; cz++) {
                const bucket = entitiesByChunk.get(encodeEntityChunkKey(cx, cz));
                if (!bucket) continue;

                for (let i = bucket.length - 1; i >= 0; i--) {
                    const ent = bucket[i];
                    if (!ent.chunkActive || ent.deathTime > 0) continue;
                    const dx = ent.x - ex;
                    const dy = (ent.y + ent.def.height * 0.5) - ey;
                    const dz = ent.z - ez;
                    const distSq = dx * dx + dy * dy + dz * dz;
                    if (distSq >= rSq) continue;

                    const dist = Math.sqrt(distSq);
                    const exposure = 1.0 - (dist / radius);
                    const dmg = Math.max(1, Math.round(exposure * maxDamage));
                    damageEntity(ent, dmg, {
                        ignoreInvuln: true,
                        knockbackX: dx,
                        knockbackZ: dz,
                        knockback: 0.55 + exposure * 0.6
                    });
                }
            }
        }
    }

    /**
     * Java Edition LightningBolt#tick 準拠: 着弾点 3m 以内のモブへ 5 ダメージ＆8秒(160 ticks)炎上
     */
    function strikeEntitiesWithLightning(lx, ly, lz) {
        const cx = lx + 0.5;
        const cz = lz + 0.5;
        const searchR = 3.0 + MAX_MOB_HALF_WIDTH;
        const minCx = Math.floor(cx - searchR) >> 4;
        const maxCx = Math.floor(cx + searchR) >> 4;
        const minCz = Math.floor(cz - searchR) >> 4;
        const maxCz = Math.floor(cz + searchR) >> 4;

        for (let chX = minCx; chX <= maxCx; chX++) {
            for (let chZ = minCz; chZ <= maxCz; chZ++) {
                const bucket = entitiesByChunk.get(encodeEntityChunkKey(chX, chZ));
                if (!bucket) continue;

                for (let i = bucket.length - 1; i >= 0; i--) {
                    const ent = bucket[i];
                    if (!ent.chunkActive || ent.deathTime > 0) continue;
                    if (
                        Math.abs(ent.x - cx) <= 3.0 + ent.def.width * 0.5 &&
                        Math.abs(ent.z - cz) <= 3.0 + ent.def.width * 0.5 &&
                        ent.y + ent.def.height >= ly - 3.0 &&
                        ent.y <= ly + 6.0
                    ) {
                        if (ent.fireTicks < 160) ent.fireTicks = 160;
                        damageEntity(ent, 5, {
                            ignoreInvuln: false,
                            knockbackX: ent.x - cx,
                            knockbackZ: ent.z - cz,
                            knockback: 0.45
                        });
                    }
                }
            }
        }
    }

    /**
     * プレイヤーのモブ右クリック操作（火打石でクリーパー起爆 / ハサミで羊の毛刈り / 染料で16色染色）
     */
    function isBreedFoodForDef(def, heldKey) {
        if (!def || !heldKey || !def.breedItems || def.breedItems.length === 0) return false;
        const upper = String(heldKey).toUpperCase();
        for (let i = 0; i < def.breedItems.length; i++) {
            if (def.breedItems[i] === upper) return true;
        }
        return false;
    }

    function shearSheepEntity(ent) {
        if (!ent || ent.type !== MOB_TYPES.SHEEP || ent.deathTime > 0 || ent.sheared || ent.isBaby) {
            return false;
        }
        ent.sheared = true;
        ent.persistent = true;
        if (typeof ent.mesh.userData.setSheepAppearance === "function") {
            ent.mesh.userData.setSheepAppearance(ent.woolColor, true);
        }
        ent._lastTintState = -1;
        const woolKey = (SHEEP_COLORS[ent.woolColor] || SHEEP_COLORS[0]).woolKey;
        const dropCount = 1 + ((Math.random() * 3) | 0);
        playSfx("entity.sheep.shear", { x: ent.x, y: ent.y + 0.6, z: ent.z });
        if (typeof onMobDrop === "function") {
            onMobDrop(woolKey, Math.floor(ent.x), Math.floor(ent.y + 0.5), Math.floor(ent.z), dropCount);
        }
        return true;
    }

    function shearSheepInBox(minX, minY, minZ, maxX, maxY, maxZ) {
        let sheared = false;
        forEachEntityInBox(minX, minY, minZ, maxX, maxY, maxZ, (ent) => {
            if (!sheared && shearSheepEntity(ent)) {
                sheared = true;
            }
        });
        return sheared;
    }

    function interactWithEntity(origin, dir, maxDistance, heldCfg) {
        if (!heldCfg) return null;
        const heldKey = getHeldItemKey() || (heldCfg.name ? String(heldCfg.name).toUpperCase() : "");
        const isSpecial = (heldCfg.isShears === true || heldCfg.isDye === true || heldCfg.isFlintAndSteel === true);
        const hit = raycastEntity(origin, dir, maxDistance);
        if (!hit || !hit.entity) return null;
        const ent = hit.entity;

        // Java Edition Creeper#mobInteract 準拠: 火打石と打ち金で強制起爆（キャンセル不可・耐久1消費）
        if (ent.type === MOB_TYPES.CREEPER && ent.deathTime === 0 && heldCfg.isFlintAndSteel === true && !ent.ignited) {
            ent.ignited = true;
            ent.swelling = true;
            ent.path = null;
            playMobSfx(ent.type, "primed", ent.x, ent.y + 0.8, ent.z);
            return { handled: true, action: "ignite_creeper", toolWear: 1, consumeItem: false };
        }

        if (ent.type === MOB_TYPES.SHEEP && ent.deathTime === 0 && isSpecial) {
            // 1. ハサミによる毛刈り (Java Edition Sheep#shear: 大人のみ・1〜3個ドロップ・耐久1消費)
            if (heldCfg.isShears === true && shearSheepEntity(ent)) {
                return { handled: true, action: "shear", toolWear: 1, consumeItem: false };
            }

            // 2. 染料による16色染色 (Java Edition DyeItem#interactLivingEntity)
            if (heldCfg.isDye === true && Number.isInteger(heldCfg.dyeColor)) {
                const nextColor = heldCfg.dyeColor & 15;
                if (ent.woolColor !== nextColor) {
                    ent.woolColor = nextColor;
                    ent.persistent = true;
                    if (typeof ent.mesh.userData.setSheepAppearance === "function") {
                        ent.mesh.userData.setSheepAppearance(ent.woolColor, ent.sheared);
                    }
                    ent._lastTintState = -1;
                    return { handled: true, action: "dye", toolWear: 0, consumeItem: true };
                }
            }
        }

        // 3. Java Edition Animal#mobInteract 準拠: 好物アイテムによるエサやり（発情 or 子供の成長10%短縮）
        if (ent.deathTime === 0 && isBreedFoodForDef(ent.def, heldKey)) {
            if (ent.isBaby) {
                ent.babyAgeTicks = Math.max(0, ent.babyAgeTicks - Math.max(200, Math.floor(ent.babyAgeTicks * 0.1)));
                ent.persistent = true;
                if (typeof spawnEffectParticle === "function") {
                    for (let k = 0; k < 5; k++) {
                        spawnEffectParticle(
                            "smoke",
                            ent.x + (Math.random() - 0.5) * 0.5,
                            ent.y + ent.def.height * 0.4 + Math.random() * 0.3,
                            ent.z + (Math.random() - 0.5) * 0.5,
                            0, 0.05, 0, 0.7
                        );
                    }
                }
                return { handled: true, action: "feed_baby", toolWear: 0, consumeItem: true };
            }

            if (ent.breedCooldown === 0 && ent.inLoveTicks === 0) {
                ent.inLoveTicks = 600; // 30秒間 発情状態
                ent.persistent = true;
                if (typeof spawnEffectParticle === "function") {
                    for (let k = 0; k < 7; k++) {
                        spawnEffectParticle(
                            "redstone",
                            ent.x + (Math.random() - 0.5) * ent.def.width,
                            ent.y + ent.def.height * 0.8 + Math.random() * 0.4,
                            ent.z + (Math.random() - 0.5) * ent.def.width,
                            0, 0.04, 0, 1.1
                        );
                    }
                }
                return { handled: true, action: "feed_love", toolWear: 0, consumeItem: true };
            }
        }

        return null;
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

        if (!ent.isBaby && typeof onMobDrop === "function" && ent.def.drops && ent.def.drops.length > 0) {
            for (let i = 0; i < ent.def.drops.length; i++) {
                const d = ent.def.drops[i];
                if (ent.type === MOB_TYPES.SHEEP && d.key === "WHITE_WOOL" && ent.sheared) continue;
                const minC = d.min ?? 1;
                const maxC = d.max ?? minC;
                let count = minC + ((Math.random() * (maxC - minC + 1)) | 0);
                if (ent.lastHurtByPlayerTicks > 0 && ent.lastLootingLevel > 0 && d.key !== "WHITE_WOOL") {
                    count += ((Math.random() * (ent.lastLootingLevel + 1)) | 0);
                }
                if (count > 0) {
                    let dropKey = (ent.diedOnFire && d.cookedKey) ? d.cookedKey : d.key;
                    if (ent.type === MOB_TYPES.SHEEP && d.key === "WHITE_WOOL") {
                        dropKey = (SHEEP_COLORS[ent.woolColor] || SHEEP_COLORS[0]).woolKey;
                    }
                    onMobDrop(dropKey, Math.floor(ent.x), Math.floor(ent.y), Math.floor(ent.z), count);
                }
            }
        }

        if (!ent.isBaby && ent.lastHurtByPlayerTicks > 0 && typeof onMobXp === "function" && ent.def.xpReward) {
            const minXp = ent.def.xpReward[0] | 0;
            const maxXp = ent.def.xpReward[1] | 0;
            const xp = minXp + ((Math.random() * (Math.max(0, maxXp - minXp) + 1)) | 0);
            if (xp > 0) {
                onMobXp(xp, ent.x, ent.y + ent.def.height * 0.5, ent.z);
            }
        }
    }

    function isDirectHazardBlockId(id) {
        if (id <= 0) return false;
        if (blockTypes) {
            if (id === blockTypes.LAVA || id === blockTypes.FIRE || id === blockTypes.CACTUS) return true;
        }
        const cfg = blockConfigFastArray[id];
        return !!(cfg && (cfg.geometryType === "fire" || cfg.isHazard === true));
    }

    function isFenceOrWallGeometry(gType) {
        return gType === "fence" || gType === "pane" || gType === "wall";
    }

    /**
     * Java Edition WalkNodeEvaluator#checkNeighbourBlocks 準拠:
     * 水平8近傍＋足元に溶岩・炎・サボテンがあるセルを DANGER と判定して擦り傷事故を防止
     */
    function hasAdjacentDirectHazard(bx, by, bz, needHeight) {
        const yMax = Math.min(chunkHeight - 1, by + needHeight - 1);
        const yMin = Math.max(0, by - 1);
        for (let dx = -1; dx <= 1; dx++) {
            for (let dz = -1; dz <= 1; dz++) {
                if (dx === 0 && dz === 0) continue;
                for (let y = yMin; y <= yMax; y++) {
                    if (isDirectHazardBlockId(getWorldBlockIdLoaded(bx + dx, y, bz + dz))) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    /**
     * Java Edition WalkNodeEvaluator (BlockPathTypes) 準拠の足場評価
     * @returns {number} NODE_BLOCKED(0) | NODE_WATER(1) | NODE_DANGER(2) | NODE_LEAVES(3) | NODE_WALKABLE(4)
     */
    function evaluateNodeType(bx, by, bz, needHeight, isWideMob = false) {
        if (by <= 0 || by + needHeight >= chunkHeight) return NODE_BLOCKED;
        if (!isChunkLoaded(bx >> 4, bz >> 4)) return NODE_BLOCKED;

        let hasWater = false;
        let standingOnLowBlock = false;
        let lowBlockTopRel = 0;

        for (let dy = 0; dy < needHeight; dy++) {
            const id = getWorldBlockIdLoaded(bx, by + dy, bz);
            if (id <= 0) continue;
            if (isDirectHazardBlockId(id)) return NODE_BLOCKED;
            if (blockTypes && id === blockTypes.WATER) { hasWater = true; continue; }
            const cfg = blockConfigFastArray[id];
            if (!cfg) continue;
            // Java Edition WalkNodeEvaluator 準拠: レール上へは通常経路探索で踏み込まない
            if (cfg.isRail === true) return NODE_BLOCKED;
            if (cfg.collision === false) continue;

            // カーペット・雪層・下付きハーフブロック・階段・ベッド等(高さ<=0.6m)は障害物ではなく足場として通過可
            if (dy === 0 && !isFenceOrWallGeometry(cfg.geometryType)) {
                const topRel = getBlockTopY(bx, by, bz) - by;
                if (Number.isFinite(topRel) && topRel > 0 && topRel <= ENTITY_STEP_HEIGHT + 0.02) {
                    standingOnLowBlock = true;
                    lowBlockTopRel = topRel;
                    continue;
                }
            }
            return NODE_BLOCKED;
        }
        if (hasWater) return NODE_WATER;

        if (standingOnLowBlock && lowBlockTopRel > 0.1) {
            const topNeedY = by + Math.ceil(lowBlockTopRel + needHeight - 0.1) - 1;
            if (topNeedY >= by + needHeight && topNeedY < chunkHeight && isSolidBlockAt(bx, topNeedY, bz)) {
                return NODE_BLOCKED;
            }
        }

        let isLeafFloor = false;
        if (!standingOnLowBlock) {
            const floorId = getWorldBlockIdLoaded(bx, by - 1, bz);
            if (isDirectHazardBlockId(floorId)) return NODE_BLOCKED;
            if (blockTypes && floorId === blockTypes.WATER) return NODE_WATER;
            if (floorId <= 0) return NODE_BLOCKED;

            const floorCfg = blockConfigFastArray[floorId];
            if (!floorCfg || floorCfg.collision === false) return NODE_BLOCKED;
            if (isFenceOrWallGeometry(floorCfg.geometryType)) return NODE_BLOCKED;
            isLeafFloor = (floorCfg.geometryType === "leaves");
        }

        // 幅広モブ(クモ1.4m等)は1マス幅の狭い両側壁の隙間を避ける
        if (isWideMob) {
            const blockPX = isSolidBlockAt(bx + 1, by, bz);
            const blockNX = isSolidBlockAt(bx - 1, by, bz);
            const blockPZ = isSolidBlockAt(bx, by, bz + 1);
            const blockNZ = isSolidBlockAt(bx, by, bz - 1);
            if ((blockPX && blockNX) || (blockPZ && blockNZ)) return NODE_BLOCKED;
        }

        if (hasAdjacentDirectHazard(bx, by, bz, needHeight)) return NODE_DANGER;
        if (isLeafFloor) return NODE_LEAVES;

        return NODE_WALKABLE;
    }

    /**
     * Java Edition LandRandomPos / WaterAvoidingRandomStrollGoal 準拠:
     * 水・溶岩・炎・サボテン・危険隣接・葉・崖を避けた乾燥地面の目的地を最大10回サンプリング
     */
    function findRandomLandTarget(ent, maxDistXZ = 10, maxDistY = 4) {
        const sx = Math.floor(ent.x);
        const sy = Math.floor(ent.y + 0.5);
        const sz = Math.floor(ent.z);
        const needH = Math.max(1, Math.ceil(ent.def.height));
        const isWide = ent.def.width > 1.0;

        for (let attempt = 0; attempt < 10; attempt++) {
            const tx = sx + ((Math.random() * (maxDistXZ * 2 + 1)) | 0) - maxDistXZ;
            const tz = sz + ((Math.random() * (maxDistXZ * 2 + 1)) | 0) - maxDistXZ;
            if (tx === sx && tz === sz) continue;

            // 上下 maxDistY 範囲から最初の安全な乾燥地面を探す
            for (let dy = maxDistY; dy >= -maxDistY; dy--) {
                const ty = sy + dy;
                if (evaluateNodeType(tx, ty, tz, needH, isWide) === NODE_WALKABLE) {
                    return { x: tx, y: ty, z: tz };
                }
            }
        }
        return null;
    }

    // （Java Edition 準拠: 水中からの強制岸逃げは廃止し、FloatGoal＋WaterAvoidingRandomStrollGoal へ統一）

    /**
      * 指定ブロックの実衝突ボックス最大 Y 座標（ワールド座標）を返す
      * ハーフブロック(0.5)・ベッド(9/16)・耕地(15/16)・フェンス(1.5)を正確に反映
      */
    function getBlockTopY(bx, by, bz) {
        if (by < 0) return by + 1.0;
        if (by >= chunkHeight) return -Infinity;
        const raw = getWorldRawLoaded ? getWorldRawLoaded(bx, by, bz) : getWorldBlockIdLoaded(bx, by, bz);
        if (raw <= 0) return -Infinity;

        const id = getWorldRawLoaded ? getRawBlockId(raw) : raw;
        const cfg = blockConfigFastArray[id];
        if (!cfg || cfg.collision === false) return -Infinity;

        const gType = cfg.geometryType;
        if (!getWorldRawLoaded || isFastFullCubeCollision(cfg)) {
            return by + 1.0;
        }

        const meta = getRawLocalState(raw);
        const relBoxes = getCollisionBoxesReadOnly(gType, meta);
        const tMeta = getTransformMeta(id, meta);
        let maxY = -Infinity;
        for (let j = 0, len = relBoxes.length; j < len; j++) {
            let src = relBoxes[j];
            if (tMeta !== 0) {
                applyRotationToCollisionBox(src, tMeta, _collRotBox);
                src = _collRotBox;
            }
            const top = by + src.max.y;
            if (top > maxY) maxY = top;
        }
        return maxY;
    }

    function getBlockBottomY(bx, by, bz) {
        if (by < 0) return by;
        if (by >= chunkHeight) return Infinity;
        const raw = getWorldRawLoaded ? getWorldRawLoaded(bx, by, bz) : getWorldBlockIdLoaded(bx, by, bz);
        if (raw <= 0) return Infinity;

        const id = getWorldRawLoaded ? getRawBlockId(raw) : raw;
        const cfg = blockConfigFastArray[id];
        if (!cfg || cfg.collision === false) return Infinity;

        const gType = cfg.geometryType;
        if (!getWorldRawLoaded || isFastFullCubeCollision(cfg)) {
            return by;
        }

        const meta = getRawLocalState(raw);
        const relBoxes = getCollisionBoxesReadOnly(gType, meta);
        const tMeta = getTransformMeta(id, meta);
        let minY = Infinity;
        for (let j = 0, len = relBoxes.length; j < len; j++) {
            let src = relBoxes[j];
            if (tMeta !== 0) {
                applyRotationToCollisionBox(src, tMeta, _collRotBox);
                src = _collRotBox;
            }
            const bot = by + src.min.y;
            if (bot < minY) minY = bot;
        }
        return minY;
    }

    /**
     * 指定足元座標が昼間の直射日光（天空光15）に晒されているか判定 (Java Edition FleeSunGoal 準拠)
     */
    function isExposedToSun(bx, feetY, bz, height) {
        if (getSkyLightFactor() < 0.72 || typeof getWorldLightCell !== "function") return false;
        const headY = Math.min(chunkHeight - 1, Math.floor(feetY + height - 0.1));
        if (isPrecipitationAt(bx, headY, bz)) return false;
        const cell = getWorldLightCell(bx, headY, bz);
        return cell >= 0 && ((cell >> 4) & 15) === 15;
    }

    /**
     * 延焼中のモブが消火用の最寄り水源を探す (Java Edition PanicGoal#lookForWater)
     * モブの背丈が確実に入れる水ブロックのみを候補にする
     */
    function findNearbyWaterTarget(ent, radius = 6) {
        if (!blockTypes || !blockTypes.WATER) return null;
        const sx = Math.floor(ent.x);
        const sy = Math.floor(ent.y + 0.5);
        const sz = Math.floor(ent.z);
        const needH = Math.max(1, Math.ceil(ent.def.height));
        const isWide = ent.def.width > 1.0;
        let best = null;
        let bestScore = Infinity;

        for (let dx = -radius; dx <= radius; dx++) {
            for (let dz = -radius; dz <= radius; dz++) {
                for (let dy = -2; dy <= 2; dy++) {
                    const wx = sx + dx, wy = sy + dy, wz = sz + dz;
                    if (getWorldBlockIdLoaded(wx, wy, wz) !== blockTypes.WATER) continue;
                    if (evaluateNodeType(wx, wy, wz, needH, isWide) !== NODE_WATER) continue;

                    // 複数マスの池では角の縁より周囲が水のマスをわずかに優先して落ちやすくする
                    let waterAdj = 0;
                    if (getWorldBlockIdLoaded(wx + 1, wy, wz) === blockTypes.WATER) waterAdj++;
                    if (getWorldBlockIdLoaded(wx - 1, wy, wz) === blockTypes.WATER) waterAdj++;
                    if (getWorldBlockIdLoaded(wx, wy, wz + 1) === blockTypes.WATER) waterAdj++;
                    if (getWorldBlockIdLoaded(wx, wy, wz - 1) === blockTypes.WATER) waterAdj++;

                    const score = Math.hypot(dx, dz) + Math.abs(dy) * 0.7 - waterAdj * 0.18;
                    if (score < bestScore) {
                        bestScore = score;
                        best = { x: wx, y: wy, z: wz, isWater: true };
                    }
                }
            }
        }
        return best;
    }

    /**
      * 昼間の日光下・炎上アンデッド用: 近傍7マスを網羅スキャンし、無ければ半径12マスから日陰または水を探索
      */
    function findSunShelterTarget(ent, radiusXZ = 12, radiusY = 4) {
        const sx = Math.floor(ent.x);
        const sy = Math.floor(ent.y + 0.5);
        const sz = Math.floor(ent.z);
        const needH = Math.max(1, Math.ceil(ent.def.height));
        const isWide = ent.def.width > 1.0;
        const burning = ent.fireTicks > 0;

        let best = null;
        let bestScore = Infinity;

        const evaluateCandidate = (dx, dz, ySpan) => {
            const tx = sx + dx;
            const tz = sz + dz;
            const distXZ = Math.hypot(dx, dz);
            if (distXZ >= bestScore + 2.0) return;
            for (let dy = ySpan; dy >= -ySpan; dy--) {
                const ty = sy + dy;
                const t = evaluateNodeType(tx, ty, tz, needH, isWide);
                if (t === NODE_WATER && blockTypes && getWorldBlockIdLoaded(tx, ty, tz) === blockTypes.WATER) {
                    const score = distXZ + Math.abs(dy) * 0.9 - (burning ? 1.2 : 0.0);
                    if (score < bestScore) {
                        bestScore = score;
                        best = { x: tx, y: ty, z: tz, isWater: true };
                    }
                    return;
                }
                if ((t === NODE_WALKABLE || t === NODE_LEAVES) && !isExposedToSun(tx, ty, tz, ent.def.height)) {
                    const score = distXZ + Math.abs(dy) * 0.9;
                    if (score < bestScore) {
                        bestScore = score;
                        best = { x: tx, y: ty, z: tz, isWater: false };
                    }
                    return;
                }
            }
        };

        // 1. 周囲7マス以内を確実に網羅（小さな木陰・軒下・池を見落とさない）
        const nearR = 7;
        for (let dx = -nearR; dx <= nearR; dx++) {
            for (let dz = -nearR; dz <= nearR; dz++) {
                if (dx === 0 && dz === 0) continue;
                evaluateCandidate(dx, dz, 3);
            }
        }
        if (best) return best;

        // 2. 近傍に無ければ半径 radiusXZ 内をサンプリング
        for (let attempt = 0; attempt < 36; attempt++) {
            const dx = ((Math.random() * (radiusXZ * 2 + 1)) | 0) - radiusXZ;
            const dz = ((Math.random() * (radiusXZ * 2 + 1)) | 0) - radiusXZ;
            if (dx === 0 && dz === 0) continue;
            evaluateCandidate(dx, dz, radiusY);
        }
        return best;
    }

    /**
     * 炎・溶岩の中に閉じ込められたモブ向けの最寄り安全マス探索（水優先、なければ炎外の陸地）
     */
    function findEscapeFromFireTarget(ent, radius = 6) {
        const water = findNearbyWaterTarget(ent, radius);
        if (water) return water;

        const sx = Math.floor(ent.x);
        const sy = Math.floor(ent.y + 0.5);
        const sz = Math.floor(ent.z);
        const needH = Math.max(1, Math.ceil(ent.def.height));
        const isWide = ent.def.width > 1.0;

        let best = null;
        let bestDistSq = Infinity;
        for (let dx = -radius; dx <= radius; dx++) {
            for (let dz = -radius; dz <= radius; dz++) {
                const dSq = dx * dx + dz * dz;
                if (dSq === 0 || dSq >= bestDistSq) continue;
                for (let dy = 1; dy >= -2; dy--) {
                    const ty = sy + dy;
                    const t = evaluateNodeType(sx + dx, ty, sz + dz, needH, isWide);
                    if (t === NODE_WALKABLE || t === NODE_LEAVES || t === NODE_DANGER) {
                        bestDistSq = dSq;
                        best = { x: sx + dx, y: ty, z: sz + dz, isWater: false };
                        break;
                    }
                }
            }
        }
        return best;
    }

    /**
      * 同一高さの2点間を肩幅込みで安全に直線移動できるか判定（パス平滑化用）
      */
    function canWalkStraightFlat(x0, z0, x1, z1, y, halfW, needH, isWide, allowWater) {
        const dx = x1 - x0;
        const dz = z1 - z0;
        const dist = Math.hypot(dx, dz);
        if (dist < 0.25) return true;

        const dirX = dx / dist;
        const dirZ = dz / dist;
        const sideMargin = halfW + 0.14;
        const sideX = -dirZ * sideMargin;
        const sideZ = dirX * sideMargin;
        const steps = Math.ceil(dist * 3.0);

        for (let s = 1; s <= steps; s++) {
            const f = s / steps;
            const cx = x0 + dx * f;
            const cz = z0 + dz * f;

            for (let lat = -1; lat <= 1; lat++) {
                const bx = Math.floor(cx + sideX * lat);
                const bz = Math.floor(cz + sideZ * lat);
                const t = evaluateNodeType(bx, y, bz, needH, isWide);
                if (t === NODE_WALKABLE || t === NODE_LEAVES || (allowWater && t === NODE_WATER)) {
                    continue;
                }
                return false;
            }
        }
        return true;
    }

    /**
     * グリッドパス上の不要な折れ曲がり（ジグザグ）を間引き、任意の角度へ滑らかに直進させる
     */
    function smoothGridPath(ent, pts, allowWater) {
        if (!pts || pts.length <= 1) return pts;
        const halfW = ent.def.width * 0.5;
        const needH = Math.max(1, Math.ceil(ent.def.height));
        const isWide = ent.def.width > 1.0;

        const smoothed = [];
        let anchorX = ent.x;
        let anchorY = Math.floor(ent.y + 0.5);
        let anchorZ = ent.z;
        let idx = 0;

        while (idx < pts.length) {
            let farthest = idx;
            const targetY = pts[idx].y;
            if (targetY === anchorY) {
                for (let j = pts.length - 1; j > idx; j--) {
                    if (pts[j].y !== anchorY) continue;
                    if (canWalkStraightFlat(anchorX, anchorZ, pts[j].x, pts[j].z, anchorY, halfW, needH, isWide, allowWater)) {
                        farthest = j;
                        break;
                    }
                }
            }
            const chosen = pts[farthest];
            smoothed.push(chosen);
            anchorX = chosen.x;
            anchorY = chosen.y;
            anchorZ = chosen.z;
            idx = farthest + 1;
        }
        return smoothed;
    }

    /**
     * 軽量グリッド 8方向 A* 経路探索 (Java Edition WalkNodeEvaluator 準拠:
     * 斜め移動＋角抜け防止 / 水+8(消火時は0) / 危険隣接+16 / 葉+1.5 / 最大安全落下3マス / パス直線平滑化)
     */
    function computeGridPath(ent, goalX, goalY, goalZ, allowWater, options = null) {
        const exactGoal = !!(options && options.exactGoal);
        const preferWater = !!(options && options.preferWater);
        const allowFire = !!(options && options.allowFire);
        const sx = Math.floor(ent.x);
        const sy = Math.floor(ent.y + 0.5);
        const sz = Math.floor(ent.z);
        const needH = Math.max(1, Math.ceil(ent.def.height));
        const isWide = ent.def.width > 1.0;

        const heuristic = (x, y, z) => Math.hypot(goalX - x, goalZ - z) + Math.abs(goalY - y);

        // すでに目標マスの真上・縁に引っかかっている場合も、中心まで踏み込んで確実に水へ落とす
        if (exactGoal && sx === goalX && sz === goalZ && Math.abs(goalY - sy) <= 1) {
            if (preferWater && !ent.inWater) {
                return [{ x: goalX + 0.5, y: goalY, z: goalZ + 0.5 }];
            }
            const remDistSq = (goalX + 0.5 - ent.x) ** 2 + (goalZ + 0.5 - ent.z) ** 2;
            if (remDistSq > 0.04) {
                return [{ x: goalX + 0.5, y: goalY, z: goalZ + 0.5 }];
            }
            return null;
        }

        const startH = heuristic(sx, sy, sz);
        if (startH < 0.5) return null;

        const evalNodeForPath = (bx, by, bz) => {
            const baseType = evaluateNodeType(bx, by, bz, needH, isWide);
            if (baseType !== NODE_BLOCKED || !allowFire || !blockTypes || !blockTypes.FIRE) return baseType;
            // 炎の中から脱出中のみ、溶岩・サボテン・壁を除いた炎セルを一時通過可能にする
            if (by <= 0 || by + needH >= chunkHeight || !isChunkLoaded(bx >> 4, bz >> 4)) return NODE_BLOCKED;
            const floorId = getWorldBlockIdLoaded(bx, by - 1, bz);
            if (floorId <= 0 || (blockTypes.LAVA && floorId === blockTypes.LAVA) || (blockTypes.CACTUS && floorId === blockTypes.CACTUS)) return NODE_BLOCKED;
            const floorCfg = blockConfigFastArray[floorId];
            if (!floorCfg || floorCfg.collision === false || isFenceOrWallGeometry(floorCfg.geometryType)) return NODE_BLOCKED;
            for (let dy = 0; dy < needH; dy++) {
                const id = getWorldBlockIdLoaded(bx, by + dy, bz);
                if (id <= 0 || id === blockTypes.FIRE) continue;
                if (id === blockTypes.WATER) return NODE_WATER;
                if (id === blockTypes.LAVA || (blockTypes.CACTUS && id === blockTypes.CACTUS)) return NODE_BLOCKED;
                const cfg = blockConfigFastArray[id];
                if (cfg && cfg.collision !== false) return NODE_BLOCKED;
            }
            return NODE_DANGER;
        };

        const canUseNode = (t) => (
            t === NODE_WALKABLE ||
            t === NODE_LEAVES ||
            t === NODE_DANGER ||
            (allowWater && t === NODE_WATER)
        );

        const getNodeFloorY = (bx, by, bz) => {
            const selfTop = getBlockTopY(bx, by, bz);
            if (Number.isFinite(selfTop) && (selfTop - by) <= ENTITY_STEP_HEIGHT + 0.02) {
                return selfTop;
            }
            const top = getBlockTopY(bx, by - 1, bz);
            return Number.isFinite(top) ? top : by;
        };

        if (++_pfStampVal >= 0x7FFFFFF0) {
            _pfStamp.fill(0);
            _pfStampVal = 1;
        }
        const stamp = _pfStampVal;

        const startIdx = ((PF_HALF_XZ * PF_SPAN_XZ) + PF_HALF_XZ) * PF_SPAN_Y + PF_HALF_Y;
        _pfStamp[startIdx] = stamp;
        _pfState[startIdx] = 1;
        _pfG[startIdx] = 0;
        _pfParent[startIdx] = -1;

        let heapSize = 0;
        const heapPush = (cellIdx, fVal) => {
            if (heapSize >= PF_HEAP_CAP) return;
            let pos = heapSize++;
            while (pos > 0) {
                const parentPos = (pos - 1) >> 1;
                if (_pfHeapF[parentPos] <= fVal) break;
                _pfHeapIdx[pos] = _pfHeapIdx[parentPos];
                _pfHeapF[pos] = _pfHeapF[parentPos];
                pos = parentPos;
            }
            _pfHeapIdx[pos] = cellIdx;
            _pfHeapF[pos] = fVal;
        };

        const heapPop = () => {
            const topIdx = _pfHeapIdx[0];
            heapSize--;
            if (heapSize > 0) {
                const lastIdx = _pfHeapIdx[heapSize];
                const lastF = _pfHeapF[heapSize];
                let pos = 0;
                const half = heapSize >> 1;
                while (pos < half) {
                    let child = (pos << 1) + 1;
                    const right = child + 1;
                    if (right < heapSize && _pfHeapF[right] < _pfHeapF[child]) {
                        child = right;
                    }
                    if (lastF <= _pfHeapF[child]) break;
                    _pfHeapIdx[pos] = _pfHeapIdx[child];
                    _pfHeapF[pos] = _pfHeapF[child];
                    pos = child;
                }
                _pfHeapIdx[pos] = lastIdx;
                _pfHeapF[pos] = lastF;
            }
            return topIdx;
        };

        heapPush(startIdx, startH);

        let bestNodeIdx = startIdx;
        let bestH = startH;
        let expanded = 0;
        const baseMaxExpand = exactGoal ? 380 : 260;
        const MAX_EXPAND = (pathExpandBudgetUsed >= MAX_PATH_EXPAND_PER_TICK) ? 64 : baseMaxExpand;

        while (heapSize > 0 && expanded < MAX_EXPAND) {
            const curIdx = heapPop();
            if (_pfState[curIdx] === 2) continue;
            _pfState[curIdx] = 2;
            expanded++;
            pathExpandBudgetUsed++;

            const cDy = curIdx & 31;
            const cRem = curIdx >>> 5;
            const cDz = cRem % PF_SPAN_XZ;
            const cDx = (cRem - cDz) / PF_SPAN_XZ;
            const curX = sx + cDx - PF_HALF_XZ;
            const curY = sy + cDy - PF_HALF_Y;
            const curZ = sz + cDz - PF_HALF_XZ;
            const curG = _pfG[curIdx];

            const ch = heuristic(curX, curY, curZ);
            if (ch < bestH) {
                bestH = ch;
                bestNodeIdx = curIdx;
            }
            const reached = exactGoal
                ? (curX === goalX && curZ === goalZ && Math.abs(goalY - curY) <= 1)
                : (Math.abs(goalX - curX) <= 1 && Math.abs(goalZ - curZ) <= 1 && Math.abs(goalY - curY) <= 1);
            if (reached) {
                bestNodeIdx = curIdx;
                break;
            }

            const curFloorTop = getNodeFloorY(curX, curY, curZ);

            for (let d = 0; d < 8; d++) {
                const ddx = PATH_DIR_DX[d];
                const ddz = PATH_DIR_DZ[d];
                const nx = curX + ddx;
                const nz = curZ + ddz;
                if (Math.abs(nx - sx) > 22 || Math.abs(nz - sz) > 22) continue;

                const isDiag = d >= 4;
                if (isDiag) {
                    const sideA = evalNodeForPath(curX + ddx, curY, curZ);
                    const sideB = evalNodeForPath(curX, curY, curZ + ddz);
                    if (!canUseNode(sideA) || !canUseNode(sideB) || (!allowFire && (sideA === NODE_DANGER || sideB === NODE_DANGER))) {
                        continue;
                    }
                    // 斜め角のどちらかに実段差0.6m超のブロックがある場合は角擦り防止で禁止
                    if (
                        (getNodeFloorY(curX + ddx, curY, curZ) - curFloorTop) > ENTITY_STEP_HEIGHT + 0.02 ||
                        (getNodeFloorY(curX, curY, curZ + ddz) - curFloorTop) > ENTITY_STEP_HEIGHT + 0.02
                    ) {
                        continue;
                    }
                }

                // 同じ高さ -> 1段登り(実段差<=1.25mのみ) -> 1〜3段降り（4段以上の崖落下は禁止）
                let ny = -1;
                let nType = NODE_BLOCKED;

                const sameType = evalNodeForPath(nx, curY, nz);
                if (canUseNode(sameType) && (getNodeFloorY(nx, curY, nz) - curFloorTop) <= 1.25) {
                    ny = curY;
                    nType = sameType;
                } else {
                    const headClear = !isSolidBlockAt(curX, curY + needH, curZ);
                    if (headClear) {
                        const upType = evalNodeForPath(nx, curY + 1, nz);
                        if (canUseNode(upType)) {
                            const upFloorTop = getNodeFloorY(nx, curY + 1, nz);
                            if ((upFloorTop - curFloorTop) <= 1.25) {
                                if (!isDiag || (!isSolidBlockAt(curX + ddx, curY + 1, curZ) && !isSolidBlockAt(curX, curY + 1, curZ + ddz))) {
                                    ny = curY + 1;
                                    nType = upType;
                                }
                            }
                        }
                    }

                    if (ny < 0 && !isSolidBlockAt(nx, curY, nz)) {
                        for (let drop = 1; drop <= 3; drop++) {
                            const dyVal = curY - drop;
                            const dropType = evalNodeForPath(nx, dyVal, nz);
                            if (canUseNode(dropType)) {
                                ny = dyVal;
                                nType = dropType;
                                break;
                            }
                            if (isSolidBlockAt(nx, dyVal, nz)) break;
                        }
                    }
                }

                if (ny < 0) continue;
                const nDy = ny - sy + PF_HALF_Y;
                if (nDy < 0 || nDy >= PF_SPAN_Y) continue;
                const nDx = nx - sx + PF_HALF_XZ;
                const nDz = nz - sz + PF_HALF_XZ;
                const nIdx = ((nDx * PF_SPAN_XZ) + nDz) * PF_SPAN_Y + nDy;

                const visitedNow = (_pfStamp[nIdx] === stamp);
                if (visitedNow && _pfState[nIdx] === 2) continue;

                let stepCost = PATH_DIR_COST[d] + (ny > curY ? 0.3 : 0.0);
                if (nType === NODE_WATER) stepCost += (preferWater ? 0.0 : 8.0);
                else if (nType === NODE_DANGER) stepCost += 16.0;
                else if (nType === NODE_LEAVES) stepCost += 1.5;

                const tentativeG = curG + stepCost;
                if (visitedNow && tentativeG >= _pfG[nIdx]) continue;

                _pfStamp[nIdx] = stamp;
                _pfState[nIdx] = 1;
                _pfG[nIdx] = tentativeG;
                _pfParent[nIdx] = curIdx;

                const nh = heuristic(nx, ny, nz) * 1.001;
                heapPush(nIdx, tentativeG + nh);
            }
        }

        if (bestNodeIdx < 0 || _pfParent[bestNodeIdx] < 0) return null;
        const pts = [];
        let nodeIdx = bestNodeIdx;
        while (nodeIdx >= 0 && _pfParent[nodeIdx] >= 0) {
            const pDy = nodeIdx & 31;
            const pRem = nodeIdx >>> 5;
            const pDz = pRem % PF_SPAN_XZ;
            const pDx = (pRem - pDz) / PF_SPAN_XZ;
            pts.push({
                x: sx + pDx - PF_HALF_XZ + 0.5,
                y: sy + pDy - PF_HALF_Y,
                z: sz + pDz - PF_HALF_XZ + 0.5
            });
            nodeIdx = _pfParent[nodeIdx];
        }
        pts.reverse();
        return smoothGridPath(ent, pts, allowWater);
    }

    /**
      * 移動直前のリアルタイム危険回避（Java Edition 準拠:
      * 溶岩・炎・サボテン・4マス超の崖は肩幅3点で常に回避、ただし既に炎/溶岩の中にいる場合は脱出移動を妨げない）
      */
    function isHazardousAhead(ent, moveDirX, moveDirZ) {
        if (ent.inLava) return false;
        const halfW = ent.def.width * 0.5;
        const probeDist = halfW + 0.38;
        const sideX = -moveDirZ * (halfW * 0.8);
        const sideZ = moveDirX * (halfW * 0.8);
        const curBX = Math.floor(ent.x);
        const curBZ = Math.floor(ent.z);
        const fy = Math.floor(ent.y + 0.5);
        const needH = Math.max(1, Math.ceil(ent.def.height));
        const avoidWater = (!ent.inWater && !ent.pathAllowsWater && ent.fireTicks <= 0);
        const alreadyNearHazard = ent.inCactus || hasAdjacentDirectHazard(curBX, fy, curBZ, needH);

        // 既に炎・サボテンに接触中の場合は、正面に溶岩・サボテンへ突っ込む方向だけ止め、離脱方向は全面許可
        if (ent.inFire || ent.inCactus) {
            const fxEsc = Math.floor(ent.x + moveDirX * probeDist);
            const fzEsc = Math.floor(ent.z + moveDirZ * probeDist);
            for (let dy = -1; dy < needH; dy++) {
                const bid = getWorldBlockIdLoaded(fxEsc, fy + dy, fzEsc);
                if (blockTypes && bid === blockTypes.LAVA) return true;
                if (ent.inCactus && blockTypes && bid === blockTypes.CACTUS && (fxEsc !== curBX || fzEsc !== curBZ)) return true;
            }
            return false;
        }

        // 1. 危険隣接時は正面中心のみチェック（横のサボテン掠りで離脱まで止まらないようにする）
        const probeCount = alreadyNearHazard ? 1 : 3;
        const lateralOffsets = [0, 1, -1];
        for (let s = 0; s < probeCount; s++) {
            const px = Math.floor(ent.x + moveDirX * probeDist + sideX * lateralOffsets[s]);
            const pz = Math.floor(ent.z + moveDirZ * probeDist + sideZ * lateralOffsets[s]);
            for (let dy = -1; dy < needH; dy++) {
                if (isDirectHazardBlockId(getWorldBlockIdLoaded(px, fy + dy, pz))) {
                    return true;
                }
            }
        }

        const fx = Math.floor(ent.x + moveDirX * probeDist);
        const fz = Math.floor(ent.z + moveDirZ * probeDist);
        if (fx === curBX && fz === curBZ) return false;

        const isSafeNode = (t) => (
            t === NODE_WALKABLE ||
            t === NODE_LEAVES ||
            (!avoidWater && t === NODE_WATER) ||
            (alreadyNearHazard && t === NODE_DANGER)
        );

        const frontType = evaluateNodeType(fx, fy, fz, needH, false);
        if (isSafeNode(frontType)) return false;
        if (frontType === NODE_WATER && avoidWater) return true;
        if (frontType === NODE_DANGER && !alreadyNearHazard) return true;

        // 1段上が安全な段差なら通過許可
        if (isSafeNode(evaluateNodeType(fx, fy + 1, fz, needH, false))) return false;

        // 進行先が安全な固体壁なら段差/壁登り判定へ委ねる
        if (isSolidBlockAt(fx, fy, fz) && !isDirectHazardBlockId(getWorldBlockIdLoaded(fx, fy, fz))) return false;

        // 段差降り先を3マス下まで確認（水・溶岩・炎・サボテン・4マス以上の崖はブロック）
        for (let drop = 1; drop <= 3; drop++) {
            const dy = fy - drop;
            if (isDirectHazardBlockId(getWorldBlockIdLoaded(fx, dy, fz)) || isDirectHazardBlockId(getWorldBlockIdLoaded(fx, dy - 1, fz))) {
                return true;
            }
            const dType = evaluateNodeType(fx, dy, fz, needH, false);
            if (isSafeNode(dType)) return false;
            if (dType === NODE_WATER && avoidWater) return true;
            if (isSolidBlockAt(fx, dy, fz)) return true;
        }
        return true;
    }

    /**
     * 前方肩幅3点で実衝突ボックス高さを計測し、
     * stepHeight(0.6m)超〜ジャンプ到達高(1.25m)以内の段差があるときだけ true を返す
     * （ハーフブロック・ベッド・耕地・カーペット上での無駄ジャンプを完全防止）
     */
    function hasJumpableStepAhead(ent, moveDirX, moveDirZ, customProbeDist = null) {
        const halfW = ent.def.width * 0.5;
        const probeDist = customProbeDist !== null ? customProbeDist : (halfW + 0.35);
        const sideX = -moveDirZ * (halfW * 0.7);
        const sideZ = moveDirX * (halfW * 0.7);
        const baseY = Math.floor(ent.y);
        const offsets = [0, 1, -1];

        for (let i = 0; i < 3; i++) {
            const s = offsets[i];
            const px = ent.x + moveDirX * probeDist + sideX * s;
            const pz = ent.z + moveDirZ * probeDist + sideZ * s;
            const fx = Math.floor(px);
            const fz = Math.floor(pz);

            // 現在セルと1つ上のセルの実衝突上端を比較（耕地0.9375やスラブ0.5の上でも正確に計測）
            const top0 = getBlockTopY(fx, baseY, fz);
            const top1 = getBlockTopY(fx, baseY + 1, fz);
            const stepTop = (top1 > top0) ? top1 : top0;
            if (!Number.isFinite(stepTop)) continue;

            const deltaH = stepTop - ent.y;
            // 0.6m 以下はステップアップで自然に登れる（同じ高さのハーフブロック・耕地も含む）
            // 1.25m 超はフェンス(1.5m)や2段壁のためジャンプ不可
            if (deltaH <= ENTITY_STEP_HEIGHT + 0.02 || deltaH > 1.25) continue;

            // 飛び乗った先にモブ本体の背丈ぶんの空間があるか厳密確認
            if (hasSolidCollisionAt(fx + 0.5, stepTop + 0.02, fz + 0.5, Math.min(0.35, halfW * 0.8), ent.def.height - 0.05)) {
                continue;
            }
            return true;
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
        if (ent.rangedCooldown > 0) ent.rangedCooldown--;
        if (ent.leapCooldown > 0) ent.leapCooldown--;
        if (ent.hostileTicks > 0) ent.hostileTicks--;
        if (ent.revengeTimer > 0) ent.revengeTimer--;
        else ent.revengeTargetUuid = null;
        ent.bowAiming = false;

        // ------------------------------------------------------
        // 1. 優先度付きゴール選択 (Float -> Panic -> Revenge/Hostile AI -> WaterAvoidingRandomStroll)
        // ------------------------------------------------------
        let isHostileAI = (def.aiType === "chase_player" || def.aiType === "creeper" || def.aiType === "skeleton");
        if (def.aiType === "spider") {
            // Java Edition Spider 準拠: 暗い場所(実効光量 < 11)では敵対、昼間の明るい場所では反撃時のみ敵対
            let isDark = true;
            if (def.neutralInDaylight && typeof getWorldLightCell === "function") {
                const cell = getWorldLightCell(Math.floor(ent.x), Math.floor(ent.y + 0.5), Math.floor(ent.z));
                if (cell >= 0) {
                    const effSky = Math.floor(((cell >> 4) & 15) * getSkyLightFactor());
                    const blk = cell & 15;
                    isDark = Math.max(effSky, blk) < 11;
                }
            }
            isHostileAI = (ent.hostileTicks > 0 || isDark);
        }

        // 同士討ち反撃対象 (HurtByTargetGoal) またはプレイヤーを統一戦闘ターゲットへ解決
        let combatTarget = null;
        if (ent.revengeTargetUuid && !def.fleeOnHurt) {
            const revMob = getByUuid(ent.revengeTargetUuid);
            if (revMob && revMob.chunkActive && revMob.deathTime === 0 && revMob !== ent) {
                combatTarget = {
                    isMob: true,
                    mob: revMob,
                    x: revMob.x,
                    y: revMob.y,
                    z: revMob.z,
                    height: revMob.def.height
                };
            } else {
                ent.revengeTargetUuid = null;
                ent.revengeTimer = 0;
            }
        }
        if (!combatTarget && isHostileAI && targetable && playerPos) {
            combatTarget = {
                isMob: false,
                mob: null,
                x: playerPos.x,
                y: playerPos.y,
                z: playerPos.z,
                height: getPlayerHeight()
            };
        }

        let skeletonStrafeMove = false;
        let skeletonMoveX = 0;
        let skeletonMoveZ = 0;
        let directEscapeDirX = 0;
        let directEscapeDirZ = 0;
        let useDirectEscape = false;

        const isDaylight = getSkyLightFactor() >= 0.72;
        const canSeekSunShelter = !!(def.burnsInSunlight && isDaylight);
        const inSunNow = !!(canSeekSunShelter && !ent.inWater && isExposedToSun(Math.floor(ent.x), ent.y, Math.floor(ent.z), def.height));
        const hasCombatInRange = !!(
            combatTarget &&
            ((combatTarget.x - ent.x) ** 2 + (combatTarget.y - ent.y) ** 2 + (combatTarget.z - ent.z) ** 2) < (def.chaseRange * def.chaseRange)
        );
        // 昼間に日向にいるアンデッド（燃えているゾンビ・スケルトン、または日向のスケルトン）は非戦闘時に即座に日陰・水へ避難
        const needsSunShelter = !!(canSeekSunShelter && !hasCombatInRange && inSunNow && (ent.fireTicks > 0 || def.aiType === "skeleton"));
        const isSeekingFireEscape = !!(ent.inFire || ent.inLava || ent.inCactus) && !ent.swelling;

        if (isSeekingFireEscape) {
            // 1. 炎・溶岩・サボテンへ直接接触中は既存パスを即座に破棄して外へ脱出
            speedModifier = 1.25;
            if (ent.pathGoalType !== "escape") {
                ent.path = null;
                ent.pathGoalType = "none";
                ent.pathRepathCooldown = 0;
            }
            if ((!ent.path || ent.pathIndex >= ent.path.length) && ent.pathRepathCooldown <= 0) {
                const esc = ent.inCactus ? findRandomLandTarget(ent, 5, 2) : findEscapeFromFireTarget(ent, 6);
                if (esc) {
                    ent.path = computeGridPath(ent, esc.x, esc.y, esc.z, !ent.inCactus, {
                        exactGoal: !ent.inCactus,
                        preferWater: !!esc.isWater,
                        allowFire: ent.inFire
                    });
                    ent.pathIndex = 0;
                    ent.pathGoalType = ent.path ? "escape" : "none";
                    ent.pathAllowsWater = !ent.inCactus;
                    ent.pathTargetIsWater = !!esc.isWater;
                }
                ent.pathRepathCooldown = 6;
            }
            if (!ent.path || ent.pathIndex >= ent.path.length) {
                const sx = Math.floor(ent.x), sy = Math.floor(ent.y + 0.5), sz = Math.floor(ent.z);
                let bestScore = -Infinity;
                for (let d = 0; d < 8; d++) {
                    const nx = sx + PATH_DIR_DX[d];
                    const nz = sz + PATH_DIR_DZ[d];
                    if (isSolidBlockAt(nx, sy, nz) && isSolidBlockAt(nx, sy + 1, nz)) continue;
                    const nid = getWorldBlockIdLoaded(nx, sy, nz);
                    if (blockTypes && (nid === blockTypes.LAVA || nid === blockTypes.CACTUS)) continue;
                    let sc = 0;
                    if (!ent.inCactus && blockTypes && nid === blockTypes.WATER) sc += 20;
                    else if (!isDirectHazardBlockId(nid)) sc += 10;
                    if (!isSolidBlockAt(nx, sy, nz)) sc += 4;
                    sc += Math.random() * 0.5;
                    if (sc > bestScore) {
                        bestScore = sc;
                        const len = PATH_DIR_COST[d];
                        directEscapeDirX = PATH_DIR_DX[d] / len;
                        directEscapeDirZ = PATH_DIR_DZ[d] / len;
                        useDirectEscape = true;
                    }
                }
            }
        } else if (ent.panicTicks > 0 || (ent.fireTicks > 0 && def.fleeOnHurt && !ent.inWater)) {
            if (ent.panicTicks > 0) ent.panicTicks--;
            speedModifier = 1.25;
            if (ent.pathGoalType !== "panic") {
                ent.path = null;
                ent.pathGoalType = "none";
                ent.pathRepathCooldown = 0;
            }
            if ((!ent.path || ent.pathIndex >= ent.path.length) && ent.pathRepathCooldown <= 0) {
                // Java Edition PanicGoal#lookForWater 準拠: 動物が燃えているときのみ半径5mの水を探す
                const waterTarget = (ent.fireTicks > 0 && !ent.inWater) ? findNearbyWaterTarget(ent, 5) : null;
                const target = waterTarget || findRandomLandTarget(ent, 7, 3);
                if (target) {
                    const allowW = !!(waterTarget || ent.inWater);
                    ent.path = computeGridPath(ent, target.x, target.y, target.z, allowW, {
                        exactGoal: !!waterTarget,
                        preferWater: !!waterTarget,
                        allowFire: ent.inFire
                    });
                    ent.pathIndex = 0;
                    ent.pathGoalType = ent.path ? "panic" : "none";
                    ent.pathAllowsWater = allowW;
                    ent.pathTargetIsWater = !!waterTarget;
                }
                ent.pathRepathCooldown = 10;
            }
        } else if (needsSunShelter) {
            // 日向の散歩パスが残っていれば即座に破棄して日陰・水へ避難
            speedModifier = 1.15;
            if (ent.pathGoalType !== "shelter") {
                ent.path = null;
                ent.pathGoalType = "none";
                ent.pathRepathCooldown = 0;
            }
            if ((!ent.path || ent.pathIndex >= ent.path.length) && ent.pathRepathCooldown <= 0) {
                const shelter = findSunShelterTarget(ent, 12, 4);
                if (shelter) {
                    const isWaterShelter = !!shelter.isWater;
                    ent.path = computeGridPath(ent, shelter.x, shelter.y, shelter.z, isWaterShelter, {
                        exactGoal: true,
                        preferWater: isWaterShelter,
                        allowFire: ent.inFire
                    });
                    ent.pathIndex = 0;
                    ent.pathGoalType = ent.path ? "shelter" : "none";
                    ent.pathAllowsWater = isWaterShelter;
                    ent.pathTargetIsWater = isWaterShelter;
                }
                ent.pathRepathCooldown = 10;
            }
        } else if (combatTarget) {
            const dx = combatTarget.x - ent.x;
            const dy = combatTarget.y - ent.y;
            const dz = combatTarget.z - ent.z;
            const distSq = dx * dx + dy * dy + dz * dz;
            const rangeSq = def.chaseRange * def.chaseRange;

            if (distSq < rangeSq) {
                isChasingPlayer = true;
                const canSeeTarget = hasLineOfSight(
                    ent.x, ent.y + def.eyeHeight, ent.z,
                    combatTarget.x, combatTarget.y + combatTarget.height * 0.65, combatTarget.z
                );

                if (def.aiType === "creeper") {
                    // Java Edition SwellGoal 準拠: 視線が通る 3.0m 以内で起爆、7.0m 超または壁遮蔽で解除
                    if (ent.ignited) {
                        ent.swelling = true;
                    } else if (!ent.swelling && canSeeTarget && distSq <= 9.0) {
                        ent.swelling = true;
                    } else if (ent.swelling && (distSq > 49.0 || !canSeeTarget)) {
                        ent.swelling = false;
                    }

                    if (ent.swelling) {
                        ent.path = null;
                        ent.pathGoalType = "none";
                        ent.yaw = rotlerp(ent.yaw, Math.atan2(dx, dz), 0.25);
                    } else if (ent.pathRepathCooldown <= 0) {
                        const ptx = Math.floor(combatTarget.x);
                        const pty = Math.floor(combatTarget.y + 0.5);
                        const ptz = Math.floor(combatTarget.z);
                        ent.path = computeGridPath(ent, ptx, pty, ptz, true);
                        ent.pathIndex = 0;
                        ent.pathGoalType = ent.path ? "combat" : "none";
                        ent.pathAllowsWater = true;
                        ent.pathTargetIsWater = false;
                        ent.pathRepathCooldown = 12;
                    }
                } else if (def.aiType === "skeleton") {
                    const rRange = def.rangedRange || 15.0;
                    const canShoot = (distSq <= rRange * rRange) && canSeeTarget;

                    if (canShoot) {
                        ent.bowAiming = true;
                        ent.path = null;
                        const aimYaw = Math.atan2(dx, dz);
                        ent.yaw = rotlerp(ent.yaw, aimYaw, 0.3);

                        ent.strafeTimer--;
                        if (ent.strafeTimer <= 0) {
                            ent.strafeTimer = 20 + ((Math.random() * 20) | 0);
                            if (Math.random() < 0.35) ent.strafeDir = -ent.strafeDir;
                        }
                        const invH = 1.0 / Math.max(0.01, Math.hypot(dx, dz));
                        const fwdX = dx * invH;
                        const fwdZ = dz * invH;
                        const sideX = -fwdZ * ent.strafeDir;
                        const sideZ = fwdX * ent.strafeDir;
                        const backMult = (distSq < 25.0) ? -0.55 : (distSq > 100.0 ? 0.45 : 0.0);
                        const mx = sideX * 0.65 + fwdX * backMult;
                        const mz = sideZ * 0.65 + fwdZ * backMult;
                        const mLen = Math.hypot(mx, mz);
                        if (mLen > 0.05) {
                            const candX = mx / mLen;
                            const candZ = mz / mLen;
                            const stepIntoSun = def.burnsInSunlight && isDaylight && !ent.inWater &&
                                isExposedToSun(Math.floor(ent.x + candX * 0.8), ent.y, Math.floor(ent.z + candZ * 0.8), def.height);
                            if (!stepIntoSun) {
                                skeletonStrafeMove = true;
                                skeletonMoveX = candX;
                                skeletonMoveZ = candZ;
                            }
                        }

                        if (ent.rangedCooldown <= 0) {
                            ent.rangedCooldown = def.rangedCooldown || 40;
                            spawnSkeletonArrow(ent, combatTarget.x, combatTarget.y + combatTarget.height * 0.55, combatTarget.z);
                        }
                    } else if (ent.pathRepathCooldown <= 0) {
                        const ptx = Math.floor(combatTarget.x);
                        const pty = Math.floor(combatTarget.y + 0.5);
                        const ptz = Math.floor(combatTarget.z);
                        ent.path = computeGridPath(ent, ptx, pty, ptz, true);
                        ent.pathIndex = 0;
                        ent.pathGoalType = ent.path ? "combat" : "none";
                        ent.pathAllowsWater = true;
                        ent.pathTargetIsWater = false;
                        ent.pathRepathCooldown = 12;
                    }
                } else {
                    if (ent.pathRepathCooldown <= 0) {
                        const ptx = Math.floor(combatTarget.x);
                        const pty = Math.floor(combatTarget.y + 0.5);
                        const ptz = Math.floor(combatTarget.z);
                        ent.path = computeGridPath(ent, ptx, pty, ptz, true);
                        ent.pathIndex = 0;
                        ent.pathGoalType = ent.path ? "combat" : "none";
                        ent.pathAllowsWater = true;
                        ent.pathTargetIsWater = false;
                        ent.pathRepathCooldown = 12;
                    }

                    if (
                        def.aiType === "spider" &&
                        ent.onGround &&
                        ent.leapCooldown <= 0 &&
                        canSeeTarget &&
                        distSq >= 4.0 &&
                        distSq <= 16.0 &&
                        Math.abs(dy) <= 2.5 &&
                        Math.random() < 0.25
                    ) {
                        const invH = 1.0 / Math.max(0.01, Math.hypot(dx, dz));
                        ent.vx = ent.vx * 0.2 + dx * invH * 0.4;
                        ent.vz = ent.vz * 0.2 + dz * invH * 0.4;
                        ent.vy = 0.4;
                        ent.onGround = false;
                        ent.leapCooldown = 25;
                    }

                    const reach = def.attackRange + 0.3;
                    if (
                        def.attackDamage > 0 &&
                        ent.attackCooldown <= 0 &&
                        canSeeTarget &&
                        distSq <= reach * reach &&
                        Math.abs(dy) <= 1.8
                    ) {
                        ent.attackCooldown = def.attackCooldown;
                        if (combatTarget.isMob && combatTarget.mob) {
                            damageEntity(combatTarget.mob, def.attackDamage, {
                                attackerUuid: ent.uuid,
                                knockbackX: dx,
                                knockbackZ: dz,
                                knockback: 0.4
                            });
                            if (ent.type === MOB_TYPES.ZOMBIE && ent.fireTicks > 0 && Math.random() < 0.5) {
                                if (combatTarget.mob.fireTicks < 80) combatTarget.mob.fireTicks = 80;
                            }
                        } else if (typeof onDamagePlayer === "function") {
                            const fireOpts = (ent.type === MOB_TYPES.ZOMBIE && ent.fireTicks > 0 && Math.random() < 0.5)
                                ? { fireTicks: 80 }
                                : null;
                            onDamagePlayer(def.attackDamage, dx, dz, def.name, fireOpts);
                        }
                    }
                }
            } else {
                if (!ent.ignited) ent.swelling = false;
                if (ent.pathAllowsWater && !ent.inWater) {
                    ent.path = null;
                    ent.pathAllowsWater = false;
                }
            }
        } else if (ent.swelling && !ent.ignited) {
            ent.swelling = false;
        }

        // 羊の草食い＆羊毛再生 (Java Edition EatBlockGoal 準拠: 40 ticksかけて草を食べて毛が再生)
        if (ent.type === MOB_TYPES.SHEEP && ent.panicTicks <= 0 && !ent.inWater && !ent.inFire && ent.onGround && blockTypes && blockTypes.GRASS) {
            const gx = Math.floor(ent.x);
            const gy = Math.floor(ent.y - 0.1);
            const gz = Math.floor(ent.z);
            const standingOnGrass = (getWorldBlockIdLoaded(gx, gy, gz) === blockTypes.GRASS);

            if (ent.eatGrassTicks > 0) {
                ent.eatGrassTicks--;
                ent.path = null;
                ent.lookMode = "none";
                if (ent.eatGrassTicks === 4 && standingOnGrass) {
                    if (typeof onSheepEatGrass === "function") onSheepEatGrass(gx, gy, gz);
                    if (ent.sheared) {
                        ent.sheared = false;
                        if (typeof ent.mesh.userData.setSheepAppearance === "function") {
                            ent.mesh.userData.setSheepAppearance(ent.woolColor, false);
                        }
                        ent._lastTintState = -1;
                    }
                }
            } else if (standingOnGrass && (!ent.path || ent.pathIndex >= ent.path.length)) {
                const eatChance = ent.sheared ? (1 / 300) : (1 / 1000);
                if (Math.random() < eatChance) {
                    ent.eatGrassTicks = 40;
                    ent.path = null;
                    ent.lookMode = "none";
                }
            }
        } else if (ent.eatGrassTicks > 0) {
            ent.eatGrassTicks = 0;
        }

        // Java Edition BreedGoal 準拠: 発情中の同種ペアを見つけて歩み寄り、1.6m以内で子供モブを誕生させる
        let isBreedOrTemptMoving = false;
        if (
            !isSeekingFireEscape && !needsSunShelter && !isChasingPlayer &&
            ent.panicTicks <= 0 && !ent.isBaby && ent.inLoveTicks > 0 && ent.eatGrassTicks <= 0
        ) {
            let mate = null;
            let bestMateDistSq = 64.0; // 8m 以内
            const mMinCx = Math.floor(ent.x - 8.0) >> 4;
            const mMaxCx = Math.floor(ent.x + 8.0) >> 4;
            const mMinCz = Math.floor(ent.z - 8.0) >> 4;
            const mMaxCz = Math.floor(ent.z + 8.0) >> 4;

            for (let cx = mMinCx; cx <= mMaxCx; cx++) {
                for (let cz = mMinCz; cz <= mMaxCz; cz++) {
                    const bucket = entitiesByChunk.get(encodeEntityChunkKey(cx, cz));
                    if (!bucket) continue;

                    for (let mIdx = 0; mIdx < bucket.length; mIdx++) {
                        const other = bucket[mIdx];
                        if (
                            other === ent ||
                            !other.chunkActive ||
                            other.deathTime > 0 ||
                            other.type !== ent.type ||
                            other.isBaby ||
                            other.inLoveTicks <= 0
                        ) continue;
                        const mdx = other.x - ent.x;
                        const mdy = other.y - ent.y;
                        const mdz = other.z - ent.z;
                        const mdSq = mdx * mdx + mdy * mdy + mdz * mdz;
                        if (mdSq < bestMateDistSq) {
                            bestMateDistSq = mdSq;
                            mate = other;
                        }
                    }
                }
            }

            if (mate) {
                isBreedOrTemptMoving = true;
                if (bestMateDistSq <= 2.56) {
                    // 繁殖成立: 両親は5分クールダウン、子供1体を誕生させる
                    ent.inLoveTicks = 0;
                    mate.inLoveTicks = 0;
                    ent.breedCooldown = 6000;
                    mate.breedCooldown = 6000;
                    ent.path = null;
                    mate.path = null;

                    const bx = (ent.x + mate.x) * 0.5;
                    const by = Math.max(ent.y, mate.y);
                    const bz = (ent.z + mate.z) * 0.5;
                    const babyOpts = { isBaby: true, babyAgeTicks: 24000, persistent: true };
                    if (ent.type === MOB_TYPES.SHEEP) {
                        babyOpts.woolColor = (Math.random() < 0.5) ? ent.woolColor : mate.woolColor;
                    }
                    spawn(ent.type, bx, by, bz, babyOpts);
                    if (typeof spawnEffectParticle === "function") {
                        for (let k = 0; k < 8; k++) {
                            spawnEffectParticle(
                                "redstone",
                                bx + (Math.random() - 0.5) * 0.8,
                                by + 0.6 + Math.random() * 0.4,
                                bz + (Math.random() - 0.5) * 0.8,
                                0, 0.05, 0, 1.15
                            );
                        }
                    }
                } else if (ent.pathRepathCooldown <= 0) {
                    ent.path = computeGridPath(ent, Math.floor(mate.x), Math.floor(mate.y + 0.5), Math.floor(mate.z), false);
                    ent.pathIndex = 0;
                    ent.pathAllowsWater = false;
                    ent.pathTargetIsWater = false;
                    ent.pathRepathCooldown = 10;
                }
            }
        }

        // Java Edition TemptGoal 準拠: 好物アイテムを持つプレイヤー (10m以内) へゆっくり追従
        if (
            !isBreedOrTemptMoving && !isSeekingFireEscape && !needsSunShelter && !isChasingPlayer &&
            ent.panicTicks <= 0 && ent.eatGrassTicks <= 0 && playerPos && isBreedFoodForDef(def, getHeldItemKey())
        ) {
            const tdx = playerPos.x - ent.x;
            const tdy = playerPos.y - ent.y;
            const tdz = playerPos.z - ent.z;
            const tDistSq = tdx * tdx + tdy * tdy + tdz * tdz;
            if (tDistSq <= 100.0) {
                isBreedOrTemptMoving = true;
                speedModifier = 1.1;
                if (tDistSq <= 6.25) {
                    ent.path = null;
                    ent.lookMode = "player";
                    ent.lookTimer = 10;
                } else if (ent.pathRepathCooldown <= 0) {
                    ent.path = computeGridPath(ent, Math.floor(playerPos.x), Math.floor(playerPos.y + 0.5), Math.floor(playerPos.z), false);
                    ent.pathIndex = 0;
                    ent.pathAllowsWater = false;
                    ent.pathTargetIsWater = false;
                    ent.pathRepathCooldown = 10;
                }
            }
        }

        // Java Edition FollowParentGoal 準拠: 子供動物は 3〜8m 以内の同種大人の後を追いかける
        if (
            ent.isBaby && !isBreedOrTemptMoving && !isSeekingFireEscape && !needsSunShelter &&
            !isChasingPlayer && ent.panicTicks <= 0 && ent.eatGrassTicks <= 0
        ) {
            let parentMob = null;
            let bestParentDistSq = 64.0;
            const pMinCx = Math.floor(ent.x - 8.0) >> 4;
            const pMaxCx = Math.floor(ent.x + 8.0) >> 4;
            const pMinCz = Math.floor(ent.z - 8.0) >> 4;
            const pMaxCz = Math.floor(ent.z + 8.0) >> 4;

            for (let cx = pMinCx; cx <= pMaxCx; cx++) {
                for (let cz = pMinCz; cz <= pMaxCz; cz++) {
                    const bucket = entitiesByChunk.get(encodeEntityChunkKey(cx, cz));
                    if (!bucket) continue;
                    for (let k = 0; k < bucket.length; k++) {
                        const cand = bucket[k];
                        if (!cand.chunkActive || cand.deathTime > 0 || cand.isBaby || cand.type !== ent.type) continue;
                        const pdx = cand.x - ent.x;
                        const pdy = cand.y - ent.y;
                        const pdz = cand.z - ent.z;
                        const pdSq = pdx * pdx + pdy * pdy + pdz * pdz;
                        if (pdSq < bestParentDistSq) {
                            bestParentDistSq = pdSq;
                            parentMob = cand;
                        }
                    }
                }
            }

            if (parentMob && bestParentDistSq > 9.0) {
                isBreedOrTemptMoving = true;
                speedModifier = 1.1;
                if (ent.pathRepathCooldown <= 0) {
                    ent.path = computeGridPath(ent, Math.floor(parentMob.x), Math.floor(parentMob.y + 0.5), Math.floor(parentMob.z), false);
                    ent.pathIndex = 0;
                    ent.pathAllowsWater = false;
                    ent.pathTargetIsWater = false;
                    ent.pathRepathCooldown = 12;
                }
            }
        }

        // 平常時の WaterAvoidingRandomStrollGoal（Java Edition: 平均120 ticks間隔で乾燥地面へ散歩・昼間に日陰/水中へ避難したアンデッドは日向へ出ない）
        if (!isBreedOrTemptMoving && !isSeekingFireEscape && !needsSunShelter && !isChasingPlayer && ent.panicTicks <= 0 && ent.eatGrassTicks <= 0 && !ent.ignited) {
            const stayInSunShelter = !!(canSeekSunShelter && (ent.inWater || !inSunNow));
            if (stayInSunShelter && ent.pathGoalType === "stroll") {
                ent.path = null;
                ent.pathGoalType = "none";
            }
            const isStaringAtPlayer = (ent.lookMode === "player");
            if (!stayInSunShelter && (!ent.path || ent.pathIndex >= ent.path.length) && !isStaringAtPlayer && ent.strollCooldown <= 0) {
                if (Math.random() < (1 / 120)) {
                    const target = findRandomLandTarget(ent, 10, 4);
                    if (target && !(canSeekSunShelter && isExposedToSun(target.x, target.y, target.z, def.height))) {
                        ent.path = computeGridPath(ent, target.x, target.y, target.z, ent.inWater);
                        ent.pathIndex = 0;
                        ent.pathGoalType = ent.path ? "stroll" : "none";
                        ent.pathAllowsWater = ent.inWater;
                        ent.pathTargetIsWater = false;
                        ent.pathStuckTicks = 0;
                    }
                    ent.strollCooldown = 25;
                }
            }
        }

        // ------------------------------------------------------
        // 2. 経路ウェイポイント追従 ＋ 滑らかな旋回＆横滑り防止ガード
        // ------------------------------------------------------
        let wantsMove = false;
        let moveDirX = 0;
        let moveDirZ = 0;
        let turnAlignFactor = 1.0;
        let moveTargetYaw = null;
        let isFinalWaterPlunge = false;

        if (ent.path && ent.pathIndex < ent.path.length) {
            const wp = ent.path[ent.pathIndex];
            const wdx = wp.x - ent.x;
            const wdz = wp.z - ent.z;
            const wpDistSq = wdx * wdx + wdz * wdz;
            const isFinalWp = (ent.pathIndex === ent.path.length - 1);
            isFinalWaterPlunge = !!(isFinalWp && ent.pathTargetIsWater);

            // マスの中心付近(0.24m以内)まで進んでから曲がることで1マス幅の角引っかかりを防止
            const arriveDistSq = 0.06;
            const reachedWaterNow = !!(ent.pathTargetIsWater && ent.inWater);
            const arrivedAtWp = isFinalWaterPlunge
                ? reachedWaterNow
                : (reachedWaterNow || (wpDistSq < arriveDistSq && Math.abs(wp.y - ent.y) <= 1.1));

            if (arrivedAtWp) {
                if (reachedWaterNow) {
                    ent.path = null;
                    ent.pathGoalType = "none";
                    ent.pathAllowsWater = false;
                    ent.pathTargetIsWater = false;
                    ent.pathStuckTicks = 0;
                } else {
                    ent.pathIndex++;
                    ent.pathStuckTicks = 0;
                    if (ent.pathIndex >= ent.path.length) {
                        ent.path = null;
                        ent.pathGoalType = "none";
                        ent.pathAllowsWater = false;
                        ent.pathTargetIsWater = false;
                        ent.strollCooldown = 40 + ((Math.random() * 80) | 0);
                    }
                }
            } else {
                const targetMoveYaw = Math.atan2(wdx, wdz);
                const probeDirX = Math.sin(targetMoveYaw);
                const probeDirZ = Math.cos(targetMoveYaw);

                // 入水直前(1m以内)は対岸の障害物や崖を誤検知してブレーキをかけない
                if (!(isFinalWaterPlunge && wpDistSq < 1.0) && isHazardousAhead(ent, probeDirX, probeDirZ)) {
                    ent.path = null;
                    ent.pathGoalType = "none";
                    ent.pathTargetIsWater = false;
                    ent.pathStuckTicks = 0;
                    ent.strollCooldown = 30 + ((Math.random() * 40) | 0);
                } else {
                    wantsMove = true;
                    moveTargetYaw = targetMoveYaw;
                    ent.yaw = rotlerp(ent.yaw, targetMoveYaw, MOVE_YAW_TURN_SPEED);
                    moveDirX = Math.sin(ent.yaw);
                    moveDirZ = Math.cos(ent.yaw);

                    const yawErr = Math.abs(wrapAngle(targetMoveYaw - ent.yaw));
                    const cosAlign = Math.cos(yawErr);
                    // 40°以上向きがズレている間はその場で旋回優先し、狭い迷路の角擦りを防ぐ
                    turnAlignFactor = yawErr > 0.7 ? 0.05 : (cosAlign > 0.25 ? cosAlign : 0.15);

                    // ウェイポイントの実衝突上端高が stepHeight(0.6m) 超のときだけジャンプ予約
                    if (ent.onGround && !ent.inWater && !ent.inLava && ent.jumpCooldown === 0 && yawErr <= 0.6 && !isFinalWaterPlunge) {
                        const wbx = Math.floor(wp.x);
                        const wbz = Math.floor(wp.z);
                        const wpFloorTop = Math.max(
                            getBlockTopY(wbx, wp.y - 1, wbz),
                            getBlockTopY(wbx, wp.y, wbz)
                        );
                        if (Number.isFinite(wpFloorTop) && wpFloorTop > ent.y + ENTITY_STEP_HEIGHT + 0.02 && wpFloorTop <= ent.y + 1.25) {
                            ent.wantsJump = true;
                        }
                    }

                    if (yawErr <= 0.6 && Math.hypot(ent.x - ent.prevX, ent.z - ent.prevZ) < 0.01) {
                        ent.pathStuckTicks++;
                        if (ent.pathStuckTicks >= 20) {
                            ent.path = null;
                            ent.pathTargetIsWater = false;
                            ent.pathStuckTicks = 0;
                            ent.strollCooldown = 20;
                        }
                    } else {
                        ent.pathStuckTicks = 0;
                    }
                }
            }
        } else if (useDirectEscape) {
            const targetMoveYaw = Math.atan2(directEscapeDirX, directEscapeDirZ);
            moveTargetYaw = targetMoveYaw;
            ent.yaw = rotlerp(ent.yaw, targetMoveYaw, MOVE_YAW_TURN_SPEED);
            moveDirX = directEscapeDirX;
            moveDirZ = directEscapeDirZ;
            wantsMove = true;
        } else if (skeletonStrafeMove) {
            if (!isHazardousAhead(ent, skeletonMoveX, skeletonMoveZ)) {
                moveDirX = skeletonMoveX;
                moveDirZ = skeletonMoveZ;
                speedModifier = 0.72;
                wantsMove = true;
            }
        } else if (isChasingPlayer && !ent.swelling && !ent.bowAiming && combatTarget) {
            const dx = combatTarget.x - ent.x;
            const dz = combatTarget.z - ent.z;
            const horizDistSq = dx * dx + dz * dz;
            if (
                horizDistSq > 0.85 &&
                horizDistSq < 9.0 &&
                hasLineOfSight(ent.x, ent.y + def.eyeHeight, ent.z, combatTarget.x, combatTarget.y + combatTarget.height * 0.5, combatTarget.z)
            ) {
                const targetMoveYaw = Math.atan2(dx, dz);
                if (!isHazardousAhead(ent, Math.sin(targetMoveYaw), Math.cos(targetMoveYaw))) {
                    moveTargetYaw = targetMoveYaw;
                    ent.yaw = rotlerp(ent.yaw, targetMoveYaw, MOVE_YAW_TURN_SPEED);
                    moveDirX = Math.sin(ent.yaw);
                    moveDirZ = Math.cos(ent.yaw);
                    const cosAlign = Math.cos(Math.abs(wrapAngle(targetMoveYaw - ent.yaw)));
                    turnAlignFactor = cosAlign > 0.25 ? cosAlign : 0.15;
                    wantsMove = true;
                }
            }
        }

        if (wantsMove) {
            const effSpeed = def.moveSpeed * speedModifier * turnAlignFactor;
            let accel;
            if (ent.inWater || ent.inLava) {
                accel = JAVA_WATER_ACCEL;
            } else if (ent.onGround) {
                const slip = getGroundSlipperiness(ent);
                accel = effSpeed * effSpeed * 0.98 * (0.21600002 / (slip * slip * slip));
            } else {
                accel = JAVA_MOB_AIR_ACCEL;
            }

            ent.vx += moveDirX * accel;
            ent.vz += moveDirZ * accel;

            if (ent.onGround && !ent.inWater && !ent.inLava && ent.jumpCooldown === 0 && !isFinalWaterPlunge) {
                const stepAhead = hasJumpableStepAhead(ent, moveDirX, moveDirZ);
                const closeStep = ent.horizontalCollision && hasJumpableStepAhead(ent, moveDirX, moveDirZ, ent.def.width * 0.5 + 0.18);
                if (stepAhead || closeStep) {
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

        let desiredHeadYaw = (moveTargetYaw !== null) ? moveTargetYaw : ent.yaw;
        let desiredHeadPitch = 0;

        if (isChasingPlayer && combatTarget) {
            const tdx = combatTarget.x - ent.x;
            const tdz = combatTarget.z - ent.z;
            const tHoriz = Math.hypot(tdx, tdz);
            const tDyEye = (combatTarget.y + combatTarget.height * 0.85) - (ent.y + def.eyeHeight);
            desiredHeadYaw = Math.atan2(tdx, tdz);
            desiredHeadPitch = -Math.atan2(tDyEye, Math.max(0.1, tHoriz));
            ent.lookMode = "none";
        } else if (ent.panicTicks > 0 || ent.fireTicks > 0 || isSeekingFireEscape || needsSunShelter) {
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

        // 羊が草を食べている間は地面へ向かって首を下げてもぐもぐ揺らす
        if (ent.eatGrassTicks > 0) {
            desiredHeadYaw = ent.bodyYaw;
            desiredHeadPitch = 0.85 + Math.sin(ent.eatGrassTicks * 0.9) * 0.15;
        } else {
            // LookControl: 頭は 10°/tick で滑らかに目標方向へ回転、上下 ±40° クランプ
            if (desiredHeadPitch > MAX_HEAD_PITCH) desiredHeadPitch = MAX_HEAD_PITCH;
            else if (desiredHeadPitch < -MAX_HEAD_PITCH) desiredHeadPitch = -MAX_HEAD_PITCH;
        }

        const prevHeadY = ent.headYaw;
        const headSpeed = (wantsMove || ent.swelling || ent.bowAiming) ? MOVE_HEAD_TURN_SPEED : HEAD_TURN_SPEED;
        ent.headYaw = rotlerp(ent.headYaw, desiredHeadYaw, headSpeed);
        ent.headPitch += Math.max(-HEAD_TURN_SPEED, Math.min(HEAD_TURN_SPEED, desiredHeadPitch - ent.headPitch));

        // Java Edition LivingEntity#tickHeadTurn / BodyRotationControl 準拠:
        // 移動・照準中は胴体(bodyYaw)が移動方向(yaw)へ残差30%ずつ滑らかに追従
        if (wantsMove || ent.swelling || ent.bowAiming) {
            ent.headStableTicks = 0;
            const bodyDiff = wrapAngle(ent.yaw - ent.bodyYaw);
            let bodyStep = bodyDiff * BODY_TURN_LERP;
            if (bodyStep > BODY_TURN_MAX_SPEED) bodyStep = BODY_TURN_MAX_SPEED;
            else if (bodyStep < -BODY_TURN_MAX_SPEED) bodyStep = -BODY_TURN_MAX_SPEED;
            ent.bodyYaw = wrapAngle(ent.bodyYaw + bodyStep);

            const rel = wrapAngle(ent.headYaw - ent.bodyYaw);
            if (rel > MAX_HEAD_YAW_OFFSET) ent.headYaw = wrapAngle(ent.bodyYaw + MAX_HEAD_YAW_OFFSET);
            else if (rel < -MAX_HEAD_YAW_OFFSET) ent.headYaw = wrapAngle(ent.bodyYaw - MAX_HEAD_YAW_OFFSET);
        } else {
            if (Math.abs(wrapAngle(ent.headYaw - prevHeadY)) > 0.04) {
                ent.headStableTicks = 0;
                const rel = wrapAngle(ent.headYaw - ent.bodyYaw);
                if (rel > MAX_HEAD_YAW_OFFSET) ent.bodyYaw = wrapAngle(ent.headYaw - MAX_HEAD_YAW_OFFSET);
                else if (rel < -MAX_HEAD_YAW_OFFSET) ent.bodyYaw = wrapAngle(ent.headYaw + MAX_HEAD_YAW_OFFSET);
            } else {
                ent.headStableTicks++;
                if (ent.headStableTicks > 10) {
                    const allowed = Math.max(0, 1.0 - (ent.headStableTicks - 10) / 10.0) * MAX_HEAD_YAW_OFFSET;
                    const rel = wrapAngle(ent.headYaw - ent.bodyYaw);
                    if (rel > allowed) ent.bodyYaw = wrapAngle(ent.headYaw - allowed);
                    else if (rel < -allowed) ent.bodyYaw = wrapAngle(ent.headYaw + allowed);
                }
            }
            // 停止終了時に次の移動開始向きが胴体から滑らかに繋がるよう同期
            ent.yaw = ent.bodyYaw;
        }
    }

    /**
     * トロッコ乗車中モブ用の Java Edition 準拠 LookControl・攻撃/弓/起爆・環境ダメージ更新
     */
    function updateMountedMobState(ent, playerPos, targetable) {
        const def = ent.def;
        if (ent.attackCooldown > 0) ent.attackCooldown--;
        if (ent.rangedCooldown > 0) ent.rangedCooldown--;
        if (ent.hostileTicks > 0) ent.hostileTicks--;
        ent.bowAiming = false;
        ent.path = null;
        ent.vx = 0;
        ent.vy = 0;
        ent.vz = 0;
        ent.fallDistance = 0;
        ent.onGround = true;

        // 1. 周囲ブロック環境ダメージ（溶岩・炎・サボテン・日光炎上・水/雨消火）
        let inWater = false, inLava = false, inFire = false, inCactus = false;
        if (blockTypes) {
            const halfW = def.width * 0.5;
            const minX = Math.floor(ent.x - halfW), maxX = Math.floor(ent.x + halfW);
            const minY = Math.floor(ent.y), maxY = Math.floor(ent.y + def.height - 0.05);
            const minZ = Math.floor(ent.z - halfW), maxZ = Math.floor(ent.z + halfW);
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
        ent.inFire = inFire;

        const mobBx = Math.floor(ent.x);
        const mobBz = Math.floor(ent.z);
        const mobFootY = Math.floor(ent.y);
        const mobHeadY = Math.min(chunkHeight - 1, Math.floor(ent.y + def.height - 0.1));
        const inRainNow = !inLava && !inFire && (isRainingAt(mobBx, mobFootY, mobBz) || isRainingAt(mobBx, mobHeadY, mobBz));

        if (inWater || inRainNow) {
            ent.fireTicks = 0;
        } else {
            if (inLava) {
                if (ent.fireTicks < 300) ent.fireTicks = 300;
                damageEntity(ent, 4);
            } else if (inFire) {
                if (ent.fireTicks < 160) ent.fireTicks = 160;
                damageEntity(ent, 1);
            }
            if (def.burnsInSunlight && isExposedToSun(mobBx, ent.y, mobBz, def.height)) {
                if (ent.fireTicks <= 20) ent.fireTicks = 160;
            }
        }
        if (inCactus && ent.deathTime === 0) damageEntity(ent, 1);

        if (ent.fireTicks > 0 && ent.deathTime === 0) {
            ent.fireTicks--;
            if ((ent.age % 10) === 0 && typeof spawnEffectParticle === "function") {
                spawnEffectParticle(
                    "smoke",
                    ent.x + (Math.random() - 0.5) * def.width,
                    ent.y + def.height * 0.75 + Math.random() * 0.25,
                    ent.z + (Math.random() - 0.5) * def.width,
                    0, 0.04, 0, 1.0
                );
            }
            if (!inLava && !inFire && (ent.fireTicks % 20) === 0 && ent.fireTicks > 0) {
                damageEntity(ent, 1, { ignoreInvuln: true });
            }
        }
        if (ent.deathTime > 0) return;

        // 2. 敵対判定と乗車中の攻撃・弓射撃・クリーパー起爆
        let isHostileAI = (def.aiType === "chase_player" || def.aiType === "creeper" || def.aiType === "skeleton");
        if (def.aiType === "spider") {
            let isDark = true;
            if (def.neutralInDaylight && typeof getWorldLightCell === "function") {
                const cell = getWorldLightCell(mobBx, Math.floor(ent.y + 0.5), mobBz);
                if (cell >= 0) {
                    const effSky = Math.floor(((cell >> 4) & 15) * getSkyLightFactor());
                    const blk = cell & 15;
                    isDark = Math.max(effSky, blk) < 11;
                }
            }
            isHostileAI = (ent.hostileTicks > 0 || isDark);
        }

        let playerDx = 0, playerDy = 0, playerDz = 0, playerHorizDist = Infinity, playerDistSq = Infinity;
        let playerDyEye = 0;
        if (playerPos) {
            playerDx = playerPos.x - ent.x;
            playerDy = playerPos.y - ent.y;
            playerDz = playerPos.z - ent.z;
            playerHorizDist = Math.hypot(playerDx, playerDz);
            playerDistSq = playerDx * playerDx + playerDy * playerDy + playerDz * playerDz;
            playerDyEye = (playerPos.y + PLAYER_EYE_HEIGHT) - (ent.y + def.eyeHeight);
        }

        let isTargetingPlayer = false;
        if (isHostileAI && targetable && playerPos && playerDistSq < def.chaseRange * def.chaseRange) {
            isTargetingPlayer = true;
            const canSeePlayer = hasLineOfSight(
                ent.x, ent.y + def.eyeHeight, ent.z,
                playerPos.x, playerPos.y + getPlayerHeight() * 0.7, playerPos.z
            );

            if (def.aiType === "creeper") {
                if (ent.ignited) ent.swelling = true;
                else if (!ent.swelling && canSeePlayer && playerDistSq <= 9.0) ent.swelling = true;
                else if (ent.swelling && (playerDistSq > 49.0 || !canSeePlayer)) ent.swelling = false;
            } else if (def.aiType === "skeleton") {
                const rRange = def.rangedRange || 15.0;
                if (canSeePlayer && playerDistSq <= rRange * rRange) {
                    ent.bowAiming = true;
                    if (ent.rangedCooldown <= 0) {
                        ent.rangedCooldown = def.rangedCooldown || 40;
                        spawnSkeletonArrow(ent, playerPos.x, playerPos.y + getPlayerHeight() * 0.55, playerPos.z);
                    }
                }
            } else if (def.attackDamage > 0 && ent.attackCooldown <= 0 && canSeePlayer) {
                const reach = def.attackRange + 0.3;
                if (playerDistSq <= reach * reach && Math.abs(playerDy) <= 1.8 && typeof onDamagePlayer === "function") {
                    ent.attackCooldown = def.attackCooldown;
                    onDamagePlayer(def.attackDamage, playerDx, playerDz, def.name);
                }
            }
        } else if (ent.swelling && !ent.ignited) {
            ent.swelling = false;
        }

        // 3. 視線制御 (LookAtPlayerGoal + RandomLookAroundGoal) — トロッコ乗車中でも自然に首を動かす
        const lookRange = def.lookRange ?? 6.0;
        let desiredHeadYaw = ent.bodyYaw;
        let desiredHeadPitch = 0;

        if (isTargetingPlayer && playerPos) {
            desiredHeadYaw = Math.atan2(playerDx, playerDz);
            desiredHeadPitch = -Math.atan2(playerDyEye, Math.max(0.1, playerHorizDist));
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
                if (ent.lookTimer <= 0) {
                    ent.lookMode = "none";
                } else {
                    desiredHeadYaw = ent.lookTargetYaw;
                    desiredHeadPitch = ent.lookTargetPitch;
                }
            }

            if (ent.lookMode === "none") {
                if (playerPos && playerHorizDist <= lookRange && Math.random() < 0.03) {
                    ent.lookMode = "player";
                    ent.lookTimer = 40 + ((Math.random() * 40) | 0);
                    desiredHeadYaw = Math.atan2(playerDx, playerDz);
                    desiredHeadPitch = -Math.atan2(playerDyEye, Math.max(0.1, playerHorizDist));
                } else if (Math.random() < 0.025) {
                    ent.lookMode = "random";
                    ent.lookTimer = 20 + ((Math.random() * 25) | 0);
                    ent.lookTargetYaw = wrapAngle(ent.bodyYaw + (Math.random() - 0.5) * 2.2);
                    ent.lookTargetPitch = (Math.random() - 0.5) * 0.35;
                    desiredHeadYaw = ent.lookTargetYaw;
                    desiredHeadPitch = ent.lookTargetPitch;
                }
            }
        }

        if (desiredHeadPitch > MAX_HEAD_PITCH) desiredHeadPitch = MAX_HEAD_PITCH;
        else if (desiredHeadPitch < -MAX_HEAD_PITCH) desiredHeadPitch = -MAX_HEAD_PITCH;

        const turnSpd = (isTargetingPlayer || ent.bowAiming) ? MOVE_HEAD_TURN_SPEED : HEAD_TURN_SPEED;
        ent.headYaw = rotlerp(ent.headYaw, desiredHeadYaw, turnSpd);
        ent.headPitch += Math.max(-HEAD_TURN_SPEED, Math.min(HEAD_TURN_SPEED, desiredHeadPitch - ent.headPitch));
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
            const minX = Math.floor(ent.x - halfW + 1e-4);
            const maxX = Math.floor(ent.x + halfW - 1e-4);
            const minY = Math.floor(ent.y + 1e-4);
            const maxY = Math.floor(ent.y + height - 0.05);
            const minZ = Math.floor(ent.z - halfW + 1e-4);
            const maxZ = Math.floor(ent.z + halfW - 1e-4);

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
        ent.inFire = inFire;
        ent.inCactus = inCactus;

        // 2. ジャンプ発火（LivingEntity#jumpFromGround: 移動前に vy = 0.42 を適用）
        if (ent.deathTime === 0 && ent.wantsJump && ent.onGround && !inWater && !inLava) {
            ent.vy = ent.def.jumpSpeed ?? JAVA_JUMP_VELOCITY;
            ent.onGround = false;
            ent.jumpCooldown = 10;
            ent.wantsJump = false;
        } else {
            ent.wantsJump = false;
        }

        // Java Edition FloatGoal 準拠: 水面下へ沈みかけたときに 80% 確率で浮上し自然にぷかぷか浮く
        if (ent.deathTime === 0 && (inWater || inLava)) {
            const fluidJumpThreshold = ent.def.eyeHeight < 0.4 ? 0.0 : 0.4;
            const feetBy = Math.floor(ent.y);
            const aboveFeetBid = getWorldBlockIdLoaded(Math.floor(ent.x), feetBy + 1, Math.floor(ent.z));
            const deepFluid = !!(blockTypes && (aboveFeetBid === blockTypes.WATER || aboveFeetBid === blockTypes.LAVA));
            const submergeDepth = deepFluid ? 1.0 : ((feetBy + 0.88) - ent.y);
            if ((inLava || submergeDepth > fluidJumpThreshold) && Math.random() < 0.8) {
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

        let onSlimeFloor = false;
        if (hitGround || steppedUp) {
            const sfy = Math.floor(ent.y - 0.05);
            if (sfy >= 0 && sfy < chunkHeight) {
                const sfId = getWorldBlockIdLoaded(Math.floor(ent.x), sfy, Math.floor(ent.z));
                const sfCfg = sfId > 0 ? blockConfigFastArray[sfId] : null;
                onSlimeFloor = !!(sfCfg && sfCfg.isSlimeBlock === true);
            }
        }

        if (hitX) ent.vx = 0;
        if (hitZ) ent.vz = 0;
        if (onSlimeFloor && hitGround && !inWater && !inLava && dy < -0.15) {
            ent.vy = Math.min(2.5, -dy);
            ent.onGround = false;
            ent.fallDistance = 0;
        } else {
            if (hitGround || hitCeiling || steppedUp) ent.vy = 0;
            ent.onGround = hitGround || steppedUp;
            if (onSlimeFloor) ent.fallDistance = 0;
        }

        // Java Edition Spider#tick / LivingEntity#onClimbable 準拠: 壁に接触中は垂直登攀
        if (ent.def.climbsWalls && ent.deathTime === 0 && ent.horizontalCollision && !hitCeiling) {
            ent.vy = 0.2;
            ent.fallDistance = 0;
        }

        // 4. 移動後フェーズ（Java Edition LivingEntity#travel: 重力・摩擦・空気抵抗・岸上がり）
        if (inWater) {
            ent.vx *= JAVA_WATER_DRAG;
            ent.vy *= JAVA_WATER_DRAG;
            ent.vz *= JAVA_WATER_DRAG;
            ent.vy -= JAVA_WATER_GRAVITY;
            // Java Edition 準拠: +0.6 上方が空いている水辺の岸のみ這い上がりジャンプ
            if (ent.horizontalCollision && ent.deathTime === 0 && !hasSolidCollisionAt(ent.x + ent.vx, ent.y + 0.6, ent.z + ent.vz, halfW, height)) {
                ent.vy = 0.3;
            }
        } else if (inLava) {
            ent.vx *= JAVA_LAVA_DRAG;
            ent.vy *= JAVA_LAVA_DRAG;
            ent.vz *= JAVA_LAVA_DRAG;
            ent.vy -= JAVA_LAVA_GRAVITY;
            if (ent.horizontalCollision && ent.deathTime === 0 && !hasSolidCollisionAt(ent.x + ent.vx, ent.y + 0.6, ent.z + ent.vz, halfW, height)) {
                ent.vy = 0.3;
            }
        } else {
            ent.vy = (ent.vy - JAVA_GRAVITY) * JAVA_AIR_DRAG_Y;
            // Java Edition Chicken#aiStep 準拠: 落下速度を毎 tick 0.6倍へ減衰（羽ばたき低速落下）
            if (ent.def.slowFall && ent.deathTime === 0 && !ent.onGround && ent.vy < 0) {
                ent.vy *= 0.6;
            }
            const dragXZ = wasOnGroundBeforeMove
                ? (getGroundSlipperiness(ent) * JAVA_AIR_DRAG_XZ)
                : JAVA_AIR_DRAG_XZ;
            ent.vx *= dragXZ;
            ent.vz *= dragXZ;
        }

        if (Math.abs(ent.vx) < JAVA_VELOCITY_EPSILON) ent.vx = 0;
        if (Math.abs(ent.vy) < JAVA_VELOCITY_EPSILON) ent.vy = 0;
        if (Math.abs(ent.vz) < JAVA_VELOCITY_EPSILON) ent.vz = 0;

        if (ent.deathTime > 0) return;

        // 5. 落下ダメージ（3マス超で1ダメージ/マス、水中・ニワトリはリセット・溶岩半減）
        if (inWater || ent.def.slowFall) {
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

        // 6. 消火・溶岩・炎・サボテン・アンデッド直射日光炎上（雨による消火＆雨雪中の不燃に対応）
        const mobBx = Math.floor(ent.x);
        const mobBz = Math.floor(ent.z);
        const mobFootY = Math.floor(ent.y);
        const mobHeadY = Math.min(chunkHeight - 1, Math.floor(ent.y + height - 0.1));
        const inRainNow = !inLava && !inFire && (isRainingAt(mobBx, mobFootY, mobBz) || isRainingAt(mobBx, mobHeadY, mobBz));

        if (inWater || inRainNow) {
            ent.fireTicks = 0;
        } else {
            if (inLava) {
                if (ent.fireTicks < 300) ent.fireTicks = 300;
                damageEntity(ent, 4);
            } else if (inFire) {
                if (ent.fireTicks < 160) ent.fireTicks = 160;
                damageEntity(ent, 1);
            }

            if (ent.def.burnsInSunlight && isExposedToSun(mobBx, ent.y, mobBz, height)) {
                // 残り20 ticks以下になった時だけ再延焼させ、20 ticksごとの炎上ダメージが止まらないようにする
                if (ent.fireTicks <= 20) ent.fireTicks = 160;
            }
        }

        // Java Edition CactusBlock#entityInside 準拠: ノックバック無しの継続ダメージ (1 dmg / 10 ticks)
        if (inCactus && ent.deathTime === 0) {
            damageEntity(ent, 1);
        }

        if (ent.fireTicks > 0 && ent.deathTime === 0) {
            ent.fireTicks--;
            if ((ent.age % 10) === 0 && typeof spawnEffectParticle === "function") {
                spawnEffectParticle(
                    "smoke",
                    ent.x + (Math.random() - 0.5) * ent.def.width,
                    ent.y + height * 0.75 + Math.random() * 0.25,
                    ent.z + (Math.random() - 0.5) * ent.def.width,
                    0, 0.04, 0, 1.0
                );
            }
            if (!inLava && !inFire && (ent.fireTicks % 20) === 0 && ent.fireTicks > 0) {
                damageEntity(ent, 1, { ignoreInvuln: true });
            }
        }
    }

    /**
     * 指定座標にモブの AABB を置いたとき固体ブロックと重なるか厳密判定（壁めり込み防止）
     */
    function hasSolidCollisionAt(cx, feetY, cz, halfW, height) {
        const minX = cx - halfW, maxX = cx + halfW;
        const minY = feetY + 0.001, maxY = feetY + height - 0.001;
        const minZ = cz - halfW, maxZ = cz + halfW;
        const boxCount = collectEntityCollisionBoxes(minX, minY, minZ, maxX, maxY, maxZ);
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

    function pickWeightedMobDef(category) {
        const typeIds = listMobTypes();
        let totalWeight = 0;
        for (let i = 0; i < typeIds.length; i++) {
            const d = getMobDefinition(typeIds[i]);
            if (d && d.category === category && d.spawnWeight > 0) {
                totalWeight += d.spawnWeight;
            }
        }
        if (totalWeight <= 0) return null;

        let pick = Math.random() * totalWeight;
        for (let i = 0; i < typeIds.length; i++) {
            const d = getMobDefinition(typeIds[i]);
            if (!d || d.category !== category || d.spawnWeight <= 0) continue;
            pick -= d.spawnWeight;
            if (pick < 0) return d;
        }
        return null;
    }

    function canNaturalSpawnAt(bx, by, bz, def, playerPos, skyFactor) {
        const needH = Math.max(1, Math.ceil(def.height));
        if (by < 2 || by + needH >= chunkHeight) return false;
        if (!isChunkLoaded(bx >> 4, bz >> 4)) return false;

        // 24m 湧き禁止球チェック
        const dx = (bx + 0.5) - playerPos.x;
        const dy = by - playerPos.y;
        const dz = (bz + 0.5) - playerPos.z;
        if ((dx * dx + dy * dy + dz * dz) < SPAWN_MIN_DIST_SQ) return false;

        // 足元ブロック条件（動物: 草ブロック / 敵: 岩盤以外の不透明フルブロック）
        const floorId = getWorldBlockIdLoaded(bx, by - 1, bz);
        if (floorId <= 0) return false;
        if (def.category === "creature") {
            if (!blockTypes || floorId !== blockTypes.GRASS) return false;
        } else {
            if (blockTypes && floorId === blockTypes.BEDROCK) return false;
            const floorCfg = blockConfigFastArray[floorId];
            if (!floorCfg || floorCfg.isOpaqueCube !== true) return false;
        }

        // 胴体空間の流体・危険ブロック・衝突チェック
        for (let oy = 0; oy < needH; oy++) {
            const bid = getWorldBlockIdLoaded(bx, by + oy, bz);
            if (bid <= 0) continue;
            if (blockTypes && (bid === blockTypes.WATER || bid === blockTypes.LAVA || bid === blockTypes.FIRE || bid === blockTypes.CACTUS)) {
                return false;
            }
            const cfg = blockConfigFastArray[bid];
            if (cfg && cfg.collision !== false) return false;
        }

        if (hasSolidCollisionAt(bx + 0.5, by, bz + 0.5, def.width * 0.5, def.height)) {
            return false;
        }

        // Java Edition 光量条件（敵: 実効光量 <= 7 / 雷雨中は日中も屋外湧き可 / 動物: 実効光量 >= 9）
        if (typeof getWorldLightCell === "function") {
            const cell = getWorldLightCell(bx, by, bz);
            if (cell < 0) return false;
            const rawSky = (cell >> 4) & 15;
            const effSky = Math.floor(rawSky * skyFactor);
            const blk = cell & 15;
            const effLight = effSky > blk ? effSky : blk;

            if (def.category === "monster") {
                const monsterSky = isThundering() ? Math.max(0, rawSky - 10) : effSky;
                const monsterLight = monsterSky > blk ? monsterSky : blk;
                if (monsterLight > 7) return false;
            } else if (def.category === "creature" && effLight < 9) {
                return false;
            }
        }

        return true;
    }

    function findNaturalSpawnY(bx, bz, playerY, category) {
        if (category === "creature") {
            if (!blockTypes || !blockTypes.GRASS) return -1;
            const yTop = Math.min(chunkHeight - 3, Math.floor(playerY) + 32);
            const yBot = Math.max(2, Math.floor(playerY) - 24);
            for (let y = yTop; y >= yBot; y--) {
                if (getWorldBlockIdLoaded(bx, y - 1, bz) !== blockTypes.GRASS) continue;
                const bid = getWorldBlockIdLoaded(bx, y, bz);
                const cfg = bid > 0 ? blockConfigFastArray[bid] : null;
                if (!cfg || cfg.collision === false) return y;
            }
            return -1;
        }

        // 敵モブは地表（夜間）と地下洞窟（昼夜問わず）の双方を均等にサンプル
        const startY = Math.max(3, Math.min(chunkHeight - 4, Math.floor(playerY) + ((Math.random() * 49) | 0) - 24));
        if (isSolidBlockAt(bx, startY, bz)) {
            for (let dy = 1; dy <= 8; dy++) {
                const y = startY + dy;
                if (y >= chunkHeight - 3) break;
                if (!isSolidBlockAt(bx, y, bz) && isSolidBlockAt(bx, y - 1, bz)) return y;
            }
        } else {
            for (let dy = 0; dy <= 12; dy++) {
                const y = startY - dy;
                if (y < 2) break;
                if (!isSolidBlockAt(bx, y, bz) && isSolidBlockAt(bx, y - 1, bz)) return y;
            }
        }
        return -1;
    }

    function trySpawnPack(category, currentCatCount, cap, playerPos) {
        if (currentCatCount >= cap || entities.length >= MAX_ENTITIES) return 0;
        const def = pickWeightedMobDef(category);
        if (!def) return 0;

        const rdBlocks = Math.max(SPAWN_MIN_DIST + 8, (getRenderDistance() * 16) - 8);
        const maxDist = (category === "creature")
            ? Math.min(72.0, rdBlocks)
            : Math.min(SPAWN_MAX_DIST, rdBlocks);
        const minSq = SPAWN_MIN_DIST_SQ;
        const maxSq = maxDist * maxDist;

        const centerTries = (category === "creature") ? 6 : 1;
        let centerX = 0;
        let centerZ = 0;
        let centerY = -1;

        for (let t = 0; t < centerTries; t++) {
            const angle = Math.random() * Math.PI * 2;
            const radius = Math.sqrt(minSq + Math.random() * Math.max(1, maxSq - minSq));
            const cxCand = Math.floor(playerPos.x + Math.cos(angle) * radius);
            const czCand = Math.floor(playerPos.z + Math.sin(angle) * radius);
            if (!isChunkLoaded(cxCand >> 4, czCand >> 4)) continue;

            const cyCand = findNaturalSpawnY(cxCand, czCand, playerPos.y, category);
            if (cyCand >= 0) {
                centerX = cxCand;
                centerZ = czCand;
                centerY = cyCand;
                break;
            }
        }
        if (centerY < 0) return 0;

        const skyFactor = getSkyLightFactor();
        const minG = def.spawnGroupMin || 1;
        const maxG = Math.max(minG, def.spawnGroupMax || minG);
        const packTarget = minG + ((Math.random() * (maxG - minG + 1)) | 0);

        let spawned = 0;
        const maxAttempts = packTarget * 2;
        let wx = centerX;
        let wz = centerZ;

        for (let a = 0; a < maxAttempts; a++) {
            if (spawned >= packTarget || (currentCatCount + spawned) >= cap || entities.length >= MAX_ENTITIES) {
                break;
            }
            if (a > 0) {
                wx = centerX + ((Math.random() * 7) | 0) - 3;
                wz = centerZ + ((Math.random() * 7) | 0) - 3;
            }

            // 緩やかな斜面(±1マス)へ追従して群れ配置
            let wy = -1;
            if (canNaturalSpawnAt(wx, centerY, wz, def, playerPos, skyFactor)) {
                wy = centerY;
            } else if (canNaturalSpawnAt(wx, centerY + 1, wz, def, playerPos, skyFactor)) {
                wy = centerY + 1;
            } else if (canNaturalSpawnAt(wx, centerY - 1, wz, def, playerPos, skyFactor)) {
                wy = centerY - 1;
            }
            if (wy < 0) continue;

            const ent = createEntityRecord(def.id, wx + 0.5, wy, wz + 0.5);
            if (ent) spawned++;
        }
        return spawned;
    }

    function stepNaturalSpawning(playerPos) {
        let monsterCount = 0;
        let creatureCount = 0;
        let totalCreatureCount = 0;
        for (let i = 0; i < entities.length; i++) {
            const e = entities[i];
            const cat = e.def.category;
            if (cat === "creature") totalCreatureCount++;
            if (!e.chunkActive) continue;
            if (cat === "monster") {
                monsterCount++;
            } else if (cat === "creature") {
                const dx = e.x - playerPos.x;
                const dz = e.z - playerPos.z;
                if ((dx * dx + dz * dz) <= CREATURE_CAP_RADIUS_SQ) {
                    creatureCount++;
                }
            }
        }

        monsterSpawnTimer--;
        if (monsterSpawnTimer <= 0) {
            monsterSpawnTimer = MONSTER_SPAWN_INTERVAL;
            if (monsterCount < MOB_CAP_MONSTER && entities.length < MAX_ENTITIES) {
                trySpawnPack("monster", monsterCount, MOB_CAP_MONSTER, playerPos);
            }
        }

        creatureSpawnTimer--;
        if (creatureSpawnTimer <= 0) {
            // 周囲に動物が少ない間はテンポよく補填する（全体上限も厳守）
            creatureSpawnTimer = (creatureCount < 8) ? 20 : CREATURE_SPAWN_INTERVAL;
            if (creatureCount < MOB_CAP_CREATURE && totalCreatureCount < MOB_CAP_CREATURE_TOTAL && entities.length < MAX_ENTITIES) {
                trySpawnPack("creature", creatureCount, MOB_CAP_CREATURE, playerPos);
            }
        }
    }

    /**
     * Java Edition Entity#push / LivingEntity#pushEntities 準拠のソフト衝突押し出し
     * - モブ同士の重なり解消（同じ位置に湧いても自然に分散）
     * - プレイヤーとモブの相互押し出し（壁めり込み防止のため速度へ加算し次物理ステップで解決）
     */
    function resolveEntityPushing(playerPos) {
        const count = entities.length;
        if (count === 0) return;

        // 1. モブ同士の相互押し出し（近傍チャンクバケット限定）
        for (let i = 0; i < count; i++) {
            const a = entities[i];
            if (!a.chunkActive || a.deathTime > 0 || a.ridingMinecart) continue;
            const aHalfW = a.def.width * 0.5;
            const aMinY = a.y;
            const aMaxY = a.y + a.def.height;
            const reach = aHalfW + MAX_MOB_HALF_WIDTH;

            const minCx = Math.floor(a.x - reach) >> 4;
            const maxCx = Math.floor(a.x + reach) >> 4;
            const minCz = Math.floor(a.z - reach) >> 4;
            const maxCz = Math.floor(a.z + reach) >> 4;

            for (let cx = minCx; cx <= maxCx; cx++) {
                for (let cz = minCz; cz <= maxCz; cz++) {
                    const bucket = entitiesByChunk.get(encodeEntityChunkKey(cx, cz));
                    if (!bucket) continue;

                    for (let j = 0; j < bucket.length; j++) {
                        const b = bucket[j];
                        if (b.runtimeId <= a.runtimeId || !b.chunkActive || b.deathTime > 0 || b.ridingMinecart) continue;

                        const sumHalfW = aHalfW + b.def.width * 0.5;
                        let dx = b.x - a.x;
                        if (dx >= sumHalfW || dx <= -sumHalfW) continue;
                        let dz = b.z - a.z;
                        if (dz >= sumHalfW || dz <= -sumHalfW) continue;
                        if (aMaxY <= b.y || aMinY >= b.y + b.def.height) continue;

                        let maxAbs = Math.abs(dx);
                        const absZ = Math.abs(dz);
                        if (absZ > maxAbs) maxAbs = absZ;

                        let pushX, pushZ;
                        if (maxAbs >= 0.01) {
                            const invSqrt = 1.0 / Math.sqrt(maxAbs);
                            dx *= invSqrt;
                            dz *= invSqrt;
                            const invScale = invSqrt > 1.0 ? 1.0 : invSqrt;
                            pushX = dx * invScale * ENTITY_PUSH_STRENGTH;
                            pushZ = dz * invScale * ENTITY_PUSH_STRENGTH;
                        } else {
                            // 完全同座標に重なった場合は微小角度で分離
                            const ang = ((a.runtimeId * 17 + b.runtimeId * 31) & 255) * (Math.PI * 2 / 256);
                            pushX = Math.cos(ang) * ENTITY_PUSH_STRENGTH;
                            pushZ = Math.sin(ang) * ENTITY_PUSH_STRENGTH;
                        }

                        a.vx -= pushX;
                        a.vz -= pushZ;
                        b.vx += pushX;
                        b.vz += pushZ;
                    }
                }
            }
        }

        // 2. プレイヤーとモブの相互押し出し（プレイヤー周囲チャンクバケット限定・スペクテイター時は無効）
        if (!playerPos || !isPlayerPushable()) return;
        const playerVel = getPlayerVelocity();
        const pMinY = playerPos.y;
        const pMaxY = playerPos.y + getPlayerHeight();
        const pReach = PLAYER_COLLISION_RADIUS + MAX_MOB_HALF_WIDTH;
        const pMinCx = Math.floor(playerPos.x - pReach) >> 4;
        const pMaxCx = Math.floor(playerPos.x + pReach) >> 4;
        const pMinCz = Math.floor(playerPos.z - pReach) >> 4;
        const pMaxCz = Math.floor(playerPos.z + pReach) >> 4;

        for (let cx = pMinCx; cx <= pMaxCx; cx++) {
            for (let cz = pMinCz; cz <= pMaxCz; cz++) {
                const bucket = entitiesByChunk.get(encodeEntityChunkKey(cx, cz));
                if (!bucket) continue;

                for (let i = 0; i < bucket.length; i++) {
                    const ent = bucket[i];
                    if (!ent.chunkActive || ent.deathTime > 0 || ent.ridingMinecart) continue;

                    const sumHalfW = ent.def.width * 0.5 + PLAYER_COLLISION_RADIUS;
                    let dx = ent.x - playerPos.x;
                    if (dx >= sumHalfW || dx <= -sumHalfW) continue;
                    let dz = ent.z - playerPos.z;
                    if (dz >= sumHalfW || dz <= -sumHalfW) continue;
                    if (pMaxY <= ent.y || pMinY >= ent.y + ent.def.height) continue;

                    let maxAbs = Math.abs(dx);
                    const absZ = Math.abs(dz);
                    if (absZ > maxAbs) maxAbs = absZ;

                    let pushX, pushZ;
                    if (maxAbs >= 0.01) {
                        const invSqrt = 1.0 / Math.sqrt(maxAbs);
                        dx *= invSqrt;
                        dz *= invSqrt;
                        const invScale = invSqrt > 1.0 ? 1.0 : invSqrt;
                        pushX = dx * invScale * ENTITY_PUSH_STRENGTH;
                        pushZ = dz * invScale * ENTITY_PUSH_STRENGTH;
                    } else {
                        const ang = (ent.runtimeId * 2.39996) % (Math.PI * 2);
                        pushX = Math.cos(ang) * ENTITY_PUSH_STRENGTH;
                        pushZ = Math.sin(ang) * ENTITY_PUSH_STRENGTH;
                    }

                    ent.vx += pushX;
                    ent.vz += pushZ;
                    if (playerVel) {
                        playerVel.x -= pushX;
                        playerVel.z -= pushZ;
                    }
                }
            }
        }
    }

    /**
     * 固定 20 TPS エンティティ更新
     */
    function tick() {
        pathExpandBudgetUsed = 0;
        const playerPos = getPlayerPosition();
        const targetable = isPlayerTargetable();

        for (let i = entities.length - 1; i >= 0; i--) {
            const ent = entities[i];
            ent.prevX = ent.x;
            ent.prevY = ent.y;
            ent.prevZ = ent.z;
            ent.prevYaw = ent.yaw;
            ent.prevBodyYaw = ent.bodyYaw;
            ent.prevHeadYaw = ent.headYaw;
            ent.prevHeadPitch = ent.headPitch;
            ent.prevDeathTime = ent.deathTime;
            ent.prevLimbSwing = ent.limbSwing;
            ent.prevLimbSwingAmount = ent.limbSwingAmount;
            ent.prevSwell = ent.swell;
            ent.prevFlap = ent.flap;
            ent.prevFlapSpeed = ent.flapSpeed;

            // Java Edition Mob#checkDespawn 準拠 ＋ 144m超の未保護野生動物整理
            let distSqFromPlayer = 0;
            if (playerPos) {
                const dpx = ent.x - playerPos.x;
                const dpy = ent.y - playerPos.y;
                const dpz = ent.z - playerPos.z;
                distSqFromPlayer = dpx * dpx + dpy * dpy + dpz * dpz;
                if (ent.deathTime === 0 && !ent.persistent && !ent.customName && !ent.ridingMinecart) {
                    if (ent.def.canDespawn) {
                        if (distSqFromPlayer > DESPAWN_INSTANT_DIST_SQ) {
                            removeAtIndex(i);
                            continue;
                        }
                        if (distSqFromPlayer > DESPAWN_RANDOM_DIST_SQ) {
                            ent.noActionTime++;
                            if (ent.noActionTime > DESPAWN_IDLE_THRESHOLD_TICKS && Math.random() < (1 / 800)) {
                                removeAtIndex(i);
                                continue;
                            }
                        } else {
                            ent.noActionTime = 0;
                        }
                    } else if (ent.def.category === "creature" && distSqFromPlayer > CREATURE_CLEANUP_DIST_SQ) {
                        removeAtIndex(i);
                        continue;
                    }
                }
            }

            syncEntityChunkIndex(ent);
            const cx = Math.floor(ent.x) >> 4;
            const cz = Math.floor(ent.z) >> 4;
            if (!isChunkLoaded(cx, cz)) {
                ent.chunkActive = false;
                ent.mesh.visible = false;
                continue;
            }
            ent.chunkActive = true;
            ent.age++;

            if (ent.hurtTime > 0) ent.hurtTime--;
            if (ent.lastHurtByPlayerTicks > 0) ent.lastHurtByPlayerTicks--;
            if (ent.mountCooldown > 0) ent.mountCooldown--;
            if (ent.breedCooldown > 0) ent.breedCooldown--;
            if (ent.inLoveTicks > 0) {
                ent.inLoveTicks--;
                if ((ent.inLoveTicks % 15) === 0 && typeof spawnEffectParticle === "function") {
                    spawnEffectParticle(
                        "redstone",
                        ent.x + (Math.random() - 0.5) * ent.def.width,
                        ent.y + ent.def.height + 0.15,
                        ent.z + (Math.random() - 0.5) * ent.def.width,
                        0, 0.03, 0, 0.95
                    );
                }
            }
            if (ent.isBaby) {
                if (ent.babyAgeTicks > 0) {
                    ent.babyAgeTicks--;
                } else {
                    ent.isBaby = false;
                }
            }

            if (ent.deathTime > 0) {
                ent.ridingMinecart = false;
                ent.deathTime++;
                stepEntityPhysics(ent);
                if (ent.deathTime >= ENTITY_DEATH_TICKS) {
                    spawnDeathDropsAndSmoke(ent);
                    removeAtIndex(i);
                    continue;
                }
                syncEntityChunkIndex(ent);
            } else if (ent.ridingMinecart) {
                updateMountedMobState(ent, playerPos, targetable);
                syncEntityChunkIndex(ent);
            } else {
                updateMobAI(ent, playerPos, targetable);
                stepEntityPhysics(ent);
                syncEntityChunkIndex(ent);
            }

            if (ent.y < -32) {
                removeAtIndex(i);
                continue;
            }

            // モブの定期鳴き声 (Java Edition Mob#playAmbientSound 準拠: 平均4〜11秒間隔)
            if (ent.deathTime === 0) {
                ent.ambientSoundTimer--;
                if (ent.ambientSoundTimer <= 0) {
                    ent.ambientSoundTimer = 80 + ((Math.random() * 140) | 0);
                    if (distSqFromPlayer <= 256.0) {
                        playMobSfx(ent.type, "ambient", ent.x, ent.y + ent.def.height * 0.5, ent.z, {
                            pitch: ent.isBaby ? 1.5 : 1.0
                        });
                    }
                }
            }

            // クリーパー起爆カウント＆爆発発火 (Java Edition Creeper#tick 準拠)
            if (ent.def.aiType === "creeper" && ent.deathTime === 0) {
                const fuseMax = ent.def.fuseTicks || 30;
                if (ent.swelling) {
                    if (ent.swell === 0) {
                        playMobSfx(ent.type, "primed", ent.x, ent.y + 0.8, ent.z);
                    }
                    ent.swell++;
                    if ((ent.swell % 3) === 0 && typeof spawnEffectParticle === "function") {
                        spawnEffectParticle(
                            "smoke",
                            ent.x + (Math.random() - 0.5) * 0.5,
                            ent.y + ent.def.height * 0.85,
                            ent.z + (Math.random() - 0.5) * 0.5,
                            0, 0.06, 0, 1.0
                        );
                    }
                    if (ent.swell >= fuseMax) {
                        const ex = ent.x, ey = ent.y + ent.def.height * 0.5, ez = ent.z;
                        const power = ent.def.explodePower || 3.0;
                        removeAtIndex(i);
                        if (typeof onMobExplode === "function") {
                            onMobExplode(ex, ey, ez, power, ent.def.name);
                        }
                        continue;
                    }
                } else if (ent.swell > 0) {
                    ent.swell--;
                }
            } else if (ent.swell > 0) {
                ent.swell = 0;
            }

            // ニワトリ羽ばたき位相＆産卵更新 (Java Edition Chicken#aiStep 準拠: 5〜10分ごとに卵を産む)
            if (ent.def.modelType === "chicken") {
                ent.flapSpeed = Math.max(0.0, Math.min(1.0, ent.flapSpeed + (ent.onGround ? -1.0 : 4.0) * 0.3));
                ent.flap += (ent.onGround ? 0.0 : 1.0) * 2.0 * 0.9;
                if (!ent.isBaby && ent.deathTime === 0) {
                    ent.eggLayTimer--;
                    if (ent.eggLayTimer <= 0) {
                        ent.eggLayTimer = 6000 + ((Math.random() * 6000) | 0);
                        playMobSfx(ent.type, "egg", ent.x, ent.y + 0.3, ent.z);
                        if (typeof onMobDrop === "function") {
                            onMobDrop("EGG", Math.floor(ent.x), Math.floor(ent.y), Math.floor(ent.z), 1);
                        }
                    }
                }
            }

            // Minecraft Java Edition LivingEntity#calculateEntityAnimation 完全準拠
            if (ent.deathTime === 0 && !ent.ridingMinecart) {
                const distXZ = Math.hypot(ent.x - ent.prevX, ent.z - ent.prevZ);
                if (distXZ > 0.01 && ent.onGround && distSqFromPlayer <= 196.0) {
                    ent.stepDistAccum += distXZ;
                    if (ent.stepDistAccum >= 1.6) {
                        ent.stepDistAccum = 0;
                        playMobSfx(ent.type, "step", ent.x, ent.y, ent.z);
                    }
                }
                let targetAmount = distXZ * 4.0;
                if (targetAmount > 1.0) targetAmount = 1.0;
                ent.limbSwingAmount += (targetAmount - ent.limbSwingAmount) * 0.4;
                if (ent.limbSwingAmount < 0.001) ent.limbSwingAmount = 0;
                ent.limbSwing += ent.limbSwingAmount;
            } else {
                ent.limbSwingAmount *= 0.6;
            }

            // 周囲の天空光＋ブロック光（夜空青み・松明暖色）＋被弾赤フラッシュ＋クリーパー白点滅を Dirty Check で反映
            if (!playerPos || distSqFromPlayer <= (ENTITY_RENDER_MAX_DIST + 12.0) * (ENTITY_RENDER_MAX_DIST + 12.0)) {
                const isHurtTint = (ent.hurtTime > 0 || ent.deathTime > 0);
                const isCreeperFlash = (ent.swell > 0 && ((ent.swell >> 1) & 1) === 1);
                const tintState = (isHurtTint ? 1 : 0) | (isCreeperFlash ? 2 : 0);
                const lx = Math.floor(ent.x);
                const ly = Math.floor(ent.y + ent.def.height * 0.5);
                const lz = Math.floor(ent.z);
                const curCell = (typeof getWorldLightCell === "function") ? getWorldLightCell(lx, ly, lz) : -2;
                const skyQ = (getSkyLightFactor() * 255.0 + 0.5) | 0;

                if (
                    curCell !== ent._lastLightCell ||
                    skyQ !== ent._lastSkyQ ||
                    tintState !== ent._lastTintState ||
                    (ent.age % 20) === 0
                ) {
                    ent._lastLightCell = curCell;
                    ent._lastSkyQ = skyQ;
                    const lrgb = sampleEntityLightRgb(lx, ly, lz);
                    if (
                        tintState !== ent._lastTintState ||
                        Math.abs(lrgb.r - ent._lastLR) >= 0.002 ||
                        Math.abs(lrgb.g - ent._lastLG) >= 0.002 ||
                        Math.abs(lrgb.b - ent._lastLB) >= 0.002
                    ) {
                        ent._lastTintState = tintState;
                        ent._lastLR = lrgb.r;
                        ent._lastLG = lrgb.g;
                        ent._lastLB = lrgb.b;
                        const mats = ent.mesh.userData.partMaterials;
                        if (mats) {
                            for (let m = 0; m < mats.length; m++) {
                                const bc = mats[m].userData.baseColor;
                                if (mats[m].userData && mats[m].userData.emissive) {
                                    if (isHurtTint) {
                                        mats[m].color.setRGB(1.0, 0.45, 0.45);
                                    } else {
                                        mats[m].color.setRGB(bc.r, bc.g, bc.b);
                                    }
                                } else if (isCreeperFlash) {
                                    mats[m].color.setRGB(1.0, 1.0, 1.0);
                                } else if (isHurtTint) {
                                    mats[m].color.setRGB(
                                        Math.min(1.0, bc.r * lrgb.r * 0.65 + 0.45),
                                        bc.g * lrgb.g * 0.45,
                                        bc.b * lrgb.b * 0.45
                                    );
                                } else {
                                    mats[m].color.setRGB(bc.r * lrgb.r, bc.g * lrgb.g, bc.b * lrgb.b);
                                }
                            }
                        }
                    }
                }
            }
        }

        resolveEntityPushing(playerPos);
        stepProjectiles(playerPos, targetable);

        if (playerPos && isNaturalSpawningEnabled()) {
            stepNaturalSpawning(playerPos);
        }
    }

    /**
     * 毎フレームの高 FPS 補間描画（Java Edition QuadrupedModel / ZombieModel 完全準拠）
     */
    function resolveSpawnerMobDef(rawType) {
        if (rawType) {
            const direct = getMobDefinition(rawType);
            if (direct) return direct;
            const prefixed = getMobDefinition(`minecraft:${String(rawType).toLowerCase()}`);
            if (prefixed) return prefixed;
        }
        return getMobDefinition(MOB_TYPES.PIG);
    }

    function updateSpawnerVisuals(t, refPos, activeFrustum) {
        if (typeof getSpawners !== "function") return;
        const spawners = getSpawners();
        if (!spawners || spawners.size === 0) {
            if (spawnerVisuals.size > 0) {
                for (const rec of spawnerVisuals.values()) disposeMobMesh(rec.mesh);
                spawnerVisuals.clear();
            }
            return;
        }

        _activeSpawnerKeys.clear();
        const maxDistSq = 32.0 * 32.0;
        const skyQ = (getSkyLightFactor() * 255.0 + 0.5) | 0;

        for (const be of spawners) {
            const cx = be.x >> 4;
            const cz = be.z >> 4;
            if (!isChunkLoaded(cx, cz)) continue;
            _activeSpawnerKeys.add(be.key);

            const wx = be.x + 0.5;
            const wy = be.y + 0.5;
            const wz = be.z + 0.5;
            if (refPos) {
                const dx = wx - refPos.x;
                const dy = wy - refPos.y;
                const dz = wz - refPos.z;
                if ((dx * dx + dy * dy + dz * dz) > maxDistSq) {
                    const hiddenRec = spawnerVisuals.get(be.key);
                    if (hiddenRec) hiddenRec.mesh.visible = false;
                    continue;
                }
            }

            if (activeFrustum) {
                _entCullSphere.center.set(wx, wy, wz);
                _entCullSphere.radius = 0.9;
                if (!activeFrustum.intersectsSphere(_entCullSphere)) {
                    const hiddenRec = spawnerVisuals.get(be.key);
                    if (hiddenRec) hiddenRec.mesh.visible = false;
                    continue;
                }
            }

            if (isEntitySectionVisible && !isEntitySectionVisible(wx, be.y, be.y + 1.0, wz)) {
                const hiddenRec = spawnerVisuals.get(be.key);
                if (hiddenRec) hiddenRec.mesh.visible = false;
                continue;
            }

            const mobType = (be.data && be.data.mobType) ? String(be.data.mobType) : MOB_TYPES.PIG;
            let rec = spawnerVisuals.get(be.key);
            if (!rec || rec.mobType !== mobType) {
                if (rec) disposeMobMesh(rec.mesh);
                const def = resolveSpawnerMobDef(mobType);
                if (!def) continue;

                const mesh = createMobMesh(def);
                const maxDim = Math.max(def.width, def.height);
                const scale = maxDim > 1.0 ? (0.53125 / maxDim) : 0.53125;
                const pivot = mesh.userData.visualPivot;
                if (pivot) {
                    pivot.scale.setScalar(scale);
                    pivot.rotation.x = -0.35; // Java Edition SpawnerRenderer 準拠の前傾回転
                }
                const parts = mesh.userData.partGroups;
                if (parts && typeof def.initSpawnerPose === "function") {
                    def.initSpawnerPose(parts);
                }
                mesh.position.set(wx, be.y + 0.28, wz);
                scene.add(mesh);

                rec = { mobType, mesh, lastLightCell: -2, lastSkyQ: -1 };
                spawnerVisuals.set(be.key, rec);
            }

            rec.mesh.visible = true;
            const prevSpin = (be.data && Number.isFinite(be.data.prevSpin)) ? be.data.prevSpin : 0;
            const curSpin = (be.data && Number.isFinite(be.data.spin)) ? be.data.spin : 0;
            let spinDiff = curSpin - prevSpin;
            if (spinDiff < -180.0) spinDiff += 360.0;
            const interpDeg = prevSpin + spinDiff * t;
            rec.mesh.rotation.y = interpDeg * (Math.PI / 180.0);

            const curCell = (typeof getWorldLightCell === "function") ? getWorldLightCell(be.x, be.y, be.z) : -2;
            if (curCell !== rec.lastLightCell || skyQ !== rec.lastSkyQ) {
                rec.lastLightCell = curCell;
                rec.lastSkyQ = skyQ;
                const lrgb = sampleEntityLightRgb(be.x, be.y, be.z);
                const mats = rec.mesh.userData.partMaterials;
                if (mats) {
                    for (let m = 0; m < mats.length; m++) {
                        const bc = mats[m].userData.baseColor;
                        if (mats[m].userData && mats[m].userData.emissive) {
                            mats[m].color.setRGB(bc.r, bc.g, bc.b);
                        } else {
                            mats[m].color.setRGB(bc.r * lrgb.r, bc.g * lrgb.g, bc.b * lrgb.b);
                        }
                    }
                }
            }
        }

        // 破壊・アンロードされたスポナーのメッシュを自動解放
        for (const [k, rec] of spawnerVisuals.entries()) {
            if (!_activeSpawnerKeys.has(k)) {
                disposeMobMesh(rec.mesh);
                spawnerVisuals.delete(k);
            }
        }
    }

    function updateRenderInterpolation(alpha, camera = null, sharedFrustum = null, playerShadow = null) {
        const hasPlayerShadow = !!(playerShadow && playerShadow.visible);
        const hasSpawners = (typeof getSpawners === "function") && (spawnerVisuals.size > 0 || (getSpawners()?.size ?? 0) > 0);
        if (entities.length === 0 && projectiles.length === 0 && !hasSpawners && !hasPlayerShadow) {
            shadowRenderer.clear();
            return;
        }
        const t = alpha < 0 ? 0 : (alpha > 1 ? 1 : alpha);
        const playerPos = getPlayerPosition();
        const refPos = (camera && camera.position) ? camera.position : playerPos;
        const maxRenderDist = Math.min(ENTITY_RENDER_MAX_DIST, Math.max(32.0, getRenderDistance() * 16.0 - 8.0));
        const maxRenderDistSq = maxRenderDist * maxRenderDist;

        shadowRenderer.beginFrame();
        if (hasPlayerShadow && refPos) {
            shadowRenderer.addShadow(
                playerShadow.x, playerShadow.y, playerShadow.z,
                playerShadow.radius ?? 0.5,
                refPos.x, refPos.y, refPos.z
            );
        }

        let activeFrustum = null;
        if (sharedFrustum) {
            activeFrustum = sharedFrustum;
        } else if (camera && camera.projectionMatrix && camera.matrixWorldInverse) {
            camera.updateMatrixWorld();
            _entProjScreenMat.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
            _entFrustum.setFromProjectionMatrix(_entProjScreenMat);
            activeFrustum = _entFrustum;
        }

        for (let i = 0; i < entities.length; i++) {
            const ent = entities[i];
            if (!ent.chunkActive) {
                ent.mesh.visible = false;
                continue;
            }

            if (refPos) {
                const dx = ent.x - refPos.x;
                const dy = (ent.y + ent.def.height * 0.5) - refPos.y;
                const dz = ent.z - refPos.z;
                if ((dx * dx + dy * dy + dz * dz) > maxRenderDistSq) {
                    ent.mesh.visible = false;
                    continue;
                }
            }

            const rx = ent.prevX + (ent.x - ent.prevX) * t;
            const ry = ent.prevY + (ent.y - ent.prevY) * t;
            const rz = ent.prevZ + (ent.z - ent.prevZ) * t;

            if (activeFrustum) {
                _entCullSphere.center.set(rx, ry + ent.def.height * 0.5, rz);
                _entCullSphere.radius = Math.max(ent.def.width, ent.def.height) + 0.65;
                if (!activeFrustum.intersectsSphere(_entCullSphere)) {
                    ent.mesh.visible = false;
                    continue;
                }
            }

            if (isEntitySectionVisible && !isEntitySectionVisible(rx, ry, ry + ent.def.height, rz)) {
                ent.mesh.visible = false;
                continue;
            }

            ent.mesh.visible = true;
            ent.mesh.position.set(rx, ry, rz);

            if (refPos && !ent.ridingMinecart) {
                const sRad = (ent.def.shadowRadius ?? 0.5) * (ent.isBaby ? 0.5 : 1.0);
                shadowRenderer.addShadow(rx, ry, rz, sRad, refPos.x, refPos.y, refPos.z);
            }

            const interpBodyYaw = ent.prevBodyYaw + wrapAngle(ent.bodyYaw - ent.prevBodyYaw) * t;
            ent.mesh.rotation.y = interpBodyYaw;

            // モブ炎上オーバーレイ（既存ブロックの fire_0 アニメーションを適用・カメラ方向へYビルボード）
            const isBurning = (ent.fireTicks > 0 && ent.deathTime === 0);
            if (isBurning) {
                if (ensureEntityFireTexture()) {
                    const fireGroup = ensureEntityFireMesh(ent);
                    fireGroup.visible = true;
                    if (playerPos) {
                        fireGroup.rotation.y = Math.atan2(playerPos.x - rx, playerPos.z - rz) - interpBodyYaw;
                    }
                }
            } else if (ent.mesh.userData.fireGroup) {
                ent.mesh.userData.fireGroup.visible = false;
            }

            const baseScale = ent.isBaby ? 0.5 : 1.0;
            const isRiding = !!(ent.ridingMinecart && ent.deathTime === 0);
            const isHumanoidRiding = isRiding && (ent.def.modelType === "zombie" || ent.def.modelType === "skeleton");
            const pivot = ent.mesh.userData.visualPivot;
            if (pivot) {
                if (isHumanoidRiding) {
                    pivot.position.set(0, -0.42 * baseScale, -0.12 * baseScale);
                } else {
                    pivot.position.set(0, 0, 0);
                }

                if (ent.deathTime > 0) {
                    const dtInterp = ent.prevDeathTime + (ent.deathTime - ent.prevDeathTime) * t;
                    const f = Math.min(1.0, Math.sqrt(Math.max(0, (dtInterp - 1) / (ENTITY_DEATH_TICKS - 1))));
                    pivot.rotation.z = -f * (Math.PI * 0.5);
                    pivot.scale.set(baseScale, baseScale, baseScale);
                } else {
                    pivot.rotation.z = 0;
                    // Java Edition CreeperRenderer#scale 完全準拠の起爆膨張変形
                    if (ent.swell > 0 || ent.prevSwell > 0) {
                        const fuseMax = Math.max(1, (ent.def.fuseTicks || 30) - 2);
                        let f = Math.max(0, Math.min(1, (ent.prevSwell + (ent.swell - ent.prevSwell) * t) / fuseMax));
                        const wobble = 1.0 + Math.sin(f * 100.0) * f * 0.01;
                        const f4 = f * f * f * f;
                        const scaleXZ = (1.0 + f4 * 0.4) * wobble * baseScale;
                        const scaleY = (1.0 + f4 * 0.1) / wobble * baseScale;
                        pivot.scale.set(scaleXZ, scaleY, scaleXZ);
                    } else {
                        pivot.scale.set(baseScale, baseScale, baseScale);
                    }
                }
            }

            // Java Edition setupAnim(limbSwing, limbSwingAmount, ageInTicks) 再現
            const parts = ent.mesh.userData.partGroups;
            if (!parts) continue;

            // 頭の独立した左右視線 (headYaw - bodyYaw) ＋ 上下見上げ/見下ろし (headPitch) ＋ 子供頭比率
            if (parts.head) {
                const interpHeadYaw = ent.prevHeadYaw + wrapAngle(ent.headYaw - ent.prevHeadYaw) * t;
                let relHeadYaw = wrapAngle(interpHeadYaw - interpBodyYaw);
                if (relHeadYaw > MAX_HEAD_YAW_OFFSET) relHeadYaw = MAX_HEAD_YAW_OFFSET;
                else if (relHeadYaw < -MAX_HEAD_YAW_OFFSET) relHeadYaw = -MAX_HEAD_YAW_OFFSET;
                parts.head.rotation.y = relHeadYaw;
                parts.head.rotation.x = ent.prevHeadPitch + (ent.headPitch - ent.prevHeadPitch) * t;
                parts.head.scale.setScalar(ent.isBaby ? 1.55 : 1.0);
            }

            const limbSwing = ent.prevLimbSwing + (ent.limbSwing - ent.prevLimbSwing) * t;
            const limbSwingAmount = ent.prevLimbSwingAmount + (ent.limbSwingAmount - ent.prevLimbSwingAmount) * t;
            const ageInTicks = Math.max(0, ent.age - 1) + t;
            const legAngle = isRiding ? 0 : (Math.cos(limbSwing * 0.6662) * 1.4 * limbSwingAmount);

            if (ent.def.animateParts) {
                _mobAnimCtx.ent = ent;
                _mobAnimCtx.t = t;
                _mobAnimCtx.isRiding = isRiding;
                _mobAnimCtx.limbSwing = limbSwing;
                _mobAnimCtx.limbSwingAmount = limbSwingAmount;
                _mobAnimCtx.ageInTicks = ageInTicks;
                _mobAnimCtx.legAngle = legAngle;
                ent.def.animateParts(parts, _mobAnimCtx);
            } else {
                // 標準四足歩行フォールバック（ブタ・羊・牛・クリーパー等）
                if (parts.legBR) parts.legBR.rotation.set(legAngle, 0, 0);
                if (parts.legFL) parts.legFL.rotation.set(legAngle, 0, 0);
                if (parts.legBL) parts.legBL.rotation.set(-legAngle, 0, 0);
                if (parts.legFR) parts.legFR.rotation.set(-legAngle, 0, 0);
            }
        }

        // 矢エンティティの滑らかな位置・角度補間 ＋ 着弾時プルプル振動 (ArrowRenderer.java 準拠)
        for (let i = 0; i < projectiles.length; i++) {
            const pr = projectiles[i];
            if (refPos) {
                const dx = pr.x - refPos.x;
                const dy = pr.y - refPos.y;
                const dz = pr.z - refPos.z;
                if ((dx * dx + dy * dy + dz * dz) > maxRenderDistSq) {
                    pr.mesh.visible = false;
                    continue;
                }
            }
            const rx = pr.prevX + (pr.x - pr.prevX) * t;
            const ry = pr.prevY + (pr.y - pr.prevY) * t;
            const rz = pr.prevZ + (pr.z - pr.prevZ) * t;
            if (activeFrustum) {
                _entCullSphere.center.set(rx, ry, rz);
                _entCullSphere.radius = 0.75;
                if (!activeFrustum.intersectsSphere(_entCullSphere)) {
                    pr.mesh.visible = false;
                    continue;
                }
            }
            if (isEntitySectionVisible && !isEntitySectionVisible(rx, ry - 0.25, ry + 0.25, rz)) {
                pr.mesh.visible = false;
                continue;
            }
            pr.mesh.visible = true;
            pr.mesh.position.set(rx, ry, rz);
            if (!pr.isSprite && !pr.inGround) {
                const spdXZ = Math.hypot(pr.vx, pr.vz);
                if (spdXZ > 1e-4 || Math.abs(pr.vy) > 1e-4) {
                    pr.mesh.rotation.y = Math.atan2(pr.vx, pr.vz);
                    pr.mesh.rotation.x = -Math.atan2(pr.vy, spdXZ);
                }
            }
            const visual = pr.mesh.userData && pr.mesh.userData.visual;
            if (visual) {
                const shake = pr.prevShakeTime + (pr.shakeTime - pr.prevShakeTime) * t;
                if (shake > 0.01) {
                    visual.rotation.x = -Math.sin(shake * 3.0) * shake * (Math.PI / 180);
                } else {
                    visual.rotation.x = 0;
                }
            }
        }

        shadowRenderer.endFrame();

        if (hasSpawners) {
            updateSpawnerVisuals(t, refPos, activeFrustum);
        }
    }

    function isAnyEntityInBox(minX, minY, minZ, maxX, maxY, maxZ) {
        const minCx = Math.floor(minX - MAX_MOB_HALF_WIDTH) >> 4;
        const maxCx = Math.floor(maxX + MAX_MOB_HALF_WIDTH) >> 4;
        const minCz = Math.floor(minZ - MAX_MOB_HALF_WIDTH) >> 4;
        const maxCz = Math.floor(maxZ + MAX_MOB_HALF_WIDTH) >> 4;

        for (let cx = minCx; cx <= maxCx; cx++) {
            for (let cz = minCz; cz <= maxCz; cz++) {
                const bucket = entitiesByChunk.get(encodeEntityChunkKey(cx, cz));
                if (!bucket) continue;

                for (let i = 0; i < bucket.length; i++) {
                    const ent = bucket[i];
                    if (!ent.chunkActive || ent.deathTime > 0) continue;
                    const hw = ent.def.width * 0.5;
                    if (
                        ent.x + hw > minX && ent.x - hw < maxX &&
                        ent.y + ent.def.height > minY && ent.y < maxY &&
                        ent.z + hw > minZ && ent.z - hw < maxZ
                    ) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    function canSpawnerSpawnAt(mobType, sx, sy, sz) {
        const def = resolveSpawnerMobDef(mobType);
        if (!def) return false;
        const bx = Math.floor(sx);
        const by = Math.floor(sy);
        const bz = Math.floor(sz);
        const needH = Math.max(1, Math.ceil(def.height));
        if (by < 1 || by + needH >= chunkHeight) return false;
        if (!isChunkLoaded(bx >> 4, bz >> 4)) return false;

        // 胴体空間の流体・危険ブロック・固体衝突チェック
        for (let oy = 0; oy < needH; oy++) {
            const bid = getWorldBlockIdLoaded(bx, by + oy, bz);
            if (bid <= 0) continue;
            if (blockTypes && (bid === blockTypes.WATER || bid === blockTypes.LAVA || bid === blockTypes.FIRE || bid === blockTypes.CACTUS)) {
                return false;
            }
            const cfg = blockConfigFastArray[bid];
            if (cfg && cfg.collision !== false) return false;
        }
        if (hasSolidCollisionAt(sx, sy, sz, def.width * 0.5, def.height)) {
            return false;
        }

        // Java Edition 準拠: 動物は草ブロック上＋実効光量9以上、敵モブは実効光量7以下（空中湧き可）
        const skyFactor = getSkyLightFactor();
        if (def.category === "creature") {
            if (!blockTypes || getWorldBlockIdLoaded(bx, by - 1, bz) !== blockTypes.GRASS) return false;
            if (typeof getWorldLightCell === "function") {
                const cell = getWorldLightCell(bx, by, bz);
                if (cell >= 0) {
                    const effSky = Math.floor(((cell >> 4) & 15) * skyFactor);
                    const blk = cell & 15;
                    if (Math.max(effSky, blk) < 9) return false;
                }
            }
            return true;
        }

        if (typeof getWorldLightCell === "function") {
            const cell = getWorldLightCell(bx, by, bz);
            if (cell >= 0) {
                const rawSky = (cell >> 4) & 15;
                const effSky = isThundering() ? Math.max(0, rawSky - 10) : Math.floor(rawSky * skyFactor);
                const blk = cell & 15;
                if (Math.max(effSky, blk) > 7) return false;
            }
        }
        return true;
    }

    function countNearbyByType(mobType, cx, cy, cz, range) {
        const searchR = range + MAX_MOB_HALF_WIDTH;
        const minCx = Math.floor(cx - searchR) >> 4;
        const maxCx = Math.floor(cx + searchR) >> 4;
        const minCz = Math.floor(cz - searchR) >> 4;
        const maxCz = Math.floor(cz + searchR) >> 4;
        let count = 0;

        for (let chX = minCx; chX <= maxCx; chX++) {
            for (let chZ = minCz; chZ <= maxCz; chZ++) {
                const bucket = entitiesByChunk.get(encodeEntityChunkKey(chX, chZ));
                if (!bucket) continue;

                for (let i = 0; i < bucket.length; i++) {
                    const e = bucket[i];
                    if (!e || e.deathTime > 0) continue;
                    const eType = e.type || (e.def && e.def.id);
                    if (eType !== mobType) continue;
                    if (
                        Math.abs(e.x - cx) <= range &&
                        Math.abs(e.y - cy) <= range &&
                        Math.abs(e.z - cz) <= range
                    ) {
                        count++;
                    }
                }
            }
        }
        return count;
    }

    function isAnyProjectileInBox(minX, minY, minZ, maxX, maxY, maxZ) {
        const pad = 0.25;
        for (let i = 0; i < projectiles.length; i++) {
            const pr = projectiles[i];
            if (
                pr.x + pad > minX && pr.x - pad < maxX &&
                pr.y + pad > minY && pr.y - pad < maxY &&
                pr.z + pad > minZ && pr.z - pad < maxZ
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
            const rec = {
                uuid: e.uuid,
                id: e.type,
                Pos: [e.x, e.y, e.z],
                Motion: [e.vx, e.vy, e.vz],
                Rotation: [e.yaw, 0],
                Health: e.health,
                Fire: e.fireTicks,
                Age: e.age,
                IsBaby: e.isBaby,
                BabyAge: e.babyAgeTicks,
                BreedCooldown: e.breedCooldown,
                PersistenceRequired: e.persistent,
                CustomName: e.customName
            };
            if (e.type === MOB_TYPES.SHEEP) {
                rec.Color = e.woolColor;
                rec.Sheared = e.sheared;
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
                isBaby: !!s.IsBaby,
                babyAgeTicks: Number.isFinite(s.BabyAge) ? s.BabyAge : undefined,
                breedCooldown: Number.isFinite(s.BreedCooldown) ? s.BreedCooldown : 0,
                woolColor: Number.isInteger(s.Color) ? s.Color : undefined,
                sheared: !!s.Sheared,
                persistent: !!s.PersistenceRequired,
                customName: s.CustomName
            });
        }
    }

    function forEachEntityInBox(minX, minY, minZ, maxX, maxY, maxZ, callback) {
        if (typeof callback !== "function") return;
        const minCx = Math.floor(minX - MAX_MOB_HALF_WIDTH) >> 4;
        const maxCx = Math.floor(maxX + MAX_MOB_HALF_WIDTH) >> 4;
        const minCz = Math.floor(minZ - MAX_MOB_HALF_WIDTH) >> 4;
        const maxCz = Math.floor(maxZ + MAX_MOB_HALF_WIDTH) >> 4;

        for (let cx = minCx; cx <= maxCx; cx++) {
            for (let cz = minCz; cz <= maxCz; cz++) {
                const bucket = entitiesByChunk.get(encodeEntityChunkKey(cx, cz));
                if (!bucket) continue;

                for (let i = 0; i < bucket.length; i++) {
                    const ent = bucket[i];
                    if (!ent || !ent.chunkActive || ent.deathTime > 0) continue;
                    const hw = ent.def.width * 0.5;
                    if (
                        ent.x + hw > minX && ent.x - hw < maxX &&
                        ent.y + ent.def.height > minY && ent.y < maxY &&
                        ent.z + hw > minZ && ent.z - hw < maxZ
                    ) {
                        callback(ent);
                    }
                }
            }
        }
    }

    function getByUuid(uuid) {
        return uuid ? (entitiesByUuid.get(uuid) || null) : null;
    }

    function syncMountedEntity(ent, x, y, z, bodyYaw = null, syncHead = false) {
        if (!ent) return;
        ent.x = x;
        ent.y = y;
        ent.z = z;
        ent.vx = 0;
        ent.vy = 0;
        ent.vz = 0;
        ent.onGround = true;
        ent.fallDistance = 0;
        if (Number.isFinite(bodyYaw)) {
            ent.yaw = bodyYaw;
            ent.bodyYaw = bodyYaw;
            if (syncHead) {
                ent.headYaw = bodyYaw;
            }
        }
        syncEntityChunkIndex(ent);
    }

    return {
        MOB_TYPES,
        get entities() { return entities; },
        get projectiles() { return projectiles; },
        get count() { return entities.length; },
        spawn,
        getByUuid,
        syncMountedEntity,
        removeByUuid,
        clear,
        raycastEntity,
        interactWithEntity,
        shearSheepInBox,
        damageEntity,
        damageEntitiesInRadius,
        strikeEntitiesWithLightning,
        spawnPlayerArrow,
        spawnDispenserArrow,
        spawnThrowable,
        tick,
        updateRenderInterpolation,
        isAnyEntityInBox,
        forEachEntityInBox,
        isAnyProjectileInBox,
        canSpawnerSpawnAt,
        countNearbyByType,
        exportState,
        importState
    };
}