"use strict";
import * as THREE from '../build/three.module.js';
import { getDimensionConfig } from './dimensions.js';

/* ======================================================
   【昼夜サイクル・天体・空＆フォグ色エンジン】(world/sky_system.js)
   - 太陽・月・2層星フィールドの描画および軌道更新
   - 24000 ticks/日 の Minecraft 準拠スカイライト係数・朝焼け/夕焼け・太陽グレア
   - ゲーム内時計 (HH:mm) 変換ユーティリティ
   ====================================================== */

export const TICKS_PER_DAY = 24000;

const CELESTIAL_ORBIT_RADIUS = 1400; // スカイドーム(1800)・朝焼けファン(1600)より内側に配置
const SKY_DOME_RADIUS = 1800;
const STAR_SPHERE_RADIUS = 1500;
const TWO_PI = Math.PI * 2.0;

// Java Edition Overworld 標準フォグベース色 (0xC0D8FF)
const OVERWORLD_FOG_BASE_R = 192 / 255;
const OVERWORLD_FOG_BASE_G = 216 / 255;
const OVERWORLD_FOG_BASE_B = 255 / 255;

/**
 * Java Edition DimensionType#timeOfDay 完全準拠 (0.0=正午, 0.25付近=日没, 0.5=真夜中, 0.75付近=日の出)
 */
export function getJavaTimeOfDay(ticks) {
    let d = (ticks / TICKS_PER_DAY) - 0.25;
    d = d - Math.floor(d);
    const e = 0.5 - Math.cos(d * Math.PI) * 0.5;
    return (d * 2.0 + e) / 3.0;
}

/**
 * Java Edition ClientLevel#getSkyColor / getCloudColor 共通の太陽高度係数 (0.0 〜 1.0)
 */
function getSunHeightFactor(timeOfDay) {
    const f = Math.cos(timeOfDay * TWO_PI) * 2.0 + 0.5;
    return f < 0.0 ? 0.0 : (f > 1.0 ? 1.0 : f);
}

/**
 * Java Edition DimensionSpecialEffects#getSunriseColor 完全準拠
 */
function computeSunriseColor(timeOfDay, out) {
    const g = Math.cos(timeOfDay * TWO_PI);
    if (g < -0.4 || g > 0.4) {
        out.a = 0.0;
        return false;
    }
    const i = (g / 0.4) * 0.5 + 0.5;
    let a = 1.0 - (1.0 - Math.sin(i * Math.PI)) * 0.99;
    a = a * a;
    out.r = i * 0.3 + 0.7;
    out.g = i * i * 0.7 + 0.2;
    out.b = 0.2;
    out.a = a;
    return true;
}

/**
 * Java Edition Biome#calculateSkyColor(temperature) 完全準拠
 */
function calculateBiomeSkyColorRGB(temperature, out) {
    const f = Math.max(-1.0, Math.min(1.0, temperature / 3.0));
    const h = 0.62222224 - f * 0.05;
    const s = 0.5 + f * 0.1;
    // HSV(h, s, 1.0) -> RGB
    const h6 = ((h % 1.0) + 1.0) % 1.0 * 6.0;
    const sector = Math.floor(h6);
    const frac = h6 - sector;
    const p = 1.0 - s;
    const q = 1.0 - s * frac;
    const t = 1.0 - s * (1.0 - frac);
    if (sector === 0) { out.r = 1; out.g = t; out.b = p; }
    else if (sector === 1) { out.r = q; out.g = 1; out.b = p; }
    else if (sector === 2) { out.r = p; out.g = 1; out.b = t; }
    else if (sector === 3) { out.r = p; out.g = q; out.b = 1; }
    else if (sector === 4) { out.r = t; out.g = p; out.b = 1; }
    else { out.r = 1; out.g = p; out.b = q; }
}

/**
 * ブロック用スカイライト係数 (0.12 〜 1.0、Java Edition の非線形天体角度に完全同期)
 */
export function getSkyLightFactor(time) {
    const sunH = getSunHeightFactor(getJavaTimeOfDay(time));
    return 0.12 + 0.88 * sunH;
}

