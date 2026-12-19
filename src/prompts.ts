/**
 * Dependency-Wächter – Prompt-Vorlagen für Claude.
 *
 * Jede Vorlage kann im Dashboard bearbeitet werden (gespeichert in prompts.json im Datenordner).
 * Platzhalter: {{name}}. Was der Wächter zum Funktionieren zwingend braucht, steht NICHT in den
 * Vorlagen, sondern wird immer angehängt (FIXED_TAIL), damit eine Bearbeitung nichts kaputt macht.
 */

export type PromptKey =
  | 'rules' | 'prCi' | 'prConflict' | 'prVerify' | 'alertFix' | 'alertNoFix' | 'assessPr' | 'assessAlert';

export interface PromptVar { name: string; desc: string }

export interface PromptDef {
  key: PromptKey;
  group: 'Reparatur' | 'Bewertung';
  title: string;
  description: string;
  vars: PromptVar[];
  text: string;
  /** Wird an die gerenderte Vorlage angehängt (nicht bearbeitbar) */
  fixedTail: boolean;
}

/** Pflichtteil jedes Reparatur-Prompts – der Wächter wertet die letzte Zeile aus und committet selbst. */
export const FIXED_TAIL = `
Pflicht (vom Dependency-Wächter vorgegeben):
- Führe KEIN git commit und KEIN git push aus – das übernimmt das aufrufende Skript.
- Beende deine Antwort mit einer kurzen deutschen Zusammenfassung (max. 5 Zeilen) und als allerletzte Zeile genau
  "ERGEBNIS: ERFOLG" (Build und Tests laufen) oder "ERGEBNIS: FEHLGESCHLAGEN".`;

const V = {
  repo: { name: 'repo', desc: 'Repository, z. B. rde-master/konto-planer' },
  defaultBranch: { name: 'defaultBranch', desc: 'Standard-Branch, z. B. main' },
  branch: { name: 'branch', desc: 'Branch des PRs' },
  prNumber: { name: 'prNumber', desc: 'Nummer des PRs' },
  prTitle: { name: 'prTitle', desc: 'Titel des PRs' },
  hint: { name: 'hint', desc: 'Plan aus der KI-Bewertung (leer, wenn es keinen gibt; wird sonst automatisch angehängt)' },
  rules: { name: 'rules', desc: 'Die Vorlage „Gemeinsame Regeln“' },
  failedChecks: { name: 'failedChecks', desc: 'Namen der fehlgeschlagenen CI-Checks' },
  ciLog: { name: 'ciLog', desc: 'Auszug aus dem Log der fehlgeschlagenen CI-Jobs' },
  conflicts: { name: 'conflicts', desc: 'Liste der Dateien mit Merge-Konflikten' },
  ciState: { name: 'ciState', desc: 'CI-Zustand in Worten, z. B. „das Repo hat keine CI-Checks“' },
  pkg: { name: 'pkg', desc: 'Name des betroffenen Pakets' },
  ecosystem: { name: 'ecosystem', desc: 'Paket-Ökosystem, z. B. npm, pip' },
  alerts: { name: 'alerts', desc: 'Liste der Sicherheitswarnungen (GHSA, Schweregrad, Manifest, Scope, Versionen)' },
  reason: { name: 'reason', desc: 'Grund, warum der Fall zur Prüfung markiert wurde' },
  context: { name: 'context', desc: 'Falldaten: PR mit Beschreibung, Diff, CI-Log, Kommentaren bzw. Alert-Details (wird sonst automatisch angehängt)' },
} satisfies Record<string, PromptVar>;

const PR_HEAD = `Du arbeitest im Repository {{repo}} auf dem Branch "{{branch}}".
Dieser Branch gehört zu einem automatischen Abhängigkeits-Update (PR #{{prNumber}}: "{{prTitle}}").`;

