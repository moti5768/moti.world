"use strict";
import * as THREE from "./build/three.module.js";

// 雲レイヤー設定（2D: 1ドローコール / 3D: 深度プリパス+カラー 2ドローコール）
const CLOUD_ALTITUDE = 256;
const CLOUD_PLANE_SIZE = 4000;
// 元のスケール（500ブロックあたり0.06リピート）と100%同一の密度を維持
const CLOUD_UV_PER_BLOCK = 0.06 / 500;
const CLOUD_REPEAT = CLOUD_PLANE_SIZE * CLOUD_UV_PER_BLOCK;
// Java Edition LevelRenderer#renderClouds 準拠 (0.03 blocks/tick * 20 TPS = 0.6 blocks/s)
const CLOUD_SCROLL_BLOCKS_PER_SEC = 0.6;

// 3D 雲設定（Java Edition 準拠の 幅:厚み = 3:1 比率＆円形距離フェード）
const CLOUD_3D_RADIUS_CELLS = 44;
const CLOUD_3D_FADE_START = 820.0;
const CLOUD_3D_FADE_END = 1340.0;
const CLOUD_PHASE_HALF = CLOUD_PLANE_SIZE * 0.5;

let cloudTexture = null;
let cloudGrid = null;
let cloudTexW = 256;
let cloudTexH = 256;
let cloudCellSize = 1.0 / (CLOUD_UV_PER_BLOCK * 256);
let cloudThickness3D = cloudCellSize * 0.45;

// 2D 雲リソース
let cloudMesh = null;
let cloudMaterial = null;

// 3D 雲リソース（深度プリパス＋カラーパスの 2 メッシュで同一ジオメトリを共有）
let cloudGroup3D = null;
let cloudMesh3DDepth = null;
let cloudMesh3DColor = null;
let cloudGeo3D = null;
let cloudMaterial3DDepth = null;
let cloudMaterial3DColor = null;
let cloud3DPosBuf = new Float32Array(0);
let cloud3DColBuf = new Uint8Array(0);
let cloud3DIdxBuf = new Uint16Array(0);
let cloud3DIdxIs32 = false;
let lastCenterCellX = 0x7FFFFFFF;
let lastCenterCellZ = 0x7FFFFFFF;
const _uCloudFadeOffset = { value: new THREE.Vector2(0, 0) };

let cloudScrollBlocks = 0;
let cloudScrollX = 0;
let lastSkyColor = new THREE.Color(1, 1, 1);
let lastCloudAbove = false;
let cloudMode = "fancy"; // "fancy" (3D) | "fast" (2D) | "off"

let _lastSceneRef = null;
let _lastPlayerPosRef = new THREE.Vector3();
let _hasPlayerPosRef = false;

function normalizeCloudMode(mode) {
    if (mode === "fancy" || mode === "fast" || mode === "off") return mode;
    if (mode === true) return "fancy";
    if (mode === false) return "off";
    return "fancy";
}

function applyCloudVisibility() {
    if (cloudMesh) {
        cloudMesh.visible = (cloudMode === "fast");
    }
    if (cloudGroup3D) {
        cloudGroup3D.visible = (cloudMode === "fancy");
    }
}

export function setCloudMode(mode) {
    const nextMode = normalizeCloudMode(mode);
    if (nextMode === cloudMode) {
        applyCloudVisibility();
        return;
    }
    cloudMode = nextMode;
    applyCloudVisibility();
    if (_lastSceneRef && _hasPlayerPosRef && cloudTexture) {
        updateCloudGrid(_lastSceneRef, _lastPlayerPosRef);
    }
}

export function getCloudMode() {
    return cloudMode;
}

export function setCloudsEnabled(enabled) {
    setCloudMode(enabled ? "fancy" : "off");
}

function wrapUnit(v) {
    const r = v % 1;
    return r < 0 ? r + 1 : r;
}

function sampleCloudGrid(gx, gz) {
    if (!cloudGrid) return 0;
    const wx = ((gx % cloudTexW) + cloudTexW) % cloudTexW;
    const wz = ((gz % cloudTexH) + cloudTexH) % cloudTexH;
    return cloudGrid[wz * cloudTexW + wx];
}

/**
 * クラウドテクスチャを読み込み、黒背景を透明化＋3D雲用ビットマップを抽出
 */
