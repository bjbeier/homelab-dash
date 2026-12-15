# HomeLab Dashboard

Lightweight single-container homelab dashboard with in-UI service management, official icon resolution, Uptime Kuma status caching, on-demand Docker telemetry, and optional password protection.

## Features
- **Zero Hardcoded Data**: All services, categories, servers, and branding live in `/app/data/services.json` and `/app/data/config.json` (mounted from `./data` and excluded from Git).
- **In-UI Management**: Add, edit, delete, and drag-and-drop reorder service cards directly in the browser; collapse/expand categories.
- **Official Icon Resolver**: Pulls official project icons from `selfh.st/icons`, GitHub repo avatars/meta, or project homepages and caches them locally in `/app/data/icons/`.
- **Low-Noise Telemetry**:
  - **Uptime Kuma**: Reads one cached status-page endpoint (`45s` TTL) instead of duplicating health checks.
  - **Host & Docker**: Reads `/proc` + `/var/run/docker.sock:ro` (`15s` TTL) for host CPU/RAM/Disk and running container counts.
  - **Per-Container Telemetry Modal**: Queries `docker inspect` + single-shot `docker stats` **on demand** when you click the chart icon on a container card.
- **Optional Login Password**: Enable in **Settings → Security** as a second layer under Cloudflare Access.

## GitHub + `ghcr.io` Setup (Option B)

1. Push this repository to GitHub (`main`).
2. GitHub Actions (`.github/workflows/docker.yml`) automatically builds and publishes `ghcr.io/<your-github-username>/homelab-dash:latest`.
3. Update `docker-compose.yml` with your GitHub username, place your `services.json` and `config.json` inside `./data/`, and run:
   ```bash
   docker compose pull && docker compose up -d
   ```
4. Point your reverse proxy or Cloudflare Tunnel (e.g., DockFlare) at `http://<host-ip>:8080`.
