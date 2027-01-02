import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {getGen} from '../data/dex';
import type {FormatInfo} from '../data/format';
import {fuse, type Structure} from '../data/fuse';
import {parseTeam} from '../data/paste';
import {createBattle} from './battle';
import {duelAttack, duelWin, goingScale, koWithin, matchupCell, matrixMemo, orBetter, powerAlong, selfScale, speedOrder, speedShift, takenShift, type MatrixCell, type Shot, type Target} from './matrix';
import {computeBeliefs} from './posterior';

const gen = getGen(0);
const data = (f: string) => JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../public/data', f), 'utf8'));
const info = (data('formats.json').formats as FormatInfo[]).find(f => f.id === 'champions-doubles')!;
const fmt = fuse(info, data('structure-doubles.json') as Structure, null);

const target = (maxHP: number, item = '', ability = '', heal = 0): Target => ({maxHP, item, ability, heal});
/** A hit of `d` for sure; `bare`: its damage once the target's item is gone (a resist berry); `atFull`: on full HP. */
const shot = (d: number, more: Partial<Shot> & {bare?: number; atFull?: number} = {}): Shot => {
  const {bare, atFull, ...rest} = more;
  return {
    dist: (full, held) => new Map([[full && atFull !== undefined ? atFull : !held && bare !== undefined ? bare : d, 1]]),
    type: 'Normal', eff: 1, once: true, breaks: false, acc: 1, sure: false, scale: [1], knocks: false, ...rest,
  };
};
const close = (got: number[], want: number[]) => want.forEach((w, i) => expect(got[i]).toBeCloseTo(w, 9));

