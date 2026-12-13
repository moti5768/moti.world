"use strict";
import {
    getBlockStateProp,
    setBlockStateProp,
    getRawBlockId,
    getRawLocalState,
    packRawBlock
} from '../../blockstate.js';
import { getCustomCollision } from '../collision.js';
import {
    BLOCK_TYPES,
    SUPPORT_TYPES,
    canSupportTop,
    defineBlocks,
    getBlockConfiguration,
    registerPlacementRule
} from '../registry.js';
import {
    WORLD_HEIGHT,
    FACING_4,
    DIR4_DX,
    DIR4_DZ,
    getHorizontalFacingIdx,
    isUpperHalfClick,
    isReplaceableBlock,
    matchesPartnerState,
    syncRedstoneOpenable,
    placeVerticalPairUpper,
    destroyVerticalPair
} from './shared.js';

// トラップドア配置ルール（Java Edition TrapDoorBlock#getStateForPlacement 準拠）
registerPlacementRule("trapdoor", (cfg, camDir, rawNormal, intersectPoint) => {
    let facingIdx = 0;
    if (Math.abs(rawNormal.y) > 0.5) {
        facingIdx = (getHorizontalFacingIdx(camDir) + 2) & 3; // プレイヤー視線の反対側が正面
    } else if (rawNormal.z < -0.5) facingIdx = 0;
    else if (rawNormal.x > 0.5) facingIdx = 1;
    else if (rawNormal.z > 0.5) facingIdx = 2;
    else if (rawNormal.x < -0.5) facingIdx = 3;

    const meta = setBlockStateProp(cfg.id, 0, "facing", FACING_4[facingIdx]);
    return setBlockStateProp(cfg.id, meta, "half", isUpperHalfClick(rawNormal, intersectPoint) ? "top" : "bottom");
});

export function trapdoorBlock(name, fallbackTexture = "textures/blocks/planks_oak.png", { hardness = 3.0, canHandOpen = true, ...options } = {}) {
    return {
        name,
        blockstateFolder: "trapdoors",
        blockstateFile: name,
        fallbackTexture,
        redstoneRole: "trapdoor",
        redstoneConductive: false,
        redstoneConnectsWire: false,
        redstoneDevice: true,
        properties: {
            facing: FACING_4,
            half: ['bottom', 'top'],
            open: false,
            powered: false
        },
        interactCycle: canHandOpen ? "open" : null,
        placementRule: "trapdoor",
        collision: true,
        transparent: true,
        alphaCutout: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        hardness,
        onRedstoneUpdate: syncRedstoneOpenable,
        ...options
    };
}

defineBlocks({
    OAK_TRAPDOOR: trapdoorBlock("oak_trapdoor", "textures/blocks/planks_oak.png")
});

// ドア配置ルール（Java Edition DoorBlock 準拠）
registerPlacementRule("door", (cfg, camDir, rawNormal, intersectPoint) => {
    const facingIdx = getHorizontalFacingIdx(camDir);
    let fx = intersectPoint.x - Math.floor(intersectPoint.x);
    let fz = intersectPoint.z - Math.floor(intersectPoint.z);
    if (fx < 0) fx += 1;
    if (fz < 0) fz += 1;

    const isRightSide = (facingIdx === 0) ? fx > 0.5
        : (facingIdx === 1) ? fz > 0.5
            : (facingIdx === 2) ? fx < 0.5
                : fz < 0.5;

    let meta = setBlockStateProp(cfg.id, 0, "facing", FACING_4[facingIdx]);
    meta = setBlockStateProp(cfg.id, meta, "half", "lower");
    return setBlockStateProp(cfg.id, meta, "hinge", isRightSide ? "right" : "left");
});

