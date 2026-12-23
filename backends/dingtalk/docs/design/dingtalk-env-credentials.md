# dingtalk backend 变更设计：凭据环境变量改名与群聊 @机器人 剔除

> 状态：已评审通过。评审要求的两处调整（`@名字` 前面的边界；后面的边界与核心解析斜杠命令的分隔符一致）已并入 §3 和 §6。
> 依据：需求变更 v2 的 §3.3（下文简称「需求」）、
> [backend 合同](../../../../docs/design/backend-contract.md)、[backends/README.md](../../../README.md)、
> [dingtalk.md](dingtalk.md)（现有设计，下文的章节号都指它）。
> 本次改动很小，本文只写变化的部分；没有提到的行为以 dingtalk.md 为准，保持不变。

## 0. 概要

三件事：凭据环境变量的默认名改为 `DSH_IMI_DINGTALK_ID` / `DSH_IMI_DINGTALK_SECRET`；新增可选的环境变量
`DSH_IMI_DINGTALK_USER_NAME`；设置了它时，从群聊正文里剔除 `@名字`。钉钉本来就从环境变量读凭据、运行时不写磁盘，
登录与运行也不共用存储代码（它没有登录脚本，只有一个不写文件的凭据检查脚本），需求的其余几条对它没有额外改动。

## 1. 改动范围

| 文件 | 改动 |
|---|---|
| `src/config.ts` | 修改：`DEFAULT_CLIENT_ID_ENV` / `DEFAULT_CLIENT_SECRET_ENV` 的值改为新名字（常量名不变）；新增常量 `USER_NAME_ENV`；`BackendConfig` 新增 `botName: string \| null`；`parseConfig` 读取它 |
| `src/inbound.ts` | 修改：新增并导出 `stripBotMention(text, botName)`；`parseInbound` 增加第二个参数 `botName`（默认 `null`），群聊正文先剔除再去掉首尾空白；`Inbound.body` 的注释 |
| `src/runtime.ts` | 修改：一处调用改成 `parseInbound(data, config.botName)` |
| `login/check.ts` | 修改：开头注释里的变量名。代码不用改，它引用的是常量 |
| `tests/config.test.ts`、`tests/inbound.test.ts`、`tests/runtime.test.ts` | 修改：新增 §6 的用例；现有用例的预期不变，其中「@ 文本原样保留」的用例在标题里写明未设置名字 |
| `tests/helpers.ts` | 修改：`fakeConfig` 补上默认的 `botName: null` |
| `README.md`、`docs/design/dingtalk.md` | 修改：见 §7 |

不新增、不删除文件。`src/index.ts`、`src/util.ts`、`src/outbound.ts` 不改；`tests/index.test.ts` 与
`tests/login-check.test.ts` 也不改，它们通过常量引用变量名，自动跟随。同目录的 `*.js` 是构建产物，重新构建即可。

保持不变的行为：连接与重连、ACK、去重、白名单、Webhook 校验、引用拼装、`/set-window-here` 的识别与回执、发送、
停止；`clientIdEnv` / `clientSecretEnv` 两个配置键及其校验；凭据缺失时的报错方式。
**未设置 `DSH_IMI_DINGTALK_USER_NAME` 时，交给核心的文本与现在逐字节相同。**

## 2. 环境变量

| 变量 | 必填 | 名字的来源 | 读取规则 | 缺失或写错时 |
|---|---|---|---|---|
| `DSH_IMI_DINGTALK_ID` | 必填 | 配置键 `clientIdEnv` 的默认值 | 去掉首尾空白后必须非空 | `start` 抛错，信息里有变量名（现有行为） |
| `DSH_IMI_DINGTALK_SECRET` | 必填 | 配置键 `clientSecretEnv` 的默认值 | 同上 | 同上 |
| `DSH_IMI_DINGTALK_USER_NAME` | 可选 | 固定的名字，没有对应的配置键（需求 §3.5 不新增配置项） | 去掉首尾空白，结果是空串就当作未设置（`botName` 为 `null`）；此外不做任何校验 | 不抛错、不记日志，只是不剔除 |

