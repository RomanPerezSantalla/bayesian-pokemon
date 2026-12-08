import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {computeStats, getGen} from './dex';
import type {FormatInfo} from './format';
import {fuse, type Structure} from './fuse';
import type {OfficialEntry, OfficialSnapshot} from './official';

const data = (f: string) => JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../public/data', f), 'utf8'));
const info = (data('formats.json').formats as FormatInfo[]).find(f => f.id === 'champions-doubles')!;
const structure = data('structure-doubles.json') as Structure;
const gen = getGen(0);

/** Sneasler in the in-game Battle Data, Doubles, season M6 (2 Oct 2026): its alignments and spreads as listed. */
const SNEASLER: OfficialEntry = {
  position: 2,
  move: [['Fake Out', 80, 1], ['Close Combat', 75, 2], ['Dire Claw', 70, 3], ['Protect', 60, 4]],
  held_item: [['White Herb', 40, 1], ['Focus Sash', 30, 2]],
  ability: [['Unburden', 70, 1], ['Poison Touch', 30, 2]],
  stat_alignment: [
    ['Jolly', 54.5, 'spe', 'spa', 1], ['Adamant', 35.2, 'atk', 'spa', 2], ['Brave', 4.8, 'atk', 'spe', 3], ['Impish', 2.1, 'def', 'spa', 4],
    ['Careful', 1.4, 'spd', 'spa', 5], ['Lonely', 0.7, 'atk', 'def', 6], ['Naughty', 0.5, 'atk', 'spd', 7], ['Hasty', 0.4, 'spe', 'def', 8],
    ['Naive', 0.2, 'spe', 'spd', 9], ['Relaxed', 0.2, 'def', 'spe', 10],
  ],
  stat_points: [
    [34.7, 2, 32, 0, 0, 0, 32, 1], [6.3, 32, 32, 2, 0, 0, 0, 2], [5.9, 0, 32, 2, 0, 0, 32, 3], [4.0, 32, 32, 0, 0, 2, 0, 4],
    [3.9, 32, 32, 0, 0, 0, 2, 5], [3.8, 32, 32, 2, 0, 0, 0, 6], [3.8, 0, 32, 0, 0, 2, 32, 7], [3.1, 32, 32, 0, 2, 0, 0, 8],
    [2.3, 2, 32, 2, 0, 0, 32, 9], [2.2, 0, 32, 0, 0, 2, 32, 10],
  ],
  teammate: [],
};

/** A generic Charizard listing as the in-game Battle Data has them: mostly Mega Y, a few Mega X. */
const CHARIZARD: OfficialEntry = {
  position: 20,
  move: [
    ['Heat Wave', 99, 1], ['Protect', 95, 2], ['Weather Ball', 85, 3], ['Solar Beam', 50, 4], ['Scorching Sands', 30, 5],
    ['Overheat', 15, 6], ['Air Slash', 10, 7], ['Tailwind', 8, 8], ['Focus Blast', 5, 9], ['Will-O-Wisp', 3, 10],
  ],
  held_item: [['Charizardite Y', 94, 1], ['Focus Sash', 2, 2], ['Choice Specs', 1.5, 3], ['Charizardite X', 1.3, 4], ['Life Orb', 1, 5]],
  ability: [['Solar Power', 60, 1], ['Blaze', 40, 2]],
  stat_alignment: [['Timid', 50, 'spe', 'atk', 1], ['Modest', 45, 'spa', 'atk', 2], ['Bold', 3, 'def', 'atk', 3], ['Adamant', 1, 'atk', 'spa', 4]],
  stat_points: [[40, 2, 0, 0, 32, 0, 32, 1], [20, 32, 0, 0, 32, 0, 2, 2], [10, 32, 0, 2, 32, 0, 0, 3]],
  teammate: [],
};

/** A generic Conkeldurr listing, a stray Charizardite Y among its items (as one was on 5 Dec, 0.1%). */
const CONKELDURR: OfficialEntry = {
  position: 60,
  move: [
    ['Drain Punch', 90, 1], ['Mach Punch', 85, 2], ['Thunder Punch', 75, 3], ['Knock Off', 60, 4], ['Protect', 30, 5],
    ['Ice Punch', 15, 6], ['Detect', 10, 7], ['Close Combat', 8, 8], ['Wide Guard', 5, 9], ['Rock Slide', 3, 10],
  ],
  held_item: [['Flame Orb', 70, 1], ['Assault Vest', 20, 2], ['Charizardite Y', 0.1, 3]],
  ability: [['Guts', 90, 1], ['Iron Fist', 10, 2]],
  stat_alignment: [['Brave', 80, 'atk', 'spe', 1], ['Adamant', 20, 'atk', 'spa', 2]],
  stat_points: [[60, 32, 32, 2, 0, 0, 0, 1]],
  teammate: [],
};

