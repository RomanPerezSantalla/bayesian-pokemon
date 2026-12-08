/**
 * Readings of the matchup matrix (engine/matrix.ts) for its squares and the panel a tap on one opens: how soon a hit
 * KOs, who moves first, the square's colour, and why it comes out as it does.
 */
import type {MatrixCell, MatrixMove} from '../../engine/matrix';
import {pct} from '../format';

/** A side winning at least this often is ahead in a square (behind at 1 − this). */
export const AHEAD = 0.6;

/**
 * How soon an attack (or the worst of theirs) KOs from full HP: "KO" (certain), "KO 55%" (in one, that often), "2HKO"
 * (in two, at least half the time), "5+" (not within four), "—" (it does nothing).
 */
export function koText(ko: readonly number[], hi?: number): string {
  if (hi !== undefined && hi <= 0) return '—';
  if (ko[0] >= 0.995) return 'KO';
  if (ko[0] >= 0.05) return `KO ${pct(ko[0])}`;
  const n = ko.findIndex(q => q >= 0.5);
  if (n >= 0) return `${n + 1}HKO`;
  return ko[ko.length - 1] > 0 || (hi ?? 0) > 0 ? `${ko.length + 1}+` : '—';
}

/** Its KO chances in words: "KO 55%, in two 92%, in three 99%" (those that add something). */
export function koLine(ko: readonly number[]): string {
  const words = ['', 'in two', 'in three', 'in four'];
  const out: string[] = [];
  ko.forEach((q, i) => {
    if (q < 0.005 || (i > 0 && q - ko[i - 1] < 0.005) || out.length >= 3) return;
    out.push(i === 0 ? `KO ${pct(q)}` : `${words[i]} ${pct(q)}`);
  });
  return out.length ? out.join(', ') : 'no KO within four';
}

/** Who moves first at the same priority: yours ("1st"), it ("2nd"), or not for sure (with how likely). */
export function speedBadge(theyFirst: number): {text: string; cls: 'good' | 'bad' | 'warn'; title: string} {
  if (theyFirst <= 0.005) return {text: '1st', cls: 'good', title: 'Yours moves first (same priority)'};
  if (theyFirst >= 0.995) return {text: '2nd', cls: 'bad', title: 'It moves first (same priority)'};
  return theyFirst < 0.5
    ? {text: `1st ${pct(1 - theyFirst)}`, cls: 'warn', title: `Yours moves first ${pct(1 - theyFirst)} of the time (same priority)`}
    : {text: `2nd ${pct(theyFirst)}`, cls: 'warn', title: `It moves first ${pct(theyFirst)} of the time (same priority)`};
}

/** The square's colour: green the likelier you win, red the likelier you lose, with how strong (0 to 1). */
export function tone(win: number): {side: 'good' | 'bad' | 'even'; strength: number} {
  const d = win - 0.5;
  if (Math.abs(d) < 0.1) return {side: 'even', strength: 0};
  return {side: d > 0 ? 'good' : 'bad', strength: Math.min(1, Math.abs(d) * 2)};
}

/** Its attack that does most to beat yours (most of your chance to lose), if one does much. */
export function killer(cell: MatrixCell): MatrixMove | undefined {
  const top = [...cell.theirMoves].sort((a, b) => (b.lost ?? 0) - (a.lost ?? 0))[0];
  return top && (top.lost ?? 0) >= 0.1 ? top : undefined;
}

/** A surprise: the attack that beats yours is a coverage move, not one of its own types, and not on every set. */
export function surprise(cell: MatrixCell): MatrixMove | undefined {
  const k = killer(cell);
  return k?.coverage && (k.p ?? 1) < 0.9 && k.eff > 1 ? k : undefined;
}

/** "×4", "×½": the multiplier, where it isn't neutral. */
export function effMark(eff: number): string {
  if (eff === 1) return '';
  if (eff === 0) return '×0';
  if (eff === 0.5) return '×½';
  if (eff === 0.25) return '×¼';
  return `×${eff}`;
}

const HITS = ['one hit', 'two hits', 'three hits', 'four hits'];
/** "two hits", "five or more". */
const hits = (n: number) => (n >= 5 ? 'five or more' : HITS[n - 1]);

/** Hits needed at least half the time (5: not within four). */
const hitsNeeded = (ko: readonly number[]) => {
  const n = ko.findIndex(q => q >= 0.5);
  return n < 0 ? 5 : n + 1;
};

