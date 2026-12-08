import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {getGen} from '../../data/dex';
import type {FormatInfo} from '../../data/format';
import {fuse, type Structure} from '../../data/fuse';
import type {OfficialEntry, OfficialSnapshot} from '../../data/official';
import {parseTeam} from '../../data/paste';
import {createBattle} from '../../engine/battle';
import {computeBeliefs} from '../../engine/posterior';
import {watchFor, type Look} from './watch';

const gen = getGen(0);
const data = (f: string) => JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../public/data', f), 'utf8'));
const info = (data('formats.json').formats as FormatInfo[]).find(f => f.id === 'champions-doubles')!;

/** An in-game Battle Data listing, shaped as the game's (shares like M-D's in December 2026, rounded). */
function entry(position: number, moves: [string, number][], abilities: [string, number][], items: [string, number][], nature = 'Modest'): OfficialEntry {
  const ranked = (xs: [string, number][]) => xs.map(([n, p], i) => [n, p, i + 1] as [string, number, number]);
  return {
    position, move: ranked(moves), ability: ranked(abilities), held_item: ranked(items),
    stat_alignment: [[nature, 100, nature === 'Modest' ? 'Sp. Atk' : 'Attack', nature === 'Modest' ? 'Attack' : 'Sp. Atk', 1]],
    stat_points: [[100, 32, 0, 2, 32, 0, 0, 1]], teammate: [],
  };
}
const SNAPSHOT: OfficialSnapshot = {
  season: 'M9', date: '07_12_2026', format: 'Doubles',
  pokemon: {
    'Rillaboom': entry(1, [['Fake Out', 95], ['Grassy Glide', 90], ['Wood Hammer', 70], ['U-turn', 60], ['High Horsepower', 40]], [['Grassy Surge', 100]], [['Assault Vest', 60], ['Miracle Seed', 40]], 'Adamant'),
    'Sneasler': entry(3, [['Fake Out', 90], ['Close Combat', 90], ['Dire Claw', 85], ['Protect', 80]], [['Unburden', 93], ['Poison Touch', 7]], [['Grassy Seed', 55], ['White Herb', 25], ['Focus Sash', 20]], 'Adamant'),
    'Farigiraf': entry(14, [['Trick Room', 95.5], ['Helping Hand', 68.6], ['Psychic', 65.1], ['Protect', 57.2], ['Thunderbolt', 21.3], ['Hyper Voice', 14.4], ['Imprison', 12.1], ['Wide Guard', 6]], [['Armor Tail', 99.1], ['Sap Sipper', 0.6], ['Cud Chew', 0.3]], [['Sitrus Berry', 77.6], ['Colbur Berry', 10.1], ['Leftovers', 12.3]]),
    'Gholdengo': entry(16, [['Make It Rain', 95], ['Shadow Ball', 85], ['Protect', 60], ['Trick', 40], ['Nasty Plot', 30]], [['Good as Gold', 100]], [['Choice Scarf', 40], ['Life Orb', 30], ['Sitrus Berry', 30]]),
    'Dondozo': entry(19, [['Order Up', 88.3], ['Protect', 84.6], ['Wave Crash', 81.6], ['Earthquake', 74.9], ['Body Press', 14.2]], [['Unaware', 83.2], ['Oblivious', 15.9], ['Water Veil', 0.9]], [['Leftovers', 80.4], ['Assault Vest', 7.7], ['Sitrus Berry', 11.9]], 'Adamant'),
    'Gengar': entry(37, [['Shadow Ball', 95.6], ['Protect', 95.4], ['Sludge Bomb', 85.2], ['Perish Song', 58], ['Disable', 18.7], ['Icy Wind', 14.1]], [['Cursed Body', 100]], [['Gengarite', 93.5], ['Focus Sash', 6.5]], 'Timid'),
    'Camerupt': entry(45, [['Earth Power', 98.2], ['Protect', 92.9], ['Heat Wave', 86.4], ['Ancient Power', 83.2], ['Eruption', 24.6]], [['Solid Rock', 91.8], ['Magma Armor', 4.4], ['Anger Point', 3.8]], [['Cameruptite', 97.7], ['Life Orb', 2.3]]),
    'Flamigo': entry(47, [['Close Combat', 97.4], ['Brave Bird', 57], ['Wide Guard', 37.1], ['Throat Chop', 36], ['Dual Wingbeat', 33.9], ['Detect', 29.9], ['Feint', 15.2], ['Protect', 20.5]], [['Scrappy', 53.5], ['Costar', 46.4], ['Tangled Feet', 0.1]], [['Focus Sash', 35.6], ['Choice Scarf', 24], ['Sitrus Berry', 13], ['Life Orb', 10.5], ['White Herb', 16.9]], 'Adamant'),
    'Mimikyu': entry(88, [['Play Rough', 84.2], ['Trick Room', 71.3], ['Shadow Sneak', 57.6], ['Shadow Claw', 31.2], ['Will-O-Wisp', 26.4], ['Swords Dance', 25.5]], [['Disguise', 100]], [['Life Orb', 44.7], ['Mental Herb', 13.5], ['Sitrus Berry', 41.8]], 'Adamant'),
    'Talonflame': entry(95, [['Brave Bird', 96], ['Tailwind', 90], ['Flare Blitz', 62], ['Protect', 55], ['Will-O-Wisp', 20]], [['Gale Wings', 99.4], ['Flame Body', 0.6]], [['Sharp Beak', 50], ['Focus Sash', 50]], 'Adamant'),
  },
};
const fmt = fuse(info, data('structure-doubles.json') as Structure, SNAPSHOT);

