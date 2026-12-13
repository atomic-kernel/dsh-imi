// Footer formatting. Both functions are pure and only consume their arguments.

function formatToken(value: number): string {
  return value >= 1000 ? `${Math.round(value / 1000)}k` : String(Math.round(value));
}

/**
 * Render the ctx fragment used by the footer, `/status` and the compaction K bubbles.
 * Any missing/invalid side collapses the whole fragment to the placeholder.
 */
export function formatCtx(used: number | undefined, window: number | undefined): string {
  if (used === undefined || !Number.isFinite(used) || used < 0) return '--/-- (--%)';
  if (window === undefined || !Number.isFinite(window) || window <= 0) return '--/-- (--%)';

  const percent = Math.min(999, Math.round((used / window) * 100));
  return `${formatToken(used)}/${formatToken(window)} (${percent}%)`;
}

/** footer 消费的 context 片段。 */
export interface FooterCtx {
  used?: number
  window?: number
}

/** footer 消费的块级指标（ttft 毫秒）。 */
export interface FooterMetrics {
  ttft?: number
  tps?: number
}

/**
 * One footer line with the fixed four fields.
 *
 * @param status footer status chosen by the flush site
 * @param ctx current context
 * @param metrics block metrics (ttft in ms)
 */
export function footer(
  status: 'running' | 'idle',
  ctx: FooterCtx | undefined,
  metrics: FooterMetrics | undefined,
): string {
  const ctxText = formatCtx(ctx?.used, ctx?.window);
  const tps = metrics?.tps;
  const tpsText = tps !== undefined && Number.isFinite(tps) && tps >= 0
    ? `${Math.round(tps)} tps`
    : '-- tps';
  const ttft = metrics?.ttft;
  const ttftText = ttft !== undefined && Number.isFinite(ttft) && ttft >= 0
    ? `ttft ${(ttft / 1000).toFixed(1)}s`
    : 'ttft --';
  return `ctx ${ctxText} · ${status} · ${tpsText} · ${ttftText}`;
}
