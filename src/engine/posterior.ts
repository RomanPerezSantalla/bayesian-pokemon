/**
 * Turns a battle log into beliefs about every opponent Pokémon.
 *
 * posterior(h) ∝ prior(h) · Π_events P(event | h), recomputed from scratch on
 * every change (so editing or deleting an old event just works), with the
 * expensive per-event likelihoods cached.
 */
import {STAT_IDS, getGen, move as dexMove, toID, type Gen, type StatID} from '../data/dex';
import type {FormatData} from '../data/format';
import {previewOf, type PublishedSet, type PublishedTeam} from '../data/published';
import {hashString} from './rng';
import {
  actionLikelihoods, defaultCondition, enduring, oppOrderKey, orderConsistency, turnOrderLikelihoods, usesInARow, type Ctx, type OppPair,
  type SlotLikelihood,
} from './likelihood';
import {indexOfMove, isChoiceItem, isPseudoMove, itemFactors, movesLogLik, predictMoves, type MoveModel} from './moveset';
import {powerFromHistory} from './power';
import {NO_ITEM, OTHER_ITEM, buildMonSpace, type MonSpace} from './prior';
import {silentItems} from './silence';
import {TERRAIN_ABILITY, WEATHER_ABILITY} from './state';
import {
  DROP_REACT_ITEMS, ENTRY_ANNOUNCE, INTIMIDATE_REACT, INTIMIDATE_REACT_ITEMS, SEEDS, announceLikelihood, entryItems,
} from './abilities';
import type {ActionEvent, Battle, BattleEvent, CheckEvent, MonRef, RevealEvent, Snapshot} from './types';


/** Each turn a Mega-capable Pokémon acted without Mega Evolving while it could (a habit, not a rule). */
const MEGA_SKIPPED = 0.35;

export interface DistEntry {
  name: string;
  p: number;
  prior: number;
  /** Logically certain: every alternative has been ruled out. */
  certain?: boolean;
}

export interface Interval {
  mode: number;
  /** 95% credible interval. */
  lo: number;
  hi: number;
  /** The same interval under the usage prior alone, to show how far it has shrunk. */
  priorLo: number;
  priorHi: number;
}

export interface StatBelief extends Interval {
  stat: StatID;
  /** [value, probability], ascending by value. */
  values: [number, number][];
  /** Stat points (or EVs) invested, same treatment. */
  sp: Interval;
}

export interface SpreadBelief {
  forme: string;
  nature: string;
  evs: number[];
  stats: number[];
  p: number;
  prior: number;
}

export interface MoveBelief {
  name: string;
  p: number;
  prior: number;
  revealed: boolean;
}

export interface EvidenceNote {
  eventId: string;
  slot: number;
  kind: SlotLikelihood['kind'] | 'reveal' | 'moves' | 'choice' | 'mega' | 'conflict' | 'past';
  note: string;
  /** Share of prior-to-event belief that could produce this observation at all. */
  consistent: number;
}

export interface Facts {
  items: string[];
  notItems: string[];
  abilities: string[];
  notAbilities: string[];
  moves: string[];
  notMoves: string[];
  formes: string[];
  tera?: string;
}

export interface MonBelief {
  slot: number;
  preview: string;
  space: MonSpace;
  post: Float64Array;
  prior: Float64Array;
  facts: Facts;
  formes: DistEntry[];
  items: DistEntry[];
  abilities: DistEntry[];
  tera?: DistEntry[];
  stats: StatBelief[];
  spreads: SpreadBelief[];
  moves: MoveBelief[];
  choiceBroken: boolean;
  /** Each Mega forme's own ability (fixed per forme). `abilities` is the one it enters with. */
  megaAbilityOf: Record<string, string>;
  /** Met before: the moves it showed then, and per hypothesis the share of belief that's "the same sets as then". */
  then?: {moves: string[]; same: Float64Array};
  /** Published: its sets as published, and per set the hypotheses it fits with the share of each that's "that set". */
  pub?: PublishedShare;
}

export interface Beliefs {
  mons: (MonBelief | null)[];
  notes: EvidenceNote[];
  ms: number;
}

// --- helpers -------------------------------------------------------------------

function normalizeLog(logp: Float64Array): Float64Array {
  let max = -Infinity;
  for (const x of logp) if (x > max) max = x;
  const out = new Float64Array(logp.length);
  let total = 0;
  for (let h = 0; h < logp.length; h++) {
    out[h] = Math.exp(logp[h] - max);
    total += out[h];
  }
  for (let h = 0; h < out.length; h++) out[h] /= total || 1;
  return out;
}

function normalizeInPlace(p: Float64Array) {
  let total = 0;
  for (const x of p) total += x;
  for (let h = 0; h < p.length; h++) p[h] /= total || 1;
}

const itemOf = (space: MonSpace, h: number) => space.formes[space.f[h]].items[space.i[h]];

/** The items a hit's messages name. */
const TRIGGER_ITEMS: Partial<Record<string, string>> = {sitrus: 'Sitrus Berry', sash: 'Focus Sash', wp: 'Weakness Policy'};
/** The berry that weakens a move of each type. */
const RESIST_BERRY_OF: Record<string, string> = {
  Fire: 'Occa Berry', Water: 'Passho Berry', Electric: 'Wacan Berry', Grass: 'Rindo Berry', Ice: 'Yache Berry',
  Fighting: 'Chople Berry', Poison: 'Kebia Berry', Ground: 'Shuca Berry', Flying: 'Coba Berry', Psychic: 'Payapa Berry',
  Bug: 'Tanga Berry', Rock: 'Charti Berry', Ghost: 'Kasib Berry', Dragon: 'Haban Berry', Dark: 'Colbur Berry',
  Steel: 'Babiri Berry', Fairy: 'Roseli Berry', Normal: 'Chilan Berry',
};

