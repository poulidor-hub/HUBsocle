// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

// Harnais des tests du contrat de session (frontend/tests/session).
//
// Exécute le VRAI `AuthContext.jsx` et les VRAIS hooks du socle (bundle
// socle.mjs, runtime mini-react.js) contre un monde simulé : horloge virtuelle
// (timers + Date.now), localStorage/sessionStorage, window, EventSource, fetch.
// Un monde = un scénario : `const w = await world({ refresh: netDead })`.
//
// Limite assumée : le runtime est une réduction de React (cf. mini-react.js).
// Les assertions portent sur des effets observables (requêtes émises et leur
// cadence, tokens stockés, navigations, valeur rendue par le provider), pas sur
// l'ordonnancement interne de React.

import { setTimeout as realSetTimeout, clearTimeout as realClearTimeout } from 'node:timers'
import { inspect } from 'node:util'
import { deepStrictEqual } from 'node:assert/strict'
import { loadSocle } from './socle.mjs'

// ── Réponses et utilitaires de scénario ───────────────────────────────────────

// Réponse fetch simulée (même contrat que Response : ok, status, json, text).
export const resp = (status, data) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => data,
  text: async () => (data === undefined ? '' : JSON.stringify(data)),
})

// Réseau mort : fetch rejette (TypeError, comme un navigateur).
export const netDead = () => Promise.reject(new TypeError('Failed to fetch'))

// Réponse tenue en réserve : le scénario la libère (ou non) quand il le veut.
export const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const b64url = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
// Jeton JWT d'essai (signature bidon : le client décode, il ne valide pas).
export const jwt = (exp, extra = {}) =>
  `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url({ sub: 'u1', exp, apps: { 'mon-app': 'user' }, jti: 'j1', ...extra })}.sig`

export const KEYS = { access: 'hub_token', refresh: 'hub_refresh_token' }

const DEFAULT_CONFIG = {
  loaded: true,
  apiUrl: 'http://app.test',
  hubApiUrl: 'http://hub.test',
  hubFrontendUrl: 'http://hub.test',
  appSlug: 'mon-app',
}

// ── Environnement simulé (posé une fois par processus) ────────────────────────

const realConsole = console
const T0 = Date.now()
let vnow = T0
const timers = new Map()
let tid = 0
let logs = []

// Horloge virtuelle : les timers du code sous test vivent dans une file que le
// scénario avance (advance) ; les timers de l'infrastructure de test restent
// réels (realSetTimeout).
globalThis.setTimeout = (fn, ms = 0, ...args) => {
  const id = ++tid
  const delay = Number(ms) || 0
  timers.set(id, { fn: () => fn(...args), at: vnow + delay, ms: delay })
  return id
}
globalThis.clearTimeout = (id) => {
  timers.delete(id)
}
globalThis.clearInterval = globalThis.clearTimeout
globalThis.setInterval = () => {
  throw new Error('setInterval non attendu dans le code sous test')
}
Date.now = () => vnow

