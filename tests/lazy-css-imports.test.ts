import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'

const DESKTOP_SRC = resolve('apps/desktop/src/renderer/src')
const HUD_SRC = resolve('apps/hud/src/renderer/src')

function walkFiles(dir: string, exts: readonly string[]): string[] {
  const result: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) result.push(...walkFiles(full, exts))
    else if (exts.some((ext) => full.endsWith(ext))) result.push(full)
  }
  return result
}

function resolveModule(fromFile: string, specifier: string): string | null {
  let base: string
  if (specifier.startsWith('@hud/')) base = join(HUD_SRC, specifier.slice(5))
  else if (specifier.startsWith('@renderer/')) base = join(DESKTOP_SRC, specifier.slice(10))
  else if (specifier.startsWith('.')) base = resolve(dirname(fromFile), specifier)
  else return null

  const stripped = base.replace(/\.(js|mjs)$/, '')
  for (const candidate of [
    base,
    `${stripped}.tsx`,
    `${stripped}.ts`,
    `${stripped}.mjs`,
    `${stripped}.css`,
    `${base}.tsx`,
    `${base}.ts`,
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return relative(process.cwd(), candidate).replace(/\\/g, '/')
    }
  }
  return null
}

function staticImports(relFile: string): string[] {
  const full = resolve(relFile)
  const source = readFileSync(full, 'utf8')
  const deps = new Set<string>()
  for (const match of source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) {
    const resolved = resolveModule(full, match[1]!)
    if (resolved) deps.add(resolved)
  }
  for (const match of source.matchAll(
    /^\s*import\s+(?!type\s)[^;'"]*?\sfrom\s+['"]([^'"]+)['"]/gm,
  )) {
    const resolved = resolveModule(full, match[1]!)
    if (resolved) deps.add(resolved)
  }
  for (const match of source.matchAll(
    /^\s*export\s+(?!type\s)[^;'"]*?\sfrom\s+['"]([^'"]+)['"]/gm,
  )) {
    const resolved = resolveModule(full, match[1]!)
    if (resolved) deps.add(resolved)
  }
  return [...deps]
}

function lazyTargets(relFile: string): string[] {
  const full = resolve(relFile)
  const source = readFileSync(full, 'utf8')
  const targets = new Set<string>()
  for (const match of source.matchAll(/lazy\(\(\)\s*=>\s*import\(['"]([^'"]+)['"]\)/g)) {
    const resolved = resolveModule(full, match[1]!)
    if (resolved) targets.add(resolved)
  }
  return [...targets]
}

function reachableGraph(entry: string): Set<string> {
  const seen = new Set<string>()
  const stack = [entry]
  while (stack.length > 0) {
    const current = stack.pop()!
    if (seen.has(current)) continue
    seen.add(current)
    if (current.endsWith('.css') || current.endsWith('.json') || current.endsWith('.mjs')) continue
    for (const dep of staticImports(current)) {
      if (!seen.has(dep)) stack.push(dep)
    }
  }
  return seen
}

function extractCssClasses(cssPath: string): Set<string> {
  const css = readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const classes = new Set<string>()
  for (const match of css.matchAll(/([^{}]+)\{/g)) {
    const selector = match[1]!.trim()
    if (selector.startsWith('@')) continue
    for (const cls of selector.match(/\.[a-zA-Z_-][a-zA-Z0-9_-]*/g) ?? []) {
      classes.add(cls.slice(1))
    }
  }
  return classes
}

test('lazy-loaded desktop entries reach every stylesheet their components use', () => {
  const mainEntry = 'apps/desktop/src/renderer/src/main.tsx'
  const eagerFiles = reachableGraph(mainEntry)
  const eagerCss = new Set([...eagerFiles].filter((file) => file.endsWith('.css')))

  const allDesktopSource = walkFiles(DESKTOP_SRC, ['.ts', '.tsx']).map((file) =>
    relative(process.cwd(), file).replace(/\\/g, '/'),
  )
  const lazyEntries = new Set<string>()
  for (const file of allDesktopSource) {
    for (const target of lazyTargets(file)) lazyEntries.add(target)
  }
  assert.ok(
    lazyEntries.size >= 7,
    `expected lazy splits to remain active, found ${lazyEntries.size}`,
  )

  const cssFiles = [
    ...walkFiles(DESKTOP_SRC, ['.css']),
    join(HUD_SRC, 'components/compact/hud-compact.css'),
    join(HUD_SRC, 'components/project-deck-preview.css'),
    join(HUD_SRC, 'components/surface-controls.css'),
  ].map((file) => relative(process.cwd(), file).replace(/\\/g, '/'))

  const classOwners = new Map<string, Set<string>>()
  for (const cssFile of cssFiles) {
    for (const cls of extractCssClasses(resolve(cssFile))) {
      if (!classOwners.has(cls)) classOwners.set(cls, new Set())
      classOwners.get(cls)!.add(cssFile)
    }
  }

  const tailwindUtilities = new Set(['truncate', 'flex-1', 'grid', 'strong'])
  const missing: string[] = []

  for (const entry of [mainEntry, ...lazyEntries]) {
    const files = reachableGraph(entry)
    const availableCss = new Set([...eagerCss, ...[...files].filter((f) => f.endsWith('.css'))])
    for (const file of files) {
      if (!file.endsWith('.tsx') && !file.endsWith('.ts')) continue
      const source = readFileSync(resolve(file), 'utf8')
      const tokens = new Set<string>()
      for (const match of source.matchAll(/className\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([^}]+)\})/g)) {
        const raw = match[1] ?? match[2] ?? match[3] ?? ''
        for (const token of raw.match(/[a-zA-Z_-][a-zA-Z0-9_-]*/g) ?? []) tokens.add(token)
      }
      for (const token of tokens) {
        if (tailwindUtilities.has(token)) continue
        const owners = classOwners.get(token)
        if (!owners) continue
        if (![...owners].some((owner) => availableCss.has(owner))) {
          missing.push(
            `${basename(entry)} -> ${basename(file)} uses .${token} from ${[...owners].map((o) => basename(o)).join('/')}`,
          )
        }
      }
    }
  }

  assert.deepEqual(missing, [])
})

test('plugin detail and device preview components directly import their stylesheets', () => {
  const ambientUsers = [
    'apps/desktop/src/renderer/src/components/LocalPluginDetail.tsx',
    'apps/desktop/src/renderer/src/components/LocalPluginSettings.tsx',
    'apps/desktop/src/renderer/src/components/PluginDisplayRules.tsx',
    'apps/desktop/src/renderer/src/components/PluginInkPreview.tsx',
    'apps/desktop/src/renderer/src/components/YuanbaoSettings.tsx',
  ]
  for (const file of ambientUsers) {
    assert.ok(
      staticImports(file).includes('apps/desktop/src/renderer/src/components/ambient-panel.css'),
      `${file} should directly import ./ambient-panel.css`,
    )
  }

  assert.ok(
    staticImports('apps/desktop/src/renderer/src/components/DeviceScreenPreview.tsx').includes(
      'apps/desktop/src/renderer/src/components/device-display.css',
    ),
    'DeviceScreenPreview.tsx should directly import ./device-display.css',
  )
})
