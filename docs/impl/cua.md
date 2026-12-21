# Computer Use（cua）与 `/cua`：开关走 web 同款通路，provider 分组运行时引用（实现设计）

> 依据：[命令与配置](../requirements/commands-and-config.md) 的 `/cua` 一节与 §6 偏好文件、
> [审批与问卷](../requirements/interactions.md) §3.1、[架构](../design/architecture.md) §4/§5；
> DSH 事实见研究记录 [dsh-cua](../research/dsh-cua.md)（行清单、volatile 开关、User Questions 审批、
> `approvalTimeoutMs`、config editor）与 [dsh-profile-resolution](../research/dsh-profile-resolution.md)。
> 状态：已开发，`npm run build`、`npm run typecheck:test`、核心套件通过；真实 rc.4 上的验证见 §6。
> 纪律：零 DSH import（loader/configEditor/effect 全部经 ctx 注入）；dsh-imi 不自己改写 profile 的
> `cordis.patch.yml`（开关经宿主 config editor 写入）；bundle 层只声明开关载体行 `ui-cua`，不复制其余 cua 行。

## 1. 目标与边界

给 dsh-imi 的进程装上 DSH 的“操作电脑”（cua）能力，并提供三个**相互独立**的开关：

| 开关 | 对应 Web | 落点 |
|---|---|---|
| `/cua on\|off` | Computer use 插件开关 | `ui-cua` 行的 volatile `enabled`，覆盖项在 profile 的 `cordis.patch.yml` |
| `/cua system-input on\|off` | “允许请求使用系统鼠标和键盘” | `ui-cua` 行的 volatile `blockSystemInput`（取反），同上 |
| `/cua danger-full-access on\|off` | 无 | `~/.dsh-imi/cua.json`；dsh-imi 的问卷应答者代答 cua 确认 |

两条约束：开关按 **web 的做法**持久化（前两个开关是 `ui-cua` 行的配置，经宿主 config editor 写进 profile 自己的
`cordis.patch.yml`）；挂载**不复制** `cua.patch.yml`，provider 分组像 preset 声明一样在启动时从安装的 DSH 引用。

**不做**：自建审批 UI；`requireSystemInputApproval`/`allowedApps` 等 provider 配置项；预览/动画行的取舍（照上游
原样挂，无观看者时它们本身是惰性的）；对 profile 自己声明的 `cua-runtime` 分组的接管。

## 2. 设计

```text
bundle 层（cordis.patch.yml）
  - id: ui-cua  name: '@deepseek-ai/dsh-cua'  disabled: !!js <非 darwin/win32>   ← 开关载体行，与 dsh-web-app 同一行

启动（lifecycle：presets → cua → session → interactions → input）
  cua.init()
    ├─ 读 ~/.dsh-imi/cua.json（缺省 dangerFullAccess=false，同 Web）
    ├─ 能力检查：loader 能在根树挂行、有 effect、有 configEditor、ui-cua 行已声明；缺一即不可用（warn 一次）
    ├─ 定位并解析 cua.patch.yml → 取 cua-runtime 分组行（loader 里已有同名分组 ⇒ 不挂，warn 一次）
    ├─ 叠加 dsh-imi 取值：cua-windows / cua-macos .config.approvalTimeoutMs = false
    ├─ ctx.loader.create(cua-runtime)                      （loader 根树 = 内存树，不落盘）
    └─ ctx.effect(() => ctx.loader.remove(cua-runtime))    （分组行与 dsh-imi 插件同寿）

/cua on|off、/cua system-input on|off
  → ctx.get('configEditor').edit(uiCuaEntry, current => ({ ...current, enabled | blockSystemInput }))
    与 dsh web 的开关同一条通路：宿主校验、把覆盖项写进 profile 的 cordis.patch.yml
    （- id: ui-cua / name: "@deepseek-ai/dsh-cua" / config: {...}）、在进程内原地应用（volatile，不重挂）；
    enabled 翻 false 时 cuaEnabled 撤回，cua-runtime 分组把子行从树里移除，翻回 true 再加回
  → 读取：ui-cua 行的原始配置，缺失取 DSH 默认值（enabled=true，blockSystemInput=true）

/cua danger-full-access on|off
  → 只写 cua.json；interactions 的 user-questions 应答者在主 agent 的请求**整批都是 `cua-*` 题**时直接代答：
     审批题选 intent.approve（应用访问 = “本次会话允许”，系统键鼠 = 允许），首次使用提示选唯一选项 Got it；
     其它请求照常进问卷队列

审批类问卷（intent.kind === 'approval'）
  → 不显示 `/reply <自定义回答>` 行、不接受 /reply：自由文本到 cua 那里只算“没选任何选项”，会被当成拒绝
```

