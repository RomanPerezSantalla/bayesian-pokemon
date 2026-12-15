// The spreads past the in-game ten (9 Dec): sampled stat by stat from the in-game shares, and weighted so that the whole
// prior keeps those shares. Drawn unweighted, the spreads thrown away for going over the budget were mostly the
// invested ones and the points left over went to HP first: the prior came out slower, and with more HP, than the data.
import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {getGen} from '../data/dex';
import type {FormatInfo} from '../data/format';
import {fuse, type Structure} from '../data/fuse';
import type {OfficialEntry, OfficialSnapshot} from '../data/official';
import {buildMonSpace, type MonSpace} from './prior';

const data = (f: string) => JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../public/data', f), 'utf8'));
const info = (data('formats.json').formats as FormatInfo[]).find(f => f.id === 'champions-doubles')!;
const structure = data('structure-doubles.json') as Structure;
const gen = getGen(0);

const ranked = <T extends unknown[]>(xs: T[]) => xs.map((x, r) => [...x, r + 1]);
/** The prior's share of spreads with this stat at `min` or more. */
function share(space: MonSpace, stat: number, min: number) {
  let m = 0;
  let total = 0;
  for (let h = 0; h < space.n; h++) {
    const p = Math.exp(space.logPrior[h]);
    total += p;
    if (space.formes[space.f[h]].spreads[space.s[h]].evs[stat] >= min) m += p;
  }
  return m / total;
}

describe('the spreads past the in-game ten keep the in-game shares of each stat', () => {
  // Made up: the ten listed cover 40% of it; three in ten of those are fast, the rest bulky with no Speed. No Choice
  // Scarf, which would lean it fast by itself.
  const entry: OfficialEntry = {
    position: 1,
    move: ranked([['Earthquake', 90], ['Iron Head', 80], ['Rock Slide', 70], ['Protect', 60]]) as OfficialEntry['move'],
    held_item: ranked([['Life Orb', 50], ['Focus Sash', 30], ['Assault Vest', 20]]) as OfficialEntry['held_item'],
    ability: [],
    stat_alignment: ranked([['Adamant', 60, 'Attack', 'Sp. Atk'], ['Jolly', 40, 'Speed', 'Sp. Atk']]) as OfficialEntry['stat_alignment'],
    stat_points: [
      [12, 2, 32, 0, 0, 0, 32], [9, 32, 32, 2, 0, 0, 0], [7, 32, 32, 0, 0, 2, 0],
      [5, 2, 32, 0, 0, 32, 0], [4, 18, 32, 0, 0, 0, 16], [3, 32, 16, 0, 0, 0, 18],
    ].map((s, r) => [...s, r + 1]),
    teammate: [],
  };
  const official: OfficialSnapshot = {season: 'T', date: '01_01_2026', format: 'Doubles', pokemon: {Excadrill: entry}};
  const fmt = fuse(info, structure, official);
  const space = buildMonSpace(fmt, gen, 'Excadrill', [], {items: [], abilities: [], moves: []});
  /** The in-game share (as smoothed for the tail) of this stat at `min` or more. */
  const inGame = (stat: number, min: number) => {
    const m = fmt.species.Excadrill.statMarginals[stat];
    return m.filter(([v]) => v >= min).reduce((s, [, p]) => s + p, 0) / m.reduce((s, [, p]) => s + p, 0);
  };

  it('as many fast spreads as the data has: those with HP maxed too were the ones thrown away', () => {
    expect(inGame(5, 24)).toBeGreaterThan(0.25);
    expect(Math.abs(share(space, 5, 24) - inGame(5, 24))).toBeLessThan(0.03);
  });

  it('and its other stats as the data has them', () => {
    for (const stat of [0, 1, 4]) expect(Math.abs(share(space, stat, 24) - inGame(stat, 24))).toBeLessThan(0.05);
  });
});

describe('slow bulky spreads are among the generic ones (15 Dec)', () => {
  // With no balanced bulky spread on a Speed-lowering nature, an Iron Ball was all that explained one moving last.
  it('each bulky template has one below a neutral one with no Speed', () => {
    const space = buildMonSpace(fuse(info, structure, null), gen, 'Rillaboom', [], {items: [], abilities: [], moves: []});
    const forme = space.formes[0];
    const spe = forme.stats.map(x => x[5]);
    const generic = forme.spreads.map((x, i) => ({...x, spe: spe[i], kind: forme.spreadKind[i]})).filter(x => x.kind === 'generic' && x.evs[0] === 32 && x.evs[5] <= 2);
    const neutral = Math.min(...generic.filter(x => ['Bold', 'Calm', 'Modest', 'Adamant', 'Careful', 'Impish'].includes(x.nature)).map(x => x.spe));
    const slow = generic.filter(x => x.spe < neutral);
    // Bulk both ways, physical and special attackers, and both defensive natures.
    expect(slow.filter(x => x.evs[2] >= 9 && x.evs[4] >= 9).map(x => x.nature).sort()).toEqual(['Brave', 'Quiet', 'Relaxed', 'Sassy']);
  });
});
