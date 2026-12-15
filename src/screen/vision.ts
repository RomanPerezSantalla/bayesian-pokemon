/**
 * Reading Pokémon Champions' battle screen in a captured frame: where the game's picture is in the frame, where
 * each thing is on it, its white text found line by line and made ready for the recogniser, and the recogniser's
 * answer decoded. Pure functions on RGBA pixels (ImageData's shape), so they run in a worker and in tests alike.
 */

export interface Pixels {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A place on the game's 16:9 picture, measured on BlueStacks at 1920×1080 and kept as fractions of it. */
const at = (x: number, y: number, w: number, h: number): Rect => ({x: x / 1920, y: y / 1080, w: w / 1920, h: h / 1080});

export const REGIONS = {
  /** The message line ("The opposing Gholdengo used Shadow Ball!"): a message starts at MESSAGE_LEFT. */
  message: at(200, 779, 1520, 80),
  /** Ability and item pop-ups ("Raichu's" over "Electric Surge"), their text: yours from the left, theirs to the right. */
  popup: {me: at(40, 380, 580, 120), opp: at(1300, 380, 478, 120)},
  /**
   * HP boxes as on screen, left then right: the name, and the number (theirs %, yours the HP left of the slash). The
   * right box is 396 px on from the left one. A number ends 6 px before its slash ("4 /202": the slash's start was read
   * as a 7, 47) and 30 px before the next box ("100% 1").
   */
  hpName: {opp: [at(1190, 47, 250, 52), at(1594, 47, 250, 52)], me: [at(150, 927, 250, 50), at(528, 927, 250, 50)]},
  hpValue: {opp: [at(1330, 115, 125, 58), at(1726, 115, 125, 58)], me: [at(200, 993, 135, 56), at(596, 993, 135, 56)]},
  /** "MOVE TIME 40": moves being chosen for the next turn. */
  moveTime: at(1570, 233, 320, 48),
  /**
   * The field's timers ("Electric Terrain 4/5"): the text, always in this place, read whole. Till 15 Dec it was looked for
   * in a region that cut its foot off, 4 px short: of 427 frames of it, 305 were read right and 3 wrong, 368 and none so.
   */
  field: at(326, 79, 504, 30),
  /** Across the lower half of their count: what may be over it (countCovered). */
  fieldCount: at(740, 99, 108, 5),
};

/** Where a message's first letter is in the message region, at 1080 high (the game's text always starts there). */
export const MESSAGE_LEFT = 109;

/** A region of the game's picture, in frame pixels. */
export function place(area: Rect, r: Rect): Rect {
  return {x: Math.round(area.x + r.x * area.w), y: Math.round(area.y + r.y * area.h), w: Math.round(r.w * area.w), h: Math.round(r.h * area.h)};
}

/** A region moved down `dy` 1080ths of the game's picture (up, less than 0). */
export const lower = (r: Rect, dy: number): Rect => (dy ? {...r, y: r.y + dy / 1080} : r);

/**
 * How far down (1080ths) the HP boxes can be from where REGIONS has them. The game's update of 2 Dec 2026 put theirs 24
 * lower: their numbers' foot and "%" were cut off ("19e", "750"), and 19% of them were read that day, 93% the day before.
 */
export const HP_SHIFTS = [-16, -12, -8, -4, 0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40];
/** Where to look for a box coming up (its name strip is taken for one some 12 either side of where it is). */
export const HP_LOOK = [0, 24, -8, 12, 36];

/**
 * Of HP_SHIFTS, the one that puts an HP box's number most nearly in the middle of its region and clear of its edges
 * (`numberAt`: the number's region at a shift; `s`: the picture's height over 1080); null if none shows it whole.
 */
export function hpShift(numberAt: (dy: number) => Pixels, s: number): number | null {
  let best: {dy: number; off: number} | null = null;
  for (const dy of HP_SHIFTS) {
    const px = numberAt(dy);
    const line = textLines(textMask(px, Math.max(3, Math.round(3 * s))), Math.round(14 * s)).find(b => b.h >= 18 * s);
    // Boxed with a margin: touching an edge, the text runs past it.
    if (!line || line.y < 1 || line.y + line.h > px.height - 1) continue;
    const off = Math.abs(line.y + line.h / 2 - px.height / 2);
    if (!best || off < best.off) best = {dy, off};
  }
  return best ? best.dy : null;
}

/**
 * Where the game's 16:9 picture is in a frame (any scale): a window's thin frame (Edge capturing scrcpy's window keeps
 * 1 to 3 px of it, dark, down the sides, title bar too, and along the bottom), then an emulator's or window's title bar
 * and side toolbar, flat-coloured rows and columns at the frame's edges, cut off; what's left fitted to 16:9, by black
 * bars down its sides if there are any, else by the picture filling its width (a light screen's top under a light
 * title bar is no title bar).
 */
export function gameArea(px: Pixels): Rect {
  const {width: W, height: H, data: d} = px;
  const near = (i: number, r: number, g: number, b: number) => Math.abs(d[i] - r) + Math.abs(d[i + 1] - g) + Math.abs(d[i + 2] - b) < 40;
  const at = (x: number, y: number) => (y * W + x) * 4;
  const dark = (i: number) => d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114 < 40;
  // A window's frame at an edge: one to four lines all (nine in ten of their pixels) in the outermost line's colour, as
  // at its middle. More is chrome or the picture, left to the rest.
  const thin = (line: (k: number) => (j: number) => number, n: number) => {
    const m = line(0)(n >> 1);
    const [r0, g0, b0] = [d[m], d[m + 1], d[m + 2]];
    const framed = (k: number) => {
      let same = 0;
      for (let j = 0; j < n; j++) if (near(line(k)(j), r0, g0, b0)) same++;
      return same >= 0.9 * n;
    };
    let k = 0;
    while (k < 5 && framed(k)) k++;
    return k > 4 ? 0 : k;
  };
  const fl0 = thin(k => j => at(k, j), H);
  const fr0 = thin(k => j => at(W - 1 - k, j), H);
  const fb0 = thin(k => j => at(j, H - 1 - k), W);
  // The chrome's colour: by the top right corner, well inside any frame, which is title bar or toolbar wherever there's any.
  const c = at(W - 1 - fr0 - 8, 2);
  const [r, g, b] = [d[c], d[c + 1], d[c + 2]];
  // With a title bar, a frame down the sides shows across it too, even where the picture beside it is as dark as the
  // frame (a black scene): up to 4 columns at each end of its rows not in its colour, the fewest of any of its rows
  // (Windows 11 rounds a window's corners: its first rows are cut at the ends, 4 px, 3, 2, then its 1 px frame). The
  // bottom's then as wide.
  const titleRow = (y: number) => {
    let n = 0;
    for (let x = 0; x < W; x++) if (near(at(x, y), r, g, b)) n++;
    return n / W > 0.6;
  };
  const titled = titleRow(2);
  const band = (x: (k: number) => number) => {
    let fewest = 4;
    for (let y = 2; y < H / 8 && titleRow(y); y += 2) {
      let k = 0;
      while (k < fewest && !near(at(x(k), y), r, g, b)) k++;
      fewest = k;
    }
    return fewest;
  };
  const fl = Math.max(fl0, titled ? band(k => k) : 0);
  const fr = Math.max(fr0, titled ? band(k => W - 1 - k) : 0);
  const fb = fb0 || (titled ? Math.min(fl, fr) : 0);
  const flatRow = (y: number) => {
    let n = 0;
    for (let x = fl; x < W - fr; x++) if (near(at(x, y), r, g, b)) n++;
    return n / (W - fl - fr) > 0.6;
  };
  const flatCol = (x: number, y0: number) => {
    let n = 0;
    for (let y = y0; y < H - fb; y++) if (near(at(x, y), r, g, b)) n++;
    return n / (H - fb - y0) > 0.8;
  };
  const top = chrome(k => flatRow(k), H / 8);
  // A toolbar down a side is some width (BlueStacks', 34 px at 1080): a column or two in its colour is the picture's
  // own edge (the team details' cream, by a light title bar).
  const least = Math.max(3, Math.round(W / 200));
  const side = (k: number) => (k >= least ? k : 0);
  const right = fr + side(chrome(k => flatCol(W - 1 - fr - k, top), W / 8));
  const left = fl + side(chrome(k => flatCol(fl + k, top), W / 8));
  const rest: Rect = {x: left, y: top, w: W - left - right, h: H - top - fb};
  // Wider than 16:9: black bars down its sides (a window wider than the picture), or the flat rows at the top went on
  // into the picture, a light screen's under a light title bar (the team details' cream, 4 Dec: the picture taken for
  // 8% smaller, its cards looked for in the wrong place). No bars: the picture fills the width, its top where its
  // height puts it, under the title bar.
  if ((rest.w * 9) / 16 > rest.h + 2) {
    const bar = (x: number) => {
      let n = 0;
      let m = 0;
      for (let y = rest.y; y < rest.y + rest.h; y += 2, m++) if (dark(at(x, y))) n++;
      return n >= 0.9 * m;
    };
    const h = (rest.w * 9) / 16;
    const y = rest.y + rest.h - h;
    if (!(bar(rest.x) && bar(rest.x + rest.w - 1)) && y > (titled ? 2 : -0.5)) return {x: rest.x, y, w: rest.w, h};
  }
  return fit(rest);
}

/**
 * How many lines at an edge are chrome: a run of flat ones, after a border line or two of another colour (BlueStacks
 * draws one along the top and the right).
 */
function chrome(flat: (k: number) => boolean, max: number): number {
  for (let skip = 0; skip <= 2; skip++) {
    if (!flat(skip)) continue;
    let k = skip;
    while (k < max && flat(k)) k++;
    return k;
  }
  return 0;
}

/** The largest 16:9 box centred in `r`. */
function fit(r: Rect): Rect {
  const w = Math.min(r.w, (r.h * 16) / 9);
  const h = (w * 9) / 16;
  return {x: r.x + (r.w - w) / 2, y: r.y + (r.h - h) / 2, w, h};
}

/** The game's text: near-white, with a dark edge. */
const WHITE = 190;
const DARK = 110;
const isWhite = (d: Uint8ClampedArray, i: number) => d[i] > WHITE && d[i + 1] > WHITE && d[i + 2] > WHITE;
/** The crits' yellow as captured: red and green alike and high, blue low (the scene's golds are redder). */
const isYellow = (d: Uint8ClampedArray, i: number) => d[i] > WHITE && d[i + 1] > WHITE && d[i + 2] < 150 && Math.abs(d[i] - d[i + 1]) < 35;

/** Which pixels of a region are the game's text (1), as a grid the region's size. */
export interface Mask {
  width: number;
  height: number;
  bits: Uint8Array;
}

/**
 * The game's text in a region: near-white pixels with something dark within `edge` pixels across or up and down (its
 * outline). Light in the scene behind mostly has no such edge, so moving scenery doesn't look like changing text.
 * `dark`: how dark the edge must be (on a panel known to be there, its colour is enough). `yellow`: the message line's
 * yellow too, the one colour the game writes battle text in (critical hits: 255, 255, 70).
 */
export function textMask(px: Pixels, edge = 3, dark = DARK, yellow = false): Mask {
  const {width: W, height: H, data: d} = px;
  const lum = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) lum[i] = (d[i * 4] * 299 + d[i * 4 + 1] * 587 + d[i * 4 + 2] * 114) / 1000;
  const bits = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (!isWhite(d, i * 4) && !(yellow && isYellow(d, i * 4))) continue;
      for (let k = 1; k <= edge; k++) {
        if ((x >= k && lum[i - k] < dark) || (x + k < W && lum[i + k] < dark) || (y >= k && lum[i - k * W] < dark) || (y + k < H && lum[i + k * W] < dark)) {
          bits[i] = 1;
          break;
        }
      }
    }
  }
  return {width: W, height: H, bits};
}

