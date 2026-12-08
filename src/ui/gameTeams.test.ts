import {calcStat} from '@smogon/calc';
import {describe, expect, it} from 'vitest';
import {getGen, natureMods, STAT_IDS, toID} from '../data/dex';
import {parseTeam} from '../data/paste';
import type {DetailsCard} from '../screen/details';
import type {TypeMark} from '../screen/preview';
import {useStore} from '../state/store';
import {complete, lastSavedGameTeam, pasteOf, reviewGameTeam, sameTeam, saveGameTeam, wasSaved, withReading} from './gameTeams';

const gen = getGen(0);
type RGB = [number, number, number];
const COLOUR: Record<string, RGB> = {
  Fire: [230, 40, 41], Dark: [80, 64, 64], Dragon: [80, 96, 225], Ground: [145, 81, 33], Steel: [96, 161, 184], Ghost: [112, 65, 112],
  Grass: [63, 161, 41], Fairy: [239, 112, 239], Water: [41, 128, 239], Flying: [129, 185, 239], Psychic: [239, 65, 121],
};
const mark = (t?: string): TypeMark => (t ? {rgb: COLOUR[t], white: 0.3} : {rgb: [120, 100, 200], white: 0});

/** [species, gender, ability, item, moves, nature, Stat Points] */
type Spec = [string, 'M' | 'F' | 'N', string, string, string[], string, number[]];
const TEAM: Spec[] = [
  ['Incineroar', 'M', 'Intimidate', 'Sitrus Berry', ['Fake Out', 'Flare Blitz', 'Parting Shot', 'Throat Chop'], 'Careful', [32, 0, 10, 0, 24, 0]],
  ['Garchomp', 'F', 'Rough Skin', 'Choice Scarf', ['Earthquake', 'Dragon Claw', 'Rock Slide', 'Stomping Tantrum'], 'Jolly', [2, 32, 0, 0, 0, 32]],
  ['Gholdengo', 'N', 'Good as Gold', 'Choice Specs', ['Make It Rain', 'Shadow Ball', 'Nasty Plot', 'Protect'], 'Modest', [32, 0, 0, 32, 2, 0]],
  ['Whimsicott', 'F', 'Prankster', 'Focus Sash', ['Tailwind', 'Moonblast', 'Encore', 'Protect'], 'Timid', [32, 0, 2, 0, 0, 32]],
  ['Pelipper', 'M', 'Drizzle', 'Damp Rock', ['Hurricane', 'Weather Ball', 'Tailwind', 'Protect'], 'Modest', [32, 0, 2, 32, 0, 0]],
  ['Latias', 'F', 'Levitate', 'Leftovers', ['Draco Meteor', 'Psychic', 'Recover', 'Protect'], 'Timid', [32, 0, 0, 2, 0, 32]],
];

/** The team's cards on a tab, as read. */
function tab(which: 'moves' | 'stats', team = TEAM): DetailsCard[] {
  return team.map(([species, gender, ability, item, moves, nature, sp]) => {
    const dex = gen.species.get(toID(species))!;
    const card: DetailsCard = {name: species, nameConf: 0.95, gender, types: [mark(dex.types[0]), mark(dex.types[1])]};
    if (which === 'moves') return {...card, ability, item, moves};
    const [up, down] = natureMods(gen, nature);
    return {
      ...card, stats: STAT_IDS.map((stat, i) => calcStat(gen, stat, dex.baseStats[stat], 31, sp[i], 50, nature)), sp: [...sp],
      up: up ? STAT_IDS.indexOf(up) : null, down: down ? STAT_IDS.indexOf(down) : null,
    };
  });
}

/** A name's print (24 × 4 cells of text pixels), and the same one taken again (a few pixels of difference). */
const PRINT = Array.from({length: 96}, (_, i) => ((i * 37) % 23) + 5);
const AGAIN = PRINT.map((v, i) => (i % 9 === 0 ? v + 1 : v));
/** Another name's (a wider one: "RAIN 2"). */
const OTHER = Array.from({length: 96}, (_, i) => ((i * 11) % 17) + 9);

