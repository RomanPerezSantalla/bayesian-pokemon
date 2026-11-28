/** What the live-state bookkeeping (state.ts) knows of the opponent's abilities and items, from the beliefs. */
import {toID, type Gen} from '../data/dex';
import type {FormatData} from '../data/format';
import type {MonBelief} from './posterior';
import {OTHER_ITEM} from './prior';
import type {StateCtx} from './state';
import type {Battle, RevealEvent} from './types';

/** What of a belief that needs (the worker's summaries have it too). */
export type CtxBelief = Pick<MonBelief, 'abilities' | 'items' | 'formes' | 'megaAbilityOf'>;

/** Before any beliefs exist (battle start): the entry ability from the usage prior. */
function priorAbility(fmt: FormatData, preview: string) {
  // The base forme's entry carries the entry-ability split for Mega-capable species too.
  const top = (fmt.species[preview] ?? fmt.species[fmt.preview[preview]?.[0] ?? ''])?.abilities[0];
  return top ? {name: top[0], p: top[1]} : undefined;
}

export function stateCtx(fmt: FormatData, gen: Gen, battle: Battle, mons: (CtxBelief | null)[] | undefined): StateCtx {
  return {
    fmt, gen, battle,
    oppAbility: (slot, mega) => {
      // Mega Evolved: the Mega's one ability, from the forme the game named (its stone), the beliefs in or not (a Mega
      // Staraptor's Contrary, there for its Close Combat's stat line seconds later).
      const shown = mega ? [...battle.events].reverse().find((e): e is RevealEvent => e.kind === 'reveal' && e.what === 'forme' && !e.negate && e.mon.side === 'opp' && e.mon.slot === slot) : undefined;
      const own = shown ? Object.values(gen.species.get(toID(shown.value))?.abilities ?? {})[0] as string | undefined : undefined;
      if (own) return {name: own, p: 1};
      const m = mons?.[slot];
      if (mega && m) {
        // After Mega Evolving the ability is the Mega's own, known once the forme is.
        const forme = m.formes.find(x => x.p > 0.5 && m.megaAbilityOf[x.name]);
        if (forme) return {name: m.megaAbilityOf[forme.name], p: forme.p};
      }
      if (!m) return priorAbility(fmt, battle.oppPreview[slot]);
      const a = m.abilities.find(x => x.p > 0);
      return a ? {name: a.name, p: a.p} : undefined;
    },
    oppItem: slot => {
      const i = mons?.[slot]?.items[0];
      return i?.certain && i.name !== OTHER_ITEM ? i.name : undefined;
    },
  };
}

/**
 * The same, with one of theirs taken to have this ability and item for certain (one hypothesis of its): what the
 * live state would do with it, a switch-in's entry ability or how it takes an Intimidate. `item` '' for none.
 */
export function assuming(ctx: StateCtx, slot: number, ability: string, item: string): StateCtx {
  return {
    ...ctx,
    oppAbility: (s, mega) => (s === slot ? {name: ability, p: 1} : ctx.oppAbility(s, mega)),
    oppItem: s => (s === slot ? (item && item !== OTHER_ITEM ? item : undefined) : ctx.oppItem(s)),
  };
}
