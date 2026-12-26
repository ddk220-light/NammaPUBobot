# -*- coding: utf-8 -*-
"""Automatic Discord voice-channel team splitting (streamer-preserving).

Inspects all voice channels in the guild, automatically finds 1 (or 2) empty
voice channels — zero hardcoded channel IDs — and moves teams without dropping
an active screen-share whenever possible.
"""
from collections import Counter

from nammaoe2bot.runtime.console import log


def plan_voice_split(t1_members, t2_members, guild_voice_channels):
	"""Pure planner for splitting two teams across Discord voice channels.

	``t1_members`` / ``t2_members``: lists of dicts:
	  ``{"id": int, "channel_id": int | None, "streaming": bool}``
	``guild_voice_channels``: list of dicts:
	  ``{"id": int, "name": str, "member_count": int}``

	Returns ``{"moves": [(user_id, target_channel_id), ...], "moved_streamers": [user_id, ...], "reason": str}``.
	"""
	t1_vc = [m for m in t1_members if m.get("channel_id") is not None]
	t2_vc = [m for m in t2_members if m.get("channel_id") is not None]
	if not t1_vc and not t2_vc:
		return {"moves": [], "moved_streamers": [], "reason": "no_players_in_voice"}

	# Find the "home" channel where most match players are already gathered.
	vc_counts = Counter(m["channel_id"] for m in (t1_vc + t2_vc))
	home_vc_id = vc_counts.most_common(1)[0][0]

	# Find empty voice channels (excluding home).
	empty_vcs = [
		vc["id"] for vc in guild_voice_channels
		if vc.get("member_count", 0) == 0 and vc["id"] != home_vc_id
	]
	if not empty_vcs:
		return {"moves": [], "moved_streamers": [], "reason": "no_empty_vc"}

	s1 = sum(1 for m in t1_vc if m.get("streaming"))
	s2 = sum(1 for m in t2_vc if m.get("streaming"))

	# Keep the team with more active streamers in the home VC so their stream stays alive.
	if s2 > s1:
		stay_team, move_team = t2_vc, t1_vc
		reason = "team2_streaming_stays"
	else:
		stay_team, move_team = t1_vc, t2_vc
		reason = "team1_streaming_stays" if s1 > s2 else "team1_default_stays"

	stay_target = home_vc_id
	move_target = empty_vcs[0]

	# If staying team isn't even mostly in home_vc and we have 2 empty VCs, put both teams in fresh ones.
	if stay_team and all(m["channel_id"] != home_vc_id for m in stay_team) and len(empty_vcs) >= 2:
		stay_target = empty_vcs[0]
		move_target = empty_vcs[1]
		reason += "_both_fresh"

	moves = []
	moved_streamers = []
	for m in stay_team:
		if m["channel_id"] != stay_target:
			moves.append((m["id"], stay_target))
			if m.get("streaming"):
				moved_streamers.append(m["id"])
	for m in move_team:
		if m["channel_id"] != move_target:
			moves.append((m["id"], move_target))
			if m.get("streaming"):
				moved_streamers.append(m["id"])

	return {"moves": moves, "moved_streamers": moved_streamers, "reason": reason}


def _snapshot_member(member):
	vs = getattr(member, "voice", None)
	ch = getattr(vs, "channel", None) if vs else None
	return {
		"id": int(member.id),
		"channel_id": int(ch.id) if ch else None,
		"streaming": bool(getattr(vs, "self_stream", False)) if vs else False,
	}


async def split_teams_in_voice(match, channel=None):
	"""Execute streamer-preserving voice split for a live match (best-effort)."""
	try:
		if len(match.teams) < 2 or not match.teams[0] or not match.teams[1]:
			return None
		guild = getattr(getattr(match, "qc", None), "guild", None) or getattr(channel, "guild", None)
		if guild is None:
			return None

		t1_snaps = [_snapshot_member(m) for m in match.teams[0]]
		t2_snaps = [_snapshot_member(m) for m in match.teams[1]]
		guild_vcs = [
			{"id": int(vc.id), "name": vc.name, "member_count": len(vc.members)}
			for vc in getattr(guild, "voice_channels", [])
		]

		plan = plan_voice_split(t1_snaps, t2_snaps, guild_vcs)
		if not plan["moves"]:
			log.info(f"voice_split match=#{match.id}: no moves ({plan['reason']})")
			return plan

		vc_by_id = {int(vc.id): vc for vc in guild.voice_channels}
		member_by_id = {int(m.id): m for m in list(match.teams[0]) + list(match.teams[1])}

		moved = 0
		for uid, target_vc_id in plan["moves"]:
			member = member_by_id.get(uid)
			target_vc = vc_by_id.get(target_vc_id)
			if member is None or target_vc is None:
				continue
			try:
				await member.move_to(target_vc, reason=f"NammaPUBobot match #{match.id} team split")
				moved += 1
			except Exception as e:
				log.warning(f"voice_split move failed user={uid} -> {target_vc.name}: {e}")

		if plan["moved_streamers"] and channel is not None:
			mentions = " ".join(f"<@{uid}>" for uid in plan["moved_streamers"])
			try:
				await channel.send(
					f"Moved {mentions} to the other team voice channel — click **Share Screen** to resume your stream!"
				)
			except Exception:
				pass

		log.info(f"voice_split match=#{match.id}: moved {moved}/{len(plan['moves'])} ({plan['reason']})")
		return plan
	except Exception as e:
		log.error(f"voice_split match=#{getattr(match, 'id', '?')} failed: {e}")
		return None
