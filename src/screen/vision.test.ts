import {describe, expect, it} from 'vitest';
import {cutOut} from './preview';
import {
  boxShown, countCovered, ctcText, fromMargin, gameArea, hpNumber, hpShift, hpStep, lower, place, REGIONS, samePrint, textLines, textMask,
  textPrint, type Pixels,
} from './vision';

/** A frame of one colour, with rectangles painted on it. */
function frame(w: number, h: number, fill: [number, number, number], rects: [number, number, number, number, [number, number, number]][] = []): Pixels {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set([...fill, 255], i * 4);
  for (const [x, y, rw, rh, c] of rects) {
    for (let yy = y; yy < y + rh; yy++) for (let xx = x; xx < x + rw; xx++) data.set([...c, 255], (yy * w + xx) * 4);
  }
  return {width: w, height: h, data};
}

describe("the game's picture in a captured window", () => {
  it('BlueStacks: the title bar and the side toolbar cut off, the rest 16:9', () => {
    // 1954×1114, a 33 px title bar and a 34 px toolbar in its flat navy; the game in between, busy.
    const navy: [number, number, number] = [31, 35, 53];
    const px = frame(1954, 1114, navy, [[0, 33, 1920, 1081, [120, 60, 30]], [400, 300, 300, 200, [250, 250, 250]]]);
    const a = gameArea(px);
    expect(Math.abs(a.y - 33)).toBeLessThan(1);
    expect(a.x).toBeCloseTo(0, 0);
    expect(a.w).toBeCloseTo(1920, -1);
    expect(a.w / a.h).toBeCloseTo(16 / 9, 2);
  });

  it('a border line of another colour along the edges (BlueStacks draws one) is chrome too', () => {
    const navy: [number, number, number] = [33, 38, 67];
    const px = frame(1954, 1114, navy, [[0, 33, 1920, 1081, [120, 60, 30]], [0, 0, 1954, 1, [54, 59, 88]], [1953, 0, 1, 1114, [0, 0, 0]]]);
    const a = gameArea(px);
    expect(a.x).toBeCloseTo(0, 0);
    expect(Math.abs(a.y - 33)).toBeLessThan(1);
    expect(a.w).toBeCloseTo(1920, -1);
  });

  it("Edge capturing scrcpy's window: its 3 px dark frame down the sides and along the bottom, then the light title bar (28 Nov)", () => {
    // 1928×1114 as captured: the frame (dark, the title bar's rows too), a 30 px title bar, the game below, busy.
    const dark: [number, number, number] = [22, 22, 22];
    const px = frame(1928, 1114, dark, [
      [3, 0, 1922, 30, [243, 247, 250]], [3, 30, 1922, 1081, [120, 60, 30]], [400, 300, 300, 200, [250, 250, 250]],
      [900, 8, 200, 14, [30, 30, 30]],
    ]);
    const a = gameArea(px);
    expect(Math.abs(a.y - 30)).toBeLessThan(1.5);
    expect(Math.abs(a.x - 3)).toBeLessThan(1.5);
    expect(Math.abs(a.w - 1922)).toBeLessThan(3);
    expect(a.w / a.h).toBeCloseTo(16 / 9, 2);
    // A black scene (a transition): the frame can't be told from the picture beside it, but it shows across the
    // title bar, so the place found is the same.
    const black = frame(1928, 1114, dark, [[3, 0, 1922, 30, [243, 247, 250]], [3, 30, 1922, 1081, [0, 0, 0]]]);
    const k = gameArea(black);
    expect(Math.abs(k.y - a.y)).toBeLessThan(1.5);
    expect(Math.abs(k.x - a.x)).toBeLessThan(1.5);
    expect(Math.abs(k.w - a.w)).toBeLessThan(3);
  });

  it("a light screen's top under a light title bar is the picture, and rounded corners aren't frame (4 Dec)", () => {
    // 1922×1112 as captured: a 1 px dark frame, a 30 px light title bar, the game below at 1920×1080. The team details'
    // cream, near enough the title bar's colour in seven pixels of ten, down to their banner 94 px in; the picture's
    // edge column lighter still.
    const title: [number, number, number] = [239, 243, 244];
    const violet: [number, number, number] = [120, 100, 200];
    const px = frame(1922, 1112, [54, 45, 28], [
      [1, 1, 1920, 30, title], [10, 8, 160, 14, [30, 30, 30]],
      [437, 125, 1048, 71, violet], [187, 322, 748, 190, violet], [988, 322, 748, 190, violet],
      [187, 540, 748, 190, violet], [988, 540, 748, 190, violet], [187, 757, 748, 190, violet], [988, 757, 748, 190, violet],
    ]);
    const at = (x: number, y: number) => (y * 1922 + x) * 4;
    for (let y = 31; y < 1111; y++) {
      for (let x = 1; x < 1921; x++) {
        if (px.data[at(x, y)] === violet[0]) continue;
        px.data.set(x === 1 ? [245, 245, 240, 255] : (x + y) % 10 < 7 ? [249, 241, 222, 255] : [250, 236, 190, 255], at(x, y));
      }
    }
    // Windows 11's rounded corners: the title bar's first rows cut at its ends.
    for (const [y, k] of [[1, 4], [2, 4], [3, 3], [4, 3], [5, 2], [6, 2]]) {
      for (let j = 0; j < k; j++) for (const x of [j, 1921 - j]) px.data.set([0, 0, 0, 255], at(x, y));
    }
    const a = gameArea(px);
    expect(a.x).toBeCloseTo(1, 0);
    expect(a.y).toBeCloseTo(31, 0);
    expect(a.w).toBeCloseTo(1920, 0);
    expect(a.h).toBeCloseTo(1080, 0);
  });

  it('black bars down the sides (a window wider than the picture): the picture between them', () => {
    const px = frame(2200, 1110, [0, 0, 0], [
      [0, 0, 2200, 30, [239, 243, 244]], [900, 8, 200, 14, [30, 30, 30]], [140, 30, 1920, 1080, [120, 60, 30]],
      [400, 300, 300, 200, [250, 250, 250]],
    ]);
    const a = gameArea(px);
    expect(a.x).toBeCloseTo(140, 0);
    expect(a.y).toBeCloseTo(30, 0);
    expect(a.w).toBeCloseTo(1920, 0);
    expect(a.h).toBeCloseTo(1080, 0);
  });

  it('a region placed on it, in frame pixels', () => {
    expect(place({x: 0, y: 33, w: 1920, h: 1080}, REGIONS.message)).toEqual({x: 200, y: 812, w: 1520, h: 80});
    // Half the size: half the pixels.
    expect(place({x: 0, y: 0, w: 960, h: 540}, REGIONS.message)).toEqual({x: 100, y: 390, w: 760, h: 40});
  });
});

