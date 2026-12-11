// DingTalk Stream Mode connection helpers.
//
// The official SDK is an optional runtime dependency: importing the backend
// must not require it, and tests inject a fake loader instead of importing the
// package. This is the only module that dynamically imports dingtalk-stream.

export const STREAM_PACKAGE = 'dingtalk-stream'

/**
 * Load the official SDK on demand. Kept as a function so tests can replace it
 * and so a missing optional dependency produces one clear startup error.
 */
export async function loadStreamModule(importModule = (specifier) => import(specifier)) {
  if (typeof importModule !== 'function') {
    throw new TypeError('loadStreamModule: importModule must be a function')
  }
  let sdk
  try {
    sdk = await importModule(STREAM_PACKAGE)
  } catch (error) {
    throw new Error(
      `dsh-imi dingtalk: missing dependency ${STREAM_PACKAGE}; `
        + 'run "npm install" in the dsh-imi source directory',
      { cause: error },
    )
  }
  if (typeof sdk?.DWClient !== 'function') {
    throw new Error(`dsh-imi dingtalk: ${STREAM_PACKAGE} does not export DWClient`)
  }
  if (typeof sdk?.TOPIC_ROBOT !== 'string' || !sdk.TOPIC_ROBOT.trim()) {
    throw new Error(`dsh-imi dingtalk: ${STREAM_PACKAGE} does not export TOPIC_ROBOT`)
  }
  return { DWClient: sdk.DWClient, TOPIC_ROBOT: sdk.TOPIC_ROBOT }
}

/** Create a DWClient with the options this backend relies on. */
export async function createStreamClient({
  clientId,
  clientSecret,
  loadModule = loadStreamModule,
} = {}) {
  if (typeof clientId !== 'string' || !clientId.trim()) {
    throw new TypeError('createStreamClient: clientId is required')
  }
  if (typeof clientSecret !== 'string' || !clientSecret.trim()) {
    throw new TypeError('createStreamClient: clientSecret is required')
  }
  if (typeof loadModule !== 'function') {
    throw new TypeError('createStreamClient: loadModule must be a function')
  }

  const { DWClient, TOPIC_ROBOT } = await loadModule()
  const client = new DWClient({
    clientId,
    clientSecret,
    autoReconnect: false,
    keepAlive: true,
    debug: false,
  })
  if (!client || typeof client !== 'object') {
    throw new Error('dsh-imi dingtalk: DWClient did not return a client')
  }
  return { client, topic: TOPIC_ROBOT }
}

/**
 * A stream is usable when connected is true. An explicit connected=false wins
 * over readyState, so SDK "SYSTEM disconnect" (connected=false while the socket
 * is still OPEN) is treated as disconnected. The readyState fallback is only
 * for clients/fakes that do not expose `connected`.
 */
export function streamIsOpen(client) {
  if (client?.connected === true) return true
  if (client?.connected === false) return false
  return client?.socket?.readyState === 1
}

/**
 * Read a connect failure without exposing the SDK/axios error object (its
 * request config can contain clientSecret). Returns a safe code/status.
 */
export function classifyConnectError(error) {
  const rawStatus = error?.response?.status ?? error?.status
  const numberStatus = Number(rawStatus)
  const status = Number.isInteger(numberStatus) && numberStatus >= 100 && numberStatus <= 599
    ? numberStatus
    : undefined
  const rawCode = typeof error?.code === 'string'
    ? error.code
    : typeof error?.name === 'string' ? error.name : ''
  const code = /^[A-Za-z0-9_.:-]{1,80}$/.test(rawCode) ? rawCode : 'CONNECT_FAILED'
  return {
    code,
    ...(status === undefined ? {} : { status }),
    auth: status === 401 || status === 403,
  }
}

/** Sleep that resolves early when the signal aborts (timers are unref'd). */
export function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    let timer = null
    const finish = () => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener?.('abort', finish)
      resolve()
    }
    timer = setTimeout(finish, Math.max(0, Number(ms) || 0))
    timer.unref?.()
    signal?.addEventListener?.('abort', finish, { once: true })
  })
}

/** Poll until `streamIsOpen(client)` or the deadline, whichever comes first. */
export async function waitForStreamOpen(client, {
  deadline,
  now = Date.now,
  sleep = abortableSleep,
  pollMs = 25,
  signal,
} = {}) {
  if (!Number.isFinite(deadline)) {
    throw new TypeError('waitForStreamOpen: deadline must be a finite number')
  }
  while (!streamIsOpen(client)) {
    if (signal?.aborted) {
      throw Object.assign(new Error('dingtalk stream wait aborted'), { code: 'ABORTED' })
    }
    const remaining = deadline - now()
    if (!(remaining > 0)) {
      throw Object.assign(new Error('dingtalk stream was not ready in time'), { code: 'ETIMEDOUT' })
    }
    const interval = Number.isInteger(pollMs) && pollMs > 0 ? Math.min(pollMs, remaining) : remaining
    await sleep(interval, signal)
  }
}
