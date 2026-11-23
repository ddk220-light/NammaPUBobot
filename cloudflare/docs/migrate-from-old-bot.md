# Move your community from the old NammaAoe2Bot

This copies your server's history from the old bot (Python, MySQL on Railway) into RTS Pickup:
players with their exact current ratings, every recorded match, every rating change, AoE2 profile
links and civilization picks. It takes two steps: export a file from the old database on your
computer, then upload it in the RTS Pickup web console.

The old bot is never changed. The exporter only reads, and you can run the whole move as often as
you like: once now to test, and again at switch-over with a fresh export.

## What comes across

| From the old bot | In RTS Pickup |
|---|---|
| `player_ratings`: rating, deviation, wins, losses, draws, streak, hidden flag, last played | The player's rating record, **exactly as the old bot shows it** (nothing is recalculated) |
| `matches` + `match_players`: queue, time, teams, result | Finished matches in the match history, marked "Imported from the old bot (match #N)" |
| `rating_history`: every before/after rating and deviation | Rating history and charts, including decay, manual seeding and resets |
| `identities`: Discord ID ↔ AoE2 profile ID | A linked AoE2 profile, marked as imported and **declared** (not Steam-verified) |
| `civ_picks`: civilization per player per match | Played civilizations on the player's statistics page |
| `lobbies`, `match_replays`: AoE2 match IDs, map, launch time | Kept with each imported match for reference |

The old bot records no winner for unranked matches; they arrive without a result and do not
count towards wins or losses. Matches recorded without two teams (for example unranked
free-for-alls) and people the old bot knew only by nickname, with no Discord account, cannot be
represented: the review counts them, and such a player appears as "Deleted player" in their
matches.

Not moved: gold, bets and quizzes (gold has its own converter, see the operator guide), channel
and queue settings (set those up in the new console), replay statistics, and old identity
conflicts. The old bot deletes undone matches and never stores cancelled ones, so those cannot
be moved either.

## Before you start

1. In the new console, **Setup**: add the Age of Empires II game and at least one queue. Choose the
   same rating system as the old bot (AoE2 unless you changed it); the preview warns if they differ.
2. On your computer: Python 3.11 or newer and a copy of this repository (the release that contains
   `scripts/export_for_rts_pickup.py`).
3. Your Discord server ID: Discord → User Settings → Advanced → turn on **Developer Mode**, then
   right-click your server's icon → **Copy Server ID**.

## Step 1: export from the old database

### Get the database address from Railway

