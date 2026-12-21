# DSH / dsh-tui 窗口与偏好研究

> 研究记录，基于 DSH 0.2.2-rc.5 / dsh-tui 0.20.2。路径缩写见 [README](README.md)。
> **版本适用**：以下内容对 DSH 0.3.0-rc.2 / dsh-tui 0.21.3 也适用（2026-12-15 复核，三层状态、空会话不物化、
> `--resume` 读 `resume.txt`、崩溃重试读 `last-run.json`、默认 cwd 取 git worktree root、`session-mounts.json` 均成立）。
> 文中 TUI 路径是 0.20.2 的 `lib/types/*.js`，0.21.x 已打包为 `lib/bundle/`，对应位置只列在文末「版本差异」。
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
2. dsh-base 的 `session-projection-cache` 会在 `session/created` 时强制 flush；普通插件不拦就会写 header-only JSONL。
3. dsh-tui 在 `sessions.enter` 阶段把 `writer.flush` 换成 `guardedFlush`，并过滤初始 policy 事件；空会话不物化。
4. `/resume` 视图按 `hasPrompt` 过滤；即使磁盘上有 header-only 会话，也不显示。
5. 新建/换目录操作对旧会话只 dispose，不 delete、不 GC；未物化的会话直接消失。

证据：`DSH/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/src/index.ts:353-380`、`TUI/lib/types/dsh-adapter/fresh-agent.js:169-245`、`TUI/lib/types/sessions/workspaceCounts.js:3-15`。

## 3. `/new`、`/resume`、换目录、默认 cwd

- **`/resume`：会话覆盖窗口/偏好。** model 取会话最后 `request/header`，cwd 取 `session.header.cwd`，effort/permission 取会话事件；偏好只 seed 没有记录的会话。
- **`/new`：继承窗口偏好。** model/effort/permission 从 `~/.dsh-tui` 读，cwd 用当前 `state.cwd`。
- **换目录：新建会话，不是改当前会话的 workspace。** 换目录会开一个新会话；旧会话留在历史里。
- **默认 cwd：不是裸 `process.cwd()`。** 显式 cordis.yml `cwd` 优先；否则从启动目录向上找最近的 git worktree root；再找不到才用启动目录。
- **重启回到启动目录。** cwd 不落偏好；只有 `/resume` 某个会话时才从 `session.header.cwd` 恢复。
- dsh-tui 的进程退出与会话切换是两件事。

证据：`TUI/lib/types/dsh-adapter/channel/session-resume.js:86-95,138`、`TUI/lib/types/utils/workspaceRoot.js:23-41`、`TUI/lib/types/dsh-adapter/channel/workspace-actions.js:50-70`。

## 4. 多窗口、profile、DSH_HOME

- 一个终端进程 = 一个窗口；多窗口 = 多进程。
- dsh-tui 固定使用一份 `dsh-tui` profile，没有 per-window profile。
- 多个进程共享 `$DSH_HOME/sessions`、`$DSH_HOME/.credentials.yaml`、`~/.dsh-tui`、workspace registry。
- `session-mounts.json` 防止两个进程同时挂同一个会话。
- 没有 DSH 内建的“bot 用户名/密码”环境变量约定；provider 凭据走 `apiKeyEnv` + `$DSH_HOME/.credentials.yaml`（credentials 文件优先）。

证据：`TUI/bin/dsh-tui.js:79`、`TUI/lib/types/sessionMounts.js:1-20`、`DSH/docs/subsystems/credentials.md:143`。

---

## 5. 偏好文件的写入方式（2026-12-19 补，`TSRC` = `main@62060fb6`，见 [README](README.md)）

`~/.dsh-tui/*.json` 并非统一写法，三种并存：

| 做法 | 文件（`TSRC/src/…`） | 机制 | 失败语义 |
|---|---|---|---|
| 原地直写 | `modelPrefs.ts:64-72`（`model.json`）、`effortPrefs.ts:104-112`（`effort.json`） | `writeFileSync(join(dir, file))`，无 temp、无 rename | best-effort：抛错即 `return false`，调用方忽略；坏文件读作 undefined → 回退默认值 |
| temp + rename | `tuiSettingsFile.ts:73-83`（`settings.json`）、`sessionMounts.ts:504`、`sessionPins.ts:54`、`sessions/listSnapshot.ts:51` | 同目录 `.tmp`（`wx`）+ `renameSync` | 抛出（设置页显示） |
| temp + rename + Windows 退避 | `backends/shared/atomic-file.ts:23-34`（ACP/Claude/Codex 后端共用）、`kernelPrefs.ts:86-97`、`acpBackendsStore.ts:294-305`、`updateMeta.ts:108` | 同上；rename 遇 win32 `EPERM`/`EBUSY` 时 `Atomics.wait` 2^attempt ms 重试，≤7 次（≈127ms），其它错误码立即抛 | `kernelPrefs` 只写 debug 日志；其余抛出 |