export function loadCloudTexture(callback) {
    new THREE.TextureLoader().load(
        'textures/environment/clouds.png',
        texture => {
            const img = texture.image;
            const w = img.width, h = img.height;
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            ctx.imageSmoothingEnabled = false;
            ctx.drawImage(img, 0, 0);

            const imageData = ctx.getImageData(0, 0, w, h);
            const data = imageData.data;
            const grid = new Uint8Array(w * h);
            for (let p = 0, i = 0, len = data.length; i < len; p++, i += 4) {
                const isBlank = !(data[i] | data[i + 1] | data[i + 2]) || data[i + 3] < 128;
                if (isBlank) {
                    data[i + 3] = 0;
                    grid[p] = 0;
                } else {
                    grid[p] = 1;
                }
            }
            ctx.putImageData(imageData, 0, 0);

            cloudGrid = grid;
            cloudTexW = w;
            cloudTexH = h;
            cloudCellSize = 1.0 / (CLOUD_UV_PER_BLOCK * w);
            cloudThickness3D = cloudCellSize * 0.45;
            lastCenterCellX = 0x7FFFFFFF;
            lastCenterCellZ = 0x7FFFFFFF;

            const tex = new THREE.CanvasTexture(canvas);
            tex.wrapS = THREE.RepeatWrapping;
            tex.wrapT = THREE.RepeatWrapping;
            tex.repeat.set(CLOUD_REPEAT, CLOUD_REPEAT);
            tex.magFilter = THREE.NearestFilter;
            tex.minFilter = THREE.NearestFilter;
            tex.generateMipmaps = false;
            tex.anisotropy = 1;
            tex.offset.set(0, 0);
            tex.needsUpdate = true;

            cloudTexture = tex;
            callback && callback();
        },
        undefined,
        err => console.error("Error loading cloud texture", err)
    );
}

/**
 * Minecraft風の青空背景
 */
export function setMinecraftSky(scene) {
    scene.background = null;
    scene.environment = null;
}

/**
 * 2D 単一雲レイヤー（円形距離フェードシェーダー付き）を1回だけ生成
 */
function ensureCloudMesh(scene) {
    if (cloudMesh || !cloudTexture) return cloudMesh;

    const geo = new THREE.PlaneGeometry(CLOUD_PLANE_SIZE, CLOUD_PLANE_SIZE);
    geo.rotateX(-Math.PI / 2);

    const mat = new THREE.MeshBasicMaterial({
        map: cloudTexture,
        transparent: true,
        opacity: 0.92,
        depthWrite: false,
        depthTest: true,
        side: THREE.DoubleSide,
        fog: false
    });

    // プレーン端が遠方で角切れないよう、水平距離 1100..1950 で円形に滑らかフェードアウト
    mat.customProgramCacheKey = () => 'mc_cloud_single_plane_v1';
    mat.onBeforeCompile = (shader) => {
        shader.vertexShader = `
            varying vec2 vCloudLocalXZ;
            ${shader.vertexShader}
        `.replace(
            '#include <begin_vertex>',
            `#include <begin_vertex>
            vCloudLocalXZ = position.xz;`
        );

        shader.fragmentShader = `
            varying vec2 vCloudLocalXZ;
            ${shader.fragmentShader}
        `.replace(
            '#include <dithering_fragment>',
            `float cloudDist = length(vCloudLocalXZ);
            float cloudEdgeFade = 1.0 - smoothstep(1100.0, 1950.0, cloudDist);
            gl_FragColor.a *= cloudEdgeFade;
            if (gl_FragColor.a <= 0.004) discard;
            #include <dithering_fragment>`
        );
    };

    mat.color.copy(lastSkyColor);

    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(0, CLOUD_ALTITUDE, 0);
    mesh.renderOrder = lastCloudAbove ? 15 : 5;
    mesh.frustumCulled = false;
    mesh.visible = (cloudMode === "fast");

    scene.add(mesh);
    cloudMesh = mesh;
    cloudMaterial = mat;
    return mesh;
}

/**
 * 3D 立体雲レイヤー（Java Edition Fancy 準拠: 深度プリパス＋面別シェーディングカラー）を1回だけ生成
 */
