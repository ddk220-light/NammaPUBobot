# -*- coding: utf-8 -*-
"""Slash command handlers for /link_pc, /unlink_pc, and /companion_status."""
import time

from nextcord import Colour, Embed

from . import COMPANION_RELEASES_URL, store
from .hub import hub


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
