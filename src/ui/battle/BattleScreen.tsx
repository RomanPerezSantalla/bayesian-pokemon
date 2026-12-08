import {useEffect, useRef, useState} from 'react';
import {STAT_LABELS, type Gen} from '../../data/dex';
import type {FormatData} from '../../data/format';
import type {Published} from '../../data/published';
import {myPoolOf} from '../../engine/battle';
import {megaFormeOf, preMegaSpecies} from '../../engine/likelihood';
import {maxHPOf, type StateCtx} from '../../engine/state';
import type {Helping, InferResult, MatchupMatrix, SwitchIns, TrickRoomCounters, WhatIf} from '../../engine/worker';
import {
  monKey, sameMon, type ActionEvent, type Battle, type BattleEvent, type FieldCondition, type MonCondition, type MonRef, type SideID,
  type Weather,
} from '../../engine/types';
import {useStore} from '../../state/store';
import {testLog} from '../../testlog';
import {HpBar, Sprite, pct, useFormat} from '../common';
import {useRecentActivity, useWakeLock} from '../wake';
import {useInference} from '../useInference';
import {ActionSheet} from './ActionSheet';
import {
  actedThisTurn, cameInThisTurn, canMoveAction, editLive, endTurn, everyoneMoved, logAction, logCheck, logMega, logReveal,
  logSwitch, moveAction, orderInTurn, ordinal, setOrdered, stateCtx, undo,
} from './actions';
import {pendingChecks} from './checks';
import {nextToMove} from './order';
import {SpeedOrder} from './visuals';
import {theirBench, type Candidate} from './bench';
import {Board} from './Board';
import {BOOSTS, FieldNow, OrderStrip, STATUS_LABEL, turnsLeft, useViewMode} from './Glance';
import {headline, Intel} from './Intel';
import {LeadsPanel, useLeads} from './Leads';
import {MetBefore, useMetBefore} from './MetBefore';
import {PublishedPanel, usePublished} from './Published';
import {Matchups} from './Matchups';
import {WatchFor} from './WatchFor';
import {monLabel, oppSpecies} from './names';
import {ScreenFeed} from './ScreenFeed';

type Update = (fn: (b: Battle) => Battle) => void;

/** A timed effect taken off by hand: its timer, and what may have stretched it, with it. */
function untimed(f: FieldCondition, key: string) {
  delete f.turns?.[key];
  delete f.mayLast?.[key];
}

/**
 * What's up on the field, between their Pokémon and yours: each side's screens and Tailwind (the damage counts them),
 * the weather, terrain and rooms, with the turns left where known.
 */
function FieldStrip({battle}: {battle: Battle}) {
  const f = battle.live.field;
  const left = (k: string) => turnsLeft(f, k);
  const sideFx = (side: SideID) => ([
    ['reflect', 'Reflect'], ['lightScreen', 'Light Screen'], ['auroraVeil', 'Aurora Veil'], ['tailwind', 'Tailwind'],
  ] as const).filter(([k]) => f[side][k]).map(([k, label]) => `${label}${left(`${side}.${k}`)}`);
  const field = [
    f.weather && `${f.weather}${left('weather')}`,
    f.terrain && `${f.terrain} Terrain${left('terrain')}`,
    f.trickRoom && `Trick Room${left('trickRoom')}`,
    f.gravity && `Gravity${left('gravity')}`,
    f.magicRoom && `Magic Room${left('magicRoom')}`,
    f.wonderRoom && `Wonder Room${left('wonderRoom')}`,
  ].filter((x): x is string => !!x);
  const theirs = sideFx('opp');
  const yours = sideFx('me');
  if (!theirs.length && !yours.length && !field.length) return null;
  return (
    <div className="bt-field">
      {theirs.map(x => <span key={`opp${x}`} className="fx opp">Their {x}</span>)}
      {field.map(x => <span key={x} className="fx">{x}</span>)}
      {yours.map(x => <span key={`me${x}`} className="fx me">Your {x}</span>)}
    </div>
  );
}

