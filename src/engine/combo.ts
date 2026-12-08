/**
 * Trick Room's counter before it goes up (the "Watch for" banner, from team preview): two of yours that KO its setter
 * on the turn they lead against it. Trick Room moves last (−7), so every attack of that turn lands first, and it comes
 * down to whether the two hits together take all its HP, as its item and ability let them: a Focus Sash or Sturdy
 * holds against one hit, a Sitrus or Oran Berry heals between them, a resist berry softens only the first of its type,
 * Disguise takes the first whole (an eighth of its HP); misses counted, Bright Powder's too. (Weakness Policy raises its
 * holder's Attack and Sp. Atk, nothing that softens the second hit: 7 Dec, it had been taken to raise its defences.)
 *
 * Then what its partner does about it: Fake Out on one of yours (not one immune to it, nor one whose own Fake Out goes
 * first), Follow Me, Rage Powder or Ally Switch taking your single-target hits (not a spread move, nor one of Stalwart,
 * Propeller Tail or Snipe Shot), Wide Guard against your spread moves, Quick Guard against your priority, After You
 * putting Trick Room up straight after it (only yours that move before it land first). Its Armor Tail, Queenly Majesty
 * or Dazzling stop your priority moves, its Lightning Rod or Storm Drain your Electric or Water ones; its entry ability
 * (Intimidate, weather, terrain) is there before anyone moves. It's taken to do whichever of those it has that leaves
 * you least, as likely as it has it. One of yours may Fake Out the partner first instead, the other hitting the setter
 * alone.
 *
 * Every two of yours, beside each of their other five: the banner weighs them by how often each leads beside it.
 */
import {isDamagingMove, move as dexMove, toID, type Gen} from '../data/dex';
import type {FormatData} from '../data/format';
import {SEEDS} from './abilities';
import {initialSnapshot} from './battle';
import {finalSpeed, heldItem, makeField, makePokemon, movePriority} from './calc';
import {pairKey, TR_SETTER_MIN} from './comboKey';
import {assuming, stateCtx} from './ctx';
import {berryApplies, mySpec} from './likelihood';
import {DAMAGE_NOT_FROM_STATS, moveFx} from './moves';
import type {DistEntry, MonBelief} from './posterior';
import {predictionSnapshot, rollMemo, rollsByView, speedProfile, type RollMemo, type TurnOf, type ViewHit, type ViewRolls} from './predict';
import {OTHER_ITEM} from './prior';
import {applyEntryAbilities, grounded, targetNow, typesOf, type StateCtx} from './state';
import type {Battle, MonRef, Snapshot} from './types';

export {pairKey, TR_SETTER_MIN};

/** What a setter's partner does on the turn to keep it standing, or to put Trick Room up before your hits. */
export const DISRUPTIONS = ['Fake Out', 'Follow Me', 'Rage Powder', 'Ally Switch', 'Wide Guard', 'Quick Guard', 'After You'] as const;
export type Disruption = (typeof DISRUPTIONS)[number];

/** Each one's priority: where it goes among yours. */
const PRIORITY: Record<Disruption, number> = {
  'Fake Out': 3, 'Follow Me': 2, 'Rage Powder': 2, 'Ally Switch': 2, 'Wide Guard': 3, 'Quick Guard': 3, 'After You': 0,
};

/** A partner is taken to have one from this share of its sets (or seen). */
const DISRUPTION_MIN = 0.05;

/**
 * Attacks that fail on the turn: against a Pokémon using a status move, Trick Room (Sucker Punch, Thunderclap) or one
 * that isn't a priority move (Upper Hand); and those that need what the first turn hasn't got: Focus Punch (a hit
 * before it stops it), Belch (a berry eaten), Dream Eater (a sleeping target), Last Resort, Shell Trap, Steel Roller
 * (a terrain to end), Fling.
 */
const NO_GO = new Set(['suckerpunch', 'thunderclap', 'upperhand', 'focuspunch', 'belch', 'dreameater', 'lastresort', 'shelltrap', 'steelroller', 'fling']);

/** Two-turn moves the weather fires at once (there's no Power Herb in Champions): Solar Beam and Blade in sun, Electro Shot in rain. */
export const FIRES_IN: Record<string, string> = {solarbeam: 'Sun', solarblade: 'Sun', electroshot: 'Rain'};
/** Moves rain makes sure (and sun makes 50%: Thunder, Hurricane). */
const SURE_IN_RAIN = new Set(['thunder', 'hurricane', 'bleakwindstorm', 'wildboltstorm', 'sandsearstorm']);

