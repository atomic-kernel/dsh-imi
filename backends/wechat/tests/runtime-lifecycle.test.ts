import { bubbleToText, textBubble } from '../../shared/src/bubble.js'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'

import { parseCredentials } from '../src/config.js'
import { createRuntime } from '../src/runtime.js'
import { STARTUP_SKEW_MS } from '../src/runtime.js'
import {
  createClock, createFakeApi, createLogger, createTestRuntime, credentialsJson, errors, hangs,
  OWNER, OTHER, settle, START_MS, tempDirFor, userMessage,
} from './helpers.js'

/** A private message created `ms` before (negative) or after the moment the runtime started. */
const at = (ms: number, options: Parameters<typeof userMessage>[0] = {}): Record<string, unknown> =>
  userMessage({ createTimeMs: START_MS + ms, ...options })

test('lifecycle: a finished send leaves no deadline timer behind: the process exits right after stop', async (t) => {
  // Runs with the real clock in a child process, so a lingering 60-second
  // timer would show up as a slow exit.
  const dir = await tempDirFor(t, 'dsh-imi-wechat-exit-')
  const script = join(dir, 'exit-check.mjs')
  const runtimeUrl = new URL('../src/runtime.ts', import.meta.url).href
  const apiUrl = new URL('../src/api.ts', import.meta.url).href
  // The generated script imports .ts sources in a child process, which needs the
  // tsx loader; resolve it here because the bare specifier would resolve from the child's cwd.
  const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href
  await writeFile(script, `
    import { createRuntime } from ${JSON.stringify(runtimeUrl)}
    import { IlinkError } from ${JSON.stringify(apiUrl)}
    const credentials = { botToken: 't', botId: 'bot@im.bot', ownerUserId: 'owner@im.wechat', baseUrl: 'https://ilinkai.weixin.qq.com/' }
    let first = true
    const api = {
      async getUpdates({ signal }) {
        if (first) {
          first = false
          return { msgs: [{ message_type: 1, message_id: 'm1', from_user_id: 'owner@im.wechat', context_token: 'c', item_list: [{ type: 1, text_item: { text: 'hi' } }] }], cursor: 'c1' }
        }
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new IlinkError('aborted', 'aborted')), { once: true }))
      },
      async sendText() { return {} },
      async notifyStart() {},
      async notifyStop() {},
    }
    const runtime = createRuntime({
      config: { allowedUsers: [] },
      credentials, logger: { info() {}, warn() {} }, input() {}, stage: async () => '', api,
    })
    await runtime.start()
    await new Promise((resolve) => setImmediate(resolve))
    if (!(await runtime.send([{ type: 'text', text: 'done' }]))) process.exitCode = 3
    await runtime.stop()
    process.stdout.write('stopped\\n')
  `)
  const began = Date.now()
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', tsxLoader, script], { timeout: 15_000 })
  assert.equal(stdout, 'stopped\n')
  assert.ok(Date.now() - began < 10_000, `the child took ${Date.now() - began}ms to exit`)
})

test('lifecycle: start notifies the platform, logs, and polls once from an empty cursor', async (t) => {
  const h = await createTestRuntime(t)
  await h.runtime.start()
  assert.equal(h.fake.notifyStartCalls, 1)
  assert.ok(h.info.some((line) => line.includes('已开始轮询')))
  assert.deepEqual(h.fake.polls, [''])
  assert.equal(await h.runtime.start().then(() => 'resolved', (error: Error) => error.message), 'dsh-imi wechat: runtime already started')
})

test('lifecycle: a stale token at start fails the start with the recovery hint and no notifystop afterwards', async (t) => {
  const h = await createTestRuntime(t)
  h.fake.setNotifyStart(async () => {
    throw errors.stale()
  })
  await assert.rejects(h.runtime.start(), (error: Error) => {
    assert.match(error.message, /-14/)
    assert.ok(error.message.includes('重启 dsh'))
    assert.ok(error.message.includes('login.js'))
    assert.ok(error.message.includes('DSH_IMI_WECHAT_CREDENTIALS'), 'the hint says where the new credentials go')
    return true
  })
  await h.runtime.stop()
  assert.equal(h.fake.notifyStopCalls, 0)
  assert.equal(h.fake.polls.length, 0)
})

