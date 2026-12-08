import {afterEach, describe, expect, it} from 'vitest';
import {forgetLooks, learnLooks, learntLooks, onLearnt, PER_SPECIES} from './learnt';
import {colourHistogram, iconMask, packColours, type LearntLooks} from './preview';
import type {Pixels} from './vision';

type RGB = [number, number, number];
const PANEL: RGB = [125, 5, 47];

/** The colours of an icon of one colour, with a block of another, as packed (`wide`: the body's width). */
function colours(body: RGB, spot: RGB, wide = 70): string {
  const w = 132;
  const h = 110;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const c = x >= 30 && x < 30 + wide && y >= 20 && y < 90 ? (x >= 50 && x < 70 && y >= 40 && y < 60 ? spot : body) : PANEL;
    data.set([...c, 255], (y * w + x) * 4);
  }
  const px: Pixels = {width: w, height: h, data};
  return packColours(colourHistogram(px, iconMask(px)).map(Math.sqrt));
}

const ICE = colours([205, 235, 240], [110, 130, 140]);
// The same icon seen again: a little more of it shows (another frame, another game).
const ICE_AGAIN = colours([205, 235, 240], [110, 130, 140], 72);
const SHINY = colours([120, 200, 120], [60, 60, 60]);

describe('looks learnt in games played', () => {
  afterEach(() => forgetLooks());

  it("kept by species; one near enough to one kept is the same look, seen again", () => {
    expect(learnLooks([{name: 'Regice', colours: ICE}])).toBe(1);
    expect(learnLooks([{name: 'Regice', colours: ICE_AGAIN}])).toBe(0);
    expect(learnLooks([{name: 'Regice', colours: SHINY}, {name: 'Cryogonal', colours: ICE}])).toBe(2);
    expect(learntLooks()).toEqual({Regice: [ICE, SHINY], Cryogonal: [ICE]});
  });

  it(`up to ${PER_SPECIES} a species, the newest kept`, () => {
    const many = [[200, 40, 40], [40, 200, 40], [40, 40, 200], [200, 200, 40]].map(c => colours(c as RGB, [250, 250, 250]));
    learnLooks(many.map(c => ({name: 'Rotom', colours: c})));
    expect(learntLooks().Rotom).toEqual(many.slice(-PER_SPECIES));
  });

  it('whoever listens hears of every look each time more are learnt (the reader, for its icon table)', () => {
    const heard: LearntLooks[] = [];
    const stop = onLearnt(l => heard.push(l));
    learnLooks([{name: 'Regice', colours: ICE}]);
    learnLooks([{name: 'Regice', colours: ICE_AGAIN}]);
    stop();
    learnLooks([{name: 'Regice', colours: SHINY}]);
    expect(heard).toEqual([{Regice: [ICE]}]);
  });
});
