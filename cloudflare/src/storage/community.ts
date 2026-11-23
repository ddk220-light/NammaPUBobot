import { publicGameList } from '../games/discovery';
import { gameCapabilities } from '../games/catalog';
import { runtimeAdapter, connectorAvailability } from '../games/runtime';
import { operations, type ProviderProfile } from '../games/types';
import { supportsOwnership, type GameAccountProof } from '../auth/game-accounts';
import { parseSteamAccountReference } from '../games/manual';
import { recordActionSchema } from '../domain/records';
import type { LobbyEvent } from '../domain/lobby';
import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import {
  settingsSchema,
  normalizeDefaults,
  snowflake,
  type Settings,
  type Snapshot,
} from '../domain/config';
import { createPlayTables, PlayStore } from './play-store';
import type { CardMessage } from './voice-presence';
import { PlayError, type Action, type Match } from '../domain/play';
import {
  createRecordTables,
  backfillProfileClaims,
  RecordStore,
  type VerifiedAccountClaim,
} from './record-store';
import type { ImportBundle, RecordAction } from '../domain/records';
import { LegacyImportStore } from './legacy-import';
import type { LegacyChunk, LegacyPlan } from '../domain/legacy-import';
import { EconomyStore } from './economy-store';
import { adminRequestSchema, type AdminRequest } from '../domain/admin';
import type { EconomyImport } from '../domain/economy-import';
import { testRequestSchema, type RetiredTestSession } from '../domain/testing';
import { testMembers } from '../discord/test-members';
import { deleteReplayFiles } from './replay-storage';

