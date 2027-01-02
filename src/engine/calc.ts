/** Thin adapter between our battle model and @smogon/calc. */
import {Field, Move, Pokemon, calculate, type Result} from '@smogon/calc';
import {getFinalSpeed, getMoveEffectiveness, isGrounded} from '@smogon/calc/dist/mechanics/util';
import {STAT_IDS, isSpreadMove, move as dexMove, toID, type Gen} from '../data/dex';
import {moveFx} from './moves';
import {NO_ITEM} from './prior';
import type {FieldCondition, MonCondition, SideID} from './types';

export interface MonSpec {
  species: string;
  level: number;
  nature?: string;
  evs: ArrayLike<number>;
  ivs?: ArrayLike<number>;
  item?: string;
  ability?: string;
}

const QP = new Set(['Protosynthesis', 'Quark Drive']);
// Abilities the calc only applies when `abilityOn` is set. Intimidate is
// deliberately absent: its effect is already in the logged boosts.
const TOGGLED = new Set(['Flash Fire', 'Slow Start', 'Stakeout', 'Electromorphosis', 'Plus', 'Minus', 'Teraform Zero']);

const table = (v: ArrayLike<number>) => Object.fromEntries(STAT_IDS.map((s, i) => [s, v[i]]));

/** No ability (Gastro Acid): the calc takes a missing one as the species' first. */
export const NO_ABILITY = '(No Ability)';

/** Its item now: one given it in place of its own (Trick), none once its own is gone, else its own. */
export const heldItem = (cond: MonCondition | undefined, own: string | undefined) =>
  cond?.holds ?? (cond?.itemGone ? undefined : own);

/** Its ability now: one the game named in place of its own (Entrainment, Role Play…), none if suppressed, else its own. */
export const currentAbility = (cond: MonCondition | undefined, own: string | undefined) =>
  cond?.abilityNow !== undefined ? cond.abilityNow || NO_ABILITY : own;

export function makePokemon(gen: Gen, spec: MonSpec, cond?: MonCondition, alliesFainted = 0, curHP?: number) {
  const ability = currentAbility(cond, spec.ability);
  let item: string | undefined = spec.item;
  // (One the data doesn't name, OTHER_ITEM, is still held: Poltergeist hits its holder, Knock Off does more, and the calc
  // knows no effect of it.)
  if (!item || item === NO_ITEM) item = undefined;
  const qp = !!ability && QP.has(ability);
  // A consumed Booster Energy keeps its boost until the holder leaves the field.
  if (cond?.itemGone && !(qp && item === 'Booster Energy' && cond.abilityOn)) item = undefined;
  // One given it (Trick, Switcheroo) in place of its own.
  if (cond?.holds) item = cond.holds;

  let abilityOn = false;
  if (ability === 'Unburden') abilityOn = !!cond?.itemGone && !cond.holds && !cond.unburdenSpent;
  else if (ability && TOGGLED.has(ability)) abilityOn = !!cond?.abilityOn;
  // A Mega whose Flash Fire went off before it evolved: the boost stays (Champions 1.3), counted in regulationMD.
  else if (cond?.mega && cond.abilityOn) abilityOn = true;

  // Stance Change: Aegislash attacks, and is hit after attacking, as Aegislash-Blade (140 Attack, 50 defences).
  const species = cond?.blade && /^aegislash/.test(toID(spec.species)) ? 'Aegislash-Blade' : spec.species;
  const p = new Pokemon(gen, species, {
    level: spec.level,
    nature: spec.nature,
    evs: table(spec.evs),
    ivs: spec.ivs ? table(spec.ivs) : undefined,
    item,
    ability,
    abilityOn,
    boostedStat: qp ? 'auto' : undefined,
    boosts: cond?.boosts,
    status: cond?.status || '',
    teraType: cond?.tera as never,
    alliesFainted,
    curHP,
  } as ConstructorParameters<typeof Pokemon>[2]);
  const types = cond?.roosted !== undefined ? roostTypes(cond.types ?? p.types) : cond?.types;
  return types ? retyped(p, types) : p;
}

/** Its types the turn it used Roost: Flying gone, and a Pokémon only Flying-type is Normal-type meanwhile. */
export function roostTypes(types: readonly string[]): string[] {
  const left = types.filter(t => t !== 'Flying');
  return left.length ? left : ['Normal'];
}

