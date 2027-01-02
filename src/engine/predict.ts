/** Posterior-predictive matchups: "how likely am I to outspeed / KO this thing?" */
import {isDamagingMove, move as dexMove, toID, type Gen} from '../data/dex';
import type {FormatData} from '../data/format';
import type {Field, Move, Pokemon} from '@smogon/calc';
import {
  breaksMold, disguiseTakes, finalSpeed, heldItem, makeField, makeMove, makePokemon, needsItem, priorityBlocked, runCalc, type DamageOutcome, type MonSpec,
} from './calc';
import {assuming} from './ctx';
import {
  defaultCondition, disguiseUp, hpCandidates, hypView, itemClasses, megaFormeOf, mySpec, oppOrderKey, relevantStats, takenTimes, usesAllStats,
  type Ctx, type HypView,
} from './likelihood';
import {DAMAGE_NOT_FROM_STATS} from './moves';
import {powerFromHistory} from './power';
import {NO_ITEM, type FormeSpace} from './prior';
import {myBenchOf} from './battle';
import {applySwitch, TERRAIN_ABILITY, WEATHER_ABILITY, type StateCtx} from './state';
import {assumingFormes, type MonBelief} from './posterior';
import {sameMon, type Battle, type FieldCondition, type MonCondition, type MonRef, type SideID, type Snapshot} from './types';
import type {BoostID} from '../data/dex';

/** An opponent that can still Mega Evolve, and whether predictions count it as doing so this turn. */
export interface MegaCount {
  /** The Mega counted: the one you named, else its likeliest. */
  forme: string;
  /**
   * Where it has more than one Mega it could be (Charizard's X and Y, Garchomp's and its Z): each, likeliest first, with
   * how likely. One is counted at a time, its own moves and stats (not a blend of theirs).
   */
  formes?: {name: string; p: number}[];
  /** How likely it holds a Mega Stone at all. */
  p: number;
  counted: boolean;
  /** The turn it moved without Mega Evolving, though its side still could. */
  passed?: number;
  /** Counted the way you said, not the way it would be. */
  chosen?: boolean;
  /** The Mega counted is the one you named: taken to be it, for certain. */
  named?: boolean;
  /**
   * On the field, and this turn's moves have begun without it Mega Evolving: Mega Evolution comes before them, so it
   * can't this turn, whatever was said (it may next turn).
   */
  settled?: boolean;
}

/** One of an opponent's Megas offered to count (MegaCount.formes): one at least this likely, or its likeliest. */
const MEGA_CHOICE = 0.001;

export interface PredictionField {
  snap: Snapshot;
  /** This opponent, if it can still Mega Evolve. */
  mega?: MegaCount;
  /** Yours counted as Mega Evolving. */
  myMegas: number[];
  /** Yours on the field that could Mega Evolve this turn, counted or not. */
  myCan: number[];
  /**
   * The weather and terrain the Megas counted leave, the last to evolve winning. They evolve after any switch this
   * turn, so one coming in doesn't undo them (switchInTurn puts them back).
   */
  megaField?: Partial<Pick<FieldCondition, 'weather' | 'terrain'>>;
  /**
   * This opponent as predictions take it, where that isn't as believed: counted as Mega Evolving into one of its Megas
   * (of more than one), the others left out (and, where you named it, it without a stone too).
   */
  belief?: MonBelief;
}

/** What predictionSnapshot also goes by, where given: the format (for Speeds) and the other beliefs (its partner's Mega). */
export interface PredictionMore {
  fmt?: FormatData;
  others?: readonly (MonBelief | null)[];
}

/**
 * The turn this Pokémon moved without Mega Evolving though its side still could have, if it did
 * and hasn't since: Mega Evolution comes before a turn's moves, so it chose not to then (keeping
 * it for another, or for later).
 */
export function passedUpMega(battle: Battle, ref: MonRef): number | undefined {
  let used = false;
  let passed: number | undefined;
  for (const e of battle.events) {
    if (e.kind === 'reveal' && e.what === 'forme' && !e.negate && e.mon.side === ref.side) {
      if (sameMon(e.mon, ref)) return undefined;
      used = true;
    } else if (e.kind === 'action' && !used && passed === undefined && sameMon(e.actor, ref)) passed = e.turn;
  }
  return passed;
}

/**
 * The field predictions are made on. A Pokémon that can still Mega Evolve is counted as
 * evolving: it happens before anyone moves, so its Mega's stats, ability and Speed are what this
 * turn's hits and turn order come from (a weather-setting Mega brings its weather). Not once it
 * has let a turn go by without it (the stone may be kept for another, or it has none), nor once
 * its side has used its one Mega. Of yours on the field only one can: the first that hasn't let a
 * turn go by. `battle.megaPlan` says otherwise where you did. `count` false: this opponent is
 * taken as it is (one coming in can't Mega Evolve on its way in). `idle`: yours that came in this
 * turn (the board's what-if), which can't Mega Evolve on it either. With `more.others`, its partner's
 * Mega counts too where this one is unlikely to take its side's (a Mega Charizard Y's sun on the
 * turn it evolves). Megas that bring a weather or terrain evolve one after another by Speed (the
 * faster first, the slower under Trick Room; with `more.fmt`), so the last one's stays. One with
 * more than one Mega it could be is counted as one of them, its likeliest or the one you named
 * (`battle.megaPlan`), and predictions take it to be that one (`belief`): Mega Charizard Y's moves
 * and Speed, not a blend of X's and Y's. Once a move of this turn is logged, none on the field that hasn't is counted:
 * Mega Evolution comes before the turn's moves, so it's over for this turn (a review of the 3–5 Dec games found the
 * board still counting a Staraptor as Mega after a Make It Rain had hit it). Those on the bench still are, for once in.
 */
