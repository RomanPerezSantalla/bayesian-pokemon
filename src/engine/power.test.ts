import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {getGen, toID} from '../data/dex';
import type {FormatInfo} from '../data/format';
import {fuse, type Structure} from '../data/fuse';
import {parseTeam} from '../data/paste';
import {createBattle, uid} from './battle';
import {hitChances, makeField, makeMove, makePokemon, runCalc} from './calc';
import {enduring, myHitLikelihood} from './likelihood';
import {hitsOn, powerFromHistory} from './power';
import type {ActionEvent, Battle, BattleEvent, HitResult, MonRef} from './types';

const gen = getGen(0);
const data = (f: string) => JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../public/data', f), 'utf8'));
const info = (data('formats.json').formats as FormatInfo[]).find(f => f.id === 'champions-doubles')!;
const fmt = fuse(info, data('structure-doubles.json') as Structure, null);

const TEAM = parseTeam(`Toxapex @ Leftovers
Ability: Regenerator
- Baneful Bunker

Glimmora @ Focus Sash
Ability: Toxic Debris
- Spiky Shield

Incineroar
Ability: Intimidate
- Fake Out

Rillaboom
Ability: Grassy Surge
- Grassy Glide`);

const me = (slot: number): MonRef => ({side: 'me', slot});
const opp = (slot: number): MonRef => ({side: 'opp', slot});
const hit = (target: MonRef, extra: Partial<HitResult> = {}): HitResult => ({target, hpBefore: 100, hpAfter: 80, fainted: false, crit: false, triggers: [], ...extra});

function battle(events: BattleEvent[] = []): Battle {
  const b = createBattle(fmt, TEAM, ['Garchomp', 'Basculegion', 'Annihilape', 'Abomasnow'], 'power');
  b.live.active = {me: [0, 1], opp: [0, 1]};
  return {...b, events};
}
function act(b: Battle, actor: MonRef, move: string, turn: number, hits: HitResult[] = [], extra: Partial<ActionEvent> = {}): ActionEvent {
  return {kind: 'action', id: uid(), turn, actor, move, hits, targets: Math.max(1, hits.length), helpingHand: false, actorTriggers: [], before: structuredClone(b.live), ordered: true, ...extra};
}

