// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

// Contrat de session résiliente — file de rejeu et hooks.
// Les requêtes en vol pendant une indisponibilité réseau sont mises en attente
// puis rejouées UNE fois à la reconnexion (retour d'un flux SSE ou refresh
// réussi), rejetées au-delà de 2 min ou sur déconnexion explicite. Un 401 d'une
// requête applicative attend le cycle de refresh partagé puis rejoue au jeton
// frais. Scénarios S6–S9 et S12 repris du harnais d'audit de la 2.52.0.

import { test } from 'node:test'
import { setup, resp, netDead } from './harness.mjs'

const { world, socle: B, TOKENS } = await setup()
const LIVE = () => ({ access: TOKENS.VALID, refresh: 'R0' })

test('S6 — authFetch : 401 → refresh 502 puis 200 → requête rejouée avec le jeton frais', async () => {
  const w = await world({
    refresh: (rec, n) => (n === 1 ? resp(502, {}) : resp(200, { access_token: TOKENS.A1, refresh_token: 'R1' })),
    app: (rec, n) => (n === 1 ? resp(401, { detail: 'Token expiré' }) : resp(200, { ok: true })),
  })
  const { v } = await w.mount(LIVE())
  const pending = v().authFetch('/api/items')
  await w.ticks()
  await w.advance(1000)
  const res = await pending
  const app = w.callsOf('app')
  w.check('requête rejouée (2 appels /api/items)', app.map((c) => c.url), ['http://app.test/api/items', 'http://app.test/api/items'])
  w.check('rejeu avec Authorization: Bearer <nouveau jeton>', app[1]?.headers.Authorization, `Bearer ${TOKENS.A1}`)
  w.check('réponse finale 200', res.status, 200)
  w.check('aucune navigation', w.nav(), null)
  w.done()
})

test('S6b — authFetch : 401 alors que le Hub est en réseau mort : aucune déconnexion, la réponse 401 est rendue', async () => {
  const w = await world({ refresh: netDead, app: () => resp(401, { detail: 'Token expiré' }) })
  const { v } = await w.mount(LIVE())
  const pending = v().authFetch('/api/items')
  await w.ticks()
  await w.advance(60000)
  w.check('réponse 401 rendue à l\'appelant', (await pending).status, 401)
  w.check('tokens conservés', w.tokens(), [TOKENS.VALID, 'R0'])
  w.check('aucune navigation', w.nav(), null)
  w.check('isAuthenticated true', v().isAuthenticated, true)
  w.done()
})

for (const [label, trigger] of [
  ['notifyReconnected()', (w, v) => v().notifyReconnected()],
  ['onopen du flux SSE interne (useLiveEvents)', (w) => { w.sources('app.test/api/events/stream').at(-1).onopen() }],
  ['onopen du flux SSE Hub (AuthContext)', (w) => { w.sources('hub.test/api/events/stream').at(-1).onopen() }],
]) {
  test(`S7 — authFetch en réseau mort : mise en file puis rejeu unique — déclencheur ${label}`, async () => {
    const w = await world({ app: (rec, n) => (n === 1 ? netDead() : resp(200, { ok: true })) })
    const { v } = await w.mount(LIVE())
    await w.mountHook(B.useLiveEvents, {})
    const pending = v().authFetch('/api/items').then((x) => x, (e) => e)
    await w.ticks()
    w.check('1 seul appel avant la reconnexion (en attente)', w.callsOf('app').length, 1)
    trigger(w, v)
    await w.ticks()
    const res = await pending
    w.check('rejeu exactement une fois (2 appels au total)', w.callsOf('app').length, 2)
    w.check('promesse résolue par la réponse rejouée', res.status, 200)
    w.done()
  })
}

test('S8 — requête en file sans retour : rejetée au délai borné de 120 s, pas avant', async () => {
  const w = await world({ app: netDead })
  const { v } = await w.mount(LIVE())
  let outcome = 'non résolue'
  let rejectedAt = null
  v().authFetch('/api/x').then(
    () => { outcome = 'résolue' },
    (e) => { outcome = e; rejectedAt = w.nowMs() },
  )
  await w.ticks()
  await w.advance(119000)
  w.check('toujours en attente à 119 s', outcome, 'non résolue')
  await w.advance(1000)
  w.check('rejetée à 120 s', rejectedAt, 120000)
  w.check('message : « Hub injoignable — requête abandonnée après attente de reconnexion »',
    outcome instanceof Error ? outcome.message : String(outcome),
    'Hub injoignable — requête abandonnée après attente de reconnexion')
  w.check('tokens conservés (la requête est abandonnée, pas la session)', w.tokens()[1], 'R0')
  w.check('aucune navigation', w.nav(), null)
  w.done()
})