export function predictionSnapshot(
  gen: Gen, battle: Battle, snap: Snapshot, belief: MonBelief, count = true, idle: readonly number[] = [], more: PredictionMore = {},
): PredictionField {
  const out = structuredClone(snap);
  const plan = battle.megaPlan ?? {};
  // This turn's moves have begun: its Mega Evolutions are over.
  const started = battle.events.some(e => e.kind === 'action' && e.turn === battle.turn);
  const usedBy = (side: 'me' | 'opp') => Object.entries(snap.mons).some(([k, c]) => k.startsWith(side) && c.mega);
  // The weather or terrain each counted Mega brings (Mega Charizard Y's Drought), with its Speed as it evolves.
  const fx: {ability: string; speed: () => number}[] = [];
  const bringsField = (ability: string | undefined): ability is string => !!ability && (!!WEATHER_ABILITY[ability] || !!TERRAIN_ABILITY[ability]);
  const theirSpeed = (b: MonBelief) => () => (more.fmt ? speedProfile(more.fmt, gen, battle, b, snap).mode : 0);
  const megasOf = (b: MonBelief) => b.formes.filter(f => f.p > 0 && b.megaAbilityOf[f.name]).sort((x, y) => y.p - x.p);
  /** The Mega you named for it (one of more than one), if it can still be that one. */
  const namedOf = (b: MonBelief): string | undefined => {
    const said = plan.opp?.[b.slot];
    return typeof said === 'string' && megasOf(b).some(f => f.name === said) ? said : undefined;
  };
  /** It taken to be the Mega you named (it without its stone left out too). */
  const asNamed = (b: MonBelief, named: string) => assumingFormes(b, f => f === named);

  let mega: MegaCount | undefined;
  let view = belief;
  const cond = out.mons[`opp${belief.slot}`];
  const megas = megasOf(belief);
  if (count && cond && !cond.mega && !usedBy('opp') && megas.length) {
    const passed = passedUpMega(battle, {side: 'opp', slot: belief.slot});
    const chosen = plan.opp?.[belief.slot];
    const named = namedOf(belief);
    const settled = started && snap.active.opp.includes(belief.slot);
    const counted = !settled && (named ? true : typeof chosen === 'boolean' ? chosen : passed === undefined);
    const forme = named ?? megas[0].name;
    const choices = megas.filter((f, i) => i === 0 || f.p >= MEGA_CHOICE || f.name === named);
    mega = {
      // (A Mega named that it can no longer be counts for nothing: not as you said.)
      forme, p: megas.reduce((t, f) => t + f.p, 0), counted, passed, chosen: typeof chosen === 'boolean' || !!named || undefined,
      ...(choices.length > 1 ? {formes: choices.map(f => ({name: f.name, p: f.p}))} : {}), ...(named ? {named: true} : {}),
      ...(settled ? {settled} : {}),
    };
    if (counted) {
      cond.mega = true;
      // More than one it could be: the one counted, the others left out (named, for certain; else its likeliest, if it
      // has a stone at all).
      if (choices.length > 1) view = named ? asNamed(belief, named) : assumingFormes(belief, f => f === forme || !belief.megaAbilityOf[f]);
      const sure = named ? 1 : megas[0].p;
      const ability = belief.megaAbilityOf[forme];
      if (sure > 0.5 && bringsField(ability)) fx.push({ability, speed: theirSpeed(view)});
      if (sure > 0.5) selfBoost(cond, ability);
    } else if (named) view = asNamed(belief, named); // not this turn, but holding the stone you named
  }
  // Its partner on the field, if it's the likelier of the two to take their side's one Mega.
  if (more.others && !started && !usedBy('opp') && !(mega?.counted && mega.p >= 0.5)) {
    for (const s of snap.active.opp) {
      const pb = s === null || s === belief.slot ? null : more.others[s];
      const pc = pb ? out.mons[`opp${pb.slot}`] : undefined;
      if (!pb || !pc || pc.mega || pc.hp <= 0) continue;
      const pm = megasOf(pb);
      const named = namedOf(pb);
      const top = named ? {name: named, p: 1} : pm[0];
      if (!top || top.p <= 0.5 || !(plan.opp?.[pb.slot] ?? passedUpMega(battle, {side: 'opp', slot: pb.slot}) === undefined)) continue;
      pc.mega = true;
      const ability = pb.megaAbilityOf[top.name];
      if (bringsField(ability)) fx.push({ability, speed: theirSpeed(named ? asNamed(pb, named) : pb)});
      break;
    }
  }

  const myMegas: number[] = [];
  const myCan: number[] = [];
  if (!usedBy('me')) {
    const can = (slot: number) => {
      const c = out.mons[`me${slot}`];
      return !!c && !c.mega && c.hp > 0 && !idle.includes(slot) && !!megaFormeOf(gen, battle.myTeam[slot]);
    };
    const fresh = (slot: number) => passedUpMega(battle, {side: 'me', slot}) === undefined;
    if (!started) myCan.push(...out.active.me.filter((s): s is number => s !== null && can(s)));
    const pick = plan.me !== undefined ? plan.me : myCan.find(fresh) ?? null;
    battle.myTeam.forEach((set, slot) => {
      // On the field, the one picked (none once this turn's moves have begun). On the bench, each as if it came in and
      // did (for its Speed against this one), unless you said.
      const counted = out.active.me.includes(slot) ? !started && slot === pick : plan.me !== undefined ? slot === pick : fresh(slot);
      if (!can(slot) || !counted) return;
      out.mons[`me${slot}`].mega = true;
      myMegas.push(slot);
      // Only one on the field changes the weather now.
      const forme = megaFormeOf(gen, set)!;
      const ability = Object.values(gen.species.get(toID(forme))?.abilities ?? {})[0] as string | undefined;
      if (out.active.me.includes(slot)) selfBoost(out.mons[`me${slot}`], ability);
      if (out.active.me.includes(slot) && bringsField(ability)) {
        const c = snap.mons[`me${slot}`];
        fx.push({ability, speed: () => (more.fmt ? finalSpeed(gen, makePokemon(gen, mySpec(gen, more.fmt, set, c), c), makeField(more.fmt.gameType, snap.field, 'me')) : 0)});
      }
    });
  }
  // In the order they evolve: the faster first (the slower under Trick Room); the last one's weather or terrain stays.
  if (more.fmt && fx.length > 1) {
    const speeds = new Map(fx.map(x => [x, x.speed()]));
    fx.sort((a, b) => (snap.field.trickRoom ? speeds.get(a)! - speeds.get(b)! : speeds.get(b)! - speeds.get(a)!));
  }
  const megaField: NonNullable<PredictionField['megaField']> = {};
  for (const {ability} of fx) {
    if (WEATHER_ABILITY[ability]) megaField.weather = WEATHER_ABILITY[ability];
    if (TERRAIN_ABILITY[ability]) megaField.terrain = TERRAIN_ABILITY[ability];
  }
  out.field = {...out.field, ...megaField};
  return {snap: out, mega, myMegas, myCan, ...(fx.length ? {megaField} : {}), ...(view !== belief ? {belief: view} : {})};
}

/** A Mega's ability that raises its own stat as it evolves: Mega Tatsugiri's Special Order, +1 Sp. Atk (Regulation M-D). */
function selfBoost(c: MonCondition, ability: string | undefined) {
  if (ability === 'Special Order') c.boosts = {...c.boosts, spa: Math.min(6, (c.boosts.spa ?? 0) + 1)};
}

/** Hypotheses below this posterior mass are skipped in predictions. */
export const PRUNE = 1e-5;

export interface SpeedMatchup {
  mySlot: number;
  mySpeed: number;
  pFaster: number;
  pTie: number;
}

/** An opponent's effective Speed right now (boosts, Tailwind, Scarf, paralysis…): distribution and 95% range. */
export interface SpeedProfile {
  dist: [speed: number, p: number][];
  lo: number;
  hi: number;
  mode: number;
}

