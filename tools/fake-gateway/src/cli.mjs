#!/usr/bin/env node
/**
 * Standalone fake-gateway CLI.
 *
 * Prints exactly one JSON line when listening, then stays up until SIGINT or
 * SIGTERM. Useful for manual smoke runs; tests normally import
 * `createFakeGateway` directly.
 */

import { createFakeGateway } from './index.mjs'

const USAGE = `Usage: node tools/fake-gateway/src/cli.mjs [options]

Options:
  --port <n>             listening port; 0 (default) picks a free loopback port
  --host <address>       bind address (default 127.0.0.1)
  --scenario <name>      built-in scenario name (default "text")
  --scenario-dir <path>  directory containing scenario JSON files
  -h, --help             show this help

On success prints one JSON line, for example:
  {"url":"http://127.0.0.1:51234","port":51234,"scenario":"text"}
`

function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '-h' || arg === '--help') return { help: true }
    const takeValue = () => {
      const value = argv[index + 1]
      if (value === undefined) throw new Error(`missing value for ${arg}`)
      index += 1
      return value
    }
    if (arg === '--port') {
      const raw = takeValue()
      const port = Number(raw)
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid --port ${JSON.stringify(raw)}`)
      options.port = port
    } else if (arg === '--host') {
      options.host = takeValue()
    } else if (arg === '--scenario') {
      options.scenario = takeValue()
    } else if (arg === '--scenario-dir') {
      options.scenarioDir = takeValue()
    } else {
      throw new Error(`unknown argument ${JSON.stringify(arg)}`)
    }
  }
  return options
}

let parsed
try {
  parsed = parseArgs(process.argv.slice(2))
} catch (error) {
  process.stderr.write(`fake-gateway: ${String(error.message)}\n\n${USAGE}`)
  process.exit(2)
}

if (parsed.help === true) {
  process.stdout.write(USAGE)
  process.exit(0)
}

let gateway
try {
  gateway = await createFakeGateway(parsed)
} catch (error) {
  process.stderr.write(`fake-gateway: ${String(error?.message ?? error)}\n`)
  process.exit(1)
}

process.stdout.write(`${JSON.stringify({ url: gateway.url, port: gateway.port, scenario: gateway.scenario })}\n`)

let shuttingDown = false
async function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  try {
    await gateway.close()
  } catch (error) {
    process.stderr.write(`fake-gateway: close failed: ${String(error?.message ?? error)}\n`)
  }
  process.exit(0)
}

process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
