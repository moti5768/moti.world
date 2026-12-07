"use strict";
import * as THREE from '../build/three.module.js';

/* ======================================================
   【天候システム】(world/weather_system.js)
   - Java Edition 準拠の晴れ / 雨 / 雷雨ステートマシン＆滑らかな強度補間
   - textures/environment/weather.png 上部雨スジの自動切り抜き＋雪片描画
   - バイオーム・高度気温による雨／雪／乾燥の列単位出し分け＆屋根遮蔽
   - 雷雨時の稲妻ボルト＆空フラッシュ、雨による消火・飛沫、降雪時の自然積雪
   ====================================================== */

const RAIN_RADIUS = 10; // Java Edition Fancy 準拠: 21x21 列
const RAIN_SPAN = RAIN_RADIUS * 2 + 1;
const MAX_COLUMNS = RAIN_SPAN * RAIN_SPAN;
const MAX_VERTS = MAX_COLUMNS * 4;
const MAX_INDICES = MAX_COLUMNS * 6;
const COLUMN_HALF_HEIGHT = 10; // Java Edition LevelRenderer#renderSnowAndRain 準拠: 上下 ±10
const RAIN_TEX_PATH = "textures/environment/rain.png";
const SNOW_TEX_PATH = "textures/environment/snow.png";

// Java Edition LevelRenderer の rainSizeX / rainSizeZ 準拠（カメラ方向へ直交する接線ビルボード）
const RAIN_SIZE_X = new Float32Array(MAX_COLUMNS);
const RAIN_SIZE_Z = new Float32Array(MAX_COLUMNS);
for (let dz = -RAIN_RADIUS, idx = 0; dz <= RAIN_RADIUS; dz++) {
    for (let dx = -RAIN_RADIUS; dx <= RAIN_RADIUS; dx++, idx++) {
        const dist = Math.hypot(dx, dz);
        if (dist > 0) {
            RAIN_SIZE_X[idx] = (-dz / dist) * 0.5;
            RAIN_SIZE_Z[idx] = (dx / dist) * 0.5;
        }
    }
}

// Java Edition 準拠の天候持続時間 (ticks, 20 TPS)
const CLEAR_MIN_TICKS = 12000;
const CLEAR_RANGE_TICKS = 168000;
const RAIN_MIN_TICKS = 12000;
const RAIN_RANGE_TICKS = 12000;
const THUNDER_CLEAR_MIN_TICKS = 12000;
const THUNDER_CLEAR_RANGE_TICKS = 168000;
const THUNDER_MIN_TICKS = 3600;
const THUNDER_RANGE_TICKS = 12000;

function randInt(min, range) {
    return (min + Math.floor(Math.random() * range)) | 0;
}

