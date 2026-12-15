/**
 * Builds the prior hypothesis space for one opponent Pokémon from usage stats.
 *
 * A hypothesis is (forme, spread, item, ability). Formes matter because team
 * preview only shows the base species: a "Charizard" is usually Mega Y, rarely
 * Mega X, almost never a plain Charizard. Spreads are the most common ones from
 * the stats plus sampled "tail" spreads and a few generic templates so unusual
 * builds are never assigned zero probability.
 */
import {
  alignmentFit, computeStats, evBudget, evCap, isStatusMove, natureMods, species as dexSpecies, toID, usesStatPoints, type Gen,
} from '../data/dex';
import type {FormatData, SheetSpecies, SpeciesStats} from '../data/format';
import LEGAL_ABILITIES from '../data/abilities.gen.json';
import {buildMoveModel, fitToItems, moveItemFactor, type MoveModel} from './moveset';
import {hashString, mulberry32, sampleIndex} from './rng';

export const OTHER_ITEM = '(other)';
export const NO_ITEM = '(none)';

export interface Spread {
  nature: string;
  evs: number[];
}

export interface FormeSpace {
  /** Battle forme, e.g. Charizard-Mega-Y. */
  species: string;
  /** Species before Mega Evolution, if this is a Mega forme. */
  preMega?: string;
  /** A Mega's own ability (there is exactly one per Mega), in effect once it evolves. */
  megaAbility?: string;
  prior: number;
  items: string[];
  itemP: number[];
  /** The ability it enters battle with: for a Mega forme, the pre-Mega one (the uncertain part). */
  abilities: string[];
  abilityP: number[];
  spreads: Spread[];
  spreadP: number[];
  /**
   * P(spread, item), spreads × items, where they go together (a Choice Scarf with Speed; natures and items as the team
   * sheets pair them): its sums are `spreadP` and `itemP`. None: independent.
   */
  joint?: Float64Array;
  /** 'head' from stats, 'tail' sampled from per-stat marginals, 'generic' template, 'published' a published team's. */
  spreadKind: ('head' | 'tail' | 'generic' | 'published')[];
  /** Per spread, stats of the battle forme. */
  stats: number[][];
  /** Per spread, stats before Mega Evolution. */
  preStats?: number[][];
  moves: MoveModel;
  tera?: [string, number][];
  fromStats: boolean;
}

export interface MonSpace {
  /** Stable identity, used to cache likelihoods computed against this space. */
  key: string;
  preview: string;
  formes: FormeSpace[];
  n: number;
  f: Uint8Array;
  s: Uint16Array;
  i: Uint8Array;
  a: Uint8Array;
  logPrior: Float64Array;
}

export interface SpaceExtras {
  items: string[];
  abilities: string[];
  moves: string[];
  /** Formes it was shown in: one the format's data doesn't list (a new Mega) is there all the same. */
  formes?: string[];
  /** Spreads a published team gives it (stat points, from a paste): there, however rare in the data. */
  spreads?: Spread[];
}

const TAIL_SAMPLES = 96;
/** No tail spread weighs more than this many times its even share of the tail, nor less than its inverse. */
const TAIL_CLIP = 8;
const GENERIC_MASS = 0.02;
/** A published spread's own share, where the data's spreads haven't it: next to none (the published sets' lean gives it weight). */
const PUBLISHED_MASS = 1e-4;
const MIN_TAIL_MASS = 0.04;
const MAX_ITEMS = 24;
/** A terrain seed goes off in its terrain: what sets it, by ability or by move. */
const SEEDS: Record<string, {ability: string; move: string}> = {
  'Psychic Seed': {ability: 'Psychic Surge', move: 'Psychic Terrain'},
  'Grassy Seed': {ability: 'Grassy Surge', move: 'Grassy Terrain'},
  'Electric Seed': {ability: 'Electric Surge', move: 'Electric Terrain'},
  'Misty Seed': {ability: 'Misty Surge', move: 'Misty Terrain'},
};
/** A seed with no setter of its terrain on its own team (only the opponent's terrain to go off in): this share of its usage. */
const SEED_ALONE = 0.05;
/** Most a seed gets even beside its terrain's setter. */
const SEED_MAX = 0.85;
/** At most this much for all seeds together. */
const SEEDS_MAX = 0.95;
/** Abilities that do something only beside a certain teammate: Tatsugiri's Commander, with a Dondozo to go into. */
const PARTNER_ABILITIES: Record<string, string> = {Commander: 'Dondozo'};
/** The team sheets' say against "no pairing" (natures and moves as common with each item as without): this many sets. */
const SHEET_PRIOR = 10;
/** Most a nature or move is tilted toward or away from an item by the sheets. */
const SHEET_TILT = 20;
/** A move's tilt for an item is taken from at least this many sets with it. */
const SHEET_MIN_ITEM = 10;

