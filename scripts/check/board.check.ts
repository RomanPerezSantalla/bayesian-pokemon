/**
 * How the board did on your saved battles: every hit and every move order logged, against what the board said at the
 * start of that turn (the beliefs from everything logged before it, which is when you chose). It changes nothing; it
 * says where the numbers are off, so the fixes can be made for the whole kind (a species' bulk, a mechanic) rather
 * than game by game.
 *
 *   npm run check:board                     every battle in .cache/phone-battles with the in-game data of its day
 *   BATTLES=<dir> OFFICIAL=<dir> npm run check:board
 *
 * The in-game data each battle is checked with is the newest copy the phone server kept (.cache/official/<season>/
 * <day>/Doubles.json) from its day or before: battles from before the first copy are left out. The report goes to
 * .cache/check/ (board.md, and board.json with every record).
 */
import fs from 'node:fs';
import path from 'node:path';
import {it} from 'vitest';
import {getGen, isDamagingMove, move as dexMove, toID} from '../../src/data/dex';
import type {FormatData, FormatInfo, SheetTable} from '../../src/data/format';
import {fuse, type Structure} from '../../src/data/fuse';
import {tidyOfficial, type OfficialSnapshot} from '../../src/data/official';
import {makePokemon} from '../../src/engine/calc';
import {hitState, mySpec} from '../../src/engine/likelihood';
import {metBefore} from '../../src/engine/battle';
import {looseKey, publishedFor, type PublishedTeam} from '../../src/data/published';
import {computeBeliefs, PUBLISHED_ITEM, PUBLISHED_SETS, type Beliefs} from '../../src/engine/posterior';
import {myMoveInto, oppMoveInto, speedMatchups, speedProfile} from '../../src/engine/predict';
import type {ActionEvent, Battle, MonRef, Snapshot} from '../../src/engine/types';
import {unpackBattle, type PackedBattle} from '../../src/state/pack';

const DIR = process.env.BATTLES ?? '.cache/phone-battles';
const OFFICIAL = process.env.OFFICIAL ?? '.cache/official';
const OUT = process.env.OUT ?? '.cache/check';
/** SHEETS=0: without the team sheets' pairings (public/data/sheets-doubles.json), to see what they change. */
const SHEETS = process.env.SHEETS !== '0' && fs.existsSync('public/data/sheets-doubles.json');
/** PAST=0: without the battles met before (each battle's earlier ones against the same six), to see what they change. */
const PAST = process.env.PAST !== '0';
/**
 * TEAMS=0: without the published teams (scripts/build-teams.mjs's table), to see what they change. Each battle gets those
 * public before it (PublishedTeam's at: a VGCPastes paste from the end of the day it was shared, a video's from its upload).
 */
const TEAMS_TABLE = '.cache/teams/table-Doubles.json';
const TEAMS = process.env.TEAMS !== '0' && fs.existsSync(TEAMS_TABLE);
/** TEAMS_WEIGHTS=0.8,0.5: other weights for pastes and for tournament lists (posterior.ts's PUBLISHED_SETS), to tune them. */
if (process.env.TEAMS_WEIGHTS) [PUBLISHED_SETS.paste, PUBLISHED_SETS.list] = process.env.TEAMS_WEIGHTS.split(',').map(Number);
/** TEAMS_KEPT=0.8: another share for a paste's item among those with its stat points (posterior.ts's PUBLISHED_ITEM), to tune it. */
if (process.env.TEAMS_KEPT) PUBLISHED_ITEM.kept = Number(process.env.TEAMS_KEPT);
/** Only these battles (ids, comma-separated), for a quick look. */
const ONLY = process.env.ONLY?.split(',').filter(Boolean);