/**
 * ゲーム内時間を HH:mm 形式に変換 (1000 ticks = 1時間, 0 ticks = 06:00)
 */
export function getGameClock(ticks) {
    const totalHours = (ticks / 1000 + 6) % 24;
    const hours = Math.floor(totalHours);
    const minutes = Math.floor((totalHours % 1) * 60);
    return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}`;
}

export function createSkySystem(deps) {
    const {
        scene,
        camera,
        getRenderer,
        getPlayer,
        getRenderDistance = () => 6,
        getBiomeTemperature = () => 0.8,
        getWeatherState = null,
        getDimension = () => "overworld",
        sharedSkyUniform
    } = deps;

    let skyDomeMesh = null;
    let skyDomeUniforms = null;
    let sunriseMesh = null;
    let sunriseUniforms = null;
    let sunMesh = null;
    let sunMaterial = null;
    let moonMesh = null;
    let moonMaterial = null;
    let moonTexture = null;
    let starGroup = null;
    let starMaterial = null;

    // 日またぎ自動検知による月齢カウンタ (0..7)
    let dayCounter = 0;
    let lastObservedTime = -1;
    let lastMoonPhase = -1;

    // バイオーム空色の滑らかな遷移補間
    const _targetBiomeSky = { r: 120 / 255, g: 167 / 255, b: 1.0 };
    const _smoothBiomeSky = { r: 120 / 255, g: 167 / 255, b: 1.0 };
    let snapNextBiomeColor = false;
    const _sunriseCol = { r: 0, g: 0, b: 0, a: 0 };
    const _skyColorObj = new THREE.Color();
    const _fogColorObj = new THREE.Color();
    const _voidColorObj = new THREE.Color();
    const _cloudColorObj = { r: 1.0, g: 1.0, b: 1.0 };
    const _tmpCamDir = new THREE.Vector3();
    const _tmpSunDir = new THREE.Vector3();

    /**
     * Java Edition LevelRenderer#renderSky の上部空プレーン(y=+16)＋下部ボイド(y=-16)の
     * 幾何学的距離フォグによる天頂〜地平線グラデーションを単一ドームで完全再現
     */
    function initSkyDome() {
        if (skyDomeMesh) return;

        skyDomeUniforms = {
            uSkyColor: { value: new THREE.Color(0x78A7FF) },
            uFogColor: { value: new THREE.Color(0xC0D8FF) },
            uVoidColor: { value: new THREE.Color(0x182540) },
            uFogStart: { value: 24.0 },
            uFogEnd: { value: 128.0 }
        };

        const mat = new THREE.ShaderMaterial({
            uniforms: skyDomeUniforms,
            side: THREE.BackSide,
            depthWrite: false,
            depthTest: true,
            fog: false,
            vertexShader: `
                varying vec3 vLocalPos;
                void main() {
                    vLocalPos = position;
                    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
                }
            `,
            fragmentShader: `
                uniform vec3 uSkyColor;
                uniform vec3 uFogColor;
                uniform vec3 uVoidColor;
                uniform float uFogStart;
                uniform float uFogEnd;
                varying vec3 vLocalPos;

                void main() {
                    vec3 dir = normalize(vLocalPos);
                    float y = dir.y;
                    float span = max(uFogEnd - uFogStart, 1.0);
                    vec3 col;
                    if (y >= 0.0) {
                        float dist = 16.0 / max(y, 0.0001);
                        float fogFactor = clamp((dist - uFogStart) / span, 0.0, 1.0);
                        col = mix(uSkyColor, uFogColor, fogFactor);
                    } else {
                        float dist = 16.0 / max(-y, 0.0001);
                        float fogFactor = clamp((dist - uFogStart) / span, 0.0, 1.0);
                        col = mix(uVoidColor, uFogColor, fogFactor);
                    }
                    gl_FragColor = vec4(col, 1.0);
                }
            `
        });

        const geo = new THREE.SphereGeometry(SKY_DOME_RADIUS, 32, 20);
        skyDomeMesh = new THREE.Mesh(geo, mat);
        skyDomeMesh.renderOrder = -30;
        skyDomeMesh.frustumCulled = false;
        scene.add(skyDomeMesh);
    }

    /**
     * Java Edition LevelRenderer#renderSky の朝焼け・夕焼け 16分割三角ファンを完全再現
     */
    function initSunriseFan() {
        if (sunriseMesh) return;

        const SEGMENTS = 16;
        const positions = new Float32Array((SEGMENTS + 2) * 3);
        const alphas = new Float32Array(SEGMENTS + 2);
        const indices = [];

        // 中心頂点 (0, 100, 0), alpha = 1.0
        positions[0] = 0.0;
        positions[1] = 100.0;
        positions[2] = 0.0;
        alphas[0] = 1.0;

        for (let j = 0; j <= SEGMENTS; j++) {
            const o = (j * TWO_PI) / SEGMENTS;
            const p = Math.sin(o);
            const q = Math.cos(o);
            const idx = (j + 1) * 3;
            positions[idx] = p * 120.0;
            positions[idx + 1] = q * 120.0;
            positions[idx + 2] = -q * 40.0; // シェーダー側で uSunriseColor.a を乗算
            alphas[j + 1] = 0.0;
        }

        for (let j = 0; j < SEGMENTS; j++) {
            indices.push(0, j + 1, j + 2);
        }

        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
        geo.setAttribute("aAlpha", new THREE.BufferAttribute(alphas, 1));
        geo.setIndex(indices);

        sunriseUniforms = {
            uSunriseColor: { value: new THREE.Vector4(1.0, 0.5, 0.2, 0.0) }
        };

        const mat = new THREE.ShaderMaterial({
            uniforms: sunriseUniforms,
            transparent: true,
            depthWrite: false,
            depthTest: true,
            side: THREE.DoubleSide,
            fog: false,
            vertexShader: `
                uniform vec4 uSunriseColor;
                attribute float aAlpha;
                varying float vAlpha;
                void main() {
                    vec3 pos = position;
                    pos.z *= uSunriseColor.a;
                    vAlpha = aAlpha * uSunriseColor.a;
                    gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
                }
            `,
            fragmentShader: `
                uniform vec4 uSunriseColor;
                varying float vAlpha;
                void main() {
                    if (vAlpha <= 0.002) discard;
                    gl_FragColor = vec4(uSunriseColor.rgb, vAlpha);
                }
            `
        });

        sunriseMesh = new THREE.Mesh(geo, mat);
        sunriseMesh.scale.setScalar(16.0);
        sunriseMesh.rotation.order = "XYZ";
        sunriseMesh.renderOrder = -28;
        sunriseMesh.frustumCulled = false;
        sunriseMesh.visible = false;
        scene.add(sunriseMesh);
    }

    function initSunMoon() {
        if (sunMesh && moonMesh) return;
        const loader = new THREE.TextureLoader();

        // --- 太陽（テクスチャ内の太陽コア占有率を補正し、Java Edition 本家の見かけ角サイズ約8.6°へ一致） ---
        const sunTex = loader.load('textures/environment/sun.png');
        sunTex.magFilter = THREE.NearestFilter;
        sunTex.minFilter = THREE.NearestFilter;
        sunTex.generateMipmaps = false;

        sunMaterial = new THREE.MeshBasicMaterial({
            map: sunTex,
            transparent: true,
            side: THREE.DoubleSide,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
            color: new THREE.Color(0xffffff),
            fog: false
        });
        sunMesh = new THREE.Mesh(new THREE.PlaneGeometry(520, 520), sunMaterial);
        sunMesh.renderOrder = -20;
        sunMesh.frustumCulled = false;
        scene.add(sunMesh);

        // --- 月（テクスチャ内の月コア占有率を補正し、Java Edition 本家の見かけ角サイズ約5.7°へ一致） ---
        moonTexture = loader.load('textures/environment/moon_phases.png');
        moonTexture.magFilter = THREE.NearestFilter;
        moonTexture.minFilter = THREE.NearestFilter;
        moonTexture.generateMipmaps = false;
        moonTexture.repeat.set(0.25, 0.5);
        moonTexture.offset.set(0, 0.5);

        moonMaterial = new THREE.MeshBasicMaterial({
            map: moonTexture,
            transparent: true,
            side: THREE.DoubleSide,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
            color: new THREE.Color(0xffffff),
            fog: false
        });
        moonMesh = new THREE.Mesh(new THREE.PlaneGeometry(360, 360), moonMaterial);
        moonMesh.renderOrder = -20;
        moonMesh.frustumCulled = false;
        scene.add(moonMesh);
    }

    /**
     * Java Edition LevelRenderer#createStars 準拠（固定シード10842・1500個の四角い星）
     */
    function initStars() {
        if (starGroup) return;
        starGroup = new THREE.Group();

        let seed = 10842;
        const nextRand = () => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return seed / 4294967296;
        };

        const STAR_COUNT = 1500;
        const positions = [];
        const indices = [];
        const up = new THREE.Vector3(0, 1, 0);
        const dir = new THREE.Vector3();
        const right = new THREE.Vector3();
        const tangent = new THREE.Vector3();
        let vCount = 0;

        for (let i = 0; i < STAR_COUNT; i++) {
            const rx = nextRand() * 2.0 - 1.0;
            const ry = nextRand() * 2.0 - 1.0;
            const rz = nextRand() * 2.0 - 1.0;
            const sq = rx * rx + ry * ry + rz * rz;
            if (sq >= 1.0 || sq < 0.01) continue;

            const inv = 1.0 / Math.sqrt(sq);
            dir.set(rx * inv, ry * inv, rz * inv);

            const halfSize = (0.15 + nextRand() * 0.1) * (STAR_SPHERE_RADIUS / 100.0);
            const rot = nextRand() * TWO_PI;
            const cosR = Math.cos(rot);
            const sinR = Math.sin(rot);

            if (Math.abs(dir.y) > 0.99) right.set(1, 0, 0);
            else right.crossVectors(up, dir).normalize();
            tangent.crossVectors(dir, right).normalize();

            const cx = dir.x * STAR_SPHERE_RADIUS;
            const cy = dir.y * STAR_SPHERE_RADIUS;
            const cz = dir.z * STAR_SPHERE_RADIUS;

            const corners = [
                [-halfSize, -halfSize],
                [halfSize, -halfSize],
                [halfSize, halfSize],
                [-halfSize, halfSize]
            ];

            for (let c = 0; c < 4; c++) {
                const lx = corners[c][0] * cosR - corners[c][1] * sinR;
                const ly = corners[c][0] * sinR + corners[c][1] * cosR;
                positions.push(
                    cx + right.x * lx + tangent.x * ly,
                    cy + right.y * lx + tangent.y * ly,
                    cz + right.z * lx + tangent.z * ly
                );
            }
            indices.push(vCount, vCount + 1, vCount + 2, vCount, vCount + 2, vCount + 3);
            vCount += 4;
        }

        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
        geo.setIndex(indices);

        starMaterial = new THREE.MeshBasicMaterial({
            color: 0xffffff,
            transparent: true,
            opacity: 0.0,
            side: THREE.DoubleSide,
            depthTest: true,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
            fog: false
        });

        const mesh = new THREE.Mesh(geo, starMaterial);
        mesh.renderOrder = -25;
        mesh.frustumCulled = false;
        starGroup.add(mesh);
        starGroup.renderOrder = -25;
        scene.add(starGroup);
    }

    function updateSkyAndFogColor(renderTime, timeOfDay, sunAngle, playerPos) {
        // 1. バイオーム温度からベース空色を計算し、バイオーム境界移動時に滑らかに補間
        const temp = typeof getBiomeTemperature === "function" ? getBiomeTemperature() : 0.8;
        calculateBiomeSkyColorRGB(Number.isFinite(temp) ? temp : 0.8, _targetBiomeSky);
        if (snapNextBiomeColor) {
            _smoothBiomeSky.r = _targetBiomeSky.r;
            _smoothBiomeSky.g = _targetBiomeSky.g;
            _smoothBiomeSky.b = _targetBiomeSky.b;
            snapNextBiomeColor = false;
        } else {
            _smoothBiomeSky.r += (_targetBiomeSky.r - _smoothBiomeSky.r) * 0.06;
            _smoothBiomeSky.g += (_targetBiomeSky.g - _smoothBiomeSky.g) * 0.06;
            _smoothBiomeSky.b += (_targetBiomeSky.b - _smoothBiomeSky.b) * 0.06;
        }

        const weather = (typeof getWeatherState === "function") ? getWeatherState() : null;
        const rainLevel = weather ? Math.max(0.0, Math.min(1.0, weather.rainLevel || 0.0)) : 0.0;
        const thunderLevel = weather ? Math.max(0.0, Math.min(1.0, weather.thunderLevel || 0.0)) : 0.0;
        const flashLevel = weather ? Math.max(0.0, Math.min(1.0, weather.flashLevel || 0.0)) : 0.0;
        const clearFactor = 1.0 - rainLevel;

        // 2. Java Edition ClientLevel#getSkyColor: 太陽高度係数＋降雨・雷雨による灰青シフト
        const sunH = getSunHeightFactor(timeOfDay);
        let skyR = _smoothBiomeSky.r * sunH;
        let skyG = _smoothBiomeSky.g * sunH;
        let skyB = _smoothBiomeSky.b * sunH;

        if (rainLevel > 0.0) {
            const lum = (skyR * 0.3 + skyG * 0.59 + skyB * 0.11) * 0.6;
            const keep = 1.0 - rainLevel * 0.75;
            skyR = skyR * keep + lum * (1.0 - keep);
            skyG = skyG * keep + lum * (1.0 - keep);
            skyB = skyB * keep + lum * (1.0 - keep);
        }
        if (thunderLevel > 0.0) {
            const lum = (skyR * 0.3 + skyG * 0.59 + skyB * 0.11) * 0.2;
            const keep = 1.0 - thunderLevel * 0.75;
            skyR = skyR * keep + lum * (1.0 - keep);
            skyG = skyG * keep + lum * (1.0 - keep);
            skyB = skyB * keep + lum * (1.0 - keep);
        }
        if (flashLevel > 0.0) {
            const fk = flashLevel * 0.85;
            skyR = skyR * (1.0 - fk) + 0.85 * fk;
            skyG = skyG * (1.0 - fk) + 0.88 * fk;
            skyB = skyB * (1.0 - fk) + 1.0 * fk;
        }
        _skyColorObj.setRGB(
            Math.max(0.0, Math.min(1.0, skyR)),
            Math.max(0.0, Math.min(1.0, skyG)),
            Math.max(0.0, Math.min(1.0, skyB))
        );

        // 3. Java Edition OverworldEffects#getBrightnessDependentFogColor
        let fogR = OVERWORLD_FOG_BASE_R * (sunH * 0.94 + 0.06);
        let fogG = OVERWORLD_FOG_BASE_G * (sunH * 0.94 + 0.06);
        let fogB = OVERWORLD_FOG_BASE_B * (sunH * 0.91 + 0.09);

        // 4. Java Edition FogRenderer#setupColor: 描画距離に応じた天頂色とフォグ色のブレンド＋天候減衰
        const renderDist = Math.max(2, Math.min(32, (typeof getRenderDistance === "function" ? getRenderDistance() : 6)));
        const distRatio = 0.25 + (0.75 * renderDist) / 32.0;
        const skyBlend = 1.0 - Math.pow(distRatio, 0.25);
        fogR += (skyR - fogR) * skyBlend;
        fogG += (skyG - fogG) * skyBlend;
        fogB += (skyB - fogB) * skyBlend;

        if (rainLevel > 0.0) {
            const fRG = 1.0 - rainLevel * 0.5;
            const fB = 1.0 - rainLevel * 0.4;
            fogR *= fRG;
            fogG *= fRG;
            fogB *= fB;
        }
        if (thunderLevel > 0.0) {
            const tDark = 1.0 - thunderLevel * 0.5;
            fogR *= tDark;
            fogG *= tDark;
            fogB *= tDark;
        }

        // 5. Java Edition DimensionSpecialEffects#getSunriseColor & FogRenderer 視線方向ブレンド
        const hasSunrise = computeSunriseColor(timeOfDay, _sunriseCol);
        const isSunriseSide = Math.sin(sunAngle) < 0.0; // true: 東(+X), false: 西(-X)
        const sunriseAlpha = _sunriseCol.a * clearFactor;

        if (hasSunrise && sunriseAlpha > 0.001) {
            camera.getWorldDirection(_tmpCamDir);
            const sunAxisX = isSunriseSide ? 1.0 : -1.0;
            const dot = _tmpCamDir.x * sunAxisX;
            if (dot > 0.0) {
                const k = dot * sunriseAlpha;
                fogR = fogR * (1.0 - k) + _sunriseCol.r * k;
                fogG = fogG * (1.0 - k) + _sunriseCol.g * k;
                fogB = fogB * (1.0 - k) + _sunriseCol.b * k;
            }
        }
        if (flashLevel > 0.0) {
            const fk = flashLevel * 0.65;
            fogR = fogR * (1.0 - fk) + 0.85 * fk;
            fogG = fogG * (1.0 - fk) + 0.88 * fk;
            fogB = fogB * (1.0 - fk) + 1.0 * fk;
        }

        _fogColorObj.setRGB(
            Math.max(0.0, Math.min(1.0, fogR)),
            Math.max(0.0, Math.min(1.0, fogG)),
            Math.max(0.0, Math.min(1.0, fogB))
        );

        // 6. Java Edition LevelRenderer 下部ボイド色
        _voidColorObj.setRGB(
            skyR * 0.2 + 0.04 * sunH,
            skyG * 0.2 + 0.04 * sunH,
            skyB * 0.6 + 0.10 * sunH
        );

        // 7. Java Edition ClientLevel#getCloudColor（降雨・雷雨時は雲を暗灰色へ減衰）
        let cloudR = sunH * 0.9 + 0.1;
        let cloudG = sunH * 0.9 + 0.1;
        let cloudB = sunH * 0.85 + 0.15;
        if (rainLevel > 0.0) {
            const cLum = (cloudR * 0.3 + cloudG * 0.59 + cloudB * 0.11) * 0.6;
            const cKeep = 1.0 - rainLevel * 0.8;
            cloudR = cloudR * cKeep + cLum * (1.0 - cKeep);
            cloudG = cloudG * cKeep + cLum * (1.0 - cKeep);
            cloudB = cloudB * cKeep + cLum * (1.0 - cKeep);
        }
        if (thunderLevel > 0.0) {
            const cLum = (cloudR * 0.3 + cloudG * 0.59 + cloudB * 0.11) * 0.2;
            const cKeep = 1.0 - thunderLevel * 0.8;
            cloudR = cloudR * cKeep + cLum * (1.0 - cKeep);
            cloudG = cloudG * cKeep + cLum * (1.0 - cKeep);
            cloudB = cloudB * cKeep + cLum * (1.0 - cKeep);
        }
        _cloudColorObj.r = cloudR;
        _cloudColorObj.g = cloudG;
        _cloudColorObj.b = cloudB;

        // 8. スカイドーム＆朝焼けファンへ反映
        if (skyDomeMesh && skyDomeUniforms) {
            skyDomeMesh.position.copy(playerPos);
            skyDomeUniforms.uSkyColor.value.copy(_skyColorObj);
            skyDomeUniforms.uFogColor.value.copy(_fogColorObj);
            skyDomeUniforms.uVoidColor.value.copy(_voidColorObj);
            const fogFar = Math.max(96.0, renderDist * 16.0);
            skyDomeUniforms.uFogStart.value = fogFar * 0.22;
            skyDomeUniforms.uFogEnd.value = fogFar;
        }

        if (sunriseMesh && sunriseUniforms) {
            if (hasSunrise && sunriseAlpha > 0.002) {
                sunriseMesh.visible = true;
                sunriseMesh.position.copy(playerPos);
                sunriseMesh.rotation.set(Math.PI * 0.5, 0.0, isSunriseSide ? Math.PI * 1.5 : Math.PI * 0.5);
                sunriseUniforms.uSunriseColor.value.set(_sunriseCol.r, _sunriseCol.g, _sunriseCol.b, sunriseAlpha);
            } else {
                sunriseMesh.visible = false;
            }
        }

        // 9. Java Edition skyDarken 準拠: 降雨・雷雨中はブロック用スカイライトを暗くする
        const baseSkyLight = getSkyLightFactor(renderTime);
        const weatherLightMult = (1.0 - rainLevel * 0.22) * (1.0 - thunderLevel * 0.22);
        const finalSkyLight = Math.max(0.12, baseSkyLight * weatherLightMult);

        const renderer = typeof getRenderer === "function" ? getRenderer() : null;
        if (renderer) renderer.setClearColor(_fogColorObj);
        if (scene.fog) {
            scene.fog.color.copy(_fogColorObj);
            const baseFogFar = Math.max(32.0, renderDist * 16.0);
            if (scene.fog.isFogExp2) {
                scene.fog.density = 0.8 / baseFogFar;
            } else {
                const margin = Math.max(16.0, Math.min(64.0, baseFogFar * 0.25));
                scene.fog.near = Math.max(0.0, baseFogFar - margin);
                scene.fog.far = baseFogFar;
            }
        }
        if (sharedSkyUniform) sharedSkyUniform.value = finalSkyLight;
        return finalSkyLight;
    }

    function updateSunMoonPosition(renderTime) {
        const player = typeof getPlayer === "function" ? getPlayer() : null;
        if (!sunMesh || !moonMesh || !player) return getSkyLightFactor(renderTime);

        const dimCfg = getDimensionConfig(typeof getDimension === "function" ? getDimension() : "overworld");
        if (!dimCfg.hasCelestials) {
            sunMesh.visible = false;
            moonMesh.visible = false;
            if (sunriseMesh) sunriseMesh.visible = false;
            if (starGroup) starGroup.visible = false;

            _skyColorObj.setHex(dimCfg.skyColor);
            _fogColorObj.setHex(dimCfg.fogColor);
            _voidColorObj.setHex(dimCfg.voidColor);

            const renderDist = Math.max(2, Math.min(32, (typeof getRenderDistance === "function" ? getRenderDistance() : 6)));
            const baseFar = Math.max(32.0, renderDist * 16.0);
            const fogFar = dimCfg.maxFogDist > 0 ? Math.min(baseFar, dimCfg.maxFogDist) : baseFar;
            const fogNear = dimCfg.minFogNear > 0 ? Math.min(fogFar * 0.35, dimCfg.minFogNear) : Math.max(0.0, fogFar * 0.22);

            if (skyDomeMesh && skyDomeUniforms) {
                skyDomeMesh.position.copy(player.position);
                skyDomeUniforms.uSkyColor.value.copy(_skyColorObj);
                skyDomeUniforms.uFogColor.value.copy(_fogColorObj);
                skyDomeUniforms.uVoidColor.value.copy(_voidColorObj);
                skyDomeUniforms.uFogStart.value = fogNear;
                skyDomeUniforms.uFogEnd.value = fogFar;
            }
            const renderer = typeof getRenderer === "function" ? getRenderer() : null;
            if (renderer) renderer.setClearColor(_fogColorObj);
            if (scene.fog) {
                scene.fog.color.copy(_fogColorObj);
                if (!scene.fog.isFogExp2) {
                    scene.fog.near = fogNear;
                    scene.fog.far = fogFar;
                }
            }
            if (sharedSkyUniform) sharedSkyUniform.value = dimCfg.skyLightFloor;
            return dimCfg.skyLightFloor;
        }

        // 日またぎを自動検知して月齢(0..7)を進める
        if (lastObservedTime >= 0 && (lastObservedTime - renderTime) > 12000) {
            dayCounter++;
        }
        lastObservedTime = renderTime;

        const phase = ((dayCounter % 8) + 8) % 8;
        if (moonTexture && phase !== lastMoonPhase) {
            const col = phase % 4;
            const row = Math.floor(phase / 4);
            moonTexture.offset.set(col * 0.25, (1 - row) * 0.5);
            lastMoonPhase = phase;
        }

        const timeOfDay = getJavaTimeOfDay(renderTime);
        const sunAngle = timeOfDay * TWO_PI;
        const weather = (typeof getWeatherState === "function") ? getWeatherState() : null;
        const celestialOpacity = weather ? Math.max(0.0, 1.0 - (weather.rainLevel || 0.0)) : 1.0;

        // Java Edition 軌道: +X=東(日の出), +Y=正午, -X=西(日没), -Y=真夜中
        _tmpSunDir.set(-Math.sin(sunAngle), Math.cos(sunAngle), 0.0).normalize();

        const sunX = _tmpSunDir.x * CELESTIAL_ORBIT_RADIUS;
        const sunY = _tmpSunDir.y * CELESTIAL_ORBIT_RADIUS;

        sunMesh.position.set(player.position.x + sunX, player.position.y + sunY, player.position.z);
        sunMesh.lookAt(player.position);

        moonMesh.position.set(player.position.x - sunX, player.position.y - sunY, player.position.z);
        moonMesh.lookAt(player.position);

        if (sunMaterial) sunMaterial.opacity = celestialOpacity;
        if (moonMaterial) moonMaterial.opacity = celestialOpacity;
        sunMesh.visible = (sunY > -260) && (celestialOpacity > 0.01);
        moonMesh.visible = (sunY < 260) && (celestialOpacity > 0.01);

        return updateSkyAndFogColor(renderTime, timeOfDay, sunAngle, player.position);
    }

    function updateStars(renderTime) {
        const player = typeof getPlayer === "function" ? getPlayer() : null;
        if (!starGroup || !starMaterial || !player) return;

        const dimCfg = getDimensionConfig(typeof getDimension === "function" ? getDimension() : "overworld");
        if (!dimCfg.hasCelestials) {
            starGroup.visible = false;
            return;
        }

        const timeOfDay = getJavaTimeOfDay(renderTime);
        const sunAngle = timeOfDay * TWO_PI;
        const weather = (typeof getWeatherState === "function") ? getWeatherState() : null;
        const clearFactor = weather ? Math.max(0.0, 1.0 - (weather.rainLevel || 0.0)) : 1.0;

        // Java Edition Level#getStarBrightness 完全準拠（降雨中は雲に隠れる）
        const f = 1.0 - Math.max(0.0, Math.min(1.0, Math.cos(sunAngle) * 2.0 + 0.25));
        const starBrightness = f * f * 0.5 * clearFactor;

        starMaterial.opacity = Math.min(1.0, starBrightness * 1.45);
        starGroup.rotation.z = sunAngle;
        starGroup.position.copy(player.position);
        starGroup.visible = starBrightness > 0.005;
    }

    function getCurrentSkyLightFactor(renderTime) {
        const dimCfg = getDimensionConfig(typeof getDimension === "function" ? getDimension() : "overworld");
        if (!dimCfg.hasSkyLight) return dimCfg.skyLightFloor;
        const baseSkyLight = getSkyLightFactor(renderTime);
        const weather = (typeof getWeatherState === "function") ? getWeatherState() : null;
        if (!weather) return baseSkyLight;
        const rainLevel = Math.max(0.0, Math.min(1.0, weather.rainLevel || 0.0));
        const thunderLevel = Math.max(0.0, Math.min(1.0, weather.thunderLevel || 0.0));
        const weatherLightMult = (1.0 - rainLevel * 0.22) * (1.0 - thunderLevel * 0.22);
        return Math.max(0.12, baseSkyLight * weatherLightMult);
    }

    return {
        init() {
            initSkyDome();
            initSunriseFan();
            initSunMoon();
            initStars();
        },
        update(renderTime) {
            const skyLight = updateSunMoonPosition(renderTime);
            updateStars(renderTime);
            return skyLight;
        },
        getCurrentSkyLightFactor,
        getCloudColor() {
            return _cloudColorObj;
        },
        snapBiomeColor() {
            snapNextBiomeColor = true;
        },
        updateSunMoonPosition,
        updateStars
    };
}