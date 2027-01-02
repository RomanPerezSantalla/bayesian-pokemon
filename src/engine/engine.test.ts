import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {calculate} from '@smogon/calc';
import {getGen, natureMods, STAT_IDS, STAT_LABELS} from '../data/dex';
import type {FormatData, FormatInfo} from '../data/format';
import {fuse, type Structure} from '../data/fuse';
import type {OfficialEntry, OfficialSnapshot} from '../data/official';
import {parseTeam} from '../data/paste';
import type {PublishedSet, PublishedTeam} from '../data/published';
import {createBattle, emptyField, uid} from './battle';
import {damageDistribution, fractionalPriority, makeField, makeMove, makePokemon, runCalc} from './calc';
import {displayPct, mySpec, orderConsistency} from './likelihood';
import {buildMoveModel, inclusion, itemFactors, movesLogLik} from './moveset';
import {computeBeliefs, PUBLISHED_ITEM, PUBLISHED_SETS, publishedWeight, SAME_SETS, type DistEntry} from './posterior';
import {predictionSnapshot} from './predict';
import {applyAction, applyCheck, applyEndTurn, applySwitch, type StateCtx} from './state';
import type {ActionEvent, Battle, CheckEvent, MonRef, RevealEvent, SideID} from './types';
import {
  canMoveAction, choiceLockedMove, endTurn, everyoneMoved, logAction, logSwitch, moveAction, setOrdered, stillToMove,
  turnActions, undo, type ActionDraft,
} from '../ui/battle/actions';
import {valueComplete} from '../ui/battle/Keypad';
import {Narrator, type NarratorIO} from '../ui/battle/narration/narrator';
import {parseNarration} from '../ui/battle/narration/parse';
import {matchAt, numberAt, norm, squash} from '../ui/battle/narration/text';
import type {MonSummary} from './worker';
import {nextToMove} from '../ui/battle/order';
import type {InferResult} from './worker';
import {dmgRange, effText, hitVerdict, speedVerdict} from '../ui/battle/verdict';

const data = (f: string) => JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../public/data', f), 'utf8'));
const index = data('formats.json').formats as FormatInfo[];
const info = index.find(f => f.id === 'champions-doubles')!;
const structure = data('structure-doubles.json') as Structure;

/**
 * An "official-style" snapshot synthesised from the Showdown structure data, so the
 * fusion code runs exactly as it does against the live in-game Battle Data.
 */
