import { test, expect } from '@playwright/test';
import { mockApp, guild, game, user } from './fixtures';
import { ratingSeries, type ChartStyle } from '../src/charts/rating';

const shots = process.env.RANK_SHOTS;
const end = Date.UTC(2026, 10, 22, 18);
function changes() {
  let rating = 1420;
  return Array.from({ length: 60 }, (_, i) => {
    const before = rating;
    rating += ((i * 7) % 11) - 4;
    return { at: end - (59 - i) * 86400000 * 0.9, before, after: rating };
  });
}
function card(style: ChartStyle) {
  return {
    standing: { place: 4, total: 37, reason: null },
    form: ['W', 'W', 'L', 'D', 'W', 'L', 'W', 'W', 'L', 'W'],
    teammate: { userId: '100000000000000009', name: 'Ally <b>', games: 9, wins: 7 },
    nemesis: { userId: '100000000000000008', name: 'Rival', games: 6, losses: 5 },
    factions: {
      singular: 'Civilization',
      plural: 'Civilizations',
      minimum: 3,
      recorded: 14,
      best: [{ selection: 'Franks', games: 6, wins: 5, losses: 1, draws: 0 }],
      worst: [{ selection: 'Mongols', games: 4, wins: 1, losses: 3, draws: 0 }],
      mostPlayed: { selection: 'Franks', games: 6, wins: 5, losses: 1, draws: 0 },
    },
    uncertainty: false,
    chart: ratingSeries(changes(), { style, timeZone: 'Asia/Kolkata' }),
  };
}

test('the player page shows the rank card and the same rating chart as /rank', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await mockApp(page);
  let style: ChartStyle = 'candles';
  const player = {
    id: user,
    name: 'Player One',
    rating: 1450,
    deviation: 120,
    wins: 10,
    losses: 7,
    draws: 1,
    streak: 2,
  };
  await page.route('**/statistics/**', (route) =>
    route.fulfill({
      json: {
        gameId: game,
        gameName: 'Age of Empires II',
        visibility: 'public',
        policy: { minimumMatches: 1, recentDays: 30 },
        page: 0,
        pages: 1,
        total: 1,
        leaderboard: [{ ...player, lastRankedAt: end, rank: 'A' }],
        player: {
          ...player,
          hidden: false,
          lastRankedAt: end,
          source: 'local',
          rank: 'A',
          peak: 1500,
          matchCount: 18,
          winRate: 10 / 18,
          eligible: true,
          history: [],
          profiles: [],
          civilizations: [],
          relationships: [],
          recent: [],
          card: card(style),
        },
      },
    }),
  );
  await page.goto(`/stats?community=${guild}&game=${game}&user=${user}`);
  const overview = page.locator('[data-profile-panel="overview"]');
  await expect(overview.locator('.player-card')).toContainText('#4 of 37');
  await expect(overview).toContainText('Ally <b> · won 7 of 9 games together');
  await expect(overview).toContainText('Rival · beat this player 5 of 6 times');
  await expect(overview).toContainText('Franks 5–1 (83%)');
  await expect(overview).toContainText('Mongols 1–3 (25%)');
  await expect(overview.getByRole('img', { name: /6 wins, 3 losses, 1 draw/ })).toBeVisible();
  // No uncertainty for an engine without one.
  await expect(overview.locator('.stats-summary dd').first()).toHaveText('1450');
  const chart = overview.getByRole('img', { name: /^Daily rating candles for the 60 days to/ });
  await expect(chart).toBeVisible();
  const box = await chart.boundingBox();
  expect(box!.width / box!.height).toBeCloseTo(640 / 300, 1);
  await expect(overview.locator('.rank-chart figcaption')).toContainText(
    'Days start at midnight Asia/Kolkata.',
  );
  if (shots) await overview.screenshot({ path: `${shots}/web-player-card-candles.png` });
  style = 'line';
  await page.getByRole('button', { name: 'Reload statistics' }).click();
  await expect(overview.getByRole('img', { name: /^Rating after each match/ })).toBeVisible();
  if (shots)
    await overview.locator('.rank-chart').screenshot({ path: `${shots}/web-chart-line.png` });
  // Phone width: the chart scales down instead of scrolling the page sideways.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(overview.locator('.rank-chart svg')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  expect(errors).toEqual([]);
});

test('organizers choose the chart style per game and the community time zone', async ({ page }) => {
  const state = await mockApp(page);
  await page.goto(`/?community=${guild}&view=setup`);
  const zone = page.getByRole('combobox', { name: 'Community time zone', exact: true });
  await expect(zone).toHaveValue('UTC');
  await zone.selectOption('Asia/Kolkata');
  await page.locator('.game-settings > summary').click();
  const style = page.getByRole('combobox', { name: 'Rating chart', exact: true });
  await expect(style).toHaveValue('candles');
  await style.selectOption('line');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect.poll(() => state.saved.length).toBe(1);
  expect(state.saved[0].timeZone).toBe('Asia/Kolkata');
  expect(state.saved[0].games[0].records?.chartStyle).toBe('line');
});
