import type { AdminRequest, AdminView } from '../domain/admin';
import type { Match } from '../domain/play';
import { duration, type ActionRow, type Button, type Card, type StringSelect } from './cards';

const text = (value: string) => value.replace(/[\\`*_~|>\[\]]/g, '\\$&');
const status = (m: Match) =>
  m.test && !['check_in', 'playing'].includes(m.state)
    ? 'TEST · result not recorded'
    : m.state === 'finished'
      ? m.result === 'draw'
        ? 'Draw'
        : m.result
          ? `${m.result === 'alpha' ? 'Alpha' : 'Beta'} won`
          : 'Result unavailable'
      : {
          check_in: 'Checking in',
          playing: 'In progress',
          aborted: 'Cancelled',
          check_in_failed: 'Check-in failed',
          undone: 'Result undone',
        }[m.state];
const matchLine = (m: Match) =>
  `${m.test ? 'TEST · ' : ''}\`${m.id}\` · **${status(m)}** · <t:${Math.floor((m.closedAt ?? m.createdAt) / 1000)}:d>`;
const teams = (m: Match) =>
  m.teams
    .map(
      (team, side) =>
        `**${side ? 'Beta' : 'Alpha'}:** ${team.map((p) => `<@${p.id}>`).join(' · ')}`,
    )
    .join('\n');
const id = (owner: string, op: string, target: string, version = 0, confirm = false) =>
  `adm:${owner}:${op}:${target}:${version}${confirm ? ':yes' : ''}`;
const button = (
  owner: string,
  op: string,
  target: string,
  version: number,
  label: string,
  disabled = false,
  style = 2,
  confirm = false,
): Button => ({
  type: 2,
  style,
  label,
  custom_id: id(owner, op, target, version, confirm),
  disabled,
});

/** Organizer result controls. A private copy is owned by its clicker, like a legacy panel. */
export function adminResultRow(owner: string, m: Match): ActionRow {
  return {
    type: 1,
    components: [
      button(owner, 'alpha_loss', m.id, m.version, 'Alpha lost', m.state !== 'playing', 4),
      button(owner, 'beta_loss', m.id, m.version, 'Beta lost', m.state !== 'playing', 4),
      button(owner, 'draw', m.id, m.version, 'Draw', m.state !== 'playing'),
      button(owner, 'cancel', m.id, m.version, 'Cancel match', false, 4),
    ],
  };
}
const rosterButtons = (owner: string, m: Match) => [
  button(owner, 'sub', m.id, m.version, 'Substitute'),
  button(owner, 'move', m.id, m.version, 'Move player'),
];
/** Organizer roster controls: replace a player, or move one to the other team. */
export function adminRosterRow(owner: string, m: Match): ActionRow {
  return { type: 1, components: rosterButtons(owner, m) };
}
const sideOf = (m: Match, id: string) => (m.teams[0].some((p) => p.id === id) ? 'Alpha' : 'Beta');
const menu = (
  custom_id: string,
  placeholder: string,
  options: StringSelect['options'],
): ActionRow => ({
  type: 1,
  components: [{ type: 3, custom_id, placeholder, min_values: 1, max_values: 1, options }],
});
/** The substitution and move steps. Every choice is rechecked when it is applied. */
function rosterStep(view: AdminView, request: AdminRequest, owner: string): Card {
  const m = view.selected!,
    target = m.roster.find((p) => p.id === request.target);
  const players = (to = false) =>
    m.roster.map((p) => ({
      label: p.name.slice(0, 100),
      value: p.id,
      description: `${sideOf(m, p.id)}${m.captains.includes(p.id) ? ' · captain' : ''}${to ? ` → ${sideOf(m, p.id) === 'Alpha' ? 'Beta' : 'Alpha'}` : ''}`,
    }));
  const components: ActionRow[] = [];
  let intro: string;
  if (request.op === 'move') {
    intro = 'Choose a player to move to the other team. Captains are chosen again by rating.';
    components.push(
      menu(`adm:${owner}:moveto:${m.id}:${m.version}`, 'Player to move', players(true)),
    );
  } else if (request.op === 'sub_out' && target) {
    intro = `Who takes <@${target.id}>’s place on ${sideOf(m, target.id)}? Choose someone waiting in ${text(view.queue.name)} or any server member.`;
    if (view.waitingPlayers.length)
      components.push(
        menu(
          `adm:${owner}:subin:${m.id}:${m.version}:${target.id}`,
          'Someone waiting in the queue',
          view.waitingPlayers.map((p) => ({ label: p.name.slice(0, 100), value: p.id })),
        ),
      );
    components.push({
      type: 1,
      components: [
        {
          type: 5,
          custom_id: `adm:${owner}:subany:${m.id}:${m.version}:${target.id}`,
          placeholder: 'Any server member',
          min_values: 1,
          max_values: 1,
        },
      ],
    });
  } else {
    intro = 'Choose the player to replace. Everyone else keeps their team.';
    components.push(
      menu(`adm:${owner}:subout:${m.id}:${m.version}`, 'Player to replace', players()),
    );
  }
  components.push({ type: 1, components: [button(owner, 'match', m.id, 0, 'Back')] });
  return {
    content: '',
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: request.op === 'move' ? 'Move a player' : 'Substitute a player',
        color: 0xe4a44a,
        description: `${intro}\n${matchLine(m)}\n${teams(m)}`,
      },
    ],
    components,
  };
}

