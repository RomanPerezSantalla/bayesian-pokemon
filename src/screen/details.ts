/**
 * A team's details as the game shows them while one is chosen ("View details"): its six Pokémon on two tabs, "Moves &
 * More" (name, gender mark, type symbols, ability, held item, moves) and "Stats" (each stat with its Stat Points, and
 * arrows by the two the nature raises and lowers). The screen is found by its tab pill's lime half (which says the tab
 * too), the six cards measured from there: the places below are from screenshots of 3 Dec at 1920×1080.
 * Pure functions on RGBA pixels, like preview.ts.
 */
import {cutOut, symbolColour, typeOff, type TypeMark, type TypeName} from './preview';
import type {Pixels, Rect} from './vision';

export type DetailsTab = 'moves' | 'stats';

/** The lit half of the tab pill (Moves & More on the left, Stats on the right). */
export const PILL = {w: 374, h: 48};
/** Where the pill's lit half can be, on the game's picture at 1920×1080. */
const PILL_SEARCH: Rect = {x: 380, y: 90, w: 1160, h: 250};
/** From the lit half's top left to the first card's. */
const TO_CARDS: Record<DetailsTab, {x: number; y: number}> = {moves: {x: -416, y: 74}, stats: {x: -755, y: 74}};
/** The six cards, numbered 1 2 / 3 4 / 5 6 as the game numbers them. */
export const CARD = {w: 743, h: 186, pitchX: 801, pitchY: 217.5};

const box = (x: number, y: number, w: number, h: number): Rect => ({x, y, w, h});
/** A stat's row on the Stats tab (HP, Attack, Defense on the left; Sp. Atk, Sp. Def, Speed on the right): its numbers' top. */
const STAT_ROW = [51, 96, 141];

/** In a card, at 1920×1080 from its top left. */
export const IN_CARD = {
  /** The name (a nickname if it has one), on the strip along the top, before the marks. */
  name: box(76, 2, 232, 42),
  gender: box(314, 8, 30, 30),
  /** A single type takes the left place. */
  types: [box(349, 7, 33, 33), box(391, 7, 33, 33)],
  ability: box(84, 52, 330, 42),
  /** The item's name (its icon is left of it). */
  item: box(84, 98, 330, 42),
  /** Each move's name, right of its type's icon. */
  moves: [8, 55, 98, 144].map(y => box(492, y, 230, 40)),
  /** Each stat's number, Stat Points and label (where the nature's arrow is), in STAT_IDS' order. */
  value: [0, 1, 2, 3, 4, 5].map(i => box(i < 3 ? 214 : 563, STAT_ROW[i % 3], 58, 36)),
  sp: [0, 1, 2, 3, 4, 5].map(i => box(i < 3 ? 312 : 664, STAT_ROW[i % 3], 46, 36)),
  label: [0, 1, 2, 3, 4, 5].map(i => box(i < 3 ? 86 : 436, STAT_ROW[i % 3], i < 3 ? 130 : 132, 36)),
};
/** The team's name, on the bar across the top (the player's is right of it), from the first card's top left. */
export const TEAM_NAME = box(260, -196, 500, 58);

/** A pixel of the lit tab's lime. */
export const isLime = (r: number, g: number, b: number) => g > 190 && r > 150 && r < 235 && b < 110 && g - b > 110;

/** A pixel of a card: its violet, lighter or darker (the strip along its top), lines and all. */
export const isCard = (r: number, g: number, b: number) => b > 150 && b - g > 40 && r > 80 && r < 190 && g > 60 && g < 175;

/** Where the screen is in a frame: which tab, the six cards' box (frame pixels) and the picture's scale (over 1080). */
export interface DetailsFound {
  tab: DetailsTab;
  cards: Rect;
  s: number;
}

/** A box on the game's picture (at 1920×1080), in frame pixels. */
const onPicture = (area: Rect, r: Rect): Rect => {
  const s = area.h / 1080;
  return {x: Math.round(area.x + r.x * s), y: Math.round(area.y + r.y * s), w: Math.round(r.w * s), h: Math.round(r.h * s)};
};