interface DamageRecord {
  battle: string;
  turn: number;
  /** 'mine': yours on theirs (their bulk); 'theirs': theirs on yours (their offence). */
  side: 'mine' | 'theirs';
  /** Their Pokémon in it (the target of yours, the user of theirs), and yours. */
  their: string;
  your: string;
  move: string;
  /** The board's range (% of the target's max HP, 95%) and KO chance. */
  lo: number;
  mid: number;
  hi: number;
  ko: number;
  fainted: boolean;
  /** Damage read, % of max HP: none for a KO (only at least its HP), a berry's heal or a Focus Sash. */
  dmg?: number;
  /** The HP reading's own step: 1% for theirs (shown in %), less than that for yours. */
  step: number;
}

interface OrderRecord {
  battle: string;
  turn: number;
  their: string;
  your: string;
  /** The board's chance they move first, and whether they did. */
  p: number;
  first: boolean;
  trickRoom: boolean;
}

interface RevealRecord {
  battle: string;
  turn: number;
  their: string;
  what: 'item' | 'ability' | 'move';
  value: string;
  /** The board's chance of it at the start of the turn it showed. */
  p: number;
}

const json = <T>(f: string): T => JSON.parse(fs.readFileSync(f, 'utf8')) as T;
const isoOf = (d: string) => d.split('_').reverse().join('-');

/** The in-game data copies kept, by day. */
function officialCopies(): {day: string; file: string}[] {
  if (!fs.existsSync(OFFICIAL)) return [];
  const out: {day: string; file: string}[] = [];
  for (const season of fs.readdirSync(OFFICIAL)) {
    const dir = path.join(OFFICIAL, season);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const day of fs.readdirSync(dir)) {
      const file = path.join(dir, day, 'Doubles.json');
      if (/^\d\d_\d\d_\d{4}$/.test(day) && fs.existsSync(file)) out.push({day: isoOf(day), file});
    }
  }
  return out.sort((a, b) => a.day.localeCompare(b.day));
}

const formats = new Map<string, FormatData>();
function formatOn(day: string, copies: {day: string; file: string}[]): FormatData | null {
  const copy = copies.filter(c => c.day <= day).pop();
  if (!copy) return null;
  let fmt = formats.get(copy.file);
  if (!fmt) {
    const info = json<{formats: FormatInfo[]}>('public/data/formats.json').formats.find(f => f.id === 'champions-doubles')!;
    const structure = json<Structure>(`public/data/structure-${info.gameType}.json`);
    const sheets = SHEETS ? json<SheetTable>('public/data/sheets-doubles.json') : null;
    fmt = fuse(info, structure, tidyOfficial(json<OfficialSnapshot>(copy.file)), sheets);
    formats.set(copy.file, fmt);
  }
  return fmt;
}

/** The battle as logged up to (not including) this entry: what a move's power from history sees. */
const upTo = (b: Battle, ev: ActionEvent): Battle => ({...b, events: b.events.slice(0, b.events.indexOf(ev))});

/** These Mega Evolutions done (as likelihood.ts has it for move order). */
function withMegas(snap: Snapshot, megas: MonRef[]): Snapshot {
  const missing = megas.filter(r => snap.mons[`${r.side}${r.slot}`] && !snap.mons[`${r.side}${r.slot}`].mega);
  if (!missing.length) return snap;
  const out = structuredClone(snap);
  for (const r of missing) out.mons[`${r.side}${r.slot}`].mega = true;
  return out;
}

