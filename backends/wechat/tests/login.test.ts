import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { IlinkError } from '../src/api.js'
import type { IlinkApi, LoginStatus } from '../src/api.js'
import { DEFAULT_BASE_URL } from '../src/api.js'
import { CREDENTIALS_ENV, parseCredentials } from '../src/config.js'
import { LoginError, parseLoginArgs, runLogin, USAGE } from '../login/login.js'
import type { LoginOptions } from '../login/login.js'
import { BOT_ID, credentialsJson, errors, OWNER, tempDirFor } from './helpers.js'

const CONFIRMED: LoginStatus = {
  status: 'confirmed', botToken: 'secret-bot-token', botId: BOT_ID, ownerUserId: OWNER, baseUrl: 'https://ilinkai.weixin.qq.com/',
}
const WITHOUT_URL: LoginStatus = { ...CONFIRMED, baseUrl: undefined }
/** The two credential lines the script prints for `CONFIRMED`. */
const JSON_LINE = credentialsJson({ bot_token: 'secret-bot-token' })
const EXPORT_LINE = `export ${CREDENTIALS_ENV}='${JSON_LINE}'`

function createStream(): { stream: NodeJS.WritableStream; text(): string } {
  let out = ''
  const stream = {
    write(chunk: string | Uint8Array): boolean {
      out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      return true
    },
  } as unknown as NodeJS.WritableStream
  return { stream, text: () => out }
}

function createLoginApi(script: Array<LoginStatus | IlinkError>) {
  const polls: Array<{ qrcode: string; verifyCode?: string; baseUrl?: string }> = []
  const rendered: string[] = []
  let qrCalls = 0
  const api: IlinkApi = {
    async getBotQrcode() {
      qrCalls += 1
      return { qrcode: `QR-${qrCalls}`, qrcodeImgContent: `https://example/qr-${qrCalls}` }
    },
    async getQrcodeStatus({ qrcode, verifyCode, baseUrl }) {
      polls.push({ qrcode, verifyCode, baseUrl })
      const next = script.shift()
      if (next instanceof IlinkError) throw next
      if (next === undefined) throw new Error('login test: no scripted status left')
      return next
    },
    async notifyStart() {
      throw new Error('login must not call notifyStart: it no longer checks existing credentials')
    },
    async notifyStop() {
      throw new Error('not used by login')
    },
    async getUpdates() {
      throw new Error('not used by login')
    },
    async sendText() {
      throw new Error('not used by login')
    },
    async getUploadUrl() {
      throw new Error('not used by login')
    },
    async uploadCdn() {
      throw new Error('not used by login')
    },
    async sendMedia() {
      throw new Error('not used by login')
    },
  }
  return { api, polls, rendered, qrCalls: () => qrCalls }
}

/** `runLogin` against the scripted API with the terminal replaced by in-memory streams. */
async function login(
  script: Array<LoginStatus | IlinkError>,
  options: Omit<LoginOptions, 'api' | 'stdout' | 'stderr'> & { stderr?: NodeJS.WritableStream } = {},
): Promise<{ result: Awaited<ReturnType<typeof runLogin>>; stdout: string; fake: ReturnType<typeof createLoginApi> }> {
  const fake = createLoginApi(script)
  const stdout = createStream()
  const result = await runLogin({ ...options, api: fake.api, stdout: stdout.stream, stderr: options.stderr ?? createStream().stream })
  return { result, stdout: stdout.text(), fake }
}

/** The LoginError a failing login ends with. */
async function failure(promise: Promise<unknown>): Promise<LoginError> {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof LoginError, `expected a LoginError, got ${String(error)}`)
    return error
  }
  return assert.fail('expected the login to fail')
}

test('login: arguments are a 300-second limit by default; --out is gone', () => {
  const args = parseLoginArgs([])
  assert.equal(args.help, false)
  if (args.help) return
  assert.equal(args.timeoutMs, 300_000)
  const custom = parseLoginArgs(['--timeout=0'])
  if (custom.help) return assert.fail('expected args')
  assert.equal(custom.timeoutMs, 0)
  assert.equal(parseLoginArgs(['--help']).help, true)
  assert.ok(USAGE.includes('login.js'))
  assert.equal(USAGE.includes('--out'), false)
  assert.equal(USAGE.includes('历史记录'), true)
})

test('login: bad arguments are usage errors with exit code 2', () => {
  for (const argv of [['--nope'], ['--out', 'wechat.json'], ['--timeout'], ['--timeout', 'x'], ['--timeout', '-1']]) {
    assert.throws(() => parseLoginArgs(argv), (error: unknown) => error instanceof LoginError && error.exitCode === 2, argv.join(' '))
  }
})

