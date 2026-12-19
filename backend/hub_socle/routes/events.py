# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""
Endpoint SSE interne de l'app : GET /api/events/stream.

Flux temps réel INTERNE (backend de l'app → son front, données métier) —
distinct du flux SSE du Hub (/hub/api/events/stream : messages
user_message et permissions). Diffusion in-process via hub_socle.events
(uvicorn 1 worker → pas de Redis).

Auth à deux voies (EventSource navigateur ne peut pas poser de header) :
- header `Authorization: Bearer` (clients/tests) via get_current_user ;
- `?token=` via authenticate_websocket, conçu pour le SSE navigateur
  (le front l'attaque avec le token stocké, cf. AuthContext).
"""
import asyncio
import json
import logging
from typing import AsyncGenerator, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import StreamingResponse
from fastapi.security import HTTPAuthorizationCredentials

from hub_socle.auth import (
    TokenPayload,
    authenticate_websocket,
    get_current_user,
    security_scheme,
)
from hub_socle.events import events_hub

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/events", tags=["Events"])

# Keepalive : réveille les proxys inactifs et détecte les connexions mortes.
KEEPALIVE_SECONDS = 30


@router.get("/stream")
async def stream_events(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security_scheme),
    token: Optional[str] = Query(
        None, description="Token JWT (EventSource navigateur — pas de header possible)"
    ),
):
    """
    Flux SSE des événements temps réel de l'app.

    Format : `data: {"type": ..., "payload": {...}}\\n\\n` ; premier
    événement `connected`, keepalive `ping` toutes les 30 s. Le
    désabonnement est garanti en finally (aucune fuite de souscription à
    la déconnexion).
    """
    # Résolution manuelle à deux voies : header Bearer d'abord (clients /
    # tests), puis query `?token=` (navigateur). Sans aucune des deux → 401.
    if credentials and credentials.credentials:
        user: TokenPayload = await get_current_user(credentials)
    elif token:
        # min_role "viewer" : tout utilisateur de l'app peut s'abonner aux
        # événements (même barrière que la lecture des données).
        user = await authenticate_websocket(token, min_role="viewer")
    else:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Token d'authentification requis",
            headers={"WWW-Authenticate": "Bearer"},
        )

    return StreamingResponse(
        _event_stream(user.sub),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",  # Désactiver le buffering nginx
        },
    )


async def _event_stream(user_sub: str) -> AsyncGenerator[str, None]:
    """
    Générateur SSE : `connected` initial, puis les événements du hub au
    fil de l'eau, avec keepalive ping (timeout sur queue.get()).
    """
    queue = events_hub.subscribe(user_sub)
    try:
        yield f"data: {json.dumps({'type': 'connected'})}\n\n"
        while True:
            try:
                event = await asyncio.wait_for(queue.get(), timeout=KEEPALIVE_SECONDS)
                yield f"data: {json.dumps(event)}\n\n"
            except asyncio.TimeoutError:
                yield f"data: {json.dumps({'type': 'ping'})}\n\n"
    finally:
        # Review Focus n°1 : client déconnecté → cleanup garanti, jamais de
        # souscription orpheline (fuite mémoire).
        events_hub.unsubscribe(queue)
