import {useEffect, useState} from 'react';
import type {Gen} from '../../data/dex';
import {metBefore} from '../../engine/battle';
import {collectFacts, SAME_SETS} from '../../engine/posterior';
import type {Battle} from '../../engine/types';
import {battlesById, useStore} from '../../state/store';
import {ItemIcon, Sprite} from '../common';
import {cameIn} from './Leads';

const NONE: Battle[] = [];

/**
 * The battles before this one against the same six (newest first), in full, once loaded: their sets then count as
 * likely their sets now (the worker's beliefs, the lead odds), and the Met-before panel shows them.
 */
export function useMetBefore(battle: Battle | undefined): Battle[] {
  const infos = useStore(s => s.battles);
  const ids = battle ? metBefore(battle, infos, i => i.six, i => i.entries > 0).map(i => i.id) : [];
  const key = ids.join(',');
  const [past, setPast] = useState<Battle[]>(NONE);
  useEffect(() => {
    if (!key) {
      setPast(NONE);
      return;
    }
    let live = true;
    battlesById(key.split(',')).then(bs => live && setPast(bs.length ? bs : NONE));
    return () => {
      live = false;
    };
  }, [key]);
  return past;
}

/** Their two that led a battle, and the ones they brought after (as they came in). */
export function leadsOf(b: Battle): {leads: string[]; brought: string[]} {
  const order = cameIn(b).map(s => b.oppPreview[s]);
  return {leads: order.slice(0, 2), brought: order.slice(2)};
}

// "6 Dec", as the rest of the board's English reads.
const day = (t: number) => new Date(t).toLocaleDateString('en-GB', {day: 'numeric', month: 'short'});

/**
 * At team preview, against a six met before: when, what they led and brought, and what each showed then (item,
 * ability, Mega, moves), all of which the board counts as likely the same again (not as known).
 */
export function MetBefore({gen, past}: {gen: Gen; past: Battle[]}) {
  const last = past[0];
  if (!last) return null;
  const {leads, brought} = leadsOf(last);
  const shown = last.oppPreview.map((name, slot) => ({name, slot, f: collectFacts(last, slot)}))
    .filter(({slot, f}) => cameIn(last).includes(slot) || f.items.length || f.abilities.length || f.moves.length);
  return (
    <div className="panel col met-before">
      <h3>Met before <span className="note">{past.map(b => day(b.created)).join(', ')}</span></h3>
      {leads.length > 0 && (
        <div className="note">Led {leads.join(' + ')}{brought.length ? `, then ${brought.join(', ')}` : ''}.</div>
      )}
      {shown.map(({name, slot, f}) => {
        const mega = f.formes.find(x => /-Mega/.test(x));
        return (
          <div key={slot} className="met-row">
            <Sprite gen={gen} species={mega ?? name} />
            <div className="met-what">
              <b>{name}</b>
              {f.items.map(i => <span key={i} className="tag"><ItemIcon name={i} />{i}</span>)}
              {f.abilities.map(a => <span key={a} className="tag">{a}</span>)}
              {f.moves.length > 0 && <span className="met-moves">{f.moves.join(' · ')}</span>}
            </div>
          </div>
        );
      })}
      <div className="note">The board counts these as {Math.round(SAME_SETS * 100)}% likely the same again.</div>
    </div>
  );
}
