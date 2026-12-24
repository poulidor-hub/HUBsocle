// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

// Contrat de session résiliente — lancement HUB (renewFromHub) et expiration du
// jeton d'accès au chargement (onglet restauré, F5 après suspension).
//
// Règles vérifiées :
//   - un refus du LANCEMENT n'est jamais une déconnexion de session : 401 →
//     `false`, jetons intacts, aucune navigation (tant qu'un refresh token
//     existe, seul le cycle de refresh tranche) ; 403 (app désactivée, accès
//     refusé) → retour au Hub SANS `action=logout` ;
//   - à l'expiration, le renouvellement passe par le refresh token (rotation) ;
//     le lancement n'est plus qu'un dernier recours, sans aucun refresh token ;
//   - sans refresh token, un jeton expiré au chargement suit exactement le
//     chemin d'un boot sans jetons : auto-SSO du boot (redirection `?callback=`
//     si le Hub est joignable, jamais `action=logout`), écran de connexion sinon ;
//   - dans un onglet déjà ouvert sans refresh token, le renouvellement
//     proactif à T−120 s passe par le lancement HUB (le jeton d'accès est
//     encore valide) : 200 → jetons complets, 403 → retour au Hub, 401 →
//     auto-SSO, réseau / 5xx → rattrapage inchangé ;
//   - le rattrapage 30 s ne déconnecte jamais tant que le refresh est accepté,
//     et n'est pas armé par un effet déjà nettoyé.
// Scénarios S10–S11 repris du harnais d'audit de la 2.52.0 (attentes corrigées
// pour S10c et S11b).

import { test } from 'node:test'
import { setup, resp, netDead, deferred, KEYS } from './harness.mjs'

const { world, TOKENS } = await setup()
const LIVE = () => ({ access: TOKENS.VALID, refresh: 'R0' })
const EXPIRED_WITH_REFRESH = () => ({ access: TOKENS.EXPIRED, refresh: 'R0' })
const EXPIRED_WITHOUT_REFRESH = () => ({ access: TOKENS.EXPIRED, refresh: null })
const HUB = 'http://hub.test'
const LOGOUT_URL = `${HUB}?action=logout&callback=http%3A%2F%2Fapp.test%2F`
const LOGIN_URL = `${HUB}?callback=http%3A%2F%2Fapp.test%2F`

// ── renewFromHub ──────────────────────────────────────────────────────────────

test('S10a — renewFromHub en réseau mort : false, jetons conservés, aucune navigation', async () => {
  const w = await world({ launch: netDead })
  const { v } = await w.mount(LIVE())
  w.check('résolu à false', await v().renewFromHub(), false)
  w.check('jetons conservés', w.tokens(), [TOKENS.VALID, 'R0'])
  w.check('aucune navigation', w.nav(), null)
  w.check('isAuthenticated true', v().isAuthenticated, true)
  w.done()
})

test('S10b — renewFromHub sur 503 : false, jetons conservés, aucune navigation', async () => {
  const w = await world({ launch: () => resp(503, {}) })
  const { v } = await w.mount(LIVE())
  w.check('résolu à false', await v().renewFromHub(), false)
  w.check('jetons conservés', w.tokens(), [TOKENS.VALID, 'R0'])
  w.check('aucune navigation', w.nav(), null)
  w.done()
})

test('S10 — renewFromHub sur 200 : nouveau jeton d\'accès + refresh token dédié stockés', async () => {
  const w = await world()
  const { v } = await w.mount(LIVE())
  w.check('résolu à true', await v().renewFromHub(), true)
  w.check('1 appel de lancement avec le jeton courant', w.callsOf('launch').map((c) => [c.method, c.url, c.headers.Authorization]),
    [['POST', 'http://hub.test/api/auth/apps/mon-app/launch', `Bearer ${TOKENS.VALID}`]])
  w.check('jetons renouvelés', w.tokens(), [TOKENS.A1, 'RL1'])
  w.check('aucune navigation', w.nav(), null)
  w.done()
})

