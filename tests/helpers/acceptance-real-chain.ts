// L3 real-chain harness.
//
// This is intentionally not started by default: the acceptance suite must not
// spawn a real `dsh` process, install a profile, or touch the network unless a
// human explicitly opts in. It wires:
//   real dsh process + isolated DSH_HOME + test profile
//   + fake-tui chat server/client + fake-gateway (DEEPSEEK_BASE_URL)
//   + a dsh-tui-shaped preset-patch row and `/preset`.
// Run:
//   DSH_IMI_REAL_CHAIN=1 DSH_IMI_REAL_CHAIN_READY=1 \
//     node --test tests/acceptance/real-chain.test.ts

import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { GroupMessage } from '../../backends/fake-tui/src/protocol/index.js'
import type { ChatClient } from './acceptance-chat-client.js'


const execFileAsync = promisify(execFile)

export const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url))

const BOT_USERNAME = 'dshbot'
const BOT_PASSWORD = 'botpass1234'
const ALICE_USERNAME = 'alice'
const ALICE_PASSWORD = 'alicepass1234'

/** fake-gateway 请求记录的使用面（tools/fake-gateway 的 createFakeGateway().requests 条目）。 */
export interface GatewayRequestView {
  purpose: string
  body?: Record<string, unknown> | null
}

/** fake-gateway 句柄的使用面。 */
export interface FakeGatewayHandle {
  url: string
  requests: GatewayRequestView[]
  close(): Promise<void>
}

/** 抛出值上可能带的 message（catch 到的是 unknown，只读这一个字段）。 */
interface ErrorView {
  message?: string
}

/** fake-tui chat server 句柄的使用面（dist 的 createChatServer 返回值子集）。 */
interface ChatServerView {
  host: string
  port: number
  stop(): Promise<void>
}

/** child_process 失败时的错误形状（execFile/spawn：stdout/stderr/message）。 */
interface ExecErrorView extends ErrorView {
  stdout?: string
  stderr?: string
}

export function realChainSkipReason(): string | false {
  if (process.env.DSH_IMI_REAL_CHAIN !== '1') {
    return 'L3 real-chain smoke is opt-in: set DSH_IMI_REAL_CHAIN=1 (requires dsh + fake-tui profile)'
  }
  if (process.env.DSH_IMI_REAL_CHAIN_READY !== '1') {
    return 'L3 real-chain smoke is opt-in: set DSH_IMI_REAL_CHAIN_READY=1 to allow a real dsh process'
  }
  const requirements: Array<[string, string]> = [
    ['fake-tui backend', 'dist/backends/fake-tui/src/index.js'],
    ['fake-tui chat server', 'dist/backends/fake-tui/app/chat-server/src/main.js'],
    ['profile setup', 'scripts/setup-profile.mjs'],
    ['dsh binary', '/usr/local/bin/dsh'],
  ]
  for (const [name, path] of requirements) {
    const absolute = path.startsWith('/') ? path : `${REPO_ROOT}${path}`
    if (!existsSync(absolute)) return `L3 prerequisite missing: ${name} (${path})`
  }
  return false
}

/** startGatewayForRealChain 的入参：scenario 缺省 'text'，其余原样转给 createFakeGateway。 */
export interface RealChainGatewayOptions {
  scenario?: string
  [key: string]: unknown
}

export async function startGatewayForRealChain(options: RealChainGatewayOptions = {}): Promise<FakeGatewayHandle> {
  const { createFakeGateway } = await import('../../tools/fake-gateway/src/index.js')
  return createFakeGateway({
    scenario: options.scenario ?? 'text',
    ...options,
  })
}

function silentLogger() {
  return { info() {}, warn() {}, debug() {}, error() {} }
}

function tail(text: unknown, limit = 4000): string {
  const value = String(text ?? '')
  return value.length <= limit ? value : value.slice(-limit)
}

