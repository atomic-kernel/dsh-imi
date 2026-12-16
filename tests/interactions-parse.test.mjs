import test from 'node:test'
import assert from 'node:assert/strict'
import {
  approvalAnswer, isEsc, parseQuestionAnswer, stripQuoteLines,
} from '../dist/interactions/parse.js'
import {
  APPROVAL_ESC, APPROVAL_INVALID, QUESTION_CANCEL,
  approvalReason, formatApproval, formatQuestionPage, guidanceFor, questionBack,
} from '../dist/interactions/texts.js'

const OPTIONS3 = [{ label: '甲' }, { label: '乙' }, { label: '丙' }]

test('stripQuoteLines: 只剥开头连续 > 行，CRLF 归一，随后 trim', () => {
  assert.equal(stripQuoteLines('> 引用1\n> 引用2\n正文'), '正文')
  assert.equal(stripQuoteLines('> 引用\r\n正文\r\n'), '正文')
  assert.equal(stripQuoteLines('> 引用\r> 引用2\r正文'), '正文') // lone CR 也归一
  assert.equal(stripQuoteLines('正文\r继续'), '正文\n继续')
  assert.equal(stripQuoteLines('  > 不是引用\n正文'), '> 不是引用\n正文') // 开头空白后不算引用行
  assert.equal(stripQuoteLines('>\n正文'), '>\n正文') // `>` 无空格不剥
  assert.equal(stripQuoteLines('> 只有引用'), '')
  assert.equal(stripQuoteLines(''), '')
  assert.equal(stripQuoteLines(null), '')
  assert.equal(stripQuoteLines('正文\n> 中间的引用'), '正文\n> 中间的引用')
})

test('isEsc: ^/esc(?:\\s|$)，忽略多余参数', () => {
  assert.equal(isEsc('/esc'), true)
  assert.equal(isEsc('/esc 1'), true)
  assert.equal(isEsc('/esc\n1'), true)
  assert.equal(isEsc('/esc\u2005'), true) // 分隔符可以是任意空白
  assert.equal(isEsc('/escx'), false)
  assert.equal(isEsc('/es'), false)
  assert.equal(isEsc(' /esc'), false) // 调用方先 trim
  assert.equal(isEsc('/reply 1'), false)
})

test('approvalAnswer: 精确允许/拒绝', () => {
  assert.equal(approvalAnswer('允许'), 'allowed-once')
  assert.equal(approvalAnswer('拒绝'), 'rejected')
  assert.equal(approvalAnswer('允许。'), null)
  assert.equal(approvalAnswer(' 允许'), null)
  assert.equal(approvalAnswer('/esc'), null)
  assert.equal(approvalAnswer(''), null)
})

test('approvalReason/formatApproval: displayReason 优先级、换行折叠、固定三行', () => {
  assert.equal(approvalReason({ displayReason: { zh: '中文\n原因', en: 'en' }, reason: 'audit' }), '中文 原因')
  assert.equal(approvalReason({ displayReason: { en: 'english' }, reason: 'audit' }), 'english')
  assert.equal(approvalReason({ displayReason: { zh: '   ' }, reason: 'audit' }), 'audit')
  assert.equal(approvalReason({ reason: 'a\rb' }), 'a b') // lone CR 折叠
  assert.equal(approvalReason({}), '无')
  assert.equal(formatApproval({ toolName: 'bash', reason: 'a\r\nb' }),
    '[审批] bash\n原因：a b\n回复：允许 / 拒绝；/esc 拒绝')
  assert.equal(formatApproval({ toolName: 'x' }), '[审批] x\n原因：无\n回复：允许 / 拒绝；/esc 拒绝')
})

test('question formatters: 有选项/无选项/多行问题/1-based', () => {
  assert.equal(formatQuestionPage({ question: 'Q1', options: OPTIONS3 }, 0, 2),
    '[问卷] (1/2) Q1\n1. 甲\n2. 乙\n3. 丙\n/reply <自定义回答>')
  assert.equal(formatQuestionPage({ question: 'Q2' }, 1, 2),
    '[问卷] (2/2) Q2\n/reply <自定义回答>')
  assert.equal(formatQuestionPage({ question: 'Q\n第二行', options: [] }, 0, 1),
    '[问卷] (1/1) Q\n第二行\n/reply <自定义回答>')
  assert.equal(questionBack(3), '[问卷] 回到第 3 题。')
  assert.equal(APPROVAL_ESC, '[审批] 已拒绝。')
  assert.equal(APPROVAL_INVALID, '无效回复。请回复“允许”或“拒绝”；/esc 拒绝。')
  assert.equal(QUESTION_CANCEL, '[问卷] 已取消。')
})

