// Small stats helpers. No dependencies.

export const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

/** Linear-interpolated percentile, p in [0,100]. */
export function percentile(xs, p) {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const idx = (p / 100) * (s.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return s[lo] + (s[hi] - s[lo]) * (idx - lo);
}
export const median = (xs) => percentile(xs, 50);

/** Wilson score interval for a proportion (95%). Returns [lo, hi]. */
export function wilson(k, n, z = 1.96) {
  if (!n) return [NaN, NaN];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [(c - m) / d, (c + m) / d];
}

export const pct = (x, digits = 1) => (Number.isFinite(x) ? (x * 100).toFixed(digits) + "%" : "n/a");
export const ms = (x) => (Number.isFinite(x) ? x.toFixed(0) : "n/a");