export function collectFacts(battle: Battle, slot: number): Facts {
  const facts: Facts = {items: [], notItems: [], abilities: [], notAbilities: [], moves: [], notMoves: [], formes: []};
  const push = (list: string[], v: string) => {
    if (v && !list.some(x => toID(x) === toID(v))) list.push(v);
  };
  const sheet = battle.oppSheet?.[slot];
  if (sheet) {
    if (sheet.item) push(facts.items, sheet.item);
    if (sheet.ability) push(facts.abilities, sheet.ability);
    for (const m of sheet.moves) push(facts.moves, m);
    if (sheet.teraType) facts.tera = sheet.teraType;
  }
  const gen = getGen(0);
  for (const ev of battle.events) {
    if (ev.kind === 'action' && ev.actor.side === 'opp' && ev.actor.slot === slot && toID(ev.move) !== 'struggle') {
      // Called by another (Copycat): not one of its own, unless Sleep Talk called it.
      if (!ev.called || toID(ev.called) === 'sleeptalk') push(facts.moves, ev.move);
      // An item or ability given it in place of its own (Trick, Entrainment…) says nothing of its own.
      const now = ev.before.mons[`opp${slot}`];
      if (ev.quick && !(ev.quick === 'Quick Claw' ? now?.holds : now?.abilityChanged)) {
        push(ev.quick === 'Quick Claw' ? facts.items : facts.abilities, ev.quick);
      }
      // An item the game showed is one it can have, listed for it or not (and the evidence then says how likely).
      if (ev.actorTriggers.includes('lifeorb') && !now?.holds) push(facts.items, 'Life Orb');
    } else if (ev.kind === 'reveal' && ev.mon.side === 'opp' && ev.mon.slot === slot) {
      const target = {
        item: [facts.items, facts.notItems],
        ability: [facts.abilities, facts.notAbilities],
        move: [facts.moves, facts.notMoves],
        forme: [facts.formes, facts.formes],
        tera: [[], []],
      }[ev.what][ev.negate ? 1 : 0];
      if (ev.what === 'tera' && !ev.negate) facts.tera = ev.value;
      else if (!(ev.what === 'forme' && ev.negate)) push(target, ev.value);
    } else if (ev.kind === 'check' && ev.mon.side === 'opp' && ev.mon.slot === slot && ev.seen) {
      const then = ev.undo?.live.mons[`opp${slot}`];
      if (!(ev.seenKind === 'item' ? then?.holds : then?.abilityChanged)) push(ev.seenKind === 'item' ? facts.items : facts.abilities, ev.seen);
    } else if (ev.kind === 'action') {
      // A hit on it, by one of mine or by its partner: what the game showed of its item or ability is its own all the
      // same (7 Dec: a Regice's Weakness Policy, set off by its Sneasler's Rock Tomb, left the board guessing its item).
      const then = ev.before.mons[`opp${slot}`];
      for (const hit of ev.hits) {
        if (hit.target.side !== 'opp' || hit.target.slot !== slot) continue;
        const isItem = !!hit.reaction && DROP_REACT_ITEMS.has(hit.reaction);
        if (hit.reaction && !(isItem ? then?.holds : then?.abilityChanged)) push(isItem ? facts.items : facts.abilities, hit.reaction);
        // One given it (Trick) says nothing of its own.
        if (then?.holds) continue;
        // Items the game showed with the hit (Indeedee-F's Rocky Helmet, unlisted for it, once came out impossible).
        if (!hit.noEffect && ev.actorTriggers.includes('helmet')) push(facts.items, 'Rocky Helmet');
        for (const t of hit.triggers) {
          const item = t === 'berry' ? RESIST_BERRY_OF[dexMove(gen, ev.move)?.type ?? ''] : TRIGGER_ITEMS[t];
          if (item) push(facts.items, item);
        }
      }
    }
  }
  return facts;
}

/** What an announcement moment (switch-in, Intimidate) showed, given each hypothesis. */
function checkLikelihood(space: MonSpace, ev: CheckEvent & {undo?: {live: Snapshot}}): Float64Array {
  // An item or ability given it in place of its own (Trick, Entrainment…) is the one that would show.
  const then = ev.undo?.live.mons[`${ev.mon.side}${ev.mon.slot}`];
  const raw = new Float64Array(space.n);
  const [abilities, items] = ev.context === 'entry'
    ? [ENTRY_ANNOUNCE, entryItems(ev.terrain)]
    : ev.context === 'terrain'
      ? [new Set<string>(), new Set(ev.terrain ? [SEEDS[ev.terrain]] : [])]
      : [INTIMIDATE_REACT, INTIMIDATE_REACT_ITEMS];
  for (let h = 0; h < space.n; h++) {
    const forme = space.formes[space.f[h]];
    const ability = then?.abilityNow !== undefined ? then.abilityNow
      : ev.mega && forme.megaAbility ? forme.megaAbility : forme.abilities[space.a[h]];
    const item = then?.holds ?? (ev.itemGone ? '' : itemOf(space, h));
    // Its weather or terrain up already as it came in: it set nothing, and said nothing (Rillaboom back into its own grass).
    const quiet = !ev.seen && !!ev.already && ((!!WEATHER_ABILITY[ability] && WEATHER_ABILITY[ability] === ev.already.weather)
      || (!!TERRAIN_ABILITY[ability] && TERRAIN_ABILITY[ability] === ev.already.terrain));
    raw[h] = announceLikelihood(ev.seen, quiet ? '' : ability, item, abilities, items);
  }
  return raw;
}

function revealLikelihood(fmt: FormatData, space: MonSpace, ev: RevealEvent): Float64Array | null {
  const raw = new Float64Array(space.n);
  const want = toID(ev.value);
  for (let h = 0; h < space.n; h++) {
    const forme = space.formes[space.f[h]];
    let match: boolean;
    switch (ev.what) {
      case 'item':
        match = toID(itemOf(space, h)) === want;
        break;
      case 'ability':
        // A banner shows either the ability it entered with or, once evolved, its Mega's.
        match = toID(forme.abilities[space.a[h]]) === want || (!!forme.megaAbility && toID(forme.megaAbility) === want);
        break;
      case 'forme':
        // "Raichu-Mega": either Mega forme, X or Y not said.
        match = toID(forme.species) === want || (want.endsWith('mega') && toID(forme.species).startsWith(want));
        break;
      default:
        return null;
    }
    if (ev.negate) match = !match;
    raw[h] = match ? 1 : 0;
  }
  void fmt;
  return raw;
}

// --- caching -------------------------------------------------------------------

const likCache = new Map<string, SlotLikelihood[]>();
const orderCache = new Map<string, ReturnType<typeof turnOrderLikelihoods>>();
function cached<T>(cache: Map<string, T>, key: string, fn: () => T): T {
  let v = cache.get(key);
  if (v === undefined) {
    v = fn();
    if (cache.size > 3000) cache.clear();
    cache.set(key, v);
  }
  return v;
}

// --- item clause -----------------------------------------------------------------

const EXEMPT = new Set([OTHER_ITEM, NO_ITEM, '__rest']);

/**
 * Item Clause: no two Pokémon on a team share an item. Exact constrained
 * marginals by enumeration over each Pokémon's plausible items.
 */
