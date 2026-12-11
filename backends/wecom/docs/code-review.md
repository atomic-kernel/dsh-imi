# 企业微信智能机器人 backend 代码评审（第 2 轮）

> 评审对象：`backends/wecom/src/*.mjs`、`backends/wecom/tests/*.test.mjs`、
> `backends/wecom/docs/README.md`、`protocol.md`、最终 `design.md` / `design-review.md`
> （B1、N1/N3/N5/N8/N9/N10 修订后，2026-12-09）。
> 评审基准：`/tmp/imi-backend-brief.md`、`docs/design/backend-contract.md`、
> `docs/design/architecture.md`、`backends/telegram/` 模板、参考实现
> `xmanrui/dsh-im` 的 `src/channels/wecom/`（只读）。
>
> 复审方式：实际运行 `node --check`（逐文件）和
> `node --test backends/wecom/tests/*.test.mjs`；手工探测 `allowedUsers` 各种
> null/非数组、普通认证失败日志、config null 策略；对照旧的 B1/N 清单检查回归。
> 本文只更新评审文档，不修改代码/测试/设计。
>
> **最终结论：APPROVED**

## 0. 复审结论

上一轮的 blocking B1 已闭环：

- `allowedUsers` 现在只有**键缺省/`undefined`** 才默认 `[]`；
  `null` 及所有非数组都抛 `invalid config "allowedUsers"`；
- `createRuntime` 对非数组 `allowedUsers` fail closed（TypeError），
  不再用 `[]` 兜底；
- `config.test.mjs` 覆盖 `null`、字符串、数字、对象、数组内非法项，
  并覆盖 `undefined`/缺省默认 `[]`；
- README/design 明确“`null` 不是不限制，必须显式 `[]`”。

上一轮要求吸收的 N1/N3/N5/N8/N9/N10 已逐项核对：

- **N1**：`errorLabel` 对普通 `Error('Authentication failed: ...')`
  现在记 `auth-failed`，且不打印原始 message；有 lifecycle 测试。
- **N3**：`protocol.md` 的 `SendMsgBody` 已改成实际的
  `markdown/template_card/file/image/voice/video` 分支，并注明后四种是媒体类型。
- **N5**：`runtime.start` 增加 `starting` 守卫，直接并发第二次 start
  抛 `runtime already starting`；有测试。
- **N8**：`createWecomClient` 删除未使用的 `logger` 参数；index/test 调用已更新。
- **N9**：`tests/helpers.mjs` 删除未使用的 `createClock`。
- **N10**：`botIdEnv`/`secretEnv`/`sendTimeoutMs`/`maxReconnectAttempts`
  显式 `null` 现在报错；`wsUrl` 仍保留 `null = 未设置` 的例外；
  README/design 已同步。

没有发现 B1/N 修复引入的新阻塞问题。根集成也已由 lead 完成：
`src/backends.mjs`、`package.json`、foundation 测试、根 README/docs 都已有
wecom；wecom 在“无运行时 SDK”加载分组中通过。

**剩余 blocking：无。**
剩余 non-blocking 主要是测试盲区、index 失败重试的旧配置复用、
stop 的 pump 状态残留，以及当前无 `node_modules` 环境下 foundation 的
qq/wechat 用例失败（非 wecom 回归）。

---

## 1. 实际验证记录

### 1.1 `node --check`（逐文件）

```text
OK  backends/wecom/src/client.mjs
OK  backends/wecom/src/config.mjs
OK  backends/wecom/src/inbound.mjs
OK  backends/wecom/src/index.mjs
OK  backends/wecom/src/runtime.mjs
OK  backends/wecom/src/segment.mjs
OK  backends/wecom/tests/client.test.mjs
OK  backends/wecom/tests/config.test.mjs
OK  backends/wecom/tests/helpers.mjs
OK  backends/wecom/tests/inbound.test.mjs
OK  backends/wecom/tests/index.test.mjs
OK  backends/wecom/tests/runtime-inbound.test.mjs
OK  backends/wecom/tests/runtime-lifecycle.test.mjs
OK  backends/wecom/tests/runtime-send.test.mjs
OK  backends/wecom/tests/segment.test.mjs
```

结果：**15/15 通过**。

### 1.2 `node --test backends/wecom/tests/*.test.mjs`

```text
ℹ tests 87
ℹ pass 87
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 225.469404
EXIT:0
```

连续执行 3 次均 **87/87 pass, 0 fail**。
测试覆盖新增的 config null、runtime fail-closed、starting 守卫、
普通认证失败 `auth-failed`、stop/slot、FIFO/并发、ack/deadline、分段等。

### 1.3 手工探测