/** The gap between the two columns of cards, at 1920×1080 (a card's own gaps, by its icons, are at most 30). */
const COLUMN_GAP = CARD.pitchX - CARD.w;

/**
 * Where the cards show, measured from where the pill puts them (`rough`, at the scale `s` the frame gives): a scale off
 * by a percent or two moves a box 700 pixels into the grid off its text, so the grid's own violet says where it is and
 * how big. Columns mostly violet: the first run of them is the left column's left edge, the widest gap a column on is
 * the right one's; rows mostly violet across the left column: the first and third runs are the rows' tops. Null if
 * they don't show as they should.
 */
function measureCards(grab: (box: Rect) => Pixels, rough: Rect, s: number): {x: number; y: number; s: number} | null {
  const pad = Math.round(50 * s);
  const r: Rect = {x: rough.x - pad, y: rough.y - pad, w: rough.w + 2 * pad, h: rough.h + 2 * pad};
  const {width: W, height: H, data: d} = grab(r);
  const card = (x: number, y: number) => {
    const i = (y * W + x) * 4;
    return isCard(d[i], d[i + 1], d[i + 2]) ? 1 : 0;
  };
  // A run of at least this many columns or rows starts a card (a lone violet line doesn't).
  const runStart = (on: boolean[], from: number, min: number) => {
    for (let i = from; i + min <= on.length; i++) if (on.slice(i, i + min).every(Boolean)) return i;
    return -1;
  };
  // Columns: of the grid's rows, well inside it, every other one.
  const cols: boolean[] = [];
  for (let x = 0; x < W; x++) {
    let n = 0;
    let m = 0;
    for (let y = 2 * pad; y < H - 2 * pad; y += 2, m++) n += card(x, y);
    cols.push(n >= 0.5 * m);
  }
  const x0 = runStart(cols, 0, Math.round(20 * s));
  if (x0 < 0) return null;
  // The widest gap where the right column should start.
  let gap: [number, number] = [0, 0];
  for (let x = x0 + Math.round(0.8 * CARD.w * s); x < Math.min(W, x0 + Math.round(1.1 * CARD.pitchX * s));) {
    if (cols[x]) {
      x++;
      continue;
    }
    const g0 = x;
    while (x < W && !cols[x]) x++;
    if (x - g0 > gap[1] - gap[0]) gap = [g0, x];
  }
  const x1 = gap[1];
  if (gap[1] - gap[0] < 0.7 * COLUMN_GAP * s || gap[1] - gap[0] > 1.3 * COLUMN_GAP * s) return null;
  const sx = (x1 - x0) / CARD.pitchX;
  // Rows: across the left column, every other pixel.
  const rows: boolean[] = [];
  const left = x0 + Math.round(10 * s);
  const right = x0 + Math.round((CARD.w - 10) * s);
  for (let y = 0; y < H; y++) {
    let n = 0;
    let m = 0;
    for (let x = left; x < right; x += 2, m++) n += card(x, y);
    rows.push(n >= 0.5 * m);
  }
  const y0 = runStart(rows, 0, Math.round(20 * s));
  if (y0 < 0) return null;
  // The third row's top: the first run after the gap below the second row (the columns' scale says where).
  const after = y0 + Math.round((CARD.pitchY + CARD.h + (CARD.pitchY - CARD.h) / 2) * sx);
  const y2 = runStart(rows, after, Math.round(20 * s));
  if (y2 < 0) return null;
  const sy = (y2 - y0) / (2 * CARD.pitchY);
  // Both ways the same scale, near the frame's.
  if (Math.abs(sx - sy) > 0.02 * s || Math.abs((sx + sy) / 2 - s) > 0.06 * s) return null;
  return {x: r.x + x0, y: r.y + y0, s: (sx + sy) / 2};
}

/**
 * The team details screen, if it's up: the pill's lit half, as big as it should be, and the six cards where they
 * should be from it (the summary of one Pokémon in battle has a pill like it, narrower, and no cards).
 */
