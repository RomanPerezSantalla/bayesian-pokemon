/**
 * The looks species have shown at team preview in games played here, kept in this browser: theirs as each is shown in
 * battle (its type symbols and gender mark fitting it), yours as soon as your names say which is which (both learnt in
 * src/ui/autoBattle.ts). They join the icon table's game looks (preview.ts's withLearnt), so a species the reader took
 * for another the first time it was met is read right from then on. Up to PER_SPECIES a species, the newest kept.
 */
import {colourDistance, SAME_LOOK, unpackColours, type LearntLooks} from './preview';

const KEY = 'bayesian-battle:icon-looks';
/** Looks kept a species: its regular colours and a shiny's, say, and one more. */
export const PER_SPECIES = 3;

let looks: Record<string, string[]> | null = null;
const listeners = new Set<(looks: LearntLooks) => void>();

function load(): Record<string, string[]> {
  if (looks) return looks;
  looks = {};
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? 'null') as {v?: number; looks?: unknown} | null;
    if (raw?.v === 1 && raw.looks && typeof raw.looks === 'object') {
      for (const [name, list] of Object.entries(raw.looks as Record<string, unknown>)) {
        if (Array.isArray(list)) looks[name] = list.filter((p): p is string => typeof p === 'string').slice(-PER_SPECIES);
      }
    }
  } catch {
    // None kept, or no storage: learnt from now on, for this session at least.
  }
  return looks;
}

/** Every look learnt, by species (the icon table's names). */
export const learntLooks = (): LearntLooks => load();

/**
 * Looks learnt: each (packed colours, as packColours packs them) for the species named, unless one near enough is kept
 * for it already. How many were new.
 */
export function learnLooks(items: readonly {name: string; colours: string}[]): number {
  const all = {...load()};
  let added = 0;
  for (const {name, colours} of items) {
    const have = all[name] ?? [];
    const look = unpackColours(colours);
    if (have.some(p => colourDistance(unpackColours(p), look) < SAME_LOOK)) continue;
    all[name] = [...have, colours].slice(-PER_SPECIES);
    added++;
  }
  if (!added) return 0;
  looks = all;
  try {
    localStorage.setItem(KEY, JSON.stringify({v: 1, looks: all}));
  } catch {
    // Storage full or off: kept for this session.
  }
  for (const fn of listeners) fn(all);
  return added;
}

/** Called with every look learnt whenever more are. */
export function onLearnt(fn: (looks: LearntLooks) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Forgets every look learnt (tests). */
export function forgetLooks(): void {
  looks = {};
  try {
    localStorage.removeItem(KEY);
  } catch {
    // No storage.
  }
  for (const fn of listeners) fn(looks);
}