it('board', () => {
  const copies = officialCopies();
  const files = fs.readdirSync(DIR).filter(f => f.endsWith('.json') && (!ONLY || ONLY.includes(f.replace(/\.json$/, ''))));
  const damage: DamageRecord[] = [];
  const order: OrderRecord[] = [];
  const reveals: RevealRecord[] = [];
  const conflicts: {battle: string; note: string}[] = [];
  /** Each battle's day, for the lists (a battle from before a fix shows what was logged then). */
  const days = new Map<string, string>();
  let checked = 0;
  /** Battles with one met before. */
  let rematches = 0;
  /** Battles against a published six. */
  const againstPublished: string[] = [];
  /** Those with a paste among them. */
  const pasted: string[] = [];
  const teamsTable: Record<string, PublishedTeam[]> = TEAMS ? json<{teams: Record<string, PublishedTeam[]>}>(TEAMS_TABLE).teams : {};
  let skipped = 0;
  const t0 = performance.now();

  // Every battle kept (the ones met before needn't be among those checked).
  const all = fs.readdirSync(DIR).filter(f => f.endsWith('.json')).map(f => {
    const packed = json<PackedBattle>(path.join(DIR, f));
    return {f, b: packed.packed ? unpackBattle(packed) : (packed as unknown as Battle)};
  });
  for (const {f, b} of all) {
    if (!files.includes(f)) continue;
    const past = PAST ? metBefore(b, all.map(x => x.b), x => x.oppPreview, x => x.events.length > 0) : [];
    if (past.length) rematches++;
    const day = new Date(b.created).toISOString().slice(0, 10);
    const fmt = b.formatId === 'champions-doubles' && b.oppPreview.length === 6 ? formatOn(day, copies) : null;
    const actions = b.events.filter((e): e is ActionEvent => e.kind === 'action');
    if (!fmt || !actions.length) {
      skipped++;
      continue;
    }
    checked++;
    days.set(b.id, day);
    const gen = getGen(fmt.gen);
    const published = publishedFor(fmt, b.oppPreview, (teamsTable[looseKey(gen, b.oppPreview)] ?? [])
      .filter(t => t.at < b.created));
    if (published.length) againstPublished.push(b.id);
    if (published.some(t => t.source === 'paste')) pasted.push(b.id);
    const turns = [...new Set(actions.map(e => e.turn))].sort((x, y) => x - y);
    const theirName = (slot: number) => b.oppPreview[slot];
    const yourName = (slot: number) => b.myTeam[slot]?.species ?? '?';

    // What became known during a turn (its item, ability, a move), scored against the beliefs at its start.
    const scoreReveals = (turn: number, start: Beliefs, end: Beliefs) => {
      start.mons.forEach((m, j) => {
        const e = end.mons[j];
        if (!m || !e) return;
        const known = (xs: string[]) => new Set(xs.map(toID));
        const was = {item: known(m.facts.items), ability: known(m.facts.abilities), move: known(m.facts.moves)};
        const add = (what: RevealRecord['what'], value: string, p: number) =>
          reveals.push({battle: b.id, turn, their: theirName(j), what, value, p: Math.max(p, 1e-3)});
        for (const item of e.facts.items) {
          if (was.item.has(toID(item))) continue;
          const other = m.items.find(x => x.name === '(other)')?.p ?? 0;
          add('item', item, m.items.find(x => toID(x.name) === toID(item))?.p ?? other * 0.1);
        }
        for (const ability of e.facts.abilities) {
          if (was.ability.has(toID(ability))) continue;
          // A Mega's own ability (Drought, Snow Warning) shows once it evolves: as likely as that Mega.
          const asMega = m.formes.filter(x => toID(m.megaAbilityOf[x.name] ?? '') === toID(ability)).reduce((t, x) => t + x.p, 0);
          add('ability', ability, (m.abilities.find(x => toID(x.name) === toID(ability))?.p ?? 0) + asMega);
        }
        for (const mv of e.facts.moves) {
          if (!was.move.has(toID(mv))) add('move', mv, m.moves.find(x => toID(x.name) === toID(mv))?.p ?? 0);
        }
      });
    };

    let start = computeBeliefs(fmt, {...b, events: b.events.filter(e => e.turn < turns[0])}, past, published);
    for (const [k, turn] of turns.entries()) {
      const inTurn = actions.filter(e => e.turn === turn);
      const megas = b.events.flatMap(e => (e.turn === turn && e.kind === 'reveal' && e.what === 'forme' && !e.negate && /-Mega/.test(e.value) ? [e.mon] : []));

      // Hits.
      for (const ev of inTurn) {
        if (ev.charged || !ev.hits.length || !isDamagingMove(gen, ev.move)) continue;
        const snap = hitState(ev);
        const mine = ev.actor.side === 'me';
        for (const hit of ev.hits) {
          if (hit.unread || hit.beforeUnknown || hit.pierced || hit.noEffect || hit.crit) continue;
          if (mine === (hit.target.side === 'me')) continue;
          const belief = start.mons[mine ? hit.target.slot : ev.actor.slot];
          if (!belief) continue;
          const opts = {helpingHand: ev.helpingHand, hits: ev.hitCount};
          const r = mine
            ? myMoveInto(fmt, gen, upTo(b, ev), belief, ev.actor.slot, ev.move, snap, opts)
            : oppMoveInto(fmt, gen, upTo(b, ev), belief, hit.target.slot, ev.move, snap, opts);
          if (!r) continue;
          let max = 100;
          if (!mine) {
            const cond = snap.mons[`me${hit.target.slot}`];
            max = makePokemon(gen, mySpec(gen, fmt, b.myTeam[hit.target.slot], cond), cond).maxHP();
          }
          const exact = !hit.fainted && !hit.healed && !hit.triggers.includes('sash');
          damage.push({
            battle: b.id, turn, side: mine ? 'mine' : 'theirs', their: theirName(mine ? hit.target.slot : ev.actor.slot),
            your: yourName(mine ? ev.actor.slot : hit.target.slot), move: ev.move, lo: r.lo, mid: r.mid, hi: r.hi, ko: r.ko,
            fainted: hit.fainted, ...(exact ? {dmg: ((hit.hpBefore - hit.hpAfter) / max) * 100} : {}), step: mine ? 1 : 100 / max,
          });
        }
      }

      // Move order, yours against theirs: plain moves of the same bracket, nothing that moves a move up.
      const plain = (ev: ActionEvent) => {
        const mv = dexMove(gen, ev.move);
        if (!mv || !ev.ordered || ev.again || ev.called || ev.quick || (mv.priority ?? 0) !== 0 || !isDamagingMove(gen, ev.move)) return false;
        if (toID(ev.move) === 'grassyglide') return false;
        // Round straight after its partner's Round, whatever its Speed (as turnOrderLikelihoods has it).
        if (toID(ev.move) === 'round' && inTurn.some(o => o !== ev && o.actor.side === ev.actor.side && o.actor.slot !== ev.actor.slot
          && toID(o.move) === 'round' && !o.failed && inTurn.indexOf(o) < inTurn.indexOf(ev))) return false;
        const abilities = ev.actor.side === 'me'
          ? [mySpec(gen, fmt, b.myTeam[ev.actor.slot]).ability ?? '']
          : (start.mons[ev.actor.slot]?.abilities.filter(a => a.p > 0).map(a => a.name) ?? []);
        if (mv.type === 'Flying' && abilities.includes('Gale Wings')) return false;
        if (abilities.includes('Triage') && ((mv as {drain?: unknown}).drain || (mv.flags as Record<string, unknown> | undefined)?.heal)) return false;
        return true;
      };
      for (let i = 0; i < inTurn.length; i++) {
        for (let j = i + 1; j < inTurn.length; j++) {
          const [a, c] = [inTurn[i], inTurn[j]];
          if (a.actor.side === c.actor.side || !plain(a) || !plain(c)) continue;
          const theirs = a.actor.side === 'opp' ? a : c;
          const yours = theirs === a ? c : a;
          const belief = start.mons[theirs.actor.slot];
          if (!belief) continue;
          // Speeds as they were when the first of the two was picked to move (an earlier move this turn may have changed
          // them), with this turn's Mega Evolutions done: they happen before anyone moves, whenever they were logged.
          const snap = withMegas(a.before, megas);
          const battle = upTo(b, a);
          const profile = speedProfile(fmt, gen, battle, belief, snap);
          const mySpeed = speedMatchups(fmt, gen, battle, belief, snap, profile)[yours.actor.slot].mySpeed;
          const tr = snap.field.trickRoom;
          let p = 0;
          for (const [s, w] of profile.dist) p += w * (s === mySpeed ? 0.5 : (tr ? s < mySpeed : s > mySpeed) ? 1 : 0);
          order.push({battle: b.id, turn, their: theirName(theirs.actor.slot), your: yourName(yours.actor.slot), p, first: theirs === a, trickRoom: tr});
        }
      }

      const next = k + 1 < turns.length ? computeBeliefs(fmt, {...b, events: b.events.filter(e => e.turn < turns[k + 1])}, past, published) : computeBeliefs(fmt, b, past, published);
      scoreReveals(turn, start, next);
      start = next;
    }
    for (const n of start.notes) if (n.kind === 'conflict') conflicts.push({battle: b.id, note: `${n.slot >= 0 ? theirName(n.slot) + ': ' : ''}${n.note}`});
  }

  // --- the report -----------------------------------------------------------------------------------------------------
  const pc = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(1)}%` : '-');
  const lines: string[] = [];
  const say = (s = '') => lines.push(s);
  const at = (battle: string) => `${battle} (${days.get(battle)?.slice(5) ?? '?'})`;
  say(`# The board against ${checked} battles (${skipped} left out: no in-game data for their day, or nothing logged)${SHEETS ? '' : ', without the team sheets'}`);
  say(PAST ? `${rematches} of them against a six met before (its sets then counted).` : 'Without the battles met before.');
  say(TEAMS ? `${againstPublished.length} of them against a six published before (its sets counted).` : 'Without the published teams.');
  say();

  // KO calls.
  const kos = damage;
  const brier = kos.reduce((s, d) => s + (d.ko - (d.fainted ? 1 : 0)) ** 2, 0) / (kos.length || 1);
  say(`## KO calls (${kos.length} hits, crits left out): Brier ${brier.toFixed(4)}`);
  say('| the board said | hits | KO\'d |');
  say('|---|---|---|');
  const bins = [[0, 0.02], [0.02, 0.2], [0.2, 0.4], [0.4, 0.6], [0.6, 0.8], [0.8, 0.98], [0.98, 1.01]];
  for (const [lo, hi] of bins) {
    const xs = kos.filter(d => d.ko >= lo && d.ko < hi);
    const mean = xs.reduce((s, d) => s + d.ko, 0) / (xs.length || 1);
    say(`| ${Math.round(lo * 100)}–${Math.min(100, Math.round(hi * 100))}% (mean ${(100 * mean).toFixed(0)}%) | ${xs.length} | ${pc(xs.filter(d => d.fainted).length, xs.length)} |`);
  }
  say();

  // Damage against the range.
  const ranged = damage.filter(d => d.dmg !== undefined);
  const where = (d: DamageRecord) => {
    const tol = d.step;
    if (d.dmg! < d.lo - tol) return 'below';
    if (d.dmg! > d.hi + tol) return 'above';
    return d.dmg! <= d.mid ? 'low' : 'high';
  };
  say(`## Damage read against the board's 95% range (${ranged.length} hits; a reading's own step allowed)`);
  say('| | hits | below | lower half | upper half | above |');
  say('|---|---|---|---|---|---|');
  for (const side of ['mine', 'theirs'] as const) {
    const xs = ranged.filter(d => d.side === side);
    const n = (w: string) => pc(xs.filter(d => where(d) === w).length, xs.length);
    say(`| ${side === 'mine' ? 'yours on theirs' : 'theirs on yours'} | ${xs.length} | ${n('below')} | ${n('low')} | ${n('high')} | ${n('above')} |`);
  }
  say();
  say('### By their Pokémon (at least 4 hits): how often outside the range');
  say('| their Pokémon | as | hits | below | above | median place in the range |');
  say('|---|---|---|---|---|---|');
  const groups = new Map<string, DamageRecord[]>();
  for (const d of ranged) groups.set(`${d.their}|${d.side}`, [...(groups.get(`${d.their}|${d.side}`) ?? []), d]);
  const place = (d: DamageRecord) => (d.hi > d.lo ? (d.dmg! - d.lo) / (d.hi - d.lo) : 0.5);
  const rows = [...groups].filter(([, xs]) => xs.length >= 4).map(([k, xs]) => {
    const out = xs.filter(d => where(d) === 'below' || where(d) === 'above').length / xs.length;
    const places = xs.map(place).sort((x, y) => x - y);
    return {k, xs, out, median: places[Math.floor(places.length / 2)]};
  }).sort((x, y) => y.out - x.out || Math.abs(y.median - 0.5) - Math.abs(x.median - 0.5));
  for (const {k, xs, median} of rows) {
    const [their, side] = k.split('|');
    say(`| ${their} | ${side === 'mine' ? 'target' : 'attacker'} | ${xs.length} | ${xs.filter(d => where(d) === 'below').length} | ${xs.filter(d => where(d) === 'above').length} | ${(100 * median).toFixed(0)}% |`);
  }
  say();
  say('### Outside the range');
  for (const d of ranged.filter(d => where(d) === 'below' || where(d) === 'above').sort((x, y) => x.battle.localeCompare(y.battle) || x.turn - y.turn)) {
    const who = d.side === 'mine' ? `${d.your} ${d.move} → ${d.their}` : `${d.their} ${d.move} → ${d.your}`;
    say(`- ${at(d.battle)} T${d.turn} ${who}: ${d.dmg!.toFixed(1)}% (board ${d.lo.toFixed(1)}–${d.hi.toFixed(1)}%)`);
  }
  say();

  // Move order.
  const logScore = (ps: number[]) => -ps.reduce((s, p) => s + Math.log(Math.max(p, 1e-3)), 0) / (ps.length || 1);
  const obs = order.map(o => (o.first ? o.p : 1 - o.p));
  say(`## Move order, yours against theirs (${order.length} pairs): mean surprise ${logScore(obs).toFixed(3)} nats`);
  say('| the board said they\'d move first | pairs | they did |');
  say('|---|---|---|');
  for (const [lo, hi] of bins) {
    const xs = order.filter(o => o.p >= lo && o.p < hi);
    say(`| ${Math.round(lo * 100)}–${Math.min(100, Math.round(hi * 100))}% | ${xs.length} | ${pc(xs.filter(o => o.first).length, xs.length)} |`);
  }
  say();
  say('### Orders the board gave under 5%');
  for (const o of order.filter((o, i) => obs[i] < 0.05)) {
    say(`- ${at(o.battle)} T${o.turn} ${o.their} ${o.first ? 'before' : 'after'} your ${o.your}${o.trickRoom ? ' (Trick Room)' : ''}: board ${(100 * (o.first ? o.p : 1 - o.p)).toFixed(1)}%`);
  }
  say();

  // What they showed.
  say('## What they showed, against the board\'s chance of it at the start of its turn');
  say('| | shown | mean surprise (nats) | under 5% |');
  say('|---|---|---|---|');
  for (const what of ['item', 'ability', 'move'] as const) {
    const xs = reveals.filter(r => r.what === what);
    say(`| ${what}s | ${xs.length} | ${logScore(xs.map(r => r.p)).toFixed(3)} | ${xs.filter(r => r.p < 0.05).length} |`);
  }
  say();
  say('### Under 5%');
  for (const r of reveals.filter(r => r.p < 0.05)) say(`- ${at(r.battle)} T${r.turn} ${r.their}: ${r.what} ${r.value} (${(100 * r.p).toFixed(1)}%)`);
  say();

  say(`## Set aside as impossible (${conflicts.length})`);
  for (const c of conflicts) say(`- ${at(c.battle)}: ${c.note}`);
  say();
  say(`(${((performance.now() - t0) / 1000).toFixed(0)} s)`);

  fs.mkdirSync(OUT, {recursive: true});
  fs.writeFileSync(path.join(OUT, 'board.md'), lines.join('\n'));
  fs.writeFileSync(path.join(OUT, 'board.json'), JSON.stringify({damage, order, reveals, conflicts, published: againstPublished, pasted}));
  const summary = lines.filter(l => l.startsWith('#') || l.startsWith('|')).slice(0, 40);
  console.log(summary.join('\n'));
  console.log(`\nwritten to ${OUT}/board.md`);
});
