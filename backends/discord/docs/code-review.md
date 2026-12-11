# Discord backend 代码评审（code-review）

> 评审对象：`backends/discord/src/*.mjs`、`backends/discord/tests/*.test.mjs`
> 及 `docs/README.md`、`docs/protocol.md`。
> 基准：`/tmp/imi-backend-brief.md`、`docs/design/backend-contract.md`、
> `backends/telegram`、`backends/discord/docs/design.md` 与
> `design-review.md`。
> 评审方式：实际运行语法检查与测试；逐文件阅读；只评审，不改代码/设计/测试。
> 环境：Node `v24.22.2`，仓库无 `node_modules` 依赖安装。

## 结论：**APPROVED**

后端代码本身没有发现阻塞性缺陷；合同三导出、start 不联网、READY 取 botId、
stop 竞态、send FIFO/并发/1900 分段/429/deadline、入站过滤/引用/白名单/去重、
token 不泄漏等关键行为均与设计和合同一致，**93/93 测试通过**（含
2026-12-09 `config` 显式 null 安全补丁复核，见 §1.3）。

阻断性事项：**无（代码层面）**。lead 集成已完成：`src/backends.mjs` 已有
`discord` 注册，根 README / docs README 已更新（见 §2.9）。

仍有若干非阻断项需要后续处理：

1. **`docs/protocol.md` 的 `channel_type` 描述与代码不一致**：protocol 第 146 行
   说“缺失时丢弃”，代码/README/design 都按“缺失 = DM”处理（N2）。
2. **`docs/design.md` 有少量测试清单/stop/null 描述滞后**（N3）。
3. **少量测试盲区**（N4）和 **timeout 上限 / 其他维护项**（N2-N9）。

---

## 1. 实际运行结果

### 1.1 语法检查

```sh
node --check backends/discord/src/*.mjs
```

结果：**7/7 OK**，无语法错误：

```text
OK backends/discord/src/api.mjs
OK backends/discord/src/config.mjs
OK backends/discord/src/gateway.mjs
OK backends/discord/src/inbound.mjs
OK backends/discord/src/index.mjs
OK backends/discord/src/runtime.mjs
OK backends/discord/src/segment.mjs
```

### 1.2 测试

```sh
node --test backends/discord/tests/*.test.mjs
```

结果：**93/93 通过，0 失败，0 cancelled/skipped/todo**，耗时约 177ms。

```text
ℹ tests 93
ℹ suites 0
ℹ pass 93
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 176.5018
```

测试文件共 10 个：`api/config/gateway/inbound/index/index-race/runtime-inbound/
runtime-lifecycle/runtime-send/segment`，另有 `helpers.mjs` 辅助；其中
`config.test.mjs` 由补丁前的 9 个用例增至 **10 个**。
测试全部使用 fake `fetch`/`WebSocket`/scheduler/clock 和注入的 `sendInput`，
未访问 Discord，未安装/import 平台 SDK，未绑定全局 core port。

### 1.3 安全补丁复核：显式 null 配置

补丁在 `backends/discord/src/config.mjs` 增加 `valueOrDefault(raw, key, fallback)`：只有
**属性不存在/为 undefined** 才使用默认值；显式 `null` 会进入各字段校验并报错，
不再被 `?? []`/`?? default` 静默当成默认值。

已核对：

- `config.mjs:19-23` `valueOrDefault`；`allowedUsers` 在 `:44-48` 非数组直接
  `invalid('allowedUsers', ...)`，`null`/字符串/数字都拒绝；其他键：
  `botTokenEnv`、`outboundQuote`、`sendTimeoutMs`、`connectTimeoutMs`、
  `gatewayUrl`、`apiBaseUrl` 的显式 null 也都走各自校验并报错。
- `tests/config.test.mjs:60-89` 覆盖 `allowedUsers: null`/非数组，以及
  “每个 backend 键显式 null 被拒绝”的 7 键表驱动用例；原有缺省值、冻结、
  token、URL、timeout 用例仍通过。
