"use strict";
import * as THREE from '../build/three.module.js';
import { getRawBlockId } from '../blockstate.js';
import { FALLBACK_2D_ITEM_GEO, loadExtruded2DItem } from '../blocks/item_2d_mesh.js';
import { getItemGlintMaterial, getMaskedItemGlintMaterial } from '../blocks/enchant_glint.js';
import { cloneEnchantments, hasEnchantments } from '../world/enchantment_engine.js';

/* ======================================================
   【ドロップアイテム管理エンジン】(entities/item_entity_manager.js)
   - Minecraft Java Edition ItemEntity.java 準拠
   - 20TPS 重力(-0.04) / 空気抵抗(0.98) / 地上摩擦(0.588) / 水中浮力
   - 3Dブロック(0.25倍) & 2Dピクセル押し出し(1/16厚・0.5倍) の回転・上下浮遊
   - 同種スタック自動合体(最大64)・プレイヤー吸着回収・6000 ticks(5分)デスポーン
   - セーブ＆ロード (exportState / importState) 対応
   ====================================================== */

const ITEM_GRAVITY = 0.04;
const ITEM_DRAG_AIR = 0.98;
const ITEM_GROUND_FRICTION = 0.6 * 0.98; // 0.588
const ITEM_WATER_DRAG = 0.99;
const ITEM_HALF_WIDTH = 0.125;           // Java Edition 当たり判定 0.25 x 0.25
const ITEM_HEIGHT = 0.25;
const MAX_STACK_SIZE = 64;
const MAX_ITEM_ENTITIES = 128;
const DESPAWN_AGE_TICKS = 6000;          // 5分 (20TPS x 300s)
const MERGE_CHECK_INTERVAL = 5;          // 5 ticks ごとに近傍スタック合体判定
const MERGE_RADIUS_SQ = 0.85 * 0.85;
const PICKUP_XZ_RANGE = 1.15;            // プレイヤー AABB 拡張 +1.0 相当
const PICKUP_Y_RANGE = 0.75;
const MAGNET_RANGE_SQ = 1.65 * 1.65;

const DEFAULT_GRASS_HEX = 0x91BD59;
const DEFAULT_FOLIAGE_HEX = 0x77AB2F;

function cloneBlockGeometryForDrop(srcGeom) {
    const geom = srcGeom.clone();
    const posAttr = geom.getAttribute('position');
    const normAttr = geom.getAttribute('normal');
    const vCount = posAttr ? posAttr.count : 0;

    const baseShades = new Float32Array(vCount);
    const colors = new Float32Array(vCount * 3);
    const biomeColors = new Uint8Array(vCount * 3); // 0埋め -> シェーダーが標準Plains緑へ自動フォールバック

    for (let i = 0; i < vCount; i++) {
        let fw = 1.0;
        if (normAttr) {
            const ny = normAttr.getY(i);
            const nz = normAttr.getZ(i);
            if (ny > 0.5) fw = 1.0;
            else if (ny < -0.5) fw = 0.52;
            else if (Math.abs(nz) > 0.5) fw = 0.68;
            else fw = 0.84;
        }
        baseShades[i] = fw;
        const i3 = i * 3;
        colors[i3] = fw;
        colors[i3 + 1] = 0;
        colors[i3 + 2] = 0;
    }

    geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geom.setAttribute('aBiomeColor', new THREE.BufferAttribute(biomeColors, 3, true));
    return { geom, baseShades };
}

