# fake-tui 梳理

> 其它 backend 在这个位置放平台调研；fake-tui 没有外部平台，本文改为对现有实现的梳理，作为重写设计的依据。
> 新方案见 [设计文档](../design/fake-tui.md)。重写前的线协议文档 `protocol.md` 已被设计文档 §3 取代并删除；
> 下文写作时引用的 `protocol.md:行号` 指的是那份已删除的旧文档。
> 依据：[backend 合同](../../../../docs/design/backend-contract.md)、[backends/README.md](../../../README.md)。
> 文中「文件:行号」指重写前的 `.mjs` 源码（`backends/fake-tui/` 下）。

## 1. 定位

fake-tui 由三部分组成，共用一个线协议模块：

| 部分 | 目录 | 作用 |
|---|---|---|
| backend 本体 | `src/` | 连接本机的假聊天服务器，收发消息；是插件的默认 backend |
| 假聊天服务器 | `app/chat-server/` | 本机 TCP 服务，模拟一个有账号、群、私聊、引用回复的聊天平台 |
| 终端聊天客户端 | `app/chat-tui/` | 全屏 TUI，用户用它扮演普通用户与 bot 聊天 |

没有真实 IM 账号时，用这三件东西联调整个系统：服务器和客户端模拟「平台 + 用户」，
backend 与 dsh 核心的代码路径和真实平台完全一样。

与仓库其余部分的关系：

- 核心的加载表把短名 `fake-tui` 映射到 `backends/fake-tui/src/index.js`（`src/backends.ts:31`）。
  现在目录里只有 `index.mjs`，还没有 TypeScript 版本。
- 默认配置就是 fake-tui：`cordis.patch.yml:29-34` 与 `scripts/setup-profile.mjs` 生成的 profile 模板
  （`backend: fake-tui`、`server: 127.0.0.1:7474`、`usernameEnv` / `passwordEnv`、`allowedUsers: []`、
  `outboundQuote: none`）。
- `backends/tsconfig.json` 的 `include` 已含 `*/app/**/*.ts`，服务器和客户端改为 TypeScript 后同样就地编译成 `.js`。
- `npm test` 只运行 `backends/*/tests/*.test.js`；现有的 `tests/*.test.mjs` 不在匹配范围内。
- `package.json` 的 `files` 只发布 `backends/*/src`、`backends/*/login`、`backends/*/README.md`。
  `app/` 和 `docs/` 不随 npm 包发布，服务器和客户端只能在源码目录里运行。
- 用户文档目前放在 `backends/fake-tui/docs/README.md`，不是公共约定要求的 `backends/fake-tui/README.md`。
  根 `README.md:135,324` 和 `docs/design/architecture.md:144` 链接的都是 `docs/README.md`。

## 2. 目录结构与各部分职责

```text
backends/fake-tui/
├─ src/                         backend 本体
│  ├─ index.mjs                 三个合同导出，持有唯一的 runtime
│  ├─ config.mjs                解析并校验配置，从环境变量读凭据
│  ├─ client.mjs                TCP 客户端：登录、请求超时、断线重连
│  ├─ runtime.mjs               入站过滤、窗口固定、引用拼装、分段发送、回执
│  ├─ inbound.mjs               纯函数：剔除 @bot、引用块、白名单
│  ├─ segment.mjs               分段（与 backends/shared/src/segment.ts 重复）
│  └─ protocol/index.mjs        线协议：帧、编解码、限额、错误码、mention 语法
├─ app/chat-server/src/
│  ├─ main.mjs                  命令行入口：参数、启动、退出信号
│  ├─ server.mjs                createChatServer：会话、认证、请求分发、事件广播
│  └─ store.mjs                 账号 / 群 / 私聊 / 消息的领域规则与文件持久化
├─ app/chat-tui/src/
│  ├─ main.mjs                  入口：参数、状态、事件处理、聊天命令、渲染循环
│  ├─ client.mjs                ChatConnection（TCP + 请求/响应 + 事件）与登录流程
│  ├─ keys.mjs                  纯函数：按键 → 状态变更 + 动作
│  ├─ render.mjs                纯函数：状态 → 一屏文本
│  └─ term.mjs                  显示宽度、ANSI、按键解析，以及终端读写
├─ app/scripts/seed-demo.mjs    向运行中的服务器写入演示账号、群和消息
├─ docs/
│  ├─ README.md                 用户文档（位置见 §1）
│  └─ protocol.md               线协议文档
└─ tests/                       9 个测试文件 + helpers.mjs（见 §8）
```