/**
 * How a spread goes with an item, beyond each being as common as the in-game data says (scaled out again: see
 * pairJoint). Choice Scarf is for going first: on a spread with no Speed in it, it's as good as never there (a Scarf
 * to Trick away on a Trick Room team aside: 1 in 200). With the team sheets, each item's natures: a Choice Scarf
 * Garchomp is Adamant more often than Garchomp is.
 */
function pairing(gen: Gen, sheet: SheetSpecies | undefined, spread: Spread, item: string): number {
  let w = 1;
  if (item === 'Choice Scarf') {
    const speed = Math.min(1, spread.evs[5] / (usesStatPoints(gen) ? 32 : 252) / 0.75);
    w *= natureMods(gen, spread.nature)[1] === 'spe' ? 0.002 : 0.005 + 0.995 * speed ** 2;
  }
  const it = sheet?.items.find(([name]) => name === item);
  const all = it && sheet!.natures.find(([n]) => n === spread.nature)?.[1];
  if (it && all) {
    const p = all / sheet!.n;
    const given = ((it[2].find(([n]) => n === spread.nature)?.[1] ?? 0) + SHEET_PRIOR * p) / (it[1] + SHEET_PRIOR);
    w *= Math.min(SHEET_TILT, Math.max(1 / SHEET_TILT, given / p));
  }
  return w;
}

/**
 * P(spread, item): the in-game shares of each (its spreads, its items) kept exactly, paired as `pairing` says, by
 * iterative proportional fitting. Row-major, spreads × items; none when nothing pairs (then they're independent).
 */
function pairJoint(gen: Gen, sheet: SheetSpecies | undefined, spreads: Spread[], spreadP: number[], items: string[], itemP: number[]) {
  const S = spreads.length;
  const I = items.length;
  if (I < 2 || (!sheet && !items.includes('Choice Scarf'))) return undefined;
  const J = new Float64Array(S * I);
  let paired = false;
  for (let s = 0; s < S; s++) {
    for (let i = 0; i < I; i++) {
      const w = pairing(gen, sheet, spreads[s], items[i]);
      if (w !== 1) paired = true;
      J[s * I + i] = spreadP[s] * itemP[i] * w;
    }
  }
  if (!paired) return undefined;
  // The spreads' shares needn't sum to 1 (nor did their product with the items'): the items' are taken to the same sum.
  const total = spreadP.reduce((a, b) => a + b, 0);
  const itemT = itemP.map(p => p * total);
  for (let iter = 0; iter < 500; iter++) {
    let off = 0;
    for (let s = 0; s < S; s++) {
      let r = 0;
      for (let i = 0; i < I; i++) r += J[s * I + i];
      if (r > 0) for (let i = 0; i < I; i++) J[s * I + i] *= spreadP[s] / r;
    }
    for (let i = 0; i < I; i++) {
      let c = 0;
      for (let s = 0; s < S; s++) c += J[s * I + i];
      off = Math.max(off, Math.abs(c - itemT[i]));
      if (c > 0) for (let s = 0; s < S; s++) J[s * I + i] *= itemT[i] / c;
    }
    if (off < 1e-9) break;
  }
  return J;
}

/**
 * Per item the team sheets have enough of, how much more (or less) likely each move is with it than without: the odds
 * of it on that item's sets against all of them, shrunk toward no difference. The rules of moveItemFactor (an Assault
 * Vest has no status moves, a Choice item next to none) stand where they say anything; a move the sheets never have
 * is left alone.
 */