export function createItemEntityManager(deps) {
    const {
        scene,
        chunkHeight = 256,
        blockTypes,
        blockConfigFastArray,
        isChunkLoaded,
        getWorldRawLoaded,
        getBlockConfiguration,
        getBlockGeometry,
        getBlockMaterialsFast,
        getTextureAnimator = null,
        getWorldLightCell,
        lightLevelFactors,
        sharedSkyUniform,
        sharedBrightnessUniform,
        idToKey,
        keyToId,
        getPlayerPosition,
        getPlayerHeight,
        onPickupItem,
        spawnEffectParticle = null
    } = deps;

    const items = [];
    const _tmpBox = new THREE.Box3();
    const _tmpCenter = new THREE.Vector3();
    const _tmpSize = new THREE.Vector3();

    function resolvePreviewMeta(cfg) {
        const rawMeta = (cfg.previewState !== null && cfg.previewState !== undefined)
            ? cfg.previewState
            : (cfg.defaultState ?? 0);
        return rawMeta & (cfg.stateMask ?? 0xFFF);
    }

    function resolve2DIconSpec(cfg) {
        if (cfg.itemIcon) {
            if (typeof cfg.itemIcon === "string") {
                return { cacheKey: cfg.itemIcon, texture: cfg.itemIcon, color: null, overlay: null, overlayColor: null };
            }
            const tex = cfg.itemIcon.texture || null;
            if (!tex) return null;
            const color = (typeof cfg.itemIcon.color === "number") ? cfg.itemIcon.color : null;
            const overlay = cfg.itemIcon.overlay || null;
            const overlayColor = (typeof cfg.itemIcon.overlayColor === "number") ? cfg.itemIcon.overlayColor : null;
            const cacheKey = (color === null && !overlay)
                ? tex
                : `${tex}|${color ?? ""}|${overlay ?? ""}|${overlayColor ?? ""}`;
            return { cacheKey, texture: tex, color, overlay, overlayColor };
        }
        if (cfg.previewType === "2D") {
            const tex = cfg.previewTexture || cfg.textures?.all || cfg.textures?.side || cfg.textures?.top || null;
            return tex ? { cacheKey: tex, texture: tex, color: null, overlay: null, overlayColor: null } : null;
        }
        return null;
    }

    function resolve2DTintHex(cfg, maskedMeta, isGrayscale) {
        const variant = cfg._compiledVariants ? cfg._compiledVariants[maskedMeta] : null;
        const explicitColor = (variant && variant.defaultColor !== undefined)
            ? variant.defaultColor
            : (cfg.defaultColor ?? 0xffffff);

        if (explicitColor !== 0xffffff) {
            if (!cfg.itemIcon || (typeof cfg.itemIcon === "object" && cfg.itemIcon.tint === true)) {
                return explicitColor;
            }
        }
        if (cfg.biomeTint && isGrayscale) {
            return (cfg.biomeTint === "foliage") ? DEFAULT_FOLIAGE_HEX : DEFAULT_GRASS_HEX;
        }
        return 0xffffff;
    }

    function buildVisualForItem(ent, blockId, cfg) {
        const root = new THREE.Group();
        const spinGroup = new THREE.Group();
        root.add(spinGroup);

        const hasGlint = hasEnchantments(ent) || cfg.isEnchantedBook === true;

        ent.mesh = root;
        ent.spinGroup = spinGroup;
        ent.glintMesh = null;
        ent.isLightSource = !!(cfg.lightLevel > 0 || cfg.isLightSource);
        ent.ownedGeom = null;
        ent.ownedMat = null;
        ent.baseShades = null;
        ent.tintColor = new THREE.Color(0xffffff);
        ent.mode = "block3d";
        ent.lastLightCell = -1;

        const attach3D = () => {
            const maskedMeta = resolvePreviewMeta(cfg);
            const srcGeom = getBlockGeometry(cfg.previewGeometryType || cfg.geometryType, cfg, maskedMeta);
            const mats = getBlockMaterialsFast(blockId, maskedMeta);
            if (!srcGeom || !mats) return false;

            const { geom, baseShades } = cloneBlockGeometryForDrop(srcGeom);
            const mesh = new THREE.Mesh(geom, mats);

            mesh.updateMatrixWorld(true);
            _tmpBox.setFromObject(mesh);
            _tmpBox.getCenter(_tmpCenter);
            _tmpBox.getSize(_tmpSize);
            mesh.position.sub(_tmpCenter);

            const maxDim = Math.max(_tmpSize.x, _tmpSize.y, _tmpSize.z, 1.0);
            const holder = new THREE.Group();
            holder.add(mesh);
            if (hasGlint) {
                const glintMesh = new THREE.Mesh(geom, getItemGlintMaterial());
                glintMesh.position.copy(mesh.position);
                holder.add(glintMesh);
                ent.glintMesh = glintMesh;
            }
            const dropScale = (typeof cfg.dropScale === "number" && cfg.dropScale > 0) ? cfg.dropScale : 0.25;
            holder.scale.setScalar(dropScale / maxDim);

            spinGroup.add(holder);
            ent.mode = "block3d";
            ent.ownedGeom = geom;
            ent.baseShades = baseShades;
            ent.lastLightCell = -1;
            return true;
        };

        const iconSpec = resolve2DIconSpec(cfg);
        if (iconSpec) {
            const maskedMeta = resolvePreviewMeta(cfg);
            const mat = new THREE.MeshBasicMaterial({
                color: 0xffffff,
                vertexColors: true,
                alphaTest: 0.5,
                side: THREE.DoubleSide
            });
            const mesh = new THREE.Mesh(FALLBACK_2D_ITEM_GEO, mat);
            mesh.scale.setScalar(0.5);
            spinGroup.add(mesh);

            let glintMesh = null;
            if (hasGlint) {
                glintMesh = new THREE.Mesh(FALLBACK_2D_ITEM_GEO, getItemGlintMaterial());
                glintMesh.scale.setScalar(0.5);
                // 押し出しシルエット確定まで非表示にして四角いフラッシュを防止
                glintMesh.visible = false;
                spinGroup.add(glintMesh);
                ent.glintMesh = glintMesh;
            }

            ent.mode = "item2d";
            ent.ownedMat = mat;
            ent.tintColor.setHex(resolve2DTintHex(cfg, maskedMeta, false));

            const anim = (typeof getTextureAnimator === "function") ? getTextureAnimator() : null;
            if (anim && cfg.animated) {
                const animCfg = (cfg.animated === true) ? {} : cfg.animated;
                const animTex = anim.getOrCreateTexture(animCfg.texture || iconSpec.texture, animCfg);
                if (animTex) {
                    mat.map = animTex;
                    mat.needsUpdate = true;
                    ent.lastLightCell = -1;
                }
            } else {
                loadExtruded2DItem(iconSpec, (entry) => {
                    if (ent.disposed) return;
                    if (entry.failed || !entry.texture) {
                        spinGroup.remove(mesh);
                        if (glintMesh) {
                            spinGroup.remove(glintMesh);
                            ent.glintMesh = null;
                        }
                        mat.dispose();
                        ent.ownedMat = null;
                        if (cfg.geometryType !== "none") attach3D();
                        return;
                    }
                    mesh.geometry = entry.geometry;
                    if (glintMesh) {
                        glintMesh.geometry = entry.geometry;
                        glintMesh.material = getMaskedItemGlintMaterial(entry.texture);
                        glintMesh.visible = true;
                    }
                    mat.map = entry.texture;
                    mat.needsUpdate = true;
                    ent.tintColor.setHex(resolve2DTintHex(cfg, maskedMeta, entry.isGrayscale));
                    ent.lastLightCell = -1;
                });
            }
        } else {
            attach3D();
        }

        scene.add(root);
    }

    function disposeItemEntity(ent) {
        if (!ent || ent.disposed) return;
        ent.disposed = true;
        if (ent.mesh && ent.mesh.parent) {
            ent.mesh.parent.remove(ent.mesh);
        }
        if (ent.ownedGeom) {
            ent.ownedGeom.dispose();
            ent.ownedGeom = null;
        }
        if (ent.ownedMat) {
            ent.ownedMat.dispose();
            ent.ownedMat = null;
        }
        ent.glintMesh = null;
        ent.mesh = null;
        ent.spinGroup = null;
        ent.baseShades = null;
    }

    function removeAtIndex(idx) {
        if (idx < 0 || idx >= items.length) return;
        disposeItemEntity(items[idx]);
        items.splice(idx, 1);
    }

    function isSolidBlockAt(bx, by, bz) {
        if (by < 0) return true;
        if (by >= chunkHeight) return false;
        const raw = getWorldRawLoaded(bx, by, bz);
        if (raw <= 0) return false;
        const id = getRawBlockId(raw);
        const cfg = blockConfigFastArray[id];
        return !!(cfg && cfg.collision !== false);
    }

    function isInWaterAt(x, y, z) {
        const by = Math.floor(y) | 0;
        if (by < 0 || by >= chunkHeight) return false;
        const raw = getWorldRawLoaded(Math.floor(x) | 0, by, Math.floor(z) | 0);
        if (raw <= 0) return false;
        return getRawBlockId(raw) === blockTypes.WATER;
    }

    function emitBurnSmoke(ent, count = 3) {
        if (typeof spawnEffectParticle !== "function") return;
        for (let k = 0; k < count; k++) {
            spawnEffectParticle(
                "smoke",
                ent.x + (Math.random() - 0.5) * 0.25,
                ent.y + 0.15 + Math.random() * 0.2,
                ent.z + (Math.random() - 0.5) * 0.25,
                (Math.random() - 0.5) * 0.04,
                0.05 + Math.random() * 0.04,
                (Math.random() - 0.5) * 0.04,
                0.75
            );
        }
    }

    /**
     * Java Edition ItemEntity 準拠の環境消滅判定（溶岩即焼失・炎/延焼ダメージ消滅・サボテン接触消滅）
     * @returns {boolean} 消滅した場合は true
     */
    function checkItemHazards(ent) {
        const minX = Math.floor(ent.x - 0.16);
        const maxX = Math.floor(ent.x + 0.16);
        const minY = Math.floor(ent.y - 0.02);
        const maxY = Math.floor(ent.y + ITEM_HEIGHT);
        const minZ = Math.floor(ent.z - 0.16);
        const maxZ = Math.floor(ent.z + 0.16);

        let inWater = false;
        let inLava = false;
        let inFire = false;
        let hitCactus = false;

        for (let y = minY; y <= maxY; y++) {
            if (y < 0 || y >= chunkHeight) continue;
            for (let x = minX; x <= maxX; x++) {
                for (let z = minZ; z <= maxZ; z++) {
                    const raw = getWorldRawLoaded(x, y, z);
                    if (raw <= 0) continue;
                    const id = getRawBlockId(raw);
                    if (id === blockTypes.WATER) inWater = true;
                    else if (id === blockTypes.LAVA) inLava = true;
                    else if (blockTypes.FIRE && id === blockTypes.FIRE) inFire = true;
                    else if (blockTypes.CACTUS && id === blockTypes.CACTUS) hitCactus = true;
                }
            }
        }

        if (inWater) {
            ent.fireTicks = 0;
        }
        if (inLava) {
            emitBurnSmoke(ent, 5);
            return true;
        }
        if (hitCactus) {
            emitBurnSmoke(ent, 2);
            return true;
        }
        if (inFire) {
            ent.fireTicks = 60;
            if ((ent.age & 1) === 0) {
                ent.health -= 1;
                emitBurnSmoke(ent, 1);
            }
            if (ent.health <= 0) {
                emitBurnSmoke(ent, 4);
                return true;
            }
        } else if (ent.fireTicks > 0) {
            ent.fireTicks--;
            if ((ent.fireTicks % 6) === 0) {
                ent.health -= 1;
                emitBurnSmoke(ent, 1);
                if (ent.health <= 0) {
                    emitBurnSmoke(ent, 3);
                    return true;
                }
            }
        }
        return false;
    }

    function collidesSolid(cx, botY, cz) {
        const minX = Math.floor(cx - ITEM_HALF_WIDTH);
        const maxX = Math.floor(cx + ITEM_HALF_WIDTH);
        const minY = Math.floor(botY);
        const maxY = Math.floor(botY + ITEM_HEIGHT - 0.001);
        const minZ = Math.floor(cz - ITEM_HALF_WIDTH);
        const maxZ = Math.floor(cz + ITEM_HALF_WIDTH);

        for (let y = minY; y <= maxY; y++) {
            for (let x = minX; x <= maxX; x++) {
                for (let z = minZ; z <= maxZ; z++) {
                    if (isSolidBlockAt(x, y, z)) return true;
                }
            }
        }
        return false;
    }

    function applyLightToItem(ent) {
        const bx = Math.floor(ent.x) | 0;
        const by = Math.max(0, Math.min(chunkHeight - 1, Math.floor(ent.y + 0.15) | 0));
        const bz = Math.floor(ent.z) | 0;
        const rawCell = getWorldLightCell(bx, by, bz);
        const lightCell = (rawCell >= 0) ? rawCell : 0xF0;

        if (ent.mode === "block3d" && ent.ownedGeom && ent.baseShades) {
            if (lightCell === ent.lastLightCell) return;
            ent.lastLightCell = lightCell;

            const sky = lightLevelFactors[(lightCell >> 4) & 15];
            const blk = lightLevelFactors[lightCell & 15];
            const colorAttr = ent.ownedGeom.attributes.color;
            const arr = colorAttr.array;
            const shades = ent.baseShades;
            for (let i = 0, len = shades.length; i < len; i++) {
                const fw = shades[i];
                const i3 = i * 3;
                arr[i3] = sky * fw;
                arr[i3 + 1] = blk * fw;
                arr[i3 + 2] = 0;
            }
            colorAttr.needsUpdate = true;
            return;
        }

        if (ent.mode === "item2d" && ent.ownedMat) {
            let lit = 1.0;
            if (!ent.isLightSource) {
                const skyFactor = sharedSkyUniform ? sharedSkyUniform.value : 1.0;
                const brightness = sharedBrightnessUniform ? sharedBrightnessUniform.value : 1.0;
                const sky = lightLevelFactors[(lightCell >> 4) & 15] * skyFactor;
                const blk = lightLevelFactors[lightCell & 15];
                lit = Math.max(0.08, Math.min(1.0, Math.max(sky, blk) * brightness));
            }
            ent.ownedMat.color.setRGB(
                ent.tintColor.r * lit,
                ent.tintColor.g * lit,
                ent.tintColor.b * lit
            );
        }
    }

    /**
     * ドロップアイテムを1スタック生成する
     */
    function spawn(blockId, x, y, z, options = null) {
        const bid = blockId | 0;
        if (bid <= 0 || bid === blockTypes.SKY) return null;

        const cfg = getBlockConfiguration(bid);
        if (!cfg || cfg.geometryType === "water") return null;
        if (cfg.geometryType === "none" && !resolve2DIconSpec(cfg)) return null;

        if (items.length >= MAX_ITEM_ENTITIES) {
            removeAtIndex(0);
        }

        const maxStack = (Number.isInteger(cfg.maxStackSize) && cfg.maxStackSize > 0) ? cfg.maxStackSize : MAX_STACK_SIZE;
        const vx = (options && Number.isFinite(options.vx)) ? options.vx : ((Math.random() - 0.5) * 0.16);
        const vy = (options && Number.isFinite(options.vy)) ? options.vy : 0.2;
        const vz = (options && Number.isFinite(options.vz)) ? options.vz : ((Math.random() - 0.5) * 0.16);
        const count = Math.max(1, Math.min(maxStack, (options && Number.isInteger(options.count)) ? options.count : 1));
        const pickupDelay = (options && Number.isInteger(options.pickupDelay)) ? Math.max(0, options.pickupDelay) : 10;
        const age = (options && Number.isInteger(options.age)) ? Math.max(0, options.age) : 0;

        const durability = (options && Number.isInteger(options.durability) && options.durability >= 0) ? options.durability : null;
        const enchantments = (options && options.enchantments) ? cloneEnchantments(options.enchantments) : null;
        const customName = (options && typeof options.customName === "string" && options.customName.length > 0) ? options.customName : "";
        const repairCost = (options && Number.isInteger(options.repairCost) && options.repairCost > 0) ? options.repairCost : 0;

        const ent = {
            blockId: bid,
            count,
            durability,
            enchantments,
            customName,
            repairCost,
            x, y, z,
            prevX: x, prevY: y, prevZ: z,
            vx, vy, vz,
            onGround: false,
            age,
            pickupDelay,
            health: 5,
            fireTicks: 0,
            bobOffset: Math.random() * Math.PI * 2,
            disposed: false,
            mesh: null,
            spinGroup: null
        };

        buildVisualForItem(ent, bid, cfg);
        ent.mesh.position.set(x, y + 0.25, z);
        applyLightToItem(ent);
        items.push(ent);
        return ent;
    }

    /**
     * ブロック破壊時の標準ドロップ（ブロック中心付近から小さく跳ねる）
     */
    function spawnBlockDrop(blockId, bx, by, bz, count = 1, itemMeta = null) {
        const ox = bx + 0.5 + (Math.random() - 0.5) * 0.3;
        const oy = by + 0.35 + (Math.random() - 0.5) * 0.15;
        const oz = bz + 0.5 + (Math.random() - 0.5) * 0.3;
        return spawn(blockId, ox, oy, oz, {
            vx: (Math.random() - 0.5) * 0.16,
            vy: 0.2,
            vz: (Math.random() - 0.5) * 0.16,
            count,
            pickupDelay: 10,
            durability: itemMeta?.durability ?? null,
            enchantments: itemMeta?.enchantments ?? null,
            customName: itemMeta?.customName || "",
            repairCost: itemMeta?.repairCost || 0
        });
    }

    /**
     * プレイヤーの Q キー投げ捨て（Java Edition Player#drop 準拠: 40 ticks 回収猶予）
     */
    function spawnPlayerThrow(blockId, eyeX, eyeY, eyeZ, dirX, dirY, dirZ, count = 1, itemMeta = null) {
        const spreadAngle = Math.random() * Math.PI * 2;
        const spreadMag = 0.02 * Math.random();
        return spawn(blockId, eyeX, eyeY - 0.3, eyeZ, {
            vx: dirX * 0.3 + Math.cos(spreadAngle) * spreadMag,
            vy: dirY * 0.3 + 0.1 + (Math.random() - Math.random()) * 0.04,
            vz: dirZ * 0.3 + Math.sin(spreadAngle) * spreadMag,
            count,
            pickupDelay: 40,
            durability: itemMeta?.durability ?? null,
            enchantments: itemMeta?.enchantments ?? null,
            customName: itemMeta?.customName || "",
            repairCost: itemMeta?.repairCost || 0
        });
    }

    function stepItemPhysics(ent) {
        const inWater = isInWaterAt(ent.x, ent.y + 0.1, ent.z);

        // 重力または水中浮力
        if (inWater) {
            ent.vx *= ITEM_WATER_DRAG;
            ent.vz *= ITEM_WATER_DRAG;
            ent.vy = Math.min(0.06, ent.vy + 0.008);
        } else {
            ent.vy -= ITEM_GRAVITY;
        }

        // Y軸移動・着地
        const nextY = ent.y + ent.vy;
        if (!collidesSolid(ent.x, nextY, ent.z)) {
            ent.y = nextY;
            ent.onGround = false;
        } else {
            if (ent.vy < 0) {
                ent.y = Math.floor(ent.y);
                ent.onGround = true;
            }
            ent.vy = 0;
        }

        // X軸移動
        const nextX = ent.x + ent.vx;
        if (!collidesSolid(nextX, ent.y + 0.005, ent.z)) {
            ent.x = nextX;
        } else {
            ent.vx *= -0.35;
        }

        // Z軸移動
        const nextZ = ent.z + ent.vz;
        if (!collidesSolid(ent.x, ent.y + 0.005, nextZ)) {
            ent.z = nextZ;
        } else {
            ent.vz *= -0.35;
        }

        // 摩擦・空気抵抗（Java Edition ItemEntity#tick 準拠）
        const dragXZ = ent.onGround ? ITEM_GROUND_FRICTION : ITEM_DRAG_AIR;
        ent.vx *= dragXZ;
        ent.vz *= dragXZ;
        ent.vy *= ITEM_DRAG_AIR;

        if (ent.onGround && ent.vy < 0) {
            ent.vy *= -0.5;
        }
        if (Math.abs(ent.vx) < 0.001) ent.vx = 0;
        if (Math.abs(ent.vz) < 0.001) ent.vz = 0;
        if (Math.abs(ent.vy) < 0.001 && ent.onGround) ent.vy = 0;
    }

    function canMergeDropItems(a, b) {
        if (a.blockId !== b.blockId) return false;
        if (a.durability !== null || b.durability !== null) return false;
        if (hasEnchantments(a) || hasEnchantments(b)) return false;
        if ((a.customName || "") !== (b.customName || "")) return false;
        if ((a.repairCost || 0) !== (b.repairCost || 0)) return false;
        return true;
    }

    function tryMergeNearbyItems() {
        for (let i = items.length - 1; i >= 0; i--) {
            const a = items[i];
            if (!a) continue;
            const cfgA = blockConfigFastArray[a.blockId];
            const maxStack = (cfgA && Number.isInteger(cfgA.maxStackSize) && cfgA.maxStackSize > 0) ? cfgA.maxStackSize : MAX_STACK_SIZE;
            if (a.count >= maxStack || hasEnchantments(a)) continue;

            for (let j = i - 1; j >= 0; j--) {
                const b = items[j];
                if (!b || b.count >= maxStack || !canMergeDropItems(a, b)) continue;

                const dx = a.x - b.x;
                const dy = a.y - b.y;
                const dz = a.z - b.z;
                if ((dx * dx + dy * dy + dz * dz) > MERGE_RADIUS_SQ) continue;

                // 大きい方のスタックへ合体（同数なら古い方 b へ合体）
                const target = (b.count >= a.count) ? b : a;
                const sourceIdx = (target === b) ? i : j;
                const source = items[sourceIdx];

                const space = maxStack - target.count;
                const moved = Math.min(space, source.count);
                if (moved <= 0) continue;

                target.count += moved;
                target.pickupDelay = Math.max(target.pickupDelay, source.pickupDelay);
                target.age = Math.min(target.age, source.age);
                source.count -= moved;

                if (source.count <= 0) {
                    removeAtIndex(sourceIdx);
                    if (sourceIdx === i) break;
                    i--;
                }
            }
        }
    }

    let mergeTickCounter = 0;

    function tick() {
        const playerPos = getPlayerPosition ? getPlayerPosition() : null;
        const pHeight = getPlayerHeight ? getPlayerHeight() : 1.8;

        for (let i = items.length - 1; i >= 0; i--) {
            const ent = items[i];
            ent.prevX = ent.x;
            ent.prevY = ent.y;
            ent.prevZ = ent.z;

            const cx = Math.floor(ent.x) >> 4;
            const cz = Math.floor(ent.z) >> 4;
            if (!isChunkLoaded(cx, cz)) {
                if (ent.mesh) ent.mesh.visible = false;
                continue;
            }
            if (ent.mesh) ent.mesh.visible = true;

            ent.age++;
            if (ent.pickupDelay > 0) ent.pickupDelay--;

            if (ent.age >= DESPAWN_AGE_TICKS || ent.y < -32) {
                removeAtIndex(i);
                continue;
            }

            // プレイヤーへの吸着＆回収判定
            if (playerPos && ent.pickupDelay === 0) {
                const targetY = playerPos.y + pHeight * 0.45;
                const dx = playerPos.x - ent.x;
                const dy = targetY - (ent.y + 0.15);
                const dz = playerPos.z - ent.z;
                const distSq = dx * dx + dy * dy + dz * dz;

                if (
                    Math.abs(dx) <= PICKUP_XZ_RANGE &&
                    Math.abs(dz) <= PICKUP_XZ_RANGE &&
                    ent.y >= playerPos.y - 0.5 &&
                    ent.y <= playerPos.y + pHeight + PICKUP_Y_RANGE
                ) {
                    const accepted = (typeof onPickupItem === "function")
                        ? onPickupItem(ent.blockId, ent.count, ent)
                        : true;
                    if (accepted) {
                        removeAtIndex(i);
                        continue;
                    }
                } else if (distSq < MAGNET_RANGE_SQ && distSq > 0.0001) {
                    const invDist = 1.0 / Math.sqrt(distSq);
                    ent.vx += dx * invDist * 0.08;
                    ent.vy += dy * invDist * 0.08;
                    ent.vz += dz * invDist * 0.08;
                }
            }

            stepItemPhysics(ent);
            if (checkItemHazards(ent)) {
                removeAtIndex(i);
                continue;
            }
            applyLightToItem(ent);
        }

        mergeTickCounter++;
        if (mergeTickCounter >= MERGE_CHECK_INTERVAL) {
            mergeTickCounter = 0;
            if (items.length > 1) tryMergeNearbyItems();
        }
    }

    function updateRenderInterpolation(alpha) {
        const t = alpha < 0 ? 0 : (alpha > 1 ? 1 : alpha);
        for (let i = 0; i < items.length; i++) {
            const ent = items[i];
            if (!ent.mesh || !ent.mesh.visible) continue;

            const rx = ent.prevX + (ent.x - ent.prevX) * t;
            const ry = ent.prevY + (ent.y - ent.prevY) * t;
            const rz = ent.prevZ + (ent.z - ent.prevZ) * t;

            // Java Edition ItemEntityRenderer 準拠: 上下サイン波浮遊(0.1ブロック振幅) + 緩やかなY軸回転
            const renderAge = ent.age + t;
            const bobY = Math.sin(renderAge * 0.1 + ent.bobOffset) * 0.1 + 0.1;
            const rotY = renderAge * 0.05 + ent.bobOffset;

            ent.mesh.position.set(rx, ry + 0.16 + bobY, rz);
            if (ent.spinGroup) {
                ent.spinGroup.rotation.y = rotY;
            }
        }
    }

    function exportState() {
        const out = [];
        for (let i = 0; i < items.length; i++) {
            const e = items[i];
            const key = idToKey(e.blockId);
            if (!key || key === "SKY") continue;
            const rec = {
                key,
                count: e.count,
                Pos: [e.x, e.y, e.z],
                Motion: [e.vx, e.vy, e.vz],
                Age: e.age,
                PickupDelay: e.pickupDelay
            };
            if (Number.isInteger(e.durability) && e.durability >= 0) rec.durability = e.durability;
            const ench = cloneEnchantments(e.enchantments);
            if (ench) rec.enchantments = ench;
            if (e.customName) rec.customName = e.customName;
            if (e.repairCost > 0) rec.repairCost = e.repairCost;
            out.push(rec);
        }
        return out;
    }

    function importState(savedList) {
        clear();
        if (!Array.isArray(savedList)) return;
        for (let i = 0; i < savedList.length; i++) {
            const s = savedList[i];
            if (!s || typeof s.key !== "string" || !Array.isArray(s.Pos) || s.Pos.length < 3) continue;
            const bid = keyToId(s.key);
            if (!bid || bid === blockTypes.SKY) continue;
            spawn(bid, s.Pos[0], s.Pos[1], s.Pos[2], {
                vx: Array.isArray(s.Motion) ? s.Motion[0] : 0,
                vy: Array.isArray(s.Motion) ? s.Motion[1] : 0,
                vz: Array.isArray(s.Motion) ? s.Motion[2] : 0,
                count: Number.isInteger(s.count) ? s.count : 1,
                age: Number.isInteger(s.Age) ? s.Age : 0,
                pickupDelay: Number.isInteger(s.PickupDelay) ? s.PickupDelay : 10,
                durability: Number.isInteger(s.durability) ? s.durability : null,
                enchantments: s.enchantments ?? null,
                customName: s.customName || "",
                repairCost: Number.isInteger(s.repairCost) ? s.repairCost : 0
            });
        }
    }

    function isAnyItemInBox(minX, minY, minZ, maxX, maxY, maxZ) {
        for (let i = 0; i < items.length; i++) {
            const ent = items[i];
            if (!ent || ent.disposed) continue;
            if (
                ent.x + ITEM_HALF_WIDTH > minX && ent.x - ITEM_HALF_WIDTH < maxX &&
                ent.y + ITEM_HEIGHT > minY && ent.y < maxY &&
                ent.z + ITEM_HALF_WIDTH > minZ && ent.z - ITEM_HALF_WIDTH < maxZ
            ) {
                return true;
            }
        }
        return false;
    }

    /**
     * 指定範囲内のドロップアイテムをホッパー等へ吸い込む
     * @param {function(string, number): number} acceptFn - (itemKey, availableCount) => 実際に吸い込んだ個数
     * @returns {boolean} 1個以上吸い込んだ場合 true
     */
    function pullItemInBox(minX, minY, minZ, maxX, maxY, maxZ, acceptFn) {
        if (typeof acceptFn !== "function") return false;
        for (let i = items.length - 1; i >= 0; i--) {
            const ent = items[i];
            if (!ent || ent.disposed || ent.count <= 0) continue;
            if (
                ent.x + ITEM_HALF_WIDTH > minX && ent.x - ITEM_HALF_WIDTH < maxX &&
                ent.y + ITEM_HEIGHT > minY && ent.y < maxY &&
                ent.z + ITEM_HALF_WIDTH > minZ && ent.z - ITEM_HALF_WIDTH < maxZ
            ) {
                const key = idToKey(ent.blockId);
                if (!key || key === "SKY") continue;
                const itemMeta = {};
                let hasMeta = false;
                if (Number.isInteger(ent.durability) && ent.durability >= 0) {
                    itemMeta.durability = ent.durability;
                    hasMeta = true;
                }
                const ench = cloneEnchantments(ent.enchantments);
                if (ench) {
                    itemMeta.enchantments = ench;
                    hasMeta = true;
                }
                if (ent.customName) {
                    itemMeta.customName = ent.customName;
                    hasMeta = true;
                }
                if (ent.repairCost > 0) {
                    itemMeta.repairCost = ent.repairCost;
                    hasMeta = true;
                }
                const taken = acceptFn(key, ent.count, hasMeta ? itemMeta : null) | 0;
                if (taken > 0) {
                    ent.count -= taken;
                    if (ent.count <= 0) {
                        removeAtIndex(i);
                    }
                    return true;
                }
            }
        }
        return false;
    }

    function clear() {
        for (let i = items.length - 1; i >= 0; i--) {
            disposeItemEntity(items[i]);
        }
        items.length = 0;
        mergeTickCounter = 0;
    }

    return {
        get count() { return items.length; },
        get items() { return items; },
        spawn,
        spawnBlockDrop,
        spawnPlayerThrow,
        tick,
        updateRenderInterpolation,
        isAnyItemInBox,
        pullItemInBox,
        exportState,
        importState,
        clear
    };
}