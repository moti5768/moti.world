"use strict";
import * as THREE from '../build/three.module.js';
import {
    getBlockStateProp,
    setBlockStateProp,
    hasBlockStateProp,
    getTransformMeta,
    getRawBlockId,
    getRawLocalState,
    packRawBlock
} from '../blockstate.js';
import {
    getBlockConfiguration,
    getCollisionBoxesReadOnly,
    calculatePlacementMeta,
    canPlaceBlockAt,
    applyRotationToCollisionBox,
    keyToId
} from '../blocks.js';
import { GAME_MODES } from '../entities/player_data.js';
import { getMobDefinition } from '../entities/mob_registry.js';
import {
    createMinecraftBreakParticles,
    spawnBlockCrackParticle,
    spawnEffectParticle
} from '../particles.js';
import { addChatMessage } from './input_controller.js';

/* ======================================================
   【ブロック設置・破壊・採掘・戦闘・バケツ/火打石操作エンジン】(core/block_interaction.js)
   - サバイバル硬度ベース採掘＆10段階ひび割れステートマシン
   - Java Edition 準拠の適正ツール・採掘ティア・ハサミ/剣ボーナス
   - ブロック設置（スラブ合体・プレイヤー/モブ衝突干渉・スニーク足元制限）
   - 空/水/溶岩バケツ・火打石と打ち金・スポーンエッグ・モブ攻撃＆右クリック操作
   ====================================================== */

const ENTITY_ATTACK_RANGE = 4.5;

