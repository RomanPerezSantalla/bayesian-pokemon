/**
 * Battles started from team preview as the screen reader sees it (src/screen/preview.ts): their six, the team of
 * yours whose names are on screen (standing by, whose types and gender marks are), then the four you picked. Nothing to tap: the battle opens while you choose, and
 * the game's first lines take it from there, leads included (yours too, so your entry abilities meet theirs).
 * Team preview missed (capturing started late, the page reloaded): the battle opens at the first "… sent out …!",
 * with theirs added as they're named (see narration/misread.ts).
 */
import {allSpecies, getGen, REG_MD, species as dexSpecies, toID, writtenName, type Gen} from '../data/dex';
import {loadFormat, loadFormatIndex, type FormatData, type FormatInfo} from '../data/format';
import type {PokemonSet} from '../data/paste';
import {createBattle} from '../engine/battle';
import {preMegaSpecies} from '../engine/likelihood';
import type {Battle} from '../engine/types';
import {learnLooks} from '../screen/learnt';
import {genderCost, placeOurs, typeCost, type IconGuess, type OurLook, type Shown, type TypeName} from '../screen/preview';
import {onReadings, type Reading} from '../screen/reader';
import {alike} from '../screen/vision';
import {seenTheirs} from './battle/narration/misread';
import {similarity, squash} from './battle/narration/text';
import {useStore, type SavedTeam} from '../state/store';
import {testLog} from '../testlog';
import {toPreviewName} from './picks';

type Preview = Extract<Reading, {kind: 'preview'}>;
type Looks = Extract<Reading, {kind: 'looks'}>;

/** Where Setup keeps the format last played. */
export const LAST_FORMAT = 'bayesian-battle:last-format';
/** How much the ladder's usage counts against an icon's fit: a species used e times as much makes up this much. */
const PRIOR = 0.015;
/** Usage below this share of the most used species' counts as this (a species never seen on the ladder still can be). */
const RAREST = 0.001;
/** A guess this much better than the next species' is sure. */
const SURE_BY = 0.08;
/** Pokémon new in the regulation (src/data/dex.ts), which no usage data has yet. */
const NEWCOMERS = new Set(REG_MD.species.filter(n => !/-Mega/.test(n)));

/**
 * The ladder's usage of a species for team preview, as a share of the most used one's. One new in the regulation that
 * the data doesn't have yet counts as a middling one (the median), not as one never used (2 Dec: Dondozo, at a tie with
 * Inteleon on looks, was taken for it until sent out).
 */
export function previewUsageOf(usage: Readonly<Record<string, number>>): (name: string) => number {
  const v = Object.values(usage).sort((a, b) => a - b);
  const most = Math.max(v[v.length - 1] ?? 0, 1e-9);
  const middling = v.length ? v[v.length >> 1] : 0;
  return name => (usage[name] ?? (NEWCOMERS.has(name) ? middling : 0)) / most;
}
/** A name read on screen this alike to a Pokémon's (nickname or species) is taken as it. */
const NAME_LIKE = 0.75;
/** Choosing and standing by take three minutes at most: a team preview later than that is another battle's. */
const PREVIEW_MS = 3 * 60_000;

/** One of their six as read: the likeliest species, whether it stood out, and the others it might be. */
export interface TheirGuess {
  name: string;
  sure: boolean;
  alts: string[];
}

/**
 * The team-preview name for a species the icons were matched to: as the format's data lists it ("Aegislash" for
 * Aegislash-Shield), a forme that differs in looks only as its species (Vivillon-Fancy is Vivillon), else as it is.
 */
export function previewNameOf(fmt: FormatData, gen: Gen, species: string): string {
  const listed = toPreviewName(fmt, gen, species, {prefix: false});
  if (listed && fmt.preview[listed]) return listed;
  const sp = dexSpecies(gen, species);
  const base = sp?.baseSpecies ? dexSpecies(gen, sp.baseSpecies) : undefined;
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  if (sp && base && fmt.preview[base.name] && same(sp.types, base.types) && same(sp.baseStats, base.baseStats) && same(sp.abilities, base.abilities)) {
    return base.name;
  }
  return listed ?? species;
}

