/**
 * Text followed over the frames it's up in (a message fading in over a moving scene never stands pixel-still): its
 * readings, and when to report it. The game puts each line up whole and swaps it for the next with no gap between
 * them, so a new line shows as the text read changing.
 */
import {alike, samePrint} from './vision';

export interface Read {
  text: string;
  conf: number;
}

/** Readings this alike are the same text. */
export const SAME = 0.95;
/** A text up for one clean frame only is reported if read this surely. */
export const SURE_ALONE = 0.9;
/** Less alike than this to the last reading, it's another text straight after. */
const OTHER = 0.5;
/**
 * Less alike than this to the line reported, a reading may be another line much like it ("Your side's Reflect wore
 * off!", then "Your side's Light Screen wore off!"; two "The opposing … fainted!"), or a misreading of it: it's
 * reported once read the same twice, unless the readings go back to the line reported first.
 */
export const NEW_LINE = 0.9;
/**
 * A reading stands for the frames after it while their print holds, for this long at most (ms); then the line is read
 * again. A line can give way to another much like it with less change to the print than the scene behind makes ("The
 * opposing Regieleki flinched and couldn't move!", then "…Dondozo…", 5 Dec).
 */
export const REREAD_MS = 300;

const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** The fewest edits that make `w` a part of `t`, anywhere in it. */
function editsWithin(w: string, t: string): number {
  let row: number[] = new Array(t.length + 1).fill(0);
  for (let i = 1; i <= w.length; i++) {
    const next = [i];
    for (let j = 1; j <= t.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (w[i - 1] === t[j - 1] ? 0 : 1));
    row = next;
  }
  return Math.min(...row);
}

/** Its words of three letters or more. */
const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 3);

/** A word that's nowhere in `t` (its letters run together), a misread letter or two aside. */
const unseen = (w: string, t: string) => editsWithin(w, t) > Math.max(1, Math.floor(w.length / 3));

/**
 * Another line, not a misreading of the one reported: a word that line hasn't ("Dragonite's Defense fell!", then
 * "…Speed rose!"), or a long one of that line it hasn't ("The opposing Heatran fainted!", then "Heatran fainted!"). A
 * misreading garbles the same words: "U withdrew Metagrossl" for "USt withdrew Metagross!" (6 Dec).
 */
function otherWords(told: string, text: string): boolean {
  return words(text).some(w => unseen(w, squash(told))) || words(told).some(w => w.length >= 4 && unseen(w, squash(text)));
}

/**
 * One reading is how the other starts: the same line, read before it was all written out ("…used Moonbla", 5 Oct) or
 * only in part as it goes.
 */
function sameStart(a: string, b: string): boolean {
  const x = squash(a);
  const y = squash(b);
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 6 && alike(short, long.slice(0, short.length)) >= NEW_LINE;
}

export class LineTrack {
  /** Readings of the line up now. */
  private readings: Read[] = [];
  /** The last frame's print, and when it was last read. */
  private print: Uint16Array | null = null;
  private readAt = -Infinity;
  /** What was reported of it, if it has been. */
  private told: string | null = null;
  /** The line reported before, while the one up now could still be a misreading of it. */
  private was: {text: string; readings: Read[]} | null = null;

  /**
   * The text in the frame taken at `t` (ms; `print`, and how to read it; null: none up): what to report. A line is
   * reported once read the same twice running; or, when it goes or another takes its place straight away, its likeliest
   * reading.
   */
  async see(t: number, print: Uint16Array | null, read: () => Promise<Read | null>): Promise<string[]> {
    if (!print) {
      const last = this.likeliest();
      this.reset();
      this.print = null;
      return last ? [last] : [];
    }
    // Unchanged since the last frame, and read lately: that reading again. Not for a line much like the one before it,
    // though: that's read the same twice, not once and held.
    const prev = this.readings.at(-1);
    const again = prev && !this.was && samePrint(print, this.print) && t - this.readAt < REREAD_MS;
    const r = again ? prev : await read();
    if (!again) this.readAt = t;
    this.print = print;
    if (!r) return [];
    const out: string[] = [];
    if (prev && alike(prev.text, r.text) < OTHER) {
      // Another text straight after: the last one ends here.
      const last = this.likeliest();
      if (last) out.push(last);
      this.reset();
    } else if (this.told !== null && alike(this.told, r.text) < NEW_LINE && !sameStart(this.told, r.text) && otherWords(this.told, r.text)) {
      // Unlike the line reported, with words of its own: another line much like it, or a misreading of it.
      this.was = {text: this.told, readings: this.readings};
      this.readings = [];
      this.told = null;
    } else if (this.was && alike(this.was.text, r.text) >= NEW_LINE) {
      // Back to the line reported: what came between was a misreading of it.
      this.readings = this.was.readings;
      this.told = this.was.text;
      this.was = null;
    }
    this.readings.push(r);
    const before = this.readings.at(-2);
    if (this.told === null && before && alike(before.text, r.text) >= SAME) {
      out.push(r.text);
      this.told = r.text;
      this.was = null;
    }
    return out;
  }

  /** A new line from here (the print it's read from kept). */
  private reset() {
    this.readings = [];
    this.told = null;
    this.was = null;
  }

  /**
   * Its likeliest reading, if it isn't reported yet and was read twice, or once surely enough (a line much like the one
   * reported before it: read the same twice, as a misreading of that one is read once).
   */
  private likeliest(): string | null {
    const rs = this.readings;
    if (this.told !== null || !rs.length) return null;
    let best: {r: Read; votes: number} | null = null;
    for (const r of rs) {
      const votes = rs.filter(o => alike(o.text, r.text) >= SAME).length;
      if (!best || votes > best.votes || (votes === best.votes && r.conf > best.r.conf)) best = {r, votes};
    }
    if (this.was) return best!.votes >= 2 ? best!.r.text : null;
    if (rs.length === 1) return rs[0].conf >= SURE_ALONE ? rs[0].text : null;
    return best!.r.text;
  }
}