export function createBlockInteraction(deps) {
    const {
        chunkHeight = 256,
        blockInteractRange = 9,
        blockTypes,
        blockConfigFastArray,
        player,
        camera,
        ChunkSaveManager,
        lightDirtySet,
        getVoxelAtWorld,
        getVoxelHash,
        getWorldRawLoaded,
        getWorldBlockIdLoaded,
        getConnectionMask,
        getBlockLightOpacity,
        getPlayerAABB,
        raycastVoxel,
        setWorldBlock,
        updateLightAtBlockChange,
        updateNeighborBlockStates,
        notifyNeighborsPP,
        notifyNeighborsNC,
        checkFallingBlocksNear,
        updateAffectedChunks,
        updateTargetBlockDisplay,
        stopInteraction,
        addPlayerExhaustion,
        trySleepAtBed,
        igniteTntBlock,
        getActiveBlockType,
        getSelectedHotbarIndex,
        getSneakActive,
        getFlightMode,
        getDashActive,
        getWasUnderwater,
        getWasInLava,
        getIsPaused,
        getIsInventoryOpen,
        getIsContainerOpen,
        getPlayerData,
        getFirstPersonHand,
        getInventoryUI,
        getContainerUI,
        getMiningOverlay,
        getLootTableEngine,
        getEntityManager,
        getItemEntityManager,
        getBlockEntityManager,
        getTickScheduler,
        getRedstoneEngine,
        getFluidEngine,
        getFlameEngine,
        getMinecartManager = null,
        growFeature = null
    } = deps;

    // ゼロGC用の再利用オブジェクト群
    const _camDir = new THREE.Vector3();
    const _center = new THREE.Vector3();
    const _workBox3 = new THREE.Box3();
    const _placeRotatedBox = new THREE.Box3();
    const _interactBaseVec = new THREE.Vector3();
    const _interactTargetVec = new THREE.Vector3();
    const _replaceUpNormal = new THREE.Vector3(0, 1, 0);
    const _placementResult = {
        bx: 0,
        by: 0,
        bz: 0,
        replacingBase: false,
        effectiveNormal: null
    };

    const _getBlockIdForPlacement = (wx, wy, wz) => getVoxelAtWorld(wx, wy, wz, false);
    const _getRawForPlacement = (wx, wy, wz) => getVoxelAtWorld(wx, wy, wz, true);
    const _placeHookCtx = {
        x: 0,
        y: 0,
        z: 0,
        blockId: 0,
        state: 0,
        getBlockId: _getBlockIdForPlacement,
        getRaw: _getRawForPlacement,
        getLightOpacity: getBlockLightOpacity
    };

    // 連続設置ガード＆サバイバル採掘ステートマシン
    let lastPlacedKey = null;
    let isMiningHeld = false;
    let miningCooldown = 0;
    const miningState = {
        active: false,
        x: 0,
        y: 0,
        z: 0,
        blockId: 0,
        progress: 0,
        swingTimer: 0,
        particleTimer: 0
    };

    function resetMiningState() {
        miningState.active = false;
        miningState.progress = 0;
        miningState.swingTimer = 0;
        miningState.particleTimer = 0;
        const overlay = getMiningOverlay();
        if (overlay) overlay.hide();
    }

    function setMiningHeld(active) {
        isMiningHeld = !!active;
        if (!isMiningHeld) {
            resetMiningState();
        }
    }

    function clearLastPlaced() {
        lastPlacedKey = null;
    }

    function resetLastPlacedIfOnGround() {
        if (player && (player.onGround || getFlightMode())) {
            lastPlacedKey = null;
        }
    }

    function resetAll() {
        resetMiningState();
        isMiningHeld = false;
        miningCooldown = 0;
        lastPlacedKey = null;
    }

    function blockIntersectsPlayer(blockPos, playerAABB, tolerance = 0.01, blockId = null, meta = 0) {
        const bx = blockPos.x;
        const by = blockPos.y;
        const bz = blockPos.z;

        if (blockId !== null) {
            const cfg = getBlockConfiguration(blockId);
            if (!cfg || cfg.collision === false) return false;

            const geomType = cfg.geometryType || "cube";
            const boxes = getCollisionBoxesReadOnly(geomType, meta);
            const tMeta = getTransformMeta(blockId, meta);

            for (let i = 0; i < boxes.length; i++) {
                let box = boxes[i];
                if (tMeta !== 0) {
                    applyRotationToCollisionBox(box, tMeta, _placeRotatedBox);
                    box = _placeRotatedBox;
                }

                if (
                    playerAABB.min.x < bx + box.max.x - tolerance &&
                    playerAABB.max.x > bx + box.min.x + tolerance &&
                    playerAABB.min.y < by + box.max.y - tolerance &&
                    playerAABB.max.y > by + box.min.y + tolerance &&
                    playerAABB.min.z < bz + box.max.z - tolerance &&
                    playerAABB.max.z > bz + box.min.z + tolerance
                ) {
                    return true;
                }
            }
            return false;
        }

        return (
            playerAABB.min.x < bx + 1 - tolerance &&
            playerAABB.max.x > bx + tolerance &&
            playerAABB.min.y < by + 1 - tolerance &&
            playerAABB.max.y > by + tolerance &&
            playerAABB.min.z < bz + 1 - tolerance &&
            playerAABB.max.z > bz + tolerance
        );
    }

    function blockIntersectsAnyMob(blockPos, tolerance = 0.001, blockId = null, meta = 0) {
        const bx = blockPos.x;
        const by = blockPos.y;
        const bz = blockPos.z;
        const entMgr = getEntityManager();

        if (blockId !== null) {
            const cfg = getBlockConfiguration(blockId);
            if (!cfg || cfg.collision === false) return false;

            const geomType = cfg.geometryType || "cube";
            const boxes = getCollisionBoxesReadOnly(geomType, meta);
            const tMeta = getTransformMeta(blockId, meta);

            for (let i = 0; i < boxes.length; i++) {
                let box = boxes[i];
                if (tMeta !== 0) {
                    applyRotationToCollisionBox(box, tMeta, _placeRotatedBox);
                    box = _placeRotatedBox;
                }

                const minX = bx + box.min.x + tolerance;
                const maxX = bx + box.max.x - tolerance;
                const minY = by + box.min.y + tolerance;
                const maxY = by + box.max.y - tolerance;
                const minZ = bz + box.min.z + tolerance;
                const maxZ = bz + box.max.z - tolerance;
                if (minX >= maxX || minY >= maxY || minZ >= maxZ) continue;

                if (entMgr.isAnyEntityInBox(minX, minY, minZ, maxX, maxY, maxZ)) {
                    return true;
                }
            }
            return false;
        }

        return entMgr.isAnyEntityInBox(
            bx + tolerance,
            by + tolerance,
            bz + tolerance,
            bx + 1 - tolerance,
            by + 1 - tolerance,
            bz + 1 - tolerance
        );
    }

    function isReplaceableBlock(raw, blockId, cfg) {
        if (!cfg || blockId === blockTypes.SKY) return true;
        if (cfg.geometryType === "water") return true;
        // Java Edition SnowLayerBlock#canBeReplaced 準拠: layers === 1 のみ上書き可能
        if (cfg.isSnowLayer === true && hasBlockStateProp(blockId, "layers")) {
            return (getBlockStateProp(blockId, getRawLocalState(raw), "layers") | 0) <= 1;
        }
        return cfg.overwrite === true;
    }

    function resolvePlacementTarget(base, target, rawNormal) {
        const baseX = Math.floor(base.x);
        const baseY = Math.floor(base.y);
        const baseZ = Math.floor(base.z);

        const baseRaw = getVoxelAtWorld(baseX, baseY, baseZ, true);
        const baseId = getRawBlockId(baseRaw);
        const baseCfg = getBlockConfiguration(baseId);

        if (baseId !== blockTypes.SKY && isReplaceableBlock(baseRaw, baseId, baseCfg)) {
            _placementResult.bx = baseX;
            _placementResult.by = baseY;
            _placementResult.bz = baseZ;
            _placementResult.replacingBase = true;
            _placementResult.effectiveNormal = (baseCfg.geometryType === "cross" || baseCfg.isSnowLayer === true)
                ? _replaceUpNormal
                : rawNormal;
            return _placementResult;
        }

        _placementResult.bx = Math.floor(target.x);
        _placementResult.by = Math.floor(target.y);
        _placementResult.bz = Math.floor(target.z);
        _placementResult.replacingBase = false;
        _placementResult.effectiveNormal = rawNormal;
        return _placementResult;
    }

    /**
      * Java Edition BlockBehaviour / BlockTags 準拠の適正ツール・必要ティア判定
      * - ブロック定義の harvestTool / requiresTool / minToolTier を最優先（新ブロック追加時の拡張性確保）
      */
    function getBlockHarvestRule(bCfg) {
        if (!bCfg) return { tool: null, requiresTool: false, minTier: 0 };

        if (bCfg.harvestTool !== undefined || bCfg.requiresTool !== undefined || bCfg.minToolTier !== undefined) {
            return {
                tool: bCfg.harvestTool ?? null,
                requiresTool: bCfg.requiresTool === true,
                minTier: bCfg.minToolTier ?? 0
            };
        }

        const n = bCfg.name || "";

        if (n === "obsidian") {
            return { tool: "pickaxe", requiresTool: true, minTier: 3 }; // ダイヤピッケル以上
        }
        if (n === "gold_ore" || n === "redstone_ore" || n === "emerald_ore" || n === "diamond_ore") {
            return { tool: "pickaxe", requiresTool: true, minTier: 2 }; // 鉄ピッケル以上
        }
        if (n === "iron_ore" || n === "lapis_ore") {
            return { tool: "pickaxe", requiresTool: true, minTier: 1 }; // 石ピッケル以上
        }
        if (
            n === "stone" || n === "cobblestone" || n === "cobblestone_mossy" ||
            n === "coal_ore" || n === "sandstone" || n === "brick" || n === "furnace" ||
            n === "redstone_block" || n.includes("stone_stairs") || n.includes("stone_slab") ||
            n.includes("brick_slab") || n.includes("piston") || n.includes("observer") ||
            n === "stone_pressure_plate" || n === "stone_button"
        ) {
            return { tool: "pickaxe", requiresTool: true, minTier: 0 }; // 木ピッケル以上
        }
        if (n === "glowstone") {
            return { tool: "pickaxe", requiresTool: false, minTier: 0 };
        }
        // 葉・羊毛・ツタ・苗木を木材(oak/birch)判定より先に評価して誤マッチを防止
        if (bCfg.geometryType === "leaves" || n.includes("leaves") || n.includes("wool") || n === "vine") {
            return { tool: "shears", requiresTool: false, minTier: 0 };
        }
        if (n.includes("sapling")) {
            return { tool: null, requiresTool: false, minTier: 0 };
        }
        if (
            bCfg.isLog || n.includes("plank") || n.includes("oak") || n.includes("birch") ||
            n === "chest" || n === "crafting_table" || n === "ladder" || n.includes("mushroom_block")
        ) {
            return { tool: "axe", requiresTool: false, minTier: 0 };
        }
        if (n === "dirt" || n === "grass_block" || n === "farmland" || n === "sand" || n === "gravel" || n === "snow") {
            return { tool: "shovel", requiresTool: false, minTier: 0 };
        }
        return { tool: null, requiresTool: false, minTier: 0 };
    }

    function canHarvestBlockWithTool(bCfg, heldCfg) {
        const rule = getBlockHarvestRule(bCfg);
        if (!rule.requiresTool) return true;
        if (!heldCfg || heldCfg.toolType !== rule.tool) return false;
        return (heldCfg.toolTier ?? 0) >= rule.minTier;
    }

    /**
     * 指定座標のブロックを破壊する共通処理（クリエイティブ即時破壊＆サバイバル採掘完了の共通入口）
     */
    function breakBlockAt(bx, by, bz) {
        if (by < 0 || by >= chunkHeight) return false;
        const cx = bx >> 4, cz = bz >> 4, lx = bx & 15, lz = bz & 15;
        const voxel = ChunkSaveManager.getBlock(cx, cz, lx, by, lz) ?? getVoxelAtWorld(bx, by, bz, true);
        const voxelIdOnly = getRawBlockId(voxel);
        const voxelMeta = getRawLocalState(voxel);
        if (voxelIdOnly === blockTypes.SKY) return false;

        const cfg = getBlockConfiguration(voxelIdOnly);
        if (cfg?.targetblock === false) return false;

        const PlayerData = getPlayerData();
        if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL && cfg && typeof cfg.hardness === "number" && cfg.hardness < 0) {
            return false;
        }

        _center.set(bx + 0.5, by + 0.5, bz + 0.5);
        createMinecraftBreakParticles(_center, voxelIdOnly, 1.0, voxelMeta);
        getFirstPersonHand().triggerSwing();

        const activeBlockType = getActiveBlockType();
        const isSurvival = (PlayerData.data.gameMode === GAME_MODES.SURVIVAL);
        if (isSurvival) {
            addPlayerExhaustion(0.005);
            const heldCfg = blockConfigFastArray[activeBlockType];
            if (cfg?.noDrop !== true && canHarvestBlockWithTool(cfg, heldCfg)) {
                const drops = getLootTableEngine().resolveBlockDrops(voxelIdOnly, voxelMeta, heldCfg);
                const itemMgr = getItemEntityManager();
                for (let i = 0; i < drops.length; i++) {
                    itemMgr.spawnBlockDrop(drops[i].blockId, bx, by, bz, drops[i].count);
                }
            }
            const wearCost = getBlockBreakWearCost(heldCfg, cfg);
            if (wearCost > 0) {
                const wearRes = getInventoryUI().damageSelectedTool(wearCost);
                if (wearRes && wearRes.broken) {
                    addChatMessage(`${heldCfg.name} が壊れました`, "#ffaa55");
                }
            }
        }

        lightDirtySet.clear();
        ChunkSaveManager.setBlock(cx, cz, lx, by, lz, blockTypes.SKY);
        getBlockEntityManager().remove(bx, by, bz);
        updateLightAtBlockChange(bx, by, bz, voxel, blockTypes.SKY, lightDirtySet);

        if (cfg && typeof cfg.onDestroy === "function") {
            cfg.onDestroy({
                x: bx,
                y: by,
                z: bz,
                blockId: voxelIdOnly,
                state: voxelMeta,
                isSurvival,
                getRaw: _getRawForPlacement,
                setBlock: setWorldBlock
            });
        }

        const candidateHash = getVoxelHash(bx, by, bz);
        if (lastPlacedKey === candidateHash) lastPlacedKey = null;

        const tickSched = getTickScheduler();
        const redstone = getRedstoneEngine();
        const fluid = getFluidEngine();
        const flame = getFlameEngine();

        tickSched.cancelAt(bx, by, bz);
        const extraCoords = updateNeighborBlockStates(bx, by, bz);
        notifyNeighborsPP(bx, by, bz, voxel, blockTypes.SKY);
        notifyNeighborsNC(bx, by, bz);
        redstone.onBlockChanged(bx, by, bz, voxel);
        fluid.onBlockChanged(bx, by, bz);
        flame.onBlockChanged(bx, by, bz);
        checkFallingBlocksNear(bx, by, bz);

        updateAffectedChunks({ x: bx, y: by, z: bz }, false, lightDirtySet);

        for (let i = 0; i < extraCoords.length; i++) {
            const pos = extraCoords[i];
            tickSched.cancelAt(pos.x, pos.y, pos.z);
            notifyNeighborsNC(pos.x, pos.y, pos.z);
            redstone.onBlockChanged(pos.x, pos.y, pos.z, pos.oldRaw || 0);
            fluid.onBlockChanged(pos.x, pos.y, pos.z);
            flame.onBlockChanged(pos.x, pos.y, pos.z);
            checkFallingBlocksNear(pos.x, pos.y, pos.z);
            updateAffectedChunks(pos, false, null);
        }

        updateTargetBlockDisplay(true);
        return true;
    }

    /**
     * サバイバルモードの毎フレーム採掘進行（硬度ベース所要時間・ひび割れ10段階・空中/水中ペナルティ）
     */
    function updateSurvivalMining(delta) {
        if (miningCooldown > 0) {
            miningCooldown = Math.max(0, miningCooldown - delta);
        }

        const PlayerData = getPlayerData();
        if (
            !isMiningHeld ||
            getIsPaused() ||
            getIsInventoryOpen() ||
            getIsContainerOpen() ||
            PlayerData.data.gameMode !== GAME_MODES.SURVIVAL
        ) {
            resetMiningState();
            return;
        }

        const miningOverlay = getMiningOverlay();
        if (miningCooldown > 0) {
            miningOverlay.hide();
            return;
        }

        camera.getWorldDirection(_camDir);
        const hit = raycastVoxel(camera.position, _camDir, blockInteractRange, false);
        if (!hit || hit.blockId === blockTypes.SKY) {
            resetMiningState();
            return;
        }

        const cfg = blockConfigFastArray[hit.blockId];
        if (!cfg || cfg.targetblock === false) {
            resetMiningState();
            return;
        }

        if (
            !miningState.active ||
            miningState.x !== hit.x ||
            miningState.y !== hit.y ||
            miningState.z !== hit.z ||
            miningState.blockId !== hit.blockId
        ) {
            miningState.active = true;
            miningState.x = hit.x;
            miningState.y = hit.y;
            miningState.z = hit.z;
            miningState.blockId = hit.blockId;
            miningState.progress = 0;
            miningState.swingTimer = 0;
            miningState.particleTimer = 0;
            getLootTableEngine().prefetchBlockLoot(hit.blockId);
        }

        const hardness = (typeof cfg.hardness === "number") ? cfg.hardness : 1.0;

        if (hardness < 0) {
            miningState.swingTimer -= delta;
            if (miningState.swingTimer <= 0) {
                getFirstPersonHand().triggerSwing();
                miningState.swingTimer = 0.25;
            }
            miningOverlay.hide();
            return;
        }

        if (hardness === 0) {
            breakBlockAt(hit.x, hit.y, hit.z);
            resetMiningState();
            miningCooldown = 0.15;
            return;
        }

        const heldCfg = blockConfigFastArray[getActiveBlockType()];
        const rule = getBlockHarvestRule(cfg);
        const canHarvest = canHarvestBlockWithTool(cfg, heldCfg);

        let speedMult = 1.0;
        if (heldCfg && heldCfg.isShears === true) {
            if (cfg.geometryType === "leaves") speedMult = 15.0;
            else if ((cfg.name || "").includes("wool")) speedMult = 5.0;
            else if (cfg.name === "vine") speedMult = 2.0;
        } else if (rule.tool && heldCfg && heldCfg.toolType === rule.tool) {
            speedMult = heldCfg.miningSpeed || 1.0;
        } else if (heldCfg && heldCfg.toolType === "sword" && cfg.geometryType === "leaves") {
            speedMult = 1.5;
        }

        if (!player.onGround) speedMult *= 0.2;
        if (getWasUnderwater()) speedMult *= 0.2;

        const baseFactor = canHarvest ? 1.5 : 5.0;
        const breakSeconds = Math.max(0.05, (hardness * baseFactor) / speedMult);

        miningState.progress += delta / breakSeconds;

        miningState.swingTimer -= delta;
        if (miningState.swingTimer <= 0) {
            getFirstPersonHand().triggerSwing();
            miningState.swingTimer = 0.22;
        }

        miningState.particleTimer -= delta;
        if (miningState.particleTimer <= 0) {
            spawnBlockCrackParticle(hit.point, hit.normal, hit.blockId, hit.metadata);
            miningState.particleTimer = 0.05;
        }

        if (miningState.progress >= 1.0) {
            breakBlockAt(hit.x, hit.y, hit.z);
            resetMiningState();
            miningCooldown = 0.25;
            return;
        }

        const stage = Math.min(9, Math.floor(miningState.progress * 10));
        miningOverlay.update(hit, stage);
    }

    // Java Edition 準拠のブロック破壊時ツール耐久値消費（弓・火打石・無関係ブロックへのハサミは 0 消費）
    function getBlockBreakWearCost(heldCfg, blockCfg) {
        if (!heldCfg || heldCfg.isTool !== true) return 0;
        const tt = heldCfg.toolType;
        if (heldCfg.isShears === true || tt === "shears") {
            const n = (blockCfg && blockCfg.name) ? blockCfg.name : "";
            return (blockCfg && (blockCfg.geometryType === "leaves" || n.includes("wool") || n === "vine")) ? 1 : 0;
        }
        const blockHardness = (blockCfg && typeof blockCfg.hardness === "number") ? blockCfg.hardness : 1.0;
        if (blockHardness <= 0) return 0;
        if (tt === "sword") return 2;
        if (tt === "pickaxe" || tt === "axe" || tt === "shovel" || tt === "hoe") return 1;
        return 0;
    }

    // Java Edition 準拠の近接攻撃時ツール耐久値消費（剣=1、ピッケル/斧/シャベル/クワ=2、弓/火打石/ハサミ=0）
    function getEntityHitWearCost(heldCfg) {
        if (!heldCfg || heldCfg.isTool !== true) return 0;
        const tt = heldCfg.toolType;
        if (tt === "sword") return 1;
        if (tt === "pickaxe" || tt === "axe" || tt === "shovel" || tt === "hoe") return 2;
        return 0;
    }

    function getHeldAttackDamage() {
        const heldCfg = blockConfigFastArray[getActiveBlockType()];
        if (!heldCfg || heldCfg.isTool !== true) return 1.0;
        if (typeof heldCfg.attackDamage === "number" && heldCfg.attackDamage > 0) {
            return heldCfg.attackDamage;
        }
        return 1.0;
    }

    function tryAttackEntity() {
        const PlayerData = getPlayerData();
        if (PlayerData.data.gameMode === GAME_MODES.SPECTATOR) return false;
        camera.getWorldDirection(_camDir);

        const blockHit = raycastVoxel(camera.position, _camDir, ENTITY_ATTACK_RANGE, false);
        const maxDist = blockHit ? blockHit.distance : ENTITY_ATTACK_RANGE;
        const mcMgr = (typeof getMinecartManager === "function") ? getMinecartManager() : null;
        if (mcMgr) {
            const cartHit = mcMgr.raycastMinecart(camera.position, _camDir, maxDist);
            if (cartHit && cartHit.cart) {
                mcMgr.damageMinecart(cartHit.cart, 40);
                getFirstPersonHand().triggerSwing();
                return true;
            }
        }
        const entMgr = getEntityManager();
        const entHit = entMgr.raycastEntity(camera.position, _camDir, maxDist);
        if (!entHit || !entHit.entity) return false;

        const ent = entHit.entity;
        let damage = getHeldAttackDamage();

        const isCritical = !player.onGround && !getFlightMode() && !getWasUnderwater() && !getWasInLava() && player.velocity.y < -0.05;
        if (isCritical) {
            damage = Math.floor(damage * 1.5) + 1;
        }

        const kbMult = getDashActive() ? 0.65 : 0.42;
        const hitApplied = entMgr.damageEntity(ent, damage, {
            knockbackX: _camDir.x,
            knockbackZ: _camDir.z,
            knockback: kbMult
        });

        getFirstPersonHand().triggerSwing();

        if (hitApplied && PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
            addPlayerExhaustion(0.1);
            const heldCfg = blockConfigFastArray[getActiveBlockType()];
            const wearCost = getEntityHitWearCost(heldCfg);
            if (wearCost > 0) {
                const wearRes = getInventoryUI().damageSelectedTool(wearCost);
                if (wearRes && wearRes.broken) {
                    addChatMessage(`${heldCfg.name} が壊れました`, "#ffaa55");
                }
            }
        }

        return true;
    }

    /**
     * モブへの専用右クリック操作（ハサミ毛刈り / 染料染色 / 火打石クリーパー着火）
     */
    function tryInteractHeldItemWithMob(heldCfg) {
        if (!heldCfg) return false;
        const isMobActionItem = (
            heldCfg.isShears === true ||
            heldCfg.isDye === true ||
            heldCfg.isFlintAndSteel === true ||
            heldCfg.isItemOnly === true ||
            !!heldCfg.plantsCropKey
        );
        if (!isMobActionItem) return false;
        camera.getWorldDirection(_camDir);
        const blockHit = raycastVoxel(camera.position, _camDir, ENTITY_ATTACK_RANGE, false);
        const maxDist = blockHit ? blockHit.distance : ENTITY_ATTACK_RANGE;
        const res = getEntityManager().interactWithEntity(camera.position, _camDir, maxDist, heldCfg);
        if (!res || !res.handled) return false;

        getFirstPersonHand().triggerSwing();
        if (getPlayerData().data.gameMode === GAME_MODES.SURVIVAL) {
            const invUI = getInventoryUI();
            if (res.toolWear > 0) {
                const wearRes = invUI.damageSelectedTool(res.toolWear);
                if (wearRes && wearRes.broken) addChatMessage(`${heldCfg.name} が壊れました`, "#ffaa55");
            }
            if (res.consumeItem) invUI.consumeSelectedSlot(1);
        }
        return true;
    }

    /**
     * スマホタップ用: トロッコ乗降 -> モブ専用操作 -> モブ近接攻撃の順で即座に評価
     */
    function handleTapAttackEntity() {
        if (getPlayerData().data.gameMode === GAME_MODES.SPECTATOR) return false;
        const mcMgr = (typeof getMinecartManager === "function") ? getMinecartManager() : null;
        if (mcMgr) {
            camera.getWorldDirection(_camDir);
            const blkHit = raycastVoxel(camera.position, _camDir, ENTITY_ATTACK_RANGE, false);
            const maxDist = blkHit ? blkHit.distance : ENTITY_ATTACK_RANGE;
            const cartHit = mcMgr.raycastMinecart(camera.position, _camDir, maxDist);
            if (cartHit && cartHit.cart) {
                if (mcMgr.getRidingCart() === cartHit.cart) mcMgr.dismountPlayer();
                else mcMgr.mountPlayer(cartHit.cart);
                getFirstPersonHand().triggerSwing();
                return true;
            }
        }
        const heldCfg = blockConfigFastArray[getActiveBlockType()];
        if (tryInteractHeldItemWithMob(heldCfg)) return true;
        return tryAttackEntity();
    }

    /**
     * 空バケツでの水源・溶岩源汲み取り
     */
    function tryUseEmptyBucket() {
        const heldCfg = blockConfigFastArray[getActiveBlockType()];
        if (!heldCfg || heldCfg.isBucket !== true || heldCfg.bucketFluid !== null) return false;

        const PlayerData = getPlayerData();
        const invUI = getInventoryUI();
        if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
            const heldSlot = invUI.getSelectedSlotItem();
            if (!heldSlot || heldSlot.count <= 0) return false;
        }

        camera.getWorldDirection(_camDir);
        const ox = camera.position.x, oy = camera.position.y, oz = camera.position.z;
        const dx = _camDir.x, dy = _camDir.y, dz = _camDir.z;

        let lastBx = 0x7FFFFFFF, lastBy = 0x7FFFFFFF, lastBz = 0x7FFFFFFF;
        const step = 0.1;
        const maxSteps = Math.ceil(blockInteractRange / step);

        for (let s = 1; s <= maxSteps; s++) {
            const dist = s * step;
            const bx = Math.floor(ox + dx * dist);
            const by = Math.floor(oy + dy * dist);
            const bz = Math.floor(oz + dz * dist);
            if (by < 0 || by >= chunkHeight) continue;
            if (bx === lastBx && by === lastBy && bz === lastBz) continue;
            lastBx = bx; lastBy = by; lastBz = bz;

            const raw = getWorldRawLoaded(bx, by, bz);
            if (raw <= 0) continue;
            const bid = getRawBlockId(raw);

            if (bid === blockTypes.WATER || bid === blockTypes.LAVA) {
                const meta = getRawLocalState(raw);
                if ((meta & 15) !== 0) continue;

                const filledKey = (bid === blockTypes.WATER) ? "WATER_BUCKET" : "LAVA_BUCKET";
                const filledId = keyToId(filledKey);
                if (filledId <= 0) return false;

                if (!setWorldBlock(bx, by, bz, blockTypes.SKY)) return false;

                if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
                    const slotIdx = getSelectedHotbarIndex();
                    const slot = PlayerData.getSlot(slotIdx);
                    if (slot && slot.count === 1) {
                        PlayerData.setSlot(slotIdx, filledKey, 1);
                        invUI.syncFromPlayerData();
                    } else {
                        invUI.consumeSelectedSlot(1);
                        if (!invUI.addPickedBlock(filledId, 1)) {
                            getItemEntityManager().spawnPlayerThrow(filledId, ox, oy, oz, dx, dy, dz, 1);
                        }
                    }
                }
                getFirstPersonHand().triggerSwing();
                return true;
            }

            const cfg = blockConfigFastArray[bid];
            if (cfg && cfg.collision !== false) {
                return false;
            }
        }
        return false;
    }

    function interactWithBlock(action) {
        if (action !== "place" && action !== "destroy") return;
        const PlayerData = getPlayerData();
        if (PlayerData.data.gameMode === GAME_MODES.SPECTATOR) return;

        if (action === "destroy" && tryAttackEntity()) {
            stopInteraction("left");
            stopInteraction("touch");
            return;
        }

        const activeBlockType = getActiveBlockType();
        if (action === "place") {
            const mcMgr = (typeof getMinecartManager === "function") ? getMinecartManager() : null;
            if (mcMgr) {
                camera.getWorldDirection(_camDir);
                const blkHitForCart = raycastVoxel(camera.position, _camDir, ENTITY_ATTACK_RANGE, false);
                const maxCartDist = blkHitForCart ? blkHitForCart.distance : ENTITY_ATTACK_RANGE;
                const cartHit = mcMgr.raycastMinecart(camera.position, _camDir, maxCartDist);
                if (cartHit && cartHit.cart) {
                    if (mcMgr.getRidingCart() === cartHit.cart) mcMgr.dismountPlayer();
                    else mcMgr.mountPlayer(cartHit.cart);
                    getFirstPersonHand().triggerSwing();
                    stopInteraction("right");
                    stopInteraction("touch");
                    return;
                }
            }

            const heldCfg = blockConfigFastArray[activeBlockType];
            if (heldCfg && heldCfg.isArmor === true) {
                const slotIdx = getSelectedHotbarIndex();
                const fallbackKey = heldCfg.name ? String(heldCfg.name).toUpperCase() : null;
                const equipped = PlayerData.equipArmorFromSlot(slotIdx, fallbackKey);
                if (equipped) {
                    getInventoryUI().syncFromPlayerData();
                    getFirstPersonHand().triggerSwing();
                    addChatMessage(
                        `${heldCfg.name} を装備しました (防御力: ${equipped.summary.defense}/20)`,
                        "#55ff88"
                    );
                }
                stopInteraction("right");
                stopInteraction("touch");
                return;
            }
            if (tryInteractHeldItemWithMob(heldCfg)) {
                stopInteraction("right");
                stopInteraction("touch");
                return;
            }
            if (heldCfg && heldCfg.isBucket === true && heldCfg.bucketFluid === null) {
                if (tryUseEmptyBucket()) {
                    stopInteraction("right");
                    stopInteraction("touch");
                    return;
                }
            }
        }

        const EPS = 1e-6;
        const TOP_FACE_THRESHOLD = 0.9;

        camera.getWorldDirection(_camDir);
        const hit = raycastVoxel(camera.position, _camDir, blockInteractRange, false);
        if (!hit) return;

        const rawNormal = hit.normal;
        _interactBaseVec.set(hit.x, hit.y, hit.z);
        _interactTargetVec.set(hit.x + rawNormal.x, hit.y + rawNormal.y, hit.z + rawNormal.z);

        let bx, by, bz;
        let effectiveNormal = rawNormal;
        let isReplacingBase = false;
        let isSlabMerge = false;
        let isSnowLayerStack = false;
        let snowLayerNextCount = 0;

        if (action === "place") {
            const hitCfgForSlab = getBlockConfiguration(hit.blockId);
            if (
                hit.blockId === activeBlockType &&
                hitCfgForSlab && hitCfgForSlab.isSlab === true &&
                hasBlockStateProp(hit.blockId, "type")
            ) {
                const hitSlabType = getBlockStateProp(hit.blockId, hit.metadata, "type");
                if (
                    (hitSlabType === "bottom" && rawNormal.y > 0.5) ||
                    (hitSlabType === "top" && rawNormal.y < -0.5)
                ) {
                    bx = hit.x;
                    by = hit.y;
                    bz = hit.z;
                    effectiveNormal = rawNormal;
                    isReplacingBase = true;
                    isSlabMerge = true;
                }
            } else if (
                hit.blockId === activeBlockType &&
                hitCfgForSlab && hitCfgForSlab.isSnowLayer === true &&
                hasBlockStateProp(hit.blockId, "layers")
            ) {
                const hitLayers = getBlockStateProp(hit.blockId, hit.metadata, "layers") | 0;
                if (hitLayers < 8 && (rawNormal.y > 0.5 || hitLayers === 1)) {
                    bx = hit.x;
                    by = hit.y;
                    bz = hit.z;
                    effectiveNormal = rawNormal;
                    isReplacingBase = true;
                    isSnowLayerStack = true;
                    snowLayerNextCount = hitLayers + 1;
                }
            }

            if (!isSlabMerge && !isSnowLayerStack) {
                const resolved = resolvePlacementTarget(_interactBaseVec, _interactTargetVec, rawNormal);
                bx = resolved.bx;
                by = resolved.by;
                bz = resolved.bz;
                effectiveNormal = resolved.effectiveNormal;
                isReplacingBase = resolved.replacingBase;
            }
        } else {
            bx = hit.x;
            by = hit.y;
            bz = hit.z;
        }

        const candidateHash = getVoxelHash(bx, by, bz);
        _center.set(bx + 0.5, by + 0.5, bz + 0.5);

        const cx = bx >> 4, cz = bz >> 4, lx = bx & 15, lz = bz & 15;
        let voxel = ChunkSaveManager.getBlock(cx, cz, lx, by, lz) ?? getVoxelAtWorld(bx, by, bz, true);
        const voxelIdOnly = getRawBlockId(voxel);
        const cfg = getBlockConfiguration(voxelIdOnly);

        if (
            action === "place" &&
            !isSlabMerge &&
            !isSnowLayerStack &&
            voxelIdOnly === activeBlockType &&
            cfg && cfg.isSlab === true &&
            hasBlockStateProp(voxelIdOnly, "type") &&
            getBlockStateProp(voxelIdOnly, getRawLocalState(voxel), "type") !== "double"
        ) {
            isSlabMerge = true;
        } else if (
            action === "place" &&
            !isSlabMerge &&
            !isSnowLayerStack &&
            voxelIdOnly === activeBlockType &&
            cfg && cfg.isSnowLayer === true &&
            hasBlockStateProp(voxelIdOnly, "layers")
        ) {
            const existingLayers = getBlockStateProp(voxelIdOnly, getRawLocalState(voxel), "layers") | 0;
            if (existingLayers < 8) {
                isSnowLayerStack = true;
                snowLayerNextCount = existingLayers + 1;
            }
        }

        let playerBox = null;
        try { playerBox = getPlayerAABB(); } catch (e) { }

        if (action === "destroy") {
            breakBlockAt(bx, by, bz);
            return;
        }

        // 設置・右クリック操作
        const sneakActive = getSneakActive();
        const hitCfg = getBlockConfiguration(hit.blockId);
        const invUI = getInventoryUI();
        const hand = getFirstPersonHand();
        const beMgr = getBlockEntityManager();
        const tickSched = getTickScheduler();
        const redstone = getRedstoneEngine();
        const fluid = getFluidEngine();
        const flame = getFlameEngine();

        if (!sneakActive && hitCfg && typeof hitCfg.onInteract === "function") {
            const hCx = hit.x >> 4, hCz = hit.z >> 4;
            const hitRaw = ChunkSaveManager.getBlock(hCx, hCz, hit.x & 15, hit.y, hit.z & 15)
                ?? getVoxelAtWorld(hit.x, hit.y, hit.z, true);
            const hitId = getRawBlockId(hitRaw);
            const currentState = getRawLocalState(hitRaw);

            let hitBE = beMgr.get(hit.x, hit.y, hit.z);
            if (!hitBE && hitCfg.blockEntityType) {
                hitBE = beMgr.create(hit.x, hit.y, hit.z, hitCfg.blockEntityType);
            }

            const nextState = hitCfg.onInteract({
                x: hit.x,
                y: hit.y,
                z: hit.z,
                blockId: hitId,
                state: currentState,
                normal: rawNormal,
                point: hit.point,
                activeBlockType,
                blockEntity: hitBE,
                openContainer: (be, partnerPos = null, partnerFirst = false) => {
                    const cUI = getContainerUI();
                    if (!be || !cUI) return;
                    let partnerBE = null;
                    if (partnerPos) {
                        partnerBE = beMgr.get(partnerPos.x, partnerPos.y, partnerPos.z);
                        if (!partnerBE) partnerBE = beMgr.create(partnerPos.x, partnerPos.y, partnerPos.z, be.type);
                    }
                    if (partnerFirst && partnerBE) cUI.open(partnerBE, be);
                    else cUI.open(be, partnerBE);
                },
                openCraftingTable: () => {
                    if (invUI && typeof invUI.openCraftingTable === "function") {
                        invUI.openCraftingTable();
                    }
                },
                trySleepAtBed,
                getBlock: _getBlockIdForPlacement,
                getRaw: _getRawForPlacement,
                setBlock: setWorldBlock,
                scheduleTick: (delay, type, priority = 0, payload = 0) =>
                    tickSched.schedule(hit.x, hit.y, hit.z, delay, type, priority, payload)
            });

            if (nextState === "consumed") {
                hand.triggerSwing();
                stopInteraction("right");
                stopInteraction("touch");
                return;
            }

            if (typeof nextState === "number" && nextState >= 0) {
                const updatedRaw = packRawBlock(hitId, nextState);
                lightDirtySet.clear();
                ChunkSaveManager.setBlock(hCx, hCz, hit.x & 15, hit.y, hit.z & 15, updatedRaw);
                updateLightAtBlockChange(hit.x, hit.y, hit.z, hitRaw, updatedRaw, lightDirtySet);
                updateNeighborBlockStates(hit.x, hit.y, hit.z);
                notifyNeighborsPP(hit.x, hit.y, hit.z, hitRaw, updatedRaw);
                notifyNeighborsNC(hit.x, hit.y, hit.z);
                redstone.onBlockChanged(hit.x, hit.y, hit.z);
                checkFallingBlocksNear(hit.x, hit.y, hit.z);
                updateAffectedChunks({ x: hit.x, y: hit.y, z: hit.z }, false, lightDirtySet);
                updateTargetBlockDisplay(true);
                hand.triggerSwing();
                stopInteraction("right");
                stopInteraction("touch");
                return;
            }
        }

        const placeBlockId = activeBlockType;
        const newBlockCfg = getBlockConfiguration(placeBlockId);
        if (!newBlockCfg || placeBlockId === blockTypes.SKY) return;

        // トロッコアイテム: レール上へ右クリック設置
        if (newBlockCfg.isMinecartItem === true) {
            const mcMgr = (typeof getMinecartManager === "function") ? getMinecartManager() : null;
            const hitBlockCfg = blockConfigFastArray[hit.blockId];
            if (mcMgr && hitBlockCfg && hitBlockCfg.isRail === true) {
                if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
                    const heldSlot = invUI.getSelectedSlotItem();
                    if (!heldSlot || heldSlot.count <= 0) return;
                }
                const shape = getBlockStateProp(hit.blockId, hit.metadata, "shape") || "north_south";
                const spawnY = (shape.startsWith("ascending_")) ? (hit.y + 0.5625) : (hit.y + 0.0625);
                const initYaw = (shape === "east_west" || shape === "ascending_east" || shape === "ascending_west")
                    ? (Math.PI * 0.5)
                    : 0;
                mcMgr.spawn(hit.x + 0.5, spawnY, hit.z + 0.5, { yaw: initYaw });
                if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
                    invUI.consumeSelectedSlot(1);
                }
                hand.triggerSwing();
            }
            stopInteraction("right");
            stopInteraction("touch");
            return;
        }

        // スポーンエッグ
        if (newBlockCfg.isSpawnEgg === true && newBlockCfg.spawnMobType) {
            if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
                const heldSlot = invUI.getSelectedSlotItem();
                if (!heldSlot || heldSlot.count <= 0) return;
            }

            const mobDef = getMobDefinition(newBlockCfg.spawnMobType);
            const mobH = mobDef ? mobDef.height : 1.0;

            let sx, sy, sz;
            if (hitCfg && hitCfg.collision === false) {
                sx = hit.x + 0.5;
                sy = hit.y;
                sz = hit.z + 0.5;
            } else if (rawNormal.y > 0.5) {
                sx = hit.x + 0.5;
                sy = hit.point.y;
                sz = hit.z + 0.5;
            } else if (rawNormal.y < -0.5) {
                sx = hit.x + 0.5;
                sy = hit.y - mobH;
                sz = hit.z + 0.5;
            } else {
                sx = hit.x + rawNormal.x + 0.5;
                sy = hit.y;
                sz = hit.z + rawNormal.z + 0.5;
            }

            if (sy < 0 || sy >= chunkHeight) return;

            const spawned = getEntityManager().spawn(newBlockCfg.spawnMobType, sx, sy, sz);
            if (spawned) {
                if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
                    invUI.consumeSelectedSlot(1);
                }
                hand.triggerSwing();
            } else {
                console.warn("[SpawnEgg] 召喚失敗:", newBlockCfg.name, "mobType=", newBlockCfg.spawnMobType, "def=", mobDef);
            }
            stopInteraction("right");
            stopInteraction("touch");
            return;
        }

        // 火打石と打ち金: TNT直接着火 または ブロック面への着火
        if (newBlockCfg.isFlintAndSteel === true) {
            if (blockTypes.TNT && hit.blockId === blockTypes.TNT) {
                if (igniteTntBlock(hit.x, hit.y, hit.z, 80)) {
                    hand.triggerSwing();
                    if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
                        const wearRes = invUI.damageSelectedTool(1);
                        if (wearRes && wearRes.broken) addChatMessage("flint_and_steel が壊れました", "#ffaa55");
                    }
                }
                stopInteraction("right");
                stopInteraction("touch");
                return;
            }

            if (by > 0 && by < chunkHeight && blockTypes.FIRE) {
                const targetId = getWorldBlockIdLoaded(bx, by, bz);
                const targetCfg = blockConfigFastArray[targetId];
                const canPlaceFireHere = (targetId === blockTypes.SKY) || (targetCfg && targetCfg.overwrite === true);
                if (canPlaceFireHere) {
                    const prevRawForFire = getWorldRawLoaded(bx, by, bz);
                    if (targetId !== blockTypes.SKY) {
                        setWorldBlock(bx, by, bz, blockTypes.SKY);
                    }
                    if (flame.tryIgniteBlock(bx, by, bz, 0)) {
                        hand.triggerSwing();
                        if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
                            const wearRes = invUI.damageSelectedTool(1);
                            if (wearRes && wearRes.broken) addChatMessage("flint_and_steel が壊れました", "#ffaa55");
                        }
                    } else if (targetId !== blockTypes.SKY && prevRawForFire > 0) {
                        setWorldBlock(bx, by, bz, prevRawForFire);
                    }
                }
            }
            stopInteraction("right");
            stopInteraction("touch");
            return;
        }

        // 水バケツ・溶岩バケツ: 水源・溶岩源の設置
        if (newBlockCfg.isBucket === true && newBlockCfg.bucketFluid) {
            const fluidId = blockTypes[newBlockCfg.bucketFluid];
            if (fluidId && by >= 0 && by < chunkHeight) {
                const curId = getWorldBlockIdLoaded(bx, by, bz);
                const curCfg = blockConfigFastArray[curId];
                const canReplace = (
                    curId === blockTypes.SKY ||
                    curId === blockTypes.WATER ||
                    curId === blockTypes.LAVA ||
                    (curCfg && (curCfg.overwrite === true || curCfg.collision === false))
                );
                if (canReplace) {
                    if (curId !== blockTypes.SKY && curId !== blockTypes.WATER && curId !== blockTypes.LAVA) {
                        if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
                            const curMeta = getRawLocalState(getWorldRawLoaded(bx, by, bz));
                            const drops = getLootTableEngine().resolveBlockDrops(curId, curMeta);
                            const itemMgr = getItemEntityManager();
                            for (let d = 0; d < drops.length; d++) {
                                itemMgr.spawnBlockDrop(drops[d].blockId, bx, by, bz, drops[d].count);
                            }
                        }
                    }
                    if (setWorldBlock(bx, by, bz, packRawBlock(fluidId, 0))) {
                        hand.triggerSwing();
                        if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
                            PlayerData.setSlot(getSelectedHotbarIndex(), "BUCKET", 1);
                            invUI.syncFromPlayerData();
                        }
                    }
                }
            }
            stopInteraction("right");
            stopInteraction("touch");
            return;
        }

        // クワによる耕作 (Java Edition HoeItem#useOn 準拠: 草/土の真上が空気のとき耕地化)
        if (newBlockCfg.toolType === "hoe" && blockTypes.FARMLAND) {
            if (
                rawNormal.y > -0.5 &&
                (hit.blockId === blockTypes.GRASS || hit.blockId === blockTypes.DIRT) &&
                hit.y + 1 < chunkHeight &&
                getWorldBlockIdLoaded(hit.x, hit.y + 1, hit.z) === blockTypes.SKY
            ) {
                if (setWorldBlock(hit.x, hit.y, hit.z, packRawBlock(blockTypes.FARMLAND, 0))) {
                    _center.set(hit.x + 0.5, hit.y + 0.95, hit.z + 0.5);
                    createMinecraftBreakParticles(_center, blockTypes.DIRT, 0.55, 0);
                    hand.triggerSwing();
                    if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
                        const wearRes = invUI.damageSelectedTool(1);
                        if (wearRes && wearRes.broken) addChatMessage(`${newBlockCfg.name} が壊れました`, "#ffaa55");
                    }
                }
            }
            stopInteraction("right");
            stopInteraction("touch");
            return;
        }

        // 小麦の種植え (耕地の上面クリックで WHEAT_CROPS age=0 を設置)
        if (newBlockCfg.plantsCropKey) {
            const cropId = keyToId(newBlockCfg.plantsCropKey);
            if (cropId > 0 && blockTypes.FARMLAND) {
                if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
                    const heldSlot = invUI.getSelectedSlotItem();
                    if (!heldSlot || heldSlot.count <= 0) return;
                }
                const px = (hit.blockId === blockTypes.FARMLAND && rawNormal.y > 0.5) ? hit.x : bx;
                const py = (hit.blockId === blockTypes.FARMLAND && rawNormal.y > 0.5) ? (hit.y + 1) : by;
                const pz = (hit.blockId === blockTypes.FARMLAND && rawNormal.y > 0.5) ? hit.z : bz;
                if (
                    py > 0 && py < chunkHeight &&
                    getWorldBlockIdLoaded(px, py - 1, pz) === blockTypes.FARMLAND &&
                    getWorldBlockIdLoaded(px, py, pz) === blockTypes.SKY
                ) {
                    if (setWorldBlock(px, py, pz, packRawBlock(cropId, 0))) {
                        hand.triggerSwing();
                        if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
                            invUI.consumeSelectedSlot(1);
                        }
                    }
                }
            }
            stopInteraction("right");
            stopInteraction("touch");
            return;
        }

        // 骨粉 (WHITE_DYE) による小麦・苗木(onBoneMeal)の成長促進
        if (blockTypes.WHITE_DYE && placeBlockId === blockTypes.WHITE_DYE) {
            const hitCfgBone = blockConfigFastArray[hit.blockId];
            let usedBoneMeal = false;

            if (blockTypes.WHEAT_CROPS && hit.blockId === blockTypes.WHEAT_CROPS) {
                const curAge = getBlockStateProp(hit.blockId, hit.metadata, "age") | 0;
                if (curAge < 7) {
                    const nextAge = Math.min(7, curAge + 2 + ((Math.random() * 4) | 0));
                    const nextMeta = setBlockStateProp(hit.blockId, hit.metadata, "age", nextAge);
                    usedBoneMeal = !!setWorldBlock(hit.x, hit.y, hit.z, packRawBlock(hit.blockId, nextMeta));
                }
            } else if (hitCfgBone && typeof hitCfgBone.onBoneMeal === "function") {
                usedBoneMeal = !!hitCfgBone.onBoneMeal({
                    x: hit.x,
                    y: hit.y,
                    z: hit.z,
                    blockId: hit.blockId,
                    state: hit.metadata,
                    chunkHeight,
                    getBlockId: getWorldBlockIdLoaded,
                    setBlock: (wx, wy, wz, raw) => setWorldBlock(wx, wy, wz, raw, { notifyNC: false, notifyRedstone: false }),
                    growFeature
                });
            }

            if (usedBoneMeal) {
                hand.triggerSwing();
                for (let i = 0; i < 8; i++) {
                    spawnEffectParticle(
                        "smoke",
                        hit.x + 0.15 + Math.random() * 0.7,
                        hit.y + 0.15 + Math.random() * 0.6,
                        hit.z + 0.15 + Math.random() * 0.7,
                        0, 0.04, 0, 0.75
                    );
                }
                if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
                    invUI.consumeSelectedSlot(1);
                }
                stopInteraction("right");
                stopInteraction("touch");
                return;
            }
        }

        if (newBlockCfg.isItemOnly === true || by < 0 || by >= chunkHeight) return;

        if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
            const heldSlot = invUI.getSelectedSlotItem();
            if (!heldSlot || heldSlot.count <= 0) return;
        }

        if (!isSlabMerge && !isSnowLayerStack && candidateHash === lastPlacedKey) return;

        if (voxelIdOnly !== blockTypes.SKY) {
            if (!(isSlabMerge || isSnowLayerStack || isReplaceableBlock(voxel, voxelIdOnly, cfg))) return;
        }

        let meta = isSlabMerge
            ? setBlockStateProp(placeBlockId, 0, "type", "double")
            : (isSnowLayerStack
                ? setBlockStateProp(placeBlockId, 0, "layers", snowLayerNextCount)
                : calculatePlacementMeta(
                    placeBlockId,
                    _camDir,
                    effectiveNormal,
                    hit.point,
                    bx,
                    by,
                    bz,
                    _getBlockIdForPlacement,
                    _getRawForPlacement
                ));
        if (meta < 0) return;

        if (newBlockCfg.autoSyncConnection) {
            meta = getConnectionMask(bx, by, bz, newBlockCfg.geometryType);
        }

        if (typeof newBlockCfg.onPlace === "function") {
            _placeHookCtx.x = bx;
            _placeHookCtx.y = by;
            _placeHookCtx.z = bz;
            _placeHookCtx.blockId = placeBlockId;
            _placeHookCtx.state = meta;
            const placedMeta = newBlockCfg.onPlace(_placeHookCtx);
            if (typeof placedMeta === "number" && placedMeta >= 0) {
                meta = placedMeta & (newBlockCfg.stateMask ?? 0xFFF);
            }
        }

        if (!canPlaceBlockAt(placeBlockId, meta, bx, by, bz, _getBlockIdForPlacement, _getRawForPlacement)) return;

        if (newBlockCfg.collision !== false) {
            if (playerBox && blockIntersectsPlayer({ x: bx, y: by, z: bz }, playerBox, 0.001, placeBlockId, meta)) return;
            if (blockIntersectsAnyMob({ x: bx, y: by, z: bz }, 0.001, placeBlockId, meta)) return;
        }

        if (playerBox && sneakActive && !getFlightMode() && !isReplacingBase) {
            const isTopAttempt = (effectiveNormal.y > TOP_FACE_THRESHOLD) || (rawNormal.y > 0);
            if (isTopAttempt) {
                _workBox3.min.set(bx + EPS, by - 1 + EPS, bz + EPS);
                _workBox3.max.set(bx + 1 - EPS, by - EPS, bz + 1 - EPS);
                if (playerBox.intersectsBox(_workBox3)) return;
            }
        }

        const blockDataToSave = packRawBlock(placeBlockId, meta);
        if (blockDataToSave === voxel) return;

        lightDirtySet.clear();
        if (voxelIdOnly !== placeBlockId) {
            beMgr.remove(bx, by, bz);
        }
        ChunkSaveManager.setBlock(cx, cz, lx, by, lz, blockDataToSave);
        if (newBlockCfg.blockEntityType) {
            beMgr.create(bx, by, bz, newBlockCfg.blockEntityType);
        }
        updateLightAtBlockChange(bx, by, bz, voxel, blockDataToSave, lightDirtySet);

        if (typeof newBlockCfg.onAfterPlace === "function") {
            newBlockCfg.onAfterPlace({
                x: bx,
                y: by,
                z: bz,
                blockId: placeBlockId,
                state: meta,
                getBlock: _getBlockIdForPlacement,
                getRaw: _getRawForPlacement,
                setBlock: setWorldBlock
            });
        }

        if (PlayerData.data.gameMode === GAME_MODES.SURVIVAL) {
            invUI.consumeSelectedSlot(1);
        }

        hand.triggerSwing();
        lastPlacedKey = candidateHash;
        if (isSlabMerge || isSnowLayerStack) {
            stopInteraction("right");
            stopInteraction("touch");
        }

        const writtenRaw = ChunkSaveManager.getBlock(cx, cz, lx, by, lz) ?? blockTypes.SKY;
        tickSched.cancelAt(bx, by, bz);
        const extraCoords = updateNeighborBlockStates(bx, by, bz);
        notifyNeighborsPP(bx, by, bz, voxel, writtenRaw);
        notifyNeighborsNC(bx, by, bz);
        redstone.onBlockChanged(bx, by, bz, voxel);
        fluid.onBlockChanged(bx, by, bz);
        flame.onBlockChanged(bx, by, bz);
        checkFallingBlocksNear(bx, by, bz);

        updateAffectedChunks({ x: bx, y: by, z: bz }, false, lightDirtySet);

        for (let i = 0; i < extraCoords.length; i++) {
            const pos = extraCoords[i];
            tickSched.cancelAt(pos.x, pos.y, pos.z);
            notifyNeighborsNC(pos.x, pos.y, pos.z);
            redstone.onBlockChanged(pos.x, pos.y, pos.z, pos.oldRaw || 0);
            fluid.onBlockChanged(pos.x, pos.y, pos.z);
            flame.onBlockChanged(pos.x, pos.y, pos.z);
            checkFallingBlocksNear(pos.x, pos.y, pos.z);
            updateAffectedChunks(pos, false, null);
        }

        updateTargetBlockDisplay(true);
    }

    return {
        resetMiningState,
        setMiningHeld,
        clearLastPlaced,
        resetLastPlacedIfOnGround,
        resetAll,
        breakBlockAt,
        updateSurvivalMining,
        tryAttackEntity,
        handleTapAttackEntity,
        interactWithBlock
    };
}