export function speedProfile(fmt: FormatData, gen: Gen, battle: Battle, belief: MonBelief, snap: Snapshot): SpeedProfile {
  const ctx: Ctx = {fmt, gen, battle, spaces: []};
  const {space, post} = belief;
  const ref = {side: 'opp' as const, slot: belief.slot};
  const memo = new Map<string, [number, number]>();
  const m = new Map<number, number>();
  let total = 0;
  for (let h = 0; h < space.n; h++) {
    if (post[h] < PRUNE) continue;
    const [, s] = oppOrderKey(ctx, space, h, ref, 'Tackle', snap, memo);
    m.set(s, (m.get(s) ?? 0) + post[h]);
    total += post[h];
  }
  const dist = [...m.entries()].map(([v, p]) => [v, p / (total || 1)] as [number, number]).sort((x, y) => x[0] - y[0]);
  const q = (x: number) => {
    let c = 0;
    for (const [v, p] of dist) if ((c += p) >= x) return v;
    return dist[dist.length - 1]?.[0] ?? 0;
  };
  let mode = dist[0]?.[0] ?? 0;
  let best = -1;
  for (const [v, p] of dist) if (p > best) [best, mode] = [p, v];
  return {dist, lo: q(0.025), hi: q(0.975), mode};
}

export function speedMatchups(
  fmt: FormatData, gen: Gen, battle: Battle, belief: MonBelief, snap: Snapshot, profile = speedProfile(fmt, gen, battle, belief, snap),
): SpeedMatchup[] {
  const dist = new Map(profile.dist);
  return battle.myTeam.map((set, mySlot) => {
    const cond = snap.mons[`me${mySlot}`];
    const mon = makePokemon(gen, mySpec(gen, fmt, set, cond), cond);
    const mySpeed = finalSpeed(gen, mon, makeField(fmt.gameType, snap.field, 'me'));
    let pFaster = 0;
    let pTie = 0;
    let total = 0;
    for (const [s, p] of dist) {
      total += p;
      if (s > mySpeed) pFaster += p;
      else if (s === mySpeed) pTie += p;
    }
    return {mySlot, mySpeed, pFaster: pFaster / (total || 1), pTie: pTie / (total || 1)};
  });
}

export interface DamageMatchup {
  move: string;
  /** Its type as it lands (Aerilate, Weather Ball…) and the type multiplier (0 when immune), most likely case. */
  type: string;
  eff: number;
  /** Percent of the defender's max HP (95% range over rolls and its possible sets). */
  lo: number;
  mid: number;
  hi: number;
  /** Probability this hit KOs from the defender's current HP. */
  ko: number;
  /** A would-be KO that Focus Sash stops. */
  sash?: boolean;
  /** A would-be KO that Sturdy stops (yours, at full HP). */
  sturdy?: boolean;
  /** Theirs at full HP: how likely its Focus Sash leaves it at 1 HP where this hit would KO (that much less `ko`). */
  sashSaves?: number;
  /** Theirs at full HP: how likely Sturdy does (Skarmory's ability, 4% of Archaludon's). */
  sturdySaves?: number;
  /**
   * How likely its Disguise, still up, takes this hit (all but a Mold Breaker's, if it hits once): an eighth of its HP and
   * no KO (`ko` has it so), where the range is what the next one would do. A move that hits more than once has it in its
   * range.
   */
  disguise?: number;
  /** No damage, though its type would have it hit: a priority move Psychic Terrain or Armor Tail stops (likeliest case). */
  blocked?: boolean;
  /**
   * Poltergeist: how likely its target holds nothing, so that it fails (`ko` has it so); the range is what it does where
   * it holds something (0 where it can't).
   */
  noItem?: number;
  /** Shown for the move's name, where it's the move in some case (Round ×2), and why. */
  label?: string;
  note?: string;
  /** One coming in: the defender's HP when it's hit (% of its max: after entry hazards), likeliest case. */
  hp?: number;
  /** One coming in: the stages its arrival put on the attacker's attacking stat (Intimidate: -1), likeliest case. */
  shift?: number;
  /**
   * A move the game rolls the hits of (two to five…), with none told: each count, how likely, and its range (95%, as
   * `lo`–`hi`, which are over them all, as `ko` is).
   */
  byHits?: {n: number; p: number; lo: number; hi: number}[];
}

/** The likeliest (type, multiplier, blocked) of a move over the hypotheses, weighted by posterior. */
function modal(kinds: Map<string, number>): {type: string; eff: number; blocked?: boolean} {
  let best = '';
  let w = -1;
  for (const [k, v] of kinds) if (v > w) [best, w] = [k, v];
  const [type, eff, blocked] = best.split('|');
  return {type: type ?? '', eff: eff === undefined ? 1 : Number(eff), ...(blocked === 'b' ? {blocked: true} : {})};
}

/** A calc's kind: its type as it lands, its multiplier (0 when nothing lands), and whether priority was stopped. */
const kindOf = (res: DamageOutcome, mv: Move, defender: Pokemon, field: Field) => {
  // Immune (by type or ability) reads as ×0 whatever the chart says.
  const eff = [...res.dist.keys()].every(d => d <= 0) ? 0 : res.effectiveness;
  return `${res.moveType}|${eff}${eff === 0 && res.effectiveness > 0 && priorityBlocked(mv, defender, field) ? '|b' : ''}`;
};

/** `over`: the posterior mass of the points, where they aren't all of it. */
function summarize(move: string, points: [pct: number, w: number][], ko: number, total: number, kinds: Map<string, number>, over = total): DamageMatchup {
  points.sort((a, b) => a[0] - b[0]);
  const q = (x: number) => {
    let c = 0;
    for (const [v, w] of points) {
      c += w;
      if (c >= x * over) return v;
    }
    return points.length ? points[points.length - 1][0] : 0;
  };
  return {move, ...modal(kinds), lo: q(0.025), mid: q(0.5), hi: q(0.975), ko: ko / (total || 1)};
}

/**
 * The turn a hypothesis of the opponent makes, from the ability and item it gives it: one of theirs coming in (its
 * entry ability), or one of theirs taking what one of mine brings in (Defiant, Clear Amulet…). See switchInTurn.
 */
export type TurnOf = (ability: string, item: string) => Snapshot;

/** A case the battle so far doesn't show (worker.ts): Round after its partner's, Dragon Darts split, a switch-in. */
export interface MoveOpts {
  power?: number;
  hits?: number;
  /** One coming in: the turn for each hypothesis. The battle's own (the `snap` given) if unset. */
  turn?: TurnOf;
  /** Its partner's Helping Hand this turn (×1.5), counted (the board's HH switch). */
  helpingHand?: boolean;
}