/** Moves the calc gives their charge's Sp. Atk rise in the hit itself. */
const CHARGE_RISE = new Set(['Electro Shot', 'Meteor Beam']);

/**
 * The attacker as the calc should see it for a hit the log has its stages for: Electro Shot and Meteor Beam's rise is
 * in them already (the game said "…'s Sp. Atk rose!"), and the calc adds it again (5 Oct: every Electro Shot was
 * taken at +2, and Archaludon's hits came out impossible).
 */
export function asLogged(attacker: Pokemon, move: Move): Pokemon {
  if (!CHARGE_RISE.has(move.name)) return attacker;
  const a = attacker.clone();
  a.boosts.spa = (a.boosts.spa ?? 0) - (a.hasAbility('Contrary') ? -1 : 1);
  return a;
}

/**
 * The Pokémon with these types (Protean, Soak…), in its copies too: the calc copies it for every calculation, from its
 * species merged over the dex's, which can't make two types one.
 */
function retyped(p: Pokemon, types: string[]): Pokemon {
  const t = types as Pokemon['types'];
  p.types = t;
  p.species = {...p.species, types: t};
  const copy = p.clone.bind(p);
  p.clone = () => retyped(copy(), types);
  return p;
}

export function makeField(
  gameType: 'singles' | 'doubles',
  field: FieldCondition,
  attackerSide: SideID,
  opts: {helpingHand?: boolean; fairyAura?: boolean; darkAura?: boolean; charge?: boolean} = {},
) {
  const side = (s: SideID, attacker: boolean) => ({
    isTailwind: field[s].tailwind,
    isReflect: field[s].reflect,
    isLightScreen: field[s].lightScreen,
    isAuroraVeil: field[s].auroraVeil,
    isFriendGuard: field[s].friendGuard,
    isHelpingHand: attacker && !!opts.helpingHand,
    // Charge's double power for its next Electric move.
    isCharge: attacker && !!opts.charge,
  });
  const defenderSide: SideID = attackerSide === 'me' ? 'opp' : 'me';
  return new Field({
    gameType: gameType === 'doubles' ? 'Doubles' : 'Singles',
    weather: field.weather,
    terrain: field.terrain,
    isGravity: field.gravity,
    isMagicRoom: !!field.magicRoom,
    isWonderRoom: !!field.wonderRoom,
    isFairyAura: opts.fairyAura,
    isDarkAura: opts.darkAura,
    attackerSide: side(attackerSide, true),
    defenderSide: side(defenderSide, false),
  } as ConstructorParameters<typeof Field>[0]);
}

type MoveOpts = {crit?: boolean; hits?: number; targets?: number; metronome?: number; bp?: number};

/** Moves made with no number of hits told, of those the game rolls it for: runCalc goes over each count (hitChances). */
const untold = new WeakMap<Move, {name: string; opts: MoveOpts}>();

/** Two to five hits, as the game rolls them: two or three 35% each, four or five 15% each. */
const TWO_TO_FIVE: [number, number][] = [[2, 0.35], [3, 0.35], [4, 0.15], [5, 0.15]];

/**
 * How many times a move hits and how likely each count is, where the game rolls it: 2–5 hits 35/35/15/15% (Skill Link
 * always five, Loaded Dice four or five); one that checks its accuracy at each hit (Triple Axel, Population Bomb) stops
 * at the first that misses (with Skill Link or Loaded Dice it checks once, and Population Bomb with Loaded Dice hits 4–10
 * times). Null for a move whose count is set. The first hit is taken as landed: a miss isn't a hit.
 */
