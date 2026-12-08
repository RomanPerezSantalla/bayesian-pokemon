/**
 * Regulation M-D (2 Dec 2026 – 3 Mar 2027), which @smogon/calc 0.12's Champions data predates: its Pokémon, Megas and
 * items are known (src/data/dex.ts), its in-game shares are kept rather than dropped as unknown, and what the calc's
 * Champions rules leave out is counted (src/engine/calc.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import LEGAL_ABILITIES from '../data/abilities.gen.json';
import ICONS from '../data/icons.gen.json';
import {getGen, REG_MD, toID} from '../data/dex';
import type {FormatInfo} from '../data/format';
import {fuse, SHOWN_AS, type Structure} from '../data/fuse';
import type {OfficialEntry, OfficialSnapshot} from '../data/official';
import {parseTeam} from '../data/paste';
import {createBattle, emptyField} from './battle';
import {makeField, makeMove, makePokemon, runCalc} from './calc';
import {computeBeliefs} from './posterior';
import {predictionSnapshot} from './predict';
import {parseNarration} from '../ui/battle/narration/parse';

const gen = getGen(0);
const data = (f: string) => JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../public/data', f), 'utf8'));
const info = (data('formats.json').formats as FormatInfo[]).find(f => f.id === 'champions-doubles')!;
const ZERO = [0, 0, 0, 0, 0, 0];
const mon = (species: string, ability: string, item?: string, status = '') =>
  makePokemon(gen, {species, level: 50, nature: 'Serious', evs: ZERO, ability, item}, status ? {status} as never : undefined);
const top = (a: ReturnType<typeof mon>, d: ReturnType<typeof mon>, move: string) =>
  Math.max(...runCalc(gen, a, d, makeMove(gen, move, {targets: 1}), makeField('doubles', emptyField(), 'me')).dist.keys());

describe('Regulation M-D in the data', () => {
  it('knows its Pokémon, and its Megas with their own abilities', () => {
    for (const name of REG_MD.species) expect(gen.species.get(toID(name)), name).toBeTruthy();
    expect(gen.species.get(toID('Heatran-Mega'))).toMatchObject({abilities: {0: 'Water Compaction'}, types: ['Fire', 'Steel']});
    expect(gen.species.get(toID('Heatran-Mega'))!.baseStats.spa).toBe(175);
    expect(gen.species.get(toID('Tatsugiri-Droopy-Mega'))!.abilities).toEqual({0: 'Special Order'});
    expect(gen.species.get(toID('Latios-Mega'))!.baseStats.atk).toBe(130);
  });

  it('every Mega with the ability the game\'s Battle Data gives all of it (6 Dec: Mega Skarmory had Keen Eye, not Stalwart)', () => {
    const wrong: string[] = [];
    for (const file of ['structure-doubles.json', 'structure-singles.json']) {
      for (const [name, s] of Object.entries((data(file) as Structure).species)) {
        const [top, share] = s.abilities?.[0] ?? [];
        if (!/-Mega/.test(name) || !top || share! < 0.99) continue;
        const now = Object.values(gen.species.get(toID(name))?.abilities ?? {})[0];
        if (now !== top) wrong.push(`${name}: ${now} (the game: ${top})`);
      }
    }
    expect(wrong).toEqual([]);
    expect(gen.species.get(toID('Skarmory-Mega'))!.abilities).toEqual({0: 'Stalwart'});
    expect(gen.species.get(toID('Hawlucha-Mega'))!.abilities).toEqual({0: 'No Guard'});
    expect([...gen.species].find(s => s.name === 'Hawlucha-Mega')!.abilities).toEqual({0: 'No Guard'});
  });

  it('knows its stones and the items it allows again', () => {
    expect(gen.items.get(toID('Heatranite'))!.megaStone).toEqual({Heatran: 'Heatran-Mega'});
    expect(gen.items.get(toID('Tatsugirinite'))!.megaStone).toMatchObject({'Tatsugiri-Stretchy': 'Tatsugiri-Stretchy-Mega'});
    for (const name of REG_MD.items) expect(gen.items.get(toID(name)), name).toBeTruthy();
  });

  it('has all their legal abilities, and team preview icons for each regular forme', () => {
    const legal = LEGAL_ABILITIES as Record<string, string[]>;
    expect(legal.heatran).toEqual(['Flash Fire', 'Flame Body']);
    expect(legal.tatsugiri).toEqual(['Commander', 'Storm Drain']);
    const icons = new Set((ICONS as {icons: {name: string}[]}).icons.map(i => i.name));
    for (const name of REG_MD.species.filter(n => !/-Mega/.test(n) && !SHOWN_AS[n])) expect(icons.has(name), name).toBe(true);
  });

  it('Greninja-Bond: team preview shows it as Greninja, so it goes in Greninja\'s, weighted by usage, its Mega shared', () => {
    expect(gen.species.get(toID('Greninja-Bond'))).toMatchObject({abilities: {0: 'Battle Bond'}, types: ['Water', 'Dark']});
    expect(gen.abilities.get(toID('Battle Bond'))).toBeTruthy();
    const entry = (position: number, items: [string, number, number][], ability: string) => ({
      position, move: [['Dark Pulse', 80, 1], ['Water Shuriken', 60, 2], ['Protect', 50, 3]], held_item: items,
      ability: [[ability, 100, 1]], stat_alignment: [['Timid', 100, 'Speed', 'Attack', 1]], stat_points: [], teammate: [],
    }) as unknown as OfficialEntry;
    // As on 3 Dec: Greninja 90th, 9% Greninjite; Greninja-Bond 66th, 42% Greninjite.
    const official = {season: 'M9', date: '03_12_2026', format: 'Doubles', pokemon: {
      'Greninja-Bond': entry(66, [['Greninjite', 42, 1], ['Focus Sash', 30, 2], ['Life Orb', 20, 3]], 'Battle Bond'),
      Greninja: entry(90, [['Focus Sash', 39, 1], ['Life Orb', 18, 2], ['Greninjite', 9, 3]], 'Protean'),
    }} as unknown as OfficialSnapshot;
    const fmt = fuse(info, data('structure-doubles.json') as Structure, official);
    expect(fmt.preview['Greninja-Bond']).toBeUndefined();
    expect(new Set(fmt.preview.Greninja)).toEqual(new Set(['Greninja', 'Greninja-Bond', 'Greninja-Mega']));
    const w = Object.fromEntries(fmt.preview.Greninja.map(f => [f, fmt.species[f].weight]));
    const total = w.Greninja + w['Greninja-Bond'] + w['Greninja-Mega'];
    // Bond's listing is 58% of the two (1/66 to 1/90); its Mega share (42%) and Greninja's (9%) add up.
    expect(w['Greninja-Bond'] / total).toBeCloseTo(0.577 * 0.58, 1);
    expect(w['Greninja-Mega'] / total).toBeCloseTo(0.577 * 0.42 + 0.423 * 0.09, 1);
    expect(fmt.previewUsage.Greninja).toBeCloseTo(1 / 66 + 1 / 90);
    expect(Object.fromEntries(fmt.species['Greninja-Bond'].abilities)).toEqual({'Battle Bond': 1});
  });

  it('keeps the in-game shares of its items and Megas (unknown ones used to be dropped)', () => {
    const entry: OfficialEntry = {
      position: 5, move: [['Flash Cannon', 80, 1], ['Heat Wave', 70, 2], ['Earth Power', 60, 3], ['Protect', 50, 4]],
      held_item: [['Heatranite', 50, 1], ['Choice Specs', 30, 2], ['Assault Vest', 20, 3]], ability: [['Flash Fire', 90, 1], ['Flame Body', 10, 2]],
      stat_alignment: [['Modest', 70, 'Sp. Atk', 'Attack', 1], ['Calm', 30, 'Sp. Def', 'Attack', 2]], stat_points: [], teammate: [],
    } as unknown as OfficialEntry;
    const official = {season: 'M8', date: '02_12_2026', format: 'Doubles', pokemon: {Heatran: entry}} as unknown as OfficialSnapshot;
    const fmt = fuse(info, data('structure-doubles.json') as Structure, official);
    expect(fmt.preview.Heatran).toEqual(expect.arrayContaining(['Heatran', 'Heatran-Mega']));
    const items = Object.fromEntries(fmt.species.Heatran.items);
    expect(items['Choice Specs']).toBeGreaterThan(0.5);
    expect(items['Assault Vest']).toBeGreaterThan(0.3);
  });
});

describe('its Pokémon\'s own moves', () => {
  it('are known, and read from the battle text (Latios\'s Luster Purge went unread on 2 Dec)', () => {
    for (const name of REG_MD.moves) expect(gen.moves.get(toID(name)), name).toBeTruthy();
    const fmt = fuse(info, data('structure-doubles.json') as Structure, null);
    const b = createBattle(fmt, parseTeam('Latios @ Latiosite\nAbility: Levitate\n- Luster Purge'), ['Latias', 'Heatran', 'Regigigas'], 'md');
    b.live.active = {me: [0], opp: [0, 1]};
    for (const [line, move] of [
      ['Latios used Luster Purge!', 'Luster Purge'], ['The opposing Latias used Mist Ball!', 'Mist Ball'],
      ['The opposing Heatran used Magma Storm!', 'Magma Storm'],
    ]) {
      const use = parseNarration(line, {battle: b, gen, mons: undefined}).find(e => e.kind === 'use');
      expect(use && 'move' in use ? use.move : undefined, line).toBe(move);
    }
  });

  it('Crush Grip by its target\'s HP left, Dragon Energy by its user\'s (the Champions rules had 0 and 150)', () => {
    const at = (species: string, ability: string, share = 1) => {
      const spec = {species, level: 50, nature: 'Serious', evs: ZERO, ability};
      return makePokemon(gen, spec, undefined, 0, Math.floor(makePokemon(gen, spec).maxHP() * share));
    };
    const most = (a: ReturnType<typeof mon>, d: ReturnType<typeof mon>, move: string) =>
      Math.max(...runCalc(gen, a, d, makeMove(gen, move, {targets: 1}), makeField('doubles', emptyField(), 'me')).dist.keys());
    const grip = most(at('Regigigas', 'Slow Start'), at('Snorlax', 'Immunity'), 'Crush Grip');
    expect(grip).toBeGreaterThan(0);
    expect(most(at('Regigigas', 'Slow Start'), at('Snorlax', 'Immunity', 0.5), 'Crush Grip') / grip).toBeCloseTo(0.5, 1);
    const energy = most(at('Regidrago', "Dragon's Maw"), at('Snorlax', 'Immunity'), 'Dragon Energy');
    expect(most(at('Regidrago', "Dragon's Maw", 0.5), at('Snorlax', 'Immunity'), 'Dragon Energy') / energy).toBeCloseTo(0.5, 1);
  });
});

describe('what the calc\'s Champions rules leave out, counted', () => {
  it('Choice Band and Specs: the stat the move uses ×1.5, Foul Play\'s too (the target\'s Attack, the user\'s Band)', () => {
    const t = mon('Snorlax', 'Immunity');
    const band = (move: string) => top(mon('Kangaskhan', 'Early Bird', 'Choice Band'), t, move) / top(mon('Kangaskhan', 'Early Bird'), t, move);
    expect(band('Body Slam')).toBeGreaterThan(1.4);
    expect(band('Foul Play')).toBeGreaterThan(1.4);
    expect(band('Foul Play')).toBeLessThan(1.6);
    const specs = top(mon('Heatran', 'Flash Fire', 'Choice Specs'), t, 'Flash Cannon') / top(mon('Heatran', 'Flash Fire'), t, 'Flash Cannon');
    expect(specs).toBeGreaterThan(1.4);
  });

  it('Flash Fire\'s boost stays through Mega Evolution (the 1.3 patch): Fire moves only, once it went off', () => {
    const t = mon('Snorlax', 'Immunity');
    const heatran = (species: string, ability: string, mega: boolean, abilityOn: boolean) =>
      makePokemon(gen, {species, level: 50, nature: 'Serious', evs: ZERO, ability}, {mega, abilityOn, boosts: {}} as never);
    const fire = (p: ReturnType<typeof mon>) => top(p, t, 'Flamethrower');
    expect(fire(heatran('Heatran-Mega', 'Water Compaction', true, true)) / fire(heatran('Heatran-Mega', 'Water Compaction', true, false))).toBeGreaterThan(1.4);
    expect(top(heatran('Heatran-Mega', 'Water Compaction', true, true), t, 'Flash Cannon'))
      .toBe(top(heatran('Heatran-Mega', 'Water Compaction', true, false), t, 'Flash Cannon'));
    // Before it evolves, its own Flash Fire as ever; Flame Body has nothing to carry.
    expect(fire(heatran('Heatran', 'Flash Fire', false, true)) / fire(heatran('Heatran', 'Flash Fire', false, false))).toBeGreaterThan(1.4);
    expect(fire(heatran('Heatran', 'Flame Body', false, true))).toBe(fire(heatran('Heatran', 'Flame Body', false, false)));
  });

  it('Transistor ×1.3 Electric, Dragon\'s Maw ×1.5 Dragon, Toxic Boost ×1.5 physical while poisoned', () => {
    const t = mon('Snorlax', 'Immunity');
    const r = (a: string, b: string, move: string, status = '') => top(mon(a.split('|')[0], a.split('|')[1], undefined, status), t, move) / top(mon(b.split('|')[0], b.split('|')[1]), t, move);
    expect(r('Regieleki|Transistor', 'Regieleki|Static', 'Thunderbolt')).toBeGreaterThan(1.2);
    expect(r('Regieleki|Transistor', 'Regieleki|Static', 'Body Slam')).toBe(1);
    expect(r("Regidrago|Dragon's Maw", 'Regidrago|Pressure', 'Dragon Pulse')).toBeGreaterThan(1.4);
    expect(r('Zangoose|Toxic Boost', 'Zangoose|Immunity', 'Body Slam', 'psn')).toBeGreaterThan(1.4);
    expect(r('Zangoose|Toxic Boost', 'Zangoose|Immunity', 'Body Slam')).toBe(1);
  });

  it('Mega Tatsugiri counted as evolving: its Special Order\'s +1 Sp. Atk with it', () => {
    const fmt = fuse(info, data('structure-doubles.json') as Structure, null);
    const team = parseTeam(`Tatsugiri-Droopy @ Tatsugirinite\nAbility: Commander\n- Draco Meteor\n\nKingambit\nAbility: Defiant\n- Iron Head`);
    const b = createBattle(fmt, team, ['Garchomp', 'Incineroar'], 'md');
    b.live.active = {me: [0, 1], opp: [0, 1]};
    const pf = predictionSnapshot(gen, b, b.live, computeBeliefs(fmt, b).mons[0]!);
    expect(pf.myMegas).toContain(0);
    expect(pf.snap.mons.me0.boosts.spa).toBe(1);
    b.megaPlan = {me: null};
    expect(predictionSnapshot(gen, b, b.live, computeBeliefs(fmt, b).mons[0]!).snap.mons.me0.boosts.spa ?? 0).toBe(0);
  });
});

describe("Tatsugiri's Commander, by whether a Dondozo is in their six (6 Dec)", () => {
  it('beside one, as on the teams that have one; without one, next to never (its share mixes the two)', async () => {
    const {buildMonSpace} = await import('./prior');
    const entry = (ability: [string, number, number][], teammate: [string, number][]) => ({
      position: 40, move: [['Draco Meteor', 80, 1], ['Muddy Water', 60, 2], ['Protect', 50, 3]], held_item: [['Choice Scarf', 40, 1], ['Focus Sash', 30, 2]],
      ability, stat_alignment: [['Modest', 100, 'Sp. Atk', 'Attack', 1]], stat_points: [], teammate,
    }) as unknown as OfficialEntry;
    // As on 2 Dec, the first day of M-D: Commander on 44.7% of Droopy Tatsugiri, Dondozo its third teammate.
    const official = {season: 'M9', date: '02_12_2026', format: 'Doubles', pokemon: {
      'Tatsugiri-Droopy': entry([['Storm Drain', 55.3, 1], ['Commander', 44.7, 2]], [['Rillaboom', 1], ['Whimsicott', 2], ['Dondozo', 3]]),
      Dondozo: entry([['Unaware', 86.4, 1], ['Oblivious', 13.6, 2]], [['Tatsugiri', 1]]),
    }} as unknown as OfficialSnapshot;
    const fmt = fuse(info, data('structure-doubles.json') as Structure, official);
    const commander = (teammates: string[]) => {
      // Each forme has its own icon at team preview.
      const space = buildMonSpace(fmt, gen, 'Tatsugiri-Droopy', teammates, {items: [], abilities: [], moves: []});
      const droopy = space.formes.find(f => f.species === 'Tatsugiri-Droopy')!;
      return droopy.abilityP[droopy.abilities.indexOf('Commander')];
    };
    expect(commander(['Dondozo', 'Rillaboom', 'Whimsicott'])).toBeGreaterThan(0.9);
    expect(commander(['Rillaboom', 'Whimsicott', 'Incineroar'])).toBeLessThan(0.02);
    // On the board: their Tatsugiri beside a Dondozo.
    const b = createBattle(fmt, parseTeam('Incineroar\nAbility: Intimidate\n- Fake Out'), ['Tatsugiri-Droopy', 'Dondozo', 'Rillaboom', 'Whimsicott'], 'tatsu');
    const abilities = computeBeliefs(fmt, b).mons[0]!.abilities;
    expect(abilities.find(a => a.name === 'Commander')!.p).toBeGreaterThan(0.9);
    // Dondozo's own abilities aren't touched.
    const zozo = computeBeliefs(fmt, b).mons[1]!.abilities;
    expect(zozo.find(a => a.name === 'Unaware')!.p).toBeGreaterThan(0.8);
  });
});