/** The square's one-line summary, for its title. */
export function cellTitle(cell: MatrixCell, mine: string, theirs: string): string {
  const best = cell.myMoves[0];
  const k = killer(cell);
  return [
    `Your ${mine} against their ${theirs}: you win ${pct(cell.win)} one on one.`,
    best ? `Your ${best.move}: ${koText(best.ko, best.hi)}.` : 'No attack of yours lands.',
    k ? `Its ${k.move} (${pct(k.p ?? 1)} of its sets): ${koText(k.ko, k.hi)}${k.coverage ? ', coverage' : ''}.` : '',
    cell.myHold && cell.myBroken !== undefined && cell.win - cell.myBroken >= 0.05 ? `Your ${cell.myHold} broken first: ${pct(cell.myBroken)}.` : '',
    speedBadge(cell.speed.theyFirst).title + '.',
    'Tap for why.',
  ].filter(Boolean).join(' ');
}

export interface Reason {
  /** What the line is about: the speeds, your attacks, theirs, what holds a hit, why, what's taken as given. */
  kind: 'speed' | 'mine' | 'theirs' | 'hold' | 'why' | 'given';
  text: string;
}

/** Why a square comes out as it does: the speeds, the hits each way, which of its attacks decide it, and what's assumed. */
export function explain(cell: MatrixCell, mine: string, theirs: string): Reason[] {
  const out: Reason[] = [];
  const s = cell.speed;
  const range = s.lo === s.hi ? `${s.lo}` : `${s.lo}–${s.hi}${s.mode !== s.lo && s.mode !== s.hi ? `, likeliest ${s.mode}` : ''}`;
  const order = s.theyFirst <= 0.005 ? `Your ${mine} moves first`
    : s.theyFirst >= 0.995 ? `Their ${theirs} moves first`
      : s.theyFirst < 0.5 ? `Your ${mine} moves first ${pct(1 - s.theyFirst)} of the time` : `Their ${theirs} moves first ${pct(s.theyFirst)} of the time`;
  const scarf = cell.scarf ? ` A Choice Scarf (on ${pct(cell.scarf.p)} of its sets) makes it ${cell.scarf.lo === cell.scarf.hi ? cell.scarf.lo : `${cell.scarf.lo}–${cell.scarf.hi}`}.` : '';
  const priority = [
    ...cell.myMoves.filter(m => m.pr > 0).map(m => `your ${m.move} (+${m.pr})`),
    ...cell.theirMoves.filter(m => m.pr > 0 && (m.p ?? 1) >= 0.05).map(m => `its ${m.move} (+${m.pr}, ${m.seen ? 'seen' : `${pct(m.p ?? 1)} of its sets`})`),
  ];
  // A Speed that changes as they go: your best's (Scale Shot), and that of the attack of its it uses most against it.
  const best = cell.myMoves[0];
  const usual = [...cell.theirMoves].sort((a, b) => (b.used ?? 0) - (a.used ?? 0))[0];
  const its = usual && (usual.used ?? 0) >= 0.2 ? usual : undefined;
  const shifts = [
    best?.speShift?.self ? `your ${best.move} ${best.speShift.self > 0 ? 'raises' : 'lowers'} your Speed` : '',
    best?.speShift?.target ? `your ${best.move} ${best.speShift.target < 0 ? 'lowers' : 'raises'} its Speed` : '',
    its?.speShift?.self ? `its ${its.move} ${its.speShift.self > 0 ? 'raises' : 'lowers'} its Speed` : '',
    its?.speShift?.target ? `its ${its.move} ${its.speShift.target < 0 ? 'lowers' : 'raises'} yours` : '',
  ].filter(Boolean).join(' and ');
  const turning = shifts ? ` ${shifts[0].toUpperCase()}${shifts.slice(1)} a stage each use: the order can change after the first turn.` : '';
  out.push({
    kind: 'speed',
    text: `${order}: Speed ${s.mine} against ${range}.${scarf}${priority.length ? ` Whatever the Speeds, ${priority.join(' and ')} go${priority.length === 1 ? 'es' : ''} first.` : ''}${turning}`,
  });

  if (best) {
    const others = cell.myMoves.slice(1).filter(m => m.hi > 0).map(m => `${m.move} ${dmg(m)} (${koText(m.ko, m.hi)})`);
    out.push({
      kind: 'mine',
      text: `Your best is ${best.move}: ${dmg(best)} of its HP${best.spread ? ' (hitting both of theirs, ×0.75)' : ''}, ${koLine(best.ko)}${best.acc < 1 ? `, hitting ${pct(best.acc)}` : ''}.${others.length ? ` Then ${others.join(', ')}.` : ''}`,
    });
  } else out.push({kind: 'mine', text: `None of ${mine}'s attacks counts here (only Fake Out, or status moves).`});

  const shown = cell.theirMoves.filter(m => (m.p ?? 1) >= 0.1 || (m.lost ?? 0) >= 0.05 || m.seen).slice(0, 5);
  if (shown.length) {
    out.push({
      kind: 'theirs',
      text: `Its attacks, as often as it runs them: ${shown.map(m => `${m.move} ${m.seen ? 'seen' : pct(m.p ?? 1)}: ${m.hi > 0 ? `${dmg(m)}, ${koText(m.ko, m.hi)}` : 'nothing'}${m.eff !== 1 && m.hi > 0 ? ` (${effMark(m.eff)}${m.coverage ? ', coverage' : ''})` : m.coverage && m.hi > 0 ? ' (coverage)' : ''}`).join('; ')}.`,
    });
  } else out.push({kind: 'theirs', text: `No attack of ${theirs}'s is on enough of its sets to count.`});

  // What holds a hit that would KO from full HP: its Focus Sash or Sturdy against your best, yours against its.
  const h = cell.theirHold;
  if (best && h && best.hi >= 100 && !best.multi && best.ko[0] < 0.995) {
    const what = [h.sash >= 0.05 ? `Focus Sash (on ${pct(h.sash)} of its sets)` : '', h.sturdy >= 0.05 ? `Sturdy (${pct(h.sturdy)})` : ''].filter(Boolean).join(' or ');
    out.push({kind: 'hold', text: `Its ${what} holds against your ${best.move} from full HP: one hit leaves it at 1 HP.`});
  }
  // Yours, and your chance once something has broken it (the duel has no Fake Out nor partners).
  const broken = cell.myBroken;
  const matters = broken !== undefined && cell.win - broken >= 0.01;
  if (cell.myHold && (matters || shown.some(m => m.hi >= 100 && !m.multi))) {
    const then = broken === undefined ? ''
      : ` Should a Fake Out or a hit from its partner break it first, you ${matters ? 'win' : 'still win'} ${pct(broken)}, not counting that hit's damage.`;
    out.push({
      kind: 'hold',
      text: `Your ${cell.myHold} holds against its first hit from full HP${cell.myHold === 'Sturdy' ? ' (not past Mold Breaker)' : ''}, not a move that hits more than once.${then}`,
    });
  }

  // Why: the race, then what turns it.
  const myN = best ? hitsNeeded(best.ko) : 5;
  const theirN = hitsNeeded(cell.threat);
  // Who hits first in the race: a priority move of the one that decides it, else the Speeds.
  const k = killer(cell);
  const [myPr, theirPr] = [best?.pr ?? 0, k?.pr ?? 0];
  const first = best && myPr > theirPr ? `your ${best.move} goes first (priority)`
    : k && theirPr > myPr ? `its ${k.move} goes first (priority)`
      : s.theyFirst <= 0.005 ? 'yours moves first'
        : s.theyFirst >= 0.995 ? 'it moves first'
          : s.theyFirst < 0.5 ? `yours likely moves first (${pct(1 - s.theyFirst)})` : `it likely moves first (${pct(s.theyFirst)})`;
  const race = myN >= 5 && theirN >= 5 ? 'Neither KOs the other within four hits'
    : `Your ${mine} needs ${hits(myN)} to KO it, it ${hits(theirN)} to KO yours, and ${first}`;
  out.push({kind: 'why', text: `${race}: you win ${pct(cell.win)}.`});
  for (const w of cell.swing) {
    out.push({kind: 'why', text: `Should it run ${w.move} (${pct(w.p)} of its sets), you win ${pct(w.has)}; if not, ${pct(w.not)}.`});
  }
  const odd = surprise(cell);
  if (odd) out.push({kind: 'why', text: `${odd.move} is coverage, a type of none of its own: easy to miss at team preview.`});

  const given = [
    cell.weather || cell.terrain ? `${[cell.weather, cell.terrain && `${cell.terrain} Terrain`].filter(Boolean).join(' and ')} up` : 'no weather',
    cell.theirMega ? `their ${theirs} as ${cell.theirMega.forme} where it holds the stone (${pct(cell.theirMega.p)})` : '',
    cell.myMega ? `yours as ${cell.myMega}` : '',
  ].filter(Boolean);
  out.push({
    kind: 'given',
    text: `As if both led: ${given.join(', ')}. Each uses one attack a turn (a spread move hitting both of the other side), four at most: neither KO'd by then is a draw, counted half. Not counted: Fake Out, Protect, switching, partners, status moves, Trick Room, Tailwind, recoil, Explosion.`,
  });
  return out;
}

/** "85–121%". */
function dmg(m: MatrixMove): string {
  const a = Math.round(m.lo);
  const b = Math.round(m.hi);
  return a === b ? `${a}%` : `${a}–${b}%`;
}

/**
 * How a column of yours fares: against how many of their six it's ahead and behind (worked out so far). A row of theirs:
 * how many of yours are ahead of it.
 */
export function tally(cells: readonly MatrixCell[]): {ahead: number; behind: number} {
  return {ahead: cells.filter(c => c.win >= AHEAD).length, behind: cells.filter(c => c.win <= 1 - AHEAD).length};
}
