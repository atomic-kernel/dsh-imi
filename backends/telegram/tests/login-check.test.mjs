import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { main } from '../login/check.mjs'

const CHECK = fileURLToPath(new URL('../login/check.mjs', import.meta.url))
const ENV_NAME = 'DSH_IMI_TELEGRAM_BOT_TOKEN'
const TOKEN = '123456:SECRET_TOKEN_abcdefghijklmnopqrstuvwxyz'

function run(args, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv }
  delete env[ENV_NAME]
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CHECK, ...args],
      { env, timeout: 5_000 },
      (error, stdout, stderr) => {
        resolve({ code: error?.code ?? 0, stdout, stderr })
      },
    )
  })
}

function capture() {
  const out = []
  const err = []
  return { out, err, io: { out: (text) => out.push(text), err: (text) => err.push(text) } }
}

function getMeFetch(me = {
  id: 777000,
  is_bot: true,
  username: 'dsh_test_bot',
  first_name: 'Dsh',
  last_name: 'Test',
}) {
  return async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, result: me }),
  })
}

test('login check: --help exits 0 and documents the token env', async () => {
  const result = await run(['--help'])
  assert.equal(result.code, 0)
  assert.match(result.stdout, new RegExp(ENV_NAME))
  assert.equal(result.stdout.includes('SECRET_TOKEN'), false)
})

test('login check: missing token exits 1 on stderr', async () => {
  const result = await run([])
  assert.equal(result.code, 1)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /缺少 Bot Token/)
})

test('login check: --json missing token exits 1 with JSON on stderr', async () => {
  const result = await run(['--json'])
  assert.equal(result.code, 1)
  const payload = JSON.parse(result.stderr.trim())
  assert.equal(payload.ok, false)
  assert.match(payload.error, /缺少 Bot Token/)
})

test('login check: unknown arguments exit 1 without touching the network', async () => {
  const result = await run(['--bogus'])
  assert.equal(result.code, 1)
  assert.match(result.stderr, /未知参数/)
})

test('login check: successful getMe prints id/username/name but never the token', async () => {
  const { out, err, io } = capture()
  const code = await main([], { [ENV_NAME]: TOKEN }, getMeFetch(), io)
  assert.equal(code, 0)
  assert.deepEqual(err, [])
  assert.match(out[0], /id=777000/)
  assert.match(out[0], /username=@dsh_test_bot/)
  assert.match(out[0], /name=Dsh Test/)
  assert.equal(out[0].includes(TOKEN), false)
})

test('login check: --json output is token-free and --token overrides env', async () => {
  const { out, io } = capture()
  const code = await main(['--token', TOKEN, '--json'], {}, getMeFetch(), io)
  assert.equal(code, 0)
  const payload = JSON.parse(out[0])
  assert.deepEqual(payload, {
    ok: true,
    id: 777000,
    username: 'dsh_test_bot',
    name: 'Dsh Test',
  })
  assert.equal(out[0].includes(TOKEN), false)
})

test('login check: API errors exit 1 and never print the token', async () => {
  const { out, err, io } = capture()
  const fetchImpl = async () => ({
    ok: false,
    status: 401,
    json: async () => ({ ok: false, error_code: 401, description: 'Unauthorized' }),
  })
  const code = await main(['--token', TOKEN], {}, fetchImpl, io)
  assert.equal(code, 1)
  assert.deepEqual(out, [])
  assert.match(err[0], /401/)
  assert.equal(err[0].includes(TOKEN), false)
})