provider 行上**不写** `blockSystemInput`，让 `ui-cua` 的偏好通路生效（它会在开关变化时刷新模型工具）。
`approvalTimeoutMs: false` 写在 provider 行上：超时只在挂了 `ui-cua` 的 profile 里生效，而 dsh-imi 没有
Web 的倒计时卡片，不关掉就是 30 秒后自动拒绝。

## 3. 关键决策与被否方案

1. **开关载体行 `ui-cua` 声明在 bundle 层，其余 cua 行运行时引用。** 宿主 config editor 只编辑“某个 profile 层里
   声明过”的行（`config-editor/src/index.ts:225`），运行时挂在内存树上的行它拒绝；而 dsh web 的 `ui-cua` 本身
   就声明在 bundle 层（dsh-web-app 的 cua.patch.yml）。所以“开关按 web 来”要求这一行在 dsh-imi 的 bundle 层，
   而 provider 分组（6 个子行、平台门禁、各行的配置）仍是每次启动从安装的 DSH 读取，DSH 升级无需同步。
   被否：首次启动用 `configEditor.insert` 把 `ui-cua` 写进用户的 profile——`insert` 不能带 `disabled`（Linux 上
   会得到一个启用的 `ui-cua`），且会在用户文件里留下过期副本；bundle 层放一个 dsh-imi 自有的惰性配置行——
   yml 形状与 owner 要求的 `ui-cua` 行不同，且多一份状态。
2. **前两个开关不存偏好文件。** 它们是 `ui-cua` 行的配置，由宿主写进 profile 的 `cordis.patch.yml`，重启后保持；
   `~/.dsh-imi` 只存 `dangerFullAccess`。dsh-imi 自己不改写该文件。
3. **profile 已声明 `cua-runtime` 分组 ⇒ 不挂第二份，开关仍可用。** `computerUse` 是独占槽位，第二份 provider
   会报错；开关是 `ui-cua` 行的配置，对 profile 自己的分组同样生效，只是确认超时由该文件负责。
4. **分组行的寿命跟随 dsh-imi 的 fiber**（`ctx.effect`），与 preset 注册的 disposer 同一机制；effect 登记与挂载在
   同一个事务里：登记失败（如 fiber 在挂载途中被卸载，cordis 抛 `INACTIVE_EFFECT`）就把挂上的行收回。
   `ui-cua` 行不随 dsh-imi 卸载（它是 bundle 行）。
5. **“不再询问”只用应答者一个机制**（`cua-mcp` 的 `DSH_CUA_CONSENT=allow` 同法）。被否：provider 行
   `requireSystemInputApproval: false`——它是普通（非 volatile）字段，切换要重启 provider 行，而且管不到
   应用访问确认（DSH 没有自动放行应用访问的配置项）。没接管 cua（不可用）时 `dangerFullAccess()` 恒为 false。
6. **代答只认 `cua-*` 且整批可代答的请求。** 被否：只看 `intent.kind === 'approval'`——会把将来任何宿主
   审批类提问也一并放行；“danger-full-access 只针对 cua”是需求原文。
