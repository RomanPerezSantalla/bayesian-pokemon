import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {getGen} from '../data/dex';
import type {FormatInfo} from '../data/format';
import {fuse, type Structure} from '../data/fuse';
import {parseTeam} from '../data/paste';
import {hitVerdict, noItemNote} from '../ui/battle/verdict';
import {createBattle, helpingHandThisTurn} from './battle';
import {makeField, makeMove, makePokemon, runCalc} from './calc';
import {stateCtx} from './ctx';
import {computeBeliefs} from './posterior';
import {NO_ITEM, OTHER_ITEM} from './prior';
import {myMoveInto, oppMoveInto, predictionSnapshot, spreadTargets, switchInTurn, whatIfSnapshot, type TheirSwitch} from './predict';
import {disguiseUp, mySpec} from './likelihood';
import {entryChange, entryEffect, myAbilityNow, myEntrySwitches} from './state';
import type {ActionEvent, Battle} from './types';

const gen = getGen(0);
const data = (f: string) => JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../public/data', f), 'utf8'));
const info = (data('formats.json').formats as FormatInfo[]).find(f => f.id === 'champions-doubles')!;
const fmt = fuse(info, data('structure-doubles.json') as Structure, null);

// Generic sets: a grounded attacker, a Flying one with a weather Mega, a Psychic Surge and a Drizzle setter.
const TEAM = parseTeam(`Kingambit @ Choice Band
Ability: Defiant
EVs: 32 Atk / 32 Spe
Adamant Nature
- Iron Head
- Sucker Punch

Charizard @ Charizardite Y
Ability: Blaze
- Heat Wave
- Air Slash

Indeedee-F @ Sitrus Berry
Ability: Psychic Surge
- Expanding Force
- Follow Me

Pelipper @ Sitrus Berry
Ability: Drizzle
- Hurricane
- Weather Ball`);

const KINGAMBIT = 0;
const CHARIZARD = 1;
const INDEEDEE = 2;
const PELIPPER = 3;

/** Theirs Incineroar and Whimsicott on the field (Farigiraf and others behind); mine as given, all four brought. */
function battle(mine: [number, number], terrain?: 'Grassy' | 'Psychic'): Battle {
  const b = createBattle(fmt, TEAM, ['Incineroar', 'Whimsicott', 'Farigiraf', 'Kingambit', 'Gardevoir', 'Torkoal'], 'what-if');
  b.live.active = {me: [...mine], opp: [0, 1]};
  b.brought = [0, 1, 2, 3];
  if (terrain) b.live.field = {...b.live.field, terrain};
  return b;
}

/** Their `opp`'s move into my `slot`, in the battle as given or with a what-if's switch made. */
function theirHit(b: Battle, opp: number, slot: number, move: string, w?: {in: number; out: number}) {
  const beliefs = computeBeliefs(fmt, b).mons;
  const turn = w ? {...b, live: whatIfSnapshot(stateCtx(fmt, gen, b, beliefs), [w])!} : b;
  const {snap} = predictionSnapshot(gen, turn, turn.live, beliefs[opp]!, true, w ? [w.in] : []);
  return oppMoveInto(fmt, gen, turn, beliefs[opp]!, slot, move, snap)!;
}

function myHit(b: Battle, opp: number, slot: number, move: string) {
  const belief = computeBeliefs(fmt, b).mons[opp]!;
  const {snap} = predictionSnapshot(gen, b, b.live, belief);
  return myMoveInto(fmt, gen, b, belief, slot, move, snap)!;
}

