"use strict";
import {
    SOUND_BASE_PATH,
    SOUND_EXTENSION,
    SOUND_CATEGORIES,
    SOUND_EVENTS,
    MOB_SOUND_MAP,
    resolveBlockSoundType
} from './sounds.js';

/* ======================================================
   【Java Edition 1.11 準拠 サウンド再生エンジン】(core/sound_engine.js)
   - Web Audio API による実 .ogg オンデマンド読込＆デコードキャッシュ
   - 3D 距離減衰・ステレオパン・同時発音数制限・連打間引き
   - レコード (sounds/records/) ストリーミング再生対応（自作音源なし）
   ====================================================== */

const MAX_ACTIVE_VOICES = 32;
const DEFAULT_VOLUMES = Object.freeze({
    [SOUND_CATEGORIES.MASTER]: 1.0,
    [SOUND_CATEGORIES.RECORDS]: 1.0,
    [SOUND_CATEGORIES.WEATHER]: 1.0,
    [SOUND_CATEGORIES.BLOCK]: 1.0,
    [SOUND_CATEGORIES.HOSTILE]: 1.0,
    [SOUND_CATEGORIES.NEUTRAL]: 1.0,
    [SOUND_CATEGORIES.PLAYER]: 1.0,
    [SOUND_CATEGORIES.AMBIENT]: 1.0,
    [SOUND_CATEGORIES.UI]: 1.0
});