/** Abilities that keep priority moves off their holder and its partner. */
const SHIELDS = ['Armor Tail', 'Queenly Majesty', 'Dazzling'];
/** Abilities that draw single-target moves of a type to their holder. */
const DRAWS: Record<string, string> = {'Lightning Rod': 'Electric', 'Storm Drain': 'Water'};
/** A seed's stat, raised once its terrain is up. */
export const SEED_STAT: Record<string, 'def' | 'spd'> = {'Electric Seed': 'def', 'Grassy Seed': 'def', 'Psychic Seed': 'spd', 'Misty Seed': 'spd'};

/** What one of its partner's moves leaves you, as likely as it has the move. `on`: the one of yours its Fake Out goes for. */
export interface Threat {
  move: Disruption;
  p: number;
  ko: number;
  on?: number;
}

/** Your best plan with two of yours against a setter and one partner of its. */
export interface ComboPlan {
  mine: [number, number];
  /** Each one's move, at their setter; `atPartner`'s is Fake Out at its partner instead. */
  moves: [string, string];
  atPartner?: number;
  /** The chance they KO it before Trick Room goes up, its partner doing nothing about it (misses counted). */
  free: number;
  /** The same, counting its partner's moves: the one it has that leaves you least, as likely as it has it. */
  ko: number;
  /** Of its partner's moves, the one that costs you most. */
  threat?: Threat;
}

/** Plans by two of yours ("a,b", the lower slot first: pairKey). */
export type PairPlans = Record<string, ComboPlan>;

/** What's kept across calls on one setter: the calcs, and the KO chances of hits as their turns make them. */
export interface ComboMemo {
  rolls: RollMemo;
  ko: Map<string, number>;
  speeds: Map<string, [number, number][]>;
}
export const comboMemo = (): ComboMemo => ({rolls: rollMemo(), ko: new Map(), speeds: new Map()});

const likeliest = (xs: readonly DistEntry[]) => xs.filter(x => x.name !== OTHER_ITEM).reduce<DistEntry | null>((a, x) => (!a || x.p > a.p ? x : a), null)?.name ?? '';

/** The accuracy a move hits with, from its user's ability and item and the weather (the target's Bright Powder aside). */
export function accuracyOf(move: string, ability: string | undefined, item: string | undefined, weather: string | undefined, physical: boolean): number {
  const id = toID(move);
  const fx = moveFx(move);
  if (fx.nm || ability === 'No Guard') return 1;
  if ((weather === 'Rain' && SURE_IN_RAIN.has(id)) || (weather === 'Snow' && id === 'blizzard')) return 1;
  let acc = (fx.ac ?? 100) / 100;
  if (weather === 'Sun' && (id === 'thunder' || id === 'hurricane')) acc = 0.5;
  if (ability === 'Compound Eyes') acc *= 5325 / 4096;
  if (ability === 'Hustle' && physical) acc *= 3277 / 4096;
  if (ability === 'Victory Star') acc *= 4506 / 4096;
  if (item === 'Wide Lens') acc *= 4505 / 4096;
  return Math.min(1, acc);
}

/** A damage distribution's tail: P(damage ≥ x), by binary search over its sorted rolls. */
const tails = new WeakMap<Map<number, number>, {d: number[]; t: number[]}>();
function atLeast(dist: Map<number, number>, hp: number): number {
  let tail = tails.get(dist);
  if (!tail) {
    const d = [...dist.keys()].sort((x, y) => x - y);
    const t = new Array<number>(d.length);
    let c = 0;
    for (let i = d.length - 1; i >= 0; i--) t[i] = c += dist.get(d[i])!;
    tails.set(dist, (tail = {d, t}));
  }
  const {d, t} = tail;
  let lo = 0;
  let hi = d.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (d[mid] >= hp) hi = mid;
    else lo = mid + 1;
  }
  return lo < d.length ? t[lo] : 0;
}

/** One hit alone KOs it from full HP: not through a Focus Sash or Sturdy (one hit), nor Disguise (it takes the hit). */
export function oneKO(v: ViewRolls, h: ViewHit): number {
  if (h.eff === 0 || (v.ability === 'Disguise' && !h.breaks)) return 0;
  if (h.once && (v.item === 'Focus Sash' || (v.ability === 'Sturdy' && !h.breaks))) return 0;
  return atLeast(h.dist, v.maxHP) * (v.item === 'Focus Band' ? 0.9 : 1);
}

