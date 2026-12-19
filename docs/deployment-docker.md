# Docker Deployment

Docker builds the image directly from this repository. `main` is the latest version; replace it with a commit SHA to pin one.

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
    image: wizard-psitransfer
    build: https://github.com/AntoanBG3/wizard-psitransfer.git#main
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

Update to the latest `main`:

```bash
docker compose build --pull
docker compose up -d
```

To roll back, replace `#main` in the `build` URL with the full SHA of an earlier [commit](https://github.com/AntoanBG3/wizard-psitransfer/commits/main) and re-run `docker compose build && docker compose up -d`.
