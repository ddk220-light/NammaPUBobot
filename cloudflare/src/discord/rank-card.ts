/** Discord messages for /rank, /profile show and /leaderboard, and their image delivery. */
import type { Env } from '../env';
import type { Statistics } from '../domain/records';
import type { FormResult, Standing } from '../domain/rank-card';
import { chartSummary, dayText } from '../charts/rating';
import type { ActionRow } from './cards';

export interface Embed {
  title: string;
  url?: string;
  description: string;
  color: number;
  fields?: { name: string; value: string; inline?: boolean }[];
  image?: { url: string };
  footer?: { text: string };
}
export interface CardMessage {
  content: string;
  embeds: Embed[];
  components: ActionRow[];
  /** 64 for a private reply. */
  flags?: number;
}
export const CHART_FILE = 'rating.png';
const color = 0x5865f2;
/** Display names keep their characters but cannot format, link or mention. */
export const safeName = (name: string) =>
  name
    .replace(/[\r\n<>]/g, '')
    .replace(/([\\`*_~|[\]])/g, '\\$1')
    .slice(0, 64) || 'Player';
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const percent = (wins: number, games: number) => `${Math.round((100 * wins) / games)}%`;
const form: Record<FormResult, string> = { W: '✅', L: '❌', D: '➖' };
export function streakText(streak: number) {
  if (!streak) return 'None';
  const text = plural(
    Math.abs(streak),
    streak > 0 ? 'win' : 'loss',
    streak > 0 ? 'wins' : 'losses',
  );
  return streak >= 3 ? `🔥 ${text}` : streak <= -3 ? `🧊 ${text}` : text;
}
function policyText({ policy: { minimumMatches: min, recentDays: days } }: Statistics) {
  const recent = days ? `a ranked match in the last ${days} days` : '';
  if (min)
    return `Listed after ${plural(min, 'match', 'matches')}${recent ? `, with ${recent}` : ''}`;
  return recent ? `Listed with ${recent}` : 'Every rated player is listed';
}
export const statsUrl = (origin: string, guild: string, game: string, user?: string) =>
  `${origin}/stats?community=${guild}&game=${game}${user ? `&user=${user}` : ''}`;
function standingText(s: Standing) {
  if (s.place) return `**#${s.place}** of ${s.total}`;
  return `Not on the leaderboard: ${(s.reason ?? 'not listed').replace(/^./, (c) => c.toLowerCase())}`;
}

/**
 * The rank card. `detailed` adds recent rating changes; `accounts` adds linked accounts (the
 * private /profile show view). The chart is referenced as an attachment when `chart` is set.
 */
export function rankMessage(
  stats: Statistics,
  options: {
    origin: string;
    guild: string;
    detailed?: boolean;
    accounts?: boolean;
    chart?: boolean;
    note?: string;
  },
): CardMessage {
  const p = stats.player!,
    card = p.card!;
  const rated = p.rated !== false;
  const head = [
    `${rated ? `**${p.rating}**` : 'Unrated'}${p.rank && rated ? ` · ${safeName(p.rank)}` : ''}${card.standing.place ? ` · ${standingText(card.standing)}` : ''}`,
    ...(card.standing.place ? [] : [standingText(card.standing)]),
    ...(card.uncertainty && rated ? [`Uncertainty ±${p.deviation}`] : []),
  ];
  const fields: NonNullable<Embed['fields']> = [
    {
      name: 'Record',
      value: p.matchCount
        ? `${p.wins}W · ${p.losses}L · ${p.draws}D\n${percent(p.wins, p.matchCount)} win rate`
        : 'No games yet',
      inline: true,
    },
    { name: 'Streak', value: streakText(p.streak), inline: true },
    { name: 'Peak', value: rated ? String(p.peak) : 'Unrated', inline: true },
  ];
  if (card.form.length)
    fields.push({
      name: `Last ${card.form.length} · newest on the right`,
      value: card.form.map((r) => form[r]).join(''),
    });
  const pairs = [
    card.teammate &&
      `Best teammate: **${safeName(card.teammate.name)}** · won ${card.teammate.wins} of ${plural(card.teammate.games, 'game')} together`,
    card.nemesis &&
      `Nemesis: **${safeName(card.nemesis.name)}** · beat you ${card.nemesis.losses} of ${plural(card.nemesis.games, 'time')}`,
  ].filter(Boolean);
  if (pairs.length) fields.push({ name: 'Teammates and rivals', value: pairs.join('\n') });
  const f = card.factions;
  if (f) {
    const row = (r: (typeof f.best)[number]) =>
      `${safeName(r.selection)} · ${r.wins}–${r.losses}${r.draws ? `–${r.draws}` : ''} (${percent(r.wins, r.games)})`;
    if (f.best.length) {
      fields.push({
        name: `Best ${f.plural.toLowerCase()}`,
        value: f.best.map(row).join('\n'),
        inline: true,
      });
      if (f.worst.length)
        fields.push({
          name: `Worst ${f.plural.toLowerCase()}`,
          value: f.worst.map(row).join('\n'),
          inline: true,
        });
    } else
      fields.push({
        name: f.plural,
        value: f.recorded
          ? `${f.mostPlayed ? `Most played: ${safeName(f.mostPlayed.selection)} (${plural(f.mostPlayed.games, 'game')}). ` : ''}Best and worst need ${f.minimum} games on one ${f.singular.toLowerCase()}.`
          : `None recorded yet. Link your game account with /profile link so played ${f.plural.toLowerCase()} are recorded.`,
      });
  }
  if (options.detailed && p.history.length)
    fields.push({
      name: 'Recent rating changes',
      value: p.history
        .slice(0, 5)
        .map((c) => {
          const delta = c.after - c.before;
          return `${delta > 0 ? '+' : ''}${delta} → ${c.after} · <t:${Math.floor(c.changed_at / 1000)}:d>${c.reason ? ` · ${c.reason.slice(0, 60)}` : ''}`;
        })
        .join('\n'),
    });
  if (options.accounts)
    fields.push({
      name: 'Linked accounts',
      value:
        p.profiles
          .slice(0, 8)
          .map(
            (r) =>
              `${safeName(r.provider)}: \`${r.external_id.replace(/`/g, '').slice(0, 40)}\` · ${r.trust === 'ownership_verified' ? 'ownership verified' : r.trust === 'organizer_assigned' ? 'organizer assigned' : r.trust === 'suggested' || r.provenance.startsWith('inferred:') ? 'suggested; /profile link to confirm' : 'declared'}`,
          )
          .join('\n') || 'None. Use /profile link to add one.',
    });
  const chart = card.chart;
  if (options.chart)
    fields.push({
      name: `Rating · ${chart.days.length} days to ${dayText(chart.days.at(-1)!)}`,
      value: `${chart.style === 'line' ? 'After each match' : 'Daily open, high, low and close'}${chart.timeZone === 'UTC' ? ' · UTC days' : ` · ${chart.timeZone} days`}`,
    });
  return {
    content: options.note ?? '',
    embeds: [
      {
        title: `${safeName(p.name)} · ${stats.gameName}`.slice(0, 256),
        url: statsUrl(options.origin, options.guild, stats.gameId, p.id),
        description: head.join('\n'),
        color,
        fields,
        ...(options.chart ? { image: { url: `attachment://${CHART_FILE}` } } : {}),
        footer: { text: policyText(stats) },
      },
    ],
    components: [],
  };
}