function Pills({battle, update}: {battle: Battle; update: Update}) {
  const f = battle.live.field;
  const [adding, setAdding] = useState(false);
  const pills: [string, string, () => void][] = [];
  const clear = (fn: (b: Battle['live']) => void) => () => update(b => editLive(b, fn));
  const left = (k: string) => turnsLeft(f, k);
  if (f.weather) pills.push(['weather', `${f.weather}${left('weather')}`, clear(l => {
    l.field.weather = undefined;
    untimed(l.field, 'weather');
  })]);
  if (f.terrain) pills.push(['terrain', `${f.terrain} T.${left('terrain')}`, clear(l => {
    l.field.terrain = undefined;
    untimed(l.field, 'terrain');
  })]);
  if (f.trickRoom) pills.push(['tr', `Trick Room${left('trickRoom')}`, clear(l => {
    l.field.trickRoom = false;
    delete l.field.turns?.trickRoom;
  })]);
  if (f.gravity) pills.push(['grav', `Gravity${left('gravity')}`, clear(l => {
    l.field.gravity = false;
  })]);
  for (const [k, label] of [['magicRoom', 'Magic Room'], ['wonderRoom', 'Wonder Room']] as const) {
    if (f[k]) pills.push([k, `${label}${left(k)}`, clear(l => {
      l.field[k] = false;
      delete l.field.turns?.[k];
    })]);
  }
  for (const side of ['me', 'opp'] as const) {
    const whose = side === 'me' ? 'Your' : 'Their';
    for (const [k, label] of [['tailwind', 'Tailwind'], ['reflect', 'Reflect'], ['lightScreen', 'L. Screen'], ['auroraVeil', 'Veil']] as const) {
      if (f[side][k]) pills.push([`${side}${k}`, `${whose} ${label}${left(`${side}.${k}`)}`, clear(l => {
        l.field[side] = {...l.field[side], [k]: false};
        untimed(l.field, `${side}.${k}`);
      })]);
    }
    // Entry hazards on this side, laid by the other.
    const s = f[side];
    const hazards: [keyof typeof s, string][] = [
      ['stealthRock', 'Stealth Rock'], ['stickyWeb', 'Sticky Web'],
      ['spikes', `Spikes${(s.spikes ?? 0) > 1 ? ` ×${s.spikes}` : ''}`], ['toxicSpikes', `Toxic Spikes${(s.toxicSpikes ?? 0) > 1 ? ' ×2' : ''}`],
    ];
    for (const [k, label] of hazards) {
      if (s[k]) pills.push([`${side}${k}`, `${label} on ${side === 'me' ? 'your' : 'their'} side`, clear(l => {
        l.field[side] = {...l.field[side], [k]: typeof s[k] === 'number' ? 0 : false};
      })]);
    }
  }
  const add = (fn: (l: Battle['live']) => void) => {
    update(b => editLive(b, fn));
    setAdding(false);
  };
  return (
    <>
      {pills.map(([k, label, onClick]) => (
        <span key={k} className="pill" title="Tap to remove" onClick={onClick}>{label} ✕</span>
      ))}
      <span className="pill" onClick={() => setAdding(!adding)}>+ field</span>
      {adding && (
        <div className="row" style={{width: '100%'}}>
          {(['Sun', 'Rain', 'Sand', 'Snow'] as Weather[]).map(w => (
            <button key={w} className="btn sm" onClick={() => add(l => {
              l.field.weather = w;
              l.field.turns = {...l.field.turns, weather: 5};
            })}>{w}</button>
          ))}
          {(['Electric', 'Grassy', 'Psychic', 'Misty'] as const).map(tr => (
            <button key={tr} className="btn sm" onClick={() => add(l => {
              l.field.terrain = tr;
              l.field.turns = {...l.field.turns, terrain: 5};
            })}>{tr} T.</button>
          ))}
          <button className="btn sm" onClick={() => add(l => {
            l.field.trickRoom = true;
            l.field.turns = {...l.field.turns, trickRoom: 5};
          })}>Trick Room</button>
          {(['me', 'opp'] as const).map(side => (
            <button key={side} className="btn sm" onClick={() => add(l => {
              l.field[side] = {...l.field[side], tailwind: true};
              l.field.turns = {...l.field.turns, [`${side}.tailwind`]: 4};
            })}>{side === 'me' ? 'Your' : 'Their'} Tailwind</button>
          ))}
        </div>
      )}
    </>
  );
}

/** A binding move's turns to come: 4 or 5 in all (7 with its binder's Grip Claw, where that's known). */
function heldLeft(bound: NonNullable<MonCondition['bound']>, gripClaw: boolean): string {
  const most = (gripClaw ? 7 : 5) - bound.ticks;
  const least = gripClaw ? most : Math.max(0, 4 - bound.ticks);
  return least === most ? `${most}` : least === 0 ? `≤${most}` : `${least}–${most}`;
}

/** What's hurting it at the end of each turn, until it's over or it leaves the field, with the turns to come. */
function Held({battle, result, c}: {battle: Battle; result: InferResult | null; c: MonCondition}) {
  const bound = c.bound;
  const binder = bound && monLabel(battle, result?.mons, bound.by);
  const grip = !!bound && (bound.by.side === 'me' ? battle.myTeam[bound.by.slot]?.item : result?.mons[bound.by.slot]?.items.find(i => i.p >= 1)?.name) === 'Grip Claw';
  return (
    <>
      {bound && (
        <span className="tag held" title={`Held by ${binder}'s ${bound.move}: it can't switch out (unless it's a Ghost). It loses 1/8 of its HP at the end of each turn, ${heldLeft(bound, grip)} more times, while ${binder} stays in.`}>
          {bound.move} {heldLeft(bound, grip)}
        </span>
      )}
      {c.seeded && <span className="tag held" title="Leech Seed: it loses 1/8 of its HP at the end of each turn, until it leaves the field.">Leech Seed</span>}
      {c.salted && <span className="tag held" title="Salt Cure: it loses 1/8 of its HP at the end of each turn (1/4 for a Water or Steel type), until it leaves the field.">Salt Cure</span>}
    </>
  );
}

