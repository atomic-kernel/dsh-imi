import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'

import * as backend from '../src/index.js'
import type { BackendContext } from '../src/index.js'
import { CREDENTIALS_ENV } from '../src/config.js'
import { createLogger, credentialsJson, eventually, OWNER, userMessage } from './helpers.js'

const context = (inputs: string[] = []): BackendContext => {
  const { logger } = createLogger()
  return { logger, input: (text) => void inputs.push(text) }
}

/** Point the credentials variable at `value` (or unset it) for one test; the previous value is restored afterwards. */
function setCredentials(t: TestContext, value: string | undefined): void {
  const previous = process.env[CREDENTIALS_ENV]
  if (value === undefined) delete process.env[CREDENTIALS_ENV]
  else process.env[CREDENTIALS_ENV] = value
  t.after(() => {
    if (previous === undefined) delete process.env[CREDENTIALS_ENV]
    else process.env[CREDENTIALS_ENV] = previous
  })
}

interface Script {
  notifystart?: unknown
  notifystop?: unknown
  sendmessage?: unknown
  /** One batch of messages per `getupdates` call; later calls hang until aborted. */
  updates: unknown[][]
}

/**
 * `createIlinkApi()` reads the global `fetch` when it is called, so replacing
 * `globalThis.fetch` drives the real client — and with it the whole backend —
 * without any network.
 */
function installFetch(t: TestContext): { calls: Array<{ path: string; body?: Record<string, unknown> }>; script: Script } {
  const original = globalThis.fetch
  const calls: Array<{ path: string; body?: Record<string, unknown> }> = []
  const script: Script = { updates: [] }
  let polls = 0
  const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 })
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const path = new URL(input).pathname
    calls.push({ path, body: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined })
    if (path.endsWith('/notifystart')) return json(script.notifystart ?? { ret: 0 })
    if (path.endsWith('/notifystop')) return json(script.notifystop ?? { ret: 0 })
    if (path.endsWith('/sendmessage')) return json(script.sendmessage ?? { ret: 0 })
    if (path.endsWith('/getupdates')) {
      const batch = script.updates[polls]
      polls += 1
      if (batch !== undefined) return json({ ret: 0, msgs: batch, get_updates_buf: `c${polls}` })
      const signal = init?.signal
      return new Promise<Response>((_, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }
    throw new Error(`unexpected request: ${path}`)
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = original
  })
  return { calls, script }
}

const count = (calls: Array<{ path: string }>, suffix: string): number => calls.filter((call) => call.path.endsWith(suffix)).length

test('index: exposes exactly the three backend contract functions', () => {
  assert.deepEqual(Object.keys(backend).sort(), ['imi_backend_send', 'imi_backend_start', 'imi_backend_stop'])
  for (const name of Object.keys(backend)) {
    assert.equal(typeof backend[name as keyof typeof backend], 'function')
  }
})

test('index: stop before start is a no-op and send returns false', async () => {
  assert.equal(await backend.imi_backend_send('hello'), false)
  await backend.imi_backend_stop()
  assert.equal(await backend.imi_backend_send('hello'), false)
})

test('index: start validates context.logger and context.input first', async (t) => {
  setCredentials(t, undefined)
  await assert.rejects(backend.imi_backend_start({}, {} as Partial<BackendContext> as BackendContext), /^Error: imi_backend_start: missing context\.logger$/)
  await assert.rejects(backend.imi_backend_start(undefined, undefined), /missing context\.logger/)
  await assert.rejects(backend.imi_backend_start({}, { ...context(), logger: undefined as unknown as BackendContext['logger'] }), /missing context\.logger/)
  await assert.rejects(backend.imi_backend_start({}, { logger: context().logger } as Partial<BackendContext> as BackendContext), /^Error: imi_backend_start: missing context\.input$/)
  await assert.rejects(backend.imi_backend_start({}, { logger: context().logger, input: 'nope' } as unknown as BackendContext), /missing context\.input/)
})

test('index: an unset credentials variable fails the start with the login command and leaves nothing started', async (t) => {
  const { calls } = installFetch(t)
  setCredentials(t, undefined)
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await assert.rejects(backend.imi_backend_start({}, context()), (error: Error) => {
      assert.match(error.message, /环境变量 DSH_IMI_WECHAT_CREDENTIALS 未设置/)
      assert.ok(error.message.includes('node backends/wechat/login/login.js'))
      return true
    })
    assert.equal(await backend.imi_backend_send('hello'), false, `after failed attempt ${attempt}`)
  }
  assert.equal(calls.length, 0)
})

test('index: an invalid credentials value or config key fails the start without touching the network', async (t) => {
  const { calls } = installFetch(t)
  setCredentials(t, '') // registers the restore hook once; the loop below only changes the value
  for (const bad of ['{ broken', JSON.stringify({ bot_token: 't' }), credentialsJson({ baseurl: 'https://evil.example.com/' })]) {
    process.env[CREDENTIALS_ENV] = bad
    await assert.rejects(backend.imi_backend_start({}, context()), (error: Error) => {
      assert.match(error.message, /环境变量 DSH_IMI_WECHAT_CREDENTIALS /)
      assert.equal(error.message.includes('test-bot-token'), false)
      return true
    })
  }
  await assert.rejects(backend.imi_backend_start({ allowedUsers: 'everyone' }, context()), /invalid config "allowedUsers"/)
  await backend.imi_backend_stop()
  assert.equal(await backend.imi_backend_send('hello'), false)
  assert.equal(calls.length, 0)
})