function ensureCloudMesh3D(scene) {
    if (cloudGroup3D || !cloudGrid) return cloudGroup3D;

    const geo = new THREE.BufferGeometry();
    cloudGeo3D = geo;

    // Pass 1: 深度プリパス（半透明キュー内でカラーパス直前に実行し、二重透けを防止・頂点カラー不要）
    const depthMat = new THREE.MeshBasicMaterial({
        vertexColors: false,
        transparent: true,
        colorWrite: false,
        depthWrite: true,
        depthTest: true,
        side: THREE.FrontSide,
        fog: false
    });
    depthMat.customProgramCacheKey = () => 'mc_cloud_3d_depth_v2';
    depthMat.onBeforeCompile = (shader) => {
        shader.uniforms.uCloudFadeOffset = _uCloudFadeOffset;
        shader.vertexShader = `
            uniform vec2 uCloudFadeOffset;
            varying vec2 vCloudRelXZ;
            ${shader.vertexShader}
        `.replace(
            '#include <begin_vertex>',
            `#include <begin_vertex>
            vCloudRelXZ = position.xz + uCloudFadeOffset;`
        );
        shader.fragmentShader = `
            varying vec2 vCloudRelXZ;
            ${shader.fragmentShader}
        `.replace(
            '#include <dithering_fragment>',
            `if (length(vCloudRelXZ) >= ${CLOUD_3D_FADE_END.toFixed(1)}) discard;
            #include <dithering_fragment>`
        );
    };

    // Pass 2: 半透明カラーパス（Java Edition 準拠の面別シェーディング＋青空が透ける透明度）
    const colorMat = new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.78,
        depthWrite: false,
        depthTest: true,
        depthFunc: THREE.LessEqualDepth,
        side: THREE.FrontSide,
        fog: false
    });
    colorMat.customProgramCacheKey = () => 'mc_cloud_3d_color_v1';
    colorMat.onBeforeCompile = (shader) => {
        shader.uniforms.uCloudFadeOffset = _uCloudFadeOffset;
        shader.vertexShader = `
            uniform vec2 uCloudFadeOffset;
            varying vec2 vCloudRelXZ;
            ${shader.vertexShader}
        `.replace(
            '#include <begin_vertex>',
            `#include <begin_vertex>
            vCloudRelXZ = position.xz + uCloudFadeOffset;`
        );
        shader.fragmentShader = `
            varying vec2 vCloudRelXZ;
            ${shader.fragmentShader}
        `.replace(
            '#include <dithering_fragment>',
            `float cloudDist = length(vCloudRelXZ);
            float cloudEdgeFade = 1.0 - smoothstep(${CLOUD_3D_FADE_START.toFixed(1)}, ${CLOUD_3D_FADE_END.toFixed(1)}, cloudDist);
            gl_FragColor.a *= cloudEdgeFade;
            if (gl_FragColor.a <= 0.004) discard;
            #include <dithering_fragment>`
        );
    };
    colorMat.color.copy(lastSkyColor);

    const baseOrder = lastCloudAbove ? 15 : 5;
    const depthMesh = new THREE.Mesh(geo, depthMat);
    depthMesh.renderOrder = baseOrder;
    depthMesh.frustumCulled = false;

    const colorMesh = new THREE.Mesh(geo, colorMat);
    colorMesh.renderOrder = baseOrder + 1;
    colorMesh.frustumCulled = false;

    const group = new THREE.Group();
    group.add(depthMesh);
    group.add(colorMesh);
    group.position.set(0, CLOUD_ALTITUDE, 0);
    group.visible = (cloudMode === "fancy");

    scene.add(group);
    cloudGroup3D = group;
    cloudMesh3DDepth = depthMesh;
    cloudMesh3DColor = colorMesh;
    cloudMaterial3DDepth = depthMat;
    cloudMaterial3DColor = colorMat;
    return group;
}

/**
 * 中心セル (centerCellX, centerCellZ) 周囲の円形領域にある 3D 雲ジオメトリを再利用バッファへ構築
 */
const CLOUD_3D_SPAN = CLOUD_3D_RADIUS_CELLS * 2 + 1;
const _cloud3DMask = new Uint8Array(CLOUD_3D_SPAN * CLOUD_3D_SPAN);
const _cloud3DVisit = new Uint8Array(CLOUD_3D_SPAN * CLOUD_3D_SPAN);

