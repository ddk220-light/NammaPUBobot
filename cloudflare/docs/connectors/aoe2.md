# AoE2 Definitive Edition / Companion

The existing Companion integration remains the AoE2 provider. The updated observer is gated by `CONNECTOR_ACCEPTED_GAMES=aoe2` until controlled 1v1 and team acceptance is recorded. The deterministic test environment enables that gate solely for synthetic lifecycle tests; deployment configuration does not.

## Provider contract

| Operation            | Source                                                    | Mapping and limitations                                                                                                                                                                         |
| -------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public identity      | `https://data.aoe2companion.com/api/profiles/{profileId}` | Native `profileId`, display name and optional Steam64 crosswalk. Public existence does not prove account ownership.                                                                             |
| Public lobbies       | `wss://socket.aoe2companion.com/listen?handler=lobbies`   | Existing shared feed, bounded active leases and full snapshot handling. Absence is not start evidence.                                                                                          |
| Native match         | `/api/matches/{matchId}`                                  | Native ID, participants, teams, actual civilization, `won`, start/finish timestamps. Only coherent two-team outcomes prefill a suggestion.                                                      |
| Recent history       | `/api/matches?profile_ids={profileId}`                    | Ongoing (no finish time) and recent games, sorted by start; drives [automatic game attachment](#automatic-game-attachment). Missing history remains unknown.                                    |
| Recording references | Match participant `replay` flag                           | A true flag yields `https://aoe.ms/replay/?gameId=…&profileId=…`; false is unavailable and absent is unknown. Bytes are fetched only when a game turns on [Save replay files](#replay-archive). |

Elapsed duration is `(finished − started) / 1000` seconds. Simulation duration remains unknown; game speed is not used to invent it. Native lobby and match IDs share Companion's documented identity for this adapter; bot match UUIDs remain separate. Steam ownership is verified through OpenID, then matched to the exact Steam64 returned for a native profile. An unchecked declaration is never upgraded from name similarity.

## Findings corrected in this build

Read-only checks on 2026-10-28 established current public connectivity, but did not establish a real deployed bot lifecycle. Source inspection and implemented tests found two defects in the previous transport:

- The valid public profile sample was approximately 692 KB, exceeding the old 400 KB response cap. Profile reads now permit at most 2 MB; match reads retain the 400 KB cap.
- Cloudflare's actual `Request` implementation rejects `redirect: "error"`. The transport now uses `manual` and rejects redirect responses. A Workerd regression test validates the actual request options.

The old implementation also discarded winner/duration/replay evidence and could use provisional name associations for start-dependent behavior. The new binding records these facts, keeps name suggestions unconfirmed, and requires an exact declared roster/team match or explicit captain/organizer confirmation before start evidence affects predictions. Ratings still change only through captain reporting.

## Tests and recovery

```sh
npm run test:connectors
npx vitest run tests/lobby.test.ts tests/lobby-discovery.test.ts tests/aoe2-completion.test.ts
npm run provider:check -- --game aoe2 --output dist/aoe2-provider-check.json
```

[The dated metadata probe](evidence/2026-10-28-provider-check.json) passed profile, feed discovery, observation, match, history and replay-reference checks. A replay reference check validates metadata, not availability of replay bytes. Interactive Steam sign-in and controlled games remain pending in the [acceptance ledger](acceptance.md).

On a provider incident, set `CONNECTOR_DISABLED=aoe2` or disable the affected operation. `/ops/providers`, `/ops/aoe2/feed` and organizer connector diagnostics expose last success, failures and unresolved bindings without credentials or response bodies. Keep manual lobby facts, captain results and existing account links available. Restore through the additive backup workflow; never downgrade the database to remove a connector.

Sources: [Companion data API](https://data.aoe2companion.com/api/profiles/199325), [Companion project](https://github.com/aoe2companion/aoe2companion), [AoE short links](https://aoe.ms/), [baseline audit](baseline.md).

## Bounded live listings (2026-10-29)

Waiting-list browsing adds a short wildcard lease to the existing shared feed. Ongoing listing reads Companion's `ongoing-matches&verified=true` snapshot through the same application Durable Object, coalesces concurrent requests, and retains a short cache. It closes the capture socket on success/error within ten seconds and two MiB. This verified-player subset is not every game globally; at most 200 newest normalized observations are retained and views display ten. The decoder uses actual participant teams and reported civilizations, preserves unknown fields, rejects incomplete deltas/duplicate identities/future timestamps and excludes explicitly private or finished games. All bindings remain provisional until the normal roster/confirmation checks. Tests: `npm test -- tests/aoe2-ongoing.test.ts tests/feed-handshake.test.ts tests/lobby-discovery.test.ts`.

## Automatic game attachment

Typing a lobby ID is no longer needed. For every AoE2 match the bot looks up the **linked** players' ongoing and recent games (`historyLookup`, Companion's profile match list) and attaches the one game that fits the roster. It runs whether or not lobby tracking is on; turn it off per game with the _Recent match history_ connection (Advanced) or `CONNECTOR_DISABLED=aoe2.historyLookup`.

**Rule** (`src/domain/game-correlation.ts`). A provider game attaches to a bot match only when all of these hold:

- at least two roster players have a declared (never inferred) profile link, and **every** linked player is in the game, once;
- the game has exactly two teams, with the same sizes as the bot's Alpha and Beta;
- linked players of one bot side share one game team and the two sides use different teams; unlinked players simply fill the remaining slots, so they never block attachment;
- no remaining slot holds a profile that another community member (not on this roster) has declared — that is a different group's game;
- it started between the match's creation (minus two minutes) and the report (or now while playing);
- it is not attached to any other live or recorded match of this game (as an attached game, an observed lobby game or an active lobby binding).

When several games fit, the latest-started one wins (a remake replaces the abandoned first game); two different games with the same start stay unattached. A lobby a player attached by hand pins the choice to that lobby's game. A substitution drops the attached game and its civilizations, then looks again.

**Timing** (deadline rows on the community alarm; `src/storage/game-attach.ts`):

| When                       | Lookups                                                | Stops when                                          |
| -------------------------- | ------------------------------------------------------ | --------------------------------------------------- |
| Match starts playing       | 1, 4, 8, 12 and 16 minutes later                       | a game is attached, or the match leaves _playing_   |
| Result reported            | 2, 8 and 20 minutes after the report                   | the game is finished, linked civs and replays known |
| Daily sweep (`game-sweep`) | finished matches from the last 7 days still incomplete | the pass ends; re-armed daily while any need data   |

Each lookup reads one linked player's history (a second player's, preferably from the other side, only if the first fails or has no fitting game) plus, after the report, one `/matches/{id}` read if the attached game is not on that history page. A sweep pass looks up at most 4 matches per batch, batches 10 minutes apart, and at most 24 matches per day; matches with fewer than two linked players are skipped without a request. Cancelled, aborted and failed-check-in matches stop immediately.

Expected Companion reads: typically 4–8 per match (worst case 19), and at most about 72 per community per day for the sweep. All reads go through the shared `ProviderCoordinator` (at most four Companion requests per second for the whole installation, shared `Retry-After`/`retryAt`, local _throttled_ when its queue would exceed two seconds). A throttled lookup waits for the provider's delay; other failures wait for the next fixed lookup. History pages are bounded to 400 KB and are not cached.

**What is stored.** `match.game` (JSON on the match): native game ID, map, start/finish time, duration, each game player's civilization, team side and outcome, the linked Discord user where known, the provider winner and the replay references. Civilizations of linked players are written to `played_selections` (source `game:aoe2companion-history`), which `/profile show`, the web player page and civ statistics already read. Nothing writes a result: the card says _"The game shows Alpha won"_ and the losing captain still reports. Ratings, predictions and the end-of-game prompt are unchanged.

**Match card.** A few lines under the match description: `**Game 123** · Arabia · 34 min · [Replays](…)`, one line per side with each player's civilization (linked players as mentions, others by in-game name) and, once finished, the provider winner as information.

## Replay archive

The per-game setting **Save replay files** (organizer app → Games → lobby tracking details; `connector.saveReplays`) is **off by default**. When on, after a reported match's attached game has an available replay reference, one bounded background job downloads one file (a linked player's own recording first) and keeps it in R2 under `replays/<community>/<match>/aoe2-<game>-<profile>`, with its size and key on `match.game.replayFile`. The job runs one download per alarm, accepts only `https://aoe.ms/` links (up to three HTTPS redirects, 30-second timeout, 25 MB cap, HTML/JSON bodies rejected) and retries after 5 minutes, 30 minutes and 2 hours (longer if `Retry-After` says so) before recording the failure. aoe.ms rate-limits per IP; the retries are deliberately sparse.

The bucket binding is `REPLAYS` (`wrangler.jsonc`): `rts-pickup-replays-staging` and `rts-pickup-replays-production` must be created before deploying (`wrangler r2 bucket create …`); local development and tests use a simulated `rts-pickup-replays-local`. Without the binding the setting is inert and nothing errors.

**Storage cost** (Cloudflare R2 Standard pricing; confirm current rates before budgeting): storage US$0.015 per GB-month, writes (Class A) US$4.50 per million, reads (Class B) US$0.36 per million, no egress fees; each account's first 10 GB-month, 1 million Class A and 10 million Class B operations per month are free. An AoE2 team-game replay is typically 1–3 MB, so 1,000 saved matches are roughly 2 GB (about US$0.03 per month beyond the free tier). There is no automatic expiry yet: add an R2 lifecycle rule (for example, delete after 90 days) if retention should be bounded, and delete the `replays/<community>/` prefix when a community's data is erased.
