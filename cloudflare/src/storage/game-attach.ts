import type { Settings } from '../domain/config';
import type { Match } from '../domain/play';
import { validObservation } from '../domain/lobby';
import {
  attachedGame,
  correlate,
  gameComplete,
  type AttachedGame,
  type RosterAccount,
} from '../domain/game-correlation';
import type {
  ConnectorOperation,
  GameAdapter,
  LobbyObservation,
  ProviderFailure,
  ProviderResult,
} from '../games/types';
import { forgetAttachedSelections, recordAttachedSelections } from './game-records';
import { chooseReplay, downloadReplay, replayKey, replayRetryMs } from './replay-storage';

/** Lookups after a match starts playing; the first minute rarely has a started game. */
export const liveOffsets = [1, 4, 8, 12, 16].map((minutes) => minutes * 60000);
/** Lookups after the result is reported, while the provider publishes the finished game. */
export const reportedOffsets = [2, 8, 20].map((minutes) => minutes * 60000);
export const sweepWindowMs = 7 * 86400000;
/** Matches looked up per sweep batch and per daily pass. Each lookup is at most two reads. */
export const sweepBatch = 4;
export const sweepPassLimit = 24;
const sweepContinueMs = 10 * 60000;
const sweepIntervalMs = 86400000;
const jobsPerPoll = 4;
const startSlackMs = 120000;
type Failure = { status: ProviderFailure; retryAfterMs?: number };
type SweepState = {
  startedAt: number;
  created: number;
  id: string;
  looked: number;
  needed: number;
};

interface AttachHooks {
  match(id: string): Match;
  save(match: Match): void;
  audit(action: string, actor: string, details: unknown, match: Match): void;
  replays?(): R2Bucket | undefined;
}
interface AttachContext {
  settings(): Settings;
  enabled(match: Match): GameAdapter | undefined;
  availability(match: Match, operation: ConnectorOperation): string;
}

/**
 * Game-agnostic automatic attachment. A bot match is correlated with the provider game its linked
 * players are playing or just played (rule: src/domain/game-correlation.ts), using only adapters
 * that implement `playerGames`. Work runs on the community alarm through `deadlines` rows:
 * `game:<match>` (live and post-report lookups), `game-sweep` (daily retry of the last 7 days)
 * and `replay:<match>` (optional replay archive). Network reads happen outside transactions;
 * every write rechecks the saved match. Results, ratings and predictions are never touched.
 */
