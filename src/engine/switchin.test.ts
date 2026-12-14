import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {getGen} from '../data/dex';
import type {FormatInfo} from '../data/format';
import {fuse, type Structure} from '../data/fuse';
import {parseTeam} from '../data/paste';
import {createBattle, myBenchOf, myPlaceToFill} from './battle';
import {stateCtx} from './ctx';
import {computeBeliefs} from './posterior';
import {myMoveInto, oppMoveInto, predictionSnapshot, replacementTurn, switchInTurn} from './predict';
import type {Battle} from './types';

const gen = getGen(0);
const data = (f: string) => JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../public/data', f), 'utf8'));
const info = (data('formats.json').formats as FormatInfo[]).find(f => f.id === 'champions-doubles')!;
const fmt = fuse(info, data('structure-doubles.json') as Structure, null);

const TEAM = parseTeam(`Kingambit @ Black Glasses
Ability: Defiant
- Kowtow Cleave
- Iron Head

Glimmora @ Focus Sash
Ability: Toxic Debris
- Power Gem
- Sludge Bomb

Incineroar @ Sitrus Berry
Ability: Intimidate
- Fake Out
- Flare Blitz

Garchomp @ Life Orb
Ability: Rough Skin
- Dragon Claw
- Rock Slide`);

/** Mine on the field as given; theirs Garchomp and Kingambit, Incineroar, Abomasnow and Gardevoir on the bench. */
function battle(mine: [number, number] = [3, 1]): Battle {
  const b = createBattle(fmt, TEAM, ['Garchomp', 'Kingambit', 'Incineroar', 'Abomasnow', 'Gardevoir', 'Gyarados'], 'switch-ins');
  b.live.active = {me: [...mine], opp: [0, 1]};
  b.brought = [0, 1, 2, 3];
  return b;
}

/** Their `slot` on the bench coming in: as it is now, and as it would be, for my move from my `mine`. */
function intoTheirs(b: Battle, slot: number, mine: number, move: string) {
  const beliefs = computeBeliefs(fmt, b).mons;
  const belief = beliefs[slot]!;
  const {snap} = predictionSnapshot(gen, b, b.live, belief, false);
  const turn = switchInTurn(stateCtx(fmt, gen, b, beliefs), snap, 'opp', slot, slot);
  return {asIs: myMoveInto(fmt, gen, b, belief, mine, move, snap)!, coming: myMoveInto(fmt, gen, b, belief, mine, move, snap, {turn})!, turn};
}

/** My `slot` on the bench coming in: their `opp`'s move into it as it is now, and as it would be. */
function intoMine(b: Battle, slot: number, opp: number, move: string) {
  const beliefs = computeBeliefs(fmt, b).mons;
  const belief = beliefs[opp]!;
  const {snap} = predictionSnapshot(gen, b, b.live, belief);
  const turn = switchInTurn(stateCtx(fmt, gen, b, beliefs), snap, 'me', slot, opp);
  return {asIs: oppMoveInto(fmt, gen, b, belief, slot, move, snap)!, coming: oppMoveInto(fmt, gen, b, belief, slot, move, snap, {turn})!, turn};
}

