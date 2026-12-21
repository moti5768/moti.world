"use strict";

/* ======================================================
   【サウンド定義カタログ】(core/sounds.js)
   - Minecraft Java Edition 1.11 実 sounds/ フォルダ構成 (18フォルダ) 完全準拠
   - 外部 .ogg 実ファイル専用（シンセ／自作音源なし）
   ====================================================== */

export const SOUND_BASE_PATH = "sounds";
export const SOUND_EXTENSION = ".ogg";

export const SOUND_CATEGORIES = Object.freeze({
    MASTER: "master",
    RECORDS: "records",
    WEATHER: "weather",
    BLOCK: "block",
    HOSTILE: "hostile",
    NEUTRAL: "neutral",
    PLAYER: "player",
    AMBIENT: "ambient",
    UI: "ui"
});

const seq = (prefix, count) => {
    const out = [];
    for (let i = 1; i <= count; i++) out.push(`${prefix}${i}`);
    return out;
};

const ev = (category, sounds, extra = null) => ({
    category,
    sounds,
    volume: 1.0,
    pitch: 1.0,
    pitchJitter: 0.08,
    maxDistance: 16,
    stream: false,
    ...extra
});

/**
 * Minecraft Java Edition 1.11 SoundEvents -> sounds/<path>.ogg マッピング
 * ※ すべて sounds/ 直下の実フォルダ構成 (ambient, block, damage, dig, enchant,
 *    entity, fire, fireworks, item, liquid, minecart, mob, note, portal,
 *    random, records, step, tile) に一致
 */