function applyItemClause(mons: {space: MonSpace; post: Float64Array}[]): boolean {
  if (mons.length < 2) return true;
  const labels: string[][] = [];
  const probs: number[][] = [];
  const labelOfItem: Map<string, string>[] = [];
  for (const {space, post} of mons) {
    const q = new Map<string, number>();
    for (let h = 0; h < space.n; h++) {
      const it = itemOf(space, h);
      q.set(it, (q.get(it) ?? 0) + post[h]);
    }
    const sorted = [...q.entries()].sort((a, b) => b[1] - a[1]);
    const keep = sorted.filter(([it, p]) => !EXEMPT.has(it) && p >= 0.002).slice(0, 8);
    const map = new Map<string, string>();
    const ls: string[] = [];
    const ps: number[] = [];
    let rest = 0;
    for (const [it, p] of sorted) {
      if (keep.some(([k]) => k === it)) {
        map.set(it, it);
        ls.push(it);
        ps.push(p);
      } else {
        map.set(it, '__rest');
        rest += p;
      }
    }
    if (rest > 0) {
      ls.push('__rest');
      ps.push(rest);
    }
    labels.push(ls);
    probs.push(ps);
    labelOfItem.push(map);
  }

  const acc = labels.map(ls => new Float64Array(ls.length));
  const used = new Set<string>();
  const pick: number[] = [];
  let Z = 0;
  const dfs = (j: number, w: number) => {
    if (w < 1e-14) return;
    if (j === labels.length) {
      Z += w;
      pick.forEach((k, jj) => (acc[jj][k] += w));
      return;
    }
    for (let k = 0; k < labels[j].length; k++) {
      const it = labels[j][k];
      const exempt = EXEMPT.has(it);
      if (!exempt && used.has(it)) continue;
      if (!exempt) used.add(it);
      pick[j] = k;
      dfs(j + 1, w * probs[j][k]);
      if (!exempt) used.delete(it);
    }
  };
  dfs(0, 1);
  if (Z <= 0) return false;

  mons.forEach(({space, post}, j) => {
    const ratio = new Map<string, number>();
    labels[j].forEach((l, k) => ratio.set(l, probs[j][k] > 0 ? acc[j][k] / Z / probs[j][k] : 1));
    for (let h = 0; h < space.n; h++) post[h] *= ratio.get(labelOfItem[j].get(itemOf(space, h))!) ?? 1;
    normalizeInPlace(post);
  });
  return true;
}

// --- summaries -------------------------------------------------------------------

function aggregate(space: MonSpace, post: Float64Array, prior: Float64Array, key: (h: number) => string): DistEntry[] {
  const m = new Map<string, [number, number]>();
  for (let h = 0; h < space.n; h++) {
    const k = key(h);
    const cur = m.get(k) ?? [0, 0];
    cur[0] += post[h];
    cur[1] += prior[h];
    m.set(k, cur);
  }
  const out: DistEntry[] = [...m.entries()].map(([name, [p, pr]]) => ({name, p, prior: pr})).sort((a, b) => b.p - a.p || b.prior - a.prior);
  if (out.length && out[0].p > 0 && out.slice(1).every(e => e.p === 0)) {
    out[0].certain = true;
    out[0].p = 1;
  }
  return out;
}

function quantile(values: [number, number][], q: number) {
  let c = 0;
  for (const [v, p] of values) {
    c += p;
    if (c >= q) return v;
  }
  return values.length ? values[values.length - 1][0] : 0;
}

function interval(space: MonSpace, post: Float64Array, prior: Float64Array, value: (h: number) => number) {
  const m = new Map<number, [number, number]>();
  for (let h = 0; h < space.n; h++) {
    const v = value(h);
    const cur = m.get(v) ?? [0, 0];
    cur[0] += post[h];
    cur[1] += prior[h];
    m.set(v, cur);
  }
  const sorted = [...m.entries()].sort((a, b) => a[0] - b[0]);
  const values = sorted.map(([v, [p]]) => [v, p] as [number, number]);
  const priorValues = sorted.map(([v, [, p]]) => [v, p] as [number, number]);
  let mode = values[0]?.[0] ?? 0;
  let best = -1;
  for (const [v, p] of values) if (p > best) [best, mode] = [p, v];
  return {
    values, mode,
    lo: quantile(values, 0.025), hi: quantile(values, 0.975),
    priorLo: quantile(priorValues, 0.025), priorHi: quantile(priorValues, 0.975),
  };
}

/**
 * Marginals of the joint spread posterior, so the stat-point budget is built in:
 * pinning 32 SP in Atk and Spe leaves at most 2 for everything else.
 */
function statBeliefs(space: MonSpace, post: Float64Array, prior: Float64Array): StatBelief[] {
  return STAT_IDS.map((stat, k) => {
    const v = interval(space, post, prior, h => space.formes[space.f[h]].stats[space.s[h]][k]);
    const {values: _, ...sp} = interval(space, post, prior, h => space.formes[space.f[h]].spreads[space.s[h]].evs[k]);
    return {stat, ...v, sp};
  });
}

function spreadBeliefs(space: MonSpace, post: Float64Array, prior: Float64Array): SpreadBelief[] {
  const m = new Map<number, [number, number]>();
  for (let h = 0; h < space.n; h++) {
    const k = space.f[h] * 65536 + space.s[h];
    const cur = m.get(k) ?? [0, 0];
    cur[0] += post[h];
    cur[1] += prior[h];
    m.set(k, cur);
  }
  return [...m.entries()].sort((a, b) => b[1][0] - a[1][0]).slice(0, 10).map(([k, [p, pr]]) => {
    const forme = space.formes[Math.floor(k / 65536)];
    const s = k % 65536;
    return {forme: forme.species, ...forme.spreads[s], stats: forme.stats[s], p, prior: pr};
  });
}

/**
 * `then`: an earlier game's moves (against the same six), and per hypothesis the share of its belief that's "the same
 * sets as then": there, those moves count as seen. `pub`: its published sets, and where each is its set, its moves.
 */
