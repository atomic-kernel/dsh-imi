/** job_list（原样搬迁自 render.ts）：调用头只有工具名；正文 = 宿主结果文本。 */
import { genericSection, jobCall } from './shared.js';
import type { ToolModule } from './index.js';

export default {
  call: (argsRaw, _result, prefs) => jobCall('job_list', argsRaw, prefs),
  section: genericSection,
} satisfies ToolModule;