```text
allowedUsers:null        → THROW invalid config "allowedUsers"
allowedUsers:'u1'        → THROW invalid config "allowedUsers"
allowedUsers:undefined   → OK []
allowedUsers:[]          → OK []
botIdEnv:null            → THROW invalid config "botIdEnv"
secretEnv:null           → THROW invalid config "secretEnv"
sendTimeoutMs:null       → THROW invalid config "sendTimeoutMs"
maxReconnectAttempts:null→ THROW invalid config "maxReconnectAttempts"
wsUrl:null               → OK（不传 SDK，使用默认地址）
```

普通认证失败：

```text
new Error('Authentication failed: raw-secret-ish')
→ 日志含 auth-failed，不含 "Authentication failed"/"raw-secret-ish"
```

runtime 直接并发 start：

```text
第一次 start pending；第二次 start → "runtime already starting"
```

`segmentText` 在旧轮次做过 20,000 组随机输入（多字节/emoji/CRLF/换行/空白，
max 4–64）检查 join、非空、不超字节、不拆代理对/CRLF、尾行保护；无失败。
本轮 segment 代码未变，87 项测试继续覆盖。

### 1.4 根集成

lead 已完成：

- `src/backends.mjs:13`：`wecom` 已注册；
- `package.json`：`@wecom/aibot-node-sdk: 1.0.7` 已加入 dependencies；
- `tests/foundation-backends.test.mjs`：known 列表、unknown 正则、
  SDK-less 分组均已含 `wecom`；
- 根 `README.md`、`docs/README.md` 已加入企业微信入口/backend 表/配置枚举/链接；
- `files` 的 `backends/*/src`、`scripts.test` 的 `backends/*/tests/*.test.mjs`
  已覆盖，无需再改。

**环境备注**：直接跑 `node --test tests/foundation-backends.test.mjs` 时，
`qq and wechat backends load with the contract exports` 会失败，因为当前没有
`node_modules`，缺少 `@tencent-connect/qqbot-nodejs`；这是既有环境问题，不是
wecom 回归。同一文件的 “backends load without their runtime SDKs installed”
分组包含 wecom 并通过。完整根测试需要先在仓库根 `npm install`。

---

## 2. B1 闭环核对

**设计/代码位置**

- `src/config.mjs:32-39`：`entries = raw.allowedUsers === undefined ? [] : raw.allowedUsers`，
  非数组（含 `null`）走 `invalid()`。
- `src/runtime.mjs:93-96`：`if (!Array.isArray(config.allowedUsers)) throw TypeError`，
  不再把非数组当 `[]`。
- `tests/config.test.mjs:78-96`：覆盖 `null`/字符串/数字/对象/数组内非法项，
  以及 `undefined`/缺省/`[]`；`config: env names and timeouts reject explicit null`
  覆盖 env/timeout null。
- `tests/runtime-lifecycle.test.mjs:243-252`：runtime 直接构造非数组
  `null/string/{}/1` 均抛。
- `design.md:135`、`README.md:73-81`：明确 `null` 报错、不是“不限制”。

**行为核对**

- `allowedUsers:null` → 配置错误，start 失败（不会加载 SDK/core）；
- `allowedUsers:'u1'`、数字、对象 → 配置错误；
- `allowedUsers:undefined`/键缺省 → `[]`（设计允许的显式默认）；
- `allowedUsers:[]` → `[]`（不限制，合法）；
- runtime 直接构造非数组 → TypeError，失败关闭；
- 错误的 `allowedUsers` 不会进入 `handleFrame`，不会放行任何 sender。

**结论：B1 已闭环，且不是“把 null 当默认”的假修复。**

---

## 3. N1/N3/N5/N8/N9/N10 闭环核对

### N1：`errorLabel` 普通认证错误

- `src/runtime.mjs:25-38`：先看 `errcode/code`，再排除 generic `name === 'Error'`，
  再匹配 `Authentication failed` → `auth-failed`；不打印 message。
- `runtime-lifecycle.test.mjs:210-223` 断言日志含 `auth-failed`，
  且不含 `Authentication failed` / `raw-secret-ish`。
- 终态 `WS_AUTH_FAILURE_EXHAUSTED` / `WS_RECONNECT_EXHAUSTED` 仍按 code/name
  识别；87 项测试未回归。
- **结论：closed。**

### N3：protocol 的 `SendMsgBody`

- `docs/protocol.md:149-156` 已改为：
  `markdown/template_card/file/image/voice/video`，并注明后四种属于
  `SendMediaMsgBody`；backend 不使用媒体分支。
- **结论：closed。**

### N5：`runtime.start` 并发守卫

