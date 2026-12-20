"use strict";
import * as THREE from '../build/three.module.js';

/* ======================================================
   【3Dステンシル・シャドウボリューム レンダラー】(entities/entity_shadows.js)
   - Bedrock Edition 準拠のパキッとした均一濃度の 3D シャドウボリューム（Depth-Fail）
   - 下端をお椀型（下半球）に閉じることで、平地は真円・柱の側面は縦帯にならず丸く回り込む
   - 露出下面クランプにより 1 ブロック厚の床・上付きスラブ・トラップドアの天井裏貫通を防止
   - 全モブ＋プレイヤーを共有1ジオメトリ（計3 Draw calls / ゼロGC）で一括描画
   ====================================================== */

const MAX_SHADOW_VOLUMES = 128;
const SEGMENTS = 16;
// 1ボリューム = topCenter(1) + botPole(1) + 4リング(top / mid / bowl1 / bowl2: 各16頂点) = 66頂点
const VERTS_PER_VOL = SEGMENTS * 4 + 2;
// 上面キャップ(16) + 側面3帯(96) + 底極ファン(16) = 128三角形
const INDICES_PER_VOL = SEGMENTS * 24;

const SHADOW_MAX_DIST_SQ = 256.0;       // 16 ブロック以遠で完全フェードアウト
const SHADOW_MAX_DROP = 2.0;            // 足元から 2 ブロック離れると影が消える
const SHADOW_VISUAL_SCALE = 0.70;       // 実効可視半径比率（改善前と同一）
const SHADOW_TOP_PAD = 0.02;            // 地面上面を確実に包み込む微小オフセット
const SHADOW_BOWL_DEPTH = 0.38;         // 床面から下へ丸く回り込むお椀の深さ（1ブロック厚未満で天井裏貫通防止）

// 下半球お椀の緯度係数（30° / 60°）
const BOWL1_RAD = Math.cos(Math.PI / 6);   // 0.866
const BOWL1_DEP = Math.sin(Math.PI / 6);   // 0.500
const BOWL2_RAD = Math.cos(Math.PI / 3);   // 0.500
const BOWL2_DEP = Math.sin(Math.PI / 3);   // 0.866

// 16角形の単位円テーブルを事前計算（毎フレームの sin/cos 呼び出しゼロ）
const RING_COS = new Float32Array(SEGMENTS);
const RING_SIN = new Float32Array(SEGMENTS);
for (let i = 0; i < SEGMENTS; i++) {
    const a = (i / SEGMENTS) * Math.PI * 2.0;
    RING_COS[i] = Math.cos(a);
    RING_SIN[i] = Math.sin(a);
}

const PROBE_OFF_X = [0, 0.85, -0.85, 0, 0];
const PROBE_OFF_Z = [0, 0, 0, 0.85, -0.85];

