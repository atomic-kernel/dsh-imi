# DSH / dsh-tui 窗口与偏好研究

> 研究记录，按 dsh-tui v0.21.3（TUI = /tmp/dsh-TUI）与 DSH dsh-v0.4.0-alpha.1（DSH = /tmp/dsh-tag）核验（2026-12-24）；
> 行号对应各自 tag checkout。路径缩写见 [README](README.md)。
> 结论概述：三层状态、空会话不物化、`--resume` 读 `resume.txt`、崩溃重试读 `last-run.json`、默认 cwd 取 git
> worktree root、`session-mounts.json` 防并发挂载均成立（见文末「版本沿革」）。
> 本文只描述 DSH/dsh-tui 的行为，不是 dsh-imi 的设计；最终设计见 [design](../design/README.md)。

## 1. 三层状态

dsh-tui 没有持久化的“窗口设置对象”，实际分三层：

| 层 | 内容 | 生命周期 |
|---|---|---|
| 进程内存 | provider / model / effort / cwd / permission 的当前快照 | 进程退出即丢 |
| `~/.dsh-tui/*.json` | model / effort / permission / preset 等用户偏好 | 跨进程保留，用户级共享 |
| 会话日志 + header | 会话实际使用的 model / cwd / permission / effort | 由 DSH 持久化，会话级 |

关键点：

- 偏好文件只是**下一次新会话/启动的默认值**，不是活动会话的实时状态。
- 活动会话的 model/effort/permission 写在会话事件里（`model/selection`、`permission/preset` 等）。
- 窗口 A 改 model：改 A 的会话 + 共享偏好；窗口 B 的 live 会话不变，只在下一次新建会话时读到 A 的最后选择。
- 所以“共享偏好”只会串新会话的默认值，不会覆盖另一个窗口正在跑的会话。

## 2. 普通启动、resume 和空会话

- 普通启动 = 新进程 + 新会话；不自动 resume 上一次会话。
- 只有显式 `--resume` 才恢复；裸 `--resume` 读 `~/.dsh-tui/resume.txt`。
- `resume.txt` 只在显式 `--resume`、`/restart`/`/update`、退出时写；普通启动不读。
- 崩溃重试是例外：launcher 读 `last-run.json` 并注入 `DSH_TUI_RESUME_SESSION`。

空会话为什么不会越攒越多：

1. DSH JSONL 持久化是懒物化：`ctx.agents.create` 只在内存登记，第一次 append/flush 才落盘。
2. DSH 的 `session-projection-cache` 会在 `session/created` 时强制 flush；普通插件不拦就会写 header-only JSONL。
3. dsh-tui 在 `sessions.enter` 阶段把 `writer.flush` 换成 `guardedFlush`，并过滤初始 policy 事件；空会话不物化。
4. `/resume` 视图按 `hasPrompt` 过滤；即使磁盘上有 header-only 会话，也不显示。
5. 新建/换目录操作对旧会话只 dispose，不 delete、不 GC；未物化的会话直接消失。

证据：`DSH/packages/session/session-persistence-jsonl/src/index.ts:348-352`（懒物化注释）、`:486-524`（create 只登记
不落盘）、`:660`（`flush()`）、`:1143`（首次 append 物化）；
`DSH/packages/session/session-projection-cache/src/index.ts:252-253`（`session/created` → `flushSoft`）；
`TUI/src/dsh-adapter/fresh-agent.ts:205-338`（`deferInitialPolicy`：`guardedFlush` 定义 `:300-305`、挂接 `:321`、
policy 事件过滤 `:226-228`）、`:345-380`（`createFreshAgent`：`sessions.enter` 捕获 `:375-377`）；
`TUI/src/sessions/workspaceCounts.ts:18-19`、`TUI/src/sessions/view.ts:122-123`（`hasPrompt` 过滤；
`hasPrompt` 派生 `TUI/src/dsh-adapter/sessions/digest.ts:155,435`）。

## 3. `/new`、`/resume`、换目录、默认 cwd

- **`/resume`：会话覆盖窗口/偏好。** model 取会话最后 `request/header`，cwd 取 `session.header.cwd`，effort/permission 取会话事件；偏好只 seed 没有记录的会话。
- **`/new`：继承窗口偏好。** model/effort/permission 从 `~/.dsh-tui` 读，cwd 用当前 `state.cwd`。
- **换目录：新建会话，不是改当前会话的 workspace。** 换目录会开一个新会话；旧会话留在历史里。
- **默认 cwd：不是裸 `process.cwd()`。** 显式 cordis.yml `cwd` 优先；否则从启动目录向上找最近的 git worktree root；再找不到才用启动目录。
- **重启回到启动目录。** cwd 不落偏好；只有 `/resume` 某个会话时才从 `session.header.cwd` 恢复。
- dsh-tui 的进程退出与会话切换是两件事。

证据：`TUI/src/dsh-adapter/plugin.ts:1373-1375`（resumed 会话保留自己最后 `request/header` 的路由）、
`TUI/src/dsh-adapter/channel/binding-events.ts:157-180`（bind 时 seed：model `:163-169`、effort 保留会话记录
`:170-176`、permission 偏好只 seed 没选过的 `:178-180`）、
`TUI/src/dsh-adapter/channel/session-resume.ts:216,238`（cwd 取 `session.header.cwd`）；
`TUI/src/utils/workspaceRoot.ts:25-31`（`resolveSessionCwd`：`gitWorktreeRoot(start) ?? start`）、`:34-55`
（向上找 `.git`）；`TUI/src/dsh-adapter/channel/workspace-actions.ts:62-83`（`switchWorkspace` → `newSession`）。

