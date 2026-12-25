# L4 黑盒测试框架

L4 在**同一个 Node 进程**里跑真实 DSH 核心和真实 dsh-imi 核心。测试进程同时扮演边界的两侧：

```text
你的测试代码
  ├─ h.say(text) / h.input(text)     → 用户气泡（IM 侧输入）
  ├─ h.bubbles                        ← 每条输出气泡（= imi_backend_send 逻辑消息）
  ├─ h.user                           ← 用户视角 running/idle 判定（status-flow §1.2）
  └─ h.model.chat(...)                ← 大模型脚本（你能看到/操纵模型的一切）
```

没有聊天服务器、没有账号、没有 HTTP。

**测试只 import 一个入口**（黑盒纪律，不 import 仓库 `src/` 与 DSH 内部）：

```js
import { startHarness, text, toolCall, hold, includes, isIdleMarker } from './lib/index.ts'
```

## 文件

```text
tests/l4/
  harness.ts          startHarness(options)：装配真实 DSH + manual backend + lib
  TEST-PLAN.md         本轮补充测试的设计、覆盖矩阵与用例清单（非规范）
  lib/                 测试人员使用的全部助手（本文档的主体）
    index.ts          唯一 import 入口
    bubbles.ts        气泡记录器（texts / find / has / waitFor）
    predicates.ts     气泡判定（isIdleMarker / isAutoWake / includes …）
    parts.ts          模型响应构造器（text / reasoning / toolCall / hold）
    script.ts         模型脚本引擎（按序应答、hold、默认行为）
    request-view.ts   查看模型收到的输入（userTexts / hasToolResult …）
    oracle.ts         用户侧状态计数 oracle（status-flow §1.2）
    wait.ts           waitFor
  model/               框架自身机制（controller / parts 编译 / plugin）+ 离线自测
  backends/manual      唯一的“平台”：测试进程本身（见 ../backends/manual/README.md）
  *.test.ts           黑盒用例：
    output-flow / status-flow / send-control / concurrency / smoke
    output-blocks / output-async-compact / output-accumulation
    output-render-tools / output-format-footer
    output-prune-replace（自动压力压缩的工具结果修剪：替换副本静默忽略，不产生非预期工具结果提示）
    interactions / interactions-questionnaire / window-session
    preset-anchors（无 DSH_INSTALL_DIR 的真实启动：宿主 preset 声明解析）
    preset-roster（真实宿主 roster 下的 `/preset` 回复；profile 的 preset-patch 行到达模型）
    preset-patch-parity（自装 dsh-imi/dsh-tui@latest 两侧 profile + --dump-config
      的 preset-patch 行一致性；缺 dsh/pnpm/registry 时 skip）
    host-rows（老版 DSH 的 preset 声明需要 subagentModelSelection 时 dsh-imi 才补挂宿主行；
      新版 DSH 上不建行；profile 已有官方行时不动——按 DSH 版本门分开断言，未实测的版本 skip）
```

## 0. 验收口径：环境隔离与 dsh 安装

测试不读写本机 `~/.dsh`，也不必须依赖本机安装的 dsh：

| 层 | 测试 | dsh 依赖 |
|---|---|---|
| 单元/验收 | `tests/*.test.ts`、`tests/acceptance/` | 无（fake host，零 DSH import） |
| L4 离线 | `tests/l4/{lib,model}/*.test.ts` | 无（框架自身机制） |
| L4 黑盒 | `tests/l4/*.test.ts` | 真实 DSH，来源见下 |

**运行数据隔离（默认已生效）**：每个 L4 profile 的 `DSH_HOME` 与 `HOME` 指向 `mkdtemp`
临时目录（`profile.ts`），profiles/会话/凭据不碰本机 `~/.dsh`，用例结束整目录删除。

