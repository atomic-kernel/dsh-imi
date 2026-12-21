#!/usr/bin/env node
// fake chat server command line:
//   node dist/backends/fake-tui/app/chat-server/src/main.js [--host 127.0.0.1] [--port 7474] [--data ./data] [--seed]
//
// `--seed` fills an empty data directory with demo accounts and a group so
// that a user can start chatting with the bot right away.

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_HOST, DEFAULT_PORT } from '../../../src/protocol/index.js'
import { createChatServer } from './server.js'
import type { ChatStore } from './store.js'

const USAGE = `fake-tui chat server

Usage: node dist/backends/fake-tui/app/chat-server/src/main.js [--host 127.0.0.1] [--port 7474] [--data ./data] [--seed]

Speaks newline-delimited JSON over TCP. Start it, then run the chat client:
  node dist/backends/fake-tui/app/chat-tui/src/main.js --server 127.0.0.1:7474 --user alice --pass pass1234`

export const SEED_ACCOUNTS = [
  { username: 'alice', displayName: '爱丽丝', password: 'pass1234' },
  { username: 'bob', displayName: '鲍勃', password: 'pass5678' },
  { username: 'dshbot', displayName: '机器人', password: 'botpass1234' },
] as const

/** Creates the demo accounts and the group 「研发」 in an empty store. Returns false when it already holds any account. */
export function seedDemo(store: ChatStore): boolean {
  if (store.hasAccounts()) return false
  const [alice, bob] = SEED_ACCOUNTS.map((seed) => store.register(seed))
  const group = store.createGroup('研发', alice.id)
  store.invite(group.id, alice.id, SEED_ACCOUNTS[1].username)
  store.invite(group.id, alice.id, SEED_ACCOUNTS[2].username)
  store.appendGroupMessage({ groupId: group.id, senderId: alice.id, text: '大家好，我是爱丽丝。' })
  store.appendGroupMessage({ groupId: group.id, senderId: bob.id, text: '@alice 你好！' })
  return true
}

function parseArgs(argv: string[]): { host: string; port: number; data: string; seed: boolean; help: boolean } {
  const args = { host: DEFAULT_HOST, port: DEFAULT_PORT, data: 'data', seed: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i + 1]
    if (argv[i] === '--host' && value !== undefined) args.host = value
    else if (argv[i] === '--port' && value !== undefined) args.port = Number(value)
    else if (argv[i] === '--data' && value !== undefined) args.data = value
    else if (argv[i] === '--seed') args.seed = true
    else if (argv[i] === '--help' || argv[i] === '-h') args.help = true
  }
  return args
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(USAGE)
    return
  }
  if (!Number.isInteger(args.port) || args.port < 0 || args.port > 65535) {
    throw new Error(`invalid port ${args.port}`)
  }
  const dataDir = resolve(process.cwd(), args.data)
  const server = await createChatServer({ host: args.host, port: args.port, dataDir })

  let closing = false
  const shutdown = (signal: string) => {
    if (closing) return
    closing = true
    console.log(`\n[chat-server] 收到 ${signal}，正在退出…`)
    void server
      .stop()
      .then(() => process.exit(0))
      .catch((error) => {
        console.error(`[chat-server] 退出时出错：${error instanceof Error ? error.message : String(error)}`)
        process.exit(1)
      })
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))

  let seeded = false
  try {
    seeded = args.seed && seedDemo(server.store)
  } catch (error) {
    // The listener is already up: without closing it the process would never exit.
    await server.stop()
    throw error
  }

  console.log(`[chat-server] 监听 tcp://${server.host}:${server.port}`)
  console.log(`[chat-server] 数据目录：${dataDir}`)
  if (args.seed) {
    if (seeded) {
      const accounts = SEED_ACCOUNTS.map((seed) => `${seed.username}/${seed.password}`).join('、')
      console.log(`[chat-server] 已创建演示账号（用户名/密码）：${accounts}，以及群「研发」`)
    } else {
      console.log('[chat-server] 数据目录里已经有账号，跳过 --seed；要使用演示账号，请换一个空的数据目录')
    }
  }
  console.log(`[chat-server] 客户端：node dist/backends/fake-tui/app/chat-tui/src/main.js --server ${server.host}:${server.port} --user <用户名> --pass <密码>`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`fake-tui chat server: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
