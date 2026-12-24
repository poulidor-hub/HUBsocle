// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

// Runtime React minimal pour les tests du contrat de session (frontend/tests/session).
// Tenu pour le module `react` du bundle de test (cf. socle.mjs) : le VRAI
// `AuthContext.jsx` et les VRAIS hooks du socle s'exécutent dessus, sans DOM.
//
// Fidèle sur la seule sémantique qu'exploitent ces fichiers :
//   - useState   : init paresseux, bail-out Object.is, setState fonctionnel ;
//   - useEffect  : deps (Object.is, en profondeur 1) + cleanup avant ré-exécution
//                  et au démontage ;
//   - useCallback / useMemo : mémoïsation par deps ;
//   - useRef, createContext / useContext, createElement (JSX classique).
// Non couverts (inutilisés par le code sous test) : rendu d'enfants, contexte
// propagé par l'arbre, priorités, Suspense, erreurs de rendu. On lit la valeur
// rendue par AuthProvider (`inst.tree.props.value`) au lieu de rendre le DOM.

export const contexts = []

export function createContext(defaultValue) {
  const context = { _isCtx: true, defaultValue, _current: undefined }
  contexts.push(context)
  return context
}

export function createElement(type, props, ...children) {
  const p = Object.assign({}, props)
  if (children.length === 1) p.children = children[0]
  else if (children.length > 1) p.children = children
  return { type, props: p }
}

const SAME = (a, b) => a.length === b.length && a.every((x, i) => Object.is(x, b[i]))

let current = null
const dirty = new Set()
const mounted = new Set()
let pendingEffects = []
export const stats = { renders: 0, effects: 0 }

class Instance {
  constructor(Component) {
    this.Component = Component
    this.cells = []
    this.i = 0
    this.props = null
    this.tree = null
  }
  cell(factory) {
    const i = this.i++
    if (!(i in this.cells)) this.cells[i] = factory()
    return this.cells[i]
  }
}

// chaque cellule mémorise son instance pour l'ordonnanceur
const instOf = new WeakMap()

export function useState(init) {
  const c = current.cell(() => ({ value: typeof init === 'function' ? init() : init, set: null }))
  instOf.set(c, current)
  if (!c.set) {
    c.set = (action) => {
      // React 18 : un setState sur un composant démonté est un no-op.
      if (c.unmounted) return
      const next = typeof action === 'function' ? action(c.value) : action
      if (Object.is(next, c.value)) return
      c.value = next
      dirty.add(instOf.get(c))
    }
  }
  return [c.value, c.set]
}

export function useRef(init) {
  const c = current.cell(() => ({ current: init }))
  instOf.set(c, current)
  return c
}

export function useMemo(factory, deps) {
  const c = current.cell(() => ({ deps: Symbol('none'), value: undefined }))
  instOf.set(c, current)
  if (!SAME(deps, c.deps)) {
    c.deps = deps
    c.value = factory()
  }
  return c.value
}

export function useCallback(fn, deps) {
  return useMemo(() => fn, deps)
}

export function useEffect(fn, deps) {
  const index = current.i
  const c = current.cell(() => ({ deps: Symbol('none'), cleanup: undefined }))
  instOf.set(c, current)
  if (deps === undefined || !SAME(deps, c.deps)) {
    c.deps = deps
    pendingEffects.push({ inst: current, index, fn })
  }
}

export function useContext(ctx) {
  return ctx && '_current' in ctx && ctx._current !== undefined ? ctx._current : ctx.defaultValue
}

function render(inst, props) {
  const prev = current
  current = inst
  inst.i = 0
  inst.props = props
  stats.renders++
  try {
    inst.tree = inst.Component(props)
  } finally {
    current = prev
  }
}

// Rend les instances sales puis exécute les effets en attente (cleanup de
// l'effet précédent, puis nouvel effet). Boucle jusqu'à stabilisation.
export function flushSync() {
  let guard = 0
  while (dirty.size || pendingEffects.length) {
    if (++guard > 500) throw new Error('mini-react : boucle de rendu détectée')
    const insts = [...dirty]
    dirty.clear()
    for (const inst of insts) if (mounted.has(inst)) render(inst, inst.props)
    const effs = pendingEffects
    pendingEffects = []
    for (const e of effs) {
      if (!mounted.has(e.inst)) continue
      const cell = e.inst.cells[e.index]
      if (typeof cell.cleanup === 'function') cell.cleanup()
      stats.effects++
      const ret = e.fn()
      cell.cleanup = typeof ret === 'function' ? ret : undefined
    }
  }
}

export function mount(Component, props) {
  const inst = new Instance(Component)
  mounted.add(inst)
  render(inst, props)
  flushSync()
  return inst
}

// Démontage : setState ultérieurs ignorés (composant déjà parti, comme en
// React 18), cleanups des effets dans l'ordre de déclaration, plus aucun
// effet en attente exécuté.
export function unmount(inst) {
  if (!mounted.has(inst)) return
  mounted.delete(inst)
  dirty.delete(inst)
  pendingEffects = pendingEffects.filter((e) => e.inst !== inst)
  for (const cell of inst.cells) cell.unmounted = true
  for (const cell of inst.cells) {
    const cleanup = cell.cleanup
    cell.cleanup = undefined
    if (typeof cleanup === 'function') cleanup()
  }
}

export function unmountAll() {
  for (const inst of [...mounted]) unmount(inst)
}

export function settle() {
  flushSync()
}

const React = {
  createContext,
  createElement,
  useState,
  useEffect,
  useRef,
  useMemo,
  useCallback,
  useContext,
  Fragment: (p) => p.children,
}

export default React
export { React }