export function hitChances(gen: Gen, attacker: Pokemon, defender: Pokemon, name: string): [number, number][] | null {
  const data = gen.moves.get(toID(name));
  if (!data?.multihit) return null;
  const skill = attacker.hasAbility('Skill Link');
  const dice = attacker.hasItem('Loaded Dice');
  if (Array.isArray(data.multihit)) {
    const [lo, hi] = data.multihit;
    if (skill) return [[hi, 1]];
    if (lo === 2 && hi === 5) return dice ? [[4, 0.5], [5, 0.5]] : TWO_TO_FIVE;
    return Array.from({length: hi - lo + 1}, (_, k) => [lo + k, 1 / (hi - lo + 1)]);
  }
  if (!data.multiaccuracy) return null;
  const n = data.multihit;
  if (dice && n === 10) return Array.from({length: 7}, (_, k) => [4 + k, 1 / 7]);
  if (skill || dice || attacker.hasAbility('No Guard') || defender.hasAbility('No Guard')) return [[n, 1]];
  // Each hit after the first lands at its accuracy (90% for all of these: Triple Axel, Triple Kick, Population Bomb; the
  // calc's data has no accuracy), as its user's ability and item change it.
  let acc = 0.9;
  if (attacker.hasAbility('Compound Eyes')) acc *= 5325 / 4096;
  if (attacker.hasAbility('Hustle') && data.category === 'Physical') acc *= 3277 / 4096;
  if (attacker.hasItem('Wide Lens')) acc *= 4505 / 4096;
  acc = Math.min(1, acc);
  if (acc >= 1) return [[n, 1]];
  return Array.from({length: n}, (_, k) => [k + 1, acc ** k * (k + 1 < n ? 1 - acc : 1)]);
}

/** `bp`: its base power as the battle so far makes it (see power.ts), where the calc's is its own. */
export function makeMove(gen: Gen, name: string, opts: MoveOpts = {}) {
  const move = newMove(gen, name, opts);
  const data = gen.moves.get(toID(name));
  if (opts.hits === undefined && (Array.isArray(data?.multihit) || (!!data?.multihit && !!data.multiaccuracy))) untold.set(move, {name, opts});
  return move;
}

function newMove(gen: Gen, name: string, opts: MoveOpts) {
  const overrides = {
    ...(isSpreadMove(gen, name) && (opts.targets ?? 2) < 2 ? {target: 'normal'} : {}),
    ...(opts.bp ? {basePower: opts.bp} : {}),
    // A number of hits the calc keeps fixed whatever it's told: Dragon Darts at two targets (one each), Surging Strikes cut
    // short.
    ...(opts.hits && typeof gen.moves.get(toID(name))?.multihit === 'number' && gen.moves.get(toID(name))?.multihit !== opts.hits
      ? {multihit: opts.hits} : {}),
    // Payback with its power told (power.ts): renamed, or the calc doubles it again whenever its user is the slower.
    ...(opts.bp && toID(name) === 'payback' ? {name: 'Payback (as logged)'} : {}),
  };
  return new Move(gen, name, {
    isCrit: opts.crit,
    hits: opts.hits,
    // Uses of it just before, in a row: a Metronome holder hits harder each time.
    timesUsedWithMetronome: opts.metronome,
    overrides: (Object.keys(overrides).length ? overrides : undefined) as never,
  });
}

/** Damage → probability, convolving independent rolls for multi-hit moves. */
export function damageDistribution(damage: Result['damage']): Map<number, number> {
  if (typeof damage === 'number') return new Map([[damage, 1]]);
  const lists: number[][] = typeof damage[0] === 'number' ? [damage as number[]] : (damage as number[][]);
  let dist = new Map<number, number>([[0, 1]]);
  for (const rolls of lists) {
    const next = new Map<number, number>();
    const p = 1 / rolls.length;
    for (const [d, q] of dist) {
      for (const r of rolls) next.set(d + r, (next.get(d + r) ?? 0) + q * p);
    }
    dist = next;
  }
  return dist;
}

/** What gets past Sturdy and Disguise. */
export const breaksMold = (attacker: Pokemon) => attacker.hasAbility('Mold Breaker', 'Teravolt', 'Turboblaze');
/** Its Disguise, if still up, takes this one's first hit: an eighth of its HP whatever the hit would have done. */
export const disguiseTakes = (attacker: Pokemon, defender: Pokemon) => defender.hasAbility('Disguise') && !breaksMold(attacker);

export interface DamageOutcome {
  dist: Map<number, number>;
  /** Final move type after Weather Ball, -ate abilities, Tera Blast etc. */
  moveType: string;
  /** The type multiplier the hit lands with (see landedEffectiveness). */
  effectiveness: number;
  maxHP: number;
  /** A move the game rolls the hits of, none told (hitChances): each count, how likely, and its damage. `dist` is them all. */
  byHits?: {n: number; p: number; dist: Map<number, number>}[];
}

