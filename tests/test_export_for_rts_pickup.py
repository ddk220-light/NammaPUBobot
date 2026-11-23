"""scripts/export_for_rts_pickup.py maps the old tables into the RTS Pickup bundle.

The old MySQL schema is reproduced in an in-memory SQLite database (only the columns the
exporter reads), behind a cursor that speaks the DB-API `%s` placeholder style and records
every statement. The bundle it produces is also the golden fixture the Cloudflare tests
import (cloudflare/tests/fixtures/nammaoe2bot-export.json), so the two sides cannot drift:
regenerate it with UPDATE_RTS_EXPORT_FIXTURE=1 after an intended mapping change.
"""
import contextlib
import gzip
import json
import os
import sqlite3
import sys
import types
from datetime import datetime, timezone
from pathlib import Path

import pytest

from scripts.export_for_rts_pickup import (
    FORMAT,
    ReadOnlyReader,
    collect,
    connection_settings,
    main,
    summary,
    write_bundle,
)

GUILD = 706320010368516198
OTHER_GUILD = 706320010368516199
PICKUP = 1559279290577850368  # its own rating channel
SECOND = 1559279290577850369  # rates into PICKUP
FOREIGN = 1559279290577850370  # another Discord server
BIG = 123456789012345679  # far above 2**53: must survive as an exact string
A, B, C, D = 100000000000000101, 100000000000000102, 100000000000000103, 100000000000000104
STRANGER = 100000000000000199
SYNTHETIC = -4242  # elo_sync's placeholder for a nick it could not resolve
NOW = datetime(2026, 11, 23, 12, 0, tzinfo=timezone.utc)
FIXTURE = Path(__file__).resolve().parent.parent / "cloudflare/tests/fixtures/nammaoe2bot-export.json"

SCHEMA = """
CREATE TABLE channel_settings (channel_id INTEGER PRIMARY KEY, cfg_info TEXT, cfg_data TEXT);
CREATE TABLE queue_settings (queue_id INTEGER PRIMARY KEY, channel_id INTEGER, cfg_data TEXT);
CREATE TABLE player_ratings (channel_id INTEGER, user_id INTEGER, nick TEXT, is_hidden INTEGER, rating INTEGER,
    deviation INTEGER, wins INTEGER, losses INTEGER, draws INTEGER, streak INTEGER, last_ranked_match_at INTEGER);
CREATE TABLE matches (match_id INTEGER PRIMARY KEY, channel_id INTEGER, queue_id INTEGER, queue_name TEXT,
    reported_at INTEGER, alpha_name TEXT, beta_name TEXT, ranked INTEGER, winner INTEGER, alpha_score INTEGER,
    beta_score INTEGER, maps TEXT);
CREATE TABLE match_players (match_id INTEGER, channel_id INTEGER, user_id INTEGER, nick TEXT, team INTEGER);
CREATE TABLE rating_history (id INTEGER PRIMARY KEY, channel_id INTEGER, user_id INTEGER, at INTEGER,
    rating_before INTEGER, rating_change INTEGER, deviation_before INTEGER, deviation_change INTEGER,
    match_id INTEGER, reason TEXT);
CREATE TABLE identities (profile_id INTEGER PRIMARY KEY, user_id INTEGER, aoe2_name TEXT, confidence TEXT,
    first_seen_at INTEGER, last_seen_at INTEGER, bound_at INTEGER);
CREATE TABLE civ_picks (id INTEGER PRIMARY KEY, channel_id INTEGER, replay_match_id INTEGER, aoe2_name TEXT,
    civ TEXT, at INTEGER, bot_match_id INTEGER, user_id INTEGER, nick TEXT, team INTEGER, result TEXT);
CREATE TABLE lobbies (id INTEGER PRIMARY KEY, aoe2_game_id INTEGER, channel_id INTEGER, match_id INTEGER,
    status TEXT, launched_at INTEGER, map_name TEXT, created_at INTEGER);
CREATE TABLE match_replays (community_id INTEGER, match_id INTEGER, replay_match_id INTEGER, linked_at INTEGER);
CREATE TABLE communities (community_id INTEGER PRIMARY KEY, guild_id INTEGER, name TEXT);
CREATE TABLE community_channels (channel_id INTEGER PRIMARY KEY, community_id INTEGER);
"""


def info(guild, name):
    return json.dumps(dict(guild_id=guild, guild_name="Namma AoE2" if guild == GUILD else "Elsewhere", channel_name=name))


