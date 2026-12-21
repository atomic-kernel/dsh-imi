import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createInteractions } from '../dist/src/interactions/index.js'
import { createHarness, flush, hostErrorShape, makeFakeCtx, makeFakeMachine, makeLogger } from './interactions-helpers.js'
import type { Agent, HostContext, Logger } from '../src/host.js'

const SRC_FILES = ['index.ts', 'parse.ts', 'texts.ts'].map(name =>
  fileURLToPath(new URL(`../src/interactions/${name}`, import.meta.url)))

test('wire：注册两个 waterfall、幂等返回同一 disposer、disposer 只注销', async () => {
  const h = createHarness()
  assert.equal(h.handlers.size, 2)
  const same = h.interactions.wire()
  assert.equal(h.handlers.size, 2)
  assert.equal(typeof same, 'function')

  same()
  assert.equal(h.handlers.size, 0)
  assert.deepEqual(new Set(h.unregistered), new Set(['approval/request', 'user-questions/request']))
  same() // disposer 幂等
  assert.equal(h.handlers.size, 0)
})

test('wire：disposer 后可重新 wire；不重复注册', async () => {
  const h = createHarness()
  const dispose = h.interactions.wire()
  assert.equal(h.onCalls(), 2) // 重复 wire 未增加注册
  dispose()
  h.interactions.wire()
  assert.equal(h.handlers.size, 2)
  assert.equal(h.onCalls(), 4)
})

test('dispose 后捕获到的 handler fail-closed，不悬挂', async () => {
  const fake = makeFakeCtx()
  const machine = makeFakeMachine()
  // 假宿主：ctx 只有 on；主 agent 是身份占位对象（interactions 只做身份比较）。
  const interactions = createInteractions({
    ctx: fake.ctx as unknown as HostContext, machine, getMainAgent: () => ({}) as unknown as Agent, logger: makeLogger(),
    pushEvent: () => {},
  })
  interactions.wire()
  const approvalHandler = fake.handlers.get('approval/request')
  const questionHandler = fake.handlers.get('user-questions/request')
  assert.ok(approvalHandler && questionHandler) // 上一行 wire 已注册两个 answerer
  interactions.wire()()
  assert.equal(fake.handlers.size, 0)

  assert.equal(await approvalHandler({ agent: {}, toolName: 'a' }), 'cancelled')
  // answerer 返回 settle promise（fake handler 的返回类型是 unknown）。
  await assert.rejects(questionHandler({ agent: {}, questions: [] }, async () => ({ answers: [] })) as Promise<unknown>,
    error => hostErrorShape(error).name === 'UserQuestionError' && hostErrorShape(error).code === 'ASK_ABORTED')
})

test('approval answerer 不按 agent 过滤：子 agent 审批也接管', async () => {
  const h = createHarness()
  const p = h.approval({ agent: { id: 'sub-agent' }, toolName: 'bash' })
  await flush()
  assert.equal(h.machine.sendTexts[0], '[审批] bash\n原因：无\n回复：允许 / 拒绝；/esc 拒绝')
  await h.interactions.handleInput('允许')
  assert.equal(await p, 'allowed-once')
})

test('question answerer 只接管 mainAgent；非主/agentless next()', async () => {
  const h = createHarness({ main: { id: 'main' } })
  let nextCalls = 0
  const next = async () => { nextCalls += 1; return { answers: [{ id: 'x', selected: [] }], tag: 'next' } }

  const other = await h.question({ agent: { id: 'other' }, questions: [{ id: 'q', question: 'Q' }] }, next)
  assert.equal(nextCalls, 1)
  assert.equal(other.tag, 'next')

  const agentless = await h.question({ questions: [{ id: 'q', question: 'Q' }] }, next)
  assert.equal(nextCalls, 2)
  assert.equal(agentless.tag, 'next')
  assert.equal(h.machine.sendTexts.length, 0) // 都不发提示

  const p = h.question({ agent: h.main, questions: [{ id: 'q', question: 'Q' }] }, next)
  await flush()
  assert.equal(h.machine.sendTexts[0], '[问卷] (1/1) Q\n/reply <自定义回答>')
  await h.interactions.handleInput('/reply ok')
  assert.deepEqual(await p, { answers: [{ id: 'q', selected: [], custom: 'ok' }] })
  assert.equal(nextCalls, 2) // main 不 next
})

test('getMainAgent 抛错 → log + next()，不接管', async () => {
  const logger = makeLogger()
  const fake = makeFakeCtx()
  const machine = makeFakeMachine()
  const interactions = createInteractions({
    ctx: fake.ctx as unknown as HostContext, machine, getMainAgent: () => { throw new Error('session unavailable') }, logger,
    pushEvent: () => {},
  })
  interactions.wire()
  let nextCalls = 0
  const next = async () => { nextCalls += 1; return { answers: [] } }
  const questionHandler = fake.handlers.get('user-questions/request')
  assert.ok(questionHandler) // 上方 wire 已注册
  const result = await questionHandler({ agent: {}, questions: [] }, next)
  assert.deepEqual(result, { answers: [] })
  assert.equal(nextCalls, 1)
  assert.ok(logger.lines.length >= 1)
  assert.match(String(logger.lines[0][0]), /getMainAgent failed/)
})

