import {calcStat} from '@smogon/calc';
import {describe, expect, it} from 'vitest';
import type {DetailsCard} from '../screen/details';
import type {TypeMark, TypeName} from '../screen/preview';
import {getGen, natureMods, STAT_IDS, toID} from './dex';
import {closest, fitStats, setFromCards, setsFromDetails} from './teamFromGame';

const gen = getGen(0);

type RGB = [number, number, number];
/** The game's type symbols' colours (as in preview.test.ts). */
const TYPE_COLOUR: Record<TypeName, RGB> = {
  Normal: [160, 159, 158], Fire: [230, 40, 41], Water: [41, 128, 239], Electric: [250, 192, 2], Grass: [63, 161, 41],
  Ice: [79, 211, 243], Fighting: [225, 145, 60], Poison: [140, 63, 197], Ground: [142, 81, 33], Flying: [129, 185, 239],
  Psychic: [238, 64, 119], Bug: [146, 163, 60], Rock: [187, 186, 158], Ghost: [112, 76, 110], Dragon: [82, 96, 214],
  Dark: [78, 64, 64], Steel: [116, 160, 177], Fairy: [225, 131, 224],
};
/** A type's place showing its symbol, or (none) just the card's strip. */
const mark = (t?: string): TypeMark => (t ? {rgb: TYPE_COLOUR[t as TypeName], white: 0.3} : {rgb: [120, 100, 200], white: 0});

interface Spec {
  species: string;
  gender: 'M' | 'F' | 'N';
  ability: string;
  item: string;
  moves: string[];
  nature: string;
  sp: number[];
  /** As the card shows it, if not the species' name (a nickname), and how surely it read. */
  name?: string;
  conf?: number;
}

/** A set's two cards, as the game shows them and the reader reads them. */
function cardsOf(spec: Spec): {moves: DetailsCard; stats: DetailsCard} {
  const sp = gen.species.get(toID(spec.species))!;
  const shown = {name: spec.name ?? spec.species, nameConf: spec.conf ?? 0.95, gender: spec.gender, types: [mark(sp.types[0]), mark(sp.types[1])] as [TypeMark, TypeMark]};
  const [up, down] = natureMods(gen, spec.nature);
  return {
    moves: {...shown, ability: spec.ability, item: spec.item, moves: spec.moves},
    stats: {
      ...shown,
      stats: STAT_IDS.map((stat, i) => calcStat(gen, stat, sp.baseStats[stat], 31, spec.sp[i], 50, spec.nature)),
      sp: [...spec.sp],
      up: up ? STAT_IDS.indexOf(up) : null,
      down: down ? STAT_IDS.indexOf(down) : null,
    },
  };
}

const TEAM: Spec[] = [
  {species: 'Incineroar', gender: 'M', ability: 'Intimidate', item: 'Sitrus Berry', moves: ['Fake Out', 'Flare Blitz', 'Parting Shot', 'Throat Chop'], nature: 'Careful', sp: [32, 0, 10, 0, 24, 0]},
  {species: 'Garchomp', gender: 'F', ability: 'Rough Skin', item: 'Choice Scarf', moves: ['Earthquake', 'Dragon Claw', 'Rock Slide', 'Stomping Tantrum'], nature: 'Jolly', sp: [2, 32, 0, 0, 0, 32]},
  {species: 'Gholdengo', gender: 'N', ability: 'Good as Gold', item: 'Choice Specs', moves: ['Make It Rain', 'Shadow Ball', 'Nasty Plot', 'Protect'], nature: 'Modest', sp: [32, 0, 0, 32, 2, 0]},
  {species: 'Charizard', gender: 'M', ability: 'Solar Power', item: 'Charizardite Y', moves: ['Heat Wave', 'Solar Beam', 'Air Slash', 'Protect'], nature: 'Timid', sp: [0, 0, 2, 32, 0, 32]},
  // Nicknamed in another alphabet: the recogniser reads nonsense, unsurely.
  {species: 'Whimsicott', gender: 'F', ability: 'Prankster', item: 'Focus Sash', moves: ['Tailwind', 'Moonblast', 'Encore', 'Protect'], nature: 'Timid', sp: [32, 0, 2, 0, 0, 32], name: 'J7#9', conf: 0.4},
  {species: 'Kingambit', gender: 'M', ability: 'Defiant', item: 'Black Glasses', moves: ['Kowtow Cleave', 'Sucker Punch', 'Iron Head', 'Protect'], nature: 'Adamant', sp: [32, 32, 0, 0, 2, 0]},
];