/** Leaderboard page with Previous/Next and the caller's own line under the page. */
export function leaderboardMessage(
  stats: Statistics,
  options: { origin: string; guild: string; caller: string },
): CardMessage {
  const pages = Math.max(1, stats.pages),
    page = stats.page,
    rows = stats.leaderboard.map(
      (p, n) =>
        `**${page * 10 + n + 1}.** ${safeName(p.name)} · **${p.rating}**${p.rank ? ` ${safeName(p.rank)}` : ''} · ${p.wins}W ${p.losses}L ${p.draws}D`,
    );
  const s = stats.standing;
  // The caller's line is public: a hidden caller is "not listed" without saying why.
  const own = s
    ? `<@${options.caller}>: ${s.place ? `**#${s.place}** of ${s.total}` : s.reason === 'Hidden from leaderboards' ? 'not listed' : `not listed (${(s.reason ?? '').toLowerCase()})`}`
    : '';
  const id = (target: number, dir: string) =>
    `lb:${stats.gameId}:${target}:${options.caller}:${dir}`;
  return {
    content: '',
    embeds: [
      {
        title: `${stats.gameName} leaderboard`.slice(0, 256),
        url: statsUrl(options.origin, options.guild, stats.gameId),
        description: [
          rows.join('\n') || 'No players meet the leaderboard rules yet.',
          ...(own ? ['', own] : []),
        ].join('\n'),
        color,
        footer: {
          text: `Page ${page + 1} of ${pages} · ${plural(stats.total, 'player')} · ${policyText(stats)}`,
        },
      },
    ],
    components:
      pages > 1
        ? [
            {
              type: 1,
              components: [
                {
                  type: 2,
                  style: 2,
                  label: 'Previous',
                  custom_id: id(Math.max(0, page - 1), 'p'),
                  disabled: page === 0,
                },
                {
                  type: 2,
                  style: 2,
                  label: 'Next',
                  custom_id: id(Math.min(pages - 1, page + 1), 'n'),
                  disabled: page + 1 >= pages,
                },
              ],
            },
          ]
        : [],
  };
}
export const leaderboardButton = /^lb:([0-9a-f-]{36}):(\d{1,5}):(\d{17,20}):[pn]$/;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * Completes a deferred interaction with the card and, when given, the chart attached as a file.
 * A file Discord refuses falls back to the card without its image. The token is never logged.
 */
