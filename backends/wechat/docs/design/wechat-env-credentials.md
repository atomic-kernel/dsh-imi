# 微信 backend：凭据改用环境变量，游标只存内存（变更设计）

> 状态：已评审通过，并按本文件实现（2026-12-18）。本文只覆盖“凭据只通过环境变量传入、登录与运行解耦”这次需求变更（公共约定见 [backends/README.md](../../../README.md) §8）涉及的改动，其余设计仍以 `wechat.md` 为准，
> 两者冲突时以本文为准。依据：需求 §3.1、§5，调研 `docs/research/wechat.md`（下文的 [S*n*] 沿用它的编号）。

## 1. 改动范围

| 文件 | 操作 | 内容 |
|---|---|---|
| `src/store.ts` | 删除 | 凭据文件读写、游标文件、`expandPath`、`DEFAULT_CREDENTIALS_FILE` 都不再需要 |
| `src/config.ts` | 修改 | 删除 `credentialsFile`、`cursorFile`、`cursorFileFor` 和路径参数；新增 `CREDENTIALS_ENV`、`LOGIN_COMMAND`、`Credentials`（去掉没有使用方的 `loggedInAt`）和 `parseCredentials`（§2）。配置键只剩 `allowedUsers` |
| `src/index.ts` | 修改 | 用 `parseCredentials(process.env[CREDENTIALS_ENV])` 代替读凭据文件 |
| `src/runtime.ts` | 修改 | 游标只是闭包里的一个变量；新增启动时刻和积压过滤（§4）；`stop()` 不再等待游标写入；`-14` 的提示加上「替换环境变量」 |
| `login/login.ts` | 修改 | 删除 `--out` 和全部文件读写；`confirmed` 时输出 JSON 和 `export` 两行（§3）；`binded_redirect` 不再在线检查旧凭据 |
| `tests/store.test.ts` | 删除 | 凭据校验的用例并入 `config.test.ts`，游标文件的用例随功能一起删除 |
| `tests/helpers.ts`、`config.test.ts`、`index.test.ts`、`login.test.ts`、`runtime-lifecycle.test.ts` | 修改 | 见 §6 |
| `README.md`、`docs/design/wechat.md` | 修改 | 见 §7 |

- 一行不改：`src/api.ts`、`src/text.ts`，以及 `api.test.ts`、`text.test.ts`、`runtime-inbound.test.ts`、`runtime-send.test.ts`。
- 登录脚本和运行时仍然共用 `src/api.ts`。它只有协议代码（请求头、超时、错误归一化、域名校验），不含任何存储；
  `store.ts` 删除后 backend 里也不再有任何存储代码，两者之间只剩环境变量这一条衔接。
- 保持不变的行为：入站过滤、引用拼装、窗口固定、回复预算闸门、分段发送、对 `-14` 的处理、退避重连、
  `notifystart` 和 `notifystop`。
- 实现时一并删除遗留的编译产物 `src/store.js`、`tests/store.test.js`：它们被 `.gitignore` 忽略，但 `npm test` 会运行后者。

## 2. 环境变量 `DSH_IMI_WECHAT_CREDENTIALS`

- 名称固定，不提供改名的配置项（需求 §3.5：不新增）。YAML 里不再有 `credentialsFile`，旧 profile 里残留的这个键按未知键忽略。
- 值是一段单行 JSON，字段名与平台登录接口 `get_qrcode_status` 的 `confirmed` 响应一致 [S20]：

  ```json
  {"bot_token":"<bot_token>","ilink_bot_id":"<bot 的 id>","ilink_user_id":"<扫码者的 user id>","baseurl":"https://ilinkai.weixin.qq.com/"}
  ```

- 解析规则（`parseCredentials(value)`，在 `config.ts` 里，返回冻结的 `Credentials { botToken, botId, ownerUserId, baseUrl }`）：
  1. 未设置，或去掉首尾空白后为空：抛错「环境变量 DSH_IMI_WECHAT_CREDENTIALS 未设置」，并提示先运行登录脚本。
  2. `JSON.parse` 失败，或结果不是对象：抛错「不是有效的凭据 JSON」，提示重新登录。错误信息里不带 `JSON.parse`
     的原始报错，因为 Node 的报错会引用一段输入，其中可能有 `bot_token`。
  3. `bot_token`、`ilink_bot_id`、`ilink_user_id` 必须是非空字符串（去掉首尾空白），否则抛错并指出缺少哪个字段。
  4. `baseurl` 可以不写，不写时用默认地址 `https://ilinkai.weixin.qq.com/`。写了就必须是字符串，并且通过 `api.ts`
     的 `normalizeBaseUrl` 校验（`weixin.qq.com`、`wechat.com` 或它们的子域上的 HTTPS 地址、默认端口）；不是字符串
     （包括 `null` 和空串）或校验不通过时抛错。
  5. 其它字段忽略。
