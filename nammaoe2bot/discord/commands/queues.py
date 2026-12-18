__all__ = ['add', 'remove', 'add_player', 'remove_player', 'start', 'split', 'reset', 'my_phrase']

from nextcord import Member
from nammaoe2bot.runtime.utils import error_embed, join_and, find
from nammaoe2bot.exceptions import Exceptions as Exc
from nammaoe2bot.pickup.expire import expire
from nammaoe2bot.pickup.phrases import format_phrase, phrases
from nammaoe2bot.pickup.responses import QueueResponses as Qr


async def _send_personal_add_phrase(ctx, added_queues):
	if not getattr(ctx.qc.cfg, "add_phrases_enabled", True):
		return
	template = await phrases.get_phrase(ctx.channel.id, ctx.author.id)
	if not template:
		template = getattr(ctx.qc.cfg, "add_phrase_default", None)
	if not template:
		return
	text = format_phrase(template, member=ctx.author, channel=ctx.channel, queues=added_queues)
	private = getattr(ctx.qc.cfg, "add_phrase_visibility", "public") == "private"
	if hasattr(ctx, "reply_personal"):
		await ctx.reply_personal(text, private=private)
	else:
		await ctx.reply(text)


async def add(ctx, queues: str = None):
	""" add author to channel queues """
	await ctx.qc.check_allowed_to_add(ctx, ctx.author)

	targets = queues.lower().split(" ") if queues else []
	# select the only one queue on the channel
	if not len(targets) and len(ctx.qc.queues) == 1:
		t_queues = ctx.qc.queues

	# select queues requested by user
	elif len(targets):
		t_queues = [q for q in ctx.qc.queues if any(
			(t == q.name.lower() or t in (a["alias"].lower() for a in q.cfg.aliases) for t in targets)
		)]

	# select active queues or default queues if no active queues
	else:
		t_queues = [q for q in ctx.qc.queues if len(q.queue) and q.cfg.is_default]
		if not len(t_queues):
			t_queues = [q for q in ctx.qc.queues if q.cfg.is_default]

	qr = dict()  # get queue responses
	for q in t_queues:
		qr[q] = await q.add_member(ctx, ctx.author)
		if qr[q] == Qr.QueueStarted:
			await _send_personal_add_phrase(ctx, [q])
			await ctx.notice(ctx.qc.topic)
			return

	if len(not_allowed := [q for q in qr.keys() if qr[q] == Qr.NotAllowed]):
		await ctx.error(ctx.qc.gt("You are not allowed to add to {queues} queues.".format(
			queues=join_and([f"**{q.name}**" for q in not_allowed])
		)))

	if added_queues := [q for q, resp in qr.items() if resp == Qr.Success]:
		await ctx.qc.update_expire(ctx.author)
		await _send_personal_add_phrase(ctx, added_queues)
		await ctx.notice(ctx.qc.topic)
	else:  # have to give some response for slash commands
		await ctx.ignore(content=ctx.qc.topic, embed=error_embed(ctx.qc.gt("Action had no effect."), title=None))


async def remove(ctx, queues: str = None):
	""" add author from channel queues """
	targets = queues.lower().split(" ") if queues else []

	if not len(targets):
		t_queues = [q for q in ctx.qc.queues if q.is_added(ctx.author)]
	else:
		t_queues = [
			q for q in ctx.qc.queues if
			any((t == q.name.lower() or t in (a["alias"].lower() for a in q.cfg.aliases) for t in targets)) and
			q.is_added(ctx.author)
		]

	if len(t_queues):
		for q in t_queues:
			q.pop_members(ctx.author)

		if not any((q.is_added(ctx.author) for q in ctx.qc.queues)):
			expire.cancel(ctx.qc, ctx.author)

		await ctx.notice(ctx.qc.topic)
	else:
		await ctx.ignore(content=ctx.qc.topic, embed=error_embed(ctx.qc.gt("Action had no effect."), title=None))


async def add_player(ctx, player: Member, queue: str):
	""" Add a player to a queue """
	ctx.check_perms(ctx.Perms.MODERATOR)
	if (p := await ctx.get_member(player)) is None:
		raise Exc.SyntaxError(ctx.qc.gt("Specified user not found."))
	if (q := find(lambda i: i.name.lower() == queue.lower(), ctx.qc.queues)) is None:
		raise Exc.SyntaxError(f"Queue '{queue}' not found on the channel.")

	resp = await q.add_member(ctx, p)
	if resp == Qr.Success:
		await ctx.qc.update_expire(p)
		await ctx.reply(ctx.qc.topic)
	elif resp == Qr.QueueStarted:
		await ctx.reply(ctx.qc.topic)
	else:
		await ctx.error(f"Got bad queue response: {resp.__name__}.")


async def remove_player(ctx, player: Member, queues: str = None):
	""" Remove a player from queues """
	ctx.check_perms(ctx.Perms.MODERATOR)

	if (p := await ctx.get_member(player)) is None:
		raise Exc.SyntaxError(ctx.qc.gt("Specified user not found."))
	ctx.author = p
	await remove(ctx, queues=queues)


async def start(ctx, queue: str = None, skip_check_in: bool = False):
	""" Manually start a queue """
	ctx.check_perms(ctx.Perms.MODERATOR)
	if (q := find(lambda i: i.name.lower() == queue.lower(), ctx.qc.queues)) is None:
		raise Exc.SyntaxError(f"Queue '{queue}' not found on the channel.")
	await q.start(ctx, skip_check_in=skip_check_in)
	await ctx.reply(ctx.qc.topic)


async def split(ctx, queue: str, group_size: int = None, sort_by_rating: bool = False):
	""" Split queue players into X separate matches """
	ctx.check_perms(ctx.Perms.MODERATOR)
	if (q := find(lambda i: i.name.lower() == queue.lower(), ctx.qc.queues)) is None:
		raise Exc.SyntaxError(f"Queue '{queue}' not found on the channel.")
	await q.split(ctx, group_size=group_size, sort_by_rating=sort_by_rating)
	await ctx.reply(ctx.qc.topic)


async def reset(ctx, queue: str = None):
	""" Reset all or specified queue """
	ctx.check_perms(ctx.Perms.MODERATOR)
	if queue:
		if (q := find(lambda i: i.name.lower() == queue.lower(), ctx.qc.queues)) is None:
			raise Exc.SyntaxError(f"Queue '{queue}' not found on the channel.")
		await q.reset()
	else:
		for q in ctx.qc.queues:
			await q.reset()
	await ctx.reply(ctx.qc.topic)


async def my_phrase(ctx, phrase: str = None, clear: bool = False):
	""" View, set, or clear the caller's personal queue-add message """
	if clear or phrase is not None:
		if not getattr(ctx.qc.cfg, "allow_self_phrases", True):
			raise Exc.PermissionError("Players are not allowed to configure their own add messages on this channel.")

	if clear:
		await phrases.clear_phrases(ctx.channel.id, user_id=ctx.author.id)
		msg = "Cleared your personal add message."
	elif phrase is not None:
		clean = await phrases.set_phrase(ctx.channel.id, ctx.author.id, phrase)
		msg = f"Saved your personal add message:\n> {clean}"
	else:
		rows = await phrases.list_phrases(ctx.channel.id, user_id=ctx.author.id)
		if rows:
			lines = "\n".join(f"• {row['phrase']}" for row in rows)
			msg = f"Your personal add message(s):\n{lines}"
		else:
			msg = "You don't have a personal add message set on this channel."

	if hasattr(ctx, "reply_personal"):
		await ctx.reply_personal(msg, private=True)
	else:
		await ctx.reply(msg)