function rebuildCloud3DGeometry(centerCellX, centerCellZ) {
    if (!cloudGrid || !cloudGeo3D) return;

    const R = CLOUD_3D_RADIUS_CELLS;
    const SPAN = CLOUD_3D_SPAN;
    const R2 = R * R;
    const cs = cloudCellSize;
    const y0 = 0.0;
    const y1 = cloudThickness3D;

    // 1. 円形範囲内の雲ビットマップを 1 回だけ抽出
    let hasAnyCloud = false;
    for (let iz = 0; iz < SPAN; iz++) {
        const dz = iz - R;
        const dz2 = dz * dz;
        const gz = centerCellZ + dz;
        const row = iz * SPAN;
        for (let ix = 0; ix < SPAN; ix++) {
            const dx = ix - R;
            const filled = (dx * dx + dz2 <= R2 && sampleCloudGrid(centerCellX + dx, gz)) ? 1 : 0;
            _cloud3DMask[row + ix] = filled;
            if (filled) hasAnyCloud = true;
        }
    }

    if (!hasAnyCloud) {
        cloudGeo3D.setDrawRange(0, 0);
        return;
    }

    let reallocated = false;
    let vPtr = 0;
    let iPtr = 0;
    let vBase = 0;

    const pushQuad = (
        ax, ay, az,
        bx, by, bz,
        cx, cy, cz,
        dx, dy, dz,
        shade
    ) => {
        if (cloud3DPosBuf.length < vPtr + 12) {
            const nextFloatLen = Math.max(vPtr + 12, Math.ceil(cloud3DPosBuf.length * 1.5), 12288);
            const nPos = new Float32Array(nextFloatLen);
            const nCol = new Uint8Array(nextFloatLen);
            if (vPtr > 0) {
                nPos.set(cloud3DPosBuf.subarray(0, vPtr));
                nCol.set(cloud3DColBuf.subarray(0, vPtr));
            }
            cloud3DPosBuf = nPos;
            cloud3DColBuf = nCol;
            reallocated = true;
        }
        const needIdx32 = !cloud3DIdxIs32 && (vBase + 4) > 65535;
        if (needIdx32 || cloud3DIdxBuf.length < iPtr + 6) {
            const nextIdxLen = Math.max(iPtr + 6, Math.ceil(cloud3DIdxBuf.length * 1.5), 6144);
            if (needIdx32) cloud3DIdxIs32 = true;
            const nIdx = cloud3DIdxIs32 ? new Uint32Array(nextIdxLen) : new Uint16Array(nextIdxLen);
            if (iPtr > 0) nIdx.set(cloud3DIdxBuf.subarray(0, iPtr));
            cloud3DIdxBuf = nIdx;
            reallocated = true;
        }

        cloud3DPosBuf[vPtr] = ax; cloud3DPosBuf[vPtr + 1] = ay; cloud3DPosBuf[vPtr + 2] = az;
        cloud3DPosBuf[vPtr + 3] = bx; cloud3DPosBuf[vPtr + 4] = by; cloud3DPosBuf[vPtr + 5] = bz;
        cloud3DPosBuf[vPtr + 6] = cx; cloud3DPosBuf[vPtr + 7] = cy; cloud3DPosBuf[vPtr + 8] = cz;
        cloud3DPosBuf[vPtr + 9] = dx; cloud3DPosBuf[vPtr + 10] = dy; cloud3DPosBuf[vPtr + 11] = dz;

        const shadeByte = (shade * 255.0 + 0.5) | 0;
        for (let k = 0; k < 12; k++) cloud3DColBuf[vPtr + k] = shadeByte;
        vPtr += 12;

        cloud3DIdxBuf[iPtr] = vBase;
        cloud3DIdxBuf[iPtr + 1] = vBase + 1;
        cloud3DIdxBuf[iPtr + 2] = vBase + 2;
        cloud3DIdxBuf[iPtr + 3] = vBase;
        cloud3DIdxBuf[iPtr + 4] = vBase + 2;
        cloud3DIdxBuf[iPtr + 5] = vBase + 3;
        iPtr += 6;
        vBase += 4;
    };

    // 2. 天面(+Y)・底面(-Y) を 2D Greedy Meshing で最大矩形へ結合
    _cloud3DVisit.set(_cloud3DMask);
    for (let iz = 0; iz < SPAN; iz++) {
        const row = iz * SPAN;
        for (let ix = 0; ix < SPAN;) {
            if (_cloud3DVisit[row + ix] === 0) {
                ix++;
                continue;
            }
            let w = 1;
            while (ix + w < SPAN && _cloud3DVisit[row + ix + w] === 1) w++;

            let h = 1;
            outerCloud: while (iz + h < SPAN) {
                const nextRow = (iz + h) * SPAN;
                for (let k = 0; k < w; k++) {
                    if (_cloud3DVisit[nextRow + ix + k] === 0) break outerCloud;
                }
                h++;
            }

            for (let dz = 0; dz < h; dz++) {
                const clrRow = (iz + dz) * SPAN;
                for (let dx = 0; dx < w; dx++) {
                    _cloud3DVisit[clrRow + ix + dx] = 0;
                }
            }

            const x0 = (ix - R) * cs;
            const x1 = (ix + w - R) * cs;
            const z0 = (iz - R) * cs;
            const z1 = (iz + h - R) * cs;

            pushQuad(x0, y1, z0, x0, y1, z1, x1, y1, z1, x1, y1, z0, 1.0);
            pushQuad(x0, y0, z1, x0, y0, z0, x1, y0, z0, x1, y0, z1, 0.7);
            ix += w;
        }
    }

    // 3. +X / -X 側面を Z 方向の連続スパンで 1D 結合
    for (let ix = 0; ix < SPAN; ix++) {
        const dx = ix - R;
        const gx = centerCellX + dx;
        const x0 = dx * cs;
        const x1 = x0 + cs;

        for (let iz = 0; iz < SPAN;) {
            if (_cloud3DMask[iz * SPAN + ix] === 0 || sampleCloudGrid(gx + 1, centerCellZ + iz - R)) {
                iz++;
                continue;
            }
            let h = 1;
            while (
                iz + h < SPAN &&
                _cloud3DMask[(iz + h) * SPAN + ix] === 1 &&
                !sampleCloudGrid(gx + 1, centerCellZ + iz + h - R)
            ) h++;
            const z0 = (iz - R) * cs;
            const z1 = (iz + h - R) * cs;
            pushQuad(x1, y0, z1, x1, y0, z0, x1, y1, z0, x1, y1, z1, 0.9);
            iz += h;
        }

        for (let iz = 0; iz < SPAN;) {
            if (_cloud3DMask[iz * SPAN + ix] === 0 || sampleCloudGrid(gx - 1, centerCellZ + iz - R)) {
                iz++;
                continue;
            }
            let h = 1;
            while (
                iz + h < SPAN &&
                _cloud3DMask[(iz + h) * SPAN + ix] === 1 &&
                !sampleCloudGrid(gx - 1, centerCellZ + iz + h - R)
            ) h++;
            const z0 = (iz - R) * cs;
            const z1 = (iz + h - R) * cs;
            pushQuad(x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0, 0.9);
            iz += h;
        }
    }

    // 4. +Z / -Z 側面を X 方向の連続スパンで 1D 結合
    for (let iz = 0; iz < SPAN; iz++) {
        const dz = iz - R;
        const gz = centerCellZ + dz;
        const row = iz * SPAN;
        const z0 = dz * cs;
        const z1 = z0 + cs;

        for (let ix = 0; ix < SPAN;) {
            if (_cloud3DMask[row + ix] === 0 || sampleCloudGrid(centerCellX + ix - R, gz + 1)) {
                ix++;
                continue;
            }
            let w = 1;
            while (
                ix + w < SPAN &&
                _cloud3DMask[row + ix + w] === 1 &&
                !sampleCloudGrid(centerCellX + ix + w - R, gz + 1)
            ) w++;
            const x0 = (ix - R) * cs;
            const x1 = (ix + w - R) * cs;
            pushQuad(x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1, 0.8);
            ix += w;
        }

        for (let ix = 0; ix < SPAN;) {
            if (_cloud3DMask[row + ix] === 0 || sampleCloudGrid(centerCellX + ix - R, gz - 1)) {
                ix++;
                continue;
            }
            let w = 1;
            while (
                ix + w < SPAN &&
                _cloud3DMask[row + ix + w] === 1 &&
                !sampleCloudGrid(centerCellX + ix + w - R, gz - 1)
            ) w++;
            const x0 = (ix - R) * cs;
            const x1 = (ix + w - R) * cs;
            pushQuad(x1, y0, z0, x0, y0, z0, x0, y1, z0, x1, y1, z0, 0.8);
            ix += w;
        }
    }

    if (iPtr === 0) {
        cloudGeo3D.setDrawRange(0, 0);
        return;
    }

    if (reallocated || !cloudGeo3D.attributes.position) {
        cloudGeo3D.setAttribute('position', new THREE.BufferAttribute(cloud3DPosBuf, 3));
        cloudGeo3D.setAttribute('color', new THREE.BufferAttribute(cloud3DColBuf, 3, true));
        cloudGeo3D.setIndex(new THREE.BufferAttribute(cloud3DIdxBuf, 1));
    } else {
        const posAttr = cloudGeo3D.attributes.position;
        const colAttr = cloudGeo3D.attributes.color;
        const idxAttr = cloudGeo3D.index;
        posAttr.updateRange.offset = 0;
        posAttr.updateRange.count = vPtr;
        colAttr.updateRange.offset = 0;
        colAttr.updateRange.count = vPtr;
        idxAttr.updateRange.offset = 0;
        idxAttr.updateRange.count = iPtr;
        posAttr.needsUpdate = true;
        colAttr.needsUpdate = true;
        idxAttr.needsUpdate = true;
    }
    cloudGeo3D.setDrawRange(0, iPtr);
}

