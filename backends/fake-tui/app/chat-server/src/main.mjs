#!/usr/bin/env node
import { resolve } from 'node:path'
import { DEFAULT_HOST, DEFAULT_PORT } from '../../../src/protocol/index.mjs'
import { createChatServer } from './server.mjs'

function parseArgs(argv) {
  const args = { host: DEFAULT_HOST, port: DEFAULT_PORT, data: 'data', help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i]
    const value = argv[i + 1]
    if (item === '--host') {
      args.host = value
      i += 1
    } else if (item === '--port') {
      args.port = Number(value)
      i += 1
    } else if (item === '--data') {
      args.data = value
      i += 1
    } else if (item === '--help' || item === '-h') {
      args.help = true
    }
  }
  return args
}

const args = parseArgs(process.argv.slice(2))
if (args.help) {
  console.log(`fake-tui chat server

Usage: node backends/fake-tui/app/chat-server/src/main.mjs [--host 127.0.0.1] [--port 7474] [--data ./data]

Speaks newline-delimited JSON over TCP. Start it, then run the TUI:
  node backends/fake-tui/app/chat-tui/src/main.mjs --server 127.0.0.1:7474
`)
  process.exit(0)
}

const dataDir = resolve(process.cwd(), args.data)
if (!Number.isInteger(args.port) || args.port < 0 || args.port > 65535) {
  console.error(`fake-tui chat server: invalid port ${args.port}`)
  process.exit(1)
}

let server
try {
  server = await createChatServer({ host: args.host, port: args.port, dataDir })
} catch (error) {
  console.error(`fake-tui chat server: ${error.message}`)
  process.exit(1)
}

console.log(`[chat-server] listening on ${server.address}`)
console.log(`[chat-server] data dir: ${dataDir}`)
console.log(`[chat-server] TUI: node backends/fake-tui/app/chat-tui/src/main.mjs --server ${server.host}:${server.port}`)

let closing = false
async function shutdown(signal) {
  if (closing) return
  closing = true
  console.log(`\n[chat-server] ${signal}, shutting down…`)
  await server.stop()
  process.exit(0)
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
