// Spreads, items and moves paired (8 Dec): a Choice Scarf goes on a spread with Speed in it, and the team sheets of
// Showdown's replays say which natures and moves go with which item. The in-game shares of each stay as they are.
import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {getGen, toID} from '../data/dex';
import type {FormatInfo, SheetTable} from '../data/format';
import {fuse, type Structure} from '../data/fuse';
import type {OfficialEntry, OfficialSnapshot} from '../data/official';
import {inclusion, itemFactors, moveItemFactor} from './moveset';
import {buildMoveModel} from './moveset';
import {buildMonSpace, type MonSpace} from './prior';

const data = (f: string) => JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../public/data', f), 'utf8'));
const info = (data('formats.json').formats as FormatInfo[]).find(f => f.id === 'champions-doubles')!;
const structure = data('structure-doubles.json') as Structure;
const gen = getGen(0);

const ranked = <T extends unknown[]>(xs: T[]) => xs.map((x, r) => [...x, r + 1]);
/** In-game Battle Data for one Pokémon, as the game lists it. */
function entry(e: {items: [string, number][]; natures: [string, number, string, string][]; spreads: number[][]; moves: [string, number][]}): OfficialEntry {
  return {
    position: 1,
    move: ranked(e.moves) as OfficialEntry['move'],
    held_item: ranked(e.items) as OfficialEntry['held_item'],
    ability: [],
    stat_alignment: ranked(e.natures) as OfficialEntry['stat_alignment'],
    stat_points: e.spreads.map((s, r) => [...s, r + 1]),
    teammate: [],
  };
}
const official = (pokemon: Record<string, OfficialEntry>): OfficialSnapshot => ({season: 'T', date: '01_01_2026', format: 'Doubles', pokemon});

/** The prior's mass where `where` holds, over the base forme's hypotheses. */
function mass(space: MonSpace, where: (s: {item: string; nature: string; spe: number}) => boolean) {
  let m = 0;
  let total = 0;
  for (let h = 0; h < space.n; h++) {
    const f = space.formes[space.f[h]];
    const p = Math.exp(space.logPrior[h]);
    total += p;
    const sp = f.spreads[space.s[h]];
    if (where({item: f.items[space.i[h]], nature: sp.nature, spe: sp.evs[5]})) m += p;
  }
  return m / total;
}

const NONE = {items: [], abilities: [], moves: []};

describe('a Choice Scarf goes with Speed (no team sheets needed)', () => {
  // Made up: four in ten fast, the rest bulky with no Speed; three in ten hold a Scarf.
  const fmt = fuse(info, structure, official({
    Vanilluxe: entry({
      items: [['Choice Scarf', 30], ['Never-Melt Ice', 40], ['Light Clay', 30]],
      natures: [['Timid', 40, 'Speed', 'Attack'], ['Modest', 30, 'Sp. Atk', 'Attack'], ['Quiet', 30, 'Sp. Atk', 'Speed']],
      spreads: [[40, 2, 0, 0, 32, 0, 32], [60, 32, 0, 0, 32, 2, 0]],
      moves: [['Blizzard', 90], ['Icy Wind', 80], ['Freeze-Dry', 70], ['Protect', 60], ['Aurora Veil', 50]],
    }),
  }));
  const space = buildMonSpace(fmt, gen, 'Vanilluxe', [], NONE);
  const scarf = mass(space, s => s.item === 'Choice Scarf');
  const fast = mass(space, s => s.spe >= 24);

  it('a Scarf is on a fast spread, where independence had it on one only as often as any spread is fast', () => {
    expect(fast).toBeLessThan(0.5);
    expect(mass(space, s => s.item === 'Choice Scarf' && s.spe >= 24) / scarf).toBeGreaterThan(0.9);
    // Not on a spread that lowers Speed (Quiet: Trick Room).
    expect(mass(space, s => s.item === 'Choice Scarf' && s.nature === 'Quiet') / scarf).toBeLessThan(0.02);
  });

  it('the in-game shares stand: as many Scarves, as many fast spreads, as before', () => {
    const f = space.formes[0];
    expect(scarf).toBeCloseTo(f.itemP[f.items.indexOf('Choice Scarf')], 6);
    const all = f.spreadP.reduce((a, b) => a + b, 0);
    expect(fast).toBeCloseTo(f.spreads.reduce((t, s, i) => t + (s.evs[5] >= 24 ? f.spreadP[i] : 0), 0) / all, 6);
  });
});

