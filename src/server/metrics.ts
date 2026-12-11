/** Tiny Prometheus-style metrics: counters, gauges and one fixed-bucket histogram. */

const BUCKETS_MS = [0.5, 1, 2, 5, 10, 25, 50, 100, 250, 1000];

export class Metrics {
  counters: Record<string, number> = {};
  gauges: Record<string, () => number> = {};
  private hist = new Map<string, { counts: number[]; sum: number; n: number }>();
  /** Recent samples per histogram, for quick percentiles in benchmarks and logs. */
  private recent = new Map<string, number[]>();

  inc(name: string, by = 1): void {
    this.counters[name] = (this.counters[name] ?? 0) + by;
  }

  gauge(name: string, fn: () => number): void {
    this.gauges[name] = fn;
  }

  observe(name: string, ms: number): void {
    let h = this.hist.get(name);
    if (!h) this.hist.set(name, (h = { counts: BUCKETS_MS.map(() => 0), sum: 0, n: 0 }));
    h.sum += ms;
    h.n++;
    for (let i = 0; i < BUCKETS_MS.length; i++) if (ms <= BUCKETS_MS[i]!) h.counts[i]!++;
    let r = this.recent.get(name);
    if (!r) this.recent.set(name, (r = []));
    r.push(ms);
    if (r.length > 4096) r.splice(0, 2048);
  }

  percentile(name: string, p: number): number {
    const r = [...(this.recent.get(name) ?? [])].sort((a, b) => a - b);
    return r.length === 0 ? 0 : r[Math.min(r.length - 1, Math.floor((p / 100) * r.length))]!;
  }

  render(): string {
    const out: string[] = [];
    for (const [k, v] of Object.entries(this.counters)) out.push(`# TYPE mergeroom_${k} counter`, `mergeroom_${k} ${v}`);
    for (const [k, fn] of Object.entries(this.gauges)) out.push(`# TYPE mergeroom_${k} gauge`, `mergeroom_${k} ${fn()}`);
    for (const [k, h] of this.hist) {
      out.push(`# TYPE mergeroom_${k}_ms histogram`);
      BUCKETS_MS.forEach((b, i) => out.push(`mergeroom_${k}_ms_bucket{le="${b}"} ${h.counts[i]}`));
      out.push(`mergeroom_${k}_ms_bucket{le="+Inf"} ${h.n}`, `mergeroom_${k}_ms_sum ${h.sum}`, `mergeroom_${k}_ms_count ${h.n}`);
    }
    return out.join("\n") + "\n";
  }
}