describe('switch-ins: the hits on one coming in this turn (28 Nov)', () => {
  it("their Intimidate on its way in: your physical hits on it a stage down, your special ones as they were", () => {
    const b = battle();
    const claw = intoTheirs(b, 2, 3, 'Dragon Claw');
    expect(claw.coming.shift).toBe(-1);
    expect(claw.coming.hi / claw.asIs.hi).toBeLessThan(0.8);
    expect(claw.coming.hi / claw.asIs.hi).toBeGreaterThan(0.55);
    expect(claw.coming.hp).toBe(100);
    const gem = intoTheirs(b, 2, 1, 'Power Gem');
    expect(gem.coming.shift).toBeUndefined();
    expect(gem.coming.hi).toBeCloseTo(gem.asIs.hi, 5);
  });

  it('your Defiant attacker comes out of their Intimidate a stage up', () => {
    const cleave = intoTheirs(battle([0, 1]), 2, 0, 'Kowtow Cleave');
    expect(cleave.coming.shift).toBe(1);
    expect(cleave.coming.hi / cleave.asIs.hi).toBeGreaterThan(1.3);
  });

  it('entry hazards on their side: it takes your hit from what Stealth Rock leaves it', () => {
    const b = battle();
    b.live.field.opp.stealthRock = true;
    const gem = intoTheirs(b, 3, 1, 'Power Gem');
    expect(gem.coming.hp).toBeCloseTo(75, 0);
    expect(gem.coming.ko).toBeGreaterThanOrEqual(gem.asIs.ko);
    expect(gem.coming.hi).toBeCloseTo(gem.asIs.hi, 5);
  });

  it('Snow Warning on its way in: snow up for your hit, an Ice type sturdier against physical ones', () => {
    const claw = intoTheirs(battle(), 3, 3, 'Dragon Claw');
    expect(claw.turn('Snow Warning', '').field.weather).toBe('Snow');
    expect(claw.turn('Soundproof', '').field.weather).toBeUndefined();
    expect(claw.coming.hi / claw.asIs.hi).toBeLessThan(0.8);
  });

  it("it can't Mega Evolve on its way in: a benched Mega-capable one comes in as it is", () => {
    const b = battle();
    const belief = computeBeliefs(fmt, b).mons[3]!;
    expect(belief.formes.some(f => f.p > 0 && belief.megaAbilityOf[f.name])).toBe(true);
    expect(predictionSnapshot(gen, b, b.live, belief).snap.mons.opp3.mega).toBe(true);
    const {snap} = predictionSnapshot(gen, b, b.live, belief, false);
    expect(snap.mons.opp3.mega).toBe(false);
    expect(intoTheirs(b, 3, 3, 'Dragon Claw').turn('Snow Warning', '').mons.opp3.mega).toBe(false);
  });

  it('your Intimidate coming in: their physical hits on it a stage down', () => {
    const claw = intoMine(battle(), 2, 0, 'Dragon Claw');
    expect(claw.coming.shift).toBe(-1);
    expect(claw.coming.hi / claw.asIs.hi).toBeLessThan(0.8);
    expect(claw.coming.hp).toBe(100);
  });

  it("their Defiant takes your Intimidate the other way, each hypothesis on its own turn (Clear Amulet: neither)", () => {
    const b = battle();
    const cleave = intoMine(b, 2, 1, 'Kowtow Cleave');
    expect(cleave.turn('Defiant', '').mons.opp1.boosts.atk).toBe(1);
    expect(cleave.turn('Supreme Overlord', '').mons.opp1.boosts.atk).toBe(-1);
    expect(cleave.turn('Defiant', 'Clear Amulet').mons.opp1.boosts.atk ?? 0).toBe(0);
    // Its partner takes it as it would, the same on every turn.
    expect(cleave.turn('Defiant', '').mons.opp0.boosts.atk).toBe(-1);
    expect(cleave.coming.shift).toBe(1);
    expect(cleave.coming.hi / cleave.asIs.hi).toBeGreaterThan(1.3);
  });

  it('cases that come out the same are one turn, so the calcs are run once', () => {
    const {turn} = intoMine(battle(), 2, 1, 'Kowtow Cleave');
    expect(turn('Defiant', 'Black Glasses')).toBe(turn('Defiant', 'Life Orb'));
    expect(turn('Defiant', 'Black Glasses')).not.toBe(turn('Supreme Overlord', 'Black Glasses'));
  });
});

describe('yours brought, as far as it is known (28 Nov)', () => {
  const sw = (slotIn: number) => ({kind: 'switch', id: `s${slotIn}`, turn: 1, side: 'me', position: 0, slotIn, slotOut: null}) as const;

  it("one that came in was brought, whatever the team preview's picks said; once all four have, just those", async () => {
    const {myBenchOf, myPoolOf} = await import('./battle');
    const b = battle([1, 2]);
    b.brought = [0, 1, 2, 3];
    b.events = [sw(1), sw(2), sw(4)];
    b.live.active.me = [4, 2];
    expect(myPoolOf(b, 4)).toEqual([0, 1, 2, 3, 4]);
    expect(myBenchOf(b, 4)).toEqual([0, 1, 3]);
    b.events = [...b.events, sw(3)];
    expect(myPoolOf(b, 4)).toEqual([1, 2, 3, 4]);
    expect(myBenchOf(b, 4)).toEqual([1, 3]);
  });
});

