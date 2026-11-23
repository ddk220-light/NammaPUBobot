/**
 * /rank, /leaderboard and /profile show, plus the leaderboard's paging buttons.
 *
 * Cards are public so players can show them, except when the game's statistics are
 * organizer-only or the player is hidden: then the reply is private and says why. A hidden
 * player's card is never shown to other players, and their chart is only ever an attachment on
 * a reply its viewer may see; no URL serves it.
 */
import type { Env } from '../env';
import type { Settings } from '../domain/config';
import { recordPolicy } from '../domain/records';
import { gameCapabilities } from '../games/catalog';
import {
  chartAlt,
  finishCard,
  leaderboardButton,
  leaderboardMessage,
  rankMessage,
  type CardMessage,
} from './rank-card';

type Stub = ReturnType<Env['COMMUNITIES']['getByName']>;
const reply = (message: CardMessage, type = 4) =>
  Response.json({
    type,
    data: {
      ...message,
      embeds: message.embeds.map(({ image: _image, ...embed }) => embed),
      allowed_mentions: { parse: [] },
    },
  });
const privately = (content: string) =>
  Response.json({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });

/** The game a statistics command is about: named, the channel's queue, or the only game. */
export function resolveGame(
  settings: Settings,
  channelId: string,
  game?: unknown,
  queue?: unknown,
): { gameId: string } | { error: string } {
  const names = settings.games.map((g) => g.name).join(', ');
  if (typeof game === 'string' && game.trim()) {
    const wanted = game.trim().toLowerCase();
    const found = settings.games.find(
      (g) =>
        g.id === wanted ||
        g.name.toLowerCase() === wanted ||
        g.catalogId === wanted ||
        gameCapabilities(g.catalogId)?.name.toLowerCase() === wanted,
    );
    return found
      ? { gameId: found.id }
      : { error: `No game called “${game.trim().slice(0, 40)}” here. Games: ${names || 'none'}.` };
  }
  const qs = settings.queues.filter((q) => q.channelId === channelId),
    name = typeof queue === 'string' ? queue.toLowerCase() : '';
  const q = name
    ? qs.find(
        (q) =>
          q.id === name ||
          q.name.toLowerCase() === name ||
          (q.aliases ?? []).some((a) => a.toLowerCase() === name),
      )
    : (qs.find((q) => q.isDefault) ?? (qs.length === 1 ? qs[0] : undefined));
  if (q) return { gameId: q.gameId };
  if (name) return { error: 'Choose a queue name for this channel.' };
  if (settings.games.length === 1) return { gameId: settings.games[0].id };
  return settings.games.length
    ? { error: `Choose a game: ${names}.` }
    : { error: 'This server has no games set up yet.' };
}

export async function statisticsCommand(
  i: { id?: string; guild_id?: string; channel_id?: string; token?: string },
  env: Env,
  ctx: Pick<ExecutionContext, 'waitUntil'> | undefined,
  input: {
    command: 'rank' | 'leaderboard' | 'profile';
    option: (name: string) => unknown;
    stub: Stub;
    settings: Settings;
    actor: string;
    admin: boolean;
  },
) {
  const { command, option, stub, settings, actor, admin } = input,
    guild = i.guild_id!;
  const resolved = resolveGame(settings, i.channel_id!, option('game'), option('queue'));
  if ('error' in resolved) return privately(resolved.error);
  const { gameId } = resolved,
    cfg = recordPolicy(settings, gameId),
    gameName = settings.games.find((g) => g.id === gameId)!.name;
  if (cfg.visibility === 'admins' && !admin)
    return privately('Only organizers can view this game’s statistics.');
  const restricted =
    cfg.visibility === 'admins'
      ? `Only you can see this: ${gameName} statistics are visible to organizers only.`
      : '';
  if (command === 'leaderboard') {
    const asked = option('page') === undefined ? 1 : Number(option('page'));
    if (!Number.isInteger(asked) || asked < 1) return privately('Choose a whole page number.');
    let stats = await stub.statistics(
      guild,
      gameId,
      undefined,
      Math.min(asked, 10000) - 1,
      admin,
      actor,
    );
    // A page past the end shows the last page rather than an empty board.
    if (stats.pages && stats.page >= stats.pages)
      stats = await stub.statistics(guild, gameId, undefined, stats.pages - 1, admin, actor);
    const message = leaderboardMessage(stats, { origin: env.APP_ORIGIN, guild, caller: actor });
    return reply(restricted ? { ...message, content: restricted, flags: 64 } : message);
  }
  const target = String(option('user') ?? actor);
  const { stats, png } = await stub.rankCard(guild, gameId, target, actor, admin);
  const p = stats.player;
  if (!p?.card)
    return privately(
      target === actor
        ? `No ${gameName} rating yet. Play a ranked match to get one; you can link an account with /profile link or /profile verify before playing.`
        : 'No visible player record for this game yet.',
    );
  // Hidden players see their own card privately; organizers may look at anyone, privately.
  const note =
    restricted ||
    (p.hidden
      ? target === actor
        ? `Only you can see this: you are hidden in ${gameName}. Use /profile unhide to show your card in the channel.`
        : 'Only you can see this: this player is hidden from other players.'
      : '');
  const personal = command === 'profile',
    flags = note || personal ? 64 : undefined;
  const chart = !!png && !!ctx && !!i.token;
  const message: CardMessage = {
    ...rankMessage(stats, {
      origin: env.APP_ORIGIN,
      guild,
      detailed: personal || option('detailed') === true,
      accounts: personal,
      chart,
      note,
    }),
    ...(flags ? { flags } : {}),
  };
  if (!chart) return reply(message);
  // The image is uploaded with the deferred reply's edit; the defer fixes who can see it.
  ctx!.waitUntil(finishCard(env, i.token!, message, png, chartAlt(stats)));
  return Response.json({ type: 5, data: flags ? { flags } : {} });
}

/** Previous/Next on a leaderboard: anyone may page it; the own-position line stays the caller's. */
export async function leaderboardPage(
  i: {
    guild_id?: string;
    data?: { custom_id?: string };
    message?: { flags?: number; author?: { id: string } };
  },
  env: Env,
  admin: boolean,
) {
  const parts = leaderboardButton.exec(i.data?.custom_id ?? '');
  if (!parts || i.message?.author?.id !== env.DISCORD_APPLICATION_ID)
    return privately('Use the latest leaderboard.');
  const [, gameId, page, caller] = parts,
    stub = env.COMMUNITIES.getByName(i.guild_id!),
    settings = (await stub.read(i.guild_id!)).settings;
  if (!settings.games.some((g) => g.id === gameId))
    return privately('This game is no longer set up here.');
  const cfg = recordPolicy(settings, gameId),
    hidden = ((i.message?.flags ?? 0) & 64) !== 0;
  // A board posted publicly cannot be paged after statistics became organizer-only.
  if (cfg.visibility === 'admins' && (!admin || !hidden))
    return privately('Only organizers can view this game’s statistics.');
  let stats = await stub.statistics(i.guild_id!, gameId, undefined, Number(page), admin, caller);
  if (stats.pages && stats.page >= stats.pages)
    stats = await stub.statistics(i.guild_id!, gameId, undefined, stats.pages - 1, admin, caller);
  const message = leaderboardMessage(stats, {
    origin: env.APP_ORIGIN,
    guild: i.guild_id!,
    caller,
  });
  return reply(
    cfg.visibility === 'admins'
      ? {
          ...message,
          content:
            'Only you can see this: statistics for this game are visible to organizers only.',
        }
      : message,
    7,
  );
}