/**
 * This turn with `slot` of `side` coming in for one on the field (an empty place first), for each ability and item
 * the opponent in `assumed` may have: entry hazards on its way in, then its entry ability (weather, terrain,
 * Intimidate and how each takes it), as the live state does a switch. It can't Mega Evolve on its way in. Cases that
 * come out the same are one turn, so the calcs aren't run twice. `megaField`: the weather and terrain this turn's
 * Megas leave (predictionSnapshot), there after any switch: Megas evolve once the switches are made. `also`: another
 * of that side coming in at once, to the next empty place (both of yours fainted, and both in the back come in).
 */
export function switchInTurn(
  ctx: StateCtx, snap: Snapshot, side: SideID, slot: number, assumed: number, megaField?: PredictionField['megaField'], also?: number,
): TurnOf {
  const positions = snap.active[side];
  const empty = positions.flatMap((s, i) => (s === null || (snap.mons[`${side}${s}`]?.hp ?? 1) <= 0 ? [i] : []));
  const position = empty[0] ?? 0;
  const base = structuredClone(snap);
  for (const x of also === undefined ? [slot] : [slot, also]) {
    const key = `${side}${x}`;
    base.mons[key] = {...(base.mons[key] ?? defaultCondition(100)), mega: ctx.battle.live.mons[key]?.mega ?? false};
  }
  const memo = new Map<string, Snapshot>();
  const alike = new Map<string, Snapshot>();
  return (ability, item) => {
    const k = `${ability}|${item}`;
    let s = memo.get(k);
    if (!s) {
      const a = assuming(ctx, assumed, ability, item);
      let made = applySwitch(a, base, side, position, slot);
      if (also !== undefined && empty[1] !== undefined) made = applySwitch(a, made, side, empty[1], also);
      if (megaField) made.field = {...made.field, ...megaField};
      const print = JSON.stringify(made);
      s = alike.get(print) ?? made;
      alike.set(print, s);
      memo.set(k, s);
    }
    return s;
  };
}

/**
 * The next turn with `slot` of yours come in for one that fainted, at this turn's end: as switchInTurn has it (entry
 * hazards, then its entry ability; with `also`, the other in the back that comes in beside it, both of yours having
 * fainted), then, if `mega`, its Mega Evolution as that turn starts, before anyone moves (its Mega's stats, type and
 * ability, and the weather or terrain it brings). Unlike one switched in during a turn, it moves in that turn, and can
 * Mega Evolve in it.
 */
export function replacementTurn(
  ctx: StateCtx, snap: Snapshot, slot: number, assumed: number, megaField?: PredictionField['megaField'], mega = false, also?: number,
): TurnOf {
  const comeIn = switchInTurn(ctx, snap, 'me', slot, assumed, megaField, also);
  const forme = mega ? megaFormeOf(ctx.gen, ctx.battle.myTeam[slot]) : undefined;
  if (!forme) return comeIn;
  const ability = Object.values(ctx.gen.species.get(toID(forme))?.abilities ?? {})[0] as string | undefined;
  const key = `me${slot}`;
  const evolved = new Map<Snapshot, Snapshot>();
  return (a, item) => {
    const s = comeIn(a, item);
    let out = evolved.get(s);
    if (!out) {
      const c: MonCondition = {...s.mons[key], mega: true};
      selfBoost(c, ability);
      out = {...s, mons: {...s.mons, [key]: c}};
      if (ability && WEATHER_ABILITY[ability]) out.field = {...out.field, weather: WEATHER_ABILITY[ability]};
      if (ability && TERRAIN_ABILITY[ability]) out.field = {...out.field, terrain: TERRAIN_ABILITY[ability]};
      evolved.set(s, out);
    }
    return out;
  };
}

/**
 * One of theirs coming in for one of theirs on the field, for the what-if: the entry ability it's taken to have (its
 * likeliest), and the Speed of the one going out (its likeliest), which says when it goes.
 */
export interface TheirSwitch {
  in: number;
  out: number;
  ability: string;
  speed: number;
}

/** A switch in the what-if, of either side, as it goes in. */
export type AnySwitch = {side: 'me'; in: number; out: number} | ({side: 'opp'} & TheirSwitch);

/**
 * The turn as the board's what-if makes it: `switches`, yours on the bench able to fight in for yours on the field,
 * and `theirs` (with the entry ability each is taken to have), before anyone moves: entry hazards, then each one's
 * entry ability (weather, terrain, Intimidate and how the other side takes it), as the live state does a switch. None
 * if one can't be.
 */
export function whatIfSnapshot(ctx: StateCtx, switches: readonly {in: number; out: number}[], theirs: readonly TheirSwitch[] = []): Snapshot | null {
  const {battle, fmt} = ctx;
  const live = battle.live;
  const alive = (key: string) => (live.mons[key]?.hp ?? 1) > 0;
  const bench = myBenchOf(battle, fmt.bring);
  const distinct = (xs: readonly {in: number; out: number}[]) =>
    new Set(xs.map(w => w.in)).size === xs.length && new Set(xs.map(w => w.out)).size === xs.length;
  if (!switches.length && !theirs.length) return null;
  if (!distinct(switches) || !distinct(theirs)) return null;
  if (switches.some(w => !live.active.me.includes(w.out) || !alive(`me${w.out}`) || !bench.includes(w.in))) return null;
  const theirsOk = (w: TheirSwitch) => live.active.opp.includes(w.out) && alive(`opp${w.out}`) && !live.active.opp.includes(w.in)
    && alive(`opp${w.in}`) && w.in >= 0 && w.in < battle.oppPreview.length;
  if (!theirs.every(theirsOk)) return null;
  // Switches go by the Speed of the one going out (switchOrder), each one's entry ability as it lands: with two
  // weather or terrain setters coming in, the last one's stays.
  let next = live;
  for (const w of switchOrder(ctx, switches, theirs)) {
    next = w.side === 'me'
      ? applySwitch(ctx, next, 'me', next.active.me.indexOf(w.out), w.in)
      : applySwitch(assuming(ctx, w.in, w.ability, ''), next, 'opp', next.active.opp.indexOf(w.out), w.in);
  }
  return next;
}

/**
 * The order switches go in, yours and theirs: by the Speed of the one going out, the faster first (the slower under
 * Trick Room); theirs by its likeliest.
 */
export function switchOrder(ctx: StateCtx, switches: readonly {in: number; out: number}[], theirs: readonly TheirSwitch[] = []): AnySwitch[] {
  const {battle, fmt, gen} = ctx;
  const live = battle.live;
  const mine = (slot: number) => {
    const c = live.mons[`me${slot}`];
    return finalSpeed(gen, makePokemon(gen, mySpec(gen, fmt, battle.myTeam[slot], c), c), makeField(fmt.gameType, live.field, 'me'));
  };
  const all: [AnySwitch, number][] = [
    ...switches.map(w => [{side: 'me' as const, in: w.in, out: w.out}, mine(w.out)] as [AnySwitch, number]),
    ...theirs.map(w => [{side: 'opp' as const, ...w}, w.speed] as [AnySwitch, number]),
  ];
  return all.sort((a, b) => (live.field.trickRoom ? a[1] - b[1] : b[1] - a[1])).map(([w]) => w);
}

