const path = require('path');
const fs = require('fs');

// Default Config
// Do not edit this, generate a config.<ENV>.js for your NODE_ENV
// or use ENV-VARS like PSITRANSFER_PORT=8000
const config = {
  "uploadDir": path.resolve(__dirname + '/data'),
  // set to serve PsiTransfer from a sub-path
  "baseUrl": '/',
  // use to set custom upload url (subfolder to baseUrl)
  "uploadAppPath": '/',
  "iface": '0.0.0.0',
  // set to false to disable HTTP
  "port": 3000,
  // HTTPS, set all 3 values to enable
  "sslPort": 8443,
  "sslKeyFile": false,
  "sslCertFile": false,
  // Force redirect to https
  // can be true or a specific url like https://example.com:8443
  // keep empty to disable
  "forceHttps": '',
  // Use trust proxy to tell visitors apart (logs, rate limits) when reverse proxy are used
  // see https://expressjs.com/en/guide/behind-proxies.html for options
  "trustProxy": '',
  // retention options in seconds:label
  "retentions": {
    "one-time": "one time download",
    "3600": "1 Hour",
    "21600": "6 Hours",
    "86400": "1 Day",
    "259200": "3 Days",
    "604800": "1 Week",
    "1209600": "2 Weeks",
    "2419200": "4 Weeks",
    "4838400": "8 Weeks"
  },
  // admin password, set to false to disable /admin page
  // to enable /admin page set your password like this:
  // "adminPass": "YourSecurePassword",
  "adminPass": false,
  // upload password, set to false to disable
  "uploadPass": false,
  // make the bucket-password field mandatory
  "requireBucketPassword": false,
  "defaultRetention": "604800",
  // expire every file after maxAge (eg never downloaded one-time files)
  "maxAge": 3600 * 24 * 75, // 75 days
  // maximum file-size for previews in byte
  "maxPreviewSize": Math.pow(2, 20) * 2, // 2MB
  "mailTemplate": 'mailto:?subject=File Transfer&body=You can download the files here: %%URL%%',
  // see https://github.com/expressjs/morgan
  // ids and tokens in :url and the address in :remote-addr are replaced with short hashes, see lib/accessLog.js
  // set to false to disable logging
  "accessLog": ':date[iso] :method :url :status :response-time :remote-addr',
  // event webhooks
  // invokes an HTTP POST to a url whenever a file is downloaded
  // for more info, see the webhooks section of docs/configuration.md
  "fileDownloadedWebhook": null,
  "fileUploadedWebhook": null,
  // Fallback language
  "defaultLanguage": "en",
  // Limit upload size
  "maxFileSize": null, // Math.pow(2, 30) * 2, // 2GB
  "maxBucketSize": null, // Math.pow(2, 30) * 2, // 10GB
  "plugins": ['file-downloaded-webhook', 'file-uploaded-webhook'],
  // Disable the QR code button for download url sharing, set to true to disable
  "disableQrCode": false,
  // wizard: anonymous totals per day in <uploadDir>/.daily-totals.json, set to false to disable
  "dailyTotals": true,
  // how many days of them are kept
  "dailyTotalsDays": 400,
};

// Load NODE_ENV specific config
const envConfFile = path.resolve(__dirname, `config.${ process.env.NODE_ENV }.js`);
if (process.env.NODE_ENV && fs.existsSync(envConfFile)) {
  Object.assign(config, require(envConfFile));
}

// Load config from ENV VARS
const BOOL_KEYS = new Set(['requireBucketPassword', 'disableQrCode', 'dailyTotals']);
const FALSE_DISABLES_KEYS = new Set([
  'adminPass',
  'uploadPass',
  'sslKeyFile',
  'sslCertFile',
  'accessLog',
  'forceHttps',
  'port',
  'sslPort',
]);

let envName;
for (let k in config) {
  envName = 'PSITRANSFER_' + k.replace(/([A-Z])/g, $1 => "_" + $1).toUpperCase();
  const raw = process.env[envName];
  if (raw !== undefined && raw !== '') {
    if (BOOL_KEYS.has(k)) {
      const lower = raw.toLowerCase();
      if (lower === 'true' || lower === '1') config[k] = true;
      else if (lower === 'false' || lower === '0') config[k] = false;
      else config[k] = Boolean(raw);
    } else if (FALSE_DISABLES_KEYS.has(k) && raw.toLowerCase() === 'false') {
      config[k] = false;
    } else if (k === 'trustProxy') {
      const lower = raw.toLowerCase();
      if (lower === 'true') config[k] = true;
      else if (lower === 'false') config[k] = false;
      else if (/^\d+$/.test(raw)) config[k] = parseInt(raw, 10);
      else config[k] = raw;
    } else if (typeof config[k] === 'number') {
      config[k] = parseInt(raw, 10);
    } else if (Array.isArray(config[k])) {
      config[k] = raw.split(',');
    } else if (typeof config[k] === 'object') {
      config[k] = JSON.parse(raw);
    } else {
      config[k] = raw;
    }
  }
}

if (!config.baseUrl.startsWith('/')) config.baseUrl = '/' + config.baseUrl;
if (!config.baseUrl.endsWith('/')) config.baseUrl = config.baseUrl + '/';
if (!config.uploadAppPath.startsWith('/')) config.uploadAppPath = '/' + config.uploadAppPath;
if (!config.uploadAppPath.endsWith('/')) config.uploadAppPath = config.uploadAppPath + '/';

if (!config.uploadAppPath.startsWith(config.baseUrl)) {
  config.uploadAppPath = config.baseUrl.slice(0, -1) + config.uploadAppPath;
}

// Load language files
config.languages = {
  [config.defaultLanguage]: require(`./lang/${ config.defaultLanguage }`) // default language
};
fs.readdirSync(path.resolve(__dirname, 'lang')).forEach(lang => {
  lang = lang.replace('.js', '');
  if (lang === config.defaultLanguage) return;
  config.languages[lang] = {
    ...config.languages[config.defaultLanguage],
    ...require(`./lang/${ lang }`)
  };
});

module.exports = config;
