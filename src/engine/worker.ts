/// <reference lib="webworker" />
/**
 * Inference runs off the main thread so tapping never waits on it. The page sends
 * the format once and the battle on every change; the worker replies with belief
 * summaries and matchups (the big hypothesis arrays never leave the worker). Then,
 * a moment later, what a switch-in changes this turn (the board's bench columns),
 * one Pokémon at a time: given up as soon as a newer battle comes in.
 */
import type {FormatData} from '../data/format';
import type {PublishedTeam} from '../data/published';
import {getGen, isDamagingMove, toID} from '../data/dex';
import {helpingHandThisTurn, metBefore, myBenchOf, myPlaceToFill, sixKey} from './battle';
import {comboMemo, counterSetter, settersOf, type ComboMemo, type PairPlans} from './combo';
import {stateCtx} from './ctx';
import {matchupCell, matrixMemo, type MatrixCell, type MatrixMemo} from './matrix';
import {computeBeliefs, type MonBelief, type MoveBelief} from './posterior';
import {DOUBLED_IF} from './power';
import {
  myMoveInto, oppMoveInto, predictionSnapshot, replacementTurn, speedMatchups, speedProfile, switchInTurn, switchOrder, whatIfSnapshot, type AnySwitch,
  type DamageMatchup, type MegaCount,
  type MoveOpts, type SpeedMatchup, type SpeedProfile, type TheirSwitch, type TurnOf,
} from './predict';
import {entryEffect, myAbilityNow} from './state';
import type {Battle, Snapshot} from './types';

export type MonSummary = Omit<MonBelief, 'space' | 'post' | 'prior' | 'then' | 'pub'> & {formeNames: string[]};

/** One move's hit: `slot` is the other Pokémon (yours for your hits, theirs for theirs, as each list says). */
export interface Hit {
  slot: number;
  r: DamageMatchup;
}

export interface Matchups {
  speed: SpeedMatchup[];
  /** Its effective Speed right now. */
  profile: SpeedProfile;
  /** Your moves into it, from each of yours on the field (`slot`: yours). None while it's on the bench (SwitchIns). */
  mine: Hit[];
  /** Its moves into each of yours on the field (`slot`: yours). None while it's on the bench. */
  theirs: Hit[];
  /** It can still Mega Evolve: whether predictions count it as doing so this turn, and why. */
  mega?: MegaCount;
  /**
   * Its moves as the matchups take them, where that isn't as believed: counted as one of the Megas it could be (Mega
   * Charizard X's, not a blend of X's and Y's).
   */
  moves?: MoveBelief[];
  /** Your Pokémon counted as Mega Evolving this turn. */
  myMegas: number[];
  /** Yours on the field that could Mega Evolve this turn, counted or not. */
  myCan: number[];
  /** The field they're worked out on: the battle's (or the what-if's), with the weather and terrain Megas bring. */
  field: Snapshot['field'];
}

/** One coming in: the hits on it, and the entry ability it has that changes this turn (how likely, for theirs). */
export interface SwitchIn {
  hits: Hit[];
  entry?: {ability: string; p: number};
}

/** What a switch-in changes this turn, for the board, a moment after the result for the same battle. */
export interface SwitchIns {
  type: 'switchIns';
  reqId: number;
  /** Theirs on the bench, each as it comes in: your moves into it (`slot`: your attacker). */
  intoTheirs: Record<number, SwitchIn>;
  /**
   * Yours on the bench, each as it comes in: their moves into it from each of theirs on the field (`slot`: theirs). With
   * a place of yours to fill (one fainted), each as it would come in for it, on the next turn (myReplacement).
   */
  intoMine: Record<number, SwitchIn>;
  /** With a place of yours to fill, yours on the bench the same way: its moves into each of theirs on the field (`slot`). */
  fromMine?: Record<number, SwitchIn>;
  /** Beside a what-if's, the battle's own (to tell what the what-if changes), worked out after them. */
  plain?: {intoTheirs: Record<number, SwitchIn>; intoMine: Record<number, SwitchIn>};
  ms: number;
}

/**
 * Trick Room's counter at team preview (combo.ts), a while after the result: for each setter of theirs, beside each
 * of their other five, every two of yours' best plan to KO it before Trick Room goes up.
 */
