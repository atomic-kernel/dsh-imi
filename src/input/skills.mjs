// skill 查询与 /skills 渲染（design §10）。skill body 由宿主 pre-step 注入，这里不渲染。

import { NO_SKILLS, SKILLS_HEADER } from './texts.mjs'

/** @param {object} summary SkillSummary */
export function isUserInvocable(summary) {
  return summary?.invocation?.userInvocable === true
}

/** 有会话时按主 agent scope；无会话只读 global；cwd 取窗口/会话 cwd。 */
export function skillView(session) {
  const fields = session.statusFields()
  const view = {}
  const cwd = fields.cwd ?? fields.nextCwd
  if (typeof cwd === 'string' && cwd !== '') view.cwd = cwd
  const agent = session.currentAgent()
  if (agent !== null) view.scope = agent
  return view
}

/**
 * list 决定命中；get 决定可加载。list 失败按未命中（不拦截普通聊天）。
 * @returns {Promise<{kind:'none'}|{kind:'skill'}|{kind:'error', reason:string}>}
 */
export async function probeSkill({ ctx, logger }, name, view) {
  let list
  try {
    list = await ctx.skills.list(view)
  } catch (error) {
    logger.warn('[dsh-imi:input] skills.list failed: %o', error)
    return { kind: 'none' }
  }
  const summary = Array.isArray(list) ? list.find(skill => skill.name === name) : undefined
  if (summary === undefined || !isUserInvocable(summary)) return { kind: 'none' }
  try {
    const definition = await ctx.skills.get(name, view)
    if (definition === undefined || !isUserInvocable(definition)) return { kind: 'none' }
  } catch (error) {
    return { kind: 'error', reason: shortReason(error) }
  }
  return { kind: 'skill' }
}

/** 错误的简短 message；不翻译、不打印 stack，压空白并截断。 */
export function shortReason(error) {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const flat = raw.replace(/\s+/g, ' ').trim()
  return flat === '' ? '未知错误' : flat.slice(0, 80)
}

/** @param {object[]} skills user-invocable summaries */
export function renderSkills(skills) {
  if (skills.length === 0) return NO_SKILLS
  const lines = skills.map(skill => {
    const description = typeof skill.description === 'string' && skill.description.trim() !== ''
      ? ` — ${skill.description}`
      : ''
    return `/${skill.name}${description}`
  })
  return [SKILLS_HEADER, ...lines].join('\n')
}
