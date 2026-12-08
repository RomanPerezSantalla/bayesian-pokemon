/**
 * The basic view (the battle screen's default): the board side by side, with the turn order and what's up on the field
 * above it, big enough to read at a glance in the middle of a turn. The full view has the rest: HP values, the log, the
 * Intel panel's spreads.
 */
import {Fragment, useEffect, useState} from 'react';
import {STAT_LABELS, type BoostID, type Gen} from '../../data/dex';
import {megaFormeOf, preMegaSpecies} from '../../engine/likelihood';
import type {InferResult} from '../../engine/worker';
import {monKey, sameMon, type Battle, type FieldCondition, type MonRef, type SideID, type Weather} from '../../engine/types';
import {Sprite, TYPE_COLORS, pct} from '../common';
import {actedThisTurn} from './actions';
import {monLabel, oppSpecies} from './names';
import {nextToMove, pBefore, predictedOrder} from './order';

export type ViewMode = 'basic' | 'full';

/**
 * Where the view last chosen is kept: the full view with the battle it was chosen in ("full:<id>"), so a new battle
 * starts basic.
 */
const VIEW_KEY = 'bayesian-battle:view';
const fullOn = () => (history.state as {battleView?: string} | null)?.battleView === 'full';

/**
 * The battle screen's view: basic (the default) or full, as last chosen in this battle. The full view is an entry of
 * the browser's history of its own, so Back (the mouse's back button, Alt+←) goes to the basic view rather than off
 * the battle.
 */
export function useViewMode(battleId: string): [ViewMode, (mode: ViewMode) => void] {
  const [mode, setMode] = useState<ViewMode>(() => {
    try {
      return localStorage.getItem(VIEW_KEY) === `full:${battleId}` ? 'full' : 'basic';
    } catch {
      return 'basic';
    }
  });
  const keep = (next: ViewMode) => {
    setMode(next);
    try {
      localStorage.setItem(VIEW_KEY, next === 'full' ? `full:${battleId}` : 'basic');
    } catch {
      // Not kept: it's the basic view next time.
    }
  };
  useEffect(() => {
    if (mode !== 'full') return;
    if (!fullOn()) history.pushState({battleView: 'full'}, '');
    const onBack = () => {
      if (!fullOn()) keep('basic');
    };
    window.addEventListener('popstate', onBack);
    return () => window.removeEventListener('popstate', onBack);
  }, [mode]);
  // Leaving it by a click or a key takes its history entry away too (Back then does what it did before).
  const choose = (next: ViewMode) => (next === 'basic' && fullOn() ? history.back() : keep(next));
  return [mode, choose];
}

/**
 * Turns left, where known: " 3"; " 2 or 5" for one of theirs whose setter may hold what makes it last 8 (Light Clay, a
 * rock, Terrain Extender); " 3?" once it's past 5 turns that way, until the game shows which.
 */
export function turnsLeft(f: FieldCondition, key: string): string {
  const n = f.turns?.[key];
  if (!n) return '';
  const m = f.mayLast?.[key];
  return m ? (m.past ? ` ${n}?` : ` ${n} or ${n + 3}`) : ` ${n}`;
}

/** One effect up on the field: the field's or one side's, with the turns it has left (this one included) where known. */
export interface FieldEffect {
  key: string;
  label: string;
  side?: SideID;
  left: string;
  /** Its colour (a weather's or terrain's type colour), for the field's own. */
  tone?: string;
}

const WEATHER_TONE: Record<Weather, string> = {
  Sun: TYPE_COLORS.Fire, 'Harsh Sunshine': TYPE_COLORS.Fire, Rain: TYPE_COLORS.Water, 'Heavy Rain': TYPE_COLORS.Water,
  Sand: TYPE_COLORS.Rock, Snow: TYPE_COLORS.Ice, 'Strong Winds': TYPE_COLORS.Flying,
};
const TERRAIN_TONE = {Electric: TYPE_COLORS.Electric, Grassy: TYPE_COLORS.Grass, Psychic: TYPE_COLORS.Psychic, Misty: TYPE_COLORS.Fairy};
const SIDE_EFFECTS = [['tailwind', 'Tailwind'], ['reflect', 'Reflect'], ['lightScreen', 'Light Screen'], ['auroraVeil', 'Aurora Veil']] as const;

