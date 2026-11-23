import { z } from 'zod';
import { snowflake } from './config';
import { aoe2Civs } from '../games/selections';

/**
 * Moving a community from the old Python bot (NammaAoe2Bot) in batches.
 *
 * The old side writes one gzip JSON export (`scripts/export_for_rts_pickup.py` at the repository
 * root). The console reads it in the browser, turns it into a plan (players, profile links, the
 * list of source match IDs) and numbered chunks (matches with their rating changes and civ picks,
 * then rating changes that belong to no match), and sends them to a resumable import session in
 * the community's Durable Object. Each chunk is validated again on the server with the schemas
 * below; stable IDs make every resend and every re-run replace rather than duplicate.
 */
export const LEGACY_EXPORT_FORMAT = 'nammaoe2bot-export';
export const LEGACY_SCHEMA_VERSION = 1;
export const LEGACY_LIMITS = {
  players: 20000,
  links: 20000,
  matches: 100000,
  chunks: 1000,
  matchesPerChunk: 400,
  adjustmentsPerChunk: 4000,
  /** Request body limit for plan and chunk routes; a 400-match chunk is about 1 MB. */
  bodyBytes: 8 * 1024 * 1024,
} as const;

const time = z.number().int().min(946684800000).max(4102444800000);
const sourceKey = z.string().regex(/^\d{1,20}$/);
const rating = z.number().int().min(0).max(10000);
const deviation = z.number().int().min(0).max(3000);
const count = z.number().int().min(0).max(1000000);

// ---- The export file, as written by the Python exporter -------------------------------------
const exportedId = z.string().regex(/^-?\d{1,20}$/);
const exportedTime = z.number().int().nullable();
export const legacyExportSchema = z.object({
  format: z.literal(LEGACY_EXPORT_FORMAT),
  schemaVersion: z.literal(LEGACY_SCHEMA_VERSION),
  manifest: z.object({
    exportedAt: z.string().max(40),
    exportedAtMs: time,
    guild: z.object({ id: snowflake, name: z.string().max(200).nullable() }),
    channels: z
      .array(
        z.object({
          id: exportedId,
          name: z.string().max(200).nullable(),
          ladder: exportedId,
          ratingSystem: z.string().max(40).nullable(),
        }),
      )
      .max(500),
    ladders: z
      .array(
        z.object({
          id: exportedId,
          ratingSystem: z.string().max(40).nullable(),
          channels: z.array(exportedId).max(500),
        }),
      )
      .min(1)
      .max(100),
    queues: z
      .array(
        z.object({
          key: z.string().min(1).max(110),
          name: z.string().max(200).nullable(),
          ladder: exportedId,
          matches: z.number().int().min(0),
        }),
      )
      .max(2000),
    counts: z.record(z.string(), z.number().int().min(0)),
    sourceCounts: z.record(z.string(), z.number().int().min(0)),
    skipped: z.record(z.string(), z.number().int().min(0)),
    notes: z.array(z.string().max(500)).max(50),
  }),
  players: z
    .array(
      z.object({
        ladder: exportedId,
        userId: exportedId,
        name: z.string().max(200).nullable(),
        rating: z.number().int().nullable(),
        deviation: z.number().int().nullable(),
        wins: z.number().int(),
        losses: z.number().int(),
        draws: z.number().int(),
        streak: z.number().int(),
        hidden: z.boolean(),
        lastRankedAt: exportedTime,
      }),
    )
    .max(200000),
  matches: z
    .array(
      z.object({
        matchId: sourceKey,
        ladder: exportedId,
        queueKey: z.string().min(1).max(110),
        queueName: z.string().max(200).nullable(),
        reportedAt: exportedTime,
        result: z.enum(['alpha', 'beta', 'draw', 'unranked']),
        scores: z.tuple([z.number().int(), z.number().int()]).nullable(),
        maps: z.array(z.string().max(200)).max(20),
        players: z
          .array(
            z.object({
              userId: exportedId,
              name: z.string().max(200).nullable(),
              team: z.union([z.literal(0), z.literal(1)]).nullable(),
            }),
          )
          .max(64),
      }),
    )
    .max(LEGACY_LIMITS.matches),
  ratingChanges: z
    .array(
      z.object({
        id: sourceKey,
        ladder: exportedId,
        userId: exportedId,
        matchId: sourceKey.nullable(),
        at: exportedTime,
        before: z.number().int(),
        after: z.number().int(),
        deviationBefore: z.number().int(),
        deviationAfter: z.number().int(),
        reason: z.string().max(500).nullable(),
      }),
    )
    .max(2000000),
  profileLinks: z
    .array(
      z.object({
        userId: exportedId,
        profileId: sourceKey,
        name: z.string().max(200).nullable(),
        confidence: z.string().max(40),
        boundAt: exportedTime,
      }),
    )
    .max(200000),
  civPicks: z
    .array(
      z.object({
        matchId: sourceKey,
        userId: exportedId,
        civ: z.string().max(100),
        aoe2MatchId: sourceKey.nullable(),
        at: exportedTime,
      }),
    )
    .max(2000000),
  lobbies: z
    .array(
      z.object({
        matchId: sourceKey,
        aoe2MatchId: sourceKey.nullable(),
        launchedAt: exportedTime,
        map: z.string().max(200).nullable(),
      }),
    )
    .max(LEGACY_LIMITS.matches),
  replays: z
    .array(z.object({ matchId: sourceKey, aoe2MatchId: sourceKey }))
    .max(LEGACY_LIMITS.matches),
});
export type LegacyExport = z.infer<typeof legacyExportSchema>;

