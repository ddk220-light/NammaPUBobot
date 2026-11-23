import { env } from 'cloudflare:workers';
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import type { CardMessage } from '../src/storage/voice-presence';
import type { Settings } from '../src/domain/config';
import { act, channel, flush, guild, harness, person, settings, setup, stub } from './harness';

harness();
const app = '100000000000000001',
  other = '706320010368516301';
const feed = () => env.VOICE_PRESENCE.getByName(env.DISCORD_APPLICATION_ID!);

type Message = { id: string; channel: string; author: string; nonce?: string; payload: any };

// Discord's channels and its Gateway, on a clock the test advances. As on Discord, every
// message created over HTTP or by a person is also announced on the Gateway when connected.
function world() {
  let now = Date.now() + 86400000,
    sequence = 100000000007000000n,
    s = 0,
    server: WebSocket | null = null,
    gatewayUp = true;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const messages: Message[] = []; // Newest first, every channel.
  const calls: { method: string; channel: string; id?: string; at: number }[] = [];
  const counts = { upgrades: 0, intents: 0 };
  const dispatch = (t: string, d: unknown) => server?.send(JSON.stringify({ op: 0, t, s: ++s, d }));
  // The socket belongs to the Gateway object, so announcements are sent from inside it.
  const pending: Message[] = [];
  const deliver = async () => {
    if (!server) pending.length = 0; // Nobody hears a message while disconnected.
    if (!pending.length) return;
    await runInDurableObject(feed(), () => {
      for (const m of pending.splice(0))
        dispatch('MESSAGE_CREATE', {
          id: m.id,
          channel_id: m.channel,
          guild_id: guild,
          author: { id: m.author },
          nonce: m.nonce,
          content: m.payload.content ?? 'card',
          embeds: m.payload.embeds ?? [],
        });
    });
  };
  const announce = async (m: Message) => {
    pending.push(m);
    await deliver();
  };
  const normal = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const r = new Request(input, init),
      url = new URL(r.url);
    if (url.pathname === '/api/v10/gateway/bot')
      return gatewayUp
        ? Response.json({
            url: 'wss://gateway.discord.gg',
            shards: 1,
            session_start_limit: { remaining: 100, reset_after: 60000 },
          })
        : new Response(null, { status: 503 });
    if (url.hostname === 'gateway.discord.gg') {
      counts.upgrades++;
      const pair = new WebSocketPair();
      pair[1].accept();
      server = pair[1];
      s = 0;
      pair[1].addEventListener('message', (event) => {
        const msg = JSON.parse(String(event.data));
        if (msg.op === 2) {
          counts.intents = msg.d.intents;
          dispatch('READY', {
            session_id: 'synthetic',
            resume_gateway_url: 'wss://gateway.discord.gg',
          });
        } else if (msg.op === 1) pair[1].send(JSON.stringify({ op: 11, d: null }));
      });
      pair[1].addEventListener('close', () => {
        if (server === pair[1]) server = null;
      });
      pair[1].send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45000 } }));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    const route = /\/channels\/(\d+)\/messages(?:\/(\d+))?$/.exec(url.pathname);
    if (!route) return normal(input, init);
    const [, id, message] = route;
    calls.push({ method: r.method, channel: id, id: message, at: now });
    if (r.method === 'GET')
      return Response.json(
        messages
          .filter((m) => m.channel === id)
          .slice(0, Number(url.searchParams.get('limit')))
          .map((m) => ({ id: m.id, author: { id: m.author } })),
      );
    const index = messages.findIndex((m) => m.id === message);
    if (r.method === 'DELETE') {
      if (index < 0) return new Response(null, { status: 404 });
      messages.splice(index, 1);
      return new Response(null, { status: 204 });
    }
    const payload = await r.json<any>();
    if (r.method === 'POST') {
      const m = { id: String(sequence++), channel: id, author: app, nonce: payload.nonce, payload };
      messages.unshift(m);
      pending.push(m);
      return Response.json({ id: m.id });
    }
    if (index < 0) return new Response(null, { status: 404 });
    messages[index].payload = payload;
    return Response.json({ id: message });
  });
  const armed = (target: ReturnType<typeof stub> | ReturnType<typeof feed>) =>
    runInDurableObject(target as any, (_i, state) => state.storage.getAlarm());
  return {
    messages,
    calls,
    counts,
    now: () => now,
    gateway(up: boolean) {
      gatewayUp = up;
    },
    connected: () => server !== null,
    // Someone posts in a channel; `announce: false` models a Gateway that misses it.
    async chat(where = channel, author = person(5).id, announced = true) {
      const m = { id: String(sequence++), channel: where, author, payload: { content: 'gg' } };
      messages.unshift(m);
      if (announced) await announce(m);
      return m;
    },
    announce,
    cards: (where = channel) =>
      messages.filter((m) => m.channel === where && m.payload.embeds?.[0]?.title),
    posts: () => calls.filter((c) => c.method === 'POST'),
    // Advances the clock, running the community's alarm (and the Gateway's) when due.
    async run(ms: number) {
      const until = now + ms;
      for (let guard = 0; guard < 500; guard++) {
        const community = await armed(stub()),
          gateway = await armed(feed());
        const next = Math.min(community ?? Infinity, gateway ?? Infinity);
        if (next > until) break;
        now = Math.max(now, next);
        await runDurableObjectAlarm(next === community ? stub() : feed());
        await deliver();
      }
      now = until;
    },
  };
}
// Records what the community receives from the Gateway.
async function received() {
  const seen: CardMessage[] = [];
  await runInDurableObject(stub(), (instance) => {
    const store = (instance as any).playStore,
      original = store.cardMessages.bind(store);
    store.cardMessages = (g: string, notes: CardMessage[]) => {
      seen.push(...notes);
      return original(g, notes);
    };
  });
  return seen;
}
const nudges = () =>
  runInDurableObject(stub(), (_i, state) => state.storage.kv.get('cardNudges') ?? null);
