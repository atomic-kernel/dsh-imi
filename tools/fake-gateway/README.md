# fake-gateway

本地测试用的大模型网关：模拟 DSH `deepseek-official` provider 的上游，让验收测试可以稳定构造
正文、思考、工具调用、错误、重试、空响应、max-tokens、中断、压缩等极端场景。

- **只用于测试**，不是生产网关；只监听回环地址。
- **协议锁定 DSH `0.2.2-rc.5`** 的 DeepSeek Messages（Anthropic Messages 兼容 SSE）子集，
  不是 OpenAI chat completions。
- **零依赖**：只用 Node 内置模块；`node --test` 直接跑。
- **dsh-imi 无感知**：网关只替换 provider 上游，`src/`、`backends/` 不得 import 本工具。

```text
dsh 进程 ── DeepSeek Messages /v1/messages ── fake-gateway
   └─ dsh-imi（正常 DSH 事件，不知道网关存在）
```

## 1. 快速开始（进程内）

test-acceptance 推荐直接 import，在同一进程里起停网关：

```js
// 从 tests/acceptance/ 或 tests/helpers/ 文件出发：
import { createFakeGateway } from '../../tools/fake-gateway/src/index.js'

const gateway = await createFakeGateway({ scenario: 'text' })
// gateway.url === 'http://127.0.0.1:<随机端口>'
// 1) 用下面的 env 起 dsh，2) 通过 fake-tui 发一条消息
await gateway.waitForRequests(1, { purpose: 'chat' })
const request = gateway.requests[0]
console.log(request.body.model, request.outcome)

// 3) 下一轮之前切换场景
gateway.setScenario('tool-bash-then-text')

await gateway.close()
```

起真实 dsh 进程时把环境指向它（**必须用隔离的 `DSH_HOME`**）：

```js
spawn('dsh', ['--profile', profileName], {
  env: {
    ...process.env,
    DSH_HOME: tempHome,                       // 避免 stored credential/真实会话
    DEEPSEEK_BASE_URL: gateway.url,
    DEEPSEEK_API_KEY: 'sk-fake-gateway',      // 只要非空、可打印 ASCII
    DSH_TELEMETRY_DISABLED: '1',
  },
})
```

原因：`deepseek-official` 用 `$DEEPSEEK_BASE_URL` 作为 endpoint 兜底；隔离 home 下没有
stored credential，才不会被 `~/.dsh/.credentials.yaml` 遮蔽并打去真实 API。

### 错误/重试场景的 retryPolicy

DSH 默认 normal 策略会重试 5 次（500ms 起）。需要“立即失败”的验收，用 `--patch` overlay
把路由策略改小（patch 的 `config` 是整块替换）：

```yaml
- id: llm-deepseek
  name: '@deepseek-ai/dsh-llm-deepseek-api-key'
  config:
    apiKeyEnv: DEEPSEEK_API_KEY
    # 可选：profile 显式写了 baseURL 时才需要
    # baseURL: http://127.0.0.1:<port>
    retryPolicy:
      mode: normal
      maxRetries: 0
```

重试场景可改用 `maxRetries: 2` + `backoff: { initialDelayMs: 20, maxDelayMs: 50, jitterRatio: 0 }`。
注意 patch 的 `config` 是整块替换：profile 原有的 `models` / `reasoningEffort` 等字段若还需要，必须在
overlay 里一起重述（通常测试 profile 保持默认即可）。

## 2. CLI（手动 smoke）

```sh
node --import tsx/esm tools/fake-gateway/src/cli.ts --port 0 --scenario text
# stdout 一行：
{"url":"http://127.0.0.1:51234","port":51234,"scenario":"text"}
# 保持运行，Ctrl-C 退出。可选：--host、--scenario-dir、--help
```

然后另开终端（profile 需先在该 `DSH_HOME` 下用 `dsh plugin --profile <name> add <dsh-imi源码>`
创建；测试里通常由 test-acceptance 的 helper 完成）：

```sh
export DSH_HOME=$(mktemp -d)
export DEEPSEEK_BASE_URL=http://127.0.0.1:51234
export DEEPSEEK_API_KEY=sk-fake-gateway
dsh --profile <dsh-imi-test-profile>
```

## 3. 场景

内置场景在 `scenarios/*.json`，按场景名选择（`name` 字段；未写时取文件名去掉 `.json`）：

| 场景 | 用途 |
|---|---|
| `text` | 普通流式正文 |
| `reasoning-text` | reasoning + 正文（思考渲染/时长） |
| `two-text-blocks` | 同一 step 两个 text block |
| `tool-bash-then-text` | bash 工具 → 结果 → 正文 |
| `tool-two-steps` | 连续两次串行工具 |
| `tool-parallel` | 同一 step 两个工具调用 |
| `approval-bash` | 触发审批的 bash（需 ask 类权限） |
| `ask-user` | `ask_user_question` 问卷 |
| `subagent-then-text` | `subagent` 工具 + 子 agent 流量 |
| `max-tokens` | `finish: max_tokens` |
| `empty-then-success` | 第一次空流（EMPTY_RESPONSE）→ 重试成功 |
| `http-error-retry` | 前两次 HTTP 500（retry-after 50ms）→ 成功 |
| `error-after-text` | 半截正文 + 流内 invalid_request_error（`[尝试]`） |
| `abort-stall` | 半截正文后挂起，供 `/esc` 中断 |
| `slow-stream` | 100ms 分片，供输出间隔/聚合 |
| `compaction-summary` | compaction 请求返回固定摘要 |

