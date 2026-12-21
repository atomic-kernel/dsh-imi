// Preset anchors: boot a real profile WITHOUT DSH_INSTALL_DIR and assert the
// upstream roster registered from the host install. This pins the production
// resolution path (profileContext.installAnchor first): a refactor that
// reorders the anchors or breaks the chain would otherwise still pass L4,
// because boot.mjs sets DSH_INSTALL_DIR for every other L4 test.

import test from 'node:test'
import assert from 'node:assert/strict'

import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { createL4Profile, type L4Profile } from './profile.js'
import { PRESET_IDS } from '../../dist/src/presets/meta.js'

const DSH_BIN = 'dsh'

/** Structural view of the host's agent-preset registry as this test reads it (the host is dynamically imported). */
interface PresetRegistry {
  list(): Promise<Array<{ id: string; broken?: unknown }>>
}

function resolveDshInstallIgnoringEnv(): string {
  const bin = execFileSync('which', [DSH_BIN], { encoding: 'utf8' }).trim()
  if (bin === '') throw new Error('dsh not found in PATH')
  const real = realpathSync(bin)
  // <install>/lib/bin.js -> <install>
  return dirname(dirname(real))
}

/** boot.ts 的复制，唯一差异：DSH_INSTALL_DIR 保持未设置（生产 CLI 形态）。 */
async function bootProfileWithoutInstallEnv(profile: L4Profile) {
  const install = resolveDshInstallIgnoringEnv()
  const require = createRequire(join(install, 'package.json'))
  const [appBootPath, profileBootPath] = [
    require.resolve('@deepseek-ai/dsh-app-boot'),
    require.resolve('@deepseek-ai/dsh/profile-boot'),
  ]
  const [{ loadLayeredEnv }, { runProfile }] = await Promise.all([
    import(pathToFileURL(appBootPath).href),
    import(pathToFileURL(profileBootPath).href),
  ])

  const previous = {
    cwd: process.cwd(),
    DSH_HOME: process.env.DSH_HOME,
    HOME: process.env.HOME,
    DSH_INSTALL_DIR: process.env.DSH_INSTALL_DIR,
    DSH_TELEMETRY_DISABLED: process.env.DSH_TELEMETRY_DISABLED,
    exitCode: process.exitCode,
  }
  const setOrDelete = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }

  process.chdir(profile.cwd)
  process.env.DSH_HOME = profile.dshHome
  process.env.HOME = profile.home
  delete process.env.DSH_INSTALL_DIR
  process.env.DSH_TELEMETRY_DISABLED = '1'

  let running
  try {
    const environment = loadLayeredEnv('dsh', profile.cwd)
    running = await runProfile({
      environment,
      profile: profile.name,
      patchFiles: [],
      args: [],
    })
  } catch (error) {
    process.chdir(previous.cwd)
    setOrDelete('DSH_HOME', previous.DSH_HOME)
    setOrDelete('HOME', previous.HOME)
    setOrDelete('DSH_INSTALL_DIR', previous.DSH_INSTALL_DIR)
    setOrDelete('DSH_TELEMETRY_DISABLED', previous.DSH_TELEMETRY_DISABLED)
    process.exitCode = previous.exitCode
    throw error
  }

  let closed = false
  return {
    ctx: running.ctx,
    async close() {
      if (closed) return
      closed = true
      try {
        await running.shutdown.shutdown(0)
      } finally {
        process.chdir(previous.cwd)
        setOrDelete('DSH_HOME', previous.DSH_HOME)
        setOrDelete('HOME', previous.HOME)
        setOrDelete('DSH_INSTALL_DIR', previous.DSH_INSTALL_DIR)
        setOrDelete('DSH_TELEMETRY_DISABLED', previous.DSH_TELEMETRY_DISABLED)
        process.exitCode = previous.exitCode
      }
    },
  }
}

test('upstream presets register without DSH_INSTALL_DIR (profileContext anchor)', { timeout: 90_000 }, async () => {
  const inherited = process.env.DSH_INSTALL_DIR
  delete process.env.DSH_INSTALL_DIR
  const profile = await createL4Profile()
  try {
    assert.equal(process.env.DSH_INSTALL_DIR, undefined, 'the booted process must not see the env')
    const boot = await bootProfileWithoutInstallEnv(profile)
    try {
      assert.equal(process.env.DSH_INSTALL_DIR, undefined, 'boot must not set the env')
      const registry: PresetRegistry | undefined = boot.ctx.get('agentPresets')
      assert.notEqual(registry, undefined, 'agentPresets registry must be available')
      const roster = await registry!.list() // asserted defined just above
      const byId = new Map(roster.map(preset => [preset.id, preset]))
      for (const id of PRESET_IDS) {
        const preset = byId.get(id)
        assert.notEqual(preset, undefined, `preset "${id}" must be registered`)
        assert.equal(preset!.broken, undefined, `preset "${id}" must not be broken (${String(preset!.broken)})`)
      }
    } finally {
      await boot.close()
    }
  } finally {
    if (inherited !== undefined) process.env.DSH_INSTALL_DIR = inherited
    await profile.cleanup()
  }
})