- `docs/README.md:87-92` 已写明 `allowedUsers:`（YAML null）会报配置错误，
  不会当成“不限制”，不限制应写 `allowedUsers: []`。
- 实测 `node --test backends/discord/tests/*.test.mjs`：**93/93**，无回归。
  该补丁只改 `config.mjs`/`config.test.mjs`/README，未触碰运行时代码。

结论：**安全修复正确，未发现回归。**

### 1.4 边界检查

- `backends/discord/src/*.mjs` 只有 `index.mjs` 相对 import
  `../../../src/port.mjs`；没有 DSH/cordis/平台 SDK import。
- **实现子 agent 未改根文件**；lead 已按共同说明硬约束 11 完成根集成：
  `src/backends.mjs:15` 注册 `discord`，根 `README.md` / `docs/README.md`
  已增加 backend 列表与 Discord 文档链接，`package.json` 增加 `discord`
  keyword；Discord 本身无新增依赖（`package.json` 的 wecom/dingtalk SDK
  依赖是其他 backend 的 lead 集成，与 discord 无关）。
- 现在 `backend: discord` 可以被 `src/backends.mjs` 加载；根 foundation
  测试在本机因 QQ SDK 未安装（`node_modules` 缺失）无法整组通过，
  与 Discord 无关，不作为 discord 验收项。

---

## 2. 逐项检查

### 2.1 三个导出 / 零 DSH import

| 检查 | 结论 | 证据 |
|---|---|---|
| `index.mjs` 只导出合同三函数 | 通过 | `index.mjs:16,60,71` 仅 `imi_backend_start/stop/send`；测试 `Object.keys` 断言。 |
| `index.mjs` 只相对 import port | 通过 | `index.mjs:6` 是唯一的跨目录 import，指向 `../../../src/port.mjs`。 |
| 无 DSH/cordis/SDK import | 通过 | 全 src grep 仅有相对 import；`node --check`/测试通过。 |
| 其他模块 export 仅内部/测试 | 通过 | `config/api/gateway/inbound/runtime/segment` 的导出均供 `index` 或测试使用；没有额外合同函数。 |

### 2.2 start 不联网 / READY 取 botId

| 检查 | 结论 | 证据 |
|---|---|---|
| logger 首检 | 通过 | `index.mjs:17-18`，错误文案精确。 |
| start 无 `/users/@me`/身份网络调用 | 通过 | `index.mjs:24-58` 只做配置、全局对象检查、构造 api/gateway/runtime、`await next.start()`；`runtime.start`（`runtime.mjs:322-336`）只注册 handler、`gateway.start()`、标记 started，不调用 API。 |
| 网络错误不阻塞 apply | 通过 | `gateway.start()`（`gateway.mjs:395-402`）只创建 WebSocket 并立即返回；连接/READY/重连在后台。`runtime-lifecycle` 测试断言 start 不调 API。 |
| botId 来自 READY | 通过 | `gateway.mjs:249-265` 从 `READY.d.user` 取 id/username 并调 ready handler；`runtime.mjs:261-272` 保存 botId；`runtime.mjs:274-282` botId 未就绪时防御丢弃。 |
| READY 前没有 mention 判定 | 通过 | `runtime.handleMessageCreate` 先检查 botId；`inbound.normalizeInbound:89-90` 也拒绝 botId 空。`runtime-lifecycle` 覆盖。 |
| start 不等待 READY | 通过 | `gateway.start` 立即 resolve；`runtime.start` 不 await READY。 |

### 2.3 stop / 竞态

