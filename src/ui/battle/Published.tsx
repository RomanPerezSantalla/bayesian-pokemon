import {useEffect, useState} from 'react';
import type {Gen} from '../../data/dex';
import type {FormatData} from '../../data/format';
import {loadPublished, NO_PUBLISHED, publishedFor, type Published} from '../../data/published';
import {publishedWeight} from '../../engine/posterior';
import {sixKey} from '../../engine/battle';
import type {Battle} from '../../engine/types';

const DAY = 86_400_000;

/**
 * Published teams of this battle's six (doubles), public by the day it was played: their sets count as likely theirs
 * (the worker's beliefs), and the Published panel says so. Asked for once a six is in; the server fetches newer ones in
 * the background, so a battle soon after it starts may have the last run's.
 */
export function usePublished(fmt: FormatData | null, gen: Gen | null, battle: Battle | undefined): Published {
  const preview = battle?.oppPreview ?? [];
  const six = fmt?.gameType === 'doubles' && preview.length === 6 && preview.every(Boolean) ? sixKey(preview) : '';
  const created = battle?.created ?? 0;
  const [got, setGot] = useState<Published>(NO_PUBLISHED);
  useEffect(() => {
    if (!fmt || !gen || !six) return;
    let live = true;
    const names = six.split('|');
    loadPublished(gen, names).then(teams => {
      if (!live) return;
      const mine = publishedFor(fmt, names, teams, created + DAY);
      setGot(mine.length ? {six, teams: mine} : NO_PUBLISHED);
    });
    return () => {
      live = false;
    };
  }, [fmt, gen, six, created]);
  return six && got.six === six ? got : NO_PUBLISHED;
}

/** 1st, 2nd, 3rd, 11th, 21st… */
const place = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
// "6 Dec", as the rest of the board's English reads.
const day = (t: number) => new Date(t).toLocaleDateString('en-GB', {day: 'numeric', month: 'short', timeZone: 'UTC'});

/**
 * At team preview, against a six published before (pastes, YouTube team videos, tournament team lists): how often and
 * how well it did, in one line. The board counts its sets as likely theirs (publishedWeight), not as known.
 */
export function PublishedPanel({published}: {published: Published}) {
  const {teams} = published;
  if (!teams.length) return null;
  const lists = teams.filter(t => t.source === 'list').reduce((n, t) => n + t.n, 0);
  const pastes = teams.filter(t => t.source === 'paste').reduce((n, t) => n + t.n, 0);
  const weight = publishedWeight({paste: pastes > 0, list: lists > 0});
  const channels = [...new Set(teams.flatMap(t => (t.channel ? [t.channel] : [])))];
  const best = teams.filter(t => t.placing && t.event).sort((a, b) => a.placing! - b.placing!)[0];
  const parts = [
    lists ? `${lists} tournament team list${lists > 1 ? 's' : ''}` : '',
    pastes ? `${pastes} paste${pastes > 1 ? 's' : ''}${teams.some(t => t.sets.some(s => s.sp)) ? ' with stat points' : ''}` : '',
    channels.length ? `from ${channels.join(' and ')}'s video${channels.length > 1 ? 's' : ''}` : '',
    // (Its name before any "|": "Weekly #3 | Prize …".)
    best ? `best ${place(best.placing!)}${best.players ? ` of ${best.players}` : ''} (${best.event!.split('|')[0].trim()})` : '',
  ].filter(Boolean);
  return (
    <div className="panel col published">
      <h3>Published <span className="note">{day(teams[0].at)}</span></h3>
      <div className="note">
        {parts.join(' · ')}. The board counts these sets as {Math.round((weight.paste + weight.list) * 100)}% likely theirs.
      </div>
    </div>
  );
}