export interface TrickRoomCounters {
  type: 'trickRoom';
  reqId: number;
  /** The six and your team (by species) they were worked out for. */
  six: string[];
  team: string[];
  /** Setter (their slot) → partner (their slot) → plans: each setter once all its partners are done. */
  setters: Record<number, Record<number, PairPlans>>;
  /** Setters still being worked out. */
  pending: number[];
  ms: number;
}

/**
 * The matchup matrix at team preview (matrix.ts), a while after the result: each of yours against each of their six,
 * one on one, as they're done (theirs one at a time, against all of yours).
 */
export interface MatchupMatrix {
  type: 'matrix';
  reqId: number;
  /** The six and your team (by species) they were worked out for. */
  six: string[];
  team: string[];
  /** Theirs (slot) → yours (slot) → the matchup. */
  cells: Record<number, Record<number, MatrixCell>>;
  /** Matchups still being worked out. */
  pending: number;
  ms: number;
}

/** One of yours on the bench, `in`, coming in for `out` on the field. */
export interface Switch {
  in: number;
  out: number;
}

/**
 * What might happen this turn that changes it, counted as done (the board's what-if): one or two of yours on the bench
 * coming in for ones on the field (each `in` and `out` once), and of theirs (`theirs`: one that may be in the back,
 * with its likeliest entry ability). Those coming in don't move this turn, and those going out can't come back in it.
 */
export interface WhatIf {
  switches: Switch[];
  theirs?: Switch[];
}

/**
 * Who's counted as using Helping Hand this turn, on each side (the board's HH switch): the one on the field beside it
 * hits ×1.5. Theirs (`opp`) and yours (`me`), by slot.
 */
export interface Helping {
  me?: number | null;
  opp?: number | null;
}

export type WorkerRequest =
  | {type: 'format'; fmt: FormatData}
  /** Earlier battles against the six of the battle on screen: its sets then count (see metBefore). */
  | {type: 'past'; battles: Battle[]}
  /** Published teams of a six (`six`: its names, sorted, joined by '|'): their sets count (see publishedFor). */
  | {type: 'published'; six: string; teams: PublishedTeam[]}
  /**
   * `focus`: theirs to give matchups for; `bench`: theirs to give switch-ins for (yours on the bench always);
   * `whatIf`: the matchups as that turn would be (the beliefs are the battle's own).
   */
  | {type: 'infer'; reqId: number; battle: Battle; focus: number[]; bench?: number[]; whatIf?: WhatIf; helping?: Helping};

export interface InferResult {
  type: 'result';
  reqId: number;
  mons: (MonSummary | null)[];
  notes: ReturnType<typeof computeBeliefs>['notes'];
  matchups: Record<number, Matchups>;
  /**
   * The what-if the matchups are for, and the field it makes (entry hazards, then its entry ability), with the battle's
   * own matchups (`plain`) to tell what it changes. None: the matchups are the battle's.
   */
  whatIf?: WhatIf & {live: Snapshot; plain: Record<number, Matchups>; order: AnySwitch[]};
  /** The Helping Hand the matchups count, where one is: as the switch was tapped, else one logged this turn. */
  helping?: Helping;
  ms: number;
  error?: string;
}

let fmt: FormatData | null = null;
/** The battles met before, as last sent. */
let pastBattles: Battle[] = [];
/** Those of this battle (same six, before it), newest first. */
const pastFor = (battle: Battle) => metBefore(battle, pastBattles, b => b.oppPreview, b => b.events.length > 0);
/** Them, for a cache's key. */
const pastKey = (battle: Battle) => pastFor(battle).map(b => `${b.id}@${b.updated}`);
/** The published teams of a six, as last sent, and how many times they were (for a cache's key). */
let published: {six: string; teams: PublishedTeam[]} = {six: '', teams: []};
let publishedSent = 0;
/** Those of this battle's six. */
const publishedOf = (battle: Battle) => (published.six === sixKey(battle.oppPreview) ? published.teams : []);
const publishedKey = (battle: Battle) => (publishedOf(battle).length ? publishedSent : 0);
/** The Helping Hand the request being worked on counts (its switch-ins too: an older request's stop before a newer one). */
let helping: Helping = {};