**dsh 本体的来源**（`boot.ts` 的 `resolveDshInstall`）：`DSH_INSTALL_DIR` 指向一份 dsh 安装
目录时，进程内宿主模块加载（boot）、profile 创建（`scripts/setup-profile.mjs` 跑该安装的包
bin）、dsh-imi 插件自身的 preset/yml 解析锚（`src/upstream.ts`）全链路都用它；未设时回落
`which dsh`（本机 PATH 安装）。

**不依赖本机 dsh 的标准跑法**——临时目录装一份指定版本再切环境变量：

```sh
node scripts/install-dsh-temp.mjs 0.4.0-alpha.1        # 版本可省略 = @latest；--force 重装
eval "$(node scripts/install-dsh-temp.mjs 0.4.0-alpha.1 --env)"
npm run test:l4
```

`install-dsh-temp.mjs` 用 `npm install --prefix` 把 `@deepseek-ai/dsh@<版本>` 连同 `pnpm` 装进
`<系统临时目录>/dsh-imi-dsh-installs/<版本>/`（已装且版本一致则复用），打印/导出
`DSH_INSTALL_DIR` 与 PATH 前缀。根 README 环境段的逐版本实测下限即用此法逐版本跑 L4 得出。

验收清单：

- 单元/验收测试零 dsh 依赖（fake host）；
- L4 不读写本机 `~/.dsh`（`DSH_HOME`/`HOME` 均在临时目录）；
- 设 `DSH_INSTALL_DIR` 时，`setup-profile`（建 profile）与 `boot`（进程内加载）用同一份安装；
- 未设时默认 PATH dsh（`preset-anchors` 用例专门钉这条生产解析路径：它刻意清掉
  `DSH_INSTALL_DIR` 再启动；PATH 前缀指向临时安装时它同样成立）。

## 1. 五分钟上手

```js
import test from 'node:test'
import assert from 'node:assert/strict'
import { startHarness, text, includes, isIdleMarker, FOOTER_RE } from './lib/index.ts'

test('一个普通回合：正文 + footer + 恰一个 idle 标记', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    // 1) 先写模型脚本（必须在 input 之前）
    h.model.chat(text('你好。'))

    // 2) 用户发一条普通消息
    await h.say('hello')

    // 3) 等待并断言气泡
    const bubble = await h.bubbles.waitFor(includes('你好。'))
    assert.match(bubble, FOOTER_RE)
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)

    // 4) 用户视角状态（status-flow 计数合同）
    assert.equal(h.user.status, 'idle')
  } finally {
    await h.close()
  }
})
```

`startHarness` 常用选项：`permissionPreset`（默认 `danger-full-access`，要测审批就传
`workspace-write`）、`toolSettleDelayMs`（工具合并窗口，默认 500）、`outputIntervalSec`
（输出聚合间隔，默认 0）、`markdown`（默认 false）、`separator`（默认仓库同款分隔行）、
`argsLineWidth` / `toolResultsLineWidth` / `textResultsLineWidth`（渲染宽度，默认
150 / 500 / 10000）、`personaPrefix`（设置后在 profile 里插入一条 `standard` 的 preset-patch 行，
persona 前缀即该值；默认不插入）。

## 2. IM 侧：操控单窗口会话

| API | 说明 |
|---|---|
| `await h.say(text)` | 发一条**普通用户消息**（聊天内容）。同时给状态 oracle 开一格。 |
| `await h.input(text)` | 原样提交一条输入：命令（`/esc`、`/status`…）、审批答案（`允许`/`拒绝`）、问卷答案（序号或 `/reply ...`）、未注册 `/xxx` 都走这里。 |
| `h.bubbles` | 内置气泡记录器（见 §4），顺序 = 发送链顺序。 |
| `h.user` | 用户侧状态 oracle（见 §5）。 |
| `h.wait(pred, opts)` | 等任意**非气泡**条件（如“出现一个 pending 模型请求”）；超时报错会附带最近的气泡与 pending 请求。 |
| `h.onBubble(fn)` | 原始气泡回调（逃生口）；一般用 `h.bubbles` 即可。 |
| `h.setSendHandler(fn)` | 控制 `imi_backend_send` 的返回：返回 `false` → 核心发 `[发送失败] 消息未送达。`；返回挂起的 Promise → 模拟慢平台（发送链背压）。 |

