"use strict";
import { BLOCK_TYPES, getLogRotationMatrixReadOnly } from './blocks.js';
import { packRawBlock, setBlockStateProp, hasBlockStateProp } from './blockstate.js';
import {
    JavaRandom,
    createJavaChunkRandom,
    sampleJavaPlantNoise,
    createFeaturesEngine
} from './world/features_core.js';

const _axisLogRawCache = new Map();
const _doublePlantRawCache = new Map();

function getAxisLogRaw(logBlockId, axis) {
    if (!logBlockId || axis === "y") return logBlockId;
    const cacheKey = (logBlockId << 2) | (axis === "x" ? 1 : 2);
    const cached = _axisLogRawCache.get(cacheKey);
    if (cached !== undefined) return cached;

    let result = logBlockId;
    if (hasBlockStateProp(logBlockId, "axis")) {
        const meta = setBlockStateProp(logBlockId, 0, "axis", axis);
        if (meta !== 0) {
            result = packRawBlock(logBlockId, meta);
        }
    }
    if (result === logBlockId) {
        for (let m = 1; m <= 15; m++) {
            const mat = getLogRotationMatrixReadOnly(m);
            if (!mat || !mat.elements) continue;
            const e = mat.elements;
            if (axis === "x" && Math.abs(e[4]) > 0.5) {
                result = packRawBlock(logBlockId, m);
                break;
            }
            if (axis === "z" && Math.abs(e[6]) > 0.5) {
                result = packRawBlock(logBlockId, m);
                break;
            }
        }
    }

    _axisLogRawCache.set(cacheKey, result);
    return result;
}

function getDoublePlantRaw(blockId) {
    let cached = _doublePlantRawCache.get(blockId);
    if (cached === undefined) {
        cached = {
            lower: packRawBlock(blockId, setBlockStateProp(blockId, 0, "half", "lower")),
            upper: packRawBlock(blockId, setBlockStateProp(blockId, 0, "half", "upper"))
        };
        _doublePlantRawCache.set(blockId, cached);
    }
    return cached;
}

const { Features, pickJavaFlower } = createFeaturesEngine({
    blockTypes: BLOCK_TYPES,
    getAxisLogRaw,
    getDoublePlantRaw,
    getVineRaw: (faceMask) => BLOCK_TYPES.VINE ? packRawBlock(BLOCK_TYPES.VINE, faceMask) : 0
});

export {
    JavaRandom,
    createJavaChunkRandom,
    sampleJavaPlantNoise,
    pickJavaFlower,
    Features
};