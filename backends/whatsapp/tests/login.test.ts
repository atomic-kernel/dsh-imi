import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { AuthenticationState } from '@whiskeysockets/baileys'
import { CREDENTIALS_ENV } from '../src/config.js'
import { restoreAuth } from '../src/session.js'
import type { BaileysModule } from '../src/session.js'
import type { LoginResult } from '../login/login.js'
import { exportLine, maskJid, parseLoginArgs, runLogin, SNAPSHOT_GRACE_MS, SNAPSHOT_SETTLE_MS, USAGE } from '../login/login.js'
import { createClock, fakeBufferJSON, tempDirFor, waitFor } from './helpers.js'

const ACCOUNT = '8613800138000:2@s.whatsapp.net'

interface LoginSocket {
  handlers: Record<string, Array<(payload: unknown) => void>>
  endCalls: number
  /** 登录脚本不应调用 logout（那会移除手机上的关联设备）。 */
  logoutCalls: number
  /** 登录脚本交给协议库的登录状态：测试通过它模拟协议库写入密钥。 */
  auth: AuthenticationState
  emit(event: string, payload?: unknown): void
}

/** 登录脚本的协议库替身。socket 断开时往 `out` 里记一个标记，用来核对输出与断开的先后。 */
function createLoginSdk(out: string[]) {
  const sockets: LoginSocket[] = []
  const sdk = {
    sockets,
    Browsers: { macOS: (name: string) => ['Mac OS', 'Desktop', name] as [string, string, string] },
    BufferJSON: fakeBufferJSON,
    initAuthCreds: () => ({ noiseKey: { public: Buffer.from([1]), private: Buffer.from([2]) }, registered: false }),
    makeWASocket(config: { auth: AuthenticationState }) {
      const socket: LoginSocket = {
        handlers: {},
        endCalls: 0,
        logoutCalls: 0,
        auth: config.auth,
        emit(event, payload) {
          for (const handler of socket.handlers[event] ?? []) handler(payload)
        },
      }
      sockets.push(socket)
      return Object.assign(socket, {
        ev: {
          on(event: string, handler: (payload: unknown) => void) {
            ;(socket.handlers[event] ??= []).push(handler)
          },
        },
        async end() {
          socket.endCalls += 1
          out.push('<end>')
        },
        async logout() {
          socket.logoutCalls += 1
        },
      })
    },
  }
  return sdk
}

function harness(options: { timeoutMs?: number } = {}) {
  const out: string[] = []
  const rendered: string[] = []
  const clock = createClock()
  const sdk = createLoginSdk(out)
  const streams = {
    stdout: { write: (text: string) => { out.push(text); return true } },
    stderr: { write: (text: string) => { out.push(text); return true } },
  }
  const start = (signal?: AbortSignal) =>
    runLogin({
      loadSdk: async () => sdk as unknown as BaileysModule,
      renderQr: async (content) => {
        rendered.push(content)
      },
      stdout: streams.stdout as unknown as NodeJS.WritableStream,
      sleep: clock.sleep,
      now: clock.now,
      timeoutMs: options.timeoutMs,
      signal,
    })
  return { sdk, out, rendered, clock, start }
}

/** 走到扫码后的第二个连接打开为止：二维码 → 配对 → 515 重建 → open。返回登录的 promise（放在对象里，等待本函数不会连带等待它）。 */
async function pairAndOpen(h: ReturnType<typeof harness>): Promise<{ pending: Promise<LoginResult> }> {
  const pending = h.start()
  await waitFor(() => h.sdk.sockets.length === 1)
  const first = h.sdk.sockets[0]!
  first.emit('connection.update', { qr: 'RAW-QR-CONTENT' })
  first.emit('creds.update', { me: { id: ACCOUNT } })
  first.emit('creds.update', { me: { id: ACCOUNT } })
  first.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 515 } } } })
  await waitFor(() => h.sdk.sockets.length === 2)
  h.sdk.sockets[1]!.emit('connection.update', { connection: 'open' })
  return { pending }
}