function profilePatch({ serverPort, gatewayUrl }: { serverPort: number; gatewayUrl: string }): string {
  return `- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: fake-tui
    server: 127.0.0.1:${serverPort}
    usernameEnv: DSH_IMI_USERNAME
    passwordEnv: DSH_IMI_PASSWORD
    allowedUsers: []
    outboundQuote: none
    provider: deepseek-official
    model: deepseek-flash
    reasoningEffort: high
    permissionPreset: workspace-write
    toolSettleDelayMs: 500
    argsLineWidth: 150
    toolResultsLineWidth: 500
    textResultsLineWidth: 10000
    separator: '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎'
    markdown: false
    outputIntervalSec: 0

- id: llm-deepseek
  name: '@deepseek-ai/dsh-llm-deepseek-api-key'
  config:
    apiKeyEnv: DEEPSEEK_API_KEY
    baseURL: ${gatewayUrl}
    retryPolicy:
      mode: normal
      maxRetries: 0

# The exact dsh-tui preset-patch shape, with only the module name changed.
- insert:
    - id: my-preset-patch-standard
      name: '@deepseek-harness-imi/dsh-imi/preset-patch'
      config:
        preset: standard
        config:
          persona:
            prefix: PRESET-PATCH-OK. You are a coding agent.
          compaction-basic:
            headroomTokens: 0
            maxTokens: 131072
            thresholdRatio: 0.9
            retainRatio: 0.1
          tool-jobs:
            waitTimeoutMs: 120000
            maxWaitTimeoutMs: 120000
`
}

async function setupProfile({ profile, dshHome }: { profile: string; dshHome: string }): Promise<string> {
  const env = { ...process.env, DSH_HOME: dshHome }
  let output = ''
  try {
    const result = await execFileAsync(process.execPath, [
      join(REPO_ROOT, 'scripts', 'setup-profile.mjs'),
      profile,
    ], {
      cwd: REPO_ROOT,
      env,
      timeout: 90_000,
      maxBuffer: 16 * 1024 * 1024,
    })
    output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  } catch (error) {
    // execFile 失败时抛出的错误带 stdout/stderr/message。
    const failure = error as ExecErrorView
    const detail = `${failure.stdout ?? ''}${failure.stderr ?? ''}${failure.message ?? ''}`
    throw new Error(`L3 profile setup failed: ${tail(detail)}`)
  }
  return output
}

interface DumpConfigResult {
  ok: boolean
  output: string
  stderr: string
}

async function dumpConfig({ profile, dshHome, cwd }: { profile: string; dshHome: string; cwd: string }): Promise<DumpConfigResult> {
  const env = { ...process.env, DSH_HOME: dshHome, DSH_TELEMETRY_DISABLED: '1' }
  try {
    const result = await execFileAsync('dsh', ['--profile', profile, '--dump-config'], {
      cwd,
      env,
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
    })
    return { ok: true, output: result.stdout ?? '', stderr: result.stderr ?? '' }
  } catch (error) {
    // execFile 失败时抛出的错误带 stdout/stderr/message。
    const failure = error as ExecErrorView
    return {
      ok: false,
      output: `${failure.stdout ?? ''}`,
      stderr: `${failure.stderr ?? ''}${failure.message ?? ''}`,
    }
  }
}

function runtimeEnv({ dshHome, gatewayUrl, home }: { dshHome: string; gatewayUrl: string; home: string }): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    DSH_HOME: dshHome,
    DEEPSEEK_BASE_URL: gatewayUrl,
    DEEPSEEK_API_KEY: 'sk-fake-gateway',
    DSH_TELEMETRY_DISABLED: '1',
    DSH_IMI_USERNAME: BOT_USERNAME,
    DSH_IMI_PASSWORD: BOT_PASSWORD,
  }
}

/** dsh 进程的退出信息（exit 事件或 spawn error 之一）。 */
export interface DshExit {
  code: number | null
  signal: NodeJS.Signals | null
  error?: Error
}

/** 启动后的 dsh 子进程句柄（stdout/stderr 累积文本 + exited promise）。 */
export interface RunningDsh {
  child: ChildProcess
  exited: Promise<DshExit>
  stdout(): string
  stderr(): string
}

