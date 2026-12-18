// fake-tui backend config: validate the backend-owned keys and read the
// credentials from the environment. Core keys and unknown keys are ignored.

import { parseAddress, USERNAME_RE } from './protocol/index.js'

export const DEFAULT_USERNAME_ENV = 'DSH_IMI_USERNAME'
export const DEFAULT_PASSWORD_ENV = 'DSH_IMI_PASSWORD'

export interface BackendConfig {
  host: string
  port: number
  username: string
  password: string
  /** Usernames allowed to drive the bot; empty means no restriction. */
  allowedUsers: readonly string[]
}

const PREFIX = 'dsh-imi fake-tui:'

function invalid(key: string, expected: string): never {
  throw new Error(`${PREFIX} invalid config "${key}": expected ${expected}`)
}

/** A config value that must be a non-empty string when present. */
function stringOr(value: unknown, fallback: string, key: string): string {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || value === '') invalid(key, 'a non-empty string')
  return value
}

export function parseConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): BackendConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`${PREFIX} invalid config: expected an object`)
  }
  const config = raw as Record<string, unknown>

  const server = (): { host: string; port: number } => {
    try {
      return parseAddress(config.server)
    } catch {
      return invalid('server', '"host:port"')
    }
  }

  const usernameEnv = stringOr(config.usernameEnv, DEFAULT_USERNAME_ENV, 'usernameEnv')
  const passwordEnv = stringOr(config.passwordEnv, DEFAULT_PASSWORD_ENV, 'passwordEnv')

  const username = env[usernameEnv]
  if (typeof username !== 'string' || username === '') {
    throw new Error(`${PREFIX} missing bot username in env "${usernameEnv}"`)
  }
  const password = env[passwordEnv]
  if (typeof password !== 'string' || password === '') {
    throw new Error(`${PREFIX} missing bot password in env "${passwordEnv}"`)
  }
  // The server only registers usernames of this shape, so anything else can
  // only be a typo: fail now instead of retrying CREDENTIALS forever.
  if (!USERNAME_RE.test(username)) {
    throw new Error(`${PREFIX} invalid bot username in env "${usernameEnv}": expected 3-20 chars starting with a lowercase letter`)
  }

  const allowedUsers: string[] = []
  if (config.allowedUsers !== undefined) {
    if (!Array.isArray(config.allowedUsers)) invalid('allowedUsers', 'an array of usernames')
    for (const entry of config.allowedUsers as unknown[]) {
      if (typeof entry !== 'string' || entry.trim() === '') invalid('allowedUsers', 'an array of usernames')
      const name = entry.trim()
      if (!allowedUsers.includes(name)) allowedUsers.push(name)
    }
  }

  return { ...server(), username, password, allowedUsers }
}
