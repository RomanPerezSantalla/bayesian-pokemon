/// <reference lib="webworker" />
/**
 * Inference runs off the main thread so tapping never waits on it. The page sends
 * the format once and the battle on every change; the worker replies with belief
 * summaries and matchups (the big hypothesis arrays never leave the worker). Then,
 * a moment later, what a switch-in changes this turn (the board's bench columns),
 * one Pokémon at a time: given up as soon as a newer battle comes in.
 */
import type {FormatData} from '../data/format';
import {getGen, isDamagingMove, toID} from '../data/dex';
import {myBenchOf} from './battle';
import {stateCtx} from './ctx';
import {mySpec} from './likelihood';
import {computeBeliefs, type MonBelief} from './posterior';
import {DOUBLED_IF} from './power';
import {
  myMoveInto, oppMoveInto, predictionSnapshot, speedMatchups, speedProfile, switchInTurn, type DamageMatchup, type MegaCount,
  type MoveOpts, type SpeedMatchup, type SpeedProfile, type TurnOf,
} from './predict';
import {TERRAIN_ABILITY, WEATHER_ABILITY} from './state';
import type {Battle, Snapshot} from './types';

export type MonSummary = Omit<MonBelief, 'space' | 'post' | 'prior'> & {formeNames: string[]};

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
  /** Your Pokémon counted as Mega Evolving this turn. */
  myMegas: number[];
  /** Yours on the field that could Mega Evolve this turn, counted or not. */
  myCan: number[];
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
  /** Yours on the bench, each as it comes in: their moves into it from each of theirs on the field (`slot`: theirs). */
  intoMine: Record<number, SwitchIn>;
  ms: number;
}

export type WorkerRequest =
  | {type: 'format'; fmt: FormatData}
  /** `focus`: theirs to give matchups for; `bench`: theirs to give switch-ins for (yours on the bench always). */
  | {type: 'infer'; reqId: number; battle: Battle; focus: number[]; bench?: number[]};

export interface InferResult {
  type: 'result';
  reqId: number;
  mons: (MonSummary | null)[];
  notes: ReturnType<typeof computeBeliefs>['notes'];
  matchups: Record<number, Matchups>;
  ms: number;
  error?: string;
}

let fmt: FormatData | null = null;
/** The newest battle asked about: switch-ins for an older one stop. */
let latest = 0;

/** Dragon Darts with two to go at: one dart at each, or both at one when the other's out of reach. */
const ONE_DART = 'One dart at each while both are there';
const BOTH_DARTS = 'Both darts at it: its partner is protected, immune or gone';

/** An entry ability that changes this turn's hits, as the live state applies one: Intimidate, weather, terrain. */
const changesTurn = (ability: string) => ability === 'Intimidate' || ability in WEATHER_ABILITY || ability in TERRAIN_ABILITY;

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
 * Your moves into it from each of yours on the field, with the cases the battle doesn't show yet: doubled power on
 * what happens earlier this turn (Round after its partner's, Assurance…), Dragon Darts at a side with two out (a dart
 * at each, or both at it).
 */
