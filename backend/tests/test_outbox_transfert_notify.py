# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""
Fraîcheur via outbox livré et transferts de fichiers (Task 3).

Contrats testés :
- ``OutboxService.on_delivered`` est None par défaut (rétrocompatible) ;
- ``_deliver`` sur 2xx appelle le callback avec ``msg.target_slug`` ;
- échec (5xx / RequestError) → callback NON appelé ;
- callback qui lève → ``_deliver`` continue (livraison inchangée) ;
- ``hub_transfert.upload_file`` en succès → ``hub_client._notify_dep_sync``
  appelé avec le slug du service transfert ; en erreur → pas de notification.

Piège §8 respecté : méthodes mockées sur les instances/singletons réels
(les modules qui les importent gardent la référence).
"""
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest

import hub_socle.hub_transfert as hub_transfert
from hub_socle.config import get_settings
from hub_socle.hub_client import hub_client
from hub_socle.hub_transfert import HubTransfertError
from hub_socle.models_core import OutboxMessage
from hub_socle.outbox import OutboxService


# ---------------------------------------------------------------------------
# A. Callback outbox sur livraison 2xx
# ---------------------------------------------------------------------------

def _msg(target_slug="svc-transfert") -> OutboxMessage:
    return OutboxMessage(
        target_url="http://127.0.0.1:1/api/x",
        target_slug=target_slug,
        method="POST",
        headers={},
        payload={"k": 1},
    )


def _mock_http_request(monkeypatch, status_code=200, text=""):
    resp = MagicMock()
    resp.status_code = status_code
    resp.text = text

    async def fake_request(self, method, url, **kwargs):
        return resp

    monkeypatch.setattr("httpx.AsyncClient.request", fake_request)


def test_on_delivered_default_none():
    """Rétrocompatibilité : aucun callback enregistré par défaut."""
    assert OutboxService().on_delivered is None


async def test_deliver_2xx_calls_callback_with_target_slug(monkeypatch):
    svc = OutboxService()
    seen = []
    svc.on_delivered = seen.append
    _mock_http_request(monkeypatch, status_code=201)

    assert await svc._deliver(_msg()) is True
    assert seen == ["svc-transfert"]


async def test_deliver_5xx_does_not_call_callback(monkeypatch):
    """L'enqueue ne date PAS la synchro ; un échec non plus."""
    svc = OutboxService()
    seen = []
    svc.on_delivered = seen.append
    _mock_http_request(monkeypatch, status_code=500, text="Service Unavailable")

    assert await svc._deliver(_msg()) is False
    assert seen == []


async def test_deliver_network_error_does_not_call_callback(monkeypatch):
    svc = OutboxService()
    seen = []
    svc.on_delivered = seen.append

    async def boom(self, method, url, **kwargs):
        raise httpx.RequestError("connection refused")

    monkeypatch.setattr("httpx.AsyncClient.request", boom)

    assert await svc._deliver(_msg()) is False
    assert seen == []


async def test_raising_callback_does_not_break_delivery(monkeypatch):
    """Callback qui lève → _deliver continue, statut de livraison inchangé."""
    svc = OutboxService()

    def bad_callback(slug):
        raise Exception("callback boom")

    svc.on_delivered = bad_callback
    _mock_http_request(monkeypatch, status_code=200)

    assert await svc._deliver(_msg()) is True


async def test_callback_not_called_without_target_slug(monkeypatch):
    svc = OutboxService()
    seen = []
    svc.on_delivered = seen.append
    _mock_http_request(monkeypatch, status_code=200)

    assert await svc._deliver(_msg(target_slug=None)) is True
    assert seen == []


# ---------------------------------------------------------------------------
# B. Hook hub_transfert sur succès des opérations publiques
# ---------------------------------------------------------------------------

@pytest.fixture
def enabled(monkeypatch):
    """Transfert activé + slug cible forcé (env + reset du cache settings)."""
    monkeypatch.setenv("HUB_TRANSFERT_ENABLED", "true")
    monkeypatch.setenv("HUB_TRANSFERT_SLUG", "svc-transfert")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def _spy_notify(monkeypatch) -> MagicMock:
    notify = MagicMock()
    monkeypatch.setattr(hub_client, "_notify_dep_sync", notify)
    return notify


