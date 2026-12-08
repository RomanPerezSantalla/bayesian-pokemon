import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {getGen} from '../../data/dex';
import type {FormatInfo} from '../../data/format';
import {fuse, type Structure} from '../../data/fuse';
import {parseTeam, type PokemonSet} from '../../data/paste';
import {createBattle} from '../../engine/battle';
import {comboMemo, counterSetter, settersOf, type ComboPlan, type PairPlans} from '../../engine/combo';
import {pairKey} from '../../engine/comboKey';
import type {PairOdds} from '../../engine/leads';
import {computeBeliefs} from '../../engine/posterior';
import type {TrickRoomCounters} from '../../engine/worker';
import {partnersOf, trickRoomLines} from './trickRoom';

const SIX = ['Hatterene', 'Incineroar', 'Clefable', 'Torkoal', 'Ursaluna', 'Amoonguss'];
const HATTERENE = 0;
const INCINEROAR = 1;
const CLEFABLE = 2;
const TEAM = ['Kingambit', 'Gengar', 'Rillaboom', 'Garchomp'].map(species => ({species, moves: []}) as unknown as PokemonSet);
const KINGAMBIT = 0;
const GENGAR = 1;
const RILLABOOM = 2;
const GARCHOMP = 3;

/** A plan of two of yours (the moves at the setter; `atPartner`: that one's Fake Out at the partner). */
const plan = (mine: [number, number], moves: [string, string], ko: number, more: Partial<ComboPlan> = {}): ComboPlan => ({mine, moves, free: ko, ko, ...more});
const plans = (...xs: ComboPlan[]): PairPlans => Object.fromEntries(xs.map(p => [pairKey(...p.mine), p]));
const counters = (beside: Record<number, PairPlans>, pending: number[] = []): TrickRoomCounters => ({
  type: 'trickRoom', reqId: 1, six: SIX, team: TEAM.map(s => s.species), setters: {[HATTERENE]: beside}, pending, ms: 0,
});
/** The leads' pairs: Hatterene beside Incineroar most, Clefable next; the rest of the six seldom. */
function odds(): PairOdds[] {
  const out: PairOdds[] = [];
  for (let a = 0; a < 6; a++) {
    for (let b = a + 1; b < 6; b++) {
      const p = a === HATTERENE && b === INCINEROAR ? 0.3 : a === HATTERENE && b === CLEFABLE ? 0.15 : 0.55 / 13;
      out.push({pair: [SIX[a], SIX[b]], p});
    }
  }
  return out;
}
const ALL = [0, 1, 2, 3];

