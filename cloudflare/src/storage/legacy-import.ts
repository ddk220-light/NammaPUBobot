import { createHash } from 'node:crypto';
import type { Snapshot } from '../domain/config';
import { PlayError, policy, type Match } from '../domain/play';
import type { Player } from '../domain/rating';
import { canonical, digest } from '../domain/records';
import {
  legacyChunkSchema,
  legacyEngine,
  legacyPlanSchema,
  type LegacyChunk,
  type LegacyLink,
  type LegacyPlan,
  type LegacyPlayer,
  type LegacyPreview,
  type LegacySummary,
} from '../domain/legacy-import';
import { gameAdapter } from '../games/registry';
import { gameCapabilities } from '../games/catalog';
import type { RecordStore } from './record-store';

/**
 * Resumable, idempotent import of the old bot's history (see src/domain/legacy-import.ts).
 *
 * begin (`start`) stages players and profile links; each chunk upserts its matches and rating
 * history in one transaction; `commit` sets every player's final rating exactly as exported,
 * adds the profile links and removes earlier imports the old bot no longer has. Every row is keyed
 * by (game, source, old ID), so resending a chunk or importing a newer export replaces the
 * earlier copy. Matches played in this bot are never touched, and an imported match that was
 * corrected here (undone or re-reported) is kept as corrected.
 *
 * Tables filled for statistics, charts and history: `profiles`, `player_meta`, `matches`,
 * `participants`, `rating_changes` + `rating_details` (ids `legacy:<prefix>:<old id>`),
 * `played_selections` (provenance `imported:nammaoe2bot`), `profile_refs` + `profile_claims`
 * (provenance `imported:nammaoe2bot:<confidence>`, trust `declared`), `imports`, `record_audit`.
 * `legacy_import_rows` maps every old ID to its local row and keeps AoE2 match IDs, map and
 * replay references per imported match.
 */
export function createLegacyImportTables(sql: SqlStorage) {
  sql.exec(
    'CREATE TABLE IF NOT EXISTS legacy_import_sessions(id TEXT PRIMARY KEY,game_id TEXT NOT NULL,source TEXT NOT NULL,digest TEXT NOT NULL,status TEXT NOT NULL,plan TEXT NOT NULL,actor TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,summary TEXT)',
  );
  sql.exec(
    'CREATE TABLE IF NOT EXISTS legacy_import_staged(session_id TEXT NOT NULL,kind TEXT NOT NULL,key TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(session_id,kind,key))',
  );
  sql.exec(
    'CREATE TABLE IF NOT EXISTS legacy_import_rows(game_id TEXT NOT NULL,source TEXT NOT NULL,kind TEXT NOT NULL,source_key TEXT NOT NULL,local_id TEXT NOT NULL,session_id TEXT NOT NULL,version INTEGER NOT NULL DEFAULT 0,details TEXT,PRIMARY KEY(game_id,source,kind,source_key))',
  );
  sql.exec('CREATE INDEX IF NOT EXISTS legacy_rows_local ON legacy_import_rows(local_id)');
  sql.exec(
    'CREATE TABLE IF NOT EXISTS legacy_import_erasures(hash TEXT PRIMARY KEY,at INTEGER NOT NULL)',
  );
}

/**
 * Players who deleted their data here must never come back through an import. The list holds
 * SHA-256(salt:user) only; the salt is a random value in this community's key-value storage, so
 * neither the organizer data export nor a backup of the tables can be checked against known IDs.
 * Wiping the community deletes both.
 */
const erasureSalt = 'legacyImportErasureSalt';
const erasureHash = (salt: string, user: string) =>
  createHash('sha256').update(`${salt}:${user}`).digest('hex');
/** Called inside the player-data deletion transaction. */
export function rememberErasure(storage: DurableObjectStorage, user: string) {
  let salt = storage.kv.get<string>(erasureSalt);
  if (!salt) {
    salt = Array.from(crypto.getRandomValues(new Uint8Array(32)), (n) =>
      n.toString(16).padStart(2, '0'),
    ).join('');
    storage.kv.put(erasureSalt, salt);
  }
  storage.sql.exec(
    'INSERT OR IGNORE INTO legacy_import_erasures VALUES(?,?)',
    erasureHash(salt, user),
    Date.now(),
  );
}
/** Whether a Discord ID belongs to a player who deleted their data here. */
function erasedPlayers(storage: DurableObjectStorage) {
  const salt = storage.kv.get<string>(erasureSalt);
  const seen = new Map<string, boolean>();
  return (user: string | null | undefined) => {
    if (!salt || !user) return false;
    if (!seen.has(user))
      seen.set(
        user,
        storage.sql
          .exec('SELECT 1 FROM legacy_import_erasures WHERE hash=?', erasureHash(salt, user))
          .toArray().length > 0,
      );
    return seen.get(user)!;
  };
}
const deletedPlayerName = 'Deleted player';
const discordId = (id: string) => /^\d{17,20}$/.test(id);

const sha256 = async (value: string) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
    (n) => n.toString(16).padStart(2, '0'),
  ).join('');
