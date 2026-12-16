"use strict";
import * as THREE from '../build/three.module.js';

/* ======================================================
   【3Dステンシル・シャドウボリューム レンダラー】(entities/entity_shadows.js)
   - Bedrock Edition 準拠の 3D 円柱シャドウボリューム（Depth-Fail / Carmack's Reverse）
   - ブロック上面だけでなく、段差の側面・階段・ハーフブロック・他モブ上へも回り込んで投影
   - ステンシル0クリアにより複数の影が重なっても二重に濃くならない
   - 全モブ＋プレイヤーを共有1ジオメトリ（計3 Draw calls / ゼロGC）で一括描画
   ====================================================== */

const MAX_SHADOW_VOLUMES = 128;
const SEGMENTS = 16;
const VERTS_PER_VOL = SEGMENTS * 2 + 2; // 34頂点 (topCenter + botCenter + topRing + botRing)
const INDICES_PER_VOL = SEGMENTS * 12;  // 64三角形 (上面16 + 底面16 + 側面32)

const SHADOW_MAX_DIST_SQ = 256.0;       // 16 ブロック以遠で完全フェードアウト
const SHADOW_MAX_DROP = 2.0;            // 足元から 2 ブロック離れると影が消える
const SHADOW_VISUAL_SCALE = 0.70;       // 実効可視半径比率
const SHADOW_TOP_PAD = 0.02;            // 地面上面を確実に包み込む微小オフセット
const SHADOW_BASE_DEPTH = 1.15;         // 段差1ブロック下の側面・上面まで自然に回り込む基本深さ

// 16角形の単位円テーブルを事前計算（毎フレームの sin/cos 呼び出しゼロ）
const RING_COS = new Float32Array(SEGMENTS);
const RING_SIN = new Float32Array(SEGMENTS);
for (let i = 0; i < SEGMENTS; i++) {
    const a = (i / SEGMENTS) * Math.PI * 2.0;
    RING_COS[i] = Math.cos(a);
    RING_SIN[i] = Math.sin(a);
}

const PROBE_OFF_X = [0, 0.5, -0.5, 0, 0];
const PROBE_OFF_Z = [0, 0, 0, 0.5, -0.5];

export function createEntityShadowRenderer(deps) {
    const {
        scene,
        chunkHeight = 256,
        isChunkLoaded,
        getWorldBlockIdLoaded,
        blockConfigFastArray,
        getBlockTopY,
        getLightBrightnessAt
    } = deps;

    const positions = new Float32Array(MAX_SHADOW_VOLUMES * VERTS_PER_VOL * 3);
    const alphas = new Float32Array(MAX_SHADOW_VOLUMES * VERTS_PER_VOL);
    const indices = new Uint16Array(MAX_SHADOW_VOLUMES * INDICES_PER_VOL);

    // 全ボリューム分の閉じた外向き 16 角柱インデックスを事前構築
    for (let v = 0; v < MAX_SHADOW_VOLUMES; v++) {
        const vBase = v * VERTS_PER_VOL;
        const topCenter = vBase;
        const botCenter = vBase + 1;
        const topRing = vBase + 2;
        const botRing = vBase + 2 + SEGMENTS;
        let ptr = v * INDICES_PER_VOL;

        for (let s = 0; s < SEGMENTS; s++) {
            const next = (s + 1) % SEGMENTS;
            const t0 = topRing + s;
            const t1 = topRing + next;
            const b0 = botRing + s;
            const b1 = botRing + next;

            // 上面キャップ (+Y 外向き CCW)
            indices[ptr++] = topCenter;
            indices[ptr++] = t1;
            indices[ptr++] = t0;

            // 底面キャップ (-Y 外向き CCW)
            indices[ptr++] = botCenter;
            indices[ptr++] = b0;
            indices[ptr++] = b1;

            // 側面クワッド (外向き CCW)
            indices[ptr++] = t0;
            indices[ptr++] = t1;
            indices[ptr++] = b0;

            indices[ptr++] = t1;
            indices[ptr++] = b1;
            indices[ptr++] = b0;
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

    // Pass 3: ステンシル != 0 のピクセルを暗化して同時に 0 クリア（影の二重重なり防止＆カメラ内部耐性）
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
     * 足元5点（中心＋前後左右）から最寄り床までの落下距離と採光座標を高速取得
     */
    const _groundInfo = { drop: SHADOW_MAX_DROP, lightX: 0, lightY: 0, lightZ: 0 };

    function sampleGroundBelow(ex, ey, ez, radius) {
        let bestDrop = SHADOW_MAX_DROP;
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
                if (clampedDrop < bestDrop) {
                    bestDrop = clampedDrop;
                    bestLx = bx;
                    bestLy = Math.min(chunkHeight - 1, Math.floor(blockTop + 0.02));
                    bestLz = bz;
                }
                break;
            }
            if (bestDrop <= 0.01) break;
        }

        _groundInfo.drop = bestDrop;
        _groundInfo.lightX = bestLx;
        _groundInfo.lightY = bestLy;
        _groundInfo.lightZ = bestLz;
        return _groundInfo;
    }

    function beginFrame() {
        volumeCount = 0;
    }

    /**
     * 1 エンティティ分の 3D 円柱シャドウボリュームを追加する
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
        const depth = Math.max(SHADOW_BASE_DEPTH, drop + 0.35);
        const botY = ey - depth;

        const vBase = volumeCount * VERTS_PER_VOL;
        let p = vBase * 3;

        // topCenter (0) & botCenter (1)
        positions[p] = ex; positions[p + 1] = topY; positions[p + 2] = ez;
        positions[p + 3] = ex; positions[p + 4] = botY; positions[p + 5] = ez;
        p += 6;

        // topRing (2 .. 2+SEGMENTS-1)
        for (let s = 0; s < SEGMENTS; s++) {
            positions[p] = ex + RING_COS[s] * effRadius;
            positions[p + 1] = topY;
            positions[p + 2] = ez + RING_SIN[s] * effRadius;
            p += 3;
        }

        // botRing (2+SEGMENTS .. 2+SEGMENTS*2-1)
        for (let s = 0; s < SEGMENTS; s++) {
            positions[p] = ex + RING_COS[s] * effRadius;
            positions[p + 1] = botY;
            positions[p + 2] = ez + RING_SIN[s] * effRadius;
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