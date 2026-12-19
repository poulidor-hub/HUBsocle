# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""
Tests de la couche temps réel du socle : emit_event + endpoint SSE /api/events/stream.

Convention visée : toute donnée qui change côté serveur = 1 emit_event
+ 1 mapping useLiveEvents + 1 test backend (le test backend est ici).
"""
import asyncio
import json
from typing import Optional

import pytest
from httpx import AsyncClient

from hub_socle.auth import TokenPayload
from hub_socle.config import get_settings
from hub_socle.events import EventsHub, emit_event, events_hub


# ============================================================
# HELPERS
# ============================================================

def _make_token(username: str = "testuser", app_role: str = "user") -> TokenPayload:
    """TokenPayload stub — identique au helper conftest.create_mock_token."""
    return TokenPayload(
        sub=username,
        apps={get_settings().APP_SLUG: app_role} if app_role else {},
        token_type="user",
        exp=9999999999,
        iat=1000000000,
        jti=f"test-token-{username}",
    )


def _sse_events(text: str) -> list:
    """Parse un accumulé de chunks SSE (`data: {...}\\n\\n`) en liste de dicts."""
    events = []
    for block in text.split("\n\n"):
        for line in block.splitlines():
            if line.startswith("data: "):
                events.append(json.loads(line[len("data: "):]))
    return events


class _SSEStream:
    """
    Pilote ASGI incrémental pour consommer un flux SSE du socle.

    Pourquoi pas `client.stream()` (httpx) : ASGITransport attend la fin
    complète de l'app ASGI (`await self.app(...)`) avant de rendre la
    Response — un flux SSE infini resterait suspendu à l'ouverture du
    contexte, aucun chunk ne serait jamais lu. Ce harnais appelle l'app
    ASGI directement : chaque chunk est poussé dans une asyncio.Queue au
    fil de l'eau, et `close()` simule un `http.disconnect` — exactement le
    chemin de cleanup qu'emprunte un navigateur/nginx à la déconnexion
    (annulation du generator → `finally` → unsubscribe).

    NB : `spec_version` absent du scope → Starlette écoute les
    déconnexions (branche < 2.4 de StreamingResponse) — c'est ce qui
    permet au disconnect de couper le flux et de déclencher le cleanup.
    """

    def __init__(
        self,
        app,
        path: str = "/api/events/stream",
        headers: Optional[dict] = None,
        query_string: bytes = b"",
    ):
        self._app = app
        self._scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "GET",
            "scheme": "http",
            "path": path,
            "raw_path": path.encode(),
            "query_string": query_string,
            "root_path": "",
            "headers": [
                (k.lower().encode("latin-1"), v.encode("latin-1"))
                for k, v in (headers or {}).items()
            ],
            "client": ("testclient", 50000),
            "server": ("testserver", 80),
        }
        self.status_code: Optional[int] = None
        self.headers: dict = {}
        self._chunks: asyncio.Queue = asyncio.Queue()
        self._response_started = asyncio.Event()
        self._request_received = False
        self._disconnect = asyncio.Event()
        self._task: Optional[asyncio.Task] = None

    async def _receive(self):
        if not self._request_received:
            self._request_received = True
            return {"type": "http.request", "body": b"", "more_body": False}
        await self._disconnect.wait()
        return {"type": "http.disconnect"}

    async def _send(self, message):
        if message["type"] == "http.response.start":
            self.status_code = message["status"]
            self.headers = {
                k.decode("latin-1"): v.decode("latin-1")
                for k, v in message.get("headers", [])
            }
            self._response_started.set()
        elif message["type"] == "http.response.body":
            body = message.get("body", b"")
            if body:
                self._chunks.put_nowait(body.decode())

    async def open(self, timeout: float = 5.0) -> int:
        """Démarre l'app ASGI en tâche et attend les en-têtes de réponse."""
        self._task = asyncio.create_task(self._app(self._scope, self._receive, self._send))
        await asyncio.wait_for(self._response_started.wait(), timeout=timeout)
        assert self.status_code is not None
        return self.status_code

    async def read_until(self, needle: str, timeout: float = 5.0) -> str:
        """Lit les chunks au fil de l'eau jusqu'à trouver `needle` (timeout = échec propre)."""
        buf = ""

        async def _consume():
            nonlocal buf
            while needle not in buf:
                buf += await self._chunks.get()

        await asyncio.wait_for(_consume(), timeout=timeout)
        return buf

    async def close(self, timeout: float = 5.0) -> None:
        """Simule la déconnexion client et attend la fin de l'app (cleanup inclus)."""
        self._disconnect.set()
        if self._task is not None:
            await asyncio.wait_for(self._task, timeout=timeout)
            self._task = None


