#!/bin/bash
set -e

SERVER_USER="${VPS_USER:-ubuntu}"
SERVER_IP="${VPS_HOST:-213.35.118.26}"
SSH_KEY="${SSH_KEY_PATH:-$HOME/Documents/Web Develop/Server Singapore/Lazarus/ssh-key-Lazarus.key}"
REMOTE_DIR="/home/ubuntu/kisahkomisi-bot"

echo "🚀 [1/3] Syncing code to SG2 Executor ($SERVER_IP)..."
rsync -avz -e "ssh -i \"$SSH_KEY\"" \
  --exclude 'node_modules' \
  --exclude '.env' \
  --exclude '.git' \
  --exclude 'data/*.db*' \
  ./kisahkomisi-bot/ "$SERVER_USER@$SERVER_IP:$REMOTE_DIR/kisahkomisi-bot/"

echo "📦 [2/3] Installing dependencies & restarting kisahkomisi-bot.service..."
ssh -i "$SSH_KEY" "$SERVER_USER@$SERVER_IP" "bash -s" << 'REMOTE_SCRIPT'
  cd /home/ubuntu/kisahkomisi-bot
  npm install --omit=dev
  sudo systemctl restart kisahkomisi-bot.service
  systemctl is-active kisahkomisi-bot.service
REMOTE_SCRIPT

echo "✅ Deployment finished successfully!"