| 检查 | 结论 | 证据 |
|---|---|---|
| stop 幂等 | 通过 | `index.mjs:60-69` 空 runtime 直接返回；`runtime.mjs:302-319` stopped 后直接返回；测试覆盖。 |
| stop 先置空 runtime / send 立即 false | 通过 | `index.mjs:63-68` 先解引用再停；`runtime.send` 检查 stopped/started。 |
| stop 关闭 Gateway | 通过 | `runtime.mjs:307-311` 调 `gateway.stop`；`gateway.mjs:404-414` 清心跳/重连、close(1000)。 |
| stop 清空发送队列、未完成 send false | 通过 | `runtime.mjs:313-318` abort current、settle false、`queue.splice(0)`；`settleItem` 清 timer；测试。 |
| stop 返回后不再调用 core | 通过 | 入站同步，`handleMessageCreate:275` 检查 stopped；无异步补拉/Thread；测试 stop 后入站不调 core。 |
| start-after-stop | 通过 | `index.mjs:20,55`；`runtime.mjs:324`；`index.test` 覆盖。 |
| stop-during-start | 通过 | `index.mjs:60-69` 处理 starting 时 current null；start 的 `post-await` 检查（`index.mjs:50`）和 runtime 的 stop 检查（`runtime.mjs:331`）；`index-race.test` 覆盖。 |
| concurrent start | 通过 | `index.mjs:19`、`runtime.mjs:323`；`runtime-lifecycle` 覆盖。 |

### 2.4 send FIFO / 并发 / 1900 / 429 / deadline / false

| 检查 | 结论 | 证据 |
|---|---|---|
| `send` 返回 `Promise<boolean>` | 通过 | `index.mjs:71-79` async，异常转 false；`runtime.mjs:341-376` 所有路径 resolve。 |
| 无 output/未 start/已 stop/空文本 false | 通过 | `runtime.mjs:342-343`；测试。 |
| 入队顺序 = 调用顺序 | 通过 | `runtime.mjs:369-370` 同步 push 后 pump；测试并发顺序。 |
| 单消费者、分片连续 | 通过 | `runtime.mjs:229-259` pump + `pumping` + finally 补泵；`deliver:210-227` 一次发完 chunks。测试覆盖补泵/交错。 |
| settled 跳过 | 通过 | `runtime.mjs:233`；deadline 到点的 item 被跳过；测试。 |
| 1900 无损分段 | 通过 | `segment.mjs:20-55` 复用 Telegram 算法；测试 `join('')===原文`、每段 <=1900、代理对/CRLF/footer。 |
| `allowed_mentions` | 通过 | `api.mjs:235-245` 每分片带 `{parse:[], replied_user:false}`；`api.test` 断言 body。 |
| outboundQuote | 通过 | `runtime.mjs:219-223` 仅首 chunk 带 `replyToMessageId`；`api.mjs:238-244` 生成 `message_reference`；测试 none/last-input。 |
| 429 每分片一次重试 | 通过 | `runtime.mjs:194-205` attempts >1 抛；测试第一次/第二次 429。 |
| 429 等待与 deadline | 通过 | `runtime.mjs:197-205` rawWait 先查 left，再截 10s，sleep 可 abort；测试超 deadline 不重试。 |
| 请求 timeout | 通过 | `runtime.mjs:176-178` `min(connectTimeoutMs, remaining)`；`api.mjs:150-159` 可注入 timer/abort。 |
| deadline 到点 false | 通过 | `runtime.mjs:361-368` timer abort + settle false；测试。 |
| stop 中断当前 send | 通过 | `runtime.mjs:313-315`；测试。 |
| 失败不抛给 core | 通过 | `index.mjs:74-78` catch；`runtime.pumpLoop` catch；测试 401/403/404/5xx/网络 false。 |
| 部分送达 | 通过 | `deliver` 逐 chunk，后续失败整条 false；已发不重发；设计与测试。 |

### 2.5 入站 DM / mention / 引用 / 白名单 / 去重

