#!/usr/bin/env node
/**
 * Standalone fake-gateway CLI.
 *
 * Prints exactly one JSON line when listening, then stays up until SIGINT or
 * SIGTERM. Useful for manual smoke runs; tests normally import
 * `createFakeGateway` directly.
 */

import { createFakeGateway, type FakeGateway, type FakeGatewayOptions } from './index.js'

const USAGE = `Usage: node --import tsx/esm tools/fake-gateway/src/cli.ts [options]

Options:
  --port <n>             listening port; 0 (default) picks a free loopback port
  --host <address>       bind address (default 127.0.0.1)
  --scenario <name>      built-in scenario name (default "text")
  --scenario-dir <path>  directory containing scenario JSON files
  -h, --help             show this help

On success prints one JSON line, for example:
  {"url":"http://127.0.0.1:51234","port":51234,"scenario":"text"}
`

/** The gateway options the CLI accepts, plus the help flag. */
interface CliOptions extends FakeGatewayOptions {
  help?: boolean
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {}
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

let parsed: CliOptions
try {
  parsed = parseArgs(process.argv.slice(2))
} catch (error) {
  const failure = error as { message?: unknown }
  process.stderr.write(`fake-gateway: ${String(failure.message)}\n\n${USAGE}`)
  process.exit(2)
}

if (parsed.help === true) {
  process.stdout.write(USAGE)
  process.exit(0)
}

let gateway: FakeGateway
try {
  gateway = await createFakeGateway(parsed)
} catch (error) {
  const failure = error as { message?: unknown }
  process.stderr.write(`fake-gateway: ${String(failure?.message ?? error)}\n`)
  process.exit(1)
}

process.stdout.write(`${JSON.stringify({ url: gateway.url, port: gateway.port, scenario: gateway.scenario })}\n`)

let shuttingDown = false
async function shutdown(): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  try {
    await gateway.close()
  } catch (error) {
    const failure = error as { message?: unknown }
    process.stderr.write(`fake-gateway: close failed: ${String(failure?.message ?? error)}\n`)
  }
  process.exit(0)
}

process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
