/**
 * Fuse the official in-game Battle Data (the ladder you play) with Smogon's Showdown stats, taking
 * as little as possible from Showdown: teams cost nothing to build there, so players experiment far
 * more than on the Switch ladder, and its shares aren't the ladder's.
 *
 * The in-game data is per base species with top-10 lists. From it:
 *  - formes, from which Mega Stones are held (Charizardite Y 94% -> Mega Y 94%);
 *  - items, abilities, moves, stat alignments and spreads; each spread's alignment from the
 *    alignment list, as far as it makes sense for the spread; the spreads past the top 10 sampled
 *    (in prior.ts) from the top 10's own per-stat shares, and moves past it left to the move
 *    model's stand-ins;
 *  - teammates, by rank (their shares estimated, see RANK_SHARE).
 * From Showdown, only what the in-game data can't say at all: how a Mega forme's moves and spreads
 * differ from the base species' (it lists them pooled: a Mega X and a Mega Y fight differently), and
 * for a forme that's under half its species, its own where the pooled lists hardly show it (Mega
 * Charizard X, 1.3% of Charizard: its Dragon Claw and physical spreads aren't among Charizard's ten);
 * the share each teammate rank stands for, and species the in-game data doesn't list.
 */
import {alignmentFit, getGen, toID, STAT_IDS, type Gen} from './dex';
import type {Dist, FormatData, FormatInfo, SheetTable, SpeciesStats} from './format';
import type {OfficialEntry, OfficialSnapshot} from './official';

export interface Structure {
  smogonId: string;
  month: string;
  cutoff: number;
  battles: number;
  species: Record<string, SpeciesStats>;
  preview: Record<string, string[]>;
}

const ALIASES: Record<string, string> = {Aegislash: 'Aegislash-Shield'};

/**
 * Formes the in-game data lists apart that team preview shows as another species (its icon, types and gender): put in
 * that one's preview, each listing's formes weighted by its usage. Greninja-Bond (Battle Bond), new in M-D, ranked 66th
 * on 3 Dec to Greninja's 90th, and Mega Evolves more often (42% hold Greninjite, 9% of Greninja).
 */
export const SHOWN_AS: Record<string, string> = {'Greninja-Bond': 'Greninja'};

/**
 * How often the teammate at each rank of the in-game list is on the team: the median share at that
 * rank across Showdown's Champions stats (which give both), since the in-game data gives only ranks.
 */
const RANK_SHARE = [0.58, 0.47, 0.41, 0.36, 0.29, 0.22, 0.19, 0.16, 0.14, 0.12];

const spKey = (sp: ArrayLike<number>) => Array.from(sp).join('/');
const norm = (list: Dist): Dist => {
  const t = list.reduce((s, [, p]) => s + p, 0) || 1;
  return list.map(([n, p]) => [n, p / t]);
};

/**
 * Each spread's alignments, balanced so that over all the spreads each comes out at its in-game share, as far as the
 * spreads it fits allow (iterative proportional fitting, from the fit-weighted shares). The in-game data lists the two
 * apart: the same Jolly-or-Adamant split for every spread would leave Jollies on spreads with no Speed and too few
 * on the ones with it (Sneasler: 54% Jolly in-game, 30% so).
 */
function balanceAlignments(rows: {p: number; pairs: [string, number][]}[], natures: Dist) {
  const total = rows.reduce((s, r) => s + r.p, 0);
  if (!natures.length || rows.length < 2 || total <= 0) return;
  const target = new Map(natures);
  for (let round = 0; round < 60; round++) {
    const got = new Map<string, number>();
    for (const r of rows) for (const [n, q] of r.pairs) got.set(n, (got.get(n) ?? 0) + r.p * q);
    for (const r of rows) {
      const scaled = r.pairs.map(([n, q]) => [n, q * ((target.get(n) ?? 0) * total) / (got.get(n) || 1)] as [string, number]);
      const sum = scaled.reduce((s, [, q]) => s + q, 0);
      if (sum > 0) r.pairs = scaled.map(([n, q]) => [n, q / sum]);
    }
  }
}

/**
 * Its base forme and its Megas, from the Mega Stones it's listed holding: only its own, keyed by it (or, for one team
 * preview shows as its base species, by that: Greninja-Bond's Greninjite). Another species' stone does nothing for it,
 * so it's just an item: on 5 Dec 0.1% of Conkeldurr held a Charizardite Y and 1.4% of Meowstic-F a Gyaradosite, and
 * taken for the Megas they make, their moves were written over Mega Charizard Y's and Mega Gyarados's (a Mega Charizard
 * Y with Drain Punch and Mach Punch, and no Heat Wave). The same for a regional forme with its base species' stone
 * (an Alolan Raichu's Raichunite).
 */
