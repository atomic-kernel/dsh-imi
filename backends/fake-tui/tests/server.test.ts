import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import net from 'node:net'
import test from 'node:test'
import { seedDemo } from '../app/chat-server/src/main.js'
import { createChatServer } from '../app/chat-server/src/server.js'
import { ChatConnection } from '../src/protocol/connection.js'
import { ChatError, createLineDecoder, type Account, type DirectConversation, type Group, type GroupMessage, type Message } from '../src/protocol/index.js'
import { loginPeer, quiet, registerPeer, startServer, tempDir, type TestPeer } from './helpers.js'

async function refused(promise: Promise<unknown>, code: string, message?: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof ChatError && error.code === code && (message === undefined || message.test(error.message)))
}

function assertNoSecrets(value: unknown): void {
  const text = JSON.stringify(value)
  assert.equal(text.includes('"salt"'), false)
  assert.equal(text.includes('"hash"'), false)
}

function history(peer: TestPeer, groupId: string): Promise<Message[]> {
  return peer.connection.request<{ messages: Message[] }>('groups.open', { groupId }).then((data) => data.messages)
}

/** A bare connection: no login, every frame readable. */
function openSocket(server: { port: number }): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: server.port })
    socket.setEncoding('utf8')
    socket.once('connect', () => resolve(socket))
    socket.once('error', reject)
  })
}

test('auth: register logs in; duplicates, bad names and wrong passwords are refused; secrets stay off the wire', async (t) => {
  const server = await startServer(t)
  const stranger = new ChatConnection(server.host, server.port, { onEvent() {}, onClose() {} })
  t.after(() => stranger.close())
  await stranger.connect()
  await refused(stranger.request('groups.list'), 'UNAUTHORIZED')

  const alice = await registerPeer(server, 'alice')
  assert.equal(alice.account.username, 'alice')
  assertNoSecrets(alice.account)

  await refused(stranger.request('auth.register', { username: 'alice', displayName: 'x', password: 'pass1234' }), 'USERNAME_TAKEN')
  await refused(stranger.request('auth.register', { username: 'Al', displayName: 'x', password: 'pass1234' }), 'USERNAME_INVALID')
  await refused(stranger.request('auth.register', { username: 'carol', displayName: '', password: 'pass1234' }), 'BAD_REQUEST')
  await refused(stranger.request('auth.register', { username: 'carol', displayName: '卡罗', password: '123' }), 'BAD_REQUEST')
  await refused(stranger.request('auth.login', { username: 'alice', password: 'wrong' }), 'CREDENTIALS')

  const { account } = await stranger.request<{ account: Account }>('auth.login', { username: 'alice', password: 'pass1234' })
  assert.equal(account.id, alice.account.id)
  assertNoSecrets(account)
  assertNoSecrets(alice.events)
})

test('groups: only your own groups are listed; an invite is a join', async (t) => {
  const server = await startServer(t)
  const alice = await registerPeer(server, 'alice')
  const bob = await registerPeer(server, 'bob')
  const carol = await registerPeer(server, 'carol')

  await refused(alice.connection.request('groups.create', { name: '' }), 'GROUP_NAME_INVALID')
  await refused(alice.connection.request('groups.create', { name: 'x'.repeat(41) }), 'GROUP_NAME_INVALID')
  const { group } = await alice.connection.request<{ group: Group }>('groups.create', { name: '研发' })
  assert.deepEqual(group, { id: group.id, name: '研发' })
  assert.deepEqual(await alice.next('group.created'), { group })

  await refused(bob.connection.request('groups.open', { groupId: group.id }), 'NOT_MEMBER')
  assert.deepEqual(await bob.connection.request('groups.list'), { groups: [] })
  assert.equal(await alice.connection.request('groups.invite', { groupId: group.id, username: 'bob' }), undefined)
  assert.deepEqual(await bob.next('group.joined'), { group })
  assert.deepEqual(await bob.connection.request('groups.list'), { groups: [group] })

  await refused(alice.connection.request('groups.invite', { groupId: group.id, username: 'bob' }), 'BAD_REQUEST')
  await refused(alice.connection.request('groups.invite', { groupId: group.id, username: 'nobody' }), 'NOT_FOUND')
  await refused(carol.connection.request('groups.invite', { groupId: group.id, username: 'carol' }), 'NOT_MEMBER')
  await refused(alice.connection.request('groups.invite', { groupId: 'no-such-group', username: 'bob' }), 'NOT_FOUND')

  const opened = await bob.connection.request<{ group: Group; messages: Message[] }>('groups.open', { groupId: group.id })
  assert.deepEqual(Object.keys(opened).sort(), ['group', 'messages']) // no member list on the wire
  assert.deepEqual(opened, { group, messages: [] })
})