- 缺失或格式错误时 `imi_backend_start` 抛错，插件加载失败。错误信息只有变量名、原因和登录脚本的命令，从不含变量的值。
- 只在 `imi_backend_start` 里读取，模块加载时不读：核心的 `tests/foundation-backends.test.mjs` 会在没有这个环境变量的
  情况下加载本模块。运行期间不重新读取；重新登录后要替换环境变量并重启 dsh。
- 和其它 backend 一样，环境变量会被 dsh 启动的子进程（包括 agent 执行的命令）继承。README 的安全注意事项写明这一点。

## 3. 登录脚本 `login/login.ts`

用法：`node dist/backends/wechat/login/login.js [--timeout <seconds>]`。`--out` 删除；`--timeout`、`--help` 和退出码不变。

扫码确认（`status` 为 `confirmed`）后，标准输出依次是：

```text

登录成功。所有者的 user id：xxxx@im.wechat
下面两行是凭据：第 1 行是 JSON，第 2 行可以直接粘贴到终端里执行，然后启动 dsh。
{"bot_token":"…","ilink_bot_id":"…@im.bot","ilink_user_id":"xxxx@im.wechat","baseurl":"https://ilinkai.weixin.qq.com/"}

export DSH_IMI_WECHAT_CREDENTIALS='{"bot_token":"…","ilink_bot_id":"…@im.bot","ilink_user_id":"xxxx@im.wechat","baseurl":"https://ilinkai.weixin.qq.com/"}'

注意：凭据等同于账号密钥，不要发给别人，注意不要把它留在 shell 的历史记录里。
allowedUsers 留空时只有这个微信号可以使用 bot；要明确写出时：allowedUsers: ['xxxx@im.wechat']
```

- JSON 由 `JSON.stringify` 生成，键的顺序固定如上，不含换行。`baseurl` 取登录响应里的值；响应里没有时取轮询地址
  （默认地址，或 `scaned_but_redirect` 给出的地址），所以输出的 JSON 总是四个字段齐全。
- `export` 行的值用单引号包裹。JSON 里如果出现 `'`，替换成 `'\''`，保证这一行可以原样执行。
- 和旧脚本相反，**token 现在会打印到终端**：凭据只能通过输出交给用户。README 提醒用户留意终端的回滚记录。
- 不再做的事：不写、不读任何文件；`binded_redirect` 时不再检查本机已有的凭据。遇到 `binded_redirect`（微信不再签发
  新凭据）时以退出码 1 结束，并提示：上一次登录得到的凭据还能用就继续用，不能用了先在微信侧解除绑定再重新运行。
  因此登录脚本只使用 `api.ts` 的 `getBotQrcode`、`getQrcodeStatus` 和 `normalizeBaseUrl`，以及 `config.ts` 里的
  常量 `CREDENTIALS_ENV`（环境变量的名字，即登录脚本与运行时之间唯一的约定）。
- `runLogin` 去掉 `outFile`、`home`、`cwd` 三个参数，返回 `{ json, ownerUserId }`。

## 4. 运行时的数据流

启动顺序：`imi_backend_start` → 校验 `context` → `parseBackendConfig`（只剩 `allowedUsers`）→
`parseCredentials(process.env.DSH_IMI_WECHAT_CREDENTIALS)` → `createRuntime(...)` → `await start()`。

只保存在内存里的状态：凭据（`botToken`、`botId`、`ownerUserId`、`baseUrl`）、游标 `cursor`、启动时刻 `startedAt`，
以及原有的窗口、`context_token`、闸门、预算计数和出站缓存。进程退出即全部丢失。`src/` 不再引用 `node:fs`，
运行时没有任何磁盘读写。

**游标**。初值是空串。每批响应先把 `cursor` 设为响应里的 `get_updates_buf`（非空时），再处理消息；不再写文件，也没有等待。
重启后从空串开始，服务端把离线期间积压的消息整批返回，响应里的新游标照常推进，所以被丢弃的积压不会被再次拉取。

**丢弃积压消息**。`cutoffMs` 在 `createRuntime` 被调用时用 `clock.now()` 算出，也就是 dsh 加载插件的时刻减去
容差。轮询循环对排序后的每条消息先做下面这一步判断，再交给 `handle`；每一批都做，不只是启动后的第一批：

```ts
const cutoffMs = clock.now() - STARTUP_SKEW_MS       // 60_000，与 WhatsApp 的 APPEND_SKEW_MS 相同
const created = createTimeMs(message)               // create_time_ms：缺失或不是有限数字时为 null
if (created !== null && created < cutoffMs) { dropped += 1; continue }
```

