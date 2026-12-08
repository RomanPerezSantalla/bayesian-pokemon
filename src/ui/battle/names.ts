import type {MonSummary} from '../../engine/worker';
import type {Battle, MonRef, Snapshot} from '../../engine/types';

/** What to call a Pokémon on screen: nickname for mine, current forme for theirs. */
export function monLabel(battle: Battle, mons: (MonSummary | null)[] | undefined, ref: MonRef, live: Snapshot = battle.live) {
  if (ref.side === 'me') {
    const s = battle.myTeam[ref.slot];
    // A Mega named in the team, not evolved (yet): by its own name ("Slowbro", not "Slowbro-Mega").
    return s ? s.nickname || (live.mons[`me${ref.slot}`]?.mega ? s.species : s.species.replace(/-Mega(-[A-Z])?$/, '')) : '?';
  }
  return oppSpecies(battle, mons, ref.slot, live);
}

/**
 * The opponent's species to show: its Mega forme once it has Mega Evolved, when it's known which (Mega Raichu X or Y
 * not said nor told apart yet: just the species, not the likelier one).
 */
export function oppSpecies(battle: Battle, mons: (MonSummary | null)[] | undefined, slot: number, live: Snapshot = battle.live) {
  const m = mons?.[slot];
  if (m && live.mons[`opp${slot}`]?.mega) {
    const mega = m.formes.find(f => f.p > 0.95 && /-Mega/.test(f.name));
    if (mega) return mega.name;
  }
  return battle.oppPreview[slot];
}

/** "Mega Salamence", "Mega Charizard Y": how a Mega forme reads in a sentence. */
export function spokenName(species: string) {
  const m = /^(.*?)-Mega(?:-(\w+))?$/.exec(species);
  return m ? `Mega ${m[1]}${m[2] ? ` ${m[2]}` : ''}` : species;
}

/** Which Mega, short, for a switch: "Mega X", "Mega Z", or plain "Mega" (Garchomp's first). */
export function megaLabel(forme: string) {
  const m = /-Mega-(\w+)$/.exec(forme);
  return m ? `Mega ${m[1]}` : 'Mega';
}
