"use strict";
import * as THREE from '../build/three.module.js';
import {
    getRawBlockId,
    getRawLocalState,
    packRawBlock,
    getBlockStateProp,
    setBlockStateProp
} from '../blockstate.js';

/* ======================================================
   【落下ブロックエンティティ管理】(entities/falling_block_manager.js)
   - Minecraft Java Edition FallingBlockEntity 準拠
   - 重力加速度 -0.04 block/tick^2、空気抵抗 0.98
   - トンネリング防止（1tick複数マス落下時の途中の床検出）
   - 松明・スラブ・回路等の非置換ブロック上へ着地時はパーティクル化して破壊
   - BoxGeometry プールによるゼロリーク ＆ 60Hz+ スムーズ補間描画
   ====================================================== */

const FALL_GRAVITY = 0.04;
const FALL_DRAG = 0.98;
const MAX_FALL_AGE_TICKS = 600;
const MAX_GEOM_POOL = 64;

export function createFallingBlockManager(deps) {
    const {
        scene,
        chunkHeight,
        blockTypes,
        blockConfigFastArray,
        getWorldRawLoaded,
        setWorldBlock,
        isCoordInTransit = null,
        getBlockMaterialsFast,
        getBlockGeometry = null,
        getTransformMeta = null,
        getWorldLightCell,
        lightLevelFactors,
        createBreakParticles,
        onBreakDrop = null,
        onAnvilLandDamage = null,
        onTntExplode = null,
        spawnEffectParticle = null,
        idToKey = null,
        keyToId = null,
        tickScheduler,
        isChunkLoaded
    } = deps;

    const entities = [];
    const primedTnts = [];
    const geomPool = [];
    const _particlePos = new THREE.Vector3();
    const _tntWhiteMat = new THREE.MeshBasicMaterial({ color: 0xffffff });

    function acquireBoxGeometry() {
        if (geomPool.length > 0) return geomPool.pop();
        const geom = new THREE.BoxGeometry(1, 1, 1);
        const normAttr = geom.attributes.normal;
        const vertCount = geom.attributes.position.count;
        const colors = new Float32Array(vertCount * 3);
        // 静止チャンクと同一の面陰影を B チャンネルへ事前焼き込み (+Y:1.0, -Y:0.5, ±X:0.8, ±Z:0.65)
        for (let i = 0; i < vertCount; i++) {
            const ny = normAttr.getY(i);
            const nz = normAttr.getZ(i);
            let fw = 0.8;
            if (ny > 0.5) fw = 1.0;
            else if (ny < -0.5) fw = 0.5;
            else if (Math.abs(nz) > 0.5) fw = 0.65;
            const p3 = i * 3;
            colors[p3] = 1.0;
            colors[p3 + 1] = 0.0;
            colors[p3 + 2] = fw;
        }
        geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
        return geom;
    }

    function releaseBoxGeometry(geom) {
        if (!geom) return;
        if (geomPool.length < MAX_GEOM_POOL) {
            geomPool.push(geom);
        } else {
            geom.dispose();
        }
    }

    function createFallingCustomGeometry(blockId, meta, cfg) {
        if (typeof getBlockGeometry !== "function") return null;
        const baseGeom = getBlockGeometry(cfg.geometryType, cfg, meta);
        if (!baseGeom) return null;
        const geom = baseGeom.clone();
        geom.translate(-0.5, -0.5, -0.5);
        if (typeof getTransformMeta === "function") {
            const tMeta = getTransformMeta(blockId, meta);
            const rot = tMeta & 3;
            if (rot !== 0) {
                geom.rotateY(rot * (Math.PI * 0.5));
            }
        }
        const normAttr = geom.attributes.normal;
        const vertCount = geom.attributes.position.count;
        const colors = new Float32Array(vertCount * 3);
        for (let i = 0; i < vertCount; i++) {
            const ny = normAttr ? normAttr.getY(i) : 1.0;
            const nz = normAttr ? normAttr.getZ(i) : 0.0;
            let fw = 0.8;
            if (ny > 0.5) fw = 1.0;
            else if (ny < -0.5) fw = 0.5;
            else if (Math.abs(nz) > 0.5) fw = 0.65;
            const p3 = i * 3;
            colors[p3] = 1.0;
            colors[p3 + 1] = 0.0;
            colors[p3 + 2] = fw;
        }
        geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
        return geom;
    }

    function applyLightToGeometry(geom, wx, wy, wz, lastLightCell) {
        const cell = getWorldLightCell(wx, wy, wz);
        const resolvedCell = (cell >= 0) ? cell : 0xF0;
        if (resolvedCell === lastLightCell) return lastLightCell;

        const sky = lightLevelFactors[(resolvedCell >> 4) & 15];
        const blk = lightLevelFactors[resolvedCell & 15];
        const colorAttr = geom.attributes.color;
        const arr = colorAttr.array;

        // R=天空光, G=ブロック光のみ更新し、Bチャンネルの面陰影(fw)を保持する
        for (let i = 0; i < arr.length; i += 3) {
            arr[i] = sky;
            arr[i + 1] = blk;
        }
        colorAttr.needsUpdate = true;
        return resolvedCell;
    }

    function isFallingBlockId(id, cfg) {
        if (cfg && cfg.isFallingBlock === true) return true;
        return id === blockTypes.SAND || id === blockTypes.GRAVEL;
    }

    function isTransitCell(wx, wy, wz) {
        return typeof isCoordInTransit === "function" && isCoordInTransit(wx, wy, wz);
    }

    /**
     * ブロック状態の砂等が落下開始できる直下セルか判定（Java Edition 1.10.2 BlockFalling#canFallThrough 準拠）
     * 空気・水・溶岩・炎のみ通過可（松明・粉・感圧板・草花の上からは静止状態から落ちない）
     */
    function canFallThrough(blockId) {
        if (blockId === blockTypes.SKY) return true;
        if (blockId === blockTypes.WATER || blockId === blockTypes.LAVA || (blockTypes.FIRE && blockId === blockTypes.FIRE)) {
            return true;
        }
        const cfg = blockConfigFastArray[blockId];
        if (!cfg) return true;
        if (cfg.geometryType === "water" || cfg.geometryType === "fire") return true;
        return false;
    }

    /**
     * 落下中エンティティ（砂・TNT）が衝突せず通過できるブロックか判定
     * （松明・レール・粉・感圧板・草花等の当たり判定なしブロックを通過し、下の床で着地・アイテム化する）
     */
    function isPassableForFallingEntity(blockId) {
        if (canFallThrough(blockId)) return true;
        const cfg = blockConfigFastArray[blockId];
        if (!cfg) return true;
        if (cfg.overwrite === true) return true;
        if (cfg.collision === false) return true;
        return false;
    }

    /**
     * 衝突ブロックの上面高さ（下付きスラブ・リピーター・コンパレーターへ上から落ちた際のアイテム化用）
     */
    function getLandingSurfaceHeight(cellRaw) {
        const id = getRawBlockId(cellRaw);
        const cfg = blockConfigFastArray[id];
        if (!cfg) return 1.0;
        if (cfg.isSlab === true) {
            const type = getBlockStateProp(id, getRawLocalState(cellRaw), "type");
            return type === "bottom" ? 0.5 : 1.0;
        }
        if (cfg.redstoneRole === "repeater" || cfg.redstoneRole === "comparator") {
            return 0.125;
        }
        return 1.0;
    }

    /**
     * 着地先のマスをブロックとして置き換え可能か判定（空気・水・溶岩・炎・草花など overwrite 対象のみ）
     */
    function canReplaceOnLand(blockId) {
        if (blockId === blockTypes.SKY) return true;
        if (blockId === blockTypes.WATER || blockId === blockTypes.LAVA || (blockTypes.FIRE && blockId === blockTypes.FIRE)) {
            return true;
        }
        const cfg = blockConfigFastArray[blockId];
        if (!cfg) return true;
        if (cfg.geometryType === "water" || cfg.geometryType === "fire") return true;
        if (cfg.overwrite === true) return true;
        return false;
    }

    /**
     * 指定座標に落下対象ブロックがあり下が空いていれば 2gt 後に落下を予約する
     */
    function scheduleCheck(wx, wy, wz) {
        const x = wx | 0;
        const y = wy | 0;
        const z = wz | 0;
        if (y <= 0 || y >= chunkHeight) return false;
        // Java Edition 1.10.2 準拠: ピストン移動中(B36)の砂は到着確定(2gt後)まで落下予約しない
        if (isTransitCell(x, y, z)) return false;

        const raw = getWorldRawLoaded(x, y, z);
        if (raw <= 0) return false;
        const id = getRawBlockId(raw);
        const cfg = blockConfigFastArray[id];
        if (!isFallingBlockId(id, cfg)) return false;

        // 直下が移動中ブロック(B36 = Material.PISTON)の場合は落下不可
        if (isTransitCell(x, y - 1, z)) return false;
        const belowRaw = getWorldRawLoaded(x, y - 1, z);
        if (belowRaw < 0) return false;
        if (!canFallThrough(getRawBlockId(belowRaw))) return false;

        if (typeof tickScheduler.hasScheduled === "function" && tickScheduler.hasScheduled(x, y, z, "falling_block")) {
            return false;
        }
        tickScheduler.schedule(x, y, z, 2, "falling_block", 0, 0);
        return true;
    }

    /**
       * 落下エンティティを1体スポーンさせる
       */
    function spawn(wx, wy, wz, rawVoxel) {
        const blockId = getRawBlockId(rawVoxel);
        const meta = getRawLocalState(rawVoxel);
        const cfg = blockConfigFastArray[blockId];
        const mats = getBlockMaterialsFast(blockId, meta);
        if (!mats) return null;

        let isCustomGeom = false;
        let geom = null;
        if (cfg && cfg.geometryType && cfg.geometryType !== "cube") {
            geom = createFallingCustomGeometry(blockId, meta, cfg);
            isCustomGeom = !!geom;
        }
        if (!geom) geom = acquireBoxGeometry();
        const lightCell = applyLightToGeometry(geom, wx, wy, wz, -1);

        const mesh = new THREE.Mesh(geom, mats);
        mesh.position.set(wx + 0.5, wy + 0.5, wz + 0.5);
        mesh.frustumCulled = true;
        scene.add(mesh);

        const ent = {
            x: wx + 0.5,
            y: wy,
            prevY: wy,
            startY: wy,
            z: wz + 0.5,
            vy: 0,
            age: 0,
            rawVoxel: rawVoxel & 0xFFFF,
            blockId,
            isCustomGeom,
            lastLightCell: lightCell,
            mesh
        };
        entities.push(ent);
        return ent;
    }

    function removeEntityAt(index) {
        const ent = entities[index];
        if (!ent) return;
        if (ent.mesh) {
            scene.remove(ent.mesh);
            if (ent.isCustomGeom) {
                if (ent.mesh.geometry) ent.mesh.geometry.dispose();
            } else {
                releaseBoxGeometry(ent.mesh.geometry);
            }
            ent.mesh.geometry = null;
            ent.mesh.material = null;
            ent.mesh = null;
        }
        entities.splice(index, 1);
    }

    function landEntity(index, bx, landY, bz) {
        const ent = entities[index];
        const cfg = blockConfigFastArray[ent.blockId];
        const fallDist = Math.max(0, (ent.startY ?? ent.y) - landY);

        // Java Edition 1.10 準拠: 金床の落下ダメージ＆着地時の段階破損
        let finalRaw = ent.rawVoxel;
        let shattered = false;
        if (cfg && cfg.isAnvil === true && fallDist > 1) {
            if (typeof onAnvilLandDamage === "function") {
                onAnvilLandDamage(bx, landY, bz, fallDist);
            }
            const breakChance = 0.05 + fallDist * 0.05;
            if (Math.random() < breakChance) {
                const curMeta = getRawLocalState(finalRaw);
                const curDmg = getBlockStateProp(ent.blockId, curMeta, "damage");
                if (curDmg === "intact") {
                    finalRaw = packRawBlock(ent.blockId, setBlockStateProp(ent.blockId, curMeta, "damage", "chipped"));
                } else if (curDmg === "chipped") {
                    finalRaw = packRawBlock(ent.blockId, setBlockStateProp(ent.blockId, curMeta, "damage", "damaged"));
                } else {
                    shattered = true;
                }
            }
        }

        if (shattered) {
            _particlePos.set(bx + 0.5, landY + 0.5, bz + 0.5);
            createBreakParticles(_particlePos, ent.blockId, 1.0, getRawLocalState(ent.rawVoxel));
        } else if (landY >= 0 && landY < chunkHeight) {
            const existingRaw = getWorldRawLoaded(bx, landY, bz);
            if (existingRaw >= 0) {
                const existingId = getRawBlockId(existingRaw);
                if (!isTransitCell(bx, landY, bz) && canReplaceOnLand(existingId)) {
                    setWorldBlock(bx, landY, bz, finalRaw);
                } else {
                    // 松明・スラブ・リピーター・B36等の上へ着地した場合は本家同様に砕けてアイテム化
                    _particlePos.set(bx + 0.5, landY + 0.5, bz + 0.5);
                    createBreakParticles(_particlePos, ent.blockId, 0.9, getRawLocalState(finalRaw));
                    if (typeof onBreakDrop === "function") {
                        onBreakDrop(ent.blockId, bx, landY, bz);
                    }
                }
            }
        }
        removeEntityAt(index);
    }

    // TickScheduler へ "falling_block" ハンドラを登録
    tickScheduler.registerHandler("falling_block", (task) => {
        const x = task.x | 0;
        const y = task.y | 0;
        const z = task.z | 0;
        if (y <= 0 || y >= chunkHeight) return;
        if (isTransitCell(x, y, z) || isTransitCell(x, y - 1, z)) return;

        const raw = getWorldRawLoaded(x, y, z);
        if (raw <= 0) return;

        const id = getRawBlockId(raw);
        const cfg = blockConfigFastArray[id];
        if (!isFallingBlockId(id, cfg)) return;

        const belowRaw = getWorldRawLoaded(x, y - 1, z);
        if (belowRaw < 0) return;
        if (!canFallThrough(getRawBlockId(belowRaw))) return;

        // 元の位置を空気に変える（これで上に積まれた砂へ NC 更新が連鎖する）
        if (!setWorldBlock(x, y, z, blockTypes.SKY)) return;
        spawn(x, y, z, raw);
    });

    function removePrimedTntAt(index) {
        const t = primedTnts[index];
        if (!t) return;
        if (t.mesh) {
            scene.remove(t.mesh);
            releaseBoxGeometry(t.mesh.geometry);
            t.mesh.geometry = null;
            t.mesh.material = null;
            t.mesh = null;
        }
        primedTnts.splice(index, 1);
    }

    function isSolidTntCollider(bx, by, bz) {
        if (by < 0) return true;
        if (by >= chunkHeight) return false;
        if (isTransitCell(bx, by, bz)) return true;
        const raw = getWorldRawLoaded(bx, by, bz);
        if (raw <= 0) return false;
        return !isPassableForFallingEntity(getRawBlockId(raw));
    }

    function tntCollidesAt(cx, botY, cz) {
        const hw = 0.49;
        const ix0 = Math.floor(cx - hw) | 0;
        const ix1 = Math.floor(cx + hw) | 0;
        const iy0 = Math.floor(botY) | 0;
        const iy1 = Math.floor(botY + 0.98) | 0;
        const iz0 = Math.floor(cz - hw) | 0;
        const iz1 = Math.floor(cz + hw) | 0;
        for (let y = iy0; y <= iy1; y++) {
            for (let x = ix0; x <= ix1; x++) {
                for (let z = iz0; z <= iz1; z++) {
                    if (isSolidTntCollider(x, y, z)) return true;
                }
            }
        }
        return false;
    }

    /**
     * Java Edition PrimedTnt.java 準拠の着火済み TNT エンティティを生成する
     */
    function spawnPrimedTnt(wx, wy, wz, fuseTicks = 80) {
        if (!blockTypes.TNT) return null;
        const mats = getBlockMaterialsFast(blockTypes.TNT, 0);
        if (!mats) return null;

        if (primedTnts.length >= 64) {
            removePrimedTntAt(0);
        }

        const geom = acquireBoxGeometry();
        const lightCell = applyLightToGeometry(geom, wx, wy, wz, -1);

        const mesh = new THREE.Mesh(geom, mats);
        mesh.position.set(wx + 0.5, wy + 0.5, wz + 0.5);
        mesh.frustumCulled = true;
        scene.add(mesh);

        // Java Edition 準拠: 着火直後にランダムな微小水平速度(0.02)＋上向き跳ね(0.2)
        const angle = Math.random() * Math.PI * 2;
        const tnt = {
            x: wx + 0.5,
            y: wy,
            z: wz + 0.5,
            prevX: wx + 0.5,
            prevY: wy,
            prevZ: wz + 0.5,
            vx: -Math.sin(angle) * 0.02,
            vy: 0.2,
            vz: -Math.cos(angle) * 0.02,
            onGround: false,
            fuse: Math.max(1, fuseTicks | 0),
            prevFuse: Math.max(1, fuseTicks | 0),
            baseMats: mats,
            isWhite: false,
            lastLightCell: lightCell,
            mesh
        };
        primedTnts.push(tnt);
        return tnt;
    }

    /**
     * 周囲の爆発から着火済み TNT へ爆風推進力を加える（TNTキャノン・連鎖飛び散り再現）
     */
    function applyExplosionImpulse(ex, ey, ez, radius) {
        const blastR = Math.max(1.0, radius * 2.0);
        for (let i = 0; i < primedTnts.length; i++) {
            const t = primedTnts[i];
            const dx = t.x - ex;
            const dy = (t.y + 0.5) - ey;
            const dz = t.z - ez;
            const dist = Math.hypot(dx, dy, dz);
            if (dist >= blastR || dist < 1e-4) continue;
            const exposure = 1.0 - (dist / blastR);
            const push = exposure * 1.15;
            t.vx += (dx / dist) * push;
            t.vy += (dy / dist) * push + 0.15 * exposure;
            t.vz += (dz / dist) * push;
            t.onGround = false;
        }
    }

    function stepPrimedTnts() {
        for (let i = primedTnts.length - 1; i >= 0; i--) {
            const t = primedTnts[i];
            const bx = Math.floor(t.x) | 0;
            const bz = Math.floor(t.z) | 0;
            if (!isChunkLoaded(bx >> 4, bz >> 4)) continue;

            t.prevX = t.x;
            t.prevY = t.y;
            t.prevZ = t.z;
            t.prevFuse = t.fuse;

            t.vy -= FALL_GRAVITY;

            // Y軸移動・着地
            const nextY = t.y + t.vy;
            if (!tntCollidesAt(t.x, nextY, t.z)) {
                t.y = nextY;
                t.onGround = false;
            } else {
                if (t.vy < 0) {
                    t.y = Math.floor(t.y);
                    t.onGround = true;
                }
                t.vy = 0;
            }

            // X軸移動
            const nextX = t.x + t.vx;
            if (!tntCollidesAt(nextX, t.y + 0.01, t.z)) {
                t.x = nextX;
            } else {
                t.vx = 0;
            }

            // Z軸移動
            const nextZ = t.z + t.vz;
            if (!tntCollidesAt(t.x, t.y + 0.01, nextZ)) {
                t.z = nextZ;
            } else {
                t.vz = 0;
            }

            t.vx *= FALL_DRAG;
            t.vy *= FALL_DRAG;
            t.vz *= FALL_DRAG;
            if (t.onGround) {
                t.vx *= 0.7;
                t.vz *= 0.7;
                t.vy *= -0.5;
            }

            t.fuse--;
            if (t.fuse <= 0 || t.y < -32) {
                const ex = t.x;
                const ey = t.y + 0.0625;
                const ez = t.z;
                const shouldBoom = (t.fuse <= 0);
                removePrimedTntAt(i);
                if (shouldBoom && typeof onTntExplode === "function") {
                    onTntExplode(ex, ey, ez, 4.0);
                }
                continue;
            }

            if (typeof spawnEffectParticle === "function" && (t.fuse & 1) === 0) {
                spawnEffectParticle("smoke", t.x, t.y + 1.0, t.z, 0, 0.04, 0, 0.8);
            }

            // Java Edition TntRenderer 準拠: 5 ticks 周期で白フラッシュ点滅
            const wantWhite = ((Math.floor(t.fuse / 5) & 1) === 0);
            if (wantWhite !== t.isWhite) {
                t.isWhite = wantWhite;
                t.mesh.material = wantWhite ? _tntWhiteMat : t.baseMats;
            }

            const lightY = Math.max(0, Math.min(chunkHeight - 1, Math.floor(t.y + 0.5)));
            t.lastLightCell = applyLightToGeometry(t.mesh.geometry, Math.floor(t.x) | 0, lightY, Math.floor(t.z) | 0, t.lastLightCell);
        }
    }

    function tick() {
        for (let i = entities.length - 1; i >= 0; i--) {
            const ent = entities[i];
            const bx = Math.floor(ent.x) | 0;
            const bz = Math.floor(ent.z) | 0;

            if (!isChunkLoaded(bx >> 4, bz >> 4)) continue;

            ent.prevY = ent.y;
            ent.age++;
            ent.vy -= FALL_GRAVITY;
            ent.y += ent.vy;
            ent.vy *= FALL_DRAG;

            // 奈落または上限時間超過で消滅
            if (ent.y < -16 || ent.age > MAX_FALL_AGE_TICKS) {
                removeEntityAt(i);
                continue;
            }

            // 1Tickで複数マス落ちた場合でも薄い1マス床をすり抜けないよう上から順に走査
            const topCheckY = Math.floor(ent.prevY) | 0;
            const botCheckY = Math.floor(ent.y) | 0;
            let landed = false;

            for (let cy = topCheckY; cy >= botCheckY; cy--) {
                if (cy < 0) break;
                if (cy >= chunkHeight) continue;

                if (isTransitCell(bx, cy, bz)) {
                    landEntity(i, bx, cy + 1, bz);
                    landed = true;
                    break;
                }

                const cellRaw = getWorldRawLoaded(bx, cy, bz);
                if (cellRaw < 0) continue;

                const cellId = getRawBlockId(cellRaw);
                if (!isPassableForFallingEntity(cellId)) {
                    const surfH = getLandingSurfaceHeight(cellRaw);
                    if (ent.y <= cy + surfH) {
                        const landY = surfH < 1.0 ? cy : (cy + 1);
                        landEntity(i, bx, landY, bz);
                        landed = true;
                        break;
                    }
                }
            }

            if (landed) continue;

            const lightY = Math.max(0, Math.min(chunkHeight - 1, Math.floor(ent.y + 0.5)));
            ent.lastLightCell = applyLightToGeometry(ent.mesh.geometry, bx, lightY, bz, ent.lastLightCell);
        }
        stepPrimedTnts();
    }

    function updateRenderInterpolation(alpha) {
        const a = alpha < 0 ? 0 : (alpha > 1 ? 1 : alpha);
        for (let i = 0; i < entities.length; i++) {
            const ent = entities[i];
            if (!ent.mesh) continue;
            const renderY = ent.prevY + (ent.y - ent.prevY) * a;
            ent.mesh.position.set(ent.x, renderY + 0.5, ent.z);
        }
        for (let i = 0; i < primedTnts.length; i++) {
            const t = primedTnts[i];
            if (!t.mesh) continue;
            const rx = t.prevX + (t.x - t.prevX) * a;
            const ry = t.prevY + (t.y - t.prevY) * a;
            const rz = t.prevZ + (t.z - t.prevZ) * a;
            t.mesh.position.set(rx, ry + 0.5, rz);

            // Java Edition TntRenderer 準拠: 残り 10 ticks 以下で爆発直前に膨張
            const remFuse = t.prevFuse + (t.fuse - t.prevFuse) * a;
            if (remFuse < 10.0) {
                let f = 1.0 - (remFuse / 10.0);
                if (f < 0) f = 0;
                if (f > 1) f = 1;
                f *= f;
                f *= f;
                const sc = 1.0 + f * 0.3;
                t.mesh.scale.set(sc, sc, sc);
            } else {
                t.mesh.scale.set(1, 1, 1);
            }
        }
    }

    function clear() {
        for (let i = entities.length - 1; i >= 0; i--) {
            removeEntityAt(i);
        }
        for (let i = primedTnts.length - 1; i >= 0; i--) {
            removePrimedTntAt(i);
        }
    }

    function exportState() {
        const falling = [];
        for (let i = 0; i < entities.length; i++) {
            const e = entities[i];
            const bid = getRawBlockId(e.rawVoxel);
            const meta = getRawLocalState(e.rawVoxel);
            falling.push({
                x: e.x,
                y: e.y,
                z: e.z,
                vy: e.vy,
                age: e.age | 0,
                key: typeof idToKey === "function" ? idToKey(bid) : null,
                meta
            });
        }

        const tnts = [];
        for (let i = 0; i < primedTnts.length; i++) {
            const t = primedTnts[i];
            tnts.push({
                x: t.x,
                y: t.y,
                z: t.z,
                vx: t.vx,
                vy: t.vy,
                vz: t.vz,
                onGround: !!t.onGround,
                fuse: t.fuse | 0
            });
        }

        return { falling, tnts };
    }

    function importState(savedState) {
        clear();
        if (!savedState || typeof savedState !== "object") return;

        if (Array.isArray(savedState.falling)) {
            for (let i = 0; i < savedState.falling.length; i++) {
                const s = savedState.falling[i];
                if (!s || !Number.isFinite(s.x) || !Number.isFinite(s.y) || !Number.isFinite(s.z)) continue;
                let rawVoxel = 0;
                if (typeof s.key === "string" && typeof keyToId === "function") {
                    const resolvedId = keyToId(s.key);
                    if (resolvedId <= 0) continue;
                    rawVoxel = packRawBlock(resolvedId, (s.meta | 0));
                } else {
                    rawVoxel = (s.rawVoxel | 0) & 0xFFFF;
                }
                const blockId = getRawBlockId(rawVoxel);
                const meta = getRawLocalState(rawVoxel);
                const mats = getBlockMaterialsFast(blockId, meta);
                if (!mats) continue;

                const bx = Math.floor(s.x) | 0;
                const by = Math.max(0, Math.min(chunkHeight - 1, Math.floor(s.y + 0.5)));
                const bz = Math.floor(s.z) | 0;
                const cfg = blockConfigFastArray[blockId];
                let isCustomGeom = false;
                let geom = null;
                if (cfg && cfg.geometryType && cfg.geometryType !== "cube") {
                    geom = createFallingCustomGeometry(blockId, meta, cfg);
                    isCustomGeom = !!geom;
                }
                if (!geom) geom = acquireBoxGeometry();
                const lightCell = applyLightToGeometry(geom, bx, by, bz, -1);

                const mesh = new THREE.Mesh(geom, mats);
                mesh.position.set(s.x, s.y + 0.5, s.z);
                mesh.frustumCulled = true;
                scene.add(mesh);

                entities.push({
                    x: s.x,
                    y: s.y,
                    prevY: s.y,
                    startY: s.y,
                    z: s.z,
                    vy: Number.isFinite(s.vy) ? s.vy : 0,
                    age: Number.isFinite(s.age) ? Math.max(0, s.age | 0) : 0,
                    rawVoxel,
                    blockId,
                    isCustomGeom,
                    lastLightCell: lightCell,
                    mesh
                });
            }
        }

        if (blockTypes.TNT && Array.isArray(savedState.tnts)) {
            const baseMats = getBlockMaterialsFast(blockTypes.TNT, 0);
            if (baseMats) {
                for (let i = 0; i < savedState.tnts.length && primedTnts.length < 64; i++) {
                    const s = savedState.tnts[i];
                    if (!s || !Number.isFinite(s.x) || !Number.isFinite(s.y) || !Number.isFinite(s.z)) continue;
                    const fuse = Math.max(1, Number.isFinite(s.fuse) ? (s.fuse | 0) : 80);
                    const isWhite = ((Math.floor(fuse / 5) & 1) === 0);

                    const bx = Math.floor(s.x) | 0;
                    const by = Math.max(0, Math.min(chunkHeight - 1, Math.floor(s.y + 0.5)));
                    const bz = Math.floor(s.z) | 0;
                    const geom = acquireBoxGeometry();
                    const lightCell = applyLightToGeometry(geom, bx, by, bz, -1);

                    const mesh = new THREE.Mesh(geom, isWhite ? _tntWhiteMat : baseMats);
                    mesh.position.set(s.x, s.y + 0.5, s.z);
                    mesh.frustumCulled = true;
                    scene.add(mesh);

                    primedTnts.push({
                        x: s.x,
                        y: s.y,
                        z: s.z,
                        prevX: s.x,
                        prevY: s.y,
                        prevZ: s.z,
                        vx: Number.isFinite(s.vx) ? s.vx : 0,
                        vy: Number.isFinite(s.vy) ? s.vy : 0,
                        vz: Number.isFinite(s.vz) ? s.vz : 0,
                        onGround: !!s.onGround,
                        fuse,
                        prevFuse: fuse,
                        baseMats,
                        isWhite,
                        lastLightCell: lightCell,
                        mesh
                    });
                }
            }
        }
    }

    return {
        get count() { return entities.length + primedTnts.length; },
        canFallThrough,
        scheduleCheck,
        spawn,
        spawnPrimedTnt,
        applyExplosionImpulse,
        tick,
        updateRenderInterpolation,
        exportState,
        importState,
        clear
    };
}