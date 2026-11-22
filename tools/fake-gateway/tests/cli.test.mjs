import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const cliPath = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))

test('CLI prints one JSON endpoint line and shuts down on SIGTERM', async t => {
  const child = spawn(process.execPath, [cliPath, '--port', '0', '--scenario', 'text'], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  const output = createInterface({ input: child.stdout })
  const endpointLine = await new Promise((resolve, reject) => {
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

  const health = await (await fetch(`${endpoint.url}/__health`)).json()
  assert.equal(health.ok, true)
  assert.equal(health.scenario, 'text')

  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  child.kill('SIGTERM')
  const result = await exited
  assert.equal(result.code, 0)
  output.close()
})