test('问卷 reject 形状：ASK_CANCELLED / ASK_ABORTED 可被 host 还原', async () => {
  const h = createHarness()
  const p = h.question({ agent: h.main, questions: [{ id: 'q', question: 'Q' }] })
  await flush()
  await h.interactions.handleInput('/esc')
  const cancelError = await p.catch(error => error)
  assert.deepEqual(hostErrorShape(cancelError), {
    name: 'UserQuestionError',
    message: 'the user cancelled ask_user_question',
    code: 'ASK_CANCELLED',
  })
  assert.equal(hostRestorable(cancelError), true)

  const h2 = createHarness()
  const second = h2.question({ agent: h2.main, questions: [{ id: 'q', question: 'Q' }] })
  await flush()
  h2.interactions.reset()
  const abortError = await second.catch(error => error)
  assert.deepEqual(hostErrorShape(abortError), {
    name: 'UserQuestionError',
    message: 'ask_user_question was aborted before the user answered',
    code: 'ASK_ABORTED',
  })
  assert.equal(hostRestorable(abortError), true)
})

/** 复刻宿主 restoreUserQuestionError 的判据（isRecord + name/message/code string）。 */
function hostRestorable(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return record.name === 'UserQuestionError'
    && typeof record.message === 'string'
    && typeof record.code === 'string'
}

test('wire 半注册：第二个 ctx.on 抛错 → 注销第一个并抛，后续可重试', () => {
  const firstDisposers: string[] = []
  let calls = 0
  let failNext = true
  // 假 ctx：只有 on（wire 只消费它）。
  const ctx = {
    on(name: string) {
      calls += 1
      if (failNext && calls === 2) {
        failNext = false
        throw new Error('register failed')
      }
      firstDisposers.push(name)
      return () => { firstDisposers.push(`dispose:${name}`) }
    },
  }
  const interactions = createInteractions({
    ctx: ctx as unknown as HostContext, machine: makeFakeMachine(), getMainAgent: () => ({}) as unknown as Agent, logger: makeLogger(),
    pushEvent: () => {},
  })
  assert.throws(() => interactions.wire(), /register failed/)
  assert.deepEqual(firstDisposers, ['approval/request', 'dispose:approval/request'])

  // 半注册失败后 wired 未占用，可再次 wire（fake 允许重试）
  calls = 0
  firstDisposers.length = 0
  interactions.wire()
  assert.equal(firstDisposers.length, 2)
})

test('工厂依赖校验：缺 ctx.on / machine 方法 / getMainAgent / logger 时抛', () => {
  const base: Parameters<typeof createInteractions>[0] = {
    ctx: { on() {} } as unknown as HostContext, machine: makeFakeMachine(), getMainAgent: () => ({}) as unknown as Agent,
    logger: makeLogger(), pushEvent: () => {},
  }
  // @ts-expect-error 故意传缺 on 的 ctx，验证 fail-fast
  assert.throws(() => createInteractions({ ...base, ctx: {} }), /missing ctx\.on/)
  // @ts-expect-error 故意把 machine.sendRealtimeSeq 置空，验证 fail-fast
  assert.throws(() => createInteractions({ ...base, machine: { ...makeFakeMachine(), sendRealtimeSeq: undefined } }),
    /missing machine\.sendRealtimeSeq/)
  // @ts-expect-error 故意缺 getMainAgent，验证 fail-fast
  assert.throws(() => createInteractions({ ...base, getMainAgent: undefined }), /missing getMainAgent/)
  // @ts-expect-error 故意传缺 warn 的 logger，验证 fail-fast
  assert.throws(() => createInteractions({ ...base, logger: {} }), /missing logger\.warn/)
  // @ts-expect-error 故意传无 warn 的函数 logger，验证 fail-fast
  assert.throws(() => createInteractions({ ...base, logger: () => {} }), /missing logger\.warn/)
})

test('logger 接受 DSH callable LoggerService（typeof function + .warn）', async () => {
  const calls: unknown[][] = []
  // 假 logger：只有函数本体 + warn（Logger.info 不实现；interactions 只消费 warn）。
  const logger = Object.assign(
    (...args: unknown[]) => { calls.push(['call', ...args]) },
    { warn: (...args: unknown[]) => { calls.push(['warn', ...args]) } },
  ) as unknown as Logger
  assert.equal(typeof logger, 'function')

  const fake = makeFakeCtx()
  const machine = makeFakeMachine()
  const interactions = createInteractions({
    ctx: fake.ctx as unknown as HostContext,
    machine,
    getMainAgent: () => { throw new Error('no main agent') },
    logger,
    pushEvent: () => {},
  })
  interactions.wire()

  // 触发 safeMainAgent 的 warn 路径，确认 callable logger.warn 可调用。
  const questionHandler = fake.handlers.get('user-questions/request')
  assert.ok(questionHandler) // 上方 wire 已注册
  await questionHandler(
    { agent: {}, questions: [] },
    async () => ({ answers: [] }),
  )
  assert.ok(calls.some(([kind, message]) =>
    kind === 'warn' && String(message).includes('getMainAgent failed')))
})

test('无 console / 无 timer：扫描 src/interactions', async () => {
  for (const file of SRC_FILES) {
    const source = await readFile(file, 'utf8')
    assert.equal(/\bconsole\./.test(source), false, `${file} 不应使用 console`)
    assert.equal(/\b(setTimeout|setInterval|setImmediate)\s*\(/.test(source), false,
      `${file} 不应使用 timer`)
  }
})