/** Everything up on the field: the weather, terrain and rooms, then theirs and yours (screens, Tailwind, hazards). */
export function fieldEffects(f: FieldCondition): FieldEffect[] {
  const left = (k: string) => turnsLeft(f, k).trim();
  const out: FieldEffect[] = [];
  if (f.weather) out.push({key: 'weather', label: f.weather, left: left('weather'), tone: WEATHER_TONE[f.weather]});
  if (f.terrain) out.push({key: 'terrain', label: `${f.terrain} Terrain`, left: left('terrain'), tone: TERRAIN_TONE[f.terrain]});
  if (f.trickRoom) out.push({key: 'trickRoom', label: 'Trick Room', left: left('trickRoom'), tone: '#a05cc8'});
  if (f.gravity) out.push({key: 'gravity', label: 'Gravity', left: left('gravity')});
  if (f.magicRoom) out.push({key: 'magicRoom', label: 'Magic Room', left: left('magicRoom')});
  if (f.wonderRoom) out.push({key: 'wonderRoom', label: 'Wonder Room', left: left('wonderRoom')});
  for (const side of ['opp', 'me'] as const) {
    const s = f[side];
    for (const [k, label] of SIDE_EFFECTS) if (s[k]) out.push({key: `${side}.${k}`, label, side, left: left(`${side}.${k}`)});
    if (s.stealthRock) out.push({key: `${side}.stealthRock`, label: 'Stealth Rock', side, left: ''});
    if (s.spikes) out.push({key: `${side}.spikes`, label: `Spikes${s.spikes > 1 ? ` ×${s.spikes}` : ''}`, side, left: ''});
    if (s.toxicSpikes) out.push({key: `${side}.toxicSpikes`, label: `Toxic Spikes${s.toxicSpikes > 1 ? ' ×2' : ''}`, side, left: ''});
    if (s.stickyWeb) out.push({key: `${side}.stickyWeb`, label: 'Sticky Web', side, left: ''});
  }
  return out;
}

/** "3 turns left (this one included)", "its last turn", "2 or 5 turns left (…)". */
function leftTitle(e: FieldEffect) {
  if (!e.left) return e.side ? `${e.label} on ${e.side === 'me' ? 'your' : 'their'} side, until it's cleared` : e.label;
  if (e.left === '1') return `${e.label}: its last turn`;
  if (e.left.includes('or')) return `${e.label}: ${e.left} turns left, this one included (8 in all if its setter holds the item that stretches it)`;
  if (e.left.endsWith('?')) return `${e.label}: past its 5 turns, so its setter holds the item that stretches it to 8 (${e.left.slice(0, -1)} left, as far as known)`;
  return `${e.label}: ${e.left} turns left, this one included`;
}

function EffectChip({e}: {e: FieldEffect}) {
  return (
    <span className={`gfx${e.side ? ` ${e.side}` : ''}`} style={e.tone ? ({'--tone': e.tone} as React.CSSProperties) : undefined} title={leftTitle(e)}>
      {e.label}
      {e.left && <b>{e.left === '1' ? 'last turn' : e.left}</b>}
    </span>
  );
}

/** What's up on the field, by whose, each with its turns left: the in-game banner shows one effect at a time. */
export function FieldNow({battle}: {battle: Battle}) {
  const all = fieldEffects(battle.live.field);
  const groups: [string, string, FieldEffect[]][] = [
    ['field', 'Field', all.filter(e => !e.side)],
    ['opp', 'Theirs', all.filter(e => e.side === 'opp')],
    ['me', 'Yours', all.filter(e => e.side === 'me')],
  ];
  if (!all.length) {
    return (
      <div className="glance-field">
        <span className="glance-label">Field</span>
        <span className="gfx none" title="No weather, terrain, rooms, screens, Tailwind or hazards">nothing up</span>
      </div>
    );
  }
  return (
    <div className="glance-field">
      {groups.filter(([, , list]) => list.length).map(([key, label, list]) => (
        <span key={key} className="glance-group">
          <span className={`glance-label ${key}`}>{label}</span>
          {list.map(e => <EffectChip key={e.key} e={e} />)}
        </span>
      ))}
    </div>
  );
}

export const STATUS_LABEL: Record<string, string> = {brn: 'BRN', par: 'PAR', psn: 'PSN', tox: 'TOX', slp: 'SLP', frz: 'FRZ'};
export const BOOSTS: BoostID[] = ['atk', 'def', 'spa', 'spd', 'spe'];