- `src/runtime.mjs:100-101` 增加 `starting`；`:214-245` 设置/清理；
  第二次 start 在 pending 时抛 `runtime already starting`。
- `runtime-lifecycle.test.mjs:225-241` 用 deferred createClient 验证第二次 start
  被拒、第一次最终 connect 一次；slot/stop 测试也通过。
- **结论：closed，无回归。**

### N8：未使用参数清理

- `src/client.mjs:72` 签名改为 `{ config, loadSdk }`；`void logger` 和注释去掉；
- `src/index.mjs:26` 改为 `createWecomClient({ config: parsed })`；
- client 测试不再传 logger；`grep createWecomClient` 无旧调用。
- **结论：closed。**

### N9：`createClock` dead helper

- `tests/helpers.mjs` 已删除 `createClock`；当前 156 行；
- `grep createClock` 无结果；测试仍用 real timer + `waitFor`。
- **结论：closed。**

### N10：nullish 配置策略

- `config.mjs:16-22` env 名、`:55-60` sendTimeoutMs、`:63-68` maxReconnectAttempts
  只在 `undefined` 时默认；显式 `null` 报错；
- `wsUrl` 保持 design 的例外：`null` = 未设置；
- `config.test.mjs:87-112` 覆盖 `botIdEnv:null`、`secretEnv:null`、
  `sendTimeoutMs:null`、`maxReconnectAttempts:null`；
- README:79-81 与 design §3.1/§3.3 已同步。
- **回归检查**：core `parseConfig` 只把输入对象的自有键浅拷贝给 backend
  （`raw = { ...input }`），不会把缺省键补成 `null`；所以严格 null 不会误伤
  正常省略配置。87 项测试全绿。
- **结论：closed。**

### 根集成（旧 N2）

- `src/backends.mjs`、`package.json`、foundation、根 README/docs 已更新；
- wecom SDK-less 加载测试通过；
- 完整 foundation 测试受无 `node_modules` 的 qq/wechat 用例影响（环境备注，
  不是 wecom 回归）。
- **结论：closed（代码/集成条目已存在）。**

---

## 4. 回归审计

| 检查项 | 结论 | 说明 |
|---|---|---|
| 严格 null 是否误伤 core 默认 | 通过 | core 只透传已有键；缺省不写 null；README/design 已说明 null 非法（wsUrl 例外）。 |
| runtime fail-closed 是否破坏 index/测试 | 通过 | index parse 必定给数组；测试 helper 给数组；87 测试通过。 |
| `starting` 守卫是否破坏 stop/slot | 通过 | stop pending createClient、slot 启动中 stop、start 失败 cleanup 均通过。 |
| `errorLabel` 是否破坏终态识别 | 通过 | terminal code/name 分支仍在；auth-failed 测试通过。 |
| 删除 `logger` 参数是否漏调用 | 通过 | `grep createWecomClient` 只剩新签名；index/client 测试均更新。 |
| 删除 `createClock` 是否漏测试 | 通过 | 无 import；测试仍 87/87。 |
| strict null 是否破坏 config 默认 | 通过 | `allowedUsers`/`undefined`、timeout 缺省、wsUrl null 均有测试。 |
| 测试总量 | 通过 | 83 → 87，新增 4 个回归用例，0 fail。 |

---

## 5. 功能/合同逐项

| 检查项 | 结论 | 说明 |
|---|---|---|
| 三个合同导出 | 通过 | index 恰好三导出；测试。 |
| 零 DSH import | 通过 | 只 import `../../../src/port.mjs`；SDK 懒加载。 |
| start 立即返回 | 通过 | 不等待 authenticated；有 lifecycle 回归。 |
| ready 事件驱动 | 通过 | authenticated/disconnected/reconnecting/终态/被踢；测试。 |
| start 网络/认证失败不 fail apply | 通过 | 错误只日志/ready；测试。 |
| stop 幂等/清理 | 通过 | queue settle、disconnect、remove；测试。 |
| send FIFO/并发/分片连续 | 通过 | pumping + finally 补泵 + settled；并发测试。 |
| send deadline/false | 通过 | timer + chunk 检查；stop 在途；测试。 |
| 18000 UTF-8 分段 | 通过 | 无损/非空/代理对/CRLF/尾行；测试。 |
| 入站 text/mixed/群 @/引用 | 通过 | 归一化/quote/前导 @；测试。 |
| allowedUsers fail-closed | 通过 | B1 修复；config/runtime 双层。 |
| msgid 去重 | 通过 | LRU；测试。 |
| 输出点先更新 | 通过 | 测试 output before core。 |
| 未 ready send false | 通过 | 直接 false，不排队；测试；README 已写失败气泡也可能发不出。 |
| 日志脱敏 | 通过 | config/client/runtime/send 测试断言 secret/body/chatId/msgid。 |
| root 集成 | 通过（环境备注） | wecom 已注册/依赖/文档/foundation；wecom SDK-less 通过；qq/wechat 因无 node_modules 失败，非 wecom。 |
| 死代码/过度设计 | 通过 | createClock/logger 清理；slot 约 42 行，无新文件/依赖，不扩展。 |