def seed(db):
    db.executescript(SCHEMA)
    rows = {
        "channel_settings": [
            (PICKUP, info(GUILD, "pickup"), json.dumps(dict(rating_system="AoE2", rating_channel=None))),
            # Older rows may lack guild_id; community enrolment still places them in the guild.
            (SECOND, json.dumps(dict(channel_name="weekend")), json.dumps(dict(rating_channel=PICKUP))),
            (FOREIGN, info(OTHER_GUILD, "theirs"), json.dumps(dict(rating_system="Glicko2"))),
        ],
        "communities": [(1, GUILD, "Namma AoE2"), (2, OTHER_GUILD, "Elsewhere")],
        "community_channels": [(PICKUP, 1), (SECOND, 1), (FOREIGN, 2)],
        "queue_settings": [(4, PICKUP, json.dumps(dict(name="4v4"))), (9, FOREIGN, json.dumps(dict(name="1v1")))],
        "player_ratings": [
            (PICKUP, A, "Alpha One", 0, 1016, 195, 1, 0, 1, 1, 1700003600),
            (PICKUP, B, "Bravo", 0, 984, 195, 0, 1, 1, -1, 1700003600),
            (PICKUP, BIG, None, 1, 1000, 200, 0, 0, 1, 0, 1700000000),
            (PICKUP, D, "Delta", 0, None, None, 0, 0, 0, 0, None),  # unranked only
            (PICKUP, SYNTHETIC, "ghost", 0, 1010, 300, 1, 0, 0, 1, 1700003600),
            (FOREIGN, STRANGER, "Not ours", 0, 1500, 100, 9, 9, 0, 0, 1700000000),
        ],
        "matches": [
            (10, PICKUP, 4, "4v4", 1700000000, "A", "B", 1, None, 0, 0, "Arabia\nArena"),
            (11, SECOND, None, "4v4", 1700003600, "A", "B", 1, 0, 2, 1, ""),
            (12, PICKUP, 4, "4v4", 1700007200, "A", "B", 0, None, None, None, ""),
            (13, FOREIGN, 9, "1v1", 1700000000, "A", "B", 1, 1, 0, 1, ""),
        ],
        "match_players": [
            (10, PICKUP, A, "Alpha", 0), (10, PICKUP, BIG, "Big", 1),
            (11, SECOND, A, "Alpha One", 0), (11, SECOND, SYNTHETIC, "ghost", 0), (11, SECOND, B, "Bravo", 1),
            (12, PICKUP, D, "Delta", None), (12, PICKUP, C, "Charlie", None),
            (13, FOREIGN, STRANGER, "Not ours", 1),
        ],
        "rating_history": [
            (1, PICKUP, A, 1700000000, 1000, 0, 200, -2, 10, "4v4"),
            (2, PICKUP, BIG, 1700000000, 1000, 0, 200, 0, 10, "4v4"),
            (3, PICKUP, A, 1700003600, 1000, 16, 198, -3, 11, "4v4"),
            (4, PICKUP, B, 1700003600, 1000, -16, 200, -5, 11, "4v4"),
            (5, PICKUP, B, 1700090000, 984, 0, 195, 0, None, "inactivity rating decay"),
            (6, FOREIGN, STRANGER, 1700000000, 1500, 10, 100, 0, 13, "1v1"),
        ],
        "identities": [
            (5000001, A, "alpha_aoe", "self", 1690000000, 1700000000, 1695000000),
            (5000002, B, "bravo_aoe", "manual", 1690000000, 1700000000, 0),
            (5000099, STRANGER, "stranger", "self", 1690000000, 1700000000, 1695000000),
            (5000100, None, "unbound", "seed", 1690000000, 1700000000, 0),
        ],
        "civ_picks": [
            (1, PICKUP, 300000011, "", "Franks", 1700003600, 11, A, "Alpha One", 0, "W"),
            (2, PICKUP, 300000011, "", "Britons", 1700003600, 11, B, "Bravo", 1, "L"),
            (3, PICKUP, 300000011, "ghost", "Huns", 1700003600, 11, None, "ghost", None, None),
            (4, FOREIGN, 300000013, "", "Goths", 1700000000, 13, STRANGER, "Not ours", 1, "W"),
        ],
        "lobbies": [(1, 300000011, PICKUP, 11, "completed", 1700001800, "Arabia", 1700001000)],
        "match_replays": [(1, 11, 300000011, 1700004000), (2, 13, 300000013, 1700004000)],
    }
    for table, values in rows.items():
        db.executemany(f"INSERT INTO {table} VALUES ({','.join('?' * len(values[0]))})", values)


class FakeCursor:
    """A DB-API cursor over SQLite that accepts MySQL-style `%s` and records every statement."""

    def __init__(self, db):
        self.db = db
        self.statements = []
        self.rows = []

    def execute(self, sql, args=()):
        self.statements.append(sql)
        self.rows = self.db.execute(sql.replace("%s", "?"), args).fetchall()

    def fetchall(self):
        return self.rows


@pytest.fixture
def cursor():
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    seed(db)
    yield FakeCursor(db)
    db.close()