describe('what a switch-in or Mega of yours changes this turn: the board\'s what-if (28 Nov)', () => {
  it('names what an entry ability changes', () => {
    expect(entryEffect('Psychic Surge')).toBe('Psychic Terrain');
    expect(entryEffect('Drizzle')).toBe('Rain');
    expect(entryEffect('Intimidate')).toBe('Intimidate');
    expect(entryEffect('Levitate')).toBeUndefined();
  });

  it('Indeedee in: Psychic Terrain replaces Grassy, and their Fake Out stops on yours on the ground', () => {
    const b = battle([KINGAMBIT, CHARIZARD], 'Grassy');
    const beliefs = computeBeliefs(fmt, b).mons;
    const live = whatIfSnapshot(stateCtx(fmt, gen, b, beliefs), [{in: INDEEDEE, out: CHARIZARD}])!;
    expect(live.field.terrain).toBe('Psychic');
    expect(live.active.me).toEqual([KINGAMBIT, INDEEDEE]);

    const now = theirHit(b, 0, KINGAMBIT, 'Fake Out');
    expect(now.hi).toBeGreaterThan(0);
    const then = theirHit(b, 0, KINGAMBIT, 'Fake Out', {in: INDEEDEE, out: CHARIZARD});
    expect(then.hi).toBe(0);
    expect(then.blocked).toBe(true);
    expect(hitVerdict(then, 100).text).toBe('blocked');
    // The one coming in is on the ground too.
    expect(theirHit(b, 0, INDEEDEE, 'Fake Out', {in: INDEEDEE, out: CHARIZARD}).blocked).toBe(true);
  });

  it('Psychic Terrain shields only those on the ground: a Flying type still takes Fake Out', () => {
    const b = battle([KINGAMBIT, CHARIZARD], 'Psychic');
    expect(theirHit(b, 0, KINGAMBIT, 'Fake Out').blocked).toBe(true);
    const zard = theirHit(b, 0, CHARIZARD, 'Fake Out');
    expect(zard.hi).toBeGreaterThan(0);
    expect(zard.blocked).toBeUndefined();
  });

  it('their Armor Tail stops your priority move: blocked, not immune', () => {
    const b = battle([KINGAMBIT, CHARIZARD]);
    b.live.active.opp = [2, 1];
    const punch = myHit(b, 2, KINGAMBIT, 'Sucker Punch');
    expect(punch.hi).toBe(0);
    expect(punch.blocked).toBe(true);
    expect(myHit(b, 2, KINGAMBIT, 'Iron Head').hi).toBeGreaterThan(0);
  });

  it('Pelipper in: rain halves their fire on yours (and Charizard, counted as Mega Evolving, had the sun up)', () => {
    const b = battle([KINGAMBIT, CHARIZARD]);
    const sunny = theirHit(b, 0, KINGAMBIT, 'Flare Blitz');
    b.megaPlan = {me: null};
    const dry = theirHit(b, 0, KINGAMBIT, 'Flare Blitz');
    expect(sunny.hi / dry.hi).toBeGreaterThan(1.4);
    const wet = theirHit(b, 0, KINGAMBIT, 'Flare Blitz', {in: PELIPPER, out: CHARIZARD});
    expect(wet.hi / dry.hi).toBeGreaterThan(0.45);
    expect(wet.hi / dry.hi).toBeLessThan(0.55);
  });

  it('one coming in can\'t Mega Evolve on its way in: no Mega, and no weather from its Mega', () => {
    const b = battle([KINGAMBIT, INDEEDEE]);
    const beliefs = computeBeliefs(fmt, b).mons;
    const turn = {...b, live: whatIfSnapshot(stateCtx(fmt, gen, b, beliefs), [{in: CHARIZARD, out: INDEEDEE}])!};
    expect(turn.live.active.me).toEqual([KINGAMBIT, CHARIZARD]);
    const asIf = predictionSnapshot(gen, turn, turn.live, beliefs[0]!);
    expect(asIf.myCan).toContain(CHARIZARD);
    expect(asIf.snap.field.weather).toBe('Sun');
    const idle = predictionSnapshot(gen, turn, turn.live, beliefs[0]!, true, [CHARIZARD]);
    expect(idle.myCan).not.toContain(CHARIZARD);
    expect(idle.myMegas).not.toContain(CHARIZARD);
    expect(idle.snap.field.weather).toBeUndefined();
  });

  it('a Mega that has evolved is still one in the back: in again, its Mega\'s weather comes with it (8 Dec)', () => {
    const b = battle([KINGAMBIT, INDEEDEE]);
    b.live.field = {...b.live.field, weather: 'Rain'};
    const chips = () => myEntrySwitches(gen, fmt, b).filter(o => o.in === CHARIZARD);
    // Not evolved yet: Blaze, nothing on its way in (and it can't Mega Evolve on it).
    expect(chips()).toEqual([]);
    // Evolved earlier, then switched out: Drought, offered in for each of yours on the field.
    b.live.mons[`me${CHARIZARD}`] = {...b.live.mons[`me${CHARIZARD}`], mega: true};
    expect(myAbilityNow(gen, fmt, b, CHARIZARD)).toBe('Drought');
    expect(chips()).toEqual([{in: CHARIZARD, out: KINGAMBIT, fx: 'Sun'}, {in: CHARIZARD, out: INDEEDEE, fx: 'Sun'}]);
    const live = whatIfSnapshot(stateCtx(fmt, gen, b, computeBeliefs(fmt, b).mons), [{in: CHARIZARD, out: KINGAMBIT}])!;
    expect(live.field.weather).toBe('Sun');
    expect(live.active.me).toEqual([CHARIZARD, INDEEDEE]);
  });

  it('none for a weather or terrain that\'s up already: it can\'t be set again (Intimidate always goes off)', () => {
    const b = battle([KINGAMBIT, CHARIZARD], 'Psychic');
    const fx = () => myEntrySwitches(gen, fmt, b).map(o => `${o.in}:${o.fx}`);
    expect(fx()).toEqual([`${PELIPPER}:Rain`, `${PELIPPER}:Rain`]);
    b.live.field = {...b.live.field, weather: 'Rain'};
    expect(fx()).toEqual([]);
    b.live.field = {...b.live.field, weather: 'Sun', terrain: 'Grassy'};
    expect(fx()).toEqual([`${INDEEDEE}:Psychic Terrain`, `${INDEEDEE}:Psychic Terrain`, `${PELIPPER}:Rain`, `${PELIPPER}:Rain`]);
    expect(entryChange('Intimidate', b.live.field)).toBe('Intimidate');
  });

  it('no what-if for one that can\'t come in: fainted, on the field, or not brought', () => {
    const b = battle([KINGAMBIT, CHARIZARD]);
    const ctx = stateCtx(fmt, gen, b, computeBeliefs(fmt, b).mons);
    expect(whatIfSnapshot(ctx, [{in: KINGAMBIT, out: CHARIZARD}])).toBeNull();
    expect(whatIfSnapshot(ctx, [{in: INDEEDEE, out: PELIPPER}])).toBeNull();
    // Two for one place, or one for two.
    expect(whatIfSnapshot(ctx, [{in: INDEEDEE, out: CHARIZARD}, {in: PELIPPER, out: CHARIZARD}])).toBeNull();
    expect(whatIfSnapshot(ctx, [{in: INDEEDEE, out: CHARIZARD}, {in: INDEEDEE, out: KINGAMBIT}])).toBeNull();
    b.live.mons[`me${INDEEDEE}`] = {...b.live.mons[`me${INDEEDEE}`], hp: 0};
    expect(whatIfSnapshot(stateCtx(fmt, gen, b, computeBeliefs(fmt, b).mons), [{in: INDEEDEE, out: CHARIZARD}])).toBeNull();
  });
});

