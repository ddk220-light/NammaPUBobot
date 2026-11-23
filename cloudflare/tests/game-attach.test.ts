import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import history from './fixtures/connectors/aoe2-history-v1.json';
import { createAoE2Adapter, parseAoE2Match } from '../src/games/aoe2';
import { settingsSchema, type Settings } from '../src/domain/config';
import {
  attachedGameLines,
  correlate,
  gameFits,
  type CorrelationInput,
} from '../src/domain/game-correlation';
import { matchCard } from '../src/discord/cards';
import { LobbyStore } from '../src/storage/lobby-store';
import { chooseReplay, downloadReplay, replayKey } from '../src/storage/replay-storage';
import { liveOffsets, reportedOffsets, sweepBatch } from '../src/storage/game-attach';
import type { LobbyObservation } from '../src/games/types';
import type { Match } from '../src/domain/play';
import { harness, settings, setup, current, stub, guild, game, act, person } from './harness';

harness();
const profileId = (id: string) => String(BigInt(id) - 100000000000000000n);
type Template = (typeof history.body.matches)[number];
const [ongoingTemplate, finishedTemplate] = history.body.matches as Template[];

async function playing(
  options: { count?: number; linked?: number[]; configure?: (s: Settings) => void } = {},
) {
  const count = options.count ?? 4;
  const s = settings();
  s.games[0].catalogId = 'aoe2';
  s.queues[0].checkIn.enabled = false;
  s.queues[0].size = count;
  options.configure?.(s);
  await setup(s);
  for (let n = 0; n < count; n++) await act('add', n);
  const m = await current();
  expect(m.state).toBe('playing');
  // By default link everyone; `linked` lists [side, index] pairs as side*10+index.
  const linked = options.linked
    ? options.linked.map((code) => m.teams[Math.floor(code / 10)][code % 10])
    : m.roster;
  for (const p of linked)
    expect(
      await stub().recordAction(
        guild,
        {
          id: crypto.randomUUID(),
          kind: 'link',
          gameId: game,
          userId: p.id,
          provider: 'aoe2',
          externalId: profileId(p.id),
          url: `https://www.aoe2companion.com/profile/${profileId(p.id)}`,
        },
        p.id,
        false,
      ),
    ).toMatchObject({ ok: true });
  return current();
}
/** A Companion match shaped like the fixture, with this bot match's players and teams. */
function companionGame(
  m: Match,
  options: {
    id?: number;
    template?: Template;
    startedAt?: number;
    finishedAt?: number | null;
    teams?: string[][];
    winner?: 0 | 1;
    replays?: boolean;
  } = {},
) {
  const template = options.template ?? ongoingTemplate;
  const teams = options.teams ?? m.teams.map((team) => team.map((p) => profileId(p.id)));
  const civs = template.teams.flatMap((t) =>
    t.players.map((p) => ('civName' in p ? p.civName : 'Franks')),
  );
  let n = 0;
  return {
    ...template,
    matchId: options.id ?? 9300,
    started: new Date(options.startedAt ?? Date.now() - 1000).toISOString(),
    finished:
      options.finishedAt === undefined || options.finishedAt === null
        ? null
        : new Date(options.finishedAt).toISOString(),
    teams: teams.map((profiles, side) => ({
      teamId: side + 1,
      players: profiles.map((id) => ({
        profileId: Number(id),
        name: `In-game ${id}`,
        civName: civs[n++ % civs.length],
        team: side + 1,
        ...(options.winner !== undefined ? { won: side === options.winner } : {}),
        ...(options.replays !== undefined ? { replay: options.replays } : {}),
      })),
    })),
  };
}
type Routes = {
  history?: (profile: string) => Response | Promise<Response>;
  match?: (id: string) => Response | Promise<Response>;
  replay?: (url: URL) => Response | Promise<Response>;
};
function provider(routes: Routes) {
  const original = vi.mocked(fetch).getMockImplementation()!;
  const calls: string[] = [];
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const r = new Request(input, init),
      u = new URL(r.url);
    if (u.hostname === 'data.aoe2companion.com' && u.pathname === '/api/matches') {
      calls.push(`history:${u.searchParams.get('profile_ids')}`);
      return routes.history?.(u.searchParams.get('profile_ids')!) ?? Response.json({ matches: [] });
    }
    const one = /^\/api\/matches\/(\d+)$/.exec(u.pathname);
    if (u.hostname === 'data.aoe2companion.com' && one) {
      calls.push(`match:${one[1]}`);
      return routes.match?.(one[1]) ?? new Response(null, { status: 404 });
    }
    if (u.hostname === 'aoe.ms') {
      calls.push(`replay:${u.search}`);
      return routes.replay?.(u) ?? new Response(null, { status: 404 });
    }
    return original(input, init);
  });
  return calls;
}
const games = (...matches: unknown[]) => Response.json({ page: 1, perPage: 20, matches });
const deadlines = (kind: string) =>
  runInDurableObject(stub(), (_i, s) =>
    s.storage.sql
      .exec<{ key: string; due: number }>('SELECT key,due FROM deadlines WHERE kind=?', kind)
      .toArray(),
  );
