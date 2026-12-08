#!/usr/bin/env node
// Published Champions teams, the ones people copy (a Replica code makes the copy exact, stat points and all):
// - VGCPastes' sheet: each team's pokepast.es paste (full sets, stat points included), its event and placing if any;
// - Limitless' online tournaments: every player's team list (items, abilities, moves, natures; no stat points);
// - YouTube channels' team videos (CHANNELS): the pastes their descriptions link (many players try a video's team).
// Fetched into .cache/teams, only what's new since the last run (a paste once, a tournament until it has ended), and
// slowly enough for each site's limits: it can run in the background while the app is in use. Then put together as
// .cache/teams/table-Doubles.json, by six, for the app's server to answer from (src/data/published.ts; vite.config.ts's
// publishedTeams runs this in the background as it starts, and every few hours while it runs).
//
//   node scripts/build-teams.mjs              fetch what's new, then the table
//   node scripts/build-teams.mjs --offline    the table from what's fetched already
import fs from 'node:fs';
import path from 'node:path';
import {getGen, species, toID} from '../src/data/dex.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
export const CACHE = path.join(ROOT, '.cache', 'teams');
export const TABLE = path.join(CACHE, 'table-Doubles.json');
/** VGCPastes' "Champions M-D" tab, as CSV. */
const SHEET = 'https://docs.google.com/spreadsheets/d/1axlwmzPA49rYkqXh7zHvAtSP-TKbM0ijGYBPRflLSWw/export?format=csv&gid=1931060032';
const LIMITLESS = 'https://play.limitlesstcg.com/api';
/** Regulation M-D from 2 Dec 2026: tournaments before it were played under another. */
export const SINCE = Date.UTC(2026, 11, 2);
/** Limitless allows 50 requests in 5 minutes; pokepast.es states no limit (one a second). */
const LIMITLESS_GAP = 6500;
const PASTE_GAP = 1000;
/** A tournament whose placings never all fill in (dropped, cancelled) is fetched no more this long after it began. */
const SETTLED = 3 * 86_400_000;
const DAY = 86_400_000;
const HEADERS = {'user-agent': 'battle-analyzer-teams/1.0', accept: 'application/json'};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const readJSON = (f, d) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return d;
  }
};
const writeJSON = (f, v) => {
  fs.mkdirSync(path.dirname(f), {recursive: true});
  fs.writeFileSync(f, JSON.stringify(v));
};

/** RFC 4180 CSV: a quoted field may hold commas, doubled quotes and line breaks. */
export function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') field += text[i++];
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  if (field || row.length) rows.push([...row, field]);
  return rows;
}

export const pasteIds = text => [...new Set([...text.matchAll(/pokepast\.es\/([0-9a-f]{8,})/gi)].map(m => m[1].toLowerCase()))];