**say vs input**：`say` = 普通聊天消息（会唤醒/插话 agent，计数 +1）；`input` = 一切其它
输入（命令、审批/问卷答案）。

**输入链就是 backend 合同的薄封装**：`h.input` 经 manual backend 的入站管道透传给核心
注入的 input 回调。两个例外行为：`h.input('/set-window-here')` 会被 backend 截获——回一条
`[窗口] 已固定在此处。` 气泡、不进核心（合同 §15）；首条输入会自动固定窗口，固定前
`imi_backend_send` 一律 false。发送侧同理是薄封装：`h.bubbles` 看到的文本与
`imi_backend_send` 的参数逐字一致（零变换），返回值由 `setSendHandler` 完全决定；窗口回执
这类 backend 自发输出也会出现在 `h.bubbles` 里（IM 用户看到的全集）。

## 3. 模型侧：看得到、控得了

### 3.1 脚本式应答（最常用）

```js
h.model.chat(text('done'))                                   // 第 1 个 chat 请求
h.model.chat(
  toolCall('bash', { command: 'echo hi', description: 'x' }), // 第 1 个：先调工具
  { parts: [text('after tool')], usage: { inputTokens: 2 } }, // 第 2 个：工具结果后的续答
)
h.model.chat(hold())                                          // 这个请求挂起，不响应
h.model.chatDefault(text('ok'))                               // 队列耗尽后的兜底应答
h.model.compaction(text('我的压缩摘要'))                        // /compact 的模型请求
```

- 条目按顺序消耗：**第 N 个条目应答第 N 个 chat 请求**。条目可以是：一个 part
  （`text/reasoning/toolCall`）、parts 数组、完整响应对象 `{ parts, usage?, finish? }`、
  或 `hold()`。
- 脚本要在**第一次 `input/say` 之前**写好；请求到达时立即按脚本应答。
- chat 队列耗尽且无 default：请求**挂起 + 打一条 warning**（最常见的脚本数错场景，
  会在测试输出里直接提示你）；compaction 默认回一条固定摘要；其它 purpose 默认空响应。
- `hold()` 的请求可以用 `h.model.pending()` 找到，之后手动 `request.respond({...})`
  或等 `request.signal.aborted`（被 `/esc` 中断）。

### 3.2 响应 DSL

part 构造器（`lib/parts.ts`）：

| 构造器 | 字段 | 说明 |
|---|---|---|
| `text(str, {chunkSize, chunkDelayMs, delayMs})` | 正文块 | 分片/间隔可控制“输出速度” |
| `reasoning(str, {...同上})` | 思考块 | 思考渲染/时长用 |
| `toolCall(name, input, {id, arguments})` | 工具调用 | `input` 会 JSON 编码；传 `arguments`（原始 JSON 字符串）可造截断/非法参数 |
| `hold()` | — | 挂起哨兵 |

- `delayMs` 在该 part 开始前等待；`chunkDelayMs` 是相邻分片间隔；`chunkSize` 按码点分片。
- 响应对象可带 `usage`（`{inputTokens, outputTokens, cacheReadTokens?, cacheWriteTokens?}`，
  **造假 usage 即可控制 ctx 显示和触发自动压缩**）与 `finish`
  （`stop`/`tool-calls`/`max-tokens`/`aborted`/`error`，默认按有无工具调用推断）。
- 流内错误：`{ parts: [...], finish: 'error', error: { message, code } }`。

### 3.3 查看模型收到了什么