test('guidanceFor: 四种固定文案（有/无选项 × 首页/后续页）', () => {
  const withOptions = { options: OPTIONS3 }
  const withoutOptions = { options: [] }
  assert.equal(guidanceFor(withOptions, true),
    '请回复选项序号（多选可用逗号，如 1,2），或 /reply <自定义回答>；/esc 取消问卷。')
  assert.equal(guidanceFor(withOptions, false),
    '请回复选项序号（多选可用逗号，如 1,2），或 /reply <自定义回答>；/esc 返回上一页。')
  assert.equal(guidanceFor(withoutOptions, true), '请使用 /reply <自定义回答>；/esc 取消问卷。')
  assert.equal(guidanceFor(withoutOptions, false), '请使用 /reply <自定义回答>；/esc 返回上一页。')
})

test('parseQuestionAnswer: /reply 先于序号，custom trim 且保留多行', () => {
  assert.deepEqual(parseQuestionAnswer('/reply 1', { options: OPTIONS3 }), { kind: 'reply', custom: '1' })
  assert.deepEqual(parseQuestionAnswer('/reply   hello ', {}), { kind: 'reply', custom: 'hello' })
  assert.deepEqual(parseQuestionAnswer('/reply\u2005hello', {}), { kind: 'reply', custom: 'hello' }) // 分隔符可以是任意空白
  assert.deepEqual(parseQuestionAnswer('/reply a\nb', {}), { kind: 'reply', custom: 'a\nb' })
  assert.deepEqual(parseQuestionAnswer('/reply /esc', {}), { kind: 'reply', custom: '/esc' })
  assert.equal(parseQuestionAnswer('/reply', {}), null)
  assert.equal(parseQuestionAnswer('/reply   ', {}), null)
  assert.equal(parseQuestionAnswer('/replyx foo', {}), null)
  assert.equal(parseQuestionAnswer('/Reply foo', {}), null)
})

test('parseQuestionAnswer: 序号分隔/去重/单选/多选/越界/词法', () => {
  const single = { options: OPTIONS3 }
  assert.deepEqual(parseQuestionAnswer('1', single), { kind: 'index', labels: ['甲'] })
  assert.equal(parseQuestionAnswer(' 2 , 1 ', single), null) // 单选两个序号
  assert.deepEqual(parseQuestionAnswer('1,1', single), { kind: 'index', labels: ['甲'] })
  assert.deepEqual(parseQuestionAnswer('2，1', { options: OPTIONS3, multiSelect: true }),
    { kind: 'index', labels: ['乙', '甲'] })
  assert.deepEqual(parseQuestionAnswer('1，2', { options: OPTIONS3, multiSelect: true }),
    { kind: 'index', labels: ['甲', '乙'] })
  assert.deepEqual(parseQuestionAnswer('3,1,3', { options: OPTIONS3, multiSelect: true }),
    { kind: 'index', labels: ['丙', '甲'] })
  assert.equal(parseQuestionAnswer('1,2', single), null) // 单选去重后 2 个
  assert.equal(parseQuestionAnswer('0', single), null)
  assert.equal(parseQuestionAnswer('4', single), null)
  assert.equal(parseQuestionAnswer('1.0', single), null)
  assert.equal(parseQuestionAnswer('+1', single), null)
  assert.equal(parseQuestionAnswer('-1', single), null)
  assert.equal(parseQuestionAnswer('1e0', single), null)
  assert.equal(parseQuestionAnswer('1,', single), null)
  assert.equal(parseQuestionAnswer('1,,2', single), null)
  assert.equal(parseQuestionAnswer('1 2', single), null)
  assert.equal(parseQuestionAnswer('abc', single), null)
  assert.equal(parseQuestionAnswer('9'.repeat(30), single), null) // 超出 safe integer
  assert.deepEqual(parseQuestionAnswer('01', single), { kind: 'index', labels: ['甲'] })
})

test('parseQuestionAnswer: 无选项题只接受 /reply；/esc 由调用方处理', () => {
  assert.equal(parseQuestionAnswer('1', { question: 'Q' }), null)
  assert.equal(parseQuestionAnswer('选项文字', { question: 'Q', options: OPTIONS3 }), null)
  assert.equal(parseQuestionAnswer('/esc', {}), null) // caller 先 isEsc
})
