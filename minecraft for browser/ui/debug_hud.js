"use strict";

/* ======================================================
   【Java Edition 1.10 準拠 F3 デバッグ画面】(ui/debug_hud.js)
   - WebGL GPU 情報・FPS・チャンク統計・座標・方角・バイオーム・光量・ターゲットブロック表示
   ====================================================== */

function escapeDebugHtml(str) {
    return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

function renderF3LinesHtml(lines) {
    let html = "";
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line === null || line === "") {
            html += '<div class="f3-spacer"></div>';
        } else {
            html += `<div class="f3-line">${line}</div>`;
        }
    }
    return html;
}

function getJavaFacingDebugInfo(radYaw, radPitch) {
    const lx = -Math.sin(radYaw);
    const lz = -Math.cos(radYaw);
    let javaYaw = Math.atan2(-lx, lz) * (180 / Math.PI);
    if (javaYaw > 180) javaYaw -= 360;
    else if (javaYaw <= -180) javaYaw += 360;
    const javaPitch = -radPitch * (180 / Math.PI);

    let dirName, axisDesc;
    if (Math.abs(lz) >= Math.abs(lx)) {
        if (lz >= 0) {
            dirName = "south";
            axisDesc = "Towards positive Z";
        } else {
            dirName = "north";
            axisDesc = "Towards negative Z";
        }
    } else if (lx >= 0) {
        dirName = "east";
        axisDesc = "Towards positive X";
    } else {
        dirName = "west";
        axisDesc = "Towards negative X";
    }
    return `${dirName} (${axisDesc}) (${javaYaw.toFixed(1)} / ${javaPitch.toFixed(1)})`;
}