test('S10c — renewFromHub sur 401 « Token expiré » : false SANS déconnexion (seul le cycle de refresh tranche)', async () => {
  const w = await world({ launch: () => resp(401, { detail: 'Token expiré' }) })
  const { v } = await w.mount(LIVE())
  w.check('résolu à false', await v().renewFromHub(), false)
  w.check('jetons conservés (aucune purge)', w.tokens(), [TOKENS.VALID, 'R0'])
  w.check('aucune navigation — ni logout, ni retour au Hub', w.navigations(), [])
  w.check('isAuthenticated true', v().isAuthenticated, true)
  w.done()
})

test('S10c — renewFromHub sur 401 « Token expiré » sans refresh token : false, jetons conservés, aucune navigation', async () => {
  const w = await world({ launch: () => resp(401, { detail: 'Token expiré' }) })
  const { v } = await w.mount({ access: TOKENS.VALID, refresh: null })
  w.check('résolu à false', await v().renewFromHub(), false)
  w.check('jeton d\'accès conservé', w.tokens(), [TOKENS.VALID, null])
  w.check('aucune navigation', w.navigations(), [])
  w.done()
})

for (const detail of ['Application désactivée', 'Accès refusé à l\'application mon-app', 'Utilisateur désactivé']) {
  test(`S10c — renewFromHub sur 403 « ${detail} » : retour au Hub SANS action=logout, session non révoquée`, async () => {
    const w = await world({ launch: () => resp(403, { detail }) })
    const { v } = await w.mount(LIVE())
    w.check('résolu à false', await v().renewFromHub(), false)
    w.check('exactement une navigation : la racine du Hub (dashboard)', w.navigations(), [HUB])
    w.check('jamais `action=logout`', /action=logout/.test(w.nav() ?? ''), false)
    w.check('jetons locaux intacts (pas une déconnexion : l\'utilisateur reste connecté au Hub)', w.tokens(), [TOKENS.VALID, 'R0'])
    w.check('le provider n\'a pas été purgé', v().isAuthenticated, true)
    w.done()
  })
}

// ── expiration du jeton d'accès au chargement ─────────────────────────────────

test('S11b — chargement avec jeton expiré + refresh token VALIDE : renouvellement par le refresh, AUCUN logout', async () => {
  // Le lancement répond 401 à un jeton expiré (verify_token du Hub) : il ne doit
  // plus être sollicité tant qu'un refresh token existe.
  const w = await world({
    launch: (rec) => resp(rec.headers.Authorization === `Bearer ${TOKENS.EXPIRED}` ? 401 : 200, { detail: 'Token expiré' }),
    refresh: () => resp(200, { access_token: TOKENS.A1, refresh_token: 'R1' }),
  })
  const { v } = await w.mount(EXPIRED_WITH_REFRESH())
  await w.advance(45000)
  const refresh = w.callsOf('refresh')
  w.check('1 seul appel de refresh, portant le refresh token stocké', refresh.map((c) => c.body), ['{"refresh_token":"R0"}'])
  w.check('aucun appel de lancement (le jeton expiré y vaudrait 401)', w.callsOf('launch').length, 0)
  w.check('AUCUNE navigation — le logout automatique a disparu', w.navigations(), [])
  w.check('jetons renouvelés', w.tokens(), [TOKENS.A1, 'R1'])
  w.check('session restaurée', [v().isAuthenticated, v().restoring, v().reconnecting], [true, false, false])
  w.done()
})