test('lifecycle: a network failure of notifystart only warns; polling starts anyway', async (t) => {
  const h = await createTestRuntime(t)
  h.fake.setNotifyStart(async () => {
    throw errors.network()
  })
  await h.runtime.start()
  assert.equal(h.fake.polls.length, 1)
  assert.equal(h.warn.filter((line) => line.includes('notifystart')).length, 1)
})

test('lifecycle: poll failures back off 1s, 2s, 4s… with a warning each, then recover', async (t) => {
  const h = await createTestRuntime(t)
  await h.runtime.start()
  h.fake.pushError(errors.network())
  await settle()
  assert.equal(h.fake.polls.length, 1)
  await h.clock.advance(999)
  assert.equal(h.fake.polls.length, 1)
  await h.clock.advance(1)
  assert.equal(h.fake.polls.length, 2)

  h.fake.pushError(errors.http(502))
  await settle()
  await h.clock.advance(1_999)
  assert.equal(h.fake.polls.length, 2)
  await h.clock.advance(1)
  assert.equal(h.fake.polls.length, 3)

  h.fake.pushError(errors.invalid())
  await settle()
  await h.clock.advance(4_000)
  assert.equal(h.fake.polls.length, 4)
  assert.equal(h.warn.filter((line) => line.includes('getupdates')).length, 3)

  h.fake.push([userMessage({ text: 'back' })])
  await settle()
  assert.deepEqual(h.inputs, ['back'])
  h.fake.pushError(errors.network())
  await settle()
  await h.clock.advance(1_000)
  assert.equal(h.fake.polls.length, 6, 'the backoff restarts from one second after a success')
})

test('lifecycle: backoff is capped at 30 seconds', async (t) => {
  const h = await createTestRuntime(t)
  await h.runtime.start()
  for (let i = 0; i < 6; i += 1) h.fake.pushError(errors.network())
  await settle()
  for (const ms of [1_000, 2_000, 4_000, 8_000, 16_000]) await h.clock.advance(ms)
  assert.equal(h.fake.polls.length, 6)
  await h.clock.advance(29_999)
  assert.equal(h.fake.polls.length, 6)
  await h.clock.advance(1)
  assert.equal(h.fake.polls.length, 7)
})

test('lifecycle: ret=-14 from polling stops the loop, closes the gate and logs the hint', async (t) => {
  const h = await createTestRuntime(t)
  await h.runtime.start()
  h.fake.push([userMessage({ text: 'pin me' })])
  await settle()
  h.fake.pushError(errors.stale())
  await settle()
  await h.clock.advance(60_000)
  assert.equal(h.fake.polls.length, 2, 'no further polls after -14')
  assert.equal(await h.runtime.send(textBubble('blocked')), false)
  assert.equal(h.fake.sent.length, 0)
  assert.ok(h.warn.some((line) => line.includes('-14') && line.includes('login.js')))
  h.fake.push([userMessage({ text: 'late' })])
  await settle()
  assert.deepEqual(h.inputs, ['pin me'], 'nothing is delivered once polling stopped')
})

test('lifecycle: the cursor advances in memory before messages are handled and is reused on the next poll', async (t) => {
  const h = await createTestRuntime(t)
  await h.runtime.start()
  h.fake.push([userMessage({ text: 'one' })])
  await settle()
  assert.equal(h.fake.polls[1], 'cursor-1')
  h.fake.push([userMessage({ text: 'two' })])
  await settle()
  assert.equal(h.fake.polls[2], 'cursor-2')
  await h.runtime.stop()
})

test('lifecycle: every instance starts from an empty cursor, and a dropped batch still advances it', async (t) => {
  const h = await createTestRuntime(t)
  await h.runtime.start()
  assert.deepEqual(h.fake.polls, [''])
  h.fake.push([at(-120_000, { text: 'backlog' })])
  await settle()
  assert.deepEqual(h.inputs, [])
  assert.deepEqual(h.fake.polls, ['', 'cursor-1'], 'the cursor moves past the dropped batch, so it is never fetched again')
})

test('lifecycle: an empty poll that returns immediately is followed by a one-second pause', async (t) => {
  const h = await createTestRuntime(t)
  await h.runtime.start()
  h.fake.push([])
  await settle()
  assert.equal(h.fake.polls.length, 1)
  await h.clock.advance(999)
  assert.equal(h.fake.polls.length, 1)
  await h.clock.advance(1)
  assert.equal(h.fake.polls.length, 2)
})