- 时间字段是消息上的 `create_time_ms`，单位是**毫秒**（Unix 时间戳）。调研 §2.3 的字段表 [S20] 列出
  `create_time_ms`、`update_time_ms`、`delete_time_ms` 为毫秒时间戳，dsh-im 也用它给一批消息排序 [S7]；
  上游协议文档的 Message model 一节写的是 “Creation timestamp in milliseconds”。它和 backend 自己的时钟（毫秒）直接比较。
- 被丢弃的消息不进入 `handle`：不调用 `input`、不固定窗口、不记 `allowedUsers` 的 warn、不占回复名额。
  一批里丢弃了消息就记一条 info：`已丢弃 N 条启动前到达的消息；dsh 不在线时收到的消息需要重发`。
- 没有 `create_time_ms`、或它不是数字的消息照常处理。上游协议文档只说它的类型定义里这些属性是可选的，没有说明服务端
  一定返回这个字段；如果这类消息一律丢弃，服务端不带时间时 backend 就收不到任何消息。第一次遇到时记一条 warn，之后不再记。
- 60 秒的容差用来容忍本机时钟与服务器时钟的偏差：没有它，本机时钟偏快时，启动后头几秒收到的消息会被当成积压丢掉。
  代价是启动前 60 秒内到达的消息也会被处理。这与需求「不早于进程的启动时刻」的字面有一点出入，请评审确认。

重启后窗口回到未固定状态，下一条有效输入决定窗口位置。dsh 不在线时收到的消息不会得到回复，用户需要重发；README 写明。

`stop()` 只去掉「等待游标写入」这一步，其余不变。

## 5. 错误处理

尺度不变：记日志、返回 `false`、让插件加载失败。

| 路径 | 行为 | 用户怎样知道 |
|---|---|---|
| 环境变量未设置 | `start` 抛错，信息含变量名和登录脚本的命令 | 插件加载失败 |
| 环境变量不是 JSON、缺字段、`baseurl` 不受信任 | `start` 抛错并指出原因，不发出任何请求 | 插件加载失败 |
| `notifystart`、轮询或发送遇到 `-14` | 处理与原来相同；提示改为「重启 dsh，仍然失败时重新运行登录脚本，替换环境变量后再启动」 | 加载失败；日志 |
| 消息没有 `create_time_ms` | 照常处理，首次记 warn | 日志 |
| 收到启动前的积压消息 | 丢弃，每批记一条含条数的 info | 日志；README 说明需要重发 |
| 登录脚本：`confirmed` 的凭据不完整，或 `baseurl` 不受信任 | 退出码 1，不输出凭据行 | 标准错误 |
| 登录脚本：`binded_redirect` | 退出码 1，提示继续用旧凭据，或先解绑再重试 | 标准错误 |
| 登录脚本：写入终端失败 | 与原来相同，忽略 | 无 |

「凭据文件不存在或损坏」和「游标写入失败」两条路径随功能一起删除。`wechat.md` §8 表里的其余各行不变。

## 6. 测试计划

沿用 `node:test` 和现有的替身（fake api、虚拟时钟、收集日志的 logger）。`createTestRuntime` 不再创建临时目录，
凭据直接用 `parseCredentials(JSON.stringify({ ... }))` 构造。

对应需求 §5 的验收标准（微信部分）：

| 标准 | 用例 |
|---|---|
| 1 登录脚本不产生文件 | 在子进程里运行真实的 `login.js`：用 `--import` 预先加载一个替换了 `globalThis.fetch` 的脚本（返回二维码和 `confirmed`），`HOME` 和工作目录都指向空目录。断言退出码为 0、输出含 JSON 行和 `export` 行、两个目录在运行后仍然为空。另在进程内用替身跑完各条状态分支，断言输出的 JSON 能被 `parseCredentials` 解析且字段正确；`export` 行以 `export DSH_IMI_WECHAT_CREDENTIALS='` 开头、以 `'` 结尾；值里含有 `'` 时被转义 |
| 2 收发路径没有磁盘写入 | 源码检查：`src/*.ts` 和 `login/*.ts` 都不引用 `node:fs`。原有的完整路径用例（替换 `fetch` 后启动、收消息、`send`、停止）改为通过环境变量提供凭据，照常运行 |
| 3 源码里没有 `~/.dsh-imi` | 同一个源码检查：不出现 `.dsh-imi`、`credentialsFile`、`cursorFile` |
| 4 两个实例互不影响 | 用两份不同的环境变量值分别 `parseCredentials`，各建一个 `createRuntime` 和一个 fake api（为此让 fake api 记录每次 `getUpdates`、`sendText` 收到的 token 和 `baseurl`）。断言：两边各自带自己的 token 和 `baseurl`；给 A 推送一批消息后，只有 A 的下一次轮询带上新游标，B 仍从空游标开始；A 收到消息并固定窗口后，`A.send` 成功而 `B.send` 返回 `false`；停止 A 后 B 仍在轮询 |

