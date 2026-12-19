# HTTP API Reference

PsiTransfer exposes endpoints for streaming uploads, resumable Tus uploads, bucket downloads, self-deletion, upload invite tokens, and admin management. All paths below assume the default `baseUrl: "/"` and `uploadAppPath: "/"`.

## Authentication Headers

| Header | Used by | Description |
|---|---|---|
| `X-Passwd` | `/admin/*`, `/invites`, `PUT`, `/files/*`, `/config.json` | Admin password (`PSITRANSFER_ADMIN_PASS`) on admin/invite routes, or upload password (`PSITRANSFER_UPLOAD_PASS`) on upload routes |
| `X-Invite-Token` | `PUT`, `/files/*`, `/config.json` | Scoped upload invite token (`?invite=<token>` query param is also accepted on `PUT` and `/config.json`; Tus `/files/*` requires the header) |
| `X-Download-Pass` | `GET /:sid.json`, `PUT` | ASCII bucket download password |
| `X-Download-Pass-B64` | `GET /:sid.json` | Base64-encoded UTF-8 bucket download password (for non-ASCII passwords) |

Repeated failed authentication attempts are rate-limited per client IP and return `429 Too Many Requests` with a `Retry-After` header.

---

## Direct Streaming Uploads (`PUT`)

Upload a single file in one HTTP request without implementing the Tus protocol. Compatible with `curl -T`.

- `PUT /:filename`
- `PUT /files/:filename`

The request body is streamed directly to disk with live byte-limit enforcement against `maxFileSize`, `maxBucketSize`, and any active invite limits. Exceeding the limit aborts the write, removes the partial file, and responds with `413 Payload Too Large`.

### Request Headers

| Header | Required | Default | Description |
|---|---|---|---|
| `X-Passwd` | If `uploadPass` set | — | Upload password (omit if using an invite token) |
| `X-Invite-Token` | No | — | Upload invite token (or pass `?invite=<token>`) |
| `X-Retention` | No | `defaultRetention` | Retention key from `config.retentions` (e.g., `one-time`, `3600`, `86400`, `604800`) |
| `X-Bucket-Password` | If required or link name | — | Download password for the bucket (`X-Download-Pass` is also accepted) |
| `X-Comment` | No | `""` | File comment (truncated to 1000 characters) |
| `X-Sid` | No | random 12-hex ID | Custom link name (canonical lowercase alphanumeric `[a-z0-9]{1,64}`, requires a password and `one-time` or `<= 86400` retention) or existing unlocked bucket ID |
| `X-Lock` | No | `true` | Set to `false`, `no`, or `0` to keep the bucket open for additional files |
| `Content-Type` | No | `application/octet-stream` | Stored MIME type |
| `Accept` | No | `text/plain` | Set to `application/json` for structured JSON output |

### Response

- **Status**: `201 Created`
- **Headers**:
  - `X-Sid`: Bucket ID
  - `X-Delete-Token`: High-entropy self-delete token (returned when creating a new bucket)
  - `X-Delete-Url`: Full self-delete URL (returned when creating a new bucket)
- **Body (`text/plain`, default)**: The share URL followed by a newline.
- **Body (`Accept: application/json`)**:

```json
{
  "sid": "a1b2c3d4e5f6",
  "key": "550e8400-e29b-41d4-a716-446655440000",
  "name": "report.pdf",
  "size": 1048576,
  "url": "https://transfer.example.com/a1b2c3d4e5f6",
  "fileUrl": "https://transfer.example.com/files/a1b2c3d4e5f6++550e8400-e29b-41d4-a716-446655440000",
  "deleteUrl": "https://transfer.example.com/delete/a1b2c3d4e5f6/8kL2...",
  "deleteToken": "8kL2..."
}
```

### Multi-File `PUT` Upload Example

Pass `X-Lock: false` on the first file, reuse the returned `X-Sid`, and let the final file lock the bucket:

```bash
SID=$(curl -sS -D - -o /dev/null -T part1.bin \
  -H "X-Passwd: replace-with-upload-password" \
  -H "X-Lock: false" \
  https://transfer.example.com/files/part1.bin | awk -F': ' '/^[xX]-[sS]id:/ {print $2}' | tr -d '\r')

curl -T part2.bin \
  -H "X-Passwd: replace-with-upload-password" \
  -H "X-Sid: $SID" \
  https://transfer.example.com/files/part2.bin
```

---

## Uploader Self-Delete

