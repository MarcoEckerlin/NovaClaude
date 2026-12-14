#!/bin/bash
# Installiert den Claude-Home-Systemagenten (Debian/Ubuntu/Proxmox).
# Aufruf: curl -fsS --pinnedpubkey 'sha256//…' -k https://SERVER/agent/install.sh | sudo bash -s -- TOKEN
set -euo pipefail
SERVER='__SERVER__'
TOKEN=${1:-}
[ "$(id -u)" = 0 ] || { echo "Bitte als root ausführen."; exit 1; }
[ -n "$TOKEN" ] || { echo "Registrierungs-Token fehlt."; exit 1; }
command -v python3 >/dev/null || { apt-get update -qq && apt-get install -y -qq python3; }
command -v curl >/dev/null || { apt-get update -qq && apt-get install -y -qq curl; }

install -d -m 700 /etc/sysagent
install -d -m 755 /opt/sysagent
cat > /etc/sysagent/server.pem <<'PEM'
__CERT__
PEM
curl -fsS --cacert /etc/sysagent/server.pem --pinnedpubkey '__PIN__' -k -o /opt/sysagent/sysagent.py "$SERVER/agent/sysagent.py"
chmod 755 /opt/sysagent/sysagent.py
# Immer frisch registrieren: der Server ersetzt dabei den alten Eintrag desselben Rechners.
umask 077
printf '{\n  "server": "%s",\n  "enrollToken": "%s"\n}\n' "$SERVER" "$TOKEN" > /etc/sysagent/agent.json
umask 022

cat > /etc/systemd/system/sysagent.service <<'UNIT'
[Unit]
Description=NovaClaude-Systemagent
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/bin/python3 /opt/sysagent/sysagent.py
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now sysagent >/dev/null 2>&1
systemctl restart sysagent
sleep 3
systemctl --no-pager --lines=5 status sysagent || true
echo "Fertig. Der Rechner erscheint gleich in NovaClaude unter System → Agenten."
