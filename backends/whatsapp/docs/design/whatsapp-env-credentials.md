# WhatsApp backend：凭据改用环境变量，密钥只存内存（变更设计）

> 状态：已评审通过并按评审意见修订，已实现（2026-12-18）。本文只覆盖“凭据只通过环境变量传入、登录与运行解耦”这次需求变更（公共约定见 [backends/README.md](../../../README.md) §8）涉及的改动，其余设计仍以 `whatsapp.md` 为准，两者冲突时以本文为准。
> 依赖的协议库接口都对照过 Baileys `v7.2.3` 的源码和 npm 上实际发布的包，核实结果在 §8。

## 1. 改动范围

| 文件 | 操作 | 内容 |
|---|---|---|
| `src/config.ts` | 修改 | 删除 `authDir`、`DEFAULT_AUTH_DIR`、`expandPath`、`PathOptions`；新增 `CREDENTIALS_ENV`、`credentialsText(env)`（§2），`LOGIN_COMMAND` 从 `auth.ts` 移来。配置键只剩 `allowedUsers` |
| `src/auth.ts` | 删除 | 凭据目录的建立、权限收紧和 `loadAuthState` 都不再需要；解析快照的代码放进 `session.ts`，因为它是协议库接口的实现 |
| `src/session.ts` | 修改 | 新增 `createMemoryKeyStore()`（登录脚本与运行时共用的内存密钥存储）和 `restoreAuth(sdk, text)`（§4）；`openSession` 的 `authDir` 参数换成 `auth`；`creds.update` 改为合并进内存；`end()` 不再等待写盘；`message` 回调增加第三个参数（§6）|
| `src/runtime.ts` | 修改 | 持有 `auth`，每次重连都复用；「需要重新登录」的提示改为「重新扫码、替换环境变量、重启」；新增无法解密消息的计数和节流告警 |
| `src/index.ts` | 修改 | `imi_backend_start` 里读取环境变量、恢复快照（§4）|
| `src/baileys.d.ts` | 修改 | 补充和删除的声明见 §8.4 |
| `login/login.ts` | 修改 | 删除 `--auth-dir` 和全部文件操作；登录成功后输出凭据（§3）|
| `tests/` | 修改、删除 | 删除 `auth.test.ts`；`helpers.ts`、`config.test.ts`、`index.test.ts`、`login.test.ts`、`session.test.ts`、`runtime-lifecycle.test.ts`、`runtime-inbound.test.ts` 的改动见 §7 |
| `README.md`、`docs/design/whatsapp.md` | 修改 | 见 §9 |

- 一行不改：`src/inbound.ts`、`src/log.ts`、`src/util.ts`、`src/tsconfig.verify.json`。
- 登录脚本和运行时仍然共用 `session.ts` 的 `loadBaileys`、`socketOptions`、`disconnectCodeOf` 和 `createMemoryKeyStore()`。它们只含与协议库对接的代码，不保存任何东西，也不涉及磁盘。登录与运行之间只剩环境变量里的 JSON 这一条衔接，运行时不依赖登录脚本的任何产物。
- 保持不变的行为：入站过滤、`@` 的判定与剔除、引用拼装、窗口固定与回执、分段发送与截止时间、重连和状态码的分类、群成员列表缓存、 socket 选项表、`allowedUsers` 的含义、延迟导入 Baileys 及 `SDK_MISSING_MESSAGE`。
- 实现时一并删除遗留的编译产物 `src/auth.js`、`tests/auth.test.js`：它们被 `.gitignore` 忽略，但 `npm test` 会运行后者。

## 2. 环境变量 `DSH_IMI_WHATSAPP_CREDENTIALS`

