#!/usr/bin/env python3
"""Export one Discord server's pickup history from the old NammaAoe2Bot database.

Writes one gzip-compressed JSON file that the RTS Pickup web console imports
(Players -> Import players -> Move from the old NammaAoe2Bot). The full owner
procedure is cloudflare/docs/migrate-from-old-bot.md.

    RTS_EXPORT_DATABASE_URL='mysql://user:pass@host:port/railway' \\
        python3 scripts/export_for_rts_pickup.py --guild 123456789012345678 --dry-run

Read-only by construction. The connection runs one READ ONLY transaction with a
consistent snapshot (so every section describes the same moment), every query
goes through ReadOnlyReader.select(), which refuses anything that is not a single
SELECT, and the transaction is rolled back at the end. Nothing from the bot's
runtime is imported: no migrations, no ensure_table, no writes.

What is exported, per chosen guild (and optionally only some of its channels):
players and their current rating, every match ever recorded, every rating change
with before/after values, AoE2 profile links (`identities`), civilization picks
(`civ_picks`), and AoE2 match IDs from `lobbies` and `match_replays`. All IDs are
written as strings because Discord IDs do not fit a JavaScript number.
"""
import argparse
import gzip
import hashlib
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import unquote, urlparse

FORMAT = "nammaoe2bot-export"
SCHEMA_VERSION = 1
TOOL = "scripts/export_for_rts_pickup.py"
URL_VARIABLES = ("RTS_EXPORT_DATABASE_URL", "MYSQL_PUBLIC_URL", "MYSQL_URL", "DB_URI")
CORE_TABLES = ("channel_settings", "queue_settings", "player_ratings", "matches", "match_players", "rating_history")
OPTIONAL_TABLES = ("identities", "civ_picks", "lobbies", "match_replays")
NOTES = [
    "The old bot deletes undone matches and never stores cancelled ones, so neither can be exported.",
    "Unranked matches have no recorded winner; they are exported with result 'unranked'.",
    "Gold, bets, quizzes, replay statistics and channel settings are not part of this export.",
]
MYSQL_TABLES_SQL = "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE()"


class ReadOnlyReader:
    """Runs SELECT statements on a DB-API cursor that returns dict rows, and nothing else."""

    def __init__(self, cursor, tables_sql=MYSQL_TABLES_SQL):
        self.cursor = cursor
        self.tables_sql = tables_sql

    def select(self, sql, args=()):
        statement = sql.strip()
        if not statement.upper().startswith("SELECT") or ";" in statement.rstrip(";"):
            raise ValueError("export_for_rts_pickup only runs single SELECT statements")
        self.cursor.execute(statement, tuple(args))
        return [dict(row) for row in self.cursor.fetchall()]

    def tables(self):
        return {str(row["name"]) for row in self.select(self.tables_sql)}


def connection_settings(environ, variable=None):
    """Connection keyword arguments from a mysql:// URL, and the variable it came from."""
    names = (variable,) if variable else URL_VARIABLES
    for name in names:
        uri = environ.get(name)
        if not uri:
            continue
        parsed = urlparse(uri)
        if parsed.scheme not in ("mysql", "mysql+pymysql", "mysql+aiomysql"):
            raise SystemExit(f"{name} must be a mysql:// URL.")
        if not parsed.hostname or not parsed.path.strip("/"):
            raise SystemExit(f"{name} must name a host and a database, for example mysql://user:pass@host:3306/railway.")
        return dict(
            host=parsed.hostname,
            port=parsed.port or 3306,
            user=unquote(parsed.username or ""),
            password=unquote(parsed.password or ""),
            database=unquote(parsed.path.lstrip("/")),
        ), name
    raise SystemExit(
        "Set RTS_EXPORT_DATABASE_URL to the old database's public mysql:// URL "
        "(Railway: MySQL service -> Connect -> Public network), or run through `railway run`."
    )


def to_ms(value):
    """Unix seconds (or milliseconds) to milliseconds; None for missing or zero."""
    if value is None:
        return None
    number = int(value)
    if number <= 0:
        return None
    return number if number > 100_000_000_000 else number * 1000


def text_id(value):
    return None if value is None else str(int(value))


def as_json(raw):
    if raw is None:
        return {}
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, (bytes, bytearray)):
        raw = raw.decode("utf-8")
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def holes(values):
    return ",".join(["%s"] * len(values))


