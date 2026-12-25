# -*- coding: utf-8 -*-
"""In-memory WebSocket hub for connected Windows companion apps."""
import asyncio
import time
from collections import defaultdict, deque

from nammaoe2bot.runtime.console import log

from . import protocol

LOG_RATE_LIMIT_COUNT = 30
LOG_RATE_LIMIT_WINDOW = 3600  # 30 uploads / hour / device


class CompanionHub:

	def __init__(self):
		self.sessions = defaultdict(dict)
		self.matches = {}
		self._log_times = defaultdict(deque)
		self.flags = dict(protocol.DEFAULT_FLAGS)

	def register(self, user_id, device_id, ws, app_version="", prefs=None, device_name=""):
		self.sessions[int(user_id)][device_id] = {
			"ws": ws,
			"app_version": app_version,
			"prefs": protocol.sanitize_prefs(prefs),
			"device_name": device_name,
			"connected_at": int(time.time()),
		}
		log.info(f"Companion connected: user={user_id} device={device_id} v={app_version}")

	def unregister(self, user_id, device_id, ws=None):
		devs = self.sessions.get(int(user_id))
		if not devs:
			return
		entry = devs.get(device_id)
		if entry is not None and (ws is None or entry.get("ws") is ws):
			devs.pop(device_id, None)
		if not devs:
			self.sessions.pop(int(user_id), None)

	def update_prefs(self, user_id, device_id, prefs):
		entry = self.sessions.get(int(user_id), {}).get(device_id)
		if entry is not None:
			entry["prefs"] = protocol.sanitize_prefs(prefs)

	def connected_user_ids(self):
		return list(self.sessions.keys())

	def is_user_online(self, user_id):
		return bool(self.sessions.get(int(user_id)))

	def is_rate_limited(self, device_id):
		now = time.monotonic()
		q = self._log_times[device_id]
		while q and now - q[0] > LOG_RATE_LIMIT_WINDOW:
			q.popleft()
		if len(q) >= LOG_RATE_LIMIT_COUNT:
			return True
		q.append(now)
		return False

	def player_prefs_map(self, user_ids):
		out = {}
		for uid in user_ids:
			devs = self.sessions.get(int(uid)) or {}
			if devs:
				first = next(iter(devs.values()))
				out[int(uid)] = first.get("prefs") or dict(protocol.DEFAULT_PREFS)
		return out

	def get_or_create_match_info(self, match):
		mid = match.id
		if mid in self.matches:
			return self.matches[mid]
		player_ids = [int(p.id) for p in match.players]
		teams = {}
		for idx, team in enumerate(match.teams[:2]):
			for p in team:
				teams[int(p.id)] = idx + 1
		prefs_map = self.player_prefs_map(player_ids)
		colors = protocol.resolve_colors(prefs_map, player_ids)
		info = {
			"match_id": mid,
			"lobby_name": protocol.generate_lobby_name(mid),
			"password": protocol.generate_lobby_password(),
			"players": player_ids,
			"teams": teams,
			"colors": colors,
			"game_id": None,
		}
		self.matches[mid] = info
		return info

	async def send_to_user(self, user_id, payload):
		devs = list((self.sessions.get(int(user_id)) or {}).items())
		if not devs:
			return 0
		sent = 0
		for device_id, entry in devs:
			ws = entry.get("ws")
			if ws is None or ws.closed:
				continue
			try:
				await ws.send_json(payload)
				sent += 1
			except Exception as e:
				log.warning(f"Companion send failed user={user_id} device={device_id}: {e}")
		return sent

	async def disconnect_user(self, user_id, reason="unlinked"):
		devs = list((self.sessions.get(int(user_id)) or {}).items())
		for device_id, entry in devs:
			ws = entry.get("ws")
			if ws is not None and not ws.closed:
				try:
					await ws.send_json({"type": "unlinked", "reason": reason})
					await ws.close()
				except Exception:
					pass
			self.unregister(user_id, device_id, ws=ws)

	async def broadcast_flags(self):
		payload = {"type": "flags", "flags": dict(self.flags)}
		tasks = [self.send_to_user(uid, payload) for uid in list(self.sessions.keys())]
		if tasks:
			await asyncio.gather(*tasks, return_exceptions=True)

	async def broadcast_match_ready(self, match):
		try:
			info = self.get_or_create_match_info(match)
			map_name = match.maps[0] if getattr(match, "maps", None) else None
			server = (getattr(match, "cfg", None) or {}).get("server")
			for uid in info["players"]:
				if not self.is_user_online(uid):
					continue
				external_game = await _check_user_external_match(uid)
				await self.send_to_user(uid, {
					"type": "match_ready",
					"match_id": info["match_id"],
					"lobby_name": info["lobby_name"],
					"password": info["password"],
					"team": info["teams"].get(uid),
					"color": info["colors"].get(uid),
					"map_name": map_name,
					"server": server,
					"in_external_match": external_game,
				})
		except Exception as e:
			log.error(f"Companion broadcast_match_ready failed: {e}")

	async def broadcast_join_lobby(self, match, game_id):
		try:
			info = self.get_or_create_match_info(match)
			info["game_id"] = int(game_id)
			for uid in info["players"]:
				if not self.is_user_online(uid):
					continue
				external_game = await _check_user_external_match(uid)
				await self.send_to_user(uid, {
					"type": "join_lobby",
					"match_id": info["match_id"],
					"game_id": int(game_id),
					"lobby_name": info["lobby_name"],
					"password": info["password"],
					"team": info["teams"].get(uid),
					"color": info["colors"].get(uid),
					"in_external_match": external_game,
				})
		except Exception as e:
			log.error(f"Companion broadcast_join_lobby failed: {e}")

	async def broadcast_match_started(self, match_id, game_id=None):
		try:
			info = self.matches.get(match_id)
			if not info:
				return
			payload = {
				"type": "match_started",
				"match_id": match_id,
				"game_id": game_id or info.get("game_id"),
			}
			for uid in info["players"]:
				await self.send_to_user(uid, payload)
		except Exception as e:
			log.error(f"Companion broadcast_match_started failed: {e}")

	async def broadcast_match_ended(self, match_id, reason="ended"):
		try:
			info = self.matches.pop(match_id, None)
			if not info:
				return
			payload = {"type": "match_ended", "match_id": match_id, "reason": reason}
			for uid in info["players"]:
				await self.send_to_user(uid, payload)
		except Exception as e:
			log.error(f"Companion broadcast_match_ended failed: {e}")


async def _check_user_external_match(user_id):
	"""Best-effort check whether ``user_id`` has an ongoing AoE2 match via aoe2companion."""
	try:
		import aiohttp
		from nammaoe2bot.features.identity import resolver

		pmap = await resolver.profiles_for_users([int(user_id)])
		pids = pmap.get(int(user_id)) or []
		if not pids:
			return False
		pid = int(next(iter(pids)))
		url = f"https://data.aoe2companion.com/api/matches?profile_ids={pid}&count=1"
		headers = {"User-Agent": "NammaPUBobot/1.0"}
		async with aiohttp.ClientSession(headers=headers) as session:
			async with session.get(url, timeout=aiohttp.ClientTimeout(total=4)) as resp:
				if resp.status != 200:
					return False
				data = await resp.json()
		matches = data.get("matches") if isinstance(data, dict) else data
		if matches and isinstance(matches, list):
			m = matches[0]
			return bool(m.get("started") and not m.get("finished"))
	except Exception:
		pass
	return False


hub = CompanionHub()
