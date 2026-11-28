/** Theirs that may come in this turn, for the board's columns. */
import {backOdds, eachOdds, type LeadTable} from '../../engine/leads';
import type {Battle} from '../../engine/types';
import {cameIn} from './Leads';

export interface Candidate {
  slot: number;
  /** How likely it's there to come in: one they brought, not fainted (certain once it has been seen). */
  p: number;
  seen: boolean;
}

/**
 * Theirs not on the field that may come in this turn, likeliest first: any seen before and still standing, then, while
 * some of the `bring` they brought haven't been seen, each of the rest by how likely it's one of those: in doubles from
 * the ladder's habits (the leads table), otherwise evenly.
 */
export function theirBench(battle: Battle, bring: number, table: LeadTable | null): Candidate[] {
  const live = battle.live;
  const active = live.active.opp;
  const order = cameIn(battle);
  const six = battle.oppPreview;
  const out: Candidate[] = order
    .filter(s => !active.includes(s) && (live.mons[`opp${s}`]?.hp ?? 1) > 0)
    .map(slot => ({slot, p: 1, seen: true}));
  const unseen = six.map((_, i) => i).filter(s => !order.includes(s));
  const left = Math.max(0, Math.min(bring, six.length) - order.length);
  if (left > 0 && unseen.length) {
    const each = table && active.length === 2 && six.length === 6 && six.every(Boolean) && order.length >= 2
      ? eachOdds(backOdds(table, six, order.slice(0, 2).map(s => six[s]), order.slice(2).map(s => six[s])))
      : null;
    for (const slot of unseen) {
      const p = Math.min(1, each ? each.get(six[slot]) ?? 0 : left / unseen.length);
      if (p >= 0.005) out.push({slot, p, seen: false});
    }
  }
  return out.sort((a, b) => b.p - a.p);
}
