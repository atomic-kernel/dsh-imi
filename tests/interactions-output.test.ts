import test from 'node:test'
import assert from 'node:assert/strict'
import { createHarness, type BlockView } from './output-helpers.js'
import { createInteractions } from '../dist/src/interactions/index.js'
import type { Interactions } from '../src/interactions/index.js'
import type { HostContext } from '../src/host.js'

const APPROVAL_PROMPT = '[审批] bash\n原因：r\n回复：允许 / 拒绝；/esc 拒绝'

/** interactions.wire 注册到 ctx.on 的宿主监听：handlers 里是 unknown 参数的通用签名，这里按调用形状收窄
 *  （第二个参数是宿主的 fallback next）。 */
type ApprovalHandler = (request: unknown, next: () => Promise<unknown>) => Promise<unknown>
type QuestionsHandler = (request: unknown, next: () => Promise<unknown>) => Promise<{ answers: unknown[] }>

function interactionHarness() {
  const output = createHarness({
    agentStatus: 'running',
    outputIntervalSec: 10,
    toolSettleDelayMs: 0,
    render: (block: BlockView) => block.text ?? String(block.kind),
  })
  let interactions: Interactions
  interactions = createInteractions({
    // 假 ctx 只实现了 on/dispatch（见 output-helpers），按 HostContext 视图交给 interactions。
    ctx: output.ctx as unknown as HostContext,
    machine: output.machine,
    getMainAgent: () => output.agent,
    // interactions 只调用 warn；info 是 Logger 的必选成员（未被调用）。
    logger: { warn() {}, info() {} },
    // 单测无 loop：标记同步消费（等价 drain-on-push），保持「emit 后立即 inspect」断言。
    pushEvent(event) {
      if (event?.type === 'marker' && event.marker === 'PromoteInteraction') interactions.pump()
    },
  })
  interactions.wire()
  return { output, interactions }
}

const tick = () => new Promise(resolve => setImmediate(resolve))

test('交互开始：flush 待聚合 FIFO（footer running）后再发提示；end 清零间隔原因', async () => {
  const { output, interactions } = interactionHarness()
  output.assistantMessage({ text: '待聚合正文' })
  assert.equal(output.sent.length, 0) // interval=10，尚未 flush

  // handlers 里登记的是通用签名的监听（setup：wire 已注册 approval/request）。
  const approval = output.ctx.handlers.get('approval/request')![0] as ApprovalHandler
  const p = approval({ agent: output.agent, toolName: 'bash', reason: 'r' }, async () => 'unavailable')
  await tick()
  assert.equal(output.sent[0], '待聚合正文\nfooter:running')
  assert.equal(output.sent[1], APPROVAL_PROMPT)
  assert.notEqual(output.inspect().zero.interaction, undefined)

  await interactions.handleInput('拒绝')
  assert.equal(await p, 'rejected')
  assert.equal(output.inspect().zero.interaction, undefined)
})

test('多页问卷：整批一个 interaction token；结束恢复配置值', async () => {
  const { output, interactions } = interactionHarness()
  const questions = [
    { id: 'a', question: 'Q1', options: [{ label: '甲' }] },
    { id: 'b', question: 'Q2' },
  ]
  // setup：wire 已注册 user-questions/request
  const handler = output.ctx.handlers.get('user-questions/request')![0] as QuestionsHandler
  const p = handler({ agent: output.agent, questions }, async () => ({ answers: [] }))
  await tick()
  const token = output.inspect().zero.interaction
  assert.notEqual(token, undefined)
  assert.equal(output.sent.at(-1), '[问卷] (1/2) Q1\n1. 甲\n/reply <自定义回答>')

  await interactions.handleInput('1')
  await tick()
  assert.equal(output.inspect().zero.interaction, token) // 分页不重开
  assert.equal(output.sent.at(-1), '[问卷] (2/2) Q2\n/reply <自定义回答>')

  await interactions.handleInput('/reply ok')
  assert.deepEqual((await p).answers, [
    { id: 'a', selected: ['甲'] },
    { id: 'b', selected: [], custom: 'ok' },
  ])
  assert.equal(output.inspect().zero.interaction, undefined)
})

test('reset：output reset 先清 token，interactions.reset 只结算 host promise、不发气泡', async () => {
  const { output, interactions } = interactionHarness()
  // setup：wire 已注册 approval/request
  const handler = output.ctx.handlers.get('approval/request')![0] as ApprovalHandler
  const p = handler({ agent: output.agent, toolName: 'x' }, async () => 'unavailable')
  await tick()
  assert.notEqual(output.inspect().zero.interaction, undefined)
  const sentBefore = output.sent.length

  output.machine.resetOutputState()
  assert.equal(output.inspect().zero.interaction, undefined)
  interactions.reset()
  assert.equal(await p, 'cancelled')
  assert.equal(interactions.isActive(), false)
  await tick()
  assert.equal(output.sent.length, sentBefore) // 无额外气泡/提示
})
