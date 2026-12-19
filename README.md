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
| Merge-Konflikt | zuerst `@dependabot rebase`, sonst manuelle Prüfung, wobei Claude die Konflikte per Klick lösen kann |
| Nach X Fehlversuchen / kein Fix verfügbar / keine CI | Label `manuelle-pruefung` und Kommentar am PR, Eintrag unter „Braucht deine Prüfung“, Pushover-Nachricht |
| Täglich zur eingestellten Uhrzeit | Pushover-Zusammenfassung |
| PR wurde außerhalb gemergt/geschlossen (z. B. direkt auf GitHub) | verschwindet innerhalb von 3 Minuten aus der Liste, beim Öffnen des Tabs sofort; die lokale Kopie wird neu geprüft |
| Alert wurde auf GitHub geschlossen (behoben/verworfen) | verschwindet ebenfalls innerhalb von 3 Minuten, nach einem Merge nach etwa 90 Sekunden |
| Fix gemergt oder Claude meldet „im Code bereits behoben“, GitHub führt den Alert aber noch | Anzeige „✓ behoben, wartet auf GitHub“, kein neuer Claude-Auftrag; erst wenn der Alert nach 24 Std noch offen ist, landet er unter „Braucht deine Prüfung“ |

Beim **ersten Scan** wird nur bestandsaufgenommen, ohne zu mergen und ohne Claude zu starten. Die Automatik beginnt ab dem zweiten Scan, also nach dem ersten Intervall oder wenn du „Jetzt prüfen“ klickst.

Das Dashboard ist in Kacheln aufgebaut. Oben stehen die Kennzahlen: Alerts nach Schweregrad, offene PRs, „Braucht dich“, „In Arbeit“ und „Lokal veraltet“. Darunter folgen laufende Aufträge und die Prüffälle. Jeder Prüffall ist eine eigene Kachel mit kurzer Problem-Überschrift, KI-Bewertung und Knöpfen. Danach kommen die Repos als Kacheln: Der farbige Rand zeigt den Zustand (rot: Handlungsbedarf, gelb: offen, grün: alles in Ordnung), und Repos mit Problemen stehen vorne. Ein Klick klappt ein Repo auf: Pull Requests, Sicherheits-Alerts und lokale Kopien erscheinen in drei Feldern nebeneinander. Ganz unten steht der Verlauf. Jeder PR in der Repo-Liste hat einen Knopf **Mergen**. Bei roter CI heißt er „Trotzdem mergen“ und fragt vorher nach. Bei Konflikten heißt er „Konflikte lösen & mergen“: Claude löst die Konflikte, danach wird bei grüner CI gemergt. Dazu kommen die Knöpfe „Claude reparieren lassen“ und „Automatik freigeben“. Repos, in denen Dependabot ausgeschaltet ist, lassen sich per Knopf aktivieren.

Fährst du mit der Maus über einen Knopf (oder springst mit der Tab-Taste darauf), erklärt ein kurzes Pop-up, was der Knopf genau tut. Knöpfe, bei denen Claude arbeitet (bewerten, reparieren, beheben, Konflikte lösen), tragen vorne ein KI-Symbol ✦. Alle anderen Knöpfe haben kein Symbol. Arbeitet Claude gerade an einem Repo oder Prüffall, läuft oben auf der Kachel ein Balken, der Rahmen leuchtet, und die Kachel zeigt „Claude repariert …“ bzw. „KI bewertet …“. Wartende Aufträge, laufende CI-Checks und Scans erkennst du an der sich drehenden Sanduhr. Ist im System „Bewegung reduzieren“ eingestellt, bleiben die Animationen aus.

## Prüffälle: KI-Bewertung und Ausführen per Klick

Unter „Braucht deine Prüfung“ hat jeder Fall den Knopf **🔍 KI bewerten**, und mit **Alle bewerten** bewertest du alle offenen Fälle auf einmal. Claude untersucht den Fall nur lesend, ohne Dateien zu ändern. Grundlage sind der Diff ohne Lockfiles, die PR-Beschreibung mit den Release-Notes, das CI-Log, frühere Versuche und Kommentare sowie der Scope des Alerts (Laufzeit oder Entwicklung). Bei Bedarf liest Claude auch Changelogs im Web. Das Ergebnis:

| Empfehlung | Ein Klick auf „✓ …“ bewirkt |
|---|---|
| **Mergen** (nur PRs) | sofortiger Merge. Bei Konflikten löst Claude sie zuerst, läuft die CI noch, wird gemergt, sobald sie grün ist. |
| **Lösen lassen** | Claude Code bekommt den Auftrag zusammen mit dem Plan aus der Bewertung: Code anpassen, Konflikte lösen oder Lockfile neu auflösen, bei Alerts ohne Fix-Version auch das Paket ersetzen oder entfernen. Danach wird gemergt, sobald die CI grün ist. Hat ein Repo keine CI, wird gemergt, wenn Claude Build und Tests lokal erfolgreich ausgeführt hat. |
| **Alert verwerfen** (nur Alerts) | Der Alert wird bei GitHub mit Grund (z. B. `not_used`) und Begründung geschlossen. |
| **Manuell entscheiden** | Es gibt keine Empfehlung. Du kannst trotzdem jede Aktion auslösen. |

Zu jeder Bewertung gibt es die Einschätzung des Risikos, eine Kurzfassung und unter **Details** die Begründung und den Plan. Aktionen, die nicht der Empfehlung entsprechen, fragen vorher nach. Ändert sich ein PR nach der Bewertung, wird sie als „veraltet“ markiert. Bewertungen laufen in einer eigenen Warteschlange und einer eigenen Arbeitskopie (`work/_bewertung/`) und warten nicht auf laufende Reparaturen. Scheitert ein ausgelöster Auftrag, landet der Fall wieder unter „Braucht deine Prüfung“.

## Prompts bearbeiten

Über den Knopf **Prompts** oben rechts öffnest du den Prompt-Editor. Dort legst du fest, welche Anweisungen Claude bekommt:

| Vorlage | Wofür |
|---|---|
| Gemeinsame Regeln | Arbeitsweise und Grenzen, die über `{{rules}}` in jedem Reparatur-Prompt stehen |
| PR mit roter CI reparieren · Merge-Konflikte lösen · PR ohne CI lokal prüfen | Reparatur von Update-PRs |
| Alert beheben (mit / ohne Fix-Version) | Sicherheitswarnungen ohne Dependabot-PR |
| KI-Bewertung eines PRs / eines Alerts | Die lesende Prüfung unter „Braucht deine Prüfung“ |

- **Platzhalter** wie `{{repo}}`, `{{branch}}`, `{{ciLog}}` oder `{{alerts}}` füllt der Wächter beim Lauf aus. Ein Klick auf einen Platzhalter fügt ihn an der Cursorposition ein. Unbekannte Platzhalter werden angezeigt und bleiben unverändert im Text.
- **Unverzichtbares fügt der Wächter selbst an.** Fehlen `{{hint}}` (der freigegebene Plan aus der KI-Bewertung) oder `{{context}}` (die Falldaten der Bewertung), werden sie trotzdem angehängt. An jeden Reparatur-Prompt hängt der Wächter außerdem einen festen, nicht bearbeitbaren Pflichtteil an: kein `git commit`/`git push` und als letzte Zeile `ERGEBNIS: ERFOLG` oder `ERGEBNIS: FEHLGESCHLAGEN`. Bei Bewertungen gibt der Wächter die Antwortform (JSON) fest vor. Auch ein verbogener Prompt kann also nichts am Ablauf kaputt machen.
- Angepasste Vorlagen sind markiert. **Auf Standard zurücksetzen** löscht die Anpassung. Danach gelten Verbesserungen am Standardtext aus neuen Plugin-Versionen wieder automatisch.
- Änderungen gelten ab dem nächsten Claude-Lauf. Gespeichert werden nur die Abweichungen vom Standard, in `prompts.json`.

### CLAUDE.md