- 三个变量都只在 `start` 时由 `parseConfig` 从 `process.env` 读一次，运行期间不再读；修改后要重启 dsh。
- `DSH_IMI_DINGTALK_USER_NAME` 的值是机器人在钉钉里的显示名，也就是开发者后台「应用能力 > 机器人」里填写的机器人名称。
  没有任何接口可以校验它，所以写错时无法发现：表现与未设置相同，`@名字` 留在正文里。
- 字段叫 `botName` 而不是 `userName`，是为了不与消息的发送者混淆。
- 旧名字 `DSH_IMI_DINGTALK_CLIENT_ID` / `DSH_IMI_DINGTALK_CLIENT_SECRET` 不再被读取，也不做回退：只设置了旧名字时
  `start` 失败，报错信息里写的是新名字，用户照着改名即可。核心的 `tests/`、其它 backend 和两份主 README 都没有
  引用旧名字（已检索），不需要同步。

## 3. 入站处理顺序

`onCallback` 的步骤不变：ACK → 解析 → `errorMessage` → 去重 → `parseInbound` → 白名单 → Webhook 校验 → `dispatch`。
变化只在 `parseInbound` 的第 5 步，以及由此确定的先后顺序：

1. `parseInbound` 的前 4 步不变：会话类型、群聊要求 `isInAtList === true`、只收文本消息、丢弃机器人自己的消息。
2. **群聊且 `botName` 不是 `null` 时，从 `text.content` 里剔除所有命中的 `@名字`**（规则见下表）。私聊，或者
   `botName` 为 `null` 时，跳过这一步。
3. 去掉正文首尾的空白；结果为空、没有媒体且引用也没有内容就丢弃这条消息。这是现有的「只 @ 不说话就丢弃」规则，现在对「只 @机器人 不说话」
   同样成立。
4. `dispatch` 不改，顺序是：先判断正文是否恰好是 `/set-window-here`（是就固定窗口并发回执，不调用 `input`），
   再做窗口过滤，最后调用 `input`。它拿到的 `inbound.body` 已经是第 3 步的结果，所以群里发 `@名字 /set-window-here`
   会被识别成命令。
5. 引用块由 `repliedMsg` 单独生成，不做剔除；交给核心的仍是 `quote + body`。

剔除规则（需求 §3.3）。例子里的名字默认是 `bot`，另行注明的除外；结果是指剔除并去掉首尾空白后的正文：

| 规则 | 例子 |
|---|---|
| 只在群聊执行；大小写敏感；按字面匹配，名字里的正则特殊字符也按字面处理 | `@Bot 你好` 不变；名字是 `a.b+c` 时，`@a.b+c 你好` 变成 `你好`，`@axb+c 你好` 不变 |
| `@名字` 后面必须是文本结尾或空白字符才算命中。空白的范围是正则的 `\s`，与核心解析斜杠命令时的分隔符相同，包含全角空格、不间断空格等 Unicode 空白 | `@bot 你好`、`@bot\u3000你好`（全角空格）、`@bot\n你好` 都变成 `你好`；`@bot2 你好`、`@bot，你好` 不变 |
| `@名字` 前面不能紧跟字母、数字、汉字或下划线，否则不算命中 | `foo@bot`、`a@bot.com`、`请@bot 看这个` 都不变 |
| 删除所有命中的片段，保留其他人的 @；之后去掉正文首尾的空白，中间的空白不折叠 | `@bot 你好 @bot @张三` 变成 `你好  @张三`；`foo@bot @bot` 变成 `foo@bot`；`看 @bot 这个` 变成 `看  这个` |

后面的边界与核心解析斜杠命令的做法一致（`src/input/slash.ts` 里的 `SLASH` 正则）：客户端在自动补全 @ 之后可能插入
全角空格、不间断空格或窄空格，`\s` 把这些都当作分隔符，紧跟其它字符（数字、下划线、汉字、标点）的则不算命中。
前面的边界是为了不改动邮箱、账号名这类文本：没有它时 `a@bot.com` 会变成 `a.com`，并被原样交给模型。

实现是 `inbound.ts` 里的一个纯函数：