/**
 * プレイヤー位置に基づき 3D / 2D 雲レイヤーを O(1) で同期
 */
export function updateCloudGrid(scene, playerPos) {
    _lastSceneRef = scene;
    if (playerPos) {
        _lastPlayerPosRef.copy(playerPos);
        _hasPlayerPosRef = true;
    }

    if (!cloudTexture) return;
    if (cloudMode === "off") {
        applyCloudVisibility();
        return;
    }

    const px = playerPos.x;
    const pz = playerPos.z;

    if (cloudMode === "fancy") {
        if (cloudMesh) cloudMesh.visible = false;
        const group = ensureCloudMesh3D(scene);
        if (!group) return;
        group.visible = true;

        const cx = Math.floor((px + cloudScrollBlocks + CLOUD_PHASE_HALF) / cloudCellSize);
        const cz = Math.floor((pz - CLOUD_PHASE_HALF) / cloudCellSize);
        if (cx !== lastCenterCellX || cz !== lastCenterCellZ) {
            lastCenterCellX = cx;
            lastCenterCellZ = cz;
            rebuildCloud3DGeometry(cx, cz);
        }

        const gx = cx * cloudCellSize - cloudScrollBlocks - CLOUD_PHASE_HALF;
        const gz = cz * cloudCellSize + CLOUD_PHASE_HALF;
        group.position.set(gx, CLOUD_ALTITUDE, gz);
        _uCloudFadeOffset.value.set(gx - px, gz - pz);
        return;
    }

    // 2D ("fast") モード
    if (cloudGroup3D) cloudGroup3D.visible = false;
    const mesh = ensureCloudMesh(scene);
    if (!mesh) return;
    mesh.visible = true;
    mesh.position.set(px, CLOUD_ALTITUDE, pz);

    // プレーン追従分を UV オフセットで厳密に打ち消し、雲がワールド空間に固定されて流れるようにする
    cloudTexture.offset.set(
        wrapUnit(px * CLOUD_UV_PER_BLOCK + cloudScrollX),
        wrapUnit(-pz * CLOUD_UV_PER_BLOCK)
    );
}

