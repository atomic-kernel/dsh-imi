// session 模块公共入口。foundation 只从此处创建 controller；
// 结果码是 session↔input 的词汇，供阶段 3 的 input 按字符串消费。

export { createSessionController } from './controller.mjs'
export { RESULT_CODES, WARN } from './results.mjs'