async function startDsh({ profile, env, cwd }: { profile: string; env: NodeJS.ProcessEnv; cwd: string }): Promise<RunningDsh> {
  const child = spawn('dsh', ['--profile', profile], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  child.stdout?.on('data', chunk => { stdout += chunk })
  child.stderr?.on('data', chunk => { stderr += chunk })
  const exited = new Promise<DshExit>(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
    child.once('error', error => resolve({ code: null, signal: null, error }))
  })
  return {
    child,
    exited,
    stdout: () => stdout,
    stderr: () => stderr,
  }
}

function exitFailure(running: RunningDsh, stage: string): Promise<never> {
  return running.exited.then(({ code, signal, error }) => {
    const detail = error === undefined ? '' : `: ${error.message ?? error}`
    throw new Error(`dsh exited before ${stage} (code=${String(code)}, signal=${String(signal)})${detail}`)
  })
}

async function raceExit<T>(promise: Promise<T>, running: RunningDsh, stage: string): Promise<T> {
  return Promise.race([promise, exitFailure(running, stage)])
}

async function terminateDsh(running: RunningDsh | undefined | null): Promise<void> {
  if (running === undefined || running === null) return
  const { child, exited } = running
  if (child.exitCode !== null || child.signalCode !== null) {
    await exited
    return
  }
  child.kill('SIGTERM')
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }, 5000)
  timer.unref?.()
  try { await exited } finally { clearTimeout(timer) }
}

function footerLine(text: unknown): string | null {
  for (const line of String(text ?? '').split('\n').reverse()) {
    if (/^ctx .+ · (running|idle) · .+ tps · ttft .+$/u.test(line)) return line
  }
  return null
}

/** idle 证据：带 idle footer 的气泡，或 '[状态变更] idle' 标记。 */
export interface IdleEvidence {
  kind: 'idle-footer' | 'idle-marker'
  message: GroupMessage
}

function idleEvidenceFromMessages(messages: GroupMessage[]): IdleEvidence | null {
  for (const message of messages) {
    if (message.senderUsername !== BOT_USERNAME) continue
    const footer = footerLine(message.text)
    if (footer !== null && / · idle · /u.test(footer)) return { kind: 'idle-footer', message }
    if (message.text === '[状态变更] idle') return { kind: 'idle-marker', message }
  }
  return null
}

/** smoke 过程中的阶段诊断（失败信息里回显）。 */
interface Diagnostics {
  stage: string
  profile: string
  root: string
  groupId?: string
  setupOutput?: string
  dumpConfig?: string
  idleTimeout?: boolean
}

/** runRealChainSmoke 的结果（real-chain.test.ts 断言的面）。 */
export interface RealChainResult {
  ok: boolean
  durationMs: number
  profile: string
  presetReply: string
  helpReply: string
  footerBubble: string
  /** 非空：footerMessage 由 footerLine(text) !== null 的谓词选中。 */
  footerLine: string
  idleKind: 'idle-footer' | 'idle-marker'
  idleBubble: string
  compactReply: string
  botMessages: string[]
  gatewayChatRequests: number
  presetPatchApplied: boolean
  presetToolsMounted: boolean
  dshStdout: string
  dshStderr: string
}

/**
 * End-to-end L3 smoke:
 *   isolated DSH_HOME/profile -> fake gateway -> fake chat server
 *   -> alice registers/invites dshbot -> dsh --profile -> @bot /help + hello
 *   -> assert help reply, footer bubble, idle evidence -> cleanup.
 *
 * Never runs unless realChainSkipReason() === false (two explicit env flags).
 */
