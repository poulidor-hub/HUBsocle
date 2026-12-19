# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""
Auto-report de fraîcheur sur les appels M2M réussis (hook ``call_discovered_service``).

Contrats testés :
- un appel 200 vers un slug déclaré dans depends.yaml déclenche exactement
  un ``report_sync(slug)`` en tâche de fond (zéro latence pour l'appelant) ;
- slug hors deps → 0 report ;
- throttle 30 min/cible → 1 seul report dans la fenêtre ;
- instance atelier (``APP_SLUG`` en ``-ws``) → 0 report ;
- ``report_sync`` qui lève → silencieux, flux métier intact ;
- le résultat de l'appel est rendu sans attendre le report.

Piège §8 respecté : le singleton réel ``hub_client`` est muté via
``monkeypatch.setattr`` (restauration automatique).
"""
import asyncio
import logging
from unittest.mock import AsyncMock, MagicMock

import pytest

from hub_socle.hub_client import DiscoveredService, hub_client

logger_hub = "hub_socle.hub_client"

DEPS = [{"slug": "svc-transfert"}, {"slug": "doc-ia"}]


@pytest.fixture
def dep_env(monkeypatch):
    """Singleton isolé : deps déclarées, cache/throttle vidés, APP_SLUG non atelier."""
    monkeypatch.setattr(hub_client, "_load_depends_yaml", lambda: list(DEPS))
    hub_client._dep_slugs_cache = None
    hub_client._sync_report_ts.clear()
    monkeypatch.setattr(hub_client.settings, "APP_SLUG", "app-ged")
    yield hub_client
    # Hygiène : pas de fuite d'état vers les autres tests de la suite.
    hub_client._dep_slugs_cache = None
    hub_client._sync_report_ts.clear()


def _mock_transport(status_code=200, json_data=None):
    resp = MagicMock()
    resp.status_code = status_code
    resp.json.return_value = {"ok": True} if json_data is None else json_data
    http = AsyncMock()
    http.request = AsyncMock(return_value=resp)
    return http


def _install_success_path(monkeypatch, client, slug="svc-transfert"):
    """Chemin 200 complet mocké : discovery, token M2M, transport httpx."""
    monkeypatch.setattr(
        client, "get_service_by_slug",
        AsyncMock(return_value=DiscoveredService(
            slug=slug, name=slug, api_url="http://127.0.0.1:1")))
    monkeypatch.setattr(client, "get_m2m_token", AsyncMock(return_value="svc-token"))
    monkeypatch.setattr(client, "_get_client", AsyncMock(return_value=_mock_transport()))


async def _drain(client):
    """Attend les tâches de fond créées par le hook (report en create_task)."""
    await asyncio.gather(*set(client._bg_tasks))


async def test_success_call_notifies_declared_dep(dep_env, monkeypatch):
    """A. Appel 200 vers 'svc-transfert' → report_sync 1× avec le slug."""
    report = AsyncMock(return_value=None)
    monkeypatch.setattr(dep_env, "report_sync", report)
    _install_success_path(monkeypatch, dep_env)

    result = await dep_env.call_discovered_service("svc-transfert", "/api/items")

    assert result == {"ok": True}
    await _drain(dep_env)
    report.assert_awaited_once_with("svc-transfert")


async def test_undeclared_slug_notifies_nothing(dep_env, monkeypatch):
    """B. Slug hors deps → 0 appel."""
    report = AsyncMock(return_value=None)
    monkeypatch.setattr(dep_env, "report_sync", report)
    _install_success_path(monkeypatch, dep_env, slug="inconnu")

    result = await dep_env.call_discovered_service("inconnu", "/api/items")

    assert result == {"ok": True}
    await _drain(dep_env)
    report.assert_not_awaited()


async def test_throttle_one_report_per_window(dep_env, monkeypatch):
    """C. Second appel immédiat → toujours 1 appel ; reset du throttle → 2e."""
    report = AsyncMock(return_value=None)
    monkeypatch.setattr(dep_env, "report_sync", report)
    _install_success_path(monkeypatch, dep_env)

    await dep_env.call_discovered_service("svc-transfert", "/api/items")
    await _drain(dep_env)
    await dep_env.call_discovered_service("svc-transfert", "/api/items")
    await _drain(dep_env)
    report.assert_awaited_once()  # throttle : dédupliqué

    # Reset possible en vidant la carte de throttle (fenêtre 30 min écoulée).
    dep_env._sync_report_ts.clear()
    await dep_env.call_discovered_service("svc-transfert", "/api/items")
    await _drain(dep_env)
    assert report.await_count == 2


async def test_workshop_instance_never_reports(dep_env, monkeypatch):
    """D. APP_SLUG='app-ged-ws' → 0 appel même pour un slug déclaré."""
    monkeypatch.setattr(dep_env.settings, "APP_SLUG", "app-ged-ws")
    report = AsyncMock(return_value=None)
    monkeypatch.setattr(dep_env, "report_sync", report)
    _install_success_path(monkeypatch, dep_env)

    result = await dep_env.call_discovered_service("svc-transfert", "/api/items")

    assert result == {"ok": True}
    await _drain(dep_env)
    report.assert_not_awaited()


async def test_report_failure_is_silent(dep_env, monkeypatch, caplog):
    """E. report_sync lève → aucun escape, warning, résultat intact."""
    report = AsyncMock(side_effect=Exception("hub down"))
    monkeypatch.setattr(dep_env, "report_sync", report)
    _install_success_path(monkeypatch, dep_env)

    with caplog.at_level(logging.WARNING, logger=logger_hub):
        result = await dep_env.call_discovered_service("svc-transfert", "/api/items")
        await _drain(dep_env)

    assert result == {"ok": True}  # flux métier intact
    report.assert_awaited_once()
    warnings = [r for r in caplog.records
                if r.levelno == logging.WARNING and "auto-report" in r.getMessage()]
    assert warnings, "un warning attendu pour l'échec du report de fond"


async def test_no_added_latency_for_caller(dep_env, monkeypatch):
    """F. report_sync lent (0.2 s) → l'appel rend son résultat en < 0.05 s."""
    async def slow_report(slug):
        await asyncio.sleep(0.2)

    monkeypatch.setattr(dep_env, "report_sync", AsyncMock(side_effect=slow_report))
    _install_success_path(monkeypatch, dep_env)

    result = await asyncio.wait_for(
        dep_env.call_discovered_service("svc-transfert", "/api/items"),
        timeout=0.05,
    )
    assert result == {"ok": True}
    await _drain(dep_env)  # hygiène : la tâche de fond se termine après le test