/**
 * Their six from the icons' guesses: each slot's likeliest species, the ladder's usage breaking near ties, one of
 * each species (Species Clause: the surest slots choose first).
 */
export function chooseTheirs(theirs: IconGuess[][], nameOf: (species: string) => string, usage: (name: string) => number): TheirGuess[] {
  const options = theirs.map(guesses => {
    const byName = new Map<string, number>();
    for (const g of guesses) {
      const name = nameOf(g.name);
      const score = g.cost - PRIOR * Math.log(Math.max(RAREST, usage(name)));
      if (!byName.has(name) || score < byName.get(name)!) byName.set(name, score);
    }
    return [...byName.entries()].map(([name, score]) => ({name, score})).sort((a, b) => a.score - b.score);
  });
  const margin = (k: number) => (options[k][1]?.score ?? Infinity) - (options[k][0]?.score ?? Infinity);
  const order = options.map((_, k) => k).sort((a, b) => margin(b) - margin(a));
  const taken = new Set<string>();
  const out: TheirGuess[] = theirs.map(() => ({name: '', sure: false, alts: []}));
  for (const k of order) {
    const left = options[k].filter(o => !taken.has(toID(o.name)));
    const best = left[0];
    if (!best) continue;
    taken.add(toID(best.name));
    out[k] = {
      name: best.name,
      sure: (left[1]?.score ?? Infinity) - best.score >= SURE_BY,
      alts: options[k].filter(o => o.name !== best.name).slice(0, 4).map(o => o.name),
    };
  }
  return out;
}

/**
 * How much the icons standing by count against those while choosing, in one team preview. Choosing, theirs are on solid
 * panels; standing by, the panels let the stage show through, its flames behind the bottom ones (2 Dec: Charizard 0.57
 * to Talonflame's 0.75 while choosing, then three readings standing by, two for a shiny Talonflame, the last of them
 * taken, so Talonflame until it was sent out).
 */
export const STANDBY_WEIGHT = 0.25;

/**
 * One team preview's icon readings so far, each screen's apart: per slot, each species' cost summed over the screen's
 * readings (one that doesn't list it counts it at its worst listed, `floor` those summed), and how many readings.
 */
export type IconEvidence = Partial<Record<'select' | 'standby', {costs: Map<string, number>[]; floor: number[]; n: number}>>;

/** The evidence with one more reading of `screen` in. */
export function addReading(prev: IconEvidence | null | undefined, screen: 'select' | 'standby', theirs: readonly IconGuess[][]): IconEvidence {
  const was = prev?.[screen];
  const worst = theirs.map(guesses => Math.max(...guesses.map(g => g.cost)));
  const costs = theirs.map((guesses, k) => {
    const sums = new Map(was?.costs[k]);
    const listed = new Map(guesses.map(g => [g.name, g.cost]));
    for (const [name, sum] of sums) sums.set(name, sum + (listed.get(name) ?? worst[k]));
    for (const [name, cost] of listed) if (!sums.has(name)) sums.set(name, (was?.floor[k] ?? 0) + cost);
    return sums;
  });
  return {...prev, [screen]: {costs, floor: worst.map((w, k) => (was?.floor[k] ?? 0) + w), n: (was?.n ?? 0) + 1}};
}

/** The readings as one guess a slot: each screen's mean cost per species, standing by's counting STANDBY_WEIGHT. */
export function evidenceGuesses(e: IconEvidence): IconGuess[][] {
  const screens = (['select', 'standby'] as const).flatMap(s => (e[s] ? [{ev: e[s]!, w: s === 'standby' ? STANDBY_WEIGHT : 1}] : []));
  const total = screens.reduce((t, s) => t + s.w, 0);
  return (screens[0]?.ev.costs ?? []).map((_, k) => {
    const names = new Set(screens.flatMap(s => [...s.ev.costs[k].keys()]));
    return [...names].map(name => ({
      name,
      shiny: false,
      cost: screens.reduce((t, s) => t + (s.w * (s.ev.costs[k].get(name) ?? s.ev.floor[k])) / s.ev.n, 0) / total,
    })).sort((a, b) => a.cost - b.cost);
  });
}