/**
 * 雲の風スクロール進行（2D・3D 共通）
 */
export function updateCloudTiles(delta) {
    if (!cloudTexture) return;
    const period = cloudTexW * cloudCellSize;
    cloudScrollBlocks = (cloudScrollBlocks + CLOUD_SCROLL_BLOCKS_PER_SEC * delta) % period;
    if (cloudScrollBlocks < 0) cloudScrollBlocks += period;
    cloudScrollX = wrapUnit(cloudScrollBlocks * CLOUD_UV_PER_BLOCK);
}

/**
 * 昼夜サイクルに応じた雲の色（Java Edition ClientLevel#getCloudColor 準拠 RGB またはスカラー）を O(1) 更新
 */
export function updateCloudOpacity(playerPos, currentSkyFactor = 1.0) {
    if (currentSkyFactor && typeof currentSkyFactor === "object") {
        lastSkyColor.setRGB(currentSkyFactor.r, currentSkyFactor.g, currentSkyFactor.b);
    } else {
        lastSkyColor.setScalar(currentSkyFactor);
    }

    if (cloudMaterial) {
        cloudMaterial.color.copy(lastSkyColor);
    }
    if (cloudMaterial3DColor) {
        cloudMaterial3DColor.color.copy(lastSkyColor);
    }
}

/**
 * カメラ高さに応じた雲レイヤーの描画順序を O(1) 調整（needsUpdate 再コンパイル不要）
 */
export function adjustCloudLayerDepth(tileOrUnused, camera) {
    if (!camera) return;
    const above = camera.position.y >= CLOUD_ALTITUDE;
    if (above === lastCloudAbove) return;
    lastCloudAbove = above;

    const baseOrder = above ? 15 : 5;
    if (cloudMesh) {
        cloudMesh.renderOrder = baseOrder;
    }
    if (cloudMesh3DDepth && cloudMesh3DColor) {
        cloudMesh3DDepth.renderOrder = baseOrder;
        cloudMesh3DColor.renderOrder = baseOrder + 1;
    }
}