```js
const req = h.model.chatAt(0)        // 第 1 个 chat 请求（0 起算）
req.messages                         // 原始消息数组（逃生口）
req.options                          // 完整 GenerateOptions（system/effort/…）
userTexts(req) / lastUserText(req)   // 用户消息文本
hasToolResult(req, { id: 'c1', text: 'tool-ok' })   // 是否带某条工具结果
toolResultTexts(req)                 // 全部工具结果文本
includesText(req, 'hello')           // 整包深搜
```

### 3.4 请求访问器

| API | 说明 |
|---|---|
| `h.model.chats()` | 全部 chat 请求（按到达序）。 |
| `h.model.chatAt(i)` / `compactionAt(i)` | 第 N 个请求；越界会抛带数量的错误。 |
| `h.model.requests` | 全部请求（含 compaction 等）。 |
| `h.model.pending()` | 从未被响应且未被中断的请求（hold 的就在这里）。 |
| `h.model.onRequest(fn)` | 原始每请求回调（逃生口）。**有脚本时只观察：不要 respond、也不要抛错**（controller 会把 listener 异常变成请求 abort）。 |

## 4. 气泡断言

```js
h.bubbles.texts                    // string[] 快照
h.bubbles.count / .last()
h.bubbles.find(includes('正文'))     // 第一个命中的气泡文本
h.bubbles.has(hasAll('[bash]', 'hi'))
h.bubbles.countOf(isIdleMarker)    // idle 标记个数（status-flow 核心断言）
await h.bubbles.waitFor(includes('done'))   // 等到命中气泡，返回该文本
```

- 谓词可以传**字符串**（= includes）或函数；常用谓词：`includes/startsWith/exact/
  matches/hasAll`、`isIdleMarker`（D 或带 idle footer 的气泡）、`isAutoWake`
  （`[状态变更] 模型自动唤醒`）、`isSteerOk`、`isCompactionBubble`（首行以 `[压缩]` 开头的
  K 气泡：开始/结束/中止——实时输出、无 footer，**不是** idle 标记、不参与计数）、`footerStatus`
  （取 `'running'|'idle'|null`）。
- `waitFor` 超时的报错**自动附带已收到的气泡尾部**，失败一眼可查。
- **注意区分两个等待**：`h.bubbles.waitFor(...)` 匹配**气泡文本**（最常用）；
  `h.wait(pred)` 等任意条件（模型请求个数、abort 标志等）。气泡为空时
  `bubbles.waitFor` 对任何谓词都不会命中。

## 5. 用户侧状态 oracle（status-flow §1.2 的可执行版）

`h.user` 自动吃每条气泡 + `h.say` 的开格，维护“未结算消息计数”：

```js
assert.equal(h.user.count, 0)        // 无未结算消息
assert.equal(h.user.status, 'idle')  // count>0 ⇒ running；否则回扫最后状态气泡
h.user.clamped                       // 无格可关的次数（异常路径诊断）
h.user.unreliable                    // 见过 [WARNING] 消息可能未送达。后为 true
```

计数规则（与需求文档一致）：`say` / 自动唤醒标记 +1；idle 标记 / `[插话]` 成功或未送入 /
命令失败 `[错误]` −1；`[INFO] 消息已丢弃。` 关闭除 run 开格（锚点消息/自动标记）外的
全部格，run 没开格时清零；`[WARNING] 消息可能未送达。` 不扣，此后 `h.user.unreliable === true`、
oracle 不再用计数推断；`[ERROR] dsh-imi内部异常` 不动。

**适用范围**（与需求文档的“不保证”条款同款）：稳态单 agent 路径准确。已知偏差：

- **丢弃提示**：core 每条被丢弃的消息发一条 `[INFO] 消息已丢弃。`，oracle 一条关一格，不需要识别
  run 的开格；被丢弃的是唤醒锚点时改发 `[WARNING]`，不扣。`/esc` 丢弃路径（每条丢失提示在前）
  计数准确，可以直接断言 count/clamped。
- **可见压缩期间的消息**：需求规定“压缩期间计数例外”（推迟开格），oracle 未实现——
  压缩期间发消息请用 `h.input(...)`，压缩结束后手动 `h.user.openUserCell()` 补开格。
