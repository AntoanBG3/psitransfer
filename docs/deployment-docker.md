# Docker Deployment

Prebuilt `linux/amd64` images are published to GitHub Container Registry from the `main` branch:

- `ghcr.io/antoanbg3/wizard-psitransfer:wizard` — latest tested build (updated on every push and weekly on Monday)
- `ghcr.io/antoanbg3/wizard-psitransfer:<upstream-sha>-<fork-sha>` — immutable tag for pinning or rollbacks

## Volume Permissions

The container runs as the unprivileged `node` user (UID `1000`, GID `1000`) and stores uploaded files, bucket metadata, `.invites.json`, `.daily-totals.json`, and `.log-key` under `/data`. Ensure the host mount is owned by `1000:1000`:

```bash
mkdir -p data
sudo chown -R 1000:1000 data
```

## Hardened Docker Compose

The image runs cleanly with a read-only root filesystem, dropped Linux capabilities, and `no-new-privileges`:

```yaml
services:
  psitransfer:
    image: ghcr.io/antoanbg3/wizard-psitransfer:wizard
    container_name: psitransfer
    restart: unless-stopped
    init: true
    read_only: true
    tmpfs:
      - /tmp
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    mem_limit: 512m
    environment:
      TZ: UTC
      PSITRANSFER_UPLOAD_PASS: ${UPLOAD_PASS}
      PSITRANSFER_ADMIN_PASS: ${ADMIN_PASS}
      PSITRANSFER_TRUST_PROXY: "1"
      PSITRANSFER_DEFAULT_RETENTION: "604800"
      PSITRANSFER_MAX_AGE: "34560000"
    volumes:
      - ./data:/data
    ports:
      - "3000:3000"
    healthcheck:
      # robots.txt is served from memory/image and does not wake sleeping disks
      test: ["CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:3000/robots.txt"]
      interval: 60s
      timeout: 5s
      retries: 3
```

## Updating and Rolling Back

Update to the latest `wizard` build:

```bash
docker compose pull
docker compose up -d
```

To roll back, replace `:wizard` with an earlier `<upstream-sha>-<fork-sha>` image tag from the [GitHub Packages list](https://github.com/AntoanBG3/wizard-psitransfer/pkgs/container/wizard-psitransfer) and re-run `docker compose pull && docker compose up -d`.
