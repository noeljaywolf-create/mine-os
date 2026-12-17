/**
 * Minimal in-process Prometheus-compatible metrics (no new dependency).
 * Recorded per route pattern (never raw URLs with ids): request counts by
 * method/route/status and latency aggregates (count/sum/max) per route.
 * Cardinality is bounded by the route table. Per-instance by design —
 * scrape every instance and aggregate in Prometheus/Grafana (see
 * docs/operations/RUNBOOK.md alert definitions).
 */
export class MetricsRegistry {
  private counters = new Map<string, number>();
  private gauges = new Map<string, number>();
  private latency = new Map<string, { count: number; sumMs: number; maxMs: number }>();

  record(method: string, route: string, status: number, durationMs: number): void {
    const counterKey = `${method}|${route}|${status}`;
    this.counters.set(counterKey, (this.counters.get(counterKey) ?? 0) + 1);
    const agg = this.latency.get(route) ?? { count: 0, sumMs: 0, maxMs: 0 };
    agg.count += 1;
    agg.sumMs += durationMs;
    agg.maxMs = Math.max(agg.maxMs, durationMs);
    this.latency.set(route, agg);
  }

  /** Set a gauge; `labels` is rendered as {k="v",...} (values are escaped). */
  setGauge(name: string, labels: Record<string, string>, value: number): void {
    const labelText = Object.entries(labels).map(([k, v]) => `${k}="${v.replace(/["\\\n]/g, '')}"`).join(',');
    this.gauges.set(`${name}${labelText ? `{${labelText}}` : ''}`, value);
  }

  renderPrometheus(uptimeSeconds: number): string {
    const lines: string[] = [
      '# HELP mineos_http_requests_total Total HTTP requests by method, route and status',
      '# TYPE mineos_http_requests_total counter',
    ];
    for (const [key, value] of [...this.counters.entries()].sort()) {
      const [method, route, status] = key.split('|');
      lines.push(`mineos_http_requests_total{method="${method}",route="${route}",status="${status}"} ${value}`);
    }
    lines.push('# HELP mineos_http_request_duration_seconds HTTP request latency aggregates per route', '# TYPE mineos_http_request_duration_seconds summary');
    for (const [route, agg] of [...this.latency.entries()].sort()) {
      lines.push(`mineos_http_request_duration_seconds_sum{route="${route}"} ${(agg.sumMs / 1000).toFixed(6)}`);
      lines.push(`mineos_http_request_duration_seconds_count{route="${route}"} ${agg.count}`);
      lines.push(`mineos_http_request_duration_seconds_max{route="${route}"} ${(agg.maxMs / 1000).toFixed(6)}`);
    }
    lines.push('# HELP mineos_dependency_up Dependency/subsystem availability (1 up, 0 down)', '# TYPE mineos_dependency_up gauge');
    for (const [key, value] of [...this.gauges.entries()].sort()) {
      lines.push(key.startsWith('mineos_dependency_up') ? `${key} ${value}` : `${key} ${value}`);
    }
    lines.push('# HELP mineos_uptime_seconds Process uptime', '# TYPE mineos_uptime_seconds gauge', `mineos_uptime_seconds ${Math.floor(uptimeSeconds)}`);
    return lines.join('\n') + '\n';
  }
}
