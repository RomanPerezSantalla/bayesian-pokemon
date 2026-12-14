/**
 * What an item of theirs would have shown, and didn't. Each of these items shows its pop-up (and most a line naming it)
 * as it works: Leftovers and Black Sludge at the end of each turn it's hurt, a Toxic or Flame Orb at the end of a turn it
 * has no status, a White Herb at its first stat drop, an Eject Button at the first hit it lives through, a terrain's seed
 * as it comes in with the terrain up (the check on its way in taking in only its ability's pop-up). A pop-up the
 * reader misses happens about as often as POPUP_UNREAD, so its absence is evidence by that much (8 Dec: the replay check
 * found a Corviknight kept at 41% Leftovers through hurt turns without one, a Sneasler at 84% White Herb with its Close
 * Combat drops kept, Eject Buttons at 4–7% on Pokémon that stayed in after a hit).
 *
 * Their other items are counted with the move they go with (likelihood.ts): Life Orb, Rocky Helmet, the resist berries,
 * Weakness Policy.
 */
import {toID, isDamagingMove, type Gen} from '../data/dex';
import {SEEDS} from './abilities';
import {POPUP_UNREAD, hypView, mySpec, type Ctx} from './likelihood';
import {moveFx} from './moves';
import {monKey, type ActionEvent, type BattleEvent, type BoostID5, type MonCondition, type Snapshot} from './types';

export interface Silence {
  eventId: string;
  slot: number;
  note: string;
  raw: Float64Array;
}

/**
 * The chance their HP box showed no rise by the next move though Leftovers (Black Sludge) healed them as a turn ended.
 * Measured: in the battles since 3 Dec (14 Dec, the HP boxes as read since game 1.3), the box showed the heal before the
 * next move at all 35 turn ends whose Leftovers pop-up said it healed (12 of them its first, one net of its poison). The
 * box is read apart from the pop-up, so where it stayed, and nothing else at that turn's end could have taken the heal
 * back, the two missing count together (14 Dec: a Heatran left at 17% kept 99.8% Leftovers, its box at 17% three times
 * after a turn's end with no pop-up).
 */
export const HEAL_UNSHOWN = (0 + 1) / (35 + 2);

/** Abilities that keep a foe's move from lowering its stats, showing their own pop-up instead (any stat). */
const STOPS_DROPS = new Set(['Clear Body', 'White Smoke', 'Full Metal Body', 'Mirror Armor']);
/** Ones that keep one stat from falling. */
const STOPS_ONE: Partial<Record<string, BoostID5>> = {'Hyper Cutter': 'atk', 'Big Pecks': 'def'};

/** What keeps the orb's status off it: its types, its ability, the sun with Leaf Guard. */
function orbWorks(item: string, types: readonly string[], ability: string, snap: Snapshot): boolean {
  if (snap.field.terrain === 'Misty') return false;
  if (['Comatose', 'Purifying Salt', 'Shields Down'].includes(ability)) return false;
  if (ability === 'Leaf Guard' && snap.field.weather === 'Sun') return false;
  if (item === 'Toxic Orb') return !types.includes('Poison') && !types.includes('Steel') && !['Immunity', 'Pastel Veil'].includes(ability);
  return !types.includes('Fire') && !['Water Veil', 'Water Bubble', 'Thermal Exchange'].includes(ability);
}

/** Its types as hypothesis h has them now: changed ones (Soak…), else its forme's (a Mega's once evolved). */
function typesOf(gen: Gen, species: string, c: MonCondition): readonly string[] {
  return c.types ?? (gen.species.get(toID(species))?.types as readonly string[] | undefined) ?? [];
}

/** Stat drops a move always makes: its user's own (Close Combat), or on each foe it lands on (Icy Wind, Snarl). */
function selfDrops(move: string): BoostID5[] {
  return Object.entries(moveFx(move).sb ?? {}).filter(([, v]) => (v ?? 0) < 0).map(([k]) => k as BoostID5);
}
function foeDrops(move: string): BoostID5[] {
  const out = new Set<BoostID5>();
  for (const s of moveFx(move).sec ?? []) if (s.ch >= 100) for (const [k, v] of Object.entries(s.b ?? {})) if ((v ?? 0) < 0) out.add(k as BoostID5);
  return [...out];
}