/**
 * Hypotheses that look the same to a calc, pooled with their summed posterior: the same forme, the stats that can
 * change it (relevantStats), item and ability. One view stands for each. Kept per belief and condition, per kind of
 * calc, as the worker asks for many moves at once.
 */
interface Pool {
  views: HypView[];
  /** Its forme's index, for item classes. */
  formes: number[];
  /** forme|pre-Mega|the stats that matter. */
  keys: string[];
  w: number[];
  total: number;
}

const pools = new WeakMap<MonBelief, WeakMap<MonCondition, Map<string, Pool>>>();

function pooled(fmt: FormatData, gen: Gen, belief: MonBelief, cond: MonCondition, move: string, role: 'attacker' | 'defender'): Pool {
  return pooledOn(fmt, belief, cond, relevantStats(gen, move, role, ''), role);
}

/** The same, on the stats (by index) given: several moves' at once (rollsInto). */
function pooledOn(fmt: FormatData, belief: MonBelief, cond: MonCondition, rel: readonly number[], role: 'attacker' | 'defender'): Pool {
  const sig = `${role}|${rel.join(',')}`;
  let byCond = pools.get(belief);
  if (!byCond) pools.set(belief, (byCond = new WeakMap()));
  let bySig = byCond.get(cond);
  if (!bySig) byCond.set(cond, (bySig = new Map()));
  const found = bySig.get(sig);
  if (found) return found;
  const all = [0, 1, 2, 3, 4, 5];
  const {space, post} = belief;
  const index = new Map<string, number>();
  const p: Pool = {views: [], formes: [], keys: [], w: [], total: 0};
  for (let h = 0; h < space.n; h++) {
    if (post[h] < PRUNE) continue;
    const v = hypView(fmt, space, h, cond);
    const key = `${space.f[h]}|${v.pre}|${(usesAllStats(v.ability) ? all : rel).map(i => v.stats[i]).join('/')}`;
    const full = `${key}|${v.item}|${v.ability}`;
    let i = index.get(full);
    if (i === undefined) {
      index.set(full, (i = p.views.length));
      p.views.push(v);
      p.formes.push(space.f[h]);
      p.keys.push(key);
      p.w.push(0);
    }
    p.w[i] += post[h];
    p.total += post[h];
  }
  bySig.set(sig, p);
  return p;
}

/** Its forme with its likeliest spread and first ability, holding `item`: what item classes are told apart on. */
export function reprSpec(fmt: FormatData, forme: FormeSpace, cond: MonCondition, item: string): MonSpec {
  const pre = !!forme.preMega && !cond.mega;
  const spread = forme.spreads[0];
  return {
    species: pre ? forme.preMega! : forme.species, level: fmt.level, nature: spread.nature, evs: spread.evs, item,
    ability: pre ? forme.abilities[0] : forme.megaAbility ?? forme.abilities[0],
  };
}

/** The attacker's stat a move hits with, for the stages a switch-in puts on it (none where it's not the attacker's own). */
function attackStat(gen: Gen, move: string): BoostID | undefined {
  const m = gen.moves.get(toID(move));
  if (!m || toID(move) === 'foulplay') return undefined;
  if (toID(move) === 'bodypress') return 'def';
  return m.category === 'Physical' ? 'atk' : m.category === 'Special' ? 'spa' : undefined;
}

/**
 * `saved`, `held`: the chance a Focus Sash it holds, or Sturdy, stops a KO (theirs at full HP). `decoy`: its Disguise takes
 * the hit. `fails`: Poltergeist, on one that holds nothing. `byHits`: a move the game rolls the hits of, each count's
 * chance and rolls (`rolls` being them all).
 */
type Calc = {
  rolls: [number, number][]; ko: number; saved?: number; held?: number; decoy?: boolean; fails?: boolean; kind: string; byHits?: {n: number; p: number; rolls: [number, number][]}[];
};

/** A calc's rolls, as % of `max`: all of them, and for a move the game rolls the hits of, each count's. */
function rollsOf(res: DamageOutcome, max: number): Pick<Calc, 'rolls' | 'byHits'> {
  const pct = (dist: Map<number, number>) => [...dist].map(([roll, p]) => [(100 * roll) / max, p] as [number, number]);
  return {rolls: pct(res.dist), ...(res.byHits && res.byHits.length > 1 ? {byHits: res.byHits.map(({n, p, dist}) => ({n, p, rolls: pct(dist)}))} : {})};
}

/** A Focus Sash (or Sturdy) stops a KO only from a move that hits once: the first of several takes it, the next one KOs. */
export const hitsOnce = (mv: Move, attacker: Pokemon) => mv.hits <= 1 && !attacker.hasAbility('Parental Bond');
/** Sturdy holds as a Focus Sash does, from full HP, unless the attacker's Mold Breaker gets past it. */
export const sturdyHolds = (ability: string | undefined, mv: Move, attacker: Pokemon) =>
  ability === 'Sturdy' && hitsOnce(mv, attacker) && !breaksMold(attacker);

/** It does something, to one with no Disguise. */
const lands = (res: DamageOutcome) => [...res.dist.keys()].some(d => d > 0);
/** What a Disguise broken costs its holder: an eighth of its HP. */
const broken = (max: number): Map<number, number> => new Map([[Math.floor(max / 8), 1]]);

/** Each calc's posterior mass into one summary (rolls, KO chance, type and multiplier, what a Focus Sash saves). */
function tally(move: string, mass: Map<Calc, number>, total: number): DamageMatchup {
  const kinds = new Map<string, number>();
  const points: [number, number][] = [];
  // Each count: its chance over the posterior, and its rolls over the cases it's possible in (`w`).
  const counts = new Map<number, {p: number; w: number; points: [number, number][]}>();
  let ko = 0;
  let saved = 0;
  let held = 0;
  let decoy = 0;
  let fails = 0;
  for (const [m, w] of mass) {
    kinds.set(m.kind, (kinds.get(m.kind) ?? 0) + w);
    if (m.fails) {
      fails += w;
      continue;
    }
    for (const [pct, p] of m.rolls) points.push([pct, p * w]);
    for (const {n, p, rolls} of m.byHits ?? []) {
      const c = counts.get(n) ?? {p: 0, w: 0, points: []};
      counts.set(n, c);
      c.p += p * w;
      c.w += w;
      for (const [pct, q] of rolls) c.points.push([pct, q * w]);
    }
    ko += m.ko * w;
    saved += (m.saved ?? 0) * w;
    held += (m.held ?? 0) * w;
    if (m.decoy) decoy += w;
  }
  const out = summarize(move, points, ko, total, kinds, total - fails);
  const byHits = [...counts].sort((a, b) => a[0] - b[0]).map(([n, c]) => {
    const {lo, hi} = summarize(move, c.points, 0, c.w, new Map());
    return {n, p: c.p / (total || 1), lo, hi};
  });
  return {
    ...out, ...(saved > 0 ? {sashSaves: saved / (total || 1)} : {}), ...(held > 0 ? {sturdySaves: held / (total || 1)} : {}),
    ...(decoy > 0 ? {disguise: decoy / (total || 1)} : {}), ...(fails > 0 ? {noItem: fails / (total || 1)} : {}),
    ...(byHits.length > 1 ? {byHits} : {}),
  };
}

