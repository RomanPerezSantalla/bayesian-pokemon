import {Fragment, useState} from 'react';
import {move as dexMove, type Gen} from '../../data/dex';
import type {FormatData} from '../../data/format';
import {myBenchOf} from '../../engine/battle';
import {megaFormeOf, preMegaSpecies} from '../../engine/likelihood';
import type {DamageMatchup} from '../../engine/predict';
import {maxHPOf} from '../../engine/state';
import type {Battle} from '../../engine/types';
import type {Hit, InferResult, SwitchIns} from '../../engine/worker';
import {Sprite, TypeTab, pct} from '../common';
import {stateCtx} from './actions';
import type {Candidate} from './bench';
import {monLabel, oppSpecies, spokenName} from './names';
import {dmgRange, hitVerdict} from './verdict';
import {DamageBar} from './visuals';

/** How the board is laid out: one grid above the other, or side by side and compact (the matrix view). */
export type BoardLayout = 'stack' | 'side';

/** Where the layout last chosen is kept: this browser's, a convenience (it starts as the regular one without it). */
const LAYOUT_KEY = 'bayesian-battle:board-layout';

/** The board's layout, as last chosen here. */
export function useBoardLayout(): [BoardLayout, (layout: BoardLayout) => void] {
  const [layout, setLayout] = useState<BoardLayout>(() => {
    try {
      return localStorage.getItem(LAYOUT_KEY) === 'side' ? 'side' : 'stack';
    } catch {
      return 'stack';
    }
  });
  const choose = (next: BoardLayout) => {
    setLayout(next);
    try {
      localStorage.setItem(LAYOUT_KEY, next);
    } catch {
      // Not kept: it's the regular view next time.
    }
  };
  return [layout, choose];
}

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
  mega?: {on: boolean; toggle?: () => void};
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
}

const labelOf = (r: DamageMatchup) => r.label ?? r.move;
const find = (hits: Hit[] | undefined, slot: number, label: string) =>
  hits === undefined ? undefined : hits.find(h => h.slot === slot && labelOf(h.r) === label)?.r ?? null;

