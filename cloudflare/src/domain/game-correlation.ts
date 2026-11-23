import type { LobbyObservation, ReplayReference } from '../games/types';

/** One roster player and the native accounts they declared (empty when unlinked). */
export interface RosterAccount {
  userId: string;
  side: 0 | 1;
  profileIds: string[];
}
export interface AttachedGamePlayer {
  profileId: string;
  name: string;
  side: 0 | 1;
  /** Set only through a declared (never inferred) profile link. */
  userId?: string;
  selection?: string;
  outcome?: 'win' | 'loss' | 'draw' | 'unknown';
}
/**
 * A provider game automatically attached to a bot match. Information only: it never records a
 * result, changes ratings or settles predictions. Civilizations also land in played_selections.
 */
export interface AttachedGame {
  adapterId: string;
  nativeId: string;
  nativeLobbyId?: string;
  source: string;
  attachedAt: number;
  updatedAt: number;
  rosterVersion: number;
  startedAt: number;
  finishedAt: number | null;
  durationSeconds?: number;
  map: string | null;
  players: AttachedGamePlayer[];
  /** Roster players with a declared link who were found in the game. */
  linked: number;
  /** What the provider shows; captains still report. */
  winner?: 'alpha' | 'beta' | 'draw';
  replays: ReplayReference[];
  replayFile?: {
    state: 'stored' | 'failed';
    key?: string;
    bytes?: number;
    perspectiveId?: string;
    storedAt?: number;
    reason?: string;
  };
}
export interface CorrelationInput {
  roster: RosterAccount[];
  /** Earliest and latest acceptable provider start time. */
  from: number;
  to: number;
  /** Native IDs already attached to another bot match. */
  claimed: (o: LobbyObservation) => boolean;
  /** A profile declared by a community member who is not on this roster. */
  outsider?: (profileId: string) => boolean;
  minimumLinked?: number;
}
export interface Correlation {
  observation: LobbyObservation;
  /** Native team ID for each bot side. */
  teams: [string, string];
  /** profileId → userId for linked roster players found in the game. */
  accounts: Map<string, string>;
}
const nativeId = (o: LobbyObservation) => o.nativeMatchId ?? o.externalId;
const noTeam = (team: string | null) => !team || ['-1', '-2', '0'].includes(team);

/**
 * The attachment rule. A provider game fits a bot match only when:
 * - it started inside the match window (from creation − 2 min to report or now);
 * - it has exactly two teams whose sizes equal the bot teams' sizes;
 * - at least `minimumLinked` (2) roster players have a declared account, and every one of them
 *   is in the game — once, under one of their declared accounts;
 * - linked players of one bot side share one game team, and the two sides use different teams;
 * - no other slot holds a profile declared by a community member outside this roster;
 * - it is not attached to any other bot match.
 * Unlinked players never block attachment: unknown accounts fill their side's remaining slots.
 */
export function gameFits(o: LobbyObservation, input: CorrelationInput): Correlation | null {
  if (o.startedAt === null || o.startedAt < input.from || o.startedAt > input.to) return null;
  if (o.players.some((p) => noTeam(p.team))) return null;
  const sizes = new Map<string, number>();
  for (const p of o.players) sizes.set(p.team!, (sizes.get(p.team!) ?? 0) + 1);
  if (sizes.size !== 2 || o.players.length !== input.roster.length) return null;
  const accounts = new Map<string, string>();
  const sideTeams: [Set<string>, Set<string>] = [new Set(), new Set()];
  let linked = 0;
  for (const account of input.roster) {
    if (!account.profileIds.length) continue;
    const present = o.players.filter((p) => account.profileIds.includes(p.profileId));
    if (present.length !== 1 || accounts.has(present[0].profileId)) return null;
    accounts.set(present[0].profileId, account.userId);
    sideTeams[account.side].add(present[0].team!);
    linked++;
  }
  if (linked < (input.minimumLinked ?? 2)) return null;
  if (o.players.some((p) => !accounts.has(p.profileId) && input.outsider?.(p.profileId)))
    return null;
  if (sideTeams.some((s) => s.size > 1)) return null;
  const teamIds = [...sizes.keys()];
  const [a, b] = sideTeams.map((s) => [...s][0]);
  if (a !== undefined && a === b) return null;
  const alpha = a ?? teamIds.find((t) => t !== b)!;
  const beta = b ?? teamIds.find((t) => t !== alpha)!;
  for (const [side, team] of [alpha, beta].entries())
    if (sizes.get(team) !== input.roster.filter((p) => p.side === side).length) return null;
  if (input.claimed(o)) return null;
  return { observation: o, teams: [alpha, beta], accounts };
}