Eine zentrale CLAUDE.md legt der Wächter nicht an. Claude liest bei jedem Lauf die CLAUDE.md **des jeweiligen Repos** (die Regeln fordern das ausdrücklich), dazu wie immer `~/.claude/CLAUDE.md` und CLAUDE.md-Dateien in übergeordneten Ordnern. Soll etwas für alle Läufe des Wächters gelten, aber nicht für deine eigene Arbeit in den Projekten, schreibst du es am besten in die Vorlage „Gemeinsame Regeln“. Alternativ legst du eine Datei `~/.local/share/dependency-waechter/work/CLAUDE.md` an. Sie liegt über allen Arbeitskopien und wird deshalb von jedem Lauf mitgelesen.

## Lokale Kopien auf dem Server

Merges auf GitHub aktualisieren deine lokalen Klone nicht. Deshalb sucht der Wächter bei jedem Scan in den Suchordnern (Standard: Home-Verzeichnis, 2 Ebenen tief, ohne versteckte Ordner) nach Klonen deiner Repos. Er führt dort `git fetch` aus und zeigt in der Spalte **Lokal** den Stand an:

| Anzeige | Bedeutung |
|---|---|
| ✓ | aktuell |
| ↓ 2 | 2 Commits hinter GitHub |
| ↑ 1 / ✎ | lokale Commits, die nicht auf GitHub sind, oder geänderte Dateien |
| ↕ 2/1 | auseinandergelaufen: lokale Commits und neue Commits auf GitHub |
| ⎇ dev | anderer Branch ausgecheckt; die Details zeigen, ob der Standard-Branch neue Commits hat |

Nach jedem Merge durch den Wächter wird die lokale Kopie des Repos sofort neu geprüft. Die Kachel **Lokal veraltet** zählt Kopien, die hinter GitHub liegen, und der Tagesbericht listet sie auf. In den Repo-Details gibt es den Knopf **Nachziehen (fast-forward)**. Er erscheint nur, wenn das gefahrlos geht: Die Kopie liegt zurück, es gibt keine lokalen Commits und keine geänderten Dateien. Automatisch zieht der Wächter nichts nach. Einschalten, ausschalten und die Suchordner einstellen kannst du unter *Einstellungen → Lokale Kopien auf dem Server*.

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

- Einstellungen und Zustand: `~/.local/share/dependency-waechter/` (`config.json` mit Rechten 600, `state.json`, angepasste Prompts in `prompts.json`)
- Arbeitskopien für Claude: `~/.local/share/dependency-waechter/work/`. Die Claude-Läufe des Wächters speichern keinen Chat (`--no-session-persistence`). Deshalb erscheinen die Arbeitsordner nicht als Projekte „rde-master__…“ in CloudCLI. Das Ergebnis jedes Laufs steht im Verlauf und als Kommentar im PR. Leere Projektordner, die Claude trotzdem anlegt, entfernt der Wächter nach dem Lauf, ebenso beim Start alte Chats früherer Versionen. Wer die Chats sehen möchte, schaltet *Einstellungen → Chats der Läufe behalten* ein. Dann erscheinen die Projekte wieder in CloudCLI und bleiben dort.

## Sicherheitsrahmen für Claude

Claude läuft headless (`claude -p`) mit `--permission-mode acceptEdits` und nur diesen Werkzeugen: Bash, Read, Edit, Write, Glob und Grep. `git commit`, `git push` und `gh` sind gesperrt. Commit und Push übernimmt das Plugin selbst, und zwar nur, wenn Claude als letzte Zeile `ERGEBNIS: ERFOLG` meldet. Ein Lauf darf höchstens 45 Minuten dauern (einstellbar). Pro PR oder Alert gibt es standardmäßig höchstens 2 Versuche, danach geht der Fall an dich.

Hinweis: Bash ist für Claude freigegeben, damit es installieren, bauen und testen kann. Es läuft also beliebiger Projektcode unter dem Server-Benutzer. Setze das Plugin nur für deine eigenen Repos ein.

## Entwicklung

```bash
npm install
npm run build   # erzeugt dist/index.js (Tab) und dist/server.js (Backend)
```
