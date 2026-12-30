/**
 * Likelihoods P(observation | hypothesis) for everything the user logs.
 *
 * These are exact: a hypothesis that cannot produce an observation gets 0, so when
 * the logic is airtight the posterior is too (outsped a 189 Sneasler with no speed
 * modifiers on the field → Choice Scarf, 100%). A mis-entered observation that
 * contradicts everything is caught upstream (posterior.ts) and set aside instead of
 * wiping out the beliefs.
 */
import LEGAL_ABILITIES from '../data/abilities.gen.json';
import {toID, isDamagingMove, move as dexMove, type BoostID, type Gen} from '../data/dex';
import type {FormatData} from '../data/format';
import type {PokemonSet} from '../data/paste';
import {
  asLogged, currentAbility, finalSpeed, fractionalPriority, heldItem, makeField, makeMove, makePokemon, movePriority,
  quickChances, runCalc, type DamageOutcome, type MonSpec,
} from './calc';
import {DROP_REACT, DROP_REACT_ITEMS, announceLikelihood} from './abilities';
import {
  CONTACT_PUNISH, DAMAGE_NOT_FROM_STATS, RISES_BEFORE_HIT, attackerAbilityStatusChance, moveFx, moveStatusChance,
} from './moves';
import {hitsOn, powerFromHistory} from './power';
import {NO_ITEM, type FormeSpace, type MonSpace} from './prior';
import {
  monKey, sameMon, type ActionEvent, type Battle, type BattleSettings, type HitResult, type MonCondition,
  type MonRef, type SideID, type Snapshot,
} from './types';

export interface Ctx {
  fmt: FormatData;
  gen: Gen;
  battle: Battle;
  spaces: (MonSpace | null)[];
}

export interface SlotLikelihood {
  slot: number;
  raw: Float64Array;
  /** What kind of evidence, for diagnostics. */
  kind: 'damage-taken' | 'damage-dealt' | 'speed' | 'trigger' | 'status';
  note: string;
}

export const defaultCondition = (hp: number): MonCondition => ({
  hp, boosts: {}, status: '', mega: false, abilityOn: false, itemGone: false,
});

export function condOf(snap: Snapshot, ref: MonRef, fallbackHp: number) {
  return snap.mons[monKey(ref)] ?? defaultCondition(fallbackHp);
}

/** What the damage it takes is multiplied by: twice, while it's open after its Glaive Rush. */
export const takenTimes = (c: MonCondition) => (c.exposed !== undefined ? 2 : 1);

function faintedCount(snap: Snapshot, side: SideID) {
  let n = 0;
  for (const [k, c] of Object.entries(snap.mons)) if (k.startsWith(side) && c.hp <= 0) n++;
  return n;
}

/** The Mega forme a set's stone turns it into, if any. */
export function megaFormeOf(gen: Gen, set: PokemonSet): string | undefined {
  return set.item ? stoneForme(gen, set.species, set.item) : undefined;
}

/** The Mega forme this stone turns this species into, if it's a Mega Stone (Garchompite Z: Garchomp-Mega-Z). */
export function stoneForme(gen: Gen, species: string, item: string): string | undefined {
  const megas = gen.items.get(toID(item))?.megaStone as Record<string, string> | undefined;
  if (!megas) return undefined;
  const base = gen.species.get(toID(species));
  return megas[species] ?? (base?.baseSpecies ? megas[base.baseSpecies] : undefined) ?? Object.values(megas)[0];
}

/**
 * The species before Mega Evolution: the Mega's own, where the team names the Mega itself ("Slowbro-Mega @
 * Slowbronite"). On 5 Oct such a Slowbro was taken as Mega in every battle, those its Garchomp-Mega-Z partner Mega
 * Evolved in too (180 Defense for 110, so every hit on it looked too strong).
 */
export function preMegaSpecies(gen: Gen, species: string): string {
  const sp = gen.species.get(toID(species));
  return sp?.baseSpecies && /-Mega(-|$)/.test(sp.name) ? sp.baseSpecies : species;
}

/**
 * My Pokémon as a calc spec, honouring Mega Evolution: the Mega's ability once it has evolved; before, its own. A team
 * that names the Mega's ability ("Gardevoir-Mega @ Gardevoirite, Ability: Pixilate", as Champions' team sheets show
 * it) says nothing of the one it has until then: its species' first then (1 Dec: a Gardevoir counted as it is still
 * turned its Hyper Voice Fairy with Pixilate, and a Charizard so named would have brought Drought's sun with it).
 */
export function mySpec(gen: Gen, fmt: FormatData, set: PokemonSet, cond?: MonCondition): MonSpec {
  const mega = cond?.mega ? megaFormeOf(gen, set) : undefined;
  const megaDex = mega ? gen.species.get(toID(mega)) : undefined;
  const species = megaDex?.name ?? preMegaSpecies(gen, set.species);
  return {
    species,
    level: set.level ?? fmt.level,
    nature: set.nature,
    evs: set.evs,
    ivs: set.ivs,
    item: set.item,
    ability: megaDex ? (Object.values(megaDex.abilities ?? {})[0] as string | undefined) ?? set.ability : ownAbility(gen, species, set.ability),
  };
}

/**
 * The ability as the set has it, if this species can have it (all its legal ones: the dex keeps only the first); else
 * (the Mega's, named before it evolves) its first.
 */
function ownAbility(gen: Gen, species: string, ability: string | undefined): string | undefined {
  const legal = (LEGAL_ABILITIES as Record<string, string[]>)[toID(species)] ?? (Object.values(gen.species.get(toID(species))?.abilities ?? {}) as string[]);
  return !ability || !legal.length || legal.includes(ability) ? ability : legal[0];
}

export interface HypView {
  forme: FormeSpace;
  pre: boolean;
  spec: MonSpec;
  stats: number[];
  /** Its item and ability as they are now: one given it in place of its own (Trick, Entrainment…) counts. */
  item: string;
  ability: string;
  /** It holds an item that counts: its own still, or one it was given. */
  has: boolean;
}