const fmtLog = (a) => a.map((x) => (x instanceof Error ? x.message : typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ')
globalThis.console = {
  log() {},
  info() {},
  debug() {},
  warn: (...a) => logs.push(['warn', fmtLog(a)]),
  error: (...a) => logs.push(['error', fmtLog(a)]),
}

// Globals absents de Node (ou en lecture seule selon la version) : posés par
// defineProperty, réassignables.
const define = (name, value) => Object.defineProperty(globalThis, name, { value, writable: true, configurable: true })

let store = new Map()
let sessionStore = new Map()
// Les objets Storage lisent la Map COURANTE (remplacée à chaque remise à zéro).
const makeStorage = (getMap) => ({
  getItem: (k) => {
    const map = getMap()
    return map.has(k) ? map.get(k) : null
  },
  setItem: (k, v) => {
    getMap().set(k, String(v))
  },
  removeItem: (k) => {
    getMap().delete(k)
  },
  key: (i) => [...getMap().keys()][i] ?? null,
  get length() {
    return getMap().size
  },
})
define('localStorage', makeStorage(() => store))
define('sessionStorage', makeStorage(() => sessionStore))

const listeners = new Map()
const navigations = []
const win = {
  location: { protocol: 'http:', origin: 'http://app.test', pathname: '/', search: '', hostname: 'app.test' },
  history: { replaceState() {} },
  addEventListener(type, fn) {
    if (!listeners.has(type)) listeners.set(type, new Set())
    listeners.get(type).add(fn)
  },
  removeEventListener(type, fn) {
    listeners.get(type)?.delete(fn)
  },
}
// window.location.href = X est la navigation (jamais exécutée ici : on
// enregistre). La lecture renvoie la dernière navigation demandée.
Object.defineProperty(win.location, 'href', {
  get: () => navigations.at(-1) || 'http://app.test/',
  set: (v) => {
    navigations.push(String(v))
  },
  configurable: true,
})
define('window', win)
define('navigator', { locks: undefined })

class EventSourceMock {
  constructor(url) {
    this.url = url
    this.onopen = null
    this.onmessage = null
    this.onerror = null
    this.closed = false
    EventSourceMock.instances.push(this)
  }
  close() {
    this.closed = true
  }
}
EventSourceMock.instances = []
define('EventSource', EventSourceMock)

const fakeQueryClient = () => ({
  invalidateQueries() {},
  cancelQueries: async () => {},
  getQueryData: () => undefined,
  setQueryData() {},
})

// ── Ordonnanceur ──────────────────────────────────────────────────────────────

let M = null
let B = null
let authContext = null
let watchdog = null

// Laisse tourner les micro-tâches et chaînes de promesses en cours (un tour de
// macrotâche réel épuise toutes les promesses déjà résolues), puis applique les
// setState en attente.
async function ticks(n = 4) {
  for (let i = 0; i < n; i++) {
    await new Promise((r) => realSetTimeout(r, 0))
    M?.settle()
  }
}

// Avance l'horloge virtuelle de `ms` : chaque timer échue s'exécute à sa date,
// suivi de quelques tours de promesses (les chaînes async du code sous test
// progressent entre deux timers, comme dans un navigateur).
export async function advance(ms) {
  const target = vnow + ms
  for (let guard = 0; guard < 20000; guard++) {
    let next = null
    for (const [id, t] of timers) {
      if (t.at <= target && (!next || t.at < next.t.at || (t.at === next.t.at && id < next.id))) next = { id, t }
    }
    if (!next) break
    timers.delete(next.id)
    vnow = Math.max(vnow, next.t.at)
    try {
      next.t.fn()
    } catch (e) {
      logs.push(['throw', e.message])
    }
    await ticks(3)
  }
  vnow = target
  await ticks(2)
}

// Remise à zéro entre deux scénarios : démonte ce qui reste monté (cleanups
// des effets), épuise les promesses déjà résolues, puis vide horloge, stockage,
// navigations. Une chaîne suspendue sur un timer supprimé ne reprend jamais.
async function reset() {
  if (watchdog) {
    realClearTimeout(watchdog)
    watchdog = null
  }
  if (M) {
    M.unmountAll()
    await ticks(4)
  }
  timers.clear()
  vnow = T0
  logs = []
  store = new Map()
  sessionStore = new Map()
  navigations.length = 0
  listeners.clear()
  EventSourceMock.instances = []
  tid = 0
  define('navigator', { locks: undefined })
}

// ── Monde simulé par scénario ─────────────────────────────────────────────────

const kindOf = (u) =>
  u.endsWith('/api/auth/token/refresh') ? 'refresh'
    : u.includes('/api/auth/apps/') && u.endsWith('/launch') ? 'launch'
      : u.includes('/api/messages/') ? 'messages'
        : u.endsWith('/api/auth/me') ? 'me'
          : u.endsWith('/api/events/stream') ? 'sse'
            : 'app'

// Un monde : handlers par genre d'appel (`refresh`, `launch`, `messages`, `me`,
// `app`) — absent → réponse par défaut « tout va bien » ; `netDead` pour un
// réseau mort, `resp(503, {})` pour une réponse, une fonction `(rec, n) => …`
// pour un scénario fin (n = numéro de l'appel du genre).
export async function world(handlers = {}, { config } = {}) {
  await reset()
  const calls = []
  const count = {}
  const cfg = { ...DEFAULT_CONFIG, ...(config || {}) }
  globalThis.__SESSION_TEST__ = { config: cfg, captures: [], queryClient: fakeQueryClient() }

  globalThis.fetch = async (url, options = {}) => {
    const u = String(url)
    const kind = kindOf(u)
    const n = (count[kind] = (count[kind] || 0) + 1)
    const rec = { url: u, kind, n, method: options.method || 'GET', headers: options.headers || {}, body: options.body, at: vnow - T0 }
    calls.push(rec)
    const h = handlers[kind]
    if (h) return h(rec, n, calls)
    if (kind === 'me') return resp(200, { id: 7 })
    if (kind === 'messages') return resp(200, rec.url.includes('unread-count') ? { count: 0 } : { messages: [] })
    if (kind === 'refresh') return resp(200, { access_token: TOKENS.A1, refresh_token: 'R1' })
    if (kind === 'launch') return resp(200, { access_token: TOKENS.A1, refresh_token: 'RL1' })
    return resp(200, { ok: true })
  }

  const checks = []
  const record = (label, ok, detail) => checks.push({ label, ok, detail })
  const show = (x) => inspect(x, { depth: 6, breakLength: 160 })

  const w = {
    calls,
    config: cfg,
    get logs() {
      return logs
    },
    // ── montages ──
    // Monte AuthProvider sur un localStorage initial ({ access, refresh } en
    // clair : 'VALID', 'EXPIRED', jeton…, null pour absent).
    async mount(tokens = {}) {
      if (tokens.access !== undefined && tokens.access !== null) store.set(KEYS.access, tokens.access)
      if (tokens.refresh !== undefined && tokens.refresh !== null) store.set(KEYS.refresh, tokens.refresh)
      const inst = M.mount(B.AuthProvider, { children: null })
      const sync = () => {
        M.settle()
        authContext._current = inst.tree.props.value
        return inst.tree.props.value
      }
      const api = { inst, v: sync }
      await ticks()
      sync()
      return api
    },
    // Monte un hook du socle (useApiQuery, useApiMutation, useLiveEvents) par
    // dessus le provider : il lit la valeur du provider via le contexte.
    async mountHook(Component, props = {}) {
      const inst = M.mount(Component, props)
      await ticks()
      return { inst }
    },
    // ── temps ──
    ticks: (n) => ticks(n),
    advance,
    // Temps virtuel écoulé depuis le début du scénario (ms).
    nowMs: () => vnow - T0,
    // Jeton d'essai expirant dans `seconds` (selon l'horloge virtuelle).
    tokenIn: (seconds) => jwt(Math.floor(vnow / 1000) + seconds),
    // ── lectures ──
    callsOf: (kind) => calls.filter((c) => c.kind === kind),
    // [access, refresh] stockés (null si absent).
    tokens: () => [store.get(KEYS.access) ?? null, store.get(KEYS.refresh) ?? null],
    // Dernière navigation demandée (null si aucune) ; `all` pour la liste.
    nav: () => navigations.at(-1) ?? null,
    navigations: () => [...navigations],
    sources: (filter) => EventSourceMock.instances.filter((s) => (filter ? s.url.includes(filter) : true)),
    // ── actions « autre onglet » ──
    // Écrit le localStorage partagé SANS prévenir cet onglet (ce que voit
    // l'onglet qui écrit).
    setStored: (key, value) => {
      if (value === null || value === undefined) store.delete(key)
      else store.set(key, value)
    },
    // Écrit le sessionStorage de cet onglet (ex. : drapeau anti-boucle SSO).
    setSession: (key, value) => {
      sessionStore.set(key, String(value))
    },
    // Événement `storage` tel que le reçoit cet onglet quand un autre onglet
    // écrit (newValue null = suppression).
    emitStorage: (key, newValue) => {
      for (const fn of listeners.get('storage') ?? []) fn({ key, newValue })
    },
    // Verrou inter-onglets (secure context : HTTPS / localhost).
    setLocks(locks) {
      define('navigator', { locks })
    },
    // ── assertions ──
    // Contrôles accumulés : `done()` échoue en listant TOUS les contrôles en
    // échec du scénario (et seulement ceux-là en détail).
    check(label, actual, expected) {
      let ok = true
      try {
        deepStrictEqual(actual, expected)
      } catch {
        ok = false
      }
      record(label, ok, ok ? show(actual) : `obtenu ${show(actual)} — attendu ${show(expected)}`)
      return ok
    },
    checkMatch(label, actual, regexp) {
      const ok = typeof actual === 'string' && regexp.test(actual)
      record(label, ok, ok ? actual : `obtenu ${show(actual)} — attendu /${regexp.source}/`)
      return ok
    },
    checkNotMatch(label, actual, regexp) {
      const ok = typeof actual !== 'string' || !regexp.test(actual)
      record(label, ok, ok ? String(actual) : `obtenu ${show(actual)} — ne doit pas contenir /${regexp.source}/`)
      return ok
    },
    done() {
      if (watchdog) {
        realClearTimeout(watchdog)
        watchdog = null
      }
      const failed = checks.filter((c) => !c.ok)
      if (checks.length === 0) throw new Error('scénario sans aucun contrôle')
      if (failed.length > 0) {
        const lines = checks.map((c) => `    ${c.ok ? 'ok  ' : 'KO  '} ${c.label}${c.ok ? '' : '  → ' + c.detail}`)
        if (logs.length > 0) lines.push('    journal du code sous test :', ...logs.slice(-12).map((l) => `      [${l[0]}] ${l[1]}`))
        throw new Error(`${failed.length}/${checks.length} contrôle(s) en échec :\n${lines.join('\n')}`)
      }
    },
  }

  // Garde-fou : un scénario qui pend ne doit pas passer pour un succès.
  watchdog = realSetTimeout(() => {
    realConsole.error(`DÉLAI DÉPASSÉ (30 s réelles) — scénario : ${checks.map((c) => (c.ok ? 'ok ' : 'KO ') + c.label).join(' | ') || 'avant tout contrôle'}`)
    process.exit(3)
  }, 30000)

  return w
}

// ── Démarrage (une fois par processus de test) ────────────────────────────────

export const TOKENS = {}

export async function setup() {
  const now = Math.floor(T0 / 1000)
  TOKENS.VALID = jwt(now + 3600)
  TOKENS.EXPIRED = jwt(now - 60)
  TOKENS.A1 = jwt(now + 7200)
  B = await loadSocle()
  M = B.miniReact
  const contexts = M.contexts.filter((c) => c._isCtx)
  if (contexts.length !== 1) throw new Error(`attendu 1 contexte (AuthContext), obtenu ${contexts.length}`)
  authContext = contexts[0]
  return { world, ticks, advance, resp, netDead, deferred, jwt, KEYS, TOKENS, socle: B, react: M }
}
