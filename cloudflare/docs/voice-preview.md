# Queue voice previews — 0.12.1

Enable **Voice presence → Show up to five people…** in a queue's organizer settings. The existing queue card gains an italic voice list in an indented block at the bottom, visually separate from the normal queue roster. It has no extra heading or Community Games footer. The bot's Discord application name is unchanged.

The list includes up to five verified human members currently in public voice or stage channels in the same server. It excludes anyone waiting in any queue, playing in an active match, or under a local queue restriction. Names render as mentions with `allowed_mentions.parse: []`, so they do not notify anyone. Channels with a View Channel denial in any overwrite are conservatively excluded; the adapter does not reveal occupants of restricted rooms.

“Recent” means the latest observed voice join or move, not the date a member joined the server. Mute/deafen changes do not reorder people. Discord provides no original join time for occupants already present when the connection starts: these follow observed joins in stable user-ID order. After an unresumable restart, ordering starts again from the fresh snapshot.

Enabled queues with a published card share a five-minute refresh per community **while one of them is in use**: from a join, leave, card publication or match change until 6 hours after the last one. (Queue cards no longer use this window; see [queue cards](queue-cards.md).) New, unpublished or idle queues do not start or renew the connection; the next activity starts it again, so the first refresh after a quiet period may find the list warming up. Queue actions immediately filter newly queued players out of that queue's cached preview. Departures, other queues' changes and new voice arrivals appear on the next refresh. Changed lists use the same edit/replacement policy as roster updates: edited in place while the card is at the bottom. Unchanged lists generate no Discord history/edit calls. Empty or unavailable voice lists are hidden completely, with no placeholder text. The voice section appears only when there are eligible names to show. Initial connection startup may take one refresh cycle.

## Ping button

Queues with voice previews show **Join**, **Leave** and **Ping**. Any member who meets the queue’s restrictions can press Ping; organizers can also invite players. It posts a new message asking eligible public voice participants to join soon, with explicit user mentions and a Join button. The displayed preview stays quiet; notifications happen only when someone presses Ping.

Ping uses the live Gateway snapshot across public voice/stage channels in that server, not the five-name preview cache. It excludes bots, unknown identities, restricted rooms, players waiting in any queue, active players, pending automatic returns, locally restricted users and anyone who fails the queue’s role requirements. Role-gated queues verify member roles with Discord and stop on API failure/rate limits. Large recipient lists use batches of at most 50 mentions to stay within Discord’s message limits; the preview’s five-person limit does not truncate invitations.

A five-minute cooldown is shared across queues in the community. A recent `/manage queue rally` also counts toward this cooldown. The caller receives no private success message; cooldowns and errors appear privately without editing or deleting the public card. Rally is an organizer tool under `/manage queue rally`.

Interaction IDs deduplicate repeat clicks. Recipients and queue availability are checked again immediately before posting. Departed, queued, playing or otherwise ineligible recipients are removed; empty groups are discarded. Paused/full queues, disconnected feeds and invitations older than 30 seconds are not sent. Delivery uses persistent nonces and receipt reconciliation to avoid repeating a notification after a lost HTTP response. Accepted invitations and their recipients are recorded in the existing `rally_runs` and `control_audit` tables; no SQL migration or settings change is needed. Before downgrading to a release without Ping, drain or expire all pending `ping:` outbox entries while running the current version: older delivery code does not recheck these recipients. Automated coverage lives in `tests/queue-ping.test.ts` and the signed interaction tests.

## Connection and permissions

One `VoicePresence` Durable Object owns the outbound Discord Gateway connection for the entire bot installation. It uses only the unprivileged Guilds, Guild Voice States and Guild Messages intents (641), and processes no voice audio. Guild Messages lets [queue cards](queue-cards.md) stay at the bottom of active queue channels: without the privileged Message Content intent, message events carry no text, embeds or attachments, and the object forwards only the channel, message ID, author ID and nonce of messages in channels a community has leased. Every other message event is discarded on arrival. The same socket serves `/manage queue rally`. The current adapter requires one shard; deployments requiring multiple shards are rejected pending a reviewed sharding implementation.

