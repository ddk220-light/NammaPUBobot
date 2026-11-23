import { publicPages } from './routes/public-pages';
import { capabilities, type DiscordSetup } from './domain/setup';
import { buildInfo } from './build-info';
import { lobbyEventSchema } from './domain/lobby';
import { Hono, type Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { z } from 'zod';
import type { Env, Session } from './env';
import { catalog, saveSchema, snowflake } from './domain/config';
import {
  canManage,
  channels,
  guildSetup,
  discord,
  userGuilds,
  DiscordFailure,
  botInviteUrls,
  BOT_PERMISSIONS,
  BOT_SCOPES,
} from './discord/client';
import { page, htmlEscape } from './public-site';
import { interactions } from './discord/interactions';
import { PlayError, actionSchema, type Action } from './domain/play';
import { memberIds, resolveMember } from './discord/members';
import { importSchema, recordActionSchema, recordPolicy } from './domain/records';
import { economyImportSchema } from './domain/economy-import';
import { LEGACY_LIMITS, legacyChunkSchema, legacyPlanSchema } from './domain/legacy-import';
import { privilegedRankPermissions } from './domain/rank-roles';
import type { FieldIssue } from './domain/errors';
import { GameAccountError } from './auth/game-accounts';
import { gameAccountRoutes } from './routes/game-accounts';
import { runtimeAdapter, connectorAvailability } from './games/runtime';
import { touchCommunity } from './storage/community-index';
export { PublicDirectory } from './storage/public-directory';
export { ProviderCoordinator } from './storage/provider-coordinator';
export { AoE2LobbyFeed } from './storage/aoe2-lobby-feed';
export { Community } from './storage/community';
import { EXPORT_PAGE_ROWS, type Community } from './storage/community';
export { AuthStore } from './storage/auth';
export { DiscordGate } from './storage/discord-gate';
export { VoicePresence } from './storage/voice-presence';

type SignedIn = { id: string; session: Session };
type App = {
  Bindings: Env;
  Variables: {
    requestId: string;
    session: Session;
    sessionId: string;
    signedIn?: Promise<SignedIn | null>;
  };
};
const app = new Hono<App>();
class Problem extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public issues: FieldIssue[] = [],
  ) {
    super(message);
  }
}
function origin(env: Env) {
  try {
    const url = new URL(env.APP_ORIGIN);
    if (
      url.origin !== env.APP_ORIGIN ||
      (url.protocol !== 'https:' &&
        !(
          url.protocol === 'http:' &&
          env.APP_ENV === 'local' &&
          ['localhost', '127.0.0.1'].includes(url.hostname)
        ))
    )
      throw new Error();
    return url.origin;
  } catch {
    throw new Problem(
      503,
      'setup_incomplete',
      'The operator must configure this deployment’s public URL.',
    );
  }
}
const secure = (env: Env) => env.APP_ENV !== 'local';
const sessionCookie = (env: Env) => (secure(env) ? '__Host-cg-session' : 'cg-session');
const tokenId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
const isTokenId = (s: string | undefined): s is string => !!s && /^[a-f0-9]{64}$/.test(s);

function sessionFor(c: Context<App>): Promise<SignedIn | null> {
  let signedIn = c.get('signedIn');
  if (!signedIn) {
    const id = getCookie(c, sessionCookie(c.env));
    signedIn = isTokenId(id)
      ? c.env.AUTH.getByName(`session:${id}`)
          .session()
          .then((session) => (session ? { id, session } : null))
      : Promise.resolve(null);
    c.set('signedIn', signedIn);
  }
  return signedIn;
}

// Long enough to serve one page load's reads, short enough that a lost permission stops reads soon.
// Changes always re-ask Discord.
const guildCacheMs = 30000;
async function sessionGuilds(c: Context<App>, { id, session }: SignedIn, live = false) {
  const store = c.env.AUTH.getByName(`session:${id}`);
  const cached = live ? null : await store.cachedGuilds(guildCacheMs);
  if (cached) return cached;
  try {
    const guilds = (await userGuilds(session.accessToken)).map(
      ({ id, name, icon, owner, permissions }) => ({ id, name, icon, owner, permissions }),
    );
    await store.cacheGuilds(guilds);
    return guilds;
  } catch (error) {
    if (!(error instanceof DiscordFailure) || error.status !== 401) throw error;
    // Discord no longer accepts this grant: end the session instead of failing every request.
    await store.remove();
    deleteCookie(c, sessionCookie(c.env), { path: '/', secure: secure(c.env) });
    throw new Problem(401, 'sign_in_required', 'Your Discord sign-in expired. Sign in again.');
  }
}

// Each tier's request budget lives in wrangler.jsonc `ratelimits`, identical in every environment.
const rateLimitPeriod = 60;
const rateLimiters = {
  auth: 'AUTH_RATE_LIMITER',
  public: 'PUBLIC_RATE_LIMITER',
  api: 'API_RATE_LIMITER',
  write: 'API_WRITE_RATE_LIMITER',
  import: 'IMPORT_RATE_LIMITER',
} as const;
async function overLimit(c: Context<App>, tier: keyof typeof rateLimiters, key?: string) {
  const limiter = c.env[rateLimiters[tier]];
  // Cloudflare's edge always supplies the client address; only local test requests lack it.
  if (!limiter || !key) return false;
  try {
    return !(await limiter.limit({ key })).success;
  } catch {
    // An abuse control, not an authorization: a limiter outage must not take sign-in down.
    console.error(
      JSON.stringify({ requestId: c.get('requestId'), code: 'rate_limiter_unavailable', tier }),
    );
    return false;
  }
}
function tooMany(c: Context<App>, page: boolean) {
  c.header('Retry-After', String(rateLimitPeriod));
  if (page) return c.text('Too many requests. Wait a minute, then try again.', 429);
  throw new Problem(429, 'rate_limited', 'Too many requests. Wait a minute, then retry.');
}
const clientAddress = (c: Context<App>) => c.req.header('CF-Connecting-IP');

async function readJson(request: Request, limit = 262144) {
  if (!request.headers.get('Content-Type')?.startsWith('application/json'))
    throw new Problem(415, 'content_type', 'Send JSON.');
  if (Number(request.headers.get('Content-Length')) > limit) {
    await request.body?.cancel();
    throw new Problem(413, 'too_large', 'The request is too large.');
  }
  const reader = request.body?.getReader();
  if (!reader) throw new Problem(400, 'invalid_json', 'The request is empty.');
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel();
      throw new Problem(413, 'too_large', 'The request is too large.');
    }
    chunks.push(value);
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new Problem(400, 'invalid_json', 'The JSON file is invalid.');
  }
}