/**
 * A panel over the foot of the field's count (REGIONS.fieldCount): the purple head of the status screen's panel, up over
 * the target screen, where a 3 reads as a 2 (15 Dec: Snow and Aurora Veil, 3 turns left, put at 2). Its purple fills at
 * least 85% of the strip when it's there, and none of it in the other 403 of 427 frames looked at.
 */
export function countCovered(px: Pixels): boolean {
  const {width: W, height: H, data: d} = px;
  let n = 0;
  for (let i = 0; i < W * H * 4; i += 4) if (d[i + 2] > 160 && d[i + 2] - d[i] > 70 && d[i + 2] - d[i + 1] > 70) n++;
  return n > 0.5 * W * H;
}

/** How many of a region's pixels are text. */
export function textAmount(m: Mask): number {
  let n = 0;
  for (let i = 0; i < m.bits.length; i++) n += m.bits[i];
  return n;
}

/**
 * The lines of text in a region, top to bottom: runs of rows with a few text pixels in them (`minRow`; a lone digit's
 * thin strokes, a 1's or the middle of a 2, can have one), at least `minHeight` tall (stray specks aren't a line), each
 * boxed to its text with a little margin.
 */
export function textLines(m: Mask, minHeight = 8, minRow = 3): Rect[] {
  const {width: W, height: H, bits} = m;
  const rows = new Uint16Array(H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) rows[y] += bits[y * W + x];
  const out: Rect[] = [];
  for (let y = 0; y < H;) {
    if (rows[y] < minRow) {
      y++;
      continue;
    }
    const y0 = y;
    while (y < H && rows[y] >= minRow) y++;
    if (y - y0 < minHeight) continue;
    let x0 = W;
    let x1 = -1;
    for (let yy = y0; yy < y; yy++) for (let x = 0; x < W; x++) if (bits[yy * W + x]) {
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
    }
    const pad = 6;
    const bx = Math.max(0, x0 - pad);
    const by = Math.max(0, y0 - pad);
    out.push({x: bx, y: by, w: Math.min(W, x1 + pad + 1) - bx, h: Math.min(H, y + pad) - by});
  }
  return out;
}

