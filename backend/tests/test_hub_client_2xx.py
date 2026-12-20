# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Tests de l'acceptation 2xx par call_discovered_service / call_hub_endpoint.

Régression : le socle ne traitait que `status_code == 200` comme succès —
un 201 Created (écritures via outils d'agent) était loggé en erreur et
renvoyé None à l'appelant, alors que l'écriture avait réussi côté cible.
"""
import httpx
from unittest.mock import AsyncMock, patch

import hub_socle.hub_client as hub_client_module
from hub_socle.hub_client import hub_client


def _fake_service():
    svc = AsyncMock()
    svc.api_url = "http://peer:9000"
    return svc


def _response(status, content=b'{"ok": true}', text=None):
    return httpx.Response(status, content=content,
                          request=httpx.Request("POST", "http://peer/x"))


def _patched(status, content=b'{"ok": true}'):
    """Contexte commun : service/token/client mockés, transport renvoyant `status`."""
    return patch.object(hub_client, "_get_client",
                        AsyncMock(return_value=httpx.AsyncClient(
                            transport=httpx.MockTransport(
                                lambda r: _response(status, content)))))


class TestCallDiscoveredService2xx:
    async def test_201_created_is_success(self):
        with patch.object(hub_client, "get_service_by_slug",
                          AsyncMock(return_value=_fake_service())), \
             patch.object(hub_client, "get_m2m_token",
                          AsyncMock(return_value="tok")), \
             _patched(201, b'{"id": 51, "name": "E2E-contrat"}'):
            result = await hub_client.call_discovered_service(
                "peer", "/api/items", method="POST", json={"name": "x"})
        assert result == {"id": 51, "name": "E2E-contrat"}

    async def test_204_no_content_returns_envelope(self):
        with patch.object(hub_client, "get_service_by_slug",
                          AsyncMock(return_value=_fake_service())), \
             patch.object(hub_client, "get_m2m_token",
                          AsyncMock(return_value="tok")), \
             _patched(204, b""):
            result = await hub_client.call_discovered_service(
                "peer", "/api/items/1", method="DELETE")
        assert result["success"] is True
        assert result["status_code"] == 204

    async def test_200_json_unchanged(self):
        with patch.object(hub_client, "get_service_by_slug",
                          AsyncMock(return_value=_fake_service())), \
             patch.object(hub_client, "get_m2m_token",
                          AsyncMock(return_value="tok")), \
             _patched(200, b'{"ok": true}'):
            result = await hub_client.call_discovered_service("peer", "/api/x")
        assert result == {"ok": True}

    async def test_500_still_returns_none(self):
        with patch.object(hub_client, "get_service_by_slug",
                          AsyncMock(return_value=_fake_service())), \
             patch.object(hub_client, "get_m2m_token",
                          AsyncMock(return_value="tok")), \
             _patched(500, b"boom"):
            result = await hub_client.call_discovered_service(
                "peer", "/api/x", method="POST")
        assert result is None


class TestCallHubEndpoint2xx:
    async def test_201_created_is_success(self):
        with patch.object(hub_client, "get_m2m_token",
                          AsyncMock(return_value="tok")), \
             patch.object(hub_client, "_get_client",
                          AsyncMock(return_value=httpx.AsyncClient(
                              transport=httpx.MockTransport(
                                  lambda r: _response(201, b'{"id": 7}'))))):
            result = await hub_client.call_hub_endpoint("/api/x", method="POST")
        assert result == {"id": 7}
