import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost } from './input-helpers.js'

const HELP = [
  '可用命令：',
  '/help — 显示帮助',
  '/new [路径] — 准备新会话',
  '/resume <序号|id> — 恢复会话',
  '/sessions [<数量>|<开始> <结束>] — 列出最近会话',
  '/status — 显示窗口和会话状态',
  '/model [provider/model] — 查看/切换模型',
  '/models — 列出可用模型',
  '/effort <effort> — 设置推理强度',
  '/permission [名称] — 查看/切换权限',
  '/preset [id|status] — 查看/切换 Agent preset',
  '/cua [on|off | system-input on|off | danger-full-access on|off] — 查看/设置操作电脑（Computer Use）',
  '/esc — 中断/取消当前交互或回合',
  '/pending [add <消息内容> | list | remove <编号>] — 回合运行中排队、查看、撤回排队消息',
  '/skills — 列出可用 skills',
  '/goal ... — 透传宿主 goal 命令',
  '/compact — 压缩上下文',
  '/rewind [序号] — 回退到某条消息之前',
  '/fork — 分叉当前会话为副本',
  '/trees [abs <起> <止>|<起> <止>] — 查看会话家族树',
  '/tree <行号> — 回退到树上的某一行',
  '/output-interval <秒> — 设置输出聚合间隔',
  '/show-tools <正则> <行数> — 工具调用过滤/命令行行数',
  '/show-tools-result <正则> <行数> — 工具结果过滤/行数',
  '/show-thinking [on/off] [行数] [宽度] — 思考显示/行数/宽度',
  '/show-compact-summary <行数> — 压缩摘要行数',
  '/show-subagent-result [on/off] — 子 agent 结论显示',
  '/set-window-here — 把窗口固定到当前聊天',
].join('\n')

test('/help is byte-exact', async () => {
  const host = createHost()
  await host.controller.handleInput('/help')
  assert.deepEqual(host.sends(), [HELP])
})

test('rewind/fork/tree fixed texts are byte-exact', async () => {
  const host = createHost()
  host.state.results.listRewind = {
    code: 'ok',
    items: ['再提交一下', '把过时的命令从文档里全删掉'],
    more: true,
  }
  await host.controller.handleInput('/rewind')
  assert.deepEqual(host.sends(), [
    ['可回退的消息：', '0. 再提交一下', '1. 把过时的命令从文档里全删掉', '更早的消息用 /trees。'].join('\n'),
  ])

  host.state.results.listRewind = { code: 'ok', items: [], more: false }
  await host.controller.handleInput('/rewind')
  assert.equal(host.sends().at(-1), '还没有可回退的消息。')

  host.state.results.rewind = { code: 'ok', id: 'branch-1', receipt: 'message', restoreText: '原消息\n第二行' }
  await host.controller.handleInput('/rewind 1')
  assert.deepEqual(host.sends().slice(-2), [
    '已回退到该消息之前。新会话 branch-1；原会话保留，可用 /resume 切回。',
    '已删除输入框内容（可复制编辑）：\n原消息\n第二行',
  ])

  host.state.results.treeRewind = { code: 'ok', id: 'branch-2', receipt: 'reply' }
  await host.controller.handleInput('/tree 4')
  assert.deepEqual(host.sends().slice(-1), [
    '已回退到该回复之后。新会话 branch-2；原会话保留，可用 /resume 切回。',
  ])

  host.state.results.forkSession = { code: 'ok', id: 'copy-1' }
  await host.controller.handleInput('/fork')
  assert.equal(host.sends().at(-1), '已分叉（copy-1）——仍在原会话中。切换：/resume copy-1')

  host.state.results.treeRewind = { code: 'first-message' }
  await host.controller.handleInput('/tree 1')
  assert.equal(host.sends().at(-1), '不能回退到第一条消息之前。')

  host.state.results.treeList = { code: 'family-too-large', count: 25 }
  await host.controller.handleInput('/trees')
  assert.equal(host.sends().at(-1), '会话家族过大（25 个会话），暂无法显示。')

  host.state.results.rewind = { code: 'create-failed', reason: 'seed bad' }
  await host.controller.handleInput('/rewind 1')
  assert.equal(host.sends().at(-1), '回退失败：seed bad。')

  host.state.results.forkSession = { code: 'create-failed', reason: 'x' }
  await host.controller.handleInput('/fork')
  assert.equal(host.sends().at(-1), '分叉失败：x。')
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
  const lastWindow = () => host.calls.filter(call => call.type === 'listSessions').at(-1)!.window // 每次调用前都有一条已处理的 /sessions
  await host.controller.handleInput('/sessions')
  assert.equal(host.sends().at(-1), '* 0. 工作 · s-1 · /work')
  // 无参数 → 默认窗口 [0, 9] 透传给 controller
  assert.deepEqual(lastWindow(), { start: 0, end: 9 })

  host.state.results.listSessions = { code: 'ok', items: [
    { index: 0, id: 'b', name: '', cwd: null, current: false },
    { index: 1, id: 'a', name: 'alpha', cwd: '/a', current: true },
  ] }
  await host.controller.handleInput('/sessions')
  assert.equal(host.sends().at(-1), '  0. -- · b · --\n* 1. alpha · a · /a')

  // 双参数 → 闭区间 [a, b] 透传；数量 0 → 空窗口 [0, -1]（假实现对任何窗口都回空列表，回复为空列表文案）
  await host.controller.handleInput('/sessions 3 7')
  assert.deepEqual(lastWindow(), { start: 3, end: 7 })
  await host.controller.handleInput('/sessions 0')
  assert.deepEqual(lastWindow(), { start: 0, end: -1 })

  host.state.results.listSessions = { code: 'ok', items: [] }
  await host.controller.handleInput('/sessions')
  assert.equal(host.sends().at(-1), '没有可恢复的会话。')
  await host.controller.handleInput('/sessions 0')
  assert.equal(host.sends().at(-1), '没有可恢复的会话。')

  // 范围与会话编号没有交集（controller 回 out-of-range）：参数错误并提示有效编号
  host.state.results.listSessions = { code: 'out-of-range', count: 12 }
  await host.controller.handleInput('/sessions 20 30')
  assert.equal(host.sends().at(-1), '参数错误，无可显示内容，当前有效sessions编号为0-11。')
  host.state.results.listSessions = { code: 'out-of-range', count: 1 }
  await host.controller.handleInput('/sessions 5 9')
  assert.equal(host.sends().at(-1), '参数错误，无可显示内容，当前有效sessions编号为0-0。')

  // 用法错误（不调 controller）
  const callsBefore = host.calls.filter(call => call.type === 'listSessions').length
  await host.controller.handleInput('/sessions 1 2 3')
  assert.equal(host.sends().at(-1), '用法：/sessions [<数量>|<开始> <结束>]')
  await host.controller.handleInput('/sessions 3 2')
  assert.equal(host.sends().at(-1), '用法：/sessions [<数量>|<开始> <结束>]')
  await host.controller.handleInput('/sessions -2')
  assert.equal(host.sends().at(-1), '用法：/sessions [<数量>|<开始> <结束>]')
  assert.equal(host.calls.filter(call => call.type === 'listSessions').length, callsBefore)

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
  assert.equal(host.sends().at(-1), '思考：on，最多 3 行，每行 80 字符。')
  await host.controller.handleInput('/show-thinking off 0')
  assert.equal(host.sends().at(-1), '思考：off，最多 0 行，每行 80 字符。')
  await host.controller.handleInput('/show-thinking off 2 80')
  assert.equal(host.sends().at(-1), '思考：off，最多 2 行，每行 80 字符。')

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
  assert.equal(host.sends().at(-1), '可用 skills：\nalpha — A skill\nbeta')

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
  assert.ok(execute) // 上一行 /goal 已触发 execute
  assert.equal(execute.args[0], host.agent)
  assert.equal(execute.args[1], '/goal finish the task')
  assert.deepEqual(execute.args[2], [])
  assert.equal(host.calls.some(call => call.type === 'inputBegin'), false)
  assert.equal(host.calls.some(call => call.type === 'noteDirectWake'), false)
  assert.equal(host.sends().at(-1), '宿主输出')
})

