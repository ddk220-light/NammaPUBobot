"""Unit tests for pure companion protocol helpers."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from nammaoe2bot.features.companion import protocol


def test_pairing_code_format_and_normalize():
    code = protocol.generate_pairing_code()
    assert len(code) == protocol.PAIRING_CODE_LEN
    assert all(ch in protocol.PAIRING_ALPHABET for ch in code)
    assert protocol.normalize_pairing_code(f"  {code.lower()[:3]}-{code.lower()[3:]} ") == code


def test_token_hash_is_deterministic_and_non_plaintext():
    tok = protocol.generate_device_token()
    h = protocol.hash_token(tok)
    assert h != tok
    assert len(h) == 64
    assert protocol.hash_token(tok) == h


def test_lobby_name_and_password():
    assert protocol.generate_lobby_name(42) == "namma-42"
    assert protocol.generate_lobby_password() == "tw"


def test_sanitize_prefs():
    prefs = protocol.sanitize_prefs({
        "can_host": True,
        "password_mode": "invalid_mode",
        "overlay_corner": "center",
        "overlay_opacity": 0.1,
        "color_prefs": [3, 3, 99, 1],
    })
    assert prefs["can_host"] is True
    assert prefs["password_mode"] == "clipboard"
    assert prefs["overlay_corner"] == "top_right"
    assert prefs["overlay_opacity"] == 0.25
    assert prefs["color_prefs"][:2] == [3, 1]
    assert sorted(prefs["color_prefs"]) == list(range(1, 9))


def test_resolve_colors_no_collisions():
    prefs = {
        10: {"color_prefs": [1, 2, 3]},
        20: {"color_prefs": [1, 2, 3]},
        30: {"color_prefs": [1, 4, 5]},
    }
    assigned = protocol.resolve_colors(prefs, [10, 20, 30])
    assert assigned == {10: 1, 20: 2, 30: 4}
    assert len(set(assigned.values())) == 3


def test_pick_host_respects_eligibility_and_priority():
    prefs = {
        1: {"can_host": False},
        2: {"can_host": True},
        3: {"can_host": True},
    }
    assert protocol.pick_host([1, 2, 3], prefs, [1, 2, 3]) == 2
    assert protocol.pick_host([1, 2, 3], prefs, [1, 2, 3], priority_order=[3, 2]) == 3
    assert protocol.pick_host([1], prefs, [1, 2, 3]) is None


def test_scrub_secrets():
    raw = 'Authorization: Bearer secret_token_123 {"password": "pw99"} custom_tok'
    cleaned = protocol.scrub_secrets(raw, extra_secrets=("custom_tok",))
    assert "secret_token_123" not in cleaned
    assert "pw99" not in cleaned
    assert "custom_tok" not in cleaned
    assert "[REDACTED]" in cleaned


def test_error_fingerprint_stable():
    fp1 = protocol.error_fingerprint("autotype", "timeout line 1\ndetail A", "0.1.0")
    fp2 = protocol.error_fingerprint("autotype", "timeout line 1\ndetail B", "0.1.0")
    fp3 = protocol.error_fingerprint("autotype", "timeout line 1", "0.2.0")
    assert fp1 == fp2
    assert fp1 != fp3


def test_extract_game_id():
    assert protocol.extract_game_id("530243571") == 530243571
    assert protocol.extract_game_id("https://aoe2lobby.com/j/530243571") == 530243571
    assert protocol.extract_game_id("http://aoe2lobby.com/j/530243571?foo=1") == 530243571
    assert protocol.extract_game_id("aoe2de://0/530243571") == 530243571
    assert protocol.extract_game_id("https://example.com/join/530243571") == 530243571
    assert protocol.extract_game_id("https://example.com/lobby?gameId=530243571") == 530243571
    assert protocol.extract_game_id("not a lobby") is None


def test_choose_server_region():
    assert protocol.choose_server_region({1: {"region": "india"}, 2: {"region": "india"}}, [1, 2]) == "Central India"
    assert protocol.choose_server_region({1: {"region": "india"}, 2: {"region": "us"}}, [1, 2]) == "Korea Central"
    assert protocol.choose_server_region({}, [1, 2]) == "Central India"
    prefs = protocol.sanitize_prefs({"region": "US"})
    assert prefs["region"] == "us"
    assert protocol.sanitize_prefs({"region": "mars"})["region"] == "india"


def test_voice_split_preserves_streaming_team():
    from nammaoe2bot.features.companion.voice_split import plan_voice_split

    vcs = [
        {"id": 100, "name": "Lobby", "member_count": 4},
        {"id": 200, "name": "Team 2", "member_count": 0},
        {"id": 300, "name": "Extra", "member_count": 0},
    ]
    # Team 2 has a streamer in Lobby (100) -> Team 2 stays, Team 1 moves to empty VC 200!
    t1 = [{"id": 1, "channel_id": 100, "streaming": False}, {"id": 2, "channel_id": 100, "streaming": False}]
    t2 = [{"id": 3, "channel_id": 100, "streaming": True}, {"id": 4, "channel_id": 100, "streaming": False}]
    plan = plan_voice_split(t1, t2, vcs)
    assert plan["reason"] == "team2_streaming_stays"
    assert set(plan["moves"]) == {(1, 200), (2, 200)}
    assert plan["moved_streamers"] == []

    # Both teams streaming -> Team 1 stays, Team 2 moves, streamer 3 reported for reminder.
    t1[0]["streaming"] = True
    plan2 = plan_voice_split(t1, t2, vcs)
    assert set(plan2["moves"]) == {(3, 200), (4, 200)}
    assert plan2["moved_streamers"] == [3]

    # No empty VC -> graceful no-op.
    plan3 = plan_voice_split(t1, t2, [{"id": 100, "name": "Lobby", "member_count": 4}])
    assert plan3["moves"] == []
    assert plan3["reason"] == "no_empty_vc"
