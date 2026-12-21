import assert from 'node:assert/strict'
import test from 'node:test'
import { createRuntime } from '../src/runtime.js'
import { bubbleToText } from '../../shared/src/bubble.js'
import { createFakeClient, emitGroup, silentLogger } from './helpers.js'

test('runtime: start twice throws, stop is idempotent, and send after stop is false', async () => {
  const fake = createFakeClient()
  const runtime = createRuntime({
    config: { host: '127.0.0.1', port: 7474, username: 'dshbot', password: 'botpass1234', allowedUsers: [] },
    logger: silentLogger(),
    input: () => {},
    createClient: fake.createClient,
  })
  await runtime.start()
  await assert.rejects(runtime.start(), /already started/)
  fake.login()
  emitGroup(fake)
  assert.equal(await runtime.send('ok'), true)
  await runtime.stop()
  await runtime.stop()
  assert.equal(fake.state.stopped, true)
  assert.equal(await runtime.send('later'), false)
})

test('runtime: input that throws or rejects only produces a warning', async () => {
  const logger = silentLogger()
  const calls: string[] = []
  const fake = createFakeClient()
  const runtime = createRuntime({
    config: { host: '127.0.0.1', port: 7474, username: 'dshbot', password: 'botpass1234', allowedUsers: [] },
    logger,
    input: (bubble) => {
      const text = bubbleToText(bubble)
      calls.push(text)
      if (text === 'throws') throw new Error('core is closed')
      return Promise.reject(new Error('core is closed'))
    },
    createClient: fake.createClient,
  })
  await runtime.start()
  fake.login()
  emitGroup(fake, { id: 'm1', text: '@dshbot throws' })
  emitGroup(fake, { id: 'm2', text: '@dshbot rejects' })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, ['throws', 'rejects']) // both were delivered; neither broke the runtime
  assert.equal(logger.entries.filter((entry) => entry.level === 'warn').length, 2)
  assert.equal(await runtime.send('still working'), true)
})