/** Whether `slot` on `side` hits with its partner's Helping Hand: the one using it on the field beside it, able to. */
function helped(live: Snapshot, side: 'me' | 'opp', slot: number, idle: readonly number[] = []): boolean {
  const by = helping[side];
  return by !== null && by !== undefined && by !== slot && live.active[side].includes(by) && !idle.includes(by)
    && (live.mons[`${side}${by}`]?.hp ?? 1) > 0;
}
/** The newest battle asked about: switch-ins for an older one stop. */
let latest = 0;

/**
 * Trick Room counters worked out for one battle at team preview (its six, your team, the Megas you said), by setter and
 * partner, so a newer request (a tap) carries on from where the last stopped; with the calcs of the setter under way.
 */
let trickRoomDone: {key: string; plans: Map<string, PairPlans>; memos: Map<number, ComboMemo>} | null = null;

/**
 * The matchup matrix worked out for one battle at team preview (its six, your team, the Megas you said), by their slot
 * and yours, so a newer request (a tap) carries on from where the last stopped; with their sets pooled.
 */
let matrixDone: {key: string; cells: Map<string, MatrixCell | null>; memo: MatrixMemo} | null = null;

/** Dragon Darts with two to go at: one dart at each, or both at one when the other's out of reach. */
const ONE_DART = 'One dart at each while both are there';
const BOTH_DARTS = 'Both darts at it: its partner is protected, immune or gone';

/** An entry ability that changes this turn's hits, as the live state applies one: Intimidate, weather, terrain. */
const changesTurn = (ability: string) => !!entryEffect(ability);

/** A move's doubled case (DOUBLED_IF), as its own label: "Round ×2". */
const twice = (r: DamageMatchup | null, note: string): DamageMatchup | null => r && {...r, label: `${r.move} ×2`, note};
const one = (r: DamageMatchup | null): DamageMatchup | null => r && {...r, note: ONE_DART};
const both = (r: DamageMatchup | null): DamageMatchup | null => r && {...r, label: 'Dragon Darts ×2', note: BOTH_DARTS};
const hits = (xs: {slot: number; r: DamageMatchup | null}[]): Hit[] => xs.filter((x): x is Hit => !!x.r);

/** Yours on the field (or the first two, before any are). */
function mySlotsOf(battle: Battle, live: Snapshot): number[] {
  const active = live.active.me.filter((s): s is number => s !== null);
  return active.length ? active : battle.myTeam.map((_, i) => i).slice(0, 2);
}

/**
 * The turn as the what-if makes it (whatIfSnapshot), with what it is: each switch in the order it goes in (theirs with
 * the entry ability it's taken to have, its likeliest that changes the turn); none if it can't be.
 */
function whatIfTurn(battle: Battle, w: WhatIf, all: (MonBelief | null)[]): (WhatIf & {live: Snapshot; order: AnySwitch[]}) | null {
  const gen = getGen(fmt!.gen);
  const ctx = stateCtx(fmt!, gen, battle, all);
  const theirs: TheirSwitch[] = [];
  for (const x of w.theirs ?? []) {
    const b = all[x.in];
    const out = all[x.out];
    if (!b || !out) return null;
    const ability = b.abilities.filter(a => a.p > 0 && changesTurn(a.name)).sort((p, q) => q.p - p.p)[0]?.name
      ?? b.abilities.filter(a => a.p > 0).sort((p, q) => q.p - p.p)[0]?.name ?? '';
    theirs.push({in: x.in, out: x.out, ability, speed: speedProfile(fmt!, gen, battle, out, battle.live).mode});
  }
  const live = whatIfSnapshot(ctx, w.switches, theirs);
  if (!live) return null;
  const order = switchOrder(ctx, w.switches, theirs);
  return {switches: w.switches.map(x => ({in: x.in, out: x.out})), theirs: theirs.map(x => ({in: x.in, out: x.out})), live, order};
}

/**
 * The doubled case of a move whose power doubles on what happens earlier this turn (DOUBLED_IF), if it can: its power
 * then, and why. Round only where its partner on the field has it too.
 */
function doubledCase(move: string, partnerRounds: boolean): {power: number; note: string} | null {
  const id = toID(move);
  const note = DOUBLED_IF[id];
  const base = getGen(fmt!.gen).moves.get(id)?.basePower;
  if (!note || !base || (id === 'round' && !partnerRounds)) return null;
  return {power: base * 2, note};
}

/**
 * Your moves into it from each of yours on the field (or `slots`: one to fill a place), with the cases the battle
 * doesn't show yet: doubled power on what happens earlier this turn (Round after its partner's, Assurance…), Dragon
 * Darts at a side with two out (a dart at each, or both at it). Not from those come in this turn (`idle`).
 */