test('S11b — chargement avec jeton expiré + refresh token RÉVOQUÉ (401 du refresh) : purge silencieuse, pas de redirection logout', async () => {
  const w = await world({
    launch: () => resp(401, { detail: 'Token expiré' }),
    refresh: () => resp(401, { detail: 'Refresh token invalide ou expiré' }),
    // health/detailed : Hub non joignable pour l'auto-SSO → écran de connexion.
  })
  const { v } = await w.mount(EXPIRED_WITH_REFRESH())
  await w.ticks()
  w.check('jetons purgés (seul un 401/403 explicite du refresh déconnecte)', w.tokens(), [null, null])
  w.check('aucune redirection `action=logout` (purge silencieuse du boot)', w.navigations(), [])
  w.check('aucun appel de lancement', w.callsOf('launch').length, 0)
  w.check('session non authentifiée, écran de connexion', [v().isAuthenticated, v().restoring, v().ssoChecking], [false, false, false])
  w.done()
})

test('S11b — jeton expiré + refresh token révoqué, Hub joignable : purge silencieuse puis auto-SSO (callback, jamais logout)', async () => {
  const w = await world({
    launch: () => resp(401, { detail: 'Token expiré' }),
    refresh: () => resp(401, { detail: 'Refresh token invalide ou expiré' }),
    app: () => resp(200, { hub: { can_authenticate: true, connected: true } }),
  })
  const { v } = await w.mount(EXPIRED_WITH_REFRESH())
  await w.ticks()
  w.check('jetons purgés', w.tokens(), [null, null])
  w.check('redirection SSO vers le Hub (sans action=logout)', w.navigations(), [LOGIN_URL])
  w.check('session non authentifiée', v().isAuthenticated, false)
  w.done()
})

test('S11a — chargement avec jeton expiré + refresh token, Hub en redémarrage : aucune déconnexion', async () => {
  const w = await world({ launch: netDead, refresh: netDead })
  const { v } = await w.mount(EXPIRED_WITH_REFRESH())
  await w.advance(90000)
  w.check('aucune navigation', w.navigations(), [])
  w.check('refresh token conservé', w.tokens()[1], 'R0')
  w.check('des cycles de refresh ont bien été tentés', w.callsOf('refresh').length > 7, true)
  w.done()
})

test('S11c — expiration SANS aucun refresh token : dernier recours = lancement HUB, renouvellement silencieux', async () => {
  const w = await world()
  const { v } = await w.mount(EXPIRED_WITHOUT_REFRESH())
  await w.advance(45000)
  w.check('1 seul appel de lancement (pas de rattrapage après succès)', w.callsOf('launch').length, 1)
  w.check('jetons renouvelés', w.tokens(), [TOKENS.A1, 'RL1'])
  w.check('session restaurée, aucune navigation', [v().isAuthenticated, w.navigations()], [true, []])
  w.done()
})

test('S11d — expiration sans refresh token, lancement indisponible : jetons conservés, un seul rattrapage à 30 s, aucune boucle', async () => {
  const w = await world({ launch: netDead })
  const { v } = await w.mount(EXPIRED_WITHOUT_REFRESH())
  await w.advance(45000)
  w.check('appel initial + UN rattrapage à 30 s (jamais de boucle)', w.callsOf('launch').map((c) => c.at), [0, 30000])
  w.check('jetons conservés', w.tokens(), [TOKENS.EXPIRED, null])
  w.check('aucune navigation', w.navigations(), [])
  await w.advance(120000)
  w.check('toujours 2 appels après 165 s', w.callsOf('launch').length, 2)
  w.done()
})

test('S11e — expiration sans refresh token, lancement refusé (403) : retour au Hub sans action=logout', async () => {
  const w = await world({ launch: () => resp(403, { detail: 'Application désactivée' }) })
  await w.mount(EXPIRED_WITHOUT_REFRESH())
  await w.ticks()
  w.check('retour au Hub, sans action=logout', w.navigations(), [HUB])
  w.check('1 seul appel de lancement', w.callsOf('launch').length, 1)
  w.done()
})