function Tile({gen, battle, result, ctx, ref_, selected, onTap}: {
  gen: Gen; battle: Battle; result: InferResult | null; ctx: StateCtx; ref_: MonRef; selected: boolean; onTap(): void;
}) {
  const c = battle.live.mons[monKey(ref_)];
  const max = maxHPOf(ctx, battle.live, ref_);
  const set = battle.myTeam[ref_.slot];
  const species = ref_.side === 'opp'
    ? oppSpecies(battle, result?.mons, ref_.slot)
    : (c?.mega ? megaFormeOf(gen, set) ?? set.species : preMegaSpecies(gen, set.species));
  const name = monLabel(battle, result?.mons, ref_);
  const m = ref_.side === 'opp' ? result?.mons[ref_.slot] : null;
  const fainted = (c?.hp ?? 1) <= 0;
  const boosts = BOOSTS.filter(k => c?.boosts[k]).map(k => `${STAT_LABELS[k]}${c!.boosts[k]! > 0 ? '+' : ''}${c!.boosts[k]}`);
  const ord = orderInTurn(battle, ref_);
  const justIn = !ord && !fainted && cameInThisTurn(battle, ref_);
  return (
    <button className={`tile${selected ? ' sel' : ''}${fainted ? ' fainted' : ''}${actedThisTurn(battle, ref_) ? ' acted' : ''}`} onClick={onTap}>
      <div className="top">
        <Sprite gen={gen} species={species} />
        <span className="nm">{name}</span>
        <span className="hp" title={c?.hpUnknown ? 'HP not read since the last hit' : undefined}>
          {fainted ? 'KO' : ref_.side === 'opp' ? `${c?.hp ?? 100}%${c?.hpUnknown ? '?' : ''}` : `${c?.hp}${c?.hpUnknown ? '?' : ''}/${max}`}
        </span>
      </div>
      <HpBar frac={(c?.hp ?? max) / max} />
      <div className="badges">
        {ord && <span className={`tag ord${ord.ev.ordered ? '' : ' unsure'}`}>{ordinal(ord.n)}{ord.ev.ordered ? '' : '?'}</span>}
        {justIn && <span className="tag">just in</span>}
        {c?.status && <span className={`tag st ${c.status}`}>{STATUS_LABEL[c.status]}</span>}
        {c?.mega && <span className="tag">Mega</span>}
        {boosts.map(b => <span key={b} className="tag boost">{b}</span>)}
        {c?.holds ? <span className="tag">{c.holds}</span> : c?.itemGone && <span className="tag">no item</span>}
        {c?.abilityNow !== undefined && <span className="tag">{c.abilityNow || 'no ability'}</span>}
        {c && <Held battle={battle} result={result} c={c} />}
      </div>
      {m && <div className="info">{headline(m, !!c?.mega)}</div>}
    </button>
  );
}