export function doorBlock(name, fallbackTexture, { hardness = 3.0, canHandOpen = true, itemIcon = null, ...options } = {}) {
    return {
        name,
        blockstateFolder: "doors",
        blockstateFile: name,
        fallbackTexture,
        itemIcon,
        redstoneRole: "door",
        redstoneConductive: false,
        redstoneConnectsWire: false,
        redstoneDevice: true,
        properties: {
            facing: FACING_4,
            half: ['lower', 'upper'],
            hinge: ['left', 'right'],
            open: false,
            powered: false
        },
        placementRule: "door",
        collision: true,
        transparent: true,
        alphaCutout: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        hardness,

        onPlace: ({ x, y, z, blockId, state, getBlockId, getRaw }) => {
            const facingIdx = FACING_4.indexOf(getBlockStateProp(blockId, state, "facing"));
            if (facingIdx < 0) return state;

            const leftIdx = (facingIdx + 3) & 3;
            const rightIdx = (facingIdx + 1) & 3;
            const ldx = DIR4_DX[leftIdx], ldz = DIR4_DZ[leftIdx];
            const rdx = DIR4_DX[rightIdx], rdz = DIR4_DZ[rightIdx];

            const leftIsDoor = matchesPartnerState(x + ldx, y, z + ldz, blockId, "half", "lower", getBlockId, getRaw);
            const rightIsDoor = matchesPartnerState(x + rdx, y, z + rdz, blockId, "half", "lower", getBlockId, getRaw);

            let hinge = getBlockStateProp(blockId, state, "hinge");
            if (leftIsDoor && !rightIsDoor) {
                hinge = "right";
            } else if (rightIsDoor && !leftIsDoor) {
                hinge = "left";
            } else {
                const isSolid = (wx, wy, wz) => !!getBlockConfiguration(getBlockId(wx, wy, wz))?.isOpaqueCube;
                const score =
                    (isSolid(x + ldx, y, z + ldz) ? -1 : 0) +
                    (isSolid(x + ldx, y + 1, z + ldz) ? -1 : 0) +
                    (isSolid(x + rdx, y, z + rdz) ? 1 : 0) +
                    (isSolid(x + rdx, y + 1, z + rdz) ? 1 : 0);
                if (score < 0) hinge = "left";
                else if (score > 0) hinge = "right";
            }
            return setBlockStateProp(blockId, state, "hinge", hinge);
        },

        canSurvive: (cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) => {
            if (getBlockStateProp(cfg.id, meta, "half") === "upper") {
                return wy > 0 && matchesPartnerState(wx, wy - 1, wz, cfg.id, "half", "lower", getBlockIdFn, getRawFn);
            }
            if (wy <= 0 || wy >= WORLD_HEIGHT - 1) return false;
            // Java Edition DoorBlock#canSurvive 準拠: 統一支持 API (RIGID 上面) を参照
            if (!canSupportTop(wx, wy - 1, wz, SUPPORT_TYPES.RIGID, getBlockIdFn, getRawFn)) return false;

            if (getBlockIdFn(wx, wy, wz) === cfg.id) {
                return matchesPartnerState(wx, wy + 1, wz, cfg.id, "half", "upper", getBlockIdFn, getRawFn);
            }
            const aboveId = getBlockIdFn(wx, wy + 1, wz);
            return aboveId === cfg.id || isReplaceableBlock(aboveId);
        },

        onAfterPlace: placeVerticalPairUpper,
        onDestroy: destroyVerticalPair,

        onInteract: canHandOpen
            ? ({ x, y, z, blockId, state, getRaw, setBlock }) => {
                const nextOpen = !getBlockStateProp(blockId, state, "open");
                const otherY = (getBlockStateProp(blockId, state, "half") === "lower") ? (y + 1) : (y - 1);
                const otherRaw = getRaw(x, otherY, z);
                if (otherRaw > 0 && getRawBlockId(otherRaw) === blockId) {
                    const nextOther = setBlockStateProp(blockId, getRawLocalState(otherRaw), "open", nextOpen);
                    setBlock(x, otherY, z, packRawBlock(blockId, nextOther), { notifyNC: false, notifyRedstone: false });
                }
                return setBlockStateProp(blockId, state, "open", nextOpen);
            }
            : null,

        onRedstoneUpdate: ({ x, y, z, id, meta, getRaw, setBlock, engine }) => {
            const lowerY = (getBlockStateProp(id, meta, "half") === "lower") ? y : (y - 1);
            const upperY = lowerY + 1;
            const lowerRaw = getRaw(x, lowerY, z);
            const upperRaw = getRaw(x, upperY, z);
            if (getRawBlockId(lowerRaw) !== id || getRawBlockId(upperRaw) !== id) return;

            const lowerMeta = getRawLocalState(lowerRaw);
            const isPowered = engine.getTotalPowerAt(x, lowerY, z) > 0 || engine.getTotalPowerAt(x, upperY, z) > 0;
            if (isPowered === getBlockStateProp(id, lowerMeta, "powered")) return;

            const syncHalf = (m) => setBlockStateProp(id, setBlockStateProp(id, m, "powered", isPowered), "open", isPowered);
            setBlock(x, lowerY, z, packRawBlock(id, syncHalf(lowerMeta)));
            setBlock(x, upperY, z, packRawBlock(id, syncHalf(getRawLocalState(upperRaw))));
        },
        ...options
    };
}

defineBlocks({
    OAK_DOOR: doorBlock("oak_door", "textures/blocks/planks_oak.png", {
        itemIcon: "textures/items/door_wood.png"
    })
});

// 赤色ベッド（Beta 1.8 準拠: 2マス連結・夜間就寝＆リスポーン設定）
registerPlacementRule("bed", (cfg, camDir) => {
    const meta = setBlockStateProp(cfg.id, 0, "bedDir", FACING_4[getHorizontalFacingIdx(camDir)]);
    return setBlockStateProp(cfg.id, meta, "part", "foot");
});