export function adminPanelCard(
  view: AdminView,
  request: AdminRequest,
  settingsUrl: string,
  confirmation?: string,
  legacyPrivate = false,
): Card {
  const q = view.queue,
    m = view.selected,
    owner = legacyPrivate ? request.actor.id : 'public';
  const refresh = () => button(owner, m ? 'match' : 'view', m?.id ?? q.id, 0, 'Refresh panel');
  if (['sub', 'sub_out', 'move'].includes(request.op) && m) return rosterStep(view, request, owner);
  if (confirmation) {
    const labels: Record<string, string> = {
      clear: `Clear all ${view.waiting} waiting players from ${q.name}?`,
      alpha_loss: 'Record Alpha’s loss (Beta wins)?',
      beta_loss: 'Record Beta’s loss (Alpha wins)?',
      draw: 'Record a draw?',
      cancel: 'Cancel this match without changing ratings?',
      close_betting: 'Close betting for this match?',
    };
    const target = confirmation === 'clear' ? q.id : m!.id;
    const version = confirmation === 'clear' ? view.queueVersion : m!.version;
    return {
      content: '',
      allowed_mentions: { parse: [] },
      embeds: [
        {
          title: 'Confirm admin action',
          color: 0xe4a44a,
          description: `**${text(labels[confirmation])}**\n${confirmation === 'clear' ? 'Active matches are unaffected.' : `${matchLine(m!)}\n${teams(m!)}\n${['alpha_loss', 'beta_loss', 'draw'].includes(confirmation) ? 'This updates ratings, match history and applicable gold/betting settlements.' : confirmation === 'cancel' ? 'Open predictions are refunded.' : 'Players cannot place or cancel bets after closure.'}`}`,
        },
      ],
      components: [
        {
          type: 1,
          components: [
            button(owner, confirmation, target, version, 'Confirm', false, 4, true),
            { ...refresh(), label: 'Back' },
          ],
        },
      ],
    };
  }
  const components: ActionRow[] = [];
  if (view.queues.length > 1)
    components.push({
      type: 1,
      components: [
        {
          type: 3,
          custom_id: `adm:${owner}:selectq`,
          placeholder: 'Choose a queue',
          min_values: 1,
          max_values: 1,
          options: view.queues.slice(0, 25).map((q) => ({ label: q.name, value: q.id })),
        },
      ],
    });
  if (view.active.length > 1)
    components.push({
      type: 1,
      components: [
        {
          type: 3,
          custom_id: `adm:${owner}:selectm`,
          placeholder: 'Choose an ongoing match',
          min_values: 1,
          max_values: 1,
          options: view.active.map((m) => ({ label: `${m.id} · ${status(m)}`, value: m.id })),
        },
      ],
    });
  components.push({
    type: 1,
    components: [
      button(
        owner,
        'start',
        q.id,
        view.queueVersion,
        'Start queue',
        !q.enabled || view.waiting < 2,
        3,
      ),
      button(owner, 'queue', q.id, view.queueVersion, 'Refresh queue card'),
      button(owner, 'clear', q.id, view.queueVersion, 'Clear queue', !view.waiting, 4),
      refresh(),
      ...(request.manager
        ? [{ type: 2 as const, style: 5, label: 'Settings', url: settingsUrl }]
        : []),
    ],
  });
  if (m && ['check_in', 'playing'].includes(m.state)) {
    components.push(adminResultRow(owner, m));
    components.push({
      type: 1,
      components: [
        button(owner, 'recover', m.id, m.version, 'Refresh match card'),
        ...(m.queue.modules.predictions
          ? [button(owner, 'close_betting', m.id, m.version, 'Close betting')]
          : []),
        ...rosterButtons(owner, m),
      ],
    });
  }
  return {
    content: '',
    allowed_mentions: { parse: [] },
    components,
    embeds: [
      {
        title: `${q.name} · Admin`,
        color: 0xb9e77c,
        description: [
          `**Queue:** ${view.waiting}/${q.size} waiting · ${!q.enabled ? 'Paused' : view.held ? 'Waiting for a fresh join' : 'Open'}`,
          `Automatic start: ${(q.autoStart ?? true) ? 'on' : 'off'} · Check-in: ${q.checkIn.enabled ? duration(q.checkIn.seconds) : 'off'}`,
          `${(q.earlyStart ?? 'moderators') === 'anyone' ? 'Anyone' : 'Organizers and bot moderators'} can start before the queue is full, with at least two waiting players. Odd counts use uneven teams.`,
          'The losing captain reports with Report result → We lost on the match card, or their own team’s loss here. Clearing, other results, cancellation, closing betting, substitutions and moves need an administrator or moderator. Fixing a recorded result needs Manage Server (/manage or the web console).',
          `**Latest match**\n${view.latest ? matchLine(view.latest) : 'No matches yet.'}`,
          ...(view.queues.length > 25
            ? ['Use `/admin queue:name` to select queues beyond this menu.']
            : []),
        ].join('\n\n'),
      },
      ...(m
        ? [
            {
              title: 'Selected match',
              color: 0x729bd3,
              description: `${matchLine(m)}\n${teams(m)}`,
            },
          ]
        : []),
      {
        title: 'Last 5 completed matches',
        color: 0x729bd3,
        description: view.recent.map(matchLine).join('\n') || 'No completed matches yet.',
      },
    ],
  };
}