- 第三档同一段代码复制了四份。归因注释：`kernelPrefs.ts:83-85`「Windows can refuse with a transient EPERM/EBUSY while another process reads the file」、`bin/dsh-tui.js:1474`「Windows indexers and AV hold directory handles briefly」——是**跨进程**场景（多终端 = 多进程共享 `~/.dsh-tui`）的垫片；同步 `Atomics.wait` 会阻塞事件循环。
- 第一档没有 rename，所以 Windows 上不存在该问题：并发 `readFile`/`writeFile` 的打开从不互相拒绝（libuv 一律 `FILE_SHARE_READ|WRITE|DELETE`），只有 `rename` 覆盖带打开句柄的目标会被 `MoveFileEx(REPLACE_EXISTING)` 拒绝。代价是进程在截断后、写完前被杀会在磁盘上留下坏文件，之后持续读作默认值直到下次成功写；`modelPrefs.ts:4-6` 明示接受（"The file is best-effort"）。
- DSH 宿主自己的 `@deepseek-ai/dsh-atomic-write`（`writeFileAtomic`）是第三档的异步版：`EACCES`/`EBUSY`/`EPERM`，20ms 起倍增封顶 200ms，≤8 次，用全局 `setTimeout`（`node:timers/promises` 只用于 `withFileLock`），不做 fsync（0.3.0-rc.4，`DSH/node_modules/@deepseek-ai/dsh-atomic-write/src/index.ts:20-45`）。

## 版本差异（DSH 0.3.0-rc.2 / dsh-tui 0.21.3）

> 结论不变，正文不重写。

| 原引用 | 0.3.0-rc.2 / 0.21.3 | 行为 |
|---|---|---|
| `TUI/lib/types/dsh-adapter/fresh-agent.js:169-245`（`guardedFlush`） | `TUI/lib/bundle/chunks/chunk-IGTC5ICZ.js:4596,4648-4674` | 空会话不物化：`writer.flush` 仍被换成 `guardedFlush` |
| `TUI/lib/types/sessions/workspaceCounts.js:3-15`（`hasPrompt` 过滤） | `chunks/chunk-HQY4OBLN.js:16`（`sessions.filter(s => !s.archived && s.hasPrompt && s.kind.kind !== "subagent" && …)`） | 不变；`hasPrompt` 的派生在 `extensions-5IXX4WWY.js:631-667,814-836` |
| `TUI/lib/types/utils/workspaceRoot.js:23-41`（默认 cwd） | `TUI/lib/bundle/dsh-adapter/plugin.js:7203-7225`（`resolveSessionCwd` → `gitWorktreeRoot(start) ?? start`，向上找 `.git`） | 不变 |
| `TUI/bin/dsh-tui.js:79` | `:1105-1141` | 崩溃重试：读 `~/.dsh-tui/last-run.json` 注入 `DSH_TUI_RESUME_SESSION`（`:1141`）；`:1115` 注释仍提到 `resume.txt` |
| `TUI/lib/types/sessionMounts.js:1-20` | `chunks/chunk-WFZ7UMB3.js:26`（`MOUNTS_FILE = "session-mounts.json"`） | 不变 |
| `DSH/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/src/index.ts:353-380` | `:341-346`（懒物化注释）、`:452-456,476-481`（create 不落盘）、`:587-589`（`flush()`）、`:1009-1030`（首次 append 物化） | 行号漂移 |
| `DSH/docs/subsystems/credentials.md:143`（`.credentials.yaml`） | 新版 `credentials.md` 已无 `.credentials.yaml` 字样（只余 `ctx.credentials` / `credentialsController` 段，`:131,224`） | **该行引用失效**；文件名仍为 `.credentials.yaml`（`dsh-credentials-local/src/index.ts:61`），文档见 `DSH/docs/user/guide/providers.md:13`、`DSH/docs/config-catalog.md:1103` |