defineBlocks({
    RED_BED: {
        name: "red_bed",
        creativeTab: "functional",
        maxStackSize: 1,
        geometryType: "bed",
        previewGeometryType: "bed_item",
        shapeMode: "raw",
        textures: { all: "textures/entity/bed/red.png" },
        properties: {
            bedDir: FACING_4,
            part: ['foot', 'head']
        },
        previewState: { bedDir: 'north', part: 'head' },
        previewOptions: { scale: 1.65 },
        handScale: 0.56,
        dropScale: 0.36,
        placementRule: "bed",
        collision: true,
        customCollision: () => getCustomCollision("bed"),
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        hardness: 0.2,
        pistonPushReaction: "block",
        selectionSize: { x: 1, y: 9 / 16, z: 1 },
        selectionOffset: { x: 0.5, y: 9 / 32, z: 0.5 },

        canSurvive: (cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) => {
            const dirName = getBlockStateProp(cfg.id, meta, "bedDir");
            const dirIdx = FACING_4.indexOf(dirName);
            if (dirIdx < 0 || wy < 0 || wy >= WORLD_HEIGHT) return false;
            const dx = DIR4_DX[dirIdx], dz = DIR4_DZ[dirIdx];

            const hasValidPartner = (px, pz, expectedPart) => {
                if (typeof getRawFn === "function") {
                    const raw = getRawFn(px, wy, pz);
                    if (raw <= 0 || getRawBlockId(raw) !== cfg.id) return false;
                    const pm = getRawLocalState(raw);
                    return getBlockStateProp(cfg.id, pm, "part") === expectedPart &&
                        getBlockStateProp(cfg.id, pm, "bedDir") === dirName;
                }
                return getBlockIdFn(px, wy, pz) === cfg.id;
            };

            if (getBlockStateProp(cfg.id, meta, "part") === "head") {
                return hasValidPartner(wx - dx, wz - dz, "foot");
            }
            if (getBlockIdFn(wx, wy, wz) === cfg.id) {
                return hasValidPartner(wx + dx, wz + dz, "head");
            }
            return isReplaceableBlock(getBlockIdFn(wx + dx, wy, wz + dz));
        },

        onAfterPlace: ({ x, y, z, blockId, state, setBlock }) => {
            if (getBlockStateProp(blockId, state, "part") !== "foot") return;
            const dirIdx = FACING_4.indexOf(getBlockStateProp(blockId, state, "bedDir"));
            if (dirIdx < 0) return;
            setBlock(x + DIR4_DX[dirIdx], y, z + DIR4_DZ[dirIdx], packRawBlock(blockId, setBlockStateProp(blockId, state, "part", "head")), {
                notifyNC: false,
                notifyRedstone: false
            });
        },

        onDestroy: ({ x, y, z, blockId, state, getRaw, setBlock }) => {
            const dirName = getBlockStateProp(blockId, state, "bedDir");
            const dirIdx = FACING_4.indexOf(dirName);
            if (dirIdx < 0) return;
            const isFoot = getBlockStateProp(blockId, state, "part") === "foot";
            const px = isFoot ? (x + DIR4_DX[dirIdx]) : (x - DIR4_DX[dirIdx]);
            const pz = isFoot ? (z + DIR4_DZ[dirIdx]) : (z - DIR4_DZ[dirIdx]);
            const otherRaw = getRaw(px, y, pz);
            if (otherRaw > 0 && getRawBlockId(otherRaw) === blockId) {
                const pm = getRawLocalState(otherRaw);
                const expectedPart = isFoot ? "head" : "foot";
                if (
                    getBlockStateProp(blockId, pm, "part") === expectedPart &&
                    getBlockStateProp(blockId, pm, "bedDir") === dirName
                ) {
                    setBlock(px, y, pz, BLOCK_TYPES.SKY);
                }
            }
        },

        onInteract: ({ x, y, z, blockId, state, trySleepAtBed }) => {
            if (typeof trySleepAtBed !== "function") return null;
            const dirIdx = FACING_4.indexOf(getBlockStateProp(blockId, state, "bedDir"));
            const isFoot = getBlockStateProp(blockId, state, "part") === "foot";
            const dx = dirIdx >= 0 ? DIR4_DX[dirIdx] : 0;
            const dz = dirIdx >= 0 ? DIR4_DZ[dirIdx] : 0;
            trySleepAtBed({
                headX: isFoot ? x + dx : x, headY: y, headZ: isFoot ? z + dz : z,
                footX: isFoot ? x : x - dx, footY: y, footZ: isFoot ? z : z - dz
            });
            return "consumed";
        }
    }
});