/**
 * The saved team whose Pokémon the names read on screen are (a nickname in another alphabet can't be read: most of
 * them is enough), and which of its Pokémon each place on screen is. The game lists a Mega or a regional forme by its
 * species' name ("Garchomp" for Garchomp-Mega-Z, "Arcanine" for Arcanine-Hisui).
 */
export function teamFor(teams: readonly SavedTeam[], names: readonly string[], gen: Gen): {team: SavedTeam; order: number[]; named: boolean[]} | null {
  let best: {team: SavedTeam; order: number[]; named: boolean[]; hits: number} | null = null;
  for (const team of teams) {
    const order: number[] = names.map(() => -1);
    const free = new Set(team.sets.map((_, i) => i));
    let hits = 0;
    names.forEach((read, k) => {
      let pick: {i: number; score: number} | null = null;
      for (const i of free) {
        const set = team.sets[i];
        const shown = [set.nickname, set.species, writtenName(gen, set.species)];
        const score = Math.max(...shown.filter((n): n is string => !!n).map(n => alike(read, n)));
        if (!pick || score > pick.score) pick = {i, score};
      }
      if (pick && pick.score >= NAME_LIKE) {
        order[k] = pick.i;
        free.delete(pick.i);
        hits++;
      }
    });
    const named = order.map(i => i >= 0);
    // Those not read: the ones left, in order.
    const rest = [...free];
    for (let k = 0; k < order.length; k++) if (order[k] < 0) order[k] = rest.shift() ?? -1;
    if (hits >= Math.min(3, names.length) && (!best || hits > best.hits)) best = {team, order, named, hits};
  }
  return best && {team: best.team, order: best.order, named: best.named};
}

/** The team's Pokémon brought, from each place's number on the standby screen (none: not brought). */
export function broughtFrom(picks: readonly (number | null)[], order: readonly number[]): number[] {
  return picks.map((p, k) => ({p, i: order[k] ?? k})).filter(x => x.p !== null && x.i >= 0).map(x => x.i).sort((a, b) => a - b);
}

/** One of a team as team preview shows it: its types before Mega Evolving, its gender if the set or species fixes it. */
export function shownAs(gen: Gen, set: PokemonSet): Shown {
  const sp = dexSpecies(gen, preMegaSpecies(gen, set.species)) ?? dexSpecies(gen, set.species);
  return {types: (sp?.types ?? []) as TypeName[], gender: set.gender ?? (sp?.gender as Shown['gender'] | undefined) ?? ''};
}

/** Formes that only exist in battle, which team preview shows as their regular forme (as scripts/build-icons.mjs has them). */
const BATTLE_ONLY = /-(Mega|Gmax|Blade|Both|Hero|Busted|Hangry|Sunny|Rainy|Snowy)(-|$)/;
const shownByFormat = new WeakMap<FormatData, Map<string, string[]>>();

/**
 * The species (as the icon table names them) team preview shows under a name of the format's: Aegislash for
 * Aegislash-Shield, a forme that differs in looks only as its species (previewNameOf).
 */
export function speciesShownAs(fmt: FormatData, gen: Gen, name: string): string[] {
  let byName = shownByFormat.get(fmt);
  if (!byName) {
    byName = new Map();
    for (const s of allSpecies(gen)) {
      if (BATTLE_ONLY.test(s)) continue;
      const shown = previewNameOf(fmt, gen, s);
      byName.set(shown, [...(byName.get(shown) ?? []), s]);
    }
    shownByFormat.set(fmt, byName);
  }
  return byName.get(name) ?? [];
}