## 4. 多窗口、profile、DSH_HOME

- 一个终端进程 = 一个窗口；多窗口 = 多进程。
- dsh-tui 固定使用一份 `dsh-tui` profile，没有 per-window profile。
- 多个进程共享 `$DSH_HOME/sessions`、`$DSH_HOME/.credentials.yaml`、`~/.dsh-tui`、workspace registry。
- `session-mounts.json` 防止两个进程同时挂同一个会话。
- 没有 DSH 内建的“bot 用户名/密码”环境变量约定；provider 凭据走 `apiKeyEnv` + `$DSH_HOME/.credentials.yaml`（credentials 文件优先）。

证据：`TUI/bin/dsh-tui.js:83`（`const PROFILE = 'dsh-tui'`）、`TUI/src/sessionMounts.ts:1-12`
（`session-mounts.json`：外部条目视为 OCCUPIED、拒绝挂载）、`TUI/bin/dsh-tui.js:1157-1187`（崩溃重试：
读 `~/.dsh-tui/last-run.json` 注入 `DSH_TUI_RESUME_SESSION` `:1180`）；
`DSH/packages/credentials/credentials-local/src/index.ts:36`（`CREDENTIALS_FILENAME = '.credentials.yaml'`）、
`:739-746`（resolve：文件值先于环境变量）、`DSH/docs/subsystems/credentials.md:131,224`
（`ctx.credentials` / `credentialsController` 节）、`DSH/docs/user/guide/providers.md:13`、
`DSH/docs/config-catalog.md:1167`。

## 5. 偏好文件的写入方式（2026-12-19 补）

`~/.dsh-tui/*.json` 并非统一写法，三种并存：

| 做法 | 文件（TUI/src/…） | 机制 | 失败语义 |
|---|---|---|---|
| 原地直写 | `modelPrefs.ts:65-72`（`model.json`）、`effortPrefs.ts:105-112`（`effort.json`） | `writeFileSync(join(dir, file))`，无 temp、无 rename | best-effort：抛错即 `return false`，调用方忽略；坏文件读作 undefined → 回退默认值 |
| temp + rename | `tuiSettingsFile.ts:74-78`（`settings.json`）、`sessionMounts.ts:504-523`、`sessionPins.ts:54-63`、`sessions/listSnapshot.ts:51-55` | 同目录 `.tmp`（`wx`）+ `renameSync` | 抛出（设置页显示） |
| temp + rename + Windows 退避 | `backends/shared/atomic-file.ts:23-52`（Claude/Codex 后端共用）、`kernelPrefs.ts:86-98`、`updateMeta.ts:93-111` | 同上；rename 遇 win32 `EPERM`/`EBUSY` 时 `Atomics.wait` 2^attempt ms 重试，≤7 次（≈127ms），其它错误码立即抛 | `kernelPrefs` 只写 debug 日志；其余抛出 |

- 第三档同一段代码在 v0.21.3 复制了三份。归因注释：`kernelPrefs.ts:83-85`「Windows can refuse with a transient
  EPERM/EBUSY while another process reads the file」、`bin/dsh-tui.js:1469-1470`「Windows indexers and AV hold
  directory handles briefly」（v0.21.3 里语境是救援 profile 目录清理，同一类 Windows 瞬态占用）——是**跨进程**场景
  （多终端 = 多进程共享 `~/.dsh-tui`）的垫片；同步 `Atomics.wait` 会阻塞事件循环。
- 第一档没有 rename，所以 Windows 上不存在该问题：并发 `readFile`/`writeFile` 的打开从不互相拒绝（libuv 一律
  `FILE_SHARE_READ|WRITE|DELETE`），只有 `rename` 覆盖带打开句柄的目标会被 `MoveFileEx(REPLACE_EXISTING)` 拒绝。
  代价是进程在截断后、写完前被杀会在磁盘上留下坏文件，之后持续读作默认值直到下次成功写；
  `modelPrefs.ts:2-3` 明示接受（"The file is best-effort"）。
- DSH 宿主自己的 `@deepseek-ai/dsh-atomic-write`（`writeFileAtomic`）是第三档的异步版：`EACCES`/`EBUSY`/`EPERM`
  （win32），20ms 起倍增封顶 200ms，≤8 次，用全局 `setTimeout`（`node:timers/promises` 只用于 `withFileLock`），
  不做 fsync（`DSH/packages/util/atomic-write/src/index.ts:75`、常量 `:14-17`、退避 `:28-40`、fsync 说明 `:70`）。

## 版本沿革

- `TUI/bin/dsh-tui.js:1469-1470`：「Windows indexers and AV」注释仍在，语境是救援 profile 目录清理。
- 原子写第三档在 v0.21.3 tag 为三份（`backends/shared/atomic-file.ts`、`kernelPrefs.ts`、`updateMeta.ts`）；
  第四份 `src/acpBackendsStore.ts`（自定义 ACP 后端 store）只存在于 v0.21.3 之后 main 分支的提交
  （b7f8878c「feat(acp): add custom ACP store…」及后续），未随 v0.21.3 发布，本文不引用。
