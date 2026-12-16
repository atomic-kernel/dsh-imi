/** job_kill（原样搬迁自 render.ts）：调用头 = 任务 id；正文 = 宿主结果文本。 */
import { genericSection, jobCall } from './shared.js';
import type { ToolModule } from './index.js';

export default {
  call: (argsRaw, _result, prefs) => jobCall('job_kill', argsRaw, prefs),
  section: genericSection,
} satisfies ToolModule;