/** The rows for these attackers: each one's moves in the order its hits came (as its set has them, for yours). */
function rowsOf(slots: number[], hitsOf: (slot: number) => Hit[], speciesOf: (slot: number) => string): Row[] {
  return slots.flatMap(slot => {
    const moves = new Map<string, Variant[]>();
    for (const {r} of hitsOf(slot)) {
      const variants = moves.get(r.move) ?? [];
      moves.set(r.move, variants);
      if (r.label && r.label !== r.move && !variants.some(v => v.label === r.label)) variants.push({label: r.label, note: r.note});
    }
    return [...moves].map(([move, variants], i) => ({key: `${slot}|${move}`, slot, move, variants, species: speciesOf(slot), first: i === 0}));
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
      {c.on ? <span className="mono">{c.hpText}</span> : (
        <span>{c.p === undefined ? 'bench' : c.seen ? 'back ✓' : `back ${pct(c.p)}`}{c.hp < 100 ? ` · ${c.hpText}` : ''}</span>
      )}
      {c.on && <div className="bhp"><div style={{width: `${Math.max(0, Math.min(100, c.hp))}%`}} /></div>}
      {c.entry && <span className="entry">{c.entry.ability}{c.entry.p < 0.95 ? ` ${pct(c.entry.p)}` : ''}</span>}
      {c.mega && (
        <button className={`tag${c.mega.on ? '' : ' off'}`} disabled={!c.mega.toggle} onClick={c.mega.toggle}
          title={c.mega.on ? 'Counted as Mega Evolving this turn: tap to count it as it is' : 'It could Mega Evolve this turn: tap to count it as Mega'}>
          {c.mega.on ? 'Mega' : 'no Mega'}
        </button>
      )}
    </div>
  );
}

function RowHead({gen, r, label, onVariant}: {gen: Gen; r: Row; label: string; onVariant(label: string): void}) {
  const type = dexMove(gen, r.move)?.type ?? 'Normal';
  return (
    <div className="brow" title={r.move}>
      {r.first ? <Sprite gen={gen} species={r.species} /> : <span className="gap" />}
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
 * One square: the verdict from the target's HP then (a sure KO, a KO's chance with its bar, or how many such hits it
 * takes) and the damage range over rolls and the sets it may have. Compact (side by side), the range leads.
 */
function Cell({r, hp, sel, stale, compact, onClick}: {
  r: DamageMatchup | null | undefined; hp: number; sel: boolean; stale?: boolean; compact: boolean; onClick(): void;
}) {
  if (r === undefined) return <div className="cell wait" title="Working it out…">…</div>;
  if (r === null) return <div className="cell blank" />;
  const v = hitVerdict(r, hp);
  const chance = v.cls === 'likely' || v.cls === 'maybe';
  const range = r.hi > 0 ? dmgRange(r.lo, r.hi) : '';
  const [main, sub] = compact && range && v.cls !== 'sure' ? [range, v.text] : [v.text, range];
  return (
    <button className={`cell ${v.cls}${v.weak ? ' weak' : ''}${sel ? ' sel' : ''}${stale ? ' stale' : ''}`} onClick={onClick}
      title={`${range ? `${range} of its HP` : 'No effect'}${hp < 100 ? ` (it has ${Math.round(hp)}%)` : ''}: ${v.title ?? v.text}`}>
      {chance && r.ko > 0 && <span className="fill" style={{width: `${r.ko * 100}%`}} />}
      <b>{main}</b>
      {sub && <small>{sub}</small>}
      {r.shift ? <span className="shift">{r.shift < 0 ? '↓' : '↑'}</span> : null}
    </button>
  );
}

function Grid({gen, side, cols, rows, sel, onSel, labelOf: chosen, onVariant, compact}: {
  gen: Gen; side: 'mine' | 'theirs'; cols: Col[]; rows: Row[]; sel: string | null; onSel(key: string | null): void;
  labelOf(row: Row): string; onVariant(row: Row, label: string): void; compact: boolean;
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
              {r.first && i > 0 && <div className="bgap" />}
              <RowHead gen={gen} r={r} label={label} onVariant={l => onVariant(r, l)} />
              {cols.map(c => {
                const hit = c.hit(r, label);
                const key = `${side}|${r.key}|${c.key}`;
                return <Cell key={c.key} r={hit} hp={hit?.hp ?? c.hp} sel={sel === key} stale={c.stale} compact={compact} onClick={() => onSel(sel === key ? null : key)} />;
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
 * for its HP bar. Side by side (the matrix view), both grids fit at once, ranges first.
 */
export function Board({gen, fmt, battle, result, switchIns, candidates, layout = 'stack', onLayout, onMegaPlan}: {
  gen: Gen; fmt: FormatData; battle: Battle; result: InferResult | null; switchIns: SwitchIns | null; candidates: Candidate[];
  layout?: BoardLayout;
  /** Switch the layout (the matrix view), if that's offered. */
  onLayout?(layout: BoardLayout): void;
  onMegaPlan?(plan: NonNullable<Battle['megaPlan']>): void;
}) {
  const [sel, setSel] = useState<string | null>(null);
  const [allMoves, setAllMoves] = useState(false);
  /** The case each row is counted as (its label), where it's not the move's own. */
  const [cases, setCases] = useState<Record<string, string>>({});
  if (!result) return null;
  const live = battle.live;
  const alive = (key: string) => (live.mons[key]?.hp ?? 1) > 0;
  const mine = live.active.me.filter((s): s is number => s !== null && alive(`me${s}`));
  const theirs = live.active.opp.filter((s): s is number => s !== null && alive(`opp${s}`) && !!result.matchups[s]);
  if (!mine.length || !theirs.length) return null;
  const side = layout === 'side';
  const ctx = stateCtx(fmt, gen, battle, result.mons);
  const fresh = switchIns?.reqId === result.reqId;
  const mu0 = result.matchups[theirs[0]];
  const plan = battle.megaPlan;
  const caseOf = (r: Row) => cases[r.key] ?? r.move;
  const setCase = (r: Row, label: string) => setCases(c => ({...c, [r.key]: label}));

  const mySpecies = (slot: number) => {
    const set = battle.myTeam[slot];
    return live.mons[`me${slot}`]?.mega || mu0.myMegas.includes(slot) ? megaFormeOf(gen, set) ?? set.species : preMegaSpecies(gen, set.species);
  };
  const myCol = (slot: number, on: boolean): Col => {
    const max = maxHPOf(ctx, live, {side: 'me', slot});
    const hp = live.mons[`me${slot}`]?.hp ?? max;
    const sw = switchIns?.intoMine[slot];
    const set = battle.myTeam[slot];
    return {
      key: `me${slot}`, slot, name: monLabel(battle, result.mons, {side: 'me', slot}),
      // Coming in, it's as it is: a Mega only if it has evolved already.
      species: on ? mySpecies(slot) : live.mons[`me${slot}`]?.mega ? megaFormeOf(gen, set) ?? set.species : preMegaSpecies(gen, set.species),
      on, hp: (100 * hp) / max, hpText: `${hp}/${max}`, entry: on ? undefined : sw?.entry, stale: !on && !fresh,
      hit: (row, label) => (on ? find(result.matchups[row.slot]?.theirs, slot, label) : find(sw?.hits, row.slot, label)),
      mega: on && mu0.myCan.includes(slot)
        ? {on: mu0.myMegas.includes(slot), toggle: onMegaPlan && (() => onMegaPlan({...plan, me: mu0.myMegas.includes(slot) ? null : slot}))}
        : undefined,
    };
  };
  const theirCol = (slot: number, cand?: Candidate): Col => {
    const hp = live.mons[`opp${slot}`]?.hp ?? 100;
    const mu = result.matchups[slot];
    const sw = switchIns?.intoTheirs[slot];
    const on = !cand;
    return {
      key: `opp${slot}`, slot, species: oppSpecies(battle, result.mons, slot), name: spokenName(oppSpecies(battle, result.mons, slot)),
      on, hp, hpText: `${hp}%`, p: cand?.p, seen: cand?.seen, entry: on ? undefined : sw?.entry, stale: !on && !fresh,
      hit: (row, label) => (on ? find(mu?.mine, row.slot, label) : find(sw?.hits, row.slot, label)),
      mega: on && mu?.mega
        ? {on: mu.mega.counted, toggle: onMegaPlan && (() => onMegaPlan({...plan, opp: {...plan?.opp, [slot]: !mu.mega!.counted}}))}
        : undefined,
    };
  };

  // You hit: your moves into theirs on the field, then the likelier to come in (a few).
  const youCols = [...theirs.map(s => theirCol(s)), ...candidates.filter(c => c.p >= 0.1).slice(0, 4).map(c => theirCol(c.slot, c))];
  const youRows = rowsOf(mine, s => theirs.flatMap(o => result.matchups[o].mine.filter(h => h.slot === s)), mySpecies);

  // They hit: their likeliest moves into yours on the field and on your bench; the rest a tap away.
  const theyCols = [...mine.map(s => myCol(s, true)), ...myBenchOf(battle, fmt.bring).map(s => myCol(s, false))];
  const moveP = (slot: number, move: string) => result.mons[slot]?.moves.find(m => m.name === move);
  const allTheirRows = rowsOf(theirs, s => result.matchups[s].theirs, s => oppSpecies(battle, result.mons, s)).map(r => {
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
    return own.map((r, i) => ({...r, first: i === 0}));
  });
  const hidden = allTheirRows.length - theyRows.length;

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
    const by = grid === 'mine' ? monLabel(battle, result.mons, {side: 'me', slot: row.slot}) : spokenName(oppSpecies(battle, result.mons, row.slot));
    return (
      <div className="board-detail">
        <div><b>{by}</b> {label} → <b>{c.name}</b>{c.on ? '' : ' as it comes in'}: <b>{v.text}</b></div>
        <DamageBar hp={hp / 100} lo={r.lo / 100} hi={r.hi / 100} />
        <div className="small muted">
          {r.hi > 0 ? `${dmgRange(r.lo, r.hi)} of its max HP` : 'No effect'}, from {Math.round(hp)}%{v.title ? ` · ${v.title.toLowerCase()}` : ''}.
          {r.shift ? ` ${shiftNote(gen, r, c.entry?.ability)}` : ''}{r.note ? ` ${r.note}.` : ''}
        </div>
      </div>
    );
  };

  const grid = (which: 'mine' | 'theirs') => (
    <Grid gen={gen} side={which} cols={which === 'mine' ? youCols : theyCols} rows={which === 'mine' ? youRows : theyRows} sel={sel} onSel={setSel}
      labelOf={caseOf} onVariant={setCase} compact={side} />
  );
  const viewButton = onLayout && (
    <button className="btn sm ghost" onClick={() => onLayout(side ? 'stack' : 'side')}
      title={side ? 'Back to the regular view (M)' : 'Both grids side by side, with the order: the matrix view (M)'}>
      {side ? '↩ Regular view' : '⊞ Side by side'}
    </button>
  );

  return (
    <div className={`board${side ? ' side' : ''}`}>
      <div className="board-half">
        <div className="board-title"><h3>You hit</h3><span className="small muted">theirs on the field, then those that may come in</span>{viewButton}</div>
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
      <div className="note board-legend">
        KO: a sure KO · KO 58%: its chance (the bar) · 2HKO: hits it takes from its HP now (faded: 4 or more) · the range: its
        damage, % of max HP, over rolls and the sets it may have · ×2: that case of the move (Round after its partner's…) ·
        ↓ ↑: an Intimidate on its way in · after the field: those that may come in. Tap a square for its HP bar.
      </div>
    </div>
  );
}