async def test_upload_file_success_notifies(enabled, monkeypatch, tmp_path):
    f = tmp_path / "doc.pdf"
    f.write_bytes(b"data")
    monkeypatch.setattr(hub_transfert, "_resolve",
                        AsyncMock(return_value=("http://127.0.0.1:1", "tok")))
    resp = MagicMock()
    resp.status_code = 200
    resp.json.return_value = {"ok": True}
    http = AsyncMock()
    http.post = AsyncMock(return_value=resp)  # _push_simple (sous seuil chunk)
    monkeypatch.setattr(hub_client, "_get_client", AsyncMock(return_value=http))
    notify = _spy_notify(monkeypatch)

    result = await hub_transfert.upload_file("flux-1", f)

    assert result == {"ok": True}
    notify.assert_called_once_with("svc-transfert")


async def test_upload_file_error_does_not_notify(enabled, monkeypatch, tmp_path):
    """HubTransfertError → pas de notification."""
    f = tmp_path / "doc.pdf"
    f.write_bytes(b"data")
    monkeypatch.setattr(hub_transfert, "_resolve",
                        AsyncMock(return_value=("http://127.0.0.1:1", "tok")))
    resp = MagicMock()
    resp.status_code = 500
    resp.text = "Internal Server Error"
    http = AsyncMock()
    http.post = AsyncMock(return_value=resp)
    monkeypatch.setattr(hub_client, "_get_client", AsyncMock(return_value=http))
    notify = _spy_notify(monkeypatch)

    with pytest.raises(HubTransfertError):
        await hub_transfert.upload_file("flux-1", f)

    notify.assert_not_called()


async def test_list_flux_success_notifies(enabled, monkeypatch):
    monkeypatch.setattr(hub_transfert, "_resolve",
                        AsyncMock(return_value=("http://127.0.0.1:1", "tok")))
    monkeypatch.setattr(hub_transfert, "_request",
                        AsyncMock(return_value=MagicMock(json=lambda: [])))
    notify = _spy_notify(monkeypatch)

    result = await hub_transfert.list_flux()

    assert result == []
    notify.assert_called_once_with("svc-transfert")


async def test_transfer_status_success_notifies(enabled, monkeypatch):
    monkeypatch.setattr(hub_transfert, "_resolve",
                        AsyncMock(return_value=("http://127.0.0.1:1", "tok")))
    monkeypatch.setattr(hub_transfert, "_request",
                        AsyncMock(return_value=MagicMock(json=lambda: {"status": "sent"})))
    notify = _spy_notify(monkeypatch)

    result = await hub_transfert.transfer_status("t-1")

    assert result == {"status": "sent"}
    notify.assert_called_once_with("svc-transfert")


async def test_download_file_success_notifies(enabled, monkeypatch, tmp_path):
    """Succès du stream 2xx → notification ; 4xx → pas de notification."""
    dest = tmp_path / "out.bin"

    class FakeStreamResponse:
        status_code = 200

        async def aiter_bytes(self, size):
            yield b"chunk"

        async def aread(self):
            return b"err"

    class FakeClient:
        def stream(self, method, url, **kwargs):
            return _FakeCtx(FakeStreamResponse())

    class _FakeCtx:
        def __init__(self, resp):
            self._resp = resp

        async def __aenter__(self):
            return self._resp

        async def __aexit__(self, *exc):
            return False

    monkeypatch.setattr(hub_transfert, "_resolve",
                        AsyncMock(return_value=("http://127.0.0.1:1", "tok")))
    monkeypatch.setattr(hub_client, "_get_client", AsyncMock(return_value=FakeClient()))
    notify = _spy_notify(monkeypatch)

    result = await hub_transfert.download_file("t-1", dest)

    assert result == dest
    assert dest.read_bytes() == b"chunk"
    notify.assert_called_once_with("svc-transfert")


async def test_download_file_error_does_not_notify(enabled, monkeypatch, tmp_path):
    dest = tmp_path / "out.bin"

    class FakeStreamResponse:
        status_code = 404

        async def aread(self):
            return b"not found"

    class _FakeCtx:
        def __init__(self, resp):
            self._resp = resp

        async def __aenter__(self):
            return self._resp

        async def __aexit__(self, *exc):
            return False

    class FakeClient:
        def stream(self, method, url, **kwargs):
            return _FakeCtx(FakeStreamResponse())

    monkeypatch.setattr(hub_transfert, "_resolve",
                        AsyncMock(return_value=("http://127.0.0.1:1", "tok")))
    monkeypatch.setattr(hub_client, "_get_client", AsyncMock(return_value=FakeClient()))
    notify = _spy_notify(monkeypatch)

    with pytest.raises(HubTransfertError):
        await hub_transfert.download_file("t-1", dest)

    notify.assert_not_called()
