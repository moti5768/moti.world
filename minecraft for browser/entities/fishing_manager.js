"use strict";
import * as THREE from '../build/three.module.js';
import { getRawBlockId } from '../blockstate.js';
import { getEnchantmentLevel, generateEnchantOffers } from '../world/enchantment_engine.js';

/* ======================================================
   【釣り・浮き・釣り糸管理エンジン】(entities/fishing_manager.js)
   - Minecraft Java Edition 1.10 EntityFishHook / ItemFishingRod 準拠
   - 投擲放物線・着水浮力・泡アプローチ予告・ヒット沈み込み＆水しぶき
   - 魚(85%) / ゴミ(10%) / 宝(5%) ルートテーブル（宝釣り・入れ食いエンチャント対応）
   - モブ引っ掛け引き寄せ・32m自動回収・釣り竿持ち替え自動解除
   ====================================================== */

const LINE_SEGMENTS = 16;
const MAX_CAST_DIST_SQ = 32.0 * 32.0;

function createJavaBobberTexture() {
    // Java Edition 1.10 particles.png (8,2) 準拠の 8x8 浮き＆釣り針ドット絵
    const c = document.createElement("canvas");
    c.width = 8;
    c.height = 8;
    const ctx = c.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, 8, 8);

    const rows = [
        "..kkkk..",
        ".krrRRk.",
        ".krrrrk.",
        ".kwwwwk.",
        "..kwwk..",
        "...kk...",
        "...k.k..",
        "....k..."
    ];
    const pal = {
        k: "#1d1d1d",
        r: "#c92424",
        R: "#ff5c5c",
        w: "#ededed"
    };
    for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
            const ch = rows[y][x];
            if (pal[ch]) {
                ctx.fillStyle = pal[ch];
                ctx.fillRect(x, y, 1, 1);
            }
        }
    }
    const tex = new THREE.CanvasTexture(c);
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return tex;
}

function createBobberMesh() {
    const tex = createJavaBobberTexture();
    const mat = new THREE.SpriteMaterial({
        map: tex,
        color: 0xffffff,
        transparent: true,
        alphaTest: 0.1
    });
    const sprite = new THREE.Sprite(mat);
    sprite.scale.set(0.42, 0.42, 1);
    sprite.userData.material = mat;
    return sprite;
}

