// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

// Stub de `@tanstack/react-query` pour les tests du contrat de session : les
// options reçues par useQuery / useMutation sont capturées (les tests appellent
// eux-mêmes `queryFn` / `mutationFn`) ; le client de requête est un faux.
export function useQuery(options) {
  globalThis.__SESSION_TEST__.captures.push({ kind: 'query', options })
  return {}
}

export function useMutation(options) {
  globalThis.__SESSION_TEST__.captures.push({ kind: 'mutation', options })
  return {}
}

export function useQueryClient() {
  return globalThis.__SESSION_TEST__.queryClient
}