也可以在进程内直接传对象：

```js
gateway.setScenario({
  name: 'my-scenario',
  rules: [
    { match: { hasToolResult: false }, times: 1, respond: { kind: 'stream', parts: [
      { type: 'toolCall', name: 'bash', input: { command: 'echo hi' } },
    ] } },
    { respond: { kind: 'stream', parts: [{ type: 'text', text: 'done' }] } },
  ],
})
```

### 3.1 规则（rules）

- 按数组顺序**第一条命中**的规则生效；规则用 `times`（默认无限）限制最多使用次数。
- **规则不写 `match.purpose` 时默认只匹配普通 chat**，不会吃掉 session-title / compaction 请求。
- 没有规则命中时：
  - chat → HTTP 400 `invalid_request_error`（fail-loud，且不会触发 DSH 默认重试）；
  - session-title → 内建默认标题（默认 `测试会话`）；
  - compaction → 内建默认摘要（默认 `测试压缩摘要。`）。

`match` 字段（全部 AND）：

| 字段 | 说明 |
|---|---|
| `purpose` | `chat`（默认）/ `compaction` / `session-title` |
| `model` | 请求 `model` 精确匹配 |
| `sessionId` | `x-deepseek-harness-session-id` |
| `hasToolResult` | 请求中是否有 `tool_result` block |
| `toolResultCount` | `tool_result` 总数 |
| `lastUserText` | 最后一条 user message 的文本（多 block 用 `\n`） |
| `lastUserTextIncludes` | 同上，子串 |
| `toolsInclude` | 请求 `tools[].name` 是否包含 |
| `purposeIndex` | 该 purpose 内第 N 个请求（0 起） |

### 3.2 响应（respond）

```jsonc
// 流式
{ "kind": "stream", "parts": [ ... ], "usage": { ... }, "finish": "end_turn", "explanation": "…" }

// HTTP 错误（JSON，不会先写 SSE）
{ "kind": "http-error", "status": 500, "errorType": "api_error", "message": "boom", "retryAfterMs": 50 }

// 起始前断连（DSH 归 TRANSPORT）
{ "kind": "close" }
```

- `finish`：`end_turn`（默认无工具）/ `tool_use`（默认有工具）/ `stop_sequence` /
  `max_tokens` / `refusal`。`refusal` 可带 `explanation`。
- `usage`：`{ inputTokens, outputTokens, cacheReadTokens?, cacheWriteTokens? }`，默认 `1/1`。
- HTTP 状态被 DSH 归类：401/403→AUTH、402→QUOTA、429→RATE_LIMIT、400/413→INVALID_REQUEST、
  5xx→SERVER；`retryAfterMs` 生成 `retry-after` 秒数（DSH 重试策略可消费）。
- 流内错误：见 `parts` 的 `error`；DSH 按 `errorType` 分类（如 `api_error`→SERVER、
  `invalid_request_error`→INVALID_REQUEST）。

### 3.3 parts

| type | 字段 | 行为 |
|---|---|---|
| `text` | `text`、`chunkSize?`、`chunkDelayMs?`、`delayMs?` | 一个 text block，按 code point 分片 |
| `reasoning` | `text`、`signature?`、`chunkSize?`、`chunkDelayMs?`、`delayMs?` | 一个 thinking block（`signature` 走 signature_delta） |
| `toolCall` | `name`、`input?`/`arguments?`、`id?`、`chunkSize?`、`chunkDelayMs?`、`delayMs?` | 一个 tool_use block；`arguments` 是原样 JSON 字符串（可造截断 JSON） |
| `delay` | `ms: number \| null` | 等待；`null` = 挂起直到客户端 abort / `close()` / `reset()` |
| `gate` | `name` | 等待 `release(name)`；未到达前 release 记为“已释放” |
| `error` | `errorType?`、`message?` | 发 SSE `error` 并结束，不再发 message_stop |
| `close` | – | 直接断连（半截流由 DSH 归 STREAM_CLOSED） |

`delayMs` 是该 part 开始前的延迟；`chunkDelayMs` 是同一 part 相邻分片间隔。

常用构造：

- **空响应（可重试）**：`parts: []` + `finish: "end_turn"`。
- **成功的空消息**（turn/end=max-tokens）：`parts: []` + `finish: "max_tokens"`。
- **`[尝试]` 半截失败**：text/reasoning 后接 `{ "type": "error", "errorType": "invalid_request_error" }`（不重试）；
  要重试就用 `api_error`。
