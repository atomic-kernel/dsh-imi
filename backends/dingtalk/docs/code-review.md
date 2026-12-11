# 钉钉（DingTalk）backend 代码评审

> 评审对象：`backends/dingtalk/`（`src/*.mjs`、`tests/*.test.mjs`、`docs/README.md`、
> `docs/protocol.md`、`docs/design.md`、`docs/design-review.md`）
>
> 评审依据：`/tmp/imi-backend-brief.md`、[backend 合同](../../../docs/design/backend-contract.md)、
> `backends/telegram` 基准、`backends/dingtalk` 的设计与评审。
>
> 评审方式：逐文件静态阅读 + 实际运行 `node --check` / `node --test`；未联网、未安装 SDK、
> 未修改代码/设计/测试。
>
> 结论：**APPROVED**
>
> blocking：**0**；non-blocking：**11**（N1–N11）。

## 1. 实际运行结果

### 1.1 语法检查

```sh
# 在仓库根执行
for f in backends/dingtalk/src/*.mjs; do node --check "$f" || exit 1; done
```

结果：**通过**，7 个源文件（`index/config/stream/api/inbound/segment/runtime`）全部 OK。

### 1.2 离线测试

```sh
node --test backends/dingtalk/tests/*.test.mjs
```

结果：

```text
ℹ tests 97
ℹ suites 0
ℹ pass 97
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 346.923214
exit=0
```

测试全部离线：使用 fake Stream client / fake fetch / fake clock；没有 import
`dingtalk-stream`，没有访问网络，没有绑定全局 core port。

## 2. 合同与关键行为核对

| # | 检查项 | 结论 | 证据 |
|---|---|---|---|
| 1 | 三个合同导出，`index.mjs` 只导出三函数 | ✅ | `src/index.mjs:15-57`；`Object.keys` 测试 `tests/index.test.mjs:27-36` |
| 2 | 零 DSH import | ✅ | 唯一 DSH 相关 import 是 `index.mjs:6` 的 `../../../src/port.mjs`；grep 无 cordis/dsh 包 |
| 3 | `start` 先校验 logger、配置/凭据 fail-fast | ✅ | `index.mjs:15-23`；`config.mjs:62-102`；`tests/index.test.mjs:45-98` |
| 4 | `start` 立即返回、后台 connectLoop | ✅ | `runtime.mjs:397-455` 只注册/启动 loop；`tests/runtime-lifecycle.test.mjs:15-27` 验证 connect 挂起时 start 仍 resolve |
| 5 | 初始连接失败/断线后台重试 | ✅ | `runtime.mjs:329-395` 退避 1/3/5/10/30s；`tests/runtime-lifecycle.test.mjs:51-88` |
| 6 | `stop` 取消循环、settle 队列、返回后不 core | ✅ | `runtime.mjs:457-496`；`tests/runtime-lifecycle.test.mjs:178-206`；`tests/runtime-send.test.mjs:140-156` |
| 7 | `send` FIFO/并发顺序/分段连续 | ✅ | `runtime.mjs:518-550, 561-595`；`tests/runtime-send.test.mjs:59-86` |
| 8 | `send` 有限返回、失败 false、不抛 | ✅ | deadline timer `runtime.mjs:585-595`；`tests/runtime-send.test.mjs:124-138` |
| 9 | 只文本、无媒体/卡片/主动 API | ✅ | `inbound.mjs:145-151` 只接受 `msgtype=text`；无 card/media/主动 API 代码 |
| 10 | 4000 UTF-16 无损分段 | ✅ | `src/segment.mjs:12-47`；`tests/segment.test.mjs:26-91` |
| 11 | ACK 先于 JSON parse/过滤/core | ✅ | `runtime.mjs:236-263`；`tests/runtime-inbound.test.mjs:35-59, 53-59` |
| 12 | 入站私聊/群 `isInAtList` | ✅ | `inbound.mjs:127-160`；测试 `tests/inbound.test.mjs:39-61`、`tests/runtime-inbound.test.mjs:69-87` |
| 13 | 引用 JSON 归一化/`> ` 块 | ✅ | `inbound.mjs:28-84, 107-115`；`tests/inbound.test.mjs:119-193` |
| 14 | `allowedUsers`/自消息/空正文/去重/输出点 | ✅ | `runtime.mjs:202-234`；`tests/runtime-inbound.test.mjs:89-141` |
| 15 | sessionWebhook/access token 不泄漏 | ✅ | `api.mjs:38-74, 91-167, 199-256`；`tests/api.test.mjs:194-242` |
| 16 | 错误分类/日志安全 | ✅ | `runtime.mjs:24-41, 159-165`；`stream.mjs:82-97`；`tests/api.test.mjs:127-149`、`tests/stream.test.mjs:78-94` |
| 17 | 文档与代码一致 | ✅（小差异见 N6） | `docs/README.md`、`docs/protocol.md` 与实现基本一致；详见第 5 节 |
| 18 | 未改根文件 | ✅ | 根 `package.json` / `src/backends.mjs` 无 dingtalk 改动；集成待 lead（N10） |
| 19 | 死代码/过度设计 | ⚠️ 轻微 | 整体一层 loop，无 supervisor/state；`waitForStreamOpen` 未被 runtime 使用（N1） |
| 20 | 测试无网络/无 SDK/不绑 core | ✅ | 所有测试使用 `tests/helpers.mjs` 的 fake；无 `dingtalk-stream` import |

