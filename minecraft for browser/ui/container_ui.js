"use strict";

/* ======================================================
   【コンテナGUI（チェスト／かまど）＆ プレイヤーHUD】(ui/container_ui.js)
   - Minecraft Java Edition 準拠:
     * かまど（原料 / 実燃料スロット / 炎ゲージ / 精錬矢印 / 完成品）＋ 持ち物36スロット
     * チェスト（27スロット）＋ 持ち物36スロット
     * 左クリック全移動・右クリック分割/1個設置・Shift+左クリック高速移動
     * 燃料スロットフィルタ（燃料のみ投入可）・完成品スロット取り出し専用
   - サバイバルモード時の体力(HP)＆満腹度バー表示
   ====================================================== */

import { GAME_MODES } from '../entities/player_data.js';

function injectContainerStyles() {
    if (document.getElementById("mc-container-ui-style")) return;
    const style = document.createElement("style");
    style.id = "mc-container-ui-style";
    style.textContent = `
        #mc-container-backdrop {
            position: fixed;
            inset: 0;
            background: rgba(0, 0, 0, 0.55);
            display: none;
            align-items: center;
            justify-content: center;
            z-index: 5050;
            user-select: none;
            font-family: monospace, sans-serif;
        }
        #mc-container-panel {
            background: #c6c6c6;
            border: 3px solid #373737;
            box-shadow: inset 3px 3px 0 #ffffff, inset -3px -3px 0 #555555, 0 12px 32px rgba(0,0,0,0.6);
            padding: 12px 14px 14px;
            color: #222;
            width: min(94vw, 464px);
            max-height: calc(100vh - 32px);
            overflow-y: auto;
            box-sizing: border-box;
        }
        .mc-ui-header {
            display: flex;
            justify-content: space-between;
            align-items: center;
            margin-bottom: 8px;
            font-weight: bold;
            font-size: 14px;
        }
        .mc-ui-close {
            background: #8b8b8b;
            border: 2px solid #373737;
            color: #fff;
            cursor: pointer;
            padding: 2px 8px;
            font-weight: bold;
        }
        .mc-ui-close:hover { background: #a85555; }
        .mc-slot-grid {
            display: grid;
            grid-template-columns: repeat(9, 1fr);
            gap: 3px;
            margin-bottom: 8px;
        }
        .mc-slot {
            width: 100%;
            aspect-ratio: 1 / 1;
            min-width: 36px;
            background: #8b8b8b;
            border-top: 2px solid #373737;
            border-left: 2px solid #373737;
            border-right: 2px solid #ffffff;
            border-bottom: 2px solid #ffffff;
            position: relative;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            box-sizing: border-box;
        }
        .mc-slot.fixed-slot {
            width: 44px;
            height: 44px;
        }
        .mc-slot.output-slot {
            width: 50px;
            height: 50px;
        }
        .mc-slot:hover { background: #a4a4a4; }
        .mc-slot canvas {
            width: 80% !important;
            height: 80% !important;
            image-rendering: pixelated;
            pointer-events: none;
        }
        .mc-slot-count {
            position: absolute;
            right: 2px;
            bottom: 0px;
            color: #fff;
            font-size: 12px;
            font-weight: bold;
            text-shadow: 1.5px 1.5px 0 #000, -1px 0 0 #000, 0 -1px 0 #000;
            pointer-events: none;
        }
        .mc-durability-bar {
            position: absolute;
            left: 4px;
            right: 4px;
            bottom: 3px;
            height: 4px;
            background: #000;
            pointer-events: none;
        }
        .mc-durability-fill {
            height: 2px;
            margin-top: 1px;
            width: 100%;
            background: #00ff00;
        }
        .mc-slot-label {
            font-size: 11px;
            color: #333;
            font-weight: bold;
            margin: 4px 0 3px;
        }
        .mc-furnace-layout {
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 24px;
            margin: 8px 0 12px;
            padding: 8px;
            background: rgba(0, 0, 0, 0.08);
            border: 2px solid #8b8b8b;
        }
        .mc-furnace-col {
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 6px;
        }
        .mc-flame-bar {
            width: 26px;
            height: 26px;
            background: #444;
            border: 2px solid #222;
            position: relative;
            overflow: hidden;
        }
        .mc-flame-fill {
            position: absolute;
            bottom: 0;
            left: 0;
            right: 0;
            height: 0%;
            background: linear-gradient(to top, #ff4500, #ffcc00);
        }
        .mc-arrow-bar {
            width: 64px;
            height: 18px;
            background: #444;
            border: 2px solid #222;
            position: relative;
            overflow: hidden;
        }
        .mc-arrow-fill {
            position: absolute;
            top: 0;
            bottom: 0;
            left: 0;
            width: 0%;
            background: #ffffff;
        }
        .mc-ui-hint {
            font-size: 11px;
            color: #444;
            margin-top: 4px;
        }
        #mc-container-cursor {
            position: fixed;
            width: 40px;
            height: 40px;
            transform: translate(-50%, -50%);
            pointer-events: none;
            z-index: 9999;
            display: none;
            align-items: center;
            justify-content: center;
        }
        #mc-container-cursor canvas {
            width: 36px !important;
            height: 36px !important;
            image-rendering: pixelated;
            display: block;
        }
        #mc-survival-hud {
            position: fixed;
            left: 50%;
            bottom: 84px;
            transform: translateX(-50%);
            width: 460px;
            display: none;
            justify-content: space-between;
            pointer-events: none;
            z-index: 1500;
            font-family: monospace, sans-serif;
            text-shadow: 1px 1px 0 #000;
        }
        .mc-hud-bar {
            background: rgba(0, 0, 0, 0.45);
            padding: 3px 8px;
            border-radius: 4px;
            font-size: 14px;
            font-weight: bold;
            letter-spacing: 1px;
        }
        #mc-hud-extra {
            position: fixed;
            left: 50%;
            bottom: 112px;
            transform: translateX(-50%);
            width: 460px;
            display: none;
            justify-content: flex-end;
            pointer-events: none;
            z-index: 1500;
            font-family: monospace, sans-serif;
            text-shadow: 1px 1px 0 #000;
        }
        #mc-fire-vignette {
            position: fixed;
            inset: 0;
            pointer-events: none;
            z-index: 1400;
            display: none;
            box-shadow: inset 0 -64px 72px rgba(255, 100, 0, 0.65), inset 0 0 36px rgba(255, 60, 0, 0.45);
        }
    `;
    document.head.appendChild(style);
}