// ---- What the console sends -----------------------------------------------------------------
export const legacyPlayerSchema = z
  .object({
    id: snowflake,
    name: z.string().min(1).max(80),
    /** Null: the player only ever played unranked matches, so there is no rating to import. */
    rating: rating.nullable(),
    deviation: deviation.nullable(),
    wins: count,
    losses: count,
    draws: count,
    streak: z.number().int().min(-1000000).max(1000000),
    hidden: z.boolean(),
    lastRankedAt: time.nullable(),
  })
  .strict();
export const legacyLinkSchema = z
  .object({
    userId: snowflake,
    profileId: sourceKey,
    name: z.string().max(80).nullable(),
    confidence: z.enum(['seed', 'learned', 'self', 'manual']),
    boundAt: time.nullable(),
  })
  .strict();
const legacyChangeSchema = z
  .object({
    sourceId: sourceKey,
    userId: snowflake,
    at: time,
    before: rating,
    after: rating,
    deviationBefore: deviation,
    deviationAfter: deviation,
    reason: z.string().max(200),
  })
  .strict();
/** A rating change with no imported match: decay, manual seeding, resets, orphaned rows. */
export const legacyAdjustmentSchema = legacyChangeSchema
  .extend({ matchSourceId: sourceKey.nullable() })
  .strict();
const place = z.object({ id: snowflake.nullable(), name: z.string().min(1).max(80) }).strict();
export const legacyMatchSchema = z
  .object({
    sourceId: sourceKey,
    queue: z.string().min(1).max(110),
    at: time,
    result: z.enum(['alpha', 'beta', 'draw', 'unranked']),
    teams: z.tuple([z.array(place).min(1).max(16), z.array(place).min(1).max(16)]),
    changes: z.array(legacyChangeSchema).max(32),
    civs: z
      .array(z.object({ userId: snowflake, selection: z.string().trim().min(1).max(40) }).strict())
      .max(32),
    refs: z
      .object({
        aoe2MatchIds: z.array(sourceKey).max(8),
        map: z.string().max(100).nullable(),
        launchedAt: time.nullable(),
        scores: z
          .tuple([z.number().int().min(0).max(99), z.number().int().min(0).max(99)])
          .nullable(),
      })
      .strict(),
  })
  .strict()
  .superRefine((m, ctx) => {
    const ids = m.teams.flat().flatMap((p) => (p.id ? [p.id] : []));
    if (new Set(ids).size !== ids.length)
      ctx.addIssue({ code: 'custom', message: `Match ${m.sourceId} lists a player twice.` });
    const roster = new Set(ids);
    if (m.changes.some((c) => !roster.has(c.userId)) || m.civs.some((c) => !roster.has(c.userId)))
      ctx.addIssue({
        code: 'custom',
        message: `Match ${m.sourceId} has a rating change or civilization for someone not in it.`,
      });
    if (m.result === 'unranked' && m.changes.length)
      ctx.addIssue({ code: 'custom', message: `Unranked match ${m.sourceId} has rating changes.` });
  });