```ts
/** 删除正文里所有 `@botName`（前面不能紧跟字母、数字、汉字或下划线，后面必须是结尾或空白）；botName 为 null 时原样返回。 */
export function stripBotMention(text: string, botName: string | null): string {
  if (botName === null) return text
  const escaped = botName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return text.replace(new RegExp(`(?<![\\p{L}\\p{N}_])@${escaped}(?=$|\\s)`, 'gu'), '')
}
```

- `\p{L}` 包含汉字，`\p{N}` 是数字，再加上 `_`，正好是前面那条边界排除的四类字符，用否定后行断言 `(?<!…)` 表达；
  后面用先行断言 `(?=$|\s)`，没有 `m` 标志时 `$` 只匹配文本结尾。
- 两个断言都不消耗字符：命中片段后面的空白留在正文里，正文首尾的空白由下一步的 `trim()` 去掉
  （`\s` 与 `trim()` 覆盖的是同一组空白字符），中间的空白原样保留。
- `parseInbound(message, botName = null)` 里：`const body = (group ? stripBotMention(content, botName) : content).trim()`。
  第二个参数的默认值就是「未设置」，所以现有的调用和测试都不用改。
- 正则每收到一条群聊消息时构造一次。转义之后，任何名字（包括含换行、孤立代理项的）都不会让构造失败（已用 Node 验证），
  所以名字写得再奇怪，也不会让回调处理抛出异常。

## 4. 运行时的数据流

- `start` 时 `parseConfig` 从 `process.env` 读入凭据和 `botName`，放进冻结的 `BackendConfig`，它只存在于 runtime 的闭包里。
  Client ID / Client Secret 只用来构造 SDK 的 client（dingtalk.md §4.1），`botName` 只传给 `parseInbound`。
- 运行期间只保存在内存里的状态：`config`、固定窗口、去重集合。本次改动没有增加状态，也没有增加任何文件读写；
  钉钉 backend 本来就不调用写磁盘的接口。
- 重启后：凭据和 `botName` 重新从环境变量读取；固定窗口和去重集合清空（与现在相同）。
- 登录脚本：钉钉没有登录脚本。`login/check.ts` 是凭据检查脚本，输出不变（成功时 `OK: clientId=…`、退出码 0；失败时
  输出状态码和错误信息、退出码 1），默认读取的变量名随常量变成新名字。它不读 `DSH_IMI_DINGTALK_USER_NAME`，
  不写任何文件（一直如此）。

## 5. 错误处理

| 情况 | 行为 | 用户怎样知道 |
|---|---|---|
| 缺少 `DSH_IMI_DINGTALK_ID` 或 `DSH_IMI_DINGTALK_SECRET`（包括只设置了旧名字） | `start` 抛错，信息里有变量名 | 插件加载失败 |
| `DSH_IMI_DINGTALK_USER_NAME` 未设置或全是空白 | 不剔除，与现在一致 | 没有异常 |
| 名字与实际不一致 | 不校验、不抛错、不记日志；没有命中的片段就原样保留 | `@名字` 留在 DSH 看到的文本里，与未设置时相同 |
| 群聊消息剔除后正文为空（且没有媒体、引用） | 丢弃：不调用 `input`，不固定窗口，不记日志 | 没有 |

其余的失败路径与 dingtalk.md §9 相同。

## 6. 测试计划

对应需求 §5 的两条：第 5 条（钉钉按 §3.3 实现并通过测试，包括「名字不匹配时不剔除、不影响启动」）和第 6 条
（`npm test` 与 `npm run test:l4` 不劣于变更前）。第 2 条（运行时不写磁盘）不受影响，本次没有新增任何 I/O。
「不影响启动」分两层验证：`parseConfig` 对任何名字都不抛错；`runtime.start()` 在名字不匹配时照常返回。

`tests/config.test.ts` 新增：

- 两个默认变量名就是 `DSH_IMI_DINGTALK_ID` 和 `DSH_IMI_DINGTALK_SECRET`（用字面量断言）。
- `DSH_IMI_DINGTALK_USER_NAME` 有值时，`botName` 是去掉首尾空白后的值；未设置、空串、全是空白时是 `null`；
  含正则特殊字符时原样保留。任何取值都不抛错，其它字段不受影响。