function myHits(
  battle: Battle, b: MonBelief, live: Snapshot, opts: MoveOpts = {}, idle: readonly number[] = [], slots = mySlotsOf(battle, live),
): Hit[] {
  const gen = getGen(fmt!.gen);
  const mineActive = live.active.me.filter((s): s is number => s !== null);
  const doubles = fmt!.gameType === 'doubles';
  // Its partner on the field has Round too: its Round may be the second, at double power.
  const partnerRounds = (slot: number) => doubles && mineActive.some(s => s !== slot && !idle.includes(s) && battle.myTeam[s]?.moves.some(m => toID(m) === 'round'));
  const theirTwo = live.active.opp.filter(s => s !== null).length > 1;
  return slots.filter(slot => !idle.includes(slot)).map(slot => [slot, helped(live, 'me', slot, idle) ? {...opts, helpingHand: true} : opts] as const)
    .flatMap(([slot, opts]) => hits(battle.myTeam[slot].moves.flatMap(m => (
    toID(m) === 'dragondarts' && doubles && theirTwo ? [
      {slot, r: one(myMoveInto(fmt!, gen, battle, b, slot, m, live, {...opts, hits: 1}))},
      {slot, r: both(myMoveInto(fmt!, gen, battle, b, slot, m, live, opts))},
    ] : [
      {slot, r: myMoveInto(fmt!, gen, battle, b, slot, m, live, opts)},
      ...[doubledCase(m, partnerRounds(slot))].filter(d => !!d).map(d => ({slot, r: twice(myMoveInto(fmt!, gen, battle, b, slot, m, live, {...opts, power: d.power}), d.note)})),
    ]))));
}

/** Every attack it plausibly has, not just the top few: on turn one nothing is known yet. */
const theirMoves = (b: MonBelief) => b.moves.filter(m => m.p >= 0.03 && isDamagingMove(getGen(fmt!.gen), m.name)).slice(0, 10).map(m => m.name);

/** Its moves into each of `slots` of yours (`turn`: one coming in), with their doubled and Dragon Darts' cases. */
function theirHits(battle: Battle, b: MonBelief, all: (MonBelief | null)[], live: Snapshot, slots: number[], turn?: (slot: number) => TurnOf): Hit[] {
  const gen = getGen(fmt!.gen);
  const doubles = fmt!.gameType === 'doubles';
  const partnerRounds = doubles && live.active.opp.some(s => s !== null && s !== b.slot
    && (all[s]?.moves.some(m => toID(m.name) === 'round' && m.p >= 0.03) ?? false));
  const myTwo = live.active.me.filter(s => s !== null).length > 1;
  const hh = helped(live, 'opp', b.slot);
  return theirMoves(b).flatMap(m => slots.flatMap(slot => {
    const opts: MoveOpts = {turn: turn?.(slot), ...(hh ? {helpingHand: true} : {})};
    return hits(toID(m) === 'dragondarts' && doubles && myTwo ? [
      {slot, r: one(oppMoveInto(fmt!, gen, battle, b, slot, m, live, {...opts, hits: 1}))},
      {slot, r: both(oppMoveInto(fmt!, gen, battle, b, slot, m, live, opts))},
    ] : [
      {slot, r: oppMoveInto(fmt!, gen, battle, b, slot, m, live, opts)},
      ...[doubledCase(m, partnerRounds)].filter(d => !!d).map(d => ({slot, r: twice(oppMoveInto(fmt!, gen, battle, b, slot, m, live, {...opts, power: d.power}), d.note)})),
    ]);
  }));
}

/**
 * `idle`: yours that came in this turn (the what-if's): no move or Mega from them, though they're there to hit;
 * `theirIdle`: theirs, the same.
 */