test('messages: mentions resolve to group members, everyone in the group is told, and text is validated', async (t) => {
  const server = await startServer(t)
  const alice = await registerPeer(server, 'alice')
  const bob = await registerPeer(server, 'bob')
  const carol = await registerPeer(server, 'carol') // registered, but not in the group
  const { group } = await alice.connection.request<{ group: Group }>('groups.create', { name: '研发' })
  await alice.connection.request('groups.invite', { groupId: group.id, username: 'bob' })

  assert.equal(await alice.connection.request('messages.send', { groupId: group.id, text: 'hello @bob @carol @nobody' }), undefined)
  const sent = ((await alice.next('message.new')) as { message: GroupMessage }).message
  assert.deepEqual(sent.mentions, [bob.account.id]) // carol is not a member
  assert.equal(sent.senderUsername, 'alice')
  assert.equal(((await bob.next('message.new')) as { message: GroupMessage }).message.id, sent.id)
  const opened = await bob.connection.request<{ messages: Message[] }>('groups.open', { groupId: group.id, limit: 1 })
  assert.deepEqual(opened.messages.map((message) => message.id), [sent.id])
  assertNoSecrets(sent)

  await refused(alice.connection.request('messages.send', { groupId: group.id, text: '   ' }), 'TEXT_INVALID')
  await refused(alice.connection.request('messages.send', { groupId: group.id, text: 'x'.repeat(4001) }), 'TEXT_INVALID')
  await refused(alice.connection.request('messages.send', { groupId: group.id, text: 'x', replyTo: 'missing' }), 'REPLY_INVALID')
  await refused(carol.connection.request('messages.send', { groupId: group.id, text: 'x' }), 'NOT_MEMBER')
  await refused(alice.connection.request('messages.send', { groupId: 'no-such-group', text: 'x' }), 'NOT_FOUND')
  await refused(alice.connection.request('messages.send', { text: 'x' }), 'BAD_REQUEST')
})

test('quotes carry the full text of the replied message and never its own quote', async (t) => {
  const server = await startServer(t)
  const alice = await registerPeer(server, 'alice')
  const bob = await registerPeer(server, 'bob')
  const { group } = await alice.connection.request<{ group: Group }>('groups.create', { name: '研发' })
  await alice.connection.request('groups.invite', { groupId: group.id, username: 'bob' })

  await alice.connection.request('messages.send', { groupId: group.id, text: '第一行\n第二行' })
  const first = ((await alice.next('message.new')) as { message: GroupMessage }).message
  await bob.connection.request('messages.send', { groupId: group.id, text: '回复', replyTo: first.id })
  const reply = (await history(alice, group.id))[1]
  assert.deepEqual(reply?.replyTo, { id: first.id, text: '第一行\n第二行' })

  await alice.connection.request('messages.send', { groupId: group.id, text: '回复的回复', replyTo: reply?.id })
  const nested = (await history(alice, group.id))[2]
  assert.deepEqual(nested?.replyTo, { id: reply?.id, text: '回复' }) // only the original text, no accumulated quote
})