function sheetMoveFactors(model: MoveModel, sheet: SheetSpecies, items: string[]): Map<string, Float64Array> {
  const out = new Map<string, Float64Array>();
  const all = new Map<string, number>(sheet.moves.map(([m, n]) => [toID(m), n]));
  for (const [item, n, , moves] of sheet.items) {
    if (n < SHEET_MIN_ITEM || !items.includes(item)) continue;
    const got = new Map<string, number>(moves.map(([m, k]) => [toID(m), k]));
    out.set(item, Float64Array.from(model.ids, (id, m) => {
      const rule = moveItemFactor(item, id, model.status[m]);
      const seen = all.get(id);
      if (rule !== 1 || !seen) return rule;
      const q = Math.min(seen / sheet.n, 0.98);
      const qi = Math.min(((got.get(id) ?? 0) + SHEET_PRIOR * q) / (n + SHEET_PRIOR), 0.98);
      return Math.min(SHEET_TILT, Math.max(1 / SHEET_TILT, (qi / (1 - qi)) / (q / (1 - q))));
    }));
  }
  return out;
}

/** One of those with no such teammate on its team: this share of its usage. */
const PARTNER_ALONE = 0.02;
/** Most one gets even beside its teammate (a Storm Drain Tatsugiri beside a Dondozo isn't unheard of). */
const PARTNER_MAX = 0.95;

/**
 * Generic spreads in Stat Point units; scaled to EVs for other gens. Each bulky one with a Speed-lowering nature too, for
 * slow teams (Trick Room, Perish Song): without those on the balanced ones, an Iron Ball was all that explained a bulky
 * Rillaboom moving last, at 100% (15 Dec).
 */
const TEMPLATES: [number[], string[]][] = [
  [[2, 32, 0, 0, 0, 32], ['Jolly', 'Adamant']],
  [[2, 0, 0, 32, 0, 32], ['Timid', 'Modest']],
  [[32, 32, 2, 0, 0, 0], ['Adamant', 'Brave']],
  [[32, 0, 2, 32, 0, 0], ['Modest', 'Quiet']],
  [[32, 0, 32, 0, 2, 0], ['Bold', 'Impish', 'Relaxed']],
  [[32, 0, 2, 0, 32, 0], ['Calm', 'Careful', 'Sassy']],
  [[32, 16, 9, 0, 9, 0], ['Adamant', 'Careful', 'Impish', 'Brave']],
  [[32, 0, 9, 16, 9, 0], ['Modest', 'Calm', 'Bold', 'Quiet']],
  [[32, 0, 16, 0, 16, 2], ['Bold', 'Calm', 'Hardy']],
  [[32, 0, 17, 0, 17, 0], ['Relaxed', 'Sassy']],
];

function templateEvs(gen: Gen, sp: number[]) {
  return usesStatPoints(gen) ? sp : sp.map(v => Math.min(252, v * 8));
}

const formatItemCache = new WeakMap<FormatData, [string, number][]>();
/** Usage-weighted item distribution across the whole format: fallback for unseen species. */
function formatItemPrior(fmt: FormatData, gen: Gen): [string, number][] {
  let out = formatItemCache.get(fmt);
  if (!out) {
    const acc = new Map<string, number>();
    for (const sd of Object.values(fmt.species)) {
      for (const [item, p] of sd.items) {
        const rec = gen.items.get(toID(item));
        if (!rec?.megaStone) acc.set(item, (acc.get(item) ?? 0) + p * sd.usage);
      }
    }
    const total = [...acc.values()].reduce((a, b) => a + b, 0) || 1;
    out = [...acc.entries()].map(([k, v]) => [k, v / total] as [string, number])
      .sort((a, b) => b[1] - a[1]).slice(0, MAX_ITEMS);
    formatItemCache.set(fmt, out);
  }
  return out;
}

function normalized(list: [string, number][]): [string[], number[]] {
  const total = list.reduce((s, [, p]) => s + p, 0) || 1;
  return [list.map(([n]) => n), list.map(([, p]) => p / total)];
}

