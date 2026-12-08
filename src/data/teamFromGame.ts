/**
 * A team as the game's team details screen shows it (src/screen/details.ts), made into the sets the app keeps: which
 * Pokémon each card is (a nickname can be in any alphabet, so its type symbols, gender mark, ability, Mega Stone and
 * stats say), its nature and Stat Points from the Stats tab's numbers, its moves, ability and item matched to their
 * names. What's unsure is said, set by set, for the Teams page to show before it's saved.
 */
import {calcStat} from '@smogon/calc';
import LEGAL_ABILITIES from './abilities.gen.json';
import {allAbilities, allItems, allMoves, natureMods, NATURES, STAT_IDS, toID, writtenName, type Gen} from './dex';
import type {PokemonSet} from './paste';
import {cardTypeCost, type DetailsCard} from '../screen/details';
import {genderCost, type TypeName} from '../screen/preview';
import {alike} from '../screen/vision';

/** Champions' level. */
const LEVEL = 50;
/** Stat Points: at most this many in a stat, this many in all. */
const SP_MAX = 32;
const SP_TOTAL = 66;
/** Read text this alike to a name is taken as it. */
const LIKE = 0.75;
/** A Pokémon fitting this much worse than the best is still a possibility worth saying. */
const CLOSE = 0.75;
/** Formes no team is made with (Aegislash comes as Shield, Palafin as Zero). */
const BATTLE_ONLY = new Set(['aegislashblade', 'aegislashboth', 'palafinhero']);

const legal = LEGAL_ABILITIES as Record<string, string[]>;

/** The species a team can have: those Champions allows, Megas aside (the screen shows each as it starts). */
function teamSpecies(gen: Gen): string[] {
  const out: string[] = [];
  for (const id of Object.keys(legal)) {
    const sp = gen.species.get(toID(id));
    if (sp && !/-Mega/.test(sp.name) && !BATTLE_ONLY.has(id)) out.push(sp.name);
  }
  return out;
}

/** The name among `names` the text is likeliest to be, if it's alike enough. */
export function closest(text: string, names: readonly string[], min = LIKE): {name: string; like: number} | null {
  if (!text.trim()) return null;
  let best: {name: string; like: number} | null = null;
  for (const name of names) {
    const like = alike(text, name);
    if (!best || like > best.like) best = {name, like};
  }
  return best && best.like >= min ? best : null;
}

/** A nature to say for a spread: one of each kind (the five that change nothing are all Serious). */
const DISTINCT = NATURES.filter(n => !['Bashful', 'Docile', 'Hardy', 'Quirky'].includes(n));

export interface StatFit {
  nature: string;
  sp: number[];
  /**
   * Stats whose number and Stat Points as read disagree (one of them misread): set from the number, or from the Stat
   * Points where no Stat Points give the number.
   */
  fixed: number;
}

/**
 * The nature and Stat Points that give the stats shown, for a species: each stat's number from its Stat Points as
 * read, else (one misread) the Stat Points that give it, or (the number misread: no Stat Points give it) its Stat
 * Points as read, for one stat at most; arrows read (`up`, `down`: STAT_IDS' indices) choose among natures that fit as
 * well. Null if no nature gives the numbers read.
 */
