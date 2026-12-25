# -*- coding: utf-8 -*-
"""Async MySQL persistence helpers for the companion subsystem."""
import json
import time

from nammaoe2bot.runtime.console import log
from nammaoe2bot.runtime.database import db

from . import protocol

LOG_RETENTION_SECONDS = 30 * 24 * 3600
MAX_SCREENSHOT_BYTES = 512 * 1024  # 512 KB hard cap


async def create_pairing_code(user_id):
	"""Create a fresh 6-char pairing code valid for PAIRING_TTL_SECONDS."""
	now = int(time.time())
	try:
		await db.execute("DELETE FROM companion_pairing WHERE expires_at < %s", [now])
	except Exception:
		pass
	for _ in range(5):
		code = protocol.generate_pairing_code()
		existing = await db.select_one(["code"], "companion_pairing", where={"code": code})
		if not existing:
			await db.insert("companion_pairing", {
				"code": code,
				"user_id": int(user_id),
				"created_at": now,
				"expires_at": now + protocol.PAIRING_TTL_SECONDS,
			})
			return code, now + protocol.PAIRING_TTL_SECONDS
	raise RuntimeError("Could not allocate a unique pairing code.")


async def redeem_pairing_code(raw_code, device_name="Windows PC", app_version="0.1.0"):
	"""Validate & consume a pairing code. Returns (device_id, user_id, raw_token) or None."""
	code = protocol.normalize_pairing_code(raw_code)
	if not code:
		return None
	now = int(time.time())
	row = await db.select_one(
		["code", "user_id", "expires_at"],
		"companion_pairing",
		where={"code": code},
	)
	if not row or (row.get("expires_at") or 0) < now:
		if row:
			await db.delete("companion_pairing", where={"code": code})
		return None

	user_id = int(row["user_id"])
	device_id = protocol.generate_device_id()
	raw_token = protocol.generate_device_token()
	await db.insert("companion_devices", {
		"device_id": device_id,
		"user_id": user_id,
		"token_hash": protocol.hash_token(raw_token),
		"device_name": (device_name or "Windows PC")[:100],
		"app_version": (app_version or "")[:32],
		"prefs": json.dumps(protocol.DEFAULT_PREFS),
		"created_at": now,
		"last_seen": now,
		"revoked": 0,
	})
	await db.delete("companion_pairing", where={"code": code})
	return device_id, user_id, raw_token


async def get_device_by_token(raw_token):
	"""Return active device dict for a raw bearer token, or None."""
	if not raw_token:
		return None
	token_hash = protocol.hash_token(raw_token)
	row = await db.select_one(
		["device_id", "user_id", "device_name", "app_version", "prefs", "last_seen", "revoked"],
		"companion_devices",
		where={"token_hash": token_hash},
	)
	if not row or row.get("revoked"):
		return None
	try:
		row["prefs"] = protocol.sanitize_prefs(json.loads(row.get("prefs") or "{}"))
	except (TypeError, ValueError):
		row["prefs"] = dict(protocol.DEFAULT_PREFS)
	return row


async def touch_device(device_id, app_version=None, prefs=None, device_name=None):
	"""Update last_seen (and optional metadata) for a device."""
	updates = {"last_seen": int(time.time())}
	if app_version:
		updates["app_version"] = str(app_version)[:32]
	if device_name:
		updates["device_name"] = str(device_name)[:100]
	if prefs is not None:
		updates["prefs"] = json.dumps(protocol.sanitize_prefs(prefs))
	try:
		await db.update("companion_devices", updates, keys={"device_id": device_id})
	except Exception as e:
		log.warning(f"companion touch_device({device_id}) failed: {e}")


async def list_devices_for_user(user_id):
	"""List non-revoked paired devices for a Discord user."""
	rows = await db.fetchall(
		"SELECT device_id, device_name, app_version, prefs, created_at, last_seen "
		"FROM companion_devices WHERE user_id = %s AND revoked = 0 ORDER BY last_seen DESC",
		[int(user_id)],
	)
	out = []
	for r in rows or []:
		try:
			r["prefs"] = protocol.sanitize_prefs(json.loads(r.get("prefs") or "{}"))
		except (TypeError, ValueError):
			r["prefs"] = dict(protocol.DEFAULT_PREFS)
		out.append(r)
	return out


async def revoke_all_devices(user_id):
	"""Revoke all paired devices for a user. Returns count revoked."""
	rows = await list_devices_for_user(user_id)
	if not rows:
		return 0
	await db.execute(
		"UPDATE companion_devices SET revoked = 1 WHERE user_id = %s",
		[int(user_id)],
	)
	return len(rows)


async def record_log(user_id, device_id, app_version, level, event, message,
					 tb="", context=None, screenshot_bytes=None, extra_secrets=()):
	"""Store or deduplicate a companion log entry."""
	now = int(time.time())
	level = (level or "INFO").upper()[:16]
	event = str(event or "log")[:64]
	app_version = str(app_version or "")[:32]
	message = protocol.scrub_secrets(message, extra_secrets)[:4000]
	tb = protocol.scrub_secrets(tb, extra_secrets)[:8000]
	ctx_str = protocol.scrub_secrets(json.dumps(context or {}), extra_secrets)[:4000]
	fp = protocol.error_fingerprint(event, message, app_version)

	if screenshot_bytes and len(screenshot_bytes) > MAX_SCREENSHOT_BYTES:
		screenshot_bytes = None

	if not screenshot_bytes:
		try:
			existing = await db.fetchall(
				"SELECT id, occurrences FROM companion_logs "
				"WHERE device_id = %s AND fingerprint = %s AND last_seen_at >= %s "
				"ORDER BY id DESC LIMIT 1",
				[device_id, fp, now - 3600],
			)
			if existing:
				row = existing[0]
				await db.execute(
					"UPDATE companion_logs SET occurrences = %s, last_seen_at = %s WHERE id = %s",
					[int(row.get("occurrences") or 1) + 1, now, row["id"]],
				)
				return row["id"]
		except Exception as e:
			log.warning(f"companion log dedupe skipped: {e}")

	await db.insert("companion_logs", {
		"user_id": int(user_id),
		"device_id": device_id,
		"app_version": app_version,
		"level": level,
		"event": event,
		"message": message,
		"traceback": tb,
		"context": ctx_str,
		"fingerprint": fp,
		"occurrences": 1,
		"screenshot": screenshot_bytes,
		"created_at": now,
		"last_seen_at": now,
	})
	return None