# ============================================================
# ENDPOINT SSE — GET /api/events/stream
# ============================================================

async def test_stream_requires_auth(client: AsyncClient):
    """Sans header Authorization ni ?token= → 401."""
    response = await client.get("/api/events/stream")

    assert response.status_code == 401


async def test_stream_sends_connected_first(app, mock_hub_auth):
    """Le flux SSE ouvert renvoie `connected` en premier événement."""
    mock_hub_auth.decode_token.return_value = _make_token()
    stream = _SSEStream(app, headers={"Authorization": "Bearer mock_token", "host": "testserver"})
    try:
        status = await stream.open()
        assert status == 200
        assert stream.headers.get("content-type", "").startswith("text/event-stream")

        buf = await stream.read_until("connected")
        events = _sse_events(buf)
        assert events, "aucun événement SSE reçu"
        assert events[0]["type"] == "connected"
    finally:
        await stream.close()

    # Review Focus n°1 : la déconnexion a bien désabonné (aucune fuite).
    assert events_hub._subscribers == []


async def test_stream_receives_emitted_event(app, mock_hub_auth):
    """Stream ouvert + emit_event en tâche de fond → événement livré avec son payload."""
    mock_hub_auth.decode_token.return_value = _make_token()
    stream = _SSEStream(app, headers={"Authorization": "Bearer mock_token", "host": "testserver"})
    try:
        assert await stream.open() == 200
        await stream.read_until("connected")  # flux ouvert et souscrit

        async def emit_soon():
            await asyncio.sleep(0.05)
            return emit_event("items_changed", {"id": 1})

        emitter = asyncio.create_task(emit_soon())
        buf = await stream.read_until("items_changed")
        assert await emitter == 1  # propage une erreur éventuelle de l'émetteur

        events = _sse_events(buf)
        assert {"type": "items_changed", "payload": {"id": 1}} in events
    finally:
        await stream.close()

    assert events_hub._subscribers == []


async def test_stream_with_token_query_param(app, mock_hub_auth):
    """Auth par `?token=` : le chemin EventSource navigateur (pas de header possible)."""
    mock_hub_auth.decode_token.return_value = _make_token(username="alice")
    stream = _SSEStream(app, query_string=b"token=mock_token", headers={"host": "testserver"})
    try:
        assert await stream.open() == 200
        buf = await stream.read_until("connected")
        assert _sse_events(buf)[0]["type"] == "connected"
    finally:
        await stream.close()

    assert events_hub._subscribers == []


# ============================================================
# EVENTS_HUB — TESTS UNITAIRES
# ============================================================

async def test_emit_from_background_task():
    """emit_event depuis une coroutine de fond (job/worker) → livré au souscripteur (Review Focus 4)."""
    queue = events_hub.subscribe("carol")
    try:
        async def background_job():
            await asyncio.sleep(0.01)
            return emit_event("job_done", {"status": "ok"})

        task = asyncio.create_task(background_job())
        event = await asyncio.wait_for(queue.get(), timeout=2.0)
        delivered = await asyncio.wait_for(task, timeout=2.0)

        assert delivered == 1
        assert event == {"type": "job_done", "payload": {"status": "ok"}}
    finally:
        events_hub.unsubscribe(queue)


async def test_emit_after_unsubscribe():
    """Après unsubscribe : 0 livraison, pas d'erreur — même sur double unsubscribe (Review Focus 1)."""
    hub = EventsHub()  # instance fraîche : isolation du singleton partagé
    queue = hub.subscribe("dave")

    assert hub.emit("before", {"n": 1}) == 1
    assert queue.get_nowait() == {"type": "before", "payload": {"n": 1}}  # vide la file

    hub.unsubscribe(queue)
    hub.unsubscribe(queue)  # idempotent, pas d'erreur

    assert hub.emit("after", {"n": 2}) == 0  # 0 livraison, pas d'erreur
    assert queue.empty()  # rien de nouveau après le désabonnement


async def test_emit_target_user_filtering():
    """target_user="bob" : alice ne reçoit pas, bob oui ; sans target → diffusion à tous."""
    hub = EventsHub()
    alice_q = hub.subscribe("alice")
    bob_q = hub.subscribe("bob")
    try:
        assert hub.emit("private", {"secret": True}, target_user="bob") == 1
        assert alice_q.empty()
        assert bob_q.get_nowait() == {"type": "private", "payload": {"secret": True}}

        assert hub.emit("broadcast", {"x": 1}) == 2
        assert alice_q.get_nowait() == {"type": "broadcast", "payload": {"x": 1}}
        assert bob_q.get_nowait() == {"type": "broadcast", "payload": {"x": 1}}
    finally:
        hub.unsubscribe(alice_q)
        hub.unsubscribe(bob_q)