describe('their Focus Sash on a sure KO: the KO chance and the Sash odds (28 Nov: "KO 28%" on 113–175%)', () => {
  it('at full HP, a hit that always KOs is a KO only where it has no Sash; the Sash odds make up the rest', () => {
    const b = battle([KINGAMBIT, CHARIZARD]);
    // +6: a hit that would KO whatever it holds or how bulky it is.
    b.live.mons[`me${KINGAMBIT}`] = {...b.live.mons[`me${KINGAMBIT}`], boosts: {atk: 6}};
    const hit = myHit(b, 1, KINGAMBIT, 'Iron Head');
    expect(hit.lo).toBeGreaterThan(100);
    expect(hit.sashSaves).toBeGreaterThan(0.5);
    expect(hit.ko + hit.sashSaves!).toBeCloseTo(1, 2);
    const v = hitVerdict(hit, 100);
    expect(v.text).toMatch(/^KO \d+%$/);
    expect(v.title).toMatch(/Focus Sash/);
  });

  it('below full HP the Sash can\'t hold: a sure KO, no Sash odds', () => {
    const b = battle([KINGAMBIT, CHARIZARD]);
    b.live.mons[`me${KINGAMBIT}`] = {...b.live.mons[`me${KINGAMBIT}`], boosts: {atk: 6}};
    b.live.mons.opp1 = {...b.live.mons.opp1, hp: 99};
    const hit = myHit(b, 1, KINGAMBIT, 'Iron Head');
    expect(hit.ko).toBeGreaterThan(0.99);
    expect(hit.sashSaves).toBeUndefined();
  });
});

describe('Sturdy holds as a Focus Sash does, from full HP (6 Dec: the board left it out)', () => {
  const STURDY = parseTeam(`Avalugg-Hisui @ Leftovers
Ability: Sturdy
- Rock Slide

Charizard @ Charizardite Y
Ability: Blaze
- Heat Wave`);
  const sturdyBattle = () => {
    const b = createBattle(fmt, STURDY, ['Avalugg-Hisui', 'Tinkaton', 'Farigiraf', 'Kingambit', 'Gardevoir', 'Torkoal'], 'sturdy');
    b.live.active = {me: [0, 1], opp: [0, 1]};
    b.brought = [0, 1];
    return b;
  };

  it('theirs: a hit that always KOs is a KO only where it has no Sturdy (Hisuian Avalugg: 4 in 5)', () => {
    const b = sturdyBattle();
    b.live.mons.me1 = {...b.live.mons.me1, boosts: {spa: 6}};
    const hit = myHit(b, 0, 1, 'Heat Wave');
    expect(hit.lo).toBeGreaterThan(100);
    expect(hit.sturdySaves).toBeGreaterThan(0.7);
    expect(hit.ko + (hit.sashSaves ?? 0) + hit.sturdySaves!).toBeCloseTo(1, 2);
    expect(hitVerdict(hit, 100).title).toMatch(/Sturdy would in [78]\d%/);
    b.live.mons.opp0 = {...b.live.mons.opp0, hp: 99};
    expect(myHit(b, 0, 1, 'Heat Wave').ko).toBeGreaterThan(0.99);
  });

  it('yours: it holds, unless their Mold Breaker gets past it (Tinkaton\'s, nine times in ten)', () => {
    const b = sturdyBattle();
    b.live.mons.opp1 = {...b.live.mons.opp1, boosts: {atk: 6}};
    const hit = theirHit(b, 1, 0, 'Gigaton Hammer');
    expect(hit.lo).toBeGreaterThan(100);
    expect(hit.sturdy).toBe(true);
    expect(hit.ko).toBeGreaterThan(0.8);
    expect(hit.ko).toBeLessThan(0.97);
    // Below full HP it doesn't.
    b.live.mons.me0 = {...b.live.mons.me0, hp: b.live.mons.me0.hp - 1};
    const hurt = theirHit(b, 1, 0, 'Gigaton Hammer');
    expect(hurt.ko).toBeGreaterThan(0.99);
    expect(hurt.sturdy).toBeUndefined();
  });
});

// Two weather setters on the bench, a slow and a fast one on the field.
const SETTERS = parseTeam(`Kingambit @ Black Glasses
Ability: Defiant
- Iron Head

Charizard @ Charizardite Y
Ability: Blaze
EVs: 32 Spe
Timid Nature
- Heat Wave

Pelipper @ Sitrus Berry
Ability: Drizzle
- Hurricane

Torkoal @ Charcoal
Ability: Drought
- Eruption`);

// Your Pelipper and Torkoal on the bench there.
const PELI = 2;
const TORK = 3;