test('S11f — chargement sans refresh token, jeton expiré, lancement 401, Hub joignable : auto-SSO du boot (callback), jamais action=logout', async () => {
  // Le lancement répond 401 au jeton expiré : il n'en découle aucune navigation.
  // L'auto-SSO vient du boot, exactement comme sans aucun jeton.
  const w = await world({
    launch: () => resp(401, { detail: 'Token expiré' }),
    app: () => resp(200, { hub: { can_authenticate: true, connected: true } }),
  })
  const { v } = await w.mount(EXPIRED_WITHOUT_REFRESH())
  await w.ticks()
  w.check('sonde health/detailed interrogée par l\'auto-SSO du boot', w.callsOf('app').map((c) => c.url), ['http://app.test/api/health/detailed'])
  w.check('redirection SSO vers le Hub (comme un boot sans jetons)', w.navigations(), [LOGIN_URL])
  w.check('jamais action=logout', /action=logout/.test(w.nav() ?? ''), false)
  w.check('session non authentifiée, redirection en cours', [v().isAuthenticated, v().ssoChecking], [false, true])
  await w.advance(35000)
  w.check('toujours une seule navigation : le rattrapage du lancement (401) ne redirige pas', w.navigations(), [LOGIN_URL])
  w.done()
})

test('S11g — chargement sans refresh token, jeton expiré, Hub non joignable selon la sonde : écran de connexion, aucune navigation', async () => {
  const w = await world({ launch: () => resp(401, { detail: 'Token expiré' }) })
  const { v } = await w.mount(EXPIRED_WITHOUT_REFRESH())
  await w.ticks()
  w.check('une seule requête de lancement avant le rattrapage', w.callsOf('launch').length, 1)
  await w.advance(35000)
  w.check('appel initial + rattrapage unique à 30 s (401 : jeton expiré, sans déconnexion)', w.callsOf('launch').map((c) => c.at), [0, 30000])
  w.check('aucune navigation — ni logout, ni SSO vers un Hub déclaré injoignable', w.navigations(), [])
  w.check('jeton d\'accès conservé', w.tokens(), [TOKENS.EXPIRED, null])
  w.check('écran de connexion', [v().isAuthenticated, v().restoring, v().ssoChecking], [false, false, false])
  w.done()
})

// ── renouvellement proactif sans refresh token (onglet déjà ouvert) ───────────
// Miroir du renouvellement proactif à T−120 s des sessions avec refresh token.

const SOON = (w) => w.tokenIn(130) // expire à 130 s → renouvellement proactif à 10 s

test('S14a — sans refresh token, renouvellement proactif à T−120 s par le lancement HUB : jetons complets', async () => {
  const w = await world()
  const access = SOON(w)
  const { v } = await w.mount({ access, refresh: null })
  await w.advance(9000)
  w.check('rien avant l\'échéance (10 s)', w.callsOf('launch').length, 0)
  await w.advance(1000)
  await w.ticks()
  const launch = w.callsOf('launch')
  w.check('1 lancement à T−120 s, portant le jeton d\'accès encore valide',
    [launch.map((c) => c.at), launch[0]?.headers.Authorization], [[10000], `Bearer ${access}`])
  w.check('jetons complets : accès + refresh token dédié', w.tokens(), [TOKENS.A1, 'RL1'])
  w.check('aucun appel de refresh (aucun refresh token à présenter)', w.callsOf('refresh').length, 0)
  w.check('aucune navigation', w.navigations(), [])
  w.check('session toujours authentifiée', v().isAuthenticated, true)
  // Le renouvellement suivant (nouveau jeton, exp +2 h) bascule sur le cycle de refresh.
  await w.advance(7080000)
  w.check('le renouvellement suivant passe par le cycle de refresh (refresh token dédié)',
    w.callsOf('refresh').map((c) => [c.at, c.body]), [[7080000, '{"refresh_token":"RL1"}']])
  w.check('toujours un seul lancement', w.callsOf('launch').length, 1)
  w.done()
})

