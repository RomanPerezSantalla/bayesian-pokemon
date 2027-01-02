/**
 * The matchup matrix (team preview): each of yours against each of their six, one on one, as if both led. Their entry
 * abilities go off fastest first (Intimidate, weather, terrain: the slower one's weather stays), then the Megas (theirs
 * counted as its Mega where it holds its stone, yours as the Mega plan has it, as the board does); a spread move hits
 * both of the other side (×0.75), as it would in doubles.
 *
 * Then a duel. Each side uses one attack every turn: yours the one that does best against what it may be, theirs the
 * one that does worst for you of those it has, each as likely as it has it (how often it's run). Who goes first by
 * priority, then Speed (a tie either way); a side wins once its hits have taken all of the other's HP, within four uses
 * (past that neither has: a draw, half each). It's worked out on each set it may have (its spread, item and ability
 * together), so a Choice Scarf set's Speed goes with its own damage, not a Choice Specs set's.
 *
 * Between hits: misses (accuracy, Bright Powder, Compound Eyes, Blizzard in snow…), a Focus Sash or Sturdy holding
 * from full HP, Disguise, a Sitrus or Oran Berry, a resist berry used up, Leftovers, Multiscale gone after the first
 * hit, Knock Off taking the item, the attacker's own stat drops and rises (Draco Meteor, Make It Rain, Torch Song), and
 * Speed going up or down a stage a use, so the order can change from turn to turn (Scale Shot, Flame Charge, Icy Wind).
 * An Aegislash is hit in its Shield forme till it has attacked, in its Blade forme from then on (Stance Change). A power
 * that goes by HP left is what it is by then: its user's (Eruption, Dragon Energy and Water Spout fall as it's hit,
 * Flail rises) or its target's (Crush Grip), as Rage Fist's is by the hits taken. Once it has fallen below another
 * attack its user has, that one is used instead, if no Choice item locks it in; so is it once a Poltergeist's target has
 * used up its item (a Sitrus Berry, a Focus Sash).
 * Not counted: Protect, switching, the partners, status moves, recovery, Trick Room and Tailwind, recoil and contact
 * damage, a move's other second effects (burns, flinches; Defiant against a Speed drop), Fake Out. So where yours has a
 * Focus Sash or Sturdy, your chance should something break it first (a Fake Out, a hit from its partner) is given too.
 */
import type {Field, Move, Pokemon} from '@smogon/calc';
import {isDamagingMove, move as dexMove, toID, type Gen} from '../data/dex';
import type {FormatData} from '../data/format';
import {SEEDS} from './abilities';
import {initialSnapshot} from './battle';
import {finalSpeed, heldItem, makeField, makeMove, makePokemon, movePriority, runCalc, type DamageOutcome, type MonSpec} from './calc';
import {accuracyOf, FIRES_IN, SEED_STAT} from './combo';
import {assuming, stateCtx} from './ctx';
import {berryApplies, defaultCondition, hypView, itemClasses, megaFormeOf, mySpec, oppOrderKey, relevantStats, usesAllStats, type Ctx, type HypView} from './likelihood';
import {DAMAGE_NOT_FROM_STATS, moveFx} from './moves';
import type {MonBelief, MoveBelief} from './posterior';
import {hitsOnce, predictionSnapshot, PRUNE, reprSpec, speedProfile, spreadTargets, type TurnOf} from './predict';
import {POWER_BY_OWN_HP, POWER_BY_TARGET_HP} from './power';
import {NO_ITEM} from './prior';
import {applyEntryAbilities} from './state';
import type {Battle, MonCondition, MonRef, Snapshot} from './types';

/** Uses counted: two sides neither of which has KO'd the other within four are a draw. */
export const MATRIX_USES = 4;

/** Their attacks counted: on this share of their sets or more (or seen), the ten most often run. */
const THEIR_MIN = 0.03;
const THEIR_MOST = 10;

/**
 * Attacks no use in a duel: those that work only on their user's first turn out (Fake Out, First Impression), or need
 * what a duel hasn't got (Upper Hand a priority move, Focus Punch no hit first, Belch a berry eaten, Dream Eater
 * sleep…). Nor those that faint their user (Explosion, Final Gambit: see duelAttack).
 */
const NOT_IN_DUEL = new Set(['fakeout', 'firstimpression', 'upperhand', 'focuspunch', 'belch', 'dreameater', 'lastresort', 'shelltrap', 'steelroller', 'fling']);

/** Abilities that soften a hit at full HP: gone once it's been hit. */
const FULL_HP_SHIELDS = new Set(['Multiscale', 'Shadow Shield']);

const MOLD_BREAKERS = ['Mold Breaker', 'Teravolt', 'Turboblaze'] as const;
const ALL_STATS = [0, 1, 2, 3, 4, 5];

/** An attack that counts in a duel, the turn's weather given (a two-turn move only where it fires at once). */
export function duelAttack(gen: Gen, move: string, weather?: string): boolean {
  const id = toID(move);
  if (!isDamagingMove(gen, move) || DAMAGE_NOT_FROM_STATS.has(id) || NOT_IN_DUEL.has(id) || moveFx(move).sd) return false;
  return !moveFx(move).chg || (!!weather && FIRES_IN[id] === weather);
}

const stageMult = (s: number) => (s >= 0 ? (2 + s) / 2 : 2 / (2 - s));

/** The stat an attack hits with, as its user's own stages count: Attack, Sp. Atk, Defense (Body Press); none (Foul Play). */
function hitStat(gen: Gen, move: string): 'atk' | 'spa' | 'def' | null {
  const id = toID(move);
  if (id === 'foulplay') return null;
  if (id === 'bodypress') return 'def';
  const cat = gen.moves.get(id)?.category;
  return cat === 'Physical' ? 'atk' : cat === 'Special' ? 'spa' : null;
}

/**
 * Each use's damage against the first's, from what the move does to its user's stat: Draco Meteor's −2 (+2 with
 * Contrary), Make It Rain's, Torch Song's +1. White Herb puts the first drop back. `stage0`: the stage it starts at.
 */
export function selfScale(gen: Gen, move: string, ability: string | undefined, item: string | undefined, stage0: number, n = MATRIX_USES): number[] {
  const stat = hitStat(gen, move);
  const fx = moveFx(move);
  let d = stat ? (fx.sb?.[stat] ?? 0) + (fx.sec ?? []).filter(s => s.ch >= 100).reduce((t, s) => t + (s.sb?.[stat] ?? 0), 0) : 0;
  if (ability === 'Contrary') d = -d;
  if (ability === 'Simple') d *= 2;
  const out = [1];
  let stage = stage0;
  let herb = item === 'White Herb';
  for (let k = 1; k < n; k++) {
    const next = Math.max(-6, Math.min(6, stage + d));
    if (next < stage && herb) herb = false;
    else stage = next;
    out.push(stageMult(stage) / stageMult(stage0));
  }
  return out;
}

/** Speed stages an attack changes, each use: its user's own (Scale Shot, Flame Charge) and its target's (Icy Wind, Electroweb). */
export function speedShift(move: string): {self: number; target: number} {
  const fx = moveFx(move);
  const sure = (fx.sec ?? []).filter(x => x.ch >= 100);
  return {
    self: (fx.sb?.spe ?? 0) + sure.reduce((t, x) => t + (x.sb?.spe ?? 0), 0),
    target: sure.reduce((t, x) => t + (x.b?.spe ?? 0), 0),
  };
}

/** Abilities that keep the other side from lowering their holder's stats. */
const DROP_GUARDS = new Set(['Clear Body', 'White Smoke', 'Full Metal Body', 'Mirror Armor']);

/** A stage change as its holder takes it: Contrary turns it, Simple doubles it; a drop from the other side, Clear Body or a Clear Amulet stops. */
export function takenShift(d: number, ability: string, item: string, fromFoe: boolean): number {
  if (!d) return 0;
  if (fromFoe && d < 0 && (DROP_GUARDS.has(ability) || item === 'Clear Amulet')) return 0;
  return ability === 'Contrary' ? -d : ability === 'Simple' ? 2 * d : d;
}

/**
 * Who moves first each turn (yours 1, theirs 0, a tie ½) at the same priority, from the two Speeds and the stages each
 * side's goes up or down a turn: one number where neither changes, else one a turn.
 */