- **`/esc` 中断**：text 后接 `{ "type": "delay", "ms": null }`；abort 后 request `outcome === 'aborted'`。

## 4. 公共 API

```js
const gateway = await createFakeGateway({
  port: 0,                       // 默认 0 = 随机回环端口
  host: '127.0.0.1',
  scenario: 'text',              // 名称或场景对象
  scenarioDir: undefined,        // 默认 ../scenarios/
  defaultTitleReply: '测试会话',
  defaultCompactionReply: '测试压缩摘要。',
  maxBodyBytes: 16 * 1024 * 1024,
  log: undefined,                // 可选诊断回调
})
```

返回对象：

| 成员 | 说明 |
|---|---|
| `url` / `port` / `host` | 监听地址（`url` 直接给 `DEEPSEEK_BASE_URL`） |
| `scenario` | 当前场景名（getter） |
| `setScenario(nameOrObject)` | 切换场景；重置规则使用计数；不清请求日志；非法 throw |
| `reset()` | 清请求日志、purpose 计数、规则计数；释放 gate；终止进行中的响应 |
| `release(name)` / `releaseAllGates()` | 释放 gate 等待 |
| `requests` | 请求日志 live 数组 |
| `waitFor(predicate, { timeoutMs })` | 每 10ms 用 `requests` 数组调用 predicate，真值即返回；超时 reject |
| `waitForRequests(count, { purpose, timeoutMs })` | 等请求数（可按 purpose 过滤） |
| `close()` | 幂等关闭；终止挂起流、关 server |

### 4.1 请求日志

```js
{
  index, at, method, path,
  purpose,              // chat | compaction | session-title
  purposeIndex,         // 该 purpose 内 0 起序号
  model, sessionId, compact, apiKeyPresent,
  headers,              // 已移除 x-api-key
  body,                 // 解析后的 Messages 请求
  matchedRule,          // 规则下标或 null
  defaultReply,         // 'title' | 'compaction' | null
  outcome,              // running | completed | http-error | stream-error | aborted | closed
  status, error, elapsedMs,
}
```

断言时**不要按“输入数 = 请求数”**：session-title 请求会并发/交错出现，用 `purpose` 过滤：

```js
await gateway.waitForRequests(1, { purpose: 'chat' })
const chat = gateway.requests.filter(request => request.purpose === 'chat').at(-1)
assert.equal(chat.body.output_config.effort, 'high')
```

### 4.2 控制面（loopback，测试/手动诊断）

| 方法/路径 | body | 行为 |
|---|---|---|
| `GET /__health` | – | `{ok, scenario, requests}` |
| `GET /__requests` | – | 请求日志数组 |
| `POST /__scenario` | `{name}` 或 `{scenario:{...}}` | 切换场景 |
| `POST /__reset` | – | 同 `reset()` |
| `POST /__release` | `{name}` 或 `{all:true}` | 释放 gate |

进程内 API 是首选；控制面只用于跨进程手动 smoke。监听 127.0.0.1，无鉴权，test-only。

## 5. 测试

```sh
node --import tsx/esm --test tools/fake-gateway/tests/*.test.ts
```

覆盖：协议帧顺序、场景校验/匹配、HTTP 集成（title/compaction 默认、错误、abort、gate、
控制面、reset、limit），以及 CLI 冒烟。
测试与 fake-gateway 源码都是 TypeScript，由 tsx 直接运行（`npm run test:core` 已包含）。

可选的“真实 DSH adapter”兼容 smoke：

```sh
DSH_LLM_DEEPSEEK_PATH=/path/to/dsh-llm-deepseek/lib/index.js \
  node --import tsx/esm --test tools/fake-gateway/tests/adapter-smoke.test.ts
```

默认尝试本机 `/usr/local/lib/node_modules/@deepseek-ai/dsh/.../dsh-llm-deepseek/lib/index.js`；
找不到就 skip。它不启动 dsh 进程、不需要 profile、不发真实请求。

## 6. 限制与风险

- 只实现 DSH 实际使用的 Messages 子集；不做 OpenAI/pi-ai、`/v1/models`、`/v1/files`、
  图片、`tool_choice`、鉴权、持久化、重连。
- `session-title` 识别依赖 0.2.2-rc.5 的 system prompt 前缀；DSH 升级后若文案变化，
  请求会退化为 chat 规则匹配（请求日志里的 `purpose` 可用于诊断）。
- 一个 gateway 实例只有一个场景；主 agent 与子 agent 的模型请求共享同一组规则。
  subagent 场景建议用简单“首次 toolCall、之后 text”模式，或改用 FakeHost。
- 时间敏感断言（ttft/tps/聚合）应断言顺序/结构/范围，不要锁精确毫秒。
- abort 在 server 侧异步出现；用 `waitFor(... outcome === 'aborted')` 加超时，不要假设立即。
- 自动压缩需要小 contextWindow 才容易触发；验收优先用 `/compact` 手动路径。
- 不要在生产 profile 或真实 `~/.dsh` 上使用；测试必须隔离 `DSH_HOME`。