依赖方向：服务器、客户端、种子脚本、backend 都 import `src/protocol/index.mjs`（相对路径，例如
`../../../src/protocol/index.mjs`）；协议模块自身不依赖任何其它项目文件。backend 不 import `app/`。

## 3. 线协议（现状）

传输是 TCP，编码是 UTF-8 的 NDJSON：一帧一行 JSON（`protocol.md:3`）。四类帧（`src/protocol/index.mjs:5-7`）：

```text
{"t":"req","rid":"c1","type":"auth.login","data":{...}}      请求；rid 由客户端生成，服务器原样带回
{"t":"res","rid":"c1","ok":true,"data":{...}}                 成功响应
{"t":"res","rid":"c1","ok":false,"err":{"code","message"}}    失败响应
{"t":"evt","e":"message.new","data":{...}}                    服务器推送的事件
```

- 同一条连接上可以并发多个请求，服务器按 `rid` 回复（`protocol.md:27`）。
- 编解码：`encode(frame)` 即 `JSON.stringify + '\n'`；`createLineDecoder(onFrame, maxLineBytes)` 增量切行、
  跳过空行、容忍 `\r\n`，单帧超过 1 MiB 或不是合法 JSON 时抛出 `code: 'BAD_FRAME'` 的错误
  （`index.mjs:64-104`）。调用方随后断开连接。
- 服务器只接受 `t === 'req'` 的帧，其它帧回 `BAD_FRAME` 并断开（`server.mjs:301-306`）。

### 3.1 认证（`protocol.md:29-40`）

| type | data | 成功时 data |
|---|---|---|
| `auth.register` | `{ username, displayName, password }` | `{ account, token }`，连接随即成为已认证 |
| `auth.login` | `{ username, password }` | `{ account, token }` |
| `auth.resume` | `{ token }` | `{ account, token }` |
| `auth.me` | `{}` | `{ account }` |

- 用户名须匹配 `^[a-z][a-z0-9_-]{2,19}$`；密码 4–128 字符，服务器用 scrypt + 随机盐存哈希（`store.mjs:34-36,151-158`）。
- 认证状态绑定在连接上：未认证的请求一律 `UNAUTHORIZED`（`server.mjs:99-102`）。
- `token` 只存在于服务器内存，重启即失效（`protocol.md:40`）。
- `account` 是去掉 `salt` / `hash` 的公开视图 `{ id, username, displayName, createdAt }`（`store.mjs:38-46`）。

### 3.2 群组与消息（`protocol.md:42-72,123-151`）

| type | data | 成功时 data |
|---|---|---|
| `groups.list` | `{}` | `{ groups }`，含未加入的群，`joined` 标记 |
| `groups.create` | `{ name }` | `{ group }`，创建者自动入群 |
| `groups.join` | `{ groupId }` | `{ group }` |
| `groups.invite` | `{ groupId, username }` | `{ group }`；**被邀请人直接入群** |
| `groups.open` | `{ groupId, limit? }` | `{ group, messages, members }`，仅成员可用 |
| `members.list` | `{ groupId }` | `{ members }` |
| `messages.send` | `{ groupId, text, replyTo? }` | `{ message }` |

- 群消息 `Message`：`{ id, groupId, senderId, senderName, senderUsername, text, mentions, replyTo, createdAt }`。
- `mentions` 是 accountId 数组，由**服务器**解析：`@username` 去重、最多 20 个、不是群成员的用户名忽略
  （`index.mjs:46,111-132`）。mention 的边界规则是 `(^|[^\w@])@([a-z][a-z0-9_-]{2,19})`。