`tests/inbound.test.ts` 新增（直接调用 `parseInbound(message, name)`）：

- 群聊：`@bot 你好 @张三` 得到 `你好 @张三`；`@bot a @bot` 得到 `a`；§3 表格里的每个例子各断言一次，
  其中 `foo@bot`、`a@bot.com`、`@bot2`、`@botX 你好`、`@bot，你好` 断言正文不变。
- Unicode 空白：`@bot` 后面是全角空格（`\u3000`）、不间断空格（`\u00a0`）、窄空格（`\u202f`）、换行时都算命中。
- 直接调用 `stripBotMention`：只删除命中的片段，不去掉首尾空白，其他人的 @ 保留；`botName` 为 `null` 时原样返回。
- 只在群聊执行：私聊里的 `@bot 你好` 原样保留。
- 未设置名字：现有的「`@` 文本原样保留」用例保留，标题写明未设置名字。
- 剔除后为空：群聊只发 `@bot` 时返回 `null`；未设置名字时，同一条消息不被丢弃。
- 引用拼装（backends/README.md §6）：群聊的引用回复里，正文里的 `@bot` 被剔除，引用块里的 `@bot` 保留，
  交给核心的文本是 `> @bot 被引用的话\n继续`。

`tests/runtime.test.ts` 新增（`startHarness(t, { config: { botName: 'bot' } })`）：

- 群聊的 `@bot 你好 @张三` 进入 `input` 时是 `你好 @张三`。
- 入站过滤（backends/README.md §6）：群聊只发 `@bot` 时不调用 `input`，窗口也不固定。
- 窗口固定（backends/README.md §6）：群里发 `@bot /set-window-here`，不调用 `input`，回执发到这个群的 Webhook，
  之后的 `send` 发往这个群，原来那个窗口里的消息被忽略；`@bot` 与命令之间是全角空格或不间断空格时同样被识别。
- 名字不匹配：`botName` 设为 `other` 时 `start()` 照常返回，群聊的 `@bot /set-window-here` 作为普通输入原样
  进入 `input`，没有回执。

现有的用例都不设置名字，预期不变。

## 7. 同步更新的文档

`backends/dingtalk/README.md`：

- §3 第 5 步的 `export` 示例、§4 的 YAML 示例和配置表、§5 的 `export` 示例：改成新的变量名。
- §1 的「群聊」一行和窗口规则、§8 的第二和第三条：从「不剔除 @ 文本」改成「设置了 `DSH_IMI_DINGTALK_USER_NAME`
  时剔除，未设置时按原样处理」；说明剔除规则、机器人名称在哪里看、写错的后果，以及设置之后可以在群里发
  `/set-window-here`。§3 第 5 步和 §4 补充这个变量的说明。
- §4 在配置表之后列出本 backend 读取的三个环境变量；§5 补充在启动命令里直接传入凭据的写法和多账号（多个窗口）
  的用法（需求 §4）。

`backends/dingtalk/docs/design/dingtalk.md`：

- 开头的状态说明；§1 里 `/set-window-here` 的一条；§3 的模块清单和表格中 `config.ts`、`inbound.ts` 的职责与导出；
  §4.1 第 6 步；§4.2 第 5 步；§4.3 的「剔除」一段；§4.5 的第一条。
- §6 配置表的默认值和 §7 第 5 步的变量名；在 §6 补一句 `DSH_IMI_DINGTALK_USER_NAME`。
- §9 错误处理表补一行；§10 里「群聊正文是否包含 @机器人名称」一行；§11 里入站过滤、引用拼装与窗口固定三行的测法，
  以及「配置」「剔除 @机器人」两条；§12 的第一条（剔除 @机器人 现在在设置了名字时实现）；真机验证的第 1 项。

不需要改的：`docs/research/dingtalk.md`（调研的事实没有变化）；`backends/README.md`（没有写钉钉的变量名）；核心的
代码与测试。仓库的两份主 README 已经按新的变量名写好，本 backend 的改动不涉及它们。CHANGELOG 是否添加由维护者决定。
