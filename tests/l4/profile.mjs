// One isolated dsh profile for the L4 core harness.
//
// The profile is created with the same flow as a user profile (dsh plugin add
// via scripts/setup-profile.mjs), then its patch is replaced with the manual
// backend + manual model route. Everything lives under a temp DSH_HOME/HOME so
// tests never touch real prefs or sessions.

import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url))
export const MODEL_PLUGIN_URL = pathToFileURL(join(REPO_ROOT, 'tests/l4/model/plugin.mjs')).href

const SETUP_PROFILE = join(REPO_ROOT, 'scripts/setup-profile.mjs')
const SEPARATOR = '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎'

function profileName() {
  return `l4-${process.pid}-${Date.now().toString(36)}`
}

function patchDocument({
  permissionPreset = 'danger-full-access',
  toolSettleDelayMs = 500,
  outputIntervalSec = 0,
  argsLineWidth = 150,
  toolResultsLineWidth = 500,
  textResultsLineWidth = 10000,
  separator = SEPARATOR,
  markdown = false,
  provider = 'manual-model',
  model = 'manual-model',
  withModelPlugin = true,
}) {
  const lines = [
    '- id: dsh-imi',
    "  name: '@deepseek-harness-imi/dsh-imi'",
    '  config:',
    '    backend: manual',
    `    provider: ${provider}`,
    `    model: ${model}`,
    '    reasoningEffort: max',
    `    permissionPreset: ${permissionPreset}`,
    `    toolSettleDelayMs: ${toolSettleDelayMs}`,
    `    argsLineWidth: ${argsLineWidth}`,
    `    toolResultsLineWidth: ${toolResultsLineWidth}`,
    `    textResultsLineWidth: ${textResultsLineWidth}`,
    `    separator: ${JSON.stringify(separator)}`,
    `    markdown: ${markdown === true}`,
    `    outputIntervalSec: ${outputIntervalSec}`,
    '',
    '# No session-title model calls in the core harness; they would be extra',
    '# requests the test did not ask for.',
    '- id: session-title-llm',
    '  disabled: true',
    '',
    '- id: hmr',
    '  disabled: true',
  ]
  if (withModelPlugin) {
    lines.push('', '- insert:', '    - id: l4-manual-model', `      name: '${MODEL_PLUGIN_URL}'`)
  }
  return `${lines.join('\n')}\n`
}

/**
 * Create an isolated profile. The setup script keeps the caller's HOME so pnpm
 * can use its normal store; runtime isolation happens in boot.mjs.
 */
export async function createL4Profile(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-imi-l4-'))
  const dshHome = join(root, 'dsh-home')
  const home = join(root, 'home')
  const cwd = join(root, 'work')
  await mkdir(dshHome, { recursive: true })
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })

  const name = profileName()
  try {
    await execFileAsync(process.execPath, [SETUP_PROFILE, name], {
      cwd: REPO_ROOT,
      env: { ...process.env, DSH_HOME: dshHome, DSH_TELEMETRY_DISABLED: '1' },
      timeout: 90_000,
      maxBuffer: 16 * 1024 * 1024,
    })
  } catch (error) {
    const detail = `${error.stdout ?? ''}${error.stderr ?? ''}${error.message ?? ''}`
    await rm(root, { recursive: true, force: true })
    throw new Error(`L4 profile setup failed:\n${detail}`)
  }

  const profileDir = join(dshHome, 'profiles', name)
  const patchPath = join(profileDir, 'cordis.patch.yml')
  try {
    await writeFile(patchPath, patchDocument(options), 'utf8')
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }

  return {
    root,
    name,
    dshHome,
    home,
    cwd,
    profileDir,
    patchPath,
    async cleanup() {
      await rm(root, { recursive: true, force: true })
    },
  }
}