test('S14b — sans refresh token, lancement proactif refusé (403) : retour au Hub sans action=logout, aucun rattrapage', async () => {
  const w = await world({ launch: () => resp(403, { detail: 'Accès refusé à l\'application mon-app' }) })
  const { v } = await w.mount({ access: SOON(w), refresh: null })
  await w.advance(10000)
  await w.ticks()
  w.check('1 lancement à T−120 s', w.callsOf('launch').map((c) => c.at), [10000])
  w.check('retour à la racine du Hub', w.navigations(), [HUB])
  w.check('jamais action=logout', /action=logout/.test(w.nav() ?? ''), false)
  await w.advance(120000)
  w.check('aucun rattrapage (l\'utilisateur quitte l\'app)', w.callsOf('launch').length, 1)
  w.check('toujours une seule navigation', w.navigations().length, 1)
  w.done()
})

test('S14c — sans refresh token, lancement proactif refusé (401 : jeton déjà mort) : auto-SSO sans sonde, une seule navigation', async () => {
  const w = await world({ launch: () => resp(401, { detail: 'Token expiré' }) })
  const { v } = await w.mount({ access: SOON(w), refresh: null })
  await w.advance(10000)
  await w.ticks()
  w.check('1 lancement à T−120 s', w.callsOf('launch').map((c) => c.at), [10000])
  w.check('redirection SSO vers le Hub (callback), jamais action=logout', w.navigations(), [LOGIN_URL])
  w.check('aucune sonde health/detailed (le Hub vient de répondre)', w.callsOf('app').map((c) => c.url), [])
  w.check('drapeau anti-boucle posé pour cet onglet', sessionStorage.getItem('hub_sso_auto_done') !== null, true)
  await w.advance(120000)
  w.check('aucun rattrapage après l\'auto-SSO', w.callsOf('launch').length, 1)
  w.check('toujours une seule navigation', w.navigations().length, 1)
  w.done()
})

test('S14d — sans refresh token, lancement proactif 401 alors que l\'auto-SSO a déjà été tenté dans cet onglet : aucune navigation', async () => {
  // Garde anti-boucle : après une tentative d'auto-SSO, un retour dans cet
  // onglet (bouton précédent, page restaurée) ne doit pas reboucler vers le Hub.
  // Le drapeau est posé APRÈS le montage : une session établie le retire.
  const w = await world({ launch: () => resp(401, { detail: 'Token expiré' }) })
  const { v } = await w.mount({ access: SOON(w), refresh: null })
  w.setSession('hub_sso_auto_done', '1')
  await w.advance(10000)
  await w.ticks()
  w.check('lancement tenté à T−120 s', w.callsOf('launch').length, 1)
  w.check('garde anti-boucle : aucune navigation', w.navigations(), [])
  w.done()
})

test('S14e — sans refresh token, lancement proactif en réseau mort : rattrapage unique à 30 s, aucune navigation, jeton conservé', async () => {
  const w = await world({ launch: netDead })
  const access = SOON(w)
  const { v } = await w.mount({ access, refresh: null })
  await w.advance(200000)
  w.check('lancement à T−120 s puis UN rattrapage 30 s plus tard, rien d\'autre', w.callsOf('launch').map((c) => c.at), [10000, 40000])
  w.check('aucune navigation', w.navigations(), [])
  w.check('jeton d\'accès conservé', w.tokens(), [access, null])
  w.done()
})

test('S14f — sans refresh token, session terminée dans un autre onglet avant T−120 s : aucun lancement, aucune navigation', async () => {
  const w = await world()
  const { v } = await w.mount({ access: SOON(w), refresh: null })
  w.setStored(KEYS.access, null)
  w.emitStorage(KEYS.access, null)
  await w.advance(200000)
  w.check('aucun lancement (la session a été purgée ailleurs)', w.callsOf('launch').length, 0)
  w.check('aucune navigation', w.navigations(), [])
  w.done()
})

// ── timers de rattrapage ──────────────────────────────────────────────────────