describe('white text', () => {
  it('found line by line, specks aside', () => {
    const white: [number, number, number] = [240, 240, 240];
    const px = frame(400, 120, [20, 20, 40], [[50, 10, 200, 30, white], [30, 60, 300, 35, white], [380, 110, 2, 2, white]]);
    expect(textLines(textMask(px)).map(b => [b.y, b.h])).toEqual([[4, 42], [54, 47]]);
  });

  it("a line with specks of the scene at the region's edge: from the message's margin on, where a gap parts them (7 Dec)", () => {
    const white: [number, number, number] = [240, 240, 240];
    /** Letters 10 px wide, 4 px apart, from `x` to `to`. */
    const letters = (x: number, to: number): [number, number, number, number, [number, number, number]][] =>
      Array.from({length: Math.floor((to - x) / 14)}, (_, k) => [x + k * 14, 20, 10, 30, white]);
    const left = 103;
    const lineOf = (px: Pixels) => {
      const m = textMask(px);
      return {m, line: textLines(m, 14).find(b => b.h >= 18)!};
    };
    // A white Pokémon's lit edge at the far left, then the message from its margin: the line boxed from the edge.
    const specks = lineOf(frame(800, 80, [20, 20, 40], [[2, 25, 12, 20, white], ...letters(left, 600)]));
    expect(specks.line.x).toBe(0);
    expect(fromMargin(specks.m, specks.line, left, 1)).toMatchObject({x: left - 6, w: specks.line.w - (left - 6)});
    // Text running in from further left (a panel's), no gap before the margin: not the message.
    const running = lineOf(frame(800, 80, [20, 20, 40], letters(5, 600)));
    expect(fromMargin(running.m, running.line, left, 1)).toBeNull();
    // Scenery: a few lit bits from the margin on, not letters.
    const scenery = lineOf(frame(800, 80, [20, 20, 40], [[2, 25, 12, 20, white], [left, 30, 6, 6, white], [left + 70, 25, 8, 10, white], [400, 20, 60, 30, white]]));
    expect(fromMargin(scenery.m, scenery.line, left, 1)).toBeNull();
    // More of the scene than message at the left: not cut off.
    const lots = lineOf(frame(800, 80, [20, 20, 40], [[0, 20, 70, 30, white], ...letters(left, 260)]));
    expect(fromMargin(lots.m, lots.line, left, 1)).toBeNull();
  });

  it('the same text with a pixel of jitter is the same; another is not', () => {
    const white: [number, number, number] = [240, 240, 240];
    const a = textPrint(textMask(frame(400, 80, [0, 0, 0], [[50, 20, 200, 30, white]])));
    const b = textPrint(textMask(frame(400, 80, [0, 0, 0], [[51, 20, 200, 30, white]])));
    const c = textPrint(textMask(frame(400, 80, [0, 0, 0], [[50, 20, 120, 30, white]])));
    expect(samePrint(a, b)).toBe(true);
    expect(samePrint(a, c)).toBe(false);
  });
});

