import { env, exports } from 'cloudflare:workers';
import { reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyModules, type Settings } from '../src/domain/config';
import { defaultRecords } from '../src/domain/records';
import {
  buildLegacyImport,
  legacyExportSchema,
  type LegacyExport,
} from '../src/domain/legacy-import';
import pythonExport from './fixtures/nammaoe2bot-export.json';

const guild = '706320010368516198',
  channel = '1559279290577850368',
  game = '4daebc0a-55e8-4d56-a17d-d94913644910',
  queue = '81da571b-6a4a-4e5d-8e32-f4050df35a2d',
  ladder = channel;
const uid = (n: number) => String(100000000000000100n + BigInt(n));
const organizer = uid(99);
const cfg: Settings = {
  games: [
    {
      id: game,
      name: 'Age of Empires II',
      catalogId: 'aoe2',
      records: { ...defaultRecords, minimumMatches: 0, recentDays: 0 },
    },
  ],
  queues: [
    {
      id: queue,
      name: '4v4',
      gameId: game,
      channelId: channel,
      size: 8,
      enabled: true,
      checkIn: { enabled: false, seconds: 60 },
      teamMethod: 'captain',
      ratingEngine: 'aoe2',
      modules: emptyModules,
    },
  ],
};
const stub = () => env.COMMUNITIES.getByName(guild);
const sql = <T = Record<string, SqlStorageValue>>(query: string, ...args: SqlStorageValue[]) =>
  runInDurableObject(stub(), (_i, state) =>
    state.storage.sql.exec(query, ...args).toArray(),
  ) as Promise<T[]>;
const civs = ['Franks', 'britons', 'Mayans', 'Indians', 'Hindustanis', 'Teutons', 'Goths', 'Huns'];
const t0 = Date.UTC(2024, 0, 1) / 1000;

/**
 * An export shaped exactly like scripts/export_for_rts_pickup.py writes it: `pool` players play
 * `count` 4v4 matches, every ranked result has one rating row per player, every player has a
 * civilization and an AoE2 profile, and a weekly decay row exists for every 50th match.
 */