- 名称固定，不提供改名的配置项（需求 §3.5：不新增）。YAML 里不再有 `authDir`，旧 profile 里残留的这个键按未知键忽略。
- 值是登录脚本输出的那一行 JSON，形状固定为 `{"creds":{…},"keys":{"<类型>":{"<id>":<值>},…}}`：`creds` 是协议库的登录凭据，`keys` 与协议库的 `SignalDataSet` 同形，不含 `null`；二进制数据写成 `{"type":"Buffer","data":"<base64>"}`（§8.3）。不含换行；登录时刻的快照不大，估计有几 KB 到几十 KB。
- 解析分两步，任何一步失败都让 `imi_backend_start` 抛错，插件加载失败：
  1. `credentialsText(process.env)`（`config.ts`）：变量未设置或全是空白时抛错「未设置环境变量 DSH_IMI_WHATSAPP_CREDENTIALS」，并给出登录脚本的运行方法。这一步在导入 Baileys 之前。
  2. `restoreAuth(sdk, text)`（`session.ts`）：`JSON.parse(text, sdk.BufferJSON.reviver)`；结果必须是普通对象，`creds` 是普通对象，`keys` 是普通对象且它的每个值都是普通对象，否则抛错「不是有效的凭据，应为 { creds, keys } 的 JSON」。通过后新建内存密钥存储，用一次 `keys.set(快照里的 keys)` 装入，返回 `{ creds, keys }`。
- 错误信息只有变量名、原因和登录脚本的命令，从不含变量的值。`JSON.parse` 的原始报错也不转发，因为 Node 的报错会引用一段输入。
- 只在 `imi_backend_start` 里读取，模块加载时不读（核心的 `tests/foundation-backends.test.mjs` 会在没有这个变量时加载本模块）。运行期间不重新读取。

## 3. 登录脚本 `login/login.ts`

用法：`node dist/backends/whatsapp/login/login.js [--timeout <seconds>] [--help]`。`--auth-dir` 删除；`--timeout`、`--help` 和退出码不变。

1. `loadBaileys()` 之后新建登录状态：`creds = sdk.initAuthCreds()`；`keys = createMemoryKeyStore()`，与运行时共用同一个函数（§4）。
2. 用 `socketOptions(sdk, { creds, keys })` 创建 socket。二维码、扫码后 515 的重建（最多 3 次）、440、其它断开、整体超时、Ctrl+C 的处理与 `whatsapp.md` §6.2 相同。401 的提示不再提凭据目录，改为「请重新运行本脚本」。
3. 监听 `creds.update`，把更新合并进内存里的 `creds`（`Object.assign(creds, update)`）。密钥的变更由协议库直接调用 `keys.set` 交付。
4. `connection.update` 出现 `open` 后开始等待：收到 `receivedPendingNotifications: true` 后再等 `SNAPSHOT_GRACE_MS`（3 秒），或者连接打开后满 `SNAPSHOT_SETTLE_MS`（15 秒），以先到的为准，然后取快照。协议库发出这个事件时不等待离线消息处理完，宽限期让最后几条消息写入的密钥进入内存。等待期间连接以 515 断开就取消等待，按第 2 步重建。连接打开之后不再受整体超时限制，只受这 15 秒的时限约束：那时账号已经关联成功，按超时退出只会在手机上留下一台关联设备。理由见 §8.5。
5. 快照是 `JSON.stringify({ creds, keys }, sdk.BufferJSON.replacer)`，其中 `keys` 是 `createMemoryKeyStore()` 的 `dump()` 返回的全部条目，形状与快照里的 `keys` 相同。
6. 先 `end()` 断开连接（不调用 `logout()`），再向标准输出依次打印下面五行，退出码 0：

   ```text
   登录成功。账号：8613••••8000
   下面两行是凭据：第 1 行是 JSON，第 2 行可以直接粘贴到终端里执行，然后启动 dsh。
   {"creds":{…},"keys":{…}}
   export DSH_IMI_WHATSAPP_CREDENTIALS='{"creds":{…},"keys":{…}}'
   注意：凭据等同于账号密钥，拿到它的人可以以这个号码收发消息。不要发给别人，注意不要把它留在 shell 的历史记录里。
   ```

- `export` 行的值用单引号包裹；JSON 里出现 `'` 时（例如账号的显示名）替换成 `'\''`，保证这一行可以原样执行，与微信登录脚本一致。
- 快照取出后先断开连接再打印，所以用户看到输出时脚本已经不再占用这台设备。
- 不再做的事：不创建、读写、删除任何文件，不收紧权限，不读取本机已有的登录状态。每次运行都用新的身份登录，会在手机的「已关联的设备」里新增一台名为 dsh-imi 的设备，README 写明。
- `runLogin` 去掉 `authDir`、`home`、`cwd` 三个参数，返回 `{ accountJid, credentials }`，`credentials` 是那行 JSON。
- 凭据的大小受环境变量上限约束：Linux 上单个环境变量的大小上限约为 128 KB。登录时刻的快照通常远小于它，但群和消息很多
  的账号可能接近上限，超过时 dsh 进程无法启动。README 提示用户留意登录脚本输出的凭据的大小。

