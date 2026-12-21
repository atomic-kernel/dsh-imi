import test from 'node:test'
import { inspect } from 'node:util'
import assert from 'node:assert/strict'
import {
  abortableRequest, createHarness, deferred, flush, hostErrorShape,
} from './interactions-helpers.js'
import { APPROVAL_ESC, APPROVAL_INVALID, QUESTION_CANCEL } from '../dist/src/interactions/texts.js'

const APPROVAL_A = '[审批] a\n原因：无\n回复：允许 / 拒绝；/esc 拒绝'
const APPROVAL_B = '[审批] b\n原因：无\n回复：允许 / 拒绝；/esc 拒绝'
const Q1_OPTIONS = { id: 'a', question: 'Q1', options: [{ label: '甲' }, { label: '乙' }, { label: '丙' }] }
const Q2_OPTIONS = { id: 'b', question: 'Q2', options: [{ label: 'A' }, { label: 'B' }] }
const NO_OPTIONS_1 = { id: 'a', question: 'Q1' }
const NO_OPTIONS_2 = { id: 'b', question: 'Q2' }

test('审批：固定三行提示、带空白的允许（trim 后匹配）、不额外回执、token 一次', async () => {
  const h = createHarness()
  const p = h.approval({ agent: { id: 'sub' }, toolName: 'bash', reason: 'need\nperm' })
  await flush()
  assert.equal(h.machine.sendTexts[0], '[审批] bash\n原因：need perm\n回复：允许 / 拒绝；/esc 拒绝')
  assert.equal(h.machine.startLog.length, 1)

  // 引用已是独立的 quote 气泡（input 路由无视），这里只验证正文自身的 trim。
  assert.equal(await h.interactions.handleInput(' 允许 '), true)
  assert.equal(await p, 'allowed-once')
  assert.equal(h.machine.endLog.length, 1)
  assert.equal(h.machine.sendTexts.length, 1)
  assert.equal(h.interactions.isActive(), false)
})

test('审批：拒绝无确认气泡；/esc 带参数等价拒绝并回确认', async () => {
  const h = createHarness()
  const p = h.approval({ agent: {}, toolName: 'a' })
  await flush()
  await h.interactions.handleInput('拒绝')
  assert.equal(await p, 'rejected')
  assert.equal(h.machine.sendTexts.length, 1)

  const h2 = createHarness()
  const p2 = h2.approval({ agent: {}, toolName: 'a' })
  await flush()
  await h2.interactions.handleInput('/esc 多余参数')
  assert.equal(await p2, 'rejected')
  assert.equal(h2.machine.sendTexts[1], APPROVAL_ESC)
})

test('审批：无效输入回无效回复并重发提示，仍 pending；随后合法答案生效', async () => {
  const h = createHarness()
  const p = h.approval({ agent: {}, toolName: 'x' })
  await flush()
  let settled = false
  void p.then(() => { settled = true })

  await h.interactions.handleInput('允许。')
  await flush()
  assert.equal(h.machine.sendTexts[1], APPROVAL_INVALID)
  assert.equal(h.machine.sendTexts[2], '[审批] x\n原因：无\n回复：允许 / 拒绝；/esc 拒绝')
  assert.equal(settled, false)
  assert.equal(h.interactions.isActive(), true)

  await h.interactions.handleInput('允许')
  assert.equal(await p, 'allowed-once')
})

test('审批：提示发送失败 fail-closed cancelled，队列下一项照常提示/可答', async () => {
  const h = createHarness()
  h.machine.sendPlan.push(false)
  const p1 = h.approval({ agent: {}, toolName: 'a' })
  const p2 = h.approval({ agent: {}, toolName: 'b' })
  await flush()

  assert.equal(await p1, 'cancelled')
  await flush()
  assert.deepEqual(h.machine.sendTexts, [APPROVAL_A, APPROVAL_B])
  assert.equal(h.machine.startLog.length, 2)
  assert.equal(h.machine.endLog.length, 1)

  await h.interactions.handleInput('拒绝')
  assert.equal(await p2, 'rejected')
})

