import {describe, expect, it} from 'vitest';
import type {FieldCondition, SideCondition} from '../../engine/types';
import {fieldEffects, turnsLeft} from './Glance';

const side = (s: Partial<SideCondition> = {}): SideCondition => ({tailwind: false, reflect: false, lightScreen: false, auroraVeil: false, friendGuard: false, ...s});
const field = (f: Partial<FieldCondition>): FieldCondition => ({trickRoom: false, gravity: false, me: side(), opp: side(), ...f});

describe('the field at a glance (the basic view)', () => {
  it("lists the field's effects, then theirs, then yours, each with its turns left", () => {
    const f = field({
      weather: 'Sun', terrain: 'Psychic', trickRoom: true,
      opp: side({tailwind: true, stealthRock: true}), me: side({reflect: true, spikes: 2}),
      turns: {weather: 1, terrain: 5, trickRoom: 3, 'opp.tailwind': 2, 'me.reflect': 4},
      // Their Indeedee may hold a Terrain Extender.
      mayLast: {terrain: {slot: 1, item: 'Terrain Extender'}},
    });
    expect(fieldEffects(f).map(e => [e.label, e.side ?? 'field', e.left])).toEqual([
      ['Sun', 'field', '1'], ['Psychic Terrain', 'field', '5 or 8'], ['Trick Room', 'field', '3'],
      ['Tailwind', 'opp', '2'], ['Stealth Rock', 'opp', ''],
      ['Reflect', 'me', '4'], ['Spikes ×2', 'me', ''],
    ]);
  });

  it('says when a screen that may be stretched is past its 5 turns', () => {
    const f = field({opp: side({lightScreen: true}), turns: {'opp.lightScreen': 2}, mayLast: {'opp.lightScreen': {slot: 0, item: 'Light Clay', past: true}}});
    expect(turnsLeft(f, 'opp.lightScreen')).toBe(' 2?');
    expect(fieldEffects(f)).toEqual([expect.objectContaining({label: 'Light Screen', side: 'opp', left: '2?'})]);
  });

  it('has nothing to list with nothing up, and no count where the turns are unknown', () => {
    expect(fieldEffects(field({}))).toEqual([]);
    expect(fieldEffects(field({gravity: true}))).toEqual([expect.objectContaining({label: 'Gravity', left: ''})]);
  });
});
