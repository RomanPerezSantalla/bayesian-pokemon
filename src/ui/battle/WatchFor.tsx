import {Fragment, useMemo, useState} from 'react';
import type {Gen} from '../../data/dex';
import type {FormatData} from '../../data/format';
import {myPoolOf} from '../../engine/battle';
import {leadOdds} from '../../engine/leads';
import type {Battle} from '../../engine/types';
import type {InferResult, TrickRoomCounters} from '../../engine/worker';
import {Sprite} from '../common';
import {pct} from '../format';
import {cameIn, useLeads} from './Leads';
import {trickRoomLines, type TrickRoomLine} from './trickRoom';
import {watchFor, type Attack, type Has, type Setter, type Watch} from './watch';

const WHEN: Record<string, string> = {
  'in Grassy Terrain': 'in Grassy Terrain',
  'Gale Wings, at full HP': 'with Gale Wings, at full HP',
  Triage: 'with Triage',
};
const said = (x: {p: number; seen: boolean}) => (x.seen ? 'seen' : pct(x.p));
const attackTitle = (a: Attack) => `${a.move}: +${a.pr}${a.when ? ` ${WHEN[a.when] ?? a.when}` : ''}, ${a.seen ? 'seen' : `on ${pct(a.p)} of its sets`}`;

/**
 * At the top of the battle, from team preview on, three rows (watch.ts): their priority attacks, their Trick Room
 * setters (the odd ones marked; on a slow six, the ones that can learn it) with, at team preview, the two of yours that
 * KO each before it goes up (trickRoom.ts, its words on hover), and their Wide Guard. Once their four are in, only
 * theirs. Open till the first turn's over, then one line of sprites; a tap opens or closes it.
 */
