import {Fragment, useState} from 'react';
import {isDamagingMove, move as dexMove, STAT_LABELS, toID, type Gen, type StatID} from '../../data/dex';
import type {FormatData} from '../../data/format';
import {myBenchOf, myPlaceToFill} from '../../engine/battle';
import {megaFormeOf, preMegaSpecies} from '../../engine/likelihood';
import {DAMAGE_NOT_FROM_STATS} from '../../engine/moves';
import type {DamageMatchup} from '../../engine/predict';
import {entryChange, entryEffect, inCommand, maxHPOf, myAbilityNow, myEntrySwitches} from '../../engine/state';
import type {Battle} from '../../engine/types';
import type {Helping, Hit, InferResult, SwitchIns, WhatIf} from '../../engine/worker';
import {Sprite, TypeTab, pct} from '../common';
import {stateCtx} from './actions';
import type {Candidate} from './bench';
import {megaLabel, monLabel, oppSpecies, spokenName} from './names';
import {dmgRange, hitsLine, hitVerdict, noItemNote} from './verdict';
import {DamageBar} from './visuals';

/**
 * How the board is laid out: one grid above the other (the full view), or side by side, sized to the window (the basic
 * view, Glance.tsx).
 */
export type BoardLayout = 'stack' | 'side';

/** One Pokémon a column stands for: on the field, or one that may come in. */
interface Col {
  key: string;
  slot: number;
  species: string;
  name: string;
  on: boolean;
  /** Its HP now, % of its max, and as shown. */
  hp: number;
  hpText: string;
  /** Theirs on the bench: how likely it's there to come in, and whether it has been seen. */
  p?: number;
  seen?: boolean;
  /** Its entry ability that changes this turn's hits (theirs: how likely it has it). */
  entry?: {ability: string; p: number};
  /** The hit from a row's move as labelled: undefined while switch-ins are still worked out, null where there's none. */
  hit(row: Row, label: string): DamageMatchup | null | undefined;
  /** Switch-ins from the battle as it was a moment ago (the new ones are coming). */
  stale?: boolean;
  /** Its Mega switch, or one per Mega it could be (Charizard's X and Y), if it can still Mega Evolve. */
  mega?: MegaSwitch[];
  /** Yours the what-if brings in: there to be hit, not moving this turn. */
  cameIn?: boolean;
  /** One that may have Helping Hand (theirs: how likely): counted as using it this turn or not, and the switch. */
  hh?: HHSwitch;
}

interface HHSwitch {
  on: boolean;
  /** On because it was logged using it this turn (not tapped). */
  logged?: boolean;
  p?: number;
  toggle?: () => void;
}

/** A Mega switch: on while the squares count it as Mega Evolving (into this one, of more than one). */
interface MegaSwitch {
  on: boolean;
  /** "Mega", or which where it could be more than one: "Mega X", "Mega Z" (Garchomp's other is plain "Mega"). */
  label: string;
  /** Its name in full ("Mega Charizard X"), where it could be more than one. */
  name?: string;
  /** How likely it's this one, where it could be more than one. */
  p?: number;
  /** Counted as this one for certain (you named it), not as its likeliest if it has a stone at all. */
  sure?: boolean;
  /** The weather or terrain it brings (Mega Charizard Y's Sun), there before anyone moves. */
  fx?: string;
  toggle?: () => void;
}

/** One of more than one counted as its likeliest, not for certain: how likely it is, shown on it too. */
const unsure = (m: MegaSwitch) => !!m.name && !m.sure && m.p !== undefined && m.p < 0.995;

function megaTitle(m: MegaSwitch, grid: 'col' | 'row') {
  const fx = m.fx ? `, its ${m.fx} before anyone moves` : '';
  const as = m.name ? `Mega Evolving into ${m.name} this turn (its stats, type, ability and moves${fx})` : `Mega Evolving this turn (its Mega's stats, type and ability${fx})`;
  const counts = grid === 'col' ? 'Every square counts it' : 'Its hits count it';
  if (m.on) {
    const unless = unsure(m) ? `, if it has its stone (${pct(m.p!)}; tap the other to count it as that one for certain)` : '';
    return `${counts} as ${as}${unless}: tap to ${grid === 'col' ? 'count it' : 'see them'} as it is`;
  }
  const tap = `tap to ${grid === 'col' ? 'count it' : 'see its hits'} as ${as}`;
  return m.name && m.p !== undefined ? `It's ${m.name} ${pct(m.p)} of the time: ${tap}, for certain` : `${counts} as it is, though it could Mega Evolve this turn: ${tap}`;
}

/**
 * Its Mega switches (one, or one per Mega it could be), ticked and coloured while the squares count it (28 Nov: "Mega"
 * and "no Mega" looked alike, and a tap meant to count the Mega took it away). One of more than one shows how likely it
 * is while off, and while on if it's counted only if it has its stone and mostly hasn't (Garchomp's Z); in a column,
 * narrow, by its letter alone ("☑ Y · Sun", "☐ X"), how likely in its title and its row's.
 */
function MegaTags({megas, grid}: {megas: MegaSwitch[]; grid: 'col' | 'row'}) {
  const short = grid === 'col' && megas.length > 1;
  return (
    <>
      {megas.map(m => (
        <button key={m.label} className={`tag mega-tag${m.on ? ' on' : ''}`} aria-pressed={m.on} disabled={!m.toggle} onClick={m.toggle} title={megaTitle(m, grid)}>
          {m.on ? '☑' : '☐'} {short ? m.label.replace(/^Mega (?=\S+$)/, '') : m.label}
          {m.name && m.p !== undefined && (m.on ? unsure(m) && m.p < 0.5 : !short) ? ` ${pct(m.p)}` : ''}
          {grid === 'col' && m.on && m.fx ? ` · ${m.fx}` : ''}
        </button>
      ))}
    </>
  );
}

