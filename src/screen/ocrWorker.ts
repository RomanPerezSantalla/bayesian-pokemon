/// <reference lib="webworker" />
/**
 * The screen reader's eyes, off the main thread: each frame of the game, its regions (vision.ts) looked at, and the
 * text of those that changed and held still read with PP-OCRv5's English recogniser (ONNX Runtime, WebAssembly,
 * one thread). What's read goes back as readings: a message, a pop-up, an HP box, the move-select screen, and before
 * the battle, team preview (preview.ts).
 */
import * as ort from 'onnxruntime-web/wasm';
import ICONS from '../data/icons.gen.json';
import {
  cardGender, cardSymbols, findDetails, fromCards, IN_CARD, inGrid, natureArrow, statNumber, TEAM_NAME, type DetailsCard,
  type DetailsTab,
} from './details';
import {
  gameBox, HEADER, iconTable, IN_OUR_SLOT, keepLook, lookAt, lookAtOurIcon, lookAtOurs, medianOf, packColours, previewScreen,
  rankIcons, slotBox, withLearnt, type IconEntry, type IconGuess, type KeptLook, type LearntLooks, type OurLook,
  type PreviewScreen, type StoredIcon,
} from './preview';
import {LineTrack, type Read} from './lines';
import {
  boxShown, countCovered, ctcText, fromMargin, gameArea, HP_LOOK, hpNumber, hpShift, hpStep, lower, MESSAGE_LEFT, place, recInput,
  REGIONS, samePrint, textAmount, textLines, textMask, textPrint, type Mask, type Pixels, type Rect,
} from './vision';

export type Side = 'me' | 'opp';

export type Reading =
  | {kind: 'message'; text: string}
  | {kind: 'popup'; side: Side; text: string}
  /** An HP box, `screen` 0 the left one: the name in it, and the number (theirs %, yours HP). */
  | {kind: 'hp'; side: Side; screen: number; name: string; value: number | null; raw: string}
  /** Moves being chosen for the next turn. */
  | {kind: 'command'}
  /** One of the field's timers, as the move-select screen shows it ("Grassy Terrain 4/5"): each in turn. */
  | {kind: 'timer'; text: string}
  /**
   * Team preview: each of their six's likeliest species, best first; the header ("Ranked Battles Double Battle"); and
   * on our side, the names (choosing) or, standing by, each one's number once picked (null: not brought) and its type
   * symbols and gender mark (`ours`: no names are shown then, these say which of the team it is).
   */
  | {
    kind: 'preview'; screen: PreviewScreen; theirs: IconGuess[][]; header: string; names?: string[]; picks?: (number | null)[];
    ours?: OurLook[];
  }
  /**
   * Team preview's select screen looked at closely, once (each slot over PREVIEW_FRAMES frames): their six's looks, and
   * our six's icons' colours, packed (null: not the plain panel behind it), to learn species' looks from (learnt.ts).
   */
  | {kind: 'looks'; theirs: KeptLook[]; ours: (string | null)[]}
  /**
   * A team's details as one is chosen (details.ts): the tab up, the team's name as read and its print (textPrint on the
   * text's own box: the same on both tabs, whatever alphabet it's in), its six as read.
   */
  | {kind: 'details'; tab: DetailsTab; team: string; teamPrint: number[]; cards: DetailsCard[]};

export type OcrIn =
  | {type: 'load'; base: string}
  | {type: 'frame'; t: number; frame: ImageBitmap}
  /** The looks learnt in games played (learnt.ts): every one, each time more are learnt. */
  | {type: 'looks'; looks: LearntLooks};

export type OcrOut =
  | {type: 'ready'; ms: number}
  | {type: 'error'; message: string}
  /** `area`: where the game's picture is in the frame, when that has just been worked out. */
  | {type: 'read'; t: number; items: Reading[]; ms: number; area?: Rect};

const post = (m: OcrOut) => (self as DedicatedWorkerGlobalScope).postMessage(m);

let session: ort.InferenceSession | null = null;
let dict: string[] = [];

async function load(base: string) {
  const t0 = performance.now();
  const get = async (file: string) => {
    const res = await fetch(new URL(`ocr/${file}`, base));
    if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
    return res;
  };
  ort.env.wasm.wasmBinary = await (await get('ort-wasm-simd-threaded.wasm')).arrayBuffer();
  ort.env.wasm.numThreads = 1;
  const lines = (await (await get('dict.txt')).text()).split(/\r?\n/);
  dict = lines.at(-1) === '' ? lines.slice(0, -1) : lines;
  session = await ort.InferenceSession.create(new Uint8Array(await (await get('rec.onnx')).arrayBuffer()), {
    executionProviders: ['wasm'], graphOptimizationLevel: 'all',
  });
  post({type: 'ready', ms: Math.round(performance.now() - t0)});
}

