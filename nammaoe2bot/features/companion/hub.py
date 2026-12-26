# -*- coding: utf-8 -*-
"""In-memory WebSocket hub for connected Windows companion apps."""
import asyncio
import time
from collections import defaultdict, deque

from nammaoe2bot.runtime.console import log

from . import protocol

LOG_RATE_LIMIT_COUNT = 30
LOG_RATE_LIMIT_WINDOW = 3600  # 30 uploads / hour / device
HOST_FAILOVER_SECONDS = 45    # seconds to wait before promoting next host


class CompanionHub:

	def __init__(self):
		self.sessions = defaultdict(dict)
		self.matches = {}
		self._log_times = defaultdict(deque)
		self._host_tasks = {}  # match_id -> asyncio.Task (failover timer)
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
		server_region = protocol.choose_server_region(prefs_map, player_ids)
		info = {
			"match_id": mid,
			"lobby_name": protocol.generate_lobby_name(mid),
			"password": protocol.generate_lobby_password(),
			"players": player_ids,
			"teams": teams,
			"colors": colors,
			"server_region": server_region,
			"game_id": None,
			"current_host": None,
			"failed_hosts": set(),
		}
		self.matches[mid] = info
		return info

	def _cancel_host_timer(self, match_id):
		task = self._host_tasks.pop(match_id, None)
		if task and not task.done():
			task.cancel()

	async def elect_and_request_host(self, match, exclude_user_ids=()):
		"""Pick the next eligible connected host and send ``create_lobby``."""
		if not self.flags.get("auto_create_lobby_enabled", False):
			return None
		info = self.get_or_create_match_info(match)
		info["failed_hosts"].update(int(u) for u in exclude_user_ids)
		candidates = [
			uid for uid in info["players"]
			if uid not in info["failed_hosts"] and self.is_user_online(uid)
		]
		prefs_map = self.player_prefs_map(candidates)
		host_uid = protocol.pick_host(candidates, prefs_map, info["players"])
		if host_uid is None:
			info["current_host"] = None
			log.info(f"Companion host election: no eligible host online for match #{match.id}")
			channel = getattr(match, "qc", None)
			send_chan = info.get("_channel") or getattr(channel, "channel", None)
			if send_chan is not None:
				try:
					await send_chan.send(
						f"⚠️ Couldn't auto-create a lobby for match **#{match.id}** — "
						f"no one in the match is online with **Allow me to be host** enabled. "
						f"Please create it manually named `{info['lobby_name']}` (password `{info['password']}`)."
					)
				except Exception as e:
					log.warning(f"Companion no-host notice failed for match #{match.id}: {e}")
			return None
		info["current_host"] = host_uid
		map_name = match.maps[0] if getattr(match, "maps", None) else None
		payload = {
			"type": "create_lobby",
			"match_id": info["match_id"],
			"lobby_name": info["lobby_name"],
			"password": info["password"],
			"player_count": len(info["players"]),
			"server_region": info["server_region"],
			"map_name": map_name,
			"team": info["teams"].get(host_uid),
			"color": info["colors"].get(host_uid),
		}
		await self.send_to_user(host_uid, payload)
		log.info(
			f"Companion host elected: user={host_uid} match=#{match.id} "
			f"lobby={info['lobby_name']} region={info['server_region']}"
		)
		self._cancel_host_timer(match.id)
		self._host_tasks[match.id] = asyncio.create_task(
			self._host_failover_timer(match, host_uid)
		)
		return host_uid

	async def _host_failover_timer(self, match, host_uid):
		try:
			await asyncio.sleep(HOST_FAILOVER_SECONDS)
			info = self.matches.get(match.id)
			if not info or info.get("game_id") is not None:
				return
			if info.get("current_host") != host_uid:
				return
			log.warning(f"Companion host {host_uid} timed out for match #{match.id}; failing over.")
			await self.elect_and_request_host(match, exclude_user_ids=(host_uid,))
		except asyncio.CancelledError:
			raise
		except Exception as e:
			log.error(f"Companion host failover error match=#{match.id}: {e}")

	async def handle_host_failed(self, match_id, user_id, reason=""):
		"""Called when a host companion reports it couldn't create the lobby."""
		info = self.matches.get(match_id)
		if not info or info.get("game_id") is not None:
			return
		log.warning(f"Companion host {user_id} failed match=#{match_id}: {reason}")
		info["failed_hosts"].add(int(user_id))
		if info.get("current_host") == int(user_id):
			self._cancel_host_timer(match_id)
			match_obj = info.get("_match")
			if match_obj is not None:
				await self.elect_and_request_host(match_obj, exclude_user_ids=(user_id,))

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

	async def broadcast_match_ready(self, match, channel=None):
		if self.flags.get("app_disabled"):
			return
		try:
			info = self.get_or_create_match_info(match)
			info["_match"] = match
			if channel is not None:
				info["_channel"] = channel
			map_name = match.maps[0] if getattr(match, "maps", None) else None
			server = info["server_region"]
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
					"server_region": info["server_region"],
					"in_external_match": external_game,
				})
			# Phase 2: kick off designated host election if enabled via flag.
			await self.elect_and_request_host(match)
		except Exception as e:
			log.error(f"Companion broadcast_match_ready failed: {e}")

	async def broadcast_join_lobby(self, match, game_id, exclude_user_id=None):
		if self.flags.get("app_disabled"):
			return
		try:
			info = self.get_or_create_match_info(match)
			gid = int(game_id)
			if info.get("game_id") == gid and info.get("_join_sent"):
				return
			info["game_id"] = gid
			info["_join_sent"] = True
			self._cancel_host_timer(match.id)
			skip_uids = set()
			if info.get("current_host") is not None:
				skip_uids.add(int(info["current_host"]))
			if exclude_user_id is not None:
				skip_uids.add(int(exclude_user_id))
			sent = 0
			for uid in info["players"]:
				if uid in skip_uids:
					continue
				if not self.is_user_online(uid):
					continue
				c = await self.send_to_user(uid, {
					"type": "join_lobby",
					"match_id": info["match_id"],
					"game_id": gid,
					"lobby_name": info["lobby_name"],
					"password": info["password"],
					"team": info["teams"].get(uid),
					"color": info["colors"].get(uid),
					"in_external_match": False,
				})
				if c > 0:
					sent += 1
			log.info(f"Companion join_lobby match=#{match.id} game={gid} pushed to {sent} player(s).")
		except Exception as e:
			log.error(f"Companion broadcast_join_lobby failed: {e}")

	async def broadcast_lobby_join_all(self, game_id, password=None, exclude_user_id=None, lobby_name="NammaNomad"):
		"""Push join_lobby to all currently connected companion users (e.g. from /lobby)."""
		if self.flags.get("app_disabled"):
			return 0
		try:
			gid = int(game_id)
			pw = protocol.DEFAULT_LOBBY_PASSWORD if password is None else str(password).strip()
			skip = int(exclude_user_id) if exclude_user_id is not None else None
			sent = 0
			for uid in list(self.sessions.keys()):
				if skip is not None and uid == skip:
					continue
				c = await self.send_to_user(uid, {
					"type": "join_lobby",
					"match_id": None,
					"game_id": gid,
					"lobby_name": lobby_name,
					"password": pw,
					"team": None,
					"color": None,
					"in_external_match": False,
				})
				if c > 0:
					sent += 1
			log.info(f"Companion /lobby game={gid} pushed to {sent} player(s).")
			return sent
		except Exception as e:
			log.error(f"Companion broadcast_lobby_join_all failed: {e}")
			return 0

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
			self._cancel_host_timer(match_id)
			info = self.matches.pop(match_id, None)
			if not info:
				return
			payload = {"type": "match_ended", "match_id": match_id, "reason": reason}
			for uid in info["players"]:
				await self.send_to_user(uid, payload)
		except Exception as e:
			log.error(f"Companion broadcast_match_ended failed: {e}")


async def _check_user_external_match(user_id):
	"""Disabled: stale unclosed API rows (finished=None) caused false in-game prompts.
	Local AoE2 process + active .aoe2record detection handles real matches reliably."""
	return False


hub = CompanionHub()
