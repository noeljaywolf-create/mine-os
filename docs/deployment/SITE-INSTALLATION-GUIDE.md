# Site Installation Guide

_Step-by-step procedure for installing MINE OS on a mining-site server.
The software installation steps marked ✔ were executed on a containerised Linux
stack; steps marked **[site]** require the customer's server/network and were not
executed in this environment._

## 1. Server requirements
- Linux server (Ubuntu 22.04/24.04 LTS or RHEL/Rocky 9 recommended), x86_64 or aarch64.
- Minimum 4 GB RAM / 10 GB free disk (installer-enforced); see `SERVER-SIZING.md` for the realistic production minimum (8 GB+).
- Docker Engine 24+ with Compose v2.
- A static IP on the site network; DNS/host name optional.

## 2. OS preparation **[site]**
```bash
sudo apt update && sudo apt install -y docker.io docker-compose-v2 openssl curl
sudo usermod -aG docker <admin-user>   # re-login afterwards
sudo systemctl enable --now docker
```

## 3. Network configuration **[site]**
- Assign the server IP, open only the SPA port (8080 default) to the site LAN/VPN, SSH to the admin network.
- Outbound HTTPS allowed to the IdP and (optionally) industrial gateway.
- No inbound DB/API access. See `NETWORK-AND-SECURITY.md`.

## 4. Get the code
```bash
git clone <repository-url> /opt/mineos   # or copy the release package
cd /opt/mineos
```

## 5. Install (✔ verified on the drill stack)
```bash
deploy/install.sh
```
The installer validates OS/arch/Docker/RAM/disk/port, creates `.env.production`
with generated secrets **once** (it prints the admin API key — store it in your
password manager), builds images and starts the stack, waiting for `/ready`.
Re-running is safe: existing config, volumes and backups are never overwritten.

## 6. Configure identity
- Preferred: set `OIDC_ISSUER`/`OIDC_AUDIENCE` (API) and `VITE_OIDC_*` (SPA build args), rebuild web. See `docs/operations/AUTHENTICATION.md`.
- Offline/simple: keep the generated API key. Investigation sign-in accepts it in the SPA's credential field.

## 7. TLS **[site]**
Terminate TLS at the site proxy/ingress in front of port 8080 (nginx example in `docs/operations/DEPLOYMENT.md` §4). Do not expose 8080 to the internet.

## 8. Verify (✔)
```bash
docker compose --env-file .env.production -f docker-compose.production.yml ps   # all healthy
curl -s http://127.0.0.1:8080/api/ready                                          # storeReachable:true
```
Then open `http://<server-ip>:8080/` → Investigations → enter site id + key → create/read/transition a record.

## 9. Backup verification (✔)
```bash
deploy/backup.sh
deploy/restore.sh backups/mineos-<stamp>.dump --yes   # on a non-production install first!
```
Schedule hourly backups + off-host copy (`BACKUP-AND-DISASTER-RECOVERY.md`).

## 10. Monitoring **[partially]**
- Prometheus profile: `docker compose --env-file .env.production -f docker-compose.production.yml --profile monitoring up -d`.
- Configure alerts per `docs/operations/RUNBOOK.md` §2.

## 11. Database initialisation
Automatic: the API container runs `dist/migrate.js` at every start (idempotent). Manual: `npm run db:migrate --workspace=@mine-os/api` with `DATABASE_URL`.

## 12. Site registration & equipment
- Site IDs are provisioned on first use by users with access (or inserted by an admin: `INSERT INTO sites (id,name) VALUES (...)`).
- Devices: `POST /devices` per equipment item (pump/generator/feeder/... with `externalKey`).
- Gateway connection and sensor mapping: SPA Telemetry module → Quick Connect.

## 13. Administrator account creation
There is no separate user table today: identity comes from the IdP (site/role claims) or API keys in `MINEOS_API_KEYS_JSON`. Create one key per person/integration with least-privilege roles and site lists; store them in the password manager.

## 14. Uninstall
`deploy/uninstall.sh` (keeps data) · `--purge-data` removes the database volume · `--purge-images` removes local images.

## 15. Known Windows/PowerShell pitfall
Binary dumps must not be redirected with PowerShell `>` (UTF-16 corruption). Use the provided scripts (bash) or `cmd /c`.