function synthetic(count: number, { pool = 40, skip = [] as number[] } = {}): LegacyExport {
  const state = Array.from({ length: pool }, (_, i) => ({
    rating: 1000 + i,
    deviation: 200,
    wins: 0,
    losses: 0,
    draws: 0,
    streak: 0,
    last: null as number | null,
  }));
  const out: LegacyExport = {
    format: 'nammaoe2bot-export',
    schemaVersion: 1,
    manifest: {
      exportedAt: '2026-11-23T12:00:00Z',
      exportedAtMs: Date.UTC(2026, 10, 23, 12),
      guild: { id: guild, name: 'Namma AoE2' },
      channels: [{ id: channel, name: 'pickup', ladder, ratingSystem: 'AoE2' }],
      ladders: [{ id: ladder, ratingSystem: 'AoE2', channels: [channel] }],
      queues: [{ key: '4', name: '4v4', ladder, matches: count }],
      counts: {},
      sourceCounts: {},
      skipped: {},
      notes: [],
    },
    players: [],
    matches: [],
    ratingChanges: [],
    profileLinks: [],
    civPicks: [],
    lobbies: [],
    replays: [],
  };
  let change = 1;
  for (let i = 0; i < count; i++) {
    const at = t0 + i * 3600,
      matchId = String(1000 + i),
      seats = Array.from({ length: 8 }, (_, k) => (i * 3 + k * 5) % pool),
      result = i % 7 === 6 ? 'draw' : i % 2 ? 'alpha' : 'beta';
    if (skip.includes(i)) {
      change += 8;
      continue;
    }
    out.matches.push({
      matchId,
      ladder,
      queueKey: '4',
      queueName: '4v4',
      reportedAt: at,
      result,
      scores: result === 'draw' ? null : [1, 0],
      maps: ['Arabia'],
      players: seats.map((p, k) => ({
        userId: uid(p),
        name: `Player ${p}`,
        team: k < 4 ? 0 : 1,
      })),
    });
    for (const [k, p] of seats.entries()) {
      const s = state[p],
        won = result !== 'draw' && (k < 4 ? 'alpha' : 'beta') === result,
        delta = result === 'draw' ? 0 : won ? 16 : -16;
      out.ratingChanges.push({
        id: String(change++),
        ladder,
        userId: uid(p),
        matchId,
        at,
        before: s.rating,
        after: s.rating + delta,
        deviationBefore: s.deviation,
        deviationAfter: Math.max(60, s.deviation - 1),
        reason: '4v4',
      });
      s.rating += delta;
      s.deviation = Math.max(60, s.deviation - 1);
      if (result === 'draw') s.draws++;
      else if (won) s.wins++;
      else s.losses++;
      s.streak =
        result === 'draw' ? 0 : won ? Math.max(s.streak, 0) + 1 : Math.min(s.streak, 0) - 1;
      s.last = at;
      out.civPicks.push({
        matchId,
        userId: uid(p),
        civ: civs[(i + k) % civs.length],
        aoe2MatchId: String(300000000 + i),
        at,
      });
    }
    out.lobbies.push({
      matchId,
      aoe2MatchId: String(300000000 + i),
      launchedAt: at - 1800,
      map: 'Arabia',
    });
    if (i % 50 === 49) {
      const s = state[0];
      out.ratingChanges.push({
        id: String(change++),
        ladder,
        userId: uid(0),
        matchId: null,
        at: at + 60,
        before: s.rating,
        after: s.rating - 5,
        deviationBefore: s.deviation,
        deviationAfter: s.deviation + 5,
        reason: 'inactivity rating decay',
      });
      s.rating -= 5;
      s.deviation += 5;
    }
  }
  out.players = state.map((s, p) => ({
    ladder,
    userId: uid(p),
    name: `Player ${p}`,
    rating: s.rating,
    deviation: s.deviation,
    wins: s.wins,
    losses: s.losses,
    draws: s.draws,
    streak: s.streak,
    hidden: p === 39,
    lastRankedAt: s.last,
  }));
  out.profileLinks = state.map((_, p) => ({
    userId: uid(p),
    profileId: String(5000000 + p),
    name: `aoe ${p}`,
    confidence: 'self',
    boundAt: t0,
  }));
  // A weaker second profile for one player: only the strongest binding is linked.
  out.profileLinks.push({
    userId: uid(0),
    profileId: '9999999',
    name: 'smurf',
    confidence: 'seed',
    boundAt: t0 + 10,
  });
  return legacyExportSchema.parse(out);
}
const hex = async (text: string) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))),
    (n) => n.toString(16).padStart(2, '0'),
  ).join('');
