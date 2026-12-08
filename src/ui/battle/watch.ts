/**
 * What to watch for in their six, from team preview on. 7 Dec, the user: gimmicks are too hard to warn for without a
 * database of them (the banner's "Bulldoze into Empoleon" was no plan at all: Competitive takes a foe's drop, not a
 * partner's), so "warn of priority attacks, trick room, wide guard in a more formatted way with less text":
 *  - priority attacks: Fake Out, Sucker Punch, Extreme Speed…, Grassy Glide (first in Grassy Terrain), a Gale Wings
 *    Pokémon's Flying moves at full HP, a Triage one's draining moves;
 *  - Trick Room: its setters, the odd ones marked (6 Dec: "sometimes people play weird setters to catch you off guard"),
 *    and on a slow six the ones that can learn it;
 *  - Wide Guard, which blocks your spread moves.
 * The odds are the beliefs' (the in-game Battle Data's to start with), so it all firms up as the battle shows more.
 */
import type {Gen} from '../../data/dex';
import {species as dexSpecies, isDamagingMove, toID} from '../../data/dex';
import type {FormatData} from '../../data/format';
import LEARNS from '../../data/learns.gen.json';
import {movePriority} from '../../engine/calc';
import {TR_SETTER_MIN} from '../../engine/comboKey';
import type {FieldCondition, Terrain} from '../../engine/types';

/** What's believed of one of theirs (a MonSummary has it): now (`p`) and before the battle showed anything (`prior`). */
export interface Look {
  formes: {name: string; p: number; prior: number}[];
  moves: {name: string; p: number; prior: number; revealed?: boolean}[];
  abilities: {name: string; p: number; prior: number; certain?: boolean}[];
  /** Each Mega forme's own ability, in effect once it evolves. */
  megaAbilityOf: Record<string, string>;
}

/** One of theirs with a move to watch for: on this share of its sets now, or seen. */
export interface Has {
  slot: number;
  name: string;
  p: number;
  seen: boolean;
}

export interface Attack {
  move: string;
  /** Its priority: +1 (Sucker Punch, Grassy Glide in Grassy Terrain), +2 (Extreme Speed), +3 (Fake Out). */
  pr: number;
  /** On this share of its sets (with the ability it takes), or seen. */
  p: number;
  seen: boolean;
  /** When it goes first only then: "in Grassy Terrain", "Gale Wings, at full HP", "Triage". */
  when?: string;
}

export interface Setter extends Has {
  /** Not one you'd expect it from: a Pokémon few use, or one that seldom sets it. */
  odd: boolean;
}

export interface Watch {
  /** Theirs with priority attacks, in team preview order, each one's likeliest first. */
  priority: {slot: number; name: string; attacks: Attack[]}[];
  trickRoom: Setter[];
  /** Theirs that don't set Trick Room on their usual sets but can learn it, when their six looks built for it. */
  couldTrickRoom: {slot: number; name: string}[];
  wideGuard: Has[];
}

/** A setter is listed from this share of its sets (or once seen): the Trick Room counter's too (combo.ts). */
const SETTER_MIN = TR_SETTER_MIN;
/** A priority attack or Wide Guard is listed from this share of its sets (or once seen). */
export const WATCH_MIN = 0.1;
/** Further down the usage ranking than this, a Pokémon is off the beaten track: its setting Trick Room is unexpected. */
export const COMMON_RANK = 50;
/** The most used ones, whose sets everyone knows better. */
const TOP_RANK = 20;
/** On a common Pokémon, Trick Room on fewer than this share of its sets is unexpected; on one of the most used, fewer
 *  than a quarter. */
const usual = (rank: number) => (rank <= TOP_RANK ? 0.25 : 0.5);
/** At most this base Speed, a Pokémon of theirs wants Trick Room up. */
const SLOW = 50;
/** With this many of those, their six looks built for Trick Room: the ones that can learn it are listed too. */
const SLOW_TEAM = 2;
/** The abilities that make attacks go first, and when. */
const QUICKER: Record<string, string> = {'Gale Wings': 'Gale Wings, at full HP', Triage: 'Triage'};

const SIDE = {tailwind: false, reflect: false, lightScreen: false, auroraVeil: false, friendGuard: false};
const fieldOf = (terrain?: Terrain): FieldCondition => ({terrain, trickRoom: false, gravity: false, me: {...SIDE}, opp: {...SIDE}});
const PLAIN = fieldOf();
const GRASSY = fieldOf('Grassy');

const baseOf = (gen: Gen, name: string) => dexSpecies(gen, name)?.baseSpecies ?? name;

/** The moves it can learn (learns.gen.json): its forme's, or its base species'. */
function learnable(gen: Gen, name: string): readonly string[] {
  const table = LEARNS as Record<string, string[]>;
  return table[toID(name)] ?? table[toID(baseOf(gen, name))] ?? [];
}