export function createFishingManager(deps) {
    const {
        scene,
        chunkHeight = 256,
        blockTypes,
        blockConfigFastArray,
        getWorldRawLoaded,
        getPlayer,
        getPlayerEyeHeight,
        getCamera,
        getYaw,
        getPitch,
        getCameraPerspective = () => 0,
        onCastStateChanged = null,
        getActiveBlockType,
        getSelectedSlotItem,
        getEntityManager,
        getItemEntityManager,
        getBlockConfiguration,
        keyToId,
        isRainingAt = () => false,
        onDamageRod = null,
        onSpawnXpOrbs = null,
        spawnEffectParticle = null,
        addChatMessage = null
    } = deps;

    let bobber = null;
    const bobberMesh = createBobberMesh();
    bobberMesh.visible = false;
    scene.add(bobberMesh);

    // 釣り糸（ゼロGC 再利用 Line）
    const linePositions = new Float32Array((LINE_SEGMENTS + 1) * 3);
    const lineGeo = new THREE.BufferGeometry();
    const linePosAttr = new THREE.BufferAttribute(linePositions, 3);
    linePosAttr.setUsage(THREE.DynamicDrawUsage);
    lineGeo.setAttribute("position", linePosAttr);
    const lineMat = new THREE.LineBasicMaterial({ color: 0x1a1a1a });
    const lineMesh = new THREE.Line(lineGeo, lineMat);
    lineMesh.frustumCulled = false;
    lineMesh.visible = false;
    scene.add(lineMesh);

    const _camDir = new THREE.Vector3();
    const _handOrigin = new THREE.Vector3();
    const _rightVec = new THREE.Vector3();
    const _upVec = new THREE.Vector3(0, 1, 0);

    function isSolidBlockAt(bx, by, bz) {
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

    function hasOpenSkyAbove(bx, by, bz) {
        for (let y = by + 1; y < Math.min(chunkHeight, by + 24); y++) {
            const raw = getWorldRawLoaded(bx, y, bz);
            if (raw > 0 && getRawBlockId(raw) !== blockTypes.SKY) {
                return false;
            }
        }
        return true;
    }

    function clearBobber() {
        const wasCast = !!bobber;
        bobber = null;
        bobberMesh.visible = false;
        lineMesh.visible = false;
        if (wasCast && typeof onCastStateChanged === "function") {
            onCastStateChanged(false);
        }
    }

    /**
     * Java Edition 1.10 準拠の釣り戦利品抽選
     */
    function rollFishingLoot(luckLevel) {
        const luck = Math.max(0, luckLevel | 0);
        const treasureChance = Math.min(0.25, 0.05 + luck * 0.02);
        const junkChance = Math.max(0.01, 0.10 - luck * 0.025);
        const r = Math.random();

        // 1. 宝 (Treasure)
        if (r < treasureChance) {
            const pool = [
                { key: "BOW", enchant: true },
                { key: "FISHING_ROD", enchant: true },
                { key: "BOOK", enchant: false },
                { key: "EMERALD", enchant: false },
                { key: "DIAMOND", enchant: false },
                { key: "ENDER_PEARL", enchant: false }
            ];
            const pick = pool[(Math.random() * pool.length) | 0];
            const bid = keyToId(pick.key);
            if (bid > 0) {
                let enchantments = null;
                if (pick.enchant) {
                    const cfg = getBlockConfiguration(bid);
                    const offers = generateEnchantOffers(cfg, 12, (Math.random() * 0x7fffffff) | 0, null);
                    if (offers[2] && offers[2].enchantments) enchantments = offers[2].enchantments;
                    else if (offers[1] && offers[1].enchantments) enchantments = offers[1].enchantments;
                }
                return { blockId: bid, key: pick.key, label: "お宝", enchantments };
            }
        }

        // 2. ゴミ (Junk)
        if (r < treasureChance + junkChance) {
            const junkKeys = ["STICK", "STRING", "BOWL", "LEATHER", "BONE", "ROTTEN_FLESH", "LEATHER_BOOTS", "TRIPWIRE_HOOK"];
            for (let t = 0; t < 4; t++) {
                const k = junkKeys[(Math.random() * junkKeys.length) | 0];
                const bid = keyToId(k);
                if (bid > 0) return { blockId: bid, key: k, label: "ゴミ", enchantments: null };
            }
        }

        // 3. 魚 (Fish: 鱈 60% / 鮭 25% / クマノミ 2% / フグ 13%)
        const fr = Math.random();
        let fishKey = "RAW_FISH";
        if (fr < 0.60) fishKey = "RAW_FISH";
        else if (fr < 0.85) fishKey = "RAW_SALMON";
        else if (fr < 0.87) fishKey = "CLOWNFISH";
        else fishKey = "PUFFERFISH";

        const bid = keyToId(fishKey) || keyToId("RAW_FISH");
        return bid > 0 ? { blockId: bid, key: fishKey, label: "魚", enchantments: null } : null;
    }

    function cast() {
        const player = getPlayer();
        const cam = getCamera();
        if (!player || !cam) return false;

        cam.getWorldDirection(_camDir);
        const slot = (typeof getSelectedSlotItem === "function") ? getSelectedSlotItem() : null;
        const ench = slot ? slot.enchantments : null;
        const luckLevel = getEnchantmentLevel(ench, "luck_of_the_sea");
        const lureLevel = getEnchantmentLevel(ench, "lure");

        const ox = cam.position.x + _camDir.x * 0.45;
        const oy = cam.position.y - 0.1 + _camDir.y * 0.45;
        const oz = cam.position.z + _camDir.z * 0.45;

        const speed = 0.78;
        bobber = {
            x: ox, y: oy, z: oz,
            prevX: ox, prevY: oy, prevZ: oz,
            vx: _camDir.x * speed + (Math.random() - 0.5) * 0.04,
            vy: _camDir.y * speed + 0.12 + (Math.random() - 0.5) * 0.03,
            vz: _camDir.z * speed + (Math.random() - 0.5) * 0.04,
            inGround: false,
            inWater: false,
            hookedEntityUuid: null,
            phase: "fly",           // "fly" | "wait" | "approach" | "bite"
            waitTicks: 0,
            approachTicks: 0,
            approachAngle: 0,
            biteTicks: 0,
            luckLevel,
            lureLevel,
            age: 0
        };

        bobberMesh.position.set(ox, oy, oz);
        bobberMesh.visible = true;
        lineMesh.visible = true;
        if (typeof onCastStateChanged === "function") {
            onCastStateChanged(true);
        }
        return true;
    }

    function reelIn() {
        if (!bobber) return 0;
        const b = bobber;
        const player = getPlayer();
        const itemMgr = getItemEntityManager();
        const entMgr = getEntityManager();
        let wearCost = 0;

        // 1. モブに引っ掛かっていたら手前へ引き寄せる
        if (b.hookedEntityUuid && entMgr && player) {
            const target = entMgr.getByUuid(b.hookedEntityUuid);
            if (target && target.deathTime === 0) {
                const dx = player.position.x - target.x;
                const dy = (player.position.y + 0.8) - target.y;
                const dz = player.position.z - target.z;
                target.vx += dx * 0.1;
                target.vy += dy * 0.1 + Math.sqrt(Math.hypot(dx, dz)) * 0.08;
                target.vz += dz * 0.1;
                target.onGround = false;
            }
            wearCost = 5;
        }
        // 2. ヒット中（浮きが沈んでいる間）に巻き上げたら釣り上げ成功！
        else if (b.phase === "bite" && b.biteTicks > 0 && player && itemMgr) {
            const loot = rollFishingLoot(b.luckLevel);
            if (loot && loot.blockId > 0) {
                const dx = player.position.x - b.x;
                const dy = (player.position.y + 0.9) - b.y;
                const dz = player.position.z - b.z;
                const horiz = Math.hypot(dx, dz);
                const spawned = itemMgr.spawn(loot.blockId, b.x, b.y + 0.15, b.z, {
                    vx: dx * 0.1,
                    vy: dy * 0.1 + Math.sqrt(horiz) * 0.08 + 0.12,
                    vz: dz * 0.1,
                    count: 1,
                    pickupDelay: 5
                });
                if (spawned && loot.enchantments) {
                    spawned.enchantments = loot.enchantments;
                }
                if (typeof onSpawnXpOrbs === "function") {
                    const xp = 1 + ((Math.random() * 6) | 0);
                    onSpawnXpOrbs(player.position.x, player.position.y + 0.5, player.position.z, xp);
                }
                if (typeof addChatMessage === "function") {
                    const cfg = getBlockConfiguration(loot.blockId);
                    addChatMessage(`釣り上げた！ (${loot.label}: ${cfg ? cfg.name : loot.key})`, "#66e0ff");
                }
            }
            wearCost = 1;
        } else if (b.inGround) {
            wearCost = 2;
        }

        clearBobber();
        if (wearCost > 0 && typeof onDamageRod === "function") {
            onDamageRod(wearCost);
        }
        return wearCost;
    }

    function toggleCast() {
        if (bobber) {
            reelIn();
            return "retracted";
        }
        return cast() ? "cast" : "none";
    }

    function onHeldItemChanged(activeBlockId) {
        if (!bobber) return;
        const cfg = activeBlockId > 0 ? blockConfigFastArray[activeBlockId] : null;
        if (!cfg || cfg.isFishingRod !== true) {
            clearBobber();
        }
    }

    function tick() {
        if (!bobber) return;
        const player = getPlayer();
        if (!player) {
            clearBobber();
            return;
        }

        const activeCfg = blockConfigFastArray[getActiveBlockType()];
        if (!activeCfg || activeCfg.isFishingRod !== true) {
            clearBobber();
            return;
        }

        const b = bobber;
        b.prevX = b.x;
        b.prevY = b.y;
        b.prevZ = b.z;
        b.age++;

        const pdx = b.x - player.position.x;
        const pdy = b.y - player.position.y;
        const pdz = b.z - player.position.z;
        if ((pdx * pdx + pdy * pdy + pdz * pdz) > MAX_CAST_DIST_SQ || b.y < -16 || b.age > 6000) {
            clearBobber();
            return;
        }

        // 引っ掛かりモブ追従
        if (b.hookedEntityUuid) {
            const entMgr = getEntityManager();
            const ent = entMgr ? entMgr.getByUuid(b.hookedEntityUuid) : null;
            if (!ent || ent.deathTime > 0 || !ent.chunkActive) {
                b.hookedEntityUuid = null;
            } else {
                b.x = ent.x;
                b.y = ent.y + ent.def.height * 0.75;
                b.z = ent.z;
                b.vx = 0; b.vy = 0; b.vz = 0;
                return;
            }
        }

        const bx = Math.floor(b.x);
        const by = Math.floor(b.y);
        const bz = Math.floor(b.z);
        const waterHere = isWaterAt(bx, by, bz);
        const waterAbove = isWaterAt(bx, by + 1, bz);
        b.inWater = waterHere;

        if (!waterHere) {
            // 空中・陸上物理
            b.phase = "fly";
            b.waitTicks = 0;
            b.approachTicks = 0;
            b.biteTicks = 0;

            if (!b.inGround) {
                b.vy -= 0.03;
                const nx = b.x + b.vx;
                const ny = b.y + b.vy;
                const nz = b.z + b.vz;

                // モブ引っ掛かり判定
                const entMgr = getEntityManager();
                if (entMgr && b.age >= 3) {
                    let hooked = null;
                    entMgr.forEachEntityInBox(nx - 0.25, ny - 0.25, nz - 0.25, nx + 0.25, ny + 0.25, nz + 0.25, (ent) => {
                        if (!hooked) hooked = ent;
                    });
                    if (hooked) {
                        b.hookedEntityUuid = hooked.uuid;
                        b.x = hooked.x;
                        b.y = hooked.y + hooked.def.height * 0.75;
                        b.z = hooked.z;
                        b.vx = 0; b.vy = 0; b.vz = 0;
                        return;
                    }
                }

                if (isSolidBlockAt(Math.floor(nx), Math.floor(ny), Math.floor(nz))) {
                    b.vx = 0; b.vy = 0; b.vz = 0;
                    b.inGround = true;
                } else {
                    b.x = nx;
                    b.y = ny;
                    b.z = nz;
                    b.vx *= 0.92;
                    b.vy *= 0.92;
                    b.vz *= 0.92;
                }
            } else {
                // 下のブロックが壊れたら再落下
                if (!isSolidBlockAt(Math.floor(b.x), Math.floor(b.y - 0.08), Math.floor(b.z))) {
                    b.inGround = false;
                }
            }
            return;
        }

        // --- 水中浮遊＆釣りステートマシン (Java Edition 1.10 EntityFishHook 準拠) ---
        b.inGround = false;
        const surfaceY = waterAbove ? (by + 1.1) : (by + 0.88);
        const depth = surfaceY - b.y;
        b.vx *= 0.78;
        b.vz *= 0.78;
        b.vy = (b.vy + (depth > 0 ? Math.min(0.08, depth * 0.22) : -0.02)) * 0.72;
        b.x += b.vx;
        b.y += b.vy;
        b.z += b.vz;

        if (b.phase === "fly") {
            b.phase = "wait";
            const baseWait = 100 + ((Math.random() * 500) | 0);
            b.waitTicks = Math.max(20, baseWait - b.lureLevel * 100);
        }

        if (b.phase === "wait") {
            let speedStep = 1;
            if (isRainingAt(bx, by + 1, bz) && Math.random() < 0.25) speedStep++;
            if (!hasOpenSkyAbove(bx, by, bz) && Math.random() < 0.5) speedStep = 0;
            b.waitTicks -= speedStep;
            if (b.waitTicks <= 0) {
                b.phase = "approach";
                b.approachTicks = 20 + ((Math.random() * 55) | 0);
                b.approachAngle = Math.random() * Math.PI * 2;
            }
        } else if (b.phase === "approach") {
            b.approachTicks--;
            b.approachAngle += (Math.random() - 0.5) * 0.28;
            if (typeof spawnEffectParticle === "function" && (b.approachTicks % 2) === 0) {
                const dist = Math.max(0.15, b.approachTicks * 0.045);
                const px = b.x + Math.sin(b.approachAngle) * dist;
                const pz = b.z + Math.cos(b.approachAngle) * dist;
                spawnEffectParticle("splash", px, surfaceY + 0.02, pz, 0, 0.04, 0, 0.85);
            }
            if (b.approachTicks <= 0) {
                // ヒット！浮きが沈み水しぶきが発生
                b.phase = "bite";
                b.biteTicks = 20 + ((Math.random() * 20) | 0);
                b.vy = -0.24;
                if (typeof spawnEffectParticle === "function") {
                    for (let i = 0; i < 10; i++) {
                        spawnEffectParticle(
                            "splash",
                            b.x + (Math.random() - 0.5) * 0.4,
                            surfaceY + 0.04,
                            b.z + (Math.random() - 0.5) * 0.4,
                            (Math.random() - 0.5) * 0.14,
                            0.12 + Math.random() * 0.12,
                            (Math.random() - 0.5) * 0.14,
                            1.0
                        );
                    }
                }
            }
        } else if (b.phase === "bite") {
            b.biteTicks--;
            if (typeof spawnEffectParticle === "function" && (b.biteTicks % 3) === 0) {
                spawnEffectParticle("bubble", b.x + (Math.random() - 0.5) * 0.3, surfaceY, b.z + (Math.random() - 0.5) * 0.3, 0, 0.05, 0, 0.85);
            }
            if (b.biteTicks <= 0) {
                // 逃げられたので再度待ちフェーズへ
                b.phase = "wait";
                const baseWait = 100 + ((Math.random() * 500) | 0);
                b.waitTicks = Math.max(20, baseWait - b.lureLevel * 100);
            }
        }
    }

    const _ndcTipTmp = new THREE.Vector3();

    function updateRenderInterpolation(alpha) {
        if (!bobber) {
            if (bobberMesh.visible) bobberMesh.visible = false;
            if (lineMesh.visible) lineMesh.visible = false;
            return;
        }

        const t = alpha < 0 ? 0 : (alpha > 1 ? 1 : alpha);
        const bx = bobber.prevX + (bobber.x - bobber.prevX) * t;
        const by = bobber.prevY + (bobber.y - bobber.prevY) * t;
        const bz = bobber.prevZ + (bobber.z - bobber.prevZ) * t;

        bobberMesh.visible = true;
        bobberMesh.position.set(bx, by + 0.14, bz);

        const player = getPlayer();
        const cam = getCamera();
        if (!player || !cam) {
            lineMesh.visible = false;
            return;
        }

        const persp = getCameraPerspective();
        if (persp === 0) {
            // 一人称: 手持ち竿先端の画面NDC位置をメインカメラへ逆投影し、FOV・縦横比・仰角によらずピタッと接続
            cam.updateMatrixWorld();
            _ndcTipTmp.set(0.56, -0.17, 0.5).unproject(cam);
            _camDir.copy(_ndcTipTmp).sub(cam.position).normalize();
            _handOrigin.copy(cam.position).addScaledVector(_camDir, 0.52);
        } else {
            // 三人称: プレイヤー右手先から伸ばす
            const pYaw = getYaw();
            const px = player.prevPosition.x + (player.position.x - player.prevPosition.x) * t;
            const py = player.prevPosition.y + (player.position.y - player.prevPosition.y) * t;
            const pz = player.prevPosition.z + (player.position.z - player.prevPosition.z) * t;
            const sinY = Math.sin(pYaw);
            const cosY = Math.cos(pYaw);
            _handOrigin.set(
                px + cosY * 0.36 - sinY * 0.48,
                py + 0.96,
                pz - sinY * 0.36 - cosY * 0.48
            );
        }

        const dx = bx - _handOrigin.x;
        const dy = (by + 0.14) - _handOrigin.y;
        const dz = bz - _handOrigin.z;
        const sag = Math.min(0.65, Math.hypot(dx, dz) * 0.035);

        for (let i = 0; i <= LINE_SEGMENTS; i++) {
            const f = i / LINE_SEGMENTS;
            const i3 = i * 3;
            linePositions[i3] = _handOrigin.x + dx * f;
            linePositions[i3 + 1] = _handOrigin.y + dy * f - Math.sin(f * Math.PI) * sag;
            linePositions[i3 + 2] = _handOrigin.z + dz * f;
        }
        linePosAttr.needsUpdate = true;
        lineMesh.visible = true;
    }

    return {
        isCast: () => !!bobber,
        toggleCast,
        onHeldItemChanged,
        tick,
        updateRenderInterpolation,
        clear: clearBobber
    };
}