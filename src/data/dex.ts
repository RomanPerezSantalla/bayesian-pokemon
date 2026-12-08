import {Generations, calcStat, toID, type GenerationNum} from '@smogon/calc';

export {toID};
export type {GenerationNum};
export type Gen = ReturnType<typeof Generations.get>;

export const STAT_IDS = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'] as const;
export type StatID = (typeof STAT_IDS)[number];
export type BoostID = Exclude<StatID, 'hp'>;
export const STAT_LABELS: Record<StatID, string> = {
  hp: 'HP', atk: 'Atk', def: 'Def', spa: 'SpA', spd: 'SpD', spe: 'Spe',
};

const gens = new Map<number, Gen>();
export function getGen(num: GenerationNum): Gen {
  let gen = gens.get(num);
  if (!gen) {
    gen = Generations.get(num);
    if (num === 0) {
      completeChampionsMoves(gen);
      addRegulationMD(gen);
      fixMegaAbilities(gen);
    }
    gens.set(num, gen);
  }
  return gen;
}

/**
 * Regulation M-D (2 Dec 2026 – 3 Mar 2027), which @smogon/calc 0.12's Champions data predates: its 23 Pokémon (24 with
 * Tatsugiri's forms), its four Megas, the items it allows again (Choice Band and Specs, Assault Vest, Weakness Policy…;
 * the in-game data's shares of those were dropped as unknown) and its Pokémon's own moves (Luster Purge went unread). All
 * from the calc's own Scarlet and Violet data, which has the Megas' stats already, with their abilities as Showdown has
 * them: Mega Heatran's Water Compaction, Mega Tatsugiri's new Special Order (+1 Sp. Atk as it comes in or evolves).
 * Remove once the calc's Champions data has them.
 */
export const REG_MD = {
  species: [
    'Porygon-Z', 'Grumpig', 'Flygon', 'Zangoose', 'Seviper', 'Kecleon', 'Regirock', 'Regice', 'Registeel', 'Regigigas',
    'Latias', 'Latias-Mega', 'Latios', 'Latios-Mega', 'Heatran', 'Heatran-Mega', 'Cryogonal', 'Cobalion', 'Terrakion',
    'Virizion', 'Regieleki', 'Regidrago', 'Dondozo', 'Tatsugiri', 'Tatsugiri-Droopy', 'Tatsugiri-Stretchy',
    'Tatsugiri-Curly-Mega', 'Tatsugiri-Droopy-Mega', 'Tatsugiri-Stretchy-Mega', 'Flamigo', 'Grafaiai',
    // In the in-game data from M-D's first days (ranked above Greninja), though not in Showdown's list then; team preview
    // shows it as Greninja (src/data/fuse.ts SHOWN_AS).
    'Greninja-Bond',
  ],
  megaAbility: {
    'Heatran-Mega': 'Water Compaction', 'Tatsugiri-Curly-Mega': 'Special Order', 'Tatsugiri-Droopy-Mega': 'Special Order',
    'Tatsugiri-Stretchy-Mega': 'Special Order',
  } as Record<string, string>,
  items: [
    'Choice Band', 'Choice Specs', 'Assault Vest', 'Weakness Policy', 'Flame Orb', 'Toxic Orb', 'Mirror Herb', 'Adrenaline Orb',
    'Heatranite', 'Latiosite', 'Latiasite', 'Tatsugirinite',
  ],
  /** Their abilities, all of them (the calc keeps only each one's first). */
  abilities: [
    'Download', 'Adaptability', 'Analytic', 'Thick Fat', 'Own Tempo', 'Gluttony', 'Levitate', 'Immunity', 'Toxic Boost',
    'Shed Skin', 'Infiltrator', 'Color Change', 'Protean', 'Clear Body', 'Sturdy', 'Ice Body', 'Light Metal', 'Slow Start',
    'Flash Fire', 'Flame Body', 'Water Compaction', 'Justified', 'Transistor', "Dragon's Maw", 'Unaware', 'Oblivious',
    'Water Veil', 'Commander', 'Storm Drain', 'Scrappy', 'Tangled Feet', 'Costar', 'Unburden', 'Poison Touch', 'Prankster',
    'Battle Bond',
  ],
  /**
   * The moves they learn in Scarlet and Violet that no Pokémon in Champions before learnt there: the rest of theirs
   * Champions has already, or left out for everyone (Tera Blast, Swift, Take Down… 43 of them).
   */
  moves: [
    'Luster Purge', 'Mist Ball', 'Magma Storm', 'Crush Grip', 'Thunder Cage', 'Dragon Energy', 'Order Up', 'Doodle',
    'Conversion', 'Conversion 2',
  ],
};

/**
 * Megas whose ability @smogon/calc 0.12's Champions data has wrong (its regular forme's), as the game's Battle Data has
 * them, every one of each (6 Dec: Mega Skarmory was taken to have Keen Eye). Remove once the calc has them right.
 */
export const MEGA_ABILITY_FIXES: Record<string, string> = {'Skarmory-Mega': 'Stalwart', 'Hawlucha-Mega': 'No Guard'};