export const SOUND_EVENTS = Object.freeze({
    // --- ブロック材質：破壊・設置 (dig/) ---
    "block.stone.break": ev(SOUND_CATEGORIES.BLOCK, seq("dig/stone", 4)),
    "block.stone.place": ev(SOUND_CATEGORIES.BLOCK, seq("dig/stone", 4)),
    "block.wood.break": ev(SOUND_CATEGORIES.BLOCK, seq("dig/wood", 4)),
    "block.wood.place": ev(SOUND_CATEGORIES.BLOCK, seq("dig/wood", 4)),
    "block.grass.break": ev(SOUND_CATEGORIES.BLOCK, seq("dig/grass", 4)),
    "block.grass.place": ev(SOUND_CATEGORIES.BLOCK, seq("dig/grass", 4)),
    "block.gravel.break": ev(SOUND_CATEGORIES.BLOCK, seq("dig/gravel", 4)),
    "block.gravel.place": ev(SOUND_CATEGORIES.BLOCK, seq("dig/gravel", 4)),
    "block.sand.break": ev(SOUND_CATEGORIES.BLOCK, seq("dig/sand", 4)),
    "block.sand.place": ev(SOUND_CATEGORIES.BLOCK, seq("dig/sand", 4)),
    "block.snow.break": ev(SOUND_CATEGORIES.BLOCK, seq("dig/snow", 4)),
    "block.snow.place": ev(SOUND_CATEGORIES.BLOCK, seq("dig/snow", 4)),
    "block.cloth.break": ev(SOUND_CATEGORIES.BLOCK, seq("dig/cloth", 4)),
    "block.cloth.place": ev(SOUND_CATEGORIES.BLOCK, seq("dig/cloth", 4)),
    "block.metal.break": ev(SOUND_CATEGORIES.BLOCK, seq("dig/stone", 4), { pitch: 1.2 }),
    "block.metal.place": ev(SOUND_CATEGORIES.BLOCK, seq("dig/stone", 4), { pitch: 1.2 }),
    "block.glass.break": ev(SOUND_CATEGORIES.BLOCK, seq("random/glass", 3)),
    "block.glass.place": ev(SOUND_CATEGORIES.BLOCK, seq("dig/stone", 4)),
    "block.anvil.break": ev(SOUND_CATEGORIES.BLOCK, seq("dig/stone", 4), { pitch: 0.85 }),
    "block.anvil.place": ev(SOUND_CATEGORIES.BLOCK, ["random/anvil_land"], { volume: 0.3, pitch: 1.0 }),
    "block.slime.break": ev(SOUND_CATEGORIES.BLOCK, seq("mob/slime/big", 4)),
    "block.slime.place": ev(SOUND_CATEGORIES.BLOCK, seq("mob/slime/big", 4)),
    "block.ladder.break": ev(SOUND_CATEGORIES.BLOCK, seq("dig/wood", 4)),
    "block.ladder.place": ev(SOUND_CATEGORIES.BLOCK, seq("dig/wood", 4)),

    // --- ブロック材質：足音・採掘ヒット (step/) ---
    "block.stone.step": ev(SOUND_CATEGORIES.BLOCK, seq("step/stone", 6), { volume: 0.15 }),
    "block.stone.hit": ev(SOUND_CATEGORIES.BLOCK, seq("step/stone", 6), { volume: 0.25, pitch: 0.5 }),
    "block.wood.step": ev(SOUND_CATEGORIES.BLOCK, seq("step/wood", 6), { volume: 0.15 }),
    "block.wood.hit": ev(SOUND_CATEGORIES.BLOCK, seq("step/wood", 6), { volume: 0.25, pitch: 0.5 }),
    "block.grass.step": ev(SOUND_CATEGORIES.BLOCK, seq("step/grass", 6), { volume: 0.15 }),
    "block.grass.hit": ev(SOUND_CATEGORIES.BLOCK, seq("step/grass", 6), { volume: 0.25, pitch: 0.5 }),
    "block.gravel.step": ev(SOUND_CATEGORIES.BLOCK, seq("step/gravel", 4), { volume: 0.15 }),
    "block.gravel.hit": ev(SOUND_CATEGORIES.BLOCK, seq("step/gravel", 4), { volume: 0.25, pitch: 0.5 }),
    "block.sand.step": ev(SOUND_CATEGORIES.BLOCK, seq("step/sand", 5), { volume: 0.15 }),
    "block.sand.hit": ev(SOUND_CATEGORIES.BLOCK, seq("step/sand", 5), { volume: 0.25, pitch: 0.5 }),
    "block.snow.step": ev(SOUND_CATEGORIES.BLOCK, seq("step/snow", 4), { volume: 0.15 }),
    "block.snow.hit": ev(SOUND_CATEGORIES.BLOCK, seq("step/snow", 4), { volume: 0.25, pitch: 0.5 }),
    "block.cloth.step": ev(SOUND_CATEGORIES.BLOCK, seq("step/cloth", 4), { volume: 0.15 }),
    "block.cloth.hit": ev(SOUND_CATEGORIES.BLOCK, seq("step/cloth", 4), { volume: 0.25, pitch: 0.5 }),
    "block.metal.step": ev(SOUND_CATEGORIES.BLOCK, seq("step/stone", 6), { volume: 0.15, pitch: 1.5 }),
    "block.metal.hit": ev(SOUND_CATEGORIES.BLOCK, seq("step/stone", 6), { volume: 0.25, pitch: 0.75 }),
    "block.glass.step": ev(SOUND_CATEGORIES.BLOCK, seq("step/stone", 6), { volume: 0.15 }),
    "block.glass.hit": ev(SOUND_CATEGORIES.BLOCK, seq("step/stone", 6), { volume: 0.25, pitch: 0.5 }),
    "block.ladder.step": ev(SOUND_CATEGORIES.BLOCK, seq("step/ladder", 5), { volume: 0.15 }),
    "block.ladder.hit": ev(SOUND_CATEGORIES.BLOCK, seq("step/wood", 6), { volume: 0.25, pitch: 0.5 }),
    "block.slime.step": ev(SOUND_CATEGORIES.BLOCK, seq("mob/slime/small", 5), { volume: 0.35 }),
    "block.slime.hit": ev(SOUND_CATEGORIES.BLOCK, seq("mob/slime/small", 5), { volume: 0.35 }),

    // --- ブロック操作・レッドストーン・ギミック (Java 1.11: random/, tile/, block/) ---
    "block.chest.open": ev(SOUND_CATEGORIES.BLOCK, ["random/chestopen"], { volume: 0.5 }),
    "block.chest.close": ev(SOUND_CATEGORIES.BLOCK, ["random/chestclosed"], { volume: 0.5 }),
    "block.wooden_door.open": ev(SOUND_CATEGORIES.BLOCK, ["random/door_open"]),
    "block.wooden_door.close": ev(SOUND_CATEGORIES.BLOCK, ["random/door_close"]),
    "block.iron_door.open": ev(SOUND_CATEGORIES.BLOCK, ["random/door_open"], { pitch: 1.1 }),
    "block.iron_door.close": ev(SOUND_CATEGORIES.BLOCK, ["random/door_close"], { pitch: 1.1 }),
    "block.wooden_trapdoor.open": ev(SOUND_CATEGORIES.BLOCK, ["random/door_open"], { pitch: 0.95 }),
    "block.wooden_trapdoor.close": ev(SOUND_CATEGORIES.BLOCK, ["random/door_close"], { pitch: 0.95 }),
    "block.iron_trapdoor.open": ev(SOUND_CATEGORIES.BLOCK, ["random/door_open"], { pitch: 1.15 }),
    "block.iron_trapdoor.close": ev(SOUND_CATEGORIES.BLOCK, ["random/door_close"], { pitch: 1.15 }),
    "block.fence_gate.open": ev(SOUND_CATEGORIES.BLOCK, ["random/door_open"], { pitch: 0.9 }),
    "block.fence_gate.close": ev(SOUND_CATEGORIES.BLOCK, ["random/door_close"], { pitch: 0.9 }),
    "block.piston.extend": ev(SOUND_CATEGORIES.BLOCK, ["tile/piston/out"], { volume: 0.5, pitchJitter: 0.12 }),
    "block.piston.contract": ev(SOUND_CATEGORIES.BLOCK, ["tile/piston/in"], { volume: 0.5, pitchJitter: 0.12 }),
    "block.lever.click": ev(SOUND_CATEGORIES.BLOCK, ["random/click"], { volume: 0.3, pitch: 0.6, pitchJitter: 0.0 }),
    "block.stone_button.click_on": ev(SOUND_CATEGORIES.BLOCK, ["random/click"], { volume: 0.3, pitch: 0.6, pitchJitter: 0.0 }),
    "block.stone_button.click_off": ev(SOUND_CATEGORIES.BLOCK, ["random/click"], { volume: 0.3, pitch: 0.5, pitchJitter: 0.0 }),
    "block.wood_button.click_on": ev(SOUND_CATEGORIES.BLOCK, ["random/wood_click"], { volume: 0.3, pitch: 0.6, pitchJitter: 0.0 }),
    "block.wood_button.click_off": ev(SOUND_CATEGORIES.BLOCK, ["random/wood_click"], { volume: 0.3, pitch: 0.5, pitchJitter: 0.0 }),
    "block.stone_pressureplate.click_on": ev(SOUND_CATEGORIES.BLOCK, ["random/click"], { volume: 0.3, pitch: 0.6, pitchJitter: 0.0 }),
    "block.stone_pressureplate.click_off": ev(SOUND_CATEGORIES.BLOCK, ["random/click"], { volume: 0.3, pitch: 0.5, pitchJitter: 0.0 }),
    "block.wood_pressureplate.click_on": ev(SOUND_CATEGORIES.BLOCK, ["random/wood_click"], { volume: 0.3, pitch: 0.8, pitchJitter: 0.0 }),
    "block.wood_pressureplate.click_off": ev(SOUND_CATEGORIES.BLOCK, ["random/wood_click"], { volume: 0.3, pitch: 0.7, pitchJitter: 0.0 }),
    "block.comparator.click": ev(SOUND_CATEGORIES.BLOCK, ["random/click"], { volume: 0.3, pitch: 0.55, pitchJitter: 0.0 }),
    "block.dispenser.dispense": ev(SOUND_CATEGORIES.BLOCK, ["random/click"], { volume: 0.6, pitch: 1.0, pitchJitter: 0.0 }),
    "block.dispenser.fail": ev(SOUND_CATEGORIES.BLOCK, ["random/click"], { volume: 0.6, pitch: 1.2, pitchJitter: 0.0 }),
    "block.tripwire.attach": ev(SOUND_CATEGORIES.BLOCK, ["random/click"], { volume: 0.4, pitch: 0.9, pitchJitter: 0.0 }),
    "block.tripwire.click_on": ev(SOUND_CATEGORIES.BLOCK, ["random/click"], { volume: 0.4, pitch: 0.6, pitchJitter: 0.0 }),
    "block.tripwire.click_off": ev(SOUND_CATEGORIES.BLOCK, ["random/click"], { volume: 0.4, pitch: 0.5, pitchJitter: 0.0 }),
    "block.redstone_torch.burnout": ev(SOUND_CATEGORIES.BLOCK, ["random/fizz"], { volume: 0.5, pitch: 2.0, pitchJitter: 0.15 }),
    "block.fire.extinguish": ev(SOUND_CATEGORIES.BLOCK, ["random/fizz"], { volume: 0.5, pitch: 2.0, pitchJitter: 0.15 }),
    "block.fire.ambient": ev(SOUND_CATEGORIES.AMBIENT, ["fire/fire"], { volume: 0.6, maxDistance: 14 }),
    "block.lava.extinguish": ev(SOUND_CATEGORIES.BLOCK, ["random/fizz"], { volume: 0.5, pitch: 2.0, pitchJitter: 0.15 }),
    "block.lava.pop": ev(SOUND_CATEGORIES.AMBIENT, ["liquid/lavapop"], { volume: 0.25, maxDistance: 14 }),
    "block.lava.ambient": ev(SOUND_CATEGORIES.AMBIENT, ["liquid/lava"], { volume: 0.25, maxDistance: 14 }),
    "block.water.ambient": ev(SOUND_CATEGORIES.AMBIENT, ["liquid/water"], { volume: 0.25, maxDistance: 12 }),
    "block.portal.ambient": ev(SOUND_CATEGORIES.AMBIENT, ["portal/portal"], { volume: 0.45, maxDistance: 16 }),
    "block.portal.trigger": ev(SOUND_CATEGORIES.AMBIENT, ["portal/trigger"], { volume: 0.6 }),
    "block.portal.travel": ev(SOUND_CATEGORIES.AMBIENT, ["portal/travel"], { volume: 0.55 }),
    "block.end_portal.spawn": ev(SOUND_CATEGORIES.BLOCK, ["block/end_portal/endportal"], { volume: 0.85, maxDistance: 64 }),
    "block.end_portal_frame.fill": ev(SOUND_CATEGORIES.BLOCK, seq("block/end_portal/eyeplace", 3), { volume: 0.9 }),
    "block.anvil.use": ev(SOUND_CATEGORIES.BLOCK, ["random/anvil_use"], { volume: 0.8 }),
    "block.anvil.land": ev(SOUND_CATEGORIES.BLOCK, ["random/anvil_land"], { volume: 0.7 }),
    "block.anvil.destroy": ev(SOUND_CATEGORIES.BLOCK, ["random/anvil_break"], { volume: 0.8 }),

    // --- 音符ブロック (note/) ---
    "block.note.harp": ev(SOUND_CATEGORIES.RECORDS, ["note/harp"], { volume: 1.0, pitchJitter: 0.0, maxDistance: 48 }),
    "block.note.basedrum": ev(SOUND_CATEGORIES.RECORDS, ["note/bd"], { volume: 1.0, pitchJitter: 0.0, maxDistance: 48 }),
    "block.note.snare": ev(SOUND_CATEGORIES.RECORDS, ["note/snare"], { volume: 1.0, pitchJitter: 0.0, maxDistance: 48 }),
    "block.note.hat": ev(SOUND_CATEGORIES.RECORDS, ["note/hat"], { volume: 1.0, pitchJitter: 0.0, maxDistance: 48 }),
    "block.note.bass": ev(SOUND_CATEGORIES.RECORDS, ["note/bassattack"], { volume: 1.0, pitchJitter: 0.0, maxDistance: 48 }),
    "block.note.pling": ev(SOUND_CATEGORIES.RECORDS, ["note/pling"], { volume: 1.0, pitchJitter: 0.0, maxDistance: 48 }),

    // --- プレイヤー・戦闘・行動 (damage/, entity/, liquid/, random/) ---
    "entity.player.hurt": ev(SOUND_CATEGORIES.PLAYER, seq("damage/hit", 3)),
    "entity.player.small_fall": ev(SOUND_CATEGORIES.PLAYER, ["damage/fallsmall"], { volume: 0.8 }),
    "entity.player.big_fall": ev(SOUND_CATEGORIES.PLAYER, ["damage/fallbig"], { volume: 0.9 }),
    "entity.player.attack.strong": ev(SOUND_CATEGORIES.PLAYER, seq("entity/player/attack/strong", 6), { volume: 0.7 }),
    "entity.player.attack.weak": ev(SOUND_CATEGORIES.PLAYER, seq("entity/player/attack/weak", 4), { volume: 0.6 }),
    "entity.player.attack.crit": ev(SOUND_CATEGORIES.PLAYER, seq("entity/player/attack/crit", 3), { volume: 0.8 }),
    "entity.player.attack.knockback": ev(SOUND_CATEGORIES.PLAYER, seq("entity/player/attack/knockback", 4), { volume: 0.75 }),
    "entity.player.attack.sweep": ev(SOUND_CATEGORIES.PLAYER, seq("entity/player/attack/sweep", 7), { volume: 0.7 }),
    "entity.player.splash": ev(SOUND_CATEGORIES.PLAYER, ["liquid/splash", "liquid/splash2"], { volume: 0.55 }),
    "entity.player.swim": ev(SOUND_CATEGORIES.PLAYER, seq("liquid/swim", 4), { volume: 0.35 }),
    "entity.generic.eat": ev(SOUND_CATEGORIES.PLAYER, seq("random/eat", 3), { volume: 0.55 }),
    "entity.generic.drink": ev(SOUND_CATEGORIES.PLAYER, ["random/drink"], { volume: 0.55 }),
    "entity.player.burp": ev(SOUND_CATEGORIES.PLAYER, ["random/burp"], { volume: 0.5 }),
    "entity.item.pickup": ev(SOUND_CATEGORIES.PLAYER, ["random/pop"], { volume: 0.25, pitch: 1.5, pitchJitter: 0.45 }),
    "entity.experience_orb.pickup": ev(SOUND_CATEGORIES.PLAYER, ["random/orb"], { volume: 0.2, pitch: 0.9, pitchJitter: 0.35 }),
    "entity.player.levelup": ev(SOUND_CATEGORIES.PLAYER, ["random/levelup"], { volume: 0.75, pitchJitter: 0.0 }),
    "entity.item.break": ev(SOUND_CATEGORIES.PLAYER, ["random/break"], { volume: 0.8 }),
    "enchant.thorns.hit": ev(SOUND_CATEGORIES.PLAYER, seq("enchant/thorns/hit", 4), { volume: 0.7 }),

    // --- 弓・矢・釣り・投擲・乗り物・爆発 ---
    "entity.arrow.shoot": ev(SOUND_CATEGORIES.PLAYER, ["random/bow"], { volume: 0.8 }),
    "entity.arrow.hit": ev(SOUND_CATEGORIES.PLAYER, seq("random/bowhit", 4), { volume: 0.8 }),
    "entity.arrow.hit_player": ev(SOUND_CATEGORIES.PLAYER, ["random/successful_hit"], { volume: 0.5 }),
    "entity.bobber.throw": ev(SOUND_CATEGORIES.PLAYER, ["random/bow"], { volume: 0.5, pitch: 0.4 }),
    "entity.bobber.splash": ev(SOUND_CATEGORIES.PLAYER, ["random/splash"], { volume: 0.6 }),
    "entity.snowball.throw": ev(SOUND_CATEGORIES.PLAYER, ["random/bow"], { volume: 0.5, pitch: 0.4 }),
    "entity.egg.throw": ev(SOUND_CATEGORIES.PLAYER, ["random/bow"], { volume: 0.5, pitch: 0.4 }),
    "entity.enderpearl.throw": ev(SOUND_CATEGORIES.PLAYER, ["random/bow"], { volume: 0.5, pitch: 0.4 }),
    "entity.endermen.teleport": ev(SOUND_CATEGORIES.PLAYER, ["mob/endermen/portal", "mob/endermen/portal2"], { volume: 0.85 }),
    "entity.boat.paddle_water": ev(SOUND_CATEGORIES.PLAYER, seq("entity/boat/paddle_water", 8), { volume: 0.65 }),
    "entity.boat.paddle_land": ev(SOUND_CATEGORIES.PLAYER, seq("entity/boat/paddle_land", 5), { volume: 0.65 }),
    "entity.minecart.riding": ev(SOUND_CATEGORIES.PLAYER, ["minecart/base"], { volume: 0.35, pitchJitter: 0.04 }),
    "entity.minecart.inside": ev(SOUND_CATEGORIES.PLAYER, ["minecart/inside"], { volume: 0.35, pitchJitter: 0.04 }),
    "entity.generic.explode": ev(SOUND_CATEGORIES.BLOCK, seq("random/explode", 4), {
        volume: 1.0,
        pitch: 0.7,
        pitchJitter: 0.14,
        maxDistance: 64
    }),
    "entity.tnt.primed": ev(SOUND_CATEGORIES.BLOCK, ["random/fuse"], { volume: 0.8, maxDistance: 24 }),

    // --- アイテム操作 (item/, fire/, mob/) ---
    "item.flintandsteel.use": ev(SOUND_CATEGORIES.BLOCK, ["fire/ignite"], { volume: 0.9 }),
    "item.bucket.fill": ev(SOUND_CATEGORIES.BLOCK, seq("item/bucket/fill", 3), { volume: 0.8 }),
    "item.bucket.empty": ev(SOUND_CATEGORIES.BLOCK, seq("item/bucket/empty", 3), { volume: 0.8 }),
    "item.bucket.fill_lava": ev(SOUND_CATEGORIES.BLOCK, seq("item/bucket/fill_lava", 3), { volume: 0.8 }),
    "item.bucket.empty_lava": ev(SOUND_CATEGORIES.BLOCK, seq("item/bucket/empty_lava", 3), { volume: 0.8 }),
    "item.armor.equip_generic": ev(SOUND_CATEGORIES.PLAYER, seq("item/armor/equip_generic", 6), { volume: 0.8 }),
    "item.armor.equip_leather": ev(SOUND_CATEGORIES.PLAYER, seq("item/armor/equip_leather", 6), { volume: 0.8 }),
    "item.armor.equip_iron": ev(SOUND_CATEGORIES.PLAYER, seq("item/armor/equip_iron", 6), { volume: 0.8 }),
    "item.armor.equip_gold": ev(SOUND_CATEGORIES.PLAYER, seq("item/armor/equip_gold", 6), { volume: 0.8 }),
    "item.armor.equip_diamond": ev(SOUND_CATEGORIES.PLAYER, seq("item/armor/equip_diamond", 6), { volume: 0.8 }),
    "entity.sheep.shear": ev(SOUND_CATEGORIES.NEUTRAL, ["mob/sheep/shear"], { volume: 0.9 }),

    // --- 友好モブ (mob/) ---
    "entity.pig.ambient": ev(SOUND_CATEGORIES.NEUTRAL, seq("mob/pig/say", 3), { volume: 0.7 }),
    "entity.pig.hurt": ev(SOUND_CATEGORIES.NEUTRAL, seq("mob/pig/say", 3), { volume: 0.8, pitch: 1.15 }),
    "entity.pig.death": ev(SOUND_CATEGORIES.NEUTRAL, ["mob/pig/death"], { volume: 0.85 }),
    "entity.pig.step": ev(SOUND_CATEGORIES.NEUTRAL, seq("mob/pig/step", 5), { volume: 0.15 }),

    "entity.sheep.ambient": ev(SOUND_CATEGORIES.NEUTRAL, seq("mob/sheep/say", 3), { volume: 0.7 }),
    "entity.sheep.hurt": ev(SOUND_CATEGORIES.NEUTRAL, seq("mob/sheep/say", 3), { volume: 0.8, pitch: 1.15 }),
    "entity.sheep.death": ev(SOUND_CATEGORIES.NEUTRAL, seq("mob/sheep/say", 3), { volume: 0.85, pitch: 0.85 }),
    "entity.sheep.step": ev(SOUND_CATEGORIES.NEUTRAL, seq("mob/sheep/step", 5), { volume: 0.15 }),

    "entity.cow.ambient": ev(SOUND_CATEGORIES.NEUTRAL, seq("mob/cow/say", 4), { volume: 0.7 }),
    "entity.cow.hurt": ev(SOUND_CATEGORIES.NEUTRAL, seq("mob/cow/hurt", 3), { volume: 0.85 }),
    "entity.cow.death": ev(SOUND_CATEGORIES.NEUTRAL, seq("mob/cow/hurt", 3), { volume: 0.85, pitch: 0.85 }),
    "entity.cow.step": ev(SOUND_CATEGORIES.NEUTRAL, seq("mob/cow/step", 4), { volume: 0.15 }),

    "entity.chicken.ambient": ev(SOUND_CATEGORIES.NEUTRAL, seq("mob/chicken/say", 3), { volume: 0.65 }),
    "entity.chicken.hurt": ev(SOUND_CATEGORIES.NEUTRAL, seq("mob/chicken/hurt", 2), { volume: 0.8 }),
    "entity.chicken.death": ev(SOUND_CATEGORIES.NEUTRAL, seq("mob/chicken/hurt", 2), { volume: 0.8, pitch: 0.85 }),
    "entity.chicken.step": ev(SOUND_CATEGORIES.NEUTRAL, seq("mob/chicken/step", 2), { volume: 0.15 }),
    "entity.chicken.egg": ev(SOUND_CATEGORIES.NEUTRAL, ["mob/chicken/plop"], { volume: 0.7 }),

    // --- 敵対モブ (mob/) ---
    "entity.zombie.ambient": ev(SOUND_CATEGORIES.HOSTILE, seq("mob/zombie/say", 3), { volume: 0.75 }),
    "entity.zombie.hurt": ev(SOUND_CATEGORIES.HOSTILE, seq("mob/zombie/hurt", 2), { volume: 0.85 }),
    "entity.zombie.death": ev(SOUND_CATEGORIES.HOSTILE, ["mob/zombie/death"], { volume: 0.9 }),
    "entity.zombie.step": ev(SOUND_CATEGORIES.HOSTILE, seq("mob/zombie/step", 5), { volume: 0.15 }),

    "entity.skeleton.ambient": ev(SOUND_CATEGORIES.HOSTILE, seq("mob/skeleton/say", 3), { volume: 0.75 }),
    "entity.skeleton.hurt": ev(SOUND_CATEGORIES.HOSTILE, seq("mob/skeleton/hurt", 4), { volume: 0.85 }),
    "entity.skeleton.death": ev(SOUND_CATEGORIES.HOSTILE, ["mob/skeleton/death"], { volume: 0.9 }),
    "entity.skeleton.step": ev(SOUND_CATEGORIES.HOSTILE, seq("mob/skeleton/step", 4), { volume: 0.15 }),

    "entity.creeper.primed": ev(SOUND_CATEGORIES.HOSTILE, ["random/fuse"], { volume: 1.0, pitch: 0.5, pitchJitter: 0.0, maxDistance: 24 }),
    "entity.creeper.hurt": ev(SOUND_CATEGORIES.HOSTILE, seq("mob/creeper/say", 4), { volume: 0.85 }),
    "entity.creeper.death": ev(SOUND_CATEGORIES.HOSTILE, ["mob/creeper/death"], { volume: 0.9 }),

    "entity.spider.ambient": ev(SOUND_CATEGORIES.HOSTILE, seq("mob/spider/say", 4), { volume: 0.7 }),
    "entity.spider.hurt": ev(SOUND_CATEGORIES.HOSTILE, seq("mob/spider/say", 4), { volume: 0.8, pitch: 1.15 }),
    "entity.spider.death": ev(SOUND_CATEGORIES.HOSTILE, ["mob/spider/death"], { volume: 0.9 }),
    "entity.spider.step": ev(SOUND_CATEGORIES.HOSTILE, seq("mob/spider/step", 4), { volume: 0.15 }),

    // --- 天候・洞窟環境音 (ambient/) ---
    "weather.rain": ev(SOUND_CATEGORIES.WEATHER, seq("ambient/weather/rain", 4), { volume: 0.22, maxDistance: 32 }),
    "entity.lightning.thunder": ev(SOUND_CATEGORIES.WEATHER, seq("ambient/weather/thunder", 3), {
        volume: 1.0,
        pitch: 0.85,
        maxDistance: 128
    }),
    "entity.lightning.impact": ev(SOUND_CATEGORIES.WEATHER, seq("random/explode", 4), {
        volume: 0.85,
        pitch: 0.7,
        maxDistance: 64
    }),
    "ambient.cave": ev(SOUND_CATEGORIES.AMBIENT, seq("ambient/cave/cave", 18), { volume: 0.65, pitchJitter: 0.0 }),

    // --- UI ---
    "ui.button.click": ev(SOUND_CATEGORIES.UI, ["random/click"], { volume: 0.35, pitch: 1.0, pitchJitter: 0.0 }),

    // --- ジュークボックス用レコード (records/ ストリーミング再生) ---
    "record.13": ev(SOUND_CATEGORIES.RECORDS, ["records/13"], { volume: 0.7, pitchJitter: 0.0, stream: true }),
    "record.cat": ev(SOUND_CATEGORIES.RECORDS, ["records/cat"], { volume: 0.7, pitchJitter: 0.0, stream: true }),
    "record.blocks": ev(SOUND_CATEGORIES.RECORDS, ["records/blocks"], { volume: 0.7, pitchJitter: 0.0, stream: true }),
    "record.chirp": ev(SOUND_CATEGORIES.RECORDS, ["records/chirp"], { volume: 0.7, pitchJitter: 0.0, stream: true }),
    "record.far": ev(SOUND_CATEGORIES.RECORDS, ["records/far"], { volume: 0.7, pitchJitter: 0.0, stream: true }),
    "record.mall": ev(SOUND_CATEGORIES.RECORDS, ["records/mall"], { volume: 0.7, pitchJitter: 0.0, stream: true }),
    "record.mellohi": ev(SOUND_CATEGORIES.RECORDS, ["records/mellohi"], { volume: 0.7, pitchJitter: 0.0, stream: true }),
    "record.stal": ev(SOUND_CATEGORIES.RECORDS, ["records/stal"], { volume: 0.7, pitchJitter: 0.0, stream: true }),
    "record.strad": ev(SOUND_CATEGORIES.RECORDS, ["records/strad"], { volume: 0.7, pitchJitter: 0.0, stream: true }),
    "record.ward": ev(SOUND_CATEGORIES.RECORDS, ["records/ward"], { volume: 0.7, pitchJitter: 0.0, stream: true }),
    "record.11": ev(SOUND_CATEGORIES.RECORDS, ["records/11"], { volume: 0.7, pitchJitter: 0.0, stream: true }),
    "record.wait": ev(SOUND_CATEGORIES.RECORDS, ["records/wait"], { volume: 0.7, pitchJitter: 0.0, stream: true })
});

