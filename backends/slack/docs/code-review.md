# Slack backend 代码评审（code-review，v2）

> 评审对象：`backends/slack/src/*.mjs`、`backends/slack/tests/*.test.mjs`、
> `docs/README.md`、`docs/protocol.md`、最终 `docs/design.md`、`docs/design-review.md`。
> 本轮复审 C1（旧 socket 迟到 close）修复、C2/C3/C4/C6/C7/C8 吸收，以及 config null 安全补丁；测试 105 个。
> 基准：`docs/design/backend-contract.md`、`/tmp/imi-backend-brief.md`、
> `backends/telegram`、`xmanrui/dsh-im` 的 `src/channels/slack/`（只读）。
> 执行环境：Node `v24.22.2`，无 `node_modules`，不访问网络、不安装 SDK。
> 范围：只写本文档；未修改代码、设计、测试。
> 结论：**APPROVED**（0 blocking；3 non-blocking）。

## 0. 结论速览

- **verdict：APPROVED。**
- **testResult**：`node --check backends/slack/src/*.mjs` exit 0；
  `node --test backends/slack/tests/*.test.mjs` **105/105 pass，0 fail，0 skipped**，exit 0。
- **C1 已闭环**：
  - `runtime.mjs:303-322` 增加 `isCurrent = ws === socket && generation === socketGeneration`；
    非 current 且未 stop 的迟到 close 直接 return，不再改 `ready` / `linkDisabled` / 当前循环。
  - stop 仍正常：`stopped=true` 时 close 即使不是 current 也走完整释放路径；pending hello
    仍会 reject，`connectSocket` 仍能退出；新增 stop during open / pending hello / backoff 测试。
  - 新增 `runtime-lifecycle.test.mjs:188-233` 回归：延迟旧 socket close 到新 socket hello 后，
    新 socket 仍处理事件；旧 close 使用 `link_disabled` reason 验证不会污染当前状态。
  - 复审用临时脚本复测：修复前 `core=["before"]`，修复后
    `core=["before","after"]`、`acks=2`、`sockets=2`、`secondReadyState=1`、无 error。
- **C6/C7/C8 已闭环**：
  - `api.mjs:191` 同时识别 `ratelimited` / `rate_limited`；新增 C6 测试。
  - `api.mjs:78-85` 空白 `Retry-After` 回退 1s；新增 C7 测试。
  - `runtime.mjs:450-454` 的 `appId`/`botId` 已用于 `started as` 日志，不再是死状态。
- **C2/C3/C4 已闭环**：
  - README 明确 scope 预检发生在后台 `auth.test` 成功后，不是 `start` 同步；
  - README 区分“bot scopes 缺失只 warn”和“app-level `connections:write` 缺失/Socket Mode
    未开启停止重试”；
  - `design-review.md` 增加“N3/N10 已由代码实现”的实现阶段更新。
- **config null 安全补丁已复核**：`config.mjs` 不再用 `??`，改为 `=== undefined` 才取默认；
  `allowedUsers: null` / 非数组、`botTokenEnv`/`appTokenEnv`/`sendTimeoutMs`/`connectTimeoutMs`/
  `apiBaseUrl` 显式 null 均在配置期抛错；`allowedUsers` 显式 `null` 不再静默变成“不限制”。
  105/105 测试通过，无回归（详见 §1.5）。
- **C5 已闭环（lead 根集成）**：
  - `src/backends.mjs` 已注册 `slack`；`loadBackend('slack')` 实测返回三个合同导出；
  - README / docs/README / commands-and-config 已加入 Slack 短名与文档链接；
  - `tests/foundation-backends.test.mjs` 已把 Slack 加入加载列表；
  - Slack 本身仍无新增依赖；`package.json` 新增的 `wecom`/`dingtalk` SDK 依赖不属于 Slack。