describe('teams read off the game', () => {
  it("one team's two tabs, read one after the other, kept together; another team's start afresh", () => {
    const first = withReading(null, 'moves', 'RAIN', PRINT, tab('moves'), 1000);
    expect(first.stats).toBeUndefined();
    expect(first.sets.every(g => g.unsure.includes('Stats not read yet'))).toBe(true);
    expect(complete(first)).toBe(false);
    // The same pixels, a letter read differently the second time: the name as first read.
    const both = withReading(first, 'stats', 'RA1N', AGAIN, tab('stats'), 2000);
    expect(both.moves).toBe(first.moves);
    expect(both.name).toBe('RAIN');
    expect(complete(both)).toBe(true);
    expect(both.sets.map(g => g.set.species)).toEqual(TEAM.map(s => s[0]));
    const other = withReading(both, 'stats', 'SUN', OTHER, tab('stats'), 3000);
    expect(other.moves).toBeUndefined();
    expect(other.name).toBe('SUN');
  });

  it('the same name by its pixels: whatever it reads as, but not another name read alike', () => {
    const was = {name: 'RAIN', print: PRINT, moves: tab('moves')};
    // A name in another alphabet reads as different nonsense each time.
    expect(sameTeam({...was, name: 'x#q7'}, 'stats', 'k&zz', AGAIN, tab('stats'))).toBe(true);
    // The same six, a team named alike (another version of it): not the same.
    expect(sameTeam(was, 'stats', 'RAIN 2', OTHER, tab('stats'))).toBe(false);
    // Without prints, by the names as read.
    expect(sameTeam({...was, print: []}, 'stats', 'RAIN', [], tab('stats'))).toBe(true);
    expect(sameTeam({...was, print: []}, 'stats', 'SNOW', [], tab('stats'))).toBe(false);
  });

  it('the same six: one card whose marks read differently is still them, two are another team', () => {
    const was = {name: 'RAIN', print: PRINT, moves: tab('moves')};
    const oneOff = tab('stats').map((c, k) => (k === 2 ? {...c, types: [mark('Fire'), mark()] as [TypeMark, TypeMark]} : c));
    expect(sameTeam(was, 'stats', 'RAIN', AGAIN, oneOff)).toBe(true);
    const twoOff = oneOff.map((c, k) => (k === 4 ? {...c, gender: 'F' as const} : c));
    expect(sameTeam(was, 'stats', 'RAIN', AGAIN, twoOff)).toBe(false);
    // Five read (one not seen): not the same six.
    expect(sameTeam(was, 'stats', 'RAIN', AGAIN, tab('stats').slice(0, 5))).toBe(false);
  });

  it('another version of a team, its name not changed (5 Dec): a tab read again showing otherwise is another team', () => {
    const both = withReading(withReading(null, 'moves', 'RAIN', PRINT, tab('moves'), 1), 'stats', 'RAIN', PRINT, tab('stats'), 2);
    // Flipped back to, read the same (a number misread on a card, even): still this team, both tabs kept.
    expect(withReading(both, 'moves', 'RAIN', AGAIN, tab('moves'), 3).stats).toBe(both.stats);
    const misread = tab('stats').map((c, k) => (k === 1 ? {...c, stats: c.stats!.map((v, i) => (i === 2 ? 21 : v))} : c));
    expect(withReading(both, 'stats', 'RAIN', AGAIN, misread, 4).moves).toBe(both.moves);
    // The arrows to another version named the same, the same six: other Stat Points, or a move changed. Its other tab
    // is still to read, not this one's kept.
    const points = TEAM.map((s, k): Spec => (k === 0 ? [s[0], s[1], s[2], s[3], s[4], s[5], [32, 0, 24, 0, 10, 0]] : s));
    const statsOther = withReading(both, 'stats', 'RAIN', AGAIN, tab('stats', points), 5);
    expect(statsOther.moves).toBeUndefined();
    expect(complete(statsOther)).toBe(false);
    const move = TEAM.map((s, k): Spec => (k === 5 ? [s[0], s[1], s[2], s[3], ['Draco Meteor', 'Psychic', 'Calm Mind', 'Protect'], s[5], s[6]] : s));
    expect(withReading(both, 'moves', 'RAIN', AGAIN, tab('moves', move), 6).stats).toBeUndefined();
  });

  it('saved as a new team, never over a saved one of its name (5 Dec); every reading offered but the one just saved', () => {
    const gt = withReading(withReading(null, 'moves', 'RAIN', PRINT, tab('moves'), 1), 'stats', 'RAIN', PRINT, tab('stats'), 2);
    const old = useStore.getState().saveTeam({name: 'RAIN', paste: '', sets: []});
    expect(wasSaved(gt, lastSavedGameTeam(), useStore.getState().teams)).toBe(false);
    const id = saveGameTeam(gt);
    const teams = useStore.getState().teams;
    expect(id).not.toBe(old);
    expect(teams.find(t => t.id === old)?.sets).toEqual([]);
    expect(teams.find(t => t.id === id)).toMatchObject({name: 'RAIN', sets: parseTeam(pasteOf(gt))});
    expect(wasSaved(gt, lastSavedGameTeam(), teams)).toBe(true);
    // Read again (its tabs flipped through, or a version of it named the same): offered again, to save as another.
    expect(wasSaved(withReading(gt, 'moves', 'RAIN', AGAIN, tab('moves'), 3), lastSavedGameTeam(), teams)).toBe(false);
    // Deleted: offered again.
    useStore.getState().deleteTeam(id);
    expect(wasSaved(gt, lastSavedGameTeam(), useStore.getState().teams)).toBe(false);
  });

  it('opened to check as a new team, never in a saved one', () => {
    const gt = withReading(null, 'moves', 'RAIN', PRINT, tab('moves'), 1);
    useStore.getState().saveTeam({name: 'RAIN', paste: '', sets: []});
    reviewGameTeam(gt);
    expect(useStore.getState().view).toEqual({page: 'teams'});
  });
});
