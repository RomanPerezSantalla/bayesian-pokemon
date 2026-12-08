import {describe, expect, it} from 'vitest';
import ICONS from '../data/icons.gen.json';
import {
  colourDistance, colourHistogram, cutOut, GAME_HANDICAP, genderMark, iconMask, iconTable, IN_OUR_SLOT, IN_SLOT, isOurPanel, isPanel, lookAt,
  lookAtOurIcon, lookAtOurs, noOurSymbol, packColours, placeOurs, previewScreen, rankIcons, SLOT, SLOTS, symbolColour, symbolType, TYPE_NAMES,
  typeOff, unpackColours, withLearnt, type IconEntry, type Shown, type SlotLook, type StoredIcon, type TypeName,
} from './preview';
import type {Pixels} from './vision';

type RGB = [number, number, number];
const PANEL: RGB = [125, 5, 47];
/** The game's type symbols' colours, within a few levels of those measured (7 Dec: Fighting softer than the palette's). */
const TYPE_COLOUR: Record<TypeName, RGB> = {
  Normal: [160, 159, 158], Fire: [230, 40, 41], Water: [41, 128, 239], Electric: [250, 192, 2], Grass: [63, 161, 41],
  Ice: [79, 211, 243], Fighting: [225, 145, 60], Poison: [140, 63, 197], Ground: [142, 81, 33], Flying: [129, 185, 239],
  Psychic: [238, 64, 119], Bug: [146, 163, 60], Rock: [187, 186, 158], Ghost: [112, 76, 110], Dragon: [82, 96, 214],
  Dark: [78, 64, 64], Steel: [116, 160, 177], Fairy: [225, 131, 224],
};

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

/** A type symbol: its colour, a white glyph in the middle. */
const symbol = (c: RGB) => picture(46, 45, c, [[15, 12, 16, 20, [255, 255, 255]]]);

/** One of their slots: the panel, its symbols (one type on the right), a gender mark, an icon of colour blocks. */
function slot(types: RGB[], gender: RGB | null, icon: [number, number, number, number, RGB][]): Pixels {
  const px = picture(SLOT.w, SLOT.h, PANEL);
  const paint = (src: Pixels, at: {x: number; y: number}) => {
    for (let y = 0; y < src.height; y++) px.data.set(src.data.subarray(y * src.width * 4, (y + 1) * src.width * 4), ((at.y + y) * SLOT.w + at.x) * 4);
  };
  types.forEach((c, k) => paint(symbol(c), IN_SLOT.types[types.length === 1 ? 1 : k]));
  if (gender) paint(picture(IN_SLOT.gender.w, IN_SLOT.gender.h, PANEL, [], [[13, 12, 11, gender]]), IN_SLOT.gender);
  paint(picture(IN_SLOT.icon.w, IN_SLOT.icon.h, PANEL, icon), IN_SLOT.icon);
  return px;
}

/** The colours (square roots) of an icon made of these blocks, as the table keeps them. */
function coloursOf(icon: [number, number, number, number, RGB][]): string {
  const px = picture(IN_SLOT.icon.w, IN_SLOT.icon.h, PANEL, icon);
  return packColours(colourHistogram(px, iconMask(px)).map(Math.sqrt));
}

const YELLOW_MOUSE: [number, number, number, number, RGB][] = [[40, 20, 50, 60, [240, 200, 60]], [50, 80, 30, 20, [250, 240, 220]]];
const BLUE_DOG: [number, number, number, number, RGB][] = [[30, 30, 70, 50, [40, 70, 160]], [40, 80, 20, 20, [240, 200, 60]]];

describe('team preview: which screen', () => {
  const area = {x: 0, y: 0, w: 1920, h: 1080};
  const screenOf = (at: {x: number; y: number}) => {
    const rects: [number, number, number, number, RGB][] = [0, 1, 2, 3, 4, 5].map(k => [at.x, at.y + SLOT.pitch * k, SLOT.w, SLOT.h, PANEL]);
    const px = picture(1920, 1080, [10, 10, 20], rects);
    return previewScreen(box => cutOut(px, box), area);
  };

  it('their six down the right (choosing), or nearer the middle (standing by)', () => {
    expect(screenOf(SLOTS.theirs.select)).toBe('select');
    expect(screenOf(SLOTS.theirs.standby)).toBe('standby');
  });

  it('nothing like it: neither', () => {
    const px = picture(1920, 1080, [10, 10, 20], [[1190, 47, 250, 52, [200, 40, 90]]]);
    expect(previewScreen(box => cutOut(px, box), area)).toBeNull();
  });

  it('one crimson panel across where both sides\' slots are (the info screen on a Pokémon in battle, 5 Oct): neither', () => {
    const px = picture(1920, 1080, [10, 10, 20], [[110, 220, 1700, 760, PANEL]]);
    expect(previewScreen(box => cutOut(px, box), area)).toBeNull();
  });
});