async function run(kinds = ['game', 'game_sweep', 'replay']) {
  await runInDurableObject(stub(), (_i, s) => {
    for (const kind of kinds) s.storage.sql.exec('UPDATE deadlines SET due=0 WHERE kind=?', kind);
  });
  await stub().pollLobbies(guild);
}
const selections = (matchId: string) =>
  runInDurableObject(stub(), (_i, s) =>
    s.storage.sql
      .exec<{
        user_id: string;
        selection: string;
        side: number;
        source: string;
      }>('SELECT user_id,selection,side,source FROM played_selections WHERE match_id=?', matchId)
      .toArray(),
  );
const losingCaptain = (m: Match) => Number(BigInt(m.captains[1]) - 100000000000000100n);

describe('AoE2 player games capability', () => {
  it('reads ongoing and finished games uncached and skips malformed entries', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-22T21:00:00Z'));
    const requests: unknown[] = [];
    const adapter = createAoE2Adapter({
      request: async (request) => {
        requests.push(request);
        return { status: 'ok', value: structuredClone(history.body) };
      },
    });
    const result = await adapter.playerGames!('101');
    expect(requests).toEqual([
      expect.objectContaining({
        url: 'https://data.aoe2companion.com/api/matches?profile_ids=101',
        cacheTtlMs: 0,
      }),
    ]);
    expect(result.status).toBe('ok');
    const [ongoing, finished] = (result as { value: LobbyObservation[] }).value;
    expect((result as { value: LobbyObservation[] }).value).toHaveLength(2);
    expect(ongoing).toMatchObject({
      externalId: '9300',
      phase: 'started',
      finishedAt: null,
      map: 'Arabia',
      source: 'aoe2companion-history',
    });
    expect(ongoing.players.map((p) => [p.profileId, p.team, p.selection])).toEqual([
      ['101', '1', 'Franks'],
      ['102', '1', 'Mongols'],
      ['103', '2', 'Britons'],
      ['104', '2', 'Huns'],
    ]);
    expect(finished).toMatchObject({ externalId: '9299', phase: 'finished', map: 'Arena' });
    expect(finished.elapsedDuration).toEqual({ value: 2050, unit: 'seconds' });
    expect(
      finished
        .replayReferences!.filter((r) => r.availability === 'available')
        .map((r) => r.sourceUrl),
    ).toEqual([
      'https://aoe.ms/replay/?gameId=9299&profileId=101',
      'https://aoe.ms/replay/?gameId=9299&profileId=102',
    ]);
  });
  it('passes provider failures through and rejects malformed pages', async () => {
    const adapter = (value: unknown) =>
      createAoE2Adapter({ request: async () => value as never }).playerGames!;
    expect(await adapter({ status: 'throttled', retryAfterMs: 60000 })('101')).toEqual({
      status: 'throttled',
      retryAfterMs: 60000,
    });
    expect(await adapter({ status: 'ok', value: { success: false } })('101')).toEqual({
      status: 'invalid_response',
    });
    expect(await adapter({ status: 'ok', value: [] })('101')).toEqual({
      status: 'invalid_response',
    });
    expect(await adapter({ status: 'ok', value: {} })('not-an-id')).toEqual({
      status: 'not_found',
    });
  });
  it('declares the per-game replay setting and keeps it optional', () => {
    const s = settings();
    s.games[0].catalogId = 'aoe2';
    s.games[0].connector = { enabled: false, saveReplays: true };
    expect(settingsSchema.safeParse(s).success).toBe(true);
    delete s.games[0].connector!.saveReplays;
    expect(settingsSchema.safeParse(s).success).toBe(true);
  });
});

