import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  parseLoginArgs,
  runLogin,
} from '../login/login.mjs'
import { makeTempDir } from './helpers.mjs'
import { writeTokenFile } from '../src/state.mjs'

const QR = {
  qrcode: 'qr-1',
  qrcodeImgContent: 'https://weixin.qq.com/qr/1',
}

const CONFIRMED = {
  status: 'confirmed',
  bot_token: 'tok-secret',
  ilink_bot_id: 'bot-123456789',
  ilink_user_id: 'owner-123456789',
  baseurl: 'https://ilinkai.weixin.qq.com/',
}

function captureStream() {
  let text = ''
  return {
    write(chunk) {
      text += String(chunk)
    },
    get text() {
      return text
    },
  }
}

function makeLoginApi({ begins, polls }) {
  const calls = { begin: [], poll: [] }
  const next = (list, index) => list[Math.min(index, list.length - 1)]
  return {
    calls,
    async beginLogin(args) {
      calls.begin.push(args)
      return next(begins, calls.begin.length - 1)
    },
    async pollLogin(args) {
      calls.poll.push(args)
      return next(polls, calls.poll.length - 1)
    },
  }
}

test('login: wait -> confirmed writes a 0600 credential file without printing the token', async (t) => {
  const dir = await makeTempDir(t)
  const out = join(dir, 'wechat.json')
  const api = makeLoginApi({
    begins: [QR],
    polls: [{ status: 'wait' }, CONFIRMED],
  })
  const stdout = captureStream()
  const stderr = captureStream()
  const rendered = []

  const result = await runLogin({
    outFile: out,
    api,
    stdout,
    stderr,
    isTTY: false,
    timeoutMs: 1_000,
    renderQr: async (content) => {
      rendered.push(content)
    },
  })

  assert.equal(result.outFile, out)
  assert.deepEqual(rendered, ['https://weixin.qq.com/qr/1'])
  assert.equal(api.calls.begin.length, 1)
  assert.equal(api.calls.poll.length, 2)
  assert.equal(api.calls.poll[0].verifyCode, null)

  const saved = JSON.parse(await readFile(out, 'utf8'))
  assert.equal(saved.botToken, 'tok-secret')
  assert.equal(saved.botId, 'bot-123456789')
  assert.equal(saved.accountId, 'bot-123456789')
  assert.equal(saved.ownerUserId, 'owner-123456789')
  assert.equal(saved.baseUrl, 'https://ilinkai.weixin.qq.com/')
  assert.ok(!Number.isNaN(Date.parse(saved.loggedInAt)))

  const info = await stat(out)
  assert.equal(info.mode & 0o777, 0o600)
  assert.equal(stdout.text.includes('tok-secret'), false)
  assert.equal(stderr.text.includes('tok-secret'), false)
  assert.match(stdout.text, /bot-…6789/)
  assert.match(stdout.text, /owne…6789/)
})

test('login: need_verifycode reads a PIN and sends it on the next poll', async (t) => {
  const dir = await makeTempDir(t)
  const out = join(dir, 'wechat.json')
  const api = makeLoginApi({
    begins: [QR],
    polls: [{ status: 'need_verifycode' }, CONFIRMED],
  })
  const prompts = []

  const result = await runLogin({
    outFile: out,
    api,
    stdout: captureStream(),
    stderr: captureStream(),
    isTTY: true,
    timeoutMs: 1_000,
    renderQr: async () => {},
    readPin: async () => {
      prompts.push(true)
      return '654321'
    },
  })

  assert.equal(result.botId, 'bot-123456789')
  assert.equal(prompts.length, 1)
  assert.equal(api.calls.poll[0].verifyCode, null)
  assert.equal(api.calls.poll[1].verifyCode, '654321')
})