/** Two hits, `first` then `second`, KO it from full HP, with what comes between them. */
export function twoKO(v: ViewRolls, first: ViewHit, second: ViewHit): number {
  const max = v.maxHP;
  let ko = 0;
  for (const [d1, p1] of first.dist) {
    let w = p1;
    let hp = max;
    let item = v.item;
    let disguise = v.ability === 'Disguise' && !first.breaks;
    let next = second.dist;
    if (first.eff > 0 && d1 > 0 && disguise) {
      // Disguise takes the hit: an eighth of its HP, and it's gone.
      hp -= Math.floor(max / 8);
      disguise = false;
    } else if (d1 >= hp) {
      if (first.once && item === 'Focus Sash') [hp, item] = [1, ''];
      else if (first.once && v.ability === 'Sturdy' && !first.breaks) hp = 1;
      else if (item === 'Focus Band') {
        ko += 0.9 * w;
        w *= 0.1;
        hp = 1;
      } else {
        ko += w;
        continue;
      }
    } else hp -= d1;
    // Between the hits: a berry that heals at half, a resist berry used.
    if (item === 'Sitrus Berry' && hp <= max / 2) [hp, item] = [hp + Math.floor(max / 4), ''];
    else if (item === 'Oran Berry' && hp <= max / 2) [hp, item] = [hp + 10, ''];
    if (d1 > 0 && berryApplies(item, first.type, first.eff)) {
      if (berryApplies(item, second.type, second.eff)) next = second.without();
      item = '';
    }
    if (second.eff === 0 || (disguise && !second.breaks)) continue;
    if (hp === max && second.once && (item === 'Focus Sash' || (v.ability === 'Sturdy' && !second.breaks))) continue;
    ko += w * atLeast(next, hp) * (item === 'Focus Band' ? 0.9 : 1);
  }
  return ko;
}

/** One of yours' attacks at the setter, as the plans weigh it. */
interface Hit {
  /** Its index in the attacks rolled. */
  k: number;
  /** Which of your two: 0 the first, 1 the second. */
  who: 0 | 1;
  pr: number;
  spread: boolean;
  /** It goes for the setter whatever draws it away (Stalwart, Propeller Tail, Snipe Shot). */
  tracks: boolean;
  /** Rage Powder can't draw it: a Grass-type user, or Overcoat. */
  rageProof: boolean;
  acc: number;
  /** Never misses: Bright Powder doesn't change it. */
  sure: boolean;
}

/**
 * The turn as two of yours and their setter and partner lead it, for each ability and item of the setter's: everyone's
 * entry ability in Speed order (the partner's the one it's taken to have), then the Megas (predictionSnapshot), then the
 * setter's seed if its terrain is up. Turns that come out the same are one.
 */
function leadTurn(
  ctx: StateCtx, gen: Gen, fmt: FormatData, battle: Battle, beliefs: readonly (MonBelief | null)[], base: Snapshot, order: MonRef[],
  S: MonBelief, setter: number,
): TurnOf {
  const memo = new Map<string, Snapshot>();
  const alike = new Map<string, Snapshot>();
  return (ability, item) => {
    // Of its items, only a seed changes the turn (the calcs have the others).
    const seed = SEED_STAT[item] ? item : '';
    const k = `${ability}|${seed}`;
    let s = memo.get(k);
    if (!s) {
      const entered = applyEntryAbilities(assuming(ctx, setter, ability, seed), base, order);
      const made = predictionSnapshot(gen, battle, entered, S, true, [], {fmt, others: beliefs as (MonBelief | null)[]}).snap;
      const c = made.mons[`opp${setter}`];
      if (seed && c && made.field.terrain && SEEDS[made.field.terrain] === seed) {
        const stat = SEED_STAT[seed];
        made.mons[`opp${setter}`] = {...c, boosts: {...c.boosts, [stat]: Math.min(6, (c.boosts[stat] ?? 0) + 1)}, itemGone: true};
      }
      const print = JSON.stringify(made);
      s = alike.get(print) ?? made;
      alike.set(print, s);
      memo.set(k, s);
    }
    return s;
  };
}