/** The Helping Hand switch: ticked while its partner's hits count it (×1.5). */
function HHTag({hh, name}: {hh: HHSwitch; name: string}) {
  return (
    <button className={`tag mega-tag hh-tag${hh.on ? ' on' : ''}`} aria-pressed={hh.on} disabled={!hh.toggle} onClick={hh.toggle}
      title={hh.on
        ? `${hh.logged ? 'Logged using Helping Hand this turn, so counted' : 'Counted as using Helping Hand this turn'}: its partner's hits are ×1.5 (and it doesn't attack). Tap to count it as not`
        : `${name}${hh.p !== undefined && hh.p < 0.995 ? ` has Helping Hand ${pct(hh.p)} of the time` : ' has Helping Hand'}: tap to count its partner's hits with it (×1.5)`}>
      {hh.on ? '☑' : '☐'} HH{hh.p !== undefined && hh.p < 0.995 ? ` ${pct(hh.p)}` : ''}
    </button>
  );
}

/** A square before the what-if, where it reads otherwise: its verdict and range. */
interface Was {
  text: string;
  range: string;
}

/** A case of a move the turn decides (Round ×2, both darts): its label, and when it's so. */
interface Variant {
  label: string;
  note?: string;
}

/** One move a row stands for, from the attacker in `slot`, with the cases of it the turn decides. */
interface Row {
  key: string;
  slot: number;
  move: string;
  variants: Variant[];
  species: string;
  /** Its attacker's first row: its icon goes here. */
  first: boolean;
  /** Theirs: how likely it has the move, and whether it has been seen using it. */
  p?: number;
  revealed?: boolean;
  /** Its type as it lands, its hits' likeliest (Pixilate's Hyper Voice is Fairy), where the hits are in. */
  type?: string;
  /** Its attacker's first row, if it can still Mega Evolve: whether the squares count it so, and the switch. */
  mega?: Col['mega'];
  /** Its attacker's first row, if it may have Helping Hand: the switch. */
  hh?: HHSwitch;
  /** Its hits count its partner's Helping Hand (×1.5). */
  helped?: boolean;
  /** Yours on the bench, coming in for one that fainted: its hits on the next turn, when it moves. */
  back?: boolean;
  /** Its hits from the battle as it was a moment ago (the new ones are coming). */
  stale?: boolean;
}

const labelOf = (r: DamageMatchup) => r.label ?? r.move;
const find = (hits: Hit[] | undefined, slot: number, label: string) =>
  hits === undefined ? undefined : hits.find(h => h.slot === slot && labelOf(h.r) === label)?.r ?? null;

/** The rows for these attackers: each one's moves in the order its hits came (as its set has them, for yours). */
function rowsOf(slots: number[], hitsOf: (slot: number) => Hit[], speciesOf: (slot: number) => string): Row[] {
  return slots.flatMap(slot => {
    const moves = new Map<string, Variant[]>();
    const types = new Map<string, Map<string, number>>();
    for (const {r} of hitsOf(slot)) {
      const variants = moves.get(r.move) ?? [];
      moves.set(r.move, variants);
      if (r.label && r.label !== r.move && !variants.some(v => v.label === r.label)) variants.push({label: r.label, note: r.note});
      const t = types.get(r.move) ?? new Map<string, number>();
      types.set(r.move, t);
      if (r.type) t.set(r.type, (t.get(r.type) ?? 0) + 1);
    }
    const typeOf = (move: string) => [...(types.get(move) ?? [])].sort((a, b) => b[1] - a[1])[0]?.[0];
    return [...moves].map(([move, variants], i) => ({key: `${slot}|${move}`, slot, move, variants, species: speciesOf(slot), first: i === 0, type: typeOf(move)}));
  });
}

/** A variant's button text: what its label adds to the move's name ("×2"). */
const variantText = (v: Variant, move: string) => (v.label.startsWith(move) ? v.label.slice(move.length).trim() : v.label);

function shiftNote(gen: Gen, r: DamageMatchup, entry: string | undefined): string {
  const stat = dexMove(gen, r.move)?.category === 'Special' ? 'Sp. Atk' : 'Attack';
  return `Counted with the attacker's ${stat} ${r.shift! > 0 ? `+${r.shift}` : `−${-r.shift!}`} from ${entry ? `the ${entry}` : 'what came in'} (likeliest case).`;
}

function ColHead({gen, c, side}: {gen: Gen; c: Col; side: 'me' | 'opp'}) {
  const faint = c.p !== undefined && !c.seen && c.p < 0.4;
  return (
    <div className={`bcol${c.on ? ` on ${side}` : ''}${faint ? ' faint' : ''}`} title={c.name}>
      <Sprite gen={gen} species={c.species} />
      {c.on ? <span className="mono">{c.hpText}{c.cameIn ? ' · in' : ''}</span> : (
        <span>{c.p === undefined ? 'bench' : c.seen ? 'back ✓' : `back ${pct(c.p)}`}{c.hp < 100 ? ` · ${c.hpText}` : ''}</span>
      )}
      {c.on && <div className="bhp"><div style={{width: `${Math.max(0, Math.min(100, c.hp))}%`}} /></div>}
      {c.entry && <span className="entry">{c.entry.ability}{c.entry.p < 0.95 ? ` ${pct(c.entry.p)}` : ''}</span>}
      {c.mega && <MegaTags megas={c.mega} grid="col" />}
      {c.hh && <HHTag hh={c.hh} name={c.name} />}
    </div>
  );
}