test('login: 参数解析的默认值、--help 与错误；已经删除的目录参数不再被接受', () => {
  assert.deepEqual(parseLoginArgs([]), { help: false, timeoutMs: 180_000 })
  assert.deepEqual(parseLoginArgs(['--timeout=0']), { help: false, timeoutMs: 0 })
  assert.deepEqual(parseLoginArgs(['--timeout', '30']), { help: false, timeoutMs: 30_000 })
  assert.deepEqual(parseLoginArgs(['-h']), { help: true })
  for (const argv of [['--timeout', '-1'], ['--timeout', 'x'], ['--nope'], ['--timeout'], ['--auth-dir', '/x']]) {
    assert.throws(() => parseLoginArgs(argv), (error: unknown) => error instanceof Error && (error as { exitCode?: number }).exitCode === 2, argv.join(' '))
  }
  assert.equal(USAGE.includes('--auth-dir'), false)
})

test('login: --help 打印用法后退出，不产生任何文件', async (t) => {
  const home = await tempDirFor(t, 'dsh-imi-whatsapp-login-')
  // 脚本以子进程运行 .ts 源码：子进程不带 tsx 加载器；裸说明符相对子进程的工作目录解析，
  // 所以在这里解析成绝对路径再传入。
  const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href
  const script = fileURLToPath(new URL('../login/login.ts', import.meta.url))
  const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, ['--import', tsxLoader, script, '--help'], { cwd: home, env: { ...process.env, HOME: home } }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : (error as { code?: number | null }).code ?? 1, stdout: String(stdout), stderr: String(stderr) })
    })
  })
  assert.equal(result.code, 0)
  assert.ok(result.stdout.includes('用法'))
  assert.equal(result.stderr, '')
  // HOME 和工作目录里都没有新增文件。本仓库的测试环境没有安装 Baileys，退出码 0 也说明脚本没有去加载它。
  assert.deepEqual(await readdir(home), [])
})

test('login: exportLine 的值用单引号包裹，单引号写成 POSIX shell 的转义形式', () => {
  assert.equal(exportLine('{"a":1}'), `export ${CREDENTIALS_ENV}='{"a":1}'`)
  assert.equal(exportLine(`{"n":"O'Brien"}`), `export ${CREDENTIALS_ENV}='{"n":"O'\\''Brien"}'`)
})

test('login: maskJid 只保留首尾几位', () => {
  assert.equal(maskJid('8613800138000:2@s.whatsapp.net'), '8613••••8000')
  assert.equal(maskJid('12345@lid'), '12•••45')
  assert.equal(maskJid('weird'), '***')
})