- 文本 1–4000 个 UTF-16 单元（`store.mjs:359-365`）。
- `replyTo` 是被回复消息的摘要 `{ id, senderId, text }`，其中 `text` 是压成一行、截到 60 字的预览
  （`index.mjs:134-137`、`store.mjs:367-372`）；必须指向同一聊天里已存在的消息，否则 `REPLY_INVALID`。
- 群成员不足 2 人时发消息返回 `GROUP_MIN_MEMBERS`（`server.mjs:238-240`）。
- 非成员读群历史返回 `NOT_MEMBER`（`server.mjs:221-225`）。
- `messages.mentionNames`：`{ groupId, text }` → `{ names }`，只做 mention 解析不发消息。

### 3.3 私聊（`protocol.md:74-121`）

| type | data | 成功时 data |
|---|---|---|
| `dm.list` | `{}` | `{ conversations }` |
| `dm.open` | `{ conversationId }` 或 `{ username }` / `{ accountId }`，可选 `limit` | `{ conversation, messages }` |
| `dm.send` | `{ conversationId, text, replyTo? }` 或 `{ username, text, replyTo? }` | `{ message }` |

- 私聊 id 固定为 `dm_<较小accountId>_<较大accountId>`，双方看到同一个 id（`store.mjs:259-278`）。
- `conversation` 带接收者视角的 `peer`；私聊消息多一个 `recipientId`，`mentions` 恒为 `[]`——文本里的
  `@username` 在私聊里不解析（`protocol.md:100-101`）。
- 只有两个人能读写，第三方向返回 `NOT_MEMBER`；不能和自己私聊（`BAD_REQUEST`）。

### 3.4 事件（`protocol.md:153-160`）

| e | data | 发给谁 |
|---|---|---|
| `message.new` | `{ message }` | 群的全部成员，**包括发送者自己** |
| `dm.message` | `{ conversation, message }` | 私聊的两个人，`conversation.peer` 按接收者生成 |
| `group.created` | `{ group }` | 群成员 |
| `group.joined` | `{ group, member }` | 群成员 |
| `presence.changed` | `{ accountId, username, displayName, state, at }` | 全部已认证的连接；登录为 `online`，最后一个连接断开为 `offline` |

服务器先广播事件、后发送对请求的响应（例如 `server.mjs:251-252`）。

### 3.5 错误码（`protocol.md:162-169`）

`BAD_FRAME`、`BAD_REQUEST`、`UNAUTHORIZED`、`USERNAME_TAKEN`、`USERNAME_INVALID`、`CREDENTIALS`、`NOT_FOUND`、
`NOT_MEMBER`、`TEXT_INVALID`、`GROUP_NAME_INVALID`、`GROUP_MIN_MEMBERS`、`REPLY_INVALID`、`INTERNAL`。
未文档化的请求类型返回 `BAD_REQUEST`（`server.mjs:291-292`）。

### 3.6 持久化与限额（`protocol.md:171-195`）

数据目录：`accounts.json`、`groups.json`、`directs.json` 用「临时文件 + rename」原子写；
`messages/<聊天id>.jsonl` 每行一条消息，追加写。限额集中在 `LIMITS`（`index.mjs:12-26`）：
用户名 3–20、显示名 1–24、密码 4–128、群名 1–40、文本 4000、历史默认 50 / 最大 200、mention 最多 20、单帧 1 MiB。

## 4. backend 怎样连接服务器、收发消息

**配置**（`config.mjs`）：`server`（必填，`host:port`）、`usernameEnv` / `passwordEnv`（默认
`DSH_IMI_USERNAME` / `DSH_IMI_PASSWORD`）、`allowedUsers`（默认 `[]`，按用户名）、`outboundQuote`
（`none` | `last-input`）。凭据只从环境变量读，缺失时 `start` 抛错。