export function fitStats(gen: Gen, speciesName: string, card: Pick<DetailsCard, 'stats' | 'sp' | 'up' | 'down'>): StatFit | null {
  const sp = gen.species.get(toID(speciesName));
  if (!sp || !card.stats) return null;
  const stats = card.stats;
  const read = card.sp ?? [];
  let best: (StatFit & {arrows: number}) | null = null;
  for (const nature of DISTINCT) {
    const [up, down] = natureMods(gen, nature);
    const out: number[] = [];
    let fixed = 0;
    let misread = false;
    let ok = true;
    for (const [i, stat] of STAT_IDS.entries()) {
      const shown = stats[i];
      const given = read[i];
      const value = (p: number) => calcStat(gen, stat, sp.baseStats[stat], 31, p, LEVEL, nature);
      if (shown === null || shown === undefined) {
        out.push(given ?? 0);
        continue;
      }
      if (given !== null && given !== undefined && value(given) === shown) {
        out.push(given);
        continue;
      }
      // The Stat Points giving the number shown (more than one can, a lowered stat rounding down): nearest the read.
      const fits: number[] = [];
      for (let p = 0; p <= SP_MAX; p++) if (value(p) === shown) fits.push(p);
      if (!fits.length) {
        // No Stat Points give it: the number's misread (a narrow 1 missed: 121 read as 21, 5 Dec), and the Stat
        // Points read beside it say it. One such number at most: two would say it's another nature or Pokémon.
        if (given === null || given === undefined || misread) {
          ok = false;
          break;
        }
        misread = true;
        out.push(given);
        fixed++;
        continue;
      }
      fits.sort((a, b) => Math.abs(a - (given ?? 0)) - Math.abs(b - (given ?? 0)));
      out.push(fits[0]);
      fixed++;
    }
    if (!ok || out.reduce((a, b) => a + b, 0) > SP_TOTAL) continue;
    const said = (card.up ?? null) !== null || (card.down ?? null) !== null;
    const arrows = said
      ? Number(up === (card.up !== null && card.up !== undefined ? STAT_IDS[card.up] : undefined))
        + Number(down === (card.down !== null && card.down !== undefined ? STAT_IDS[card.down] : undefined))
      : Number(!up && !down) * 2;
    if (!best || fixed < best.fixed || (fixed === best.fixed && arrows > best.arrows)) best = {nature, sp: out, fixed, arrows};
  }
  return best && {nature: best.nature, sp: best.sp, fixed: best.fixed};
}

/** A species as a card shows it, and how badly it fits what's read (lower is better). */
interface Candidate {
  name: string;
  cost: number;
  stats: StatFit | null;
}

/**
 * Whether base stats could give the numbers shown at all, whatever the nature and Stat Points (HP is its base + 75 +
 * its points; the others (base + 20 + points) × 0.9 to 1.1, rounded down), one misread number aside (as fitStats
 * allows): most species are ruled out before natures are tried.
 */
function couldGive(base: Record<string, number>, stats: readonly (number | null)[]): boolean {
  const off = STAT_IDS.filter((stat, i) => {
    const v = stats[i];
    if (v === null || v === undefined) return false;
    const b = base[stat];
    return !(stat === 'hp' ? b + 75 <= v && v <= b + 75 + SP_MAX : Math.floor(0.9 * (b + 20)) <= v && v <= Math.floor(1.1 * (b + 20 + SP_MAX)));
  });
  return off.length <= 1;
}

/** What's read off the card that doesn't depend on the species: its item, if it's a Mega Stone (whose Pokémon it says). */
interface Read {
  stone?: Record<string, string>;
}

/** What the card's text and marks say against a species. */
function fit(gen: Gen, name: string, moves: DetailsCard | undefined, stats: DetailsCard | undefined, read: Read): Candidate {
  const sp = gen.species.get(toID(name))!;
  const card = moves ?? stats!;
  let cost = cardTypeCost(card.types, sp.types as readonly TypeName[]) + 2 * genderCost(card.gender, (sp.gender ?? '') as '' | 'M' | 'F' | 'N');
  // Its name, unless it's nicknamed (Latias reads much like Latios: the closer the likelier).
  const named = alike(card.name, writtenName(gen, name));
  if (named >= LIKE) cost -= 1.5 * named;
  const abilities = legal[toID(name)] ?? (Object.values(sp.abilities ?? {}) as string[]);
  if (moves?.ability && moves.ability.replace(/\W/g, '').length >= 3) {
    const like = Math.max(0, ...abilities.map(a => alike(moves.ability!, a)));
    cost += like >= 0.8 ? 0 : like >= 0.6 ? 1 : 3;
  }
  if (read.stone && !read.stone[name]) cost += 3;
  let fitted: StatFit | null = null;
  if (stats?.stats && stats.stats.filter(v => v !== null).length >= 4) {
    fitted = couldGive(sp.baseStats as unknown as Record<string, number>, stats.stats) ? fitStats(gen, name, stats) : null;
    cost += fitted ? 0.3 * fitted.fixed : 4;
  }
  return {name, cost, stats: fitted};
}

