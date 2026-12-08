import type {SpeedMatchup, SpeedProfile} from '../../engine/predict';
import type {InferResult} from '../../engine/worker';
import type {Battle, MonRef} from '../../engine/types';
import {pBefore, predictedOrder} from './order';
import {pct} from '../common';
import {speedVerdict} from './verdict';
import {monLabel} from './names';

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/**
 * One HP bar that tells the whole story of a hit: what's surely left (solid),
 * the damage-roll spread (striped), and what's surely lost (faded). Fractions of max HP.
 */
export function DamageBar({hp, lo, hi}: {hp: number; lo: number; hi: number}) {
  const now = clamp01(hp);
  const worst = clamp01(now - hi);
  const best = clamp01(now - lo);
  const tone = worst > 0.5 ? 'g' : worst > 0.2 ? 'y' : 'r';
  return (
    <div className="dmg" title={`${Math.round(lo * 100)}–${Math.round(hi * 100)}% of max HP`}>
      <div className={`dmg-left ${tone}`} style={{width: `${worst * 100}%`}} />
      <div className="dmg-maybe" style={{left: `${worst * 100}%`, width: `${(best - worst) * 100}%`}} />
      <div className="dmg-lost" style={{left: `${best * 100}%`, width: `${(now - best) * 100}%`}} />
    </div>
  );
}

/** Its Speed now, and who moves first against each of your Pokémon (but those in `skip`). */
export function SpeedVerdicts({battle, oppName, speed, profile, trickRoom, skip = []}: {
  battle: Battle; oppName: string; speed: SpeedMatchup[]; profile: SpeedProfile; trickRoom: boolean; skip?: number[];
}) {
  const pool = battle.brought ?? battle.myTeam.map((_, i) => i);
  const list = speed.filter(s => pool.includes(s.mySlot) && !skip.includes(s.mySlot)).sort((a, b) => b.mySpeed - a.mySpeed);
  const range = profile.lo === profile.hi ? `${profile.mode}` : `${profile.lo}–${profile.hi}`;
  return (
    <div className="col">
      <div className="small">Its Speed now: <b className="mono">{range}</b>{profile.lo !== profile.hi && <span className="muted"> (95%)</span>}
        {trickRoom && <span className="warn"> · Trick Room: slower moves first</span>}</div>
      {list.length > 0 && (
        <div className="chips">
          {list.map(s => {
            const mine = battle.myTeam[s.mySlot].nickname || battle.myTeam[s.mySlot].species;
            const sv = speedVerdict(s, trickRoom, {mine, opp: oppName})!;
            return (
              <span key={s.mySlot} className={`verdict ${sv.cls}`}>
                {mine} <span className="mono">{s.mySpeed}</span> · <b>{sv.text}</b>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Who moves first among everyone on the field (same-priority moves), at a glance. */
/** `skip`: those that don't move this turn (those a what-if switches out, either side's). */
export function SpeedOrder({battle, result, skip = []}: {battle: Battle; result: InferResult | null; skip?: MonRef[]}) {
  const sorted = predictedOrder(battle, result).filter(r => !skip.some(x => x.side === r.ref.side && x.slot === r.ref.slot));
  if (sorted.length < 2) return null;
  const tr = battle.live.field.trickRoom;
  return (
    <div className="order">
      <span className="small muted">{tr ? 'Order (Trick Room)' : 'Order'}</span>
      {sorted.map((r, i) => {
        const next = sorted[i + 1];
        const p = next ? pBefore(r, next, tr) : 1;
        return (
          <span key={`${r.ref.side}${r.ref.slot}`} className="order-item">
            <span className={`order-mon ${r.ref.side}`}>
              {monLabel(battle, result?.mons, r.ref)} <span className="mono">{r.lo === r.hi ? r.lo : `${r.lo}–${r.hi}`}</span>
            </span>
            {next && <span className={`order-sep${p > 0.98 ? '' : ' unsure'}`}>{p > 0.98 ? '›' : `› ${pct(p)}`}</span>}
          </span>
        );
      })}
    </div>
  );
}