- 切换/发送失败路径同样不保证。断言异常路径时以“最后一条状态气泡 + 新 run 输出”为准。

## 6. 约定与陷阱

1. **先脚本后输入**：`h.model.chat(...)` 必须在第一次 `input/say` 之前；脚本耗尽会挂起
   并 warn，不会悄悄编造应答。
2. **一个进程一个活跃 harness**：同时开两个会直接抛错；顺序 start→close→start 没问题
   （约 0.5–3s 一次 boot，`close()` 会把模型控制器清理干净）。node --import tsx/esm --test 按文件分进程，
   每个文件内顺序跑多个用例即可。
3. **`close()` 放 finally**：断言失败也必须关 harness，否则挂起的模型请求会拖住进程；
   close 时若有未响应请求会打 warning（hold 用例是正常现象）。
4. **超时给宽**（黑盒用例建议 `timeout: 45_000` 以上）；真实计时器在场，**断言顺序/结构/
   范围，不要锁精确毫秒**。
5. 辅助模型请求（session-title 默认在 profile 里禁用；compaction 有默认应答）一般不用管。
6. 工具是**真实执行**的：`bash` 真跑、文件真读写。用确定性命令（`printf`）控制工具结果；
   要慢工具用 `sleep`；要触发审批用 `sandbox_permissions: 'danger-full-access'` +
   `justification`（且 harness 用 `permissionPreset: 'workspace-write'`）。
7. 眼下测不到的：`webhook`/`schedule`/`team-message` 注入、多窗口（manual 只有一个窗口）、
   provider HTTP/SSE 行为（属于 DSH 的 provider 适配层，dsh-imi 核心不感知）。子 agent 的模型请求
   与本框架共用同一脚本，区分按 `request.sessionId`。

## 7. 运行

```sh
# 仅离线（不需要 boot DSH）：框架自身行为
node --import tsx/esm --test tests/l4/lib/*.test.ts tests/l4/model/*.test.ts

# 黑盒用例（进程内启动真实 DSH；需要先构建 dist）
node --import tsx/esm --test tests/l4/*.test.ts

# 全套 L4（= npm run test:l4：build + 上面全部）
npm run test:l4
```

不要把 L4 加进默认 `npm test` glob：每个场景文件都要 boot 真实 DSH profile。

L4 的测试、lib 与模型插件（`model/plugin.ts`）都是 TypeScript，由 tsx 直接运行：DSH 在本进程内
启动，其插件加载走主线程 `import(url)`，tsx 的加载器钩子同样覆盖 `.ts` 插件。运行时值仍取自
`dist/`（先 `npm run build`），类型 `import type` 自源码树。

## 8. 典型场景配方

- **工具回合**：第 1 个条目 `toolCall('bash', {command, description}, {id})`，第 2 个条目
  收尾正文；bash **必须带 `description`**，否则 INVALID_ARGS。断言
  `hasToolResult(h.model.chatAt(1), {id, text})`。
- **审批**：`startHarness({ permissionPreset: 'workspace-write' })` + 工作区外命令 +
  `sandbox_permissions` + `justification` → 等 `[审批]` 气泡 → `h.input('允许')`。
- **`/esc` 中断**：`h.model.chat(hold())` → `say` → 等 `pending()` 出现 → `h.input('/esc')`
  → 等 `[INFO: 回合已中断]`（带 footer 的回合结束提示，`startsWith` 匹配）与 idle 标记，
  `h.wait(() => held.signal.aborted)`。`/esc` 不单独回执。
- **输出聚合**：`startHarness({ outputIntervalSec: 2 })` + `text(s, {chunkDelayMs: 100})`
  分片输出，断言气泡个数/合并形态而非时间。