## 3. Blocking issues

**无。** 未发现会导致合同违反、数据泄漏、顺序错乱、永久挂起或测试不可离线运行的 blocking
缺陷。97/97 测试通过；关键路径与设计一致。

## 4. Non-blocking issues

### N1. `stream.mjs` 的 `waitForStreamOpen` 未被生产代码使用，且与 runtime 实现重复

- 位置：`src/stream.mjs:119-140`；`src/runtime.mjs:313-327` 另有一份 `waitForOpen`。
- 行为：runtime 只 import `abortableSleep/classifyConnectError/streamIsOpen`（`runtime.mjs:10`），
  `waitForStreamOpen` 只在 `tests/stream.test.mjs` 使用；两份轮询逻辑可能随维护分叉。
- 期望：二选一——runtime 复用 `stream.waitForStreamOpen`，或删除 `stream.mjs` 的导出与测试；
  保留一份实现。非阻塞，但建议在合并前清理。

### N2. `config.readCredential` 的 `envName` 返回值未被使用

- 位置：`src/config.mjs:24-31`。
- 行为：`readCredential` 返回 `{ envName, value }`，调用方只取 `.value`；`envName` 已是 dead
  field。错误信息本身已包含 env 名。
- 期望：返回字符串，或删除未使用字段。非阻塞清理。

### N3. `DingtalkApiError` 的 `cause` 可能携带请求上下文，错误净化测试未覆盖 token 网络错误

- 位置：`src/api.mjs:125, 149`（网络/响应错误带 `cause`）；`src/stream.mjs:24`
  （SDK 加载错误带 `cause`）。
- 行为：runtime 只记录 `code`（`runtime.mjs:530, 452`），当前没有观察到 secret 泄漏；
  但 `cause` 是公开属性，任何调用方/日志器若 `inspect(error)` 或序列化 cause，可能看到
  fetch/axios 请求上下文。测试 `tests/api.test.mjs:194-210` 只覆盖 HTTP 400/500 错误对象。
- 期望：对 token 请求不要挂原始 cause（或只挂安全 code）；补 `util.inspect(error)` /
  `JSON.stringify(error)` 对 `NETWORK_ERROR`、`TIMEOUT`、`INVALID_RESPONSE` 和 start
  包装错误的断言。非阻塞安全加固。

### N4. 超时配置没有上界，超过 `setTimeout` 上限会立即触发

- 位置：`src/config.mjs:99-100` 只校验正整数；`src/runtime.mjs:585-591`、
  `src/runtime.mjs:62-67`/`76-84` 使用 `setTimeout`。
- 行为：`sendTimeoutMs` / `connectTimeoutMs` 若配置为 `> 2_147_483_647`，Node 的
  `setTimeout` 会溢出并按 1ms 处理，导致 send/connect 立即超时。普通配置不会触发。
- 期望：配置上限（如 24h）或文档化；补一个边界测试。非阻塞。

### N5. 测试盲区（建议补，不影响当前 97/97）

- `runtime-send`：**部分分段失败**（第一段成功、第二段抛错 → 整条 false、后续段不再发）；
  现有 API failure 测试只覆盖单段失败。
