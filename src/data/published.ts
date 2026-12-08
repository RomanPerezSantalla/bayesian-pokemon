/**
 * Teams people have published: VGCPastes' pastes, YouTube team videos' pastes and Limitless tournaments' team lists, as this app's server keeps them
 * (scripts/build-teams.mjs, refreshed in the background while it runs: vite.config.ts's publishedTeams). A battle asks
 * for its six's at team preview. A Replica code copies a team's sets exactly, stat points and all, so a six published
 * before is likely played with its sets: posterior.ts counts them as likely (PUBLISHED_SETS), never as known.
 */
import {species, toID, type Gen} from './dex';
import type {FormatData} from './format';

export interface PublishedSet {
  species: string;
  item?: string;
  /** The one it enters battle with (a Mega's before it evolves). */
  ability?: string;
  nature?: string;
  /** Stat points, hp..spe, where a paste gives them. */
  sp?: number[];
  moves: string[];
}

export interface PublishedTeam {
  /**
   * 'paste': a paste (VGCPastes', or a team video's: stat points, mostly a Replica code); 'list': tournament team lists
   * (no stat points).
   */
  source: 'paste' | 'list';
  /** When it was public by: the end of the day VGCPastes shared it, its video's upload, its tournament's start (ms). */
  at: number;
  /** The YouTube channel whose video gave its paste. */
  channel?: string;
  /** How many published exactly this (the same sets): tournament players, or pastes. */
  n: number;
  /** The best placing among them, its tournament and how many played. */
  placing?: number;
  players?: number;
  event?: string;
  sets: PublishedSet[];
}

/** Published teams of a six (`six`: its names, sorted, joined by '|'), as a battle counts them. */
export interface Published {
  six: string;
  teams: PublishedTeam[];
}
export const NO_PUBLISHED: Published = {six: '', teams: []};

/**
 * A six's key for the server: its species with formes as their base species, sorted (Charizard-Mega-Y and Charizard
 * alike, Lycanroc-Dusk as Lycanroc). Loose on purpose: the app keeps those of exactly its six (publishedFor).
 */
export function looseKey(gen: Gen, names: readonly string[]): string {
  return names.map(n => {
    const sp = species(gen, n);
    return toID(sp?.baseSpecies || sp?.name || n);
  }).sort().join('-');
}

const previews = new WeakMap<FormatData, Map<string, string>>();
/** The name a forme goes by at team preview, as the format lists them (Charizard-Mega-Y: Charizard), else its own. */
export function previewOf(fmt: FormatData, name: string): string {
  let map = previews.get(fmt);
  if (!map) {
    map = new Map();
    for (const [p, formes] of Object.entries(fmt.preview)) for (const f of formes) if (!map.has(toID(f))) map.set(toID(f), p);
    for (const p of Object.keys(fmt.preview)) map.set(toID(p), p);
    previews.set(fmt, map);
  }
  return map.get(toID(name)) ?? name;
}

/** The published teams of exactly this six (in any order), public before `before`, the newest first. */
export function publishedFor(fmt: FormatData, six: readonly string[], teams: readonly PublishedTeam[], before = Infinity): PublishedTeam[] {
  if (six.length !== 6 || six.some(x => !x)) return [];
  const want = [...six].sort().join('|');
  return teams
    .filter(t => t.at < before && t.sets.length === 6 && t.sets.map(s => previewOf(fmt, s.species)).sort().join('|') === want)
    .sort((a, b) => b.at - a.at);
}

const base = import.meta.env?.BASE_URL ?? '/';
const CACHE = 'published-teams';

/**
 * The published teams of a six, from this app's server (its newest), else the last answer kept (offline), else none
 * (a host without them).
 */
export async function loadPublished(gen: Gen, six: readonly string[]): Promise<PublishedTeam[]> {
  const url = `${base}teams/Doubles.json?six=${encodeURIComponent(looseKey(gen, six))}`;
  try {
    const res = await fetch(url, {cache: 'no-store'});
    if (!res.ok) throw new Error(`published teams: HTTP ${res.status}`);
    if (!/json/i.test(res.headers.get('content-type') ?? '')) throw new Error('published teams: not JSON');
    const body = (await res.json()) as {teams?: PublishedTeam[]};
    const teams = Array.isArray(body.teams) ? body.teams : [];
    try {
      if (typeof caches !== 'undefined') {
        await (await caches.open(CACHE)).put(url, new Response(JSON.stringify({teams}), {headers: {'Content-Type': 'application/json'}}));
      }
    } catch {
      // Storage full or blocked: asked again next time.
    }
    return teams;
  } catch {
    try {
      const hit = typeof caches !== 'undefined' ? await (await caches.open(CACHE)).match(url) : undefined;
      if (hit) return ((await hit.json()) as {teams?: PublishedTeam[]}).teams ?? [];
    } catch {
      // Nothing kept.
    }
    return [];
  }
}