export function speedOrder(mine: number, theirs: number, myShift: number, theirShift: number, n = MATRIX_USES): number | number[] {
  const cmp = (a: number, b: number) => (a > b ? 1 : a < b ? 0 : 0.5);
  if (!myShift && !theirShift) return cmp(mine, theirs);
  const at = (v: number, stage: number) => Math.floor(v * stageMult(Math.max(-6, Math.min(6, stage))));
  return Array.from({length: n}, (_, t) => cmp(at(mine, t * myShift), at(theirs, t * theirShift)));
}

/** The one being hit: its max HP, its item and ability (what goes off between hits), and what it heals at each turn's end. */
export interface Target {
  maxHP: number;
  item: string;
  ability: string;
  heal: number;
  /**
   * It's been hit before (a Fake Out, a hit from its partner): it starts a HP short of full, so no Focus Sash, Sturdy nor
   * Multiscale holds till it's back to full; a Disguise is gone (for an eighth of its HP). That hit's damage aside.
   */
  worn?: boolean;
}

/** One attack, used turn after turn. */
export interface Shot {
  /**
   * Its damage in HP, as likely as each: on full HP or not (Multiscale), the target holding its item or not (eaten,
   * knocked off), an Aegislash in its Blade forme or not.
   */
  dist(full: boolean, held: boolean, blade: boolean): Map<number, number>;
  /** An Aegislash hit: the first use that finds it in its Blade forme, 0 where it attacks first, 1 where it's hit first. */
  bladeFrom?: number;
  /** Its type as it lands, and the type multiplier (0: nothing lands). */
  type: string;
  eff: number;
  /** It hits once (a Focus Sash or Sturdy holds against it), and its user's Mold Breaker gets past Sturdy and Disguise. */
  once: boolean;
  breaks: boolean;
  /** Its chance to hit, the target's Bright Powder aside; and whether it never misses (past Bright Powder too). */
  acc: number;
  sure: boolean;
  /** Each use's damage against the first's (its user's own stat changes). */
  scale: readonly number[];
  /** Its power by its target's HP left, against its power at full HP (Crush Grip). */
  byHP?: (hp: number, max: number) => number;
  /** Knock Off: the target's item goes with the hit. */
  knocks: boolean;
}

/**
 * The chance `s` has KO'd `t` within 1, 2… `n` uses, from full HP (or hit before: `worn`): misses, rolls, and what
 * comes between hits (a Focus Sash or Sturdy from full HP, Disguise, a Sitrus or Oran Berry at half, a resist berry
 * used up, Knock Off, Leftovers at each turn's end).
 */
export function koWithin(t: Target, s: Shot, n = MATRIX_USES): number[] {
  return takes(t, s, n).ko;
}

/**
 * What `power` comes to on average, by the HP `t` has left, before the first of `s`'s hits and after each of `n`, where
 * it's still standing: the power of `t`'s own Eruption.
 */
export function powerLeft(t: Target, s: Shot, power: (hp: number, max: number) => number, n = MATRIX_USES): number[] {
  return takes(t, s, n, power).left;
}

function takes(t: Target, s: Shot, n: number, power?: (hp: number, max: number) => number): {ko: number[]; left: number[]} {
  const max = t.maxHP;
  const hitP = s.acc * (!s.sure && t.item === 'Bright Powder' ? 0.9 : 1);
  const sturdy = s.once && t.ability === 'Sturdy' && !s.breaks;
  const sash = s.once && t.item === 'Focus Sash';
  const band = t.item === 'Focus Band';
  const heals = t.heal > 0 && (t.item === 'Leftovers' || t.item === 'Black Sludge');
  const berry = t.item === 'Sitrus Berry' ? Math.floor(max / 4) : t.item === 'Oran Berry' ? 10 : 0;
  const resist = berryApplies(t.item, s.type, s.eff);
  // A state as one number (7 Dec: as a string key, a Scale Shot's many rolls took seconds a square): the HP left,
  // whether it still holds its item (it only ever loses it), whether Disguise is still up.
  const code = (hp: number, held: boolean, disguise: boolean) => hp * 4 + (held ? 2 : 0) + (disguise ? 1 : 0);
  const disguised = t.ability === 'Disguise';
  const start = !t.worn ? max : disguised ? max - Math.floor(max / 8) : Math.max(1, max - 1);
  let states = new Map<number, number>([[code(start, t.item !== '', disguised && !s.breaks && !t.worn), 1]]);
  // Each case's rolls, least first, with the chance of each roll or a bigger one (the KOs taken in one go).
  const sorted = new Map<number, {d: number[]; q: number[]; tail: number[]}>();
  const rollsOf = (full: boolean, held: boolean, blade: boolean) => {
    const k = (blade ? 4 : 0) + (full ? 2 : 0) + (held ? 1 : 0);
    let r = sorted.get(k);
    if (!r) {
      const pairs = [...s.dist(full, held, blade)].sort((a, b) => a[0] - b[0]);
      const tail = new Array<number>(pairs.length + 1).fill(0);
      for (let i = pairs.length - 1; i >= 0; i--) tail[i] = tail[i + 1] + pairs[i][1];
      r = {d: pairs.map(x => x[0]), q: pairs.map(x => x[1]), tail};
      sorted.set(k, r);
    }
    return r;
  };
  const out: number[] = [];
  const left = power ? [power(start, max)] : [];
  let ko = 0;
  for (let k = 0; k < n && states.size; k++) {
    const next = new Map<number, number>();
    const add = (hp: number, held: boolean, disguise: boolean, p: number) => {
      if (p <= 0) return;
      if (heals && held) hp = Math.min(max, hp + t.heal);
      const c = code(hp, held, disguise);
      next.set(c, (next.get(c) ?? 0) + p);
    };
    const use = s.scale[k] ?? s.scale[s.scale.length - 1] ?? 1;
    const blade = s.bladeFrom !== undefined && k >= s.bladeFrom;
    for (const [c, p0] of states) {
      const hp0 = Math.floor(c / 4);
      const held0 = (c & 2) !== 0;
      const disguise = (c & 1) !== 0;
      const f = s.byHP ? use * s.byHP(hp0, max) : use;
      const dmg = (d0: number) => (f === 1 ? d0 : Math.floor(d0 * f));
      if (hitP < 1) add(hp0, held0, disguise, p0 * (1 - hitP));
      const pHit = p0 * hitP;
      if (s.eff === 0) {
        add(hp0, held0, disguise, pHit);
        continue;
      }
      if (disguise) {
        // Disguise takes the hit: an eighth of its HP, and it's gone.
        add(hp0 - Math.floor(max / 8), held0, false, pHit);
        continue;
      }
      const r = rollsOf(hp0 === max, held0, blade);
      // From full HP a Focus Sash or Sturdy holds; a Focus Band may, from any HP.
      const holds = (hp0 === max && (sturdy || (sash && held0))) || (band && held0);
      // The rolls that take all it has left, unless something holds: at once.
      let end = r.d.length;
      if (!holds) {
        let lo = 0;
        while (lo < end) {
          const mid = (lo + end) >> 1;
          if (dmg(r.d[mid]) >= hp0) end = mid;
          else lo = mid + 1;
        }
        ko += pHit * r.tail[end];
      }
      for (let i = 0; i < end; i++) {
        const d0 = r.d[i];
        const p = pHit * r.q[i];
        const d = dmg(d0);
        let hp = hp0;
        let held = held0;
        if (d >= hp) {
          if (hp === max && (sturdy || (sash && held))) {
            hp = 1;
            if (sash && held) held = false;
          } else if (band && held) {
            ko += 0.9 * p;
            add(1, held, false, 0.1 * p);
            continue;
          } else {
            ko += p;
            continue;
          }
        } else hp -= d;
        if (held && d0 > 0 && resist) held = false;
        if (held && berry && hp <= max / 2) [hp, held] = [Math.min(max, hp + berry), false];
        if (s.knocks && d0 > 0) held = false;
        add(hp, held, false, p);
      }
    }
    out.push(Math.min(1, ko));
    states = next;
    if (power) {
      let p = 0;
      let sum = 0;
      for (const [c, q] of states) {
        p += q;
        sum += q * power(Math.floor(c / 4), max);
      }
      left.push(p > 0 ? sum / p : left[left.length - 1]);
    }
  }
  while (out.length < n) out.push(Math.min(1, ko));
  while (power && left.length <= n) left.push(left[left.length - 1]);
  return {ko: out, left};
}

/** An attack whose power goes by how the duel has gone for its user: its HP left, or the hits it has taken (Rage Fist). */
const goesBy = (move: string): string | undefined => {
  const id = toID(move);
  return id === 'ragefist' || POWER_BY_OWN_HP[id] ? id : undefined;
};

