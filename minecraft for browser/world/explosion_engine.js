"use strict";
import { getRawBlockId, getRawLocalState } from '../blockstate.js';

/* ======================================================
   【爆発・TNT着火エンジン】(world/explosion_engine.js)
   - Minecraft Java Edition Explosion#explode 完全準拠
   - 16x16x16 格子表面 1,352 本の爆破耐性レイキャスト
   - TNT 誘爆連鎖 (10〜30 ticks 短縮導火線) ＆ 着火済み TNT 吹き飛ばし
   - 壁遮蔽3点サンプリングによるプレイヤー爆風ダメージ減衰
   ====================================================== */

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
        spawnEffectParticle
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
        return true;
    }

    function triggerExplosion(ex, ey, ez, power, sourceName) {
        const radius = Math.max(1.5, power || 3.0);

        // 1. 16x16x16 格子表面 1,352 本レイキャスト
        const toDestroy = new Map();
        const STEP = 0.3;
        const AIR_ATTEN = 0.225;

        for (let gx = 0; gx < 16; gx++) {
            for (let gy = 0; gy < 16; gy++) {
                for (let gz = 0; gz < 16; gz++) {
                    if (gx !== 0 && gx !== 15 && gy !== 0 && gy !== 15 && gz !== 0 && gz !== 15) continue;

                    let dx = (gx / 15.0) * 2.0 - 1.0;
                    let dy = (gy / 15.0) * 2.0 - 1.0;
                    let dz = (gz / 15.0) * 2.0 - 1.0;
                    const invLen = STEP / Math.hypot(dx, dy, dz);
                    dx *= invLen;
                    dy *= invLen;
                    dz *= invLen;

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
                            energy -= (res + 0.3) * STEP;

                            if (
                                energy > 0.0 &&
                                by > bedrockLevel &&
                                bid !== blockTypes.BEDROCK &&
                                bid !== blockTypes.WATER &&
                                bid !== blockTypes.LAVA
                            ) {
                                const wKey = encodeWorldBlockKey(bx, by, bz);
                                if (!toDestroy.has(wKey)) {
                                    toDestroy.set(wKey, { bx, by, bz, bid, meta: getRawLocalState(raw) });
                                }
                            }
                        }

                        rx += dx;
                        ry += dy;
                        rz += dz;
                        energy -= AIR_ATTEN;
                    }
                }
            }
        }

        // 2. 破壊確定（TNT は誘爆して 10〜30 ticks の短縮導火線で飛散）
        const isSurvival = (getGameMode() === survivalModeValue);
        const dropChance = 1.0 / radius;
        const lootEngine = getLootTableEngine();
        const itemMgr = getItemEntityManager();

        for (const item of toDestroy.values()) {
            if (blockTypes.TNT && item.bid === blockTypes.TNT) {
                const chainFuse = 10 + ((Math.random() * 20) | 0);
                igniteTntBlock(item.bx, item.by, item.bz, chainFuse);
                continue;
            }
            if (isSurvival && Math.random() < dropChance && lootEngine && itemMgr) {
                const drops = lootEngine.resolveBlockDrops(item.bid, item.meta);
                for (let d = 0; d < drops.length; d++) {
                    itemMgr.spawnBlockDrop(drops[d].blockId, item.bx, item.by, item.bz, drops[d].count);
                }
            }
            setWorldBlock(item.bx, item.by, item.bz, blockTypes.SKY);
        }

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