/**
 * A line that starts left of a margin (`left`) only by specks of the scene, from the margin on: the specks parted from it
 * by a gap, under a tenth of its text, and the text from the margin on dense as letters are (five of its first six 20 px
 * columns). Null if it isn't so: text running in from further left, or scenery. 7 Dec: a move's line was on screen for
 * two seconds and went unread, a white Pokémon's lit edge at the message region's left boxed into its line, so the line
 * looked to start at the region's edge, not the message's margin. `s`: the picture's scale (1 at 1080).
 */
export function fromMargin(m: Mask, line: Rect, left: number, s: number): Rect | null {
  const column = (x: number) => {
    let k = 0;
    for (let y = line.y; y < line.y + line.h; y++) k += m.bits[y * m.width + x];
    return k;
  };
  const end = line.x + line.w;
  let first = -1;
  for (let x = Math.max(line.x, Math.round(left - 8 * s)); x < end && first < 0; x++) if (column(x)) first = x;
  if (first < 0 || Math.abs(first - left) > 20 * s) return null;
  for (let x = Math.max(line.x, first - Math.round(30 * s)); x < first; x++) if (column(x)) return null;
  let before = 0;
  let after = 0;
  for (let x = line.x; x < end; x++) {
    if (x < first) before += column(x);
    else after += column(x);
  }
  if (before * 10 > after) return null;
  let dense = 0;
  for (let c = 0; c < 6; c++) {
    let k = 0;
    for (let x = first + Math.round(c * 20 * s); x < Math.min(end, first + Math.round((c + 1) * 20 * s)); x++) k += column(x);
    if (k >= 20 * s * s) dense++;
  }
  if (dense < 5) return null;
  const x = Math.max(line.x, first - 6);
  return {...line, x, w: end - x};
}

