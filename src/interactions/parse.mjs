// interactions 答案解析（纯函数）。零 DSH import；不读状态、不发送、不写日志。
// 规则见 docs/requirements/interactions.md §1/§2.2/§3.2 与 design §7。

/**
 * 去掉开头连续的 `> ` 引用行，归一 CRLF，然后 trim。
 * 只剥开头连续行；`>`（无空格）或正文中的 `> ` 不处理。
 * @param {string} text
 * @returns {string}
 */
export function stripQuoteLines(text) {
  const source = String(text ?? '').replace(/\r\n?/g, '\n')
  const lines = source.split('\n')
  let index = 0
  while (index < lines.length && lines[index].startsWith('> ')) index += 1
  return lines.slice(index).join('\n').trim()
}

/**
 * 模态 `/esc`：名称后必须是空白或结束；多余参数忽略。
 * @param {string} body 已剥引用并 trim 的正文
 * @returns {boolean}
 */
export function isEsc(body) {
  return /^\/esc(?:\s|$)/.test(body)
}

/**
 * 审批答案：trim 后精确等于 `允许`/`拒绝`。
 * @param {string} body
 * @returns {'allowed-once'|'rejected'|null}
 */
export function approvalAnswer(body) {
  if (body === '允许') return 'allowed-once'
  if (body === '拒绝') return 'rejected'
  return null
}

/**
 * 问卷当前页解析（/reply 先于序号；/esc 由调用方先判）。
 * - `{kind:'index', labels}`：序号映射为选项 label，保持首次出现顺序；
 * - `{kind:'reply', custom}`：`/reply` 后至少一个空白且内容非空；
 * - `null`：无效（整条不接受，不回退）。
 * @param {string} body
 * @param {object} question AskUserQuestionItem
 * @returns {{kind:'index', labels:string[]}|{kind:'reply', custom:string}|null}
 */
export function parseQuestionAnswer(body, question) {
  // /reply 先于序号：`/reply 1` 是 custom "1"，不是序号。
  if (/^\/reply(?=\s)/.test(body)) {
    const custom = body.slice('/reply'.length).trim()
    return custom === '' ? null : { kind: 'reply', custom }
  }

  const options = Array.isArray(question?.options) ? question.options : []
  if (options.length === 0) return null

  const parts = body.split(/[,，]/)
  const numbers = []
  for (const part of parts) {
    const token = part.trim()
    if (!/^\d+$/.test(token)) return null // 任一段非法：整条无效
    const value = Number(token)
    if (!Number.isSafeInteger(value) || value < 1 || value > options.length) return null
    if (!numbers.includes(value)) numbers.push(value) // 去重，保持首次出现顺序
  }

  const single = question.multiSelect !== true
  if (single ? numbers.length !== 1 : numbers.length < 1) return null
  return { kind: 'index', labels: numbers.map(number => options[number - 1].label) }
}