describe('several weather or terrain setters in one turn: the last to act wins (28 Nov: "there could be multiple")', () => {
  const setters = (opp: string[] = ['Incineroar', 'Whimsicott', 'Pelipper', 'Tyranitar', 'Gardevoir', 'Torkoal']) => {
    const b = createBattle(fmt, SETTERS, opp, 'setters');
    b.live.active = {me: [KINGAMBIT, CHARIZARD], opp: [0, 1]};
    b.brought = [0, 1, 2, 3];
    return b;
  };
  const field = (b: Battle, switches: {in: number; out: number}[]) =>
    whatIfSnapshot(stateCtx(fmt, gen, b, computeBeliefs(fmt, b).mons), switches)!.field;

  it('two of yours coming in at once: both effects, the second to come in winning where they clash', () => {
    const b = battle([KINGAMBIT, CHARIZARD], 'Grassy');
    const both = field(b, [{in: INDEEDEE, out: KINGAMBIT}, {in: PELIPPER, out: CHARIZARD}]);
    expect(both).toMatchObject({weather: 'Rain', terrain: 'Psychic'});
    // Charizard is the faster going out, so its replacement comes in first: the one in for Kingambit has the last word.
    expect(field(setters(), [{in: PELI, out: CHARIZARD}, {in: TORK, out: KINGAMBIT}]).weather).toBe('Sun');
    expect(field(setters(), [{in: TORK, out: CHARIZARD}, {in: PELI, out: KINGAMBIT}]).weather).toBe('Rain');
    // Under Trick Room the slower goes first.
    const tr = setters();
    tr.live.field = {...tr.live.field, trickRoom: true};
    expect(field(tr, [{in: PELI, out: CHARIZARD}, {in: TORK, out: KINGAMBIT}]).weather).toBe('Rain');
  });

  it('a Mega evolves after the switches: Mega Charizard Y\'s sun over the rain one coming in brings', () => {
    const b = setters();
    const beliefs = computeBeliefs(fmt, b).mons;
    const turn = {...b, live: whatIfSnapshot(stateCtx(fmt, gen, b, beliefs), [{in: PELI, out: KINGAMBIT}])!};
    expect(turn.live.field.weather).toBe('Rain');
    const pf = predictionSnapshot(gen, turn, turn.live, beliefs[0]!, true, [PELI], {fmt, others: beliefs});
    expect(pf.myMegas).toContain(CHARIZARD);
    expect(pf.snap.field.weather).toBe('Sun');
    expect(pf.megaField).toEqual({weather: 'Sun'});
  });

  it('one of theirs coming in doesn\'t undo your Mega\'s weather: it comes in first', () => {
    const b = setters();
    const beliefs = computeBeliefs(fmt, b).mons;
    const pelipper = beliefs[2]!;
    const pf = predictionSnapshot(gen, b, b.live, pelipper, false, [], {fmt, others: beliefs});
    const ctx = stateCtx(fmt, gen, b, beliefs);
    // Drizzle, the one it has.
    expect(switchInTurn(ctx, pf.snap, 'opp', 2, 2)('Drizzle', '').field.weather).toBe('Rain');
    expect(switchInTurn(ctx, pf.snap, 'opp', 2, 2, pf.megaField)('Drizzle', '').field.weather).toBe('Sun');
  });

  it('Megas on both sides evolve by Speed: the slower one\'s weather stays (the faster\'s under Trick Room)', () => {
    const b = setters(['Tyranitar', 'Incineroar', 'Whimsicott', 'Pelipper', 'Gardevoir', 'Torkoal']);
    const beliefs = computeBeliefs(fmt, b).mons;
    const ttar = predictionSnapshot(gen, b, b.live, beliefs[0]!, true, [], {fmt, others: beliefs});
    expect(ttar.mega).toMatchObject({counted: true});
    expect(ttar.myMegas).toContain(CHARIZARD);
    // Charizard (fast) evolves before Tyranitar (at most 124): its sun, then their sand.
    expect(ttar.snap.field.weather).toBe('Sand');
    b.live.field = {...b.live.field, trickRoom: true};
    expect(predictionSnapshot(gen, b, b.live, beliefs[0]!, true, [], {fmt, others: beliefs}).snap.field.weather).toBe('Sun');
  });

  it('their partner\'s Mega counts for the other one\'s hits too: Mega Charizard Y\'s sun on its turn', () => {
    const b = setters(['Charizard', 'Incineroar', 'Whimsicott', 'Pelipper', 'Gardevoir', 'Torkoal']);
    b.megaPlan = {me: null};
    const beliefs = computeBeliefs(fmt, b).mons;
    const zard = predictionSnapshot(gen, b, b.live, beliefs[0]!);
    expect(zard.mega).toMatchObject({counted: true});
    expect(zard.snap.field.weather).toBe('Sun');
    const alone = predictionSnapshot(gen, b, b.live, beliefs[1]!);
    expect(alone.snap.field.weather).toBeUndefined();
    const withPartner = predictionSnapshot(gen, b, b.live, beliefs[1]!, true, [], {fmt, others: beliefs});
    expect(withPartner.snap.field.weather).toBe(zard.snap.field.weather);
  });
});