/** Where the text is in a region (or a box in it), coarsely (text pixels counted on a grid): to tell whether it changed. */
export function textPrint(m: Mask, box: Rect = {x: 0, y: 0, w: m.width, h: m.height}, cols = 32, rows = 4): Uint16Array {
  const grid = new Uint16Array(cols * rows);
  const x1 = Math.min(m.width, box.x + box.w);
  const y1 = Math.min(m.height, box.y + box.h);
  for (let y = Math.max(0, box.y); y < y1; y++) {
    const gy = Math.min(rows - 1, Math.floor(((y - box.y) * rows) / box.h));
    for (let x = Math.max(0, box.x); x < x1; x++) {
      if (m.bits[y * m.width + x]) grid[gy * cols + Math.min(cols - 1, Math.floor(((x - box.x) * cols) / box.w))]++;
    }
  }
  return grid;
}

/** The same text, as far as the grid shows (a pixel or two of jitter aside). */
export function samePrint(a: Uint16Array | null, b: Uint16Array | null): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  let total = 0;
  for (let i = 0; i < a.length; i++) {
    diff += Math.abs(a[i] - b[i]);
    total += a[i] + b[i];
  }
  return diff <= Math.max(8, 0.06 * total);
}

/**
 * What an HP box's number this frame calls for, from its print, the frame before's and the last one read: read it
 * ('read'), keep it to read if the box goes ('wait': it's moving), or nothing ('same'). HP moves as a count, so a number
 * seen moving since it was read is read where it stops, however like the last one read its print is (7 Dec: 66% to
 * 56%, a 6 for a 5 too little of the print to tell, never read, and the hit's 10% went into the next move's).
 */