function moveBeliefs(
  space: MonSpace, post: Float64Array, prior: Float64Array, facts: Facts, then?: {moves: string[]; same: Float64Array}, pub?: PublishedShare,
): MoveBelief[] {
  const acc = new Map<string, [number, number]>();
  // Each published set's share of each forme and item's belief.
  const group = (h: number) => space.f[h] * 4096 + space.i[h];
  const pubIn = pub?.sets.map((_, k) => {
    const m = new Map<number, number>();
    const hs = pub.hs[k];
    const rs = pub.rs[k];
    for (let x = 0; x < hs.length; x++) m.set(group(hs[x]), (m.get(group(hs[x])) ?? 0) + post[hs[x]] * rs[x]);
    return m;
  }) ?? [];
  space.formes.forEach((forme, fi) => {
    const model = forme.moves;
    const revealed = facts.moves.map(m => indexOfMove(model, m)).filter(i => i >= 0);
    const absent = facts.notMoves.map(m => indexOfMove(model, m)).filter(i => i >= 0);
    const before = [...new Set([...revealed, ...(then?.moves ?? []).map(m => indexOfMove(model, m)).filter(i => i >= 0)])];
    const notBefore = absent.filter(i => !before.includes(i));
    forme.items.forEach((item, ii) => {
      let wPost = 0;
      let wSame = 0;
      let wPrior = 0;
      for (let h = 0; h < space.n; h++) {
        if (space.f[h] === fi && space.i[h] === ii) {
          wPost += post[h];
          wSame += post[h] * (then?.same[h] ?? 0);
          wPrior += prior[h];
        }
      }
      if (wPost < 1e-6 && wPrior < 1e-6) return;
      const factor = itemFactors(model, item);
      const pp = predictMoves(model, revealed, absent, factor);
      const ps = wSame > 0 && before.length > revealed.length && before.length <= model.k ? predictMoves(model, before, notBefore, factor) : pp;
      const pr = predictMoves(model, [], [], factor);
      // Where a published set is its set, that set's moves (no more of it than met before leaves).
      const wk = pubIn.map(m => m.get(fi * 4096 + ii) ?? 0);
      const wAll = wk.reduce((a, b) => a + b, 0);
      const scale = wAll > Math.max(0, wPost - wSame) ? Math.max(0, wPost - wSame) / wAll : 1;
      const pk = pub && wAll > 0 ? pub.sets.map((s, k) => (wk[k] > 0 ? setMoves(model, s.moves, revealed, absent, factor) : null)) : [];
      model.names.forEach((name, m) => {
        if (isPseudoMove(name)) return;
        const cur = acc.get(name) ?? [0, 0];
        let fromPub = 0;
        for (let k = 0; k < pk.length; k++) fromPub += pk[k] ? wk[k] * scale * pk[k]![m] : 0;
        cur[0] += (wPost - wSame - wAll * scale) * pp[m] + wSame * ps[m] + fromPub;
        cur[1] += wPrior * pr[m];
        acc.set(name, cur);
      });
    });
  });
  const revealed = new Set(facts.moves.map(toID));
  return [...acc.entries()]
    .map(([name, [p, pr]]) => ({name, p: revealed.has(toID(name)) ? 1 : p, prior: pr, revealed: revealed.has(toID(name))}))
    .sort((a, b) => Number(b.revealed) - Number(a.revealed) || b.p - a.p);
}

// --- main ----------------------------------------------------------------------

/**
 * What one battle's log says of each of their Pokémon, added to `logPost` (in the battle's own slot order, as
 * `ctx.spaces` are): its damage, reveals, move order against yours, moves seen, Choice lock and Megas skipped. An
 * observation nothing can explain is set aside, with a note. Returns what's left for later: the order of two of
 * theirs (weighed against each other's beliefs) and which broke a Choice lock.
 */
function gatherEvidence(ctx: Ctx, facts: Facts[], logPost: (Float64Array | null)[], notes: EvidenceNote[]): {oppPairs: OppPair[]; choiceBroken: boolean[]} {
  const {fmt, gen, battle, spaces} = ctx;
  const previews = battle.oppPreview;
  const ctxKey = hashString(JSON.stringify([spaces.map(s => s?.key), battle.settings, battle.myTeam])).toString(36);

  // Exact update. An observation nothing can explain (a typo, a forgotten Helping Hand,
  // an unmodelled mechanic) would zero everything out, so it is set aside and flagged.
  const apply = (eventId: string, slot: number, kind: EvidenceNote['kind'], note: string, raw: Float64Array) => {
    const lp = logPost[slot];
    if (!lp) return;
    const cur = normalizeLog(lp);
    let consistent = 0;
    for (let h = 0; h < raw.length; h++) if (raw[h] > 0) consistent += cur[h];
    if (!(consistent > 1e-12)) {
      const hint = kind === 'speed' ? ' (if the order is off, tap the move in the log to fix it)' : '';
      notes.push({eventId, slot, kind: 'conflict', note: `${note}: impossible given everything else, so it was ignored${hint}`, consistent: 0});
      return;
    }
    for (let h = 0; h < raw.length; h++) lp[h] += Math.log(raw[h]);
    notes.push({eventId, slot, kind, note, consistent});
  };

  // Damage, item messages and reveals, in log order.
  const turns = new Map<number, ActionEvent[]>();
  for (const ev of battle.events as BattleEvent[]) {
    if (ev.kind === 'action') {
      // With what came before it that changes its damage (a Metronome's run, Rage Fist's hits taken…), which the event doesn't hold.
      const past = `${usesInARow(battle, ev)}|${ev.hits.map(h => `${powerFromHistory(gen, battle, ev.actor, ev.move, ev, h.target) ?? ''}${enduring(battle, ev, h.target) ? 'E' : ''}`).join(',')}`;
      const likes = cached(likCache, `${ctxKey}|${past}|${JSON.stringify(ev)}`, () => actionLikelihoods(ctx, ev));
      for (const l of likes) apply(ev.id, l.slot, l.kind, l.note, l.raw);
      const list = turns.get(ev.turn) ?? [];
      list.push(ev);
      turns.set(ev.turn, list);
    } else if (ev.kind === 'reveal' && ev.mon.side === 'opp') {
      const space = spaces[ev.mon.slot];
      if (!space) continue;
      const raw = revealLikelihood(fmt, space, ev);
      if (raw) apply(ev.id, ev.mon.slot, 'reveal', `${ev.negate ? 'not ' : ''}${ev.value}`, raw);
    } else if (ev.kind === 'check' && ev.mon.side === 'opp' && !ev.skipped) {
      const space = spaces[ev.mon.slot];
      if (!space) continue;
      const what = ev.context === 'entry' ? 'on entry' : ev.context === 'terrain' ? `as ${ev.terrain} Terrain started` : 'when Intimidated';
      apply(ev.id, ev.mon.slot, 'reveal', ev.seen ? `${ev.seen} ${what}` : `nothing shown ${what}`, checkLikelihood(space, ev));
    }
  }
  // What their items would have shown and didn't: Leftovers at a turn's end, an orb, White Herb, an Eject Button.
  for (const s of silentItems(ctx)) apply(s.eventId, s.slot, 'trigger', s.note, s.raw);
  // Open team sheet entries act like reveals.
  battle.oppSheet?.forEach((set, j) => {
    const space = spaces[j];
    if (!set || !space) return;
    if (set.item) apply(`sheet${j}`, j, 'reveal', set.item, revealLikelihood(fmt, space, {kind: 'reveal', id: '', turn: 0, mon: {side: 'opp', slot: j}, what: 'item', value: set.item, negate: false})!);
    if (set.ability) apply(`sheet${j}`, j, 'reveal', set.ability, revealLikelihood(fmt, space, {kind: 'reveal', id: '', turn: 0, mon: {side: 'opp', slot: j}, what: 'ability', value: set.ability, negate: false})!);
  });

  // Turn order against my Pokémon (known speeds). Mega Evolutions count from the start of their turn.
  const megasOf = (turn: number): MonRef[] => (battle.events as BattleEvent[])
    .filter((e): e is RevealEvent => e.kind === 'reveal' && e.what === 'forme' && !e.negate && e.turn === turn)
    .map(e => e.mon);
  const oppPairs: OppPair[] = [];
  for (const [turn, actions] of turns) {
    const megas = megasOf(turn);
    const res = cached(orderCache, `${ctxKey}|${JSON.stringify(megas)}|${JSON.stringify(actions)}`, () => turnOrderLikelihoods(ctx, actions, megas));
    for (const l of res.mine) apply(`turn${turn}`, l.slot, l.kind, l.note, l.raw);
    oppPairs.push(...res.oppPairs);
  }

  const choiceBroken = previews.map(() => false);
  spaces.forEach((space, j) => {
    const lp = logPost[j];
    if (!space || !lp) return;
    const f = facts[j];

    // Moves seen: P(seen ⊆ set | forme, item).
    if (f.moves.length || f.notMoves.length) {
      const table = space.formes.map(forme => {
        const R = f.moves.map(m => indexOfMove(forme.moves, m)).filter(i => i >= 0);
        const N = f.notMoves.map(m => indexOfMove(forme.moves, m)).filter(i => i >= 0);
        return forme.items.map(item => movesLogLik(forme.moves, R, N, itemFactors(forme.moves, item)));
      });
      const raw = new Float64Array(space.n);
      let max = -Infinity;
      for (let h = 0; h < space.n; h++) max = Math.max(max, table[space.f[h]][space.i[h]]);
      if (max > -Infinity) for (let h = 0; h < space.n; h++) raw[h] = Math.exp(table[space.f[h]][space.i[h]] - max);
      apply(`moves${j}`, j, 'moves', `moves seen: ${f.moves.join(', ') || '—'}`, raw);
    }

    // Choice lock: two different moves in one stint on the field.
    let last: string | null = null;
    for (const ev of battle.events) {
      if (ev.kind === 'switch' && ev.side === 'opp' && (ev.slotIn === j || ev.slotOut === j)) last = null;
      if (ev.kind !== 'action' || ev.actor.side !== 'opp' || ev.actor.slot !== j) continue;
      if (toID(ev.move) === 'struggle' || ev.before.mons[`opp${j}`]?.itemGone) {
        last = null;
        continue;
      }
      if (last && toID(last) !== toID(ev.move)) choiceBroken[j] = true;
      last = ev.move;
    }
    if (choiceBroken[j]) {
      const raw = new Float64Array(space.n);
      for (let h = 0; h < space.n; h++) raw[h] = isChoiceItem(itemOf(space, h)) ? 0 : 1;
      apply(`choice${j}`, j, 'choice', 'used different moves without switching', raw);
    }

    // Didn't Mega Evolve when it could have.
    if (space.formes.some(fm => fm.preMega)) {
      const skipped = new Set<number>();
      for (const ev of battle.events) {
        if (ev.kind !== 'action' || ev.actor.side !== 'opp' || ev.actor.slot !== j) continue;
        const mons = ev.before.mons;
        const anyMega = Object.entries(mons).some(([k, c]) => k.startsWith('opp') && c.mega);
        if (!anyMega && !mons[`opp${j}`]?.mega) skipped.add(ev.turn);
      }
      const n = Math.min(2, skipped.size);
      if (n) {
        const raw = new Float64Array(space.n);
        for (let h = 0; h < space.n; h++) raw[h] = space.formes[space.f[h]].preMega ? MEGA_SKIPPED ** n : 1;
        apply(`mega${j}`, j, 'mega', `acted ${n} turn${n > 1 ? 's' : ''} without Mega Evolving`, raw);
      }
    }
  });

  return {oppPairs, choiceBroken};
}

