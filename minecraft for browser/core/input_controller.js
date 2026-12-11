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

const FALLBACK_KEYBINDS = Object.freeze({
    forward: "KeyW",
    backward: "KeyS",
    left: "KeyA",
    right: "KeyD",
    jump: "Space",
    sneak: "ShiftLeft",
    sprint: "ControlLeft",
    inventory: "KeyE",
    drop: "KeyQ",
    camera: "F5"
});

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
        getLookSensitivity = () => 1.0,
        isCapturingKeybind = () => false,
        onSaveTouchLayout = null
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

    let f3Pressed = false;
    let pointerLocked = false;
    let lastSpaceTime = 0;
    let lastWPressTime = 0;
    let isOpenedFromPause = false;
    let touchInitialized = false;
    let onReleaseTouchState = null;
    let onClearTouchSneak = null;

    // カスタマイズ可能なキーボード＆マウス動作設定
    let keybinds = { ...FALLBACK_KEYBINDS };
    let invertY = false;
    let sneakToggleMode = false;
    let sprintToggleMode = false;
    let kbSneakToggled = false;
    let kbSprintToggled = false;
    const boundKeySet = new Set(Object.values(keybinds));

    function rebuildBoundKeySet() {
        boundKeySet.clear();
        for (const code of Object.values(keybinds)) {
            if (code) boundKeySet.add(code);
        }
    }

    function applyControlSettings(cfg) {
        if (!cfg || typeof cfg !== "object") return;
        if (cfg.keybinds && typeof cfg.keybinds === "object") {
            keybinds = { ...FALLBACK_KEYBINDS, ...cfg.keybinds };
            rebuildBoundKeySet();
        }
        invertY = !!cfg.invertY;
        const nextSneakToggle = !!cfg.sneakToggle;
        const nextSprintToggle = !!cfg.sprintToggle;
        if (!nextSneakToggle && kbSneakToggled) {
            kbSneakToggled = false;
            keys["shift"] = false;
            setSneakActive(false);
        }
        if (!nextSprintToggle && kbSprintToggled) {
            kbSprintToggled = false;
            setDashActive(false);
        }
        sneakToggleMode = nextSneakToggle;
        sprintToggleMode = nextSprintToggle;
    }

    function matchesActionCode(code, actionId, secondaryCode = null) {
        if (keybinds[actionId] === code) return true;
        // 副キー（矢印キー・右Shift・右Ctrl等）は他アクションへ明示割り当てされていない場合のみ有効
        if (secondaryCode && code === secondaryCode && !boundKeySet.has(secondaryCode)) {
            return true;
        }
        return false;
    }

    const interactIntervalIds = { left: null, right: null, touch: null };

    // モバイル・タッチUI統合設定管理
    const touchHudRoot = document.getElementById("touch-hud-root");
    const leftControls = document.getElementById("left-controls");
    const rightControls = document.getElementById("right-controls");
    const ua = navigator.userAgent.toLowerCase();
    const isTouchDevice = ua.includes("mobile") || ua.indexOf("ipad") > -1 || (ua.indexOf("macintosh") > -1 && "ontouchend" in document);

    let touchSettings = {
        touchMode: "joystick_crosshair",
        touchVisibility: "auto",
        touchSensitivity: 100,
        touchButtonSize: 100,
        touchOpacity: 75,
        swapJumpSneak: false,
        touchAutoSprint: true,
        touchLeftHanded: false,
        touchLayout: {}
    };

    function shouldShowTouchHud() {
        if (touchSettings.touchVisibility === "always") return true;
        if (touchSettings.touchVisibility === "hidden") return false;
        return isTouchDevice;
    }

    function applyCustomTouchLayout(layoutMap) {
        if (!touchHudRoot) return;
        const els = touchHudRoot.querySelectorAll(".touch-draggable-el");
        const map = (layoutMap && typeof layoutMap === "object") ? layoutMap : {};
        for (let i = 0; i < els.length; i++) {
            const el = els[i];
            const id = el.dataset.layoutId;
            const entry = id ? map[id] : null;
            if (entry && Number.isFinite(entry.x) && Number.isFinite(entry.y)) {
                const itemScale = Number.isFinite(entry.scale) ? entry.scale : 1.0;
                el.style.left = `${(entry.x * 100).toFixed(2)}vw`;
                el.style.top = `${(entry.y * 100).toFixed(2)}dvh`;
                el.style.right = "auto";
                el.style.bottom = "auto";
                el.style.transformOrigin = "center center";
                el.style.transform = `translate(-50%, -50%) scale(calc(var(--touch-scale, 1) * ${itemScale.toFixed(2)}))`;
                el.dataset.hasCustomPos = "true";
            } else {
                el.style.left = "";
                el.style.top = "";
                el.style.right = "";
                el.style.bottom = "";
                el.style.transformOrigin = "";
                el.style.transform = "";
                delete el.dataset.hasCustomPos;
            }
        }
    }

    function applyTouchSettings(cfg) {
        if (cfg && typeof cfg === "object") {
            touchSettings = {
                touchMode: cfg.touchMode || "joystick_crosshair",
                touchVisibility: cfg.touchVisibility || "auto",
                touchSensitivity: Number.isFinite(cfg.touchSensitivity) ? cfg.touchSensitivity : 100,
                touchButtonSize: Number.isFinite(cfg.touchButtonSize) ? cfg.touchButtonSize : 100,
                touchOpacity: Number.isFinite(cfg.touchOpacity) ? cfg.touchOpacity : 75,
                swapJumpSneak: !!cfg.swapJumpSneak,
                touchAutoSprint: cfg.touchAutoSprint !== false,
                touchLeftHanded: !!cfg.touchLeftHanded,
                touchLayout: (cfg.touchLayout && typeof cfg.touchLayout === "object") ? cfg.touchLayout : {}
            };
        }

        if (touchHudRoot) {
            touchHudRoot.style.display = shouldShowTouchHud() ? "block" : "none";
            touchHudRoot.dataset.touchMode = touchSettings.touchMode;
            touchHudRoot.dataset.leftHanded = touchSettings.touchLeftHanded ? "true" : "false";
            touchHudRoot.dataset.swapJs = touchSettings.swapJumpSneak ? "true" : "false";
            touchHudRoot.style.setProperty("--touch-scale", (touchSettings.touchButtonSize / 100.0).toFixed(2));
            touchHudRoot.style.setProperty("--touch-opacity", (touchSettings.touchOpacity / 100.0).toFixed(2));
            applyCustomTouchLayout(touchSettings.touchLayout);
        }
    }

    applyTouchSettings(touchSettings);

    // --- タッチボタン自由レイアウト編集モード ---
    const touchLayoutEditor = document.getElementById("touch-layout-editor");
    const editorSelectedNameEl = document.getElementById("touch-editor-selected-name");
    const rangeEditorItemScale = document.getElementById("range-editor-item-scale");
    const editorItemScaleVal = document.getElementById("editorItemScaleVal");
    const btnEditorResetOne = document.getElementById("btn-editor-reset-one");
    const btnEditorResetAll = document.getElementById("btn-editor-reset-all");
    const btnEditorCancel = document.getElementById("btn-editor-cancel");
    const btnEditorSave = document.getElementById("btn-editor-save");

    const LAYOUT_ITEM_LABELS = Object.freeze({
        "move-pad": "移動スティック / 十字キー",
        "btn-jump": "ジャンプ",
        "btn-sneak": "スニーク",
        "btn-sprint": "ダッシュ",
        "btn-attack": "攻撃・破壊",
        "btn-use": "設置・使用"
    });

    let isLayoutEditing = false;
    let draftTouchLayout = {};
    let selectedLayoutId = null;
    let dragPointerId = null;
    let dragTargetEl = null;
    let dragTargetId = null;
    let dragOffsetX = 0;
    let dragOffsetY = 0;

    function cloneLayoutMap(src) {
        const out = {};
        if (!src || typeof src !== "object") return out;
        for (const [k, v] of Object.entries(src)) {
            if (v && typeof v === "object" && Number.isFinite(v.x) && Number.isFinite(v.y)) {
                out[k] = { x: v.x, y: v.y, scale: Number.isFinite(v.scale) ? v.scale : 1.0 };
            }
        }
        return out;
    }

    function syncEditorSelectionUI() {
        if (!touchHudRoot) return;
        const els = touchHudRoot.querySelectorAll(".touch-draggable-el");
        for (let i = 0; i < els.length; i++) {
            els[i].classList.toggle("is-editor-selected", els[i].dataset.layoutId === selectedLayoutId);
        }

        if (!selectedLayoutId) {
            if (editorSelectedNameEl) editorSelectedNameEl.textContent = "ボタンをドラッグして移動（タップでサイズ調整）";
            if (rangeEditorItemScale) {
                rangeEditorItemScale.disabled = true;
                rangeEditorItemScale.value = "100";
            }
            if (editorItemScaleVal) editorItemScaleVal.textContent = "100%";
            if (btnEditorResetOne) btnEditorResetOne.disabled = true;
            return;
        }

        const label = LAYOUT_ITEM_LABELS[selectedLayoutId] || selectedLayoutId;
        const entry = draftTouchLayout[selectedLayoutId];
        const scalePct = Math.round((entry && Number.isFinite(entry.scale) ? entry.scale : 1.0) * 100);
        if (editorSelectedNameEl) editorSelectedNameEl.textContent = `選択中: ${label}`;
        if (rangeEditorItemScale) {
            rangeEditorItemScale.disabled = false;
            rangeEditorItemScale.value = String(scalePct);
        }
        if (editorItemScaleVal) editorItemScaleVal.textContent = `${scalePct}%`;
        if (btnEditorResetOne) btnEditorResetOne.disabled = false;
    }

    function ensureDraftEntryFromCurrentRect(el, id) {
        if (draftTouchLayout[id]) return draftTouchLayout[id];
        const rect = el.getBoundingClientRect();
        const vw = Math.max(1, window.innerWidth);
        const vh = Math.max(1, window.innerHeight);
        const entry = {
            x: Math.max(0.05, Math.min(0.95, (rect.left + rect.width * 0.5) / vw)),
            y: Math.max(0.10, Math.min(0.93, (rect.top + rect.height * 0.5) / vh)),
            scale: 1.0
        };
        draftTouchLayout[id] = entry;
        return entry;
    }

    function openTouchLayoutEditor() {
        if (!touchLayoutEditor || !touchHudRoot || isLayoutEditing) return;
        releaseAllActiveInputs();
        isLayoutEditing = true;
        draftTouchLayout = cloneLayoutMap(touchSettings.touchLayout);
        selectedLayoutId = null;
        dragPointerId = null;
        dragTargetEl = null;
        dragTargetId = null;

        // <canvas> より必ず後ろ(body末尾)へ移し、position: static で重なり順の封じ込めを解除する
        document.body.appendChild(touchLayoutEditor);
        touchLayoutEditor.style.position = "static";

        if (settingsMenu) settingsMenu.style.display = "none";
        touchLayoutEditor.style.display = "block";
        touchHudRoot.classList.add("is-layout-editing");
        touchHudRoot.style.display = "block";
        applyCustomTouchLayout(draftTouchLayout);
        syncEditorSelectionUI();
    }

    function closeTouchLayoutEditor(saveChanges) {
        if (!isLayoutEditing) return;
        isLayoutEditing = false;
        if (dragTargetEl) dragTargetEl.classList.remove("is-editor-dragging");
        dragPointerId = null;
        dragTargetEl = null;
        dragTargetId = null;
        selectedLayoutId = null;

        if (touchLayoutEditor) touchLayoutEditor.style.display = "none";
        if (touchHudRoot) {
            touchHudRoot.classList.remove("is-layout-editing");
            const els = touchHudRoot.querySelectorAll(".touch-draggable-el");
            for (let i = 0; i < els.length; i++) {
                els[i].classList.remove("is-editor-selected", "is-editor-dragging");
            }
        }

        if (saveChanges && typeof onSaveTouchLayout === "function") {
            onSaveTouchLayout(cloneLayoutMap(draftTouchLayout));
        } else {
            applyTouchSettings(touchSettings);
        }

        if (settingsMenu) settingsMenu.style.display = "flex";
    }

    if (touchHudRoot) {
        touchHudRoot.addEventListener("pointerdown", (e) => {
            if (!isLayoutEditing) return;
            const target = e.target && e.target.closest ? e.target.closest(".touch-draggable-el") : null;
            if (!target) return;
            const id = target.dataset.layoutId;
            if (!id) return;

            e.preventDefault();
            e.stopPropagation();

            selectedLayoutId = id;
            const rect = target.getBoundingClientRect();
            const cx = rect.left + rect.width * 0.5;
            const cy = rect.top + rect.height * 0.5;
            dragOffsetX = e.clientX - cx;
            dragOffsetY = e.clientY - cy;
            dragPointerId = e.pointerId;
            dragTargetEl = target;
            dragTargetId = id;

            ensureDraftEntryFromCurrentRect(target, id);
            applyCustomTouchLayout(draftTouchLayout);
            target.classList.add("is-editor-dragging");
            syncEditorSelectionUI();
        }, true);

        // 編集中は既存タッチイベントが下層ハンドラへ届かないよう遮断
        const blockDuringEdit = (e) => {
            if (!isLayoutEditing) return;
            e.preventDefault();
            e.stopPropagation();
        };
        touchHudRoot.addEventListener("touchstart", blockDuringEdit, { capture: true, passive: false });
        touchHudRoot.addEventListener("mousedown", blockDuringEdit, true);
    }

    window.addEventListener("pointermove", (e) => {
        if (!isLayoutEditing || dragPointerId === null || e.pointerId !== dragPointerId || !dragTargetId) return;
        e.preventDefault();
        const vw = Math.max(1, window.innerWidth);
        const vh = Math.max(1, window.innerHeight);
        const nextCx = e.clientX - dragOffsetX;
        const nextCy = e.clientY - dragOffsetY;
        const entry = draftTouchLayout[dragTargetId] || { x: 0.5, y: 0.5, scale: 1.0 };
        entry.x = Math.max(0.05, Math.min(0.95, nextCx / vw));
        entry.y = Math.max(0.14, Math.min(0.93, nextCy / vh));
        draftTouchLayout[dragTargetId] = entry;
        applyCustomTouchLayout(draftTouchLayout);
    }, { passive: false });

    const endEditorDrag = (e) => {
        if (!isLayoutEditing || dragPointerId === null || e.pointerId !== dragPointerId) return;
        if (dragTargetEl) dragTargetEl.classList.remove("is-editor-dragging");
        dragPointerId = null;
        dragTargetEl = null;
        dragTargetId = null;
    };
    window.addEventListener("pointerup", endEditorDrag);
    window.addEventListener("pointercancel", endEditorDrag);

    if (rangeEditorItemScale) {
        rangeEditorItemScale.addEventListener("input", (e) => {
            if (!isLayoutEditing || !selectedLayoutId || !touchHudRoot) return;
            const el = touchHudRoot.querySelector(`[data-layout-id="${selectedLayoutId}"]`);
            if (!el) return;
            const entry = ensureDraftEntryFromCurrentRect(el, selectedLayoutId);
            const pct = Math.max(60, Math.min(160, parseInt(e.target.value, 10) || 100));
            entry.scale = pct / 100.0;
            if (editorItemScaleVal) editorItemScaleVal.textContent = `${pct}%`;
            applyCustomTouchLayout(draftTouchLayout);
        });
    }

    if (btnEditorResetOne) {
        btnEditorResetOne.addEventListener("click", () => {
            if (!isLayoutEditing || !selectedLayoutId) return;
            delete draftTouchLayout[selectedLayoutId];
            applyCustomTouchLayout(draftTouchLayout);
            syncEditorSelectionUI();
        });
    }

    if (btnEditorResetAll) {
        btnEditorResetAll.addEventListener("click", () => {
            if (!isLayoutEditing) return;
            draftTouchLayout = {};
            selectedLayoutId = null;
            applyCustomTouchLayout(draftTouchLayout);
            syncEditorSelectionUI();
        });
    }

    if (btnEditorCancel) {
        btnEditorCancel.addEventListener("click", () => closeTouchLayoutEditor(false));
    }

    if (btnEditorSave) {
        btnEditorSave.addEventListener("click", () => closeTouchLayoutEditor(true));
    }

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
        return !isLayoutEditing && !!getRenderer() && !getIsPaused() && !getIsInventoryOpen() && !getIsContainerOpen() && isMainMenuHidden();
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
        kbSneakToggled = false;
        kbSprintToggled = false;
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

    function clearSneakInput() {
        kbSneakToggled = false;
        keys["shift"] = false;
        setSneakActive(false);
        if (typeof onClearTouchSneak === "function") {
            onClearTouchSneak();
        }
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

    // --- キーボード入力（カスタマイズキー割り当て・長押し/切替モード対応） ---
    window.addEventListener("keydown", (e) => {
        if (typeof isCapturingKeybind === "function" && isCapturingKeybind()) return;
        if (isLayoutEditing) {
            if (e.code === "Escape") {
                e.preventDefault();
                closeTouchLayoutEditor(false);
            }
            return;
        }
        const activeTag = document.activeElement && document.activeElement.tagName;
        if (activeTag === "INPUT" || activeTag === "TEXTAREA") return;

        const renderer = getRenderer();
        if (!renderer) return;
        const code = e.code;

        if (matchesActionCode(code, "camera")) {
            if (isGameplayInputActive()) {
                e.preventDefault();
                if (!e.repeat && typeof onCycleCameraMode === "function") {
                    onCycleCameraMode();
                }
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

        // インベントリキー (コンテナ閉じ / インベントリ開閉)
        if (matchesActionCode(code, "inventory")) {
            if (getIsPaused() || !isMainMenuHidden()) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            if (e.repeat) return;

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

        if (matchesActionCode(code, "drop")) {
            e.preventDefault();
            if (!e.repeat && typeof onDropHeldItem === "function") {
                onDropHeldItem(!!(e.ctrlKey || keys["ctrl"]));
            }
            return;
        }

        if (matchesActionCode(code, "jump")) {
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

        const sprintSecondary = (keybinds.sprint === "ControlLeft") ? "ControlRight" : null;
        if (matchesActionCode(code, "sprint", sprintSecondary)) {
            if (code === "Tab" || code === "AltLeft" || code === "AltRight") e.preventDefault();
            if (sprintToggleMode) {
                if (!e.repeat) {
                    kbSprintToggled = !kbSprintToggled;
                    if (kbSprintToggled) {
                        if (keys["w"] || keys["arrowup"]) setDashActive(true);
                    } else {
                        setDashActive(false);
                    }
                }
            } else {
                keys["ctrl"] = true;
                if (keys["w"] || keys["arrowup"]) setDashActive(true);
            }
            return;
        }

        const sneakSecondary = (keybinds.sneak === "ShiftLeft") ? "ShiftRight" : null;
        if (matchesActionCode(code, "sneak", sneakSecondary)) {
            if (code === "Tab" || code === "AltLeft" || code === "AltRight") e.preventDefault();
            if (sneakToggleMode && !getFlightMode()) {
                if (!e.repeat) {
                    kbSneakToggled = !kbSneakToggled;
                    keys["shift"] = kbSneakToggled;
                    setSneakActive(kbSneakToggled);
                    if (kbSneakToggled) setDashActive(false);
                }
            } else {
                keys["shift"] = true;
                setSneakActive(true);
                if (!getFlightMode()) setDashActive(false);
            }
            return;
        }

        if (matchesActionCode(code, "forward", "ArrowUp")) {
            if (code === "ArrowUp" || code === "Tab") e.preventDefault();
            if (!e.repeat) {
                const now = performance.now();
                if (keys["ctrl"] || kbSprintToggled || (now - lastWPressTime < TAP_THRESHOLD)) {
                    setDashActive(true);
                }
                lastWPressTime = now;
            }
            keys[code === "ArrowUp" && keybinds.forward !== "ArrowUp" ? "arrowup" : "w"] = true;
            return;
        }

        if (matchesActionCode(code, "backward", "ArrowDown")) {
            if (code === "ArrowDown" || code === "Tab") e.preventDefault();
            keys[code === "ArrowDown" && keybinds.backward !== "ArrowDown" ? "arrowdown" : "s"] = true;
            return;
        }

        if (matchesActionCode(code, "left", "ArrowLeft")) {
            if (code === "ArrowLeft" || code === "Tab") e.preventDefault();
            keys[code === "ArrowLeft" && keybinds.left !== "ArrowLeft" ? "arrowleft" : "a"] = true;
            return;
        }

        if (matchesActionCode(code, "right", "ArrowRight")) {
            if (code === "ArrowRight" || code === "Tab") e.preventDefault();
            keys[code === "ArrowRight" && keybinds.right !== "ArrowRight" ? "arrowright" : "d"] = true;
            return;
        }
    });

    document.addEventListener("keyup", (e) => {
        const code = e.code;
        if (code === "F3") f3Pressed = false;

        if (matchesActionCode(code, "jump")) {
            keys[" "] = false;
            return;
        }

        const sprintSecondary = (keybinds.sprint === "ControlLeft") ? "ControlRight" : null;
        if (matchesActionCode(code, "sprint", sprintSecondary)) {
            if (!sprintToggleMode) {
                keys["ctrl"] = false;
            }
            return;
        }

        const sneakSecondary = (keybinds.sneak === "ShiftLeft") ? "ShiftRight" : null;
        if (matchesActionCode(code, "sneak", sneakSecondary)) {
            if (!sneakToggleMode || getFlightMode()) {
                kbSneakToggled = false;
                keys["shift"] = false;
                setSneakActive(false);
            }
            return;
        }

        if (matchesActionCode(code, "forward", "ArrowUp")) {
            keys[code === "ArrowUp" && keybinds.forward !== "ArrowUp" ? "arrowup" : "w"] = false;
            if (!keys["w"] && !keys["arrowup"]) {
                setDashActive(false);
            }
            return;
        }

        if (matchesActionCode(code, "backward", "ArrowDown")) {
            keys[code === "ArrowDown" && keybinds.backward !== "ArrowDown" ? "arrowdown" : "s"] = false;
            return;
        }

        if (matchesActionCode(code, "left", "ArrowLeft")) {
            keys[code === "ArrowLeft" && keybinds.left !== "ArrowLeft" ? "arrowleft" : "a"] = false;
            return;
        }

        if (matchesActionCode(code, "right", "ArrowRight")) {
            keys[code === "ArrowRight" && keybinds.right !== "ArrowRight" ? "arrowright" : "d"] = false;
            return;
        }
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
        const ySign = invertY ? 1 : -1;
        addLookDelta(-e.movementX * MOUSE_SENSITIVITY * sens, e.movementY * MOUSE_SENSITIVITY * sens * ySign);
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

    // --- モバイル・タッチUI統合管理（最新統合版: ジョイスティック＆専用ボタン / Dパッド対応） ---
    function bindCanvasTouchControls() {
        if (touchInitialized) return;
        const renderer = getRenderer();
        if (!renderer || !renderer.domElement) return;
        touchInitialized = true;

        const canvas = renderer.domElement;
        const joystickEl = document.getElementById("touch-joystick");
        const joystickBaseEl = joystickEl ? joystickEl.querySelector(".joystick-base") : null;
        const joystickKnobEl = document.getElementById("joystick-knob");
        const btnJump = document.getElementById("btn-jump");
        const btnSneakDpad = document.getElementById("btn-sneak");
        const btnActionSneak = document.getElementById("btn-action-sneak");
        const btnTouchSprint = document.getElementById("btn-touch-sprint");
        const btnTouchAttack = document.getElementById("btn-touch-attack");
        const btnTouchUse = document.getElementById("btn-touch-use");

        let lastForwardTapTime = 0;
        let lastJumpTime = 0;
        let lastSneakTime = 0;
        let sneakToggled = false;
        let touchSprintToggled = false;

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

        // 攻撃・使用ボタン押下中にそのまま指を滑らせて照準微調整するための追跡ID
        let actionBtnTouchId = null;
        let actionBtnLastX = 0;
        let actionBtnLastY = 0;
        let actionBtnKind = null; // "attack" | "use"

        const getTouchLookScale = () => (touchSettings.touchSensitivity / 100.0);

        const syncTouchToggleVisuals = () => {
            if (btnActionSneak) btnActionSneak.classList.toggle("is-toggled", sneakToggled);
            if (btnSneakDpad) btnSneakDpad.classList.toggle("is-toggled", sneakToggled);
            if (btnTouchSprint) btnTouchSprint.classList.toggle("is-toggled", touchSprintToggled);
        };

        const resetJoystickVisual = () => {
            if (joystickKnobEl) joystickKnobEl.style.transform = "translate(0px, 0px)";
            if (joystickBaseEl) joystickBaseEl.classList.remove("sprint-active");
        };

        const clearMoveDirections = () => {
            keys["w"] = false;
            keys["s"] = false;
            keys["a"] = false;
            keys["d"] = false;
            setDashActive(false);
            resetJoystickVisual();
        };

        const resetMoveTouchState = () => {
            moveTouchId = null;
            moveMouseActive = false;
            clearMoveDirections();
        };

        const resetActionButtonState = (cancelled = true) => {
            actionBtnTouchId = null;
            actionBtnKind = null;
            if (btnTouchAttack) btnTouchAttack.classList.remove("is-pressed");
            if (btnTouchUse) btnTouchUse.classList.remove("is-pressed");
            stopInteraction("touch", !!cancelled);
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
            if (actionBtnKind === null) {
                stopInteraction("touch", !!cancelled);
            }
        };

        onClearTouchSneak = () => {
            sneakToggled = false;
            syncTouchToggleVisuals();
            if (btnActionSneak) btnActionSneak.classList.remove("is-pressed");
        };

        onReleaseTouchState = () => {
            sneakToggled = false;
            touchSprintToggled = false;
            syncTouchToggleVisuals();
            if (btnJump) btnJump.classList.remove("is-pressed");
            resetActionButtonState(true);
            resetLookTouchState(true);
            resetMoveTouchState();
        };

        // 1. バーチャルジョイスティック処理（360度スライド＆上最大倒し自動ダッシュ）
        const updateJoystickFromPoint = (clientX, clientY) => {
            const refEl = joystickBaseEl || leftControls;
            if (!refEl) return;
            const rect = refEl.getBoundingClientRect();
            const cx = rect.left + rect.width * 0.5;
            const cy = rect.top + rect.height * 0.5;
            const maxR = Math.max(24, rect.width * 0.42);
            const dx = clientX - cx;
            const dy = clientY - cy;
            const dist = Math.hypot(dx, dy);

            const clampedDist = Math.min(dist, maxR);
            const scaleFactor = dist > 0.001 ? (clampedDist / dist) : 0;
            const customMoveEntry = touchSettings.touchLayout && touchSettings.touchLayout["move-pad"];
            const customMoveScale = (customMoveEntry && Number.isFinite(customMoveEntry.scale)) ? customMoveEntry.scale : 1.0;
            const visualScale = Math.max(0.4, (touchSettings.touchButtonSize / 100.0) * customMoveScale);
            if (joystickKnobEl) {
                const kx = (dx * scaleFactor) / visualScale;
                const ky = (dy * scaleFactor) / visualScale;
                joystickKnobEl.style.transform = `translate(${kx.toFixed(1)}px, ${ky.toFixed(1)}px)`;
            }

            const deadzone = Math.max(10, maxR * 0.22);
            if (dist < deadzone) {
                keys["w"] = false;
                keys["s"] = false;
                keys["a"] = false;
                keys["d"] = false;
                setDashActive(false);
                if (joystickBaseEl) joystickBaseEl.classList.remove("sprint-active");
                return;
            }

            const nx = dx / dist;
            const ny = dy / dist;
            const nextW = ny < -0.34;
            const nextS = ny > 0.34;
            const nextA = nx < -0.34;
            const nextD = nx > 0.34;

            keys["w"] = nextW;
            keys["s"] = nextS;
            keys["a"] = nextA;
            keys["d"] = nextD;

            const autoSprintHit = touchSettings.touchAutoSprint && nextW && !sneakToggled && (dist >= maxR * 0.85) && (ny < -0.78);
            const wantSprint = nextW && !sneakToggled && (touchSprintToggled || autoSprintHit);
            setDashActive(wantSprint);
            if (joystickBaseEl) joystickBaseEl.classList.toggle("sprint-active", wantSprint);
        };

        // 2. クラシック十字キー処理（1本指スライド＆斜め移動）
        const updateDpadDirectionFromPoint = (clientX, clientY, isStart) => {
            const centerEl = btnSneakDpad || leftControls;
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
                if (touchSprintToggled || (now - lastForwardTapTime < TAP_THRESHOLD)) setDashActive(true);
                lastForwardTapTime = now;
            } else if (!nextW) {
                setDashActive(false);
            } else if (touchSprintToggled && !sneakToggled) {
                setDashActive(true);
            }

            keys["w"] = nextW;
            keys["s"] = nextS;
            keys["a"] = nextA;
            keys["d"] = nextD;
        };

        const updateMoveFromPoint = (clientX, clientY, isStart) => {
            if (touchSettings.touchMode === "dpad_touch") {
                updateDpadDirectionFromPoint(clientX, clientY, isStart);
            } else {
                updateJoystickFromPoint(clientX, clientY);
            }
        };

        if (leftControls) {
            leftControls.addEventListener("touchstart", (e) => {
                if (touchSettings.touchMode === "dpad_touch" && e.target && e.target.closest && e.target.closest("#btn-sneak")) return;
                e.preventDefault();
                e.stopPropagation();
                if (!isGameplayInputActive()) return;
                for (let i = 0; i < e.changedTouches.length; i++) {
                    const t = e.changedTouches[i];
                    if (moveTouchId === null) {
                        moveTouchId = t.identifier;
                        updateMoveFromPoint(t.clientX, t.clientY, true);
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
                        updateMoveFromPoint(t.clientX, t.clientY, false);
                        break;
                    }
                }
            }, { passive: false });

            const onMoveTouchEnd = (e) => {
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
            leftControls.addEventListener("touchend", onMoveTouchEnd, { passive: false });
            leftControls.addEventListener("touchcancel", onMoveTouchEnd, { passive: false });

            leftControls.addEventListener("mousedown", (e) => {
                if (touchSettings.touchMode === "dpad_touch" && e.target && e.target.closest && e.target.closest("#btn-sneak")) return;
                e.preventDefault();
                e.stopPropagation();
                if (!isGameplayInputActive()) return;
                moveMouseActive = true;
                updateMoveFromPoint(e.clientX, e.clientY, true);
            });
            window.addEventListener("mousemove", (e) => {
                if (!moveMouseActive) return;
                if (!isGameplayInputActive()) { resetMoveTouchState(); return; }
                updateMoveFromPoint(e.clientX, e.clientY, false);
            });
            window.addEventListener("mouseup", () => {
                if (moveMouseActive) resetMoveTouchState();
            });
        }

        // ジャンプ処理（ダブルタップで飛行切替・長押しで上昇/泳ぎ/連続ジャンプ）
        const triggerJumpStart = () => {
            const now = performance.now();
            if (getCanFly() && now - lastJumpTime < TAP_THRESHOLD) {
                setFlightMode(!getFlightMode());
                keys[" "] = false;
                setJumpRequest(false);
            } else {
                keys[" "] = true;
                if (!getFlightMode()) {
                    setJumpRequest(true);
                }
            }
            lastJumpTime = now;
        };

        const triggerJumpEnd = () => {
            keys[" "] = false;
            setJumpRequest(false);
        };

        // 統合版スニーク処理（地上は1タップ切替、飛行中は長押し下降）
        const triggerTouchSneakStart = (isDpadClassic) => {
            if (getFlightMode()) {
                sneakToggled = false;
                keys["shift"] = true;
                setSneakActive(true);
                syncTouchToggleVisuals();
                return;
            }
            if (isDpadClassic) {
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
            } else {
                sneakToggled = !sneakToggled;
                keys["shift"] = sneakToggled;
                setSneakActive(sneakToggled);
                if (sneakToggled) setDashActive(false);
            }
            syncTouchToggleVisuals();
        };

        const triggerTouchSneakEnd = (isDpadClassic) => {
            if (getFlightMode() || (isDpadClassic && !sneakToggled)) {
                keys["shift"] = false;
                setSneakActive(false);
            }
        };

        if (btnJump) {
            const onJumpStart = (e) => {
                e.preventDefault(); e.stopPropagation();
                if (!isGameplayInputActive()) return;
                btnJump.classList.add("is-pressed");
                if (touchSettings.touchMode === "dpad_touch" && touchSettings.swapJumpSneak) {
                    triggerTouchSneakStart(true);
                } else {
                    triggerJumpStart();
                }
            };
            const onJumpEnd = (e) => {
                e.preventDefault(); e.stopPropagation();
                btnJump.classList.remove("is-pressed");
                if (touchSettings.touchMode === "dpad_touch" && touchSettings.swapJumpSneak) {
                    triggerTouchSneakEnd(true);
                } else {
                    triggerJumpEnd();
                }
            };
            btnJump.addEventListener("touchstart", onJumpStart, { passive: false });
            btnJump.addEventListener("touchend", onJumpEnd, { passive: false });
            btnJump.addEventListener("touchcancel", onJumpEnd, { passive: false });
            btnJump.addEventListener("mousedown", onJumpStart);
            btnJump.addEventListener("mouseup", onJumpEnd);
            btnJump.addEventListener("mouseleave", onJumpEnd);
        }

        if (btnSneakDpad) {
            const onDpadCenterStart = (e) => {
                e.preventDefault(); e.stopPropagation();
                if (!isGameplayInputActive()) return;
                if (touchSettings.touchMode === "dpad_touch" && touchSettings.swapJumpSneak) {
                    triggerJumpStart();
                } else {
                    triggerTouchSneakStart(true);
                }
            };
            const onDpadCenterEnd = (e) => {
                e.preventDefault(); e.stopPropagation();
                if (touchSettings.touchMode === "dpad_touch" && touchSettings.swapJumpSneak) {
                    triggerJumpEnd();
                } else {
                    triggerTouchSneakEnd(true);
                }
            };
            btnSneakDpad.addEventListener("touchstart", onDpadCenterStart, { passive: false });
            btnSneakDpad.addEventListener("touchend", onDpadCenterEnd, { passive: false });
            btnSneakDpad.addEventListener("touchcancel", onDpadCenterEnd, { passive: false });
            btnSneakDpad.addEventListener("mousedown", onDpadCenterStart);
            btnSneakDpad.addEventListener("mouseup", onDpadCenterEnd);
        }

        if (btnActionSneak) {
            const onActionSneakStart = (e) => {
                e.preventDefault(); e.stopPropagation();
                if (!isGameplayInputActive()) return;
                btnActionSneak.classList.add("is-pressed");
                triggerTouchSneakStart(false);
            };
            const onActionSneakEnd = (e) => {
                e.preventDefault(); e.stopPropagation();
                btnActionSneak.classList.remove("is-pressed");
                triggerTouchSneakEnd(false);
            };
            btnActionSneak.addEventListener("touchstart", onActionSneakStart, { passive: false });
            btnActionSneak.addEventListener("touchend", onActionSneakEnd, { passive: false });
            btnActionSneak.addEventListener("touchcancel", onActionSneakEnd, { passive: false });
            btnActionSneak.addEventListener("mousedown", onActionSneakStart);
            btnActionSneak.addEventListener("mouseup", onActionSneakEnd);
            btnActionSneak.addEventListener("mouseleave", onActionSneakEnd);
        }

        if (btnTouchSprint) {
            const onSprintTap = (e) => {
                e.preventDefault(); e.stopPropagation();
                if (!isGameplayInputActive()) return;
                touchSprintToggled = !touchSprintToggled;
                if (touchSprintToggled && keys["w"] && !sneakToggled) {
                    setDashActive(true);
                } else if (!touchSprintToggled) {
                    setDashActive(false);
                }
                syncTouchToggleVisuals();
            };
            btnTouchSprint.addEventListener("touchstart", onSprintTap, { passive: false });
            btnTouchSprint.addEventListener("mousedown", onSprintTap);
        }

        // 専用「攻撃・破壊」ボタン（押しながら指ドラッグで視点追尾可能）
        if (btnTouchAttack) {
            const beginAttack = () => {
                btnTouchAttack.classList.add("is-pressed");
                startInteraction("destroy", "touch");
            };
            btnTouchAttack.addEventListener("touchstart", (e) => {
                e.preventDefault(); e.stopPropagation();
                if (!isGameplayInputActive()) return;
                const t = e.changedTouches[0];
                if (t && actionBtnTouchId === null) {
                    actionBtnTouchId = t.identifier;
                    actionBtnLastX = t.clientX;
                    actionBtnLastY = t.clientY;
                    actionBtnKind = "attack";
                }
                beginAttack();
            }, { passive: false });
            btnTouchAttack.addEventListener("touchmove", (e) => {
                if (actionBtnTouchId === null || actionBtnKind !== "attack" || !isGameplayInputActive()) return;
                e.preventDefault(); e.stopPropagation();
                for (let i = 0; i < e.changedTouches.length; i++) {
                    const t = e.changedTouches[i];
                    if (t.identifier === actionBtnTouchId) {
                        const dx = t.clientX - actionBtnLastX;
                        const dy = t.clientY - actionBtnLastY;
                        const sens = getTouchLookScale();
                        const ySign = invertY ? 1 : -1;
                        addLookDelta(-dx * TOUCH_SENSITIVITY * sens, dy * TOUCH_SENSITIVITY * sens * ySign);
                        actionBtnLastX = t.clientX;
                        actionBtnLastY = t.clientY;
                        break;
                    }
                }
            }, { passive: false });
            const endAttackTouch = (e) => {
                for (let i = 0; i < e.changedTouches.length; i++) {
                    if (e.changedTouches[i].identifier === actionBtnTouchId) {
                        e.preventDefault(); e.stopPropagation();
                        resetActionButtonState(false);
                        break;
                    }
                }
            };
            btnTouchAttack.addEventListener("touchend", endAttackTouch, { passive: false });
            btnTouchAttack.addEventListener("touchcancel", endAttackTouch, { passive: false });
            btnTouchAttack.addEventListener("mousedown", (e) => {
                e.preventDefault(); e.stopPropagation();
                if (!isGameplayInputActive()) return;
                actionBtnKind = "attack";
                beginAttack();
            });
            btnTouchAttack.addEventListener("mouseup", (e) => {
                e.preventDefault(); e.stopPropagation();
                if (actionBtnKind === "attack") resetActionButtonState(false);
            });
            btnTouchAttack.addEventListener("mouseleave", () => {
                if (actionBtnKind === "attack" && actionBtnTouchId === null) resetActionButtonState(false);
            });
        }

        // 専用「設置・使用」ボタン（弓チャージ・食事・連続設置＋押しながらドラッグで狙い調整可能）
        if (btnTouchUse) {
            const beginUse = () => {
                btnTouchUse.classList.add("is-pressed");
                startInteraction("place", "touch");
            };
            btnTouchUse.addEventListener("touchstart", (e) => {
                e.preventDefault(); e.stopPropagation();
                if (!isGameplayInputActive()) return;
                const t = e.changedTouches[0];
                if (t && actionBtnTouchId === null) {
                    actionBtnTouchId = t.identifier;
                    actionBtnLastX = t.clientX;
                    actionBtnLastY = t.clientY;
                    actionBtnKind = "use";
                }
                beginUse();
            }, { passive: false });
            btnTouchUse.addEventListener("touchmove", (e) => {
                if (actionBtnTouchId === null || actionBtnKind !== "use" || !isGameplayInputActive()) return;
                e.preventDefault(); e.stopPropagation();
                for (let i = 0; i < e.changedTouches.length; i++) {
                    const t = e.changedTouches[i];
                    if (t.identifier === actionBtnTouchId) {
                        const dx = t.clientX - actionBtnLastX;
                        const dy = t.clientY - actionBtnLastY;
                        const sens = getTouchLookScale();
                        const ySign = invertY ? 1 : -1;
                        addLookDelta(-dx * TOUCH_SENSITIVITY * sens, dy * TOUCH_SENSITIVITY * sens * ySign);
                        actionBtnLastX = t.clientX;
                        actionBtnLastY = t.clientY;
                        break;
                    }
                }
            }, { passive: false });
            const endUseTouch = (e, isCancel) => {
                for (let i = 0; i < e.changedTouches.length; i++) {
                    if (e.changedTouches[i].identifier === actionBtnTouchId) {
                        e.preventDefault(); e.stopPropagation();
                        resetActionButtonState(isCancel);
                        break;
                    }
                }
            };
            btnTouchUse.addEventListener("touchend", (e) => endUseTouch(e, false), { passive: false });
            btnTouchUse.addEventListener("touchcancel", (e) => endUseTouch(e, true), { passive: false });
            btnTouchUse.addEventListener("mousedown", (e) => {
                e.preventDefault(); e.stopPropagation();
                if (!isGameplayInputActive()) return;
                actionBtnKind = "use";
                beginUse();
            });
            btnTouchUse.addEventListener("mouseup", (e) => {
                e.preventDefault(); e.stopPropagation();
                if (actionBtnKind === "use") resetActionButtonState(false);
            });
            btnTouchUse.addEventListener("mouseleave", () => {
                if (actionBtnKind === "use" && actionBtnTouchId === null) resetActionButtonState(true);
            });
        }

        const btnInvOpen = document.getElementById("btn-inventory");
        if (btnInvOpen) {
            const openInv = (e) => {
                e.preventDefault(); e.stopPropagation();
                if (getIsPaused() || !isMainMenuHidden()) return;
                resetLookTouchState(true);
                resetActionButtonState(true);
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
                    resetLookTouchState(true);
                    resetActionButtonState(true);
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
            btnSneakDpad
        ];
        const rightActionButtons = [btnJump, btnActionSneak, btnTouchSprint, btnTouchAttack, btnTouchUse];

        const isPointInRectPad = (el, x, y, pad) => {
            if (!el || el.style.display === "none") return false;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            return (x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad);
        };

        const isPointInTouchControlGuardZone = (x, y) => {
            if (touchHudRoot && touchHudRoot.style.display !== "none") {
                if (leftControls) {
                    const lr = leftControls.getBoundingClientRect();
                    if (lr.width > 0 && lr.height > 0) {
                        let minX = lr.left, maxX = lr.right, minY = lr.top, maxY = lr.bottom;
                        if (touchSettings.touchMode === "dpad_touch") {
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
                        }
                        if (x >= minX - 14 && x <= maxX + 14 && y >= minY - 14 && y <= maxY + 14) {
                            return true;
                        }
                    }
                }
                for (let i = 0; i < rightActionButtons.length; i++) {
                    if (isPointInRectPad(rightActionButtons[i], x, y, 12)) return true;
                }
            }
            if (isPointInRectPad(hotbarEl, x, y, 10)) return true;
            if (isPointInRectPad(btnInvOpen, x, y, 12)) return true;
            if (isPointInRectPad(touchControlsTopEl, x, y, 12)) return true;
            return false;
        };

        canvas.addEventListener("touchstart", (e) => {
            if (!isGameplayInputActive()) return;
            e.preventDefault();
            const isCrosshairOnlyMode = (touchSettings.touchMode === "joystick_crosshair");

            for (let i = 0; i < e.changedTouches.length; i++) {
                const touch = e.changedTouches[i];
                if (touch.identifier === moveTouchId || touch.identifier === actionBtnTouchId) continue;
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

                    // 「ジョイスティック & 照準」モード時は画面タップ・長押しを一切発火せず純粋な視点操作専用にする
                    if (isCrosshairOnlyMode) {
                        touchCanRightHold = false;
                        break;
                    }

                    touchCanRightHold = (typeof isRightHoldUseMode === "function") && !!isRightHoldUseMode();

                    if (touchCanRightHold) {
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
                    const sens = getTouchLookScale();
                    const ySign = invertY ? 1 : -1;
                    addLookDelta(-dx * TOUCH_SENSITIVITY * sens, dy * TOUCH_SENSITIVITY * sens * ySign);
                    lastTouchX = touch.clientX;
                    lastTouchY = touch.clientY;
                    touchMoveDist += Math.hypot(dx, dy);

                    const cancelMoveLimit = touchCanRightHold ? 22 : 12;
                    if (!hasMovedSinceTouchStart && touchMoveDist > cancelMoveLimit) {
                        hasMovedSinceTouchStart = true;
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

                    resetLookTouchState(wasRightHold ? isCancel : true);

                    // 「ジョイスティック & 照準」モード時は画面タップによる設置・攻撃を抑止（専用ボタンのみ）
                    if (touchSettings.touchMode === "joystick_crosshair") {
                        break;
                    }

                    if (!isCancel && isGameplayInputActive() && !wasLong && !moved && duration < 300) {
                        if (typeof onTapAttackEntity === "function" && onTapAttackEntity()) {
                            break;
                        }
                        onInteractBlock("place");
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
        applyControlSettings,
        applyTouchSettings,
        openTouchLayoutEditor,
        onCanvasMouseDown,
        bindCanvasTouchControls,
        stopInteraction,
        releaseAllActiveInputs,
        clearSneakInput,
        updatePauseUI
    };
}