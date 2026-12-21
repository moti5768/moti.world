"use strict";

/* ======================================================
   【設定永続化・タブUI・キーバインド・タッチ設定統合管理】(core/settings_manager.js)
   - localStorage 自動保存・旧バージョン(v1)からの自動引き継ぎ・範囲クランプ
   - ビデオ / タッチ操作(統合版準拠) / キーボード＆マウス の3タブ構成
   - キー割り当て変更(クリック→キー入力で即変更・重複キー自動スワップ)
   - カスタムタッチ配置データ (touchLayout) の保存・復元・初期化
   ====================================================== */

const LEGACY_STORAGE_KEY = "minecraft_js_settings_v1";
const STORAGE_KEY = "minecraft_js_settings_v2";

const CLOUD_MODES = Object.freeze(["fancy", "fast", "off"]);
const FPS_CAPS = Object.freeze([0, 120, 60, 30]);
const TOUCH_MODES = Object.freeze(["joystick_crosshair", "joystick_touch", "dpad_touch"]);
const TOUCH_VIS_MODES = Object.freeze(["auto", "always", "hidden"]);

export const DEFAULT_KEYBINDS = Object.freeze({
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

export const KEYBIND_ACTIONS = Object.freeze([
    { id: "forward", label: "前進" },
    { id: "backward", label: "後退" },
    { id: "left", label: "左移動" },
    { id: "right", label: "右移動" },
    { id: "jump", label: "ジャンプ" },
    { id: "sneak", label: "スニーク" },
    { id: "sprint", label: "ダッシュ" },
    { id: "inventory", label: "インベントリ" },
    { id: "drop", label: "捨てる" },
    { id: "camera", label: "視点切替" }
]);

const SOUND_SLIDERS = Object.freeze([
    { key: "soundMaster", rangeId: "range-sound-master", labelId: "soundMasterVal" },
    { key: "soundRecords", rangeId: "range-sound-records", labelId: "soundRecordsVal" },
    { key: "soundWeather", rangeId: "range-sound-weather", labelId: "soundWeatherVal" },
    { key: "soundBlock", rangeId: "range-sound-block", labelId: "soundBlockVal" },
    { key: "soundHostile", rangeId: "range-sound-hostile", labelId: "soundHostileVal" },
    { key: "soundNeutral", rangeId: "range-sound-neutral", labelId: "soundNeutralVal" },
    { key: "soundPlayer", rangeId: "range-sound-player", labelId: "soundPlayerVal" },
    { key: "soundAmbient", rangeId: "range-sound-ambient", labelId: "soundAmbientVal" }
]);

export const DEFAULT_SETTINGS = Object.freeze({
    // ビデオ＆表示
    renderDistance: 6,
    simulationDistance: 4,
    fov: 70,
    brightness: 50,
    hudScale: 100,
    fpsCap: 0,
    viewBobbing: true,
    cloudMode: "fancy",
    smoothLighting: true,
    fovEffects: true,
    highDpi: true,
    showDebugHud: true,
    showCrosshair: true,
    // サウンド（0〜100%）
    soundMaster: 100,
    soundRecords: 100,
    soundWeather: 100,
    soundBlock: 100,
    soundHostile: 100,
    soundNeutral: 100,
    soundPlayer: 100,
    soundAmbient: 100,
    // タッチ操作（最新統合版準拠）
    touchMode: "joystick_crosshair",
    touchVisibility: "auto",
    touchSensitivity: 100,
    touchButtonSize: 100,
    touchOpacity: 75,
    swapJumpSneak: false,
    touchAutoSprint: true,
    touchLeftHanded: false,
    touchLayout: {},
    // キーボード＆マウス
    mouseSensitivity: 100,
    invertY: false,
    sneakToggle: false,
    sprintToggle: false,
    keybinds: DEFAULT_KEYBINDS
});

function clampInt(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
}

function clampFloat(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function sanitizeCloudMode(rawMode, legacyEnabled) {
    if (rawMode === "fancy" || rawMode === "fast" || rawMode === "off") return rawMode;
    if (typeof legacyEnabled === "boolean") return legacyEnabled ? "fancy" : "off";
    return DEFAULT_SETTINGS.cloudMode;
}

function sanitizeKeybinds(raw) {
    const src = (raw && typeof raw === "object") ? raw : {};
    const out = {};
    for (let i = 0; i < KEYBIND_ACTIONS.length; i++) {
        const id = KEYBIND_ACTIONS[i].id;
        const val = src[id];
        out[id] = (typeof val === "string" && val.length > 0 && val.length <= 24)
            ? val
            : DEFAULT_KEYBINDS[id];
    }
    return out;
}

function sanitizeTouchLayout(raw) {
    const out = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [elId, entry] of Object.entries(raw)) {
        if (!entry || typeof entry !== "object") continue;
        const x = clampFloat(entry.x, 0.02, 0.98, NaN);
        const y = clampFloat(entry.y, 0.05, 0.96, NaN);
        const scale = clampFloat(entry.scale ?? 1.0, 0.6, 1.6, 1.0);
        if (Number.isFinite(x) && Number.isFinite(y)) {
            out[elId] = {
                x: Math.round(x * 1000) / 1000,
                y: Math.round(y * 1000) / 1000,
                scale: Math.round(scale * 100) / 100
            };
        }
    }
    return out;
}

function sanitizeSettings(raw) {
    const src = (raw && typeof raw === "object") ? raw : {};
    const rawFps = Number(src.fpsCap);
    const fpsCap = FPS_CAPS.includes(rawFps) ? rawFps : DEFAULT_SETTINGS.fpsCap;
    const touchMode = TOUCH_MODES.includes(src.touchMode) ? src.touchMode : DEFAULT_SETTINGS.touchMode;
    const touchVisibility = TOUCH_VIS_MODES.includes(src.touchVisibility)
        ? src.touchVisibility
        : DEFAULT_SETTINGS.touchVisibility;

    return {
        renderDistance: clampInt(src.renderDistance, 2, 32, DEFAULT_SETTINGS.renderDistance),
        simulationDistance: clampInt(src.simulationDistance, 2, 12, DEFAULT_SETTINGS.simulationDistance),
        fov: clampInt(src.fov, 30, 110, DEFAULT_SETTINGS.fov),
        brightness: clampInt(src.brightness, 0, 100, DEFAULT_SETTINGS.brightness),
        hudScale: clampInt(src.hudScale, 70, 130, DEFAULT_SETTINGS.hudScale),
        fpsCap,
        viewBobbing: (typeof src.viewBobbing === "boolean") ? src.viewBobbing : DEFAULT_SETTINGS.viewBobbing,
        cloudMode: sanitizeCloudMode(src.cloudMode, src.cloudsEnabled),
        smoothLighting: (typeof src.smoothLighting === "boolean") ? src.smoothLighting : DEFAULT_SETTINGS.smoothLighting,
        fovEffects: (typeof src.fovEffects === "boolean") ? src.fovEffects : DEFAULT_SETTINGS.fovEffects,
        highDpi: (typeof src.highDpi === "boolean") ? src.highDpi : DEFAULT_SETTINGS.highDpi,
        showDebugHud: (typeof src.showDebugHud === "boolean") ? src.showDebugHud : DEFAULT_SETTINGS.showDebugHud,
        showCrosshair: (typeof src.showCrosshair === "boolean") ? src.showCrosshair : DEFAULT_SETTINGS.showCrosshair,
        soundMaster: clampInt(src.soundMaster, 0, 100, DEFAULT_SETTINGS.soundMaster),
        soundRecords: clampInt(src.soundRecords, 0, 100, DEFAULT_SETTINGS.soundRecords),
        soundWeather: clampInt(src.soundWeather, 0, 100, DEFAULT_SETTINGS.soundWeather),
        soundBlock: clampInt(src.soundBlock, 0, 100, DEFAULT_SETTINGS.soundBlock),
        soundHostile: clampInt(src.soundHostile, 0, 100, DEFAULT_SETTINGS.soundHostile),
        soundNeutral: clampInt(src.soundNeutral, 0, 100, DEFAULT_SETTINGS.soundNeutral),
        soundPlayer: clampInt(src.soundPlayer, 0, 100, DEFAULT_SETTINGS.soundPlayer),
        soundAmbient: clampInt(src.soundAmbient, 0, 100, DEFAULT_SETTINGS.soundAmbient),
        touchMode,
        touchVisibility,
        touchSensitivity: clampInt(src.touchSensitivity, 20, 200, DEFAULT_SETTINGS.touchSensitivity),
        touchButtonSize: clampInt(src.touchButtonSize, 60, 140, DEFAULT_SETTINGS.touchButtonSize),
        touchOpacity: clampInt(src.touchOpacity, 30, 100, DEFAULT_SETTINGS.touchOpacity),
        swapJumpSneak: (typeof src.swapJumpSneak === "boolean") ? src.swapJumpSneak : DEFAULT_SETTINGS.swapJumpSneak,
        touchAutoSprint: (typeof src.touchAutoSprint === "boolean") ? src.touchAutoSprint : DEFAULT_SETTINGS.touchAutoSprint,
        touchLeftHanded: (typeof src.touchLeftHanded === "boolean") ? src.touchLeftHanded : DEFAULT_SETTINGS.touchLeftHanded,
        touchLayout: sanitizeTouchLayout(src.touchLayout),
        mouseSensitivity: clampInt(src.mouseSensitivity, 20, 200, DEFAULT_SETTINGS.mouseSensitivity),
        invertY: (typeof src.invertY === "boolean") ? src.invertY : DEFAULT_SETTINGS.invertY,
        sneakToggle: (typeof src.sneakToggle === "boolean") ? src.sneakToggle : DEFAULT_SETTINGS.sneakToggle,
        sprintToggle: (typeof src.sprintToggle === "boolean") ? src.sprintToggle : DEFAULT_SETTINGS.sprintToggle,
        keybinds: sanitizeKeybinds(src.keybinds)
    };
}

export function formatKeyCodeLabel(code) {
    if (!code) return "未設定";
    if (code.startsWith("Key")) return code.slice(3);
    if (code.startsWith("Digit")) return code.slice(5);
    if (code.startsWith("Numpad")) return `Num${code.slice(6)}`;
    const map = {
        Space: "Space",
        ShiftLeft: "左Shift",
        ShiftRight: "右Shift",
        ControlLeft: "左Ctrl",
        ControlRight: "右Ctrl",
        AltLeft: "左Alt",
        AltRight: "右Alt",
        Tab: "Tab",
        CapsLock: "Caps",
        Enter: "Enter",
        Backspace: "BS",
        ArrowUp: "↑",
        ArrowDown: "↓",
        ArrowLeft: "←",
        ArrowRight: "→",
        Backquote: "半角/全角",
        Minus: "-",
        Equal: "=",
        BracketLeft: "[",
        BracketRight: "]",
        Semicolon: ";",
        Quote: "'",
        Comma: ",",
        Period: ".",
        Slash: "/"
    };
    return map[code] || code;
}

function formatFovLabel(fov) {
    if (fov === 70) return "70 (標準)";
    if (fov === 110) return "110 (Quake Pro)";
    return `${fov}°`;
}

function formatBrightnessLabel(val) {
    if (val === 0) return "0% (暗い)";
    if (val === 100) return "100% (明るい)";
    return `${val}%`;
}

function formatVolumeLabel(val) {
    return (val | 0) <= 0 ? "OFF" : `${val | 0}%`;
}

function formatCloudModeLabel(mode) {
    if (mode === "fancy") return "3D (描画優先)";
    if (mode === "fast") return "2D (処理優先)";
    return "OFF";
}

function formatFpsCapLabel(cap) {
    if (cap === 120) return "120 fps";
    if (cap === 60) return "60 fps";
    if (cap === 30) return "30 fps (省電力)";
    return "無制限";
}

function formatTouchModeLabel(mode) {
    if (mode === "joystick_crosshair") return "ジョイスティック & 照準";
    if (mode === "joystick_touch") return "ジョイスティック & タップ";
    return "Dパッド & タップ";
}

function formatTouchVisLabel(mode) {
    if (mode === "always") return "常に表示";
    if (mode === "hidden") return "非表示";
    return "自動";
}

function createFreshDefaults() {
    return {
        ...DEFAULT_SETTINGS,
        touchLayout: {},
        keybinds: { ...DEFAULT_KEYBINDS }
    };
}

export function createSettingsManager(callbacks = {}) {
    let settings = loadFromStorage();
    let renderDistTimer = null;
    let listeningActionId = null;

    function loadFromStorage() {
        try {
            const rawV2 = window.localStorage.getItem(STORAGE_KEY);
            if (rawV2) return sanitizeSettings(JSON.parse(rawV2));
            const rawV1 = window.localStorage.getItem(LEGACY_STORAGE_KEY);
            if (rawV1) return sanitizeSettings(JSON.parse(rawV1));
            return createFreshDefaults();
        } catch (_) {
            return createFreshDefaults();
        }
    }

    function saveToStorage() {
        try {
            window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
        } catch (_) {
            // プライベートブラウズ等で保存不可でも進行を止めない
        }
    }

    function notifyTouchSettings() {
        if (typeof callbacks.onTouchSettingsChanged === "function") {
            callbacks.onTouchSettingsChanged(settings);
        }
    }

    function notifyControlSettings() {
        if (typeof callbacks.onControlSettingsChanged === "function") {
            callbacks.onControlSettingsChanged(settings);
        }
    }

    function notifySoundSettings() {
        if (typeof callbacks.onSoundSettingsChanged === "function") {
            callbacks.onSoundSettingsChanged(settings);
        }
    }

    function applyAllCallbacks() {
        if (typeof callbacks.onRenderDistance === "function") callbacks.onRenderDistance(settings.renderDistance);
        if (typeof callbacks.onSimulationDistance === "function") callbacks.onSimulationDistance(settings.simulationDistance);
        if (typeof callbacks.onFov === "function") callbacks.onFov(settings.fov);
        if (typeof callbacks.onBrightness === "function") callbacks.onBrightness(settings.brightness);
        if (typeof callbacks.onHudScale === "function") callbacks.onHudScale(settings.hudScale);
        if (typeof callbacks.onFpsCap === "function") callbacks.onFpsCap(settings.fpsCap);
        if (typeof callbacks.onMouseSensitivity === "function") callbacks.onMouseSensitivity(settings.mouseSensitivity);
        if (typeof callbacks.onViewBobbing === "function") callbacks.onViewBobbing(settings.viewBobbing);
        if (typeof callbacks.onCloudMode === "function") callbacks.onCloudMode(settings.cloudMode);
        if (typeof callbacks.onCloudsEnabled === "function") callbacks.onCloudsEnabled(settings.cloudMode !== "off");
        if (typeof callbacks.onSmoothLighting === "function") callbacks.onSmoothLighting(settings.smoothLighting);
        if (typeof callbacks.onFovEffects === "function") callbacks.onFovEffects(settings.fovEffects);
        if (typeof callbacks.onHighDpi === "function") callbacks.onHighDpi(settings.highDpi);
        if (typeof callbacks.onShowDebugHud === "function") callbacks.onShowDebugHud(settings.showDebugHud);
        if (typeof callbacks.onShowCrosshair === "function") callbacks.onShowCrosshair(settings.showCrosshair);
        notifySoundSettings();
        notifyTouchSettings();
        notifyControlSettings();
    }

    function cancelKeybindCapture() {
        if (listeningActionId === null) return;
        listeningActionId = null;
        renderKeybindList();
    }

    function renderKeybindList() {
        const listEl = document.getElementById("keybind-list");
        if (!listEl) return;
        listEl.innerHTML = "";

        for (let i = 0; i < KEYBIND_ACTIONS.length; i++) {
            const act = KEYBIND_ACTIONS[i];
            const row = document.createElement("div");
            row.className = "keybind-row";

            const lbl = document.createElement("span");
            lbl.className = "keybind-label";
            lbl.textContent = act.label;

            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "keybind-btn" + (listeningActionId === act.id ? " listening" : "");
            btn.textContent = (listeningActionId === act.id)
                ? "キーを入力..."
                : formatKeyCodeLabel(settings.keybinds[act.id]);

            btn.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                listeningActionId = (listeningActionId === act.id) ? null : act.id;
                renderKeybindList();
            });

            row.appendChild(lbl);
            row.appendChild(btn);
            listEl.appendChild(row);
        }
    }

    function syncUI() {
        const rangeRD = document.getElementById("range-render-dist");
        const labelRD = document.getElementById("renderDistVal");
        if (rangeRD) rangeRD.value = String(settings.renderDistance);
        if (labelRD) labelRD.textContent = `${settings.renderDistance} チャンク`;

        const rangeSim = document.getElementById("range-sim-dist");
        const labelSim = document.getElementById("simDistVal");
        if (rangeSim) rangeSim.value = String(settings.simulationDistance);
        if (labelSim) labelSim.textContent = `${settings.simulationDistance} チャンク`;

        const rangeFov = document.getElementById("range-fov");
        const labelFov = document.getElementById("fovVal");
        if (rangeFov) rangeFov.value = String(settings.fov);
        if (labelFov) labelFov.textContent = formatFovLabel(settings.fov);

        const rangeBright = document.getElementById("brightnessSlider");
        const labelBright = document.getElementById("brightnessVal");
        if (rangeBright) rangeBright.value = String(settings.brightness);
        if (labelBright) labelBright.textContent = formatBrightnessLabel(settings.brightness);

        const rangeHud = document.getElementById("range-hud-scale");
        const labelHud = document.getElementById("hudScaleVal");
        if (rangeHud) rangeHud.value = String(settings.hudScale);
        if (labelHud) labelHud.textContent = `${settings.hudScale}%`;

        const btnFpsCap = document.getElementById("btn-toggle-fps-cap");
        if (btnFpsCap) btnFpsCap.textContent = `最大FPS: ${formatFpsCapLabel(settings.fpsCap)}`;

        const btnBob = document.getElementById("btn-toggle-bobbing");
        if (btnBob) btnBob.textContent = `画面の揺れ: ${settings.viewBobbing ? "ON" : "OFF"}`;

        const btnClouds = document.getElementById("btn-toggle-clouds");
        if (btnClouds) btnClouds.textContent = `雲の表示: ${formatCloudModeLabel(settings.cloudMode)}`;

        const btnSmoothLight = document.getElementById("btn-toggle-smooth-light");
        if (btnSmoothLight) btnSmoothLight.textContent = `スムースライティング: ${settings.smoothLighting ? "ON" : "OFF"}`;

        const btnFovFx = document.getElementById("btn-toggle-fov-fx");
        if (btnFovFx) btnFovFx.textContent = `動的視野(ダッシュ): ${settings.fovEffects ? "ON" : "OFF"}`;

        const btnDpi = document.getElementById("btn-toggle-highdpi");
        if (btnDpi) btnDpi.textContent = `高精細描画: ${settings.highDpi ? "ON" : "OFF"}`;

        const btnDebugHud = document.getElementById("btn-toggle-debug-hud");
        if (btnDebugHud) btnDebugHud.textContent = `デバッグ情報: ${settings.showDebugHud ? "ON" : "OFF"}`;

        const btnCrosshair = document.getElementById("btn-toggle-crosshair");
        if (btnCrosshair) btnCrosshair.textContent = `クロスヘア: ${settings.showCrosshair ? "ON" : "OFF"}`;

        // サウンド設定UI
        for (let i = 0; i < SOUND_SLIDERS.length; i++) {
            const item = SOUND_SLIDERS[i];
            const rangeEl = document.getElementById(item.rangeId);
            const labelEl = document.getElementById(item.labelId);
            const v = settings[item.key];
            if (rangeEl) rangeEl.value = String(v);
            if (labelEl) labelEl.textContent = formatVolumeLabel(v);
        }

        // タッチ設定UI
        const btnTouchMode = document.getElementById("btn-toggle-touch-mode");
        if (btnTouchMode) btnTouchMode.textContent = `操作モード: ${formatTouchModeLabel(settings.touchMode)}`;

        const btnTouchVis = document.getElementById("btn-toggle-touch-vis");
        if (btnTouchVis) btnTouchVis.textContent = `タッチUI表示: ${formatTouchVisLabel(settings.touchVisibility)}`;

        const btnAutoSprint = document.getElementById("btn-toggle-touch-autosprint");
        if (btnAutoSprint) btnAutoSprint.textContent = `自動ダッシュ: ${settings.touchAutoSprint ? "ON" : "OFF"}`;

        const rangeTouchSens = document.getElementById("range-touch-sens");
        const labelTouchSens = document.getElementById("touchSensVal");
        if (rangeTouchSens) rangeTouchSens.value = String(settings.touchSensitivity);
        if (labelTouchSens) labelTouchSens.textContent = `${settings.touchSensitivity}%`;

        const rangeTouchSize = document.getElementById("range-touch-size");
        const labelTouchSize = document.getElementById("touchSizeVal");
        if (rangeTouchSize) rangeTouchSize.value = String(settings.touchButtonSize);
        if (labelTouchSize) labelTouchSize.textContent = `${settings.touchButtonSize}%`;

        const rangeTouchOp = document.getElementById("range-touch-opacity");
        const labelTouchOp = document.getElementById("touchOpacityVal");
        if (rangeTouchOp) rangeTouchOp.value = String(settings.touchOpacity);
        if (labelTouchOp) labelTouchOp.textContent = `${settings.touchOpacity}%`;

        const btnSwapJS = document.getElementById("btn-toggle-swap-jump-sneak");
        if (btnSwapJS) btnSwapJS.textContent = `ジャンプ/スニーク入替: ${settings.swapJumpSneak ? "ON" : "OFF"}`;

        const btnLefty = document.getElementById("btn-toggle-touch-lefty");
        if (btnLefty) btnLefty.textContent = `左右反転レイアウト: ${settings.touchLeftHanded ? "ON" : "OFF"}`;

        // キーボード＆マウス設定UI
        const rangeSens = document.getElementById("range-mouse-sens");
        const labelSens = document.getElementById("mouseSensVal");
        if (rangeSens) rangeSens.value = String(settings.mouseSensitivity);
        if (labelSens) labelSens.textContent = `${settings.mouseSensitivity}%`;

        const btnInvertY = document.getElementById("btn-toggle-invert-y");
        if (btnInvertY) btnInvertY.textContent = `Y軸反転: ${settings.invertY ? "ON" : "OFF"}`;

        const btnSneakMode = document.getElementById("btn-toggle-sneak-mode");
        if (btnSneakMode) btnSneakMode.textContent = `スニーク: ${settings.sneakToggle ? "切替(トグル)" : "長押し"}`;

        const btnSprintMode = document.getElementById("btn-toggle-sprint-mode");
        if (btnSprintMode) btnSprintMode.textContent = `ダッシュ: ${settings.sprintToggle ? "切替(トグル)" : "長押し"}`;

        renderKeybindList();
    }

    function bindTabs() {
        const tabsContainer = document.getElementById("settings-tabs");
        if (!tabsContainer) return;
        const tabBtns = tabsContainer.querySelectorAll(".settings-tab-btn");
        const panels = {
            video: document.getElementById("settings-panel-video"),
            sound: document.getElementById("settings-panel-sound"),
            touch: document.getElementById("settings-panel-touch"),
            keyboard: document.getElementById("settings-panel-keyboard")
        };

        const activateTab = (tabId) => {
            cancelKeybindCapture();
            for (let i = 0; i < tabBtns.length; i++) {
                tabBtns[i].classList.toggle("active", tabBtns[i].dataset.settingsTab === tabId);
            }
            for (const [id, el] of Object.entries(panels)) {
                if (el) el.classList.toggle("active", id === tabId);
            }
        };

        for (let i = 0; i < tabBtns.length; i++) {
            tabBtns[i].addEventListener("click", () => {
                activateTab(tabBtns[i].dataset.settingsTab || "video");
            });
        }
    }

    function bindUI() {
        bindTabs();

        // キー割り当て入力キャプチャ（最優先 capture フェーズで処理）
        window.addEventListener("keydown", (e) => {
            if (listeningActionId === null) return;
            e.preventDefault();
            e.stopImmediatePropagation();

            const code = e.code;
            if (code === "Escape") {
                cancelKeybindCapture();
                return;
            }
            // 数字1〜9(テンキー含む)とF3はホットバー・デバッグ予約キーとして保護
            if (/^(Digit|Numpad)[1-9]$/.test(code) || code === "F3") {
                return;
            }

            const targetAction = listeningActionId;
            const prevCode = settings.keybinds[targetAction];
            // 既に他アクションに割り当てられているキーを選んだ場合は入れ替えて衝突を防ぐ
            for (const [actId, assignedCode] of Object.entries(settings.keybinds)) {
                if (actId !== targetAction && assignedCode === code) {
                    settings.keybinds[actId] = prevCode;
                }
            }
            settings.keybinds[targetAction] = code;
            listeningActionId = null;
            saveToStorage();
            renderKeybindList();
            notifyControlSettings();
        }, true);

        const rangeRD = document.getElementById("range-render-dist");
        if (rangeRD) {
            rangeRD.addEventListener("input", (e) => {
                const val = clampInt(e.target.value, 2, 32, settings.renderDistance);
                settings.renderDistance = val;
                const labelRD = document.getElementById("renderDistVal");
                if (labelRD) labelRD.textContent = `${val} チャンク`;
                saveToStorage();
                clearTimeout(renderDistTimer);
                renderDistTimer = setTimeout(() => {
                    if (typeof callbacks.onRenderDistance === "function") callbacks.onRenderDistance(val);
                }, 220);
            });
        }

        const rangeSim = document.getElementById("range-sim-dist");
        if (rangeSim) {
            rangeSim.addEventListener("input", (e) => {
                const val = clampInt(e.target.value, 2, 12, settings.simulationDistance);
                settings.simulationDistance = val;
                const labelSim = document.getElementById("simDistVal");
                if (labelSim) labelSim.textContent = `${val} チャンク`;
                saveToStorage();
                if (typeof callbacks.onSimulationDistance === "function") callbacks.onSimulationDistance(val);
            });
        }

        const rangeFov = document.getElementById("range-fov");
        if (rangeFov) {
            rangeFov.addEventListener("input", (e) => {
                const val = clampInt(e.target.value, 30, 110, settings.fov);
                settings.fov = val;
                const labelFov = document.getElementById("fovVal");
                if (labelFov) labelFov.textContent = formatFovLabel(val);
                saveToStorage();
                if (typeof callbacks.onFov === "function") callbacks.onFov(val);
            });
        }

        const rangeBright = document.getElementById("brightnessSlider");
        if (rangeBright) {
            rangeBright.addEventListener("input", (e) => {
                const val = clampInt(e.target.value, 0, 100, settings.brightness);
                settings.brightness = val;
                const labelBright = document.getElementById("brightnessVal");
                if (labelBright) labelBright.textContent = formatBrightnessLabel(val);
                saveToStorage();
                if (typeof callbacks.onBrightness === "function") callbacks.onBrightness(val);
            });
        }

        const rangeHud = document.getElementById("range-hud-scale");
        if (rangeHud) {
            rangeHud.addEventListener("input", (e) => {
                const val = clampInt(e.target.value, 70, 130, settings.hudScale);
                settings.hudScale = val;
                const labelHud = document.getElementById("hudScaleVal");
                if (labelHud) labelHud.textContent = `${val}%`;
                saveToStorage();
                if (typeof callbacks.onHudScale === "function") callbacks.onHudScale(val);
            });
        }

        const btnFpsCap = document.getElementById("btn-toggle-fps-cap");
        if (btnFpsCap) {
            btnFpsCap.addEventListener("click", () => {
                const idx = FPS_CAPS.indexOf(settings.fpsCap);
                settings.fpsCap = FPS_CAPS[(idx + 1) % FPS_CAPS.length];
                saveToStorage();
                syncUI();
                if (typeof callbacks.onFpsCap === "function") callbacks.onFpsCap(settings.fpsCap);
            });
        }

        const btnBob = document.getElementById("btn-toggle-bobbing");
        if (btnBob) {
            btnBob.addEventListener("click", () => {
                settings.viewBobbing = !settings.viewBobbing;
                saveToStorage();
                syncUI();
                if (typeof callbacks.onViewBobbing === "function") callbacks.onViewBobbing(settings.viewBobbing);
            });
        }

        const btnClouds = document.getElementById("btn-toggle-clouds");
        if (btnClouds) {
            btnClouds.addEventListener("click", () => {
                const curIdx = CLOUD_MODES.indexOf(settings.cloudMode);
                settings.cloudMode = CLOUD_MODES[(curIdx + 1) % CLOUD_MODES.length];
                saveToStorage();
                syncUI();
                if (typeof callbacks.onCloudMode === "function") callbacks.onCloudMode(settings.cloudMode);
                if (typeof callbacks.onCloudsEnabled === "function") callbacks.onCloudsEnabled(settings.cloudMode !== "off");
            });
        }

        const btnSmoothLight = document.getElementById("btn-toggle-smooth-light");
        if (btnSmoothLight) {
            btnSmoothLight.addEventListener("click", () => {
                settings.smoothLighting = !settings.smoothLighting;
                saveToStorage();
                syncUI();
                if (typeof callbacks.onSmoothLighting === "function") callbacks.onSmoothLighting(settings.smoothLighting);
            });
        }

        const btnFovFx = document.getElementById("btn-toggle-fov-fx");
        if (btnFovFx) {
            btnFovFx.addEventListener("click", () => {
                settings.fovEffects = !settings.fovEffects;
                saveToStorage();
                syncUI();
                if (typeof callbacks.onFovEffects === "function") callbacks.onFovEffects(settings.fovEffects);
            });
        }

        const btnDpi = document.getElementById("btn-toggle-highdpi");
        if (btnDpi) {
            btnDpi.addEventListener("click", () => {
                settings.highDpi = !settings.highDpi;
                saveToStorage();
                syncUI();
                if (typeof callbacks.onHighDpi === "function") callbacks.onHighDpi(settings.highDpi);
            });
        }

        const btnDebugHud = document.getElementById("btn-toggle-debug-hud");
        if (btnDebugHud) {
            btnDebugHud.addEventListener("click", () => {
                settings.showDebugHud = !settings.showDebugHud;
                saveToStorage();
                syncUI();
                if (typeof callbacks.onShowDebugHud === "function") callbacks.onShowDebugHud(settings.showDebugHud);
            });
        }

        const btnCrosshair = document.getElementById("btn-toggle-crosshair");
        if (btnCrosshair) {
            btnCrosshair.addEventListener("click", () => {
                settings.showCrosshair = !settings.showCrosshair;
                saveToStorage();
                syncUI();
                if (typeof callbacks.onShowCrosshair === "function") callbacks.onShowCrosshair(settings.showCrosshair);
            });
        }

        // --- サウンドタブ ---
        for (let i = 0; i < SOUND_SLIDERS.length; i++) {
            const item = SOUND_SLIDERS[i];
            const rangeEl = document.getElementById(item.rangeId);
            if (!rangeEl) continue;
            rangeEl.addEventListener("input", (e) => {
                const val = clampInt(e.target.value, 0, 100, settings[item.key]);
                settings[item.key] = val;
                const labelEl = document.getElementById(item.labelId);
                if (labelEl) labelEl.textContent = formatVolumeLabel(val);
                saveToStorage();
                notifySoundSettings();
            });
            rangeEl.addEventListener("change", () => {
                if (typeof callbacks.onSoundTestClick === "function") {
                    callbacks.onSoundTestClick();
                }
            });
        }

        // --- タッチ操作タブ ---
        const btnTouchMode = document.getElementById("btn-toggle-touch-mode");
        if (btnTouchMode) {
            btnTouchMode.addEventListener("click", () => {
                const idx = TOUCH_MODES.indexOf(settings.touchMode);
                settings.touchMode = TOUCH_MODES[(idx + 1) % TOUCH_MODES.length];
                saveToStorage();
                syncUI();
                notifyTouchSettings();
            });
        }

        const btnTouchVis = document.getElementById("btn-toggle-touch-vis");
        if (btnTouchVis) {
            btnTouchVis.addEventListener("click", () => {
                const idx = TOUCH_VIS_MODES.indexOf(settings.touchVisibility);
                settings.touchVisibility = TOUCH_VIS_MODES[(idx + 1) % TOUCH_VIS_MODES.length];
                saveToStorage();
                syncUI();
                notifyTouchSettings();
            });
        }

        const btnAutoSprint = document.getElementById("btn-toggle-touch-autosprint");
        if (btnAutoSprint) {
            btnAutoSprint.addEventListener("click", () => {
                settings.touchAutoSprint = !settings.touchAutoSprint;
                saveToStorage();
                syncUI();
                notifyTouchSettings();
            });
        }

        const rangeTouchSens = document.getElementById("range-touch-sens");
        if (rangeTouchSens) {
            rangeTouchSens.addEventListener("input", (e) => {
                const val = clampInt(e.target.value, 20, 200, settings.touchSensitivity);
                settings.touchSensitivity = val;
                const lbl = document.getElementById("touchSensVal");
                if (lbl) lbl.textContent = `${val}%`;
                saveToStorage();
                notifyTouchSettings();
            });
        }

        const rangeTouchSize = document.getElementById("range-touch-size");
        if (rangeTouchSize) {
            rangeTouchSize.addEventListener("input", (e) => {
                const val = clampInt(e.target.value, 60, 140, settings.touchButtonSize);
                settings.touchButtonSize = val;
                const lbl = document.getElementById("touchSizeVal");
                if (lbl) lbl.textContent = `${val}%`;
                saveToStorage();
                notifyTouchSettings();
            });
        }

        const rangeTouchOp = document.getElementById("range-touch-opacity");
        if (rangeTouchOp) {
            rangeTouchOp.addEventListener("input", (e) => {
                const val = clampInt(e.target.value, 30, 100, settings.touchOpacity);
                settings.touchOpacity = val;
                const lbl = document.getElementById("touchOpacityVal");
                if (lbl) lbl.textContent = `${val}%`;
                saveToStorage();
                notifyTouchSettings();
            });
        }

        const btnSwapJS = document.getElementById("btn-toggle-swap-jump-sneak");
        if (btnSwapJS) {
            btnSwapJS.addEventListener("click", () => {
                settings.swapJumpSneak = !settings.swapJumpSneak;
                saveToStorage();
                syncUI();
                notifyTouchSettings();
            });
        }

        const btnLefty = document.getElementById("btn-toggle-touch-lefty");
        if (btnLefty) {
            btnLefty.addEventListener("click", () => {
                settings.touchLeftHanded = !settings.touchLeftHanded;
                saveToStorage();
                syncUI();
                notifyTouchSettings();
            });
        }

        const btnOpenEditor = document.getElementById("btn-open-touch-editor");
        if (btnOpenEditor) {
            btnOpenEditor.addEventListener("click", () => {
                if (typeof callbacks.onOpenTouchLayoutEditor === "function") {
                    callbacks.onOpenTouchLayoutEditor();
                }
            });
        }

        const btnResetLayout = document.getElementById("btn-reset-touch-layout");
        if (btnResetLayout) {
            btnResetLayout.addEventListener("click", () => {
                settings.touchLayout = {};
                saveToStorage();
                notifyTouchSettings();
            });
        }

        // --- キーボード＆マウスタブ ---
        const rangeSens = document.getElementById("range-mouse-sens");
        if (rangeSens) {
            rangeSens.addEventListener("input", (e) => {
                const val = clampInt(e.target.value, 20, 200, settings.mouseSensitivity);
                settings.mouseSensitivity = val;
                const labelSens = document.getElementById("mouseSensVal");
                if (labelSens) labelSens.textContent = `${val}%`;
                saveToStorage();
                if (typeof callbacks.onMouseSensitivity === "function") callbacks.onMouseSensitivity(val);
            });
        }

        const btnInvertY = document.getElementById("btn-toggle-invert-y");
        if (btnInvertY) {
            btnInvertY.addEventListener("click", () => {
                settings.invertY = !settings.invertY;
                saveToStorage();
                syncUI();
                notifyControlSettings();
            });
        }

        const btnSneakMode = document.getElementById("btn-toggle-sneak-mode");
        if (btnSneakMode) {
            btnSneakMode.addEventListener("click", () => {
                settings.sneakToggle = !settings.sneakToggle;
                saveToStorage();
                syncUI();
                notifyControlSettings();
            });
        }

        const btnSprintMode = document.getElementById("btn-toggle-sprint-mode");
        if (btnSprintMode) {
            btnSprintMode.addEventListener("click", () => {
                settings.sprintToggle = !settings.sprintToggle;
                saveToStorage();
                syncUI();
                notifyControlSettings();
            });
        }

        const btnResetKeys = document.getElementById("btn-reset-keybinds");
        if (btnResetKeys) {
            btnResetKeys.addEventListener("click", () => {
                cancelKeybindCapture();
                settings.keybinds = { ...DEFAULT_KEYBINDS };
                saveToStorage();
                renderKeybindList();
                notifyControlSettings();
            });
        }

        const btnBack = document.getElementById("btn-settings-back");
        if (btnBack) {
            btnBack.addEventListener("click", () => {
                cancelKeybindCapture();
            });
        }

        const btnReset = document.getElementById("btn-settings-reset");
        if (btnReset) {
            btnReset.addEventListener("click", () => {
                clearTimeout(renderDistTimer);
                cancelKeybindCapture();
                settings = createFreshDefaults();
                saveToStorage();
                syncUI();
                applyAllCallbacks();
            });
        }

        syncUI();
    }

    return {
        get values() { return settings; },
        get isCapturingKeybind() { return listeningActionId !== null; },
        bindUI,
        syncUI,
        applyAll: applyAllCallbacks,
        cancelKeybindCapture,
        saveTouchLayout(layoutMap) {
            settings.touchLayout = sanitizeTouchLayout(layoutMap);
            saveToStorage();
            notifyTouchSettings();
        },
        resetTouchLayout() {
            settings.touchLayout = {};
            saveToStorage();
            notifyTouchSettings();
        },
        set(key, value) {
            settings = sanitizeSettings({ ...settings, [key]: value });
            saveToStorage();
            syncUI();
        }
    };
}