// Lazy loader and factory for the official WeCom aibot SDK.
//
// The SDK is an optional runtime dependency: importing this module must not
// require it. Tests inject `loadSdk` and never import the real package.

export const WECOM_SDK_PACKAGE = '@wecom/aibot-node-sdk'
export const WECOM_SDK_VERSION = '1.0.7'

const TERMINAL_CODES = new Set([
  'WS_AUTH_FAILURE_EXHAUSTED',
  'WS_RECONNECT_EXHAUSTED',
])

const TERMINAL_NAMES = new Set([
  'WSAuthFailureError',
  'WSReconnectExhaustedError',
])

const SILENT_LOGGER = Object.freeze({
  debug() {},
  info() {},
  warn() {},
  error() {},
})

function codeOf(error) {
  const value = error?.errcode ?? error?.code ?? error?.name
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string' && value) return value
  return 'ERROR'
}

/**
 * Load the official SDK on demand. Kept as a function so tests can replace it
 * and a missing dependency produces one clear startup error.
 * @param {(specifier: string) => Promise<object>} [importModule]
 */
export async function loadWecomSdk(importModule = (specifier) => import(specifier)) {
  if (typeof importModule !== 'function') {
    throw new TypeError('loadWecomSdk: importModule must be a function')
  }
  try {
    return await importModule(WECOM_SDK_PACKAGE)
  } catch (error) {
    throw new Error(
      `dsh-imi wecom: missing dependency ${WECOM_SDK_PACKAGE}@${WECOM_SDK_VERSION}; `
        + 'run "npm install" in the dsh-imi source directory',
    )
  }
}

/** Whether an SDK error is a terminal auth/reconnect failure. */
export function isTerminalSdkError(error) {
  if (typeof error?.code === 'string' && TERMINAL_CODES.has(error.code)) return true
  if (typeof error?.name === 'string' && TERMINAL_NAMES.has(error.name)) return true
  return false
}

function validateClient(client) {
  for (const method of ['on', 'connect', 'disconnect', 'sendMessage']) {
    if (typeof client?.[method] !== 'function') {
      throw new TypeError(`dsh-imi wecom: SDK client is missing ${method}()`)
    }
  }
  return client
}

/**
 * Create the real WSClient using a lazily loaded SDK.
 * Errors never include client options, credentials or the original cause.
 */
export async function createWecomClient({ config, loadSdk = loadWecomSdk } = {}) {
  if (!config || typeof config !== 'object') {
    throw new TypeError('createWecomClient: config is required')
  }
  if (typeof loadSdk !== 'function') {
    throw new TypeError('createWecomClient: loadSdk must be a function')
  }

  const sdk = await loadSdk()
  if (!sdk || typeof sdk.WSClient !== 'function') {
    throw new Error(`dsh-imi wecom: ${WECOM_SDK_PACKAGE} does not export WSClient`)
  }

  const options = {
    botId: config.botId,
    secret: config.secret,
    maxReconnectAttempts: config.maxReconnectAttempts,
    logger: SILENT_LOGGER,
  }
  if (config.wsUrl !== null && config.wsUrl !== undefined) options.wsUrl = config.wsUrl

  let client
  try {
    client = new sdk.WSClient(options)
  } catch (error) {
    throw new Error(`dsh-imi wecom: cannot create SDK client (${codeOf(error)})`)
  }

  // The SDK logger above is intentionally silent; runtime owns all
  // backend-visible logging.
  return validateClient(client)
}
