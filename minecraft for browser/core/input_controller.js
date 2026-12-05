"use strict";

/* ======================================================
   【入力・ポーズ・設定・チャット統合コントローラ】(core/input_controller.js)
   - キーボード (e.code ベース) / マウス / ホイール / ポインターロック
   - モバイル マルチタッチUI (移動・視点・タップ設置・長押し破壊)
   - ポーズメニュー・設定メニュー (描画距離・明るさ)・チャットログ
   ====================================================== */

const INTERACT_SPEED = 150;
const TAP_THRESHOLD = 300;
const TOUCH_SENSITIVITY = 0.005;
const MOUSE_SENSITIVITY = 0.002;
const MAX_CHAT_LOGS = 50;

const CODE_TO_LOGICAL_KEY = {
    KeyW: "w",
    KeyA: "a",
    KeyS: "s",
    KeyD: "d",
    ArrowUp: "arrowup",
    ArrowDown: "arrowdown",
    ArrowLeft: "arrowleft",
    ArrowRight: "arrowright",
    Space: " ",
    ShiftLeft: "shift",
    ShiftRight: "shift"
};

const CODE_TO_HOTBAR_SLOT = {
    Digit1: 0, Digit2: 1, Digit3: 2, Digit4: 3, Digit5: 4,
    Digit6: 5, Digit7: 6, Digit8: 7, Digit9: 8,
    Numpad1: 0, Numpad2: 1, Numpad3: 2, Numpad4: 3, Numpad5: 4,
    Numpad6: 5, Numpad7: 6, Numpad8: 7, Numpad9: 8
};

// --- チャットログシステム ---
const chatContainer = document.getElementById("chat-container");

export function addChatMessage(text, color = "#ffffff", duration = 6000) {
    if (!chatContainer) return;

    while (chatContainer.children.length >= MAX_CHAT_LOGS) {
        chatContainer.removeChild(chatContainer.firstChild);
    }

    const messageEl = document.createElement("div");
    messageEl.className = "chat-message";
    messageEl.innerText = text;
    messageEl.style.color = color;

    chatContainer.appendChild(messageEl);
    chatContainer.scrollTop = chatContainer.scrollHeight;

    setTimeout(() => {
        messageEl.style.opacity = "0";
        setTimeout(() => {
            if (messageEl.parentNode === chatContainer) {
                chatContainer.removeChild(messageEl);
            }
        }, 1000);
    }, duration);
}

window.addChatMessage = addChatMessage;