const TEAM = parseTeam(`Kingambit @ Black Glasses
Ability: Defiant
- Kowtow Cleave
- Sucker Punch

Charizard @ Charizardite Y
Ability: Blaze
- Heat Wave
- Air Slash

Indeedee-F @ Sitrus Berry
Ability: Psychic Surge
- Expanding Force
- Follow Me

Pelipper @ Sitrus Berry
Ability: Drizzle
- Hurricane
- Weather Ball`);

/** Their six as the battle opens: what's believed of each (nothing seen yet), and what to watch for. */
function watching(six: string[], edit?: (looks: Look[]) => void) {
  const looks = computeBeliefs(fmt, createBattle(fmt, TEAM, six, 'watch')).mons as unknown as Look[];
  edit?.(looks);
  return watchFor(gen, fmt, six, looks);
}
const attacks = (w: ReturnType<typeof watchFor>) => w.priority.map(x => [x.name, x.attacks.map(a => a.move)]);

describe('what to watch for in their six: priority attacks, Trick Room, Wide Guard (7 Dec: no gimmicks)', () => {
  it('their priority attacks, team preview order, each with its bracket; status moves that go first are no attacks', () => {
    const w = watching(['Rillaboom', 'Farigiraf', 'Sneasler', 'Mimikyu', 'Gholdengo', 'Flamigo']);
    expect(attacks(w)).toEqual([
      ['Rillaboom', ['Fake Out', 'Grassy Glide']],
      ['Sneasler', ['Fake Out']],
      ['Mimikyu', ['Shadow Sneak']],
      // Feint (+2) on 15% of its sets; Wide Guard and Detect go first, but hit nothing.
      ['Flamigo', ['Feint']],
    ]);
    const [fakeOut, glide] = w.priority[0].attacks;
    expect(fakeOut).toMatchObject({pr: 3, seen: false});
    expect(fakeOut.p).toBeGreaterThan(0.9);
    expect(glide).toMatchObject({pr: 1, when: 'in Grassy Terrain'});
  });

  it("a Gale Wings Pokémon's Flying moves, as often as both: the move and the ability", () => {
    const w = watching(['Talonflame', 'Farigiraf', 'Gholdengo', 'Dondozo', 'Gengar', 'Camerupt']);
    expect(attacks(w)).toEqual([['Talonflame', ['Brave Bird']]]);
    expect(w.priority[0].attacks[0]).toMatchObject({pr: 1, when: 'Gale Wings, at full HP'});
    // Its ability seen to be Flame Body: no priority Brave Bird.
    const flameBody = watching(['Talonflame', 'Farigiraf', 'Gholdengo', 'Dondozo', 'Gengar', 'Camerupt'], looks => {
      looks[0].abilities = looks[0].abilities.map(a => ({...a, p: a.name === 'Flame Body' ? 1 : 0, certain: a.name === 'Flame Body'}));
    });
    expect(flameBody.priority).toEqual([]);
  });

  it('seen once used; a priority attack on few of its sets is listed only then', () => {
    const w = watching(['Rillaboom', 'Farigiraf', 'Sneasler', 'Mimikyu', 'Gholdengo', 'Dondozo'], looks => {
      looks[3].moves = looks[3].moves.map(m => (m.name === 'Shadow Sneak' ? {...m, p: 1, revealed: true} : m));
      looks[4].moves.push({name: 'Sucker Punch', p: 0.05, prior: 0});
    });
    expect(w.priority.find(x => x.name === 'Mimikyu')!.attacks[0]).toMatchObject({move: 'Shadow Sneak', p: 1, seen: true});
    expect(w.priority.some(x => x.name === 'Gholdengo')).toBe(false);
  });

  it('Trick Room: every setter, the odd ones marked; on a slow six, the ones that can learn it', () => {
    const w = watching(['Rillaboom', 'Farigiraf', 'Sneasler', 'Mimikyu', 'Gholdengo', 'Flamigo']);
    // Mimikyu, used by few, sets it on 71% of its sets.
    expect(w.trickRoom.map(s => [s.name, s.odd])).toEqual([['Farigiraf', false], ['Mimikyu', true]]);
    expect(w.trickRoom[0].p).toBeGreaterThan(0.9);
    expect(w.couldTrickRoom).toEqual([]);
    // Dondozo and Mega Camerupt want it, so Gengar, which can learn it, is named too.
    const slow = watching(['Gengar', 'Dondozo', 'Flamigo', 'Camerupt', 'Mimikyu', 'Sneasler']);
    expect(slow.trickRoom.map(s => s.name)).toEqual(['Mimikyu']);
    expect(slow.couldTrickRoom.map(s => s.name)).toEqual(['Gengar']);
  });

  it('Wide Guard from a tenth of its sets, or once seen', () => {
    const w = watching(['Rillaboom', 'Farigiraf', 'Sneasler', 'Mimikyu', 'Gholdengo', 'Flamigo']);
    // Farigiraf's 6% isn't listed; Flamigo's 37% is.
    expect(w.wideGuard.map(g => g.name)).toEqual(['Flamigo']);
    const seen = watching(['Rillaboom', 'Farigiraf', 'Sneasler', 'Mimikyu', 'Gholdengo', 'Flamigo'], looks => {
      looks[1].moves = looks[1].moves.map(m => (m.name === 'Wide Guard' ? {...m, p: 1, revealed: true} : m));
    });
    expect(seen.wideGuard.map(g => [g.name, g.seen])).toEqual([['Farigiraf', true], ['Flamigo', false]]);
  });

  it("once their four are in, the two they didn't bring are left out (their names blanked)", () => {
    const six = ['Rillaboom', 'Farigiraf', 'Sneasler', 'Mimikyu', 'Gholdengo', 'Flamigo'];
    const looks = computeBeliefs(fmt, createBattle(fmt, TEAM, six, 'watch')).mons as unknown as Look[];
    const w = watchFor(gen, fmt, six.map((n, k) => (k === 1 || k === 5 ? '' : n)), looks);
    expect(attacks(w).map(([n]) => n)).toEqual(['Rillaboom', 'Sneasler', 'Mimikyu']);
    expect(w.trickRoom.map(s => s.name)).toEqual(['Mimikyu']);
    expect(w.wideGuard).toEqual([]);
  });
});
