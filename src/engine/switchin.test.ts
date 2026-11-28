import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {getGen} from '../data/dex';
import type {FormatInfo} from '../data/format';
import {fuse, type Structure} from '../data/fuse';
import {parseTeam} from '../data/paste';
import {createBattle} from './battle';
import {stateCtx} from './ctx';
import {computeBeliefs} from './posterior';
import {myMoveInto, oppMoveInto, predictionSnapshot, switchInTurn} from './predict';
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