describe("an HP box's number, read where its count stops", () => {
  // Seven-segment digits and a %, white outlined in dark as the game writes them: "66%" against "56%" (a 6 for a 5: one
  // stroke; 88% for 38% the same).
  const white: [number, number, number] = [245, 245, 245];
  const SEGMENTS: Record<string, string> = {
    0: 'abcdef', 1: 'bc', 2: 'abdeg', 3: 'abcdg', 4: 'bcfg', 5: 'acdfg', 6: 'acdefg', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg',
  };
  const glyph = (ch: string, x: number): [number, number, number, number, [number, number, number]][] => {
    const [w, h, t, y] = [14, 26, 3, 7];
    if (ch === '%') return [[x, y, 5, 5, white], [x + 9, y + h - 5, 5, 5, white], ...[0, 1, 2, 3].map(i => [x + 10 - 3 * i, y + 4 + 5 * i, 3, 5, white] as [number, number, number, number, [number, number, number]])];
    const at: Record<string, [number, number, number, number]> = {
      a: [x, y, w, t], b: [x + w - t, y, t, h / 2], c: [x + w - t, y + h / 2, t, h / 2], d: [x, y + h - t, w, t],
      e: [x, y + h / 2, t, h / 2], f: [x, y, t, h / 2], g: [x, y + h / 2 - 1, w, t],
    };
    return [...SEGMENTS[ch]].map(sg => [...at[sg], white]);
  };
  const print = (text: string) => textPrint(textMask(frame(110, 40, [20, 20, 30], [...text].flatMap((ch, i) => glyph(ch, 8 + 20 * i)))));

  it("a count stopping at a number like the last one read is read (7 Dec: 66% to 56%, never read)", () => {
    const [p66, p64, p56] = [print('66%'), print('64%'), print('56%')];
    // The premise: a 5 for a 6 is too little of the print for it to tell them apart.
    expect(samePrint(p56, p66)).toBe(true);
    // 66 read; the count runs (64, 56), then holds at 56: read.
    expect(hpStep(p64, p66, p66, false)).toBe('wait');
    expect(hpStep(p56, p64, p66, true)).toBe('wait');
    expect(hpStep(p56, p56, p66, true)).toBe('read');
  });

  it('a number held still since it was read is not read again; a new box is', () => {
    const p66 = print('66%');
    expect(hpStep(p66, p66, p66, false)).toBe('same');
    expect(hpStep(p66, null, null, false)).toBe('wait');
    expect(hpStep(p66, p66, null, true)).toBe('read');
  });
});