/** Attacks whose power falls as the duel goes on, so that another may do more by then (Poltergeist fails once its target's item is used up). */
const FALLS = new Set(['poltergeist', 'eruption', 'waterspout', 'dragonenergy', ...Object.keys(POWER_BY_TARGET_HP)]);

/** Its user's other attacks, the strongest first: each one's damage, use by use, against the falling one's first; how likely it has it. */
export type Instead = readonly {at: readonly number[]; p: number}[];

/** What use `i` comes to where it would do `s` (against its first): another attack's damage, where its user has one that does more. */
export function orBetter(s: number, i: number, instead: Instead): number {
  let sum = 0;
  let none = 1;
  for (const {at, p} of instead) {
    sum += none * p * Math.max(s, at[i]);
    none *= 1 - p;
  }
  return sum + none * s;
}

/**
 * The attacks used instead of one that falls (`hit`: its first use's damage, misses counted), from its user's others:
 * to a twentieth, so alike ones are worked out once. One whose own use weakens it (Draco Meteor) is taken from its first.
 */
const insteadOf = (hit: number, others: readonly {hit: number; p: number; scale: readonly number[]}[]): Instead =>
  (hit <= 0 ? [] : others
    .map(o => ({p: o.p, at: Array.from({length: MATRIX_USES}, (_, i) => Math.round((20 * o.hit * (o.scale[Math.max(0, i - 1)] ?? 1)) / hit) / 20)}))
    .filter(o => o.p > 0 && o.at.some(x => x > 0))
    .sort((a, b) => b.at[1] - a.at[1]));
/** A Poltergeist once its target has used up its item: its user's other attack, as its first hit `first` scaled to that, or nothing. */
const itemSpent = (first: DamageOutcome, instead: Instead): Map<number, number> => {
  const f = orBetter(0, 0, instead);
  const out = new Map<number, number>();
  for (const [d, q] of first.dist) out.set(Math.floor(d * f), (out.get(Math.floor(d * f)) ?? 0) + q);
  return out;
};
const insteadKey = (instead: Instead) => instead.map(o => `${o.at.join()}:${o.p.toFixed(2)}`).join(';');

/** One attack of a duel: what it hits, and how many hits it lands a use. `id`: the same attack, the same. */
export interface Attack {
  id: string;
  shot: Shot;
  on: Target;
  strikes: number;
}

/**
 * The power of `move` (one `goesBy` names), against its first at full HP, once its user has taken 0, 1… `n` uses of
 * `theirs`: on average where it's still standing (where it isn't, it has lost already).
 */
export function powerAlong(move: string, theirs: Omit<Attack, 'id'>, n = MATRIX_USES): number[] {
  const {shot, on, strikes} = theirs;
  // Rage Fist: 50 more for each hit, to 350, seven times its first.
  if (move === 'ragefist') return Array.from({length: n + 1}, (_, j) => 1 + (shot.eff === 0 ? 0 : Math.min(6, j * shot.acc * strikes)));
  return powerLeft(on, shot, POWER_BY_OWN_HP[move], n);
}

/**
 * Each use's damage against the first's, from its user's own stat changes (`own`) and its power after each use of theirs
 * (`along`): one for each turn before, and this turn's where it moves second (`first`: how likely it moves first).
 * Another attack's (`instead`) where it has fallen below that.
 */
export function goingScale(own: readonly number[], along: readonly number[], first: (turn: number) => number, instead: Instead = [], n = MATRIX_USES): number[] {
  // To a hundredth, so alike ones are worked out once.
  return Array.from({length: n}, (_, i) =>
    Math.round(100 * orBetter((own[i] ?? own[own.length - 1] ?? 1) * (first(i) * along[i] + (1 - first(i)) * along[i + 1]), i, instead)) / 100);
}

/** An attack as a duel takes it: itself, and its KO chances where each use's damage is as `scale` has it (see stanced: `first`). */
interface Live {
  instead: Instead;
  attack(worn?: boolean): Attack;
  koAt(scale: readonly number[], first: number, worn?: boolean): readonly number[];
}

const NEVER: readonly number[] = [0, 0, 0, 0];

/** Stance Change: one it's hit as in its Shield forme till it attacks, in its Blade forme after (calc.ts). */
const stanceChanges = (species: string) => /^aegislash/.test(toID(species));

/**
 * The KO chances on a Pokémon that moves first on the first turn as likely as `first`: `ko` where it's hit first,
 * `blade` where it has attacked by then (an Aegislash, in its Blade forme for that hit too; any other has none).
 */
const stanced = (ko: readonly number[], blade: readonly number[] | undefined, first: number): readonly number[] =>
  (!blade || first <= 0 ? ko : first >= 1 ? blade : ko.map((q, i) => q * (1 - first) + blade[i] * first));

/**
 * Your chance to win a duel: your KO chances within 1..4 uses `a`, theirs `b`, and how likely you move first (every
 * turn, or turn by turn where a Speed changes). Neither within four: a draw, half each.
 */
export function duelWin(a: readonly number[], b: readonly number[], first: number | readonly number[]): number {
  let w = 0;
  let prev = 0;
  for (let i = 0; i < a.length; i++) {
    const pa = a[i] - prev;
    prev = a[i];
    if (pa <= 0) continue;
    const same = b[i] - (i ? b[i - 1] : 0);
    w += pa * (1 - b[i] + (typeof first === 'number' ? first : first[i]) * same);
  }
  return w + 0.5 * (1 - a[a.length - 1]) * (1 - b[b.length - 1]);
}

/** KO chances of yours and of theirs, one attack met with the other: given for those whose power goes by how it has gone. */
interface Met {
  mine?: readonly number[];
  theirs?: readonly number[];
  /** What each one's first use does, against what it would at full HP (hurt before it moves, Eruption's does less). */
  mineAt?: number;
  theirsAt?: number;
}

/** One attack's hits on one Pokémon over the sets it may have (their side's: over the sets of the one using it). */
export interface MatrixMove {
  move: string;
  /** Its type as it lands, and the multiplier (likeliest case). */
  type: string;
  eff: number;
  /** % of the target's max HP, its first use (95% range over rolls and sets; its power by then, for Eruption and the like). */
  lo: number;
  hi: number;
  /** The chance it has KO'd within 1, 2, 3, 4 uses, from full HP. */
  ko: number[];
  /** Its chance to hit (the likeliest case); its priority. */
  acc: number;
  pr: number;
  /** It hits both of the other side (×0.75 each). */
  spread?: boolean;
  /** It hits more than once (no Focus Sash nor Sturdy holds against it). */
  multi?: boolean;
  /** The Speed stages it changes each use, its user's and its target's (Scale Shot, Icy Wind). */
  speShift?: {self: number; target: number};
  /** Yours: your chance in the duel using it. */
  win?: number;
  /**
   * Theirs: how often it's run (seen: certain); how often it's the one it uses against your best; and how much of your
   * chance to lose comes from it (of all the cases, those it has it, uses it and KOs yours first with it; a draw, neither
   * KO'd within four, is no one's).
   */
  p?: number;
  seen?: boolean;
  used?: number;
  lost?: number;
  /** Theirs: a type none of the attacker's own is (coverage). */
  coverage?: boolean;
}

/** One of yours against one of theirs (see the file's head). */
export interface MatrixCell {
  mine: number;
  theirs: number;
  /** Your chance to win the duel. */
  win: number;
  /** Your attacks, best first (the first is the one counted). */
  myMoves: MatrixMove[];
  /** Its attacks, most run first. */
  theirMoves: MatrixMove[];
  /** The chance it has KO'd yours within 1..4 uses, with the worst for you it has each time, as likely as it has it. */
  threat: number[];
  /** Speeds (same priority): yours, theirs (95% range, likeliest), and how likely it moves first (a tie, half). */
  speed: {mine: number; lo: number; hi: number; mode: number; theyFirst: number};
  /** Its Choice Scarf: how likely it holds one, and its Speed then. */
  scarf?: {p: number; lo: number; hi: number};
  /** Counted as Mega Evolving: yours (its Mega), theirs (its Mega, and how likely it holds the stone). */
  myMega?: string;
  theirMega?: {forme: string; p: number};
  /** The field once both are in (their likeliest entry abilities, then the Megas). */
  weather?: string;
  terrain?: string;
  /** Yours: a Focus Sash or Sturdy, holding against one hit from full HP. */
  myHold?: 'Focus Sash' | 'Sturdy';
  /**
   * With `myHold`: your chance should yours have been hit before (a Fake Out, a hit from its partner), so it doesn't
   * hold; that hit's damage aside.
   */
  myBroken?: number;
  /** Its Focus Sash and Sturdy, as often as it has each (where either is on a twentieth of its sets or more). */
  theirHold?: {sash: number; sturdy: number};
  /** Its attacks that change the outcome most: your chance should it have it, and should it not (`p`: how often run). */
  swing: {move: string; p: number; has: number; not: number}[];
}