// A queue with a player waiting, its card published, and the Gateway lease taken
// (five seconds after the queue became active).
async function active(w: ReturnType<typeof world>, config: Settings = settings()) {
  for (const q of config.queues) q.autoStart = false;
  await setup(config);
  for (const [n, q] of config.queues.entries())
    await act('add', n, { queue: q.name, channelId: q.channelId });
  await flush();
  await w.run(6000);
  await vi.waitFor(async () => expect((await feed().status()).healthy).toBe(true));
}
function twoInOneChannel() {
  const s = settings();
  s.queues.push({ ...structuredClone(s.queues[0]), id: crypto.randomUUID(), name: 'Second' });
  return s;
}

describe('queue cards follow channel messages while a queue is active', () => {
  it('moves the card below a chat message once the channel has been quiet for five seconds', async () => {
    const w = world();
    await active(w);
    const seen = await received();
    const [card] = w.cards();
    expect(w.counts.intents).toBe(641);
    expect((await feed().status()).watching).toBe(1);
    w.calls.length = 0;
    const chat = await w.chat();
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    // Identifiers only: no content, embeds or attachments reach the community.
    expect(seen[0]).toEqual({
      channelId: channel,
      messageId: chat.id,
      authorId: person(5).id,
      nonce: null,
    });
    await w.run(4900);
    expect(w.calls).toEqual([]);
    await w.run(200);
    expect(w.calls.map((c) => c.method)).toEqual(['GET', 'GET', 'POST', 'DELETE']);
    expect(w.messages[0].payload.embeds[0].title).toContain('1/4');
    expect(w.messages[1]).toBe(chat);
    expect(w.messages).not.toContain(card);
    // The new card's own Gateway event is recognized and starts no further check.
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[1]).toMatchObject({ authorId: app, messageId: w.messages[0].id });
    w.calls.length = 0;
    await w.run(60000);
    expect(w.calls).toEqual([]);
    expect(await nudges()).toBeNull();
  });

  it('re-posts once after a burst of twenty messages', async () => {
    const w = world();
    await active(w);
    const seen = await received();
    w.calls.length = 0;
    for (let n = 0; n < 20; n++) {
      await w.chat(channel, person(10 + n).id);
      if (n === 9) {
        await vi.waitFor(() => expect(seen).toHaveLength(10));
        await w.run(3000); // The burst continues three seconds later.
      }
    }
    await vi.waitFor(() => expect(seen).toHaveLength(20));
    await w.run(4000);
    expect(w.calls).toEqual([]);
    await w.run(1500);
    expect(w.posts()).toHaveLength(1);
    expect(w.calls.filter((c) => c.method === 'GET')).toHaveLength(2);
    expect(w.messages[0].payload.embeds[0].title).toContain('1/4');
    expect(w.messages.slice(1, 21).every((m) => m.payload.content === 'gg')).toBe(true);
    await w.run(60000);
    expect(w.posts()).toHaveLength(1);
  });

  it('ignores the card itself and channels nobody is waiting in', async () => {
    const w = world();
    await active(w);
    const seen = await received();
    const [card] = w.cards();
    // The card, and its creation event arriving before Discord's HTTP receipt (nonce only).
    await w.announce(card);
    const nonce = await runInDurableObject(
      stub(),
      (_i, state) =>
        state.storage.sql
          .exec<{ nonce: string }>("SELECT nonce FROM cards WHERE key GLOB 'queue:*:g*'")
          .toArray()
          .at(-1)!.nonce,
    );
    await w.announce({ ...card, id: '100000000007999999', nonce });
    // A channel without an active queue is not forwarded at all.
    await w.chat(other);
    await w.announce({ ...card, id: '100000000007999998', nonce });
    await vi.waitFor(() => expect(seen).toHaveLength(3));
    expect(seen.every((n) => n.channelId === channel)).toBe(true);
    expect(await nudges()).toBeNull();
    w.calls.length = 0;
    await w.run(60000);
    expect(w.calls).toEqual([]);
  });

  it('puts the card back below the bot’s own post without a Gateway event', async () => {
    const w = world();
    w.gateway(false);
    await setup();
    for (let n = 0; n < 4; n++) await act('add', n);
    await flush();
    // The match card is posted first and the joinable queue card below it.
    expect(w.messages[0].payload.embeds[0].title).toContain('0/4');
    await runInDurableObject(stub(), async (_i, state) => {
      state.storage.sql.exec("UPDATE deadlines SET due=? WHERE kind='reminder'", Date.now());
      await state.storage.setAlarm(Date.now());
    });
    w.calls.length = 0;
    await w.run(0);
    const reminder = w.messages[0];
    expect(reminder.payload.embeds?.[0]?.title ?? '').not.toContain('/4');
    expect(w.posts()).toHaveLength(1);
    await w.run(4900);
    expect(w.posts()).toHaveLength(1);
    await w.run(200);
    expect(w.posts()).toHaveLength(2);
    expect(w.messages[0].payload.embeds[0].title).toContain('0/4');
    expect(w.messages[1]).toBe(reminder);
    expect(w.cards().filter((m) => m.payload.embeds[0].title.includes('/4'))).toHaveLength(1);
  });

  it('keeps cards that share a channel together at the bottom', async () => {
    const w = world();
    await active(w, twoInOneChannel());
    const seen = await received();
    expect(w.cards()).toHaveLength(2);
    await w.chat();
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    w.calls.length = 0;
    await w.run(5100);
    expect(w.posts()).toHaveLength(2);
    expect(w.messages.slice(0, 2).every((m) => m.payload.embeds?.[0]?.title)).toBe(true);
    expect(w.messages[2].payload.content).toBe('gg');
    // Both cards' own events arrive; the pair is in place and nothing moves again.
    await vi.waitFor(() => expect(seen).toHaveLength(3));
    w.calls.length = 0;
    await w.run(60000);
    expect(w.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('waits twenty seconds between re-posts and at most a minute during endless chat', async () => {
    const w = world();
    await active(w);
    const start = w.now();
    const say = async () => {
      const m = await w.chat(channel, person(5).id, false);
      await stub().cardMessages(guild, [
        { channelId: channel, messageId: m.id, authorId: m.author, nonce: null },
      ]);
    };
    w.calls.length = 0;
    await say();
    await w.run(6000);
    await say(); // Quiet again at +11 s, but the previous re-post was at +5 s.
    await w.run(18000);
    expect(w.posts()).toHaveLength(1);
    await w.run(2000);
    expect(w.posts()).toHaveLength(2);
    // A message every three seconds from +30 s to +99 s never leaves five quiet seconds.
    await w.run(start + 30000 - w.now());
    for (let at = 30000; at < 100000; at += 3000) {
      await w.run(start + at - w.now());
      await say();
    }
    await w.run(start + 112000 - w.now());
    expect(w.posts().map((p) => p.at - start)).toEqual([5000, 25000, 90000, 110000]);
    expect(w.messages[0].payload.embeds[0].title).toContain('1/4');
  });
});

describe('queue cards without the Gateway, and the connection lease', () => {
  it('reads history every two minutes while the Gateway is unavailable', async () => {
    const w = world();
    w.gateway(false);
    const s = settings();
    s.queues[0].autoStart = false;
    await setup(s);
    await act('add', 0);
    await flush();
    await w.run(6000);
    expect((await feed().status()).healthy).toBe(false);
    w.calls.length = 0;
    await w.chat(channel, person(5).id, false);
    await w.run(110000);
    expect(w.calls).toEqual([]);
    await w.run(10000);
    expect(w.calls.map((c) => c.method)).toEqual(['GET', 'GET', 'POST', 'DELETE']);
    expect(w.messages[0].payload.embeds[0].title).toContain('1/4');
    w.calls.length = 0;
    await w.run(10 * 60000);
    expect(w.calls.map((c) => c.method)).toEqual(['GET', 'GET', 'GET', 'GET', 'GET']);
  });

  it('checks an idle card hourly, indefinitely, and re-posts only when it is not last', async () => {
    const w = world();
    await setup();
    await flush();
    expect(w.cards()).toHaveLength(1);
    w.calls.length = 0;
    await w.run(3 * 3600000 + 60000);
    expect(w.calls.map((c) => c.method)).toEqual(['GET', 'GET', 'GET']);
    await w.chat(channel, person(5).id, false);
    w.calls.length = 0;
    await w.run(3600000);
    expect(w.calls.map((c) => c.method)).toEqual(['GET', 'GET', 'POST', 'DELETE']);
    expect(w.messages[0].payload.embeds[0].title).toContain('0/4');
    w.calls.length = 0;
    await w.run(24 * 3600000);
    expect(w.calls).toHaveLength(24);
    expect(w.calls.every((c) => c.method === 'GET')).toBe(true);
    // Nobody is waiting: no Gateway connection is requested at all.
    expect(w.counts.upgrades).toBe(0);
    expect((await feed().status()).watching).toBe(0);
  });

  it('releases the Gateway lease once everything is idle and takes it again on the next join', async () => {
    const w = world();
    await active(w);
    expect(w.counts.upgrades).toBe(1);
    await act('remove', 0);
    await flush();
    await w.run(2 * 60000);
    expect((await feed().status()).watching).toBe(0);
    expect(
      await runInDurableObject(stub(), (_i, state) => state.storage.kv.get('cardWatch')),
    ).toBeUndefined();
    // The shared connection closes at its next maintenance alarm; nothing else wants it.
    await w.run(2 * 60000);
    expect(await feed().status()).toMatchObject({ connected: false, idleStopAt: 0 });
    expect(await runInDurableObject(feed(), (_i, state) => state.storage.getAlarm())).toBeNull();
    await act('add', 1);
    await flush();
    await w.run(6000);
    await vi.waitFor(async () => expect((await feed().status()).healthy).toBe(true));
    expect(w.counts.upgrades).toBe(2);
    expect((await feed().status()).watching).toBe(1);
  });

  it('never re-posts an opted-out queue or one in a channel Discord keeps refusing', async () => {
    const w = world();
    const s = twoInOneChannel();
    s.queues[0].keepQueueVisible = false;
    s.queues[1].channelId = other;
    for (const q of s.queues) q.autoStart = false;
    await setup(s);
    await act('add', 0, { queue: 'Pickup' });
    await act('add', 1, { queue: 'Second', channelId: other });
    await flush();
    await runInDurableObject(stub(), (_i, state) =>
      state.storage.kv.put('channelRefusals', {
        [other]: { count: 3, since: Date.now() - 7200000, last: Date.now(), status: 403 },
      }),
    );
    await w.chat(channel, person(5).id, false);
    await w.chat(other, person(5).id, false);
    await stub().cardMessages(
      guild,
      w.messages
        .filter((m) => m.payload.content === 'gg')
        .map((m) => ({ channelId: m.channel, messageId: m.id, authorId: m.author, nonce: null })),
    );
    expect(await nudges()).toBeNull();
    w.calls.length = 0;
    await w.run(3 * 3600000);
    expect(w.calls).toEqual([]);
    expect(w.counts.upgrades).toBe(0);
  });
});