test('login: wait → scaned → confirmed prints the JSON line and an export line, and writes nothing', async () => {
  const rendered: string[] = []
  const { result, stdout, fake } = await login([{ status: 'wait' }, { status: 'scaned' }, CONFIRMED], {
    renderQr: async (content) => {
      rendered.push(content)
    },
  })
  assert.equal(result.json, JSON_LINE)
  assert.equal(result.ownerUserId, OWNER)
  assert.deepEqual(parseCredentials(result.json), { botToken: 'secret-bot-token', botId: BOT_ID, ownerUserId: OWNER, baseUrl: DEFAULT_BASE_URL })
  assert.deepEqual(rendered, ['https://example/qr-1'])
  assert.deepEqual(fake.polls.map((poll) => [poll.qrcode, poll.verifyCode]), [['QR-1', undefined], ['QR-1', undefined], ['QR-1', undefined]])

  const lines = stdout.split('\n')
  assert.ok(lines.includes(JSON_LINE), 'the JSON is on a line of its own')
  assert.ok(lines.includes(EXPORT_LINE), 'the export command is on a line of its own')
  assert.ok(lines.indexOf(JSON_LINE) < lines.indexOf(EXPORT_LINE))
  assert.ok(stdout.includes(OWNER))
  assert.ok(stdout.includes('凭据等同于账号密钥'), 'the security reminder is printed')
  assert.ok(stdout.includes('历史记录'))
  assert.equal(stdout.includes('凭据文件'), false)
  assert.ok(stdout.includes('secret-bot-token'), 'the credentials reach the user through the terminal')
})

test('login: a single quote in the credentials is escaped for the shell', async () => {
  const quoted = "to'ken"
  const { result, stdout } = await login([{ ...CONFIRMED, botToken: quoted }])
  assert.equal(result.json, credentialsJson({ bot_token: quoted }))
  assert.ok(stdout.includes(`export ${CREDENTIALS_ENV}='{"bot_token":"to'\\''ken",`))
  assert.equal(JSON.parse(result.json).bot_token, quoted)
})

test('login: a missing baseurl in the confirmation falls back to the polling address', async () => {
  const direct = await login([WITHOUT_URL])
  assert.equal(JSON.parse(direct.result.json).baseurl, DEFAULT_BASE_URL)
  const redirected = await login([{ status: 'scaned_but_redirect', redirectHost: 'ilink2.wechat.com' }, WITHOUT_URL])
  assert.equal(JSON.parse(redirected.result.json).baseurl, 'https://ilink2.wechat.com/')
})

test('login: the real script run in a child process prints the credentials and leaves the disk untouched', async (t) => {
  // Acceptance criterion 1 of the requirement, against the real entry point:
  // `--import` replaces `fetch` before the script runs, and HOME and the
  // working directory are empty directories that must still be empty afterwards.
  const preloadDir = await tempDirFor(t, 'dsh-imi-wechat-login-preload-')
  const home = await tempDirFor(t, 'dsh-imi-wechat-login-home-')
  const workDir = await tempDirFor(t, 'dsh-imi-wechat-login-work-')
  const preload = join(preloadDir, 'fake-fetch.mjs')
  await writeFile(preload, `
    const json = (body) => new Response(JSON.stringify(body), { status: 200 })
    globalThis.fetch = async (input) => {
      const path = new URL(input).pathname
      if (path.endsWith('/get_bot_qrcode')) return json({ qrcode: 'QR-1', qrcode_img_content: 'https://example/qr-1' })
      if (path.endsWith('/get_qrcode_status')) {
        return json({ status: 'confirmed', bot_token: 'child-bot-token', ilink_bot_id: '${BOT_ID}', baseurl: '${DEFAULT_BASE_URL}', ilink_user_id: '${OWNER}' })
      }
      throw new Error('unexpected request: ' + path)
    }
  `)
  // The script runs as a child process from its .ts source: the child needs the
  // tsx loader, resolved here because the bare specifier would resolve from the child's cwd.
  const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href
  const script = new URL('../login/login.ts', import.meta.url)
  const run = promisify(execFile)
  const { stdout } = await run(process.execPath, ['--import', tsxLoader, '--import', pathToFileURL(preload).href, script.pathname], {
    cwd: workDir, env: { ...process.env, HOME: home }, timeout: 15_000,
  })
  const json = credentialsJson({ bot_token: 'child-bot-token' })
  assert.ok(stdout.split('\n').includes(json))
  assert.ok(stdout.split('\n').includes(`export ${CREDENTIALS_ENV}='${json}'`))
  assert.deepEqual(await readdir(home), [])
  assert.deepEqual(await readdir(workDir), [])
})

test('login: a PIN is read once and sent on the following polls until it is accepted', async () => {
  const pins = ['0000', '123456']
  const { fake } = await login([{ status: 'need_verifycode' }, { status: 'confirmed_but_need_verifycode' }, { status: 'scaned' }, CONFIRMED], {
    isTTY: false, readPin: async () => pins.shift()!, renderQr: async () => {},
  })
  assert.deepEqual(fake.polls.map((poll) => poll.verifyCode), [undefined, '0000', '123456', undefined])
})

test('login: a PIN cannot be read without a TTY or a reader, and must be digits', async () => {
  const options = { isTTY: false, renderQr: async () => {} }
  await assert.rejects(login([{ status: 'need_verifycode' }], options).then((outcome) => outcome.result),
    (error: unknown) => error instanceof LoginError && error.code === 'pin-required')
  await assert.rejects(login([{ status: 'need_verifycode' }], { ...options, readPin: async () => '12a4' }).then((outcome) => outcome.result),
    (error: unknown) => error instanceof LoginError && error.code === 'pin-invalid')
})