对应 `backends/README.md` §6 里受影响的条目：

| §6 条目 | 用例 |
|---|---|
| 入站过滤 | 启动前 61 秒以前创建的消息不进 `input`、不固定窗口、不记 warn，并记一条含条数的 info；启动前 30 秒的和启动后创建的照常进 `input`；同一批里新旧消息混合时只处理新的；没有 `create_time_ms` 的消息进 `input`，且只记一次 warn；先丢弃一条积压消息，再收到另一个用户的新消息时，窗口固定在后者 |
| 窗口固定 | 并入上一行：积压消息不能决定窗口位置 |
| `stop` | 删除「等待游标写入」的断言，其余不变：`stop` 之后不再调用 `input`，在途的 `send` 以 `false` 结束 |
| 发送、`send` 不调用 `input` | 用例不变 |

其它用例的改动：

- `config.test.ts`：`parseCredentials` 接受正常值和省略 `baseurl` 的值；未设置、只有空白、非 JSON、数组、缺字段、
  `baseurl` 不受信任时抛错，信息含变量名而不含值；多余的键被忽略。`parseBackendConfig` 只校验 `allowedUsers`。
- `index.test.ts`：未设置环境变量时 `start` 抛错且不发出请求；设置后完整路径可用；每个用例结束时恢复 `process.env`。
- `login.test.ts`：删除 `--out` 和文件相关的断言；`binded_redirect` 直接以退出码 1 结束，不再调用 `notifyStart`。
- `runtime-lifecycle.test.ts`：删除游标文件的读取、损坏、写入失败三组用例，改为断言游标只在内存里前进
  （下一次轮询带上新游标）；子进程退出检查里的 `config` 去掉路径字段。

真机验证（不纳入 `node --test`）：扫码后粘贴执行 `export` 行并启动 dsh；dsh 退出期间发一条消息，重启后确认没有回复，
再发一条得到回复；用两个微信号各登录一次，启动两个 dsh 进程，各自收发正常。

## 7. 需要同步更新的文档

`backends/wechat/README.md`：

- §3 注册与登录：登录脚本不再有 `--out`；给出成功时的输出。**登录后怎样把输出用于启动**：粘贴执行 `export` 行，
  然后 `dsh --profile <name>`；或者用 `DSH_IMI_WECHAT_CREDENTIALS='…' dsh --profile <name>`，只对这一次启动生效。
  提醒凭据不要留在 shell 的历史记录里。原 §3.2「凭据保存在哪里」改为说明凭据只存在于环境变量里。§3.3 的恢复步骤
  加上「用新的输出替换环境变量后重启 dsh」。
- §4 配置：删除 `credentialsFile` 一行；写明凭据只从 `DSH_IMI_WECHAT_CREDENTIALS` 读取，profile 的 YAML 里不需要写凭据。
- §5 启动与验证：启动命令带上环境变量。
- §8 限制与安全：把「离线期间的消息会在重启后补处理」改为**dsh 不在线时收到的消息不会得到回复，需要重发**；
  **多账号**：每个微信号各运行一次登录脚本，用各自的环境变量值启动多个 dsh 进程，可以共用同一个 profile；
  同一份凭据不要同时给两个进程使用；环境变量会被子进程继承。

`backends/wechat/docs/design/wechat.md`（与新实现矛盾的段落）：

- 文首加一句说明：凭据、游标和登录输出以本文为准。
- §0 第 4 条、§1.1 的最后一条（重启后补处理离线消息）：改为指向本文。
- §2 模块表：删除 `store.ts` 一行，更新 `config.ts`、`login/login.ts` 的导出和依赖方向。
- §3.1：`start()` 的第 1 步、循环里的游标写入及其说明；§3.2 说明里「不做消息去重」的理由（不再有游标写入失败）。
- §4.6 `stop()`：去掉等待游标写入。
- §5：5.1 的键表、5.2 凭据文件、5.3 游标文件。
- §6：6.1 的步骤、6.2 里 `binded_redirect` 和 `confirmed` 两行、6.3 启动时怎样读取凭据。
- §8 错误表；§9 里「重启时空游标的行为」「游标写入失败后重启」两行；§10 的第 4、11、12 条；
  §11 测试计划里的 `store.test.ts` 和游标文件用例。