- **剩余 non-blocking（3）**：
  1. **C9**：少量测试盲区（`sendInput` 抛/logger 抛、index start 成功路径/stop-start 竞态、
     C1 回归可再断言 `linkDisabled` 与“不额外重连”）。
  2. **N11**：`link_disabled` 已覆盖 disconnect packet 和 close reason 字符串，但其它异常
     4xxx close（无 reason）仍无重试上限；属边缘加固。
  3. **C10**：`docs/protocol.md` §3.4 未记录代码已支持的 `rate_limited` 分支；仅文档补充。
- **总体判断**：三导出/零 DSH import/start 立即返回+后台循环/ready=false/send 无输出点 false/
  stop 取消/FIFO 并发顺序/4000 分段/429/deadline/false/DM 保留 mention/群剔除/ack→去重→
  输出点→core/token 安全均通过；测试 105/105；根集成由 lead 完成；不过度设计。

## 1. 实际执行结果

### 1.1 `node --check`

```sh
$ node --check backends/slack/src/*.mjs
[exit 0]
```

- 6 个源文件全部通过语法检查。

### 1.2 `node --test`

```sh
$ node --test backends/slack/tests/*.test.mjs
...
ℹ tests 105
ℹ suites 0
ℹ pass 105
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 173.296324
[exit 0]
```

- 105/105 全部通过；无真实网络，无 Slack SDK 导入，无 `node_modules` 依赖。
- 测试仍通过 fake `fetch` / fake API / fake WebSocket / fake clock/timer 注入；
  `index.test` 只走联网前失败路径。
- 静态检查：`src` 只 import 相对模块与允许的 `../../../src/port.mjs`；无
  `@slack/*`、无 `console.*`、无 DSH/cordis import。

### 1.3 根文件与集成状态（lead 已集成）

```sh
$ git status --short
 M README.md
 M docs/README.md
 M docs/requirements/commands-and-config.md
 M package.json
 M src/backends.mjs
 M tests/foundation-backends.test.mjs
?? backends/dingtalk/
?? backends/discord/
?? backends/slack/
?? backends/wecom/
?? backends/whatsapp/
```

- 实现子树本身未改根文件；**lead 已完成 Slack 根集成**：
  - `src/backends.mjs` 增加
    `slack: new URL('../backends/slack/src/index.mjs', import.meta.url)`，
    `knownBackends()` 已包含 `slack`；
  - `README.md` / `docs/README.md` / `docs/requirements/commands-and-config.md`
    已加入 Slack 短名与文档链接；
  - `tests/foundation-backends.test.mjs` 已把 `slack` 加入“无 SDK 也可加载”的列表；
  - 实测 `loadBackend('slack')` 返回 `imi_backend_start/stop/send` 三个导出。
- `package.json` 本次同时给 `wecom`/`dingtalk` 增加官方 SDK 依赖（不是 Slack）；
  Slack backend 本身仍零新增依赖。
- 环境说明：当前无 `node_modules`，`node --test tests/foundation-backends.test.mjs`
  会因既有 `qq` 依赖 `@tencent-connect/qqbot-nodejs` 缺失而失败；这是既有环境的
  QQ 依赖问题，不是 Slack。Slack 单独 `loadBackend` 验证通过。

### 1.4 C1 修复前后对比

修复前（上一轮临时脚本）：`core=["before"]`、`beforeAck=1`、`afterAck=2`、
`secondReadyState=1`，旧 close 把 `ready` 置 false，`after` 被 ack 后丢弃。

修复后（同一场景：第一个 socket hello timeout，close 延迟到第二个 socket hello 之后；
旧 close reason 用 `link_disabled`）：

```json
{
  "core": ["before", "after"],
  "acks": 2,
  "sockets": 2,
  "secondReadyState": 1,
  "errors": []
}
```

- 旧 close 被 `onClose` 的 `isCurrent` 守卫忽略；第二个 socket 仍 ready；
- 没有额外创建第三个 socket（`sockets=2`），说明旧 close 没有触发重连；
- `link_disabled` 旧 close 没有设置当前连接的 `linkDisabled`（否则后续会停止重连/报 error），
  与回归测试的 reason 设计一致。

