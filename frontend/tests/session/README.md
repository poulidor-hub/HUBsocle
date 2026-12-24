# Tests du contrat de session (front socle)

Filet de CI du client d'authentification du socle : le **vrai**
`src/context/AuthContext.jsx` et les **vrais** hooks (`useApiQuery`,
`useApiMutation`, `useLiveEvents`) s'exécutent contre un monde simulé —
horloge virtuelle, `localStorage`, `window`, `EventSource`, `fetch` — et on
asserte sur leurs effets observables : requêtes émises et leur cadence, jetons
stockés, navigations demandées, valeur rendue par `AuthProvider`.

```bash
cd frontend
npm install          # installe aussi la seule devDependency de test : esbuild
npm test             # node --test tests/session/*.test.mjs
```

Node ≥ 20, aucun autre paquet que `esbuild` (transformation du JSX du module
sous test). Ces fichiers vivent hors de `src/` : le paquet `@poulidor/hub-socle`
est publié avec `"files": ["src"]`, ni les tests ni `esbuild` ne partent dans
le paquet et aucune dépendance runtime n'est ajoutée aux apps.

## Organisation

| Fichier | Rôle |
|---|---|
| `socle.mjs` | Bundle esbuild (répertoire temporaire) des modules du socle, voisins remplacés par les stubs ; garde-fou sur la liste des modules |
| `mini-react.js` | Runtime React minimal tenu pour le module `react` du bundle |
| `stubs/` | `config`, `ConfigContext`, `@tanstack/react-query` (les options reçues par `useQuery`/`useMutation` sont capturées, les tests appellent `queryFn`/`mutationFn`) |
| `harness.mjs` | Monde simulé par scénario : `world({ refresh, launch, app, … })`, `mount`, `advance`, lectures et assertions |
| `refresh-cycle.test.mjs` | Cycle de refresh : backoff, 401/403 explicites, single-flight, verrou inter-onglets, adoption, multi-onglets |
| `launch-expiration.test.mjs` | `renewFromHub` (lancement HUB), expiration du jeton d'accès au chargement, renouvellement proactif (avec et sans refresh token), timers de rattrapage |
| `queue-hooks.test.mjs` | File de rejeu bornée (2 min), rejeu unique, rejet sur déconnexion, hooks |

Un scénario = un monde. `w.check(libellé, obtenu, attendu)` accumule les
contrôles et `w.done()` échoue en listant tous les contrôles en échec ; le
journal (`console.warn/error`) du code sous test est joint au diagnostic.

## Limites connues du harnais

- `mini-react.js` est une réduction de React (useState, useEffect + cleanup,
  useCallback/useMemo, useRef, contexte). Pas de DOM, pas de rendu d'enfants :
  la valeur du provider est lue directement. Un comportement qui dépendrait de
  l'ordonnancement interne de React (priorités, Suspense) n'est pas couvert.
- `EventSource` est un faux : les tests déclenchent `onopen`/`onerror` à la
  main. La reconnexion SSE elle-même (recovery 10 s / 30 s) est couverte
  uniquement par son point d'entrée (`onopen` → rejeu de la file).
- Le Hub est simulé par statut HTTP ; les codes et messages renvoyés par le
  vrai Hub sont documentés dans le code du Hub, pas vérifiés ici.