/** The calc-ready view of hypothesis h, given whether it has Mega Evolved yet. */
export function hypView(fmt: FormatData, space: MonSpace, h: number, cond: MonCondition): HypView {
  const forme = space.formes[space.f[h]];
  const s = space.s[h];
  const pre = !!forme.preMega && !cond.mega;
  const spread = forme.spreads[s];
  const item = cond.holds ?? forme.items[space.i[h]];
  // Before evolving it has its entry ability; afterwards the Mega's own.
  const ability = currentAbility(cond, pre ? forme.abilities[space.a[h]] : forme.megaAbility ?? forme.abilities[space.a[h]])!;
  return {
    forme,
    pre,
    stats: pre ? forme.preStats![s] : forme.stats[s],
    item,
    ability,
    has: !!cond.holds || !cond.itemGone,
    spec: {species: pre ? forme.preMega! : forme.species, level: fmt.level, nature: spread.nature, evs: spread.evs, item, ability},
  };
}

/** A representative true HP for a displayed %, for calcs that look at current HP (Multiscale, Eruption…). */
const curHPFromPct = (maxHP: number, pct: number) =>
  (pct >= 100 ? maxHP : Math.max(1, Math.min(maxHP - 1, Math.floor((maxHP * (pct + 0.5)) / 100))));

const QP = new Set(['Protosynthesis', 'Quark Drive']);

/** Every stat can matter to a calc with this ability (its highest one is boosted). */
export const usesAllStats = (ability: string) => QP.has(ability);

/** Which of the hypothesis' stats can change the result of this calc. */
export function relevantStats(gen: Gen, moveName: string, role: 'attacker' | 'defender', ability: string): number[] {
  if (QP.has(ability)) return [0, 1, 2, 3, 4, 5];
  const id = toID(moveName);
  const out = role === 'attacker' ? [1, 3] : [0, 2, 4];
  if (role === 'attacker' && id === 'bodypress') out.push(2);
  // The user's HP: its share left (Eruption, Flail), or all of it (Final Gambit).
  if (role === 'attacker' && ['eruption', 'waterspout', 'dragonenergy', 'flail', 'reversal', 'finalgambit'].includes(id)) out.push(0);
  if (role === 'defender' && id === 'foulplay') out.push(1);
  if (['gyroball', 'electroball'].includes(id)) out.push(5);
  if (!dexMove(gen, moveName)) return [0, 1, 2, 3, 4, 5];
  return out;
}

function auras(ctx: Ctx, snap: Snapshot) {
  const found = new Set<string>();
  for (const slot of snap.active.me) {
    if (slot === null) continue;
    const set = ctx.battle.myTeam[slot];
    const a = set && currentAbility(snap.mons[`me${slot}`], mySpec(ctx.gen, ctx.fmt, set, snap.mons[`me${slot}`]).ability);
    if (a) found.add(a);
  }
  for (const slot of snap.active.opp) {
    if (slot === null) continue;
    const space = ctx.spaces[slot];
    const cond = snap.mons[`opp${slot}`];
    if (!space || !cond?.mega) continue;
    for (const f of space.formes) if (f.megaAbility) found.add(f.megaAbility);
  }
  return {fairyAura: found.has('Fairy Aura'), darkAura: found.has('Dark Aura')};
}

/**
 * Items whose presence doesn't change this particular calc are collapsed into one
 * class so we only run the calc once for all of them.
 */
export function itemClasses(
  space: MonSpace,
  run: (forme: number, item: string) => DamageOutcome,
  sticky: (item: string) => boolean,
): Map<string, string> {
  const out = new Map<string, string>();
  space.formes.forEach((forme, fi) => {
    const sig = (o: DamageOutcome) => [...o.dist.entries()].map(e => e.join(':')).join(',');
    const baseSig = sig(run(fi, NO_ITEM));
    for (const item of forme.items) {
      const key = `${fi}|${item}`;
      if (item === NO_ITEM || (!sticky(item) && sig(run(fi, item)) === baseSig)) out.set(key, 'n');
      else out.set(key, item);
    }
  });
  return out;
}

// --- Observation models -----------------------------------------------------

/**
 * How Pokémon Champions shows HP%: rounded down, but never 0 while it's alive.
 * So 1 HP reads 1%, and only full HP reads 100% (one HP missing is 99%).
 * Showdown implements the same rule for its Champions formats (getHealth in sim/pokemon.ts).
 */
export function displayPct(hp: number, max: number) {
  if (hp <= 0) return 0;
  return Math.max(1, Math.floor((100 * hp) / max));
}

/** Could a Pokémon at `hp`/`max` be displayed as `shown`%? */
export function pctConsistent(hp: number, max: number, shown: number, settings: BattleSettings) {
  if (settings.hpMode === 'bar') return Math.abs((100 * hp) / max - shown) <= settings.tolerance;
  return displayPct(hp, max) === shown;
}

/** Every true HP that could be on screen as `pct`. */
export function hpCandidates(pct: number, max: number, settings: BattleSettings, approx = false): number[] {
  // An estimated "before" (after recoil, Leftovers…) gets a few extra points either way.
  const eff: BattleSettings = approx ? {hpMode: 'bar', tolerance: (settings.hpMode === 'bar' ? settings.tolerance : 1) + 3} : settings;
  const slack = eff.hpMode === 'bar' ? eff.tolerance + 1 : 2;
  const lo = Math.max(1, Math.floor((max * (pct - slack)) / 100));
  const hi = Math.min(max, Math.ceil((max * (pct + slack)) / 100));
  const out: number[] = [];
  for (let hp = lo; hp <= hi; hp++) if (pctConsistent(hp, max, pct, eff)) out.push(hp);
  if (!out.length) out.push(Math.min(max, Math.max(1, Math.round((max * pct) / 100))));
  return out;
}

