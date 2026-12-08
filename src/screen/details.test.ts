import {describe, expect, it} from 'vitest';
import {cardGender, cardTypeCost, findDetails, natureArrow, noCardSymbol, statNumber, type DetailsTab} from './details';
import {cutOut, symbolColour, type TypeName} from './preview';
import type {Pixels, Rect} from './vision';

type RGB = [number, number, number];
const BACKGROUND: RGB = [25, 20, 70];
const CARD: RGB = [120, 100, 200];
const LIME: RGB = [200, 232, 40];
const WHITE: RGB = [255, 255, 255];
/** Scarlet and Violet's type colours, which the game's symbols are (as in preview.test.ts). */
const TYPE_COLOUR: Partial<Record<TypeName, RGB>> = {Fire: [230, 40, 41], Water: [41, 128, 239], Flying: [129, 185, 239]};

/** A picture of one colour, with rectangles (and discs: [x, y, r, colour]) painted on it. */
function picture(w: number, h: number, fill: RGB, rects: [number, number, number, number, RGB][] = [], discs: [number, number, number, RGB][] = []): Pixels {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set([...fill, 255], i * 4);
  for (const [x, y, rw, rh, c] of rects) for (let yy = y; yy < y + rh; yy++) for (let xx = x; xx < x + rw; xx++) data.set([...c, 255], (yy * w + xx) * 4);
  for (const [cx, cy, r, c] of discs) {
    for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) if ((xx - cx) ** 2 + (yy - cy) ** 2 <= r * r) data.set([...c, 255], (yy * w + xx) * 4);
  }
  return {width: w, height: h, data};
}

/**
 * The team details screen at a scale (of 1920×1080): the tab pill's lit half over the six cards (1 2 / 3 4 / 5 6), as
 * the game lays them out. `pill`: the lit half's width; `cards`: false for none.
 */
function detailsScreen(tab: DetailsTab, s = 1, {pill = 374, cards = true} = {}): Pixels {
  const at = {x: 184, y: 214};
  const rects: [number, number, number, number, RGB][] = [[tab === 'moves' ? at.x + 416 : at.x + 755, at.y - 74, pill, 48, LIME]];
  if (cards) for (let k = 0; k < 6; k++) rects.push([at.x + (k % 2) * 801, at.y + Math.floor(k / 2) * 217.5, 743, 186, CARD]);
  const r = (v: number) => Math.round(v * s);
  return picture(r(1920), r(1080), BACKGROUND, rects.map(([x, y, w, h, c]) => [r(x), r(y), r(w), r(h), c]));
}

const find = (px: Pixels, area: Rect = {x: 0, y: 0, w: px.width, h: px.height}) => findDetails(box => cutOut(px, box), area);

describe('team details: the screen', () => {
  it('found on either tab, with the cards where they are', () => {
    for (const tab of ['moves', 'stats'] as const) {
      expect(find(detailsScreen(tab))).toEqual({tab, cards: {x: 184, y: 214, w: 1544, h: 621}, s: 1});
    }
  });

  it("measured where the cards are: at another size, or when the picture's size is a little off", () => {
    const small = find(detailsScreen('stats', 2 / 3));
    expect(small?.tab).toBe('stats');
    expect(small?.s).toBeCloseTo(2 / 3, 2);
    expect(Math.abs(small!.cards.x - 123)).toBeLessThanOrEqual(1);
    expect(Math.abs(small!.cards.y - 143)).toBeLessThanOrEqual(1);
    // The picture taken as 1.5% smaller than it is (as the emulator's frame round it can make it): the pill alone
    // would put the cards 6 pixels off, the sixth card's moves 20.
    const off = find(detailsScreen('moves'), {x: 15, y: 16, w: 1891, h: 1064});
    expect(off?.s).toBeCloseTo(1, 2);
    expect(off?.cards).toMatchObject({x: 184, y: 214});
  });

  it("not the summary of a Pokémon in battle (a narrower pill), nor a pill without the cards", () => {
    expect(find(detailsScreen('moves', 1, {pill: 250}))).toBeNull();
    expect(find(detailsScreen('moves', 1, {cards: false}))).toBeNull();
    expect(find(picture(1920, 1080, BACKGROUND))).toBeNull();
  });
});

describe('team details: a card', () => {
  it('its gender mark: a blue disc, a red one, or none', () => {
    expect(cardGender(picture(30, 30, CARD, [], [[15, 15, 11, [30, 100, 230]]]))).toBe('M');
    expect(cardGender(picture(30, 30, CARD, [], [[15, 15, 11, [230, 40, 60]]]))).toBe('F');
    expect(cardGender(picture(30, 30, CARD))).toBe('N');
  });

  it('its type symbols: a single type on the left, none on the right', () => {
    const symbol = (c: RGB) => symbolColour(picture(33, 33, c, [[10, 9, 13, 15, WHITE]]));
    const none = symbolColour(picture(33, 33, CARD));
    expect(noCardSymbol(none)).toBe(true);
    expect(noCardSymbol(symbol(TYPE_COLOUR.Fire!))).toBe(false);
    expect(cardTypeCost([symbol(TYPE_COLOUR.Fire!), none], ['Fire'])).toBeLessThan(0.1);
    expect(cardTypeCost([symbol(TYPE_COLOUR.Fire!), symbol(TYPE_COLOUR.Flying!)], ['Fire', 'Flying'])).toBeLessThan(0.1);
    // A second type where it shows none, or none where it shows one: 2.
    expect(cardTypeCost([symbol(TYPE_COLOUR.Fire!), none], ['Fire', 'Flying'])).toBeCloseTo(2, 1);
    expect(cardTypeCost([symbol(TYPE_COLOUR.Fire!), symbol(TYPE_COLOUR.Flying!)], ['Fire'])).toBeCloseTo(2, 1);
    expect(cardTypeCost([symbol(TYPE_COLOUR.Water!), none], ['Fire'])).toBeGreaterThan(1);
  });

  it("the nature's arrows by a stat's name: pink up, light blue down, the name's white neither", () => {
    const label = (arrow?: RGB) => picture(130, 36, CARD, [[8, 10, 70, 16, WHITE], ...(arrow ? [[100, 12, 8, 10, arrow] as [number, number, number, number, RGB]] : [])]);
    expect(natureArrow(label([240, 120, 160]))).toBe('up');
    expect(natureArrow(label([120, 200, 240]))).toBe('down');
    expect(natureArrow(label())).toBeNull();
  });

  it('a number as read', () => {
    expect(statNumber('195')).toBe(195);
    expect(statNumber('1 9 5')).toBe(195);
    // A 0 read as the letter.
    expect(statNumber('1O')).toBe(10);
    expect(statNumber('O')).toBe(0);
    expect(statNumber('33', 32)).toBeNull();
    expect(statNumber('1000')).toBeNull();
    expect(statNumber('Atk')).toBeNull();
    expect(statNumber('')).toBeNull();
  });
});
