import {afterEach, describe, expect, it, vi} from 'vitest';
import {OTHER, parseCSV, parseFeed, parsePaste, pasteIds} from '../../scripts/build-teams.mjs';
import {getGen} from './dex';
import type {FormatData} from './format';
import {loadPublished, looseKey, previewOf, publishedFor, type PublishedTeam} from './published';

const gen = getGen(0);
// Team preview's names and the formes behind them, as the format lists them.
const fmt = {
  preview: {
    Charizard: ['Charizard-Mega-Y', 'Charizard-Mega-X', 'Charizard'],
    Incineroar: ['Incineroar'], Kingambit: ['Kingambit'], Sneasler: ['Sneasler'], Whimsicott: ['Whimsicott'], Amoonguss: ['Amoonguss'],
  },
} as unknown as FormatData;
const SIX = ['Whimsicott', 'Charizard', 'Kingambit', 'Amoonguss', 'Incineroar', 'Sneasler'];
const team = (at: number, species: string[], source: PublishedTeam['source'] = 'list'): PublishedTeam => ({
  source, at, n: 1, sets: species.map(s => ({species: s, moves: []})),
});

describe('published teams: which are this six\'s', () => {
  it('a six\'s key for the server is its base species, sorted', () => {
    const key = 'amoonguss-charizard-incineroar-kingambit-sneasler-whimsicott';
    expect(looseKey(gen, SIX)).toBe(key);
    expect(looseKey(gen, ['Charizard-Mega-Y', 'Sneasler', 'Incineroar', 'Kingambit', 'Amoonguss', 'Whimsicott'])).toBe(key);
  });

  it('a forme goes by its team preview name', () => {
    expect(previewOf(fmt, 'Charizard-Mega-Y')).toBe('Charizard');
    expect(previewOf(fmt, 'Charizard')).toBe('Charizard');
    expect(previewOf(fmt, 'Incineroar')).toBe('Incineroar');
    expect(previewOf(fmt, 'Pikachu')).toBe('Pikachu');
  });

  it('exactly this six, in any order, public before the battle, the newest first', () => {
    const a = team(1, ['Charizard', 'Incineroar', 'Kingambit', 'Sneasler', 'Whimsicott', 'Amoonguss']);
    const b = team(3, ['Amoonguss', 'Whimsicott', 'Sneasler', 'Kingambit', 'Incineroar', 'Charizard-Mega-X'], 'paste');
    const five = team(2, ['Charizard', 'Incineroar', 'Kingambit', 'Sneasler', 'Whimsicott', 'Pikachu']);
    const later = team(5, ['Charizard', 'Incineroar', 'Kingambit', 'Sneasler', 'Whimsicott', 'Amoonguss']);
    expect(publishedFor(fmt, SIX, [a, b, five, later], 4)).toEqual([b, a]);
    expect(publishedFor(fmt, SIX.slice(0, 5), [a, b])).toEqual([]);
    expect(publishedFor(fmt, [...SIX.slice(0, 5), ''], [a, b])).toEqual([]);
  });
});

describe('published teams: asking the server', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('asks for its six\'s key and takes the teams it answers', async () => {
    const teams = [team(1, SIX)];
    const fetch = vi.fn(async () => new Response(JSON.stringify({built: 1, teams}), {headers: {'Content-Type': 'application/json'}}));
    vi.stubGlobal('fetch', fetch);
    expect(await loadPublished(gen, SIX)).toEqual(teams);
    expect(String((fetch.mock.calls[0] as unknown[])[0])).toContain('teams/Doubles.json?six=amoonguss-charizard-incineroar-kingambit-sneasler-whimsicott');
  });

  it('none from a host without them (its page in their place) or none answering', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<!doctype html>', {headers: {'Content-Type': 'text/html'}})));
    expect(await loadPublished(gen, SIX)).toEqual([]);
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('offline');
    }));
    expect(await loadPublished(gen, SIX)).toEqual([]);
  });
});

describe('published teams: reading the sources (scripts/build-teams.mjs)', () => {
  it('CSV: quoted commas, doubled quotes and line breaks', () => {
    expect(parseCSV('a,"b,c","d ""e""",\r\n"x\ny",z\n')).toEqual([['a', 'b,c', 'd "e"', ''], ['x\ny', 'z']]);
  });

  it('paste links, each once', () => {
    expect(pasteIds('see https://pokepast.es/ABCDEF1234567890 and pokepast.es/abcdef1234567890/json, pokepast.es/0011223344556677'))
      .toEqual(['abcdef1234567890', '0011223344556677']);
  });

  it('a paste\'s sets: "EVs" are stat points in Champions, unless they can\'t be', () => {
    const sets = parsePaste(`Blaze (Charizard) (F) @ Charizardite Y
Ability: Blaze
Level: 50
EVs: 2 HP / 32 SpA / 32 Spe
Timid Nature
- Heat Wave
- Solar Beam
- Weather Ball
- Protect

Incineroar @ Sitrus Berry
Ability: Intimidate
EVs: 252 HP / 4 Atk / 252 SpD
Careful Nature
- Fake Out
- Flare Blitz
- Parting Shot
- Knock Off
`);
    expect(sets).toHaveLength(2);
    expect(sets[0]).toMatchObject({species: 'Charizard', item: 'Charizardite Y', ability: 'Blaze', nature: 'Timid', sp: [2, 0, 0, 32, 0, 32]});
    expect(sets[0].moves).toEqual(['Heat Wave', 'Solar Beam', 'Weather Ball', 'Protect']);
    expect(sets[1].sp).toBeUndefined();
    expect(sets[1]).toMatchObject({species: 'Incineroar', nature: 'Careful'});
  });

  it('a team video feed: each video\'s time, title and the pastes it links', () => {
    const feed = `<?xml version="1.0"?><feed><title>A channel</title>
<entry><id>yt:video:aaaaaaaaaaa</id><yt:videoId>aaaaaaaaaaa</yt:videoId><title>This team &amp; its Mega are BROKEN</title>
<published>2026-12-05T17:00:00+00:00</published><media:group><media:title>x</media:title>
<media:description>Paste: https://pokepast.es/0123456789abcdef
Replica ID: XXXXXXXXXX</media:description></media:group></entry>
<entry><id>yt:video:bbbbbbbbbbb</id><yt:videoId>bbbbbbbbbbb</yt:videoId><title>News</title>
<published>2026-12-02T09:00:00+00:00</published><media:group><media:description>No team today.</media:description></media:group></entry>
</feed>`;
    expect(parseFeed(feed)).toEqual([
      {id: 'aaaaaaaaaaa', at: Date.UTC(2026, 11, 5, 17), title: 'This team & its Mega are BROKEN', pastes: ['0123456789abcdef']},
      {id: 'bbbbbbbbbbb', at: Date.UTC(2026, 11, 2, 9), title: 'News', pastes: []},
    ]);
  });

  it('tournaments of another regulation or kind, by their names', () => {
    for (const name of ['Reg M-B #5', 'VGC UU Regulation M-C', 'Pre-Vegas Reg MC #2', 'Hydra REG M-C', 'Weekly Singles Cup', 'These are the best teams (Reg MC)']) {
      expect(OTHER.test(name), name).toBe(true);
    }
    for (const name of ['REG M-D Open', 'My Weekly', 'Champions Cup #3', 'Reg M-D', 'M-D Monday', 'Los Mejores Equipos de la Regulación M-D']) {
      expect(OTHER.test(name), name).toBe(false);
    }
  });
});