/** Its chance of an ability, coming in or once it Mega Evolves; seen once the battle settled it. */
function abilityOf(l: Look, a: string): {p: number; seen: boolean} {
  const enter = l.abilities.find(x => x.name === a);
  let p = enter?.p ?? 0;
  let prior = enter?.prior ?? 0;
  for (const f of l.formes) {
    if (l.megaAbilityOf[f.name] !== a) continue;
    p += f.p;
    prior += f.prior;
  }
  return {p: Math.min(1, p), seen: (!!enter?.certain || p >= 0.999) && prior < 0.999};
}

/** Its priority attacks: a move first by itself, or with Grassy Terrain up, or with an ability it may have. */
function attacksOf(gen: Gen, l: Look): Attack[] {
  const out: Attack[] = [];
  for (const m of l.moves) {
    if (m.p <= 0 || !isDamagingMove(gen, m.name)) continue;
    const seen = !!m.revealed;
    const add = (pr: number, p: number, when?: string, settled = seen) => {
      if (pr > 0 && (p >= WATCH_MIN || settled)) out.push({move: m.name, pr, p, seen: settled, ...(when ? {when} : {})});
    };
    const pr = movePriority(gen, m.name, undefined, true, PLAIN);
    if (pr > 0) {
      add(pr, m.p);
      continue;
    }
    const grassy = movePriority(gen, m.name, undefined, true, GRASSY);
    if (grassy > 0) {
      add(grassy, m.p, 'in Grassy Terrain');
      continue;
    }
    // With the ability it likelier has, of those that would do it.
    const quicker = Object.entries(QUICKER).map(([ability, when]) => ({when, pr: movePriority(gen, m.name, ability, true, PLAIN), a: abilityOf(l, ability)}))
      .filter(q => q.pr > 0 && q.a.p > 0).sort((x, y) => y.a.p - x.a.p)[0];
    if (quicker) add(quicker.pr, m.p * quicker.a.p, quicker.when, seen && quicker.a.seen);
  }
  return out.sort((a, b) => Number(b.seen) - Number(a.seen) || b.p - a.p);
}

/** Their six, what's believed of each (by slot), and what to watch for. */
export function watchFor(gen: Gen, fmt: FormatData, six: readonly string[], looks: readonly (Look | null | undefined)[]): Watch {
  const rankOf = (name: string) => Math.round(1 / Math.max(fmt.previewUsage[name] ?? 0, 1e-6));
  /** Its likeliest forme's base Speed (the Mega's, once it's likelier). */
  const speedOf = (slot: number) => {
    const forme = looks[slot]?.formes.slice().sort((a, b) => b.p - a.p)[0]?.name ?? six[slot];
    return dexSpecies(gen, forme)?.baseStats.spe ?? 100;
  };
  /** Whether it could set Trick Room though few or none of its sets do: on a few of them, or one it can learn. */
  const canLearn = (l: Look, slot: number) => {
    const b = l.moves.find(x => x.name === 'Trick Room');
    // Its four moves known, or this one ruled out (a Choice lock…).
    if (l.moves.filter(x => x.revealed).length >= 4 || (b && b.prior > 0 && b.p === 0)) return false;
    return (!!b && b.p > 0) || learnable(gen, six[slot]).includes('Trick Room');
  };
  const out: Watch = {priority: [], trickRoom: [], couldTrickRoom: [], wideGuard: []};
  six.forEach((name, slot) => {
    const l = looks[slot];
    if (!name || !l) return;
    const attacks = attacksOf(gen, l);
    if (attacks.length) out.priority.push({slot, name, attacks});
    const tr = l.moves.find(x => x.name === 'Trick Room');
    if (tr && tr.p > 0 && (tr.p >= SETTER_MIN || tr.revealed)) {
      const rank = rankOf(name);
      out.trickRoom.push({slot, name, p: tr.p, seen: !!tr.revealed, odd: rank > COMMON_RANK || tr.prior < usual(rank)});
    } else if (canLearn(l, slot)) {
      out.couldTrickRoom.push({slot, name});
    }
    const wg = l.moves.find(x => x.name === 'Wide Guard');
    if (wg && wg.p > 0 && (wg.p >= WATCH_MIN || wg.revealed)) out.wideGuard.push({slot, name, p: wg.p, seen: !!wg.revealed});
  });
  // The ones that can learn Trick Room count when their six wants it: slow ones of theirs, setters aside.
  const slow = six.filter((n, k) => !!n && speedOf(k) <= SLOW && !out.trickRoom.some(s => s.slot === k)).length;
  if (slow < SLOW_TEAM) out.couldTrickRoom = [];
  out.trickRoom.sort((a, b) => b.p - a.p);
  out.wideGuard.sort((a, b) => b.p - a.p);
  return out;
}