app.use('*', async (c, next) => {
  const requestId = crypto.randomUUID();
  c.set('requestId', requestId);
  const started = Date.now();
  await next();
  c.header('X-Request-ID', requestId);
  if (
    c.env.APP_ENV !== 'production' ||
    /^\/(app|api|auth|statistics|ops|connectors)(\/|$)/.test(c.req.path)
  )
    c.header('X-Robots-Tag', 'noindex');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', c.req.path.startsWith('/auth/game/') ? 'no-referrer' : 'same-origin');
  c.header('X-Frame-Options', 'DENY');
  // Browsers ignore HSTS over plain HTTP; local development never pins localhost.
  if (secure(c.env) && new URL(c.req.url).protocol === 'https:')
    c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  if (
    c.req.path.startsWith('/api/') ||
    c.req.path.startsWith('/auth/') ||
    c.req.path.startsWith('/statistics/') ||
    c.req.path.startsWith('/ops/') ||
    c.req.path.startsWith('/connectors/')
  )
    c.header('Cache-Control', 'no-store');
  console.log(
    JSON.stringify({
      requestId,
      path: c.req.path,
      method: c.req.method,
      status: c.res.status,
      elapsedMs: Date.now() - started,
    }),
  );
});

app.use('*', async (c, next) => {
  const path = c.req.path;
  const tier =
    path === '/invite' || path.startsWith('/auth/')
      ? 'auth'
      : path.startsWith('/statistics/') ||
          path.startsWith('/c/') ||
          /^\/sitemap[\w-]*\.xml$/.test(path)
        ? 'public'
        : null;
  if (tier && (await overLimit(c, tier, clientAddress(c))))
    return tooMany(c, !path.startsWith('/statistics/'));
  await next();
});
app.use('/api/*', async (c, next) => {
  const signedIn = await sessionFor(c),
    key = signedIn ? `user:${signedIn.session.user.id}` : clientAddress(c),
    write = !['GET', 'HEAD'].includes(c.req.method);
  if (
    (await overLimit(c, 'api', key)) ||
    (write && (await overLimit(c, 'write', key))) ||
    ((write ? c.req.path.includes('/import/') : c.req.path.endsWith('/export')) &&
      (await overLimit(c, 'import', key)))
  )
    return tooMany(c, false);
  await next();
});

app.onError((error, c) => {
  let status = 500,
    code = 'internal_error',
    message = 'Something went wrong. Retry or give the request ID to the operator.';
  if (error instanceof Problem) ({ status, code, message } = error);
  else if (error instanceof PlayError) {
    status = 409;
    code = 'play_conflict';
    message = error.message;
  } else if (error instanceof z.ZodError) {
    status = 400;
    code = 'invalid_settings';
    message = error.issues.map((i) => i.message).join(' ');
  } else if (error instanceof DiscordFailure) {
    status = error.status === 404 || error.status === 403 ? 409 : 503;
    code = 'discord_unavailable';
    message =
      status === 409
        ? 'Invite the bot and check its permissions in this server.'
        : 'Discord could not verify access. Retry shortly.';
    if (error.status === 429) {
      code = 'discord_rate_limited';
      message = `Discord temporarily limited setup requests. Retry${error.retryAfter ? ` after ${error.retryAfter} seconds` : ' shortly'}.`;
    }
    if (error.retryAfter) c.header('Retry-After', String(Math.ceil(Number(error.retryAfter))));
  }
  // Never log OAuth tokens, callback URLs, request bodies, or session cookies.
  console.error(
    JSON.stringify({
      requestId: c.get('requestId'),
      path: c.req.path,
      code,
      status,
      ...(error instanceof DiscordFailure
        ? { providerStatus: error.status, retryAfter: error.retryAfter }
        : {}),
    }),
  );
  return c.json(
    {
      error: message,
      code,
      requestId: c.get('requestId'),
      ...(error instanceof z.ZodError
        ? { issues: error.issues.map(({ path, message }) => ({ path, message })) }
        : (error instanceof Problem || error instanceof PlayError) && error.issues.length
          ? { issues: error.issues }
          : {}),
    },
    status as 400,
  );
});

app.get('/health', (c) =>
  c.json({
    ok: true,
    environment: c.env.APP_ENV,
    milestone: 'pickup-engagement',
    ...buildInfo,
  }),
);
app.post('/interactions', (c) => interactions(c.req.raw, c.env, c.executionCtx));