/** A Focus Band hangs on at 1 HP one time in ten, at any HP. */
const BAND = 0.1;

/** The HP a roll leaves, with how likely: a Focus Band splits a KO into hanging on or not. */
const outcomes = (after: number, band: boolean): [number, number][] => (after <= 0 && band ? [[after, 1 - BAND], [1, BAND]] : [[after, 1]]);

/**
 * P(observed % change on an opponent | damage distribution, its max HP).
 * `sitrus`: the hypothesis holds an unused Sitrus Berry, which must have fired
 * exactly when the true HP dropped to half or less. `band`: it holds a Focus Band.
 */
export function oppHitLikelihood(
  dist: Map<number, number>, hit: HitResult, max: number, survives: boolean, settings: BattleSettings, sitrus = false, band = false,
  endured = false,
) {
  if (hit.noEffect) return dist.get(0) ?? 0;
  const before = hpCandidates(hit.hpBefore, max, settings, hit.beforeApprox);
  const sawSitrus = hit.triggers.includes('sitrus');
  let total = 0;
  for (const hb of before) {
    for (const [roll, p] of dist) {
      if (roll === 0) continue;
      let left = hb - roll;
      if (left <= 0 && ((survives && hb === max) || endured)) left = 1;
      for (const [ha, w] of outcomes(left, band)) {
        let ok: boolean;
        if (hit.fainted) ok = ha <= 0;
        else if (ha <= 0) ok = false;
        else {
          // Read once the berry had healed it: the screen showed a quarter more.
          const shown = hit.healed ? Math.min(max, ha + Math.floor(max / 4)) : ha;
          ok = pctConsistent(shown, max, hit.hpAfter, settings);
          if (ok && sitrus) ok = (ha <= Math.floor(max / 2)) === sawSitrus;
        }
        if (ok) total += p * w;
      }
    }
  }
  return total / before.length;
}

/**
 * P(observed exact HP change on my Pokémon | damage distribution). Off-by-one readings allowed, weakly. `survives`: a
 * Focus Sash or Sturdy, at full HP; `endured`: it used Endure this turn, at any HP.
 */
export function myHitLikelihood(dist: Map<number, number>, hit: HitResult, max: number, survives: boolean, band = false, endured = false) {
  if (hit.noEffect) return dist.get(0) ?? 0;
  const b = hit.hpBefore;
  let total = 0;
  for (const [roll, p] of dist) {
    if (roll === 0) continue;
    let left = b - roll;
    if (left <= 0 && ((survives && b === max) || endured)) left = 1;
    for (const [after, w] of outcomes(left, band)) {
      if (hit.fainted) {
        if (after <= 0) total += p * w;
        continue;
      }
      if (after <= 0) continue;
      // Read once its Sitrus Berry had healed it, which it only does at half HP or less.
      if (hit.healed && after > Math.floor(max / 2)) continue;
      const diff = Math.abs((hit.healed ? Math.min(max, after + Math.floor(max / 4)) : after) - hit.hpAfter);
      total += p * w * (diff === 0 ? 1 : diff === 1 ? 0.2 : 0);
    }
  }
  return total;
}

// --- Items announced by in-game messages -----------------------------------

const RESIST_BERRIES: Record<string, string> = {
  'Occa Berry': 'Fire', 'Passho Berry': 'Water', 'Wacan Berry': 'Electric', 'Rindo Berry': 'Grass',
  'Yache Berry': 'Ice', 'Chople Berry': 'Fighting', 'Kebia Berry': 'Poison', 'Shuca Berry': 'Ground',
  'Coba Berry': 'Flying', 'Payapa Berry': 'Psychic', 'Tanga Berry': 'Bug', 'Charti Berry': 'Rock',
  'Kasib Berry': 'Ghost', 'Haban Berry': 'Dragon', 'Colbur Berry': 'Dark', 'Babiri Berry': 'Steel',
  'Roseli Berry': 'Fairy', 'Chilan Berry': 'Normal',
};

export function berryApplies(item: string, moveType: string, eff: number) {
  const t = RESIST_BERRIES[item];
  if (!t || t !== moveType) return false;
  return t === 'Normal' ? eff > 0 : eff > 1;
}

// --- Action events ------------------------------------------------------------

/**
 * How many times running the actor used this move just before (for Metronome): once a turn, since
 * it last came in, with nothing else in between.
 */
export function usesInARow(battle: Battle, ev: ActionEvent): number {
  let run = 0;
  let lastTurn = -99;
  for (const e of battle.events) {
    if (e.id === ev.id) break;
    if (e.kind === 'switch' && e.side === ev.actor.side && (e.slotIn === ev.actor.slot || e.slotOut === ev.actor.slot)) {
      run = 0;
      lastTurn = -99;
    }
    if (e.kind !== 'action' || !sameMon(e.actor, ev.actor)) continue;
    run = e.move === ev.move && !e.failed ? (e.turn === lastTurn + 1 ? run + 1 : 1) : 0;
    lastTurn = e.turn;
  }
  return lastTurn === ev.turn - 1 ? run : 0;
}

/** The state its hits were dealt in: the one before it, with a charge's rise said during it (Electro Shot in rain). */
export function hitState(ev: ActionEvent): Snapshot {
  const rise = RISES_BEFORE_HIT[toID(ev.move)];
  const key = monKey(ev.actor);
  const c = ev.before.mons[key];
  if (!c) return ev.before;
  // An attack is made in Aegislash's Blade forme (Stance Change; for any other Pokémon this says nothing).
  const blade = ev.hits.length > 0;
  if ((!rise || !ev.actorBoosts) && (!blade || c.blade)) return ev.before;
  const boosts = {...c.boosts};
  if (rise && ev.actorBoosts) for (const [k, v] of Object.entries(ev.actorBoosts) as [BoostID, number][]) boosts[k] = Math.max(-6, Math.min(6, (boosts[k] ?? 0) + v));
  return {...ev.before, mons: {...ev.before.mons, [key]: {...c, boosts, ...(blade ? {blade: true} : {})}}};
}