test('审批：sendRealtime throw / undefined 都按失败 fail-closed', async () => {
  for (const step of ['throw', 'undefined'] as const) {
    const h = createHarness()
    h.machine.sendPlan.push(step)
    const p = h.approval({ agent: {}, toolName: 'a' })
    await flush()
    assert.equal(await p, 'cancelled', `${step} 应 cancelled`)
    assert.equal(h.machine.sendLog.length, 1)
  }
})

test('问卷：两页逐题、序号映射 label、/reply 多行、最终 answers 形状', async () => {
  const h = createHarness({ main: {} })
  const p = h.question({ agent: h.main, questions: [Q1_OPTIONS, NO_OPTIONS_2] })
  await flush()
  assert.equal(h.machine.sendTexts[0],
    '[问卷] (1/2) Q1\n1. 甲\n2. 乙\n3. 丙\n/reply <自定义回答>')

  await h.interactions.handleInput('2')
  assert.equal(h.machine.sendTexts[1], '[问卷] (2/2) Q2\n/reply <自定义回答>')

  await h.interactions.handleInput('/reply 自定义\n答案')
  assert.deepEqual(await p, {
    answers: [
      { id: 'a', selected: ['乙'] },
      { id: 'b', selected: [], custom: '自定义\n答案' },
    ],
  })
  assert.equal(h.machine.startLog.length, 1) // 分页不重开 token
  assert.equal(h.machine.endLog.length, 1)
  assert.equal(h.interactions.isActive(), false)
})

test('问卷：多选逗号/全角逗号/去重保序；单选 1,1 去重后合法', async () => {
  const h = createHarness()
  const p = h.question({
    agent: h.main,
    questions: [{ ...Q1_OPTIONS, multiSelect: true }],
  })
  await flush()
  await h.interactions.handleInput('2，2,1')
  assert.deepEqual((await p).answers[0].selected, ['乙', '甲'])

  const h2 = createHarness()
  const p2 = h2.question({ agent: h2.main, questions: [Q1_OPTIONS] })
  await flush()
  await h2.interactions.handleInput('1,1')
  assert.deepEqual((await p2).answers[0].selected, ['甲'])
})

test('问卷：四种无效指导文案，且不改页码/答案、不重发题目', async () => {
  // 有选项、首页
  {
    const h = createHarness()
    const p = h.question({ agent: h.main, questions: [Q1_OPTIONS] })
    await flush()
    await h.interactions.handleInput('选项文字')
    assert.equal(h.machine.sendTexts[1],
      '请回复选项序号（多选可用逗号，如 1,2），或 /reply <自定义回答>；/esc 取消问卷。')
    assert.equal(h.machine.sendTexts.length, 2) // 不重发题目
    await h.interactions.handleInput('1')
    assert.deepEqual((await p).answers[0].selected, ['甲'])
  }
  // 有选项、后续页
  {
    const h = createHarness()
    const p = h.question({ agent: h.main, questions: [Q1_OPTIONS, Q2_OPTIONS] })
    await flush()
    await h.interactions.handleInput('1')
    await h.interactions.handleInput('选项文字')
    assert.equal(h.machine.sendTexts[2],
      '请回复选项序号（多选可用逗号，如 1,2），或 /reply <自定义回答>；/esc 返回上一页。')
    await h.interactions.handleInput('2')
    assert.deepEqual((await p).answers[1].selected, ['B'])
  }
  // 无选项、首页
  {
    const h = createHarness()
    const p = h.question({ agent: h.main, questions: [NO_OPTIONS_1] })
    await flush()
    await h.interactions.handleInput('1')
    assert.equal(h.machine.sendTexts[1], '请使用 /reply <自定义回答>；/esc 取消问卷。')
    await h.interactions.handleInput('/reply ok')
    assert.deepEqual((await p).answers[0], { id: 'a', selected: [], custom: 'ok' })
  }
  // 无选项、后续页
  {
    const h = createHarness()
    const p = h.question({ agent: h.main, questions: [NO_OPTIONS_1, NO_OPTIONS_2] })
    await flush()
    await h.interactions.handleInput('/reply first')
    await h.interactions.handleInput('1')
    assert.equal(h.machine.sendTexts[2], '请使用 /reply <自定义回答>；/esc 返回上一页。')
    await h.interactions.handleInput('/reply second')
    assert.deepEqual((await p).answers[1], { id: 'b', selected: [], custom: 'second' })
  }
})