/** Makes each of `extras` possible, with at least `extraMass` (before normalizing). */
function withExtras(list: [string, number][], extras: string[], extraMass: number): [string, number][] {
  const out = list.map(([n, p]) => [n, p] as [string, number]);
  const at = new Map(out.map(([n], i) => [toID(n), i]));
  for (const e of extras) {
    const i = at.get(toID(e));
    if (i === undefined) {
      at.set(toID(e), out.length);
      out.push([e, extraMass]);
    } else if (out[i][1] < extraMass) {
      out[i][1] = extraMass;
    }
  }
  return out;
}

function sampleTail(gen: Gen, sd: SpeciesStats, seed: string, count: number): Spread[] {
  const rng = mulberry32(hashString(seed));
  const cap = evCap(gen);
  const budget = evBudget(gen);
  const natW = sd.natures.map(([, p]) => p);
  const natT = natW.reduce((a, b) => a + b, 0);
  const statW = sd.statMarginals.map(m => m.map(([, p]) => p));
  const statT = statW.map(w => w.reduce((a, b) => a + b, 0));
  const out: Spread[] = [];
  for (let tries = 0; out.length < count && tries < count * 30; tries++) {
    if (!natT || statT.some(t => !t)) break;
    const evs = sd.statMarginals.map((m, i) => Math.min(cap, m[sampleIndex(statW[i], statT[i], rng())][0]));
    let left = budget - evs.reduce((a, b) => a + b, 0);
    if (left < 0) continue;
    // Real spreads spend the whole budget: leftover goes to HP, then to what's already invested.
    const order = [0, 1, 2, 3, 4, 5].sort((a, b) => (a === 0 ? -1 : b === 0 ? 1 : evs[b] - evs[a]));
    for (const i of order) {
      if (left <= 0) break;
      const add = Math.min(cap - evs[i], left);
      evs[i] += add;
      left -= add;
    }
    // Its alignment as the in-game shares say, as far as it fits the spread (no Jolly with no Speed).
    const fitW = natW.map((p, k) => p * alignmentFit(gen, sd.natures[k][0], evs));
    const fitT = fitW.reduce((x, y) => x + y, 0);
    const nature = sd.natures[fitT > 0 ? sampleIndex(fitW, fitT, rng()) : sampleIndex(natW, natT, rng())][0];
    out.push({nature, evs});
  }
  return out;
}

/**
 * Weights for the sampled tail, so that over all of it each stat keeps the in-game shares it was drawn from. Drawn stat by
 * stat, a spread over the budget is thrown away, and those are mostly the invested ones: a Dondozo with its HP and Defense
 * maxed has no room left for Speed. Unweighted, its tail had a third fewer fast spreads than its shares (9 Dec), and with
 * the points left over going to HP first, often more HP. Raked (iterative proportional fitting) over six bands of each stat.
 */
function tailWeights(gen: Gen, sd: SpeciesStats, tail: Spread[]): number[] {
  const n = tail.length;
  if (!n) return [];
  if (sd.statMarginals.length !== 6) return tail.map(() => 1 / n);
  const cap = evCap(gen);
  const band = (v: number) => (v >= cap ? 5 : v >= 0.75 * cap ? 4 : v >= 0.5 * cap ? 3 : v >= 0.25 * cap ? 2 : v >= cap / 16 ? 1 : 0);
  const targets = sd.statMarginals.map(m => {
    const t = [0, 0, 0, 0, 0, 0];
    for (const [v, p] of m) t[band(Math.min(cap, v))] += p;
    const total = t.reduce((a, b) => a + b, 0) || 1;
    return t.map(x => x / total);
  });
  let w = tail.map(() => 1 / n);
  for (let iter = 0; iter < 30; iter++) {
    for (let i = 0; i < 6; i++) {
      const has = [0, 0, 0, 0, 0, 0];
      tail.forEach((s, k) => (has[band(s.evs[i])] += w[k]));
      // A band no sample is in can't have its share: the others keep theirs, in proportion.
      const reached = targets[i].reduce((a, t, b) => a + (has[b] > 0 ? t : 0), 0) || 1;
      w = w.map((x, k) => {
        const b = band(tail[k].evs[i]);
        return Math.min(TAIL_CLIP / n, Math.max(1 / (TAIL_CLIP * n), (x * targets[i][b]) / reached / has[b]));
      });
      const total = w.reduce((a, b) => a + b, 0);
      w = w.map(x => x / total);
    }
  }
  return w;
}