/** What's kept across the cells of one battle: their sets, pooled (the calcs are each cell's own). */
export interface MatrixMemo {
  views: Map<string, JointView[]>;
}
export const matrixMemo = (): MatrixMemo => ({views: new Map()});

/** Their hypotheses pooled on all they are (forme, every stat, item, ability): one stands for each. */
interface JointView {
  h: number;
  v: HypView;
  w: number;
  forme: number;
}

interface MyAttack {
  mv: Move;
  classes: Map<string, string>;
  once: boolean;
  breaks: boolean;
  acc: number;
  sure: boolean;
  pr: number;
  spread: boolean;
  scale: number[];
  knocks: boolean;
}

interface TheirAttack {
  mv: Move;
  classes: Map<string, string>;
  physical: boolean;
  sure: boolean;
  spread: boolean;
  knocks: boolean;
  stat: 'atk' | 'spa' | 'def' | null;
}

/** One turn as both lead (one per entry ability and seed of theirs that changes it). */
interface TurnInfo {
  id: number;
  snap: Snapshot;
  me: MonCondition;
  opp: MonCondition;
  spec: MonSpec;
  attacker: Pokemon;
  defender: Pokemon;
  fieldMe: Field;
  fieldOpp: Field;
  myItem: string;
  myMax: number;
  target: Target;
  /** Yours hit before, where it has a Focus Sash or Sturdy (`myBroken`). */
  worn?: Target;
  speed: number;
  mine: Map<string, MyAttack>;
  theirs: Map<string, TheirAttack>;
  speeds: Map<string, [number, number]>;
  prs: Map<string, number>;
}

const effOf = (r: DamageOutcome) => ([...r.dist.keys()].every(d => d <= 0) ? 0 : r.effectiveness);

/** A calc's damage on average, over its rolls. */
function meanDamage(r: DamageOutcome): number {
  let t = 0;
  let w = 0;
  for (const [d, q] of r.dist) {
    t += d * q;
    w += q;
  }
  return w ? t / w : 0;
}

/** The 2.5% and 97.5% points of weighted values. */
function range(points: [number, number][]): {lo: number; hi: number} {
  points.sort((a, b) => a[0] - b[0]);
  const total = points.reduce((t, [, w]) => t + w, 0);
  const q = (x: number) => {
    let c = 0;
    for (const [v, w] of points) if ((c += w) >= x * total) return v;
    return points.length ? points[points.length - 1][0] : 0;
  };
  return {lo: q(0.025), hi: q(0.975)};
}

/** Their attacks counted: as often as each is run, the ten most often (those seen first). */
export function theirAttacks(gen: Gen, b: MonBelief): MoveBelief[] {
  return b.moves.filter(m => (m.revealed || m.p >= THEIR_MIN) && duelAttack(gen, m.name, FIRES_IN[toID(m.name)]))
    .sort((x, y) => Number(y.revealed) - Number(x.revealed) || y.p - x.p).slice(0, THEIR_MOST);
}

/**
 * Yours in `mine` against theirs in `theirs`, one on one (see the file's head). `memo`: kept across the cells of one
 * battle (the worker keeps it while the battle's six, your team and the Mega plan stay the same).
 */
