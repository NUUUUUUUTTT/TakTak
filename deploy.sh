#!/bin/bash
# tak tak deploy script for HandyHost VPS
# Usage: ./deploy.sh <VPS_HOST> <VPS_USER>

set -e

HOST=${1:-"your-vps-host"}
USER=${2:-"root"}
APP_DIR="/opt/taktak"

echo "=== Deploying tak tak to $USER@$HOST ==="

# Upload files
echo "[1/4] Uploading files..."
ssh $USER@$HOST "mkdir -p $APP_DIR"
rsync -avz --exclude 'node_modules' --exclude '.env' --exclude 'uploads' ./ $USER@$HOST:$APP_DIR/

# Upload .env if exists
if [ -f .env.production ]; then
  echo "[2/4] Uploading .env..."
  scp .env.production $USER@$HOST:$APP_DIR/server/.env
else
  echo "[2/4] No .env.production found, skipping..."
fi

# Install deps and restart
echo "[3/4] Installing dependencies..."
ssh $USER@$HOST "cd $APP_DIR/server && npm ci --production"

echo "[4/4] Restarting with pm2..."
ssh $USER@$HOST "pm2 delete taktak 2>/dev/null || true; cd $APP_DIR && pm2 start server/index.js --name taktak"
ssh $USER@$HOST "pm2 save"

echo ""
echo "=== Deploy complete! ==="
echo "Check: http://$HOST:3000"