export function createContainerUI(deps) {
    const {
        getBlockConfiguration,
        keyToId,
        idToKey,
        createPreview,
        playerData = null,
        recipeEngine = null,
        onSyncInventoryUI = null,
        onDropOverflow = null,
        onOpenChanged = null,
        onContainerModified = null
    } = deps;

    injectContainerStyles();

    const backdrop = document.createElement("div");
    backdrop.id = "mc-container-backdrop";
    backdrop.innerHTML = `<div id="mc-container-panel"></div>`;
    document.body.appendChild(backdrop);
    const panel = backdrop.querySelector("#mc-container-panel");

    const cursorEl = document.createElement("div");
    cursorEl.id = "mc-container-cursor";
    document.body.appendChild(cursorEl);

    const survivalHud = document.createElement("div");
    survivalHud.id = "mc-survival-hud";
    survivalHud.innerHTML = `
        <div id="mc-hud-hp" class="mc-hud-bar" style="color:#ff4444;"></div>
        <div id="mc-hud-food" class="mc-hud-bar" style="color:#e6a23c;"></div>
    `;
    document.body.appendChild(survivalHud);
    const hudHpEl = survivalHud.querySelector("#mc-hud-hp");
    const hudFoodEl = survivalHud.querySelector("#mc-hud-food");

    const survivalExtraHud = document.createElement("div");
    survivalExtraHud.id = "mc-hud-extra";
    survivalExtraHud.innerHTML = `
        <div id="mc-hud-air" class="mc-hud-bar" style="color:#55ccff;"></div>
    `;
    document.body.appendChild(survivalExtraHud);
    const hudAirEl = survivalExtraHud.querySelector("#mc-hud-air");

    const fireVignetteEl = document.createElement("div");
    fireVignetteEl.id = "mc-fire-vignette";
    document.body.appendChild(fireVignetteEl);

    let activeBE = null;
    let activePartnerBE = null;
    let isOpen = false;
    let cursorItem = null; // { key, count } | null
    let lastMouseX = 0;
    let lastMouseY = 0;
    let lastItemsHash = "";
    let lastProgressHash = "";
    let lastPlayerInvHash = "";
    let chestRefs = null;
    let furnaceRefs = null;
    let playerSlotEls = [];

    document.addEventListener("mousemove", (e) => {
        lastMouseX = e.clientX;
        lastMouseY = e.clientY;
        if (isOpen && cursorItem) {
            cursorEl.style.left = `${lastMouseX}px`;
            cursorEl.style.top = `${lastMouseY}px`;
        }
    });

    backdrop.addEventListener("mousedown", (e) => {
        if (e.target === backdrop) close();
    });
    backdrop.addEventListener("contextmenu", (e) => e.preventDefault());

    function getMaxStackForKey(key) {
        if (!key) return 64;
        const bid = keyToId(key);
        const cfg = bid > 0 ? getBlockConfiguration(bid) : null;
        return (cfg && Number.isInteger(cfg.maxStackSize) && cfg.maxStackSize > 0)
            ? cfg.maxStackSize
            : 64;
    }

    function isFuelKey(key) {
        if (!key || !recipeEngine || typeof recipeEngine.getFuelBurnTicks !== "function") return false;
        return recipeEngine.getFuelBurnTicks(key) > 0;
    }

    function isSmeltableKey(key) {
        if (!key || !recipeEngine || typeof recipeEngine.matchSmelting !== "function") return false;
        return !!recipeEngine.matchSmelting(key);
    }

    function getMaxDurabilityForKey(key) {
        if (!key) return 0;
        const bid = keyToId(key);
        const cfg = bid > 0 ? getBlockConfiguration(bid) : null;
        return (cfg && Number.isInteger(cfg.maxDurability) && cfg.maxDurability > 0)
            ? cfg.maxDurability
            : 0;
    }

    function getDurabilityBarColor(ratio) {
        const clamped = Math.max(0, Math.min(1, ratio));
        const h = clamped * 2.0;
        const r = h <= 1.0 ? 255 : Math.round((2.0 - h) * 255);
        const g = h >= 1.0 ? 255 : Math.round(h * 255);
        return `rgb(${r},${g},0)`;
    }

    function cloneItemWithDurability(src, count) {
        if (!src || !src.key || count <= 0) return null;
        const out = { key: src.key, count };
        if (Number.isInteger(src.durability) && src.durability >= 0) {
            out.durability = src.durability;
        }
        return out;
    }

    function getPlayerSlot(i) {
        if (!playerData) return null;
        const cur = playerData.getSlot(i);
        return (cur && cur.key && cur.count > 0) ? cloneItemWithDurability(cur, cur.count) : null;
    }

    function setPlayerSlot(i, item) {
        if (!playerData) return;
        if (item && item.key && item.count > 0) {
            playerData.setSlot(i, item.key, Math.min(getMaxStackForKey(item.key), item.count | 0));
            const stored = playerData.getSlot(i);
            if (stored && Number.isInteger(item.durability) && item.durability >= 0) {
                stored.durability = item.durability;
            }
        } else {
            playerData.clearSlot(i);
        }
    }

    /**
     * プレイヤー36スロット（優先順: ホットバー0..8 → メイン9..35、または逆順）へ maxStackSize を守って格納
     * @returns {number} 入りきらなかった残数
     */
    function insertIntoPlayerInventory(key, count, hotbarFirst = true, durability = null) {
        if (!playerData || !key || count <= 0) return count;
        const maxStack = getMaxStackForKey(key);
        let rem = count | 0;
        const ranges = hotbarFirst ? [[0, 9], [9, 36]] : [[9, 36], [0, 9]];

        // Pass 1: 既存の同種スタックへ合体
        for (let r = 0; r < ranges.length && rem > 0; r++) {
            const [s, e] = ranges[r];
            for (let i = s; i < e && rem > 0; i++) {
                const dst = getPlayerSlot(i);
                if (dst && dst.key === key && dst.count < maxStack) {
                    const put = Math.min(maxStack - dst.count, rem);
                    setPlayerSlot(i, { key, count: dst.count + put });
                    rem -= put;
                }
            }
        }
        // Pass 2: 空きスロットへ配置
        for (let r = 0; r < ranges.length && rem > 0; r++) {
            const [s, e] = ranges[r];
            for (let i = s; i < e && rem > 0; i++) {
                if (!getPlayerSlot(i)) {
                    const put = Math.min(maxStack, rem);
                    const next = { key, count: put };
                    if (Number.isInteger(durability) && durability >= 0) next.durability = durability;
                    setPlayerSlot(i, next);
                    rem -= put;
                }
            }
        }
        return rem;
    }

    function insertIntoSlotArray(slots, key, count, durability = null) {
        const maxStack = getMaxStackForKey(key);
        let rem = count | 0;
        for (let i = 0; i < slots.length && rem > 0; i++) {
            const dst = slots[i];
            if (dst && dst.key === key && dst.count < maxStack) {
                const put = Math.min(maxStack - dst.count, rem);
                dst.count += put;
                rem -= put;
            }
        }
        for (let i = 0; i < slots.length && rem > 0; i++) {
            if (!slots[i]) {
                const put = Math.min(maxStack, rem);
                const next = { key, count: put };
                if (Number.isInteger(durability) && durability >= 0) next.durability = durability;
                slots[i] = next;
                rem -= put;
            }
        }
        return rem;
    }

    function insertIntoSingleSlot(getFn, setFn, key, count, durability = null) {
        const maxStack = getMaxStackForKey(key);
        let rem = count | 0;
        const cur = getFn();
        if (!cur) {
            const put = Math.min(maxStack, rem);
            const next = { key, count: put };
            if (Number.isInteger(durability) && durability >= 0) next.durability = durability;
            setFn(next);
            rem -= put;
        } else if (cur.key === key && cur.count < maxStack) {
            const put = Math.min(maxStack - cur.count, rem);
            setFn({ key, count: cur.count + put });
            rem -= put;
        }
        return rem;
    }

    async function renderSlotIcon(slotEl, blockKey, count, forceHideSingle = true, durability = null) {
        const maxStack = getMaxStackForKey(blockKey);
        const maxDur = getMaxDurabilityForKey(blockKey);
        const hasDurBar = maxDur > 0 && Number.isInteger(durability) && durability < maxDur;
        const showCount = count > 1 || (!forceHideSingle && maxStack > 1 && count === 1);
        const sig = (blockKey && count > 0)
            ? `${blockKey}:${count}:${showCount ? 1 : 0}:${hasDurBar ? durability : -1}`
            : "";
        if (slotEl.dataset.renderSig === sig) return;
        slotEl.dataset.renderSig = sig;

        const token = ((Number(slotEl.dataset.renderTok) || 0) + 1);
        slotEl.dataset.renderTok = String(token);

        if (!blockKey || count <= 0) {
            slotEl.innerHTML = "";
            slotEl.title = "";
            return;
        }

        const id = keyToId(blockKey);
        const cfg = getBlockConfiguration(id);
        let canvas = null;
        if (cfg && typeof createPreview === "function") {
            try {
                canvas = await createPreview(cfg);
            } catch (_) { }
        }
        if (Number(slotEl.dataset.renderTok) !== token) return;

        const baseName = cfg ? cfg.name : blockKey;
        slotEl.title = maxDur > 0
            ? `${baseName} (${Number.isInteger(durability) ? durability : maxDur}/${maxDur})`
            : `${baseName} ×${count}`;
        slotEl.innerHTML = "";
        if (canvas) slotEl.appendChild(canvas);
        if (showCount) {
            const badge = document.createElement("span");
            badge.className = "mc-slot-count";
            badge.textContent = String(count);
            slotEl.appendChild(badge);
        }
        if (hasDurBar) {
            const ratio = Math.max(0, Math.min(1, durability / maxDur));
            const bar = document.createElement("div");
            bar.className = "mc-durability-bar";
            const fill = document.createElement("div");
            fill.className = "mc-durability-fill";
            fill.style.width = `${Math.max(4, Math.round(ratio * 100))}%`;
            fill.style.background = getDurabilityBarColor(ratio);
            bar.appendChild(fill);
            slotEl.appendChild(bar);
        }
    }

    function renderCursor() {
        if (!isOpen || !cursorItem || !cursorItem.key || cursorItem.count <= 0) {
            cursorEl.style.display = "none";
            cursorEl.innerHTML = "";
            cursorEl.dataset.renderSig = "";
            return;
        }
        cursorEl.style.display = "flex";
        cursorEl.style.left = `${lastMouseX}px`;
        cursorEl.style.top = `${lastMouseY}px`;
        renderSlotIcon(cursorEl, cursorItem.key, cursorItem.count, true, cursorItem.durability ?? null);
    }

    /**
     * 共通スロットクリックハンドラ（左クリック全移動・右クリック分割/1個設置）
     * options: { canPlace(key), outputOnly, onShiftClick(cur) }
     */
    function handleSlotMouseDown(e, getFn, setFn, options = null) {
        e.preventDefault();
        e.stopPropagation();

        const isRight = (e.button === 2);
        const isShift = !!e.shiftKey;
        const cur = getFn();

        if (isShift && !isRight) {
            if (cur && options && typeof options.onShiftClick === "function") {
                options.onShiftClick(cur);
                afterInteraction();
            }
            return;
        }

        // 完成品専用スロット（取り出しのみ可・投入不可）
        if (options && options.outputOnly) {
            if (!cur) return;
            const maxStack = getMaxStackForKey(cur.key);
            if (!cursorItem) {
                cursorItem = cloneItemWithDurability(cur, cur.count);
                setFn(null);
                afterInteraction();
            } else if (cursorItem.key === cur.key && cursorItem.count + cur.count <= maxStack) {
                cursorItem.count += cur.count;
                setFn(null);
                afterInteraction();
            }
            return;
        }

        const canPlace = (key) => (!options || typeof options.canPlace !== "function" || options.canPlace(key));

        if (!isRight) {
            // 左クリック
            if (!cursorItem) {
                if (cur) {
                    cursorItem = cloneItemWithDurability(cur, cur.count);
                    setFn(null);
                }
            } else {
                if (!canPlace(cursorItem.key)) return;
                const maxStack = getMaxStackForKey(cursorItem.key);
                if (!cur) {
                    setFn(cloneItemWithDurability(cursorItem, cursorItem.count));
                    cursorItem = null;
                } else if (cur.key === cursorItem.key && cur.count < maxStack) {
                    const put = Math.min(maxStack - cur.count, cursorItem.count);
                    setFn({ key: cur.key, count: cur.count + put });
                    cursorItem.count -= put;
                    if (cursorItem.count <= 0) cursorItem = null;
                } else {
                    const swap = cloneItemWithDurability(cur, cur.count);
                    setFn(cloneItemWithDurability(cursorItem, cursorItem.count));
                    cursorItem = swap;
                }
            }
        } else {
            // 右クリック
            if (!cursorItem) {
                if (cur) {
                    const half = Math.ceil(cur.count / 2);
                    const left = cur.count - half;
                    cursorItem = cloneItemWithDurability(cur, half);
                    setFn(left > 0 ? cloneItemWithDurability(cur, left) : null);
                }
            } else {
                if (!canPlace(cursorItem.key)) return;
                const maxStack = getMaxStackForKey(cursorItem.key);
                if (!cur) {
                    setFn(cloneItemWithDurability(cursorItem, 1));
                    cursorItem.count -= 1;
                    if (cursorItem.count <= 0) cursorItem = null;
                } else if (cur.key === cursorItem.key && cur.count < maxStack) {
                    setFn({ key: cur.key, count: cur.count + 1 });
                    cursorItem.count -= 1;
                    if (cursorItem.count <= 0) cursorItem = null;
                } else {
                    const swap = cloneItemWithDurability(cur, cur.count);
                    setFn(cloneItemWithDurability(cursorItem, cursorItem.count));
                    cursorItem = swap;
                }
            }
        }

        afterInteraction();
    }

    function buildPlayerInventorySection(onShiftFromPlayerSlot) {
        const mainGrid = panel.querySelector("#mc-player-main-grid");
        const hotbarGrid = panel.querySelector("#mc-player-hotbar-grid");
        playerSlotEls = new Array(36);

        const makePlayerSlot = (idx) => {
            const slotEl = document.createElement("div");
            slotEl.className = "mc-slot";
            slotEl.addEventListener("contextmenu", (e) => e.preventDefault());
            slotEl.addEventListener("mousedown", (e) => {
                handleSlotMouseDown(
                    e,
                    () => getPlayerSlot(idx),
                    (next) => setPlayerSlot(idx, next),
                    { onShiftClick: (cur) => onShiftFromPlayerSlot(idx, cur) }
                );
            });
            playerSlotEls[idx] = slotEl;
            return slotEl;
        };

        for (let i = 9; i < 36; i++) mainGrid.appendChild(makePlayerSlot(i));
        for (let i = 0; i < 9; i++) hotbarGrid.appendChild(makePlayerSlot(i));
    }

    function computePlayerInvHash() {
        if (!playerData) return "";
        let s = "";
        for (let i = 0; i < 36; i++) {
            const it = playerData.getSlot(i);
            s += it ? `${it.key}:${it.count}:${it.durability ?? -1},` : ",";
        }
        return s;
    }

    function syncPlayerSlotsDOM() {
        if (playerSlotEls.length !== 36) return;
        const sig = computePlayerInvHash();
        if (sig === lastPlayerInvHash) return;
        lastPlayerInvHash = sig;
        for (let i = 0; i < 36; i++) {
            const it = getPlayerSlot(i);
            if (it) renderSlotIcon(playerSlotEls[i], it.key, it.count, true, it.durability ?? null);
            else renderSlotIcon(playerSlotEls[i], "", 0, true, null);
        }
    }

    function syncChestDOM(be, partnerBE = null) {
        if (!chestRefs) return;
        const slotsA = be.data.slots;
        const slotsB = partnerBE ? partnerBE.data.slots : null;
        const total = slotsB ? 54 : 27;

        for (let i = 0; i < total; i++) {
            const item = (i < 27) ? slotsA[i] : slotsB[i - 27];
            if (item && item.key && item.count > 0) renderSlotIcon(chestRefs.slotEls[i], item.key, item.count, true, item.durability ?? null);
            else renderSlotIcon(chestRefs.slotEls[i], "", 0, true, null);
        }
        syncPlayerSlotsDOM();
    }

    function insertIntoChestSlots(slotsA, slotsB, key, count, durability = null) {
        const maxStack = getMaxStackForKey(key);
        let rem = count | 0;
        const lists = slotsB ? [slotsA, slotsB] : [slotsA];

        // Pass 1: 既存の同種スタックへ優先合体
        for (let l = 0; l < lists.length && rem > 0; l++) {
            const arr = lists[l];
            for (let i = 0; i < arr.length && rem > 0; i++) {
                const dst = arr[i];
                if (dst && dst.key === key && dst.count < maxStack) {
                    const put = Math.min(maxStack - dst.count, rem);
                    dst.count += put;
                    rem -= put;
                }
            }
        }
        // Pass 2: 空きスロットへ配置
        for (let l = 0; l < lists.length && rem > 0; l++) {
            const arr = lists[l];
            for (let i = 0; i < arr.length && rem > 0; i++) {
                if (!arr[i]) {
                    const put = Math.min(maxStack, rem);
                    const next = { key, count: put };
                    if (Number.isInteger(durability) && durability >= 0) next.durability = durability;
                    arr[i] = next;
                    rem -= put;
                }
            }
        }
        return rem;
    }

    function buildChestUI(be, partnerBE = null) {
        furnaceRefs = null;
        lastPlayerInvHash = "";
        const isLarge = !!partnerBE;
        panel.innerHTML = `
            <div class="mc-ui-header">
                <span>${isLarge ? "大きなチェスト" : "チェスト"}</span>
                <button class="mc-ui-close" id="mc-ui-close-btn">✕</button>
            </div>
            <div class="mc-slot-grid" id="mc-chest-grid"></div>
            <div class="mc-slot-label">持ち物</div>
            <div class="mc-slot-grid" id="mc-player-main-grid"></div>
            <div class="mc-slot-grid" id="mc-player-hotbar-grid"></div>
            <div class="mc-ui-hint">左クリック: 全移動 / 右クリック: 半分・1個 / Shift+左: 一括移動</div>
        `;
        panel.querySelector("#mc-ui-close-btn").onclick = close;

        const chestGrid = panel.querySelector("#mc-chest-grid");
        const slotsA = be.data.slots;
        const slotsB = partnerBE ? partnerBE.data.slots : null;
        const total = isLarge ? 54 : 27;
        const slotEls = new Array(total);

        for (let i = 0; i < total; i++) {
            const targetArr = (i < 27) ? slotsA : slotsB;
            const localIdx = (i < 27) ? i : (i - 27);
            const slotEl = document.createElement("div");
            slotEl.className = "mc-slot";
            slotEl.addEventListener("contextmenu", (e) => e.preventDefault());
            slotEl.addEventListener("mousedown", (e) => {
                handleSlotMouseDown(
                    e,
                    () => targetArr[localIdx],
                    (next) => { targetArr[localIdx] = next; },
                    {
                        onShiftClick: (cur) => {
                            const rem = insertIntoPlayerInventory(cur.key, cur.count, true, cur.durability ?? null);
                            targetArr[localIdx] = rem > 0 ? cloneItemWithDurability(cur, rem) : null;
                        }
                    }
                );
            });
            chestGrid.appendChild(slotEl);
            slotEls[i] = slotEl;
        }

        buildPlayerInventorySection((idx, cur) => {
            const rem = insertIntoChestSlots(slotsA, slotsB, cur.key, cur.count, cur.durability ?? null);
            setPlayerSlot(idx, rem > 0 ? cloneItemWithDurability(cur, rem) : null);
        });

        chestRefs = { slotEls };
        syncChestDOM(be, partnerBE);
    }

    function syncFurnaceProgressDOM(be) {
        if (!furnaceRefs) return;
        const d = be.data;
        const burnPct = d.burnDuration > 0 ? Math.min(100, Math.round((d.burnTime / d.burnDuration) * 100)) : 0;
        const cookPct = d.cookTimeTotal > 0 ? Math.min(100, Math.round((d.cookTime / d.cookTimeTotal) * 100)) : 0;

        furnaceRefs.flameFill.style.height = `${burnPct}%`;
        furnaceRefs.flameBar.title = d.burnTime > 0 ? `燃焼中 (残り ${(d.burnTime / 20).toFixed(1)}秒)` : "未燃焼";
        furnaceRefs.arrowFill.style.width = `${cookPct}%`;
        furnaceRefs.arrowBar.title = `精錬進行: ${cookPct}%`;
        furnaceRefs.cookLabel.textContent = `${cookPct}%`;
    }

    function syncFurnaceSlotsDOM(be) {
        if (!furnaceRefs) return;
        const d = be.data;
        if (d.input && d.input.count > 0) renderSlotIcon(furnaceRefs.inSlot, d.input.key, d.input.count, true, d.input.durability ?? null);
        else renderSlotIcon(furnaceRefs.inSlot, "", 0, true, null);

        if (d.fuel && d.fuel.count > 0) renderSlotIcon(furnaceRefs.fuelSlot, d.fuel.key, d.fuel.count, true, d.fuel.durability ?? null);
        else renderSlotIcon(furnaceRefs.fuelSlot, "", 0, true, null);

        if (d.output && d.output.count > 0) renderSlotIcon(furnaceRefs.outSlot, d.output.key, d.output.count, true, d.output.durability ?? null);
        else renderSlotIcon(furnaceRefs.outSlot, "", 0, true, null);

        syncPlayerSlotsDOM();
    }

    function buildFurnaceUI(be) {
        chestRefs = null;
        lastPlayerInvHash = "";
        const d = be.data;

        panel.innerHTML = `
            <div class="mc-ui-header">
                <span>かまど</span>
                <button class="mc-ui-close" id="mc-ui-close-btn">✕</button>
            </div>
            <div class="mc-furnace-layout">
                <div class="mc-furnace-col">
                    <div class="mc-slot-label">原料</div>
                    <div class="mc-slot fixed-slot" id="mc-furnace-input"></div>
                    <div class="mc-flame-bar" id="mc-furnace-flame-bar"><div class="mc-flame-fill" id="mc-furnace-flame-fill"></div></div>
                    <div class="mc-slot fixed-slot" id="mc-furnace-fuel"></div>
                    <div class="mc-slot-label">燃料</div>
                </div>
                <div class="mc-furnace-col">
                    <div class="mc-arrow-bar" id="mc-furnace-arrow-bar"><div class="mc-arrow-fill" id="mc-furnace-arrow-fill"></div></div>
                    <div class="mc-slot-label" id="mc-furnace-cook-label">0%</div>
                </div>
                <div class="mc-furnace-col">
                    <div class="mc-slot-label">完成品</div>
                    <div class="mc-slot output-slot" id="mc-furnace-output"></div>
                </div>
            </div>
            <div class="mc-slot-label">持ち物</div>
            <div class="mc-slot-grid" id="mc-player-main-grid"></div>
            <div class="mc-slot-grid" id="mc-player-hotbar-grid"></div>
            <div class="mc-ui-hint">精錬: 丸石→石 / 砂→ガラス / 鉄・金鉱石→インゴット / 原木→木炭 / 生肉→焼き肉</div>
        `;
        panel.querySelector("#mc-ui-close-btn").onclick = close;

        const inSlot = panel.querySelector("#mc-furnace-input");
        const fuelSlot = panel.querySelector("#mc-furnace-fuel");
        const outSlot = panel.querySelector("#mc-furnace-output");

        inSlot.addEventListener("contextmenu", (e) => e.preventDefault());
        inSlot.addEventListener("mousedown", (e) => {
            handleSlotMouseDown(
                e,
                () => d.input,
                (next) => { d.input = next; },
                {
                    onShiftClick: (cur) => {
                        const rem = insertIntoPlayerInventory(cur.key, cur.count, true, cur.durability ?? null);
                        d.input = rem > 0 ? cloneItemWithDurability(cur, rem) : null;
                    }
                }
            );
        });

        fuelSlot.addEventListener("contextmenu", (e) => e.preventDefault());
        fuelSlot.addEventListener("mousedown", (e) => {
            handleSlotMouseDown(
                e,
                () => d.fuel,
                (next) => { d.fuel = next; },
                {
                    canPlace: (key) => isFuelKey(key),
                    onShiftClick: (cur) => {
                        const rem = insertIntoPlayerInventory(cur.key, cur.count, true, cur.durability ?? null);
                        d.fuel = rem > 0 ? cloneItemWithDurability(cur, rem) : null;
                    }
                }
            );
        });

        outSlot.addEventListener("contextmenu", (e) => e.preventDefault());
        outSlot.addEventListener("mousedown", (e) => {
            handleSlotMouseDown(
                e,
                () => d.output,
                (next) => { d.output = next; },
                {
                    outputOnly: true,
                    onShiftClick: (cur) => {
                        const rem = insertIntoPlayerInventory(cur.key, cur.count, true, cur.durability ?? null);
                        d.output = rem > 0 ? cloneItemWithDurability(cur, rem) : null;
                    }
                }
            );
        });

        // Java Edition AbstractFurnaceMenu#quickMoveStack 準拠の Shift+クリック自動振り分け
        buildPlayerInventorySection((idx, cur) => {
            let rem = cur.count;
            if (isSmeltableKey(cur.key)) {
                rem = insertIntoSingleSlot(() => d.input, (n) => { d.input = n; }, cur.key, rem, cur.durability ?? null);
            } else if (isFuelKey(cur.key)) {
                rem = insertIntoSingleSlot(() => d.fuel, (n) => { d.fuel = n; }, cur.key, rem, cur.durability ?? null);
            } else {
                // 持ち物(9..35) ⇔ ホットバー(0..8) 間移動
                const inHotbar = idx < 9;
                const s = inHotbar ? 9 : 0;
                const e = inHotbar ? 36 : 9;
                const maxStack = getMaxStackForKey(cur.key);
                for (let i = s; i < e && rem > 0; i++) {
                    const dst = getPlayerSlot(i);
                    if (dst && dst.key === cur.key && dst.count < maxStack) {
                        const put = Math.min(maxStack - dst.count, rem);
                        setPlayerSlot(i, { key: cur.key, count: dst.count + put });
                        rem -= put;
                    }
                }
                for (let i = s; i < e && rem > 0; i++) {
                    if (!getPlayerSlot(i)) {
                        const put = Math.min(maxStack, rem);
                        setPlayerSlot(i, cloneItemWithDurability(cur, put));
                        rem -= put;
                    }
                }
            }
            setPlayerSlot(idx, rem > 0 ? cloneItemWithDurability(cur, rem) : null);
        });

        furnaceRefs = {
            inSlot,
            fuelSlot,
            outSlot,
            flameBar: panel.querySelector("#mc-furnace-flame-bar"),
            flameFill: panel.querySelector("#mc-furnace-flame-fill"),
            arrowBar: panel.querySelector("#mc-furnace-arrow-bar"),
            arrowFill: panel.querySelector("#mc-furnace-arrow-fill"),
            cookLabel: panel.querySelector("#mc-furnace-cook-label")
        };

        syncFurnaceSlotsDOM(be);
        syncFurnaceProgressDOM(be);
    }

    function computeItemsHash(be, partnerBE = null) {
        if (!be) return "";
        if (be.type === "minecraft:furnace") {
            const d = be.data;
            return `f|${d.input?.key}:${d.input?.count}|${d.fuel?.key}:${d.fuel?.count}|${d.output?.key}:${d.output?.count}`;
        }
        const h1 = be.data.slots.map(s => s ? `${s.key}:${s.count}:${s.durability ?? -1}` : "").join(",");
        if (!partnerBE) return `c|${be.key}|${h1}`;
        const h2 = partnerBE.data.slots.map(s => s ? `${s.key}:${s.count}:${s.durability ?? -1}` : "").join(",");
        return `c2|${be.key}|${partnerBE.key}|${h1}|${h2}`;
    }

    function computeProgressHash(be) {
        if (!be || be.type !== "minecraft:furnace") return "";
        const d = be.data;
        return `${d.burnTime}|${d.burnDuration}|${d.cookTime}|${d.cookTimeTotal}`;
    }

    function afterInteraction() {
        if (!isOpen || !activeBE) return;
        const nextItemsHash = computeItemsHash(activeBE, activePartnerBE);
        const changed = nextItemsHash !== lastItemsHash;
        lastItemsHash = nextItemsHash;
        lastProgressHash = computeProgressHash(activeBE);

        if (activeBE.type === "minecraft:chest") syncChestDOM(activeBE, activePartnerBE);
        else if (activeBE.type === "minecraft:furnace") {
            syncFurnaceSlotsDOM(activeBE);
            syncFurnaceProgressDOM(activeBE);
        }
        renderCursor();

        if (typeof onSyncInventoryUI === "function") onSyncInventoryUI();
        if (changed && typeof onContainerModified === "function") onContainerModified(activeBE, activePartnerBE);
    }

    function open(be, partnerBE = null) {
        if (!be) return;
        if (isOpen && activeBE && typeof onOpenChanged === "function") {
            onOpenChanged(false, activeBE, activePartnerBE);
        }
        activeBE = be;
        activePartnerBE = (partnerBE && partnerBE !== be) ? partnerBE : null;
        isOpen = true;
        backdrop.style.display = "flex";
        lastItemsHash = computeItemsHash(activeBE, activePartnerBE);
        lastProgressHash = computeProgressHash(activeBE);
        if (activeBE.type === "minecraft:chest") buildChestUI(activeBE, activePartnerBE);
        else if (activeBE.type === "minecraft:furnace") buildFurnaceUI(activeBE);
        renderCursor();
        if (typeof onOpenChanged === "function") onOpenChanged(true, activeBE, activePartnerBE);
    }

    function close() {
        if (!isOpen) return;
        // カーソルにアイテムを持ったまま閉じたら紛失せず持ち物へ返却（溢れたらドロップ）
        if (cursorItem && cursorItem.key && cursorItem.count > 0) {
            const rem = insertIntoPlayerInventory(cursorItem.key, cursorItem.count, true, cursorItem.durability ?? null);
            if (rem > 0 && typeof onDropOverflow === "function") {
                const bid = keyToId(cursorItem.key);
                if (bid > 0) onDropOverflow(bid, rem);
            }
            cursorItem = null;
        }
        renderCursor();

        const closedBE = activeBE;
        const closedPartnerBE = activePartnerBE;
        isOpen = false;
        activeBE = null;
        activePartnerBE = null;
        chestRefs = null;
        furnaceRefs = null;
        playerSlotEls = [];
        lastPlayerInvHash = "";
        lastItemsHash = "";
        lastProgressHash = "";
        backdrop.style.display = "none";

        if (typeof onSyncInventoryUI === "function") onSyncInventoryUI();
        if (typeof onOpenChanged === "function") onOpenChanged(false, closedBE, closedPartnerBE);
    }

    function refreshIfOpen() {
        if (!isOpen || !activeBE) return;

        if (activeBE.type === "minecraft:furnace") {
            const pHash = computeProgressHash(activeBE);
            if (pHash !== lastProgressHash) {
                lastProgressHash = pHash;
                syncFurnaceProgressDOM(activeBE);
            }
            const iHash = computeItemsHash(activeBE);
            if (iHash !== lastItemsHash) {
                lastItemsHash = iHash;
                syncFurnaceSlotsDOM(activeBE);
            }
            syncPlayerSlotsDOM();
            return;
        }

        const iHash = computeItemsHash(activeBE, activePartnerBE);
        if (iHash !== lastItemsHash) {
            lastItemsHash = iHash;
            syncChestDOM(activeBE, activePartnerBE);
        }
        syncPlayerSlotsDOM();
    }

    function updateSurvivalHUD(playerDataObj, isUnderwater = false) {
        if (!playerDataObj || playerDataObj.gameMode !== GAME_MODES.SURVIVAL) {
            if (survivalHud.style.display !== "none") survivalHud.style.display = "none";
            if (survivalExtraHud.style.display !== "none") survivalExtraHud.style.display = "none";
            if (fireVignetteEl.style.display !== "none") fireVignetteEl.style.display = "none";
            return;
        }
        if (survivalHud.style.display !== "flex") survivalHud.style.display = "flex";

        const hearts = Math.max(0, Math.min(10, Math.ceil(playerDataObj.health / 2)));
        const foods = Math.max(0, Math.min(10, Math.ceil(playerDataObj.foodLevel / 2)));
        const hpStr = "♥".repeat(hearts) + "♡".repeat(10 - hearts) + ` ${Math.ceil(playerDataObj.health)}/20`;
        const fdStr = "◆".repeat(foods) + "◇".repeat(10 - foods) + ` ${playerDataObj.foodLevel}/20`;
        if (hudHpEl.textContent !== hpStr) hudHpEl.textContent = hpStr;
        if (hudFoodEl.textContent !== fdStr) hudFoodEl.textContent = fdStr;

        // 炎上エフェクトは FirstPersonHand の fire_0 オーバーレイへ一本化
        if (fireVignetteEl.style.display !== "none") fireVignetteEl.style.display = "none";

        const showAir = !!isUnderwater;
        survivalExtraHud.style.display = showAir ? "flex" : "none";
        if (showAir) {
            const maxAir = playerDataObj.maxAir || 300;
            const curAir = Number.isFinite(playerDataObj.air) ? playerDataObj.air : maxAir;
            const bubbles = Math.max(0, Math.min(10, Math.ceil((Math.max(0, curAir) / maxAir) * 10)));
            const airStr = "●".repeat(bubbles) + "○".repeat(10 - bubbles);
            if (hudAirEl.textContent !== airStr) hudAirEl.textContent = airStr;
        }
    }

    return {
        get isOpen() { return isOpen; },
        get activeBlockEntity() { return activeBE; },
        get activePartnerBlockEntity() { return activePartnerBE; },
        open,
        close,
        refreshIfOpen,
        updateSurvivalHUD
    };
}