describe("Trick Room's counter in words", () => {
  it("weighs its partners by how often each leads beside it", () => {
    const w = partnersOf(SIX, HATTERENE, odds());
    expect([...w.values()].reduce((t, x) => t + x, 0)).toBeCloseTo(1);
    expect(w.get(INCINEROAR)! / w.get(CLEFABLE)!).toBeCloseTo(2);
    // Without the leads table, alike.
    expect(partnersOf(SIX, HATTERENE, null).get(CLEFABLE)).toBeCloseTo(0.2);
  });

  it('leads the best two of yours in case it leads, with how they do it and the partner to watch', () => {
    const beside: Record<number, PairPlans> = {};
    for (const p of [1, 2, 3, 4, 5]) {
      beside[p] = plans(
        plan([KINGAMBIT, GENGAR], ['Iron Head', 'Sludge Bomb'], 0.9),
        plan([KINGAMBIT, GARCHOMP], ['Iron Head', 'Rock Slide'], 0.7),
      );
    }
    // Beside Incineroar its Fake Out on Kingambit leaves Gengar's Sludge Bomb alone.
    beside[INCINEROAR] = plans(
      plan([KINGAMBIT, GENGAR], ['Iron Head', 'Sludge Bomb'], 0.5, {free: 0.9, threat: {move: 'Fake Out', p: 0.95, ko: 0.1, on: KINGAMBIT}}),
      plan([KINGAMBIT, GARCHOMP], ['Iron Head', 'Rock Slide'], 0.4, {free: 0.7}),
    );
    const {lines} = trickRoomLines(SIX, TEAM, ALL, counters(beside), odds());
    expect(lines).toHaveLength(1);
    const [l] = lines;
    expect(l.mine).toEqual([KINGAMBIT, GENGAR]);
    expect(l.line).toMatch(/^Lead Kingambit \+ Gengar in case Hatterene leads \(\d+%\): Kingambit's Iron Head and Gengar's Sludge Bomb KO it before Trick Room goes up, \d+%\./);
    expect(l.line).toContain("Watch Incineroar beside it (");
    expect(l.line).toContain('its Fake Out (95% of its sets) on Kingambit leaves you 10%.');
  });

  it("keeps to yours that can play, once picked", () => {
    const beside: Record<number, PairPlans> = {};
    for (const p of [1, 2, 3, 4, 5]) {
      beside[p] = plans(plan([KINGAMBIT, GENGAR], ['Iron Head', 'Sludge Bomb'], 0.9), plan([RILLABOOM, GARCHOMP], ['Wood Hammer', 'Rock Slide'], 0.6));
    }
    const {lines} = trickRoomLines(SIX, TEAM, [GENGAR, RILLABOOM, GARCHOMP], counters(beside), odds());
    expect(lines[0].mine).toEqual([RILLABOOM, GARCHOMP]);
  });

  it("says another plan beside a partner that leads with it often: a Fake Out on its Follow Me first", () => {
    const beside: Record<number, PairPlans> = {};
    for (const p of [1, 2, 3, 4, 5]) beside[p] = plans(plan([KINGAMBIT, RILLABOOM], ['Iron Head', 'Wood Hammer'], 0.8));
    beside[CLEFABLE] = plans(plan([KINGAMBIT, RILLABOOM], ['Iron Head', 'Fake Out'], 0.6, {atPartner: RILLABOOM}));
    const {lines} = trickRoomLines(SIX, TEAM, ALL, counters(beside), odds());
    expect(lines[0].line).toContain("Beside Clefable: Rillaboom's Fake Out on Clefable first, then Kingambit's Iron Head KOs it, 60%.");
  });

  it("one of yours alone, the other free", () => {
    const beside: Record<number, PairPlans> = {};
    for (const p of [1, 2, 3, 4, 5]) beside[p] = plans(plan([KINGAMBIT, GENGAR], ['Iron Head', ''], 0.8));
    const {lines} = trickRoomLines(SIX, TEAM, ALL, counters(beside), null);
    expect(lines[0].line).toBe("Kingambit + Gengar KO Hatterene before Trick Room goes up: Kingambit's Iron Head alone, 80%.");
    // Less likely to lead: should it.
    const unlikely = odds().map(o => (o.pair.includes('Hatterene') ? {...o, p: o.p / 4} : o));
    expect(trickRoomLines(SIX, TEAM, ALL, counters(beside), unlikely).lines[0].line)
      .toMatch(/^Should Hatterene lead \(\d+%\), Kingambit \+ Gengar KO it before Trick Room goes up: Kingambit's Iron Head alone, 80%\.$/);
  });

  it("none that KO it surely, none at all, or none past its partners", () => {
    const some: Record<number, PairPlans> = {};
    for (const p of [1, 2, 3, 4, 5]) some[p] = plans(plan([KINGAMBIT, GENGAR], ['Iron Head', 'Shadow Ball'], 0.3));
    expect(trickRoomLines(SIX, TEAM, ALL, counters(some), odds()).lines[0].line)
      .toMatch(/^None of yours KO Hatterene for sure before Trick Room goes up: your best, Kingambit \+ Gengar \(Kingambit's Iron Head and Gengar's Shadow Ball\), 30%\./);
    const none: Record<number, PairPlans> = {};
    for (const p of [1, 2, 3, 4, 5]) none[p] = plans(plan([KINGAMBIT, GENGAR], ['Iron Head', 'Shadow Ball'], 0.01));
    expect(trickRoomLines(SIX, TEAM, ALL, counters(none), odds()).lines[0].line).toBe('No two of yours KO Hatterene before Trick Room goes up.');
    // Incineroar's Fake Out and Clefable's Follow Me take what would KO it: said so.
    const stopped: Record<number, PairPlans> = {};
    const fakeOut = {move: 'Fake Out' as const, p: 1, ko: 0, on: KINGAMBIT};
    const followMe = {move: 'Follow Me' as const, p: 1, ko: 0};
    for (const p of [1, 2, 3, 4, 5]) {
      stopped[p] = plans(plan([KINGAMBIT, GENGAR], ['Iron Head', 'Shadow Ball'], 0, {free: 0.9, threat: p === CLEFABLE ? followMe : fakeOut}));
    }
    expect(trickRoomLines(SIX, TEAM, ALL, counters(stopped), odds()).lines[0].line).toMatch(
      /^No two of yours KO Hatterene before Trick Room goes up past its partners: Incineroar's Fake Out, Clefable's Follow Me and \w+'s Fake Out stop them \(Kingambit \+ Gengar would otherwise, 90%\)\.$/,
    );
  });

  it("not for another six or team (an older battle's), and those under way", () => {
    const beside: Record<number, PairPlans> = {1: plans(plan([KINGAMBIT, GENGAR], ['Iron Head', 'Sludge Bomb'], 0.9))};
    expect(trickRoomLines(['Farigiraf', ...SIX.slice(1)], TEAM, ALL, counters(beside), null).lines).toEqual([]);
    expect(trickRoomLines(SIX, TEAM.slice(0, 3), ALL, counters(beside), null).lines).toEqual([]);
    expect(trickRoomLines(SIX, TEAM, ALL, {...counters({}), setters: {}, pending: [HATTERENE]}, null)).toEqual({lines: [], pending: [HATTERENE]});
  });
});

describe('from the counter itself', () => {
  const gen = getGen(0);
  const data = (f: string) => JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../public/data', f), 'utf8'));
  const info = (data('formats.json').formats as FormatInfo[]).find(f => f.id === 'champions-doubles')!;
  const fmt = fuse(info, data('structure-doubles.json') as Structure, null);
  // Generic sets.
  const team = parseTeam(`Kingambit @ Choice Band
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
- U-turn`);

  it("Hatterene beside each of the five: a line with two of yours", () => {
    const battle = createBattle(fmt, team, SIX, 'test');
    const beliefs = computeBeliefs(fmt, battle).mons;
    expect(settersOf(beliefs)).toContain(HATTERENE);
    const memo = comboMemo();
    const beside: Record<number, PairPlans> = {};
    for (const p of [1, 2, 3, 4, 5]) beside[p] = counterSetter(fmt, gen, battle, beliefs, HATTERENE, p, memo);
    const c: TrickRoomCounters = {type: 'trickRoom', reqId: 1, six: SIX, team: team.map(s => s.species), setters: {[HATTERENE]: beside}, pending: [], ms: 0};
    const [l] = trickRoomLines(SIX, team, [0, 1, 2], c, odds()).lines;
    expect(l.mine).toBeDefined();
    expect(l.ko).toBeGreaterThan(0.3);
    expect(l.line).toMatch(/Kingambit|Gengar|Rillaboom/);
  });
});
