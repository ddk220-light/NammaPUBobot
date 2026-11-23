import { gzipSync } from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';
import { guild, mockApp, queue } from './fixtures';
import type { LegacyChunk, LegacyExport, LegacyPlan } from '../src/domain/legacy-import';

const ladder = '706320010368516200';
const uid = (n: number) => String(100000000000000100n + BigInt(n));
/** An old-bot export of `count` 4v4 matches between 16 players, as the Python exporter writes it. */
function oldBotExport(count: number): LegacyExport {
  const players = Array.from({ length: 16 }, (_, p) => ({
    ladder,
    userId: uid(p),
    name: `Player ${p}`,
    rating: 1000 + p,
    deviation: 150,
    wins: 3,
    losses: 2,
    draws: 0,
    streak: 1,
    hidden: false,
    lastRankedAt: 1700000000,
  }));
  const t0 = 1700000000;
  return {
    format: 'nammaoe2bot-export',
    schemaVersion: 1,
    manifest: {
      exportedAt: '2026-11-23T12:00:00Z',
      exportedAtMs: Date.UTC(2026, 10, 23, 12),
      guild: { id: guild, name: 'Friends’ game night' },
      channels: [{ id: ladder, name: 'pickups', ladder, ratingSystem: 'AoE2' }],
      ladders: [{ id: ladder, ratingSystem: 'AoE2', channels: [ladder] }],
      queues: [{ key: '4', name: 'Evening games', ladder, matches: count }],
      counts: {},
      sourceCounts: {},
      skipped: {},
      notes: [],
    },
    players,
    matches: Array.from({ length: count }, (_, i) => ({
      matchId: String(1000 + i),
      ladder,
      queueKey: '4',
      queueName: 'Evening games',
      reportedAt: t0 + i * 3600,
      result: i % 2 ? 'alpha' : 'beta',
      scores: [1, 0],
      maps: ['Arabia'],
      players: Array.from({ length: 8 }, (_, k) => ({
        userId: uid((i + k * 2) % 16),
        name: `Player ${(i + k * 2) % 16}`,
        team: k < 4 ? 0 : 1,
      })),
    })) as LegacyExport['matches'],
    ratingChanges: Array.from({ length: count * 8 }, (_, n) => ({
      id: String(n + 1),
      ladder,
      userId: uid((Math.floor(n / 8) + (n % 8) * 2) % 16),
      matchId: String(1000 + Math.floor(n / 8)),
      at: t0 + Math.floor(n / 8) * 3600,
      before: 1000,
      after: 1016,
      deviationBefore: 150,
      deviationAfter: 149,
      reason: 'Evening games',
    })),
    profileLinks: [],
    civPicks: [],
    lobbies: [],
    replays: [],
  };
}
interface Server {
  previews: LegacyPlan[];
  chunks: number[];
  commits: number;
  received: number[];
  limitOnce: Set<number>;
  failOnce: Set<number>;
}
async function legacyServer(page: Page) {
  const server: Server = {
    previews: [],
    chunks: [],
    commits: 0,
    received: [],
    limitOnce: new Set(),
    failOnce: new Set(),
  };
  await page.route('**/api/communities/*/import/legacy/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
      route.fulfill({ status, json: body, headers });
    if (path.endsWith('/preview')) {
      const plan = route.request().postDataJSON() as LegacyPlan;
      server.previews.push(plan);
      return json({
        ok: true,
        target: 'legacy-target',
        errors: [],
        warnings: ['2 players already have a rating in this game.'],
        counts: { players: plan.players.length, matches: plan.matchIds.length, newMatches: 3 },
        session: server.received.length
          ? { id: 'a'.repeat(32), received: server.received.length, expected: plan.chunks.length }
          : null,
        alreadyImported: false,
      });
    }
    if (path.endsWith('/start'))
      return json({ ok: true, sessionId: 'a'.repeat(32), received: server.received });
    if (path.endsWith('/chunk')) {
      const chunk = route.request().postDataJSON() as LegacyChunk;
      server.chunks.push(chunk.seq);
      if (server.limitOnce.delete(chunk.seq))
        return route.fulfill({ status: 429, headers: { 'Retry-After': '1' }, body: '' });
      if (server.failOnce.delete(chunk.seq))
        return json({ code: 'import_conflict', error: 'Storage was busy.' }, 409);
      if (!server.received.includes(chunk.seq)) server.received.push(chunk.seq);
      return json({ ok: true, seq: chunk.seq, alreadyReceived: false, counts: {} });
    }
    if (path.endsWith('/commit')) {
      server.commits++;
      return json({
        ok: true,
        sessionId: 'a'.repeat(32),
        source: `nammaoe2bot:${guild}:${ladder}`,
        counts: { createdMatches: 900, createdPlayers: 16, chunks: 3 },
        warnings: [],
        alreadyImported: false,
      });
    }
    return route.fallback();
  });
  return server;
}
async function chooseExport(page: Page, bundle: LegacyExport) {
  await page.goto(`/?community=${guild}&view=players`);
  await page.locator('[data-legacy-section] > summary').click();
  await page.locator('[data-kind="legacy-import"] [name="file"]').setInputFiles({
    name: 'rts-pickup-export.json.gz',
    mimeType: 'application/gzip',
    buffer: gzipSync(JSON.stringify(bundle)),
  });
  await page.getByRole('button', { name: 'Preview move', exact: true }).click();
}

