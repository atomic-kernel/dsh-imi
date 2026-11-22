import test from 'node:test'
import assert from 'node:assert/strict'
import { bindCoreInput } from '../../../src/port.mjs'
import {
  PlainClient,
  makeTempDataDir,
  register,
  silentLogger,
  startTestServer,
  waitFor,
} from './helpers.mjs'

test('index + real port: inbound reaches the core handler and send reaches the output point', async (t) => {
  const { server } = await startTestServer(t)
  const bot = await new PlainClient(server.port).connect()
  const alice = await new PlainClient(server.port).connect()
  t.after(() => {
    bot.close()
    alice.close()
  })
  await register(bot, 'dshbot', '机器人', 'botpass1234')
  await register(alice, 'alice', '爱丽丝', 'pass1234')
  const { group } = await alice.request('groups.create', { name: '研发' })
  await bot.request('groups.join', { groupId: group.id })
  bot.close()

  const oldUser = process.env.DSH_IMI_USERNAME
  const oldPass = process.env.DSH_IMI_PASSWORD
  process.env.DSH_IMI_USERNAME = 'dshbot'
  process.env.DSH_IMI_PASSWORD = 'botpass1234'

  const logger = silentLogger()
  const core = []
  const unbind = bindCoreInput((text) => core.push(text), logger)
  const { imi_backend_start, imi_backend_stop, imi_backend_send } = await import('../src/index.mjs')

  try {
    await imi_backend_start(
      { server: `${server.host}:${server.port}` },
      { logger },
    )
    await waitFor(
      () => alice.events.some((frame) =>
        frame.e === 'presence.changed' &&
        frame.data?.username === 'dshbot' &&
        frame.data?.state === 'online'),
      4000,
    )

    await alice.request('messages.send', { groupId: group.id, text: '@dshbot hello core' })
    await waitFor(() => core.length === 1, 4000)
    assert.equal(core[0], 'hello core')

    assert.equal(await imi_backend_send('reply from backend'), true)
    assert.equal(core.length, 1, 'send must not call imi_core_input')
    await waitFor(
      () => alice.events.some((frame) =>
        frame.e === 'message.new' && frame.data?.message?.text === 'reply from backend'),
      4000,
    )
  } finally {
    await imi_backend_stop()
    unbind()
    if (oldUser === undefined) delete process.env.DSH_IMI_USERNAME
    else process.env.DSH_IMI_USERNAME = oldUser
    if (oldPass === undefined) delete process.env.DSH_IMI_PASSWORD
    else process.env.DSH_IMI_PASSWORD = oldPass
  }

  assert.equal(await imi_backend_send('after stop'), false)
})