/** One of the six as read off both tabs (either can be missing), made into a set, with what's unsure about it. */
export interface GameSet {
  set: PokemonSet;
  /** What to check before saving it ("Not sure it's Latios: maybe Latias"); empty if it all read cleanly. */
  unsure: string[];
}

/** A Pokémon's name read cleanly enough to keep as its nickname: Latin letters (the recogniser's alphabet), read surely. */
const nickname = (card: DetailsCard) => (card.nameConf >= 0.85 && /^[A-Za-z][A-Za-z0-9 .'’-]{0,11}$/.test(card.name.trim()) ? card.name.trim() : undefined);

export function setFromCards(gen: Gen, moves?: DetailsCard, stats?: DetailsCard): GameSet {
  const card = moves ?? stats;
  if (!card) throw new Error('no card');
  const item = closest(moves?.item ?? '', allItems(gen));
  const read: Read = {stone: item ? (gen.items.get(toID(item.name)) as {megaStone?: Record<string, string>} | undefined)?.megaStone : undefined};
  const ranked = teamSpecies(gen).map(name => fit(gen, name, moves, stats, read)).sort((a, b) => a.cost - b.cost || a.name.length - b.name.length);
  const best = ranked[0];
  const unsure: string[] = [];
  const others = ranked.slice(1, 4).filter(c => c.cost <= best.cost + CLOSE && writtenName(gen, c.name) !== writtenName(gen, best.name));
  if (others.length) unsure.push(`Not sure it's ${best.name}: maybe ${others.map(c => c.name).join(' or ')}`);
  else if (best.cost >= 2) unsure.push(`Not sure it's ${best.name}`);
  const set: PokemonSet = {species: best.name, level: LEVEL, evs: STAT_IDS.map(() => 0), ivs: STAT_IDS.map(() => 31), moves: []};
  const nick = nickname(card);
  if (nick && alike(nick, writtenName(gen, best.name)) < LIKE) set.nickname = nick;
  if (card.gender !== 'N') set.gender = card.gender;
  if (moves) {
    const own = legal[toID(best.name)] ?? [];
    const ability = closest(moves.ability ?? '', own, 0.6) ?? closest(moves.ability ?? '', allAbilities(gen));
    if (ability) set.ability = ability.name;
    else unsure.push(`Ability not read${moves.ability ? ` (“${moves.ability}”)` : ''}`);
    if (item) set.item = item.name;
    else if (moves.item?.trim()) unsure.push(`Item not read (“${moves.item}”)`);
    for (const text of moves.moves ?? []) {
      if (!text.trim()) continue;
      const mv = closest(text, allMoves(gen));
      if (mv) set.moves.push(mv.name);
      else unsure.push(`Move not read (“${text}”)`);
    }
    if (set.moves.length < 4) unsure.push(`${set.moves.length} moves read`);
  } else unsure.push('Moves & More not read yet');
  if (best.stats) {
    set.nature = best.stats.nature;
    set.evs = best.stats.sp;
  } else if (stats?.stats) {
    unsure.push('Its stats didn’t add up: Stat Points and nature not set');
  } else unsure.push('Stats not read yet');
  return {set, unsure};
}

/** The team the two tabs show (by card, as the game orders them). */
export function setsFromDetails(gen: Gen, moves?: readonly DetailsCard[], stats?: readonly DetailsCard[]): GameSet[] {
  const n = Math.max(moves?.length ?? 0, stats?.length ?? 0);
  return Array.from({length: n}, (_, k) => setFromCards(gen, moves?.[k], stats?.[k]));
}