def reader(cursor):
    return ReadOnlyReader(cursor, tables_sql="SELECT name FROM sqlite_master WHERE type='table'")


def test_maps_one_guild_into_the_bundle(cursor):
    bundle = collect(reader(cursor), GUILD, now=NOW)
    assert bundle["format"] == FORMAT and bundle["schemaVersion"] == 1
    manifest = bundle["manifest"]
    assert manifest["guild"] == {"id": str(GUILD), "name": "Namma AoE2"}
    assert [c["id"] for c in manifest["channels"]] == [str(PICKUP), str(SECOND)]
    assert manifest["ladders"] == [{"id": str(PICKUP), "ratingSystem": "AoE2", "channels": [str(PICKUP), str(SECOND)]}]
    assert manifest["counts"] == {
        "players": 5, "matches": 3, "ratingChanges": 5, "profileLinks": 2, "civPicks": 2, "lobbies": 1, "replays": 1,
    }
    assert manifest["skipped"] == {"civPicksWithoutPlayer": 1}
    assert manifest["exportedAtMs"] == int(NOW.timestamp() * 1000)
    # Players: strings for IDs, milliseconds for times, unrated stays unrated.
    by_user = {p["userId"]: p for p in bundle["players"]}
    assert by_user[str(A)] == {
        "ladder": str(PICKUP), "userId": str(A), "name": "Alpha One", "rating": 1016, "deviation": 195,
        "wins": 1, "losses": 0, "draws": 1, "streak": 1, "hidden": False, "lastRankedAt": 1700003600000,
    }
    assert by_user[str(BIG)]["hidden"] is True and by_user[str(BIG)]["userId"] == "123456789012345679"
    assert by_user[str(D)]["rating"] is None and by_user[str(D)]["deviation"] is None
    assert str(STRANGER) not in by_user
    # Matches: draw, Alpha win and unranked; queue keys fall back to the old queue name.
    draw, win, unranked = bundle["matches"]
    assert draw == {
        "matchId": "10", "channelId": str(PICKUP), "ladder": str(PICKUP), "queueKey": "4", "queueName": "4v4",
        "reportedAt": 1700000000000, "ranked": True, "result": "draw", "scores": [0, 0],
        "maps": ["Arabia", "Arena"],
        "players": [
            {"userId": str(A), "name": "Alpha", "team": 0},
            {"userId": str(BIG), "name": "Big", "team": 1},
        ],
    }
    assert win["result"] == "alpha" and win["queueKey"] == "name:4v4" and win["ladder"] == str(PICKUP)
    assert {p["userId"] for p in win["players"]} == {str(A), str(B), str(SYNTHETIC)}
    assert unranked["result"] == "unranked" and all(p["team"] is None for p in unranked["players"])
    # Rating history: after = before + change, decay rows keep a null match.
    changes = {c["id"]: c for c in bundle["ratingChanges"]}
    assert changes["3"] == {
        "id": "3", "ladder": str(PICKUP), "userId": str(A), "matchId": "11", "at": 1700003600000,
        "before": 1000, "after": 1016, "deviationBefore": 198, "deviationAfter": 195, "reason": "4v4",
    }
    assert changes["5"]["matchId"] is None and changes["5"]["reason"] == "inactivity rating decay"
    assert "6" not in changes
    # Profile links of this guild's people only; bound_at 0 falls back to last_seen_at.
    assert bundle["profileLinks"] == [
        {"userId": str(A), "profileId": "5000001", "name": "alpha_aoe", "confidence": "self", "boundAt": 1695000000000},
        {"userId": str(B), "profileId": "5000002", "name": "bravo_aoe", "confidence": "manual", "boundAt": 1700000000000},
    ]
    assert bundle["civPicks"] == [
        {"id": "1", "matchId": "11", "userId": str(A), "civ": "Franks", "aoe2MatchId": "300000011", "at": 1700003600000},
        {"id": "2", "matchId": "11", "userId": str(B), "civ": "Britons", "aoe2MatchId": "300000011", "at": 1700003600000},
    ]
    assert bundle["lobbies"] == [
        {"matchId": "11", "aoe2MatchId": "300000011", "status": "completed", "launchedAt": 1700001800000, "map": "Arabia"},
    ]
    assert bundle["replays"] == [{"matchId": "11", "aoe2MatchId": "300000011"}]


def test_sends_only_select_statements(cursor):
    collect(reader(cursor), GUILD, now=NOW)
    assert cursor.statements
    assert all(s.lstrip().upper().startswith("SELECT") for s in cursor.statements)