/**
 * Per Pokémon of theirs (by slot), what earlier battles against the same six say of each of its hypotheses: their log
 * likelihoods, summed, over this battle's spaces (theirs are the same Pokémon, maybe in other slots). Their order
 * against each other is left out (it would need both beliefs of that battle).
 */
function pastEvidence(fmt: FormatData, gen: Ctx['gen'], battle: Battle, spaces: (MonSpace | null)[], past: Battle[]): Map<number, Float64Array> {
  const out = new Map<number, Float64Array>();
  for (const p of past) {
    const slots = p.oppPreview.map(name => battle.oppPreview.indexOf(name));
    const ctx: Ctx = {fmt, gen, battle: p, spaces: slots.map(j => (j >= 0 ? spaces[j] : null))};
    const logPost = ctx.spaces.map(s => (s ? Float64Array.from(s.logPrior) : null));
    gatherEvidence(ctx, p.oppPreview.map((_, k) => collectFacts(p, k)), logPost, []);
    slots.forEach((j, k) => {
      const lp = logPost[k];
      if (j < 0 || !lp) return;
      const prior = spaces[j]!.logPrior;
      const sum = out.get(j) ?? new Float64Array(lp.length);
      for (let h = 0; h < lp.length; h++) sum[h] += lp[h] - prior[h];
      out.set(j, sum);
    });
  }
  return out;
}

/**
 * How likely a set they showed in an earlier game against the same six is the one they have now: the same player again
 * keeps 99 sets in 100, someone else with the same six 61 in 100 (Showdown's replays, where 44% of games against a six
 * seen before are against the same player).
 */
export const SAME_SETS = 0.8;

/**
 * How likely their set is one published for it, their six being that team's (in any order), by where it was published:
 * a paste (VGCPastes, most with a Replica code, which copies a team exactly, stat points and all), or tournament team
 * lists (other players' teams of that six: the same kind of team, with their own items and alignments more often).
 * With both, a paste's first, then the lists'. See publishedWeight. Tuned on the 16 of 94 battles checked (8 Dec) whose
 * six was published before them, 8 with a paste (npm run check:board, TEAMS_WEIGHTS): the items, abilities and moves
 * they showed and their move orders were about as unsurprising anywhere from 0.5 to 0.8 for a paste (32.3 nats in all
 * without them, 23.8 with), the KO calls better (Brier 0.0155, 0.0127), the damage read in range about as often (83 and
 * 82 of 90) in ranges a tenth narrower. Lists alone: other players' teams of the six, whose items differ more.
 */
export const PUBLISHED_SETS = {paste: 0.7, list: 0.4};

/**
 * How likely one of theirs with a paste's stat points holds its item too: the rest of the time another, as the data
 * has those. Its stat points and its item are told apart, so what its damage says of the one isn't taken for the other
 * (14 Dec: a Heatran whose damage fit a paste's stat points kept that paste's Leftovers at 99.8% with no Leftovers at a
 * turn's end, nor a rise in its box). Tuned on the 15 battles checked (14 Dec, npm run check:board, TEAMS_KEPT) with a
 * paste for their six: the items and moves they showed were least surprising at 0.7 to 0.8 (35.9 and 36.1 nats in all,
 * 37.9 with the paste's item always theirs, 36.4 at 0.5), the KO calls and damage ranges as good. Of the 11 of theirs
 * whose moves shown were all a paste's, 9 held its item.
 */
export const PUBLISHED_ITEM = {kept: 0.7};