test('问卷：首页 /esc 取消整批 → reject ASK_CANCELLED + 确认，不 end 两次', async () => {
  const h = createHarness()
  const p = h.question({ agent: h.main, questions: [Q1_OPTIONS, Q2_OPTIONS] })
  await flush()
  await h.interactions.handleInput('/esc')
  await assert.rejects(p, error => hostErrorShape(error).name === 'UserQuestionError' && hostErrorShape(error).code === 'ASK_CANCELLED')
  assert.equal(h.machine.sendTexts[1], QUESTION_CANCEL)
  assert.deepEqual(hostErrorShape(await p.catch(error => error)).code, 'ASK_CANCELLED')
  assert.equal(h.machine.endLog.length, 1)
  assert.equal(h.interactions.isActive(), false)
})

test('问卷：后续页 /esc 回退 → 清上一页答案 + 确认 + 重发；重答覆盖', async () => {
  const h = createHarness()
  const p = h.question({ agent: h.main, questions: [Q1_OPTIONS, Q2_OPTIONS] })
  await flush()
  await h.interactions.handleInput('1') // page1 甲
  await h.interactions.handleInput('/esc') // 回 page1，清答案
  assert.equal(h.machine.sendTexts[2], '[问卷] 回到第 1 题。')
  assert.equal(h.machine.sendTexts[3],
    '[问卷] (1/2) Q1\n1. 甲\n2. 乙\n3. 丙\n/reply <自定义回答>')

  await h.interactions.handleInput('2') // 重答 page1 乙
  await h.interactions.handleInput('1') // page2 A
  const result = await p
  assert.deepEqual(result.answers[0].selected, ['乙'])
  assert.deepEqual(result.answers[1].selected, ['A'])
})

test('问卷：后续页提示发送失败 → reject ASK_CANCELLED，队列下一项继续', async () => {
  const h = createHarness()
  h.machine.sendPlan.push(true, false) // 首页 ok，下一页失败
  const p1 = h.question({ agent: h.main, questions: [Q1_OPTIONS, Q2_OPTIONS] })
  const p2 = h.approval({ agent: {}, toolName: 'b' })
  await flush()
  await h.interactions.handleInput('1')
  await assert.rejects(p1, error => hostErrorShape(error).name === 'UserQuestionError' && hostErrorShape(error).code === 'ASK_CANCELLED')
  await flush()
  assert.equal(h.machine.sendTexts.at(-1), APPROVAL_B)
  await h.interactions.handleInput('允许')
  assert.equal(await p2, 'allowed-once')
})

test('abort：当前审批/问卷静默结算、无气泡；后续队列继续', async () => {
  // 审批当前
  {
    const h = createHarness()
    const { request, controller } = abortableRequest({ agent: {}, toolName: 'a' })
    const p = h.approval(request)
    await flush()
    controller.abort()
    assert.equal(await p, 'cancelled')
    assert.equal(h.machine.sendTexts.length, 1)
    assert.equal(h.machine.endLog.length, 1)
    assert.equal(h.interactions.isActive(), false)
  }
  // 问卷当前
  {
    const h = createHarness()
    const { request, controller } = abortableRequest({ agent: h.main, questions: [Q1_OPTIONS] })
    const p = h.question(request)
    await flush()
    controller.abort()
    await assert.rejects(p, error => hostErrorShape(error).code === 'ASK_ABORTED')
    assert.equal(h.machine.sendTexts.length, 1)
    assert.equal(h.machine.endLog.length, 1)
  }
})

