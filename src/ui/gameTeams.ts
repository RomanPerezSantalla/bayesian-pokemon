/**
 * Teams read off the game's team details screen while capturing (src/screen/details.ts): the latest one, each of its
 * two tabs as last read, made into sets (src/data/teamFromGame.ts). The capture panel offers every reading, whatever
 * its name (players don't always rename a team they change), to save as a new team, never over a saved one (an older
 * version is the player's to delete); the Teams page opens it, as a new team, to check first.
 */
import {useSyncExternalStore} from 'react';
import {getGen} from '../data/dex';
import {exportTeam, parseTeam} from '../data/paste';
import {setsFromDetails, type GameSet} from '../data/teamFromGame';
import {TYPE_NAMES, typeOff, type TypeMark} from '../screen/preview';
import {noCardSymbol, type DetailsCard, type DetailsTab} from '../screen/details';
import {onReadings} from '../screen/reader';
import {alike, samePrint} from '../screen/vision';
import {useStore, type SavedTeam} from '../state/store';
import {testLog} from '../testlog';
import {LAST_FORMAT} from './autoBattle';

export interface GameTeam {
  /** The team's name as the game shows it (as read). */
  name: string;
  /** Its name's print (the reading's teamPrint): what tells it from another, whatever alphabet it's in. */
  print: number[];
  moves?: DetailsCard[];
  stats?: DetailsCard[];
  /** When a tab of it was last read (a frame's time). */
  at: number;
  /** Its sets from what's read so far, each with what's unsure about it. */
  sets: GameSet[];
}

let latest: GameTeam | null = null;
/** The team being checked on the Teams page (opened from the capture panel). */
let draft: GameTeam | null = null;
/** The reading saved last (from the capture panel or the Teams page), the team it was saved as, and when. */
export interface GameTeamSaved {
  reading: GameTeam;
  id: string;
  at: number;
}
let saved: GameTeamSaved | null = null;
const watchers = new Set<() => void>();
const notify = () => {
  for (const w of watchers) w();
};
const subscribe = (w: () => void) => {
  watchers.add(w);
  return () => {
    watchers.delete(w);
  };
};

export const useGameTeam = (): GameTeam | null => useSyncExternalStore(subscribe, () => latest);
export const useGameDraft = (): GameTeam | null => useSyncExternalStore(subscribe, () => draft);
export const lastSavedGameTeam = (): GameTeamSaved | null => saved;
export const useGameTeamSaved = (): GameTeamSaved | null => useSyncExternalStore(subscribe, lastSavedGameTeam);

/** A type place as the nearest type's name ('' none): the same Pokémon shows the same on both tabs. */
const typeKey = (m: TypeMark) => {
  if (noCardSymbol(m)) return '';
  let best = '';
  let off = Infinity;
  for (const t of TYPE_NAMES) if (typeOff(m, t) < off) [best, off] = [t, typeOff(m, t)];
  return best;
};
const cardKey = (c: DetailsCard) => `${c.gender}:${c.types.map(typeKey).join('/')}`;

/**
 * The same name: by its print where both have one, as the same pixels (a name in another alphabet reads as different
 * nonsense each time; "HEAT" and "HEAT 2" read alike, but aren't the same width), else as read.
 */
function sameName(a: Pick<GameTeam, 'name' | 'print'>, name: string, print: readonly number[]): boolean {
  if (a.print.length && print.length) return samePrint(Uint16Array.from(a.print), Uint16Array.from(print));
  return alike(a.name, name) >= 0.8;
}

/**
 * A tab showing what it showed when read before: on Stats each card's numbers, one misread aside (Stat Points changed
 * change two: the stat's and its points'); on Moves & More each card's ability, item and moves, read alike.
 */
