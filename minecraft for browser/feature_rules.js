import { BETA18_IDS as BIOME_TYPES } from './biomes/beta18_genlayer.js';

/**
 * Minecraft Java Edition (1.7.10〜1.12.2) BiomeDecorator.java 準拠のバイオーム別生成数テーブル
 * 実行順: 2マス植物 → 木 → 巨大キノコ → 花 → 草・シダ → 枯れ木 → キノコ → サトウキビ → サボテン → 積雪・凍結
 */
const JAVA_DECORATOR_BASE = {
    doubleGrassPerChunk: 0,
    largeFernPerChunk: 0,
    doubleFlowerMin: 0,
    doubleFlowerRange: 0,
    doubleFlowerPool: null,
    treesPerChunk: 0,
    extraTreeChance: 0.1,
    treePicker: 'oak',
    bigMushroomsPerChunk: 0,
    flowersPerChunk: 2,
    flowerMode: 'default',
    grassPerChunk: 1,
    fernChance: 0.0,
    deadBushPerChunk: 0,
    mushroomsPerChunk: 0,
    reedsPerChunk: 10,
    cactiPerChunk: 0,
    sandDisksPerChunk: 3,
    clayDisksPerChunk: 1,
    gravelDisksPerChunk: 1
};

function decoratorRule(overrides) {
    return Object.freeze({ ...JAVA_DECORATOR_BASE, ...overrides });
}

export const FeatureRules = {
    // 海洋 (Ocean): 小島があれば Java 既定の草・花・サトウキビ・低確率オークが生成
    [BIOME_TYPES.OCEAN]: decoratorRule({
        treesPerChunk: 0,
        extraTreeChance: 0.1,
        treePicker: 'oak',
        flowersPerChunk: 2,
        grassPerChunk: 1,
        reedsPerChunk: 10
    }),

    // 川 (River): Java BiomeRiver 準拠（河岸の陸地にのみ稀に木・草・花・サトウキビ）
    [BIOME_TYPES.RIVER]: decoratorRule({
        treesPerChunk: 0,
        extraTreeChance: 0.1,
        treePicker: 'oak',
        flowersPerChunk: 2,
        grassPerChunk: 1,
        reedsPerChunk: 10
    }),

    // 平原 (Plains): Java BiomePlains 準拠（ノイズ<-0.8でチューリップ帯、>= -0.8で2マス草7回＋通常花）
    [BIOME_TYPES.PLAINS]: decoratorRule({
        doubleGrassPerChunk: 7,
        treesPerChunk: 0,
        extraTreeChance: 0.05,
        treePicker: 'oak',
        flowersPerChunk: 4,
        flowerMode: 'plains',
        grassPerChunk: 10,
        reedsPerChunk: 10
    }),

    // 森林 (Forest): Java BiomeForest 準拠（木10本: オーク80%/白樺20%、2マス花 nextInt(5)-3）
    [BIOME_TYPES.FOREST]: decoratorRule({
        doubleFlowerMin: -3,
        doubleFlowerRange: 5,
        doubleFlowerPool: ['ROSE_BUSH', 'PEONY'],
        treesPerChunk: 10,
        extraTreeChance: 0.1,
        treePicker: 'forest',
        flowersPerChunk: 2,
        flowerMode: 'default',
        grassPerChunk: 2,
        reedsPerChunk: 10
    }),

    // タイガ (Taiga): Java BiomeTaiga 準拠（針葉樹10本、大きなシダ7回、下草の80%がシダ）
    [BIOME_TYPES.TAIGA]: decoratorRule({
        largeFernPerChunk: 7,
        treesPerChunk: 10,
        extraTreeChance: 0.1,
        treePicker: 'taiga',
        flowersPerChunk: 2,
        flowerMode: 'default',
        grassPerChunk: 1,
        fernChance: 0.8,
        reedsPerChunk: 10
    }),

    // 湿地 (Swampland): 沼地の木2、巨大キノコ1、ヒスイラン1、草5、枯れ木1、キノコ8、サトウキビ10、砂/砂利ディスク0、粘土1
    [BIOME_TYPES.SWAMPLAND]: decoratorRule({
        treesPerChunk: 2,
        extraTreeChance: 0.1,
        treePicker: 'swamp',
        bigMushroomsPerChunk: 1,
        flowersPerChunk: 1,
        flowerMode: 'swamp',
        grassPerChunk: 5,
        deadBushPerChunk: 1,
        mushroomsPerChunk: 8,
        reedsPerChunk: 10,
        sandDisksPerChunk: 0,
        gravelDisksPerChunk: 0,
        clayDisksPerChunk: 1
    }),

    // 山岳丘陵 (Extreme Hills): Java BiomeHills 準拠（疎らな木: 針葉樹2/3・オーク1/3）
    [BIOME_TYPES.EXTREME_HILLS]: decoratorRule({
        treesPerChunk: 0,
        extraTreeChance: 0.1,
        treePicker: 'hills',
        flowersPerChunk: 2,
        flowerMode: 'default',
        grassPerChunk: 1,
        reedsPerChunk: 10
    }),

    // 砂漠 (Desert): Java 1.10 BiomeDesert 準拠（木なし、枯れ木2、サトウキビ50、サボテン10）
    [BIOME_TYPES.DESERT]: decoratorRule({
        treesPerChunk: -999,
        extraTreeChance: 0.0,
        flowersPerChunk: 0,
        grassPerChunk: 0,
        deadBushPerChunk: 2,
        reedsPerChunk: 50,
        cactiPerChunk: 10
    }),

    // 花の森 (Flower Forest): Java BiomeForest(FLOWER) 準拠（木6本、花100回、2マス花 nextInt(5)-1）
    [BIOME_TYPES.FLOWER_FOREST]: decoratorRule({
        doubleFlowerMin: -1,
        doubleFlowerRange: 5,
        doubleFlowerPool: ['ROSE_BUSH', 'PEONY'],
        treesPerChunk: 6,
        extraTreeChance: 0.1,
        treePicker: 'forest',
        flowersPerChunk: 100,
        flowerMode: 'flower_forest',
        grassPerChunk: 1,
        reedsPerChunk: 10
    }),

    // フォールバック
    Default: decoratorRule({})
};