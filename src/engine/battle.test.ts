// The battles met before (8 Dec): the same six, in any order, earlier, with something logged.
import {describe, expect, it} from 'vitest';
import {MET_BEFORE_MAX, metBefore} from './battle';
import type {Battle} from './types';

const SIX = ['Garchomp', 'Incineroar', 'Sneasler', 'Kingambit', 'Whimsicott', 'Farigiraf'];
const now = {id: 'now', created: 100, formatId: 'champions-doubles', oppPreview: SIX} as Battle;
const info = (id: string, created: number, six: string[], over: {entries?: number; formatId?: string} = {}) =>
  ({id, created, six, entries: over.entries ?? 10, formatId: over.formatId ?? 'champions-doubles'});
const met = (others: ReturnType<typeof info>[], battle = now) => metBefore(battle, others, i => i.six, i => i.entries > 0).map(i => i.id);

describe('met before', () => {
  it('the same six in any order, before this one, newest first', () => {
    expect(met([info('a', 10, [...SIX].reverse()), info('b', 50, SIX), info('later', 200, SIX)])).toEqual(['b', 'a']);
  });

  it('not five of the six, another format, one with nothing logged, nor itself', () => {
    expect(met([
      info('five', 10, [...SIX.slice(0, 5), 'Rillaboom']),
      info('singles', 20, SIX, {formatId: 'champions-singles'}),
      info('empty', 30, SIX, {entries: 0}),
      info('now', 40, SIX),
    ])).toEqual([]);
  });

  it('nothing while their six is not all known; at most the newest few', () => {
    expect(met([info('a', 10, SIX)], {...now, oppPreview: [...SIX.slice(0, 5), '']} as Battle)).toEqual([]);
    const many = Array.from({length: MET_BEFORE_MAX + 2}, (_, k) => info(`g${k}`, k + 1, SIX));
    expect(met(many)).toEqual(many.slice(-MET_BEFORE_MAX).reverse().map(i => i.id));
  });
});
