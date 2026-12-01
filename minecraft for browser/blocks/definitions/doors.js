"use strict";
import {
    getBlockStateProp, setBlockStateProp,
    getRawBlockId, getRawLocalState, packRawBlock
} from '../../blockstate.js';
import { getCustomCollision } from '../collision.js';
import { BLOCK_TYPES, defineBlocks, getBlockConfiguration, registerPlacementRule } from '../registry.js';

// blockstates 配下のサブフォルダ設定（フォルダ構成を変えたらここ1行だけで全ドア・トラップドアへ反映）
const DOOR_BLOCKSTATE_FOLDER = "doors";
const TRAPDOOR_BLOCKSTATE_FOLDER = "trapdoors";

// トラップドア専用の配置ルール（Java Edition TrapDoorBlock.getStateForPlacement 準拠）
// facing: 0=north, 1=east, 2=south, 3=west / half: 0=bottom, 1=top (bit2) / open: 0 (bit3)
registerPlacementRule("trapdoor", (cfg, camDir, rawNormal, intersectPoint) => {
    let facingIdx = 0;
    let halfBit = 0;

    if (Math.abs(rawNormal.y) > 0.5) {
        // 床/天井クリック: プレイヤー視線の反対方向が正面
        if (Math.abs(camDir.x) > Math.abs(camDir.z)) {
            facingIdx = camDir.x > 0 ? 3 : 1; // 東向き->west(3), 西向き->east(1)
        } else {
            facingIdx = camDir.z > 0 ? 0 : 2; // 南向き->north(0), 北向き->south(2)
        }
        halfBit = rawNormal.y < -0.5 ? 1 : 0; // 天井裏クリックなら上付き
    } else {
        // 壁面クリック: クリックした壁にヒンジを合わせる
        if (rawNormal.z < -0.5) facingIdx = 0;      // north
        else if (rawNormal.x > 0.5) facingIdx = 1;  // east
        else if (rawNormal.z > 0.5) facingIdx = 2;  // south
        else if (rawNormal.x < -0.5) facingIdx = 3; // west

        let fracY = intersectPoint.y - Math.floor(intersectPoint.y);
        if (fracY < 0) fracY += 1;
        halfBit = fracY > 0.5 ? 1 : 0;
    }

    return (facingIdx & 3) | ((halfBit & 1) << 2);
});