/**
 * How many a spread move of `actor`'s goes at on this field: the other side's still standing, and its partner too for
 * one that hits all around it (Earthquake). One alone takes it at full power (5 Dec review: a Heat Wave into a lone
 * Staraptor was shown at 16–20% and took 25%; all 11 such hits fit at full power).
 */
export function spreadTargets(gen: Gen, fmt: FormatData, snap: Snapshot, actor: MonRef, move: string): number {
  if (fmt.gameType !== 'doubles') return 1;
  const target = dexMove(gen, move)?.target;
  const standing = (side: SideID, but?: number) =>
    snap.active[side].filter(s => s !== null && s !== but && (snap.mons[`${side}${s}`]?.hp ?? 1) > 0).length;
  const foes = standing(actor.side === 'me' ? 'opp' : 'me');
  if (target === 'allAdjacentFoes') return Math.max(1, foes);
  if (target === 'allAdjacent') return Math.max(1, foes + standing(actor.side, actor.slot));
  return 1;
}

/** Of the turns hypotheses made, the one most of the posterior is on. */
function likeliest<T extends {w: number}>(turns: Map<Snapshot, T>): T {
  return [...turns.values()].reduce((a, b) => (b.w > a.w ? b : a));
}

/** My move into this opponent, integrating over what it might be. */
export function myMoveInto(
  fmt: FormatData, gen: Gen, battle: Battle, belief: MonBelief, mySlot: number, move: string, snap: Snapshot, opts: MoveOpts = {},
): DamageMatchup | null {
  if (!isDamagingMove(gen, move) || DAMAGE_NOT_FROM_STATS.has(toID(move))) return null;
  const set = battle.myTeam[mySlot];
  const oppCond = snap.mons[`opp${belief.slot}`] ?? defaultCondition(100);
  const bp = opts.power ?? powerFromHistory(gen, battle, {side: 'me', slot: mySlot}, move, undefined, {side: 'opp', slot: belief.slot});
  // The attacker, field and move on each turn the hypotheses make (the battle's own, unless one is coming in), built
  // once; the move's targets as that turn has them (one of yours come in for one that fainted is one more).
  type Turn = {
    id: number; w: number; me: MonCondition; opp: MonCondition; attacker: ReturnType<typeof makePokemon>; field: ReturnType<typeof makeField>;
    mv: Move;
  };
  const turns = new Map<Snapshot, Turn>();
  const turnOf = (s: Snapshot): Turn => {
    let t = turns.get(s);
    if (!t) {
      const me = s.mons[`me${mySlot}`] ?? defaultCondition(1);
      t = {
        id: turns.size, w: 0, me, opp: s.mons[`opp${belief.slot}`] ?? defaultCondition(100),
        // Attacking, an Aegislash is in its Blade forme (Stance Change).
        attacker: makePokemon(gen, mySpec(gen, fmt, set, me), {...me, blade: true}),
        field: makeField(fmt.gameType, s.field, 'me', {charge: me.charged, helpingHand: opts.helpingHand}),
        mv: makeMove(gen, move, {targets: spreadTargets(gen, fmt, s, {side: 'me', slot: mySlot}, move), bp, hits: opts.hits}),
      };
      turns.set(s, t);
    }
    return t;
  };
  const now = turnOf(snap);
  const mv = now.mv;
  // Items that change nothing here count as one (as in the likelihoods); Focus Sash only shows in whether it's a KO.
  const classes = itemClasses(belief.space, (fi, item) => runCalc(gen, now.attacker,
    makePokemon(gen, reprSpec(fmt, belief.space.formes[fi], oppCond, item), oppCond), mv, now.field), item => item === 'Focus Sash');
  const pool = pooled(fmt, gen, belief, oppCond, move, 'defender');
  const memo = new Map<string, Calc>();
  const mass = new Map<Calc, number>();
  const disguise = disguiseUp({gen, fmt, battle}, {side: 'opp', slot: belief.slot});
  for (let i = 0; i < pool.views.length; i++) {
    const v = pool.views[i];
    const t = opts.turn ? turnOf(opts.turn(v.ability, v.has ? v.item : '')) : now;
    t.w += pool.w[i];
    const cls = classes.get(`${pool.formes[i]}|${v.item}`) ?? v.item;
    const key = `${t.id}|${pool.keys[i]}|${cls}|${v.ability}`;
    let m = memo.get(key);
    if (!m) {
      const c = t.opp;
      // Every true HP that reads as the % on screen is equally possible.
      const candidates = hpCandidates(c.hp, v.stats[0], battle.settings, c.hpEstimated || c.hpUnknown);
      const d = makePokemon(gen, cls === 'n' ? {...v.spec, item: NO_ITEM} : v.spec, c, 0, candidates[Math.floor(candidates.length / 2)]);
      const once = hitsOnce(t.mv, t.attacker);
      const res = runCalc(gen, t.attacker, d, t.mv, t.field, takenTimes(c), disguise && !once);
      const decoy = disguise && once && disguiseTakes(t.attacker, d) && lands(res);
      const sash = v.has && v.item === 'Focus Sash' && once;
      const sturdy = !sash && sturdyHolds(v.ability, t.mv, t.attacker);
      let k = 0;
      let saved = 0;
      let held = 0;
      for (const [roll, p] of decoy ? broken(res.maxHP) : res.dist) {
        const kos = candidates.filter(hp => roll >= hp && !((sash || sturdy) && hp === res.maxHP)).length;
        k += (p * kos) / candidates.length;
        const at1 = (p * candidates.filter(hp => roll >= hp && hp === res.maxHP).length) / candidates.length;
        if (sash) saved += at1;
        if (sturdy) held += at1;
      }
      m = {...rollsOf(res, res.maxHP), ko: k, saved, held, decoy, fails: needsItem(t.mv, d) && res.effectiveness > 0, kind: kindOf(res, t.mv, d, t.field)};
      memo.set(key, m);
    }
    mass.set(m, (mass.get(m) ?? 0) + pool.w[i]);
  }
  const out = tally(move, mass, pool.total);
  if (!opts.turn) return out;
  const best = likeliest(turns);
  const stat = attackStat(gen, move);
  const shift = stat ? (best.me.boosts[stat] ?? 0) - (now.me.boosts[stat] ?? 0) : 0;
  return {...out, hp: best.opp.hp, shift: shift || undefined};
}

