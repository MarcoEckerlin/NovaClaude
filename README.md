# ✦ NovaClaude

**Selbst gehostete Web-Oberfläche für [Claude Code](https://docs.claude.com/en/docs/claude-code) – für Handy und PC.**
Chatte mit Claude wie auf claude.ai, aber Claude läuft auf *deinem* Server, mit vollem Zugriff auf das System und deine Maschinen per SSH.
Dazu kommt eine Systemverwaltung für Homelab und Server: Agenten, Proxmox, Netzwerk-Discovery und ein SSH-Terminal.

> ⚠️ **Wichtig:** Claude läuft als Benutzer `claude` mit **passwortlosem sudo** und führt Aufträge **ohne Rückfragen** aus.
> Installiere NovaClaude nur auf einem Rechner, dem du das zutraust (am besten eine eigene VM), und mach die Oberfläche **nicht ungeschützt** im Internet erreichbar. Empfohlen ist Tailscale.

## Funktionen

**Chat**
- Oberfläche im Stil von claude.ai mit hellem und dunklem Design (Theme „Nordlicht“) und als PWA installierbar (Homescreen auf dem iPhone)
- Modelle Opus, Sonnet und Haiku, Aufwand von Auto bis Max, Schnellmodus, „Nur planen“
- Dateien, Fotos und Kamera hochladen, Ordner auswählen (lokal oder auf jeder Maschine), Maschinen an den Chat anhängen
- Spracheingabe und Vorlesen, Antworten als Notiz speichern, anklickbare Pfade zum Download
- Läuft weiter, wenn Handy oder Browser geschlossen sind
- **Weitere Modelle:** OpenAI und Ollama über einen eigenen Agent-Loop mit Werkzeugen, optional mit Websuche über MCP und SearXNG

**Projekte, Dateien und Notizen**
- Projektordner `/home/project` mit Dateibrowser, Uploads, Downloads und Editor
- Markdown-Notizen
- **GitHub-Anbindung:** Repos klonen, automatisch hinzufügen und aktualisieren; `gh` und `git` sind danach auch für Claude eingerichtet

**Maschinen (SSH)**
- Host und Passwort eintragen → NovaClaude erzeugt einen eigenen ed25519-Schlüssel pro Maschine und installiert ihn. Das Passwort wird nicht gespeichert.
- Claude kennt die Maschinen und nutzt sie direkt (`ssh <alias> '…'`)

**Systemverwaltung (Menü „System“)**
| Bereich | Was |
|---|---|
| Übersicht | Kennzahlen, Hinweise (offline, Updates, volle Disks, fehlgeschlagene Dienste), Topologie Hypervisor → VMs |
| Agenten | Leichter Python-Agent (`agent/sysagent.py`, nur Standardbibliothek): Updates, Dienste, Logs, Prozesse, Docker, Hardware, Neustart … |
| VMs | Proxmox-API: Start/Stopp/Snapshots, **One-Click-Installer** (Debian, Ubuntu, Rocky/Alma per Cloud-Image + cloud-init) |
| Netzwerk | Schnittstellen, Routen, DNS, Firewall, nmap-Discovery, IP-Plan, Tailscale-Geräte, Ping/Trace/DNS/Port/MTU/Whois |
| Inventar | Automatisch aus Agenten und Proxmox, dazu manuelle Geräte, CSV-Export |
| Terminal | SSH im Browser (xterm.js) mit SFTP-Leiste, Drag & Drop und Editor |

**Sicherheit**
- Login mit Passwort und 2FA (TOTP), PIN-Login nur über Tailscale (`*.ts.net`)
- Sperre nach Fehlversuchen, die mit jeder weiteren Sperre länger dauert
- Die App lauscht nur auf `127.0.0.1`. Der Zugang läuft über Tailscale oder Caddy (HTTPS).

**Desktop-App (PC-Agent)** – Branch `desktop`, [Download](https://github.com/MarcoEckerlin/NovaClaude/releases)
- Windows-App (Electron) mit der Oberfläche, Tray und Autostart
- Gibt **Projektordner auf dem PC** für Claude frei (Rechte: lesen, nachfragen, voll), auch vom Handy aus über den Server
- **Lokales Ollama des PCs** als Modell nutzbar („Ollama auf PC“)
- Kopplung per Einmal-Code, am PC muss kein Port geöffnet werden. Details: [desktop/README.md](desktop/README.md)

## Installation

Voraussetzungen: **Debian 12/13 oder Ubuntu 22.04/24.04** (frische VM empfohlen), root-Zugang und ein **Claude-Abo** (Pro oder Max).

```bash
git clone https://github.com/MarcoEckerlin/NovaClaude.git
cd NovaClaude
sudo ./install.sh --tailscale        # empfohlen
```

| Option | Wirkung |
|---|---|
| `--tailscale` | installiert Tailscale und gibt die Oberfläche per `tailscale serve` im Tailnet frei (HTTPS) |
| `--caddy` | Caddy als HTTPS-Proxy für eine eigene Domain (`claude-web domain meine.domain.de`) |
| `--searxng` | lokale Websuche für OpenAI- und Ollama-Modelle (Docker) |
| `--browser` | virtueller Firefox in der Oberfläche (Docker) |
| `--all` | alles davon |

Danach:

```bash
sudo claude-web user add <name>     # Login anlegen (Passwort + 2FA-QR-Code)
sudo claude-web user pin <name>     # optional: PIN für den Login über Tailscale
```

Dann im Browser öffnen (z. B. `https://<rechner>.<tailnet>.ts.net`), anmelden und unter **Einstellungen → Claude-Verbindung** mit deinem Claude-Abo verbinden.

### Update

```bash
cd NovaClaude && git pull && sudo ./install.sh   # Konfiguration und Daten bleiben erhalten
sudo claude-web update                            # nur das Claude Agent SDK aktualisieren
```

## Verwaltung

```text
claude-web user add|passwd|totp|pin|logout-all|del|list <name>
claude-web token                  Claude mit dem Abo verbinden (alternativ in der Weboberfläche)
claude-web domain <domain>        eigene Domain mit Let's-Encrypt-Zertifikat (braucht --caddy)
claude-web status|restart|logs|update
```

## Aufbau

| Was | Wo |
|---|---|
| App | `/opt/claude-web` (Node.js, Express, Claude Agent SDK), Dienst `claude-web` auf `127.0.0.1:8787` |
| Konfiguration | `/etc/claude-web/env`, Logins in `/etc/claude-web/users.json` |
| Daten | `/var/lib/claude-web/` (Maschinen, Einstellungen, GitHub, Modelle, System-Daten) |
| Projekte, Uploads, Notizen | `/home/project/`, `/home/project/uploads/`, `/home/project/notizen/*.md` |
| SSH-Schlüssel | `/home/claude/.ssh/keys/claude-web_<alias>`, Hosts in `~/.ssh/config.d/claude-web` |
| Agent-Endpunkt | HTTPS-Port **8743** (`CW_AGENT_PORT`), selbstsigniertes Zertifikat, das die Agenten pinnen |
| Chat-Verläufe | `/home/claude/.claude/projects/` |

Wichtige Variablen in `/etc/claude-web/env`: `CW_HOST`, `CW_PORT`, `CW_PROJECT_ROOT`, `CW_CONFIG_DIR`, `CW_DATA_DIR`, `CW_AGENT_PORT`, `CW_ALLOWED_ORIGINS`, `CLAUDE_CODE_OAUTH_TOKEN`.

**Systemagent auf weiteren Rechnern:** Unter *System → Agenten* per SSH installieren oder den dort angezeigten Einzeiler auf dem Zielrechner ausführen. Der Agent meldet sich alle 60 s und holt Aufträge per Long-Poll.

## Hinweise

- NovaClaude ist für **einen Benutzer** gedacht. Teile dein Claude-Abo nicht mit anderen, das verbieten die Nutzungsbedingungen von Anthropic.
- Das ist ein privates Hobbyprojekt ohne Verbindung zu Anthropic. „Claude“ ist eine Marke von Anthropic.
- Die Oberfläche ist auf Deutsch.

## Lizenz

[MIT](LICENSE). Enthalten sind: CodeKüche UI (MIT) und Source Serif 4 (SIL OFL 1.1, siehe `public/fonts/`).
