/**
 * Trick Room's counter, in words, for the "Watch for" banner at team preview (beside each setter, in full on hover).
 * 6 Dec, the user: "the counterplay to know would be if theres a combination that kills the setter before they can pull
 * it off while warding against their partner". The worker works out every two of yours against each setter beside each
 * of their other five (combo.ts: Trick Room goes last, so it's whether your two hits take it first, through its Sash,
 * berry or Disguise, and past what its partner does: Fake Out, Follow Me, Wide Guard…); here they're weighed by how
 * often each partner leads beside it (the leads table), and the best two of yours that can play make the line: lead
 * them in case it leads.
 */
import type {PokemonSet} from '../../data/paste';
import type {ComboPlan, PairPlans} from '../../engine/combo';
import {pairKey} from '../../engine/comboKey';
import type {PairOdds} from '../../engine/leads';
import type {TrickRoomCounters} from '../../engine/worker';
import {pct} from '../format';

/** Theirs this likely to lead: lead your two in case it does; less likely, it's "should it lead". */
const LEAD_LIKELY = 0.4;
/** Your best two KO it this often (its partners counted): a plan; below, the best there is, said as such. */
const SURE_ENOUGH = 0.5;
/** Below this, none of yours KO it. */
const NO_KO = 0.05;
/** A partner's move is the danger when it costs your two this much (as often as that partner leads beside it). */
const DANGER_MIN = 0.05;
/** Another plan beside one partner is said when that partner leads beside it this often. */
const OTHER_PLAN_MIN = 0.15;

export interface TrickRoomLine {
  /** Their setter's slot. */
  slot: number;
  name: string;
  /** Its chance to lead (the leads table). */
  lead?: number;
  /** Your best two (team slots), if any two KO it at all. */
  mine?: [number, number];
  /** Their chance to KO it before Trick Room goes up, its partners counted (as often as each leads beside it). */
  ko: number;
  /** What to do about it. */
  line: string;
}

/** Each of its other five's chance to lead beside it (by their slot): from the leads table's pairs, else alike. */
export function partnersOf(six: readonly string[], setter: number, odds: readonly PairOdds[] | null): Map<number, number> {
  const out = new Map<number, number>();
  const others = six.map((_, i) => i).filter(i => i !== setter && six[i]);
  for (const p of others) out.set(p, odds?.find(o => o.pair.includes(six[setter]) && o.pair.includes(six[p]))?.p ?? 0);
  const total = [...out.values()].reduce((t, w) => t + w, 0);
  for (const p of others) out.set(p, total > 0 ? out.get(p)! / total : 1 / others.length);
  return out;
}