---

## 6. 剩余 non-blocking

### N4. 剩余测试盲区（不阻断）

- **index 成功接线**：`index.test.mjs` 仍主要测配置失败/closed/slot；
  没有“index 成功 start → stop → 再 start 被 closed 拒绝”的完整用例，
  因为 index 没有 SDK 注入 seam（design §10.4 已承认）。slot 测试覆盖状态机，
  但 index 的 createRuntime/parse 接线仍靠 code review。
- **pump 退出边界**：`send: pump exits and subsequent sends...` 是逐条 `await`，
  没有精确构造“pump 循环判断空→新 send 到达→finally 补泵”的 microtask 边界。
- **输出点快照**：没有“send 入队后 output 移动，消息仍发原 chatId”的测试。
- **部分 chunk 失败**：没有“多 chunk 第二个 ack 失败，停止后续 chunk”的测试。
- **connect() rejected Promise**：真实 SDK connect 返回 this，但 fake 路径没有用例。
- 这些是补强项，不阻断当前合同路径。

### N6. index 失败重试复用旧 parsed/logger（不阻断）

`index.mjs:20-30` 的 slot 只创建一次，`createRuntime` 闭包捕获首次 `parsed`/
`logger`。首次 start 失败后（如 SDK 缺失），第二次 start 会重新 parse 但不更新
slot 闭包；正常 core 只 start 一次，故不影响合同路径。建议失败后重建 slot 或
明确不承诺失败重试。

### N7. stop 不清 `pumping`/pump 状态（不阻断）

`runtime.stop` 置 stopped、settle queue，但不等待/取消在途 `sendMessage`；
若 SDK promise 永不 settle，`pumpLoop` 会挂住、`pumping` 保持 true。
`send` Promise 已 false、stop 已返回、index 已 closed，所以合同路径不受影响；
design §7.4 已文档化 N5 边界，可接受。若要更干净，可在 stop 中显式
`pumping=false`/`currentItem=null`。

### N11. `loadWecomSdk` 把所有 import 失败都报成“缺依赖”（不阻断）

`client.mjs:42-49` catch 所有 import 错误并统一报 missing dependency；若 SDK
已安装但包内语法/依赖错误，诊断会误导。可保留 cause 或区分错误类型，但
当前错误不含 secret、错误信息可操作，不影响功能。

### N12. 无 `node_modules` 下 foundation 的 qq/wechat 用例失败（环境，不阻断 wecom）

`node --test tests/foundation-backends.test.mjs` 在无 node_modules 时失败于
qq/wechat（缺 `@tencent-connect/qqbot-nodejs`），wecom 的 SDK-less 分组通过。
这是仓库既有环境前提，不是 wecom 回归。完整根测试需先在仓库根 `npm install`。

### N13. deadline 仍是真实 timer（不阻断）

87 项测试连续 3 次通过，20–50ms timer 目前稳定；若 CI 高负载出现 flaky，
可给 runtime 注入 setTimeout/clearTimeout 或 fake clock（design 已有 `now` 注入）。

---

## 7. 最终结论

- **verdict**：`APPROVED`
- **approved**：`true`
- **testResult**：
  - `node --check`：15/15 OK；
  - `node --test backends/wecom/tests/*.test.mjs`：**87/87 pass，0 fail，exit 0**，
    duration 225.5ms；连续 3 次通过；
  - 根 foundation：wecom SDK-less 加载通过；qq/wechat 因无 node_modules 失败
    （环境备注，非 wecom 回归）。
- **blocking**：无。
- **non-blocking**：
  - N4 剩余测试盲区（index 成功接线、pump 退出边界、output snapshot、
    部分 chunk、connect rejected Promise）；
  - N6 index 失败重试复用旧 parsed/logger；
  - N7 stop 不清 pumping（在途 promise 挂住时状态残留）；
  - N11 loadWecomSdk 所有 import 失败统一报“缺依赖”；
  - N12 无 node_modules 下 foundation 的 qq/wechat 环境失败；
  - N13 deadline 真实 timer/潜在 flaky。
- **总体**：B1 已闭环，N1/N3/N5/N8/N9/N10 均已吸收且未发现回归；
  87/87 wecom 测试通过，根集成的 wecom 条目齐全；可以合入。
