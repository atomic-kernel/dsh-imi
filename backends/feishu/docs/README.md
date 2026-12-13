# Feishu backend

> `feishu` 是 dsh-imi 的飞书企业自建应用 backend：只负责长连接事件、入站过滤、
> `@` 判定、引用拼装、窗口固定（`/set-window-here`）、话题路由、分段和串行发送。
> 会话、命令、审批/问卷、preset 由 dsh-imi core 负责。
>
> 协议与取舍见 [protocol.md](protocol.md)；通用接口见
> [backend 合同](../../../docs/design/backend-contract.md)。

## 选择与 profile

- backend 短名：`feishu`。
- 从同一份 dsh-imi 源码创建 profile：

```sh
# 源码方式先安装依赖（仓库根 npm install 会连 devDependencies 里的飞书 SDK 一起装）
cd <dsh-imi源码目录> && npm install
dsh plugin --profile dsh-imi-feishu add <dsh-imi源码目录>
dsh --profile dsh-imi-feishu
```

创建出来的 profile 是完整的；在它的 `cordis.patch.yml` 里写 `backend: feishu`
和下面的配置。一个进程只登录一个飞书应用/机器人；不同应用用不同 profile。

## 安装 SDK（npm 安装时必须手动）

`@larksuiteoapi/node-sdk` **不是** dsh-imi 的运行时依赖，只列在 `devDependencies`：
它的传递依赖 `protobufjs` 带 install script，会让 DSH 的 pnpm 以
`ERR_PNPM_IGNORED_BUILDS` 拒绝 `dsh plugin add`。源码安装时仓库根 `npm install`
已带上 SDK；通过 npm 安装 dsh-imi 后，在已安装包的根目录执行：

```sh
cd ~/.dsh/profiles/<profile>/node_modules/@deepseek-harness-imi/dsh-imi
npm install --include=dev --no-save --no-package-lock @larksuiteoapi/node-sdk@1.73.0
```

- 设置了 `DSH_HOME` 时路径为 `$DSH_HOME/profiles/<profile>/node_modules/...`。
- `--include=dev`：SDK 列在 `devDependencies`，环境设置 `NODE_ENV=production` 时 npm 会
  把它当作已满足而跳过；`--no-save` 不改包的 `package.json`；精确版本 `1.73.0`，
  升级 SDK 前先跑回归。
- 未安装时 `imi_backend_start` 失败并提示：
  `dsh-imi feishu: missing dependency @larksuiteoapi/node-sdk; run "npm install --include=dev --no-save --no-package-lock @larksuiteoapi/node-sdk@1.73.0" in the dsh-imi package directory`
- 升级或重装 dsh-imi 后需要重新执行。

## 应用与凭据

