"use strict";
import { GAME_MODES } from '../entities/player_data.js';
import { TICKS_PER_DAY } from '../world/sky_system.js';
import {
    loadWorldData,
    listWorlds,
    renameWorld,
    deleteWorld,
    duplicateWorld,
    exportWorldToBlob,
    importWorldFromFile
} from '../world/save_manager.js';
import {
    WORLD_TYPE_IDS,
    getWorldTypeConfig,
    listWorldTypes
} from '../world/dimensions.js';

/* ======================================================
   【タイトル・複数ワールド選択・作成・リネームUI】(ui/world_menu_ui.js)
   - 新規ワールド作成画面・ゲームモード選択・シード入力
   - IndexedDB 保存済みワールド一覧・選択起動・名前変更モーダル・削除
   - ローディング画面の表示＆進捗管理
   ====================================================== */

/**
 * 保存された座標・視点データを安全に検証・クランプする
 */
export function sanitizeSavedPosition(rawPos) {
    if (!rawPos || typeof rawPos !== "object") {
        return { x: 0, y: 40, z: 0, yaw: 0, pitch: 0 };
    }
    const x = Number.isFinite(rawPos.x) ? Math.max(-30000000, Math.min(30000000, rawPos.x)) : 0;
    const y = Number.isFinite(rawPos.y) ? Math.max(-10, Math.min(512, rawPos.y)) : 64;
    const z = Number.isFinite(rawPos.z) ? Math.max(-30000000, Math.min(30000000, rawPos.z)) : 0;
    const savedYaw = Number.isFinite(rawPos.yaw) ? rawPos.yaw : 0;
    const savedPitch = Number.isFinite(rawPos.pitch)
        ? Math.max(-Math.PI / 2, Math.min(Math.PI / 2, rawPos.pitch))
        : 0;
    return { x, y, z, yaw: savedYaw, pitch: savedPitch };
}