test('direct messages: one conversation for both, peer perspectives, privacy and events', async (t) => {
  const server = await startServer(t)
  const alice = await registerPeer(server, 'alice')
  const bob = await registerPeer(server, 'bob')
  const carol = await registerPeer(server, 'carol')

  const opened = await alice.connection.request<{ conversation: DirectConversation; messages: Message[] }>('dm.open', { username: 'bob' })
  const conversation = opened.conversation
  assert.equal(conversation.peer.username, 'bob')
  assert.deepEqual(opened.messages, [])
  assert.equal(await alice.connection.request('dm.send', { conversationId: conversation.id, text: '@bob hi' }), undefined)

  const toBob = (await bob.next('dm.message')) as { conversation: DirectConversation; message: Message & { conversationId: string } }
  assert.equal(toBob.conversation.id, conversation.id)
  assert.equal(toBob.conversation.peer.username, 'alice')
  assert.equal(toBob.message.conversationId, conversation.id)
  assert.equal('mentions' in toBob.message, false) // no mention resolution in direct messages
  const toAlice = (await alice.next('dm.message')) as { conversation: DirectConversation }
  assert.equal(toAlice.conversation.peer.username, 'bob')

  await refused(carol.connection.request('dm.open', { conversationId: conversation.id }), 'NOT_MEMBER')
  await refused(carol.connection.request('dm.send', { conversationId: conversation.id, text: 'intrude' }), 'NOT_MEMBER')
  await refused(alice.connection.request('dm.open', { username: 'alice' }), 'BAD_REQUEST')
  await refused(alice.connection.request('dm.open', { username: 'nobody' }), 'NOT_FOUND')
  await refused(alice.connection.request('dm.open', { conversationId: 'nope' }), 'NOT_FOUND')
  await refused(alice.connection.request('dm.open', {}), 'BAD_REQUEST')

  assert.deepEqual((await bob.connection.request<{ conversations: DirectConversation[] }>('dm.list')).conversations, [toBob.conversation])
  const again = await alice.connection.request<{ messages: Message[] }>('dm.open', { conversationId: conversation.id })
  assert.equal(again.messages.length, 1)
})

test('frames: anything but a request, or unparsable JSON, is answered with BAD_FRAME and the connection is closed', async (t) => {
  const server = await startServer(t)
  const readFrame = (socket: net.Socket): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const decoder = createLineDecoder((frame) => resolve(frame as Record<string, unknown>))
      socket.on('data', (chunk: string) => {
        try {
          decoder.push(chunk)
        } catch (error) {
          reject(error)
        }
      })
    })

  const event = await openSocket(server)
  t.after(() => event.destroy())
  event.write('{"t":"evt","e":"x"}\n')
  assert.equal(((await readFrame(event)).err as { code: string }).code, 'BAD_FRAME')
  await new Promise<void>((resolve) => event.on('close', () => resolve()))

  const garbage = await openSocket(server)
  t.after(() => garbage.destroy())
  garbage.write('not json\n')
  assert.equal(((await readFrame(garbage)).err as { code: string }).code, 'BAD_FRAME')
  await new Promise<void>((resolve) => garbage.on('close', () => resolve()))

  const ping = await openSocket(server)
  t.after(() => ping.destroy())
  ping.write('{"t":"req","rid":"7","type":"ping"}\n')
  const answer = await readFrame(ping)
  assert.equal(answer.rid, '7')
  assert.equal(answer.ok, false)
  assert.equal(((answer.err as { code: string }).code), 'BAD_REQUEST')
  assert.equal(ping.destroyed, false) // an unknown request is an error, not a protocol violation
})

