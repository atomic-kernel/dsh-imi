// Baileys session adapter: one socket lifecycle, lazy SDK loading, auth-state
// hardening, connection/creds/message event normalization and sendText/close.
//
// The module deliberately has no top-level Baileys/qrcode-terminal import so the
// offline tests and non-WhatsApp installs work without the optional SDK.

import { chmod, mkdir, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

const TAG = '[dsh-imi:backend:whatsapp]'
const SILENT_LOGGER = Object.freeze({
  level: 'silent',
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child() { return this },
})
const FATAL_DISCONNECT_CODES = new Set([401, 405, 440])
const SDK_MISSING_MESSAGE = 'dsh-imi whatsapp: missing @whiskeysockets/baileys; '
  + 'run npm install --no-save @whiskeysockets/baileys@7.0.0-rc14'
const CLOSE_TIMEOUT_MS = 2_000

function sessionError(code, message, { fatal = true, statusCode = null, cause } = {}) {
  const error = new Error(message, cause === undefined ? undefined : { cause })
  error.code = code
  error.fatal = fatal
  if (statusCode !== null) error.statusCode = statusCode
  return error
}

function codeOf(error) {
  return String(error?.code ?? error?.name ?? 'ERROR')
}

function withTimeout(promise, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(sessionError('TIMEOUT', 'dsh-imi whatsapp: operation timed out', { fatal: false }))
    }, timeoutMs)
    timer.unref?.()
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

export function disconnectStatusCode(error) {
  const raw = error?.output?.statusCode ?? error?.data?.statusCode ?? error?.statusCode ?? null
  if (raw === null || raw === undefined || raw === '') return null
  const value = Number(raw)
  return Number.isFinite(value) ? value : null
}

export function isFatalDisconnectStatus(statusCode) {
  return FATAL_DISCONNECT_CODES.has(statusCode)
}

/** Ensure the auth directory exists, is 0700, and its files are 0600. */
export async function hardenAuthDirectory(authDir) {
  await mkdir(authDir, { recursive: true, mode: 0o700 })
  await chmod(authDir, 0o700)
  const entries = await readdir(authDir, { withFileTypes: true }).catch(() => [])
  await Promise.all(entries.filter((entry) => entry.isFile())
    .map((entry) => chmod(join(authDir, entry.name), 0o600).catch(() => undefined)))
}

/** Fail fast (before SDK import) when the linked-device auth state is missing. */
export async function assertLinkedAuthDir(authDir) {
  if (typeof authDir !== 'string' || !authDir) {
    throw new TypeError('assertLinkedAuthDir: authDir must be a non-empty string')
  }
  let info
  try {
    info = await stat(authDir)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw sessionError('AUTH_MISSING',
        `dsh-imi whatsapp: not linked: ${join(authDir, 'creds.json')} is missing; run node `
        + `backends/whatsapp/login/login.mjs --auth-dir ${authDir}`)
    }
    throw sessionError('AUTH_INVALID',
      `dsh-imi whatsapp: auth state is not readable: ${authDir}; re-run the login script`,
      { cause: error })
  }
  if (!info.isDirectory()) {
    throw sessionError('AUTH_INVALID',
      `dsh-imi whatsapp: auth state is not a directory: ${authDir}; re-run the login script`)
  }
  const credsPath = join(authDir, 'creds.json')
  try {
    const creds = await stat(credsPath)
    if (!creds.isFile()) throw new Error('not a file')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw sessionError('AUTH_MISSING',
        `dsh-imi whatsapp: not linked: ${credsPath} is missing; run node `
        + `backends/whatsapp/login/login.mjs --auth-dir ${authDir}`)
    }
    throw sessionError('AUTH_INVALID',
      `dsh-imi whatsapp: auth state is not readable: ${credsPath}; re-run the login script`,
      { cause: error })
  }
}

/** Wrap state.keys.set so every key write is followed by a permission harden. */
export function wrapAuthStateHarden(state, { authDir, hardenAuthDir = hardenAuthDirectory, logger } = {}) {
  if (!state?.keys || typeof state.keys.set !== 'function') return state
  const originalSet = state.keys.set.bind(state.keys)
  state.keys.set = async (data) => {
    await originalSet(data)
    try {
      await hardenAuthDir(authDir)
    } catch (error) {
      try {
        logger?.warn?.(`${TAG} failed to harden auth directory (${codeOf(error)})`)
      } catch {
        // logging must never break the session
      }
    }
  }
  return state
}

let baileysPromise = null

/** Dynamic SDK import; cached. Never logs credentials. */
export function loadBaileys() {
  if (!baileysPromise) {
    baileysPromise = import('@whiskeysockets/baileys').catch((cause) => {
      throw sessionError('SDK_MISSING', SDK_MISSING_MESSAGE, { cause })
    })
  }
  return baileysPromise
}