describe('team preview: one of their slots', () => {
  it("the panel's crimson, not a Pokémon's reds or a laser's pink", () => {
    expect(isPanel(...PANEL)).toBe(true);
    expect(isPanel(91, 2, 34)).toBe(true);
    expect(isPanel(200, 40, 50)).toBe(false); // Incineroar
    expect(isPanel(190, 30, 40)).toBe(false); // Scizor
    expect(isPanel(240, 120, 200)).toBe(false);
  });

  it('every type symbol read by its colour; the panel alone is no symbol', () => {
    for (const type of TYPE_NAMES) expect(symbolType(symbol(TYPE_COLOUR[type]))?.type).toBe(type);
    expect(symbolType(picture(46, 45, PANEL))).toBeNull();
  });

  it('the gender mark: blue ♂, red ♀, none', () => {
    const mark = (c: RGB | null) => genderMark(picture(26, 25, PANEL, [], c ? [[13, 12, 11, c]] : []));
    expect(mark([24, 77, 219])).toBe('M');
    expect(mark([225, 25, 45])).toBe('F');
    expect(mark(null)).toBe('N');
  });

  it("the icon cut out of the panel, a laser's line across it left out", () => {
    const px = picture(132, 110, PANEL, [[40, 20, 40, 50, [200, 180, 60]], [0, 90, 132, 2, [240, 120, 200]]]);
    const m = iconMask(px);
    expect(m[45 * 132 + 60]).toBe(1);
    expect(m[90 * 132 + 10]).toBe(0);
    expect(m[5 * 132 + 5]).toBe(0);
  });

  it('colours: the same icon alike, another not', () => {
    const a = picture(132, 110, PANEL, YELLOW_MOUSE);
    const b = picture(132, 110, PANEL, BLUE_DOG);
    const roots = (px: Pixels) => colourHistogram(px, iconMask(px)).map(Math.sqrt);
    expect(colourDistance(roots(a), roots(a))).toBeLessThan(0.01);
    expect(colourDistance(roots(a), roots(b))).toBeGreaterThan(0.5);
    // Kept a byte a bin, they come back as they were.
    expect(colourDistance(unpackColours(packColours(roots(a))), roots(a))).toBeLessThan(0.02);
  });
});