| 检查 | 结论 | 证据 |
|---|---|---|
| DM 无 `guild_id` 接收 | 通过 | `inbound.mjs:95-101`；`channel_type===3`/非1 丢弃；缺失按 DM。测试。 |
| guild 仅真实 mention | 通过 | `inbound.mjs:102-105` 只认 `mentions` 含 bot；手写 `<@id>`、仅回复不 @ 不算；测试。 |
| bot/self/webhook/系统 type | 通过 | `inbound.mjs:86-93`；只接受 type 0/19；测试。 |
| @bot 剔除 | 通过 | `inbound.mjs:22-29` 删除 `<@id>`/`<@!id>`；DM 不删；其他 mention 保留；测试。 |
| 空正文/纯附件 | 通过 | `inbound.mjs:112-114`；只读 content；测试。 |
| 引用拼装 | 通过 | `inbound.mjs:32-71,116`；每行 `> `、空行 `> `、CRLF、末尾空行、1000 截断、跨频道省略、不递归/不 REST 补拉；测试。 |
| 引用里的 @bot 不剔除 | 通过 | 引用只经 `buildQuote`，不调 strip；测试。 |
| allowedUsers | 通过 | `inbound.mjs:107-110` 按 author id；config 拒绝 number；测试。 |
| 去重 | 通过 | `runtime.mjs:284-287` message id + `seen`（1000）LRU；测试重复 id。 |
| 输出点先于 core | 通过 | `runtime.mjs:292-299`；测试 core 内同步 send。 |
| 一次气泡一次 core | 通过 | 单个 `inbound.text` 一次 `sendInput`；测试。 |
| botId 未就绪防御 | 通过 | `runtime.mjs:276-281`、`inbound.mjs:89-90`；测试。 |

### 2.6 Gateway 状态机与协议

| 检查 | 结论 | 证据 |
|---|---|---|
| intents 37377 | 通过 | `gateway.mjs:7`；`gateway.test` 断言。 |
| HELLO/IDENTIFY/RESUME | 通过 | `gateway.mjs:287-349`；测试 intents/RESUME payload。 |
| READY/RESUMED | 通过 | `gateway.mjs:249-271`；测试 ready handler、RESUMED 不重复调用。 |
| session/seq/op9/close code | 通过 | `gateway.mjs:11-12,138-142,199-229,343-347` 逻辑；测试 4007/4009、4004/4013/4014、op9 true/false。 |
| 心跳 jitter/ACK/zombie | 通过 | `gateway.mjs:153-183`；测试 jitter、ACK、op1、zombie close。 |
| 重连退避 | 通过 | `gateway.mjs:185-197`；测试首档 1s、只一个 timer。 |
| 旧 socket 事件隔离 | 通过 | `generation` 检查 `gateway.mjs:287-288,351-354,378-386`；测试 stop/op7。 |
| malformed JSON/非对象帧 | 通过 | `gateway.mjs:287-304`；测试后续帧仍工作。 |
| 关闭/致命处理 | 通过 | `gateway.mjs:199-229`；测试。 |
| handler 异常不崩 socket | 代码通过（测试盲区） | `gateway.mjs:237-247,274-284` 捕获；但设计清单声称的 handler throw 用例在 `gateway.test` 中未实际出现（N4）。 |

### 2.7 安全 / token

| 检查 | 结论 | 证据 |
|---|---|---|
| token 只从 env | 通过 | `config.mjs:25-42`；root env；不写配置/磁盘。 |
| token 不泄漏到错误/日志 | 通过 | `api.mjs` 错误不含 token/body；`runtime.logSendFailure` 只记 code/status；`gateway` 4004 只记提示；测试断言 config/api/send/gateway 日志不含 TOKEN。 |
| Authorization 格式 | 通过 | `api.mjs:166-171` `Bot <token>`；测试。 |
| redirect/UA/Content-Type | 通过 | `api.mjs:164-175`；测试。 |
| allowed_mentions 默认安全 | 通过 | `api.mjs:235-245`；测试。 |
| allowedUsers 唯一访问控制 | 通过 | `inbound.mjs:107-110`；`config.mjs:44-64` 拒绝 number/null/非数组；README 写明。 |
| 显式 null 配置 | **通过（安全补丁）** | `config.mjs:19-23` `valueOrDefault` 只对 undefined 用默认；7 个 backend 键显式 null 都报错；`config.test:60-89` 覆盖；README:87-92 写明 `allowedUsers: null` 不等于不限制。 |
| 自定义 URL 的 token 外发面 | 已文档化 | `README.md:56-61`、`design.md:158-161`；配置是可信输入。 |
| 不 console、不写盘 | 通过 | src 无 console；无 fs/state。 |
| token 形态/长度/控制字符 | 通过 | `config.mjs:38`、`api.mjs:131-137`、`gateway.mjs:79-83`。C1 控制字符未显式拒绝，但无 CR/LF，非阻断（N9）。 |

