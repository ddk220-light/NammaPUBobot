import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import { PresenceSnapshot } from '../domain/presence';

/** A message seen in a watched queue channel: identifiers only, never its content. */
export type CardMessage = {
  channelId: string;
  messageId: string;
  authorId: string | null;
  nonce: string | null;
};
type CardWatch = { channels: string[]; until: number; since: number };
// Guilds (1), Guild Voice States (128) and Guild Messages (512). None is privileged; without
// Message Content, message events carry identifiers but no text, embeds or attachments.
const intents = 1 | 128 | 512;
// Communities renew every two minutes while a queue is active; a missed renewal is tolerated.
const watchLease = 5 * 60 * 1000;
const snowflake = /^\d{17,20}$/;

/** Optional Gateway client shared by voice previews, rally requests and queue-card placement. */
export class VoicePresence extends DurableObject<Env> {
  private socket: WebSocket | null = null;
  private snapshot = new PresenceSnapshot();
  private starting: Promise<void> | null = null;
  private seq: number | null = null;
  private session: string | null = null;
  private resumeUrl = 'https://gateway.discord.gg';
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private awaitingAck = false;
  private identifiedAt = 0;
  private attemptedAt = 0;
  private readyAt = 0;
  private wantedUntil = 0;
  private watches: Record<string, CardWatch>;
  private outbound = new Map<string, CardMessage[]>();
  private forwarding = new Set<string>();
  private connectedAt: number | null = null;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.wantedUntil = ctx.storage.kv.get<number>('wantedUntil') ?? 0;
    this.watches = ctx.storage.kv.get<Record<string, CardWatch>>('queueWatches') ?? {};
  }
  /** The connection is held while any voice, rally or queue-card lease remains. */
  private wanted() {
    return Math.max(this.wantedUntil, ...Object.values(this.watches).map((w) => w.until));
  }
  private saveWatches() {
    const now = Date.now();
    for (const [guild, w] of Object.entries(this.watches))
      if (w.until <= now) delete this.watches[guild];
    if (Object.keys(this.watches).length) this.ctx.storage.kv.put('queueWatches', this.watches);
    else this.ctx.storage.kv.delete('queueWatches');
  }
  private startGateway() {
    // A failed start is retried by the next caller or alarm, not in a tight loop.
    if (this.socket || this.starting || Date.now() - this.attemptedAt < 5000) return this.starting;
    this.attemptedAt = Date.now();
    this.starting = this.openGateway().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }
  async query(guild: string, purpose: 'rally' | 'preview' = 'rally') {
    this.wantedUntil = Math.max(
      this.wantedUntil,
      Date.now() + (purpose === 'preview' ? 600000 : 3600000),
    );
    this.ctx.storage.kv.put('wantedUntil', this.wantedUntil);
    await this.ctx.storage.setAlarm(Date.now() + 60000);
    await this.startGateway()?.catch(() => {});
    return {
      members: this.snapshot.members(guild),
      preview: this.snapshot.visibleMembers(guild),
      healthy: this.snapshot.healthy,
      scope: 'voice-only',
      idleStopAt: this.wantedUntil,
    };
  }
  /**
   * Lease message events for a community's active queue channels; no channels releases it.
   * `since` is the time from which every message in these channels has been forwarded,
   * so the community reads history itself when the Gateway cannot vouch for a period.
   */
  async watch(guild: string, channels: string[]) {
    const now = Date.now(),
      old = this.watches[guild];
    const wanted = [...new Set(channels.filter((c) => snowflake.test(c)))].slice(0, 50);
    if (!wanted.length) {
      delete this.watches[guild];
      this.outbound.delete(guild);
      this.saveWatches();
      return { healthy: false, since: now };
    }
    const fresh = !old || old.until <= now || wanted.some((c) => !old.channels.includes(c));
    this.watches[guild] = {
      channels: wanted,
      until: now + watchLease,
      since: fresh ? now : old.since,
    };
    this.saveWatches();
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + 60000);
    // Never hold the community's alarm for the handshake; the next renewal sees the result.
    const start = this.startGateway();
    if (start) this.ctx.waitUntil(start.catch(() => {}));
    return {
      healthy: !!this.socket && this.snapshot.healthy,
      since: Math.max(this.readyAt, this.watches[guild].since),
    };
  }
  status() {
    return {
      healthy: this.snapshot.healthy,
      connected: !!this.socket,
      guilds: this.snapshot.guilds.size,
      watching: Object.values(this.watches).filter((w) => w.until > Date.now()).length,
      idleStopAt: this.wanted(),
      connectedMs: this.connectedAt === null ? 0 : Date.now() - this.connectedAt,
      scope: 'voice-and-queue-channel-messages',
    };
  }
  private async openGateway() {
    const blocked = (await this.ctx.storage.get<number>('reconnectAt')) ?? 0;
    if (blocked > Date.now()) return;
    if (!this.env.DISCORD_BOT_TOKEN) throw Error('Voice adapter is not configured.');
    if (!this.session) {
      const response = await fetch('https://discord.com/api/v10/gateway/bot', {
        headers: { Authorization: `Bot ${this.env.DISCORD_BOT_TOKEN}` },
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) throw Error('Gateway metadata unavailable.');
      const info = (await response.json()) as {
        url: string;
        shards: number;
        session_start_limit: { remaining: number; reset_after: number };
      };
      if (info.shards > 1)
        throw Error('This pilot voice adapter requires reviewed multi-shard configuration.');
      if (!info.session_start_limit.remaining) {
        await this.ctx.storage.put(
          'reconnectAt',
          Date.now() + info.session_start_limit.reset_after,
        );
        return;
      }
      this.resumeUrl = info.url.replace(/^wss:/, 'https:');
      this.seq = null;
      this.snapshot.guilds.clear();
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    let response: Response;
    try {
      response = await fetch(`${this.resumeUrl}/?v=10&encoding=json`, {
        headers: { Upgrade: 'websocket' },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout); // Do not abort the established socket after the handshake.
    }
    const socket = response.webSocket;
    if (!socket) throw Error('Gateway upgrade failed.');
    this.socket = socket;
    this.connectedAt = Date.now();
    socket.accept();
    socket.addEventListener('message', (event) => {
      if (this.socket !== socket) return;
      if (typeof event.data !== 'string' || event.data.length > 1048576) {
        this.disconnect();
        return;
      }
      try {
        const data = JSON.parse(event.data);
        this.consume(data);
      } catch {
        this.disconnect();
      }
    });
    socket.addEventListener('close', (event) => {
      if (this.socket !== socket) return;
      this.snapshot.invalidate();
      this.socket = null;
      this.connectedAt = null;
      clearInterval(this.heartbeat);
      if ([4004, 4010, 4011, 4013, 4014].includes(event.code)) {
        this.ctx.waitUntil(this.ctx.storage.put('reconnectAt', Date.now() + 3600000));
        this.session = null;
        this.seq = null;
        return;
      }
      if ([4007, 4009].includes(event.code)) {
        this.session = null;
        this.seq = null;
        this.snapshot.guilds.clear();
      }
      if (this.wanted() > Date.now())
        this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now() + 5000));
    });
    socket.addEventListener('error', () => {
      if (this.socket === socket) this.disconnect();
    });
    await this.ctx.storage.setAlarm(Date.now() + 60000);
  }
  private send(op: number, d: unknown) {
    this.socket?.send(JSON.stringify({ op, d }));
  }
  private consume(event: { op: number; d: any; s: number | null; t: string | null }) {
    if (typeof event.s === 'number') {
      if (this.seq !== null && event.s > this.seq + 1) {
        this.disconnect();
        return;
      }
      this.seq = event.s;
    }
    if (event.op === 10) {
      const interval = event.d?.heartbeat_interval;
      if (!Number.isFinite(interval) || interval < 1000) throw Error();
      clearInterval(this.heartbeat);
      this.awaitingAck = false;
      this.heartbeat = setInterval(() => {
        if (this.awaitingAck) {
          this.disconnect();
          return;
        }
        this.awaitingAck = true;
        this.send(1, this.seq);
      }, interval);
      if (this.session)
        this.send(6, {
          token: this.env.DISCORD_BOT_TOKEN,
          session_id: this.session,
          seq: this.seq,
        });
      else {
        if (Date.now() - this.identifiedAt < 5000) {
          this.disconnect();
          return;
        }
        this.identifiedAt = Date.now();
        this.send(2, {
          token: this.env.DISCORD_BOT_TOKEN,
          intents,
          properties: { os: 'linux', browser: 'community-games', device: 'community-games' },
        });
      }
    } else if (event.op === 11) {
      this.awaitingAck = false;
    } else if (event.op === 1) {
      this.send(1, this.seq);
    } else if (event.op === 7) {
      this.disconnect();
    } else if (event.op === 9) {
      if (!event.d) {
        this.session = null;
        this.seq = null;
        this.snapshot.guilds.clear();
      }
      this.disconnect();
    } else if (event.op === 0) {
      const data = event.d;
      if (event.t === 'MESSAGE_CREATE') this.forward(data);
      else if (event.t === 'READY') {
        // A new session replays nothing: messages before it are unknown to watchers.
        this.readyAt = Date.now();
        this.session = data.session_id;
        this.resumeUrl = String(data.resume_gateway_url).replace(/^wss:/, 'https:');
        this.snapshot.healthy = true;
      } else if (event.t === 'RESUMED') this.snapshot.healthy = true;
      else if (event.t === 'GUILD_CREATE') {
        if (data.unavailable) this.snapshot.remove(data.id);
        else this.snapshot.initialize(data.id, data.voice_states ?? [], data);
      } else if (event.t === 'GUILD_DELETE') this.snapshot.remove(data.id);
      else if (['CHANNEL_CREATE', 'CHANNEL_UPDATE', 'CHANNEL_DELETE'].includes(event.t ?? ''))
        this.snapshot.channel(data.guild_id, data, event.t === 'CHANNEL_DELETE');
      else if (['GUILD_ROLE_CREATE', 'GUILD_ROLE_UPDATE'].includes(event.t ?? ''))
        this.snapshot.role(data.guild_id, data.role);
      else if (event.t === 'VOICE_STATE_UPDATE')
        this.snapshot.update(data.guild_id, data.user_id, data.channel_id, data.member);
    }
  }
  /** Pass a watched channel's new message to its community: identifiers only, in order. */
  private forward(data: any) {
    const guild = String(data?.guild_id ?? ''),
      watch = this.watches[guild];
    if (!watch || watch.until <= Date.now() || !watch.channels.includes(data.channel_id)) return;
    if (!snowflake.test(String(data.id))) return;
    const note: CardMessage = {
      channelId: String(data.channel_id),
      messageId: String(data.id),
      authorId: snowflake.test(String(data.author?.id)) ? String(data.author.id) : null,
      nonce: ['string', 'number'].includes(typeof data.nonce)
        ? String(data.nonce).slice(0, 32)
        : null,
    };
    const pending = this.outbound.get(guild) ?? [];
    pending.push(note);
    // A burst only needs its latest messages; the community debounces them anyway.
    this.outbound.set(guild, pending.slice(-25));
    if (this.forwarding.has(guild)) return;
    this.forwarding.add(guild);
    this.ctx.waitUntil(
      (async () => {
        try {
          for (
            let notes = this.outbound.get(guild);
            notes?.length;
            notes = this.outbound.get(guild)
          ) {
            this.outbound.delete(guild);
            await this.env.COMMUNITIES.getByName(guild)
              .cardMessages(guild, notes)
              .catch(() => {});
          }
        } finally {
          this.forwarding.delete(guild);
        }
      })(),
    );
  }
  private disconnect() {
    this.snapshot.invalidate();
    clearInterval(this.heartbeat);
    const socket = this.socket;
    this.socket = null;
    this.connectedAt = null;
    try {
      socket?.close(4000, 'Reconnect');
    } catch {}
    if (this.wanted() > Date.now())
      this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now() + 5000));
  }
  async stop() {
    this.wantedUntil = 0;
    this.ctx.storage.kv.delete('wantedUntil');
    this.watches = {};
    this.outbound.clear();
    this.ctx.storage.kv.delete('queueWatches');
    this.snapshot.invalidate();
    clearInterval(this.heartbeat);
    const socket = this.socket;
    this.socket = null;
    this.connectedAt = null;
    try {
      socket?.close(1000, 'Voice adapter idle');
    } catch {}
    this.socket = null;
    this.session = null;
    this.seq = null;
    await this.ctx.storage.deleteAlarm();
  }
  async alarm() {
    if (Date.now() >= this.wanted()) {
      await this.stop();
      return;
    }
    this.saveWatches();
    if (!this.socket) await this.startGateway()?.catch(() => {});
    await this.ctx.storage.setAlarm(Date.now() + 60000);
  }
}
