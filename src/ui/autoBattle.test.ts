import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {getGen} from '../data/dex';
import type {FormatInfo} from '../data/format';
import {fuse, type Structure} from '../data/fuse';
import {parseTeam} from '../data/paste';
import {createBattle} from '../engine/battle';
import type {Battle} from '../engine/types';
import type {IconGuess, KeptLook, OurLook, TypeMark, TypeName} from '../screen/preview';
import type {SavedTeam} from '../state/store';
import {allSpecies, toID} from '../data/dex';
import {
  addReading, broughtBy, broughtFrom, chooseTheirs, evidenceGuesses, formatFor, ourLooksToLearn, previewNameOf, previewUsageOf, sentOut, shownAs,
  speciesShownAs, teamFor, teamFromLooks, theirLooksToLearn, type Placed,
} from './autoBattle';

const data = (f: string) => JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../public/data', f), 'utf8'));
const formats = data('formats.json').formats as FormatInfo[];
const fmt = fuse(formats.find(f => f.id === 'champions-doubles')!, data('structure-doubles.json') as Structure, null);
const gen = getGen(0);

const guess = (name: string, cost: number, shiny = false): IconGuess => ({name, cost, shiny});
const same = (name: string) => name;

describe('their six from the icons', () => {
  it("each slot's best fit, near ties to the one the ladder uses more", () => {
    const usage: Record<string, number> = {Raichu: 1, Pikachu: 0.2, Sylveon: 0.8, Slurpuff: 0.001};
    const six = chooseTheirs([
      [guess('Pikachu', 0.40), guess('Raichu', 0.41)],
      [guess('Slurpuff', 0.30), guess('Sylveon', 0.60)],
    ], same, n => usage[n] ?? 0);
    // 0.01 of fit is less than Raichu's usage over Pikachu's makes up (but not by enough to be sure); 0.3 is more than
    // Sylveon's does.
    expect(six.map(t => t.name)).toEqual(['Raichu', 'Slurpuff']);
    expect(six[1]).toMatchObject({sure: true, alts: ['Sylveon']});
    expect(six[0].sure).toBe(false);
  });

  it('one team preview read as one: choosing counts most, standing by (the stage seen through) a quarter', () => {
    // 2 Dec, their sixth slot: choosing, then standing by three times (the reader tells only when its best changes).
    const choosing = [[guess('Charizard', 0.568), guess('Talonflame', 0.748), guess('Heatran', 1.758), guess('Pyroar', 2.37)]];
    const standing = [
      [[guess('Talonflame', 0.616, true), guess('Charizard', 0.706), guess('Heatran', 1.771, true), guess('Pyroar', 2.236)]],
      [[guess('Charizard', 0.627), guess('Talonflame', 0.712, true), guess('Heatran', 1.733), guess('Pyroar', 2.262)]],
      [[guess('Talonflame', 0.602, true), guess('Charizard', 0.735), guess('Heatran', 1.842, true), guess('Pyroar', 2.285)]],
    ];
    const name = (g: IconGuess[][]) => chooseTheirs(g, same, () => 1)[0].name;
    let ev = addReading(null, 'select', choosing);
    for (const r of standing) ev = addReading(ev, 'standby', r);
    // The last reading alone was Talonflame, and so were standing by's on average.
    expect(name(standing[2])).toBe('Talonflame');
    expect(name(evidenceGuesses(standing.reduce<ReturnType<typeof addReading> | null>((e, r) => addReading(e, 'standby', r), null)!))).toBe('Talonflame');
    expect(name(evidenceGuesses(ev))).toBe('Charizard');
    // A species one reading didn't list counts at that reading's worst.
    const missing = evidenceGuesses(addReading(addReading(null, 'select', [[guess('Gengar', 0.3), guess('Banette', 0.5)]]), 'select', [[guess('Mismagius', 0.2), guess('Gengar', 0.4)]]));
    expect(Object.fromEntries(missing[0].map(g => [g.name, +g.cost.toFixed(3)]))).toEqual({Gengar: 0.35, Banette: 0.45, Mismagius: 0.35});
    // Standing by sure of another, choosing barely: standing by can still put it right.
    const close = addReading(addReading(null, 'select', [[guess('Charizard', 0.70), guess('Talonflame', 0.72)]]), 'standby', [[guess('Talonflame', 0.40), guess('Charizard', 0.80)]]);
    expect(name(evidenceGuesses(close))).toBe('Talonflame');
  });

  it("a Pokémon new in the regulation, in no usage data yet, counts as a middling one, not one never used", () => {
    const usage = previewUsageOf({Charizard: 1, Inteleon: 0.015, Talonflame: 0.02, Garchomp: 0.5, Pelipper: 0.1});
    expect(usage('Charizard')).toBe(1);
    expect(usage('Dondozo')).toBe(0.1);
    expect(usage('Tatsugiri-Droopy')).toBe(0.1);
    // Not new, and not in the data: never used.
    expect(usage('Furfrou')).toBe(0);
    // Dondozo and a shiny Inteleon alike on looks (live, Inteleon was taken).
    expect(chooseTheirs([[guess('Inteleon', 0.43, true), guess('Dondozo', 0.432)]], same, usage)[0].name).toBe('Dondozo');
  });

  it('one of each species: the surer slot keeps it, the other takes its next', () => {
    const six = chooseTheirs([
      [guess('Gengar', 0.50), guess('Banette', 0.55)],
      [guess('Gengar', 0.20, true), guess('Mismagius', 0.90)],
    ], same, () => 1);
    expect(six.map(t => t.name)).toEqual(['Banette', 'Gengar']);
  });

  it('team-preview names: as the format lists them, a forme that only looks different as its species', () => {
    expect(previewNameOf(fmt, gen, 'Aegislash-Shield')).toBe('Aegislash');
    expect(previewNameOf(fmt, gen, 'Raichu')).toBe('Raichu');
    expect(previewNameOf(fmt, gen, 'Vivillon-Fancy')).toBe('Vivillon');
    expect(previewNameOf(fmt, gen, 'Maushold-Four')).toBe('Maushold');
    // Not Lycanroc (Midday) or Dusk: another Pokémon in all but name.
    expect(previewNameOf(fmt, gen, 'Lycanroc-Midnight')).toBe('Lycanroc-Midnight');
  });
});