function socketOptions(sdk, state, webVersion) {
  const options = {
    auth: state,
    logger: SILENT_LOGGER,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    getMessage: async () => undefined,
    generateHighQualityLinkPreview: false,
  }
  if (webVersion) options.version = webVersion
  const browser = sdk?.Browsers?.macOS?.('dsh-imi')
  if (browser) options.browser = browser
  return options
}

function normalizeStartError(error) {
  if (error?.code === 'AUTH_MISSING' || error?.code === 'AUTH_INVALID') return error
  if (error?.code === 'SDK_MISSING') {
    return sessionError('SDK_MISSING', SDK_MISSING_MESSAGE, { cause: error })
  }
  if (error?.code === 'ERR_MODULE_NOT_FOUND' || error?.code === 'MODULE_NOT_FOUND'
    || /@whiskeysockets\/baileys/.test(String(error?.message ?? ''))) {
    return sessionError('SDK_MISSING', SDK_MISSING_MESSAGE, { cause: error })
  }
  if (error?.code === 'START_FAILED') return error
  if (error?.code === 'ENOENT' || error?.code === 'EACCES' || error?.code === 'EPERM') {
    return sessionError('AUTH_INVALID',
      'dsh-imi whatsapp: auth state is not readable; re-run the login script',
      { fatal: true, cause: error })
  }
  // Local transient socket/auth-state preparation failures are retryable by the
  // runtime reconnect loop; initial start still throws unconditionally.
  return sessionError('START_FAILED',
    `dsh-imi whatsapp: failed to start (${codeOf(error)})`, { fatal: false, cause: error })
}

function fatalDisconnectError(statusCode) {
  if (statusCode === 401) {
    return sessionError('LOGGED_OUT',
      'dsh-imi whatsapp: linked device was removed from the phone; re-run the login script',
      { fatal: true, statusCode })
  }
  if (statusCode === 405) {
    return sessionError('VERSION_REJECTED',
      'dsh-imi whatsapp: WhatsApp rejected the Web client version (405); '
      + 'upgrade @whiskeysockets/baileys or set webVersion',
      { fatal: true, statusCode })
  }
  return sessionError('CONNECTION_REPLACED',
    'dsh-imi whatsapp: connection replaced by another session using the same auth directory (440)',
    { fatal: true, statusCode })
}

/**
 * Create one socket attempt. It never waits for `open`; `start()` only checks
 * auth, loads the SDK, creates the socket and attaches listeners, then returns.
 */
