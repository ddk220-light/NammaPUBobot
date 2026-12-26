# -*- coding: utf-8 -*-
"""Pure helpers for the companion protocol (no DB / Discord / aiohttp imports)."""
import hashlib
import re
import secrets
import string

PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # no 0/O/1/I confusion
PAIRING_CODE_LEN = 6
PAIRING_TTL_SECONDS = 10 * 60

VALID_CORNERS = ("top_left", "top_right", "bottom_left", "bottom_right")
VALID_PASSWORD_MODES = ("clipboard", "autotype")
VALID_REGIONS = ("india", "us")

REGION_INDIA = "Central India"
REGION_US_INDIA_MIDPOINT = "Korea Central"

DEFAULT_PREFS = {
	"can_host": True,
	"auto_join": True,
	"password_mode": "clipboard",
	"region": "india",
	"color_prefs": [1, 2, 3, 4, 5, 6, 7, 8],
	"overlay_opacity": 0.65,
	"overlay_corner": "top_right",
	"overlay_hotkey": "Ctrl+Shift+N",
	"screenshots_enabled": True,
}

DEFAULT_FLAGS = {
	"overlay_enabled": False,
	"auto_join_enabled": False,
	"auto_type_password_enabled": False,
	"auto_create_lobby_enabled": False,
	"auto_set_team_color_enabled": False,
	"screenshots_enabled": False,
	"app_disabled": True,
}


def generate_pairing_code():
	"""Return a human-friendly 6-char uppercase pairing code."""
	return "".join(secrets.choice(PAIRING_ALPHABET) for _ in range(PAIRING_CODE_LEN))


def normalize_pairing_code(raw):
	"""Strip whitespace/dashes and uppercase a user-entered pairing code."""
	return re.sub(r"[^A-Za-z0-9]", "", str(raw or "")).upper()


def generate_device_token():
	"""Return a high-entropy device bearer token."""
	return secrets.token_urlsafe(32)


def generate_device_id():
	"""Return a short unique device identifier."""
	return secrets.token_hex(8)


def hash_token(token):
	"""SHA-256 hex digest of a device token (raw tokens are never stored)."""
	return hashlib.sha256((token or "").encode("utf-8")).hexdigest()


def generate_lobby_name(match_id):
	"""Per-match unique AoE2 lobby name."""
	return f"namma-{match_id}"


DEFAULT_LOBBY_PASSWORD = "tw"


def generate_lobby_password(length=6):
	"""Default lobby passcode sent only to companion apps until Phase 2 auto-hosting."""
	return DEFAULT_LOBBY_PASSWORD


_GAME_ID_RE = re.compile(r"(?:aoe2de://\d+/|/(?:j|s|join|spectate|match|matches|game)/|[?&](?:gameid|game_id|matchid|match_id)=)(\d{5,12})", re.IGNORECASE)


def extract_game_id(raw):
	"""Extract a numeric AoE2 game/lobby ID from plain digits, aoe2de://, aoe2lobby.com/j/..., etc."""
	text = str(raw or "").strip()
	if not text:
		return None
	if text.isdigit() and 5 <= len(text) <= 12:
		return int(text)
	m = _GAME_ID_RE.search(text)
	if m:
		return int(m.group(1))
	return None


def sanitize_prefs(raw):
	"""Return a clean prefs dict merged over DEFAULT_PREFS."""
	out = dict(DEFAULT_PREFS)
	if not isinstance(raw, dict):
		return out
	if "can_host" in raw:
		out["can_host"] = bool(raw["can_host"])
	if "auto_join" in raw:
		out["auto_join"] = bool(raw["auto_join"])
	if "screenshots_enabled" in raw:
		out["screenshots_enabled"] = bool(raw["screenshots_enabled"])
	pw_mode = raw.get("password_mode")
	if pw_mode in VALID_PASSWORD_MODES:
		out["password_mode"] = pw_mode
	region = str(raw.get("region") or "").strip().lower()
	if region in VALID_REGIONS:
		out["region"] = region
	corner = raw.get("overlay_corner")
	if corner in VALID_CORNERS:
		out["overlay_corner"] = corner
	opacity = raw.get("overlay_opacity")
	if isinstance(opacity, (int, float)) and not isinstance(opacity, bool):
		out["overlay_opacity"] = round(min(1.0, max(0.25, float(opacity))), 2)
	hotkey = raw.get("overlay_hotkey")
	if isinstance(hotkey, str) and 1 <= len(hotkey.strip()) <= 32:
		out["overlay_hotkey"] = hotkey.strip()
	colors = raw.get("color_prefs")
	if isinstance(colors, list):
		seen = []
		for c in colors:
			if isinstance(c, int) and not isinstance(c, bool) and 1 <= c <= 8 and c not in seen:
				seen.append(c)
		for c in range(1, 9):
			if c not in seen:
				seen.append(c)
		out["color_prefs"] = seen
	return out


def resolve_colors(player_prefs, player_order):
	"""Assign unique AoE2 colors (1..8) from each player's ordered preference list."""
	used = set()
	assigned = {}
	for uid in player_order:
		prefs = (player_prefs.get(uid) or {}).get("color_prefs") or list(range(1, 9))
		pick = None
		for c in prefs:
			if isinstance(c, int) and 1 <= c <= 8 and c not in used:
				pick = c
				break
		if pick is None:
			for c in range(1, 9):
				if c not in used:
					pick = c
					break
		if pick is not None:
			used.add(pick)
			assigned[uid] = pick
	return assigned


def pick_host(connected_user_ids, player_prefs, match_player_ids, priority_order=None):
	"""Choose a designated host among connected match players with ``can_host=True``."""
	connected = set(connected_user_ids)
	in_match = [uid for uid in match_player_ids if uid in connected]
	eligible = [uid for uid in in_match if (player_prefs.get(uid) or {}).get("can_host")]
	if not eligible:
		return None
	if priority_order:
		elig_set = set(eligible)
		for uid in priority_order:
			if uid in elig_set:
				return uid
	return eligible[0]


def choose_server_region(player_prefs, match_player_ids):
	"""Pick AoE2 lobby server region from players' location preferences.

	- Any player located in ``"us"`` -> ``"Korea Central"`` (midpoint).
	- All players in ``"india"`` (or unset) -> ``"Central India"``.
	"""
	for uid in match_player_ids:
		region = str((player_prefs.get(uid) or {}).get("region") or "india").strip().lower()
		if region == "us":
			return REGION_US_INDIA_MIDPOINT
	return REGION_INDIA


_TOKEN_RE = re.compile(r"(Bearer\s+)[A-Za-z0-9_\-\.]+", re.IGNORECASE)
_KV_SECRET_RE = re.compile(r'("(?:token|password|pairing_code|device_token)"\s*:\s*")[^"]*(")', re.IGNORECASE)


def scrub_secrets(text, extra_secrets=()):
	"""Remove tokens/passwords from log text before persisting."""
	if not text:
		return ""
	s = str(text)
	s = _TOKEN_RE.sub(r"\1[REDACTED]", s)
	s = _KV_SECRET_RE.sub(r"\1[REDACTED]\2", s)
	for secret in extra_secrets:
		if secret and len(secret) >= 4:
			s = s.replace(secret, "[REDACTED]")
	return s


def error_fingerprint(event, message, app_version):
	"""Stable short hash for deduplicating identical error reports."""
	first_line = (message or "").splitlines()[0][:200]
	raw = f"{app_version or ''}|{event or ''}|{first_line}"
	return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:16]