describe('team preview: their six matched to species', () => {
  const table: IconEntry[] = iconTable([
    {name: 'Raichu', types: ['Electric'], normal: coloursOf(YELLOW_MOUSE), shiny: coloursOf(BLUE_DOG)},
    {name: 'Manectric', types: ['Electric'], normal: coloursOf(BLUE_DOG), shiny: coloursOf(BLUE_DOG)},
    {name: 'Basculegion', types: ['Water', 'Ghost'], gender: 'M', normal: coloursOf(YELLOW_MOUSE), shiny: coloursOf(YELLOW_MOUSE)},
  ]);

  it('by its colours among those of its types', () => {
    const look = lookAt(slot([TYPE_COLOUR.Electric], [24, 77, 219], YELLOW_MOUSE), 1);
    const [best, next] = rankIcons(look, table);
    expect(best).toMatchObject({name: 'Raichu', shiny: false});
    expect(best.cost).toBeLessThan(0.1);
    expect(next.name).toBe('Manectric');
    // A species of other types is far behind, however alike its colours.
    expect(rankIcons(look, table).find(g => g.name === 'Basculegion')!.cost).toBeGreaterThan(2);
  });

  it('a shiny by its shiny colours', () => {
    const look = lookAt(slot([TYPE_COLOUR.Electric], [24, 77, 219], BLUE_DOG), 1);
    // Raichu's shiny is blue here, as Manectric is: it's down to the ladder (autoBattle.ts) between those two.
    expect(rankIcons(look, table).slice(0, 2).map(g => [g.name, g.shiny])).toEqual(expect.arrayContaining([['Raichu', true], ['Manectric', false]]));
  });

  describe("the game's own looks (7 Dec: Regice read as Cryogonal, Showdown's Regice bluer than the game's)", () => {
    type Blocks = [number, number, number, number, RGB][];
    // Both pure Ice and genderless: only colours tell them apart.
    const GAME_REGICE: Blocks = [[30, 20, 70, 70, [205, 235, 240]], [45, 40, 20, 10, [110, 130, 140]]];
    const SHOWDOWN_REGICE: Blocks = [[30, 20, 70, 70, [70, 160, 235]], [45, 40, 20, 10, [230, 210, 60]]];
    const SHOWDOWN_CRYOGONAL: Blocks = [[30, 20, 70, 70, [150, 200, 235]], [40, 30, 40, 40, [60, 100, 200]]];
    const ice = (regice: StoredIcon['game']) => iconTable([
      {name: 'Regice', types: ['Ice'], gender: 'N', normal: coloursOf(SHOWDOWN_REGICE), shiny: coloursOf(SHOWDOWN_REGICE), game: regice},
      {name: 'Cryogonal', types: ['Ice'], gender: 'N', normal: coloursOf(SHOWDOWN_CRYOGONAL), shiny: coloursOf(SHOWDOWN_CRYOGONAL)},
    ]);
    const look = lookAt(slot([TYPE_COLOUR.Ice], null, GAME_REGICE), 1);

    it('Showdown\'s renders alone: the nearer render wins', () => {
      expect(rankIcons(look, ice(undefined))[0].name).toBe('Cryogonal');
    });

    it('its look in the game: that species, by far', () => {
      const [best, next] = rankIcons(look, ice([coloursOf(GAME_REGICE)]));
      expect(best.name).toBe('Regice');
      expect(best.cost).toBeCloseTo(GAME_HANDICAP, 1);
      expect(next.cost - best.cost).toBeGreaterThan(0.08);
    });

    it("a game look no nearer than a render, plus the handicap, doesn't beat it: one not seen yet still can be read", () => {
      const cryogonal = colourDistance(look.colours, unpackColours(coloursOf(SHOWDOWN_CRYOGONAL)));
      // Regice seen before, looking a little nearer than Cryogonal's render does, but not by the handicap.
      const table = ice([coloursOf(SHOWDOWN_CRYOGONAL.map(([x, y, w, h]) => [x, y, w, h, [160, 205, 236]]))]);
      const regice = colourDistance(look.colours, table[0].game[0]);
      expect(regice).toBeLessThan(cryogonal);
      expect(regice + GAME_HANDICAP).toBeGreaterThan(cryogonal);
      expect(rankIcons(look, table)[0].name).toBe('Cryogonal');
    });

    it('a look learnt in a game played (learnt.ts) joins its game looks: read as it from then on', () => {
      const learnt = {Regice: [coloursOf(GAME_REGICE)], Missingno: [coloursOf(GAME_REGICE)]};
      const table = withLearnt(ice(undefined), learnt);
      expect(table.map(e => e.game.length)).toEqual([1, 0]);
      expect(rankIcons(look, table)[0].name).toBe('Regice');
      // One it has already, near enough, isn't added again; another (a shiny, say) is.
      expect(withLearnt(ice([coloursOf(GAME_REGICE)]), learnt)[0].game).toHaveLength(1);
      expect(withLearnt(ice([coloursOf(GAME_REGICE)]), {Regice: [coloursOf(SHOWDOWN_CRYOGONAL)]})[0].game).toHaveLength(2);
    });
  });

  it('the gender mark against a species of one gender', () => {
    const female = lookAt(slot([TYPE_COLOUR.Water, TYPE_COLOUR.Ghost], [225, 25, 45], YELLOW_MOUSE), 1);
    const male = lookAt(slot([TYPE_COLOUR.Water, TYPE_COLOUR.Ghost], [24, 77, 219], YELLOW_MOUSE), 1);
    const cost = (look: typeof male) => rankIcons(look, table).find(g => g.name === 'Basculegion')!.cost;
    expect(cost(female) - cost(male)).toBeCloseTo(1, 1);
  });

  it("the table: every species in Champions' roster that team preview shows, normal and shiny", () => {
    const icons = iconTable(ICONS.icons as StoredIcon[]);
    expect(icons.length).toBeGreaterThan(250);
    const names = new Set(icons.map(e => e.name));
    for (const n of ['Raichu', 'Raichu-Alola', 'Gengar', 'Basculegion-F', 'Aegislash-Shield', 'Rotom-Wash']) expect(names.has(n)).toBe(true);
    expect([...names].some(n => /-Mega/.test(n))).toBe(false);
    for (const e of icons) {
      expect(e.types.every(t => (TYPE_NAMES as readonly string[]).includes(t))).toBe(true);
      expect(Math.hypot(...e.normal)).toBeCloseTo(1, 3);
      expect(Math.hypot(...e.shiny)).toBeCloseTo(1, 3);
    }
  });

  it("the species seen in games by the game's own looks: 7 Dec's Regice (read as Cryogonal) and 2 Dec's Greninja (as Samurott-Hisui)", () => {
    const icons = iconTable(ICONS.icons as StoredIcon[]);
    expect(icons.filter(e => e.game.length).length).toBeGreaterThan(90);
    // Their slots in those games, as the reader saw them. The table's looks of the two are from these same games, so
    // this checks they're in and counted; that they work on games of their own is scripts/build-icons.mjs's measure.
    const slots: [string, SlotLook][] = [
      ['Regice', {
        types: [{rgb: [85, 2, 33], white: 0}, {rgb: [79, 212, 240], white: 0.4}], gender: 'N', size: 3881,
        colours: unpackColours('GgMABAYJAA8GBAAILgsAEAYUACMAAQUHAA4mAQABBiAAMAACBRoAMAAEBQQACQABJQQABgABBUMAXQANBSQAPQAHBQIABgABJQwADwABBVUAgAATBRkALwAIBgEmBgAIBioAVAAOBQoAHQAG'),
      }],
      ['Greninja', {
        types: [{rgb: [40, 127, 237], white: 0.4}, {rgb: [75, 65, 63], white: 0.42}], gender: 'M', size: 1950,
        colours: unpackColours('GggACgYcAB4AAQUQABAtCABEADoABQACAwoAVgBTAA0ABAMBABoAHQAHAAEkBAADBQcAQgA7AA0ABAMHADIAPAAeAAYEBAAUABQAAgYBHQUABQACBAEAHwAtABkACwQPACoAKgANBSAAMQABBQcACx0DAAMAAgUQACUAFgAJBAcAHQAgAAsFJQA2AAEFCQAOJQYAIgATBQMAFQALBgEAAQ=='),
      }],
    ];
    for (const [name, look] of slots) {
      const [best, next] = rankIcons(look, icons);
      expect(best.name).toBe(name);
      expect(next.cost - best.cost).toBeGreaterThan(0.08);
    }
  });

  it("Floette-Eternal by the game's own colours: Showdown has no render of it (its grey Poké Ball read as a shiny Alcremie)", () => {
    const fairies = iconTable(ICONS.icons as StoredIcon[]).filter(e => e.types.join() === 'Fairy' && e.gender !== 'M');
    // Its icon at team preview in five games (1 Dec twice, 3, 4 and 6 Dec) the game's text named Floette in later; the
    // table's colours are from another (scripts/build-icons.mjs).
    const games = [
      'GgIADAAHBQwAGgASBQUABwAEJgEGEwA6ADEFIgBjAFUFCgAcABcGAQABHQEAAgYTADUAGAUVAEgAMAUCABsAFwYDAAUlCQArABcFBwA8ACgGDwAOBgQABiUEAC8AGwUFAEIALgYPAAwtAQAoAB4FAgA2ACkGBgAF',
      'GgIACgAGBQwAGAAUBQkADAALJgEGEgA6ACoFKQBmAFAFEwAcABglAQACBhUAOAAdBRoAQQAyBQUAFQAXBgQABx0BAAEGCgAuABwFBwA1ACsGEQAUBgUACSUGADAAIwUFADkAMAYOAA0GAQABJQIAKQAkBQIAMAArBgUABQ==',
      'GgQACwAGBQ4AHwAXBQcACQAHLRMANwArBSQAaABcBQsAGgAZLRMAOQAbBRQARQA0BQIAFwAWBgEAAiUIAC8AHQUGADYAKgYOAA8GAgADJQMAMQAhBQMAOwAsBgkACC0BACQAGgUBAC0AIgYCAAI=',
      'GgQAEAANBQ4AJAAeBQYADAALJgEGEwA+ADMFIQBnAFoFCQAbABgmAgABBQwANAAeBQ8AQQAzBQEAEgAUBgEAAh4CAAEFAgAtACMFAwA3ADAGDgAQBgEAAh4BBgEALQAnBQEAOwAzBg0ADC4YABYGJAAfBgUABA==',
      'GgIACwAJBQ4AIAAZBQsADgAKJQEAAgYWADsAMQUnAGUAVwABBBAAIAAcAAMGAwABHAEAAwYYADEAGwUZAEAALgABBAQAGAAYAAMFBAAGAAEdAQABBQoAKgAeBQkAMwAqBgwADQYEAAYeAQYGADAAIwUGADoALgYLAAgtAgAoAB4FAgAvACUGBgAE',
    ];
    for (const packed of games) {
      const seen = unpackColours(packed);
      const [best, next] = fairies
        .map(e => ({name: e.name, d: Math.min(colourDistance(seen, e.normal), colourDistance(seen, e.shiny))}))
        .sort((a, b) => a.d - b.d);
      expect(best.name).toBe('Floette-Eternal');
      expect(next.d - best.d).toBeGreaterThan(0.3);
    }
  });
});

