// In-process boot of a real dsh profile for the L4 core harness.
//
// The test process is the host: it loads the installed dsh launcher, boots the
// profile, and keeps every dsh-imi/manual-backend module in the same Node
// process. No child process and no IPC.

import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { L4Profile } from './profile.js'

const DSH_BIN = 'dsh'

export function resolveDshInstall(): string {
  const configured = process.env.DSH_INSTALL_DIR?.trim()
  if (configured !== undefined && configured !== '') return configured
  const bin = execFileSync('which', [DSH_BIN], { encoding: 'utf8' }).trim()
  if (bin === '') throw new Error('dsh not found in PATH')
  const real = realpathSync(bin)
  // <install>/lib/bin.js -> <install>
  return dirname(dirname(real))
}

/**
 * The booted profile's cordis context. Only the lookup is described: the real
 * `Context` belongs to the dynamically imported host, so the returned service
 * is untyped.
 */
export interface ProfileContext {
  get(name: string): unknown
}

/** A running profile as `runProfile` hands it back (typed by what the harness calls). */
interface RunningProfile {
  ctx: ProfileContext
  shutdown: { shutdown(code: number): Promise<void> }
}

/** The two host entry points, typed by their use here (the real modules are dynamically imported). */
interface DshBootModules {
  loadLayeredEnv(name: string, cwd: string): unknown
  runProfile(options: { environment: unknown; profile: string; patchFiles: []; args: string[] }): Promise<RunningProfile>
}

export interface BootOptions {
  /** The dsh installation to load; defaults to the `dsh` found on PATH. */
  install?: string
}

/** A booted profile: its context, the install it came from, and its (idempotent) close. */
export interface BootedProfile {
  ctx: ProfileContext
  install: string
  close(): Promise<void>
}

async function loadDshModules(install: string): Promise<DshBootModules> {
  const manifest = join(install, 'package.json')
  if (!existsSync(manifest)) throw new Error(`dsh install not found: ${install}`)
  const require = createRequire(manifest)
  const [appBootPath, profileBootPath] = [
    require.resolve('@deepseek-ai/dsh-app-boot'),
    require.resolve('@deepseek-ai/dsh/profile-boot'),
  ]
  const [{ loadLayeredEnv }, { runProfile }] = await Promise.all([
    import(pathToFileURL(appBootPath).href),
    import(pathToFileURL(profileBootPath).href),
  ])
  return { loadLayeredEnv, runProfile }
}

/**
 * Boot one profile in this process.
 *
 * `runProfile` installs SIGINT/SIGTERM and fail-loud handlers. Use one boot per
 * test file; Node's test runner isolates files in separate processes.
 */
export async function bootProfile(profile: L4Profile, options: BootOptions = {}): Promise<BootedProfile> {
  const install = options.install ?? resolveDshInstall()
  const { loadLayeredEnv, runProfile } = await loadDshModules(install)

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
  process.env.DSH_INSTALL_DIR = install
  process.env.DSH_TELEMETRY_DISABLED = '1'

  let running: RunningProfile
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
    install,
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
