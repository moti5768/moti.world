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
import { ensureUiGlintStyles, syncSlotGlintOverlay } from '../blocks/enchant_glint.js';
import {
    cloneEnchantments,
    hasEnchantments,
    formatEnchantmentLabel,
    formatEnchantmentsTooltip,
    serializeEnchantmentsSig,
    countBookshelvesAround,
    canEnchantItem,
    generateEnchantOffers,
    isItemStackableWith,
    computeAnvilResult
} from '../world/enchantment_engine.js';

function injectContainerStyles() {
    if (document.getElementById("mc-container-ui-style")) return;
    const style = document.createElement("style");
    style.id = "mc-container-ui-style";
    style.textContent = `
        #mc-container-backdrop {
            position: fixed;
            inset: 0;
            padding: calc(6px + env(safe-area-inset-top)) calc(6px + env(safe-area-inset-right)) calc(6px + env(safe-area-inset-bottom)) calc(6px + env(safe-area-inset-left));
            background: rgba(0, 0, 0, 0.55);
            display: none;
            align-items: center;
            justify-content: center;
            z-index: 5050;
            user-select: none;
            touch-action: auto;
            box-sizing: border-box;
            font-family: monospace, sans-serif;
        }
        #mc-container-panel {
            background: #c6c6c6;
            border: 3px solid #373737;
            box-shadow: inset 3px 3px 0 #ffffff, inset -3px -3px 0 #555555, 0 12px 32px rgba(0,0,0,0.6);
            padding: 10px 12px 12px;
            color: #222;
            width: min(100%, 464px);
            max-height: 100%;
            display: flex;
            flex-direction: column;
            overflow: hidden;
            box-sizing: border-box;
        }
        .mc-ui-header {
            display: flex;
            justify-content: space-between;
            align-items: center;
            gap: 6px;
            margin-bottom: 6px;
            font-weight: bold;
            font-size: 14px;
            flex-shrink: 0;
        }
        .mc-ui-header-right {
            display: flex;
            align-items: center;
            gap: 4px;
            flex-wrap: nowrap;
        }
        .mc-touch-modes {
            display: flex;
            align-items: center;
            gap: 3px;
        }
        .mc-mode-btn {
            background: #9c9c9c;
            border: 2px solid #373737;
            box-shadow: inset 1px 1px 0 #dcdcdc, inset -1px -1px 0 #666;
            color: #111;
            font-family: monospace, sans-serif;
            font-size: 11px;
            font-weight: bold;
            padding: 3px 7px;
            cursor: pointer;
            white-space: nowrap;
            touch-action: manipulation;
        }
        .mc-mode-btn.active {
            background: #3d8b3d;
            color: #ffffff;
            border-color: #1d4d1d;
            box-shadow: inset 1px 1px 0 #70c970, inset -1px -1px 0 #235823;
        }
        .mc-ui-close {
            background: #8b8b8b;
            border: 2px solid #373737;
            color: #fff;
            cursor: pointer;
            padding: 2px 8px;
            min-width: 28px;
            min-height: 28px;
            font-weight: bold;
            touch-action: manipulation;
        }
        .mc-ui-close:hover { background: #a85555; }
        .mc-container-body {
            flex: 1;
            min-height: 0;
            overflow-y: auto;
            overflow-x: hidden;
            -webkit-overflow-scrolling: touch;
            overscroll-behavior: contain;
            touch-action: pan-y;
            display: flex;
            flex-direction: column;
            gap: 4px;
        }
        .mc-pane {
            min-width: 0;
            display: flex;
            flex-direction: column;
        }
        .mc-slot-grid {
            display: grid;
            grid-template-columns: repeat(9, minmax(0, 1fr));
            gap: 3px;
            margin-bottom: 6px;
        }
        .mc-slot-grid-3 {
            display: grid;
            grid-template-columns: repeat(3, 44px);
            gap: 3px;
            justify-content: center;
            margin: 6px auto 10px;
        }
        .mc-slot-grid-5 {
            display: grid;
            grid-template-columns: repeat(5, 44px);
            gap: 3px;
            justify-content: center;
            margin: 10px auto 12px;
        }
        .mc-slot {
            width: 100%;
            aspect-ratio: 1 / 1;
            min-width: 0;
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
            touch-action: pan-y;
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
        .mc-slot.touch-selected {
            background: #6f946f;
            outline: 2.5px solid #66ff66;
            outline-offset: -2px;
            z-index: 2;
        }
        .mc-slot.drag-distribute-slot {
            background: #9f9860 !important;
            outline: 2px solid #ffee66 !important;
            outline-offset: -2px;
            z-index: 3;
        }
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
            margin: 2px 0 3px;
        }
        .mc-furnace-layout {
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 20px;
            margin: 4px 0 6px;
            padding: 8px;
            background: rgba(0, 0, 0, 0.08);
            border: 2px solid #8b8b8b;
        }
        .mc-furnace-col {
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 5px;
        }
        .mc-flame-bar {
            width: 24px;
            height: 24px;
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
            width: 56px;
            height: 16px;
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
        .mc-enchant-layout {
            display: flex;
            align-items: stretch;
            gap: 10px;
            margin: 4px 0 6px;
            padding: 8px;
            background: rgba(24, 12, 38, 0.12);
            border: 2px solid #8b8b8b;
        }
        .mc-enchant-left {
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            gap: 6px;
            min-width: 96px;
        }
        .mc-enchant-slots {
            display: flex;
            align-items: center;
            gap: 6px;
        }
        .mc-enchant-meta {
            font-size: 11px;
            font-weight: bold;
            color: #3a235a;
            text-align: center;
            line-height: 1.3;
        }
        .mc-enchant-offers {
            flex: 1;
            display: flex;
            flex-direction: column;
            gap: 5px;
            min-width: 0;
        }
        .mc-enchant-offer-btn {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            width: 100%;
            min-height: 36px;
            padding: 5px 9px;
            background: #6c5b4c;
            border-top: 2px solid #9e8a78;
            border-left: 2px solid #9e8a78;
            border-right: 2px solid #3c3027;
            border-bottom: 2px solid #3c3027;
            color: #f4e6c8;
            font-family: monospace, sans-serif;
            font-size: 12px;
            font-weight: bold;
            text-align: left;
            cursor: pointer;
            box-sizing: border-box;
            touch-action: manipulation;
        }
        .mc-enchant-offer-btn:hover:not(:disabled) {
            background: #7f6a96;
            border-top-color: #c2a5e0;
            border-left-color: #c2a5e0;
            color: #ffff80;
        }
        .mc-enchant-offer-btn:disabled {
            background: #57524d;
            border-color: #3a3734;
            color: #a59d93;
            cursor: not-allowed;
            opacity: 0.78;
        }
        .mc-enchant-clue {
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .mc-enchant-cost {
            flex-shrink: 0;
            color: #80ff20;
            text-shadow: 1px 1px 0 #1e330a;
            font-size: 12px;
        }
        .mc-enchant-offer-btn:disabled .mc-enchant-cost {
            color: #c96868;
            text-shadow: 1px 1px 0 #260d0d;
        }
        .mc-anvil-layout {
            display: flex;
            flex-direction: column;
            gap: 8px;
            margin: 4px 0 6px;
            padding: 8px 10px;
            background: rgba(0, 0, 0, 0.08);
            border: 2px solid #8b8b8b;
        }
        .mc-anvil-name-row {
            display: flex;
            align-items: center;
            gap: 6px;
        }
        .mc-anvil-name-input {
            flex: 1;
            min-width: 0;
            height: 28px;
            padding: 2px 8px;
            background: #3b3b3b;
            color: #ffffff;
            border: 2px solid #1f1f1f;
            box-shadow: inset 1px 1px 0 #111;
            font-family: monospace, sans-serif;
            font-size: 13px;
            font-weight: bold;
            box-sizing: border-box;
        }
        .mc-anvil-name-input:disabled {
            background: #6c6c6c;
            color: #bcbcbc;
        }
        .mc-anvil-slots-row {
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 10px;
        }
        .mc-anvil-op {
            font-size: 20px;
            font-weight: bold;
            color: #444;
            line-height: 1;
        }
        .mc-anvil-op.blocked {
            color: #c83232;
        }
        .mc-anvil-cost-line {
            min-height: 16px;
            text-align: center;
            font-size: 12px;
            font-weight: bold;
            color: #3d7a10;
            text-shadow: 1px 1px 0 rgba(0,0,0,0.2);
        }
        .mc-anvil-cost-line.insufficient {
            color: #c62828;
        }
        .mc-ui-hint {
            font-size: 10px;
            color: #444;
            margin-top: 3px;
            flex-shrink: 0;
        }
        /* スマホ縦画面向けコンパクト収容 */
        @media (max-width: 600px) {
            #mc-container-panel {
                padding: 7px 8px 8px;
            }
            .mc-ui-header {
                font-size: 12px;
                margin-bottom: 4px;
            }
            .mc-mode-btn {
                font-size: 10px;
                padding: 3px 5px;
            }
            .mc-slot-grid {
                gap: 2px;
                margin-bottom: 4px;
            }
            .mc-slot-count {
                font-size: 10px;
            }
            .mc-slot.fixed-slot {
                width: 38px;
                height: 38px;
            }
            .mc-slot.output-slot {
                width: 44px;
                height: 44px;
            }
            .mc-furnace-layout {
                gap: 14px;
                padding: 6px;
            }
            .mc-ui-hint {
                display: none;
            }
        }
        /* スマホ横画面向け: 統合版 Pocket UI 風の左右2カラム（ラージチェスト54枠も1画面収容） */
        @media (max-height: 540px) and (min-width: 540px) {
            #mc-container-panel {
                width: min(100%, 780px);
                padding: 6px 10px 8px;
            }
            .mc-ui-header {
                font-size: 12px;
                margin-bottom: 4px;
            }
            .mc-ui-close {
                min-width: 24px;
                min-height: 24px;
                padding: 1px 6px;
                font-size: 12px;
            }
            .mc-container-body {
                display: grid;
                grid-template-columns: 1fr 1fr;
                gap: 10px;
                align-items: start;
            }
            .mc-container-body.mc-body-furnace {
                grid-template-columns: 0.78fr 1.22fr;
                align-items: center;
            }
            .mc-slot-grid {
                gap: 2px;
                margin-bottom: 4px;
            }
            .mc-slot-label {
                font-size: 10px;
                margin: 0 0 2px;
            }
            .mc-slot-count {
                font-size: 10px;
            }
            .mc-slot.fixed-slot {
                width: 38px;
                height: 38px;
            }
            .mc-slot.output-slot {
                width: 42px;
                height: 42px;
            }
            .mc-furnace-layout {
                gap: 12px;
                padding: 6px;
                margin: 0;
            }
            .mc-arrow-bar {
                width: 44px;
                height: 14px;
            }
            .mc-ui-hint {
                display: none;
            }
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
        #mc-xp-hud {
            position: fixed;
            left: 50%;
            bottom: calc(74px + env(safe-area-inset-bottom));
            transform: translateX(-50%);
            width: min(460px, calc(100vw - 24px - env(safe-area-inset-left) - env(safe-area-inset-right)));
            display: none;
            flex-direction: column;
            align-items: center;
            pointer-events: none;
            z-index: 1505;
            font-family: monospace, sans-serif;
        }
        #mc-xp-level {
            color: #80ff20;
            font-size: 14px;
            font-weight: bold;
            line-height: 1;
            margin-bottom: -3px;
            text-shadow: 1.5px 0 0 #000, -1.5px 0 0 #000, 0 1.5px 0 #000, 0 -1.5px 0 #000, 1.5px 1.5px 0 #000;
            z-index: 2;
        }
        #mc-xp-bar-bg {
            width: 100%;
            height: 7px;
            background: #232b1f;
            border: 1px solid #000;
            box-sizing: border-box;
            overflow: hidden;
            position: relative;
        }
        #mc-xp-bar-fill {
            height: 100%;
            width: 0%;
            background: linear-gradient(to bottom, #9cff3a, #4fc312);
        }
        #mc-survival-hud {
            position: fixed;
            left: 50%;
            bottom: calc(92px + env(safe-area-inset-bottom));
            transform: translateX(-50%);
            width: min(460px, calc(100vw - 24px - env(safe-area-inset-left) - env(safe-area-inset-right)));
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
            bottom: calc(120px + env(safe-area-inset-bottom));
            transform: translateX(-50%);
            width: min(460px, calc(100vw - 24px - env(safe-area-inset-left) - env(safe-area-inset-right)));
            display: none;
            justify-content: space-between;
            align-items: center;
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
        getWorldBlockId = null,
        onEnchantApplied = null,
        onAnvilUsed = null,
        onSyncInventoryUI = null,
        onDropOverflow = null,
        onOpenChanged = null,
        onContainerModified = null,
        onTakeFurnaceOutput = null
    } = deps;

    injectContainerStyles();
    ensureUiGlintStyles();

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
        <div id="mc-hud-armor" class="mc-hud-bar" style="color:#c8dcf0; visibility:hidden;"></div>
        <div id="mc-hud-air" class="mc-hud-bar" style="color:#55ccff; visibility:hidden;"></div>
    `;
    document.body.appendChild(survivalExtraHud);
    const hudArmorEl = survivalExtraHud.querySelector("#mc-hud-armor");
    const hudAirEl = survivalExtraHud.querySelector("#mc-hud-air");

    const fireVignetteEl = document.createElement("div");
    fireVignetteEl.id = "mc-fire-vignette";
    document.body.appendChild(fireVignetteEl);

    const xpHudEl = document.createElement("div");
    xpHudEl.id = "mc-xp-hud";
    xpHudEl.innerHTML = `
        <div id="mc-xp-level" style="display:none;"></div>
        <div id="mc-xp-bar-bg"><div id="mc-xp-bar-fill"></div></div>
    `;
    document.body.appendChild(xpHudEl);
    const xpLevelEl = xpHudEl.querySelector("#mc-xp-level");
    const xpBarFillEl = xpHudEl.querySelector("#mc-xp-bar-fill");

    const isTouchPrimary = !!(
        (window.matchMedia && window.matchMedia("(pointer: coarse)").matches) ||
        ("ontouchstart" in window && !window.matchMedia?.("(pointer: fine)").matches)
    );
    let activeBE = null;
    let activePartnerBE = null;
    let isOpen = false;
    let cursorItem = null; // { key, count } | null
    let touchMode = isTouchPrimary ? "quick" : "normal"; // "normal" | "quick" | "one" | "half" | "swap"
    let selectedSlot = null; // { el, getFn, setFn, options }
    let lastTouchTapTime = 0;
    let lastMouseX = 0;
    let lastMouseY = 0;
    let lastItemsHash = "";
    let lastProgressHash = "";
    let lastPlayerInvHash = "";
    let chestRefs = null;
    let furnaceRefs = null;
    let gridRefs = null;
    let enchantState = null;
    let enchantRefs = null;
    let anvilState = null;
    let anvilRefs = null;
    let playerSlotEls = [];

    const slotRegistry = new WeakMap();
    const dragState = {
        active: false,
        isTouch: false,
        mode: "one",
        sourceSlot: null,
        originItem: null,
        distributableCount: 0,
        keepInSource: 0,
        slots: [],
        slotSet: new Set()
    };
    let lastLeftClickTime = 0;
    let lastLeftClickEl = null;

    document.addEventListener("mousemove", (e) => {
        lastMouseX = e.clientX;
        lastMouseY = e.clientY;
        if (isOpen && cursorItem) {
            cursorEl.style.left = `${lastMouseX}px`;
            cursorEl.style.top = `${lastMouseY}px`;
        }
        if (isOpen && dragState.active && !dragState.isTouch) {
            const hitEl = document.elementFromPoint(e.clientX, e.clientY)?.closest(".mc-slot");
            if (hitEl) {
                const meta = slotRegistry.get(hitEl);
                if (meta) addSlotToDrag(meta);
            }
        }
    });

    document.addEventListener("mouseup", () => {
        if (dragState.active && !dragState.isTouch) {
            finishDragDistribution();
        }
    });

    function handleBackdropDropOrClose(isRightClick) {
        // 1. PC: カーソル保持中のアイテムを UI 外クリックで投げ捨て (左=全数 / 右=1個)
        if (cursorItem && cursorItem.key && cursorItem.count > 0) {
            const bid = keyToId(cursorItem.key);
            const dropQty = isRightClick ? 1 : cursorItem.count;
            if (bid > 0 && typeof onDropOverflow === "function") {
                onDropOverflow(bid, dropQty, cursorItem);
            }
            cursorItem.count -= dropQty;
            if (cursorItem.count <= 0) cursorItem = null;
            afterInteraction();
            return;
        }

        // 2. スマホ: 入替モードで選択中のスロットを UI 外タップで投げ捨て
        if (selectedSlot && typeof selectedSlot.getFn === "function" && typeof selectedSlot.setFn === "function") {
            const src = selectedSlot.getFn();
            if (src && src.key && src.count > 0) {
                const bid = keyToId(src.key);
                const dropQty = (touchMode === "one") ? 1 : src.count;
                if (bid > 0 && typeof onDropOverflow === "function") {
                    onDropOverflow(bid, dropQty, src);
                }
                const left = src.count - dropQty;
                selectedSlot.setFn(left > 0 ? cloneItemWithDurability(src, left) : null);
                if (left <= 0) clearTouchSelection();
                afterInteraction();
                return;
            }
            clearTouchSelection();
        }

        // 3. 何も持っていない場合はコンテナを閉じる
        close();
    }

    backdrop.addEventListener("mousedown", (e) => {
        if (e.target !== backdrop) return;
        if ((performance.now() - lastTouchTapTime) < 500) {
            e.preventDefault();
            return;
        }
        if (e.button !== 0 && e.button !== 2) return;
        e.preventDefault();
        e.stopPropagation();
        handleBackdropDropOrClose(e.button === 2);
    });
    backdrop.addEventListener("touchend", (e) => {
        if (e.target !== backdrop) return;
        e.preventDefault();
        e.stopPropagation();
        lastTouchTapTime = performance.now();
        handleBackdropDropOrClose(false);
    }, { passive: false });
    backdrop.addEventListener("contextmenu", (e) => e.preventDefault());

    function clearTouchSelection() {
        if (selectedSlot && selectedSlot.el) {
            selectedSlot.el.classList.remove("touch-selected");
        }
        selectedSlot = null;
    }

    function buildTouchModeBarHTML() {
        const modes = isTouchPrimary
            ? [
                ["quick", "即移動"],
                ["one", "1個"],
                ["half", "半分"],
                ["swap", "入替"]
            ]
            : [
                ["normal", "通常"],
                ["quick", "即移動"],
                ["one", "1個"],
                ["half", "半分"]
            ];
        return `<div class="mc-touch-modes">${modes.map(([id, label]) =>
            `<button type="button" class="mc-mode-btn${touchMode === id ? " active" : ""}" data-mc-mode="${id}">${label}</button>`
        ).join("")}</div>`;
    }

    function bindTouchModeButtons() {
        const btns = panel.querySelectorAll(".mc-mode-btn");
        btns.forEach((btn) => {
            btn.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                const nextMode = btn.dataset.mcMode;
                if (!nextMode || nextMode === touchMode) return;
                if (cursorItem && cursorItem.key && cursorItem.count > 0) {
                    const rem = insertIntoPlayerInventory(cursorItem.key, cursorItem.count, true, cursorItem.durability ?? null, cursorItem.enchantments ?? null, cursorItem);
                    if (rem > 0 && typeof onDropOverflow === "function") {
                        const bid = keyToId(cursorItem.key);
                        if (bid > 0) onDropOverflow(bid, rem, cursorItem);
                    }
                    cursorItem = null;
                    afterInteraction();
                }
                touchMode = nextMode;
                clearTouchSelection();
                btns.forEach((b) => b.classList.toggle("active", b.dataset.mcMode === touchMode));
            });
        });
    }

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
        const clonedEnch = cloneEnchantments(src.enchantments);
        if (clonedEnch) {
            out.enchantments = clonedEnch;
        }
        if (typeof src.customName === "string" && src.customName.length > 0) {
            out.customName = src.customName;
        }
        if (Number.isInteger(src.repairCost) && src.repairCost > 0) {
            out.repairCost = src.repairCost;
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
            const dur = (Number.isInteger(item.durability) && item.durability >= 0) ? item.durability : null;
            const ench = cloneEnchantments(item.enchantments);
            playerData.setSlot(i, item.key, Math.min(getMaxStackForKey(item.key), item.count | 0), dur, ench, item);
            const stored = playerData.getSlot(i);
            if (stored) {
                if (dur !== null) stored.durability = dur;
                if (ench) stored.enchantments = ench;
                else delete stored.enchantments;
                if (typeof item.customName === "string" && item.customName.length > 0) stored.customName = item.customName;
                else delete stored.customName;
                if (Number.isInteger(item.repairCost) && item.repairCost > 0) stored.repairCost = item.repairCost;
                else delete stored.repairCost;
            }
        } else {
            playerData.clearSlot(i);
        }
    }

    function buildItemWithMeta(key, count, durability, enchantments, extraMeta) {
        const next = { key, count };
        if (Number.isInteger(durability) && durability >= 0) next.durability = durability;
        const clonedEnch = cloneEnchantments(enchantments);
        if (clonedEnch) next.enchantments = clonedEnch;
        if (extraMeta && typeof extraMeta.customName === "string" && extraMeta.customName.length > 0) {
            next.customName = extraMeta.customName;
        }
        if (extraMeta && Number.isInteger(extraMeta.repairCost) && extraMeta.repairCost > 0) {
            next.repairCost = extraMeta.repairCost;
        }
        return next;
    }

    /**
     * プレイヤー36スロット（優先順: ホットバー0..8 → メイン9..35、または逆順）へ maxStackSize を守って格納
     * @returns {number} 入りきらなかった残数
     */
    function insertIntoPlayerInventory(key, count, hotbarFirst = true, durability = null, enchantments = null, extraMeta = null) {
        if (!playerData || !key || count <= 0) return count;
        const maxStack = getMaxStackForKey(key);
        const probe = buildItemWithMeta(key, 1, durability, enchantments, extraMeta);
        let rem = count | 0;
        const ranges = hotbarFirst ? [[0, 9], [9, 36]] : [[9, 36], [0, 9]];

        // Pass 1: スタック可能かつメタ一致の既存スタックへ合体
        if (!hasEnchantments(probe)) {
            for (let r = 0; r < ranges.length && rem > 0; r++) {
                const [s, e] = ranges[r];
                for (let i = s; i < e && rem > 0; i++) {
                    const dst = getPlayerSlot(i);
                    if (dst && dst.count < maxStack && isItemStackableWith(dst, probe)) {
                        const put = Math.min(maxStack - dst.count, rem);
                        setPlayerSlot(i, cloneItemWithDurability(dst, dst.count + put));
                        rem -= put;
                    }
                }
            }
        }
        // Pass 2: 空きスロットへ配置
        for (let r = 0; r < ranges.length && rem > 0; r++) {
            const [s, e] = ranges[r];
            for (let i = s; i < e && rem > 0; i++) {
                if (!getPlayerSlot(i)) {
                    const put = Math.min(maxStack, rem);
                    setPlayerSlot(i, buildItemWithMeta(key, put, durability, enchantments, extraMeta));
                    rem -= put;
                }
            }
        }
        return rem;
    }

    function insertIntoSlotArray(slots, key, count, durability = null, enchantments = null, extraMeta = null) {
        const maxStack = getMaxStackForKey(key);
        const probe = buildItemWithMeta(key, 1, durability, enchantments, extraMeta);
        let rem = count | 0;
        if (!hasEnchantments(probe)) {
            for (let i = 0; i < slots.length && rem > 0; i++) {
                const dst = slots[i];
                if (dst && dst.count < maxStack && isItemStackableWith(dst, probe)) {
                    const put = Math.min(maxStack - dst.count, rem);
                    dst.count += put;
                    rem -= put;
                }
            }
        }
        for (let i = 0; i < slots.length && rem > 0; i++) {
            if (!slots[i]) {
                const put = Math.min(maxStack, rem);
                slots[i] = buildItemWithMeta(key, put, durability, enchantments, extraMeta);
                rem -= put;
            }
        }
        return rem;
    }

    function insertIntoSingleSlot(getFn, setFn, key, count, durability = null, enchantments = null, extraMeta = null) {
        const maxStack = getMaxStackForKey(key);
        const probe = buildItemWithMeta(key, 1, durability, enchantments, extraMeta);
        let rem = count | 0;
        const cur = getFn();
        if (!cur) {
            const put = Math.min(maxStack, rem);
            setFn(buildItemWithMeta(key, put, durability, enchantments, extraMeta));
            rem -= put;
        } else if (cur.count < maxStack && isItemStackableWith(cur, probe)) {
            const put = Math.min(maxStack - cur.count, rem);
            setFn(cloneItemWithDurability(cur, cur.count + put));
            rem -= put;
        }
        return rem;
    }

    async function renderSlotIcon(slotEl, blockKey, count, forceHideSingle = true, durability = null, enchantments = null, customName = "") {
        const maxStack = getMaxStackForKey(blockKey);
        const maxDur = getMaxDurabilityForKey(blockKey);
        const hasDurBar = maxDur > 0 && Number.isInteger(durability) && durability < maxDur;
        const showCount = count > 1 || (!forceHideSingle && maxStack > 1 && count === 1);
        const enchSig = serializeEnchantmentsSig(enchantments);
        const enchanted = !!(blockKey && count > 0 && (enchSig.length > 0 || blockKey === "ENCHANTED_BOOK"));
        const cName = (typeof customName === "string") ? customName : "";
        slotEl.classList.toggle("is-enchanted", enchanted);

        const sig = (blockKey && count > 0)
            ? `${blockKey}:${count}:${showCount ? 1 : 0}:${hasDurBar ? durability : -1}:${enchSig}:${cName}`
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

        const baseName = cName || (cfg ? cfg.name : blockKey);
        let titleText = maxDur > 0
            ? `${baseName} (${Number.isInteger(durability) ? durability : maxDur}/${maxDur})`
            : `${baseName} ×${count}`;
        if (enchanted) {
            titleText += `\n${formatEnchantmentsTooltip(enchantments)}`;
        }
        slotEl.title = titleText;
        slotEl.innerHTML = "";
        if (canvas) {
            slotEl.appendChild(canvas);
            syncSlotGlintOverlay(slotEl, enchanted, canvas);
        }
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
            cursorEl.classList.remove("is-enchanted");
            return;
        }
        cursorEl.style.display = "flex";
        cursorEl.style.left = `${lastMouseX}px`;
        cursorEl.style.top = `${lastMouseY}px`;
        renderSlotIcon(cursorEl, cursorItem.key, cursorItem.count, true, cursorItem.durability ?? null, cursorItem.enchantments ?? null, cursorItem.customName || "");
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
            if (typeof options.canTake === "function" && !options.canTake(cur)) return;
            const maxStack = getMaxStackForKey(cur.key);
            if (!cursorItem) {
                cursorItem = cloneItemWithDurability(cur, cur.count);
                setFn(null);
                afterInteraction();
            } else if (cursorItem.count + cur.count <= maxStack && isItemStackableWith(cursorItem, cur)) {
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
                } else if (cur.count < maxStack && isItemStackableWith(cur, cursorItem)) {
                    const put = Math.min(maxStack - cur.count, cursorItem.count);
                    setFn(cloneItemWithDurability(cur, cur.count + put));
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
                } else if (cur.count < maxStack && isItemStackableWith(cur, cursorItem)) {
                    setFn(cloneItemWithDurability(cur, cur.count + 1));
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

    /**
     * 統合版 (Bedrock Pocket UI) 風ワンタップ / 2タップ入替ハンドラ
     */
    function handlePocketSlotTap(slotEl, getFn, setFn, options = null) {
        const cur = getFn();

        // 1. 即移動 / 1個 / 半分モード: ワンタップで反対側へ転送
        if (touchMode === "quick" || touchMode === "one" || touchMode === "half") {
            clearTouchSelection();
            if (!cur || !options || typeof options.onQuickTransfer !== "function") return;
            const moveCount = (touchMode === "one")
                ? 1
                : (touchMode === "half" ? Math.ceil(cur.count / 2) : cur.count);
            options.onQuickTransfer(cur, Math.max(1, Math.min(cur.count, moveCount)));
            afterInteraction();
            return;
        }

        // 2. 入替モード: 1回目タップで選択(緑枠) -> 2回目タップで移動・合体・入れ替え
        if (touchMode === "swap") {
            if (!selectedSlot) {
                if (!cur) return;
                selectedSlot = { el: slotEl, getFn, setFn, options };
                slotEl.classList.add("touch-selected");
                return;
            }

            if (selectedSlot.el === slotEl) {
                clearTouchSelection();
                return;
            }

            const src = selectedSlot.getFn();
            if (!src) {
                clearTouchSelection();
                return;
            }

            // 移動先が完成品専用スロットの場合は投入不可
            if (options && options.outputOnly) {
                clearTouchSelection();
                if (cur) {
                    selectedSlot = { el: slotEl, getFn, setFn, options };
                    slotEl.classList.add("touch-selected");
                }
                return;
            }

            const canPlaceDst = !options || typeof options.canPlace !== "function" || options.canPlace(src.key);
            if (!canPlaceDst) {
                clearTouchSelection();
                return;
            }

            const maxStack = getMaxStackForKey(src.key);
            const srcIsOutput = !!(selectedSlot.options && selectedSlot.options.outputOnly);

            if (!cur) {
                setFn(cloneItemWithDurability(src, src.count));
                selectedSlot.setFn(null);
            } else if (cur.count < maxStack && isItemStackableWith(cur, src)) {
                const put = Math.min(maxStack - cur.count, src.count);
                setFn(cloneItemWithDurability(cur, cur.count + put));
                const left = src.count - put;
                selectedSlot.setFn(left > 0 ? cloneItemWithDurability(src, left) : null);
            } else if (!srcIsOutput) {
                const canPlaceSrc = !selectedSlot.options || typeof selectedSlot.options.canPlace !== "function" || selectedSlot.options.canPlace(cur.key);
                if (canPlaceSrc) {
                    const dstCopy = cloneItemWithDurability(cur, cur.count);
                    setFn(cloneItemWithDurability(src, src.count));
                    selectedSlot.setFn(dstCopy);
                }
            }

            clearTouchSelection();
            afterInteraction();
        }
    }

    function collectMatchingToCursor() {
        if (!cursorItem || !cursorItem.key || (!activeBE && !enchantState)) return false;
        const maxStack = getMaxStackForKey(cursorItem.key);
        if (maxStack <= 1 || cursorItem.count >= maxStack) return false;

        const targets = [];

        if (activeBE && activeBE.type === "minecraft:furnace") {
            const d = activeBE.data;
            if (d.input && d.input.count > 0 && isItemStackableWith(d.input, cursorItem)) {
                targets.push({ get: () => d.input, set: (v) => { d.input = v; }, count: d.input.count });
            }
            if (d.fuel && d.fuel.count > 0 && isItemStackableWith(d.fuel, cursorItem)) {
                targets.push({ get: () => d.fuel, set: (v) => { d.fuel = v; }, count: d.fuel.count });
            }
        } else if (activeBE && Array.isArray(activeBE.data?.slots)) {
            const arrA = activeBE.data.slots;
            for (let i = 0; i < arrA.length; i++) {
                const it = arrA[i];
                if (it && it.count > 0 && isItemStackableWith(it, cursorItem)) {
                    const idx = i;
                    targets.push({ get: () => arrA[idx], set: (v) => { arrA[idx] = v; }, count: it.count });
                }
            }
            if (activePartnerBE && Array.isArray(activePartnerBE.data?.slots)) {
                const arrB = activePartnerBE.data.slots;
                for (let i = 0; i < arrB.length; i++) {
                    const it = arrB[i];
                    if (it && it.count > 0 && isItemStackableWith(it, cursorItem)) {
                        const idx = i;
                        targets.push({ get: () => arrB[idx], set: (v) => { arrB[idx] = v; }, count: it.count });
                    }
                }
            }
        }

        for (let i = 0; i < 36; i++) {
            const it = getPlayerSlot(i);
            if (it && it.count > 0 && isItemStackableWith(it, cursorItem)) {
                const idx = i;
                targets.push({ get: () => getPlayerSlot(idx), set: (v) => setPlayerSlot(idx, v), count: it.count });
            }
        }

        targets.sort((a, b) => a.count - b.count);
        let collected = false;
        for (let i = 0; i < targets.length && cursorItem.count < maxStack; i++) {
            const cur = targets[i].get();
            if (!cur || cur.count <= 0 || !isItemStackableWith(cur, cursorItem)) continue;
            const take = Math.min(maxStack - cursorItem.count, cur.count);
            if (take <= 0) continue;
            cursorItem.count += take;
            const left = cur.count - take;
            targets[i].set(left > 0 ? cloneItemWithDurability(cur, left) : null);
            collected = true;
        }
        if (collected) afterInteraction();
        return collected;
    }

    function canAcceptDragItem(slotMeta, srcItem) {
        const itemKey = typeof srcItem === "string" ? srcItem : srcItem?.key;
        if (!slotMeta || !itemKey) return false;
        if (slotMeta.options && slotMeta.options.outputOnly) return false;
        if (slotMeta.options && typeof slotMeta.options.canPlace === "function" && !slotMeta.options.canPlace(itemKey)) {
            return false;
        }
        const cur = slotMeta.getFn();
        if (!cur) return true;
        const maxStack = getMaxStackForKey(itemKey);
        return cur.count < maxStack && (typeof srcItem === "object" ? isItemStackableWith(cur, srcItem) : cur.key === itemKey);
    }

    function applyDragDistribution() {
        if (!dragState.active || !dragState.originItem) return;
        const origin = dragState.originItem;
        const maxStack = getMaxStackForKey(origin.key);
        const slotCount = dragState.slots.length;
        const perSlot = (slotCount === 0)
            ? 0
            : (dragState.mode === "one"
                ? 1
                : Math.max(1, Math.floor(dragState.distributableCount / slotCount)));

        let rem = dragState.distributableCount;
        for (let i = 0; i < slotCount; i++) {
            const s = dragState.slots[i];
            const baseCount = s.baseItem ? s.baseItem.count : 0;
            const canAdd = Math.max(0, maxStack - baseCount);
            const put = Math.min(perSlot, canAdd, rem);
            const nextCount = baseCount + put;
            s.meta.setFn(nextCount > 0 ? cloneItemWithDurability(origin, nextCount) : null);
            rem -= put;
        }

        if (dragState.isTouch && dragState.sourceSlot) {
            const srcLeft = dragState.keepInSource + rem;
            dragState.sourceSlot.setFn(srcLeft > 0 ? cloneItemWithDurability(origin, srcLeft) : null);
        } else {
            cursorItem = rem > 0 ? cloneItemWithDurability(origin, rem) : null;
        }
        afterInteraction();
    }

    function addSlotToDrag(slotMeta) {
        if (!dragState.active || !dragState.originItem || !slotMeta) return false;
        if (dragState.slotSet.has(slotMeta.el)) return false;
        if (dragState.sourceSlot && slotMeta.el === dragState.sourceSlot.el) return false;
        if (dragState.slots.length >= dragState.distributableCount) return false;
        if (!canAcceptDragItem(slotMeta, dragState.originItem)) return false;

        const cur = slotMeta.getFn();
        const baseItem = cur ? cloneItemWithDurability(cur, cur.count) : null;
        dragState.slotSet.add(slotMeta.el);
        dragState.slots.push({ meta: slotMeta, baseItem });
        slotMeta.el.classList.add("drag-distribute-slot");
        applyDragDistribution();
        return true;
    }

    function startMouseDragDistribution(slotMeta, isRightClick) {
        if (!cursorItem || !cursorItem.key || cursorItem.count <= 0) return false;
        if (!canAcceptDragItem(slotMeta, cursorItem)) return false;

        dragState.active = true;
        dragState.isTouch = false;
        dragState.mode = isRightClick ? "one" : "even";
        dragState.sourceSlot = null;
        dragState.originItem = cloneItemWithDurability(cursorItem, cursorItem.count);
        dragState.distributableCount = cursorItem.count;
        dragState.keepInSource = 0;
        dragState.slots.length = 0;
        dragState.slotSet.clear();

        addSlotToDrag(slotMeta);
        return true;
    }

    function startTouchDragDistribution(sourceMeta, firstDestMeta = null) {
        if (!sourceMeta) return false;
        const src = sourceMeta.getFn();
        if (!src || !src.key || src.count <= 0) return false;

        const mode = (touchMode === "one") ? "one" : "even";
        const distCount = (touchMode === "half") ? Math.ceil(src.count / 2) : src.count;

        dragState.active = true;
        dragState.isTouch = true;
        dragState.mode = mode;
        dragState.sourceSlot = sourceMeta;
        dragState.originItem = cloneItemWithDurability(src, src.count);
        dragState.distributableCount = distCount;
        dragState.keepInSource = src.count - distCount;
        dragState.slots.length = 0;
        dragState.slotSet.clear();

        if (firstDestMeta) {
            addSlotToDrag(firstDestMeta);
        }
        return true;
    }

    function finishDragDistribution() {
        if (!dragState.active) return;
        const wasTouch = dragState.isTouch;
        const srcMeta = dragState.sourceSlot;
        const draggedCount = dragState.slots.length;
        for (let i = 0; i < dragState.slots.length; i++) {
            dragState.slots[i].meta.el.classList.remove("drag-distribute-slot");
        }
        dragState.active = false;
        dragState.isTouch = false;
        dragState.sourceSlot = null;
        dragState.originItem = null;
        dragState.distributableCount = 0;
        dragState.keepInSource = 0;
        dragState.slots.length = 0;
        dragState.slotSet.clear();

        if (wasTouch) {
            const remain = srcMeta ? srcMeta.getFn() : null;
            const keepSelected = (draggedCount === 0) || (touchMode === "one" && remain && remain.count > 0);
            if (!keepSelected) clearTouchSelection();
        }
    }

    /**
     * PC マウス操作（左均等ドラッグ・右1個ずつドラッグ・ダブルクリック回収）と
     * スマホタッチ操作（選択後ドラッグ・220ms長押しドラッグ・スクロール両立）を統一バインド
     */
    function bindSlotEvents(slotEl, getFn, setFn, options = null) {
        const slotMeta = { el: slotEl, getFn, setFn, options };
        slotRegistry.set(slotEl, slotMeta);
        slotEl.addEventListener("contextmenu", (e) => e.preventDefault());

        let touchStartX = 0;
        let touchStartY = 0;
        let touchMoved = false;
        let holdTimer = null;
        let touchDragStarted = false;

        const clearHoldTimer = () => {
            if (holdTimer !== null) {
                clearTimeout(holdTimer);
                holdTimer = null;
            }
        };

        slotEl.addEventListener("touchstart", (e) => {
            if (e.touches.length !== 1) return;
            touchStartX = e.touches[0].clientX;
            touchStartY = e.touches[0].clientY;
            touchMoved = false;
            touchDragStarted = false;
            clearHoldTimer();

            if (!selectedSlot) {
                const cur = getFn();
                if (cur && cur.key && cur.count > 0) {
                    holdTimer = setTimeout(() => {
                        holdTimer = null;
                        if (touchMoved || dragState.active) return;
                        if (touchMode === "normal" || touchMode === "quick") touchMode = "one";
                        selectedSlot = slotMeta;
                        slotEl.classList.add("touch-selected");
                        touchDragStarted = startTouchDragDistribution(slotMeta, null);
                    }, 220);
                }
            }
        }, { passive: true });

        slotEl.addEventListener("touchmove", (e) => {
            if (e.touches.length !== 1) return;
            const t = e.touches[0];
            const dx = t.clientX - touchStartX;
            const dy = t.clientY - touchStartY;
            const distSq = dx * dx + dy * dy;

            if (!touchDragStarted && selectedSlot && selectedSlot.el !== slotEl && distSq > 64) {
                const srcMeta = slotRegistry.get(selectedSlot.el);
                if (srcMeta && canAcceptDragItem(slotMeta, srcMeta.getFn())) {
                    clearHoldTimer();
                    touchMoved = true;
                    if (touchMode === "normal" || touchMode === "quick") touchMode = "one";
                    touchDragStarted = startTouchDragDistribution(srcMeta, slotMeta);
                }
            }

            if (touchDragStarted && dragState.active && dragState.isTouch) {
                e.preventDefault();
                e.stopPropagation();
                const hitEl = document.elementFromPoint(t.clientX, t.clientY)?.closest(".mc-slot");
                if (hitEl) {
                    const hitMeta = slotRegistry.get(hitEl);
                    if (hitMeta) addSlotToDrag(hitMeta);
                }
                return;
            }

            if (!touchMoved && distSq > 144) {
                touchMoved = true;
                clearHoldTimer();
            }
        }, { passive: false });

        const onTouchFinish = (e, isCancel) => {
            clearHoldTimer();
            if (touchDragStarted || (dragState.active && dragState.isTouch)) {
                e.preventDefault();
                e.stopPropagation();
                lastTouchTapTime = performance.now();
                touchDragStarted = false;
                finishDragDistribution();
                return;
            }
            if (isCancel || touchMoved) return;
            e.preventDefault();
            e.stopPropagation();
            lastTouchTapTime = performance.now();
            if (touchMode === "normal") touchMode = "quick";
            handlePocketSlotTap(slotEl, getFn, setFn, options);
        };

        slotEl.addEventListener("touchend", (e) => onTouchFinish(e, false), { passive: false });
        slotEl.addEventListener("touchcancel", (e) => onTouchFinish(e, true), { passive: false });

        slotEl.addEventListener("mousedown", (e) => {
            // タッチ直後のブラウザ疑似 mousedown を完全抑止
            if ((performance.now() - lastTouchTapTime) < 500) {
                e.preventDefault();
                return;
            }
            if (e.button === 0 && !e.shiftKey && !cursorItem && touchMode !== "normal") {
                e.preventDefault();
                e.stopPropagation();
                handlePocketSlotTap(slotEl, getFn, setFn, options);
                return;
            }
            const isRight = (e.button === 2);
            const isShift = !!e.shiftKey;
            const now = performance.now();

            if (
                !isRight &&
                !isShift &&
                cursorItem &&
                lastLeftClickEl === slotEl &&
                (now - lastLeftClickTime) < 320 &&
                cursorItem.count < getMaxStackForKey(cursorItem.key)
            ) {
                e.preventDefault();
                e.stopPropagation();
                lastLeftClickTime = 0;
                lastLeftClickEl = null;
                if (collectMatchingToCursor()) return;
            }

            if (!isShift && cursorItem && (e.button === 0 || e.button === 2)) {
                if (startMouseDragDistribution(slotMeta, isRight)) {
                    e.preventDefault();
                    e.stopPropagation();
                    lastLeftClickTime = 0;
                    lastLeftClickEl = null;
                    return;
                }
            }

            const hadCursorBefore = !!cursorItem;
            handleSlotMouseDown(e, getFn, setFn, options);
            if (!isRight && !isShift && !hadCursorBefore && cursorItem) {
                lastLeftClickTime = now;
                lastLeftClickEl = slotEl;
            } else {
                lastLeftClickTime = 0;
                lastLeftClickEl = null;
            }
        });
    }

    function buildPlayerInventorySection(onTransferFromPlayerSlot) {
        const mainGrid = panel.querySelector("#mc-player-main-grid");
        const hotbarGrid = panel.querySelector("#mc-player-hotbar-grid");
        playerSlotEls = new Array(36);

        const makePlayerSlot = (idx) => {
            const slotEl = document.createElement("div");
            slotEl.className = "mc-slot";
            bindSlotEvents(
                slotEl,
                () => getPlayerSlot(idx),
                (next) => setPlayerSlot(idx, next),
                {
                    onShiftClick: (cur) => onTransferFromPlayerSlot(idx, cur, cur.count),
                    onQuickTransfer: (cur, moveCount) => onTransferFromPlayerSlot(idx, cur, moveCount)
                }
            );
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
            s += it ? `${it.key}:${it.count}:${it.durability ?? -1}:${serializeEnchantmentsSig(it.enchantments)}:${it.customName || ""},` : ",";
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
            if (it) renderSlotIcon(playerSlotEls[i], it.key, it.count, true, it.durability ?? null, it.enchantments ?? null, it.customName || "");
            else renderSlotIcon(playerSlotEls[i], "", 0, true, null, null, "");
        }
    }

    function syncChestDOM(be, partnerBE = null) {
        if (!chestRefs) return;
        const slotsA = be.data.slots;
        const slotsB = partnerBE ? partnerBE.data.slots : null;
        const total = slotsB ? 54 : 27;

        for (let i = 0; i < total; i++) {
            const item = (i < 27) ? slotsA[i] : slotsB[i - 27];
            if (item && item.key && item.count > 0) {
                renderSlotIcon(chestRefs.slotEls[i], item.key, item.count, true, item.durability ?? null, item.enchantments ?? null, item.customName || "");
            } else {
                renderSlotIcon(chestRefs.slotEls[i], "", 0, true, null, null, "");
            }
        }
        syncPlayerSlotsDOM();
    }

    function insertIntoChestSlots(slotsA, slotsB, key, count, durability = null, enchantments = null, extraMeta = null) {
        const maxStack = getMaxStackForKey(key);
        const probe = buildItemWithMeta(key, 1, durability, enchantments, extraMeta);
        let rem = count | 0;
        const lists = slotsB ? [slotsA, slotsB] : [slotsA];

        // Pass 1: スタック可能かつメタ一致の既存スタックへ優先合体
        if (!hasEnchantments(probe)) {
            for (let l = 0; l < lists.length && rem > 0; l++) {
                const arr = lists[l];
                for (let i = 0; i < arr.length && rem > 0; i++) {
                    const dst = arr[i];
                    if (dst && dst.count < maxStack && isItemStackableWith(dst, probe)) {
                        const put = Math.min(maxStack - dst.count, rem);
                        dst.count += put;
                        rem -= put;
                    }
                }
            }
        }
        // Pass 2: 空きスロットへ配置
        for (let l = 0; l < lists.length && rem > 0; l++) {
            const arr = lists[l];
            for (let i = 0; i < arr.length && rem > 0; i++) {
                if (!arr[i]) {
                    const put = Math.min(maxStack, rem);
                    arr[i] = buildItemWithMeta(key, put, durability, enchantments, extraMeta);
                    rem -= put;
                }
            }
        }
        return rem;
    }

    function buildChestUI(be, partnerBE = null) {
        clearTouchSelection();
        furnaceRefs = null;
        gridRefs = null;
        lastPlayerInvHash = "";
        const isLarge = !!partnerBE;
        const isChestCart = (be.type === "minecraft:chest_minecart");
        const chestTitle = isChestCart ? "チェスト付きトロッコ" : (isLarge ? "大きなチェスト" : "チェスト");
        panel.innerHTML = `
            <div class="mc-ui-header">
                <span>${chestTitle}</span>
                <div class="mc-ui-header-right">
                    ${buildTouchModeBarHTML()}
                    <button class="mc-ui-close" id="mc-ui-close-btn">✕</button>
                </div>
            </div>
            <div class="mc-container-body">
                <div class="mc-pane">
                    <div class="mc-slot-label">${chestTitle}（${isLarge ? 54 : 27}）</div>
                    <div class="mc-slot-grid" id="mc-chest-grid"></div>
                </div>
                <div class="mc-pane">
                    <div class="mc-slot-label">持ち物</div>
                    <div class="mc-slot-grid" id="mc-player-main-grid"></div>
                    <div class="mc-slot-grid" id="mc-player-hotbar-grid"></div>
                </div>
            </div>
            <div class="mc-ui-hint">左クリック: 全移動 / 右クリック: 半分・1個 / Shift+左: 一括移動</div>
        `;
        panel.querySelector("#mc-ui-close-btn").onclick = close;
        bindTouchModeButtons();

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
            const transferToPlayer = (cur, moveCount) => {
                const rem = insertIntoPlayerInventory(cur.key, moveCount, true, cur.durability ?? null, cur.enchantments ?? null, cur);
                const left = (cur.count - moveCount) + rem;
                targetArr[localIdx] = left > 0 ? cloneItemWithDurability(cur, left) : null;
            };
            bindSlotEvents(
                slotEl,
                () => targetArr[localIdx],
                (next) => { targetArr[localIdx] = next; },
                {
                    onShiftClick: (cur) => transferToPlayer(cur, cur.count),
                    onQuickTransfer: transferToPlayer
                }
            );
            chestGrid.appendChild(slotEl);
            slotEls[i] = slotEl;
        }

        buildPlayerInventorySection((idx, cur, moveCount) => {
            const rem = insertIntoChestSlots(slotsA, slotsB, cur.key, moveCount, cur.durability ?? null, cur.enchantments ?? null, cur);
            const left = (cur.count - moveCount) + rem;
            setPlayerSlot(idx, left > 0 ? cloneItemWithDurability(cur, left) : null);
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

    function syncGridContainerDOM(be) {
        if (!gridRefs || !be || !be.data || !Array.isArray(be.data.slots)) return;
        const slots = be.data.slots;
        for (let i = 0; i < gridRefs.slotEls.length; i++) {
            const item = slots[i];
            if (item && item.key && item.count > 0) {
                renderSlotIcon(gridRefs.slotEls[i], item.key, item.count, true, item.durability ?? null, item.enchantments ?? null, item.customName || "");
            } else {
                renderSlotIcon(gridRefs.slotEls[i], "", 0, true, null, null, "");
            }
        }
        syncPlayerSlotsDOM();
    }

    function buildGridContainerUI(be, title, cols) {
        clearTouchSelection();
        chestRefs = null;
        furnaceRefs = null;
        lastPlayerInvHash = "";

        const slots = be.data.slots;
        const total = slots.length;
        const gridClass = (cols === 3) ? "mc-slot-grid-3" : "mc-slot-grid-5";

        panel.innerHTML = `
            <div class="mc-ui-header">
                <span>${title}</span>
                <div class="mc-ui-header-right">
                    ${buildTouchModeBarHTML()}
                    <button class="mc-ui-close" id="mc-ui-close-btn">✕</button>
                </div>
            </div>
            <div class="mc-container-body mc-body-furnace">
                <div class="mc-pane">
                    <div class="mc-slot-label">${title}（${total}）</div>
                    <div class="${gridClass}" id="mc-grid-container"></div>
                </div>
                <div class="mc-pane">
                    <div class="mc-slot-label">持ち物</div>
                    <div class="mc-slot-grid" id="mc-player-main-grid"></div>
                    <div class="mc-slot-grid" id="mc-player-hotbar-grid"></div>
                </div>
            </div>
            <div class="mc-ui-hint">左クリック: 全移動 / 右クリック: 半分・1個 / Shift+左: 一括移動</div>
        `;
        panel.querySelector("#mc-ui-close-btn").onclick = close;
        bindTouchModeButtons();

        const containerGrid = panel.querySelector("#mc-grid-container");
        const slotEls = new Array(total);

        for (let i = 0; i < total; i++) {
            const slotIdx = i;
            const slotEl = document.createElement("div");
            slotEl.className = "mc-slot fixed-slot";
            const transferToPlayer = (cur, moveCount) => {
                const rem = insertIntoPlayerInventory(cur.key, moveCount, true, cur.durability ?? null, cur.enchantments ?? null, cur);
                const left = (cur.count - moveCount) + rem;
                slots[slotIdx] = left > 0 ? cloneItemWithDurability(cur, left) : null;
            };
            bindSlotEvents(
                slotEl,
                () => slots[slotIdx],
                (next) => { slots[slotIdx] = next; },
                {
                    onShiftClick: (cur) => transferToPlayer(cur, cur.count),
                    onQuickTransfer: transferToPlayer
                }
            );
            containerGrid.appendChild(slotEl);
            slotEls[i] = slotEl;
        }

        buildPlayerInventorySection((idx, cur, moveCount) => {
            const rem = insertIntoSlotArray(slots, cur.key, moveCount, cur.durability ?? null, cur.enchantments ?? null, cur);
            const left = (cur.count - moveCount) + rem;
            setPlayerSlot(idx, left > 0 ? cloneItemWithDurability(cur, left) : null);
        });

        gridRefs = { slotEls };
        syncGridContainerDOM(be);
    }

    function buildFurnaceUI(be) {
        clearTouchSelection();
        chestRefs = null;
        gridRefs = null;
        lastPlayerInvHash = "";
        const d = be.data;

        panel.innerHTML = `
            <div class="mc-ui-header">
                <span>かまど</span>
                <div class="mc-ui-header-right">
                    ${buildTouchModeBarHTML()}
                    <button class="mc-ui-close" id="mc-ui-close-btn">✕</button>
                </div>
            </div>
            <div class="mc-container-body mc-body-furnace">
                <div class="mc-pane">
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
                </div>
                <div class="mc-pane">
                    <div class="mc-slot-label">持ち物</div>
                    <div class="mc-slot-grid" id="mc-player-main-grid"></div>
                    <div class="mc-slot-grid" id="mc-player-hotbar-grid"></div>
                </div>
            </div>
            <div class="mc-ui-hint">精錬: 丸石→石 / 砂→ガラス / 鉄・金鉱石→インゴット / 原木→木炭 / 生肉→焼き肉</div>
        `;
        panel.querySelector("#mc-ui-close-btn").onclick = close;
        bindTouchModeButtons();

        const inSlot = panel.querySelector("#mc-furnace-input");
        const fuelSlot = panel.querySelector("#mc-furnace-fuel");
        const outSlot = panel.querySelector("#mc-furnace-output");

        const transferInputToPlayer = (cur, moveCount) => {
            const rem = insertIntoPlayerInventory(cur.key, moveCount, true, cur.durability ?? null);
            const left = (cur.count - moveCount) + rem;
            d.input = left > 0 ? cloneItemWithDurability(cur, left) : null;
        };
        bindSlotEvents(inSlot, () => d.input, (next) => { d.input = next; }, {
            onShiftClick: (cur) => transferInputToPlayer(cur, cur.count),
            onQuickTransfer: transferInputToPlayer
        });

        const transferFuelToPlayer = (cur, moveCount) => {
            const rem = insertIntoPlayerInventory(cur.key, moveCount, true, cur.durability ?? null);
            const left = (cur.count - moveCount) + rem;
            d.fuel = left > 0 ? cloneItemWithDurability(cur, left) : null;
        };
        bindSlotEvents(fuelSlot, () => d.fuel, (next) => { d.fuel = next; }, {
            canPlace: (key) => isFuelKey(key),
            onShiftClick: (cur) => transferFuelToPlayer(cur, cur.count),
            onQuickTransfer: transferFuelToPlayer
        });

        const transferOutputToPlayer = (cur, moveCount) => {
            const rem = insertIntoPlayerInventory(cur.key, moveCount, true, cur.durability ?? null);
            const left = (cur.count - moveCount) + rem;
            d.output = left > 0 ? cloneItemWithDurability(cur, left) : null;
            if (left < cur.count && typeof onTakeFurnaceOutput === "function") {
                onTakeFurnaceOutput(be);
            }
        };
        bindSlotEvents(outSlot, () => d.output, (next) => {
            const prevCount = d.output ? d.output.count : 0;
            d.output = next;
            const nextCount = next ? next.count : 0;
            if (nextCount < prevCount && typeof onTakeFurnaceOutput === "function") {
                onTakeFurnaceOutput(be);
            }
        }, {
            outputOnly: true,
            onShiftClick: (cur) => transferOutputToPlayer(cur, cur.count),
            onQuickTransfer: transferOutputToPlayer
        });

        // Java Edition AbstractFurnaceMenu#quickMoveStack 準拠の自動振り分け（全量 / 1個 / 半分対応）
        buildPlayerInventorySection((idx, cur, moveCount) => {
            let rem = moveCount;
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
            const left = (cur.count - moveCount) + rem;
            setPlayerSlot(idx, left > 0 ? cloneItemWithDurability(cur, left) : null);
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

    function isLapisKey(key) {
        return key === "BLUE_DYE" || key === "LAPIS_LAZULI";
    }

    function refreshEnchantOffers() {
        if (!enchantState) return;
        const bookshelfId = keyToId("BOOKSHELF");
        const skyId = keyToId("SKY");
        enchantState.bookshelfCount = (typeof getWorldBlockId === "function" && bookshelfId > 0)
            ? countBookshelvesAround(enchantState.x, enchantState.y, enchantState.z, getWorldBlockId, bookshelfId, skyId)
            : 0;

        const target = enchantState.targetItem;
        if (!target || !target.key || target.count <= 0) {
            enchantState.offers = [null, null, null];
            return;
        }
        const cfg = getBlockConfiguration(keyToId(target.key));
        const seed = (playerData && playerData.data && Number.isInteger(playerData.data.enchantSeed))
            ? playerData.data.enchantSeed
            : 1;
        enchantState.offers = generateEnchantOffers(cfg, enchantState.bookshelfCount, seed, target.enchantments || null);
    }

    function syncEnchantUI() {
        if (!enchantState || !enchantRefs) return;
        const tItem = enchantState.targetItem;
        const lItem = enchantState.lapisItem;

        if (tItem && tItem.count > 0) {
            renderSlotIcon(enchantRefs.targetSlot, tItem.key, tItem.count, true, tItem.durability ?? null, tItem.enchantments ?? null, tItem.customName || "");
        } else {
            renderSlotIcon(enchantRefs.targetSlot, "", 0, true, null, null, "");
        }
        if (lItem && lItem.count > 0) {
            renderSlotIcon(enchantRefs.lapisSlot, lItem.key, lItem.count, true, lItem.durability ?? null, null);
        } else {
            renderSlotIcon(enchantRefs.lapisSlot, "", 0, true, null, null);
        }

        const isCreative = !!(playerData && playerData.data && playerData.data.gameMode === GAME_MODES.CREATIVE);
        const curXpLv = (playerData && playerData.data) ? Math.max(0, playerData.data.xpLevel | 0) : 0;
        const lapisCount = (lItem && isLapisKey(lItem.key)) ? (lItem.count | 0) : 0;
        enchantRefs.metaLabel.textContent = `本棚: ${enchantState.bookshelfCount}/15\n所持Lv: ${isCreative ? "∞" : curXpLv}`;

        for (let i = 0; i < 3; i++) {
            const btn = enchantRefs.offerBtns[i];
            const offer = enchantState.offers[i];
            if (!offer) {
                btn.disabled = true;
                btn.innerHTML = `<span class="mc-enchant-clue">---</span><span class="mc-enchant-cost"></span>`;
                btn.title = "";
                continue;
            }
            const enoughLv = isCreative || curXpLv >= offer.requiredLevel;
            const enoughLapis = isCreative || lapisCount >= offer.lapisCost;
            btn.disabled = !(enoughLv && enoughLapis);

            const clueText = `${formatEnchantmentLabel(offer.clue)} ...?`;
            const costText = `Lv.${offer.requiredLevel}`;
            btn.innerHTML = `<span class="mc-enchant-clue">${clueText}</span><span class="mc-enchant-cost">${costText}</span>`;
            btn.title = isCreative
                ? `クリックで付与（クリエイティブ無料）: ${clueText}`
                : `必要Lv: ${offer.requiredLevel} / 消費: ${offer.levelCost}Lv + ラピス×${offer.lapisCost}`;
        }
        syncPlayerSlotsDOM();
    }

    function applyEnchantOffer(slotIdx) {
        if (!enchantState) return;
        const offer = enchantState.offers[slotIdx];
        const target = enchantState.targetItem;
        if (!offer || !target || !target.key || target.count <= 0) return;
        if (hasEnchantments(target)) return;

        const isCreative = !!(playerData && playerData.data && playerData.data.gameMode === GAME_MODES.CREATIVE);
        if (!isCreative) {
            const curLv = (playerData && playerData.data) ? (playerData.data.xpLevel | 0) : 0;
            const lItem = enchantState.lapisItem;
            if (curLv < offer.requiredLevel || !lItem || !isLapisKey(lItem.key) || lItem.count < offer.lapisCost) {
                return;
            }
            if (playerData && typeof playerData.spendExperienceLevels === "function") {
                if (!playerData.spendExperienceLevels(offer.levelCost)) return;
            }
            lItem.count -= offer.lapisCost;
            if (lItem.count <= 0) enchantState.lapisItem = null;
        }

        const rolledEnch = cloneEnchantments(offer.enchantments);
        const isBookConvert = (target.key === "BOOK" && keyToId("ENCHANTED_BOOK") > 0);
        let appliedItem = null;

        if (isBookConvert) {
            if (target.count > 1) {
                target.count -= 1;
                const bookItem = { key: "ENCHANTED_BOOK", count: 1, enchantments: rolledEnch };
                const rem = insertIntoPlayerInventory("ENCHANTED_BOOK", 1, true, null, rolledEnch, bookItem);
                if (rem > 0 && typeof onDropOverflow === "function") {
                    onDropOverflow(keyToId("ENCHANTED_BOOK"), 1, bookItem);
                }
                appliedItem = bookItem;
            } else {
                target.key = "ENCHANTED_BOOK";
                target.count = 1;
                target.enchantments = rolledEnch;
                appliedItem = cloneItemWithDurability(target, 1);
            }
        } else {
            target.enchantments = rolledEnch;
            appliedItem = cloneItemWithDurability(target, target.count);
        }

        if (playerData && typeof playerData.rerollEnchantSeed === "function") {
            playerData.rerollEnchantSeed();
        }
        if (typeof onEnchantApplied === "function") {
            onEnchantApplied({
                x: enchantState.x,
                y: enchantState.y,
                z: enchantState.z,
                item: appliedItem,
                offer
            });
        }
        refreshEnchantOffers();
        syncEnchantUI();
        renderCursor();
        if (typeof onSyncInventoryUI === "function") onSyncInventoryUI();
    }

    function buildEnchantingUI() {
        clearTouchSelection();
        chestRefs = null;
        furnaceRefs = null;
        gridRefs = null;
        lastPlayerInvHash = "";

        panel.innerHTML = `
            <div class="mc-ui-header">
                <span>エンチャントテーブル</span>
                <div class="mc-ui-header-right">
                    ${buildTouchModeBarHTML()}
                    <button class="mc-ui-close" id="mc-ui-close-btn">✕</button>
                </div>
            </div>
            <div class="mc-container-body mc-body-furnace">
                <div class="mc-pane">
                    <div class="mc-enchant-layout">
                        <div class="mc-enchant-left">
                            <div class="mc-slot-label">装備 / ラピス</div>
                            <div class="mc-enchant-slots">
                                <div class="mc-slot fixed-slot" id="mc-enchant-target"></div>
                                <div class="mc-slot fixed-slot" id="mc-enchant-lapis"></div>
                            </div>
                            <div class="mc-enchant-meta" id="mc-enchant-meta">本棚: 0/15</div>
                        </div>
                        <div class="mc-enchant-offers">
                            <button type="button" class="mc-enchant-offer-btn" id="mc-enchant-offer-0" disabled></button>
                            <button type="button" class="mc-enchant-offer-btn" id="mc-enchant-offer-1" disabled></button>
                            <button type="button" class="mc-enchant-offer-btn" id="mc-enchant-offer-2" disabled></button>
                        </div>
                    </div>
                </div>
                <div class="mc-pane">
                    <div class="mc-slot-label">持ち物</div>
                    <div class="mc-slot-grid" id="mc-player-main-grid"></div>
                    <div class="mc-slot-grid" id="mc-player-hotbar-grid"></div>
                </div>
            </div>
            <div class="mc-ui-hint">装備とラピスラズリを入れて3枠から選択（本棚最大15個でLv.30解放）</div>
        `;
        panel.querySelector("#mc-ui-close-btn").onclick = close;
        bindTouchModeButtons();

        const targetSlot = panel.querySelector("#mc-enchant-target");
        const lapisSlot = panel.querySelector("#mc-enchant-lapis");
        const metaLabel = panel.querySelector("#mc-enchant-meta");
        const offerBtns = [
            panel.querySelector("#mc-enchant-offer-0"),
            panel.querySelector("#mc-enchant-offer-1"),
            panel.querySelector("#mc-enchant-offer-2")
        ];
        for (let i = 0; i < 3; i++) {
            const idx = i;
            offerBtns[i].addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                applyEnchantOffer(idx);
            });
        }

        const transferTargetToPlayer = (cur, moveCount) => {
            const rem = insertIntoPlayerInventory(cur.key, moveCount, true, cur.durability ?? null, cur.enchantments ?? null, cur);
            const left = (cur.count - moveCount) + rem;
            enchantState.targetItem = left > 0 ? cloneItemWithDurability(cur, left) : null;
        };
        bindSlotEvents(targetSlot, () => enchantState?.targetItem || null, (next) => {
            if (enchantState) enchantState.targetItem = next;
        }, {
            canPlace: (key) => {
                const cfg = getBlockConfiguration(keyToId(key));
                return canEnchantItem(cfg, null);
            },
            onShiftClick: (cur) => transferTargetToPlayer(cur, cur.count),
            onQuickTransfer: transferTargetToPlayer
        });

        const transferLapisToPlayer = (cur, moveCount) => {
            const rem = insertIntoPlayerInventory(cur.key, moveCount, true, cur.durability ?? null, null);
            const left = (cur.count - moveCount) + rem;
            enchantState.lapisItem = left > 0 ? cloneItemWithDurability(cur, left) : null;
        };
        bindSlotEvents(lapisSlot, () => enchantState?.lapisItem || null, (next) => {
            if (enchantState) enchantState.lapisItem = next;
        }, {
            canPlace: (key) => isLapisKey(key),
            onShiftClick: (cur) => transferLapisToPlayer(cur, cur.count),
            onQuickTransfer: transferLapisToPlayer
        });

        buildPlayerInventorySection((idx, cur, moveCount) => {
            let rem = moveCount;
            if (isLapisKey(cur.key)) {
                rem = insertIntoSingleSlot(
                    () => enchantState.lapisItem,
                    (n) => { enchantState.lapisItem = n; },
                    cur.key,
                    rem,
                    cur.durability ?? null,
                    null
                );
            } else {
                const cfg = getBlockConfiguration(keyToId(cur.key));
                if (!enchantState.targetItem && canEnchantItem(cfg, cur.enchantments || null)) {
                    enchantState.targetItem = cloneItemWithDurability(cur, 1);
                    rem -= 1;
                } else {
                    const inHotbar = idx < 9;
                    const s = inHotbar ? 9 : 0;
                    const e = inHotbar ? 36 : 9;
                    const maxStack = getMaxStackForKey(cur.key);
                    if (!hasEnchantments(cur)) {
                        for (let i = s; i < e && rem > 0; i++) {
                            const dst = getPlayerSlot(i);
                            if (dst && dst.key === cur.key && dst.count < maxStack && !hasEnchantments(dst)) {
                                const put = Math.min(maxStack - dst.count, rem);
                                setPlayerSlot(i, { key: cur.key, count: dst.count + put });
                                rem -= put;
                            }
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
            }
            const left = (cur.count - moveCount) + rem;
            setPlayerSlot(idx, left > 0 ? cloneItemWithDurability(cur, left) : null);
        });

        enchantRefs = { targetSlot, lapisSlot, metaLabel, offerBtns };
        refreshEnchantOffers();
        syncEnchantUI();
    }

    function returnEnchantSlotsToInventory() {
        if (!enchantState) return;
        const itemsToReturn = [enchantState.targetItem, enchantState.lapisItem];
        enchantState.targetItem = null;
        enchantState.lapisItem = null;
        for (let i = 0; i < itemsToReturn.length; i++) {
            const it = itemsToReturn[i];
            if (!it || !it.key || it.count <= 0) continue;
            const rem = insertIntoPlayerInventory(it.key, it.count, true, it.durability ?? null, it.enchantments ?? null, it);
            if (rem > 0 && typeof onDropOverflow === "function") {
                const bid = keyToId(it.key);
                if (bid > 0) onDropOverflow(bid, rem, it);
            }
        }
    }

    function openEnchantingTable(tablePos) {
        if (!tablePos) return;
        if (isOpen) close();
        activeBE = null;
        activePartnerBE = null;
        anvilState = null;
        anvilRefs = null;
        enchantState = {
            x: tablePos.x | 0,
            y: tablePos.y | 0,
            z: tablePos.z | 0,
            targetItem: null,
            lapisItem: null,
            bookshelfCount: 0,
            offers: [null, null, null]
        };
        isOpen = true;
        backdrop.style.display = "flex";
        buildEnchantingUI();
        renderCursor();
        if (typeof onOpenChanged === "function") onOpenChanged(true, null, null);
    }

    function getAnvilItemCfgByKey(key) {
        const bid = keyToId(key);
        return bid > 0 ? getBlockConfiguration(bid) : null;
    }

    function canTakeAnvilOutput() {
        if (!anvilState || !anvilState.output) return false;
        const isCreative = !!(playerData && playerData.data && playerData.data.gameMode === GAME_MODES.CREATIVE);
        if (anvilState.output.tooExpensive && !isCreative) return false;
        const curLv = (playerData && playerData.data) ? Math.max(0, playerData.data.xpLevel | 0) : 0;
        return isCreative || curLv >= anvilState.output.levelCost;
    }

    function refreshAnvilOutput() {
        if (!anvilState) return;
        const left = anvilState.leftItem;
        const leftSig = left ? `${left.key}:${left.durability ?? -1}:${left.customName || ""}:${serializeEnchantmentsSig(left.enchantments)}` : "";
        if (leftSig !== anvilState.lastLeftSig) {
            anvilState.lastLeftSig = leftSig;
            if (left && left.key) {
                const cfg = getAnvilItemCfgByKey(left.key);
                anvilState.renameText = left.customName || (cfg ? cfg.name : left.key);
            } else {
                anvilState.renameText = "";
            }
            if (anvilRefs && anvilRefs.nameInput) {
                anvilRefs.nameInput.value = anvilState.renameText;
                anvilRefs.nameInput.disabled = !(left && left.key);
            }
        }

        const isCreative = !!(playerData && playerData.data && playerData.data.gameMode === GAME_MODES.CREATIVE);
        anvilState.output = computeAnvilResult(
            anvilState.leftItem,
            anvilState.rightItem,
            anvilState.renameText,
            getAnvilItemCfgByKey,
            isCreative
        );
    }

    function consumeAnvilInputsOnTake() {
        if (!anvilState || !anvilState.output) return false;
        if (!canTakeAnvilOutput()) return false;

        const outInfo = anvilState.output;
        const isCreative = !!(playerData && playerData.data && playerData.data.gameMode === GAME_MODES.CREATIVE);
        if (!isCreative && playerData && typeof playerData.spendExperienceLevels === "function") {
            if (!playerData.spendExperienceLevels(outInfo.levelCost)) return false;
        }

        anvilState.leftItem = null;
        if (anvilState.rightItem && outInfo.materialConsumeCount > 0) {
            anvilState.rightItem.count -= outInfo.materialConsumeCount;
            if (anvilState.rightItem.count <= 0) anvilState.rightItem = null;
        }
        anvilState.renameText = "";
        anvilState.lastLeftSig = "";
        anvilState.output = null;

        if (typeof onAnvilUsed === "function") {
            onAnvilUsed({
                x: anvilState.x,
                y: anvilState.y,
                z: anvilState.z,
                resultItem: outInfo.resultItem,
                levelCost: outInfo.levelCost
            });
        }
        return true;
    }

    function syncAnvilUI() {
        if (!anvilState || !anvilRefs) return;
        const lItem = anvilState.leftItem;
        const rItem = anvilState.rightItem;
        const outInfo = anvilState.output;

        if (lItem && lItem.count > 0) {
            renderSlotIcon(anvilRefs.leftSlot, lItem.key, lItem.count, true, lItem.durability ?? null, lItem.enchantments ?? null, lItem.customName || "");
        } else {
            renderSlotIcon(anvilRefs.leftSlot, "", 0, true, null, null, "");
        }

        if (rItem && rItem.count > 0) {
            renderSlotIcon(anvilRefs.rightSlot, rItem.key, rItem.count, true, rItem.durability ?? null, rItem.enchantments ?? null, rItem.customName || "");
        } else {
            renderSlotIcon(anvilRefs.rightSlot, "", 0, true, null, null, "");
        }

        if (outInfo && outInfo.resultItem) {
            const res = outInfo.resultItem;
            renderSlotIcon(anvilRefs.outSlot, res.key, res.count, true, res.durability ?? null, res.enchantments ?? null, res.customName || "");
        } else {
            renderSlotIcon(anvilRefs.outSlot, "", 0, true, null, null, "");
        }

        const isCreative = !!(playerData && playerData.data && playerData.data.gameMode === GAME_MODES.CREATIVE);
        const curLv = (playerData && playerData.data) ? Math.max(0, playerData.data.xpLevel | 0) : 0;
        const hasBothInvalid = !!(lItem && rItem && !outInfo);

        anvilRefs.arrowOp.classList.toggle("blocked", hasBothInvalid || !!(outInfo && outInfo.tooExpensive && !isCreative));
        anvilRefs.arrowOp.textContent = (hasBothInvalid || (outInfo && outInfo.tooExpensive && !isCreative)) ? "✕" : "➔";

        if (!outInfo) {
            anvilRefs.costLine.textContent = hasBothInvalid ? "合成できない組み合わせです" : "";
            anvilRefs.costLine.classList.toggle("insufficient", hasBothInvalid);
        } else if (outInfo.tooExpensive && !isCreative) {
            anvilRefs.costLine.textContent = "コストが高すぎます！ (40Lv以上)";
            anvilRefs.costLine.classList.add("insufficient");
        } else {
            const ok = isCreative || curLv >= outInfo.levelCost;
            anvilRefs.costLine.textContent = isCreative
                ? `エンチャントコスト: ${outInfo.levelCost} Lv (クリエイティブ無料)`
                : `エンチャントコスト: ${outInfo.levelCost} Lv (所持: ${curLv} Lv)`;
            anvilRefs.costLine.classList.toggle("insufficient", !ok);
        }

        syncPlayerSlotsDOM();
    }

    function buildAnvilUI() {
        clearTouchSelection();
        chestRefs = null;
        furnaceRefs = null;
        gridRefs = null;
        enchantRefs = null;
        lastPlayerInvHash = "";

        panel.innerHTML = `
            <div class="mc-ui-header">
                <span>金床（修繕・合成・名付け）</span>
                <div class="mc-ui-header-right">
                    ${buildTouchModeBarHTML()}
                    <button class="mc-ui-close" id="mc-ui-close-btn">✕</button>
                </div>
            </div>
            <div class="mc-container-body mc-body-furnace">
                <div class="mc-pane">
                    <div class="mc-anvil-layout">
                        <div class="mc-anvil-name-row">
                            <input type="text" class="mc-anvil-name-input" id="mc-anvil-name-input" maxlength="35" placeholder="アイテム名を入力..." disabled />
                        </div>
                        <div class="mc-anvil-slots-row">
                            <div class="mc-slot fixed-slot" id="mc-anvil-left"></div>
                            <span class="mc-anvil-op">+</span>
                            <div class="mc-slot fixed-slot" id="mc-anvil-right"></div>
                            <span class="mc-anvil-op" id="mc-anvil-arrow">➔</span>
                            <div class="mc-slot output-slot" id="mc-anvil-output"></div>
                        </div>
                        <div class="mc-anvil-cost-line" id="mc-anvil-cost"></div>
                    </div>
                </div>
                <div class="mc-pane">
                    <div class="mc-slot-label">持ち物</div>
                    <div class="mc-slot-grid" id="mc-player-main-grid"></div>
                    <div class="mc-slot-grid" id="mc-player-hotbar-grid"></div>
                </div>
            </div>
            <div class="mc-ui-hint">同装備の合成・素材での修繕・エンチャント合体・名前変更が可能（使用時12%で劣化）</div>
        `;
        panel.querySelector("#mc-ui-close-btn").onclick = close;
        bindTouchModeButtons();

        const nameInput = panel.querySelector("#mc-anvil-name-input");
        const leftSlot = panel.querySelector("#mc-anvil-left");
        const rightSlot = panel.querySelector("#mc-anvil-right");
        const outSlot = panel.querySelector("#mc-anvil-output");
        const arrowOp = panel.querySelector("#mc-anvil-arrow");
        const costLine = panel.querySelector("#mc-anvil-cost");

        nameInput.addEventListener("keydown", (e) => {
            if (e.code === "Escape") {
                e.preventDefault();
                close();
                return;
            }
            e.stopPropagation();
        });
        nameInput.addEventListener("input", () => {
            if (!anvilState) return;
            anvilState.renameText = nameInput.value;
            refreshAnvilOutput();
            syncAnvilUI();
        });

        const transferLeftToPlayer = (cur, moveCount) => {
            const rem = insertIntoPlayerInventory(cur.key, moveCount, true, cur.durability ?? null, cur.enchantments ?? null, cur);
            const left = (cur.count - moveCount) + rem;
            anvilState.leftItem = left > 0 ? cloneItemWithDurability(cur, left) : null;
        };
        bindSlotEvents(leftSlot, () => anvilState?.leftItem || null, (next) => {
            if (anvilState) anvilState.leftItem = next;
        }, {
            onShiftClick: (cur) => transferLeftToPlayer(cur, cur.count),
            onQuickTransfer: transferLeftToPlayer
        });

        const transferRightToPlayer = (cur, moveCount) => {
            const rem = insertIntoPlayerInventory(cur.key, moveCount, true, cur.durability ?? null, cur.enchantments ?? null, cur);
            const left = (cur.count - moveCount) + rem;
            anvilState.rightItem = left > 0 ? cloneItemWithDurability(cur, left) : null;
        };
        bindSlotEvents(rightSlot, () => anvilState?.rightItem || null, (next) => {
            if (anvilState) anvilState.rightItem = next;
        }, {
            onShiftClick: (cur) => transferRightToPlayer(cur, cur.count),
            onQuickTransfer: transferRightToPlayer
        });

        const transferOutputToPlayer = () => {
            if (!anvilState || !anvilState.output || !canTakeAnvilOutput()) return;
            const res = anvilState.output.resultItem;
            const rem = insertIntoPlayerInventory(res.key, res.count, true, res.durability ?? null, res.enchantments ?? null, res);
            if (rem === 0) {
                consumeAnvilInputsOnTake();
            } else if (rem < res.count) {
                if (consumeAnvilInputsOnTake() && typeof onDropOverflow === "function") {
                    const bid = keyToId(res.key);
                    if (bid > 0) onDropOverflow(bid, rem, res);
                }
            }
        };
        bindSlotEvents(outSlot, () => (anvilState && anvilState.output) ? anvilState.output.resultItem : null, (next) => {
            if (next === null) {
                consumeAnvilInputsOnTake();
            }
        }, {
            outputOnly: true,
            canTake: () => canTakeAnvilOutput(),
            onShiftClick: () => transferOutputToPlayer(),
            onQuickTransfer: () => transferOutputToPlayer()
        });

        buildPlayerInventorySection((idx, cur, moveCount) => {
            let rem = moveCount;
            if (!anvilState.leftItem) {
                rem = insertIntoSingleSlot(() => anvilState.leftItem, (n) => { anvilState.leftItem = n; }, cur.key, rem, cur.durability ?? null, cur.enchantments ?? null, cur);
            } else if (!anvilState.rightItem) {
                rem = insertIntoSingleSlot(() => anvilState.rightItem, (n) => { anvilState.rightItem = n; }, cur.key, rem, cur.durability ?? null, cur.enchantments ?? null, cur);
            } else {
                const inHotbar = idx < 9;
                const s = inHotbar ? 9 : 0;
                const e = inHotbar ? 36 : 9;
                const maxStack = getMaxStackForKey(cur.key);
                if (!hasEnchantments(cur)) {
                    for (let i = s; i < e && rem > 0; i++) {
                        const dst = getPlayerSlot(i);
                        if (dst && dst.count < maxStack && isItemStackableWith(dst, cur)) {
                            const put = Math.min(maxStack - dst.count, rem);
                            setPlayerSlot(i, cloneItemWithDurability(dst, dst.count + put));
                            rem -= put;
                        }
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
            const left = (cur.count - moveCount) + rem;
            setPlayerSlot(idx, left > 0 ? cloneItemWithDurability(cur, left) : null);
        });

        anvilRefs = { nameInput, leftSlot, rightSlot, outSlot, arrowOp, costLine };
        refreshAnvilOutput();
        syncAnvilUI();
    }

    function returnAnvilSlotsToInventory() {
        if (!anvilState) return;
        const itemsToReturn = [anvilState.leftItem, anvilState.rightItem];
        anvilState.leftItem = null;
        anvilState.rightItem = null;
        anvilState.output = null;
        for (let i = 0; i < itemsToReturn.length; i++) {
            const it = itemsToReturn[i];
            if (!it || !it.key || it.count <= 0) continue;
            const rem = insertIntoPlayerInventory(it.key, it.count, true, it.durability ?? null, it.enchantments ?? null, it);
            if (rem > 0 && typeof onDropOverflow === "function") {
                const bid = keyToId(it.key);
                if (bid > 0) onDropOverflow(bid, rem, it);
            }
        }
    }

    function openAnvil(anvilPos) {
        if (!anvilPos) return;
        if (isOpen) close();
        activeBE = null;
        activePartnerBE = null;
        enchantState = null;
        enchantRefs = null;
        anvilState = {
            x: anvilPos.x | 0,
            y: anvilPos.y | 0,
            z: anvilPos.z | 0,
            leftItem: null,
            rightItem: null,
            renameText: "",
            lastLeftSig: "",
            output: null
        };
        isOpen = true;
        backdrop.style.display = "flex";
        buildAnvilUI();
        renderCursor();
        if (typeof onOpenChanged === "function") onOpenChanged(true, null, null);
    }

    function serializeSlotsHash(slots) {
        let out = "";
        for (let i = 0; i < slots.length; i++) {
            const s = slots[i];
            if (s) {
                out += `${s.key}:${s.count}:${s.durability ?? -1}:${serializeEnchantmentsSig(s.enchantments)}:${s.customName || ""},`;
            } else {
                out += ",";
            }
        }
        return out;
    }

    function computeItemsHash(be, partnerBE = null) {
        if (!be) return "";
        if (be.type === "minecraft:furnace") {
            const d = be.data;
            return `f|${d.input?.key}:${d.input?.count}|${d.fuel?.key}:${d.fuel?.count}|${d.output?.key}:${d.output?.count}`;
        }
        const h1 = serializeSlotsHash(be.data.slots);
        if (!partnerBE) return `c|${be.key}|${h1}`;
        const h2 = serializeSlotsHash(partnerBE.data.slots);
        return `c2|${be.key}|${partnerBE.key}|${h1}|${h2}`;
    }

    function computeProgressHash(be) {
        if (!be || be.type !== "minecraft:furnace") return "";
        const d = be.data;
        return `${d.burnTime}|${d.burnDuration}|${d.cookTime}|${d.cookTimeTotal}`;
    }

    function afterInteraction() {
        if (!isOpen || (!activeBE && !enchantState && !anvilState)) return;
        if (enchantState) {
            refreshEnchantOffers();
            syncEnchantUI();
            renderCursor();
            if (typeof onSyncInventoryUI === "function") onSyncInventoryUI();
            return;
        }
        if (anvilState) {
            refreshAnvilOutput();
            syncAnvilUI();
            renderCursor();
            if (typeof onSyncInventoryUI === "function") onSyncInventoryUI();
            return;
        }
        const nextItemsHash = computeItemsHash(activeBE, activePartnerBE);
        const changed = nextItemsHash !== lastItemsHash;
        lastItemsHash = nextItemsHash;
        lastProgressHash = computeProgressHash(activeBE);

        if (activeBE.type === "minecraft:chest" || activeBE.type === "minecraft:chest_minecart") syncChestDOM(activeBE, activePartnerBE);
        else if (activeBE.type === "minecraft:furnace") {
            syncFurnaceSlotsDOM(activeBE);
            syncFurnaceProgressDOM(activeBE);
        } else if (gridRefs) {
            syncGridContainerDOM(activeBE);
        }
        renderCursor();

        if (typeof onSyncInventoryUI === "function") onSyncInventoryUI();
        if (changed && typeof onContainerModified === "function") onContainerModified(activeBE, activePartnerBE);
    }

    function open(be, partnerBE = null) {
        if (!be) return;
        if (isOpen) close();
        activeBE = be;
        activePartnerBE = (partnerBE && partnerBE !== be) ? partnerBE : null;
        isOpen = true;
        backdrop.style.display = "flex";
        lastItemsHash = computeItemsHash(activeBE, activePartnerBE);
        lastProgressHash = computeProgressHash(activeBE);
        if (activeBE.type === "minecraft:chest" || activeBE.type === "minecraft:chest_minecart") buildChestUI(activeBE, activePartnerBE);
        else if (activeBE.type === "minecraft:furnace") buildFurnaceUI(activeBE);
        else if (activeBE.type === "minecraft:dispenser") buildGridContainerUI(activeBE, "ディスペンサー", 3);
        else if (activeBE.type === "minecraft:dropper") buildGridContainerUI(activeBE, "ドロッパー", 3);
        else if (activeBE.type === "minecraft:hopper") buildGridContainerUI(activeBE, "ホッパー", 5);
        else if (activeBE.type === "minecraft:hopper_minecart") buildGridContainerUI(activeBE, "ホッパー付きトロッコ", 5);
        renderCursor();
        if (typeof onOpenChanged === "function") onOpenChanged(true, activeBE, activePartnerBE);
    }

    function close() {
        if (!isOpen) return;
        finishDragDistribution();
        clearTouchSelection();
        returnEnchantSlotsToInventory();
        returnAnvilSlotsToInventory();
        // カーソルにアイテムを持ったまま閉じたら紛失せず持ち物へ返却（溢れたらドロップ）
        if (cursorItem && cursorItem.key && cursorItem.count > 0) {
            const rem = insertIntoPlayerInventory(cursorItem.key, cursorItem.count, true, cursorItem.durability ?? null, cursorItem.enchantments ?? null, cursorItem);
            if (rem > 0 && typeof onDropOverflow === "function") {
                const bid = keyToId(cursorItem.key);
                if (bid > 0) onDropOverflow(bid, rem, cursorItem);
            }
            cursorItem = null;
        }
        renderCursor();

        const closedBE = activeBE;
        const closedPartnerBE = activePartnerBE;
        isOpen = false;
        activeBE = null;
        activePartnerBE = null;
        enchantState = null;
        enchantRefs = null;
        anvilState = null;
        anvilRefs = null;
        chestRefs = null;
        furnaceRefs = null;
        gridRefs = null;
        playerSlotEls = [];
        lastPlayerInvHash = "";
        lastItemsHash = "";
        lastProgressHash = "";
        backdrop.style.display = "none";

        if (typeof onSyncInventoryUI === "function") onSyncInventoryUI();
        if (typeof onOpenChanged === "function") onOpenChanged(false, closedBE, closedPartnerBE);
    }

    function refreshIfOpen() {
        if (!isOpen) return;
        if (enchantState) {
            syncEnchantUI();
            return;
        }
        if (anvilState) {
            syncAnvilUI();
            return;
        }
        if (!activeBE) return;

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
            if (activeBE.type === "minecraft:chest" || activeBE.type === "minecraft:chest_minecart") syncChestDOM(activeBE, activePartnerBE);
            else if (gridRefs) syncGridContainerDOM(activeBE);
        }
        syncPlayerSlotsDOM();
    }

    function updateSurvivalHUD(playerDataObj, isUnderwater = false) {
        if (!playerDataObj || playerDataObj.gameMode !== GAME_MODES.SURVIVAL) {
            if (survivalHud.style.display !== "none") survivalHud.style.display = "none";
            if (survivalExtraHud.style.display !== "none") survivalExtraHud.style.display = "none";
            if (xpHudEl.style.display !== "none") xpHudEl.style.display = "none";
            if (fireVignetteEl.style.display !== "none") fireVignetteEl.style.display = "none";
            return;
        }
        if (survivalHud.style.display !== "flex") survivalHud.style.display = "flex";
        if (xpHudEl.style.display !== "flex") xpHudEl.style.display = "flex";

        const xpLv = Math.max(0, playerDataObj.xpLevel | 0);
        const xpPct = Math.max(0, Math.min(100, (Number(playerDataObj.xpProgress) || 0) * 100));
        const xpWidthStr = `${xpPct.toFixed(1)}%`;
        if (xpBarFillEl.style.width !== xpWidthStr) xpBarFillEl.style.width = xpWidthStr;
        if (xpLv > 0) {
            const lvStr = String(xpLv);
            if (xpLevelEl.textContent !== lvStr) xpLevelEl.textContent = lvStr;
            if (xpLevelEl.style.display !== "block") xpLevelEl.style.display = "block";
        } else if (xpLevelEl.style.display !== "none") {
            xpLevelEl.style.display = "none";
        }

        const hearts = Math.max(0, Math.min(10, Math.ceil(playerDataObj.health / 2)));
        const foods = Math.max(0, Math.min(10, Math.ceil(playerDataObj.foodLevel / 2)));
        const hpStr = "♥".repeat(hearts) + "♡".repeat(10 - hearts) + ` ${Math.ceil(playerDataObj.health)}/20`;
        const fdStr = "◆".repeat(foods) + "◇".repeat(10 - foods) + ` ${playerDataObj.foodLevel}/20`;
        if (hudHpEl.textContent !== hpStr) hudHpEl.textContent = hpStr;
        if (hudFoodEl.textContent !== fdStr) hudFoodEl.textContent = fdStr;

        // 炎上エフェクトは FirstPersonHand の fire_0 オーバーレイへ一本化
        if (fireVignetteEl.style.display !== "none") fireVignetteEl.style.display = "none";

        const armorDef = (playerData && typeof playerData.getArmorSummary === "function")
            ? (playerData.getArmorSummary().defense | 0)
            : 0;
        const showArmor = armorDef > 0;
        const showAir = !!isUnderwater;

        survivalExtraHud.style.display = (showArmor || showAir) ? "flex" : "none";
        if (showArmor) {
            const shields = Math.max(0, Math.min(10, Math.ceil(armorDef / 2)));
            const armorStr = "◈".repeat(shields) + "◇".repeat(10 - shields) + ` ${armorDef}/20`;
            if (hudArmorEl.textContent !== armorStr) hudArmorEl.textContent = armorStr;
            hudArmorEl.style.visibility = "visible";
        } else {
            hudArmorEl.style.visibility = "hidden";
        }

        if (showAir) {
            const maxAir = playerDataObj.maxAir || 300;
            const curAir = Number.isFinite(playerDataObj.air) ? playerDataObj.air : maxAir;
            const bubbles = Math.max(0, Math.min(10, Math.ceil((Math.max(0, curAir) / maxAir) * 10)));
            const airStr = "●".repeat(bubbles) + "○".repeat(10 - bubbles);
            if (hudAirEl.textContent !== airStr) hudAirEl.textContent = airStr;
            hudAirEl.style.visibility = "visible";
        } else {
            hudAirEl.style.visibility = "hidden";
        }
    }

    return {
        get isOpen() { return isOpen; },
        get activeBlockEntity() { return activeBE; },
        get activePartnerBlockEntity() { return activePartnerBE; },
        open,
        openEnchantingTable,
        openAnvil,
        close,
        refreshIfOpen,
        updateSurvivalHUD
    };
}