test('persistence: everything survives a restart because stop() waits for the disk writes', async (t) => {
  const dataDir = await tempDir(t)
  let server = await createChatServer({ port: 0, dataDir, logger: quiet })
  const alice = await registerPeer(server, 'alice')
  const bob = await registerPeer(server, 'bob')
  const { group } = await alice.connection.request<{ group: Group }>('groups.create', { name: '研发' })
  await alice.connection.request('groups.invite', { groupId: group.id, username: 'bob' })
  for (const text of ['one', 'two', 'three']) await alice.connection.request('messages.send', { groupId: group.id, text })
  const { conversation } = await alice.connection.request<{ conversation: DirectConversation }>('dm.open', { username: 'bob' })
  await alice.connection.request('dm.send', { conversationId: conversation.id, text: 'private' })
  const port = server.port
  alice.connection.close()
  bob.connection.close()
  await server.stop()

  assert.equal((await readFile(join(dataDir, 'messages', `${group.id}.jsonl`), 'utf8')).trim().split('\n').length, 3)
  server = await createChatServer({ port, dataDir, logger: quiet })
  t.after(() => server.stop())

  const again = await loginPeer(server, 'alice')
  t.after(() => again.connection.close())
  assert.equal(again.account.id, alice.account.id)
  assert.deepEqual(await again.connection.request('groups.list'), { groups: [group] })
  assert.equal((await again.connection.request<{ messages: Message[] }>('groups.open', { groupId: group.id })).messages.length, 3)
  const direct = await again.connection.request<{ messages: Message[] }>('dm.open', { conversationId: conversation.id })
  assert.deepEqual(direct.messages.map((message) => message.text), ['private'])
})

test('a reply can target a message older than the history window', async (t) => {
  const server = await startServer(t)
  const alice = await registerPeer(server, 'alice')
  const bob = await registerPeer(server, 'bob')
  const { group } = await alice.connection.request<{ group: Group }>('groups.create', { name: '研发' })
  await alice.connection.request('groups.invite', { groupId: group.id, username: 'bob' })
  await alice.connection.request('messages.send', { groupId: group.id, text: 'first' })
  const first = ((await alice.next('message.new')) as { message: GroupMessage }).message
  for (let i = 0; i < 3; i += 1) await alice.connection.request('messages.send', { groupId: group.id, text: `filler ${i}` })
  assert.equal((await alice.connection.request<{ messages: Message[] }>('groups.open', { groupId: group.id, limit: 1 })).messages.length, 1)

  await bob.connection.request('messages.send', { groupId: group.id, text: 'still a reply', replyTo: first.id })
  const reply = (await history(alice, group.id)).at(-1)
  assert.deepEqual(reply?.replyTo, { id: first.id, text: 'first' })
})

test('history: the limit defaults to 50 and is capped at 200', async (t) => {
  const server = await startServer(t)
  const alice = await registerPeer(server, 'alice')
  const { group } = await alice.connection.request<{ group: Group }>('groups.create', { name: '研发' })
  for (let i = 0; i < 205; i += 1) await alice.connection.request('messages.send', { groupId: group.id, text: `m${i}` })
  const open = async (limit?: number): Promise<number> =>
    (await alice.connection.request<{ messages: Message[] }>('groups.open', { groupId: group.id, ...(limit === undefined ? {} : { limit }) })).messages.length
  assert.equal(await open(), 50)
  assert.equal(await open(999), 200)
  assert.equal(await open(0), 1)
})

test('seedDemo fills an empty store once and leaves a store that holds any account untouched', async (t) => {
  const server = await startServer(t)
  assert.equal(seedDemo(server.store), true)
  assert.equal(seedDemo(server.store), false)
  const foreign = await startServer(t)
  await registerPeer(foreign, 'dshbot', 'another-password') // only the bot, registered by the user
  assert.equal(seedDemo(foreign.store), false)
  assert.equal(foreign.store.accountByUsername('alice'), null) // nothing was added next to it
  assert.equal(foreign.store.verifyPassword('dshbot', 'another-password')?.username, 'dshbot') // and nothing was changed
  const bot = server.store.accountByUsername('dshbot')
  assert.ok(bot !== null)
  assert.deepEqual(server.store.groupsOf(bot.id).map((group) => group.name), ['研发'])
  const session = await loginPeer(server, 'dshbot', 'botpass1234')
  t.after(() => session.connection.close())
  assert.equal(session.account.username, 'dshbot')
})

test('a corrupt data file refuses to start and names the file', async (t) => {
  const dataDir = await tempDir(t)
  await writeFile(join(dataDir, 'accounts.json'), '{not json', 'utf8')
  await assert.rejects(createChatServer({ port: 0, dataDir, logger: quiet }), /accounts\.json/)
})
