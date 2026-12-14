# Layout Customization

The frontend is split into three Vue bundles mounted into Pug templates under `public/pug/`:

- `public/pug/upload.pug` (mounts on `#upload`)
- `public/pug/download.pug` (mounts on `#download`)
- `public/pug/admin.pug` (mounts on `#admin`)
- `public/pug/delete.pug` (server-rendered self-delete confirmation page)
- `public/pug/error.pug` (server-rendered error page)

Shared chrome lives in `public/pug/partials/`:

- `partials/head.pug` — `<head>` metadata, asset preloads, and stylesheet links
- `partials/window.pug` — Windows 98 frame and status bar wrapper
- `partials/footer.pug` — Help dialog and attribution
- `partials/head_custom.pug` — Hook for injecting custom stylesheets or meta tags

## Styling

This fork replaces Bootstrap 3 with a Windows 98 theme built on vendored [98.css](https://github.com/jdan/98.css) (`public/assets/98/`). [public/assets/styles.css](../public/assets/styles.css) maps the Bootstrap class names used inside the Vue templates onto `98.css` primitives, so customizing colors, typography, or layout requires editing `public/assets/styles.css` or `public/pug/partials/head_custom.pug` without touching the compiled Vue bundles.

In Docker deployments, bind-mount individual overrides over `/app/public/pug/partials/head_custom.pug` or `/app/public/assets/icon.svg` as needed. Because static assets are hashed and pre-compressed in memory at startup (`lib/assetVersion.js`), restart the container after changing static files so the new hash and compressed buffers take effect.