/** A stable RFC 9562 version-5-shaped UUID from a hash, so re-imports reuse the same match ID. */
const uuidFrom = (h: string) =>
  `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
const legacyMatchId = async (game: string, source: string, sourceId: string) =>
  uuidFrom(await sha256(`${game}|${source}|match|${sourceId}`));
const changePrefix = async (game: string, source: string) =>
  `legacy:${(await sha256(`${game}|${source}`)).slice(0, 12)}:`;
const sourceLabel = 'nammaoe2bot';

interface SessionRow {
  id: string;
  game_id: string;
  source: string;
  digest: string;
  status: 'open' | 'committed' | 'superseded';
  plan: string;
  actor: string;
  summary: string | null;
}
type SessionPlan = Omit<LegacyPlan, 'players' | 'links' | 'matchIds'> & {
  totals: { players: number; links: number; matches: number };
};
type Counts = Record<string, number>;

export class LegacyImportStore {
  constructor(
    private ctx: DurableObjectState,
    private read: (guild: string) => Snapshot,
    private records: RecordStore,
  ) {}
  private get sql() {
    return this.ctx.storage.sql;
  }
  private target(guild: string) {
    const s = this.read(guild);
    return `${s.revision}:${this.sql.exec<{ epoch: number }>('SELECT epoch FROM record_state WHERE id=1').one().epoch}`;
  }
  private bump() {
    this.sql.exec('UPDATE record_state SET epoch=epoch+1 WHERE id=1');
  }
  private session(id: string) {
    return this.sql
      .exec<SessionRow & Record<string, SqlStorageValue>>(
        'SELECT * FROM legacy_import_sessions WHERE id=?',
        id,
      )
      .toArray()[0];
  }
  private received(id: string) {
    return this.sql
      .exec<{
        key: string;
        payload: string;
      }>("SELECT key,payload FROM legacy_import_staged WHERE session_id=? AND kind='chunk'", id)
      .toArray()
      .map((r) => ({
        seq: Number(r.key),
        ...(JSON.parse(r.payload) as { digest: string; counts: Counts }),
      }));
  }
  private sessionId(guild: string, plan: LegacyPlan) {
    return sha256(
      canonical({
        guild,
        source: plan.source,
        gameId: plan.gameId,
        digest: plan.digest,
        queues: plan.queues,
      }),
    ).then((h) => h.slice(0, 32));
  }
  private isAoE2(s: Snapshot['settings'], gameId: string) {
    return gameCapabilities(s.games.find((g) => g.id === gameId)?.catalogId)?.id === 'aoe2';
  }
  private hasProfile(game: string, user: string) {
    return this.sql
      .exec('SELECT 1 FROM profiles WHERE game_id=? AND user_id=?', game, user)
      .toArray().length;
  }
  /** Links that would count as this player's own: anything but an unconfirmed suggestion. */
  private ownLinks(game: string, user: string) {
    return this.sql
      .exec<{ external_id: string; provenance: string }>(
        "SELECT external_id,provenance FROM profile_refs WHERE game_id=? AND provider='aoe2' AND user_id=? AND provenance NOT LIKE 'inferred:%'",
        game,
        user,
      )
      .toArray();
  }
  private ownsProfile(game: string, user: string, profile: string | undefined) {
    return (
      !!profile &&
      this.sql
        .exec(
          "SELECT 1 FROM profile_refs WHERE game_id=? AND provider='aoe2' AND external_id=? AND user_id=?",
          game,
          profile,
          user,
        )
        .toArray().length > 0
    );
  }
  private linkOutcome(game: string, link: Pick<LegacyLink, 'userId' | 'profileId'>) {
    const ref = this.sql
      .exec<{ user_id: string; provenance: string }>(
        "SELECT user_id,provenance FROM profile_refs WHERE game_id=? AND provider='aoe2' AND external_id=?",
        game,
        link.profileId,
      )
      .toArray()[0];
    // An inferred link is only a suggestion; the old bot's binding replaces it.
    if (ref && !ref.provenance.startsWith('inferred:'))
      return ref.user_id === link.userId ? 'existingLinks' : 'linkConflicts';
    if (this.ownLinks(game, link.userId).some((r) => r.external_id !== link.profileId))
      return 'playerHasOtherLink';
    if (
      this.sql
        .exec(
          "SELECT 1 FROM identity_rejections WHERE game_id=? AND provider='aoe2' AND external_id=? AND user_id=?",
          game,
          link.profileId,
          link.userId,
        )
        .toArray().length
    )
      return 'rejectedLinks';
    return 'newLinks';
  }
  async preview(guild: string, input: LegacyPlan): Promise<LegacyPreview> {
    const plan = legacyPlanSchema.parse(input),
      id = await this.sessionId(guild, plan);
    const s = this.read(guild).settings,
      errors: string[] = [],
      warnings: string[] = [],
      counts: Counts = {};
    const game = s.games.find((g) => g.id === plan.gameId);
    const queues = s.queues.filter((q) => q.gameId === plan.gameId);
    if (!game) errors.push('Choose a game in this community.');
    else if (!queues.length) errors.push('Add a queue for this game before importing.');
    for (const [key, queue] of Object.entries(plan.queues))
      if (!queues.some((q) => q.id === queue))
        errors.push(`Old queue ${key} is mapped to a queue outside this game.`);
    const engine = plan.ratingSystem ? legacyEngine[plan.ratingSystem] : undefined;
    const current =
      this.sql
        .exec<{ engine: string }>('SELECT engine FROM rating_engines WHERE game_id=?', plan.gameId)
        .toArray()[0]?.engine ?? queues[0]?.ratingEngine;
    if (engine && current && engine !== current)
      warnings.push(
        `The old bot rated this ladder with ${plan.ratingSystem}; this game uses ${current}. Ratings are imported exactly as they are, and new matches use this game’s rating system.`,
      );
    const aoe2 = this.isAoE2(s, plan.gameId);
    if (!aoe2 && plan.links.length)
      warnings.push(
        'Profile links and civilizations are imported only into an Age of Empires II game.',
      );
    const add = (key: string, n = 1) => (counts[key] = (counts[key] ?? 0) + n);
    for (const key of ['players', 'matches', 'links']) counts[key] = 0;
    const erased = erasedPlayers(this.ctx.storage);
    const gone = new Set(
      [...plan.players.map((p) => p.id), ...plan.links.map((l) => l.userId)].filter(erased),
    );
    if (gone.size) add('erasedPlayers', gone.size);
    for (const p of plan.players) {
      add('players');
      if (gone.has(p.id)) continue;
      if (p.rating === null) {
        add('unratedPlayers');
        continue;
      }
      add('ratedPlayers');
      if (!this.hasProfile(plan.gameId, p.id)) add('newPlayers');
      else {
        add('updatedPlayers');
        if (
          this.sql
            .exec(
              "SELECT 1 FROM participants p WHERE p.game_id=? AND p.user_id=? AND p.state='finished' AND NOT EXISTS(SELECT 1 FROM legacy_import_rows r WHERE r.local_id=p.match_id) LIMIT 1",
              plan.gameId,
              p.id,
            )
            .toArray().length
        )
          add('playersWithNativeMatches');
      }
      if (this.sql.exec('SELECT 1 FROM active_players WHERE user_id=?', p.id).toArray().length)
        add('playersInActiveMatches');
    }
    const wanted = new Set(plan.matchIds);
    counts.matches = plan.matchIds.length;
    let tracked = 0;
    for (const row of this.trackedMatches(plan.gameId, plan.source)) {
      const corrected = row.current !== null && row.current !== row.version;
      if (corrected) add('correctedMatches');
      if (wanted.has(row.source_key)) {
        tracked++;
        if (!corrected) add('updatedMatches');
      } else if (!corrected && row.current !== null) add('removedMatches');
    }
    add('newMatches', plan.matchIds.length - tracked);
    if (aoe2)
      for (const link of plan.links) {
        add('links');
        if (!gone.has(link.userId)) add(this.linkOutcome(plan.gameId, link));
      }
    if (gone.size)
      warnings.push(
        `${gone.size} ${gone.size === 1 ? 'player' : 'players'} skipped because they deleted their data. Their places in shared matches stay anonymous.`,
      );
    if (counts.updatedPlayers)
      warnings.push(
        `${counts.updatedPlayers} players already have a rating in this game. Their rating, deviation, wins, losses, draws and streak will be replaced by the old bot’s numbers.`,
      );
    if (counts.playersWithNativeMatches)
      warnings.push(
        `${counts.playersWithNativeMatches} of them have played matches in this bot. Those matches stay in their history, but their current rating becomes the old bot’s.`,
      );
    if (counts.correctedMatches)
      warnings.push(
        `${counts.correctedMatches} imported matches were undone or re-reported here. They are kept as corrected; make the same correction in the old bot or redo it here after the import.`,
      );
    if (counts.removedMatches)
      warnings.push(
        `${counts.removedMatches} matches imported earlier are no longer in the old bot (undone there). They will be removed with their rating rows.`,
      );
    if (counts.linkConflicts)
      warnings.push(
        `${counts.linkConflicts} AoE2 profiles are already linked to someone else here. Those links are skipped; resolve them on the player’s page.`,
      );
    if (counts.playersInActiveMatches)
      warnings.push(
        `${counts.playersInActiveMatches} players are in an active match. Finish those matches before the import’s final step, which refuses to change ratings mid-match.`,
      );
    const existing = this.session(id);
    return {
      ok: errors.length === 0,
      target: this.target(guild),
      errors,
      warnings,
      counts,
      session:
        existing?.status === 'open'
          ? { id, received: this.received(id).length, expected: plan.chunks.length }
          : null,
      alreadyImported: existing?.status === 'committed',
    };
  }
  private trackedMatches(game: string, source: string) {
    return this.sql
      .exec<{ source_key: string; local_id: string; version: number; current: number | null }>(
        "SELECT r.source_key,r.local_id,r.version,json_extract(m.config,'$.version') AS current FROM legacy_import_rows r LEFT JOIN matches m ON m.id=r.local_id WHERE r.game_id=? AND r.source=? AND r.kind='match'",
        game,
        source,
      )
      .toArray();
  }
  /** Creates or resumes the session for this exact file, game and queue mapping. */
  async start(guild: string, input: LegacyPlan, target: string, actor: string) {
    const plan = legacyPlanSchema.parse(input),
      id = await this.sessionId(guild, plan);
    const existing = this.session(id);
    if (existing?.status === 'committed')
      return {
        sessionId: id,
        alreadyImported: true,
        received: plan.chunks.map((c) => c.seq),
        expected: plan.chunks.length,
      };
    const report = await this.preview(guild, plan);
    if (!report.ok) throw new PlayError(report.errors.join(' ').slice(0, 1000));
    if (target !== report.target)
      throw new PlayError('Settings or records changed after the preview. Preview the file again.');
    const { players, links, matchIds, ...rest } = plan;
    const meta: SessionPlan = {
      ...rest,
      totals: { players: players.length, links: links.length, matches: matchIds.length },
    };
    this.ctx.storage.transactionSync(() => {
      for (const old of this.sql
        .exec<{ id: string }>(
          "SELECT id FROM legacy_import_sessions WHERE game_id=? AND source=? AND status='open' AND id<>?",
          plan.gameId,
          plan.source,
          id,
        )
        .toArray()) {
        // A newer export replaces an unfinished import of an older one; its rows are re-keyed.
        this.sql.exec(
          "UPDATE legacy_import_sessions SET status='superseded',updated_at=? WHERE id=?",
          Date.now(),
          old.id,
        );
        this.sql.exec('DELETE FROM legacy_import_staged WHERE session_id=?', old.id);
      }
      if (existing?.status !== 'open') {
        this.sql.exec('DELETE FROM legacy_import_staged WHERE session_id=?', id);
        this.sql.exec(
          "INSERT OR REPLACE INTO legacy_import_sessions VALUES(?,?,?,?,'open',?,?,?,?,NULL)",
          id,
          plan.gameId,
          plan.source,
          plan.digest,
          JSON.stringify(meta),
          actor,
          Date.now(),
          Date.now(),
        );
      }
      this.sql.exec(
        "DELETE FROM legacy_import_staged WHERE session_id=? AND kind IN ('player','link')",
        id,
      );
      const erased = erasedPlayers(this.ctx.storage);
      for (const p of players.filter((p) => !erased(p.id)))
        this.sql.exec(
          "INSERT INTO legacy_import_staged VALUES(?,'player',?,?)",
          id,
          p.id,
          JSON.stringify(p),
        );
      for (const l of links.filter((l) => !erased(l.userId)))
        this.sql.exec(
          "INSERT INTO legacy_import_staged VALUES(?,'link',?,?)",
          id,
          l.userId,
          JSON.stringify(l),
        );
    });
    return {
      sessionId: id,
      alreadyImported: false,
      received: this.received(id).map((r) => r.seq),
      expected: plan.chunks.length,
    };
  }
  private open(id: string) {
    const session = this.session(id);
    if (!session) throw new PlayError('This import was not started. Preview the file again.');
    if (session.status === 'superseded')
      throw new PlayError('A newer export replaced this import. Preview the newer file.');
    return { session, plan: JSON.parse(session.plan) as SessionPlan };
  }
  status(id: string) {
    const { session, plan } = this.open(id);
    return {
      sessionId: id,
      status: session.status,
      received:
        session.status === 'committed'
          ? plan.chunks.map((c) => c.seq)
          : this.received(id).map((r) => r.seq),
      expected: plan.chunks.length,
      summary: session.summary ? (JSON.parse(session.summary) as LegacySummary) : null,
    };
  }
  async chunk(guild: string, id: string, input: LegacyChunk) {
    const chunk = legacyChunkSchema.parse(input);
    const { session, plan } = this.open(id);
    if (session.status !== 'open')
      throw new PlayError('This import is already finished. Preview a newer export to update it.');
    const expected = plan.chunks[chunk.seq];
    if (!expected || expected.kind !== chunk.kind || expected.rows !== chunk.rows.length)
      throw new PlayError(
        'This part does not belong to the previewed import. Preview the file again.',
      );
    const fingerprint = await digest(chunk);
    const prior = this.received(id).find((r) => r.seq === chunk.seq);
    if (prior?.digest === fingerprint)
      return { seq: chunk.seq, alreadyReceived: true, counts: prior.counts };
    const prefix = await changePrefix(plan.gameId, plan.source);
    const localIds = await Promise.all(
      chunk.kind === 'matches'
        ? chunk.rows.map((r) => legacyMatchId(plan.gameId, plan.source, r.sourceId))
        : chunk.rows.map((r) =>
            r.matchSourceId ? legacyMatchId(plan.gameId, plan.source, r.matchSourceId) : null,
          ),
    );
    const s = this.read(guild).settings;
    const game = s.games.find((g) => g.id === plan.gameId);
    if (!game) throw new PlayError('The destination game no longer exists. Preview again.');
    return this.ctx.storage.transactionSync(() => {
      const counts =
        chunk.kind === 'matches'
          ? this.applyMatches(s, game.name, session, plan, prefix, chunk.rows, localIds as string[])
          : this.applyAdjustments(session, plan, prefix, chunk.rows, localIds);
      this.sql.exec(
        "INSERT OR REPLACE INTO legacy_import_staged VALUES(?,'chunk',?,?)",
        id,
        String(chunk.seq),
        JSON.stringify({ digest: fingerprint, counts }),
      );
      this.sql.exec('UPDATE legacy_import_sessions SET updated_at=? WHERE id=?', Date.now(), id);
      this.bump();
      return { seq: chunk.seq, alreadyReceived: false, counts };
    });
  }
  private track(
    plan: SessionPlan,
    kind: string,
    key: string,
    local: string,
    session: string,
    version = 0,
    details: unknown = null,
  ) {
    this.sql.exec(
      'INSERT INTO legacy_import_rows VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(game_id,source,kind,source_key) DO UPDATE SET local_id=excluded.local_id,session_id=excluded.session_id,version=excluded.version,details=excluded.details',
      plan.gameId,
      plan.source,
      kind,
      key,
      local,
      session,
      version,
      details === null ? null : JSON.stringify(details),
    );
  }
  private upsertChange(
    plan: SessionPlan,
    session: string,
    id: string,
    sourceId: string,
    c: {
      userId: string;
      at: number;
      before: number;
      after: number;
      deviationBefore: number;
      deviationAfter: number;
      reason: string;
    },
    match: string | null,
    actor: string,
    fallbackReason: string,
  ) {
    this.sql.exec(
      'INSERT INTO rating_changes VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET user_id=excluded.user_id,match_id=excluded.match_id,before=excluded.before,after=excluded.after,changed_at=excluded.changed_at',
      id,
      plan.gameId,
      c.userId,
      match,
      c.before,
      c.after,
      c.at,
      actor,
    );
    this.sql.exec(
      'INSERT INTO rating_details VALUES(?,?,?,?,?) ON CONFLICT(change_id) DO UPDATE SET deviation_before=excluded.deviation_before,deviation_after=excluded.deviation_after,reason=excluded.reason,source=excluded.source',
      id,
      c.deviationBefore,
      c.deviationAfter,
      c.reason || fallbackReason,
      sourceLabel,
    );
    this.track(plan, 'change', sourceId, id, session);
  }
  private lastRanked(game: string, users: Iterable<string>) {
    for (const user of users) {
      const at = this.sql
        .exec<{ at: number | null }>(
          "SELECT MAX(at) AS at FROM (SELECT at FROM participants WHERE game_id=? AND user_id=? AND state='finished' UNION ALL SELECT last_ranked AS at FROM player_baselines WHERE game_id=? AND user_id=?)",
          game,
          user,
          game,
          user,
        )
        .one().at;
      this.sql.exec(
        'INSERT INTO player_meta(game_id,user_id,last_ranked) VALUES(?,?,?) ON CONFLICT(game_id,user_id) DO UPDATE SET last_ranked=excluded.last_ranked',
        game,
        user,
        at,
      );
    }
  }
  private applyMatches(
    s: Snapshot['settings'],
    gameName: string,
    { id: session, actor }: SessionRow,
    plan: SessionPlan,
    prefix: string,
    rows: Extract<LegacyChunk, { kind: 'matches' }>['rows'],
    ids: string[],
  ): Counts {
    const counts: Counts = { createdMatches: 0, replacedMatches: 0, keptMatches: 0 };
    const add = (key: string) => (counts[key] = (counts[key] ?? 0) + 1);
    const aoe2 = this.isAoE2(s, plan.gameId);
    const staged = new Map(
      this.sql
        .exec<{
          key: string;
          payload: string;
        }>(
          "SELECT key,payload FROM legacy_import_staged WHERE session_id=? AND kind='link'",
          session,
        )
        .toArray()
        .map((r) => [r.key, (JSON.parse(r.payload) as LegacyLink).profileId]),
    );
    const profiles = new Map<string, string | null>();
    // Civilizations count only through a linked profile; a player's own link wins over the file,
    // and a profile someone else here owns is never used to credit this player.
    const profileOf = (user: string) => {
      if (!profiles.has(user)) {
        const own = this.ownLinks(plan.gameId, user);
        const file = staged.get(user);
        const usable =
          file && this.linkOutcome(plan.gameId, { userId: user, profileId: file }) === 'newLinks';
        profiles.set(
          user,
          own.length === 1
            ? own[0].external_id
            : !own.length && (usable || this.ownsProfile(plan.gameId, user, file))
              ? file!
              : null,
        );
      }
      return profiles.get(user)!;
    };
    const affected = new Set<string>();
    const erased = erasedPlayers(this.ctx.storage);
    for (const [i, original] of rows.entries()) {
      const id = ids[i];
      // A player who deleted their data keeps an anonymous seat and nothing else.
      const row = {
        ...original,
        changes: original.changes.filter((c) => !erased(c.userId)),
        civs: original.civs.filter((c) => !erased(c.userId)),
      };
      const q = s.queues.find((q) => q.id === plan.queues[row.queue] && q.gameId === plan.gameId);
      if (!q)
        throw new PlayError(
          `Old queue ${row.queue} is not mapped to a queue of this game. Preview the file again.`,
        );
      const tracked = this.sql
        .exec<{ version: number }>(
          "SELECT version FROM legacy_import_rows WHERE game_id=? AND source=? AND kind='match' AND source_key=?",
          plan.gameId,
          plan.source,
          row.sourceId,
        )
        .toArray()[0];
      const existing = this.sql
        .exec<{ config: string }>('SELECT config FROM matches WHERE id=?', id)
        .toArray()[0];
      if (
        existing &&
        (!tracked || (JSON.parse(existing.config) as Match).version !== tracked.version)
      ) {
        // Undone or re-reported here after an earlier import: this bot's correction stands.
        add('keptMatches');
        if (tracked)
          this.sql.exec(
            "UPDATE legacy_import_rows SET session_id=? WHERE game_id=? AND source=? AND kind='match' AND source_key=?",
            session,
            plan.gameId,
            plan.source,
            row.sourceId,
          );
        for (const c of row.changes)
          this.sql.exec(
            "UPDATE legacy_import_rows SET session_id=? WHERE game_id=? AND source=? AND kind='change' AND source_key=?",
            session,
            plan.gameId,
            plan.source,
            c.sourceId,
          );
        continue;
      }
      const start = policy(q);
      const byUser = new Map(row.changes.map((c) => [c.userId, c]));
      const teams = row.teams.map((team, side) =>
        team.map((p, n): Player => {
          const gone = erased(p.id);
          if (gone) add('erasedPlaces');
          const c = p.id && !gone ? byUser.get(p.id) : undefined;
          return {
            // A place without a Discord account renders like a deleted player's.
            id: p.id && !gone ? p.id : `deleted:legacy-${row.sourceId}-${side}-${n}`,
            name: gone ? deletedPlayerName : p.name,
            rating: c?.before ?? start.initial,
            deviation: c?.deviationBefore ?? start.deviation,
            wins: 0,
            losses: 0,
            draws: 0,
            streak: 0,
          };
        }),
      ) as [Player[], Player[]];
      const roster = teams.flat();
      const unranked = row.result === 'unranked';
      const missing = unranked ? 0 : roster.length - row.changes.length;
      const notes = [
        `Imported from the old bot (match #${row.sourceId}).`,
        unranked ? 'Unranked there, so it has no result or rating changes.' : '',
        row.refs.scores && (row.refs.scores[0] > 1 || row.refs.scores[1] > 1)
          ? `Series score ${row.refs.scores[0]}–${row.refs.scores[1]}.`
          : '',
        row.refs.map ? `Map: ${row.refs.map}.` : '',
        missing
          ? `Rating changes for ${missing} of ${roster.length} players are not available, so this match cannot be undone here.`
          : '',
      ];
      const m: Match = {
        id,
        queue: q,
        gameName,
        roster,
        teams,
        captains: [teams[0][0].id, teams[1][0].id],
        ready: [],
        state: unranked ? 'aborted' : 'finished',
        result: unranked ? null : (row.result as Match['result']),
        agreements: {},
        createdAt: row.at,
        deadline: null,
        closedAt: row.at,
        version: 1,
        changes: row.changes.map((c) => ({ userId: c.userId, before: c.before, after: c.after })),
        ratedPlayers: row.changes.map((c) => ({
          ...roster.find((p) => p.id === c.userId)!,
          rating: c.after,
          deviation: c.deviationAfter,
        })),
        note: notes.filter(Boolean).join(' '),
      };
      this.sql.exec(
        'INSERT INTO matches VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET game_id=excluded.game_id,queue_id=excluded.queue_id,channel_id=excluded.channel_id,state=excluded.state,created_at=excluded.created_at,config=excluded.config',
        id,
        plan.gameId,
        q.id,
        q.channelId,
        m.state,
        m.createdAt,
        JSON.stringify(m),
      );
      for (const r of this.sql
        .exec<{ user_id: string }>('SELECT user_id FROM participants WHERE match_id=?', id)
        .toArray())
        affected.add(r.user_id);
      this.sql.exec('DELETE FROM participants WHERE match_id=?', id);
      for (const p of roster) {
        if (p.id.startsWith('deleted:')) continue;
        this.sql.exec(
          'INSERT INTO participants VALUES(?,?,?,?,?)',
          plan.gameId,
          p.id,
          id,
          row.at,
          m.state,
        );
        affected.add(p.id);
      }
      for (const c of row.changes)
        this.upsertChange(
          plan,
          session,
          prefix + c.sourceId,
          c.sourceId,
          c,
          id,
          actor,
          'Imported match',
        );
      if (aoe2) {
        const civs = new Map(row.civs.map((c) => [c.userId, c.selection]));
        for (const r of this.sql
          .exec<{ user_id: string }>(
            "SELECT user_id FROM played_selections WHERE match_id=? AND provenance LIKE 'imported:%'",
            id,
          )
          .toArray())
          if (!civs.has(r.user_id) || !profileOf(r.user_id))
            this.sql.exec(
              'DELETE FROM played_selections WHERE match_id=? AND user_id=?',
              id,
              r.user_id,
            );
        for (const [user, selection] of civs) {
          const external = profileOf(user);
          if (!external) {
            add('unattributedCivPicks');
            continue;
          }
          this.sql.exec(
            "INSERT INTO played_selections VALUES(?,?,?,'aoe2',?,?,?,?,?,?) ON CONFLICT(match_id,user_id) DO UPDATE SET provider=excluded.provider,external_id=excluded.external_id,selection=excluded.selection,side=excluded.side,provenance=excluded.provenance,source=excluded.source,at=excluded.at WHERE played_selections.provenance LIKE 'imported:%'",
            id,
            plan.gameId,
            user,
            external,
            selection,
            teams[0].some((p) => p.id === user) ? 0 : 1,
            `imported:${sourceLabel}`,
            sourceLabel,
            row.at,
          );
          add('civPicks');
        }
      }
      this.track(plan, 'match', row.sourceId, id, session, m.version, {
        aoe2MatchIds: row.refs.aoe2MatchIds,
        map: row.refs.map,
        launchedAt: row.refs.launchedAt,
        scores: row.refs.scores,
      });
      add(existing ? 'replacedMatches' : 'createdMatches');
      counts.ratingChanges = (counts.ratingChanges ?? 0) + row.changes.length;
    }
    this.lastRanked(plan.gameId, affected);
    return counts;
  }
  private applyAdjustments(
    { id: session, actor }: SessionRow,
    plan: SessionPlan,
    prefix: string,
    rows: Extract<LegacyChunk, { kind: 'adjustments' }>['rows'],
    matches: (string | null)[],
  ): Counts {
    const erased = erasedPlayers(this.ctx.storage);
    let skipped = 0;
    for (const [i, row] of rows.entries()) {
      if (erased(row.userId)) {
        skipped++;
        continue;
      }
      const match =
        matches[i] && this.sql.exec('SELECT 1 FROM matches WHERE id=?', matches[i]).toArray().length
          ? matches[i]
          : null;
      this.upsertChange(
        plan,
        session,
        prefix + row.sourceId,
        row.sourceId,
        row,
        match,
        actor,
        'Imported rating change',
      );
    }
    return {
      ratingChanges: rows.length - skipped,
      ...(skipped ? { erasedRatingChanges: skipped } : {}),
    };
  }
  /** Sets final ratings, adds profile links and removes what the old bot no longer has. */
  commit(guild: string, id: string, actor: string): LegacySummary & { alreadyImported: boolean } {
    const { session, plan } = this.open(id);
    if (session.status === 'committed')
      return { ...(JSON.parse(session.summary!) as LegacySummary), alreadyImported: true };
    const received = this.received(id);
    const missing = plan.chunks.filter((c) => !received.some((r) => r.seq === c.seq)).length;
    if (missing)
      throw new PlayError(
        `${missing} of ${plan.chunks.length} parts have not arrived. Continue the import to send them.`,
      );
    const s = this.read(guild).settings;
    const queue = s.queues.find((q) => q.gameId === plan.gameId);
    if (!queue) throw new PlayError('Add a queue for this game before importing.');
    const players = this.sql
      .exec<{ payload: string }>(
        "SELECT payload FROM legacy_import_staged WHERE session_id=? AND kind='player'",
        id,
      )
      .toArray()
      .map((r) => JSON.parse(r.payload) as LegacyPlayer)
      // Deleted after this session started: the deletion rewrote the staged row's ID.
      .filter((p) => discordId(p.id) && !erasedPlayers(this.ctx.storage)(p.id));
    const busy = players.filter(
      (p) =>
        p.rating !== null &&
        this.sql.exec('SELECT 1 FROM active_players WHERE user_id=?', p.id).toArray().length,
    ).length;
    if (busy)
      throw new PlayError(
        `${busy} imported players are in an active match. Finish or cancel those matches, then continue the import.`,
      );
    const links = this.sql
      .exec<{ payload: string }>(
        "SELECT payload FROM legacy_import_staged WHERE session_id=? AND kind='link'",
        id,
      )
      .toArray()
      .map((r) => JSON.parse(r.payload) as LegacyLink)
      .filter((l) => discordId(l.userId) && !erasedPlayers(this.ctx.storage)(l.userId));
    const aoe2 = this.isAoE2(s, plan.gameId);
    const adapter = gameAdapter('aoe2')!,
      catalog = gameCapabilities('aoe2')!;
    return this.ctx.storage.transactionSync(() => {
      const counts: Counts = {};
      const add = (key: string, n = 1) => (counts[key] = (counts[key] ?? 0) + n);
      for (const r of received) for (const [key, n] of Object.entries(r.counts)) add(key, n);
      add('chunks', received.length);
      this.sql.exec(
        'INSERT OR IGNORE INTO rating_engines VALUES(?,?)',
        plan.gameId,
        queue.ratingEngine,
      );
      for (const p of players) {
        if (p.rating === null) {
          add('unratedPlayers');
          continue;
        }
        const next: Player = {
          id: p.id,
          name: p.name,
          rating: p.rating,
          deviation: p.deviation ?? policy(queue).deviation,
          wins: p.wins,
          losses: p.losses,
          draws: p.draws,
          streak: p.streak,
        };
        const prior = this.sql
          .exec<{ config: string }>(
            'SELECT config FROM profiles WHERE game_id=? AND user_id=?',
            plan.gameId,
            p.id,
          )
          .toArray()[0]?.config;
        if (prior !== JSON.stringify(next)) {
          this.sql.exec(
            'INSERT INTO profiles VALUES(?,?,?) ON CONFLICT(game_id,user_id) DO UPDATE SET config=excluded.config',
            plan.gameId,
            p.id,
            JSON.stringify(next),
          );
          add(prior ? 'updatedPlayers' : 'createdPlayers');
          // Rank roles and nicknames follow the imported rating through the usual job queue.
          this.records.changed(plan.gameId, p.id);
        } else add('unchangedPlayers');
        const played = this.sql
          .exec<{ at: number | null }>(
            "SELECT MAX(at) AS at FROM participants WHERE game_id=? AND user_id=? AND state='finished'",
            plan.gameId,
            p.id,
          )
          .one().at;
        this.sql.exec(
          'INSERT INTO player_meta VALUES(?,?,?,?,?) ON CONFLICT(game_id,user_id) DO UPDATE SET hidden=excluded.hidden,last_ranked=excluded.last_ranked,source=excluded.source',
          plan.gameId,
          p.id,
          p.hidden ? 1 : 0,
          Math.max(p.lastRankedAt ?? 0, played ?? 0) || null,
          `${sourceLabel}:${plan.source.split(':')[1]}`,
        );
        this.track(plan, 'player', p.id, p.id, id);
      }
      if (aoe2)
        for (const link of links) {
          const outcome = this.linkOutcome(plan.gameId, link);
          add(outcome);
          if (outcome !== 'newLinks') continue;
          this.sql.exec(
            'INSERT INTO profile_refs VALUES(?,?,?,?,?,?,?) ON CONFLICT(game_id,provider,external_id) DO UPDATE SET user_id=excluded.user_id,url=excluded.url,provenance=excluded.provenance,at=excluded.at',
            plan.gameId,
            'aoe2',
            link.profileId,
            link.userId,
            adapter.profileUrl(link.profileId),
            `imported:${sourceLabel}:${link.confidence}`,
            link.boundAt ?? Date.now(),
          );
          // Declared, never ownership-verified: the old bot had no proof of account ownership.
          this.sql.exec(
            "INSERT INTO profile_claims VALUES(?,'aoe2',?,?,?,?,'declared',NULL,NULL,NULL) ON CONFLICT(game_id,provider,external_id) DO UPDATE SET user_id=excluded.user_id,edition=excluded.edition,namespace=excluded.namespace,trust=excluded.trust,verified_by=NULL,verified_at=NULL,platform_id=NULL",
            plan.gameId,
            link.profileId,
            link.userId,
            catalog.manifest.edition,
            catalog.manifest.accountNamespace,
          );
          this.track(plan, 'link', link.userId, link.profileId, id);
        }
      // Anything an earlier import brought in that this export no longer has was undone there.
      const kept = new Set<string>();
      const affected = new Set<string>();
      for (const row of this.sql
        .exec<{ source_key: string; local_id: string; version: number }>(
          "SELECT source_key,local_id,version FROM legacy_import_rows WHERE game_id=? AND source=? AND kind='match' AND session_id<>?",
          plan.gameId,
          plan.source,
          id,
        )
        .toArray()) {
        const m = this.sql
          .exec<{ config: string }>('SELECT config FROM matches WHERE id=?', row.local_id)
          .toArray()[0];
        if (m && (JSON.parse(m.config) as Match).version !== row.version) {
          kept.add(row.local_id);
          add('keptMatches');
          continue;
        }
        for (const r of this.sql
          .exec<{ user_id: string }>(
            'SELECT user_id FROM participants WHERE match_id=?',
            row.local_id,
          )
          .toArray())
          affected.add(r.user_id);
        this.sql.exec('DELETE FROM participants WHERE match_id=?', row.local_id);
        this.sql.exec(
          "DELETE FROM played_selections WHERE match_id=? AND provenance LIKE 'imported:%'",
          row.local_id,
        );
        this.sql.exec('DELETE FROM matches WHERE id=?', row.local_id);
        this.sql.exec(
          "DELETE FROM legacy_import_rows WHERE game_id=? AND source=? AND kind='match' AND source_key=?",
          plan.gameId,
          plan.source,
          row.source_key,
        );
        if (m) add('removedMatches');
      }
      for (const row of this.sql
        .exec<{
          source_key: string;
          local_id: string;
          match_id: string | null;
          present: string | null;
        }>(
          "SELECT r.source_key,r.local_id,c.match_id,c.id AS present FROM legacy_import_rows r LEFT JOIN rating_changes c ON c.id=r.local_id WHERE r.game_id=? AND r.source=? AND r.kind='change' AND r.session_id<>?",
          plan.gameId,
          plan.source,
          id,
        )
        .toArray()) {
        if (row.match_id && kept.has(row.match_id)) continue;
        this.sql.exec('DELETE FROM rating_details WHERE change_id=?', row.local_id);
        this.sql.exec('DELETE FROM rating_changes WHERE id=?', row.local_id);
        this.sql.exec(
          "DELETE FROM legacy_import_rows WHERE game_id=? AND source=? AND kind='change' AND source_key=?",
          plan.gameId,
          plan.source,
          row.source_key,
        );
        if (row.present) add('removedChanges');
      }
      this.lastRanked(plan.gameId, affected);
      for (const p of players)
        if (p.lastRankedAt && affected.has(p.id))
          this.sql.exec(
            'UPDATE player_meta SET last_ranked=MAX(COALESCE(last_ranked,0),?) WHERE game_id=? AND user_id=?',
            p.lastRankedAt,
            plan.gameId,
            p.id,
          );
      const warnings = [
        counts.keptMatches
          ? `${counts.keptMatches} imported matches were corrected here and kept as corrected.`
          : '',
        counts.linkConflicts
          ? `${counts.linkConflicts} profile links were skipped because the profile belongs to someone else here.`
          : '',
        counts.unattributedCivPicks
          ? `${counts.unattributedCivPicks} civilization picks belong to players without an AoE2 profile link. They count once the player links that profile and the import runs again.`
          : '',
      ].filter(Boolean);
      const summary: LegacySummary = { sessionId: id, source: plan.source, counts, warnings };
      this.sql.exec(
        'INSERT OR REPLACE INTO imports VALUES(?,?,?,?,?)',
        id,
        plan.source,
        Date.now(),
        actor,
        JSON.stringify({ ok: true, errors: [], warnings, counts, mode: 'legacy-batched' }),
      );
      this.sql.exec(
        'INSERT INTO record_audit VALUES(?,?,?,?,?,?,?)',
        crypto.randomUUID(),
        plan.gameId,
        null,
        'legacy_import',
        actor,
        Date.now(),
        JSON.stringify({ session: id, source: plan.source, digest: plan.digest, counts }),
      );
      this.sql.exec(
        "UPDATE legacy_import_sessions SET status='committed',summary=?,updated_at=? WHERE id=?",
        JSON.stringify(summary),
        Date.now(),
        id,
      );
      // Staged players and links are copies of the file; only the receipts' summary is kept.
      this.sql.exec('DELETE FROM legacy_import_staged WHERE session_id=?', id);
      this.bump();
      return { ...summary, alreadyImported: false };
    });
  }
}
