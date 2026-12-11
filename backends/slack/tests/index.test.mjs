import test from 'node:test'
import assert from 'node:assert/strict'

import * as backend from '../src/index.mjs'
import { BOT_TOKEN, APP_TOKEN, silentLogger } from './helpers.mjs'

const BOT_ENV = 'DSH_IMI_SLACK_TEST_INDEX_BOT'
const APP_ENV = 'DSH_IMI_SLACK_TEST_INDEX_APP'

function setEnv(values) {
  for (const [key, value] of Object.entries(values)) process.env[key] = value
}

function clearEnv() {
  delete process.env[BOT_ENV]
  delete process.env[APP_ENV]
}

test('index: exposes exactly the three backend contract functions', () => {
  assert.deepEqual(Object.keys(backend).sort(), [
    'imi_backend_send',
    'imi_backend_start',
    'imi_backend_stop',
  ])
})

test('index: stop before start is safe and send returns false', async () => {
  assert.equal(await backend.imi_backend_send('hello'), false)
  await backend.imi_backend_stop()
  assert.equal(await backend.imi_backend_send('hello'), false)
})

test('index: start validates context.logger and context.input first', async () => {
  await assert.rejects(
    backend.imi_backend_start({}, {}),
    (error) => {
      assert.equal(error.message, 'imi_backend_start: missing context.logger')
      return true
    },
  )
  await assert.rejects(
    backend.imi_backend_start(undefined, undefined),
    /missing context\.logger/,
  )
  await assert.rejects(
    backend.imi_backend_start({}, { logger: silentLogger() }),
    (error) => {
      assert.equal(error.message, 'imi_backend_start: missing context.input')
      return true
    },
  )
})

test('index: start fails fast on a missing bot token before any network', async () => {
  clearEnv()
  try {
    await assert.rejects(
      backend.imi_backend_start(
        { botTokenEnv: BOT_ENV, appTokenEnv: APP_ENV },
        { logger: silentLogger(), input: () => {} },
      ),
      (error) => {
        assert.match(error.message, /missing bot token/)
        assert.match(error.message, new RegExp(BOT_ENV))
        return true
      },
    )
    await backend.imi_backend_stop()
  } finally {
    clearEnv()
  }
})

test('index: start fails fast on a missing app token before any network', async () => {
  clearEnv()
  setEnv({ [BOT_ENV]: BOT_TOKEN })
  try {
    await assert.rejects(
      backend.imi_backend_start(
        { botTokenEnv: BOT_ENV, appTokenEnv: APP_ENV },
        { logger: silentLogger(), input: () => {} },
      ),
      /missing app token/,
    )
    await backend.imi_backend_stop()
  } finally {
    clearEnv()
  }
})

test('index: start fails fast on invalid local config', async () => {
  clearEnv()
  setEnv({ [BOT_ENV]: BOT_TOKEN, [APP_ENV]: APP_TOKEN })
  try {
    await assert.rejects(
      backend.imi_backend_start(
        {
          botTokenEnv: BOT_ENV,
          appTokenEnv: APP_ENV,
          allowedUsers: ['not-a-slack-id'],
        },
        { logger: silentLogger(), input: () => {} },
      ),
      /allowedUsers/,
    )
    await backend.imi_backend_stop()
  } finally {
    clearEnv()
  }
})

test('index: start does not echo a token on shape errors', async () => {
  clearEnv()
  const secret = 'xoxb-SECRET'
  setEnv({ [BOT_ENV]: secret, [APP_ENV]: APP_TOKEN })
  try {
    await assert.rejects(
      backend.imi_backend_start(
        { botTokenEnv: BOT_ENV, appTokenEnv: APP_ENV },
        { logger: silentLogger(), input: () => {} },
      ),
      (error) => {
        assert.match(error.message, /invalid bot token/)
        assert.doesNotMatch(error.message, /SECRET/)
        return true
      },
    )
    await backend.imi_backend_stop()
  } finally {
    clearEnv()
  }
})