export const PROMPTS: PromptDef[] = [
  {
    key: 'rules',
    group: 'Reparatur',
    title: 'Gemeinsame Regeln',
    description: 'Wird über {{rules}} in alle Reparatur-Prompts eingefügt. Hier stehen Arbeitsweise und Grenzen für Claude.',
    vars: [],
    fixedTail: false,
    text: `Regeln:
- Lies zuerst CLAUDE.md und README (falls vorhanden), um Build- und Testbefehle zu kennen.
- Die Sicherheitsupdates dürfen NICHT zurückgenommen oder auf verwundbare Versionen zurückgestuft werden.
- Nur minimale, gezielte Änderungen. Keine Refactorings, keine Formatierungsänderungen, keine neuen Features.
- Installiere Abhängigkeiten mit dem Paketmanager des Projekts und halte Lockfiles konsistent.
- Führe Build und Tests lokal aus, bevor du fertig bist.`,
  },
  {
    key: 'prCi',
    group: 'Reparatur',
    title: 'PR mit roter CI reparieren',
    description: 'Claude passt den Code an, wenn die CI eines Update-PRs fehlschlägt.',
    vars: [V.repo, V.branch, V.prNumber, V.prTitle, V.defaultBranch, V.failedChecks, V.ciLog, V.hint, V.rules],
    fixedTail: true,
    text: `${PR_HEAD}
Die CI ist fehlgeschlagen. Fehlgeschlagene Checks: {{failedChecks}}.

Auszug aus dem CI-Log:
\`\`\`
{{ciLog}}
\`\`\`

Aufgabe: Passe den Code so an, dass Build und Tests mit der aktualisierten Abhängigkeit wieder erfolgreich laufen.
Falls der Fehler nichts mit dem Update zu tun hat (z. B. instabiler Test, Infrastruktur), ändere nichts und erkläre das.
{{hint}}
{{rules}}`,
  },
  {
    key: 'prConflict',
    group: 'Reparatur',
    title: 'Merge-Konflikte lösen',
    description: 'Der Wächter hat den Standard-Branch bereits eingemergt; Claude löst die Konflikte.',
    vars: [V.repo, V.branch, V.prNumber, V.prTitle, V.defaultBranch, V.conflicts, V.hint, V.rules],
    fixedTail: true,
    text: `${PR_HEAD}
Der PR hat Merge-Konflikte mit "{{defaultBranch}}". Das Skript hat "origin/{{defaultBranch}}" bereits in den Branch gemergt;
der Merge ist noch nicht abgeschlossen. Dateien mit Konflikten:
{{conflicts}}

Aufgabe: Löse alle Konflikte so, dass sowohl die Änderungen aus "{{defaultBranch}}" als auch das Abhängigkeits-Update erhalten bleiben.
Bei Lockfiles: nimm die Version aus "{{defaultBranch}}" als Basis und löse das Lockfile mit dem Paketmanager neu auf
(statt Konfliktmarker von Hand zusammenzuführen). Entferne alle Konfliktmarker. Führe KEIN git merge --abort, git reset oder git rebase aus.
{{hint}}
{{rules}}`,
  },
  {
    key: 'prVerify',
    group: 'Reparatur',
    title: 'PR ohne CI lokal prüfen',
    description: 'Für PRs ohne (rote) CI: Claude baut und testet lokal und repariert nur, wenn nötig.',
    vars: [V.repo, V.branch, V.prNumber, V.prTitle, V.defaultBranch, V.ciState, V.hint, V.rules],
    fixedTail: true,
    text: `${PR_HEAD}
Für diesen PR gibt es kein Ergebnis einer fehlgeschlagenen CI ({{ciState}}).

Aufgabe: Prüfe lokal, ob Build und Tests mit der aktualisierten Abhängigkeit funktionieren, und repariere den Code, falls nicht.
Wenn alles funktioniert, ändere nichts und melde ERFOLG.
{{hint}}
{{rules}}`,
  },
  {
    key: 'alertFix',
    group: 'Reparatur',
    title: 'Alert beheben (Fix-Version vorhanden)',
    description: 'Für Sicherheitswarnungen ohne Dependabot-PR, wenn es eine gepatchte Version gibt. Der Wächter legt danach einen PR an.',
    vars: [V.repo, V.defaultBranch, V.pkg, V.ecosystem, V.alerts, V.hint, V.rules],
    fixedTail: true,
    text: `Du arbeitest im Repository {{repo}} auf einem neuen Branch auf Basis von "{{defaultBranch}}".
Für das Paket "{{pkg}}" ({{ecosystem}}) gibt es offene Sicherheitswarnungen, für die Dependabot keinen Pull Request erstellt hat
(häufig weil es eine indirekte/transitive Abhängigkeit ist):
{{alerts}}

Aufgabe: Aktualisiere die Abhängigkeiten so, dass keine verwundbare Version von "{{pkg}}" mehr verwendet wird
(z. B. direkte Abhängigkeit anheben, Elternpaket aktualisieren, Lockfile neu auflösen oder – nur wenn nötig – overrides/resolutions/constraints).
Prüfe am Ende, dass im Lockfile nur noch gepatchte Versionen aufgelöst werden.
{{hint}}
{{rules}}`,
  },
  {
    key: 'alertNoFix',
    group: 'Reparatur',
    title: 'Alert beheben (keine Fix-Version)',
    description: 'Für Sicherheitswarnungen, für die es noch keine gepatchte Version gibt (nur per Klick ausgelöst).',
    vars: [V.repo, V.defaultBranch, V.pkg, V.ecosystem, V.alerts, V.hint, V.rules],
    fixedTail: true,
    text: `Du arbeitest im Repository {{repo}} auf einem neuen Branch auf Basis von "{{defaultBranch}}".
Für das Paket "{{pkg}}" ({{ecosystem}}) gibt es offene Sicherheitswarnungen, für die Dependabot keinen Pull Request erstellt hat:
{{alerts}}

Es gibt noch keine gepatchte Version von "{{pkg}}".
Aufgabe: Beseitige die Verwundbarkeit auf anderem Weg – z. B. das Paket durch eine sichere Alternative ersetzen, eine ungenutzte
Abhängigkeit entfernen oder das Elternpaket so ändern, dass "{{pkg}}" nicht mehr gezogen wird.
{{hint}}
{{rules}}`,
  },
  {
    key: 'assessPr',
    group: 'Bewertung',
    title: 'KI-Bewertung eines PRs',
    description: 'Claude untersucht einen PR nur lesend und empfiehlt MERGEN, LOESEN oder MANUELL. Die Antwortform (JSON) gibt der Wächter fest vor.',
    vars: [V.repo, V.reason, V.context],
    fixedTail: false,
    text: `Du bist Gutachter für Abhängigkeits- und Sicherheitsupdates im Repository {{repo}}.
Der Dependency-Wächter hat einen Fall zur manuellen Prüfung markiert. Grund:
"{{reason}}"

{{context}}

Untersuche das Repository (Arbeitskopie im aktuellen Verzeichnis, der PR-Branch ist ausgecheckt):
Wie und wo wird das Paket genutzt? Gibt es Breaking Changes zwischen alter und neuer Version (Changelog, ggf. im Web nachsehen)?
Hängt ein CI-Fehler wirklich mit dem Update zusammen? Ist die Abhängigkeit nur für Entwicklung/Build oder auch zur Laufzeit relevant?
Du darfst KEINE Dateien ändern und nichts installieren – nur lesen und analysieren.

Wähle genau eine Empfehlung:
- MERGEN: Der PR kann so, wie er ist, gemergt werden (z. B. harmloses Update; CI-Fehler hat nachweislich nichts mit dem Update zu tun; keine CI, aber das Update ist unkritisch).
- LOESEN: Ein Reparatur-Agent (Claude Code mit Schreibrechten) soll das Problem beheben – Code an die neue Version anpassen,
  Merge-Konflikte lösen, Lockfile neu auflösen. Danach wird bei grüner CI automatisch gemergt. Schreibe in "plan" konkrete Schritte.
- MANUELL: Ein Mensch muss entscheiden (z. B. große Migration, unklare Sicherheitslage, Architekturentscheidung).

Bewerte das Risiko der empfohlenen Aktion (niedrig/mittel/hoch). Antworte auf Deutsch, knapp und konkret.`,
  },
  {
    key: 'assessAlert',
    group: 'Bewertung',
    title: 'KI-Bewertung eines Alerts',
    description: 'Claude untersucht eine Sicherheitswarnung nur lesend und empfiehlt LOESEN, VERWERFEN oder MANUELL. Die Antwortform (JSON) gibt der Wächter fest vor.',
    vars: [V.repo, V.reason, V.context],
    fixedTail: false,
    text: `Du bist Gutachter für Abhängigkeits- und Sicherheitsupdates im Repository {{repo}}.
Der Dependency-Wächter hat einen Fall zur manuellen Prüfung markiert. Grund:
"{{reason}}"

{{context}}

Untersuche das Repository (Arbeitskopie im aktuellen Verzeichnis):
Wie und wo wird das Paket genutzt? Ist die Abhängigkeit nur für Entwicklung/Build oder auch zur Laufzeit relevant?
Wird die verwundbare Funktion überhaupt erreicht? Gibt es eine sichere Alternative?
Du darfst KEINE Dateien ändern und nichts installieren – nur lesen und analysieren.

Wähle genau eine Empfehlung:
- LOESEN: Ein Reparatur-Agent (Claude Code mit Schreibrechten) soll die Lücke beheben – Version anheben, Elternpaket aktualisieren,
  overrides setzen, Paket ersetzen oder ungenutzte Abhängigkeit entfernen. Er erstellt einen PR, der bei grüner CI gemergt wird.
  Schreibe in "plan" konkrete Schritte.
- VERWERFEN: Die Warnung betrifft das Projekt praktisch nicht oder das Risiko ist tragbar (z. B. nur Dev-/Build-Abhängigkeit
  ohne Angriffsfläche, verwundbare Funktion wird nachweislich nicht genutzt). Der Alert wird bei GitHub mit Begründung geschlossen.
  Setze "verwerfen_grund" (tolerable_risk, not_used, inaccurate, no_bandwidth). Nur empfehlen, wenn du dir sicher bist.
- MANUELL: Ein Mensch muss entscheiden (z. B. unklare Sicherheitslage, Architekturentscheidung).

Bewerte das Risiko der empfohlenen Aktion (niedrig/mittel/hoch). Antworte auf Deutsch, knapp und konkret.`,
  },
];

/**
 * Füllt eine Vorlage. Unbekannte Platzhalter bleiben stehen.
 * Fehlen unverzichtbare Platzhalter ({{hint}} mit Inhalt, {{context}}), werden die Werte angehängt.
 */
export function renderPrompt(template: string, vars: Record<string, string>, def: PromptDef): string {
  let out = template.replace(/\{\{(\w+)\}\}/g, (m, k: string) => (k in vars ? vars[k] : m));
  if (vars.hint?.trim() && !template.includes('{{hint}}')) out += `\n${vars.hint}`;
  if (vars.context !== undefined && !template.includes('{{context}}')) out += `\n\n${vars.context}`;
  if (def.fixedTail) out += `\n${FIXED_TAIL}`;
  return out.replace(/\n{3,}/g, '\n\n').trim();
}
