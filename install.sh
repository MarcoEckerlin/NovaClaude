#!/usr/bin/env bash
# NovaClaude – Installer für Debian 12/13 und Ubuntu 22.04/24.04
#
#   git clone https://github.com/MarcoEckerlin/NovaClaude.git && cd NovaClaude
#   sudo ./install.sh [--caddy] [--searxng] [--browser] [--tailscale]
#
#   --caddy      HTTPS-Reverse-Proxy (für "claude-web domain meine.domain.de")
#   --searxng    lokale Websuche für OpenAI/Ollama-Modelle (Docker)
#   --browser    virtueller Firefox im Browser (Docker)
#   --tailscale  Tailscale installieren und die Oberfläche per "tailscale serve" freigeben (empfohlen)
set -euo pipefail

APP=/opt/claude-web CONF=/etc/claude-web DATA=/var/lib/claude-web PROJECT=/home/project CU=claude
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CADDY=0 SEARX=0 BROWSER=0 TS=0
for a in "$@"; do case "$a" in
  --caddy) CADDY=1 ;; --searxng) SEARX=1 ;; --browser) BROWSER=1 ;; --tailscale) TS=1 ;;
  --all) CADDY=1 SEARX=1 BROWSER=1 TS=1 ;;
  -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
  *) echo "Unbekannte Option: $a"; exit 1 ;;
esac; done

[ "$(id -u)" = 0 ] || { echo "Bitte mit sudo ausführen."; exit 1; }
command -v apt-get >/dev/null || { echo "Nur Debian/Ubuntu (apt) wird unterstützt."; exit 1; }
say() { printf '\n\033[1;35m==> %s\033[0m\n' "$*"; }
rnd() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' | head -c "${1:-32}"; }

say "Pakete installieren"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl ca-certificates git sudo rsync python3 openssh-client nmap iproute2 \
  dnsutils traceroute whois iputils-ping build-essential >/dev/null

if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  say "Node.js 22 installieren"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi

say "Benutzer '$CU' (mit passwortlosem sudo – Claude bekommt vollen Systemzugriff)"
id "$CU" >/dev/null 2>&1 || useradd -m -s /bin/bash "$CU"
echo "$CU ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/90-claude-web; chmod 440 /etc/sudoers.d/90-claude-web

say "Claude Code installieren"
if [ ! -x /home/$CU/.local/bin/claude ]; then
  sudo -u "$CU" -H bash -c 'curl -fsSL https://claude.ai/install.sh | bash' >/dev/null
fi

say "App nach $APP kopieren"
mkdir -p "$APP"
rsync -a --delete --exclude .git --exclude node_modules --exclude deploy --exclude install.sh --exclude desktop --exclude .github "$SRC"/ "$APP"/
chown -R "$CU:$CU" "$APP"
sudo -u "$CU" -H bash -c "cd $APP && npm ci --omit=dev --no-audit --no-fund --silent"

say "Konfiguration"
install -d -m 700 -o "$CU" -g "$CU" "$CONF" "$DATA"
install -d -o "$CU" -g "$CU" "$PROJECT" "$PROJECT/uploads" "$PROJECT/notizen"
if [ ! -f "$CONF/env" ]; then
  cat > "$CONF/env" <<EOF
# NovaClaude – Konfiguration (nach Änderung: claude-web restart)
# Nur lokal lauschen – von außen über Tailscale ("tailscale serve") oder Caddy erreichbar.
CW_HOST=127.0.0.1
CW_PORT=8787
CW_PROJECT_ROOT=$PROJECT
# Claude-Anmeldung: Web → Einstellungen → Claude-Verbindung oder "claude-web token"
#CLAUDE_CODE_OAUTH_TOKEN=
EOF
  chown "$CU:$CU" "$CONF/env"; chmod 600 "$CONF/env"
fi
install -m 755 "$SRC/deploy/claude-web" /usr/local/bin/claude-web
install -m 644 "$SRC/deploy/claude-web.service" /etc/systemd/system/claude-web.service
systemctl daemon-reload
systemctl enable --now claude-web >/dev/null 2>&1
systemctl restart claude-web

if [ $CADDY = 1 ]; then
  say "Caddy installieren"
  apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https gnupg >/dev/null
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq && apt-get install -y -qq caddy >/dev/null
  mkdir -p /etc/caddy/claude-domains
  [ -f /etc/caddy/Caddyfile.orig ] || cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.orig 2>/dev/null || true
  install -m 644 "$SRC/deploy/Caddyfile" /etc/caddy/Caddyfile
  systemctl reload-or-restart caddy
fi

if [ $SEARX = 1 ] || [ $BROWSER = 1 ]; then
  command -v docker >/dev/null || { say "Docker installieren"; curl -fsSL https://get.docker.com | sh >/dev/null; }
fi

if [ $SEARX = 1 ]; then
  say "SearXNG (Websuche) auf 127.0.0.1:8888"
  install -d /opt/searxng/config
  cp "$SRC/deploy/extras/searxng/docker-compose.yml" /opt/searxng/
  [ -f /opt/searxng/config/settings.yml ] || sed "s/__SECRET__/$(rnd 64)/" "$SRC/deploy/extras/searxng/settings.yml" > /opt/searxng/config/settings.yml
  (cd /opt/searxng && docker compose up -d)
fi

if [ $BROWSER = 1 ]; then
  say "Virtueller Browser auf 127.0.0.1:3010"
  install -d /opt/virtual-browser
  cp "$SRC"/deploy/extras/virtual-browser/{docker-compose.yml,policies.json,userChrome.css} /opt/virtual-browser/
  if [ ! -f "$CONF/env.browser" ]; then
    P=$(rnd 32)
    printf 'CW_BROWSER_UPSTREAM=http://127.0.0.1:3010\nCW_BROWSER_USER=claude\nCW_BROWSER_PASS=%s\n' "$P" > "$CONF/env.browser"
    chmod 600 "$CONF/env.browser"
  fi
  P=$(sed -n 's/^CW_BROWSER_PASS=//p' "$CONF/env.browser")
  printf 'BROWSER_PASS=%s\n' "$P" > /opt/virtual-browser/.env; chmod 600 /opt/virtual-browser/.env
  (cd /opt/virtual-browser && docker compose up -d)
  systemctl restart claude-web
fi

if [ $TS = 1 ]; then
  say "Tailscale"
  command -v tailscale >/dev/null || curl -fsSL https://tailscale.com/install.sh | sh >/dev/null
  tailscale status >/dev/null 2>&1 || tailscale up
  tailscale serve --bg 8787 || true
fi

say "Fertig"
cat <<EOF
NovaClaude läuft (Dienst claude-web, 127.0.0.1:8787).

Nächste Schritte:
  1. Login anlegen:        sudo claude-web user add <name>
                           (Passwort + 2FA; für die Anmeldung per PIN über Tailscale: sudo claude-web user pin <name>)
  2. Erreichbar machen:    Tailscale (empfohlen):  sudo tailscale serve --bg 8787
                           oder eigene Domain:      sudo ./install.sh --caddy && sudo claude-web domain meine.domain.de
  3. Im Browser anmelden → Einstellungen → Claude-Verbindung (mit deinem Claude-Abo verbinden).

Verwaltung: claude-web status|restart|logs|update
EOF