**连接**（`client.mjs:17-205`）：`start()` 立即发起 TCP 连接，不等待登录；连上后发 `auth.login`；
成功则 `ready = true` 并回调 `onReady(account)`。断线后把所有在途请求置为失败，按 1 秒起、上限 30 秒
指数退避重连并重新登录；登录失败也走同样的重连。每个请求有 10 秒超时。对外只暴露
`sendGroup(groupId, text, replyTo?)` 与 `sendDm(conversationId, text, replyTo?)`，未就绪时立即以 `NOT_READY` 失败。
事件只转发 `message.new` 和 `dm.message`。

**入站**（`runtime.mjs:131-179`），同步处理，没有 `await`：

1. 丢弃 bot 自己的消息（`senderId === account.id`）。
2. `allowedUsers` 非空时，发送者用户名不在名单里就忽略并记 info。
3. 群消息要求 `message.mentions` 包含 bot 的 accountId；正文用与服务器相同的 mention 边界规则剔除所有
   `@bot`（`inbound.mjs:10-25`），再去首尾空白；结果为空则忽略。
4. 私聊消息不看 mention、不剔除、不 trim，只要求非空白。
5. 剔除后的正文恰好是 `/set-window-here` 时：把窗口固定到这条消息所在的聊天，发回执
   `[窗口] 已固定在此处。`，不调用 `input`。
6. 否则：窗口未固定就固定到当前聊天；窗口已固定在别的聊天就静默忽略；在当前窗口则拼装
   `> 引用` 行 + 正文，调用 `input`。

**出站**（`runtime.mjs:181-206,247-263`）：`send` 在同步段读取输出点和引用锚点，把发送任务放进一条
内部串行链；任务按 4000 单元分段，逐条发送，任何一条失败即返回 `false`；整条逻辑消息有 30 秒的期限。
回执也走这同一条串行链。

## 5. 假聊天服务器

- `createChatServer({ host, port, dataDir, logger })`（`server.mjs:23-356`）监听 TCP，返回
  `{ store, host, port, address, stop() }`；`port: 0` 表示临时端口，`stop()` 断开全部连接并关闭监听。
- 每条连接一个会话 `{ socket, account }`；`online` 表按 accountId 登记所有在线连接，同一账号可以多条连接。
- `handle()` 是一个大 `switch`（`server.mjs:140-294`）：先 `requireAuth`，再按类型处理；
  领域错误是 `StoreError(code, message)`，转成失败帧；其它异常记日志并回 `INTERNAL`。
- 会改动状态的请求都经过一条 `mutationQueue` 串行执行（`server.mjs:32-41`），保证文件写入与事件广播的顺序。
- `store.mjs`（422 行）同时负责领域规则和持久化：启动时把账号、群、私聊读进内存，并**完整读取每个消息文件**
  只为取出最后一条消息做列表预览（`107-127`）；每次读历史、每次校验 `replyTo` 都重新读取整个消息文件
  （`341-351`）。

## 6. 终端聊天客户端

- 启动参数：`--server`、`--user`、`--pass`、`--register`、`--display`；缺少 `--user` / `--pass` 时在终端里
  交互式询问（`client.mjs:110-144`）。登录成功后进入全屏界面。
- `main.mjs`（402 行）用一个 `state` 对象和一组闭包完成全部编排：刷新群 / 私聊列表、打开聊天、发送、
  处理事件、聊天命令（`/dm`、`/dms`、`/create`、`/invite`）、按键分发、渲染合并（`setImmediate`）。
- 连接断开时退出程序并打印原因，不重连。
- `keys.mjs`：纯函数 `applyKey(state, key)`，返回 `quit` / `open` / `submit` / `render` 之一或 `null`。
  按键：`Tab` 在聊天列表 ↔ 消息区 ↔ 输入框之间切换，`↑↓` 移动，`Enter` 发送或打开，`r` 引用选中的消息，
  `Esc` 取消引用，`Ctrl+U` 清空输入，`Ctrl+C` 退出。
- `render.mjs`：纯函数 `renderScreen(state, { columns, rows })`，返回恰好 `rows` 行、每行显示宽度恰好为
  `columns` 的字符串数组。布局是标题行、左右分栏（左：群与私聊列表；右：当前聊天的消息）、状态行、输入行。
  **每条消息只占一行，超宽部分截断**（`render.mjs:31-34,50`）。