## 4. 运行时的数据流

启动顺序：`imi_backend_start` → 校验 `context` → `parseBackendConfig`（只剩 `allowedUsers`）→ `credentialsText(process.env)` →
`loadBaileys()` → `restoreAuth(sdk, text)` → `createRuntime({ config, auth, logger, input, openSession })` → `await start()`。
`openSession` 里的 `loadSdk()` 仍会调用 `loadBaileys()`，第二次 `import()` 直接得到已经缓存的模块。

- **`auth` 由 runtime 持有**。同一个进程里的每一次（重）连接都把同一个 `auth` 对象交给 `openSession`，再经 `makeWASocket({ auth: { creds, keys }, … })` 交给协议库，所以运行期间更新过的密钥在重连之后仍然可用。
- **内存密钥存储**（`session.ts` 导出的 `createMemoryKeyStore()`，登录脚本与运行时共用；内部是 `Map<类型, Map<id, 值>>`）：`get` 返回请求的 id 里存在的那些；`set` 对每个 `(类型, id)` 写入，值为 `null` 或 `undefined` 时删除；`clear` 清空；`listIds(type)` 产出该类型的全部 id；`dump()` 产出全部条目，供登录脚本生成快照。值不复制，协议库传入什么就保存什么。
- **运行期间的变更只保存在内存里**。密钥由协议库调用 `keys.set` 写入。登录凭据由协议库通过 `creds.update` 事件交付：`session.ts` 监听它并执行 `Object.assign(auth.creds, update)`。协议库自己也会做同样的合并（§8.2），所以这一步是幂等的；保留它是为了满足需求「必须监听」，并且不依赖协议库的内部行为。
- **停止**：`end()` 只关闭 socket，`stop` 不保存任何状态。
- **重启**：进程重启后恢复的是环境变量里的快照。上一次运行中新增或更新的密钥（新的会话、群发送密钥、应用状态密钥等）已经丢失，所以离线期间到达的消息可能无法解密，表现为 §6 的告警，用户需要重新扫码。运行期间短暂断线不受影响。
- **内存占用**：`message-secret` 类型的密钥每条带密钥的消息一条，协议库估计每条约 100 字节，随收发的消息数增长，重启后清空。本设计不做清理。

## 5. 错误处理

尺度不变：记日志、返回 `false`、让插件加载失败。

| 路径 | 行为 | 用户怎样知道 |
|---|---|---|
| 环境变量未设置或全是空白 | `start` 抛错，信息含变量名和登录脚本的命令；此时还没有导入 Baileys | 插件加载失败 |
| 环境变量不是 JSON，或不是 `{ creds, keys }` 的形状 | `start` 抛错并指出原因，不回显内容 | 插件加载失败 |
| 没有安装 Baileys | `start` 抛出 `SDK_MISSING_MESSAGE` | 插件加载失败 |
| 平台要求扫码，或连接以 401 关闭 | 与原来一样停止重连；提示改为「停止 dsh，重新运行登录脚本，用它输出的新值替换环境变量后再启动」 | 日志 |
| 连接以 440 关闭 | 停止重连；提示改为「一份凭据同一时间只能给一个进程使用，请停止另一个 dsh 进程或登录脚本后重启 dsh」 | 日志 |
| 收到无法解密的消息 | §6 | 日志 |
| 登录脚本：没安装 Baileys、401、440、超过 3 次的 515、其它断开、整体超时、Ctrl+C、无法画出二维码 | 与 `whatsapp.md` §6.2 相同 | 退出码 1（Ctrl+C 为 130）和标准错误 |

「`creds.json` 不存在」「凭据目录无法使用或损坏」两条路径随功能一起删除。`whatsapp.md` §8 表里的其余各行不变。