function matchupsFor(battle: Battle, b: MonBelief, all: (MonBelief | null)[], idle: readonly number[] = [], theirIdle: readonly number[] = []): Matchups {
  const gen = getGen(fmt!.gen);
  const still = theirIdle.includes(b.slot);
  const others = all.map(x => (x && theirIdle.includes(x.slot) ? null : x));
  const pf = predictionSnapshot(gen, battle, battle.live, b, !still, idle, {fmt: fmt!, others});
  const {snap: live, mega, myMegas, myCan} = pf;
  // As the matchups take it: the Mega counted, where it could be more than one.
  const view = pf.belief ?? b;
  const asTaken = pf.belief ? {moves: pf.belief.moves} : {};
  const profile = speedProfile(fmt!, gen, battle, view, live);
  const speed = speedMatchups(fmt!, gen, battle, view, live, profile);
  // On the bench: its Speed and Mega for once it's in; the hits on it as it comes in are its switch-in.
  if (!live.active.opp.includes(b.slot)) return {speed, profile, mine: [], theirs: [], mega, ...asTaken, myMegas, myCan, field: live.field};
  return {
    speed, profile, mine: myHits(battle, view, live, {}, idle), theirs: still ? [] : theirHits(battle, view, all, live, mySlotsOf(battle, live)),
    mega, ...asTaken, myMegas, myCan, field: live.field,
  };
}

/** One of theirs on the bench coming in this turn: your moves into it then (it can't Mega Evolve on its way in). */
function theirSwitchIn(battle: Battle, b: MonBelief, all: (MonBelief | null)[], idle: readonly number[] = []): SwitchIn {
  const gen = getGen(fmt!.gen);
  // Its partner then: the one it doesn't come in for (as switchInTurn places it).
  const opp = battle.live.active.opp;
  const position = Math.max(0, opp.findIndex(s => s === null || (battle.live.mons[`opp${s}`]?.hp ?? 1) <= 0));
  const others = all.map(x => (x && x.slot === opp[position] ? null : x));
  const {snap: live, megaField} = predictionSnapshot(gen, battle, battle.live, b, false, idle, {fmt: fmt!, others});
  const turn = switchInTurn(stateCtx(fmt!, gen, battle, all), live, 'opp', b.slot, b.slot, megaField);
  const entry = b.abilities.filter(a => a.p > 0 && changesTurn(a.name)).sort((x, y) => y.p - x.p)[0];
  return {hits: myHits(battle, b, live, {turn}, idle), entry: entry && {ability: entry.name, p: entry.p}};
}

/** One of yours on the bench coming in this turn: each of theirs on the field's moves into it then. */
function mySwitchIn(battle: Battle, slot: number, all: (MonBelief | null)[]): SwitchIn {
  const gen = getGen(fmt!.gen);
  const ctx = stateCtx(fmt!, gen, battle, all);
  const out: Hit[] = [];
  for (const s of battle.live.active.opp) {
    const b = s === null ? null : all[s];
    if (!b || (battle.live.mons[`opp${b.slot}`]?.hp ?? 1) <= 0) continue;
    const {snap: live, megaField, belief} = predictionSnapshot(gen, battle, battle.live, b, true, [], {fmt: fmt!, others: all});
    // How each of its hypotheses takes what comes in (Defiant, Clear Amulet…): the turn is its own.
    const turn = switchInTurn(ctx, live, 'me', slot, b.slot, megaField);
    out.push(...theirHits(battle, belief ?? b, all, live, [slot], () => turn).map(h => ({slot: b.slot, r: h.r})));
  }
  const ability = myAbilityNow(gen, fmt!, battle, slot);
  return {hits: out, entry: ability && changesTurn(ability) ? {ability, p: 1} : undefined};
}

/**
 * One of yours on the bench coming in for one that fainted (at the turn's end), on the next turn, when it moves: each of
 * theirs on the field's moves into it, and its moves into each of them (`slot`: theirs). It may Mega Evolve as that turn
 * starts: counted as predictions count yours on the bench (as if it came in and did, unless the Mega switch says). Both
 * of yours fainted with just one other in the back: that one comes in beside it (spread moves hit two, its Intimidate).
 */