- `term.mjs`：显示宽度（中文、emoji 算 2 列）、ANSI 颜色、按键序列解析，以及直接写 `process.stdout` 的
  `enterFullscreen` / `leaveFullscreen` / `drawFrame`。

## 7. 核心测试对它的依赖

这些文件在重写后必须照常工作，它们决定了哪些路径和名称不能变：

| 使用方 | 依赖 | 用到的导出与行为 |
|---|---|---|
| `src/backends.ts:31` | `backends/fake-tui/src/index.js` | `imi_backend_start`、`imi_backend_stop`、`imi_backend_send`（缺任何一个都让插件加载失败） |
| `tests/helpers/acceptance-chat-client.mjs:7-11` | `backends/fake-tui/src/protocol/index.js` | `createLineDecoder(onFrame)`（`push(chunk)`）、`encode(frame)`、`req(rid, type, data)` |
| `tests/helpers/acceptance-real-chain.mjs:254` | `backends/fake-tui/app/chat-server/src/server.js` | `createChatServer({ host, port: 0, dataDir, logger })` → `{ host, port, stop() }` |
| `tests/helpers/acceptance-real-chain.mjs:39-40` | `backends/fake-tui/src/index.js`、`app/chat-server/src/main.js` | 只检查文件存在（L3 的前置条件） |
| `tests/foundation-backends.test.mjs:27` | 同上 | 只检查加载表给出的 URL 以 `backends/fake-tui/src/index.js` 结尾 |
| `tests/acceptance/real-chain.test.mjs`（需手动开启） | 线协议 | 请求 `auth.register`、`groups.create`、`groups.invite`、`messages.send`、`groups.open`；事件 `presence.changed`（读 `data.username`、`data.state`）、`message.new`；消息的 `senderUsername`、`text` 字段 |

L3 对协议的具体用法（`acceptance-real-chain.mjs`）：注册两个账号后关闭连接 → 建群 → 邀请 bot 入群 →
启动真实的 dsh → 等 `presence.changed` 里出现 bot 的 `online` → 在群里发 `@dshbot /preset`、`/help`、`hello`、
`/compact` → 用 `groups.open` 的 `messages` 轮询 bot 的回复。它不用 `auth.resume`、`auth.me`、`groups.join`、
`members.list`、`messages.mentionNames`，也不读 `groups.open` 返回的 `members`。

核心的单测（`tests/foundation-*.test.mjs`）不 import fake-tui 的代码，只在配置样例里把 `backend` 写成 `fake-tui`。
`tests/l4/` 用的是 `manual` backend。

## 8. 现有测试

| 文件 | 覆盖 | 备注 |
|---|---|---|
| `protocol.test.mjs` | 帧构造、解码器分片 / 多帧 / 空行 / CRLF、坏帧、mention 解析、`parseAddress` | |
| `server.test.mjs` | 认证、群组规则、消息与事件、私聊、`replyTo` 校验、重启后持久化、未知请求 | 用真实服务器 + `PlainClient` |
| `backend-filter.test.mjs` | @ 判定、剔除边界、引用拼装、私聊、白名单 | 用 fake 客户端，无网络 |
| `backend-window.test.mjs` | 自动固定、命令识别、回执、白名单、停止 | 其中 `122-146` 断言「回执排在在途 send 之后」 |
| `backend-send.test.mjs` | 分段、顺序、失败、期限、出站引用 | |
| `backend-lifecycle.test.mjs` | `index` 的合同表面、重连、幂等 | 含真实服务器 |
| `backend-port-integration.test.mjs` | 真实 `index` + 真实服务器 + 注入的 `input` | |
| `tui-keys.test.mjs`、`tui-render.test.mjs` | 按键归约、整屏尺寸、窄屏 | 无 TTY |
| `helpers.mjs` | 临时数据目录、静音 logger、`PlainClient`、fake 客户端、事件注入 | |