function sameShown(tab: DetailsTab, a: readonly DetailsCard[], b: readonly DetailsCard[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((c, k) => {
    const d = b[k];
    if (tab === 'stats') {
      const x = [...(c.stats ?? []), ...(c.sp ?? [])];
      const y = [...(d.stats ?? []), ...(d.sp ?? [])];
      return x.length === y.length && x.filter((v, i) => v !== y[i]).length <= 1;
    }
    const x = [c.ability ?? '', c.item ?? '', ...(c.moves ?? [])];
    const y = [d.ability ?? '', d.item ?? '', ...(d.moves ?? [])];
    return x.length === y.length && x.every((v, i) => alike(v, y[i]) >= 0.8);
  });
}

/**
 * The same team as one read before: the same name, and the same six (gender marks and type symbols, which read the
 * same on both tabs; a nickname in another alphabet reads differently from one tab to the other). One card whose
 * marks read differently (a symbol misread) is still the same team; two aren't. A tab read again shows what it did:
 * a team changed and kept its name (another version of it, the same six) isn't the one read before, so one version's
 * moves aren't kept with another's Stat Points (5 Dec).
 */
export function sameTeam(t: Pick<GameTeam, 'name' | 'print' | 'moves' | 'stats'>, tab: DetailsTab, name: string, print: readonly number[], cards: readonly DetailsCard[]): boolean {
  if (!sameName(t, name, print)) return false;
  const was = t[tab];
  if (was && !sameShown(tab, was, cards)) return false;
  const other = t.moves ?? t.stats;
  if (!other) return true;
  return other.length === cards.length && cards.filter((c, k) => cardKey(c) !== cardKey(other[k])).length <= 1;
}

/**
 * A team with a tab read (again): the same team's other tab kept, if it's the same team, and its name as first read
 * (the same pixels can read a letter differently).
 */
export function withReading(prev: GameTeam | null, tab: DetailsTab, name: string, print: number[], cards: DetailsCard[], at: number): GameTeam {
  const keep = prev && sameTeam(prev, tab, name, print, cards) ? prev : null;
  const next: GameTeam = {
    name: keep?.name || name, print: keep?.print.length ? keep.print : print, moves: keep?.moves, stats: keep?.stats, at, sets: [],
  };
  next[tab] = cards;
  next.sets = setsFromDetails(getGen(0), next.moves, next.stats);
  return next;
}

/** Teams read off the screen from now on (the capture panel starts this, as it does battles from team preview). */
export function startGameTeams(): () => void {
  return onReadings((items, at) => {
    for (const r of items) {
      if (r.kind !== 'details') continue;
      latest = withReading(latest, r.tab, r.team, r.teamPrint, r.cards, at);
      testLog('game-team', {tab: r.tab, team: r.team, species: latest.sets.map(g => g.set.species), unsure: latest.sets.map(g => g.unsure)});
      notify();
    }
  });
}

/** The read team as a paste (the Teams page's text). */
export const pasteOf = (gt: GameTeam) => exportTeam(gt.sets.map(g => g.set));

/** Both tabs read, and nothing unsure: it can be saved without checking. */
export const complete = (gt: GameTeam) => !!gt.moves && !!gt.stats && gt.sets.length === 6 && gt.sets.every(g => !g.unsure.length);

/**
 * Whether this reading's been saved (and that team's still there). Only that: every reading is offered, a saved team
 * of its name or the same sets or not (a team read again, its tabs flipped through, is offered again).
 */
export const wasSaved = (gt: GameTeam, last: GameTeamSaved | null, teams: readonly SavedTeam[]) =>
  !!last && last.reading === gt && teams.some(t => t.id === last.id);

/** A reading saved, as the team `id` (the Teams page saves one it opened to check). */
export function noteSaved(gt: GameTeam, id: string) {
  saved = {reading: gt, id, at: Date.now()};
  testLog('game-team', {saved: id});
  notify();
}

function lastFormat(): string | undefined {
  try {
    return localStorage.getItem(LAST_FORMAT) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Saves it as a new team, by the name the game shows (a saved team of that name is left as it is). */
export function saveGameTeam(gt: GameTeam): string {
  const paste = pasteOf(gt);
  const id = useStore.getState().saveTeam({name: gt.name.trim() || 'Team from the game', formatId: lastFormat(), paste, sets: parseTeam(paste)});
  noteSaved(gt, id);
  return id;
}

/** Opens it on the Teams page, as a new team, to check before saving. */
export function reviewGameTeam(gt: GameTeam) {
  draft = gt;
  notify();
  useStore.getState().setView({page: 'teams'});
}

export function clearGameDraft() {
  if (!draft) return;
  draft = null;
  notify();
}
