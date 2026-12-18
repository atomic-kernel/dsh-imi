// 日志：本 backend 各模块共用的 logger 形状与安全调用。
//
// 核心注入的 logger 只有 info 和 warn 两级（backend-contract §11）。backend 不 import
// 核心的类型，自己声明同样的形状。日志调用本身出错时不能影响收发。

export interface RuntimeLogger {
  info(message: string): void
  warn(message: string): void
}

const TAG = '[dsh-imi:backend:whatsapp]'

/** 记一条日志，自动加上本 backend 的前缀；logger 出错时忽略。 */
export function log(logger: RuntimeLogger | undefined, level: 'info' | 'warn', message: string): void {
  try {
    logger?.[level]?.(`${TAG} ${message}`)
  } catch {
    // 日志不能影响 backend
  }
}
