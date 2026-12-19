"use strict";
import * as THREE from '../build/three.module.js';
import { createPlayerMesh, loadPlayerHeldItemVisual } from './mob_registry.js';
import { getItemGlintMaterial, getMaskedItemGlintMaterial } from '../blocks/enchant_glint.js';
import { hasEnchantments } from '../world/enchantment_engine.js';

/* ======================================================
   【プレイヤー 3D 全身アバター管理】(entities/player_avatar.js)
   - Java Edition PlayerModel / HumanoidModel / ItemInHandLayer 準拠
   - 手持ち 3D ブロック / 2D アイテム・弓引き絞り 3 段階・4 部位防具・騎乗/スニーク姿勢
   ====================================================== */

function wrapPlayerAngle(a) {
    while (a > Math.PI) a -= Math.PI * 2;
    while (a < -Math.PI) a += Math.PI * 2;
    return a;
}

export function createPlayerAvatar(deps) {
    const {
        scene,
        player,
        chunkHeight = 256,
        lightLevelFactors,
        getYaw,
        getPitch,
        getActiveBlockType,
        getSneakActive,
        getFlightMode,
        getBlockConfiguration,
        getBlockGeometry,
        getBlockMaterialsFast,
        getWorldLightCell,
        sampleWorldLightColor,
        getPlayerData,
        getFirstPersonHand,
        getBoatManager,
        getMinecartManager,
        isHurt
    } = deps;

    const mesh = createPlayerMesh("textures/entity/steve.png");
    mesh.visible = false;
    scene.add(mesh);

    // Java Edition ItemInHandLayer#renderArmWithItem 準拠:
    // 拳の前面・底面 (0, -10/16, +2/16) を原点にし、Rx(+90°) * Ry(180°) で thirdperson_righthand 座標系へ一致
    const heldAnchor = new THREE.Group();
    heldAnchor.position.set(0, -10 / 16, 2 / 16);
    heldAnchor.rotation.order = "XYZ";
    heldAnchor.rotation.set(Math.PI * 0.5, Math.PI, 0);
    if (mesh.userData.partGroups) {
        if (mesh.userData.partGroups.armR) {
            mesh.userData.partGroups.armR.rotation.order = "YXZ";
            mesh.userData.partGroups.armR.add(heldAnchor);
        }
        if (mesh.userData.partGroups.armL) {
            mesh.userData.partGroups.armL.rotation.order = "YXZ";
        }
        if (mesh.userData.partGroups.legBR) {
            mesh.userData.partGroups.legBR.rotation.order = "ZYX";
        }
        if (mesh.userData.partGroups.legBL) {
            mesh.userData.partGroups.legBL.rotation.order = "ZYX";
        }
    }

    const _heldBox = new THREE.Box3();
    const _heldCenter = new THREE.Vector3();
    const _heldSize = new THREE.Vector3();
    const _armorKeysTmp = ["", "", "", ""];
    const _armorEnchTmp = [false, false, false, false];
    const _avatarLightRgb = { r: 0.85, g: 0.85, b: 0.85 };

    let heldBlockId = -1;
    let heldIsEnchanted = false;
    let heldBuildToken = 0;
    let heldMode = "none"; // "none" | "block3d" | "item2d"
    let heldBlockGeom = null;
    let heldLastLightCell = -1;
    let held2DMat = null;
    let held2DMesh = null;
    let heldGlintMesh = null;
    let heldItemCfg = null;
    let appliedAvatarBowTex = "";
    let held2DIsLightSource = false;

    let bodyYaw = Math.PI;
    let prevBodyYaw = Math.PI;
    let limbSwing = 0;
    let prevLimbSwing = 0;
    let limbSwingAmount = 0;
    let prevLimbSwingAmount = 0;
    let animAgeTicks = 0;

    function clearHeldVisual() {
        while (heldAnchor.children.length > 0) {
            heldAnchor.remove(heldAnchor.children[0]);
        }
        if (heldBlockGeom) {
            heldBlockGeom.dispose();
            heldBlockGeom = null;
        }
        if (held2DMesh && held2DMesh.userData.ownsGeometry && held2DMesh.geometry) {
            held2DMesh.geometry.dispose();
        }
        if (held2DMat) {
            held2DMat.dispose();
            held2DMat = null;
        }
        held2DMesh = null;
        heldGlintMesh = null;
        heldItemCfg = null;
        appliedAvatarBowTex = "";
        heldMode = "none";
        heldLastLightCell = -1;
        held2DIsLightSource = false;
    }

    function cloneBlockGeomForAvatar(srcGeom) {
        const geom = srcGeom.clone();
        const posAttr = geom.getAttribute("position");
        const normAttr = geom.getAttribute("normal");
        const vCount = posAttr ? posAttr.count : 0;
        const colors = new Float32Array(vCount * 3);
        const biomeColors = new Uint8Array(vCount * 3);

        // 静止チャンクと同一の R=天空光 / G=ブロック光 / B=面陰影(fw) フォーマットへ統一
        for (let i = 0; i < vCount; i++) {
            let fw = 0.8;
            if (normAttr) {
                const ny = normAttr.getY(i);
                const nz = normAttr.getZ(i);
                if (ny > 0.5) fw = 1.0;
                else if (ny < -0.5) fw = 0.5;
                else if (Math.abs(nz) > 0.5) fw = 0.65;
            }
            const i3 = i * 3;
            colors[i3] = 1.0;
            colors[i3 + 1] = 0.0;
            colors[i3 + 2] = fw;
        }
        geom.setAttribute("color", new THREE.BufferAttribute(colors, 3));
        geom.setAttribute("aBiomeColor", new THREE.BufferAttribute(biomeColors, 3, true));
        return geom;
    }

    function resolveAvatar2DIconSpec(cfg) {
        if (cfg.itemIcon) {
            if (typeof cfg.itemIcon === "string") {
                return { cacheKey: cfg.itemIcon, texture: cfg.itemIcon, color: null, overlay: null, overlayColor: null };
            }
            const tex = cfg.itemIcon.texture || null;
            if (!tex) return null;
            const color = (typeof cfg.itemIcon.color === "number") ? cfg.itemIcon.color : null;
            const overlay = cfg.itemIcon.overlay || null;
            const overlayColor = (typeof cfg.itemIcon.overlayColor === "number") ? cfg.itemIcon.overlayColor : null;
            return {
                cacheKey: `${tex}|${color ?? ""}|${overlay ?? ""}|${overlayColor ?? ""}`,
                texture: tex,
                color,
                overlay,
                overlayColor
            };
        }
        if (cfg.previewType === "2D") {
            const tex = cfg.previewTexture || cfg.textures?.all || cfg.textures?.side || cfg.textures?.top || null;
            if (!tex) return null;
            const tint = (cfg.biomeTint === "foliage")
                ? 0x77AB2F
                : (cfg.biomeTint === "grass" ? 0x91BD59 : null);
            return { cacheKey: `${tex}|${tint ?? ""}`, texture: tex, color: tint, overlay: null, overlayColor: null };
        }
        return null;
    }

    function syncHeldItem(blockId) {
        const nextId = blockId | 0;
        if (nextId === heldBlockId) return;
        heldBlockId = nextId;
        heldBuildToken++;
        const tok = heldBuildToken;

        clearHeldVisual();
        if (nextId <= 0) return;

        const cfg = getBlockConfiguration(nextId);
        if (!cfg) return;

        const iconSpec = resolveAvatar2DIconSpec(cfg);
        if (iconSpec) {
            const mat = new THREE.MeshBasicMaterial({
                color: 0xffffff,
                vertexColors: true,
                alphaTest: 0.5,
                side: THREE.DoubleSide
            });
            const holder = new THREE.Group();
            const isBow = (cfg.isBow === true);
            const isHandheld = !isBow && (cfg.isHandheld === true || cfg.isTool === true) && !cfg.isShears && !cfg.isFlintAndSteel;
            const d2r = Math.PI / 180;

            holder.rotation.order = "XYZ";
            if (isBow) {
                holder.position.set(-1 / 16, -2 / 16, 2.5 / 16);
                holder.rotation.set(-80 * d2r, 260 * d2r, -40 * d2r);
                holder.scale.setScalar(0.9);
            } else if (isHandheld) {
                holder.position.set(0, 4 / 16, 0.5 / 16);
                holder.rotation.set(0, -90 * d2r, 55 * d2r);
                holder.scale.setScalar(0.85);
            } else {
                holder.position.set(0, 3 / 16, 1 / 16);
                holder.rotation.set(0, 0, 0);
                holder.scale.setScalar(0.55);
            }

            const itemMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
            itemMesh.visible = false;
            itemMesh.userData.ownsGeometry = true;
            const glintMesh = new THREE.Mesh(itemMesh.geometry, getItemGlintMaterial());
            glintMesh.visible = false;
            itemMesh.add(glintMesh);
            holder.add(itemMesh);
            heldAnchor.add(holder);

            heldMode = "item2d";
            held2DMat = mat;
            held2DMesh = itemMesh;
            heldGlintMesh = glintMesh;
            heldItemCfg = cfg;
            appliedAvatarBowTex = iconSpec.texture || "";
            held2DIsLightSource = !!(cfg.lightLevel > 0 || cfg.isLightSource);

            if (isBow && Array.isArray(cfg.pullTextures)) {
                for (let i = 0; i < cfg.pullTextures.length; i++) {
                    loadPlayerHeldItemVisual(cfg.pullTextures[i], null);
                }
            }

            loadPlayerHeldItemVisual(iconSpec, (entry) => {
                if (tok !== heldBuildToken || !held2DMat || held2DMesh !== itemMesh) return;
                if (entry.failed || !entry.texture) {
                    clearHeldVisual();
                    return;
                }
                if (itemMesh.userData.ownsGeometry && itemMesh.geometry) {
                    itemMesh.geometry.dispose();
                    itemMesh.userData.ownsGeometry = false;
                }
                itemMesh.geometry = entry.geometry;
                if (heldGlintMesh === glintMesh) {
                    glintMesh.geometry = entry.geometry;
                    glintMesh.material = getMaskedItemGlintMaterial(entry.texture);
                    glintMesh.visible = heldIsEnchanted;
                }
                held2DMat.map = entry.texture;
                held2DMat.needsUpdate = true;
                itemMesh.visible = true;
            });
            return;
        }

        if (cfg.geometryType === "none") return;

        const rawMeta = (cfg.previewState !== null && cfg.previewState !== undefined)
            ? cfg.previewState
            : (cfg.defaultState ?? 0);
        const maskedMeta = rawMeta & (cfg.stateMask ?? 0xFFF);
        const srcGeom = getBlockGeometry(cfg.previewGeometryType || cfg.geometryType, cfg, maskedMeta);
        const mats = getBlockMaterialsFast(nextId, maskedMeta);
        if (!srcGeom || !mats) return;

        const geom = cloneBlockGeomForAvatar(srcGeom);
        const bMesh = new THREE.Mesh(geom, mats);
        bMesh.updateMatrixWorld(true);
        _heldBox.setFromObject(bMesh);
        _heldBox.getCenter(_heldCenter);
        _heldBox.getSize(_heldSize);
        bMesh.position.sub(_heldCenter);

        const glintMesh = new THREE.Mesh(geom, getItemGlintMaterial());
        glintMesh.visible = heldIsEnchanted;
        bMesh.add(glintMesh);

        const maxDim = Math.max(_heldSize.x, _heldSize.y, _heldSize.z, 1.0);
        const holder = new THREE.Group();
        holder.add(bMesh);
        const d2r = Math.PI / 180;
        holder.rotation.order = "XYZ";
        holder.position.set(0, 2.5 / 16, 0);
        holder.rotation.set(75 * d2r, 45 * d2r, 0);
        holder.scale.setScalar(0.375 / maxDim);

        heldAnchor.add(holder);
        heldMode = "block3d";
        heldBlockGeom = geom;
        heldGlintMesh = glintMesh;
        heldLastLightCell = -1;
    }

    function syncAvatarBowPullVisual(active, stage) {
        if (heldMode !== "item2d" || !held2DMesh || !held2DMat || !heldItemCfg || heldItemCfg.isBow !== true) {
            return;
        }
        const pullList = Array.isArray(heldItemCfg.pullTextures) ? heldItemCfg.pullTextures : null;
        const standbyPath = (typeof heldItemCfg.itemIcon === "string")
            ? heldItemCfg.itemIcon
            : (heldItemCfg.itemIcon && heldItemCfg.itemIcon.texture) || "";

        let targetPath = standbyPath;
        if (active && pullList && stage >= 0) {
            const idx = Math.min(pullList.length - 1, stage | 0);
            if (pullList[idx]) targetPath = pullList[idx];
        }

        if (!targetPath || targetPath === appliedAvatarBowTex) return;
        appliedAvatarBowTex = targetPath;
        const tok = heldBuildToken;
        const targetMesh = held2DMesh;

        loadPlayerHeldItemVisual(targetPath, (entry) => {
            if (tok !== heldBuildToken || appliedAvatarBowTex !== targetPath || !held2DMat || held2DMesh !== targetMesh) {
                return;
            }
            if (!entry.failed && entry.texture) {
                if (targetMesh.userData.ownsGeometry && targetMesh.geometry) {
                    targetMesh.geometry.dispose();
                    targetMesh.userData.ownsGeometry = false;
                }
                targetMesh.geometry = entry.geometry;
                if (heldGlintMesh) {
                    heldGlintMesh.geometry = entry.geometry;
                    heldGlintMesh.material = getMaskedItemGlintMaterial(entry.texture);
                    heldGlintMesh.visible = heldIsEnchanted;
                }
                held2DMat.map = entry.texture;
                held2DMat.needsUpdate = true;
                targetMesh.visible = true;
            }
        });
    }

    function syncArmorVisual() {
        const playerData = getPlayerData();
        if (typeof mesh.userData.setArmorKeys !== "function" || !playerData || typeof playerData.getArmorSlot !== "function") return;
        for (let i = 0; i < 4; i++) {
            const slot = playerData.getArmorSlot(i);
            _armorKeysTmp[i] = (slot && slot.key) ? slot.key : "";
            _armorEnchTmp[i] = !!(slot && hasEnchantments(slot));
        }
        mesh.userData.setArmorKeys(_armorKeysTmp, _armorEnchTmp);
    }

    function reset(initialYaw = 0) {
        const modelYaw = wrapPlayerAngle(initialYaw + Math.PI);
        bodyYaw = modelYaw;
        prevBodyYaw = modelYaw;
        limbSwing = 0;
        prevLimbSwing = 0;
        limbSwingAmount = 0;
        prevLimbSwingAmount = 0;
        animAgeTicks = 0;
        heldBlockId = -1;
        clearHeldVisual();
        if (typeof mesh.userData.setArmorKeys === "function") {
            mesh.userData.setArmorKeys(["", "", "", ""], [false, false, false, false]);
        }
        mesh.visible = false;
    }

    function stepTick() {
        prevBodyYaw = bodyYaw;
        prevLimbSwing = limbSwing;
        prevLimbSwingAmount = limbSwingAmount;
        animAgeTicks++;

        const headYaw = wrapPlayerAngle(getYaw() + Math.PI);
        const dx = player.position.x - player.prevPosition.x;
        const dz = player.position.z - player.prevPosition.z;
        const distSqXZ = dx * dx + dz * dz;
        const distXZ = Math.sqrt(distSqXZ);

        let targetAmount = distXZ * 4.0;
        if (targetAmount > 1.0) targetAmount = 1.0;
        limbSwingAmount += (targetAmount - limbSwingAmount) * 0.4;
        if (limbSwingAmount < 0.001) limbSwingAmount = 0;
        limbSwing += limbSwingAmount;

        const boatMgr = getBoatManager();
        const cartMgr = getMinecartManager();
        let targetBodyYaw = bodyYaw;
        if (boatMgr && boatMgr.isPlayerRiding()) {
            const rb = boatMgr.getRidingBoat();
            if (rb) targetBodyYaw = wrapPlayerAngle(rb.yaw);
        } else if (cartMgr && cartMgr.isPlayerRiding()) {
            const rc = cartMgr.getRidingCart();
            if (rc) {
                const yawA = wrapPlayerAngle(rc.yaw);
                const yawB = wrapPlayerAngle(rc.yaw + Math.PI);
                const dA = Math.abs(wrapPlayerAngle(headYaw - yawA));
                const dB = Math.abs(wrapPlayerAngle(headYaw - yawB));
                targetBodyYaw = (dA <= dB) ? yawA : yawB;
            }
        } else if (distSqXZ > 0.0025) {
            const moveYaw = Math.atan2(dx, dz);
            const absDiff = Math.abs(wrapPlayerAngle(headYaw - moveYaw));
            targetBodyYaw = (absDiff > (95 * Math.PI) / 180)
                ? wrapPlayerAngle(moveYaw + Math.PI)
                : moveYaw;
        }

        const hand = getFirstPersonHand();
        const useStateForBody = (hand && typeof hand.getUseActionState === "function")
            ? hand.getUseActionState()
            : null;
        if (
            (hand && typeof hand.getSwingProgress === "function" && hand.getSwingProgress() > 0) ||
            (useStateForBody && (useStateForBody.bowActive || useStateForBody.eatActive))
        ) {
            targetBodyYaw = headYaw;
        }

        bodyYaw = wrapPlayerAngle(bodyYaw + wrapPlayerAngle(targetBodyYaw - bodyYaw) * 0.3);

        const maxHeadOffset = (75 * Math.PI) / 180;
        const softPullOffset = (50 * Math.PI) / 180;
        let headDiff = wrapPlayerAngle(headYaw - bodyYaw);
        if (headDiff > maxHeadOffset) headDiff = maxHeadOffset;
        else if (headDiff < -maxHeadOffset) headDiff = -maxHeadOffset;
        bodyYaw = wrapPlayerAngle(headYaw - headDiff);

        if (Math.abs(headDiff) > softPullOffset) {
            bodyYaw = wrapPlayerAngle(bodyYaw + headDiff * 0.2);
        }
    }

    function updateRender(interpX, interpY, interpZ, alpha, isVisible, isRiding = false) {
        if (!isVisible) {
            mesh.visible = false;
            return;
        }

        mesh.visible = true;
        mesh.position.set(interpX, interpY, interpZ);

        const visualPivot = mesh.userData.visualPivot;
        if (visualPivot) {
            if (isRiding) {
                visualPivot.position.set(0, -0.42, -0.12);
            } else {
                visualPivot.position.set(0, 0, 0);
            }
        }

        const pDataForHeld = getPlayerData();
        const heldSlot = (pDataForHeld && typeof pDataForHeld.getSlot === "function" && pDataForHeld.data)
            ? pDataForHeld.getSlot(pDataForHeld.data.selectedItemSlot)
            : null;
        const nextHeldEnch = !!(heldSlot && (hasEnchantments(heldSlot) || heldSlot.key === "ENCHANTED_BOOK"));
        heldIsEnchanted = nextHeldEnch;

        syncHeldItem(getActiveBlockType());
        if (heldGlintMesh) {
            heldGlintMesh.visible = heldIsEnchanted && (heldMode === "block3d" || (!!held2DMesh && held2DMesh.visible));
        }
        syncArmorVisual();

        const t = alpha < 0 ? 0 : (alpha > 1 ? 1 : alpha);
        const interpBodyYaw = wrapPlayerAngle(prevBodyYaw + wrapPlayerAngle(bodyYaw - prevBodyYaw) * t);
        mesh.rotation.y = interpBodyYaw;

        const curYaw = getYaw();
        const curPitch = getPitch();
        const parts = mesh.userData.partGroups;
        if (parts) {
            const headYaw = wrapPlayerAngle(curYaw + Math.PI);
            let relHeadYaw = wrapPlayerAngle(headYaw - interpBodyYaw);
            const maxHeadOffset = (75 * Math.PI) / 180;
            if (relHeadYaw > maxHeadOffset) relHeadYaw = maxHeadOffset;
            else if (relHeadYaw < -maxHeadOffset) relHeadYaw = -maxHeadOffset;

            const crouching = !isRiding && !!getSneakActive() && !getFlightMode();

            if (parts.head) {
                parts.head.position.set(0, (crouching ? 19.8 : 24) / 16, 0);
                parts.head.rotation.y = relHeadYaw;
                parts.head.rotation.x = -curPitch;
            }
            if (parts.body) {
                parts.body.position.set(0, (crouching ? 20.8 : 24) / 16, 0);
                parts.body.rotation.x = crouching ? 0.5 : 0;
            }
            if (parts.armR) parts.armR.position.set(-6 / 16, (crouching ? 18.8 : 22) / 16, 0);
            if (parts.armL) parts.armL.position.set(6 / 16, (crouching ? 18.8 : 22) / 16, 0);
            if (parts.legBR) parts.legBR.position.set(-2 / 16, (crouching ? 11.8 : 12) / 16, (crouching ? -4 : 0) / 16);
            if (parts.legBL) parts.legBL.position.set(2 / 16, (crouching ? 11.8 : 12) / 16, (crouching ? -4 : 0) / 16);

            const ls = prevLimbSwing + (limbSwing - prevLimbSwing) * t;
            const lsa = prevLimbSwingAmount + (limbSwingAmount - prevLimbSwingAmount) * t;
            const legAngle = isRiding ? 0 : (Math.cos(ls * 0.6662) * 1.4 * lsa);
            const age = Math.max(0, animAgeTicks - 1) + t;
            const breathX = Math.sin(age * 0.067) * 0.05;
            const breathZ = Math.cos(age * 0.09) * 0.05 + 0.05;

            if (isRiding) {
                if (parts.legBR) parts.legBR.rotation.set(-1.4137, -0.314, -0.0785);
                if (parts.legBL) parts.legBL.rotation.set(-1.4137, 0.314, 0.0785);
            } else {
                if (parts.legBR) parts.legBR.rotation.set(legAngle, 0, 0);
                if (parts.legBL) parts.legBL.rotation.set(-legAngle, 0, 0);
            }

            const crouchArmRotX = crouching ? 0.4 : 0;
            const ridingArmRotX = isRiding ? -(Math.PI / 5) : 0;
            let armRX = -legAngle * 0.5 + crouchArmRotX + ridingArmRotX + breathX;
            let armRY = 0;
            let armRZ = -breathZ;
            let armLX = legAngle * 0.5 + crouchArmRotX + ridingArmRotX - breathX;
            let armLY = 0;
            let armLZ = breathZ;

            const hand = getFirstPersonHand();
            const useState = (hand && typeof hand.getUseActionState === "function")
                ? hand.getUseActionState()
                : null;
            const isBowPose = !!(useState && useState.bowActive && heldItemCfg && heldItemCfg.isBow === true);
            const isEatPose = !!(useState && useState.eatActive && heldItemCfg && heldItemCfg.isFood === true);

            syncAvatarBowPullVisual(isBowPose, useState ? useState.bowStage : -1);

            if (isBowPose) {
                const headPitchRad = -curPitch;
                armRY = relHeadYaw + 0.1;
                armLY = relHeadYaw - 0.5;
                armRX = -Math.PI * 0.5 + headPitchRad + breathX;
                armLX = -1.5 + headPitchRad - breathX;
                armRZ = -breathZ;
                armLZ = breathZ;
            } else if (isEatPose) {
                const crunch = Math.sin(useState.eatElapsed * 20.0 * Math.PI * 0.5);
                armRX = -1.58 + (-curPitch) * 0.35 + crunch * 0.15;
                armRY = relHeadYaw * 0.55 + 0.52;
                armRZ = -0.14 + crunch * 0.05;
            } else {
                if (heldMode !== "none") {
                    armRX = armRX * 0.5 - (Math.PI / 10);
                }

                const swingProg = (hand && typeof hand.getSwingProgress === "function")
                    ? hand.getSwingProgress()
                    : 0;
                if (swingProg > 0) {
                    const s1 = 1.0 - swingProg;
                    const sEase = 1.0 - s1 * s1 * s1;
                    armRX -= Math.sin(sEase * Math.PI) * 1.2 + Math.sin(swingProg * Math.PI) * (0.7 - Math.abs(curPitch)) * 0.4;
                    armRY += Math.sin(Math.sqrt(swingProg) * Math.PI * 2.0) * 0.2;
                    armRZ += Math.sin(swingProg * Math.PI) * -0.4;
                }
            }

            if (parts.armR) {
                parts.armR.rotation.x = armRX;
                parts.armR.rotation.y = armRY;
                parts.armR.rotation.z = armRZ;
            }
            if (parts.armL) {
                parts.armL.rotation.x = armLX;
                parts.armL.rotation.y = armLY;
                parts.armL.rotation.z = armLZ;
            }
        }

        const lx = Math.floor(interpX);
        const ly = Math.max(0, Math.min(chunkHeight - 1, Math.floor(interpY + 1.0)));
        const lz = Math.floor(interpZ);
        const rawCell = getWorldLightCell(lx, ly, lz);
        const resolvedCell = (rawCell >= 0) ? rawCell : 0xF0;

        sampleWorldLightColor(lx, ly, lz, _avatarLightRgb, 0.85, 0.85);
        const lr = _avatarLightRgb.r;
        const lg = _avatarLightRgb.g;
        const lb = _avatarLightRgb.b;

        const hurting = !!isHurt();
        const mats = mesh.userData.partMaterials;
        if (mats) {
            for (let i = 0; i < mats.length; i++) {
                const bc = mats[i].userData.baseColor;
                if (hurting) {
                    mats[i].color.setRGB(
                        Math.min(1.0, bc.r * lr * 0.65 + 0.45),
                        bc.g * lg * 0.45,
                        bc.b * lb * 0.45
                    );
                } else {
                    mats[i].color.setRGB(bc.r * lr, bc.g * lg, bc.b * lb);
                }
            }
        }

        if (heldMode === "item2d" && held2DMat) {
            if (held2DIsLightSource) {
                held2DMat.color.setRGB(1.0, 1.0, 1.0);
            } else {
                held2DMat.color.setRGB(Math.min(1.0, lr / 0.85), Math.min(1.0, lg / 0.85), Math.min(1.0, lb / 0.85));
            }
        } else if (heldMode === "block3d" && heldBlockGeom && resolvedCell !== heldLastLightCell) {
            heldLastLightCell = resolvedCell;
            const sky = lightLevelFactors[(resolvedCell >> 4) & 15];
            const blk = lightLevelFactors[resolvedCell & 15];
            const colorAttr = heldBlockGeom.attributes.color;
            const arr = colorAttr.array;
            // R=天空光, G=ブロック光のみ更新し、Bチャンネルの面陰影(fw)を保持
            for (let i = 0, len = arr.length; i < len; i += 3) {
                arr[i] = sky;
                arr[i + 1] = blk;
            }
            colorAttr.needsUpdate = true;
        }
    }

    return { mesh, reset, stepTick, updateRender };
}