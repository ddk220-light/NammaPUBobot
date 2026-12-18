# -*- coding: utf-8 -*-
import asyncio
import types
from unittest.mock import AsyncMock, Mock

import pytest

from nammaoe2bot.discord.commands import admin, queues as queue_commands
from nammaoe2bot.exceptions import Exceptions as Exc
from nammaoe2bot.pickup import phrases as phrases_module
from nammaoe2bot.pickup.responses import QueueResponses as Qr


class _FakePhraseDB:
	def __init__(self, rows=None):
		self.rows = list(rows or [])

	async def select(self, columns, table, where=None, **_kw):
		assert table == 'player_phrases'
		where = where or {}
		out = [
			{c: r[c] for c in columns}
			for r in self.rows
			if all(r.get(k) == v for k, v in where.items())
		]
		return out

	async def insert(self, table, d, **_kw):
		assert table == 'player_phrases'
		self.rows.append(dict(d))
		return 1

	async def delete(self, table, where=None):
		assert table == 'player_phrases'
		where = where or {}
		self.rows = [
			r for r in self.rows
			if not all(r.get(k) == v for k, v in where.items())
		]


def _member(uid=101, name='Siva'):
	return types.SimpleNamespace(id=uid, name=name, nick=None, mention=f'<@{uid}>', roles=[])


class _FakeQueue:
	def __init__(self, responses):
		self.name = '1v1'
		self.queue = []
		self.cfg = types.SimpleNamespace(is_default=True, aliases=[])
		self._responses = list(responses or [Qr.Success])

	async def add_member(self, _ctx, _m):
		return self._responses.pop(0)


def _ctx(*, author=None, cfg_overrides=None, responses=None):
	author = author or _member()
	cfg_data = dict(
		add_phrases_enabled=True,
		add_phrase_visibility='public',
		add_phrase_default=None,
		allow_self_phrases=True,
	)
	if cfg_overrides:
		cfg_data.update(cfg_overrides)

	q = _FakeQueue(responses)
	qc = types.SimpleNamespace(
		id=900,
		cfg=types.SimpleNamespace(**cfg_data),
		queues=[q],
		topic='> **1v1** (1/2)',
		check_allowed_to_add=AsyncMock(),
		update_expire=AsyncMock(),
	)
	ctx = types.SimpleNamespace(
		qc=qc,
		channel=types.SimpleNamespace(id=900, name='pickups', mention='<#900>'),
		author=author,
		Perms=types.SimpleNamespace(MODERATOR='moderator'),
		check_perms=Mock(),
		get_member=AsyncMock(side_effect=lambda m: m),
		reply=AsyncMock(),
		reply_personal=AsyncMock(),
		notice=AsyncMock(),
		ignore=AsyncMock(),
		error=AsyncMock(),
		success=AsyncMock(),
	)
	return ctx


def test_phrases_crud_and_formatting(monkeypatch):
	fake_db = _FakePhraseDB()
	monkeypatch.setattr(phrases_module, 'db', fake_db)

	async def run():
		assert await phrases_module.Phrases.get_phrase(900, 101) is None
		await phrases_module.Phrases.add_phrase(900, 101, 'Hello!')
		assert await phrases_module.Phrases.get_phrase(900, 101) == 'Hello!'
		await phrases_module.Phrases.set_phrase(900, 101, 'Updated!')
		rows = await phrases_module.Phrases.list_phrases(900, 101)
		assert rows == [{'user_id': 101, 'phrase': 'Updated!'}]
		await phrases_module.Phrases.clear_phrases(900, 101)
		assert await phrases_module.Phrases.get_phrase(900, 101) is None

	asyncio.run(run())

	member = _member(101, 'Siva')
	channel = types.SimpleNamespace(name='pickups', mention='<#900>')
	q = types.SimpleNamespace(name='4v4')
	rendered = phrases_module.format_phrase(
		'Hi {mention} ({player}) in {channel} [{queues}] {unknown}',
		member=member, channel=channel, queues=[q],
	)
	assert rendered == 'Hi <@101> (Siva) in <#900> [4v4] {unknown}'


def test_add_shows_personal_phrase_publicly_and_privately(monkeypatch):
	fake_db = _FakePhraseDB([{'channel_id': 900, 'user_id': 101, 'phrase': 'GLHF {player}!'}])
	monkeypatch.setattr(phrases_module, 'db', fake_db)

	ctx_pub = _ctx(cfg_overrides={'add_phrase_visibility': 'public'})
	asyncio.run(queue_commands.add(ctx_pub))
	ctx_pub.reply_personal.assert_awaited_once_with('GLHF Siva!', private=False)
	ctx_pub.notice.assert_awaited_once_with(ctx_pub.qc.topic)

	ctx_priv = _ctx(cfg_overrides={'add_phrase_visibility': 'private'})
	asyncio.run(queue_commands.add(ctx_priv))
	ctx_priv.reply_personal.assert_awaited_once_with('GLHF Siva!', private=True)


def test_add_respects_toggle_fallback_and_queue_start(monkeypatch):
	fake_db = _FakePhraseDB([{'channel_id': 900, 'user_id': 101, 'phrase': 'Personal!'}])
	monkeypatch.setattr(phrases_module, 'db', fake_db)

	ctx_off = _ctx(cfg_overrides={'add_phrases_enabled': False})
	asyncio.run(queue_commands.add(ctx_off))
	ctx_off.reply_personal.assert_not_awaited()

	ctx_fallback = _ctx(
		author=_member(202, 'Other'),
		cfg_overrides={'add_phrase_default': 'Welcome {mention} to {queues}!'},
	)
	asyncio.run(queue_commands.add(ctx_fallback))
	ctx_fallback.reply_personal.assert_awaited_once_with('Welcome <@202> to 1v1!', private=False)

	ctx_started = _ctx(responses=[Qr.QueueStarted])
	asyncio.run(queue_commands.add(ctx_started))
	ctx_started.reply_personal.assert_awaited_once_with('Personal!', private=False)
	ctx_started.notice.assert_awaited_once_with(ctx_started.qc.topic)


def test_admin_and_self_phrase_commands(monkeypatch):
	fake_db = _FakePhraseDB()
	monkeypatch.setattr(phrases_module, 'db', fake_db)
	target = _member(303, 'Target')

	async def run():
		ctx_mod = _ctx()
		await admin.phrases_add(ctx_mod, target, 'Mod message')
		assert fake_db.rows == [{'channel_id': 900, 'user_id': 303, 'phrase': 'Mod message'}]
		await admin.phrases_list(ctx_mod, target)
		ctx_mod.reply.assert_awaited_once_with('• Mod message')
		await admin.phrases_clear(ctx_mod, target)
		assert fake_db.rows == []

		ctx_self = _ctx(author=target)
		await queue_commands.my_phrase(ctx_self, phrase='My own msg')
		assert fake_db.rows == [{'channel_id': 900, 'user_id': 303, 'phrase': 'My own msg'}]
		await queue_commands.my_phrase(ctx_self)
		ctx_self.reply_personal.assert_awaited_with('Your personal add message(s):\n• My own msg', private=True)
		await queue_commands.my_phrase(ctx_self, clear=True)
		assert fake_db.rows == []

	asyncio.run(run())

	ctx_locked = _ctx(author=target, cfg_overrides={'allow_self_phrases': False})
	with pytest.raises(Exc.PermissionError):
		asyncio.run(queue_commands.my_phrase(ctx_locked, phrase='Nope'))