export function findDetails(grab: (box: Rect) => Pixels, area: Rect): DetailsFound | null {
  const s = area.h / 1080;
  const band = onPicture(area, PILL_SEARCH);
  const px = grab(band);
  const {width: W, height: H, data: d} = px;
  // Rows with lime across much of the pill's width (every other pixel looked at).
  const rowLime = new Uint16Array(H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x += 2) {
    const i = (y * W + x) * 4;
    if (isLime(d[i], d[i + 1], d[i + 2])) rowLime[y]++;
  }
  const wide = (PILL.w * s) / 2;
  let best: [number, number] | null = null;
  for (let y = 0; y < H;) {
    if (rowLime[y] < 0.4 * wide) {
      y++;
      continue;
    }
    const y0 = y;
    while (y < H && rowLime[y] >= 0.4 * wide) y++;
    if (!best || y - y0 > best[1] - best[0]) best = [y0, y];
  }
  if (!best) return null;
  const [y0, y1] = best;
  // Its ends are rounded: the rows' middle half says where it runs.
  const mid0 = y0 + ((y1 - y0) >> 2);
  const mid1 = y1 - ((y1 - y0) >> 2);
  let x0 = W;
  let x1 = -1;
  for (let x = 0; x < W; x++) {
    let n = 0;
    for (let y = mid0; y < mid1; y++) {
      const i = (y * W + x) * 4;
      if (isLime(d[i], d[i + 1], d[i + 2])) n++;
    }
    if (n >= 0.5 * (mid1 - mid0)) {
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
    }
  }
  const w = x1 - x0 + 1;
  // The rounded ends' rows are fewer than the middle's: the run is a little short of the pill's height.
  if (w < 0.85 * PILL.w * s || w > 1.15 * PILL.w * s || y1 - y0 < 0.6 * PILL.h * s || y1 - y0 > 1.25 * PILL.h * s) return null;
  // The pill's top: its first rows are rounded off, a few pixels above the run.
  const top = band.y + y0 - Math.round(((PILL.h * s) - (y1 - y0)) / 2);
  const left = band.x + x0;
  const tab: DetailsTab = left + w / 2 < area.x + area.w / 2 ? 'moves' : 'stats';
  const to = TO_CARDS[tab];
  const grid = (x: number, y: number, s: number): Rect => ({
    x: Math.round(x), y: Math.round(y), w: Math.round((CARD.pitchX + CARD.w) * s), h: Math.round((2 * CARD.pitchY + CARD.h) * s),
  });
  const rough = grid(left + to.x * s, top + to.y * s, s);
  // Measured, where the cards show (else as the pill puts them).
  const at = measureCards(grab, rough, s);
  const found: DetailsFound = at ? {tab, cards: grid(at.x, at.y, at.s), s: at.s} : {tab, cards: rough, s};
  // Each card's left margin (clear of its icons on both tabs) is the card's violet.
  for (let k = 0; k < 6; k++) {
    const {data: m} = grab(cardBox(found, k, box(8, 50, 26, 124)));
    let n = 0;
    for (let i = 0; i < m.length; i += 4) if (isCard(m[i], m[i + 1], m[i + 2])) n++;
    if (n < 0.6 * (m.length / 4)) return null;
  }
  return found;
}

/** A box in one of the six cards (the whole card by default), in frame pixels. */
export function cardBox(found: DetailsFound, k: number, r: Rect = box(0, 0, CARD.w, CARD.h)): Rect {
  const {cards, s} = found;
  const x = cards.x + ((k % 2) * CARD.pitchX + r.x) * s;
  const y = cards.y + (Math.floor(k / 2) * CARD.pitchY + r.y) * s;
  return {x: Math.round(x), y: Math.round(y), w: Math.round(r.w * s), h: Math.round(r.h * s)};
}

/** A box measured from the first card's top left (the team's name), in frame pixels. */
export function fromCards(found: DetailsFound, r: Rect): Rect {
  const {cards, s} = found;
  return {x: Math.round(cards.x + r.x * s), y: Math.round(cards.y + r.y * s), w: Math.round(r.w * s), h: Math.round(r.h * s)};
}

