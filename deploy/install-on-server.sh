#!/usr/bin/env bash
# First install on the Ubuntu box. Run as cristian, from a copy of this repo.
# sudo is required for apt, /opt/vod, systemd, and the Samba library path.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE_BIN="$(command -v node)"
if [[ -z "$NODE_BIN" ]]; then
  echo "node is not on PATH" >&2
  exit 1
fi

sudo apt-get update
sudo apt-get install -y ffmpeg

sudo mkdir -p /opt/vod
sudo chown cristian:cristian /opt/vod
if [[ "$ROOT" != "/opt/vod" ]]; then
  mkdir -p /opt/vod
  tar -C "$ROOT" -cf - \
    --exclude node_modules \
    --exclude resources \
    --exclude frontend/dist \
    . | tar -C /opt/vod -xf -
fi

cd /opt/vod
npm install
npm install --prefix backend
npm install --prefix frontend
npm run build --prefix frontend

sudo cp /opt/vod/deploy/vod.service /etc/systemd/system/vod.service
sudo sed -i "s|^ExecStart=.*|ExecStart=${NODE_BIN} /opt/vod/backend/server.js|" /etc/systemd/system/vod.service

# L: should be the library on the Samsung, not the empty folder on the OS disk.
if [[ -f /etc/samba/smb.conf ]]; then
  sudo sed -i 's|path = /mnt/library|path = /mnt/scratch/library|' /etc/samba/smb.conf
  sudo smbcontrol all reload-config || true
fi

sudo mkdir -p /mnt/scratch/library
sudo chown cristian:cristian /mnt/scratch/library

sudo systemctl daemon-reload
sudo systemctl enable vod
echo "Unit installed. Start it after the library copy has finished:"
echo "  sudo systemctl start vod"