/** A line of text in a region, read, with how sure the recogniser was. */
async function recognize(px: Pixels, box: Rect): Promise<Read> {
  const input = recInput(px, box);
  const s = session!;
  const out = (await s.run({[s.inputNames[0]]: new ort.Tensor('float32', input.data, [1, 3, 48, input.width])}))[s.outputNames[0]];
  const r = ctcText(out.data as Float32Array, out.dims[1], out.dims[2], dict);
  return {text: r.text.trim(), conf: r.conf};
}

async function readEach(px: Pixels, boxes: Rect[]): Promise<Read[]> {
  const out: Read[] = [];
  for (const box of boxes) {
    const r = await recognize(px, box);
    if (r.text) out.push(r);
  }
  return out;
}

const letters = (s: string) => (s.match(/\p{L}/gu) ?? []).length;

/** Each region's text (the message line, each side's pop-up) followed over the frames it's up in (lines.ts). */
const tracks = new Map<string, LineTrack>();

/** The text in a region in the frame taken at `t` (`print`, and how to read it; null: none up): the lines to report. */
function follow(key: string, t: number, print: Uint16Array | null, read: () => Promise<Read | null>): Promise<string[]> {
  let tr = tracks.get(key);
  if (!tr) tracks.set(key, (tr = new LineTrack()));
  return tr.see(t, print, read);
}

/** What was last seen in each region, coarsely: to read its text once it has changed and then held still. */
const seen = new Map<string, {print: Uint16Array | null; read: Uint16Array | null}>();

/** Whether this text (`print`; null: none there) is new and has held still since the last frame (then it's taken as read). */
function fresh(key: string, print: Uint16Array | null): boolean {
  let w = seen.get(key);
  if (!w) seen.set(key, (w = {print: null, read: null}));
  if (!print) {
    // Gone: the same text coming back is read again.
    w.print = null;
    w.read = null;
    return false;
  }
  const still = samePrint(print, w.print);
  w.print = print;
  if (!still || samePrint(print, w.read)) return false;
  w.read = print;
  return true;
}

let canvas: OffscreenCanvas | null = null;
let ctx: OffscreenCanvasRenderingContext2D | null = null;
/** Where the game's picture is in the frame, once found the same twice running; and where it was found last. */
let area: Rect | null = null;
let found: Rect | null = null;
let areaAt = 0;
/** The area just changed (it's sent with the reading, for the log). */
let areaNew = false;
const sameArea = (a: Rect, b: Rect) => Math.abs(a.x - b.x) <= 3 && Math.abs(a.y - b.y) <= 3 && Math.abs(a.w - b.w) <= 4 && Math.abs(a.h - b.h) <= 4;
/** The move-select screen is showing (it was reported when it came up). */
let choosing = false;
/** The turn's moves being picked: from the move-select screen coming up till the turn's first line. */
let picking = false;
/** When the field's box last showed something, while picking. */
let fieldAt = 0;
/** The field timers read while picking, by their print: each read once. */
let timersRead: Uint16Array[] = [];
/** The names in the HP boxes, as read, by where they're shown: read again only when the name strip changes. */
const names = new Map<string, {print: Uint16Array; text: string}>();
/** Each HP box up: its number as last seen and as last read, and what it showed while still changing. */
const hpBoxes = new Map<string, {print: Uint16Array | null; read: Uint16Array | null; pending: {value: Pixels; name: Pixels} | null}>();
/** How far down (1080ths) each side's HP boxes are from where REGIONS has them: found as a box comes up (hpShift). */
const hpLower: Record<Side, number> = {me: 0, opp: 0};

/** Team preview's screen as seen last frame (it's taken as up when seen twice running). */
let previewLast: PreviewScreen | null = null;
/**
 * Team preview up: their slots (and ours standing by, our icons choosing) over its last few frames, and what's been
 * read and told.
 */
