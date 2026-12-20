"use strict";
import { getRawBlockId, getRawLocalState } from '../blockstate.js';

/* ======================================================
   【爆発・TNT着火エンジン】(world/explosion_engine.js)
   - Minecraft Java Edition Explosion#explode 完全準拠
   - 16x16x16 格子表面 1,352 本の爆破耐性レイキャスト（方向ベクトル事前計算・ゼロGC）
   - TNT 誘爆連鎖 (10〜30 ticks 短縮導火線) ＆ 着火済み TNT 吹き飛ばし
   - 壁遮蔽3点サンプリングによるプレイヤー爆風ダメージ減衰
   ====================================================== */

const EXPLOSION_STEP = 0.3;
const EXPLOSION_AIR_ATTEN = 0.225;
const EXPLOSION_RAY_COUNT = 1352; // 16^3 - 14^3
const EXPLOSION_RAY_STEPS = (() => {
    const arr = new Float32Array(EXPLOSION_RAY_COUNT * 3);
    let p = 0;
    for (let gx = 0; gx < 16; gx++) {
        for (let gy = 0; gy < 16; gy++) {
            for (let gz = 0; gz < 16; gz++) {
                if (gx !== 0 && gx !== 15 && gy !== 0 && gy !== 15 && gz !== 0 && gz !== 15) continue;
                const dx = (gx / 15.0) * 2.0 - 1.0;
                const dy = (gy / 15.0) * 2.0 - 1.0;
                const dz = (gz / 15.0) * 2.0 - 1.0;
                const invLen = EXPLOSION_STEP / Math.hypot(dx, dy, dz);
                arr[p++] = dx * invLen;
                arr[p++] = dy * invLen;
                arr[p++] = dz * invLen;
            }
        }
    }
    return arr;
})();

const MAX_EXPLOSION_BLOCKS = 4096;