describe('base power from the battle so far (6 Oct)', () => {
  it('Last Respects: 50 more for each of its side fainted; the calc deals it so', () => {
    const b = battle();
    expect(powerFromHistory(gen, b, opp(1), 'Last Respects')).toBeUndefined();
    b.live.mons.opp2 = {...b.live.mons.opp2, hp: 0};
    b.live.mons.opp3 = {...b.live.mons.opp3, hp: 0};
    expect(powerFromHistory(gen, b, opp(1), 'Last Respects')).toBe(150);
    // As a logged move: in the state it was used in.
    const ev = act(b, opp(1), 'Last Respects', 3, [hit(me(1))]);
    expect(powerFromHistory(gen, {...b, events: [ev]}, opp(1), 'Last Respects', ev)).toBe(150);
    const atk = makePokemon(gen, {species: 'Basculegion', level: 50, nature: 'Adamant', evs: [0, 32, 0, 0, 0, 32], ability: 'Adaptability'});
    const def = makePokemon(gen, {species: 'Glimmora', level: 50, evs: [0, 0, 0, 0, 0, 0]});
    const field = makeField('doubles', b.live.field, 'opp');
    const top = (bp?: number) => Math.max(...runCalc(gen, atk, def, makeMove(gen, 'Last Respects', {targets: 1, bp}), field).dist.keys());
    expect(top(150) / top()).toBeGreaterThan(2.8);
  });

  it('Rage Fist: 50 more for each hit it took (a multi-hit move each hit), to 350', () => {
    const b0 = battle();
    const events: BattleEvent[] = [
      act(b0, me(0), 'Grassy Glide', 1, [hit(opp(2))]),
      act(b0, me(1), 'Rock Slide', 1, [hit(opp(2), {noEffect: true})]),
      act(b0, me(0), 'Bullet Seed', 2, [hit(opp(2))], {hitCount: 3}),
    ];
    const b = battle(events);
    const fist = act(b, opp(2), 'Rage Fist', 3, [hit(me(0))]);
    expect(powerFromHistory(gen, {...b, events: [...events, fist]}, opp(2), 'Rage Fist', fist)).toBe(250);
    const lots = Array.from({length: 9}, () => act(b0, me(0), 'Grassy Glide', 1, [hit(opp(2))]));
    expect(powerFromHistory(gen, battle(lots), opp(2), 'Rage Fist')).toBe(350);
  });

  it("Stomping Tantrum: doubled after its move came to nothing the turn before, but not after a Protect stopped it", () => {
    const b0 = battle();
    const at = (prev: ActionEvent, turn = 3) => {
      const st = act(b0, opp(0), 'Stomping Tantrum', turn, [hit(me(0))]);
      return powerFromHistory(gen, battle([prev, st]), opp(0), 'Stomping Tantrum', st);
    };
    expect(at(act(b0, opp(0), 'Swords Dance', 2, [], {failed: true}))).toBe(150);
    expect(at(act(b0, opp(0), 'Earthquake', 2, [hit(me(1), {noEffect: true})]))).toBe(150);
    // Blocked (Baneful Bunker): the next did 75's damage.
    expect(at(act(b0, opp(0), 'Stomping Tantrum', 2))).toBeUndefined();
    expect(at(act(b0, opp(0), 'Swords Dance', 1, [], {failed: true}))).toBeUndefined();
    // Switched out and back in since: its last turn's move doesn't count.
    const prev = act(b0, opp(0), 'Swords Dance', 2, [], {failed: true});
    const away: BattleEvent = {kind: 'switch', id: uid(), turn: 2, side: 'opp', position: 0, slotIn: 2, slotOut: 0};
    const st = act(b0, opp(0), 'Stomping Tantrum', 3, [hit(me(0))]);
    expect(powerFromHistory(gen, battle([prev, away, st]), opp(0), 'Stomping Tantrum', st)).toBeUndefined();
  });

  it("Stomping Tantrum: doubled after a miss, or a turn it couldn't move; not after a miss beside a hit (14 Dec)", () => {
    const b0 = battle();
    const at = (prev: BattleEvent[], turn = 3) => {
      const st = act(b0, opp(0), 'Stomping Tantrum', turn, [hit(me(0))]);
      return powerFromHistory(gen, battle([...prev, st]), opp(0), 'Stomping Tantrum', st);
    };
    // Missed (14 Dec: 70% or more to a Farigiraf the turn after a miss, 75 power's 35–43%).
    expect(at([act(b0, opp(0), 'Stone Edge', 2, [], {missed: [me(1)]})])).toBe(150);
    // Missed one and hit the other: it didn't come to nothing.
    expect(at([act(b0, opp(0), 'Rock Slide', 2, [hit(me(1))], {missed: [me(0)]})])).toBeUndefined();
    // One protected itself and the other avoided it: nothing hit, and not all for a Protect's sake.
    expect(at([act(b0, opp(0), 'Rock Slide', 2, [], {missed: [me(1)]})])).toBe(150);
    // A status move that missed.
    expect(at([act(b0, opp(0), 'Will-O-Wisp', 2, [], {targetRefs: [], missed: [me(0)]})])).toBe(150);
    // Flinched (a Fake Out): its turn came to nothing; not two turns on, nor once it has been out and back.
    const flinched: BattleEvent = {kind: 'endTurn', id: uid(), turn: 2, couldnt: [opp(0)]};
    const fakeOut = act(b0, me(0), 'Fake Out', 2, [hit(opp(0))]);
    expect(at([fakeOut, flinched])).toBe(150);
    expect(at([fakeOut, flinched], 4)).toBeUndefined();
    const out: BattleEvent = {kind: 'switch', id: uid(), turn: 2, side: 'opp', position: 0, slotIn: 2, slotOut: 0};
    const back: BattleEvent = {kind: 'switch', id: uid(), turn: 2, side: 'opp', position: 0, slotIn: 0, slotOut: 2};
    expect(at([fakeOut, flinched, out, back])).toBeUndefined();
    // Asleep, but its Sleep Talk hit: that was its move.
    expect(at([act(b0, opp(0), 'Sleep Talk', 2, [hit(me(1))]), flinched])).toBeUndefined();
  });

  it('Avalanche once its target has hurt it this turn; Round after its partner\'s this turn', () => {
    const b0 = battle();
    const glide = act(b0, me(0), 'Grassy Glide', 4, [hit(opp(1))]);
    const avalanche = act(b0, opp(1), 'Avalanche', 4, [hit(me(0))]);
    expect(powerFromHistory(gen, battle([glide, avalanche]), opp(1), 'Avalanche', avalanche)).toBe(120);
    const other = act(b0, opp(1), 'Avalanche', 4, [hit(me(1))]);
    expect(powerFromHistory(gen, battle([glide, other]), opp(1), 'Avalanche', other)).toBeUndefined();
    const round = act(b0, opp(0), 'Round', 5, [hit(me(0))]);
    const second = act(b0, opp(1), 'Round', 5, [hit(me(1))]);
    expect(powerFromHistory(gen, battle([round, second]), opp(1), 'Round', second)).toBe(120);
  });
});