/**
 * Java Edition SoundType.java 完全準拠のブロック材質別サウンドグループ
 */
export const BLOCK_SOUND_TYPES = Object.freeze({
    STONE: {
        break: "block.stone.break",
        place: "block.stone.place",
        step: "block.stone.step",
        hit: "block.stone.hit",
        volume: 1.0,
        pitch: 1.0
    },
    WOOD: {
        break: "block.wood.break",
        place: "block.wood.place",
        step: "block.wood.step",
        hit: "block.wood.hit",
        volume: 1.0,
        pitch: 1.0
    },
    GROUND: {
        break: "block.gravel.break",
        place: "block.gravel.place",
        step: "block.gravel.step",
        hit: "block.gravel.hit",
        volume: 1.0,
        pitch: 1.0
    },
    PLANT: {
        break: "block.grass.break",
        place: "block.grass.place",
        step: "block.grass.step",
        hit: "block.grass.hit",
        volume: 1.0,
        pitch: 1.0
    },
    METAL: {
        break: "block.metal.break",
        place: "block.metal.place",
        step: "block.metal.step",
        hit: "block.metal.hit",
        volume: 1.0,
        pitch: 1.0
    },
    GLASS: {
        break: "block.glass.break",
        place: "block.glass.place",
        step: "block.glass.step",
        hit: "block.glass.hit",
        volume: 1.0,
        pitch: 1.0
    },
    CLOTH: {
        break: "block.cloth.break",
        place: "block.cloth.place",
        step: "block.cloth.step",
        hit: "block.cloth.hit",
        volume: 1.0,
        pitch: 1.0
    },
    SAND: {
        break: "block.sand.break",
        place: "block.sand.place",
        step: "block.sand.step",
        hit: "block.sand.hit",
        volume: 1.0,
        pitch: 1.0
    },
    SNOW: {
        break: "block.snow.break",
        place: "block.snow.place",
        step: "block.snow.step",
        hit: "block.snow.hit",
        volume: 1.0,
        pitch: 1.0
    },
    LADDER: {
        break: "block.ladder.break",
        place: "block.ladder.place",
        step: "block.ladder.step",
        hit: "block.ladder.hit",
        volume: 1.0,
        pitch: 1.0
    },
    ANVIL: {
        break: "block.anvil.break",
        place: "block.anvil.place",
        step: "block.metal.step",
        hit: "block.metal.hit",
        volume: 1.0,
        pitch: 1.0
    },
    SLIME: {
        break: "block.slime.break",
        place: "block.slime.place",
        step: "block.slime.step",
        hit: "block.slime.hit",
        volume: 1.0,
        pitch: 1.0
    }
});