describe('Megas from the stones a species holds', () => {
  // Conkeldurr last: a Mega made of its listing would be the one that stands.
  const official: OfficialSnapshot = {season: 'M-D', date: '05_12_2026', format: 'Doubles', pokemon: {Charizard: CHARIZARD, Conkeldurr: CONKELDURR}};
  const out = fuse(info, structure, official);
  const moves = (forme: string) => new Map(out.species[forme].moves);

  it("only its own: another's is just an item (a Conkeldurr's Charizardite Y doesn't write its moves over Mega Charizard Y's)", () => {
    expect(out.preview.Conkeldurr).toEqual(['Conkeldurr']);
    expect(moves('Charizard-Mega-Y').get('Heat Wave')).toBeGreaterThan(0.9);
    expect(moves('Charizard-Mega-Y').has('Drain Punch')).toBe(false);
    expect(moves('Charizard-Mega-Y').has('Thunder Punch')).toBe(false);
  });

  it("not a regional forme's (an Alolan Raichu with Raichunite X is just an Alolan Raichu)", () => {
    const raichu: OfficialEntry = {...CONKELDURR, move: [['Fake Out', 90, 1], ['Thunderbolt', 80, 2], ['Psychic', 60, 3]], held_item: [['Raichunite X', 5, 1], ['Focus Sash', 60, 2]], ability: [['Surge Surfer', 100, 1]]};
    const alola = fuse(info, structure, {...official, pokemon: {'Raichu-Alola': raichu}});
    expect(alola.preview['Raichu-Alola']).toEqual(['Raichu-Alola']);
    expect(alola.species['Raichu-Mega-X']?.moves.some(([m]) => m === 'Psychic')).toBeFalsy();
  });

  it("one under half its species fights as its own (Mega Charizard X: physical, Dragon Claw), not as the listing's whole", () => {
    const x = out.species['Charizard-Mega-X'];
    expect(x.weight).toBeLessThan(0.05 * out.species['Charizard-Mega-Y'].weight);
    expect(moves('Charizard-Mega-X').get('Dragon Claw')).toBeGreaterThan(0.5);
    expect(moves('Charizard-Mega-X').get('Weather Ball') ?? 0).toBeLessThan(0.1);
    // Its spreads and alignments too: Attack, not the listing's Special Attack.
    expect(x.spreads[0][1][1]).toBe(32);
    expect(x.spreads[0][1][3]).toBe(0);
    expect(['Adamant', 'Jolly']).toContain(x.natures[0][0]);
    // The likelier one keeps the listing's.
    expect(moves('Charizard-Mega-Y').get('Weather Ball')).toBeGreaterThan(0.5);
    expect(out.species['Charizard-Mega-Y'].spreads[0][1][3]).toBe(32);
  });
});

describe('alignments and spreads from the in-game data, which lists them apart', () => {
  const official: OfficialSnapshot = {season: 'M6', date: '02_10_2026', format: 'Doubles', pokemon: {Sneasler: SNEASLER}};
  const spreads = fuse(info, structure, official).species.Sneasler.spreads;
  const head = spreads.reduce((s, [, , p]) => s + p, 0);
  const share = (keep: (nature: string, sp: number[]) => boolean) => spreads.filter(([n, sp]) => keep(n, sp)).reduce((s, [, , p]) => s + p, 0) / head;

  it('over all its spreads, each alignment at its in-game share', () => {
    expect(share(n => n === 'Jolly')).toBeCloseTo(0.545, 1);
    expect(share(n => n === 'Adamant')).toBeCloseTo(0.352, 1);
  });

  it("the Jollies on the spreads that invest in Speed: a Timid Mega Raichu X (178) is slower than most Sneasler", () => {
    const speed = (n: string, sp: number[]) => computeStats(gen, 'Sneasler', n, sp, 50)[5];
    // Jolly with 32 Speed is 189; Adamant with it, 172.
    expect(speed('Jolly', [2, 32, 0, 0, 0, 32])).toBe(189);
    expect(share((n, sp) => speed(n, sp) > 178)).toBeGreaterThan(0.5);
  });
});