export function createEntityShadowRenderer(deps) {
    const {
        scene,
        chunkHeight = 256,
        isChunkLoaded,
        getWorldBlockIdLoaded,
        blockConfigFastArray,
        getBlockTopY,
        getBlockBottomY = null,
        getLightBrightnessAt
    } = deps;

    const positions = new Float32Array(MAX_SHADOW_VOLUMES * VERTS_PER_VOL * 3);
    const alphas = new Float32Array(MAX_SHADOW_VOLUMES * VERTS_PER_VOL);
    const indices = new Uint16Array(MAX_SHADOW_VOLUMES * INDICES_PER_VOL);

    // 全ボリューム分の閉じた外向き CCW 水密メッシュインデックスを事前構築
    for (let v = 0; v < MAX_SHADOW_VOLUMES; v++) {
        const vBase = v * VERTS_PER_VOL;
        const topCenter = vBase;
        const botPole = vBase + 1;
        const r0 = vBase + 2;
        const r1 = vBase + 2 + SEGMENTS;
        const r2 = vBase + 2 + SEGMENTS * 2;
        const r3 = vBase + 2 + SEGMENTS * 3;
        let ptr = v * INDICES_PER_VOL;

        for (let s = 0; s < SEGMENTS; s++) {
            const next = (s + 1) % SEGMENTS;

            // 上面キャップ (+Y 外向き CCW)
            indices[ptr++] = topCenter;
            indices[ptr++] = r0 + next;
            indices[ptr++] = r0 + s;

            // 帯 1: topRing -> midRing
            indices[ptr++] = r0 + s;
            indices[ptr++] = r0 + next;
            indices[ptr++] = r1 + s;
            indices[ptr++] = r0 + next;
            indices[ptr++] = r1 + next;
            indices[ptr++] = r1 + s;

            // 帯 2: midRing -> bowlRing1
            indices[ptr++] = r1 + s;
            indices[ptr++] = r1 + next;
            indices[ptr++] = r2 + s;
            indices[ptr++] = r1 + next;
            indices[ptr++] = r2 + next;
            indices[ptr++] = r2 + s;

            // 帯 3: bowlRing1 -> bowlRing2
            indices[ptr++] = r2 + s;
            indices[ptr++] = r2 + next;
            indices[ptr++] = r3 + s;
            indices[ptr++] = r2 + next;
            indices[ptr++] = r3 + next;
            indices[ptr++] = r3 + s;

            // 底極ファン: bowlRing2 -> botPole (-Y 外向き CCW)
            indices[ptr++] = botPole;
            indices[ptr++] = r3 + s;
            indices[ptr++] = r3 + next;
        }
    }

    const posAttr = new THREE.BufferAttribute(positions, 3);
    const alphaAttr = new THREE.BufferAttribute(alphas, 1);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    alphaAttr.setUsage(THREE.DynamicDrawUsage);

    const geom = new THREE.BufferGeometry();
    geom.setAttribute("position", posAttr);
    geom.setAttribute("aAlpha", alphaAttr);
    geom.setIndex(new THREE.BufferAttribute(indices, 1));
    geom.setDrawRange(0, 0);

    // Pass 1: ボリューム背面（深度テスト失敗時にステンシル +1）
    const stencilBackMat = new THREE.MeshBasicMaterial({
        colorWrite: false,
        depthWrite: false,
        depthTest: true,
        transparent: true,
        side: THREE.BackSide,
        stencilWrite: true,
        stencilWriteMask: 0xff,
        stencilFuncMask: 0xff,
        stencilFunc: THREE.AlwaysStencilFunc,
        stencilRef: 0,
        stencilFail: THREE.KeepStencilOp,
        stencilZFail: THREE.IncrementWrapStencilOp,
        stencilZPass: THREE.KeepStencilOp
    });

    // Pass 2: ボリューム前面（深度テスト失敗時にステンシル -1）
    const stencilFrontMat = new THREE.MeshBasicMaterial({
        colorWrite: false,
        depthWrite: false,
        depthTest: true,
        transparent: true,
        side: THREE.FrontSide,
        stencilWrite: true,
        stencilWriteMask: 0xff,
        stencilFuncMask: 0xff,
        stencilFunc: THREE.AlwaysStencilFunc,
        stencilRef: 0,
        stencilFail: THREE.KeepStencilOp,
        stencilZFail: THREE.DecrementWrapStencilOp,
        stencilZPass: THREE.KeepStencilOp
    });

    // Pass 3: 改善前と同一の均一単色シェーダー（ぼかし無し・ステンシル 0 クリアで二重重なり防止）
    const shadeMat = new THREE.ShaderMaterial({
        vertexShader: `
            attribute float aAlpha;
            varying float vAlpha;
            void main() {
                vAlpha = aAlpha;
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            }
        `,
        fragmentShader: `
            varying float vAlpha;
            void main() {
                if (vAlpha <= 0.004) discard;
                gl_FragColor = vec4(0.0, 0.0, 0.0, vAlpha);
            }
        `,
        transparent: true,
        depthWrite: false,
        depthTest: false,
        side: THREE.BackSide,
        stencilWrite: true,
        stencilWriteMask: 0xff,
        stencilFuncMask: 0xff,
        stencilFunc: THREE.NotEqualStencilFunc,
        stencilRef: 0,
        stencilFail: THREE.KeepStencilOp,
        stencilZFail: THREE.KeepStencilOp,
        stencilZPass: THREE.ZeroStencilOp
    });

    // 不透明地形・モブ描画完了直後、かつ水(10)・半透明(11)・パーティクル(0)より前に連続実行
    const backMesh = new THREE.Mesh(geom, stencilBackMat);
    backMesh.renderOrder = -3;
    backMesh.frustumCulled = false;
    backMesh.visible = false;

    const frontMesh = new THREE.Mesh(geom, stencilFrontMat);
    frontMesh.renderOrder = -2;
    frontMesh.frustumCulled = false;
    frontMesh.visible = false;

    const shadeMesh = new THREE.Mesh(geom, shadeMat);
    shadeMesh.renderOrder = -1;
    shadeMesh.frustumCulled = false;
    shadeMesh.visible = false;

    scene.add(backMesh);
    scene.add(frontMesh);
    scene.add(shadeMesh);

    let volumeCount = 0;

    function isShadowSupportBlock(cfg) {
        return !!(cfg && cfg.collision !== false);
    }

    /**
     * 足元5点（中心＋前後左右）から最寄り床・最下床・露出天井下限と採光座標を高速取得
     */
    const _groundInfo = {
        drop: SHADOW_MAX_DROP,
        maxDrop: 0,
        ceilingClampY: -Infinity,
        lightX: 0,
        lightY: 0,
        lightZ: 0
    };

    function sampleGroundBelow(ex, ey, ez, radius) {
        let bestDrop = SHADOW_MAX_DROP;
        let maxDrop = -1;
        let ceilingClampY = -Infinity;
        let bestLx = Math.floor(ex);
        let bestLy = Math.max(0, Math.min(chunkHeight - 1, Math.floor(ey)));
        let bestLz = Math.floor(ez);

        const topY = Math.min(chunkHeight - 1, Math.floor(ey));
        const minY = Math.max(0, Math.floor(ey - SHADOW_MAX_DROP));

        for (let p = 0; p < 5; p++) {
            const bx = Math.floor(ex + PROBE_OFF_X[p] * radius);
            const bz = Math.floor(ez + PROBE_OFF_Z[p] * radius);
            if (!isChunkLoaded(bx >> 4, bz >> 4)) continue;

            for (let by = topY; by >= minY; by--) {
                const bid = getWorldBlockIdLoaded(bx, by, bz);
                if (bid <= 0) continue;
                const cfg = blockConfigFastArray[bid];
                if (!isShadowSupportBlock(cfg)) continue;

                const blockTop = getBlockTopY(bx, by, bz);
                if (!Number.isFinite(blockTop)) continue;

                const drop = ey - blockTop;
                if (drop < -0.05) continue;
                const clampedDrop = drop < 0 ? 0 : drop;
                if (clampedDrop >= SHADOW_MAX_DROP) break;

                if (clampedDrop < bestDrop) {
                    bestDrop = clampedDrop;
                    bestLx = bx;
                    bestLy = Math.min(chunkHeight - 1, Math.floor(blockTop + 0.02));
                    bestLz = bz;
                }
                if (clampedDrop > maxDrop) {
                    maxDrop = clampedDrop;
                }

                // 実下面が露出（上付きスラブ・トラップドア・下に部屋がある床）なら下面の 0.02 上へクランプ
                const rawBot = (typeof getBlockBottomY === "function") ? getBlockBottomY(bx, by, bz) : by;
                const blockBottom = Number.isFinite(rawBot) ? rawBot : by;
                let undersideExposed = (blockBottom > by + 0.01);
                if (!undersideExposed && by > 0) {
                    const belowId = getWorldBlockIdLoaded(bx, by - 1, bz);
                    const belowCfg = belowId > 0 ? blockConfigFastArray[belowId] : null;
                    if (!isShadowSupportBlock(belowCfg)) {
                        undersideExposed = true;
                    } else {
                        const belowTop = getBlockTopY(bx, by - 1, bz);
                        if (!Number.isFinite(belowTop) || belowTop < blockBottom - 0.01) {
                            undersideExposed = true;
                        }
                    }
                }
                if (undersideExposed) {
                    const clampY = blockBottom + 0.02;
                    if (clampY > ceilingClampY) ceilingClampY = clampY;
                }
                break;
            }
        }

        _groundInfo.drop = bestDrop;
        _groundInfo.maxDrop = maxDrop >= 0 ? maxDrop : bestDrop;
        _groundInfo.ceilingClampY = ceilingClampY;
        _groundInfo.lightX = bestLx;
        _groundInfo.lightY = bestLy;
        _groundInfo.lightZ = bestLz;
        return _groundInfo;
    }

    function beginFrame() {
        volumeCount = 0;
    }

    /**
     * 1 エンティティ分の 3D お椀底シャドウボリュームを追加する
     */
    function addShadow(ex, ey, ez, radius, camX, camY, camZ, strength = 1.0) {
        if (volumeCount >= MAX_SHADOW_VOLUMES) return;

        const baseRadius = radius * SHADOW_VISUAL_SCALE;
        if (baseRadius <= 0.01) return;

        const cdx = ex - camX;
        const cdy = ey - camY;
        const cdz = ez - camZ;
        const distSq = cdx * cdx + cdy * cdy + cdz * cdz;
        if (distSq >= SHADOW_MAX_DIST_SQ) return;

        const distStrength = (1.0 - distSq / SHADOW_MAX_DIST_SQ) * strength;
        if (distStrength <= 0.01) return;

        const ground = sampleGroundBelow(ex, ey, ez, baseRadius);
        const drop = ground.drop;
        if (drop >= SHADOW_MAX_DROP) return;

        const brightness = getLightBrightnessAt(ground.lightX, ground.lightY, ground.lightZ);
        let alpha = (distStrength - drop * 0.45) * 0.48 * brightness;
        if (alpha > 0.55) alpha = 0.55;
        if (alpha <= 0.008) return;

        // 統合版準拠: 高度が上がるほど影の半径が少しずつ縮む
        const effRadius = baseRadius * (1.0 - (drop / SHADOW_MAX_DROP) * 0.30);
        const topY = ey + SHADOW_TOP_PAD;
        let midY = Math.min(topY - 0.005, ey - ground.maxDrop);
        let botY = midY - SHADOW_BOWL_DEPTH;

        // 露出天井裏より下へは伸ばさない（平地・1ブロック床・上付きスラブ・トラップドア保護）
        if (ground.ceilingClampY > -1e8 && ground.ceilingClampY < topY - 0.04) {
            if (botY < ground.ceilingClampY) botY = ground.ceilingClampY;
            if (midY < botY + 0.01) midY = topY - 0.005;
        }
        const bowlH = Math.max(0.01, midY - botY);
        const yBowl1 = midY - bowlH * BOWL1_DEP;
        const yBowl2 = midY - bowlH * BOWL2_DEP;
        const rBowl1 = effRadius * BOWL1_RAD;
        const rBowl2 = effRadius * BOWL2_RAD;

        const vBase = volumeCount * VERTS_PER_VOL;
        let p = vBase * 3;

        // topCenter (0) & botPole (1)
        positions[p] = ex; positions[p + 1] = topY; positions[p + 2] = ez;
        positions[p + 3] = ex; positions[p + 4] = botY; positions[p + 5] = ez;
        p += 6;

        // r0: topRing (y = topY, r = effRadius)
        for (let s = 0; s < SEGMENTS; s++) {
            positions[p] = ex + RING_COS[s] * effRadius;
            positions[p + 1] = topY;
            positions[p + 2] = ez + RING_SIN[s] * effRadius;
            p += 3;
        }
        // r1: midRing (y = midY, r = effRadius)
        for (let s = 0; s < SEGMENTS; s++) {
            positions[p] = ex + RING_COS[s] * effRadius;
            positions[p + 1] = midY;
            positions[p + 2] = ez + RING_SIN[s] * effRadius;
            p += 3;
        }
        // r2: bowlRing1 (y = yBowl1, r = rBowl1)
        for (let s = 0; s < SEGMENTS; s++) {
            positions[p] = ex + RING_COS[s] * rBowl1;
            positions[p + 1] = yBowl1;
            positions[p + 2] = ez + RING_SIN[s] * rBowl1;
            p += 3;
        }
        // r3: bowlRing2 (y = yBowl2, r = rBowl2)
        for (let s = 0; s < SEGMENTS; s++) {
            positions[p] = ex + RING_COS[s] * rBowl2;
            positions[p + 1] = yBowl2;
            positions[p + 2] = ez + RING_SIN[s] * rBowl2;
            p += 3;
        }

        alphas.fill(alpha, vBase, vBase + VERTS_PER_VOL);
        volumeCount++;
    }

    function endFrame() {
        if (volumeCount === 0) {
            backMesh.visible = false;
            frontMesh.visible = false;
            shadeMesh.visible = false;
            return;
        }

        posAttr.updateRange.offset = 0;
        posAttr.updateRange.count = volumeCount * VERTS_PER_VOL * 3;
        posAttr.needsUpdate = true;

        alphaAttr.updateRange.offset = 0;
        alphaAttr.updateRange.count = volumeCount * VERTS_PER_VOL;
        alphaAttr.needsUpdate = true;

        geom.setDrawRange(0, volumeCount * INDICES_PER_VOL);

        backMesh.visible = true;
        frontMesh.visible = true;
        shadeMesh.visible = true;
    }

    function clear() {
        volumeCount = 0;
        backMesh.visible = false;
        frontMesh.visible = false;
        shadeMesh.visible = false;
    }

    return {
        beginFrame,
        addShadow,
        endFrame,
        clear
    };
}