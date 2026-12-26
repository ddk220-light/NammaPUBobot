__all__ = ['show_teams', 'sub_me', 'sub_auto', 'sub_for', 'put', 'sub_force', 'report_admin', 'report', 'report_manual', 'lobby2']

from nextcord import Member
from typing import List  # noqa: UP035
from functools import wraps

from nammaoe2bot.runtime.utils import get, find  # noqa: F401

from nammaoe2bot.exceptions import Exceptions as Exc
from nammaoe2bot.pickup.match.match import Match


def author_match(coro):
	@wraps(coro)
	async def wrapper(ctx, *args, **kwargs):
		if (match := find(lambda m: m.qc == ctx.qc and ctx.author in m.players, ctx.qc.app.active_matches)) is None:
			raise Exc.NotFoundError(ctx.qc.gt("You are not in an active match."))
		return await coro(ctx, match, *args, **kwargs)
	return wrapper


@author_match
async def show_teams(ctx, match: Match):
	if match.state not in [Match.DRAFT, Match.WAITING_REPORT]:
		raise Exc.MatchStateError('Match must be on draft or waiting report state.')
	await match.draft.print(ctx)


@author_match
async def sub_me(ctx, match: Match):
	await match.draft.sub_me(ctx, ctx.author)


async def sub_auto(ctx, player: Member = None):
	who = player or ctx.author
	if (match := find(lambda m: m.qc == ctx.qc and who in m.players, ctx.qc.app.active_matches)) is None:
		raise Exc.NotInMatchError(ctx.qc.gt("Specified user is not in an active match."))
	if match.state == Match.CHECK_IN:
		swapped = await match.check_in.replace_player(ctx, who)
		if swapped is None:
			raise Exc.NotFoundError(ctx.qc.gt("There are no available players in the queue to substitute in."))
		await ctx.notice(match.qc.gt("{out} was substituted by {sub}. {sub}, please check in!").format(
			out=who.mention, sub=swapped.mention
		))
		await match.check_in.refresh(ctx)
	else:
		await match.draft.sub_auto(ctx, who)


async def sub_for(ctx, player: Member):
	if (match := find(lambda m: m.qc == ctx.qc and player in m.players, ctx.qc.app.active_matches)) is None:
		raise Exc.NotInMatchError(ctx.qc.gt("Specified user is not in a match."))
	await ctx.qc.check_allowed_to_add(ctx, ctx.author, queue=match.queue)
	await match.draft.sub_for(ctx, player, ctx.author)


async def sub_force(ctx, player1: Member, player2: Member):
	ctx.check_perms(ctx.Perms.MODERATOR)
	if (match := find(lambda m: m.qc == ctx.qc and player1 in m.players, ctx.qc.app.active_matches)) is None:
		raise Exc.NotFoundError(ctx.qc.gt("Specified user is not in a match."))
	if any((player2 in m.players for m in ctx.qc.app.active_matches)):
		raise Exc.InMatchError(ctx.qc.gt("Specified user is in an active match."))

	await match.draft.sub_for(ctx, player1, player2, force=True)


async def put(ctx, match_id: int, player: Member, team_name: str):
	ctx.check_perms(ctx.Perms.MODERATOR)
	if (match := find(lambda m: m.qc == ctx.qc and m.id == match_id, ctx.qc.app.active_matches)) is None:
		raise Exc.NotFoundError(ctx.qc.gt("Could not find match with specified id. Check `/matches`."))
	await match.draft.put(ctx, player, team_name)


async def report_admin(ctx, match_id: int, winner_team=None, draw=False, abort=False):
	ctx.check_perms(ctx.Perms.MODERATOR)
	if (match := find(lambda m: m.qc == ctx.qc and m.id == match_id, ctx.qc.app.active_matches)) is None:
		raise Exc.NotFoundError(ctx.qc.gt("Could not find match with specified id. Check `/matches`."))
	if winner_team is None and not draw and not abort:
		raise Exc.SyntaxError(ctx.qc.gt("Please specify a team name or draw."))

	if abort:
		await match.cancel(ctx)
	else:
		await match.report_win(ctx, winner_team, draw)