function RowHead({gen, r, label, onVariant}: {gen: Gen; r: Row; label: string; onVariant(label: string): void}) {
  // The type it lands as (an -ate ability, Weather Ball…), as the game draws it, rather than the move's own.
  const own = dexMove(gen, r.move)?.type ?? 'Normal';
  const type = r.type ?? own;
  return (
    <div className="brow" title={type === own ? r.move : `${r.move}: ${type} as it lands (its own type is ${own})`}>
      {r.first ? <Sprite gen={gen} species={r.species} /> : <span className="gap" />}
      {r.mega && <MegaTags megas={r.mega} grid="row" />}
      {r.hh && <HHTag hh={r.hh} name={r.species} />}
      {r.first && r.helped && <span className="tag hh-mark" title="Its hits count its partner's Helping Hand (×1.5)">HH ×1.5</span>}
      <TypeTab type={type} />
      <span className="nm">{r.move}</span>
      {r.variants.map(v => (
        <button key={v.label} className={`bvar${label === v.label ? ' on' : ''}`} title={`${v.note ?? v.label}: tap to count it so${label === v.label ? ' (it is)' : ''}`}
          onClick={() => onVariant(label === v.label ? r.move : v.label)}>
          {variantText(v, r.move)}
        </button>
      ))}
      {r.p !== undefined && <small>{r.revealed ? '✓' : pct(r.p)}</small>}
    </div>
  );
}

/**
 * How likely their Focus Sash, or Sturdy, stops this hit's KO (or a Disguise does, past all but a Mold Breaker), where it's
 * worth a line (the KO is neither sure nor ruled out): "Sash 72%", "Sturdy 4%".
 */
function sashLine(r: DamageMatchup): string {
  if (r.ko <= 0.005 || r.ko >= 0.995) return '';
  return [['Sash', r.sashSaves ?? 0], ['Sturdy', r.sturdySaves ?? 0], ['Disguise', r.disguise ?? 0]].filter(([, p]) => (p as number) >= 0.005)
    .map(([what, p]) => `${what} ${pct(p as number)}`).join(' · ');
}

/** Poltergeist into one that may hold nothing, from a twentieth of the time (surely none is the verdict itself): "No item 10%". */
const noItemLine = (r: DamageMatchup) => ((r.noItem ?? 0) >= 0.05 && r.noItem! < 0.5 ? `No item ${pct(r.noItem!)}` : '');

/**
 * One square: the verdict from the target's HP then (a sure KO, a KO's chance with its bar, or how many such hits it
 * takes) and the damage range over rolls and the sets it may have; how likely a Focus Sash holds where it cuts the KO
 * chance, and what it read before the what-if where that changes it.
 */
function Cell({r, hp, sel, stale, was, onClick}: {
  r: DamageMatchup | null | undefined; hp: number; sel: boolean; stale?: boolean; was?: Was; onClick(): void;
}) {
  if (r === undefined) return <div className="cell wait" title="Working it out…">…</div>;
  if (r === null) return <div className="cell blank" />;
  const v = hitVerdict(r, hp);
  const chance = v.cls === 'likely' || v.cls === 'maybe';
  const range = r.hi > 0 ? dmgRange(r.lo, r.hi) : '';
  const sash = [sashLine(r), noItemLine(r)].filter(Boolean).join(' · ');
  const bare = noItemNote(r);
  const before = was ? `. Before the what-if: ${was.text}${was.range ? ` (${was.range})` : ''}` : '';
  return (
    <button className={`cell ${v.cls}${v.weak && !was ? ' weak' : ''}${sel ? ' sel' : ''}${stale ? ' stale' : ''}${was ? ' changed' : ''}`} onClick={onClick}
      title={`${range ? `${range} of its HP` : 'No effect'}${hp < 100 ? ` (it has ${Math.round(hp)}%)` : ''}: ${v.title ?? v.text}${bare ? `. ${bare}` : ''}${hitsLine(r) ? `. By hits: ${hitsLine(r)}` : ''}${before}`}>
      {chance && r.ko > 0 && <span className="fill" style={{width: `${r.ko * 100}%`}} />}
      <b>{v.text}</b>
      {range && <small>{range}</small>}
      {sash && <small className="sash">{sash}</small>}
      {was && <small className="was">was {was.text}</small>}
      {r.shift ? <span className="shift">{r.shift < 0 ? '↓' : '↑'}</span> : null}
    </button>
  );
}

