# Temps réel socle — emit_event + SSE interne + useLiveEvents + skills

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Toute app générée par le socle (Python ou Rust) rafraîchit son écran automatiquement quand ses données changent côté serveur : une primitive `emit_event` backend, un endpoint SSE interne `/api/events/stream`, un hook front `useLiveEvents` (mapping événement → invalidation TanStack), et la convention ancrée dans les skills/docs pour ne jamais l'oublier.

**Architecture:** Flux **interne à chaque app** (son backend → son front), indépendant du flux SSE du Hub (notifications `user_message`/permissions via `/hub/`). Diffusion in-process (uvicorn 1 worker → registre d'`asyncio.Queue` côté Python, `tokio::sync::broadcast` côté Rust). Le front applique la convention « toute donnée qui change = 1 `emit_event` + 1 ligne de mapping queryKey + 1 test » : TanStack Query fait le refetch, React re-rend de façon ciblée — pas de patch DOM.

**Tech Stack:** FastAPI + StreamingResponse (Python), axum 0.8 `extract::sse` + broadcast (Rust), TanStack Query v5 (`useQueryClient`), nginx (location SSE-safe), skills `.opencode`.

**Spec:** décision utilisateur du 19/12/2026 (session Jellycode) — auditées par 4 explorations : backend socle (`hub_socle/routes/tests.py:671-714` démo SSE, `app.py:343-354` montage, `entrypoint.sh` 1 worker, `auth.py:798/990`), front socle (`AuthContext.jsx:406-570` cycle SSE, `useApiMutation.js:59` pattern `useQueryClient`, `index.js` exports), Rust (`core.rs:35-103` routers, `app.rs:67-80` create_router, `state.rs:36-54` AppState, axum 0.8.9), skills/docs (14 skills template, `frontend-crud-page`, `verify-feature`, `DATA_FETCHING.md`, `migrate-app-template` F.1, nginx ×4).

## Global Constraints

- Socle `VERSION` : `2.49.0` → `2.50.0` (minor) via `python3 scripts/sync_version.py` — ne JAMAIS éditer `backend/hub_socle/__version.py` à la main.
- Aucune nouvelle dépendance : Python = `asyncio` standard ; Rust = `tokio` (feature `sync` déjà active) + axum 0.8 déjà présent.
- Format SSE interne (identique Python/Rust) : `data: {"type": "<type>", "payload": {...}}\n\n`, événement initial `{"type": "connected"}`, keepalive ping ~30 s (Python : ping manuel ; Rust : `KeepAlive` axum — commentaires `:` ignorés par la spec SSE).
- Auth du flux : header `Authorization: Bearer` (clients/tests) **OU** `?token=` query param (EventSource navigateur, cf. `AuthContext.jsx:442`).
- Diffusion in-process uniquement (1 worker uvicorn, `entrypoint.sh`) — pas de Redis.
- Convention à ancrer : **toute donnée qui change côté serveur = 1 `emit_event` + 1 mapping `useLiveEvents` + 1 test backend.**
- Rust : `make rust-check` (fmt + clippy `-D warnings` + test) vert avant tout commit.
- Isolation git : 1 dépôt touché = 1 worktree via `bash scripts/parc-isolate <branche> "task"` — HUBsocle (fait : worktree courant), HUBapp_TEMPLATE_base et méta-repo POULIDOR (à isoler au début des tasks 4-6). Commits atomiques par tâche.
- Le polling (`refetchInterval`) devient l'exception justifiée (statut connexion), jamais le réflexe.

## Review Focus

1. **Fuite de souscription** : client déconnecté → queue jamais désabonnée → fuite mémoire. → `test_emit_after_unsubscribe` (Task 1) + cleanup `finally` du generator.
2. **Token expiré pendant la reconnexion** : le hook front doit re-lire le token **stocké** (localStorage), jamais celui figé dans la closure — répliquer `AuthContext.jsx:505-547`. → vérifié en Task 8 (lecture du code) et via verify-feature Step F à la propagation.
3. **Buffering nginx** : `location /api/events/` sans `proxy_buffering off` → flux mort côté navigateur. → `nginx -t` (Task 4) + inspection conf.
4. **Événement émis hors requête HTTP** (job de fond, worker) : `emit_event` doit fonctionner depuis n'importe quelle coroutine de la loop. → `test_emit_from_background_task` (Task 1).
5. **Confusion des deux flux** : `/api/events/stream` (interne app) ≠ `/hub/api/events/stream` (Hub). → docs Task 5-6 distinguent explicitement les deux.

---

### Task 1: Backend Python — `emit_event` + endpoint SSE interne

**Files:**
- Create: `backend/hub_socle/events.py`
- Create: `backend/hub_socle/routes/events.py`
- Modify: `backend/hub_socle/app.py` (~l.27 import, ~l.352 include avant les routers métier)
- Test: `backend/tests/test_events.py`

**Interfaces:**
- Consumes: `get_current_user` (`hub_socle/auth.py:798`), `authenticate_websocket` (`auth.py:~990`, auth par `?token=`), pattern StreamingResponse de `routes/tests.py:691-714`.
- Produces (tasks 2, 5, 6 s'y réfèrent):
  - `from hub_socle.events import emit_event` — `emit_event(type: str, payload: dict | None = None, target_user: str | None = None) -> int` (nb de livraisons).
  - `GET /api/events/stream` — auth header ou `?token=` ; renvoie `text/event-stream` ; premier événement `connected`.

- [ ] **Step 1: Write the failing tests** in `backend/tests/test_events.py`

```python
async def test_stream_requires_auth(client):        # GET /api/events/stream sans auth → 401
async def test_stream_sends_connected_first(authenticated_client):
    # client.stream GET /api/events/stream → premier chunk contient "connected"
async def test_stream_receives_emitted_event(authenticated_client):
    # stream ouvert + asyncio.create_task(emit_event("items_changed", {"id": 1}))
    # → un chunk contient "items_changed" et le payload
async def test_emit_from_background_task():          # emit depuis une coroutine de fond → livré
async def test_emit_after_unsubscribe():             # unitaire EventsHub : 0 livraison, pas d'erreur
async def test_emit_target_user_filtering():         # target_user="bob" : alice ne reçoit pas, bob oui
```

- [ ] **Step 2: Run to verify they fail** — `cd backend && python -m pytest tests/test_events.py -v` → FAIL (`emit_event`/route inexistants).
- [ ] **Step 3: Implement `backend/hub_socle/events.py`** — `class EventsHub` : registre de souscripteurs (list d'`asyncio.Queue(maxsize=64)` avec `user_sub`), `subscribe(user_sub) -> Queue`, `unsubscribe(queue)`, `emit(...)` = `put_nowait` du dict `{"type":…, "payload":…}` sur chaque souscripteur (drop silencieux si plein, log debug) + singleton `events_hub` et alias `emit_event`.
- [ ] **Step 4: Implement `backend/hub_socle/routes/events.py`** — `router = APIRouter(prefix="/api/events", tags=["Events"])` ; `GET /stream` : résolution user (header → `get_current_user`, query `?token=` → `authenticate_websocket`), generator : `connected` initial, boucle `await queue.get()` timeout 30 s → ping, `finally: unsubscribe`.
- [ ] **Step 5: Montage `app.py`** — import + `app.include_router(events_router)` entre l.352 et la boucle `for r in (routers or [])` (les routers métier ne peuvent pas l'écraser).
- [ ] **Step 6: Run to verify they pass** — `python -m pytest tests/test_events.py -v` → PASS.
- [ ] **Step 7: Commit** — `git add backend/hub_socle/events.py backend/hub_socle/routes/events.py backend/hub_socle/app.py backend/tests/test_events.py && git commit -m "feat(socle): emit_event + endpoint SSE interne /api/events/stream"`

### Task 2: Front socle — hook `useLiveEvents`

**Files:**
- Create: `frontend/src/hooks/useLiveEvents.js`
- Modify: `frontend/src/index.js` (export, après l.9 `useApiMutation`)

**Interfaces:**
- Consumes: `useAuth()` (token/user), base URL API de l'app = même fabrique que `src/hooks/useApiQuery.js`, `useQueryClient()` (pattern `useApiMutation.js:59` — PAS l'import du singleton), cycle de vie SSE d'`AuthContext.jsx:406-570`.
- Produces: `useLiveEvents(mapping)` — `mapping: Record<string, string[] | ((payload, queryClient) => void)>` ; `ping`/`connected` ignorés ; valeur tableau → `queryClient.invalidateQueries({ queryKey })` ; fonction → appelée avec `(payload, queryClient)`.

- [ ] **Step 1: Implement `useLiveEvents.js`** — `useEffect` deps `[user, token, mapping]` : garde `!user` ; `EventSource(`${apiUrl}/api/events/stream?token=${encodeURIComponent(token)}`)` ; `onmessage` parse JSON, skip `ping`/`connected`, dispatch mapping ; `onerror` → close + recovery (re-lecture token **stocké**, pattern `AuthContext.jsx:505-547`, flag `recoveryAborted`, retry 10 s) ; cleanup close + clearTimeout.
- [ ] **Step 2: Export** dans `index.js` : `export { default as useLiveEvents } from './hooks/useLiveEvents.js'` (sous-chemin `./hooks/*` déjà couvert par `package.json` exports).
- [ ] **Step 3: Validation build** — le template résout le socle via contexte compose (`COPY --from=socle /frontend /socle/frontend`, pas de symlink) : créer temporairement `HUBapp_TEMPLATE_base/socle` → symlink vers `<worktree>` courant, `cd HUBapp_TEMPLATE_base/frontend && npm install && npm run build && npx eslint src` → build OK ; **supprimer le symlink** (non tracké, `git status` template propre).
- [ ] **Step 4: Commit** — `git add frontend/src/hooks/useLiveEvents.js frontend/src/index.js && git commit -m "feat(socle-front): hook useLiveEvents (SSE interne → invalidation TanStack)"`

### Task 3: Rust — `events.rs` (broadcast + Sse) dans hub-client

**Files:**
- Create: `rust/hub-client/src/events.rs`
- Modify: `rust/hub-client/src/lib.rs` (`pub mod events;` ~l.10-21)
- Modify: `rust/hub-client/src/state.rs` (champ `events: Arc<EventsHub>` + assemble ~l.120-157)
- Modify: `rust/hub-client/src/app.rs` (`create_router` : `.merge(events_router(state.clone()))` entre core et backup ~l.68-70)
- Test: `rust/hub-client/tests/test_events.rs`

**Interfaces:**
- Consumes: pattern routers de `core.rs:35-103`, harness tests `test_core_routes.rs:275-308` (wiremock + `simple_state` + `oneshot`), auth existante de `auth.rs` pour `?token=`/header.
- Produces: `EventsHub::new()`, `emit(&self, type_: &str, payload: serde_json::Value) -> usize`, `subscribe(&self) -> broadcast::Receiver<String>` (JSON `{"type":…, "payload":…}`) ; `pub fn events_router(state: Arc<AppState>) -> Router` avec `GET /api/events/stream` → `axum::response::sse::{Sse, Event, KeepAlive}`, format identique au Python (`connected` initial), auth 401 si invalide.

- [ ] **Step 1: Write the failing tests** in `tests/test_events.rs` — `test_stream_requires_auth` (401) ; `test_stream_sends_connected_first` (oneshot, lire les premiers bytes du body → `"connected"`) ; test unitaire `EventsHub` : `emit` → `recv_timeout` reçoit le JSON.
- [ ] **Step 2: Run to verify they fail** — `make rust-test` → compilation FAIL (module absent).
- [ ] **Step 3: Implement `events.rs`** — `broadcast::channel::<String>(256)` ; handler Sse : résolution token (query/header via helpers auth existants), stream sur `BroadcastStream` (skip `Lagged`), `KeepAlive::default()`.
- [ ] **Step 4: Wire `state.rs` + `lib.rs` + `app.rs`** (champ, merge router).
- [ ] **Step 5: Run to verify they pass** — `make rust-check` (fmt + clippy `-D warnings` + test) → vert.
- [ ] **Step 6: Commit** — `git add rust/ && git commit -m "feat(socle-rust): EventsHub broadcast + SSE interne /api/events/stream"`

### Task 4: Nginx — location SSE-safe `/api/events/` (4 confs)

**Files:**
- Modify: `HUBapp_TEMPLATE_base/nginx.conf` (nouvelle location avant `location /api/` l.23-33)
- Modify: `HUBapp_TEMPLATE_base/nginx-ssl.conf` (avant l.40-50)
- Modify: `HUBsocle/images/web/nginx/nginx.conf` (avant l.21-31)
- Modify: `HUBsocle/images/web/nginx/nginx-ssl.conf` (avant l.38-48)

⚠️ Dépôt HUBapp_TEMPLATE_base : l'isoler d'abord (`bash ../scripts/parc-isolate feat/temps-reel-nginx "location SSE /api/events/"` depuis le template).

**Interfaces:** Produces: route `/api/events/` traversant nginx sans buffering ni coupure 60 s — prérequis de la convention en prod.

- [ ] **Step 1: Ajouter dans chacune des 4 confs** un bloc `location /api/events/` copié du bloc `location /api/` existant (mêmes headers, même `proxy_pass` **sans URI** pour préserver le path) + `proxy_buffering off;` + `proxy_cache off;` + `proxy_set_header Connection '';` + `chunked_transfer_encoding off;` (confs SSL) + `proxy_read_timeout 86400s;`.
- [ ] **Step 2: Valider la syntaxe** — pour chaque conf : `docker run --rm -v $PWD/<conf>:/etc/nginx/conf.d/default.conf:ro nginx:alpine nginx -t` → `syntax is ok` ×4.
- [ ] **Step 3: Commit** — commits séparés par dépôt : template `feat(infra): location SSE-safe /api/events/`, socle `feat(infra): location SSE-safe /api/events/ (image web)`.

### Task 5: Nouveau skill `realtime-live-events` (template)

**Files:**
- Create: `HUBapp_TEMPLATE_base/.opencode/skills/realtime-live-events/SKILL.md`

**Interfaces:** Consomme l'API Task 1/2 (`emit_event`, `useLiveEvents`). Référence croisée des Tasks 5-6.

- [ ] **Step 1: Rédiger le SKILL.md** — sections : (1) **Quand l'appliquer** — toute donnée qui change côté serveur (mutation, job, import, autre user) ; (2) **Les deux flux SSE** — interne `/api/events/stream` (données métier) vs Hub `/hub/api/events/stream` (messages/permissions) ; (3) **Procédure backend** — `emit_event("x_changed", payload)` à l'endroit de l'écriture (handler ou job) + 1 test qui asserte l'événement ; (4) **Procédure front** — `useLiveEvents({ x_changed: ["x"] })` au niveau de la vue/page + anti-patterns (polling `refetchInterval` par réflexe, patch DOM, réécrire la modale) ; (5) **Limites** — in-process 1 worker, événements éphémères (pas d'historique), `target_user` optionnel.
- [ ] **Step 2: Commit** (dépôt template) — `feat(skills): convention temps réel realtime-live-events`

### Task 6: Ancrer la convention dans les skills/docs existants

**Files:**
- Modify: `HUBapp_TEMPLATE_base/.opencode/skills/frontend-crud-page/SKILL.md` (étape Procedure « Wire live events » + anti-pattern polling l.68-75 + corriger les chemins périmés des hooks → `@poulidor/hub-socle`)
- Modify: `HUBapp_TEMPLATE_base/.opencode/skills/verify-feature/SKILL.md` (ligne table + Step F : curl du flux interne + mutation → événement reçu + cache queryKey à jour sans reload + DoD point 6)
- Modify: `HUBapp_TEMPLATE_base/docs/DATA_FETCHING.md` (section « Temps réel (SSE interne) vs polling » après la Convention des queryKeys l.222-246 + anti-pattern l.316)
- Modify: `HUBapp_TEMPLATE_base/frontend/.instructions.md` (§ Conventions l.25 + Checklist l.137)
- Modify: `HUBapp_TEMPLATE_base/.github/instructions/frontend.instructions.md` + `backend.instructions.md` (règle émission/consommation)
- Modify: `HUBapp_TEMPLATE_base/docs/HUB_MESSAGES.md` (cross-ref : flux Hub ≠ flux interne)
- Modify: `POULIDOR/.opencode/skills/migrate-app-template/SKILL.md` (F.1 : compte 13→14 skills + nouveau skill dans « skills critiques » l.756-762)
- Modify: `POULIDOR/.opencode/skills/create-hub-app/SKILL.md` (Phase E : mention de la convention temps réel)

⚠️ Deux dépôts : template (déjà isolé en Task 4) puis méta-repo POULIDOR (`bash scripts/parc-isolate feat/temps-reel-skills "skills temps réel"` à la racine).

- [ ] **Step 1: Adapter les 6 artefacts du template** — chaque modification cite le skill `realtime-live-events` comme référence ; pas de duplication du contenu, une règle courte + pointeur.
- [ ] **Step 2: Adapter les 2 skills du méta-repo** (F.1 13→14 + Phase E).
- [ ] **Step 3: Commits** — template : `docs(skills): ancrer la convention temps réel dans les skills et docs` ; méta-repo : `docs(skills): propaguer realtime-live-events (F.1, create-hub-app)`.

### Task 7: Version & CHANGELOG socle

**Files:**
- Modify: `HUBsocle/VERSION` (2.49.0 → 2.50.0 via script)
- Modify: CHANGELOG du socle (localiser `CHANGELOG.md` à la racine ou docs/ ; sinon créer à la racine)

- [ ] **Step 1: Bump `VERSION` → `2.50.0`** (édition directe de `VERSION`, source de vérité) puis `python3 scripts/sync_version.py` → `__version.py` + `frontend/package.json` alignés (« OK : versions cohérentes (2.50.0) »).
- [ ] **Step 2: Entrée CHANGELOG** — « feat: couche temps réel interne (emit_event, /api/events/stream Python+Rust, useLiveEvents, nginx /api/events/) ; docs/skills : convention realtime-live-events ».
- [ ] **Step 3: Vérifier** — `git diff VERSION backend/hub_socle/__version.py frontend/package.json` cohérents ; `git commit -m "chore(release): bump socle 2.50.0"`.

### Task 8: Vérification intégrale (avant merge)

- [ ] **Step 1: Backend** — `cd backend && python -m pytest` → suite complète verte (dont test_events.py).
- [ ] **Step 2: Rust** — `make rust-check` → fmt + clippy + tests verts.
- [ ] **Step 3: Nginx** — `nginx -t` sur les 4 confs → ok.
- [ ] **Step 4: Front** — build de l'app template avec symlink → worktree (cf. Task 2 Step 3), `git status` propre ensuite.
- [ ] **Step 5: Relecture convention** — vérifier dans le code final : hook skip `ping`/`connected`, recovery re-lit le stockage (Review Focus 2), generator unsubscribes en `finally` (Review Focus 1).
- [ ] **Step 6: Re-vérifier `git status`** des 3 dépôts avant tout push/merge (règle parc : re-check avant release) ; merge HUBsocle sérialisé sous lock + `release-on-main`.

---

## Hors périmètre (documenté, pas implémenté ici)

- **Propagation aux apps existantes** : après release socle 2.50.0, lancer le skill `migrate-app-template` (bump `SOCLE_VERSION` des apps + Phase F skills). La vérification temps réel réelle (curl + mutation) se fera sur une app migrée via `verify-feature` Step F enrichi.
- **Utilisation de la couche dans les apps** (émettre des événements métier réels) : suivra la convention task 5, app par app.
- Auth SSE `withCredentials` (déviation actuelle `?token=`) : décision séparée, non tranchée ici.
