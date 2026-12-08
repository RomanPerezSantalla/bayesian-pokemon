import {describe, expect, it} from 'vitest';
import type {MatrixCell, MatrixMove} from '../../engine/matrix';
import {cellTitle, explain, killer, koLine, koText, speedBadge, surprise, tally, tone} from './matrixText';

const move = (m: Partial<MatrixMove> & {move: string}): MatrixMove => ({type: 'Normal', eff: 1, lo: 50, hi: 60, ko: [0, 1, 1, 1], acc: 1, pr: 0, ...m});
/** Arcanine against a Metagross whose coverage move (on two in three of its sets) beats it. */
const cell = (more: Partial<MatrixCell> = {}): MatrixCell => ({
  mine: 0,
  theirs: 0,
  win: 0.36,
  myMoves: [move({move: 'Heat Wave', type: 'Fire', eff: 2, lo: 85, hi: 121, ko: [0.55, 1, 1, 1], win: 0.36, spread: true, acc: 0.9})],
  theirMoves: [
    move({move: 'Stomping Tantrum', type: 'Ground', eff: 2, lo: 91, hi: 152, ko: [0.85, 1, 1, 1], p: 0.65, lost: 0.6, coverage: true}),
    move({move: 'Iron Head', type: 'Steel', eff: 0.5, lo: 18, hi: 22, ko: [0, 0, 0, 0], p: 0.9, lost: 0.02}),
  ],
  threat: [0.61, 0.66, 0.68, 0.7],
  speed: {mine: 115, lo: 120, hi: 150, mode: 150, theyFirst: 0.99},
  swing: [{move: 'Stomping Tantrum', p: 0.65, has: 0.03, not: 0.97}],
  ...more,
});