describe('hits until a KO', () => {
  it('a sure hit KOs as soon as the hits add up to its HP', () => {
    expect(koWithin(target(200), shot(100))).toEqual([0, 1, 1, 1]);
    expect(koWithin(target(200), shot(99))).toEqual([0, 0, 1, 1]);
    expect(koWithin(target(200), shot(0, {eff: 0}))).toEqual([0, 0, 0, 0]);
  });

  it('each use may miss; Bright Powder a tenth more, not a move that never misses', () => {
    close(koWithin(target(200), shot(200, {acc: 0.8})), [0.8, 0.96, 0.992, 0.9984]);
    close(koWithin(target(200, 'Bright Powder'), shot(200)), [0.9, 0.99, 0.999, 0.9999]);
    expect(koWithin(target(200, 'Bright Powder'), shot(200, {sure: true}))).toEqual([1, 1, 1, 1]);
  });

  it('a Focus Sash or Sturdy holds once from full HP, not against several hits nor Mold Breaker', () => {
    expect(koWithin(target(200, 'Focus Sash'), shot(250))).toEqual([0, 1, 1, 1]);
    expect(koWithin(target(200, 'Focus Sash'), shot(250, {once: false}))).toEqual([1, 1, 1, 1]);
    expect(koWithin(target(200, '', 'Sturdy'), shot(250))).toEqual([0, 1, 1, 1]);
    expect(koWithin(target(200, '', 'Sturdy'), shot(250, {breaks: true}))).toEqual([1, 1, 1, 1]);
    // Focus Band: a tenth of the time, each hit.
    close(koWithin(target(200, 'Focus Band'), shot(250)), [0.9, 0.99, 0.999, 0.9999]);
  });

  it('an Aegislash takes hits in its Shield forme till it attacks, in its Blade forme after', () => {
    // 40 in Shield, 90 in Blade, on 200 HP.
    const hit = (bladeFrom?: number) => shot(0, {dist: (_, __, blade) => new Map([[blade ? 90 : 40, 1]]), bladeFrom});
    expect(koWithin(target(200), hit(1))).toEqual([0, 0, 1, 1]); // 40 + 90 + 90
    expect(koWithin(target(180), hit(0))).toEqual([0, 1, 1, 1]); // it attacked first: 90 + 90
    expect(koWithin(target(180), hit(1))).toEqual([0, 0, 1, 1]);
    expect(koWithin(target(160), hit())).toEqual([0, 0, 0, 1]); // any other: 40 each
  });

  it("a power by its target's HP left falls as it's hurt", () => {
    const half = (hp: number, max: number) => hp / max;
    // 100, then 50, 25, 12 of 200 HP.
    expect(koWithin(target(200), shot(100, {byHP: half}))).toEqual([0, 0, 0, 0]);
    expect(koWithin(target(200), shot(150, {byHP: half}))).toEqual([0, 0, 0, 0]);
    expect(koWithin(target(200), shot(200, {byHP: half}))).toEqual([1, 1, 1, 1]);
  });

  it('Disguise takes the first hit for an eighth of its HP, not through Mold Breaker', () => {
    // 160 - 20 = 140 left after the first: 150 KOs with the second, 130 with the third.
    expect(koWithin(target(160, '', 'Disguise'), shot(150))).toEqual([0, 1, 1, 1]);
    expect(koWithin(target(160, '', 'Disguise'), shot(130))).toEqual([0, 0, 1, 1]);
    expect(koWithin(target(160, '', 'Disguise'), shot(170, {breaks: true}))).toEqual([1, 1, 1, 1]);
  });

  it('a Sitrus Berry heals a quarter at half or below; a resist berry halves only the first hit of its type', () => {
    // 200 - 110 = 90, healed 50 to 140: 30 left after the second.
    expect(koWithin(target(200), shot(110))).toEqual([0, 1, 1, 1]);
    expect(koWithin(target(200, 'Sitrus Berry'), shot(110))).toEqual([0, 0, 1, 1]);
    // Colbur Berry: 60 the first (of 120), then 120 each.
    expect(koWithin(target(200, 'Colbur Berry'), shot(60, {type: 'Dark', eff: 2, bare: 120}))).toEqual([0, 0, 1, 1]);
    expect(koWithin(target(200), shot(60, {type: 'Dark', eff: 2, bare: 120}))).toEqual([0, 1, 1, 1]);
  });

  it('Leftovers heals after each hit, till Knock Off takes it', () => {
    // 55 a hit against 12 back: 157, 114, 71, 28 left after four. Knock Off's first takes it: 145, 90, 35, then down.
    expect(koWithin(target(200, 'Leftovers', '', 12), shot(55))).toEqual([0, 0, 0, 0]);
    expect(koWithin(target(200, 'Leftovers', '', 12), shot(55, {knocks: true}))).toEqual([0, 0, 0, 1]);
  });

  it('hit before (a Fake Out, a hit from its partner): no Focus Sash, Sturdy nor Multiscale till back to full, no Disguise', () => {
    const worn = (t: Target): Target => ({...t, worn: true});
    expect(koWithin(worn(target(200, 'Focus Sash')), shot(250))).toEqual([1, 1, 1, 1]);
    expect(koWithin(worn(target(200, '', 'Sturdy')), shot(250))).toEqual([1, 1, 1, 1]);
    expect(koWithin(worn(target(200, '', 'Multiscale')), shot(200, {atFull: 100}))).toEqual([1, 1, 1, 1]);
    // Its Disguise gone, for an eighth: 140 left, so 150 KOs at once (with its Disguise up, in two: see above).
    expect(koWithin(worn(target(160, '', 'Disguise')), shot(150))).toEqual([1, 1, 1, 1]);
    // 10, then 300 a use: 199 - 10 = 189 doesn't hold; Leftovers takes it back to full, where Sturdy holds again.
    expect(koWithin(worn(target(200, '', 'Sturdy')), shot(10, {scale: [1, 30]}))).toEqual([0, 1, 1, 1]);
    expect(koWithin(worn(target(200, 'Leftovers', 'Sturdy', 12)), shot(10, {scale: [1, 30]}))).toEqual([0, 0, 1, 1]);
  });

  it("Multiscale halves the first hit from full HP; the attacker's own drops weaken the next (Draco Meteor)", () => {
    expect(koWithin(target(200, '', 'Multiscale'), shot(200, {atFull: 100}))).toEqual([0, 1, 1, 1]);
    // 120, then 60, then 40: 200 down by the third.
    expect(koWithin(target(200), shot(120, {scale: [1, 0.5, 1 / 3, 0.25]}))).toEqual([0, 0, 1, 1]);
  });
});

