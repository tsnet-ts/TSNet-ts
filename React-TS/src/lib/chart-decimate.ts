/**
 * Thin long time series for the results chart without losing peaks.
 *
 * A fine time step on a big network gives tens of thousands of samples per
 * series. Recharts draws every one into an SVG path (and builds one object
 * per row), which froze the page for seconds. The chart is only a few hundred
 * pixels wide, so samples are grouped into buckets and each series keeps its
 * minimum and maximum in every bucket, in time order (min/max decimation).
 * Surge peaks and troughs stay exact; times move by at most one bucket.
 */

export interface ChartSeries {
  key: string;
  values: ArrayLike<number>;
}

/** Rows above this count are decimated: 2 rows per bucket. */
export const MAX_CHART_ROWS = 2000;

/**
 * Chart rows `{ time, [key]: value }`. Short series pass through unchanged;
 * longer ones become 2 rows per bucket (bucket count = maxRows / 2).
 */
export function decimateRows(
  time: ArrayLike<number>,
  series: ChartSeries[],
  maxRows = MAX_CHART_ROWS,
): { rows: Record<string, number>[]; decimated: boolean } {
  const n = time.length;
  if (n <= maxRows) {
    const rows: Record<string, number>[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const row: Record<string, number> = { time: time[i] ?? 0 };
      for (const s of series) row[s.key] = s.values[i] ?? 0;
      rows[i] = row;
    }
    return { rows, decimated: false };
  }

  const buckets = Math.max(1, Math.floor(maxRows / 2));
  const rows: Record<string, number>[] = [];
  for (let b = 0; b < buckets; b++) {
    const lo = Math.floor((b * n) / buckets);
    const hi = Math.max(lo + 1, Math.floor(((b + 1) * n) / buckets));
    // first row at the bucket's first sample time, second at its last
    const first: Record<string, number> = { time: time[lo] ?? 0 };
    const second: Record<string, number> = { time: time[hi - 1] ?? 0 };
    for (const s of series) {
      const v = s.values;
      let iMin = lo, iMax = lo;
      let vMin = v[lo] ?? 0, vMax = vMin;
      for (let i = lo + 1; i < hi; i++) {
        const x = v[i] ?? 0;
        if (x < vMin) { vMin = x; iMin = i; }
        if (x > vMax) { vMax = x; iMax = i; }
      }
      // keep the two extremes in the order they happen
      if (iMin <= iMax) { first[s.key] = vMin; second[s.key] = vMax; }
      else { first[s.key] = vMax; second[s.key] = vMin; }
    }
    rows.push(first);
    if (hi - lo > 1) rows.push(second);
  }
  return { rows, decimated: true };
}
