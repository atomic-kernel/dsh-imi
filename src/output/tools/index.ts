/**
 * 工具分发表（tool-renderers §4.1）：所有专用工具共用一个接口、一张表，render.ts 只查这张表。
 * 既有 8 个工具是原样搬迁的 legacy 模块（pwsh 与 bash 同形，共用 bash.ts 的 defineShellTool）；
 * 内容型工具由 content.ts 的 defineContentTool 生成同形状模块。
 */

import type { BubblePart } from '../../backends.js';
import type { ReadableFn, RenderPrefs } from '../render.js';
import type { ToolResult } from '../blocks.js';
import { defineContentTool } from './content.js';
import bash from './bash.js';
import pwsh from './pwsh.js';
import read from './read.js';
import glob from './glob.js';
import grep from './grep.js';
import present from './present.js';
import jobOutput from './job_output.js';
import jobKill from './job_kill.js';
import jobList from './job_list.js';
import write from './write.js';
import edit from './edit.js';
import todoWrite from './todo_write.js';
import applyPatch from './apply_patch.js';
import subagent from './subagent.js';
import sendMessage from './send_message.js';
import createGoal from './create_goal.js';
import updateGoal from './update_goal.js';

export interface ToolModule {
  /** 调用头（bash / pwsh 含命令行）。result 供 read 取 meta.path；没并入结果时为 undefined。返回 undefined = 调用退回通用渲染。 */
  call(argsRaw: string, result: ToolResult | undefined, prefs: RenderPrefs): string | undefined
  /** 结果正文：并入时（standalone=false）与结果气泡（standalone=true，无 argsRaw 或有）。返回 undefined = 结果退回通用渲染。 */
  section(result: ToolResult, prefs: RenderPrefs, standalone: boolean, argsRaw?: string): string | undefined
  /** 交付物（media.md §5.2）：成功结果里宿主可读的路径 → 文件部件，原位附在工具单元文字之后。
   *  不受 /show-tools、/show-tools-result 控制（render 在可见性门之外调用）；readable 未注入时没有媒体。 */
  media?(result: ToolResult, argsRaw: string | undefined, readable: ReadableFn | undefined): BubblePart[]
}

export const TOOL_MODULES: Record<string, ToolModule> = {
  bash,
  pwsh,
  read,
  glob,
  grep,
  present,
  job_output: jobOutput,
  job_kill: jobKill,
  job_list: jobList,
  write: defineContentTool('write', write),
  edit: defineContentTool('edit', edit),
  todo_write: defineContentTool('todo_write', todoWrite),
  apply_patch: defineContentTool('apply_patch', applyPatch),
  subagent: defineContentTool('subagent', subagent),
  send_message: defineContentTool('send_message', sendMessage),
  create_goal: defineContentTool('create_goal', createGoal),
  update_goal: defineContentTool('update_goal', updateGoal),
}

/** 8 个内容型输入工具：确认句、状态句、文件行不受 /show-tools-result 正则控制，结果气泡只剩头也发出。 */
export const CONTENT_TOOLS: ReadonlySet<string> = new Set([
  'write',
  'edit',
  'apply_patch',
  'todo_write',
  'subagent',
  'send_message',
  'create_goal',
  'update_goal',
])
