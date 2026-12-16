# Server Sizing

Two categories, kept strictly separate:

- **Measured** (this repository's environment, 2026-12-16): API load test on a developer
  workstation against Postgres 16 in Docker. ~155–173 req/s, p95 ≈ 450 ms at 50
  concurrent with the limiter out of the path (~40 req/s single-actor with the
  Postgres limiter; see `RUNBOOK.md` §6). Container images: API 776 MB, web 79 MB.
- **Estimated** (below): capacity planning assumptions derived from those numbers
  and typical mining workloads. **Not site benchmarks**; validate on site.

## Assumptions for estimates

- A control-room user generates ~0.1–0.5 req/s of UI traffic; 20 concurrent users ≈ 2–10 req/s.
- Telemetry gateway batches: one batch per 5–30 s per gateway, tens of samples each.
- Retention default 365 days for telemetry; investigations/audit grow slowly (thousands of rows/year).
- Storage: raw telemetry ~120 bytes/sample; 1,000 samples/min ≈ 60 MB/day ≈ 22 GB/year.

## Profiles (estimated)

| | **Small** | **Medium** | **Large** |
|---|---|---|---|
| Users (concurrent) | ≤ 10 | ≤ 50 | ≤ 200 |
| Gateways / samples per min | 1–2 / ≤ 1,000 | 5 / ≤ 10,000 | 20 / ≤ 100,000 |
| CPU | 4 cores | 8 cores | 16 cores |
| RAM | 8 GB | 16 GB | 32 GB |
| Disk (OS + images) | 40 GB SSD | 60 GB SSD | 100 GB SSD |
| DB growth (telemetry, 1y) | ~25 GB | ~250 GB | ~2.5 TB |
| Backup storage (30 daily + 12 monthly) | ~100 GB | ~1 TB | ~10 TB |
| Recommended Postgres | local container | local container or managed | managed HA + PITR |
| Monitoring | built-in `/metrics` | + Prometheus/Grafana | + Grafana, alerting, log shipping |
| Expected bottleneck | none | rate limiter under single hot actor, DB I/O | telemetry write volume → partitioning/retention tuning |

## Minimum requirements enforced by the installer

4 GB RAM, 10 GB free disk, Docker + Compose v2, x86_64 or aarch64. The small
profile above is the realistic minimum for production.

## Scaling guidance

- API is stateless: scale horizontally behind the proxy (Postgres limiter keeps limits shared).
- Database is the first true limit for large telemetry: tune retention, indexes
  (provided), and consider partitioning `telemetry_samples` by month beyond ~1 TB.
- Re-measure on site hardware before committing to a profile.