def find_channels(reader, guild_id, wanted, tables):
    """The guild's pickup channels: channel_settings rows whose stored guild is this guild,
    plus any channel enrolled under the guild in community_channels."""
    enrolled = set()
    if {"communities", "community_channels"} <= tables:
        enrolled = {
            int(row["channel_id"])
            for row in reader.select(
                "SELECT cc.channel_id FROM community_channels cc "
                "JOIN communities c ON c.community_id = cc.community_id WHERE c.guild_id = %s",
                [guild_id],
            )
        }
    found = []
    for row in reader.select("SELECT channel_id, cfg_info, cfg_data FROM channel_settings ORDER BY channel_id"):
        info, data = as_json(row["cfg_info"]), as_json(row["cfg_data"])
        channel = int(row["channel_id"])
        in_guild = str(info.get("guild_id")) == str(guild_id) or channel in enrolled
        if wanted and channel not in wanted:
            continue
        if not wanted and not in_guild:
            continue
        if wanted and info.get("guild_id") is not None and not in_guild:
            raise SystemExit(f"Channel {channel} belongs to another Discord server ({info.get('guild_id')}).")
        ladder = data.get("rating_channel") or channel
        found.append(dict(
            id=str(channel),
            name=info.get("channel_name"),
            guildName=info.get("guild_name"),
            ladder=str(int(ladder)),
            ratingSystem=data.get("rating_system") or "AoE2",
        ))
    if wanted:
        missing = sorted(set(wanted) - {int(c["id"]) for c in found})
        if missing:
            raise SystemExit(f"No pickup channel settings for channel(s): {', '.join(map(str, missing))}.")
    return found