let preview: {
  screen: PreviewScreen; frames: number; slots: Pixels[][]; ourSlots: Pixels[][]; ourIcons: Pixels[][]; told: string; header: string;
  names?: string[]; picks?: (number | null)[]; ours?: OurLook[];
} | null = null;
/** The icon table as built, and with the looks learnt in games played (rebuilt when more are). */
let table: IconEntry[] | null = null;
let learnt: LearntLooks = {};
let icons: IconEntry[] | null = null;
/** Their slots are compared over this many frames (lasers sweep across them), and looked at again as often. */
const PREVIEW_FRAMES = 8;

async function frame(t: number, bmp: ImageBitmap) {
  const t0 = performance.now();
  if (!canvas || canvas.width !== bmp.width || canvas.height !== bmp.height) {
    canvas = new OffscreenCanvas(bmp.width, bmp.height);
    ctx = canvas.getContext('2d', {willReadFrequently: true});
    area = null;
    found = null;
  }
  ctx!.drawImage(bmp, 0, 0);
  bmp.close();
  // Where the game's picture is, on the whole frame (to the pixel: team preview's type symbols are small): every frame
  // until it's found the same twice running, then every few seconds, changing only when the new place is found twice
  // running too (a dark scene, Draco Meteor's, can look like the emulator's frame round the picture).
  areaNew = false;
  if (!area || t - areaAt > 10_000) {
    const now = gameArea(ctx!.getImageData(0, 0, canvas.width, canvas.height));
    areaAt = t;
    if (found && sameArea(now, found) && !(area && sameArea(now, area))) {
      area = now;
      areaNew = true;
    }
    found = now;
  }
  const a = area ?? found!;
  // The game's picture's height over 1080: what's measured at 1080 scales by it.
  const s = a.h / 1080;
  const edge = Math.max(3, Math.round(3 * s));
  const grabBox = (p: Rect): Pixels => ctx!.getImageData(p.x, p.y, Math.max(1, p.w), Math.max(1, p.h));
  const grab = (r: Rect): Pixels => grabBox(place(a, r));
  /** Lines of text at least 18 px high at 1080. */
  const linesOf = (m: Mask) => textLines(m, Math.round(14 * s)).filter(b => b.h >= 18 * s);
  const items: Reading[] = [];

  const readHp = async (side: Side, screen: number, value: Pixels, nameStrip: Pixels): Promise<Reading> => {
    const key = `hp-${side}${screen}`;
    const vm = textMask(value, edge);
    const raw = (await readEach(value, linesOf(vm).slice(0, 1))).map(r => r.text).join(' ');
    // The name on its box's colour (theirs pink, lighter at the left; yours violet): not as dark as the outline the mask
    // looks for over the scene, but a box is known to be there.
    const nm = textMask(nameStrip, edge, 165);
    const print = textPrint(nm);
    let name = names.get(key);
    if (!name || !samePrint(print, name.print)) names.set(key, (name = {print, text: (await readEach(nameStrip, linesOf(nm).slice(0, 1))).map(r => r.text).join(' ')}));
    const read = hpNumber(raw, side === 'opp' ? 100 : 999);
    // A grey box is a fainted one's: 0, or it's the scene behind taken for one.
    return {kind: 'hp', side, screen, name: name.text, value: boxShown(nameStrip, side) === 'fainted' && read !== 0 ? null : read, raw};
  };

  // Pop-ups and HP boxes before the message line: an HP that goes with a move is read before the next move's line.
  for (const side of ['me', 'opp'] as const) {
    // A pop-up: two lines ("Raichu's" over "Electric Surge") aligned to its side, the first whose ("…'s").
    const pop = grab(REGIONS.popup[side]);
    const pm = textMask(pop, edge);
    const lines = linesOf(pm);
    const aligned = lines.length === 2 && (side === 'me' ? lines.every(b => b.x <= 40 * s) : lines.every(b => b.x + b.w >= pop.width - 30 * s));
    const popups = await follow(`popup-${side}`, t, aligned ? textPrint(pm) : null, async () => {
      const [whose, what] = await readEach(pop, lines);
      const ok = whose && what && /s\s*$/i.test(whose.text) && letters(whose.text) >= 3 && letters(what.text) >= 3;
      return ok ? {text: `${whose.text} ${what.text}`, conf: Math.min(whose.conf, what.conf)} : null;
    });
    for (const text of popups) items.push({kind: 'popup', side, text});
    for (const screen of [0, 1]) {
      const key = `hp-${side}${screen}`;
      const box = hpBoxes.get(key) ?? {print: null, read: null, pending: null};
      const nameAt = (dy: number) => grab(lower(REGIONS.hpName[side][screen], dy));
      const numberAt = (dy: number) => grab(lower(REGIONS.hpValue[side][screen], dy));
      let nameStrip = nameAt(hpLower[side]);
      // A box coming up: where the boxes are, from where its number is (the game's update of 2 Dec moved theirs down).
      if (!hpBoxes.has(key) && (boxShown(nameStrip, side) || HP_LOOK.some(dy => boxShown(nameAt(dy), side)))) {
        const dy = hpShift(numberAt, s);
        if (dy !== null && dy !== hpLower[side] && boxShown(nameAt(dy), side)) {
          hpLower[side] = dy;
          nameStrip = nameAt(dy);
        }
      }
      if (!boxShown(nameStrip, side)) {
        // Gone: what it showed last, if that was never read (a number up for a moment only).
        if (box.pending) items.push(await readHp(side, screen, box.pending.value, box.pending.name));
        hpBoxes.delete(key);
        continue;
      }
      hpBoxes.set(key, box);
      const value = numberAt(hpLower[side]);
      const vm = textMask(value, edge);
      if (textAmount(vm) < 30 * s * s) continue;
      const print = textPrint(vm);
      const step = hpStep(print, box.print, box.read, !!box.pending);
      box.print = print;
      if (step === 'read') {
        // The number has stopped (HP drains as a count): read.
        items.push(await readHp(side, screen, value, nameStrip));
        box.read = print;
        box.pending = null;
      } else if (step === 'wait') {
        box.pending = {value, name: nameStrip};
      }
    }
  }

  // The message line: the line starting at its fixed left margin (light in the scene behind, or a panel's text running
  // in from further left, doesn't), compared on its own, so the scene moving behind it doesn't hide that it's still.
  const msg = grab(REGIONS.message);
  // White, or the yellow of "A critical hit!".
  const mm = textMask(msg, edge, undefined, true);
  const left = (MESSAGE_LEFT - 6) * s;
  const line = linesOf(mm).map(b => (Math.abs(b.x - left) < 25 * s ? b : fromMargin(mm, b, left, s)))
    .find((b): b is Rect => !!b && Math.abs(b.x - left) < 25 * s && b.w > 120 * s);
  // Its print on a fixed grid (from the margin on): the same text gives the same print, whatever specks come and go.
  const messages = await follow('message', t, line ? textPrint(mm, {x: Math.round(left), y: 0, w: msg.width - Math.round(left), h: msg.height}) : null,
    async () => {
      const r = await recognize(msg, line!);
      return letters(r.text) >= 6 && /\p{L}{2,}\W+\p{L}/u.test(r.text) ? r : null;
    });
  for (const text of messages) items.push({kind: 'message', text});

  await readPreview(grabBox, a, items);
  await readDetails(grabBox, a, items);

  // The move-select screen coming up: once, until it goes.
  const mt = grab(REGIONS.moveTime);
  const tm = textMask(mt, edge);
  if (textAmount(tm) < 60 * s * s) {
    choosing = false;
    fresh('moveTime', null);
  } else if (!choosing && fresh('moveTime', textPrint(tm))) {
    const text = (await readEach(mt, linesOf(tm).slice(0, 1))).map(r => r.text).join(' ');
    if (/move\s*time/i.test(text)) {
      choosing = true;
      if (!picking) timersRead = [];
      picking = true;
      fieldAt = t;
      items.push({kind: 'command'});
    }
  }
  // The field's timers while the moves are picked: till the turn's first line, or the move-select screen and its box
  // both gone a while (waiting on theirs). The box shows them one at a time, a few seconds each, in turn (14 Dec: the
  // weather, then the terrain, then a screen), on the target screen too (no move time there): each read once it has
  // come up and held still. Only the first was read till then, as the screen came up (and often still coming in:
  // "Harsh Sunlight", no count), and the others' counts never put right: a turn the log took one too many for left
  // the terrain ending a turn early. Not while a panel is over the count: it's read when it's gone.
  if (picking && (messages.length || t - fieldAt > 3000)) {
    picking = false;
    fresh('field', null);
  }
  if (picking) {
    const field = grab(REGIONS.field);
    const fm = textMask(field, edge);
    const up = textAmount(fm) >= 60 * s * s;
    if (up || choosing) fieldAt = t;
    const print = up && !countCovered(grab(REGIONS.fieldCount)) ? textPrint(fm) : null;
    if (fresh('field', print) && print && !timersRead.some(p => samePrint(p, print))) {
      timersRead.push(print);
      const {text} = await recognize(field, {x: 0, y: 0, w: field.width, h: field.height});
      if (text) items.push({kind: 'timer', text});
    }
  }
  post({type: 'read', t, items, ms: Math.round(performance.now() - t0), ...(areaNew ? {area: a} : {})});
}