@pytest.mark.parametrize("sql", [
    "DELETE FROM matches",
    "UPDATE player_ratings SET rating=0",
    "SELECT 1; DROP TABLE matches",
    "  insert into matches values (1)",
])
def test_reader_refuses_anything_but_one_select(cursor, sql):
    with pytest.raises(ValueError):
        reader(cursor).select(sql)
    assert cursor.statements == []


def test_one_channel_keeps_its_rating_ladder(cursor):
    bundle = collect(reader(cursor), GUILD, channel_ids=[SECOND], now=NOW)
    assert [m["matchId"] for m in bundle["matches"]] == ["11"]
    # SECOND rates into PICKUP, so the players and history of that ladder come along.
    assert bundle["manifest"]["ladders"][0]["id"] == str(PICKUP)
    assert len(bundle["players"]) == 5
    assert [c["matchId"] for c in bundle["civPicks"]] == ["11", "11"]


def test_refuses_another_servers_channel_and_unknown_guilds(cursor):
    with pytest.raises(SystemExit, match="another Discord server"):
        collect(reader(cursor), GUILD, channel_ids=[FOREIGN], now=NOW)
    with pytest.raises(SystemExit, match="No pickup channels"):
        collect(reader(cursor), 706320010368516000, now=NOW)


def test_writes_one_gzip_json_file(cursor, tmp_path):
    bundle = collect(reader(cursor), GUILD, now=NOW)
    path, size, digest = write_bundle(bundle, tmp_path)
    assert path.name == f"rts-pickup-export-{GUILD}-20261123-120000.json.gz"
    assert path.stat().st_size == size and len(digest) == 64
    assert json.loads(gzip.decompress(path.read_bytes())) == bundle
    assert not list(tmp_path.glob("*.partial"))
    text = summary(bundle)
    assert "matches: 3" in text and "not exported (civPicksWithoutPlayer): 1" in text


def test_dry_run_reads_the_url_from_the_environment_and_writes_nothing(cursor, tmp_path, monkeypatch, capsys):
    statements = []

    class Snapshot(FakeCursor):
        def execute(self, sql, args=()):
            statements.append(sql)
            if sql.startswith("START TRANSACTION"):
                return
            if "information_schema" in sql:
                sql = "SELECT name FROM sqlite_master WHERE type='table'"
            super().execute(sql, args)

    class Connection:
        def __init__(self):
            self.rolled_back = False

        def cursor(self):
            return contextlib.nullcontext(Snapshot(cursor.db))

        def rollback(self):
            self.rolled_back = True

        def close(self):
            pass

    opened = {}
    connection = Connection()
    # A stand-in for PyMySQL, which CI does not install.
    fake = types.ModuleType("pymysql")
    fake.cursors = types.SimpleNamespace(DictCursor=object)
    fake.connect = lambda **kw: opened.update(kw) or connection
    monkeypatch.setitem(sys.modules, "pymysql", fake)
    monkeypatch.setitem(sys.modules, "pymysql.cursors", fake.cursors)
    monkeypatch.setenv("MYSQL_PUBLIC_URL", "mysql://root:p%40ss@roundhouse.proxy.rlwy.net:41234/railway")
    monkeypatch.chdir(tmp_path)
    assert main(["--guild", str(GUILD), "--dry-run"]) == 0
    assert opened["host"] == "roundhouse.proxy.rlwy.net" and opened["password"] == "p@ss"
    assert opened["port"] == 41234 and opened["database"] == "railway"
    assert statements[0] == "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY"
    assert all(s.startswith("SELECT") for s in statements[1:])
    assert connection.rolled_back
    assert "Dry run: nothing was written." in capsys.readouterr().out
    assert list(tmp_path.iterdir()) == []


def test_connection_settings_prefers_the_explicit_variable():
    env = {"MYSQL_URL": "mysql://a:b@internal:3306/railway", "RTS_EXPORT_DATABASE_URL": "mysql://c:d@public:1/db"}
    assert connection_settings(env)[1] == "RTS_EXPORT_DATABASE_URL"
    assert connection_settings(env, "MYSQL_URL")[0]["host"] == "internal"
    with pytest.raises(SystemExit, match="RTS_EXPORT_DATABASE_URL"):
        connection_settings({})
    with pytest.raises(SystemExit, match="mysql://"):
        connection_settings({"DB_URI": "postgres://x:y@h/db"})


def test_bundle_is_the_cloudflare_import_fixture(cursor):
    bundle = collect(reader(cursor), GUILD, now=NOW)
    text = json.dumps(bundle, indent=1, ensure_ascii=False) + "\n"
    if os.environ.get("UPDATE_RTS_EXPORT_FIXTURE"):
        FIXTURE.write_text(text, encoding="utf-8")
    assert FIXTURE.read_text(encoding="utf-8") == text, (
        "The export mapping changed; rerun with UPDATE_RTS_EXPORT_FIXTURE=1 and check the Cloudflare import tests."
    )
