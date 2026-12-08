#!/usr/bin/env node
// Team sheets in Champions VGC, from Showdown's public replays (the ones build-leads.mjs keeps in .cache/replays): the
// natures and moves that go with each item, per Pokémon. The in-game Battle Data gives each of those on its own (its
// items, its natures, its moves) and nothing of how they go together: a Choice Scarf Vanilluxe runs Timid, a Choice
// Specs Gholdengo runs Trick. Counted into public/data/sheets-doubles.json (read by src/engine/prior.ts, which keeps the
// in-game shares as they are and takes only the pairings from here).
//
//   npm run data:sheets              from the replays already cached (it fetches nothing: npm run data:leads does that)
import fs from 'node:fs';
import path from 'node:path';
import {getGen, toID} from '../src/data/dex.ts';
import {CACHE, FORMATS} from './build-leads.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'public', 'data', 'sheets-doubles.json');
/** An item kept for a Pokémon only with at least this many sets (its natures and moves are noise below that). */
const MIN_ITEM_SETS = 3;
/** A move kept for an item when on at least this many of its sets. */
const MIN_MOVE_SETS = 2;

const gen = getGen(0);
const nameOf = (table, id) => table.get(toID(id))?.name;

/** The sets of one team sheet line (|showteam|p1|…): Showdown's packed format, ids for items, abilities and moves. */
export function setsOf(line) {
  const parts = line.split('|');
  const packed = parts.slice(3).join('|');
  const out = [];
  for (const mon of packed.split(']')) {
    const q = mon.split('|');
    if (q.length < 6) continue;
    const species = gen.species.get(toID(q[1] || q[0]))?.name;
    if (!species) continue;
    const item = q[2] ? nameOf(gen.items, q[2]) : '';
    const moves = (q[4] ?? '').split(',').filter(Boolean).map(m => nameOf(gen.moves, m)).filter(Boolean);
    out.push({species, item: item ?? '', ability: nameOf(gen.abilities, q[3] ?? '') ?? '', moves, nature: q[5] || 'Serious'});
  }
  return out;
}

if (import.meta.filename === path.resolve(process.argv[1] ?? '')) {
  const dir = path.join(CACHE, 'logs');
  const files = fs.readdirSync(dir).filter(f => FORMATS.some(x => f.startsWith(`${x}-`)));
  // Each player's set counted once, however many of their games are in (a best-of-three has three).
  const seen = new Set();
  const by = new Map();
  let battles = 0;
  let sheets = 0;
  for (const f of files) {
    const log = fs.readFileSync(path.join(dir, f), 'utf8');
    if (!log.includes('|showteam|')) continue;
    battles++;
    const players = {};
    for (const line of log.split('\n')) {
      const p = line.split('|');
      if (p[1] === 'player' && p[3]) players[p[2]] = toID(p[3]);
      else if (p[1] === 'showteam' && players[p[2]]) {
        sheets++;
        for (const s of setsOf(line)) {
          // A Mega's forme has only its stone: nothing to pair.
          if (gen.items.get(toID(s.item))?.megaStone) continue;
          const key = [players[p[2]], s.species, s.item, s.ability, s.nature, [...s.moves].sort().join(',')].join('|');
          if (seen.has(key)) continue;
          seen.add(key);
          let sp = by.get(s.species);
          if (!sp) by.set(s.species, (sp = {n: 0, natures: new Map(), moves: new Map(), items: new Map()}));
          sp.n++;
          sp.natures.set(s.nature, (sp.natures.get(s.nature) ?? 0) + 1);
          for (const m of s.moves) sp.moves.set(m, (sp.moves.get(m) ?? 0) + 1);
          let it = sp.items.get(s.item);
          if (!it) sp.items.set(s.item, (it = {n: 0, natures: new Map(), moves: new Map()}));
          it.n++;
          it.natures.set(s.nature, (it.natures.get(s.nature) ?? 0) + 1);
          for (const m of s.moves) it.moves.set(m, (it.moves.get(m) ?? 0) + 1);
        }
      }
    }
  }
  const sorted = (m, min = 1) => [...m].filter(([, n]) => n >= min).sort((a, b) => b[1] - a[1]);
  const species = {};
  for (const [name, sp] of [...by].sort((a, b) => b[1].n - a[1].n)) {
    const items = [...sp.items].filter(([item, it]) => item && it.n >= MIN_ITEM_SETS)
      .sort((a, b) => b[1].n - a[1].n)
      .map(([item, it]) => [item, it.n, sorted(it.natures), sorted(it.moves, MIN_MOVE_SETS)]);
    if (!items.length) continue;
    species[name] = {n: sp.n, natures: sorted(sp.natures), moves: sorted(sp.moves, MIN_MOVE_SETS), items};
  }
  const sets = [...by.values()].reduce((t, sp) => t + sp.n, 0);
  const times = files.map(f => Number(f.match(/-(\d+)\.log$/)?.[1] ?? 0));
  const table = {source: {formats: FORMATS, battles, sheets, sets, ids: [Math.min(...times), Math.max(...times)]}, species};
  fs.writeFileSync(OUT, JSON.stringify(table));
  console.log(`${battles} battles with team sheets, ${sheets} sheets: ${sets} different sets of ${by.size} Pokémon (Megas aside), `
    + `${Object.keys(species).length} kept; ${path.relative(ROOT, OUT)} ${(fs.statSync(OUT).size / 1024).toFixed(0)} KB`);
}