// トラップドア1行量産ヘルパー（Java Edition TrapDoorBlock 準拠：powered を BlockState 永続化）
function trapdoorBlock(name, fallbackTexture = "textures/blocks/planks_oak.png", { hardness = 3.0, canHandOpen = true, ...options } = {}) {
    return {
        name,
        blockstateFolder: TRAPDOOR_BLOCKSTATE_FOLDER,
        blockstateFile: name,
        fallbackTexture,
        redstoneRole: "trapdoor",
        redstoneConductive: false,
        redstoneConnectsWire: false,
        redstoneDevice: true,
        properties: {
            facing: ['north', 'east', 'south', 'west'],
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
        onRedstoneUpdate: ({ x, y, z, id, meta, power, setBlock }) => {
            const isPowered = power > 0;
            const wasPowered = getBlockStateProp(id, meta, "powered");
            if (isPowered === wasPowered) return;

            let nextMeta = setBlockStateProp(id, meta, "powered", isPowered);
            if (getBlockStateProp(id, nextMeta, "open") !== isPowered) {
                nextMeta = setBlockStateProp(id, nextMeta, "open", isPowered);
            }
            setBlock(x, y, z, packRawBlock(id, nextMeta));
        },
        ...options
    };
}

defineBlocks({
    OAK_TRAPDOOR: trapdoorBlock("oak_trapdoor", "textures/blocks/planks_oak.png")
});

// ======================================================
// ドア配置ルール＆両開きヒンジ自動判定 (Java Edition DoorBlock.java 準拠)
// facing: 0=north, 1=east, 2=south, 3=west / half: 0=lower, 1=upper
// hinge: 0=left, 1=right / open: false|true / powered: false|true
// ======================================================
const DOOR_FACINGS = ['north', 'east', 'south', 'west'];
const DOOR_LEFT_DX = [-1, 0, 1, 0]; // north->W, east->N, south->E, west->S
const DOOR_LEFT_DZ = [0, -1, 0, 1];
const DOOR_RIGHT_DX = [1, 0, -1, 0]; // north->E, east->S, south->W, west->N
const DOOR_RIGHT_DZ = [0, 1, 0, -1];

registerPlacementRule("door", (cfg, camDir, rawNormal, intersectPoint) => {
    let facingIdx = 0;
    if (Math.abs(camDir.x) > Math.abs(camDir.z)) {
        facingIdx = camDir.x > 0 ? 1 : 3; // east(1) or west(3)
    } else {
        facingIdx = camDir.z > 0 ? 2 : 0; // south(2) or north(0)
    }

    let fx = intersectPoint.x - Math.floor(intersectPoint.x);
    let fz = intersectPoint.z - Math.floor(intersectPoint.z);
    if (fx < 0) fx += 1;
    if (fz < 0) fz += 1;

    // 視線方向に対して右半分をクリックしていれば hinge=right、左半分なら hinge=left
    let isRightSide = false;
    if (facingIdx === 0) isRightSide = fx > 0.5;      // north: 東(+X)が右
    else if (facingIdx === 1) isRightSide = fz > 0.5; // east:  南(+Z)が右
    else if (facingIdx === 2) isRightSide = fx < 0.5; // south: 西(-X)が右
    else isRightSide = fz < 0.5;                      // west:  北(-Z)が右

    let meta = 0;
    meta = setBlockStateProp(cfg.id, meta, "facing", DOOR_FACINGS[facingIdx]);
    meta = setBlockStateProp(cfg.id, meta, "half", "lower");
    meta = setBlockStateProp(cfg.id, meta, "hinge", isRightSide ? "right" : "left");
    meta = setBlockStateProp(cfg.id, meta, "open", false);
    meta = setBlockStateProp(cfg.id, meta, "powered", false);
    return meta;
});

function isReplaceableForDoorUpper(blockId) {
    if (blockId === BLOCK_TYPES.SKY) return true;
    const cfg = getBlockConfiguration(blockId);
    return !!(cfg && (cfg.overwrite === true || cfg.geometryType === "water"));
}

// ドア1行量産ヘルパー（今後 iron_door 等は canHandOpen: false を渡すだけで追加可能）
function doorBlock(name, fallbackTexture, { hardness = 3.0, canHandOpen = true, itemIcon = null, ...options } = {}) {
    return {
        name,
        blockstateFolder: DOOR_BLOCKSTATE_FOLDER,
        blockstateFile: name,
        fallbackTexture,
        itemIcon,
        redstoneRole: "door",
        redstoneConductive: false,
        redstoneConnectsWire: false,
        redstoneDevice: true,
        properties: {
            facing: DOOR_FACINGS,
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

        // 設置時の両開き自動ヒンジ決定（Java Edition DoorBlock.getHinge 準拠）
        onPlace: ({ x, y, z, blockId, state, getBlockId, getRaw }) => {
            const facing = getBlockStateProp(blockId, state, "facing");
            const facingIdx = DOOR_FACINGS.indexOf(facing);
            if (facingIdx < 0) return state;

            const ldx = DOOR_LEFT_DX[facingIdx], ldz = DOOR_LEFT_DZ[facingIdx];
            const rdx = DOOR_RIGHT_DX[facingIdx], rdz = DOOR_RIGHT_DZ[facingIdx];

            const leftRaw = getRaw(x + ldx, y, z + ldz);
            const rightRaw = getRaw(x + rdx, y, z + rdz);
            const leftIsLowerDoor = (getRawBlockId(leftRaw) === blockId) &&
                (getBlockStateProp(blockId, getRawLocalState(leftRaw), "half") === "lower");
            const rightIsLowerDoor = (getRawBlockId(rightRaw) === blockId) &&
                (getBlockStateProp(blockId, getRawLocalState(rightRaw), "half") === "lower");

            let chosenHinge = getBlockStateProp(blockId, state, "hinge");

            if (leftIsLowerDoor && !rightIsLowerDoor) {
                chosenHinge = "right";
            } else if (rightIsLowerDoor && !leftIsLowerDoor) {
                chosenHinge = "left";
            } else {
                const isSolid = (wx, wy, wz) => {
                    const c = getBlockConfiguration(getBlockId(wx, wy, wz));
                    return !!(c && c.isOpaqueCube === true);
                };
                const score =
                    (isSolid(x + ldx, y, z + ldz) ? -1 : 0) +
                    (isSolid(x + ldx, y + 1, z + ldz) ? -1 : 0) +
                    (isSolid(x + rdx, y, z + rdz) ? 1 : 0) +
                    (isSolid(x + rdx, y + 1, z + rdz) ? 1 : 0);
                if (score < 0) chosenHinge = "left";
                else if (score > 0) chosenHinge = "right";
            }

            return setBlockStateProp(blockId, state, "hinge", chosenHinge);
        },

        // 下半分・上半分の存続チェック（設置前チェック＋破壊時の上下自動連鎖破壊を両立）
        canSurvive: (cfg, meta, wx, wy, wz, getBlockIdFn) => {
            const half = getBlockStateProp(cfg.id, meta, "half");

            if (half === "upper") {
                if (wy <= 0) return false;
                return getBlockIdFn(wx, wy - 1, wz) === cfg.id;
            }

            // lower: 足元が不透明固体かつ上マスが確保できること
            if (wy <= 0 || wy >= 255) return false;
            const belowCfg = getBlockConfiguration(getBlockIdFn(wx, wy - 1, wz));
            if (!belowCfg || belowCfg.isOpaqueCube !== true) return false;

            const aboveId = getBlockIdFn(wx, wy + 1, wz);
            const selfIsAlreadyDoor = (getBlockIdFn(wx, wy, wz) === cfg.id);
            if (selfIsAlreadyDoor) {
                return aboveId === cfg.id;
            }
            return aboveId === cfg.id || isReplaceableForDoorUpper(aboveId);
        },

        // 下半分を置いた直後に上半分を自動配置
        onAfterPlace: ({ x, y, z, blockId, state, setBlock }) => {
            if (getBlockStateProp(blockId, state, "half") !== "lower") return;
            if (y + 1 >= 256) return;
            const upperState = setBlockStateProp(blockId, state, "half", "upper");
            setBlock(x, y + 1, z, packRawBlock(blockId, upperState), {
                notifyNC: false,
                notifyRedstone: false
            });
        },

        // 上下どちらの右クリックでもペア同時に開閉
        onInteract: canHandOpen
            ? ({ x, y, z, blockId, state, getRaw, setBlock }) => {
                const nextOpen = !getBlockStateProp(blockId, state, "open");
                const nextSelfState = setBlockStateProp(blockId, state, "open", nextOpen);

                const half = getBlockStateProp(blockId, state, "half");
                const otherY = (half === "lower") ? (y + 1) : (y - 1);
                const otherRaw = getRaw(x, otherY, z);
                if (otherRaw > 0 && getRawBlockId(otherRaw) === blockId) {
                    const otherMeta = getRawLocalState(otherRaw);
                    const nextOtherMeta = setBlockStateProp(blockId, otherMeta, "open", nextOpen);
                    setBlock(x, otherY, z, packRawBlock(blockId, nextOtherMeta), {
                        notifyNC: false,
                        notifyRedstone: false
                    });
                }
                return nextSelfState;
            }
            : null,

        // レッドストーン連動（Java Edition DoorBlock.neighborChanged 準拠：上下どちらの信号でも動作）
        onRedstoneUpdate: ({ x, y, z, id, meta, getRaw, setBlock, engine }) => {
            const half = getBlockStateProp(id, meta, "half");
            const lowerY = (half === "lower") ? y : (y - 1);
            const upperY = lowerY + 1;

            const lowerRaw = getRaw(x, lowerY, z);
            const upperRaw = getRaw(x, upperY, z);
            if (getRawBlockId(lowerRaw) !== id || getRawBlockId(upperRaw) !== id) return;

            const lowerMeta = getRawLocalState(lowerRaw);
            const upperMeta = getRawLocalState(upperRaw);

            const isPowered =
                engine.getTotalPowerAt(x, lowerY, z) > 0 ||
                engine.getTotalPowerAt(x, upperY, z) > 0;

            const wasPowered = getBlockStateProp(id, lowerMeta, "powered");
            if (isPowered === wasPowered) return;

            let nextLower = setBlockStateProp(id, lowerMeta, "powered", isPowered);
            nextLower = setBlockStateProp(id, nextLower, "open", isPowered);

            let nextUpper = setBlockStateProp(id, upperMeta, "powered", isPowered);
            nextUpper = setBlockStateProp(id, nextUpper, "open", isPowered);

            setBlock(x, lowerY, z, packRawBlock(id, nextLower));
            setBlock(x, upperY, z, packRawBlock(id, nextUpper));
        },
        ...options
    };
}

defineBlocks({
    OAK_DOOR: doorBlock("oak_door", "textures/blocks/planks_oak.png", {
        itemIcon: "textures/items/door_wood.png"
    })
});

// ======================================================
// 赤色ベッド (Minecraft Beta 1.8 準拠: 2マス連結・高さ 9/16・夜間就寝＆リスポーン設定)
// ======================================================
const BED_DIRS = ['north', 'east', 'south', 'west'];
const BED_DIR_DX = [0, 1, 0, -1]; // north(-Z), east(+X), south(+Z), west(-X)
const BED_DIR_DZ = [-1, 0, 1, 0];

registerPlacementRule("bed", (cfg, camDir) => {
    let dirIdx = 0;
    if (Math.abs(camDir.x) > Math.abs(camDir.z)) {
        dirIdx = camDir.x > 0 ? 1 : 3; // east(1) or west(3)
    } else {
        dirIdx = camDir.z > 0 ? 2 : 0; // south(2) or north(0)
    }
    let meta = 0;
    meta = setBlockStateProp(cfg.id, meta, "bedDir", BED_DIRS[dirIdx]);
    meta = setBlockStateProp(cfg.id, meta, "part", "foot");
    return meta;
});

function isReplaceableForBedHead(blockId) {
    if (blockId === BLOCK_TYPES.SKY) return true;
    const cfg = getBlockConfiguration(blockId);
    return !!(cfg && (cfg.overwrite === true || cfg.geometryType === "water"));
}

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
            bedDir: BED_DIRS,
            part: ['foot', 'head']
        },
        previewState: 0,
        previewOptions: { scale: 1.65 },
        handScale: 0.56,
        dropScale: 0.36,
        previewState: 4, // part="head"(枕＋赤毛布＋木脚) をインベントリ＆ホットバーの3Dプレビューに使用
        placementRule: "bed",
        collision: true,
        customCollision: () => getCustomCollision("bed"),
        transparent: true,
        lightOpacity: 0,
        cullAdjacentFaces: false,
        screenFill: false,
        hardness: 0.2,
        selectionSize: { x: 1, y: 9 / 16, z: 1 },
        selectionOffset: { x: 0.5, y: 9 / 32, z: 0.5 },

        // 設置前チェック（頭側1マス確保）＆ 破壊時の足/頭ペア自動連鎖破壊
        canSurvive: (cfg, meta, wx, wy, wz, getBlockIdFn, getRawFn) => {
            const dirName = getBlockStateProp(cfg.id, meta, "bedDir");
            const dirIdx = BED_DIRS.indexOf(dirName);
            if (dirIdx < 0 || wy < 0 || wy >= 256) return false;
            const dx = BED_DIR_DX[dirIdx];
            const dz = BED_DIR_DZ[dirIdx];
            const part = getBlockStateProp(cfg.id, meta, "part");

            const matchesPartner = (px, py, pz, expectedPart) => {
                if (typeof getRawFn === "function") {
                    const pRaw = getRawFn(px, py, pz);
                    if (pRaw <= 0 || getRawBlockId(pRaw) !== cfg.id) return false;
                    const pMeta = getRawLocalState(pRaw);
                    return (
                        getBlockStateProp(cfg.id, pMeta, "part") === expectedPart &&
                        getBlockStateProp(cfg.id, pMeta, "bedDir") === dirName
                    );
                }
                return getBlockIdFn(px, py, pz) === cfg.id;
            };

            if (part === "head") {
                return matchesPartner(wx - dx, wy, wz - dz, "foot");
            }

            // foot: 既に設置済みなら相棒の head が残っているか判定、新規設置前なら頭側が空か判定
            const alreadyPlaced = (getBlockIdFn(wx, wy, wz) === cfg.id);
            if (alreadyPlaced) {
                return matchesPartner(wx + dx, wy, wz + dz, "head");
            }
            return isReplaceableForBedHead(getBlockIdFn(wx + dx, wy, wz + dz));
        },

        // 足側を置いた直後に頭側パーツを自動配置
        onAfterPlace: ({ x, y, z, blockId, state, setBlock }) => {
            if (getBlockStateProp(blockId, state, "part") !== "foot") return;
            const dirName = getBlockStateProp(blockId, state, "bedDir");
            const dirIdx = BED_DIRS.indexOf(dirName);
            if (dirIdx < 0) return;
            const hx = x + BED_DIR_DX[dirIdx];
            const hz = z + BED_DIR_DZ[dirIdx];
            const headState = setBlockStateProp(blockId, state, "part", "head");
            setBlock(hx, y, hz, packRawBlock(blockId, headState), {
                notifyNC: false,
                notifyRedstone: false
            });
        },

        // 右クリックで夜間就寝＆リスポーン地点設定
        onInteract: ({ x, y, z, blockId, state, trySleepAtBed }) => {
            if (typeof trySleepAtBed !== "function") return null;
            const dirName = getBlockStateProp(blockId, state, "bedDir");
            const dirIdx = BED_DIRS.indexOf(dirName);
            const part = getBlockStateProp(blockId, state, "part");
            let headX = x, headZ = z, footX = x, footZ = z;
            if (dirIdx >= 0) {
                if (part === "foot") {
                    headX = x + BED_DIR_DX[dirIdx];
                    headZ = z + BED_DIR_DZ[dirIdx];
                } else {
                    footX = x - BED_DIR_DX[dirIdx];
                    footZ = z - BED_DIR_DZ[dirIdx];
                }
            }
            trySleepAtBed({ headX, headY: y, headZ, footX, footY: y, footZ });
            return "consumed";
        }
    }
});