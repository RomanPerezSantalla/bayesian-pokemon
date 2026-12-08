import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {getGen} from '../data/dex';
import type {FormatInfo} from '../data/format';
import {fuse, type Structure} from '../data/fuse';
import {parseTeam} from '../data/paste';
import {createBattle} from './battle';
import {comboMemo, counterSetter, oneKO, pairKey, settersOf, twoKO} from './combo';
import {computeBeliefs} from './posterior';
import type {ViewHit, ViewRolls} from './predict';

const gen = getGen(0);
const data = (f: string) => JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../public/data', f), 'utf8'));
const info = (data('formats.json').formats as FormatInfo[]).find(f => f.id === 'champions-doubles')!;
const fmt = fuse(info, data('structure-doubles.json') as Structure, null);

/** A hit of so much damage for sure (`without`: its damage once a berry is gone). */
const hit = (d: number, more: Partial<ViewHit> & {bare?: number} = {}): ViewHit => ({
  dist: new Map([[d, 1]]), type: 'Normal', eff: 1, once: true, breaks: false, without: () => new Map([[more.bare ?? d, 1]]), ...more,
});
const view = (maxHP: number, item = '', ability = ''): ViewRolls => ({w: 1, maxHP, item, ability, hits: []});

describe('two hits on one hypothesis', () => {
  it('a Sitrus Berry heals a quarter between them, once the first leaves half or less', () => {
    expect(twoKO(view(200), hit(110), hit(100))).toBe(1);
    // 200 - 110 = 90, healed 50 to 140: 100 doesn't KO, either way round.
    expect(twoKO(view(200, 'Sitrus Berry'), hit(110), hit(100))).toBe(0);
    expect(twoKO(view(200, 'Sitrus Berry'), hit(100), hit(110))).toBe(0);
    // Left above half, it isn't eaten: 60 + 150 KOs.
    expect(twoKO(view(200, 'Sitrus Berry'), hit(60), hit(150))).toBe(1);
  });

  it('a Focus Sash or Sturdy holds against one hit from full HP, not two, nor one of several hits', () => {
    expect(oneKO(view(200, 'Focus Sash'), hit(250))).toBe(0);
    expect(twoKO(view(200, 'Focus Sash'), hit(250), hit(5))).toBe(1);
    expect(oneKO(view(200, 'Focus Sash'), hit(250, {once: false}))).toBe(1);
    expect(oneKO(view(200, '', 'Sturdy'), hit(250))).toBe(0);
    expect(oneKO(view(200, '', 'Sturdy'), hit(250, {breaks: true}))).toBe(1);
    // A first hit that does nothing (immune) leaves it at full: the Sash holds against the second.
    expect(twoKO(view(200, 'Focus Sash'), hit(0, {eff: 0}), hit(250))).toBe(0);
  });

  it('Disguise takes the first hit whole, for an eighth of its HP (not through Mold Breaker)', () => {
    expect(oneKO(view(160, '', 'Disguise'), hit(300))).toBe(0);
    // 160 - 20 = 140 left: 145 KOs, 130 doesn't.
    expect(twoKO(view(160, '', 'Disguise'), hit(50), hit(145))).toBe(1);
    expect(twoKO(view(160, '', 'Disguise'), hit(50), hit(130))).toBe(0);
    expect(oneKO(view(160, '', 'Disguise'), hit(300, {breaks: true}))).toBe(1);
  });

  it('a resist berry halves only the first hit of its type', () => {
    const dark = (d: number, bare: number) => hit(d, {type: 'Dark', eff: 2, bare});
    // The first halved (the calc's 60 of 120), the second not: 60 + 120 < 200, 60 + 150 KOs.
    expect(twoKO(view(200, 'Colbur Berry'), dark(60, 120), dark(60, 120))).toBe(0);
    expect(twoKO(view(200, 'Colbur Berry'), dark(60, 120), dark(75, 150))).toBe(1);
    // A first hit of another type leaves the berry for the second.
    expect(twoKO(view(200, 'Colbur Berry'), hit(100), dark(75, 150))).toBe(0);
  });

  it('Weakness Policy raises Attack and Sp. Atk, not its defences: the second hit lands in full', () => {
    // (7 Dec: it had been taken to raise its defences by two, the second hit then too weak to KO.)
    expect(twoKO(view(200, 'Weakness Policy'), hit(80, {eff: 2}), hit(130))).toBe(1);
    expect(twoKO(view(200, 'Weakness Policy'), hit(80), hit(130))).toBe(1);
  });

  it('rolls: the chance over both', () => {
    const half = (lo: number, hi: number): ViewHit => ({...hit(lo), dist: new Map([[lo, 0.5], [hi, 0.5]])});
    // 90 or 110, then 90 or 110, into 200: only 110 + 110 and the mixed pairs reach 200.
    expect(twoKO(view(200), half(90, 110), half(90, 110))).toBeCloseTo(0.75);
  });
});

// Generic sets.
const TEAM = parseTeam(`Kingambit @ Choice Band
Ability: Defiant
EVs: 32 Atk / 32 Spe
Adamant Nature
- Iron Head
- Kowtow Cleave
- Sucker Punch
- Protect

Gengar @ Focus Sash
Ability: Cursed Body
EVs: 32 SpA / 32 Spe
Timid Nature
- Sludge Bomb
- Shadow Ball
- Protect
- Haze

Rillaboom @ Assault Vest
Ability: Grassy Surge
EVs: 32 HP / 32 Atk
Adamant Nature
- Fake Out
- Wood Hammer
- Grassy Glide
- U-turn

Garchomp @ Life Orb
Ability: Rough Skin
EVs: 32 Atk / 32 Spe
Jolly Nature
- Earthquake
- Rock Slide
- Dragon Claw
- Protect`);
const KINGAMBIT = 0;
const GENGAR = 1;
const RILLABOOM = 2;
const GARCHOMP = 3;

