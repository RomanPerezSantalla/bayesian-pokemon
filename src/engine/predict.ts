/** Posterior-predictive matchups: "how likely am I to outspeed / KO this thing?" */
import {isDamagingMove, toID, type Gen} from '../data/dex';
import type {FormatData} from '../data/format';
import {finalSpeed, heldItem, makeField, makeMove, makePokemon, runCalc, type MonSpec} from './calc';
import {assuming} from './ctx';
import {
  defaultCondition, hpCandidates, hypView, itemClasses, megaFormeOf, mySpec, oppOrderKey, relevantStats, takenTimes, usesAllStats,
  type Ctx, type HypView,
} from './likelihood';
import {DAMAGE_NOT_FROM_STATS} from './moves';
import {powerFromHistory} from './power';
import {NO_ITEM, type FormeSpace} from './prior';
import {applySwitch, WEATHER_ABILITY, type StateCtx} from './state';
import type {MonBelief} from './posterior';
import {sameMon, type Battle, type MonCondition, type MonRef, type SideID, type Snapshot} from './types';
import type {BoostID} from '../data/dex';

/** An opponent that can still Mega Evolve, and whether predictions count it as doing so this turn. */
export interface MegaCount {
  /** Its likeliest Mega. */
  forme: string;
  /** How likely it holds a Mega Stone at all. */
  p: number;
  counted: boolean;
  /** The turn it moved without Mega Evolving, though its side still could. */
  passed?: number;
  /** Counted the way you said, not the way it would be. */
  chosen?: boolean;
}