Railway dashboard → your bot's project → the **MySQL** service → **Connect** → **Public Network**
→ copy the connection URL. It looks like
`mysql://root:LongPassword@something.proxy.rlwy.net:12345/railway`. (The same value is the
`MYSQL_PUBLIC_URL` variable on the MySQL service's **Variables** tab. If there is no public URL,
open the MySQL service's **Settings → Networking** and enable the TCP proxy.)

Treat this URL like a password: do not paste it into chat or commit it.

### Install and run the exporter

From the repository root:

```sh
python3 -m venv .venv-export
. .venv-export/bin/activate              # Windows: .venv-export\Scripts\activate
python3 -m pip install 'aiomysql==0.3.2' # brings PyMySQL, which the exporter uses

export RTS_EXPORT_DATABASE_URL='mysql://root:…@….proxy.rlwy.net:12345/railway'
#   Windows PowerShell: $env:RTS_EXPORT_DATABASE_URL = 'mysql://…'

# 1. Check what would be exported. Nothing is written.
python3 scripts/export_for_rts_pickup.py --guild YOUR_SERVER_ID --dry-run

# 2. Write the file.
python3 scripts/export_for_rts_pickup.py --guild YOUR_SERVER_ID
```

Instead of copying the URL you can let the Railway CLI supply it
(`npm i -g @railway/cli`, then `railway login` and `railway link` to pick the bot's project):

```sh
railway run --service MySQL -- python3 scripts/export_for_rts_pickup.py --guild YOUR_SERVER_ID --dry-run
railway run --service MySQL -- python3 scripts/export_for_rts_pickup.py --guild YOUR_SERVER_ID
```

The exporter reads the first of `RTS_EXPORT_DATABASE_URL`, `MYSQL_PUBLIC_URL`, `MYSQL_URL` and
`DB_URI` that is set (`--database-url-env NAME` picks one explicitly). `MYSQL_URL` is Railway's
private address and only works inside Railway.

Options: `--channel CHANNEL_ID` (repeat for several) exports only those pickup channels; by default
every channel of the server is exported. `--output PATH` chooses the file or folder.

### What you get

The dry run prints the server, its channels and rating ladders, and how many players, matches,
rating changes, profile links, civilization picks and lobbies it found. The real run writes
**one file in the current folder**:

```
rts-pickup-export-YOUR_SERVER_ID-20261123-120000.json.gz
```

It prints the file size and SHA-256. The file contains Discord IDs, names and AoE2 profile IDs:
keep it private and delete it when you are done.

How it stays read-only: one `START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY` (so every
section describes the same moment, and the server itself refuses writes), then only `SELECT`
statements (the script refuses anything else), then a rollback. It does not import the bot, run
migrations or create tables. It is safe to run while the old bot is live.

## Step 2: import in the RTS Pickup console

1. Open the console → **Players** → **Move from the old NammaAoe2Bot**.
2. Choose the `.json.gz` file and the destination game, then **Preview move**. Nothing is imported
   yet.
3. Check **Where each old queue's matches go**. Each old queue is matched to the new queue with the
   same name, otherwise to the game's default queue. Choose **Do not import** to leave a queue out.
   Matches the old bot recorded without a queue ID appear as "(recorded by name only)". Changing a
   choice clears the preview: preview again.
4. Read the review: counts of new and updated players and matches, links that conflict, and notes on
   anything left out (for example matches without two teams, or players without a Discord account).
5. Press **Import N matches** and keep the tab open. The move is sent in parts of 400 matches. Imports
   are limited to 10 requests a minute per organizer, so after about ten parts the page shows
   "Waiting … s" and continues by itself. 3,500 matches take about two minutes.
6. When it says **Move complete**, the players page and statistics show the imported records.

If the move stops (closed tab, network error, a refused part), nothing is lost and nothing is
doubled: choose the same file, **Preview move** again, and the review says "Continue the move";
**Continue import** sends only the parts the server has not confirmed.

## Test now, switch over later

Import into your real community (or a scratch game) now and look around. At switch-over:

1. Tell players the old bot is closing; let running matches finish and stop new queues in the old
   bot.
2. Export again (Step 1). The new file has every match up to now.
3. Import it (Step 2). The preview shows what changes:
   - **Players** get the old bot's current rating, deviation, wins, losses, draws and streak. If
     someone already played matches in RTS Pickup, those matches stay in their history, but their
     current rating becomes the old bot's (the preview counts them).
   - **New matches** are added; matches imported last time are replaced, never duplicated.
   - Matches the old bot no longer has (undone there after your first import) are removed with
     their rating rows.
   - Imported matches you undid or re-reported in RTS Pickup are kept as corrected (the preview
     counts them). Make the same correction in the old bot, or redo it after the import.
   - Matches played in RTS Pickup itself are never touched.
4. Switch players over to RTS Pickup.

Exporting the same file twice is recognised: importing it again reports "Already imported".

## After the move

- **Profile links** arrive as declared links (`imported:nammaoe2bot:<how the old bot learned it>`),
  so lobby matching and civilization statistics work at once. They are not proof of ownership:
  players can still verify with `/profile verify`. A profile already linked to someone else in RTS
  Pickup is skipped (the review counts these); a player who already linked a different profile keeps
  theirs. When a player had several profiles in the old bot, the strongest, most recent binding is
  linked.
- **Civilizations** count through the player's linked profile. Picks of players without a link are
  not shown; once they link their profile, importing again brings those picks in.
- **Undo** of an imported match works like any other match: it reverses the old bot's recorded
  rating and deviation changes. A match for which the old bot has no rating change for every player
  cannot be undone here; its history note says so.
- Rank roles and nicknames follow the imported ratings through the usual background updates.

## Limits

One import holds up to 20,000 players, 20,000 profile links and 100,000 matches; the console reads
files up to 200 MB. Each request carries at most 400 matches (about 1 MB) or 4,000 rating changes,
well inside Cloudflare's request limits (about 0.4 s of work per part).

Full history makes the community's storage larger (about 4 KB per match, like a match played here).
The operator's rehearsal restore is bounded to 25 MB and 50,000 rows per table; a long history can
exceed it, so take the operational backup before the import as well as after.

## Privacy

A player who deletes their data in RTS Pickup is never brought back by a later import, from an
older or a newer export: the preview says "N players skipped because they deleted their data", and
their seats in shared matches stay anonymous ("Deleted player"). RTS Pickup keeps only a salted
hash of their Discord ID for this (the salt never leaves the community's storage); deleting the
whole community clears it. A deletion request for someone with no data here yet has nothing to
delete, so it is not remembered: import first, then handle such requests.

## Troubleshooting

| Message | What to do |
|---|---|
| `Set RTS_EXPORT_DATABASE_URL …` | The URL variable is not set in this terminal. |
| `PyMySQL is missing` | `python3 -m pip install 'aiomysql==0.3.2'` in the active environment. |
| `No pickup channels were found for Discord server …` | Wrong server ID, or old channels without a stored server: pass `--channel` IDs. |
| `Channel … belongs to another Discord server` | Remove that `--channel`. |
| Connection timed out | Use the **public** URL; check the TCP proxy is enabled. |
| "This file is not a supported old-bot export" | Use the exporter from the same release as the console. |
| "Settings or records changed after the preview" | Preview again, then import. |
| "N imported players are in an active match" | Let those matches finish, then preview and continue. |
| "This exact file was already imported" | Export again to bring newer matches. |

## For developers

- Exporter: `scripts/export_for_rts_pickup.py`; tests: `tests/test_export_for_rts_pickup.py` (they
  also regenerate `cloudflare/tests/fixtures/nammaoe2bot-export.json` with
  `UPDATE_RTS_EXPORT_FIXTURE=1`, which `cloudflare/tests/legacy-import.test.ts` imports).
- Bundle → plan and parts: `cloudflare/src/domain/legacy-import.ts` (shared by console and Worker).
- Session: `cloudflare/src/storage/legacy-import.ts`; routes under
  `/api/communities/:guild/import/legacy/` (`preview`, `start`, `:session/chunk`,
  `:session/commit`, `GET :session`), all organizer-only and in the import rate-limit tier.
- Tables written: `profiles`, `player_meta`, `matches`, `participants`, `rating_changes` +
  `rating_details` (IDs `legacy:<prefix>:<old id>`, source `nammaoe2bot`), `played_selections`
  (provenance `imported:nammaoe2bot`), `profile_refs` + `profile_claims`, `imports`,
  `record_audit` (`legacy_import`). Additive: `legacy_import_sessions`, `legacy_import_staged`,
  `legacy_import_rows` (old ID → local row, with AoE2 match IDs and map per match). No schema
  version change.