export function hpStep(print: Uint16Array, before: Uint16Array | null, read: Uint16Array | null, moved: boolean): 'read' | 'wait' | 'same' {
  if (!samePrint(print, before)) return 'wait';
  return moved || !samePrint(print, read) ? 'read' : 'same';
}

/** The recogniser's input for a line: scaled to `height` (bilinear), BGR, (v / 255 − 0.5) / 0.5, channels first. */
export function recInput(px: Pixels, box: Rect, height = 48): {data: Float32Array; width: number} {
  const realW = Math.max(1, Math.round((box.w * height) / box.h));
  const W = Math.ceil(realW / 8) * 8;
  const out = new Float32Array(3 * height * W);
  const sx = box.w / realW;
  const sy = box.h / height;
  const {width: PW, height: PH, data: d} = px;
  for (let y = 0; y < height; y++) {
    const fy = box.y + (y + 0.5) * sy - 0.5;
    const y0 = Math.max(0, Math.floor(fy));
    const y1 = Math.min(PH - 1, y0 + 1);
    const ay = fy - y0;
    for (let x = 0; x < realW; x++) {
      const fx = box.x + (x + 0.5) * sx - 0.5;
      const x0 = Math.max(0, Math.floor(fx));
      const x1 = Math.min(PW - 1, x0 + 1);
      const ax = fx - x0;
      for (let c = 0; c < 3; c++) {
        const p = (xx: number, yy: number) => d[(yy * PW + xx) * 4 + c];
        const v = (p(x0, y0) * (1 - ax) + p(x1, y0) * ax) * (1 - ay) + (p(x0, y1) * (1 - ax) + p(x1, y1) * ax) * ay;
        out[(2 - c) * height * W + y * W + x] = (v / 255 - 0.5) / 0.5;
      }
    }
  }
  return {data: out, width: W};
}

/**
 * The recogniser's answer (steps × classes of probabilities, class 0 the CTC blank, then the dictionary, then a space)
 * as text, with how sure it was (the mean probability of the characters it gave).
 */
