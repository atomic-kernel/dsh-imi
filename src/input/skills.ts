// /skills 的目录查询与渲染：纯信息命令，只列 user-invocable skill，不承担调用。

import { NO_SKILLS, SKILLS_HEADER } from './texts.js'

/** skill summary 的消费面（userInvocable 判定 + 名称/描述展示）。 */
export interface SkillViewEntry {
  name?: string
  description?: string
  invocation?: { userInvocable?: boolean }
}

/** @param summary SkillSummary */
export function isUserInvocable(summary: SkillViewEntry | undefined | null): boolean {
  return summary?.invocation?.userInvocable === true
}

/** skills.list 的 scope 视图。 */
export interface SkillScope {
  cwd?: string
  scope?: unknown
}

/** 有会话时按主 agent scope；无会话只读 global；cwd 取窗口/会话 cwd。 */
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

/** @param skills user-invocable summaries */
export function renderSkills(skills: readonly SkillViewEntry[]): string {
  if (skills.length === 0) return NO_SKILLS
  const lines = skills.map(skill => {
    const description = typeof skill.description === 'string' && skill.description.trim() !== ''
      ? ` — ${skill.description}`
      : ''
    return `${skill.name}${description}`
  })
  return [SKILLS_HEADER, ...lines].join('\n')
}