function fixMegaAbilities(gen: Gen) {
  type Specie = NonNullable<ReturnType<Gen['species']['get']>>;
  const store = gen.species;
  const fixed = new Map<string, Specie>();
  for (const [name, ability] of Object.entries(MEGA_ABILITY_FIXES)) {
    const s = store.get(toID(name));
    if (s) fixed.set(s.id, {...s, abilities: {0: ability}} as Specie);
  }
  (gen as unknown as {species: unknown}).species = {
    get: (id: Parameters<typeof store.get>[0]) => fixed.get(id) ?? store.get(id),
    *[Symbol.iterator]() {
      for (const s of store) yield fixed.get(s.id) ?? s;
    },
  } as typeof store;
}

/** What the calc's Champions tables don't have yet, put in front of them (see REG_MD). */
function addRegulationMD(gen: Gen) {
  const sv = Generations.get(9);
  type Entry = {id: string};
  const extend = <T extends Entry>(store: Iterable<T> & {get(id: string): T | undefined}, extra: T[]) => {
    const more = new Map(extra.filter(x => !store.get(x.id)).map(x => [x.id, x]));
    if (!more.size) return store;
    return {
      get: (id: string) => store.get(id) ?? more.get(id),
      *[Symbol.iterator]() {
        yield* store;
        yield* more.values();
      },
    } as typeof store;
  };
  const species = REG_MD.species.map(name => {
    const s = sv.species.get(toID(name));
    if (!s) return undefined;
    const ability = REG_MD.megaAbility[name];
    return ability ? {...s, abilities: {0: ability}} : s;
  }).filter((s): s is NonNullable<typeof s> => !!s);
  const items = REG_MD.items.map(name => sv.items.get(toID(name))).filter((i): i is NonNullable<typeof i> => !!i);
  const abilities = REG_MD.abilities.map(name => sv.abilities.get(toID(name))).filter((a): a is NonNullable<typeof a> => !!a);
  abilities.push({kind: 'Ability', id: 'specialorder', name: 'Special Order'} as unknown as (typeof abilities)[number]);
  const moves = REG_MD.moves.map(name => sv.moves.get(toID(name))).filter((m): m is NonNullable<typeof m> => !!m);
  const g = gen as unknown as Record<'species' | 'items' | 'abilities' | 'moves', unknown>;
  g.species = extend(gen.species, species as unknown as Parameters<typeof extend>[1]);
  g.items = extend(gen.items, items as unknown as Parameters<typeof extend>[1]);
  g.abilities = extend(gen.abilities, abilities as unknown as Parameters<typeof extend>[1]);
  g.moves = extend(gen.moves, moves as unknown as Parameters<typeof extend>[1]);
}

/**
 * @smogon/calc 0.12's Champions data has 86 moves with no category. The 75 status moves among them
 * are fine (a move with no category and no power is a status move here), but the 11 attacking ones
 * have no type, contact or hit count either, so the calc deals 0 with them: Metal Claw, and ten no
 * Pokémon in Champions can learn (Anchor Shot, Bolt Beak, Triple Dive…) that are in its list all
 * the same. They're filled in from the calc's own gen 9 data, which has them whole, keeping
 * Champions' changes (Anchor Shot's 90 power).
 */
function completeChampionsMoves(gen: Gen) {
  const sv = Generations.get(9);
  for (const m of gen.moves) {
    if (m.type) continue;
    const full = sv.moves.get(m.id);
    if (!full) continue;
    const rec = m as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries(full)) if (rec[k] === undefined) rec[k] = structuredClone(v);
    rec.flags = {...full.flags, ...m.flags};
  }
}

/** Champions (gen 0 in @smogon/calc) uses Stat Points instead of EVs. */
export const usesStatPoints = (gen: Gen) => gen.num === 0;
export const evCap = (gen: Gen) => (usesStatPoints(gen) ? 32 : 252);
export const evBudget = (gen: Gen) => (usesStatPoints(gen) ? 66 : 510);

export function species(gen: Gen, name: string) {
  return gen.species.get(toID(name));
}

export function move(gen: Gen, name: string) {
  return gen.moves.get(toID(name));
}

export function isStatusMove(gen: Gen, name: string) {
  const m = move(gen, name);
  if (!m) return false;
  return m.category === 'Status' || (!m.category && !m.basePower);
}

export function isDamagingMove(gen: Gen, name: string) {
  const m = move(gen, name);
  return !!m && !isStatusMove(gen, name);
}

export function isSpreadMove(gen: Gen, name: string) {
  const t = move(gen, name)?.target;
  return t === 'allAdjacentFoes' || t === 'allAdjacent';
}

export function natureMods(gen: Gen, nature: string): [StatID | undefined, StatID | undefined] {
  const n = gen.natures.get(toID(nature));
  if (!n || n.plus === n.minus) return [undefined, undefined];
  return [n.plus as StatID, n.minus as StatID];
}