function plansFor(six: string[], setter: number, partner: number) {
  const battle = createBattle(fmt, TEAM, six, 'test');
  const res = computeBeliefs(fmt, battle);
  return {plans: counterSetter(fmt, gen, battle, res.mons, setter, partner, comboMemo()), beliefs: res.mons};
}

describe('two of yours against a setter and its partner', () => {
  it("the setters: Trick Room on enough of their sets", () => {
    const battle = createBattle(fmt, TEAM, ['Hatterene', 'Indeedee-F', 'Incineroar', 'Farigiraf', 'Garchomp', 'Kingambit'], 'test');
    expect(settersOf(computeBeliefs(fmt, battle).mons)).toEqual(expect.arrayContaining([0, 3]));
  });

  it("its partner's Fake Out leaves one of yours to KO it alone; one immune to it can't be stopped that way", () => {
    // Hatterene beside Incineroar (Fake Out on nearly every set).
    const {plans} = plansFor(['Hatterene', 'Incineroar', 'Torkoal', 'Ursaluna', 'Amoonguss', 'Mimikyu'], 0, 1);
    const p = plans[pairKey(KINGAMBIT, GENGAR)];
    expect(p.free).toBeGreaterThan(0.9);
    expect(p.threat?.move).toBe('Fake Out');
    // Gengar is a Ghost: the Fake Out goes for Kingambit, and Gengar's Sludge Bomb alone seldom KOs.
    expect(p.threat?.on).toBe(KINGAMBIT);
    expect(p.ko).toBeLessThan(p.free);
  });

  it('Follow Me draws single-target hits; a Fake Out at the partner first stops it, the other hitting alone', () => {
    // Hatterene beside Clefable (Follow Me): Rillaboom's Fake Out at Clefable goes before it (+3 to +2), and Kingambit's
    // Iron Head alone takes Hatterene (super effective, Choice Band) unless its Focus Sash holds.
    const {plans} = plansFor(['Hatterene', 'Clefable', 'Torkoal', 'Ursaluna', 'Amoonguss', 'Mimikyu'], 0, 1);
    const p = plans[pairKey(KINGAMBIT, RILLABOOM)];
    expect(p.atPartner).toBe(RILLABOOM);
    expect(p.moves).toEqual(['Iron Head', 'Fake Out']);
    expect(p.ko).toBeGreaterThan(0.5);
  });

  it("in Psychic Terrain a Fake Out can't reach one on the ground: theirs at yours, yours at theirs", () => {
    // Your Indeedee-F's terrain: Incineroar's Fake Out can't flinch Kingambit or it, and Rillaboom's can't stop Clefable.
    const team = parseTeam(`Kingambit @ Choice Band
Ability: Defiant
EVs: 32 Atk / 32 Spe
Adamant Nature
- Iron Head
- Kowtow Cleave

Indeedee-F @ Psychic Seed
Ability: Psychic Surge
EVs: 32 HP / 32 SpA
Modest Nature
- Expanding Force
- Follow Me

Rillaboom @ Assault Vest
Ability: Grassy Surge
EVs: 32 HP / 32 Atk
Adamant Nature
- Fake Out
- Wood Hammer`);
    const six = ['Hatterene', 'Incineroar', 'Clefable', 'Ursaluna', 'Amoonguss', 'Mimikyu'];
    const battle = createBattle(fmt, team, six, 'test');
    const res = computeBeliefs(fmt, battle);
    const memo = comboMemo();
    const beside = (partner: number) => counterSetter(fmt, gen, battle, res.mons, 0, partner, memo)[pairKey(0, 1)];
    const fakeOut = beside(1);
    expect(fakeOut.threat).toBeUndefined();
    expect(fakeOut.ko).toBeCloseTo(fakeOut.free);
    // Without the terrain (Rillaboom's instead), Incineroar's Fake Out stops one of the two.
    expect(counterSetter(fmt, gen, battle, res.mons, 0, 1, memo)[pairKey(0, 2)].threat?.move).toBe('Fake Out');
    // Clefable's Follow Me: Rillaboom's Fake Out at it is no use in Psychic Terrain, so it's no plan there.
    expect(counterSetter(fmt, gen, battle, res.mons, 0, 2, memo)[pairKey(1, 2)].atPartner).toBeUndefined();
    expect(counterSetter(fmt, gen, battle, res.mons, 0, 2, memo)[pairKey(0, 2)].atPartner).toBe(2);
  });

  it("Armor Tail keeps priority off the setter: Grassy Glide and Fake Out aren't in its plans", () => {
    const {plans} = plansFor(['Farigiraf', 'Torkoal', 'Ursaluna', 'Amoonguss', 'Mimikyu', 'Hatterene'], 0, 3);
    for (const p of Object.values(plans)) {
      for (const m of p.moves) expect(['Grassy Glide', 'Fake Out', 'Sucker Punch']).not.toContain(m);
    }
    expect(plans[pairKey(GENGAR, GARCHOMP)]).toBeDefined();
  });
});