test('abort：queued 问卷静默 reject ASK_ABORTED，不提示、不占 token', async () => {
  const h = createHarness()
  const p1 = h.approval({ agent: {}, toolName: 'a' })
  await flush()
  const { request, controller } = abortableRequest({ agent: h.main, questions: [Q1_OPTIONS] })
  const p2 = h.question(request)
  controller.abort()
  await assert.rejects(p2, error => hostErrorShape(error).code === 'ASK_ABORTED')
  assert.equal(h.machine.startLog.length, 1) // 问卷从未提升
  assert.equal(h.machine.sendTexts.length, 1) // 只有审批提示

  await h.interactions.handleInput('拒绝')
  assert.equal(await p1, 'rejected')
})

test('abort：deferred 发送中 abort → 立即结算，晚到 false 不触发 fail-closed', async () => {
  const h = createHarness()
  const pending = deferred()
  h.machine.sendPlan.push(pending)
  const { request, controller } = abortableRequest({ agent: {}, toolName: 'a' })
  const p = h.approval(request)
  await flush()

  controller.abort()
  assert.equal(await p, 'cancelled')
  assert.equal(h.machine.endLog.length, 1)
  pending.resolve(false)
  await flush()
  assert.equal(h.machine.sendTexts.length, 1)
  assert.equal(h.interactions.isActive(), false)
})

test('abort：settle 后迟到 abort 为 no-op（listener 已移除）', async () => {
  const h = createHarness()
  const { request, controller } = abortableRequest({ agent: {}, toolName: 'a' })
  const p = h.approval(request)
  await flush()
  await h.interactions.handleInput('允许')
  assert.equal(await p, 'allowed-once')
  controller.abort()
  await flush()
  assert.equal(h.machine.endLog.length, 1)
  assert.equal(h.machine.sendTexts.length, 1)
})

test('reset：当前+排队静默结算、无气泡、不 end token、不再提示；幂等', async () => {
  const h = createHarness()
  const p1 = h.approval({ agent: {}, toolName: 'a' })
  const p2 = h.question({ agent: h.main, questions: [Q1_OPTIONS] })
  await flush()
  h.interactions.reset()

  assert.equal(await p1, 'cancelled')
  await assert.rejects(p2, error => hostErrorShape(error).code === 'ASK_ABORTED')
  assert.equal(h.machine.sendTexts.length, 1) // 只有当前审批提示；排队问卷未提示
  assert.equal(h.machine.endLog.length, 0) // reset 不调用 onInteractionEnd
  assert.equal(h.interactions.isActive(), false)

  h.interactions.reset() // 幂等
  await flush()
  assert.equal(h.machine.sendTexts.length, 1)
})

test('reset：deferred 发送中 reset → 晚到结果忽略、无新提示/无二次结算', async () => {
  const h = createHarness()
  const pending = deferred()
  h.machine.sendPlan.push(pending)
  const p = h.approval({ agent: {}, toolName: 'a' })
  await flush()
  h.interactions.reset()
  assert.equal(await p, 'cancelled')
  pending.resolve(true)
  await flush()
  assert.equal(h.machine.sendTexts.length, 1)
  assert.equal(h.machine.endLog.length, 0)
  assert.equal(h.interactions.isActive(), false)
})

test('竞态：答案先到、初始提示晚到 false → 以答案为准，不 fail-closed', async () => {
  const h = createHarness()
  const pending = deferred()
  h.machine.sendPlan.push(pending)
  const p = h.approval({ agent: {}, toolName: 'a' })
  await flush()

  await h.interactions.handleInput('允许') // 提示还没发完
  assert.equal(await p, 'allowed-once')
  pending.resolve(false)
  await flush()
  assert.equal(h.machine.sendTexts.length, 1)
  assert.equal(h.machine.endLog.length, 1)
})

test('竞态：问卷翻页后旧提示晚到 false → Sent(false) 按入队序 fail-closed（M4 全序）', async () => {
  const h = createHarness()
  const first = deferred()
  h.machine.sendPlan.push(first, true, true)
  const p = h.question({ agent: h.main, questions: [Q1_OPTIONS, Q2_OPTIONS] })
  await flush()

  await h.interactions.handleInput('1') // 翻页，发送 page2 提示（gen 机制已删）
  const rejected = assert.rejects(p, error => hostErrorShape(error).code === 'ASK_CANCELLED') // 先挂 handler 再触发
  first.resolve(false) // 旧 page1 提示失败，Sent 事件晚到：token 仍 active → fail-closed
  await flush()
  assert.equal(h.interactions.isActive(), false)
  await rejected
})