describe('attachment rule', () => {
  const now = Date.parse('2026-11-22T21:00:00Z');
  const observation = (teams: string[][], startedAt = now - 60000, id = '9300') =>
    parseAoE2Match(
      {
        matchId: Number(id),
        started: new Date(startedAt).toISOString(),
        finished: null,
        teams: teams.map((players, i) => ({
          teamId: i + 1,
          players: players.map((p) => ({ profileId: Number(p), civName: 'Franks' })),
        })),
      },
      id,
      now,
    );
  const input = (
    linked: Record<string, string>,
    extra: Partial<CorrelationInput> = {},
  ): CorrelationInput => ({
    // Bot teams: a,b vs c,d. `linked` maps user → profile.
    roster: ['a', 'b', 'c', 'd'].map((userId, i) => ({
      userId,
      side: i < 2 ? 0 : 1,
      profileIds: linked[userId] ? [linked[userId]] : [],
    })),
    from: now - 3600000,
    to: now,
    claimed: () => false,
    ...extra,
  });
  const all = { a: '1', b: '2', c: '3', d: '4' };
  it('accepts consistent teams and lets unlinked players fill their side', () => {
    const fit = gameFits(
      observation([
        ['1', '2'],
        ['3', '4'],
      ]),
      input(all),
    )!;
    expect(fit.teams).toEqual(['1', '2']);
    expect([...fit.accounts]).toEqual([
      ['1', 'a'],
      ['2', 'b'],
      ['3', 'c'],
      ['4', 'd'],
    ]);
    // Two linked players on one side still identify the other team by elimination.
    expect(
      gameFits(
        observation([
          ['9', '8'],
          ['1', '2'],
        ]),
        input({ a: '1', b: '2' }),
      )?.teams,
    ).toEqual(['2', '1']);
    expect(
      gameFits(
        observation([
          ['1', '8'],
          ['9', '3'],
        ]),
        input({ a: '1', c: '3' }),
      ),
    ).not.toBeNull();
  });
  it.each([
    [
      'a linked player is missing',
      [
        ['1', '2'],
        ['3', '9'],
      ],
      all,
    ],
    [
      'teammates are split',
      [
        ['1', '3'],
        ['2', '4'],
      ],
      all,
    ],
    ['linked opponents share a team', [['1', '2', '3', '4'], []], all],
    ['team sizes differ', [['1', '2', '3'], ['4']], all],
    [
      'only one linked player',
      [
        ['1', '2'],
        ['3', '4'],
      ],
      { a: '1' },
    ],
    [
      'the game has extra players',
      [
        ['1', '2', '7'],
        ['3', '4'],
      ],
      all,
    ],
  ])('rejects a game when %s', (_name, teams, linked) => {
    expect(gameFits(observation(teams.filter((t) => t.length)), input(linked))).toBeNull();
  });
  it('rejects games outside the window or attached elsewhere, and prefers the latest start', () => {
    const teams = [
      ['1', '2'],
      ['3', '4'],
    ];
    expect(gameFits(observation(teams, now - 7200000), input(all))).toBeNull();
    expect(gameFits(observation(teams), input(all, { claimed: () => true }))).toBeNull();
    // An unknown account may fill an unlinked slot; another community member's may not.
    const partial = { a: '1', c: '3' };
    expect(gameFits(observation(teams), input(partial, { outsider: () => false }))).not.toBeNull();
    expect(gameFits(observation(teams), input(partial, { outsider: (p) => p === '4' }))).toBeNull();
    const early = observation(teams, now - 600000, '9301');
    const late = observation(teams, now - 60000, '9302');
    expect(correlate([early, late], input(all))?.observation.externalId).toBe('9302');
    // A tie between two different games stays manual.
    expect(correlate([early, { ...late, startedAt: early.startedAt }], input(all))).toBeNull();
  });
});