/** A species' types and gender as team preview shows them, from the dex. */
function shownSpecies(gen: Gen, name: string): Shown | null {
  const sp = dexSpecies(gen, name);
  return sp ? {types: sp.types as TypeName[], gender: (sp.gender ?? '') as Shown['gender']} : null;
}

/** A look to learn: of which species (the icon table's name), its colours packed; `slot`: whose it was. */
export interface LookToLearn {
  name: string;
  colours: string;
  slot: number;
}

/**
 * What a battle teaches of species' looks: each of their six it has shown (`slots`: those of them to go by), as each
 * species shown by its name whose types and gender fit its type symbols and gender mark. One put right from a name
 * misread teaches nothing (2 Dec: a Greninja's slot took "Torkoal", a Heatran's HP box misread): its symbols don't fit.
 */
export function theirLooksToLearn(b: Battle, gen: Gen, shownAs: (name: string) => string[], slots: Iterable<number> = seenTheirs(b)): LookToLearn[] {
  const out: LookToLearn[] = [];
  for (const k of slots) {
    const look = b.oppLooks?.[k];
    const name = b.oppPreview[k];
    if (!look || !name) continue;
    for (const s of shownAs(name)) {
      const shown = shownSpecies(gen, s);
      if (shown && typeCost(look, shown.types) < 1 && genderCost(look.gender, shown.gender) === 0) out.push({name: s, colours: look.colours, slot: k});
    }
  }
  return out;
}

/**
 * What our icons while choosing teach (`ours`: by place, packed colours): each place whose name was read, as the
 * species of the team's Pokémon it is (before Mega Evolving: team preview shows that), and any other the game shows
 * by the same name looking the same (Aegislash-Shield for Aegislash).
 */
export function ourLooksToLearn(ours: readonly (string | null)[], placed: Placed, sets: readonly PokemonSet[], gen: Gen,
  shownAs: (name: string) => string[], previewName: (species: string) => string): LookToLearn[] {
  const out: LookToLearn[] = [];
  if (placed.by !== 'names' || !placed.named) return out;
  ours.forEach((colours, k) => {
    const set = sets[placed.order[k]];
    if (!colours || !placed.named?.[k] || !set) return;
    const species = preMegaSpecies(gen, set.species);
    const listed = shownAs(previewName(species));
    // As the dex has it, else as the first it's shown as ("Aegislash" is Aegislash-Shield).
    const own = shownSpecies(gen, species) ?? (listed.length ? shownSpecies(gen, listed[0]) : null);
    if (!own) return;
    const same = (s: string) => {
      const shown = shownSpecies(gen, s);
      return !!shown && shown.types.join() === own.types.join() && (shown.gender === own.gender || !shown.gender || !own.gender);
    };
    const names = new Set([...(dexSpecies(gen, species) ? [species] : []), ...listed.filter(same)]);
    for (const name of names) out.push({name, colours, slot: k});
  });
  return out;
}

/** A team whose six fit the places standing by worse than this, a place on average, isn't the one shown. */
const LOOKS_FIT = 0.6;

/**
 * Standing by, where no names are shown: the saved team the six are, by their type symbols and gender marks, and which
 * of its Pokémon each place is (`near`: other ways of matching them the screen can't tell from it).
 */
export function teamFromLooks(teams: readonly SavedTeam[], looks: readonly OurLook[], gen: Gen): {team: SavedTeam; order: number[]; near: number[][]} | null {
  let best: {team: SavedTeam; order: number[]; near: number[][]; cost: number} | null = null;
  for (const team of teams) {
    const placed = placeOurs(looks, team.sets.map(set => shownAs(gen, set)));
    if (placed && placed.cost <= LOOKS_FIT * looks.length && (!best || placed.cost < best.cost)) best = {team, ...placed};
  }
  return best && {team: best.team, order: best.order, near: best.near};
}

/**
 * Which of the team each place is, and how that's known (names read; types and gender marks, with matchings as good).
 * `named`: by names, the places whose own name was read (the others are those left over).
 */