function myReplacement(battle: Battle, slot: number, all: (MonBelief | null)[]): {into: SwitchIn; from: SwitchIn} {
  const gen = getGen(fmt!.gen);
  const ctx = stateCtx(fmt!, gen, battle, all);
  const places = battle.live.active.me.filter(s => s === null || (battle.live.mons[`me${s}`]?.hp ?? 1) <= 0).length;
  const others = myBenchOf(battle, fmt!.bring).filter(s => s !== slot);
  const also = places > 1 && others.length === 1 ? others[0] : undefined;
  const into: Hit[] = [];
  const from: Hit[] = [];
  for (const s of battle.live.active.opp) {
    const b = s === null ? null : all[s];
    if (!b || (battle.live.mons[`opp${b.slot}`]?.hp ?? 1) <= 0) continue;
    const {snap: live, megaField, belief, myMegas} = predictionSnapshot(gen, battle, battle.live, b, true, [], {fmt: fmt!, others: all});
    const turn = replacementTurn(ctx, live, slot, b.slot, megaField, myMegas.includes(slot), also);
    into.push(...theirHits(battle, belief ?? b, all, live, [slot], () => turn).map(h => ({slot: b.slot, r: h.r})));
    from.push(...myHits(battle, belief ?? b, live, {turn}, [], [slot]).map(h => ({slot: b.slot, r: h.r})));
  }
  const ability = myAbilityNow(gen, fmt!, battle, slot);
  const entry = ability && changesTurn(ability) ? {ability, p: 1} : undefined;
  return {into: {hits: into, entry}, from: {hits: from, entry}};
}

/** Team preview: none of theirs or yours has come in yet. */
const atTeamPreview = (battle: Battle) => !battle.events.some(e => e.kind === 'switch')
  && !battle.live.active.opp.some(s => s !== null) && !battle.live.active.me.some(s => s !== null);

/**
 * Trick Room's counter at team preview (doubles): one setter and partner a task, after the switch-ins; sent at once
 * (those done before, for an older request for the same battle, and those under way), then as each setter's done.
 */
function trickRoomWork(battle: Battle, beliefs: (MonBelief | null)[], reqId: number): (() => void)[] {
  const f = fmt!;
  if (f.gameType !== 'doubles' || battle.myTeam.length < 2 || !atTeamPreview(battle)) {
    // Past team preview, the calcs aren't needed again (what's worked out stays, should it be undone back to it).
    trickRoomDone?.memos.clear();
    return [];
  }
  const key = JSON.stringify([f.id, battle.oppPreview, battle.oppSheet ?? null, battle.myTeam, battle.megaPlan ?? null, pastKey(battle), publishedKey(battle)]);
  if (trickRoomDone?.key !== key) trickRoomDone = {key, plans: new Map(), memos: new Map()};
  const done = trickRoomDone;
  const gen = getGen(f.gen);
  const setters = settersOf(beliefs);
  const partnersOf = (s: number) => beliefs.flatMap((b, p) => (b && p !== s ? [p] : []));
  const at = (s: number, p: number) => `${s}|${p}`;
  let busy = 0;
  const post = () => {
    const out: TrickRoomCounters = {
      type: 'trickRoom', reqId, six: [...battle.oppPreview], team: battle.myTeam.map(m => m.species), setters: {}, pending: [], ms: busy,
    };
    for (const s of setters) {
      const ps = partnersOf(s);
      if (ps.every(p => done.plans.has(at(s, p)))) out.setters[s] = Object.fromEntries(ps.map(p => [p, done.plans.get(at(s, p))!]));
      else out.pending.push(s);
    }
    (self as unknown as Worker).postMessage(out);
  };
  const jobs: (() => void)[] = [];
  for (const s of setters) {
    const ps = partnersOf(s).filter(p => !done.plans.has(at(s, p)));
    ps.forEach((p, i) => jobs.push(() => {
      const t = performance.now();
      // The setter's calcs, kept across its partners (and dropped after its last: some 30,000 of them).
      let memo = done.memos.get(s);
      if (!memo) done.memos.set(s, (memo = comboMemo()));
      try {
        done.plans.set(at(s, p), counterSetter(f, gen, battle, beliefs, s, p, memo));
      } catch (err) {
        console.error('Trick Room counter failed:', err);
        done.plans.set(at(s, p), {});
      }
      busy += performance.now() - t;
      if (i === ps.length - 1) {
        done.memos.delete(s);
        post();
      }
    }));
  }
  // What's done already, and which are under way.
  post();
  return jobs;
}

/**
 * The matchup matrix at team preview: one of theirs against one of yours a task, after the switch-ins; sent at once
 * (those done before, for an older request for the same battle) and then as each of theirs is done against all of yours.
 */