## 6. 无法解密的告警

- **信号**：`messages.upsert` 里 `messageStubType` 为 CIPHERTEXT 的消息。数值由 `session.ts` 在建连时从 `sdk.proto.WebMessageInfo.StubType.CIPHERTEXT` 读取，backend 不写死数字（原因见 §8.5）。`session.ts` 用 `message(raw, appended, undecryptable)` 的第三个参数把结果告诉 runtime。
- **计数**：runtime 在处理一条消息的最前面判断它，早于「补投的消息是否太旧」的判断，因为重启后离线期间的消息都是补投的，它们无法解密时同样要告警。计数之后忽略这条消息，不调用 `input`。其它类型的 `messageStubType` 仍然静默忽略。
- **节流**：本次运行中第一次出现时立即记一条 warn；之后每 `UNDECRYPTABLE_WARN_INTERVAL_MS`（60 秒）最多记一条，每条都带累计条数。计数在进程的生命周期内累计，重连不清零。
- **文案**：`有消息因为无法解密而丢失（本次运行累计 N 条）。请停止 dsh，重新运行 node dist/backends/whatsapp/login/login.js 扫码登录，用它输出的新值替换环境变量 DSH_IMI_WHATSAPP_CREDENTIALS 后再启动 dsh`。
- 协议库遇到解密失败时会先向发送方请求重发，然后才抛出这条占位消息（§8.5），所以累计数是上限，不代表每一条都永久丢失。

## 7. 测试计划

全部离线，沿用 `node:test` 和现有的替身，不安装 Baileys。假的协议库增加 `BufferJSON`、`initAuthCreds`、`proto.WebMessageInfo.StubType.CIPHERTEXT`。
`session.test.ts` 不再使用临时目录，`login.test.ts` 只用一个空目录来确认没有新增文件；`helpers.ts` 的 `testConfig` 只含
`allowedUsers`，另有 `testAuth()`（一份内存里的登录状态）和 `fakeBufferJSON`（与协议库同一套规则的替身），`emitMessage` 增加第三个参数。
其它构造 `createRuntime` 的测试（`runtime-send.test.ts` 等）多传入一个 `auth`。

对应需求 §5 的验收标准（WhatsApp 部分）：

| 标准 | 用例 |
|---|---|
| 1 登录脚本运行后磁盘上没有新增文件 | `login.test.ts`：把 `HOME` 指向一个空的临时目录并以它为工作目录，用替身跑完登录（二维码 → 515 → `open` → `receivedPendingNotifications`），断言目录仍然为空。以子进程运行 `--help`，同样断言目录为空。另做下面第 2 条的源码检查 |
| 2 收发路径没有磁盘写入 | 源码检查：`src/*.ts` 和 `login/*.ts` 都不引用 `node:fs`。`auth.ts` 删除后 `src/` 里没有任何文件操作 |
| 3 源码里没有 `~/.dsh-imi`、凭据文件路径或凭据目录 | 同一个源码检查：不出现 `.dsh-imi`、`authDir`、`creds.json`、`whatsapp-auth`、`useMultiFileAuthState` |
| 4 两个实例各用自己的密钥，互不影响 | `runtime-lifecycle.test.ts`：用两段不同的 JSON 各调用一次 `restoreAuth`，分别创建两个 runtime 和两组假连接并上线。在 A 的连接里调用 `A.auth.keys.set(…)` 并修改 `A.auth.creds`，断言 B 的密钥存储和 `creds` 没有变化，反过来也一样。让 A 以 515 重连，断言新连接收到的仍是同一个 `auth` 对象，之前写入的密钥还在。两份快照里的密钥值各不相同，断言据此分辨每个实例装的是哪一份 |

其它用例：