export interface Placed {
  order: number[];
  by: 'names' | 'looks';
  near?: number[][];
  named?: boolean[];
}

/**
 * The four brought, from their numbers standing by, where it's known which of the team each place is; not if the
 * screen can't tell apart two of the team where one was picked and the other wasn't.
 */
export function broughtBy(picks: readonly (number | null)[], placed: Placed): number[] | undefined {
  const brought = broughtFrom(picks, placed.order);
  const same = (o: number[]) => broughtFrom(picks, o).join() === brought.join();
  return (placed.near ?? []).every(same) ? brought : undefined;
}

/** The format the header names ("Double Battle", "Single Battle"), else the one last played. */
export function formatFor(header: string, formats: readonly FormatInfo[], fallback: string): string {
  const type = /single/i.test(header) ? 'singles' : /double/i.test(header) ? 'doubles' : null;
  const last = formats.find(f => f.id === fallback);
  if (!type || last?.gameType === type) return last?.id ?? fallback;
  return formats.find(f => f.gameType === type)?.id ?? fallback;
}

function lastFormat(): string {
  try {
    return localStorage.getItem(LAST_FORMAT) ?? 'champions-doubles';
  } catch {
    return 'champions-doubles';
  }
}

/** The battle made from the team preview last seen (which of its team each place is, if known): updated as more is read, until it's under way. */
let made: {id: string; at: number; theirs: string[]; teamId: string; placed?: Placed; icons?: IconEvidence} | null = null;
/** No battle under way on screen: none yet, or the last one has ended. */
let over = true;
/** When the battle's text was last read. */
let lastLine = 0;
/** No text for this long: whatever was under way is over (its end missed), and team preview can start the next. */
const QUIET_MS = 2 * 60_000;

const ENDED = /has ended due to|you lost to|you defeated|won the battle/i;

/**
 * The species a "… sent out X and Y!" line names (theirs: yours are "Go! …!"), titles off ("Sneasler the Rank
 * Master"); null if it isn't one, or a name isn't any species. `species`: the names to match against, `written`: as
 * the game writes each ("Floette" for Floette-Eternal).
 */
export function sentOut(text: string, species: readonly string[], written: (species: string) => string = s => s): string[] | null {
  const m = /^(.+?) sent out (.+?)!*$/i.exec(text.trim());
  if (!m) return null;
  const names = m[2].split(/\s+and\s+/i).map(n => n.replace(/\s+the\s+.*$/i, '').trim()).filter(Boolean);
  const out: string[] = [];
  for (const n of names) {
    let best: {name: string; score: number} | null = null;
    for (const s of species) {
      const score = similarity(squash(n), squash(written(s)));
      if (!best || score > best.score) best = {name: s, score};
    }
    if (!best || best.score < 0.8) return null;
    out.push(best.name);
  }
  return out.length ? out : null;
}

/** Species that can be sent out: no Megas (they're sent out as themselves), a species' own forme before its others. */
const sendable = (gen: Gen) => allSpecies(gen).filter(n => !/-(Mega|Gmax)/.test(n))
  .sort((a, b) => Number(!!gen.species.get(toID(a))?.baseSpecies) - Number(!!gen.species.get(toID(b))?.baseSpecies));

/**
 * Battles made from team preview, from now on (while the reader reads); and species' looks learnt from them, theirs as
 * the battle on screen shows each of their six.
 */
export function startAutoBattles(): () => void {
  let queue = Promise.resolve();
  const stop = onReadings((items, at) => {
    for (const r of items) {
      if (r.kind === 'preview') queue = queue.then(() => take(r, at)).catch(err => testLog('screen-preview', {error: String(err)}));
      else if (r.kind === 'looks') queue = queue.then(() => looked(r, at)).catch(err => testLog('screen-looks', {error: String(err)}));
      else if (r.kind === 'message') queue = queue.then(() => lateStart(r.text, at)).catch(err => testLog('screen-preview', {error: String(err)}));
    }
  });
  const unwatch = useStore.subscribe((state, prev) => {
    const b = state.current;
    if (b && b !== prev.current && b.oppLooks) learnTheirs(b).catch(err => testLog('screen-looks', {error: String(err)}));
  });
  return () => {
    stop();
    unwatch();
  };
}