describe('HP boxes', () => {
  const name = (bg: [number, number, number]) => frame(250, 50, bg, [[20, 12, 120, 22, [245, 245, 245]]]);
  it('theirs pink, yours violet, grey once fainted; the scene behind is none', () => {
    expect(boxShown(name([175, 51, 105]), 'opp')).toBe('live');
    expect(boxShown(name([100, 98, 197]), 'me')).toBe('live');
    expect(boxShown(name([88, 88, 95]), 'me')).toBe('fainted');
    // Violet isn't theirs, and no name in it is no box.
    expect(boxShown(name([100, 98, 197]), 'opp')).toBeNull();
    expect(boxShown(frame(250, 50, [175, 51, 105]), 'opp')).toBeNull();
    // The stadium in the rain, a bluish grey dotted with lights: not a fainted one's grey box.
    expect(boxShown(name([78, 94, 102]), 'opp')).toBeNull();
    expect(boxShown(name([65, 77, 87]), 'me')).toBeNull();
  });

  it("where the numbers are (measured on 5 Oct's frames, at 1080): all of one, none of the slash or the next box", () => {
    const area = {x: 0, y: 0, w: 1920, h: 1080};
    const span = (r: (typeof REGIONS.hpValue.me)[number]) => {
      const p = place(area, r);
      return [p.x, p.x + p.w];
    };
    // Yours: a three-digit number from 255 (651 in the right box) to 333 (729); the slash from 339 (735). "4 /202" read
    // as 47 before, the slash's start taken for a 7.
    for (const [k, [from, to, slash]] of [[255, 333, 339], [651, 729, 735]].entries()) {
      const [a, b] = span(REGIONS.hpValue.me[k]);
      expect(a <= from && b > to && b < slash, `yours ${k}: ${a}–${b}`).toBe(true);
    }
    // Theirs: "100%" from 1339 to 1434 (1735 to 1830); the right box's edge from 1464 ("100% 1" before).
    const [a0, b0] = span(REGIONS.hpValue.opp[0]);
    expect(a0 <= 1339 && b0 > 1434 && b0 < 1464, `theirs 0: ${a0}–${b0}`).toBe(true);
    const [a1, b1] = span(REGIONS.hpValue.opp[1]);
    expect(a1 <= 1735 && b1 > 1830, `theirs 1: ${a1}–${b1}`).toBe(true);
  });

  it('the number: theirs a %, yours the HP left of the slash (its start read as a digit dropped)', () => {
    expect(hpNumber('90%', 100)).toBe(90);
    expect(hpNumber('100%', 100)).toBe(100);
    expect(hpNumber('1597', 159)).toBe(159);
    expect(hpNumber('3 /', 198)).toBe(3);
    expect(hpNumber('2O%', 100)).toBe(20);
    // A fainted one's grey "0%", read as a letter.
    expect(hpNumber('.O:', 100)).toBe(0);
    expect(hpNumber('', 100)).toBe(null);
    expect(hpNumber('100%.', 100)).toBe(100);
    // The scene behind read as a box: letters, or digits with no %.
    for (const junk of ['8b1', '8R1', '0R1', '8o1', '8bE', 'N']) expect(hpNumber(junk, 100)).toBe(null);
  });
});

