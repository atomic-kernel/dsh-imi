#!/usr/bin/env node
// Seed a running fake chat server with demo accounts, a group and messages.
//
// Usage: node backends/fake-tui/app/scripts/seed-demo.mjs 127.0.0.1:7474

import net from 'node:net'
import {
  createLineDecoder,
  encode,
  parseAddress,
  req,
} from '../../src/protocol/index.mjs'

class Client {
  constructor(address) {
    this.address = address
    this.pending = new Map()
    this.rid = 0
    this.socket = null
  }

  async connect() {
    this.socket = net.connect({ host: this.address.host, port: this.address.port })
    this.socket.setEncoding('utf8')
    const decoder = createLineDecoder((frame) => {
      if (frame.t === 'res' && this.pending.has(frame.rid)) {
        const { resolve, reject } = this.pending.get(frame.rid)
        this.pending.delete(frame.rid)
        if (frame.ok) resolve(frame.data ?? {})
        else reject(Object.assign(new Error(frame.err?.message ?? '请求失败'), frame.err ?? {}))
      }
    })
    this.socket.on('data', (chunk) => decoder.push(chunk))
    this.socket.on('error', () => {})
    await new Promise((resolve, reject) => {
      this.socket.once('connect', resolve)
      this.socket.once('error', reject)
    })
    return this
  }

  request(type, data) {
    const rid = `s${++this.rid}`
    return new Promise((resolve, reject) => {
      this.pending.set(rid, { resolve, reject })
      try {
        this.socket.write(encode(req(rid, type, data)))
      } catch (error) {
        this.pending.delete(rid)
        reject(error)
      }
    })
  }

  close() {
    this.socket?.destroy()
    this.socket = null
  }
}

const address = parseAddress(process.argv[2] ?? '127.0.0.1:7474')

async function ensure(client, username, displayName, password) {
  try {
    return await client.request('auth.register', { username, displayName, password })
  } catch (error) {
    if (error.code !== 'USERNAME_TAKEN') throw error
    return client.request('auth.login', { username, password })
  }
}

const clients = []
try {
  const alice = await new Client(address).connect()
  const bob = await new Client(address).connect()
  const carol = await new Client(address).connect()
  const bot = await new Client(address).connect()
  clients.push(alice, bob, carol, bot)

  await ensure(alice, 'alice', '爱丽丝', 'pass1234')
  await ensure(bob, 'bob', '鲍勃', 'pass5678')
  await ensure(carol, 'carol', '卡罗', 'pass9012')
  await ensure(bot, 'dshbot', '机器人', 'botpass1234')

  const { groups } = await alice.request('groups.list')
  let group = groups.find((item) => item.name === '研发')
  if (!group) {
    group = (await alice.request('groups.create', { name: '研发' })).group
  } else if (!group.joined) {
    group = (await alice.request('groups.join', { groupId: group.id })).group
  }
  for (const client of [bob, carol, bot]) {
    try {
      await client.request('groups.join', { groupId: group.id })
    } catch (error) {
      if (error.code !== 'NOT_MEMBER') throw error
    }
  }

  const first = await alice.request('messages.send', {
    groupId: group.id,
    text: '大家好，我是爱丽丝。今天要把登录页的 bug 修掉。',
  })
  await bob.request('messages.send', {
    groupId: group.id,
    text: '@alice 收到，我先看一下日志。',
    replyTo: first.message.id,
  })
  await carol.request('messages.send', {
    groupId: group.id,
    text: '@bob 需要我帮忙写测试吗？',
  })
  await alice.request('messages.send', {
    groupId: group.id,
    text: '好，@carol 你负责补测试；@bob 修完发我 review。',
  })

  console.log(`seeded group=${group.id} (${group.name})`)
  console.log('accounts: alice/pass1234, bob/pass5678, carol/pass9012, dshbot/botpass1234')
} catch (error) {
  console.error(`seed-demo: ${error.message}`)
  process.exitCode = 1
} finally {
  for (const client of clients) client.close()
}
