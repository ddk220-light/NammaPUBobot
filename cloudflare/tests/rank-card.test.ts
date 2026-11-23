import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { interactions } from '../src/discord/interactions';
import { resolveGame } from '../src/discord/rank-interactions';
import { defaultRecords } from '../src/domain/records';
import { MIN_FACTION_GAMES } from '../src/domain/rank-card';
import { settingsSchema, type Settings } from '../src/domain/config';
import type { ImportBundle } from '../src/domain/records';
import { channel, game, guild, harness, person, queue, settings, stub } from './harness';

harness();
const app = '100000000000000001';
const uid = (n: number) => person(n).id;
let sequence = 100000000000700000n;

async function signed(data: object, n = 0, rest: object = {}) {
  const raw = JSON.stringify({
    id: String(sequence++),
    type: 2,
    application_id: app,
    token: 'synthetic-interaction-token',
    guild_id: guild,
    channel_id: channel,
    member: { permissions: '0', user: { id: uid(n), username: `Player ${n}` } },
    data,
    ...rest,
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey(
    'pkcs8',
    Uint8Array.from(
      '302e020100300506032b6570042204209d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60'
        .match(/../g)!
        .map((h) => parseInt(h, 16)),
    ),
    'Ed25519',
    false,
    ['sign'],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign('Ed25519', key, new TextEncoder().encode(timestamp + raw)),
  );
  const jobs: Promise<unknown>[] = [];
  const response = await interactions(
    new Request('https://setup.example/interactions', {
      method: 'POST',
      body: raw,
      headers: {
        'X-Signature-Timestamp': timestamp,
        'X-Signature-Ed25519': Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join(''),
      },
    }),
    env,
    { waitUntil: (job) => jobs.push(job) },
  );
  await Promise.all(jobs);
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    type: number;
    data: {
      content?: string;
      flags?: number;
      embeds?: {
        title: string;
        description: string;
        fields?: { name: string; value: string }[];
        image?: { url: string };
        footer?: { text: string };
      }[];
      components?: { components: { custom_id?: string; disabled?: boolean; label: string }[] }[];
    };
  }>;
}
const rank = (n = 0, options: object[] = [], member: object = {}) =>
  signed({ name: 'rank', options }, n, member);
/** The deferred card edit: its JSON payload and the attached chart, if any. */
async function edits() {
  const out: { payload: any; file: Blob | null }[] = [];
  for (const [url, init] of vi.mocked(fetch).mock.calls)
    if (init?.method === 'PATCH' && String(url).endsWith('/messages/@original')) {
      if (init.body instanceof FormData)
        out.push({
          payload: JSON.parse(String(init.body.get('payload_json'))),
          file: init.body.get('files[0]') as Blob,
        });
      else out.push({ payload: JSON.parse(String(init.body)), file: null });
    }
  return out;
}
const field = (embed: { fields?: { name: string; value: string }[] }, name: string) =>
  embed.fields?.find((f) => f.name === name)?.value;

function config(catalogId: 'aoe2' | null = null, records = {}): Settings {
  const s = settings();
  s.games[0] = {
    ...s.games[0],
    name: catalogId ? 'Age of Empires II' : 'Any RTS',
    catalogId,
    records: { ...defaultRecords, ...records },
  };
  return s;
}
async function save(s: Settings) {
  const revision = (await stub().read(guild)).revision;
  expect(await stub().save(guild, revision, s, uid(99), 'save')).toMatchObject({ ok: true });
}
async function played(teams: number[][], result: 'alpha' | 'beta' | 'draw') {
  const reply = await stub().play(guild, {
    id: crypto.randomUUID(),
    kind: 'manual_create',
    actor: person(99),
    admin: true,
    channelId: channel,
    queue,
    result,
    teams: teams.map((t) => t.map(person)) as never,
  });
  expect(reply.ok).not.toBe(false);
  return (await stub().records(guild)).matches[0];
}
/** Player 0: wins three with player 2, then loses four to players 1 and 5. */
async function season() {
  for (let i = 0; i < 3; i++)
    await played(
      [
        [0, 2],
        [1, 3],
      ],
      'alpha',
    );
  for (let i = 0; i < 4; i++)
    await played(
      [
        [0, 4],
        [1, 5],
      ],
      'beta',
    );
}
const sql = <T>(fn: (s: SqlStorage) => T) =>
  runInDurableObject(stub(), (_i, state) => fn(state.storage.sql));

describe('/rank card', () => {
  it('posts a public card with standing, form, pairings and the chart attached', async () => {
    await save(config(null, { minimumMatches: 1, recentDays: 0 }));
    await season();
    const ack = await rank(0);
    // Deferred so the chart can be uploaded; no flags means the card is public.
    expect(ack).toEqual({ type: 5, data: {} });
    const [edit] = await edits();
    expect(edit.file?.type).toBe('image/png');
    expect(edit.file!.size).toBeGreaterThan(500);
    expect(edit.file!.size).toBeLessThan(40000);
    expect(edit.payload.attachments).toEqual([
      expect.objectContaining({ id: 0, filename: 'rating.png' }),
    ]);
    expect(edit.payload.allowed_mentions).toEqual({ parse: [] });
    const card = edit.payload.embeds[0];
    expect(card.title).toBe('Player 0 · Any RTS');
    expect(card.url).toBe(
      `https://setup.example/stats?community=${guild}&game=${game}&user=${uid(0)}`,
    );
    expect(card.image).toEqual({ url: 'attachment://rating.png' });
    expect(card.description).toMatch(/^\*\*\d+\*\* · \w+ · \*\*#\d\*\* of 6$/);
    // AoE2-style Elo has no uncertainty to show.
    expect(card.description).not.toContain('Uncertainty');
    expect(field(card, 'Record')).toBe('3W · 4L · 0D\n43% win rate');
    expect(field(card, 'Streak')).toBe('🧊 4 losses');
    expect(field(card, 'Last 7 · newest on the right')).toBe('✅✅✅❌❌❌❌');
    expect(field(card, 'Teammates and rivals')).toBe(
      'Best teammate: **Player 2** · won 3 of 3 games together\nNemesis: **Player 5** · beat you 4 of 4 times',
    );
    // A custom game has no civilizations or factions.
    expect(card.fields.some((f: { name: string }) => /civilization|faction/i.test(f.name))).toBe(
      false,
    );
    expect(card.fields.find((f: { name: string }) => f.name.startsWith('Rating ·')).value).toBe(
      'Daily open, high, low and close · UTC days',
    );
    expect(card.footer.text).toBe('Listed after 1 match');
    expect(JSON.stringify(card).length).toBeLessThan(6000);
  });

  it('shows best and worst civilizations from played selections, labelled by the catalog', async () => {
    await save(config('aoe2', { minimumMatches: 1, recentDays: 0 }));
    const picks: [string, 'alpha' | 'beta'][] = [
      ['Franks', 'alpha'],
      ['Franks', 'alpha'],
      ['Franks', 'beta'],
      ['Mongols', 'beta'],
      ['Mongols', 'beta'],
      ['Mongols', 'alpha'],
      ['Britons', 'alpha'],
    ];
    expect(MIN_FACTION_GAMES).toBe(3);
    const matches: string[] = [];
    for (const [, result] of picks) matches.push((await played([[0], [1]], result)).id);
    await sql((s) => {
      s.exec(
        "INSERT INTO profile_refs VALUES(?,?,?,?,'',?,?)",
        game,
        'aoe2',
        '4242',
        uid(0),
        'player',
        Date.now(),
      );
      picks.forEach(([civ], i) =>
        s.exec(
          'INSERT INTO played_selections VALUES(?,?,?,?,?,?,?,?,?,?)',
          matches[i],
          game,
          uid(0),
          'aoe2',
          '4242',
          civ,
          0,
          'player',
          'test',
          Date.now(),
        ),
      );
    });
    await rank(0);
    const card = (await edits())[0].payload.embeds[0];
    expect(field(card, 'Best civilizations')).toBe('Franks · 2–1 (67%)');
    expect(field(card, 'Worst civilizations')).toBe('Mongols · 1–2 (33%)');
    // The same card on the website.
    const stats = await stub().statistics(guild, game, uid(0));
    expect(stats.player?.card?.factions).toMatchObject({
      plural: 'Civilizations',
      recorded: 7,
      mostPlayed: { selection: 'Franks', games: 3 },
    });
  });

  it('tells a player without civilizations how to get them recorded', async () => {
    await save(config('aoe2', { minimumMatches: 1, recentDays: 0 }));
    await played([[0], [1]], 'alpha');
    await rank(0);
    expect(field((await edits())[0].payload.embeds[0], 'Civilizations')).toContain(
      'Link your game account with /profile link',
    );
  });

  it('shows uncertainty only for engines that have it and adds rating changes when detailed', async () => {
    const s = config(null, { minimumMatches: 0, recentDays: 0 });
    s.queues[0].ratingEngine = 'glicko2';
    await save(s);
    await played([[0], [1]], 'alpha');
    await rank(0, [{ name: 'detailed', type: 5, value: true }]);
    const card = (await edits())[0].payload.embeds[0];
    expect(card.description).toMatch(/Uncertainty ±\d+/);
    expect(field(card, 'Recent rating changes')).toMatch(
      /^\+\d+ → \d+ · <t:\d+:d> · Ranked result$/,
    );
  });

  it('never shows a hidden player to others; the player and organizers see it privately', async () => {
    await save(config(null, { minimumMatches: 1, recentDays: 0 }));
    await season();
    await stub().recordAction(
      guild,
      { id: crypto.randomUUID(), kind: 'hide', gameId: game, userId: uid(5) },
      uid(5),
      false,
    );
    const other = await rank(0, [{ name: 'user', type: 6, value: uid(5) }]);
    expect(other).toMatchObject({ type: 4, data: { flags: 64 } });
    expect(other.data.content).toBe('No visible player record for this game yet.');
    expect(await edits()).toEqual([]);
    // Player 0's nemesis is no longer the hidden player 5.
    await rank(0);
    expect(field((await edits())[0].payload.embeds[0], 'Teammates and rivals')).toContain(
      'Nemesis: **Player 1** · beat you 4 of 7 times',
    );
    vi.mocked(fetch).mockClear();
    expect(await rank(5)).toEqual({ type: 5, data: { flags: 64 } });
    const own = (await edits())[0].payload;
    expect(own.content).toContain('Only you can see this: you are hidden in Any RTS');
    expect(own.embeds[0].description).toContain('Not on the leaderboard: hidden from leaderboards');
    vi.mocked(fetch).mockClear();
    expect(
      await rank(99, [{ name: 'user', type: 6, value: uid(5) }], {
        member: { permissions: '32', user: { id: uid(99), username: 'Organizer' } },
      }),
    ).toEqual({ type: 5, data: { flags: 64 } });
    expect((await edits())[0].payload.content).toContain(
      'this player is hidden from other players',
    );
  });

  it('replies privately when statistics are organizer-only and refuses other players', async () => {
    await save(config(null, { visibility: 'admins', minimumMatches: 0, recentDays: 0 }));
    await played([[0], [1]], 'alpha');
    const refused = await rank(0);
    expect(refused).toMatchObject({ type: 4, data: { flags: 64 } });
    expect(refused.data.content).toBe('Only organizers can view this game’s statistics.');
    const organizer = { member: { permissions: '32', user: { id: uid(0), username: 'Org' } } };
    expect(await rank(0, [], organizer)).toEqual({ type: 5, data: { flags: 64 } });
    expect((await edits())[0].payload.content).toContain('visible to organizers only');
    const board = await signed({ name: 'leaderboard', options: [] }, 0, organizer);
    expect(board.data.flags).toBe(64);
    expect(board.data.content).toContain('visible to organizers only');
  });

  it('keeps /profile show private and adds linked accounts', async () => {
    await save(config(null, { minimumMatches: 0, recentDays: 0 }));
    await played([[0], [1]], 'alpha');
    const ack = await signed({
      name: 'profile',
      options: [{ name: 'show', type: 1, options: [] }],
    });
    expect(ack).toEqual({ type: 5, data: { flags: 64 } });
    const card = (await edits())[0].payload.embeds[0];
    expect(field(card, 'Linked accounts')).toBe('None. Use /profile link to add one.');
    expect(field(card, 'Recent rating changes')).toBeTruthy();
  });

  it('answers a player with no rating privately and without an image', async () => {
    await save(config());
    const reply = await rank(3);
    expect(reply).toMatchObject({ type: 4, data: { flags: 64 } });
    expect(reply.data.content).toContain('No Any RTS rating yet');
  });

  it('stores the chart and redraws it only after the history or the chart settings change', async () => {
    await save(config(null, { minimumMatches: 0, recentDays: 0 }));
    await played([[0], [1]], 'alpha');
    const first = await stub().rankCard(guild, game, uid(0), uid(0));
    expect(first.cached).toBe(false);
    const again = await stub().rankCard(guild, game, uid(1), uid(0));
    expect(again.cached).toBe(false);
    expect((await stub().rankCard(guild, game, uid(0), uid(1))).cached).toBe(true);
    // A rated match redraws both players' charts.
    const m = await played([[0], [1]], 'beta');
    expect((await stub().rankCard(guild, game, uid(0), uid(0))).cached).toBe(false);
    expect((await stub().rankCard(guild, game, uid(0), uid(0))).cached).toBe(true);
    // So does an undo, which writes correcting rating changes.
    await stub().play(guild, {
      id: crypto.randomUUID(),
      kind: 'undo',
      actor: person(99),
      admin: true,
      channelId: channel,
      matchId: m.id,
      version: m.version,
    });
    expect((await stub().rankCard(guild, game, uid(0), uid(0))).cached).toBe(false);
    // And a different chart style or community time zone.
    await save({ ...config(null, { minimumMatches: 0, recentDays: 0, chartStyle: 'line' }) });
    const line = await stub().rankCard(guild, game, uid(0), uid(0));
    expect(line).toMatchObject({
      cached: false,
      stats: { player: { card: { chart: { style: 'line' } } } },
    });
    await save({
      ...config(null, { chartStyle: 'line', minimumMatches: 0, recentDays: 0 }),
      timeZone: 'Asia/Kolkata',
    });
    expect((await stub().read(guild)).settings.timeZone).toBe('Asia/Kolkata');
    const zoned = await stub().rankCard(guild, game, uid(0), uid(0));
    expect(zoned).toMatchObject({
      cached: false,
      stats: { player: { card: { chart: { timeZone: 'Asia/Kolkata' } } } },
    });
    expect(await sql((s) => s.exec('SELECT COUNT(*) AS n FROM _rank_charts').one().n)).toBe(2);
    // Erasing a player removes their stored chart; the cache is never exported.
    expect((await stub().deletePlayer(guild, uid(0), uid(99))).ok).toBe(true);
    expect(
      await sql((s) =>
        s
          .exec('SELECT user_id FROM _rank_charts')
          .toArray()
          .map((r) => r.user_id),
      ),
    ).toEqual([uid(1)]);
    expect((await stub().exportManifest(guild)).tables.some((t) => t.name === '_rank_charts')).toBe(
      false,
    );
  });

  it('accepts IANA community time zones only', () => {
    expect(settingsSchema.safeParse({ ...config(), timeZone: 'Asia/Kolkata' }).success).toBe(true);
    expect(settingsSchema.safeParse({ ...config(), timeZone: 'Mars/Olympus' }).success).toBe(false);
  });
});

describe('/leaderboard', () => {
  async function ladder(size = 12) {
    await save(config(null, { minimumMatches: 0, recentDays: 0 }));
    const bundle: ImportBundle = {
      version: 1,
      source: 'csv',
      sourceId: 'ladder',
      mode: 'seed',
      mappings: [{ ladder: 'default', gameId: game, queues: { default: queue } }],
      players: Array.from({ length: size }, (_, n) => ({
        ladder: 'default',
        player: {
          id: uid(n),
          name: `Player ${n}`,
          rating: 1000 + 10 * n,
          deviation: 200,
          wins: n,
          losses: 1,
          draws: 0,
          streak: 0,
        },
      })),
      matches: [],
      changes: [],
      unsupported: [],
    };
    const preview = await stub().importPreview(guild, bundle);
    await stub().importApply(guild, bundle, preview.target!, uid(99));
  }
  it('posts a public page with paging buttons and the caller’s own position', async () => {
    await ladder();
    const page = await signed({ name: 'leaderboard', options: [] }, 0);
    expect(page.type).toBe(4);
    expect(page.data.flags).toBeUndefined();
    const board = page.data.embeds![0];
    expect(board.title).toBe('Any RTS leaderboard');
    const lines = board.description.split('\n');
    expect(lines[0]).toBe('**1.** Player 11 · **1110** C · 11W 1L 0D');
    expect(lines).toHaveLength(12);
    expect(lines.at(-1)).toBe(`<@${uid(0)}>: **#12** of 12`);
    expect(board.footer!.text).toBe('Page 1 of 2 · 12 players · Every rated player is listed');
    const [previous, next] = page.data.components![0].components;
    expect(previous).toMatchObject({ label: 'Previous', disabled: true });
    expect(next).toMatchObject({ label: 'Next', disabled: false });
    // Anyone can page the posted board; the position line stays the caller's.
    const clicked = await signed({ custom_id: next.custom_id }, 4, {
      type: 3,
      message: { author: { id: app } },
    });
    expect(clicked.type).toBe(7);
    const second = clicked.data.embeds![0].description.split('\n');
    expect(second[0]).toBe('**11.** Player 1 · **1010** C · 1W 1L 0D');
    expect(second.at(-1)).toBe(`<@${uid(0)}>: **#12** of 12`);
    expect(clicked.data.components![0].components[1]).toMatchObject({ disabled: true });
    // A forged button on someone else's message is refused.
    const forged = await signed({ custom_id: next.custom_id }, 4, {
      type: 3,
      message: { author: { id: uid(50) } },
    });
    expect(forged).toMatchObject({ type: 4, data: { flags: 64 } });
  });
  it('leaves hidden players off and says why the caller is not listed', async () => {
    await ladder(3);
    await stub().recordAction(
      guild,
      { id: crypto.randomUUID(), kind: 'hide', gameId: game, userId: uid(2) },
      uid(2),
      false,
    );
    const hidden = (await signed({ name: 'leaderboard', options: [] }, 2)).data.embeds![0];
    expect(hidden.description).not.toContain('Player 2');
    // Public reply: a hidden caller is "not listed" without the reason.
    expect(hidden.description.split('\n').at(-1)).toBe(`<@${uid(2)}>: not listed`);
    const c = config(null, { minimumMatches: 5, recentDays: 0 });
    await save(c);
    const fresh = (await signed({ name: 'leaderboard', options: [] }, 0)).data.embeds![0];
    expect(fresh.description.split('\n').at(-1)).toBe(
      `<@${uid(0)}>: not listed (4 more matches to be listed)`,
    );
    expect(fresh.footer!.text).toContain('Listed after 5 matches');
  });
  it('jumps to the last page when asked for one past the end', async () => {
    await ladder();
    const page = await signed({
      name: 'leaderboard',
      options: [{ name: 'page', type: 4, value: 9 }],
    });
    expect(page.data.embeds![0].footer!.text).toMatch(/^Page 2 of 2/);
  });
});

describe('choosing the game', () => {
  it('takes a named game, the channel queue or the only game', () => {
    const s = config('aoe2');
    expect(resolveGame(s, channel)).toEqual({ gameId: game });
    expect(resolveGame(s, '706320010368516299')).toEqual({ gameId: game });
    expect(resolveGame(s, '706320010368516299', 'aoe2')).toEqual({ gameId: game });
    expect(resolveGame(s, '706320010368516299', 'age of empires ii')).toEqual({ gameId: game });
    expect(resolveGame(s, channel, 'chess')).toEqual({
      error: 'No game called “chess” here. Games: Age of Empires II.',
    });
    const two = structuredClone(s);
    two.games.push({ id: crypto.randomUUID(), name: 'Other', catalogId: null });
    expect(resolveGame(two, '706320010368516299')).toEqual({
      error: 'Choose a game: Age of Empires II, Other.',
    });
  });
});
