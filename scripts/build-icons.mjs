#!/usr/bin/env node
// The icon table the screen reader matches their six against at team preview: `npm run data:icons`.
//
// Team preview shows the opponent's six as small 3D renders with their types, and no names. Showdown hosts renders of
// every species, shiny ones too (sprites/home-centered/, sprites/home-centered-shiny/); they're fetched once into
// .cache/icons and .cache/icons-shiny (about 20 KB each; Showdown sends no CORS headers, which is why this runs at build
// time) and boiled down to src/data/icons.gen.json. They're HOME's glossy renders, though, not the game's: its icons
// are paler, outlined, often in another pose (7 Dec: a Regice read as Cryogonal, its render bluer than the game's). So
// the table also has the game's own looks of the species seen in games so far (scripts/icons-game.json).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import calc from '@smogon/calc';
import {getGen} from '../src/data/dex.ts';
import {addColour, BINS, colourHistogram, iconMask, packColours} from '../src/screen/preview.ts';

const {Generations, toID} = calc;
// Pokémon Champions in @smogon/calc, with what its data doesn't have yet (Regulation M-D: src/data/dex.ts).
const gen = getGen(0);
const gen9 = Generations.get(9);

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'src', 'data', 'icons.gen.json');
const VARIANTS = {
  normal: {dir: path.join(ROOT, '.cache', 'icons'), url: 'https://play.pokemonshowdown.com/sprites/home-centered/'},
  shiny: {dir: path.join(ROOT, '.cache', 'icons-shiny'), url: 'https://play.pokemonshowdown.com/sprites/home-centered-shiny/'},
};

/** Formes that only exist in battle, shown at team preview as their regular forme. */
const BATTLE_ONLY = /-(Mega|Gmax|Blade|Both|Hero|Busted|Hangry|Sunny|Rainy|Snowy)(-|$)/;

/**
 * Colours measured in the game itself, as the reader sees them at team preview, for the species Showdown has no
 * render of. Floette-Eternal: AZ's Floette never came to HOME, and Showdown answers home-centered/floette-eternal.png
 * with its grey Poké Ball, which left the dark Eternal Flower to match a shiny Alcremie (Floette-Eternal on 1, 3, 4
 * and 6 Dec). Its icon in a 6 Dec 2026 game (the median of eight frames of the select screen, preview.ts's lookAt);
 * no shiny one seen, so it stands for both. Against the 98 team previews logged by then: the nine slots read as
 * Alcremie read Floette-Eternal (five of them named Floette by the game's text later), and it came within 0.4 of no
 * other slot's best.
 */
const FROM_GAME = {
  'Floette-Eternal': 'GgEABgAFBQ0AGgASBQkADQAHLRUAOAAvBSYAZQBTBRAAIwAdJQEAAQYaADQAHgUZAEMALwUEABsAGwYDAAcdAQABBgwAKwAdBQkAMwAoBgwAEAYDAAglBwAvACMFCAA6AC8GCgAIBgEAASUCACkAIgUCAC8AJwYFAAQ=',
};

/** The game's own looks of a species at team preview, by the table's names: see scripts/icons-game.json. */
const GAME_LOOKS = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'icons-game.json'), 'utf8')).looks;

/** Showdown answers a render it doesn't have with a grey Poké Ball of 1.7 KB (status 200, not 404); its renders are
 *  7 KB and up. */
const isPlaceholder = buf => buf.length < 3000;
const SPRITE_IDS = {'Aegislash-Shield': 'aegislash'};

/** Showdown's sprite name for a species: its regular forme's, then the forme's, as in src/data/dex.ts. */
function spriteIds(name) {
  if (SPRITE_IDS[name]) return [SPRITE_IDS[name]];
  const sp = gen.species.get(toID(name));
  const base = [sp?.baseSpecies, gen9.species.get(toID(name))?.baseSpecies].find(b => b && name.startsWith(`${b}-`));
  if (!base) return [toID(name)];
  return [`${toID(base)}-${toID(name.slice(base.length + 1))}`, toID(base)];
}

export function roster() {
  return [...gen.species].map(s => s.name).filter(n => !BATTLE_ONLY.test(n)).sort();
}