/**
 * The gender mark on a card: ♂ on a blue disc, ♀ on a red one, nothing (the strip's violet) if it has no gender. The
 * violet is bluish too: a blue that's hardly red at all is the disc's.
 */
export function cardGender(px: Pixels): 'M' | 'F' | 'N' {
  const d = px.data;
  let blue = 0;
  let red = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 2] > 190 && d[i] < 60 && d[i + 1] < 150) blue++;
    else if (d[i] > 180 && d[i + 1] < 70 && d[i + 2] < 80) red++;
  }
  const n = d.length / 4;
  if (blue > 0.15 * n && blue > 2 * red) return 'M';
  if (red > 0.15 * n && red > 2 * blue) return 'F';
  return 'N';
}

/** A type's place on a card shows just the strip, no symbol (whose glyph is white). */
export const noCardSymbol = (m: TypeMark) => m.white < 0.08;

/** The card's two type places looked at (left, right). */
export const cardSymbols = (left: Pixels, right: Pixels): [TypeMark, TypeMark] => [symbolColour(left), symbolColour(right)];

/**
 * How badly a species' types fit a card's symbols, as typeCost does team preview's: nothing for a colour within 20
 * levels of its type's, a point for 60 off; two for a symbol where it has none or none where it has one. A single
 * type takes the left place.
 */
export function cardTypeCost(marks: readonly TypeMark[], types: readonly TypeName[]): number {
  const off = (m: TypeMark, t: TypeName) => Math.max(0, typeOff(m, t) - 20) / 40;
  const [left, right] = marks;
  const first = noCardSymbol(left) ? 2 : off(left, types[0]);
  if (types.length === 1) return first + (noCardSymbol(right) ? 0 : 2);
  return first + (noCardSymbol(right) ? 2 : off(right, types[1]));
}

/**
 * The nature's arrow by a stat's name, if there's one: pink pointing up (raised), light blue down (lowered). The row's
 * violet is neither: pink is much redder than blue, the light blue greener than red.
 */
export function natureArrow(px: Pixels, s = 1): 'up' | 'down' | null {
  const d = px.data;
  let up = 0;
  let down = 0;
  for (let i = 0; i < d.length; i += 4) {
    const [r, g, b] = [d[i], d[i + 1], d[i + 2]];
    if (r > 190 && r - g > 50 && r - b > 30) up++;
    else if (g - r > 40 && b > 170 && r < 170) down++;
  }
  const enough = 12 * s * s;
  if (up >= enough && up > 2 * down) return 'up';
  if (down >= enough && down > 2 * up) return 'down';
  return null;
}

/** One of the six as read off its card (on either tab: the name, gender mark and type symbols are on both). */
export interface DetailsCard {
  /** The name as read (a nickname in another alphabet reads as nonsense), and how sure the recogniser was of it. */
  name: string;
  nameConf: number;
  gender: 'M' | 'F' | 'N';
  types: [TypeMark, TypeMark];
  /** Moves & More: as read. */
  ability?: string;
  item?: string;
  moves?: string[];
  /** Stats: each stat's number and Stat Points as read (null: not read), in STAT_IDS' order; the arrows' stats. */
  stats?: (number | null)[];
  sp?: (number | null)[];
  up?: number | null;
  down?: number | null;
}

/** A number as read ("195"; "0" read as a letter O): null if it isn't one, or is over `max`. */
export function statNumber(text: string, max = 999): number | null {
  const t = text.replace(/[oO]/g, '0').replace(/[\s.,'’]/g, '');
  if (!/^\d{1,3}$/.test(t)) return null;
  const v = Number(t);
  return v <= max ? v : null;
}

/** A card's picture cut to one of its boxes, from the card grid's picture (`grid`: what fromCards(found, grid box) grabbed). */
export function inGrid(grid: Pixels, found: DetailsFound, k: number, r: Rect): Pixels {
  const c = cardBox(found, k, r);
  const x = Math.max(0, c.x - found.cards.x);
  const y = Math.max(0, c.y - found.cards.y);
  return cutOut(grid, {x, y, w: Math.min(c.w, grid.width - x), h: Math.min(c.h, grid.height - y)});
}