/** It used Endure earlier this turn, before this move: it holds on at 1 HP ("…endured the hit!"). */
export function enduring(battle: Battle, ev: ActionEvent, target: MonRef): boolean {
  const at = battle.events.findIndex(e => e.id === ev.id);
  const before = at >= 0 ? battle.events.slice(0, at) : battle.events;
  return before.some(e => e.kind === 'action' && e.turn === ev.turn && sameMon(e.actor, target) && toID(e.move) === 'endure' && !e.failed);
}

const MOLD_BREAKER = /^(Mold Breaker|Teravolt|Turboblaze)$/;

/**
 * One of theirs with a Mold Breaker as it made this move. The game shows it as it comes in (a check) or as it Mega Evolves,
 * and only for the forme it's in: a Gyarados has it once Mega, an Excadrill until then.
 */
function theirMoldBreaker(gen: Gen, battle: Battle, e: ActionEvent): boolean {
  const key = monKey(e.actor);
  const mega = !!e.before.mons[key]?.mega;
  // Its Mega's own, where it has just the one.
  const forme = mega ? gen.species.get(toID(`${battle.oppPreview[e.actor.slot]}-Mega`)) : undefined;
  if (forme) return MOLD_BREAKER.test((Object.values(forme.abilities ?? {})[0] as string | undefined) ?? '');
  return battle.events.some(x => {
    if (x.kind === 'check') return sameMon(x.mon, e.actor) && x.seenKind === 'ability' && x.mega === mega && MOLD_BREAKER.test(x.seen ?? '');
    return x.kind === 'reveal' && sameMon(x.mon, e.actor) && x.what === 'ability' && !x.negate && MOLD_BREAKER.test(x.value)
      && !!x.undo?.live.mons[key]?.mega === mega;
  });
}

/**
 * A hit logged with its HP unread that didn't land on it after all: a move whose target the game didn't say is logged on
 * each it may have hit. Its HP, next read, is what it was (a Disguise broken costs an eighth).
 */
function unreadMissed(battle: Battle, i: number, hit: HitResult, ev?: ActionEvent): boolean {
  if (!hit.unread || hit.beforeUnknown) return false;
  const key = monKey(hit.target);
  for (const later of battle.events.slice(i + 1)) {
    const c = later.kind === 'action' ? later.before.mons[key] : later.undo?.live.mons[key];
    if (c && !c.hpUnknown) return !c.hpEstimated && c.hp >= hit.hpBefore;
    if (ev && later.id === ev.id) return false;
  }
  const now = ev ? ev.before.mons[key] : battle.live.mons[key];
  return !!now && !now.hpUnknown && !now.hpEstimated && now.hp >= hit.hpBefore;
}

/**
 * Nothing in the battle so far (before `ev`, if given) has broken this one's Disguise, if it has one: the first hit to
 * land on it does, and takes an eighth of its HP whatever it would have done; it stays broken, out of battle too. One by
 * a Mold Breaker goes through it and leaves it up. Worked out from the battle, not kept
 * in its state, so it holds in battles saved before. (Till 15 Dec such a hit was "impossible given everything
 * else", and the board gave a KO chance to hits a Disguise was going to take.)
 */
export function disguiseUp(ctx: Pick<Ctx, 'gen' | 'fmt' | 'battle'>, target: MonRef, ev?: ActionEvent): boolean {
  const {gen, fmt, battle} = ctx;
  const breaker = (e: ActionEvent) => {
    const c = e.before.mons[monKey(e.actor)];
    if (c?.abilityNow !== undefined) return MOLD_BREAKER.test(c.abilityNow);
    if (e.actor.side === 'opp') return theirMoldBreaker(gen, battle, e);
    const set = battle.myTeam[e.actor.slot];
    return !!set && MOLD_BREAKER.test(mySpec(gen, fmt, set, c).ability ?? '');
  };
  for (const [i, e] of battle.events.entries()) {
    if (ev && e.id === ev.id) break;
    if (e.kind !== 'action' || !isDamagingMove(gen, e.move)) continue;
    if (e.hits.some(h => sameMon(h.target, target) && !h.noEffect && !unreadMissed(battle, i, h, ev)) && !breaker(e)) return false;
  }
  return true;
}

/**
 * The chance one of their items worked and its pop-up went unread: what an item that would have shown and didn't
 * (Life Orb, Leftovers, Rocky Helmet, a resist berry, White Herb, an Eject Button…; silence.ts) leaves of it. Measured,
 * not guessed: in the saved battles (8 Dec, .cache/replay/items.check.ts on the reader's own log), every pop-up of theirs
 * that was due where the item was known some other way was read, 90 of 90: Leftovers at the end of 34 turns it was out
 * and hurt, after its first, Life Orb after 27 moves that hurt something, after its first, and 29 one-use items (Focus
 * Sash, White Herb, resist berries, an Eject Button) whose line naming them was read. The rule of succession on none
 * missed in 90. Not 0, which no later reading could undo (8 Dec: a Regidrago's Dragon Energy, at 100% before and after,
 * had kept Life Orb at 40%). Their first showings aren't counted: each was read, or it wouldn't be known.
 */
export const POPUP_UNREAD = (0 + 1) / (90 + 2);

/**
 * A pop-up that would show with this hypothesis's item (`would`), and was shown or not: shown, it fits only an item that
 * shows it; not shown, one that would have went unread, at `unshown`.
 */
const shownOrNot = (shown: boolean, would: boolean, unshown: number) => (shown ? (would ? 1 : 0) : would ? unshown : 1);

/**
 * The mover's HP box says an item of the other side's, or its own, hurt it when the pop-up wasn't read: known before, read
 * after its move, and lower by more than what else it can have lost (`explained`; Infinity for its move's own recoil or
 * cost, which can hide anything). Then the pop-up not shown is no evidence (the box saying it happened is as likely
 * misread as the pop-up missed). Kept, unread, or its fall explained: the pop-up alone counts, at POPUP_UNREAD (8 Dec:
 * recoil from a move of mine had kept an Indeedee-F at 51% Rocky Helmet).
 */
