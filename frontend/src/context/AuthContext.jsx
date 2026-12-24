// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

import React, { createContext, useContext, useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { useConfig } from './ConfigContext'
import config from '../config'

const AuthContext = createContext(null)

// Helper: En HTTPS, utiliser le proxy /hub/ pour éviter Mixed Content
function getHubApiUrl(configHubApiUrl) {
  if (window.location.protocol === 'https:') {
    return `${window.location.origin}/hub`
  }
  return configHubApiUrl
}

// Décoder le token JWT (sans validation - la validation se fait côté serveur)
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

// Extraire le token de l'URL et du localStorage à l'initialisation (synchrone)
function getInitialToken() {
  const urlParams = new URLSearchParams(window.location.search)
  const urlToken = urlParams.get('token') || urlParams.get('access_token')
  const urlRefreshToken = urlParams.get('refresh_token')
  const error = urlParams.get('error')

  if (urlToken) {
    console.log('✅ Token reçu du Hub')
    localStorage.setItem(config.storageKeys.accessToken, urlToken)
    if (urlRefreshToken) {
      localStorage.setItem(config.storageKeys.refreshToken, urlRefreshToken)
    } else {
      // Token de lancement SANS refresh token associé (flux de lancement HUB).
      // Le refresh token localStorage provient alors d'une session précédente :
      // il a été consommé par la rotation du HUB (rotation à chaque refresh) et
      // est donc révoqué. Le conserver provoquerait un 401 au prochain refresh
      // → logout() → fermeture immédiate de l'onglet au lancement suivant
      // (bug « onglet qui se referme, il faut recliquer »).
      console.log('🧹 Refresh token localStorage périmé (lancement sans refresh_token) — purge')
      localStorage.removeItem(config.storageKeys.refreshToken)
    }
    // Nettoyer l'URL (sans reload)
    window.history.replaceState({}, document.title, window.location.pathname)
    return urlToken
  }

  if (error) {
    console.error('❌ Erreur d\'authentification:', error)
    window.history.replaceState({}, document.title, window.location.pathname)
  }

  return localStorage.getItem(config.storageKeys.accessToken)
}

// Verrou inter-onglets : un seul onglet de l'app peut rotationner le refresh
// token à la fois (localStorage partagé). ATTENTION : navigator.locks n'existe
// qu'en secure context (HTTPS ou localhost) — sur un accès LAN en HTTP pur,
// le fallback sans lock s'applique et c'est la grâce serveur (60 s) qui
// neutralise la course. Sans navigator.locks (vieux navigateurs), fallback =
// exécution directe (comportement historique).
const TOKEN_REFRESH_LOCK = 'hub-token-refresh'

// Garde anti-boucle de l'auto-SSO (sessionStorage : un seul essai par onglet,
// retiré dès qu'une session est établie).
const SSO_AUTO_FLAG = 'hub_sso_auto_done'

// ===== Contrat de session résiliente (2.52.0) =====
// Un échec RÉSEAU (Hub/API en redémarrage, timeout, 5xx derrière un proxy)
// ne doit JAMAIS déconnecter : retry du refresh avec backoff, tokens
// conservés, état « reconnexion » exposé à l'UI (activé pendant le backoff
// d'un cycle de refresh, abaissé en fin de cycle). Seuls des 401/403
// EXPLICITES du endpoint de REFRESH (token révoqué/expiré — le Hub ne
// renvoie que du 401 sur /api/auth/token/refresh, cf. HUB_base
// hub/app/routes/auth.py) déconnectent ; un refus du lancement d'app
// (renewFromHub) n'est jamais une déconnexion de session. Détail : skill
// `resilient-session`.
const REFRESH_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000, 30000]
// Attente maximale d'une requête mise en file pendant l'indisponibilité
// réseau : au-delà, la requête est rejetée (TanStack Query reprend la main
// avec son propre retry) pour ne jamais accumuler une file infinie.
const RECONNECT_QUEUE_TIMEOUT_MS = 120_000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Classifie l'issue HTTP d'un appel d'authentification Hub :
//  - 'ok'          → succès ;
//  - 'rejet'       → 401/403 explicites : à lire selon l'endpoint — sur
//    /token/refresh, la session est morte côté Hub (déconnexion) ; sur le
//    lancement d'app, un 401 dit « jeton d'accès expiré/invalide » (récupérable
//    par refresh) et un 403 « app refusée » (session Hub intacte) — jamais
//    une déconnexion de session ;
//  - 'transitoire' → tout le reste (5xx, 429, 502 pendant un restart) :
//    jamais déconnectant, retry avec backoff.
function classifyAuthResponse(response) {
  if (response.ok) return 'ok'
  if (response.status === 401 || response.status === 403) return 'rejet'
  return 'transitoire'
}

// Décoder et valider le token (synchrone)
function getInitialUser(token) {
  if (!token) return null
  const decoded = decodeToken(token)
  if (decoded && decoded.exp) {
    const now = Math.floor(Date.now() / 1000)
    if (decoded.exp > now) return decoded
  }
  return null
}