export type LegacyMatch = z.infer<typeof legacyMatchSchema>;
export type LegacyAdjustment = z.infer<typeof legacyAdjustmentSchema>;
export type LegacyPlayer = z.infer<typeof legacyPlayerSchema>;
export type LegacyLink = z.infer<typeof legacyLinkSchema>;
const seq = z
  .number()
  .int()
  .min(0)
  .max(LEGACY_LIMITS.chunks - 1);
export const legacyChunkSchema = z.discriminatedUnion('kind', [
  z
    .object({
      seq,
      kind: z.literal('matches'),
      rows: z.array(legacyMatchSchema).min(1).max(LEGACY_LIMITS.matchesPerChunk),
    })
    .strict(),
  z
    .object({
      seq,
      kind: z.literal('adjustments'),
      rows: z.array(legacyAdjustmentSchema).min(1).max(LEGACY_LIMITS.adjustmentsPerChunk),
    })
    .strict(),
]);
export type LegacyChunk = z.infer<typeof legacyChunkSchema>;
export const legacyPlanSchema = z
  .object({
    version: z.literal(1),
    /** `nammaoe2bot:<old guild>:<old rating channel>`; identical on every re-run. */
    source: z.string().regex(/^nammaoe2bot:\d{17,20}:\d{1,20}$/),
    /** SHA-256 of the export file; the same file resumes its unfinished session. */
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    exportedAt: time,
    gameId: z.uuid(),
    ratingSystem: z.string().max(40).nullable(),
    queues: z
      .record(z.string().min(1).max(110), z.uuid())
      .refine((q) => Object.keys(q).length <= 2000, 'Too many source queues.'),
    players: z.array(legacyPlayerSchema).max(LEGACY_LIMITS.players),
    links: z.array(legacyLinkSchema).max(LEGACY_LIMITS.links),
    matchIds: z.array(sourceKey).max(LEGACY_LIMITS.matches),
    chunks: z
      .array(
        z
          .object({
            seq,
            kind: z.enum(['matches', 'adjustments']),
            rows: z.number().int().min(1).max(LEGACY_LIMITS.adjustmentsPerChunk),
          })
          .strict(),
      )
      .max(LEGACY_LIMITS.chunks)
      .refine((c) => c.every((chunk, i) => chunk.seq === i), 'Chunks must be numbered from 0.'),
  })
  .strict()
  .superRefine((plan, ctx) => {
    if (new Set(plan.players.map((p) => p.id)).size !== plan.players.length)
      ctx.addIssue({ code: 'custom', message: 'The plan lists a player twice.' });
    if (new Set(plan.links.map((l) => l.userId)).size !== plan.links.length)
      ctx.addIssue({ code: 'custom', message: 'The plan links a player to two profiles.' });
    if (new Set(plan.links.map((l) => l.profileId)).size !== plan.links.length)
      ctx.addIssue({ code: 'custom', message: 'The plan links a profile to two players.' });
    if (new Set(plan.matchIds).size !== plan.matchIds.length)
      ctx.addIssue({ code: 'custom', message: 'The plan lists a match twice.' });
  });