describe('a battle whose team preview was missed', () => {
  const names = allSpecies(gen).filter(n => !/-(Mega|Gmax)/.test(n) && !gen.species.get(toID(n))?.baseSpecies);

  it('opens at the first "… sent out …!" with the ones it names (titles off; yours are "Go! …!")', () => {
    expect(sentOut('Nacson sent out Garchomp and Gholdengo!', names)).toEqual(['Garchomp', 'Gholdengo']);
    expect(sentOut('Zack sent out Sneasler the Rank Master and Charizard!', names)).toEqual(['Sneasler', 'Charizard']);
    expect(sentOut('Bobsponge sent out Gholdengo the Sociable!', names)).toEqual(['Gholdengo']);
    expect(sentOut('Go! Raichu and Espathra!', names)).toBeNull();
    expect(sentOut('You lost toNacson!', names)).toBeNull();
  });
});

describe('your side of team preview', () => {
  const team = (id: string, paste: string): SavedTeam => ({id, name: id, paste, sets: parseTeam(paste), updated: 0});
  const mine = team('rain', `Raichu @ Raichunite X
- Fake Out

Pelipper @ Focus Sash
- Hurricane

Archaludon @ Leftovers
- Electro Shot

Espathra @ Electric Seed
- Lumina Crash

Golisopod @ Golisopite
- First Impression

イダイ195 (Basculegion) @ Life Orb
- Last Respects`);
  const other = team('sun', `Charizard @ Charizardite Y
- Heat Wave

Venusaur @ Life Orb
- Sleep Powder

Raichu @ Focus Sash
- Fake Out`);
  const read = ['Raichu', 'Pelipper', 'Archaludon', 'Espathra', 'Golisopod', '191195'];

  it('the team whose names are on screen (a nickname in another alphabet unread), and which is which', () => {
    // The sixth's name unread: the one left over, and known to be (to learn its look from, it isn't).
    expect(teamFor([other, mine], read, gen)).toEqual({team: mine, order: [0, 1, 2, 3, 4, 5], named: [true, true, true, true, true, false]});
    // The game's order isn't the app's: the names say which is which.
    const shuffled = {...mine, sets: [mine.sets[3], mine.sets[5], mine.sets[0], mine.sets[1], mine.sets[2], mine.sets[4]]};
    expect(teamFor([shuffled], read, gen)?.order).toEqual([2, 3, 4, 0, 5, 1]);
    expect(teamFor([other], read, gen)).toBeNull();
  });

  it('a Mega or a regional forme by the name the game lists it by, its species', () => {
    const megas = team('megas', `Araquanid @ Leftovers
- Liquidation

Grimmsnarl @ Light Clay
- Reflect

Garchomp-Mega-Z @ Garchompite Z
- Dragon Pulse

Scovillain-Mega @ Scovillainite
- Rage Powder

Arcanine-Hisui @ Focus Sash
- Extreme Speed

Gholdengo @ Life Orb
- Make It Rain`);
    // Before, "Garchomp" and "Scovillain" matched neither Mega well enough, and the two were swapped.
    const shown = ['Grimmsnarl', 'Scovillain', 'Garchomp', 'Araquanid', 'Arcanine', 'Gholdengo'];
    expect(teamFor([megas], shown, gen)?.order).toEqual([1, 3, 2, 0, 4, 5]);
  });

  it('the four brought, from their numbers standing by', () => {
    expect(broughtFrom([2, 4, 3, 1, null, null], [0, 1, 2, 3, 4, 5])).toEqual([0, 1, 2, 3]);
    expect(broughtFrom([null, 1, 2, null, 4, 3], [2, 3, 4, 0, 5, 1])).toEqual([1, 3, 4, 5]);
  });

  it('the format from the header, else the one last played', () => {
    expect(formatFor('Ranked BattlesDouble Battle', formats, 'champions-singles')).toBe('champions-doubles');
    expect(formatFor('Ranked Battles Single Battle', formats, 'champions-doubles')).toBe('champions-singles');
    expect(formatFor('', formats, 'champions-singles')).toBe('champions-singles');
  });
});