/** One of yours' hit on one view of an opponent's hypotheses (rollsByView), from full HP. */
export interface ViewHit {
  /** Its damage in HP, as likely as each is. */
  dist: Map<number, number>;
  /** Its type as it lands, and the type multiplier (0: nothing lands). */
  type: string;
  eff: number;
  /** It hits once: a Focus Sash or Sturdy holds against it (not against one of several hits). */
  once: boolean;
  /** Its user's Mold Breaker (Teravolt, Turboblaze) gets past Sturdy and Disguise. */
  breaks: boolean;
  /** Its damage once the view has lost its item (a resist berry used up): worked out when asked. */
  without(): Map<number, number>;
}

/** One view of an opponent's hypotheses (those a calc can't tell apart), with each hit asked for on it. */
export interface ViewRolls {
  /** Its posterior mass. */
  w: number;
  maxHP: number;
  /** Its item ('' if none) and ability. */
  item: string;
  ability: string;
  /** Each attack asked for, in order. */
  hits: ViewHit[];
}

/** Calcs kept by the caller across rollsByView calls on one opponent: the turn's attacker, defender and field are in
 *  their keys, so turns that come out the same share them. */
export interface RollMemo {
  sides: Map<string, {key: string; attacker: Pokemon; field: Field; mv: Move; classes: Map<string, string>; once: boolean; breaks: boolean}>;
  calcs: Map<string, DamageOutcome>;
}
export const rollMemo = (): RollMemo => ({sides: new Map(), calcs: new Map()});

/**
 * Items whose part comes between two hits, or in whether one lands, not in one calc: kept apart from those that change
 * nothing. (Not Weakness Policy: it raises its holder's Attack and Sp. Atk, nothing that changes the hits it takes.)
 */
export const BETWEEN_HITS: ReadonlySet<string> = new Set(['Focus Sash', 'Sitrus Berry', 'Oran Berry', 'Focus Band', 'Bright Powder']);
/** Moves whose power or category comes from stat stages themselves (Stored Power, Punishment, Shell Side Arm…). */
const STAGES_ALL = new Set(['storedpower', 'powertrip', 'punishment', 'shellsidearm', 'photongeyser', 'terablast']);

/**
 * Hits of yours on an opponent at full HP, view by view of its hypotheses (pooled on the stats any of them needs), so
 * two hits on the same one can be put together (what comes between them: a Sitrus Berry, a Focus Sash, a resist
 * berry…; combo.ts). `cond`: its condition the views are read with (Mega Evolved or not); `turn`: the turn for each
 * of its abilities and items (its entry ability, a seed). `sigs`, if given, gets each attack's turns as the memo knows
 * them (what its rolls come from), for a caller's own memo.
 */
export function rollsByView(
  fmt: FormatData, gen: Gen, battle: Battle, belief: MonBelief, attacks: readonly {slot: number; move: string; hits?: number}[],
  cond: MonCondition, turn: TurnOf, memo: RollMemo, sigs?: string[],
): ViewRolls[] {
  const oppKey = `opp${belief.slot}`;
  const rel = [...new Set(attacks.flatMap(a => relevantStats(gen, a.move, 'defender', '')))].sort((x, y) => x - y);
  const pool = pooledOn(fmt, belief, cond, rel, 'defender');
  type Side = RollMemo['sides'] extends Map<string, infer S> ? S : never;
  // The stat stages a hit can feel: the attacker's in the stat it hits with, the defender's in the one it's hit in
  // (Foul Play the target's Attack, Gyro Ball and Electro Ball the Speeds). An Intimidate of either side's leaves the
  // rest the same calc.
  const felt = (move: string) => {
    const id = toID(move);
    const cat = gen.moves.get(id)?.category;
    // Their power or category from the stages themselves: all of them count.
    if (STAGES_ALL.has(id)) return {me: null, opp: null};
    const speeds = id === 'gyroball' || id === 'electroball' ? ['spe'] : [];
    return {
      me: [...(id === 'bodypress' ? ['def'] : id === 'foulplay' ? [] : cat === 'Physical' ? ['atk'] : ['spa']), ...speeds],
      opp: [cat === 'Physical' || ['psyshock', 'psystrike', 'secretsword'].includes(id) ? 'def' : 'spd', ...(id === 'foulplay' ? ['atk'] : []), ...speeds],
    };
  };
  const only = (c: MonCondition, keep: string[] | null) =>
    keep ? {...c, boosts: Object.fromEntries(Object.entries(c.boosts).filter(([k]) => keep.includes(k)))} : c;
  // Each attack on a turn: its attacker, field and move, and the item classes of its calc, built once.
  const sideOf = (s: Snapshot, a: (typeof attacks)[number]): Side => {
    const me = s.mons[`me${a.slot}`] ?? defaultCondition(1);
    const opp = s.mons[oppKey] ?? defaultCondition(100);
    const targets = spreadTargets(gen, fmt, s, {side: 'me', slot: a.slot}, a.move);
    const f = felt(a.move);
    const key = `${a.slot}|${a.move}|${a.hits ?? ''}|${JSON.stringify([only(me, f.me), only(opp, f.opp), s.field, targets])}`;
    let side = memo.sides.get(key);
    if (!side) {
      // Attacking, an Aegislash is in its Blade forme (Stance Change).
      const attacker = makePokemon(gen, mySpec(gen, fmt, battle.myTeam[a.slot], me), {...me, blade: true});
      const field = makeField(fmt.gameType, s.field, 'me', {charge: me.charged});
      const bp = powerFromHistory(gen, battle, {side: 'me', slot: a.slot}, a.move, undefined, {side: 'opp', slot: belief.slot});
      const mv = makeMove(gen, a.move, {targets, bp, hits: a.hits});
      const classes = itemClasses(belief.space, (fi, item) => runCalc(gen, attacker,
        makePokemon(gen, reprSpec(fmt, belief.space.formes[fi], opp, item), opp), mv, field), item => BETWEEN_HITS.has(item));
      side = {key, attacker, field, mv, classes, once: hitsOnce(mv, attacker), breaks: breaksMold(attacker)};
      memo.sides.set(key, side);
    }
    return side;
  };
  const byTurn = new Map<Snapshot, Side[]>();
  const sidesOf = (s: Snapshot) => {
    let got = byTurn.get(s);
    if (!got) byTurn.set(s, (got = attacks.map(a => sideOf(s, a))));
    return got;
  };
  const out: ViewRolls[] = [];
  for (let i = 0; i < pool.views.length; i++) {
    const v = pool.views[i];
    const item = v.has ? v.item : '';
    const t = turn(v.ability, item);
    const opp = t.mons[oppKey] ?? defaultCondition(100);
    const sides = sidesOf(t);
    const hits = attacks.map((_, k): ViewHit => {
      const side = sides[k];
      const cls = side.classes.get(`${pool.formes[i]}|${v.item}`) ?? v.item;
      const at = `${side.key}|${pool.keys[i]}|${v.ability}`;
      const calc = (key: string, spec: MonSpec, cond: MonCondition) => {
        let r = memo.calcs.get(key);
        if (!r) memo.calcs.set(key, (r = runCalc(gen, side.attacker, makePokemon(gen, spec, cond, 0, v.stats[0]), side.mv, side.field)));
        return r;
      };
      const bare = {...v.spec, item: NO_ITEM};
      const res = calc(`${at}|${cls}`, cls === 'n' ? bare : v.spec, opp);
      return {
        dist: res.dist, type: res.moveType, eff: [...res.dist.keys()].every(d => d <= 0) ? 0 : res.effectiveness, once: side.once, breaks: side.breaks,
        without: () => calc(`${at}|n`, bare, opp).dist,
      };
    });
    out.push({w: pool.w[i], maxHP: v.stats[0], item, ability: v.ability, hits});
  }
  if (sigs) {
    const turns = [...byTurn.values()];
    attacks.forEach((_, k) => (sigs[k] = [...new Set(turns.map(s => s[k].key))].sort().join('#')));
  }
  return out;
}

