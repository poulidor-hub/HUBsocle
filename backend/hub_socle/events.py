# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""
Hub d'événements temps réel in-process du socle.

Diffusion interne à chaque app (son backend → son front), indépendante du
flux SSE du Hub (/hub/api/events/stream : messages et permissions).

Diffusion in-process uniquement : uvicorn tourne en 1 worker
(entrypoint.sh) → un registre d'asyncio.Queue suffit, pas de Redis.
Consommation côté front : hook useLiveEvents (SSE /api/events/stream →
invalidation TanStack Query).

Convention socle : toute donnée qui change côté serveur = 1 emit_event
+ 1 mapping useLiveEvents + 1 test backend.

Les événements sont éphémères (pas d'historique, pas de replay) : un
souscripteur qui n'écoute pas perd ce qui sort de sa file (drop silencieux
si pleine) — jamais une erreur pour l'émetteur.
"""
import asyncio
import logging
from dataclasses import dataclass
from typing import Optional

logger = logging.getLogger(__name__)

# Taille max de la file par souscripteur : au-delà, les événements sont
# abandonnés (client trop lent) plutôt que de bloquer l'émetteur ou de
# saturer la mémoire.
QUEUE_MAXSIZE = 64


@dataclass
class _Subscriber:
    """Un souscripteur : sa file + le user auquel elle est rattachée (filtrage target_user)."""
    queue: asyncio.Queue
    user_sub: Optional[str]


class EventsHub:
    """
    Registre de souscripteurs in-process.

    `emit` est synchrone (put_nowait) : appelable depuis n'importe quelle
    coroutine de la loop — handler HTTP, job de fond, worker (les files
    réveillent leurs consommateurs via la même loop). Retourne le nombre
    de livraisons (0 si personne n'écoute — jamais une erreur).
    """

    def __init__(self) -> None:
        self._subscribers: list[_Subscriber] = []

    def subscribe(self, user_sub: Optional[str] = None) -> asyncio.Queue:
        """
        Enregistre une file d'événements pour `user_sub` (filtrage target_user).

        À désabonner via unsubscribe() — l'endpoint SSE le fait en finally
        (pas de fuite de souscription à la déconnexion).
        """
        queue: asyncio.Queue = asyncio.Queue(maxsize=QUEUE_MAXSIZE)
        self._subscribers.append(_Subscriber(queue=queue, user_sub=user_sub))
        return queue

    def unsubscribe(self, queue: asyncio.Queue) -> None:
        """Retire la file du registre. Idempotent (sans effet si absente)."""
        self._subscribers = [s for s in self._subscribers if s.queue is not queue]

    def emit(self, type: str, payload: Optional[dict] = None, target_user: Optional[str] = None) -> int:
        """
        Diffuse `{"type": <type>, "payload": {...}}` aux souscripteurs
        (au seul `target_user` s'il est fourni).

        NB : le paramètre `type` masque volontairement le builtin — nom
        d'interface stable (emit_event côté appelants). Drop silencieux
        (log debug) si la file d'un souscripteur est pleine.
        """
        event = {"type": type, "payload": payload if payload is not None else {}}
        delivered = 0
        for sub in self._subscribers:
            if target_user is not None and sub.user_sub != target_user:
                continue
            try:
                sub.queue.put_nowait(event)
                delivered += 1
            except asyncio.QueueFull:
                logger.debug(
                    "Événement %r abandonné (file pleine) pour %r", type, sub.user_sub
                )
        return delivered


events_hub = EventsHub()


def emit_event(type: str, payload: Optional[dict] = None, target_user: Optional[str] = None) -> int:
    """
    Point d'entrée public du temps réel : émet un événement à l'endroit
    où la donnée change (handler ou job de fond).

    Retourne le nombre de livraisons (0 si personne n'écoute — jamais une
    erreur). Côté front, mapper l'événement dans useLiveEvents.
    """
    return events_hub.emit(type, payload=payload, target_user=target_user)
