"use strict";

/* ======================================================
   【設定永続化・UIバインディング管理】(core/settings_manager.js)
   - localStorage による自動保存・起動時復元・範囲クランプ・リセット
   - 描画距離(2..32) / シミュレーション距離(2..12) / 視野角FOV(30..110)
     明るさ(0..100) / マウス感度(20..200) / 画面の揺れ / 雲 / 動的FOV / 高精細描画
   ====================================================== */

const STORAGE_KEY = "minecraft_js_settings_v1";

const CLOUD_MODES = Object.freeze(["fancy", "fast", "off"]);

export const DEFAULT_SETTINGS = Object.freeze({
    renderDistance: 6,
    simulationDistance: 4,
    fov: 70,
    brightness: 50,
    mouseSensitivity: 100,
    viewBobbing: true,
    cloudMode: "fancy",
    fovEffects: true,
    highDpi: true
});

function clampInt(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeCloudMode(rawMode, legacyEnabled) {
    if (rawMode === "fancy" || rawMode === "fast" || rawMode === "off") return rawMode;
    if (typeof legacyEnabled === "boolean") return legacyEnabled ? "fancy" : "off";
    return DEFAULT_SETTINGS.cloudMode;
}

function sanitizeSettings(raw) {
    const src = (raw && typeof raw === "object") ? raw : {};
    return {
        renderDistance: clampInt(src.renderDistance, 2, 32, DEFAULT_SETTINGS.renderDistance),
        simulationDistance: clampInt(src.simulationDistance, 2, 12, DEFAULT_SETTINGS.simulationDistance),
        fov: clampInt(src.fov, 30, 110, DEFAULT_SETTINGS.fov),
        brightness: clampInt(src.brightness, 0, 100, DEFAULT_SETTINGS.brightness),
        mouseSensitivity: clampInt(src.mouseSensitivity, 20, 200, DEFAULT_SETTINGS.mouseSensitivity),
        viewBobbing: (typeof src.viewBobbing === "boolean") ? src.viewBobbing : DEFAULT_SETTINGS.viewBobbing,
        cloudMode: sanitizeCloudMode(src.cloudMode, src.cloudsEnabled),
        fovEffects: (typeof src.fovEffects === "boolean") ? src.fovEffects : DEFAULT_SETTINGS.fovEffects,
        highDpi: (typeof src.highDpi === "boolean") ? src.highDpi : DEFAULT_SETTINGS.highDpi
    };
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

function formatCloudModeLabel(mode) {
    if (mode === "fancy") return "3D (描画優先)";
    if (mode === "fast") return "2D (処理優先)";
    return "OFF";
}

export function createSettingsManager(callbacks = {}) {
    let settings = loadFromStorage();
    let renderDistTimer = null;

    function loadFromStorage() {
        try {
            const raw = window.localStorage.getItem(STORAGE_KEY);
            if (!raw) return { ...DEFAULT_SETTINGS };
            return sanitizeSettings(JSON.parse(raw));
        } catch (_) {
            return { ...DEFAULT_SETTINGS };
        }
    }

    function saveToStorage() {
        try {
            window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
        } catch (_) {
            // プライベートブラウズ等で保存不可でも進行を止めない
        }
    }

    function applyAllCallbacks() {
        if (typeof callbacks.onRenderDistance === "function") callbacks.onRenderDistance(settings.renderDistance);
        if (typeof callbacks.onSimulationDistance === "function") callbacks.onSimulationDistance(settings.simulationDistance);
        if (typeof callbacks.onFov === "function") callbacks.onFov(settings.fov);
        if (typeof callbacks.onBrightness === "function") callbacks.onBrightness(settings.brightness);
        if (typeof callbacks.onMouseSensitivity === "function") callbacks.onMouseSensitivity(settings.mouseSensitivity);
        if (typeof callbacks.onViewBobbing === "function") callbacks.onViewBobbing(settings.viewBobbing);
        if (typeof callbacks.onCloudMode === "function") callbacks.onCloudMode(settings.cloudMode);
        if (typeof callbacks.onCloudsEnabled === "function") callbacks.onCloudsEnabled(settings.cloudMode !== "off");
        if (typeof callbacks.onFovEffects === "function") callbacks.onFovEffects(settings.fovEffects);
        if (typeof callbacks.onHighDpi === "function") callbacks.onHighDpi(settings.highDpi);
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

        const rangeSens = document.getElementById("range-mouse-sens");
        const labelSens = document.getElementById("mouseSensVal");
        if (rangeSens) rangeSens.value = String(settings.mouseSensitivity);
        if (labelSens) labelSens.textContent = `${settings.mouseSensitivity}%`;

        const btnBob = document.getElementById("btn-toggle-bobbing");
        if (btnBob) btnBob.textContent = `画面の揺れ: ${settings.viewBobbing ? "ON" : "OFF"}`;

        const btnClouds = document.getElementById("btn-toggle-clouds");
        if (btnClouds) btnClouds.textContent = `雲の表示: ${formatCloudModeLabel(settings.cloudMode)}`;

        const btnFovFx = document.getElementById("btn-toggle-fov-fx");
        if (btnFovFx) btnFovFx.textContent = `動的視野(ダッシュ): ${settings.fovEffects ? "ON" : "OFF"}`;

        const btnDpi = document.getElementById("btn-toggle-highdpi");
        if (btnDpi) btnDpi.textContent = `高精細描画: ${settings.highDpi ? "ON" : "OFF"}`;
    }

    function bindUI() {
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

        const btnReset = document.getElementById("btn-settings-reset");
        if (btnReset) {
            btnReset.addEventListener("click", () => {
                clearTimeout(renderDistTimer);
                settings = { ...DEFAULT_SETTINGS };
                saveToStorage();
                syncUI();
                applyAllCallbacks();
            });
        }

        syncUI();
    }

    return {
        get values() { return settings; },
        bindUI,
        syncUI,
        applyAll: applyAllCallbacks,
        set(key, value) {
            settings = sanitizeSettings({ ...settings, [key]: value });
            saveToStorage();
            syncUI();
        }
    };
}