export function createWhatsappSession({
  authDir,
  webVersion,
  logger,
  onOpen,
  onClose,
  onMessage,
  checkAuth = assertLinkedAuthDir,
  loadBaileys: loadSdk = loadBaileys,
  loadAuthState,
  makeSocket,
  hardenAuthDir = hardenAuthDirectory,
} = {}) {
  if (typeof authDir !== 'string' || !authDir) {
    throw new TypeError('createWhatsappSession: authDir must be a non-empty string')
  }
  if (!logger) throw new TypeError('createWhatsappSession: logger is required')
  if (typeof loadSdk !== 'function') {
    throw new TypeError('createWhatsappSession: loadBaileys must be a function')
  }
  if (typeof checkAuth !== 'function' || typeof hardenAuthDir !== 'function') {
    throw new TypeError('createWhatsappSession: auth helpers must be functions')
  }

  let started = false
  let closed = false
  let opened = false
  let closePromise = null
  let socket = null
  let saveChain = Promise.resolve()
  let closeNotified = false
  const listeners = []

  const log = (level, message) => {
    try {
      logger?.[level]?.(`${TAG} ${message}`)
    } catch {
      // logging must never break the backend
    }
  }

  const notifyClose = (info) => {
    if (closeNotified) return
    closeNotified = true
    try {
      onClose?.(info)
    } catch (error) {
      log('warn', `close handler failed (${codeOf(error)})`)
    }
  }

  const fail = (error) => {
    if (closed || closeNotified) return
    opened = false
    notifyClose({
      fatal: error?.fatal === true,
      code: error?.code ?? 'ERROR',
      statusCode: error?.statusCode ?? null,
    })
  }

  const removeListeners = () => {
    const current = socket
    if (!current?.ev) return
    for (const [event, handler] of listeners.splice(0)) {
      try {
        if (typeof current.ev.off === 'function') current.ev.off(event, handler)
        else if (typeof current.ev.removeListener === 'function') {
          current.ev.removeListener(event, handler)
        }
      } catch {
        // listener cleanup must not block shutdown
      }
    }
  }

  const onSocket = (current, event, handler) => {
    current.ev.on(event, handler)
    listeners.push([event, handler])
  }

  async function closeInternal() {
    if (closePromise) return closePromise
    closed = true
    opened = false
    removeListeners()
    closePromise = (async () => {
      try {
        await withTimeout(saveChain.catch(() => undefined), CLOSE_TIMEOUT_MS)
      } catch {
        // credential save is bounded; close still proceeds
      }
      if (socket && typeof socket.end === 'function') {
        try {
          await withTimeout(Promise.resolve(socket.end(undefined)), CLOSE_TIMEOUT_MS)
        } catch (error) {
          log('warn', `socket end failed (${codeOf(error)})`)
        }
      }
    })()
    return closePromise
  }

  function queueSaveCreds(saveCreds) {
    if (closed) return
    saveChain = saveChain
      .then(async () => {
        await saveCreds()
        await hardenAuthDir(authDir)
      })
      .catch((error) => {
        log('warn', `credential save failed (${codeOf(error)})`)
      })
  }

  function handleConnectionUpdate(update) {
    if (closed) return
    if (typeof update?.qr === 'string' && update.qr) {
      // Never store or log the QR value. Runtime users must run the login script.
      fail(sessionError('NOT_LINKED',
        'dsh-imi whatsapp: WhatsApp is not linked; run the login script', { fatal: true }))
      return
    }
    if (update?.connection === 'open') {
      const identity = socket?.user?.id ? socket.user : state?.creds?.me
      if (!identity || typeof identity.id !== 'string' || !identity.id.trim()) {
        fail(sessionError('ACCOUNT_INVALID',
          'dsh-imi whatsapp: WhatsApp did not return a valid linked account; '
          + 're-run the login script', { fatal: true }))
        return
      }
      opened = true
      try {
        onOpen?.(identity)
      } catch (error) {
        fail(sessionError('INTERNAL',
          'dsh-imi whatsapp: open handler failed', { fatal: true, cause: error }))
      }
      return
    }
    if (update?.connection === 'close') {
      const statusCode = disconnectStatusCode(update.lastDisconnect?.error)
      if (isFatalDisconnectStatus(statusCode)) {
        fail(fatalDisconnectError(statusCode))
        return
      }
      fail(sessionError('CONNECTION_CLOSED',
        'dsh-imi whatsapp: connection closed', { fatal: false, statusCode }))
    }
  }

  function handleMessagesUpsert(payload) {
    if (closed || !opened) return
    if (payload?.type !== 'notify') return
    for (const message of Array.isArray(payload.messages) ? payload.messages : []) {
      try {
        onMessage?.(message)
      } catch (error) {
        log('warn', `inbound handler failed (${codeOf(error)})`)
      }
    }
  }

  let state = null

  return {
    get user() {
      return socket?.user ?? null
    },

    async start() {
      if (started) throw new Error('dsh-imi whatsapp: session already started')
      if (closed) throw new Error('dsh-imi whatsapp: session already closed')
      started = true
      try {
        try {
          await checkAuth(authDir)
        } catch (error) {
          if (error?.code === 'AUTH_MISSING' || error?.code === 'AUTH_INVALID') throw error
          throw sessionError('AUTH_INVALID',
            'dsh-imi whatsapp: auth state is not readable; re-run the login script',
            { fatal: true, cause: error })
        }
        await hardenAuthDir(authDir)
        const sdk = await loadSdk()
        const authLoader = loadAuthState ?? sdk?.useMultiFileAuthState
        const socketFactory = makeSocket ?? sdk?.default ?? sdk?.makeWASocket
        if (typeof authLoader !== 'function' || typeof socketFactory !== 'function') {
          throw sessionError('SDK_MISSING', SDK_MISSING_MESSAGE)
        }
        let loaded
        try {
          loaded = await authLoader(authDir)
        } catch (error) {
          throw sessionError('AUTH_INVALID',
            'dsh-imi whatsapp: auth state could not be loaded; re-run the login script',
            { fatal: true, cause: error })
        }
        state = loaded?.state
        if (!state || typeof loaded?.saveCreds !== 'function') {
          throw sessionError('AUTH_INVALID',
            'dsh-imi whatsapp: auth state could not be loaded; re-run the login script',
            { fatal: true })
        }
        wrapAuthStateHarden(state, { authDir, hardenAuthDir, logger })
        socket = await socketFactory(socketOptions(sdk, state, webVersion))
        if (!socket?.ev || typeof socket.ev.on !== 'function'
          || typeof socket.sendMessage !== 'function' || typeof socket.end !== 'function') {
          throw sessionError('START_FAILED', 'dsh-imi whatsapp: invalid Baileys socket',
            { fatal: true })
        }
        onSocket(socket, 'connection.update', handleConnectionUpdate)
        onSocket(socket, 'creds.update', () => queueSaveCreds(loaded.saveCreds))
        onSocket(socket, 'messages.upsert', handleMessagesUpsert)
      } catch (error) {
        started = false
        await closeInternal()
        throw normalizeStartError(error)
      }
    },

    async sendText(jid, text, { messageId } = {}) {
      if (closed || !opened || !socket) {
        throw sessionError('NOT_CONNECTED', 'dsh-imi whatsapp: session is not connected',
          { fatal: false })
      }
      if (typeof jid !== 'string' || !jid || typeof text !== 'string' || !text) {
        throw new TypeError('sendText: jid and text are required')
      }
      return socket.sendMessage(jid, { text }, messageId ? { messageId } : undefined)
    },

    close() {
      return closeInternal()
    },
  }
}