### 2.8 文档与代码一致性

| 文档 | 结论 | 说明 |
|---|---|---|
| `docs/README.md` | 基本一致 | start 不联网/READY、配置、DM/mention、引用 1000、1900、429、stop、权限、限制与代码一致；补丁后新增 `allowedUsers: null` 报错说明（87-92）。 |
| `docs/protocol.md` | **有一处不一致** | 第 146 行过滤顺序写“`channel_type` 非 1/缺失时丢弃”，代码 `inbound.mjs:97-101` 和 README/design 都是“缺失 = DM、3/其他非 1 丢弃”。应修正为“缺失或 1 = DM；3/其他非 1 丢弃”。（N2） |
| `docs/design.md` | 少量滞后 | 测试文件清单（198-208）缺 `index-race.test.mjs`；§9.2 的 `index.test` 说明（903）仍说成功 start 未加/由 runtime 覆盖，实际 `index.test` 有成功 start、`index-race` 覆盖 stop-during-start；§9.2 gateway 清单声称 handler throw 测试，实际未写；§4.3 stop 第 3 步仍用 `runtime.stop()` 字面描述，代码用 current 先取再置空；配置表（83-92）未写“显式 null 报错”的新语义。（N3） |
| `docs/design-review.md` | 历史结论 | N15 的 stop-during-start null 风险已在代码 `index.mjs:64-68` 通过 `const current` + 条件 stop 修掉；N11 见 N6。 |

### 2.9 根文件 / 集成

| 检查 | 结论 | 说明 |
|---|---|---|
| 实现是否改根文件 | 通过 | 实现子 agent 未改根文件；补丁只改 `backends/discord/src/config.mjs`、测试和 README。 |
| lead 根注册 | **已完成** | `src/backends.mjs:15` 已加 `discord: new URL('../backends/discord/src/index.mjs', import.meta.url)`；`loadBackend('discord')` 可加载。 |
| 根 README/docs README | **已完成** | 根 README、docs README 的 backend 列表/示例/文档链接已加入 Discord（lead 集成）。 |
| package 依赖/files/test glob | 通过 | Discord **无新增依赖**；`package.json` 新增的 `@wecom/aibot-node-sdk`/`dingtalk-stream` 属于其他 backend 的 lead 集成；`files` 的 `backends/*/src` 已覆盖；`npm test` 的 `backends/*/tests/*.test.mjs` 已覆盖。 |
| Node 版本 | 通过 | engines >=22；README 建议 >=22.4；本机 24.22.2。 |
| Developer Portal/权限 | 文档通过 | README/protocol 写明 MESSAGE_CONTENT、68608、Thread 权限、intents 37377。 |

### 2.10 死代码 / 过度设计 / 测试盲区

- **死代码/未使用测试辅助**：`tests/helpers.mjs:248 startRuntime`、`:254 waitFor`
  未被任何测试引用；`createFakeApi` 的 `createError` 参数未被使用。
  生产代码未发现明显死代码；`gateway.reconnectDelaysMs` 是测试 seam，
  index 不暴露，属可接受的小注入点。
- **过度设计**：没有。7 个源文件与 Telegram 分层一致；没有状态持久化、
  SDK、Thread/编辑/附件、重试框架、owner 策略；429 一次重试、退避、
  Resume 都是协议/合同最低要求。