test('队列：审批+问卷混合 FIFO、isActive 含排队、最后一个 settle 同步 false', async () => {
  const h = createHarness()
  const p1 = h.approval({ agent: {}, toolName: 'a' })
  const p2 = h.question({ agent: h.main, questions: [NO_OPTIONS_1] })
  await flush()
  assert.equal(h.machine.sendTexts.length, 1) // 只有队首提示
  assert.equal(h.interactions.isActive(), true)

  await h.interactions.handleInput('拒绝')
  assert.equal(await p1, 'rejected')
  await flush()
  assert.equal(h.machine.sendTexts[1], '[问卷] (1/1) Q1\n/reply <自定义回答>')
  assert.equal(h.interactions.isActive(), true)

  await h.interactions.handleInput('/reply ok')
  await p2
  assert.equal(h.interactions.isActive(), false)
})

test('终止确认顺序：end token → 确认 → 下一 start → 下一提示', async () => {
  const h = createHarness()
  const p1 = h.approval({ agent: {}, toolName: 'a' })
  const p2 = h.approval({ agent: {}, toolName: 'b' })
  await flush()
  await h.interactions.handleInput('/esc')
  assert.equal(await p1, 'rejected')
  await flush()

  assert.deepEqual(h.machine.sendTexts, [APPROVAL_A, APPROVAL_ESC, APPROVAL_B])
  // sendLog[1] 是确认：发送时已有 1 次 end；sendLog[2] 是下一提示：已有 2 次 start
  assert.equal(h.machine.sendLog[1].ends, 1)
  assert.equal(h.machine.sendLog[2].starts, 2)
})

test('F1：onInteractionStart 抛错 → 当前 cancelled，下一项继续', async () => {
  const h = createHarness()
  h.machine.failStartOnce()
  const p1 = h.approval({ agent: {}, toolName: 'a' })
  const p2 = h.approval({ agent: {}, toolName: 'b' })
  await flush()

  assert.equal(await p1, 'cancelled')
  await flush()
  assert.equal(h.machine.sendTexts.at(-1), APPROVAL_B)
  await h.interactions.handleInput('拒绝')
  assert.equal(await p2, 'rejected')
})

test('F9：token 被外部清空且 entry 未 settle → 发送路径 fail-closed，不悬挂', async () => {
  const h = createHarness()
  const p = h.approval({ agent: {}, toolName: 'a' })
  await flush()
  h.machine.clearTokens() // 模拟 output idle/close 清 token
  await h.interactions.handleInput('乱写') // 无效答案触发 sendBubble
  assert.equal(await p, 'cancelled')
  assert.equal(h.interactions.isActive(), false)
})

test('连续 /esc：逐个取消队首交互，队列清空后 isActive=false', async () => {
  const h = createHarness()
  const p1 = h.approval({ agent: {}, toolName: 'a' })
  const p2 = h.approval({ agent: {}, toolName: 'b' })
  await flush()
  await h.interactions.handleInput('/esc')
  assert.equal(await p1, 'rejected')
  await flush()
  assert.equal(h.machine.sendTexts.at(-1), APPROVAL_B)
  await h.interactions.handleInput('/esc')
  assert.equal(await p2, 'rejected')
  assert.equal(h.interactions.isActive(), false)
  assert.equal(h.machine.endLog.length, 2)
})

test('问卷 /esc 带多余参数同样生效', async () => {
  const h = createHarness()
  const p = h.question({ agent: h.main, questions: [Q1_OPTIONS] })
  await flush()
  await h.interactions.handleInput('/esc foo')
  await assert.rejects(p, error => hostErrorShape(error).code === 'ASK_CANCELLED')
  assert.equal(h.machine.sendTexts.at(-1), QUESTION_CANCEL)
})

