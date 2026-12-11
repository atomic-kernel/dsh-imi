import test from 'node:test'
import assert from 'node:assert/strict'

import * as backend from '../src/index.mjs'
import { FakeWebSocket, silentLogger } from './helpers.mjs'

const ENV_NAME = 'DSH_IMI_DISCORD_INDEX_RACE_TOKEN'

test('index: stop during start rejects start and leaves no running backend', async (t) => {
  const originalWebSocket = globalThis.WebSocket
  globalThis.WebSocket = FakeWebSocket
  process.env[ENV_NAME] = 'TEST.TOKEN.VALUE'
  t.after(() => {
    globalThis.WebSocket = originalWebSocket
    delete process.env[ENV_NAME]
  })

  const starting = backend.imi_backend_start(
    { botTokenEnv: ENV_NAME },
    { logger: silentLogger(), input: () => {} },
  )
  await backend.imi_backend_stop()

  await assert.rejects(starting, /backend stopped during start/)
  assert.equal(await backend.imi_backend_send('x'), false)
  // A real start after the stop is refused by the module guard.
  await assert.rejects(
    backend.imi_backend_start(
      { botTokenEnv: ENV_NAME },
      { logger: silentLogger(), input: () => {} },
    ),
    /backend already stopped/,
  )
})