Preview refreshes renew a ten-minute lease. Rally requests renew a one-hour lease. A community with an active queue (someone waiting, or a match in check-in or playing) renews a five-minute queue-card lease every two minutes and releases it on the first tick after its queues are idle. Once no lease of any kind remains, a one-minute maintenance alarm closes the socket. Pausing a queue or disabling its preview removes its list and refresh clock. Read-only recovery copies never subscribe. A Gateway disconnect makes the snapshot unavailable until reconnect/resume; the connection respects Discord session-start limits and heartbeat acknowledgements.

No new credentials or privileged intents are needed, and nothing changes in the Discord developer portal: Guild Messages is a standard intent, and only Presence, Server Members and Message Content have switches there. The bot still needs View Channel, Read Message History, Send Messages and Embed Links for its queue cards. The source voice channel must be visible to everyone, with no View Channel denials in its overwrites.

## Cost estimate

Cloudflare outbound WebSockets cannot hibernate. At the published 0.128 GB Durable Object allocation, a continuously connected 30-day month uses **331,776 GB-seconds**; staging measured about 11,000 GB-seconds a day for one test community when the lease was renewed around the clock. The connection is held only while a lease remains: a voice-preview queue in use plus the 6-hour tail and the ten-minute lease, or any active queue (see [queue cards](queue-cards.md), about 461 GB-seconds per connected hour). A community with voice previews playing 3 hours each evening keeps it open about 9 hours a day, roughly 125,000 GB-seconds/month, and none on days nobody plays. The Workers Paid plan starts at **$5/month** and includes **400,000 GB-seconds/month across the account**. Other objects, including the AoE2 feed, share this allowance. Excess duration is rounded up to million-GB-second units at **$12.50 per unit**. This is a usage estimate, not an account bill or a promise of zero extra charges.

Five-minute refreshes add at most **8,640 per community per 30-day month** (about 3,240 for 3 hours of play a day), or 86,400 for ten communities in use around the clock. Multiple queues in one community share a refresh; only changed cards invoke Discord. The shared Gateway also has a one-minute maintenance alarm (43,200/month), incoming events and heartbeat traffic. Request and SQLite operations use their own allowances and rates. Ten communities using one bot do not create ten continuously billed sockets; ten independent bot installations do.

Sources, checked 2026-10-27: [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) and [WebSocket guidance](https://developers.cloudflare.com/durable-objects/best-practices/websockets/). Check the account usage before expanding the rollout.

## Operator rollout and recovery

The normal organizer save supports `queue.voicePreview` as an optional boolean, off by default. For the existing staging deployment, an OPS-authenticated narrow rollout endpoint accepts:

```http
POST /ops/communities/GUILD_ID/features/voice-preview
Content-Type: application/json

{"expectedRevision":70,"queueIds":["QUEUE_UUID"],"enabled":true,"apply":false}
```

Preview first, then submit the same revision and selection with `apply:true`. Only existing enabled queues may be activated. Set `enabled:false` to disable. Stale revisions, production, recovery copies and arbitrary settings are rejected. Changes are audited and do not alter queued players, matches, ratings or wallets. Unchanged queues are not republished during this operation. `GET /ops/voice` reports connection health and lease status without starting the connection or extending its lease. Never put OPS credentials in URLs or shared logs.

The derived public-voice snapshot and its refresh deadline live in Community Durable Object KV (`queueVoice`); the connection leases live in VoicePresence KV (`wantedUntil`, and `queueWatches` for queue cards). These caches are not part of the SQL backup and are safe to rebuild. No SQL schema migration is needed (epoch 7). Older releases reject the new JSON setting: before a downgrade, remove every `voicePreview` key through a reviewed settings update while still running a compatible version, and verify no preview alarm remains. Prefer a compatible forward repair during active games.

`tests/alarm-budget.test.ts` covers releasing and renewing the lease with queue activity. `tests/voice-preview.test.ts` covers filtering, ordering, five-minute scheduling, unchanged-list suppression, stale clearing, restart/lease behavior, paused and unpublished queues, bounded rollout authorization, and a mocked Gateway connection that stays alive past the handshake timeout and identifies with intents 641 and no privileged intent. Live deployment verification must separately confirm Gateway health and the actual Discord card.