export function createExplosionEngine(deps) {
    const {
        chunkHeight = 256,
        bedrockLevel = 0,
        blockTypes,
        isOpaqueBlock,
        blockConfigFastArray,
        encodeWorldBlockKey,
        getWorldRawLoaded,
        getWorldBlockIdLoaded,
        setWorldBlock,
        getGameMode,
        survivalModeValue,
        getLootTableEngine,
        getItemEntityManager,
        getFallingBlockManager,
        getEntityManager,
        getPlayer,
        damagePlayerFromMob,
        spawnEffectParticle,
        getSoundEngine = null
    } = deps;

    function getBlastResistance(bid) {
        if (bid === blockTypes.BEDROCK) return 3600000.0;
        if (bid === blockTypes.WATER || bid === blockTypes.LAVA) return 100.0;
        const cfg = blockConfigFastArray[bid];
        if (!cfg) return 0.0;
        if (typeof cfg.blastResistance === "number") return cfg.blastResistance;
        if (typeof cfg.hardness === "number" && cfg.hardness < 0) return 3600000.0;
        const n = cfg.name || "";
        if (
            n === "stone" || n === "cobblestone" || n === "cobblestone_mossy" ||
            n === "brick" || n === "redstone_block" ||
            n.includes("stone_stairs") || n.includes("stone_slab") || n.includes("brick_slab")
        ) return 6.0;
        if (n === "furnace" || n.endsWith("_ore") || n.includes("plank") || n.includes("fence")) return 3.0;
        if (cfg.isLog || n === "chest" || n === "crafting_table") return 2.5;
        if (n === "sandstone" || n.includes("wool")) return 0.8;
        if (n === "dirt" || n === "grass_block" || n === "sand" || n === "gravel") return 0.5;
        if (n.includes("leaves") || n.includes("glass")) return 0.25;
        if (cfg.hardness === 0) return 0.0;
        return Math.max(0.0, (typeof cfg.hardness === "number" ? cfg.hardness : 1.0) * 1.5);
    }

    function igniteTntBlock(bx, by, bz, fuseTicks = 80) {
        if (!blockTypes.TNT || by < 0 || by >= chunkHeight) return false;
        if (getWorldBlockIdLoaded(bx, by, bz) !== blockTypes.TNT) return false;
        if (!setWorldBlock(bx, by, bz, blockTypes.SKY)) return false;
        const fbm = getFallingBlockManager();
        if (fbm) fbm.spawnPrimedTnt(bx, by, bz, fuseTicks);
        const se = typeof getSoundEngine === "function" ? getSoundEngine() : null;
        if (se) se.play("entity.tnt.primed", { x: bx + 0.5, y: by + 0.5, z: bz + 0.5 });
        return true;
    }

    // 爆発ごとの破壊ブロック一時保持バッファ（完全ゼロGC）
    const _destroyVisited = new Set();
    const _destroyX = new Int32Array(MAX_EXPLOSION_BLOCKS);
    const _destroyY = new Int32Array(MAX_EXPLOSION_BLOCKS);
    const _destroyZ = new Int32Array(MAX_EXPLOSION_BLOCKS);
    const _destroyId = new Uint16Array(MAX_EXPLOSION_BLOCKS);
    const _destroyMeta = new Uint16Array(MAX_EXPLOSION_BLOCKS);

    function triggerExplosion(ex, ey, ez, power, sourceName) {
        const radius = Math.max(1.5, power || 3.0);
        const se = typeof getSoundEngine === "function" ? getSoundEngine() : null;
        if (se) se.play("entity.generic.explode", { x: ex, y: ey, z: ez });

        // 1. 事前計算済み 1,352 本レイキャスト（3重ループ・Math.hypot・一時オブジェクト生成ゼロ）
        _destroyVisited.clear();
        let destroyCount = 0;
        const rayLen3 = EXPLOSION_RAY_STEPS.length;

        for (let rIdx = 0; rIdx < rayLen3; rIdx += 3) {
            const dx = EXPLOSION_RAY_STEPS[rIdx];
            const dy = EXPLOSION_RAY_STEPS[rIdx + 1];
            const dz = EXPLOSION_RAY_STEPS[rIdx + 2];

            let energy = radius * (0.7 + Math.random() * 0.6);
            let rx = ex, ry = ey, rz = ez;

            while (energy > 0.0) {
                const bx = Math.floor(rx);
                const by = Math.floor(ry);
                const bz = Math.floor(rz);
                if (by < 0 || by >= chunkHeight) break;

                const raw = getWorldRawLoaded(bx, by, bz);
                if (raw < 0) break;

                if (raw > 0) {
                    const bid = getRawBlockId(raw);
                    const res = getBlastResistance(bid);
                    energy -= (res + 0.3) * EXPLOSION_STEP;

                    if (
                        energy > 0.0 &&
                        by > bedrockLevel &&
                        bid !== blockTypes.BEDROCK &&
                        bid !== blockTypes.WATER &&
                        bid !== blockTypes.LAVA &&
                        destroyCount < MAX_EXPLOSION_BLOCKS
                    ) {
                        const wKey = encodeWorldBlockKey(bx, by, bz);
                        if (!_destroyVisited.has(wKey)) {
                            _destroyVisited.add(wKey);
                            _destroyX[destroyCount] = bx;
                            _destroyY[destroyCount] = by;
                            _destroyZ[destroyCount] = bz;
                            _destroyId[destroyCount] = bid;
                            _destroyMeta[destroyCount] = getRawLocalState(raw);
                            destroyCount++;
                        }
                    }
                }

                rx += dx;
                ry += dy;
                rz += dz;
                energy -= EXPLOSION_AIR_ATTEN;
            }
        }

        // 2. 破壊確定（TNT は誘爆して 10〜30 ticks の短縮導火線で飛散）
        const isSurvival = (getGameMode() === survivalModeValue);
        const dropChance = 1.0 / radius;
        const lootEngine = getLootTableEngine();
        const itemMgr = getItemEntityManager();

        for (let i = 0; i < destroyCount; i++) {
            const bx = _destroyX[i];
            const by = _destroyY[i];
            const bz = _destroyZ[i];
            const bid = _destroyId[i];

            if (blockTypes.TNT && bid === blockTypes.TNT) {
                const chainFuse = 10 + ((Math.random() * 20) | 0);
                igniteTntBlock(bx, by, bz, chainFuse);
                continue;
            }
            if (isSurvival && Math.random() < dropChance && lootEngine && itemMgr) {
                const drops = lootEngine.resolveBlockDrops(bid, _destroyMeta[i]);
                for (let d = 0; d < drops.length; d++) {
                    itemMgr.spawnBlockDrop(drops[d].blockId, bx, by, bz, drops[d].count);
                }
            }
            setWorldBlock(bx, by, bz, blockTypes.SKY);
        }
        _destroyVisited.clear();

        // 3. 爆煙パーティクル
        if (typeof spawnEffectParticle === "function") {
            for (let i = 0; i < 36; i++) {
                spawnEffectParticle(
                    "smoke",
                    ex + (Math.random() - 0.5) * radius * 1.4,
                    ey + (Math.random() - 0.5) * radius * 1.2,
                    ez + (Math.random() - 0.5) * radius * 1.4,
                    (Math.random() - 0.5) * 0.25,
                    0.06 + Math.random() * 0.16,
                    (Math.random() - 0.5) * 0.25,
                    1.6
                );
            }
        }

        // 4. 周囲の着火済み TNT・モブ・プレイヤーへの爆風とダメージ
        const blastRadius = radius * 2.0;
        const fbm = getFallingBlockManager();
        if (fbm) fbm.applyExplosionImpulse(ex, ey, ez, radius);

        const entMgr = getEntityManager();
        if (entMgr) entMgr.damageEntitiesInRadius(ex, ey, ez, blastRadius, Math.round(radius * 7.5));

        const player = getPlayer();
        if (player) {
            const pdx = player.position.x - ex;
            const pdy = (player.position.y + 0.9) - ey;
            const pdz = player.position.z - ez;
            const pDist = Math.hypot(pdx, pdy, pdz);
            if (pDist < blastRadius) {
                const sampleHeights = [0.25, 0.9, 1.55];
                let clearRays = 0;
                for (let s = 0; s < sampleHeights.length; s++) {
                    const tx = player.position.x - ex;
                    const ty = (player.position.y + sampleHeights[s]) - ey;
                    const tz = player.position.z - ez;
                    const dist = Math.hypot(tx, ty, tz);
                    if (dist < 0.2) { clearRays++; continue; }
                    const steps = Math.min(24, Math.ceil(dist * 3));
                    let blocked = false;
                    for (let k = 1; k < steps; k++) {
                        const f = k / steps;
                        const bid = getWorldBlockIdLoaded(
                            Math.floor(ex + tx * f),
                            Math.floor(ey + ty * f),
                            Math.floor(ez + tz * f)
                        );
                        if (bid > 0 && isOpaqueBlock[bid] === 1) {
                            blocked = true;
                            break;
                        }
                    }
                    if (!blocked) clearRays++;
                }

                const exposure = clearRays / sampleHeights.length;
                const distRatio = 1.0 - (pDist / blastRadius);
                const impact = distRatio * (0.15 + 0.85 * exposure);
                const dmg = Math.max(1, Math.round((impact * impact + impact) * 7.0 * radius + 1));
                damagePlayerFromMob(dmg, pdx, pdz, `${sourceName || "Creeper"} の爆発`);
                if (isSurvival) {
                    player.velocity.y = Math.max(player.velocity.y, (0.3 + impact * 0.4) * (0.3 + 0.7 * exposure));
                    player.onGround = false;
                }
            }
        }
    }

    return {
        igniteTntBlock,
        triggerExplosion
    };
}