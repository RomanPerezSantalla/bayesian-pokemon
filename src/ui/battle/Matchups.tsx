import {useState} from 'react';
import type {Gen} from '../../data/dex';
import type {MatrixCell, MatrixMove} from '../../engine/matrix';
import type {Battle} from '../../engine/types';
import type {MatchupMatrix} from '../../engine/worker';
import {Sprite, TypeTab} from '../common';
import {pct} from '../format';
import {AHEAD, cellTitle, explain, koText, speedBadge, surprise, tally, tone, type Reason} from './matrixText';

/** The value most of them have (the first such). */
function common<T>(xs: readonly T[]): T | undefined {
  const n = new Map<T, number>();
  for (const x of xs) n.set(x, (n.get(x) ?? 0) + 1);
  let best: T | undefined;
  let most = 0;
  for (const [x, k] of n) if (k > most) [best, most] = [x, k];
  return best;
}

const range = (lo: number, hi: number) => (lo === hi ? `${lo}` : `${lo}–${hi}`);
const dmg = (m: MatrixMove) => range(Math.round(m.lo), Math.round(m.hi)) + '%';

/**
 * At team preview: each of their six (the rows) against each of yours (the columns), one on one as if both led, from
 * the sets they run as often as they run them (engine/matrix.ts). A square: your chance to win it, coloured by it; how
 * soon your best attack KOs theirs (▲) and how soon the worst of theirs KOs yours (▼); who moves first; "!" where a
 * coverage move not every set runs is what beats yours. A tap on a square says why. A row with none of yours ahead of
 * it is a threat to plan for. Open at team preview, then one line (a tap opens it).
 */