### 1.5 config null 安全补丁复核

- `config.mjs:22-26` `readEnvName`、`:41-61` `parseAllowedUsers`、`:63-69`
  `parsePositiveInteger`、`:84-89` `apiBaseUrl` 都从 `?? fallback` 改为
  `raw[key] === undefined ? fallback : raw[key]`：
  - 缺少键（`undefined`）仍用默认值；
  - 显式 `null` 不再被当作缺省：`allowedUsers: null` 现在会按“非数组”抛错，
    不会把 YAML 的 `allowedUsers:` 静默变成“不限制”；
  - `botTokenEnv` / `appTokenEnv` / `sendTimeoutMs` / `connectTimeoutMs` /
    `apiBaseUrl` 显式 null 也都会抛配置错误。
- 新增/扩展测试在 `config.test.mjs:95-118`：
  - `allowedUsers: null`、`{length:0}` 抛错；`allowedUsers: undefined` 仍得到 `[]`；
  - 五个其他键显式 `null` 均抛错；
  - 原有默认值、自定义值、token/错误信息测试全部保留。
- 复核结论：**修复正确，无回归**。`node --check` exit 0；105/105 pass。
  该补丁只收紧显式 null 的配置语义，不改变缺省（undefined/缺键）行为。

## 2. 逐项检查

| 检查项 | 结论 | 证据 / 说明 |
|---|---|---|
| 三个合同导出 / logger | **PASS** | `index.mjs:15-63`；只有三个导出；缺 logger 固定错误 |
| 零 DSH import | **PASS** | `index.mjs:7` 只 import `../../../src/port.mjs`；其余相对模块；无 SDK |
| start 立即返回 + 后台循环 | **PASS** | `runtime.mjs:599-615`；start 创建 controller、启动 loop 后返回 |
| ready=false / send 无输出点 false | **PASS** | `runtime.mjs:606,619`；send 只看 `started/stopped/output` |
| stop 取消连接循环 | **PASS** | `runtime.mjs:567-601`；abort、关 socket、清 timer、settle 队列、output=null |
| C1 旧 close 不污染当前连接 | **PASS** | `runtime.mjs:303-322`；`isCurrent`/`stopped` 守卫；回归 `runtime-lifecycle.test:188-233` |
| C1 stop / pending hello 正常 | **PASS** | `runtime-lifecycle.test:260-319`；stop during open/pending hello/backoff 三例 |
| C1 当前 close 仍正常重连 | **PASS** | `runtime-lifecycle.test:235-248`；post-hello close 重连且不重复 auth |
| send FIFO / 并发顺序 / 分段连续 | **PASS** | `runtime.mjs:618-648`；pump 单消费者；测试 concurrent sends |
| 4000 UTF-16 分段 / footer / 代理对 / CRLF | **PASS** | `segment.mjs:27-61`；segment.test 覆盖 |
| 429 / deadline / false | **PASS** | `api.mjs:76-85,166-195`；`runtime.mjs:484-517`；测试 |
| 入站 DM 保留 mention / 群 app_mention 剔除 | **PASS** | `inbound.mjs:57-74`；DM 只 decode+trim；group 才 strip |
| HTML 实体 / 空正文 / allowedUsers / self / bot / subtype | **PASS** | `inbound.mjs:18-25,53-74`；inbound.test 覆盖 |
| ack → 去重 → normalize → core / 输出点先于 core | **PASS** | `runtime.mjs:202-229,185-200`；runtime-inbound.test |
| C6 `rate_limited` / C7 空 `Retry-After` | **PASS** | `api.mjs:76-85,191-193`；新增 C6/C7 测试 |
| C8 `botId`/`appId` 使用 | **PASS** | `runtime.mjs:450-454` 用于 `started as` 日志 |
| token 不泄漏 / 不落盘 / logger | **PASS** | `config.mjs` 只回显 env 名；`api.mjs` 错误不带 token；runtime 只记 code；无 fs |
| 文档与代码一致 | **PASS（C10 文档补充）** | README C2/C3 已修；protocol/README 与代码一致；lead 根文档已更新 |
| 根集成/注册 | **PASS** | `src/backends.mjs` 已有 slack；README/docs/commands/foundation test 已更新 |
| 死代码 / 过度设计 | **PASS** | 无额外分层；C8 已消除；WebSocket 兼容小工具合理 |
| 测试不联网 / 不装 SDK | **PASS** | 105/105；fake fetch/API/WebSocket/clock/timer；无真实网络 |
| 测试覆盖完整性 | **PARTIAL** | C1/stop open/hello/backoff/401/403/C6/C7/queued deadline 已补；剩少量错误路径（C9） |