7. **三个写法统一门禁**（运行中 / 压缩中拒绝，文案同 `/preset`）：关掉 `enabled` 会当场撤回模型正在用的工具；
   单独放行 `danger-full-access` 要多一条规则，而它运行中几乎没有可切换的时机（确认出现即进入交互模态，
   命令本就不执行）。
8. **可用性只有两种状态**：`ok` / `unavailable`（安装里没有 `dsh-web-app`、声明形状不符、宿主不能挂行或没有
   config editor、`ui-cua` 行缺失或在本平台被禁用、分组挂载失败）。用户只需要知道“不可用”，原因进 warn 日志；
   平台禁用是 Linux 上的常态，不 warn。
9. **共用上游文件读取**：把 presets 里的安装锚点 + `!!js` 解析提成 `src/upstream.ts`
   （`resolveDshFile` / `parseLoaderYaml` / `readInsertRows`——后者是“单元素 patch 文档的 insert 列表”这段
   preset 与 cua 共用的前言），`resolvePresetYml` 成了薄包装，测试面不变。
10. **`getDangerFullAccess` 是 interactions 的可选依赖（缺省 `false`），`cua` 是 input 的必需依赖**：
    前者是策略钩子，问卷转发的核心行为不依赖它；后者是 `/cua` 的唯一实现，按 input 既有的 fail-fast 表校验。

## 4. 逐文件改动

- `cordis.patch.yml`：`insert` 列表加开关载体行 `ui-cua`（带上游的平台 `disabled` 表达式与说明注释）。
- `src/upstream.ts`（新）：`parseLoaderYaml`、`readInsertRows`、`resolveDshFile`（从 `presets/index.ts` 提出）。
- `src/presets/index.ts`：改用上述函数，其余不变。
- `src/cua.ts`（新）：`readCuaPatch`（形状校验：一个 insert，含 `ui-cua` 与 `cua-runtime`）、`cuaGroupRow`
  （取分组行并叠加 `approvalTimeoutMs: false`）、`createCuaController({ ctx, logger, prefsDir?, readPatch? })`
  → `{ init, status, set, dangerFullAccess }`；`set` 对前两个开关调 `configEditor.edit`。
- `src/window/prefs.ts`：`CUA_DEFAULTS`、`CuaPrefs { dangerFullAccess }`、`parseCua`、`PrefsStore.readCua/writeCua`。
- `src/host.ts`：`LoaderRowOptions`、`LoaderEntry`、`LoaderService.create/remove`、`ConfigEditorService.edit/entries`。
- `src/interactions/parse.ts`：`AskUserQuestionItem.id/intent`、`QuestionAnswer`、`isApprovalQuestion`、
  `autoAnswerCua`；审批类题的 `/reply` 回 null。`texts.ts`：审批类题不出 `/reply` 行、指导气泡
  `请回复选项序号；/esc 拒绝。`。`index.ts`：`getDangerFullAccess` 钩子 + 代答分支。
- `src/input/slash.ts`：`parseCuaArgs`。`command-catalog.ts`：`cua` 条目（`preset` 之后）。
  `texts.ts`：`CUA_RUNNING`、`CUA_USAGE`、`CUA_UNAVAILABLE`、`cuaStatus`、`cuaValue`。
  `commands.ts`：`cua` handler，加入两组门禁。`index.ts`：`cua` 依赖。
- `src/lifecycle.ts`：`createCuaController`（必需工厂）在 presets 之后、session 之前 `init()`；
  `getDangerFullAccess` 接 interactions，控制器接 input。`src/index.ts`：MODULES 加工厂。

## 5. 测试

