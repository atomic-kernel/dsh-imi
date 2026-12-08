import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const CHECK = fileURLToPath(new URL('../login/check.mjs', import.meta.url))

function run(args, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv }
  delete env.DSH_IMI_QQ_APP_ID
  delete env.DSH_IMI_QQ_APP_SECRET
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CHECK, ...args],
      { env, timeout: 5000 },
      (error, stdout, stderr) => {
        resolve({ code: error?.code ?? 0, stdout, stderr })
      },
    )
  })
}

test('login check: --help exits 0 and never prints a token', async () => {
  const result = await run(['--help'])
  assert.equal(result.code, 0)
  assert.match(result.stdout, /DSH_IMI_QQ_APP_ID/)
  assert.equal(result.stdout.includes('access_token'), false)
})

test('login check: missing credentials exit 1 on stderr', async () => {
  const result = await run([])
  assert.equal(result.code, 1)
  assert.match(result.stderr, /缺少 AppID\/AppSecret/)
  assert.equal(result.stdout, '')
})

test('login check: --json missing credentials still exits 1', async () => {
  const result = await run(['--json'])
  assert.equal(result.code, 1)
  const payload = JSON.parse(result.stderr)
  assert.equal(payload.ok, false)
  assert.match(payload.error, /缺少 AppID\/AppSecret/)
})

test('login check: unknown arguments exit 1 without touching the network', async () => {
  const result = await run(['--bogus'])
  assert.equal(result.code, 1)
  assert.match(result.stderr, /未知参数/)
})
