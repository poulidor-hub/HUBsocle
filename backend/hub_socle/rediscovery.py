# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""
Redécouverte runtime du Hub après échecs réseau (filet « pull » des apps distantes).

Design 2026-12-26 §5.4, amendement A10 : `hub_reconnection_loop` sort au
premier succès et n'est relancée que par le coupe-circuit 401 — une app
saine dont le Hub change d'IP ne relance jamais rien. La redécouverte vit
donc dans `hub_client`, déclenchée après `REDISCOVERY_AFTER` échecs
RÉSEAU consécutifs (`except httpx.RequestError` uniquement — jamais sur
401/403, aucun logout, contrat resilient-session), avec limite de
fréquence (`REDISCOVERY_MIN_INTERVAL_S`).

Principe : sonder `GET /api/config/hub-host` (public) sur les candidats
`HUB_FALLBACK_NAMES` (noms DNS/DDNS stables), sous garde `HUB_INSTANCE_ID`
pour ne JAMAIS se resynchroniser sur un autre Hub (réseau partagé, deux
laptops). La valeur retenue est le **nom qui a répondu** — prouvé
joignable. La mise à jour est EN MÉMOIRE (`settings.HUB_HOST`, les
propriétés `hub_api_url` sont recalculées à chaque appel) ; le `.env`
persistant est réécrit par le push du Hub dès que l'app redevient
joignable, ou au prochain `make build` via `make sync-env`.
"""
import time

import httpx

# Nombre d'échecs réseau consécutifs avant de sonder les candidats.
REDISCOVERY_AFTER = 3
# Intervalle minimal (secondes) entre deux campagnes de sondes : une fois
# le seuil atteint, on ne re-sonde pas plus d'une fois toutes les 5 min.
REDISCOVERY_MIN_INTERVAL_S = 300
# Timeout d'une sonde individuelle (le Hub est censé répondre vite à cet
# endpoint public ; on ne veut pas bloquer la boucle M2M).
_PROBE_TIMEOUT_S = 2.0


class NetworkFailureTracker:
    """Compteur d'échecs réseau consécutifs + limite de fréquence.

    `note_failure()` incrémente le compteur et retourne True UNIQUEMENT
    quand le seuil (`REDISCOVERY_AFTER`) vient d'être atteint ET que
    l'intervalle minimal est écoulé depuis le déclenchement précédent.
    `note_success()` (appelé sur les chemins 200 de `_do_register` et
    `get_m2m_token`) remet compteur et fenêtre de rate-limit à zéro :
    un Hub retrouvé repart d'un état propre.
    """

    def __init__(
        self,
        threshold: int = REDISCOVERY_AFTER,
        min_interval_s: float = REDISCOVERY_MIN_INTERVAL_S,
    ):
        self._threshold = threshold
        self._min_interval_s = min_interval_s
        self._consecutive = 0
        self._last_trigger: float | None = None

    def note_failure(self) -> bool:
        """Enregistre un échec réseau ; True si la redécouverte doit partir."""
        self._consecutive += 1
        if self._consecutive < self._threshold:
            return False
        now = time.monotonic()
        if (self._last_trigger is not None
                and now - self._last_trigger < self._min_interval_s):
            return False
        self._last_trigger = now
        return True

    def note_success(self) -> None:
        """Succès réseau : remise à zéro du compteur et de la fenêtre."""
        self._consecutive = 0
        self._last_trigger = None


async def fetch_hub_announcement(
    host: str, api_port: int, timeout: float = _PROBE_TIMEOUT_S
) -> dict | None:
    """Sonde GET /api/config/hub-host (public) sur un candidat.

    Retourne l'annonce JSON {"host", "configured", "message", "api_port",
    "frontend_port", "instance_id"} ou None — TOUTE erreur (timeout,
    connexion refusée, DNS, réponse non JSON) est absorbée en None : une
    sonde ne doit jamais lever vers l'appelant.
    """
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            response = await client.get(
                f"http://{host}:{api_port}/api/config/hub-host"
            )
        if response.status_code != 200:
            return None
        return response.json()
    except Exception:
        return None


async def rediscover_hub_host(settings, fetch=None) -> str | None:
    """Retrouve le Hub parmi les candidats `HUB_FALLBACK_NAMES`.

    Candidats = noms CSV de `settings.HUB_FALLBACK_NAMES` (pas de sonde
    sans candidat). Pour chaque candidat, interroge `fetch(host, port,
    timeout)` (défaut : `fetch_hub_announcement`) et retient le nom dont
    l'annonce passe la garde `settings.HUB_INSTANCE_ID` — quand elle est
    définie, une annonce d'un autre `instance_id` est IGNORÉE (mauvais
    Hub) et le sondage continue. Retourne le nom qui a répondu, ou None.
    Ne modifie JAMAIS `settings` (l'affectation `HUB_HOST` est du
    ressort de l'appelant, cf. `hub_client.HubClient._on_network_failure`).
    """
    raw = getattr(settings, "HUB_FALLBACK_NAMES", "") or ""
    candidates = [c.strip() for c in raw.split(",") if c.strip()]
    if not candidates:
        return None

    expected_instance = getattr(settings, "HUB_INSTANCE_ID", None)
    probe = fetch if fetch is not None else fetch_hub_announcement

    for candidate in candidates:
        result = probe(candidate, settings.HUB_API_PORT, _PROBE_TIMEOUT_S)
        # Accepte un fetch sync (tests) comme une coroutine réelle.
        if hasattr(result, "__await__"):
            result = await result
        if not result:
            continue
        if expected_instance and result.get("instance_id") != expected_instance:
            continue
        return candidate
    return None
