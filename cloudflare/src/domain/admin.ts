import { z } from 'zod';
import { snowflake, type Queue, type Settings } from './config';
import { personSchema, type Match } from './play';

export const adminRequestSchema = z
  .object({
    id: snowflake,
    actor: personSchema,
    manager: z.boolean(),
    channelId: snowflake,
    queue: z.string().max(100).optional(),
    matchId: z.uuid().optional(),
    op: z.enum([
      'view',
      'match',
      'start',
      'clear',
      'queue',
      'alpha_loss',
      'beta_loss',
      'draw',
      'cancel',
      'recover',
      'close_betting',
      'sub',
      'sub_out',
      'sub_in',
      'move',
      'move_to',
    ]),
    version: z.number().int().nonnegative().optional(),
    confirm: z.boolean().optional(),
    /** The roster player a substitution or move applies to. */
    target: snowflake.optional(),
    replacement: personSchema.optional(),
  })
  .strict();
export type AdminRequest = z.infer<typeof adminRequestSchema>;
export type AdminView = {
  queue: Queue;
  canModerate: boolean;
  queues: { id: string; name: string }[];
  waiting: number;
  held: boolean;
  queueVersion: number;
  /** Eligible waiting players, the first choices offered as a substitute. */
  waitingPlayers: { id: string; name: string }[];
  latest: Match | null;
  recent: Match[];
  active: Match[];
  selected: Match | null;
};
/** Moderators: the community's moderator roles plus the queue's own bot moderator roles. */
export const moderatorRoles = (
  settings: Pick<Settings, 'moderatorRoles'>,
  q?: Pick<Queue, 'adminRoles'>,
) => [...new Set([...(settings.moderatorRoles ?? []), ...(q?.adminRoles ?? [])])];
export const moderates = (
  settings: Pick<Settings, 'moderatorRoles'>,
  q: Pick<Queue, 'adminRoles'> | undefined,
  roles: string[] | undefined,
) => moderatorRoles(settings, q).some((id) => roles?.includes(id));
export const adminAllowed = (
  q: Queue,
  request: AdminRequest,
  settings: Pick<Settings, 'moderatorRoles'> = {},
) => request.manager || moderates(settings, q, request.actor.roles);
export const queueAdminOps = new Set(['view', 'start', 'clear', 'queue']);
/** Substitution and move steps; the *_in and *_to choices apply the change. */
export const rosterAdminOps = new Set(['sub', 'sub_out', 'sub_in', 'move', 'move_to']);
export const confirmedAdminOps = new Set([
  'clear',
  'alpha_loss',
  'beta_loss',
  'draw',
  'cancel',
  'close_betting',
]);