function hashColRand(wx, wz, salt) {
    let h = Math.imul(wx | 0, 374761393) ^ Math.imul(wz | 0, 668265263) ^ Math.imul(salt | 0, 2246822519);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

// 雪の自然な風揺らぎ用の軽量近似ガウス分布 (-1..+1 中心)
function hashColGaussian(wx, wz, salt) {
    return (hashColRand(wx, wz, salt) + hashColRand(wx, wz, salt + 17) + hashColRand(wx, wz, salt + 31) - 1.5) * 0.85;
}

// Java Edition LightningBoltRenderer 準拠定数
// 1落雷 = 4重グロー層 × (幹8区間 + 枝1の3区間 + 枝2の3区間 = 14区間) × 4側面クワッド = 224クワッド
const MAX_ACTIVE_BOLTS = 4;
const QUADS_PER_BOLT = 4 * 14 * 4;
const MAX_BOLT_QUADS = MAX_ACTIVE_BOLTS * QUADS_PER_BOLT;
const MAX_BOLT_VERTS = MAX_BOLT_QUADS * 4;
const MAX_BOLT_INDICES = MAX_BOLT_QUADS * 6;
const BOLT_SEG_HEIGHT = 16.0; // Java Edition 準拠: 8区間 × 16ブロック = 高さ128ブロック

function createBoltPrng(seed) {
    let s = (seed | 0) || 1;
    return {
        nextInt(bound) {
            s = (Math.imul(s, 1664525) + 1013904223) | 0;
            return ((s >>> 8) % bound) | 0;
        }
    };
}

/**
 * Java Edition 準拠の rain.png / snow.png (64x256) を読み込む
 * - 透過PNGであればピクセル無改変でそのまま使用
 * - 不透明PNG（黒背景の雪 / 白背景の雨）だった場合のみ背景色を自動透明化
 */
function loadJavaWeatherTexture(path, fallbackBgMode, onLoaded) {
    const img = new Image();
    img.onload = () => {
        const w = img.naturalWidth || img.width || 64;
        const h = img.naturalHeight || img.height || 256;

        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(img, 0, 0, w, h);

        const imgData = ctx.getImageData(0, 0, w, h);
        const data = imgData.data;

        let hasTransparency = false;
        for (let i = 3, len = data.length; i < len; i += 4) {
            if (data[i] < 250) {
                hasTransparency = true;
                break;
            }
        }

        if (!hasTransparency) {
            if (fallbackBgMode === "black") {
                for (let i = 0, len = data.length; i < len; i += 4) {
                    const maxCh = Math.max(data[i], data[i + 1], data[i + 2]);
                    if (maxCh <= 8) {
                        data[i] = 255;
                        data[i + 1] = 255;
                        data[i + 2] = 255;
                        data[i + 3] = 0;
                    } else {
                        data[i] = 255;
                        data[i + 1] = 255;
                        data[i + 2] = 255;
                        data[i + 3] = maxCh;
                    }
                }
            } else if (fallbackBgMode === "white") {
                for (let i = 0, len = data.length; i < len; i += 4) {
                    const r = data[i], g = data[i + 1], b = data[i + 2];
                    const minCh = Math.min(r, g, b);
                    if (minCh >= 242) {
                        data[i + 3] = 0;
                    } else {
                        data[i + 3] = Math.min(255, Math.round((255 - minCh) * 1.4));
                    }
                }
            }
            ctx.putImageData(imgData, 0, 0);
        }

        const tex = new THREE.CanvasTexture(canvas);
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.RepeatWrapping;
        tex.magFilter = THREE.NearestFilter;
        tex.minFilter = THREE.NearestFilter;
        tex.generateMipmaps = false;
        tex.needsUpdate = true;
        onLoaded(tex);
    };
    img.onerror = () => {
        console.warn(`[WeatherSystem] ${path} の読み込みに失敗しました`);
    };
    img.src = path;
}

export function createWeatherSystem(deps) {
    const {
        scene,
        chunkHeight = 256,
        blockTypes,
        getPlayerPosition,
        getBiomeAt,
        getPrecipitationAt,
        getRainBlockingTopY,
        getWorldRawLoaded,
        getWorldLightCell = null,
        setWorldBlock,
        isOpaqueBlock,
        isLeavesBlock,
        setBlockStateProp,
        packRawBlock,
        getRawBlockId,
        getRawLocalState = null,
        spawnEffectParticle,
        getSkyLightFactor = () => 1.0,
        onLightningStrike = null,
        addChatMessage = null
    } = deps;

    // --- 天候ステート ---
    let isRaining = false;
    let isThundering = false;
    let rainTime = randInt(CLEAR_MIN_TICKS, CLEAR_RANGE_TICKS);
    let thunderTime = randInt(THUNDER_CLEAR_MIN_TICKS, THUNDER_CLEAR_RANGE_TICKS);
    let rainLevel = 0.0;
    let prevRainLevel = 0.0;
    let thunderLevel = 0.0;
    let prevThunderLevel = 0.0;
    let skyFlashTicks = 0;
    let prevSkyFlashTicks = 0;

    // ゼロGC 返却オブジェクト
    const _skyStateOut = { rainLevel: 0, thunderLevel: 0, flashLevel: 0 };

    // --- 描画リソース ---
    let initialized = false;
    let rainTexture = null;
    let snowTexture = null;
    let rainMesh = null;
    let snowMesh = null;
    let rainMat = null;
    let snowMat = null;
    let rainGeo = null;
    let snowGeo = null;
    let boltMesh = null;
    let boltGeo = null;
    let boltMat = null;
    const activeBolts = [];
    let boltDirty = false;
    const boltPos = new Float32Array(MAX_BOLT_VERTS * 3);
    const boltIndices = new Uint16Array(MAX_BOLT_INDICES);
    for (let q = 0; q < MAX_BOLT_QUADS; q++) {
        const v = q * 4;
        const i = q * 6;
        boltIndices[i] = v;
        boltIndices[i + 1] = v + 1;
        boltIndices[i + 2] = v + 2;
        boltIndices[i + 3] = v;
        boltIndices[i + 4] = v + 2;
        boltIndices[i + 5] = v + 3;
    }
    const _boltTrunkX = new Float32Array(8);
    const _boltTrunkZ = new Float32Array(8);

    const rainPos = new Float32Array(MAX_VERTS * 3);
    const rainUv = new Float32Array(MAX_VERTS * 2);
    const rainCol = new Float32Array(MAX_VERTS * 3);
    const rainAlpha = new Float32Array(MAX_VERTS);
    const rainScroll = new Float32Array(MAX_VERTS * 4);
    const snowPos = new Float32Array(MAX_VERTS * 3);
    const snowUv = new Float32Array(MAX_VERTS * 2);
    const snowCol = new Float32Array(MAX_VERTS * 3);
    const snowAlpha = new Float32Array(MAX_VERTS);
    const snowScroll = new Float32Array(MAX_VERTS * 4);
    const sharedIndices = new Uint16Array(MAX_INDICES);
    for (let q = 0; q < MAX_COLUMNS; q++) {
        const v = q * 4;
        const i = q * 6;
        sharedIndices[i] = v;
        sharedIndices[i + 1] = v + 1;
        sharedIndices[i + 2] = v + 2;
        sharedIndices[i + 3] = v;
        sharedIndices[i + 4] = v + 2;
        sharedIndices[i + 5] = v + 3;
    }

    // GPU スクロール共有 Uniform（静止中の毎フレーム CPU 再構築＆GPU 転送をゼロ化）
    const _uWeatherTicks = { value: 0.0 };
    const _uRainLevel = { value: 0.0 };
    let _cacheOriginX = 0x7FFFFFFF;
    let _cacheOriginY = 0x7FFFFFFF;
    let _cacheOriginZ = 0x7FFFFFFF;
    let _cacheAgeSec = 99;
    let _animTimeSec = 0;
    let _rainQuadCount = 0;
    let _snowQuadCount = 0;

    // 64x64 列の屋根高度＆バイオームキャッシュ（描画＋毎tick判定＋モブ雨判定で共用）
    const COL_CACHE_MASK = 63;
    const COL_CACHE_SIZE = 4096;
    const COL_CACHE_TTL_TICKS = 16; // 20 TPS = 0.8 秒
    const _colCacheX = new Int32Array(COL_CACHE_SIZE).fill(0x7FFFFFFF);
    const _colCacheZ = new Int32Array(COL_CACHE_SIZE);
    const _colCacheTopY = new Int16Array(COL_CACHE_SIZE);
    const _colCacheTick = new Int32Array(COL_CACHE_SIZE);
    const _colCacheBiome = new Array(COL_CACHE_SIZE).fill(null);
    const _colLookupOut = { topY: 0, biome: null };
    let _weatherTickCounter = 0;

    function invalidateColumnCache(wx, wz) {
        const bx = wx | 0;
        const bz = wz | 0;
        const slot = ((bx & COL_CACHE_MASK) << 6) | (bz & COL_CACHE_MASK);
        if (_colCacheX[slot] === bx && _colCacheZ[slot] === bz) {
            _colCacheX[slot] = 0x7FFFFFFF;
        }
    }

    function getCachedColumnInfo(wx, wz) {
        const bx = wx | 0;
        const bz = wz | 0;
        const slot = ((bx & COL_CACHE_MASK) << 6) | (bz & COL_CACHE_MASK);
        if (
            _colCacheX[slot] === bx &&
            _colCacheZ[slot] === bz &&
            (_weatherTickCounter - _colCacheTick[slot]) < COL_CACHE_TTL_TICKS
        ) {
            _colLookupOut.topY = _colCacheTopY[slot];
            _colLookupOut.biome = _colCacheBiome[slot];
            return _colLookupOut;
        }
        const topY = getRainBlockingTopY(bx, bz);
        const biome = getBiomeAt(bx, bz);
        _colCacheX[slot] = bx;
        _colCacheZ[slot] = bz;
        _colCacheTopY[slot] = topY;
        _colCacheTick[slot] = _weatherTickCounter;
        _colCacheBiome[slot] = biome;
        _colLookupOut.topY = topY;
        _colLookupOut.biome = biome;
        return _colLookupOut;
    }

    function createWeatherMaterial(mapTex, cacheKey) {
        const mat = new THREE.MeshBasicMaterial({
            map: mapTex || null,
            color: 0xffffff,
            vertexColors: true,
            transparent: true,
            opacity: 1.0,
            depthWrite: false,
            depthTest: true,
            side: THREE.DoubleSide,
            fog: true
        });
        mat.customProgramCacheKey = () => cacheKey;
        mat.onBeforeCompile = (shader) => {
            shader.uniforms.uWeatherTicks = _uWeatherTicks;
            shader.uniforms.uRainLevel = _uRainLevel;
            shader.vertexShader = `
                uniform float uWeatherTicks;
                attribute float aAlpha;
                attribute vec4 aUvScroll;
                varying float vColAlpha;
                ${shader.vertexShader}
            `.replace(
                '#include <uv_vertex>',
                `#include <uv_vertex>
                #ifdef USE_UV
                    vUv += fract(aUvScroll.xy * uWeatherTicks + aUvScroll.zw);
                #endif`
            ).replace(
                '#include <begin_vertex>',
                `#include <begin_vertex>
                vColAlpha = aAlpha;`
            );
            shader.fragmentShader = `
                uniform float uRainLevel;
                varying float vColAlpha;
                ${shader.fragmentShader}
            `.replace(
                '#include <dithering_fragment>',
                `gl_FragColor.a *= vColAlpha * uRainLevel;
                if (gl_FragColor.a <= 0.004) discard;
                #include <dithering_fragment>`
            );
        };
        return mat;
    }

    function init() {
        if (initialized) return;
        initialized = true;

        loadJavaWeatherTexture(RAIN_TEX_PATH, "white", (tex) => {
            rainTexture = tex;
            if (rainMat) {
                rainMat.map = rainTexture;
                rainMat.needsUpdate = true;
            }
        });

        loadJavaWeatherTexture(SNOW_TEX_PATH, "black", (tex) => {
            snowTexture = tex;
            if (snowMat) {
                snowMat.map = snowTexture;
                snowMat.needsUpdate = true;
            }
        });

        // 雨メッシュ
        rainGeo = new THREE.BufferGeometry();
        rainGeo.setAttribute("position", new THREE.BufferAttribute(rainPos, 3));
        rainGeo.setAttribute("uv", new THREE.BufferAttribute(rainUv, 2));
        rainGeo.setAttribute("color", new THREE.BufferAttribute(rainCol, 3));
        rainGeo.setAttribute("aAlpha", new THREE.BufferAttribute(rainAlpha, 1));
        rainGeo.setAttribute("aUvScroll", new THREE.BufferAttribute(rainScroll, 4));
        rainGeo.setIndex(new THREE.BufferAttribute(sharedIndices, 1));
        rainGeo.setDrawRange(0, 0);

        rainMat = createWeatherMaterial(null, "mc_weather_rain_v3");
        rainMesh = new THREE.Mesh(rainGeo, rainMat);
        rainMesh.renderOrder = 12;
        rainMesh.frustumCulled = false;
        rainMesh.visible = false;
        scene.add(rainMesh);

        // 雪メッシュ
        snowGeo = new THREE.BufferGeometry();
        snowGeo.setAttribute("position", new THREE.BufferAttribute(snowPos, 3));
        snowGeo.setAttribute("uv", new THREE.BufferAttribute(snowUv, 2));
        snowGeo.setAttribute("color", new THREE.BufferAttribute(snowCol, 3));
        snowGeo.setAttribute("aAlpha", new THREE.BufferAttribute(snowAlpha, 1));
        snowGeo.setAttribute("aUvScroll", new THREE.BufferAttribute(snowScroll, 4));
        snowGeo.setIndex(new THREE.BufferAttribute(sharedIndices, 1));
        snowGeo.setDrawRange(0, 0);

        snowMat = createWeatherMaterial(null, "mc_weather_snow_v3");
        snowMesh = new THREE.Mesh(snowGeo, snowMat);
        snowMesh.renderOrder = 12;
        snowMesh.frustumCulled = false;
        snowMesh.visible = false;
        scene.add(snowMesh);

        // Java Edition LightningBoltRenderer 準拠: テクスチャなし・RGBA(0.45, 0.45, 0.5, 0.3)・4重加算ブレンド単一メッシュ
        boltGeo = new THREE.BufferGeometry();
        boltGeo.setAttribute("position", new THREE.BufferAttribute(boltPos, 3));
        boltGeo.setIndex(new THREE.BufferAttribute(boltIndices, 1));
        boltGeo.setDrawRange(0, 0);

        boltMat = new THREE.MeshBasicMaterial({
            color: new THREE.Color(0.45, 0.45, 0.5),
            transparent: true,
            opacity: 0.3,
            depthWrite: false,
            depthTest: true,
            side: THREE.DoubleSide,
            blending: THREE.AdditiveBlending,
            fog: false
        });
        boltMesh = new THREE.Mesh(boltGeo, boltMat);
        boltMesh.renderOrder = 14;
        boltMesh.frustumCulled = false;
        boltMesh.visible = false;
        scene.add(boltMesh);
    }

    function clearLightningVisual() {
        activeBolts.length = 0;
        boltDirty = false;
        if (boltGeo) boltGeo.setDrawRange(0, 0);
        if (boltMesh) boltMesh.visible = false;
    }

    /**
     * Java Edition LightningBolt#spawnFire 準拠: 着弾点と周辺へ最大 4 回炎を配置（雨で自然消火される）
     */
    function spawnLightningFire(wx, wy, wz) {
        const FIRE = blockTypes.FIRE;
        if (!FIRE) return;

        const tryIgnite = (bx, by, bz) => {
            if (by <= 0 || by >= chunkHeight) return;
            if (getWorldRawLoaded(bx, by, bz) !== 0) return;
            const belowRaw = getWorldRawLoaded(bx, by - 1, bz);
            if (belowRaw <= 0) return;
            if (isOpaqueBlock[getRawBlockId(belowRaw)] === 1) {
                setWorldBlock(bx, by, bz, FIRE, { persist: false });
            }
        };

        tryIgnite(wx, wy, wz);
        for (let i = 0; i < 4; i++) {
            const fx = wx + ((Math.random() * 3) | 0) - 1;
            const fy = wy + ((Math.random() * 3) | 0) - 1;
            const fz = wz + ((Math.random() * 3) | 0) - 1;
            tryIgnite(fx, fy, fz);
        }
    }

    /**
     * Java Edition LightningBolt 準拠の落雷スポーン（life=2, flashes=1..3 でパチパチ形状変化）
     */
    function spawnLightningBolt(wx, wy, wz, causeFire = true) {
        if (activeBolts.length >= MAX_ACTIVE_BOLTS) {
            activeBolts.shift();
        }
        activeBolts.push({
            x: wx + 0.5,
            y: wy,
            z: wz + 0.5,
            seed: ((Math.random() * 0x7FFFFFFF) | 0) || 1,
            life: 2,
            flashes: 1 + ((Math.random() * 3) | 0)
        });
        skyFlashTicks = 2; // Java Edition ClientLevel#setSkyFlashTime(2) 準拠
        boltDirty = true;
        if (causeFire) {
            spawnLightningFire(wx, wy, wz);
        }
        if (typeof onLightningStrike === "function") {
            onLightningStrike(wx, wy, wz);
        }
    }

    /**
     * Java Edition LightningBoltRenderer#render 完全準拠:
     * 4重レイヤー × (本幹8区間 + 枝2本×3区間) × 4側面クワッドを単一バッファへ直接構築
     */
    function rebuildLightningGeometry() {
        boltDirty = false;
        if (!boltGeo || !boltMesh) return;
        if (activeBolts.length === 0) {
            boltGeo.setDrawRange(0, 0);
            boltMesh.visible = false;
            return;
        }

        let posPtr = 0;
        let quadCount = 0;

        const pushQuad = (ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz) => {
            boltPos[posPtr++] = ax; boltPos[posPtr++] = ay; boltPos[posPtr++] = az;
            boltPos[posPtr++] = bx; boltPos[posPtr++] = by; boltPos[posPtr++] = bz;
            boltPos[posPtr++] = cx; boltPos[posPtr++] = cy; boltPos[posPtr++] = cz;
            boltPos[posPtr++] = dx; boltPos[posPtr++] = dy; boltPos[posPtr++] = dz;
            quadCount++;
        };

        for (let bIdx = 0; bIdx < activeBolts.length; bIdx++) {
            const bolt = activeBolts[bIdx];
            const bx = bolt.x;
            const by = bolt.y;
            const bz = bolt.z;

            // 1. 本幹8節のオフセット軌道を決定論PRNGで生成し、地表 (y=0) が厳密に (bx, by, bz) へ着地するよう補正
            const prng1 = createBoltPrng(bolt.seed);
            let f = 0.0;
            let g = 0.0;
            for (let i = 7; i >= 0; i--) {
                _boltTrunkX[i] = f;
                _boltTrunkZ[i] = g;
                f += prng1.nextInt(11) - 5;
                g += prng1.nextInt(11) - 5;
            }

            // 2. 4重グロー層 (layer=0..3) × 3ブランチ (branch=0:本幹, 1..2:枝分かれ)
            for (let layer = 0; layer < 4; layer++) {
                const prng2 = createBoltPrng(bolt.seed);
                const baseRadius = 0.1 + layer * 0.2;

                for (let branch = 0; branch < 3; branch++) {
                    const startSeg = branch > 0 ? (7 - branch) : 7;
                    const endSeg = branch > 0 ? (startSeg - 2) : 0;

                    let curX = _boltTrunkX[startSeg] - f;
                    let curZ = _boltTrunkZ[startSeg] - g;

                    for (let seg = startSeg; seg >= endSeg; seg--) {
                        const topX = curX;
                        const topZ = curZ;

                        if (branch === 0) {
                            curX += prng2.nextInt(11) - 5;
                            curZ += prng2.nextInt(11) - 5;
                        } else {
                            curX += prng2.nextInt(31) - 15;
                            curZ += prng2.nextInt(31) - 15;
                        }

                        // Java Edition 準拠: 本幹は上空へ行くほど太くなり、枝は細く一定幅
                        const radHigh = branch === 0 ? baseRadius * (seg * 0.1 + 1.0) : baseRadius;
                        const radLow = branch === 0 ? baseRadius * (Math.max(0, seg - 1) * 0.1 + 1.0) : baseRadius;

                        const yLow = by + seg * BOLT_SEG_HEIGHT;
                        const yHigh = yLow + BOLT_SEG_HEIGHT;

                        const lx0 = bx + curX - radLow, lx1 = bx + curX + radLow;
                        const lz0 = bz + curZ - radLow, lz1 = bz + curZ + radLow;
                        const hx0 = bx + topX - radHigh, hx1 = bx + topX + radHigh;
                        const hz0 = bz + topZ - radHigh, hz1 = bz + topZ + radHigh;

                        // 四角柱の4側面クワッド
                        pushQuad(lx0, yLow, lz0, lx1, yLow, lz0, hx1, yHigh, hz0, hx0, yHigh, hz0);
                        pushQuad(lx1, yLow, lz0, lx1, yLow, lz1, hx1, yHigh, hz1, hx1, yHigh, hz0);
                        pushQuad(lx1, yLow, lz1, lx0, yLow, lz1, hx0, yHigh, hz1, hx1, yHigh, hz1);
                        pushQuad(lx0, yLow, lz1, lx0, yLow, lz0, hx0, yHigh, hz0, hx0, yHigh, hz1);
                    }
                }
            }
        }

        boltGeo.attributes.position.needsUpdate = true;
        boltGeo.setDrawRange(0, quadCount * 6);
        boltMesh.visible = quadCount > 0;
    }

    function stepLightningBolts() {
        for (let i = activeBolts.length - 1; i >= 0; i--) {
            const bolt = activeBolts[i];
            bolt.life--;
            if (bolt.life < 0) {
                if (bolt.flashes === 0) {
                    activeBolts.splice(i, 1);
                    boltDirty = true;
                } else if (bolt.life < -(Math.floor(Math.random() * 10))) {
                    bolt.flashes--;
                    bolt.life = 1;
                    bolt.seed = ((Math.random() * 0x7FFFFFFF) | 0) || 1;
                    skyFlashTicks = 2;
                    boltDirty = true;
                }
            }
        }
    }

    function strikeLightning(wx, wy, wz) {
        let lx = wx, ly = wy, lz = wz;
        if (!Number.isFinite(lx) || !Number.isFinite(lz)) {
            const pPos = typeof getPlayerPosition === "function" ? getPlayerPosition() : null;
            if (!pPos) return false;
            lx = Math.floor(pPos.x + 12);
            lz = Math.floor(pPos.z + 12);
        } else {
            lx = Math.floor(lx);
            lz = Math.floor(lz);
        }
        if (!Number.isFinite(ly)) {
            ly = getRainBlockingTopY(lx, lz);
        } else {
            ly = Math.floor(ly);
        }
        spawnLightningBolt(lx, ly, lz, true);
        return true;
    }

    function reset() {
        isRaining = false;
        isThundering = false;
        rainTime = randInt(CLEAR_MIN_TICKS, CLEAR_RANGE_TICKS);
        thunderTime = randInt(THUNDER_CLEAR_MIN_TICKS, THUNDER_CLEAR_RANGE_TICKS);
        rainLevel = 0.0;
        prevRainLevel = 0.0;
        thunderLevel = 0.0;
        prevThunderLevel = 0.0;
        skyFlashTicks = 0;
        prevSkyFlashTicks = 0;
        _cacheOriginX = 0x7FFFFFFF;
        _cacheOriginY = 0x7FFFFFFF;
        _cacheOriginZ = 0x7FFFFFFF;
        _cacheAgeSec = 99;
        _animTimeSec = 0;
        _rainQuadCount = 0;
        _snowQuadCount = 0;
        _uRainLevel.value = 0.0;
        _weatherTickCounter = 0;
        _colCacheX.fill(0x7FFFFFFF);
        clearLightningVisual();
        if (rainMesh) rainMesh.visible = false;
        if (snowMesh) snowMesh.visible = false;
    }

    function setWeather(mode, durationTicks = null) {
        const m = String(mode || "clear").toLowerCase();
        if (m === "rain") {
            isRaining = true;
            isThundering = false;
            rainTime = Number.isInteger(durationTicks) && durationTicks > 0
                ? durationTicks
                : randInt(RAIN_MIN_TICKS, RAIN_RANGE_TICKS);
            thunderTime = randInt(THUNDER_CLEAR_MIN_TICKS, THUNDER_CLEAR_RANGE_TICKS);
        } else if (m === "thunder") {
            isRaining = true;
            isThundering = true;
            const dur = Number.isInteger(durationTicks) && durationTicks > 0
                ? durationTicks
                : randInt(THUNDER_MIN_TICKS, THUNDER_RANGE_TICKS);
            rainTime = dur;
            thunderTime = dur;
        } else {
            isRaining = false;
            isThundering = false;
            rainTime = Number.isInteger(durationTicks) && durationTicks > 0
                ? durationTicks
                : randInt(CLEAR_MIN_TICKS, CLEAR_RANGE_TICKS);
            thunderTime = randInt(THUNDER_CLEAR_MIN_TICKS, THUNDER_CLEAR_RANGE_TICKS);
            clearLightningVisual();
        }
    }

    function cycleWeather() {
        if (!isRaining) {
            setWeather("rain");
            if (addChatMessage) addChatMessage("天候を変更しました: 雨 / 雪 (Rain)", "#88ccff");
        } else if (!isThundering) {
            setWeather("thunder");
            if (addChatMessage) addChatMessage("天候を変更しました: 雷雨 (Thunder)", "#aaaaff");
        } else {
            setWeather("clear");
            if (addChatMessage) addChatMessage("天候を変更しました: 晴れ (Clear)", "#ffff88");
        }
    }

    function stepWeatherWorldEffects() {
        const pPos = typeof getPlayerPosition === "function" ? getPlayerPosition() : null;
        if (!pPos) return;

        const px = Math.floor(pPos.x);
        const pz = Math.floor(pPos.z);

        // 1. 雨の飛沫パーティクル（周囲の露出地表へ毎 tick 最大 2 粒・列キャッシュ共用）
        if (rainLevel > 0.25 && typeof spawnEffectParticle === "function") {
            for (let i = 0; i < 2; i++) {
                const wx = px + ((Math.random() * 17) | 0) - 8;
                const wz = pz + ((Math.random() * 17) | 0) - 8;
                const colInfo = getCachedColumnInfo(wx, wz);
                const topY = colInfo.topY;
                if (topY <= 1 || topY >= chunkHeight) continue;
                if (Math.abs(topY - pPos.y) > 16) continue;
                if (getPrecipitationAt(colInfo.biome, topY, wx, wz) !== "rain") continue;

                spawnEffectParticle(
                    "splash",
                    wx + Math.random(),
                    topY + 0.05,
                    wz + Math.random(),
                    0, 0.03, 0, 0.65
                );
            }
        }

        // 2. Java Edition ServerLevel#tickChunk 準拠: 毎 tick 1 列のみ消火＆自然積雪を軽量チェック
        const FIRE = blockTypes.FIRE;
        const SNOW_LAYER = blockTypes.SNOW_LAYER;
        {
            const wx = px + ((Math.random() * 33) | 0) - 16;
            const wz = pz + ((Math.random() * 33) | 0) - 16;
            const colInfo = getCachedColumnInfo(wx, wz);
            const topY = colInfo.topY;
            if (topY > 1 && topY < chunkHeight) {
                const precip = getPrecipitationAt(colInfo.biome, topY, wx, wz);

                if (precip === "rain" && FIRE) {
                    const aboveRaw = getWorldRawLoaded(wx, topY, wz);
                    if (aboveRaw > 0 && getRawBlockId(aboveRaw) === FIRE && Math.random() < 0.5) {
                        setWorldBlock(wx, topY, wz, blockTypes.SKY, { persist: false });
                        invalidateColumnCache(wx, wz);
                    }
                } else if (precip === "snow" && SNOW_LAYER && Math.random() < 0.035) {
                    const aboveRaw = getWorldRawLoaded(wx, topY, wz);
                    if (aboveRaw === 0) {
                        let tooBright = false;
                        if (typeof getWorldLightCell === "function") {
                            const lightCell = getWorldLightCell(wx, topY, wz);
                            if (lightCell >= 0 && (lightCell & 15) >= 10) tooBright = true;
                        }
                        if (!tooBright) {
                            const belowRaw = getWorldRawLoaded(wx, topY - 1, wz);
                            if (belowRaw > 0) {
                                const belowId = getRawBlockId(belowRaw);
                                if (isOpaqueBlock[belowId] === 1 || isLeavesBlock[belowId] === 1) {
                                    const snowRaw = packRawBlock(SNOW_LAYER, setBlockStateProp(SNOW_LAYER, 0, "layers", 1));
                                    // 下の GRASS の snowy=true は onNeighborChange で自動反映されるため 1 回のみ更新
                                    setWorldBlock(wx, topY, wz, snowRaw, { persist: false });
                                    invalidateColumnCache(wx, wz);
                                }
                            }
                        }
                    }
                }
            }
        }

        // 3. 雷雨時の自然落雷（Java Edition 準拠: 4重グロー稲妻＋空フラッシュ＋着弾点着火）
        if (isThundering && thunderLevel > 0.7 && activeBolts.length === 0 && Math.random() < 0.0045) {
            const angle = Math.random() * Math.PI * 2;
            const dist = 24 + Math.random() * 48;
            const lx = Math.floor(pPos.x + Math.cos(angle) * dist);
            const lz = Math.floor(pPos.z + Math.sin(angle) * dist);
            const colInfo = getCachedColumnInfo(lx, lz);
            const ly = colInfo.topY;
            if (ly > 1 && ly < chunkHeight) {
                if (getPrecipitationAt(colInfo.biome, ly, lx, lz) === "rain") {
                    spawnLightningBolt(lx, ly, lz, true);
                }
            }
        }
    }

    /**
      * Java Edition ServerLevel#tickChunk / Biome#shouldFreeze 準拠:
      * 晴れ・降雪を問わず寒冷地・高地の露出水源(ブロック光<10)を岸辺・既存の氷の縁から自然凍結
      */
    function stepNaturalWaterFreezing() {
        const ICE = blockTypes.ICE;
        const WATER = blockTypes.WATER;
        if (!ICE || !WATER) return;

        const pPos = typeof getPlayerPosition === "function" ? getPlayerPosition() : null;
        if (!pPos) return;

        const wx = Math.floor(pPos.x) + ((Math.random() * 33) | 0) - 16;
        const wz = Math.floor(pPos.z) + ((Math.random() * 33) | 0) - 16;
        const colInfo = getCachedColumnInfo(wx, wz);
        const topY = colInfo.topY;
        const waterY = topY - 1;
        if (waterY <= 0 || waterY >= chunkHeight) return;

        const waterRaw = getWorldRawLoaded(wx, waterY, wz);
        if (waterRaw <= 0 || getRawBlockId(waterRaw) !== WATER) return;
        const waterMeta = (typeof getRawLocalState === "function") ? getRawLocalState(waterRaw) : 0;
        if ((waterMeta & 15) !== 0) return;

        if (getPrecipitationAt(colInfo.biome, waterY, wx, wz) !== "snow") return;

        if (typeof getWorldLightCell === "function") {
            const lightCell = getWorldLightCell(wx, waterY, wz);
            if (lightCell >= 0 && (lightCell & 15) >= 10) return;
        }

        const nPX = getWorldRawLoaded(wx + 1, waterY, wz);
        const nNX = getWorldRawLoaded(wx - 1, waterY, wz);
        const nPZ = getWorldRawLoaded(wx, waterY, wz + 1);
        const nNZ = getWorldRawLoaded(wx, waterY, wz - 1);
        if (nPX < 0 || nNX < 0 || nPZ < 0 || nNZ < 0) return;

        const isEdge = (
            getRawBlockId(nPX) !== WATER ||
            getRawBlockId(nNX) !== WATER ||
            getRawBlockId(nPZ) !== WATER ||
            getRawBlockId(nNZ) !== WATER
        );
        if (!isEdge) return;

        if (Math.random() < 0.04) {
            setWorldBlock(wx, waterY, wz, ICE, { persist: false });
            invalidateColumnCache(wx, wz);
        }
    }

    function tick() {
        _weatherTickCounter++;
        prevRainLevel = rainLevel;
        prevThunderLevel = thunderLevel;
        prevSkyFlashTicks = skyFlashTicks;
        if (skyFlashTicks > 0) skyFlashTicks--;
        if (activeBolts.length > 0) stepLightningBolts();

        // Java Edition ServerLevel#advanceWeatherCycle 準拠の天候タイマー進行
        if (--rainTime <= 0) {
            isRaining = !isRaining;
            rainTime = isRaining
                ? randInt(RAIN_MIN_TICKS, RAIN_RANGE_TICKS)
                : randInt(CLEAR_MIN_TICKS, CLEAR_RANGE_TICKS);
            if (!isRaining) isThundering = false;
        }

        if (--thunderTime <= 0) {
            isThundering = !isThundering;
            thunderTime = isThundering
                ? randInt(THUNDER_MIN_TICKS, THUNDER_RANGE_TICKS)
                : randInt(THUNDER_CLEAR_MIN_TICKS, THUNDER_CLEAR_RANGE_TICKS);
            if (isThundering && !isRaining) {
                isRaining = true;
                rainTime = Math.max(rainTime, thunderTime);
            }
        }

        rainLevel = Math.max(0.0, Math.min(1.0, rainLevel + (isRaining ? 0.01 : -0.01)));
        thunderLevel = Math.max(0.0, Math.min(1.0, thunderLevel + ((isRaining && isThundering) ? 0.01 : -0.01)));

        stepNaturalWaterFreezing();
        if (rainLevel > 0.05) {
            stepWeatherWorldEffects();
        }
    }

    function rebuildWeatherGeometry(originX, originY, originZ) {
        _cacheOriginX = originX;
        _cacheOriginY = originY;
        _cacheOriginZ = originZ;
        _cacheAgeSec = 0;

        // 上端は建築限界(256)でクランプせず、限界高度より上空でも途切れず描画する
        const baseMinY = originY - COLUMN_HALF_HEIGHT;
        const baseMaxY = originY + COLUMN_HALF_HEIGHT;
        const radiusSq = RAIN_RADIUS * RAIN_RADIUS;
        const skyFactor = getSkyLightFactor();

        let rainQuads = 0;
        let snowQuads = 0;
        let rPosPtr = 0, rUvPtr = 0, rColPtr = 0, rAlpPtr = 0, rScrPtr = 0;
        let sPosPtr = 0, sUvPtr = 0, sColPtr = 0, sAlpPtr = 0, sScrPtr = 0;

        let idx = 0;
        for (let dz = -RAIN_RADIUS; dz <= RAIN_RADIUS; dz++) {
            const dz2 = dz * dz;
            const wz = originZ + dz;
            for (let dx = -RAIN_RADIUS; dx <= RAIN_RADIUS; dx++, idx++) {
                const distSq = dx * dx + dz2;
                // 円形カリングで四隅の不要な半透明オーバードローを約22%削減
                if (distSq === 0 || distSq > radiusSq) continue;

                const wx = originX + dx;
                const colInfo = getCachedColumnInfo(wx, wz);
                const topY = colInfo.topY;
                if (topY >= baseMaxY) continue;

                const biome = colInfo.biome;
                const sampleY = topY > baseMinY ? topY : baseMinY;
                const precip = getPrecipitationAt(biome, sampleY, wx, wz);
                if (precip === "none") continue;

                const y0 = topY > baseMinY ? topY : baseMinY;
                const y1 = baseMaxY;
                if (y1 <= y0) continue;

                const ox = RAIN_SIZE_X[idx];
                const oz = RAIN_SIZE_Z[idx];
                const cx = wx + 0.5;
                const cz = wz + 0.5;
                const x0 = cx - ox, z0 = cz - oz;
                const x1 = cx + ox, z1 = cz + oz;

                // Java Edition 準拠の距離減衰ベースアルファ（uRainLevel はシェーダー側で乗算）
                const distRatioSq = distSq / radiusSq;
                const baseAlpha = (1.0 - distRatioSq) * 0.5 + 0.5;

                // Java Edition LevelRenderer#renderSnowAndRain 準拠: 地表直上(y0)でライトを取得
                let skyL = 1.0;
                let blkL = 0.0;
                const lightY = y0;
                if (typeof getWorldLightCell === "function" && lightY >= 0 && lightY < chunkHeight) {
                    const cell = getWorldLightCell(wx, lightY, wz);
                    if (cell >= 0) {
                        skyL = ((cell >> 4) & 15) / 15.0;
                        blkL = (cell & 15) / 15.0;
                    }
                }
                // ブロック側ライトマップのガンマカーブに合わせ、夜間でも黒く沈まない輝度へ補正
                const effSky = Math.max(0.32, Math.pow(Math.max(0.0, skyL * skyFactor), 0.75));
                const effBlk = Math.pow(blkL, 0.75);
                const lr = Math.min(1.0, Math.max(effSky * 0.88, effBlk));
                const lg = Math.min(1.0, Math.max(effSky * 0.92, effBlk * 0.94));
                const lb = Math.min(1.0, Math.max(effSky * 1.0, effBlk * 0.84));

                const v0 = y0 * 0.25;
                const v1 = y1 * 0.25;

                if (precip === "rain") {
                    const vSpeed = (3.0 + hashColRand(wx, wz, 1)) / 32.0;
                    const vPhase = hashColRand(wx, wz, 2);

                    rainPos[rPosPtr++] = x0; rainPos[rPosPtr++] = y0; rainPos[rPosPtr++] = z0;
                    rainPos[rPosPtr++] = x1; rainPos[rPosPtr++] = y0; rainPos[rPosPtr++] = z1;
                    rainPos[rPosPtr++] = x1; rainPos[rPosPtr++] = y1; rainPos[rPosPtr++] = z1;
                    rainPos[rPosPtr++] = x0; rainPos[rPosPtr++] = y1; rainPos[rPosPtr++] = z0;

                    rainUv[rUvPtr++] = 0.0; rainUv[rUvPtr++] = v0;
                    rainUv[rUvPtr++] = 1.0; rainUv[rUvPtr++] = v0;
                    rainUv[rUvPtr++] = 1.0; rainUv[rUvPtr++] = v1;
                    rainUv[rUvPtr++] = 0.0; rainUv[rUvPtr++] = v1;

                    for (let k = 0; k < 4; k++) {
                        rainCol[rColPtr++] = lr;
                        rainCol[rColPtr++] = lg;
                        rainCol[rColPtr++] = lb;
                        rainAlpha[rAlpPtr++] = baseAlpha;
                        rainScroll[rScrPtr++] = 0.0;
                        rainScroll[rScrPtr++] = vSpeed;
                        rainScroll[rScrPtr++] = 0.0;
                        rainScroll[rScrPtr++] = vPhase;
                    }
                    rainQuads++;
                } else {
                    const uSpeed = 0.01 * hashColGaussian(wx, wz, 4);
                    const vSpeed = (1.0 / 512.0) + 0.001 * hashColGaussian(wx, wz, 6);
                    const uPhase = hashColRand(wx, wz, 3);
                    const vPhase = hashColRand(wx, wz, 5);

                    snowPos[sPosPtr++] = x0; snowPos[sPosPtr++] = y0; snowPos[sPosPtr++] = z0;
                    snowPos[sPosPtr++] = x1; snowPos[sPosPtr++] = y0; snowPos[sPosPtr++] = z1;
                    snowPos[sPosPtr++] = x1; snowPos[sPosPtr++] = y1; snowPos[sPosPtr++] = z1;
                    snowPos[sPosPtr++] = x0; snowPos[sPosPtr++] = y1; snowPos[sPosPtr++] = z0;

                    snowUv[sUvPtr++] = 0.0; snowUv[sUvPtr++] = v0;
                    snowUv[sUvPtr++] = 1.0; snowUv[sUvPtr++] = v0;
                    snowUv[sUvPtr++] = 1.0; snowUv[sUvPtr++] = v1;
                    snowUv[sUvPtr++] = 0.0; snowUv[sUvPtr++] = v1;

                    // Java Edition 雪のライト底上げ ((light * 3 + max) / 4) 相当で明るい地面前でも黒くならないようにする
                    const sr = Math.min(1.0, lr * 0.75 + 0.25);
                    const sg = Math.min(1.0, lg * 0.75 + 0.25);
                    const sb = Math.min(1.0, lb * 0.75 + 0.25);
                    for (let k = 0; k < 4; k++) {
                        snowCol[sColPtr++] = sr;
                        snowCol[sColPtr++] = sg;
                        snowCol[sColPtr++] = sb;
                        snowAlpha[sAlpPtr++] = baseAlpha;
                        snowScroll[sScrPtr++] = uSpeed;
                        snowScroll[sScrPtr++] = vSpeed;
                        snowScroll[sScrPtr++] = uPhase;
                        snowScroll[sScrPtr++] = vPhase;
                    }
                    snowQuads++;
                }
            }
        }

        _rainQuadCount = rainQuads;
        _snowQuadCount = snowQuads;

        if (rainQuads > 0) {
            const rVerts = rainQuads * 4;
            rainGeo.attributes.position.updateRange.offset = 0;
            rainGeo.attributes.position.updateRange.count = rVerts * 3;
            rainGeo.attributes.uv.updateRange.offset = 0;
            rainGeo.attributes.uv.updateRange.count = rVerts * 2;
            rainGeo.attributes.color.updateRange.offset = 0;
            rainGeo.attributes.color.updateRange.count = rVerts * 3;
            rainGeo.attributes.aAlpha.updateRange.offset = 0;
            rainGeo.attributes.aAlpha.updateRange.count = rVerts;
            rainGeo.attributes.aUvScroll.updateRange.offset = 0;
            rainGeo.attributes.aUvScroll.updateRange.count = rVerts * 4;
            rainGeo.attributes.position.needsUpdate = true;
            rainGeo.attributes.uv.needsUpdate = true;
            rainGeo.attributes.color.needsUpdate = true;
            rainGeo.attributes.aAlpha.needsUpdate = true;
            rainGeo.attributes.aUvScroll.needsUpdate = true;
            rainGeo.setDrawRange(0, rainQuads * 6);
        } else if (rainGeo) {
            rainGeo.setDrawRange(0, 0);
        }

        if (snowQuads > 0) {
            const sVerts = snowQuads * 4;
            snowGeo.attributes.position.updateRange.offset = 0;
            snowGeo.attributes.position.updateRange.count = sVerts * 3;
            snowGeo.attributes.uv.updateRange.offset = 0;
            snowGeo.attributes.uv.updateRange.count = sVerts * 2;
            snowGeo.attributes.color.updateRange.offset = 0;
            snowGeo.attributes.color.updateRange.count = sVerts * 3;
            snowGeo.attributes.aAlpha.updateRange.offset = 0;
            snowGeo.attributes.aAlpha.updateRange.count = sVerts;
            snowGeo.attributes.aUvScroll.updateRange.offset = 0;
            snowGeo.attributes.aUvScroll.updateRange.count = sVerts * 4;
            snowGeo.attributes.position.needsUpdate = true;
            snowGeo.attributes.uv.needsUpdate = true;
            snowGeo.attributes.color.needsUpdate = true;
            snowGeo.attributes.aAlpha.needsUpdate = true;
            snowGeo.attributes.aUvScroll.needsUpdate = true;
            snowGeo.setDrawRange(0, snowQuads * 6);
        } else if (snowGeo) {
            snowGeo.setDrawRange(0, 0);
        }
    }

    function updateRender(camPos, delta, alpha = 1.0) {
        if (!initialized || !camPos) return;

        if (boltDirty) {
            rebuildLightningGeometry();
        }

        const t = alpha < 0 ? 0 : (alpha > 1 ? 1 : alpha);
        const curRain = prevRainLevel + (rainLevel - prevRainLevel) * t;
        _uRainLevel.value = curRain;

        if (curRain <= 0.005) {
            if (rainMesh) rainMesh.visible = false;
            if (snowMesh) snowMesh.visible = false;
            return;
        }

        _animTimeSec += delta;
        _cacheAgeSec += delta;
        _uWeatherTicks.value = _animTimeSec * 20.0;

        const originX = Math.floor(camPos.x);
        const originY = Math.floor(camPos.y);
        const originZ = Math.floor(camPos.z);
        const movedXZ = Math.abs(originX - _cacheOriginX) + Math.abs(originZ - _cacheOriginZ);
        const movedY = Math.abs(originY - _cacheOriginY);
        const needsInitial = (_rainQuadCount === 0 && _snowQuadCount === 0 && _cacheAgeSec >= 0.08);
        const movedTrigger = (movedXZ >= 4 || movedY >= 4) || ((movedXZ >= 1 || movedY >= 2) && _cacheAgeSec >= 0.08);
        if (needsInitial || movedTrigger || _cacheAgeSec >= 0.5) {
            rebuildWeatherGeometry(originX, originY, originZ);
        }

        if (rainMesh) rainMesh.visible = (_rainQuadCount > 0 && !!rainTexture);
        if (snowMesh) snowMesh.visible = (_snowQuadCount > 0 && !!snowTexture);
    }

    function getSkyState(alpha = 1.0) {
        const t = alpha < 0 ? 0 : (alpha > 1 ? 1 : alpha);
        _skyStateOut.rainLevel = prevRainLevel + (rainLevel - prevRainLevel) * t;
        _skyStateOut.thunderLevel = prevThunderLevel + (thunderLevel - prevThunderLevel) * t;
        const flash = prevSkyFlashTicks + (skyFlashTicks - prevSkyFlashTicks) * t;
        _skyStateOut.flashLevel = flash > 0 ? Math.min(1.0, flash / 2.0) : 0.0;
        return _skyStateOut;
    }

    function exportState() {
        return {
            isRaining,
            isThundering,
            rainTime,
            thunderTime,
            rainLevel,
            thunderLevel
        };
    }

    function importState(saved) {
        reset();
        if (!saved || typeof saved !== "object") return;
        isRaining = !!saved.isRaining;
        isThundering = !!saved.isThundering && isRaining;
        if (Number.isInteger(saved.rainTime) && saved.rainTime > 0) rainTime = saved.rainTime;
        if (Number.isInteger(saved.thunderTime) && saved.thunderTime > 0) thunderTime = saved.thunderTime;
        if (typeof saved.rainLevel === "number" && Number.isFinite(saved.rainLevel)) {
            rainLevel = Math.max(0, Math.min(1, saved.rainLevel));
            prevRainLevel = rainLevel;
        }
        if (typeof saved.thunderLevel === "number" && Number.isFinite(saved.thunderLevel)) {
            thunderLevel = Math.max(0, Math.min(1, saved.thunderLevel));
            prevThunderLevel = thunderLevel;
        }
    }

    function isPrecipitationAt(wx, wy, wz) {
        if (!isRaining || rainLevel <= 0.2) return false;
        const bx = wx | 0;
        const by = wy | 0;
        const bz = wz | 0;
        if (by < 0 || by >= chunkHeight) return false;
        const colInfo = getCachedColumnInfo(bx, bz);
        if (by < colInfo.topY) return false;
        return getPrecipitationAt(colInfo.biome, by, bx, bz) !== "none";
    }

    /**
     * 指定ブロック座標 (wx, wy, wz) に「雨（雪は除く）」が直接当たっているか判定する
     * （Java Edition Level#isRainingAt 準拠：プレイヤー消火・耕地湿潤化用）
     */
    function isRainingAt(wx, wy, wz) {
        if (!isRaining || rainLevel <= 0.2) return false;
        const bx = wx | 0;
        const by = wy | 0;
        const bz = wz | 0;
        if (by < 0 || by >= chunkHeight) return false;
        const colInfo = getCachedColumnInfo(bx, bz);
        if (by < colInfo.topY) return false;
        return getPrecipitationAt(colInfo.biome, by, bx, bz) === "rain";
    }

    return {
        init,
        reset,
        tick,
        updateRender,
        setWeather,
        cycleWeather,
        strikeLightning,
        getSkyState,
        getWeatherLabel: () => (isThundering ? "Thunder" : (isRaining ? "Rain" : "Clear")),
        isRaining: () => isRaining,
        isThundering: () => isThundering,
        isPrecipitationAt,
        isRainingAt,
        exportState,
        importState
    };
}