describe('Round, the second of a pair (9 Nov)', () => {
  it('shows on the cards at double power beside its own', async () => {
    const {computeBeliefs} = await import('./posterior');
    const {myMoveInto} = await import('./predict');
    const b = battle();
    const belief = computeBeliefs(fmt, b).mons[0]!;
    const once = myMoveInto(fmt, gen, b, belief, 1, 'Round', b.live)!;
    const twice = myMoveInto(fmt, gen, b, belief, 1, 'Round', b.live, {power: 120})!;
    expect(twice.hi / once.hi).toBeGreaterThan(1.8);
    expect(twice.hi / once.hi).toBeLessThan(2.2);
  });

  it('every move whose power the turn decides: its own power before the turn, its doubled case twice that (28 Nov)', async () => {
    const {computeBeliefs} = await import('./posterior');
    const {myMoveInto} = await import('./predict');
    const {DOUBLED_IF} = await import('./power');
    const b = battle();
    const belief = computeBeliefs(fmt, b).mons[0]!;
    // Those Champions has (no Revenge).
    const moves = Object.keys(DOUBLED_IF).map(id => gen.moves.get(toID(id))).filter(m => !!m);
    expect(moves.map(m => m.name)).toEqual(['Round', 'Avalanche', 'Assurance', 'Lash Out', 'Fickle Beam']);
    for (const move of moves) {
      // Before the turn, nothing has happened in it yet: the move's own power.
      expect(powerFromHistory(gen, b, me(1), move.name, undefined, opp(0)) ?? move.basePower).toBe(move.basePower);
      const once = myMoveInto(fmt, gen, b, belief, 1, move.name, b.live)!;
      const twice = myMoveInto(fmt, gen, b, belief, 1, move.name, b.live, {power: move.basePower * 2})!;
      expect(twice.hi / once.hi, move.name).toBeGreaterThan(1.8);
      expect(twice.hi / once.hi, move.name).toBeLessThan(2.2);
    }
  });

  it('Dragon Darts on the cards: one dart, about half of both', async () => {
    const {computeBeliefs} = await import('./posterior');
    const {oppMoveInto} = await import('./predict');
    const b = battle();
    b.oppPreview = ['Dragapult', 'Basculegion', 'Annihilape', 'Abomasnow'];
    const belief = computeBeliefs(fmt, b).mons[0]!;
    const one = oppMoveInto(fmt, gen, b, belief, 0, 'Dragon Darts', b.live, {hits: 1})!;
    const two = oppMoveInto(fmt, gen, b, belief, 0, 'Dragon Darts', b.live)!;
    expect(two.hi / one.hi).toBeGreaterThan(1.8);
    expect(two.hi / one.hi).toBeLessThan(2.2);
  });

  it("isn't taken for Speed: it moves straight after its partner's, whatever its own", async () => {
    const {computeBeliefs} = await import('./posterior');
    const {turnOrderLikelihoods} = await import('./likelihood');
    const b0 = battle();
    const first = act(b0, opp(0), 'Round', 1, [hit(me(0))]);
    const second = act(b0, opp(1), 'Round', 1, [hit(me(1))]);
    const mine = act(b0, me(0), 'Grassy Glide', 1, [hit(opp(0))]);
    const b = battle([first, second, mine]);
    const spaces = computeBeliefs(fmt, battle()).mons.map(m => m?.space ?? null);
    const {mine: notes} = turnOrderLikelihoods({fmt, gen, battle: b, spaces}, [first, second, mine]);
    expect(notes.map(n => n.slot)).toEqual([0]);
  });
});