function boxSpeaks(ev: ActionEvent, before: MonCondition, explained: number): boolean {
  if (ev.actorHpAfter === undefined || before.hpUnknown || before.hpEstimated) return false;
  return ev.actorHpAfter < before.hp - explained;
}

/** Its item works: held, neither Klutz nor Magic Room stopping it. */
const itemWorks = (v: {has: boolean; ability: string}, snap: Snapshot) => v.has && v.ability !== 'Klutz' && !snap.field.magicRoom;

export function actionLikelihoods(ctx: Ctx, ev: ActionEvent): SlotLikelihood[] {
  const {gen, fmt, battle} = ctx;
  const snap = hitState(ev);
  const out: SlotLikelihood[] = [];
  const aura = auras(ctx, snap);
  // A move whose damage isn't down to stats (Counter, Super Fang, a one-hit KO) is no evidence about them.
  const damaging = isDamagingMove(gen, ev.move) && !DAMAGE_NOT_FROM_STATS.has(toID(ev.move));
  const metronome = usesInARow(battle, ev);
  const moveData = dexMove(gen, ev.move);
  const fx = moveFx(ev.move);
  const contact = !!moveData?.flags?.contact || !!fx.ct;

  if (ev.actor.side === 'opp') {
    const slot = ev.actor.slot;
    const space = ctx.spaces[slot];
    if (!space) return out;
    const oppCond = condOf(snap, ev.actor, 100);
    const field = makeField(fmt.gameType, snap.field, 'opp', {helpingHand: ev.helpingHand, charge: oppCond.charged, ...aura});

    // Quick Claw / Quick Draw name themselves when they fire; asked and not shown is evidence too.
    if (ev.quick !== undefined) {
      const raw = new Float64Array(space.n);
      for (let h = 0; h < space.n; h++) {
        const v = hypView(fmt, space, h, oppCond);
        const {draw, claw} = quickChances(gen, ev.move, v.ability, v.has ? v.item : undefined);
        raw[h] = ev.quick === 'Quick Draw' ? draw : ev.quick === 'Quick Claw' ? claw : 1 - draw - claw;
      }
      out.push({slot, raw, kind: 'trigger', note: ev.quick ? `${ev.quick} let it move first` : 'no Quick Claw / Quick Draw'});
    }

    for (const hit of ev.hits) {
      if (hit.target.side !== 'me' || !damaging || hit.unread) continue;
      const set = battle.myTeam[hit.target.slot];
      if (!set) continue;
      const myCond = condOf(snap, hit.target, hit.hpBefore);
      // Either changed in a way the app doesn't follow (Transform…): the damage says nothing of its set.
      if (oppCond.odd || myCond.odd) continue;
      const spec = mySpec(gen, fmt, set, myCond);
      const defender = makePokemon(gen, spec, myCond, faintedCount(snap, 'me'), hit.hpBefore);
      const myMax = defender.maxHP();
      const myItem = heldItem(myCond, set.item);
      const survives = myItem === 'Focus Sash' || currentAbility(myCond, spec.ability) === 'Sturdy';
      const band = myItem === 'Focus Band';
      const mv = makeMove(gen, ev.move, {crit: hit.crit, hits: hitsOn(ev), targets: ev.targets, metronome, bp: powerFromHistory(gen, battle, ev.actor, ev.move, ev, hit.target)});
      // More than one hit (one the game rolls the count of and didn't say is at least two): no Focus Sash or Sturdy holds.
      const multi = mv.hits > 1;
      const times = takenTimes(myCond);
      const endured = enduring(battle, ev, hit.target);
      const disguise = defender.hasAbility('Disguise') && disguiseUp(ctx, hit.target, ev);

      const repr = (fi: number, item: string) => {
        const forme = space.formes[fi];
        const pre = !!forme.preMega && !oppCond.mega;
        const spread = forme.spreads[0];
        const a = makePokemon(gen, {
          species: pre ? forme.preMega! : forme.species, level: fmt.level, nature: spread.nature, evs: spread.evs, item,
          ability: pre ? forme.abilities[0] : forme.megaAbility ?? forme.abilities[0],
        }, oppCond, faintedCount(snap, 'opp'));
        return runCalc(gen, asLogged(a, mv), defender, mv, field);
      };
      const classes = itemClasses(space, repr, () => false);

      const raw = new Float64Array(space.n);
      const memo = new Map<string, number>();
      for (let h = 0; h < space.n; h++) {
        const v = hypView(fmt, space, h, oppCond);
        const cls = classes.get(`${space.f[h]}|${v.item}`) ?? v.item;
        const rel = relevantStats(gen, ev.move, 'attacker', v.ability);
        const key = `${space.f[h]}|${v.pre}|${rel.map(i => v.stats[i]).join('/')}|${cls}|${v.ability}`;
        let lik = memo.get(key);
        if (lik === undefined) {
          const attacker = makePokemon(gen, cls === 'n' ? {...v.spec, item: NO_ITEM} : v.spec, oppCond,
            faintedCount(snap, 'opp'), curHPFromPct(v.stats[0], oppCond.hp));
          const res = runCalc(gen, asLogged(attacker, mv), defender, mv, field, times, disguise);
          lik = myHitLikelihood(res.dist, hit, myMax, survives && !multi, band, endured);
          memo.set(key, lik);
        }
        raw[h] = lik;
      }
      // With the HP before unknown, the reading only resyncs it: no damage evidence (nor through a Protect, in part).
      if (!hit.beforeUnknown && !hit.pierced) out.push({slot, raw, kind: 'damage-dealt', note: `${ev.move} → ${set.species}`});

      // A status the move can't cause on its own points at the attacker's ability.
      if (hit.status && !hit.noEffect) {
        const st = hit.status;
        const sraw = new Float64Array(space.n);
        for (let h = 0; h < space.n; h++) {
          const a = hypView(fmt, space, h, oppCond).ability;
          const pm = moveStatusChance(ev.move, st, a === 'Serene Grace');
          const pa = attackerAbilityStatusChance(a, st, contact);
          sraw[h] = 1 - (1 - pm) * (1 - pa);
        }
        out.push({slot, raw: sraw, kind: 'status', note: `${set.species} got ${st} from ${ev.move}`});
      }
    }

    // Life Orb announces itself after every damaging hit, and its recoil shows in its HP box. Shown, it's Life Orb, whatever
    // was read of the hits.
    const dealt = ev.hits.some(x => x.target.side === 'me' && !x.noEffect && !x.unread
      && (x.beforeUnknown || x.fainted || x.healed || x.hpAfter < x.hpBefore));
    const seen = ev.actorTriggers.includes('lifeorb');
    if (damaging && (dealt || seen)) {
      // Not said: tapped in, there was none; narrated, its line went unread (POPUP_UNREAD), unless its box says it fell
      // to it (lower by more than its move's own recoil or cost, or a Rocky Helmet of mine shown, explain), it fainted at
      // its move (to a Rocky Helmet or Rough Skin first: no recoil then), or the move takes it out (Explosion; U-turn, Volt
      // Switch, Flip Turn: it can be gone before its box is read).
      const explained = fx.rc || fx.hpc || ev.actorTriggers.includes('helmet') ? Infinity : 0;
      const unsaid = !ev.narrated ? 0
        : fx.sd || fx.sw || ev.actorHpAfter === 0 || boxSpeaks(ev, oppCond, explained) ? 1 : POPUP_UNREAD;
      const raw = new Float64Array(space.n);
      for (let h = 0; h < space.n; h++) {
        const v = hypView(fmt, space, h, oppCond);
        const exempt = v.ability === 'Magic Guard' || (v.ability === 'Sheer Force' && !!moveData?.secondaries);
        const recoil = itemWorks(v, snap) && v.item === 'Life Orb' && !exempt;
        raw[h] = recoil ? (seen ? 1 : unsaid) : seen ? 0 : 1;
      }
      out.push({slot, raw, kind: 'trigger', note: seen ? 'Life Orb recoil' : 'no Life Orb recoil'});
    }

    // Its move on its partner: an item the game showed for the partner with it is the partner's (7 Dec: a Regice's
    // Weakness Policy, set off by its Sneasler's Rock Tomb, left the board guessing its item). One not shown says nothing
    // here: whether it would have is down to how the move did on it, not worked out for a move on its own side.
    for (const hit of ev.hits) {
      if (hit.target.side !== 'opp' || hit.target.slot === slot || hit.noEffect) continue;
      const shown = hit.triggers.filter(t => t === 'wp' || t === 'sitrus' || t === 'sash' || t === 'berry');
      const space = ctx.spaces[hit.target.slot];
      const cond = condOf(snap, hit.target, hit.hpBefore);
      // One given it (Trick) says nothing of its own.
      if (!shown.length || !space || cond.holds) continue;
      const raw = new Float64Array(space.n);
      for (let h = 0; h < space.n; h++) {
        const v = hypView(fmt, space, h, cond);
        const held = itemWorks(v, snap) ? v.item : '';
        raw[h] = shown.every(t => t === 'wp' ? held === 'Weakness Policy' : t === 'sitrus' ? held === 'Sitrus Berry'
          : t === 'sash' ? held === 'Focus Sash' || held === 'Focus Band' || v.ability === 'Sturdy'
          : berryApplies(held, moveData?.type ?? '', 2)) ? 1 : 0;
      }
      out.push({slot: hit.target.slot, raw, kind: 'trigger', note: `${shown.join(', ')} with its partner's ${ev.move}`});
    }
    return out;
  }

  // My move on an opponent.
  const set = battle.myTeam[ev.actor.slot];
  if (!set || !damaging) return out;
  const myCond = condOf(snap, ev.actor, 1);
  const mine = mySpec(gen, fmt, set, myCond);
  const attacker = makePokemon(gen, mine, myCond, faintedCount(snap, 'me'), myCond.hp || undefined);
  const field = makeField(fmt.gameType, snap.field, 'me', {helpingHand: ev.helpingHand, charge: myCond.charged, ...aura});
  const oppHits = ev.hits.filter(x => x.target.side === 'opp');
  // Narrated, a pop-up of theirs not shown: the chance it showed all the same, unread (not narrated: none, as entered).
  const unshown = ev.narrated ? POPUP_UNREAD : 0;
  // Unnerve (As One) on my side: no berry of theirs is eaten.
  const unnerve = snap.active.me.some(s => {
    const other = s === null ? undefined : battle.myTeam[s];
    const c = other && condOf(snap, {side: 'me', slot: s!}, 1);
    return !!c && /^(Unnerve|As One)/.test(currentAbility(c, mySpec(gen, fmt, other, c).ability) ?? '');
  });
  // Rocky Helmet on my contact: what keeps it off mine. Not shown: unread, as any pop-up of theirs, unless my box (read
  // to the HP point) says it hurt mine (lower by more than my move's own recoil or cost, or my Life Orb's, explain), or
  // mine fainted at its move (to a Rough Skin first, say: no helmet then).
  const myItem = heldItem(myCond, set.item);
  const myAbility = currentAbility(myCond, mine.ability);
  const padded = myAbility === 'Magic Guard' || myAbility === 'Long Reach' || myItem === 'Protective Pads' || (myItem === 'Punching Glove' && !!fx.pun);
  const orbLoss = myItem === 'Life Orb' && myAbility !== 'Magic Guard' && !(myAbility === 'Sheer Force' && !!moveData?.secondaries)
    ? Math.floor(attacker.maxHP() / 10) : 0;
  const helmetUnshown = !ev.narrated ? 0
    : ev.actorHpAfter === 0 || boxSpeaks(ev, myCond, fx.rc || fx.hpc ? Infinity : orbLoss) ? 1 : POPUP_UNREAD;

  for (const hit of oppHits) {
    const slot = hit.target.slot;
    const space = ctx.spaces[slot];
    if (!space) continue;
    const oppCond = condOf(snap, hit.target, hit.hpBefore);
    // Either changed in a way the app doesn't follow (Transform…): the damage says nothing of its set.
    if (myCond.odd || oppCond.odd) continue;
    // Its box unread: no damage evidence, nor any from a pop-up not shown (it may not have been this one that was hit);
    // one shown counts all the same (8 Dec: an Incineroar's Sitrus Berry, read on a hit whose box wasn't, kept at 61%).
    const miss = hit.unread ? 1 : unshown;
    const helmetMiss = hit.unread ? 1 : helmetUnshown;
    const mv = makeMove(gen, ev.move, {crit: hit.crit, hits: hitsOn(ev), targets: ev.targets, metronome, bp: powerFromHistory(gen, battle, ev.actor, ev.move, ev, hit.target)});
    // More than one hit (one the game rolls the count of and didn't say is at least two): no Focus Sash or Sturdy holds.
    const multi = mv.hits > 1;
    const times = takenTimes(oppCond);
    const endured = enduring(battle, ev, hit.target);
    const disguise = disguiseUp(ctx, hit.target, ev);
    const repr = (fi: number, item: string) => {
      const forme = space.formes[fi];
      const pre = !!forme.preMega && !oppCond.mega;
      const spread = forme.spreads[0];
      const stats = pre ? forme.preStats![0] : forme.stats[0];
      const d = makePokemon(gen, {
        species: pre ? forme.preMega! : forme.species, level: fmt.level, nature: spread.nature, evs: spread.evs, item,
        ability: pre ? forme.abilities[0] : forme.megaAbility ?? forme.abilities[0],
      }, oppCond, faintedCount(snap, 'opp'), curHPFromPct(stats[0], hit.hpBefore));
      return runCalc(gen, asLogged(attacker, mv), d, mv, field);
    };
    // Focus Sash and Focus Band change survival and Sitrus is tied to the HP threshold: none shows in the rolls.
    const classes = itemClasses(space, repr, item => item === 'Focus Sash' || item === 'Focus Band' || item === 'Sitrus Berry');

    const raw = new Float64Array(space.n);
    const trig = new Float64Array(space.n);
    const memo = new Map<string, {lik: number; type: string; eff: number}>();
    for (let h = 0; h < space.n; h++) {
      const v = hypView(fmt, space, h, oppCond);
      const cls = classes.get(`${space.f[h]}|${v.item}`) ?? v.item;
      const rel = relevantStats(gen, ev.move, 'defender', v.ability);
      const key = `${space.f[h]}|${v.pre}|${rel.map(i => v.stats[i]).join('/')}|${cls}|${v.ability}`;
      let m = memo.get(key);
      if (!m) {
        const spec = cls === 'n' ? {...v.spec, item: NO_ITEM} : v.spec;
        const defender = makePokemon(gen, spec, oppCond, faintedCount(snap, 'opp'), curHPFromPct(v.stats[0], hit.hpBefore));
        const res = runCalc(gen, asLogged(attacker, mv), defender, mv, field, times, disguise);
        const has = v.has;
        const survives = !multi && ((cls === 'Focus Sash' && has) || v.ability === 'Sturdy');
        m = {
          lik: oppHitLikelihood(res.dist, hit, res.maxHP, survives, battle.settings, cls === 'Sitrus Berry' && has, cls === 'Focus Band' && has, endured),
          type: res.moveType,
          eff: res.effectiveness,
        };
        memo.set(key, m);
      }
      raw[h] = m.lik;

      // Messages the defender's item would have produced (their absence is evidence too).
      let t = 1;
      const has = v.has;
      const works = itemWorks(v, snap);
      const tr = hit.triggers;
      const landed = !hit.noEffect;
      const berry = works && landed && !unnerve && berryApplies(v.item, m.type, m.eff);
      // Shown, it pins it; not shown, it would have been, unread.
      t *= shownOrNot(tr.includes('berry'), berry, miss);
      const wp = works && landed && v.item === 'Weakness Policy' && m.eff > 1 && !hit.fainted;
      t *= shownOrNot(tr.includes('wp'), wp, miss);
      if (tr.includes('sitrus') && !(has && v.item === 'Sitrus Berry')) t = 0;
      // "Hung on": a Focus Sash or Band, or Sturdy.
      if (tr.includes('sash') && !((has && (v.item === 'Focus Sash' || v.item === 'Focus Band')) || v.ability === 'Sturdy')) t = 0;
      // A guaranteed stat drop the user was asked about (Defiant, Competitive, Clear Amulet…).
      if (hit.reaction !== undefined && landed && !hit.fainted) {
        t *= announceLikelihood(hit.reaction, v.ability, has ? v.item : '', DROP_REACT, DROP_REACT_ITEMS);
      }
      if (contact && landed && oppHits.length === 1) {
        const helmet = works && v.item === 'Rocky Helmet' && !padded;
        t *= shownOrNot(ev.actorTriggers.includes('helmet'), helmet, helmetMiss);
        // Contact that left my attacker with a status: Flame Body, Static, Poison Point, Effect Spore.
        if (ev.actorStatus) t *= CONTACT_PUNISH[v.ability]?.[ev.actorStatus] ?? 0;
      }
      trig[h] = t;
    }
    if (!hit.unread && !hit.beforeUnknown && !hit.pierced) out.push({slot, raw, kind: 'damage-taken', note: `${set.species}'s ${ev.move}`});
    if (trig.some(x => x !== 1)) out.push({slot, raw: trig, kind: 'trigger', note: 'item / ability messages'});
  }
  return out;
}

