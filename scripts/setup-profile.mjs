#!/usr/bin/env node
// Create/install a dsh profile with the current CLI, then write the complete
// dsh-imi row config into the profile's own cordis.patch.yml.
//
//   node scripts/setup-profile.mjs <profile-name> [--dry-run]
//
// The row in the bundle layer carries only minimal defaults; a profile patch
// REPLACES the whole config, so the full config is written here. Idempotent:
// an existing dsh-imi row is left untouched. Never prints or stores passwords.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export const PROFILE_PATCH_TEMPLATE = `- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: fake-tui
    server: 127.0.0.1:7474
    usernameEnv: DSH_IMI_USERNAME
    passwordEnv: DSH_IMI_PASSWORD
    allowedUsers: []
    outboundQuote: none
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

export function validateProfileName(name) {
  if (typeof name !== 'string' || !PROFILE_NAME.test(name)
    || name === '.' || name === '..' || name === 'node_modules' || name.toLowerCase() === 'desktop') {
    throw new Error(`setup-profile: invalid profile name ${JSON.stringify(String(name))}`)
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
 * @returns {{ action: 'written' | 'appended' | 'updated' | 'skipped', content: string | null }}
 */
export function writeProfilePatch(patchPath, { dryRun = false, template = PROFILE_PATCH_TEMPLATE } = {}) {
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
  if (names.length !== 1 || args.some((argument) => argument.startsWith('-') && argument !== '--dry-run')) {
    throw new Error('usage: node scripts/setup-profile.mjs <profile-name> [--dry-run]')
  }
  return { profile: validateProfileName(names[0]), dryRun }
}

function main() {
  const { profile, dryRun } = parseArgs(process.argv.slice(2))
  const repoRoot = repoRootOf()
  const profileDir = resolveProfileDir(profile)
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const installArgs = buildInstallArgs(profile, repoRoot)
  // The package entry is ./dist/src/index.js (built by `npm run build`); dsh loads
  // the repo path directly, so a fresh clone without dist fails deep inside
  // `--dump-config` with no useful message. Surface it up front instead.
  const distHint = `${join(repoRoot, 'dist', 'src', 'index.js')} not found; run "npm install --include=dev && npm run build" in the repo first`

  if (dryRun) {
    if (!existsSync(join(repoRoot, 'dist', 'src', 'index.js'))) process.stderr.write(`setup-profile: ${distHint}\n`)
    process.stdout.write(`setup-profile (dry-run)\n  dsh ${installArgs.join(' ')}\n  patch: ${patchPath}\n${PROFILE_PATCH_TEMPLATE}`)
    return
  }
  if (!existsSync(join(repoRoot, 'dist', 'src', 'index.js'))) throw new Error(distHint)

  execFileSync('dsh', installArgs, { stdio: 'inherit' })
  const { action } = writeProfilePatch(patchPath)
  process.stdout.write(action === 'skipped'
    ? `setup-profile: ${patchPath} already has a dsh-imi row; left untouched.\n`
    : action === 'updated'
      ? `setup-profile: migrated the dsh-imi row name in ${patchPath}.\n`
      : `setup-profile: ${action} ${patchPath}\n`)

  // P1 check: compose the profile without booting the app. A bad bundle layer,
  // row config or patch file fails here instead of at the first bot start.
  execFileSync('dsh', ['--profile', profile, '--dump-config'], { stdio: 'ignore' })

  process.stdout.write([
    `profile: ${profileDir}`,
    'next:',
    '  export DSH_IMI_USERNAME=<bot username>',
    '  export DSH_IMI_PASSWORD=<bot password>',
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
