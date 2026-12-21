# pwsh

> 本文只写该工具特有的渲染规则。调用头 / 内容 / 结果文本的划分、并入结果的判断、失败的通用处理、markdown/plain 格式、预算分配的通用规则见 [工具与渲染](../tools-and-rendering.md) §1。
> **pwsh 的渲染与 [bash](bash.md) 完全相同**：bash.md §1–§5 对 pwsh 全部适用，把其中的「bash」读作「pwsh」即可。本文只写原始数据上的依据和与 bash 的差异。

## 1. 原始数据

- 调用参数：`command`（命令行，可多行）、`description`（必填，供 UI 显示的说明）、`timeoutMs`、`workdir`、`run_in_background`、`sandbox_permissions`、`justification`；与 bash 的参数同名同集合。调用头只显示 `command`，`description` 等不进调用头。
- 结果（成功）：宿主文本与 bash 同形——DSH 的 `dsh-tool-pwsh` 渲染器是 `dsh-tool-bash` 渲染器的 deliberate twin（`dsh-tool-pwsh/src/render.ts`），退出码解析 `parseExitStatus` 由两者共用（`dsh-shell/src/render.ts`）。正文是 stdout、可选的单独一行 `[stderr]`、stderr；末尾是 bash.md §1 列出的同一组状态行（`[exit code: N]`、`[killed by signal: X]`、`[timed out after …]`、`[stopped: …]`、`[sandbox: …]`、`[output truncated; …]`、`[still running after …; moved to background job …]`、`[some output was dropped from memory; …]`），exit 标记最后；两路都为空时正文是 `(no output)`。
- Windows 下只影响状态行出现的频率，不影响识别：强杀的进程以 `[exit code: 1]` 结束而不是 `[killed by signal: …]`。
- 结果（失败）：同 bash——命令非零退出不是工具失败，只有 `isError`/`error` 触发错误标记。

## 2. 与 bash 的差异

| 项 | bash | pwsh |
|---|---|---|
| 调用头的工具名 | `[bash]` / `**bash**` | `[pwsh]` / `**pwsh**` |
| markdown 下多行命令的 fence 语言 | `bash` | `powershell` |
| `/show-tools`、`/show-tools-result` 正则 | 按工具名 `bash` 匹配 | 按工具名 `pwsh` 匹配：只写了 `^bash` 的规则不会隐藏 pwsh，要一起隐藏用 `^(bash\|pwsh)$` |

其余（状态行剥离与 `[exit code: 0]` 隐藏、`[stderr]` 拆分、两路配额、`(no output)`、失败、结果气泡、非预期调用、聚合与并入助手正文、预算分配）全部同 bash.md §2–§4。

## 3. 已知限制

- 同 bash.md §5。另：PowerShell 的 `Write-Error` 在 stderr 里产生多行错误记录（`+ CategoryInfo` 等细节，并回显命令行——包括宿主注入的编码前导码），这些行按普通 stderr 行占预算。