describe('a team read off the game', () => {
  it('both tabs: each set whole, with nothing to check', () => {
    const cards = TEAM.map(cardsOf);
    const sets = setsFromDetails(gen, cards.map(c => c.moves), cards.map(c => c.stats));
    expect(sets.map(g => g.unsure)).toEqual(TEAM.map(() => []));
    for (const [k, spec] of TEAM.entries()) {
      const {set} = sets[k];
      expect(set).toMatchObject({species: spec.species, ability: spec.ability, item: spec.item, nature: spec.nature, evs: spec.sp, level: 50});
      expect(set.gender).toBe(spec.gender === 'N' ? undefined : spec.gender);
      expect([...set.moves].sort()).toEqual([...spec.moves].sort());
      // A nickname only when it read surely, in the recogniser's alphabet.
      expect(set.nickname).toBeUndefined();
    }
  });

  it('one tab only: what it shows, and that the other is still to read', () => {
    const {moves, stats} = cardsOf(TEAM[0]);
    const fromMoves = setFromCards(gen, moves);
    expect(fromMoves.set).toMatchObject({species: 'Incineroar', ability: 'Intimidate', item: 'Sitrus Berry'});
    expect(fromMoves.set.nature).toBeUndefined();
    expect(fromMoves.unsure).toEqual(['Stats not read yet']);
    const fromStats = setFromCards(gen, undefined, stats);
    expect(fromStats.set).toMatchObject({species: 'Incineroar', nature: 'Careful', evs: TEAM[0].sp});
    expect(fromStats.unsure).toEqual(['Moves & More not read yet']);
  });

  it('a Stat Point misread, or not read: set from the number shown', () => {
    const {moves, stats} = cardsOf(TEAM[1]);
    const misread = {...stats, sp: [2, 22, null, 0, 0, 32]};
    const fit = fitStats(gen, 'Garchomp', misread);
    expect(fit).toEqual({nature: 'Jolly', sp: [2, 32, 0, 0, 0, 32], fixed: 2});
    expect(setFromCards(gen, moves, misread)).toMatchObject({set: {species: 'Garchomp', evs: [2, 32, 0, 0, 0, 32]}, unsure: []});
  });

  it('a number misread to one no Stat Points give (a 1 missed: 121 read as 21, 5 Dec): its Stat Points as read stand', () => {
    const {moves, stats} = cardsOf(TEAM[0]);
    const def = stats.stats![2]!;
    expect(def).toBeGreaterThanOrEqual(100);
    const misread = {...stats, stats: stats.stats!.map((v, i) => (i === 2 ? Number(String(def).slice(1)) : v))};
    expect(fitStats(gen, 'Incineroar', misread)).toEqual({nature: 'Careful', sp: [32, 0, 10, 0, 24, 0], fixed: 1});
    expect(setFromCards(gen, moves, misread)).toMatchObject({set: {species: 'Incineroar', nature: 'Careful', evs: [32, 0, 10, 0, 24, 0]}, unsure: []});
    // Its Stat Points not read either: nothing says it.
    expect(fitStats(gen, 'Incineroar', {...misread, sp: misread.sp!.map((v, i) => (i === 2 ? null : v))})).toBeNull();
    // Two such numbers: not this nature or Pokémon after all.
    const twice = {...misread, stats: misread.stats.map((v, i) => (i === 4 ? Number(String(v).slice(1)) : v))};
    expect(fitStats(gen, 'Incineroar', twice)).toBeNull();
    expect(setFromCards(gen, moves, twice).unsure).toContain('Its stats didn’t add up: Stat Points and nature not set');
  });

  it('a nature that changes nothing is Serious; stats no nature gives are said', () => {
    const {stats} = cardsOf({...TEAM[0], nature: 'Hardy'});
    expect(fitStats(gen, 'Incineroar', stats)?.nature).toBe('Serious');
    const {moves} = cardsOf(TEAM[0]);
    const odd = {...stats, stats: stats.stats!.map(v => v! + 40)};
    expect(setFromCards(gen, moves, odd).unsure).toContain('Its stats didn’t add up: Stat Points and nature not set');
  });

  it('Latias, not Latios, by her gender mark (nicknamed: the name says neither)', () => {
    const {moves, stats} = cardsOf({
      species: 'Latias', gender: 'F', ability: 'Levitate', item: 'Leftovers', moves: ['Draco Meteor', 'Psychic', 'Recover', 'Protect'], nature: 'Timid',
      sp: [32, 0, 0, 2, 0, 32], name: 'Rk#2', conf: 0.3,
    });
    expect(setFromCards(gen, moves).set.species).toBe('Latias');
    expect(setFromCards(gen, moves, stats)).toMatchObject({set: {species: 'Latias', gender: 'F'}, unsure: []});
  });

  it("a nickname read surely is kept; the item's Mega Stone says whose it is", () => {
    const {moves, stats} = cardsOf({...TEAM[3], name: 'Blaze', conf: 0.97});
    const {set} = setFromCards(gen, moves, stats);
    expect(set).toMatchObject({species: 'Charizard', nickname: 'Blaze', item: 'Charizardite Y'});
  });

  it('names matched however they read, if alike enough', () => {
    expect(closest('Fake 0ut', ['Fake Out', 'Fake Tears'])?.name).toBe('Fake Out');
    expect(closest('', ['Fake Out'])).toBeNull();
    expect(closest('zzzz', ['Fake Out'])).toBeNull();
  });
});