function buildSpreads(gen: Gen, sd: SpeciesStats | undefined, seed: string, published: Spread[] = []) {
  const spreads: Spread[] = [];
  const probs: number[] = [];
  const kinds: FormeSpace['spreadKind'] = [];
  const index = new Map<string, number>();
  const add = (s: Spread, p: number, kind: FormeSpace['spreadKind'][number]) => {
    const key = `${s.nature}:${s.evs.join('/')}`;
    const at = index.get(key);
    if (at !== undefined) {
      probs[at] += p;
      return;
    }
    index.set(key, spreads.length);
    spreads.push(s);
    probs.push(p);
    kinds.push(kind);
  };

  const generic: Spread[] = [];
  for (const [sp, natures] of TEMPLATES) for (const nature of natures) generic.push({nature, evs: templateEvs(gen, sp)});

  if (!sd || !sd.spreads.length) {
    for (const s of generic) add(s, 1 / generic.length, 'generic');
    for (const s of published) add(s, PUBLISHED_MASS, 'published');
    return {spreads, probs, kinds};
  }
  const covered = Math.min(sd.spreadsCovered, 1);
  const tailMass = Math.max(1 - covered, MIN_TAIL_MASS);
  const headMass = 1 - tailMass - GENERIC_MASS;
  for (const [nature, evs, p] of sd.spreads) add({nature, evs}, (p / covered) * headMass, 'head');
  const tail = sampleTail(gen, sd, seed, TAIL_SAMPLES);
  const tailW = tailWeights(gen, sd, tail);
  tail.forEach((s, k) => add(s, tailMass * tailW[k], 'tail'));
  for (const s of generic) add(s, GENERIC_MASS / generic.length, 'generic');
  for (const s of published) add(s, PUBLISHED_MASS, 'published');
  return {spreads, probs, kinds};
}

/**
 * How likely each forme is: its share of the species as the in-game data has it (the Mega Stones
 * held). Not tilted by teammates: only Showdown splits teammates by forme, and Showdown players,
 * whose teams cost nothing to build, experiment far more than the Switch ladder does.
 */
function formePriors(fmt: FormatData, formes: string[]): number[] {
  const w = formes.map(f => fmt.species[f]?.weight ?? 1);
  const total = w.reduce((a, b) => a + b, 0) || 1;
  return w.map(x => x / total);
}

/** The Mega Stone that makes this Mega forme (Garchomp-Mega-Z: Garchompite Z). */
function stoneOf(gen: Gen, forme: string): string | undefined {
  for (const it of gen.items) {
    const megas = (it as {megaStone?: Record<string, string>}).megaStone;
    if (megas && Object.values(megas).includes(forme)) return it.name;
  }
  return undefined;
}

/** How likely a Pokémon (by preview name, over its formes) is to set the terrain a seed needs. */
function setsTerrain(fmt: FormatData, name: string, seed: string): number {
  const {ability, move} = SEEDS[seed];
  let total = 0;
  let weights = 0;
  for (const f of fmt.preview[name] ?? [name]) {
    const sd = fmt.species[f];
    if (!sd) continue;
    const pa = sd.abilities.find(([a]) => a === ability)?.[1] ?? 0;
    const pm = sd.moves.find(([m]) => m === move)?.[1] ?? 0;
    total += sd.weight * Math.min(1, pa + pm);
    weights += sd.weight;
  }
  return weights ? total / weights : 0;
}

/**
 * A terrain seed is worth holding only with that terrain's setter on the team: Sneasler's Psychic
 * Seed goes with an Indeedee, its Grassy Seed with a Rillaboom. The usage stats mix teams that have a
 * setter with teams that don't; how often its team has one (q) comes from its usual partners. With a
 * setter on this team the seed is as likely as among the teams that have one (its usage over q, as
 * far as SEED_MAX); without one, next to never. The other items share what's left as usual.
 */
