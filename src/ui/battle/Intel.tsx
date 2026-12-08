import {useState} from 'react';
import {STAT_LABELS, move as dexMove, usesStatPoints, type Gen} from '../../data/dex';
import type {FormatData} from '../../data/format';
import type {StatBelief} from '../../engine/posterior';
import {OTHER_ITEM} from '../../engine/prior';
import type {MegaCount} from '../../engine/predict';
import type {InferResult, MonSummary} from '../../engine/worker';
import type {Battle} from '../../engine/types';
import {DistBars, DistRow, ItemIcon, Sprite, TypeTab, pct} from '../common';
import {oppSpecies, spokenName} from './names';
import {SpeedVerdicts} from './visuals';

/** 95% interval of a stat, drawn inside the prior's interval: it narrows as evidence comes in. */
function StatRow({s, unit}: {s: StatBelief; unit: string}) {
  const lo = Math.min(s.lo, s.priorLo);
  const hi = Math.max(s.hi, s.priorHi);
  const span = Math.max(1, hi - lo);
  const x = (v: number) => `${((v - lo) / span) * 100}%`;
  const w = (a: number, b: number) => `${Math.max(1.5, ((b - a) / span) * 100)}%`;
  const sure = s.lo === s.hi;
  const sp = s.sp.lo === s.sp.hi ? `${s.sp.mode}` : `${s.sp.lo}–${s.sp.hi}`;
  return (
    <div className="stat-row2">
      <span className="muted">{STAT_LABELS[s.stat]}</span>
      <div className="stat-ci" title={`prior 95%: ${s.priorLo}–${s.priorHi}`}>
        <div className="prior" style={{left: x(s.priorLo), width: w(s.priorLo, s.priorHi)}} />
        <div className={`post${sure ? ' sure' : ''}`} style={{left: x(s.lo), width: w(s.lo, s.hi)}} />
        <div className="mode" style={{left: x(s.mode)}} />
      </div>
      <span className="mono">
        {sure ? <b className="good">{s.mode} ✓</b> : <><b>{s.lo}–{s.hi}</b></>}
        <span className="muted"> · {sp} {unit}</span>
      </span>
    </div>
  );
}

/** One-line headline facts: what's certain, what's likely. */
export function headline(m: MonSummary, mega = false): string {
  const bits: string[] = [];
  const item = m.items.find(e => e.p > 0 && e.name !== OTHER_ITEM);
  if (item) bits.push(item.certain ? `${item.name} ✓` : `${item.name} ${pct(item.p)}`);
  const forme = m.formes.find(f => f.p > 0.5 && m.megaAbilityOf[f.name]);
  if (mega && forme) bits.push(`${m.megaAbilityOf[forme.name]} ✓`);
  else {
    const ab = m.abilities.find(e => e.p > 0);
    if (ab && (ab.certain || ab.p < 0.95)) bits.push(ab.certain ? `${ab.name} ✓` : `${ab.name} ${pct(ab.p)}`);
  }
  return bits.join(' · ');
}

/**
 * One block for the ability: the one in play now, plus what a Mega brings (each Mega has
 * exactly one ability, so it's only as uncertain as which Mega, if any, it holds the stone for).
 */
function Abilities({m, mega}: {m: MonSummary; mega: boolean}) {
  const megas = m.formes.filter(f => f.p > 0 && m.megaAbilityOf[f.name]);
  const entry = m.abilities.filter(a => a.p > 0);
  return (
    <div className="section col">
      <h3>Ability</h3>
      {mega && megas.length > 0 ? (
        <div className="dist">
          {megas.map(f => (
            <DistRow key={f.name} name={<>{m.megaAbilityOf[f.name]} <span className="muted small">{spokenName(f.name)}</span></>} p={f.p} certain={f.certain} />
          ))}
        </div>
      ) : (
        <DistBars entries={m.abilities} max={3} />
      )}
      {megas.length > 0 && !mega && (
        <div className="small">
          <span className="muted">If it Mega Evolves: </span>
          {megas.map((f, i) => (
            <span key={f.name}>{i > 0 && ' · '}<b>{m.megaAbilityOf[f.name]}</b> <span className="muted">({spokenName(f.name)}, {f.certain ? 'certain' : pct(f.p)})</span></span>
          ))}
        </div>
      )}
      {megas.length > 0 && mega && entry.length > 0 && (
        <div className="small muted">Before Mega Evolving: {entry.slice(0, 2).map(a => `${a.name} ${a.certain ? '✓' : pct(a.p)}`).join(' · ')}</div>
      )}
    </div>
  );
}