export interface PredictionField {
  snap: Snapshot;
  /** This opponent, if it can still Mega Evolve. */
  mega?: MegaCount;
  /** Yours counted as Mega Evolving. */
  myMegas: number[];
  /** Yours on the field that could Mega Evolve this turn, counted or not. */
  myCan: number[];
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
 * taken as it is (one coming in can't Mega Evolve on its way in).
 */
export function predictionSnapshot(gen: Gen, battle: Battle, snap: Snapshot, belief: MonBelief, count = true): PredictionField {
  const out = structuredClone(snap);
  const plan = battle.megaPlan ?? {};
  const usedBy = (side: 'me' | 'opp') => Object.entries(snap.mons).some(([k, c]) => k.startsWith(side) && c.mega);
  const setWeather = (ability: string | undefined) => {
    const w = ability ? WEATHER_ABILITY[ability] : undefined;
    if (w) out.field = {...out.field, weather: w};
  };

  let mega: MegaCount | undefined;
  const cond = out.mons[`opp${belief.slot}`];
  const megas = belief.formes.filter(f => f.p > 0 && belief.megaAbilityOf[f.name]).sort((a, b) => b.p - a.p);
  if (count && cond && !cond.mega && !usedBy('opp') && megas.length) {
    const passed = passedUpMega(battle, {side: 'opp', slot: belief.slot});
    const chosen = plan.opp?.[belief.slot];
    const counted = chosen ?? passed === undefined;
    mega = {forme: megas[0].name, p: megas.reduce((t, f) => t + f.p, 0), counted, passed, chosen: chosen !== undefined || undefined};
    if (counted) {
      cond.mega = true;
      if (megas[0].p > 0.5) setWeather(belief.megaAbilityOf[megas[0].name]);
    }
  }

  const myMegas: number[] = [];
  const myCan: number[] = [];
  if (!usedBy('me')) {
    const can = (slot: number) => {
      const c = out.mons[`me${slot}`];
      return !!c && !c.mega && c.hp > 0 && !!megaFormeOf(gen, battle.myTeam[slot]);
    };
    const fresh = (slot: number) => passedUpMega(battle, {side: 'me', slot}) === undefined;
    myCan.push(...out.active.me.filter((s): s is number => s !== null && can(s)));
    const pick = plan.me !== undefined ? plan.me : myCan.find(fresh) ?? null;
    battle.myTeam.forEach((set, slot) => {
      // On the bench, each as if it came in and did (for its Speed against this one), unless you said.
      const counted = myCan.includes(slot) || plan.me !== undefined ? slot === pick : fresh(slot);
      if (!can(slot) || !counted) return;
      out.mons[`me${slot}`].mega = true;
      myMegas.push(slot);
      // Only one on the field changes the weather now.
      const forme = megaFormeOf(gen, set)!;
      if (out.active.me.includes(slot)) setWeather(Object.values(gen.species.get(toID(forme))?.abilities ?? {})[0] as string | undefined);
    });
  }
  return {snap: out, mega, myMegas, myCan};
}

/** Hypotheses below this posterior mass are skipped in predictions. */
const PRUNE = 1e-5;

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
  /** Shown for the move's name, where it's the move in some case (Round ×2), and why. */
  label?: string;
  note?: string;
  /** One coming in: the defender's HP when it's hit (% of its max: after entry hazards), likeliest case. */
  hp?: number;
  /** One coming in: the stages its arrival put on the attacker's attacking stat (Intimidate: -1), likeliest case. */
  shift?: number;
}

/** The likeliest (type, multiplier) of a move over the hypotheses, weighted by posterior. */
function modal(kinds: Map<string, number>): {type: string; eff: number} {
  let best = '';
  let w = -1;
  for (const [k, v] of kinds) if (v > w) [best, w] = [k, v];
  const [type, eff] = best.split('|');
  return {type: type ?? '', eff: eff === undefined ? 1 : Number(eff)};
}

function summarize(move: string, points: [pct: number, w: number][], ko: number, total: number, kinds: Map<string, number>): DamageMatchup {
  points.sort((a, b) => a[0] - b[0]);
  const q = (x: number) => {
    let c = 0;
    for (const [v, w] of points) {
      c += w;
      if (c >= x * total) return v;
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
}

/**
 * This turn with `slot` of `side` coming in for one on the field (an empty place first), for each ability and item
 * the opponent in `assumed` may have: entry hazards on its way in, then its entry ability (weather, terrain,
 * Intimidate and how each takes it), as the live state does a switch. It can't Mega Evolve on its way in. Cases that
 * come out the same are one turn, so the calcs aren't run twice.
 */
export function switchInTurn(ctx: StateCtx, snap: Snapshot, side: SideID, slot: number, assumed: number): TurnOf {
  const positions = snap.active[side];
  const position = Math.max(0, positions.findIndex(s => s === null || (snap.mons[`${side}${s}`]?.hp ?? 1) <= 0));
  const base = structuredClone(snap);
  const key = `${side}${slot}`;
  base.mons[key] = {...(base.mons[key] ?? defaultCondition(100)), mega: ctx.battle.live.mons[key]?.mega ?? false};
  const memo = new Map<string, Snapshot>();
  const alike = new Map<string, Snapshot>();
  return (ability, item) => {
    const k = `${ability}|${item}`;
    let s = memo.get(k);
    if (!s) {
      const made = applySwitch(assuming(ctx, assumed, ability, item), base, side, position, slot);
      const print = JSON.stringify(made);
      s = alike.get(print) ?? made;
      alike.set(print, s);
      memo.set(k, s);
    }
    return s;
  };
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
  const rel = relevantStats(gen, move, role, '');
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
function reprSpec(fmt: FormatData, forme: FormeSpace, cond: MonCondition, item: string): MonSpec {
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

type Calc = {rolls: [number, number][]; ko: number; kind: string};

/** Each calc's posterior mass into one summary (rolls, KO chance, type and multiplier). */
function tally(move: string, mass: Map<Calc, number>, total: number): DamageMatchup {
  const kinds = new Map<string, number>();
  const points: [number, number][] = [];
  let ko = 0;
  for (const [m, w] of mass) {
    kinds.set(m.kind, (kinds.get(m.kind) ?? 0) + w);
    for (const [pct, p] of m.rolls) points.push([pct, p * w]);
    ko += m.ko * w;
  }
  return summarize(move, points, ko, total, kinds);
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
  // The attacker and field on each turn the hypotheses make (the battle's own, unless one is coming in), built once.
  type Turn = {id: number; w: number; me: MonCondition; opp: MonCondition; attacker: ReturnType<typeof makePokemon>; field: ReturnType<typeof makeField>};
  const turns = new Map<Snapshot, Turn>();
  const turnOf = (s: Snapshot): Turn => {
    let t = turns.get(s);
    if (!t) {
      const me = s.mons[`me${mySlot}`] ?? defaultCondition(1);
      t = {
        id: turns.size, w: 0, me, opp: s.mons[`opp${belief.slot}`] ?? defaultCondition(100),
        // Attacking, an Aegislash is in its Blade forme (Stance Change).
        attacker: makePokemon(gen, mySpec(gen, fmt, set, me), {...me, blade: true}),
        field: makeField(fmt.gameType, s.field, 'me', {charge: me.charged}),
      };
      turns.set(s, t);
    }
    return t;
  };
  const now = turnOf(snap);
  const bp = opts.power ?? powerFromHistory(gen, battle, {side: 'me', slot: mySlot}, move, undefined, {side: 'opp', slot: belief.slot});
  const mv = makeMove(gen, move, {targets: fmt.gameType === 'doubles' ? 2 : 1, bp, hits: opts.hits});
  // Items that change nothing here count as one (as in the likelihoods); Focus Sash only shows in whether it's a KO.
  const classes = itemClasses(belief.space, (fi, item) => runCalc(gen, now.attacker,
    makePokemon(gen, reprSpec(fmt, belief.space.formes[fi], oppCond, item), oppCond), mv, now.field), item => item === 'Focus Sash');
  const pool = pooled(fmt, gen, belief, oppCond, move, 'defender');
  const memo = new Map<string, Calc>();
  const mass = new Map<Calc, number>();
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
      const res = runCalc(gen, t.attacker, d, mv, t.field, takenTimes(c));
      const sash = v.has && v.item === 'Focus Sash';
      let k = 0;
      const rolls: [number, number][] = [];
      for (const [roll, p] of res.dist) {
        rolls.push([(100 * roll) / res.maxHP, p]);
        const kos = candidates.filter(hp => roll >= hp && !(sash && hp === res.maxHP)).length;
        k += (p * kos) / candidates.length;
      }
      // Immune (by type or ability) reads as ×0 whatever the chart says.
      const eff = [...res.dist.keys()].every(d => d <= 0) ? 0 : res.effectiveness;
      m = {rolls, ko: k, kind: `${res.moveType}|${eff}`};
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

/** An opponent's (possible) move into my Pokémon. */
export function oppMoveInto(
  fmt: FormatData, gen: Gen, battle: Battle, belief: MonBelief, mySlot: number, move: string, snap: Snapshot, opts: MoveOpts = {},
): DamageMatchup | null {
  if (!isDamagingMove(gen, move) || DAMAGE_NOT_FROM_STATS.has(toID(move))) return null;
  const set = battle.myTeam[mySlot];
  const oppCond = snap.mons[`opp${belief.slot}`] ?? defaultCondition(100);
  // My Pokémon and the field on each turn the hypotheses make (the battle's own, unless one is coming in), built once.
  type Turn = {
    id: number; w: number; me: MonCondition; opp: MonCondition; defender: ReturnType<typeof makePokemon>; max: number; cur: number;
    sash: boolean; field: ReturnType<typeof makeField>;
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
        field: makeField(fmt.gameType, s.field, 'opp', {charge: opp.charged}),
      };
      turns.set(s, t);
    }
    return t;
  };
  const now = turnOf(snap);
  const bp = opts.power ?? powerFromHistory(gen, battle, {side: 'opp', slot: belief.slot}, move, undefined, {side: 'me', slot: mySlot});
  const mv = makeMove(gen, move, {targets: fmt.gameType === 'doubles' ? 2 : 1, bp, hits: opts.hits});
  const classes = itemClasses(belief.space, (fi, item) => runCalc(gen,
    makePokemon(gen, reprSpec(fmt, belief.space.formes[fi], oppCond, item), {...oppCond, blade: true}), now.defender, mv, now.field), () => false);
  const pool = pooled(fmt, gen, belief, oppCond, move, 'attacker');
  let sashSaves = false;
  const memo = new Map<string, Calc>();
  const mass = new Map<Calc, number>();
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
      const res = runCalc(gen, a, t.defender, mv, t.field, takenTimes(t.me));
      let k = 0;
      const rolls: [number, number][] = [];
      for (const [roll, p] of res.dist) {
        rolls.push([(100 * roll) / t.max, p]);
        if (roll >= t.cur && !t.sash) k += p;
        if (roll >= t.cur && t.sash) sashSaves = true;
      }
      // Immune (by type or ability) reads as ×0 whatever the chart says.
      const eff = [...res.dist.keys()].every(d => d <= 0) ? 0 : res.effectiveness;
      m = {rolls, ko: k, kind: `${res.moveType}|${eff}`};
      memo.set(key, m);
    }
    mass.set(m, (mass.get(m) ?? 0) + pool.w[i]);
  }
  const out = {...tally(move, mass, pool.total), sash: sashSaves || undefined};
  if (!opts.turn) return out;
  const best = likeliest(turns);
  const stat = attackStat(gen, move);
  const shift = stat ? (best.opp.boosts[stat] ?? 0) - (now.opp.boosts[stat] ?? 0) : 0;
  return {...out, hp: (100 * best.cur) / best.max, shift: shift || undefined};
}
