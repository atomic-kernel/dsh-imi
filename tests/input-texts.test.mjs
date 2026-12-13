import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost } from './input-helpers.mjs'

const HELP = [
  '可用命令：',
  '/help — 显示帮助',
  '/new [路径] — 准备新会话',
  '/resume <序号|id> — 恢复会话',
  '/sessions — 列出最近会话',
  '/status — 显示窗口和会话状态',
  '/model [provider/model] — 查看/切换模型',
  '/models — 列出可用模型',
  '/effort <effort> — 设置推理强度',
  '/permission [名称] — 查看/切换权限',
  '/preset [id|status] — 查看/切换 Agent preset',
  '/esc — 中断/取消当前交互或回合',
  '/skills — 列出可用 skills',
  '/goal ... — 透传宿主 goal 命令',
  '/compact — 压缩上下文',
  '/output-interval <秒> — 设置输出聚合间隔',
  '/show-tools <正则> <行数> — 工具调用过滤/命令行行数',
  '/show-tools-result <正则> <行数> — 工具结果过滤/行数',
  '/show-thinking [on/off] [行数] — 思考显示/行数',
  '/show-compact-summary <行数> — 压缩摘要行数',
  '/show-subagent-result [on/off] — 子 agent 结论显示',
].join('\n')

test('/help is byte-exact', async () => {
  const host = createHost()
  await host.controller.handleInput('/help')
  assert.deepEqual(host.sends(), [HELP])
})

test('/new and /resume texts are exact', async () => {
  const host = createHost()
  await host.controller.handleInput('/new')
  assert.equal(host.sends().at(-1), '已准备新会话，下一条会创建会话的输入将在 /work 新建。')

  await host.controller.handleInput('/new /missing')
  host.state.results.prepareNew = { code: 'invalid-dir', path: '/missing' }
  await host.controller.handleInput('/new /missing')
  assert.equal(host.sends().at(-1), '目录不存在：/missing')

  host.state.results.resume = { code: 'same', id: 's-1' }
  await host.controller.handleInput('/resume s-1')
  assert.equal(host.sends().at(-1), '已恢复会话 s-1。')

  host.state.results.resume = { code: 'not-found', arg: 'nope' }
  await host.controller.handleInput('/resume nope')
  assert.equal(host.sends().at(-1), '没有找到会话：nope。')

  host.state.results.resume = { code: 'occupied', id: 's-9' }
  await host.controller.handleInput('/resume s-9')
  assert.equal(host.sends().at(-1), '会话正被其他窗口或进程使用：s-9。')

  host.state.results.resume = { code: 'precheck-failed', reason: '锁失败' }
  await host.controller.handleInput('/resume s-9')
  assert.equal(host.sends().at(-1), '恢复会话失败：锁失败。')

  host.state.results.resume = { code: 'load-failed', id: 's-9', error: '日志损坏', interrupted: true }
  await host.controller.handleInput('/resume s-9')
  assert.equal(host.sends().at(-1), '恢复会话失败：日志损坏。\n当前回合已中断。')
})

test('/new and /resume with dispose warning only emit the error text', async () => {
  const host = createHost()
  host.state.results.prepareNew = { code: 'ok', cwd: '/next', warnings: ['dispose-failed'] }
  await host.controller.handleInput('/new')
  assert.deepEqual(host.sends(), ['[错误] 命令执行失败。'])

  host.state.results.resume = { code: 'ok', id: 's-2', warnings: ['dispose-failed'] }
  await host.controller.handleInput('/resume s-2')
  assert.deepEqual(host.sends().slice(-1), ['[错误] 命令执行失败。'])
})

test('/sessions and /status texts are exact', async () => {
  const host = createHost()
  await host.controller.handleInput('/sessions')
  assert.equal(host.sends().at(-1), '* 1. s-1 · /work')

  host.state.results.listSessions = { code: 'ok', items: [
    { id: 'b', cwd: null, current: false },
    { id: 'a', cwd: '/a', current: true },
  ] }
  await host.controller.handleInput('/sessions')
  assert.equal(host.sends().at(-1), '  1. b · --\n* 2. a · /a')

  host.state.results.listSessions = { code: 'ok', items: [] }
  await host.controller.handleInput('/sessions')
  assert.equal(host.sends().at(-1), '没有可恢复的会话。')

  await host.controller.handleInput('/status')
  assert.equal(host.sends().at(-1), [
    'session: s-1',
    'cwd: /work',
    'model: deepseek-official/deepseek-flash',
    'effort: high',
    'permission: workspace-write',
    'status: idle',
    'ctx: 13k/64k (20%)',
  ].join('\n'))
})

test('/model, /effort, /permission texts are exact', async () => {
  const host = createHost()
  host.state.results.setModel = { code: 'invalid', reason: '未知路由' }
  await host.controller.handleInput('/model nope/x')
  assert.equal(host.sends().at(-1), '模型切换失败：未知路由')

  await host.controller.handleInput('/model bad')
  assert.equal(host.sends().at(-1), '用法：/model <provider>/<model>')

  await host.controller.handleInput('/effort ultra')
  host.state.results.setReasoning = { code: 'invalid', value: 'ultra' }
  await host.controller.handleInput('/effort ultra')
  assert.equal(host.sends().at(-1), 'effort 无效：ultra')

  host.state.results.setPermission = { code: 'ok', name: 'danger-full-access' }
  await host.controller.handleInput('/permission danger-full-access')
  assert.equal(host.sends().at(-1), 'permission: danger-full-access')
})