/**
 * Team preview, if it's up: their six (each slot over the last few frames, so lasers sweeping across are gone) matched
 * against the icon table, our names or picks read once, and told when first read and whenever the guesses change.
 */
async function readPreview(grabBox: (r: Rect) => Pixels, a: Rect, items: Reading[]) {
  const screen = previewScreen(grabBox, a);
  const seenBefore = previewLast === screen;
  previewLast = screen;
  if (!screen || !seenBefore) {
    if (!screen) preview = null;
    return;
  }
  if (!preview || preview.screen !== screen) {
    const six = () => [[], [], [], [], [], []];
    preview = {screen, frames: 0, slots: six(), ourSlots: six(), ourIcons: six(), told: '', header: ''};
  }
  const pv = preview;
  pv.frames++;
  const keep = (frames: Pixels[], px: Pixels) => {
    frames.push(px);
    if (frames.length > PREVIEW_FRAMES) frames.shift();
  };
  for (let k = 0; k < 6; k++) {
    keep(pv.slots[k], grabBox(slotBox(a, 'theirs', screen, k)));
    if (screen === 'standby') keep(pv.ourSlots[k], grabBox(slotBox(a, 'ours', screen, k)));
    // Choosing, our icons as well, until they've been looked at.
    else if (pv.frames <= PREVIEW_FRAMES) keep(pv.ourIcons[k], grabBox(slotBox(a, 'ours', screen, k, IN_OUR_SLOT.icon)));
  }
  // Read once three frames are in (under a second), then every few seconds while it's up (the guesses told if changed).
  if (pv.frames !== 3 && pv.frames % PREVIEW_FRAMES !== 0) return;
  const whole = (px: Pixels) => ({x: 0, y: 0, w: px.width, h: px.height});
  const readBox = async (box: Rect) => {
    const px = grabBox(box);
    return (await recognize(px, whole(px))).text;
  };
  if (pv.frames === 3) {
    pv.header = await readBox(gameBox(a, HEADER));
    if (screen === 'select') {
      pv.names = [];
      for (let k = 0; k < 6; k++) pv.names.push(await readBox(slotBox(a, 'ours', screen, k, IN_OUR_SLOT.name)));
    } else {
      pv.picks = [];
      for (let k = 0; k < 6; k++) {
        const digit = /[1-4]/.exec(await readBox(slotBox(a, 'ours', screen, k, IN_OUR_SLOT.pick)));
        pv.picks.push(digit ? Number(digit[0]) : null);
      }
      pv.ours = pv.ourSlots.map(frames => lookAtOurs(medianOf(frames), a.w / 1920));
    }
  }
  icons ??= withLearnt((table ??= iconTable(ICONS.icons as StoredIcon[])), learnt);
  const looks = pv.slots.map(frames => lookAt(medianOf(frames), a.w / 1920));
  const theirs = looks.map(look => rankIcons(look, icons!));
  // Choosing, once each slot is seen over as many frames as are kept: both sides' looks, to learn from.
  if (screen === 'select' && pv.frames === PREVIEW_FRAMES) {
    items.push({
      kind: 'looks', theirs: looks.map(keepLook),
      ours: pv.ourIcons.map(frames => {
        const look = frames.length ? lookAtOurIcon(medianOf(frames)) : null;
        return look ? packColours(look.colours) : null;
      }),
    });
  }
  const key = JSON.stringify([theirs.map(g => g[0]?.name), pv.names, pv.picks]);
  if (key === pv.told) return;
  pv.told = key;
  items.push({
    kind: 'preview', screen, theirs, header: pv.header, ...(pv.names ? {names: pv.names} : {}), ...(pv.picks ? {picks: pv.picks} : {}),
    ...(pv.ours ? {ours: pv.ours} : {}),
  });
}