test('login: 主路径：扫码、515 重建、连接打开后等同步完成，先断开再输出快照；磁盘上没有新增文件', async (t) => {
  // 登录脚本不读写任何文件：把 HOME 和工作目录都指向一个空目录，结束后它必须仍然是空的。
  const home = await tempDirFor(t, 'dsh-imi-whatsapp-login-')
  const cwd = process.cwd()
  const previousHome = process.env.HOME
  process.env.HOME = home
  process.chdir(home)
  try {
    const h = harness()
    const pending = h.start()
    await waitFor(() => h.sdk.sockets.length === 1)
    const first = h.sdk.sockets[0]!
    first.emit('connection.update', { qr: 'RAW-QR-CONTENT' })
    first.emit('connection.update', { qr: 'RAW-QR-CONTENT-2' })
    await waitFor(() => h.rendered.length === 2)
    assert.deepEqual(h.rendered, ['RAW-QR-CONTENT', 'RAW-QR-CONTENT-2'])
    assert.ok(h.out.join('').includes('二维码已刷新'))

    // 配对：协议库交付登录凭据，并写入第一批密钥。
    first.emit('creds.update', { me: { id: ACCOUNT }, advSecretKey: 'SECRET-ADV-KEY' })
    await first.auth.keys.set({ 'pre-key': { 1: { public: Buffer.from([1]), private: Buffer.from([2]) } } })
    first.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 515 } } } })
    await waitFor(() => h.sdk.sockets.length === 2)
    assert.equal(first.endCalls, 1)

    const second = h.sdk.sockets[1]!
    // 两次连接用的是同一份登录状态
    assert.equal(second.auth, first.auth)
    second.emit('creds.update', { nextPreKeyId: 5, me: { id: ACCOUNT, lid: '123456789012@lid', name: "O'Brien" } })
    second.emit('connection.update', { connection: 'open' })
    // 连接打开之后协议库还会写入密钥和登录凭据：这些也要进入快照。
    await second.auth.keys.set({ session: { '8613800138000.0:0': Buffer.from([9, 9]) } })
    second.emit('creds.update', { routingInfo: Buffer.from([1, 2, 3]) })
    assert.equal(h.out.join('').includes('登录成功'), false)

    second.emit('connection.update', { receivedPendingNotifications: true })
    // 协议库发出这个事件时不等待离线消息处理完：再等一段宽限期，这期间写入的密钥也要进入快照
    assert.equal(h.out.join('').includes('登录成功'), false)
    await second.auth.keys.set({ session: { late: Buffer.from([7]) } })
    await h.clock.advance(SNAPSHOT_GRACE_MS)
    const result = await pending

    const output = h.out.join('')
    const lines = output.split('\n')
    const jsonLine = lines.find((line) => line.startsWith('{"creds":'))!
    const exportLineText = lines.find((line) => line.startsWith(`export ${CREDENTIALS_ENV}=`))!
    assert.equal(result.accountJid, '8613800138000@s.whatsapp.net')
    assert.equal(jsonLine, result.credentials)
    assert.equal(exportLineText, exportLine(result.credentials))
    assert.equal(lines.filter((line) => line.startsWith('{')).length, 1)
    assert.ok(output.includes('登录成功。账号：8613••••8000'))
    assert.ok(output.includes('shell 的历史记录'))
    // 账号只以脱敏形式出现在说明里；二维码的内容没有输出
    assert.equal(output.includes('RAW-QR-CONTENT'), false)
    assert.equal(lines.filter((line) => line.includes('登录成功') || line.includes('注意：')).some((line) => line.includes('8613800138000')), false)
    // 先断开连接，再输出凭据；断开用的是 end()，从不调用 logout()
    assert.ok(output.indexOf('<end>') < output.indexOf('登录成功'))
    assert.equal(second.endCalls, 1)
    assert.equal(h.sdk.sockets.reduce((sum, socket) => sum + socket.logoutCalls, 0), 0)

    // export 行的值去掉 shell 转义之后就是那一行 JSON
    const value = exportLineText.slice(`export ${CREDENTIALS_ENV}='`.length, -1)
    assert.equal(value.replaceAll("'\\''", "'"), result.credentials)

    // 快照包含连接打开之后写入的密钥和凭据，二进制数据能还原
    const snapshot = JSON.parse(result.credentials, fakeBufferJSON.reviver) as { creds: Record<string, unknown>; keys: Record<string, Record<string, unknown>> }
    assert.equal(snapshot.creds.advSecretKey, 'SECRET-ADV-KEY')
    assert.equal(snapshot.creds.nextPreKeyId, 5)
    assert.equal((snapshot.creds.me as { name: string }).name, "O'Brien")
    assert.deepEqual(snapshot.creds.routingInfo, Buffer.from([1, 2, 3]))
    assert.deepEqual(snapshot.creds.noiseKey, { public: Buffer.from([1]), private: Buffer.from([2]) })
    const restored = await restoreAuth({ BufferJSON: fakeBufferJSON } as unknown as BaileysModule, result.credentials)
    assert.deepEqual(await restored.keys.get('pre-key', ['1']), { 1: { public: Buffer.from([1]), private: Buffer.from([2]) } })
    assert.deepEqual(await restored.keys.get('session', ['8613800138000.0:0']), { '8613800138000.0:0': Buffer.from([9, 9]) })
    assert.deepEqual(await restored.keys.get('session', ['late']), { late: Buffer.from([7]) })
    assert.deepEqual(await readdir(home), [])
  } finally {
    process.chdir(cwd)
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
  }
})

test('login: 连接打开后没有等到同步完成的通知时，到时限仍然输出快照', async () => {
  const h = harness()
  const { pending } = await pairAndOpen(h)
  await waitFor(() => h.clock.pending() > 0)
  await h.clock.advance(SNAPSHOT_SETTLE_MS - 1000)
  assert.equal(h.out.join('').includes('登录成功'), false)
  await h.clock.advance(1000)
  const result = await pending
  assert.equal(typeof result.credentials, 'string')
  assert.ok(h.out.join('').includes('登录成功'))
  assert.equal(h.sdk.sockets[1]!.endCalls, 1)
  assert.equal(h.sdk.sockets[1]!.logoutCalls, 0)
})