export function createInputController(deps) {
    const {
        keys,
        getRenderer,
        getInventoryUI,
        getContainerUI,
        getIsPaused,
        setIsPaused,
        getIsInventoryOpen,
        getIsContainerOpen,
        getCanFly,
        getFlightMode,
        setFlightMode,
        setDashActive,
        setSneakActive,
        setJumpRequest,
        addLookDelta,
        onInteractBlock,
        onPlaceRelease = null,
        onTapAttackEntity = null,
        isRightHoldUseMode = null,
        onRightHoldStateChange = null,
        isHoldMiningMode,
        onMiningStateChange,
        onDropHeldItem,
        onResumeClock,
        onResetAccumulators,
        onToggleChunkBorders,
        onSpawnDebugMob,
        onClearMobs,
        onToggleGameMode,
        onCycleWeather = null,
        onCycleCameraMode = null,
        onSwingHand = null,
        getLookSensitivity = () => 1.0
    } = deps;

    const pauseMenu = document.getElementById("pause-menu");
    const mainMenu = document.getElementById("main-menu");
    const settingsMenu = document.getElementById("settings-menu");
    const loadingScreen = document.getElementById("loading-screen");
    const worldConfigMenu = document.getElementById("world-config");
    const worldSelectMenu = document.getElementById("world-select");
    const worldRenameModal = document.getElementById("world-rename-modal");
    const deathScreen = document.getElementById("death-screen");
    const btnOpenSettings = document.getElementById("btn-open-settings");
    const btnOpenSettingsPause = document.getElementById("btn-open-settings-pause");
    const btnSettingsBack = document.getElementById("btn-settings-back");
    const btnSettingsReset = document.getElementById("btn-settings-reset");
    const rangeRenderDist = document.getElementById("range-render-dist");
    const renderDistValLabel = document.getElementById("renderDistVal");
    const brightnessSlider = document.getElementById("brightnessSlider");
    const brightnessValLabel = document.getElementById("brightnessVal");

    let f3Pressed = false;
    let pointerLocked = false;
    let lastSpaceTime = 0;
    let lastWPressTime = 0;
    let isOpenedFromPause = false;
    let renderDistanceTimeout = null;
    let touchInitialized = false;
    let onReleaseTouchState = null;

    const interactIntervalIds = { left: null, right: null, touch: null };

    // モバイルUI表示判定
    const leftControls = document.getElementById("left-controls");
    const rightControls = document.getElementById("right-controls");
    const ua = navigator.userAgent.toLowerCase();
    const isTouchDevice = ua.includes("mobile") || ua.indexOf("ipad") > -1 || (ua.indexOf("macintosh") > -1 && "ontouchend" in document);
    if (leftControls) leftControls.style.display = isTouchDevice ? "block" : "none";
    if (rightControls) rightControls.style.display = isTouchDevice ? "block" : "none";

    function isOverlayVisible(el) {
        return !!(el && el.style.display !== "none" && !el.classList.contains("hidden"));
    }

    function isMainMenuHidden() {
        return !(
            isOverlayVisible(mainMenu) ||
            isOverlayVisible(loadingScreen) ||
            isOverlayVisible(worldConfigMenu) ||
            isOverlayVisible(worldSelectMenu) ||
            isOverlayVisible(worldRenameModal) ||
            isOverlayVisible(deathScreen)
        );
    }

    function isGameplayInputActive() {
        return !!getRenderer() && !getIsPaused() && !getIsInventoryOpen() && !getIsContainerOpen() && isMainMenuHidden();
    }

    function stopInteraction(key = "default", cancelled = false) {
        if (interactIntervalIds[key] != null) {
            clearInterval(interactIntervalIds[key]);
            interactIntervalIds[key] = null;
        }
        if ((key === "left" || key === "touch") && typeof onMiningStateChange === "function") {
            onMiningStateChange(false);
        }
        if ((key === "right" || key === "touch") && typeof onRightHoldStateChange === "function") {
            onRightHoldStateChange(false, !!cancelled);
        }
        if ((key === "right" || key === "touch") && typeof onPlaceRelease === "function") {
            onPlaceRelease();
        }
    }

    function startInteraction(action, key = "default") {
        if (!isGameplayInputActive()) return;
        if (interactIntervalIds[key] != null) {
            clearInterval(interactIntervalIds[key]);
            interactIntervalIds[key] = null;
        }

        // サバイバル採掘時は長押しホールド状態として硬度ベース採掘へ委譲（空振りでもクリック直後に1回腕を振る）
        if (action === "destroy" && typeof isHoldMiningMode === "function" && isHoldMiningMode()) {
            if (typeof onMiningStateChange === "function") {
                onMiningStateChange(true);
            }
            if (typeof onSwingHand === "function") {
                onSwingHand();
            }
            return;
        }

        // 弓など右クリック長押しチャージ系アイテムは連続設置にせずホールド状態へ委譲
        if (action === "place" && (key === "right" || key === "touch") && typeof isRightHoldUseMode === "function" && isRightHoldUseMode()) {
            if (typeof onRightHoldStateChange === "function") {
                onRightHoldStateChange(true, false);
            }
            return;
        }

        onInteractBlock(action);
        if (action === "destroy" && typeof onSwingHand === "function") {
            onSwingHand();
        }
        interactIntervalIds[key] = setInterval(() => {
            if (!isGameplayInputActive()) {
                stopInteraction(key, true);
                return;
            }
            onInteractBlock(action);
        }, INTERACT_SPEED);
    }

    function releaseAllActiveInputs() {
        for (const k in keys) {
            keys[k] = false;
        }
        setDashActive(false);
        setSneakActive(false);
        setJumpRequest(false);
        f3Pressed = false;
        if (typeof onReleaseTouchState === "function") {
            onReleaseTouchState();
        }
        if (typeof onMiningStateChange === "function") {
            onMiningStateChange(false);
        }
        stopInteraction("left", true);
        stopInteraction("right", true);
        stopInteraction("touch", true);
    }

    function updatePauseUI() {
        if (getIsPaused()) {
            releaseAllActiveInputs();
            if (pauseMenu) pauseMenu.style.display = "flex";
        } else {
            if (typeof onResumeClock === "function") onResumeClock();
            if (pauseMenu) pauseMenu.style.display = "none";
        }
    }

    function onCanvasMouseDown(event) {
        const renderer = getRenderer();
        if (!renderer || !isGameplayInputActive() || document.pointerLockElement !== renderer.domElement) return;

        if (event.button === 0) startInteraction("destroy", "left");
        else if (event.button === 2) startInteraction("place", "right");
    }

    // --- タブ切り替え・フォーカス喪失保護 ---
    document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
            releaseAllActiveInputs();
            if (typeof onResetAccumulators === "function") onResetAccumulators();
            if (getRenderer() && isMainMenuHidden() && !getIsPaused()) {
                setIsPaused(true);
                updatePauseUI();
            }
        } else if (typeof onResumeClock === "function") {
            onResumeClock();
        }
    });

    window.addEventListener("blur", () => {
        releaseAllActiveInputs();
    });

    // --- キーボード入力 ---
    window.addEventListener("keydown", (e) => {
        const renderer = getRenderer();
        if (!renderer) return;
        const code = e.code;

        if (code === "F5") {
            e.preventDefault();
            if (!e.repeat && isGameplayInputActive() && typeof onCycleCameraMode === "function") {
                onCycleCameraMode();
            }
            return;
        }

        if (code === "F3") {
            e.preventDefault();
            f3Pressed = true;
            return;
        }
        if (f3Pressed && code === "KeyG") {
            e.preventDefault();
            if (typeof onToggleChunkBorders === "function") onToggleChunkBorders();
            return;
        }
        if (f3Pressed && code === "KeyM") {
            e.preventDefault();
            if (typeof onSpawnDebugMob === "function") onSpawnDebugMob();
            return;
        }
        if (f3Pressed && code === "KeyK") {
            e.preventDefault();
            if (typeof onClearMobs === "function") onClearMobs();
            return;
        }
        if (f3Pressed && code === "KeyN") {
            e.preventDefault();
            if (typeof onToggleGameMode === "function") onToggleGameMode();
            return;
        }
        if (f3Pressed && code === "KeyR") {
            e.preventDefault();
            if (!e.repeat && typeof onCycleWeather === "function") onCycleWeather();
            return;
        }

        // Eキー (コンテナ閉じ / インベントリ開閉)
        if (code === "KeyE") {
            if (getIsPaused() || !isMainMenuHidden()) return;
            e.preventDefault();
            e.stopImmediatePropagation();

            if (getIsContainerOpen()) {
                getContainerUI().close();
                return;
            }
            const invUI = getInventoryUI();
            if (getIsInventoryOpen()) {
                invUI.close();
                if (!getIsPaused() && renderer.domElement.requestPointerLock) {
                    renderer.domElement.requestPointerLock();
                }
            } else {
                invUI.open();
            }
            return;
        }

        // ESCキー (コンテナ閉じ / インベントリ閉じ / ポーズ遷移)
        if (code === "Escape") {
            if (getIsContainerOpen()) {
                getContainerUI().close();
                return;
            }
            if (getIsInventoryOpen()) {
                getInventoryUI().close();
                return;
            }
            if (isMainMenuHidden() && !getIsPaused()) {
                if (document.pointerLockElement === renderer.domElement && document.exitPointerLock) {
                    document.exitPointerLock();
                } else {
                    setIsPaused(true);
                    updatePauseUI();
                }
            }
            return;
        }

        if (!isGameplayInputActive()) return;

        if (CODE_TO_HOTBAR_SLOT[code] !== undefined) {
            getInventoryUI().selectSlot(CODE_TO_HOTBAR_SLOT[code]);
            return;
        }

        if (code === "KeyQ" && !e.repeat) {
            e.preventDefault();
            if (typeof onDropHeldItem === "function") {
                onDropHeldItem(!!(e.ctrlKey || keys["ctrl"]));
            }
            return;
        }

        if (code === "Space") {
            e.preventDefault();
            if (e.repeat) return;
            const now = performance.now();
            if (getCanFly() && now - lastSpaceTime < TAP_THRESHOLD) {
                setFlightMode(!getFlightMode());
                setJumpRequest(false);
            } else if (!getFlightMode()) {
                setJumpRequest(true);
            }
            lastSpaceTime = now;
            keys[" "] = true;
            return;
        }

        if (code === "ControlLeft" || code === "ControlRight") {
            keys["ctrl"] = true;
            if (keys["w"] || keys["arrowup"]) setDashActive(true);
            return;
        }

        if (code === "KeyW" && !e.repeat) {
            const now = performance.now();
            if (keys["ctrl"] || (now - lastWPressTime < TAP_THRESHOLD)) setDashActive(true);
            lastWPressTime = now;
        }

        if (code === "ShiftLeft" || code === "ShiftRight") {
            setSneakActive(true);
            if (!getFlightMode()) setDashActive(false);
        }

        const logical = CODE_TO_LOGICAL_KEY[code];
        if (logical) keys[logical] = true;
    });

    document.addEventListener("keyup", (e) => {
        const code = e.code;
        if (code === "F3") f3Pressed = false;
        if (code === "ControlLeft" || code === "ControlRight") keys["ctrl"] = false;
        if (code === "KeyW") setDashActive(false);
        if (code === "ShiftLeft" || code === "ShiftRight") setSneakActive(false);

        const logical = CODE_TO_LOGICAL_KEY[code];
        if (logical) keys[logical] = false;
    });

    // --- マウス・ホイール・ポインターロック ---
    window.addEventListener("wheel", (e) => {
        if (e.deltaY === 0) return;
        const isOverInvGrid = !!(e.target && e.target.closest && e.target.closest("#inventory"));
        const canScrollHotbar = isGameplayInputActive() || (
            getIsInventoryOpen() && !getIsPaused() && !getIsContainerOpen() && !isOverInvGrid
        );
        if (!canScrollHotbar) return;
        getInventoryUI().stepSlot(e.deltaY > 0 ? 1 : -1);
    }, { passive: true });

    document.addEventListener("mouseup", (event) => {
        if (event.button === 0) stopInteraction("left", false);
        else if (event.button === 2) stopInteraction("right", false);
    }, false);

    window.addEventListener("mousemove", (e) => {
        if (!pointerLocked || !isGameplayInputActive()) return;
        const sens = getLookSensitivity();
        addLookDelta(-e.movementX * MOUSE_SENSITIVITY * sens, -e.movementY * MOUSE_SENSITIVITY * sens);
    });

    document.addEventListener("pointerlockchange", () => {
        const renderer = getRenderer();
        pointerLocked = !!(renderer && document.pointerLockElement === renderer.domElement);

        if (pointerLocked) {
            setIsPaused(false);
            updatePauseUI();
        } else if (!getIsInventoryOpen() && !getIsContainerOpen() && isMainMenuHidden()) {
            setIsPaused(true);
            updatePauseUI();
        }
    });

    const btnResume = document.getElementById("btn-resume");
    if (btnResume) {
        btnResume.addEventListener("click", async (e) => {
            e.preventDefault();
            e.stopPropagation();

            btnResume.blur();
            setIsPaused(false);
            updatePauseUI();

            await new Promise((resolve) => setTimeout(resolve, 100));

            const renderer = getRenderer();
            if (!getIsPaused() && !getIsInventoryOpen() && !getIsContainerOpen() && renderer && renderer.domElement) {
                renderer.domElement.requestPointerLock();
            }
        });
    }

    const btnQuit = document.getElementById("btn-quit");
    if (btnQuit) {
        btnQuit.addEventListener("click", () => {
            window.close();
            setTimeout(() => {
                if (!window.closed) {
                    alert("ブラウザのセキュリティ制限により自動で閉じられませんでした。タブを直接閉じてください。");
                }
            }, 500);
        });
    }

    // --- 設定メニュー制御 ---
    function toggleSettingsMenu(showSettings, fromPause = false) {
        if (!settingsMenu) return;
        settingsMenu.style.display = showSettings ? "flex" : "none";
        if (showSettings) {
            if (mainMenu) mainMenu.style.display = "none";
            if (pauseMenu) pauseMenu.style.display = "none";
            isOpenedFromPause = fromPause;
        } else if (isOpenedFromPause) {
            if (pauseMenu) pauseMenu.style.display = "flex";
        } else if (mainMenu) {
            mainMenu.style.display = "flex";
        }
    }

    if (btnOpenSettings) btnOpenSettings.addEventListener("click", () => toggleSettingsMenu(true, false));
    if (btnOpenSettingsPause) btnOpenSettingsPause.addEventListener("click", () => toggleSettingsMenu(true, true));
    if (btnSettingsBack) btnSettingsBack.addEventListener("click", () => toggleSettingsMenu(false));

    // --- モバイル・タッチUI統合管理 ---
    function bindCanvasTouchControls() {
        if (touchInitialized) return;
        const renderer = getRenderer();
        if (!renderer || !renderer.domElement) return;
        touchInitialized = true;

        const canvas = renderer.domElement;
        let lastForwardTapTime = 0;
        let lastJumpTime = 0;
        let lastSneakTime = 0;
        let sneakToggled = false;

        let lookTouchId = null;
        let lastTouchX = 0, lastTouchY = 0;
        let touchStartTime = 0;
        let touchMoveDist = 0;
        let isLongPress = false;
        let isTouchRightHold = false;
        let touchCanRightHold = false;
        let hasMovedSinceTouchStart = false;
        let longPressTimer = null;

        let moveTouchId = null;
        let moveMouseActive = false;

        const clearMoveDirections = () => {
            keys["w"] = false;
            keys["s"] = false;
            keys["a"] = false;
            keys["d"] = false;
            setDashActive(false);
        };

        const resetMoveTouchState = () => {
            moveTouchId = null;
            moveMouseActive = false;
            clearMoveDirections();
        };

        const resetLookTouchState = (cancelled = true) => {
            lookTouchId = null;
            isLongPress = false;
            isTouchRightHold = false;
            touchCanRightHold = false;
            hasMovedSinceTouchStart = false;
            touchMoveDist = 0;
            if (longPressTimer !== null) {
                clearTimeout(longPressTimer);
                longPressTimer = null;
            }
            stopInteraction("touch", !!cancelled);
        };

        onReleaseTouchState = () => {
            sneakToggled = false;
            resetLookTouchState(true);
            resetMoveTouchState();
        };

        // 十字キー全体で1本指スライド＆斜め移動を処理（隙間タップの貫通・押し直し誤爆を防止）
        const updateDpadDirectionFromPoint = (clientX, clientY, isStart) => {
            const centerEl = document.getElementById("btn-sneak") || leftControls;
            if (!centerEl) return;
            const rect = centerEl.getBoundingClientRect();
            const cx = rect.left + rect.width * 0.5;
            const cy = rect.top + rect.height * 0.5;
            const dx = clientX - cx;
            const dy = clientY - cy;
            const absX = Math.abs(dx);
            const absY = Math.abs(dy);
            const dist = Math.hypot(dx, dy);

            if (dist < 14) {
                clearMoveDirections();
                return;
            }

            const nextW = (dy < -14) && (-dy >= absX * 0.42);
            const nextS = (dy > 14) && (dy >= absX * 0.42);
            const nextA = (dx < -14) && (-dx >= absY * 0.42);
            const nextD = (dx > 14) && (dx >= absY * 0.42);

            if (isStart && nextW) {
                const now = performance.now();
                if (now - lastForwardTapTime < TAP_THRESHOLD) setDashActive(true);
                lastForwardTapTime = now;
            } else if (!nextW) {
                setDashActive(false);
            }

            keys["w"] = nextW;
            keys["s"] = nextS;
            keys["a"] = nextA;
            keys["d"] = nextD;
        };

        if (leftControls) {
            leftControls.addEventListener("touchstart", (e) => {
                if (e.target && e.target.closest && e.target.closest("#btn-sneak")) return;
                e.preventDefault();
                e.stopPropagation();
                if (!isGameplayInputActive()) return;
                for (let i = 0; i < e.changedTouches.length; i++) {
                    const t = e.changedTouches[i];
                    if (moveTouchId === null) {
                        moveTouchId = t.identifier;
                        updateDpadDirectionFromPoint(t.clientX, t.clientY, true);
                        break;
                    }
                }
            }, { passive: false });

            leftControls.addEventListener("touchmove", (e) => {
                if (moveTouchId === null) return;
                e.preventDefault();
                e.stopPropagation();
                if (!isGameplayInputActive()) {
                    resetMoveTouchState();
                    return;
                }
                for (let i = 0; i < e.changedTouches.length; i++) {
                    const t = e.changedTouches[i];
                    if (t.identifier === moveTouchId) {
                        updateDpadDirectionFromPoint(t.clientX, t.clientY, false);
                        break;
                    }
                }
            }, { passive: false });

            const onDpadTouchEnd = (e) => {
                if (moveTouchId === null) return;
                for (let i = 0; i < e.changedTouches.length; i++) {
                    if (e.changedTouches[i].identifier === moveTouchId) {
                        e.preventDefault();
                        e.stopPropagation();
                        resetMoveTouchState();
                        break;
                    }
                }
            };
            leftControls.addEventListener("touchend", onDpadTouchEnd, { passive: false });
            leftControls.addEventListener("touchcancel", onDpadTouchEnd, { passive: false });

            leftControls.addEventListener("mousedown", (e) => {
                if (e.target && e.target.closest && e.target.closest("#btn-sneak")) return;
                e.preventDefault();
                e.stopPropagation();
                if (!isGameplayInputActive()) return;
                moveMouseActive = true;
                updateDpadDirectionFromPoint(e.clientX, e.clientY, true);
            });
            window.addEventListener("mousemove", (e) => {
                if (!moveMouseActive) return;
                if (!isGameplayInputActive()) { resetMoveTouchState(); return; }
                updateDpadDirectionFromPoint(e.clientX, e.clientY, false);
            });
            window.addEventListener("mouseup", () => {
                if (moveMouseActive) resetMoveTouchState();
            });
        }

        const btnJump = document.getElementById("btn-jump");
        if (btnJump) {
            const onJumpStart = (e) => {
                e.preventDefault(); e.stopPropagation();
                if (!isGameplayInputActive()) return;
                const now = performance.now();
                if (getCanFly() && now - lastJumpTime < TAP_THRESHOLD) {
                    setFlightMode(!getFlightMode());
                    keys[" "] = false;
                    setJumpRequest(false);
                } else {
                    // 飛行・水中浮上・ハシゴ登り・連続ジャンプのすべてで共通して Space 押下扱いとする
                    keys[" "] = true;
                    if (!getFlightMode()) {
                        setJumpRequest(true);
                    }
                }
                lastJumpTime = now;
            };
            const onJumpEnd = (e) => {
                e.preventDefault(); e.stopPropagation();
                keys[" "] = false;
                setJumpRequest(false);
            };
            btnJump.addEventListener("touchstart", onJumpStart, { passive: false });
            btnJump.addEventListener("touchend", onJumpEnd, { passive: false });
            btnJump.addEventListener("touchcancel", onJumpEnd, { passive: false });
            btnJump.addEventListener("mousedown", onJumpStart);
            btnJump.addEventListener("mouseup", onJumpEnd);
            btnJump.addEventListener("mouseleave", onJumpEnd);
        }

        const btnSneak = document.getElementById("btn-sneak");
        if (btnSneak) {
            const onSneakStart = (e) => {
                e.preventDefault(); e.stopPropagation();
                if (!isGameplayInputActive()) return;
                const now = performance.now();
                if (now - lastSneakTime < TAP_THRESHOLD) {
                    sneakToggled = !sneakToggled;
                    keys["shift"] = sneakToggled;
                    setSneakActive(sneakToggled);
                } else {
                    keys["shift"] = true;
                    setSneakActive(true);
                }
                lastSneakTime = now;
            };
            const onSneakEnd = (e) => {
                e.preventDefault(); e.stopPropagation();
                if (!sneakToggled) {
                    keys["shift"] = false;
                    setSneakActive(false);
                }
            };
            btnSneak.addEventListener("touchstart", onSneakStart, { passive: false });
            btnSneak.addEventListener("touchend", onSneakEnd, { passive: false });
            btnSneak.addEventListener("touchcancel", onSneakEnd, { passive: false });
        }

        const btnInvOpen = document.getElementById("btn-inventory");
        if (btnInvOpen) {
            const openInv = (e) => {
                e.preventDefault(); e.stopPropagation();
                if (getIsPaused() || !isMainMenuHidden()) return;
                resetLookTouchState();
                getInventoryUI().open();
            };
            btnInvOpen.addEventListener("touchstart", openInv, { passive: false });
            btnInvOpen.addEventListener("mousedown", openInv);
        }

        const btnInvClose = document.getElementById("btn-inventory-close");
        if (btnInvClose) {
            const closeInv = (e) => {
                e.preventDefault(); e.stopPropagation();
                getInventoryUI().close();
            };
            btnInvClose.addEventListener("touchstart", closeInv, { passive: false });
            btnInvClose.addEventListener("mousedown", closeInv);
        }

        const btnPause = document.getElementById("btn-pause");
        if (btnPause) {
            const togglePause = (e) => {
                if (getIsInventoryOpen() || !isMainMenuHidden()) return;
                e.preventDefault(); e.stopPropagation();
                const next = !getIsPaused();
                setIsPaused(next);
                updatePauseUI();
                if (next) {
                    resetLookTouchState();
                    if (document.pointerLockElement && document.exitPointerLock) {
                        document.exitPointerLock();
                    }
                }
            };
            btnPause.addEventListener("touchstart", togglePause, { passive: false });
            btnPause.addEventListener("mousedown", togglePause);
        }

        const hotbarEl = document.getElementById("hotbar");
        const touchControlsTopEl = document.getElementById("touch-controls-top");
        const dpadChildBtns = [
            document.getElementById("dpad-up"),
            document.getElementById("dpad-down"),
            document.getElementById("dpad-left"),
            document.getElementById("dpad-right"),
            document.getElementById("btn-sneak")
        ];

        const isPointInRectPad = (el, x, y, pad) => {
            if (!el || el.style.display === "none") return false;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            return (x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad);
        };

        const isPointInTouchControlGuardZone = (x, y) => {
            // 十字キーははみ出しボタンを含めた外接矩形＋14pxを完全保護（斜め四隅の隙間誤爆をゼロ化）
            if (leftControls && leftControls.style.display !== "none") {
                const lr = leftControls.getBoundingClientRect();
                if (lr.width > 0 && lr.height > 0) {
                    let minX = lr.left, maxX = lr.right, minY = lr.top, maxY = lr.bottom;
                    for (let i = 0; i < dpadChildBtns.length; i++) {
                        const b = dpadChildBtns[i];
                        if (!b) continue;
                        const br = b.getBoundingClientRect();
                        if (br.width <= 0 || br.height <= 0) continue;
                        if (br.left < minX) minX = br.left;
                        if (br.right > maxX) maxX = br.right;
                        if (br.top < minY) minY = br.top;
                        if (br.bottom > maxY) maxY = br.bottom;
                    }
                    if (x >= minX - 14 && x <= maxX + 14 && y >= minY - 14 && y <= maxY + 14) {
                        return true;
                    }
                }
            }
            if (isPointInRectPad(rightControls, x, y, 16)) return true;
            if (isPointInRectPad(hotbarEl, x, y, 10)) return true;
            if (isPointInRectPad(btnInvOpen, x, y, 12)) return true;
            if (isPointInRectPad(touchControlsTopEl, x, y, 12)) return true;
            return false;
        };

        canvas.addEventListener("touchstart", (e) => {
            if (!isGameplayInputActive()) return;
            e.preventDefault();
            for (let i = 0; i < e.changedTouches.length; i++) {
                const touch = e.changedTouches[i];
                // 移動用の指や各UIボタン周辺・十字キーの隙間に触れた指は視点・攻撃・破壊に絶対使わない
                if (touch.identifier === moveTouchId) continue;
                if (isPointInTouchControlGuardZone(touch.clientX, touch.clientY)) continue;

                if (lookTouchId === null) {
                    lookTouchId = touch.identifier;
                    lastTouchX = touch.clientX;
                    lastTouchY = touch.clientY;
                    touchStartTime = performance.now();
                    touchMoveDist = 0;
                    isLongPress = false;
                    isTouchRightHold = false;
                    hasMovedSinceTouchStart = false;
                    touchCanRightHold = (typeof isRightHoldUseMode === "function") && !!isRightHoldUseMode();

                    if (touchCanRightHold) {
                        // 弓・食料は短めの長押し(180ms)で引き絞り/食事へ移行（そのままドラッグで照準調整可）
                        longPressTimer = setTimeout(() => {
                            if (lookTouchId === null || !isGameplayInputActive()) return;
                            isLongPress = true;
                            isTouchRightHold = true;
                            startInteraction("place", "touch");
                        }, 180);
                    } else {
                        longPressTimer = setTimeout(() => {
                            if (lookTouchId === null || !isGameplayInputActive()) return;
                            isLongPress = true;
                            isTouchRightHold = false;
                            startInteraction("destroy", "touch");
                        }, 450);
                    }
                    break;
                }
            }
        }, { passive: false });

        canvas.addEventListener("touchmove", (e) => {
            if (!isGameplayInputActive()) return;
            e.preventDefault();
            for (let i = 0; i < e.changedTouches.length; i++) {
                const touch = e.changedTouches[i];
                if (touch.identifier === lookTouchId) {
                    const dx = touch.clientX - lastTouchX;
                    const dy = touch.clientY - lastTouchY;
                    const sens = getLookSensitivity();
                    addLookDelta(-dx * TOUCH_SENSITIVITY * sens, -dy * TOUCH_SENSITIVITY * sens);
                    lastTouchX = touch.clientX;
                    lastTouchY = touch.clientY;
                    touchMoveDist += Math.hypot(dx, dy);

                    const cancelMoveLimit = touchCanRightHold ? 22 : 12;
                    if (!hasMovedSinceTouchStart && touchMoveDist > cancelMoveLimit) {
                        hasMovedSinceTouchStart = true;
                        // 引き絞り/食事開始前なら視点スワイプとみなしてタイマーを解除
                        if (!isLongPress && longPressTimer !== null) {
                            clearTimeout(longPressTimer);
                            longPressTimer = null;
                        }
                    }
                    break;
                }
            }
        }, { passive: false });

        const handleTouchEndOrCancel = (e, isCancel) => {
            for (let i = 0; i < e.changedTouches.length; i++) {
                const touch = e.changedTouches[i];
                if (touch.identifier === lookTouchId) {
                    e.preventDefault();
                    const wasLong = isLongPress;
                    const wasRightHold = isTouchRightHold;
                    const moved = hasMovedSinceTouchStart;
                    const duration = performance.now() - touchStartTime;

                    // 弓チャージ解放時は cancelled = isCancel（touchend なら発射、touchcancel なら中止）
                    resetLookTouchState(wasRightHold ? isCancel : true);

                    if (!isCancel && isGameplayInputActive() && !wasLong && !moved && duration < 300) {
                        // 本家タッチ操作準拠: 照準先にモブがいればタップで即攻撃（ハサミ・染料は右クリック操作）
                        if (typeof onTapAttackEntity === "function" && onTapAttackEntity()) {
                            break;
                        }
                        onInteractBlock("place");
                        // 空や非対象をタップしたときも腕を振る（チェスト等でUIが開いた直後は抑止）
                        if (isGameplayInputActive() && typeof onSwingHand === "function") {
                            onSwingHand();
                        }
                    }
                    break;
                }
            }
        };

        canvas.addEventListener("touchend", (e) => handleTouchEndOrCancel(e, false), { passive: false });
        canvas.addEventListener("touchcancel", (e) => handleTouchEndOrCancel(e, true), { passive: false });
    }

    return {
        get pointerLocked() { return pointerLocked; },
        onCanvasMouseDown,
        bindCanvasTouchControls,
        stopInteraction,
        releaseAllActiveInputs,
        updatePauseUI
    };
}