test('moves an old-bot export in rate-limited parts and reports the result', async ({ page }) => {
  await mockApp(page);
  const server = await legacyServer(page);
  server.limitOnce.add(1);
  await chooseExport(page, oldBotExport(900));
  await expect(page.getByRole('heading', { name: 'Review the move' })).toBeFocused();
  await expect(page.getByRole('combobox', { name: 'Evening games · 900 matches' })).toHaveValue(
    queue,
  );
  await expect(page.getByText('2 players already have a rating in this game.')).toBeVisible();
  const plan = server.previews[0];
  expect(plan.matchIds).toHaveLength(900);
  expect(plan.queues).toEqual({ '4': queue });
  expect(plan.chunks.map((c) => [c.kind, c.rows])).toEqual([
    ['matches', 400],
    ['matches', 400],
    ['matches', 100],
  ]);
  await page.getByRole('button', { name: 'Import 900 matches', exact: true }).click();
  await expect(page.locator('#legacy-import-progress')).toContainText('Waiting');
  await expect(page.getByRole('heading', { name: 'Move complete' })).toBeVisible();
  await expect(page.locator('#notice')).toContainText('Move complete: 900 matches imported.');
  // The rate-limited part was resent after waiting, and nothing else twice.
  expect(server.chunks).toEqual([0, 1, 1, 2]);
  expect(server.commits).toBe(1);
});

test('a paused move continues with only the missing parts', async ({ page }) => {
  await mockApp(page);
  const server = await legacyServer(page);
  server.failOnce.add(2);
  await chooseExport(page, oldBotExport(900));
  await page.getByRole('button', { name: 'Import 900 matches', exact: true }).click();
  await expect(page.locator('#notice')).toContainText('The move paused after 2 of 3 parts');
  expect(server.commits).toBe(0);
  // The file stays loaded: previewing again finds the unfinished session.
  await page.getByRole('button', { name: 'Preview move', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Continue the move' })).toBeVisible();
  await expect(page.getByText('stopped after 2 of 3 parts')).toBeVisible();
  await page.getByRole('button', { name: 'Continue import', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Move complete' })).toBeVisible();
  expect(server.chunks).toEqual([0, 1, 2, 2]);
  expect(server.commits).toBe(1);
});

test('changing the queue mapping requires a new preview', async ({ page }) => {
  await mockApp(page);
  const server = await legacyServer(page);
  await chooseExport(page, oldBotExport(10));
  await expect(page.getByRole('button', { name: 'Import 10 matches' })).toBeVisible();
  await page
    .getByRole('combobox', { name: 'Evening games · 10 matches' })
    .selectOption({ label: 'Do not import' });
  await expect(page.getByRole('button', { name: 'Import 10 matches' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Preview move', exact: true }).click();
  await expect(page.getByText('Matches in queues you did not map (not imported)')).toBeAttached();
  expect(server.previews.at(-1)!.matchIds).toEqual([]);
});
