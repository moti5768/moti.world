import { BIOME_TYPES } from './biomes/biomes.js';

/**
 * Minecraft Beta 1.8 BiomeDecorator 準拠のバイオーム別生成ルール
 * ※各バイオームの rules 内 chance 合計は必ず 1.0 以下
 */
export const FeatureRules = {
    // 海洋 (Ocean): 植生なし
    [BIOME_TYPES.OCEAN]: {
        attempts: 0,
        rules: []
    },

    // 川 (River): 植生なし
    [BIOME_TYPES.RIVER]: {
        attempts: 0,
        rules: []
    },

    // 平原 (Plains): 草・2マス草・チューリップ/フランスギク/ヒナソウ等の多品種花畑＋水辺サトウキビ
    [BIOME_TYPES.PLAINS]: {
        attempts: 22,
        rules: [
            { feature: 'GRASS_PATCH', chance: 0.42, isStructure: false },
            { feature: 'DOUBLE_GRASS_PATCH', chance: 0.16, isStructure: false },
            { feature: 'PLAINS_FLOWER_PATCH', chance: 0.24, isStructure: false },
            { feature: 'SUGAR_CANE_PATCH', chance: 0.10, isStructure: false }
        ]
    },

    // 森林 (Forest): オーク＋白樺の混交林 ＋ 下草・2マス草・バラの低木/ボタン/ライラック＋キノコ
    [BIOME_TYPES.FOREST]: {
        attempts: 40,
        rules: [
            { feature: 'OAK_TREE', chance: 0.34, isStructure: true },
            { feature: 'BIRCH_TREE', chance: 0.10, isStructure: true },
            { feature: 'GRASS_PATCH', chance: 0.16, isStructure: false },
            { feature: 'DOUBLE_GRASS_PATCH', chance: 0.06, isStructure: false },
            { feature: 'FLOWER_PATCH', chance: 0.05, isStructure: false },
            { feature: 'ROSE_PATCH', chance: 0.04, isStructure: false },
            { feature: 'DOUBLE_FLOWER_PATCH', chance: 0.06, isStructure: false },
            { feature: 'MUSHROOM_BROWN_PATCH', chance: 0.03, isStructure: false },
            { feature: 'MUSHROOM_RED_PATCH', chance: 0.02, isStructure: false },
            { feature: 'SUGAR_CANE_PATCH', chance: 0.06, isStructure: false }
        ]
    },

    // タイガ (Taiga): 高密度の針葉樹林 ＋ シダ・大きなシダ・下草
    [BIOME_TYPES.TAIGA]: {
        attempts: 34,
        rules: [
            { feature: 'TAIGA_TREE', chance: 0.44, isStructure: true },
            { feature: 'FERN_PATCH', chance: 0.14, isStructure: false },
            { feature: 'LARGE_FERN_PATCH', chance: 0.08, isStructure: false },
            { feature: 'GRASS_PATCH', chance: 0.08, isStructure: false },
            { feature: 'FLOWER_PATCH', chance: 0.03, isStructure: false },
            { feature: 'MUSHROOM_BROWN_PATCH', chance: 0.03, isStructure: false }
        ]
    },

    // 湿地 (Swampland): ツタ付き沼地の木 ＋ 巨大キノコ ＋ ヒスイラン ＋ 下草 ＋ サトウキビ
    [BIOME_TYPES.SWAMPLAND]: {
        attempts: 26,
        rules: [
            { feature: 'SWAMP_TREE', chance: 0.14, isStructure: true },
            { feature: 'HUGE_BROWN_MUSHROOM', chance: 0.06, isStructure: true },
            { feature: 'HUGE_RED_MUSHROOM', chance: 0.05, isStructure: true },
            { feature: 'MUSHROOM_BROWN_PATCH', chance: 0.16, isStructure: false },
            { feature: 'MUSHROOM_RED_PATCH', chance: 0.10, isStructure: false },
            { feature: 'SWAMP_ORCHID_PATCH', chance: 0.10, isStructure: false },
            { feature: 'GRASS_PATCH', chance: 0.14, isStructure: false },
            { feature: 'DEADBUSH', chance: 0.05, isStructure: false },
            { feature: 'SUGAR_CANE_PATCH', chance: 0.14, isStructure: false }
        ]
    },

    // 山岳丘陵 (Extreme Hills): 疎らなオークと点在する草・花（Beta 1.8: trees=0〜1, grass=1）
    [BIOME_TYPES.EXTREME_HILLS]: {
        attempts: 14,
        rules: [
            { feature: 'OAK_TREE', chance: 0.05, isStructure: true },
            { feature: 'GRASS_PATCH', chance: 0.28, isStructure: false },
            { feature: 'FLOWER_PATCH', chance: 0.06, isStructure: false },
            { feature: 'ROSE_PATCH', chance: 0.03, isStructure: false }
        ]
    },

    // 砂漠 (Desert): サボテン ＋ 枯れ木 ＋ 水辺サトウキビ（Beta 1.8 の地表実密度準拠）
    [BIOME_TYPES.DESERT]: {
        attempts: 16,
        rules: [
            { feature: 'CACTUS_PATCH', chance: 0.07, isStructure: true },
            { feature: 'DEADBUSH_PATCH', chance: 0.14, isStructure: false },
            { feature: 'SUGAR_CANE_PATCH', chance: 0.12, isStructure: false }
        ]
    },

    // 花の森 (Flower Forest): オーク＆シラカバの疎林 ＋ 高密度グラデーション花畑＆2マス花
    [BIOME_TYPES.FLOWER_FOREST]: {
        attempts: 48,
        rules: [
            { feature: 'FLOWER_FOREST_PATCH', chance: 0.42, isStructure: false },
            { feature: 'DOUBLE_FLOWER_PATCH', chance: 0.18, isStructure: false },
            { feature: 'OAK_TREE', chance: 0.14, isStructure: true },
            { feature: 'BIRCH_TREE', chance: 0.08, isStructure: true },
            { feature: 'GRASS_PATCH', chance: 0.08, isStructure: false },
            { feature: 'DOUBLE_GRASS_PATCH', chance: 0.03, isStructure: false },
            { feature: 'SUGAR_CANE_PATCH', chance: 0.03, isStructure: false }
        ]
    },

    // フォールバック
    Default: {
        attempts: 12,
        rules: [
            { feature: 'GRASS_PATCH', chance: 0.25, isStructure: false },
            { feature: 'FLOWER_PATCH', chance: 0.05, isStructure: false }
        ]
    }
};