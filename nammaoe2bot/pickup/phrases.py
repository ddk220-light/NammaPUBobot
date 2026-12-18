# -*- coding: utf-8 -*-
from random import choice

from nammaoe2bot.exceptions import Exceptions as Exc
from nammaoe2bot.runtime.database import db
from nammaoe2bot.runtime.utils import SafeTemplateDict, get_nick

MAX_PHRASE_LENGTH = 2000

db.ensure_table(dict(
	tname="player_phrases",
	columns=[
		dict(cname="channel_id", ctype=db.types.int),
		dict(cname="user_id", ctype=db.types.int),
		dict(cname="phrase", ctype=db.types.text),
	]
))


def validate_phrase(phrase: str) -> str:
	text = (phrase or "").strip()
	if not text:
		raise Exc.ValueError("Phrase cannot be empty.")
	if len(text) > MAX_PHRASE_LENGTH:
		raise Exc.ValueError(f"Phrase must be {MAX_PHRASE_LENGTH} characters or less.")
	return text


def format_phrase(template: str, *, member, channel, queues=None) -> str:
	queue_names = ", ".join(q.name for q in queues) if queues else ""
	return template.format_map(SafeTemplateDict(
		player=get_nick(member),
		mention=getattr(member, "mention", get_nick(member)),
		channel=getattr(channel, "mention", f"#{getattr(channel, 'name', '')}"),
		queues=queue_names,
	))


class Phrases:

	@staticmethod
	async def get_phrase(channel_id: int, user_id: int) -> str | None:
		rows = await db.select(
			['phrase'],
			'player_phrases',
			where=dict(channel_id=channel_id, user_id=user_id),
		)
		valid = [r['phrase'] for r in (rows or []) if r.get('phrase')]
		return choice(valid) if valid else None

	@staticmethod
	async def list_phrases(channel_id: int, user_id: int = None) -> list[dict]:
		where = dict(channel_id=channel_id)
		if user_id is not None:
			where['user_id'] = user_id
		return list(await db.select(['user_id', 'phrase'], 'player_phrases', where=where) or [])

	@staticmethod
	async def add_phrase(channel_id: int, user_id: int, phrase: str) -> str:
		clean = validate_phrase(phrase)
		await db.insert('player_phrases', dict(
			channel_id=channel_id,
			user_id=user_id,
			phrase=clean,
		))
		return clean

	@staticmethod
	async def set_phrase(channel_id: int, user_id: int, phrase: str) -> str:
		clean = validate_phrase(phrase)
		await db.delete('player_phrases', where=dict(channel_id=channel_id, user_id=user_id))
		await db.insert('player_phrases', dict(
			channel_id=channel_id,
			user_id=user_id,
			phrase=clean,
		))
		return clean

	@staticmethod
	async def clear_phrases(channel_id: int, user_id: int = None) -> None:
		where = dict(channel_id=channel_id)
		if user_id is not None:
			where['user_id'] = user_id
		await db.delete('player_phrases', where=where)


phrases = Phrases()