/**
 * ブロック定義オブジェクトから対応する BLOCK_SOUND_TYPES エントリを解決する
 * ※ ブロック定義側に soundType: "METAL" 等を明記した場合はそちらを最優先
 */
export function resolveBlockSoundType(cfg) {
    if (!cfg || typeof cfg !== "object") return BLOCK_SOUND_TYPES.STONE;
    if (typeof cfg.soundType === "string" && BLOCK_SOUND_TYPES[cfg.soundType]) {
        return BLOCK_SOUND_TYPES[cfg.soundType];
    }

    const n = String(cfg.name || "").toLowerCase();
    const g = cfg.geometryType || "";

    if (cfg.isSlimeBlock === true || n === "slime_block") return BLOCK_SOUND_TYPES.SLIME;
    if (cfg.isAnvil === true || n === "anvil") return BLOCK_SOUND_TYPES.ANVIL;
    if (cfg.isLadder === true || n === "ladder") return BLOCK_SOUND_TYPES.LADDER;
    if (g === "bed" || n.includes("wool") || n.includes("carpet")) return BLOCK_SOUND_TYPES.CLOTH;
    if (n.includes("glass") || n === "ice" || n === "packed_ice" || n === "glowstone" || n === "sea_lantern" || n === "nether_portal") {
        return BLOCK_SOUND_TYPES.GLASS;
    }
    if (n === "snow" || n === "snow_layer") return BLOCK_SOUND_TYPES.SNOW;
    if (n === "sand" || n === "red_sand" || n === "soul_sand") return BLOCK_SOUND_TYPES.SAND;
    if (n === "dirt" || n === "coarse_dirt" || n === "podzol" || n === "farmland" || n === "gravel" || n === "clay") {
        return BLOCK_SOUND_TYPES.GROUND;
    }
    if (
        n === "grass_block" || n === "mycelium" || n === "tnt" || n === "hay_block" ||
        n === "sponge" || n === "wet_sponge" || n === "vine" || n === "cactus" || n === "sugar_cane" ||
        n === "nether_wart_block" || g === "leaves" || g === "cross" || g === "crop"
    ) {
        return BLOCK_SOUND_TYPES.PLANT;
    }
    if (
        n.includes("iron") || n.includes("gold") || n.includes("diamond_block") || n.includes("emerald_block") ||
        n.includes("hopper") || n.includes("rail") || n === "mob_spawner"
    ) {
        return BLOCK_SOUND_TYPES.METAL;
    }
    if (
        cfg.isLog === true || cfg.harvestTool === "axe" ||
        n.includes("plank") || n.includes("oak") || n.includes("birch") || n.includes("spruce") ||
        n.includes("chest") || n === "crafting_table" || n === "bookshelf" || n === "jukebox" ||
        n === "note_block" || n === "daylight_detector" || n === "pumpkin" || n === "lit_pumpkin" ||
        n === "melon_block" || n.includes("mushroom_block") || n === "mushroom_stem" || n === "torch" || n === "redstone_torch"
    ) {
        return BLOCK_SOUND_TYPES.WOOD;
    }
    return BLOCK_SOUND_TYPES.STONE;
}