export async function runRealChainSmoke(): Promise<RealChainResult> {
  const [
    { createFakeGateway },
    { createChatServer },
    { connectChat, waitForBotMessage, waitFor },
  ] = await Promise.all([
    import('../../tools/fake-gateway/src/index.js'),
    import('../../dist/backends/fake-tui/app/chat-server/src/server.js'),
    import('./acceptance-chat-client.js'),
  ])
  const startedAt = Date.now()
  const root = await mkdtemp(join(tmpdir(), 'dsh-imi-real-chain-'))
  const dshHome = join(root, 'dsh-home')
  const chatData = join(root, 'chat-data')
  const workDir = join(root, 'work')
  const home = join(root, 'home')
  const profile = `imi-acc-${process.pid}-${Date.now()}`
  const diagnostics: Diagnostics = { stage: 'init', profile, root }
  let gateway: FakeGatewayHandle | undefined
  let server: ChatServerView | undefined
  let alice: ChatClient | undefined
  let botAdmin: ChatClient | undefined
  let running: RunningDsh | undefined
  const cleanupErrors: unknown[] = []

  try {
    await mkdir(workDir, { recursive: true })
    await mkdir(home, { recursive: true })
    diagnostics.stage = 'gateway'
    gateway = await createFakeGateway({ scenario: 'text' })

    diagnostics.stage = 'chat-server'
    server = await createChatServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: chatData,
      logger: silentLogger(),
    })

    diagnostics.stage = 'chat-accounts'
    alice = await connectChat({ host: server.host, port: server.port })
    await alice.request('auth.register', {
      username: ALICE_USERNAME,
      displayName: 'Alice',
      password: ALICE_PASSWORD,
    })
    botAdmin = await connectChat({ host: server.host, port: server.port })
    await botAdmin.request('auth.register', {
      username: BOT_USERNAME,
      displayName: 'DSH Bot',
      password: BOT_PASSWORD,
    })
    await botAdmin.close()
    botAdmin = undefined
    const { group } = await alice.request('groups.create', { name: 'acceptance' })
    await alice.request('groups.invite', {
      groupId: group.id,
      username: BOT_USERNAME,
    })
    diagnostics.groupId = group.id

    diagnostics.stage = 'profile-setup'
    const setupOutput = await setupProfile({ profile, dshHome })
    diagnostics.setupOutput = setupOutput
    const profileDir = join(dshHome, 'profiles', profile)
    const patchPath = join(profileDir, 'cordis.patch.yml')
    await writeFile(patchPath, profilePatch({
      serverPort: server.port,
      gatewayUrl: gateway.url,
    }), 'utf8')

    const dump = await dumpConfig({ profile, dshHome, cwd: workDir })
    if (!dump.ok) {
      throw new Error(`L3 --dump-config failed:\n${tail(dump.stderr || dump.output)}`)
    }
    diagnostics.dumpConfig = 'ok'

    diagnostics.stage = 'dsh-start'
    const eventMark = alice.events.length
    running = await startDsh({
      profile,
      env: runtimeEnv({ dshHome, gatewayUrl: gateway.url, home }),
      cwd: workDir,
    })

    diagnostics.stage = 'bot-online'
    await raceExit(alice.waitForEvent(event => {
      // presence.changed 的 data 形状（协议 data 是 JSON 对象）。
      const data = event.data as { username?: string; state?: string } | undefined
      return event.event === 'presence.changed'
        && data?.username === BOT_USERNAME
        && data?.state === 'online'
    }, { timeoutMs: 30_000, fromIndex: eventMark }), running, 'bot-online')

    // The server broadcasts presence before sending the auth response; the
    // backend's onReady/account and listener readiness follow on the next ticks.
    // Give the runtime a beat, and retry /help once if the first bubble was sent
    // in that tiny window (a missed inbound message is not replayed by DSH).
    await new Promise(resolve => { setTimeout(resolve, 500) })

    diagnostics.stage = 'preset'
    await alice.request('messages.send', {
      groupId: group.id,
      text: `@${BOT_USERNAME} /preset`,
    })
    const presetReply = await raceExit(waitForBotMessage(
      alice,
      group.id,
      message => String(message.text).includes('preset: standard')
        && String(message.text).includes('可用 presets：'),
      { timeoutMs: 10_000 },
    ), running, 'preset reply')

    diagnostics.stage = 'help'
    let helpReply: GroupMessage | undefined
    let lastHelpError: unknown
    for (let attempt = 0; attempt < 2 && helpReply === undefined; attempt += 1) {
      await alice.request('messages.send', {
        groupId: group.id,
        text: `@${BOT_USERNAME} /help`,
      })
      try {
        helpReply = await raceExit(waitForBotMessage(
          alice,
          group.id,
          message => String(message.text).includes('可用命令：'),
          { timeoutMs: 10_000 },
        ), running, 'help reply')
      } catch (error) {
        lastHelpError = error
      }
    }
    if (helpReply === undefined) throw lastHelpError

    diagnostics.stage = 'turn'
    await alice.request('messages.send', {
      groupId: group.id,
      text: `@${BOT_USERNAME} hello`,
    })
    const footerMessage = await raceExit(waitForBotMessage(
      alice,
      group.id,
      message => footerLine(message.text) !== null,
      { timeoutMs: 30_000 },
    ), running, 'footer bubble')

    diagnostics.stage = 'idle'
    let idleEvidence = idleEvidenceFromMessages((await alice.request('groups.open', {
      groupId: group.id,
      limit: 200,
    })).messages ?? [])
    if (idleEvidence === null) {
      try {
        await waitFor(async () => {
          // alice 已在上方赋值且不再改写；闭包内 TS 不保留 let 的收窄。
          const opened = await alice!.request('groups.open', { groupId: group.id, limit: 200 })
          idleEvidence = idleEvidenceFromMessages(opened.messages ?? [])
          return idleEvidence !== null
        }, { timeoutMs: 15_000, intervalMs: 100 })
      } catch (error) {
        diagnostics.idleTimeout = true
      }
    }

    const history = await alice.request('groups.open', { groupId: group.id, limit: 200 })
    const botMessages = (history.messages ?? [])
      .filter(message => message.senderUsername === BOT_USERNAME)
      .map(message => message.text)
    const gatewayChatRequests = gateway.requests.filter(request => request.purpose === 'chat').length
    const presetPatchApplied = gateway.requests.some(request => request.purpose === 'chat'
      && JSON.stringify(request.body).includes('PRESET-PATCH-OK'))
    const presetToolsMounted = gateway.requests.some(request => request.purpose === 'chat'
      && Array.isArray(request.body?.tools)
      && request.body.tools.some(tool => tool?.name === 'bash'))

    if (idleEvidence === null) {
      throw new Error(`L3 idle evidence missing; bot messages=${JSON.stringify(botMessages.slice(-8))}`)
    }

    diagnostics.stage = 'compact'
    await alice.request('messages.send', {
      groupId: group.id,
      text: `@${BOT_USERNAME} /compact`,
    })
    const compactReply = await raceExit(waitForBotMessage(
      alice,
      group.id,
      message => /Compacted|上下文已压缩/u.test(String(message.text)),
      { timeoutMs: 20_000 },
    ), running, 'compact reply')

    return {
      ok: true,
      durationMs: Date.now() - startedAt,
      profile,
      presetReply: presetReply.text,
      helpReply: helpReply.text,
      footerBubble: footerMessage.text,
      footerLine: footerLine(footerMessage.text)!, // 非空：footerMessage 由 footerLine !== null 的谓词选中
      idleKind: idleEvidence.kind,
      idleBubble: idleEvidence.message.text,
      compactReply: compactReply.text,
      botMessages,
      gatewayChatRequests,
      presetPatchApplied,
      presetToolsMounted,
      dshStdout: tail(running.stdout()),
      dshStderr: tail(running.stderr()),
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    const runtimeInfo = running === undefined
      ? ''
      : `\n--- dsh stdout ---\n${tail(running.stdout())}\n--- dsh stderr ---\n${tail(running.stderr())}`
    const setupInfo = diagnostics.setupOutput === undefined
      ? ''
      : `\n--- profile setup ---\n${tail(diagnostics.setupOutput)}`
    throw new Error(`L3 real-chain smoke failed at ${diagnostics.stage}: ${detail}${setupInfo}${runtimeInfo}`)
  } finally {
    try { await terminateDsh(running) } catch (error) { cleanupErrors.push(error) }
    try { await alice?.close() } catch (error) { cleanupErrors.push(error) }
    try { await botAdmin?.close() } catch (error) { cleanupErrors.push(error) }
    try { await server?.stop() } catch (error) { cleanupErrors.push(error) }
    try { await gateway?.close() } catch (error) { cleanupErrors.push(error) }
    try { await rm(root, { recursive: true, force: true }) } catch (error) { cleanupErrors.push(error) }
    if (cleanupErrors.length > 0) {
      throw new Error(`L3 cleanup failed: ${cleanupErrors.map(error => String((error as ErrorView | null | undefined)?.message ?? error)).join('; ')}`)
    }
  }
}
