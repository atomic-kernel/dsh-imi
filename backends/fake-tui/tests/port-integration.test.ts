import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'
import type { GroupMessage } from '../src/protocol/index.js'
import { bubbleToText, textBubble } from '../../shared/src/bubble.js'
import type { Bubble } from '../../../src/backends.js'
import { registerPeer, silentLogger, startServer, waitFor } from './helpers.js'

const USER_ENV = 'DSH_IMI_USERNAME'
const PASS_ENV = 'DSH_IMI_PASSWORD'

/** Points the default credential variables at the bot account for one test. */
function setBotEnv(t: TestContext): void {
  const previous = { user: process.env[USER_ENV], pass: process.env[PASS_ENV] }
  process.env[USER_ENV] = 'dshbot'
  process.env[PASS_ENV] = 'botpass1234'
  t.after(() => {
    if (previous.user === undefined) delete process.env[USER_ENV]
    else process.env[USER_ENV] = previous.user
    if (previous.pass === undefined) delete process.env[PASS_ENV]
    else process.env[PASS_ENV] = previous.pass
  })
}

function botMessagesIn(alice: Awaited<ReturnType<typeof registerPeer>>): GroupMessage[] {
  return alice.events.flatMap((event) => {
    const message = (event.data as { message?: GroupMessage }).message
    return event.event === 'message.new' && message?.senderUsername === 'dshbot' ? [message] : []
  })
}

test('the real backend, the real server and a protocol client work end to end', async (t) => {
  const server = await startServer(t)
  // The bot account must exist before dsh starts: the backend only logs in, it never registers.
  const bot = await registerPeer(server, 'dshbot', 'botpass1234')
  bot.connection.close()
  const alice = await registerPeer(server, 'alice')
  t.after(() => alice.connection.close())
  const { group } = await alice.connection.request<{ group: { id: string } }>('groups.create', { name: '验收' })
  await alice.connection.request('groups.invite', { groupId: group.id, username: 'dshbot' })

  setBotEnv(t)
  const logger = silentLogger()
  const core: string[] = []
  const backend = await import('../src/index.js')
  t.after(() => backend.imi_backend_stop())
  await backend.imi_backend_start({ server: `127.0.0.1:${server.port}` }, { logger, input: (bubble: Bubble) => void core.push(bubbleToText(bubble)), stage: async () => '' })
  await waitFor(() => logger.entries.some((entry) => entry.message.includes('已登录：@dshbot')))
  await waitFor(() =>
    alice.events.some((event) => event.event === 'presence.changed' && (event.data as { username?: string }).username === 'dshbot'),
  )

  // A group message that really mentions the bot reaches the core with the mention stripped.
  await alice.connection.request('messages.send', { groupId: group.id, text: '@dshbot hello core' })
  await waitFor(() => core.length === 1)
  assert.equal(core[0], 'hello core')

  // A reply reaches the chat over the wire the core uses.
  assert.equal(await backend.imi_backend_send(textBubble('reply from backend')), true)
  const reply = await waitFor(() => botMessagesIn(alice).find((message) => message.text === 'reply from backend'))
  assert.equal(reply.senderUsername, 'dshbot')
  assert.equal(core.length, 1) // sending never calls input

  // The window command is answered with a receipt and never reaches the core.
  await alice.connection.request('messages.send', { groupId: group.id, text: '@dshbot /set-window-here' })
  await waitFor(() => botMessagesIn(alice).some((message) => message.text === '[窗口] 已固定在此处。'))
  assert.equal(core.length, 1)

  await backend.imi_backend_stop()
  assert.equal(await backend.imi_backend_send(textBubble('after stop')), false)
})