test('无交互时 handleInput 返回 false；strip+trim 后 /esc 生效', async () => {
  const h = createHarness()
  assert.equal(await h.interactions.handleInput('x'), false)
  const p = h.approval({ agent: {}, toolName: 'a' })
  await flush()
  await h.interactions.handleInput(' /esc') // strip+trim 后是 /esc，被视为 Esc
  assert.equal(await p, 'rejected')
})

// ---------------------------------------------------------------- rev phase3 findings

test('F10：问卷无效指导发送 false/throw/undefined → ASK_CANCELLED，队列继续', async () => {
  for (const step of [false, 'throw', 'undefined'] as const) {
    const h = createHarness()
    h.machine.sendPlan.push(true, step) // 初始提示 ok，指导失败
    const p = h.question({ agent: h.main, questions: [Q1_OPTIONS] })
    const p2 = h.approval({ agent: {}, toolName: 'b' })
    await flush()

    await h.interactions.handleInput('nonsense')
    await assert.rejects(p, error => hostErrorShape(error).name === 'UserQuestionError' && hostErrorShape(error).code === 'ASK_CANCELLED',
      `guidance send ${String(step)}`)
    await flush()
    assert.equal(h.machine.sendTexts.at(-1), APPROVAL_B) // 下一项照常提示
    await h.interactions.handleInput('允许')
    assert.equal(await p2, 'allowed-once')
  }
})

test('F10：问卷回退确认/回退页 prompt 发送失败 → ASK_CANCELLED', async () => {
  // 回退确认失败
  {
    const h = createHarness()
    h.machine.sendPlan.push(true, true, false) // page1、page2 prompt、回退确认
    const p = h.question({ agent: h.main, questions: [Q1_OPTIONS, Q2_OPTIONS] })
    await flush()
    await h.interactions.handleInput('1')
    await h.interactions.handleInput('/esc')
    await assert.rejects(p, error => hostErrorShape(error).code === 'ASK_CANCELLED')
  }
  // 回退后上一页 prompt 失败
  {
    const h = createHarness()
    h.machine.sendPlan.push(true, true, true, false) // page1、page2、确认、上一页 prompt
    const p = h.question({ agent: h.main, questions: [Q1_OPTIONS, Q2_OPTIONS] })
    await flush()
    await h.interactions.handleInput('1')
    await h.interactions.handleInput('/esc')
    await assert.rejects(p, error => hostErrorShape(error).code === 'ASK_CANCELLED')
  }
})

test('F10：审批无效后重发提示失败 → cancelled；空输入/纯引用输入走无效重发', async () => {
  // 重发提示失败
  {
    const h = createHarness()
    h.machine.sendPlan.push(true, true, false) // 初始、无效气泡、重发提示
    const p = h.approval({ agent: {}, toolName: 'a' })
    await flush()
    await h.interactions.handleInput('允许。')
    assert.equal(await p, 'cancelled')
    assert.equal(h.machine.sendTexts.length, 3)
  }
  // 空输入 + 纯引用输入
  {
    const h = createHarness()
    const p = h.approval({ agent: {}, toolName: 'a' })
    await flush()
    await h.interactions.handleInput('')
    await h.interactions.handleInput('> 只有引用\r> 第二行')
    assert.equal(h.machine.sendTexts[1], APPROVAL_INVALID)
    assert.equal(h.machine.sendTexts[3], APPROVAL_INVALID)
    assert.equal(h.machine.sendTexts[2], APPROVAL_A)
    assert.equal(h.machine.sendTexts[4], APPROVAL_A)
    await h.interactions.handleInput('允许')
    assert.equal(await p, 'allowed-once')
  }
})

test('F10：问卷翻页 prompt sendRealtime throw/undefined → ASK_CANCELLED', async () => {
  for (const step of ['throw', 'undefined'] as const) {
    const h = createHarness()
    h.machine.sendPlan.push(true, step) // page1 ok，page2 prompt 失败
    const p = h.question({ agent: h.main, questions: [Q1_OPTIONS, Q2_OPTIONS] })
    await flush()
    await h.interactions.handleInput('1')
    await assert.rejects(p, error => hostErrorShape(error).code === 'ASK_CANCELLED', `page prompt ${step}`)
  }
})