export type LegacyPlan = z.infer<typeof legacyPlanSchema>;

export interface LegacyPreview {
  ok: boolean;
  target: string;
  errors: string[];
  warnings: string[];
  counts: Record<string, number>;
  /** An unfinished session for this exact file, game and mapping: the import continues it. */
  session: { id: string; received: number; expected: number } | null;
  alreadyImported: boolean;
}
export interface LegacySummary {
  sessionId: string;
  source: string;
  counts: Record<string, number>;
  warnings: string[];
}

// ---- Bundle -> plan + chunks ----------------------------------------------------------------
export const legacyEngine: Record<string, 'aoe2' | 'glicko2' | 'trueskill' | 'flat'> = {
  AoE2: 'aoe2',
  Glicko2: 'glicko2',
  TrueSkill: 'trueskill',
  flat: 'flat',
};
const isSnowflake = (id: string) => /^\d{17,20}$/.test(id);
const clip = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const label = (name: string | null | undefined, fallback: string) =>
  (name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) || fallback;
/** Seconds or milliseconds from the old database; nothing before 2000 is a real timestamp. */
const ms = (value: number | null | undefined) => {
  if (value === null || value === undefined || value <= 0) return null;
  const v = value < 1e11 ? value * 1000 : value;
  return v >= 946684800000 && v <= 4102444800000 ? v : null;
};
const civNames = new Map([...aoe2Civs.base, ...aoe2Civs.paid].map((c) => [c.toLowerCase(), c]));
/** Old names are matched to the current catalog spelling; unknown names are kept as written. */
export const legacyCiv = (civ: string) => {
  const trimmed = civ.trim().slice(0, 40);
  return civNames.get(trimmed.toLowerCase()) ?? trimmed;
};
const confidenceRank = { manual: 3, self: 2, learned: 1, seed: 0 } as const;
export const legacySource = (bundle: LegacyExport, ladder: string) =>
  `nammaoe2bot:${bundle.manifest.guild.id}:${ladder.replace(/^-/, '')}`;
/** Rating ladders (old rating channels) with how much each holds, busiest first. */
export function legacyLadders(bundle: LegacyExport) {
  return bundle.manifest.ladders
    .map((l) => ({
      id: l.id,
      ratingSystem: l.ratingSystem,
      channels: bundle.manifest.channels
        .filter((c) => c.ladder === l.id)
        .map((c) => c.name ?? c.id),
      players: bundle.players.filter((p) => p.ladder === l.id).length,
      matches: bundle.matches.filter((m) => m.ladder === l.id).length,
    }))
    .sort((a, b) => b.matches - a.matches || b.players - a.players || a.id.localeCompare(b.id));
}
/** Source queues of one ladder with their match counts. */
export function legacyQueues(bundle: LegacyExport, ladder: string) {
  const counts = new Map<string, { key: string; name: string; matches: number }>();
  for (const m of bundle.matches)
    if (m.ladder === ladder) {
      const q = counts.get(m.queueKey) ?? {
        key: m.queueKey,
        name: label(m.queueName, m.queueKey),
        matches: 0,
      };
      q.matches++;
      counts.set(m.queueKey, q);
    }
  return [...counts.values()].sort((a, b) => b.matches - a.matches || a.key.localeCompare(b.key));
}
/** Same-named destination queue when there is one, otherwise the game's default queue. */
export function defaultLegacyQueues(
  bundle: LegacyExport,
  ladder: string,
  queues: { id: string; name: string; isDefault?: boolean }[],
) {
  const fallback = queues.find((q) => q.isDefault) ?? queues[0];
  return Object.fromEntries(
    legacyQueues(bundle, ladder).map((source) => [
      source.key,
      (
        queues.find((q) => q.name.trim().toLowerCase() === source.name.trim().toLowerCase()) ??
        fallback
      )?.id ?? '',
    ]),
  );
}