export function ctcText(logits: Float32Array, steps: number, classes: number, dict: readonly string[]): {text: string; conf: number} {
  let text = '';
  let prev = -1;
  let sure = 0;
  let n = 0;
  for (let t = 0; t < steps; t++) {
    let best = 0;
    let bv = -Infinity;
    for (let c = 0; c < classes; c++) {
      const v = logits[t * classes + c];
      if (v > bv) {
        bv = v;
        best = c;
      }
    }
    if (best !== 0 && best !== prev) {
      text += best - 1 < dict.length ? dict[best - 1] : ' ';
      sure += bv;
      n++;
    }
    prev = best;
  }
  return {text, conf: n ? sure / n : 0};
}

/** How alike two readings are (0–1), on their letters and digits only. */
export function alike(a: string, b: string): number {
  const x = a.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const y = b.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  if (!x.length || !y.length) return x === y ? 1 : 0;
  let row = Array.from({length: y.length + 1}, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const next = [i];
    for (let j = 1; j <= y.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    row = next;
  }
  return 1 - row[y.length] / Math.max(x.length, y.length);
}

/**
 * An HP box is up: its name strip is the box's flat colour (theirs pink, yours violet: 'live'; grey once it has fainted:
 * 'fainted') with the name in white on it, not whatever's behind (null).
 */
export function boxShown(px: Pixels, side: 'me' | 'opp'): 'live' | 'fainted' | null {
  const d = px.data;
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  let text = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i] > 190 && d[i + 1] > 190 && d[i + 2] > 190) {
      text++;
      continue;
    }
    r += d[i];
    g += d[i + 1];
    b += d[i + 2];
    n++;
  }
  // The name in white: some 5–12% of the strip (scenery behind has a few specks at most).
  if (!n || text < 0.04 * (n + text)) return null;
  [r, g, b] = [r / n, g / n, b / n];
  // Flat: the strip's colour varies little (the scene behind would).
  let spread = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i] > 190 && d[i + 1] > 190 && d[i + 2] > 190) continue;
    spread += Math.abs(d[i] - r) + Math.abs(d[i + 1] - g) + Math.abs(d[i + 2] - b);
  }
  if (spread / n > 130) return null;
  // A fainted one's grey is neutral (88,88,95); the stadium behind can be a bluish grey (78,94,102) dotted with lights.
  if (Math.abs(r - g) < 10 && b - r < 15 && r - b < 10 && r > 60 && r < 140) return 'fainted';
  return (side === 'opp' ? r > 140 && g < 90 && b > 60 && r > b : b > 140 && r < 150 && g < 140) ? 'live' : null;
}

/**
 * An HP box's number as read: theirs "90%" is 90, yours (the HP left of the slash) "159" is 159. Theirs is digits and a
 * "%" and nothing else: anything more ("8b1") is the scene behind taken for a box.
 */
export function hpNumber(text: string, max?: number): number | null {
  // A fainted one's "0", read as a letter: it's all there is in the box.
  if (/^[\s.:]*[oO][\s.:%/]*$/.test(text)) return 0;
  if ((max ?? 100) <= 100) {
    const m = /^[^A-Za-z0-9]*([0-9oO]{1,3})\s*%[^A-Za-z0-9]*$/.exec(text);
    const v = m ? Number(m[1].replace(/[oO]/g, '0')) : NaN;
    return v <= 100 ? v : null;
  }
  // Otherwise digits read as such ("O" among other marks is a smudge, not 0).
  if (!/[0-9]/.test(text)) return null;
  const m = /\d+/.exec(text.replace(/(?<=\d)[oO]|[oO](?=\d)/g, '0'));
  if (!m) return null;
  let digits = m[0];
  // At most three digits (yours a fourth, the slash read as one): more is a box caught moving.
  if (digits.length > ((max ?? 100) > 100 ? 4 : 3)) return null;
  // The slash's start read as a digit ("1597" of 159 /159): one digit too many.
  while (digits.length > 1 && Number(digits) > (max ?? 100)) digits = digits.slice(0, -1);
  return Number(digits);
}