/** Final (unboosted) stats for a species with a nature and EVs / Stat Points. */
/** How plausible an alignment (nature) is for a spread of stat points when nobody told us. */
export function alignmentFit(gen: Gen, nature: string, sp: number[]) {
  const [up, down] = natureMods(gen, nature);
  if (!up || !down) return 0.3;
  const u = STAT_IDS.indexOf(up);
  const d = STAT_IDS.indexOf(down);
  let c = 1;
  if (sp[d] >= 12) c *= 0.03;
  if (sp[u] >= 12) c *= 4;
  // Raising a stat with nothing in it, Speed too (a Jolly with no Speed is as odd as an Impish with no Defense).
  else if (sp[u] === 0) c *= 0.3;
  return c;
}

export function computeStats(
  gen: Gen,
  speciesName: string,
  nature: string,
  evs: ArrayLike<number>,
  level: number,
  ivs?: ArrayLike<number>,
): number[] {
  const sp = species(gen, speciesName);
  if (!sp) return [0, 0, 0, 0, 0, 0];
  return STAT_IDS.map((stat, i) =>
    calcStat(gen, stat, sp.baseStats[stat], ivs ? ivs[i] : 31, evs[i], level, nature),
  );
}

let sortedCache = new Map<string, string[]>();
function sortedNames(gen: Gen, kind: 'species' | 'moves' | 'items' | 'abilities'): string[] {
  const key = `${gen.num}:${kind}`;
  let names = sortedCache.get(key);
  if (!names) {
    names = [];
    for (const rec of gen[kind] as Iterable<{name: string}>) names.push(rec.name);
    names.sort();
    sortedCache.set(key, names);
  }
  return names;
}
export const allSpecies = (gen: Gen) => sortedNames(gen, 'species');
export const allMoves = (gen: Gen) => sortedNames(gen, 'moves');
export const allItems = (gen: Gen) => sortedNames(gen, 'items');
export const allAbilities = (gen: Gen) => sortedNames(gen, 'abilities');

/** Names with a hyphen of their own, not a forme's. */
const HYPHENATED = new Set(['hooh', 'porygonz', 'jangmoo', 'hakamoo', 'kommoo', 'chiyu', 'tinglu', 'chienpao', 'wochien']);

/**
 * What Champions' text and screens call a species: without its forme ("Floette" for Floette-Eternal, which the calc
 * lists without a base species; "Arcanine" for Arcanine-Hisui; "Garchomp" for Garchomp-Mega-Z), Porygon-Z and the
 * like whole.
 */
export function writtenName(gen: Gen, name: string): string {
  const sp = gen.species.get(toID(name));
  if (sp?.baseSpecies && sp.baseSpecies !== sp.name) return writtenName(gen, sp.baseSpecies);
  const full = sp?.name ?? name;
  const dash = full.indexOf('-');
  return dash > 0 && !HYPHENATED.has(toID(full)) ? full.slice(0, dash) : full;
}

export const NATURES = [
  'Adamant', 'Bashful', 'Bold', 'Brave', 'Calm', 'Careful', 'Docile', 'Gentle', 'Hardy', 'Hasty', 'Impish', 'Jolly',
  'Lax', 'Lonely', 'Mild', 'Modest', 'Naive', 'Naughty', 'Quiet', 'Quirky', 'Rash', 'Relaxed', 'Sassy', 'Serious', 'Timid',
];

export const TYPES = [
  'Normal', 'Fire', 'Water', 'Electric', 'Grass', 'Ice', 'Fighting', 'Poison', 'Ground', 'Flying', 'Psychic', 'Bug',
  'Rock', 'Ghost', 'Dragon', 'Dark', 'Steel', 'Fairy', 'Stellar',
];

const SPRITES = 'https://play.pokemonshowdown.com/sprites/gen5/';
/** The calc's Aegislash is Aegislash-Blade with two formes of its own; Showdown draws Shield as plain Aegislash. */
const SPRITE_IDS: Record<string, string> = {
  'Aegislash-Blade': 'aegislash-blade', 'Aegislash-Shield': 'aegislash', 'Aegislash-Both': 'aegislash',
};

/**
 * Showdown sprite URLs (hotlinked), best first: the forme's own, then its regular forme's, for the new Megas
 * Showdown hasn't drawn yet (Mega Malamar, Mega Raichu X…). The UI shows letters if none loads.
 */
export function spriteUrls(gen: Gen, speciesName: string): string[] {
  const sp = species(gen, speciesName);
  const name = sp?.name ?? speciesName;
  if (SPRITE_IDS[name]) return [`${SPRITES}${SPRITE_IDS[name]}.png`];
  // Showdown names a forme's sprite base-forme. Champions' data has Floette-Mega come from Floette-Eternal and makes
  // Floette-Eternal a species of its own, so the base can come from gen 9's data, where both are Floette's.
  const base = [sp?.baseSpecies, species(getGen(9), name)?.baseSpecies].find(b => b && name.startsWith(`${b}-`));
  if (!base) return [`${SPRITES}${toID(name)}.png`];
  return [`${SPRITES}${toID(base)}-${toID(name.slice(base.length + 1))}.png`, `${SPRITES}${toID(base)}.png`];
}