let lastLimitless = 0;
async function limitless(route, tries = 3) {
  const wait = lastLimitless + LIMITLESS_GAP - Date.now();
  if (wait > 0) await sleep(wait);
  lastLimitless = Date.now();
  const res = await fetch(`${LIMITLESS}${route}`, {headers: HEADERS});
  if (res.status === 429 && tries > 1) {
    await sleep(1000 * Number(res.headers.get('retry-after') || 60));
    return limitless(route, tries - 1);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function fetchSheet() {
  const res = await fetch(SHEET, {headers: {'user-agent': HEADERS['user-agent']}});
  if (!res.ok) throw new Error(`sheet: HTTP ${res.status}`);
  const text = await res.text();
  if (!text.includes('pokepast')) throw new Error('sheet: no pastes in it (not the CSV?)');
  fs.mkdirSync(CACHE, {recursive: true});
  fs.writeFileSync(path.join(CACHE, 'vgcpastes-md.csv'), text);
  return text;
}

/**
 * YouTube channels whose team videos link the team's pokepaste (most with its Replica ID too): many players try a team
 * in the days after its video. Their RSS feeds give each one's latest 15 videos, descriptions and all, with no key.
 */
export const CHANNELS = {
  CybertronVGC: 'UCYoTO-akZCsiusTe4rBxfhA',
  TheBattleRoom: 'UCRd5mFx4kteag8-IzfpwRUg',
  'Len VGC': 'UC_YTEr41V71cVXZMf5M-ZIA',
  'Justin Tang': 'UCQqHBauxvVkczfz2lNA7K2A',
  SaroxGames: 'UCnSB9z87rNoinFt7_We4TYQ',
};

const ENTITIES = {amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', '#39': "'"};
/** A channel's RSS feed: each video's id, when it went up, its title and the pastes its description links. */
export function parseFeed(xml) {
  return xml.split('<entry>').slice(1).map(entry => {
    const tag = name => {
      const from = entry.indexOf(`<${name}>`);
      const to = entry.indexOf(`</${name}>`, from);
      return from < 0 || to < 0 ? '' : entry.slice(from + name.length + 2, to).replace(/&(amp|quot|apos|lt|gt|#39);/g, (_, e) => ENTITIES[e]);
    };
    return {id: tag('yt:videoId'), at: Date.parse(tag('published')), title: tag('title'), pastes: pasteIds(tag('media:description'))};
  }).filter(v => v.id && Number.isFinite(v.at));
}

/** A video of this regulation's: from its start, and not named for another (a look back at the last one's teams). */
const ofRegulation = v => v.at >= SINCE && !OTHER.test(v.title);

/** The channels' videos, kept as they come (a feed has only the latest 15): the pastes of this regulation's. */
async function fetchVideos() {
  const file = path.join(CACHE, 'youtube.json');
  const videos = readJSON(file, {});
  let failed = 0;
  let added = 0;
  for (const [channel, id] of Object.entries(CHANNELS)) {
    try {
      const res = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${id}`, {headers: {'user-agent': HEADERS['user-agent']}});
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      for (const v of parseFeed(await res.text())) {
        if (!videos[v.id]) added++;
        videos[v.id] = {channel, at: v.at, title: v.title, pastes: v.pastes};
      }
    } catch (e) {
      failed++;
      console.warn(`YouTube ${channel}: ${e.message}`);
    }
  }
  writeJSON(file, videos);
  if (failed === Object.keys(CHANNELS).length) throw new Error('no channel answered');
  const ids = [...new Set(Object.values(videos).filter(ofRegulation).flatMap(v => v.pastes))];
  return {channels: Object.keys(CHANNELS).length - failed, added, pastes: ids.length, ids};
}

async function fetchPastes(ids) {
  let got = 0;
  let failed = 0;
  for (const id of ids) {
    const f = path.join(CACHE, 'pastes', `${id}.json`);
    if (fs.existsSync(f)) continue;
    await sleep(PASTE_GAP);
    try {
      const res = await fetch(`https://pokepast.es/${id}/json`, {headers: HEADERS});
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      writeJSON(f, await res.json());
      got++;
    } catch (e) {
      failed++;
      console.warn(`paste ${id}: ${e.message}`);
    }
  }
  return {pastes: ids.length, got, failed};
}

async function fetchTournaments() {
  const listFile = path.join(CACHE, 'limitless', 'tournaments.json');
  const known = new Map(readJSON(listFile, []).map(t => [t.id, t]));
  // Newest first: page on until a page reaches back past the regulation's start.
  for (let page = 1; page <= 10; page++) {
    const list = await limitless(`/tournaments?game=VGC&limit=100&page=${page}`);
    for (const t of list) if (Date.parse(t.date) >= SINCE) known.set(t.id, {...known.get(t.id), ...t});
    if (list.length < 100 || list.some(t => Date.parse(t.date) < SINCE)) break;
  }
  writeJSON(listFile, [...known.values()]);
  let got = 0;
  let failed = 0;
  let players = 0;
  for (const t of [...known.values()].sort((a, b) => Date.parse(a.date) - Date.parse(b.date))) {
    const f = path.join(CACHE, 'limitless', `${t.id}.json`);
    const had = readJSON(f, null);
    // (Another regulation's or kind's, by its name, isn't wanted: see OTHER.)
    if (had?.ended || Date.parse(t.date) > Date.now() || OTHER.test(t.name ?? '')) continue;
    try {
      const standings = await limitless(`/tournaments/${t.id}/standings`);
      const ended = (standings.length > 0 && standings.every(p => p.placing != null)) || Date.now() - Date.parse(t.date) > SETTLED;
      writeJSON(f, {id: t.id, fetched: Date.now(), ended, standings});
      got++;
      players += standings.length;
      if (got % 10 === 0) console.log(`  Limitless: ${got} tournaments so far`);
    } catch (e) {
      failed++;
      console.warn(`tournament ${t.id}: ${e.message}`);
    }
  }
  return {tournaments: known.size, got, failed, players};
}

// --- the table ------------------------------------------------------------------------------------------------------

const STATS = {hp: 0, atk: 1, def: 2, spa: 3, spd: 4, spe: 5};

/** "2 HP / 32 Atk / 32 Spe" as hp..spe. */
function statLine(text) {
  const out = [0, 0, 0, 0, 0, 0];
  for (const part of text.split('/')) {
    const m = /^\s*(\d+)\s+([a-z]+)/i.exec(part);
    const k = m && STATS[m[2].toLowerCase()];
    if (k !== undefined && k !== null) out[k] = Number(m[1]);
  }
  return out;
}

/** Stat points as Champions has them (0–32 each, 66 in all): a paste with EVs in the old units has none for us. */
const statPoints = sp => !!sp && sp.every(v => v >= 0 && v <= 32) && sp.reduce((a, b) => a + b, 0) <= 66 && sp.some(v => v > 0);

/** A paste's sets (Showdown's export format, as pokepast.es serves it): its "EVs:" are stat points in Champions. */
export function parsePaste(text) {
  const sets = [];
  let cur = null;
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('===')) {
      cur = null;
      continue;
    }
    if (!cur) {
      // "Nickname (Species) (M) @ Item"
      let head = line;
      let item;
      const at = head.lastIndexOf(' @ ');
      if (at >= 0) {
        item = head.slice(at + 3).trim() || undefined;
        head = head.slice(0, at).trim();
      }
      head = head.replace(/\s\((M|F)\)$/, '');
      const paren = /^(.*)\s\(([^()]+)\)$/.exec(head);
      cur = {species: (paren ? paren[2] : head).trim(), item, moves: []};
      sets.push(cur);
    } else if (/^[-~]\s/.test(line)) {
      if (cur.moves.length < 4) cur.moves.push(line.slice(2).trim());
    } else if (/^Ability:/i.test(line)) {
      cur.ability = line.slice(line.indexOf(':') + 1).trim();
    } else if (/^(EVs|SPs|Stat Points):/i.test(line)) {
      cur.sp = statLine(line.slice(line.indexOf(':') + 1));
    } else if (/^\w+ Nature$/i.test(line)) {
      cur.nature = line.split(/\s+/)[0];
    }
  }
  return sets.map(s => (statPoints(s.sp) ? s : {...s, sp: undefined}));
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** "6 Dec 2026" (VGCPastes' Date Shared), that day's start (UTC). */
const dayOf = text => {
  const m = /^(\d{1,2}) ([a-z]{3})[a-z]* (\d{4})$/i.exec(text.trim());
  return m ? Date.UTC(Number(m[3]), MONTHS.indexOf(m[2].toLowerCase()), Number(m[1])) : NaN;
};
/**
 * A tournament of another regulation or another kind of battle, by its name: Limitless has no M-D format yet, and many
 * M-D tournaments say M-C there ("Reg M-B #5", "Reg MC #2", "VGC UU" are out; "REG M-D" is in).
 */
export const OTHER = /\bM-[A-CE-Z]\b|\breg(?:ulation)?\.?\s*M-?[A-CE-Z]\b|\b(?:singles|bss|1v1|3v3|uu|nu|little cup|monotype)\b/i;

/**
 * What's fetched, as published teams (src/data/published.ts's PublishedTeam) by six (looseKey), the same ones counted once.
 * `fetched`: when both sites last answered in full (the server fetches again a while after; a run that failed keeps the
 * time before it, so it's tried again soon).
 */
export function buildTable(gen = getGen(0), fetched = readJSON(TABLE, {}).fetched ?? 0) {
  const loose = sets => sets.map(s => {
    const sp = species(gen, s.species);
    return toID(sp?.baseSpecies || sp?.name || s.species);
  }).sort().join('-');
  const bySix = new Map();
  let pastes = 0;
  let lists = 0;
  const add = team => {
    if (team.sets.length !== 6) return;
    const sets = [...team.sets].sort((a, b) => a.species.localeCompare(b.species));
    const key = loose(sets);
    const same = `${team.source}|${JSON.stringify(sets)}`;
    let six = bySix.get(key);
    if (!six) bySix.set(key, (six = new Map()));
    const had = six.get(same);
    if (!had) {
      six.set(same, {...team, sets, n: 1});
      return;
    }
    had.n++;
    had.at = Math.min(had.at, team.at);
    had.channel ??= team.channel;
    if (team.placing && (!had.placing || team.placing < had.placing)) Object.assign(had, {placing: team.placing, players: team.players, event: team.event});
  };

  // Pastes, each once: VGCPastes' (public by the end of the day it was shared) and the videos' (from when it went up).
  const byPaste = new Map();
  const note = (id, info) => {
    const had = byPaste.get(id);
    if (!had) {
      byPaste.set(id, info);
      return;
    }
    had.at = Math.min(had.at, info.at);
    had.channel ??= info.channel;
    if (info.placing && (!had.placing || info.placing < had.placing)) Object.assign(had, {placing: info.placing, event: info.event});
    had.event ??= info.event;
  };
  const csv = path.join(CACHE, 'vgcpastes-md.csv');
  if (fs.existsSync(csv)) {
    const rows = parseCSV(fs.readFileSync(csv, 'utf8'));
    const head = rows.findIndex(r => r.includes('Pokepaste') && r.includes('Date Shared'));
    const col = name => (head >= 0 ? rows[head].findIndex(c => c.trim() === name) : -1);
    const [cPaste, cDate, cEvent, cRank] = ['Pokepaste', 'Date Shared', 'Tournament / Event', 'Rank'].map(col);
    for (const r of head >= 0 ? rows.slice(head + 1) : []) {
      const id = pasteIds(r[cPaste] ?? '')[0];
      const day = dayOf(r[cDate] ?? '');
      if (!id || !Number.isFinite(day)) continue;
      const event = (r[cEvent] ?? '').trim();
      const placing = parseInt((r[cRank] ?? '').replace(/\D+/g, ' ').trim(), 10);
      note(id, {at: day + DAY - 1, ...(event && event !== '-' ? {event} : {}), ...(placing > 0 ? {placing} : {})});
    }
  }
  for (const v of Object.values(readJSON(path.join(CACHE, 'youtube.json'), {}))) {
    if (ofRegulation(v)) for (const id of v.pastes) note(id, {at: v.at, channel: v.channel});
  }
  for (const [id, info] of byPaste) {
    const paste = readJSON(path.join(CACHE, 'pastes', `${id}.json`), null);
    if (!paste?.paste) continue;
    pastes++;
    add({source: 'paste', ...info, sets: parsePaste(paste.paste)});
  }

  const listed = readJSON(path.join(CACHE, 'limitless', 'tournaments.json'), []);
  for (const t of listed) {
    if (Date.parse(t.date) < SINCE || OTHER.test(t.name ?? '')) continue;
    const got = readJSON(path.join(CACHE, 'limitless', `${t.id}.json`), null);
    for (const p of got?.standings ?? []) {
      if (!Array.isArray(p.decklist) || p.decklist.length !== 6) continue;
      lists++;
      add({
        source: 'list', at: Date.parse(t.date), event: t.name, players: t.players, ...(p.placing ? {placing: p.placing} : {}),
        sets: p.decklist.map(m => ({
          species: species(gen, m.id ?? m.name)?.name ?? m.name,
          ...(m.item ? {item: m.item} : {}), ...(m.ability ? {ability: m.ability} : {}), ...(m.nature ? {nature: m.nature} : {}),
          moves: (m.attacks ?? []).filter(Boolean),
        })),
      });
    }
  }

  const teams = Object.fromEntries([...bySix].map(([k, six]) => [k, [...six.values()].sort((a, b) => b.n - a.n || b.at - a.at)]));
  const table = {
    built: Date.now(), fetched, since: SINCE,
    counts: {pastes, lists, teams: Object.values(teams).reduce((s, xs) => s + xs.length, 0), sixes: bySix.size},
    teams,
  };
  // Whole or not at all: the server may be reading it.
  fs.mkdirSync(CACHE, {recursive: true});
  fs.writeFileSync(`${TABLE}.tmp`, JSON.stringify(table));
  fs.renameSync(`${TABLE}.tmp`, TABLE);
  return table;
}

/** Held while fetching (the app's servers may each start a run): its process id. One whose process is gone is taken over. */
const LOCK = path.join(CACHE, 'refresh.lock');
function lock() {
  fs.mkdirSync(CACHE, {recursive: true});
  for (let tries = 0; tries < 2; tries++) {
    try {
      fs.writeFileSync(LOCK, String(process.pid), {flag: 'wx'});
      return true;
    } catch {
      const pid = Number(readJSON(LOCK, 0));
      let alive = false;
      try {
        alive = pid > 0 && process.kill(pid, 0);
      } catch {
        alive = false;
      }
      if (alive) return false;
      fs.rmSync(LOCK, {force: true});
    }
  }
  return false;
}

if (import.meta.filename === path.resolve(process.argv[1] ?? '')) {
  const t0 = Date.now();
  let fetched;
  if (!process.argv.includes('--offline')) {
    if (!lock()) {
      console.log('another run is fetching: left to it');
      process.exit(0);
    }
    try {
      const say = (what, r) => console.log(`${what}: ${r.status === 'fulfilled' ? JSON.stringify(r.value) : `failed (${r.reason?.message ?? r.reason})`}`);
      // The pastes' side (VGCPastes' sheet and the videos, then the pastes they link) and Limitless at once, each at its
      // own pace.
      const pasteSide = (async () => {
        const [sheet, videos] = await Promise.allSettled([fetchSheet(), fetchVideos()]);
        say('VGCPastes', sheet.status === 'fulfilled' ? {status: 'fulfilled', value: 'sheet'} : sheet);
        say('YouTube', videos.status === 'fulfilled' ? {status: 'fulfilled', value: {...videos.value, ids: undefined}} : videos);
        const ids = [...new Set([...(sheet.status === 'fulfilled' ? pasteIds(sheet.value) : []), ...(videos.status === 'fulfilled' ? videos.value.ids : [])])];
        const got = await fetchPastes(ids);
        if (sheet.status === 'rejected' || videos.status === 'rejected') throw new Error(`not all answered (${JSON.stringify(got)})`);
        return got;
      })();
      const [pastes, tours] = await Promise.allSettled([pasteSide, fetchTournaments()]);
      say('pokepast.es', pastes);
      say('Limitless', tours);
      if (pastes.status === 'fulfilled' && tours.status === 'fulfilled') fetched = t0;
      else process.exitCode = 1;
    } finally {
      fs.rmSync(LOCK, {force: true});
    }
  }
  const {counts} = buildTable(undefined, fetched);
  console.log(`table: ${counts.teams} teams of ${counts.sixes} sixes (${counts.pastes} pastes, ${counts.lists} team lists) in ${path.relative(ROOT, TABLE)}`);
  console.log(`(${Math.round((Date.now() - t0) / 1000)} s)`);
}