export class Community extends DurableObject<Env> {
  private playStore!: PlayStore;
  private recordStore!: RecordStore;
  private legacyImports!: LegacyImportStore;
  private discarded = false;
  private active = 0;
  static {
    // find() may delete an unclaimed object's storage while the instance stays in memory, so
    // every other entry point re-creates the schema first and counts itself as in flight.
    for (const name of Object.getOwnPropertyNames(this.prototype)) {
      const method = Object.getOwnPropertyDescriptor(this.prototype, name)?.value;
      if (
        ['constructor', 'find', 'migrate', 'attach', 'unclaimed'].includes(name) ||
        typeof method !== 'function'
      )
        continue;
      Object.defineProperty(this.prototype, name, {
        configurable: true,
        writable: true,
        value(this: Community, ...args: unknown[]) {
          if (this.discarded) {
            this.discarded = false;
            this.migrate();
          }
          this.active++;
          let result: unknown;
          try {
            result = method.apply(this, args);
          } catch (error) {
            this.active--;
            throw error;
          }
          if (!(result instanceof Promise)) {
            this.active--;
            return result;
          }
          return result.finally(() => this.active--);
        },
      });
    }
  }
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.migrate();
    this.attach();
  }

  /** Builds the stores over the current schema; also run after the storage is wiped. */
  private attach() {
    const { ctx, env } = this;
    this.recordStore = new RecordStore(ctx, env, (guild) => this.read(guild));
    if (!ctx.storage.kv.get('testMode')) this.recordStore.backfill();
    this.legacyImports = new LegacyImportStore(ctx, (guild) => this.read(guild), this.recordStore);
    this.playStore = new PlayStore(
      ctx,
      env,
      (guild) => this.read(guild),
      this.recordStore,
      () =>
        this.meta<boolean>('publicationPending')
          ? (this.meta<number>('publicationRetryAt') ?? Date.now() + 60000)
          : null,
    );
    const retiredTest = ctx.storage.kv.get<RetiredTestSession>('testSession');
    if (ctx.storage.kv.get('testMode') && retiredTest) {
      retiredTest.expiresAt = 0;
      ctx.storage.kv.put('testSession', retiredTest);
    }
    // Adopt periodic queue visibility for existing communities on their next wake.
    ctx.blockConcurrencyWhile(() => this.playStore.schedule('wake'));
  }

  private migrate() {
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)');
      const version = sql
        .exec<{ version: number }>('SELECT version FROM schema_version')
        .toArray()[0]?.version;
      if (version && ![1, 2, 3, 4, 5, 6, 7, 8, 9].includes(version))
        throw new Error('Unsupported storage schema.');
      if (!version) sql.exec('INSERT INTO schema_version (version) VALUES (1)');
      sql.exec(
        `CREATE TABLE IF NOT EXISTS community (id INTEGER PRIMARY KEY CHECK (id=1), guild_id TEXT NOT NULL, revision INTEGER NOT NULL)`,
      );
      sql.exec(`CREATE TABLE IF NOT EXISTS games (id TEXT PRIMARY KEY, config TEXT NOT NULL)`);
      sql.exec(
        `CREATE TABLE IF NOT EXISTS queues (id TEXT PRIMARY KEY, game_id TEXT NOT NULL REFERENCES games(id), config TEXT NOT NULL)`,
      );
      sql.exec(`CREATE INDEX IF NOT EXISTS queue_game ON queues(game_id)`);
      sql.exec(
        `CREATE TABLE IF NOT EXISTS settings_audit (revision INTEGER PRIMARY KEY, actor_id TEXT NOT NULL, action TEXT NOT NULL, changed_at TEXT NOT NULL)`,
      );
      createPlayTables(sql);
      createRecordTables(sql);
      const rows = sql
        .exec<{ id: string; config: string }>('SELECT id,config FROM queues ORDER BY id')
        .toArray();
      const queues = rows.map((r) => JSON.parse(r.config) as Settings['queues'][number]);
      for (const channel of new Set(queues.map((q) => q.channelId))) {
        const group = queues.filter((q) => q.channelId === channel);
        const selected = group.find((q) => q.isDefault) ?? group[0];
        for (const q of group)
          if (q.isDefault !== (q.id === selected.id)) {
            q.isDefault = q.id === selected.id;
            sql.exec('UPDATE queues SET config=? WHERE id=?', JSON.stringify(q), q.id);
          }
      }
      sql.exec(
        'CREATE TABLE IF NOT EXISTS site_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
      );
      sql.exec('UPDATE schema_version SET version=9');
    });
  }

  private identity(guildId: string) {
    const sql = this.ctx.storage.sql;
    let row = sql
      .exec<{
        guild_id: string;
        revision: number;
      }>('SELECT guild_id, revision FROM community WHERE id=1')
      .toArray()[0];
    if (!row) {
      sql.exec('INSERT INTO community VALUES (1, ?, 0)', guildId);
      row = { guild_id: guildId, revision: 0 };
    }
    if (row.guild_id !== guildId) throw new Error('Community identity mismatch.');
    return row;
  }

  read(guildId: string): Snapshot {
    const { revision } = this.identity(guildId);
    const sql = this.ctx.storage.sql;
    return {
      communityId: guildId,
      revision,
      settings: {
        ...(this.meta<{ displayName: string }>('publicPage')
          ? { publicPage: this.meta<{ displayName: string }>('publicPage')! }
          : {}),
        ...(this.meta<string[]>('moderatorRoles')?.length
          ? { moderatorRoles: this.meta<string[]>('moderatorRoles')! }
          : {}),
        ...(this.meta<string>('timeZone') ? { timeZone: this.meta<string>('timeZone')! } : {}),
        games: sql
          .exec<{ config: string }>('SELECT config FROM games ORDER BY id')
          .toArray()
          .map((r) => JSON.parse(r.config)),
        queues: sql
          .exec<{ config: string }>('SELECT config FROM queues ORDER BY id')
          .toArray()
          .map((r) => JSON.parse(r.config)),
      },
    };
  }

  /**
   * Non-creating read for unauthenticated callers: null when nobody has set this guild up.
   * Waking the object already wrote its empty schema (about 0.5 MB), so an object that holds
   * nothing else is deleted again rather than kept forever for an arbitrary guild id.
   */
  async find(guildId: string): Promise<Snapshot | null> {
    if (this.discarded) return null;
    if (this.ctx.storage.sql.exec('SELECT 1 FROM community WHERE id=1').toArray().length)
      return this.read(guildId);
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm !== null || this.active || !this.unclaimed()) return null;
    this.discarded = true;
    await this.ctx.storage.deleteAll();
    return null;
  }
  private unclaimed() {
    const sql = this.ctx.storage.sql;
    if (!this.ctx.storage.kv.list({ limit: 1 })[Symbol.iterator]().next().done) return false;
    return sql
      .exec<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type='table' AND substr(name,1,7)!='sqlite_' AND substr(name,1,4)!='_cf_' AND name NOT IN ('schema_version','record_state')`,
      )
      .toArray()
      .every(({ name }) => !sql.exec(`SELECT 1 FROM "${name}" LIMIT 1`).toArray().length);
  }

  async save(
    guildId: string,
    expectedRevision: number,
    settings: Settings,
    actorId: string,
    action: 'save' | 'enable_aoe2_features' | 'voice_preview',
  ) {
    if (this.ctx.storage.kv.get('recoveryReadOnly'))
      return {
        ok: false as const,
        revision: this.identity(guildId).revision,
        reason: 'Recovery copy is read-only.',
      };
    const parsed = normalizeDefaults(settingsSchema.parse(settings));
    if (
      parsed.moderatorRoles?.includes(guildId) ||
      parsed.queues.some((q) => q.adminRoles?.includes(guildId))
    )
      return {
        ok: false as const,
        revision: this.identity(guildId).revision,
        reason: 'The @everyone role cannot administer queues.',
      };
    const old = this.read(guildId).settings;
    if (
      parsed.games.some(
        (game) =>
          gameCapabilities(game.catalogId)?.lifecycle === 'legacy' &&
          !old.games.some(
            (previous) => previous.id === game.id && previous.catalogId === game.catalogId,
          ),
      )
    )
      return {
        ok: false as const,
        revision: this.identity(guildId).revision,
        reason: 'This game is retired from new setup. Existing records remain available.',
      };
    const result = this.ctx.storage.transactionSync(() => {
      const row = this.identity(guildId);
      if (row.revision !== expectedRevision) return { ok: false as const, revision: row.revision };
      try {
        this.playStore.assertSettings(this.read(guildId).settings, parsed);
      } catch (error) {
        if (!(error instanceof PlayError)) throw error;
        return {
          ok: false as const,
          revision: row.revision,
          reason: error.message,
          issues: error.issues,
        };
      }
      const sql = this.ctx.storage.sql;
      this.setMeta('publicPage', parsed.publicPage ?? null);
      // Community-wide moderator roles live beside the public page settings (no new table).
      if (parsed.moderatorRoles?.length || this.meta('moderatorRoles'))
        this.setMeta(
          'moderatorRoles',
          parsed.moderatorRoles?.length ? parsed.moderatorRoles : null,
        );
      this.setMeta('timeZone', parsed.timeZone ?? null);
      this.setMeta('publicationPending', true);
      if (!this.meta('publicSlug'))
        this.setMeta(
          'publicSlug',
          `${slug(parsed.publicPage?.displayName || 'community')}-${crypto.randomUUID()}`,
        );
      const gameSlugs = this.meta<Record<string, string>>('gameSlugs') ?? {};
      for (const g of parsed.games) gameSlugs[g.id] ??= `${slug(g.name)}-${g.id}`;
      this.setMeta('gameSlugs', gameSlugs);
      const queueIds = new Set(parsed.queues.map((q) => q.id)),
        gameIds = new Set(parsed.games.map((g) => g.id));
      for (const q of sql.exec<{ id: string }>('SELECT id FROM queues').toArray())
        if (!queueIds.has(q.id)) sql.exec('DELETE FROM queues WHERE id=?', q.id);
      for (const g of parsed.games)
        sql.exec(
          'INSERT INTO games VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET config=excluded.config WHERE config!=excluded.config',
          g.id,
          JSON.stringify(g),
        );
      for (const q of parsed.queues)
        sql.exec(
          'INSERT INTO queues VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET game_id=excluded.game_id, config=excluded.config WHERE config!=excluded.config',
          q.id,
          q.gameId,
          JSON.stringify(q),
        );
      for (const g of sql.exec<{ id: string }>('SELECT id FROM games').toArray())
        if (!gameIds.has(g.id)) sql.exec('DELETE FROM games WHERE id=?', g.id);
      const revision = row.revision + 1;
      sql.exec('UPDATE community SET revision=? WHERE id=1', revision);
      sql.exec(
        'INSERT INTO settings_audit VALUES (?, ?, ?, ?)',
        revision,
        actorId,
        action,
        new Date().toISOString(),
      );
      return { ok: true as const, snapshot: this.read(guildId) };
    });
    if (result.ok) {
      this.ctx.storage.transactionSync(() =>
        this.playStore.configure(result.snapshot.settings, old),
      );
      this.playStore.channelsSaved(result.snapshot.settings);
      this.playStore.reconcileLobbies();
      if (!this.ctx.storage.kv.get('testMode')) this.recordStore.configure(guildId, old);
      await this.playStore.schedule();
      await this.syncPublication(guildId);
    }
    return result;
  }

  private meta<T>(key: string): T | undefined {
    const row = this.ctx.storage.sql
      .exec<{ value: string }>('SELECT value FROM site_metadata WHERE key=?', key)
      .toArray()[0];
    return row ? JSON.parse(row.value) : undefined;
  }
  private setMeta(key: string, value: unknown) {
    this.ctx.storage.sql.exec(
      'INSERT INTO site_metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      key,
      JSON.stringify(value),
    );
  }
  rememberChannels(channels: { id: string; name: string }[]) {
    const names =
      this.meta<Record<string, { id: string; name: string; observedAt: number }>>('channels') ?? {};
    for (const { id, name } of channels) names[id] = { id, name, observedAt: Date.now() };
    this.setMeta('channels', names);
  }
  siteMetadata() {
    return {
      knownChannels: Object.values(
        this.meta<Record<string, { id: string; name: string; observedAt: number }>>('channels') ??
          {},
      ),
      publication: {
        pending: this.meta<boolean>('publicationPending') ?? false,
        community: this.meta<string>('publicSlug') ?? '',
        games: Object.entries(this.meta<Record<string, string>>('gameSlugs') ?? {}).map(
          ([id, slug]) => ({ id, slug }),
        ),
      },
    };
  }
  private async syncPublication(guild: string) {
    const revision = this.identity(guild).revision;
    try {
      if (!this.env.PUBLIC_DIRECTORY || this.ctx.storage.kv.get('recoveryReadOnly'))
        throw new Error('Publication unavailable');
      const snapshot = this.read(guild),
        metadata = this.siteMetadata();
      await this.env.PUBLIC_DIRECTORY.getByName('directory').register({
        guild,
        revision,
        community: metadata.publication.community,
        games: metadata.publication.games.filter(({ id }) =>
          snapshot.settings.games.some(
            (g) => g.id === id && g.records?.visibility === 'public' && g.records.searchPublishing,
          ),
        ),
      });
      if (this.identity(guild).revision === revision) {
        this.setMeta('publicationPending', false);
        await this.playStore.schedule();
      }
    } catch {
      if (this.identity(guild).revision !== revision) return;
      this.setMeta('publicationRetryAt', Date.now() + 60000);
      this.setMeta('publicationPending', true);
      const alarm = await this.ctx.storage.getAlarm();
      if (!alarm || alarm > Date.now() + 60000) await this.ctx.storage.setAlarm(Date.now() + 60000);
    }
  }
  audit(guildId: string) {
    this.identity(guildId);
    return this.ctx.storage.sql
      .exec('SELECT * FROM settings_audit ORDER BY revision DESC LIMIT 20')
      .toArray();
  }

  async setVoicePreview(
    guild: string,
    expectedRevision: number,
    queueIds: string[],
    enabled: boolean,
    apply: boolean,
  ) {
    if (this.env.APP_ENV !== 'staging' || this.ctx.storage.kv.get('recoveryReadOnly'))
      return { ok: false as const, reason: 'Use the active staging community.' };
    const before = this.read(guild);
    if (before.revision !== expectedRevision)
      return { ok: false as const, reason: 'Settings changed. Preview again.' };
    const settings = structuredClone(before.settings),
      queues = settings.queues.filter((q) => queueIds.includes(q.id));
    if (
      !queueIds.length ||
      queues.length !== new Set(queueIds).size ||
      (enabled && queues.some((q) => !q.enabled))
    )
      return { ok: false as const, reason: 'Choose existing enabled queues.' };
    for (const q of queues) q.voicePreview = enabled;
    if (!apply || JSON.stringify(settings) === JSON.stringify(before.settings))
      return { ok: true as const, applied: false, revision: before.revision, queues };
    const result = await this.save(guild, expectedRevision, settings, 'operator', 'voice_preview');
    if (!result.ok) return result;
    return { ok: true as const, applied: true, revision: result.snapshot.revision, queues };
  }

  /** Narrow operator rollout: existing AoE2 queues only, no arbitrary settings or player actions. */
  async enableAoE2Features(
    guild: string,
    expectedRevision: number,
    queueIds: string[],
    lobbyName: string,
    apply: boolean,
  ) {
    const before = this.read(guild);
    if (this.ctx.storage.kv.get('recoveryReadOnly'))
      return { ok: false as const, reason: 'Recovery copy is read-only.' };
    if (before.revision !== expectedRevision)
      return { ok: false as const, reason: 'Settings changed. Preview again before applying.' };
    const settings = structuredClone(before.settings);
    const game = settings.games.find((g) => g.catalogId === 'aoe2');
    const queues = settings.queues.filter((q) => queueIds.includes(q.id));
    if (
      !game ||
      !queueIds.length ||
      queues.length !== new Set(queueIds).size ||
      queues.some((q) => q.gameId !== game.id || !q.enabled)
    )
      return { ok: false as const, reason: 'Choose existing enabled AoE2 queues.' };
    if (
      this.ctx.storage.sql
        .exec(
          "SELECT 1 FROM matches WHERE game_id=? AND state IN ('playing','check_in') LIMIT 1",
          game.id,
        )
        .toArray().length
    )
      return { ok: false as const, reason: 'Finish active AoE2 matches before enabling features.' };
    game.connector = { enabled: true, autoAttach: { lobbyName } };
    for (const q of queues)
      Object.assign(q.modules, {
        civs: true,
        stories: true,
        gold: true,
        predictions: true,
        maps: true,
      });
    const parsed = settingsSchema.parse(settings);
    const changes = {
      game: parsed.games.find((g) => g.id === game.id)!,
      queues: parsed.queues.filter((q) => queueIds.includes(q.id)),
    };
    if (!apply || JSON.stringify(parsed) === JSON.stringify(before.settings))
      return { ok: true as const, applied: false, revision: before.revision, changes };
    const result = await this.save(
      guild,
      expectedRevision,
      parsed,
      'operator',
      'enable_aoe2_features',
    );
    if (!result.ok) return result;
    return { ok: true as const, applied: true, revision: result.snapshot.revision, changes };
  }
  play(guildId: string, action: Action) {
    return this.playStore.act(guildId, action);
  }
  async testCommand(guild: string, input: unknown) {
    try {
      const request = testRequestSchema.parse(input);
      const { queue } = this.playStore.testContext(guild, request);
      const previous = this.playStore.testReceipt(request);
      if (previous) return previous;
      let members: Action['actor'][] = [];
      if (request.op === 'populate') {
        const known = this.ctx.storage.sql
          .exec<{ user_id: string }>(
            'SELECT user_id FROM profiles WHERE game_id=? UNION SELECT user_id FROM queue_entries LIMIT 1000',
            queue.gameId,
          )
          .toArray()
          .map((r) => r.user_id);
        members = await testMembers(
          this.env,
          guild,
          request.channelId,
          request.count ?? 8,
          known,
          (member) => this.playStore.testEligible(queue, member),
        );
      }
      const reply = await this.playStore.testAction(guild, request, members);
      this.ctx.waitUntil(this.playStore.flush());
      return reply;
    } catch (error) {
      return {
        ok: false,
        content:
          error instanceof PlayError
            ? error.message
            : 'The test command could not be confirmed. Check the regular queue or match card before retrying.',
      };
    }
  }
  playerMatch(
    guildId: string,
    channelId: string,
    actorId: string,
    matchId?: string,
    version?: number,
  ) {
    try {
      return {
        ok: true as const,
        ...this.playStore.playerMatch(guildId, channelId, actorId, matchId, version),
      };
    } catch (error) {
      if (!(error instanceof PlayError)) throw error;
      return { ok: false as const, content: error.message };
    }
  }
  prediction(
    guild: string,
    channel: string,
    actor: string,
    id?: string,
    book = false,
    allowExisting = false,
  ) {
    try {
      return {
        ok: true as const,
        ...(book
          ? this.playStore.predictionBook(guild, channel, actor, id!, allowExisting)
          : this.playStore.prediction(guild, channel, actor, id, allowExisting)),
      };
    } catch (error) {
      if (!(error instanceof PlayError)) throw error;
      return { ok: false as const, content: error.message };
    }
  }
  goldView(
    guild: string,
    channel: string,
    actor: string,
    view?: string,
    queue?: string,
    admin = false,
  ) {
    try {
      return {
        ok: true as const,
        content: this.playStore.goldView(guild, channel, actor, view, queue, admin),
      };
    } catch (error) {
      if (!(error instanceof PlayError)) throw error;
      return { ok: false as const, content: error.message };
    }
  }
  predictionReceipt(
    guild: string,
    input: Pick<
      Action,
      'id' | 'actor' | 'channelId' | 'admin' | 'kind' | 'bookId' | 'matchId' | 'side' | 'stake'
    >,
  ) {
    return this.playStore.predictionReceipt(guild, input);
  }
  async pingVoice(guild: string, a: Action) {
    try {
      return { ok: true, ...(await this.playStore.pingVoice(guild, a)) };
    } catch (error) {
      return {
        ok: false,
        content:
          error instanceof PlayError
            ? error.message
            : 'The voice list could not be verified. Try again shortly.',
      };
    }
  }
  async rally(guild: string, a: Action, voiceChannel?: string) {
    try {
      return await this.playStore.rally(guild, a, voiceChannel);
    } catch (error) {
      return {
        content:
          error instanceof PlayError ? error.message : 'The voice list could not be verified.',
        ok: false,
      };
    }
  }
  playerReceipt(
    guildId: string,
    input: Pick<Action, 'id' | 'actor' | 'channelId' | 'admin' | 'kind' | 'matchId' | 'version'> & {
      targetId?: string;
    },
  ) {
    return this.playStore.playerReceipt(guildId, input);
  }
  flush() {
    return this.playStore.flush();
  }
  /** Messages the shared Gateway saw in this community's active queue channels (ids only). */
  cardMessages(guild: string, notes: CardMessage[]) {
    return this.playStore.cardMessages(guild, notes);
  }
  records(guildId: string, gameId?: string, playersPage = 0) {
    return this.playStore.records(guildId, gameId, playersPage);
  }
  statistics(guild: string, game: string, user?: string, page = 0, admin = false, viewer?: string) {
    return this.recordStore.statistics(guild, game, user, page, admin, viewer);
  }
  rankCard(guild: string, game: string, user: string, viewer: string, admin = false) {
    return this.recordStore.rankCard(guild, game, user, viewer, admin);
  }
  importPreview(guild: string, bundle: ImportBundle) {
    return this.recordStore.preview(guild, bundle);
  }
  async importApply(guild: string, bundle: ImportBundle, target: string, actor: string) {
    if (this.ctx.storage.kv.get('recoveryReadOnly'))
      return { ok: false as const, error: 'Recovery copy is read-only.', status: 409 };
    try {
      const result = await this.recordStore.apply(guild, bundle, target, actor);
      await this.playStore.schedule();
      return result;
    } catch (error) {
      return {
        ok: false as const,
        error:
          error instanceof PlayError
            ? error.message
            : 'Storage could not confirm the import. Preview again before retrying.',
        status: error instanceof PlayError ? 409 : 500,
      };
    }
  }
  /** Batched import of the old bot's history: preview, start/resume, chunk × N, commit. */
  legacyImportPreview(guild: string, plan: LegacyPlan) {
    return this.legacyImports.preview(guild, plan);
  }
  legacyImportStatus(guild: string, session: string) {
    this.identity(guild);
    return this.legacyImports.status(session);
  }
  async legacyImportStart(guild: string, plan: LegacyPlan, target: string, actor: string) {
    return this.legacyImport(() => this.legacyImports.start(guild, plan, target, actor));
  }
  async legacyImportChunk(guild: string, session: string, chunk: LegacyChunk) {
    return this.legacyImport(() => this.legacyImports.chunk(guild, session, chunk));
  }
  async legacyImportCommit(guild: string, session: string, actor: string) {
    return this.legacyImport(async () => {
      const result = this.legacyImports.commit(guild, session, actor);
      // Rank roles and nicknames for changed ratings go out through the usual alarm.
      await this.playStore.schedule();
      return result;
    });
  }
  private async legacyImport<T>(step: () => Promise<T> | T) {
    if (this.ctx.storage.kv.get('recoveryReadOnly'))
      return { ok: false as const, error: 'Recovery copy is read-only.', status: 409 };
    try {
      return { ok: true as const, ...(await step()) };
    } catch (error) {
      return {
        ok: false as const,
        error:
          error instanceof PlayError
            ? error.message
            : 'Storage could not confirm this import step. Nothing from this step was saved; retry it.',
        status: error instanceof PlayError ? 409 : 500,
      };
    }
  }
  async linkGameProfile(guild: string, input: RecordAction, actor: string, admin: boolean) {
    this.identity(guild);
    if (this.ctx.storage.kv.get('recoveryReadOnly'))
      return { ok: false, content: 'Recovery copy is read-only.' };
    try {
      const action = recordActionSchema.parse(input);
      if (
        !['link', 'reassign'].includes(action.kind) ||
        (!admin && (action.userId !== actor || action.kind !== 'link'))
      )
        throw new PlayError('Only organizers can assign another player’s profile.');
      const game = this.read(guild).settings.games.find((g) => g.id === action.gameId);
      const adapter = runtimeAdapter(this.env, game?.catalogId, game?.connector?.capabilities);
      if (!adapter || !action.externalId)
        throw new PlayError('Choose a registered game and account ID.');
      const id = adapter.parseAccountReference?.(action.externalId) ?? action.externalId.trim();
      // profileUrl performs the provider-specific identifier validation even in manual mode.
      const declaredUrl = adapter.profileUrl(id);
      const availability =
        game?.connector?.capabilities?.accountLookup === false
          ? 'disabled'
          : connectorAvailability(this.env, adapter, 'accountLookup');
      const found =
        availability === 'available'
          ? await adapter.profile(id)
          : {
              status:
                availability === 'credentials_required'
                  ? ('authentication_required' as const)
                  : ('unsupported' as const),
            };
      if (found.status === 'not_found')
        throw new PlayError(
          'Public profile not found. Check its ID or use /profile link to declare an unsupported identity.',
        );
      if (found.status === 'ok' && found.value.id !== id)
        throw new PlayError('The provider returned a different account. Nothing was linked.');
      const current = this.read(guild).settings.games.find((g) => g.id === action.gameId);
      if (
        !current ||
        current.catalogId !== adapter.id ||
        this.ctx.storage.kv.get('recoveryReadOnly')
      )
        throw new PlayError('Game settings changed. Try again.');
      const url = found.status === 'ok' ? found.value.url : declaredUrl;
      const result = this.recordStore.action(
        guild,
        {
          ...action,
          provider: adapter.profileProvider,
          externalId: id,
          ...(url ? { url } : { url: undefined }),
        },
        actor,
        admin,
        found.status === 'ok',
      );
      this.playStore.reconcileLobbies(action.gameId);
      await this.playStore.schedule();
      return found.status === 'ok'
        ? result
        : {
            ...result,
            content: `${result.content} Provider lookup: ${(availability === 'available' ? found.status : availability).replaceAll('_', ' ')}. Manual play remains available.`,
          };
    } catch (error) {
      return {
        ok: false,
        content: error instanceof Error ? error.message : 'Profile could not be saved. Try again.',
      };
    }
  }
  /** Internal RPC target for the authenticated, session-bound identity callback. */
  async linkVerifiedGameAccount(guild: string, proof: GameAccountProof) {
    this.identity(guild);
    if (this.ctx.storage.kv.get('recoveryReadOnly'))
      return { ok: false, content: 'Recovery copy is read-only.' };
    try {
      const game = this.read(guild).settings.games.find((g) => g.id === proof.gameId);
      const adapter = runtimeAdapter(this.env, game?.catalogId, game?.connector?.capabilities);
      const provider = proof.provider === 'battle-net' ? 'battlenet' : proof.provider;
      if (
        proof.communityId !== guild ||
        !adapter ||
        game?.catalogId !== proof.catalogId ||
        !supportsOwnership(adapter.id, provider) ||
        !snowflake.safeParse(proof.discordUserId).success ||
        !Number.isSafeInteger(proof.verifiedAt) ||
        proof.verifiedAt > Date.now() + 30000 ||
        Date.now() - proof.verifiedAt > 15 * 60000
      )
        throw new PlayError(
          'Account verification does not match this community, game or current session.',
        );
      const expected = {
        steam: 'steam-openid',
        'battle-net': 'battlenet-oauth',
        bar: 'bar-oauth',
      } as const;
      if (proof.verifiedBy !== expected[proof.provider])
        throw new PlayError('Unexpected ownership verification method.');
      if (
        game.connector?.capabilities?.ownershipVerification === false ||
        connectorAvailability(this.env, adapter, 'ownershipVerification') !== 'available'
      )
        throw new PlayError(
          'Ownership verification is disabled or requires credentials. Declared linking remains available.',
        );
      const claims: VerifiedAccountClaim[] = [];
      let linkedNative = false;
      if (proof.provider === 'steam') {
        const steamId = parseSteamAccountReference(proof.externalId);
        claims.push({
          gameId: game.id,
          provider: 'steam',
          externalId: steamId,
          userId: proof.discordUserId,
          url: `https://steamcommunity.com/profiles/${steamId}`,
          edition: adapter.manifest.edition,
          namespace: 'steam',
          verifiedBy: proof.verifiedBy,
          verifiedAt: proof.verifiedAt,
          platformId: steamId,
        });
        if (adapter.profileProvider === 'steam') linkedNative = true;
        else if (
          game.connector?.capabilities?.accountLookup !== false &&
          connectorAvailability(this.env, adapter, 'accountLookup') === 'available'
        ) {
          const candidates: ProviderProfile[] = [];
          if (adapter.resolveSteam) {
            const resolved = await adapter.resolveSteam(steamId);
            if (resolved.status === 'ok' && resolved.value.platformId === steamId)
              candidates.push(resolved.value);
          }
          // Companion exposes a native profile's Steam ID even when reverse lookup is absent.
          const existing = this.recordStore
            .references(game.id, proof.discordUserId)
            .filter((r) => r.provider === adapter.profileProvider && r.trust !== 'suggested');
          if (!candidates.length)
            for (const account of existing.slice(0, 8)) {
              const found = await adapter.profile(account.external_id);
              if (
                found.status === 'ok' &&
                found.value.id === account.external_id &&
                found.value.platformId === steamId
              )
                candidates.push(found.value);
            }
          const unique = [...new Map(candidates.map((p) => [p.id, p])).values()];
          // Ambiguous mappings remain declarations; a Steam proof alone does not select a character.
          if (unique.length === 1) {
            const native = unique[0];
            claims.push({
              gameId: game.id,
              provider: adapter.profileProvider,
              externalId: native.id,
              userId: proof.discordUserId,
              url: native.url,
              edition: adapter.manifest.edition,
              namespace: adapter.manifest.accountNamespace,
              verifiedBy: proof.verifiedBy,
              verifiedAt: proof.verifiedAt,
              platformId: steamId,
            });
            linkedNative = true;
          }
        }
      } else {
        const id = adapter.parseAccountReference?.(proof.externalId) ?? proof.externalId;
        claims.push({
          gameId: game.id,
          provider: adapter.profileProvider,
          externalId: id,
          userId: proof.discordUserId,
          url: adapter.profileUrl(id),
          edition: adapter.manifest.edition,
          namespace: adapter.manifest.accountNamespace,
          verifiedBy: proof.verifiedBy,
          verifiedAt: proof.verifiedAt,
          platformId: proof.platformId,
        });
        linkedNative = true;
      }
      const current = this.read(guild).settings.games.find((g) => g.id === proof.gameId);
      if (
        current?.catalogId !== adapter.id ||
        current.connector?.capabilities?.ownershipVerification === false ||
        connectorAvailability(this.env, adapter, 'ownershipVerification') !== 'available' ||
        this.ctx.storage.kv.get('recoveryReadOnly')
      )
        throw new PlayError('Game settings changed. Start verification again.');
      if (
        proof.provider === 'steam' &&
        adapter.profileProvider !== 'steam' &&
        (current.connector?.capabilities?.accountLookup === false ||
          connectorAvailability(this.env, adapter, 'accountLookup') !== 'available')
      ) {
        claims.splice(1);
        linkedNative = false;
      }
      this.recordStore.verifyAccounts(guild, claims, proof.discordUserId);
      this.playStore.reconcileLobbies(game.id);
      await this.playStore.schedule();
      return {
        ok: true,
        content: linkedNative
          ? 'Account ownership verified. Existing ratings and participation are unchanged.'
          : 'Steam ownership verified. The native game account could not be established; existing native trust was not changed. Manual play remains available.',
      };
    } catch (error) {
      return {
        ok: false,
        content:
          error instanceof PlayError
            ? error.message
            : 'Ownership could not be saved. Start verification again.',
      };
    }
  }
  async listConnectorGames(guild: string, gameId: string, phase: 'waiting' | 'running') {
    if (!['waiting', 'running'].includes(phase)) return { status: 'invalid_response' as const };
    const game = this.read(guild).settings.games.find((g) => g.id === gameId);
    if (!game || gameCapabilities(game.catalogId)?.lifecycle === 'legacy')
      return { status: 'unsupported' as const };
    const adapter = runtimeAdapter(this.env, game.catalogId, game.connector?.capabilities, {
      publicListing: true,
    });
    if (!adapter) return { status: 'unsupported' as const };
    return publicGameList(adapter, phase);
  }
  connectorStatus(guild: string) {
    const settings = this.read(guild).settings;
    const lastObserved = new Map(
      this.ctx.storage.sql
        .exec<{ game_id: string; last_success: number }>(
          "SELECT game_id,MAX(json_extract(config,'$.lobby.lastSuccessAt')) AS last_success FROM matches WHERE json_type(config,'$.lobby.lastSuccessAt')='integer' GROUP BY game_id",
        )
        .toArray()
        .map((r) => [r.game_id, r.last_success]),
    );
    const matches = this.ctx.storage.sql
      .exec<{ config: string }>("SELECT config FROM matches WHERE state IN ('check_in','playing')")
      .toArray()
      .map((r) => JSON.parse(r.config) as Match);
    return {
      games: settings.games.map((game) => {
        const adapter = runtimeAdapter(this.env, game.catalogId);
        const bindings = matches
          .filter((m) => m.queue.gameId === game.id)
          .map((m) => m.lobby)
          .filter((b) => !!b);
        const lastSuccessAt = lastObserved.get(game.id);
        const capabilities = Object.fromEntries(
          operations.map((operation) => [
            operation,
            !adapter || adapter.manifest.capabilities[operation] === 'unsupported'
              ? 'unsupported'
              : game.connector?.capabilities?.[operation] === false ||
                  (!game.connector?.enabled && operation === 'lobbyObservation')
                ? 'disabled'
                : (() => {
                    const state = connectorAvailability(this.env, adapter, operation);
                    return ['lobbyDiscovery', 'ongoingDiscovery'].includes(operation) &&
                      state === 'acceptance_required'
                      ? 'available'
                      : state;
                  })(),
          ]),
        );
        return {
          gameId: game.id,
          catalogId: game.catalogId,
          capabilities,
          lastSuccessAt,
          failures: bindings.reduce((n, b) => n + b.failures, 0),
          unresolvedBindings: bindings.filter((b) => !b.rosterVerified && !b.confirmedBy).length,
          ...(lastSuccessAt ? { observationDelayMs: Math.max(0, Date.now() - lastSuccessAt) } : {}),
        };
      }),
    };
  }
  async refreshLobbyReplays(guild: string, action: Action) {
    this.identity(guild);
    if (this.ctx.storage.kv.get('recoveryReadOnly'))
      return { ok: false, content: 'Recovery copy is read-only.' };
    return this.playStore.refreshLobbyReplays(guild, action);
  }
  async recordAction(guild: string, action: RecordAction, actor: string, admin: boolean) {
    if (this.ctx.storage.kv.get('recoveryReadOnly'))
      return { ok: false as const, content: 'Recovery copy is read-only.', status: 409 };
    try {
      const result = this.recordStore.action(guild, action, actor, admin);
      if (['link', 'unlink', 'reassign'].includes(action.kind))
        this.playStore.reconcileLobbies(action.gameId);
      await this.playStore.schedule();
      return result;
    } catch (error) {
      return {
        ok: false as const,
        content:
          error instanceof PlayError
            ? error.message
            : 'Storage could not confirm the player action. Reload records before retrying.',
        status: error instanceof PlayError ? 409 : 500,
      };
    }
  }
  deletePlayer(guild: string, user: string, actor: string) {
    this.identity(guild);
    if (this.ctx.storage.kv.get('recoveryReadOnly'))
      return { ok: false as const, content: 'Recovery copy is read-only.', status: 409 };
    try {
      return this.recordStore.erase(guild, snowflake.parse(user), actor);
    } catch (error) {
      if (!(error instanceof PlayError)) throw error;
      return { ok: false as const, content: error.message, status: 409 };
    }
  }
  /** Leaves the object as if the community had never been set up. */
  async deleteCommunity(guild: string) {
    this.identity(guild);
    if (this.ctx.storage.kv.get('recoveryReadOnly'))
      return { ok: false as const, content: 'Recovery copy is read-only.' };
    if (
      this.ctx.storage.sql
        .exec("SELECT 1 FROM matches WHERE state IN ('check_in','playing') LIMIT 1")
        .toArray().length
    )
      return {
        ok: false as const,
        content: 'A match is still active. Finish or cancel every active match, then try again.',
      };
    await this.env.PUBLIC_DIRECTORY?.getByName('directory').forget(guild);
    await deleteReplayFiles(this.env.REPLAYS, guild);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    // Rebuild empty tables and fresh stores in place so nothing cached outlives the wipe.
    this.migrate();
    this.attach();
    return { ok: true as const };
  }
  async alarm() {
    if (this.ctx.storage.kv.get('recoveryReadOnly')) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const row = this.ctx.storage.sql
      .exec<{ guild_id: string }>('SELECT guild_id FROM community WHERE id=1')
      .toArray()[0];
    if (row) {
      await this.playStore.alarm(row.guild_id);
      if (this.meta('publicationPending')) await this.syncPublication(row.guild_id);
    }
  }
  async adminPanel(guild: string, input: AdminRequest) {
    try {
      const request = adminRequestSchema.parse(input);
      const view = await this.playStore.adminPanel(guild, request);
      return { ok: true as const, ...view };
    } catch (error) {
      return {
        ok: false as const,
        content:
          error instanceof PlayError
            ? error.message
            : 'The admin panel could not be loaded. Try /admin again.',
      };
    }
  }
  /** Whole artifact in one call: fine for tests and small communities; HTTP callers page instead. */
  async operationalBackup(guild: string) {
    const manifest = this.exportManifest(guild);
    const tables: Record<string, Record<string, SqlStorageValue>[]> = {};
    for (const { name } of manifest.tables) {
      tables[name] = [];
      for (let after: number | null = 0; after !== null;) {
        const page = this.exportPage(guild, name, after);
        tables[name].push(...page.rows);
        after = page.next;
      }
    }
    const { format, communityId, sourceApplicationId, createdAt } = manifest;
    return { format, communityId, sourceApplicationId, createdAt, tables };
  }
  private exportTables(scope: ExportScope) {
    return this.ctx.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__cf_%' ORDER BY name",
      )
      .toArray()
      .filter(({ name }) => !name.startsWith('_'))
      .map(({ name }) => {
        if (!/^[a-z_]+$/.test(name)) throw Error('Unexpected table identity.');
        return name;
      })
      .filter((name) => scope === 'operator' || !ORGANIZER_EXCLUDED.includes(name));
  }
  /** Table list with row counts; pages are read separately and are not one transaction. */
  exportManifest(guild: string, scope: ExportScope = 'operator') {
    this.identity(guild);
    const sql = this.ctx.storage.sql;
    return {
      format: 1 as const,
      scope,
      communityId: guild,
      sourceApplicationId:
        this.ctx.storage.kv.get<string>('recoverySourceApplication') ??
        this.env.DISCORD_APPLICATION_ID,
      schemaVersion: sql.exec<{ version: number }>('SELECT version FROM schema_version').one()
        .version,
      createdAt: new Date().toISOString(),
      tables: this.exportTables(scope).map((name) => ({
        name,
        rows: sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${name}`).one().n,
      })),
      ...(scope === 'organizer' ? { excluded: ORGANIZER_EXCLUDED } : {}),
    };
  }
  /** One page of one table by rowid cursor, bounded by row count and serialized size. */
  exportPage(
    guild: string,
    table: string,
    after = 0,
    limit = EXPORT_PAGE_ROWS,
    scope: ExportScope = 'operator',
  ) {
    this.identity(guild);
    if (!this.exportTables(scope).includes(table)) throw Error('Unknown export table.');
    const size = Math.min(Math.max(Math.trunc(limit) || EXPORT_PAGE_ROWS, 1), EXPORT_PAGE_ROWS);
    const found = this.ctx.storage.sql
      .exec(
        `SELECT rowid AS export_rowid__, * FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
        Math.max(0, Math.trunc(after) || 0),
        size,
      )
      .toArray();
    const rows: Record<string, SqlStorageValue>[] = [];
    let bytes = 0,
      last = 0;
    for (const { export_rowid__: rowid, ...row } of found) {
      bytes += JSON.stringify(row).length;
      if (rows.length && bytes > EXPORT_PAGE_BYTES) break;
      rows.push(row);
      last = Number(rowid);
    }
    return {
      table,
      rows,
      next: rows.length < found.length || found.length === size ? last : null,
    };
  }
  /** Arms a restore of this object's SQLite database; it takes effect when the object restarts. */
  async armPointInTimeRestore(guild: string, target: { time?: number; bookmark?: string }) {
    if (
      !this.ctx.storage.sql.exec('SELECT 1 FROM community WHERE guild_id=?', guild).toArray().length
    )
      return { ok: false as const, error: 'No community data exists for this server.' };
    const problem = restoreTargetProblem(target, Date.now());
    if (problem) return { ok: false as const, error: problem };
    try {
      const from = await this.pointInTime.current();
      const bookmark = target.bookmark ?? (await this.pointInTime.forTime(target.time!));
      const undoBookmark = await this.pointInTime.arm(bookmark);
      return { ok: true as const, bookmark, undoBookmark, from };
    } catch (error) {
      return {
        ok: false as const,
        error: `Storage refused the restore point: ${error instanceof Error ? error.message : 'unknown error'}`,
      };
    }
  }
  /** Restarts the object so an armed restore applies. The calling RPC sees the abort as an error. */
  restart() {
    this.pointInTime.restart('Point-in-time restore requested by the operator.');
  }
  // Seam: workerd's local runtime does not implement point-in-time recovery, so tests replace this.
  private pointInTime: PointInTime = storagePointInTime(this.ctx);
  async operationalRestore(
    guild: string,
    backup: {
      format: number;
      communityId: string;
      sourceApplicationId: string;
      tables: Record<string, Record<string, SqlStorageValue>[]>;
    },
  ) {
    try {
      if (this.env.APP_ENV === 'production')
        throw Error('Restore only into an isolated recovery deployment.');
      if (backup.format !== 1 || backup.communityId !== guild)
        throw Error('Backup identity mismatch.');
      if (this.ctx.storage.sql.exec('SELECT 1 FROM community').toArray().length)
        throw Error('Restore requires an empty isolated community object.');
      this.ctx.storage.transactionSync(() => {
        const sql = this.ctx.storage.sql;
        const known = new Set(
          sql
            .exec<{ name: string }>(
              "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__cf_%'",
            )
            .toArray()
            .map((r) => r.name)
            .filter((name) => !name.startsWith('_')),
        );
        const required = [
          'community',
          'games',
          'queues',
          'matches',
          'profiles',
          'gold_ledger',
          'wallets',
          'schema_version',
        ];
        if (required.some((name) => !Array.isArray(backup.tables[name])))
          throw Error('Incomplete backup manifest.');
        const sourceVersion = backup.tables.schema_version[0]?.version;
        if (
          [5, 6, 7, 8, 9].includes(Number(sourceVersion)) &&
          [...known]
            .filter(
              (name) =>
                // Added without a schema bump; backups taken before the batched import lack them.
                !name.startsWith('legacy_import_') &&
                (name !== 'site_metadata' || Number(sourceVersion) >= 9) &&
                (name !== 'profile_claims' || Number(sourceVersion) >= 8) &&
                (Number(sourceVersion) >= 7 ||
                  ![
                    'civ_rounds',
                    'civ_pick_history',
                    'identity_rejections',
                    'played_selections',
                    'bet_start_evidence',
                  ].includes(name)),
            )
            .some((name) => !Array.isArray(backup.tables[name]))
        )
          throw Error('Incomplete backup manifest; all tables for the source schema are required.');
        for (const [table, rows] of Object.entries(backup.tables)) {
          if (
            table.startsWith('_') ||
            !known.has(table) ||
            !/^[a-z_]+$/.test(table) ||
            !Array.isArray(rows) ||
            rows.length > 50000
          )
            throw Error('Unsupported backup table.');
          const columns = new Set(
            sql
              .exec<{ name: string }>(`PRAGMA table_info(${table})`)
              .toArray()
              .map((r) => r.name),
          );
          sql.exec(`DELETE FROM ${table}`);
          for (const row of rows) {
            const names = Object.keys(row);
            if (!names.length || names.some((n) => !columns.has(n) || !/^[a-z_]+$/.test(n)))
              throw Error('Unsupported backup column.');
            sql.exec(
              `INSERT INTO ${table}(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`,
              ...names.map((n) => row[n]),
            );
          }
        }
        const identity = sql
          .exec<{ guild_id: string }>('SELECT guild_id FROM community WHERE id=1')
          .toArray()[0];
        if (identity?.guild_id !== guild) throw Error('Backup community row mismatch.');
        const version = sql
          .exec<{ version: number }>('SELECT version FROM schema_version')
          .toArray()[0]?.version;
        if (![4, 5, 6, 7, 8, 9].includes(version!))
          throw Error('Unsupported backup schema version.');
        backfillProfileClaims(sql);
        sql.exec(
          'CREATE TABLE IF NOT EXISTS site_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
        );
        sql.exec('UPDATE schema_version SET version=9');
        const imbalance = sql
          .exec(
            'SELECT w.user_id FROM wallets w LEFT JOIN gold_ledger l ON l.game_id=w.game_id AND l.user_id=w.user_id GROUP BY w.game_id,w.user_id HAVING w.balance != COALESCE(SUM(l.amount),0) LIMIT 1',
          )
          .toArray();
        if (imbalance.length) throw Error('Backup ledger does not reconcile with wallets.');
        this.ctx.storage.kv.put('recoveryReadOnly', true);
        this.ctx.storage.kv.put('recoverySourceApplication', backup.sourceApplicationId);
      });
      await this.ctx.storage.deleteAlarm();
      return {
        restored: true,
        readOnly: true,
        discordDelivery: false,
        tables: Object.keys(backup.tables).length,
      };
    } catch (error) {
      return {
        restored: false,
        error: error instanceof Error ? error.message : 'Restore validation failed.',
      };
    }
  }
  async operationalCheckpoint(guild: string) {
    this.identity(guild);
    return {
      communityId: guild,
      bookmark: await this.ctx.storage.getCurrentBookmark(),
      createdAt: new Date().toISOString(),
    };
  }
  economyImport(guild: string, game: string, bundle: EconomyImport, digest: string, apply = false) {
    this.identity(guild);
    if (this.ctx.storage.kv.get('recoveryReadOnly'))
      return { ok: false, error: 'Recovery copy is read-only.' };
    if (!this.read(guild).settings.games.some((g) => g.id === game))
      return { ok: false, error: 'Configure the destination game first.' };
    try {
      return this.ctx.storage.transactionSync(() => ({
        ok: true,
        ...(apply
          ? new EconomyStore(this.ctx.storage.sql).importApply(game, bundle, digest)
          : { counts: new EconomyStore(this.ctx.storage.sql).importPreview(game, bundle) }),
      }));
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof PlayError ? error.message : 'Economy import could not be committed.',
      };
    }
  }
  async pollLobbies(guild: string) {
    this.identity(guild);
    if (this.ctx.storage.kv.get('recoveryReadOnly')) return;
    await this.playStore.pollLobbies(guild);
  }
  async connectorEnded(guild: string, event: LobbyEvent) {
    this.identity(guild);
    if (this.ctx.storage.kv.get('recoveryReadOnly'))
      return { accepted: false, reason: 'recovery_read_only' };
    const result = this.playStore.connectorEnded(guild, event);
    await this.playStore.schedule();
    return result;
  }
}

type ExportScope = 'operator' | 'organizer';
export const EXPORT_PAGE_ROWS = 2000;
export const EXPORT_PAGE_BYTES = 2 * 1024 * 1024;
/** Runtime delivery and idempotency state: not the community's records, never useful to an organizer. */
export const ORGANIZER_EXCLUDED = [
  'budget',
  'cards',
  'deadlines',
  'limits',
  'outbox',
  'play_actions',
  'record_actions',
  'test_entries',
];
export const RESTORE_WINDOW_MS = 30 * 86400000;
export type PointInTime = {
  current(): Promise<string>;
  forTime(at: number): Promise<string>;
  arm(bookmark: string): Promise<string>;
  restart(reason: string): void;
};
export const storagePointInTime = (ctx: DurableObjectState): PointInTime => ({
  current: () => ctx.storage.getCurrentBookmark(),
  forTime: (at) => ctx.storage.getBookmarkForTime(at),
  arm: (bookmark) => ctx.storage.onNextSessionRestoreBookmark(bookmark),
  restart: (reason) => ctx.abort(reason),
});
export function restoreTargetProblem(target: { time?: number; bookmark?: string }, now: number) {
  if ((target.time === undefined) === (target.bookmark === undefined))
    return 'Give exactly one of time or bookmark.';
  if (target.bookmark !== undefined)
    return /^[0-9a-f]{8}(-[0-9a-f]{8}){2}-[0-9a-f]{32}$/i.test(target.bookmark)
      ? null
      : 'The bookmark is not in the storage bookmark format.';
  if (!Number.isFinite(target.time)) return 'The time is not a valid timestamp.';
  if (target.time! > now) return 'The restore time is in the future.';
  if (target.time! < now - RESTORE_WINDOW_MS)
    return 'The restore time is older than the 30-day recovery window.';
  return null;
}

function slug(value: string) {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 48) || 'community'
  );
}
