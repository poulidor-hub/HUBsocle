// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

// Contrat de session résiliente — cycle de rafraîchissement (refreshAccessToken).
// Un échec RÉSEAU ne déconnecte jamais ; seuls un 401/403 EXPLICITES de
// POST /api/auth/token/refresh déconnectent. Référence : skill
// `resilient-session`. Scénarios S1–S5 repris du harnais d'audit de la 2.52.0.

import { test } from 'node:test'
import { setup, resp, netDead, KEYS } from './harness.mjs'

const { world, TOKENS } = await setup()
const LIVE = () => ({ access: TOKENS.VALID, refresh: 'R0' })
const LOGOUT_URL = 'http://hub.test?action=logout&callback=http%3A%2F%2Fapp.test%2F'

test('S1 — refresh en réseau mort : 7 essais avec backoff 1-2-4-8-15-30 s, tokens conservés, aucune redirection', async () => {
  const w = await world({ refresh: netDead })
  const { v } = await w.mount(LIVE())
  const cycle = v().refreshAccessToken()
  await w.ticks()
  w.check('1er essai émis immédiatement', w.callsOf('refresh').length, 1)
  w.check('reconnecting === true PENDANT le backoff', v().reconnecting, true)
  w.check('tokens conservés pendant le backoff', w.tokens(), [TOKENS.VALID, 'R0'])
  await w.advance(60000)
  w.check('cycle résolu à false', await cycle, false)
  const times = w.callsOf('refresh').map((c) => c.at)
  w.check('7 essais, cadence 0/1/3/7/15/30/60 s', times, [0, 1000, 3000, 7000, 15000, 30000, 60000])
  w.check('reconnecting === false APRÈS épuisement', v().reconnecting, false)
  w.check('tokens toujours présents après épuisement', w.tokens(), [TOKENS.VALID, 'R0'])
  w.check('aucune navigation (pas de logout)', w.nav(), null)
  w.check('isAuthenticated toujours true', v().isAuthenticated, true)
  w.done()
})

test('S2 — refresh 502, 503, 502 puis 200 : transitoire, retry, puis token renouvelé', async () => {
  const w = await world({
    refresh: (rec, n) => (n <= 3 ? resp(n === 2 ? 503 : 502, { detail: 'bad gateway' }) : resp(200, { access_token: TOKENS.A1, refresh_token: 'R1' })),
  })
  const { v } = await w.mount(LIVE())
  const cycle = v().refreshAccessToken()
  await w.ticks()
  w.check('reconnecting levé après le 1er 5xx', v().reconnecting, true)
  await w.advance(3000)
  w.check('toujours en backoff à 3 s : 3 essais (0, 1, 3 s), cycle non résolu', w.callsOf('refresh').length, 3)
  await w.advance(4000)
  w.check('cycle résolu à true', await cycle, true)
  w.check('4 appels de refresh', w.callsOf('refresh').length, 4)
  w.check('tokens renouvelés en localStorage', w.tokens(), [TOKENS.A1, 'R1'])
  w.check('reconnecting redescendu', v().reconnecting, false)
  w.check('aucune navigation', w.nav(), null)
  w.done()
})

for (const status of [401, 403]) {
  test(`S3 — refresh ${status} explicite : purge + déconnexion (une seule requête)`, async () => {
    const w = await world({ refresh: () => resp(status, { detail: 'Refresh token invalide ou expiré' }) })
    const { v } = await w.mount(LIVE())
    w.check('cycle résolu à false', await v().refreshAccessToken(), false)
    w.check('1 seul appel de refresh', w.callsOf('refresh').length, 1)
    w.check('tokens purgés', w.tokens(), [null, null])
    w.check('redirection logout vers le Hub', w.nav(), LOGOUT_URL)
    w.check('session non authentifiée', v().isAuthenticated, false)
    w.check('reconnecting === false', v().reconnecting, false)
    w.done()
  })
}

test('S5 — single-flight : deux appelants concurrents partagent le même cycle (7 requêtes, pas 14)', async () => {
  const w = await world({ refresh: netDead })
  const { v } = await w.mount(LIVE())
  const p1 = v().refreshAccessToken()
  const p2 = v().refreshAccessToken()
  await w.ticks()
  w.check('un seul cycle ouvert pour deux appelants (1 requête à l\'instant t)', w.callsOf('refresh').length, 1)
  await w.advance(60000)
  w.check('les deux résolvent false', [await p1, await p2], [false, false])
  w.check('7 requêtes de refresh au total', w.callsOf('refresh').length, 7)
  w.check('refresh token conservé', w.tokens()[1], 'R0')
  w.done()
})

