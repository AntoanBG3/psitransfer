# Configuration

Default values live in [config.js](../config.js). Override them with a `config.<NODE_ENV>.js` file or with `PSITRANSFER_`-prefixed environment variables rather than editing `config.js` directly.

## Precedence

1. Defaults from `config.js`
2. `config.<NODE_ENV>.js` (loaded when `NODE_ENV` is set and the file exists, such as `config.production.js` or [config.dev.js](../config.dev.js))
3. `PSITRANSFER_*` environment variables (highest priority)

## Environment Variables

Convert any camelCase key in `config.js` to `UPPER_SNAKE_CASE` with a `PSITRANSFER_` prefix:

```bash
export NODE_ENV=production
export PSITRANSFER_PORT=8080
export PSITRANSFER_UPLOAD_PASS="replace-with-upload-password"
export PSITRANSFER_ADMIN_PASS="replace-with-admin-password"
export PSITRANSFER_RETENTIONS='{"one-time":"one time download","86400":"1 Day","604800":"1 Week"}'
export PSITRANSFER_MAX_FILE_SIZE=2147483648
export PSITRANSFER_MAX_BUCKET_SIZE=10737418240
node app.js
```

### Parsing Rules

- **Booleans** (`requireBucketPassword`, `disableQrCode`): Accepts `true`/`1` and `false`/`0` (case-insensitive).
- **Disableable fields** (`adminPass`, `uploadPass`, `sslKeyFile`, `sslCertFile`, `accessLog`, `forceHttps`, `port`, `sslPort`): Setting the string `false` disables the feature.
- **Reverse proxy (`trustProxy`)**: Accepts `true`, `false`, an integer hop count (e.g., `1`), or an IP/CIDR/subnet list (e.g., `loopback` or `10.0.0.2`). Configure this behind Nginx, Caddy, or a tunnel so logs and per-IP auth rate limiting use the real client address.
- **JSON objects** (`retentions`, `fileUploadedWebhook`, `fileDownloadedWebhook`): Parsed via `JSON.parse`. Because the default webhook values are `null` (`typeof null === 'object'`), wrap webhook URLs in JSON quotes when passing them through environment variables:

```bash
PSITRANSFER_FILE_UPLOADED_WEBHOOK='"http://notify-service:8080/upload"'
```

## Sub-Path Hosting

To serve PsiTransfer under a prefix (for example `/share/`) or move the upload page to a sub-path (for example `/share/upload/`), set `PSITRANSFER_BASE_URL` and optionally `PSITRANSFER_UPLOAD_APP_PATH`. When `uploadAppPath` does not already begin with `baseUrl`, PsiTransfer joins them automatically without duplicating the prefix.

## TLS / Reverse Proxy

Terminating TLS at a reverse proxy such as Nginx is recommended; see [nginx-ssl-example.conf](nginx-ssl-example.conf). Ensure the proxy forwards Tus headers (`Tus-Resumable`, `Upload-Length`, `Upload-Offset`, `Upload-Metadata`) and allows large request bodies (`client_max_body_size 0;` in Nginx) for chunked uploads and `PUT` streams.

For built-in Node TLS instead, set `sslPort`, `sslKeyFile`, and `sslCertFile`, and optionally set `port` to `false` to disable plain HTTP.

## Webhooks

Configure `fileUploadedWebhook` or `fileDownloadedWebhook` to send an HTTP `POST` with a JSON payload on upload completion or download.

### `fileUploadedWebhook`

Fired once per completed file (multiple files in the same bucket share `metadata.sid` and have distinct `metadata.key` values):

```json
{
  "metadata": {
    "sid": "6055ab792b6c",
    "retention": "3600",
    "_password": true,
    "name": "report.pdf",
    "comment": "Quarterly summary",
    "type": "application/pdf",
    "key": "135a3814-df46-4e23-b061-03bdda13425c",
    "createdAt": "1733500000000"
  },
  "date": 1733500001234
}
```

Bucket passwords are stripped from the payload and replaced with `"_password": true`.

### `fileDownloadedWebhook`

Fired on completed file and archive downloads (`fileDownloaded` and `archiveDownloaded`):

```json
{
  "fid": "6055ab792b6c",
  "file": "report.pdf",
  "date": 1733500099415
}
```
