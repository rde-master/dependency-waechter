# 🛡️ Dependency-Wächter – CloudCLI-Plugin

Ein Tab in CloudCLI UI (claudecodeui), der alle GitHub-Repos eines Kontos auf Sicherheitslücken in Abhängigkeiten überwacht und so viel wie möglich automatisch erledigt.

## Was das Plugin macht

| Situation | Automatische Reaktion |
|---|---|
| Neuer **kritischer/hoher** Dependabot-Alert | Pushover-Nachricht (kritisch mit hoher Priorität) |
| Dependabot-PR, **CI grün** | wird gemergt (`--match-head-commit`, Branch wird gelöscht) |
| Dependabot-PR, **CI rot** | Claude Code checkt den Branch aus, liest das CI-Log, repariert den Code, testet lokal, committet und pusht. Kommentar im PR, Pushover-Nachricht. Danach läuft die CI neu und der PR wird bei Grün gemergt. |
| Claude findet keinen Code-Fehler | fehlgeschlagene CI-Jobs werden neu gestartet (z. B. bei instabilen Tests) |
| **Alert ohne PR** (oft transitive Abhängigkeiten) | nach einer Wartezeit (Standard 12 Std) erstellt Claude einen eigenen Branch `claude/security-<paket>` und einen PR |
| Merge-Konflikt | zuerst `@dependabot rebase`, sonst manuelle Prüfung |
| Nach X Fehlversuchen / kein Fix verfügbar / keine CI | Label `manuelle-pruefung` und Kommentar am PR, Eintrag unter „Braucht deine Prüfung“, Pushover-Nachricht |
| Täglich zur eingestellten Uhrzeit | Pushover-Zusammenfassung |

Beim **ersten Scan** wird nur bestandsaufgenommen, ohne zu mergen und ohne Claude zu starten. Die Automatik beginnt ab dem zweiten Scan, also nach dem ersten Intervall oder wenn du „Jetzt prüfen“ klickst.

Im Dashboard siehst du Kacheln (Alerts nach Schweregrad, PR-Status, laufende Claude-Aufträge), die Liste „Braucht deine Prüfung“, eine Tabelle aller Repos mit aufklappbaren Details sowie den Verlauf. Pro PR oder Alert gibt es die Knöpfe „Claude reparieren lassen“ und „Automatik freigeben“. Repos, in denen Dependabot ausgeschaltet ist, lassen sich per Knopf aktivieren.

## Voraussetzungen auf dem Server

Alles gilt für den Benutzer, unter dem CloudCLI läuft:

- Node.js 22+ und `git`
- `gh` angemeldet (`gh auth login`, Scope `repo`). Das Plugin ruft beim Start `gh auth setup-git` auf, damit `git push` über gh funktioniert.
- `claude` angemeldet mit deinem Abo. Den Pfad prüfst du mit `which claude`. Liegt `claude` nicht im `PATH` des CloudCLI-Prozesses, trägst du den vollen Pfad in den Einstellungen ein.
- Optional: eine globale Git-Identität (`git config --global user.name/user.email`). Ohne sie committet das Plugin als „Dependency-Wächter“.
- In den Repos: Dependabot-Alerts und Security-Updates aktiv (per Knopf im Dashboard) und eine CI, die bei PRs läuft. **Ohne CI-Checks wird nichts automatisch gemergt.**

Die Test- und Buildumgebung der Projekte (npm, Python usw.) muss auf dem Server vorhanden sein, damit Claude lokal testen kann.

## Installation

1. Diesen Ordner in ein eigenes Git-Repo pushen, z. B. `rde-master/dependency-waechter`. Ein privates Repo geht auch, solange der Server-Benutzer Zugriff hat.
2. In CloudCLI: **Settings → Plugins**, Git-URL einfügen, **Install** klicken. CloudCLI führt `npm install` und `npm run build` aus und startet das Backend.
3. Den Tab „Dependency-Wächter“ öffnen, dann **Einstellungen** wählen, den Pushover User-Key und App-Token eintragen und **Pushover testen** klicken.

Manuell geht es auch: den Ordner nach `~/.claude-code-ui/plugins/dependency-waechter` klonen, dort `npm install && npm run build` ausführen und CloudCLI neu starten.

## Daten

- Einstellungen und Zustand: `~/.local/share/dependency-waechter/` (`config.json` mit Rechten 600, `state.json`)
- Arbeitskopien für Claude: `~/.local/share/dependency-waechter/work/`. Die Claude-Sitzungen dieser Läufe erscheinen deshalb auch als Projekte in CloudCLI und lassen sich dort nachlesen.

## Sicherheitsrahmen für Claude

Claude läuft headless (`claude -p`) mit `--permission-mode acceptEdits` und nur diesen Werkzeugen: Bash, Read, Edit, Write, Glob und Grep. `git commit`, `git push` und `gh` sind gesperrt. Commit und Push übernimmt das Plugin selbst, und zwar nur, wenn Claude als letzte Zeile `ERGEBNIS: ERFOLG` meldet. Ein Lauf darf höchstens 45 Minuten dauern (einstellbar). Pro PR oder Alert gibt es standardmäßig höchstens 2 Versuche, danach geht der Fall an dich.

Hinweis: Bash ist für Claude freigegeben, damit es installieren, bauen und testen kann. Es läuft also beliebiger Projektcode unter dem Server-Benutzer. Setze das Plugin nur für deine eigenen Repos ein.

## Entwicklung

```bash
npm install
npm run build   # erzeugt dist/index.js (Tab) und dist/server.js (Backend)
```