/**
 * `times`: what the damage is multiplied by on top (2 on one open after its Glaive Rush). The game chains it with the
 * hit's other final modifiers before it rounds, so the product can be a point either side. A move the game rolls the
 * hits of (two to five…), made with none told, is every count it may hit, as likely as each is (hitChances).
 * `disguise`: the defender's Disguise, if that's its ability, is still up (the calc itself doesn't know it).
 */
export function runCalc(gen: Gen, attacker: Pokemon, defender: Pokemon, move: Move, field: Field, times = 1, disguise = false): DamageOutcome {
  const told = untold.get(move);
  const chances = told && hitChances(gen, attacker, defender, told.name);
  if (!told || !chances) return runOnce(gen, attacker, defender, move, field, times, disguise);
  const byHits = chances.map(([n, p]) => ({
    n, p, out: runOnce(gen, attacker, defender, newMove(gen, told.name, {...told.opts, hits: n}), field, times, disguise),
  }));
  const dist = new Map<number, number>();
  for (const {p, out} of byHits) for (const [d, q] of out.dist) dist.set(d, (dist.get(d) ?? 0) + p * q);
  return {...byHits[0].out, dist, byHits: byHits.map(({n, p, out}) => ({n, p, dist: out.dist}))};
}

function runOnce(gen: Gen, attacker: Pokemon, defender: Pokemon, move: Move, field: Field, times: number, disguise: boolean): DamageOutcome {
  [attacker, defender] = regulationMD(gen, attacker, defender, move);
  move = powerByHP(gen, attacker, defender, move);
  const res = calculate(gen, attacker, defender, move, field);
  let dist = damageDistribution(res.damage);
  // A Disguise takes the first hit, with no type multiplier (no resist berry, no Weakness Policy); the others of a move
  // that hits more than once land as they would.
  const decoy = disguise && disguiseTakes(attacker, defender) && [...dist.keys()].some(d => d > 0);
  const rest = decoy && typeof res.damage !== 'number' && typeof res.damage[0] !== 'number' ? (res.damage as number[][]).slice(1) : [];
  if (decoy) dist = rest.length ? damageDistribution(rest as Result['damage']) : new Map([[0, 1]]);
  if (times !== 1) {
    const scaled = new Map<number, number>();
    const add = (d: number, p: number) => scaled.set(d, (scaled.get(d) ?? 0) + p);
    for (const [d, p] of dist) {
      if (d <= 0) add(d, p);
      else for (const [k, q] of [[-1, 0.25], [0, 0.5], [1, 0.25]]) add(d * times + k, p * q);
    }
    dist = scaled;
  }
  if (decoy) {
    const cost = Math.floor(defender.maxHP() / 8);
    dist = new Map([...dist].map(([d, p]) => [d + cost, p]));
  }
  return {
    dist,
    moveType: res.move.type,
    effectiveness: decoy && !rest.length ? 1 : landedEffectiveness(gen, res),
    maxHP: defender.maxHP(),
  };
}

/**
 * Powers by HP that the calc's Champions rules don't work out for Regulation M-D's moves, as its Scarlet and Violet rules
 * do: Crush Grip up to 120 by its target's HP left (else its listed 0, and no damage at all), Dragon Energy 150 by its
 * user's, as Eruption (else always 150).
 */
function powerByHP(gen: Gen, attacker: Pokemon, defender: Pokemon, move: Move): Move {
  if (gen.num !== 0) return move;
  let bp: number | undefined;
  if (move.named('Crush Grip')) {
    const left = 100 * Math.floor((defender.curHP() * 4096) / defender.maxHP());
    bp = Math.floor(Math.floor((120 * left + 2048 - 1) / 4096) / 100) || 1;
  } else if (move.named('Dragon Energy')) {
    bp = Math.max(1, Math.floor((150 * attacker.curHP()) / attacker.maxHP()));
  }
  if (bp === undefined || bp === move.bp) return move;
  // The calc copies the move when it calculates, from its data and these overrides.
  const c = move.clone();
  c.overrides = {...c.overrides, basePower: bp};
  return c.clone();
}