test('login: 等待取快照期间连接以 515 断开时，取消等待并在重连后重新等待', async () => {
  const h = harness()
  const { pending } = await pairAndOpen(h)
  const second = h.sdk.sockets[1]!
  second.emit('connection.update', { receivedPendingNotifications: true })
  second.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 515 } } } })
  await waitFor(() => h.sdk.sockets.length === 3)
  // 旧连接的等待不再生效：过了它的时限也不取快照
  await h.clock.advance(SNAPSHOT_SETTLE_MS)
  assert.equal(h.out.join('').includes('登录成功'), false)
  const third = h.sdk.sockets[2]!
  third.emit('connection.update', { connection: 'open' })
  third.emit('connection.update', { receivedPendingNotifications: true })
  await h.clock.advance(SNAPSHOT_GRACE_MS)
  const result = await pending
  assert.equal(typeof result.credentials, 'string')
  assert.equal(third.endCalls, 1)
})

test('login: 连接打开之后不再受整体超时限制，只受快照时限约束', async () => {
  const h = harness({ timeoutMs: 5_000 })
  const { pending } = await pairAndOpen(h)
  const outcome = pending.then(() => 'resolved', (error: unknown) => (error as { code?: string }).code)
  // 在整体超时之前的最后一段扫码成功，取快照的时刻已经超过整体超时
  await h.clock.advance(4_000)
  h.sdk.sockets[1]!.emit('connection.update', { receivedPendingNotifications: true })
  await h.clock.advance(SNAPSHOT_GRACE_MS)
  assert.equal(await outcome, 'resolved')
})

test('login: 没安装 Baileys 时报错并给出安装命令', async () => {
  await assert.rejects(
    runLogin({ loadSdk: async () => { throw new Error('dsh-imi whatsapp: 未安装 @whiskeysockets/baileys。请在 dsh-imi 的包根目录运行：npm install @whiskeysockets/baileys@7.2.3') } }),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'sdk-missing' && error.message.includes('npm install @whiskeysockets/baileys@7.2.3'),
  )
})

test('login: 401 时提示重新运行，不再提到删除文件；440 时提示先停止其它进程', async () => {
  const rejected = harness()
  const first = rejected.start()
  await waitFor(() => rejected.sdk.sockets.length === 1)
  rejected.sdk.sockets[0]!.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } })
  await assert.rejects(first, (error: unknown) => {
    const login = error as { code?: string; message: string }
    return login.code === 'logged-out' && login.message.includes('401') && login.message.includes('重新运行本脚本') && !login.message.includes('删除')
  })
  assert.equal(rejected.sdk.sockets[0]!.endCalls, 1)

  const replaced = harness()
  const second = replaced.start()
  await waitFor(() => replaced.sdk.sockets.length === 1)
  replaced.sdk.sockets[0]!.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 440 } } } })
  await assert.rejects(second, (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'replaced' && error.message.includes('停止'))
})

test('login: 其它断开与超过 3 次的 515 都以 1 退出', async () => {
  const closed = harness()
  const first = closed.start()
  await waitFor(() => closed.sdk.sockets.length === 1)
  closed.sdk.sockets[0]!.emit('connection.update', { connection: 'close' })
  await assert.rejects(first, (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'closed' && (error as unknown as { exitCode: number }).exitCode === 1)

  const loops = harness()
  const second = loops.start()
  await waitFor(() => loops.sdk.sockets.length === 1)
  for (let i = 0; i < 4; i += 1) {
    const count = loops.sdk.sockets.length
    loops.sdk.sockets[count - 1]!.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 515 } } } })
    if (i < 3) await waitFor(() => loops.sdk.sockets.length === count + 1)
  }
  assert.equal(loops.sdk.sockets.length, 4)
  await assert.rejects(second, /连接已关闭/)
})

test('login: 整体超时与取消', async () => {
  const timed = harness({ timeoutMs: 5_000 })
  const pending = timed.start()
  // 先接上处理函数：拒绝发生在等待期间，不能让它成为未处理的拒绝。
  const outcome = pending.then(() => null, (error: unknown) => error)
  await waitFor(() => timed.clock.pending() > 0)
  await timed.clock.advance(5_000)
  const error = await outcome
  assert.ok(error instanceof Error && (error as { code?: string }).code === 'timeout' && error.message.includes('登录超时'))
  assert.equal(timed.sdk.sockets[0]!.endCalls, 1)

  const cancelled = harness()
  const controller = new AbortController()
  const cancelling = cancelled.start(controller.signal)
  const cancelledOutcome = cancelling.then(() => null, (error: unknown) => error)
  await waitFor(() => cancelled.sdk.sockets.length === 1)
  controller.abort()
  const cancelledError = await cancelledOutcome
  assert.ok(cancelledError instanceof Error && (cancelledError as unknown as { exitCode: number }).exitCode === 130)
})