test('/goal forwards one ASCII space after the name when the input used other whitespace', async () => {
  const host = createHost()
  const lines = () => host.calls.filter(call => call.type === 'execute').map(call => call.args[1])
  await host.controller.handleInput('/goal\u2005finish the task')
  await host.controller.handleInput('/goal\u2005')
  await host.controller.handleInput('/goal\u2005\u2005x')
  assert.deepEqual(lines(), ['/goal finish the task', '/goal', '/goal x']) // 宿主 parseCommand 只认 ASCII 空白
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

test('/trees replies with the out-of-range error when the window misses every row', async () => {
  const rows = Array.from({ length: 7 }, (_, line) => ({
    line, depth: 0, session: 's-1', seq: line, kind: 'u', preview: `第 ${line} 行`, fullText: `第 ${line} 行`,
  }))
  const host = createHost({
    state: {
      results: {
        treeList: { code: 'ok', tree: {
          currentId: 's-1', count: 1, rootId: 's-1', rootCwd: '/work', totalRows: 7, currentLine: 6, rows,
          display: rows, branches: new Map(),
        } },
      },
    },
  })
  // 有交集：收拢到末行
  await host.controller.handleInput('/trees abs 5 100')
  assert.equal(host.sends().at(-1), '会话树（1 个会话）：\n    s-1 · /work · 当前\n      5  u 第 5 行\n      6  u 第 6 行 ◀')
  // 没有交集：参数错误并提示有效行号，不显示任何行
  await host.controller.handleInput('/trees abs 100 200')
  assert.equal(host.sends().at(-1), '参数错误，无可显示内容，当前有效树行编号为0-6。')
  await host.controller.handleInput('/trees 3 5') // 当前行是末行：下方 3..5 行没有交集
  assert.equal(host.sends().at(-1), '参数错误，无可显示内容，当前有效树行编号为0-6。')
})

test('upgrade-required maps /rewind <n>, /tree and /fork to the upgrade text', async () => {
  const host = createHost({
    state: {
      results: {
        rewind: { code: 'upgrade-required' },
        treeRewind: { code: 'upgrade-required' },
        forkSession: { code: 'upgrade-required' },
      },
    },
  })
  await host.controller.handleInput('/rewind 0')
  await host.controller.handleInput('/tree 1')
  await host.controller.handleInput('/fork')
  assert.deepEqual(host.sends(), Array.from({ length: 3 }, () => '[错误] 请升级 DSH 后使用该命令。'))
  assert.equal(host.calls.filter(call => call.type === 'rewind').length, 1)
  assert.equal(host.calls.filter(call => call.type === 'treeRewind').length, 1)
  assert.equal(host.calls.filter(call => call.type === 'forkSession').length, 1)
})

test('/trees on a tree without rows keeps the header-only reply (no out-of-range error)', async () => {
  const host = createHost() // 默认假树没有任何行
  await host.controller.handleInput('/trees abs 100 200')
  assert.equal(host.sends().at(-1), '会话树（1 个会话）：\n    s-1 · /work · 当前')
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