test('index: the whole path runs against a replaced fetch: start, poll, input, send, stop', async (t) => {
  const { calls, script } = installFetch(t)
  setCredentials(t, credentialsJson())
  script.updates.push([userMessage({ text: 'hello', createTimeMs: Date.now() })])
  const inputs: string[] = []
  const ctx = context(inputs)

  await backend.imi_backend_start({ credentialsFile: '/ignored/wechat.json' }, ctx)
  assert.equal(count(calls, '/notifystart'), 1)
  assert.equal(await backend.imi_backend_send('too early: nothing pinned yet'), false)
  await eventually(() => inputs.length === 1)
  assert.deepEqual(inputs, ['hello'])

  assert.equal(await backend.imi_backend_send('reply'), true)
  const sent = calls.filter((call) => call.path.endsWith('/sendmessage'))
  assert.equal(sent.length, 1)
  const msg = sent[0]!.body!.msg as { to_user_id: string; context_token: string; item_list: Array<{ text_item: { text: string } }> }
  assert.equal(msg.to_user_id, OWNER)
  assert.equal(msg.context_token, 'ctx-1')
  assert.equal(msg.item_list[0]!.text_item.text, 'reply')
  assert.equal(calls.find((call) => call.path.endsWith('/getupdates'))!.body!.get_updates_buf, '')

  await backend.imi_backend_stop()
  assert.equal(count(calls, '/notifystop'), 1)
  assert.equal(await backend.imi_backend_send('after stop'), false)
})

test('index: stop clears the module-level runtime, so a later start works again', async (t) => {
  const { calls } = installFetch(t)
  setCredentials(t, credentialsJson())
  await backend.imi_backend_start({}, context())
  await backend.imi_backend_stop()
  await backend.imi_backend_start({}, context())
  assert.equal(count(calls, '/notifystart'), 2)
  await backend.imi_backend_stop()
  assert.equal(count(calls, '/notifystop'), 2)
})

test('index: a second start while running is rejected as "already started"', async (t) => {
  installFetch(t)
  setCredentials(t, credentialsJson())
  await backend.imi_backend_start({}, context())
  await assert.rejects(backend.imi_backend_start({}, context()), /dsh-imi wechat: backend already started/)
  await backend.imi_backend_stop()
})

test('index: a failed start cleans up and leaves nothing started', async (t) => {
  const { calls, script } = installFetch(t)
  setCredentials(t, credentialsJson())
  script.notifystart = { ret: -14 }
  await assert.rejects(backend.imi_backend_start({}, context()), (error: Error) => {
    assert.match(error.message, /-14/)
    assert.ok(error.message.includes('login.js'))
    assert.ok(error.message.includes(CREDENTIALS_ENV), 'the hint says where to put the new credentials')
    return true
  })
  assert.equal(await backend.imi_backend_send('hello'), false)
  await backend.imi_backend_stop()
  assert.equal(count(calls, '/notifystop'), 0, 'nothing was started, so nothing is stopped on the platform')
  assert.equal(count(calls, '/getupdates'), 0, 'polling never began')

  script.notifystart = { ret: 0 }
  const inputs: string[] = []
  script.updates.push([userMessage({ text: 'after recovery', createTimeMs: Date.now() })])
  await backend.imi_backend_start({}, context(inputs))
  await eventually(() => inputs.length === 1)
  assert.deepEqual(inputs, ['after recovery'])
  await backend.imi_backend_stop()
})

/** Match a static import, a dynamic `import()` and a `require()` of the fs module (`fs`, `node:fs`, `fs/promises`, …). */
const FS_LOADER = [
  /from\s+['"](node:)?fs(\/promises)?['"]/,
  /import\(\s*['"](node:)?fs(\/promises)?['"]/,
  /require\(\s*['"](node:)?fs(\/promises)?['"]/,
]

test('index: neither the backend nor the login script touches the filesystem or ~/.dsh-imi', async () => {
  // Acceptance criteria 2 and 3 of the requirement, as a source check: without
  // loading fs nothing can be written, and no path or directory survives.
  const root = new URL('..', import.meta.url)
  const files: string[] = []
  for (const dir of ['src', 'login']) {
    for (const name of await readdir(new URL(dir, root))) {
      if (name.endsWith('.ts')) files.push(join(dir, name))
    }
  }
  assert.deepEqual(files.sort(), ['login/login.ts', 'src/api.ts', 'src/config.ts', 'src/index.ts', 'src/runtime.ts', 'src/text.ts'])
  for (const file of files) {
    const source = await readFile(new URL(file, root), 'utf8')
    for (const forbidden of [...FS_LOADER, /\.dsh-imi/, /credentialsFile/, /cursorFile/]) {
      assert.equal(forbidden.test(source), false, `${file} matches ${forbidden}`)
    }
  }
})

test('index: the source check catches every way of loading the filesystem module', () => {
  for (const snippet of [
    "import { readFile } from 'node:fs/promises'",
    "import * as fs from 'fs'",
    "const fs = await import('node:fs')",
    "await import('fs/promises')",
    "const fs = require('node:fs')",
  ]) {
    assert.ok(FS_LOADER.some((pattern) => pattern.test(snippet)), `missed: ${snippet}`)
  }
  for (const allowed of ["import { join } from 'node:path'", "import { homedir } from 'node:os'"]) {
    assert.equal(FS_LOADER.some((pattern) => pattern.test(allowed)), false, `false positive: ${allowed}`)
  }
})