export function Matchups({gen, battle, pool, matrix}: {gen: Gen; battle: Battle; pool: readonly number[]; matrix: MatchupMatrix | null}) {
  const [open, setOpen] = useState<boolean | null>(null);
  const [sel, setSel] = useState<{j: number; i: number} | null>(null);
  const six = battle.oppPreview;
  const team = battle.myTeam.map(m => m.species);
  if (!matrix || matrix.six.join('|') !== six.join('|') || matrix.team.join('|') !== team.join('|')) return null;

  const preview = !battle.events.some(e => e.kind === 'switch');
  const shown = open ?? preview;
  const rows = six.flatMap((name, j) => (name && (matrix.cells[j] || matrix.pending) ? [{j, name}] : []));
  const mine = team.map((name, i) => ({i, name}));
  const cell = (j: number, i: number): MatrixCell | undefined => matrix.cells[j]?.[i];
  const done = rows.reduce((n, r) => n + mine.filter(m => cell(r.j, m.i)).length, 0);
  // With four of yours chosen, those four are the ones that count (the other two dimmed).
  const brought = pool.length < team.length;
  const counts = (i: number) => !brought || pool.includes(i);
  // Of theirs, those none of yours is ahead of (all of its row worked out).
  const answers = (j: number) => mine.filter(m => counts(m.i) && (cell(j, m.i)?.win ?? 0) >= AHEAD).length;
  const rowDone = (j: number) => mine.every(m => cell(j, m.i));
  const threats = rows.filter(r => rowDone(r.j) && answers(r.j) === 0);
  const picked = sel && cell(sel.j, sel.i);

  return (
    <div className={`mx${shown ? ' open' : ''}`}>
      <button type="button" className="mx-head" onClick={() => setOpen(!shown)} aria-expanded={shown}
        title={shown ? 'Fold it to one line' : 'Each of theirs against each of yours'}>
        <span className="glance-label">Matchups</span>
        <span className="muted">one on one, as if both led</span>
        {matrix.pending > 0 && <span className="muted">· working out {done} of {done + matrix.pending}…</span>}
        {threats.length > 0 && (
          <span className="mx-threats" title={`None of yours${brought ? ' brought' : ''} is ahead of ${threats.map(t => t.name).join(' or ')} one on one`}>
            <b>None of yours ahead of</b>
            {threats.map(t => <span key={t.j} className="mx-threat"><Sprite gen={gen} species={t.name} />{t.name}</span>)}
          </span>
        )}
        <span className="watch-fold">{shown ? '▾' : '▸'}</span>
      </button>
      {shown && (
        <>
          <div className="mx-scroll">
            <div className="mx-grid" style={{gridTemplateColumns: `max-content repeat(${mine.length}, minmax(5.4em, 1fr)) max-content`}}>
              <div className="mx-corner-head muted">Theirs ↓ · yours →</div>
              {mine.map(m => {
                const col = rows.map(r => cell(r.j, m.i)).filter((c): c is MatrixCell => !!c);
                const mega = col.find(c => c.myMega)?.myMega;
                const spe = common(col.map(c => c.speed.mine));
                const t = tally(col);
                return (
                  <div key={m.i} className={`mx-col${counts(m.i) ? '' : ' dim'}`} title={`Your ${m.name}${mega ? ` (as ${mega})` : ''}`}>
                    <Sprite gen={gen} species={mega ?? m.name} />
                    <span className="mx-name">{m.name}</span>
                    {mega && <span className="tag mega">Mega</span>}
                    {spe !== undefined && <small>Spe {spe}</small>}
                    {col.length > 0 && (
                      <small className="mx-tally" title={`Ahead of ${t.ahead} of their six one on one (you win ${pct(AHEAD)} or more), behind ${t.behind} (${pct(1 - AHEAD)} or less)`}>
                        <span className="good">{t.ahead} ahead</span><span className="bad">{t.behind} behind</span>
                      </small>
                    )}
                  </div>
                );
              })}
              <div className="mx-col mx-sum-head muted" title={`How many of yours${brought ? ' brought' : ''} win ${pct(AHEAD)} or more against it one on one`}>Yours ahead</div>

              {rows.flatMap(r => {
                const line = mine.map(m => cell(r.j, m.i)).filter((c): c is MatrixCell => !!c);
                const mega = line.find(c => c.theirMega)?.theirMega;
                const spe = common(line.map(c => range(c.speed.lo, c.speed.hi)));
                const n = answers(r.j);
                return [
                  <div key={`h${r.j}`} className="mx-row" title={`Their ${r.name}${mega ? `, counted as ${mega.forme} where it holds the stone (${pct(mega.p)} of its sets)` : ''}`}>
                    <Sprite gen={gen} species={r.name} />
                    <span className="mx-row-text">
                      <span className="mx-name">{r.name}</span>
                      <small>
                        {spe !== undefined && <>Spe {spe}</>}
                        {mega && <span className="tag mega">Mega {pct(mega.p)}</span>}
                      </small>
                    </span>
                  </div>,
                  ...mine.map(m => {
                    const c = cell(r.j, m.i);
                    const dim = !counts(m.i);
                    if (!c) {
                      return (
                        <div key={`${r.j}|${m.i}`} className={`mx-cell wait${dim ? ' dim' : ''}`}>
                          {matrix.pending ? '…' : '?'}
                        </div>
                      );
                    }
                    const t = tone(c.win);
                    const best = c.myMoves[0];
                    const sp = speedBadge(c.speed.theyFirst);
                    const k = surprise(c);
                    const on = sel?.j === r.j && sel.i === m.i;
                    const bg = t.side === 'even' ? undefined
                      : {background: `color-mix(in srgb, var(--${t.side}) ${Math.round(12 + t.strength * 38)}%, var(--panel-2))`};
                    return (
                      <button key={`${r.j}|${m.i}`} type="button" style={bg}
                        className={`mx-cell t-${t.side}${on ? ' sel' : ''}${dim ? ' dim' : ''}`}
                        title={cellTitle(c, m.name, r.name)} aria-pressed={on}
                        onClick={() => setSel(on ? null : {j: r.j, i: m.i})}>
                        <span className="mx-top">
                          {k ? <b className="mx-surprise">!</b> : <span />}
                          <span className={`mx-speed ${sp.cls}`}>{sp.text}</span>
                        </span>
                        <b className="mx-win">{pct(c.win)}</b>
                        <span className="mx-hit mine">▲ {best ? koText(best.ko, best.hi) : '—'}</span>
                        <span className="mx-hit theirs">▼ {koText(c.threat, Math.max(0, ...c.theirMoves.map(x => x.hi)))}</span>
                      </button>
                    );
                  }),
                  <div key={`s${r.j}`} className={`mx-sum${!rowDone(r.j) ? ' muted' : n === 0 ? ' bad' : n === 1 ? ' warn' : ''}`}>
                    {!rowDone(r.j) && !n ? '…' : n === 0 ? 'none' : n}
                  </div>,
                ];
              })}
            </div>
          </div>
          {picked ? (
            <Why gen={gen} cell={picked} mine={team[picked.mine]} theirs={six[picked.theirs]} onClose={() => setSel(null)} />
          ) : (
            <div className="note mx-legend">
              Your chance to win each one on one, green to red. ▲ your best attack on it, ▼ the worst of its on yours (as
              often as its sets run each): how soon it KOs. 1st or 2nd: who moves first. ! a coverage move not on every
              set is what beats yours. Tap a square for why.
            </div>
          )}
        </>
      )}
    </div>
  );
}