describe('the duel', () => {
  it('both KO in one: the one that moves first wins (a tie, half)', () => {
    expect(duelWin([1, 1, 1, 1], [1, 1, 1, 1], 1)).toBe(1);
    expect(duelWin([1, 1, 1, 1], [1, 1, 1, 1], 0)).toBe(0);
    expect(duelWin([1, 1, 1, 1], [1, 1, 1, 1], 0.5)).toBe(0.5);
  });

  it('fewer hits wins whoever moves first; neither within four is a draw', () => {
    expect(duelWin([0, 1, 1, 1], [0, 0, 1, 1], 0)).toBe(1);
    expect(duelWin([0, 0, 1, 1], [0, 1, 1, 1], 1)).toBe(0);
    expect(duelWin([0, 0, 0, 0], [0, 0, 0, 0], 1)).toBe(0.5);
    // A KO with the first half the time, never after: else a draw.
    expect(duelWin([0.5, 0.5, 0.5, 0.5], [0, 0, 0, 0], 1)).toBe(0.75);
  });
});

describe('Speed that changes from turn to turn', () => {
  it("Scale Shot and Flame Charge raise their user's, Icy Wind lowers its target's; Hammer Arm its user's", () => {
    expect(speedShift('Scale Shot')).toEqual({self: 1, target: 0});
    expect(speedShift('Flame Charge')).toEqual({self: 1, target: 0});
    expect(speedShift('Icy Wind')).toEqual({self: 0, target: -1});
    expect(speedShift('Hammer Arm')).toEqual({self: -1, target: 0});
    expect(speedShift('Earthquake')).toEqual({self: 0, target: 0});
  });

  it('as each side takes it: Clear Body and Clear Amulet stop a drop from the other side, Contrary turns, Simple doubles', () => {
    expect(takenShift(-1, 'Clear Body', '', true)).toBe(0);
    expect(takenShift(-1, '', 'Clear Amulet', true)).toBe(0);
    expect(takenShift(-1, 'Clear Body', '', false)).toBe(-1);
    expect(takenShift(1, 'Contrary', '', false)).toBe(-1);
    expect(takenShift(-1, 'Simple', '', true)).toBe(-2);
  });

  it('the order turn by turn: a stage up from the second turn on outspeeds what was a little faster', () => {
    expect(speedOrder(100, 120, 0, 0)).toBe(0);
    expect(speedOrder(100, 120, 1, 0)).toEqual([0, 1, 1, 1]);
    // Icy Wind: 120 → 80 after the first.
    expect(speedOrder(100, 120, 0, -1)).toEqual([0, 1, 1, 1]);
    // Both 2HKO: second every turn loses; first from the second turn wins.
    expect(duelWin([0, 1, 1, 1], [0, 1, 1, 1], 0)).toBe(0);
    expect(duelWin([0, 1, 1, 1], [0, 1, 1, 1], [0, 1, 1, 1])).toBe(1);
  });
});

describe("its user's own stat changes, use after use", () => {
  it('Draco Meteor: −2 a use; up with Contrary, twice with Simple, the first drop put back by White Herb', () => {
    close(selfScale(gen, 'Draco Meteor', undefined, undefined, 0), [1, 1 / 2, 1 / 3, 1 / 4]);
    close(selfScale(gen, 'Draco Meteor', 'Contrary', undefined, 0), [1, 2, 3, 4]);
    close(selfScale(gen, 'Draco Meteor', 'Simple', undefined, 0), [1, 1 / 3, 1 / 4, 1 / 4]);
    close(selfScale(gen, 'Draco Meteor', undefined, 'White Herb', 0), [1, 1, 1 / 2, 1 / 3]);
  });

  it("Close Combat's drops aren't to the stat it hits with", () => {
    close(selfScale(gen, 'Close Combat', undefined, undefined, 0), [1, 1, 1, 1]);
  });
});

describe('attacks that count in a duel', () => {
  it('not Fake Out nor status moves nor fixed damage nor one that faints its user; a two-turn move only where it fires at once', () => {
    expect(duelAttack(gen, 'Earthquake')).toBe(true);
    expect(duelAttack(gen, 'Fake Out')).toBe(false);
    expect(duelAttack(gen, 'Protect')).toBe(false);
    expect(duelAttack(gen, 'Super Fang')).toBe(false);
    expect(duelAttack(gen, 'Explosion')).toBe(false);
    expect(duelAttack(gen, 'Solar Beam')).toBe(false);
    expect(duelAttack(gen, 'Solar Beam', 'Sun')).toBe(true);
  });
});