function matrixWork(battle: Battle, beliefs: (MonBelief | null)[], reqId: number): (() => void)[] {
  const f = fmt!;
  if (!battle.myTeam.length || !atTeamPreview(battle)) {
    // Past team preview its pooled sets aren't needed again (what's worked out stays, should it be undone back to it).
    if (matrixDone) matrixDone.memo = matrixMemo();
    return [];
  }
  const key = JSON.stringify([f.id, battle.oppPreview, battle.oppSheet ?? null, battle.myTeam, battle.megaPlan ?? null, pastKey(battle), publishedKey(battle)]);
  if (matrixDone?.key !== key) matrixDone = {key, cells: new Map(), memo: matrixMemo()};
  const done = matrixDone;
  const gen = getGen(f.gen);
  const theirs = beliefs.flatMap((b, slot) => (b ? [slot] : []));
  const mine = battle.myTeam.map((_, slot) => slot);
  const at = (j: number, i: number) => `${j}|${i}`;
  let busy = 0;
  const post = () => {
    const out: MatchupMatrix = {
      type: 'matrix', reqId, six: [...battle.oppPreview], team: battle.myTeam.map(m => m.species), cells: {}, pending: 0, ms: busy,
    };
    for (const j of theirs) {
      for (const i of mine) {
        const c = done.cells.get(at(j, i));
        if (c === undefined) out.pending++;
        else if (c) (out.cells[j] ??= {})[i] = c;
      }
    }
    (self as unknown as Worker).postMessage(out);
  };
  const jobs: (() => void)[] = [];
  for (const j of theirs) {
    const todo = mine.filter(i => !done.cells.has(at(j, i)));
    todo.forEach((i, n) => jobs.push(() => {
      const t = performance.now();
      try {
        done.cells.set(at(j, i), matchupCell(f, gen, battle, beliefs, i, j, done.memo));
      } catch (err) {
        console.error('matchup failed:', err);
        done.cells.set(at(j, i), null);
      }
      busy += performance.now() - t;
      if (n === todo.length - 1) post();
    }));
  }
  // What's done already, and how many are under way.
  post();
  return jobs;
}