function Side({gen, battle, result, ctx, side, selected, onTap, onEmpty, onBench}: {
  gen: Gen; battle: Battle; result: InferResult | null; ctx: StateCtx; side: SideID;
  selected: MonRef | null;
  onTap(r: MonRef): void;
  onEmpty(position: number): void;
  onBench(slot: number): void;
}) {
  const active = battle.live.active[side];
  const pool = side === 'me' ? myPoolOf(battle, ctx.fmt.bring) : battle.oppPreview.map((_, i) => i);
  const bench = pool.filter(s => !active.includes(s));
  return (
    <div className="side">
      <div className="label"><span className={`tag ${side}`}>{side === 'me' ? 'You' : 'Opponent'}</span></div>
      <div className="tiles" style={{'--n': active.length} as React.CSSProperties}>
        {active.map((slot, pos) => {
          if (slot === null) {
            return <button key={pos} className="tile empty" onClick={() => onEmpty(pos)}>+ send in</button>;
          }
          const ref = {side, slot};
          const fainted = (battle.live.mons[monKey(ref)]?.hp ?? 1) <= 0;
          return (
            <Tile key={pos} gen={gen} battle={battle} result={result} ctx={ctx} ref_={ref}
              selected={!!selected && sameMon(selected, ref)} onTap={() => (fainted ? onEmpty(pos) : onTap(ref))} />
          );
        })}
      </div>
      {bench.length > 0 && (
        <div className="bench">
          {bench.map(slot => {
            const ref = {side, slot};
            const c = battle.live.mons[monKey(ref)];
            const species = side === 'me' ? battle.myTeam[slot].species : oppSpecies(battle, result?.mons, slot);
            return (
              <span key={slot} className={`b${(c?.hp ?? 1) <= 0 ? ' gone' : ''}`} onClick={() => onBench(slot)}>
                <Sprite gen={gen} species={species} />
                {monLabel(battle, result?.mons, ref)}
                {side === 'me' ? '' : c && c.hp < 100 ? ` ${c.hp}%` : ''}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

function describe(battle: Battle, result: InferResult | null, ev: BattleEvent): string {
  const nm = (r: MonRef) => `${r.side === 'me' ? '' : 'opp '}${monLabel(battle, result?.mons, r)}`;
  switch (ev.kind) {
    case 'action': {
      const hits = ev.hits.map(h => `${nm(h.target)} ${h.noEffect ? 'unaffected' : h.fainted ? 'KO' : h.unread ? '→ ? (HP skipped)' : `→${h.hpAfter}${h.target.side === 'opp' ? '%' : ''}`}${h.crit ? ' crit' : ''}${h.status ? ` ${h.status}` : ''}${h.triggers.length ? ` [${h.triggers.join(',')}]` : ''}`);
      return `${nm(ev.actor)}: ${ev.move}${ev.allOut ? ' (all out)' : ''}${ev.quick ? ` (${ev.quick})` : ''}${ev.failed ? ' (failed)' : ev.charged ? ' (charging)' : ''}${hits.length ? ` · ${hits.join('; ')}` : ''}${ev.actorTriggers.length ? ` [${ev.actorTriggers.join(',')}]` : ''}${ev.ordered ? '' : ' · order unsure'}`;
    }
    case 'reveal':
      return `${nm(ev.mon)} ${ev.negate ? 'not ' : ''}${ev.what === 'forme' ? 'Mega Evolved →' : `${ev.what}:`} ${ev.value}`;
    case 'switch':
      return `${ev.side === 'me' ? 'You' : 'Opp'}: ${ev.slotIn !== null ? `${monLabel(battle, result?.mons, {side: ev.side, slot: ev.slotIn})} in` : 'slot emptied'}${ev.slotOut !== null ? ` (for ${monLabel(battle, result?.mons, {side: ev.side, slot: ev.slotOut})})` : ''}`;
    case 'endTurn':
      return `— end of turn ${ev.turn} —`;
    case 'check':
      return `${nm(ev.mon)} ${ev.context === 'entry' ? 'came in' : 'Intimidated'}: ${ev.skipped ? 'not checked' : ev.seen ?? 'nothing shown'}`;
  }
}

/** "What did the game show?" after switch-ins: entry abilities and Intimidate reactions. */
function ChecksPanel({battle, result, ctx, run}: {
  battle: Battle; result: InferResult | null; ctx: StateCtx; run(fn: (b: Battle, c: StateCtx) => Battle): void;
}) {
  const checks = pendingChecks(battle, result?.mons, ctx);
  if (!checks.length) return null;
  return (
    <div className="panel col checks">
      <h3>What did the game show?</h3>
      {checks.map(c => {
        const key = monKey(c.mon);
        const answer = (seen: string | null, seenKind?: 'ability' | 'item', skipped?: boolean) => run((b, cx) => logCheck(cx, b, {
          mon: c.mon, context: c.context, about: c.about, seen, seenKind, skipped,
          mega: !!b.live.mons[key]?.mega, itemGone: !!b.live.mons[key]?.itemGone,
        }));
        return (
          <div key={`${c.about}${key}${c.context}`} className="check-row">
            <span className="who">{monLabel(battle, result?.mons, c.mon)} {c.context === 'entry' ? 'came in' : 'took your Intimidate'}</span>
            <div className="chips">
              {c.options.map(o => (
                <span key={o.name} className="chip" onClick={() => answer(o.name, o.kind)}>
                  {o.name} <small className="muted">{pct(o.p)}</small>
                </span>
              ))}
              <span className="chip" onClick={() => answer(null)}>nothing</span>
              <button className="btn ghost sm" onClick={() => answer(null, undefined, true)}>skip</button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Fix where a move sits in its turn, or keep it out of the Speed inference. */
function OrderTools({battle, ev, run, update}: {
  battle: Battle; ev: ActionEvent; run(fn: (b: Battle, c: StateCtx) => Battle): void; update: Update;
}) {
  const earlier = canMoveAction(battle, ev.id, -1);
  const later = canMoveAction(battle, ev.id, 1);
  const why = [earlier, later].map(c => (c.ok ? '' : c.why)).filter(w => w && !/^already/.test(w));
  return (
    <div className="log-tools" onClick={e => e.stopPropagation()}>
      <div className="row">
        <button className="btn sm" disabled={!earlier.ok} onClick={() => run((b, c) => moveAction(c, b, ev.id, -1))}>It went earlier</button>
        <button className="btn sm" disabled={!later.ok} onClick={() => run((b, c) => moveAction(c, b, ev.id, 1))}>It went later</button>
        <button className={`btn sm${ev.ordered ? '' : ' on'}`} onClick={() => update(b => setOrdered(b, ev.id, !ev.ordered))}>Order unsure</button>
      </div>
      {why.length > 0 && <div className="note">Can't swap: {[...new Set(why)].join('; ')}.</div>}
      {!ev.ordered && <div className="note">Its place in the turn isn't used to judge Speed.</div>}
    </div>
  );
}

function Log({battle, result, run, update}: {
  battle: Battle; result: InferResult | null; run(fn: (b: Battle, c: StateCtx) => Battle): void; update: Update;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const events = [...battle.events].reverse();
  // Each move's place in its turn.
  const place = new Map<string, number>();
  const counts = new Map<number, number>();
  for (const e of battle.events) {
    if (e.kind !== 'action') continue;
    const n = (counts.get(e.turn) ?? 0) + 1;
    counts.set(e.turn, n);
    place.set(e.id, n);
  }
  return (
    <div className="panel col">
      <div className="row">
        <h3>Log</h3>
        <div className="spacer" />
        {result && <span className="small muted">{result.ms.toFixed(0)} ms</span>}
      </div>
      {!events.length && <div className="note">Tap each Pokémon as it moves on screen, in order, then its move, then the HP it's left at. Tap a logged move to fix its place in the turn.</div>}
      {events.map(ev => {
        const notes = result?.notes.filter(n => n.eventId === ev.id || (ev.kind === 'endTurn' && n.eventId === `turn${ev.turn}`)) ?? [];
        const action = ev.kind === 'action' ? ev : null;
        return (
          <div key={ev.id} className={`log-ev${action ? ' tappable' : ''}`} onClick={() => action && setOpen(open === ev.id ? null : ev.id)}>
            {action && <span className={`ord${action.ordered ? '' : ' unsure'}`}>{place.get(ev.id)}</span>}
            <div className="txt">
              {describe(battle, result, ev)}
              {notes.filter(n => n.kind === 'conflict' || n.kind === 'speed').map((n, i) => (
                <div key={i} className={`note${n.kind === 'conflict' ? ' alert' : ''}`}>↳ {battle.oppPreview[n.slot] ?? ''} {n.note}</div>
              ))}
              {action && open === ev.id && <OrderTools battle={battle} ev={action} run={run} update={update} />}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function Settings({battle, update, onDelete}: {battle: Battle; update: Update; onDelete(): void}) {
  const s = battle.settings;
  const set = (patch: Partial<Battle['settings']>) => update(b => ({...b, settings: {...b.settings, ...patch}}));
  return (
    <div className="panel col">
      <h3>Opponent HP is read as</h3>
      <div className="seg">
        <button className={s.hpMode !== 'bar' ? 'on' : ''} onClick={() => set({hpMode: 'game'})}>Exact % shown</button>
        <button className={s.hpMode === 'bar' ? 'on' : ''} onClick={() => set({hpMode: 'bar'})}>Eyeballed ±{s.tolerance}</button>
      </div>
      {s.hpMode === 'bar' && (
        <div className="row">
          {[2, 4, 6, 8].map(t => <button key={t} className={`btn sm${s.tolerance === t ? ' on' : ''}`} onClick={() => set({tolerance: t})}>±{t}%</button>)}
        </div>
      )}
      <div className="note">
        The game rounds HP% down and never shows 0% while a Pokémon is alive (1 HP reads 1%; only full HP reads 100%).
        Showdown's Champions formats use the same rule. Use "eyeballed" only if you're estimating from a bar.
      </div>
      <button className="btn danger" onClick={onDelete}>Delete this battle</button>
    </div>
  );
}

export function BattleScreen({battleId}: {battleId: string}) {
  const battle = useStore(s => (s.current?.id === battleId ? s.current : undefined));
  const listed = useStore(s => !s.ready || s.battles.some(b => b.id === battleId));
  const openBattle = useStore(s => s.openBattle);
  const updateBattle = useStore(s => s.updateBattle);
  const deleteBattle = useStore(s => s.deleteBattle);
  const setView = useStore(s => s.setView);
  useEffect(() => {
    void openBattle(battleId);
  }, [battleId, openBattle]);
  const {fmt, gen, error} = useFormat(battle?.formatId);
  const [actor, setActor] = useState<MonRef | null>(null);
  /** Theirs to show on the right: as picked (one benched too), or, picked out on the field, the field's once it's gone. */
  const [focusOpp, setFocusOpp] = useState<{slot: number; benched: boolean} | null>(null);
  const [benchPick, setBenchPick] = useState<{side: SideID; position?: number; slot?: number} | null>(null);
  const [panel, setPanel] = useState<'intel' | 'log' | 'settings'>('intel');

  const activeOpp = battle?.live.active.opp.filter((s): s is number => s !== null) ?? [];
  const intelSlot = focusOpp && (focusOpp.benched || activeOpp.includes(focusOpp.slot)) ? focusOpp.slot : activeOpp[0] ?? focusOpp?.slot ?? 0;
  const pickOpp = (slot: number) => setFocusOpp({slot, benched: !activeOpp.includes(slot)});
  // Theirs that may come in this turn: the board's switch-ins.
  const table = useLeads(fmt?.gameType === 'doubles');
  const candidates = battle && fmt ? theirBench(battle, fmt.bring, table) : [];
  // The board's what-if: for this turn as it stands, gone once the turn moves on or someone comes in or goes.
  const [whatIf, setWhatIf] = useState<WhatIf | null>(null);
  // Helping Hand counted for one side's partner (the board's HH switch): a choice of this turn too.
  const [helping, setHelping] = useState<Helping | null>(null);
  const turnKey = battle ? `${battle.id}|${battle.turn}|${battle.live.active.me.join(',')}|${battle.live.active.opp.join(',')}` : '';
  useEffect(() => {
    setWhatIf(null);
    setHelping(null);
  }, [turnKey]);
  // Battles before this one against the same six: their sets count (as likely the same again).
  const past = useMetBefore(battle);
  // Published teams of their six (tournament team lists, pastes): their sets count too (as likely theirs).
  const published = usePublished(fmt, gen, battle);
  const {result, switchIns, trickRoom, matrix, stale, failure} = useInference(fmt, battle, [...activeOpp, intelSlot], candidates.map(c => c.slot), whatIf, helping, past, published);

  if (!battle) return <div className="panel empty">{listed ? 'Loading battle…' : 'Battle not found.'}</div>;
  if (error) return <div className="panel empty bad">Couldn't load data: {error}</div>;
  if (!fmt || !gen) return <div className="panel empty">Loading ladder data…</div>;
  return <Loaded {...{fmt, gen, battle, past, published, result, switchIns, trickRoom, matrix, stale, failure, candidates, actor, setActor, intelSlot, setFocusOpp: pickOpp, benchPick, setBenchPick, panel, setPanel, whatIf, setWhatIf, helping, setHelping}}
    update={fn => updateBattle(battle.id, fn)}
    onDelete={() => {
      if (confirm('Delete this battle?')) {
        deleteBattle(battle.id);
        setView({page: 'battles'});
      }
    }} />;
}

function Loaded({fmt, gen, battle, past, published, result, switchIns, trickRoom, matrix, stale, failure, candidates, actor, setActor, intelSlot, setFocusOpp, benchPick, setBenchPick, panel, setPanel, whatIf, setWhatIf, helping, setHelping, update, onDelete}: {
  fmt: FormatData; gen: Gen; battle: Battle; past: Battle[]; published: Published; result: InferResult | null; switchIns: SwitchIns | null; trickRoom: TrickRoomCounters | null; matrix: MatchupMatrix | null; candidates: Candidate[];
  stale: boolean; failure: string | null;
  whatIf: WhatIf | null; setWhatIf(w: WhatIf | null): void;
  helping: Helping | null; setHelping(h: Helping | null): void;
  actor: MonRef | null; setActor(r: MonRef | null): void;
  intelSlot: number; setFocusOpp(s: number): void;
  benchPick: {side: SideID; position?: number; slot?: number} | null; setBenchPick(p: {side: SideID; position?: number; slot?: number} | null): void;
  panel: 'intel' | 'log' | 'settings'; setPanel(p: 'intel' | 'log' | 'settings'): void;
  update: Update; onDelete(): void;
}) {
  const ctx = stateCtx(fmt, gen, battle, result?.mons);
  // The basic view (the default): the turn order and what's up on the field, big, over the board side by side; the
  // rest (the tiles with their HP, the log, the Intel panel's sets and spreads) in the full view, a tap or M away. The
  // screen reader goes on in either.
  const [view, setView] = useViewMode(battle.id);
  const basic = view === 'basic';
  const toggleView = () => setView(basic ? 'full' : 'basic');
  // With a what-if shown, those it takes out don't move (those it brings in aren't on the field yet).
  const whatIfOut: MonRef[] = [
    ...(result?.whatIf?.switches ?? []).map(w => ({side: 'me' as const, slot: w.out})),
    ...(result?.whatIf?.theirs ?? []).map(w => ({side: 'opp' as const, slot: w.out})),
  ];
  const sidesOut = (['me', 'opp'] as const).every(side => battle.live.active[side].some(s => s !== null));
  const run = (fn: (b: Battle, c: StateCtx) => Battle) => update(b => fn(b, stateCtx(fmt, gen, b, result?.mons)));
  const undoLast = () => {
    const last = battle.events[battle.events.length - 1];
    if (!last) return;
    testLog('undo', {battle: battle.id, turn: battle.turn, undid: describe(battle, result, last), narrated: last.kind === 'action' && !!last.narrated});
    update(undo);
  };
  // The screen stays on while the battle is being logged; after five minutes of nothing it may sleep.
  useWakeLock(useRecentActivity(5 * 60_000, battle.events.length));
  const queue = nextToMove(battle, result);
  // A short tick when something is logged, so eyes can stay on the Switch (Android; a no-op elsewhere).
  const tick = () => {
    try {
      navigator.vibrate?.(12);
    } catch {
      // Not supported.
    }
  };
  const pickActor = (r: MonRef | null) => {
    if (r?.side === 'opp') setFocusOpp(r.slot);
    setActor(r);
  };

  // Keyboard (PC): Q W their Pokémon, A S yours (left to right), E ends the turn, Ctrl+Z undoes.
  // An open sheet handles its own keys.
  const keyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyRef.current = e => {
    const el = e.target as HTMLElement | null;
    if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      if (battle.events.length) {
        e.preventDefault();
        undoLast();
      }
      return;
    }
    if (actor || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    const at: Record<string, [SideID, number]> = {q: ['opp', 0], w: ['opp', 1], a: ['me', 0], s: ['me', 1]};
    if (at[k]) {
      const [side, pos] = at[k];
      const slot = battle.live.active[side][pos];
      if (slot !== null && slot !== undefined && (battle.live.mons[`${side}${slot}`]?.hp ?? 1) > 0) {
        e.preventDefault();
        pickActor({side, slot});
      }
      return;
    }
    if (k === 'm') {
      e.preventDefault();
      toggleView();
      return;
    }
    if (k === 'e') {
      e.preventDefault();
      run((b, c) => endTurn(c, b));
      tick();
    }
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => keyRef.current(e);
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  const intel = (
    <div className="col">
      <div className="row">
        {battle.oppPreview.map((n, i) => (
          <button key={i} className={`btn sm${intelSlot === i ? ' on' : ''}`} onClick={() => setFocusOpp(i)}>{oppSpecies(battle, result?.mons, i) || n}</button>
        ))}
      </div>
      <Intel fmt={fmt} gen={gen} battle={battle} result={result} slot={intelSlot} onMegaPlan={plan => update(b => ({...b, megaPlan: plan}))} />
    </div>
  );

  const tap = (r: MonRef) => {
    if (r.side === 'opp') setFocusOpp(r.slot);
    setActor(actor && sameMon(actor, r) ? null : r);
  };

  const sendIn = (side: SideID, position: number, slot: number) => {
    run((b, c) => logSwitch(c, b, side, position, slot));
    setBenchPick(null);
  };

  const onBench = (side: SideID, slot: number) => {
    const positions = battle.live.active[side];
    const empty = positions.findIndex(p => p === null || (battle.live.mons[`${side}${p}`]?.hp ?? 1) <= 0);
    if (positions.length === 1) return sendIn(side, 0, slot);
    if (empty >= 0) return sendIn(side, empty, slot);
    setBenchPick({side, slot});
  };

  return (
    <div className={`bt${basic ? ' basic' : ''}`}>
      <div className="bt-main">
        {stale && (
          <div className="banner warn row" role="alert">
            <span style={{flex: 1, minWidth: 0}}>
              The app was updated after this page opened, so its calculations can't start. Reload the page to carry on: the
              battle stays as it is (then Capture game again).
            </span>
            <button className="btn sm" onClick={() => location.reload()}>Reload</button>
          </div>
        )}
        {!stale && failure && !result && (
          <div className="banner warn" role="alert">Couldn't work out this battle: {failure}</div>
        )}
        <div className="bt-head">
          <span className="turn">T{battle.turn}</span>
          <button className={`btn primary sm${everyoneMoved(battle) ? ' ready' : ''}`} onClick={() => {
            run((b, c) => endTurn(c, b));
            tick();
          }}>End turn</button>
          <button className="btn sm" disabled={!battle.events.length} onClick={undoLast} title="Undo the last entry">↶ Undo</button>
          {!basic && <div className="bt-pills"><Pills battle={battle} update={update} /></div>}
          <button className="btn sm view-toggle" onClick={toggleView}
            title={basic ? 'Everything: the HP left, the log, their sets and spreads (M)' : 'Just the order, the field and the board (M)'}>
            {basic ? 'Details ▸' : '◂ Basic'}
          </button>
        </div>
        <WatchFor gen={gen} fmt={fmt} battle={battle} result={result} trickRoom={trickRoom} />
        {/* In the basic view it sits under the board (the stylesheet moves it), the same component so it reads on. */}
        <ScreenFeed battleId={battle.id} gen={gen} result={result} run={run} ctxFor={b => stateCtx(fmt, gen, b, result?.mons)}
          onAskSwitch={(side, slot) => setBenchPick({side, slot})} onLogged={tick} />

        <ChecksPanel battle={battle} result={result} ctx={ctx} run={run} />
        {basic ? (
          // Before both sides are out, there's no order nor board to show: their likely leads instead.
          sidesOut ? (
            <div className="glance">
              <OrderStrip gen={gen} battle={battle} result={result} skip={whatIfOut} onPick={tap} />
              <FieldNow battle={battle} />
            </div>
          ) : (
            <>
              <MetBefore gen={gen} past={past} />
              <PublishedPanel published={published} />
              <LeadsPanel battle={battle} past={past} />
              <Matchups gen={gen} battle={battle} pool={myPoolOf(battle, fmt.bring)} matrix={matrix} />
            </>
          )
        ) : (
          <>
            {!sidesOut && <MetBefore gen={gen} past={past} />}
            {!sidesOut && <PublishedPanel published={published} />}
            <LeadsPanel battle={battle} past={past} />
            <Matchups gen={gen} battle={battle} pool={myPoolOf(battle, fmt.bring)} matrix={matrix} />
            <Side gen={gen} battle={battle} result={result} ctx={ctx} side="opp" selected={actor}
              onTap={tap} onEmpty={pos => setBenchPick({side: 'opp', position: pos})} onBench={slot => onBench('opp', slot)} />
            <FieldStrip battle={battle} />
            <Side gen={gen} battle={battle} result={result} ctx={ctx} side="me" selected={actor}
              onTap={tap} onEmpty={pos => setBenchPick({side: 'me', position: pos})} onBench={slot => onBench('me', slot)} />
            <SpeedOrder battle={battle} result={result} skip={whatIfOut} />
          </>
        )}
        <Board gen={gen} fmt={fmt} battle={battle} result={result} switchIns={switchIns} candidates={candidates}
          layout={basic ? 'side' : 'stack'} onMegaPlan={plan => update(b => ({...b, megaPlan: plan}))} whatIf={whatIf} onWhatIf={setWhatIf} helping={helping} onHelping={setHelping} />
        <div className="note kbd-hint">Keys: Q W their Pokémon · A S yours · E end turn · Ctrl+Z undo · M {basic ? 'details' : 'basic view'}</div>

        {benchPick && !(benchPick.slot !== undefined && battle.live.active[benchPick.side].includes(benchPick.slot)) && (
          <div className="panel col">
            {benchPick.slot !== undefined ? (
              <>
                <div className="small">Send in {monLabel(battle, result?.mons, {side: benchPick.side, slot: benchPick.slot})} for…</div>
                <div className="targets-pick">
                  {battle.live.active[benchPick.side].map((s, pos) => (
                    <button key={pos} className="btn" style={{minHeight: 48}} onClick={() => sendIn(benchPick.side, pos, benchPick.slot!)}>
                      {s === null ? 'empty slot' : monLabel(battle, result?.mons, {side: benchPick.side, slot: s})}
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <>
                <div className="small">Who comes in?</div>
                <div className="targets-pick">
                  {(benchPick.side === 'me' ? myPoolOf(battle, fmt.bring) : battle.oppPreview.map((_, i) => i))
                    .filter(s => !battle.live.active[benchPick.side].includes(s) && (battle.live.mons[`${benchPick.side}${s}`]?.hp ?? 1) > 0)
                    .map(s => (
                      <button key={s} className="btn" style={{minHeight: 48}} onClick={() => sendIn(benchPick.side, benchPick.position!, s)}>
                        {monLabel(battle, result?.mons, {side: benchPick.side, slot: s})}
                      </button>
                    ))}
                </div>
              </>
            )}
            <button className="btn sm ghost" onClick={() => setBenchPick(null)}>cancel</button>
          </div>
        )}

        {actor && (
          <ActionSheet
            key={`${actor.side}${actor.slot}${battle.events.length}`}
            gen={gen} battle={battle} mons={result?.mons} ctx={ctx} actor={actor}
            queue={queue} onPickActor={pickActor}
            onClose={() => setActor(null)}
            onCommit={draft => {
              // Straight on to whoever should move next; the sheet closes once everyone has.
              const after: {next: MonRef | null} = {next: null};
              run((b, c) => {
                const nb = logAction(c, b, draft);
                after.next = nextToMove(nb, result)[0] ?? null;
                return nb;
              });
              tick();
              pickActor(after.next);
            }}
            onMega={forme => {
              run((b, c) => logMega(c, b, actor, forme));
            }}
            onReveal={(what, value, negate) => {
              update(b => logReveal(b, actor, what, value, negate));
              setActor(null);
            }}
            onSwitch={() => {
              const pos = battle.live.active[actor.side].indexOf(actor.slot);
              setBenchPick({side: actor.side, position: pos});
              setActor(null);
            }}
          />
        )}

        {!basic && <div className="tabs">
          <button className={`mobile-only${panel === 'intel' ? ' on' : ''}`} onClick={() => setPanel('intel')}>Intel</button>
          <button className={panel === 'log' || panel === 'intel' ? 'desktop-on' + (panel === 'log' ? ' on' : '') : ''} onClick={() => setPanel('log')}>Log ({battle.events.length})</button>
          <button className={panel === 'settings' ? 'on' : ''} onClick={() => setPanel('settings')}>Settings</button>
        </div>}
        {!basic && (panel === 'log' || panel === 'intel') && (
          <div className={panel === 'intel' ? 'desktop-only' : ''}><Log battle={battle} result={result} run={run} update={update} /></div>
        )}
        {!basic && panel === 'settings' && <Settings battle={battle} update={update} onDelete={onDelete} />}
        {!basic && panel === 'intel' && <div className="mobile-only">{intel}</div>}
      </div>
      {!basic && <div className="bt-side desktop-only">{intel}</div>}
    </div>
  );
}

