// interactions 答案解析（纯函数）。零 DSH import；不读状态、不发送、不写日志。
// 规则见 docs/requirements/interactions.md §1/§2.2/§3.2 与 design §7。

/** 问卷选项（AskUserQuestionItem.options 消费面）。label 为 DSH 合同必带字段：
 *  缺失时与 .mjs 版同路径——undefined 原样流入 labels（不静默归一为 ''）。 */
export interface QuestionOption {
  label: string
}

/** 问卷条目（AskUserQuestionItem 消费面）。 */
export interface AskUserQuestionItem {
  question?: string
  options?: QuestionOption[]
  multiSelect?: boolean
}

/**
 * 去掉开头连续的 `> ` 引用行，归一 CRLF，然后 trim。
 * 只剥开头连续行；`>`（无空格）或正文中的 `> ` 不处理。
 */
export function stripQuoteLines(text: unknown): string {
  const source = String(text ?? '').replace(/\r\n?/g, '\n')
  const lines = source.split('\n')
  let index = 0
  while (index < lines.length && lines[index]!.startsWith('> ')) index += 1
  return lines.slice(index).join('\n').trim()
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
 */
export function parseQuestionAnswer(
  body: string,
  question: AskUserQuestionItem | undefined,
): { kind: 'index'; labels: string[] } | { kind: 'reply'; custom: string } | null {
  // /reply 先于序号：`/reply 1` 是 custom "1"，不是序号。
  if (/^\/reply(?=\s)/.test(body)) {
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