@author_match
async def report(ctx, match: Match, result):
	if result == 'loss':
		await match.report_loss(ctx, ctx.author, draw_flag=False)
	elif result == 'draw':
		await match.report_loss(ctx, ctx.author, draw_flag=1)
	elif result == 'abort':
		await match.report_loss(ctx, ctx.author, draw_flag=2)
	else:
		raise Exc.ValueError("Invalid result value.")


async def report_manual(ctx, queue: str, winners: List[Member], losers: List[Member], draw: bool = False):  # noqa: UP006
	""" Report a fake match """
	ctx.check_perms(ctx.Perms.MODERATOR)
	if (q := find(lambda i: i.name.lower() == queue.lower(), ctx.qc.queues)) is None:
		raise Exc.SyntaxError(f"Queue '{queue}' not found on the channel.")
	if any((winners.count(p) != 1 or p in losers for p in winners)):
		raise Exc.ValueError(f"Teams can not contain duplicate players.")  # noqa: F541
	if any((losers.count(p) != 1 or p in winners for p in losers)):
		raise Exc.ValueError(f"Teams can not contain duplicate players.")  # noqa: F541
	if not len(winners) or not len(losers):
		raise Exc.ValueError(f"Teams can not be empty.")  # noqa: F541
	await q.fake_ranked_match(ctx, winners, losers, draw=draw)


async def lobby2(ctx, gameid: str):
	"""Announce a live AoE2 lobby by its game id: this command's reply IS a self-updating
	lobby card (join link, map + thumbnail, server, settings, who's in with civs) and a
	Join button — like AOE2LobbyBOT's /lobby. When the game ends a results card is posted.
	If you're in a ranked match awaiting a result, it also links the game so the result
	posts automatically (best-effort, silent)."""
	from nammaoe2bot.features.lobby import announce, completed
	from nammaoe2bot.features.companion import protocol as companion_protocol
	from nammaoe2bot.features.companion.hub import hub as companion_hub

	game_id = completed.parse_game_id(gameid)
	if game_id is None:
		game_id = companion_protocol.extract_game_id(gameid)
	if game_id is None:
		raise Exc.SyntaxError(ctx.qc.gt(
			"Provide a numeric AoE2 game id (the number in `aoe2de://0/<id>` or `aoe2lobby.com/j/<id>`)."
		))

	# Bonus (silent): if the caller is in a ranked match awaiting a result, link this
	# game so the result posts automatically. Never errors the command if not. Done
	# first so the ranked row exists before the announcer's launch-time persist check.
	match = find(
		lambda m: m.qc == ctx.qc and m.ranked and m.state == Match.WAITING_REPORT and ctx.author in m.players,
		ctx.qc.app.active_matches,
	)
	if match is not None:
		try:
			await completed.link_manual(ctx.qc.id, match.id, game_id, ctx.author.id)
		except Exception:
			pass

	# Phase 1 companion auto-join: push join_lobby (password "tw") to everyone else
	# linked in this match (or all connected companions if outside a match).
	try:
		any_match = match or find(
			lambda m: m.qc == ctx.qc and m.state == Match.WAITING_REPORT and ctx.author in m.players,
			ctx.qc.app.active_matches,
		)
		if any_match is not None:
			await companion_hub.broadcast_join_lobby(any_match, game_id, exclude_user_id=ctx.author.id)
		else:
			await companion_hub.broadcast_lobby_join_all(game_id, exclude_user_id=ctx.author.id)
	except Exception:
		pass

	# This command's own reply becomes the live lobby card (so it reads "used /lobby2"),
	# which the announcer then edits in place as players join.
	inter = ctx.interaction
	if inter.response.is_done():
		msg = await inter.followup.send(embed=announce.loading_embed(game_id))
	else:
		await inter.response.send_message(embed=announce.loading_embed(game_id))
		msg = await inter.original_message()
	announce.start(msg, game_id, ctx.author.id)