test('login: expired QR refreshes and then succeeds', async (t) => {
  const dir = await makeTempDir(t)
  const out = join(dir, 'wechat.json')
  const api = makeLoginApi({
    begins: [
      QR,
      { qrcode: 'qr-2', qrcodeImgContent: 'https://weixin.qq.com/qr/2' },
    ],
    polls: [{ status: 'expired' }, CONFIRMED],
  })
  const rendered = []

  await runLogin({
    outFile: out,
    api,
    stdout: captureStream(),
    stderr: captureStream(),
    isTTY: false,
    timeoutMs: 1_000,
    renderQr: async (content) => {
      rendered.push(content)
    },
  })

  assert.equal(api.calls.begin.length, 2)
  assert.deepEqual(rendered, [
    'https://weixin.qq.com/qr/1',
    'https://weixin.qq.com/qr/2',
  ])
  assert.equal(JSON.parse(await readFile(out, 'utf8')).botId, 'bot-123456789')
})

test('login: verify_code_blocked also refreshes; scaned_but_redirect moves the poll host', async (t) => {
  const dir = await makeTempDir(t)
  const out = join(dir, 'wechat.json')
  const api = makeLoginApi({
    begins: [QR, { qrcode: 'qr-2', qrcodeImgContent: 'https://weixin.qq.com/qr/2' }],
    polls: [
      { status: 'scaned_but_redirect', redirect_host: 'status.weixin.qq.com' },
      { status: 'verify_code_blocked' },
      CONFIRMED,
    ],
  })

  await runLogin({
    outFile: out,
    api,
    stdout: captureStream(),
    stderr: captureStream(),
    isTTY: false,
    timeoutMs: 1_000,
    renderQr: async () => {},
  })

  assert.equal(api.calls.begin.length, 2)
  assert.equal(api.calls.begin[0].baseUrl, 'https://ilinkai.weixin.qq.com/')
  assert.equal(api.calls.begin[1].baseUrl, 'https://ilinkai.weixin.qq.com/')
  assert.equal(api.calls.poll[1].baseUrl, 'https://status.weixin.qq.com/')
  assert.equal(api.calls.poll[2].baseUrl, 'https://status.weixin.qq.com/')
})

test('login: non-TTY PIN request fails clearly', async (t) => {
  const dir = await makeTempDir(t)
  const api = makeLoginApi({
    begins: [QR],
    polls: [{ status: 'need_verifycode' }],
  })
  await assert.rejects(
    runLogin({
      outFile: join(dir, 'wechat.json'),
      api,
      stdout: captureStream(),
      stderr: captureStream(),
      isTTY: false,
      timeoutMs: 500,
      renderQr: async () => {},
    }),
    (error) => error.code === 'PIN_REQUIRED' && error.message.includes('终端'),
  )
})

test('login: binded_redirect does not write credentials', async (t) => {
  const dir = await makeTempDir(t)
  const out = join(dir, 'wechat.json')
  const api = makeLoginApi({
    begins: [QR],
    polls: [{ status: 'binded_redirect' }],
  })
  await assert.rejects(
    runLogin({
      outFile: out,
      api,
      stdout: captureStream(),
      stderr: captureStream(),
      isTTY: false,
      timeoutMs: 500,
      renderQr: async () => {},
    }),
    (error) => error.code === 'BINDED_REDIRECT',
  )
  await assert.rejects(readFile(out), (error) => error.code === 'ENOENT')
})

test('login: binded_redirect reuses an existing valid token file', async (t) => {
  const dir = await makeTempDir(t)
  const out = join(dir, 'wechat.json')
  await writeTokenFile(out, {
    botToken: 'old-token',
    botId: 'bot-old',
    ownerUserId: 'owner-old',
    baseUrl: 'https://ilinkai.weixin.qq.com/',
  })
  const api = makeLoginApi({
    begins: [QR],
    polls: [{ status: 'binded_redirect' }],
  })
  const result = await runLogin({
    outFile: out,
    api,
    stdout: captureStream(),
    stderr: captureStream(),
    isTTY: false,
    timeoutMs: 500,
    renderQr: async () => {},
  })
  assert.equal(result.botId, 'bot-old')
  assert.equal(result.ownerUserId, 'owner-old')
  const saved = JSON.parse(await readFile(out, 'utf8'))
  assert.equal(saved.botToken, 'old-token')
})