export function createDebugHud(deps) {
    const {
        fpsCounterEl,
        chunkHeight = 256,
        ticksPerDay = 24000,
        getPlayerPosition,
        getYaw,
        getPitch,
        getBiomeAt,
        getWorldLightCell,
        getDimensionConfig,
        getMaxFpsCap,
        getCloudMode,
        getMeasuredFps,
        getMeasuredChunkUpdates,
        getRenderDistance,
        getOcclusionStats,
        getChunkStats,
        getEntityStats,
        getWorldTickCount,
        getTargetHit,
        getWireConnectionMask = null,
        getRenderer
    } = deps;

    const glInfo = {
        vendor: "WebGL",
        renderer: "Unknown GPU",
        version: "WebGL"
    };
    let leftCol = null;
    let rightCol = null;

    function initGlInfo(targetRenderer) {
        try {
            const gl = targetRenderer && typeof targetRenderer.getContext === "function"
                ? targetRenderer.getContext()
                : null;
            if (!gl) return;
            const dbgExt = gl.getExtension("WEBGL_debug_renderer_info");
            const rawVendor = dbgExt ? gl.getParameter(dbgExt.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
            const rawRenderer = dbgExt ? gl.getParameter(dbgExt.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
            const rawVersion = gl.getParameter(gl.VERSION);
            if (rawVendor) glInfo.vendor = String(rawVendor);
            if (rawRenderer) glInfo.renderer = String(rawRenderer);
            if (rawVersion) glInfo.version = String(rawVersion);
        } catch (_) { }
    }

    function ensureDOM() {
        if (!fpsCounterEl) return false;
        if (leftCol && rightCol && leftCol.parentNode === fpsCounterEl) return true;

        if (!document.getElementById("java-f3-debug-style")) {
            const styleEl = document.createElement("style");
            styleEl.id = "java-f3-debug-style";
            styleEl.textContent = `
                #fpsCounter {
                    position: fixed !important;
                    top: 2px !important;
                    left: 2px !important;
                    right: 2px !important;
                    width: auto !important;
                    max-width: none !important;
                    margin: 0 !important;
                    padding: 0 !important;
                    background: transparent !important;
                    border: none !important;
                    box-shadow: none !important;
                    pointer-events: none !important;
                    justify-content: space-between !important;
                    align-items: flex-start !important;
                    font-family: 'Minecraft', 'Consolas', 'Courier New', monospace !important;
                    font-size: 13px !important;
                    line-height: 1.28 !important;
                    color: #e0e0e0 !important;
                    text-shadow: none !important;
                    z-index: 20 !important;
                }
                #fpsCounter .f3-col {
                    display: flex;
                    flex-direction: column;
                    gap: 0;
                    min-width: 0;
                }
                #fpsCounter .f3-left {
                    align-items: flex-start;
                    text-align: left;
                }
                #fpsCounter .f3-right {
                    align-items: flex-end;
                    text-align: right;
                    padding-top: 44px;
                }
                #fpsCounter .f3-line {
                    background: rgba(80, 80, 80, 0.56);
                    color: #e0e0e0;
                    padding: 0 3px;
                    white-space: pre;
                    line-height: 1.28;
                }
                #fpsCounter .f3-spacer {
                    height: 1.28em;
                }
            `;
            document.head.appendChild(styleEl);
        }

        fpsCounterEl.innerHTML = "";
        leftCol = document.createElement("div");
        leftCol.className = "f3-col f3-left";
        rightCol = document.createElement("div");
        rightCol.className = "f3-col f3-right";
        fpsCounterEl.appendChild(leftCol);
        fpsCounterEl.appendChild(rightCol);
        if (fpsCounterEl.style.display !== "none") {
            fpsCounterEl.style.display = "flex";
        }
        return true;
    }

    function update() {
        if (!fpsCounterEl || fpsCounterEl.style.display === "none") return;
        if (!ensureDOM()) return;

        const pos = getPlayerPosition();
        const px = pos.x, py = pos.y, pz = pos.z;
        const bx = Math.floor(px), by = Math.floor(py), bz = Math.floor(pz);
        const cx = bx >> 4, cy = by >> 4, cz = bz >> 4;

        const biome = getBiomeAt(bx, bz);
        const biomeName = biome ? biome.name : "Unknown";
        const dimCfg = getDimensionConfig();

        const clampedBy = Math.max(0, Math.min(chunkHeight - 1, by));
        const lightCell = getWorldLightCell(bx, clampedBy, bz);
        const skyLight = lightCell >= 0 ? ((lightCell >> 4) & 15) : (dimCfg.hasSkyLight ? 15 : 0);
        const blockLight = lightCell >= 0 ? (lightCell & 15) : 0;
        const totalLight = skyLight > blockLight ? skyLight : blockLight;

        const cap = getMaxFpsCap();
        const fpsCapLabel = cap > 0 ? String(cap) : "inf";
        const effCloudMode = dimCfg.hasClouds ? getCloudMode() : "off";
        const cloudTag = effCloudMode === "off"
            ? ""
            : (effCloudMode === "fast" ? " fast-clouds" : " fancy-clouds");

        const occl = getOcclusionStats();
        const ch = getChunkStats();
        const ent = getEntityStats();
        const pCStr = String(ch.queuedBuild).padStart(3, "0");
        const dayCount = Math.floor(getWorldTickCount() / ticksPerDay);
        const targetHit = getTargetHit();

        const leftLines = [
            escapeDebugHtml(`Minecraft 1.10 (test 0.0.1/vanilla)`),
            escapeDebugHtml(`${getMeasuredFps()} fps (${getMeasuredChunkUpdates()} chunk updates) T: ${fpsCapLabel}${cloudTag}`),
            escapeDebugHtml(`C: ${occl.renderedSections}/${occl.totalSections} (s) D: ${getRenderDistance()}, L: ${ch.queuedLight}, pC: ${pCStr}, pU: ${ch.updateQ}, aB: ${ch.loadedChunks}`),
            escapeDebugHtml(`E: ${ent.mobCount}/${ent.totalEntities}, B: 0`),
            escapeDebugHtml(`P: 0. T: All: ${ent.totalEntities}`),
            escapeDebugHtml(`MultiplayerChunkCache: ${ch.loadedChunks}, ${ch.loadedChunks}`),
            "",
            escapeDebugHtml(`XYZ: ${px.toFixed(3)} / ${py.toFixed(5)} / ${pz.toFixed(3)}`),
            escapeDebugHtml(`Block: ${bx} ${by} ${bz}`),
            escapeDebugHtml(`Chunk: ${bx & 15} ${by & 15} ${bz & 15} in ${cx} ${cy} ${cz}`),
            escapeDebugHtml(`Facing: ${getJavaFacingDebugInfo(getYaw(), getPitch())}`),
            escapeDebugHtml(`Biome: ${biomeName}`),
            escapeDebugHtml(`Light: ${totalLight} (${skyLight} sky, ${blockLight} block)`),
            escapeDebugHtml(`Local Difficulty: 1.50 // 0.00 (Day ${dayCount})`)
        ];
        if (targetHit) {
            leftLines.push(escapeDebugHtml(`Looking at: ${targetHit.x} ${targetHit.y} ${targetHit.z}`));
        }

        const mem = performance && performance.memory ? performance.memory : null;
        const usedMB = mem ? Math.round(mem.usedJSHeapSize / 1048576) : 0;
        const totalMB = mem ? Math.round(mem.totalJSHeapSize / 1048576) : 0;
        const limitMB = mem ? Math.round(mem.jsHeapSizeLimit / 1048576) : 0;
        const memPct = limitMB > 0 ? Math.min(100, Math.round((usedMB / limitMB) * 100)) : 0;
        const allocPct = limitMB > 0 ? Math.min(100, Math.round((totalMB / limitMB) * 100)) : 0;
        const cpuCores = navigator.hardwareConcurrency || 4;
        const r = getRenderer();
        const dispW = r && r.domElement ? r.domElement.width : window.innerWidth;
        const dispH = r && r.domElement ? r.domElement.height : window.innerHeight;

        const rightLines = [
            escapeDebugHtml(`Java: JS 64bit`),
            escapeDebugHtml(mem ? `Mem: ${String(memPct).padStart(2, " ")}% ${usedMB}/${limitMB}MB` : `Mem: --% 0/0MB`),
            escapeDebugHtml(mem ? `Allocated: ${String(allocPct).padStart(2, " ")}% ${totalMB}MB` : `Allocated: --% 0MB`),
            "",
            escapeDebugHtml(`CPU: ${cpuCores}x CPU`),
            "",
            escapeDebugHtml(`Display: ${dispW}x${dispH} (${glInfo.vendor})`),
            escapeDebugHtml(glInfo.renderer),
            escapeDebugHtml(glInfo.version)
        ];

        if (targetHit) {
            rightLines.push("");
            rightLines.push(escapeDebugHtml(`minecraft:${targetHit.regName}`));
            const propEntries = [];
            const rawState = targetHit.stateStr || "";
            if (rawState.startsWith("[") && rawState.endsWith("]")) {
                const pairs = rawState.slice(1, -1).split(",");
                for (let i = 0; i < pairs.length; i++) {
                    const eqIdx = pairs[i].indexOf("=");
                    if (eqIdx <= 0) continue;
                    propEntries.push([pairs[i].slice(0, eqIdx).trim(), pairs[i].slice(eqIdx + 1).trim()]);
                }
            }
            // Java Edition 1.10.2 BlockRedstoneWire#getActualState 準拠:
            // 保存値は power のみとし、F3 表示時に east/north/south/west (none/side/up) を動的補完する
            if (targetHit.regName === "redstone_wire" && typeof getWireConnectionMask === "function") {
                const mask = getWireConnectionMask(targetHit.x, targetHit.y, targetHit.z);
                const dirFromMask = (bit) => {
                    if ((mask & (1 << (bit + 4))) !== 0) return "up";
                    if ((mask & (1 << bit)) !== 0) return "side";
                    return "none";
                };
                propEntries.push(["east", dirFromMask(1)]);
                propEntries.push(["north", dirFromMask(3)]);
                propEntries.push(["south", dirFromMask(2)]);
                propEntries.push(["west", dirFromMask(0)]);
                propEntries.sort((a, b) => (a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)));
            }
            for (let i = 0; i < propEntries.length; i++) {
                const k = propEntries[i][0];
                const v = propEntries[i][1];
                let valHtml;
                if (v === "true") valHtml = '<span style="color:#55ff55;">true</span>';
                else if (v === "false") valHtml = '<span style="color:#ff5555;">false</span>';
                else valHtml = escapeDebugHtml(v);
                rightLines.push(`${escapeDebugHtml(k)}: ${valHtml}`);
            }
        }

        leftCol.innerHTML = renderF3LinesHtml(leftLines);
        rightCol.innerHTML = renderF3LinesHtml(rightLines);
    }

    function setVisible(show) {
        if (!fpsCounterEl) return;
        fpsCounterEl.style.display = show ? "flex" : "none";
        if (show && getRenderer()) update();
    }

    return {
        initGlInfo,
        update,
        setVisible
    };
}