describe('theirs coming in, in the what-if (29 Nov: "a swap thingy for the setters from the opponent")', () => {
  // Theirs: Whimsicott and Incineroar out, Pelipper and Torkoal behind.
  const vs = () => {
    const b = createBattle(fmt, SETTERS, ['Whimsicott', 'Incineroar', 'Pelipper', 'Torkoal', 'Gardevoir', 'Kingambit'], 'theirs');
    b.live.active = {me: [KINGAMBIT, CHARIZARD], opp: [0, 1]};
    b.brought = [0, 1, 2, 3];
    return b;
  };
  const turn = (b: Battle, mine: {in: number; out: number}[], theirs: TheirSwitch[]) =>
    whatIfSnapshot(stateCtx(fmt, gen, b, computeBeliefs(fmt, b).mons), mine, theirs)!;

  it('their Pelipper in for Incineroar: rain, and it doesn\'t move', () => {
    const b = vs();
    const live = turn(b, [], [{in: 2, out: 1, ability: 'Drizzle', speed: 60}]);
    expect(live.active.opp).toEqual([0, 2]);
    expect(live.field.weather).toBe('Rain');
  });

  it('every switch by the Speed of the one going out: the last one\'s weather stays', () => {
    // Their Whimsicott (fast) goes out before your Kingambit (slow): their rain, then your sun.
    expect(turn(vs(), [{in: TORK, out: KINGAMBIT}], [{in: 2, out: 0, ability: 'Drizzle', speed: 150}]).field.weather).toBe('Sun');
    // Their Incineroar slower than your Charizard: your sun, then their rain.
    expect(turn(vs(), [{in: TORK, out: CHARIZARD}], [{in: 2, out: 1, ability: 'Drizzle', speed: 60}]).field.weather).toBe('Rain');
  });

  it('a Mega comes after: their Pelipper\'s rain, then your Mega Charizard Y\'s sun', () => {
    const b = vs();
    const beliefs = computeBeliefs(fmt, b).mons;
    const t = {...b, live: turn(b, [], [{in: 2, out: 1, ability: 'Drizzle', speed: 60}])};
    const pf = predictionSnapshot(gen, t, t.live, beliefs[0]!, true, [], {fmt, others: beliefs});
    expect(pf.myMegas).toContain(CHARIZARD);
    expect(pf.snap.field.weather).toBe('Sun');
  });

  it('none for one of theirs that can\'t come in: on the field, or fainted', () => {
    const b = vs();
    expect(whatIfSnapshot(stateCtx(fmt, gen, b, computeBeliefs(fmt, b).mons), [], [{in: 0, out: 1, ability: 'Prankster', speed: 60}])).toBeNull();
    b.live.mons.opp2 = {...b.live.mons.opp2, hp: 0};
    expect(whatIfSnapshot(stateCtx(fmt, gen, b, computeBeliefs(fmt, b).mons), [], [{in: 2, out: 1, ability: 'Drizzle', speed: 60}])).toBeNull();
  });
});

describe('a Mega of yours, counted or not (1 Dec: "toggle between mega and non-mega to see the damage before I mega")', () => {
  // A team that names the Mega and its ability, as Champions' team sheets show it.
  const MEGAS = parseTeam(`Gardevoir-Mega @ Gardevoirite
Ability: Pixilate
EVs: 32 SpA / 32 Spe
Modest Nature
- Hyper Voice
- Moonblast

Charizard @ Charizardite Y
Ability: Drought
- Heat Wave

Kingambit @ Black Glasses
Ability: Defiant
- Iron Head

Pelipper @ Sitrus Berry
Ability: Drizzle
- Hurricane`);
  const vs = () => {
    const b = createBattle(fmt, MEGAS, ['Kingambit', 'Incineroar', 'Whimsicott', 'Pelipper', 'Gardevoir', 'Torkoal'], 'megas');
    b.live.active = {me: [0, 2], opp: [0, 1]};
    b.brought = [0, 1, 2, 3];
    return b;
  };

  it('as it is, its own ability (not the Mega\'s Pixilate): Hyper Voice is Normal; as Mega, Fairy and stronger', () => {
    expect(mySpec(gen, fmt, MEGAS[0]).species).toBe('Gardevoir');
    expect(mySpec(gen, fmt, MEGAS[0]).ability).not.toBe('Pixilate');
    expect(mySpec(gen, fmt, MEGAS[0], {...createBattle(fmt, MEGAS, ['Kingambit'], 'x').live.mons.me0, mega: true})).toMatchObject({species: 'Gardevoir-Mega', ability: 'Pixilate'});
    const b = vs();
    b.megaPlan = {me: null};
    const plain = myHit(b, 1, 0, 'Hyper Voice');
    expect(plain.type).toBe('Normal');
    b.megaPlan = {me: 0};
    const mega = myHit(b, 1, 0, 'Hyper Voice');
    expect(mega.type).toBe('Fairy');
    expect(mega.hi).toBeGreaterThan(plain.hi * 1.2);
  });

  it('a Charizard named with Drought brings no sun before it Mega Evolves', () => {
    expect(mySpec(gen, fmt, MEGAS[1]).ability).not.toBe('Drought');
    const b = vs();
    b.live.active.me = [2, 3];
    const beliefs = computeBeliefs(fmt, b).mons;
    const live = whatIfSnapshot(stateCtx(fmt, gen, b, beliefs), [{in: 1, out: 3}])!;
    expect(live.field.weather).toBeUndefined();
  });
});

