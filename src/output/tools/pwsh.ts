/** pwsh：与 bash 同形的命令类工具（DSH 的 dsh-tool-pwsh 渲染器是 dsh-tool-bash 的 deliberate twin），只差工具名与 fence 语言。 */

import { defineShellTool } from './bash.js';

export default defineShellTool('pwsh', 'powershell');