// --- Turn order ----------------------------------------------------------------

export interface OppPair {
  first: ActionEvent;
  second: ActionEvent;
  /** The field when the first of them moved (with this turn's Mega Evolutions in place). */
  snap: Snapshot;
}

/** Speed/priority info for opponent hypothesis h acting with `moveName` under `snap`. */
export function oppOrderKey(
  ctx: Ctx, space: MonSpace, h: number, ref: MonRef, moveName: string, snap: Snapshot, memo: Map<string, [number, number]>,
  quick = false,
): [priority: number, speed: number] {
  const {gen, fmt} = ctx;
  const cond = condOf(snap, ref, 100);
  const v = hypView(fmt, space, h, cond);
  const speedItem = v.item === 'Choice Scarf' || v.item === 'Iron Ball' || v.item === 'Lagging Tail' || v.item === 'Full Incense'
    || (QP.has(v.ability) && v.item === 'Booster Energy') ? v.item : 'n';
  const statKey = QP.has(v.ability) ? v.stats.join('/') : v.stats[5];
  const key = `${space.f[h]}|${v.pre}|${statKey}|${speedItem}|${v.ability}|${moveName}|${quick}`;
  let r = memo.get(key);
  if (!r) {
    const mon = makePokemon(gen, speedItem === 'n' ? {...v.spec, item: NO_ITEM} : v.spec, cond, faintedCount(snap, 'opp'));
    const field = makeField(fmt.gameType, snap.field, 'opp');
    const bracket = movePriority(gen, moveName, v.ability, cond.hp >= 100, snap.field)
      + fractionalPriority(gen, moveName, v.ability, v.has ? v.item : undefined, quick);
    r = [bracket, finalSpeed(gen, mon, field)];
    memo.set(key, r);
  }
  return r;
}

