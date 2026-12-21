"use strict";
import * as THREE from '../build/three.module.js';
import { syncRuntimeAtlasAnimatedTile } from './materials.js';

/* ======================================================
   【汎用ブロックテクスチャ・アニメーションエンジン】(blocks/texture_animator.js)
   - Minecraft Java Edition (.mcmeta) 準拠:
     * 縦長スプライトシート (W x W*N) を自動フレーム分割
     * frameTime (ticks/フレーム)・frames (任意再生順配列)・interpolate (フレーム間補間) 対応
     * CanvasTexture 転写方式により Greedy Meshing (RepeatWrapping) と完全両立・メッシュ再構築ゼロ
   ====================================================== */

export function createTextureAnimator() {
    const entriesByKey = new Map(); // Map<cacheKey, AnimEntry>
    const animatedCanvases = new Set(); // UI 2Dアイテムアイコン用キャンバス同期リスト
    let tickCounter = 0;

    function buildKey(texturePath, opts) {
        const ft = Math.max(1, (opts?.frameTime | 0) || 1);
        const interp = opts?.interpolate === true ? 1 : 0;
        const pp = opts?.pingPong === true ? 1 : 0;
        const ch = opts?.cropHalf === true ? 1 : 0;
        const framesSig = Array.isArray(opts?.frames) ? opts.frames.join(",") : "";
        return `${texturePath}|${ft}|${interp}|${pp}|${ch}|${framesSig}`;
    }

    function resolveFrameIndex(entry, stepIdx) {
        const { frameCount, sequence, pingPong } = entry;
        if (sequence) return sequence[stepIdx] % frameCount;
        if (pingPong && frameCount > 2) {
            return stepIdx < frameCount ? stepIdx : (frameCount * 2 - 2 - stepIdx);
        }
        return stepIdx % frameCount;
    }

    function syncSingleCanvas(rec) {
        const { canvas, entry, tintHex, offsetX, offsetY } = rec;
        if (!entry || !entry.ready || !entry.canvas) return;
        if (rec.lastFrame === entry.lastDrawnFrame && rec.lastSubTick === entry.lastSubTick) return;

        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        const size = canvas.width;
        ctx.imageSmoothingEnabled = false;
        ctx.clearRect(0, 0, size, size);
        ctx.drawImage(entry.canvas, 0, 0, entry.frameSize, entry.frameSize, offsetX, offsetY, size, size);

        if (tintHex !== 0xffffff) {
            const tr = (tintHex >> 16) & 255;
            const tg = (tintHex >> 8) & 255;
            const tb = tintHex & 255;
            const imgData = ctx.getImageData(0, 0, size, size);
            const d = imgData.data;
            for (let p = 0; p < d.length; p += 4) {
                if (d[p + 3] === 0) continue;
                d[p] = (d[p] * tr) / 255;
                d[p + 1] = (d[p + 1] * tg) / 255;
                d[p + 2] = (d[p + 2] * tb) / 255;
            }
            ctx.putImageData(imgData, 0, 0);
        }

        rec.lastFrame = entry.lastDrawnFrame;
        rec.lastSubTick = entry.lastSubTick;
    }

    function drawEntryFrame(entry) {
        if (!entry.ready || !entry.img || !entry.ctx) return;
        const { ctx, img, frameSize, frameStep, frameCount, sequence, frameTime, interpolate, pingPong } = entry;
        const seqLen = sequence
            ? sequence.length
            : ((pingPong && frameCount > 2) ? (frameCount * 2 - 2) : frameCount);
        if (seqLen <= 0) return;

        const stepIdx = Math.floor(tickCounter / frameTime) % seqLen;
        const subTick = tickCounter % frameTime;
        const curFrame = resolveFrameIndex(entry, stepIdx);

        if (!interpolate || frameTime <= 1) {
            if (entry.lastDrawnFrame === curFrame && entry.lastSubTick === -1) return;
            entry.lastDrawnFrame = curFrame;
            entry.lastSubTick = -1;
            ctx.globalAlpha = 1.0;
            ctx.clearRect(0, 0, frameSize, frameSize);
            ctx.drawImage(img, 0, curFrame * frameStep, frameSize, frameSize, 0, 0, frameSize, frameSize);
            entry.texture.needsUpdate = true;
            syncRuntimeAtlasAnimatedTile(entry.texturePath, entry.canvas);
            return;
        }

        const nextStepIdx = (stepIdx + 1) % seqLen;
        const nextFrame = resolveFrameIndex(entry, nextStepIdx);
        const alpha = subTick / frameTime;

        ctx.clearRect(0, 0, frameSize, frameSize);
        ctx.globalAlpha = 1.0;
        ctx.drawImage(img, 0, curFrame * frameStep, frameSize, frameSize, 0, 0, frameSize, frameSize);
        if (alpha > 0.001 && nextFrame !== curFrame) {
            ctx.globalAlpha = alpha;
            ctx.drawImage(img, 0, nextFrame * frameStep, frameSize, frameSize, 0, 0, frameSize, frameSize);
        }
        ctx.globalAlpha = 1.0;
        entry.lastDrawnFrame = curFrame;
        entry.lastSubTick = subTick;
        entry.texture.needsUpdate = true;
        syncRuntimeAtlasAnimatedTile(entry.texturePath, entry.canvas);
    }

    function getOrCreateEntry(texturePath, options = null) {
        if (!texturePath || typeof document === "undefined") return null;
        const opts = (typeof options === "object" && options !== null) ? options : {};
        const key = buildKey(texturePath, opts);
        const existing = entriesByKey.get(key);
        if (existing) return existing;

        const canvas = document.createElement("canvas");
        canvas.width = 16;
        canvas.height = 16;
        canvas.complete = false;
        const ctx = canvas.getContext("2d");
        if (ctx) ctx.imageSmoothingEnabled = false;

        const texture = new THREE.CanvasTexture(canvas);
        texture.magFilter = THREE.NearestFilter;
        texture.minFilter = THREE.NearestFilter;
        texture.generateMipmaps = false;
        texture.wrapS = THREE.RepeatWrapping;
        texture.wrapT = THREE.RepeatWrapping;

        const entry = {
            key,
            texturePath,
            canvas,
            ctx,
            texture,
            img: null,
            ready: false,
            frameSize: 16,
            frameStep: 16,
            frameCount: 1,
            cropHalf: opts.cropHalf === true,
            frameTime: Math.max(1, (opts.frameTime | 0) || 1),
            interpolate: opts.interpolate === true,
            pingPong: opts.pingPong === true,
            sequence: Array.isArray(opts.frames) && opts.frames.length > 0 ? opts.frames.slice() : null,
            lastDrawnFrame: -1,
            lastSubTick: -1
        };
        entriesByKey.set(key, entry);

        const img = new Image();
        img.onload = () => {
            const fw = Math.max(1, img.width | 0);
            const fh = Math.max(fw, img.height | 0);
            const fCount = Math.max(1, Math.floor(fh / fw));
            const drawSize = (entry.cropHalf && fw >= 32) ? (fw >> 1) : fw;

            if (canvas.width !== drawSize || canvas.height !== drawSize) {
                canvas.width = drawSize;
                canvas.height = drawSize;
                if (entry.ctx) entry.ctx.imageSmoothingEnabled = false;
            }
            entry.img = img;
            entry.frameSize = drawSize;
            entry.frameStep = fw;
            entry.frameCount = fCount;
            entry.ready = true;
            entry.lastDrawnFrame = -1;
            drawEntryFrame(entry);
            canvas.complete = true;

            for (const rec of animatedCanvases) {
                if (rec.entry === entry) syncSingleCanvas(rec);
            }
        };
        img.onerror = () => {
            console.warn(`[TextureAnimator] テクスチャを読み込めませんでした: ${texturePath}`);
            if (entry.ctx) {
                const half = canvas.width >> 1;
                entry.ctx.fillStyle = "#ff00ff";
                entry.ctx.fillRect(0, 0, half, half);
                entry.ctx.fillRect(half, half, half, half);
                entry.ctx.fillStyle = "#000000";
                entry.ctx.fillRect(half, 0, half, half);
                entry.ctx.fillRect(0, half, half, half);
                entry.texture.needsUpdate = true;
            }
            canvas.complete = true;
        };
        img.src = texturePath;
        return entry;
    }

    /**
     * 縦長アトラスからアニメーション済み THREE.CanvasTexture を生成・共有キャッシュする
     */
    function getOrCreateTexture(texturePath, options = null) {
        const entry = getOrCreateEntry(texturePath, options);
        return entry ? entry.texture : null;
    }

    /**
     * UI 2D アイテムアイコン用キャンバスを登録し、毎 tick 最新フレームを自動転写する
     */
    function registerCanvas(canvas, texturePath, options = null, tintHex = 0xffffff, offsetX = 0, offsetY = 0) {
        if (!canvas || !texturePath) return;
        const entry = getOrCreateEntry(texturePath, options);
        if (!entry) return;
        const rec = {
            canvas,
            entry,
            tintHex: (typeof tintHex === "number") ? tintHex : 0xffffff,
            offsetX: offsetX || 0,
            offsetY: offsetY || 0,
            lastFrame: -2,
            lastSubTick: -2,
            registeredAt: performance.now()
        };
        animatedCanvases.add(rec);
        if (entry.ready) syncSingleCanvas(rec);
    }

    /**
     * BLOCK_CONFIG 内の animated 設定を持つ全ブロックマテリアルへアニメーションテクスチャを一括バインド
     */
    function bindAllFromConfig(BLOCK_CONFIG, getBlockMaterialsFn) {
        if (!BLOCK_CONFIG || typeof getBlockMaterialsFn !== "function") return;
        const configs = Object.values(BLOCK_CONFIG);
        for (let i = 0; i < configs.length; i++) {
            const cfg = configs[i];
            if (!cfg || !cfg.animated) continue;

            const animCfg = (cfg.animated === true) ? {} : cfg.animated;
            const mats = getBlockMaterialsFn(cfg.id);
            if (!mats) continue;
            const matList = Array.isArray(mats) ? mats : [mats];

            const facePaths = [
                cfg.textures?.side || cfg.textures?.all,
                cfg.textures?.side || cfg.textures?.all,
                cfg.textures?.top || cfg.textures?.all,
                cfg.textures?.bottom || cfg.textures?.all,
                cfg.textures?.side || cfg.textures?.all,
                cfg.textures?.side || cfg.textures?.all
            ];

            for (let f = 0; f < matList.length; f++) {
                const mat = matList[f];
                if (!mat) continue;
                const faceAnimCfg = (f !== 2 && f !== 3 && animCfg.side && typeof animCfg.side === "object")
                    ? animCfg.side
                    : animCfg;
                const texPath = faceAnimCfg.texture || facePaths[f] || cfg.textures?.all;
                if (!texPath) continue;

                const animTex = getOrCreateTexture(texPath, faceAnimCfg);
                if (!animTex) continue;

                mat.map = animTex;
                mat.userData.isAnimated = true;
                mat.userData.texPath = texPath;
                if (animCfg.doubleSide === true) {
                    mat.side = THREE.DoubleSide;
                }
                if (cfg.alphaCutout === true) {
                    mat.alphaTest = 0.5;
                    mat.transparent = false;
                    mat.depthWrite = true;
                }
                mat.needsUpdate = true;
                if (animTex.image) {
                    syncRuntimeAtlasAnimatedTile(texPath, animTex.image);
                }
            }
        }
    }

    /**
     * 20 TPS ごとに全登録テクスチャ＆UIアイテムアイコンのフレームを進める
     */
    function tick() {
        tickCounter++;
        if (entriesByKey.size === 0) return;
        for (const entry of entriesByKey.values()) {
            if (entry.ready && entry.frameCount > 1) {
                drawEntryFrame(entry);
            }
        }
        if (animatedCanvases.size > 0) {
            const now = performance.now();
            for (const rec of animatedCanvases) {
                if (!rec.canvas.isConnected) {
                    // DOM 挿入直後の非同期猶予(1.5秒)を過ぎた破棄済みスロットのキャンバスを自動回収
                    if ((now - rec.registeredAt) > 1500) {
                        animatedCanvases.delete(rec);
                    }
                    continue;
                }
                if (rec.entry.ready && rec.entry.frameCount > 1) {
                    syncSingleCanvas(rec);
                }
            }
        }
    }

    return {
        getOrCreateTexture,
        registerCanvas,
        bindAllFromConfig,
        tick,
        get count() { return entriesByKey.size; }
    };
}