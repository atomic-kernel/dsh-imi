// skill 查询与 /skills 渲染（design §10）。skill body 由宿主 pre-step 注入，这里不渲染。

import { NO_SKILLS, SKILLS_HEADER } from './texts.js'
import type { HostContext, Logger } from '../host.js'

/** skill summary/definition 的消费面（userInvocable 判定 + 名称/描述展示）。 */
export interface SkillViewEntry {
  name?: string
  description?: string
  invocation?: { userInvocable?: boolean }
}

/** @param summary SkillSummary */
export function isUserInvocable(summary: SkillViewEntry | undefined | null): boolean {
  return summary?.invocation?.userInvocable === true
}

/** skills.list/get 的 scope 视图。 */
export interface SkillScope {
  cwd?: string
  scope?: unknown
}/** 有会话时按主 agent scope；无会话只读 global；cwd 取窗口/会话 cwd。 */
export function skillView(
  session: {
    statusFields(): { cwd?: string | null; nextCwd?: string | null }
    currentAgent(): unknown
  },
): SkillScope {
  const fields = session.statusFields()
  const view: SkillScope = {}
  const cwd = fields.cwd ?? fields.nextCwd
  if (typeof cwd === 'string' && cwd !== '') view.cwd = cwd
  const agent = session.currentAgent()
  if (agent !== null) view.scope = agent
  return view
}

export type ProbeSkillResult =
  | { kind: 'none' }
  | { kind: 'skill' }
  | { kind: 'error'; reason: string }

/**
 * list 决定命中；get 决定可加载。list 失败按未命中（不拦截普通聊天）。
 */
export async function probeSkill(
  { ctx, logger }: { ctx: HostContext; logger: Logger },
  name: string,
  view: SkillScope,
): Promise<ProbeSkillResult> {
  let list
  try {
    list = await ctx.skills.list(view as import("../host.js").SkillView)
  } catch (error) {
    logger.warn('[dsh-imi:input] skills.list failed: %o', error)
    return { kind: 'none' }
  }
  const summary = Array.isArray(list) ? list.find(skill => skill.name === name) : undefined
  if (summary === undefined || !isUserInvocable(summary)) return { kind: 'none' }
  try {
    const definition = await ctx.skills.get(name, view as import("../host.js").SkillView)
    if (definition === undefined || !isUserInvocable(definition)) return { kind: 'none' }
  } catch (error) {
    return { kind: 'error', reason: shortReason(error) }
  }
  return { kind: 'skill' }
}

/** 错误的简短 message；不翻译、不打印 stack，压空白并截断。 */
export function shortReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const flat = raw.replace(/\s+/g, ' ').trim()
  return flat === '' ? '未知错误' : flat.slice(0, 80)
}

/** @param skills user-invocable summaries */
export function renderSkills(skills: readonly SkillViewEntry[]): string {
  if (skills.length === 0) return NO_SKILLS
  const lines = skills.map(skill => {
    const description = typeof skill.description === 'string' && skill.description.trim() !== ''
      ? ` — ${skill.description}`
      : ''
    return `/${skill.name}${description}`
  })
  return [SKILLS_HEADER, ...lines].join('\n')
}
