// The two command-line programs as real processes: a failed start must end the
// process instead of leaving it alive, and a running server must still exit on
// Ctrl+C.

import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { ChatConnection } from '../src/protocol/connection.js'
import { createChatServer } from '../app/chat-server/src/server.js'
import { freePort, quiet, registerPeer, startServer, tempDir, waitFor } from './helpers.js'

const run = promisify(execFile)
const ROOT = fileURLToPath(new URL('..', import.meta.url))
const CLIENT = join(ROOT, 'app/chat-tui/src/main.ts')
const SERVER = join(ROOT, 'app/chat-server/src/main.ts')
// The programs run as child processes are .ts sources. A child does not inherit
// the test process's tsx loader, and the bare specifier `tsx/esm` resolves from
// the child's working directory, so pass the resolved absolute path instead.
const NODE_ARGS = ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href]
// Long enough for a real start, short enough that a process that never exits is caught.
const EXIT_TIMEOUT_MS = 10_000

interface ExecError extends Error {
  code: number | undefined
  killed: boolean | undefined
  stderr: string
}

test('the chat client exits after the server rejects its login or registration', async (t) => {
  const server = await startServer(t)
  const alice = await registerPeer(server, 'alice')
  alice.connection.close()
  const address = ['--server', `127.0.0.1:${server.port}`]

  // Wrong password: the server answers CREDENTIALS and the client must not keep the socket open.
  await assert.rejects(run(process.execPath, [...NODE_ARGS, CLIENT, ...address, '--user', 'alice', '--pass', 'wrong'], { timeout: EXIT_TIMEOUT_MS }), (error: unknown) => {
    const failure = error as ExecError
    return failure.code === 1 && failure.killed !== true && /登录失败：CREDENTIALS/.test(failure.stderr)
  })
  // A username that is already taken: same requirement.
  await assert.rejects(
    run(process.execPath, [...NODE_ARGS, CLIENT, ...address, '--register', '--user', 'alice', '--display', 'x', '--pass', 'pass1234'], { timeout: EXIT_TIMEOUT_MS }),
    (error: unknown) => {
      const failure = error as ExecError
      return failure.code === 1 && failure.killed !== true && /登录失败：USERNAME_TAKEN/.test(failure.stderr)
    },
  )
})

test('the chat server skips --seed with a hint when accounts exist, and still exits on Ctrl+C', async (t) => {
  // The user registered only the bot before starting the server with --seed.
  const dataDir = await tempDir(t)
  const first = await createChatServer({ port: 0, dataDir, logger: quiet })
  const bot = await registerPeer(first, 'dshbot', 'another-password')
  bot.connection.close()
  await first.stop()

  const port = await freePort()
  const child = spawn(process.execPath, [...NODE_ARGS, SERVER, '--port', String(port), '--data', dataDir, '--seed'], { stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    output += chunk
  })
  child.stderr.on('data', (chunk: string) => {
    output += chunk
  })
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  try {
    await waitFor(() => output.includes('客户端：')) // the last startup line
    assert.match(output, /跳过 --seed/)
    assert.doesNotMatch(output, /已创建演示账号/)
    assert.equal(child.exitCode, null) // it keeps serving: the existing accounts are simply used as they are
    const account = await login(port, 'dshbot', 'another-password')
    assert.equal(account.username, 'dshbot')
    assert.equal(child.exitCode, null)
    child.kill('SIGINT')
    const result = await Promise.race([exited, hang()])
    assert.deepEqual(result, { code: 0, signal: null })
    assert.match(output, /收到 SIGINT/)
  } finally {
    clearTimeout(hangTimer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
})

/** Resolves to 'hang' after EXIT_TIMEOUT_MS unless the timer is cleared first. */
let hangTimer: ReturnType<typeof setTimeout> | undefined
function hang(): Promise<'hang'> {
  return new Promise((resolve) => {
    hangTimer = setTimeout(() => resolve('hang'), EXIT_TIMEOUT_MS)
  })
}

/** Logs in over a fresh connection on a server started by another process. */
async function login(port: number, username: string, password: string): Promise<{ username: string }> {
  const connection = new ChatConnection('127.0.0.1', port, { onEvent() {}, onClose() {} })
  try {
    await connection.connect()
    const { account } = await connection.request<{ account: { username: string } }>('auth.login', { username, password })
    return account
  } finally {
    connection.close()
  }
}