/**
 * モブ種別 (mob_registry.js の MOB_TYPES 値) -> サウンドイベント対応表
 */
export const MOB_SOUND_MAP = Object.freeze({
    pig: {
        ambient: "entity.pig.ambient",
        hurt: "entity.pig.hurt",
        death: "entity.pig.death",
        step: "entity.pig.step"
    },
    sheep: {
        ambient: "entity.sheep.ambient",
        hurt: "entity.sheep.hurt",
        death: "entity.sheep.death",
        step: "entity.sheep.step"
    },
    cow: {
        ambient: "entity.cow.ambient",
        hurt: "entity.cow.hurt",
        death: "entity.cow.death",
        step: "entity.cow.step"
    },
    chicken: {
        ambient: "entity.chicken.ambient",
        hurt: "entity.chicken.hurt",
        death: "entity.chicken.death",
        step: "entity.chicken.step",
        egg: "entity.chicken.egg"
    },
    zombie: {
        ambient: "entity.zombie.ambient",
        hurt: "entity.zombie.hurt",
        death: "entity.zombie.death",
        step: "entity.zombie.step"
    },
    skeleton: {
        ambient: "entity.skeleton.ambient",
        hurt: "entity.skeleton.hurt",
        death: "entity.skeleton.death",
        step: "entity.skeleton.step"
    },
    creeper: {
        primed: "entity.creeper.primed",
        hurt: "entity.creeper.hurt",
        death: "entity.creeper.death"
    },
    spider: {
        ambient: "entity.spider.ambient",
        hurt: "entity.spider.hurt",
        death: "entity.spider.death",
        step: "entity.spider.step"
    }
});