### 2.1 C1 闭环核验

- **守卫逻辑**（`runtime.mjs:303-322`）：
  ```js
  const isCurrent = ws === socket && generation === socketGeneration
  if (!isCurrent && !stopped) return
  if (socket === ws) socket = null
  ready = false
  ...
  ```
  - 旧 socket 迟到 close：`ws !== socket`（新 socket 已赋值），`stopped=false` → return；
    不改 `ready`、不改 `linkDisabled`、不 resolve 当前 `closed`，不影响当前循环。
  - 当前 socket close：`ws === socket && generation === socketGeneration` → 走完整路径：
    `socket=null`、`ready=false`、记录 `closeInfo`、必要的话 reject hello、resolve closed；
    循环收到 close 后按退避重连。
  - stop：`stopped=true` 时即使 `ws !== socket` / generation 不匹配也走完整路径；stop 已先
    递增 `socketGeneration` 并清空 `socket`，但 pending hello 仍会被 reject，`connectSocket`
    仍能退出。这正是 stop during pending hello 测试覆盖的行为。
- **回归测试**（`runtime-lifecycle.test.mjs:188-233`）：
  - 第一个 socket open 但不 hello；延迟其 `close`（override `close` 不 emit）；
  - 触发 hello timeout；第二个 socket 创建、open、hello；
  - 旧 socket 迟到 emit `close({code:1006, reason:'link_disabled'})`；
  - 第二个 socket 再发事件，core 收到 `['before','after']`，ack 数量为 2，
    `second.readyState === 1`。
  - 使用 `link_disabled` 作为旧 close reason，能同时验证旧 close 不设置当前 `linkDisabled`。
- **stop/当前 close 不再被 C1 修复破坏**：
  - `runtime-lifecycle.test:260-281` stop during open：不建 socket，后续 send false；
  - `:283-297` stop during pending hello：socket 被 close、`readyState=3`、不新建 socket；
  - `:299-319` stop during backoff：backoff 放行后不再 open；
  - `:235-248` post-hello close：正常退避重连且不重复 auth；
  - `:349-358` close reason `link_disabled`：停止重连。
- **结论：C1 闭环，没有引入 stop/generation/pending hello 回归。**

### 2.2 start / stop / ready / send

- `runtime.start`（`runtime.mjs:599-615`）设置 `started/stopped/ready`、创建
  `connectionController`、启动 `runConnectionLoop`、记 `starting Socket Mode` 后立即返回；
  不 await auth/open/hello。
- `ready` 初值 false，`hello` 才 true；`send` 不依赖 ready，只依赖 `output`；
  第一输入前输出点为空 → false。
- `stop`（`runtime.mjs:567-601`）幂等：置 stopped/started/ready，abort controller、
  清 helloTimer、关 socket、settle current/queue、output=null；返回后不再 core/send。
- C1 修复没有改变 start/stop 主路径；新增 stop during open/pending hello/backoff 测试通过。
- 结论：**PASS**。

### 2.3 send FIFO / 4000 / 429 / deadline / false

- `send` 同步检查/快照/入队；`pumpLoop` 单消费者；并发顺序测试通过。
- `sanitizeOutboundText` 在分段前；`segmentText` 4000 无损；`join === input`；测试通过。
- `postChunk` 每 chunk 用剩余 deadline；429 在 deadline 内最多一次；C6 `rate_limited`、
  C7 空白 `Retry-After` 已修并测试；queued item deadline 测试新增。
