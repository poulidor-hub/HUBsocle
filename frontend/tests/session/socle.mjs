// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

// Bundle de test du contrat de session : esbuild (seule devDependency de test)
// assemble les VRAIS modules du socle — context/AuthContext.jsx et les hooks —
// en substituant leurs voisins périphériques (react, config, ConfigContext,
// @tanstack/react-query) par les stubs de tests/session. Le bundle est écrit
// dans un répertoire temporaire (rien à committer, rien dans src/) puis
// importé : le code du socle lit ses globals (window, localStorage, fetch…)
// à l'exécution, donc l'environnement simulé est posé avant, cf. harness.mjs.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const HERE = fileURLToPath(new URL('.', import.meta.url))
export const FRONTEND_SRC = resolve(HERE, '..', '..', 'src')

// Modules du socle attendus dans le bundle (garde-fou : ni plus, ni moins).
export const SOCLE_MODULES = [
  'context/AuthContext.jsx',
  'hooks/apiError.js',
  'hooks/useApiMutation.js',
  'hooks/useApiQuery.js',
  'hooks/useLiveEvents.js',
]

const ENTRY = `
export { AuthProvider, useAuth } from './context/AuthContext.jsx'
export { useApiQuery } from './hooks/useApiQuery.js'
export { useApiMutation } from './hooks/useApiMutation.js'
export { useLiveEvents } from './hooks/useLiveEvents.js'
export * as miniReact from 'react'
`

// Substitutions : chemin des stubs, relatifs à ce fichier.
const SUBSTITUTES = [
  { filter: /^react$/, file: 'mini-react.js' },
  { filter: /ConfigContext$/, file: 'stubs/config-context.mjs' },
  { filter: /^\.\.\/config$/, file: 'stubs/config.mjs' },
  { filter: /^@tanstack\/react-query$/, file: 'stubs/tanstack.mjs' },
]

const stubsPlugin = {
  name: 'session-contract-stubs',
  setup(b) {
    for (const s of SUBSTITUTES) {
      b.onResolve({ filter: s.filter }, () => ({ path: join(HERE, s.file) }))
    }
    // Tout autre import nu (« module npm ») venant du socle est une nouveauté
    // que ce harnais ne sait pas simuler : on échoue fort plutôt que de
    // résoudre un vrai paquet.
    b.onResolve({ filter: /^[^./]/ }, (args) => {
      if (args.importer.startsWith('<stdin') || args.importer.startsWith(FRONTEND_SRC + sep)) {
        return {
          errors: [{
            text: `import nu non prévu dans le socle sous test : « ${args.path} » (depuis ${args.importer}) — ajouter un stub dans tests/session/socle.mjs`,
          }],
        }
      }
      return undefined
    })
  },
}

export async function loadSocle() {
  const dir = mkdtempSync(join(process.env.HUB_SOCLE_TEST_TMPDIR || tmpdir(), 'hub-socle-session-'))
  const outfile = join(dir, 'bundle.mjs')
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }))

  const result = await build({
    stdin: { contents: ENTRY, resolveDir: FRONTEND_SRC, sourcefile: 'session-entry.mjs', loader: 'js' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    outfile,
    jsx: 'transform',
    logLevel: 'silent',
    metafile: true,
    plugins: [stubsPlugin],
    absWorkingDir: HERE,
  })

  // Garde-fou : les modules du socle viennent tous de frontend/src, le reste
  // de ce dossier de test. (L'entrée virtuelle est rattachée à frontend/src
  // par esbuild : elle est écartée avant comparaison.)
  const inputs = Object.keys(result.metafile.inputs)
    .map((i) => resolve(HERE, i))
    .filter((i) => i !== join(FRONTEND_SRC, 'session-entry.mjs'))
  const socle = inputs
    .filter((i) => i.startsWith(FRONTEND_SRC + sep))
    .map((i) => i.slice(FRONTEND_SRC.length + 1))
    .sort()
  const others = inputs.filter((i) => !i.startsWith(FRONTEND_SRC + sep) && !i.startsWith(HERE))
  const expected = [...SOCLE_MODULES].sort()
  if (others.length > 0) {
    throw new Error(`modules hors frontend/src et tests/session dans le bundle : ${others.join(', ')}`)
  }
  if (socle.join(',') !== expected.join(',')) {
    throw new Error(`modules du socle inattendus dans le bundle : ${socle.join(', ')} (attendu : ${expected.join(', ')})`)
  }

  return import(pathToFileURL(outfile).href)
}