- `runtime-lifecycle`：`connect()` **resolve 但 socket 永不 open** 后的 `waitForOpen`
  超时清理/重试；目前测试覆盖的是 `connect()` promise 迟到 resolve，不是“已 resolve、
  open 不到”。
- `runtime-lifecycle`：`connectPending` 在**慢 connect**期间阻止第二个 `connect()` 的显式断言。
- `runtime`：`seen` LRU 1000 淘汰（第 1001 条同 msgId 可再次处理）。
- `runtime-lifecycle`：`stop` 发生在 `startRuntime` 等待 `streamFactory` 期间；`index`
  的 start 成功路径（当前只能通过 runtime 测）。
- `api`：`apiBaseUrl` / sessionWebhook 的显式 `:443`；`{ code: '0' }` 字符串成功；
  `normalizeSessionWebhook` 保留 query 的显式断言。
- `config`：`allowedUsers` 数值边界、超时上界；`apiBaseUrl` 大写/尾点域。
- 建议保留 `tests/helpers.mjs:69-77` 的 `unhandledRejection` 守卫，并确保测试结束移除。
  非阻塞。

### N6. 文档与实现的几处小差异

- `docs/README.md:3` 写“4000 字符分段”，`:118` 和 `protocol.md:215` 写“4000 UTF-16 单元”；
  建议统一为 UTF-16 单元，避免用户误解字节/字符限制。
- `docs/README.md:145` 写半注册态“需要看日志/真机确认”，但代码没有专门记录
  `registered=false` 的日志（`runtime.mjs:341-348` 只记录 `stream connected`）；建议
  在 `stream connected` 时附带 `registered` 状态（布尔值安全）或改文档。
- `docs/protocol.md:244` 写 `providerCode` “安全整数”，`src/api.mjs:25-30` 实际接受任意
  有限 number（包括负数/浮点）；建议代码限制为安全整数，或文档改为“有限 number 的字符串”。
- `docs/README.md:121` 写 token/网络/HTTP/业务拒绝/超时都返回 false；代码一致。
  这些均为文档精度问题，不影响行为。

### N7. `normalizeRepliedContent` 对“合法 JSON 对象但没有已知文本字段”会丢引用

- 位置：`src/inbound.mjs:28-41`、`69-84`。
- 行为：如果被引用正文本身是字面量 `{"foo":"bar"}`，`JSON.parse` 成功且得到对象，但没有
  `text`/`richText`/`summary`/`title`，引用块会被省略；如果直接按普通字符串处理，本可以
  显示原文。
- 期望：解析成功但没有任何已知字段时，回退到原始字符串（或只对 `{`/`[` 解析且字段命中才
  用对象）。极端场景，非阻塞；与 design-review N8 一致。

### N8. `connected=true, registered=false` 不门禁，且没有可观察日志

- 位置：`src/stream.mjs:72-76`（只认 connected）；`src/runtime.mjs:341-348`。
- 行为：socket open 但服务端未 REGISTERED 时，runtime 认为已连接，不会重连；若服务端迟迟
  不发 REGISTERED，可能收不到回调。参考实现也不门禁，测试
  `tests/runtime-lifecycle.test.mjs:110-123` 明确锁定该行为。
- 期望：README/protocol 已记录；建议 `stream connected` 日志附 `registered` 布尔值，
  真实环境可诊断。非阻塞。

### N9. SDK `connect()` 永久悬挂时重试会暂停（已文档化的边界）

- 位置：`src/runtime.mjs:270-311, 333-339`。
- 行为：`connectPending` 保持到 SDK `connect()` 真正 settle；悬挂期间 loop 只做周期检查，
  不发起下一次 connect。`stop` 仍能 abort 并返回（测试
  `tests/runtime-lifecycle.test.mjs:178-196`）。
- 期望：代码与 `docs/README.md:128-130`、`docs/protocol.md:234-235` 一致；这是 SDK
  不可取消的已知限制，不是实现缺陷。若要更强恢复，需要超时后重建 client（设计评审 N1 已记录）。

### N10. 根文件集成项尚未完成（按分工由 lead 做）