test('lifecycle: stop aborts the poll, delivers nothing afterwards and notifies the platform', async (t) => {
  const h = await createTestRuntime(t)
  await h.runtime.start()
  h.fake.push([userMessage({ text: 'before' })])
  await settle()
  await h.runtime.stop()
  assert.equal(h.fake.notifyStopCalls, 1)
  h.fake.push([userMessage({ text: 'after' })])
  await settle()
  assert.deepEqual(h.inputs, ['before'])
  await h.runtime.stop()
  assert.equal(h.fake.notifyStopCalls, 1, 'stop is idempotent')
})

test('lifecycle: stop before start never calls notifystop; a failing notifystop only warns', async (t) => {
  const h = await createTestRuntime(t)
  await h.runtime.stop()
  assert.equal(h.fake.notifyStopCalls, 0)
  const other = await createTestRuntime(t)
  await other.runtime.start()
  other.fake.setNotifyStop(async () => {
    throw errors.network()
  })
  await other.runtime.stop()
  assert.equal(other.fake.notifyStopCalls, 1)
  assert.ok(other.warn.some((line) => line.includes('notifystop')))
})

test('lifecycle: an in-flight receipt is abandoned on stop', async (t) => {
  const h = await createTestRuntime(t)
  await h.runtime.start()
  h.fake.setSend(hangs)
  h.fake.push([userMessage({ text: '/set-window-here' })])
  await settle(2)
  assert.equal(h.fake.sent.length, 1)
  await h.runtime.stop()
  assert.equal(h.fake.sent[0]!.signal.aborted, true)
  assert.equal(await h.runtime.send(textBubble('after stop')), false)
})

test('lifecycle: messages created before startup are dropped with one info per batch; recent and new ones are processed', async (t) => {
  const h = await createTestRuntime(t)
  await h.runtime.start()
  h.fake.push([at(-STARTUP_SKEW_MS - 1, { text: 'backlog' }), at(-30_000, { text: 'recent' }), at(1_000, { text: 'new' })])
  await settle()
  assert.deepEqual(h.inputs, ['recent', 'new'])
  const drops = (): string[] => h.info.filter((line) => line.includes('已丢弃'))
  assert.deepEqual(drops(), ['[dsh-imi:backend:wechat] 已丢弃 1 条启动前到达的消息；dsh 不在线时收到的消息需要重发'])

  h.fake.push([at(-3_600_000, { text: 'older' })])
  await settle()
  assert.deepEqual(h.inputs, ['recent', 'new'])
  assert.equal(drops().length, 2, 'one line per batch with drops')

  h.fake.push([at(5_000, { text: 'live only' })])
  await settle()
  assert.deepEqual(h.inputs, ['recent', 'new', 'live only'])
  assert.equal(drops().length, 2, 'a batch without drops logs nothing')
})

test('lifecycle: a dropped backlog message does not pin the window, warn about allowedUsers, or spend reply budget', async (t) => {
  const h = await createTestRuntime(t, { allowedUsers: [OWNER] })
  await h.runtime.start()
  h.fake.push([at(-120_000, { from: OTHER, text: 'who is there?' }), at(-120_000, { text: '/set-window-here' })])
  await settle()
  assert.deepEqual(h.inputs, [])
  assert.equal(h.fake.sent.length, 0, 'no receipt for a stale command')
  assert.equal(h.warn.some((line) => line.includes('not in allowedUsers')), false)
  assert.equal(await h.runtime.send(textBubble('unpinned')), false, 'nothing is pinned yet')

  h.fake.push([at(1_000, { text: 'hello' })])
  await settle()
  assert.deepEqual(h.inputs, ['hello'])
  assert.equal(await h.runtime.send(textBubble('reply')), true)
  assert.equal(h.fake.sent[0]!.toUserId, OWNER)
})