describe('Helping Hand counted (1 Dec: "a toggle under them with the helping hand option")', () => {
  it('their partner\'s hits ×1.5, and yours', () => {
    const b = battle([KINGAMBIT, CHARIZARD]);
    const beliefs = computeBeliefs(fmt, b).mons;
    const {snap} = predictionSnapshot(gen, b, b.live, beliefs[0]!);
    const plain = oppMoveInto(fmt, gen, b, beliefs[0]!, KINGAMBIT, 'Flare Blitz', snap)!;
    const helped = oppMoveInto(fmt, gen, b, beliefs[0]!, KINGAMBIT, 'Flare Blitz', snap, {helpingHand: true})!;
    expect(helped.hi / plain.hi).toBeGreaterThan(1.4);
    expect(helped.hi / plain.hi).toBeLessThan(1.6);
    const mine = myMoveInto(fmt, gen, b, beliefs[1]!, KINGAMBIT, 'Iron Head', snap)!;
    const mineHelped = myMoveInto(fmt, gen, b, beliefs[1]!, KINGAMBIT, 'Iron Head', snap, {helpingHand: true})!;
    expect(mineHelped.hi / mine.hi).toBeGreaterThan(1.4);
  });

  it("one logged this turn counts without a tap (5 Dec review), not one that failed nor last turn's", () => {
    const b = battle([KINGAMBIT, CHARIZARD]);
    const hh = (turn: number, failed = false): ActionEvent => ({
      kind: 'action', id: `hh${turn}${failed}`, turn, actor: {side: 'opp', slot: 1}, move: 'Helping Hand', hits: [], targets: 1, helpingHand: false,
      actorTriggers: [], before: b.live, ordered: true, ...(failed ? {failed} : {}),
    });
    expect(helpingHandThisTurn({...b, events: [hh(b.turn)]})).toEqual({opp: 1});
    expect(helpingHandThisTurn({...b, events: [hh(b.turn, true)]})).toEqual({});
    expect(helpingHandThisTurn({...b, turn: b.turn + 1, events: [hh(b.turn)]})).toEqual({});
  });
});

describe('a spread move with one target left (5 Dec review)', () => {
  it('hits it at full power; Earthquake counts its partner too', () => {
    const b = battle([KINGAMBIT, CHARIZARD]);
    const beliefs = computeBeliefs(fmt, b).mons;
    const {snap} = predictionSnapshot(gen, b, b.live, beliefs[0]!);
    const both = myMoveInto(fmt, gen, b, beliefs[0]!, CHARIZARD, 'Heat Wave', snap)!;
    // Whimsicott down: Incineroar alone.
    const alone = {...snap, mons: {...snap.mons, opp1: {...snap.mons.opp1, hp: 0}}};
    const one = myMoveInto(fmt, gen, b, beliefs[0]!, CHARIZARD, 'Heat Wave', alone)!;
    expect(one.hi / both.hi).toBeGreaterThan(1.3);
    expect(one.hi / both.hi).toBeLessThan(1.37);
    expect(spreadTargets(gen, fmt, alone, {side: 'me', slot: CHARIZARD}, 'Heat Wave')).toBe(1);
    expect(spreadTargets(gen, fmt, alone, {side: 'me', slot: KINGAMBIT}, 'Earthquake')).toBe(2);
    expect(spreadTargets(gen, fmt, snap, {side: 'opp', slot: 0}, 'Rock Slide')).toBe(2);
  });
});

describe('Poltergeist fails on one that holds nothing: "no item", not "immune"', () => {
  const polter = (foe: string) => {
    const b = createBattle(fmt, TEAM.map((s, i) => (i === KINGAMBIT ? {...s, moves: ['Poltergeist']} : s)), [foe, 'Tinkaton', 'Farigiraf', 'Gardevoir', 'Torkoal', 'Pelipper'], 'poltergeist');
    b.live.active = {me: [KINGAMBIT, CHARIZARD], opp: [0, 1]};
    b.brought = [0, 1, 2, 3];
    return b;
  };

  it('theirs: once its item is gone; a Normal type stays immune', () => {
    const b = polter('Garchomp');
    const held = myHit(b, 0, KINGAMBIT, 'Poltergeist');
    expect(held.lo).toBeGreaterThan(0);
    expect(hitVerdict(held, 100).text).not.toMatch(/item/);
    b.live.mons.opp0 = {...b.live.mons.opp0, itemGone: true};
    const gone = myHit(b, 0, KINGAMBIT, 'Poltergeist');
    expect(gone).toMatchObject({hi: 0, ko: 0});
    expect(hitVerdict(gone, 100)).toMatchObject({text: 'no item', cls: 'none fails', title: 'It holds no item: Poltergeist fails'});
    // One given it since (Trick) is hit again.
    b.live.mons.opp0 = {...b.live.mons.opp0, holds: 'Choice Scarf'};
    expect(myHit(b, 0, KINGAMBIT, 'Poltergeist').noItem).toBeUndefined();
    const normal = polter('Snorlax');
    normal.live.mons.opp0 = {...normal.live.mons.opp0, itemGone: true};
    expect(hitVerdict(myHit(normal, 0, KINGAMBIT, 'Poltergeist'), 100).text).toBe('immune');
  });

  it('theirs: how likely it came with none, the range what it does otherwise', () => {
    const p = fmt.species.Talonflame.items.find(([n]) => n === NO_ITEM)![1];
    const hit = myHit(polter('Talonflame'), 0, KINGAMBIT, 'Poltergeist');
    expect(hit.noItem).toBeGreaterThan(p / 2);
    expect(hit.noItem).toBeLessThan(p * 2);
    expect(hit.lo).toBeGreaterThan(0);
    expect(hitVerdict(hit, 100).text).toMatch(/KO/);
    expect(noItemNote(hit)).toMatch(/^It may hold no item \(\d+%\): Poltergeist would fail$/);
  });

  it('yours: once its item is gone', () => {
    const b = polter('Golurk');
    expect(theirHit(b, 0, INDEEDEE, 'Poltergeist').noItem).toBeUndefined();
    b.live.mons.me0 = {...b.live.mons.me0, itemGone: true};
    expect(hitVerdict(theirHit(b, 0, KINGAMBIT, 'Poltergeist'), 100).text).toBe('no item');
  });

  it("an item the usage data doesn't name is held all the same: hit by Poltergeist, and harder by Knock Off", () => {
    const into = (item: string, move: string) => {
      const foe = {species: 'Garchomp', level: 50, nature: 'Serious', evs: [0, 0, 0, 0, 0, 0], item, ability: 'Rough Skin'};
      const res = runCalc(gen, makePokemon(gen, {...foe, species: 'Golurk', item: 'Leftovers', ability: 'Iron Fist'}), makePokemon(gen, foe), makeMove(gen, move), makeField('doubles', createBattle(fmt, TEAM, ['Garchomp'], 'x').live.field, 'me'));
      return Math.max(...res.dist.keys());
    };
    for (const move of ['Poltergeist', 'Knock Off']) {
      expect(into(OTHER_ITEM, move)).toBe(into('Leftovers', move));
      expect(into(OTHER_ITEM, move)).toBeGreaterThan(into(NO_ITEM, move));
    }
  });
});