- **发送失败**：`h.setSendHandler(() => false)`（第 1 条失败）或返回挂起 Promise（背压）。
- **压缩**：`h.say(...)` 后 `h.input('/compact')`；`h.model.compaction(text('摘要'))` 控制摘要内容，
  默认保留 3 行，`h.input('/show-compact-summary <行数>')` 调整（-1 不限制、0 只留头部）；
  连续压缩先等上一条的 `Compacted …` 回执再发下一条；自动压缩用假 `usage.inputTokens` 逼近 context window 触发。
- **自动压力压缩 / 工具结果修剪**：工具结果 pruner 只在自动压力路径运行（手动 `/compact` 不经过它）。
  把大 `usage.inputTokens` 放在**带工具调用的那条响应**上（实测 128k 窗口下总量需 ≥ 约 102.4k，即 80%），
  下一个 step 的 pre-step 以它为压力锚点触发；表层要有文本超过 8192 码点的工具结果，才会追加
  `compaction/prune` + 替换 `tool/result`（`surfaceOp: replace`）。确认方式：
  `includesText(h.model.chatAt(1), 'tool result middle pruned')`。现成范例：output-prune-replace.test.ts。
- **插话成功**：脚本 `chat(hold(), text('done'))`，`say` 第一条 → 等 `pending()` →
  `say` 第二条 → 手动 `respond` 第一条为 `toolCall`（步骤 2 会领取插话，发
  `[插话] 已进入当前回合`）。现成范例：status-flow.test.ts。
- **丢弃提示**：hold 期间 `say` 两条再 `/esc` → 每条被丢弃的消息一条 `[INFO] 消息已丢弃。`，随后一条 `[INFO: 回合已中断]`；
  锚点格留给 run 的 idle 标记，oracle 的 `count`/`clamped` 都归零。现成范例：status-flow.test.ts。
- **输出聚合**：`outputIntervalSec: 2` + 慢工具（`sleep 2.5`），可在一个用例里同时验证
  目标 A 立即发送、interval flush、idle 聚合三种 flush。现成范例：output-flow.test.ts。
- **自动唤醒**：`toolCall('bash', { command: 'sleep 1', description: '...', timeoutMs: 100 })`
  把命令转后台 job（注意参数是 `timeoutMs`）。工具结果会正常回到模型——所以 run 1 需要
  两个脚本条目（后台化 + 确认），job 完成后才发 `[状态变更] 模型自动唤醒` + `[任务]` N 块，
  唤醒的 run 2 需要第三个条目。现成范例：status-flow.test.ts。

## 9. 覆盖边界

覆盖：真实 DSH 的 turn/step/status/inbox 事件与时序；真实 dsh-imi 输出状态机、FIFO、
临时零间隔、渲染、footer；正文/思考/工具/错误/中断/**尝试（E 块）**；held 请求与乱序应答；
发送链背压；后台 job 自动唤醒（tool-jobs N + `[状态变更] 模型自动唤醒`）；手动压缩
（K_start/K_end）；插话成功与 `/esc` 丢弃；target A/空 A、A/B/C 窗口边界、
tool-jobs N 20 行截断、纯文本/markdown/工具渲染与行预算、footer 指标占位与 idle 聚合、
审批拒绝/无效/esc/提示发送失败、问卷单选/多选/自定义/多页回退/取消/队列、窗口固定与
`/new`/`/resume`/`/sessions`/`/status`；真实宿主 roster 下的 `/preset` 回复，以及 profile 的
preset-patch 行到达模型。

不覆盖：provider HTTP/SSE/重试/鉴权（属于 DSH 的 provider 适配层）；聊天平台过滤/@/引用/限流
（用各 backend 单测）；多进程/OS 级并行时序。**当前无已知触发路径**（能用其它层覆盖）：
回合异常结束撤回未领取消息（status-flow §3.3；配方：hold 期间 `say` 一条插话，再把 held
请求 `respond` 成 `finish: 'error'`，L4 环境恢复后补）、`[插话] 未送入：` 同步拒绝
（需先查证 DSH 侧成因，再决定补配方还是移层）。