def collect(reader, guild_id, channel_ids=None, now=None):
    """Read everything for one guild and return the export bundle as a dict."""
    now = now or datetime.now(timezone.utc)
    tables = reader.tables()
    missing = [t for t in CORE_TABLES if t not in tables]
    if missing:
        raise SystemExit(f"This database is missing {', '.join(missing)}; is it the old bot's database?")
    channels = find_channels(reader, int(guild_id), set(map(int, channel_ids or [])), tables)
    if not channels:
        raise SystemExit(f"No pickup channels were found for Discord server {guild_id}. Check --guild, or pass --channel.")
    channel_ids = [int(c["id"]) for c in channels]
    ladder_of = {int(c["id"]): c["ladder"] for c in channels}
    ladder_ids = sorted({int(c["ladder"]) for c in channels})
    in_channels = holes(channel_ids)
    in_ladders = holes(ladder_ids)
    match_scope = f"SELECT match_id FROM matches WHERE channel_id IN ({in_channels})"
    source_counts = {}
    skipped = {}

    def read(table, sql, args):
        rows = reader.select(sql, args)
        source_counts[table] = source_counts.get(table, 0) + len(rows)
        return rows

    def skip(reason, n=1):
        skipped[reason] = skipped.get(reason, 0) + n

    queue_names = {
        int(row["queue_id"]): as_json(row["cfg_data"]).get("name")
        for row in read(
            "queue_settings",
            f"SELECT queue_id, channel_id, cfg_data FROM queue_settings WHERE channel_id IN ({in_channels})",
            channel_ids,
        )
    }
    players = []
    for row in read(
        "player_ratings",
        "SELECT channel_id, user_id, nick, is_hidden, rating, deviation, wins, losses, draws, streak, "
        f"last_ranked_match_at FROM player_ratings WHERE channel_id IN ({in_ladders}) ORDER BY channel_id, user_id",
        ladder_ids,
    ):
        unrated = row["rating"] is None
        players.append(dict(
            ladder=text_id(row["channel_id"]),
            userId=text_id(row["user_id"]),
            name=row["nick"],
            rating=None if unrated else int(row["rating"]),
            deviation=None if unrated or row["deviation"] is None else int(row["deviation"]),
            wins=int(row["wins"] or 0),
            losses=int(row["losses"] or 0),
            draws=int(row["draws"] or 0),
            streak=int(row["streak"] or 0),
            hidden=bool(row["is_hidden"]),
            lastRankedAt=to_ms(row["last_ranked_match_at"]),
        ))
    rosters = {}
    for row in read(
        "match_players",
        "SELECT match_id, user_id, nick, team FROM match_players "
        f"WHERE match_id IN ({match_scope}) ORDER BY match_id, team, user_id",
        channel_ids,
    ):
        team = None if row["team"] is None else int(row["team"])
        rosters.setdefault(int(row["match_id"]), []).append(dict(
            userId=text_id(row["user_id"]),
            name=row["nick"],
            team=team if team in (0, 1) else None,
        ))
    matches = []
    for row in read(
        "matches",
        "SELECT match_id, channel_id, queue_id, queue_name, reported_at, ranked, winner, alpha_score, beta_score, maps "
        f"FROM matches WHERE channel_id IN ({in_channels}) ORDER BY match_id",
        channel_ids,
    ):
        match_id = int(row["match_id"])
        winner = None if row["winner"] is None else int(row["winner"])
        if not row["ranked"]:
            result = "unranked"
        elif winner is None:
            result = "draw"
        else:
            result = "alpha" if winner == 0 else "beta"
        queue_id = row["queue_id"]
        scores = None
        if row["alpha_score"] is not None and row["beta_score"] is not None:
            scores = [int(row["alpha_score"]), int(row["beta_score"])]
        matches.append(dict(
            matchId=str(match_id),
            channelId=text_id(row["channel_id"]),
            ladder=ladder_of[int(row["channel_id"])],
            queueKey=str(int(queue_id)) if queue_id is not None else f"name:{row['queue_name'] or 'unknown'}",
            queueName=(queue_names.get(int(queue_id)) if queue_id is not None else None) or row["queue_name"],
            reportedAt=to_ms(row["reported_at"]),
            ranked=bool(row["ranked"]),
            result=result,
            scores=scores,
            maps=[m.strip() for m in (row["maps"] or "").split("\n") if m.strip()],
            players=rosters.get(match_id, []),
        ))
    rating_changes = []
    for row in read(
        "rating_history",
        "SELECT id, channel_id, user_id, at, rating_before, rating_change, deviation_before, deviation_change, "
        f"match_id, reason FROM rating_history WHERE channel_id IN ({in_ladders}) ORDER BY id",
        ladder_ids,
    ):
        if row["rating_before"] is None:
            skip("ratingChangesWithoutValues")
            continue
        before = int(row["rating_before"])
        deviation = int(row["deviation_before"] or 0)
        rating_changes.append(dict(
            id=str(int(row["id"])),
            ladder=text_id(row["channel_id"]),
            userId=text_id(row["user_id"]),
            matchId=text_id(row["match_id"]),
            at=to_ms(row["at"]),
            before=before,
            after=before + int(row["rating_change"] or 0),
            deviationBefore=deviation,
            deviationAfter=deviation + int(row["deviation_change"] or 0),
            reason=row["reason"],
        ))
    # identities is one table for every community the old bot served; keep only this guild's people.
    people = {p["userId"] for p in players} | {
        p["userId"] for m in matches for p in m["players"]
    }
    profile_links = []
    if "identities" in tables:
        for row in read(
            "identities",
            "SELECT profile_id, user_id, aoe2_name, confidence, bound_at, last_seen_at FROM identities "
            "WHERE user_id IS NOT NULL ORDER BY profile_id",
            [],
        ):
            user = text_id(row["user_id"])
            if user not in people:
                continue
            profile_links.append(dict(
                userId=user,
                profileId=str(int(row["profile_id"])),
                name=row["aoe2_name"],
                confidence=row["confidence"],
                boundAt=to_ms(row["bound_at"]) or to_ms(row["last_seen_at"]),
            ))
        source_counts["identities"] = len(profile_links)
    civ_picks = []
    if "civ_picks" in tables:
        for row in read(
            "civ_picks",
            "SELECT id, bot_match_id, user_id, civ, replay_match_id, at FROM civ_picks "
            f"WHERE bot_match_id IN ({match_scope}) ORDER BY id",
            channel_ids,
        ):
            if row["user_id"] is None or not (row["civ"] or "").strip():
                skip("civPicksWithoutPlayer")
                continue
            civ_picks.append(dict(
                id=str(int(row["id"])),
                matchId=str(int(row["bot_match_id"])),
                userId=text_id(row["user_id"]),
                civ=row["civ"].strip(),
                aoe2MatchId=text_id(row["replay_match_id"]),
                at=to_ms(row["at"]),
            ))
    lobbies = []
    if "lobbies" in tables:
        for row in read(
            "lobbies",
            "SELECT match_id, aoe2_game_id, status, launched_at, map_name FROM lobbies "
            f"WHERE match_id IN ({match_scope}) ORDER BY id",
            channel_ids,
        ):
            lobbies.append(dict(
                matchId=str(int(row["match_id"])),
                aoe2MatchId=text_id(row["aoe2_game_id"]),
                status=row["status"],
                launchedAt=to_ms(row["launched_at"]),
                map=row["map_name"],
            ))
    replays = []
    if "match_replays" in tables:
        for row in read(
            "match_replays",
            f"SELECT match_id, replay_match_id FROM match_replays WHERE match_id IN ({match_scope}) "
            "ORDER BY match_id, replay_match_id",
            channel_ids,
        ):
            replays.append(dict(matchId=str(int(row["match_id"])), aoe2MatchId=str(int(row["replay_match_id"]))))
    for table in OPTIONAL_TABLES:
        if table not in tables:
            skip(f"missingTable:{table}")
    ladders = []
    for ladder in ladder_ids:
        members = [c for c in channels if c["ladder"] == str(ladder)]
        own = next((c for c in channels if c["id"] == str(ladder)), None)
        ladders.append(dict(
            id=str(ladder),
            ratingSystem=(own or members[0])["ratingSystem"],
            channels=[c["id"] for c in members],
        ))
    queues = {}
    for m in matches:
        q = queues.setdefault(m["queueKey"], dict(key=m["queueKey"], name=m["queueName"], ladder=m["ladder"], matches=0))
        q["matches"] += 1
    guild_name = next((c["guildName"] for c in channels if c.get("guildName")), None)
    return dict(
        format=FORMAT,
        schemaVersion=SCHEMA_VERSION,
        manifest=dict(
            tool=TOOL,
            exportedAt=now.strftime("%Y-%m-%dT%H:%M:%SZ"),
            exportedAtMs=int(now.timestamp() * 1000),
            guild=dict(id=str(int(guild_id)), name=guild_name),
            channels=[{k: c[k] for k in ("id", "name", "ladder", "ratingSystem")} for c in channels],
            ladders=ladders,
            queues=sorted(queues.values(), key=lambda q: (-q["matches"], q["key"])),
            counts=dict(
                players=len(players),
                matches=len(matches),
                ratingChanges=len(rating_changes),
                profileLinks=len(profile_links),
                civPicks=len(civ_picks),
                lobbies=len(lobbies),
                replays=len(replays),
            ),
            sourceCounts=source_counts,
            skipped=skipped,
            notes=NOTES,
        ),
        players=players,
        matches=matches,
        ratingChanges=rating_changes,
        profileLinks=profile_links,
        civPicks=civ_picks,
        lobbies=lobbies,
        replays=replays,
    )


