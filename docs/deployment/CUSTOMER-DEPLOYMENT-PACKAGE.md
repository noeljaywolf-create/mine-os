# Customer Deployment Package

_What a mining customer receives, what they must provide, and who is
responsible for what. Planning framework only: no supplier quotations,
contracts or delivery dates are claimed._

## 1. Hardware requirements

| Item | Small site | Medium site | Large site |
|---|---|---|---|
| Server CPU | 4 cores | 8 cores | 16 cores |
| RAM | 8 GB | 16 GB | 32 GB |
| Disk | 40 GB SSD | 60 GB SSD | 100 GB SSD (+ telemetry growth) |
| Backup storage | 100 GB | 1 TB | 10 TB |
| Network | 1 Gbps LAN port, static IP | same | same |
| Optional | UPS for the server (recommended for power stability) | | |

Assumptions and the measured-vs-estimated split: `SERVER-SIZING.md`.

## 2. Network requirements
- SPA port (8080/443) open to the site LAN/VPN only; SSH via VPN/bastion.
- Outbound HTTPS to the IdP and industrial gateways as needed.
- No inbound access to the database/API. Industrial OT never exposed to MINE OS directly.

## 3. Software dependencies
Docker Engine 24+ and Compose v2 on Linux (x86_64/aarch64); everything else is packaged in the release images (Node 22 API, nginx SPA, PostgreSQL 16). See `DEPENDENCY-INVENTORY.md`.

## 4. Scope boundaries

| Scope | Included in this package | Customer responsibility | Requires commissioning |
|---|---|---|---|
| Installation | Installer, upgrade, rollback, backup, restore scripts | Server provisioning, OS, network | Bare-metal install execution |
| Identity | OIDC/API-key support in the app | IdP tenant, client registration, user accounts | IdP round-trip |
| TLS | Documented reverse-proxy config | Certificates, DNS, proxy | HTTPS at the site |
| Industrial data | Device registry, telemetry ingestion, gateway HTTP contract | Gateway hardware/software or vendor, tag maps | Protocol bridge, tag mapping |
| Control | Gated read & control dispatch | Site authorization, interlocks, procedures | PLC/gateway points, feedback proving |
| Monitoring | `/metrics`, readiness, runbook, alert rule definitions | Prometheus/Grafana deployment, paging | Dashboard tuning |
| Backup | Scripts + verified procedure | Off-host storage, retention policy | Site backup schedule |

## 5. Customer responsibilities
Provide the server and OS, network access, IdP configuration (or accept machine keys), TLS certificates, gateway integration data, physical site access and safety approval, named administrators, and a maintenance window for upgrades. Keep `.env.production` and backups in their secret storage.

## 6. Support responsibilities (framework)
First line: site administrator (restart, check `/ready`, restore from backup per runbook). Second line: MINE OS engineering (defect diagnosis from logs/audit, upgrade packaging). Third line: infrastructure partner (network, database hosting, IdP). Response-time targets are contractual items and are not asserted here.

## 7. Policies
- **Backup**: hourly dump + off-host encrypted copy; restore drill quarterly; retention per records policy.
- **Upgrade**: quarterly planned upgrades or on security advisories; upgrade.sh enforces backup + health gate; rollback available.
- **Access**: least-privilege roles; admin keys rotated quarterly and on staff change.

## 8. Training requirements
Half-day operator training (control room), half-day engineering training (scenarios, calibration honesty), one hour administrator training (install, backup, upgrade, roles). Deliverable: `MINE-OS-USER-AND-ENGINEERING-GUIDE` plus the training checklist in the commissioning docs.

## 9. Acceptance criteria
The signed matrices: `docs/deployment/PRODUCTION-ACCEPTANCE-TESTS.md`, the commissioning checklist, and the UAT sign-off in `MINING-SITE-COMMISSIONING.md` step 15.

## 10. Deployment estimate framework
Estimate = fixed software core (install + verify: 0.5–1 day) + identity/network/TLS (1–3 days) + equipment/tag mapping (scale with devices) + control commissioning (only if approved, per device class) + training (1 day) + travel/availability. Adapt the day ranges to the site's IT responsiveness; they are planning ranges, not quotations.
