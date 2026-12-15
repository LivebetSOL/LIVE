#!/usr/bin/env bash
# One-command install on a fresh Ubuntu 24.04 VPS (run as root):
#
#   curl -fsSL https://raw.githubusercontent.com/LivebetSOL/LIVE/main/deploy/install.sh -o install.sh
#   bash install.sh play.yourdomain.com stream.yourdomain.com
#
# Installs Node 22, Caddy (HTTPS), MediaMTX (live video), the game server, and starts everything.
# Safe to run again to update: it pulls the latest code and restarts.
set -euo pipefail

GAME_DOMAIN="${1:?usage: install.sh GAME_DOMAIN STREAM_DOMAIN}"
STREAM_DOMAIN="${2:?usage: install.sh GAME_DOMAIN STREAM_DOMAIN}"
REPO="${REPO:-https://github.com/LivebetSOL/LIVE.git}"   # private repo: use a URL with a read-only token
APP=/opt/live-blackjack

export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl git ufw debian-keyring debian-archive-keyring apt-transport-https gnupg

# Node.js 22
if ! node -v 2>/dev/null | grep -q '^v2[2-9]'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

# Caddy (automatic HTTPS)
if ! command -v caddy >/dev/null; then
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -y && apt-get install -y caddy
fi

# MediaMTX (WebRTC video: OBS sends WHIP in, players watch WHEP out)
if [ ! -x /usr/local/bin/mediamtx ]; then
  URL=$(curl -fsSL https://api.github.com/repos/bluenviron/mediamtx/releases/latest | grep -o 'https://[^"]*linux_amd64\.tar\.gz' | head -1)
  curl -fsSL "$URL" | tar -xz -C /usr/local/bin mediamtx
fi

# App user and code
id casino >/dev/null 2>&1 || useradd --system --create-home --shell /usr/sbin/nologin casino
if [ -d "$APP/.git" ]; then git -C "$APP" pull --ff-only; else git clone "$REPO" "$APP"; fi
cd "$APP" && npm ci --omit=dev
mkdir -p "$APP/data"

# First run: .env with fresh secrets
if [ ! -f "$APP/.env" ]; then
  cp .env.example .env
  PIN=$(tr -dc 0-9 </dev/urandom | head -c 6)
  ADMIN=$(tr -dc A-Za-z0-9 </dev/urandom | head -c 32)
  STREAMPASS=$(tr -dc A-Za-z0-9 </dev/urandom | head -c 20)
  sed -i "s|^DEALER_PIN=.*|DEALER_PIN=$PIN|; s|^ADMIN_TOKEN=.*|ADMIN_TOKEN=$ADMIN|; s|^STREAM_WHEP_URL=.*|STREAM_WHEP_URL=https://$STREAM_DOMAIN/table1/whep|" .env
  echo "$STREAMPASS" > "$APP/data/stream-password"
  echo "Created $APP/.env  (dealer PIN $PIN, admin token in the file)"
fi
STREAMPASS=$(cat "$APP/data/stream-password")
chown -R casino:casino "$APP"
chmod 600 "$APP/.env" "$APP/data/stream-password"

# MediaMTX config with this server's domain and the dealer's publish password
sed -e "s|stream.example.com|$STREAM_DOMAIN|g" -e "s|CHANGE_ME|$STREAMPASS|" deploy/mediamtx.yml > /etc/mediamtx.yml
cat > /etc/systemd/system/mediamtx.service <<EOF
[Unit]
Description=MediaMTX live video
After=network.target
[Service]
ExecStart=/usr/local/bin/mediamtx /etc/mediamtx.yml
Restart=always
DynamicUser=yes
[Install]
WantedBy=multi-user.target
EOF

cp deploy/live-blackjack.service /etc/systemd/system/live-blackjack.service
sed -e "s|play.example.com|$GAME_DOMAIN|" -e "s|stream.example.com|$STREAM_DOMAIN|" deploy/Caddyfile > /etc/caddy/Caddyfile

# Firewall: SSH, web, and WebRTC media over UDP
ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 8189/udp && ufw --force enable

systemctl daemon-reload
systemctl enable --now mediamtx live-blackjack
systemctl restart mediamtx live-blackjack caddy

echo
echo "Done."
echo "  Table:          https://$GAME_DOMAIN"
echo "  Dealer console: https://$GAME_DOMAIN/dealer"
echo "  Cashier admin:  https://$GAME_DOMAIN/admin"
echo "  OBS (WHIP):     https://$STREAM_DOMAIN/table1/whip   user: dealer   password: $STREAMPASS"
echo "Edit $APP/.env and run: systemctl restart live-blackjack"