- **`session.test.ts`**：`restoreAuth` 把 JSON 里的 `Buffer` 还原（`pre-key`、`session` 各验一种）；`set` 写入、`null` 删除、`clear` 清空、 `listIds` 只列出指定类型的 id、`get` 对不存在的 id 不返回条目；形状不对时抛错，信息里没有内容。`makeWASocket` 收到的 `auth` 就是传入的对象；`creds.update` 的内容出现在 `auth.creds` 里；`messageStubType` 等于替身给出的 CIPHERTEXT 值的消息以 `undecryptable = true` 转交，其它占位消息不是；`end()` 之后不再转发事件。原来关于目录权限的用例随 `auth.ts` 删除。装了 Baileys 的环境里（本仓库的测试环境没有）另外断言 `StubType.CIPHERTEXT` 存在。
- **`index.test.ts`**：未设置环境变量时 `start` 抛出含变量名和登录命令的错误，并且没有尝试导入 Baileys；没安装 Baileys 时抛出 `SDK_MISSING_MESSAGE`（内容不是 JSON 的检查在 `restoreAuth` 的用例里，因为走到那一步需要加载 Baileys）；`start` 失败后 `send` 返回 `false`、`stop` 没有副作用、可以再次 `start`。每个用例结束时恢复 `process.env`。
- **`login.test.ts`**：输出含账号的脱敏形式、单行 JSON 和 `export` 行，`export` 行的值与 JSON 行相同，不含二维码的内容和未脱敏的账号；`open` 之后才写入的密钥和 `creds.update` 的内容都出现在快照里，收到通知之后的 3 秒宽限期内写入的也在内；登录脚本从不调用 `logout()`；`open` 之后没有收到 `receivedPendingNotifications` 时 15 秒后仍然输出；等待期间以 515 断开时取消等待并在重连后重新等待；连接打开之后不再受整体超时限制；JSON 里的 `'` 被写成 `'\''`；快照能被 `restoreAuth` 还原成同样的密钥。
- **无法解密**（`runtime-inbound.test.ts`）：第一条立即产生一条 warn，含「无法解密」、变量名和登录命令，`input` 没有被调用；之后 60 秒内再来 100 条不再告警；距离上一条告警 59,999 毫秒时不告警、满 60 秒才告警，累计数是 102；重连之后累计数不清零；时间戳早于断开时刻的补投占位消息同样计数；其它类型的占位消息不告警。
- **`config.test.ts`**：删除 `authDir` 的用例；`parseBackendConfig` 只返回 `allowedUsers`。

对应 `backends/README.md` §6 里受影响的条目：「入站过滤」增加无法解密的占位消息不进 `input` 并告警；其余条目里引用 `authDir` 和临时目录的
用例改为不涉及目录，断言不变。真机验证（不纳入 `node --test`）：扫码后粘贴执行 `export` 行并启动 dsh，自聊收发正常；重启 dsh 后再各发一条，
确认没有无法解密的告警；用两个账号各登录一次，启动两个 dsh 进程，各自收发正常。

## 8. 依赖的 Baileys 7.2.3 接口与核实结果

