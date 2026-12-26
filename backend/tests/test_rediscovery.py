# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

# backend/tests/test_rediscovery.py
import ast
from pathlib import Path
from types import SimpleNamespace
from hub_socle import hub_client, rediscovery

def _settings(**kw):
    base = dict(HUB_HOST="198.51.100.10", HUB_API_PORT=8000, HUB_INSTANCE_ID="inst-1", HUB_FALLBACK_NAMES="")
    return SimpleNamespace(**{**base, **kw})

def _ret(v):
    async def f(*a, **k): return v
    return f

def test_tracker_triggers_once_at_threshold_then_rate_limits():
    t = rediscovery.NetworkFailureTracker()
    assert [t.note_failure() for _ in range(5)] == [False, False, True, False, False]
    t.note_success()
    assert [t.note_failure() for _ in range(3)] == [False, False, True]

async def test_rediscovery_returns_answering_candidate_on_instance_match():
    s = _settings(HUB_FALLBACK_NAMES="hub.example.ddns.net")
    assert await rediscovery.rediscover_hub_host(s, fetch=lambda host, port, timeout: {"host": "198.51.100.10", "instance_id": "inst-1"}) == "hub.example.ddns.net"

async def test_rediscovery_ignores_instance_mismatch():          # Review Focus (mauvais Hub)
    s = _settings(HUB_FALLBACK_NAMES="hub.example.ddns.net")
    assert await rediscovery.rediscover_hub_host(s, fetch=lambda host, port, timeout: {"host": "10.9.9.9", "instance_id": "autre-hub"}) is None
    assert s.HUB_HOST == "198.51.100.10"

async def test_rediscovery_noop_without_fallback_names():
    def boom(*a): raise AssertionError("aucune requête sans candidat")
    assert await rediscovery.rediscover_hub_host(_settings(), fetch=boom) is None

async def test_client_rediscovery_after_three_network_failures(monkeypatch):
    s = _settings(HUB_FALLBACK_NAMES="hub.example.ddns.net")
    stub = SimpleNamespace(_net_tracker=rediscovery.NetworkFailureTracker(), settings=s)
    tried = []
    async def fake(settings): tried.append(1); return "hub.example.ddns.net"
    monkeypatch.setattr(hub_client, "rediscover_hub_host", fake)
    for _ in range(3): await hub_client.HubClient._on_network_failure(stub)
    assert len(tried) == 1 and s.HUB_HOST == "hub.example.ddns.net"

def test_on_network_failure_only_in_requesterror_handlers():      # Review Focus 5 : jamais sur 401/403
    tree = ast.parse(Path(hub_client.__file__).read_text())
    calls = [c for c in ast.walk(tree) if isinstance(c, ast.Call) and getattr(c.func, "attr", "") == "_on_network_failure"]
    assert len(calls) == 2                                      # _do_register + get_m2m_token, aucun autre site
    handlers = [h for n in ast.walk(tree) if isinstance(n, ast.Try) for h in n.handlers
                if any(isinstance(c, ast.Call) and getattr(c.func, "attr", "") == "_on_network_failure" for c in ast.walk(h))]
    assert len(handlers) == 2
    assert all(isinstance(h.type, ast.Attribute) and h.type.attr == "RequestError" for h in handlers)