## 9. 值得沿用的做法

- NDJSON + `rid` 关联 + 事件推送：帧简单，三方和核心测试都能用几十行代码互通。
- mention 由服务器解析成 accountId 列表，backend 只认列表；剔除 `@bot` 时用与服务器**同一条**正则，
  所以 `@dshbot2`、`foo@dshbot` 这类不会误删（`inbound.mjs:10-25`、`index.mjs:46`）。
- 私聊 id 由两个 accountId 确定，双方一致，直接可以当窗口身份。
- 命令在剔除 `@bot` 之后、拼引用之前识别；DM 正文不 trim。
- 服务器：未认证请求统一拒绝；`publicAccount` 投影保证 `salt` / `hash` 不上线；账号文件原子写、消息追加写；
  `port: 0` + 临时目录让测试互不干扰。
- 客户端：`applyKey` 与 `renderScreen` 是纯函数，不需要 TTY 就能测；socket 用 `setEncoding('utf8')`，
  多字节字符跨chunk的拼接交给 Node。
- 测试：fake 客户端注入 + 真实服务器两种方式并用，分别覆盖逻辑和集成。

## 10. 梳理中发现的问题

这些是重写要解决的，设计文档逐条给出处理方式。

1. **回执与 `send` 共用一条串行链**（`runtime.mjs:74-79,102-121`），与 `backends/README.md` §4
   「回执不与在途的 `send` 串行」相反；`backend-window.test.mjs:122-146` 和 `docs/README.md:105-106`
   断言、描述的也都是旧行为。
2. **协议客户端写了四遍**：backend（`client.mjs:78-101`）、TUI（`chat-tui/src/client.mjs:12-108`）、
   种子脚本（`seed-demo.mjs:14-59`）、测试的 `PlainClient`（`tests/helpers.mjs:42-143`）各有一份
   「连接 + 请求表 + 超时 + 事件分发」。
3. backend 的连接逻辑是回调嵌套加 socket 身份比较（`client.mjs:103-167`：`scheduleReconnect`、`connect`、
   `login` 互相调用，处处判断 `socket !== next`），而它本质上是一个「连接 → 登录 → 等待断开 → 重试」的循环。
4. `src/segment.mjs` 与 `backends/shared/src/segment.ts` 重复，且少了「不拆开 CRLF」等规则。
5. 出站有两套时限机制：`send` 用期限时间戳，回执用 `Promise.race` + `stoppedSignal`。
6. `outboundQuote: last-input` 带来引用锚点状态（只跟随进入 `input` 的消息、只在同一窗口引用、
   回执可引用命令消息），是 runtime 里最绕的一段，而核心从不使用它。
7. 协议里有些请求和字段没有任何客户端使用：`auth.resume`、`auth.me`（只有测试）、`members.list`、
   `messages.mentionNames`（只有测试）、`groups.join`（只有种子脚本和测试）；视图里的 `ownerId`、`memberIds`、
   `memberCount`、`createdAt`、`lastMessage`、`kind`、`recipientId` 没有读取方。TUI 用到的只有群的
   `id` / `name` / `joined`、私聊的 `id` / `peer`、消息的 `senderName` / `text` / `replyTo.text`。
8. `replyTo.text` 是压成一行、截到 60 字的预览（§3.2），所以 backend 引用块里「多行引用」的分支实际走不到，
   模型看到的引用是残缺的。
9. 服务器每次读历史或校验 `replyTo` 都整文件读取，启动时也读全部消息文件（§5）。
10. TUI 每条消息只显示一行并截断（§6），bot 的多行回复看不到全文；`main.mjs` 是一个 402 行的闭包集合，
    `state.follow` 只写不读（`main.mjs:211`）；`term.mjs` 把纯函数和终端读写混在一起。
11. `send('   ')` 返回 `false`（`runtime.mjs:249`），核心会因此补发一条 `[发送失败]`。
12. 现有 `.mjs` 测试不在 `npm test` 的匹配范围内；种子脚本依赖的 `groups.join` 在协议里没有其它使用方。