来源：Baileys 仓库 [`v7.2.3` 标签](https://github.com/WhiskeySockets/Baileys/tree/v7.2.3/packages/baileys/src)（下列路径都在 `packages/baileys/src/`
下）、npm registry 上 `@whiskeysockets/baileys@7.2.3` 与 `protococktail@3.1058448691.0` 的元数据和包内容、
[Baileys 文档的会话管理页](https://baileys.wiki/authentication/session-management.md)。

### 8.1 密钥存储

```ts
// Types/Auth.ts:130、143-160、227-230
type SignalDataSet = { [T in keyof SignalDataTypeMap]?: { [id: string]: SignalDataTypeMap[T] | null } }   // null 表示删除
type SignalKeyStore = {
  get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]): MaybePromise<{ [id: string]: SignalDataTypeMap[T] }>
  set(data: SignalDataSet): MaybePromise<void>
  clear?(): MaybePromise<void>
  list?<T extends keyof SignalDataTypeMap>(type: T): AsyncIterable<readonly [id: string, value: SignalDataTypeMap[T]]>
  listIds?<T extends keyof SignalDataTypeMap>(type: T): AsyncIterable<string>
}
type AuthenticationState = { creds: AuthenticationCreds; keys: SignalKeyStore }
```

- 协议库取得 `auth.keys` 后用 `addTransactionCapability` 包一层（`Socket/socket.ts:536`）。这一层对底层存储只调用 `get` 和 `set` （`Utils/auth-utils.ts:229-521`），并在存储实现了 `list`、`listIds` 时原样透传，**不调用 `clear`**。评审时「事务封装只依赖 get 和 set」的结论属实。
- `listIds` 有两处使用：`Signal/libsignal.ts:139-142` 和 `Utils/message-secret-store.ts:433-434`（聊天被清空时找出要删除的 `message-secret` 记录）。`list` 只有 `migrate-auth-state.ts` 使用。所以本设计实现 `get`、`set`、`clear`、`listIds`，不实现 `list`。
- 密钥共 11 种类型（`Types/Auth.ts:112-128`）。本 backend 不解读密钥的值，协议库以后增加类型时不需要改动。
- 协议库自带的文件存储和 SQLite 存储从 JSON 读出 `app-state-sync-key` 时会调用 `proto.Message.AppStateSyncKeyData.fromObject`。从快照恢复的这类值是普通对象，本设计不做这一步转换：协议库只读取它的 `keyData` 字节（`Utils/app-state.ts:67`、`Socket/chats.ts:222`）。

### 8.2 `creds.update`

- 注册方式与其它事件相同：`sock.ev.on('creds.update', update => …)`，`update` 的类型是 `Partial<AuthenticationCreds>`（`Types/Events.ts:30`、`181-186`）。
- 协议库自己也监听这个事件，并把每次更新合并进传给 `makeWASocket` 的那个 `creds` 对象（`Socket/socket.ts:1733-1748`，`Object.assign(creds, update)` 在第 1747 行），所以 `creds` 对象在内存里始终是最新的。
- `creds.update` 和 `connection.update` 都不在事件缓冲的名单里（`Utils/event-buffer.ts:20-34`），两者都是立即送达的，不会出现「`open` 已经送达而更早的 `creds.update` 还在缓冲里」的情况。登录脚本因此在 `open` 时读到的 `creds` 是完整的。

### 8.3 序列化

- `BufferJSON.replacer`（配合 `JSON.stringify`）把 `Buffer` 和 `Uint8Array` 写成 `{ type: 'Buffer', data: <base64> }`；`BufferJSON.reviver` （配合 `JSON.parse`）把它们还原成 `Buffer`，并把「键全是数字、值全是数字」的对象也还原成 `Buffer`（`Utils/generics.ts:20-48`）。两者都从包的根导出，文档要求自定义存储用它们做 JSON 序列化。
- 新建登录状态用 `initAuthCreds()`（`Utils/auth-utils.ts:536-558`，从包的根导出）。

### 8.4 本地类型声明（`src/baileys.d.ts`）要补充的内容

1. `SignalDataTypeMap`：11 个类型名，值在本 backend 里一律声明为 `unknown`；以及 `SignalDataSet`。
2. `SignalKeyStore`：把现在只有 `set` 的声明换成 §8.1 里的四个方法，泛型签名与源码相同，这样同一份实现在本地声明和真实类型下都能编译。
3. `AuthenticationCreds`：`me?: { id?: string; lid?: string; phoneNumber?: string }`，加 `[key: string]: unknown` 索引签名；`AuthenticationState.creds` 改用它。
4. `initAuthCreds(): AuthenticationCreds`。
5. `BufferJSON: { replacer(key: string, value: unknown): unknown; reviver(key: string, value: unknown): unknown }`。
6. `proto.WebMessageInfo.StubType.CIPHERTEXT: number`，只声明用到的这一个成员。
7. 删除 `useMultiFileAuthState`。

### 8.5 与需求不符之处和未能核实的地方

| 事项 | 核实结果 | 本设计的做法 |
|---|---|---|
| CIPHERTEXT 的数值 | 需求写的是 192，**实际是 2**。`@whiskeysockets/baileys@7.2.3` 依赖 `protococktail ^3.1058448691.0`，该包的 `index.d.ts` 里是 `CIPHERTEXT = 2`；仓库 `v7.2.3` 标签和 `master` 的 `packages/proto/WAProto.proto` 也都是 2。按 192 实现的话告警永远不会触发 | 不写死数字，从协议库的枚举读取（§6）。需求 §3.2 已据此修正 |
| 解密失败时协议库的行为 | 协议库先向发送方请求重发，然后把 `messageStubType` 为 CIPHERTEXT 的占位消息交给 `messages.upsert`（`Socket/messages-recv.ts:2371-2485`、`2275`）。「缺少密钥」这一种情况只回送否定确认，不抛出占位消息（`:2372-2375`）| 按需求对抛出的占位消息计数和告警，文案按需求写「丢失」。「缺少密钥」的丢失不会有告警，README 提示用户此时同样可以重新扫码 |
| 登录后密钥写入的时刻 | `open` 之后协议库还会写入自己的 `lid-mapping`、`device-list`（`Socket/socket.ts:1591-1615`）；离线通知也在 `open` 之后才投递，其中包含会话、群发送密钥和应用状态密钥，投递完成时发出 `receivedPendingNotifications: true`（`:1718-1730`）。协议库收到离线结束标记时直接发出这个事件，**不等待离线消息队列处理完**。**哪些密钥对运行时是必需的，无法离线核实** | 登录脚本收到 `receivedPendingNotifications` 后再等 3 秒，或者连接打开后满 15 秒，才取快照（§3 第 4 步）。15 秒的上限保证这个事件没有到来时脚本也能结束，最坏情况等同于在 `open` 时取快照。是否足够只能靠 §7 的真机验证确认 |

## 9. 需要同步更新的文档

`backends/whatsapp/README.md`：

- §3 注册与登录：步骤改为「运行脚本、扫码、粘贴执行 `export` 行、启动 dsh」，并给出成功时的输出；可以用 `DSH_IMI_WHATSAPP_CREDENTIALS='…' dsh --profile <name>` 让它只对这一次启动生效。原 §3.2「凭据保存在哪里」改为说明凭据只存在于环境变量里，提醒不要留在 shell 的历史记录里，不要提交到版本库。§3.3 的恢复步骤改为「重新运行登录脚本，用新的输出替换环境变量后重启 dsh」，不再有删除目录的步骤；440 的说明改为「同一份凭据被两个进程使用」。
- §4 配置：删除 `authDir`；写明凭据只从 `DSH_IMI_WHATSAPP_CREDENTIALS` 读取，YAML 里不需要写凭据。
- §5 启动与验证：启动命令带上环境变量；日志表增加「有消息因为无法解密而丢失」这一条。
- §8 限制与安全注意事项，必须写明：**一份凭据同一时间只能给一个 dsh 进程使用**，两个进程同时使用会互相顶掉连接（440）或产生无法解密的消息；**登录脚本运行期间占用它正在登录的设备身份**，脚本退出之后才使用它输出的凭据；每次运行登录脚本都会新增一台关联设备，重新登录后可以在手机上移除旧的 dsh-imi 设备；**重启后离线期间的消息可能无法解密**，出现告警时需要重新扫码并替换环境变量；环境变量的值会被 dsh 启动的子进程（包括 agent 执行的命令）继承；「登录可能意外失效」一条里关于文件式存储的说法删除。
- 多账号：每个账号各运行一次登录脚本，用各自的环境变量值启动多个 dsh 进程，可以共用同一个 profile。

`backends/whatsapp/docs/design/whatsapp.md`（与新实现矛盾的段落）：

- 文首加一句说明：凭据、密钥和登录输出以本文为准。§0 增加一条决定；§1.2「断线期间到达的消息」补上重启后的情况。
- §2 模块表和依赖方向：删除 `auth.ts` 一行，更新 `config.ts`、`session.ts`、`runtime.ts`、`login/login.ts` 的导出。§2.1：本地声明的清单。
- §3.1：`start()` 的前三步、`connect()` 的参数、终止提示里关于凭据目录的文字。§3.2：第 4 步补充无法解密的占位消息。
- §5：5.1 的键表删除 `authDir`；5.2 整节改为指向本文；5.3 的常量表删除「权限收紧的最小间隔」，增加两个新的常量。
- §6：6.1 的步骤、6.2 的脚本行为、6.3。§8：错误表。§9：关于 `useMultiFileAuthState` 的一行删除。
- §10：第 2、6、9、10 条改写。§11：测试计划里与目录、权限有关的用例。§12：第 4 条（凭据现在来自环境变量，与合同 §8 一致）删除或改写。§13：补充来源。