- 现状：`package.json` 无 `"dingtalk-stream": "2.1.4"`；`src/backends.mjs` 的 `BACKENDS`
  无 `dingtalk`。`git status` 显示只有 `backends/*` 未跟踪，后端实现未改根文件（符合约束）。
- 影响：当前代码不能通过 `loadBackend('dingtalk')` 被选中，`npm install` 后也需依赖；这是
  合并/发布前必须完成的集成项。
- 期望：lead 按 design 9 增加 dependency 和 `BACKENDS` 行；根 README/docs README 补齐。
  不属于 backend 代码 blocking。

### N11. 认证 401/403 停止重试（设计与合同 §2 的已知取舍）

- 位置：`src/runtime.mjs:376-378`；`docs/README.md:127`、`docs/protocol.md:231`。
- 行为：认证错误记 error 后 break，不再重试；修 env 后重启。实现与文档一致，但与合同 §2
  “认证失败重试”的字面要求有张力（design-review N2）。
- 期望：lead 确认取舍；若希望更宽容，可有限次重试（如 3 次）后再停。非阻塞。

## 5. 安全与错误处理核对

- `clientSecret` 只从 env 读取（`config.mjs:67-80`），不写日志/磁盘；错误只含变量名
  （`tests/config.test.mjs:55-70`）。
- sessionWebhook URL 校验（HTTPS、`dingtalk.com`/子域、443、无凭据）在
  `api.mjs:57-74`；`redirect:'error'` 在 `api.mjs:119`；完整 URL 不进日志。
- access token 只在内存缓存（`api.mjs:196-215`），401/403 清缓存（`api.mjs:244-247`）；
  token/secret/webhook query 不出现在序列化错误测试中（`tests/api.test.mjs:194-210`）。
- SDK `debug:false`（`stream.mjs:53-59`）；SDK 原始 `connect` 错误经
  `classifyConnectError` 只取 code/status/auth（`stream.mjs:82-97`）。
- 入站/出站日志只记录 `conversationType`、错误 code 等；不打印正文/完整 sender
  （`runtime.mjs:232, 530, 587`）。
- 残留：N3 的 `cause` 关联对象、N11 认证策略；均非当前可复现泄漏/合同硬故障。

## 6. 死代码、过度设计与风格

- 整体架构与设计一致：7 个文件、单层 `while + 退避`、无 state/持久化/supervisor/主动 API；
  没有过度分层。
- `runtime.mjs` 598 行偏长，但主要是队列/连接循环/入站状态机，职责仍集中；没有为了抽象而
  拆出 state/quote/supervisor。
- 明确的小问题：
  - `stream.mjs` `waitForStreamOpen` 未被生产代码使用（N1）；
  - `config.readCredential` 的 `envName` 死字段（N2）；
  - `runtime` 中 `topic` 只在注册时使用，可保留；`DEFAULT_*` 常量使用正常；
  - `api.mjs` `DingtalkApiError` 的 `cause`（N3）。
- 代码风格与 telegram/feishu 基准一致：模块纯函数、可注入、日志前缀、错误分类、注释清晰。

## 7. 测试覆盖评价

覆盖充分：config/inbound/segment/api/stream/runtime/index 全覆盖；97/97 通过；关键合同项
（三导出、start 不阻塞、stop 取消、send FIFO/并发、分段连续、ACK 顺序、引用 JSON、白名单、
去重、输出点、token/webhook、超时）都有对应测试。

主要盲区见 N5：部分分段失败、`waitForOpen` 超时且 connect 已 resolve、`connectPending`
并发阻止、LRU 淘汰、`stop` 在 start 期间、显式 443 等。均为补充测试，不影响当前通过。

## 8. 结论

**APPROVED**。实现与最终 design/design-review 基本一致，合同关键行为完整，安全边界
（env 凭据、URL 白名单、token/webhook 不泄漏、日志安全）到位；`node --check` 与
`node --test` 均通过（97/97）。

无 blocking。合并前需要：

1. lead 完成根文件集成（N10）：`package.json` 依赖 + `src/backends.mjs` 注册 + 根文档；
2. 建议顺手清理 N1/N2，补 N3/N4/N5 的测试与文档精度；
3. 对 N6/N7/N8/N9/N11 做文档/取舍确认即可。

代码可以进入集成与真机联调阶段；真机验证矩阵见 `docs/README.md` 第 165-183 行。