export class GameAttacher {
  constructor(
    private ctx: DurableObjectState,
    private hooks: AttachHooks,
    private context: AttachContext,
  ) {}
  private get sql() {
    return this.ctx.storage.sql;
  }
  private adapterFor(m: Match) {
    const adapter = this.context.enabled(m);
    return adapter?.playerGames && this.context.availability(m, 'historyLookup') === 'available'
      ? adapter
      : undefined;
  }
  /** Declared accounts per roster player. Inferred suggestions never count as links. */
  private roster(m: Match, adapter: GameAdapter) {
    const manifest = adapter.manifest;
    const provenance = new Map<string, string>();
    const roster: RosterAccount[] = m.teams.flatMap((team, side) =>
      team.map((p) => {
        const refs = this.sql
          .exec<{
            external_id: string;
            provenance: string;
            edition: string | null;
            namespace: string | null;
          }>(
            'SELECT r.external_id,r.provenance,c.edition,c.namespace FROM profile_refs r LEFT JOIN profile_claims c ON c.game_id=r.game_id AND c.provider=r.provider AND c.external_id=r.external_id AND c.user_id=r.user_id WHERE r.game_id=? AND r.provider=? AND r.user_id=? ORDER BY r.external_id',
            m.queue.gameId,
            adapter.profileProvider,
            p.id,
          )
          .toArray()
          .filter(
            (r) =>
              !r.provenance.startsWith('inferred:') &&
              ((r.edition === manifest.edition && r.namespace === manifest.accountNamespace) ||
                (manifest.id === 'aoe2' && r.edition === null && r.namespace === null)),
          );
        for (const r of refs) provenance.set(`${p.id}:${r.external_id}`, r.provenance);
        return { userId: p.id, side: side as 0 | 1, profileIds: refs.map((r) => r.external_id) };
      }),
    );
    return { roster, provenance };
  }
  private phase(m: Match): { base: number; offsets: number[] } | null {
    if (m.state === 'playing') return { base: m.playingAt ?? m.createdAt, offsets: liveOffsets };
    if (m.state === 'finished' && m.closedAt) return { base: m.closedAt, offsets: reportedOffsets };
    return null;
  }
  private settled(m: Match) {
    return m.state === 'playing' ? !!m.game : gameComplete(m.game);
  }
  /** Schedule the next fixed lookup after `now`, delayed by any provider Retry-After. */
  private arm(
    m: Match,
    force: boolean,
    retryAfterMs = 0,
    adapter: GameAdapter | undefined = this.adapterFor(m),
    now = Date.now(),
  ) {
    const key = `game:${m.id}`;
    const phase = adapter && !this.settled(m) ? this.phase(m) : null;
    const offset = phase?.offsets.find((o) => phase.base + o > now);
    if (!phase || offset === undefined) {
      this.sql.exec('DELETE FROM deadlines WHERE key=?', key);
      return;
    }
    this.sql.exec(
      `INSERT OR ${force ? 'REPLACE' : 'IGNORE'} INTO deadlines VALUES(?,?,?,?)`,
      key,
      'game',
      m.id,
      Math.max(phase.base + offset, now + retryAfterMs),
    );
  }
  private saveReplays(m: Match) {
    return !!this.context.settings().games.find((g) => g.id === m.queue.gameId)?.connector
      ?.saveReplays;
  }
  private replayWanted(m: Match) {
    const game = m.game;
    return (
      m.state === 'finished' &&
      !m.test &&
      !!game?.finishedAt &&
      !game.replayFile &&
      this.saveReplays(m) &&
      !!this.hooks.replays?.() &&
      this.context.availability(m, 'replayReferences') === 'available' &&
      !!chooseReplay(game.replays, [])
    );
  }
  /** Called with every match save (through LobbyStore.sync), before the match row is written. */
  sync(m: Match) {
    if (m.game && m.game.rosterVersion !== (m.rosterVersion ?? 0)) {
      // A substitution changes who should be in the game: drop it and look again.
      forgetAttachedSelections(this.sql, m.id);
      delete m.game;
    }
    const adapter = this.adapterFor(m);
    // Nothing was ever scheduled for a game without the capability; a stale job removes itself.
    if (!adapter && !m.game) return;
    this.arm(m, false, 0, adapter);
    if (adapter && m.state === 'finished' && !gameComplete(m.game))
      this.sql.exec(
        'INSERT OR IGNORE INTO deadlines VALUES(?,?,?,?)',
        'game-sweep',
        'game_sweep',
        'sweep',
        Date.now() + sweepIntervalMs,
      );
    if (this.replayWanted(m))
      this.sql.exec(
        'INSERT OR IGNORE INTO deadlines VALUES(?,?,?,?)',
        `replay:${m.id}`,
        'replay',
        m.id,
        Date.now() + 60000,
      );
    else this.sql.exec('DELETE FROM deadlines WHERE key=?', `replay:${m.id}`);
  }
  async poll(guild: string) {
    const due = this.sql
      .exec<{ match_id: string }>(
        "SELECT match_id FROM deadlines WHERE kind='game' AND due<=? ORDER BY due LIMIT ?",
        Date.now(),
        jobsPerPoll,
      )
      .toArray();
    for (const { match_id } of due) {
      const leased = this.ctx.storage.transactionSync(() => {
        const job = this.sql
          .exec<{ due: number }>('SELECT due FROM deadlines WHERE key=?', `game:${match_id}`)
          .toArray()[0];
        if (!job || job.due > Date.now()) return false;
        // Durable lease: a crash mid-lookup retries later instead of looping.
        this.sql.exec(
          'UPDATE deadlines SET due=? WHERE key=?',
          Date.now() + 120000,
          `game:${match_id}`,
        );
        return true;
      });
      if (!leased) continue;
      const failure = await this.lookup(match_id);
      this.ctx.storage.transactionSync(() => {
        let m: Match;
        try {
          m = this.hooks.match(match_id);
        } catch {
          this.sql.exec('DELETE FROM deadlines WHERE key=?', `game:${match_id}`);
          return;
        }
        this.arm(m, true, failure?.retryAfterMs ?? 0);
      });
      if (failure?.status === 'throttled') break;
    }
    await this.sweep();
    await this.archive(guild);
  }
  /**
   * One correlation attempt: at most two `playerGames` reads (a linked player from each side when
   * possible) plus one native match read to finish an already attached game. Returns the provider
   * failure that should delay the next attempt, if any.
   */
  async lookup(matchId: string): Promise<Failure | undefined> {
    const plan = this.ctx.storage.transactionSync(() => {
      let m: Match;
      try {
        m = this.hooks.match(matchId);
      } catch {
        return;
      }
      const adapter = this.adapterFor(m);
      if (!adapter || (m.state !== 'playing' && m.state !== 'finished')) return;
      const { roster } = this.roster(m, adapter);
      const linked = roster.filter((p) => p.profileIds.length);
      if (linked.length < 2) return;
      const ordered = [
        ...linked.filter((p) => p.side === 0).slice(0, 1),
        ...linked.filter((p) => p.side === 1).slice(0, 1),
        ...linked,
      ];
      const queries = [...new Set(ordered.map((p) => p.profileIds[0]))].slice(0, 2);
      return { m, adapter, queries };
    });
    if (!plan) return;
    const { m: before, adapter, queries } = plan;
    const candidates: LobbyObservation[] = [];
    let failure: Failure | undefined;
    for (const profileId of queries) {
      let result: ProviderResult<LobbyObservation[]>;
      try {
        result = await adapter.playerGames!(profileId);
      } catch {
        result = { status: 'unavailable' };
      }
      if (result.status === 'ok') {
        // The same normalized-evidence check as lobby observations; a bad game is just skipped.
        candidates.push(
          ...result.value.slice(0, 100).filter((o) => validObservation(o, Date.now())),
        );
        if (this.fit(before, adapter, candidates)) break;
      } else {
        failure = {
          status: result.status,
          retryAfterMs: Math.max(failure?.retryAfterMs ?? 0, result.retryAfterMs ?? 0),
        };
        if (result.status === 'throttled') return failure;
      }
    }
    const attached = before.game?.adapterId === adapter.id ? before.game.nativeId : undefined;
    if (
      attached &&
      adapter.match &&
      before.state === 'finished' &&
      !candidates.some((o) => (o.nativeMatchId ?? o.externalId) === attached && o.finishedAt)
    ) {
      try {
        const result = await adapter.match(attached);
        if (result.status === 'ok') {
          if (validObservation(result.value, Date.now())) candidates.push(result.value);
        } else if (result.status !== 'not_found')
          failure = { status: result.status, retryAfterMs: result.retryAfterMs };
      } catch {
        failure = { status: 'unavailable' };
      }
    }
    this.ctx.storage.transactionSync(() => {
      let m: Match;
      try {
        m = this.hooks.match(matchId);
      } catch {
        return;
      }
      if (
        (m.rosterVersion ?? 0) !== (before.rosterVersion ?? 0) ||
        this.adapterFor(m)?.id !== adapter.id ||
        (m.state !== 'playing' && m.state !== 'finished')
      )
        return;
      const lobby = m.lobby?.observation;
      if (
        lobby?.startedAt &&
        m.lobby &&
        !['unlinked', 'invalidated'].includes(m.lobby.state) &&
        (m.lobby.rosterVerified || m.lobby.confirmedBy)
      )
        candidates.push(lobby);
      this.attach(m, adapter, candidates);
    });
    return failure;
  }
  private window(m: Match) {
    return {
      from: m.createdAt - startSlackMs,
      to: m.state === 'finished' && m.closedAt ? m.closedAt : Date.now(),
    };
  }
  /** Native IDs on any other live or recorded match of this game, within a day of the start. */
  private claimed(m: Match) {
    return (o: LobbyObservation) => {
      const id = o.nativeMatchId ?? o.externalId;
      return !!this.sql
        .exec(
          `SELECT 1 FROM matches WHERE game_id=? AND id!=? AND state IN ('check_in','playing','finished','undone') AND created_at BETWEEN ? AND ? AND (json_extract(config,'$.game.nativeId')=? OR json_extract(config,'$.lobby.observation.nativeMatchId')=? OR (json_extract(config,'$.lobby.externalId')=? AND json_extract(config,'$.lobby.state') IN ('pending','observed','unavailable','stopped'))) LIMIT 1`,
          m.queue.gameId,
          m.id,
          o.startedAt! - 2 * 86400000,
          o.startedAt! + 86400000,
          id,
          id,
          o.nativeLobbyId ?? id,
        )
        .toArray().length;
    };
  }
  private candidatesFor(m: Match, candidates: LobbyObservation[]) {
    const pinned = m.lobby;
    // An explicitly attached lobby wins over history: only its own game can be attached.
    return pinned &&
      !pinned.automatic &&
      ['pending', 'observed', 'unavailable'].includes(pinned.state)
      ? candidates.filter(
          (o) => (o.nativeLobbyId ?? o.nativeMatchId ?? o.externalId) === pinned.externalId,
        )
      : candidates;
  }
  /** Declared by someone in this community who is not on the roster (a different group). */
  private outsider(m: Match, adapter: GameAdapter) {
    const roster = new Set(m.roster.map((p) => p.id));
    const seen = new Map<string, boolean>();
    return (profileId: string) => {
      if (!seen.has(profileId))
        seen.set(
          profileId,
          this.sql
            .exec<{ user_id: string; provenance: string }>(
              'SELECT user_id,provenance FROM profile_refs WHERE game_id=? AND provider=? AND external_id=?',
              m.queue.gameId,
              adapter.profileProvider,
              profileId,
            )
            .toArray()
            .some((r) => !roster.has(r.user_id) && !r.provenance.startsWith('inferred:')),
        );
      return seen.get(profileId)!;
    };
  }
  private input(m: Match, adapter: GameAdapter, roster: RosterAccount[]) {
    return {
      roster,
      ...this.window(m),
      claimed: this.claimed(m),
      outsider: this.outsider(m, adapter),
    };
  }
  private fit(m: Match, adapter: GameAdapter, candidates: LobbyObservation[]) {
    return correlate(
      this.candidatesFor(m, candidates),
      this.input(m, adapter, this.roster(m, adapter).roster),
    );
  }
  private attach(m: Match, adapter: GameAdapter, candidates: LobbyObservation[]) {
    const { roster, provenance } = this.roster(m, adapter);
    const found = correlate(this.candidatesFor(m, candidates), this.input(m, adapter, roster));
    if (!found) return;
    const previous = m.game;
    const id = found.observation.nativeMatchId ?? found.observation.externalId;
    // Never trade an attached game for an earlier one (for example, an older history page).
    if (previous && previous.nativeId !== id && previous.startedAt > found.observation.startedAt!)
      return;
    const game = attachedGame(found, adapter.id, m.rosterVersion ?? 0, previous);
    const comparable = (g?: AttachedGame) => g && JSON.stringify({ ...g, updatedAt: 0 });
    if (comparable(previous) === comparable(game)) return;
    if (previous && previous.nativeId !== game.nativeId) forgetAttachedSelections(this.sql, m.id);
    m.game = game;
    recordAttachedSelections(this.sql, m, adapter.profileProvider, game, (userId, profileId) =>
      provenance.get(`${userId}:${profileId}`),
    );
    if (previous?.nativeId !== game.nativeId)
      this.hooks.audit(
        'game_attached',
        'connector',
        { adapterId: adapter.id, nativeId: game.nativeId, linked: game.linked },
        m,
      );
    this.hooks.save(m);
  }
  /**
   * Daily safety net: finished matches from the last seven days that still lack a finished game,
   * a linked player's civilization or replay status. A pass walks matches newest first in batches
   * of `sweepBatch` lookups ten minutes apart, at most `sweepPassLimit` lookups a day.
   */
  async sweep(now = Date.now()) {
    const job = this.sql
      .exec("SELECT 1 FROM deadlines WHERE key='game-sweep' AND due<=?", now)
      .toArray()[0];
    if (!job) return;
    const kv = this.ctx.storage.kv;
    const state = kv.get<SweepState>('gameSweep') ?? {
      startedAt: now,
      created: Number.MAX_SAFE_INTEGER,
      id: '',
      looked: 0,
      needed: 0,
    };
    this.sql.exec("UPDATE deadlines SET due=? WHERE key='game-sweep'", now + sweepContinueMs);
    const rows = this.sql
      .exec<{ id: string; created_at: number; config: string }>(
        "SELECT id,created_at,config FROM matches WHERE state='finished' AND created_at>=? AND (created_at<? OR (created_at=? AND id<?)) ORDER BY created_at DESC,id DESC LIMIT 50",
        now - sweepWindowMs - 86400000,
        state.created,
        state.created,
        state.id,
      )
      .toArray();
    let looked = 0,
      more = rows.length === 50;
    for (const row of rows) {
      if (looked >= sweepBatch || state.looked >= sweepPassLimit) {
        more = state.looked < sweepPassLimit;
        break;
      }
      state.created = row.created_at;
      state.id = row.id;
      const m = JSON.parse(row.config) as Match;
      const adapter = this.adapterFor(m);
      if (!adapter || !m.closedAt || m.closedAt < now - sweepWindowMs || gameComplete(m.game))
        continue;
      // Post-report lookups still own a recent match; links added later can still fill an
      // unlinked one. Either way it keeps the sweep armed without a request now.
      if (
        m.closedAt + reportedOffsets.at(-1)! > now ||
        this.roster(m, adapter).roster.filter((p) => p.profileIds.length).length < 2
      ) {
        state.needed++;
        continue;
      }
      looked++;
      state.looked++;
      const failure = await this.lookup(m.id);
      try {
        if (!gameComplete(this.hooks.match(m.id).game)) state.needed++;
      } catch {}
      if (failure?.status === 'throttled') {
        more = true;
        break;
      }
    }
    if (more) {
      kv.put('gameSweep', state);
      return;
    }
    kv.delete('gameSweep');
    if (state.needed)
      this.sql.exec(
        "UPDATE deadlines SET due=? WHERE key='game-sweep'",
        Math.max(state.startedAt + sweepIntervalMs, now + 3600000),
      );
    else this.sql.exec("DELETE FROM deadlines WHERE key='game-sweep'");
  }
  /** One bounded replay download per alarm, behind the per-game "Save replay files" setting. */
  private async archive(guild: string) {
    const job = this.sql
      .exec<{ match_id: string }>(
        "SELECT match_id FROM deadlines WHERE kind='replay' AND due<=? ORDER BY due LIMIT 1",
        Date.now(),
      )
      .toArray()[0];
    if (!job) return;
    const bucket = this.hooks.replays?.();
    const plan = this.ctx.storage.transactionSync(() => {
      let m: Match;
      try {
        m = this.hooks.match(job.match_id);
      } catch {
        this.sql.exec('DELETE FROM deadlines WHERE key=?', `replay:${job.match_id}`);
        return;
      }
      const reference = m.game
        ? chooseReplay(
            m.game.replays,
            m.game.players.filter((p) => p.userId).map((p) => p.profileId),
          )
        : undefined;
      if (!bucket || !this.replayWanted(m) || !reference) {
        this.sql.exec('DELETE FROM deadlines WHERE key=?', `replay:${m.id}`);
        return;
      }
      this.sql.exec(
        'UPDATE deadlines SET due=? WHERE key=?',
        Date.now() + 300000,
        `replay:${m.id}`,
      );
      return {
        nativeId: m.game!.nativeId,
        reference,
        key: replayKey(guild, m.id, m.game!.adapterId, m.game!.nativeId, reference.perspectiveId),
      };
    });
    if (!plan || !bucket) return;
    let result = await downloadReplay(plan.reference.sourceUrl!);
    if (result.status === 'ok')
      try {
        await bucket.put(plan.key, result.value.bytes, {
          httpMetadata: { contentType: result.value.contentType },
          customMetadata: {
            matchId: job.match_id,
            nativeId: plan.nativeId,
            perspectiveId: plan.reference.perspectiveId ?? '',
          },
        });
      } catch {
        result = { status: 'unavailable' };
      }
    this.ctx.storage.transactionSync(() => {
      const kv = this.ctx.storage.kv;
      const attemptsKey = `replayAttempts:${job.match_id}`;
      let m: Match;
      try {
        m = this.hooks.match(job.match_id);
      } catch {
        kv.delete(attemptsKey);
        return;
      }
      if (m.game?.nativeId !== plan.nativeId || m.game.replayFile) return;
      if (result.status === 'ok') {
        kv.delete(attemptsKey);
        m.game.replayFile = {
          state: 'stored',
          key: plan.key,
          bytes: result.value.bytes.byteLength,
          ...(plan.reference.perspectiveId ? { perspectiveId: plan.reference.perspectiveId } : {}),
          storedAt: Date.now(),
        };
        this.hooks.audit(
          'replay_stored',
          'connector',
          { nativeId: plan.nativeId, bytes: result.value.bytes.byteLength },
          m,
        );
        this.hooks.save(m);
        return;
      }
      const attempts = (kv.get<number>(attemptsKey) ?? 0) + 1;
      if (attempts > replayRetryMs.length) {
        kv.delete(attemptsKey);
        m.game.replayFile = { state: 'failed', reason: result.status };
        this.hooks.save(m);
        return;
      }
      kv.put(attemptsKey, attempts);
      this.sql.exec(
        'UPDATE deadlines SET due=? WHERE key=?',
        Date.now() + Math.max(replayRetryMs[attempts - 1], result.retryAfterMs ?? 0),
        `replay:${m.id}`,
      );
    });
  }
}