test('S5b — secure context (navigator.locks) : le verrou inter-onglets est pris à chaque essai, même issue qu\'sans verrou', async () => {
  const w = await world({ refresh: (rec, n) => (n <= 2 ? netDead() : resp(200, { access_token: TOKENS.A1, refresh_token: 'R1' })) })
  const lockCalls = []
  w.setLocks({ request: (name, fn) => { lockCalls.push(name); return fn() } })
  const { v } = await w.mount(LIVE())
  const cycle = v().refreshAccessToken()
  await w.ticks()
  await w.advance(3000)
  w.check('cycle résolu à true au 3e essai', await cycle, true)
  w.check('3 appels de refresh', w.callsOf('refresh').length, 3)
  w.check('verrou « hub-token-refresh » demandé à chaque essai', lockCalls, ['hub-token-refresh', 'hub-token-refresh', 'hub-token-refresh'])
  w.check('tokens renouvelés', w.tokens(), [TOKENS.A1, 'R1'])
  w.check('aucune navigation', w.nav(), null)
  w.done()
})

test('S5c — un autre onglet a rotaté pendant notre backoff : adoption du jeton stocké, pas de 2e requête', async () => {
  const w = await world({ refresh: (rec, n) => (n === 1 ? resp(503, {}) : resp(200, { access_token: 'DOIT_NE_PAS_SERVIR', refresh_token: 'X' })) })
  const { v } = await w.mount(LIVE())
  const cycle = v().refreshAccessToken()
  await w.ticks()
  w.check('en backoff après le 503', v().reconnecting, true)
  // Onglet B : rotation réussie pendant le backoff de A (écriture + événement storage)
  w.setStored(KEYS.access, TOKENS.A1)
  w.setStored(KEYS.refresh, 'R1')
  w.emitStorage(KEYS.access, TOKENS.A1)
  await w.advance(1000)
  w.check('cycle résolu à true par adoption', await cycle, true)
  w.check('un seul appel de refresh (aucune tentative avec un jeton déjà rotaté)', w.callsOf('refresh').length, 1)
  w.check('jeton de l\'autre onglet adopté par le provider', v().token, TOKENS.A1)
  w.check('refresh token rotaté conservé', w.tokens(), [TOKENS.A1, 'R1'])
  w.check('reconnecting redescendu', v().reconnecting, false)
  w.check('aucune navigation', w.nav(), null)
  w.done()
})

test('S5d — 401 alors qu\'un autre onglet vient de rotater : adoption, aucune purge', async () => {
  const w = await world({
    refresh: () => {
      // L'autre onglet a gagné la course : ses jetons sont déjà stockés
      w.setStored(KEYS.access, TOKENS.A1)
      w.setStored(KEYS.refresh, 'R1')
      return resp(401, { detail: 'Refresh token invalide ou expiré' })
    },
  })
  const { v } = await w.mount(LIVE())
  w.check('cycle résolu à true', await v().refreshAccessToken(), true)
  w.check('jetons de l\'autre onglet adoptés, rien purgé', w.tokens(), [TOKENS.A1, 'R1'])
  w.check('isAuthenticated true', v().isAuthenticated, true)
  w.check('aucune navigation', w.nav(), null)
  w.done()
})

test('S9b — logout dans le MÊME onglet pendant le backoff : état reconnexion abaissé, cycle arrêté au réveil', async () => {
  const w = await world({ refresh: netDead })
  const { v } = await w.mount(LIVE())
  const cycle = v().refreshAccessToken()
  await w.ticks()
  w.check('reconnecting levé en backoff', v().reconnecting, true)
  v().logout()
  await w.ticks()
  w.check('logout → reconnecting === false', v().reconnecting, false)
  w.check('tokens purgés', w.tokens(), [null, null])
  w.check('redirection logout', w.nav(), LOGOUT_URL)
  await w.advance(60000)
  w.check('cycle arrêté au réveil (false)', await cycle, false)
  w.check('aucune requête de refresh après le logout', w.callsOf('refresh').length, 1)
  w.check('reconnecting toujours false', v().reconnecting, false)
  w.done()
})

test('M1 — multi-onglets : déconnexion dans un AUTRE onglet pendant le backoff → le bandeau « reconnexion » retombe', async () => {
  const w = await world({ refresh: netDead })
  const { v } = await w.mount(LIVE())
  const cycle = v().refreshAccessToken()
  await w.ticks()
  w.check('onglet A en backoff : reconnecting === true', v().reconnecting, true)
  // Onglet B : déconnexion → localStorage partagé purgé ; A reçoit les
  // événements storage (newValue null, ignorés par sa synchro de jeton).
  w.setStored(KEYS.access, null)
  w.setStored(KEYS.refresh, null)
  w.emitStorage(KEYS.access, null)
  w.emitStorage(KEYS.refresh, null)
  await w.advance(1000)
  w.check('cycle de A arrêté au réveil : plus de refresh token', await cycle, false)
  w.check('aucune requête de refresh après la purge', w.callsOf('refresh').length, 1)
  w.check('reconnecting === false après la sortie de cycle (bandeau abaissé)', v().reconnecting, false)
  w.check('aucune navigation dans A', w.nav(), null)
  w.done()
})