export function silentItems(ctx: Ctx): Silence[] {
  const {fmt, gen, battle, spaces} = ctx;
  const events = battle.events as BattleEvent[];
  const out: Silence[] = [];
  /**
   * Hypotheses of one of theirs with an item that would have shown (Klutz keeps it from working): by POPUP_UNREAD, or by
   * `p` (by its ability) where more than its pop-up would have shown it.
   */
  const push = (
    eventId: string, slot: number, note: string, c: MonCondition, would: (item: string, ability: string, species: string) => boolean,
    p: (ability: string) => number = () => POPUP_UNREAD,
  ) => {
    const space = spaces[slot];
    if (!space) return;
    const raw = new Float64Array(space.n).fill(1);
    for (let h = 0; h < space.n; h++) {
      const v = hypView(fmt, space, h, c);
      if (v.has && v.ability !== 'Klutz' && would(v.item, v.ability, v.spec.species)) raw[h] = p(v.ability);
    }
    if (raw.some(x => x !== 1)) out.push({eventId, slot, note, raw});
  };
  /** One of theirs, holding its own item still: a given one (Trick) isn't evidence of its own, nor one the app can't follow. */
  const own = (c: MonCondition | undefined): c is MonCondition => !!c && c.hp > 0 && !c.itemGone && !c.holds && !c.odd;
  /** Anything moved after event i: the battle went on (its last turn has no end, and no one switches after it). */
  const later = (i: number) => events.slice(i + 1).some(e => e.kind === 'action');
  /** The events after i up to the next action: what a turn's end, or a hit, brought with it. */
  const after = (i: number) => {
    const next = events.findIndex((e, k) => k > i && e.kind === 'action');
    return events.slice(i + 1, next < 0 ? undefined : next);
  };
  const shown = (evs: BattleEvent[], slot: number, item: string) =>
    evs.some(e => e.kind === 'reveal' && e.what === 'item' && !e.negate && e.value === item && e.mon.side === 'opp' && e.mon.slot === slot);
  /** Where things stood by the first move after event i: the boxes as read since. */
  const byNextMove = (i: number): Snapshot => {
    const next = events.findIndex((e, k) => k > i && e.kind === 'action');
    return (next < 0 ? undefined : events[next].undo?.live) ?? battle.live;
  };
  const herbDone = new Set<number>();
  const orbDone = new Set<number>();
  const buttonDone = new Set<number>();
  // Leftovers once a time it's out: a wrong reading of who's out would otherwise count turn after turn, till a Leftovers
  // shown later couldn't undo it (8 Dec: a Camerupt's box, filed under an Avalugg-Hisui it had replaced, at 87% four turns).
  const leftDone = new Set<number>();

  events.forEach((ev, i) => {
    if (ev.kind === 'switch' && ev.side === 'opp' && ev.slotIn != null) leftDone.delete(ev.slotIn);
    // On its way in with a terrain up (its own, or there already), the seed for it shows after its ability's pop-up, the
    // one thing the check takes in (8 Dec: an Indeedee-F's Psychic Surge read, no seed, kept at 19% Psychic Seed).
    if (ev.kind === 'check') {
      const snap = ev.undo?.live;
      if (ev.mon.side !== 'opp' || ev.context !== 'entry' || ev.seenKind !== 'ability' || !ev.terrain || ev.itemGone || ev.skipped) return;
      if (!snap || snap.field.magicRoom) return;
      const c = snap.mons[monKey(ev.mon)];
      const seed = SEEDS[ev.terrain];
      if (!own(c) || shown(events.filter(e => e.turn === ev.turn), ev.mon.slot, seed)) return;
      push(ev.id, ev.mon.slot, `no ${seed} as it came in`, c, item => item === seed);
      return;
    }
    // A turn's end: Leftovers (Black Sludge) on one that's hurt, an orb on one with no status.
    if (ev.kind === 'endTurn') {
      const snap = ev.undo?.live;
      if (!snap || snap.field.magicRoom || !later(i)) return;
      const next = byNextMove(i);
      const then = after(i);
      for (const slot of snap.active.opp) {
        if (slot === null) continue;
        const c = snap.mons[`opp${slot}`];
        const c2 = next.mons[`opp${slot}`];
        // In its Dondozo (Commander), or out of the turn's end (fainted in it): nothing of its own shows.
        if (!own(c) || !c2 || c2.hp <= 0 || c.commanding !== undefined) continue;
        // Hurt, as its box read: Leftovers' pop-up would show. Not when its box rose by more than Grassy Terrain heals one
        // on the ground (a sixteenth), which says it healed and the pop-up went unread; nor when that heal, first, can have
        // left it full, with nothing for Leftovers to heal (at 93% or more, however the box rounds).
        const types = typesOf(gen, battle.oppPreview[slot] ?? '', c);
        const grassy = snap.field.terrain === 'Grassy' && !types.includes('Flying');
        const hurt = !c.hpUnknown && !c.hpEstimated && c.hp < (grassy ? 93 : 100);
        const rose = c2.hp - c.hp > (grassy ? 7 : 0);
        if (hurt && !rose && !leftDone.has(slot) && !shown(then, slot, 'Leftovers') && !shown(then, slot, 'Black Sludge')) {
          leftDone.add(slot);
          // Its box no higher by the next move says no heal came either (HEAL_UNSHOWN), where it was read (not the
          // board's own guess at a terrain's heal), it stayed out to be, and nothing else at the turn's end could have
          // taken the heal back: a status, a trap, Leech Seed, Salt Cure, the sandstorm, the sun on Dry Skin or Solar Power.
          const hurtToo = c.status === 'psn' || c.status === 'tox' || c.status === 'brn' || !!c.bound || !!c.seeded || !!c.salted
            || (snap.field.weather === 'Sand' && !types.some(t => t === 'Rock' || t === 'Ground' || t === 'Steel'));
          const went = then.some(e => e.kind === 'switch' && e.side === 'opp' && e.slotOut === slot);
          const box = !hurtToo && !went && !c2.hpEstimated && !c2.hpUnknown;
          const sun = snap.field.weather === 'Sun' || snap.field.weather === 'Harsh Sunshine';
          push(ev.id, slot, `no Leftovers at the end of turn ${ev.turn}`, c,
            (item, _a, species) => item === 'Leftovers' || (item === 'Black Sludge' && typesOf(gen, species, c).includes('Poison')),
            ability => (box && !(sun && (ability === 'Dry Skin' || ability === 'Solar Power')) ? POPUP_UNREAD * HEAL_UNSHOWN : POPUP_UNREAD));
        }
        // No status after its first turn's end on the field: no orb (once: the status it'd give stays).
        if (!c.status && !c2.status && !orbDone.has(slot) && !shown(then, slot, 'Toxic Orb') && !shown(then, slot, 'Flame Orb')) {
          orbDone.add(slot);
          push(ev.id, slot, `no status from an orb at the end of turn ${ev.turn}`, c,
            (item, ability, species) => (item === 'Toxic Orb' || item === 'Flame Orb') && orbWorks(item, typesOf(gen, species, c), ability, snap));
        }
      }
      return;
    }
    // Under Magic Room no item works, nor shows.
    if (ev.kind !== 'action' || !ev.narrated || ev.failed || ev.before.field.magicRoom) return;
    const act = ev as ActionEvent;
    const then = after(i);

    // Their own move's drop (Close Combat, Draco Meteor, Shell Smash): its White Herb would undo it.
    if (act.actor.side === 'opp') {
      const slot = act.actor.slot;
      const c = act.before.mons[monKey(act.actor)];
      const drops = selfDrops(act.move);
      const made = !isDamagingMove(gen, act.move) || act.hits.some(h => !h.noEffect);
      if (!drops.length || !made || act.charged || !own(c) || herbDone.has(slot)) return;
      herbDone.add(slot);
      const turn = events.filter(e => e.turn === act.turn);
      if (shown(turn, slot, 'White Herb') || drops.every(s => (c.boosts[s] ?? 0) <= -6)) return;
      push(act.id, slot, `no White Herb after its ${act.move}`, c, (item, ability) => item === 'White Herb' && ability !== 'Contrary');
      return;
    }

    // My move on theirs.
    const set = battle.myTeam[act.actor.slot];
    if (!set || !isDamagingMove(gen, act.move)) return;
    const myAbility = mySpec(gen, fmt, set, act.before.mons[monKey(act.actor)]).ability;
    const fx = moveFx(act.move);
    // Sheer Force drops what the move adds (its drops, an Eject Button's switch).
    const sheer = myAbility === 'Sheer Force' && !!fx.sec?.length;
    const drops = sheer ? [] : foeDrops(act.move);
    const theirs = act.hits.filter(h => h.target.side === 'opp');
    for (const hit of theirs) {
      const slot = hit.target.slot;
      const c = act.before.mons[monKey(hit.target)];
      if (hit.noEffect || hit.fainted || !own(c)) continue;
      // A drop it always makes, nothing shown (no White Herb, nor Clear Amulet stopping it).
      if (drops.length && hit.reaction == null && !drops.every(s => (c.boosts[s] ?? 0) <= -6)) {
        const first = !herbDone.has(slot);
        herbDone.add(slot);
        push(act.id, slot, `no White Herb or Clear Amulet after ${set.species}'s ${act.move}`, c, (item, ability) => {
          if (item === 'Clear Amulet') return true;
          if (item !== 'White Herb' || !first || ability === 'Contrary' || ability === 'Shield Dust' || STOPS_DROPS.has(ability)) return false;
          return drops.some(s => STOPS_ONE[ability] !== s);
        });
      }
      // Lived through the hit and stayed in, nothing shown: no Eject Button. Not when no one's left to come in, nor a
      // move that drags it out anyway.
      const bench = Object.entries(act.before.mons).filter(([k, x]) => k.startsWith('opp') && x.hp <= 0).length + act.before.active.opp.filter(s => s !== null).length < fmt.bring;
      const dragged = ['dragontail', 'circlethrow'].includes(toID(act.move));
      const left = then.some(e => e.kind === 'switch' && e.side === 'opp' && e.slotOut === slot);
      if (!sheer && !dragged && bench && !left && later(i) && !buttonDone.has(slot) && !shown(then, slot, 'Eject Button')) {
        buttonDone.add(slot);
        push(act.id, slot, `no Eject Button after ${set.species}'s ${act.move}`, c, item => item === 'Eject Button');
      }
    }
  });
  return out;
}