function formesOf(gen: Gen, name: string, items: Dist): {base: string; megas: [string, string, number][]} {
  const dex = gen.species.get(toID(ALIASES[name] ?? name));
  const megas: [string, string, number][] = [];
  if (!dex) return {base: name, megas};
  const shownAs = SHOWN_AS[name];
  for (const [item, p] of items) {
    const stone = gen.items.get(toID(item))?.megaStone as Record<string, string> | undefined;
    const forme = stone?.[dex.name] ?? (shownAs ? stone?.[shownAs] : undefined);
    if (forme && gen.species.get(toID(forme))) megas.push([forme, item, p]);
  }
  return {base: dex.name, megas};
}

/** A forme under half its species, with Showdown's stats of its own (see fuseEntry). */
const isMinority = (w: number, sd: SpeciesStats | undefined): sd is SpeciesStats => w < 0.5 && !!sd;

function lift<T>(
  structure: Structure, group: string[], forme: string, values: (s: SpeciesStats) => Map<T, number>,
): (x: T) => number {
  const present = group.filter(g => structure.species[g]);
  if (present.length < 2 || !structure.species[forme]) return () => 1;
  const own = values(structure.species[forme]);
  const mix = new Map<T, number>();
  let total = 0;
  for (const g of present) {
    const w = structure.species[g].weight;
    total += w;
    for (const [k, v] of values(structure.species[g])) mix.set(k, (mix.get(k) ?? 0) + w * v);
  }
  return x => ((own.get(x) ?? 0) + 0.03) / ((mix.get(x) ?? 0) / total + 0.03);
}

function officialStatMarginals(spreads: [string, number[], number][]): [number, number][][] {
  return STAT_IDS.map((_, i) => {
    const m = new Map<number, number>();
    for (const [, sp, p] of spreads) m.set(sp[i], (m.get(sp[i]) ?? 0) + p);
    const t = [...m.values()].reduce((a, b) => a + b, 0) || 1;
    // Smooth over every legal value so the sampled tail can reach anything.
    for (let v = 0; v <= 32; v++) m.set(v, 0.85 * ((m.get(v) ?? 0) / t) + 0.15 / 33);
    return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, p]) => [k, Number(p.toPrecision(3))] as [number, number]);
  });
}