/** An opponent's (possible) move into my Pokémon. */
export function oppMoveInto(
  fmt: FormatData, gen: Gen, battle: Battle, belief: MonBelief, mySlot: number, move: string, snap: Snapshot, opts: MoveOpts = {},
): DamageMatchup | null {
  if (!isDamagingMove(gen, move) || DAMAGE_NOT_FROM_STATS.has(toID(move))) return null;
  const set = battle.myTeam[mySlot];
  const oppCond = snap.mons[`opp${belief.slot}`] ?? defaultCondition(100);
  const bp = opts.power ?? powerFromHistory(gen, battle, {side: 'opp', slot: belief.slot}, move, undefined, {side: 'me', slot: mySlot});
  // My Pokémon, the field and the move on each turn the hypotheses make (the battle's own, unless one is coming in),
  // built once; the move's targets as that turn has them (one of yours come in for one that fainted is one more).
  type Turn = {
    id: number; w: number; me: MonCondition; opp: MonCondition; defender: ReturnType<typeof makePokemon>; max: number; cur: number;
    sash: boolean; sturdy: boolean; field: ReturnType<typeof makeField>; mv: Move;
  };
  const turns = new Map<Snapshot, Turn>();
  const turnOf = (s: Snapshot): Turn => {
    let t = turns.get(s);
    if (!t) {
      const me = s.mons[`me${mySlot}`] ?? defaultCondition(1);
      const opp = s.mons[`opp${belief.slot}`] ?? defaultCondition(100);
      const defender = makePokemon(gen, mySpec(gen, fmt, set, me), me, 0, me.hp || undefined);
      const max = defender.maxHP();
      const cur = me.hp || max;
      t = {
        id: turns.size, w: 0, me, opp, defender, max, cur, sash: heldItem(me, set.item) === 'Focus Sash' && cur === max,
        sturdy: defender.hasAbility('Sturdy') && cur === max,
        field: makeField(fmt.gameType, s.field, 'opp', {charge: opp.charged, helpingHand: opts.helpingHand}),
        mv: makeMove(gen, move, {targets: spreadTargets(gen, fmt, s, {side: 'opp', slot: belief.slot}, move), bp, hits: opts.hits}),
      };
      turns.set(s, t);
    }
    return t;
  };
  const now = turnOf(snap);
  const mv = now.mv;
  const classes = itemClasses(belief.space, (fi, item) => runCalc(gen,
    makePokemon(gen, reprSpec(fmt, belief.space.formes[fi], oppCond, item), {...oppCond, blade: true}), now.defender, mv, now.field), () => false);
  const pool = pooled(fmt, gen, belief, oppCond, move, 'attacker');
  let sashSaves = false;
  let sturdySaves = false;
  const memo = new Map<string, Calc>();
  const mass = new Map<Calc, number>();
  const disguise = now.defender.hasAbility('Disguise') && disguiseUp({gen, fmt, battle}, {side: 'me', slot: mySlot});
  for (let i = 0; i < pool.views.length; i++) {
    const v = pool.views[i];
    const t = opts.turn ? turnOf(opts.turn(v.ability, v.has ? v.item : '')) : now;
    t.w += pool.w[i];
    const cls = classes.get(`${pool.formes[i]}|${v.item}`) ?? v.item;
    const key = `${t.id}|${pool.keys[i]}|${cls}|${v.ability}`;
    let m = memo.get(key);
    if (!m) {
      const a = makePokemon(gen, cls === 'n' ? {...v.spec, item: NO_ITEM} : v.spec, {...t.opp, blade: true}, 0,
        Math.max(1, Math.round((v.stats[0] * t.opp.hp) / 100)));
      const once = hitsOnce(t.mv, a);
      const res = runCalc(gen, a, t.defender, t.mv, t.field, takenTimes(t.me), disguise && !once);
      const decoy = disguise && once && disguiseTakes(a, t.defender) && lands(res);
      const sash = t.sash && once;
      const sturdy = !sash && t.sturdy && sturdyHolds('Sturdy', t.mv, a);
      let k = 0;
      for (const [roll, p] of decoy ? broken(t.max) : res.dist) {
        if (roll >= t.cur && !sash && !sturdy) k += p;
        if (roll >= t.cur && sash) sashSaves = true;
        if (roll >= t.cur && sturdy) sturdySaves = true;
      }
      m = {...rollsOf(res, t.max), ko: k, decoy, fails: needsItem(t.mv, t.defender) && res.effectiveness > 0, kind: kindOf(res, t.mv, t.defender, t.field)};
      memo.set(key, m);
    }
    mass.set(m, (mass.get(m) ?? 0) + pool.w[i]);
  }
  const out = {...tally(move, mass, pool.total), sash: sashSaves || undefined, sturdy: sturdySaves || undefined};
  if (!opts.turn) return out;
  const best = likeliest(turns);
  const stat = attackStat(gen, move);
  const shift = stat ? (best.opp.boosts[stat] ?? 0) - (now.opp.boosts[stat] ?? 0) : 0;
  return {...out, hp: (100 * best.cur) / best.max, shift: shift || undefined};
}
