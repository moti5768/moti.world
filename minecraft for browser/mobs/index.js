"use strict";
import { PIG_DEF } from './pig.js';
import { SHEEP_DEF, SHEEP_COLORS, rollNaturalSheepColor } from './sheep.js';
import { COW_DEF } from './cow.js';
import { CHICKEN_DEF } from './chicken.js';
import { ZOMBIE_DEF } from './zombie.js';
import { CREEPER_DEF } from './creeper.js';
import { SKELETON_DEF } from './skeleton.js';
import { SPIDER_DEF } from './spider.js';

export const MOB_TYPES = Object.freeze({
    PIG: PIG_DEF.id,
    SHEEP: SHEEP_DEF.id,
    COW: COW_DEF.id,
    CHICKEN: CHICKEN_DEF.id,
    ZOMBIE: ZOMBIE_DEF.id,
    CREEPER: CREEPER_DEF.id,
    SKELETON: SKELETON_DEF.id,
    SPIDER: SPIDER_DEF.id
});

export { SHEEP_COLORS, rollNaturalSheepColor };

// 新しいモブを追加するときは mobs/<name>.js を作ってここへ 1 行追加するだけ
export const ALL_MOB_DEFINITIONS = Object.freeze([
    PIG_DEF,
    SHEEP_DEF,
    COW_DEF,
    CHICKEN_DEF,
    ZOMBIE_DEF,
    CREEPER_DEF,
    SKELETON_DEF,
    SPIDER_DEF
]);