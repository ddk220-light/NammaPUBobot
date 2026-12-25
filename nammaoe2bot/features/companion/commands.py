# -*- coding: utf-8 -*-
"""Slash command handlers for /link_pc, /unlink_pc, /companion_status, and /external_lobby."""
import re
import time

from nextcord import Colour, Embed

from . import COMPANION_RELEASES_URL, store
from .hub import hub


async def external_lobby(ctx, game_id, password=None, only_me=False):
	"""Push a join_lobby event for an external AoE2 lobby (e.g. a public or test lobby)."""
	cleaned = re.sub(r"^aoe2de://\d+/", "", str(game_id or "").strip()).strip()
	if not cleaned.isdigit():
		msg = "Please provide a valid AoE2 lobby/game ID (digits or `aoe2de://0/<id>`)."
		if getattr(ctx, "interaction", None):
			await ctx.interaction.response.send_message(msg, ephemeral=True)
		else:
			await ctx.reply(msg)
		return

	gid = int(cleaned)
	pw = (password or "").strip()
	targets = [int(ctx.author.id)] if only_me else list(hub.connected_user_ids())

	sent_users = 0
	for uid in targets:
		count = await hub.send_to_user(uid, {
			"type": "join_lobby",
			"match_id": None,
			"game_id": gid,
			"lobby_name": f"External Lobby {gid}",
			"password": pw,
			"team": None,
			"color": None,
			"in_external_match": False,
		})
		if count > 0:
			sent_users += 1

	pw_note = "with passcode (sent only to apps)" if pw else "no passcode"
	scope_note = "only your PC" if only_me else f"**{sent_users}** connected companion player(s)"
	embed = Embed(
		title=f"Sent Lobby `{gid}`",
		colour=Colour(0x27b75e) if sent_users else Colour(0xf0ad4e),
		description=(
			f"Pushed `aoe2de://0/{gid}` ({pw_note}) to {scope_note}."
			+ ("" if sent_users else "\n\nNo companion PCs are currently online. Run `/link_pc` to pair.")
		),
	)
	if getattr(ctx, "interaction", None):
		await ctx.interaction.response.send_message(embed=embed, ephemeral=bool(only_me or pw))
	else:
		await ctx.reply(embed=embed)


async def link_pc(ctx):
	"""Generate a one-time 6-char pairing code and personalized setup instructions."""
	code, expires_at = await store.create_pairing_code(ctx.author.id)
	user_name = getattr(ctx.author, "display_name", str(ctx.author))

	embed = Embed(
		title="Pair Namma AoE2 Companion",
		colour=Colour(0x27b75e),
		description=(
			f"Hey **{user_name}**! Use the one-time pairing code below to link your "
			f"Windows PC (Steam AoE2: DE only) with your Discord account."
		),
	)
	embed.add_field(
		name="Your Pairing Code (expires in 10 min)",
		value=f"```{code}```\nExpires <t:{expires_at}:R>",
		inline=False,
	)
	embed.add_field(
		name="Setup Instructions",
		value=(
			f"1. **Download** `NammaCompanion-win-Setup.exe` from {COMPANION_RELEASES_URL}.\n"
			"2. **Run the installer** — installs per-user (no admin rights needed).\n"
			"   ⚠️ **Windows SmartScreen notice:** Because the installer is not code-signed yet, "
			"Windows may show *\"Windows protected your PC\"* on the **first install only**. "
			"Click **More info → Run anyway**. Future auto-updates won't trigger this.\n"
			f"3. **Paste your pairing code** (`{code}`) into the first-run window.\n"
			"4. **AoE2: DE Display Mode:** Set *Full Desktop / Borderless* (not Exclusive Fullscreen) "
			"so the semi-transparent overlay can appear in menus and auto-hide during matches.\n"
			"5. **Customize anytime** by hovering/clicking the overlay badge: toggle *Allow me to host*, "
			"pick your favorite color, auto-join, and password mode (clipboard vs auto-type)."
		),
		inline=False,
	)
	embed.set_footer(text="Only you can see this message. Never share your pairing code.")

	if getattr(ctx, "interaction", None):
		await ctx.interaction.response.send_message(embed=embed, ephemeral=True)
	else:
		await ctx.reply(embed=embed)


async def unlink_pc(ctx):
	"""Revoke all paired companion devices for the caller and disconnect them."""
	count = await store.revoke_all_devices(ctx.author.id)
	await hub.disconnect_user(ctx.author.id, reason="unlinked")
	if count:
		msg = f"Unlinked **{count}** companion device(s). You can re-pair anytime with `/link_pc`."
	else:
		msg = "You didn't have any linked companion devices."
	if getattr(ctx, "interaction", None):
		await ctx.interaction.response.send_message(msg, ephemeral=True)
	else:
		await ctx.reply(msg)


async def companion_status(ctx):
	"""Show the caller's linked PCs, app versions, and live connection state."""
	devices = await store.list_devices_for_user(ctx.author.id)
	online = hub.is_user_online(ctx.author.id)
	if not devices:
		msg = "No companion PCs linked yet. Run `/link_pc` to get started!"
		if getattr(ctx, "interaction", None):
			await ctx.interaction.response.send_message(msg, ephemeral=True)
		else:
			await ctx.reply(msg)
		return

	lines = []
	now = int(time.time())
	live_devs = hub.sessions.get(int(ctx.author.id)) or {}
	for d in devices:
		did = d["device_id"]
		dot = "🟢 Online" if did in live_devs else "⚪ Offline"
		ver = d.get("app_version") or "unknown"
		name = d.get("device_name") or "Windows PC"
		prefs = d.get("prefs") or {}
		host_tag = " · host-eligible" if prefs.get("can_host") else ""
		last_seen = d.get("last_seen") or now
		lines.append(f"{dot} — **{name}** (`v{ver}`{host_tag}) · last seen <t:{last_seen}:R>")

	embed = Embed(
		title="Your Companion Devices",
		colour=Colour(0x27b75e) if online else Colour(0x747f8d),
		description="\n".join(lines),
	)
	if getattr(ctx, "interaction", None):
		await ctx.interaction.response.send_message(embed=embed, ephemeral=True)
	else:
		await ctx.reply(embed=embed)
