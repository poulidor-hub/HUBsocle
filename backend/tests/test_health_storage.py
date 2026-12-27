# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Routes health × sonde stockage : 503 degraded sur /api/health,
detailed reste 200 avec la section storage (SSO et socle_check)."""

from unittest.mock import AsyncMock

import pytest

import hub_socle.routes.core as core_routes
from hub_socle.hub_client import HubCredentials

DEGRADED = {"status": "unreadable", "detail": "/app/uploads/x.pdf: Permission denied",
            "dirs": [{"path": "/app/uploads", "writable": True, "readable": False,
                      "error": "Permission denied"}]}


@pytest.fixture
def outbox_stats_mock(monkeypatch):
    """health/detailed lit outbox_service.get_stats() sur la DB — isolé ici."""
    mock = AsyncMock(return_value={"total": 0, "pending": 0, "delivered": 0, "failed": 0})
    monkeypatch.setattr(core_routes.outbox_service, "get_stats", mock)
    return mock


@pytest.fixture
def registered_hub(monkeypatch):
    """hub_client singleton « enregistré » (is_registered → True)."""
    hc = core_routes.hub_client
    monkeypatch.setattr(hc, "_credentials", HubCredentials(client_id="sa_x", client_secret="s"))
    return hc


async def test_health_ok_has_storage_section(client):
    r = await client.get("/api/health")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "healthy"
    assert body["storage"]["status"] == "ok"
    assert isinstance(body["storage"]["dirs"], list)


async def test_health_503_when_storage_degraded(client, monkeypatch):
    from hub_socle.routes import core
    monkeypatch.setattr(core, "storage_section", lambda settings=None: dict(DEGRADED))
    r = await client.get("/api/health")
    assert r.status_code == 503
    body = r.json()
    assert body["status"] == "degraded" and body["storage"] == DEGRADED
    assert "hub_connected" in body and "version" in body        # clés historiques


async def test_health_detailed_stays_200_when_storage_degraded(admin_client, registered_hub, outbox_stats_mock, monkeypatch):
    from hub_socle.routes import core
    monkeypatch.setattr(core, "storage_section", lambda settings=None: dict(DEGRADED))
    r = await admin_client.get("/api/health/detailed")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "degraded" and body["storage"] == DEGRADED