/** How likely their sets are a paste's, and the lists', where there are those. */
export function publishedWeight(has: {paste: boolean; list: boolean}): {paste: number; list: number} {
  const paste = has.paste ? PUBLISHED_SETS.paste : 0;
  return {paste, list: has.list ? (1 - paste) * PUBLISHED_SETS.list : 0};
}

/** A set published for one of theirs, as many times as it was (by tournament players, or pastes). */
interface PubSet {
  set: PublishedSet;
  source: PublishedTeam['source'];
  w: number;
}

/** Per published set of one of theirs: the hypotheses it fits, and the share of each one's belief that's "that set". */
export interface PublishedShare {
  sets: PublishedSet[];
  hs: Int32Array[];
  rs: Float64Array[];
}

/**
 * A published set with its names as the game has them (lists are typed by hand: "rocky helmet"); one it doesn't have (a
 * typo, "Occhialineri" on an Italian's list, another game's item) as if the list hadn't told it.
 */
const asInGame = (gen: Gen, s: PublishedSet): PublishedSet => ({
  ...s, item: gen.items.get(toID(s.item ?? ''))?.name, ability: gen.abilities.get(toID(s.ability ?? ''))?.name,
  moves: s.moves.flatMap(m => gen.moves.get(toID(m))?.name ?? []),
});

/** The sets published for one of theirs (its preview name), each as many times as it was. */
function publishedSetsOf(fmt: FormatData, gen: Gen, preview: string, teams: readonly PublishedTeam[]): PubSet[] {
  const out = new Map<string, PubSet>();
  for (const t of teams) {
    for (const listed of t.sets) {
      if (previewOf(fmt, listed.species) !== preview) continue;
      const s = asInGame(gen, listed);
      const key = JSON.stringify([t.source, toID(s.species), toID(s.item ?? ''), toID(s.ability ?? ''), s.nature ?? '', s.sp ?? [], s.moves.map(toID).sort()]);
      const cur = out.get(key);
      if (cur) cur.w += t.n;
      else out.set(key, {set: s, source: t.source, w: t.n});
    }
  }
  return [...out.values()];
}

/** The Mega forme a set's Mega Stone makes of it, if it holds one. */
function megaOf(gen: Gen, set: PublishedSet): string | undefined {
  const stone = gen.items.get(toID(set.item ?? ''))?.megaStone as Readonly<Record<string, string>> | undefined;
  return stone ? stone[set.species] ?? Object.values(stone)[0] : undefined;
}

/**
 * Its published sets as likely its set (publishedWeight), the rest as the data has it: per hypothesis, the factor its
 * prior is multiplied by. A set fits the hypotheses of its forme (its Mega Stone's Mega), item, ability, alignment and
 * stat points; where none does (an ability the format doesn't allow it), it's taken with less of it, down to its forme.
 * One with stat points holds its item PUBLISHED_ITEM.kept of the time, another (as the data has them) the rest.
 * The moves it has shown count for each set as they do for the data (gatherEvidence): a move of its set's makes that
 * set likelier, one it doesn't have rules it out.
 */
function publishedLean(gen: Gen, space: MonSpace, prior: Float64Array, sets: PubSet[], f: Facts): {factor: Float64Array; share: PublishedShare} | null {
  // Per forme and item: the moves seen as likely as the data has them (as gatherEvidence weighs them), and per set.
  const seen = f.moves.length > 0 || f.notMoves.length > 0;
  const R = space.formes.map(F => f.moves.map(m => indexOfMove(F.moves, m)).filter(i => i >= 0));
  const N = space.formes.map(F => f.notMoves.map(m => indexOfMove(F.moves, m)).filter(i => i >= 0));
  const factors = space.formes.map(F => F.items.map(item => itemFactors(F.moves, item)));
  const dataLL = space.formes.map((F, fi) => factors[fi].map(fac => (seen ? movesLogLik(F.moves, R[fi], N[fi], fac) : 0)));
  const setLL = (moves: string[]) => space.formes.map((F, fi) => {
    const known = [...new Set(moves.map(m => indexOfMove(F.moves, m)).filter(i => i >= 0))];
    const all = [...new Set([...known, ...R[fi]])];
    if (all.length > F.moves.k || N[fi].some(i => known.includes(i))) return factors[fi].map(() => -Infinity);
    if (!seen) return factors[fi].map(() => 0);
    // P(what it showed | its set's moves are among its four).
    return factors[fi].map(fac => movesLogLik(F.moves, all, N[fi], fac) - movesLogLik(F.moves, known, [], fac));
  });
  // Per set: the hypotheses it fits, how much of the set each is (its item's share, `ws`), and their prior, z.
  const fits: {k: number; hs: number[]; ws: number[]; z: number; ll: number[][]}[] = [];
  sets.forEach(({set}, k) => {
    const mega = megaOf(gen, set);
    const named = space.formes.some(F => !F.preMega && toID(F.species) === toID(set.species));
    const formeOk = space.formes.map(F => (mega ? toID(F.species) === toID(mega) : !F.preMega && (!named || toID(F.species) === toID(set.species))));
    // With its stat points, its item apart from them (PUBLISHED_ITEM): theirs can fit the stat points and not the item.
    const apart = !!set.sp && !!set.item;
    // Looser each time round: without its stat points, then its alignment, its ability, its item.
    for (let loose = 0; loose <= 4; loose++) {
      const hs: number[] = [];
      const held: boolean[] = [];
      let z = 0;
      let zHeld = 0;
      for (let h = 0; h < space.n; h++) {
        if (!formeOk[space.f[h]] || !(prior[h] > 0)) continue;
        const F = space.formes[space.f[h]];
        const sp = F.spreads[space.s[h]];
        if (loose < 1 && set.sp && !set.sp.every((v, i) => v === sp.evs[i])) continue;
        if (loose < 2 && set.nature && sp.nature !== set.nature) continue;
        if (loose < 3 && set.ability && toID(F.abilities[space.a[h]]) !== toID(set.ability)) continue;
        const has = !!set.item && toID(F.items[space.i[h]]) === toID(set.item);
        if (loose < 4 && set.item && !apart && !has) continue;
        hs.push(h);
        held.push(has);
        z += prior[h];
        if (has) zHeld += prior[h];
      }
      if (z > 0) {
        // Its item PUBLISHED_ITEM.kept of the set, the others the rest, each by its prior among them (where both are).
        const kept = PUBLISHED_ITEM.kept;
        const split = apart && zHeld > 0 && zHeld < z * (1 - 1e-9);
        const ws = held.map(has => (!split ? 1 : has ? (kept * z) / zHeld : ((1 - kept) * z) / (z - zHeld)));
        fits.push({k, hs, ws, z, ll: setLL(set.moves)});
        break;
      }
    }
  });
  const total = {paste: 0, list: 0};
  for (const x of fits) total[sets[x.k].source] += sets[x.k].w;
  if (!(total.paste + total.list > 0)) return null;
  const weight = publishedWeight({paste: total.paste > 0, list: total.list > 0});
  const c = (x: (typeof fits)[number]) => (weight[sets[x.k].source] * sets[x.k].w) / total[sets[x.k].source] / x.z;
  // Its published sets' belief over the hypotheses against the prior's, Σ_k ω_k [h fits k] / Z_k, each set's times how
  // much likelier it makes the moves seen than the data does (whose likelihood gatherEvidence adds).
  const lik = (x: (typeof fits)[number], h: number) => {
    const set = x.ll[space.f[h]][space.i[h]];
    const data = dataLL[space.f[h]][space.i[h]];
    return set > -Infinity && data > -Infinity ? Math.exp(set - data) : 0;
  };
  const factor = new Float64Array(space.n).fill(1 - weight.paste - weight.list);
  for (const x of fits) {
    const cx = c(x);
    x.hs.forEach((h, n) => (factor[h] += cx * x.ws[n] * lik(x, h)));
  }
  const share: PublishedShare = {sets: [], hs: [], rs: []};
  for (const x of fits) {
    const cx = c(x);
    const at = x.hs.map((_, n) => n).filter(n => x.ws[n] * lik(x, x.hs[n]) > 0);
    if (!at.length) continue;
    share.sets.push(sets[x.k].set);
    share.hs.push(Int32Array.from(at, n => x.hs[n]));
    share.rs.push(Float64Array.from(at, n => (cx * x.ws[n] * lik(x, x.hs[n])) / factor[x.hs[n]]));
  }
  return {factor, share};
}

