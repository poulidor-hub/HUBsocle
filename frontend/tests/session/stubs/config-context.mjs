// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

// Stub de `frontend/src/context/ConfigContext.jsx` pour les tests du contrat de
// session : la configuration vient du monde simulé (harness.mjs), jamais d'un
// fetch `/api/config`.
export function useConfig() {
  return globalThis.__SESSION_TEST__.config
}