test('/show-* display and success texts are exact', async () => {
  const host = createHost()
  await host.controller.handleInput('/show-tools')
  assert.equal(host.sends().at(-1), '工具调用过滤：/.*/，命令行最多 1 行。')
  await host.controller.handleInput('/show-tools ^bash.* 3')
  assert.equal(host.sends().at(-1), '工具调用过滤：/^bash.*/，命令行最多 3 行。')

  await host.controller.handleInput('/show-tools-result')
  assert.equal(host.sends().at(-1), '工具结果过滤：/.*/，最多 20 行。')
  await host.controller.handleInput('/show-tools-result error 5')
  assert.equal(host.sends().at(-1), '工具结果过滤：/error/，最多 5 行。')

  await host.controller.handleInput('/show-thinking')
  assert.equal(host.sends().at(-1), '思考：on，最多 3 行。')
  await host.controller.handleInput('/show-thinking off 0')
  assert.equal(host.sends().at(-1), '思考：off，最多 0 行。')

  await host.controller.handleInput('/show-compact-summary')
  assert.equal(host.sends().at(-1), '压缩摘要：最多 3 行。')
  await host.controller.handleInput('/show-compact-summary -1')
  assert.equal(host.sends().at(-1), '压缩摘要：最多 -1 行。')

  await host.controller.handleInput('/show-subagent-result')
  assert.equal(host.sends().at(-1), '子 agent 结论：on')
  await host.controller.handleInput('/show-subagent-result off')
  assert.equal(host.sends().at(-1), '子 agent 结论：off')
})

test('/skills texts: header, description optional, empty list', async () => {
  const host = createHost()
  host.state.skillsList = [
    { name: 'alpha', description: 'A skill', invocation: { userInvocable: true } },
    { name: 'beta', description: '   ', invocation: { userInvocable: true } },
    { name: 'internal', description: 'x', invocation: { userInvocable: false } },
  ]
  await host.controller.handleInput('/skills')
  assert.equal(host.sends().at(-1), '可用 skills：\n/alpha — A skill\n/beta')

  host.state.skillsList = []
  await host.controller.handleInput('/skills')
  assert.equal(host.sends().at(-1), '没有可用的 skills。')

  host.state.skillsListThrows = true
  await host.controller.handleInput('/skills')
  assert.equal(host.sends().at(-1), '[错误] 命令执行失败。')
})

test('/goal, /compact and /esc fixed texts', async () => {
  const host = createHost()
  await host.controller.handleInput('/goal')
  assert.equal(host.sends().at(-1), '宿主输出')

  host.state.executeResult = { commandId: 'c', result: { kind: 'success', text: '' } }
  await host.controller.handleInput('/goal')
  assert.equal(host.sends().length, 1) // 成功无输出不发气泡

  host.setNoSession()
  await host.controller.handleInput('/compact')
  assert.equal(host.sends().at(-1), '请先发一条普通消息创建会话。')

  host.state.active = host.agent
  host.setRunning(true)
  const before = host.sends().length
  await host.controller.handleInput('/esc')
  assert.equal(host.sends().length, before) // 中断 turn 不单独回执
})

test('/goal without session creates one, forwards raw args, and never opens a user ledger entry', async () => {
  const host = createHost()
  host.setNoSession()
  await host.controller.handleInput('/goal finish the task')
  const execute = host.calls.find(call => call.type === 'execute')
  assert.equal(execute.args[0], host.agent)
  assert.equal(execute.args[1], '/goal finish the task')
  assert.deepEqual(execute.args[2], [])
  assert.equal(host.calls.some(call => call.type === 'inputBegin'), false)
  assert.equal(host.calls.some(call => call.type === 'noteDirectWake'), false)
  assert.equal(host.sends().at(-1), '宿主输出')
})

test('/goal maps undefined/error results and ensureSession failure', async () => {
  const host = createHost()
  host.state.executeResult = undefined
  await host.controller.handleInput('/goal')
  assert.equal(host.sends().at(-1), '[错误] 命令执行失败。')

  host.state.executeResult = { commandId: 'c', result: { kind: 'error', text: '' } }
  await host.controller.handleInput('/goal')
  assert.equal(host.sends().at(-1), '[错误] 命令执行失败。')

  host.state.executeResult = { commandId: 'c', result: { kind: 'error', text: 'Goal error.' } }
  await host.controller.handleInput('/goal')
  assert.equal(host.sends().at(-1), 'Goal error.')

  host.setNoSession()
  host.state.ensureFails = true
  await host.controller.handleInput('/goal')
  assert.equal(host.sends().at(-1), '[错误] 命令执行失败。')
})

test('/sessions maps listSessions error code and rejection to the fixed command error', async () => {
  const host = createHost()
  host.state.results.listSessions = { code: 'error', reason: 'boom' }
  await host.controller.handleInput('/sessions')
  assert.equal(host.sends().at(-1), '[错误] 命令执行失败。')

  host.session.listSessions = async () => { throw new Error('list boom') }
  await host.controller.handleInput('/sessions')
  assert.equal(host.sends().at(-1), '[错误] 命令执行失败。')
})