describe('a Disguise still up takes the hit, for an eighth of its HP (15 Dec: the board gave such hits KO chances)', () => {
  const KNOCK = {id: 'a1', kind: 'action' as const, turn: 1, targets: 1, helpingHand: false, actorTriggers: [], ordered: true, narrated: true};
  /** Theirs Mimikyu and Tinkaton on the field; mine the made-up four. */
  const disguised = () => {
    const b = createBattle(fmt, TEAM, ['Mimikyu', 'Tinkaton', 'Farigiraf', 'Kingambit', 'Gardevoir', 'Torkoal'], 'disguise');
    b.live.active = {me: [KINGAMBIT, CHARIZARD], opp: [0, 1]};
    b.brought = [0, 1, 2, 3];
    return b;
  };
  /** One hit on `target`, its HP before and after. */
  const hitBy = (b: Battle, actor: {side: 'me' | 'opp'; slot: number}, move: string, target: {side: 'me' | 'opp'; slot: number}, hpBefore: number, hpAfter: number): ActionEvent => ({
    ...KNOCK, actor, move, before: structuredClone(b.live), hits: [{target, hpBefore, hpAfter, fainted: false, crit: false, triggers: []}],
  });

  it('theirs: no KO however hard the hit, the range what the next one would do; once broken, the KO', () => {
    const b = disguised();
    b.live.mons[`me${KINGAMBIT}`] = {...b.live.mons[`me${KINGAMBIT}`], boosts: {atk: 6}};
    const hit = myHit(b, 0, KINGAMBIT, 'Iron Head');
    expect(hit.lo).toBeGreaterThan(100);
    expect(hit.ko).toBe(0);
    expect(hit.disguise).toBeCloseTo(1, 5);
    expect(hitVerdict(hit, 100).text).toBe('Disguise');
    // Broken by an attack of its partner's: it stays so.
    b.events.push(hitBy(b, {side: 'me', slot: CHARIZARD}, 'Air Slash', {side: 'opp', slot: 0}, 100, 88));
    b.live.mons.opp0 = {...b.live.mons.opp0, hp: 88};
    const next = myHit(b, 0, KINGAMBIT, 'Iron Head');
    expect(next.ko).toBeGreaterThan(0.99);
    expect(next.disguise).toBeUndefined();
  });

  it('what breaks it takes an eighth: the KO of one with no more left', () => {
    const b = disguised();
    b.live.mons.opp0 = {...b.live.mons.opp0, hp: 8};
    expect(myHit(b, 0, KINGAMBIT, 'Iron Head').ko).toBeCloseTo(1, 5);
  });

  it('only the first of several hits', () => {
    const b = disguised();
    const up = {...b, myTeam: b.myTeam.map((s, i) => (i === KINGAMBIT ? {...s, moves: ['Bone Rush']} : s))};
    const belief = computeBeliefs(fmt, up).mons[0]!;
    const bones = (hits: number) => myMoveInto(fmt, gen, up, belief, KINGAMBIT, 'Bone Rush', up.live, {hits})!;
    const [two, three] = [bones(2), bones(3)];
    up.events = [hitBy(b, {side: 'me', slot: CHARIZARD}, 'Air Slash', {side: 'opp', slot: 0}, 100, 88)];
    const bare = bones(2);
    // An eighth and one hit; an eighth and two.
    expect(Math.abs(two.mid - (12.5 + bare.mid / 2))).toBeLessThan(3);
    expect(Math.abs(three.mid - (12.5 + bare.mid))).toBeLessThan(3);
    expect(two.disguise).toBeUndefined();
  });

  it("yours: all but a Mold Breaker's (Tinkaton's, nine times in ten)", () => {
    const b = disguised();
    b.live.active.me = [INDEEDEE, CHARIZARD];
    b.live.mons.me2 = {...b.live.mons.me2, abilityNow: 'Disguise'};
    b.live.mons.opp1 = {...b.live.mons.opp1, boosts: {atk: 6}};
    const hit = theirHit(b, 1, INDEEDEE, 'Gigaton Hammer');
    expect(hit.disguise).toBeLessThan(1);
    expect(hit.ko + hit.disguise!).toBeCloseTo(1, 2);
    expect(hitVerdict(hit, 100)).toMatchObject({text: expect.stringMatching(/^KO \d+%$/), title: expect.stringMatching(/Disguise takes the hit in/)});
  });

  it("the hit that broke it says nothing of the attacker's set, and isn't impossible; the next one counts", () => {
    const b = disguised();
    b.live.mons.me0 = {...b.live.mons.me0, abilityNow: 'Disguise'};
    const max = b.live.mons.me0.hp;
    const eighth = Math.floor(max / 8);
    const first = hitBy(b, {side: 'opp', slot: 1}, 'Gigaton Hammer', {side: 'me', slot: 0}, max, max - eighth);
    const one = computeBeliefs(fmt, {...b, events: [first]});
    expect(one.notes.filter(n => n.kind === 'conflict')).toEqual([]);
    const share = (name: string) => one.mons[1]!.items.find(x => x.name === name)?.p ?? 0;
    // The same items as with its HP before unknown (no damage evidence): the move seen, nothing more.
    const other = computeBeliefs(fmt, {...b, events: [{...first, hits: [{...first.hits[0], beforeUnknown: true}]}]}).mons[1]!;
    for (const x of other.items.slice(0, 4)) expect(Math.abs(share(x.name) - x.p)).toBeLessThan(0.05);
    // A second hit of an eighth is a real one, far too weak for that move.
    b.live.mons.me0 = {...b.live.mons.me0, hp: max - eighth};
    const second = {...hitBy(b, {side: 'opp', slot: 1}, 'Gigaton Hammer', {side: 'me', slot: 0}, max - eighth, max - 2 * eighth), id: 'a2', turn: 2};
    const two = computeBeliefs(fmt, {...b, events: [first, second]});
    expect(two.notes.some(n => n.kind === 'conflict' || n.kind === 'damage-dealt')).toBe(true);
  });

  it('its KO chance is shown where the eighth may take it out, not "Disguise" (31 Dec)', () => {
    const b = disguised();
    b.live.mons.opp0 = {...b.live.mons.opp0, hp: 12};
    const hit = myHit(b, 0, KINGAMBIT, 'Iron Head');
    expect(hit.ko).toBeGreaterThan(0.1);
    expect(hit.ko).toBeLessThan(0.9);
    expect(hitVerdict(hit, 12).text).toMatch(/^KO \d+%$/);
  });

  // Theirs hitting mine, which has the Disguise.
  const ME = {side: 'me' as const, slot: 0};
  const theirs = (six: string[]) => {
    const b = createBattle(fmt, TEAM, six, 'breakers');
    b.live.active = {me: [0, 1], opp: [0, 1]};
    return b;
  };
  const up = (b: Battle) => disguiseUp({gen, fmt, battle: b}, ME);
  const check = (slot: number, mega: boolean) => ({
    kind: 'check' as const, id: `c${slot}`, turn: 1, mon: {side: 'opp' as const, slot}, context: 'entry' as const, about: 's', seen: 'Mold Breaker',
    seenKind: 'ability' as const, mega, itemGone: false,
  });

  it('a Mold Breaker shown as it came in goes through it and leaves it up (31 Dec)', () => {
    const b = theirs(['Excadrill', 'Tinkaton', 'Farigiraf', 'Kingambit', 'Gardevoir', 'Torkoal']);
    const hit = hitBy(b, {side: 'opp', slot: 0}, 'Iron Head', ME, 100, 60);
    expect(up({...b, events: [hit]})).toBe(false);
    expect(up({...b, events: [check(0, false), hit]})).toBe(true);
    // Another's says nothing of this one.
    expect(up({...b, events: [check(1, false), hit]})).toBe(false);
  });

  it('and only in the forme that has it: Mega Gyarados, not Gyarados; Excadrill, not its Mega (31 Dec)', () => {
    const b = theirs(['Excadrill', 'Gyarados', 'Farigiraf', 'Kingambit', 'Gardevoir', 'Torkoal']);
    const plain = (slot: number) => hitBy(b, {side: 'opp', slot}, 'Earthquake', ME, 100, 60);
    const mega = (slot: number) => {
      const m = structuredClone(b);
      m.live.mons[`opp${slot}`] = {...m.live.mons[`opp${slot}`], mega: true};
      return hitBy(m, {side: 'opp', slot}, 'Earthquake', ME, 100, 60);
    };
    expect(up({...b, events: [check(0, false), mega(0)]})).toBe(false);
    expect(up({...b, events: [mega(1)]})).toBe(true);
    // Hit before it evolved, its Mega's Mold Breaker shown later.
    const evolved = structuredClone(b.live);
    evolved.mons.opp1 = {...evolved.mons.opp1, mega: true};
    const shown = {
      kind: 'reveal' as const, id: 'r', turn: 2, mon: {side: 'opp' as const, slot: 1}, what: 'ability' as const, value: 'Mold Breaker', negate: false,
      undo: {live: evolved, turn: 2},
    };
    expect(up({...b, events: [plain(1), shown]})).toBe(false);
  });

  it("a move whose target wasn't said broke it only if its HP fell (31 Dec)", () => {
    const b = theirs(['Garchomp', 'Tinkaton', 'Farigiraf', 'Kingambit', 'Gardevoir', 'Torkoal']);
    const full = b.live.mons.me0.hp;
    const hit = hitBy(b, {side: 'opp', slot: 0}, 'Dragon Claw', ME, full, full);
    const events = [{...hit, hits: [ME, {side: 'me' as const, slot: 1}].map(target => ({...hit.hits[0], target, unread: true}))}];
    const later = (c: {hp: number; hpUnknown?: boolean}) => ({...b, events, live: {...b.live, mons: {...b.live.mons, me0: {...b.live.mons.me0, ...c}}}});
    expect(up(later({hp: full, hpUnknown: false}))).toBe(true);
    expect(up(later({hp: full - Math.floor(full / 8), hpUnknown: false}))).toBe(false);
    // Not read since: taken as hit.
    expect(up(later({hp: full, hpUnknown: true}))).toBe(false);
  });
});