- **测试盲区**（非阻断，见 N4）：gateway handler throw、READY 缺 id 的
  gateway 解析、invalid heartbeat interval、error 事件/1000 close；
  runtime stop 期间的 429 sleep/defaultSleep abort；api 非 2xx invalid JSON；
  config timeout 上限；index 缺全局 fetch/WebSocket。多数由代码路径和现有
  间接测试覆盖，属补强用例而非已知 bug。

---

## 3. Blocking

**无代码 blocking；lead 集成已完成。**

- `src/backends.mjs:15` 已注册 `discord`。
- 根 `README.md`、`docs/README.md` 的 backend 列表/示例/文档链接已更新。
- `package.json` 增加 `discord` keyword；Discord 本身无新增依赖。
- 补丁后的 `config` 显式 null 安全修复已通过 93/93 测试，无回归。

---

## 4. Non-blocking

### 已解决（补丁后）

- **安全补丁（config 显式 null）**：`valueOrDefault` 只对 undefined 用默认；
  `allowedUsers: null`/非数组、其余 6 个 backend 键显式 null 均在配置期报错；
  `config.test` 10 用例 + 全量 93 测试通过。**已闭环。**
- **lead 集成**：`src/backends.mjs` 注册、根 README/docs、package keyword
  已完成（上文 §2.9）；上一版 N1 关闭。

### N2. `docs/protocol.md` 的 `channel_type` 过滤描述与代码相反

- **文件/行为**：`docs/protocol.md:146` 写“否则 DM（`channel_type` 非 1/缺失时
  丢弃）”；代码 `inbound.mjs:97-101` 在缺失时按 DM 接收，仅非 1 丢弃；
  README/design 也按“缺失 = DM”。
- **期望**：改为“否则 DM（`channel_type` 缺失或 1 = DM；3/其他非 1 丢弃）”。
- **影响**：用户可能误以为缺少 channel_type 的 DM 会被丢弃；非代码 bug。

### N3. `docs/design.md` 测试清单/stop/null 描述滞后

- **文件/行为**：
  - `design.md:198-208` 测试文件清单缺 `index-race.test.mjs`。
  - `design.md:903` 说 `index.test` 成功 start 未加、start-after-stop 由
    runtime 覆盖；实际 `index.test:64-90` 有成功 start，
    `index-race.test.mjs` 覆盖 stop-during-start。
  - `design.md:899` 宣称 gateway 测了 “handler 抛错不破坏 socket”，
    实际 `gateway.test.mjs` 没有该用例。
  - `design.md:342-360` §4.3 第 3 步仍按 `runtime.stop()` 字面描述；
    代码 `index.mjs:64-68` 先取 `current` 再置空，并条件 stop。
  - `design.md:83-92` 配置表尚未写明“显式 null 报错”的新语义；
    README 只对 `allowedUsers` 写了 null 说明，其他 6 个键的行为未在用户文档
    展开（代码和 `config.test` 已覆盖全部 7 键）。
- **期望**：更新 design 的测试清单、stop/null 描述；不需要改代码。
- **影响**：文档与实现有轻微漂移，不影响行为。

### N4. 测试盲区

- **文件/行为**：
  - `gateway.test.mjs` 未直接测试 READY 缺 `d.user.id` 的 gateway 解析
    （runtime 的 `handleReady` 有测试，但 gateway 自己的分支没有）；
  - 未测 invalid heartbeat interval、socket `error` 事件、server close 1000；
  - 未测 `handleDispatch`/`callReady` 中 handler 抛错（设计清单声称有）；
  - `runtime` 未测 stop 期间 429 `sleep` 的 abort（默认 sleep 代码正确）；
  - `api` 未测非 2xx 且 JSON 解析失败、timeout 后 fetch 仍 resolve 的边界；
  - `config` 未测 timeout 上限（N6）。
- **期望**：补 3-5 个针对性 fake 用例；不要求联网。
- **影响**：现有 93 测试覆盖主路径充分；这些是异常/边界补强。补丁新增的
  config 显式 null 用例已覆盖该安全边界；其余 gateway/runtime/API 边界仍可补强。

