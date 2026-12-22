"use strict";
import * as THREE from './build/three.module.js';
import { camera, scene, getVoxelAtWorld, ChunkSaveManager, blockCollisionBoxCache, getBiomeTintColorAt, sampleWorldLightColor } from './script.js';
import { getBlockMaterials, getBlockMaterialsForState, BLOCK_TYPES, SHARED_SKY_UNIFORM, getBlockConfiguration, applyRotationToCollisionBox, usesConnectionMeta, getRawBlockId, getRawLocalState } from './blocks.js';
import { SHARED_GAMMA_UNIFORM } from './blocks/materials.js';

/* ======================================================
   【three.js r128 最適化版】InstancedMesh パーティクルシステム（64 Draw Calls -> 1 Draw Call）
   ※既存コード完全維持
   ====================================================== */
const PARTICLE_GRID = 4;
const PARTICLE_COUNT = PARTICLE_GRID * PARTICLE_GRID * PARTICLE_GRID; // 64
const PARTICLE_SIZE = 0.5 / PARTICLE_GRID;
const MAX_PARTICLE_BATCHES = 8; // 同時最大 8ブロック（512個）＝最大 8 Draw Calls
const GRAVITY = 9.8 * 0.8;

const particleMeshPool = [];
const activeParticleMeshes = [];
const materialPool = new Map();
let noTextureMaterial = null;

// 全 InstancedMesh で共有する単一ジオメトリ＋静的 aUvOffset (64スロット分の 1/4 タイルUV)
const PARTICLE_INST_GEO = (() => {
    const geo = new THREE.PlaneGeometry(PARTICLE_SIZE, PARTICLE_SIZE).center();
    const offsets = new Float32Array(PARTICLE_COUNT * 2);
    let ptr = 0;
    for (let i = 0; i < PARTICLE_GRID; i++) {
        const u0 = i / PARTICLE_GRID;
        for (let j = 0; j < PARTICLE_GRID; j++) {
            const v0 = j / PARTICLE_GRID;
            for (let k = 0; k < PARTICLE_GRID; k++) {
                offsets[ptr++] = u0;
                offsets[ptr++] = v0;
            }
        }
    }
    geo.setAttribute('aUvOffset', new THREE.InstancedBufferAttribute(offsets, 2));
    return geo;
})();

const _particleShaderKey = () => 'mc_particle_instanced_v2';

function _applyParticleInstancedShader(mat) {
    mat.customProgramCacheKey = _particleShaderKey;
    mat.onBeforeCompile = (shader) => {
        shader.vertexShader = `
            attribute vec2 aUvOffset;
            varying vec3 vParticleColor;
            ${shader.vertexShader}
        `.replace(
            '#include <uv_vertex>',
            `#include <uv_vertex>
            #ifdef USE_UV
                vUv = vUv * 0.25 + aUvOffset;
            #endif`
        ).replace(
            '#include <begin_vertex>',
            `#include <begin_vertex>
            #ifdef USE_INSTANCING_COLOR
                vParticleColor = instanceColor.xyz;
            #else
                vParticleColor = vec3(1.0);
            #endif`
        );
        shader.fragmentShader = `
            varying vec3 vParticleColor;
            ${shader.fragmentShader}
        `.replace(
            '#include <color_fragment>',
            `diffuseColor.rgb *= vParticleColor;`
        );
    };
    return mat;
}

const getOrCreateMaterialForTexture = (texture) => {
    if (!texture) {
        if (!noTextureMaterial) {
            noTextureMaterial = _applyParticleInstancedShader(new THREE.MeshBasicMaterial({
                color: 0xffffff,
                transparent: false,
                alphaTest: 0.5,
                side: THREE.DoubleSide
            }));
        }
        return noTextureMaterial;
    }

    const cached = materialPool.get(texture);
    if (cached) return cached;

    const mat = _applyParticleInstancedShader(new THREE.MeshBasicMaterial({
        color: 0xffffff,
        map: texture,
        transparent: false,
        alphaTest: 0.5,
        side: THREE.DoubleSide
    }));

    materialPool.set(texture, mat);
    return mat;
};

// 行列合成用再利用オブジェクト（ゼロGC）
const _pPosTmp = new THREE.Vector3();
const _pUnitScale = new THREE.Vector3(1, 1, 1);
const _pMat4 = new THREE.Matrix4();
const _pZeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
const _pWhiteColor = new THREE.Color(0xffffff);
const _pTintColor = new THREE.Color(0xffffff);
const _pLightTmp = { r: 1, g: 1, b: 1 };

const _LIGHT_NEIGHBOR_DX = [0, 0, 1, -1, 0, 0];
const _LIGHT_NEIGHBOR_DY = [1, -1, 0, 0, 0, 0];
const _LIGHT_NEIGHBOR_DZ = [0, 0, 0, 0, 1, -1];
const _pLightNeighborTmp = { r: 1, g: 1, b: 1 };

function getParticleEnvLightKey() {
    const skyQ = (SHARED_SKY_UNIFORM.value * 255.0 + 0.5) | 0;
    const gamQ = (SHARED_GAMMA_UNIFORM.value * 255.0 + 0.5) | 0;
    return (skyQ << 8) | gamQ;
}

function encodeParticleCellKey(bx, by, bz) {
    return ((bx & 0x7FF) << 19) | ((by & 0xFF) << 11) | (bz & 0x7FF);
}

function isOpaqueBlockAt(bx, by, bz) {
    const id = getVoxelAtWorld(bx, by, bz, false);
    if (id <= 0 || id === BLOCK_TYPES.SKY) return false;
    const cfg = getBlockConfiguration(id);
    return !!(cfg && cfg.isOpaqueCube === true);
}

function sampleParticleWorldLight(wx, wy, wz, out, shade = 1.0) {
    const bx = Math.floor(wx);
    const by = Math.floor(wy);
    const bz = Math.floor(wz);

    if (!isOpaqueBlockAt(bx, by, bz)) {
        return sampleWorldLightColor(bx, by, bz, out, shade, 1.0);
    }

    // 破壊直前など不透明ブロック中心(光量0)の場合は、非不透明な隣接6面の最大光量を採用
    let foundOpen = false;
    let maxR = 0, maxG = 0, maxB = 0;
    for (let i = 0; i < 6; i++) {
        const nx = bx + _LIGHT_NEIGHBOR_DX[i];
        const ny = by + _LIGHT_NEIGHBOR_DY[i];
        const nz = bz + _LIGHT_NEIGHBOR_DZ[i];
        if (isOpaqueBlockAt(nx, ny, nz)) continue;
        sampleWorldLightColor(nx, ny, nz, _pLightNeighborTmp, shade, 1.0);
        if (!foundOpen || _pLightNeighborTmp.r > maxR) maxR = _pLightNeighborTmp.r;
        if (!foundOpen || _pLightNeighborTmp.g > maxG) maxG = _pLightNeighborTmp.g;
        if (!foundOpen || _pLightNeighborTmp.b > maxB) maxB = _pLightNeighborTmp.b;
        foundOpen = true;
    }
    if (foundOpen) {
        out.r = maxR;
        out.g = maxG;
        out.b = maxB;
        return out;
    }
    return sampleWorldLightColor(bx, by, bz, out, shade, 1.0);
}

function applyWorldLightToTintColor(wx, wy, wz, colorOut, shade = 0.85) {
    sampleParticleWorldLight(wx, wy, wz, _pLightTmp, shade);
    colorOut.r *= _pLightTmp.r;
    colorOut.g *= _pLightTmp.g;
    colorOut.b *= _pLightTmp.b;
    return colorOut;
}

const _particleGrayCache = new WeakMap();
let _particleGrayCanvas = null;
let _particleGrayCtx = null;

