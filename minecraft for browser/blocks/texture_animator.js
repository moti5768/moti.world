"use strict";
import * as THREE from '../build/three.module.js';

/* ======================================================
   【汎用ブロックテクスチャ・アニメーションエンジン】(blocks/texture_animator.js)
   - Minecraft Java Edition (.mcmeta) 準拠:
     * 縦長スプライトシート (W x W*N) を自動フレーム分割
     * frameTime (ticks/フレーム)・frames (任意再生順配列)・interpolate (フレーム間補間) 対応
     * CanvasTexture 転写方式により Greedy Meshing (RepeatWrapping) と完全両立・メッシュ再構築ゼロ
   ====================================================== */

export function createTextureAnimator() {
    const entriesByKey = new Map(); // Map<cacheKey, AnimEntry>
    let tickCounter = 0;

    function buildKey(texturePath, opts) {
        const ft = Math.max(1, (opts?.frameTime | 0) || 1);
        const interp = opts?.interpolate === true ? 1 : 0;
        const framesSig = Array.isArray(opts?.frames) ? opts.frames.join(",") : "";
        return `${texturePath}|${ft}|${interp}|${framesSig}`;
    }

    function drawEntryFrame(entry) {
        if (!entry.ready || !entry.img || !entry.ctx) return;
        const { ctx, img, frameSize, frameCount, sequence, frameTime, interpolate } = entry;
        const seqLen = sequence ? sequence.length : frameCount;
        if (seqLen <= 0) return;

        const stepIdx = Math.floor(tickCounter / frameTime) % seqLen;
        const subTick = tickCounter % frameTime;
        const curFrame = sequence ? (sequence[stepIdx] % frameCount) : stepIdx;

        if (!interpolate || frameTime <= 1) {
            if (entry.lastDrawnFrame === curFrame && entry.lastSubTick === -1) return;
            entry.lastDrawnFrame = curFrame;
            entry.lastSubTick = -1;
            ctx.globalAlpha = 1.0;
            ctx.clearRect(0, 0, frameSize, frameSize);
            ctx.drawImage(img, 0, curFrame * frameSize, frameSize, frameSize, 0, 0, frameSize, frameSize);
            entry.texture.needsUpdate = true;
            return;
        }

        const nextStepIdx = (stepIdx + 1) % seqLen;
        const nextFrame = sequence ? (sequence[nextStepIdx] % frameCount) : nextStepIdx;
        const alpha = subTick / frameTime;

        ctx.clearRect(0, 0, frameSize, frameSize);
        ctx.globalAlpha = 1.0;
        ctx.drawImage(img, 0, curFrame * frameSize, frameSize, frameSize, 0, 0, frameSize, frameSize);
        if (alpha > 0.001 && nextFrame !== curFrame) {
            ctx.globalAlpha = alpha;
            ctx.drawImage(img, 0, nextFrame * frameSize, frameSize, frameSize, 0, 0, frameSize, frameSize);
        }
        ctx.globalAlpha = 1.0;
        entry.lastDrawnFrame = curFrame;
        entry.lastSubTick = subTick;
        entry.texture.needsUpdate = true;
    }

    /**
     * 縦長アトラスからアニメーション済み THREE.CanvasTexture を生成・共有キャッシュする
     */
    function getOrCreateTexture(texturePath, options = null) {
        if (!texturePath || typeof document === "undefined") return null;
        const opts = (typeof options === "object" && options !== null) ? options : {};
        const key = buildKey(texturePath, opts);
        const existing = entriesByKey.get(key);
        if (existing) return existing.texture;

        const canvas = document.createElement("canvas");
        canvas.width = 16;
        canvas.height = 16;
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
            frameCount: 1,
            frameTime: Math.max(1, (opts.frameTime | 0) || 1),
            interpolate: opts.interpolate === true,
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

            if (canvas.width !== fw || canvas.height !== fw) {
                canvas.width = fw;
                canvas.height = fw;
                if (entry.ctx) entry.ctx.imageSmoothingEnabled = false;
            }
            entry.img = img;
            entry.frameSize = fw;
            entry.frameCount = fCount;
            entry.ready = true;
            entry.lastDrawnFrame = -1;
            drawEntryFrame(entry);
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
        };
        img.src = texturePath;
        return texture;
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
                const texPath = animCfg.texture || facePaths[f] || cfg.textures?.all;
                if (!texPath) continue;

                const animTex = getOrCreateTexture(texPath, animCfg);
                if (!animTex) continue;

                mat.map = animTex;
                if (cfg.geometryType === "fire" || animCfg.doubleSide === true) {
                    mat.side = THREE.DoubleSide;
                }
                if (cfg.alphaCutout === true) {
                    mat.alphaTest = 0.5;
                    mat.transparent = false;
                    mat.depthWrite = true;
                }
                mat.needsUpdate = true;
            }
        }
    }

    /**
     * 20 TPS ごとに全登録テクスチャのフレームを進める
     */
    function tick() {
        tickCounter++;
        if (entriesByKey.size === 0) return;
        for (const entry of entriesByKey.values()) {
            if (entry.ready && entry.frameCount > 1) {
                drawEntryFrame(entry);
            }
        }
    }

    return {
        getOrCreateTexture,
        bindAllFromConfig,
        tick,
        get count() { return entriesByKey.size; }
    };
}