/** A stat's number read less surely than this is read again (see readNumber). */
const SURE_NUMBER = 0.9;

/** The team details screen as last seen (its tab, where its cards' text is) and whether that has been read. */
let details: {tab: DetailsTab; print: Uint16Array; read: boolean} | null = null;

/**
 * A team's details, if they're up: read once they've held still for a frame, and again whenever the tab or the team
 * shown changes (the arrows beside the tabs go through the teams).
 */
async function readDetails(grabBox: (r: Rect) => Pixels, a: Rect, items: Reading[]) {
  const found = findDetails(grabBox, a);
  if (!found) {
    details = null;
    return;
  }
  const {s} = found;
  const grid = grabBox(found.cards);
  const edge = Math.max(3, Math.round(3 * s));
  // White text on the cards' violet: the violet is dark enough an edge.
  const maskOf = (px: Pixels) => textMask(px, edge, 175);
  const print = textPrint(maskOf(grid), undefined, 48, 12);
  if (!details || details.tab !== found.tab || !samePrint(print, details.print)) {
    details = {tab: found.tab, print, read: false};
    return;
  }
  details.print = print;
  if (details.read) return;
  details.read = true;
  /** A box's line of text (`digits`: a number, whose thin strokes can leave a row a pixel of white). */
  const lineOf = (px: Pixels, digits = false) => {
    const mask = maskOf(px);
    return {mask, line: textLines(mask, Math.round(12 * s), digits ? 1 : 3).find(b => b.h >= 14 * s)};
  };
  const read = async (px: Pixels) => {
    const {line} = lineOf(px);
    return line ? recognize(px, line) : {text: '', conf: 0};
  };
  /**
   * A stat's number or Stat Points (null: not read). One read unsurely is read again with more of its box either side,
   * and the surer reading kept: cut close, a 1 can go unseen (Grimmsnarl's 121 read as 21, 5 Dec); a lone 1 reads best
   * cut close.
   */
  const readNumber = async (px: Pixels, max: number) => {
    const {line} = lineOf(px, true);
    if (!line) return null;
    let got = await recognize(px, line);
    if (got.conf < SURE_NUMBER) {
      const x = Math.max(0, line.x - Math.round(8 * s));
      const wider = await recognize(px, {...line, x, w: Math.min(px.width, line.x + line.w + Math.round(8 * s)) - x});
      if (wider.conf > got.conf && statNumber(wider.text, max) !== null) got = wider;
    }
    return statNumber(got.text, max);
  };
  const cards: DetailsCard[] = [];
  for (let k = 0; k < 6; k++) {
    const sub = (r: Rect) => inGrid(grid, found, k, r);
    const name = await read(sub(IN_CARD.name));
    const card: DetailsCard = {
      name: name.text, nameConf: name.conf, gender: cardGender(sub(IN_CARD.gender)),
      types: cardSymbols(sub(IN_CARD.types[0]), sub(IN_CARD.types[1])),
    };
    if (found.tab === 'moves') {
      card.ability = (await read(sub(IN_CARD.ability))).text;
      card.item = (await read(sub(IN_CARD.item))).text;
      card.moves = [];
      for (const r of IN_CARD.moves) card.moves.push((await read(sub(r))).text);
    } else {
      card.stats = [];
      card.sp = [];
      for (let i = 0; i < 6; i++) {
        card.stats.push(await readNumber(sub(IN_CARD.value[i]), 999));
        card.sp.push(await readNumber(sub(IN_CARD.sp[i]), 32));
      }
      const arrows = IN_CARD.label.map(r => natureArrow(sub(r), s));
      card.up = arrows.includes('up') ? arrows.indexOf('up') : null;
      card.down = arrows.includes('down') ? arrows.indexOf('down') : null;
    }
    cards.push(card);
  }
  // The team's name, and its print to tell it by: its text's own box, so a pixel's shift between the tabs doesn't count.
  const namePx = grabBox(fromCards(found, TEAM_NAME));
  const name = lineOf(namePx);
  const team = name.line ? (await recognize(namePx, name.line)).text : '';
  const teamPrint = name.line ? Array.from(textPrint(name.mask, name.line, 24, 4)) : [];
  items.push({kind: 'details', tab: found.tab, team, teamPrint, cards});
}

let queue: Promise<void> = Promise.resolve();
self.onmessage = (e: MessageEvent<OcrIn>) => {
  const m = e.data;
  queue = queue.then(async () => {
    try {
      if (m.type === 'load') {
        await load(m.base);
      } else if (m.type === 'looks') {
        learnt = m.looks;
        icons = null;
      } else if (session) {
        await frame(m.t, m.frame);
      } else {
        m.frame.close();
      }
    } catch (err) {
      post({type: 'error', message: err instanceof Error ? err.message : String(err)});
    }
  });
};