describe('automatic game attachment', () => {
  it('attaches the ongoing game of the linked roster and records civilizations', async () => {
    const m = await playing();
    const jobs = await deadlines('game');
    expect(jobs).toHaveLength(1);
    expect(jobs[0].due).toBe(m.playingAt! + liveOffsets[0]);
    const calls = provider({
      history: () =>
        games(
          companionGame(m),
          // The same players' earlier game, before this match existed.
          companionGame(m, { id: 9100, startedAt: m.createdAt - 3600000 }),
        ),
    });
    await run();
    const saved = await current();
    expect(calls.filter((c) => c.startsWith('history:'))).toHaveLength(1);
    expect(saved.game).toMatchObject({
      adapterId: 'aoe2',
      nativeId: '9300',
      map: 'Arabia',
      finishedAt: null,
      linked: 4,
    });
    expect(saved.state).toBe('playing');
    expect(saved.result).toBeNull();
    const rows = await selections(m.id);
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.source === 'game:aoe2companion-history')).toBe(true);
    for (const r of rows)
      expect(r.side).toBe(saved.teams.findIndex((t) => t.some((p) => p.id === r.user_id)));
    const card = matchCard(saved).embeds[0].description!;
    expect(card).toContain('**Game 9300** · Arabia · started');
    expect(card).toContain(`Alpha: <@${saved.teams[0][0].id}> Franks`);
    // Attached during play: no further live lookups until the result is reported.
    expect(await deadlines('game')).toEqual([]);
  });
  it('attaches with partial links, naming unlinked players from the game', async () => {
    const m = await playing({ linked: [0, 10] });
    provider({ history: () => games(companionGame(m)) });
    await run();
    const saved = await current();
    expect(saved.game).toMatchObject({ nativeId: '9300', linked: 2 });
    expect((await selections(m.id)).map((r) => r.user_id).sort()).toEqual(
      [saved.teams[0][0].id, saved.teams[1][0].id].sort(),
    );
    const lines = attachedGameLines(saved);
    expect(lines).toContain(`In-game ${profileId(saved.teams[0][1].id)}`);
    expect(lines).not.toContain(`<@${saved.teams[0][1].id}>`);
  });
  it('waits for two linked players and does not query the provider before then', async () => {
    const m = await playing({ linked: [0] });
    const calls = provider({ history: () => games(companionGame(m)) });
    await run();
    expect(calls).toEqual([]);
    expect((await current()).game).toBeUndefined();
    expect((await deadlines('game'))[0].due).toBeGreaterThan(Date.now());
  });
  it('does not attach a game with overlapping players but a different roster or split', async () => {
    const m = await playing();
    const [alpha, beta] = m.teams.map((t) => t.map((p) => profileId(p.id)));
    const calls = provider({
      history: () =>
        games(
          // Three of our players with an outsider.
          companionGame(m, { id: 9401, teams: [alpha, [beta[0], '999']] }),
          // All four, but teammates on opposite sides.
          companionGame(m, {
            id: 9402,
            teams: [
              [alpha[0], beta[0]],
              [alpha[1], beta[1]],
            ],
          }),
        ),
    });
    await run();
    expect((await current()).game).toBeUndefined();
    expect(await selections(m.id)).toEqual([]);
    // Both linked sides were asked once; the next attempt waits for the next fixed offset
    // (this run was forced before the first one, so that is still the first).
    expect(calls).toHaveLength(2);
    expect((await deadlines('game'))[0].due).toBe(m.playingAt! + liveOffsets[0]);
  });
  it('never attaches one game to two matches', async () => {
    const first = await playing();
    const startedAt = Date.now() - 1000;
    provider({ history: () => games(companionGame(first, { startedAt })) });
    await run();
    expect((await current()).game?.nativeId).toBe('9300');
    await act('loss', losingCaptain(first), { matchId: first.id });
    expect((await current()).state).toBe('finished');
    // The same four queue again straight away. Even a listing of that game whose teams fit the
    // new match exactly stays with the first match.
    for (let n = 0; n < 4; n++) await act('add', n);
    const second = await current();
    expect(second.id).not.toBe(first.id);
    expect(second.state).toBe('playing');
    const calls = provider({ history: () => games(companionGame(second, { startedAt })) });
    await run();
    expect(calls.length).toBeGreaterThan(0);
    expect((await current()).game).toBeUndefined();
    expect(await selections(second.id)).toEqual([]);
  });
  it('drops the attached game and its civilizations after a substitution', async () => {
    const m = await playing();
    provider({ history: () => games(companionGame(m)) });
    await run();
    expect((await current()).game?.nativeId).toBe('9300');
    expect(await selections(m.id)).toHaveLength(4);
    await act('force_sub', 99, {
      matchId: m.id,
      admin: true,
      target: { id: m.roster[0].id, name: m.roster[0].name },
      replacement: person(20),
    });
    const saved = await current();
    expect(saved.rosterVersion).not.toBe(m.rosterVersion);
    expect(saved.game).toBeUndefined();
    expect(await selections(m.id)).toEqual([]);
    // Looking again: the replaced player's declared account rules that game out.
    expect(await deadlines('game')).toHaveLength(1);
    await run();
    expect((await current()).game).toBeUndefined();
  });
  it('stops looking when the match is cancelled', async () => {
    const m = await playing();
    expect(await deadlines('game')).toHaveLength(1);
    await act('abort', 99, { admin: true, matchId: m.id });
    expect((await current()).state).toBe('aborted');
    expect(await deadlines('game')).toEqual([]);
    const calls = provider({ history: () => games(companionGame(m)) });
    await run();
    expect(calls).toEqual([]);
    expect((await current()).game).toBeUndefined();
  });
  it('shows the provider winner as information only and never reports a result', async () => {
    const s = (config: Settings) => {
      config.queues[0].modules.gold = config.queues[0].modules.predictions = true;
    };
    const m = await playing({ configure: s });
    provider({
      history: () =>
        games(
          companionGame(m, {
            template: finishedTemplate,
            finishedAt: Date.now() - 500,
            winner: 0,
            replays: true,
          }),
        ),
    });
    await run();
    const saved = await current();
    expect(saved.game).toMatchObject({ winner: 'alpha' });
    expect(saved).toMatchObject({ state: 'playing', result: null, changes: [] });
    expect(matchCard(saved).embeds[0].description).toContain('The game shows Alpha won.');
    const prompts = await runInDurableObject(stub(), (_i, state) =>
      state.storage.sql.exec("SELECT key FROM cards WHERE key LIKE 'end:%'").toArray(),
    );
    expect(prompts).toEqual([]);
    // Reporting stays with the losing captain.
    await act('loss', losingCaptain(saved), { matchId: saved.id });
    expect((await current()).result).toBe('alpha');
  });
  it('fills the finished game, duration and replay links after the report', async () => {
    const m = await playing();
    const startedAt = Date.now() - 2000;
    let finished = false;
    provider({
      history: () =>
        games(
          finished
            ? companionGame(m, {
                template: finishedTemplate,
                startedAt,
                finishedAt: Date.now() - 100,
                winner: 1,
                replays: true,
              })
            : companionGame(m, { startedAt }),
        ),
    });
    await run();
    expect((await current()).game?.finishedAt).toBeNull();
    await act('loss', losingCaptain(m), { matchId: m.id });
    const reported = await current();
    expect(reported.state).toBe('finished');
    expect((await deadlines('game'))[0].due).toBe(reported.closedAt! + reportedOffsets[0]);
    finished = true;
    await run();
    const saved = await current();
    expect(saved.game).toMatchObject({ nativeId: '9300', winner: 'beta', map: 'Arena' });
    expect(saved.game!.durationSeconds).toBeGreaterThanOrEqual(1);
    const links = saved.game!.replays.filter((r) => r.availability === 'available');
    expect(links[0].sourceUrl).toMatch(/^https:\/\/aoe\.ms\/replay\/\?gameId=9300&profileId=\d+$/);
    expect(matchCard(saved).embeds[0].description).toContain(`[Replays](${links[0].sourceUrl})`);
    expect(saved.result).toBe('alpha');
    // Complete: finished, civs known and replays settled. Nothing left to look up.
    expect(await deadlines('game')).toEqual([]);
  });
  it('backs off on provider throttling and keeps retrying after malformed pages', async () => {
    const m = await playing();
    provider({
      history: () => new Response(null, { status: 429, headers: { 'Retry-After': '3600' } }),
    });
    const before = Date.now();
    await run();
    expect((await current()).game).toBeUndefined();
    expect((await deadlines('game'))[0].due).toBeGreaterThanOrEqual(before + 3600000);
  });
  it('schedules the next fixed attempt after a malformed response', async () => {
    const m = await playing();
    const calls = provider({ history: () => new Response('not json') });
    await run();
    expect((await current()).game).toBeUndefined();
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect((await deadlines('game'))[0].due).toBe(m.playingAt! + liveOffsets[0]);
  });
  it('sweeps finished matches of the last week that still lack game data', async () => {
    const m = await playing();
    provider({ history: () => games() });
    await act('loss', losingCaptain(m), { matchId: m.id });
    expect((await deadlines('game_sweep'))[0].due).toBeGreaterThan(Date.now() + 86000000);
    // Two days later, the provider has published the game.
    const day = 86400000,
      shift = 2 * day;
    await runInDurableObject(stub(), (_i, s) => {
      const saved = JSON.parse(
        s.storage.sql.exec<{ config: string }>('SELECT config FROM matches WHERE id=?', m.id).one()
          .config,
      ) as Match;
      // It was played for an hour and reported two days ago.
      saved.createdAt -= shift + 3600000;
      saved.playingAt! -= shift + 3600000;
      saved.closedAt! -= shift;
      s.storage.sql.exec(
        'UPDATE matches SET created_at=?,config=? WHERE id=?',
        saved.createdAt,
        JSON.stringify(saved),
        m.id,
      );
      s.storage.sql.exec("DELETE FROM deadlines WHERE kind='game'");
    });
    const old = await current();
    const calls = provider({
      history: () =>
        games(
          companionGame(old, {
            template: finishedTemplate,
            startedAt: old.playingAt! + 60000,
            finishedAt: old.closedAt! - 60000,
            winner: 1,
            replays: false,
          }),
        ),
    });
    await run(['game_sweep']);
    const saved = await current();
    expect(calls.filter((c) => c.startsWith('history:'))).toHaveLength(1);
    expect(saved.game).toMatchObject({ nativeId: '9300', winner: 'beta' });
    expect(await selections(m.id)).toHaveLength(4);
    // The pass is complete: nothing is left to fill, so the sweep is not re-armed.
    expect(await deadlines('game_sweep')).toEqual([]);
    const stats = await stub().statistics(guild, game, saved.teams[0][0].id, 0, true);
    expect(stats.player?.civilizations?.length).toBeGreaterThan(0);
  });
  it('bounds each sweep batch and continues the pass later', async () => {
    const first = await playing();
    provider({ history: () => games() });
    const ids = [first.id];
    await act('loss', losingCaptain(first), { matchId: first.id });
    for (let i = 1; i < sweepBatch + 2; i++) {
      for (let n = 0; n < 4; n++) await act('add', n);
      const m = await current();
      ids.push(m.id);
      await act('loss', losingCaptain(m), { matchId: m.id });
    }
    // Reported an hour ago: the post-report lookups are over, only the sweep remains.
    await runInDurableObject(stub(), (_i, s) => {
      for (const id of ids) {
        const saved = JSON.parse(
          s.storage.sql.exec<{ config: string }>('SELECT config FROM matches WHERE id=?', id).one()
            .config,
        ) as Match;
        saved.closedAt! -= 3600000;
        s.storage.sql.exec('UPDATE matches SET config=? WHERE id=?', JSON.stringify(saved), id);
      }
      s.storage.sql.exec("DELETE FROM deadlines WHERE kind='game'");
    });
    const calls = provider({ history: () => games() });
    const before = Date.now();
    await run(['game_sweep']);
    // Two reads per unmatched lookup (one linked player per side), four lookups per batch.
    expect(calls).toHaveLength(sweepBatch * 2);
    const next = (await deadlines('game_sweep'))[0].due;
    expect(next).toBeGreaterThanOrEqual(before + 600000);
    expect(next).toBeLessThan(before + 3600000);
    await run(['game_sweep']);
    expect(calls).toHaveLength(ids.length * 2);
    // The pass ended with every match still incomplete: the next pass is a day later.
    expect((await deadlines('game_sweep'))[0].due).toBeGreaterThan(Date.now() + 86000000);
  });
  it('ignores matches older than the seven-day sweep window', async () => {
    const m = await playing();
    provider({ history: () => games() });
    await act('loss', losingCaptain(m), { matchId: m.id });
    await runInDurableObject(stub(), (_i, s) => {
      const saved = JSON.parse(
        s.storage.sql.exec<{ config: string }>('SELECT config FROM matches WHERE id=?', m.id).one()
          .config,
      ) as Match;
      saved.closedAt! -= 8 * 86400000;
      s.storage.sql.exec('UPDATE matches SET config=? WHERE id=?', JSON.stringify(saved), m.id);
      s.storage.sql.exec("DELETE FROM deadlines WHERE kind='game'");
    });
    const calls = provider({ history: () => games(companionGame(m)) });
    await run(['game_sweep']);
    expect(calls).toEqual([]);
    expect(await deadlines('game_sweep')).toEqual([]);
  });
});

