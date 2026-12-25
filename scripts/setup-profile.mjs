#!/usr/bin/env node
// Create/install a dsh profile with the current CLI, then write a dsh-imi row
// config for one backend into the profile's own cordis.patch.yml.
//
//   node scripts/setup-profile.mjs <profile-name> <backend> [--dry-run]
//
// The row in the bundle layer carries no defaults (`backend` has none: every
// backend needs a platform account); a profile patch REPLACES the whole config,
// so the row written here carries `backend` and every common key. The backend's
// own keys and credentials are added by the user afterwards, as described in
// that backend's README.
// Idempotent: an existing dsh-imi row is left untouched. Never prints or stores
// passwords.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
// Backend short names (src/backends.ts); the pattern also keeps the value on
// one line of the generated YAML. main() additionally requires the backend's
// README to exist.
const BACKEND_NAME = /^[a-z][a-z0-9-]*$/

/** The dsh-imi row for one backend: `backend` plus the common keys; platform keys come from the backend's README. */
export function profilePatchTemplate(backend) {
  return `- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: ${backend}
    provider: deepseek-official
    model: deepseek-flash
    reasoningEffort: max
    permissionPreset: workspace-write
    toolSettleDelayMs: 500
    argsLineWidth: 150
    toolResultsLineWidth: 500
    textResultsLineWidth: 10000
    separator: '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎'
    markdown: false
    outputIntervalSec: 0
`
}

export function validateProfileName(name) {
  if (typeof name !== 'string' || !PROFILE_NAME.test(name)
    || name === '.' || name === '..' || name === 'node_modules' || name.toLowerCase() === 'desktop') {
    throw new Error(`setup-profile: invalid profile name ${JSON.stringify(String(name))}`)
  }
  return name
}

export function validateBackendName(name) {
  if (typeof name !== 'string' || !BACKEND_NAME.test(name)) {
    throw new Error(`setup-profile: invalid backend name ${JSON.stringify(String(name))}`)
  }
  return name
}

export function repoRootOf(scriptUrl = import.meta.url) {
  return resolve(dirname(fileURLToPath(scriptUrl)), '..')
}

export function buildInstallArgs(profile, repoRoot) {
  return ['plugin', '--profile', profile, 'add', repoRoot]
}

export function resolveProfileDir(profile, env = process.env) {
  const home = env.DSH_HOME !== undefined && env.DSH_HOME.trim() !== ''
    ? env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(home, 'profiles', profile)
}

/**
 * The dsh CLI to run: DSH_INSTALL_DIR's own package bin when set (the temp
 * installs of scripts/install-dsh-temp.mjs), else `dsh` from PATH.
 * @returns {{ command: string, prefix: string[] }} command plus its fixed argv prefix
 */
export function resolveDshCommand(env = process.env) {
  const dir = env.DSH_INSTALL_DIR !== undefined ? env.DSH_INSTALL_DIR.trim() : ''
  if (dir === '') return { command: 'dsh', prefix: [] }
  const manifest = join(dir, 'package.json')
  if (!existsSync(manifest)) {
    throw new Error(`DSH_INSTALL_DIR is not a dsh install (no package.json): ${dir}`)
  }
  const bin = JSON.parse(readFileSync(manifest, 'utf8')).bin?.dsh
  if (typeof bin !== 'string') {
    throw new Error(`DSH_INSTALL_DIR package declares no "dsh" bin: ${dir}`)
  }
  const binPath = join(dir, bin)
  if (!existsSync(binPath)) throw new Error(`dsh bin not found: ${binPath}`)
  return { command: process.execPath, prefix: [binPath] }
}

/** DSH initializes cordis.patch.yml as comments plus `[]`; replace that document. */
export function isEmptyPatchDocument(content) {
  if (typeof content !== 'string') return true
  const body = content
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')
    .trim()
  return body === '' || body === '[]'
}

export function hasDshImiRow(content) {
  return typeof content === 'string' && /^\s*-\s*id:\s*dsh-imi\s*$/m.test(content)
}

/**
 * Write the dsh-imi row into one profile patch file.
 * @param {{ dryRun?: boolean, template: string }} options
 * @returns {{ action: 'written' | 'appended' | 'updated' | 'skipped', content: string | null }}
 */