/**
 * Who moves first, among those on the field (same-priority moves): each with its Speed, its status and stat changes,
 * the order's sure steps as ›, the unsure ones with how likely; those that have moved this turn (or can't: came in,
 * flinched) faded, the next one ringed. Theirs counted as its Mega (the board's switch) shows as its Mega, its Speed with it. `skip`: those that don't
 * move this turn (those a what-if switches out); `onPick`: a tap on one, to log what it did (as Q W A S do).
 */
export function OrderStrip({gen, battle, result, skip = [], onPick}: {
  gen: Gen; battle: Battle; result: InferResult | null; skip?: MonRef[]; onPick?(ref: MonRef): void;
}) {
  const sorted = predictedOrder(battle, result).filter(r => !skip.some(x => x.side === r.ref.side && x.slot === r.ref.slot));
  if (sorted.length < 2) return null;
  const tr = battle.live.field.trickRoom;
  const anyMatchup = result ? Object.values(result.matchups)[0] : undefined;
  // Those still to move this turn, likeliest next first: not those that came in this turn, nor one that flinched.
  const left = nextToMove(battle, result);
  const next = left.find(x => sorted.some(r => sameMon(r.ref, x)));
  const speciesOf = (ref: MonRef) => {
    if (ref.side === 'opp') {
      const m = result?.matchups[ref.slot]?.mega;
      return m?.counted && (m.named || m.p > 0.5) ? m.forme : oppSpecies(battle, result?.mons, ref.slot);
    }
    const set = battle.myTeam[ref.slot];
    const mega = battle.live.mons[`me${ref.slot}`]?.mega || anyMatchup?.myMegas.includes(ref.slot);
    return mega ? megaFormeOf(gen, set) ?? set.species : preMegaSpecies(gen, set.species);
  };
  return (
    <div className="glance-order">
      <span className="glance-label" title={tr ? 'Trick Room: the slower moves first' : 'Same-priority moves (not Fake Out, Prankster…)'}>
        {tr ? 'Order · Trick Room' : 'Order'}
      </span>
      {sorted.map((r, i) => {
        const after = sorted[i + 1];
        const p = after ? pBefore(r, after, tr) : 1;
        const c = battle.live.mons[monKey(r.ref)];
        const moved = actedThisTurn(battle, r.ref);
        const done = !left.some(x => sameMon(x, r.ref));
        const isNext = !!next && sameMon(next, r.ref);
        const speed = r.lo === r.hi ? `${r.lo}` : `${r.lo}–${r.hi}`;
        const name = monLabel(battle, result?.mons, r.ref);
        const tags = [
          ...(c?.status ? [{key: 'st', text: STATUS_LABEL[c.status], cls: `st ${c.status}`}] : []),
          ...BOOSTS.filter(k => c?.boosts[k]).map(k => ({key: k, text: `${STAT_LABELS[k]}${c!.boosts[k]! > 0 ? '+' : ''}${c!.boosts[k]}`, cls: 'boost'})),
          ...(c?.bound ? [{key: 'bound', text: c.bound.move, cls: 'held'}] : []),
          ...(c?.seeded ? [{key: 'seed', text: 'Leech Seed', cls: 'held'}] : []),
          ...(c?.salted ? [{key: 'salt', text: 'Salt Cure', cls: 'held'}] : []),
        ];
        return (
          <Fragment key={`${r.ref.side}${r.ref.slot}`}>
            <button type="button" className={`runner ${r.ref.side}${done ? ' done' : ''}${isNext ? ' next' : ''}`} onClick={() => onPick?.(r.ref)}
              title={`${r.ref.side === 'me' ? 'Your' : 'Their'} ${name}: Speed ${speed}${r.lo !== r.hi ? ' (95% range)' : ''}${moved ? ', has moved this turn' : done ? ', won\'t move this turn (came in, or flinched)' : isNext ? ', next to move' : ''}${onPick ? ' · tap to log its move' : ''}`}>
              <Sprite gen={gen} species={speciesOf(r.ref)} />
              <span className="who">
                <span className="nm">{name}{moved && ' ✓'}</span>
                <span className="mono spe">{speed}</span>
              </span>
              {tags.length > 0 && (
                <span className="rtags">{tags.map(t => <span key={t.key} className={`tag ${t.cls}`}>{t.text}</span>)}</span>
              )}
            </button>
            {after && (
              <span className={`gsep${p > 0.98 ? '' : ' unsure'}`} title={p > 0.98 ? 'Surely first' : `First ${pct(p)} of the time`}>
                ›{p <= 0.98 && <small>{pct(p)}</small>}
              </span>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}
