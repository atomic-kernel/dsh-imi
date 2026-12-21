import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { freePort, silentLogger, waitFor, type TestLogger } from './helpers.js'
import { textBubble } from '../../shared/src/bubble.js'

const USER_ENV = 'DSH_IMI_USERNAME'
const PASS_ENV = 'DSH_IMI_PASSWORD'

function setEnv(t: TestContext, username = 'dshbot', password = 'botpass1234'): void {
  const previous = { user: process.env[USER_ENV], pass: process.env[PASS_ENV] }
  process.env[USER_ENV] = username
  process.env[PASS_ENV] = password
  t.after(() => {
    if (previous.user === undefined) delete process.env[USER_ENV]
    else process.env[USER_ENV] = previous.user
    if (previous.pass === undefined) delete process.env[PASS_ENV]
    else process.env[PASS_ENV] = previous.pass
  })
}

test('index: the module exports exactly the three contract functions', async () => {
  const module = await import('../src/index.js')
  assert.deepEqual(Object.keys(module).sort(), ['imi_backend_send', 'imi_backend_start', 'imi_backend_stop'])
})

test('index: importing the module opens no connection and touches no file', async () => {
  const resources = (): string[] => process.getActiveResourcesInfo().filter((name) => /TCP|FS/.test(name)).sort()
  const before = resources()
  await import(`../src/index.js?import-probe=${Date.now()}`) // a second instance: nothing else may have happened
  assert.deepEqual(resources(), before)
})

test('index: a missing logger or input fails start with the contract message', async () => {
  const { imi_backend_start, imi_backend_stop } = await import('../src/index.js')
  await assert.rejects(imi_backend_start({}, {}), (error: unknown) => error instanceof Error && error.message === 'imi_backend_start: missing context.logger')
  await assert.rejects(
    imi_backend_start({}, { logger: silentLogger() }),
    (error: unknown) => error instanceof Error && error.message === 'imi_backend_start: missing context.input',
  )
  await assert.rejects(
    imi_backend_start({}, { logger: silentLogger(), input: () => {} }),
    (error: unknown) => error instanceof Error && error.message === 'imi_backend_start: missing context.stage',
  )
  await imi_backend_stop()
})

test('index: config errors name the key or the variable and never the password', async (t) => {
  const { imi_backend_start, imi_backend_stop } = await import('../src/index.js')
  setEnv(t)
  const context = { logger: silentLogger(), input: () => {}, stage: async () => '' }
  const failsWith = (config: unknown, expected: RegExp | ((message: string) => boolean)): Promise<unknown> =>
    assert.rejects(imi_backend_start(config, context), (error: unknown) => error instanceof Error && (expected instanceof RegExp ? expected.test(error.message) : expected(error.message)))
  await failsWith({ server: 'bad' }, /"server"/)
  await failsWith({ server: '127.0.0.1:1', allowedUsers: 'alice' }, /"allowedUsers"/)
  delete process.env[PASS_ENV]
  await failsWith({ server: '127.0.0.1:1' }, (message) => message.includes(`"${PASS_ENV}"`) && !message.includes('botpass1234'))
  process.env[PASS_ENV] = 'botpass1234'
  process.env[USER_ENV] = 'Bad Name'
  await failsWith({ server: '127.0.0.1:1' }, /invalid bot username/)
  await imi_backend_stop()
})

test('index: start returns before the connection exists, a second start throws, stop is safe', async (t) => {
  const { imi_backend_start, imi_backend_stop, imi_backend_send } = await import('../src/index.js')
  setEnv(t)
  const logger = silentLogger()
  const context = { logger, input: () => {}, stage: async () => '' }
  const config = { server: `127.0.0.1:${await freePort()}` } // nothing listens: start must still return at once
  const started = Date.now()
  await imi_backend_start(config, context)
  assert.ok(Date.now() - started < 500)
  await assert.rejects(imi_backend_start(config, context), /already started/)
  assert.equal(await imi_backend_send(textBubble('before login and without a window')), false)
  await waitForRetryWarning(logger) // the background loop is running and reporting
  await imi_backend_stop()
  await imi_backend_stop()
  assert.equal(await imi_backend_send(textBubble('after stop')), false)
})

test('index: send without a start is false and stop is a no-op', async () => {
  const fresh = await import(`../src/index.js?fresh=${Date.now()}`)
  assert.equal(await fresh.imi_backend_send(textBubble('x')), false)
  await fresh.imi_backend_stop()
  assert.equal(await fresh.imi_backend_send(textBubble('y')), false)
})

function waitForRetryWarning(logger: TestLogger): Promise<boolean> {
  return waitFor(() => logger.entries.some((entry) => entry.message.includes('毫秒后重连')))
}
