// interactions 文案与格式化（纯函数）。零 DSH import；不读状态、不发送、不写日志。
// 提示文案基线见 docs/requirements/interactions.md；design §7.2、§6.2/§6.3。

import { isApprovalQuestion, type AskUserQuestionItem } from './parse.js'

export const APPROVAL_INVALID = '无效回复。请回复“允许”或“拒绝”；/esc 拒绝。'
export const APPROVAL_ESC = '[审批] 已拒绝。'
export const QUESTION_CANCEL = '[问卷] 已取消。'
export const QUESTION_REPLY_HINT = '/reply <自定义回答>'

const GUIDANCE_OPTIONS_FIRST = '请回复选项序号（多选可用逗号，如 1,2），或 /reply <自定义回答>；/esc 取消问卷。'
const GUIDANCE_OPTIONS_LATER = '请回复选项序号（多选可用逗号，如 1,2），或 /reply <自定义回答>；/esc 返回上一页。'
const GUIDANCE_TEXT_FIRST = '请使用 /reply <自定义回答>；/esc 取消问卷。'
const GUIDANCE_TEXT_LATER = '请使用 /reply <自定义回答>；/esc 返回上一页。'
/** 审批决定的题只有序号可答；/esc 到提问方即拒绝。 */
const GUIDANCE_APPROVAL = '请回复选项序号；/esc 拒绝。'

/** 宿主 approval request 的消费面（formatApproval 只读这几项）。 */
export interface ApprovalRequestView {
  toolName?: string
  reason?: string
  displayReason?: { zh?: string; en?: string }
}

/**
 * 问卷回退确认：`[问卷] 回到第 <n> 题。`
 * @param n 1-based 题号
 */
export function questionBack(n: number): string {
  return `[问卷] 回到第 ${n} 题。`
}

/**
 * 审批原因：displayReason.zh → displayReason.en → reason → “无”；换行折叠为空格。
 */
export function approvalReason(req: ApprovalRequestView | undefined): string {
  const candidates = [req?.displayReason?.zh, req?.displayReason?.en, req?.reason]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const oneLine = candidate.replace(/\r\n|[\r\n]/g, ' ').trim()
    if (oneLine !== '') return oneLine
  }
  return '无'
}

/**
 * 审批提示：固定三行，不带 footer。
 */
export function formatApproval(req: ApprovalRequestView | undefined): string {
  return [
    `[审批] ${String(req?.toolName ?? '')}`,
    `原因：${approvalReason(req)}`,
    '回复：允许 / 拒绝；/esc 拒绝',
  ].join('\n')
}

/**
 * 问卷一页提示：`[问卷] (<n>/<N>) <问题>` + 选项 + `/reply <自定义回答>`。
 * 问题可多行；选项只显示 label；无选项时只有第一行 + reply 提示。
 * 审批决定的题不显示 reply 提示（自由文本不能作为答案）。
 */
export function formatQuestionPage(
  question: AskUserQuestionItem | undefined,
  index: number,
  total: number,
): string {
  const lines = [`[问卷] (${index + 1}/${total}) ${String(question?.question ?? '')}`]
  const options = Array.isArray(question?.options) ? question.options : []
  for (let i = 0; i < options.length; i += 1) {
    lines.push(`${i + 1}. ${String(options[i]?.label ?? '')}`)
  }
  if (!isApprovalQuestion(question)) lines.push(QUESTION_REPLY_HINT)
  return lines.join('\n')
}

/**
 * 无效问卷输入的指导气泡（hasOptions × 首页/后续页四选一）。
 * 审批决定的题单独一条（没有 /reply）。
 */
export function guidanceFor(question: AskUserQuestionItem | undefined, firstPage: boolean): string {
  if (isApprovalQuestion(question)) return GUIDANCE_APPROVAL
  const hasOptions = Array.isArray(question?.options) && question.options.length > 0
  if (hasOptions) return firstPage ? GUIDANCE_OPTIONS_FIRST : GUIDANCE_OPTIONS_LATER
  return firstPage ? GUIDANCE_TEXT_FIRST : GUIDANCE_TEXT_LATER
}