/** A published set's moves as a forme's move model has them: its four, else the rest as likely as the data says. */
function setMoves(model: MoveModel, moves: string[], revealed: number[], absent: number[], factor: Float64Array): Float64Array {
  const known = [...new Set([...revealed, ...moves.map(m => indexOfMove(model, m)).filter(i => i >= 0)])];
  if (known.length >= model.k) {
    const out = new Float64Array(model.names.length);
    for (const i of known) out[i] = 1;
    return out;
  }
  return predictMoves(model, known, absent.filter(i => !known.includes(i)), factor);
}

/**
 * `past`: earlier battles against the same six (see metBefore): what they showed then counts, as likely the same again
 * (SAME_SETS), never as certain. `published`: published teams of this six (src/data/published.ts's publishedFor): their
 * sets count, as likely theirs (publishedWeight).
 */
export function computeBeliefs(fmt: FormatData, battle: Battle, past: Battle[] = [], published: readonly PublishedTeam[] = []): Beliefs {
  const t0 = performance.now();
  const gen = getGen(fmt.gen);
  const previews = battle.oppPreview;
  const facts = previews.map((_, j) => collectFacts(battle, j));
  // What it showed in an earlier game is possible now (an item or move its data doesn't list), as what it shows now is.
  const shown = previews.map((name, j) => {
    const then = past.flatMap(p => (name && p.oppPreview.includes(name) ? [collectFacts(p, p.oppPreview.indexOf(name))] : []));
    const all = (get: (f: Facts) => string[]) => [...new Set([facts[j], ...then].flatMap(get))];
    return {items: all(f => f.items), abilities: all(f => f.abilities), moves: all(f => f.moves), formes: all(f => f.formes)};
  });
  // Its published sets: what they hold, can do and the stat points they give are possible (however rare in the data).
  const pubSets = previews.map(name => (name && published.length ? publishedSetsOf(fmt, gen, name, published) : []));
  const extras = shown.map((x, j) => {
    const pub = pubSets[j].map(p => p.set);
    if (!pub.length) return x;
    const add = (xs: string[], more: (string | undefined)[]) => [...new Set([...xs, ...more.filter((m): m is string => !!m)])];
    return {
      items: add(x.items, pub.map(s => s.item)), abilities: add(x.abilities, pub.map(s => s.ability)),
      moves: add(x.moves, pub.flatMap(s => s.moves)), formes: add(x.formes, pub.map(s => megaOf(gen, s))),
      spreads: pub.flatMap(s => (s.sp && s.nature ? [{nature: s.nature, evs: s.sp}] : [])),
    };
  });
  const spaces = previews.map((name, j) => (name ? buildMonSpace(fmt, gen, name, previews.filter((p, k) => k !== j && p), extras[j]) : null));
  const ctx: Ctx = {fmt, gen, battle, spaces};
  const logPost = spaces.map(s => (s ? Float64Array.from(s.logPrior) : null));
  const notes: EvidenceNote[] = [];
  // Earlier games against this six: each Pokémon's sets then, as likely its sets now.
  const same: (Float64Array | undefined)[] = [];
  for (const [j, lik] of pastEvidence(fmt, gen, battle, spaces, past)) {
    const lp = logPost[j]!;
    const prior = normalizeLog(spaces[j]!.logPrior);
    let max = -Infinity;
    for (let h = 0; h < lik.length; h++) if (prior[h] > 0) max = Math.max(max, lik[h]);
    if (!(max > -Infinity)) continue;
    let z = 0;
    for (let h = 0; h < lik.length; h++) z += prior[h] * Math.exp(lik[h] - max);
    same[j] = new Float64Array(lik.length);
    for (let h = 0; h < lik.length; h++) {
      const a = SAME_SETS * Math.exp(lik[h] - max) / z;
      same[j]![h] = a / (a + 1 - SAME_SETS);
      lp[h] += Math.log(a + (1 - SAME_SETS));
    }
    notes.push({eventId: 'past', slot: j, kind: 'past', note: `met before (${past.length} game${past.length > 1 ? 's' : ''}): as likely the same sets`, consistent: 1});
  }
  // Published teams of this six: each one's published sets, as likely its set.
  const pubShare: (PublishedShare | undefined)[] = [];
  pubSets.forEach((sets, j) => {
    const space = spaces[j];
    const lp = logPost[j];
    if (!space || !lp || !sets.length) return;
    const lean = publishedLean(gen, space, normalizeLog(space.logPrior), sets, facts[j]);
    if (!lean) return;
    for (let h = 0; h < space.n; h++) lp[h] += Math.log(lean.factor[h]);
    pubShare[j] = lean.share;
    notes.push({eventId: 'published', slot: j, kind: 'past', note: `published (${sets.length} set${sets.length > 1 ? 's' : ''}): as likely its set`, consistent: 1});
  });
  const {oppPairs, choiceBroken} = gatherEvidence(ctx, facts, logPost, notes);

  const post = logPost.map(lp => (lp ? normalizeLog(lp) : null));
  const active = spaces.map((space, j) => (space && post[j] ? {space, post: post[j]!} : null)).filter(x => x) as {space: MonSpace; post: Float64Array}[];
  if (fmt.itemClause && !applyItemClause(active)) {
    notes.push({eventId: 'itemclause', slot: -1, kind: 'conflict', note: 'Two opponents revealed with the same item (Item Clause forbids it); check the reveals', consistent: 0});
  }

  // Turn order between two opponents: mean-field against the other's posterior.
  if (oppPairs.length) {
    const firstPass = post.map(p => (p ? Float64Array.from(p) : null));
    for (const {first, second, snap} of oppPairs) {
      const a = first.actor.slot;
      const b = second.actor.slot;
      const sa = spaces[a];
      const sb = spaces[b];
      if (!sa || !sb || !firstPass[a] || !firstPass[b]) continue;
      const memoA = new Map<string, [number, number]>();
      const memoB = new Map<string, [number, number]>();
      const dist = (space: MonSpace, p: Float64Array, ev: ActionEvent, memo: Map<string, [number, number]>) => {
        const d = new Map<string, [[number, number], number]>();
        for (let h = 0; h < space.n; h++) {
          if (p[h] < 1e-7) continue;
          const k = oppOrderKey(ctx, space, h, ev.actor, ev.move, snap, memo, !!ev.quick);
          const id = k.join(',');
          const cur = d.get(id);
          if (cur) cur[1] += p[h];
          else d.set(id, [k, p[h]]);
        }
        return [...d.values()];
      };
      const dA = dist(sa, firstPass[a]!, first, memoA);
      const dB = dist(sb, firstPass[b]!, second, memoB);
      const tr = snap.field.trickRoom;
      const rawA = new Float64Array(sa.n);
      for (let h = 0; h < sa.n; h++) {
        const k = oppOrderKey(ctx, sa, h, first.actor, first.move, snap, memoA, !!first.quick);
        rawA[h] = dB.reduce((s, [kb, w]) => s + w * orderConsistency(k, kb, tr), 0);
      }
      const rawB = new Float64Array(sb.n);
      for (let h = 0; h < sb.n; h++) {
        const k = oppOrderKey(ctx, sb, h, second.actor, second.move, snap, memoB, !!second.quick);
        rawB[h] = dA.reduce((s, [ka, w]) => s + w * orderConsistency(ka, k, tr), 0);
      }
      for (const [slot, raw, note] of [[a, rawA, `moved before opposing ${previews[b]}`], [b, rawB, `moved after opposing ${previews[a]}`]] as const) {
        const p = post[slot]!;
        let consistent = 0;
        for (let h = 0; h < p.length; h++) if (raw[h] > 0) consistent += p[h];
        if (!(consistent > 1e-12)) {
          notes.push({eventId: `turn${first.turn}`, slot, kind: 'conflict', note: `${note}: impossible given everything else, so it was ignored (if the order is off, tap the move in the log to fix it)`, consistent: 0});
          continue;
        }
        for (let h = 0; h < p.length; h++) p[h] *= raw[h];
        normalizeInPlace(p);
        notes.push({eventId: `turn${first.turn}`, slot, kind: 'speed', note, consistent});
      }
    }
  }

  // Priors for comparison: usage stats + teammates + item clause, no evidence.
  const priors = spaces.map(s => (s ? normalizeLog(s.logPrior) : null));
  if (fmt.itemClause) {
    applyItemClause(spaces.map((s, j) => (s ? {space: s, post: priors[j]!} : null)).filter(x => x) as {space: MonSpace; post: Float64Array}[]);
  }

  const mons = spaces.map((space, j): MonBelief | null => {
    const p = post[j];
    const pr = priors[j];
    if (!space || !p || !pr) return null;
    const f = facts[j];
    const formeTera = new Map<string, [number, number]>();
    let tera: DistEntry[] | undefined;
    if (fmt.gen === 9) {
      const fp = aggregate(space, p, pr, h => String(space.f[h]));
      for (const {name, p: wp, prior: wpr} of fp) {
        for (const [t, q] of space.formes[Number(name)].tera ?? []) {
          const cur = formeTera.get(t) ?? [0, 0];
          cur[0] += wp * q;
          cur[1] += wpr * q;
          formeTera.set(t, cur);
        }
      }
      tera = f.tera
        ? [{name: f.tera, p: 1, prior: formeTera.get(f.tera)?.[1] ?? 0}]
        : [...formeTera.entries()].map(([name, [a, b]]) => ({name, p: a, prior: b})).sort((x, y) => y.p - x.p);
    }
    const then = same[j] ? {moves: shown[j].moves.filter(m => !f.moves.includes(m)), same: same[j]!} : undefined;
    return summarize(j, space, p, pr, f, choiceBroken[j], tera, then, pubShare[j]);
  });
  return {mons, notes, ms: performance.now() - t0};
}