self.onmessage = (e: MessageEvent<WorkerRequest>) => {
  const msg = e.data;
  if (msg.type === 'format') {
    fmt = msg.fmt;
    return;
  }
  if (msg.type === 'past') {
    pastBattles = msg.battles;
    return;
  }
  if (msg.type === 'published') {
    published = {six: msg.six, teams: msg.teams};
    publishedSent++;
    return;
  }
  if (!fmt) return;
  latest = msg.reqId;
  // The board's switch, where it was tapped (null: not counted, even one logged); else one logged this turn.
  // (5 Dec review: all 13 hits after a logged Helping Hand were shown without it, 7 above the range: a Terrakion's
  // Head Smash into a Dragonite read "KO 0%" for "KO 64%".)
  helping = helpingHandThisTurn(msg.battle);
  for (const side of ['me', 'opp'] as const) if (msg.helping?.[side] !== undefined) helping[side] = msg.helping[side];
  const t0 = performance.now();
  let res: ReturnType<typeof computeBeliefs>;
  // The what-if's turn, where there is one: the beliefs are the battle's, the matchups that turn's.
  let turn: (WhatIf & {live: Snapshot; order: AnySwitch[]}) | null = null;
  try {
    res = computeBeliefs(fmt, msg.battle, pastFor(msg.battle), publishedOf(msg.battle));
    turn = msg.whatIf ? whatIfTurn(msg.battle, msg.whatIf, res.mons) : null;
    const asked = turn ? {...msg.battle, live: turn.live} : msg.battle;
    const idle = turn ? turn.switches.map(x => x.in) : [];
    const theirIdle = turn?.theirs?.map(x => x.in) ?? [];
    const matchups: Record<number, Matchups> = {};
    const plain: Record<number, Matchups> = {};
    // Theirs the what-if brings in are on the field then: worked out like the rest (the battle's own as they are).
    for (const slot of new Set([...msg.focus, ...theirIdle])) {
      const b = res.mons[slot];
      if (!b) continue;
      matchups[slot] = matchupsFor(asked, b, res.mons, idle, theirIdle);
      if (turn) plain[slot] = matchupsFor(msg.battle, b, res.mons);
    }
    const mons = res.mons.map(m => {
      if (!m) return null;
      const {space, post: _p, prior: _q, then: _t, pub: _u, ...rest} = m;
      return {...rest, formeNames: space.formes.map(f => f.species)};
    });
    const out: InferResult = {
      type: 'result', reqId: msg.reqId, mons, notes: res.notes, matchups, ...(turn ? {whatIf: {...turn, plain}} : {}),
      ...(Object.keys(helping).length ? {helping} : {}), ms: performance.now() - t0,
    };
    (self as unknown as Worker).postMessage(out);
  } catch (err) {
    (self as unknown as Worker).postMessage({type: 'result', reqId: msg.reqId, mons: [], notes: [], matchups: {}, ms: 0, error: String(err)});
    return;
  }

  // Then the switch-ins, one Pokémon a task, so a newer battle is taken up between them (in the what-if's turn, the one
  // that went out can't come back in it).
  const {reqId} = msg;
  const battle = turn ? {...msg.battle, live: turn.live} : msg.battle;
  const idle = turn ? turn.switches.map(x => x.in) : [];
  const gone = turn ? turn.switches.map(x => x.out) : [];
  // Theirs the what-if moves: neither comes in again this turn.
  const theirsMoved = turn?.theirs?.flatMap(x => [x.in, x.out]) ?? [];
  const beliefs = res.mons;
  const out: SwitchIns = {type: 'switchIns', reqId, intoTheirs: {}, intoMine: {}, ms: 0};
  const jobs: (() => void)[] = [];
  for (const slot of new Set(msg.bench ?? [])) {
    const b = beliefs[slot];
    if (b && !battle.live.active.opp.includes(slot) && !theirsMoved.includes(slot)) jobs.push(() => (out.intoTheirs[slot] = theirSwitchIn(battle, b, beliefs, idle)));
  }
  // With a place of yours to fill, those that may fill it, on the next turn (their hits too).
  const filling = myPlaceToFill(battle);
  for (const slot of myBenchOf(battle, fmt.bring)) {
    if (gone.includes(slot)) continue;
    jobs.push(filling ? () => {
      const r = myReplacement(battle, slot, beliefs);
      out.intoMine[slot] = r.into;
      (out.fromMine ??= {})[slot] = r.from;
    } : () => (out.intoMine[slot] = mySwitchIn(battle, slot, beliefs)));
  }
  // With a what-if, the battle's own too (what each square read before it): sent again once they're done, so the
  // what-if's own aren't held up for them.
  const later: (() => void)[] = [];
  const plain: NonNullable<SwitchIns['plain']> = {intoTheirs: {}, intoMine: {}};
  if (turn) {
    const asIs = msg.battle;
    for (const slot of new Set(msg.bench ?? [])) {
      const b = beliefs[slot];
      if (b && !asIs.live.active.opp.includes(slot)) later.push(() => (plain.intoTheirs[slot] = theirSwitchIn(asIs, b, beliefs)));
    }
    const asIsFilling = myPlaceToFill(asIs);
    for (const slot of myBenchOf(asIs, fmt.bring)) {
      later.push(() => (plain.intoMine[slot] = asIsFilling ? myReplacement(asIs, slot, beliefs).into : mySwitchIn(asIs, slot, beliefs)));
    }
  }
  // Then, at team preview, the matchup matrix and Trick Room's counter (their own messages, as each part's done).
  const matrix = matrixWork(msg.battle, beliefs, reqId);
  const trickRoom = trickRoomWork(msg.battle, beliefs, reqId);
  let turns = 0;
  let busy = 0;
  // None to work out: no switch-ins sent (nor the battle's own beside a what-if's).
  const none = !jobs.length && !later.length;
  let sent = none;
  let plainSent = none || !turn;
  const post = (m: SwitchIns) => (self as unknown as Worker).postMessage(m);
  const step = () => {
    if (latest !== reqId) return;
    if (!jobs.length && !sent) {
      sent = true;
      post({...out, ms: busy});
    }
    const job = jobs.shift() ?? later.shift();
    if (job) {
      const t = performance.now();
      try {
        job();
      } catch (err) {
        console.error('switch-in failed:', err);
      }
      busy += performance.now() - t;
      setTimeout(step, 0);
      return;
    }
    if (!plainSent) {
      plainSent = true;
      post({...out, plain, ms: busy});
    }
    // The two take turns, so neither waits for all of the other.
    const more = (turns++ % 2 ? trickRoom.shift() ?? matrix.shift() : matrix.shift() ?? trickRoom.shift());
    if (more) {
      more();
      setTimeout(step, 0);
    }
  };
  if (!none || matrix.length || trickRoom.length) setTimeout(step, 0);
};