### N5. 测试辅助死代码

- **文件/行为**：`tests/helpers.mjs:248 startRuntime`、`:254 waitFor`
  未被测试引用；`createFakeApi` 的 `createError` 参数未用。
- **期望**：删除或使用；纯测试维护性，不影响生产。

### N6. `sendTimeoutMs`/`connectTimeoutMs` 仍无上限（承接设计评审 N11）

- **文件/行为**：`config.mjs:66-72` 只校验 positive integer；
  `runtime.mjs:362`、`api.mjs:153` 将值交给 `setTimeout`。大于 2^31-1 的
  配置会被 Node 截断/警告，导致请求/发送立即超时或行为不可预期。
- **期望**：在 `parseBackendConfig` 加合理上限（如 1_000..600_000ms），
  或 README 写明范围并加测试。非阻断。
- **影响**：只影响异常配置；默认 30s/15s 正常。

### N7. 4004 日志文案与 protocol 措辞略有差异

- **文件/行为**：`docs/protocol.md:111` 写“记录 token rejected”；
  代码 `gateway.mjs:202-203` 记录的是
  `gateway authentication failed (4004); check the bot token`。
- **期望**：对齐文档或代码；两者都不含 token，无安全影响。非阻断。

### N8. `runtime.defaultSleep` 不使用注入的 `setTimeout`

- **文件/行为**：`runtime.mjs:35-51` 的 `defaultSleep` 直接使用全局
  `setTimeout/clearTimeout`，而 `createRuntime` 注入了 `setTimeout` 供
  deadline 使用；429 等待在测试中需额外注入 `sleep`，否则会用真实 timer。
- **期望**：可选地把 `defaultSleep` 改为接收 runtime 的 timer 注入，
  统一测试时钟；不影响生产。非阻断。

### N9. token 校验未显式拒绝 C1 控制字符

- **文件/行为**：`config.mjs:38`、`api.mjs:135`、`gateway.mjs:82` 拒绝
  `\s` 与 `\u0000-\u001f\u007f`，但未拒绝 `\u0080-\u009f`。
- **影响**：无 CR/LF，不能直接 header 注入；Node fetch 可能拒绝非法 header
  并表现为 NETWORK 错误。可选收紧；非阻断。

---

## 5. 验收清单

- [x] `node --check backends/discord/src/*.mjs` 全部通过。
- [x] `node --test backends/discord/tests/*.test.mjs` 93/93 通过、0 失败。
- [x] **安全补丁**：`config` 显式 null 拒绝；`allowedUsers: null`/非数组报错；
      7 个 backend 键 null 表驱动测试通过；无回归。
- [x] `index.mjs` 只导出三个合同函数；只相对 import port；无 DSH/SDK。
- [x] start 无网络身份调用；botId 来自 READY；stop-during-start 处理。
- [x] send 单消费者 FIFO、并发保序、1900 分段、429 一次重试、deadline false。
- [x] 入站 DM/guild mention/引用/白名单/去重/过滤；输出点先于 core。
- [x] token 不泄漏到日志/错误；allowed_mentions 固定；redirect error。
- [x] 实现子 agent 未改根文件；lead 已完成根注册/README/docs 集成；
      Discord 无新增依赖（`package.json` 的 wecom/dingtalk SDK 属其他 backend）。
- [ ] 文档小修：protocol `channel_type`、design 测试清单/stop/null 描述（N2/N3）。

## 6. 摘要

**APPROVED**。代码层面无 blocking；补丁后测试 **93/93** 全绿、语法检查
7/7 通过；`config` 显式 null 安全修复正确且无回归；lead 根注册和
README/docs 集成已完成。合同关键项全部闭环。仍建议修正 protocol 的
`channel_type` 描述、design 的测试清单/stop/null 滞后，并补齐少量
gateway/runtime 边界测试、处理 timeout 上限（N2-N9）；均非阻断。
本文只评审，未修改代码/设计/测试。