function seedsForTeam(fmt: FormatData, forme: string, preview: string, teammates: string[], list: [string, number][]): [string, number][] {
  if (!list.some(([n]) => SEEDS[n])) return list;
  const [names, probs] = normalized(list);
  const sd = fmt.species[forme];
  const partners = sd?.partners?.length ? sd.partners : sd?.teammates ?? [];
  const seeds = new Map<string, number>();
  names.forEach((seed, k) => {
    if (!SEEDS[seed]) return;
    const m = probs[k];
    const self = setsTerrain(fmt, preview, seed);
    let usual = 1 - self;
    for (const [t, p] of partners) usual *= 1 - p * setsTerrain(fmt, t, seed);
    const q = Math.max(1 - usual, m / SEED_MAX, 0.02);
    let here = 1 - self;
    for (const t of teammates) here *= 1 - setsTerrain(fmt, t, seed);
    const withSetter = Math.min(SEED_MAX, (m * (1 - SEED_ALONE * (1 - q))) / q);
    seeds.set(seed, (1 - here) * withSetter + here * SEED_ALONE * m);
  });
  const total = [...seeds.values()].reduce((a, b) => a + b, 0);
  const scale = total > SEEDS_MAX ? SEEDS_MAX / total : 1;
  const rest = names.reduce((s, n, k) => s + (SEEDS[n] ? 0 : probs[k]), 0);
  const restScale = rest > 0 ? (1 - total * scale) / rest : 0;
  return names.map((n, k) => [n, SEEDS[n] ? seeds.get(n)! * scale : probs[k] * restScale]);
}

/**
 * An ability that does something only beside a certain teammate (Commander: a Dondozo for Tatsugiri to go into). Its
 * usage share mixes teams that have one with teams that don't (Commander on 44.7% of Droopy Tatsugiri the first day of
 * Regulation M-D, 69–89% by forme since), so as for terrain seeds: with that teammate in their six, as likely as on
 * the teams that have one (its share over how often its team has one, as far as PARTNER_MAX); without, next to never.
 * Its other abilities share what's left as they did.
 */
function abilitiesForTeam(fmt: FormatData, forme: string, teammates: string[], list: [string, number][]): [string, number][] {
  const [names, probs] = normalized(list);
  const i = names.findIndex(n => PARTNER_ABILITIES[n]);
  if (i < 0) return list;
  const partner = PARTNER_ABILITIES[names[i]];
  const m = probs[i];
  const sd = fmt.species[forme];
  const usual = (sd?.partners?.length ? sd.partners : sd?.teammates ?? []).find(([t]) => t === partner)?.[1] ?? 0;
  const q = Math.max(usual, m / PARTNER_MAX, 0.02);
  const p = teammates.includes(partner) ? Math.min(PARTNER_MAX, (m * (1 - PARTNER_ALONE * (1 - q))) / q) : PARTNER_ALONE * m;
  const rest = 1 - m;
  return names.map((n, k) => [n, k === i ? p : rest > 0 ? (probs[k] * (1 - p)) / rest : 0]);
}

const spaceCache = new Map<string, MonSpace>();