describe('replay archive', () => {
  const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
  async function finishedWithReplay(save: boolean) {
    const m = await playing({
      configure: (s) => {
        s.games[0].connector = { enabled: false, ...(save ? { saveReplays: true } : {}) };
      },
    });
    provider({
      history: () =>
        games(
          companionGame(m, {
            template: finishedTemplate,
            finishedAt: Date.now() - 100,
            winner: 0,
            replays: true,
          }),
        ),
    });
    await run(['game']);
    await act('loss', losingCaptain(m), { matchId: m.id });
    return current();
  }
  it('downloads and keeps one replay file when the game setting is on', async () => {
    const m = await finishedWithReplay(true);
    expect(await deadlines('replay')).toHaveLength(1);
    const calls = provider({
      replay: () => new Response(zip, { headers: { 'Content-Type': 'application/octet-stream' } }),
    });
    await run(['replay']);
    const saved = await current();
    expect(calls.filter((c) => c.startsWith('replay:'))).toHaveLength(1);
    expect(saved.game!.replayFile).toMatchObject({ state: 'stored', bytes: zip.byteLength });
    const object = await env.REPLAYS!.get(saved.game!.replayFile!.key!);
    expect(new Uint8Array(await object!.arrayBuffer())).toEqual(zip);
    expect(object!.httpMetadata?.contentType).toBe('application/zip');
    expect(object!.customMetadata).toMatchObject({ matchId: m.id, nativeId: '9300' });
    expect(saved.game!.replayFile!.key).toBe(
      replayKey(guild, m.id, 'aoe2', '9300', saved.game!.replayFile!.perspectiveId),
    );
    expect(await deadlines('replay')).toEqual([]);
    await env.REPLAYS!.delete(saved.game!.replayFile!.key!);
  });
  it('stays off by default and downloads nothing', async () => {
    await finishedWithReplay(false);
    expect(await deadlines('replay')).toEqual([]);
    const calls = provider({ replay: () => new Response(zip) });
    await run(['replay']);
    expect(calls).toEqual([]);
    expect((await current()).game!.replayFile).toBeUndefined();
  });
  it('retries throttled downloads with backoff and finally records the failure', async () => {
    await finishedWithReplay(true);
    provider({
      replay: () => new Response(null, { status: 429, headers: { 'Retry-After': '900' } }),
    });
    const before = Date.now();
    await run(['replay']);
    expect((await deadlines('replay'))[0].due).toBeGreaterThanOrEqual(before + 900000);
    for (let i = 0; i < 3; i++) await run(['replay']);
    const saved = await current();
    expect(saved.game!.replayFile).toEqual({ state: 'failed', reason: 'throttled' });
    expect(await deadlines('replay')).toEqual([]);
  });
  it('keeps the setting inert without an R2 binding', async () => {
    const m = await finishedWithReplay(true);
    const s = await stub().read(guild);
    const jobs = await runInDurableObject(stub(), (_i, state) => {
      state.storage.sql.exec("DELETE FROM deadlines WHERE kind='replay'");
      const store = new LobbyStore(state, () => s.settings, {
        availability: () => 'available',
        match: (id) =>
          JSON.parse(
            state.storage.sql
              .exec<{ config: string }>('SELECT config FROM matches WHERE id=?', id)
              .one().config,
          ),
        save: () => {},
        prompt: () => {},
        audit: () => {},
      });
      store.sync(m);
      return state.storage.sql.exec("SELECT * FROM deadlines WHERE kind='replay'").toArray();
    });
    expect(jobs).toEqual([]);
  });
  it('bounds downloads to allowed hosts, binary bodies and safe redirects', async () => {
    const fetcher = (responses: Response[]) => {
      const seen: string[] = [];
      return {
        seen,
        fetch: (async (url: string) => {
          seen.push(url);
          return responses.shift()!;
        }) as unknown as typeof fetch,
      };
    };
    expect(await downloadReplay('https://evil.example/replay')).toEqual({
      status: 'invalid_response',
    });
    const html = fetcher([new Response('<html>', { headers: { 'Content-Type': 'text/html' } })]);
    expect((await downloadReplay('https://aoe.ms/replay/?gameId=1', html.fetch)).status).toBe(
      'invalid_response',
    );
    const redirected = fetcher([
      new Response(null, { status: 302, headers: { Location: 'https://files.example/r.zip' } }),
      new Response(zip),
    ]);
    const ok = await downloadReplay('https://aoe.ms/replay/?gameId=1', redirected.fetch);
    expect(ok).toMatchObject({ status: 'ok', value: { contentType: 'application/zip' } });
    expect(redirected.seen).toEqual([
      'https://aoe.ms/replay/?gameId=1',
      'https://files.example/r.zip',
    ]);
    const insecure = fetcher([
      new Response(null, { status: 302, headers: { Location: 'http://files.example/r.zip' } }),
    ]);
    expect((await downloadReplay('https://aoe.ms/replay/?gameId=1', insecure.fetch)).status).toBe(
      'invalid_response',
    );
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array(1024 * 1024)),
    });
    const big = fetcher([new Response(endless)]);
    expect((await downloadReplay('https://aoe.ms/replay/?gameId=1', big.fetch)).status).toBe(
      'invalid_response',
    );
    expect(
      chooseReplay(
        [
          {
            provider: 'x',
            matchId: '1',
            perspectiveId: '7',
            availability: 'available',
            sourceUrl: 'https://aoe.ms/replay/?gameId=1&profileId=7',
          },
          {
            provider: 'x',
            matchId: '1',
            perspectiveId: '8',
            availability: 'available',
            sourceUrl: 'https://aoe.ms/replay/?gameId=1&profileId=8',
          },
        ],
        ['8'],
      )?.perspectiveId,
    ).toBe('8');
  });
});
