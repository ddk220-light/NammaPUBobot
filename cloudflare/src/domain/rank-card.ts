/**
 * The player card behind /rank, /profile show and the website's player page. Pure
 * functions over stored matches and selections; the storage layer supplies the rows.
 */
import { gameCapabilities, type GameCatalogEntry } from '../games/catalog';
import type { RatingSeries } from '../charts/rating';

/** Games on one civilization/faction before it can be a best or worst pick. Low on purpose, so
 * a new community sees something; the card always prints the sample size next to the rate. */
export const MIN_FACTION_GAMES = 3;
/** Games together (teammate) or against (nemesis) before a pairing is named. */
export const MIN_PAIR_GAMES = 3;
/** Matches shown as recent form. */
export const FORM_LENGTH = 10;
/** Most recent finished matches scanned for teammates and nemeses. */
export const PAIR_WINDOW = 100;

export type FormResult = 'W' | 'L' | 'D';
export interface Standing {
  /** 1-based place among the leaderboard's eligible players; null when not listed. */
  place: number | null;
  total: number;
  /** Why the player is not listed; null when listed. */
  reason: string | null;
}
export interface FactionRecord {
  selection: string;
  games: number;
  wins: number;
  losses: number;
  draws: number;
}
export interface PlayerCard {
  standing: Standing;
  /** Latest finished matches, oldest first. */
  form: FormResult[];
  teammate: { userId: string; name: string; games: number; wins: number } | null;
  nemesis: { userId: string; name: string; games: number; losses: number } | null;
  /** Null when the game's catalog has no civilizations, factions, races or similar. */
  factions: {
    singular: string;
    plural: string;
    minimum: number;
    recorded: number;
    best: FactionRecord[];
    worst: FactionRecord[];
    mostPlayed: FactionRecord | null;
  } | null;
  /** True when the rating engine tracks uncertainty (Glicko-2, TrueSkill). */
  uncertainty: boolean;
  chart: RatingSeries;
}

const selectionNames: Record<GameCatalogEntry['selection'], [string, string]> = {
  civilization: ['Civilization', 'Civilizations'],
  god: ['God', 'Gods'],
  faction: ['Faction', 'Factions'],
  race: ['Race', 'Races'],
  clan: ['Clan', 'Clans'],
};
/** Singular and plural label for the game's selections, or null for games without them. */
export function selectionLabel(catalogId: string | null | undefined) {
  const entry = gameCapabilities(catalogId);
  return entry ? selectionNames[entry.selection] : null;
}
export const engineHasUncertainty = (engine: string | null | undefined) =>
  engine === 'glicko2' || engine === 'trueskill';

interface CardMatch {
  result: string | null;
  teams: { id: string | null; name: string }[][];
}
const sideOf = (m: CardMatch, user: string) =>
  m.teams.findIndex((t) => t.some((p) => p.id === user));
const outcome = (m: CardMatch, side: number): FormResult =>
  m.result === 'draw' ? 'D' : m.result === (side === 0 ? 'alpha' : 'beta') ? 'W' : 'L';

/** `matches`: finished, newest first. Returns up to FORM_LENGTH results, oldest first. */
export function recentForm(matches: readonly CardMatch[], user: string): FormResult[] {
  const form: FormResult[] = [];
  for (const m of matches) {
    if (form.length >= FORM_LENGTH) break;
    const side = sideOf(m, user);
    if (side >= 0 && ['alpha', 'beta', 'draw'].includes(m.result ?? ''))
      form.push(outcome(m, side));
  }
  return form.reverse();
}

/**
 * Best teammate: highest win rate together (at least even) over MIN_PAIR_GAMES or more games.
 * Nemesis: the opponent with the most wins against the player, who must hold a winning record
 * over MIN_PAIR_GAMES or more meetings. Players without an id (hidden, deleted) never qualify.
 */
export function pairings(matches: readonly CardMatch[], user: string) {
  const mates = new Map<string, { userId: string; name: string; games: number; wins: number }>(),
    rivals = new Map<string, { userId: string; name: string; games: number; losses: number }>();
  for (const m of matches) {
    const side = sideOf(m, user);
    if (side < 0 || !['alpha', 'beta', 'draw'].includes(m.result ?? '')) continue;
    const result = outcome(m, side);
    m.teams.forEach((team, i) => {
      for (const p of team) {
        if (!p.id || p.id === user) continue;
        if (i === side) {
          const r = mates.get(p.id) ?? { userId: p.id, name: p.name, games: 0, wins: 0 };
          r.games++;
          if (result === 'W') r.wins++;
          mates.set(p.id, r);
        } else {
          const r = rivals.get(p.id) ?? { userId: p.id, name: p.name, games: 0, losses: 0 };
          r.games++;
          if (result === 'L') r.losses++;
          rivals.set(p.id, r);
        }
      }
    });
  }
  const teammate =
    [...mates.values()]
      .filter((r) => r.games >= MIN_PAIR_GAMES && r.wins * 2 >= r.games)
      .sort(
        (a, b) =>
          b.wins / b.games - a.wins / a.games || b.games - a.games || a.name.localeCompare(b.name),
      )[0] ?? null;
  const nemesis =
    [...rivals.values()]
      .filter((r) => r.games >= MIN_PAIR_GAMES && r.losses * 2 > r.games)
      .sort(
        (a, b) =>
          b.losses - a.losses ||
          b.losses / b.games - a.losses / a.games ||
          a.name.localeCompare(b.name),
      )[0] ?? null;
  return { teammate, nemesis };
}

/** Best and worst selections by win rate among those with MIN_FACTION_GAMES or more games. */
export function factionSummary(rows: readonly FactionRecord[], label: [string, string]) {
  const rate = (r: FactionRecord) => r.wins / r.games;
  const qualified = rows
    .filter((r) => r.games >= MIN_FACTION_GAMES)
    .sort(
      (a, b) => rate(b) - rate(a) || b.games - a.games || a.selection.localeCompare(b.selection),
    );
  const best = qualified.slice(0, Math.min(3, Math.ceil(qualified.length / 2)));
  const worst = qualified
    .slice(best.length)
    .reverse()
    .slice(0, Math.min(3, Math.floor(qualified.length / 2)));
  return {
    singular: label[0],
    plural: label[1],
    minimum: MIN_FACTION_GAMES,
    recorded: rows.reduce((n, r) => n + r.games, 0),
    best,
    worst,
    mostPlayed:
      [...rows].sort((a, b) => b.games - a.games || a.selection.localeCompare(b.selection))[0] ??
      null,
  };
}
