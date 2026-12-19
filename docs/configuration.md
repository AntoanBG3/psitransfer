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

- **Booleans** (`requireBucketPassword`, `disableQrCode`, `dailyTotals`): Accepts `true`/`1` and `false`/`0` (case-insensitive).
- **Disableable fields** (`adminPass`, `uploadPass`, `sslKeyFile`, `sslCertFile`, `accessLog`, `forceHttps`, `port`, `sslPort`): Setting the string `false` disables the feature.
- **Reverse proxy (`trustProxy`)**: Accepts `true`, `false`, an integer hop count (e.g., `1`), or an IP/CIDR/subnet list (e.g., `loopback` or `10.0.0.2`). Configure this behind Nginx, Caddy, or a tunnel so per-IP auth rate limiting and the address hashes in the logs are based on the real client address.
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

## Event Log

Besides the access log, the server writes one line per event to stdout: time, level, event name, and `key=value` fields. Values that are not plain words are quoted JSON strings, so client input cannot break or forge a line.

```text
2026-12-19T09:30:12.114Z info upload.completed req=5f0c2a91 via=tus transfer=3be1c07a52 file=90d4f1a6ce bytes=1048576 ms=2311
2026-12-19T09:31:40.870Z warn auth.failed req=c19e07d4 scope=admin reason=wrong_password ip=c27a90b4e1
```

| Events | Meaning |
|---|---|
| `auth.failed`, `auth.rate_limited` | Wrong password, invite, or delete token; `scope` is `upload`, `admin`, `download`, `link_name`, or `delete` |
| `upload.started`, `.completed`, `.aborted`, `.failed`, `.chunk_refused` | Uploads by Tus (`via=tus`) and `PUT` (`via=put`). An aborted Tus upload can be resumed and completed later; a refused chunk is retried by the client |
| `download.completed`, `.aborted`, `.failed` | Single files and archives (`archive=zip` or `tar.gz`). Each range request is a download of its own, as in the download counter |
| `invite.created`, `.reserved`, `.used`, `.released`, `.expired`, `.revoked` | An expired invite is noticed, and logged, the next time invites are looked up |
| `transfer.deleted`, `transfer.expired`, `transfer.expiry_failed` | Deletion by uploader or admin, and cleanup |
| `storage.error`, `request.failed`, `webhook.failed`, `totals.write_failed` | Faults, with the error code as `cause` |

- `req` is the same on all lines of one request.
- `transfer`, `file`, and `invite` are short keyed hashes, never the id or token itself, because a transfer id works like a key. The same transfer keeps the same hash; the secret key for it is in `<uploadDir>/.log-key`. Passwords, tokens, and file names are not logged.
- `ip`, and the address at the end of an access log line, is the same kind of hash: it shows which requests came from one address, not which address that was.
- The access log writes fixed paths such as `/admin` as they are. Everything else in a path is replaced with its hash in brackets (`GET /files/[3be1c07a52]`, the same hash as `transfer`), query strings are left out, and a referrer is cut to its origin. Successful requests for `/robots.txt` are left out, because health checks and monitors ask for it all day.
- Repeated `auth.*` and `storage.error` lines are written once and then summed up every minute (`repeated=17`), and at most 60 different ones per minute are told apart.

## Daily Totals

With `dailyTotals` on (the default), anonymous totals per UTC day are kept in `<uploadDir>/.daily-totals.json`: uploads, downloads, their bytes, aborted and failed transfers, failed sign-ins, rate limits, files deleted and expired, and storage errors by code. No ids, names, addresses, or tokens are stored. Days older than `dailyTotalsDays` are dropped. Switching the totals off leaves an existing file in place.

```bash
node cli.js totals        # the last 7 days
node cli.js totals 30     # the last 30 days
node cli.js totals 30 --json
docker exec psitransfer node cli.js totals
```

Counts are written about ten seconds after a transfer, when the disk is woken for a visitor, and on shutdown. Failed sign-ins and rate limits alone do not wake a sleeping disk and can be up to a day late. Counts not yet written are lost if the process is killed.