function fuseEntry(
  gen: Gen, structure: Structure, name: string, e: OfficialEntry, out: Record<string, SpeciesStats>,
): string[] {
  const known = <T extends {name: string}>(store: {get(id: string): T | undefined}, n: string) => store.get(toID(n))?.name;
  // Shares come rounded to 0.1%: one listed at 0.0% was seen in ranked play, just rarely. Never impossible.
  const share = (p: number) => Math.max(p, 0.025) / 100;
  const items: Dist = e.held_item.map(([n, p]) => [known(gen.items, n), share(p)] as [string | undefined, number])
    .filter((x): x is [string, number] => !!x[0]);
  const {base, megas} = formesOf(gen, name, items);
  const stoneItems = new Set(megas.map(([, item]) => item));
  const megaMass = megas.reduce((s, [, , p]) => s + p, 0);
  const baseW = Math.max(0.005, 1 - megaMass);
  const group = structure.preview[name] ?? structure.preview[base] ?? [];

  const moves: Dist = e.move.map(([n, p]) => [known(gen.moves, n), share(p)] as [string | undefined, number])
    .filter((x): x is [string, number] => !!x[0]);
  const abilities: Dist = norm(e.ability.map(([n, p]) => [known(gen.abilities, n), share(p)] as [string | undefined, number])
    .filter((x): x is [string, number] => !!x[0]));
  const natures: Dist = norm(e.stat_alignment.map(([n, p]) => [n, share(p)]));
  const officialSpreads = e.stat_points.filter(r => r.length >= 7).map(r => [r.slice(1, 7), r[0] / 100] as [number[], number]);
  const partners: Dist = [...e.teammate].sort((a, b) => a[1] - b[1])
    .map(([n], k) => [n, RANK_SHARE[Math.min(k, RANK_SHARE.length - 1)]] as [string, number]);

  const formes: [string, number][] = [[base, baseW], ...megas.map(([f, , p]) => [f, p] as [string, number])];
  // A move the in-game list leaves out is used by fewer than its tenth (all ten listed; else by next to none).
  const pooled = new Map(moves);
  const moveCutoff = moves.length >= 10 ? Math.min(...moves.map(([, p]) => p)) : 0;
  const listedSpreads = new Set(officialSpreads.map(([sp]) => spKey(sp)));
  // Showdown has every forme of it: how one forme's moves and spreads differ from the in-game lists' can be told (the
  // lift). Not Garchomp's or Lucario's Z Megas (Regulation M-D, after its stats): their lists are mostly those Megas'.
  const comparable = formes.every(([f]) => !gen.species.get(toID(f)) || structure.species[f]);
  const names: string[] = [];
  for (const [forme, w] of formes) {
    const dex = gen.species.get(toID(forme));
    if (!dex) continue;
    const isMega = forme !== base;
    const sd = structure.species[forme];
    // Under half its species (Mega Charizard X, 1.3% of Charizard on 5 Dec; one without its stone), the in-game lists,
    // of the species as a whole, show it only in part: its moves are Showdown's, as far as the in-game shares allow, and
    // where the lists hardly show them, its spreads and alignments too.
    const minority = isMinority(w, sd);
    const shareOf = <T>(list: [T, number][], listed: (x: T) => boolean) =>
      list.filter(([x]) => listed(x)).reduce((s, [, p]) => s + p, 0) / (list.reduce((s, [, p]) => s + p, 0) || 1);

    const moveLift = lift(structure, group, forme, s => new Map(s.moves.map(([m, p]) => [m, p])));
    let fMoves: Dist = moves.map(([m, p]) => [m, Math.min(0.995, p * moveLift(m))]);
    if (minority) {
      // Its own moves, Showdown's, as far as the in-game shares allow: of a listed move, at most all of the species' uses
      // of it and at least what the rest of the species couldn't account for; of an unlisted one, at most the cut-off's.
      // (The lift can't tell a few of a species apart: it gave Mega Raichu X, 18% of Raichu, Volt Switch and Volt Tackle
      // 100%, where 15% and 13.5% of Raichu use them.)
      const allowed = (m: string, p: number) => {
        const listed = pooled.get(m);
        const hi = Math.min(0.995, (listed ?? moveCutoff) / w);
        const lo = listed === undefined ? 0 : Math.max(0, (listed - (1 - w)) / w);
        return Math.max(lo, Math.min(hi, p));
      };
      const own = new Map(sd.moves.map(([m, p]) => [known(gen.moves, m), p] as [string | undefined, number]).filter((x): x is [string, number] => !!x[0]));
      // The in-game ones it doesn't have: by the lift where its own are mostly listed too (Mega Raichu X's among Raichu's).
      // Not where they mostly aren't (Mega Charizard X's Dragon Claw, Flare Blitz and Dragon Dance aren't among
      // Charizard's: its Scorching Sands would be the Mega Y's), or there's no telling: only as far as they must be.
      const listedToo = comparable && shareOf([...own], m => pooled.has(m)) >= 0.5;
      const lifted = new Map(fMoves);
      fMoves = [...[...own].map(([m, p]) => [m, allowed(m, p)] as [string, number]),
        ...moves.filter(([m]) => !own.has(m)).map(([m]) => [m, allowed(m, listedToo ? lifted.get(m)! : 0)] as [string, number])]
        .filter(([, p]) => p >= 0.005);
    }

    const fItems: Dist = isMega
      ? [[megas.find(([f]) => f === forme)![1], 1]]
      : items.filter(([i]) => !stoneItems.has(i)).map(([i, p]) => [i, p / baseW]);
    const itemsOther = isMega ? 0 : Math.max(0, 1 - fItems.reduce((s, [, p]) => s + p, 0));

    // The in-game data lists abilities as seen on entry: for a Mega that's its pre-Mega ability.
    // (The Mega's own ability is fixed by the forme; the prior adds it.)
    const fAbilities: Dist = abilities;

    const spreadLift = lift(structure, group, forme, s => {
      const m = new Map<string, number>();
      for (const [, sp, p] of s.spreads) m.set(spKey(sp), (m.get(spKey(sp)) ?? 0) + p);
      return m;
    });
    // Its alignments: the in-game ones, of the species as a whole; under half of it, Showdown's own (Mega Raichu X's are
    // mostly Jolly, the species' 80% Timid).
    const fNatures = minority && sd.natures.length ? sd.natures : natures;
    const spreads: [string, number[], number][] = [];
    let covered = 0;
    const rows: {sp: number[]; p: number; pairs: [string, number][]}[] = [];
    for (const [sp, p0] of officialSpreads) {
      const p = p0 * spreadLift(spKey(sp));
      covered += p;
      // Its alignment: the alignment shares, as far as they make sense for this spread…
      rows.push({sp, p, pairs: norm((fNatures.length ? fNatures : [['Hardy', 1]] as Dist).map(([n, q]) => [n, (q + 0.001) * alignmentFit(gen, n, sp)] as [string, number]))});
    }
    // …and so that over all of them each alignment has its share.
    balanceAlignments(rows, fNatures);
    for (const {sp, p, pairs} of rows) for (const [n, q] of norm(pairs.filter(([, q]) => q >= 0.02))) spreads.push([n, sp, p * q]);
    // Rescale so the head keeps the official share of the whole distribution.
    const headShare = officialSpreads.reduce((s, [, p]) => s + p, 0);
    const scale = covered > 0 ? headShare / covered : 1;
    for (const s of spreads) s[2] *= scale;
    // Under half its species, its spreads mostly not among the in-game ten (none of Mega Charizard X's physical ones are
    // among Charizard's, all special), or no telling how they differ: Showdown's.
    const ownSpreads = minority && (!comparable || shareOf(sd.spreads.map(([, sp, p]) => [spKey(sp), p] as [string, number]), k => listedSpreads.has(k)) < 0.5);
    const useOfficialSpreads = !ownSpreads && (officialSpreads.length > 0 || !sd);
    out[forme] = {
      usage: 1 / e.position,
      weight: w * 1000,
      abilities: fAbilities,
      items: fItems,
      itemsOther,
      moves: fMoves,
      spreads: useOfficialSpreads ? spreads : sd!.spreads,
      // Past the top 10: sampled from the in-game spreads' own per-stat shares.
      spreadsCovered: useOfficialSpreads ? Math.min(0.98, headShare) : sd!.spreadsCovered,
      statMarginals: useOfficialSpreads ? officialStatMarginals(spreads) : sd!.statMarginals,
      natures: fNatures.length && !ownSpreads ? fNatures.map(([n, p]) => [n, p] as [string, number]) : sd?.natures ?? [],
      // Teammates come from the in-game list (partners), not Showdown's per-forme ones.
      teammates: [],
      partners,
    };
    names.push(forme);
  }
  return names;
}

