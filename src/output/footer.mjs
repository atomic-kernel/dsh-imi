/**
 * Footer formatting. Both functions are pure and only consume their arguments.
 */

function formatToken(value) {
  return value >= 1000 ? `${Math.round(value / 1000)}k` : String(Math.round(value));
}

/**
 * Render the ctx fragment used by the footer and `/status`.
 * Any missing/invalid side collapses the whole fragment to the placeholder.
 *
 * @param {number | undefined} used used context tokens
 * @param {number | undefined} window context window tokens
 * @returns {string} `13k/64k (20%)` or `--/-- (--%)`
 */
export function formatCtx(used, window) {
  if (!Number.isFinite(used) || used < 0) return '--/-- (--%)';
  if (!Number.isFinite(window) || window <= 0) return '--/-- (--%)';

  const percent = Math.min(999, Math.round((used / window) * 100));
  return `${formatToken(used)}/${formatToken(window)} (${percent}%)`;
}

/**
 * One footer line with the fixed four fields.
 *
 * @param {'running' | 'idle'} status footer status chosen by the flush site
 * @param {{ used?: number, window?: number } | undefined} ctx current context
 * @param {{ ttft?: number, tps?: number } | undefined} metrics block metrics (ttft in ms)
 * @returns {string} footer text without a trailing newline
 */
export function footer(status, ctx, metrics) {
  const ctxText = formatCtx(ctx?.used, ctx?.window);
  const tpsText = Number.isFinite(metrics?.tps) && metrics.tps >= 0
    ? `${Math.round(metrics.tps)} tps`
    : '-- tps';
  const ttftText = Number.isFinite(metrics?.ttft) && metrics.ttft >= 0
    ? `ttft ${(metrics.ttft / 1000).toFixed(1)}s`
    : 'ttft --';
  return `ctx ${ctxText} · ${status} · ${tpsText} · ${ttftText}`;
}