function Grid({gen, side, cols, rows, sel, onSel, labelOf: chosen, onVariant, compact, wasOf}: {
  gen: Gen; side: 'mine' | 'theirs'; cols: Col[]; rows: Row[]; sel: string | null; onSel(key: string | null): void;
  labelOf(row: Row): string; onVariant(row: Row, label: string): void; compact: boolean;
  /** The square before the what-if, where it reads otherwise. */
  wasOf?(row: Row, label: string, col: Col): Was | undefined;
}) {
  const cell = compact ? 44 : 48;
  return (
    <div className="board-scroll">
      <div className={`board-grid ${side}`} style={{gridTemplateColumns: `minmax(${compact ? 104 : 118}px, max-content) repeat(${cols.length}, minmax(${cell}px, ${compact ? '9.5em' : '1fr'}))`}}>
        <div />
        {cols.map(c => <ColHead key={c.key} gen={gen} c={c} side={side === 'mine' ? 'opp' : 'me'} />)}
        {rows.map((r, i) => {
          const label = chosen(r);
          return (
            <Fragment key={r.key}>
              {/* Yours on the bench, once: under a line that says so. */}
              {r.back && !rows[i - 1]?.back ? (
                <div className="bgap back" title="Its hits next turn, if it comes in for the one that fainted">bench, if it comes in</div>
              ) : r.first && i > 0 && <div className="bgap" />}
              <RowHead gen={gen} r={r} label={label} onVariant={l => onVariant(r, l)} />
              {cols.map(c => {
                const hit = c.hit(r, label);
                const key = `${side}|${r.key}|${c.key}`;
                return <Cell key={c.key} r={hit} hp={hit?.hp ?? c.hp} sel={sel === key} stale={c.stale || r.stale} was={hit ? wasOf?.(r, label, c) : undefined}
                  onClick={() => onSel(sel === key ? null : key)} />;
              })}
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}

/**
 * The board: every hit this turn at a glance, by icon. Your moves (rows) into each of theirs (columns): the ones on the
 * field, then those that may come in, as they'd be hit on their way in (entry hazards, Intimidate, weather, terrain).
 * Their likely moves into each of yours, those on your bench as they'd come in. Each square is the verdict from its HP
 * then, with its damage range: a KO, its chance (the bar), or how many such hits it takes; green yours to land, red
 * theirs. A move whose power the turn decides (Round after its partner's…) has a button for that case. Tap a square
 * for its HP bar. Side by side (the basic view), both grids fit at once.
 *
 * A place of yours to fill (one fainted): yours on the bench that may come in for it are rows too, with their hits on
 * the next turn, when they move (and may Mega Evolve), and the columns of them count that turn too.
 *
 * What if: a switch-in of yours that changes the turn (its weather, terrain or Intimidate), or a Mega that brings a
 * weather or terrain, counted as done; the board is then that turn's (the one coming in there to be hit, not moving),
 * each square that reads otherwise than now outlined, with what it was.
 */
export function Board({gen, fmt, battle, result, switchIns, candidates, layout = 'stack', onMegaPlan, whatIf, onWhatIf, helping, onHelping}: {
  gen: Gen; fmt: FormatData; battle: Battle; result: InferResult | null; switchIns: SwitchIns | null; candidates: Candidate[];
  layout?: BoardLayout;
  onMegaPlan?(plan: NonNullable<Battle['megaPlan']>): void;
  /** The what-if asked for (the result says which one it's for), and how to ask for another or none. */
  whatIf?: WhatIf | null;
  onWhatIf?(whatIf: WhatIf | null): void;
  /** Helping Hand counted (asked: the result says what it counts), and how to change it. */
  helping?: Helping | null;
  onHelping?(helping: Helping | null): void;
}) {
  const [sel, setSel] = useState<string | null>(null);
  const [allMoves, setAllMoves] = useState(false);
  /** The case each row is counted as (its label), where it's not the move's own. */
  const [cases, setCases] = useState<Record<string, string>>({});
  if (!result) return null;
  // The turn shown: the battle's, or the what-if's (its switch made).
  const w = result.whatIf;
  const view: Battle = w ? {...battle, live: w.live} : battle;
  const live = view.live;
  // Those it brings in (there to be hit, not moving) and those it takes out (gone, and can't come back this turn).
  const idle = w ? w.switches.map(x => x.in) : [];
  const gone = w ? w.switches.map(x => x.out) : [];
  // Theirs it brings in (there to be hit, not moving) and takes out (gone for this turn).
  const theirIdle = w?.theirs?.map(x => x.in) ?? [];
  const theirMoved = w?.theirs?.flatMap(x => [x.in, x.out]) ?? [];
  // (Not a Tatsugiri inside its Dondozo: it can't be hit, and doesn't move.)
  const alive = (key: string) => (live.mons[key]?.hp ?? 1) > 0;
  const mine = live.active.me.filter((s): s is number => s !== null && alive(`me${s}`) && !inCommand(live, {side: 'me', slot: s}));
  const theirs = live.active.opp.filter((s): s is number => s !== null && alive(`opp${s}`) && !!result.matchups[s] && !inCommand(live, {side: 'opp', slot: s}));
  // A place of yours to fill: those on the bench that may come in for it (not those the what-if took out).
  const filling = myPlaceToFill(view);
  const back = filling ? myBenchOf(view, fmt.bring).filter(s => !gone.includes(s)) : [];
  if ((!mine.length && !back.length) || !theirs.length) return null;
  const side = layout === 'side';
  const ctx = stateCtx(fmt, gen, view, result.mons);
  const fresh = switchIns?.reqId === result.reqId;
  const mu0 = result.matchups[theirs[0]];
  const plan = battle.megaPlan;
  const caseOf = (r: Row) => cases[r.key] ?? r.move;
  const setCase = (r: Row, label: string) => setCases(c => ({...c, [r.key]: label}));
  const myName = (slot: number) => monLabel(battle, result.mons, {side: 'me', slot});

  /** Theirs: its likeliest entry ability that changes the turn, and how likely it has it. */
  const theirEntry = (slot: number) => {
    const a = (result.mons[slot]?.abilities ?? []).filter(x => x.p > 0 && entryEffect(x.name)).sort((x, y) => y.p - x.p)[0];
    return a ? {ability: a.name, p: a.p} : undefined;
  };
  // Theirs as the squares count it: its likely Mega (or the one you named) where that's counted, and its icon then;
  // else as it is.
  const theirNow = (slot: number) => {
    const m = result.matchups[slot]?.mega;
    return m?.counted && (m.named || m.p > 0.5) ? m.forme : oppSpecies(battle, result.mons, slot);
  };
  /** Theirs: its moves as the squares take them (as the Mega counted, of more than one), else as believed. */
  const theirMoves = (slot: number) => result.matchups[slot]?.moves ?? result.mons[slot]?.moves;
  const mySpecies = (slot: number) => {
    const set = battle.myTeam[slot];
    return live.mons[`me${slot}`]?.mega || mu0.myMegas.includes(slot) ? megaFormeOf(gen, set) ?? set.species : preMegaSpecies(gen, set.species);
  };
  // As it is now: a Mega only if it has evolved already (one coming in can't on its way in).
  const asItIs = (slot: number) => {
    const set = battle.myTeam[slot];
    return battle.live.mons[`me${slot}`]?.mega ? megaFormeOf(gen, set) ?? set.species : preMegaSpecies(gen, set.species);
  };
  /** What a Mega of yours brings with it before anyone moves (its weather or terrain), if anything. */
  const myMegaFx = (slot: number) => {
    const forme = megaFormeOf(gen, battle.myTeam[slot]);
    const ability = forme ? Object.values(gen.species.get(toID(forme))?.abilities ?? {})[0] as string | undefined : undefined;
    return ability === 'Intimidate' ? undefined : entryEffect(ability);
  };
  // Helping Hand: theirs with it 15% of the time or more (or seen using it), yours with it in the set, on the field with a
  // partner beside them. One a side: counting one uncounts another.
  const hhAsked = helping ?? {};
  const hhShown = result.helping ?? {};
  const hhOf = (side: 'me' | 'opp', slot: number): HHSwitch | undefined => {
    const field = live.active[side].filter((x): x is number => x !== null && alive(`${side}${x}`));
    if (!field.includes(slot) || field.length < 2 || (side === 'me' ? idle : theirIdle).includes(slot)) return undefined;
    let p: number | undefined;
    if (side === 'opp') {
      const m = theirMoves(slot)?.find(x => x.name === 'Helping Hand');
      if (!m || (!m.revealed && m.p < 0.15)) return undefined;
      p = m.revealed ? 1 : m.p;
    } else if (!battle.myTeam[slot]?.moves.some(x => toID(x) === 'helpinghand')) return undefined;
    // As tapped, else as the result counts it: one logged this turn is, untapped.
    const counted = hhAsked[side] !== undefined ? hhAsked[side] : hhShown[side];
    const on = counted === slot;
    return {on, logged: on && hhAsked[side] === undefined, p, toggle: onHelping && (() => onHelping({...hhAsked, [side]: on ? null : slot}))};
  };
  /** Its hits count its partner's Helping Hand (as the result shows). */
  const isHelped = (side: 'me' | 'opp', slot: number) => {
    const by = hhShown[side];
    return by !== null && by !== undefined && by !== slot && live.active[side].includes(by);
  };
  /** Yours on the bench that could Mega Evolve once in for one that fainted (the next turn): your side's Mega unused. */
  const myMegaUsed = Object.entries(live.mons).some(([k, c]) => k.startsWith('me') && c.mega);
  const canNext = (slot: number) => back.includes(slot) && !myMegaUsed && !!megaFormeOf(gen, battle.myTeam[slot]);
  /** Yours that can still Mega Evolve: counted so or not, and the switch (one Mega a side: counting it uncounts another). */
  const myMegaSwitch = (slot: number): MegaSwitch[] => {
    const on = mu0.myMegas.includes(slot);
    return [{on, label: 'Mega', fx: myMegaFx(slot), toggle: onMegaPlan && (() => onMegaPlan({...plan, me: on ? null : slot}))}];
  };
  /**
   * Theirs that can still Mega Evolve, the same; one switch per Mega it could be (Charizard's X and Y), the one counted
   * on: tapping another counts it as that one instead (for certain), tapping the one on counts it as it is.
   */
  const theirMegaSwitch = (slot: number): MegaSwitch[] | undefined => {
    const m = result.matchups[slot]?.mega;
    // (Not once this turn's moves have begun: its Mega Evolutions are over.)
    if (!m || m.settled) return undefined;
    const fxOf = (forme: string) => {
      const ability = result.mons[slot]?.megaAbilityOf[forme];
      return ability === 'Intimidate' ? undefined : entryEffect(ability);
    };
    const set = (v: boolean | string) => onMegaPlan && (() => onMegaPlan({...plan, opp: {...plan?.opp, [slot]: v}}));
    if (!m.formes) return [{on: m.counted, label: 'Mega', fx: fxOf(m.forme), toggle: set(!m.counted)}];
    return m.formes.map(f => {
      const on = m.counted && m.forme === f.name;
      return {on, label: megaLabel(f.name), name: spokenName(f.name), p: f.p, sure: on && m.named, fx: fxOf(f.name), toggle: set(on ? false : f.name)};
    });
  };
  const myCol = (slot: number, on: boolean): Col => {
    const max = maxHPOf(ctx, live, {side: 'me', slot});
    const hp = live.mons[`me${slot}`]?.hp ?? max;
    const sw = switchIns?.intoMine[slot];
    const cameIn = idle.includes(slot);
    const ability = myAbilityNow(gen, fmt, battle, slot, live);
    return {
      key: `me${slot}`, slot, name: myName(slot),
      species: (on && !cameIn) || canNext(slot) ? mySpecies(slot) : asItIs(slot),
      on, hp: (100 * hp) / max, hpText: `${hp}/${max}`, stale: !on && !fresh, cameIn,
      entry: on ? (cameIn && entryEffect(ability) ? {ability: ability!, p: 1} : undefined) : sw?.entry,
      hit: (row, label) => (on ? find(result.matchups[row.slot]?.theirs, slot, label) : find(sw?.hits, row.slot, label)),
      mega: (on && mu0.myCan.includes(slot)) || canNext(slot) ? myMegaSwitch(slot) : undefined,
      hh: on ? hhOf('me', slot) : undefined,
    };
  };
  const theirCol = (slot: number, cand?: Candidate): Col => {
    const hp = live.mons[`opp${slot}`]?.hp ?? 100;
    const mu = result.matchups[slot];
    const sw = switchIns?.intoTheirs[slot];
    const on = !cand;
    const species = on ? theirNow(slot) : oppSpecies(battle, result.mons, slot);
    const cameIn = theirIdle.includes(slot);
    return {
      key: `opp${slot}`, slot, species, name: spokenName(species), cameIn,
      on, hp, hpText: `${hp}%`, p: cand?.p, seen: cand?.seen, stale: !on && !fresh,
      entry: on ? (cameIn ? theirEntry(slot) : undefined) : sw?.entry,
      hit: (row, label) => (row.back
        ? (on ? find(switchIns?.fromMine?.[row.slot]?.hits, slot, label) : null)
        : on ? find(mu?.mine, row.slot, label) : find(sw?.hits, row.slot, label)),
      mega: on ? theirMegaSwitch(slot) : undefined,
      hh: on ? hhOf('opp', slot) : undefined,
    };
  };

  // You hit: your moves into theirs on the field, then the likelier to come in (a few; not those a what-if moves). Not
  // from one just come in.
  const youCols = [
    ...theirs.map(s => theirCol(s)), ...candidates.filter(c => c.p >= 0.1 && !theirMoved.includes(c.slot)).slice(0, 4).map(c => theirCol(c.slot, c)),
  ];
  const fieldRows = rowsOf(mine.filter(s => !idle.includes(s)), s => theirs.flatMap(o => result.matchups[o].mine.filter(h => h.slot === s)), mySpecies)
    .map(r => (r.first ? {...r, mega: mu0.myCan.includes(r.slot) ? myMegaSwitch(r.slot) : undefined, hh: hhOf('me', r.slot), helped: isHelped('me', r.slot)} : r));
  // Those that may fill a place, as they'd hit the next turn; their attacks as their sets have them until that's in.
  const backRows = back.flatMap(s => {
    const from = switchIns?.fromMine?.[s];
    const rows: Row[] = from
      ? rowsOf([s], () => theirs.flatMap(o => from.hits.filter(h => h.slot === o)), mySpecies)
      : battle.myTeam[s].moves.filter(m => isDamagingMove(gen, m) && !DAMAGE_NOT_FROM_STATS.has(toID(m)))
        .map((m, i) => ({key: `${s}|${m}`, slot: s, move: m, variants: [], species: mySpecies(s), first: i === 0}));
    return rows.map(r => ({
      ...r, back: true, stale: !!from && !fresh, ...(r.first ? {mega: canNext(s) ? myMegaSwitch(s) : undefined, helped: isHelped('me', s)} : {}),
    }));
  });
  const youRows = [...fieldRows, ...backRows];

  // They hit: their likeliest moves into yours on the field and on your bench (not those the what-if took out: they
  // can't come back this turn); the rest a tap away.
  const theyCols = [...mine.map(s => myCol(s, true)), ...myBenchOf(view, fmt.bring).filter(s => !gone.includes(s)).map(s => myCol(s, false))];
  const moveP = (slot: number, move: string) => theirMoves(slot)?.find(m => m.name === move);
  const allTheirRows = rowsOf(theirs.filter(s => !theirIdle.includes(s)), s => result.matchups[s].theirs, theirNow).map(r => {
    const m = moveP(r.slot, r.move);
    return {...r, p: m?.p ?? 0, revealed: m?.revealed};
  });
  const threat = (r: Row) => Math.max(0, ...mine.map(s => find(result.matchups[r.slot].theirs, s, r.move)?.ko ?? 0));
  const shown = new Set<string>();
  for (const s of theirs) {
    const own = allTheirRows.filter(r => r.slot === s).sort((a, b) => b.p! - a.p!);
    own.forEach((r, i) => {
      if (allMoves || i < 4 || (r.p! >= 0.1 && threat(r) >= 0.5)) shown.add(r.key);
    });
  }
  const theyRows = theirs.flatMap(s => {
    const own = allTheirRows.filter(r => r.slot === s && shown.has(r.key)).sort((a, b) => b.p! - a.p!);
    return own.map((r, i) => ({
      ...r, first: i === 0, mega: i === 0 ? theirMegaSwitch(s) : undefined, hh: i === 0 ? hhOf('opp', s) : undefined, helped: i === 0 && isHelped('opp', s),
    }));
  });
  const hidden = allTheirRows.length - theyRows.length;

  // What-if: each square as it reads without it (the battle's own matchups, and its switch-ins once they're there).
  const plainSwitchIns = fresh ? switchIns?.plain : undefined;
  const before = (grid: 'mine' | 'theirs', row: Row, label: string, c: Col): DamageMatchup | null | undefined => {
    // (Not for those that may fill a place: the what-if's turn isn't theirs.)
    if (!w || row.back) return undefined;
    if (grid === 'mine') {
      return battle.live.active.opp.includes(c.slot) ? find(w.plain[c.slot]?.mine, row.slot, label) : find(plainSwitchIns?.intoTheirs[c.slot]?.hits, row.slot, label);
    }
    return battle.live.active.me.includes(c.slot) ? find(w.plain[row.slot]?.theirs, c.slot, label) : find(plainSwitchIns?.intoMine[c.slot]?.hits, row.slot, label);
  };
  const wasOf = (grid: 'mine' | 'theirs') => (row: Row, label: string, c: Col): Was | undefined => {
    const then = before(grid, row, label, c);
    const now = c.hit(row, label);
    if (!then || !now) return undefined;
    const a = hitVerdict(then, then.hp ?? c.hp).text;
    return a === hitVerdict(now, now.hp ?? c.hp).text ? undefined : {text: a, range: then.hi > 0 ? dmgRange(then.lo, then.hi) : ''};
  };
  const changed = w
    ? youRows.reduce((n, r) => n + youCols.filter(c => wasOf('mine')(r, caseOf(r), c)).length, 0)
      + theyRows.reduce((n, r) => n + theyCols.filter(c => wasOf('theirs')(r, caseOf(r), c)).length, 0)
    : 0;

  // The square tapped: what it is, in words, with its HP bar.
  const detail = (grid: 'mine' | 'theirs') => {
    if (!sel?.startsWith(`${grid}|`)) return null;
    const [, slot, move, colKey] = sel.split('|');
    const cols = grid === 'mine' ? youCols : theyCols;
    const rows = grid === 'mine' ? youRows : theyRows;
    const c = cols.find(x => x.key === colKey);
    const row = rows.find(x => x.key === `${slot}|${move}`);
    const label = row ? caseOf(row) : '';
    const r = c && row ? c.hit(row, label) : null;
    if (!c || !row || !r) return null;
    const hp = r.hp ?? c.hp;
    const v = hitVerdict(r, hp);
    const was = wasOf(grid)(row, label, c);
    const by = grid === 'mine' ? myName(row.slot) : spokenName(theirNow(row.slot));
    const why = v.title ? ` · ${v.title[0].toLowerCase()}${v.title.slice(1)}` : '';
    return (
      <div className="board-detail">
        <div><b>{by}</b> {label} → <b>{c.name}</b>{c.on ? '' : ' as it comes in'}: <b>{v.text}</b></div>
        <DamageBar hp={hp / 100} lo={r.lo / 100} hi={r.hi / 100} />
        <div className="small muted">
          {r.hi > 0 ? `${dmgRange(r.lo, r.hi)} of its max HP` : 'No effect'}, from {Math.round(hp)}%{why}.
          {r.shift ? ` ${shiftNote(gen, r, c.entry?.ability)}` : ''}{r.note ? ` ${r.note}.` : ''}{noItemNote(r) ? ` ${noItemNote(r)}.` : ''}
          {hitsLine(r) ? ` The game rolls how many times it hits, so that's over all of them: ${hitsLine(r)}.` : ''}
          {was ? ` Before the what-if: ${was.text}${was.range ? ` (${was.range})` : ''}.` : ''}
        </div>
      </div>
    );
  };

  const grid = (which: 'mine' | 'theirs') => (
    <Grid gen={gen} side={which} cols={which === 'mine' ? youCols : theyCols} rows={which === 'mine' ? youRows : theyRows} sel={sel} onSel={setSel}
      labelOf={caseOf} onVariant={setCase} compact={side} wasOf={w ? wasOf(which) : undefined} />
  );

  // What if: yours on the bench whose entry changes the turn (a Mega that has evolved with its Mega's ability), in for
  // each of yours on the field (one for each place, so two setters can come in at once); your Megas that bring a
  // weather or terrain (as the column's Mega button, which counts it), after any switch.
  const switches = myEntrySwitches(gen, fmt, battle);
  // Theirs that may be in the back (a few, likeliest first) whose likeliest entry changes the turn (at least half the
  // time; not a weather or terrain that's up already), in for each of theirs on the field.
  const theirField = battle.live.active.opp.filter((s): s is number => s !== null && (battle.live.mons[`opp${s}`]?.hp ?? 1) > 0);
  const theirSwitches = candidates.filter(c => c.p >= 0.1).slice(0, 4).flatMap(c => {
    const e = theirEntry(c.slot);
    const fx = e && e.p >= 0.5 ? entryChange(e.ability, battle.live.field) : undefined;
    return fx ? theirField.map(out => ({in: c.slot, out, fx, p: c.p})) : [];
  });
  const counted = whatIf?.switches ?? [];
  const theirCounted = whatIf?.theirs ?? [];
  const isOn = (o: {in: number; out: number}, list = counted) => list.some(x => x.in === o.in && x.out === o.out);
  // On, it's left out; off, it's added, in place of any that brings the same one in or takes the same one out.
  const flip = (o: {in: number; out: number}, list: {in: number; out: number}[]) =>
    isOn(o, list) ? list.filter(x => !(x.in === o.in && x.out === o.out)) : [...list.filter(x => x.in !== o.in && x.out !== o.out), {in: o.in, out: o.out}];
  const ask = (mine: {in: number; out: number}[], theirs: {in: number; out: number}[]) =>
    onWhatIf?.(mine.length || theirs.length ? {switches: mine, ...(theirs.length ? {theirs} : {})} : null);
  const toggle = (o: {in: number; out: number}) => ask(flip(o, counted), theirCounted);
  const toggleTheirs = (o: {in: number; out: number}) => ask(counted, flip(o, theirCounted));
  const theirName = (slot: number) => spokenName(oppSpecies(battle, result.mons, slot));
  const megas = mu0.myCan.map(s => ({slot: s, fx: myMegaFx(s), on: mu0.myMegas.includes(s)})).filter(m => m.fx);
  const whatIfStrip = onWhatIf && (switches.length > 0 || megas.length > 0 || theirSwitches.length > 0) && (
    <div className="whatif">
      <span className="small muted">What if</span>
      {switches.map(o => {
        const on = isOn(o);
        return (
          <button key={`${o.in}>${o.out}`} className={`wi${on ? ' on' : ''}`} onClick={() => toggle(o)}
            title={on
              ? 'Counted: tap to leave it out'
              : `Count ${myName(o.in)} coming in for ${myName(o.out)} this turn: its ${o.fx} before anyone moves, and it doesn't move${counted.length ? ' (with the other switch counted, where it can be)' : ''}`}>
            <Sprite gen={gen} species={asItIs(o.in)} /><span>in for</span><Sprite gen={gen} species={asItIs(o.out)} /><b>{o.fx}</b>
          </button>
        );
      })}
      {megas.map(m => (
        <button key={`mega${m.slot}`} className={`wi${m.on ? ' on' : ''}`} disabled={!onMegaPlan}
          onClick={() => onMegaPlan?.({...plan, me: m.on ? null : m.slot})}
          title={m.on ? `Counted as Mega Evolving, its ${m.fx} there before anyone moves: tap to count it as it is` : `Count it as Mega Evolving: its ${m.fx} before anyone moves`}>
          <Sprite gen={gen} species={megaFormeOf(gen, battle.myTeam[m.slot]) ?? asItIs(m.slot)} /><span>Mega</span><b>{m.fx}</b>
        </button>
      ))}
      {theirSwitches.map(o => {
        const on = isOn(o, theirCounted);
        return (
          <button key={`o${o.in}>${o.out}`} className={`wi theirs${on ? ' on' : ''}`} onClick={() => toggleTheirs(o)}
            title={on
              ? 'Counted: tap to leave it out'
              : `Count their ${theirName(o.in)} coming in for ${theirName(o.out)} this turn (${o.p >= 0.995 ? 'seen in their back' : `in their back ${pct(o.p)}`}): its ${o.fx} before anyone moves, and it doesn't move`}>
            <span>their</span><Sprite gen={gen} species={oppSpecies(battle, result.mons, o.in)} /><span>in for</span>
            <Sprite gen={gen} species={theirNow(o.out)} /><b>{o.fx}</b>
          </button>
        );
      })}
    </div>
  );
  // What the what-if's switches do to the field (Megas' weather and terrain counted, after them) and to theirs (an
  // Intimidate, and how each took it).
  const whatChanges = () => {
    if (!w) return [];
    const was = w.plain[theirs[0]]?.field ?? battle.live.field;
    const now = mu0.field ?? w.live.field;
    const out: string[] = [];
    if (now.terrain !== was.terrain) out.push(now.terrain ? `${now.terrain} Terrain${was.terrain ? ` instead of ${was.terrain} Terrain` : ''}` : `no terrain (${was.terrain} Terrain gone)`);
    if (now.weather !== was.weather) out.push(now.weather ? `${now.weather}${was.weather ? ` instead of ${was.weather}` : ''}` : `no ${was.weather}`);
    for (const s of theirs.filter(x => !theirIdle.includes(x))) {
      const b0 = battle.live.mons[`opp${s}`]?.boosts ?? {};
      const b1 = w.live.mons[`opp${s}`]?.boosts ?? {};
      for (const k of Object.keys({...b0, ...b1}) as (keyof typeof b1)[]) {
        const d = (b1[k] ?? 0) - (b0[k] ?? 0);
        if (d) out.push(`${spokenName(oppSpecies(battle, result.mons, s))} ${STAT_LABELS[k as StatID] ?? k} ${d > 0 ? '+' : '−'}${Math.abs(d)}`);
      }
    }
    // Yours that stay, as theirs coming in leave them (an Intimidate).
    for (const s of mine.filter(x => !idle.includes(x))) {
      const b0 = battle.live.mons[`me${s}`]?.boosts ?? {};
      const b1 = w.live.mons[`me${s}`]?.boosts ?? {};
      for (const k of Object.keys({...b0, ...b1}) as (keyof typeof b1)[]) {
        const d = (b1[k] ?? 0) - (b0[k] ?? 0);
        if (d) out.push(`your ${myName(s)} ${STAT_LABELS[k as StatID] ?? k} ${d > 0 ? '+' : '−'}${Math.abs(d)}`);
      }
    }
    return out;
  };

  // Theirs the ladder data has nothing on (newer than it, or too rare): only what they've shown is known of their moves.
  const unknown = battle.oppPreview.filter(n => n && !fmt.species[n] && !(fmt.preview[n] ?? []).some(f => fmt.species[f]));
  const why = fmt.sources.official
    ? `not in the in-game Battle Data (${fmt.sources.official.season}) or Showdown's ${fmt.sources.structure.month}`
    : `not in Showdown's ${fmt.sources.structure.month} data, and the in-game Battle Data couldn't be fetched`;

  return (
    <div className={`board${side ? ' side' : ''}`}>
      {unknown.length > 0 && (
        <div className="note board-alert">
          ⚠ No usage data for {unknown.join(', ')} ({why}): only the moves {unknown.length > 1 ? 'they have' : 'it has'} used show.
        </div>
      )}
      {whatIfStrip}
      {w && (
        <div className="note whatif-note">
          With {w.order.map(x => (x.side === 'me' ? `your ${myName(x.in)} in for ${myName(x.out)}` : `their ${theirName(x.in)} in for ${theirName(x.out)}`)).join(', then ')}
          {w.order.length > 1 ? ' (in that order: by Speed)' : ''}:{' '}
          {whatChanges().join(' · ') || 'the field as it is'}. {w.order.length > 1 ? 'Those coming in don\'t' : 'The one coming in doesn\'t'} move
          this turn{changed > 0 ? `; ${changed} square${changed > 1 ? 's' : ''} read otherwise than now (outlined, with what ${changed > 1 ? 'they were' : 'it was'})` : '; no square reads otherwise than now'}.
        </div>
      )}
      <div className="board-half">
        <div className="board-title"><h3>You hit</h3><span className="small muted">theirs on the field, then those that may come in</span></div>
        {grid('mine')}
        {detail('mine')}
      </div>
      <div className="board-half">
        <div className="board-title"><h3>They hit</h3><span className="small muted">yours on the field, then your bench coming in</span></div>
        {grid('theirs')}
        {detail('theirs')}
        {(hidden > 0 || allMoves) && (
          <button className="btn sm ghost" onClick={() => setAllMoves(!allMoves)}>{allMoves ? 'their likeliest moves only' : `+${hidden} less likely moves of theirs`}</button>
        )}
      </div>
      {/* The key to the squares, in the full view (the basic view keeps to the squares). */}
      {!side && (
        <div className="note board-legend">
          KO: a sure KO · KO 58%: its chance (the bar) · Sash 72%: how likely a Focus Sash (Sturdy: that ability) leaves it at 1
          HP instead · Disguise: it takes the hit for 1/8 of its HP, and the range is the next one's · 2HKO:
          hits it takes from its HP now (faded: 4 or more) · the range: its damage, % of max HP, over rolls and the sets it may
          have · blocked: a priority move Psychic Terrain or Armor Tail stops · no item: Poltergeist fails on it · ×2: that case of the move (Round after its
          partner's…) · ↓ ↑: an Intimidate on its way in · after the field: those that may come in · What if: a switch-in or
          Mega of yours that changes the field, counted. Tap a square for its HP bar.
        </div>
      )}
    </div>
  );
}