export async function finishCard(
  env: Env,
  token: string,
  message: CardMessage,
  png: Uint8Array | null,
  alt = '',
) {
  const url = `https://discord.com/api/v10/webhooks/${env.DISCORD_APPLICATION_ID}/${token}/messages/@original`;
  const payload = (withImage: boolean) => ({
    content: message.content,
    embeds: withImage ? message.embeds : message.embeds.map(({ image: _image, ...embed }) => embed),
    components: message.components,
    allowed_mentions: { parse: [] },
    ...(withImage
      ? { attachments: [{ id: 0, filename: CHART_FILE, description: alt.slice(0, 1000) }] }
      : {}),
  });
  let withImage = !!png,
    delay = 100;
  for (let attempt = 0; attempt < 4; attempt++) {
    // waitUntil can start before Discord has received the deferred acknowledgement.
    await pause(delay);
    try {
      let body: BodyInit, headers: HeadersInit | undefined;
      if (withImage) {
        const form = new FormData();
        form.set('payload_json', JSON.stringify(payload(true)));
        form.set('files[0]', new Blob([png!], { type: 'image/png' }), CHART_FILE);
        body = form;
      } else {
        body = JSON.stringify(payload(false));
        headers = { 'Content-Type': 'application/json' };
      }
      const response = await fetch(url, {
        method: 'PATCH',
        body,
        headers,
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) return;
      if (response.status === 429) {
        const data = (await response.json().catch(() => null)) as { retry_after?: number } | null;
        const retry = Number(data?.retry_after ?? response.headers.get('Retry-After') ?? 1);
        delay = Number.isFinite(retry) ? Math.max(250, retry * 1000) : 1000;
        if (delay > 5000) break;
        continue;
      }
      // An attachment Discord will not take must not cost the player their card.
      if (withImage && response.status >= 400 && response.status < 500) {
        withImage = false;
        delay = 0;
        continue;
      }
      if ([400, 401, 403, 404].includes(response.status)) break;
    } catch {
      // A lost response may have been applied; editing @original again is safe.
    }
    delay = 250 * (attempt + 1);
  }
  console.warn(JSON.stringify({ event: 'interaction_reply_failed', operation: 'rank_card' }));
}
export const chartAlt = (stats: Statistics) =>
  stats.player?.card ? chartSummary(stats.player.card.chart) : '';