/**
 * Every two of yours against their `setter` leading beside `partner`: the best plan each has to KO it before Trick
 * Room goes up (the moves, at it or one Fake Out at the partner), its chance with the partner doing nothing about it
 * and counting what the partner may do, and the partner's move that costs most. `memo`: kept across calls on one
 * setter (its other partners), as the worker does.
 */
export function counterSetter(
  fmt: FormatData, gen: Gen, battle: Battle, beliefs: readonly (MonBelief | null)[], setter: number, partner: number, memo: ComboMemo = comboMemo(),
): PairPlans {
  const plans: PairPlans = {};
  const S = beliefs[setter];
  const P = beliefs[partner];
  const team = battle.myTeam;
  if (!S || !P || setter === partner || fmt.gameType !== 'doubles' || team.length < 2) return plans;
  const others = beliefs as (MonBelief | null)[];
  const pAbility = likeliest(P.abilities);
  const sAbility = likeliest(S.abilities);
  const sItem = likeliest(S.items);
  // The partner taken to have its likeliest ability, for certain: its entry ability goes off, and it shields or draws.
  const ctx = assuming(stateCtx(fmt, gen, battle, others), partner, pAbility, '');
  const disrupts = DISRUPTIONS.map(move => {
    const m = P.moves.find(x => x.name === move);
    return {move, p: m ? (m.revealed ? 1 : m.p) : 0};
  }).filter(d => d.p >= DISRUPTION_MIN);
  const fresh = initialSnapshot(fmt, team, battle.oppPreview.length);
  const leadOf = (a: number, b: number): Snapshot => ({...fresh, active: {me: [a, b], opp: [setter, partner]}});
  // Their Speeds, for the order entry abilities go off in.
  const sSpeed = speedProfile(fmt, gen, battle, S, leadOf(0, 1)).mode;
  const pSpeed = speedProfile(fmt, gen, battle, P, leadOf(0, 1)).mode;
  // The setter as the plans take it: Mega Evolving where it can (its condition), and as which Mega.
  const counted = predictionSnapshot(gen, battle, leadOf(0, 1), S, true, [], {fmt, others});
  const view = counted.belief ?? S;
  const sCond = counted.snap.mons[`opp${setter}`];
  const theirShield = SHIELDS.includes(pAbility) || SHIELDS.includes(sAbility);
  const drawn = DRAWS[pAbility];

  for (let a = 0; a < team.length; a++) {
    for (let b = a + 1; b < team.length; b++) {
      const mine: [number, number] = [a, b];
      const base = leadOf(a, b);
      const speedIn = (slot: number, s: Snapshot) => {
        const c = s.mons[`me${slot}`];
        return finalSpeed(gen, makePokemon(gen, mySpec(gen, fmt, team[slot], c), c), makeField(fmt.gameType, s.field, 'me'));
      };
      const order: MonRef[] = ([
        [{side: 'me', slot: a}, speedIn(a, base)], [{side: 'me', slot: b}, speedIn(b, base)],
        [{side: 'opp', slot: setter}, sSpeed], [{side: 'opp', slot: partner}, pSpeed],
      ] as [MonRef, number][]).sort((x, y) => y[1] - x[1]).map(([r]) => r);
      const turn = leadTurn(ctx, gen, fmt, battle, beliefs, base, order, S, setter);
      const main = turn(sAbility, sItem);
      const abilityOf = (slot: number) => mySpec(gen, fmt, team[slot], main.mons[`me${slot}`]).ability ?? '';
      const spe = mine.map(slot => speedIn(slot, main));

      const attacks: {slot: number; move: string; hits?: number}[] = [];
      for (const slot of mine) {
        for (const move of team[slot].moves) {
          const id = toID(move);
          if (!isDamagingMove(gen, move) || DAMAGE_NOT_FROM_STATS.has(id) || NO_GO.has(id)) continue;
          if (moveFx(move).chg && FIRES_IN[id] !== main.field.weather) continue;
          // Dragon Darts with two to go at: a dart at each.
          attacks.push({slot, move, ...(id === 'dragondarts' ? {hits: 1} : {})});
        }
      }
      const sigs: string[] = [];
      const views = rollsByView(fmt, gen, battle, view, attacks, sCond, turn, memo.rolls, sigs);
      const total = views.reduce((t, v) => t + v.w, 0) || 1;

      const hits: Hit[] = [];
      attacks.forEach(({slot, move}, k) => {
        const who: 0 | 1 = slot === a ? 0 : 1;
        const ability = abilityOf(slot);
        const pr = movePriority(gen, move, ability, true, main.field);
        const target = targetNow(ctx, main, {side: 'me', slot}, move);
        const spread = target === 'allAdjacentFoes' || target === 'allAdjacent';
        const tracks = ability === 'Stalwart' || ability === 'Propeller Tail' || toID(move) === 'snipeshot';
        const type = views[0]?.hits[k].type ?? dexMove(gen, move)?.type;
        // Its partner's shield stops priority moves; its Lightning Rod or Storm Drain takes the type, whatever it does.
        if (theirShield && pr > 0) return;
        if (drawn && type === drawn && !spread && !tracks) return;
        const types = typesOf(ctx, main, {side: 'me', slot});
        const physical = dexMove(gen, move)?.category === 'Physical';
        hits.push({
          k, who, pr, spread, tracks, rageProof: types.includes('Grass') || ability === 'Overcoat',
          acc: accuracyOf(move, ability, heldItem(main.mons[`me${slot}`], team[slot].item), main.field.weather, physical), sure: !!moveFx(move).nm,
        });
      });

      // The KO chance of the hits that land on it, misses counted.
      const koOf = (hs: Hit[]): number => {
        if (!hs.length) return 0;
        let [x, y] = hs;
        // The first to go: the higher priority, then the faster (a Speed tie either way).
        if (y && (y.pr > x.pr || (y.pr === x.pr && spe[y.who] > spe[x.who]))) [x, y] = [y, x];
        const tie = !!y && y.pr === x.pr && spe[0] === spe[1];
        const key = y ? `${sigs[x.k]}@${x.acc}|${sigs[y.k]}@${y.acc}|${tie}` : `${sigs[x.k]}@${x.acc}`;
        let ko = memo.ko.get(key);
        if (ko === undefined) {
          ko = 0;
          for (const v of views) {
            const dim = (h: Hit) => h.acc * (!h.sure && v.item === 'Bright Powder' ? 0.9 : 1);
            const hx = v.hits[x.k];
            if (!y) {
              ko += v.w * dim(x) * oneKO(v, hx);
              continue;
            }
            const hy = v.hits[y.k];
            const both = tie ? (twoKO(v, hx, hy) + twoKO(v, hy, hx)) / 2 : twoKO(v, hx, hy);
            const ax = dim(x);
            const ay = dim(y);
            ko += v.w * (ax * ay * both + ax * (1 - ay) * oneKO(v, hx) + (1 - ax) * ay * oneKO(v, hy));
          }
          ko /= total;
          memo.ko.set(key, ko);
        }
        return ko;
      };

      // The partner's Speeds, as likely as each is (against yours, for who goes first in a priority bracket).
      const pKey = `${partner}|${JSON.stringify([main.mons[`opp${partner}`], main.field])}`;
      let pSpeeds = memo.speeds.get(pKey);
      if (!pSpeeds) memo.speeds.set(pKey, (pSpeeds = speedProfile(fmt, gen, battle, P, main).dist));
      const myShield = mine.some(slot => SHIELDS.includes(abilityOf(slot)));
      const pScrappy = pAbility === 'Scrappy' || pAbility === "Mind's Eye";
      /** Its partner's Fake Out can't flinch it. */
      const flinchProof = mine.map(slot => {
        const ab = abilityOf(slot);
        return ab === 'Inner Focus' || ab === 'Shield Dust' || myShield || (!pScrappy && typesOf(ctx, main, {side: 'me', slot}).includes('Ghost'))
          || (main.field.terrain === 'Psychic' && grounded(ctx, main, {side: 'me', slot}));
      });
      const pRef = {side: 'opp' as const, slot: partner};
      /** Its Fake Out can flinch the partner. */
      const fakesOut = mine.map(slot => {
        const ab = abilityOf(slot);
        return team[slot].moves.some(m => toID(m) === 'fakeout') && !theirShield && pAbility !== 'Inner Focus' && pAbility !== 'Shield Dust'
          && (ab === 'Scrappy' || ab === "Mind's Eye" || !typesOf(ctx, main, pRef).includes('Ghost'))
          && !(main.field.terrain === 'Psychic' && grounded(ctx, main, pRef));
      });

      /** The plan's chances: free, and its partner taken to do what leaves you least of what it has. */
      const weigh = (hs: Hit[], foBy: 0 | 1 | null) => {
        const free = koOf(hs);
        const outcomes: Threat[] = [];
        // Yours Fakes Out its partner before its move goes (its own Fake Out or Wide Guard: the faster first).
        const first = (pr: number, s: number) => foBy !== null && (pr < 3 || spe[foBy] > s);
        for (const d of disrupts) {
          const pr = PRIORITY[d.move];
          if (d.move === 'Fake Out') {
            let best: {ko: number; on: number} | null = null;
            for (const t of [0, 1] as const) {
              if (flinchProof[t]) continue;
              let ko = 0;
              for (const [s, p] of pSpeeds) {
                if (first(pr, s)) ko += p * free;
                // Its Fake Out comes before the one it goes for moves, unless that one's own Fake Out is faster.
                else ko += p * koOf(hs.filter(h => h.who !== t || (h.pr >= 3 && spe[t] > s)));
              }
              if (!best || ko < best.ko) best = {ko, on: mine[t]};
            }
            if (best) outcomes.push({move: d.move, p: d.p, ko: best.ko, on: best.on});
            continue;
          }
          let ko = 0;
          for (const [s, p] of pSpeeds) {
            if (first(pr, s)) {
              ko += p * free;
              continue;
            }
            // Yours that move before it.
            const before = (h: Hit) => h.pr > pr || (h.pr === pr && spe[h.who] > s);
            const lands = hs.filter(h => {
              switch (d.move) {
                case 'Follow Me':
                case 'Ally Switch': return h.spread || h.tracks || before(h);
                case 'Rage Powder': return h.spread || h.tracks || h.rageProof || before(h);
                case 'Wide Guard': return !h.spread || before(h);
                case 'Quick Guard': return h.pr <= 0 || before(h);
                case 'After You': return before(h);
                default: return true;
              }
            });
            ko += p * koOf(lands);
          }
          outcomes.push({move: d.move, p: d.p, ko});
        }
        // It does the worst of those it has for you: the worst first, if it has it; else the next…
        let ko = 0;
        let none = 1;
        let threat: Threat | undefined;
        let lost = 0;
        for (const o of outcomes.filter(o => o.ko < free - 1e-9).sort((x, y) => x.ko - y.ko)) {
          const w = none * o.p;
          ko += w * o.ko;
          if (w * (free - o.ko) > lost) [lost, threat] = [w * (free - o.ko), o];
          none *= 1 - o.p;
        }
        ko += none * free;
        return {free, ko, threat};
      };

      const pick: {plan?: ComboPlan} = {};
      const consider = (hs: Hit[], foBy: 0 | 1 | null) => {
        const r = weigh(hs, foBy);
        const was = pick.plan;
        if (was && (r.ko < was.ko - 1e-9 || (r.ko < was.ko + 1e-9 && r.free <= was.free))) return;
        // The other's move where it doesn't hit the setter: Fake Out at the partner, or none ('').
        const moveOf = (who: 0 | 1) => (foBy === who ? 'Fake Out' : attacks[hs.find(h => h.who === who)?.k ?? -1]?.move ?? '');
        pick.plan = {
          mine, moves: [moveOf(0), moveOf(1)], ...(foBy !== null ? {atPartner: mine[foBy]} : {}), free: r.free, ko: r.ko,
          ...(r.threat ? {threat: r.threat} : {}),
        };
      };
      const of = (who: 0 | 1) => hits.filter(h => h.who === who);
      for (const x of of(0)) for (const y of of(1)) consider([x, y], null);
      for (const who of [0, 1] as const) {
        for (const h of of(who)) consider([h], null);
        const other: 0 | 1 = who === 0 ? 1 : 0;
        if (fakesOut[other]) for (const h of of(who)) consider([h], other);
      }
      if (pick.plan) plans[pairKey(a, b)] = pick.plan;
    }
  }
  return plans;
}

/** Theirs that set Trick Room: on TR_SETTER_MIN of their sets, or seen. */
export function settersOf(beliefs: readonly ({moves: MonBelief['moves']} | null)[]): number[] {
  return beliefs.flatMap((b, slot) => {
    const tr = b?.moves.find(m => m.name === 'Trick Room');
    return tr && (tr.revealed || tr.p >= TR_SETTER_MIN) && tr.p > 0 ? [slot] : [];
  });
}