const list = (xs: readonly string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

/**
 * The lines, one for each setter worked out, when `counters` are for this six and team (and the setters still being
 * worked out). `pool`: yours that can play (those brought, once picked); `odds`: the leads table's pairs of their six.
 */
export function trickRoomLines(
  six: readonly string[], team: readonly PokemonSet[], pool: readonly number[], counters: TrickRoomCounters | null, odds: readonly PairOdds[] | null,
): {lines: TrickRoomLine[]; pending: number[]} {
  if (!counters || counters.six.join('|') !== six.join('|') || counters.team.join('|') !== team.map(s => s.species).join('|')) return {lines: [], pending: []};
  const each = new Map<string, number>();
  for (const {pair, p} of odds ?? []) for (const n of pair) each.set(n, (each.get(n) ?? 0) + p);
  const lines: TrickRoomLine[] = [];
  for (const [key, beside] of Object.entries(counters.setters)) {
    const slot = Number(key);
    const lead = odds ? each.get(six[slot]) : undefined;
    lines.push({slot, name: six[slot], ...(lead !== undefined ? {lead} : {}), ...lineFor(six, team, pool, slot, beside, partnersOf(six, slot, odds), lead, !!odds)});
  }
  return {lines, pending: counters.pending};
}

/** One setter's line, its plans beside each partner (`beside`) weighed by how often each leads beside it (`weights`). */
function lineFor(
  six: readonly string[], team: readonly PokemonSet[], pool: readonly number[], setter: number, beside: Record<number, PairPlans>,
  weights: Map<number, number>, lead: number | undefined, fromTable: boolean,
): {mine?: [number, number]; ko: number; line: string} {
  const name = six[setter];
  const nameOf = (slot: number) => team[slot]?.species ?? '?';
  const planOf = (p: number, mine: [number, number]): ComboPlan | undefined => beside[p]?.[pairKey(mine[0], mine[1])];
  const score = (mine: [number, number], of: 'ko' | 'free') => [...weights].reduce((t, [p, w]) => t + w * (planOf(p, mine)?.[of] ?? 0), 0);
  type Best = {mine: [number, number]; ko: number; free: number};
  let best: Best | null = null;
  let bestFree: Best | null = null;
  for (const a of pool) {
    for (const b of pool) {
      if (a >= b) continue;
      const mine: [number, number] = [a, b];
      const r = {mine, ko: score(mine, 'ko'), free: score(mine, 'free')};
      if (!best || r.ko > best.ko + 1e-9 || (r.ko > best.ko - 1e-9 && r.free > best.free)) best = r;
      if (!bestFree || r.free > bestFree.free) bestFree = r;
    }
  }
  const two = (mine: [number, number]) => `${nameOf(mine[0])} + ${nameOf(mine[1])}`;
  /** Its partners' moves that cost these two most, the costliest first (with what each leaves). */
  const dangers = (mine: [number, number]) => [...weights].flatMap(([p, w]) => {
    const plan = planOf(p, mine);
    return plan?.threat ? [{p, w, lost: w * (plan.free - plan.ko), plan, threat: plan.threat}] : [];
  }).filter(d => d.lost >= DANGER_MIN).sort((x, y) => y.lost - x.lost);

  if (!best || best.ko < NO_KO) {
    // Its partners' support is what stops them: say whose, and what your best two would do without it.
    if (bestFree && bestFree.free >= SURE_ENOUGH) {
      const by = [...new Set(dangers(bestFree.mine).map(d => `${six[d.p]}'s ${d.threat.move}`))].slice(0, 3);
      if (by.length) {
        return {ko: best?.ko ?? 0, line: `No two of yours KO ${name} before Trick Room goes up past its partners: ${list(by)} stop them (${two(bestFree.mine)} would otherwise, ${pct(bestFree.free)}).`};
      }
    }
    return {ko: best?.ko ?? 0, line: `No two of yours KO ${name} before Trick Room goes up.`};
  }
  const {mine} = best;

  /**
   * How the plan goes (`partner`: the name of the one it's against, where the plan is that one's alone): "Kingambit's
   * Iron Head and Gengar's Sludge Bomb KO it", or as a list (`said`): "Kingambit's Iron Head and Gengar's Sludge Bomb".
   */
  const how = (plan: ComboPlan, partner?: string, said = false) => {
    const fo = plan.atPartner;
    const hitters = plan.mine.flatMap((s, i) => (plan.moves[i] && s !== fo ? [`${nameOf(s)}'s ${plan.moves[i]}`] : []));
    const fake = fo !== undefined ? `${nameOf(fo)}'s Fake Out on ${partner ?? 'its partner'} first, then ` : '';
    const alone = hitters.length === 1 && fo === undefined ? ' alone' : '';
    return said ? `${fake}${list(hitters)}${alone}` : `${fake}${list(hitters)} ${hitters.length > 1 ? 'KO' : 'KOs'} it${alone}`;
  };
  // The plans beside each partner, the commonest first: the line's, then the others where those partners lead often.
  const groups = new Map<string, {plan: ComboPlan; w: number; partners: number[]}>();
  for (const [p, w] of weights) {
    const plan = planOf(p, mine);
    if (!plan || plan.ko < NO_KO) continue;
    const k = `${plan.moves.join('+')}|${plan.atPartner ?? ''}`;
    const g = groups.get(k);
    if (g) {
      g.w += w;
      g.partners.push(p);
    } else groups.set(k, {plan, w, partners: [p]});
  }
  const [main, ...rest] = [...groups.values()].sort((x, y) => y.w - x.w);
  // (One there is: a KO chance this high over its partners has one partner's at least as high.)
  if (!main) return {mine, ko: best.ko, line: `${two(mine)}: ${pct(best.ko)} to KO ${name} before Trick Room goes up.`};
  const parts: string[] = [];
  const said = `${how(main.plan, undefined, true)}, ${pct(best.ko)}.`;
  if (best.ko < SURE_ENOUGH) parts.push(`None of yours KO ${name} for sure before Trick Room goes up: your best, ${two(mine)} (${how(main.plan, undefined, true)}), ${pct(best.ko)}.`);
  else if (lead !== undefined && lead >= LEAD_LIKELY) parts.push(`Lead ${two(mine)} in case ${name} leads (${pct(lead)}): ${how(main.plan)} before Trick Room goes up, ${pct(best.ko)}.`);
  else if (lead !== undefined) parts.push(`Should ${name} lead (${pct(lead)}), ${two(mine)} KO it before Trick Room goes up: ${said}`);
  else parts.push(`${two(mine)} KO ${name} before Trick Room goes up: ${said}`);
  for (const g of rest) {
    const often = g.partners.filter(p => weights.get(p)! >= OTHER_PLAN_MIN);
    if (!often.length) continue;
    const w = often.reduce((t, p) => t + weights.get(p)!, 0);
    const ko = often.reduce((t, p) => t + weights.get(p)! * planOf(p, mine)!.ko, 0) / w;
    parts.push(`Beside ${list(often.map(p => six[p]))}: ${how(g.plan, often.length === 1 ? six[often[0]] : undefined)}, ${pct(ko)}.`);
  }
  // The partner that costs most, as often as it leads beside it: what it does, and what it leaves.
  const [danger] = dangers(mine);
  if (danger) {
    const t = danger.threat;
    const on = t.on !== undefined ? ` on ${nameOf(t.on)}` : '';
    const has = t.p < 0.995 ? ` (${pct(t.p)} of its sets)` : '';
    const leads = fromTable ? ` (${pct(danger.w)} of its leads)` : '';
    parts.push(`Watch ${six[danger.p]} beside it${leads}: its ${t.move}${has}${on} leaves you ${pct(t.ko)}.`);
  }
  return {mine, ko: best.ko, line: parts.join(' ')};
}