export function matchupCell(
  fmt: FormatData, gen: Gen, battle: Battle, beliefs: readonly (MonBelief | null)[], mine: number, theirs: number,
  memo: MatrixMemo = matrixMemo(),
): MatrixCell | null {
  const B0 = beliefs[theirs];
  const set = battle.myTeam[mine];
  if (!B0 || !set) return null;
  const doubles = fmt.gameType === 'doubles';
  const plan = battle.megaPlan ?? {};
  const others = beliefs as (MonBelief | null)[];
  // The other one on each side is there only as a spread move's second target: one of yours that can't take your
  // side's Mega (so it brings no weather), one of theirs (whose Mega isn't counted: no `others` below).
  const myOther = battle.myTeam.findIndex((s, k) => k !== mine && k !== plan.me && !megaFormeOf(gen, s));
  const theirOther = battle.oppPreview.findIndex((_, k) => k !== theirs);
  const fresh = initialSnapshot(fmt, battle.myTeam, battle.oppPreview.length);
  const base: Snapshot = {
    ...fresh,
    active: {
      me: doubles ? [mine, myOther >= 0 ? myOther : null] : [mine],
      opp: doubles ? [theirs, theirOther >= 0 ? theirOther : null] : [theirs],
    },
  };
  const ctx = stateCtx(fmt, gen, battle, others);
  const lctx: Ctx = {fmt, gen, battle, spaces: []};
  const meRef: MonRef = {side: 'me', slot: mine};
  const oppRef: MonRef = {side: 'opp', slot: theirs};
  const speedOf = (s: Snapshot) => {
    const c = s.mons[`me${mine}`];
    return finalSpeed(gen, makePokemon(gen, mySpec(gen, fmt, set, c), c), makeField(fmt.gameType, s.field, 'me'));
  };
  // Entry abilities go off fastest first, before the Megas.
  const order = speedOf(base) >= speedProfile(fmt, gen, battle, B0, base).mode ? [meRef, oppRef] : [oppRef, meRef];
  const counted = predictionSnapshot(gen, battle, base, B0, true, [], {fmt});
  const B = counted.belief ?? B0;
  const oppCond = counted.snap.mons[`opp${theirs}`] ?? defaultCondition(100);
  // This cell's calcs and KO chances.
  const calcs = new Map<string, DamageOutcome>();
  const kos = new Map<string, number[]>();

  const turnMemo = new Map<string, Snapshot>();
  const alike = new Map<string, Snapshot>();
  const turnOf: TurnOf = (ability, item) => {
    // Of its items, only a seed changes the turn (the calcs have the others).
    const seed = SEED_STAT[item] ? item : '';
    const k = `${ability}|${seed}`;
    let s = turnMemo.get(k);
    if (!s) {
      const entered = applyEntryAbilities(assuming(ctx, theirs, ability, seed), base, order);
      const made = predictionSnapshot(gen, battle, entered, B0, true, [], {fmt}).snap;
      const c = made.mons[`opp${theirs}`];
      if (seed && c && made.field.terrain && SEEDS[made.field.terrain] === seed) {
        const stat = SEED_STAT[seed];
        made.mons[`opp${theirs}`] = {...c, boosts: {...c.boosts, [stat]: Math.min(6, (c.boosts[stat] ?? 0) + 1)}, itemGone: true};
      }
      const print = JSON.stringify(made);
      s = alike.get(print) ?? made;
      alike.set(print, s);
      turnMemo.set(k, s);
    }
    return s;
  };

  const theirList = theirAttacks(gen, B);
  const myNames = [...new Set(set.moves)].filter(x => duelAttack(gen, x, FIRES_IN[toID(x)]));

  let ids = 0;
  const infos = new Map<Snapshot, TurnInfo>();
  const infoOf = (s: Snapshot): TurnInfo => {
    const found = infos.get(s);
    if (found) return found;
    const me = s.mons[`me${mine}`];
    const opp = s.mons[`opp${theirs}`];
    const spec = mySpec(gen, fmt, set, me);
    // Attacking, an Aegislash is in its Blade forme (Stance Change).
    const attacker = makePokemon(gen, spec, {...me, blade: true});
    const defender = makePokemon(gen, spec, me);
    const fieldMe = makeField(fmt.gameType, s.field, 'me', {charge: me.charged});
    const fieldOpp = makeField(fmt.gameType, s.field, 'opp', {charge: opp.charged});
    const myItem = heldItem(me, set.item) ?? '';
    const myMax = defender.maxHP();
    const heal = myItem === 'Leftovers' || (myItem === 'Black Sludge' && defender.types.includes('Poison' as never)) ? Math.floor(myMax / 16) : 0;
    const target: Target = {maxHP: myMax, item: myItem, ability: spec.ability ?? '', heal};
    const info: TurnInfo = {
      id: ids++, snap: s, me, opp, spec, attacker, defender, fieldMe, fieldOpp, myItem, myMax, target,
      ...(myItem === 'Focus Sash' || target.ability === 'Sturdy' ? {worn: {...target, worn: true}} : {}),
      speed: finalSpeed(gen, makePokemon(gen, spec, me), makeField(fmt.gameType, s.field, 'me')),
      mine: new Map(), theirs: new Map(), speeds: new Map(), prs: new Map(),
    };
    for (const x of myNames) {
      if (!duelAttack(gen, x, s.field.weather)) continue;
      const targets = spreadTargets(gen, fmt, s, meRef, x);
      const mv = makeMove(gen, x, {targets, ...(toID(x) === 'dragondarts' && doubles ? {hits: 1} : {})});
      const classes = itemClasses(B.space, (fi, item) => runCalc(gen, attacker,
        makePokemon(gen, reprSpec(fmt, B.space.formes[fi], opp, item), opp), mv, fieldMe), () => false);
      const stat = hitStat(gen, x);
      info.mine.set(x, {
        mv, classes, once: hitsOnce(mv, attacker), breaks: attacker.hasAbility(...MOLD_BREAKERS),
        acc: accuracyOf(x, spec.ability, myItem, s.field.weather, dexMove(gen, x)?.category === 'Physical'), sure: !!moveFx(x).nm,
        pr: movePriority(gen, x, spec.ability, true, s.field), spread: targets > 1,
        scale: selfScale(gen, x, spec.ability, myItem, stat ? me.boosts[stat] ?? 0 : 0), knocks: moveFx(x).it === 'knock',
      });
    }
    for (const {name: m} of theirList) {
      if (!duelAttack(gen, m, s.field.weather)) continue;
      const targets = spreadTargets(gen, fmt, s, oppRef, m);
      const mv = makeMove(gen, m, {targets, ...(toID(m) === 'dragondarts' && doubles ? {hits: 1} : {})});
      const classes = itemClasses(B.space, (fi, item) => runCalc(gen,
        makePokemon(gen, reprSpec(fmt, B.space.formes[fi], opp, item), {...opp, blade: true}), defender, mv, fieldOpp), () => false);
      info.theirs.set(m, {
        mv, classes, physical: dexMove(gen, m)?.category === 'Physical', sure: !!moveFx(m).nm, spread: targets > 1,
        knocks: moveFx(m).it === 'knock', stat: hitStat(gen, m),
      });
    }
    infos.set(s, info);
    return info;
  };

  /** One of your attacks on one of its sets: the first hit's calc, and its KO chances. */
  type MyShot = {calc: DamageOutcome; ko: number[]; blade?: {calc: DamageOutcome; ko: number[]}} & Live;
  const myShot = (ti: TurnInfo, x: string, jv: JointView): MyShot | null => {
    const a = ti.mine.get(x);
    if (!a) return null;
    const v = jv.v;
    const rel = usesAllStats(v.ability) ? ALL_STATS : relevantStats(gen, x, 'defender', '');
    const cls = a.classes.get(`${jv.forme}|${v.item}`) ?? v.item;
    const at = `m|${ti.id}|${x}|${jv.forme}|${v.pre}|${rel.map(i => v.stats[i]).join('/')}|${v.ability}`;
    const calc = (full: boolean, held: boolean, blade = false) => {
      const c = held ? cls : 'n';
      const soft = !full && FULL_HP_SHIELDS.has(v.ability);
      const key = `${at}|${c}|${soft ? 'f' : 'F'}${blade ? 'b' : ''}`;
      let r = calcs.get(key);
      if (!r) {
        const spec = c === 'n' ? {...v.spec, item: NO_ITEM} : v.spec;
        r = runCalc(gen, ti.attacker, makePokemon(gen, spec, blade ? {...ti.opp, blade} : ti.opp, 0, soft ? v.stats[0] - 1 : v.stats[0]), a.mv, ti.fieldMe);
        calcs.set(key, r);
      }
      return r;
    };
    const first = calc(true, true);
    const item = ti.opp.itemGone ? '' : v.item;
    // Once it has fallen, your best other attack of the same priority, unless a Choice item locks it in.
    const falls = FALLS.has(toID(x)) && !ti.myItem.startsWith('Choice ');
    const instead: Instead = !falls ? [] : insteadOf(a.acc * meanDamage(first), myNames.flatMap(y => {
      const o = FALLS.has(toID(y)) || ti.mine.get(y)?.pr !== a.pr ? null : myShot(ti, y, jv);
      return o ? [{hit: ti.mine.get(y)!.acc * meanDamage(o.calc), p: 1, scale: ti.mine.get(y)!.scale}] : [];
    })).slice(0, 1);
    const byTarget = POWER_BY_TARGET_HP[toID(x)];
    const id = `${at}|${cls}|${item}${falls ? `|${insteadKey(instead)}` : ''}`;
    let made: Attack | undefined;
    const attack = (): Attack => {
      if (made) return made;
      const types: readonly string[] = gen.species.get(toID(v.spec.species))?.types ?? [];
      const heal = item === 'Leftovers' || (item === 'Black Sludge' && types.includes('Poison')) ? Math.floor(v.stats[0] / 16) : 0;
      return (made = {
        id, on: {maxHP: v.stats[0], item, ability: v.ability, heal}, strikes: Math.max(1, a.mv.hits),
        shot: {
          dist: (full, held, blade) => (!held && toID(x) === 'poltergeist' ? itemSpent(first, instead) : calc(full, held, blade).dist), type: first.moveType, eff: effOf(first), once: a.once, breaks: a.breaks,
          acc: a.acc, sure: a.sure, scale: a.scale, knocks: a.knocks,
          ...(byTarget ? {byHP: (hp: number, max: number) => orBetter(byTarget(hp, max), 0, instead)} : {}),
        },
      });
    };
    const koOf = (bladeFrom?: number, scale?: readonly number[]) => {
      const koKey = `${id}|${bladeFrom ?? ''}|${scale?.join() ?? ''}`;
      let ko = kos.get(koKey);
      if (!ko) {
        const {on, shot} = attack();
        kos.set(koKey, (ko = koWithin(on, {...shot, bladeFrom, ...(scale ? {scale} : {})})));
      }
      return ko;
    };
    const stance = stanceChanges(v.spec.species);
    const live: Live = {instead, attack, koAt: (scale, goes) => (stance ? stanced(koOf(1, scale), koOf(0, scale), goes) : koOf(undefined, scale))};
    if (!stance) return {calc: first, ko: koOf(), ...live};
    return {calc: first, ko: koOf(1), blade: {calc: calc(true, true, true), ko: koOf(0)}, ...live};
  };

  /** One of its attacks, from one of its sets, on yours: the first hit's calc, and its KO chances (yours hit before too). */
  type TheirShot = {calc: DamageOutcome; ko: number[]; worn?: number[]; acc: number; blade?: {calc: DamageOutcome; ko: number[]; worn?: number[]}} & Live;
  const theirShot = (ti: TurnInfo, m: string, jv: JointView): TheirShot | null => {
    const a = ti.theirs.get(m);
    if (!a) return null;
    const v = jv.v;
    const rel = usesAllStats(v.ability) ? ALL_STATS : relevantStats(gen, m, 'attacker', '');
    const cls = a.classes.get(`${jv.forme}|${v.item}`) ?? v.item;
    const at = `t|${ti.id}|${m}|${jv.forme}|${v.pre}|${rel.map(i => v.stats[i]).join('/')}|${cls}|${v.ability}`;
    let attacker: Pokemon | undefined;
    const user = () => (attacker ??= makePokemon(gen, cls === 'n' ? {...v.spec, item: NO_ITEM} : v.spec, {...ti.opp, blade: true}, 0, v.stats[0]));
    const calc = (full: boolean, held: boolean, blade = false) => {
      const soft = !full && FULL_HP_SHIELDS.has(ti.target.ability);
      const key = `${at}|${held ? 'h' : 'b'}|${soft ? 'f' : 'F'}${blade ? 'b' : ''}`;
      let r = calcs.get(key);
      if (!r) {
        const def = held && !soft && !blade ? ti.defender
          : makePokemon(gen, held ? ti.spec : {...ti.spec, item: NO_ITEM}, blade ? {...ti.me, blade} : ti.me, 0, soft ? ti.myMax - 1 : undefined);
        r = runCalc(gen, user(), def, a.mv, ti.fieldOpp);
        calcs.set(key, r);
      }
      return r;
    };
    const first = calc(true, true);
    const item = v.has ? v.item : '';
    const acc = accuracyOf(m, v.ability, item, ti.snap.field.weather, a.physical);
    // Once it has fallen, those of its others it's likely to have: not one that does more from the first, which it uses
    // all along where it has it (duel).
    const falls = FALLS.has(toID(m)) && !item.startsWith('Choice ');
    const whole = acc * meanDamage(first);
    const instead: Instead = !falls ? [] : insteadOf(whole, theirList.flatMap(({name: y, p, revealed}) => {
      const o = FALLS.has(toID(y)) || (dexMove(gen, y)?.priority ?? 0) !== (dexMove(gen, m)?.priority ?? 0) ? null : theirShot(ti, y, jv);
      return o && o.acc * meanDamage(o.calc) <= whole ? [{hit: o.acc * meanDamage(o.calc), p: revealed ? 1 : Math.max(0, Math.min(1, p)), scale: o.attack().shot.scale}] : [];
    }));
    const byTarget = POWER_BY_TARGET_HP[toID(m)];
    const koKey = `${at}|${acc}|${item === 'White Herb' ? 1 : 0}${falls ? `|${insteadKey(instead)}` : ''}`;
    let shot: Shot | undefined;
    const shotOf = (): Shot => {
      if (shot) return shot;
      const u = user();
      return (shot = {
        dist: (full, held, blade) => (!held && toID(m) === 'poltergeist' ? itemSpent(first, instead) : calc(full, held, blade).dist), type: first.moveType, eff: effOf(first), once: hitsOnce(a.mv, u),
        breaks: u.hasAbility(...MOLD_BREAKERS), acc, sure: a.sure,
        scale: selfScale(gen, m, v.ability, item, a.stat ? ti.opp.boosts[a.stat] ?? 0 : 0), knocks: a.knocks,
        ...(byTarget ? {byHP: (hp: number, max: number) => orBetter(byTarget(hp, max), 0, instead)} : {}),
      });
    };
    const koOf = (t: Target, bladeFrom?: number, scale?: readonly number[]) => {
      const key = `${koKey}|${t.worn ? 'w' : ''}|${bladeFrom ?? ''}|${scale?.join() ?? ''}`;
      let ko = kos.get(key);
      if (!ko) kos.set(key, (ko = koWithin(t, {...shotOf(), bladeFrom, ...(scale ? {scale} : {})})));
      return ko;
    };
    const both = (bladeFrom?: number) => ({ko: koOf(ti.target, bladeFrom), ...(ti.worn ? {worn: koOf(ti.worn, bladeFrom)} : {})});
    const stance = stanceChanges(ti.spec.species);
    const onOf = (worn?: boolean) => (worn && ti.worn) || ti.target;
    const live: Live = {
      instead,
      attack: worn => ({id: `${koKey}|${worn && ti.worn ? 'w' : ''}`, shot: shotOf(), on: onOf(worn), strikes: Math.max(1, a.mv.hits)}),
      koAt: (scale, goes, worn) => (stance ? stanced(koOf(onOf(worn), 1, scale), koOf(onOf(worn), 0, scale), goes) : koOf(onOf(worn), undefined, scale)),
    };
    if (!stance) return {calc: first, acc, ...both(), ...live};
    return {calc: first, acc, ...both(1), blade: {calc: calc(true, true, true), ...both(0)}, ...live};
  };

  // Attacks whose power goes by how the duel has gone (Eruption, Rage Fist): each one's KO chances hang on the attack
  // it's met with, and on who moves first.
  const myGoing = myNames.map(goesBy);
  const theirGoing = theirList.map(m => goesBy(m.name));
  const going = myGoing.some(Boolean) || theirGoing.some(Boolean);
  const alongs = new Map<string, number[]>();
  const met = new Map<string, Met>();
  const meet = (mine: Live, x: number, its: Live, k: number, order: number | readonly number[], worn = false): Met => {
    if (order === 0.5) {
      // A Speed tie: the KO chances moving first and second, half each.
      const [one, two] = [meet(mine, x, its, k, 1, worn), meet(mine, x, its, k, 0, worn)];
      const half = (p?: readonly number[], q?: readonly number[]) => (p && q ? p.map((v, i) => (v + q[i]) / 2) : undefined);
      const mid = (p?: number, q?: number) => (p === undefined || q === undefined ? undefined : (p + q) / 2);
      return {mine: half(one.mine, two.mine), theirs: half(one.theirs, two.theirs), mineAt: mid(one.mineAt, two.mineAt), theirsAt: mid(one.theirsAt, two.theirsAt)};
    }
    const [a, b] = [mine.attack(), its.attack(worn)];
    const key = `${a.id}#${b.id}#${order}`;
    const known = met.get(key);
    if (known) return known;
    const first = (i: number) => (typeof order === 'number' ? order : order[i]);
    const along = (move: string, by: Attack, scale: readonly number[]) => {
      const at = `${move}|${by.id}|${scale.join()}`;
      let r = alongs.get(at);
      if (!r) alongs.set(at, (r = powerAlong(move, {...by, shot: {...by.shot, scale}})));
      return r;
    };
    const [mineBy, itsBy] = [myGoing[x], theirGoing[k]];
    let [sa, sb] = [a.shot.scale, b.shot.scale];
    // Where both do, each use hangs on the ones before it: as many passes as uses settle them all.
    for (let pass = mineBy && itsBy ? MATRIX_USES : 1; pass > 0; pass--) {
      if (mineBy) sa = goingScale(a.shot.scale, along(mineBy, b, sb), first, mine.instead);
      if (itsBy) sb = goingScale(b.shot.scale, along(itsBy, a, sa), i => 1 - first(i), its.instead);
    }
    const r: Met = {
      ...(mineBy ? {mine: mine.koAt(sa, 1 - first(0)), mineAt: sa[0]} : {}),
      ...(itsBy ? {theirs: its.koAt(sb, first(0), worn), theirsAt: sb[0]} : {}),
    };
    met.set(key, r);
    return r;
  };

  // Their sets, pooled on all they are.
  const vkey = `${theirs}|${oppCond.mega ? 1 : 0}`;
  let views = memo.views.get(vkey);
  if (!views) {
    const byKey = new Map<string, JointView>();
    const {space, post} = B;
    for (let h = 0; h < space.n; h++) {
      if (post[h] < PRUNE) continue;
      const v = hypView(fmt, space, h, oppCond);
      const key = `${space.f[h]}|${v.pre}|${v.stats.join('/')}|${v.item}|${v.ability}`;
      const was = byKey.get(key);
      if (was) was.w += post[h];
      else byKey.set(key, {h, v, w: post[h], forme: space.f[h]});
    }
    views = [...byKey.values()];
    memo.views.set(vkey, views);
  }

  // Each set: its weight, who's first at the same priority, and each attack's KO chances and priority.
  type Row = {
    w: number; first: number; speed: number; scarf: boolean; mine: readonly number[][]; myPr: number[]; theirs: readonly number[][]; theirPr: number[];
    /** Its attacks' KO chances on yours hit before (where yours has a Focus Sash or Sturdy). */
    theirsWorn?: readonly number[][];
    /** The same on an Aegislash that attacks first (see stanced): yours on theirs, theirs on yours. */
    blade: {mine: (number[] | undefined)[]; theirs: (number[] | undefined)[]; theirsWorn: (number[] | undefined)[]};
    /** Your `x` against its `k`, where either's power goes by how the duel has gone: its KO chances then (`worn`: yours hit before). */
    met?: ({now: Met; worn?: Met} | undefined)[][];
    /** With `met`, each attack's first hit (yours, theirs), for the range shown. */
    hits?: {mine: (DamageOutcome | undefined)[]; theirs: (DamageOutcome | undefined)[]};
    /** Its attacks' damage on average, their first use (accuracy counted), as a share of yours's HP. */
    hard: number[];
    /** Who moves first with your attack `x` against its `k`: priority, then Speed (turn by turn where one changes). */
    order: (number | number[])[][];
  };
  const rows: Row[] = [];
  const myShifts = myNames.map(x => speedShift(x));
  const theirShifts = theirList.map(m => speedShift(m.name));
  /** `hits`: for one whose power goes by how the duel has gone, each first hit, its weight, and what it comes to by then. */
  type Agg = {ko: number[]; calcs: Map<DamageOutcome, number>; acc: number; hits?: [DamageOutcome, number, number][]};
  const agg = (): Agg => ({ko: [0, 0, 0, 0], calcs: new Map(), acc: 0});
  const myAgg = myNames.map(agg);
  const theirAgg = theirList.map(agg);
  const speeds = new Map<number, number>();
  const scarfSpeeds = new Map<number, number>();
  const formeW = new Map<string, number>();
  let total = 0;
  for (const jv of views) {
    const v = jv.v;
    const t = turnOf(v.ability, v.has ? v.item : '');
    const ti = infoOf(t);
    const s = oppOrderKey(lctx, B.space, jv.h, oppRef, 'Tackle', t, ti.speeds)[1];
    const first = ti.speed > s ? 1 : ti.speed < s ? 0 : 0.5;
    const myPr = myNames.map(x => ti.mine.get(x)?.pr ?? 0);
    // An attack's first hit and KO chances as shown, its target moving first as likely as `f` (an Aegislash, as Blade then).
    const tally = (a: {ko: number[]; calcs: Map<DamageOutcome, number>}, shot: {calc: DamageOutcome; ko: number[]; blade?: {calc: DamageOutcome; ko: number[]}}, f: number) => {
      const b = shot.blade ? f : 0;
      if (b < 1) a.calcs.set(shot.calc, (a.calcs.get(shot.calc) ?? 0) + jv.w * (1 - b));
      if (shot.blade && b > 0) a.calcs.set(shot.blade.calc, (a.calcs.get(shot.blade.calc) ?? 0) + jv.w * b);
      const ko = stanced(shot.ko, shot.blade?.ko, b);
      for (let i = 0; i < MATRIX_USES; i++) a.ko[i] += jv.w * ko[i];
    };
    const myShots = myNames.map((x, k) => {
      const shot = myShot(ti, x, jv);
      if (shot) tally(myAgg[k], shot, myPr[k] > 0 ? 0 : 1 - first);
      return shot;
    });
    const mineK = myShots.map(shot => shot?.ko ?? (NEVER as number[]));
    const shots = theirList.map(({name: m}) => theirShot(ti, m, jv));
    const hard = shots.map(shot => (shot ? (shot.acc * meanDamage(shot.calc)) / shot.calc.maxHP : 0));
    const theirsWorn = ti.worn ? shots.map(shot => shot?.worn ?? (NEVER as number[])) : undefined;
    const theirPr = theirList.map(({name: m}) => {
      const key = `${m}|${v.ability}`;
      let pr = ti.prs.get(key);
      if (pr === undefined) ti.prs.set(key, (pr = movePriority(gen, m, v.ability, true, t.field)));
      return pr;
    });
    const theirsK = shots.map((shot, k) => {
      if (!shot) return NEVER as number[];
      tally(theirAgg[k], shot, theirPr[k] > 0 ? 0 : first);
      theirAgg[k].acc += jv.w * shot.acc;
      return shot.ko;
    });
    const blade = {mine: myShots.map(shot => shot?.blade?.ko), theirs: shots.map(shot => shot?.blade?.ko), theirsWorn: shots.map(shot => shot?.blade?.worn)};
    const scarf = v.has && v.item === 'Choice Scarf';
    // Speed turn by turn: Scale Shot's rises, Icy Wind's drops (as each side's ability and item take them).
    const myAb = ti.spec.ability ?? '';
    const theirItem = v.has ? v.item : '';
    const order = myNames.map((_, x) => theirList.map((__, k) => {
      if (myPr[x] !== theirPr[k]) return myPr[x] > theirPr[k] ? 1 : 0;
      const me = takenShift(myShifts[x].self, myAb, ti.myItem, false) + takenShift(theirShifts[k].target, myAb, ti.myItem, true);
      const them = takenShift(theirShifts[k].self, v.ability, theirItem, false) + takenShift(myShifts[x].target, v.ability, theirItem, true);
      return speedOrder(ti.speed, s, me, them);
    }));
    const meets = going ? myShots.map((a, x) => shots.map((b, k) => {
      if (!a || !b || !(myGoing[x] || theirGoing[k])) return undefined;
      return {now: meet(a, x, b, k, order[x][k]), ...(ti.worn ? {worn: meet(a, x, b, k, order[x][k], true)} : {})};
    })) : undefined;
    rows.push({...(meets ? {met: meets, hits: {mine: myShots.map(a => a?.calc), theirs: shots.map(b => b?.calc)}} : {}), w: jv.w, first, speed: s, scarf, mine: mineK, myPr, theirs: theirsK, ...(theirsWorn ? {theirsWorn} : {}), theirPr, hard, order, blade});
    speeds.set(s, (speeds.get(s) ?? 0) + jv.w);
    if (scarf) scarfSpeeds.set(s, (scarfSpeeds.get(s) ?? 0) + jv.w);
    formeW.set(v.spec.species, (formeW.get(v.spec.species) ?? 0) + jv.w);
    total += jv.w;
  }
  if (!total) return null;

  // The duel, its chances as given (`p`: theirs, one per attack of theirs).
  const shares = theirList.map(m => (m.revealed ? 1 : Math.max(0, Math.min(1, m.p))));
  // Of two of its attacks that leave you the same, the one that KOs sooner, else hits harder, is the one it uses (7 Dec:
  // where neither KO'd within four, the likelier run went first: a Tyranitar's Rock Slide over its Knock Off).
  const sums = (kos: readonly (readonly number[])[]) => kos.map(ko => ko.reduce((t, q) => t + q, 0));
  const harder = rows.map(r => sums(r.theirs));
  const harderWorn = rows.map(r => (r.theirsWorn ? sums(r.theirsWorn) : null));
  /**
   * Your chance with your `x` on one of its sets (`i`), its attacks as likely as `p` has them; `uses` gets how likely
   * each is the one it uses, `lost` how much of your loss each brings; `worn`: yours hit before (`myBroken`). `myKo` and
   * `theirKo` get the KO chances of your `x` against what it uses, and of each of its attacks against your `x`.
   */
  /** How likely yours moves first on the first turn, with your `x` against its `k`. */
  const opens = (r: Row, x: number, k: number) => {
    const o = x >= 0 ? r.order[x][k] : 0;
    return typeof o === 'number' ? o : o[0];
  };
  type Tally = {uses?: number[]; lost?: number[]; worn?: boolean; myKo?: number[]; theirKo?: number[][]; myAt?: number[]};
  const duel = (i: number, x: number, p: readonly number[], {uses, lost, worn, myKo, theirKo, myAt}: Tally = {}): number => {
    const r = rows[i];
    const mineKo = x >= 0 ? r.mine[x] : NEVER;
    const bare = worn && !!r.theirsWorn;
    const metBy = (k: number) => (x >= 0 ? r.met?.[x][k]?.[bare ? 'worn' : 'now'] : undefined);
    const mine = r.theirs.map((_, k) => (x >= 0 ? metBy(k)?.mine ?? stanced(mineKo, r.blade.mine[x], 1 - opens(r, x, k)) : NEVER));
    const theirs = (bare ? r.theirsWorn! : r.theirs).map((ko, k) => metBy(k)?.theirs ?? stanced(ko, (bare ? r.blade.theirsWorn : r.blade.theirs)[k], opens(r, x, k)));
    const hk = (worn && harderWorn[i]) || harder[i];
    const wins = theirs.map((ko, k) => duelWin(mine[k], ko, x >= 0 ? r.order[x][k] : 0));
    const order = wins.map((_, k) => k).sort((a, b) => wins[a] - wins[b] || hk[b] - hk[a] || r.hard[b] - r.hard[a]);
    let w = 0;
    let none = 1;
    for (const k of order) {
      const q = none * p[k];
      if (uses) uses[k] += r.w * q;
      if (myKo) for (let i = 0; i < MATRIX_USES; i++) myKo[i] += r.w * q * mine[k][i];
      if (myAt) myAt[i] = (myAt[i] ?? 0) + q * (metBy(k)?.mineAt ?? 1);
      if (theirKo) for (let i = 0; i < MATRIX_USES; i++) theirKo[k][i] += r.w * theirs[k][i];
      // Lost: it KOs yours first (a draw, neither KO'd within four, is no one's).
      if (lost) lost[k] += r.w * q * (1 - wins[k] - 0.5 * (1 - mine[k][MATRIX_USES - 1]) * (1 - theirs[k][MATRIX_USES - 1]));
      w += q * wins[k];
      none *= 1 - p[k];
    }
    if (myKo) for (let i = 0; i < MATRIX_USES; i++) myKo[i] += r.w * none * mineKo[i];
    if (myAt) myAt[i] = (myAt[i] ?? 0) + none;
    return w + none * duelWin(mineKo, NEVER, 1);
  };
  const chance = (x: number, p: readonly number[], tally?: Tally) => rows.reduce((t, r, i) => t + r.w * duel(i, x, p, tally), 0) / total;
  const myWins = myNames.map((_, x) => chance(x, shares));
  const best = myWins.length ? myWins.indexOf(Math.max(...myWins)) : -1;
  const used = theirList.map(() => 0);
  const lost = theirList.map(() => 0);
  const theirKo = theirList.map(() => [0, 0, 0, 0]);
  const win = chance(best, shares, {uses: used, lost, theirKo});
  // What's shown of an attack whose power goes by how the duel has gone: yours against what it uses, its against your
  // best.
  const firstHits = (hit: (r: Row, i: number) => [DamageOutcome | undefined, number]) => rows.flatMap((r, i): [DamageOutcome, number, number][] => {
    const [calc, at] = hit(r, i);
    return calc ? [[calc, r.w, at]] : [];
  });
  myGoing.forEach((by, x) => {
    if (!by) return;
    const myAt: number[] = [];
    chance(x, shares, {myKo: (myAgg[x].ko = [0, 0, 0, 0]), myAt});
    myAgg[x].hits = firstHits((r, i) => [r.hits?.mine[x], myAt[i]]);
  });
  if (best >= 0) theirGoing.forEach((by, k) => {
    if (!by) return;
    theirAgg[k].ko = theirKo[k];
    theirAgg[k].hits = firstHits(r => [r.hits?.theirs[k], r.met?.[best][k]?.now.theirsAt ?? 1]);
  });
  // Yours hit before (its Focus Sash or Sturdy broken): your best then, which may be another attack.
  const broken = rows.some(r => r.theirsWorn)
    ? Math.max(...(myNames.length ? myNames.map((_, x) => chance(x, shares, {worn: true})) : [chance(-1, shares, {worn: true})]))
    : undefined;

  // How likely it has KO'd yours within 1..4 uses: per set, the attack that does it soonest of those it has.
  const threat = [0, 0, 0, 0];
  for (const r of rows) {
    const theirs = r.theirs.map((ko, k) => (best >= 0 ? r.met?.[best][k]?.now.theirs : undefined) ?? stanced(ko, r.blade.theirs[k], opens(r, best, k)));
    for (let i = 0; i < MATRIX_USES; i++) {
      const order = theirs.map((_, k) => k).sort((a, b) => theirs[b][i] - theirs[a][i]);
      let none = 1;
      let t = 0;
      for (const k of order) {
        t += none * shares[k] * theirs[k][i];
        none *= 1 - shares[k];
      }
      threat[i] += r.w * t;
    }
  }

  // Its attacks that change the outcome most: your chance should it have each, and should it not.
  const swing = theirList.flatMap((m, k) => {
    if (m.revealed || shares[k] <= 0.02 || shares[k] >= 0.98) return [];
    const has = chance(best, shares.map((q, i) => (i === k ? 1 : q)));
    const not = chance(best, shares.map((q, i) => (i === k ? 0 : q)));
    // Worth a line where it turns the square, and is run often enough to move it overall (7 Dec: a Superpower on 4% of
    // Tyranitar's sets, 25% to 0%, was one).
    return not - has >= 0.05 && shares[k] * (not - has) >= 0.02 ? [{move: m.name, p: shares[k], has, not}] : [];
  }).sort((a, b) => (b.not - b.has) * Math.sqrt(b.p) - (a.not - a.has) * Math.sqrt(a.p)).slice(0, 3);

  // The lines shown: each attack's range (its first use) and KO chances, over the sets.
  const kind = ({calcs, hits}: Agg) => {
    const kinds = new Map<string, number>();
    const points: [number, number][] = [];
    for (const [c, w, at = 1] of hits ?? ([...calcs] as [DamageOutcome, number, number?][])) {
      const k = `${c.moveType}|${effOf(c)}`;
      kinds.set(k, (kinds.get(k) ?? 0) + w);
      for (const [d, q] of c.dist) points.push([(100 * (at === 1 ? d : Math.floor(d * at))) / c.maxHP, w * q]);
    }
    const [type, eff] = [...kinds].sort((a, b) => b[1] - a[1])[0]?.[0].split('|') ?? ['', '1'];
    return {type, eff: Number(eff), ...range(points)};
  };
  const main = infoOf(turnOf(likeliestOf(B.abilities), likeliestOf(B.items)));
  const myMoves: MatrixMove[] = myNames.map((x, k) => {
    const a = myAgg[k];
    const at = main.mine.get(x);
    return {
      move: x, ...kind(a), ko: a.ko.map(q => q / total), acc: at?.acc ?? (moveFx(x).ac ?? 100) / 100, pr: at?.pr ?? 0,
      ...(at?.spread ? {spread: true} : {}), ...(at && !at.once ? {multi: true} : {}), ...(myShifts[k].self || myShifts[k].target ? {speShift: myShifts[k]} : {}), win: myWins[k],
    };
  }).sort((a, b) => b.win! - a.win! || b.ko[1] - a.ko[1] || b.hi - a.hi);
  const theirAbility = likeliestOf(B.abilities);
  const ownTypes = new Set<string>([...formeW].filter(([, w]) => w / total >= 0.2).flatMap(([sp]) => gen.species.get(toID(sp))?.types ?? []));
  const usedTotal = used.reduce((t, u) => t + u, 0) || 1;
  const theirMoves: MatrixMove[] = theirList.map((m, k) => {
    const a = theirAgg[k];
    const at = main.theirs.get(m.name);
    const shown = kind(a);
    return {
      move: m.name, ...shown, ko: a.ko.map(q => q / total), acc: a.acc / total, pr: movePriority(gen, m.name, likeliestOf(B.abilities), true, main.snap.field),
      ...(at?.spread ? {spread: true} : {}), ...(at && (at.mv.hits > 1 || theirAbility === 'Parental Bond') ? {multi: true} : {}),
      ...(theirShifts[k].self || theirShifts[k].target ? {speShift: theirShifts[k]} : {}), p: shares[k], ...(m.revealed ? {seen: true} : {}), used: used[k] / usedTotal, lost: lost[k] / total,
      ...(shown.type && !ownTypes.has(shown.type) ? {coverage: true} : {}),
    };
  });

  const sorted = [...speeds].sort((a, b) => a[0] - b[0]);
  const q = (dist: [number, number][], x: number) => {
    const all = dist.reduce((t, [, w]) => t + w, 0);
    let c = 0;
    for (const [v, w] of dist) if ((c += w) >= x * all) return v;
    return dist[dist.length - 1]?.[0] ?? 0;
  };
  const mode = sorted.reduce((a, b) => (b[1] > a[1] ? b : a), sorted[0])[0];
  const theyFirst = rows.reduce((t, r) => t + r.w * (1 - r.first), 0) / total;
  const scarfW = [...scarfSpeeds.values()].reduce((t, w) => t + w, 0);
  const scarfSorted = [...scarfSpeeds].sort((a, b) => a[0] - b[0]);
  const mega = counted.mega;
  const myAbility = main.spec.ability ?? '';
  const theirSash = B.items.find(x => x.name === 'Focus Sash')?.p ?? 0;
  const theirSturdy = B.abilities.find(x => x.name === 'Sturdy')?.p ?? 0;
  const myHold = main.myItem === 'Focus Sash' ? 'Focus Sash' as const : myAbility === 'Sturdy' ? 'Sturdy' as const : undefined;
  return {
    mine, theirs, win, myMoves, theirMoves, threat: threat.map(t => t / total),
    speed: {mine: main.speed, lo: q(sorted, 0.025), hi: q(sorted, 0.975), mode, theyFirst},
    ...(scarfW / total >= 0.02 ? {scarf: {p: scarfW / total, lo: q(scarfSorted, 0.025), hi: q(scarfSorted, 0.975)}} : {}),
    ...(main.me.mega ? {myMega: megaFormeOf(gen, set)} : {}),
    ...(mega?.counted ? {theirMega: {forme: mega.forme, p: mega.p}} : {}),
    ...(main.snap.field.weather ? {weather: main.snap.field.weather} : {}),
    ...(main.snap.field.terrain ? {terrain: main.snap.field.terrain} : {}),
    ...(myHold ? {myHold, ...(broken !== undefined ? {myBroken: broken} : {})} : {}),
    ...(theirSash >= 0.05 || theirSturdy >= 0.05 ? {theirHold: {sash: theirSash, sturdy: theirSturdy}} : {}),
    swing,
  };
}

/** The likeliest of a belief's entries (its item or ability), '' if none. */
function likeliestOf(xs: readonly {name: string; p: number}[]): string {
  return xs.reduce<{name: string; p: number} | null>((a, x) => (!a || x.p > a.p ? x : a), null)?.name ?? '';
}
