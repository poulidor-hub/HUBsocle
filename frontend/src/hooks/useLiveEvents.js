// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

import { useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useConfig } from '../context/ConfigContext'
import { useAuth } from '../context/AuthContext'
import config from '../config'

// Décoder le token JWT sans validation (même helper qu'AuthContext) — la
// recovery s'en sert pour décider « reconnecter » vs « rafraîchir d'abord ».
function decodeToken(token) {
  if (!token) return null

  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null

    const payload = parts[1]
    const decoded = atob(payload.replace(/-/g, '+').replace(/_/g, '/'))
    return JSON.parse(decoded)
  } catch (error) {
    console.error('Erreur décodage token:', error)
    return null
  }
}

/**
 * Hook d'effet : abonnement au flux SSE INTERNE de l'app
 * (`GET <apiUrl>/api/events/stream?token=<jwt>`) et traduction des événements
 * métier en invalidations TanStack Query.
 *
 * Convention temps réel du socle : toute donnée qui change côté serveur =
 * 1 `emit_event` backend + 1 ligne de mapping ici + 1 test. Le refetch est
 * fait par TanStack Query et React re-rend de façon ciblée — pas de patch
 * DOM, pas de polling `refetchInterval` par réflexe.
 *
 * Mapping : `Record<string, string[] | ((payload, queryClient) => void)>`
 * - `string[]`  → `queryClient.invalidateQueries({ queryKey: tableau })`
 * - `fonction`  → appelée avec `(payload, queryClient)` (cas avancés : patch
 *   de cache ciblé, toast, navigation…)
 *
 * Les événements `ping` (keepalive ~30 s) et `connected` (accusé de
 * connexion) sont ignorés. Le hook ne rend rien : c'est un effet, à poser au
 * niveau de la vue/page concernée.
 *
 * Cycle de vie répliqué du flux SSE d'AuthContext.jsx : onerror → recovery
 * qui RE-LIT le token stocké (localStorage) — jamais le token figé dans la
 * closure (rotation possible par un autre onglet pendant la coupure) —, garde
 * `recoveryAborted` pour qu'aucune reprise asynchrone ne replanifie une
 * connexion après démontage, retry 10 s (reconnexion) / 30 s (refresh
 * impossible, ex. réseau).
 *
 * NOTE : `mapping` fait partie des deps de l'effet — mémoïser l'objet passé
 * (useMemo) sinon chaque render re-déclenche une reconnexion SSE.
 *
 * @param {Record<string, string[] | ((payload: Object, queryClient: import('@tanstack/react-query').QueryClient) => void)>} mapping
 * @returns {null} Ne rend rien — hook d'effet.
 */
export function useLiveEvents(mapping) {
  const appConfig = useConfig()
  const { user, token, refreshAccessToken, notifyReconnected } = useAuth()
  const queryClient = useQueryClient()

  useEffect(() => {
    if (!user) return

    let eventSource = null
    let reconnectTimeout = null
    // Garde anti-fuite : une reprise recovery asynchrone (refresh en cours
    // pendant un logout / démontage) ne doit jamais replanifier une
    // connexion après le démontage de l'effet.
    let recoveryAborted = false

    const connectSSE = (jwt = token) => {
      try {
        // EventSource ne supporte pas les headers custom (Authorization).
        // On passe le token JWT en query param (?token=) pour l'auth.
        const sseUrl = `${appConfig.apiUrl}/api/events/stream?token=${encodeURIComponent(jwt)}`
        eventSource = new EventSource(sseUrl)

        // Retour du flux interne : abaisser l'état « reconnexion » et rejouer
        // les requêtes mises en file pendant l'indisponibilité (contrat
        // session résiliente, cf. skill `resilient-session`).
        eventSource.onopen = () => notifyReconnected()

        eventSource.onmessage = (event) => {
          let data
          try {
            data = JSON.parse(event.data)
          } catch (e) {
            console.warn('useLiveEvents: message SSE illisible', event.data, e)
            return
          }

          // Ignorer les ping keep-alive et l'accusé de connexion initiale.
          if (data.type === 'ping' || data.type === 'connected') return

          const handler = mapping?.[data.type]
          if (!handler) return

          if (Array.isArray(handler)) {
            // Cas standard : invalider la/les queryKeys → refetch TanStack.
            queryClient.invalidateQueries({ queryKey: handler })
          } else if (typeof handler === 'function') {
            // Cas avancé : handler métier avec payload et queryClient.
            handler(data.payload, queryClient)
          }
        }

        // Recovery-aware (storm 401 du 29/11/2026, pattern AuthContext) : ne
        // JAMAIS replanifier connectSSE avec le token figé dans la closure.
        // Chaque reprise re-lecte le token STOCKÉ et le rafraîchit s'il est
        // expiré.
        const recover = async () => {
          if (recoveryAborted) return

          // 1. Re-lecture du token stocké (rotation possible par un autre
          //    onglet pendant la coupure).
          const storedToken = localStorage.getItem(config.storageKeys.accessToken)
          if (!storedToken) {
            // Session perdue : AuthContext gère la reconnexion SSO (re-login
            // + user/token). Le changement de `user` relancera cet effet.
            console.warn('⚠️ useLiveEvents: token stocké absent — recovery stoppée')
            return
          }

          const decoded = decodeToken(storedToken)
          const now = Math.floor(Date.now() / 1000)
          if (decoded?.exp && decoded.exp > now) {
            if (storedToken === token) {
              // Token courant encore valide → reconnexion planifiée avec le
              // token STOCKÉ (cadence 10 s d'AuthContext).
              reconnectTimeout = setTimeout(() => connectSSE(storedToken), 10000)
            } else {
              // Adopter le token stocké (rotation par un autre onglet) :
              // reconnexion immédiate avec CE token.
              connectSSE(storedToken)
            }
            return
          }

          // 2. Token stocké expiré → refresh AVANT reconnexion. En cas de
          //    succès, le setToken interne d'AuthContext change `token` et
          //    redéclenche cet effet (deps) donc la reconnexion.
          console.warn('⚠️ useLiveEvents: token expiré — refresh avant reconnexion')
          const refreshed = await refreshAccessToken()
          if (refreshed || recoveryAborted) return

          // 3. Refresh impossible sans purge (ex. Hub/API injoignable) :
          //    nouvelle tentative de recovery dans 30 s tant qu'un token
          //    existe — sinon storm de reconnexions.
          if (localStorage.getItem(config.storageKeys.accessToken)) {
            console.warn('⚠️ useLiveEvents: API injoignable — recovery dans 30s')
            reconnectTimeout = setTimeout(recover, 30000)
          }
        }

        eventSource.onerror = () => {
          console.warn('⚠️ useLiveEvents: flux SSE interrompu — recovery dans 10s')
          eventSource?.close()
          reconnectTimeout = setTimeout(recover, 10000)
        }
      } catch (e) {
        console.warn('useLiveEvents: impossible de créer la connexion SSE', e)
      }
    }

    connectSSE()

    return () => {
      recoveryAborted = true
      if (reconnectTimeout) clearTimeout(reconnectTimeout)
      if (eventSource) eventSource.close()
    }
    // queryClient (instance TanStack du provider, stable par conception) et
    // refreshAccessToken (useCallback stable d'AuthContext) sont stables :
    // les omettre évite des reconnexions SSE sans effet utile.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, token, mapping])

  return null
}