export interface LegacyBuild {
  plan: LegacyPlan;
  chunks: LegacyChunk[];
  /** What the conversion left out or adjusted, by reason; shown before anything is sent. */
  notes: Record<string, number>;
}
export function buildLegacyImport(
  bundle: LegacyExport,
  options: {
    ladder: string;
    gameId: string;
    queues: Record<string, string>;
    digest: string;
    matchesPerChunk?: number;
    adjustmentsPerChunk?: number;
  },
): LegacyBuild {
  const notes: Record<string, number> = {};
  const note = (key: string, n = 1) => {
    if (n) notes[key] = (notes[key] ?? 0) + n;
  };
  const { ladder } = options;
  const ladderInfo = bundle.manifest.ladders.find((l) => l.id === ladder);
  if (!ladderInfo) throw new Error('That rating ladder is not in the export file.');
  // Players: final numbers exactly as the old bot shows them, clamped only to storable ranges.
  const players = new Map<string, LegacyPlayer>();
  for (const p of bundle.players) {
    if (p.ladder !== ladder) continue;
    if (!isSnowflake(p.userId)) {
      note('playersWithoutDiscordAccount');
      continue;
    }
    const rated = p.rating !== null;
    const r = rated ? clip(p.rating!, 0, 10000) : null,
      d = rated ? clip(p.deviation ?? 0, 0, 3000) : null;
    if (rated && (r !== p.rating || d !== p.deviation)) note('ratingsOutOfRange');
    players.set(p.userId, {
      id: p.userId,
      name: label(p.name, p.userId),
      rating: r,
      deviation: d,
      wins: clip(p.wins, 0, 1000000),
      losses: clip(p.losses, 0, 1000000),
      draws: clip(p.draws, 0, 1000000),
      streak: clip(p.streak, -1000000, 1000000),
      hidden: p.hidden,
      lastRankedAt: ms(p.lastRankedAt),
    });
  }
  const changesByMatch = new Map<string, LegacyExport['ratingChanges']>();
  const loose: LegacyExport['ratingChanges'] = [];
  for (const c of bundle.ratingChanges) {
    if (c.ladder !== ladder) continue;
    if (!isSnowflake(c.userId)) {
      note('ratingChangesWithoutDiscordAccount');
      continue;
    }
    if (c.matchId === null) loose.push(c);
    else changesByMatch.set(c.matchId, [...(changesByMatch.get(c.matchId) ?? []), c]);
  }
  const civsByMatch = new Map<string, LegacyExport['civPicks']>();
  for (const c of bundle.civPicks)
    civsByMatch.set(c.matchId, [...(civsByMatch.get(c.matchId) ?? []), c]);
  const lobbies = new Map(bundle.lobbies.map((l) => [l.matchId, l]));
  const replays = new Map<string, string[]>();
  for (const r of bundle.replays)
    replays.set(r.matchId, [...(replays.get(r.matchId) ?? []), r.aoe2MatchId]);
  const change = (c: LegacyExport['ratingChanges'][number], fallbackAt: number | null) => {
    const at = ms(c.at) ?? fallbackAt;
    const values = [c.before, c.after].map((v) => clip(v, 0, 10000)),
      devs = [c.deviationBefore, c.deviationAfter].map((v) => clip(v, 0, 3000));
    if (
      values[0] !== c.before ||
      values[1] !== c.after ||
      devs[0] !== c.deviationBefore ||
      devs[1] !== c.deviationAfter
    )
      note('ratingsOutOfRange');
    return at === null
      ? null
      : {
          sourceId: c.id,
          userId: c.userId,
          at,
          before: values[0],
          after: values[1],
          deviationBefore: devs[0],
          deviationAfter: devs[1],
          reason: (c.reason ?? '').slice(0, 200),
        };
  };
  const rows: LegacyMatch[] = [];
  const adjustments: LegacyAdjustment[] = [];
  const imported = new Set<string>();
  const sorted = bundle.matches
    .filter((m) => m.ladder === ladder)
    .sort(
      (a, b) =>
        (ms(a.reportedAt) ?? 0) - (ms(b.reportedAt) ?? 0) || Number(a.matchId) - Number(b.matchId),
    );
  for (const m of sorted) {
    const at = ms(m.reportedAt);
    const pending = changesByMatch.get(m.matchId) ?? [];
    const skip = (reason: string) => {
      note(reason);
      // Rating changes of a match that cannot be shown still belong in the player's history.
      for (const c of pending) {
        const row = change(c, at);
        if (row) adjustments.push({ ...row, matchSourceId: null });
        else note('ratingChangesWithoutTimestamp');
      }
    };
    if (at === null) {
      skip('matchesWithoutTimestamp');
      continue;
    }
    if (!(m.queueKey in options.queues)) {
      skip('matchesInUnmappedQueues');
      continue;
    }
    const teams: [LegacyMatch['teams'][0], LegacyMatch['teams'][1]] = [[], []];
    let unassigned = 0;
    for (const p of m.players) {
      if (p.team === null) {
        unassigned++;
        continue;
      }
      const known = isSnowflake(p.userId);
      if (!known) note('placesWithoutDiscordAccount');
      teams[p.team].push({
        id: known ? p.userId : null,
        name: label(p.name ?? players.get(p.userId)?.name, 'Unknown player'),
      });
    }
    if (!teams[0].length || !teams[1].length) {
      skip(m.players.length ? 'matchesWithoutTwoTeams' : 'matchesWithoutPlayers');
      continue;
    }
    if (teams[0].length > 16 || teams[1].length > 16) {
      skip('matchesWithOversizedTeams');
      continue;
    }
    if (unassigned) note('placesWithoutTeam', unassigned);
    const roster = new Set(teams.flat().flatMap((p) => (p.id ? [p.id] : [])));
    const changes: LegacyMatch['changes'] = [];
    const seen = new Set<string>();
    for (const c of pending) {
      const row = change(c, at);
      if (!row) {
        note('ratingChangesWithoutTimestamp');
        continue;
      }
      if (m.result !== 'unranked' && roster.has(c.userId) && !seen.has(c.userId)) {
        seen.add(c.userId);
        changes.push(row);
      } else adjustments.push({ ...row, matchSourceId: m.matchId });
    }
    // Undo needs one change per place, including places without a Discord account.
    if (m.result !== 'unranked' && changes.length < teams[0].length + teams[1].length)
      note('rankedMatchesWithMissingChanges');
    const civs = new Map<string, string>();
    for (const c of civsByMatch.get(m.matchId) ?? [])
      if (roster.has(c.userId) && c.civ.trim()) civs.set(c.userId, legacyCiv(c.civ));
      else note('civPicksWithoutPlayer');
    const lobby = lobbies.get(m.matchId);
    const aoe2 = [
      ...new Set(
        [
          lobby?.aoe2MatchId,
          ...(replays.get(m.matchId) ?? []),
          ...(civsByMatch.get(m.matchId) ?? []).map((c) => c.aoe2MatchId),
        ].filter((id): id is string => !!id),
      ),
    ].slice(0, 8);
    const scores =
      m.scores && m.scores.every((s) => s >= 0 && s <= 99) ? (m.scores as [number, number]) : null;
    rows.push({
      sourceId: m.matchId,
      queue: m.queueKey,
      at,
      result: m.result,
      teams,
      changes,
      civs: [...civs].map(([userId, selection]) => ({ userId, selection })),
      refs: {
        aoe2MatchIds: aoe2,
        map: (lobby?.map ?? m.maps[0] ?? '').trim().slice(0, 100) || null,
        launchedAt: ms(lobby?.launchedAt),
        scores,
      },
    });
    imported.add(m.matchId);
  }
  for (const c of loose) {
    const row = change(c, null);
    if (row) adjustments.push({ ...row, matchSourceId: null });
    else note('ratingChangesWithoutTimestamp');
  }
  const listed = new Set(sorted.map((m) => m.matchId));
  for (const [matchId, list] of changesByMatch)
    if (!listed.has(matchId))
      for (const c of list) {
        // History for a match the old bot no longer lists (for example, a partial old sync).
        const row = change(c, null);
        if (row) adjustments.push({ ...row, matchSourceId: null });
        else note('ratingChangesWithoutTimestamp');
      }
  // One profile per player: the newest strongest binding. The new bot attributes a lobby slot to
  // a player only when exactly one profile is linked, so extra profiles are reported, not linked.
  const best = new Map<string, LegacyExport['profileLinks'][number]>();
  const takenProfiles = new Set<string>();
  const wanted = new Set([
    ...players.keys(),
    ...rows.flatMap((r) => r.teams.flat().flatMap((p) => (p.id ? [p.id] : []))),
  ]);
  const rank = (l: LegacyExport['profileLinks'][number]) =>
    confidenceRank[l.confidence as keyof typeof confidenceRank] ?? -1;
  for (const l of bundle.profileLinks) {
    if (!isSnowflake(l.userId) || !wanted.has(l.userId)) continue;
    if (rank(l) < 0) {
      note('profileLinksWithUnknownConfidence');
      continue;
    }
    const current = best.get(l.userId);
    if (current) note('extraProfilesNotLinked');
    if (
      !current ||
      rank(l) > rank(current) ||
      (rank(l) === rank(current) && (ms(l.boundAt) ?? 0) > (ms(current.boundAt) ?? 0))
    )
      best.set(l.userId, l);
  }
  const links: LegacyLink[] = [];
  for (const l of [...best.values()].sort((a, b) => a.userId.localeCompare(b.userId))) {
    if (takenProfiles.has(l.profileId)) {
      note('profilesClaimedTwice');
      continue;
    }
    takenProfiles.add(l.profileId);
    links.push({
      userId: l.userId,
      profileId: l.profileId,
      name: l.name ? label(l.name, l.profileId) : null,
      confidence: l.confidence as LegacyLink['confidence'],
      boundAt: ms(l.boundAt),
    });
  }
  // Final ratings are imported as shown; report players whose last history row disagrees.
  const last = new Map<string, { at: number; id: number; after: number }>();
  for (const c of bundle.ratingChanges)
    if (c.ladder === ladder) {
      const prior = last.get(c.userId),
        at = ms(c.at) ?? 0;
      if (!prior || at > prior.at || (at === prior.at && Number(c.id) > prior.id))
        last.set(c.userId, { at, id: Number(c.id), after: c.after });
    }
  for (const p of players.values())
    if (p.rating !== null && last.has(p.id) && last.get(p.id)!.after !== p.rating)
      note('finalRatingDiffersFromHistory');
  const perMatch = clip(
    options.matchesPerChunk ?? LEGACY_LIMITS.matchesPerChunk,
    1,
    LEGACY_LIMITS.matchesPerChunk,
  );
  const perAdjustment = clip(
    options.adjustmentsPerChunk ?? LEGACY_LIMITS.adjustmentsPerChunk,
    1,
    LEGACY_LIMITS.adjustmentsPerChunk,
  );
  const chunks: LegacyChunk[] = [];
  for (let i = 0; i < rows.length; i += perMatch)
    chunks.push({ seq: chunks.length, kind: 'matches', rows: rows.slice(i, i + perMatch) });
  adjustments.sort((a, b) => a.at - b.at || Number(a.sourceId) - Number(b.sourceId));
  for (let i = 0; i < adjustments.length; i += perAdjustment)
    chunks.push({
      seq: chunks.length,
      kind: 'adjustments',
      rows: adjustments.slice(i, i + perAdjustment),
    });
  if (chunks.length > LEGACY_LIMITS.chunks)
    throw new Error('This export is too large for one import. Contact the operator.');
  return {
    plan: {
      version: 1,
      source: legacySource(bundle, ladder),
      digest: options.digest,
      exportedAt: bundle.manifest.exportedAtMs,
      gameId: options.gameId,
      ratingSystem: ladderInfo.ratingSystem,
      queues: Object.fromEntries(
        Object.entries(options.queues).filter(([key]) => rows.some((r) => r.queue === key)),
      ),
      players: [...players.values()],
      links,
      matchIds: rows.map((r) => r.sourceId),
      chunks: chunks.map((c) => ({ seq: c.seq, kind: c.kind, rows: c.rows.length })),
    },
    chunks,
    notes,
  };
}
/** Plain-language labels for conversion notes and import counts. */
export const legacyLabels: Record<string, string> = {
  playersWithoutDiscordAccount: 'Old players without a Discord account (not imported)',
  ratingChangesWithoutDiscordAccount: 'Rating changes of players without a Discord account',
  ratingsOutOfRange: 'Ratings outside 0–10000 that were clamped',
  ratingChangesWithoutTimestamp: 'Rating changes without a date (not imported)',
  matchesWithoutTimestamp: 'Matches without a date (not imported)',
  matchesInUnmappedQueues: 'Matches in queues you did not map (not imported)',
  matchesWithoutTwoTeams:
    'Matches without two teams, such as unranked free-for-alls (not imported)',
  matchesWithoutPlayers: 'Matches with no players recorded (not imported)',
  matchesWithOversizedTeams: 'Matches with more than 16 players on a team (not imported)',
  placesWithoutTeam: 'Match places without a team (left out of their match)',
  placesWithoutDiscordAccount:
    'Match places of players without a Discord account (shown as Deleted player)',
  rankedMatchesWithMissingChanges:
    'Ranked matches missing some rating changes (cannot be undone here)',
  civPicksWithoutPlayer: 'Civilization picks for someone not in the match (not imported)',
  profileLinksWithUnknownConfidence: 'Profile links of an unknown kind (not imported)',
  extraProfilesNotLinked: 'Extra AoE2 profiles of the same player (only the strongest is linked)',
  profilesClaimedTwice: 'AoE2 profiles claimed by two players (not linked)',
  finalRatingDiffersFromHistory:
    'Players whose final rating differs from their last history row (final rating imported as shown)',
  players: 'Players in the file',
  ratedPlayers: 'Players with a rating',
  unratedPlayers: 'Players without a rating (unranked only)',
  newPlayers: 'New players',
  updatedPlayers: 'Players whose rating will be replaced',
  playersWithNativeMatches: 'Players who already played here (rating replaced by the old bot’s)',
  matches: 'Matches in the file',
  newMatches: 'New matches',
  updatedMatches: 'Matches imported before (replaced)',
  removedMatches: 'Matches imported before that the old bot no longer has (removed)',
  correctedMatches: 'Imported matches corrected here (kept as corrected)',
  ratingChanges: 'Rating history rows',
  civPicks: 'Civilization picks',
  links: 'AoE2 profile links in the file',
  newLinks: 'New profile links',
  existingLinks: 'Links already in place',
  playerHasOtherLink: 'Players who already linked another profile (kept)',
  linkConflicts: 'Profiles linked to someone else here (skipped)',
  rejectedLinks: 'Links the player removed before (skipped)',
  playersInActiveMatches: 'Players in an active match',
  erasedPlayers: 'Players skipped because they deleted their data',
  erasedPlaces: 'Match places of players who deleted their data (anonymous)',
  erasedRatingChanges: 'Rating changes of players who deleted their data (skipped)',
  createdMatches: 'Matches added',
  replacedMatches: 'Matches replaced',
  keptMatches: 'Matches kept as corrected here',
  removedChanges: 'Old rating rows removed',
  createdPlayers: 'Players added',
  unchangedPlayers: 'Players unchanged',
  unattributedCivPicks: 'Civilization picks of players without a profile link (not counted)',
  chunks: 'Parts sent',
};