function secretMatches(actual: string | undefined, expected: string | undefined) {
  if (!actual || !expected || actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}
app.use('/ops/*', async (c, next) => {
  if (!secretMatches(c.req.header('Authorization')?.replace(/^Bearer /, ''), c.env.OPS_TOKEN))
    throw new Problem(403, 'operator_required', 'Operator authorization required.');
  c.header('Cache-Control', 'no-store');
  await next();
});
/** Streams `{...head, "tables": {name: [rows]}}` page by page so no table size is ever held at once. */
function exportResponse(
  stub: DurableObjectStub<Community>,
  guild: string,
  manifest: { tables: { name: string }[]; scope: 'operator' | 'organizer' },
  head: Record<string, unknown>,
  filename?: string,
) {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter(),
    encoder = new TextEncoder(),
    write = (text: string) => writer.write(encoder.encode(text));
  (async () => {
    try {
      await write(JSON.stringify(head).slice(0, -1) + ',"tables":{');
      for (const [index, { name }] of manifest.tables.entries()) {
        await write(`${index ? ',' : ''}${JSON.stringify(name)}:[`);
        let first = true;
        for (let after: number | null = 0; after !== null;) {
          const page = await stub.exportPage(guild, name, after, EXPORT_PAGE_ROWS, manifest.scope);
          if (page.rows.length) {
            await write((first ? '' : ',') + page.rows.map((r) => JSON.stringify(r)).join(','));
            first = false;
          }
          after = page.next;
        }
        await write(']');
      }
      await write('}}\n');
      await writer.close();
    } catch (error) {
      // A truncated body is invalid JSON, so a failed export can never pass as complete.
      console.error(JSON.stringify({ ops: 'export_failed', guild, scope: manifest.scope }));
      await writer.abort(error);
    }
  })();
  return new Response(readable, {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(filename ? { 'Content-Disposition': `attachment; filename="${filename}"` } : {}),
    },
  });
}
function operationalCommunity(c: Context<App>) {
  const guild = snowflake.parse(c.req.param('guild'));
  const copy = c.req.query('copy');
  if (copy && !/^[a-z0-9-]{1,40}$/.test(copy))
    throw new Problem(400, 'invalid_copy', 'Use a simple recovery copy name.');
  return { guild, stub: c.env.COMMUNITIES.getByName(copy ? `recovery:${copy}:${guild}` : guild) };
}
app.get('/ops/aoe2/feed', async (c) =>
  c.json(await c.env.AOE2_LOBBIES.getByName(c.env.DISCORD_APPLICATION_ID ?? 'local').status()),
);
app.get('/ops/providers', async (c) => {
  const hosts = [
    'data.aoe2companion.com',
    'aoe-api.worldsedgelink.com',
    'athens-live-api.worldsedgelink.com',
    'api.bar-rts.com',
    'api.playgenerals.online',
    'us.api.blizzard.com',
    'eu.api.blizzard.com',
    'kr.api.blizzard.com',
  ];
  return c.json({
    providers: await Promise.all(
      hosts.map(async (provider) => ({
        provider,
        ...(await c.env.PROVIDERS?.getByName(provider).status()),
      })),
    ),
  });
});
app.get('/ops/voice', async (c) =>
  c.json(await c.env.VOICE_PRESENCE.getByName(c.env.DISCORD_APPLICATION_ID ?? 'local').status()),
);
app.post('/ops/communities/:guild/features/voice-preview', async (c) => {
  if (c.env.APP_ENV !== 'staging')
    throw new Problem(403, 'staging_only', 'Feature rollout is limited to staging.');
  const { guild, stub } = operationalCommunity(c);
  const input = z
    .object({
      expectedRevision: z.number().int().nonnegative(),
      queueIds: z.array(z.uuid()).min(1).max(200),
      enabled: z.boolean(),
      apply: z.boolean().default(false),
    })
    .strict()
    .parse(await readJson(c.req.raw));
  const snapshot = await stub.read(guild);
  await validateChannels(
    c.env,
    guild,
    snapshot.settings.queues.filter((q) => input.queueIds.includes(q.id)),
  );
  const result = await stub.setVoicePreview(
    guild,
    input.expectedRevision,
    input.queueIds,
    input.enabled,
    input.apply,
  );
  return c.json(result, result.ok ? 200 : 409);
});
app.get('/ops/aoe2/discovery', async (c) => {
  const name = z.string().trim().min(1).max(80).parse(c.req.query('name'));
  return c.json(
    await c.env.AOE2_LOBBIES.getByName(c.env.DISCORD_APPLICATION_ID ?? 'local').discover(name),
  );
});
app.post('/ops/communities/:guild/features/aoe2', async (c) => {
  if (c.env.APP_ENV !== 'staging')
    throw new Problem(403, 'staging_only', 'Feature rollout is limited to staging.');
  const { guild, stub } = operationalCommunity(c);
  const input = z
    .object({
      expectedRevision: z.number().int().nonnegative(),
      queueIds: z.array(z.uuid()).min(1).max(200),
      lobbyName: z.string().trim().min(1).max(80),
      apply: z.boolean().default(false),
    })
    .strict()
    .parse(await readJson(c.req.raw));
  const snapshot = await stub.read(guild);
  await validateChannels(
    c.env,
    guild,
    snapshot.settings.queues.filter((q) => input.queueIds.includes(q.id)),
  );
  const result = await stub.enableAoE2Features(
    guild,
    input.expectedRevision,
    input.queueIds,
    input.lobbyName,
    input.apply,
  );
  return c.json(result, result.ok ? 200 : 409);
});
app.get('/ops/aoe2/lobbies/:id', async (c) => {
  const id = z
    .string()
    .regex(/^[1-9]\d{0,11}$/)
    .parse(c.req.param('id'));
  return c.json(
    await c.env.AOE2_LOBBIES.getByName(c.env.DISCORD_APPLICATION_ID ?? 'local').query(id),
  );
});
app.get('/ops/communities', async (c) => {
  if (!c.env.PUBLIC_DIRECTORY)
    throw new Problem(503, 'directory_unavailable', 'The community index is not configured.');
  const limit = z.coerce
    .number()
    .int()
    .min(1)
    .max(500)
    .parse(c.req.query('limit') ?? 100);
  const cursor = z
    .string()
    .regex(/^\d+:\d{17,20}$/)
    .optional()
    .parse(c.req.query('cursor'));
  return c.json(await c.env.PUBLIC_DIRECTORY.getByName('directory').communities(limit, cursor));
});
// Same artifact shape as the former single-read backup, streamed page by page with no row cap.
app.get('/ops/communities/:guild/backup', async (c) => {
  const { guild, stub } = operationalCommunity(c);
  const manifest = await stub.exportManifest(guild, 'operator');
  const { format, communityId, sourceApplicationId, createdAt } = manifest;
  return exportResponse(stub, guild, manifest, {
    format,
    communityId,
    sourceApplicationId,
    createdAt,
  });
});
app.get('/ops/communities/:guild/export', async (c) => {
  const { guild, stub } = operationalCommunity(c);
  return c.json(await stub.exportManifest(guild, 'operator'));
});
app.get('/ops/communities/:guild/export/:table', async (c) => {
  const { guild, stub } = operationalCommunity(c);
  const table = z
    .string()
    .regex(/^[a-z_]{1,64}$/)
    .parse(c.req.param('table'));
  const after = z.coerce
    .number()
    .int()
    .min(0)
    .parse(c.req.query('after') ?? 0);
  const limit = z.coerce
    .number()
    .int()
    .min(1)
    .max(EXPORT_PAGE_ROWS)
    .parse(c.req.query('limit') ?? EXPORT_PAGE_ROWS);
  if (!(await stub.exportManifest(guild, 'operator')).tables.some((t) => t.name === table))
    throw new Problem(404, 'unknown_table', 'This community has no such table.');
  return c.json(await stub.exportPage(guild, table, after, limit, 'operator'));
});
app.get('/ops/communities/:guild/notes', async (c) => {
  const { guild } = operationalCommunity(c);
  return c.json({
    notes: (await c.env.PUBLIC_DIRECTORY?.getByName('directory').notes(guild)) ?? [],
  });
});
app.post('/ops/communities/:guild/restore-to', async (c) => {
  const { guild, stub } = operationalCommunity(c);
  const input = z
    .object({
      time: z
        .string()
        .max(40)
        .refine((t) => /^\d{4}-\d\d-\d\dT/.test(t) && !Number.isNaN(Date.parse(t)), {
          message: 'Use an ISO timestamp such as 2026-11-10T18:00:00Z.',
        })
        .optional(),
      bookmark: z.string().max(200).optional(),
      confirm: z.string(),
      reason: z.string().trim().max(500).optional(),
    })
    .strict()
    .parse(await readJson(c.req.raw));
  if (input.confirm !== guild)
    throw new Problem(400, 'confirm_required', 'Set confirm to the server ID being restored.');
  const armed = await stub.armPointInTimeRestore(guild, {
    ...(input.time ? { time: Date.parse(input.time) } : {}),
    ...(input.bookmark ? { bookmark: input.bookmark } : {}),
  });
  if (!armed.ok) throw new Problem(409, 'restore_refused', armed.error);
  const record = {
    requestId: c.get('requestId'),
    copy: c.req.query('copy') ?? null,
    requested: input.time ?? input.bookmark,
    restoredTo: armed.bookmark,
    undoBookmark: armed.undoBookmark,
    previousBookmark: armed.from,
    reason: input.reason ?? null,
  };
  // The note lives outside community storage; the restore cannot rewind it.
  let noted = true;
  try {
    await c.env.PUBLIC_DIRECTORY!.getByName('directory').note(guild, 'restore_to', record);
  } catch {
    noted = false;
  }
  console.log(JSON.stringify({ ops: 'restore_to', guild, noted, ...record }));
  try {
    await stub.restart();
  } catch {
    // Aborting the object surfaces to this caller as an error; that is the expected outcome.
  }
  return c.json({
    ok: true,
    communityId: guild,
    restoredTo: armed.bookmark,
    undoBookmark: armed.undoBookmark,
    noted,
    undo: { bookmark: armed.undoBookmark, confirm: guild },
  });
});
app.get('/ops/communities/:guild/checkpoint', async (c) => {
  const { guild, stub } = operationalCommunity(c);
  return c.json(await stub.operationalCheckpoint(guild));
});
app.post('/ops/communities/:guild/restore', async (c) => {
  const { guild, stub } = operationalCommunity(c);
  const backup = z
    .object({
      format: z.literal(1),
      communityId: snowflake,
      sourceApplicationId: snowflake,
      createdAt: z.string(),
      tables: z.record(
        z.string(),
        z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))),
      ),
    })
    .strict()
    .parse(await readJson(c.req.raw, 25 * 1024 * 1024));
  const result = await stub.operationalRestore(guild, backup);
  return c.json(result, result.restored ? 200 : 409);
});
app.get('/ops/communities/:guild/inspect', async (c) => {
  const { guild, stub } = operationalCommunity(c);
  return c.json(await stub.records(guild));
});
app.post('/ops/communities/:guild/economy-import', async (c) => {
  const { guild, stub } = operationalCommunity(c);
  const input = z
    .object({ gameId: z.uuid(), apply: z.boolean().default(false), bundle: economyImportSchema })
    .strict()
    .parse(await readJson(c.req.raw, 25 * 1024 * 1024));
  const bytes = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(JSON.stringify(input.bundle)),
    ),
    digest = Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
  const result = await stub.economyImport(guild, input.gameId, input.bundle, digest, input.apply);
  return c.json(result, result.ok ? 200 : 409);
});
app.post('/connectors/game-ended', async (c) => {
  if (!secretMatches(c.req.header('Authorization')?.replace(/^Bearer /, ''), c.env.CONNECTOR_TOKEN))
    throw new Problem(403, 'connector_required', 'Connector authorization required.');
  const event = lobbyEventSchema.parse(await readJson(c.req.raw));
  const stub = c.env.COMMUNITIES.getByName(event.communityId),
    result = await stub.connectorEnded(event.communityId, event);
  c.executionCtx.waitUntil(stub.flush());
  return c.json(result);
});