export function createSoundEngine(deps = {}) {
    const {
        basePath = SOUND_BASE_PATH,
        extension = SOUND_EXTENSION,
        getListenerPosition = () => null,
        getListenerYaw = () => 0,
        getIsPaused = () => false
    } = deps;

    let audioCtx = null;
    let masterGain = null;
    let unlocked = false;
    let activeVoices = 0;

    const categoryGains = new Map();
    const volumes = { ...DEFAULT_VOLUMES };

    // Map<relPath, AudioBuffer | null>（null は読み込み不可・再試行抑止）
    const bufferCache = new Map();
    const inflightLoads = new Map();
    const lastPlayedAt = new Map();

    // レコードストリーミング再生状態 (ジュークボックス用)
    let recordAudio = null;
    let recordPos = null;
    let recordEventId = null;

    function clamp01(v) {
        if (!Number.isFinite(v)) return 1.0;
        return v < 0 ? 0 : (v > 1 ? 1 : v);
    }

    function buildUrl(relPath) {
        const cleanBase = String(basePath || "sounds").replace(/\/+$/, "");
        const cleanRel = String(relPath || "").replace(/^\/+/, "");
        const hasExt = /\.[a-z0-9]{2,5}$/i.test(cleanRel);
        return `${cleanBase}/${cleanRel}${hasExt ? "" : extension}`;
    }

    function ensureAudioContext() {
        if (audioCtx) return audioCtx;
        const Ctx = (typeof window !== "undefined") && (window.AudioContext || window.webkitAudioContext);
        if (!Ctx) return null;
        try {
            audioCtx = new Ctx();
            masterGain = audioCtx.createGain();
            masterGain.gain.value = volumes[SOUND_CATEGORIES.MASTER];
            masterGain.connect(audioCtx.destination);

            for (const cat of Object.values(SOUND_CATEGORIES)) {
                if (cat === SOUND_CATEGORIES.MASTER) continue;
                const g = audioCtx.createGain();
                g.gain.value = volumes[cat] ?? 1.0;
                g.connect(masterGain);
                categoryGains.set(cat, g);
            }
        } catch (_) {
            audioCtx = null;
            return null;
        }
        return audioCtx;
    }

    function unlockAudio() {
        const ctx = ensureAudioContext();
        if (!ctx) return;
        if (ctx.state === "suspended") {
            ctx.resume().then(() => {
                unlocked = true;
            }).catch(() => { });
        } else {
            unlocked = true;
        }
    }

    // 初回ユーザー操作で Web Audio API を自動解錠 ＋ タブ非表示時の省電力サスペンド
    if (typeof window !== "undefined") {
        const onFirstGesture = () => {
            unlockAudio();
            if (unlocked) {
                window.removeEventListener("pointerdown", onFirstGesture, true);
                window.removeEventListener("keydown", onFirstGesture, true);
                window.removeEventListener("touchstart", onFirstGesture, true);
            }
        };
        window.addEventListener("pointerdown", onFirstGesture, true);
        window.addEventListener("keydown", onFirstGesture, true);
        window.addEventListener("touchstart", onFirstGesture, true);

        if (typeof document !== "undefined") {
            document.addEventListener("visibilitychange", () => {
                if (!audioCtx) return;
                if (document.hidden) {
                    if (audioCtx.state === "running") audioCtx.suspend().catch(() => { });
                    if (recordAudio && !recordAudio.paused) recordAudio.pause();
                } else if (unlocked) {
                    if (audioCtx.state === "suspended") audioCtx.resume().catch(() => { });
                    updateStreamingAudio();
                }
            });
        }
    }

    function getCategoryGainNode(category) {
        if (!audioCtx) return null;
        return categoryGains.get(category) || masterGain;
    }

    function setVolume(category, value) {
        const v = clamp01(value);
        volumes[category] = v;

        if (category === SOUND_CATEGORIES.MASTER) {
            if (masterGain && audioCtx) {
                masterGain.gain.setValueAtTime(v, audioCtx.currentTime);
            }
        } else {
            const node = categoryGains.get(category);
            if (node && audioCtx) {
                node.gain.setValueAtTime(v, audioCtx.currentTime);
            }
        }

        if (category === SOUND_CATEGORIES.MASTER || category === SOUND_CATEGORIES.RECORDS) {
            updateStreamingAudio();
        }
    }

    function getVolume(category) {
        return volumes[category] ?? 1.0;
    }

    function getAllVolumes() {
        return { ...volumes };
    }

    function setAllVolumes(map) {
        if (!map || typeof map !== "object") return;
        for (const [k, v] of Object.entries(map)) {
            if (k in volumes) setVolume(k, v);
        }
    }

    function loadBuffer(relPath) {
        if (!relPath) return Promise.resolve(null);
        if (bufferCache.has(relPath)) return Promise.resolve(bufferCache.get(relPath));
        if (inflightLoads.has(relPath)) return inflightLoads.get(relPath);

        const ctx = ensureAudioContext();
        if (!ctx) return Promise.resolve(null);

        const url = buildUrl(relPath);
        const promise = fetch(url)
            .then((res) => {
                if (!res.ok) return null;
                return res.arrayBuffer();
            })
            .then((arrBuf) => {
                if (!arrBuf || arrBuf.byteLength === 0) return null;
                return ctx.decodeAudioData(arrBuf).catch(() => null);
            })
            .then((decoded) => {
                bufferCache.set(relPath, decoded || null);
                return decoded || null;
            })
            .catch(() => {
                bufferCache.set(relPath, null);
                return null;
            })
            .finally(() => {
                inflightLoads.delete(relPath);
            });

        inflightLoads.set(relPath, promise);
        return promise;
    }

    function pickCandidatePath(list) {
        if (!Array.isArray(list) || list.length === 0) return null;
        let available = null;
        for (let i = 0; i < list.length; i++) {
            const p = list[i];
            if (bufferCache.has(p) && bufferCache.get(p) === null) continue;
            if (!available) available = [];
            available.push(p);
        }
        if (!available || available.length === 0) return null;
        return available[(Math.random() * available.length) | 0];
    }

    async function resolveAudioBuffer(def) {
        const primary = pickCandidatePath(def.sounds);
        if (primary) {
            const buf = await loadBuffer(primary);
            if (buf) return buf;
        }
        if (Array.isArray(def.fallbacks) && def.fallbacks.length > 0) {
            const fb = pickCandidatePath(def.fallbacks);
            if (fb) {
                const buf = await loadBuffer(fb);
                if (buf) return buf;
            }
        }
        return null;
    }

    function computeSpatial(x, y, z, maxDistance) {
        const listener = getListenerPosition();
        if (!listener || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
            return { attenuation: 1.0, pan: 0.0, audible: true };
        }
        const dx = x - listener.x;
        const dy = y - listener.y;
        const dz = z - listener.z;
        const dist = Math.hypot(dx, dy, dz);
        const maxD = Math.max(4, maxDistance || 16);
        if (dist >= maxD) {
            return { attenuation: 0.0, pan: 0.0, audible: false };
        }
        const attenuation = Math.max(0.0, 1.0 - dist / maxD);
        let pan = 0.0;
        if (dist > 0.25) {
            const yaw = getListenerYaw();
            const rightX = Math.cos(yaw);
            const rightZ = -Math.sin(yaw);
            pan = (dx * rightX + dz * rightZ) / dist;
            if (pan < -0.9) pan = -0.9;
            else if (pan > 0.9) pan = 0.9;
        }
        return { attenuation, pan, audible: true };
    }

    /**
     * サウンドイベントを再生する
     * @param {string} eventId - SOUND_EVENTS のキー（例: "block.stone.break"）
     * @param {object} [opts] - { x, y, z, volume, pitch, pitchJitter, maxDistance, minIntervalMs }
     */
    function play(eventId, opts = null) {
        const def = SOUND_EVENTS[eventId];
        if (!def || def.stream) return false;

        const isUiSound = def.category === SOUND_CATEGORIES.UI;
        if (!isUiSound && getIsPaused()) return false;

        const masterVol = volumes[SOUND_CATEGORIES.MASTER];
        const catVol = volumes[def.category] ?? 1.0;
        if (masterVol <= 0.001 || catVol <= 0.001) return false;

        const ctx = ensureAudioContext();
        if (!ctx || ctx.state === "suspended") return false;
        if (activeVoices >= MAX_ACTIVE_VOICES) return false;

        const minInterval = (opts && Number.isFinite(opts.minIntervalMs)) ? opts.minIntervalMs : 25;
        if (minInterval > 0) {
            const nowMs = performance.now();
            const prev = lastPlayedAt.get(eventId) || 0;
            if ((nowMs - prev) < minInterval) return false;
            lastPlayedAt.set(eventId, nowMs);
        }

        const baseVol = (opts && Number.isFinite(opts.volume)) ? opts.volume : def.volume;
        const hasPos = !!(opts && Number.isFinite(opts.x) && Number.isFinite(opts.y) && Number.isFinite(opts.z));
        const defMaxDist = (opts && Number.isFinite(opts.maxDistance)) ? opts.maxDistance : def.maxDistance;
        // Java Edition SoundManager 準拠: volume > 1.0 は減衰距離を 16 * volume へ拡張し、実効ゲインは 1.0 上限
        const maxDist = baseVol > 1.0 ? Math.max(defMaxDist || 16, 16 * baseVol) : defMaxDist;
        const spatial = hasPos
            ? computeSpatial(opts.x, opts.y, opts.z, maxDist)
            : { attenuation: 1.0, pan: 0.0, audible: true };
        if (!spatial.audible || spatial.attenuation <= 0.005) return false;

        const finalGain = Math.min(1.0, Math.max(0.0, Math.min(1.0, baseVol) * spatial.attenuation));
        if (finalGain <= 0.005) return false;

        const basePitch = (opts && Number.isFinite(opts.pitch)) ? opts.pitch : def.pitch;
        const jitter = (opts && Number.isFinite(opts.pitchJitter)) ? opts.pitchJitter : def.pitchJitter;
        // Java Edition 準拠: (rand - rand) の三角分布ランダムピッチ＋[0.5, 2.0] クランプ
        const pitchRate = Math.max(0.5, Math.min(2.0, basePitch + (Math.random() - Math.random()) * jitter));

        const startBuffer = (buffer) => {
            if (!buffer || !audioCtx || audioCtx.state !== "running") return;
            if (!isUiSound && getIsPaused()) return;
            if (activeVoices >= MAX_ACTIVE_VOICES) return;
            try {
                const src = audioCtx.createBufferSource();
                src.buffer = buffer;
                src.playbackRate.value = pitchRate;

                const gainNode = audioCtx.createGain();
                gainNode.gain.value = finalGain;

                const dest = getCategoryGainNode(def.category);
                if (hasPos && Math.abs(spatial.pan) > 0.02 && typeof audioCtx.createStereoPanner === "function") {
                    const panner = audioCtx.createStereoPanner();
                    panner.pan.value = spatial.pan;
                    src.connect(gainNode);
                    gainNode.connect(panner);
                    panner.connect(dest);
                } else {
                    src.connect(gainNode);
                    gainNode.connect(dest);
                }

                activeVoices++;
                src.onended = () => {
                    activeVoices = Math.max(0, activeVoices - 1);
                };
                src.start(0);
            } catch (_) { }
        };

        const cachedPrimary = pickCandidatePath(def.sounds);
        if (cachedPrimary && bufferCache.has(cachedPrimary)) {
            const buf = bufferCache.get(cachedPrimary);
            if (buf) {
                startBuffer(buf);
                return true;
            }
        }

        resolveAudioBuffer(def).then(startBuffer);
        return true;
    }

    /**
     * ブロック材質に応じた破壊・設置・足音・採掘ヒット音を再生
     * @param {object} blockCfg - getBlockConfiguration(id) の結果
     * @param {"break"|"place"|"step"|"hit"} action
     */
    function playBlockSound(blockCfg, action, x, y, z) {
        if (!blockCfg) return false;
        const st = resolveBlockSoundType(blockCfg);
        const eventId = (action === "fall") ? st.step : (st[action] || st.break);
        if (!eventId) return false;

        // Java Edition 1.11 SoundType 準拠のアクション別音量・ピッチ補正
        let volScale = st.volume;
        let pitchScale = st.pitch;
        if (action === "break" || action === "place") {
            volScale = (st.volume + 1.0) * 0.5;
            pitchScale = st.pitch * 0.8;
        } else if (action === "hit") {
            volScale = (st.volume + 1.0) * 0.125;
            pitchScale = st.pitch * 0.5;
        } else if (action === "step") {
            volScale = st.volume * 0.15;
        } else if (action === "fall") {
            volScale = st.volume * 0.5;
            pitchScale = st.pitch * 0.75;
        }

        return play(eventId, {
            x, y, z,
            volume: volScale,
            pitch: pitchScale,
            minIntervalMs: action === "hit" ? 180 : (action === "step" ? 220 : 20)
        });
    }

    /**
     * モブの鳴き声・被弾・死亡・足音を再生
     */
    function playMobSound(mobType, action, x, y, z, extra = null) {
        const cleanType = String(mobType || "").replace(/^minecraft:/i, "").toLowerCase();
        const entry = MOB_SOUND_MAP[cleanType];
        if (!entry || !entry[action]) return false;
        return play(entry[action], {
            x, y, z,
            minIntervalMs: action === "step" ? 240 : 40,
            ...extra
        });
    }

    /**
     * 音符ブロック (sounds/note/ の実 .ogg) を Java 1.11 準拠ピッチで再生
     */
    function playNoteSound(instrument, note, x, y, z) {
        const eventMap = {
            harp: "block.note.harp",
            basedrum: "block.note.basedrum",
            snare: "block.note.snare",
            hat: "block.note.hat",
            bass: "block.note.bass",
            pling: "block.note.pling"
        };
        const eventId = eventMap[instrument] || "block.note.harp";
        const pitch = Math.pow(2, ((note | 0) - 12) / 12);
        return play(eventId, {
            x, y, z,
            volume: 0.9,
            pitch,
            pitchJitter: 0.0,
            maxDistance: 48,
            minIntervalMs: 0
        });
    }

    // --- ジュークボックス用レコード再生 (sounds/records/*.ogg) ---
    function stopRecord() {
        if (recordAudio) {
            try {
                recordAudio.pause();
                recordAudio.src = "";
            } catch (_) { }
            recordAudio = null;
        }
        recordPos = null;
        recordEventId = null;
    }

    function playRecord(eventId, x, y, z) {
        const def = SOUND_EVENTS[eventId];
        if (!def || !def.stream || !Array.isArray(def.sounds) || def.sounds.length === 0) return false;

        stopRecord();
        const audio = new Audio(buildUrl(def.sounds[0]));
        audio.preload = "auto";
        recordAudio = audio;
        recordEventId = eventId;
        recordPos = (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z))
            ? { x, y, z }
            : null;

        updateStreamingAudio();
        audio.addEventListener("ended", () => {
            if (recordAudio === audio) stopRecord();
        });
        audio.addEventListener("error", () => {
            if (recordAudio === audio) stopRecord();
        });
        audio.play().catch(() => { });
        return true;
    }

    function updateStreamingAudio() {
        if (!recordAudio) return;
        if (getIsPaused()) {
            if (!recordAudio.paused) recordAudio.pause();
            return;
        }
        const def = recordEventId ? SOUND_EVENTS[recordEventId] : null;
        const baseVol = def ? def.volume : 0.7;
        const spatial = recordPos
            ? computeSpatial(recordPos.x, recordPos.y, recordPos.z, 64)
            : { attenuation: 1.0, audible: true };
        const vol = clamp01(
            baseVol *
            volumes[SOUND_CATEGORIES.MASTER] *
            volumes[SOUND_CATEGORIES.RECORDS] *
            spatial.attenuation
        );
        recordAudio.volume = vol;
        if (vol <= 0.001) {
            if (!recordAudio.paused) recordAudio.pause();
        } else if (recordAudio.paused && unlocked) {
            recordAudio.play().catch(() => { });
        }
    }

    /**
     * よく使う効果音をゲーム開始時に先読みする（初回操作時の無音遅延を防止）
     */
    function preloadCommonSounds() {
        const hotEvents = [
            "block.stone.break",
            "block.wood.break",
            "block.grass.break",
            "block.gravel.break",
            "block.sand.break",
            "block.stone.step",
            "block.grass.step",
            "entity.item.pickup",
            "entity.player.hurt",
            "ui.button.click"
        ];
        for (let i = 0; i < hotEvents.length; i++) {
            const def = SOUND_EVENTS[hotEvents[i]];
            if (!def || !Array.isArray(def.sounds)) continue;
            for (let j = 0; j < def.sounds.length; j++) {
                loadBuffer(def.sounds[j]);
            }
        }
    }

    return {
        unlock: unlockAudio,
        play,
        playBlockSound,
        playMobSound,
        playNoteSound,
        playRecord,
        stopRecord,
        updateStreamingAudio,
        setVolume,
        getVolume,
        getAllVolumes,
        setAllVolumes,
        preloadCommonSounds,
        getActiveVoices: () => activeVoices,
        getCachedCount: () => bufferCache.size
    };
}