function isTextureGrayscale(tex) {
    const img = tex?.image;
    if (!img) return false;
    const cached = _particleGrayCache.get(img);
    if (cached !== undefined) return cached;

    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    if (w <= 0 || h <= 0) return false;

    try {
        if (!_particleGrayCanvas) {
            _particleGrayCanvas = document.createElement("canvas");
            _particleGrayCanvas.width = 16;
            _particleGrayCanvas.height = 16;
            _particleGrayCtx = _particleGrayCanvas.getContext("2d");
        }
        if (!_particleGrayCtx) return false;

        _particleGrayCtx.imageSmoothingEnabled = false;
        _particleGrayCtx.clearRect(0, 0, 16, 16);
        const srcH = (h > w && (h % w) === 0) ? w : h;
        _particleGrayCtx.drawImage(img, 0, 0, w, srcH, 0, 0, 16, 16);

        const data = _particleGrayCtx.getImageData(0, 0, 16, 16).data;
        let opaquePixels = 0;
        let maxChroma = 0;
        for (let i = 0; i < data.length; i += 4) {
            if (data[i + 3] < 128) continue;
            opaquePixels++;
            const diff = Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]);
            if (diff > maxChroma) maxChroma = diff;
        }
        const result = (opaquePixels > 0 && maxChroma <= 12);
        _particleGrayCache.set(img, result);
        return result;
    } catch (_) {
        return false;
    }
}

function pickPrimaryMaterial(mats) {
    if (!mats) return null;
    if (!Array.isArray(mats)) return mats;
    for (let i = 0; i < mats.length; i++) {
        if (mats[i]) return mats[i];
    }
    return null;
}

function resolveBlockParticleVisual(blockType, worldX, worldY, worldZ, explicitMeta = null) {
    const id = blockType | 0;
    const cfg = getBlockConfiguration(id);

    // Java Edition 準拠: 草ブロックの破壊・採掘・足元破片は土テクスチャを使用
    if (id === BLOCK_TYPES.GRASS) {
        const dirtMat = pickPrimaryMaterial(getBlockMaterials(BLOCK_TYPES.DIRT));
        if (dirtMat && dirtMat.map) {
            return { texture: dirtMat.map, tintHex: 0xffffff };
        }
    }

    const bx = Math.floor(worldX);
    const by = Math.floor(worldY);
    const bz = Math.floor(worldZ);
    const meta = (explicitMeta !== null && explicitMeta !== undefined)
        ? (explicitMeta | 0)
        : getRawLocalState(getVoxelAtWorld(bx, by, bz, true));
    const maskedMeta = meta & (cfg?.stateMask ?? 0xFFF);

    const mats = (cfg && cfg.hasStateMaterials)
        ? getBlockMaterialsForState(id, maskedMeta)
        : getBlockMaterials(id);
    const primaryMat = pickPrimaryMaterial(mats);
    const texture = primaryMat?.map || null;

    let tintHex = 0xffffff;
    if (primaryMat && primaryMat.color && primaryMat.color.getHex() !== 0xffffff) {
        tintHex = primaryMat.color.getHex();
    } else if (cfg && typeof cfg.resolveStateVisual === "function") {
        const vis = cfg.resolveStateVisual(maskedMeta);
        const visHex = vis?.color ?? vis?.defaultColor;
        if (typeof visHex === "number" && visHex !== 0xffffff) tintHex = visHex;
    } else if (cfg && cfg._compiledVariants && cfg._compiledVariants[maskedMeta]?.defaultColor !== undefined &&
        cfg._compiledVariants[maskedMeta].defaultColor !== 0xffffff) {
        tintHex = cfg._compiledVariants[maskedMeta].defaultColor;
    } else if (cfg && cfg.defaultColor !== undefined && cfg.defaultColor !== 0xffffff) {
        tintHex = cfg.defaultColor;
    } else {
        const shaderBiomeMode = primaryMat?.userData?.shaderUniforms?.biomeTintMode;
        if (shaderBiomeMode === undefined || shaderBiomeMode === 1) {
            const matBiomeTint = primaryMat?.userData?.biomeTint || primaryMat?.userData?.tintType || null;
            const cfgBiomeTint = (Array.isArray(cfg?.biomeTintFaces) ? null : cfg?.biomeTint)
                || (cfg?.geometryType === "leaves" ? "foliage" : null)
                || (id === BLOCK_TYPES.TALLGRASS ? "grass" : null);
            const biomeTint = matBiomeTint || cfgBiomeTint;

            if (biomeTint && (matBiomeTint || cfgBiomeTint || cfg?.geometryType === "leaves" || isTextureGrayscale(texture))) {
                const resolvedTint = (biomeTint === "water") ? "water" : ((biomeTint === "foliage") ? "foliage" : "grass");
                tintHex = getBiomeTintColorAt(worldX, worldZ, resolvedTint);
            }
        }
    }

    return { texture, tintHex };
}

function acquireParticleInstancedMesh(sharedMat) {
    if (particleMeshPool.length > 0) {
        const mesh = particleMeshPool.pop();
        mesh.material = sharedMat;
        mesh.visible = true;
        return mesh;
    }

    const mesh = new THREE.InstancedMesh(PARTICLE_INST_GEO, sharedMat, PARTICLE_COUNT);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < PARTICLE_COUNT; i++) {
        mesh.setColorAt(i, _pWhiteColor);
    }
    if (mesh.instanceColor) mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mesh.userData.state = {
        posX: new Float32Array(PARTICLE_COUNT),
        posY: new Float32Array(PARTICLE_COUNT),
        posZ: new Float32Array(PARTICLE_COUNT),
        velX: new Float32Array(PARTICLE_COUNT),
        velY: new Float32Array(PARTICLE_COUNT),
        velZ: new Float32Array(PARTICLE_COUNT),
        elapsed: new Float32Array(PARTICLE_COUNT),
        lifetime: new Float32Array(PARTICLE_COUNT),
        alive: new Uint8Array(PARTICLE_COUNT),
        sleeping: new Uint8Array(PARTICLE_COUNT),
        lastCellKey: new Int32Array(PARTICLE_COUNT),
        baseR: 1.0,
        baseG: 1.0,
        baseB: 1.0,
        lastEnvKey: -1,
        aliveCount: 0
    };
    return mesh;
}

function releaseParticleInstancedMesh(mesh) {
    mesh.visible = false;
    if (mesh.parent) mesh.parent.remove(mesh);
    if (particleMeshPool.length < MAX_PARTICLE_BATCHES) {
        particleMeshPool.push(mesh);
    } else {
        mesh.dispose();
    }
}

/**
 * マイクラ準拠の破壊パーティクルを 1 InstancedMesh（1 Draw Call）で一括生成
 */