export function fuse(info: FormatInfo, structure: Structure, official: OfficialSnapshot | null, sheets: SheetTable | null = null): FormatData {
  const gen = getGen(info.gen);
  const species: Record<string, SpeciesStats> = {};
  const preview: Record<string, string[]> = {};
  const previewUsage: Record<string, number> = {};

  if (official) {
    const entries = Object.entries(official.pokemon);
    for (const [name, entry] of entries) {
      if (SHOWN_AS[name]) continue;
      const formes = fuseEntry(gen, structure, name, entry, species);
      if (!formes.length) continue;
      preview[name] = formes.sort((a, b) => species[b].weight - species[a].weight);
      previewUsage[name] = 1 / entry.position;
    }
    for (const [name, entry] of entries) {
      const as = SHOWN_AS[name];
      if (!as) continue;
      const own: Record<string, SpeciesStats> = {};
      const formes = fuseEntry(gen, structure, name, entry, own);
      if (!formes.length) continue;
      const u = 1 / entry.position;
      const v = previewUsage[as] ?? 0;
      const share = u / (u + v);
      const had = preview[as] ?? [];
      for (const f of had) species[f] = {...species[f], weight: species[f].weight * (1 - share)};
      for (const f of formes) {
        const w = own[f].weight * share;
        const both = had.includes(f) ? species[f] : undefined;
        // One both listings have (their Mega): the stats of the one it's more often from, the weight of both.
        species[f] = !both || w > both.weight ? {...own[f], weight: w + (both?.weight ?? 0)} : {...both, weight: both.weight + w};
      }
      preview[as] = [...new Set([...had, ...formes])].sort((a, b) => species[b].weight - species[a].weight);
      previewUsage[as] = u + v;
    }
  }
  // Anything only Showdown has (or everything, when offline on first run).
  for (const [name, formes] of Object.entries(structure.preview)) {
    if (preview[name]) continue;
    preview[name] = formes;
    for (const f of formes) species[f] ??= structure.species[f];
    previewUsage[name] = formes.reduce((s, f) => s + (structure.species[f]?.usage ?? 0), 0) * (official ? 0.001 : 1);
  }
  return {
    ...info,
    species,
    preview,
    previewUsage,
    ...(sheets ? {sheets: sheets.species} : {}),
    sources: {
      official: official ? {season: official.season, date: official.date} : null,
      structure: {smogonId: structure.smogonId, month: structure.month, cutoff: structure.cutoff, battles: structure.battles},
      sheets: sheets ? {sets: sheets.source.sets, last: sheets.source.ids[1]} : null,
    },
  };
}