/** A belief from its posterior: what's shown of it (formes, items, abilities, stats, spreads, moves). */
function summarize(
  slot: number, space: MonSpace, p: Float64Array, pr: Float64Array, f: Facts, choiceBroken: boolean, tera: DistEntry[] | undefined,
  then?: {moves: string[]; same: Float64Array}, pub?: PublishedShare,
): MonBelief {
  return {
    slot,
    preview: space.preview,
    space,
    post: p,
    prior: pr,
    facts: f,
    formes: aggregate(space, p, pr, h => space.formes[space.f[h]].species),
    items: aggregate(space, p, pr, h => itemOf(space, h)),
    abilities: aggregate(space, p, pr, h => space.formes[space.f[h]].abilities[space.a[h]]),
    tera,
    stats: statBeliefs(space, p, pr),
    spreads: spreadBeliefs(space, p, pr),
    moves: moveBeliefs(space, p, pr, f, then, pub),
    choiceBroken,
    megaAbilityOf: Object.fromEntries(space.formes.filter(fm => fm.megaAbility).map(fm => [fm.species, fm.megaAbility!])),
    ...(then ? {then} : {}),
    ...(pub ? {pub} : {}),
  };
}

/**
 * The belief taken to be one of these formes (the board's Mega X or Y counted, of a Charizard that hasn't Mega Evolved
 * yet): its posterior and prior kept there, and what's shown of it worked out from them. As it is where none of it's
 * left (evidence has ruled them out).
 */
export function assumingFormes(b: MonBelief, keep: (forme: string) => boolean): MonBelief {
  const {space} = b;
  const kept = space.formes.map(fm => keep(fm.species));
  const p = new Float64Array(space.n);
  const pr = new Float64Array(space.n);
  let mass = 0;
  let priorMass = 0;
  for (let h = 0; h < space.n; h++) {
    if (!kept[space.f[h]]) continue;
    p[h] = b.post[h];
    pr[h] = b.prior[h];
    mass += p[h];
    priorMass += pr[h];
  }
  if (!(mass > 1e-12) || !(priorMass > 0)) return b;
  normalizeInPlace(p);
  normalizeInPlace(pr);
  return summarize(b.slot, space, p, pr, b.facts, b.choiceBroken, b.tera, b.then, b.pub);
}

export {defaultCondition};
