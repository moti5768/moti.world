"use strict";
import * as THREE from '../build/three.module.js';
import {
    getBlockStateProp,
    hasBlockStateProp,
    getRawBlockId,
    getRawLocalState
} from '../blockstate.js';
import { getEnchantmentLevel } from '../world/enchantment_engine.js';

/* ======================================================
   【プレイヤーサバイバル行動システム】(core/player_survival_system.js)
   - 弓の引き絞りチャージ＆発射 (Java Edition BowItem.java 準拠)
   - 食事＆Beta 1.8 満腹度・隠し満腹度・体力自然回復・空腹ダメージ
   - ベッド就寝・朝スキップ・安全起床・統一リスポーン
   ====================================================== */

export function createPlayerSurvivalSystem(deps) {
    const {
        chunkHeight = 256,
        blockTypes,
        blockInteractRange = 9,
        ticksPerDay = 24000,
        seaLevel = 62,
        spawnX = 0,
        spawnZ = 0,
        survivalMode,
        spectatorMode,
        blockConfigFastArray,
        player,
        camera,
        setLookAngles = null,
        getActiveBlockType,
        getSneakActive,
        getIsPaused,
        getIsInventoryOpen,
        getIsContainerOpen,
        getIsEyeInWater,
        getGameTime,
        setGameTime,
        updateGlobalSkyLight,
        syncSkySystem,
        isThundering = () => false,
        onWakeClearWeather = null,
        getDimension = () => "overworld",
        isBedExplosive = () => false,
        onBedExplode = null,
        onRespawnToOverworld = null,
        getPlayerData,
        getFirstPersonHand,
        getInventoryUI,
        getContainerUI,
        getEntityManager,
        raycastVoxel,
        getVoxelAtWorld,
        getTerrainHeight,
        spawnEffectParticle,
        addChatMessage,
        resetMiningState,
        releaseAllActiveInputs,
        setEnvHurtInvulnTicks,
        keyToId = null,
        resolveItemNameToBlockId = null,
        getItemEntityManager = null,
        onSpawnXpOrbs = null,
        getRenderer = null,
        getSoundEngine = null
    } = deps;

    const _camDir = new THREE.Vector3();

    // ======================================================
    // 1. 弓の引き絞りチャージ＆発射
    // ======================================================
    const bowChargeState = {
        active: false,
        elapsed: 0,
        pullStage: -1
    };

    const _bowChargeBarWrap = (() => {
        const wrap = document.createElement("div");
        wrap.id = "mc-bow-charge-bar";
        wrap.style.cssText =
            "position:fixed;left:50%;top:calc(50% + 20px);transform:translateX(-50%);" +
            "width:52px;height:6px;background:rgba(0,0,0,0.65);border:1px solid rgba(255,255,255,0.45);" +
            "pointer-events:none;z-index:1600;display:none;";
        const fill = document.createElement("div");
        fill.style.cssText = "height:100%;width:0%;background:#e0e0e0;transition:none;";
        wrap.appendChild(fill);
        document.body.appendChild(wrap);
        return { wrap, fill };
    })();

    function computeJavaBowPower(chargeSeconds) {
        let f = Math.max(0, chargeSeconds);
        f = (f * f + f * 2.0) / 3.0;
        return f > 1.0 ? 1.0 : f;
    }

    let _lastBowBarPct = -1;
    let _lastBowBarFull = false;

    function isLookingAtInteractableBlock() {
        if (getSneakActive()) return false;
        camera.getWorldDirection(_camDir);
        const hit = raycastVoxel(camera.position, _camDir, blockInteractRange, false);
        if (!hit) return false;
        const hitCfg = blockConfigFastArray[hit.blockId];
        return !!(hitCfg && typeof hitCfg.onInteract === "function");
    }

    function updateBowChargeUI() {
        const hand = getFirstPersonHand();
        if (hand) hand.setBowPullState(bowChargeState.active, bowChargeState.elapsed, bowChargeState.pullStage);
        if (!bowChargeState.active) {
            if (_bowChargeBarWrap.wrap.style.display !== "none") {
                _bowChargeBarWrap.wrap.style.display = "none";
                _lastBowBarPct = -1;
            }
            return;
        }
        if (_bowChargeBarWrap.wrap.style.display !== "block") {
            _bowChargeBarWrap.wrap.style.display = "block";
        }
        const power = computeJavaBowPower(bowChargeState.elapsed);
        const pct = Math.round(power * 100);
        const isFull = power >= 0.98;
        if (pct !== _lastBowBarPct) {
            _lastBowBarPct = pct;
            _bowChargeBarWrap.fill.style.width = `${pct}%`;
        }
        if (isFull !== _lastBowBarFull) {
            _lastBowBarFull = isFull;
            _bowChargeBarWrap.fill.style.background = isFull ? "#ffff55" : "#e8e8e8";
        }
    }

    function cancelBowCharge() {
        if (!bowChargeState.active && bowChargeState.elapsed === 0) return;
        bowChargeState.active = false;
        bowChargeState.elapsed = 0;
        bowChargeState.pullStage = -1;
        updateBowChargeUI();
    }

    function canStartBowCharge(skipLookCheck = false) {
        const pd = getPlayerData();
        if (!pd || pd.data.gameMode === spectatorMode) return false;
        const cfg = blockConfigFastArray[getActiveBlockType()];
        if (!cfg || cfg.isBow !== true) return false;
        return skipLookCheck || !isLookingAtInteractableBlock();
    }

    function setBowChargeHeld(active, cancelled = false, skipCanCheck = false) {
        const pd = getPlayerData();
        const invUI = getInventoryUI();
        if (active) {
            if (!skipCanCheck && !canStartBowCharge()) return;
            if (pd.data.gameMode === survivalMode && invUI && !invUI.hasItemKey("ARROW", 1)) {
                addChatMessage("矢がありません", "#ffaa55");
                return;
            }
            bowChargeState.active = true;
            bowChargeState.elapsed = 0;
            bowChargeState.pullStage = 0;
            updateBowChargeUI();
            return;
        }

        if (!bowChargeState.active) return;

        const heldSeconds = bowChargeState.elapsed;
        bowChargeState.active = false;
        bowChargeState.elapsed = 0;
        bowChargeState.pullStage = -1;
        updateBowChargeUI();

        if (cancelled || getIsPaused() || getIsInventoryOpen() || getIsContainerOpen()) return;
        const cfg = blockConfigFastArray[getActiveBlockType()];
        if (!cfg || cfg.isBow !== true) return;

        const power = computeJavaBowPower(heldSeconds);
        if (power < 0.1) return;

        const heldSlot = invUI ? invUI.getSelectedSlotItem() : null;
        const heldEnch = heldSlot ? heldSlot.enchantments : null;
        const infinityLv = getEnchantmentLevel(heldEnch, "infinity");
        const powerLv = getEnchantmentLevel(heldEnch, "power");
        const punchLv = getEnchantmentLevel(heldEnch, "punch");
        const flameLv = getEnchantmentLevel(heldEnch, "flame");

        if (pd.data.gameMode === survivalMode) {
            if (infinityLv > 0) {
                if (!invUI || !invUI.hasItemKey("ARROW", 1)) return;
            } else {
                if (!invUI || !invUI.consumeItemKey("ARROW", 1)) return;
            }
        }

        camera.getWorldDirection(_camDir);
        const entMgr = getEntityManager();
        const fired = entMgr && entMgr.spawnPlayerArrow(
            camera.position.x,
            camera.position.y,
            camera.position.z,
            _camDir.x,
            _camDir.y,
            _camDir.z,
            power,
            {
                powerLevel: powerLv,
                punchLevel: punchLv,
                flameLevel: flameLv,
                canPickup: infinityLv <= 0
            }
        );
        if (fired) {
            const se = typeof getSoundEngine === "function" ? getSoundEngine() : null;
            if (se) se.play("entity.arrow.shoot", { pitch: 1.0 / (Math.random() * 0.4 + 1.2) + power * 0.5 });
            if (pd.data.gameMode === survivalMode && invUI) {
                const wearRes = invUI.damageSelectedTool(1);
                if (wearRes && wearRes.broken) {
                    addChatMessage("bow が壊れました", "#ffaa55");
                    if (se) se.play("entity.item.break");
                }
            }
        }
    }

    function updateBowCharge(delta) {
        if (!bowChargeState.active) return;
        const cfg = blockConfigFastArray[getActiveBlockType()];
        if (!cfg || cfg.isBow !== true || getIsPaused() || getIsInventoryOpen() || getIsContainerOpen()) {
            cancelBowCharge();
            return;
        }
        bowChargeState.elapsed = Math.min(1.5, bowChargeState.elapsed + delta);
        const ratio = Math.min(1.0, bowChargeState.elapsed);
        bowChargeState.pullStage = (ratio >= 0.9) ? 2 : (ratio >= 0.65 ? 1 : 0);
        updateBowChargeUI();
    }

    // ======================================================
    // 2. 食事＆Beta 1.8 満腹度・体力自然回復
    // ======================================================
    const eatState = {
        active: false,
        elapsed: 0,
        duration: 1.6,
        particleTimer: 0
    };

    function ensureHungerState() {
        const d = getPlayerData().data;
        if (!Number.isFinite(d.foodSaturationLevel)) d.foodSaturationLevel = 5.0;
        if (!Number.isFinite(d.foodExhaustion)) d.foodExhaustion = 0.0;
        if (!Number.isFinite(d.foodTickTimer)) d.foodTickTimer = 0;
        if (!Number.isFinite(d.hungerEffectTicks)) d.hungerEffectTicks = 0;
        if (!Number.isFinite(d.regenEffectTicks)) d.regenEffectTicks = 0;
        return d;
    }

    function resetPlayerHungerState() {
        const d = getPlayerData().data;
        d.foodLevel = 20;
        d.foodSaturationLevel = 5.0;
        d.foodExhaustion = 0.0;
        d.foodTickTimer = 0;
        d.hungerEffectTicks = 0;
        d.regenEffectTicks = 0;
    }

    function addPlayerExhaustion(amount) {
        const pd = getPlayerData();
        if (!pd || pd.data.gameMode !== survivalMode || amount <= 0) return;
        const d = ensureHungerState();
        d.foodExhaustion = Math.min(40.0, d.foodExhaustion + amount);
    }

    function cancelEatState() {
        if (!eatState.active && eatState.elapsed === 0) return;
        eatState.active = false;
        eatState.elapsed = 0;
        eatState.particleTimer = 0;
        const hand = getFirstPersonHand();
        if (hand) hand.setEatState(false, 0, eatState.duration);
    }

    function canStartEating(skipLookCheck = false) {
        const pd = getPlayerData();
        if (!pd || pd.data.gameMode === spectatorMode) return false;
        const cfg = blockConfigFastArray[getActiveBlockType()];
        if (!cfg || cfg.isFood !== true) return false;

        if (pd.data.gameMode === survivalMode) {
            if (pd.data.foodLevel >= 20 && cfg.alwaysEdible !== true) return false;
            const invUI = getInventoryUI();
            const heldSlot = invUI && invUI.getSelectedSlotItem();
            if (!heldSlot || heldSlot.count <= 0) return false;
        }

        return skipLookCheck || !isLookingAtInteractableBlock();
    }

    function canStartRightHoldUse() {
        if (!canStartBowCharge(true) && !canStartEating(true)) return false;
        return !isLookingAtInteractableBlock();
    }

    function setRightHoldUse(active, cancelled = false) {
        if (active) {
            const wantBow = canStartBowCharge(true);
            const wantEat = !wantBow && canStartEating(true);
            if ((!wantBow && !wantEat) || isLookingAtInteractableBlock()) return;

            if (wantBow) {
                cancelEatState();
                setBowChargeHeld(true, false, true);
                return;
            }
            cancelBowCharge();
            const cfg = blockConfigFastArray[getActiveBlockType()];
            eatState.active = true;
            eatState.elapsed = 0;
            eatState.duration = (cfg && Number.isFinite(cfg.eatDuration)) ? cfg.eatDuration : 1.6;
            eatState.particleTimer = 0.25;
            const hand = getFirstPersonHand();
            if (hand) hand.setEatState(true, 0, eatState.duration);
            return;
        }

        if (bowChargeState.active) {
            setBowChargeHeld(false, cancelled);
        }
        if (eatState.active) {
            cancelEatState();
        }
    }

    function finishEatingHeldFood(cfg) {
        const pd = getPlayerData();
        const d = ensureHungerState();
        const nutrition = cfg.foodNutrition ?? 2;
        const satAdd = cfg.foodSaturation ?? (nutrition * 0.6);

        if (pd.data.gameMode === survivalMode) {
            const invUI = getInventoryUI();
            if (!invUI || !invUI.consumeSelectedSlot(1)) return;

            // Java Edition BowlFoodItem 準拠: キノコシチュー完食後に空ボウルを返却
            if (cfg.returnItemKey && typeof keyToId === "function") {
                const retId = keyToId(cfg.returnItemKey);
                if (retId > 0) {
                    const selIdx = pd.data.selectedItemSlot | 0;
                    if (!pd.getSlot(selIdx)) {
                        pd.setSlot(selIdx, cfg.returnItemKey, 1);
                        invUI.syncFromPlayerData();
                    } else if (!invUI.addPickedBlock(retId, 1)) {
                        const itemMgr = typeof getItemEntityManager === "function" ? getItemEntityManager() : null;
                        if (itemMgr) {
                            itemMgr.spawnBlockDrop(
                                retId,
                                Math.floor(player.position.x),
                                Math.floor(player.position.y + 0.4),
                                Math.floor(player.position.z),
                                1
                            );
                        }
                    }
                }
            }
        }

        if (nutrition > 0 || satAdd > 0) {
            d.foodLevel = Math.min(20, (d.foodLevel | 0) + nutrition);
            d.foodSaturationLevel = Math.min(d.foodLevel, d.foodSaturationLevel + satAdd);
        }

        if (cfg.isDrink === true) {
            if (cfg.isMilkBucket === true) {
                d.hungerEffectTicks = 0;
                d.regenEffectTicks = 0;
                addChatMessage("milk_bucket を飲んだ（ステータス効果を解除）", "#88ddff");
            } else {
                addChatMessage(`${cfg.name} を飲んだ`, "#88ddff");
            }
        } else {
            const seBurp = typeof getSoundEngine === "function" ? getSoundEngine() : null;
            if (seBurp) seBurp.play("entity.player.burp");

            if (cfg.isGoldenApple === true) {
                // Java Edition 準拠: 金のリンゴ完食で再生 II (5秒 = 100 ticks、25 ticksごとに HP+1)
                d.regenEffectTicks = Math.max(d.regenEffectTicks, 100);
                addChatMessage("golden_apple を食べた（再生 II: 5秒）", "#ffd84d");
            } else if (cfg.hungerEffectChance && Math.random() < cfg.hungerEffectChance) {
                d.hungerEffectTicks = Math.max(d.hungerEffectTicks, 600);
                addChatMessage(`${cfg.name} を食べてお腹を壊した... (30秒)`, "#a3d955");
            } else {
                addChatMessage(`${cfg.name} を食べた (満腹度: ${d.foodLevel}/20)`, "#88ff88");
            }
        }
        const cUI = getContainerUI();
        if (cUI) cUI.updateSurvivalHUD(pd.data, getIsEyeInWater());
    }

    function updateEating(delta) {
        if (!eatState.active) return;
        const pd = getPlayerData();
        const cfg = blockConfigFastArray[getActiveBlockType()];
        if (
            !cfg ||
            cfg.isFood !== true ||
            getIsPaused() ||
            getIsInventoryOpen() ||
            getIsContainerOpen() ||
            (pd.data.gameMode === survivalMode && pd.data.foodLevel >= 20 && cfg.alwaysEdible !== true)
        ) {
            cancelEatState();
            return;
        }

        eatState.elapsed += delta;
        const hand = getFirstPersonHand();
        if (hand) hand.setEatState(true, eatState.elapsed, eatState.duration);

        eatState.particleTimer -= delta;
        if (eatState.particleTimer <= 0) {
            eatState.particleTimer = 0.22;
            const seEat = typeof getSoundEngine === "function" ? getSoundEngine() : null;
            if (seEat) seEat.play(cfg.isDrink === true ? "entity.generic.drink" : "entity.generic.eat");
            if (cfg.isDrink !== true) {
                camera.getWorldDirection(_camDir);
                spawnEffectParticle(
                    "smoke",
                    camera.position.x + _camDir.x * 0.55 + (Math.random() - 0.5) * 0.14,
                    camera.position.y - 0.22 + _camDir.y * 0.45,
                    camera.position.z + _camDir.z * 0.55 + (Math.random() - 0.5) * 0.14,
                    (Math.random() - 0.5) * 0.04,
                    0.03,
                    (Math.random() - 0.5) * 0.04,
                    0.5
                );
            }
        }

        if (eatState.elapsed >= eatState.duration) {
            finishEatingHeldFood(cfg);
            cancelEatState();
        }
    }

    function stepPlayerHungerAndRegen() {
        const pd = getPlayerData();
        if (!pd || pd.data.gameMode !== survivalMode) return;
        const d = ensureHungerState();

        if (d.hungerEffectTicks > 0) {
            d.hungerEffectTicks--;
            d.foodExhaustion += 0.005;
        }

        if (d.regenEffectTicks > 0) {
            d.regenEffectTicks--;
            if ((d.regenEffectTicks % 25) === 0 && d.health > 0 && d.health < d.maxHealth) {
                d.health = Math.min(d.maxHealth, d.health + 1);
            }
        }

        if (d.foodExhaustion >= 4.0) {
            d.foodExhaustion -= 4.0;
            if (d.foodSaturationLevel > 0) {
                d.foodSaturationLevel = Math.max(0.0, d.foodSaturationLevel - 1.0);
            } else if (d.foodLevel > 0) {
                d.foodLevel = Math.max(0, (d.foodLevel | 0) - 1);
            }
        }

        if (d.foodLevel >= 18 && d.health > 0 && d.health < d.maxHealth) {
            d.foodTickTimer++;
            if (d.foodTickTimer >= 80) {
                d.health = Math.min(d.maxHealth, d.health + 1);
                d.foodExhaustion += 3.0;
                d.foodTickTimer = 0;
            }
        } else if (d.foodLevel <= 0) {
            d.foodTickTimer++;
            if (d.foodTickTimer >= 80) {
                if (d.health > 1) {
                    d.health = Math.max(1, d.health - 1);
                    addChatMessage(`空腹でダメージ -1 (HP: ${Math.ceil(d.health)}/20)`, "#ff8855");
                }
                d.foodTickTimer = 0;
            }
        } else {
            d.foodTickTimer = 0;
        }
    }

    // ======================================================
    // 3. Java Edition 1.10 準拠 ベッド就寝 (GuiSleepMP)・朝スキップ＆統一リスポーン
    // ======================================================
    const sleepState = {
        active: false,
        elapsed: 0,
        duration: 5.0, // Java Edition 1.10 準拠: 100 ticks (5秒)
        bedInfo: null,
        startHealth: 20
    };

    const _sleepOverlay = (() => {
        const root = document.createElement("div");
        root.id = "mc-sleep-fade-overlay";
        root.style.cssText =
            "position:fixed;inset:0;z-index:6000;display:none;" +
            "flex-direction:column;align-items:center;justify-content:flex-end;" +
            "padding-bottom:calc(68px + env(safe-area-inset-bottom));box-sizing:border-box;" +
            "pointer-events:auto;";

        const backdrop = document.createElement("div");
        backdrop.style.cssText =
            "position:absolute;inset:0;background:#000010;opacity:0;pointer-events:none;";

        const leaveBtn = document.createElement("button");
        leaveBtn.id = "btn-leave-bed";
        leaveBtn.type = "button";
        leaveBtn.className = "mc-button";
        leaveBtn.textContent = "ベッドから出る";
        leaveBtn.style.cssText =
            "position:relative;z-index:1;width:min(84vw, 320px);margin:0;touch-action:manipulation;";

        root.appendChild(backdrop);
        root.appendChild(leaveBtn);
        document.body.appendChild(root);
        return { root, backdrop, leaveBtn };
    })();

    function hideSleepOverlayOnly() {
        sleepState.active = false;
        sleepState.elapsed = 0;
        sleepState.bedInfo = null;
        if (_sleepOverlay.root.style.display !== "none") {
            _sleepOverlay.root.style.display = "none";
            _sleepOverlay.backdrop.style.opacity = "0";
        }
    }

    function wakeUpFromBed(skipToMorning = false, lockPointerOnDesktop = false) {
        if (!sleepState.active) return;
        const info = sleepState.bedInfo;

        if (skipToMorning) {
            if (typeof onWakeClearWeather === "function") {
                onWakeClearWeather();
            }
            const curTime = getGameTime();
            const rem = ((curTime % ticksPerDay) + ticksPerDay) % ticksPerDay;
            const nextMorning = curTime + (ticksPerDay - rem);
            setGameTime(nextMorning);
            updateGlobalSkyLight(nextMorning);
            syncSkySystem(nextMorning);
        }

        if (info) {
            const wake = findSafeBedWakePos(info.headX, info.headY, info.headZ);
            player.position.set(wake.x, wake.y, wake.z);
            player.prevPosition.copy(player.position);
            player.velocity.set(0, 0, 0);
        }

        hideSleepOverlayOnly();

        if (lockPointerOnDesktop) {
            const r = typeof getRenderer === "function" ? getRenderer() : null;
            if (
                r && r.domElement &&
                r.domElement.requestPointerLock &&
                !(window.matchMedia && window.matchMedia("(pointer: coarse)").matches)
            ) {
                const req = r.domElement.requestPointerLock();
                if (req && typeof req.catch === "function") req.catch(() => { });
            }
        }
    }

    function cancelSleepState() {
        if (!sleepState.active) {
            hideSleepOverlayOnly();
            return;
        }
        // 死亡直前のキャンセル時はベッド横へ移動せず、その場へ留める
        if (deathState.active) {
            hideSleepOverlayOnly();
            return;
        }
        wakeUpFromBed(false, false);
    }

    _sleepOverlay.leaveBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        wakeUpFromBed(false, true);
    };

    // Java Edition GuiSleepMP 準拠: 就寝中の Esc でポーズ画面を開かず即座にベッドから出る
    window.addEventListener("keydown", (e) => {
        if (!sleepState.active) return;
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.key === "Escape") {
            e.preventDefault();
            e.stopImmediatePropagation();
            wakeUpFromBed(false, true);
            return;
        }
        // 就寝中のインベントリ・移動等の誤操作を抑止（F3/F11等のファンクションキーは通す）
        if (!/^F\d{1,2}$/.test(e.key)) {
            e.preventDefault();
            e.stopImmediatePropagation();
        }
    }, true);

    function isSafeStandPos(wx, wy, wz) {
        if (wy < 1 || wy + 1 >= chunkHeight) return false;
        const floorId = getVoxelAtWorld(wx, wy - 1, wz, false);
        const floorCfg = blockConfigFastArray[floorId];
        if (!floorCfg || floorCfg.collision === false) return false;
        if (floorId === blockTypes.LAVA || (blockTypes.CACTUS && floorId === blockTypes.CACTUS)) return false;

        for (let dy = 0; dy <= 1; dy++) {
            const bid = getVoxelAtWorld(wx, wy + dy, wz, false);
            if (bid === blockTypes.SKY) continue;
            if (bid === blockTypes.LAVA || (blockTypes.FIRE && bid === blockTypes.FIRE) || (blockTypes.CACTUS && bid === blockTypes.CACTUS)) {
                return false;
            }
            const cfg = blockConfigFastArray[bid];
            if (cfg && cfg.collision !== false) return false;
        }
        return true;
    }

    function findSafeBedWakePos(bx, by, bz) {
        const ring = [
            [1, 0], [-1, 0], [0, 1], [0, -1],
            [1, 1], [1, -1], [-1, 1], [-1, -1],
            [2, 0], [-2, 0], [0, 2], [0, -2]
        ];
        for (let i = 0; i < ring.length; i++) {
            const tx = bx + ring[i][0];
            const tz = bz + ring[i][1];
            if (isSafeStandPos(tx, by, tz)) return { x: tx + 0.5, y: by + 0.05, z: tz + 0.5 };
            if (isSafeStandPos(tx, by + 1, tz)) return { x: tx + 0.5, y: by + 1.05, z: tz + 0.5 };
            if (isSafeStandPos(tx, by - 1, tz)) return { x: tx + 0.5, y: by - 0.95, z: tz + 0.5 };
        }
        return { x: bx + 0.5, y: by + 0.65, z: bz + 0.5 };
    }

    function trySleepAtBed(bedInfo) {
        if (!bedInfo || sleepState.active) return;

        if (typeof isBedExplosive === "function" && isBedExplosive()) {
            if (typeof onBedExplode === "function") {
                onBedExplode(bedInfo);
            }
            return;
        }

        const dxBed = Math.abs(player.position.x - (bedInfo.headX + 0.5));
        const dyBed = Math.abs(player.position.y - bedInfo.headY);
        const dzBed = Math.abs(player.position.z - (bedInfo.headZ + 0.5));
        if (dxBed > 3.5 || dzBed > 3.5 || dyBed > 2.5) {
            addChatMessage("ベッドが遠すぎるため、今は眠れません", "#ffffff");
            return;
        }

        const t = ((getGameTime() % ticksPerDay) + ticksPerDay) % ticksPerDay;
        const thunderingNow = (typeof isThundering === "function") && !!isThundering();
        if (!thunderingNow && (t < 12542 || t > 23460)) {
            addChatMessage("夜の間だけ寝ることができます", "#ffffff");
            return;
        }

        const entMgr = getEntityManager();
        const ents = entMgr ? entMgr.entities : [];
        for (let i = 0; i < ents.length; i++) {
            const e = ents[i];
            if (!e || e.deathTime > 0 || !e.def || e.def.category !== "monster") continue;
            if (
                Math.abs(e.x - (bedInfo.headX + 0.5)) <= 8.0 &&
                Math.abs(e.z - (bedInfo.headZ + 0.5)) <= 8.0 &&
                Math.abs(e.y - bedInfo.headY) <= 5.0
            ) {
                addChatMessage("近くにモンスターがいるため、今は眠れません", "#ffffff");
                return;
            }
        }

        const pd = getPlayerData();
        pd.data.spawnPoint = {
            x: bedInfo.headX | 0,
            y: bedInfo.headY | 0,
            z: bedInfo.headZ | 0,
            dimension: "minecraft:overworld"
        };

        cancelBowCharge();
        cancelEatState();
        resetMiningState();
        releaseAllActiveInputs();

        // ベッドの頭(head)から足(foot)へ向かう実方向ベクトルを特定（壁際・2台並びでも正確に判定）
        const resolveBedFootDir = () => {
            if (Number.isFinite(bedInfo.footX) && Number.isFinite(bedInfo.footZ)) {
                const dx = (bedInfo.footX | 0) - (bedInfo.headX | 0);
                const dz = (bedInfo.footZ | 0) - (bedInfo.headZ | 0);
                if (dx !== 0 || dz !== 0) return { dx, dz };
            }

            const bedId = blockTypes.RED_BED;
            const hx = bedInfo.headX | 0;
            const hy = bedInfo.headY | 0;
            const hz = bedInfo.headZ | 0;
            const headRaw = getVoxelAtWorld(hx, hy, hz, true);
            const headState = getRawLocalState(headRaw);
            const hasFacing = bedId && hasBlockStateProp(bedId, "facing");
            const hasPart = bedId && hasBlockStateProp(bedId, "part");
            const headFacing = bedInfo.facing || (hasFacing ? getBlockStateProp(bedId, headState, "facing") : null);

            const facingToVec = {
                north: { dx: 0, dz: -1 },
                south: { dx: 0, dz: 1 },
                east: { dx: 1, dz: 0 },
                west: { dx: -1, dz: 0 }
            };

            const isMatchingFoot = (dx, dz, requireSameFacing) => {
                if (!bedId) return false;
                const nRaw = getVoxelAtWorld(hx + dx, hy, hz + dz, true);
                if (getRawBlockId(nRaw) !== bedId) return false;
                const nState = getRawLocalState(nRaw);
                if (hasPart && getBlockStateProp(bedId, nState, "part") !== "foot") return false;
                if (requireSameFacing && headFacing && hasFacing) {
                    if (getBlockStateProp(bedId, nState, "facing") !== headFacing) return false;
                }
                return true;
            };

            // 1. Java 1.10 標準 (facing の逆方向が foot) → 2. facing と同方向 の順に実ブロック照合
            if (headFacing && facingToVec[headFacing]) {
                const fv = facingToVec[headFacing];
                if (isMatchingFoot(-fv.dx, -fv.dz, true)) return { dx: -fv.dx, dz: -fv.dz };
                if (isMatchingFoot(fv.dx, fv.dz, true)) return { dx: fv.dx, dz: fv.dz };
            }

            // 3. 4方向の隣接セルから foot パーツを探索
            const dirs = [
                { dx: 0, dz: 1 }, { dx: 0, dz: -1 },
                { dx: 1, dz: 0 }, { dx: -1, dz: 0 }
            ];
            for (let i = 0; i < dirs.length; i++) {
                if (isMatchingFoot(dirs[i].dx, dirs[i].dz, false)) return dirs[i];
            }

            // 4. フォールバック（facing の逆方向）
            if (headFacing && facingToVec[headFacing]) {
                const fv = facingToVec[headFacing];
                return { dx: -fv.dx, dz: -fv.dz };
            }
            return null;
        };

        const footDir = resolveBedFootDir();
        const offX = footDir ? footDir.dx * 0.15 : 0;
        const offZ = footDir ? footDir.dz * 0.15 : 0;

        // Java Edition GuiSleepMP 準拠: 頭から足元方向へ視線を合わせ、先に就寝フラグを立ててからカーソルを解放
        player.position.set(bedInfo.headX + 0.5 + offX, bedInfo.headY + 0.5625, bedInfo.headZ + 0.5 + offZ);
        player.prevPosition.copy(player.position);
        player.velocity.set(0, 0, 0);
        if (footDir && typeof setLookAngles === "function") {
            const sleepYaw = Math.atan2(-footDir.dx, -footDir.dz);
            setLookAngles(sleepYaw, 0.0);
        }

        sleepState.active = true;
        sleepState.elapsed = 0;
        sleepState.bedInfo = bedInfo;
        sleepState.startHealth = pd.data.health;
        _sleepOverlay.root.style.display = "flex";
        _sleepOverlay.backdrop.style.opacity = "0";

        if (document.pointerLockElement && document.exitPointerLock) {
            document.exitPointerLock();
        }
    }

    function updateSleeping(delta) {
        if (!sleepState.active) return;

        const info = sleepState.bedInfo;
        const pd = getPlayerData();
        // 就寝中にベッドが破壊された、またはダメージを受けたら即座に強制起床
        if (
            !info ||
            (blockTypes.RED_BED && getVoxelAtWorld(info.headX, info.headY, info.headZ, false) !== blockTypes.RED_BED) ||
            (pd && pd.data.health < sleepState.startHealth - 1e-4)
        ) {
            wakeUpFromBed(false, false);
            return;
        }

        sleepState.elapsed += delta;
        const progress = Math.min(1.0, sleepState.elapsed / sleepState.duration);
        const alpha = progress * 0.88;
        _sleepOverlay.backdrop.style.opacity = alpha.toFixed(3);

        if (sleepState.elapsed >= sleepState.duration) {
            wakeUpFromBed(true, false);
        }
    }

    // ======================================================
    // 4. サバイバル死亡画面 ＆ 持ち物36スロット全ドロップ
    // ======================================================
    const deathState = {
        active: false,
        cause: ""
    };

    const _deathScreenEl = document.getElementById("death-screen");
    const _deathCauseEl = document.getElementById("death-cause-text");
    const _btnDeathRespawn = document.getElementById("btn-death-respawn");
    const _btnDeathTitle = document.getElementById("btn-death-title");

    function hideDeathScreen() {
        deathState.active = false;
        deathState.cause = "";
        if (_deathScreenEl && _deathScreenEl.style.display !== "none") {
            _deathScreenEl.style.display = "none";
        }
    }

    function dropAllInventoryOnDeath() {
        const pd = getPlayerData();
        const itemMgr = typeof getItemEntityManager === "function" ? getItemEntityManager() : null;
        if (!pd || !pd.data || !Array.isArray(pd.data.inventory)) return;

        const bx = Math.floor(player.position.x);
        const by = Math.max(1, Math.min(chunkHeight - 2, Math.floor(player.position.y + 0.4)));
        const bz = Math.floor(player.position.z);

        for (let i = 0; i < pd.data.inventory.length; i++) {
            const slot = pd.data.inventory[i];
            if (!slot || !slot.key || slot.count <= 0) continue;

            let bid = typeof keyToId === "function" ? keyToId(slot.key) : 0;
            if (bid <= 0 && typeof resolveItemNameToBlockId === "function") {
                bid = resolveItemNameToBlockId(slot.key);
            }
            if (bid > 0 && itemMgr) {
                itemMgr.spawnBlockDrop(bid, bx, by, bz, slot.count, slot);
            }
            pd.clearSlot(i);
        }

        // 防具4スロットのドロップ漏れ防止
        if (typeof pd.getArmorSlot === "function" && typeof pd.setArmorSlot === "function") {
            for (let a = 0; a < 4; a++) {
                const arm = pd.getArmorSlot(a);
                if (!arm || !arm.key) continue;
                let aBid = typeof keyToId === "function" ? keyToId(arm.key) : 0;
                if (aBid <= 0 && typeof resolveItemNameToBlockId === "function") {
                    aBid = resolveItemNameToBlockId(arm.key);
                }
                if (aBid > 0 && itemMgr) {
                    itemMgr.spawnBlockDrop(aBid, bx, by, bz, 1, arm);
                }
                pd.setArmorSlot(a, null, null);
            }
        }

        const invUI = getInventoryUI();
        if (invUI && typeof invUI.syncFromPlayerData === "function") {
            invUI.syncFromPlayerData();
        }
    }

    function handlePlayerDeath(causeMessage = "力尽きた") {
        if (deathState.active) return;

        const pd = getPlayerData();
        deathState.active = true;
        deathState.cause = causeMessage || "力尽きた";
        pd.data.health = 0;
        pd.data.fireTicks = 0;
        pd.data.fallDistance = 0;
        pd.data.hungerEffectTicks = 0;
        pd.data.regenEffectTicks = 0;
        player.velocity.set(0, 0, 0);

        cancelBowCharge();
        cancelEatState();
        cancelSleepState();
        resetMiningState();
        releaseAllActiveInputs();

        const invUI = getInventoryUI();
        if (invUI && typeof invUI.close === "function") invUI.close();
        const cUI = getContainerUI();
        if (cUI && typeof cUI.close === "function") cUI.close();

        if (document.pointerLockElement && document.exitPointerLock) {
            document.exitPointerLock();
        }

        // Java Edition 準拠: サバイバル死亡時に所持アイテムと経験値(上限100XP)をその場へドロップ
        if (pd.data.gameMode === survivalMode) {
            dropAllInventoryOnDeath();
            const dropXp = Math.min(100, Math.max(0, (pd.data.xpLevel | 0) * 7));
            if (dropXp > 0 && typeof onSpawnXpOrbs === "function") {
                onSpawnXpOrbs(player.position.x, player.position.y + 0.5, player.position.z, dropXp);
            }
            if (typeof pd.resetExperience === "function") {
                pd.resetExperience();
            }
        }

        if (cUI) cUI.updateSurvivalHUD(pd.data, false);
        addChatMessage(`死亡: ${deathState.cause}`, "#ff5555");

        if (_deathCauseEl) _deathCauseEl.textContent = deathState.cause;
        if (_deathScreenEl) _deathScreenEl.style.display = "flex";
    }

    function respawnPlayer() {
        hideDeathScreen();
        const pd = getPlayerData();
        pd.data.health = pd.data.maxHealth;
        resetPlayerHungerState();
        pd.data.fireTicks = 0;
        pd.data.air = pd.data.maxAir;
        pd.data.fallDistance = 0;
        setEnvHurtInvulnTicks(20);
        cancelBowCharge();
        cancelEatState();
        cancelSleepState();

        const cUI = getContainerUI();
        if (cUI) cUI.updateSurvivalHUD(pd.data, false);

        const sp = pd.data.spawnPoint;
        if (getDimension() !== "overworld" && typeof onRespawnToOverworld === "function") {
            onRespawnToOverworld(sp);
            return;
        }
        if (sp && blockTypes.RED_BED) {
            const bedId = getVoxelAtWorld(sp.x, sp.y, sp.z, false);
            if (bedId === blockTypes.RED_BED) {
                const wake = findSafeBedWakePos(sp.x, sp.y, sp.z);
                player.position.set(wake.x, wake.y, wake.z);
                player.prevPosition.copy(player.position);
                player.velocity.set(0, 0, 0);
                addChatMessage("ベッドでリスポーンしました", "#ffff55");
                return;
            }
            pd.data.spawnPoint = null;
            addChatMessage("リスポーン用のベッドが見つかりませんでした", "#ffaa55");
        }

        player.position.set(spawnX, Math.max(getTerrainHeight(spawnX, spawnZ), seaLevel + 2) + 2, spawnZ);
        player.prevPosition.copy(player.position);
        player.velocity.set(0, 0, 0);
        addChatMessage("リスポーンしました", "#ffff55");
    }

    if (_btnDeathRespawn) {
        _btnDeathRespawn.onclick = () => {
            if (!deathState.active) return;
            respawnPlayer();
            const r = typeof getRenderer === "function" ? getRenderer() : null;
            if (r && r.domElement && !("ontouchstart" in window) && r.domElement.requestPointerLock) {
                r.domElement.requestPointerLock();
            }
        };
    }

    if (_btnDeathTitle) {
        _btnDeathTitle.onclick = () => {
            window.location.reload();
        };
    }

    return {
        isBowCharging: () => bowChargeState.active,
        getBowFovMultiplier: () => {
            if (!bowChargeState.active) return 1.0;
            const pullT = Math.min(1.0, bowChargeState.elapsed);
            return 1.0 - (pullT * pullT) * 0.15;
        },
        isActionBlockingSprint: () => eatState.active || bowChargeState.active,
        isSleeping: () => sleepState.active,
        isDead: () => deathState.active,
        cancelBowCharge,
        cancelEatState,
        cancelSleepState,
        hideDeathScreen,
        cancelAll() {
            cancelBowCharge();
            cancelEatState();
            cancelSleepState();
        },
        canStartRightHoldUse,
        setRightHoldUse,
        resetPlayerHungerState,
        addPlayerExhaustion,
        stepPlayerHungerAndRegen,
        trySleepAtBed,
        handlePlayerDeath,
        respawnPlayer,
        update(delta) {
            updateBowCharge(delta);
            updateEating(delta);
            updateSleeping(delta);
        }
    };
}