const KIND_LABEL: Record<Reason['kind'], string> = {speed: 'Speed', mine: 'Yours', theirs: 'Theirs', hold: 'Holds', why: 'Why', given: 'Given'};

/** A square's reasons: who moves first, the attacks each way (with how often theirs are run), what decides it. */
function Why({gen, cell, mine, theirs, onClose}: {gen: Gen; cell: MatrixCell; mine: string; theirs: string; onClose(): void}) {
  const lines = explain(cell, mine, theirs);
  const say = (kind: Reason['kind']) => lines.filter(l => l.kind === kind).map((l, k) => (
    <div key={`${kind}${k}`} className={`mx-why ${kind}`}>
      {k === 0 ? <span className="glance-label">{KIND_LABEL[kind]}</span> : <span />}
      <span>{l.text}</span>
    </div>
  ));
  const theirMoves = cell.theirMoves.filter(m => (m.p ?? 1) >= 0.05 || (m.lost ?? 0) >= 0.05 || m.seen);
  return (
    <div className="mx-detail">
      <div className="mx-detail-head">
        <Sprite gen={gen} species={cell.myMega ?? mine} />
        <span>Your <b>{mine}</b> against their <b>{theirs}</b></span>
        <Sprite gen={gen} species={theirs} />
        <span className={`mx-detail-win ${tone(cell.win).side}`}>you win {pct(cell.win)}</span>
        <button type="button" className="btn sm" onClick={onClose} aria-label="Close">✕</button>
      </div>
      {say('speed')}
      <div className="mx-moves">
        <div className="mx-moves-side">
          <div className="glance-label me">Yours on it</div>
          {cell.myMoves.length ? cell.myMoves.map((m, k) => (
            <div key={m.move} className={`mx-move${k === 0 ? ' best' : ''}`}>
              <TypeTab type={m.type} eff={m.eff} />
              <span className="mx-move-name">{m.move}</span>
              <span className="mono">{m.hi > 0 ? dmg(m) : '—'}</span>
              <b>{koText(m.ko, m.hi)}</b>
              <small title="Your chance to win using it">{m.win !== undefined ? `win ${pct(m.win)}` : ''}</small>
            </div>
          )) : <div className="muted">No attack of yours counts here.</div>}
        </div>
        <div className="mx-moves-side">
          <div className="glance-label opp">Its on yours</div>
          {theirMoves.length ? theirMoves.map(m => (
            <div key={m.move} className={`mx-move${(m.lost ?? 0) >= 0.1 ? ' decides' : ''}`}>
              <TypeTab type={m.type} eff={m.eff} />
              <span className="mx-move-name">
                {m.move}
                {m.coverage && m.hi > 0 && <span className="mx-cov" title="Not a type of its own: coverage"> coverage</span>}
              </span>
              <span className="mono">{m.hi > 0 ? dmg(m) : '—'}</span>
              <b>{koText(m.ko, m.hi)}</b>
              <small title="How often its sets run it">{m.seen ? 'seen' : pct(m.p ?? 1)}</small>
            </div>
          )) : <div className="muted">No attack of its is on enough of its sets to count.</div>}
        </div>
      </div>
      {say('hold')}
      {say('why')}
      <div className="note">{lines.find(l => l.kind === 'given')?.text}</div>
    </div>
  );
}