/** The latest-started fitting game; two different fitting games starting together stay manual. */
export function correlate(
  candidates: LobbyObservation[],
  input: CorrelationInput,
): Correlation | null {
  const byId = new Map<string, LobbyObservation>();
  for (const o of candidates) {
    const previous = byId.get(nativeId(o));
    // Prefer the most advanced and freshest view of one native game.
    if (
      !previous ||
      Number(!!o.finishedAt) - Number(!!previous.finishedAt) > 0 ||
      (!!o.finishedAt === !!previous.finishedAt && o.observedAt > previous.observedAt)
    )
      byId.set(nativeId(o), o);
  }
  const fits = [...byId.values()]
    .map((o) => gameFits(o, input))
    .filter((c): c is Correlation => c !== null)
    .sort((x, y) => y.observation.startedAt! - x.observation.startedAt!);
  if (fits.length > 1 && fits[0].observation.startedAt === fits[1].observation.startedAt)
    return null;
  return fits[0] ?? null;
}

export function attachedGame(
  c: Correlation,
  adapterId: string,
  rosterVersion: number,
  previous?: AttachedGame,
  now = Date.now(),
): AttachedGame {
  const o = c.observation;
  const players: AttachedGamePlayer[] = o.players.map((p) => ({
    profileId: p.profileId,
    name: p.name,
    side: p.team === c.teams[0] ? 0 : 1,
    ...(c.accounts.has(p.profileId) ? { userId: c.accounts.get(p.profileId) } : {}),
    ...(p.selection ? { selection: p.selection } : {}),
    ...(p.outcome ? { outcome: p.outcome } : {}),
  }));
  const same = previous?.nativeId === nativeId(o);
  const outcome = (side: number) => players.filter((p) => p.side === side).map((p) => p.outcome);
  const [alpha, beta] = [outcome(0), outcome(1)];
  const winner = !o.finishedAt
    ? undefined
    : alpha.every((x) => x === 'win') && beta.every((x) => x === 'loss')
      ? ('alpha' as const)
      : beta.every((x) => x === 'win') && alpha.every((x) => x === 'loss')
        ? ('beta' as const)
        : [...alpha, ...beta].every((x) => x === 'draw')
          ? ('draw' as const)
          : undefined;
  return {
    adapterId,
    nativeId: nativeId(o),
    ...(o.nativeLobbyId ? { nativeLobbyId: o.nativeLobbyId } : {}),
    source: o.source,
    attachedAt: same ? previous!.attachedAt : now,
    updatedAt: now,
    rosterVersion,
    startedAt: o.startedAt!,
    finishedAt: o.finishedAt,
    ...(o.finishedAt
      ? { durationSeconds: Math.round((o.finishedAt - o.startedAt!) / 1000) }
      : o.elapsedDuration && o.phase === 'finished'
        ? { durationSeconds: Math.round(o.elapsedDuration.value) }
        : {}),
    map: o.map ?? (same ? previous!.map : null),
    players,
    linked: c.accounts.size,
    ...(winner ? { winner } : {}),
    replays: (o.replayReferences ?? []).slice(0, 16),
    ...(same && previous!.replayFile ? { replayFile: previous!.replayFile } : {}),
  };
}

/** Nothing further to fetch: finished, every linked player's civ known, replay status settled. */
export function gameComplete(game: AttachedGame | undefined): boolean {
  if (!game?.finishedAt) return false;
  if (game.players.some((p) => p.userId && !p.selection)) return false;
  return (
    !game.replays.length ||
    game.replays.some((r) => r.availability === 'available' && !!r.sourceUrl) ||
    game.replays.every((r) => r.availability !== 'unknown')
  );
}
export const replayLinks = (game: AttachedGame, now = Date.now()) =>
  game.replays.filter(
    (r) => r.availability === 'available' && r.sourceUrl && (!r.expiresAt || r.expiresAt > now),
  );

const plain = (name: string) => name.replace(/[\\*_~`|<>@#[\]()]/g, '').slice(0, 32) || 'Player';
/** A few short lines for the match card: map, duration, civs per side and a replay link. */
export function attachedGameLines(match: {
  teams: [{ id: string }[], { id: string }[]];
  game?: AttachedGame;
}): string {
  const game = match.game;
  if (!game) return '';
  const minutes = game.durationSeconds !== undefined ? Math.round(game.durationSeconds / 60) : null;
  const replay = replayLinks(game)[0];
  const head = [
    `**Game ${game.nativeId}**`,
    game.map ?? 'Map unknown',
    game.finishedAt
      ? minutes !== null
        ? `${minutes} min`
        : 'finished'
      : `started <t:${Math.floor(game.startedAt / 1000)}:R>`,
    ...(replay ? [`[Replays](${replay.sourceUrl})`] : []),
  ].join(' · ');
  const sides = [0, 1].map((side) => {
    const known = match.teams[side].flatMap((p) => {
      const found = game.players.find((g) => g.userId === p.id);
      return found ? [`<@${p.id}> ${found.selection ?? '?'}`] : [];
    });
    const others = game.players
      .filter((g) => g.side === side && !g.userId)
      .map((g) => `${plain(g.name)} ${g.selection ?? '?'}`);
    return `${side ? 'Beta' : 'Alpha'}: ${[...known, ...others].join(', ')}`;
  });
  return [
    head,
    ...sides,
    game.winner
      ? `The game shows ${game.winner === 'draw' ? 'a draw' : `${game.winner === 'alpha' ? 'Alpha' : 'Beta'} won`}.`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}
