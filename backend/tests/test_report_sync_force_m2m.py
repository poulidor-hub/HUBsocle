# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""
report_sync force le token M2M (fix piggyback).

Contrat : l'endpoint ``/api/apps/sync-report`` est réservé aux service
accounts. Sous contexte utilisateur (ContextVar ``HUB_USER_TOKEN``),
``report_sync`` doit partir QUAND MÊME avec le token M2M explicite —
sinon le Hub répond 403, l'échec est avalé par le best-effort et la
fraîcheur n'est jamais datée (bug silencieux d'avant le fix).

Piège §8 respecté : le singleton réel ``hub_client`` est muté via
``monkeypatch.setattr`` (les modules qui l'importent gardent la
référence instance, la restauration est automatique).
"""
from unittest.mock import AsyncMock

from hub_socle.hub_client import hub_client, user_token_context


async def test_report_sync_forces_m2m_token_under_user_context(monkeypatch):
    """Scénario A : piggyback utilisateur actif → _auth_token M2M quand même."""
    monkeypatch.setattr(hub_client, "get_m2m_token", AsyncMock(return_value="svc-token"))
    call = AsyncMock(return_value={"ok": True})
    monkeypatch.setattr(hub_client, "call_hub_endpoint", call)

    with user_token_context("user-token"):
        await hub_client.report_sync("svc-transfert")

    call.assert_awaited_once_with(
        "/api/apps/sync-report",
        method="POST",
        json={"target": "svc-transfert"},
        _auth_token="svc-token",
    )


async def test_report_sync_without_m2m_token_is_silent_noop(monkeypatch):
    """Scénario B : token M2M indisponible → pas d'appel, aucune levée."""
    monkeypatch.setattr(hub_client, "get_m2m_token", AsyncMock(return_value=None))
    call = AsyncMock(return_value={"ok": True})
    monkeypatch.setattr(hub_client, "call_hub_endpoint", call)

    # Ne doit pas lever
    await hub_client.report_sync("svc-transfert")

    call.assert_not_awaited()


async def test_report_sync_swallows_call_failures(monkeypatch):
    """Scénario C : call_hub_endpoint lève → report_sync reste best-effort."""
    monkeypatch.setattr(hub_client, "get_m2m_token", AsyncMock(return_value="svc-token"))
    call = AsyncMock(side_effect=Exception("network down"))
    monkeypatch.setattr(hub_client, "call_hub_endpoint", call)

    # Ne doit pas lever
    await hub_client.report_sync("svc-transfert")

    call.assert_awaited_once()