describe('your six standing by, where no names are shown (28 Nov)', () => {
  const team = (id: string, paste: string): SavedTeam => ({id, name: id, paste, sets: parseTeam(paste), updated: 0});
  // Saved in this order; the game shows them otherwise (below).
  const round = team('round', `Arcanine-Hisui (F)
- Rock Slide

Indeedee
- Hyper Voice

Gardevoir-Mega
- Hyper Voice

Primarina
- Round

Gliscor
- Acrobatics

Kingambit
- Kowtow Cleave`);
  const other = team('water', `Grimmsnarl
- Reflect

Garchomp-Mega-Z
- Dragon Pulse

Milotic
- Scald

Gholdengo
- Make It Rain

Slowbro-Mega
- Body Press

Volcarona
- Overheat`);
  // The type symbols as the game colours them (a white glyph in each), the panel where there's none, the gender mark.
  const COLOUR: Partial<Record<TypeName, [number, number, number]>> = {
    Fire: [233, 41, 40], Rock: [175, 169, 129], Psychic: [239, 65, 118], Normal: [159, 161, 159], Fairy: [239, 122, 238],
    Water: [40, 128, 238], Ground: [143, 81, 32], Flying: [127, 184, 237], Dark: [80, 64, 64], Steel: [102, 162, 183],
  };
  const sym = (t: TypeName): TypeMark => ({rgb: COLOUR[t]!, white: 0.45});
  const panel: TypeMark = {rgb: [180, 197, 70], white: 0};
  const looks = (shown: [TypeName[], OurLook['gender']][]): OurLook[] =>
    shown.map(([types, gender]) => ({types: types.length === 1 ? [panel, sym(types[0])] : [sym(types[0]), sym(types[1])], gender}));
  // As on 28 Nov: Indeedee, Gliscor, Primarina, Gardevoir, Kingambit, Arcanine-Hisui (♀).
  const screen = looks([
    [['Psychic', 'Normal'], 'M'], [['Ground', 'Flying'], 'M'], [['Water', 'Fairy'], 'M'], [['Psychic', 'Fairy'], 'M'],
    [['Dark', 'Steel'], 'M'], [['Fire', 'Rock'], 'F'],
  ]);

  it('as team preview shows each: a Mega as its species, a regional forme as itself, a gender the set or species fixes', () => {
    const [arcanine, indeedee, gardevoir] = round.sets.map(s => shownAs(gen, s));
    expect(arcanine).toEqual({types: ['Fire', 'Rock'], gender: 'F'});
    expect(indeedee).toEqual({types: ['Psychic', 'Normal'], gender: 'M'});
    expect(gardevoir).toEqual({types: ['Psychic', 'Fairy'], gender: ''});
    expect(shownAs(gen, other.sets[3]).gender).toBe('N');
    expect(shownAs(gen, other.sets[1]).types).toEqual(['Dragon', 'Ground']);
  });

  it('the team the six are, and which is which, by their types and gender marks', () => {
    const found = teamFromLooks([other, round], screen, gen)!;
    expect(found.team).toBe(round);
    expect(found.order).toEqual([1, 4, 3, 2, 5, 0]);
    // Picked 1 3 4 2 - -: Indeedee, Gliscor, Primarina, Gardevoir. In the saved order those numbers named Arcanine
    // instead of Gliscor.
    expect(broughtBy([1, 3, 4, 2, null, null], {order: found.order, by: 'looks', near: found.near})).toEqual([1, 2, 3, 4]);
    expect(broughtFrom([1, 3, 4, 2, null, null], [0, 1, 2, 3, 4, 5])).toEqual([0, 1, 2, 3]);
  });

  it("no team saved fits: none taken (so nothing's taken as brought)", () => {
    expect(teamFromLooks([other], screen, gen)).toBeNull();
  });

  it("two the screen can't tell apart, one picked and one not: which were brought isn't known", () => {
    const placed = {order: [0, 1, 2, 3, 4, 5], by: 'looks' as const, near: [[0, 1, 2, 3, 4, 5], [0, 1, 2, 5, 4, 3]]};
    expect(broughtBy([1, 2, 3, 4, null, null], placed)).toBeUndefined();
    // Neither picked, or both: the same four either way.
    expect(broughtBy([1, 2, 3, null, 4, null], placed)).toEqual([0, 1, 2, 4]);
    expect(broughtBy([1, 2, null, 3, null, 4], placed)).toEqual([0, 1, 3, 5]);
  });
});