describe('team preview: our icons while choosing, to learn from (7 Dec)', () => {
  // Our panel while choosing, and the darker strip its item is on, as measured on 7 Dec.
  const VIOLET: RGB = [78, 66, 192];
  const STRIP: RGB = [69, 60, 175];
  // Navy with a yellow belly (Garchomp's): neither is our violet, nor the yellow-green of a panel picked standing by.
  const NAVY_SHARK: [number, number, number, number, RGB][] = [[40, 10, 50, 70, [70, 80, 130]], [55, 30, 20, 25, [240, 190, 40]]];
  const ourIcon = (fill: RGB) => picture(IN_OUR_SLOT.icon.w, IN_OUR_SLOT.icon.h, fill, [[0, 60, 30, 25, STRIP], ...NAVY_SHARK]);

  it('its colours as the same icon of theirs has them: the violet left out, the yellow kept', () => {
    const ours = lookAtOurIcon(ourIcon(VIOLET))!;
    const theirs = lookAt(slot([TYPE_COLOUR.Dragon, TYPE_COLOUR.Ground], [24, 77, 219], NAVY_SHARK), 1);
    expect(colourDistance(ours.colours, theirs.colours)).toBeLessThan(0.05);
    // Without the yellow (taken for the panel, as a picked one's yellow-green would be), far off.
    const navy = lookAtOurIcon(picture(IN_OUR_SLOT.icon.w, IN_OUR_SLOT.icon.h, VIOLET, [NAVY_SHARK[0]]))!;
    expect(colourDistance(navy.colours, theirs.colours)).toBeGreaterThan(0.25);
  });

  it("a panel that isn't the plain violet (picked, or the stage showing through): not looked at", () => {
    expect(lookAtOurIcon(ourIcon([180, 197, 70]))).toBeNull();
    expect(lookAtOurIcon(ourIcon([20, 30, 25]))).toBeNull();
  });
});

