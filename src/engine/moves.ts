/** Move side effects (compiled from @pkmn/dex by scripts/build-data.mjs). */
import raw from '../data/moves.gen.json';
import {toID} from '../data/dex';
import type {Boosts, Status} from './types';

export interface Secondary {
  /** Percent chance. */
  ch: number;
  st?: Status;
  /** One of these statuses at random (Dire Claw, Tri Attack). */
  any?: Status[];
  b?: Boosts;
  sb?: Boosts;
  fl?: 1;
}

export interface MoveFx {
  ct?: 1;
  snd?: 1;
  pun?: 1;
  self?: 1;
  st?: Status;
  sb?: Boosts;
  tb?: Boosts;
  sec?: Secondary[];
  w?: 'sun' | 'rain' | 'sand' | 'snow';
  tr?: 'electric' | 'grassy' | 'psychic' | 'misty';
  sc?: 'tailwind' | 'reflect' | 'lightscreen' | 'auroraveil';
  pw?: 'trickroom' | 'gravity' | 'magicroom' | 'wonderroom';
  /** Entry hazard set on the foe's side. */
  hz?: 'stealthrock' | 'spikes' | 'toxicspikes' | 'stickyweb';
  /** Hazards cleared: the user's side (Rapid Spin), both (Tidy Up; Defog, with the target's screens), or swapped (Court Change). */
  clr?: 'self' | 'all' | 'defog' | 'swap';
  /** The user faints: 1 always (Explosion), 2 once it hits (Memento, Final Gambit, Healing Wish). */
  sd?: 1 | 2;
  /** HP the user pays, as a fraction of its max (Substitute, Belly Drum, Steel Beam…). */
  hpc?: number;
  /** Stat stages set, copied, reset or swapped. */
  bo?: 'max' | 'curse' | 'haze' | 'clear' | 'copy' | 'invert' | 'swapdef' | 'swapatk';
  /** Items: the target's knocked off (Knock Off), stolen (Thief), eaten if a berry (Bug Bite); the user's thrown (Fling). */
  it?: 'knock' | 'steal' | 'eat' | 'fling';
  dr?: [number, number];
  rc?: [number, number];
  sw?: 1;
  heal?: 1;
  /** Priority, when not 0. */
  pr?: number;
  /** Hits, when the number varies: [fewest, most]. */
  mh?: [number, number];
  /** Showdown target, when not "normal" (the calc only has it for damaging moves). */
  tg?: string;
  /** Accuracy, when it can miss (below 100; the calc's data has none). */
  ac?: number;
  /** An attack that never misses (no accuracy check: past evasion and Bright Powder too). */
  nm?: 1;
  /** A two-turn move: it charges on the first (Solar Beam, Meteor Beam, Dig, Fly…). */
  chg?: 1;
}

const table = raw as unknown as Record<string, MoveFx>;
export const moveFx = (name: string): MoveFx => table[toID(name)] ?? {};

/**
 * Two-turn moves whose charge raises the user's stat before the hit: Electro Shot (fired at once in rain) and Meteor Beam
 * (with a Power Herb). A rise said during the move came before its damage, so its damage is taken with it.
 */
export const RISES_BEFORE_HIT: Readonly<Record<string, Boosts>> = {electroshot: {spa: 1}, meteorbeam: {spa: 1}};

/** Moves that leave their user open until it moves again, taking double damage: Glaive Rush. */
export const EXPOSES: ReadonlySet<string> = new Set(['glaiverush']);

/** Binding moves: the one they hit is held, and hurt at the end of each turn, for 4 or 5 turns (MonCondition.bound). */
export const BINDS: ReadonlySet<string> = new Set([
  'bind', 'wrap', 'firespin', 'whirlpool', 'sandtomb', 'clamp', 'infestation', 'magmastorm', 'snaptrap', 'thundercage',
]);

/** Moves that free their user from binding moves and Leech Seed (and clear its side's hazards). */
export const SPINS: ReadonlySet<string> = new Set(['rapidspin', 'mortalspin']);

/**
 * Attacking moves whose damage doesn't come from the stats the calc sees: retaliation (Counter,
 * Mirror Coat, Metal Burst, Comeuppance: the damage taken), a share of HP (Super Fang, Endeavor),
 * one-hit KOs, Beat Up (the party's Attack) and Spit Up (the Stockpiles). The calc gives them
 * nothing, so a hit logged with one says nothing about stats either way.
 */
export const DAMAGE_NOT_FROM_STATS: ReadonlySet<string> = new Set([
  'counter', 'mirrorcoat', 'metalburst', 'comeuppance', 'superfang', 'endeavor', 'fissure', 'guillotine', 'horndrill',
  'sheercold', 'beatup', 'spitup',
]);

/** Chance a hit of this move inflicts `status` by itself (Serene Grace doubles it). */
export function moveStatusChance(name: string, status: Status, sereneGrace = false): number {
  const fx = moveFx(name);
  if (fx.st === status) return 1;
  let miss = 1;
  for (const s of fx.sec ?? []) {
    let p = 0;
    if (s.st === status) p = s.ch / 100;
    else if (s.any?.includes(status)) p = s.ch / 100 / s.any.length;
    if (sereneGrace) p = Math.min(1, p * 2);
    miss *= 1 - p;
  }
  return 1 - miss;
}

/** Status inflicted on a Pokémon that makes contact with one holding this ability. */
export const CONTACT_PUNISH: Record<string, Partial<Record<Status, number>>> = {
  'Flame Body': {brn: 0.3},
  Static: {par: 0.3},
  'Poison Point': {psn: 0.3},
  'Effect Spore': {psn: 0.1, par: 0.1, slp: 0.1},
};

/** Chance the attacker's ability inflicts `status` with this hit. */
export function attackerAbilityStatusChance(ability: string, status: Status, contact: boolean) {
  if (ability === 'Poison Touch' && status === 'psn' && contact) return 0.3;
  if (ability === 'Toxic Chain' && status === 'tox') return 0.3;
  return 0;
}