export function AuthProvider({ children }) {
  const appConfig = useConfig()
  const [token, setToken] = useState(getInitialToken)
  const [user, setUser] = useState(() => getInitialUser(token))
  const [unreadMessages, setUnreadMessages] = useState([])
  const [unreadCount, setUnreadCount] = useState(0)
  const [activeMessages, setActiveMessages] = useState([])

  // État du boot constaté SYNCHRONEMENT (aucun re-calcul au re-render) :
  // une session app invalide + refresh token stocké → tentative de
  // restauration silencieuse ; sans aucun token → vérification SSO auto.
  // Ces états évitent le flash de l'écran « Se connecter » avant décision.
  const [boot] = useState(() => ({
    hasRefreshToken: Boolean(localStorage.getItem(config.storageKeys.refreshToken)),
    hadErrorParam: new URLSearchParams(window.location.search).has('error'),
  }))
  const [restoring, setRestoring] = useState(() => !user && boot.hasRefreshToken)
  const [ssoChecking, setSsoChecking] = useState(() => !user && !boot.hasRefreshToken)
  // État « reconnexion » : un cycle de refresh est en retry backoff parce
  // que le Hub est injoignable (JAMAIS activé sur un 401/403, qui déconnecte).
  // Les apps peuvent l'afficher (bandeau « Reconnexion... ») via useAuth().
  const [reconnecting, setReconnecting] = useState(false)

  // Cycle de refresh partagé (single-flight) : les 401 qui tombent en rafale
  // pendant une indisponibilité partagent le MÊME cycle au lieu de recevoir
  // `false` immédiatement — chaque appelant rejoue ensuite sa requête avec
  // le token frais (requêtes en vol = mises en attente puis rejouées).
  const refreshCycleRef = useRef(null)

  // File des requêtes en vol pendant l'indisponibilité réseau (fetch lancé :
  // Hub/API injoignable). Chaque entrée est rejouée une fois à la
  // reconnexion (retour du flux SSE ou refresh réussi) ; rejetée si
  // déconnexion explicite ou délai borné dépassé.
  const pendingRequestsRef = useRef(new Set())

  // Résoudre la file : rejoue chaque requête en attente (une fois).
  const flushPendingRequests = useCallback(() => {
    if (pendingRequestsRef.current.size === 0) return
    const pending = [...pendingRequestsRef.current]
    pendingRequestsRef.current.clear()
    console.log(`🔌 Reconnexion : rejeu de ${pending.length} requête(s) en attente`)
    for (const entry of pending) {
      clearTimeout(entry.timer)
      entry.resolve(entry.run())
    }
  }, [])

  // Signal de reconnexion : abaisse l'état « reconnexion » et rejoue la
  // file. Appelé au retour
  // du flux SSE Hub (onopen) et du flux interne (useLiveEvents), et après
  // chaque refresh réussi.
  const notifyReconnected = useCallback(() => {
    setReconnecting(false)
    flushPendingRequests()
  }, [flushPendingRequests])

  // Met une requête en file pendant l'indisponibilité : elle est rejouée
  // (une fois) à la reconnexion, ou rejetée après le délai borné.
  const replayAfterReconnect = useCallback((run) => {
    return new Promise((resolve, reject) => {
      const entry = { run, resolve, reject, timer: null }
      entry.timer = setTimeout(() => {
        pendingRequestsRef.current.delete(entry)
        reject(new Error('Hub injoignable — requête abandonnée après attente de reconnexion'))
      }, RECONNECT_QUEUE_TIMEOUT_MS)
      pendingRequestsRef.current.add(entry)
    })
  }, [])

  // URL du Hub avec support du proxy HTTPS
  const hubApiUrl = useMemo(() => 
    getHubApiUrl(appConfig.hubApiUrl), 
    [appConfig.hubApiUrl]
  )

  // (le useEffect « Décoder et vérifier le token » est posé PLUS BAS, après
  // les définitions de logout/renewFromHub/refreshAccessToken qu'il référence
  // dans ses deps — placé avant, il déclenchait un TDZ « Cannot access 'x'
  // before initialization » au premier render, cf. app pilote 05a2aff.)

  // Sync inter-onglets : quand un autre onglet de la même app met à jour le
  // token dans localStorage (rotation sous verrou), adopter la nouvelle
  // valeur. Sans ça, un onglet garde un JWT expiré « en mémoire » et retente
  // un refresh avec un refresh token déjà consommé.
  useEffect(() => {
    const onStorage = (event) => {
      if (event.key === config.storageKeys.accessToken && event.newValue && event.newValue !== token) {
        console.log('🔁 Token mis à jour par un autre onglet — synchronisation')
        setToken(event.newValue)
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [token])

  const login = useCallback(() => {
    const callbackUrl = encodeURIComponent(window.location.origin + window.location.pathname)
    const hubLoginUrl = `${appConfig.hubFrontendUrl}?callback=${callbackUrl}`
    console.log('🔐 Redirection vers le Hub:', hubLoginUrl)
    window.location.href = hubLoginUrl
  }, [appConfig.hubFrontendUrl])

  // Purge locale des tokens SANS redirection (échec de restauration silencieuse).
  const purgeLocalTokens = useCallback(() => {
    localStorage.removeItem(config.storageKeys.accessToken)
    localStorage.removeItem(config.storageKeys.refreshToken)
    setToken(null)
    setUser(null)
    // Plus de session → les requêtes mises en file pendant l'indisponibilité
    // sont rejetées (aucun rejeu après déconnexion).
    for (const entry of pendingRequestsRef.current) {
      clearTimeout(entry.timer)
      entry.reject(new Error('Session terminée — requête abandonnée'))
    }
    pendingRequestsRef.current.clear()
    setReconnecting(false)
  }, [])

  const logout = useCallback(() => {
    purgeLocalTokens()

    // Rediriger vers le Hub pour déconnexion complète
    const callbackUrl = encodeURIComponent(window.location.origin + window.location.pathname)
    const hubLogoutUrl = `${appConfig.hubFrontendUrl}?action=logout&callback=${callbackUrl}`
    console.log('🚪 Déconnexion via le Hub')
    window.location.href = hubLogoutUrl
  }, [appConfig.hubFrontendUrl, purgeLocalTokens])

  // Retour au Hub SANS déconnexion : la session Hub reste valide, mais CETTE
  // app ne peut plus s'ouvrir pour cet utilisateur. Navigation vers la racine
  // du Hub (dashboard si la session Hub vit, écran de connexion sinon).
  // - Jamais `action=logout` : la page du Hub l'interprète comme une
  //   déconnexion (« Déconnecté », fermeture de l'onglet) pour un utilisateur
  //   toujours connecté au Hub (HUB_base, frontend/public/js/modules/init.js).
  // - Jamais `?callback=` : la page SSO du Hub tenterait le lancement, le
  //   verrait refuser et rebondirait vers l'app avec le seul jeton de session
  //   (fallback « access seul », auth-navigation.js).
  // Jetons locaux intacts : ce n'est pas une fin de session — la déconnexion
  // reste le fait de logout() ou du cycle de refresh.
  const returnToHub = useCallback(() => {
    console.log('↩️ Retour au Hub — lancement refusé, session Hub conservée')
    window.location.href = appConfig.hubFrontendUrl
  }, [appConfig.hubFrontendUrl])

  // Renouvelle le token via le « lancement » HUB (comme un clic sur l'icône
  // de l'app dans le catalogue) : le Hub délivre un access token frais ET un
  // refresh token dédié — re-délivrance SILENCIEUSE, utile
  // aux longs traitements (ex. captures de centaines de pages), sans tuer la
  // session OIDC du Hub (~8 h). Porté de l'app Contrôle-TG (prod 04/12/2026 :
  // jeton de 30 min, lancement sans refresh — logout() tuait la session Hub
  // « pour de bon » et fermait la fenêtre en plein travail).
  //
  // Le lancement EXIGE un jeton d'accès valide : à un jeton expiré, le Hub
  // répond 401. Ce n'est donc pas la voie de renouvellement d'un jeton expiré
  // (cf. refreshAccessToken) mais un appoint quand la session doit repasser
  // par le Hub. Contrat de session résiliente (2.52.0) : un refus du
  // lancement n'est JAMAIS une déconnexion de session —
  //  - réseau mort / 5xx → false, jetons intacts, aucune navigation ;
  //  - 401 (jeton d'accès expiré, invalide ou révoqué) → false, jetons
  //    intacts, aucune navigation : tant qu'un refresh token existe, seul le
  //    cycle de refresh tranche (401/403 explicite de /api/auth/token/refresh).
  //    L'appelant décide, comme avant 2.52.0 ;
  //  - 403 (« Application désactivée », « Accès refusé à l'application »,
  //    « Utilisateur désactivé ») → false et retour au Hub sans `action=logout`
  //    (returnToHub) : la session Hub est valide, l'app ne l'est plus pour lui.
  // Chemins internes : launchFromHub rend l'issue fine ('ok' | 'refuse' |
  // 'interdit' | 'indisponible') ; renewFromHub, exposé par useAuth(), reste
  // un booléen.
  const launchFromHub = useCallback(async () => {
    try {
      const jeton = token || localStorage.getItem(config.storageKeys.accessToken)
      if (!jeton) return 'indisponible'
      const response = await fetch(
        `${hubApiUrl}/api/auth/apps/${config.appSlug}/launch`,
        { method: 'POST', headers: { Authorization: `Bearer ${jeton}` } }
      )
      const outcome = classifyAuthResponse(response)
      if (outcome === 'rejet') {
        if (response.status === 403) {
          // 403 : app désactivée, accès refusé, utilisateur désactivé.
          console.warn('⚠️ Lancement HUB refusé (403 : app désactivée ou accès refusé) — retour au Hub, sans déconnexion')
          returnToHub()
          return 'interdit'
        }
        // 401 : jeton d'accès expiré, invalide ou révoqué — pas une preuve de
        // session morte (un refresh token peut encore renouveler).
        console.warn('⚠️ Lancement HUB refusé (401 : jeton d\'accès expiré ou invalide) — jetons conservés, le cycle de refresh tranche')
        return 'refuse'
      }
      if (outcome !== 'ok') {
        console.warn(`⚠️ Hub injoignable (launch ${response.status}) — tokens conservés, retry plus tard`)
        return 'indisponible'
      }
      const data = await response.json()
      if (!data.access_token) return 'indisponible'
      localStorage.setItem(config.storageKeys.accessToken, data.access_token)
      if (data.refresh_token) {
        localStorage.setItem(config.storageKeys.refreshToken, data.refresh_token)
      }
      setToken(data.access_token)
      console.log('✅ Token renouvelé via le lancement HUB')
      return 'ok'
    } catch (exc) {
      // Réseau mort : JAMAIS de logout (contrat 2.52.0) — l'appelant retente.
      console.warn('Renouvellement HUB impossible :', exc)
      return 'indisponible'
    }
  }, [token, hubApiUrl, returnToHub])

  const renewFromHub = useCallback(async () => (await launchFromHub()) === 'ok', [launchFromHub])

  const refreshAccessToken = useCallback(async (quiet = false) => {
    const readStoredRefresh = () => localStorage.getItem(config.storageKeys.refreshToken)
    const initialRefresh = readStoredRefresh()
    if (!initialRefresh) {
      console.error('Pas de refresh token disponible')
      return false
    }

    // Single-flight : un cycle déjà en cours est partagé par tous les
    // appelants (401 en rafale, SSE recovery, refresh proactif...) — chacun
    // rejoue ensuite sa requête avec le token frais.
    if (refreshCycleRef.current) return refreshCycleRef.current

    refreshCycleRef.current = (async () => {
      const runLocked = (fn) =>
        navigator.locks?.request
          ? navigator.locks.request(TOKEN_REFRESH_LOCK, fn)
          : fn()

      // Retry avec backoff : un échec RÉSEAU (fetch lancé) ou un 5xx est
      // TRANSITOIRE — tokens conservés, aucune déconnexion (contrat
      // 2.52.0). Seul le rejet explicite (401/403) termine le cycle en
      // déconnexion (purge silencieuse si `quiet` — boot).
      for (let attempt = 0; ; attempt++) {
        // Garde : les tokens ont été purgés pendant notre backoff (logout,
        // purge par un autre onglet) — le cycle n'a plus de raison d'être.
        // L'état « reconnexion » retombe avec lui : sans ça, le bandeau
        // persiste dans un onglet dont un AUTRE s'est déconnecté (la synchro
        // inter-onglets ignore une suppression, elle n'adopte que les écrits).
        if (!readStoredRefresh()) {
          setReconnecting(false)
          return false
        }

        const outcome = await runLocked(async () => {
          if (attempt > 0) {
            // Sous le lock : un autre onglet a-t-il déjà rotationné pendant
            // notre backoff ? (le refresh token stocké a changé)
            const storedNow = readStoredRefresh()
            const storedAccess = localStorage.getItem(config.storageKeys.accessToken)
            if (storedNow && storedNow !== initialRefresh && storedAccess) {
              console.log('🔁 Refresh déjà effectué par un autre onglet — adoption du token')
              setToken(storedAccess)
              return 'ok'
            }
          }

          try {
            const storedNow = readStoredRefresh() || initialRefresh
            const response = await fetch(`${hubApiUrl}/api/auth/token/refresh`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ refresh_token: storedNow })
            })

            if (response.ok) {
              const data = await response.json()
              localStorage.setItem(config.storageKeys.accessToken, data.access_token)
              setToken(data.access_token)

              if (data.refresh_token) {
                localStorage.setItem(config.storageKeys.refreshToken, data.refresh_token)
              }

              console.log('✅ Token rafraîchi')
              return 'ok'
            }

            // 401 : un autre onglet a peut-être réussi entre-temps → re-lecture
            const retryRefresh = readStoredRefresh()
            const retryAccess = localStorage.getItem(config.storageKeys.accessToken)
            if (retryRefresh && retryRefresh !== storedNow && retryAccess) {
              console.log('🔁 401 mais un autre onglet a refresh — adoption du token')
              setToken(retryAccess)
              return 'ok'
            }

            // 'rejet' (401/403) = session morte ; 'transitoire' (5xx...) =
            // retry — la décision de logout est prise plus bas, jamais ici.
            return classifyAuthResponse(response)
          } catch (error) {
            // fetch lancé (réseau mort, timeout) : transitoire, JAMAIS
            // déconnectant.
            console.warn('⚠️ Hub injoignable (refresh) :', error?.message || error)
            return 'transitoire'
          }
        }).catch((error) => {
          // Le lock lui-même a lancé (erreur interne) : transitoire.
          console.warn('⚠️ Cycle de refresh interrompu :', error)
          return 'transitoire'
        })

        if (outcome === 'ok') {
          // Reconnexion : abaisser l'état « reconnexion » et rejouer les
          // requêtes en attente.
          notifyReconnected()
          return true
        }

        if (outcome === 'rejet') {
          console.error('❌ Refresh token révoqué/expiré (401/403 explicite) — déconnexion')
          if (quiet) {
            // Restauration silencieuse au boot : purge locale sans redirection —
            // l'utilisateur reste sur l'app (l'auto-SSO prendra le relais si la
            // session Hub est encore valide).
            purgeLocalTokens()
          } else {
            logout()
          }
          return false
        }

        // transitoire : backoff puis nouvelle tentative (le Hub revient
        // typiquement en quelques secondes après un restart).
        if (attempt >= REFRESH_BACKOFF_MS.length) {
          console.warn(`⚠️ Hub injoignable — refresh suspendu après ${attempt + 1} essais (tokens conservés, retry au prochain déclencheur)`)
          setReconnecting(false)
          return false
        }
        setReconnecting(true)
        console.warn(`⚠️ Refresh transitoire — retry dans ${REFRESH_BACKOFF_MS[attempt]}ms (tentative ${attempt + 2}/${REFRESH_BACKOFF_MS.length + 1})`)
        await sleep(REFRESH_BACKOFF_MS[attempt])
      }
    })()

    try {
      return await refreshCycleRef.current
    } catch (error) {
      console.error('❌ Erreur rafraîchissement token:', error)
      return false
    } finally {
      refreshCycleRef.current = null
    }
  }, [hubApiUrl, logout, purgeLocalTokens, notifyReconnected])

  // Décoder et vérifier le token quand il change (après refresh par ex.).
  // Placé APRÈS les définitions de logout/renewFromHub/refreshAccessToken :
  // référencés dans le tableau de deps, ils déclenchaient un TDZ « Cannot
  // access 'x' before initialization » au premier render (régression 05a2aff
  // côté app pilote).
  //
  // À l'EXPIRATION (jeton d'accès déjà expiré au chargement : onglet restauré,
  // F5 après suspension) : renouvellement par le CYCLE DE REFRESH (jeton de
  // refresh + rotation) quand un refresh token existe. Jamais par le
  // lancement HUB dans ce cas : il exige un jeton d'accès VALIDE et répond 401
  // à un jeton expiré — le logout aveugle qui suivait déconnectait l'utilisateur
  // du Hub alors que son refresh token valide avait restauré la session. Le
  // lancement reste le dernier recours, sans aucun refresh token.
  //
  // Ni l'un ni l'autre ne déconnecte sur échec transitoire (contrat 2.52.0) :
  // rattrapage 30 s tant que des jetons locaux existent. La déconnexion reste
  // le fait du cycle de refresh — appelé en mode `quiet` ici (au chargement) :
  // un refresh token révoqué se termine en purge silencieuse, l'auto-SSO du
  // boot prend le relais, jamais en redirection `action=logout`.
  useEffect(() => {
    if (!token) return
    const decoded = decodeToken(token)
    if (decoded && decoded.exp) {
      const now = Math.floor(Date.now() / 1000)
      if (decoded.exp > now) {
        setUser(decoded)
      } else {
        const renew = localStorage.getItem(config.storageKeys.refreshToken)
          ? () => refreshAccessToken(true)
          : renewFromHub
        let catchupTimer = null
        let cancelled = false
        renew().then((ok) => {
          // L'effet a été nettoyé pendant l'appel (le jeton a changé) :
          // l'effet re-exécuté gère son propre rattrapage — aucun timer
          // orphelin ne doit partir 30 s plus tard.
          if (cancelled) return
          if (!ok && localStorage.getItem(config.storageKeys.accessToken)) {
            console.warn('⚠️ Renouvellement indisponible — rattrapage dans 30s')
            catchupTimer = setTimeout(renew, 30000)
          }
        })
        return () => {
          cancelled = true
          if (catchupTimer) clearTimeout(catchupTimer)
        }
      }
    }
  }, [token, renewFromHub, refreshAccessToken])

  // ===== Auto-SSO =====
  // La session Hub vit dans le localStorage du Hub (invisible depuis l'app) :
  // passage par le Hub SSO (login → ?callback=), qui renvoie immédiatement un
  // jeton si une session dashboard existe ; sans session, le Hub affiche son
  // écran de connexion (comportement SSO standard). Deux appelants : le boot
  // sans jeton valide, et le renouvellement proactif d'un onglet sans refresh
  // token dont le lancement vient d'être refusé en 401.
  // Garde-fous anti-boucle, partagés : une seule tentative par onglet
  // (sessionStorage, retirée dès qu'une session est établie), jamais si le
  // chargement portait ?error=, et — sauf `hubKnownReachable` — jamais si le
  // Hub est injoignable (health/detailed de l'app : endpoint public qui sonde
  // le Hub). `hubKnownReachable` : le Hub vient de répondre (401 du
  // lancement), la sonde n'apprend rien. Tentative unique en vol : deux
  // appelants ne redirigent qu'une fois.
  const ssoAttemptRef = useRef(null)
  const autoSso = useCallback(async ({ hubKnownReachable = false } = {}) => {
    if (ssoAttemptRef.current) return ssoAttemptRef.current
    ssoAttemptRef.current = (async () => {
      try {
        if (boot.hadErrorParam || sessionStorage.getItem(SSO_AUTO_FLAG)) {
          console.log('🔒 Auto-SSO déjà tenté (ou retour en erreur) — écran de connexion')
          setSsoChecking(false)
          return false
        }
        if (!hubKnownReachable) {
          try {
            const res = await fetch(`${appConfig.apiUrl}/api/health/detailed`, {
              method: 'GET',
              signal: AbortSignal.timeout(4000),
            })
            if (!res.ok) throw new Error(`HTTP ${res.status}`)
            const data = await res.json()
            const hubReachable = Boolean(data?.hub?.can_authenticate || data?.hub?.connected)
            if (!hubReachable) {
              console.log('🔒 Hub injoignable — pas de redirection SSO automatique')
              setSsoChecking(false)
              return false
            }
          } catch (error) {
            console.warn('🔒 Health check indisponible — pas de redirection SSO automatique:', error)
            setSsoChecking(false)
            return false
          }
        }
        console.log('🔐 Session Hub probable — redirection SSO automatique...')
        sessionStorage.setItem(SSO_AUTO_FLAG, String(Date.now()))
        setSsoChecking(true)
        login()
        return true
      } finally {
        ssoAttemptRef.current = null
      }
    })()
    return ssoAttemptRef.current
  }, [appConfig.apiUrl, boot, login])

  // Renouvellement proactif du token AVANT expiration (place APRES refreshAccessToken)
  useEffect(() => {
    if (!token) return

    const decoded = decodeToken(token)
    if (!decoded?.exp) return

    const now = Math.floor(Date.now() / 1000)
    const expiresIn = decoded.exp - now
    if (expiresIn <= 0) return

    const refreshBefore = Math.max(expiresIn - 120, 10) * 1000
    console.log(`⏰ Refresh token programmé dans ${Math.round(refreshBefore / 1000)}s (exp dans ${expiresIn}s)`)

    let catchupTimer = null
    let cancelled = false
    // Renouvellement à l'échéance, décidé À l'échéance : par le cycle de
    // refresh (jeton de refresh + rotation) s'il en existe un ; sans aucun
    // refresh token, par le lancement HUB — le jeton d'accès est encore valide
    // à T−120 s, le lancement peut réussir et rend des jetons complets (accès
    // + refresh token dédié). Sans refresh token non plus, on ne relance rien
    // si la session a été purgée ailleurs (déconnexion dans un autre onglet).
    const renew = async () => {
      if (localStorage.getItem(config.storageKeys.refreshToken)) {
        return (await refreshAccessToken()) ? 'ok' : 'echec'
      }
      if (!localStorage.getItem(config.storageKeys.accessToken)) return 'echec'
      return launchFromHub()
    }
    const timer = setTimeout(() => {
      console.log('🔄 Refresh proactif du token...')
      renew().then((outcome) => {
        // L'effet a été nettoyé pendant l'appel (le jeton a changé) :
        // l'effet re-exécuté reprogramme son propre rattrapage — aucun timer
        // orphelin ne doit partir 30 s plus tard.
        if (cancelled) return
        if (outcome === 'ok' || outcome === 'interdit') return
        // Session purgée ailleurs pendant l'appel : plus rien à renouveler.
        if (!localStorage.getItem(config.storageKeys.accessToken)) return
        if (outcome === 'refuse') {
          // Lancement refusé en 401 sans refresh token : le jeton d'accès
          // était déjà mort (minuteur en retard après une suspension, jeton
          // révoqué) et rien ne peut renouveler la session sur place →
          // auto-SSO, comme un boot sans jeton.
          console.warn('⚠️ Lancement HUB refusé (401) au renouvellement proactif — auto-SSO')
          autoSso({ hubKnownReachable: true })
          return
        }
        // Rattrapage 30 s : un échec transitoire (Hub en redémarrage…) ne
        // doit pas laisser le token expirer sans retry — c'est ce silence
        // qui a nourri le storm 401 SSE du 29/11/2026 (714 échecs/h pendant
        // 3 h). En échec définitif (refresh token révoqué), le refresh a
        // déjà purgé le token : le garde ci-dessus stoppe la boucle.
        console.warn('⚠️ Refresh proactif échoué — rattrapage dans 30s')
        catchupTimer = setTimeout(() => renew(), 30000)
      })
    }, refreshBefore)

    return () => {
      cancelled = true
      clearTimeout(timer)
      if (catchupTimer) clearTimeout(catchupTimer)
    }
  }, [token, refreshAccessToken, launchFromHub, autoSso])

  // ===== Restauration de session au boot =====
  // 1. Refresh token stocké + access token invalide → refresh silencieux
  //    (l'app reçoit un refresh_token au lancement depuis le Hub).
  // 2. Aucun token local (ou refresh token mort) → auto-SSO (autoSso ci-dessus).
  const bootDoneRef = useRef(false)

  useEffect(() => {
    if (bootDoneRef.current || !appConfig.loaded) return
    if (user) {
      bootDoneRef.current = true
      setRestoring(false)
      setSsoChecking(false)
      return
    }
    bootDoneRef.current = true

    const restoreOrCheck = async () => {
      if (boot.hasRefreshToken) {
        console.log('🔁 Restauration silencieuse de la session (refresh token stocké)...')
        const restored = await refreshAccessToken(true)
        if (restored) {
          setRestoring(false)
          return
        }
        // Refresh token mort : purge silencieuse déjà faite — la session
        // Hub (dashboard) peut néanmoins rester valide → tentative auto-SSO.
      }
      await autoSso()
      setRestoring(false)
    }

    restoreOrCheck()
  }, [appConfig.loaded, appConfig.apiUrl, user, boot, refreshAccessToken, autoSso])

  // Session établie : lever le garde anti-boucle SSO de cet onglet.
  useEffect(() => {
    if (user) sessionStorage.removeItem(SSO_AUTO_FLAG)
  }, [user])

  // Écouter les événements SSE du Hub pour les changements de permissions
  useEffect(() => {
    if (!user || !hubApiUrl) return
    
    let eventSource = null
    let reconnectTimeout = null
    // Garde anti-fuite : une reprise recovery asynchrone (refresh en cours
    // pendant un logout / refresh par un autre chemin) ne doit jamais
    // replanifier une connexion après le démontage de l'effet.
    let recoveryAborted = false

    // Identité numérique du user courant pour les payloads SSE ciblés.
    // La refonte du flux SSE (HUB_base 3.122.0) identifie le destinataire par
    // user_id : plus d'username dans les payloads (assainissement, ciblage
    // serveur). On fetch /api/auth/me une fois pour connaître cet id ; en cas
    // d'échec, on réagit quand même aux événements ciblés — le ciblage
    // serveur garantit déjà que l'événement concerne l'utilisateur connecté.
    let myUserId = null
    fetch(`${hubApiUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(res => (res.ok ? res.json() : null))
      .then(me => {
        if (me?.id != null) myUserId = me.id
      })
      .catch(() => {})

    // Garde d'appartenance : l'événement est pour l'utilisateur courant si le
    // user_id du payload correspond au sien ; si l'id local est inconnu
    // (fetch /me échoué), le ciblage serveur est la seule source de vérité.
    const isForCurrentUser = (payload) =>
      myUserId == null ||
      (payload?.user_id != null && String(payload.user_id) === String(myUserId))
    
    const connectSSE = () => {
      try {
        // EventSource ne supporte pas les headers custom (Authorization).
        // On passe le token JWT en query param (?token=) pour l'auth.
        const sseUrl = `${hubApiUrl}/api/events/stream?token=${encodeURIComponent(token)}&app=${encodeURIComponent(config.appSlug)}`
        console.log('🔌 Connexion SSE au Hub:', sseUrl.replace(token, '***'))
        eventSource = new EventSource(sseUrl)
        
        eventSource.onopen = () => {
          console.log('✅ SSE connecté - écoute des changements de permissions')
          // Retour du Hub : abaisser l'état « reconnexion » et rejouer les
          // requêtes mises en file pendant l'indisponibilité (contrat 2.52.0).
          notifyReconnected()
        }
        
        eventSource.onmessage = async (event) => {
          try {
            const data = JSON.parse(event.data)
            
            // Ignorer les ping keep-alive
            if (data.type === 'ping' || data.type === 'connected') return
            
            console.log('📡 SSE event:', data.type, data.data)
            
            // Changement de permissions de l'utilisateur courant
            if (data.type === 'user_permissions_changed') {
              if (isForCurrentUser(data.data)) {
                console.log('🔄 Vos permissions ont changé, rafraîchissement du token...')
                const refreshed = await refreshAccessToken()
                if (refreshed) {
                  console.log('✅ Permissions mises à jour')
                }
              }
            }
            
            // Déconnexion forcée par l'admin
            if (data.type === 'force_logout') {
              if (isForCurrentUser(data.data)) {
                console.log('Déconnexion forcée par l\'administrateur')
                // Notification via MessageBanner (pas d'alert() bloquant),
                // puis déconnexion après un court délai pour laisser le message lu.
                setActiveMessages(prev => [{
                  id: `local-force-logout-${Date.now()}`,
                  title: 'Session révoquée',
                  body: 'Votre session a été révoquée par un administrateur. Vous allez être déconnecté.',
                  priority: 'urgent',
                  created_at: new Date().toISOString(),
                }, ...prev])
                setTimeout(() => logout(), 2000)
              }
            }
            
            // Message utilisateur reçu via SSE
            if (data.type === 'user_message') {
              console.log('📩 Nouveau message:', data.data?.title)
              setUnreadMessages(prev => [data.data, ...prev])
              setUnreadCount(prev => prev + 1)
              setActiveMessages(prev => [data.data, ...prev])
            }
            
          } catch (e) {
            console.warn('SSE: erreur parsing message', e)
          }
        }
        
        // Recovery-aware (storm 401 du 29/11/2026) : ne JAMAIS replanifier
        // connectSSE avec le token figé dans la closure. Chaque reprise
        // re-lecte le token STOCKÉ et le rafraîchit s'il est expiré.
        const recover = async () => {
          if (recoveryAborted) return

          // 1. Re-lecture du token stocké (rotation possible par un autre
          //    onglet pendant la coupure).
          const storedToken = localStorage.getItem(config.storageKeys.accessToken)
          if (!storedToken) {
            // Token absent : session perdue — re-login via le Hub (les
            // garde-fous anti-boucle SSO limitent la tentative à une fois
            // par onglet).
            console.warn('⚠️ SSE: token absent — re-login')
            login()
            return
          }

          const decoded = decodeToken(storedToken)
          const now = Math.floor(Date.now() / 1000)
          if (decoded?.exp && decoded.exp > now) {
            if (storedToken === token) {
              // Token courant encore valide → simple reconnexion planifiée.
              reconnectTimeout = setTimeout(connectSSE, 10000)
            } else {
              // Adopter le token stocké (rotation par un autre onglet) :
              // le setToken redéclenche l'effet et la connexion SSE.
              setToken(storedToken)
            }
            return
          }

          // 2. Token expiré → refresh AVANT reconnexion. En cas de succès, le
          //    setToken déclenche la reconnexion via les deps de l'effet.
          console.warn('⚠️ SSE: token expiré — refresh avant reconnexion')
          const refreshed = await refreshAccessToken()
          if (refreshed || recoveryAborted) return

          // 3. Refresh impossible : purge locale déjà faite (session morte,
          //    effet démonté via `user`) — sinon Hub toujours injoignable :
          //    nouvelle tentative recovery dans 30 s au lieu du storm 401.
          if (localStorage.getItem(config.storageKeys.accessToken)) {
            console.warn('⚠️ SSE: Hub injoignable — recovery dans 30s')
            reconnectTimeout = setTimeout(recover, 30000)
          }
        }

        eventSource.onerror = () => {
          console.warn('⚠️ SSE déconnecté, recovery dans 10s...')
          eventSource?.close()
          reconnectTimeout = setTimeout(recover, 10000)
        }
        
      } catch (e) {
        console.warn('SSE: impossible de créer la connexion', e)
      }
    }
    
    connectSSE()
    
    return () => {
      recoveryAborted = true
      if (reconnectTimeout) clearTimeout(reconnectTimeout)
      if (eventSource) {
        eventSource.close()
        console.log('🔌 SSE déconnecté')
      }
    }
  }, [user, token, hubApiUrl, refreshAccessToken, logout, login, notifyReconnected])

  // Charger les messages non-lus depuis le Hub au login
  useEffect(() => {
    if (!user || !hubApiUrl || !token) return

    const loadMessages = async () => {
      try {
        // Charger le compteur non-lus
        const countRes = await fetch(`${hubApiUrl}/api/messages/me/unread-count`, {
          headers: { 'Authorization': `Bearer ${token}` }
        })
        if (countRes.ok) {
          const countData = await countRes.json()
          setUnreadCount(countData.count || 0)
        }

        // Charger les messages
        const msgRes = await fetch(`${hubApiUrl}/api/messages/me`, {
          headers: { 'Authorization': `Bearer ${token}` }
        })
        if (msgRes.ok) {
          const msgData = await msgRes.json()
          // Le Hub renvoie GET /api/messages/me paginé : {messages, total,
          // page, page_size} (compat historique : liste brute acceptée).
          const items = Array.isArray(msgData)
            ? msgData
            : (Array.isArray(msgData?.messages) ? msgData.messages : [])
          setUnreadMessages(items)
          // Peupler le bandeau avec les messages non-lus
          setActiveMessages(items.filter(m => !m.is_read))
        }
      } catch (e) {
        console.warn('Messages: impossible de charger les messages', e)
      }
    }

    loadMessages()
  }, [user, hubApiUrl, token])

  // Marquer un message comme lu
  const markMessageRead = useCallback(async (messageId) => {
    try {
      const res = await fetch(`${hubApiUrl}/api/messages/${messageId}/read`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}` }
      })
      if (res.ok) {
        setUnreadMessages(prev => prev.map(m =>
          m.id === messageId ? { ...m, is_read: true } : m
        ))
        setUnreadCount(prev => Math.max(0, prev - 1))
      }
    } catch (e) {
      console.warn('Messages: erreur marquage lu', e)
    }
  }, [hubApiUrl, token])

  // Marquer tous les messages comme lus
  const markAllMessagesRead = useCallback(async () => {
    try {
      const res = await fetch(`${hubApiUrl}/api/messages/read-all`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}` }
      })
      if (res.ok) {
        setUnreadMessages(prev => prev.map(m => ({ ...m, is_read: true })))
        setUnreadCount(0)
      }
    } catch (e) {
      console.warn('Messages: erreur marquage tous lus', e)
    }
  }, [hubApiUrl, token])

  // Fermer un message du bandeau (le retire du bandeau + marque lu)
  const dismissMessage = useCallback(async (messageId) => {
    setActiveMessages(prev => prev.filter(m => m.id !== messageId))
    await markMessageRead(messageId)
  }, [markMessageRead])

  // Fermer tous les messages du bandeau
  const dismissAllMessages = useCallback(async () => {
    setActiveMessages([])
    await markAllMessagesRead()
  }, [markAllMessagesRead])

  // Fetch authentifié avec gestion automatique du refresh
  const authFetch = useCallback(async (url, options = {}) => {
    const fullUrl = url.startsWith('http') ? url : `${appConfig.apiUrl}${url}`
    
    if (token) {
      options.headers = {
        ...options.headers,
        'Authorization': `Bearer ${token}`
      }
    }

    const doFetch = () => fetch(fullUrl, options)
    let response
    try {
      response = await doFetch()
    } catch (error) {
      // Réseau mort (API en restart, timeout) : requête mise en attente et
      // rejouée une fois à la reconnexion (contrat 2.52.0) — JAMAIS
      // interprétée comme une fin de session. Sans token local, rien à
      // préserver : l'erreur remonte telle quelle.
      if (!token) throw error
      response = await replayAfterReconnect(doFetch)
    }

    // Si 401, tenter de rafraîchir le token (cycle partagé : les appels
    // concurrents attendent le même cycle puis rejouent avec le token frais)
    if (response.status === 401 && token) {
      const refreshed = await refreshAccessToken()
      if (refreshed) {
        const newToken = localStorage.getItem(config.storageKeys.accessToken)
        options.headers['Authorization'] = `Bearer ${newToken}`
        response = await fetch(fullUrl, options)
      }
    }

    return response
  }, [appConfig.apiUrl, token, refreshAccessToken, replayAfterReconnect])

  // Récupérer le rôle de l'utilisateur pour l'app courante
  const getAppRole = useCallback(() => {
    if (!user || !user.apps) return null
    return user.apps[appConfig.appSlug] || null
  }, [user, appConfig.appSlug])

  // Vérifier si l'utilisateur a au moins le rôle spécifié
  const hasMinRole = useCallback((minRole) => {
    const roleHierarchy = { viewer: 1, user: 2, manager: 3, admin: 4 }
    const userRole = getAppRole()
    
    if (!userRole) return false
    
    return (roleHierarchy[userRole] || 0) >= (roleHierarchy[minRole] || 0)
  }, [user, getAppRole])

  // Force le rafraîchissement du token (utile après modification des droits)
  const forceRefreshToken = useCallback(async () => {
    console.log('🔄 Rafraîchissement forcé du token...')
    return await refreshAccessToken()
  }, [refreshAccessToken])

  // Value mémoïsée : sans useMemo, un nouvel objet à chaque render du provider
  // re-rend les 11 consommateurs de useAuth() en cascade (ex. chaque event SSE
  // qui touche un setState). Tous les champs fonction sont des useCallback
  // stables ; la liste de deps est EXHAUSTIVE — une dep oubliée figerait l'UI
  // sur un state périmé.
  const value = useMemo(() => ({
    user,
    token,
    isAuthenticated: !!user,
    // Boot en cours : restauration silencieuse ou vérification SSO —
    // les pages affichent un état « Connexion au Hub... » au lieu du
    // flash de l'écran de connexion.
    restoring,
    ssoChecking,
    // État « reconnexion » : true pendant le backoff du refresh (Hub
    // injoignable). Les apps peuvent afficher un bandeau via useAuth() —
    // la session n'est PAS perdue.
    reconnecting,
    login,
    logout,
    authFetch,
    // File de rejeu des requêtes en vol pendant l'indisponibilité réseau
    // (contrat 2.52.0) : mettre une requête en attente + signal de retour.
    replayAfterReconnect,
    notifyReconnected,
    getAppRole,
    hasMinRole,
    refreshAccessToken: forceRefreshToken,
    renewFromHub,
    // Messages
    unreadMessages,
    unreadCount,
    markMessageRead,
    markAllMessagesRead,
    // Bandeau messages actifs
    activeMessages,
    dismissMessage,
    dismissAllMessages,
  }), [
    user,
    token,
    restoring,
    ssoChecking,
    reconnecting,
    login,
    logout,
    authFetch,
    replayAfterReconnect,
    notifyReconnected,
    getAppRole,
    hasMinRole,
    forceRefreshToken,
    renewFromHub,
    unreadMessages,
    unreadCount,
    markMessageRead,
    markAllMessagesRead,
    activeMessages,
    dismissMessage,
    dismissAllMessages,
  ])

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const context = useContext(AuthContext)
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider')
  }
  return context
}