def summary(bundle):
    manifest = bundle["manifest"]
    lines = [f"Discord server {manifest['guild']['id']} ({manifest['guild']['name'] or 'name unknown'})"]
    for c in manifest["channels"]:
        lines.append(f"  channel {c['id']} #{c['name'] or '?'}  rating ladder {c['ladder']} ({c['ratingSystem']})")
    lines.extend(f"  {key}: {value}" for key, value in manifest["counts"].items())
    for key, value in manifest["skipped"].items():
        lines.append(f"  not exported ({key}): {value}")
    return "\n".join(lines)


def default_name(bundle):
    stamp = bundle["manifest"]["exportedAt"].replace("-", "").replace(":", "").replace("T", "-").rstrip("Z")
    return f"rts-pickup-export-{bundle['manifest']['guild']['id']}-{stamp}.json.gz"


def write_bundle(bundle, output):
    """Write atomically; return (path, bytes, sha256). A directory gets the default file name."""
    path = Path(output) if output else Path.cwd()
    if path.is_dir():
        path = path / default_name(bundle)
    data = gzip.compress(json.dumps(bundle, ensure_ascii=False, separators=(",", ":")).encode("utf-8"), mtime=0)
    temporary = path.with_name(path.name + ".partial")
    temporary.write_bytes(data)
    os.replace(temporary, path)
    return path, len(data), hashlib.sha256(data).hexdigest()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--guild", required=True, type=int, help="Discord server (guild) ID to export")
    parser.add_argument(
        "--channel", action="append", default=[], type=int,
        help="Only this pickup channel ID (repeat for several). Default: every channel of the server.",
    )
    parser.add_argument("--output", help="File or directory for the .json.gz (default: current directory)")
    parser.add_argument("--dry-run", action="store_true", help="Print counts per section; write nothing")
    parser.add_argument("--database-url-env", help=f"Read the URL from this variable (default: first of {', '.join(URL_VARIABLES)})")
    args = parser.parse_args(argv)
    settings, variable = connection_settings(os.environ, args.database_url_env)
    try:
        import pymysql
        import pymysql.cursors
    except ImportError:
        raise SystemExit("PyMySQL is missing. Install it with: python3 -m pip install 'aiomysql==0.3.2'")
    print(f"Connecting to {settings['host']}:{settings['port']}/{settings['database']} using ${variable} (read-only)...", file=sys.stderr)
    connection = pymysql.connect(
        **settings, charset="utf8mb4", cursorclass=pymysql.cursors.DictCursor,
        connect_timeout=20, read_timeout=900, autocommit=False,
    )
    try:
        with connection.cursor() as cursor:
            # One snapshot for every section; the server rejects any write inside it.
            cursor.execute("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY")
            bundle = collect(ReadOnlyReader(cursor), args.guild, args.channel)
    finally:
        connection.rollback()
        connection.close()
    print(summary(bundle))
    if args.dry_run:
        print("Dry run: nothing was written.")
        return 0
    path, size, digest = write_bundle(bundle, args.output)
    print(f"Wrote {path} ({size / 1_048_576:.1f} MB, sha256 {digest}).")
    print("Upload it in the RTS Pickup console: Players -> Import players -> Move from the old NammaAoe2Bot.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
