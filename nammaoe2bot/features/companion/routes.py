# -*- coding: utf-8 -*-
"""aiohttp route handlers for the Namma AoE2 Windows Companion app."""
import base64

import aiohttp
from aiohttp import web

from nammaoe2bot.runtime.console import log

from . import MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, protocol, store
from .hub import hub


def _bearer_token(request):
	auth = request.headers.get("Authorization") or ""
	if auth.lower().startswith("bearer "):
		return auth[7:].strip()
	return ""


async def handle_pair(request):
	"""POST /api/client/pair {code, device_name, app_version}"""
	try:
		body = await request.json()
	except Exception:
		return web.json_response({"error": "invalid_json"}, status=400)

	code = body.get("code") or ""
	device_name = str(body.get("device_name") or "Windows PC")[:100]
	app_version = str(body.get("app_version") or "0.1.0")[:32]
	res = await store.redeem_pairing_code(code, device_name=device_name, app_version=app_version)
	if not res:
		return web.json_response({"error": "invalid_or_expired_code"}, status=401)

	device_id, user_id, raw_token = res
	return web.json_response({
		"device_id": device_id,
		"user_id": user_id,
		"token": raw_token,
		"protocol_version": PROTOCOL_VERSION,
		"flags": dict(hub.flags),
		"prefs": dict(protocol.DEFAULT_PREFS),
	})


async def handle_logs(request):
	"""POST /api/client/logs (Authorization: Bearer <token>)"""
	raw_token = _bearer_token(request)
	dev = await store.get_device_by_token(raw_token)
	if not dev:
		return web.json_response({"error": "unauthorized"}, status=401)

	device_id = dev["device_id"]
	if hub.is_rate_limited(device_id):
		return web.json_response({"error": "rate_limited"}, status=429)

	try:
		body = await request.json()
	except Exception:
		return web.json_response({"error": "invalid_json"}, status=400)

	screenshot_bytes = None
	b64 = body.get("screenshot_b64")
	if b64 and hub.flags.get("screenshots_enabled", True):
		try:
			screenshot_bytes = base64.b64decode(b64, validate=True)
			if len(screenshot_bytes) > store.MAX_SCREENSHOT_BYTES:
				screenshot_bytes = None
		except Exception:
			screenshot_bytes = None

	await store.record_log(
		user_id=dev["user_id"],
		device_id=device_id,
		app_version=body.get("app_version") or dev.get("app_version") or "",
		level=body.get("level") or "ERROR",
		event=body.get("event") or "client_error",
		message=body.get("message") or "",
		tb=body.get("traceback") or "",
		context=body.get("context") or {},
		screenshot_bytes=screenshot_bytes,
		extra_secrets=(raw_token,),
	)
	return web.json_response({"ok": True})


async def handle_ws_client(request):
	"""GET /ws/client — persistent companion WebSocket."""
	ws = web.WebSocketResponse(heartbeat=30.0)
	await ws.prepare(request)

	raw_token = _bearer_token(request)
	app_version = request.headers.get("X-App-Version") or ""
	user_id = None
	device_id = None

	try:
		if not raw_token:
			msg = await ws.receive_json(timeout=10.0)
			if not isinstance(msg, dict) or msg.get("type") != "hello":
				await ws.send_json({"type": "error", "error": "expected_hello"})
				await ws.close()
				return ws
			raw_token = str(msg.get("token") or "")
			app_version = str(msg.get("app_version") or app_version)
			proto = int(msg.get("protocol_version") or 1)
			if proto < MIN_PROTOCOL_VERSION:
				await ws.send_json({
					"type": "upgrade_required",
					"min_protocol_version": MIN_PROTOCOL_VERSION,
				})
				await ws.close()
				return ws
			prefs_in = msg.get("prefs")
			device_name = str(msg.get("device_name") or "")
		else:
			prefs_in = None
			device_name = ""

		dev = await store.get_device_by_token(raw_token)
		if not dev:
			await ws.send_json({"type": "error", "error": "unauthorized"})
			await ws.close()
			return ws

		user_id = int(dev["user_id"])
		device_id = dev["device_id"]
		prefs = protocol.sanitize_prefs(prefs_in if prefs_in is not None else dev.get("prefs"))
		hub.register(
			user_id, device_id, ws,
			app_version=app_version,
			prefs=prefs,
			device_name=device_name or dev.get("device_name") or "",
		)
		await store.touch_device(
			device_id,
			app_version=app_version or None,
			prefs=prefs if prefs_in is not None else None,
			device_name=device_name or None,
		)

		await ws.send_json({
			"type": "welcome",
			"user_id": user_id,
			"device_id": device_id,
			"protocol_version": PROTOCOL_VERSION,
			"flags": dict(hub.flags),
			"prefs": prefs,
		})

		async for raw_msg in ws:
			if raw_msg.type == aiohttp.WSMsgType.TEXT:
				try:
					data = raw_msg.json()
				except ValueError:
					continue
				if not isinstance(data, dict):
					continue
				mtype = data.get("type")
				if mtype == "ping":
					await ws.send_json({"type": "pong"})
				elif mtype == "prefs":
					new_prefs = protocol.sanitize_prefs(data.get("prefs"))
					hub.update_prefs(user_id, device_id, new_prefs)
					await store.touch_device(device_id, prefs=new_prefs)
					await ws.send_json({"type": "prefs_saved", "prefs": new_prefs})
				elif mtype == "hello":
					app_version = str(data.get("app_version") or app_version)
					new_prefs = protocol.sanitize_prefs(data.get("prefs"))
					hub.update_prefs(user_id, device_id, new_prefs)
					await store.touch_device(device_id, app_version=app_version or None, prefs=new_prefs)
				elif mtype == "host_failed":
					mid = data.get("match_id")
					reason = str(data.get("reason") or "")[:300]
					if mid is not None:
						await hub.handle_host_failed(mid, user_id, reason=reason)
			elif raw_msg.type in (aiohttp.WSMsgType.ERROR, aiohttp.WSMsgType.CLOSE):
				break
	except Exception as e:
		log.warning(f"Companion WS closed with error (user={user_id}): {e}")
	finally:
		if user_id is not None and device_id is not None:
			hub.unregister(user_id, device_id, ws=ws)
	return ws


def register_routes(app):
	app.router.add_post("/api/client/pair", handle_pair)
	app.router.add_post("/api/client/logs", handle_logs)
	app.router.add_get("/ws/client", handle_ws_client)