function officialFrom(s: Structure, previews: string[]): OfficialSnapshot {
  const gen = getGen(0);
  const pokemon: Record<string, OfficialEntry> = {};
  previews.forEach((p, i) => {
    const formes = s.preview[p];
    const W = formes.reduce((t, f) => t + s.species[f].weight, 0);
    const agg = (get: (f: string) => [string, number][], skipMega = false) => {
      const m = new Map<string, number>();
      for (const f of formes) {
        if (skipMega && /-Mega/.test(f) && formes.some(g => !/-Mega/.test(g))) continue;
        for (const [n, q] of get(f)) m.set(n, (m.get(n) ?? 0) + (q * s.species[f].weight) / W);
      }
      return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
    };
    const spreads = new Map<string, number>();
    const natures = new Map<string, number>();
    for (const f of formes) {
      for (const [n, sp, q] of s.species[f].spreads) {
        const w = (q * s.species[f].weight) / W;
        spreads.set(sp.join('/'), (spreads.get(sp.join('/')) ?? 0) + w);
        natures.set(n, (natures.get(n) ?? 0) + w);
      }
    }
    const label = (id?: string) => (id ? STAT_LABELS[id as keyof typeof STAT_LABELS] : '');
    pokemon[p] = {
      position: i + 1,
      move: agg(f => s.species[f].moves).map(([n, q], r) => [n, q * 100, r + 1]),
      held_item: agg(f => s.species[f].items).map(([n, q], r) => [n, q * 100, r + 1]),
      ability: agg(f => s.species[f].abilities, true).map(([n, q], r) => [n, q * 100, r + 1]),
      stat_alignment: [...natures.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
        .map(([n, q], r) => {
          const [up, down] = natureMods(gen, n);
          return [n, q * 100, label(up), label(down), r + 1];
        }),
      stat_points: [...spreads.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
        .map(([sp, q], r) => [q * 100, ...sp.split('/').map(Number), r + 1]),
      teammate: [],
    };
  });
  return {season: 'T', date: '01_01_2026', format: 'Doubles', pokemon};
}

const PREVIEWS = ['Garchomp', 'Incineroar', 'Charizard', 'Sneasler', 'Kingambit', 'Whimsicott', 'Venusaur', 'Sinistcha'];
const fmt: FormatData = fuse(info, structure, officialFrom(structure, PREVIEWS));
const gen = getGen(fmt.gen);

const MY_TEAM = parseTeam(`
Incineroar @ Sitrus Berry
Ability: Intimidate
EVs: 32 HP / 10 Def / 24 SpD
Careful Nature
- Fake Out
- Flare Blitz
- Parting Shot
- Throat Chop

Sneasler @ Focus Sash
Ability: Unburden
EVs: 2 HP / 32 Atk / 32 Spe
Jolly Nature
- Fake Out
- Close Combat
- Dire Claw
- Protect
`);

const opp = (slot: number): MonRef => ({side: 'opp', slot});
const me = (slot: number): MonRef => ({side: 'me', slot});

function battleVs(preview: string[]): Battle {
  const b = createBattle(fmt, MY_TEAM, preview, 'test');
  b.live.active = {me: [0, 1], opp: [0, 1]};
  return b;
}

function action(b: Battle, turn: number, actor: MonRef, move: string, hits: ActionEvent['hits'] = [], extra: Partial<ActionEvent> = {}): ActionEvent {
  return {
    kind: 'action', id: uid(), turn, actor, move, hits, targets: hits.length || 1, helpingHand: false,
    actorTriggers: [], before: structuredClone(b.live), ordered: true, ...extra,
  };
}

const find = (list: DistEntry[], name: string) => list.find(e => e.name === name);
const p = (list: DistEntry[], name: string) => find(list, name)?.p ?? 0;
const pr = (list: DistEntry[], name: string) => find(list, name)?.prior ?? 0;

describe('data fusion', () => {
  it('splits a previewed species into Mega formes by the stones it holds', () => {
    expect(fmt.preview.Charizard).toContain('Charizard-Mega-Y');
    expect(fmt.species['Charizard-Mega-Y'].items).toEqual([['Charizardite Y', 1]]);
    expect(fmt.species['Charizard-Mega-Y'].weight).toBeGreaterThan(fmt.species.Charizard.weight);
  });

  it('pairs official spreads with sensible stat alignments', () => {
    for (const [nature, sp] of fmt.species.Garchomp.spreads) {
      const [up, down] = natureMods(gen, nature);
      // Nobody lowers a stat they maxed.
      if (down) expect(sp[STAT_IDS.indexOf(down)]).toBeLessThan(32);
      void up;
    }
  });
});

describe('move-set model', () => {
  it('fits inclusion probabilities to usage stats', () => {
    const moves = structure.species.Incineroar.moves;
    const model = buildMoveModel(moves, () => false);
    const inc = inclusion(model.w, model.k);
    for (const [name, pi] of moves.slice(0, 6)) expect(inc[model.names.indexOf(name)]).toBeCloseTo(pi, 2);
  });

  it('keeps prior move marginals equal to usage stats after item rules', () => {
    const g = computeBeliefs(fmt, battleVs(['Garchomp', 'Kingambit'])).mons[0]!;
    const protect = fmt.species.Garchomp.moves.find(([n]) => n === 'Protect')![1];
    expect(pr(g.moves, 'Protect')).toBeCloseTo(protect, 1);
  });

  it('makes Protect impossible on Assault Vest', () => {
    const model = buildMoveModel([['Protect', 0.6], ['Earthquake', 0.8]], m => m === 'Protect');
    const protect = model.names.indexOf('Protect');
    expect(movesLogLik(model, [protect], [], itemFactors(model, 'Assault Vest'))).toBe(-Infinity);
  });
});

describe('certainty from logic', () => {
  it('outspeeding a 189-speed Sneasler with no modifiers means Choice Scarf, 100%', () => {
    const b = battleVs(['Garchomp', 'Incineroar']);
    b.events.push(action(b, 1, opp(0), 'Rock Slide'));
    b.events.push(action(b, 1, me(1), 'Close Combat'));
    const g = computeBeliefs(fmt, b).mons[0]!;
    expect(p(g.items, 'Choice Scarf')).toBe(1);
    expect(find(g.items, 'Choice Scarf')?.certain).toBe(true);
  });

  it('Mega Evolving reveals the Mega Stone', () => {
    const b = battleVs(['Charizard', 'Venusaur']);
    b.events.push({kind: 'reveal', id: uid(), turn: 1, mon: opp(0), what: 'forme', value: 'Charizard-Mega-Y', negate: false});
    const c = computeBeliefs(fmt, b).mons[0]!;
    expect(find(c.items, 'Charizardite Y')?.certain).toBe(true);
    expect(find(c.formes, 'Charizard-Mega-Y')?.certain).toBe(true);
  });

  it('Mega Evolving, X or Y not said: a Mega, both still open, the base forme out', () => {
    const b = battleVs(['Charizard', 'Venusaur']);
    b.events.push({kind: 'reveal', id: uid(), turn: 1, mon: opp(0), what: 'forme', value: 'Charizard-Mega', negate: false});
    const c = computeBeliefs(fmt, b).mons[0]!;
    expect(p(c.formes, 'Charizard')).toBe(0);
    // X is rare on the ladder (about 2% of these Megas): rare, not ruled out, and Y not taken as known.
    expect(p(c.formes, 'Charizard-Mega-X')).toBeGreaterThan(0.005);
    expect(find(c.formes, 'Charizard-Mega-Y')?.certain).toBeFalsy();
    expect(p(c.formes, 'Charizard-Mega-X') + p(c.formes, 'Charizard-Mega-Y')).toBeCloseTo(1, 6);
  });

  it('being poisoned by Close Combat means Poison Touch', () => {
    const b = battleVs(['Sneasler', 'Incineroar']);
    const max = b.live.mons.me0.hp;
    b.events.push(action(b, 1, opp(0), 'Close Combat', [
      {target: me(0), hpBefore: max, hpAfter: 0, fainted: true, crit: false, triggers: [], status: 'psn'},
    ]));
    const s = computeBeliefs(fmt, b).mons[0]!;
    expect(find(s.abilities, 'Poison Touch')?.certain).toBe(true);
  });

  it('two different moves without switching out rule out Choice Scarf exactly', () => {
    const b = battleVs(['Garchomp', 'Incineroar']);
    b.events.push(action(b, 1, opp(0), 'Rock Slide'));
    b.events.push(action(b, 2, opp(0), 'Dragon Claw'));
    const g = computeBeliefs(fmt, b).mons[0]!;
    expect(pr(g.items, 'Choice Scarf')).toBeGreaterThan(0.1);
    expect(p(g.items, 'Choice Scarf')).toBe(0);
  });

  it('applies Item Clause across the team', () => {
    const b = battleVs(['Incineroar', 'Garchomp']);
    const before = computeBeliefs(fmt, b).mons[1]!;
    const reveal: RevealEvent = {kind: 'reveal', id: uid(), turn: 1, mon: opp(0), what: 'item', value: 'Sitrus Berry', negate: false};
    b.events.push(reveal);
    const after = computeBeliefs(fmt, b).mons[1]!;
    expect(p(before.items, 'Sitrus Berry')).toBeGreaterThan(0.01);
    expect(p(after.items, 'Sitrus Berry')).toBe(0);
  });

  it('a hit to half HP with a Sitrus message pins the Sitrus Berry', () => {
    const b = battleVs(['Incineroar', 'Garchomp']);
    b.events.push(action(b, 1, me(1), 'Dire Claw', [
      {target: opp(0), hpBefore: 75, hpAfter: 45, fainted: false, crit: false, triggers: ['sitrus']},
    ]));
    const inc = computeBeliefs(fmt, b).mons[0]!;
    expect(find(inc.items, 'Sitrus Berry')?.certain).toBe(true);
  });

  it("an item its partner's move set off is pinned too (7 Dec: a Weakness Policy set off by its partner's Rock Tomb)", () => {
    const b = battleVs(['Incineroar', 'Garchomp']);
    b.events.push(action(b, 1, opp(1), 'Earthquake', [
      {target: opp(0), hpBefore: 100, hpAfter: 78, fainted: false, crit: false, triggers: ['wp']},
    ]));
    const inc = computeBeliefs(fmt, b).mons[0]!;
    expect(find(inc.items, 'Weakness Policy')?.certain).toBe(true);
  });
});

describe('met before: an earlier battle against the same six (8 Dec)', () => {
  // Last time their Garchomp showed a Life Orb and two moves; this time it's in another slot.
  const then = () => {
    const b = battleVs(['Garchomp', 'Incineroar']);
    b.events.push({kind: 'reveal', id: uid(), turn: 1, mon: opp(0), what: 'item', value: 'Life Orb', negate: false});
    b.events.push(action(b, 1, opp(0), 'Rock Slide'));
    b.events.push(action(b, 2, opp(0), 'Stomping Tantrum'));
    return b;
  };

  it('what it showed then is as likely as the same sets are (SAME_SETS), not known', () => {
    const now = battleVs(['Incineroar', 'Garchomp']);
    const plain = computeBeliefs(fmt, now).mons[1]!;
    const g = computeBeliefs(fmt, now, [then()]).mons[1]!;
    const lo = p(plain.items, 'Life Orb');
    // (Item Clause moves it a little: their Incineroar is that much less likely to hold one.)
    expect(Math.abs(p(g.items, 'Life Orb') - (SAME_SETS + (1 - SAME_SETS) * lo))).toBeLessThan(0.02);
    expect(find(g.items, 'Life Orb')?.certain).toBeFalsy();
    expect(g.facts.items).toEqual([]);
    expect(g.moves.find(m => m.name === 'Stomping Tantrum')!.p).toBeGreaterThan(SAME_SETS);
    expect(plain.moves.find(m => m.name === 'Stomping Tantrum')!.p).toBeLessThan(SAME_SETS);
  });

  it('what it shows now wins, with nothing set aside', () => {
    const now = battleVs(['Incineroar', 'Garchomp']);
    now.events.push({kind: 'reveal', id: uid(), turn: 1, mon: opp(1), what: 'item', value: 'Choice Scarf', negate: false});
    const res = computeBeliefs(fmt, now, [then()]);
    expect(p(res.mons[1]!.items, 'Choice Scarf')).toBe(1);
    expect(res.notes.filter(n => n.kind === 'conflict')).toEqual([]);
  });

  it('one that showed nothing then is as it would be (but for Item Clause)', () => {
    const now = battleVs(['Incineroar', 'Garchomp']);
    const was = computeBeliefs(fmt, now).mons[0]!.abilities;
    computeBeliefs(fmt, now, [then()]).mons[0]!.abilities.forEach((x, i) => expect(x.p).toBeCloseTo(was[i].p, 9));
  });
});

describe('published teams of their six (8 Dec)', () => {
  // A made-up team: its Kingambit with a Focus Sash (a tenth of them in the data) and stat points nobody else gives it.
  const SP = [10, 32, 4, 0, 0, 20];
  const team = (source: PublishedTeam['source'], kingambit: Partial<PublishedSet> = {}): PublishedTeam => ({
    source, at: 0, n: 1,
    sets: [
      {species: 'Kingambit', item: 'Focus Sash', ability: 'Defiant', nature: 'Adamant', ...(source === 'paste' ? {sp: SP} : {}),
        moves: ['Kowtow Cleave', 'Sucker Punch', 'Iron Head', 'Swords Dance'], ...kingambit},
      {species: 'Charizard', item: 'Charizardite X', ability: 'Blaze', nature: 'Jolly', moves: ['Flare Blitz', 'Dragon Claw', 'Dragon Dance', 'Protect']},
    ],
  });
  const vs = () => battleVs(['Charizard', 'Kingambit']);
  const kingambit = (b: Battle, published: PublishedTeam[] = []) => computeBeliefs(fmt, b, [], published).mons[1]!;
  const used = (b: Battle, move: string) => {
    b.events.push(action(b, 1, opp(1), move));
    return b;
  };

  it('a paste\'s set is as likely as a paste is (PUBLISHED_SETS), not known; its item a little less (PUBLISHED_ITEM)', () => {
    const w = PUBLISHED_SETS.paste;
    const plain = kingambit(vs());
    const g = kingambit(vs(), [team('paste')]);
    expect(Math.abs(p(g.items, 'Focus Sash') - (w * PUBLISHED_ITEM.kept + (1 - w) * p(plain.items, 'Focus Sash')))).toBeLessThan(0.02);
    expect(find(g.items, 'Focus Sash')?.certain).toBeFalsy();
    // Its stat points, which the data never gives it, and its moves.
    const spread = g.spreads.find(s => s.nature === 'Adamant' && s.evs.join() === SP.join());
    expect(spread?.p ?? 0).toBeGreaterThan(w - 0.02);
    expect(plain.spreads.some(s => s.evs.join() === SP.join())).toBe(false);
    expect(g.moves.find(m => m.name === 'Swords Dance')!.p).toBeGreaterThan(w);
    expect(plain.moves.find(m => m.name === 'Swords Dance')!.p).toBeLessThan(w);
  });

  it('a Mega Stone in its set is that Mega, as likely', () => {
    const w = PUBLISHED_SETS.paste;
    const plain = computeBeliefs(fmt, vs()).mons[0]!;
    const g = computeBeliefs(fmt, vs(), [], [team('paste')]).mons[0]!;
    expect(Math.abs(p(g.formes, 'Charizard-Mega-X') - (w + (1 - w) * p(plain.formes, 'Charizard-Mega-X')))).toBeLessThan(0.02);
  });

  it('tournament lists count for less than a paste, and with both, the lists after the paste', () => {
    expect(PUBLISHED_SETS.list).toBeLessThan(PUBLISHED_SETS.paste);
    const both = publishedWeight({paste: true, list: true});
    expect(both.paste).toBe(PUBLISHED_SETS.paste);
    expect(both.list).toBeCloseTo((1 - PUBLISHED_SETS.paste) * PUBLISHED_SETS.list, 12);
    const w = PUBLISHED_SETS.list;
    const plain = kingambit(vs());
    const g = kingambit(vs(), [team('list')]);
    expect(Math.abs(p(g.items, 'Focus Sash') - (w + (1 - w) * p(plain.items, 'Focus Sash')))).toBeLessThan(0.02);
  });

  it("a name the game doesn't have (a typo, another language) is as if the list hadn't told it; one written loosely is that one", () => {
    const odd = kingambit(vs(), [team('list', {item: 'Occhialineri', moves: ['Kowtow Cleave', 'Sucker Punch', 'Iron Head', 'Danza Spada']})]);
    expect(odd.items.some(i => i.name === 'Occhialineri')).toBe(false);
    expect(odd.moves.some(m => m.name === 'Danza Spada')).toBe(false);
    expect(p(odd.items, 'Focus Sash')).toBeLessThan(PUBLISHED_SETS.list);
    // Not in its data: possible now, by its own name.
    const loose = kingambit(vs(), [team('list', {item: 'rocky helmet'})]);
    expect(p(loose.items, 'Rocky Helmet')).toBeGreaterThan(PUBLISHED_SETS.list - 0.02);
  });

  it('a move of its set makes that set likelier; one it hasn\'t rules it out', () => {
    const before = p(kingambit(vs(), [team('paste')]).items, 'Focus Sash');
    const iron = kingambit(used(vs(), 'Iron Head'), [team('paste')]);
    expect(p(iron.items, 'Focus Sash')).toBeGreaterThan(before + 0.03);
    expect(iron.moves.find(m => m.name === 'Swords Dance')!.p).toBeGreaterThan(before);
    // Low Kick isn't in it: as if nothing were published.
    const plain = kingambit(used(vs(), 'Low Kick'));
    const kick = kingambit(used(vs(), 'Low Kick'), [team('paste')]);
    expect(Math.abs(p(kick.items, 'Focus Sash') - p(plain.items, 'Focus Sash'))).toBeLessThan(0.005);
    expect(Math.abs(kick.moves.find(m => m.name === 'Swords Dance')!.p - plain.moves.find(m => m.name === 'Swords Dance')!.p)).toBeLessThan(0.005);
  });

  it('what it shows now wins, with nothing set aside', () => {
    const b = vs();
    b.events.push({kind: 'reveal', id: uid(), turn: 1, mon: opp(1), what: 'item', value: 'Black Glasses', negate: false});
    const res = computeBeliefs(fmt, b, [], [team('paste')]);
    expect(p(res.mons[1]!.items, 'Black Glasses')).toBe(1);
    expect(res.notes.filter(n => n.kind === 'conflict')).toEqual([]);
  });

  it("a paste's stat points and its item apart: another item shown leaves it the paste's stat points as likely as they were with it", () => {
    // 14 Dec: a Heatran's damage fit a paste's stat points, and the paste's Leftovers went with them, at 99.8% with no
    // Leftovers at a turn's end nor a rise in its box. One with the stat points holds the item PUBLISHED_ITEM.kept of the
    // time, another as the data has them the rest: so its item shown otherwise keeps (1 - kept) of that set's share.
    const w = PUBLISHED_SETS.paste;
    const kept = PUBLISHED_ITEM.kept;
    const sash = p(kingambit(vs()).items, 'Focus Sash');
    const b = vs();
    b.events.push({kind: 'reveal', id: uid(), turn: 1, mon: opp(1), what: 'item', value: 'Black Glasses', negate: false});
    const g = kingambit(b, [team('paste')]);
    const ours = g.spreads.filter(s => s.nature === 'Adamant' && s.evs.join() === SP.join()).reduce((a, s) => a + s.p, 0);
    const set = (w * (1 - kept)) / (1 - sash);
    expect(Math.abs(ours - set / (set + 1 - w))).toBeLessThan(0.03);
    expect(ours).toBeGreaterThan(0.1);
    // Not so a list, which gives no stat points: its item is all of it.
    const list = kingambit(b, [team('list')]);
    expect(p(list.items, 'Black Glasses')).toBe(1);
  });

  it('a set for another of theirs changes nothing of this one (but for Item Clause)', () => {
    const other = team('paste');
    other.sets = other.sets.filter(s => s.species !== 'Kingambit');
    const was = kingambit(vs()).abilities;
    kingambit(vs(), [other]).abilities.forEach((x, i) => expect(x.p).toBeCloseTo(was[i].p, 9));
  });
});

describe('items that depend on the team', () => {
  // In-game Battle Data as it stood in season M6 (25 Sep 2026), by hand: Sneasler's seeds need a
  // terrain, set by Indeedee-F (Psychic Surge) or Rillaboom (Grassy Surge); Excadrill runs Focus Sash.
  const entry = (position: number, items: [string, number][], abilities: [string, number][], moves: [string, number][], teammates: string[]): OfficialEntry => ({
    position,
    move: moves.map(([n, q], r) => [n, q, r + 1]),
    held_item: items.map(([n, q], r) => [n, q, r + 1]),
    ability: abilities.map(([n, q], r) => [n, q, r + 1]),
    stat_alignment: [['Jolly', 60, 'Speed', 'Sp. Atk', 1], ['Adamant', 40, 'Attack', 'Sp. Atk', 2]],
    stat_points: [[60, 2, 32, 0, 0, 0, 32, 1]],
    teammate: teammates.map((n, r) => [n, r + 1]),
  });
  const base = officialFrom(structure, ['Milotic', 'Kingambit', 'Incineroar', 'Garchomp', 'Tyranitar']);
  const seedFmt = fuse(info, structure, {...base, pokemon: {
    ...base.pokemon,
    Sneasler: entry(2, [['White Herb', 29.3], ['Psychic Seed', 26.8], ['Grassy Seed', 25.9], ['Focus Sash', 13.8], ['Normal Gem', 1],
      ['Life Orb', 0.9], ['Electric Seed', 0.5], ['Iron Ball', 0.4]], [['Unburden', 99]], [['Close Combat', 99.3], ['Dire Claw', 92.4],
      ['Protect', 64], ['Fake Out', 56.5]], ['Rillaboom', 'Salamence', 'Kingambit', 'Indeedee-F', 'Incineroar']),
    'Indeedee-F': entry(20, [['Psychic Seed', 23.2], ['Choice Scarf', 40], ['Focus Sash', 20]], [['Psychic Surge', 99.8]],
      [['Expanding Force', 98], ['Follow Me', 70], ['Protect', 60], ['Trick Room', 40]], ['Sneasler', 'Salamence']),
    Rillaboom: entry(10, [['Miracle Seed', 56.8], ['Assault Vest', 20], ['Grassy Seed', 5.3]], [['Grassy Surge', 99.9]],
      [['Grassy Glide', 95], ['Wood Hammer', 80], ['Fake Out', 90], ['High Horsepower', 60]], ['Sneasler', 'Kingambit']),
    Excadrill: entry(28, [['Focus Sash', 85.1], ['Life Orb', 9.8], ['Excadrite', 1], ['Choice Scarf', 1]], [['Mold Breaker', 60], ['Sand Rush', 40]],
      [['Iron Head', 98.7], ['Protect', 96.7], ['Rock Slide', 88.7], ['High Horsepower', 85.1]], ['Tyranitar', 'Salamence', 'Sneasler']),
  }});
  const sneasler = (team: string[]) => {
    const b = createBattle(seedFmt, MY_TEAM, ['Sneasler', ...team], 'seeds');
    return computeBeliefs(seedFmt, b).mons[0]!.items;
  };
  const prior = (list: DistEntry[], name: string) => list.find(e => e.name === name)?.prior ?? 0;

  it('a seed goes with its terrain’s setter: Psychic Seed beside Indeedee-F, Grassy Seed beside Rillaboom', () => {
    const indeedee = sneasler(['Indeedee-F', 'Milotic', 'Kingambit', 'Incineroar', 'Garchomp']);
    expect(prior(indeedee, 'Psychic Seed')).toBeGreaterThan(0.5);
    expect(prior(indeedee, 'Grassy Seed')).toBeLessThan(0.03);
    const rilla = sneasler(['Rillaboom', 'Milotic', 'Kingambit', 'Incineroar', 'Garchomp']);
    expect(prior(rilla, 'Grassy Seed')).toBeGreaterThan(0.35);
    expect(prior(rilla, 'Psychic Seed')).toBeLessThan(0.03);
  });

  it('no setter on the team: next to no seeds, the rest shared as usual', () => {
    const none = sneasler(['Tyranitar', 'Milotic', 'Kingambit', 'Incineroar', 'Garchomp']);
    expect(prior(none, 'Psychic Seed') + prior(none, 'Grassy Seed')).toBeLessThan(0.05);
    expect(prior(none, 'White Herb')).toBeGreaterThan(prior(none, 'Focus Sash'));
    expect(prior(none, 'White Herb') + prior(none, 'Focus Sash')).toBeGreaterThan(0.8);
  });

  it('with Excadrill, which holds the Focus Sash, Sneasler almost never does (Item Clause)', () => {
    const alone = sneasler(['Indeedee-F', 'Milotic', 'Kingambit', 'Incineroar', 'Garchomp']);
    const withExca = sneasler(['Indeedee-F', 'Excadrill', 'Kingambit', 'Incineroar', 'Garchomp']);
    expect(prior(withExca, 'Focus Sash')).toBeLessThan(0.03);
    expect(prior(withExca, 'Focus Sash')).toBeLessThan(prior(alone, 'Focus Sash') / 2);
  });
});

describe('abilities', () => {
  const check = (mon: MonRef, context: CheckEvent['context'], seen: string | null): CheckEvent => ({
    kind: 'check', id: uid(), turn: 1, mon, context, about: 'x', seen, seenKind: 'ability', mega: false, itemGone: false,
  });

  it('keeps the pre-Mega ability separate from the Mega ability', () => {
    const b = battleVs(['Charizard', 'Venusaur']);
    b.events.push(check(opp(0), 'entry', null));
    b.events.push({kind: 'reveal', id: uid(), turn: 1, mon: opp(0), what: 'ability', value: 'Solar Power', negate: false});
    b.events.push({kind: 'reveal', id: uid(), turn: 1, mon: opp(0), what: 'forme', value: 'Charizard-Mega-Y', negate: false});
    const c = computeBeliefs(fmt, b).mons[0]!;
    // Showing Solar Power before evolving says nothing against Mega Y…
    expect(find(c.formes, 'Charizard-Mega-Y')?.certain).toBe(true);
    // …it's the ability it came in with, while the Mega's own is fixed.
    expect(find(c.abilities, 'Solar Power')?.certain).toBe(true);
    expect(c.megaAbilityOf['Charizard-Mega-Y']).toBe('Drought');
  });

  it('nothing shown on entry rules out abilities that always announce themselves', () => {
    const b = battleVs(['Sneasler', 'Incineroar']);
    const before = computeBeliefs(fmt, b).mons[0]!;
    b.events.push(check(opp(0), 'entry', null));
    const after = computeBeliefs(fmt, b).mons[0]!;
    expect(pr(before.abilities, 'Pressure')).toBeGreaterThan(0);
    expect(p(after.abilities, 'Pressure')).toBe(0);
  });

  it('an ability listed at 0.0% in the ranked data is rare, not ruled out', () => {
    const snap = {...officialFrom(structure, PREVIEWS), date: '02_01_2026'};
    snap.pokemon.Incineroar = {...snap.pokemon.Incineroar, ability: [['Intimidate', 100, 1], ['Blaze', 0, 2]]};
    const f0 = fuse(info, structure, snap);
    const c = computeBeliefs(f0, createBattle(f0, MY_TEAM, ['Incineroar', 'Garchomp'], 'test')).mons[0]!;
    expect(find(c.abilities, 'Intimidate')?.certain).toBeFalsy();
    expect(p(c.abilities, 'Blaze')).toBeGreaterThan(0.001);
  });

  it('never applies an opponent ability from usage odds alone, only once certain', () => {
    const b = battleVs(['Incineroar', 'Garchomp']);
    b.live.active = {me: [0, 1], opp: [null, 1]};
    const withAbility = (p: number): StateCtx => ({fmt, gen, battle: b, oppAbility: () => ({name: 'Intimidate', p}), oppItem: () => undefined});
    expect(applySwitch(withAbility(0.998), b.live, 'opp', 0, 0).mons.me0.boosts.atk ?? 0).toBe(0);
    expect(applySwitch(withAbility(1), b.live, 'opp', 0, 0).mons.me0.boosts.atk).toBe(-1);
  });

  it('a stat-dropping move with no Defiant banner rules Defiant out', () => {
    const run = (reaction: string | null) => {
      const b = battleVs(['Kingambit', 'Incineroar']);
      b.events.push(action(b, 1, me(1), 'Icy Wind', [
        {target: opp(0), hpBefore: 100, hpAfter: 100, fainted: false, crit: false, triggers: [], noEffect: false, reaction},
      ]));
      // Only the reaction is being tested: drop the damage reading.
      (b.events[0] as ActionEvent).hits[0].hpAfter = 95;
      return computeBeliefs(fmt, b).mons[0]!;
    };
    expect(p(run(null).abilities, 'Defiant')).toBe(0);
    expect(find(run('Defiant').abilities, 'Defiant')?.certain).toBe(true);
  });

  it('a Defiant banner after Intimidate pins the ability and nets +1 Atk', () => {
    const b = battleVs(['Kingambit', 'Incineroar']);
    b.live.mons.opp0.boosts = {atk: -1};
    const ev = check(opp(0), 'intimidate', 'Defiant');
    b.events.push(ev);
    const k = computeBeliefs(fmt, b).mons[0]!;
    expect(find(k.abilities, 'Defiant')?.certain).toBe(true);
    const ctx: StateCtx = {fmt, gen, battle: b, oppAbility: () => undefined, oppItem: () => undefined};
    expect(applyCheck(ctx, b.live, ev).mons.opp0.boosts.atk).toBe(1);
  });
});

describe('HP% on screen', () => {
  it('uses the game rule: rounded down, never 0% while alive, 100% only when full', () => {
    expect(displayPct(1, 200)).toBe(1);
    expect(displayPct(3, 200)).toBe(1);
    expect(displayPct(101, 200)).toBe(50);
    expect(displayPct(199, 200)).toBe(99);
    expect(displayPct(200, 200)).toBe(100);
    expect(displayPct(0, 200)).toBe(0);
  });

  it('an exact reading keeps the truth and narrows bulk more than an eyeballed one', () => {
    const [nature, evs] = structure.species.Incineroar.spreads[0];
    const truth = makePokemon(gen, {species: 'Incineroar', level: 50, nature, evs, item: 'Sitrus Berry', ability: 'Intimidate'});
    const res = calculate(gen, makePokemon(gen, mySpec(gen, fmt, MY_TEAM[1])), truth, makeMove(gen, 'Dire Claw'),
      makeField('doubles', emptyField(), 'me'));
    const rolls = [...(res.damage as number[])].sort((x, y) => x - y);
    const max = truth.maxHP();
    const shown = displayPct(max - rolls[8], max);
    const run = (hpMode: 'game' | 'bar') => {
      const b = battleVs(['Incineroar', 'Garchomp']);
      b.settings = {hpMode, tolerance: 4};
      b.events.push(action(b, 1, me(1), 'Dire Claw', [
        {target: opp(0), hpBefore: 100, hpAfter: shown, fainted: false, crit: false, triggers: []},
      ]));
      return computeBeliefs(fmt, b);
    };
    const exact = run('game');
    const eyeballed = run('bar');
    expect(exact.notes.some(n => n.kind === 'conflict')).toBe(false);
    const truthMass = (r: typeof exact) => r.mons[0]!.spreads
      .filter(x => x.nature === nature && x.evs.join('/') === evs.join('/')).reduce((a, x) => a + x.p, 0);
    expect(truthMass(exact)).toBeGreaterThan(0);
    const hpValues = (r: typeof exact) => r.mons[0]!.stats.find(x => x.stat === 'hp')!.values.filter(([, q]) => q > 0.001).length;
    const defSpread = (r: typeof exact) => {
      const d = r.mons[0]!.stats.find(x => x.stat === 'def')!;
      return d.hi - d.lo;
    };
    expect(hpValues(exact) + defSpread(exact)).toBeLessThan(hpValues(eyeballed) + defSpread(eyeballed));
  });
});

describe('inference', () => {
  it('converges on the true attacking stat and item from damage', () => {
    const b = battleVs(['Garchomp', 'Incineroar']);
    const truth = makePokemon(gen, {species: 'Garchomp', level: 50, nature: 'Adamant', evs: [2, 32, 0, 0, 0, 32], item: 'Life Orb', ability: 'Rough Skin'});
    const def = makePokemon(gen, mySpec(gen, fmt, MY_TEAM[0]), b.live.mons.me0);
    const res = calculate(gen, truth, def, makeMove(gen, 'Dragon Claw'), makeField('doubles', b.live.field, 'opp'));
    const rolls = [...damageDistribution(res.damage).keys()].sort((x, y) => x - y);
    const max = def.maxHP();
    const hit = (roll: number) => ({target: me(0), hpBefore: max, hpAfter: max - roll, fainted: false, crit: false, triggers: []});
    b.events.push(action(b, 1, opp(0), 'Dragon Claw', [hit(rolls[rolls.length - 1])], {actorTriggers: ['lifeorb']}));
    b.events.push(action(b, 2, opp(0), 'Dragon Claw', [hit(rolls[0])], {actorTriggers: ['lifeorb']}));
    const g = computeBeliefs(fmt, b).mons[0]!;
    expect(find(g.items, 'Life Orb')?.certain).toBe(true);
    expect(g.stats.find(s => s.stat === 'atk')!.mode).toBe(truth.rawStats.atk);
  });

  it('sets aside an impossible observation instead of wiping beliefs', () => {
    const b = battleVs(['Incineroar', 'Garchomp']);
    // Close Combat from Sneasler can't leave Incineroar at 99%.
    b.events.push(action(b, 1, me(1), 'Close Combat', [
      {target: opp(0), hpBefore: 100, hpAfter: 99, fainted: false, crit: false, triggers: []},
    ]));
    const res = computeBeliefs(fmt, b);
    expect(res.notes.some(n => n.kind === 'conflict' && n.slot === 0)).toBe(true);
    // The damage reading is set aside; beliefs stay spread out rather than collapsing.
    const hp = res.mons[0]!.stats.find(s => s.stat === 'hp')!;
    const base = computeBeliefs(fmt, battleVs(['Incineroar', 'Garchomp'])).mons[0]!.stats.find(s => s.stat === 'hp')!;
    expect(hp.mode).toBe(base.mode);
    expect(res.mons[0]!.items.filter(e => e.p > 0).length).toBeGreaterThan(3);
  });

  it('uses turn order between two opponents', () => {
    const b = battleVs(['Garchomp', 'Charizard']);
    b.events.push({kind: 'reveal', id: uid(), turn: 1, mon: opp(1), what: 'forme', value: 'Charizard-Mega-Y', negate: false});
    b.live.mons.opp1.mega = true;
    b.events.push(action(b, 1, opp(1), 'Heat Wave'));
    b.events.push(action(b, 1, opp(0), 'Dragon Claw'));
    const res = computeBeliefs(fmt, b);
    const spe = res.mons[0]!.stats.find(s => s.stat === 'spe')!;
    const fast = (s: typeof spe) => s.values.filter(([v]) => v >= 168).reduce((a, [, q]) => a + q, 0);
    const before = computeBeliefs(fmt, battleVs(['Garchomp', 'Charizard'])).mons[0]!.stats.find(s => s.stat === 'spe')!;
    expect(fast(before)).toBeGreaterThan(0.2);
    expect(fast(spe)).toBe(0);
  });
});

describe('turn order', () => {
  const ctxOf = (b: Battle): StateCtx => ({fmt, gen, battle: b, oppAbility: () => undefined, oppItem: () => undefined});
  const draft = (actor: MonRef, move: string, hits: ActionEvent['hits'] = [], extra: Partial<ActionDraft> = {}): ActionDraft => ({
    actor, move, hits, targets: hits.length || 1, helpingHand: false, actorTriggers: [], ordered: true, ...extra,
  });
  const log = (b: Battle, d: ActionDraft) => logAction(ctxOf(b), b, d);
  const hit = (target: MonRef, hpBefore: number, hpAfter: number) => ({target, hpBefore, hpAfter, fainted: hpAfter <= 0, crit: false, triggers: []});

  it('a Pokémon that came in this turn moving means a new turn began', () => {
    let b = battleVs(['Garchomp', 'Kingambit', 'Incineroar']);
    b = logSwitch(ctxOf(b), b, 'opp', 1, 2);
    b = log(b, draft(opp(0), 'Dragon Claw'));
    expect(b.turn).toBe(1);
    // Incineroar used this turn to come in, so its move is next turn's.
    b = log(b, draft(opp(2), 'Fake Out'));
    expect(b.turn).toBe(2);
    expect(turnActions(b, 1).map(a => a.move)).toEqual(['Dragon Claw']);
    expect(turnActions(b, 2).map(a => a.move)).toEqual(['Fake Out']);
  });

  it('a replacement for a fainted Pokémon, sent in before anyone moved, moves that turn', () => {
    let b = battleVs(['Garchomp', 'Kingambit', 'Incineroar']);
    b = log(b, draft(me(1), 'Close Combat', [hit(opp(0), 100, 0)]));
    b = endTurn(ctxOf(b), b);
    b = logSwitch(ctxOf(b), b, 'opp', 0, 2);
    b = log(b, draft(opp(2), 'Fake Out'));
    expect(b.turn).toBe(2);
    expect(turnActions(b, 2).map(a => a.move)).toEqual(['Fake Out']);
  });

  it('lights up End turn once everyone has moved (a Fake Out flinch counts)', () => {
    let b = battleVs(['Garchomp', 'Kingambit']);
    b = log(b, draft(me(0), 'Fake Out', [hit(opp(0), 100, 90)]));
    b = log(b, draft(opp(1), 'Kowtow Cleave'));
    expect(everyoneMoved(b)).toBe(false);
    b = log(b, draft(me(1), 'Close Combat'));
    expect(everyoneMoved(b)).toBe(true);
  });

  it('fixing the order flips what Speed says', () => {
    let b = battleVs(['Garchomp', 'Incineroar']);
    b = log(b, draft(opp(0), 'Rock Slide'));
    b = log(b, draft(me(1), 'Close Combat'));
    expect(p(computeBeliefs(fmt, b).mons[0]!.items, 'Choice Scarf')).toBe(1);
    const cc = b.events[b.events.length - 1].id;
    expect(canMoveAction(b, cc, 1).ok).toBe(false);
    b = moveAction(ctxOf(b), b, cc, -1);
    expect(turnActions(b).map(a => a.move)).toEqual(['Close Combat', 'Rock Slide']);
    // Sneasler (189) went first: only a Scarf on a minus-Speed Garchomp (164 at most) stays possible.
    expect(p(computeBeliefs(fmt, b).mons[0]!.items, 'Choice Scarf')).toBeLessThan(0.05);
  });

  it('re-runs swapped moves so each sees the field as it was, and undo stays exact', () => {
    let b = battleVs(['Whimsicott', 'Garchomp']);
    b = log(b, draft(me(1), 'Close Combat'));
    b = log(b, draft(opp(0), 'Tailwind'));
    b = moveAction(ctxOf(b), b, b.events[b.events.length - 1].id, -1);
    const [first, second] = turnActions(b);
    expect(first.move).toBe('Tailwind');
    expect(first.before.field.opp.tailwind).toBe(false);
    expect(second.before.field.opp.tailwind).toBe(true);
    expect(b.live.field.opp.tailwind).toBe(true);
    expect(undo(b).live.field.opp.tailwind).toBe(true);
    expect(undo(undo(b)).live.field.opp.tailwind).toBe(false);
  });

  it('won\'t swap two moves that both changed the same HP', () => {
    let b = battleVs(['Garchomp', 'Kingambit']);
    b = log(b, draft(opp(0), 'Dragon Claw', [hit(me(0), 202, 150)]));
    b = log(b, draft(opp(1), 'Kowtow Cleave', [hit(me(0), 150, 90)]));
    expect(canMoveAction(b, b.events[b.events.length - 1].id, -1).ok).toBe(false);
  });

  it('"order unsure" keeps a move out of the Speed inference', () => {
    let b = battleVs(['Garchomp', 'Incineroar']);
    b = log(b, draft(opp(0), 'Rock Slide'));
    b = log(b, draft(me(1), 'Close Combat'));
    b = setOrdered(b, turnActions(b)[0].id, false);
    const g = computeBeliefs(fmt, b).mons[0]!;
    expect(p(g.items, 'Choice Scarf')).toBeGreaterThan(0);
    expect(p(g.items, 'Choice Scarf')).toBeLessThan(0.9);
  });

  it('Quick Claw explains a slow Pokémon moving first, and pins the item', () => {
    let b = battleVs(['Kingambit', 'Garchomp']);
    b = log(b, draft(opp(0), 'Kowtow Cleave', [], {quick: 'Quick Claw'}));
    b = log(b, draft(me(1), 'Close Combat'));
    const res = computeBeliefs(fmt, b);
    expect(find(res.mons[0]!.items, 'Quick Claw')?.certain).toBe(true);
    expect(res.notes.some(n => n.kind === 'conflict')).toBe(false);
  });

  it('knows who still has to move, likeliest next first', () => {
    let b = battleVs(['Garchomp', 'Kingambit']);
    // Speeds: my Sneasler 189, Garchomp ~150, my Incineroar 80, Kingambit ~50.
    const result = {
      matchups: {
        0: {speed: [{mySlot: 0, mySpeed: 80, pFaster: 1, pTie: 0}, {mySlot: 1, mySpeed: 189, pFaster: 0, pTie: 0}], profile: {dist: [[150, 1]], lo: 150, hi: 150, mode: 150}},
        1: {speed: [], profile: {dist: [[50, 1]], lo: 50, hi: 50, mode: 50}},
      },
    } as unknown as InferResult;
    expect(nextToMove(b, result)).toEqual([me(1), opp(0), me(0), opp(1)]);
    b = log(b, draft(me(1), 'Close Combat'));
    expect(nextToMove(b, result)[0]).toEqual(opp(0));
    b = log(b, draft(opp(0), 'Dragon Claw'));
    b = log(b, draft(me(0), 'Fake Out', [hit(opp(1), 100, 92)]));
    // Kingambit flinched: nobody is left.
    expect(stillToMove(b)).toEqual([]);
    expect(everyoneMoved(b)).toBe(true);
  });

  it('knows the move a Choice item locks it into, until it switches out', () => {
    let b = battleVs(['Garchomp', 'Kingambit', 'Incineroar']);
    expect(choiceLockedMove(b, opp(0), 'Choice Scarf')).toBeNull();
    b = log(b, draft(opp(0), 'Earthquake'));
    expect(choiceLockedMove(b, opp(0), 'Choice Scarf')).toBe('Earthquake');
    expect(choiceLockedMove(b, opp(0), 'Life Orb')).toBeNull();
    expect(choiceLockedMove(b, opp(0), undefined)).toBeNull();
    b = logSwitch(ctxOf(b), b, 'opp', 0, 2);
    b = logSwitch(ctxOf(b), b, 'opp', 0, 0);
    expect(choiceLockedMove(b, opp(0), 'Choice Scarf')).toBeNull();
  });

  it('a skipped HP reading teaches nothing wrong, and the next reading only resyncs', () => {
    let b = battleVs(['Garchomp', 'Incineroar']);
    const skipped = {target: me(0), hpBefore: 202, hpAfter: 202, fainted: false, crit: false, triggers: [], unread: true};
    b = log(b, draft(opp(0), 'Dragon Claw', [skipped]));
    expect(b.live.mons.me0.hpUnknown).toBe(true);
    const r1 = computeBeliefs(fmt, b);
    expect(r1.notes.some(n => n.kind === 'damage-dealt' || n.kind === 'conflict')).toBe(false);
    // (The same hit, read, is damage evidence.)
    const read = log(battleVs(['Garchomp', 'Incineroar']), draft(opp(0), 'Dragon Claw', [hit(me(0), 202, 150)]));
    expect(computeBeliefs(fmt, read).notes.some(n => n.kind === 'damage-dealt')).toBe(true);
    // Next turn it's read again: 130 is right whatever the unread hit did, but the damage isn't known.
    b = endTurn(ctxOf(b), b);
    b = log(b, draft(opp(0), 'Dragon Claw', [{...hit(me(0), 202, 130), beforeUnknown: true}]));
    expect(b.live.mons.me0.hp).toBe(130);
    expect(b.live.mons.me0.hpUnknown).toBe(false);
    const r2 = computeBeliefs(fmt, b);
    expect(r2.notes.some(n => n.kind === 'damage-dealt' || n.kind === 'conflict')).toBe(false);
  });

  it('a typed HP that cannot take another digit is complete', () => {
    expect(valueComplete('45', 100)).toBe(true);
    expect(valueComplete('10', 100)).toBe(false);
    expect(valueComplete('100', 100)).toBe(true);
    expect(valueComplete('20', 202)).toBe(false);
    expect(valueComplete('142', 202)).toBe(true);
    expect(valueComplete('', 100)).toBe(false);
  });

  it('Stall moves last in its bracket, even under Trick Room', () => {
    const stall: [number, number] = [fractionalPriority(gen, 'Foul Play', 'Stall', undefined, false), 200];
    const plain: [number, number] = [0, 50];
    expect(orderConsistency(plain, stall, false)).toBe(1);
    expect(orderConsistency(plain, stall, true)).toBe(1);
    expect(orderConsistency(stall, plain, true)).toBe(0);
  });

  it('a Mega Evolution counts from the start of the turn, whenever it was logged', () => {
    // A 160-Speed Sneasler: faster than any Mega Garchomp (158 max), not than every Garchomp (169).
    const team = parseTeam(`Sneasler @ Focus Sash
Ability: Unburden
EVs: 32 Atk / 20 Spe
Adamant Nature
- Close Combat
- Dire Claw
- Fake Out
- Protect`);
    const speedAfter = (megaFirst: boolean) => {
      const b = createBattle(fmt, team, ['Garchomp', 'Incineroar'], 'test');
      b.live.active = {me: [0, null], opp: [0, 1]};
      const mega = () => {
        b.events.push({kind: 'reveal', id: uid(), turn: 1, mon: opp(0), what: 'forme', value: 'Garchomp-Mega', negate: false});
        b.live.mons.opp0.mega = true;
      };
      if (megaFirst) mega();
      b.events.push(action(b, 1, me(0), 'Dire Claw'));
      if (!megaFirst) mega();
      b.events.push(action(b, 1, opp(0), 'Dragon Claw'));
      const spe = computeBeliefs(fmt, b).mons[0]!.stats.find(x => x.stat === 'spe')!;
      return [spe.lo, spe.mode, spe.hi];
    };
    expect(speedAfter(false)).toEqual(speedAfter(true));
  });
});

describe('predictions', () => {
  it('count a Mega as evolving this turn while its side still can', () => {
    const b = battleVs(['Charizard', 'Garchomp']);
    const c = computeBeliefs(fmt, b).mons[0]!;
    const {snap, mega} = predictionSnapshot(gen, b, b.live, c);
    expect(mega).toMatchObject({forme: expect.stringMatching(/^Charizard-Mega/), counted: true});
    expect(snap.mons.opp0.mega).toBe(true);
    expect(b.live.mons.opp0.mega).toBe(false);
    // One Mega per side: once another opponent has evolved, it can't.
    b.live.mons.opp1.mega = true;
    expect(predictionSnapshot(gen, b, b.live, c).mega).toBeUndefined();
  });

  it('not once it has moved without Mega Evolving (it may yet: you can count it again)', () => {
    const b = battleVs(['Charizard', 'Garchomp']);
    b.events.push(action(b, 1, opp(0), 'Heat Wave'));
    b.turn = 2;
    const c = computeBeliefs(fmt, b).mons[0]!;
    let pf = predictionSnapshot(gen, b, b.live, c);
    expect(pf.mega).toMatchObject({counted: false, passed: 1});
    expect(pf.snap.mons.opp0.mega).toBe(false);
    b.megaPlan = {opp: {0: true}};
    pf = predictionSnapshot(gen, b, b.live, c);
    expect(pf.mega).toMatchObject({counted: true, passed: 1, chosen: true});
    expect(pf.snap.mons.opp0.mega).toBe(true);
    // And the other way round before it has had the chance.
    const fresh = battleVs(['Charizard', 'Garchomp']);
    fresh.megaPlan = {opp: {0: false}};
    expect(predictionSnapshot(gen, fresh, fresh.live, c).mega).toMatchObject({counted: false, chosen: true});
  });

  it('one that could be more than one Mega counted as one: its likeliest, or the one you named, its own moves', () => {
    const b = battleVs(['Charizard', 'Garchomp']);
    const beliefs = computeBeliefs(fmt, b).mons;
    const c = beliefs[0]!;
    const moveP = (pf: ReturnType<typeof predictionSnapshot>, name: string) => (pf.belief ?? c).moves.find(m => m.name === name)?.p ?? 0;
    // As it would be: its likeliest (Mega Y), the other (X) left out with its Dragon Claw.
    let pf = predictionSnapshot(gen, b, b.live, c);
    expect(pf.mega).toMatchObject({forme: 'Charizard-Mega-Y', counted: true});
    expect(pf.mega?.named).toBeUndefined();
    expect(pf.mega?.formes?.map(f => f.name)).toEqual(['Charizard-Mega-Y', 'Charizard-Mega-X']);
    expect(p(pf.belief!.formes, 'Charizard-Mega-X')).toBe(0);
    expect(moveP(pf, 'Dragon Claw')).toBeLessThan(0.05);
    // Named: Mega X, for certain, with its own moves (no Weather Ball), and no Sun.
    b.megaPlan = {opp: {0: 'Charizard-Mega-X'}};
    pf = predictionSnapshot(gen, b, b.live, c);
    expect(pf.mega).toMatchObject({forme: 'Charizard-Mega-X', counted: true, named: true});
    expect(p(pf.belief!.formes, 'Charizard-Mega-X')).toBeCloseTo(1, 6);
    expect(moveP(pf, 'Dragon Claw')).toBeGreaterThan(0.5);
    expect(moveP(pf, 'Weather Ball')).toBeLessThan(0.1);
    expect(pf.snap.field.weather).toBeUndefined();
    // Counted as it is: as believed.
    b.megaPlan = {opp: {0: false}};
    pf = predictionSnapshot(gen, b, b.live, c);
    expect(pf.mega).toMatchObject({counted: false, chosen: true});
    expect(pf.belief).toBeUndefined();
    // One with a single Mega (Garchomp here): one switch, as believed.
    expect(predictionSnapshot(gen, b, b.live, beliefs[1]!).mega?.formes).toBeUndefined();
    // A name it can no longer be (its stone shown to be the other) counts for nothing.
    b.megaPlan = {opp: {0: 'Charizard-Mega-X'}};
    b.events.push({kind: 'reveal', id: uid(), turn: 1, mon: opp(0), what: 'item', value: 'Charizardite Y', negate: false});
    const y = computeBeliefs(fmt, b).mons[0]!;
    pf = predictionSnapshot(gen, b, b.live, y);
    expect(pf.mega).toMatchObject({forme: 'Charizard-Mega-Y', counted: true});
    expect(pf.mega?.named).toBeUndefined();
  });

  it('count my Mega too, weather and all, until I have used it', () => {
    const team = parseTeam(`Charizard @ Charizardite Y
Ability: Solar Power
EVs: 2 HP / 32 SpA / 32 Spe
Timid Nature
- Heat Wave
- Weather Ball
- Solar Beam
- Protect`);
    const b = createBattle(fmt, [...team, ...MY_TEAM], ['Garchomp', 'Incineroar'], 'test');
    b.live.active = {me: [0, 1], opp: [0, 1]};
    const g = computeBeliefs(fmt, b).mons[0]!;
    const pf = predictionSnapshot(gen, b, b.live, g);
    expect(pf.myMegas).toEqual([0]);
    expect(pf.snap.mons.me0.mega).toBe(true);
    expect(pf.snap.field.weather).toBe('Sun');
    expect(b.live.field.weather).toBeUndefined();
    b.live.mons.me0.mega = true;
    expect(predictionSnapshot(gen, b, b.live, g).myMegas).toEqual([]);
  });

  it('count one of mine on the field at a time: the first that has not let a turn go by, or the one I say', () => {
    const team = parseTeam(`Charizard @ Charizardite Y
Ability: Solar Power
- Heat Wave

Lopunny @ Lopunnite
Ability: Limber
- Fake Out`);
    const b = createBattle(fmt, [...team, ...MY_TEAM.slice(0, 4)], ['Garchomp', 'Incineroar'], 'test');
    b.live.active = {me: [0, 1], opp: [0, 1]};
    const g = computeBeliefs(fmt, b).mons[0]!;
    expect(predictionSnapshot(gen, b, b.live, g)).toMatchObject({myMegas: [0], myCan: [0, 1]});
    // Charizard moved without it: Lopunny, then (next turn).
    b.events.push(action(b, 1, me(0), 'Heat Wave'));
    b.turn = 2;
    expect(predictionSnapshot(gen, b, b.live, g).myMegas).toEqual([1]);
    b.megaPlan = {me: 0};
    expect(predictionSnapshot(gen, b, b.live, g).myMegas).toEqual([0]);
    b.megaPlan = {me: null};
    expect(predictionSnapshot(gen, b, b.live, g).myMegas).toEqual([]);
  });

  it("none on the field once this turn's moves have begun, whatever was said: Mega Evolution comes first (5 Dec review)", () => {
    const team = parseTeam(`Charizard @ Charizardite Y
Ability: Solar Power
- Heat Wave

Lopunny @ Lopunnite
Ability: Limber
- Fake Out`);
    const b = createBattle(fmt, [...team, ...MY_TEAM.slice(0, 4)], ['Charizard', 'Incineroar', 'Garchomp'], 'test');
    b.live.active = {me: [0, 1], opp: [0, 1]};
    const beliefs = computeBeliefs(fmt, b).mons;
    const c = beliefs[0]!;
    let pf = predictionSnapshot(gen, b, b.live, c);
    expect(pf.mega).toMatchObject({counted: true});
    expect(pf).toMatchObject({myMegas: [0], myCan: [0, 1]});
    // Their Incineroar's Fake Out, the turn's first move: nobody Mega Evolved before it, so nobody on the field will
    // this turn (it was counting a Staraptor as Mega after a Make It Rain had hit it).
    b.events.push(action(b, 1, opp(1), 'Fake Out'));
    pf = predictionSnapshot(gen, b, b.live, c);
    expect(pf.mega).toMatchObject({counted: false, settled: true});
    expect(pf.mega?.passed).toBeUndefined();
    expect(pf.snap.mons.opp0.mega).toBe(false);
    expect(pf.snap.field.weather).toBeUndefined();
    expect(pf).toMatchObject({myMegas: [], myCan: []});
    expect(pf.snap.mons.me0.mega).toBe(false);
    b.megaPlan = {opp: {0: 'Charizard-Mega-Y'}, me: 0};
    pf = predictionSnapshot(gen, b, b.live, c);
    expect(pf.mega).toMatchObject({counted: false, settled: true});
    expect(pf.myMegas).toEqual([]);
    // Their Garchomp on the bench still is, for once it's in.
    expect(predictionSnapshot(gen, b, b.live, beliefs[2]!).mega).toMatchObject({counted: true});
    expect(predictionSnapshot(gen, b, b.live, beliefs[2]!).mega?.settled).toBeUndefined();
    // Next turn, as said again (neither has moved without it).
    b.turn = 2;
    pf = predictionSnapshot(gen, b, b.live, c);
    expect(pf.mega).toMatchObject({counted: true, named: true});
    expect(pf.mega?.settled).toBeUndefined();
    expect(pf.myMegas).toEqual([0]);
  });
});

describe('the type multiplier shown with a hit', () => {
  const hit = (attacker: string, ability: string, move: string, defender: string, defAbility: string, item?: string) => runCalc(gen,
    makePokemon(gen, {species: attacker, level: 50, evs: [0, 32, 0, 32, 0, 2], ability}),
    makePokemon(gen, {species: defender, level: 50, evs: [0, 0, 0, 0, 0, 0], ability: defAbility, item}),
    makeMove(gen, move, {targets: 1}), makeField('doubles', emptyField(), 'me'));

  it('is the one the hit lands with: Scrappy hits a Ghost (Mega Lopunny on Froslass), the chart would say immune', () => {
    const cc = hit('Lopunny-Mega', 'Scrappy', 'Close Combat', 'Froslass', 'Cursed Body');
    expect([cc.effectiveness, Math.max(...cc.dist.keys()) > 0]).toEqual([2, true]);
    expect(hit('Lopunny-Mega', 'Scrappy', 'Fake Out', 'Froslass', 'Cursed Body').effectiveness).toBe(1);
    // Without Scrappy it doesn't.
    const plain = hit('Lopunny', 'Limber', 'Close Combat', 'Froslass', 'Cursed Body');
    expect([plain.effectiveness, Math.max(...plain.dist.keys())]).toEqual([0, 0]);
    // Ring Target takes an immunity away (Flying), leaving the rest of the chart (Steel: ×2).
    expect(hit('Garchomp', 'Rough Skin', 'Earthquake', 'Corviknight', 'Pressure', 'Ring Target').effectiveness).toBe(2);
    expect(hit('Garchomp', 'Rough Skin', 'Earthquake', 'Corviknight', 'Pressure').effectiveness).toBe(0);
  });
});

describe('damage and speed readings', () => {
  const hitOf = (lo: number, hi: number, ko = 0, sash = false) => ({move: 'X', type: 'Normal', eff: 1, lo, mid: (lo + hi) / 2, hi, ko, sash});

  it('writes damage ranges the usual way', () => {
    expect(dmgRange(34.4, 51.6)).toBe('34–52%');
    expect(dmgRange(5, 5.2)).toBe('5%');
    expect(dmgRange(0, 0)).toBe('immune');
  });

  it('says how many hits it takes instead of calling a big hit "safe"', () => {
    expect(hitVerdict(hitOf(88, 94), 100).text).toBe('2HKO');
    expect(hitVerdict(hitOf(34, 52), 100).text).toBe('2–3HKO');
    expect(hitVerdict(hitOf(17, 25), 100)).toMatchObject({text: '4+HKO', weak: true});
    expect(hitVerdict(hitOf(5, 8), 100).text).toBe('5+HKO');
    // From its HP now, not from full.
    expect(hitVerdict(hitOf(10, 12), 40).text).toBe('4HKO');
    expect(hitVerdict(hitOf(62, 94, 0.62), 100)).toMatchObject({text: 'KO 62%', cls: 'likely'});
    expect(hitVerdict(hitOf(100, 120, 1), 100).text).toBe('KO');
    expect(hitVerdict(hitOf(100, 120, 0, true), 100).text).toBe('Sash');
    expect(hitVerdict(hitOf(0, 0), 100).text).toBe('immune');
  });

  it('says who moves first by name, flipped under Trick Room', () => {
    const s = {mySlot: 0, mySpeed: 100, pFaster: 1, pTie: 0};
    const names = {mine: 'Charizard', opp: 'Salamence'};
    expect(speedVerdict(s, false, names)?.text).toBe('Salamence moves first');
    expect(speedVerdict(s, true, names)?.text).toBe('Charizard moves first');
    expect(speedVerdict({...s, pFaster: 0.3}, false, names)?.text).toBe('Charizard first 70%');
    expect(speedVerdict({...s, pFaster: 0.8}, false, names)?.text).toBe('Salamence first 80%');
  });

  it('writes type multipliers compactly', () => {
    expect([4, 2, 1, 0.5, 0.25, 0].map(effText)).toEqual(['×4', '×2', '', '×½', '×¼', '×0']);
  });
});

describe('narration', () => {
  const TEAM = parseTeam(`Charizard @ Charizardite Y
Ability: Solar Power
EVs: 2 HP / 32 SpA / 32 Spe
Timid Nature
- Heat Wave
- Weather Ball
- Solar Beam
- Protect

Garchomp @ Life Orb
Ability: Rough Skin
EVs: 2 HP / 32 Atk / 32 Spe
Jolly Nature
- Earthquake
- Dragon Claw
- Rock Slide
- Protect

Incineroar @ Sitrus Berry
Ability: Intimidate
EVs: 32 HP / 10 Def / 24 SpD
Careful Nature
- Fake Out
- Flare Blitz
- Parting Shot
- Throat Chop`);

  /** A battle driven only by what's said. */
  function rig(preview: string[], active: Battle['live']['active']) {
    let b = createBattle(fmt, TEAM, preview, 'test');
    b.live.active = active;
    let cache: {n: number; mons: MonSummary[]} | null = null;
    const asked: [SideID, number][] = [];
    const io: NarratorIO = {
      gen,
      battle: () => b,
      mons: () => {
        if (!cache || cache.n !== b.events.length) cache = {n: b.events.length, mons: computeBeliefs(fmt, b).mons as unknown as MonSummary[]};
        return cache.mons;
      },
      ctx: bb => ({fmt, gen, battle: bb, oppAbility: () => undefined, oppItem: () => undefined}),
      apply: fn => {
        b = fn(b, io.ctx(b));
      },
      askSwitch: (side, slot) => asked.push([side, slot]),
    };
    const n = new Narrator(io);
    const say = (text: string) => n.feed(parseNarration(text, {battle: b, gen, mons: io.mons()}));
    const last = () => turnActions(b, b.events.filter(e => e.kind === 'action').at(-1)!.turn).at(-1)!;
    return {n, say, last, asked, get b() {
      return b;
    }};
  }
  const doubles = () => rig(['Salamence', 'Rillaboom', 'Incineroar', 'Kingambit'], {me: [0, 1], opp: [0, 1]});

  it('reads spoken numbers and mangled names', () => {
    const w = (t: string) => norm(t).split(' ');
    expect(numberAt(w('45'), 0)?.value).toBe(45);
    expect(numberAt(w('forty five'), 0)?.value).toBe(45);
    expect(numberAt(w('one fifty'), 0)?.value).toBe(150);
    expect(numberAt(w('a hundred and two'), 0)?.value).toBe(102);
    expect(numberAt(w('two oh two'), 0)?.value).toBe(202);
    expect(numberAt(w('1 50'), 0)?.value).toBe(150);
    const cands = ['Kingambit', 'Rillaboom', 'Incineroar'].map(n => ({key: squash(n), value: n}));
    expect(matchAt(w('king gambit'), 0, cands)?.value).toBe('Kingambit');
    expect(matchAt(w('rilla boom'), 0, cands)?.value).toBe('Rillaboom');
    expect(matchAt(w('the'), 0, cands)).toBeNull();
  });

  it('logs a narrated hit with its HP', () => {
    const r = doubles();
    r.say('The opposing Salamence used Draco Meteor! Charizard 45');
    r.n.commit();
    const a = r.last();
    expect(a).toMatchObject({actor: opp(0), move: 'Draco Meteor', narrated: true});
    expect(a.hits).toEqual([expect.objectContaining({target: me(0), hpAfter: 45})]);
  });

  it('spread moves: immune, HP said, and HP not said', () => {
    const r = doubles();
    r.say("Garchomp used Earthquake! It doesn't affect the opposing Salamence. The opposing Rillaboom 60.");
    r.n.commit();
    const hits = r.last().hits;
    expect(hits.find(h => h.target.side === 'opp' && h.target.slot === 0)?.noEffect).toBe(true);
    expect(hits.find(h => h.target.side === 'opp' && h.target.slot === 1)?.hpAfter).toBe(60);
    // It hit its partner too, HP not said.
    expect(hits.find(h => h.target.side === 'me' && h.target.slot === 0)?.unread).toBe(true);
  });

  it('a single-target move with no HP said leaves who it hit unknown, safely', () => {
    const r = doubles();
    r.say('Garchomp used Protect');
    r.say('The opposing Rillaboom used Wood Hammer');
    expect(r.n.describe()).toMatch(/Wood Hammer → Charizard \/ Garchomp$/);
    expect(r.say('The opposing Salamence used Dragon Claw on Charizard')[0]).toMatch(/Wood Hammer → Charizard \/ Garchomp \(not said\): HP skipped$/);
    const [protect, hammer] = turnActions(r.b);
    expect(hammer.hits.every(h => h.unread)).toBe(true);
    expect(protect.move).toBe('Protect');
    expect(r.b.live.mons.me0.hpUnknown).toBe(true);
  });

  it('copes with names written a little wrong', () => {
    const r = doubles();
    r.say('the opposing rilla boom used grassy glide garchomp one fifty');
    r.n.commit();
    expect(r.last()).toMatchObject({actor: opp(1), move: 'Grassy Glide'});
    expect(r.last().hits[0]).toMatchObject({target: me(1), hpAfter: 150});
  });

  it('tells mirror species apart by "the opposing"', () => {
    const r = rig(['Salamence', 'Rillaboom', 'Incineroar', 'Kingambit'], {me: [2, 1], opp: [2, 0]});
    r.say('Incineroar used Fake Out');
    r.n.commit();
    expect(r.last().actor).toEqual(me(2));
    r.say('The opposing Incineroar used Fake Out');
    r.n.commit();
    expect(r.last().actor).toEqual(opp(2));
  });

  it('crits and faints land on the target', () => {
    const r = doubles();
    r.say('The opposing Salamence used Double-Edge! A critical hit! Charizard fainted!');
    r.n.commit();
    expect(r.last().hits[0]).toMatchObject({target: me(0), fainted: true, crit: true});
  });

  describe('things added after the move was logged', () => {
    it('"it crit" reopens the move it goes with, and logs it again with the crit', () => {
      const r = doubles();
      r.say('The opposing Salamence used Dragon Claw! Charizard 45');
      r.n.commit();
      r.say('it crit');
      expect(r.n.open).toBe(true);
      r.n.commit();
      expect(turnActions(r.b)).toHaveLength(1);
      expect(r.last().hits[0]).toMatchObject({target: me(0), hpAfter: 45, crit: true});
    });

    it('an HP said late fills in the one that was skipped', () => {
      const r = doubles();
      r.say('The opposing Salamence used Dragon Claw on Charizard');
      r.n.commit();
      expect(r.last().hits[0].unread).toBe(true);
      r.say('Charizard 45');
      r.n.commit();
      expect(turnActions(r.b)).toHaveLength(1);
      expect(r.last().hits[0]).toMatchObject({target: me(0), hpAfter: 45, fainted: false});
      expect(r.last().hits[0].unread).toBeUndefined();
    });

    it("only the last move, and only about whoever was in it", () => {
      const r = doubles();
      r.say('The opposing Salamence used Dragon Claw! Charizard 45');
      r.say('Garchomp used Protect');
      // Read after it (an Encore can make it so), and Garchomp hadn't moved: this turn's, in the order read. A crit
      // now is about the last move, the Protect, which hit nothing: nothing to put it on.
      expect(r.b.events.filter(e => e.kind === 'action').map(a => [a.turn, a.kind === 'action' && a.move, a.kind === 'action' && a.ordered]))
        .toEqual([[1, 'Dragon Claw', true], [1, 'Protect', true]]);
      expect(r.say('it crit')).toEqual(['A crit, but no move it could be on']);
      expect(r.b.events.some(e => e.kind === 'action' && e.hits.some(h => h.crit))).toBe(false);
      // No move can take Rillaboom's HP (it wasn't in Dragon Claw): it's where Rillaboom is at now, not damage.
      expect(r.say('The opposing Rillaboom 50')).toEqual(['Rillaboom 50%']);
      expect(r.b.events.filter(e => e.kind === 'action').flatMap(a => (a.kind === 'action' ? a.hits.map(h => h.hpAfter) : []))).not.toContain(50);
    });
  });

  describe('turn order said in words', () => {
    // Charizard's Weather Ball and Rillaboom's Grassy Glide touch different Pokémon's HP, so they can trade places.
    const twoMoves = () => {
      const r = doubles();
      r.say('Charizard used Weather Ball on the opposing Salamence. The opposing Salamence 50');
      r.say('The opposing Rillaboom used Grassy Glide! Garchomp 100');
      r.n.commit();
      return r;
    };
    const order = (r: ReturnType<typeof doubles>) => turnActions(r.b).map(a => `${a.actor.side}${a.actor.slot}`);

    it('"Rillaboom moved first" moves its move to the front of the turn', () => {
      const r = twoMoves();
      expect(order(r)).toEqual(['me0', 'opp1']);
      expect(r.say('Rillaboom moved first').join(' ')).toMatch(/moved first ✓/);
      expect(order(r)).toEqual(['opp1', 'me0']);
    });

    it('"outsped" and "went last" say where against whom', () => {
      const r = twoMoves();
      r.say('The opposing Rillaboom outsped Charizard');
      expect(order(r)).toEqual(['opp1', 'me0']);
      r.say('The opposing Rillaboom went last');
      expect(order(r)).toEqual(['me0', 'opp1']);
    });

    it('said before its move is logged, it takes that place once it is', () => {
      const r = doubles();
      r.say('Charizard used Weather Ball on the opposing Salamence. The opposing Salamence 50');
      expect(r.say('Rillaboom moved first').join(' ')).toMatch(/noted/);
      r.say('The opposing Rillaboom used Grassy Glide! Garchomp 100');
      r.n.commit();
      expect(order(r)).toEqual(['opp1', 'me0']);
    });

    it("an order that the HP typed in can't have is refused, with why", () => {
      const r = doubles();
      // Garchomp's Life Orb recoil and Rillaboom's hit both changed Garchomp's HP.
      r.say('Garchomp used Dragon Claw on the opposing Salamence. The opposing Salamence 40');
      r.say('The opposing Rillaboom used Grassy Glide! Garchomp 100');
      r.n.commit();
      expect(r.say('Rillaboom moved first').join(' ')).toMatch(/Can't move it: both changed the same Pokémon’s HP/);
      expect(order(r)).toEqual(['me1', 'opp1']);
    });
  });

  it('battle start: both leads of a side from one line', () => {
    const r = rig(['Salamence', 'Incineroar', 'Rillaboom', 'Kingambit'], {me: [null, null], opp: [null, null]});
    // Incineroar on both sides: "sent out" is theirs, "Go!" is yours.
    r.say('The opposing trainer sent out Salamence and Incineroar!');
    r.say('Go! Incineroar and Garchomp!');
    expect(r.b.live.active).toEqual({me: [2, 1], opp: [0, 1]});
    expect(r.asked).toEqual([]);
  });

  it("their Incineroar coming in isn't taken for yours on the field", () => {
    const r = rig(['Salamence', 'Incineroar', 'Rillaboom', 'Kingambit'], {me: [2, 1], opp: [0, 2]});
    r.say('The opposing trainer withdrew Salamence! The opposing trainer sent out Incineroar!');
    expect(r.b.live.active).toEqual({me: [2, 1], opp: [1, 2]});
  });

  it('switches, Mega Evolution and the turn ending', () => {
    const r = doubles();
    r.say('The opposing trainer withdrew Salamence! The opposing trainer sent out Kingambit!');
    expect(r.b.live.active.opp[0]).toBe(3);
    r.say('Charizard has Mega Evolved into Mega Charizard Y!');
    expect(r.b.live.mons.me0.mega).toBe(true);
    r.say('Charizard used Heat Wave! The opposing Kingambit 70. The opposing Rillaboom 55.');
    // Champions writes nothing between turns: said, or told by the next turn's first switch or move.
    r.say('Next turn');
    expect(r.b.turn).toBe(2);
    expect(turnActions(r.b, 1)[0].hits.map(h => h.hpAfter)).toEqual([70, 55]);
  });

  it("a message that wasn't said is no evidence on its own (Life Orb)", () => {
    // Its HP box fell, the line saying why unread.
    const line = 'The opposing Salamence used Draco Meteor! Charizard 45. The opposing Salamence 90';
    const narrated = doubles();
    narrated.say(line);
    narrated.n.commit();
    const tapped = doubles();
    tapped.say(line);
    tapped.n.commit();
    // The same hit tapped in, with the Life Orb chip left off, rules Life Orb out.
    const b2 = {...tapped.b, events: tapped.b.events.map(e => (e.kind === 'action' ? {...e, narrated: undefined} : e))};
    const lo = (b: Battle) => p(computeBeliefs(fmt, b).mons[0]!.items, 'Life Orb');
    expect(lo(narrated.b)).toBeGreaterThan(0.5);
    expect(lo(b2)).toBe(0);
  });

  it('no Life Orb line and no fall in its HP box: no Life Orb, but for Magic Guard, Sheer Force and a pivot', () => {
    /** The odds on their lead's Life Orb once this is read; `hp`: Charizard's before (on 10, a KO says nothing of the damage). */
    const odds = (lead: string, line: string, hp?: number) => {
      const r = rig([lead, 'Rillaboom', 'Incineroar', 'Kingambit'], {me: [0, 1], opp: [0, 1]});
      if (hp !== undefined) r.b.live.mons.me0.hp = hp;
      r.say(line);
      r.n.commit();
      const lo = p(computeBeliefs(fmt, r.b).mons[0]!.items, 'Life Orb');
      return lo / (1 - lo);
    };
    // The reader reads an HP box whenever its number changes: none read for it, it lost nothing (8 Dec: a Regidrago's
    // Dragon Energy, at 100% before and after, left Life Orb at 40%). Read again, unchanged: the same.
    const hit = 'The opposing Salamence used Draco Meteor! Charizard 45';
    const kept = odds('Salamence', hit);
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(odds('Salamence', `${hit}. The opposing Salamence 90`) / 10);
    expect(odds('Salamence', `${hit}. The opposing Salamence 100`)).toBeCloseTo(kept, 6);

    // Sheer Force takes no recoil from a move with an added effect (Fire Punch's burn), only from one without.
    const ko = (lead: string, move: string, fell = false) =>
      odds(lead, `The opposing ${lead} used ${move}! Charizard 0${fell ? `. The opposing ${lead} 90` : ''}`, 10);
    expect(ko('Rampardos', 'Fire Punch')).toBeGreaterThan(0.9 * ko('Rampardos', 'Fire Punch', true));
    expect(ko('Rampardos', 'Brick Break')).toBeLessThan(ko('Rampardos', 'Brick Break', true) / 10);
    // Magic Guard takes none at all: Reuniclus's Life Orb only loses the share it had with its other abilities.
    expect(ko('Reuniclus', 'Psychic')).toBeGreaterThan(ko('Reuniclus', 'Psychic', true) / 3);
    // A move that takes it out (U-turn, Volt Switch, Flip Turn) can have it gone before its box is read: no reading
    // then says nothing, no more than a fall does.
    expect(ko('Jolteon', 'Volt Switch')).toBeGreaterThan(0);
    expect(ko('Jolteon', 'Volt Switch')).toBeCloseTo(ko('Jolteon', 'Volt Switch', true), 6);
  });
});

describe('battle state', () => {
  const ctxFor = (b: Battle): StateCtx => ({
    fmt, gen, battle: b,
    oppAbility: slot => ({Incineroar: {name: 'Intimidate', p: 1}, Kingambit: {name: 'Defiant', p: 0.99}} as Record<string, {name: string; p: number}>)[b.oppPreview[slot]],
    oppItem: () => undefined,
  });

  it('applies guaranteed stat drops, self drops and field effects', () => {
    const b = battleVs(['Garchomp', 'Kingambit']);
    const ctx = ctxFor(b);
    let live = applyAction(ctx, b.live, action(b, 1, opp(0), 'Icy Wind', [
      {target: me(0), hpBefore: 202, hpAfter: 190, fainted: false, crit: false, triggers: []},
      {target: me(1), hpBefore: 157, hpAfter: 130, fainted: false, crit: false, triggers: []},
    ]));
    expect(live.mons.me0.boosts.spe).toBe(-1);
    expect(live.mons.me1.boosts.spe).toBe(-1);
    live = applyAction(ctx, live, action(b, 1, me(1), 'Close Combat', [
      {target: opp(1), hpBefore: 100, hpAfter: 40, fainted: false, crit: false, triggers: []},
    ]));
    expect(live.mons.me1.boosts).toMatchObject({def: -1, spd: -1});
    live = applyAction(ctx, live, action(b, 1, opp(1), 'Tailwind'));
    expect(live.field.opp.tailwind).toBe(true);
    for (let t = 0; t < 3; t++) live = applyEndTurn(ctx, live);
    expect(live.field.opp.tailwind).toBe(true);
    live = applyEndTurn(ctx, live);
    expect(live.field.opp.tailwind).toBe(false);
  });

  it('handles Intimidate on switch-in, with Defiant only once it is known', () => {
    const b = battleVs(['Garchomp', 'Kingambit']);
    b.live.active = {me: [null, 1], opp: [0, 1]};
    const live = applySwitch(ctxFor(b), b.live, 'me', 0, 0);
    expect(live.mons.opp0.boosts.atk).toBe(-1);
    // Defiant at 99% is still a guess: the reaction prompt asks instead of assuming it.
    expect(live.mons.opp1.boosts.atk).toBe(-1);
    const known: StateCtx = {...ctxFor(b), oppAbility: slot => (slot === 1 ? {name: 'Defiant', p: 1} : undefined)};
    expect(applySwitch(known, b.live, 'me', 0, 0).mons.opp1.boosts.atk).toBe(1);
  });

  it('eats my Sitrus Berry automatically at half HP', () => {
    const b = battleVs(['Garchomp', 'Kingambit']);
    const live = applyAction(ctxFor(b), b.live, action(b, 1, opp(0), 'Dragon Claw', [
      {target: me(0), hpBefore: 202, hpAfter: 90, fainted: false, crit: false, triggers: []},
    ]));
    expect(live.mons.me0.hp).toBe(90 + 50);
    expect(live.mons.me0.itemGone).toBe(true);
  });
});

describe('paste parsing', () => {
  it('a plain "Aegislash", as Showdown writes it, is the one the calc knows, and can start a battle', () => {
    const [set] = parseTeam('Aegislash @ Leftovers\nAbility: Stance Change\nBrave Nature\n- Iron Head');
    expect(set.species).toBe('Aegislash-Shield');
    expect(parseTeam('Blade (Aegislash) @ Leftovers\n- Iron Head')[0]).toMatchObject({species: 'Aegislash-Shield', nickname: 'Blade'});
    expect(() => createBattle(fmt, [set], ['Garchomp'], 'x')).not.toThrow();
  });

  it('parses nicknames, gender, items, SPs and moves', () => {
    const [s] = parseTeam(`Bruno (Incineroar) (M) @ Sitrus Berry
Ability: Intimidate
Level: 50
EVs: 32 HP / 10 Def / 24 SpD
Careful Nature
IVs: 0 Spe
- Fake Out
- Flare Blitz`);
    expect(s).toMatchObject({nickname: 'Bruno', species: 'Incineroar', gender: 'M', item: 'Sitrus Berry', ability: 'Intimidate', level: 50, nature: 'Careful'});
    expect(s.evs).toEqual([32, 0, 10, 0, 24, 0]);
    expect(s.ivs).toEqual([31, 31, 31, 31, 31, 0]);
  });
});

describe('abilities that switch on during a battle', () => {
  const ctxOf = (b: Battle): StateCtx => ({fmt, gen, battle: b, oppAbility: () => undefined, oppItem: () => undefined});
  const draft = (actor: MonRef, move: string, hits: ActionEvent['hits'] = []): ActionDraft => ({
    actor, move, hits, targets: hits.length || 1, helpingHand: false, actorTriggers: [], ordered: true,
  });
  const log = (b: Battle, d: ActionDraft) => logAction(ctxOf(b), b, d);
  const hit = (target: MonRef, hpBefore: number, hpAfter: number) => ({target, hpBefore, hpAfter, fainted: hpAfter <= 0, crit: false, triggers: []});

  it('Electromorphosis: charged once hit, the charge spent on its next Electric move (which is judged with it)', () => {
    let b = battleVs(['Bellibolt', 'Kingambit']);
    b = log(b, draft(me(0), 'Fake Out', [hit(opp(0), 100, 84)]));
    expect(b.live.mons.opp0.abilityOn).toBe(true);
    b = log(b, draft(opp(1), 'Sucker Punch'));
    expect(b.live.mons.opp0.abilityOn).toBe(true);
    b = log(b, draft(opp(0), 'Parabolic Charge'));
    const move = b.events.at(-1) as ActionEvent;
    expect(move.before.mons.opp0.abilityOn).toBe(true);
    expect(b.live.mons.opp0.abilityOn).toBe(false);
  });

  it("not for one that can't have it", () => {
    let b = battleVs(['Kingambit', 'Bellibolt']);
    b = log(b, draft(me(0), 'Fake Out', [hit(opp(0), 100, 84)]));
    expect(b.live.mons.opp0.abilityOn).toBe(false);
  });
});