test('F10：问卷空输入/纯引用输入 → 指导气泡，不改页码/答案', async () => {
  const h = createHarness()
  const p = h.question({ agent: h.main, questions: [Q1_OPTIONS] })
  await flush()
  await h.interactions.handleInput('')
  await h.interactions.handleInput('   ')
  await h.interactions.handleInput('> 引用\r> 引用2')
  const guidance = '请回复选项序号（多选可用逗号，如 1,2），或 /reply <自定义回答>；/esc 取消问卷。'
  assert.deepEqual(h.machine.sendTexts.slice(1), [guidance, guidance, guidance])
  await h.interactions.handleInput('2')
  assert.deepEqual((await p).answers[0].selected, ['乙'])
})

test('F10：F9 in-flight 变体——初始提示 deferred 中外部清 token → fail-closed 不悬挂', async () => {
  const h = createHarness()
  const pending = deferred()
  h.machine.sendPlan.push(pending)
  const p = h.approval({ agent: {}, toolName: 'a' })
  await flush()

  h.machine.clearTokens()
  pending.resolve(true)
  assert.equal(await p, 'cancelled')
  assert.equal(h.interactions.isActive(), false)
  assert.equal(h.machine.endLog.length, 1)
})

test('F11：settle 顺序——end token → host 结算 → 终止确认 → 下一 start/prompt', async () => {
  const h = createHarness()
  const p1 = h.approval({ agent: {}, toolName: 'a' })
  const p2 = h.approval({ agent: {}, toolName: 'b' })
  await flush()

  h.machine.trackHostPromise(p1)
  const cursor = h.machine.events.length
  await h.interactions.handleInput('/esc')
  // host 结算发生在 handleInput 返回前（同步段内）。
  const hostSettledBeforeReturn = !inspect(p1).includes('<pending>')
  await flush()

  const tail = h.machine.events.slice(cursor)
  // 终止确认与下一项提示在 handleInput 同步段内投递；两者的 Sent 完成回发
  // 在其后的微任务到达（初始提示 seq1 已在 flush 期消费）。
  assert.deepEqual(
    tail.map(event => {
      if (event.type === 'send') return `send:${event.text}`
      if (event.type === 'sent') return `sent:${event.seq}:${event.ok}`
      return event.type
    }),
    [
      'end',
      `send:${APPROVAL_ESC}`,
      'start',
      `send:${APPROVAL_B}`,
      'sent:2:true',
      'sent:3:true',
    ],
  )
  const confirm = tail.find(event => event.type === 'send' && event.text === APPROVAL_ESC)
  assert.ok(confirm?.type === 'send') // 上方 tail 已断言含该确认投递
  assert.equal(confirm.hostPending, false) // 发确认时 host promise 已不 pending
  assert.equal(hostSettledBeforeReturn, true)
  assert.equal(await p1, 'rejected')
  await h.interactions.handleInput('拒绝')
  assert.equal(await p2, 'rejected')
})

test('F14：onInteractionEnd 抛错/返回 false 不悬挂，host 仍结算且队列继续', async () => {
  // 抛错
  {
    const h = createHarness()
    h.machine.onInteractionEnd = () => { throw new Error('end failed') }
    const p1 = h.approval({ agent: {}, toolName: 'a' })
    const p2 = h.approval({ agent: {}, toolName: 'b' })
    await flush()
    await h.interactions.handleInput('允许')
    assert.equal(await p1, 'allowed-once')
    await flush()
    assert.equal(h.machine.sendTexts.at(-1), APPROVAL_B)
    await h.interactions.handleInput('拒绝')
    assert.equal(await p2, 'rejected')
    assert.ok(h.logger.lines.some(line => String(line[0]).includes('onInteractionEnd failed')))
  }
  // 返回 false
  {
    const h = createHarness()
    h.machine.onInteractionEnd = () => false
    const p = h.approval({ agent: {}, toolName: 'a' })
    await flush()
    await h.interactions.handleInput('允许')
    assert.equal(await p, 'allowed-once')
    assert.equal(h.interactions.isActive(), false)
  }
})
