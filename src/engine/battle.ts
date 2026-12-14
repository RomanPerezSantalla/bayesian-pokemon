/** Creating battles and keeping the "live" state in step with logged events. */
import {getGen, toID, type Gen} from '../data/dex';
import type {FormatData} from '../data/format';
import type {PokemonSet} from '../data/paste';
import {makePokemon} from './calc';
import {mySpec, defaultCondition} from './likelihood';
import type {Battle, FieldCondition, SideCondition, Snapshot} from './types';

export const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

export const emptySide = (): SideCondition => ({
  tailwind: false, reflect: false, lightScreen: false, auroraVeil: false, friendGuard: false,
});

export const emptyField = (): FieldCondition => ({trickRoom: false, gravity: false, me: emptySide(), opp: emptySide()});

export function myMaxHP(gen: Gen, fmt: FormatData, set: PokemonSet) {
  return makePokemon(gen, mySpec(gen, fmt, set)).maxHP();
}

export function initialSnapshot(fmt: FormatData, myTeam: PokemonSet[], oppCount: number): Snapshot {
  const gen = getGen(fmt.gen);
  const mons: Snapshot['mons'] = {};
  myTeam.forEach((set, i) => (mons[`me${i}`] = defaultCondition(myMaxHP(gen, fmt, set))));
  for (let i = 0; i < oppCount; i++) mons[`opp${i}`] = defaultCondition(100);
  const positions = fmt.gameType === 'doubles' ? 2 : 1;
  return {
    field: emptyField(),
    mons,
    active: {me: Array(positions).fill(null), opp: Array(positions).fill(null)},
  };
}

export function createBattle(fmt: FormatData, myTeam: PokemonSet[], oppPreview: string[], label: string): Battle {
  const now = Date.now();
  return {
    id: uid(),
    created: now,
    updated: now,
    formatId: fmt.id,
    label,
    myTeam,
    oppPreview,
    events: [],
    live: initialSnapshot(fmt, myTeam, oppPreview.length),
    turn: 1,
    settings: {hpMode: 'game', tolerance: 4},
  };
}

export const cloneSnapshot = (s: Snapshot): Snapshot => structuredClone(s);


/**
 * Yours brought to this battle, as far as it's known: the team preview's picks (all six if unset), and any that has been
 * on the field whatever those said (a misread pick); once `bring` of them have been, just those.
 */
/** A six as a key: the same six in any order. */
export const sixKey = (six: readonly string[]) => [...six].sort().join('|');

/** At most this many battles met before count (the newest). */
export const MET_BEFORE_MAX = 3;

/**
 * The battles before this one against the same six (all six known, in any order; the same format), with something
 * logged: newest first. Their sets then are likely their sets now (computeBeliefs' `past`).
 */
export function metBefore<T extends {id: string; created: number; formatId: string}>(
  battle: Battle, others: readonly T[], sixOf: (t: T) => readonly string[] | undefined, logged: (t: T) => boolean,
): T[] {
  const six = battle.oppPreview;
  if (six.length !== 6 || six.some(x => !x)) return [];
  const key = sixKey(six);
  return others
    .filter(o => o.id !== battle.id && o.formatId === battle.formatId && o.created < battle.created && logged(o) && sixKey(sixOf(o) ?? []) === key)
    .sort((a, b) => b.created - a.created)
    .slice(0, MET_BEFORE_MAX);
}

export function myPoolOf(battle: Battle, bring = 6): number[] {
  const seen = new Set<number>();
  for (const e of battle.events) if (e.kind === 'switch' && e.side === 'me' && e.slotIn !== null) seen.add(e.slotIn);
  for (const s of battle.live.active.me) if (s !== null) seen.add(s);
  if (seen.size >= bring) return [...seen].sort((a, b) => a - b);
  return [...new Set([...(battle.brought ?? battle.myTeam.map((_, i) => i)), ...seen])].sort((a, b) => a - b);
}

/**
 * A place of yours one that fainted is still in: one from the bench comes in for it at the turn's end, and moves the
 * next turn (14 Dec: choosing which, its hits weren't on the board).
 */
export function myPlaceToFill(battle: Battle): boolean {
  const live = battle.live;
  return live.active.me.some(s => s !== null && (live.mons[`me${s}`]?.hp ?? 1) <= 0);
}

/** Yours on the bench that could come in this turn (brought, not fainted), while any of yours are on the field. */
export function myBenchOf(battle: Battle, bring = 6): number[] {
  const live = battle.live;
  if (!live.active.me.some(s => s !== null)) return [];
  return myPoolOf(battle, bring).filter(s => !live.active.me.includes(s) && (live.mons[`me${s}`]?.hp ?? 1) > 0);
}

/**
 * Helping Hand used this turn, by side, as logged: it goes first (+5), so its partner's hits this turn have it.
 */
export function helpingHandThisTurn(battle: Battle): {me?: number; opp?: number} {
  const out: {me?: number; opp?: number} = {};
  for (const e of battle.events) {
    if (e.kind === 'action' && e.turn === battle.turn && !e.failed && toID(e.move) === 'helpinghand') out[e.actor.side] = e.actor.slot;
  }
  return out;
}