describe('looks learnt from the battles read (7 Dec)', () => {
  /** A type symbol of this colour (its white glyph in it), or none: the crimson panel. */
  const sym = (rgb: [number, number, number]): TypeMark => ({rgb, white: 0.4});
  const NONE: TypeMark = {rgb: [125, 5, 47], white: 0};
  const C = {
    Water: sym([40, 128, 237]), Dark: sym([77, 64, 63]), Ice: sym([80, 212, 241]), Ghost: sym([110, 77, 109]), Electric: sym([248, 194, 4]),
    Steel: sym([117, 161, 175]), Fire: sym([228, 41, 40]),
  };
  const look = (types: [TypeMark, TypeMark], gender: 'M' | 'F' | 'N', colours: string): KeptLook => ({colours, types, gender});
  const shown = (name: string) => speciesShownAs(fmt, gen, name);
  const TEAM = parseTeam(`Charizard @ Charizardite Y
- Heat Wave

Basculegion-F @ Choice Scarf
- Last Respects

Aegislash-Shield @ Leftovers
- King's Shield`);

  /** Their six as the battle ended up with them, and each slot's look at team preview (`colours`: a stand-in, its slot). */
  function battle(): Battle {
    const b = createBattle(fmt, TEAM, ['Torkoal', 'Regice', 'Basculegion', 'Rotom-Wash', 'Aegislash', 'Gholdengo'], 'x');
    return {
      ...b,
      oppLooks: [
        // A Greninja's slot that took a misread HP box's "Torkoal" (2 Dec): Water and Dark symbols, no Fire.
        look([C.Water, C.Dark], 'M', 'slot0'), look([NONE, C.Ice], 'N', 'slot1'),
        // ♀: not the Basculegion that's male only.
        look([C.Water, C.Ghost], 'F', 'slot2'), look([C.Electric, C.Water], 'N', 'slot3'), look([C.Steel, C.Ghost], 'M', 'slot4'),
        look([C.Steel, C.Ghost], 'N', 'slot5'),
      ],
    };
  }

  it('the species team preview shows by a name: a forme as its species, by the icon table\'s names', () => {
    expect(shown('Regice')).toEqual(['Regice']);
    expect(shown('Aegislash')).toContain('Aegislash-Shield');
    expect(shown('Aegislash').some(n => /Blade/.test(n))).toBe(false);
    expect(shown('Vivillon')).toEqual(expect.arrayContaining(['Vivillon', 'Vivillon-Fancy']));
  });

  it("theirs, each as the battle shows it, as the species it is if its type symbols and gender mark fit", () => {
    const b = battle();
    expect(theirLooksToLearn(b, gen, shown, [0, 1, 2, 3, 4]).map(l => [l.slot, l.name, l.colours])).toEqual([
      [1, 'Regice', 'slot1'], [3, 'Rotom-Wash', 'slot3'], ...shown('Aegislash').map(n => [4, n, 'slot4']),
    ]);
    // Only those shown so far: out now, sent out, named in what's logged.
    const out = {...b, live: {...b.live, active: {...b.live.active, opp: [1, 5]}}};
    expect(theirLooksToLearn(out, gen, shown).map(l => [l.slot, l.name])).toEqual([[1, 'Regice'], [5, 'Gholdengo']]);
    // A battle with no looks kept (team preview missed): nothing.
    expect(theirLooksToLearn({...out, oppLooks: undefined}, gen, shown)).toEqual([]);
  });

  it('ours, where our names said which of the team each place is: as its species before Mega Evolving', () => {
    const placed: Placed = {order: [2, 0, 1], by: 'names', named: [true, true, false]};
    const nameOf = (s: string) => previewNameOf(fmt, gen, s);
    const looks = ourLooksToLearn(['aegis', 'zard', 'fish'], placed, TEAM, gen, shown, nameOf);
    expect(looks.filter(l => l.slot === 1).map(l => l.name)).toEqual(['Charizard']);
    // Not its Blade forme, which only shows in battle.
    expect(looks.filter(l => l.slot === 0).map(l => l.name)).toEqual(['Aegislash-Shield']);
    // The place whose name wasn't read is the one left over, maybe not the one there: not learnt from.
    expect(looks.some(l => l.slot === 2)).toBe(false);
    // Known by types and gender marks standing by only (two alike can be swapped): nothing.
    expect(ourLooksToLearn(['aegis', 'zard', 'fish'], {order: [2, 0, 1], by: 'looks'}, TEAM, gen, shown, nameOf)).toEqual([]);
    // Basculegion-F as itself, not the male one.
    expect(ourLooksToLearn([null, 'fish'], {order: [0, 1], by: 'names', named: [true, true]}, TEAM, gen, shown, nameOf).map(l => l.name))
      .toEqual(['Basculegion-F']);
  });
});