export const createMinecraftBreakParticles = (pos, blockType, lifetime = 3.0, metadata = null) => {
    while (activeParticleMeshes.length >= MAX_PARTICLE_BATCHES) {
        const oldest = activeParticleMeshes.shift();
        releaseParticleInstancedMesh(oldest);
    }

    const { texture, tintHex } = resolveBlockParticleVisual(blockType, pos.x, pos.y, pos.z, metadata);
    const sharedMat = getOrCreateMaterialForTexture(texture);
    const instMesh = acquireParticleInstancedMesh(sharedMat);
    const st = instMesh.userData.state;

    _pTintColor.setHex(tintHex);
    st.baseR = _pTintColor.r;
    st.baseG = _pTintColor.g;
    st.baseB = _pTintColor.b;
    st.lastEnvKey = getParticleEnvLightKey();
    const originCellKey = encodeParticleCellKey(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
    applyWorldLightToTintColor(pos.x, pos.y, pos.z, _pTintColor, 0.85);
    for (let i = 0; i < PARTICLE_COUNT; i++) {
        instMesh.setColorAt(i, _pTintColor);
        st.lastCellKey[i] = originCellKey;
    }
    if (instMesh.instanceColor) instMesh.instanceColor.needsUpdate = true;

    const invGrid = 1 / PARTICLE_GRID;
    const baseOffset = 0.5 * invGrid - 0.5;
    const camQuat = camera.quaternion;
    const ox = pos.x, oy = pos.y, oz = pos.z;

    let slot = 0;
    for (let i = 0; i < PARTICLE_GRID; i++) {
        const xBase = i * invGrid + baseOffset;
        for (let j = 0; j < PARTICLE_GRID; j++) {
            const yBase = j * invGrid + baseOffset;
            for (let k = 0; k < PARTICLE_GRID; k++) {
                const zBase = k * invGrid + baseOffset;

                const px = ox + xBase + (Math.random() - 0.5) * 0.05;
                const py = oy + yBase + (Math.random() - 0.5) * 0.05;
                const pz = oz + zBase + (Math.random() - 0.5) * 0.05;

                st.posX[slot] = px;
                st.posY[slot] = py;
                st.posZ[slot] = pz;
                st.velX[slot] = (Math.random() - 0.5) * 2;
                st.velY[slot] = Math.random() * 2;
                st.velZ[slot] = (Math.random() - 0.5) * 2;
                st.elapsed[slot] = 0;
                st.lifetime[slot] = 0.2 + Math.random() * (lifetime - 0.2);
                st.alive[slot] = 1;
                st.sleeping[slot] = 0;

                _pPosTmp.set(px, py, pz);
                _pMat4.compose(_pPosTmp, camQuat, _pUnitScale);
                instMesh.setMatrixAt(slot, _pMat4);
                slot++;
            }
        }
    }

    st.aliveCount = PARTICLE_COUNT;
    instMesh.instanceMatrix.needsUpdate = true;

    scene.add(instMesh);
    activeParticleMeshes.push(instMesh);
    return instMesh;
};

const PUSH_DIRS = [
    { x: 1, z: 0 }, { x: -1, z: 0 },
    { x: 0, z: 1 }, { x: 0, z: -1 }
];
const _validCandidates = new Array(4);
const _tempRotatedBox = new THREE.Box3();

export const updateBlockParticles = delta => {
    updateAddedParticles(delta);

    const meshes = activeParticleMeshes;
    if (meshes.length === 0) return;

    const camQuat = camera.quaternion;
    const envKey = getParticleEnvLightKey();

    for (let mi = meshes.length - 1; mi >= 0; mi--) {
        const instMesh = meshes[mi];
        const st = instMesh.userData.state;
        const posX = st.posX, posY = st.posY, posZ = st.posZ;
        const velX = st.velX, velY = st.velY, velZ = st.velZ;
        const elapsed = st.elapsed, lifetime = st.lifetime, alive = st.alive, sleeping = st.sleeping;
        const lastCellKey = st.lastCellKey;
        const envChanged = (st.lastEnvKey !== envKey);
        st.lastEnvKey = envKey;
        let colorDirty = false;

        for (let slot = 0; slot < PARTICLE_COUNT; slot++) {
            if (alive[slot] === 0) continue;

            if (elapsed[slot] >= lifetime[slot]) {
                alive[slot] = 0;
                sleeping[slot] = 0;
                st.aliveCount--;
                instMesh.setMatrixAt(slot, _pZeroMatrix);
                continue;
            }
            elapsed[slot] += delta;

            if (sleeping[slot] === 1) {
                if (envChanged) {
                    _pTintColor.setRGB(st.baseR, st.baseG, st.baseB);
                    applyWorldLightToTintColor(posX[slot], posY[slot], posZ[slot], _pTintColor, 0.85);
                    instMesh.setColorAt(slot, _pTintColor);
                    colorDirty = true;
                }
                _pPosTmp.set(posX[slot], posY[slot], posZ[slot]);
                _pMat4.compose(_pPosTmp, camQuat, _pUnitScale);
                instMesh.setMatrixAt(slot, _pMat4);
                continue;
            }

            let px = posX[slot] + velX[slot] * delta;
            let py = posY[slot] + velY[slot] * delta;
            let pz = posZ[slot] + velZ[slot] * delta;

            let vx = velX[slot] * 0.98;
            let vy = velY[slot] - GRAVITY * delta;
            let vz = velZ[slot] * 0.98;

            const bx = Math.floor(px);
            const by = Math.floor(py);
            const bz = Math.floor(pz);

            const pCx = bx >> 4;
            const pCz = bz >> 4;
            const rawVoxel = ChunkSaveManager.getBlock(pCx, pCz, bx & 15, by, bz & 15)
                ?? getVoxelAtWorld(bx, by, bz, true);

            const id = getRawBlockId(rawVoxel);
            const metadata = getRawLocalState(rawVoxel);

            if (id !== BLOCK_TYPES.SKY && id !== BLOCK_TYPES.WATER) {
                const cfg = getBlockConfiguration(id);
                if (!cfg || cfg.collision !== false) {
                    let topY = by + 1.0;

                    const relBoxes = blockCollisionBoxCache ? blockCollisionBoxCache.get(id) : null;
                    if (relBoxes && relBoxes.length > 0) {
                        const isConnBlock = usesConnectionMeta(id);
                        let maxBoxY = -Infinity;
                        for (let j = 0; j < relBoxes.length; j++) {
                            if (isConnBlock) {
                                if (relBoxes[j].max.y > maxBoxY) maxBoxY = relBoxes[j].max.y;
                            } else {
                                _tempRotatedBox.makeEmpty();
                                applyRotationToCollisionBox(relBoxes[j], metadata, _tempRotatedBox);
                                if (_tempRotatedBox.max.y > maxBoxY) maxBoxY = _tempRotatedBox.max.y;
                            }
                        }
                        topY = by + maxBoxY;
                    } else {
                        topY = by + getBlockHeight(id);
                    }

                    if (vy < 0 && py >= topY - 0.1 && py <= topY + 0.2) {
                        py = topY;
                        vy = 0;
                        vx *= 0.7;
                        vz *= 0.7;
                        if ((vx * vx + vz * vz) < 0.0004) {
                            vx = 0;
                            vz = 0;
                            sleeping[slot] = 1;
                        }
                    } else if (py < topY - 0.1) {
                        let validCount = 0;
                        for (let di = 0; di < 4; di++) {
                            const dir = PUSH_DIRS[di];
                            const cx = bx + dir.x;
                            const cz = bz + dir.z;

                            const rawSideVoxel = ((cx >> 4) === pCx && (cz >> 4) === pCz)
                                ? (ChunkSaveManager.getBlock(pCx, pCz, cx & 15, by, cz & 15) ?? getVoxelAtWorld(cx, by, cz, true))
                                : getVoxelAtWorld(cx, by, cz, true);

                            const sideId = getRawBlockId(rawSideVoxel);
                            if (sideId === BLOCK_TYPES.SKY || sideId === BLOCK_TYPES.WATER) {
                                _validCandidates[validCount++] = dir;
                            }
                        }

                        if (validCount > 0) {
                            const chosenDir = _validCandidates[(Math.random() * validCount) | 0];
                            px += chosenDir.x * 0.1;
                            pz += chosenDir.z * 0.1;
                            vx = chosenDir.x * 1.5;
                            vz = chosenDir.z * 1.5;
                            vy = 0;
                        } else {
                            alive[slot] = 0;
                            st.aliveCount--;
                            instMesh.setMatrixAt(slot, _pZeroMatrix);
                            continue;
                        }
                    }
                }
            }

            posX[slot] = px; posY[slot] = py; posZ[slot] = pz;
            velX[slot] = vx; velY[slot] = vy; velZ[slot] = vz;

            const cellKey = encodeParticleCellKey(Math.floor(px), Math.floor(py), Math.floor(pz));
            if (envChanged || lastCellKey[slot] !== cellKey) {
                lastCellKey[slot] = cellKey;
                _pTintColor.setRGB(st.baseR, st.baseG, st.baseB);
                applyWorldLightToTintColor(px, py, pz, _pTintColor, 0.85);
                instMesh.setColorAt(slot, _pTintColor);
                colorDirty = true;
            }

            _pPosTmp.set(px, py, pz);
            _pMat4.compose(_pPosTmp, camQuat, _pUnitScale);
            instMesh.setMatrixAt(slot, _pMat4);
        }

        if (st.aliveCount <= 0) {
            releaseParticleInstancedMesh(instMesh);
            meshes.splice(mi, 1);
        } else {
            instMesh.instanceMatrix.needsUpdate = true;
            if (colorDirty && instMesh.instanceColor) {
                instMesh.instanceColor.needsUpdate = true;
            }
        }
    }
};

/**
 * ブロックIDから正確な高さを返す（フルブロック、ハーフブロック、階段、カーペット対応）
 */
function getBlockHeight(id) {
    const config = getBlockConfiguration(id);
    if (!config || config.collision === false) return 0.0;

    if (typeof config.height === "number") {
        return config.height;
    }

    switch (config.geometryType) {
        case "slab":
            return 0.5;
        case "carpet":
            return 0.0625;
        case "stairs":
            return 1.0;
        default:
            return 1.0;
    }
}

/* ======================================================
   【新規追加ブロック】Java Edition 完全準拠 採掘破片 ＆ 環境エフェクトパーティクル
   ※上記既存コードとは完全分離（固定 20 TPS 離散物理 ＋ 8x8 ドット絵コマ送り）
   ====================================================== */
const JAVA_TICK_DT = 1.0 / 20.0;
let addedTickAccum = 0.0;
const _addScaleTmp = new THREE.Vector3(1, 1, 1);
const _addVelTmp = { x: 0, y: 0, z: 0 };

function computeJavaParticleVel(vx, vy, vz, out) {
    const xd = vx + (Math.random() * 2.0 - 1.0) * 0.4;
    const yd = vy + (Math.random() * 2.0 - 1.0) * 0.4;
    const zd = vz + (Math.random() * 2.0 - 1.0) * 0.4;
    const speed = (Math.random() + Math.random() + 1.0) * 0.15;
    const len = Math.hypot(xd, yd, zd) || 1.0;
    const scale = (speed / len) * 0.4;
    out.x = xd * scale;
    out.y = yd * scale + 0.1;
    out.z = zd * scale;
}

// --- A. 単粒ブロック破片プール（採掘ひび割れ crack / ダッシュ足元 sprint / 着地） ---
const CRACK_SLOTS = 48;
const MAX_CRACK_BUCKETS = 4;
const crackBuckets = [];

function createCrackBucket(texture) {
    const geo = new THREE.PlaneGeometry(1, 1).center();
    const uvOffsets = new Float32Array(CRACK_SLOTS * 2);
    const uvAttr = new THREE.InstancedBufferAttribute(uvOffsets, 2);
    uvAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aUvOffset', uvAttr);

    const mat = getOrCreateMaterialForTexture(texture);
    const mesh = new THREE.InstancedMesh(geo, mat, CRACK_SLOTS);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    for (let i = 0; i < CRACK_SLOTS; i++) {
        mesh.setMatrixAt(i, _pZeroMatrix);
        mesh.setColorAt(i, _pWhiteColor);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) {
        mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
        mesh.instanceColor.needsUpdate = true;
    }
    mesh.visible = false;
    scene.add(mesh);

    return {
        texture,
        mesh,
        uvAttr,
        posX: new Float32Array(CRACK_SLOTS),
        posY: new Float32Array(CRACK_SLOTS),
        posZ: new Float32Array(CRACK_SLOTS),
        prevX: new Float32Array(CRACK_SLOTS),
        prevY: new Float32Array(CRACK_SLOTS),
        prevZ: new Float32Array(CRACK_SLOTS),
        velX: new Float32Array(CRACK_SLOTS),
        velY: new Float32Array(CRACK_SLOTS),
        velZ: new Float32Array(CRACK_SLOTS),
        size: new Float32Array(CRACK_SLOTS),
        age: new Int16Array(CRACK_SLOTS),
        lifetime: new Int16Array(CRACK_SLOTS),
        onGround: new Uint8Array(CRACK_SLOTS),
        sleeping: new Uint8Array(CRACK_SLOTS),
        alive: new Uint8Array(CRACK_SLOTS),
        baseR: new Float32Array(CRACK_SLOTS),
        baseG: new Float32Array(CRACK_SLOTS),
        baseB: new Float32Array(CRACK_SLOTS),
        lastCellKey: new Int32Array(CRACK_SLOTS),
        lastEnvKey: -1,
        aliveCount: 0,
        cursor: 0,
        lastUsed: 0
    };
}

function getOrAcquireCrackBucket(texture) {
    const now = performance.now();
    for (let i = 0; i < crackBuckets.length; i++) {
        if (crackBuckets[i].texture === texture) {
            crackBuckets[i].lastUsed = now;
            if (crackBuckets[i].mesh.parent !== scene) scene.add(crackBuckets[i].mesh);
            return crackBuckets[i];
        }
    }
    if (crackBuckets.length < MAX_CRACK_BUCKETS) {
        const b = createCrackBucket(texture);
        b.lastUsed = now;
        crackBuckets.push(b);
        return b;
    }

    let target = crackBuckets[0];
    for (let i = 1; i < crackBuckets.length; i++) {
        const cand = crackBuckets[i];
        if (cand.aliveCount === 0 && target.aliveCount > 0) target = cand;
        else if (cand.lastUsed < target.lastUsed) target = cand;
    }
    target.texture = texture;
    target.mesh.material = getOrCreateMaterialForTexture(texture);
    if (target.mesh.parent !== scene) scene.add(target.mesh);
    target.alive.fill(0);
    target.aliveCount = 0;
    for (let i = 0; i < CRACK_SLOTS; i++) {
        target.mesh.setMatrixAt(i, _pZeroMatrix);
    }
    target.mesh.instanceMatrix.needsUpdate = true;
    target.lastUsed = now;
    return target;
}

function pushJavaShard(blockType, x, y, z, rawVx, rawVy, rawVz, power, sizeScale, metadata = null, blockX = x, blockY = y, blockZ = z) {
    const { texture, tintHex } = resolveBlockParticleVisual(blockType, blockX, blockY, blockZ, metadata);
    if (!texture) return;
    const b = getOrAcquireCrackBucket(texture);

    let slot = -1;
    for (let i = 0; i < CRACK_SLOTS; i++) {
        const idx = (b.cursor + i) % CRACK_SLOTS;
        if (b.alive[idx] === 0) {
            slot = idx;
            break;
        }
    }
    if (slot < 0) {
        slot = b.cursor;
        b.aliveCount = Math.max(0, b.aliveCount - 1);
    }
    b.cursor = (slot + 1) % CRACK_SLOTS;

    computeJavaParticleVel(rawVx, rawVy, rawVz, _addVelTmp);
    const fullSize = (0.1 * (Math.random() * 0.5 + 0.5)) * 2.0 * sizeScale;
    const lifeTicks = Math.max(4, Math.floor(4.0 / (Math.random() * 0.9 + 0.1)));

    b.posX[slot] = b.prevX[slot] = x;
    b.posY[slot] = b.prevY[slot] = y;
    b.posZ[slot] = b.prevZ[slot] = z;
    b.velX[slot] = _addVelTmp.x * power;
    b.velY[slot] = (_addVelTmp.y - 0.1) * power + 0.1;
    b.velZ[slot] = _addVelTmp.z * power;
    b.size[slot] = fullSize;
    b.age[slot] = 0;
    b.lifetime[slot] = lifeTicks;
    b.onGround[slot] = 0;
    b.sleeping[slot] = 0;
    b.alive[slot] = 1;
    b.aliveCount++;

    b.uvAttr.setXY(slot, Math.random() * 0.75, Math.random() * 0.75);
    b.uvAttr.needsUpdate = true;

    _pTintColor.setHex(tintHex);
    b.baseR[slot] = _pTintColor.r;
    b.baseG[slot] = _pTintColor.g;
    b.baseB[slot] = _pTintColor.b;
    b.lastCellKey[slot] = encodeParticleCellKey(Math.floor(x), Math.floor(y), Math.floor(z));
    b.lastEnvKey = getParticleEnvLightKey();
    applyWorldLightToTintColor(x, y, z, _pTintColor, 0.85);
    b.mesh.setColorAt(slot, _pTintColor);
    if (b.mesh.instanceColor) b.mesh.instanceColor.needsUpdate = true;

    _pPosTmp.set(x, y, z);
    _addScaleTmp.setScalar(fullSize);
    _pMat4.compose(_pPosTmp, camera.quaternion, _addScaleTmp);
    b.mesh.setMatrixAt(slot, _pMat4);
    b.mesh.instanceMatrix.needsUpdate = true;
    b.mesh.visible = true;
}

/**
 * サバイバル採掘中の 1 粒ひび割れ破片（Java Edition ParticleEngine#crack 準拠）
 */
export function spawnBlockCrackParticle(hitPoint, hitNormal, blockType, metadata = null) {
    if (!hitPoint || !hitNormal) return;
    const nx = hitNormal.x || 0;
    const ny = hitNormal.y || 0;
    const nz = hitNormal.z || 0;

    const bx = Math.floor(hitPoint.x - nx * 0.01);
    const by = Math.floor(hitPoint.y - ny * 0.01);
    const bz = Math.floor(hitPoint.z - nz * 0.01);

    let px = bx + 0.1 + Math.random() * 0.8;
    let py = by + 0.1 + Math.random() * 0.8;
    let pz = bz + 0.1 + Math.random() * 0.8;

    if (nx < -0.5) px = bx - 0.1;
    else if (nx > 0.5) px = bx + 1.1;
    if (ny < -0.5) py = by - 0.1;
    else if (ny > 0.5) py = by + 1.1;
    if (nz < -0.5) pz = bz - 0.1;
    else if (nz > 0.5) pz = bz + 1.1;

    pushJavaShard(blockType, px, py, pz, 0, 0, 0, 0.2, 0.6, metadata, bx, by, bz);
}

/**
 * ダッシュ歩行・高所着地時の足元破片（Java Edition Entity#spawnSprintParticle 準拠）
 */
export function spawnBlockSprintParticle(x, y, z, blockType, count = 1, power = 1.0) {
    const n = Math.max(1, Math.min(12, count | 0));
    const bx = Math.floor(x);
    const by = Math.floor(y - 0.15);
    const bz = Math.floor(z);
    for (let i = 0; i < n; i++) {
        const px = x + (Math.random() - 0.5) * 0.6;
        const py = y + 0.1;
        const pz = z + (Math.random() - 0.5) * 0.6;
        pushJavaShard(blockType, px, py, pz, 0, 0.15, 0, 0.45 * power, 0.8, null, bx, by, bz);
    }
}

function tickCrackBuckets20() {
    const envKey = getParticleEnvLightKey();
    for (let bi = 0; bi < crackBuckets.length; bi++) {
        const b = crackBuckets[bi];
        if (b.aliveCount === 0) continue;
        const envChanged = (b.lastEnvKey !== envKey);
        b.lastEnvKey = envKey;
        let colorDirty = false;

        for (let slot = 0; slot < CRACK_SLOTS; slot++) {
            if (b.alive[slot] === 0) continue;

            b.prevX[slot] = b.posX[slot];
            b.prevY[slot] = b.posY[slot];
            b.prevZ[slot] = b.posZ[slot];

            b.age[slot]++;
            if (b.age[slot] >= b.lifetime[slot]) {
                b.alive[slot] = 0;
                b.sleeping[slot] = 0;
                b.aliveCount--;
                b.mesh.setMatrixAt(slot, _pZeroMatrix);
                continue;
            }

            if (b.sleeping[slot] === 1) {
                if (envChanged) {
                    _pTintColor.setRGB(b.baseR[slot], b.baseG[slot], b.baseB[slot]);
                    applyWorldLightToTintColor(b.posX[slot], b.posY[slot], b.posZ[slot], _pTintColor, 0.85);
                    b.mesh.setColorAt(slot, _pTintColor);
                    colorDirty = true;
                }
                continue;
            }

            let vx = b.velX[slot];
            let vy = b.velY[slot] - 0.04;
            let vz = b.velZ[slot];

            let px = b.posX[slot] + vx;
            let py = b.posY[slot] + vy;
            let pz = b.posZ[slot] + vz;

            const bx = Math.floor(px), by = Math.floor(py), bz = Math.floor(pz);
            const raw = getVoxelAtWorld(bx, by, bz, true);
            const id = getRawBlockId(raw);
            if (id !== BLOCK_TYPES.SKY && id !== BLOCK_TYPES.WATER && id !== BLOCK_TYPES.LAVA) {
                const cfg = getBlockConfiguration(id);
                if (!cfg || cfg.collision !== false) {
                    const topY = by + getBlockHeight(id);
                    if (vy < 0 && py < topY && b.prevY[slot] >= topY - 0.25) {
                        py = topY + 0.01;
                        vy = 0;
                        b.onGround[slot] = 1;
                    } else {
                        vx = 0;
                        vz = 0;
                    }
                } else {
                    b.onGround[slot] = 0;
                }
            } else {
                b.onGround[slot] = 0;
            }

            vx *= 0.98;
            vy *= 0.98;
            vz *= 0.98;
            if (b.onGround[slot] === 1) {
                vx *= 0.7;
                vz *= 0.7;
                if (vy === 0 && (vx * vx + vz * vz) < 0.00001) {
                    vx = 0;
                    vz = 0;
                    b.sleeping[slot] = 1;
                }
            }

            b.posX[slot] = px; b.posY[slot] = py; b.posZ[slot] = pz;
            b.velX[slot] = vx; b.velY[slot] = vy; b.velZ[slot] = vz;

            const cellKey = encodeParticleCellKey(bx, by, bz);
            if (envChanged || b.lastCellKey[slot] !== cellKey) {
                b.lastCellKey[slot] = cellKey;
                _pTintColor.setRGB(b.baseR[slot], b.baseG[slot], b.baseB[slot]);
                applyWorldLightToTintColor(px, py, pz, _pTintColor, 0.85);
                b.mesh.setColorAt(slot, _pTintColor);
                colorDirty = true;
            }
        }

        if (colorDirty && b.mesh.instanceColor) {
            b.mesh.instanceColor.needsUpdate = true;
        }
        if (b.aliveCount <= 0) {
            b.aliveCount = 0;
            b.mesh.visible = false;
            b.mesh.instanceMatrix.needsUpdate = true;
        }
    }
}

function renderCrackBucketsInterpolated(partialTick) {
    const camQuat = camera.quaternion;
    const t = partialTick < 0 ? 0 : (partialTick > 1 ? 1 : partialTick);

    for (let bi = 0; bi < crackBuckets.length; bi++) {
        const b = crackBuckets[bi];
        if (b.aliveCount === 0) continue;

        for (let slot = 0; slot < CRACK_SLOTS; slot++) {
            if (b.alive[slot] === 0) continue;
            const rx = b.prevX[slot] + (b.posX[slot] - b.prevX[slot]) * t;
            const ry = b.prevY[slot] + (b.posY[slot] - b.prevY[slot]) * t;
            const rz = b.prevZ[slot] + (b.posZ[slot] - b.prevZ[slot]) * t;
            _pPosTmp.set(rx, ry, rz);
            _addScaleTmp.setScalar(b.size[slot]);
            _pMat4.compose(_pPosTmp, camQuat, _addScaleTmp);
            b.mesh.setMatrixAt(slot, _pMat4);
        }
        b.mesh.instanceMatrix.needsUpdate = true;
    }
}

// --- B. Java Edition 16x16 スプライトシート ＆ 環境エフェクトプール (1 Draw Call) ---
function drawAsciiSprite(ctx, col, row, lines, palette) {
    const ox = col * 8;
    const oy = row * 8;
    for (let y = 0; y < 8; y++) {
        const line = lines[y];
        if (!line) continue;
        for (let x = 0; x < 8; x++) {
            const color = palette[line[x]];
            if (!color) continue;
            ctx.fillStyle = color;
            ctx.fillRect(ox + x, oy + y, 1, 1);
        }
    }
}

function createJavaParticleSpriteSheet() {
    const canvas = document.createElement("canvas");
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.clearRect(0, 0, 128, 128);

    const W = { '#': '#ffffff', '+': '#d8d8d8' };
    const GENERIC_SPRITES = [
        ["........", "........", "........", "...##...", "...##...", "........", "........", "........"],
        ["........", "........", "...++...", "..+##+..", "..+##+..", "...++...", "........", "........"],
        ["........", "........", "..+##+..", "..####..", "..####..", "..+##+..", "........", "........"],
        ["........", "...++...", "..####..", ".+####+.", "..####..", "...++...", "........", "........"],
        ["........", "..+##+..", ".######.", ".######.", ".+####+.", "..+##+..", "........", "........"],
        ["...++...", ".+####+.", ".######.", "+######+", ".######.", ".+####+.", "...++...", "........"],
        ["..+##+..", ".######.", "########", "########", "########", ".######.", "..+##+..", "........"],
        ["..####..", ".######.", "########", "########", "########", "########", ".######.", "..####.."]
    ];
    for (let i = 0; i < 8; i++) drawAsciiSprite(ctx, i, 0, GENERIC_SPRITES[i], W);

    const SPLASH_PAL = { '#': '#ffffff', '+': '#cce8ff' };
    const SPLASH_SPRITES = [
        ["........", "........", "...++...", "..+##+..", "..+##+..", "...++...", "........", "........"],
        ["........", "...++...", "..+##+..", ".+####+.", "..####..", "...++...", "........", "........"],
        ["..+..+..", ".+#..#+.", "..+..+..", "........", ".+#..#+.", "..+..+..", "........", "........"],
        ["........", ".+....+.", "........", "........", "....+...", ".+......", "........", "........"]
    ];
    for (let i = 0; i < 4; i++) drawAsciiSprite(ctx, i, 1, SPLASH_SPRITES[i], SPLASH_PAL);

    drawAsciiSprite(ctx, 0, 2, [
        "........", "..++++..", ".+#..++.", ".+#...+.", ".+....+.", ".++..++.", "..++++..", "........"
    ], { '#': '#ffffff', '+': '#a8dcff' });

    drawAsciiSprite(ctx, 0, 3, [
        "........", "...oo...", "..oYYo..", "..oWWo..", ".oYWWYo.", ".oYYYYo.", "..oooo..", "........"
    ], { 'W': '#ffffcc', 'Y': '#ffdd44', 'o': '#ff7711' });

    drawAsciiSprite(ctx, 1, 3, [
        "........", "..oooo..", ".oYYYYo.", ".oYWWYo.", ".oYYYYo.", "..oooo..", "........", "........"
    ], { 'W': '#ffffaa', 'Y': '#ffaa11', 'o': '#cc3300' });

    drawAsciiSprite(ctx, 1, 4, [
        "...##...", "...##...", "..####..", "########", "########", "..####..", "...##...", "...##..."
    ], W);

    drawAsciiSprite(ctx, 0, 5, [
        "........", ".##..##.", "#+#####.", "########", ".######.", "..####..", "...##...", "........"
    ], { '#': '#ee1111', '+': '#ff8888' });

    const tex = new THREE.CanvasTexture(canvas);
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return tex;
}

const EFFECT_MAX_PARTICLES = 256;
const TYPE_SMOKE = 0;
const TYPE_LARGE_SMOKE = 1;
const TYPE_FLAME = 2;
const TYPE_REDSTONE = 3;
const TYPE_LAVA = 4;
const TYPE_SPLASH = 5;
const TYPE_BUBBLE = 6;
const TYPE_CRIT = 7;
const TYPE_HEART = 8;

const TYPE_NAME_TO_ID = Object.freeze({
    smoke: TYPE_SMOKE,
    large_smoke: TYPE_LARGE_SMOKE,
    flame: TYPE_FLAME,
    redstone: TYPE_REDSTONE,
    lava: TYPE_LAVA,
    splash: TYPE_SPLASH,
    bubble: TYPE_BUBBLE,
    crit: TYPE_CRIT,
    heart: TYPE_HEART
});

const EffectPool = (() => {
    let initialized = false;
    let mesh = null;
    let colorAttr = null;
    let tileUvAttr = null;

    const typeArr = new Uint8Array(EFFECT_MAX_PARTICLES);
    const posX = new Float32Array(EFFECT_MAX_PARTICLES);
    const posY = new Float32Array(EFFECT_MAX_PARTICLES);
    const posZ = new Float32Array(EFFECT_MAX_PARTICLES);
    const prevX = new Float32Array(EFFECT_MAX_PARTICLES);
    const prevY = new Float32Array(EFFECT_MAX_PARTICLES);
    const prevZ = new Float32Array(EFFECT_MAX_PARTICLES);
    const velX = new Float32Array(EFFECT_MAX_PARTICLES);
    const velY = new Float32Array(EFFECT_MAX_PARTICLES);
    const velZ = new Float32Array(EFFECT_MAX_PARTICLES);
    const baseSize = new Float32Array(EFFECT_MAX_PARTICLES);
    const age = new Int16Array(EFFECT_MAX_PARTICLES);
    const lifetime = new Int16Array(EFFECT_MAX_PARTICLES);
    const alive = new Uint8Array(EFFECT_MAX_PARTICLES);
    const baseR = new Float32Array(EFFECT_MAX_PARTICLES);
    const baseG = new Float32Array(EFFECT_MAX_PARTICLES);
    const baseB = new Float32Array(EFFECT_MAX_PARTICLES);
    const lastCellKey = new Int32Array(EFFECT_MAX_PARTICLES);
    let lastEnvKey = -1;
    let aliveCount = 0;
    let cursor = 0;

    function setTileUV(slot, col, row) {
        tileUvAttr.setXY(slot, col * 0.0625, 1.0 - (row + 1) * 0.0625);
    }

    function updateSpriteFrameForSlot(slot) {
        const t = typeArr[slot];
        const a = age[slot];
        const life = Math.max(1, lifetime[slot]);

        if (t === TYPE_SMOKE || t === TYPE_LARGE_SMOKE || t === TYPE_REDSTONE) {
            const frame = Math.max(0, Math.min(7, 7 - Math.floor((a * 8) / life)));
            setTileUV(slot, frame, 0);
        } else if (t === TYPE_SPLASH) {
            setTileUV(slot, Math.min(3, Math.floor((a * 4) / life)), 1);
        } else if (t === TYPE_BUBBLE) {
            setTileUV(slot, 0, 2);
        } else if (t === TYPE_FLAME) {
            setTileUV(slot, 0, 3);
        } else if (t === TYPE_LAVA) {
            setTileUV(slot, 1, 3);
        } else if (t === TYPE_CRIT) {
            setTileUV(slot, 1, 4);
        } else if (t === TYPE_HEART) {
            setTileUV(slot, 0, 5);
        }
    }

    function computeRenderSizeForSlot(slot, partialTick) {
        const t = typeArr[slot];
        const f = Math.min(1.0, (age[slot] + partialTick) / Math.max(1, lifetime[slot]));
        const sz = baseSize[slot];

        if (t === TYPE_FLAME) return sz * (1.0 - f * f * 0.5);
        if (t === TYPE_LAVA) return sz * Math.max(0.05, 1.0 - f * f);
        if (t === TYPE_SMOKE || t === TYPE_LARGE_SMOKE || t === TYPE_REDSTONE || t === TYPE_CRIT || t === TYPE_HEART) {
            return sz * Math.max(0.15, Math.min(1.0, f * 32.0));
        }
        return sz;
    }

    function ensureInit() {
        if (initialized) {
            if (mesh && mesh.parent !== scene) scene.add(mesh);
            return;
        }
        initialized = true;

        const geo = new THREE.PlaneGeometry(1, 1).center();
        const colors = new Float32Array(EFFECT_MAX_PARTICLES * 3);
        colors.fill(1.0);
        colorAttr = new THREE.InstancedBufferAttribute(colors, 3);
        colorAttr.setUsage(THREE.DynamicDrawUsage);
        geo.setAttribute('aEffectColor', colorAttr);

        const tileUvs = new Float32Array(EFFECT_MAX_PARTICLES * 2);
        tileUvAttr = new THREE.InstancedBufferAttribute(tileUvs, 2);
        tileUvAttr.setUsage(THREE.DynamicDrawUsage);
        geo.setAttribute('aTileUv', tileUvAttr);

        const proceduralSheet = createJavaParticleSpriteSheet();
        const mat = new THREE.MeshBasicMaterial({
            color: 0xffffff,
            map: proceduralSheet,
            transparent: false,
            alphaTest: 0.5,
            side: THREE.DoubleSide
        });

        // Java Edition 標準パスを優先ロードし、存在すれば内蔵シートと差し替える
        const javaParticlePaths = [
            "assets/minecraft/textures/particle/particles.png",
            "textures/particle/particles.png"
        ];
        const texLoader = new THREE.TextureLoader();
        const tryLoadJavaSheet = (pathIdx) => {
            if (pathIdx >= javaParticlePaths.length) return;
            texLoader.load(
                javaParticlePaths[pathIdx],
                (loadedTex) => {
                    loadedTex.magFilter = THREE.NearestFilter;
                    loadedTex.minFilter = THREE.NearestFilter;
                    loadedTex.generateMipmaps = false;
                    loadedTex.needsUpdate = true;
                    mat.map = loadedTex;
                    mat.needsUpdate = true;
                    if (proceduralSheet) proceduralSheet.dispose();
                },
                undefined,
                () => tryLoadJavaSheet(pathIdx + 1)
            );
        };
        tryLoadJavaSheet(0);

        mat.customProgramCacheKey = () => 'mc_java_effect_sheet_v2';
        mat.onBeforeCompile = (shader) => {
            shader.vertexShader = `
                attribute vec3 aEffectColor;
                attribute vec2 aTileUv;
                varying vec3 vEffectColor;
                ${shader.vertexShader}
            `.replace(
                '#include <uv_vertex>',
                `#include <uv_vertex>
                #ifdef USE_UV
                    vUv = vUv * 0.0625 + aTileUv;
                #endif`
            ).replace(
                '#include <begin_vertex>',
                `#include <begin_vertex>
                vEffectColor = aEffectColor;`
            );
            shader.fragmentShader = `
                varying vec3 vEffectColor;
                ${shader.fragmentShader}
            `.replace(
                '#include <color_fragment>',
                `#include <color_fragment>
                diffuseColor.rgb *= vEffectColor;`
            );
        };

        mesh = new THREE.InstancedMesh(geo, mat, EFFECT_MAX_PARTICLES);
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        mesh.frustumCulled = false;
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        for (let i = 0; i < EFFECT_MAX_PARTICLES; i++) {
            mesh.setMatrixAt(i, _pZeroMatrix);
        }
        mesh.instanceMatrix.needsUpdate = true;
        mesh.visible = false;
        scene.add(mesh);
    }

    function spawn(typeName, x, y, z, vx = 0, vy = 0, vz = 0, scaleMult = 1.0) {
        ensureInit();
        const t = (TYPE_NAME_TO_ID[typeName] !== undefined) ? TYPE_NAME_TO_ID[typeName] : TYPE_SMOKE;

        let slot = -1;
        for (let i = 0; i < EFFECT_MAX_PARTICLES; i++) {
            const idx = (cursor + i) % EFFECT_MAX_PARTICLES;
            if (alive[idx] === 0) {
                slot = idx;
                break;
            }
        }
        if (slot < 0) {
            slot = cursor;
            aliveCount = Math.max(0, aliveCount - 1);
        }
        cursor = (slot + 1) % EFFECT_MAX_PARTICLES;

        typeArr[slot] = t;
        posX[slot] = prevX[slot] = x;
        posY[slot] = prevY[slot] = y;
        posZ[slot] = prevZ[slot] = z;
        age[slot] = 0;
        alive[slot] = 1;
        aliveCount++;

        let r = 1, g = 1, b = 1;
        let sz = 0.2;
        let life = 20;
        let dx = vx, dy = vy, dz = vz;

        if (t === TYPE_SMOKE || t === TYPE_LARGE_SMOKE) {
            const shade = Math.random() * 0.3;
            r = g = b = shade;
            const s = (t === TYPE_LARGE_SMOKE ? 2.5 : 1.0) * scaleMult;
            sz = 0.1 * (Math.random() * 0.5 + 0.5) * 2.0 * s;
            life = Math.max(1, Math.floor((8.0 / (Math.random() * 0.8 + 0.2)) * (t === TYPE_LARGE_SMOKE ? 1.5 : 1.0)));
            dx = vx * 0.1 + (Math.random() * 2 - 1) * 0.01;
            dy = vy * 0.1 + (Math.random() * 2 - 1) * 0.01;
            dz = vz * 0.1 + (Math.random() * 2 - 1) * 0.01;
        } else if (t === TYPE_FLAME) {
            sz = 0.1 * (Math.random() * 0.5 + 0.5) * 2.0 * 0.8 * scaleMult;
            life = Math.floor(8.0 / (Math.random() * 0.8 + 0.2)) + 4;
            dx = vx * 0.01 + (Math.random() - Math.random()) * 0.005;
            dy = vy * 0.01 + (Math.random() - Math.random()) * 0.005;
            dz = vz * 0.01 + (Math.random() - Math.random()) * 0.005;
        } else if (t === TYPE_REDSTONE) {
            const shade = 0.6 + Math.random() * 0.4;
            r = shade; g = 0.04 * shade; b = 0.04 * shade;
            sz = 0.1 * (Math.random() * 0.5 + 0.5) * 2.0 * scaleMult;
            life = Math.max(1, Math.floor(8.0 / (Math.random() * 0.8 + 0.2)));
            dx = vx * 0.1 + (Math.random() * 2 - 1) * 0.01;
            dy = vy * 0.1 + 0.01;
            dz = vz * 0.1 + (Math.random() * 2 - 1) * 0.01;
        } else if (t === TYPE_LAVA) {
            sz = 0.1 * (Math.random() * 0.5 + 0.5) * 2.0 * (Math.random() * 0.8 + 0.6) * scaleMult;
            life = Math.floor(16.0 / (Math.random() * 0.8 + 0.2));
            dx = (Math.random() * 2 - 1) * 0.06 + vx * 0.2;
            dy = Math.random() * 0.28 + 0.08;
            dz = (Math.random() * 2 - 1) * 0.06 + vz * 0.2;
        } else if (t === TYPE_SPLASH) {
            r = 0.25; g = 0.55; b = 1.0;
            sz = 0.1 * (Math.random() * 0.5 + 0.5) * 2.0 * scaleMult;
            life = Math.floor(8.0 / (Math.random() * 0.8 + 0.2));
        } else if (t === TYPE_BUBBLE) {
            sz = (Math.random() * 0.6 + 0.2) * 0.16 * scaleMult;
            life = Math.floor(8.0 / (Math.random() * 0.8 + 0.2));
            dx = vx * 0.2 + (Math.random() * 2 - 1) * 0.02;
            dy = vy * 0.2 + (Math.random() * 2 - 1) * 0.02;
            dz = vz * 0.2 + (Math.random() * 2 - 1) * 0.02;
        } else if (t === TYPE_CRIT) {
            r = 0.95; g = 0.90; b = 0.70;
            sz = 0.18 * scaleMult;
            life = Math.max(6, Math.floor(6.0 / (Math.random() * 0.8 + 0.6)));
        } else if (t === TYPE_HEART) {
            sz = 0.28 * scaleMult;
            life = 16;
            dx = 0; dy = 0.04; dz = 0;
        }

        velX[slot] = dx; velY[slot] = dy; velZ[slot] = dz;
        baseSize[slot] = sz;
        lifetime[slot] = Math.max(1, life);

        baseR[slot] = r;
        baseG[slot] = g;
        baseB[slot] = b;
        lastCellKey[slot] = encodeParticleCellKey(Math.floor(x), Math.floor(y), Math.floor(z));
        lastEnvKey = getParticleEnvLightKey();

        // Java Edition 準拠: 炎・溶岩火花は自発光（最大輝度）、それ以外はワールド光源を反映
        if (t !== TYPE_FLAME && t !== TYPE_LAVA) {
            sampleParticleWorldLight(x, y, z, _pLightTmp, 1.0);
            r *= _pLightTmp.r;
            g *= _pLightTmp.g;
            b *= _pLightTmp.b;
        }

        colorAttr.setXYZ(slot, r, g, b);
        colorAttr.needsUpdate = true;
        updateSpriteFrameForSlot(slot);
        tileUvAttr.needsUpdate = true;

        _pPosTmp.set(x, y, z);
        _addScaleTmp.setScalar(computeRenderSizeForSlot(slot, 0));
        _pMat4.compose(_pPosTmp, camera.quaternion, _addScaleTmp);
        mesh.setMatrixAt(slot, _pMat4);
        mesh.instanceMatrix.needsUpdate = true;
        mesh.visible = true;
    }

    function tick20() {
        if (!initialized || aliveCount === 0) return;
        const envKey = getParticleEnvLightKey();
        const envChanged = (lastEnvKey !== envKey);
        lastEnvKey = envKey;
        let uvDirty = false;
        let colorDirty = false;

        for (let slot = 0; slot < EFFECT_MAX_PARTICLES; slot++) {
            if (alive[slot] === 0) continue;

            prevX[slot] = posX[slot];
            prevY[slot] = posY[slot];
            prevZ[slot] = posZ[slot];

            age[slot]++;
            if (age[slot] >= lifetime[slot]) {
                alive[slot] = 0;
                aliveCount--;
                mesh.setMatrixAt(slot, _pZeroMatrix);
                continue;
            }

            const t = typeArr[slot];
            let vx = velX[slot], vy = velY[slot], vz = velZ[slot];

            if (t === TYPE_SMOKE || t === TYPE_LARGE_SMOKE) {
                vy += 0.004;
                posX[slot] += vx; posY[slot] += vy; posZ[slot] += vz;
                vx *= 0.96; vy *= 0.96; vz *= 0.96;
            } else if (t === TYPE_FLAME || t === TYPE_REDSTONE) {
                posX[slot] += vx; posY[slot] += vy; posZ[slot] += vz;
                vx *= 0.96; vy *= 0.96; vz *= 0.96;
            } else if (t === TYPE_LAVA) {
                if (Math.random() < (age[slot] / lifetime[slot]) * 0.25) {
                    spawn("smoke", posX[slot], posY[slot], posZ[slot], 0, 0, 0, 0.7);
                }
                vy -= 0.03;
                posX[slot] += vx; posY[slot] += vy; posZ[slot] += vz;
                vx *= 0.999; vy *= 0.999; vz *= 0.999;
                const belowId = getVoxelAtWorld(Math.floor(posX[slot]), Math.floor(posY[slot]), Math.floor(posZ[slot]), false);
                if (belowId !== BLOCK_TYPES.SKY && belowId !== BLOCK_TYPES.LAVA && belowId !== BLOCK_TYPES.WATER) {
                    vx *= 0.7; vz *= 0.7; vy = 0;
                }
            } else if (t === TYPE_SPLASH) {
                vy -= 0.04;
                posX[slot] += vx; posY[slot] += vy; posZ[slot] += vz;
                vx *= 0.98; vy *= 0.98; vz *= 0.98;
                const bId = getVoxelAtWorld(Math.floor(posX[slot]), Math.floor(posY[slot]), Math.floor(posZ[slot]), false);
                if (bId !== BLOCK_TYPES.SKY && bId !== BLOCK_TYPES.WATER) {
                    alive[slot] = 0;
                    aliveCount--;
                    mesh.setMatrixAt(slot, _pZeroMatrix);
                    continue;
                }
            } else if (t === TYPE_BUBBLE) {
                vy += 0.002;
                posX[slot] += vx; posY[slot] += vy; posZ[slot] += vz;
                vx *= 0.85; vy *= 0.85; vz *= 0.85;
                const inId = getVoxelAtWorld(Math.floor(posX[slot]), Math.floor(posY[slot]), Math.floor(posZ[slot]), false);
                if (inId !== BLOCK_TYPES.WATER) {
                    alive[slot] = 0;
                    aliveCount--;
                    mesh.setMatrixAt(slot, _pZeroMatrix);
                    continue;
                }
            } else if (t === TYPE_CRIT) {
                vy -= 0.02;
                posX[slot] += vx; posY[slot] += vy; posZ[slot] += vz;
                vx *= 0.7; vy *= 0.7; vz *= 0.7;
            } else if (t === TYPE_HEART) {
                posX[slot] += vx; posY[slot] += vy; posZ[slot] += vz;
                vx *= 0.86; vy *= 0.86; vz *= 0.86;
            }

            velX[slot] = vx; velY[slot] = vy; velZ[slot] = vz;
            if (t !== TYPE_FLAME && t !== TYPE_LAVA) {
                const cKey = encodeParticleCellKey(Math.floor(posX[slot]), Math.floor(posY[slot]), Math.floor(posZ[slot]));
                if (envChanged || lastCellKey[slot] !== cKey) {
                    lastCellKey[slot] = cKey;
                    sampleParticleWorldLight(posX[slot], posY[slot], posZ[slot], _pLightTmp, 1.0);
                    colorAttr.setXYZ(
                        slot,
                        baseR[slot] * _pLightTmp.r,
                        baseG[slot] * _pLightTmp.g,
                        baseB[slot] * _pLightTmp.b
                    );
                    colorDirty = true;
                }
            }
            updateSpriteFrameForSlot(slot);
            uvDirty = true;
        }

        if (uvDirty) tileUvAttr.needsUpdate = true;
        if (colorDirty) colorAttr.needsUpdate = true;
        if (aliveCount <= 0) {
            aliveCount = 0;
            mesh.visible = false;
            mesh.instanceMatrix.needsUpdate = true;
        }
    }

    function renderInterpolated(partialTick) {
        if (!initialized || aliveCount === 0) return;
        const camQuat = camera.quaternion;
        const t = partialTick < 0 ? 0 : (partialTick > 1 ? 1 : partialTick);

        for (let slot = 0; slot < EFFECT_MAX_PARTICLES; slot++) {
            if (alive[slot] === 0) continue;
            const rx = prevX[slot] + (posX[slot] - prevX[slot]) * t;
            const ry = prevY[slot] + (posY[slot] - prevY[slot]) * t;
            const rz = prevZ[slot] + (posZ[slot] - prevZ[slot]) * t;
            _pPosTmp.set(rx, ry, rz);
            _addScaleTmp.setScalar(computeRenderSizeForSlot(slot, t));
            _pMat4.compose(_pPosTmp, camQuat, _addScaleTmp);
            mesh.setMatrixAt(slot, _pMat4);
        }
        mesh.instanceMatrix.needsUpdate = true;
    }

    return { spawn, tick20, renderInterpolated };
})();

export function spawnEffectParticle(type, x, y, z, vx = 0, vy = 0, vz = 0, scaleMult = 1.0) {
    EffectPool.spawn(type, x, y, z, vx, vy, vz, scaleMult);
}

function updateAddedParticles(delta) {
    const dt = Math.min(0.1, Math.max(0, delta || 0));
    addedTickAccum += dt;
    let steps = 0;
    while (addedTickAccum >= JAVA_TICK_DT && steps < 4) {
        tickCrackBuckets20();
        EffectPool.tick20();
        addedTickAccum -= JAVA_TICK_DT;
        steps++;
    }
    if (addedTickAccum > JAVA_TICK_DT) addedTickAccum = 0;

    const partialTick = addedTickAccum / JAVA_TICK_DT;
    renderCrackBucketsInterpolated(partialTick);
    EffectPool.renderInterpolated(partialTick);
}