/**
 * Whether the damage and Speed below count it as Mega Evolving this turn, and why: it has the stone
 * (so it may), or it let a turn go by without (so it may not). The other way round is a tap away; where it
 * could be more than one Mega (Charizard's X and Y), so is each other one, counted with its own moves and stats.
 */
function MegaNote({m, onPlan}: {m: MegaCount; onPlan?: (v: boolean | string) => void}) {
  const stone = m.formes
    ? m.formes.map(f => `${spokenName(f.name)} ${pct(f.p)}`).join(', ')
    : m.p >= 0.995 ? 'it has the stone' : `${pct(m.p)} it has the stone`;
  const passed = m.passed ? `it didn't Mega Evolve on turn ${m.passed}` : '';
  const text = m.counted
    ? m.named
      ? `Counts it as ${spokenName(m.forme)}, as you said: its moves and stats (${stone}${passed ? `; ${passed}` : ''}).`
      : m.chosen
        ? `Counts it as ${spokenName(m.forme)}, as you said (${stone}${passed ? `; ${passed}` : ''}).`
        : `Counts it as ${spokenName(m.forme)} (${stone}): Mega Evolution comes before anyone moves, if it does.`
    : m.settled
      ? `Counts it as it is this turn: its moves have begun, and Mega Evolution comes before them (${stone}; it may next turn).`
    : m.chosen
      ? `Counts it as it is, as you said (${stone}).`
      : `Counts it as it is: ${passed}, though ${m.formes ? `it could be ${stone}` : stone} (it may yet).`;
  const others = m.formes?.filter(f => !(m.counted && f.name === m.forme)) ?? [];
  return (
    <div className="note">
      {text}
      {onPlan && !m.settled && (m.counted || !m.formes) && (
        <> <button className="btn sm ghost" onClick={() => onPlan(!m.counted)}>{m.counted ? 'count it as it is' : 'count it as Mega'}</button></>
      )}
      {onPlan && !m.settled && others.map(f => (
        <span key={f.name}> <button className="btn sm ghost" onClick={() => onPlan(f.name)}>count it as {spokenName(f.name)}</button></span>
      ))}
    </div>
  );
}