/**
 * What Regulation M-D brought back that @smogon/calc 0.12's Champions rules leave out (they were written while these
 * weren't in the game), as its Scarlet and Violet rules have them: Choice Band and Specs (×1.5 to the stat the move
 * uses), Assault Vest (×1.5 Sp. Def against special moves), Transistor (×1.3 Electric), Dragon's Maw (×1.5 Dragon) and
 * Toxic Boost (×1.5 physical while poisoned). With them, the 1.3 patch of the same day: Flash Fire's boost stays
 * through Mega Evolution, though the Mega's ability is another (makePokemon keeps its toggle on). Applied to the stat
 * itself, so a rounding apart from the game's chained modifiers at most. Only on a copy, and only when one applies.
 */
function regulationMD(gen: Gen, attacker: Pokemon, defender: Pokemon, move: Move): [Pokemon, Pokemon] {
  if (gen.num !== 0 || move.category === 'Status') return [attacker, defender];
  const physical = move.category === 'Physical';
  // The stat the move attacks with: Body Press the user's Defense; Foul Play the target's Attack, which the user's own
  // item and ability multiply all the same (the calc's Scarlet and Violet rules, and Showdown's, do too).
  const foul = move.named('Foul Play');
  const stat = move.named('Body Press') ? 'def' : physical ? 'atk' : 'spa';
  let a = 1;
  if (attacker.hasItem(physical ? 'Choice Band' : 'Choice Specs') && !attacker.hasAbility('Klutz')) a *= 1.5;
  if (attacker.hasAbility('Transistor') && move.hasType('Electric')) a *= 5325 / 4096;
  if (attacker.hasAbility("Dragon's Maw") && move.hasType('Dragon')) a *= 1.5;
  if (attacker.hasAbility('Toxic Boost') && physical && attacker.hasStatus('psn', 'tox')) a *= 1.5;
  const toggled = !!attacker.ability && (TOGGLED.has(attacker.ability) || attacker.ability === 'Unburden');
  if (attacker.abilityOn && !toggled && /-Mega/.test(attacker.species.name) && move.hasType('Fire')) a *= 1.5;
  // Psyshock and co. hit Defense: the vest is for Sp. Def only.
  const hitsSpD = !physical && !move.named('Psyshock', 'Psystrike', 'Secret Sword');
  const d = hitsSpD && defender.hasItem('Assault Vest') && !defender.hasAbility('Klutz') ? 1.5 : 1;
  // The calc rebuilds every Pokémon from its species when it calculates, so the stat is raised through the base stat:
  // Champions' stats are Nature × (base + stat points + 20), so the base that gives the raised stat is a sum away.
  const raised = (p: Pokemon, key: 'atk' | 'def' | 'spa' | 'spd', by: number) => {
    const now = p.rawStats[key];
    const want = Math.floor(now * by);
    const n = now / (p.species.baseStats[key] + (p.evs[key] ?? 0) + 20);
    const c = p.clone();
    c.species = {...c.species, baseStats: {...c.species.baseStats, [key]: c.species.baseStats[key] + Math.round((want - now) / n)}};
    return c.clone();
  };
  if (a === 1 && d === 1) return [attacker, defender];
  const target = a !== 1 && foul ? raised(defender, 'atk', a) : defender;
  return [a !== 1 && !foul ? raised(attacker, stat, a) : attacker, d !== 1 ? raised(target, 'spd', d) : target];
}

/**
 * The type multiplier as the calc applies it (its gen 7–9 rules), not the chart alone: Scrappy and
 * Mind's Eye hit Ghosts with Normal and Fighting moves (Mega Lopunny's Close Combat on Froslass is
 * ×2, not ×0), Gravity and an Iron Ball ground, Ring Target, Thousand Arrows, Freeze-Dry, Flying
 * Press, Strong Winds. For the move as it lands, on the defender as the calc had it.
 */