app.get('/api/bootstrap', async (c) => {
  const s = await sessionFor(c);
  const oauthReady = !!(
    c.env.DISCORD_APPLICATION_ID &&
    c.env.DISCORD_CLIENT_SECRET &&
    c.env.APP_ORIGIN
  );
  const discordReady = !!(
    c.env.DISCORD_APPLICATION_ID &&
    c.env.DISCORD_PUBLIC_KEY &&
    c.env.DISCORD_BOT_TOKEN
  );
  const inviteUrls = botInviteUrls(c.env.DISCORD_APPLICATION_ID);
  return c.json({
    environment: c.env.APP_ENV,
    milestone: 'pickup-engagement',
    ...buildInfo,
    oauthReady,
    discordReady,
    inviteUrl: inviteUrls.basic,
    inviteUrls,
    catalog: catalog.filter((game) => game.lifecycle !== 'legacy'),
    user: s?.session.user ?? null,
    csrf: s?.session.csrf ?? null,
    capabilities,
  });
});

// Public pages use this runtime URL rather than embedding deployment-specific IDs.
// No caller-controlled destination or tracking is accepted here.
app.get('/invite', (c) => {
  const invite = botInviteUrls(c.env.DISCORD_APPLICATION_ID).basic;
  c.header('Cache-Control', 'no-store');
  c.header('X-Robots-Tag', 'noindex');
  c.header('Referrer-Policy', 'no-referrer');
  // One Discord consent both adds the bot and signs in, then returns to the setup guide.
  if (signInReady(c.env)) return c.redirect('/auth/login?install=1', 302);
  if (!invite)
    return c.text('Discord invitations are not configured. Open /app/ for setup information.', 503);
  return c.redirect(invite, 302);
});

app.route(
  '/auth/game',
  gameAccountRoutes({
    session: sessionFor,
    authorize: async (env, guild, gameId, session) => {
      if (!(await userGuilds(session.accessToken)).some((g) => g.id === guild))
        throw new GameAccountError(
          'membership_required',
          'Join this Discord community before linking an account.',
          403,
        );
      const game = (await env.COMMUNITIES.getByName(guild).find(guild))?.settings.games.find(
        (g) => g.id === gameId,
      );
      const adapter = runtimeAdapter(env, game?.catalogId);
      if (!game?.catalogId || !adapter)
        throw new GameAccountError('game_missing', 'Choose a configured catalog game.', 404);
      if (
        connectorAvailability(env, adapter, 'ownershipVerification') === 'disabled' ||
        game.connector?.capabilities?.ownershipVerification === false
      )
        throw new GameAccountError(
          'disabled',
          'Account verification is temporarily disabled. Declared links remain available.',
          503,
        );
      return { catalogId: game.catalogId };
    },
    link: (env, proof) =>
      env.COMMUNITIES.getByName(proof.communityId).linkVerifiedGameAccount(
        proof.communityId,
        proof,
      ),
  }),
);