function myHits(battle: Battle, b: MonBelief, live: Snapshot, opts: MoveOpts = {}): Hit[] {
  const gen = getGen(fmt!.gen);
  const mineActive = live.active.me.filter((s): s is number => s !== null);
  const doubles = fmt!.gameType === 'doubles';
  // Its partner on the field has Round too: its Round may be the second, at double power.
  const partnerRounds = (slot: number) => doubles && mineActive.some(s => s !== slot && battle.myTeam[s]?.moves.some(m => toID(m) === 'round'));
  const theirTwo = live.active.opp.filter(s => s !== null).length > 1;
  return mySlotsOf(battle, live).flatMap(slot => hits(battle.myTeam[slot].moves.flatMap(m => (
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
  return theirMoves(b).flatMap(m => slots.flatMap(slot => {
    const opts: MoveOpts = {turn: turn?.(slot)};
    return hits(toID(m) === 'dragondarts' && doubles && myTwo ? [
      {slot, r: one(oppMoveInto(fmt!, gen, battle, b, slot, m, live, {...opts, hits: 1}))},
      {slot, r: both(oppMoveInto(fmt!, gen, battle, b, slot, m, live, opts))},
    ] : [
      {slot, r: oppMoveInto(fmt!, gen, battle, b, slot, m, live, opts)},
      ...[doubledCase(m, partnerRounds)].filter(d => !!d).map(d => ({slot, r: twice(oppMoveInto(fmt!, gen, battle, b, slot, m, live, {...opts, power: d.power}), d.note)})),
    ]);
  }));
}

function matchupsFor(battle: Battle, b: MonBelief, all: (MonBelief | null)[]): Matchups {
  const gen = getGen(fmt!.gen);
  const {snap: live, mega, myMegas, myCan} = predictionSnapshot(gen, battle, battle.live, b);
  const profile = speedProfile(fmt!, gen, battle, b, live);
  const speed = speedMatchups(fmt!, gen, battle, b, live, profile);
  // On the bench: its Speed and Mega for once it's in; the hits on it as it comes in are its switch-in.
  if (!live.active.opp.includes(b.slot)) return {speed, profile, mine: [], theirs: [], mega, myMegas, myCan};
  return {speed, profile, mine: myHits(battle, b, live), theirs: theirHits(battle, b, all, live, mySlotsOf(battle, live)), mega, myMegas, myCan};
}

/** One of theirs on the bench coming in this turn: your moves into it then (it can't Mega Evolve on its way in). */
function theirSwitchIn(battle: Battle, b: MonBelief, all: (MonBelief | null)[]): SwitchIn {
  const gen = getGen(fmt!.gen);
  const {snap: live} = predictionSnapshot(gen, battle, battle.live, b, false);
  const turn = switchInTurn(stateCtx(fmt!, gen, battle, all), live, 'opp', b.slot, b.slot);
  const entry = b.abilities.filter(a => a.p > 0 && changesTurn(a.name)).sort((x, y) => y.p - x.p)[0];
  return {hits: myHits(battle, b, live, {turn}), entry: entry && {ability: entry.name, p: entry.p}};
}

/** One of yours on the bench coming in this turn: each of theirs on the field's moves into it then. */
function mySwitchIn(battle: Battle, slot: number, all: (MonBelief | null)[]): SwitchIn {
  const gen = getGen(fmt!.gen);
  const ctx = stateCtx(fmt!, gen, battle, all);
  const out: Hit[] = [];
  for (const s of battle.live.active.opp) {
    const b = s === null ? null : all[s];
    if (!b || (battle.live.mons[`opp${b.slot}`]?.hp ?? 1) <= 0) continue;
    const {snap: live} = predictionSnapshot(gen, battle, battle.live, b);
    // How each of its hypotheses takes what comes in (Defiant, Clear Amulet…): the turn is its own.
    const turn = switchInTurn(ctx, live, 'me', slot, b.slot);
    out.push(...theirHits(battle, b, all, live, [slot], () => turn).map(h => ({slot: b.slot, r: h.r})));
  }
  const ability = mySpec(gen, fmt!, battle.myTeam[slot]).ability;
  return {hits: out, entry: ability && changesTurn(ability) ? {ability, p: 1} : undefined};
}

self.onmessage = (e: MessageEvent<WorkerRequest>) => {
  const msg = e.data;
  if (msg.type === 'format') {
    fmt = msg.fmt;
    return;
  }
  if (!fmt) return;
  latest = msg.reqId;
  const t0 = performance.now();
  let res: ReturnType<typeof computeBeliefs>;
  try {
    res = computeBeliefs(fmt, msg.battle);
    const matchups: Record<number, Matchups> = {};
    for (const slot of new Set(msg.focus)) {
      const b = res.mons[slot];
      if (b) matchups[slot] = matchupsFor(msg.battle, b, res.mons);
    }
    const mons = res.mons.map(m => {
      if (!m) return null;
      const {space, post: _p, prior: _q, ...rest} = m;
      return {...rest, formeNames: space.formes.map(f => f.species)};
    });
    const out: InferResult = {type: 'result', reqId: msg.reqId, mons, notes: res.notes, matchups, ms: performance.now() - t0};
    (self as unknown as Worker).postMessage(out);
  } catch (err) {
    (self as unknown as Worker).postMessage({type: 'result', reqId: msg.reqId, mons: [], notes: [], matchups: {}, ms: 0, error: String(err)});
    return;
  }

  // Then the switch-ins, one Pokémon a task, so a newer battle is taken up between them.
  const {battle, reqId} = msg;
  const beliefs = res.mons;
  const out: SwitchIns = {type: 'switchIns', reqId, intoTheirs: {}, intoMine: {}, ms: 0};
  const jobs: (() => void)[] = [];
  for (const slot of new Set(msg.bench ?? [])) {
    const b = beliefs[slot];
    if (b && !battle.live.active.opp.includes(slot)) jobs.push(() => (out.intoTheirs[slot] = theirSwitchIn(battle, b, beliefs)));
  }
  for (const slot of myBenchOf(battle, fmt.bring)) jobs.push(() => (out.intoMine[slot] = mySwitchIn(battle, slot, beliefs)));
  let busy = 0;
  const step = () => {
    if (latest !== reqId) return;
    const job = jobs.shift();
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
    out.ms = busy;
    (self as unknown as Worker).postMessage(out);
  };
  if (jobs.length) setTimeout(step, 0);
};