- 失败/超时/429 用尽 false；stop 时 current/queue false；不向 core 抛错。
- 结论：**PASS**。

### 2.4 入站 / ack / 去重 / 输出点

- DM 保留 mention；群 `app_mention` 剔除；HTML 顺序；allowedUsers/self/bot/subtype；
  `thread_broadcast`；测试通过。
- `handlePacket` 先 ack（含 interactive/slash），再 disconnect/events；`!ready` 时不处理业务，
  但 C1 修复后旧 close 不再把新连接 `ready` 置 false。
- `processEvent` 先 dedupe，再 normalize，再更新 output，再 `callCore`；过滤事件也 seen；
  测试通过。
- 结论：**PASS**。

### 2.5 token / 安全

- token 只从 env；config 错误只 env 名；api 错误不带 token/请求体/完整 URL；
  WSS URL 不打印；无 fs；日志无正文；`redirect:'error'`；`apiBaseUrl` HTTPS/无凭据。
- C8 日志新增 `app=`/`bot=` 标识，均为非秘密 ID；无 token。
- 结论：**PASS**。

### 2.6 文档与代码一致性

- `docs/README.md`：
  - C2 已修：明确 scope 预检不是 `start` 同步做，而是后台连接循环 `auth.test` 成功后；
  - C3 已修：区分 bot scopes 缺失仅 warn，app-level `connections:write` 缺失/Socket Mode
    未开启会停止；
  - 行为、配置、429、stop、限制与代码一致。
- `docs/protocol.md`：ack/hello/disconnect、auth identity、non-wss、429 非 JSON、DM 保留/
  群剔除、输出点、去重、sanitize、segment、send/stop、安全均与代码一致；
  C6 新增的 `rate_limited` 行为未在 protocol §3.4 明确列出（C10，非阻塞文档补充）。
- `docs/design-review.md`：C4 已增加实现阶段更新，说明 N3/N10 已由代码实现；保留历史
  复审状态。
- 结论：**PASS（C10 仅文档补充）**。

### 2.7 测试 / 集成 / 死代码 / 过度设计

- 105/105 pass；C1 回归、stop open/pending hello/backoff、401/403、C6、C7、queued deadline
  均已覆盖；剩余错误路径见 C9。
- lead 根集成已完成：`src/backends.mjs` 注册、README/docs/commands、foundation-backends 均已更新；Slack 无新增依赖。
- C8 已消除；无新增分层/持久化/多连接；eventData/addSocketListener 小兼容工具合理。
- 结论：**PASS**。

## 3. Blocking 问题

### 无

- C1 已闭环；本轮未发现新的 blocking。
- 修复后的 C1 守卫同时满足：
  - 旧 socket 迟到 close 不影响当前 `ready`/`linkDisabled`/循环；
  - 当前 socket close 正常驱动 `ready=false` 和退避重连；
  - stop 仍能取消 open/backoff、释放 pending hello、清空 socket/队列；
  - generation 仍用于 message/error 的旧连接过滤，close 现在也按 current/stop 区分。
- 回归测试覆盖上述关键路径；无残留 blocking。

## 4. Non-blocking 问题（3）

1. **C9：少量测试盲区**
   105/105 通过，但仍可补：
   - `sendInput` 同步 throw / 异步 reject、logger 抛错（代码有 catch，无测试）；
   - `index.start` 成功路径/stop-start 竞态（runtime 覆盖了大部分，index 装配层无成功测试）；
   - C1 回归可再断言 `linkDisabled` 未被旧 close 设置、且没有额外 socket/重连；
   - 可补 `onClose` stale close after stop 的边界。
   这些是覆盖增强，不影响当前行为。
2. **N11：`link_disabled` 的无 reason/其它 4xxx close 仍无重试上限**
   代码已处理 `disconnect.reason=link_disabled` 和 close reason 字符串包含
   `link_disabled` 的情况；若 Slack 以其它异常 close（无该 reason）关闭 Socket Mode，
   连接循环仍按普通断线无限退避。属边缘健壮性；可选加重试上限或 error 判定。非阻塞。