async function fetchIcon(name, variant) {
  const {dir, url} = VARIANTS[variant];
  for (const id of spriteIds(name)) {
    const file = path.join(dir, `${id}.png`);
    if (fs.existsSync(file)) {
      if (isPlaceholder(fs.readFileSync(file))) continue;
      return {name, id, file};
    }
    const res = await fetch(`${url}${id}.png`);
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(`${id}: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (isPlaceholder(buf)) continue;
    fs.writeFileSync(file, buf);
    return {name, id, file, fetched: true};
  }
  return {name, missing: true};
}

async function fetchAll(names, variant) {
  fs.mkdirSync(VARIANTS[variant].dir, {recursive: true});
  const out = [];
  let next = 0;
  const worker = async () => {
    while (next < names.length) {
      const name = names[next++];
      out.push(await fetchIcon(name, variant));
    }
  };
  await Promise.all(Array.from({length: 4}, worker));
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** A PNG (8 bits a channel, not interlaced: Showdown's renders) as RGBA pixels. */
function decodePng(buf) {
  let pos = 8, width = 0, height = 0, ct = 0, palette = null, trns = null;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos), type = buf.toString('latin1', pos + 4, pos + 8), body = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      [width, height, ct] = [body.readUInt32BE(0), body.readUInt32BE(4), body[9]];
      if (body[8] !== 8 || body[12] !== 0) throw new Error(`PNG with ${body[8]} bits or interlaced`);
    } else if (type === 'PLTE') palette = body;
    else if (type === 'tRNS') trns = body;
    else if (type === 'IDAT') idat.push(body);
    pos += 12 + len;
  }
  const ch = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[ct];
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * ch, rows = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? rows[dst + x - ch] : 0, b = y ? rows[dst - stride + x] : 0, c = y && x >= ch ? rows[dst - stride + x - ch] : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f];
      rows[dst + x] = (raw[src + x] + pred) & 255;
    }
  }
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = i * ch, d = i * 4;
    if (ct === 3) {
      const k = rows[s];
      data.set([palette[k * 3], palette[k * 3 + 1], palette[k * 3 + 2], trns && k < trns.length ? trns[k] : 255], d);
    } else if (ct >= 2 && ct !== 4) data.set([rows[s], rows[s + 1], rows[s + 2], ct === 6 ? rows[s + 3] : 255], d);
    else data.set([rows[s], rows[s], rows[s], ct === 4 ? rows[s + 1] : 255], d);
  }
  return {width, height, data};
}

/**
 * A render as team preview shows it: at half size (the game's icons are some 90 pixels high at 1080) on the slots'
 * crimson, so it's cut out by the same rule as the game's.
 */
function asShown(png) {
  const PANEL = [125, 5, 47];
  const W = png.width >> 1, H = png.height >> 1, data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const sum = [0, 0, 0];
    let alpha = 0;
    for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const i = ((2 * y + dy) * png.width + 2 * x + dx) * 4, a = png.data[i + 3] / 255;
      for (let c = 0; c < 3; c++) sum[c] += png.data[i + c] * a;
      alpha += a;
    }
    const o = (y * W + x) * 4;
    for (let c = 0; c < 3; c++) data[o + c] = sum[c] / 4 + PANEL[c] * (1 - alpha / 4);
    data[o + 3] = 255;
  }
  return {width: W, height: H, data};
}

/**
 * How the game's icons differ from Showdown's renders, on the whole: less colourful, a little darker, and outlined (a
 * share of dark grey). Fitted on the 382 slots of 109 team previews (3 Oct to 7 Dec 2026) that the game's text later
 * confirmed, to bring each nearest its own species' render: 0.43 off on average as they are, 0.33 so. Fitted on either
 * half of the games alone it comes out the same; each half read with the other's, 380 of the 382 were right (378
 * before), and neither miss was sure.
 */
const TONE = {colour: 0.75, lightness: -5, outline: 0.08, outlineL: 25};
const tone = (L, a, b) => [Math.min(100, Math.max(0, L + TONE.lightness)), a * TONE.colour, b * TONE.colour];

function colours(file) {
  const px = asShown(decodePng(fs.readFileSync(file)));
  const hist = colourHistogram(px, iconMask(px), tone);
  for (let k = 0; k < hist.length; k++) hist[k] *= 1 - TONE.outline;
  addColour(hist, TONE.outlineL, 0, 0, TONE.outline);
  return packColours(hist.map(Math.sqrt));
}

const found = {};
for (const variant of Object.keys(VARIANTS)) {
  const icons = await fetchAll(roster().filter(name => !FROM_GAME[name]), variant);
  const fetched = icons.filter(i => i.fetched).length;
  const missing = icons.filter(i => i.missing).map(i => i.name);
  console.log(`${variant}: ${icons.length} species, ${fetched} fetched, ${icons.length - fetched - missing.length} cached${missing.length ? `, missing: ${missing.join(', ')}` : ''}`);
  found[variant] = new Map(icons.filter(i => i.file).map(i => [i.name, i.file]));
}

const icons = [];
// A forme with no render of its own, borrowing one already in the table, is that one at team preview: no entry of its
// own (Greninja-Bond is shown as Greninja, src/data/fuse.ts's SHOWN_AS; two entries alike would tie).
const borrowed = [];
const used = new Set();
for (const name of roster()) {
  const game = FROM_GAME[name];
  const normal = found.normal.get(name);
  if (!normal && !game) continue;
  if (normal && used.has(normal)) {
    borrowed.push(name);
    continue;
  }
  if (normal) used.add(normal);
  const sp = gen.species.get(toID(name));
  icons.push({
    name,
    types: sp.types,
    ...(sp.gender ? {gender: sp.gender} : {}),
    normal: game ?? colours(normal),
    shiny: game ?? colours(found.shiny.get(name) ?? normal),
    ...(GAME_LOOKS[name]?.length ? {game: GAME_LOOKS[name]} : {}),
  });
}
const unknown = Object.keys(GAME_LOOKS).filter(name => !icons.some(i => i.name === name));
if (unknown.length) throw new Error(`scripts/icons-game.json: no such entry in the table: ${unknown.join(', ')}`);
const table = {
  source: "Showdown's renders (play.pokemonshowdown.com/sprites/home-centered, home-centered-shiny), and the game's own team preview: for those Showdown has none of, and the looks of species seen in games (scripts/icons-game.json); see scripts/build-icons.mjs",
  bins: [BINS.L, BINS.a, BINS.b],
  icons,
};
fs.writeFileSync(OUT, `${JSON.stringify(table)}
`);
console.log(`${path.relative(ROOT, OUT)}: ${icons.length} species (${icons.filter(i => i.game).length} with game looks), ${(fs.statSync(OUT).size / 1024).toFixed(0)} KB${borrowed.length ? ` (shown as another: ${borrowed.join(', ')})` : ''}`);