describe('team preview: our six standing by (28 Nov)', () => {
  // As the game draws them: yellow-green once picked, violet if not; the ♂ mark's blue.
  const PICKED: RGB = [180, 197, 70];
  const UNPICKED: RGB = [58, 50, 150];
  const MALE: RGB = [0, 72, 216];
  const FEMALE: RGB = [225, 25, 45];

  /** One of our slots standing by: its panel, its symbols (one type on the right), a gender mark. */
  function ourSlot(types: RGB[], gender: RGB | null, picked: boolean): Pixels {
    const panel = picked ? PICKED : UNPICKED;
    const px = picture(SLOT.w, SLOT.h, panel);
    const paint = (src: Pixels, at: {x: number; y: number}) => {
      for (let y = 0; y < src.height; y++) px.data.set(src.data.subarray(y * src.width * 4, (y + 1) * src.width * 4), ((at.y + y) * SLOT.w + at.x) * 4);
    };
    types.forEach((c, k) => paint(symbol(c), IN_SLOT.types[types.length === 1 ? 1 : k]));
    if (gender) paint(picture(IN_SLOT.gender.w, IN_SLOT.gender.h, panel, [], [[13, 12, 11, gender]]), IN_SLOT.gender);
    return px;
  }

  it("our panels, not a symbol's colours with its glyph, nor the ♂ mark's blue", () => {
    for (const c of [PICKED, UNPICKED, [135, 192, 34] as RGB, [36, 36, 96] as RGB]) expect(isOurPanel(...c)).toBe(true);
    for (const c of [MALE, TYPE_COLOUR.Water, TYPE_COLOUR.Bug, TYPE_COLOUR.Grass, [255, 255, 255] as RGB]) expect(isOurPanel(...c)).toBe(false);
    // A Dragon symbol is near the violet, but has its white glyph.
    expect(noOurSymbol(symbolColour(symbol(TYPE_COLOUR.Dragon)))).toBe(false);
    expect(noOurSymbol(symbolColour(picture(46, 45, PICKED)))).toBe(true);
    expect(noOurSymbol(symbolColour(picture(46, 45, UNPICKED)))).toBe(true);
  });

  it('its types and gender mark read, picked or not; one type shows on the right', () => {
    const look = lookAtOurs(ourSlot([TYPE_COLOUR.Water], FEMALE, true), 1);
    expect(noOurSymbol(look.types[0])).toBe(true);
    expect(typeOff(look.types[1], 'Water')).toBeLessThan(10);
    expect(look.gender).toBe('F');
    expect(lookAtOurs(ourSlot([TYPE_COLOUR.Steel, TYPE_COLOUR.Ghost], null, false), 1).gender).toBe('N');
    expect(lookAtOurs(ourSlot([TYPE_COLOUR.Dark, TYPE_COLOUR.Steel], MALE, false), 1).gender).toBe('M');
  });

  // A team of six as it's saved, and the order the game shows it in.
  const team: Shown[] = [
    {types: ['Fire', 'Rock'], gender: ''}, {types: ['Psychic', 'Normal'], gender: 'M'}, {types: ['Psychic', 'Fairy'], gender: ''},
    {types: ['Water', 'Fairy'], gender: ''}, {types: ['Ground', 'Flying'], gender: ''}, {types: ['Water'], gender: ''},
  ];
  const look = (t: Shown, gender: RGB | null, picked: boolean) => lookAtOurs(ourSlot(t.types.map(n => TYPE_COLOUR[n]), gender, picked), 1);

  it('which of the team each place is, whatever order the game has them in', () => {
    const shown = [1, 4, 3, 2, 5, 0];
    const looks = shown.map((i, k) => look(team[i], i === 0 ? FEMALE : MALE, k < 4));
    const placed = placeOurs(looks, team)!;
    expect(placed.order).toEqual(shown);
    expect(placed.cost).toBeLessThan(0.5);
    expect(placed.near).toEqual([shown]);
  });

  it("two it can't tell apart (the same types and gender) are both kept as possible", () => {
    const twins: Shown[] = [...team.slice(0, 5), {types: ['Water', 'Fairy'], gender: ''}];
    const looks = [0, 1, 2, 3, 4, 5].map(i => look(twins[i], MALE, i < 4));
    const placed = placeOurs(looks, twins)!;
    expect(placed.near).toHaveLength(2);
    expect(placed.near.map(o => [o[3], o[5]].sort())).toEqual([[3, 5], [3, 5]]);
  });

  it("a team of other Pokémon fits badly; one with another count doesn't fit at all", () => {
    const looks = [0, 1, 2, 3, 4, 5].map(i => look(team[i], MALE, i < 4));
    const other: Shown[] = team.map(() => ({types: ['Grass', 'Poison'], gender: ''}));
    expect(placeOurs(looks, other)!.cost).toBeGreaterThan(6);
    expect(placeOurs(looks, team.slice(0, 5))).toBeNull();
  });
});
