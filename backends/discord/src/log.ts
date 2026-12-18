// The log line every Discord backend module writes through
// (docs/design/discord.md §8): one prefix, and only the two levels the core's
// logger is guaranteed to offer. Fatal conditions are warnings whose message
// starts with "fatal:" so they can be found in a log.

export const TAG = '[dsh-imi:backend:discord]'

export interface Logger {
  info(message: string): void
  warn(message: string): void
}

/** Prefix every line with TAG; a logger that throws must never break the backend. */
export function createLogger(sink: Logger): Logger {
  const write = (level: 'info' | 'warn') => (message: string): void => {
    try {
      sink[level](`${TAG} ${message}`)
    } catch {
      // Logging must never break the backend.
    }
  }
  return { info: write('info'), warn: write('warn') }
}