async function build(bundle: LegacyExport, matchesPerChunk?: number) {
  return buildLegacyImport(bundle, {
    ladder,
    gameId: game,
    queues: { '4': queue },
    digest: await hex(JSON.stringify(bundle)),
    matchesPerChunk,
  });
}
async function begin(built: Awaited<ReturnType<typeof build>>) {
  const preview = await stub().legacyImportPreview(guild, built.plan);
  expect(preview.errors).toEqual([]);
  const started = await stub().legacyImportStart(guild, built.plan, preview.target, organizer);
  if (!started.ok) throw new Error(started.error);
  return { preview, started };
}
async function migrate(bundle: LegacyExport, matchesPerChunk?: number) {
  const built = await build(bundle, matchesPerChunk);
  const { preview, started } = await begin(built);
  for (const chunk of built.chunks)
    if (!started.received.includes(chunk.seq)) {
      const sent = await stub().legacyImportChunk(guild, started.sessionId, chunk);
      if (!sent.ok) throw new Error(sent.error);
    }
  const committed = await stub().legacyImportCommit(guild, started.sessionId, organizer);
  if (!committed.ok) throw new Error(committed.error);
  return { built, preview, started, committed };
}
const player = async (n: number) => (await stub().statistics(guild, game, uid(n), 0, true)).player!;
const count = async (table: string, where = '1=1') =>
  (await sql<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`))[0].n;
const trackedMatch = async (sourceId: string) =>
  (
    await sql<{ local_id: string }>(
      "SELECT local_id FROM legacy_import_rows WHERE kind='match' AND source_key=?",
      sourceId,
    )
  )[0].local_id;

beforeEach(async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(new Request(input, init).url);
    if (url.pathname.endsWith('/users/@me/guilds'))
      return Response.json([{ id: guild, name: 'Namma', permissions: '32' }]);
    return Response.json({});
  });
  expect(await stub().save(guild, 0, cfg, organizer, 'save')).toMatchObject({ ok: true });
});
afterEach(async () => {
  await reset();
  vi.restoreAllMocks();
});

describe('batched import of the old bot', () => {
  it('imports 3,500 matches × 8 players in chunks, far past the old 500/8,000 caps', async () => {
    const bundle = synthetic(3500);
    const { built, preview, committed } = await migrate(bundle);
    expect(built.plan.chunks.filter((c) => c.kind === 'matches')).toHaveLength(9);
    expect(preview.counts).toMatchObject({ players: 40, newPlayers: 40, newMatches: 3500 });
    expect(committed).toMatchObject({ ok: true, alreadyImported: false });
    expect(committed.ok && committed.counts).toMatchObject({
      createdMatches: 3500,
      createdPlayers: 40,
      newLinks: 40,
      civPicks: 28000,
    });
    expect(await count('matches')).toBe(3500);
    expect(await count('participants')).toBe(28000);
    // 28,000 match rows plus one decay row per 50 matches, stored with deviations.
    expect(await count('rating_changes')).toBe(28070);
    expect(await count('rating_details', "source='nammaoe2bot'")).toBe(28070);
    // Final ratings exactly as exported: no recalculation.
    for (const p of bundle.players.slice(0, 5))
      expect(await player(Number(BigInt(p.userId) - 100000000000000100n))).toMatchObject({
        rating: p.rating,
        deviation: p.deviation,
        wins: p.wins,
        losses: p.losses,
        draws: p.draws,
        streak: p.streak,
        source: `nammaoe2bot:${guild}`,
      });
    const one = await player(1);
    expect(one.history[0]).toMatchObject({ source: 'nammaoe2bot', reason: '4v4' });
    expect(one.history.length).toBe(30);
    expect(one.recent[0].note).toContain('Imported from the old bot');
    expect((await player(39)).hidden).toBe(true);
    const leaderboard = await stub().statistics(guild, game);
    expect(leaderboard.total).toBe(39);
  }, 180000);

  it('puts profile links and civilization picks where the bot reads them', async () => {
    const bundle = synthetic(40);
    // Someone else here already owns player 2's AoE2 profile: that link is skipped, not moved.
    await runInDurableObject(stub(), (_i, s) => {
      s.storage.sql.exec(
        "INSERT INTO profile_refs VALUES(?,?,?,?,?,'admin',0)",
        game,
        'aoe2',
        '5000002',
        uid(70),
        'https://www.aoe2companion.com/profile/5000002',
      );
    });
    const { committed, built } = await migrate(bundle);
    expect(built.notes).toMatchObject({ extraProfilesNotLinked: 1 });
    expect(committed.ok && committed.counts).toMatchObject({ newLinks: 39, linkConflicts: 1 });
    const zero = await player(0);
    expect(zero.profiles).toEqual([
      expect.objectContaining({
        provider: 'aoe2',
        external_id: '5000000',
        provenance: 'imported:nammaoe2bot:self',
        trust: 'declared',
        url: 'https://www.aoe2companion.com/profile/5000000',
      }),
    ]);
    expect(zero.civilizations.reduce((n, c) => n + c.games, 0)).toBeGreaterThan(0);
    // Old spellings are matched to the catalog; names the catalog lacks are kept as written.
    const names = new Set(
      (await sql<{ selection: string }>('SELECT DISTINCT selection FROM played_selections')).map(
        (r) => r.selection,
      ),
    );
    expect(names).toContain('Britons');
    expect(names).toContain('Indians');
    // Player 2's picks are kept out of the stats rather than credited through someone else's link.
    expect((await player(2)).civilizations).toEqual([]);
    const refs = await sql<{ aoe2: string; map: string }>(
      "SELECT json_extract(details,'$.aoe2MatchIds[0]') AS aoe2,json_extract(details,'$.map') AS map FROM legacy_import_rows WHERE kind='match' AND source_key='1000'",
    );
    expect(refs).toEqual([{ aoe2: '300000000', map: 'Arabia' }]);
  });

  it('re-imports idempotently, adds newer matches and never disturbs native matches', async () => {
    const first = synthetic(120);
    await migrate(first, 50);
    // A match played natively in the new bot between the two imports.
    const native = await stub().play(guild, {
      id: crypto.randomUUID(),
      kind: 'manual_create',
      actor: { id: organizer, name: 'Organizer' },
      admin: true,
      channelId: channel,
      queue,
      result: 'alpha',
      teams: [[{ id: uid(80), name: 'New 80' }], [{ id: uid(81), name: 'New 81' }]],
    });
    expect(native.ok).not.toBe(false);
    expect(await count('matches')).toBe(121);
    // The same file again changes nothing.
    const again = await migrate(first, 50);
    expect(again.started.ok && again.started.alreadyImported).toBe(true);
    expect(again.committed).toMatchObject({ alreadyImported: true });
    // A newer export: 30 more matches, and match #1005 was undone in the old bot.
    const newer = synthetic(150, { skip: [5] });
    const { preview, committed } = await migrate(newer, 50);
    expect(preview.counts).toMatchObject({
      newMatches: 30,
      updatedMatches: 119,
      removedMatches: 1,
      updatedPlayers: 40,
    });
    expect(committed.ok && committed.counts).toMatchObject({
      createdMatches: 30,
      replacedMatches: 119,
      removedMatches: 1,
      removedChanges: 8,
    });
    expect(await count('matches')).toBe(150);
    expect(await count('matches', 'id NOT IN (SELECT local_id FROM legacy_import_rows)')).toBe(1);
    expect(await count('legacy_import_rows', "kind='match'")).toBe(149);
    expect(await count('rating_changes', "id LIKE 'legacy:%'")).toBe(149 * 8 + 3);
    const final = newer.players[3];
    expect(await player(3)).toMatchObject({ rating: final.rating, wins: final.wins });
    expect((await stub().statistics(guild, game, uid(80))).player?.wins).toBe(1);
  });

  it('resumes after a failed chunk without duplicating anything', async () => {
    const bundle = synthetic(200);
    const built = await build(bundle, 50);
    const { started } = await begin(built);
    expect(started.ok && started.received).toEqual([]);
    const id = started.ok ? started.sessionId : '';
    expect((await stub().legacyImportChunk(guild, id, built.chunks[0])).ok).toBe(true);
    await runInDurableObject(stub(), (_i, s) => {
      s.storage.sql.exec(
        "CREATE TRIGGER interrupt_import BEFORE INSERT ON rating_changes BEGIN SELECT RAISE(ABORT,'Injected interruption'); END",
      );
    });
    const failed = await stub().legacyImportChunk(guild, id, built.chunks[1]);
    expect(failed).toMatchObject({ ok: false, status: 500 });
    // The failed chunk left nothing behind: one transaction per chunk.
    expect(await count('matches')).toBe(50);
    expect(await stub().legacyImportCommit(guild, id, organizer)).toMatchObject({
      ok: false,
      error: expect.stringContaining('have not arrived'),
    });
    await runInDurableObject(stub(), (_i, s) => {
      s.storage.sql.exec('DROP TRIGGER interrupt_import');
    });
    // Choosing the same file again continues the same session.
    const preview = await stub().legacyImportPreview(guild, built.plan);
    expect(preview.session).toEqual({ id, received: 1, expected: built.chunks.length });
    const resumed = await stub().legacyImportStart(guild, built.plan, preview.target, organizer);
    expect(resumed.ok && resumed.received).toEqual([0]);
    // A resent chunk is acknowledged without being applied twice.
    expect(await stub().legacyImportChunk(guild, id, built.chunks[0])).toMatchObject({
      ok: true,
      alreadyReceived: true,
    });
    for (const chunk of built.chunks.slice(1))
      expect((await stub().legacyImportChunk(guild, id, chunk)).ok).toBe(true);
    expect((await stub().legacyImportCommit(guild, id, organizer)).ok).toBe(true);
    expect(await count('matches')).toBe(200);
    expect(await count('rating_changes')).toBe(200 * 8 + 4);
    expect(await stub().legacyImportStatus(guild, id)).toMatchObject({ status: 'committed' });
  });

  it('undoes an imported match with its stored deltas and keeps that correction on re-import', async () => {
    const bundle = synthetic(60);
    // Match #1010 lost one rating row in the old bot.
    bundle.ratingChanges = bundle.ratingChanges.filter(
      (c) => !(c.matchId === '1010' && c.userId === uid((10 * 3) % 40)),
    );
    await migrate(bundle);
    const undo = (matchId: string) =>
      stub().play(guild, {
        id: crypto.randomUUID(),
        kind: 'undo',
        admin: true,
        actor: { id: organizer, name: 'Organizer' },
        channelId: channel,
        matchId,
        version: 1,
      });
    const last = bundle.matches.at(-1)!;
    const seat = last.players[0];
    const n = Number(BigInt(seat.userId) - 100000000000000100n);
    const before = await player(n);
    const delta = bundle.ratingChanges.find(
      (c) => c.matchId === last.matchId && c.userId === seat.userId,
    )!;
    expect((await undo(await trackedMatch(last.matchId))).ok).not.toBe(false);
    expect((await player(n)).rating).toBe(before.rating - (delta.after - delta.before));
    const incomplete = await undo(await trackedMatch('1010'));
    expect(incomplete).toMatchObject({ ok: false });
    expect(incomplete.content).toContain('missing original rating deltas');
    // Re-import of a newer export keeps this bot's correction instead of restoring the match.
    const newer = synthetic(61);
    const { preview, committed } = await migrate(newer);
    expect(preview.counts.correctedMatches).toBe(1);
    expect(committed.ok && committed.counts.keptMatches).toBe(1);
    expect(
      (
        await sql<{ state: string }>(
          'SELECT state FROM matches WHERE id=?',
          await trackedMatch(last.matchId),
        )
      )[0].state,
    ).toBe('undone');
  });

  it('imports exactly what scripts/export_for_rts_pickup.py writes', async () => {
    // Generated by tests/test_export_for_rts_pickup.py from the old MySQL schema.
    const bundle = legacyExportSchema.parse(pythonExport);
    const built = buildLegacyImport(bundle, {
      ladder,
      gameId: game,
      queues: { '4': queue, 'name:4v4': queue },
      digest: await hex(JSON.stringify(pythonExport)),
    });
    expect(built.notes).toEqual({
      playersWithoutDiscordAccount: 1,
      placesWithoutDiscordAccount: 1,
      rankedMatchesWithMissingChanges: 1,
      matchesWithoutTwoTeams: 1,
    });
    expect(built.plan.players.map((p) => [p.id, p.rating])).toEqual([
      [uid(1), 1016],
      [uid(2), 984],
      [uid(4), null],
      ['123456789012345679', 1000],
    ]);
    const { preview, started } = await begin(built);
    expect(preview.counts).toMatchObject({ ratedPlayers: 3, unratedPlayers: 1, newMatches: 2 });
    for (const chunk of built.chunks)
      expect((await stub().legacyImportChunk(guild, started.sessionId, chunk)).ok).toBe(true);
    const committed = await stub().legacyImportCommit(guild, started.sessionId, organizer);
    expect(committed.ok && committed.counts).toMatchObject({
      createdMatches: 2,
      createdPlayers: 3,
      unratedPlayers: 1,
      newLinks: 2,
      civPicks: 2,
    });
    const alpha = await player(1);
    expect(alpha).toMatchObject({ rating: 1016, deviation: 195, wins: 1, draws: 1, streak: 1 });
    expect(alpha.civilizations).toEqual([
      expect.objectContaining({ selection: 'Franks', games: 1, wins: 1 }),
    ]);
    expect(alpha.profiles[0]).toMatchObject({
      external_id: '5000001',
      provenance: 'imported:nammaoe2bot:self',
    });
    const win = alpha.recent.find((m) => m.note?.includes('#11'))!;
    expect(win.teams[0].map((p) => p.name)).toContain('Deleted player');
    expect(win.note).toContain('cannot be undone here');
    expect((await player(2)).history.map((h) => h.reason)).toEqual([
      'inactivity rating decay',
      '4v4',
    ]);
    expect(
      (await stub().statistics(guild, game, '123456789012345679', 0, true)).player?.hidden,
    ).toBe(true);
    expect((await stub().statistics(guild, game, uid(4))).player).toBeNull();
  });

  it('leaves out what cannot be represented instead of failing the whole part', async () => {
    const bundle = synthetic(3);
    bundle.matches[1].players = Array.from({ length: 34 }, (_, k) => ({
      userId: uid(k),
      name: `Player ${k}`,
      team: (k % 2) as 0 | 1,
    }));
    const { built, committed } = await migrate(bundle);
    expect(built.notes).toMatchObject({ matchesWithOversizedTeams: 1 });
    // Its rating rows stay in the players' history without a match.
    expect(committed.ok && committed.counts).toMatchObject({ createdMatches: 2 });
    expect(await count('rating_changes', 'match_id IS NULL')).toBe(8);
  });

  it('never brings back a player who deleted their data, from an older or a newer export', async () => {
    const gone = uid(0); // two AoE2 profiles, a decay row, civ picks and many matches
    const bundle = synthetic(60);
    await migrate(bundle);
    expect(await stub().deletePlayer(guild, gone, organizer)).toMatchObject({ ok: true });
    const everywhere = async () =>
      runInDurableObject(stub(), (_i, state) => {
        const found: string[] = [];
        for (const { name } of state.storage.sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
          )
          .toArray())
          if (
            JSON.stringify(state.storage.sql.exec(`SELECT * FROM "${name}"`).toArray()).includes(
              gone,
            )
          )
            found.push(name);
        if (JSON.stringify([...state.storage.kv.list()]).includes(gone)) found.push('kv');
        return found;
      });
    expect(await everywhere()).toEqual([]);
    // The same history again (as a fresh export file), then a newer export.
    for (const again of [bundle, synthetic(61)]) {
      const built = buildLegacyImport(again, {
        ladder,
        gameId: game,
        queues: { '4': queue },
        digest: await hex(`${JSON.stringify(again)}:${Math.random()}`),
      });
      const { preview, started } = await begin(built);
      expect(preview.counts.erasedPlayers).toBe(1);
      expect(preview.warnings).toContain(
        '1 player skipped because they deleted their data. Their places in shared matches stay anonymous.',
      );
      for (const chunk of built.chunks)
        expect((await stub().legacyImportChunk(guild, started.sessionId, chunk)).ok).toBe(true);
      const committed = await stub().legacyImportCommit(guild, started.sessionId, organizer);
      expect(committed.ok && committed.counts).toMatchObject({
        erasedPlaces: expect.any(Number),
        erasedRatingChanges: 1,
      });
      expect(await everywhere()).toEqual([]);
    }
    expect(await stub().statistics(guild, game, gone, 0, true)).toMatchObject({ player: null });
    // Their seats stay anonymous, so everyone else's match history keeps its shape.
    const seats = synthetic(61).matches.filter((m) => m.players.some((p) => p.userId === gone));
    expect(seats.length).toBeGreaterThan(0);
    expect(
      await count('matches', `instr(config,'"name":"Deleted player"')>0 AND state='finished'`),
    ).toBe(seats.length);
    expect(await count('legacy_import_erasures')).toBe(1);
  });

  it('forgets the deletion list when the whole community is wiped', async () => {
    await migrate(synthetic(10));
    expect((await stub().deletePlayer(guild, uid(1), organizer)).ok).toBe(true);
    const salt = () =>
      runInDurableObject(stub(), (_i, state) => state.storage.kv.get('legacyImportErasureSalt'));
    expect(await salt()).toMatch(/^[0-9a-f]{64}$/);
    // Only a salted hash is kept, never the raw Discord ID.
    const [row] = await sql<{ hash: string }>('SELECT hash FROM legacy_import_erasures');
    expect(row.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.hash).not.toContain(uid(1));
    expect((await stub().deleteCommunity(guild)).ok).toBe(true);
    expect(await salt()).toBeUndefined();
    expect(await count('legacy_import_erasures')).toBe(0);
  });

  it('still restores operational backups taken before the import tables existed', async () => {
    await migrate(synthetic(20));
    const backup = await stub().operationalBackup(guild);
    for (const table of Object.keys(backup.tables))
      if (table.startsWith('legacy_import_')) delete backup.tables[table];
    const copy = env.COMMUNITIES.getByName(`recovery:legacy:${guild}`);
    expect(
      await copy.operationalRestore(guild, {
        ...backup,
        sourceApplicationId: backup.sourceApplicationId!,
      }),
    ).toMatchObject({ restored: true });
    expect((await copy.records(guild)).matches.length).toBeGreaterThan(0);
  });

  it('serves the session over HTTP for signed-in organizers', async () => {
    const session = 'a'.repeat(64),
      csrf = 'b'.repeat(64),
      base = 'https://setup.example';
    await env.AUTH.getByName(`session:${session}`).saveSession({
      user: { id: organizer, username: 'admin', avatar: null },
      accessToken: 'test-access',
      expiresAt: Date.now() + 60000,
      csrf,
    });
    const headers = {
      Cookie: `__Host-cg-session=${session}`,
      Origin: base,
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrf,
    };
    const post = (path: string, body: unknown) =>
      exports.default.fetch(`${base}/api/communities/${guild}/import/legacy/${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
    const built = await build(synthetic(30), 20);
    const preview = (await (await post('preview', built.plan)).json()) as { target: string };
    const started = (await (
      await post('start', { plan: built.plan, target: preview.target })
    ).json()) as { sessionId: string };
    for (const chunk of built.chunks)
      expect((await post(`${started.sessionId}/chunk`, chunk)).status).toBe(200);
    const bad = await post(`${started.sessionId}/chunk`, { ...built.chunks[0], seq: 5 });
    expect(bad.status).toBe(409);
    expect((await post(`${started.sessionId}/commit`, {})).status).toBe(200);
    expect(
      (
        await exports.default.fetch(
          `${base}/api/communities/${guild}/import/legacy/${started.sessionId}`,
          { headers },
        )
      ).status,
    ).toBe(200);
    expect(await count('matches')).toBe(30);
  });
});