function formatWorldTimestamp(ms) {
    if (!ms || !Number.isFinite(ms)) return "-";
    const d = new Date(ms);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${y}/${m}/${day} ${hh}:${mm}`;
}

function getGameModeLabelJa(mode) {
    if (mode === GAME_MODES.SURVIVAL) return "サバイバル";
    if (mode === GAME_MODES.SPECTATOR) return "スペクテイター";
    return "クリエイティブ";
}

export function createWorldMenuUI(deps) {
    const {
        applySeed,
        startGame
    } = deps;

    const ui = {
        menu: document.getElementById("main-menu"),
        config: document.getElementById("world-config"),
        worldSelect: document.getElementById("world-select"),
        worldList: document.getElementById("world-list"),
        loading: document.getElementById("loading-screen"),
        loadingFill: document.getElementById("loading-fill"),
        nameInput: document.getElementById("world-name"),
        seedInput: document.getElementById("world-seed"),
        btnConfigGameMode: document.getElementById("btn-config-gamemode"),
        btnConfigWorldType: document.getElementById("btn-config-worldtype"),
        worldSelectStatus: document.getElementById("world-select-status"),
        btnPlaySelected: document.getElementById("btn-play-selected"),
        btnWorldCreateNew: document.getElementById("btn-world-create-new"),
        btnDuplicateWorld: document.getElementById("btn-duplicate-world"),
        btnExportWorld: document.getElementById("btn-export-world"),
        btnImportWorld: document.getElementById("btn-import-world"),
        worldImportInput: document.getElementById("world-import-input"),
        btnRenameWorld: document.getElementById("btn-rename-world"),
        btnDeleteWorld: document.getElementById("btn-delete-world"),
        btnWorldSelectBack: document.getElementById("btn-world-select-back"),
        renameModal: document.getElementById("world-rename-modal"),
        renameInput: document.getElementById("world-rename-input"),
        btnRenameConfirm: document.getElementById("btn-rename-confirm"),
        btnRenameCancel: document.getElementById("btn-rename-cancel")
    };

    let isLaunchingWorld = false;
    let isBusyWorldAction = false;
    let configSelectedGameMode = GAME_MODES.CREATIVE;
    let configSelectedWorldType = WORLD_TYPE_IDS.DEFAULT;
    let configReturnTarget = "menu"; // "menu" | "world-select"
    let cachedWorldList = [];
    let selectedWorldUid = null;

    function syncConfigGameModeButton() {
        if (ui.btnConfigGameMode) {
            ui.btnConfigGameMode.textContent = `ゲームモード: ${getGameModeLabelJa(configSelectedGameMode)}`;
        }
    }

    function syncConfigWorldTypeButton() {
        if (ui.btnConfigWorldType) {
            const wtCfg = getWorldTypeConfig(configSelectedWorldType);
            ui.btnConfigWorldType.textContent = `ワールドタイプ: ${wtCfg.label}`;
        }
    }

    function openWorldConfigScreen(from = "menu") {
        configReturnTarget = from;
        configSelectedGameMode = GAME_MODES.CREATIVE;
        configSelectedWorldType = WORLD_TYPE_IDS.DEFAULT;
        syncConfigGameModeButton();
        syncConfigWorldTypeButton();
        if (ui.nameInput) ui.nameInput.value = "";
        if (ui.seedInput) ui.seedInput.value = "";

        if (ui.menu) ui.menu.style.display = "none";
        if (ui.worldSelect) ui.worldSelect.style.display = "none";
        if (ui.config) ui.config.style.display = "flex";
    }

    function setWorldSelectStatus(message = "", color = "#ffff88") {
        if (!ui.worldSelectStatus) return;
        ui.worldSelectStatus.textContent = message;
        ui.worldSelectStatus.style.color = color;
    }

    function updateWorldSelectButtons() {
        const hasSelection = !!selectedWorldUid && cachedWorldList.some((w) => w.worldUid === selectedWorldUid);
        if (!hasSelection) selectedWorldUid = null;
        const locked = isBusyWorldAction || isLaunchingWorld;
        if (ui.btnPlaySelected) ui.btnPlaySelected.disabled = locked || !hasSelection;
        if (ui.btnWorldCreateNew) ui.btnWorldCreateNew.disabled = locked;
        if (ui.btnDuplicateWorld) ui.btnDuplicateWorld.disabled = locked || !hasSelection;
        if (ui.btnExportWorld) ui.btnExportWorld.disabled = locked || !hasSelection;
        if (ui.btnImportWorld) ui.btnImportWorld.disabled = locked;
        if (ui.btnRenameWorld) ui.btnRenameWorld.disabled = locked || !hasSelection;
        if (ui.btnDeleteWorld) ui.btnDeleteWorld.disabled = locked || !hasSelection;
        if (ui.btnWorldSelectBack) ui.btnWorldSelectBack.disabled = locked;
    }

    function renderWorldListUI() {
        if (!ui.worldList) return;
        ui.worldList.innerHTML = "";

        if (cachedWorldList.length === 0) {
            const emptyEl = document.createElement("div");
            emptyEl.className = "world-list-empty";
            emptyEl.textContent = "保存された世界はまだありません。「新しい世界を作成」または「インポート」から始められます。";
            ui.worldList.appendChild(emptyEl);
            updateWorldSelectButtons();
            return;
        }

        for (let i = 0; i < cachedWorldList.length; i++) {
            const w = cachedWorldList[i];
            const card = document.createElement("div");
            card.className = "world-card" + (w.worldUid === selectedWorldUid ? " selected" : "");
            card.dataset.uid = w.worldUid;

            const nameEl = document.createElement("div");
            nameEl.className = "world-card-name";
            nameEl.textContent = w.name;

            const metaEl = document.createElement("div");
            metaEl.className = "world-card-meta";
            const wtCfg = getWorldTypeConfig(w.worldType);
            const dimTag = (w.dimension && w.dimension !== "overworld") ? ` | ${w.dimension}` : "";
            metaEl.textContent =
                `${getGameModeLabelJa(w.gameMode)} | ${wtCfg.id}${dimTag} | Seed: ${w.seed} | ` +
                `更新: ${formatWorldTimestamp(w.savedAt)} | 編集チャンク: ${w.chunkCount}`;

            card.appendChild(nameEl);
            card.appendChild(metaEl);

            card.onclick = () => {
                selectedWorldUid = w.worldUid;
                const cards = ui.worldList.querySelectorAll(".world-card");
                for (let c = 0; c < cards.length; c++) {
                    cards[c].classList.toggle("selected", cards[c].dataset.uid === selectedWorldUid);
                }
                updateWorldSelectButtons();
            };

            card.ondblclick = () => {
                selectedWorldUid = w.worldUid;
                launchSelectedWorld();
            };

            ui.worldList.appendChild(card);
        }

        updateWorldSelectButtons();
    }

    async function refreshWorldList() {
        cachedWorldList = await listWorlds();
        if (selectedWorldUid && !cachedWorldList.some((w) => w.worldUid === selectedWorldUid)) {
            selectedWorldUid = null;
        }
        if (!selectedWorldUid && cachedWorldList.length > 0) {
            selectedWorldUid = cachedWorldList[0].worldUid;
        }
        renderWorldListUI();
    }

    async function openWorldSelectScreen() {
        if (ui.menu) ui.menu.style.display = "none";
        if (ui.config) ui.config.style.display = "none";
        if (ui.worldSelect) ui.worldSelect.style.display = "flex";
        setWorldSelectStatus("");
        if (ui.worldList) {
            ui.worldList.innerHTML = '<div class="world-list-empty">読み込み中...</div>';
        }
        try {
            await refreshWorldList();
        } catch (error) {
            console.error("ワールド一覧の読み込みに失敗しました:", error);
            if (ui.worldList) {
                ui.worldList.innerHTML = '<div class="world-list-empty">ワールド一覧の読み込みに失敗しました。</div>';
            }
        }
    }

    function closeRenameModal() {
        if (ui.renameModal) ui.renameModal.style.display = "none";
    }

    function openRenameModal() {
        if (!selectedWorldUid || !ui.renameModal || !ui.renameInput) return;
        const target = cachedWorldList.find((w) => w.worldUid === selectedWorldUid);
        if (!target) return;

        ui.renameInput.value = target.name || "";
        ui.renameModal.style.display = "flex";
        ui.renameInput.focus();
        ui.renameInput.select();
    }

    async function confirmRenameWorld() {
        if (!selectedWorldUid || !ui.renameInput) return;
        const nextName = ui.renameInput.value.trim();
        if (!nextName) {
            alert("ワールド名を入力してください。");
            ui.renameInput.focus();
            return;
        }

        try {
            await renameWorld(selectedWorldUid, nextName);
            closeRenameModal();
            await refreshWorldList();
        } catch (error) {
            console.error("ワールド名の変更に失敗しました:", error);
            alert("ワールド名の変更に失敗しました。");
        }
    }

    async function deleteSelectedWorld() {
        if (!selectedWorldUid || isBusyWorldAction) return;
        const target = cachedWorldList.find((w) => w.worldUid === selectedWorldUid);
        if (!target) return;

        const ok = confirm(`ワールド「${target.name}」を完全に削除しますか？\nこの操作は取り消せません。`);
        if (!ok) return;

        isBusyWorldAction = true;
        updateWorldSelectButtons();
        setWorldSelectStatus(`「${target.name}」を削除中...`, "#ffaa88");

        try {
            await deleteWorld(selectedWorldUid);
            selectedWorldUid = null;
            await refreshWorldList();
            setWorldSelectStatus(`「${target.name}」を削除しました`, "#aaffaa");
        } catch (error) {
            console.error("ワールドの削除に失敗しました:", error);
            setWorldSelectStatus("ワールドの削除に失敗しました", "#ff8888");
            alert("ワールドの削除に失敗しました。");
        } finally {
            isBusyWorldAction = false;
            updateWorldSelectButtons();
        }
    }

    async function duplicateSelectedWorld() {
        if (!selectedWorldUid || isBusyWorldAction) return;
        const target = cachedWorldList.find((w) => w.worldUid === selectedWorldUid);
        if (!target) return;

        isBusyWorldAction = true;
        updateWorldSelectButtons();
        setWorldSelectStatus(`「${target.name}」を複製中...`, "#ffff88");

        try {
            const copied = await duplicateWorld(selectedWorldUid);
            selectedWorldUid = copied.worldUid;
            await refreshWorldList();
            if (ui.worldList) ui.worldList.scrollTop = 0;
            setWorldSelectStatus(
                `「${copied.name}」を作成しました (${copied.chunkCount} チャンク)`,
                "#88ff88"
            );
        } catch (error) {
            console.error("ワールドの複製に失敗しました:", error);
            setWorldSelectStatus("ワールドの複製に失敗しました", "#ff8888");
            alert(`ワールドの複製に失敗しました。\n${error?.message || ""}`);
        } finally {
            isBusyWorldAction = false;
            updateWorldSelectButtons();
        }
    }

    async function exportSelectedWorld() {
        if (!selectedWorldUid || isBusyWorldAction) return;
        const target = cachedWorldList.find((w) => w.worldUid === selectedWorldUid);
        if (!target) return;

        isBusyWorldAction = true;
        updateWorldSelectButtons();
        setWorldSelectStatus(`「${target.name}」をエクスポート中...`, "#ffff88");

        try {
            const exported = await exportWorldToBlob(selectedWorldUid);
            const url = URL.createObjectURL(exported.blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = exported.filename;
            document.body.appendChild(a);
            a.click();
            a.remove();
            // Safari / モバイルブラウザでのダウンロード中断を防ぐため遅延解放
            setTimeout(() => URL.revokeObjectURL(url), 10000);

            const sizeKB = (exported.byteLength / 1024).toFixed(1);
            setWorldSelectStatus(
                `「${exported.filename}」を出力しました (${sizeKB} KB / ${exported.chunkCount} チャンク)`,
                "#88ddff"
            );
        } catch (error) {
            console.error("ワールドのエクスポートに失敗しました:", error);
            setWorldSelectStatus("エクスポートに失敗しました", "#ff8888");
            alert(`ワールドのエクスポートに失敗しました。\n${error?.message || ""}`);
        } finally {
            isBusyWorldAction = false;
            updateWorldSelectButtons();
        }
    }

    async function importWorldFile(file) {
        if (!file || isBusyWorldAction) return;

        isBusyWorldAction = true;
        updateWorldSelectButtons();
        setWorldSelectStatus(`「${file.name}」をインポート中...`, "#ffff88");

        try {
            const imported = await importWorldFromFile(file);
            selectedWorldUid = imported.worldUid;
            await refreshWorldList();
            if (ui.worldList) ui.worldList.scrollTop = 0;
            setWorldSelectStatus(
                `「${imported.name}」をインポートしました (${imported.chunkCount} チャンク)`,
                "#88ff88"
            );
        } catch (error) {
            console.error("ワールドのインポートに失敗しました:", error);
            setWorldSelectStatus("インポートに失敗しました", "#ff8888");
            alert(`ワールドのインポートに失敗しました。\n${error?.message || "ファイル形式を確認してください。"}`);
        } finally {
            isBusyWorldAction = false;
            updateWorldSelectButtons();
        }
    }

    function showLoading(percent = null) {
        if (ui.loading) ui.loading.style.display = "flex";
        if (percent !== null && ui.loadingFill) {
            ui.loadingFill.style.width = `${percent}%`;
        }
    }

    function setLoadingProgress(percent) {
        if (ui.loadingFill) ui.loadingFill.style.width = `${percent}%`;
    }

    function hideAllMenus() {
        if (ui.config) ui.config.style.display = "none";
        if (ui.menu) ui.menu.style.display = "none";
        if (ui.worldSelect) ui.worldSelect.style.display = "none";
        closeRenameModal();
        if (ui.loading) ui.loading.style.display = "none";
    }

    async function launchSelectedWorld() {
        if (isLaunchingWorld || !selectedWorldUid) return;
        isLaunchingWorld = true;

        try {
            if (ui.config) ui.config.style.display = "none";
            if (ui.menu) ui.menu.style.display = "none";
            if (ui.worldSelect) ui.worldSelect.style.display = "none";
            closeRenameModal();
            showLoading(5);

            const targetMeta = cachedWorldList.find((w) => w.worldUid === selectedWorldUid);
            const targetDim = targetMeta?.dimension || "overworld";
            const saveData = await loadWorldData(selectedWorldUid, targetDim);

            if (saveData) {
                const restoredTime = (typeof saveData.gameTime === "number" && Number.isFinite(saveData.gameTime))
                    ? ((saveData.gameTime % TICKS_PER_DAY) + TICKS_PER_DAY) % TICKS_PER_DAY
                    : 6000;

                const startPos = sanitizeSavedPosition(saveData.pos);

                console.log(
                    `[Load] ロード成功: Name=${saveData.worldName}, Seed=${saveData.seed}, Time=${Math.floor(restoredTime)}, ` +
                    `Chunks=${saveData.chunks?.size || 0}件, Hotbar=${saveData.playerState?.hotbarKeys?.filter(Boolean).length || 0}個`
                );

                await startGame(
                    saveData.seed,
                    startPos,
                    saveData.chunks,
                    restoredTime,
                    saveData.worldUid || null,
                    saveData.playerState || null,
                    saveData.simulationState || null,
                    saveData.worldEntitiesState || null,
                    {
                        worldName: saveData.worldName || "新しい世界",
                        gameMode: Number.isInteger(saveData.gameMode) ? saveData.gameMode : GAME_MODES.CREATIVE,
                        dimension: saveData.dimension || "overworld",
                        worldType: saveData.worldType || WORLD_TYPE_IDS.DEFAULT,
                        dimensionStates: saveData.dimensionStates || null
                    }
                );
            } else {
                if (ui.loading) ui.loading.style.display = "none";
                if (ui.worldSelect) ui.worldSelect.style.display = "flex";
                isLaunchingWorld = false;
                alert("選択したワールドのデータが見つかりませんでした。");
            }
        } catch (error) {
            console.error("ロード中にエラーが発生しました:", error);
            if (ui.loading) ui.loading.style.display = "none";
            if (ui.worldSelect) ui.worldSelect.style.display = "flex";
            isLaunchingWorld = false;
            alert("データの読み込みに失敗しました。IndexedDBの状態を確認してください。");
        }
    }

    function bindEvents() {
        const btnToConfig = document.getElementById("btn-to-world-config");
        if (btnToConfig) btnToConfig.onclick = () => openWorldConfigScreen("menu");

        if (ui.btnConfigGameMode) {
            ui.btnConfigGameMode.onclick = () => {
                configSelectedGameMode = (configSelectedGameMode === GAME_MODES.CREATIVE)
                    ? GAME_MODES.SURVIVAL
                    : GAME_MODES.CREATIVE;
                syncConfigGameModeButton();
            };
        }

        if (ui.btnConfigWorldType) {
            const types = listWorldTypes();
            ui.btnConfigWorldType.onclick = () => {
                const curIdx = types.findIndex((t) => t.id === configSelectedWorldType);
                const nextIdx = (curIdx + 1) % types.length;
                configSelectedWorldType = types[nextIdx].id;
                syncConfigWorldTypeButton();
            };
        }

        const btnBack = document.getElementById("btn-back-to-menu");
        if (btnBack) {
            btnBack.onclick = () => {
                if (ui.config) ui.config.style.display = "none";
                if (configReturnTarget === "world-select" && ui.worldSelect) {
                    ui.worldSelect.style.display = "flex";
                } else if (ui.menu) {
                    ui.menu.style.display = "flex";
                }
            };
        }

        if (ui.btnWorldCreateNew) ui.btnWorldCreateNew.onclick = () => openWorldConfigScreen("world-select");
        if (ui.btnWorldSelectBack) {
            ui.btnWorldSelectBack.onclick = () => {
                if (ui.worldSelect) ui.worldSelect.style.display = "none";
                if (ui.menu) ui.menu.style.display = "flex";
            };
        }
        if (ui.btnDuplicateWorld) ui.btnDuplicateWorld.onclick = duplicateSelectedWorld;
        if (ui.btnExportWorld) ui.btnExportWorld.onclick = exportSelectedWorld;
        if (ui.btnImportWorld) {
            ui.btnImportWorld.onclick = () => {
                if (isBusyWorldAction || isLaunchingWorld || !ui.worldImportInput) return;
                ui.worldImportInput.value = "";
                ui.worldImportInput.click();
            };
        }
        if (ui.worldImportInput) {
            ui.worldImportInput.onchange = async (e) => {
                const file = e.target && e.target.files ? e.target.files[0] : null;
                e.target.value = "";
                if (file) {
                    await importWorldFile(file);
                }
            };
        }
        if (ui.btnRenameWorld) ui.btnRenameWorld.onclick = openRenameModal;
        if (ui.btnDeleteWorld) ui.btnDeleteWorld.onclick = deleteSelectedWorld;
        if (ui.btnRenameConfirm) ui.btnRenameConfirm.onclick = confirmRenameWorld;
        if (ui.btnRenameCancel) ui.btnRenameCancel.onclick = closeRenameModal;

        if (ui.renameInput) {
            ui.renameInput.addEventListener("keydown", (e) => {
                if (e.key === "Enter") {
                    e.preventDefault();
                    confirmRenameWorld();
                } else if (e.key === "Escape") {
                    e.preventDefault();
                    closeRenameModal();
                }
            });
        }

        const btnStart = document.getElementById("btn-start-game");
        if (btnStart) {
            btnStart.onclick = async () => {
                if (isLaunchingWorld) return;
                isLaunchingWorld = true;

                try {
                    if (ui.menu) ui.menu.style.display = "none";
                    if (ui.config) ui.config.style.display = "none";
                    if (ui.worldSelect) ui.worldSelect.style.display = "none";
                    showLoading();

                    const worldName = (ui.nameInput && ui.nameInput.value.trim())
                        ? ui.nameInput.value.trim().slice(0, 40)
                        : "新しい世界";
                    const rawSeed = ui.seedInput ? ui.seedInput.value.trim() : "";
                    const seedSource = rawSeed === ""
                        ? undefined
                        : (/^-?\d+$/.test(rawSeed) ? Number(rawSeed) : rawSeed);
                    const seed = applySeed(seedSource);

                    await startGame(seed, null, null, 0, null, null, null, null, {
                        worldName,
                        gameMode: configSelectedGameMode,
                        dimension: "overworld",
                        worldType: configSelectedWorldType
                    });
                } catch (error) {
                    console.error("新規ワールド生成中にエラーが発生しました:", error);
                    alert("ワールドの生成に失敗しました。ページを再読み込みしてください。");
                    if (ui.loading) ui.loading.style.display = "none";
                    if (ui.menu) ui.menu.style.display = "flex";
                    isLaunchingWorld = false;
                }
            };
        }

        const btnLoadSaved = document.getElementById("btn-load-saved");
        if (btnLoadSaved) {
            btnLoadSaved.onclick = () => {
                if (isLaunchingWorld) return;
                openWorldSelectScreen();
            };
        }

        if (ui.btnPlaySelected) {
            ui.btnPlaySelected.onclick = launchSelectedWorld;
        }
    }

    bindEvents();

    return {
        showLoading,
        setLoadingProgress,
        hideAllMenus,
        closeRenameModal
    };
}