it("the recogniser's answer: repeats and blanks collapsed", () => {
  const dict = ['a', 'b'];
  // Steps over classes [blank, a, b, space]: a a blank a b space b.
  const steps = [1, 1, 0, 1, 2, 3, 2];
  const logits = new Float32Array(steps.length * 4);
  steps.forEach((c, t) => (logits[t * 4 + c] = 1));
  expect(ctcText(logits, steps.length, 4, dict)).toEqual({text: 'aab b', conf: 1});
});

it("HP boxes found where they are: the shift that puts the number mid-region, whole (the game's update moved theirs 24)", () => {
  // A box's number (white strokes on a dark outline) 29 high, at `top`; its region as REGIONS has it from y 100, 58 high.
  const box = (top: number) => frame(140, 320, [205, 40, 90], [[10, top - 4, 110, 37, [30, 20, 40]], ...[20, 45, 70, 95].map(x => [x, top, 14, 29, [250, 250, 250]] as [number, number, number, number, [number, number, number]])]);
  const numberAt = (px: Pixels) => (dy: number) => cutOut(px, {x: 0, y: 100 + dy, w: 125, h: 58});
  // Where REGIONS has it (centred), 24 lower (2 Dec), 8 higher.
  expect(hpShift(numberAt(box(114)), 1)).toBe(0);
  expect(hpShift(numberAt(box(138)), 1)).toBe(24);
  expect(hpShift(numberAt(box(106)), 1)).toBe(-8);
  // No number: no shift said.
  expect(hpShift(numberAt(frame(140, 320, [205, 40, 90])), 1)).toBe(null);
  expect(lower({x: 0.5, y: 0.1, w: 0.1, h: 0.05}, 24).y).toBeCloseTo(0.1 + 24 / 1080);
});

it("light in the scene behind isn't text; the game's outlined text is", () => {
  // A bright patch on a bright background (no dark edge), and white letters on a dark band.
  const px = frame(300, 60, [200, 200, 160], [[20, 10, 80, 30, [250, 250, 250]], [150, 5, 140, 50, [30, 30, 40]], [170, 15, 100, 30, [245, 245, 245]]]);
  const lines = textLines(textMask(px));
  expect(lines).toHaveLength(1);
  expect(lines[0].x).toBeGreaterThan(150);
});

it('HP read from a box caught moving, or a fainted one', () => {
  expect(hpNumber('o', 194)).toBe(0);
  expect(hpNumber(' O ', 100)).toBe(0);
  expect(hpNumber('900180', 100)).toBe(null);
  expect(hpNumber('12345', 194)).toBe(null);
});

describe("the field's timers (15 Dec)", () => {
  const purple: [number, number, number] = [102, 91, 207];
  it('a count with the status screen\'s purple panel over its foot is covered; with the scene, or the target screen\'s red, not', () => {
    const strip = (fill: [number, number, number], rects: [number, number, number, number, [number, number, number]][] = []) => frame(108, 5, fill, rects);
    expect(countCovered(strip(purple))).toBe(true);
    // What's left of the digits over it.
    expect(countCovered(strip(purple, [[40, 0, 8, 2, [250, 250, 250]]]))).toBe(true);
    for (const scene of [[88, 39, 64], [215, 237, 92], [150, 170, 230], [30, 30, 60], [250, 250, 250]] as [number, number, number][]) {
      expect(countCovered(strip(scene))).toBe(false);
    }
  });

  it('the strip the count is looked for under is the foot of the text read', () => {
    const picture = {x: 0, y: 0, w: 1920, h: 1080};
    const [text, foot] = [place(picture, REGIONS.field), place(picture, REGIONS.fieldCount)];
    expect(foot.y).toBeGreaterThan(text.y + text.h / 2);
    expect(foot.y + foot.h).toBeLessThanOrEqual(text.y + text.h);
    expect(foot.x).toBeGreaterThan(text.x);
  });
});
