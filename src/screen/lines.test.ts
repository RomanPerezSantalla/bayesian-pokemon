import {describe, expect, it} from 'vitest';
import {LineTrack, NEW_LINE, REREAD_MS} from './lines';
import {alike} from './vision';

/** A frame of a line: its print (the scene behind moves, so each frame's differs unless `still`), what it reads as. */
type Frame = {text: string; conf?: number; still?: boolean} | null;
/** Frames this far apart (ms), as the reader takes them. */
const STEP = 100;

const print = (seed: number) => Uint16Array.from({length: 128}, (_, i) => ((i * 7 + seed * 13) % 17) * 3);

async function follow(frames: Frame[]): Promise<{lines: string[]; reads: number}> {
  const tr = new LineTrack();
  const lines: string[] = [];
  let reads = 0;
  let seed = 0;
  for (const [k, f] of [...frames, null].entries()) {
    if (f && !f.still) seed++;
    lines.push(...await tr.see(k * STEP, f ? print(seed) : null, async () => {
      reads++;
      return f && {text: f.text, conf: f.conf ?? 0.98};
    }));
  }
  return {lines, reads};
}
const times = (n: number, f: Frame) => Array.from({length: n}, () => f);

describe('message lines followed over frames', () => {
  const reflect = "Your side's Reflect wore off!";
  const screen = "Your side's Light Screen wore off!";
  const spirit = 'Grimmsnarl used Spirit Break!';

  it('6 Dec: a line much like the one before, straight after it, is a line of its own (Psychic Fangs broke both screens)', async () => {
    expect(alike(reflect, screen)).toBeGreaterThan(0.5);
    expect(alike(reflect, screen)).toBeLessThan(NEW_LINE);
    const {lines} = await follow([...times(3, {text: reflect}), ...times(4, {text: screen}), ...times(3, {text: spirit})]);
    expect(lines).toEqual([reflect, screen, spirit]);
  });

  it('two faints in a row, and the same said of each of two', async () => {
    const a = 'The opposing Heatran fainted!';
    const b = 'The opposing Indeedee fainted!';
    expect(alike(a, b)).toBeGreaterThan(0.5);
    expect((await follow([...times(2, {text: a}), ...times(2, {text: b})])).lines).toEqual([a, b]);
    const c = "It's super effective on the opposing Heatran!";
    const d = "It's super effective on the opposing Kingambit!";
    expect((await follow([...times(3, {text: c}), ...times(3, {text: d})])).lines).toEqual([c, d]);
  });

  it('mine and theirs alike: "The opposing Heatran fainted!", then "Heatran fainted!"; stat changes one after another', async () => {
    const theirs = 'The opposing Heatran fainted!';
    const mine = 'Heatran fainted!';
    expect(alike(theirs, mine)).toBeGreaterThan(0.5);
    expect((await follow([...times(2, {text: theirs}), ...times(2, {text: mine})])).lines).toEqual([theirs, mine]);
    // 6 Dec, Scale Shot's own: the second line used to go.
    const def = "Dragonite's Defense fell!";
    const spe = "Dragonite's Speed rose!";
    expect((await follow([...times(3, {text: def}), ...times(3, {text: spe})])).lines).toEqual([def, spe]);
  });

  it('a misreading held still for two frames is no new line: the same words, garbled (6 Dec)', async () => {
    const line = 'USt withdrew Metagross!';
    const off = 'U withdrew Metagrossl';
    expect(alike(line, off)).toBeLessThan(NEW_LINE);
    expect((await follow([...times(2, {text: line}), {text: off}, {text: off, still: true}, {text: line}])).lines).toEqual([line]);
  });

  it('a misreading of the line up is no new line: between readings of it, or as it goes', async () => {
    const off = 'Grimmsnarl usd Spirt Brek';
    expect(alike(spirit, off)).toBeGreaterThan(0.5);
    expect(alike(spirit, off)).toBeLessThan(NEW_LINE);
    expect((await follow([...times(2, {text: spirit}), {text: off}, ...times(2, {text: spirit})])).lines).toEqual([spirit]);
    expect((await follow([...times(2, {text: spirit}), {text: off, conf: 0.99}])).lines).toEqual([spirit]);
    // So a line much like the last, read once only, isn't taken.
    expect((await follow([...times(2, {text: reflect}), {text: screen, conf: 0.99}])).lines).toEqual([reflect]);
  });

  it('a line reported before it was all written out, then read whole, or read in part as it goes, is one line', async () => {
    const part = 'Grimmsnarl used Spirit Br';
    expect(alike(part, spirit)).toBeLessThan(NEW_LINE);
    expect((await follow([{text: part}, {text: part, still: true}, ...times(3, {text: spirit})])).lines).toEqual([part]);
    expect((await follow([...times(2, {text: spirit}), ...times(2, {text: 'Grimmsnarl used Spi'})])).lines).toEqual([spirit]);
  });

  it('as before: another text straight after, up for a frame only if read surely; the same print not read again', async () => {
    const quick = 'The opposing Pelipper used Protect!';
    const next = 'Sneasler used Close Combat!';
    expect((await follow([...times(2, {text: spirit}), {text: quick, conf: 0.95}, ...times(2, {text: next})])).lines)
      .toEqual([spirit, quick, next]);
    expect((await follow([...times(2, {text: spirit}), {text: quick, conf: 0.6}, ...times(2, {text: next})])).lines)
      .toEqual([spirit, next]);
    // Up two frames with the scene still behind: read once, reported once; so is a text straight after another.
    const {lines, reads} = await follow([{text: spirit}, {text: spirit, still: true}, {text: spirit, still: true}]);
    expect(lines).toEqual([spirit]);
    expect(reads).toBe(1);
    const after = await follow([...times(2, {text: quick}), {text: next}, {text: next, still: true}]);
    expect(after.lines).toEqual([quick, next]);
    expect(after.reads).toBe(3);
  });

  it('5 Dec: a line giving way to one much like it with the print hardly changed is read again within REREAD_MS', async () => {
    // "Regieleki" for "Dondozo" changed the print less than the scene behind does: it was taken as the same text.
    const a = "The opposing Regieleki flinched and couldn't move!";
    const b = "The opposing Dondozo flinched and couldn't move!";
    const {lines} = await follow([{text: a}, ...times(5, {text: a, still: true}), ...times(8, {text: b, still: true})]);
    expect(lines).toEqual([a, b]);
    // Held for three seconds: read every REREAD_MS, told once.
    const held = await follow([{text: a}, ...times(30, {text: a, still: true})]);
    expect(held.lines).toEqual([a]);
    expect(held.reads).toBe(1 + (30 * STEP) / REREAD_MS);
  });

  it('a line much like the one before it is read the same twice, not read once and held: a misreading held is no line', async () => {
    const off = "Your side's Ruflukt wore off!";
    expect(alike(reflect, off)).toBeLessThan(NEW_LINE);
    // Read again over the same print, it's the line up.
    expect((await follow([...times(3, {text: reflect}), {text: off}, ...times(3, {text: reflect, still: true})])).lines).toEqual([reflect]);
    // Read the same again, it's a line.
    expect((await follow([...times(3, {text: reflect}), {text: off}, ...times(3, {text: off, still: true})])).lines).toEqual([reflect, off]);
  });
});
