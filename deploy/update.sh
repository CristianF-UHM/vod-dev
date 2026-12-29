#!/usr/bin/env bash
# Pull app code, rebuild the UI, restart the stream service.
# Media stays in RESOURCES_DIR and is not part of this repo.
set -euo pipefail
cd "$(dirname "$0")/.."

git pull --ff-only
npm install
npm install --prefix backend
npm install --prefix frontend
npm run build --prefix frontend
sudo systemctl restart vod
sudo systemctl --no-pager --lines=20 status vod