describe('the team sheets pair natures and moves with items', () => {
  // Made-up sheets: Scarf sets mostly Adamant, Life Orb sets mostly Jolly; Scarf sets all carry Stomping Tantrum, half
  // the Life Orb ones do.
  const sheets: SheetTable = {
    source: {formats: [], battles: 100, sheets: 200, sets: 100, ids: [1, 2]},
    species: {
      Garchomp: {
        n: 100,
        natures: [['Jolly', 60], ['Adamant', 40]],
        moves: [['Stomping Tantrum', 70], ['Dragon Claw', 90], ['Rock Slide', 80], ['Protect', 55]],
        items: [
          ['Choice Scarf', 40, [['Adamant', 32], ['Jolly', 8]], [['Stomping Tantrum', 40], ['Dragon Claw', 38], ['Rock Slide', 39]]],
          ['Life Orb', 60, [['Jolly', 52], ['Adamant', 8]], [['Stomping Tantrum', 30], ['Dragon Claw', 52], ['Rock Slide', 41], ['Protect', 55]]],
        ],
      },
    },
  };
  const garchomp = entry({
    items: [['Choice Scarf', 40], ['Life Orb', 60]],
    natures: [['Jolly', 60, 'Speed', 'Sp. Atk'], ['Adamant', 40, 'Attack', 'Sp. Atk']],
    spreads: [[100, 2, 32, 0, 0, 0, 32]],
    moves: [['Dragon Claw', 90], ['Rock Slide', 80], ['Stomping Tantrum', 70], ['Protect', 55], ['Earthquake', 40]],
  });
  const fmt = fuse(info, structure, official({Garchomp: garchomp}), sheets);
  const plain = fuse(info, structure, official({Garchomp: garchomp}));
  const space = buildMonSpace(fmt, gen, 'Garchomp', [], NONE);

  it('a Scarf Garchomp is Adamant more often than Garchomp is; a Life Orb one, Jolly', () => {
    const adamant = mass(space, s => s.nature === 'Adamant');
    const scarf = mass(space, s => s.item === 'Choice Scarf');
    const lifeOrb = mass(space, s => s.item === 'Life Orb');
    expect(mass(space, s => s.item === 'Choice Scarf' && s.nature === 'Adamant') / scarf).toBeGreaterThan(adamant + 0.2);
    expect(mass(space, s => s.item === 'Life Orb' && s.nature === 'Jolly') / lifeOrb).toBeGreaterThan(1 - adamant + 0.1);
    // As many Adamant and as many Scarves as without the sheets.
    const before = buildMonSpace(plain, gen, 'Garchomp', [], NONE);
    expect(adamant).toBeCloseTo(mass(before, s => s.nature === 'Adamant'), 6);
    expect(scarf).toBeCloseTo(mass(before, s => s.item === 'Choice Scarf'), 6);
  });

  it("a move's odds tilt toward the items it's on, and all items together still give its in-game share", () => {
    const f = space.formes[0];
    const {moves} = f;
    const m = moves.ids.indexOf(toID('Stomping Tantrum'));
    expect(itemFactors(moves, 'Choice Scarf')[m]).toBeGreaterThan(1);
    expect(itemFactors(moves, 'Life Orb')[m]).toBeLessThan(1);
    // The rules stand where they say anything: Protect on a Choice item.
    expect(itemFactors(moves, 'Choice Scarf')[moves.ids.indexOf('protect')]).toBe(moveItemFactor('Choice Scarf', 'protect', true));
    let share = 0;
    f.items.forEach((item, i) => (share += f.itemP[i] * inclusion(moves.w.map((x, k) => x * itemFactors(moves, item)[k]), moves.k)[m]));
    // As near as the refit gets (it always was approximate: some shares can't be met exactly under the rules).
    expect(Math.abs(share - 0.7)).toBeLessThan(0.01);
  });
});

describe('Fake Out on a Choice item (8 Dec)', () => {
  it('as good as never: locked into it, it fails from the second turn on', () => {
    expect(moveItemFactor('Choice Band', 'fakeout', false)).toBeLessThan(0.05);
    expect(moveItemFactor('Life Orb', 'fakeout', false)).toBe(1);
    const model = buildMoveModel([['Fake Out', 0.6], ['Wood Hammer', 0.9]], () => false);
    expect(itemFactors(model, 'Choice Band')[0]).toBeLessThan(0.05);
  });
});
