/** Short readings of a damage matchup and a speed matchup, for badges and chips. */
import type {DamageMatchup, SpeedMatchup} from '../../engine/predict';
import {pct} from '../format';

/** "38–45%": the damage range as the calc community writes it. */
export function dmgRange(lo: number, hi: number): string {
  if (hi <= 0) return 'immune';
  const a = Math.round(lo);
  const b = Math.round(hi);
  return a === b ? `${a}%` : `${a}–${b}%`;
}

/**
 * "2 hits 38–45% (35%) · 3 hits…": a move the game rolls the hits of, with none told, each count's range and chance.
 * Nothing where it does nothing (immune, blocked).
 */
export function hitsLine(r: DamageMatchup): string {
  if (r.hi <= 0) return '';
  return (r.byHits ?? []).map(h => `${h.n} hit${h.n === 1 ? '' : 's'} ${dmgRange(h.lo, h.hi)} (${pct(h.p)})`).join(' · ');
}

export interface HitVerdict {
  text: string;
  cls: string;
  title?: string;
  /** Four hits or more: barely matters this turn. */
  weak?: boolean;
}

/**
 * What a hit means from the target's HP right now: its KO chance, or else how many such
 * hits it takes (2HKO, 2–3HKO…), read off the 95% damage range. `cur` is in % of max HP.
 */
export function hitVerdict(r: DamageMatchup, cur: number): HitVerdict {
  const bare = r.noItem ?? 0;
  if (bare >= 0.5) {
    return {text: bare >= 0.995 ? 'no item' : `no item ${pct(bare)}`, cls: 'none fails', title: `${bare >= 0.995 ? 'It holds no item' : `It likely holds no item (${pct(bare)})`}: ${r.move} fails`};
  }
  if (r.hi <= 0 && r.blocked) {
    return {text: 'blocked', cls: 'none', weak: true, title: 'A priority move can\'t reach it: Psychic Terrain shields it on the ground (or Armor Tail…)'};
  }
  if (r.hi <= 0) return {text: 'immune', cls: 'none', weak: true};
  if (r.ko >= 0.995) return {text: 'KO', cls: 'sure'};
  const decoy = r.disguise ?? 0;
  // (Breaking it costs an eighth of its HP: at about that much, the KO chance is what counts.)
  if (decoy >= 0.995 && r.ko <= 0.005) return {text: 'Disguise', cls: 'none', title: 'Its Disguise takes this hit (it loses 1/8 of its HP); the range is what the next one does'};
  const saves = r.sashSaves ?? 0;
  const holds = r.sturdySaves ?? 0;
  const sashed = [
    ...(saves >= 0.005 ? [`a Focus Sash would leave it at 1 HP in ${pct(saves)} of cases`] : []),
    ...(holds >= 0.005 ? [`Sturdy would in ${pct(holds)}`] : []),
    ...(decoy >= 0.005 ? [`its Disguise takes the hit in ${pct(decoy)}`] : []),
  ].join(', ');
  if (r.ko > 0.005) return {text: `KO ${pct(r.ko)}`, cls: r.ko >= 0.5 ? 'likely' : 'maybe', ...(sashed ? {title: `Its KO chance; ${sashed}`} : {})};
  if (r.sash) return {text: 'Sash', cls: 'maybe', title: 'Would KO, but your Focus Sash holds'};
  if (r.sturdy) return {text: 'Sturdy', cls: 'maybe', title: 'Would KO, but your Sturdy holds (1 HP left)'};
  if (saves >= 0.995) return {text: 'Sash', cls: 'maybe', title: 'Would KO, but its Focus Sash holds (1 HP left)'};
  if (holds >= 0.995) return {text: 'Sturdy', cls: 'maybe', title: 'Would KO, but its Sturdy holds (1 HP left)'};
  if (saves + holds >= 0.995) return {text: 'Sash', cls: 'maybe', title: 'Would KO, but its Focus Sash or Sturdy holds (1 HP left)'};
  const fewest = Math.max(2, Math.ceil(cur / r.hi));
  const most = r.lo > 0 ? Math.ceil(cur / r.lo) : Infinity;
  const cls = fewest === 2 ? 'hits close' : 'hits';
  const title = 'Hits to KO from its HP now, ignoring recovery';
  const weak = fewest >= 4;
  if (fewest >= 5) return {text: '5+HKO', cls, title, weak};
  if (most <= fewest) return {text: `${fewest}HKO`, cls, title, weak};
  if (most === fewest + 1) return {text: `${fewest}–${most}HKO`, cls, title, weak};
  return {text: `${fewest}+HKO`, cls, title, weak};
}

/** Poltergeist into one that may hold nothing (less likely than not: else it's the verdict), in words; else nothing. */
export function noItemNote(r: DamageMatchup): string {
  const bare = r.noItem ?? 0;
  return bare >= 0.005 && bare < 0.5 ? `It may hold no item (${pct(bare)}): ${r.move} would fail` : '';
}

/** Who moves first, yours or theirs (same-priority moves), named so there's no "it" to decode. */
export function speedVerdict(
  s: SpeedMatchup | undefined, trickRoom: boolean, names: {mine: string; opp: string},
): {text: string; cls: string} | null {
  if (!s) return null;
  // Under Trick Room the slower one moves first.
  const theyFirst = trickRoom ? 1 - s.pFaster - s.pTie : s.pFaster;
  if (theyFirst >= 1) return {text: `${names.opp} moves first`, cls: 'bad'};
  if (theyFirst + s.pTie <= 0) return {text: `${names.mine} moves first`, cls: 'good'};
  const pThem = theyFirst + s.pTie / 2;
  return pThem >= 0.5
    ? {text: `${names.opp} first ${pct(pThem)}`, cls: 'warn'}
    : {text: `${names.mine} first ${pct(1 - pThem)}`, cls: 'warn'};
}

/** "×2", "×½", "×0"; nothing for neutral. */
export function effText(eff: number): string {
  if (eff === 1) return '';
  if (eff === 0.5) return '×½';
  if (eff === 0.25) return '×¼';
  return `×${eff}`;
}
