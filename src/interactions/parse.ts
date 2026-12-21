// interactions 答案解析（纯函数）。零 DSH import；不读状态、不发送、不写日志。
// 规则见 docs/requirements/interactions.md §1/§2.2/§3.2 与 design §7。

/** 问卷选项（AskUserQuestionItem.options 消费面）。label 为 DSH 合同必带字段：
 *  缺失时与 .mjs 版同路径——undefined 原样流入 labels（不静默归一为 ''）。 */
export interface QuestionOption {
  label: string
}

/** 问卷条目（AskUserQuestionItem 消费面）。 */
export interface AskUserQuestionItem {
  id?: unknown
  question?: string
  options?: QuestionOption[]
  multiSelect?: boolean
  /** 宿主给提问的意图（cua 的应用访问 / 系统键鼠确认带 `kind: 'approval'`）。 */
  intent?: { kind?: unknown; approve?: unknown; reject?: unknown }
}

/** 问卷答案（resolve 值的 answers 项）。 */
export interface QuestionAnswer {
  id: unknown
  selected: string[]
  custom?: string
}

/** 宿主标记为审批决定的题（如 cua 的应用访问确认）：自由文本不能作为答案。 */
export function isApprovalQuestion(question: AskUserQuestionItem | undefined): boolean {
  return question?.intent?.kind === 'approval'
}

/**
 * cua “不再询问”的代答：整批都是 `cua-*` 题且每题可代答时返回答案——审批题选 `intent.approve`，
 * 其余（首次使用提示）选唯一选项；否则 null（按普通问卷转给用户）。
 */
export function autoAnswerCua(questions: readonly AskUserQuestionItem[]): { answers: QuestionAnswer[] } | null {
  if (questions.length === 0) return null
  const answers: QuestionAnswer[] = []
  for (const question of questions) {
    if (typeof question.id !== 'string' || !question.id.startsWith('cua-')) return null
    const approve = question.intent?.kind === 'approval' ? question.intent.approve : undefined
    const label = typeof approve === 'string' ? approve : question.options?.length === 1 ? question.options[0]?.label : undefined
    if (label === undefined) return null
    answers.push({ id: question.id, selected: [label] })
  }
  return { answers }
}

/**
 * 答案正文：归一 CRLF，然后 trim。引用已是独立的 quote 气泡（命令 / 答案无视 quote），
 * 不再剥 `> ` 行——正文以 `>` 开头就是正文本身。
 */
export function answerBody(text: unknown): string {
  return String(text ?? '').replace(/\r\n?/g, '\n').trim()
}

/**
 * 模态 `/esc`：名称后必须是空白或结束；多余参数忽略。
 * @param body 已剥引用并 trim 的正文
 */
export function isEsc(body: string): boolean {
  return /^\/esc(?:\s|$)/.test(body)
}

/**
 * 审批答案：trim 后精确等于 `允许`/`拒绝`。
 */
export function approvalAnswer(body: string): 'allowed-once' | 'rejected' | null {
  if (body === '允许') return 'allowed-once'
  if (body === '拒绝') return 'rejected'
  return null
}

/**
 * 问卷当前页解析（/reply 先于序号；/esc 由调用方先判）。
 * - `{kind:'index', labels}`：序号映射为选项 label，保持首次出现顺序；
 * - `{kind:'reply', custom}`：`/reply` 后至少一个空白且内容非空；
 * - `null`：无效（整条不接受，不回退）。
 *  审批决定的题不接受 `/reply`：自由文本到提问方那里只会被当作未选择任何选项。
 */
export function parseQuestionAnswer(
  body: string,
  question: AskUserQuestionItem | undefined,
): { kind: 'index'; labels: string[] } | { kind: 'reply'; custom: string } | null {
  // /reply 先于序号：`/reply 1` 是 custom "1"，不是序号。
  if (/^\/reply(?=\s)/.test(body)) {
    if (isApprovalQuestion(question)) return null
    const custom = body.slice('/reply'.length).trim()
    return custom === '' ? null : { kind: 'reply', custom }
  }

  const options = Array.isArray(question?.options) ? question.options : []
  if (options.length === 0) return null

  const parts = body.split(/[,，]/)
  const numbers: number[] = []
  for (const part of parts) {
    const token = part.trim()
    if (!/^\d+$/.test(token)) return null // 任一段非法：整条无效
    const value = Number(token)
    if (!Number.isSafeInteger(value) || value < 1 || value > options.length) return null
    if (!numbers.includes(value)) numbers.push(value) // 去重，保持首次出现顺序
  }

  const single = question?.multiSelect !== true
  if (single ? numbers.length !== 1 : numbers.length < 1) return null
  return { kind: 'index', labels: numbers.map(number => options[number - 1]!.label) }
}