/** Their slots learnt from already, `battle:slot`: a slot is learnt from once, when first shown. */
const learntFrom = new Set<string>();

/** Their six the battle shows that it hasn't learnt from yet: each teaches its species' look (theirLooksToLearn). */
async function learnTheirs(b: Battle) {
  const slots = [...seenTheirs(b)].filter(k => b.oppLooks?.[k] && !learntFrom.has(`${b.id}:${k}`));
  if (!slots.length) return;
  for (const k of slots) learntFrom.add(`${b.id}:${k}`);
  const fmt = await loadFormat(b.formatId);
  const gen = getGen(fmt.gen);
  const looks = theirLooksToLearn(b, gen, n => speciesShownAs(fmt, gen, n), slots);
  const added = learnLooks(looks);
  testLog('screen-looks', {battle: b.id, learnt: looks.map(l => `${l.slot}:${l.name}`), added, skipped: slots.filter(k => !looks.some(l => l.slot === k))});
}

/**
 * Team preview looked at closely: their six's looks kept in the battle made from it (to learn from as it shows them),
 * and ours learnt straight away where the names said which of the team each is.
 */
async function looked(r: Looks, at: number) {
  const st = useStore.getState();
  const b = made && at - made.at < PREVIEW_MS && st.current?.id === made.id ? st.current : null;
  if (!made || !b || b.events.some(e => e.kind === 'action')) return;
  if (r.theirs.length === b.oppPreview.length) st.updateBattle(b.id, x => ({...x, oppLooks: r.theirs}));
  const team = st.teams.find(t => t.id === made?.teamId);
  if (!team || !made.placed) return;
  const fmt = await loadFormat(b.formatId);
  const gen = getGen(fmt.gen);
  const looks = ourLooksToLearn(r.ours, made.placed, team.sets, gen, n => speciesShownAs(fmt, gen, n), s => previewNameOf(fmt, gen, s));
  const added = learnLooks(looks);
  testLog('screen-looks', {battle: b.id, ours: looks.map(l => `${l.slot}:${l.name}`), added});
}

/**
 * A battle's text with none under way (team preview not seen): the battle opens at the first "… sent out …!" with the
 * ones it names, as many of theirs as are known so far.
 */
async function lateStart(text: string, at: number) {
  lastLine = at;
  if (ENDED.test(text)) {
    over = true;
    return;
  }
  if (!over || !/ sent out /i.test(text)) return;
  const st = useStore.getState();
  if (!st.teams.length) return;
  const fmt = await loadFormat(lastFormat());
  const gen = getGen(fmt.gen);
  const named = sentOut(text, sendable(gen), s => writtenName(gen, s));
  if (!named) return;
  const theirs = named.map(s => previewNameOf(fmt, gen, s));
  const team = st.teams.find(t => t.id === made?.teamId) ?? st.teams[0];
  const b = createBattle(fmt, team.sets, theirs, label(theirs));
  made = {id: b.id, at, theirs, teamId: team.id, placed: made?.teamId === team.id ? made.placed : undefined};
  over = false;
  st.addBattle(b);
  st.setView({page: 'battle', battleId: b.id});
  testLog('screen-preview', {late: b.id, format: fmt.id, theirs, team: team.name});
}

