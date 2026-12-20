"use strict";
import * as THREE from '../build/three.module.js';
import { getTransformMeta } from '../blockstate.js';
import { getSelectionBoxesReadOnly, applyRotationToCollisionBox } from '../blocks.js';

/* ======================================================
   【採掘ひび割れオーバーレイ】(blocks/mining_overlay.js)
   - textures/environment/destroy_stage_0.png ～ 9.png を10段階で表示
   - ブロック実形状の選択ボックス群へ自動フィット（階段・スラブ・ドア対応）
   - 座標・ブロック状態が同じ間はジオメトリを再利用しマテリアルのみ切替
   ====================================================== */

const STAGE_COUNT = 10;
const OVERLAY_INFLATE = 0.004;

function createFallbackCrackTexture(stage) {
    const canvas = document.createElement("canvas");
    canvas.width = 16;
    canvas.height = 16;
    const ctx = canvas.getContext("2d");
    if (ctx) {
        ctx.clearRect(0, 0, 16, 16);
        ctx.fillStyle = `rgba(0, 0, 0, ${0.22 + stage * 0.055})`;
        const lines = 2 + stage * 2;
        let seed = (stage + 1) * 2654435761;
        const next = () => {
            seed = (Math.imul(seed ^ (seed >>> 15), 2246822519) >>> 0);
            return seed;
        };
        for (let i = 0; i < lines; i++) {
            let x = 7 + ((next() % 3) - 1);
            let y = 7 + ((next() % 3) - 1);
            const len = 3 + ((stage + (next() % 4)) | 0);
            for (let s = 0; s < len; s++) {
                if (x >= 0 && x < 16 && y >= 0 && y < 16) {
                    ctx.fillRect(x, y, 1, 1);
                }
                const dir = next() & 3;
                if (dir === 0) x++;
                else if (dir === 1) x--;
                else if (dir === 2) y++;
                else y--;
            }
        }
    }
    const tex = new THREE.CanvasTexture(canvas);
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return tex;
}

export function createMiningOverlay(deps) {
    const {
        scene,
        basePath = "textures/environment"
    } = deps;

    const group = new THREE.Group();
    group.visible = false;
    group.renderOrder = 20;
    scene.add(group);

    const materials = new Array(STAGE_COUNT);
    const loader = new THREE.TextureLoader();

    for (let s = 0; s < STAGE_COUNT; s++) {
        const fallbackTex = createFallbackCrackTexture(s);
        const mat = new THREE.MeshBasicMaterial({
            map: fallbackTex,
            transparent: true,
            opacity: 0.9,
            depthTest: true,
            depthWrite: false,
            polygonOffset: true,
            polygonOffsetFactor: -2,
            polygonOffsetUnits: -2
        });
        materials[s] = mat;

        const path = `${basePath}/destroy_stage_${s}.png`;
        loader.load(
            path,
            (tex) => {
                tex.magFilter = THREE.NearestFilter;
                tex.minFilter = THREE.NearestFilter;
                tex.generateMipmaps = false;
                tex.needsUpdate = true;
                mat.map = tex;
                mat.needsUpdate = true;
                fallbackTex.dispose();
            },
            undefined,
            () => {
                // ファイル未配置時はフォールバックテクスチャのまま維持
            }
        );
    }

    const sharedUnitBox = new THREE.BoxGeometry(1, 1, 1);
    const meshPool = [];
    let activeMeshCount = 0;

    const _rotBox = new THREE.Box3();
    const _size = new THREE.Vector3();
    const _center = new THREE.Vector3();

    let lastX = 0x7FFFFFFF;
    let lastY = 0x7FFFFFFF;
    let lastZ = 0x7FFFFFFF;
    let lastRaw = -1;
    let lastStage = -1;

    function hide() {
        if (!group.visible && lastRaw === -1) return;
        for (let i = 0; i < activeMeshCount; i++) {
            meshPool[i].visible = false;
        }
        activeMeshCount = 0;
        group.visible = false;
        lastRaw = -1;
        lastStage = -1;
    }

    function update(hit, stage) {
        if (!hit || stage < 0) {
            hide();
            return;
        }

        const clampedStage = Math.max(0, Math.min(STAGE_COUNT - 1, stage | 0));
        const mat = materials[clampedStage];

        const needRebuild =
            hit.x !== lastX ||
            hit.y !== lastY ||
            hit.z !== lastZ ||
            hit.rawVoxel !== lastRaw ||
            activeMeshCount === 0;

        if (needRebuild) {
            const baseBoxes = getSelectionBoxesReadOnly(hit.blockId, hit.metadata);
            const tMeta = getTransformMeta(hit.blockId, hit.metadata);
            const count = baseBoxes.length;

            for (let i = 0; i < count; i++) {
                if (tMeta === 0) {
                    _rotBox.copy(baseBoxes[i]);
                } else {
                    applyRotationToCollisionBox(baseBoxes[i], tMeta, _rotBox);
                }
                _rotBox.getSize(_size);
                _rotBox.getCenter(_center);

                let mesh = meshPool[i];
                if (!mesh) {
                    mesh = new THREE.Mesh(sharedUnitBox, mat);
                    mesh.frustumCulled = false;
                    meshPool.push(mesh);
                    group.add(mesh);
                } else {
                    mesh.material = mat;
                }
                mesh.scale.set(
                    _size.x + OVERLAY_INFLATE,
                    _size.y + OVERLAY_INFLATE,
                    _size.z + OVERLAY_INFLATE
                );
                mesh.position.set(
                    hit.x + _center.x,
                    hit.y + _center.y,
                    hit.z + _center.z
                );
                mesh.visible = true;
            }
            for (let i = count; i < meshPool.length; i++) {
                meshPool[i].visible = false;
            }

            activeMeshCount = count;
            lastX = hit.x;
            lastY = hit.y;
            lastZ = hit.z;
            lastRaw = hit.rawVoxel;
            lastStage = clampedStage;
        } else if (clampedStage !== lastStage) {
            for (let i = 0; i < activeMeshCount; i++) {
                meshPool[i].material = mat;
            }
            lastStage = clampedStage;
        }

        group.visible = true;
    }

    return {
        update,
        hide
    };
}