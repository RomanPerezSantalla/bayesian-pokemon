import type {PublishedSet, PublishedTeam} from '../src/data/published';

/** Where what's fetched is kept, and the table the app's server answers from. */
export const CACHE: string;
export const TABLE: string;
/** Regulation M-D's start (ms): earlier tournaments are left out. */
export const SINCE: number;
/** A tournament of another regulation or kind of battle, by its name. */
export const OTHER: RegExp;

/** YouTube channels (name: channel id) whose team videos link the team's paste. */
export const CHANNELS: Record<string, string>;

export function parseCSV(text: string): string[][];
export function parseFeed(xml: string): {id: string; at: number; title: string; pastes: string[]}[];
export function pasteIds(text: string): string[];
export function parsePaste(text: string): PublishedSet[];
export function buildTable(gen?: unknown, fetched?: number): {
  built: number;
  fetched: number;
  since: number;
  counts: {pastes: number; lists: number; teams: number; sixes: number};
  teams: Record<string, PublishedTeam[]>;
};