export function Intel({fmt, gen, battle, result, slot, onMegaPlan}: {
  fmt: FormatData; gen: Gen; battle: Battle; result: InferResult | null; slot: number;
  /** Count a Pokémon as Mega Evolving this turn, or not (see Battle.megaPlan). */
  onMegaPlan?(plan: NonNullable<Battle['megaPlan']>): void;
}) {
  const [more, setMore] = useState(false);
  const m = result?.mons[slot];
  if (!m) return <div className="panel empty">Loading beliefs…</div>;
  const live = battle.live;
  const species = oppSpecies(battle, result.mons, slot);
  const mega = !!live.mons[`opp${slot}`]?.mega;
  const mu = result.matchups[slot];
  const notes = result.notes.filter(n => n.slot === slot || n.slot === -1);
  const conflicts = notes.filter(n => n.kind === 'conflict');
  const unit = usesStatPoints(gen) ? 'SP' : 'EVs';
  const topItem = m.items.find(e => e.p > 0 && e.name !== OTHER_ITEM);
  const moveType = (name: string) => dexMove(gen, name)?.type ?? 'Normal';
  // Stats are for the forme it battles in: say so while a likely Mega hasn't evolved yet.
  const likelyMega = m.formes.find(f => f.p > 0.5 && m.megaAbilityOf[f.name]);
  const statsForme = !mega && likelyMega ? likelyMega.name : '';

  return (
    <div className="panel col intel">
      <div className="row" style={{flexWrap: 'nowrap'}}>
        <Sprite gen={gen} species={species} large />
        <div style={{minWidth: 0}}>
          <h2>{species}</h2>
          <div className="small muted with-icon">{topItem && <ItemIcon name={topItem.name} />}<span>{headline(m, mega) || 'no evidence yet'}</span></div>
        </div>
      </div>
      {conflicts.map((n, i) => <div key={i} className="note alert">⚠ {n.note}</div>)}

      {mu?.mega && (
        <MegaNote m={mu.mega} onPlan={onMegaPlan && (v => onMegaPlan({...battle.megaPlan, opp: {...battle.megaPlan?.opp, [slot]: v}}))} />
      )}

      {mu && (
        <div className="section col">
          <h3>Speed</h3>
          <SpeedVerdicts battle={battle} oppName={spokenName(species)} speed={mu.speed} profile={mu.profile} trickRoom={live.field.trickRoom} />
        </div>
      )}

      <div className="section">
        <h3>Item</h3>
        <DistBars entries={m.items} max={4} label={n => (n === OTHER_ITEM
          ? <span className="muted">other</span>
          : <span className="with-icon"><ItemIcon name={n} /><span className="nm">{n}</span></span>)} />
      </div>
      <Abilities m={m} mega={mega} />
      {!mega && m.formes.filter(f => f.p > 0 && !m.megaAbilityOf[f.name]).length > 1 && (
        <div className="section">
          <h3>Forme</h3>
          <DistBars entries={m.formes} max={3} />
        </div>
      )}
      <div className="section">
        {/* As the board's hits take them: as the Mega counted, where it could be more than one. */}
        <h3>Moves{mu?.moves && mu.mega?.counted ? ` as ${spokenName(mu.mega.forme)}` : ''}</h3>
        <div className="dist">
          {(mu?.moves ?? m.moves).filter(x => x.p > 0).slice(0, 8).map(x => (
            <DistRow key={x.name} name={<span className="with-icon"><TypeTab type={moveType(x.name)} /><span className="nm">{x.revealed ? <b>{x.name}</b> : x.name}</span></span>}
              p={x.p} prior={x.revealed ? undefined : x.prior} certain={x.revealed} />
          ))}
        </div>
      </div>

      <button className="btn sm ghost" onClick={() => setMore(!more)}>{more ? 'hide details' : 'For after the battle: stats, spreads, evidence…'}</button>
      {more && (
        <>
          <div className="section col">
            <h3>Stats{statsForme ? ` as ${statsForme}` : ''} · 95% range (grey: before any evidence)</h3>
            {m.stats.map(s => <StatRow key={s.stat} s={s} unit={unit} />)}
          </div>
          <div className="section">
            <h3>Likeliest spreads ({unit}, level {fmt.level})</h3>
            <table className="t mono">
              <tbody>
                {m.spreads.filter(s => s.p > 0).slice(0, 6).map((s, i) => (
                  <tr key={i}>
                    <td>{s.nature}</td>
                    <td>{s.evs.join('/')}</td>
                    <td className="muted">{s.stats.join('/')}</td>
                    <td style={{textAlign: 'right'}}>{pct(s.p)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="section col">
            <h3>Evidence</h3>
            {notes.length ? notes.map((n, i) => (
              <div key={i} className={`note${n.kind === 'conflict' ? ' alert' : ''}`}>
                {n.kind}: {n.note}{n.kind !== 'conflict' && n.consistent < 1 ? ` · ${pct(n.consistent)} of prior belief fit this` : ''}
              </div>
            )) : <div className="note">Nothing logged about it yet.</div>}
          </div>
          <div className="note">
            Priors: in-game ranked Battle Data{fmt.sources.official ? ` (season ${fmt.sources.official.season}, ${fmt.sources.official.date.replace(/_/g, '/')})` : ' (offline: using Showdown data)'},
            {' '}structure from Showdown {fmt.sources.structure.smogonId} {fmt.sources.structure.month}.
          </div>
        </>
      )}
    </div>
  );
}