function signInReady(env: Env) {
  try {
    return !!(env.DISCORD_APPLICATION_ID && env.DISCORD_CLIENT_SECRET && origin(env));
  } catch {
    return false;
  }
}
/** Same-origin console, statistics and link pages only; never an open redirect. */
function allowedReturn(requested: string | undefined, base: string) {
  if (!requested) return null;
  let url: URL;
  try {
    url = new URL(requested, base);
  } catch {
    return null;
  }
  return url.origin === base &&
    ((['/stats', '/link'].includes(url.pathname) &&
      snowflake.safeParse(url.searchParams.get('community')).success &&
      z.uuid().safeParse(url.searchParams.get('game')).success) ||
      (['/', '/app', '/app/'].includes(url.pathname) &&
        (!url.searchParams.has('community') ||
          snowflake.safeParse(url.searchParams.get('community')).success)))
    ? url.pathname + url.search
    : null;
}
async function authPage(
  c: Context<App>,
  status: 400 | 401 | 503,
  title: string,
  message: string,
  retry = '/auth/login',
) {
  const html = page(
    title,
    message,
    `<p class="hero-actions"><a class="button" href="${htmlEscape(retry)}">Sign in again</a> <a class="button secondary" href="/app/">Open dashboard</a> <a class="text-link" href="/">Back to home</a></p>`,
    new URL(c.req.path, c.req.url).href,
  );
  const hashes = await Promise.all(
    [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(
      async (m) =>
        `'sha256-${btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(m[1])))))}'`,
    ),
  );
  c.header(
    'Content-Security-Policy',
    `default-src 'self'; script-src 'self' ${hashes.join(' ')}; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
  );
  return c.html(html, status);
}
app.get('/auth/login', async (c) => {
  const base = origin(c.env);
  if (!c.env.DISCORD_APPLICATION_ID || !c.env.DISCORD_CLIENT_SECRET)
    throw new Problem(503, 'setup_incomplete', 'Discord sign-in is not configured yet.');
  const state = tokenId();
  const install = c.req.query('install') === '1';
  const pinned = snowflake.safeParse(c.req.query('guild'));
  const returnTo = allowedReturn(c.req.query('returnTo'), base) ?? '/app/';
  await c.env.AUTH.getByName(`oauth:${state}`).createState(Date.now() + 600000, returnTo);
  setCookie(c, 'cg-oauth', state, {
    path: '/auth',
    httpOnly: true,
    secure: secure(c.env),
    sameSite: 'Lax',
    maxAge: 600,
  });
  const url = new URL('https://discord.com/oauth2/authorize');
  url.search = new URLSearchParams({
    client_id: c.env.DISCORD_APPLICATION_ID,
    response_type: 'code',
    redirect_uri: `${base}/auth/callback`,
    scope: install ? `identify guilds ${BOT_SCOPES}` : 'identify guilds',
    state,
    ...(install ? { permissions: String(BOT_PERMISSIONS.basic) } : {}),
    ...(install && pinned.success ? { guild_id: pinned.data, disable_guild_select: 'true' } : {}),
  }).toString();
  return c.redirect(url.href);
});

app.get('/auth/callback', async (c) => {
  const state = c.req.query('state'),
    cookie = getCookie(c, 'cg-oauth');
  deleteCookie(c, 'cg-oauth', { path: '/auth', secure: secure(c.env) });
  const returnTo =
    isTokenId(state) && state === cookie
      ? await c.env.AUTH.getByName(`oauth:${state}`).returnPath()
      : '/';
  const retry = `/auth/login?returnTo=${encodeURIComponent(returnTo === '/' ? '/app/' : returnTo)}`;
  if (
    !isTokenId(state) ||
    state !== cookie ||
    !(await c.env.AUTH.getByName(`oauth:${state}`).consumeState())
  )
    return authPage(
      c,
      400,
      'Sign-in expired',
      'This sign-in link expired or was already used. Start sign-in again.',
      retry,
    );
  if (c.req.query('error')) {
    // Leaving the Discord consent screen is a normal choice, not a failure.
    const back = new URL(returnTo, origin(c.env));
    back.searchParams.set('login', 'cancelled');
    return c.redirect(back.pathname + back.search);
  }
  const code = c.req.query('code');
  if (!code || !c.env.DISCORD_APPLICATION_ID || !c.env.DISCORD_CLIENT_SECRET)
    return authPage(c, 400, 'Sign-in incomplete', 'Discord did not finish signing you in.', retry);
  try {
    const response = await fetch('https://discord.com/api/v10/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(5000),
      body: new URLSearchParams({
        client_id: c.env.DISCORD_APPLICATION_ID,
        client_secret: c.env.DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code',
        code,
        redirect_uri: `${origin(c.env)}/auth/callback`,
      }),
    });
    if (!response.ok)
      return authPage(c, 401, 'Sign-in failed', 'Discord sign-in failed. Start again.', retry);
    const token = z
      .object({ access_token: z.string().min(1), expires_in: z.number().positive() })
      .parse(await response.json());
    const user = z
      .object({ id: snowflake, username: z.string(), avatar: z.string().nullable() })
      .parse(await discord('/users/@me', token.access_token, true));
    const id = tokenId(),
      csrf = tokenId(),
      expiresAt = Date.now() + Math.min(token.expires_in, 28800) * 1000;
    await c.env.AUTH.getByName(`session:${id}`).saveSession({
      user,
      csrf,
      accessToken: token.access_token,
      expiresAt,
    });
    setCookie(c, sessionCookie(c.env), id, {
      path: '/',
      httpOnly: true,
      secure: secure(c.env),
      sameSite: 'Lax',
      maxAge: Math.floor((expiresAt - Date.now()) / 1000),
    });
    // Discord reports the server only when this consent also added the bot.
    const installed = snowflake.safeParse(c.req.query('guild_id'));
    return c.redirect(
      (installed.success &&
        allowedReturn(
          `/app/?community=${installed.data}&view=setup&guide=access`,
          origin(c.env),
        )) ||
        returnTo,
    );
  } catch (error) {
    if (error instanceof Problem) throw error;
    return authPage(
      c,
      503,
      'Discord is unavailable',
      'Discord did not respond while signing you in. Try again in a moment.',
      retry,
    );
  }
});

app.get('/statistics/:guild/:game', async (c) => {
  const guild = snowflake.parse(c.req.param('guild')),
    game = z.uuid().parse(c.req.param('game'));
  const stub = c.env.COMMUNITIES.getByName(guild),
    snapshot = await stub.find(guild);
  if (!snapshot?.settings.games.some((g) => g.id === game))
    throw new Problem(404, 'unknown_game', 'Game not found in this community.');
  const cfg = recordPolicy(snapshot.settings, game);
  const session = await sessionFor(c);
  const member = session
    ? (await sessionGuilds(c, session)).find((g) => g.id === guild)
    : undefined;
  const admin = !!member && canManage(member);
  if (cfg.visibility !== 'public' && (!member || (cfg.visibility === 'admins' && !admin)))
    throw new Problem(
      403,
      'forbidden',
      'This community restricts its statistics. Sign in with an authorized Discord account.',
    );
  const user = c.req.query('user');
  if (user) snowflake.parse(user);
  const page = z.coerce
    .number()
    .int()
    .min(0)
    .max(100000)
    .parse(c.req.query('page') ?? 0);
  return c.json(await stub.statistics(guild, game, user, page, admin, session?.session.user.id));
});
app.use('/api/*', async (c, next) => {
  const s = await sessionFor(c);
  if (!s) throw new Problem(401, 'sign_in_required', 'Sign in with Discord.');
  c.set('session', s.session);
  c.set('sessionId', s.id);
  if (!['GET', 'HEAD'].includes(c.req.method)) {
    if (c.req.header('Origin') !== origin(c.env) || c.req.header('X-CSRF-Token') !== s.session.csrf)
      throw new Problem(403, 'csrf', 'Refresh the page before making this change.');
  }
  await next();
});
app.post('/api/logout', async (c) => {
  await c.env.AUTH.getByName(`session:${c.get('sessionId')}`).remove();
  deleteCookie(c, sessionCookie(c.env), { path: '/', secure: secure(c.env) });
  return c.json({ ok: true });
});
app.get('/api/communities', async (c) =>
  c.json({
    communities: (await sessionGuilds(c, { id: c.get('sessionId'), session: c.get('session') }))
      .filter(canManage)
      .map(({ id, name, icon }) => ({ id, name, icon })),
  }),
);

app.use('/api/communities/:guild/*', async (c, next) => {
  const guildId = snowflake.parse(c.req.param('guild'));
  const guild = (
    await sessionGuilds(
      c,
      { id: c.get('sessionId'), session: c.get('session') },
      // Writes and the full data download recheck Discord; other reads may use the short cache.
      !['GET', 'HEAD'].includes(c.req.method) || c.req.path.endsWith('/export'),
    )
  ).find((g) => g.id === guildId);
  if (!guild || !canManage(guild))
    throw new Problem(
      403,
      'forbidden',
      'Administrator or Manage Server permission is required for this community.',
    );
  await next();
});

app.get('/api/communities/:guild/connectors', async (c) =>
  c.json(
    await c.env.COMMUNITIES.getByName(c.req.param('guild')).connectorStatus(c.req.param('guild')),
  ),
);
app.get('/api/communities/:guild/connectors/:game/games', async (c) => {
  const phase = c.req.query('phase') ?? 'running';
  if (phase !== 'waiting' && phase !== 'running')
    throw new Problem(400, 'invalid_phase', 'Choose waiting or running.');
  return c.json(
    await c.env.COMMUNITIES.getByName(c.req.param('guild')).listConnectorGames(
      c.req.param('guild'),
      c.req.param('game'),
      phase,
    ),
  );
});
app.get('/api/communities/:guild/channels', async (c) =>
  c.json({ channels: await channels(c.env, c.req.param('guild')) }),
);
app.get('/api/communities/:guild/members', async (c) => {
  const query = z.string().trim().min(2).max(80).parse(c.req.query('query'));
  const members = await discord<
    {
      nick?: string | null;
      user: { id: string; username: string; global_name?: string | null; bot?: boolean };
    }[]
  >(
    `/guilds/${c.req.param('guild')}/members/search?${new URLSearchParams({ query, limit: '20' })}`,
    c.env.DISCORD_BOT_TOKEN!,
  );
  c.header('Cache-Control', 'no-store');
  return c.json({
    members: members
      .filter((m) => !m.user.bot)
      .map((m) => ({
        id: m.user.id,
        name: m.nick ?? m.user.global_name ?? m.user.username,
        username: m.user.username,
      })),
  });
});
app.get('/api/communities/:guild/config', async (c) =>
  c.json(await c.env.COMMUNITIES.getByName(c.req.param('guild')).read(c.req.param('guild'))),
);
app.get('/api/communities/:guild/setup', async (c) => {
  const guildId = c.req.param('guild');
  const stub = c.env.COMMUNITIES.getByName(guildId);
  const [snapshot, records] = await Promise.all([stub.read(guildId), stub.records(guildId)]);
  let setup: DiscordSetup;
  try {
    setup = await guildSetup(c.env, guildId);
    await stub.rememberChannels(setup.channels);
  } catch (error) {
    if (!(error instanceof DiscordFailure)) throw error;
    const needsAccess = error.status === 403 || error.status === 404;
    setup = {
      channels: [],
      moderatorRoles: [],
      roles: [],
      voiceChannels: [],
      access: {
        status: needsAccess ? 'needs_access' : 'unavailable',
        message: needsAccess
          ? 'Invite the bot or restore its server access, then check again.'
          : 'Discord could not verify access. Your saved settings are available; retry shortly.',
        manageRoles: false,
        manageNicknames: false,
        ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}),
      },
    };
  }
  const catalogAvailability = Object.fromEntries(
    catalog
      .filter((g) => g.lifecycle !== 'legacy')
      .map((g) => {
        const adapter = runtimeAdapter(c.env, g.id)!;
        return [g.id, connectorAvailability(c.env, adapter, 'lobbyObservation')];
      }),
  );
  return c.json({
    snapshot,
    ...setup,
    ...(await stub.siteMetadata()),
    catalogAvailability,
    records,
    gameState: records.gameState,
  });
});
app.get('/api/communities/:guild/audit', async (c) =>
  c.json({
    entries: await c.env.COMMUNITIES.getByName(c.req.param('guild')).audit(c.req.param('guild')),
  }),
);
app.get('/api/communities/:guild/records', async (c) => {
  const game = c.req.query('game');
  const playersPage = z.coerce
    .number()
    .int()
    .min(0)
    .max(2000)
    .parse(c.req.query('playersPage') ?? 0);
  if (game) z.uuid().parse(game);
  if (
    game &&
    !(
      await c.env.COMMUNITIES.getByName(c.req.param('guild')).read(c.req.param('guild'))
    ).settings.games.some((g) => g.id === game)
  )
    return c.json({ error: 'Game not found in this community.' }, 404);
  return c.json(
    await c.env.COMMUNITIES.getByName(c.req.param('guild')).records(
      c.req.param('guild'),
      game,
      playersPage,
    ),
  );
});
app.get('/api/communities/:guild/export', async (c) => {
  const guild = c.req.param('guild'),
    stub = c.env.COMMUNITIES.getByName(guild);
  const { tables, excluded, schemaVersion, createdAt } = await stub.exportManifest(
    guild,
    'organizer',
  );
  return exportResponse(
    stub,
    guild,
    { tables, scope: 'organizer' },
    {
      format: 1,
      kind: 'community-data-export',
      communityId: guild,
      manifest: { schemaVersion, exportedAt: createdAt, tables, excluded },
    },
    `community-${guild}-${createdAt.slice(0, 10)}.json`,
  );
});
app.post('/api/communities/:guild/import/preview', async (c) => {
  const bundle = importSchema.parse(await readJson(c.req.raw, 5 * 1024 * 1024));
  return c.json(
    await c.env.COMMUNITIES.getByName(c.req.param('guild')).importPreview(
      c.req.param('guild'),
      bundle,
    ),
  );
});
app.post('/api/communities/:guild/import/apply', async (c) => {
  const input = z
    .object({ bundle: importSchema, target: z.string().max(100) })
    .strict()
    .parse(await readJson(c.req.raw, 5 * 1024 * 1024));
  const stub = c.env.COMMUNITIES.getByName(c.req.param('guild'));
  const result = await stub.importApply(
    c.req.param('guild'),
    input.bundle,
    input.target,
    c.get('session').user.id,
  );
  if (!result.ok)
    throw new Problem(
      'status' in result ? result.status : 409,
      'import_conflict',
      'error' in result ? result.error : result.errors.join(' '),
    );
  c.executionCtx.waitUntil(stub.flush());
  return c.json(result);
});
// Batched move from the old bot. Every step is an import-tier request (10 per minute per
// organizer); the console waits out a 429 and resends the same idempotent step.
const legacySession = z.string().regex(/^[0-9a-f]{32}$/);
const legacyStep = <T extends { ok: boolean }>(result: T) => {
  if (!result.ok) {
    const failed = result as unknown as { status: number; error: string };
    throw new Problem(failed.status, 'import_conflict', failed.error);
  }
  return result;
};
app.post('/api/communities/:guild/import/legacy/preview', async (c) => {
  const plan = legacyPlanSchema.parse(await readJson(c.req.raw, LEGACY_LIMITS.bodyBytes));
  return c.json(
    await c.env.COMMUNITIES.getByName(c.req.param('guild')).legacyImportPreview(
      c.req.param('guild'),
      plan,
    ),
  );
});
app.post('/api/communities/:guild/import/legacy/start', async (c) => {
  const input = z
    .object({ plan: legacyPlanSchema, target: z.string().max(100) })
    .strict()
    .parse(await readJson(c.req.raw, LEGACY_LIMITS.bodyBytes));
  return c.json(
    legacyStep(
      await c.env.COMMUNITIES.getByName(c.req.param('guild')).legacyImportStart(
        c.req.param('guild'),
        input.plan,
        input.target,
        c.get('session').user.id,
      ),
    ),
  );
});
app.get('/api/communities/:guild/import/legacy/:session', async (c) =>
  c.json(
    await c.env.COMMUNITIES.getByName(c.req.param('guild')).legacyImportStatus(
      c.req.param('guild'),
      legacySession.parse(c.req.param('session')),
    ),
  ),
);
app.post('/api/communities/:guild/import/legacy/:session/chunk', async (c) => {
  const chunk = legacyChunkSchema.parse(await readJson(c.req.raw, LEGACY_LIMITS.bodyBytes));
  return c.json(
    legacyStep(
      await c.env.COMMUNITIES.getByName(c.req.param('guild')).legacyImportChunk(
        c.req.param('guild'),
        legacySession.parse(c.req.param('session')),
        chunk,
      ),
    ),
  );
});
app.post('/api/communities/:guild/import/legacy/:session/commit', async (c) => {
  const stub = c.env.COMMUNITIES.getByName(c.req.param('guild'));
  const result = legacyStep(
    await stub.legacyImportCommit(
      c.req.param('guild'),
      legacySession.parse(c.req.param('session')),
      c.get('session').user.id,
    ),
  );
  c.executionCtx.waitUntil(stub.flush());
  return c.json(result);
});
app.post('/api/communities/:guild/player', async (c) => {
  const a = recordActionSchema.parse(await readJson(c.req.raw));
  const stub = c.env.COMMUNITIES.getByName(c.req.param('guild'));
  const reply = await stub.recordAction(c.req.param('guild'), a, c.get('session').user.id, true);
  if (!reply.ok) throw new Problem(reply.status, 'player_conflict', reply.content);
  c.executionCtx.waitUntil(stub.flush());
  return c.json(reply);
});
app.post('/api/communities/:guild/player/delete', async (c) => {
  const { userId } = z
    .object({ userId: snowflake })
    .strict()
    .parse(await readJson(c.req.raw));
  const reply = await c.env.COMMUNITIES.getByName(c.req.param('guild')).deletePlayer(
    c.req.param('guild'),
    userId,
    c.get('session').user.id,
  );
  if (!reply.ok) throw new Problem(reply.status, 'player_delete_conflict', reply.content);
  return c.json(reply);
});
// Wiping a community is reserved for the owner or an Administrator, not Manage Server.
app.post('/api/communities/:guild/delete', async (c) => {
  const guildId = c.req.param('guild');
  const { confirmName } = z
    .object({ confirmName: z.string().max(100) })
    .strict()
    .parse(await readJson(c.req.raw));
  const guild = (await userGuilds(c.get('session').accessToken)).find((g) => g.id === guildId);
  if (!guild || !(guild.owner || BigInt(guild.permissions) & 8n))
    throw new Problem(
      403,
      'forbidden',
      'Only the server owner or an Administrator can delete this community’s data.',
    );
  if (confirmName.trim() !== guild.name.trim())
    throw new Problem(400, 'confirmation', 'Type the server name exactly to confirm.');
  const reply = await c.env.COMMUNITIES.getByName(guildId).deleteCommunity(guildId);
  if (!reply.ok) throw new Problem(409, 'community_delete_conflict', reply.content);
  return c.json(reply);
});

const repairSchema = actionSchema
  .omit({ actor: true, admin: true, target: true, replacement: true, teams: true })
  .extend({
    id: z.uuid(),
    kind: z.enum([
      'start',
      'clear',
      'split',
      'seed',
      'force_sub',
      'put',
      'admin_report',
      'manual_create',
      'undo',
      'recover',
      'recover_abort',
      'noadd',
      'forgive',
    ]),
    target: snowflake.optional(),
    replacement: snowflake.optional(),
    teams: z.tuple([z.string().min(1).max(300), z.string().min(1).max(300)]).optional(),
  })
  .strict();
app.post('/api/communities/:guild/actions', async (c) => {
  const input = repairSchema.parse(await readJson(c.req.raw)),
    guild = c.req.param('guild');
  if (
    ['force_sub', 'put', 'admin_report', 'undo', 'recover', 'recover_abort'].includes(input.kind) &&
    (input.version === undefined || !input.matchId)
  )
    throw new Problem(
      400,
      'match_version',
      'Select a saved match and reload its current version before repairing it.',
    );
  const { target, replacement, teams, ...fields } = input;
  const members = await Promise.all([
    target ? resolveMember(c.env, guild, target) : undefined,
    replacement ? resolveMember(c.env, guild, replacement) : undefined,
  ]);
  const action: Action = {
    ...fields,
    actor: { id: c.get('session').user.id, name: c.get('session').user.username },
    admin: true,
    ...(members[0] ? { target: members[0] } : {}),
    ...(members[1] ? { replacement: members[1] } : {}),
  };
  if (teams)
    action.teams = (await Promise.all(
      teams.map((t) => Promise.all(memberIds(t).map((id) => resolveMember(c.env, guild, id)))),
    )) as Action['teams'];
  const stub = c.env.COMMUNITIES.getByName(guild);
  const parsedAction = actionSchema.parse(action);
  const reply =
    parsedAction.kind === 'lobby_replays'
      ? await stub.refreshLobbyReplays(guild, parsedAction)
      : await stub.play(guild, parsedAction);
  c.executionCtx.waitUntil(stub.flush());
  if (reply.ok === false) throw new Problem(409, 'play_conflict', reply.content);
  return c.json({ reply, records: await stub.records(guild) });
});

async function validateChannels(
  env: Env,
  guildId: string,
  queues: { channelId: string; enabled: boolean }[],
) {
  if (!queues.length) return;
  const valid = await channels(env, guildId);
  for (const [index, q] of queues.entries()) {
    const channel = valid.find((v) => v.id === q.channelId);
    if (!channel)
      throw new Problem(
        400,
        'wrong_channel',
        'Choose a text channel belonging to this community.',
        [
          {
            path: ['settings', 'queues', index, 'channelId'],
            message: 'Choose an available text channel in this community.',
          },
        ],
      );
    if (q.enabled && channel.permissions.some((p) => !p.granted))
      throw new Problem(
        409,
        'missing_permissions',
        `Fix permissions in #${channel.name} before enabling its queue.`,
        [
          {
            path: ['settings', 'queues', index, 'channelId'],
            message: `Fix permissions in #${channel.name}, choose another channel, or pause this queue.`,
          },
        ],
      );
  }
}
app.put('/api/communities/:guild/config', async (c) => {
  const { expectedRevision, settings } = saveSchema.parse(await readJson(c.req.raw));
  const guildId = c.req.param('guild');
  await validateChannels(c.env, guildId, settings.queues);
  const roleFields: {
    id: string;
    path: (string | number)[];
    kind: 'access' | 'moderator' | 'rank';
    game?: string;
  }[] = [];
  settings.moderatorRoles?.forEach((id, ri) =>
    roleFields.push({ id, path: ['settings', 'moderatorRoles', ri], kind: 'moderator' }),
  );
  settings.queues.forEach((q, qi) => {
    for (const field of ['requiredRole', 'blockedRole'] as const) {
      const id = q.controls?.[field];
      if (id)
        roleFields.push({
          id,
          path: ['settings', 'queues', qi, 'controls', field],
          kind: 'access',
        });
    }
    q.adminRoles?.forEach((id, ri) =>
      roleFields.push({
        id,
        path: ['settings', 'queues', qi, 'adminRoles', ri],
        kind: 'moderator',
      }),
    );
  });
  settings.games.forEach((g, gi) =>
    g.records?.ranks.forEach((r, ri) => {
      if (r.roleId)
        roleFields.push({
          id: r.roleId,
          path: ['settings', 'games', gi, 'records', 'ranks', ri, 'roleId'],
          kind: 'rank',
          game: g.id,
        });
    }),
  );
  if (roleFields.length) {
    const available = await discord<{ id: string; managed?: boolean; permissions?: string }[]>(
      `/guilds/${guildId}/roles`,
      c.env.DISCORD_BOT_TOKEN!,
    );
    const reject = (code: string, message: string, fields: typeof roleFields) => {
      if (fields.length)
        throw new Problem(
          400,
          code,
          message,
          fields.map(({ path }) => ({ path, message })),
        );
    };
    reject(
      'wrong_role',
      'Choose role IDs belonging to this Discord server.',
      roleFields.filter(({ id }) => !available.some((r) => r.id === id)),
    );
    reject(
      'wrong_role',
      'Bot moderator roles must be ordinary roles, not @everyone or managed integration roles.',
      roleFields.filter(
        ({ id, kind }) =>
          kind === 'moderator' && (id === guildId || available.find((r) => r.id === id)?.managed),
      ),
    );
    reject(
      'wrong_role',
      'Rank roles must be ordinary roles, not @everyone or managed integration roles.',
      roleFields.filter(
        ({ id, kind }) =>
          kind === 'rank' && (id === guildId || available.find((r) => r.id === id)?.managed),
      ),
    );
    reject(
      'privileged_rank_role',
      'Rank roles cannot grant administrator, moderation or server-management permissions. Create cosmetic rank roles.',
      roleFields.filter(
        ({ id, kind }) =>
          kind === 'rank' &&
          Boolean(
            BigInt(available.find((r) => r.id === id)?.permissions ?? '0') &
            privilegedRankPermissions,
          ),
      ),
    );
    reject(
      'shared_rank_role',
      'Use separate rank roles for each game to avoid conflicting assignments.',
      roleFields.filter(
        (field) =>
          field.kind === 'rank' &&
          roleFields.some(
            (other) => other.kind === 'rank' && other.id === field.id && other.game !== field.game,
          ),
      ),
    );
  }
  const result = await c.env.COMMUNITIES.getByName(guildId).save(
    guildId,
    expectedRevision,
    settings,
    c.get('session').user.id,
    'save',
  );
  if (!result.ok)
    throw new Problem(
      409,
      'reason' in result ? 'settings_conflict' : 'revision_conflict',
      ('reason' in result ? result.reason : null) ??
        'Settings changed in another tab. Refresh before saving.',
      'issues' in result ? result.issues : [],
    );
  touchCommunity(
    c.env,
    guildId,
    {
      kind: 'settings',
      hasSettings: !!(
        result.snapshot.settings.games.length || result.snapshot.settings.queues.length
      ),
    },
    c.executionCtx,
  );
  return c.json(result.snapshot);
});
app.all('/api/*', (c) =>
  c.json({ error: 'Unknown API route.', requestId: c.get('requestId') }, 404),
);
app.all('/auth/*', (c) => c.json({ error: 'Unknown authentication route.' }, 404));
app.get('*', (c) => publicPages(c.req.raw, c.env));
export default app;