describe('one of yours against one of theirs', () => {
  const team = parseTeam(`Garchomp @ Life Orb
Ability: Rough Skin
EVs: 32 Atk / 32 Spe
Jolly Nature
- Earthquake
- Dragon Claw
- Rock Slide
- Protect

Skarmory @ Leftovers
Ability: Sturdy
EVs: 32 HP / 32 Def
Impish Nature
- Brave Bird
- Iron Head
- Roost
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
  const [GARCHOMP, SKARMORY, GENGAR, RILLABOOM] = [0, 1, 2, 3];
  const six = ['Garchomp', 'Incineroar', 'Kingambit', 'Ursaluna', 'Mimikyu', 'Torkoal'];
  const [THEIR_GARCHOMP, INCINEROAR, MIMIKYU, TORKOAL] = [0, 1, 4, 5];
  const battle = createBattle(fmt, team, six, 'test');
  const beliefs = computeBeliefs(fmt, battle).mons;
  const memo = matrixMemo();
  const cells = new Map<string, MatrixCell>();
  const cell = (i: number, j: number) => {
    const k = `${i}|${j}`;
    if (!cells.has(k)) cells.set(k, matchupCell(fmt, gen, battle, beliefs, i, j, memo)!);
    return cells.get(k)!;
  };

  it('Ground into a Flying type: its Earthquake (a spread move) does nothing; Rock Slide is its coverage', () => {
    const c = cell(SKARMORY, THEIR_GARCHOMP);
    const eq = c.theirMoves.find(m => m.move === 'Earthquake')!;
    expect(eq.hi).toBe(0);
    expect(eq.ko).toEqual([0, 0, 0, 0]);
    expect(eq.spread).toBe(true);
    expect(eq.coverage).toBeUndefined();
    expect(c.theirMoves.find(m => m.move === 'Rock Slide')?.coverage).toBe(true);
  }, 30_000);

  it("Mimikyu's Disguise takes your first hit, whatever it is; your Grassy Surge is up", () => {
    const c = cell(GARCHOMP, MIMIKYU);
    expect(c.myMoves.length).toBeGreaterThan(0);
    for (const m of c.myMoves) expect(m.ko[0]).toBe(0);
    expect(cell(RILLABOOM, MIMIKYU).terrain).toBe('Grassy');
  }, 30_000);

  it('your Focus Sash holds against any one hit from full HP; broken first, you win less', () => {
    const c = cell(GENGAR, INCINEROAR);
    expect(c.threat[0]).toBe(0);
    expect(c.threat[3]).toBeGreaterThan(0);
    expect(c.myHold).toBe('Focus Sash');
    // Faster than a Torkoal whose Eruption in its sun KOs from full: it's the Sash that wins it.
    const sun = cell(GENGAR, TORKOAL);
    expect(sun.win).toBeGreaterThan(0.9);
    expect(sun.myBroken).toBeLessThan(0.1);
    const sturdy = cell(SKARMORY, INCINEROAR);
    expect(sturdy.myHold).toBe('Sturdy');
    expect(sturdy.myBroken).toBeLessThanOrEqual(sturdy.win);
    expect(cell(GARCHOMP, INCINEROAR).myBroken).toBeUndefined();
  }, 30_000);

  it("adds up: your best is the square's chance, KO chances only grow, a swing splits the chance by how often it's run", () => {
    for (const i of [GARCHOMP, SKARMORY, GENGAR, RILLABOOM]) for (const j of [THEIR_GARCHOMP, INCINEROAR, MIMIKYU]) cell(i, j);
    for (const c of cells.values()) {
      expect(c.win).toBeGreaterThanOrEqual(0);
      expect(c.win).toBeLessThanOrEqual(1);
      expect(c.myMoves[0].win).toBeCloseTo(c.win, 12);
      for (let k = 1; k < c.myMoves.length; k++) expect(c.myMoves[k].win!).toBeLessThanOrEqual(c.myMoves[k - 1].win!);
      for (const ko of [c.threat, ...c.myMoves.map(m => m.ko), ...c.theirMoves.map(m => m.ko)]) {
        for (let k = 1; k < ko.length; k++) expect(ko[k]).toBeGreaterThanOrEqual(ko[k - 1] - 1e-12);
      }
      expect(c.speed.lo).toBeLessThanOrEqual(c.speed.hi);
      // Its share of your losses: no more than your chance to lose (a draw is no one's).
      expect(c.theirMoves.reduce((t, m) => t + (m.lost ?? 0), 0)).toBeLessThanOrEqual(1 - c.win + 1e-9);
      // Your Focus Sash or Sturdy broken first: never better, and only where there's one.
      expect(c.myBroken === undefined).toBe(c.myHold === undefined);
      if (c.myBroken !== undefined) expect(c.myBroken).toBeLessThanOrEqual(c.win + 1e-9);
      // The chance is linear in how often each of its attacks is run.
      for (const s of c.swing) {
        expect(s.has).toBeLessThanOrEqual(s.not);
        expect(s.p * s.has + (1 - s.p) * s.not).toBeCloseTo(c.win, 9);
      }
    }
    expect([...cells.values()].some(c => c.swing.length > 0)).toBe(true);
  }, 120_000);
});

describe('powers that go by how the duel has gone', () => {
  const first = () => 1;
  const second = () => 0;
  const near = (got: number[], want: number[]) => want.forEach((w, i) => expect(got[i]).toBeCloseTo(w, 1));
  const hit = (d: number, more: Partial<Shot> = {}) => ({shot: shot(d, more), on: target(200), strikes: 1});

  it("Eruption falls with its user's HP: by the hits before it, and this turn's where it moves second", () => {
    const along = powerAlong('eruption', hit(50));
    near(along, [1, 0.75, 0.5, 0.25]);
    near(goingScale([1], along, first), [1, 0.75, 0.5, 0.25]);
    near(goingScale([1], along, second), [0.75, 0.5, 0.25]);
    // A miss leaves it as it was; one that can't land, always.
    near(powerAlong('dragonenergy', hit(100, {acc: 0.5})), [1, 0.75]);
    expect(powerAlong('waterspout', hit(50, {eff: 0}))).toEqual([1, 1, 1, 1, 1]);
    // Its user's own stat changes as well.
    near(goingScale([1, 0.5, 0.5, 0.5], along, first), [1, 0.375, 0.25, 0.125]);
  });

  it('only where its user still stands: one that either KOs it or misses leaves it whole', () => {
    expect(powerAlong('eruption', hit(200, {acc: 0.7}))).toEqual([1, 1, 1, 1, 1]);
  });

  it('Flail rises as its user is hurt, Rage Fist with each hit taken', () => {
    expect(powerAlong('flail', hit(50))).toEqual([1, 1, 2, 4, 4]); // 20 at 200 and 150 HP, 40 at 100, 80 at 50
    expect(powerAlong('ragefist', hit(10))).toEqual([1, 2, 3, 4, 5]);
    expect(powerAlong('ragefist', {...hit(10), strikes: 2})).toEqual([1, 3, 5, 7, 7]);
    expect(powerAlong('ragefist', hit(10, {eff: 0}))).toEqual([1, 1, 1, 1, 1]);
  });

  it('another attack takes over once it has fallen below it, as likely as its user has one', () => {
    const along = powerAlong('eruption', hit(50));
    near(goingScale([1], along, first, [{at: [0.6, 0.6, 0.6, 0.6], p: 1}]), [1, 0.75, 0.6, 0.6]);
    near(goingScale([1], along, first, [{at: [0.6, 0.6, 0.6, 0.6], p: 0.5}]), [1, 0.75, 0.55, 0.425]);
    // The strongest it has: the second only where it hasn't the first.
    expect(orBetter(0.2, 1, [{at: [0.8, 0.8], p: 0.5}, {at: [0.4, 0.4], p: 1}])).toBeCloseTo(0.6, 9);
    expect(orBetter(0.9, 1, [{at: [0.8, 0.8], p: 1}])).toBe(0.9);
  });

  const duel = (mine: string, foe: string) => {
    const b = createBattle(fmt, parseTeam(mine), [foe], 'x');
    return matchupCell(fmt, gen, b, computeBeliefs(fmt, b).mons, 0, 0)!;
  };
  const one = (head: string, nature: string, evs: string, ...moves: string[]) => `${head}\nLevel: 50\nEVs: ${evs}\n${nature} Nature\n${moves.map(m => `- ${m}`).join('\n')}`;

  it('theirs: a Torkoal hit hard before it moves does less with Eruption, its range as its KO chances', () => {
    const at = (move: string) => duel(one('Mudsdale @ Leftovers\nAbility: Stamina', 'Adamant', '32 HP / 32 Atk', move), 'Torkoal');
    const hard = at('High Horsepower');
    const soft = at('Body Press');
    const eruption = (c: MatrixCell) => c.theirMoves.find(m => m.move === 'Eruption')!;
    expect(eruption(soft).ko[0]).toBeGreaterThan(eruption(hard).ko[0] + 0.2);
    expect(soft.threat[0]).toBeGreaterThan(hard.threat[0] + 0.2);
    expect(eruption(soft).hi).toBeGreaterThan(eruption(hard).hi + 20);
  });

  it('theirs: Rage Fist KOs sooner for each hit taken, not for one that does nothing', () => {
    const at = (move: string) => duel(one('Mudsdale @ Leftovers\nAbility: Stamina', 'Adamant', '32 HP / 32 Atk', move), 'Annihilape').theirMoves.find(m => m.move === 'Rage Fist')!;
    const hit = at('Rock Slide');
    const none = at('Body Slam'); // Normal, on a Ghost
    expect(hit.ko[2]).toBeGreaterThan(none.ko[2] + 0.3);
  });

  it('yours: Crush Grip wears off as its target is hurt, and another attack finishes it', () => {
    const grip = (...moves: string[]) => duel(one('Regigigas @ Leftovers\nAbility: Slow Start', 'Adamant', '32 HP / 32 Atk', ...moves), 'Garchomp').myMoves[0];
    expect(grip('Crush Grip').ko[3]).toBeLessThan(0.1);
    expect(grip('Knock Off').ko[1]).toBeLessThan(0.1);
    expect(grip('Crush Grip', 'Knock Off')).toMatchObject({move: 'Crush Grip'});
    expect(grip('Crush Grip', 'Knock Off').ko[1]).toBeGreaterThan(0.5);
  });

  it('yours: Poltergeist fails once its target has eaten its berry, and another attack finishes it', () => {
    const fmtOf = (item: string) => ({...fmt, id: `${fmt.id}-${item}`, species: {...fmt.species, Hippowdon: {...fmt.species.Hippowdon, items: [[item, 1]] as [string, number][], itemsOther: 0}}});
    const hit = (item: string, ...moves: string[]) => {
      const f = fmtOf(item);
      const b = createBattle(f, parseTeam(one('Golurk @ Leftovers\nAbility: Iron Fist', 'Relaxed', '32 HP / 32 Def', ...moves)), ['Hippowdon'], 'x');
      return matchupCell(f, gen, b, computeBeliefs(f, b).mons, 0, 0)!.myMoves.find(m => m.move === 'Poltergeist')!;
    };
    expect(hit('Choice Scarf', 'Poltergeist').ko[3]).toBeGreaterThan(0.5);
    expect(hit('Sitrus Berry', 'Poltergeist').ko[3]).toBeLessThan(0.05);
    expect(hit('Sitrus Berry', 'Poltergeist', 'Ice Punch').ko[3]).toBeGreaterThan(0.5);
  });
});

describe('Stance Change', () => {
  const duel = (mine: string, foe: string) => {
    const b = createBattle(fmt, parseTeam(mine), [foe], 'x');
    return matchupCell(fmt, gen, b, computeBeliefs(fmt, b).mons, 0, 0)!;
  };
  const aegislash = (nature: string, ...moves: string[]) => `Aegislash @ Leftovers\nAbility: Stance Change\nLevel: 50\nEVs: 32 HP / 32 Atk\n${nature} Nature\n${moves.map(m => `- ${m}`).join('\n')}`;

  it("yours: the first hit lands on its Shield forme if it's slower, on its Blade forme if it has attacked first", () => {
    const slow = duel(aegislash('Brave', 'Iron Head'), 'Garchomp');
    const first = duel(aegislash('Brave', 'Shadow Sneak'), 'Garchomp');
    expect(first.threat[0]).toBeGreaterThan(slow.threat[0] + 0.3);
    // Slower, it's in its Blade forme by the second hit.
    expect(slow.threat[1]).toBeGreaterThan(0.8);
  });

  it('theirs: the same, from your side', () => {
    const at = (evs: string, nature: string) => duel(`Kingambit @ Leftovers\nAbility: Defiant\nLevel: 50\nEVs: ${evs}\n${nature} Nature\n- Kowtow Cleave`, 'Aegislash').myMoves[0];
    // Faster than nearly all of them, it hits the Shield; slower than some, the Blade of those.
    const fast = at('32 Atk / 32 Spe', 'Adamant');
    const slow = at('32 Atk', 'Brave');
    expect(slow.ko[0]).toBeGreaterThan(fast.ko[0] + 0.1);
    expect(fast.ko[1]).toBeGreaterThan(0.9);
  });
});