describe("a square's readings", () => {
  it('how soon it KOs', () => {
    expect(koText([1, 1, 1, 1])).toBe('KO');
    expect(koText([0.55, 1, 1, 1])).toBe('KO 55%');
    expect(koText([0.02, 0.6, 1, 1])).toBe('2HKO');
    expect(koText([0, 0, 0, 0.3], 40)).toBe('5+');
    expect(koText([0, 0, 0, 0], 0)).toBe('—');
    expect(koLine([0.55, 0.92, 0.99, 1])).toBe('KO 55%, in two 92%, in three 99%');
    expect(koLine([0, 1, 1, 1])).toBe('in two 100%');
    expect(koLine([0, 0, 0, 0])).toBe('no KO within four');
  });

  it('who moves first, and the colour', () => {
    expect(speedBadge(0)).toMatchObject({text: '1st', cls: 'good'});
    expect(speedBadge(1)).toMatchObject({text: '2nd', cls: 'bad'});
    expect(speedBadge(0.3)).toMatchObject({text: '1st 70%', cls: 'warn'});
    expect(speedBadge(0.63)).toMatchObject({text: '2nd 63%', cls: 'warn'});
    expect(tone(0.55)).toEqual({side: 'even', strength: 0});
    expect(tone(0.9).side).toBe('good');
    expect(tone(0.9).strength).toBeCloseTo(0.8);
    expect(tone(0.1).side).toBe('bad');
  });

  it("the attack that beats yours, and whether it's one to miss at team preview", () => {
    expect(killer(cell())?.move).toBe('Stomping Tantrum');
    expect(surprise(cell())?.move).toBe('Stomping Tantrum');
    // On nearly every set it's no surprise; a share of the losses this small, no killer.
    const everySet = cell({theirMoves: [move({move: 'Stomping Tantrum', eff: 2, p: 0.95, lost: 0.6, coverage: true})]});
    expect(surprise(everySet)).toBeUndefined();
    expect(killer(cell({theirMoves: [move({move: 'Iron Head', p: 0.9, lost: 0.05})]}))).toBeUndefined();
  });

  it('why: the speeds, the hits each way, the race and what turns it', () => {
    const why = explain(cell(), 'Arcanine', 'Metagross');
    const text = (kind: string) => why.filter(l => l.kind === kind).map(l => l.text);
    expect(text('speed')).toEqual(['Their Metagross moves first 99% of the time: Speed 115 against 120–150.']);
    expect(text('mine')[0]).toBe('Your best is Heat Wave: 85–121% of its HP (hitting both of theirs, ×0.75), KO 55%, in two 100%, hitting 90%.');
    expect(text('theirs')[0]).toContain('Stomping Tantrum 65%: 91–152%, KO 85% (×2, coverage)');
    expect(text('why')).toEqual([
      'Your Arcanine needs one hit to KO it, it one hit to KO yours, and it likely moves first (99%): you win 36%.',
      'Should it run Stomping Tantrum (65% of its sets), you win 3%; if not, 97%.',
      'Stomping Tantrum is coverage, a type of none of its own: easy to miss at team preview.',
    ]);
    expect(text('given')[0]).toMatch(/^As if both led: no weather\./);
  });

  it('what holds a hit that would KO from full HP: its Focus Sash or Sturdy, yours', () => {
    const sashed = cell({theirHold: {sash: 0.72, sturdy: 0}, myHold: 'Focus Sash'});
    expect(explain(sashed, 'Arcanine', 'Whimsicott').filter(l => l.kind === 'hold').map(l => l.text)).toEqual([
      'Its Focus Sash (on 72% of its sets) holds against your Heat Wave from full HP: one hit leaves it at 1 HP.',
      'Your Focus Sash holds against its first hit from full HP, not a move that hits more than once.',
    ]);
    // A move that hits more than once goes through it; one that can't KO from full HP needs no word.
    const multi = cell({theirHold: {sash: 0.72, sturdy: 0}, myMoves: [move({move: 'Scale Shot', hi: 160, ko: [0.6, 1, 1, 1], multi: true, win: 0.36})]});
    expect(explain(multi, 'Arcanine', 'Whimsicott').some(l => l.kind === 'hold')).toBe(false);
    const weak = cell({myHold: 'Sturdy', theirMoves: [move({move: 'Iron Head', hi: 40, p: 0.9})]});
    expect(explain(weak, 'Arcanine', 'Whimsicott').some(l => l.kind === 'hold')).toBe(false);
  });

  it('yours broken first (a Fake Out, a hit from its partner): your chance then, also on the square', () => {
    const held = cell({win: 0.87, myHold: 'Focus Sash', myBroken: 0.27});
    expect(explain(held, 'Garchomp', 'Regidrago').filter(l => l.kind === 'hold').map(l => l.text)).toEqual([
      "Your Focus Sash holds against its first hit from full HP, not a move that hits more than once. Should a Fake Out or a hit from its partner break it first, you win 27%, not counting that hit's damage.",
    ]);
    expect(cellTitle(held, 'Garchomp', 'Regidrago')).toContain('Your Focus Sash broken first: 27%.');
    // Where it makes no difference: "still", and nothing on the square.
    const same = cell({win: 0.92, myHold: 'Focus Sash', myBroken: 0.915});
    expect(explain(same, 'Garchomp', 'Sneasler').find(l => l.kind === 'hold')?.text).toContain('break it first, you still win 92%');
    expect(cellTitle(same, 'Garchomp', 'Sneasler')).not.toContain('broken');
    // Said where it matters, even with no attack of its on enough sets to KO from full HP.
    const rare = cell({win: 0.9, myHold: 'Sturdy', myBroken: 0.8, theirMoves: [move({move: 'Iron Head', hi: 40, p: 0.9})]});
    expect(explain(rare, 'Skarmory', 'Metagross').find(l => l.kind === 'hold')?.text).toMatch(/^Your Sturdy holds .* you win 80%/);
    // Nothing broken, nothing said.
    const none = cell({win: 0.9, myBroken: 0.5, theirMoves: [move({move: 'Iron Head', hi: 140, p: 0.9})]});
    expect(explain(none, 'Arcanine', 'Metagross').some(l => l.kind === 'hold')).toBe(false);
  });

  it('a priority move goes first in the race, whatever the Speeds', () => {
    const c = cell({myMoves: [move({move: 'Extreme Speed', pr: 2, ko: [0.6, 1, 1, 1], win: 0.8})], win: 0.8});
    const why = explain(c, 'Arcanine', 'Metagross');
    expect(why.find(l => l.kind === 'why')?.text).toContain('and your Extreme Speed goes first (priority): you win 80%.');
    expect(why.find(l => l.kind === 'speed')?.text).toContain('Whatever the Speeds, your Extreme Speed (+2) goes first.');
  });

  it('a Speed that changes as they go is said', () => {
    const c = cell({myMoves: [move({move: 'Scale Shot', type: 'Dragon', ko: [0.3, 0.9, 1, 1], win: 0.7, multi: true, speShift: {self: 1, target: 0}})], win: 0.7});
    expect(explain(c, 'Garchomp', 'Metagross').find(l => l.kind === 'speed')?.text)
      .toContain('Your Scale Shot raises your Speed a stage each use: the order can change after the first turn.');
    const slowed = cell({theirMoves: [move({move: 'Icy Wind', type: 'Ice', p: 0.8, used: 0.9, speShift: {self: 0, target: -1}})]});
    expect(explain(slowed, 'Garchomp', 'Metagross').find(l => l.kind === 'speed')?.text).toContain('Its Icy Wind lowers yours a stage each use');
  });

  it('a column: ahead of how many of their six, behind how many', () => {
    expect(tally([0.7, 0.5, 0.3, 0.61].map(win => cell({win})))).toEqual({ahead: 2, behind: 1});
  });
});