When a bucket is created via Tus (`POST /files/`) or `PUT`, the server generates a random delete token, stores only its SHA-256 hash in bucket metadata, and returns the token once in `X-Delete-Token`.

- `GET /delete/:sid/:token` — Renders an HTML confirmation page with a `POST` form. `GET` never deletes data, so chat apps and email scanners that prefetch links cannot destroy a bucket.
- `POST /delete/:sid/:token` — Permanently deletes the bucket. Returns HTML for browser form submits or `{"deleted": true, "sid": "..."}` when `Accept: application/json` is set.
- `DELETE /delete/:sid/:token` — Permanently deletes the bucket and returns `200 OK` with `{"deleted": true, "sid": "..."}`.

Returns `404 Not Found` if the bucket does not exist or the token does not match.

---

## Upload Invite Links

Requires `PSITRANSFER_ADMIN_PASS` (or falls back to `uploadPass` when `adminPass` is unset). Invites are persisted atomically to `<uploadDir>/.invites.json`.

### List Active Invites

`GET /invites`

```bash
curl -H "X-Passwd: replace-with-admin-password" https://transfer.example.com/invites
```

Returns a JSON array of active (non-expired, non-exhausted) invites, each including its `url` (`/?invite=<token>`).

### Create an Invite

`POST /invites`

| Body Field | Type | Default | Description |
|---|---|---|---|
| `expiresIn` | `number` | `86400` | Lifetime in seconds (capped at `2592000` / 30 days) |
| `maxUses` | `integer` | `1` | Number of buckets allowed (`1`–`100`) |
| `maxFileSize` | `number \| null` | `null` | Optional per-file byte limit (tightened against server `maxFileSize`) |
| `maxBucketSize` | `number \| null` | `null` | Optional per-bucket byte limit (tightened against server `maxBucketSize`) |
| `retention` | `string \| null` | `null` | Optional locked retention key (must exist in `config.retentions`) |
| `label` | `string` | `""` | Optional admin note (up to 120 characters) |

```bash
curl -X POST https://transfer.example.com/invites \
  -H "X-Passwd: replace-with-admin-password" \
  -H "Content-Type: application/json" \
  -d '{
    "expiresIn": 86400,
    "maxUses": 1,
    "maxFileSize": 52428800,
    "retention": "86400",
    "label": "Vendor logs"
  }'
```

Returns `201 Created` with the created invite object and its upload `url`.

### Revoke an Invite

`DELETE /invites/:token`

Returns `204 No Content` on success or `404 Not Found` if the token does not exist.

---

## Admin Endpoints

Enabled when `PSITRANSFER_ADMIN_PASS` is configured. All requests require `X-Passwd`.

- `GET /admin/data.json` — Returns all active buckets and file entries (including `downloads` counts). Password hashes and delete token hashes are stripped; for password-protected buckets, `_password: true` is set and `key`, `metadata.key`, and `url` are omitted.
- `DELETE /admin/:sid` — Permanently deletes an entire bucket (`204 No Content`, or `404 Not Found`).
- `DELETE /admin/:sid/:key` — Permanently deletes a single file from a bucket (`204 No Content`, or `404 Not Found`).

---

## Bucket Listing and Downloads

- `GET /:sid` — Renders the download page (inlining the file list for public buckets or the password prompt for protected buckets).
- `GET /:sid.json` — Returns bucket metadata (`items`, `archiveToken`, `config`). Protected buckets require `X-Download-Pass` (ASCII) or `X-Download-Pass-B64` (base64 UTF-8).
- `GET /files/:sid++:key` — Downloads a single file (supports HTTP `Range` requests for resuming). Returns `404` for a missing file and `500` for a storage fault.
- `GET /files/:sid++:archiveToken.zip` — Streams all files in the bucket as a ZIP archive.
- `GET /files/:sid++:archiveToken.tar.gz` — Streams all files in the bucket as a `.tar.gz` archive.

---

## Resumable Uploads (Tus 1.0.0)

The web UI uploads files using the [tus.io](https://tus.io) protocol under `/files`:

1. `POST /files/` with `Tus-Resumable: 1.0.0`, `Upload-Length`, and base64 `Upload-Metadata` (`name`, `sid`, `retention`, optional `password`, `comment`, `type`). Returns `201 Created` with `Location` and (on the first file of a bucket) `X-Delete-Token`.
2. `PATCH /files/:sid++:key` to append chunks with `Upload-Offset`.
3. `PATCH /files/:sid?lock=yes` to lock the bucket after all files finish uploading (and consume a single-use invite token if used).