3. **C10：`protocol.md` 未记录 `rate_limited`**
   `docs/protocol.md:180-196` 仍只写 HTTP 200 `ratelimited`；代码已同时支持
   `rate_limited`（C6）。仅是文档补充，不影响行为。

## 5. 评审结论

- **APPROVED。** C1 已闭环，且修复没有破坏 stop、pending hello 或当前 close 重连；
  105/105 测试通过，C2/C3/C4/C6/C7/C8 均已吸收，config null 安全补丁复核无回归。
- lead 根集成已完成（`src/backends.mjs` + 根 README/docs/commands + foundation test）；
  `backend: slack` 已可选择，Slack 本身无新增依赖。
- C9/C10/N11 为非阻塞测试/文档/边缘健壮性，可在后续迭代处理。
- 本轮只更新 `code-review.md`，没有修改代码、设计或测试。

## 6. 证据/命令索引

### 命令

```sh
node --check backends/slack/src/*.mjs
node --test backends/slack/tests/*.test.mjs
git status --short
git diff --name-only -- src/backends.mjs package.json README.md docs/README.md
```

### 代码

| 位置 | 用途 |
|---|---|
| `backends/slack/src/index.mjs:15-64` | 三导出、logger、start/stop/send 装配 |
| `backends/slack/src/runtime.mjs:185-229` | 入站、ack、dedupe、输出点、core |
| `backends/slack/src/runtime.mjs:303-322` | **C1：onClose current/stopped 守卫** |
| `backends/slack/src/runtime.mjs:450-454` | C8：appId/botId 用于 started 日志 |
| `backends/slack/src/runtime.mjs:567-601` | stop |
| `backends/slack/src/runtime.mjs:596-648` | start/send |
| `backends/slack/src/api.mjs:76-85` | C7：rate limited / Retry-After 回退 |
| `backends/slack/src/api.mjs:166-195` | HTTP 429 优先、C6 rate_limited |
| `backends/slack/src/api.mjs:231-256` | chat.postMessage 字段 |
| `backends/slack/src/config.mjs:22-108` | 配置/env/token 校验；null 安全补丁 |
| `backends/slack/src/inbound.mjs:18-85` | HTML/DM/群清洗/filter |
| `backends/slack/src/segment.mjs:20-61` | sanitize/4000 分段 |
| `backends/slack/tests/runtime-lifecycle.test.mjs:188-233` | **C1 回归测试** |
| `backends/slack/tests/runtime-lifecycle.test.mjs:260-319` | stop during open/pending hello/backoff |
| `backends/slack/tests/api.test.mjs:252-287` | C6/C7、401/403 非 JSON |
| `backends/slack/tests/runtime-send.test.mjs` | FIFO/429/deadline/queued deadline/stop |
| `backends/slack/tests/runtime-inbound.test.mjs` | ack/dedupe/DM/群测试 |
| `backends/slack/tests/config.test.mjs:95-118` | 配置 null 安全补丁测试 |
| `backends/slack/tests/inbound.test.mjs` | 纯函数入站测试 |
| `backends/slack/tests/segment.test.mjs` | 分段测试 |

### 文档

| 位置 | 用途 |
|---|---|
| `backends/slack/docs/README.md:138-152` | C2/C3 已修：scope 预检时机、bot/app scope 区分 |
| `backends/slack/docs/design-review.md:21-24` | C4 已增加实现阶段更新 |
| `backends/slack/docs/protocol.md:180-196` | 429/错误摘要（C10 可补 rate_limited） |
| `docs/design/backend-contract.md` | 三导出/start/send/过滤/输出点 |
| `src/backends.mjs` | 已注册 `slack`；lead 集成完成 |
| `package.json` | Node ≥22、Slack 无依赖；lead 新增 wecom/dingtalk SDK 依赖 |
