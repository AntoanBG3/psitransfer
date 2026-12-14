# Systemd Deployment

To run PsiTransfer directly on Linux without Docker, install Node.js 24 or newer and run the server under a dedicated non-root system user.

## Build and Install

```bash
sudo mkdir -p /opt/psitransfer /var/lib/psitransfer
sudo useradd --system --home-dir /opt/psitransfer --shell /usr/sbin/nologin psitransfer

git clone -b wizard https://github.com/AntoanBG3/psitransfer.git /tmp/psitransfer
sudo cp -a /tmp/psitransfer/. /opt/psitransfer/
rm -rf /tmp/psitransfer

cd /opt/psitransfer/app && sudo npm ci && sudo npm run build
cd /opt/psitransfer && sudo npm ci --omit=dev
sudo chown -R psitransfer:psitransfer /opt/psitransfer /var/lib/psitransfer
```

## Unit File

Copy [psitransfer.service](psitransfer.service) to `/etc/systemd/system/psitransfer.service`, configure `PSITRANSFER_UPLOAD_DIR=/var/lib/psitransfer` plus any password or retention environment variables (or a `config.production.js`), then enable and start the service:

```bash
sudo cp /opt/psitransfer/docs/psitransfer.service /etc/systemd/system/psitransfer.service
sudo systemctl daemon-reload
sudo systemctl enable --now psitransfer
sudo systemctl status psitransfer
```