async function take(r: Preview, at: number) {
  const st = useStore.getState();
  if (!st.teams.length) return;
  const fmt = await loadFormat(formatFor(r.header, await loadFormatIndex(), lastFormat()));
  const gen = getGen(fmt.gen);
  const usage = previewUsageOf(fmt.previewUsage);
  const choose = (guesses: IconGuess[][]) => chooseTheirs(guesses, s => previewNameOf(fmt, gen, s), usage);
  if (r.theirs.some(g => !g.length)) return;
  const alone = choose(r.theirs);
  if (alone.some(t => !t.name)) return;

  const cur = st.current;
  const differ = made ? alone.filter((t, k) => t.name !== made!.theirs[k]).length : 6;
  // The same team preview (choosing, then standing by): the battle made from it, if nothing's logged in it yet.
  const open = made && at - made.at < PREVIEW_MS && cur?.id === made.id && cur.formatId === fmt.id && differ < 3
    && !cur.events.some(e => e.kind === 'action') ? cur : null;
  // Their six from all of this team preview's readings, not just this one's.
  const icons = addReading(open ? made?.icons : null, r.screen, r.theirs);
  const theirs = open ? choose(evidenceGuesses(icons)) : alone;
  if (theirs.some(t => !t.name)) return;
  const six = theirs.map(t => t.name);
  const read = theirs.map(({alts, sure}) => ({alts, sure}));
  // Standing by, never seen choosing, in the middle of a battle: not team preview (the info screen on a Pokémon, one
  // crimson panel, once passed for it and opened a battle against six it made up).
  if (!open && !over && r.screen === 'standby' && at - lastLine < QUIET_MS) {
    testLog('screen-preview', {ignored: r.screen, why: 'a battle under way'});
    return;
  }
  const found = r.names ? teamFor(st.teams, r.names, gen) : null;
  const byId = (id?: string) => st.teams.find(t => t.id === id);
  // Standing by no names are shown: the six's type symbols and gender marks say which team (in the same team preview,
  // the one already taken) and which of its Pokémon each place is.
  const pool = open ? st.teams.filter(t => t.id === made?.teamId) : st.teams;
  const looked = !found && r.ours ? teamFromLooks(pool, r.ours, gen) : null;
  // The team the names or looks on screen are; else the one already taken; else the last one.
  const team = (open ? byId(made?.teamId) : (found ?? looked)?.team) ?? byId(made?.teamId) ?? st.teams[0];
  // Which of it each place is: by the names (now, or earlier in this team preview), else by the looks, else as last
  // known for this team (its order in the game stays); not known otherwise, and then nothing's taken as brought: in
  // the saved team's order, the numbers named the wrong four (28 Nov: Arcanine-Hisui for Gliscor).
  const earlier = made && team.id === made.teamId ? made.placed : undefined;
  const placed: Placed | undefined = found?.team.id === team.id ? {order: found.order, by: 'names', named: found.named}
    : earlier?.by === 'names' ? earlier
    : looked?.team.id === team.id ? {order: looked.order, by: 'looks', near: looked.near}
    : earlier;
  const brought = r.picks && placed ? broughtBy(r.picks, placed) : undefined;

  if (open && made) {
    // The same team preview, read again or standing by: what's new goes in (their six only while nothing's logged).
    const id = made.id;
    made = {...made, at, theirs: six, teamId: team.id, placed, icons};
    over = false;
    st.updateBattle(id, b => {
      const next: Battle = {...b, oppPreview: six, oppRead: read, label: label(six)};
      if (brought?.length) next.brought = brought;
      return next;
    });
    testLog('screen-preview', {updated: id, screen: r.screen, theirs: six, team: team.name, brought, by: placed?.by});
    return;
  }
  const b: Battle = {...createBattle(fmt, team.sets, six, label(six)), oppRead: read};
  if (brought?.length) b.brought = brought;
  made = {id: b.id, at, theirs: six, teamId: team.id, placed, icons};
  over = false;
  st.addBattle(b);
  st.setView({page: 'battle', battleId: b.id});
  testLog('screen-preview', {made: b.id, screen: r.screen, format: fmt.id, theirs: six, read, team: team.name, brought, by: placed?.by});
}

const label = (six: string[]) => `vs ${six.slice(0, 3).join(', ')}`;
