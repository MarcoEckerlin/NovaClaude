# NovaClaude Desktop

Eine Electron-App für Windows (und Linux) mit zwei Aufgaben:

1. **Oberfläche:** Sie zeigt deinen NovaClaude-Server als Desktop-App an, mit Tray-Symbol, Autostart und Benachrichtigungen.
2. **PC-Agent:** Er gibt einzelne **Projektordner** auf dem PC für Claude frei. Der Agent baut selbst eine Verbindung zum Server auf (`wss://…/ws/pc`), deshalb muss am PC kein Port geöffnet werden. So funktioniert es auch vom **Handy** aus: Handy → Server → PC.

```
Handy / Desktop-App ──▶ NovaClaude-Server (Claude, Chats, Abo)
                               │  ausgehender WebSocket vom PC
                               ▼
                         PC-Agent ──▶ freigegebene Ordner, lokales Ollama
```

## Wo läuft das Modell?

| Auswahl im Modell-Menü | Modell läuft | Werkzeuge laufen |
|---|---|---|
| Claude (Opus/Sonnet/Haiku) | Server (dein Abo) | PC-Ordner über `mcp__pc__*`, Server über Bash/Read/Edit |
| OpenAI / Ollama (Server) | Server bzw. API | PC über `pc_*`, Server über bash/read_file … |
| **Ollama auf PC** | **auf dem PC** (lokales Ollama, über den Tunnel) | wie oben |

## Werkzeuge des Agents

`project_info` (Typ, git-Status, Commits, Skripte, README, CLAUDE.md), `shell` (PowerShell unter Windows, sonst bash), `read_file`, `list_dir`, `find_files` (Glob), `search` (Regex), `write_file`, `edit_file`. Zugriff gibt es **nur** innerhalb der freigegebenen Ordner. Symlinks werden aufgelöst, damit niemand aus einem Ordner ausbrechen kann.

**Rechte pro Ordner:**
- **Lesen:** ansehen, suchen und Projektinfos abrufen.
- **Nachfragen:** Schreiben und Befehle muss man am PC in einem Dialog bestätigen. Ohne Antwort wird nach 2 Minuten abgelehnt.
- **Voll:** ohne Rückfrage.

Im Tray gibt es außerdem einen **Not-Aus** („Agent pausieren“). Jede Aktion landet im Aktivitätsprotokoll.

## Benutzung

1. Im Browser: **System → Maschinen → PC koppeln**. Es erscheint ein Code, der 10 Minuten gilt und nur einmal funktioniert.
2. In der App: Server-Adresse (z. B. `https://server.tailnet.ts.net`) und Code eingeben.
3. Ordner freigeben. Danach im Chat über **+ → Maschinen → <PC>** oder **Ordner auswählen** einen PC-Ordner anhängen.

## Entwickeln und bauen

```bash
cd desktop
npm install
npm start                # App starten
npm run dist:win         # Windows-Installer (NSIS) → dist/
node src/headless.js …   # Agent ohne Oberfläche (pair <server> <code> | share <ordner> [read|ask|full])
```

Ein Release entsteht automatisch über GitHub Actions, sobald ein Tag `desktop-v*` gepusht wird.
