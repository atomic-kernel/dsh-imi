import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
// The CLI is a .ts source run as a child process. A child does not inherit the
// test process's tsx loader, and the bare specifier `tsx/esm` resolves from the
// child's working directory, so pass the resolved absolute path instead.
const NODE_ARGS = ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href]

test('CLI prints one JSON endpoint line and shuts down on SIGTERM', async t => {
  const child = spawn(process.execPath, [...NODE_ARGS, cliPath, '--port', '0', '--scenario', 'text'], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  const output = createInterface({ input: child.stdout! }) // stdout is piped above
  const endpointLine = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CLI did not print an endpoint line')), 5000)
    output.once('line', line => {
      clearTimeout(timer)
      resolve(line)
    })
    child.once('exit', code => {
      clearTimeout(timer)
      reject(new Error(`CLI exited early with code ${code}`))
    })
  })
  const endpoint = JSON.parse(endpointLine)
  assert.equal(typeof endpoint.url, 'string')
  assert.match(endpoint.url, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(endpoint.scenario, 'text')

  const health = await (await fetch(`${endpoint.url}/__health`)).json() as { ok: boolean; scenario: string }
  assert.equal(health.ok, true)
  assert.equal(health.scenario, 'text')

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  child.kill('SIGTERM')
  const result = await exited
  assert.equal(result.code, 0)
  output.close()
})