describe('one of yours to fill a place left by one that fainted: its next turn (14 Dec)', () => {
  const TEAM_Y = parseTeam(`Umbreon @ Leftovers
Ability: Inner Focus
- Foul Play
- Protect

Jolteon @ Magnet
Ability: Volt Absorb
- Thunderbolt
- Protect

Charizard @ Charizardite Y
Ability: Blaze
- Heat Wave
- Air Slash

Arcanine @ Sitrus Berry
Ability: Intimidate
- Flare Blitz
- Extreme Speed`);

  /** Umbreon fainted beside Jolteon this turn (after a move of theirs); Charizard and Arcanine in the back. */
  function fainted(): Battle {
    const b = createBattle(fmt, TEAM_Y, ['Garchomp', 'Kingambit', 'Incineroar', 'Abomasnow', 'Gardevoir', 'Gyarados'], 'replacement');
    b.live.active = {me: [0, 1], opp: [0, 1]};
    b.brought = [0, 1, 2, 3];
    b.live.mons.me0 = {...b.live.mons.me0, hp: 0};
    // A move of yours made this turn (Jolteon's, with no hit): this turn's Mega Evolutions are over.
    b.events = [{
      kind: 'action', id: 'a1', turn: b.turn, actor: {side: 'me', slot: 1}, move: 'Thunderbolt', hits: [], targets: 1, helpingHand: false,
      actorTriggers: [], before: structuredClone(b.live), ordered: true,
    }];
    return b;
  }
  /** Their `opp`, and Charizard's next turn in for Umbreon, its Mega counted or not. */
  function next(b: Battle, opp: number, mega: boolean) {
    const beliefs = computeBeliefs(fmt, b).mons;
    const belief = beliefs[opp]!;
    const {snap, megaField, myMegas} = predictionSnapshot(gen, b, b.live, belief, true, [], {fmt, others: beliefs});
    const turn = replacementTurn(stateCtx(fmt, gen, b, beliefs), snap, 2, opp, megaField, mega);
    return {belief, snap, myMegas, turn};
  }

  it('a place to fill while one that fainted is still in it, and the back are those that may fill it', () => {
    const b = fainted();
    expect(myPlaceToFill(b)).toBe(true);
    expect(myBenchOf(b, 4)).toEqual([2, 3]);
    b.live.mons.me0 = {...b.live.mons.me0, hp: 120};
    expect(myPlaceToFill(b)).toBe(false);
  });

  it('it comes in where the fainted one was, and its Mega is counted as yours on the bench are, though moves were made this turn', () => {
    const {turn, myMegas} = next(fainted(), 1, true);
    expect(myMegas).toContain(2);
    const s = turn('Defiant', 'Black Glasses');
    expect(s.active.me).toEqual([2, 1]);
    expect(s.mons.me2.mega).toBe(true);
    // Its Mega's Drought, as the turn starts.
    expect(s.field.weather).toBe('Sun');
    const off = next(fainted(), 1, false).turn('Defiant', 'Black Glasses');
    expect(off.mons.me2.mega).toBe(false);
    expect(off.field.weather).not.toBe('Sun');
  });

  it("its hits the next turn: Mega Charizard Y's Heat Wave in its sun, far past Charizard's", () => {
    const b = fainted();
    const on = next(b, 1, true);
    const off = next(b, 1, false);
    const mega = myMoveInto(fmt, gen, b, on.belief, 2, 'Heat Wave', on.snap, {turn: on.turn})!;
    const plain = myMoveInto(fmt, gen, b, off.belief, 2, 'Heat Wave', off.snap, {turn: off.turn})!;
    expect(mega.hi / plain.hi).toBeGreaterThan(1.8);
  });

  it('both of yours fainted, and the one other in the back comes in beside it: its Intimidate, and spread moves hit two', () => {
    const b = fainted();
    b.live.mons.me1 = {...b.live.mons.me1, hp: 0};
    const beliefs = computeBeliefs(fmt, b).mons;
    const chomp = beliefs[0]!;
    const {snap, megaField} = predictionSnapshot(gen, b, b.live, chomp, true, [], {fmt, others: beliefs});
    const ctx = stateCtx(fmt, gen, b, beliefs);
    const both = replacementTurn(ctx, snap, 2, 0, megaField, true, 3);
    const alone = replacementTurn(ctx, snap, 3, 0, megaField, false);
    expect(both('Rough Skin', '').active.me).toEqual([2, 3]);
    expect(both('Rough Skin', '').mons.opp0.boosts.atk).toBe(-1);
    // Arcanine alone (Jolteon still down beside it): their Rock Slide all its own; with Charizard in, at two.
    const pair = replacementTurn(ctx, snap, 3, 0, megaField, false, 2);
    const slideAlone = oppMoveInto(fmt, gen, b, chomp, 3, 'Rock Slide', snap, {turn: alone})!;
    const slidePair = oppMoveInto(fmt, gen, b, chomp, 3, 'Rock Slide', snap, {turn: pair})!;
    expect(slidePair.hi / slideAlone.hi).toBeCloseTo(0.75, 1);
  });

  it('the Mega switch off for it: neither it nor its sun', () => {
    const b = fainted();
    b.megaPlan = {me: null};
    const {turn, myMegas} = next(b, 1, false);
    expect(myMegas).not.toContain(2);
    expect(turn('Defiant', '').field.weather).not.toBe('Sun');
  });
});