test('login: --help and argument validation', () => {
  assert.deepEqual(parseLoginArgs(['--help']), { help: true })
  assert.deepEqual(parseLoginArgs(['-h']), { help: true })

  const defaults = parseLoginArgs([], { home: '/tmp/imi-home', cwd: '/tmp/imi-cwd' })
  assert.equal(defaults.outFile, '/tmp/imi-home/.dsh-imi/wechat.json')
  assert.equal(defaults.baseUrl, 'https://ilinkai.weixin.qq.com/')
  assert.equal(defaults.timeoutMs, 300_000)

  const custom = parseLoginArgs(
    ['--out', 'creds.json', '--timeout', '2', '--base-url', 'https://ilinkai.weixin.qq.com'],
    { home: '/tmp/imi-home', cwd: '/tmp/imi-cwd' },
  )
  assert.equal(custom.outFile, '/tmp/imi-cwd/creds.json')
  assert.equal(custom.timeoutMs, 2_000)
  assert.equal(custom.baseUrl, 'https://ilinkai.weixin.qq.com/')

  assert.throws(
    () => parseLoginArgs(['--timeout', 'nope']),
    (error) => error.code === 'USAGE',
  )
  assert.throws(
    () => parseLoginArgs(['--timeout=']),
    (error) => error.code === 'USAGE',
  )
  assert.throws(
    () => parseLoginArgs(['--base-url', 'http://ilinkai.weixin.qq.com/']),
    (error) => error.code === 'USAGE',
  )
  assert.throws(
    () => parseLoginArgs(['--unknown']),
    (error) => error.code === 'USAGE',
  )
})

test('login: expired QR stops after three refreshes', async (t) => {
  const dir = await makeTempDir(t)
  const api = makeLoginApi({
    begins: [QR],
    polls: [
      { status: 'expired' },
      { status: 'expired' },
      { status: 'expired' },
      { status: 'expired' },
    ],
  })
  await assert.rejects(
    runLogin({
      outFile: join(dir, 'wechat.json'),
      api,
      stdout: captureStream(),
      stderr: captureStream(),
      isTTY: false,
      timeoutMs: 1_000,
      renderQr: async () => {},
    }),
    (error) => error.code === 'REFRESH_LIMIT',
  )
  assert.equal(api.calls.begin.length, 4)
})

test('login: an untrusted confirmed baseurl is rejected without writing credentials', async (t) => {
  const dir = await makeTempDir(t)
  const out = join(dir, 'wechat.json')
  const api = makeLoginApi({
    begins: [QR],
    polls: [{ ...CONFIRMED, baseurl: 'https://evil.example/' }],
  })
  await assert.rejects(
    runLogin({
      outFile: out,
      api,
      stdout: captureStream(),
      stderr: captureStream(),
      isTTY: false,
      timeoutMs: 1_000,
      renderQr: async () => {},
    }),
    (error) => error.code === 'INVALID_BASE_URL',
  )
  await assert.rejects(readFile(out), (error) => error.code === 'ENOENT')
})

test('login: abort signal cancels polling', async (t) => {
  const dir = await makeTempDir(t)
  const controller = new AbortController()
  const api = makeLoginApi({
    begins: [QR],
    polls: [{ status: 'wait' }],
  })
  const pending = runLogin({
    outFile: join(dir, 'wechat.json'),
    api,
    stdout: captureStream(),
    stderr: captureStream(),
    isTTY: false,
    timeoutMs: 1_000,
    signal: controller.signal,
    renderQr: async () => {},
  })
  controller.abort()
  await assert.rejects(pending, (error) => error.code === 'ABORTED')
})