- `tests/cua.test.ts`：`cuaGroupRow` 的落点与 `!!js` 透传；`readCuaPatch` 对真实形状的解析与四种非法形状；
  `parseCua`/`readCua`/`writeCua` 往返与损坏回退（只含 `dangerFullAccess`）；init 的挂载、偏好读取、effect
  卸载、经 `DSH_INSTALL_DIR`/`profileContext` 锚点解析、六种不可用（无声明 / 声明非法 / loader 无 API /
  无 effect / 无 configEditor / 载体行缺失）、profile 已声明分组时不挂、effect 登记失败与挂载失败的回收、
  平台禁用；`set` 对前两个开关走 `configEditor.edit`（累积该行已有配置）、`dangerFullAccess` 只写 cua.json、
  写盘失败后缀、宿主拒绝时抛错且状态不变。机器上装有 DSH 时顺带用生产代码解析真实安装的 `cua.patch.yml`。
- `tests/interactions-cua.test.ts`：`autoAnswerCua` 的取值与放行边界；开关开/关、其它 agent、非 cua 题、
  混合批次照常转发；审批类题的提示文案、`/reply` 无效、序号作答、`/esc` 取消。
- `tests/cua-command.test.ts`、`tests/input-slash.test.ts`、`tests/input-gate.test.ts`：`/cua` 的状态、
  三种设置、写盘失败后缀、用法错误、不可用、宿主拒绝、门禁；`parseCuaArgs` 的正反例（含原型链上的键名）。
- `tests/input-helpers.ts` / `tests/helpers/acceptance-host.ts` / `tests/foundation-lifecycle.test.ts`：
  fake cua、装配顺序与接线断言；`/help` 字节级清单（`golden-texts.ts`、`input-texts.test.ts`）加 `/cua` 行。

## 6. 真实 DSH 验证（rc.4）

脚本（仓库外）`%TEMP%\dsh-cua-research\verify-cua-web-style.mjs`：`node --expose-internals` 下起真实的
`Context` + `cordis-plugin-loader` 的 `Loader` + `ConfigEditor` + app-boot 的根 include，bundle 层用仓库里
**真实的** `cordis.patch.yml` 的 `ui-cua` 行，在一个 `inject: ['loader']` 的插件里用**生产代码**
`dist/src/cua.js` 跑完整流程，断言全部通过、warn/error 日志 0 行：

- 挂载后 loader 里是 `include:ui-cua`（bundle 行）+ 根树上的 `cua-runtime` 与 6 个子行；`cua-macos` 在 win32 上
  disabled；`cuaInputPreference.blocked.get() === true`（默认拦截系统键鼠）。
- `/cua off`（`set('enabled', false)`）后 profile 的 `cordis.patch.yml` 多出
  `- id: ui-cua / name: "@deepseek-ai/dsh-cua" / config: { enabled: false }`，provider 行被分组移除；
  `/cua system-input on` 在同一覆盖项里累积 `blockSystemInput: false`；`/cua on` 后 provider 行恢复。
- `/cua danger-full-access on` 只写 `cua.json`（`{ "dangerFullAccess": true }`），yml 不变。
- 插件 fiber 卸载后只剩 `include:ui-cua`；重新 init 的控制器从 yml 读回已保存的开关。

**未验证**：真实 dsh 进程里的端到端（profile 目录作为 importer 的解析拦截、与 dsh-base 服务一起时
`cua-windows` 真正激活、模型实际调用 cua、IM 里的确认往返）。已知限制：profile 若同时捆绑
`@deepseek-ai/dsh-web-app`，`ui-cua` 会声明两次，此时 config editor 拒绝编辑（dsh-imi 的 profile 不含 web bundle）。

## 7. 文档同步

- `docs/requirements/commands-and-config.md`：命令表、running gate 行与压缩门禁句、`/help` 清单、
  `/cua` 一节、§6 偏好文件（`cua.json` 只含 `dangerFullAccess`）。
- `docs/requirements/interactions.md` §3.1：审批类题没有 `/reply`。
- `docs/design/architecture.md` §4/§5：cua 的边界（bundle 载体行 + 运行时分组 + web 同款开关）与安全提醒。
- `README.md` / `README.en.md`：命令清单、命令说明、偏好文件、限制；`CHANGELOG.md`：新增条目。