export function writeProfilePatch(patchPath, { dryRun = false, template }) {
  const existing = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : ''
  if (hasDshImiRow(existing)) {
    // Profiles created before the package rename carry `name: dsh-imi`. Keep
    // their config intact and migrate only the module specifier.
    const migrated = existing.replace(/^(\s*name:\s*)dsh-imi\s*$/m, "$1'@deepseek-harness-imi/dsh-imi'")
    if (migrated !== existing) {
      if (!dryRun) writeFileSync(patchPath, migrated, 'utf8')
      return { action: 'updated', content: migrated }
    }
    return { action: 'skipped', content: null }
  }

  const empty = isEmptyPatchDocument(existing)
  const next = empty ? template : `${existing.replace(/\s*$/, '')}\n\n${template}`
  if (!dryRun) {
    mkdirSync(dirname(patchPath), { recursive: true })
    writeFileSync(patchPath, next, 'utf8')
  }
  return { action: empty ? 'written' : 'appended', content: next }
}

function parseArgs(argv) {
  const args = [...argv]
  const dryRun = args.includes('--dry-run')
  const names = args.filter((argument) => !argument.startsWith('-'))
  if (names.length !== 2 || args.some((argument) => argument.startsWith('-') && argument !== '--dry-run')) {
    throw new Error('usage: node scripts/setup-profile.mjs <profile-name> <backend> [--dry-run]')
  }
  return { profile: validateProfileName(names[0]), backend: validateBackendName(names[1]), dryRun }
}

function main() {
  const { profile, backend, dryRun } = parseArgs(process.argv.slice(2))
  const repoRoot = repoRootOf()
  // An unknown name would otherwise only fail at the first `dsh --profile` start,
  // and the "next" hint below would point at a README that does not exist.
  if (!existsSync(join(repoRoot, 'backends', backend, 'README.md'))) {
    throw new Error(`setup-profile: unknown backend ${JSON.stringify(backend)}: no backends/${backend}/README.md in the repo`)
  }
  const profileDir = resolveProfileDir(profile)
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const installArgs = buildInstallArgs(profile, repoRoot)
  const template = profilePatchTemplate(backend)
  const dsh = resolveDshCommand()
  // The package entry is ./dist/src/index.js (built by `npm run build`); dsh loads
  // the repo path directly, so a fresh clone without dist fails deep inside
  // `--dump-config` with no useful message. Surface it up front instead.
  const distHint = `${join(repoRoot, 'dist', 'src', 'index.js')} not found; run "npm install --include=dev && npm run build" in the repo first`

  if (dryRun) {
    if (!existsSync(join(repoRoot, 'dist', 'src', 'index.js'))) process.stderr.write(`setup-profile: ${distHint}\n`)
    process.stdout.write(`setup-profile (dry-run)\n  ${dsh.command} ${[...dsh.prefix, ...installArgs].join(' ')}\n  patch: ${patchPath}\n${template}`)
    return
  }
  if (!existsSync(join(repoRoot, 'dist', 'src', 'index.js'))) throw new Error(distHint)

  execFileSync(dsh.command, [...dsh.prefix, ...installArgs], { stdio: 'inherit' })
  const { action } = writeProfilePatch(patchPath, { template })
  process.stdout.write(action === 'skipped'
    ? `setup-profile: ${patchPath} already has a dsh-imi row; left untouched.\n`
    : action === 'updated'
      ? `setup-profile: migrated the dsh-imi row name in ${patchPath}.\n`
      : `setup-profile: ${action} ${patchPath}\n`)

  // P1 check: compose the profile without booting the app. A bad bundle layer,
  // row config or patch file fails here instead of at the first bot start.
  execFileSync(dsh.command, [...dsh.prefix, '--profile', profile, '--dump-config'], { stdio: 'ignore' })

  process.stdout.write([
    `profile: ${profileDir}`,
    'next:',
    `  add the config keys and credentials of backend "${backend}": backends/${backend}/README.md`,
    `  dsh --profile ${profile}`,
    '',
  ].join('\n'))
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main()
  } catch (error) {
    process.stderr.write(`setup-profile: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
