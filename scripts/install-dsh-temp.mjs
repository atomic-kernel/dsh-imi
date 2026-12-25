#!/usr/bin/env node
// Install one @deepseek-ai/dsh version (plus pnpm) into a system-temp prefix,
// so tests can run against it without touching the machine-wide install.
//
//   node scripts/install-dsh-temp.mjs [version-spec] [--env] [--force]
//
// version-spec is an npm spec for @deepseek-ai/dsh and defaults to `latest`
// (exact versions are cached: an existing matching install is reused).
// The install root is <os.tmpdir()>/dsh-imi-dsh-installs/<sanitized-spec>/ and
// is self-contained: node_modules/.bin holds `dsh` and `pnpm`.
//
// Prints the resolved paths; with --env prints only `export` lines, for:
//   eval "$(node scripts/install-dsh-temp.mjs 0.4.0-alpha.1 --env)"
//   npm run test:l4
//
// After the exports, tests resolve every dsh use from the temp install:
// boot.ts loads host modules from DSH_INSTALL_DIR, setup-profile.mjs runs its
// package bin, dsh-imi's preset/yml resolution anchors on DSH_INSTALL_DIR
// (src/upstream.ts), and `which dsh` finds the prepended PATH.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/

function parseArgs(argv) {
  const args = [...argv]
  const env = args.includes('--env')
  const force = args.includes('--force')
  const names = args.filter((argument) => !argument.startsWith('-'))
  if (names.length > 1
    || args.some((argument) => argument.startsWith('-') && argument !== '--env' && argument !== '--force')) {
    throw new Error('usage: node scripts/install-dsh-temp.mjs [version-spec] [--env] [--force]')
  }
  return { spec: names[0] ?? 'latest', env, force }
}

function sanitize(spec) {
  return spec.replace(/[^A-Za-z0-9._-]/g, '_')
}

/** Version of the prefix's installed @deepseek-ai/dsh, or undefined when absent. */
function installedVersion(root) {
  const manifest = join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  if (!existsSync(manifest)) return undefined
  try {
    return JSON.parse(readFileSync(manifest, 'utf8')).version
  } catch {
    return undefined
  }
}

/** Run the installed dsh once to report and verify its version. */
function dshVersion(installDir) {
  const manifest = join(installDir, 'package.json')
  const bin = JSON.parse(readFileSync(manifest, 'utf8')).bin?.dsh
  if (typeof bin !== 'string') throw new Error(`install-dsh-temp: package declares no "dsh" bin: ${manifest}`)
  return execFileSync(process.execPath, [join(installDir, bin), '--version'], { encoding: 'utf8' }).trim()
}

function main() {
  const { spec, env, force } = parseArgs(process.argv.slice(2))
  const root = join(tmpdir(), 'dsh-imi-dsh-installs', sanitize(spec))
  const installDir = join(root, 'node_modules', '@deepseek-ai', 'dsh')
  const binDir = join(root, 'node_modules', '.bin')
  const cached = installedVersion(root)
  const exact = EXACT_VERSION.test(spec)
  // Non-exact specs (latest, ranges) only cache on presence; --force reinstalls.
  const upToDate = cached !== undefined && (!exact || cached === spec)
  if (force || !upToDate) {
    if (!existsSync(join(root, 'package.json'))) {
      mkdirSync(root, { recursive: true })
      writeFileSync(join(root, 'package.json'), '{"name":"dsh-imi-dsh-install","private":true}\n')
    }
    execFileSync('npm', [
      'install', '--prefix', root, '--no-audit', '--no-fund',
      `@deepseek-ai/dsh@${spec}`, 'pnpm@latest',
    ], { stdio: 'inherit' })
  }
  if (!existsSync(join(installDir, 'package.json'))) {
    throw new Error(`install-dsh-temp: install failed, no package at ${installDir}`)
  }
  const version = dshVersion(installDir)

  const exports = [
    `export DSH_INSTALL_DIR="${installDir}"`,
    `export PATH="${binDir}:$PATH"`,
  ]
  if (env) {
    process.stdout.write(`${exports.join('\n')}\n`)
    return
  }
  const lines = [
    cached !== undefined && upToDate ? `reused: ${root}` : `installed: ${root}`,
    `dsh: ${version}${cached !== undefined && cached !== version ? ` (cache held ${cached})` : ''}`,
    ...exports,
    'run tests with:',
    '  npm run test:l4',
  ]
  process.stdout.write(`${lines.join('\n')}\n`)
}

try {
  main()
} catch (error) {
  process.stderr.write(`install-dsh-temp: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