test('login: waiting for the PIN counts toward the overall timeout', async () => {
  await assert.rejects(login([{ status: 'need_verifycode' }], {
    renderQr: async () => {}, isTTY: true, readPin: () => new Promise<string>(() => {}), timeoutMs: 50,
  }).then((outcome) => outcome.result), (error: unknown) => error instanceof LoginError && error.code === 'timeout')
})

test('login: an expired or blocked QR code is refreshed at most three times', async () => {
  const ok = await login([{ status: 'expired' }, { status: 'verify_code_blocked' }, CONFIRMED], { renderQr: async () => {} })
  assert.equal(ok.fake.qrCalls(), 3)
  assert.deepEqual(ok.fake.polls.map((poll) => poll.qrcode), ['QR-1', 'QR-2', 'QR-3'])

  const exhausted = createLoginApi([{ status: 'expired' }, { status: 'expired' }, { status: 'expired' }, { status: 'expired' }, CONFIRMED])
  await assert.rejects(runLogin({ api: exhausted.api, stdout: createStream().stream, stderr: createStream().stream, renderQr: async () => {} }),
    (error: unknown) => error instanceof LoginError && error.code === 'refresh-limit' && error.exitCode === 1)
  assert.equal(exhausted.qrCalls(), 4)
})

test('login: scaned_but_redirect moves the status poll to the redirected host; untrusted hosts stop the login', async () => {
  const redirected = await login([{ status: 'scaned_but_redirect', redirectHost: 'ilink2.wechat.com' }, CONFIRMED], { renderQr: async () => {} })
  assert.equal(redirected.fake.polls[0]!.baseUrl, DEFAULT_BASE_URL)
  assert.equal(redirected.fake.polls[1]!.baseUrl, 'https://ilink2.wechat.com/')

  await assert.rejects(login([{ status: 'scaned_but_redirect', redirectHost: 'evil.example.com' }, CONFIRMED], { renderQr: async () => {} })
    .then((outcome) => outcome.result), (error: unknown) => error instanceof LoginError && error.code === 'invalid-redirect')
})

test('login: poll timeouts and network errors are treated as waiting', async () => {
  const stderr = createStream()
  const sleeps: number[] = []
  await login([errors.timeout(), errors.network(), CONFIRMED], {
    stderr: stderr.stream, renderQr: async () => {}, sleep: async (ms) => { sleeps.push(ms) },
  })
  assert.deepEqual(sleeps, [500, 500])
  assert.ok(stderr.text().includes('继续等待'))
})

test('login: other poll failures stop the login with a message', async () => {
  await assert.rejects(login([errors.http(500)]).then((outcome) => outcome.result),
    (error: unknown) => error instanceof LoginError && error.code === 'poll-failed')
  await assert.rejects(login([{ status: 'something-new' }]).then((outcome) => outcome.result),
    (error: unknown) => error instanceof LoginError && error.code === 'invalid-status')
})

test('login: binded_redirect ends the login with exit code 1 and a hint; no credentials are checked or printed', async () => {
  const fake = createLoginApi([{ status: 'binded_redirect' }])
  const stdout = createStream()
  const error = await failure(runLogin({ api: fake.api, stdout: stdout.stream, stderr: createStream().stream, renderQr: async () => {} }))
  assert.equal(error.code, 'binded')
  assert.equal(error.exitCode, 1)
  assert.ok(error.message.includes('解除绑定'))
  assert.equal(stdout.text().includes('export '), false)
})

test('login: the overall timeout and an abort end the login', async () => {
  let now = 0
  await assert.rejects(login([{ status: 'wait' }, { status: 'wait' }, { status: 'wait' }], {
    renderQr: async () => {}, timeoutMs: 1_000, now: () => (now += 500),
  }).then((outcome) => outcome.result), (error: unknown) => error instanceof LoginError && error.code === 'timeout')

  const controller = new AbortController()
  const fake = createLoginApi([{ status: 'wait' }])
  const pending = runLogin({
    api: fake.api, stdout: createStream().stream, stderr: createStream().stream,
    renderQr: async () => {}, signal: controller.signal, sleep: () => new Promise<void>(() => {}),
  })
  controller.abort()
  await assert.rejects(pending, (error: unknown) => error instanceof LoginError && error.exitCode === 130)
})

test('login: an unusable confirmation is rejected instead of printing credentials', async () => {
  const options = { renderQr: async () => {} }
  const missing = await failure(login([{ status: 'confirmed', botToken: 't', botId: 'b' }], options))
  assert.equal(missing.code, 'invalid-credentials')
  const evilUrl = await failure(login([{ ...CONFIRMED, baseUrl: 'https://evil.example.com/' }], options))
  assert.equal(evilUrl.code, 'invalid-base-url')
  assert.equal(evilUrl.message.includes('凭据文件'), false)
})