1. 在[飞书开放平台](https://open.feishu.cn/)创建**企业自建应用**；
2. 添加机器人能力；
3. 「事件与回调」→ 使用**长连接**接收事件，订阅 `im.message.receive_v1`；
4. 申请权限并发布应用（至少发消息；读引用需要消息读取权限）；
5. 把机器人添加到群，或私聊机器人。

凭据来自环境变量，backend 不写配置、偏好、日志或磁盘：

```sh
export DSH_IMI_FEISHU_APP_ID='cli_xxx'
export DSH_IMI_FEISHU_APP_SECRET='xxx'
```

变量名可以用 `appIdEnv` / `appSecretEnv` 改成别的名字。缺少凭据时 `start` 直接失败。

### 登录检查

`login/check.mjs` 会换取 tenant token、读取机器人信息，只打印脱敏 App ID、
bot 名称和 `open_id`，不打印 token/secret：

```sh
# 使用环境变量
node backends/feishu/login/check.mjs

# 显式传参（注意 shell history）
node backends/feishu/login/check.mjs --app-id <id> --app-secret <secret>

# Lark 国际版
node backends/feishu/login/check.mjs --domain lark

# JSON / 帮助
node backends/feishu/login/check.mjs --json
node backends/feishu/login/check.mjs --help
```

失败时退出码为 1。详细步骤见 [login/README.md](../login/README.md)。

## 配置

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: feishu
    # Feishu backend 独有配置
    appIdEnv: DSH_IMI_FEISHU_APP_ID
    appSecretEnv: DSH_IMI_FEISHU_APP_SECRET
    domain: feishu             # feishu | lark
    allowedUsers: []           # sender open_id 列表；空 = 不限制
    outboundQuote: none        # none | last-input
    stateFile: ~/.dsh-imi/feishu-state.json
    connectTimeoutMs: 15000
    sendTimeoutMs: 30000
    sendIntervalMs: 250
    # 通用配置
    provider: deepseek-official
    model: deepseek-flash
    permissionPreset: workspace-write
```

- `appIdEnv` / `appSecretEnv`：读取 App ID/Secret 的环境变量名。
- `domain`：`feishu`（默认，`open.feishu.cn`）或 `lark`（`open.larksuite.com`）。
- `allowedUsers`：按 sender `open_id` 过滤，私聊和群聊都生效；空数组 = 不限制。
  **为空时任何群成员都能用 `/set-window-here` 抢走窗口，生产环境建议配置白名单。**
- `outboundQuote`：`none` 普通发送；`last-input` 用 reply 回复最后一条进入 core 的
  入站消息（命令消息不算）；topic 会话总是 reply 以留在话题。
- `stateFile`：已见 `message_id`；原子写入、权限 `0600`。
- `connectTimeoutMs`：等待 WS `onReady` 的上限；超时启动失败。
- `sendTimeoutMs`：一条逻辑消息从调用到完成的总预算。
- `sendIntervalMs`：同一 chat 连续发送的最小间隔，默认 250ms。
- 未知键忽略；`markdown` 首版不改变发送格式（text 消息纯文本）。

## 启动

```sh
export DSH_IMI_FEISHU_APP_ID='cli_xxx'
export DSH_IMI_FEISHU_APP_SECRET='xxx'
dsh --profile dsh-imi-feishu
```

飞书没有 dsh-imi 侧扫码登录；App ID/Secret 就是凭据。启动时会校验凭据、读取
bot `open_id`、建立长连接并等待 ready。

## 行为

- **私聊**：对端发给 bot 的文本消息都进 core。
- **群聊**：只有真正 `@bot` 的消息才进 core。判定依据事件 `mentions` 的
  `id.open_id` 是否等于 bot `open_id`；`@所有人`/@其他人不算。
- **过滤**：忽略 bot/应用消息、非文本、`allowedUsers` 外、bot mention 删除后为空、
  纯附件消息；其他用户的 mention 保留为 `@name` 或原 key；同一 `message_id` 去重。
- **引用**：事件只有 `parent_id`/`root_id`，通过 `message.get` 读取被引用文本，
  拼成每行 `> ` 开头的引用块；读取失败（权限/已删除）省略引用块，只送正文。
  出站引用锚点（`outboundQuote: last-input`）只跟随进入 core 的消息；命令消息
  只可作为固定回执自身的引用。
- **窗口固定**：输出点 = **固定窗口** `{chatId, threadId}`，只有两处写入：启动后
  首条有效输入自动固定（bootstrap，无回执），或任何聊天里的 `/set-window-here`
  命令固定/重固定（有回执）。普通输入不再移动窗口；固定后其它聊天的普通消息
  **静默忽略**（不调用 core、不回复、不提示旧窗口）。不持久化，重启回未固定态。
- **命令**：剔除 `@bot` 后的正文（引用拼装**之前**）trim 后恰好
  `/set-window-here` 才算命令；群聊需要真正 `@bot`。平台引用块不阻碍识别，
  用户手打 `> ` 行属于正文、不算命令；带参数、多余文字、多行、大小写不同
  都按普通输入处理。命令在 `allowedUsers` 之后截获，命中后固定/重固定到该
  聊天（同窗口重复固定也执行）并回执固定文本 `[窗口] 已固定在此处。`，不进入 core。
- **话题**：`thread_id` 是窗口身份的一部分（同群不同话题是不同窗口）；固定在
  话题后，出站用 `reply` + `reply_in_thread: true` 留在该话题——重固定后即使
  尚无新输入，也以命令消息作路由锚点，避免落回群主时间线；reply 失败降级
  `message.create`（可能落到主时间线）。
- **发送**：core 串行调用 `send`（上次 settle 后才发起下次）；backend 为顺序
  async 实现：按 9000 字符无损分段（不拆代理对/CRLF，尽量按换行切，footer
  最后一行放得下时整体保留）。同一逻辑消息的分片连续发送；调用顺序即物理
  气泡顺序。core 的 `send` 与固定回执共用同一条内部串行链，不会并发调用平台
  API；回执是单次投递（超时复用 `sendTimeoutMs`），失败/超时只记日志、
  不回滚固定、不重试。
- **失败**：业务错误/网络/超时返回 `false`，由 core 发
  `[发送失败] 消息未送达。`；不自动重放。
- **停止**：`stop` 后不再调用 core、不再回执；串行链上未开始/在途的 `send`
  以 `false` 结束，并等待链排空（有界）；关闭 WS。

## 限制与建议

- **权限/发布是前置条件**：事件订阅、scope、应用发布、机器人入群缺一不可。
  引用读取需要 `im:message:readonly`，群消息读取可能还需要 `im:message.group_msg`；
  权限不足时引用降级。
- 首版只支持文本；图片、文件、语音、富文本 `post`、interactive card、
  card.action 回调、流式过程卡、多 bot、斜杠面板都不支持。`/set-window-here`
  也只识别纯文本消息（富文本 `post` 不截获）；窗口固定不持久化。
- 飞书频率限制约 5 条/秒/chat；dsh-imi 默认 `outputIntervalSec=0` 且工具卡可见，
  多工具回合容易撞限流。建议 `/show-tools ^$ 0` 或 `/output-interval <秒>` 聚合。
- 事件处理必须 3 秒内返回；backend 只做快速过滤，引用读取/投递异步执行。
- SDK 的 WS 生命周期/停止/重连需要真实联调；升级 SDK 前先跑回归。
- 真机联调需要企业自建应用、权限发布和测试群；不纳入自动化测试。

## 测试

```sh
node --test backends/feishu/tests/*.test.mjs
```

测试全部通过注入 fake SDK/API 运行，不访问真实飞书、不绑定全局 core 端口、
不写凭据。覆盖配置、WS 生命周期、私聊/群 mention、引用降级、话题、窗口固定/
重固定/静默忽略/命令识别/回执串行与失败、异步入站保序、去重、分段顺序、发送
错误、`stop`。

## 相关文档

- [协议与取舍](protocol.md)
- [登录/检查指导](../login/README.md)
- [backend 合同](../../../docs/design/backend-contract.md)
- [命令与配置](../../../docs/requirements/commands-and-config.md)