test('lifecycle: a message without create_time_ms is processed and warned about once', async (t) => {
  const h = await createTestRuntime(t)
  await h.runtime.start()
  h.fake.push([userMessage({ text: 'no time', createTimeMs: null }), userMessage({ text: 'no time either', createTimeMs: null }), at(-120_000, { text: 'backlog' })])
  await settle()
  assert.deepEqual(h.inputs, ['no time', 'no time either'])
  assert.equal(h.warn.filter((line) => line.includes('create_time_ms')).length, 1)
})

test('lifecycle: two instances built from different environment values keep their own credentials, cursor and window', async (t) => {
  // Acceptance criterion 4 of the requirement: each instance parses its own
  // environment value and nothing is shared between them.
  const instance = (name: string) => {
    const fake = createFakeApi()
    const { logger } = createLogger()
    const inputs: string[] = []
    const clock = createClock()
    const runtime = createRuntime({
      config: { allowedUsers: [] },
      credentials: parseCredentials(credentialsJson({
        bot_token: `token-${name}`, ilink_bot_id: `${name}@im.bot`, ilink_user_id: `${name}@im.wechat`, baseurl: `https://${name}.weixin.qq.com/`,
      })),
      logger,
      input: (bubble) => {
        inputs.push(bubbleToText(bubble))
      },
      api: fake.api,
      stage: async () => '',
      clock,
    })
    t.after(() => runtime.stop())
    return { runtime, fake, clock, inputs }
  }
  const a = instance('a')
  const b = instance('b')
  await a.runtime.start()
  await b.runtime.start()
  assert.deepEqual(a.fake.pollAuth, [{ baseUrl: 'https://a.weixin.qq.com/', token: 'token-a' }])
  assert.deepEqual(b.fake.pollAuth, [{ baseUrl: 'https://b.weixin.qq.com/', token: 'token-b' }])

  a.fake.push([at(1_000, { from: 'a@im.wechat', text: 'for a' })])
  await settle()
  assert.deepEqual(a.inputs, ['for a'])
  assert.deepEqual(b.inputs, [])
  a.fake.push([at(2_000, { from: 'a@im.wechat', text: 'for a again' })])
  await settle()
  assert.deepEqual(a.fake.polls, ['', 'cursor-1', 'cursor-2'], "A's next poll carries A's second cursor")

  assert.equal(await a.runtime.send(textBubble('to a')), true)
  assert.equal(a.fake.sent.length, 1)
  assert.equal(a.fake.sent[0]!.token, 'token-a')
  assert.equal(a.fake.sent[0]!.baseUrl, 'https://a.weixin.qq.com/')
  assert.equal(a.fake.sent[0]!.toUserId, 'a@im.wechat')
  assert.equal(b.fake.sent.length, 0)
  assert.equal(await b.runtime.send(textBubble('to b')), false, 'B has no window yet')

  // A cursor that the instances shared would already hold A's 'cursor-2'. A poll of
  // B that fails brings no batch, so it cannot overwrite the cursor: B's retry must
  // still send B's own (empty) cursor. (A batch for B would not do: it sets the
  // cursor to B's first one in both implementations.)
  b.fake.pushError(errors.network())
  await settle()
  await b.clock.advance(1_000)
  assert.deepEqual(b.fake.polls, ['', ''], "B retries with its own cursor, not A's")

  b.fake.push([at(1_000, { from: 'b@im.wechat', text: 'for b' })])
  await settle()
  assert.deepEqual(b.fake.polls.at(-1), 'cursor-1', "B's next poll carries B's first cursor")

  assert.equal(await b.runtime.send(textBubble('to b')), true)
  assert.equal(b.fake.sent.length, 1)
  assert.equal(b.fake.sent[0]!.token, 'token-b')
  assert.equal(b.fake.sent[0]!.toUserId, 'b@im.wechat')

  // And the other way round: A's retry sends A's cursor, not the one B just advanced to.
  a.fake.pushError(errors.network())
  await settle()
  await a.clock.advance(1_000)
  assert.deepEqual(a.fake.polls.at(-1), 'cursor-2', "A retries with its own cursor, not B's")

  await a.runtime.stop()
  b.fake.push([at(2_000, { from: 'b@im.wechat', text: 'for b again' })])
  await settle()
  assert.deepEqual(b.inputs, ['for b', 'for b again'], 'B keeps working after A stopped')
  assert.equal(a.fake.notifyStopCalls, 1)
  assert.equal(b.fake.notifyStopCalls, 0)
})