export function landedEffectiveness(gen: Gen, res: Result): number {
  const {attacker, defender, move, field} = res;
  const revealed = attacker.hasAbility('Scrappy') || attacker.hasAbility('Mind\'s Eye') || field.defenderSide.isForesight;
  const ring = defender.hasItem('Ring Target') && !defender.hasAbility('Klutz');
  const one = (type: string) => getMoveEffectiveness(gen, move, type as never, revealed, field.isGravity, ring);
  let eff = defender.teraType && defender.teraType !== ('Stellar' as never)
    ? one(defender.teraType)
    : defender.types.reduce((e, t) => e * one(t), 1);
  if (eff === 0 && move.hasType('Ground') && defender.hasItem('Iron Ball') && !defender.hasAbility('Klutz')) eff = 1;
  if (eff === 0 && move.named('Thousand Arrows')) eff = 1;
  const flying = (gen.types.get(toID(move.type))?.effectiveness as Record<string, number> | undefined)?.Flying ?? 1;
  if (field.hasWeather('Strong Winds') && defender.hasType('Flying') && flying > 1) eff /= 2;
  return eff;
}

/**
 * A priority move that can't reach this defender, as the calc stops it: Psychic Terrain shields one on the ground, Armor
 * Tail, Queenly Majesty and Dazzling their holder. Its type would have it hit: "blocked", not "immune".
 */
export function priorityBlocked(move: Move, defender: Pokemon, field: Field): boolean {
  return move.priority > 0
    && ((field.hasTerrain('Psychic') && isGrounded(defender, field)) || defender.hasAbility('Armor Tail', 'Queenly Majesty', 'Dazzling'));
}

/** Poltergeist fails on one that holds nothing (the calc has it do no damage): "no item", not "immune". */
export const needsItem = (move: Move, defender: Pokemon): boolean => move.named('Poltergeist') && !defender.item;

export function typeEffectiveness(gen: Gen, moveType: string, defTypes: readonly string[]) {
  const t = gen.types.get(toID(moveType));
  if (!t) return 1;
  let eff = 1;
  for (const d of defTypes) eff *= (t.effectiveness as Record<string, number>)[d] ?? 1;
  return eff;
}

export function finalSpeed(gen: Gen, mon: Pokemon, field: Field) {
  return getFinalSpeed(gen, mon, field, field.attackerSide);
}

/**
 * Move priority including ability-based modifiers. The calc has only the positive priorities;
 * the negative ones (Trick Room −7, Roar −6, Counter −5, Avalanche −4…) come from the move table.
 */
export function movePriority(gen: Gen, moveName: string, ability: string | undefined, hpFull: boolean, field: FieldCondition) {
  const m = dexMove(gen, moveName);
  if (!m) return 0;
  const fx = moveFx(m.name);
  let p = m.priority ?? fx.pr ?? 0;
  const status = m.category === 'Status' || (!m.category && !m.basePower);
  if (ability === 'Prankster' && status) p += 1;
  if (ability === 'Gale Wings' && m.type === 'Flying' && hpFull) p += 1;
  // Moves that heal (the draining ones too), as Showdown flags them.
  if (ability === 'Triage' && fx.heal) p += 3;
  if (m.id === 'grassyglide' && field.terrain === 'Grassy') p += 1;
  return p;
}

/** The chance Quick Draw / Quick Claw lets this move go first in its bracket (Quick Draw rolls first). */
export function quickChances(gen: Gen, moveName: string, ability: string | undefined, item: string | undefined): {draw: number; claw: number} {
  const m = dexMove(gen, moveName);
  const status = !m || m.category === 'Status' || (!m.category && !m.basePower);
  const draw = ability === 'Quick Draw' && !status ? 0.3 : 0;
  const claw = item === 'Quick Claw' && !(status && ability === 'Mycelium Might') ? (1 - draw) * 0.2 : 0;
  return {draw, claw};
}

/**
 * Order inside a priority bracket, as a fraction of a priority step: first when Quick Claw
 * or Quick Draw fired (the game says so), always last with Stall or Lagging Tail. Unlike
 * Speed, these aren't reversed by Trick Room.
 */
export function fractionalPriority(gen: Gen, moveName: string, ability: string | undefined, item: string | undefined, quick: boolean) {
  if (quick) return 0.1;
  const m = dexMove(gen, moveName);
  const status = !!m && (m.category === 'Status' || (!m.category && !m.basePower));
  if (ability === 'Stall' || item === 'Lagging Tail' || item === 'Full Incense' || (ability === 'Mycelium Might' && status)) return -0.1;
  return 0;
}