export function WatchFor({gen, fmt, battle, result, trickRoom}: {
  gen: Gen; fmt: FormatData; battle: Battle; result: InferResult | null; trickRoom?: TrickRoomCounters | null;
}) {
  const table = useLeads(fmt.gameType === 'doubles');
  const six = battle.oppPreview;
  const came = cameIn(battle);
  const pool = myPoolOf(battle, fmt.bring);
  const {w, tr} = useMemo(() => {
    // Once all they brought have come in, the other two aren't in the game.
    const playing = came.length >= fmt.bring ? six.map((n, k) => (came.includes(k) ? n : '')) : six;
    const w = watchFor(gen, fmt, playing, result?.mons ?? []);
    // Trick Room's counter is for the turn they lead, with the leads' odds while none of theirs has come in.
    const odds = table && six.length === 6 && six.every(Boolean) && !came.length ? leadOdds(table, six) : null;
    const tr = came.length ? {lines: [], pending: []} : trickRoomLines(six, battle.myTeam, pool, trickRoom ?? null, odds);
    return {w, tr};
    // The battle's parts it reads, by value (a new battle object each entry would redo it for nothing).
  }, [gen, fmt, six, result, table, battle.myTeam, pool.join(), came.join(), trickRoom]);
  const [open, setOpen] = useState<boolean | null>(null);
  if (!w.priority.length && !w.trickRoom.length && !w.couldTrickRoom.length && !w.wideGuard.length) return null;
  const shown = open ?? battle.turn <= 1;
  const mine = (slot: number) => battle.myTeam[slot]?.species ?? '?';
  const counter = (slot: number) => {
    const l: TrickRoomLine | undefined = tr.lines.find(x => x.slot === slot);
    if (l) {
      return (
        <span className="watch-ko" title={l.line}>
          {l.mine ? <>KO first {l.mine.map(m => <Sprite key={m} gen={gen} species={mine(m)} />)} {pct(l.ko)}</> : <span className="muted">no two of yours KO it first</span>}
        </span>
      );
    }
    if (tr.pending.includes(slot)) return <span className="watch-ko muted" title="Working out which two of yours KO it before Trick Room goes up">KO first …</span>;
    return null;
  };
  const none = <span className="muted">none</span>;
  /** "Hatterene: Trick Room, on 90% of its sets", for the titles. */
  const titleOf = (h: Has, what: string) => `${h.name}: ${what}, ${h.seen ? 'seen' : `on ${pct(h.p)} of its sets`}`;
  const priorityTitle = (p: Watch['priority'][number]) => `${p.name}: ${p.attacks.map(attackTitle).join('; ')}`;
  const setterTitle = (s: Setter) => `${titleOf(s, 'Trick Room')}${s.odd ? ' (not a setter you would expect)' : ''}`;
  const couldTitle = 'Not on their usual sets, but they can learn it, and their six is slow';

  if (!shown) {
    // Folded: each row's Pokémon, the details on hover.
    return (
      <div className="watch" role="note">
        <button type="button" className="watch-head" onClick={() => setOpen(true)} aria-expanded={false} title="What each has">
          <span className="glance-label">Watch for</span>
          {w.priority.length > 0 && (
            <span className="watch-sum"><b>Priority</b>{w.priority.map(p => <span key={p.slot} title={priorityTitle(p)}><Sprite gen={gen} species={p.name} /></span>)}</span>
          )}
          {(w.trickRoom.length > 0 || w.couldTrickRoom.length > 0) && (
            <span className="watch-sum">
              <b>Trick Room</b>
              {w.trickRoom.map(s => <span key={s.slot} className={s.odd ? 'odd' : undefined} title={setterTitle(s)}><Sprite gen={gen} species={s.name} /></span>)}
              {w.couldTrickRoom.map(s => <span key={s.slot} className="could" title={`${s.name}: ${couldTitle}`}><Sprite gen={gen} species={s.name} /></span>)}
            </span>
          )}
          {w.wideGuard.length > 0 && (
            <span className="watch-sum"><b>Wide Guard</b>{w.wideGuard.map(g => <span key={g.slot} title={titleOf(g, 'Wide Guard')}><Sprite gen={gen} species={g.name} /></span>)}</span>
          )}
          <span className="watch-fold">▸</span>
        </button>
      </div>
    );
  }
  return (
    <div className="watch open" role="note">
      <button type="button" className="watch-head" onClick={() => setOpen(false)} aria-expanded title="Fold it to one line">
        <span className="glance-label">Watch for</span>
        <span className="watch-fold">▾</span>
      </button>
      <div className="watch-grid">
        <b className="watch-kind">Priority</b>
        <div className="watch-cells">
          {w.priority.length ? w.priority.map(p => (
            <span key={p.slot} className="watch-chip" title={priorityTitle(p)}>
              <Sprite gen={gen} species={p.name} />
              <span>{p.attacks.map((a, i) => <Fragment key={a.move}>{i ? ', ' : ''}{a.move} <small>{said(a)}</small></Fragment>)}</span>
            </span>
          )) : none}
        </div>
        <b className="watch-kind">Trick Room</b>
        <div className="watch-cells">
          {w.trickRoom.map(s => (
            <span key={s.slot} className={`watch-chip${s.odd ? ' odd' : ''}`}>
              <span title={setterTitle(s)}><Sprite gen={gen} species={s.name} /> <small>{said(s)}</small>{s.odd && <small className="warn"> odd</small>}</span>
              {counter(s.slot)}
            </span>
          ))}
          {w.couldTrickRoom.length > 0 && (
            <span className="watch-chip could" title={couldTitle}>
              <small>can learn it</small>{w.couldTrickRoom.map(s => <Sprite key={s.slot} gen={gen} species={s.name} />)}
            </span>
          )}
          {!w.trickRoom.length && !w.couldTrickRoom.length && none}
        </div>
        <b className="watch-kind">Wide Guard</b>
        <div className="watch-cells">
          {w.wideGuard.length ? w.wideGuard.map(g => (
            <span key={g.slot} className="watch-chip" title={titleOf(g, 'Wide Guard')}><Sprite gen={gen} species={g.name} /> <small>{said(g)}</small></span>
          )) : none}
        </div>
      </div>
    </div>
  );
}