describe('moves met in no game yet (9 Nov)', () => {
  it("Assurance: doubled once its target was hurt this turn, by either side's move or its own", () => {
    const b0 = battle();
    const slide = act(b0, opp(1), 'Rock Slide', 4, [hit(me(0)), hit(me(1))]);
    const assurance = act(b0, opp(0), 'Assurance', 4, [hit(me(1))]);
    expect(powerFromHistory(gen, battle([slide, assurance]), opp(0), 'Assurance', assurance)).toBe(120);
    const lastTurn = act(b0, opp(1), 'Rock Slide', 3, [hit(me(1))]);
    expect(powerFromHistory(gen, battle([lastTurn, assurance]), opp(0), 'Assurance', assurance)).toBeUndefined();
    // Its own move's recoil hurt it.
    const max = b0.live.mons.me1.hp;
    const recoil = act(b0, me(1), 'Flare Blitz', 4, [hit(opp(1))], {actorHpAfter: max - 20});
    expect(powerFromHistory(gen, battle([recoil, assurance]), opp(0), 'Assurance', assurance)).toBe(120);
  });

  it("Lash Out: doubled once a stat of its fell this turn (an Intimidate from one switched in), not one that fell before; the calc doesn't", () => {
    const b0 = battle();
    const dropped = structuredClone(b0.live);
    dropped.mons.opp0 = {...dropped.mons.opp0, boosts: {atk: -1}};
    // My Incineroar in for Glimmora by choice, at the start of turn 3: its Intimidate.
    const sw: BattleEvent = {kind: 'switch', id: uid(), turn: 3, side: 'me', position: 1, slotIn: 2, slotOut: 1, undo: {live: structuredClone(b0.live), turn: 3}};
    const lash = {...act(b0, opp(0), 'Lash Out', 3, [hit(me(0))]), before: dropped};
    expect(powerFromHistory(gen, battle([sw, lash]), opp(0), 'Lash Out', lash)).toBe(150);
    // Down since a turn before.
    const glide = {...act(b0, me(0), 'Grassy Glide', 3, [hit(opp(1))]), before: dropped};
    const later = {...act(b0, opp(0), 'Lash Out', 3, [hit(me(0))]), before: dropped};
    expect(powerFromHistory(gen, battle([glide, later]), opp(0), 'Lash Out', later)).toBeUndefined();
    // The calc's own doubling counts only rises, so it never comes.
    const atk = makePokemon(gen, {species: 'Annihilape', level: 50, evs: [0, 32, 0, 0, 0, 0]}, dropped.mons.opp0);
    const def = makePokemon(gen, {species: 'Toxapex', level: 50, evs: [0, 0, 0, 0, 0, 0]});
    const field = makeField('doubles', b0.live.field, 'opp');
    const top = (bp?: number) => Math.max(...runCalc(gen, atk, def, makeMove(gen, 'Lash Out', {targets: 1, bp}), field).dist.keys());
    expect(top(150) / top()).toBeGreaterThan(1.8);
  });

  it('Fickle Beam: doubled when it went all out', () => {
    const b0 = battle();
    const allOut = act(b0, opp(1), 'Fickle Beam', 2, [hit(me(0))], {allOut: true});
    expect(powerFromHistory(gen, battle([allOut]), opp(1), 'Fickle Beam', allOut)).toBe(160);
    const plain = act(b0, opp(1), 'Fickle Beam', 2, [hit(me(0))]);
    expect(powerFromHistory(gen, battle([plain]), opp(1), 'Fickle Beam', plain)).toBeUndefined();
  });

  it("Payback: doubled once its target has moved this turn, whatever the Speeds, and the calc doesn't double it again", () => {
    const b0 = battle();
    const glide = act(b0, me(0), 'Grassy Glide', 2, [hit(opp(1))]);
    const after = act(b0, opp(1), 'Payback', 2, [hit(me(0))]);
    expect(powerFromHistory(gen, battle([glide, after]), opp(1), 'Payback', after)).toBe(100);
    const first = act(b0, opp(1), 'Payback', 2, [hit(me(0))]);
    expect(powerFromHistory(gen, battle([first, glide]), opp(1), 'Payback', first)).toBe(50);
    // A user slower than its target: the calc alone doubles it for that; told 50, it's 50.
    const atk = makePokemon(gen, {species: 'Toxapex', level: 50, evs: [0, 32, 0, 0, 0, 0]});
    const def = makePokemon(gen, {species: 'Garchomp', level: 50, evs: [0, 0, 0, 0, 0, 32]});
    const field = makeField('doubles', b0.live.field, 'me');
    const top = (bp?: number) => Math.max(...runCalc(gen, atk, def, makeMove(gen, 'Payback', {targets: 1, bp}), field).dist.keys());
    expect(top(50) / top()).toBeLessThan(0.6);
    expect(top(100) / top(50)).toBeGreaterThan(1.8);
  });

  it('Dragon Darts that hit both takes a dart at each; at one alone, both (and Rage Fist counts the darts that hit it)', () => {
    const b0 = battle();
    const both = act(b0, opp(0), 'Dragon Darts', 2, [hit(me(0)), hit(me(1))], {hitCount: 2});
    expect(hitsOn(both)).toBe(1);
    const one = act(b0, opp(0), 'Dragon Darts', 2, [hit(me(0))], {hitCount: 2});
    expect(hitsOn(one)).toBe(2);
    // The calc keeps a fixed number of hits whatever it's told, unless the move's own number is changed.
    expect(makeMove(gen, 'Dragon Darts', {hits: 1}).hits).toBe(1);
    expect(makeMove(gen, 'Dragon Darts').hits).toBe(2);
    const fist = act(b0, me(1), 'Rage Fist', 3, [hit(opp(0))]);
    expect(powerFromHistory(gen, battle([both, fist]), me(1), 'Rage Fist', fist)).toBe(100);
  });
});

