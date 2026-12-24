// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

// Stub de `frontend/src/config.js` pour les tests du contrat de session : le
// vrai module lit `import.meta.env` (injecté par Vite au build). Valeurs
// reprises du vrai module (`appSlug` par défaut, `storageKeys`).

const config = {
  appSlug: 'mon-app',
  storageKeys: {
    accessToken: 'hub_token',
    refreshToken: 'hub_refresh_token',
    theme: 'theme',
    preferences: 'user_preferences',
  },
}

export default config
export const env = {}
