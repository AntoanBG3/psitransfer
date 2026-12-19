# PsiTransfer (wizard fork)

Account-free, self-hosted file sharing with resumable uploads, streaming `curl -T` uploads, one-time upload invites, admin deletion, and a fast Windows 98 UI.

[![wizard image](https://github.com/AntoanBG3/wizard-psitransfer/actions/workflows/wizard.yml/badge.svg)](https://github.com/AntoanBG3/wizard-psitransfer/actions/workflows/wizard.yml)
[![License: BSD-2-Clause](https://img.shields.io/badge/license-BSD--2--Clause-blue.svg)](LICENSE)
[![Node.js >= 24](https://img.shields.io/badge/node-%3E%3D24-339933.svg)](package.json)

This is a maintained public fork of [psi-4ward/psitransfer](https://github.com/psi-4ward/psitransfer). The `main` branch automatically merges upstream `master` weekly, runs the full unit and integration test suite, and publishes multi-stage Alpine Docker images to GitHub Container Registry. On top of upstream PsiTransfer, it adds community-requested management and API features, broad security hardening, archive and asset performance optimizations, and a lightweight `98.css` interface.

## Quickstart

### Docker Compose

Create a `docker-compose.yml` (Docker builds the image from this repository) and ensure the host data directory is writable by UID `1000` (`node` inside the container):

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
    environment:
      TZ: UTC
      PSITRANSFER_UPLOAD_PASS: replace-with-upload-password
      PSITRANSFER_ADMIN_PASS: replace-with-admin-password
      PSITRANSFER_DEFAULT_RETENTION: "604800"
      PSITRANSFER_MAX_AGE: "34560000"
      PSITRANSFER_TRUST_PROXY: "1"
    volumes:
      - ./data:/data
    ports:
      - "3000:3000"
```

```bash
mkdir -p data && sudo chown -R 1000:1000 data
docker compose up -d
```

The first start builds the image, which takes a few minutes. To update later, run `docker compose build --pull && docker compose up -d`.

The upload interface is available at `http://localhost:3000/` and the admin panel at `http://localhost:3000/admin`.

### Docker Run

```bash
mkdir -p data && sudo chown -R 1000:1000 data
docker build -t wizard-psitransfer https://github.com/AntoanBG3/wizard-psitransfer.git#main
docker run -d --name psitransfer \
  -p 3000:3000 \
  -e PSITRANSFER_ADMIN_PASS=replace-with-admin-password \
  -e PSITRANSFER_UPLOAD_PASS=replace-with-upload-password \
  -v "$PWD/data:/data" \
  wizard-psitransfer
```

### From Source

Requires Node.js 24 or newer.

```bash
git clone https://github.com/AntoanBG3/wizard-psitransfer.git
cd wizard-psitransfer

# Build the Vue frontend bundles
cd app && npm ci && npm run build && cd ..

# Install server dependencies and start
npm ci
PSITRANSFER_ADMIN_PASS=replace-with-admin-password npm start
```

## What This Fork Adds

### Features

- **Admin bucket and file management**: Delete entire buckets or individual files from `/admin`, open or copy share links directly, and inspect per-file and per-bucket download counts.
- **Streaming HTTP `PUT` upload API**: Upload files directly from scripts or terminals with `curl -T`, supporting retention, download passwords, comments, custom bucket IDs, upload passwords, invite tokens, and JSON responses.
- **Uploader self-delete links**: Every uploaded bucket receives a high-entropy delete token. Opening `/delete/:sid/:token` renders a confirmation page (preventing chat link-preview bots from deleting files), while `POST` or `DELETE` permanently removes the bucket.
- **One-time and expiring upload invites**: When `uploadPass` is set, admins can mint revocable `/?invite=<token>` links from `/admin` or `/invites` with configurable expiration, use limits, and per-invite file size, bucket size, and retention caps.
- **Spoken-friendly link names**: Choose a memorable URL slug (such as `trip-photos`) instead of a random 12-character hex ID. Non-random link names enforce a download password, cap retention at one day or one-time, and canonicalize case, hyphens, underscores, and spaces on lookup.
- **Upload and download UX fixes**: Disambiguates duplicate filenames on folder drops, shows configured file/bucket size limits upfront, warns on tab close during active uploads, adds an active upload cancel button, hides `.zip`/`tar.gz` buttons on single-file buckets, fixes query-string and trailing-slash download URLs, stops password managers from autofilling the bucket encryption field, supports non-ASCII download passwords, fixes Office OpenXML (`.docx`, `.xlsx`, `.pptx`) text misdetection, and renders SVG previews safely.

### Security Hardening

- **Argon2id password hashing**: Bucket passwords are stored as Argon2id hashes with bounded concurrency and per-IP rate limiting on failed authentication attempts.
- **Strict upload and archive validation**: Enforces `Upload-Length` and flat-archive safe basenames, strips password hashes from `HEAD`/JSON metadata, allowlists Tus metadata keys, prevents prototype collisions in the bucket database, and locks buckets reliably when `uploadPass` is enabled.
- **Atomic one-time downloads**: Claims one-time files atomically so concurrent requests cannot download a one-time file twice, while `HEAD` probes never consume a file.
- **Sandboxed image previews**: Inline image previews send `X-Content-Type-Options: nosniff` and a `default-src 'none'; style-src 'unsafe-inline'; sandbox` CSP header.
- **Modern Node runtime**: Replaces the unmaintained `fs-promise` dependency with native `fs.promises` and fixes boolean, `false`-disabling, and `trustProxy` environment variable parsing.

### Performance and Interface

- **Win98 interface**: Replaces Bootstrap 3 with a Windows 98 theme built on vendored [98.css](https://github.com/jdan/98.css) (MIT), keeping upstream Vue templates compatible.
- **Fast page loads**: Serves content-hashed static assets (`app/~<hash>/`, `assets/~<hash>/`) with one-year `immutable` caching, pre-compresses assets in memory at startup (Brotli 11 / Gzip 9), inlines initial page data (`PSITRANSFER_PRELOAD`), and emits `Link` Early Hints headers.
- **High-throughput archives and uploads**: Stores already-compressed media and high-entropy files inside ZIP archives without re-deflating, skips gzip on mostly-compressed `.tar.gz` buckets, uses adaptive 5–50 MB Tus upload chunks, and wakes sleeping storage disks when upload or download pages are opened.

See [wizard/README.md](wizard/README.md) for benchmarks and architectural notes.

## Quick API Examples

Upload a file with `curl -T` (returns the share URL as plain text, or JSON with `Accept: application/json`):

```bash
curl -T report.pdf \
  -H "X-Passwd: replace-with-upload-password" \
  -H "X-Retention: 86400" \
  -H "X-Bucket-Password: download-secret" \
  -H "Accept: application/json" \
  https://transfer.example.com/files/report.pdf
```

Create a single-use upload invite link capped at 100 MB and valid for 24 hours:

```bash
curl -X POST https://transfer.example.com/invites \
  -H "X-Passwd: replace-with-admin-password" \
  -H "Content-Type: application/json" \
  -d '{"maxUses": 1, "expiresIn": 86400, "maxFileSize": 104857600, "label": "Client assets"}'
```

Delete a bucket from the admin API or with the uploader's self-delete token:

```bash
# Admin delete
curl -X DELETE -H "X-Passwd: replace-with-admin-password" \
  https://transfer.example.com/admin/a1b2c3d4e5f6

# Uploader self-delete
curl -X DELETE https://transfer.example.com/delete/a1b2c3d4e5f6/<delete-token>
```

For full request/response schemas, headers, and status codes, see [docs/api.md](docs/api.md).

## Configuration

Every setting in [config.js](config.js) can be overridden with a `PSITRANSFER_`-prefixed environment variable or a `config.<NODE_ENV>.js` file.

| Variable | Default | Description |
|---|---|---|
| `PSITRANSFER_PORT` | `3000` | HTTP listen port (`false` disables HTTP) |
| `PSITRANSFER_UPLOAD_DIR` | `/data` (Docker) | Directory for uploaded files, bucket metadata, and `.invites.json` |
| `PSITRANSFER_UPLOAD_PASS` | `false` | Password required to upload files (invites can grant scoped access) |
| `PSITRANSFER_ADMIN_PASS` | `false` | Password enabling `/admin`, admin deletion, and `/invites` |
| `PSITRANSFER_REQUIRE_BUCKET_PASSWORD` | `false` | Require a download password on every upload |
| `PSITRANSFER_DEFAULT_RETENTION` | `604800` | Default retention key in seconds (`604800` = 1 week) |
| `PSITRANSFER_RETENTIONS` | see `config.js` | JSON map of allowed retention keys to display labels |
| `PSITRANSFER_MAX_AGE` | `6480000` | Hard upper age limit in seconds (cleans up un-downloaded one-time buckets) |
| `PSITRANSFER_MAX_FILE_SIZE` | `null` | Maximum single file size in bytes |
| `PSITRANSFER_MAX_BUCKET_SIZE` | `null` | Maximum total bucket size in bytes |
| `PSITRANSFER_TRUST_PROXY` | `""` | Express `trust proxy` setting (`true`, hop count, or proxy IP/CIDR) |
| `PSITRANSFER_BASE_URL` | `/` | Sub-path prefix when serving behind a reverse proxy |
| `PSITRANSFER_UPLOAD_APP_PATH` | `/` | Custom upload page sub-path beneath `baseUrl` |
| `PSITRANSFER_DISABLE_QR_CODE` | `false` | Hide the QR code share button |
| `PSITRANSFER_DAILY_TOTALS` | `true` | Keep anonymous totals per day in `<uploadDir>/.daily-totals.json` (`false` disables) |
| `PSITRANSFER_DAILY_TOTALS_DAYS` | `400` | Number of days of totals to keep |

See [docs/configuration.md](docs/configuration.md) for webhooks, SSL, reverse proxy setup, the event log, and daily totals.

## Documentation

- [docs/api.md](docs/api.md) — HTTP `PUT` upload API, self-delete, invites, admin, and download endpoints
- [docs/configuration.md](docs/configuration.md) — Config files, environment variables, SSL, and webhooks
- [docs/deployment-docker.md](docs/deployment-docker.md) — Docker and Docker Compose deployment, tags, and rollbacks
- [docs/deployment-systemd.md](docs/deployment-systemd.md) — Running as a systemd service
- [docs/layout-customization.md](docs/layout-customization.md) — Customizing templates and `98.css` styling
- [wizard/README.md](wizard/README.md) — Branch architecture, performance measurements, and CI merge workflow

## Upstream Pull Requests

Non-theme fixes and features from this fork have been submitted upstream to [psi-4ward/psitransfer](https://github.com/psi-4ward/psitransfer):

- Performance: [#377](https://github.com/psi-4ward/psitransfer/pull/377), [#378](https://github.com/psi-4ward/psitransfer/pull/378), [#379](https://github.com/psi-4ward/psitransfer/pull/379), [#380](https://github.com/psi-4ward/psitransfer/pull/380)
- Security and hardening: [#381](https://github.com/psi-4ward/psitransfer/pull/381), [#385](https://github.com/psi-4ward/psitransfer/pull/385), [#386](https://github.com/psi-4ward/psitransfer/pull/386), [#387](https://github.com/psi-4ward/psitransfer/pull/387), [#388](https://github.com/psi-4ward/psitransfer/pull/388)
- Features and bug fixes: [#389](https://github.com/psi-4ward/psitransfer/pull/389), [#390](https://github.com/psi-4ward/psitransfer/pull/390), [#391](https://github.com/psi-4ward/psitransfer/pull/391), [#392](https://github.com/psi-4ward/psitransfer/pull/392)

## Development and Testing

```bash
# Backend unit and integration tests
npm test

# Frontend unit tests and production bundle
cd app && npm test && npm run build
```

Enable verbose server debug logs with `DEBUG=psitransfer:* npm start`.

## Contributing

Open an issue or pull request on this repository for fork-specific bugs or improvements. General fixes that do not depend on the Win98 theme are submitted to upstream [psi-4ward/psitransfer](https://github.com/psi-4ward/psitransfer) as well.

## License

BSD-2-Clause License © Christoph Wiechert and contributors — see [LICENSE](LICENSE).
Vendored `98.css` is licensed under the MIT License — see [public/assets/98/LICENSE](public/assets/98/LICENSE).