test('S9 — logout pendant l\'indisponibilité : les requêtes en file sont rejetées (aucun rejeu après déconnexion)', async () => {
  const w = await world({ app: netDead })
  const { v } = await w.mount(LIVE())
  let outcome = 'non résolue'
  v().authFetch('/api/x').then(
    () => { outcome = 'résolue' },
    (e) => { outcome = e },
  )
  await w.ticks()
  v().logout()
  await w.ticks()
  w.check('rejetée : « Session terminée — requête abandonnée »',
    outcome instanceof Error ? outcome.message : String(outcome),
    'Session terminée — requête abandonnée')
  w.check('tokens purgés', w.tokens(), [null, null])
  // Le retour du réseau ne rejoue rien après une déconnexion.
  await w.advance(120000)
  w.check('aucun rejeu après déconnexion (1 seul appel /api/x)', w.callsOf('app').length, 1)
  w.done()
})

test('S12 — useApiQuery : fetch en réseau mort mis en file puis rejoué une fois à la reconnexion', async () => {
  const w = await world({ app: (rec, n) => (n === 1 ? netDead() : resp(200, { items: [] })) })
  const { v } = await w.mount(LIVE())
  await w.mountHook(B.useApiQuery, { queryKey: ['items'], endpoint: '/api/items' })
  const cap = globalThis.__SESSION_TEST__.captures.at(-1)
  w.check('useQuery a reçu queryFn + enabled', [cap.kind, typeof cap.options.queryFn, cap.options.enabled], ['query', 'function', true])
  const pending = cap.options.queryFn()
  await w.ticks()
  w.check('en attente (1 appel)', w.callsOf('app').length, 1)
  w.check('reconnecting NON levé par la seule mise en file (limite connue : pas de signal UI hors cycle de refresh)', v().reconnecting, false)
  v().notifyReconnected()
  await w.ticks()
  w.check('rejeu une fois (2 appels) et données rendues', [w.callsOf('app').length, await pending], [2, { items: [] }])
  w.done()
})

test('S12a — useApiQuery : 401 → cycle de refresh → rejeu avec le jeton frais', async () => {
  const w = await world({
    refresh: () => resp(200, { access_token: TOKENS.A1, refresh_token: 'R1' }),
    app: (rec, n) => (n === 1 ? resp(401, { detail: 'Token expiré' }) : resp(200, { items: [1] })),
  })
  const { v } = await w.mount(LIVE())
  await w.mountHook(B.useApiQuery, { queryKey: ['items'], endpoint: '/api/items' })
  const data = await globalThis.__SESSION_TEST__.captures.at(-1).options.queryFn()
  const app = w.callsOf('app')
  w.check('2 appels, le second au jeton frais', [app.length, app[1]?.headers.Authorization], [2, `Bearer ${TOKENS.A1}`])
  w.check('données du rejeu rendues', data, { items: [1] })
  w.check('aucune navigation', w.nav(), null)
  w.done()
})

test('S12b — useApiMutation (POST) : fetch en réseau mort mis en file puis REJOUÉ — limite « rejeu ≠ idempotence »', async () => {
  const w = await world({ app: (rec, n) => (n === 1 ? netDead() : resp(200, { id: 1 })) })
  const { v } = await w.mount(LIVE())
  await w.mountHook(B.useApiMutation, { endpoint: '/api/items', method: 'POST' })
  const cap = globalThis.__SESSION_TEST__.captures.at(-1)
  w.check('useMutation a reçu mutationFn', [cap.kind, typeof cap.options.mutationFn], ['mutation', 'function'])
  const pending = cap.options.mutationFn({ nom: 'x' })
  await w.ticks()
  v().notifyReconnected()
  await w.ticks()
  const data = await pending
  const posts = w.callsOf('app')
  w.check('POST envoyé 2 fois (initial + rejeu), corps identique',
    posts.map((c) => `${c.method} ${c.body}`),
    ['POST {"nom":"x"}', 'POST {"nom":"x"}'])
  w.check('données du rejeu rendues', data, { id: 1 })
  w.done()
})