/** Mega Evolution happens before anyone moves, whenever in the turn it was logged. */
function withMegas(snap: Snapshot, megas: MonRef[]): Snapshot {
  const missing = megas.filter(r => snap.mons[monKey(r)] && !snap.mons[monKey(r)].mega);
  if (!missing.length) return snap;
  const out = structuredClone(snap);
  for (const r of missing) out.mons[monKey(r)].mega = true;
  return out;
}

/** 1 if `first` acting before `second` is consistent, 0.5 on a speed tie, 0 otherwise. */
export function orderConsistency(first: [number, number], second: [number, number], trickRoom: boolean) {
  if (first[0] !== second[0]) return first[0] > second[0] ? 1 : 0;
  if (first[1] === second[1]) return 0.5;
  const faster = first[1] > second[1];
  return (trickRoom ? !faster : faster) ? 1 : 0;
}

/**
 * Speed evidence from the order of actions within one turn: every pair, compared on the
 * field as it was when the earlier one moved (Speed changes apply mid-turn). `megas` are
 * this turn's Mega Evolutions. Pairs between two opponents are returned separately; they
 * are applied later with a mean-field approximation because both sides are uncertain.
 */
export function turnOrderLikelihoods(ctx: Ctx, actions: ActionEvent[], megas: MonRef[] = []): {mine: SlotLikelihood[]; oppPairs: OppPair[]} {
  const {gen, fmt, battle} = ctx;
  const mine: SlotLikelihood[] = [];
  const oppPairs: OppPair[] = [];
  // Round after its partner's moves straight after it, whatever its Speed: its place says nothing of it.
  const roundAfter = (a: ActionEvent) => toID(a.move) === 'round' && actions.some(b => b !== a && b.actor.side === a.actor.side
    && b.actor.slot !== a.actor.slot && toID(b.move) === 'round' && !b.failed && actions.indexOf(b) < actions.indexOf(a));
  const ordered = actions.filter(a => a.ordered && !roundAfter(a));
  for (let i = 0; i < ordered.length; i++) {
    for (let j = i + 1; j < ordered.length; j++) {
      const A = ordered[i];
      const B = ordered[j];
      if (sameMon(A.actor, B.actor) || (A.actor.side === 'me' && B.actor.side === 'me')) continue;
      const snap = withMegas(A.before, megas);
      if (A.actor.side === 'opp' && B.actor.side === 'opp') {
        oppPairs.push({first: A, second: B, snap});
        continue;
      }
      const opp = A.actor.side === 'opp' ? A : B;
      const me = opp === A ? B : A;
      const space = ctx.spaces[opp.actor.slot];
      const set = battle.myTeam[me.actor.slot];
      if (!space || !set) continue;
      const myCond = condOf(snap, me.actor, 1);
      const spec = mySpec(gen, fmt, set, myCond);
      const myMon = makePokemon(gen, spec, myCond, faintedCount(snap, 'me'));
      const myMax = myMon.maxHP();
      const mineKey: [number, number] = [
        movePriority(gen, me.move, currentAbility(myCond, spec.ability)!, myCond.hp >= myMax, snap.field)
          + fractionalPriority(gen, me.move, currentAbility(myCond, spec.ability)!, heldItem(myCond, set.item), !!me.quick),
        finalSpeed(gen, myMon, makeField(fmt.gameType, snap.field, 'me')),
      ];
      const raw = new Float64Array(space.n);
      const memo = new Map<string, [number, number]>();
      for (let h = 0; h < space.n; h++) {
        const theirs = oppOrderKey(ctx, space, h, opp.actor, opp.move, snap, memo, !!opp.quick);
        raw[h] = opp === A
          ? orderConsistency(theirs, mineKey, snap.field.trickRoom)
          : orderConsistency(mineKey, theirs, snap.field.trickRoom);
      }
      mine.push({
        slot: opp.actor.slot,
        raw,
        kind: 'speed',
        note: opp === A ? `moved before ${set.species} (${mineKey[1]} Spe)` : `moved after ${set.species} (${mineKey[1]} Spe)`,
      });
    }
  }
  return {mine, oppPairs};
}