export function buildMonSpace(
  fmt: FormatData,
  gen: Gen,
  preview: string,
  teammates: string[],
  extras: SpaceExtras,
): MonSpace {
  const key = JSON.stringify([fmt.id, fmt.sources.official?.date, fmt.sources.structure.month, fmt.sources.sheets?.last, preview, [...teammates].sort(), extras]);
  const hit = spaceCache.get(key);
  if (hit) return hit;

  const listed = fmt.preview[preview] ?? [preview];
  const formeNames = [...listed, ...(extras.formes ?? []).filter(f => !listed.includes(f) && dexSpecies(gen, f))];
  const priors = formePriors(fmt, formeNames);
  const formes: FormeSpace[] = [];

  formeNames.forEach((name, idx) => {
    const dex = dexSpecies(gen, name);
    if (!dex) return;
    const sd = fmt.species[name];
    const isMega = /-Mega/.test(dex.name) && !!dex.baseSpecies;
    const preMega = isMega ? dex.baseSpecies : undefined;

    // A Mega the data doesn't list holds its own stone.
    const stone = isMega && !sd ? stoneOf(gen, dex.name) : undefined;
    const rawItems: [string, number][] = sd ? sd.items.slice(0, MAX_ITEMS) : stone ? [[stone, 1]] : formatItemPrior(fmt, gen);
    let itemList: [string, number][] = rawItems.slice();
    if (!isMega) {
      const other = sd ? sd.itemsOther : 0.1;
      if (other > 0.002) itemList.push([OTHER_ITEM, other]);
      itemList = seedsForTeam(fmt, name, preview, teammates, itemList);
      itemList = withExtras(itemList, extras.items, Math.max(0.01, other));
    }
    const [items, itemP] = normalized(itemList);

    // The uncertain ability is the one it enters with (pre-Mega for a Mega forme); a Mega's
    // own ability is fixed. Every legal entry ability stays possible at a small floor, so a
    // surprise ability banner is evidence rather than a contradiction.
    const megaAbility = isMega ? (Object.values(dex.abilities ?? {})[0] as string | undefined) : undefined;
    const entrySpecies = preMega ?? dex.name;
    const legal = (LEGAL_ABILITIES as Record<string, string[]>)[toID(entrySpecies)]
      ?? (Object.values(dexSpecies(gen, entrySpecies)?.abilities ?? {}) as string[]);
    const isLegal = (a: string) => !legal.length || legal.includes(a);
    let abilityList: [string, number][] = (sd?.abilities ?? []).filter(([a]) => a !== megaAbility && isLegal(a));
    if (!abilityList.length && preMega) abilityList = (fmt.species[preMega]?.abilities ?? []).filter(([a]) => isLegal(a));
    if (!abilityList.length) abilityList = legal.map(a => [a, 1] as [string, number]);
    abilityList = withExtras(abilityList, extras.abilities.filter(a => a !== megaAbility && isLegal(a)), 0.01);
    abilityList = withExtras(abilityList, legal, 0.003);
    abilityList = abilitiesForTeam(fmt, name, teammates, abilityList);
    const [abilities, abilityP] = normalized(abilityList);

    const {spreads, probs, kinds} = buildSpreads(gen, sd, `${fmt.id}:${name}`, extras.spreads);
    const stats = spreads.map(s => computeStats(gen, dex.name, s.nature, s.evs, fmt.level));
    const preStats = preMega ? spreads.map(s => computeStats(gen, preMega, s.nature, s.evs, fmt.level)) : undefined;

    const sheet = isMega ? undefined : fmt.sheets?.[dex.name];
    const joint = pairJoint(gen, sheet, spreads, probs, items, itemP);

    const moves = buildMoveModel(sd?.moves ?? [], m => isStatusMove(gen, m), extras.moves);
    if (sheet) moves.itemF = sheetMoveFactors(moves, sheet, items);
    fitToItems(moves, items, itemP);

    formes.push({
      species: dex.name,
      preMega,
      megaAbility,
      prior: priors[idx],
      items, itemP,
      abilities, abilityP,
      spreads, spreadP: probs, spreadKind: kinds,
      ...(joint ? {joint} : {}),
      stats, preStats,
      moves,
      tera: sd?.tera,
      fromStats: !!sd,
    });
  });

  const total = formes.reduce((s, f) => s + f.prior, 0) || 1;
  for (const f of formes) f.prior /= total;

  let n = 0;
  for (const f of formes) n += f.spreads.length * f.items.length * f.abilities.length;
  const space: MonSpace = {
    key,
    preview,
    formes,
    n,
    f: new Uint8Array(n),
    s: new Uint16Array(n),
    i: new Uint8Array(n),
    a: new Uint8Array(n),
    logPrior: new Float64Array(n),
  };
  let h = 0;
  formes.forEach((f, fi) => {
    const lf = Math.log(f.prior);
    const I = f.items.length;
    for (let s = 0; s < f.spreads.length; s++) {
      const ls = lf + Math.log(f.spreadP[s]);
      for (let i = 0; i < I; i++) {
        const li = f.joint ? lf + Math.log(f.joint[s * I + i]) : ls + Math.log(f.itemP[i]);
        for (let a = 0; a < f.abilities.length; a++) {
          space.f[h] = fi;
          space.s[h] = s;
          space.i[h] = i;
          space.a[h] = a;
          space.logPrior[h] = li + Math.log(f.abilityP[a]);
          h++;
        }
      }
    }
  });
  if (spaceCache.size > 64) spaceCache.clear();
  spaceCache.set(key, space);
  return space;
}