describe('Endure (9 Nov)', () => {
  it('a hit on one that used it earlier this turn leaves it at 1 HP, whatever its HP: taken so, not as that damage', () => {
    const b0 = battle();
    const endure = act(b0, me(0), 'Endure', 2);
    const hitIt = act(b0, opp(0), 'Earthquake', 2, [hit(me(0), {hpBefore: 80, hpAfter: 1})]);
    const b = battle([endure, hitIt]);
    expect(enduring(b, hitIt, me(0))).toBe(true);
    expect(enduring(battle([hitIt]), hitIt, me(0))).toBe(false);
    expect(enduring(battle([act(b0, me(0), 'Endure', 1), hitIt]), hitIt, me(0))).toBe(false);
    // Every roll would KO it from 80: endured, 1 HP left is certain; not, it can't be.
    const dist = new Map([[90, 0.5], [100, 0.5]]);
    expect(myHitLikelihood(dist, hitIt.hits[0], 150, false, false, true)).toBe(1);
    expect(myHitLikelihood(dist, hitIt.hits[0], 150, false)).toBe(0);
  });
});

describe('hits the game rolls (6 Dec: a 2–5-hit move was taken as 3 hits)', () => {
  const attacker = (g: ReturnType<typeof getGen>, species: string, ability: string, item?: string) =>
    makePokemon(g, {species, level: 50, nature: 'Adamant', evs: [0, 32, 0, 0, 0, 32], ability, item});
  const target = (g: ReturnType<typeof getGen>) => makePokemon(g, {species: 'Glimmora', level: 50, evs: [0, 0, 0, 0, 0, 0]});
  const mean = (d: Map<number, number>) => [...d].reduce((s, [x, p]) => s + x * p, 0);

  it('two to five 35/35/15/15%, Skill Link five, Loaded Dice four or five; Triple Axel and Population Bomb stop at a miss', () => {
    const chomp = attacker(gen, 'Garchomp', 'Rough Skin');
    expect(hitChances(gen, chomp, target(gen), 'Scale Shot')).toEqual([[2, 0.35], [3, 0.35], [4, 0.15], [5, 0.15]]);
    expect(hitChances(gen, attacker(gen, 'Heracross-Mega', 'Skill Link'), target(gen), 'Pin Missile')).toEqual([[5, 1]]);
    expect(hitChances(gen, chomp, target(gen), 'Dragon Darts')).toBeNull();
    expect(hitChances(gen, chomp, target(gen), 'Earthquake')).toBeNull();
    // Each hit after the first lands 90% of the time.
    const axel = hitChances(gen, chomp, target(gen), 'Triple Axel')!;
    expect(axel.map(([n]) => n)).toEqual([1, 2, 3]);
    expect(axel.map(([, p]) => p).map(p => Math.round(p * 1000) / 1000)).toEqual([0.1, 0.09, 0.81]);
    const bomb = hitChances(gen, attacker(gen, 'Maushold', 'Technician'), target(gen), 'Population Bomb')!;
    expect(bomb).toHaveLength(10);
    expect(bomb[9][1]).toBeCloseTo(0.9 ** 9, 6);
    // Loaded Dice isn't in Champions; where it is (Scarlet and Violet), it makes them four or five, and Population Bomb 4–10.
    const g9 = getGen(9);
    expect(hitChances(g9, attacker(g9, 'Garchomp', 'Rough Skin', 'Loaded Dice'), target(g9), 'Scale Shot')).toEqual([[4, 0.5], [5, 0.5]]);
    expect(hitChances(g9, attacker(g9, 'Maushold', 'Technician', 'Loaded Dice'), target(g9), 'Population Bomb')!.map(([n]) => n))
      .toEqual([4, 5, 6, 7, 8, 9, 10]);
  });

  it('the damage goes over every count, none told; told, just that one', () => {
    const chomp = attacker(gen, 'Garchomp', 'Rough Skin');
    const field = makeField('doubles', battle().live.field, 'opp');
    const all = runCalc(gen, chomp, target(gen), makeMove(gen, 'Scale Shot'), field);
    expect(all.byHits?.map(h => [h.n, h.p])).toEqual([[2, 0.35], [3, 0.35], [4, 0.15], [5, 0.15]]);
    const two = runCalc(gen, chomp, target(gen), makeMove(gen, 'Scale Shot', {hits: 2}), field);
    const five = runCalc(gen, chomp, target(gen), makeMove(gen, 'Scale Shot', {hits: 5}), field);
    expect(two.byHits).toBeUndefined();
    expect(Math.min(...all.dist.keys())).toBe(Math.min(...two.dist.keys()));
    expect(Math.max(...all.dist.keys())).toBe(Math.max(...five.dist.keys()));
    // 3.1 hits on average.
    expect(mean(all.dist) / (mean(two.dist) / 2)).toBeCloseTo(3.1, 1);
    expect([...all.dist.values()].reduce((s, p) => s + p, 0)).toBeCloseTo(1, 9);
    // Skill Link: always five.
    const hera = attacker(gen, 'Heracross-Mega', 'Skill Link');
    const pin = runCalc(gen, hera, target(gen), makeMove(gen, 'Pin Missile'), field);
    expect(mean(pin.dist)).toBeCloseTo(mean(runCalc(gen, hera, target(gen), makeMove(gen, 'Pin Missile', {hits: 5}), field).dist), 6);
  });

  it('on the board: the range from two hits to five, each count on its own, and no Focus Sash holds against it', async () => {
    const {computeBeliefs} = await import('./posterior');
    const {oppMoveInto} = await import('./predict');
    const b = battle();
    b.oppPreview = ['Garchomp', 'Basculegion', 'Annihilape', 'Abomasnow'];
    const belief = computeBeliefs(fmt, b).mons[0]!;
    // Into my Incineroar (slot 2 isn't out: the board's switch-in case, as the calc sees it).
    const r = oppMoveInto(fmt, gen, b, belief, 0, 'Scale Shot', b.live)!;
    expect(r.byHits?.map(h => h.n)).toEqual([2, 3, 4, 5]);
    expect(r.byHits!.map(h => Math.round(h.p * 100))).toEqual([35, 35, 15, 15]);
    const told = oppMoveInto(fmt, gen, b, belief, 0, 'Scale Shot', b.live, {hits: 2})!;
    expect(told.byHits).toBeUndefined();
    expect(r.byHits![0].lo).toBeCloseTo(told.lo, 0);
    expect(r.byHits![0].hi).toBeCloseTo(told.hi, 0);
    expect(r.byHits![3].hi / told.hi).toBeGreaterThan(2.3);
    expect(r.lo).toBeLessThan(r.byHits![1].lo);
    expect(r.hi).toBeGreaterThan(r.byHits![2].hi);
    // My Glimmora holds a Focus Sash at full HP: it stops one hit's KO (Earthquake), never the second of several (Bone Rush).
    const quake = oppMoveInto(fmt, gen, b, belief, 1, 'Earthquake', b.live)!;
    expect(quake.sash).toBe(true);
    expect(quake.ko).toBe(0);
    const bones = oppMoveInto(fmt, gen, b, belief, 1, 'Bone Rush', b.live)!;
    expect(bones.sash).toBeUndefined();
    expect(bones.ko).toBeGreaterThan(0.99);
  });

  it("taken from the game unread, it's still several hits: one that KOs through a Focus Sash fits", async () => {
    const {computeBeliefs} = await import('./posterior');
    const b0 = battle();
    b0.oppPreview = ['Garchomp', 'Basculegion', 'Annihilape', 'Abomasnow'];
    // My Glimmora at full HP, holding a Focus Sash.
    const full = b0.live.mons.me1.hp;
    expect(full).toBeGreaterThan(100);
    const ko = act(b0, opp(0), 'Bone Rush', 1, [hit(me(1), {hpBefore: full, hpAfter: 0, fainted: true})]);
    const b = {...b0, events: [ko]};
    const notes = computeBeliefs(fmt, b).notes;
    expect(notes.filter(n => n.kind === 'conflict')).toEqual([]);
  });
});