test('M3 — expiration : le jeton change pendant l\'appel de lancement → aucun rattrapage 30 s d\'un effet déjà nettoyé', async () => {
  const held = deferred()
  const w = await world({ launch: () => held.promise })
  await w.mount(EXPIRED_WITHOUT_REFRESH())
  await w.ticks()
  w.check('lancement en cours (réponse tenue)', w.callsOf('launch').length, 1)
  // Un autre onglet apporte un jeton valide : l'effet d'expiration est nettoyé
  // puis rejoué sur le nouveau jeton.
  w.setStored(KEYS.access, TOKENS.A1)
  w.emitStorage(KEYS.access, TOKENS.A1)
  await w.ticks()
  held.resolve(resp(503, {}))
  await w.ticks()
  await w.advance(120000)
  w.check('aucun appel de lancement redondant après le nettoyage de l\'effet', w.callsOf('launch').length, 1)
  w.check('aucune navigation', w.navigations(), [])
  w.done()
})

test('M4 — refresh proactif : le jeton change pendant l\'appel de refresh → aucun rattrapage 30 s d\'un effet déjà nettoyé', async () => {
  // 1er appel tenu, suivants en réseau mort : le cycle en cours fait son
  // backoff complet (7 essais) et s'épuise — c'est SON rattrapage 30 s, armé
  // par l'effet depuis nettoyé, qui ne doit pas partir.
  const held = deferred()
  const w = await world({ refresh: (rec, n) => (n === 1 ? held.promise : netDead()) })
  // Jeton expirant dans 130 s → refresh proactif programmé à 10 s.
  await w.mount({ access: w.tokenIn(130), refresh: 'R0' })
  await w.advance(10000)
  await w.ticks()
  w.check('refresh proactif en cours (réponse tenue)', w.callsOf('refresh').length, 1)
  // Un autre onglet écrit un nouveau jeton d'accès pendant l'appel : l'effet
  // est nettoyé puis reprogrammé sur le nouveau jeton.
  w.setStored(KEYS.access, TOKENS.A1)
  w.emitStorage(KEYS.access, TOKENS.A1)
  await w.ticks()
  held.resolve(resp(503, {}))
  await w.ticks()
  await w.advance(200000)
  w.check('7 appels : le cycle en cours seulement, aucun second cycle depuis l\'effet nettoyé', w.callsOf('refresh').length, 7)
  w.check('aucune navigation', w.navigations(), [])
  w.done()
})

test('S13 — refresh proactif à expiration − 120 s : jeton renouvelé, aucun rattrapage', async () => {
  const w = await world()
  await w.mount({ access: w.tokenIn(130), refresh: 'R0' })
  await w.advance(9000)
  w.check('rien avant l\'échéance (10 s)', w.callsOf('refresh').length, 0)
  await w.advance(1000)
  await w.ticks()
  w.check('1 appel de refresh à 10 s', w.callsOf('refresh').map((c) => c.at), [10000])
  w.check('jetons renouvelés', w.tokens(), [TOKENS.A1, 'R1'])
  await w.advance(60000)
  w.check('aucun rattrapage après succès', w.callsOf('refresh').length, 1)
  w.check('avec un refresh token, le lancement HUB n\'est jamais sollicité', w.callsOf('launch').length, 0)
  w.check('aucune navigation', w.navigations(), [])
  w.done()
})

test('S13b — refresh proactif en réseau mort : backoff complet, UN rattrapage 30 s plus tard, puis plus rien', async () => {
  const w = await world({ refresh: netDead })
  await w.mount({ access: w.tokenIn(130), refresh: 'R0' })
  await w.advance(400000)
  const times = w.callsOf('refresh').map((c) => c.at)
  w.check('2 cycles de 7 essais (14 appels), pas de troisième', times.length, 14)
  w.check('1er cycle : 10 s puis backoff 1-2-4-8-15-30 s', times.slice(0, 7), [10000, 11000, 13000, 17000, 25000, 40000, 70000])
  w.check('rattrapage unique 30 s après l\'épuisement (100 s) puis même backoff',
    times.slice(7), [100000, 101000, 103000, 107000, 115000, 130000, 160000])
  w.check('jetons conservés', w.tokens()[1], 'R0')
  w.check('aucune navigation', w.navigations(), [])
  w.done()
})
