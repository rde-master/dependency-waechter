/**
 * Dependency-Wächter – Backend (läuft als Subprozess von CloudCLI UI).
 *
 * Aufgaben:
 *  - regelmäßig alle Repos eines GitHub-Kontos scannen (Dependabot-Alerts + PRs)
 *  - grüne Dependabot-/Claude-PRs automatisch mergen
 *  - fehlgeschlagene Updates und Alerts ohne PR von Claude Code reparieren lassen
 *  - Pushover-Benachrichtigungen und tägliche Zusammenfassung
 *
 * Alle GitHub-Zugriffe laufen über die angemeldete `gh`-CLI, Claude über die
 * lokale `claude`-CLI (Abo-Anmeldung des Server-Benutzers).
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

// ── Typen ──────────────────────────────────────────────────────────────

type Severity = 'critical' | 'high' | 'medium' | 'low' | 'unknown';
type CiState = 'success' | 'failure' | 'pending' | 'none';

interface Config {
  owner: string;
  includeForks: boolean;
  scanIntervalMin: number;
  autoMergeDependabot: boolean;
  autoMergeClaude: boolean;
  mergeMethod: 'squash' | 'merge' | 'rebase';
  autoFixPRs: boolean;
  autoFixAlerts: boolean;
  alertGraceHours: number;
  maxAttempts: number;
  maxTurns: number;
  claudeTimeoutMin: number;
  claudeModel: string;
  claudeBin: string;
  ghBin: string;
  workDir: string;
  pushoverUser: string;
  pushoverToken: string;
  notifyNewAlert: boolean;
  notifyClaudeFixed: boolean;
  notifyManual: boolean;
  notifyDailySummary: boolean;
  dailySummaryHour: number;
  /** Lokale Klone der Repos auf dem Server finden und mit GitHub vergleichen */
  localCheck: boolean;
  /** Suchordner für lokale Klone, durch Komma getrennt (je 2 Ebenen tief) */
  localRoots: string;
  /**
   * Claude-Chats der Wächter-Läufe behalten (dann erscheinen die Arbeitsordner als Projekte „rde-master__…“ in CloudCLI).
   * Standard: aus – Claude speichert keine Sitzung (--no-session-persistence), CloudCLI legt kein Projekt an.
   */
  keepChats: boolean;
}

interface LocalClone {
  path: string;
  branch: string;
  /** geänderte (versionierte) Dateien */
  dirty: number;
  /** Commits, die lokal fehlen bzw. nur lokal existieren – bezogen auf origin/<branch> */
  behind: number;
  ahead: number;
  hasUpstream: boolean;
  /** neue Commits auf dem Standard-Branch, wenn ein anderer Branch ausgecheckt ist */
  defaultBehind: number;
  checkedAt: string;
  error?: string;
}

interface AlertInfo {
  number: number;
  severity: Severity;
  pkg: string;
  ecosystem: string;
  manifest: string;
  summary: string;
  ghsa: string;
  patched: string | null;
  url: string;
  createdAt: string;
  scope: string;
  vulnerableRange: string;
}

interface PrInfo {
  number: number;
  title: string;
  url: string;
  branch: string;
  headSha: string;
  kind: 'dependabot' | 'claude';
  ci: CiState;
  failedChecks: { name: string; url: string }[];
  mergeable: string;
  labels: string[];
  createdAt: string;
  attempts: number;
  manual: boolean;
}

interface RepoInfo {
  name: string;
  fullName: string;
  url: string;
  defaultBranch: string;
  private: boolean;
  alertsEnabled: boolean | null;
  securityFixesEnabled: boolean | null;
  alerts: AlertInfo[];
  prs: PrInfo[];
  local?: LocalClone[];
  error?: string;
}

interface Job {
  key: string;
  kind: 'pr' | 'alert';
  repo: string;
  defaultBranch: string;
  title: string;
  pr?: PrInfo;
  alerts?: AlertInfo[];
  forced?: boolean;
  /** Plan aus der KI-Bewertung, wird Claude als Hinweis mitgegeben */
  hint?: string;
}

type Verdict = 'MERGEN' | 'LOESEN' | 'VERWERFEN' | 'MANUELL';
const DISMISS_REASONS = ['tolerable_risk', 'not_used', 'inaccurate', 'no_bandwidth'] as const;

interface Assessment {
  at: string;
  verdict?: Verdict;
  risk?: 'niedrig' | 'mittel' | 'hoch';
  summary?: string;
  reasoning?: string;
  plan?: string;
  dismissReason?: (typeof DISMISS_REASONS)[number];
  /** PR-Stand, auf dem die Bewertung beruht */
  sha?: string;
  error?: string;
}

interface AssessJob { key: string; repo: string; title: string }

interface HistoryEntry {
  time: string;
  type: 'merge' | 'claude-ok' | 'claude-fail' | 'manual' | 'alert' | 'assess' | 'info' | 'error';
  repo: string;
  text: string;
  url?: string;
}

interface TrackEntry {
  attempts: number;
  lastSha?: string;
  manualNotified?: boolean;
  manualText?: string;
  manualUrl?: string;
  manualRepo?: string;
  lastResult?: string;
  assessment?: Assessment;
  /** Vom Benutzer freigegeben: mergen, sobald CI grün ist (oder keine CI existiert) */
  approvedMerge?: boolean;
  /** Alert: Fix gemergt bzw. laut Claude schon im Code – warten, bis GitHub den Alert schließt */
  fixedClaimAt?: string;
}

interface State {
  initialized: boolean;
  seenAlerts: string[];
  track: Record<string, TrackEntry>;
  history: HistoryEntry[];
  lastSummaryDate: string;
}

// ── Pfade, Konfiguration, Zustand ──────────────────────────────────────

const DATA_DIR = path.join(os.homedir(), '.local', 'share', 'dependency-waechter');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const MANUAL_LABEL = 'manuelle-pruefung';
const CLAUDE_BRANCH_PREFIX = 'claude/security-';

const DEFAULT_CONFIG: Config = {
  owner: 'rde-master',
  includeForks: false,
  scanIntervalMin: 60,
  autoMergeDependabot: true,
  autoMergeClaude: true,
  mergeMethod: 'squash',
  autoFixPRs: true,
  autoFixAlerts: true,
  alertGraceHours: 12,
  maxAttempts: 2,
  maxTurns: 80,
  claudeTimeoutMin: 45,
  claudeModel: '',
  claudeBin: 'claude',
  ghBin: 'gh',
  workDir: path.join(DATA_DIR, 'work'),
  pushoverUser: '',
  pushoverToken: '',
  notifyNewAlert: true,
  notifyClaudeFixed: true,
  notifyManual: true,
  notifyDailySummary: true,
  dailySummaryHour: 8,
  localCheck: true,
  localRoots: os.homedir(),
  keepChats: false,
};

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

function readJson<T>(file: string, fallback: T): T {
  try {
    return { ...fallback, ...JSON.parse(fs.readFileSync(file, 'utf-8')) };
  } catch {
    return fallback;
  }
}

function writeJson(file: string, data: unknown): void {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

let config: Config = readJson(CONFIG_FILE, DEFAULT_CONFIG);
let state: State = readJson<State>(STATE_FILE, {
  initialized: false,
  seenAlerts: [],
  track: {},
  history: [],
  lastSummaryDate: '',
});

const saveConfig = () => writeJson(CONFIG_FILE, config);
const saveState = () => writeJson(STATE_FILE, state);

// ── Laufzeit-Status ────────────────────────────────────────────────────

let repos: RepoInfo[] = [];
let lastScanAt: string | null = null;
let lastScanError: string | null = null;
let nextScanAt = Date.now() + 5_000;
let scanning = false;
const queue: Job[] = [];
let runningJob: (Job & { startedAt: string }) | null = null;
const assessQueue: AssessJob[] = [];
let runningAssess: (AssessJob & { startedAt: string }) | null = null;
let tools = { gh: false, ghUser: '', claude: false, claudeVersion: '', git: false, checkedAt: '' };

// ── Hilfsfunktionen ────────────────────────────────────────────────────

interface RunResult { code: number; stdout: string; stderr: string }

function run(cmd: string, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: (e as Error).message });
      return;
    }
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          stderr += `\n[Timeout nach ${Math.round((opts.timeoutMs ?? 0) / 60000)} Min]`;
          child.kill('SIGTERM');
          setTimeout(() => child.kill('SIGKILL'), 5000);
        }, opts.timeoutMs)
      : null;
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + e.message });
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

const gh = (args: string[], cwd?: string) => run(config.ghBin, args, { cwd, timeoutMs: 120_000 });
const git = (args: string[], cwd: string) => run('git', args, { cwd, timeoutMs: 600_000 });

async function ghJson<T = any>(args: string[]): Promise<T> {
  const r = await gh(args);
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().slice(0, 400) || `gh ${args[0]} fehlgeschlagen`);
  return JSON.parse(r.stdout || 'null') as T;
}

function log(type: HistoryEntry['type'], repo: string, text: string, url?: string): void {
  state.history.unshift({ time: new Date().toISOString(), type, repo, text, url });
  state.history = state.history.slice(0, 400);
  saveState();
  console.error(`[dependency-waechter] ${type} ${repo}: ${text}`);
}

function sevRank(s: Severity): number {
  return { critical: 4, high: 3, medium: 2, low: 1, unknown: 0 }[s] ?? 0;
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'paket';
}

function tail(s: string, lines: number): string {
  return s.split('\n').slice(-lines).join('\n');
}

// ── Pushover ───────────────────────────────────────────────────────────

async function pushover(title: string, message: string, opts: { url?: string; priority?: number } = {}): Promise<string | null> {
  if (!config.pushoverUser || !config.pushoverToken) return 'Pushover ist nicht eingerichtet';
  try {
    const body = new URLSearchParams({
      token: config.pushoverToken,
      user: config.pushoverUser,
      title: title.slice(0, 250),
      message: message.slice(0, 1024),
      priority: String(opts.priority ?? 0),
    });
    if (opts.url) {
      body.set('url', opts.url);
      body.set('url_title', 'Auf GitHub öffnen');
    }
    const res = await fetch('https://api.pushover.net/1/messages.json', { method: 'POST', body });
    if (!res.ok) return `Pushover-Fehler ${res.status}: ${(await res.text()).slice(0, 200)}`;
    return null;
  } catch (e) {
    return `Pushover nicht erreichbar: ${(e as Error).message}`;
  }
}

// ── Werkzeuge prüfen ───────────────────────────────────────────────────

async function checkTools(): Promise<void> {
  const [ghStatus, claudeV, gitV] = await Promise.all([
    gh(['api', 'user', '--jq', '.login']),
    run(config.claudeBin, ['--version'], { timeoutMs: 30_000 }),
    run('git', ['--version'], { timeoutMs: 10_000 }),
  ]);
  tools = {
    gh: ghStatus.code === 0,
    ghUser: ghStatus.stdout.trim(),
    claude: claudeV.code === 0,
    claudeVersion: claudeV.stdout.trim(),
    git: gitV.code === 0,
    checkedAt: new Date().toISOString(),
  };
  if (tools.gh) await gh(['auth', 'setup-git']);
}

// ── Scan ───────────────────────────────────────────────────────────────

function ciFromRollup(rollup: any[] | null | undefined): { ci: CiState; failed: { name: string; url: string }[] } {
  const items = rollup ?? [];
  if (items.length === 0) return { ci: 'none', failed: [] };
  const failed: { name: string; url: string }[] = [];
  let pending = false;
  for (const c of items) {
    if (c.__typename === 'StatusContext' || c.state) {
      const st = String(c.state ?? '').toUpperCase();
      if (st === 'FAILURE' || st === 'ERROR') failed.push({ name: c.context ?? 'Status', url: c.targetUrl ?? '' });
      else if (st !== 'SUCCESS') pending = true;
    } else {
      const status = String(c.status ?? '').toUpperCase();
      const concl = String(c.conclusion ?? '').toUpperCase();
      if (status !== 'COMPLETED') pending = true;
      else if (['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(concl)) {
        failed.push({ name: c.name ?? c.workflowName ?? 'Check', url: c.detailsUrl ?? '' });
      }
    }
  }
  if (failed.length) return { ci: 'failure', failed };
  return { ci: pending ? 'pending' : 'success', failed };
}

async function scanRepo(r: any): Promise<RepoInfo> {
  const fullName: string = r.nameWithOwner;
  const info: RepoInfo = {
    name: r.name,
    fullName,
    url: r.url,
    defaultBranch: r.defaultBranchRef?.name ?? 'main',
    private: !!r.isPrivate,
    alertsEnabled: null,
    securityFixesEnabled: null,
    alerts: [],
    prs: [],
  };

  // Einstellungen: Alerts / Security-Updates aktiv?
  const va = await gh(['api', `repos/${fullName}/vulnerability-alerts`, '--silent']);
  info.alertsEnabled = va.code === 0;
  try {
    const asf = await ghJson(['api', `repos/${fullName}/automated-security-fixes`]);
    info.securityFixesEnabled = !!asf?.enabled;
  } catch {
    info.securityFixesEnabled = false;
  }

  // Alerts
  if (info.alertsEnabled) {
    try {
      const alerts = await ghJson<any[]>(['api', `repos/${fullName}/dependabot/alerts?state=open&per_page=100`]);
      info.alerts = (alerts ?? []).map((a) => ({
        number: a.number,
        severity: (a.security_advisory?.severity ?? a.security_vulnerability?.severity ?? 'unknown') as Severity,
        pkg: a.dependency?.package?.name ?? '?',
        ecosystem: a.dependency?.package?.ecosystem ?? '?',
        manifest: a.dependency?.manifest_path ?? '',
        summary: a.security_advisory?.summary ?? '',
        ghsa: a.security_advisory?.ghsa_id ?? '',
        patched: a.security_vulnerability?.first_patched_version?.identifier ?? null,
        url: a.html_url,
        createdAt: a.created_at,
        scope: a.dependency?.scope ?? 'unbekannt',
        vulnerableRange: a.security_vulnerability?.vulnerable_version_range ?? '',
      }));
      info.alerts.sort((a, b) => sevRank(b.severity) - sevRank(a.severity));
    } catch (e) {
      info.error = `Alerts: ${(e as Error).message}`;
    }
  }

  // Pull Requests (Dependabot + eigene Claude-Branches)
  try {
    const prs = await ghJson<any[]>([
      'pr', 'list', '-R', fullName, '--state', 'open', '--limit', '100',
      '--json', 'number,title,url,headRefName,headRefOid,statusCheckRollup,mergeable,labels,createdAt,isDraft',
    ]);
    for (const p of prs ?? []) {
      const branch: string = p.headRefName ?? '';
      const kind = branch.startsWith('dependabot/') ? 'dependabot' : branch.startsWith(CLAUDE_BRANCH_PREFIX) ? 'claude' : null;
      if (!kind || p.isDraft) continue;
      const { ci, failed } = ciFromRollup(p.statusCheckRollup);
      const key = `${fullName}#${p.number}`;
      const labels = (p.labels ?? []).map((l: any) => l.name);
      info.prs.push({
        number: p.number,
        title: p.title,
        url: p.url,
        branch,
        headSha: p.headRefOid,
        kind,
        ci,
        failedChecks: failed,
        mergeable: p.mergeable ?? 'UNKNOWN',
        labels,
        createdAt: p.createdAt,
        attempts: state.track[key]?.attempts ?? 0,
        manual: labels.includes(MANUAL_LABEL),
      });
    }
  } catch (e) {
    info.error = [info.error, `PRs: ${(e as Error).message}`].filter(Boolean).join(' · ');
  }
  return info;
}

async function scanAll(): Promise<void> {
  if (scanning) return;
  scanning = true;
  lastScanError = null;
  try {
    await checkTools();
    if (!tools.gh) throw new Error('gh-CLI nicht verfügbar oder nicht angemeldet (gh auth login).');
    const list = await ghJson<any[]>([
      'repo', 'list', config.owner, '--limit', '500', '--no-archived',
      '--json', 'name,nameWithOwner,url,isPrivate,isFork,defaultBranchRef',
    ]);
    const selected = (list ?? []).filter((r) => config.includeForks || !r.isFork);
    const result: RepoInfo[] = [];
    for (const r of selected) {
      try {
        result.push(await scanRepo(r));
      } catch (e) {
        result.push({
          name: r.name, fullName: r.nameWithOwner, url: r.url, defaultBranch: r.defaultBranchRef?.name ?? 'main',
          private: !!r.isPrivate, alertsEnabled: null, securityFixesEnabled: null, alerts: [], prs: [],
          error: (e as Error).message,
        });
      }
    }
    result.sort((a, b) => a.name.localeCompare(b.name));
    // Stand der lokalen Klone bis zur nächsten Prüfung behalten
    const prevLocal = new Map(repos.map((r) => [r.fullName, r.local]));
    for (const r of result) r.local = prevLocal.get(r.fullName);
    repos = result;
    lastScanAt = new Date().toISOString();
    await processScan();
    if (config.localCheck) await checkLocalClones();
  } catch (e) {
    lastScanError = (e as Error).message;
    log('error', '-', `Scan fehlgeschlagen: ${lastScanError}`);
  } finally {
    scanning = false;
    nextScanAt = Date.now() + Math.max(5, config.scanIntervalMin) * 60_000;
  }
}

// ── Auswertung: Benachrichtigen, Mergen, Jobs einplanen ────────────────

function isQueued(key: string): boolean {
  return queue.some((j) => j.key === key) || runningJob?.key === key;
}

function enqueue(job: Job): void {
  if (isQueued(job.key)) return;
  queue.push(job);
  void processQueue();
}

async function markManual(repo: RepoInfo, key: string, text: string, url: string, pr?: PrInfo): Promise<void> {
  const t = (state.track[key] ??= { attempts: 0 });
  if (pr && !pr.labels.includes(MANUAL_LABEL)) {
    await gh(['label', 'create', MANUAL_LABEL, '-R', repo.fullName, '--color', 'D93F0B',
      '--description', 'Dependency-Wächter: braucht manuelle Prüfung', '--force']);
    await gh(['pr', 'edit', String(pr.number), '-R', repo.fullName, '--add-label', MANUAL_LABEL]);
    await gh(['pr', 'comment', String(pr.number), '-R', repo.fullName, '--body',
      `🛑 **Dependency-Wächter:** ${text}\n\nDieser PR wird nicht mehr automatisch bearbeitet. Label \`${MANUAL_LABEL}\` entfernen, um die Automatik wieder freizugeben.`]);
    pr.labels.push(MANUAL_LABEL);
    pr.manual = true;
  }
  t.manualText = text;
  t.manualUrl = url;
  t.manualRepo = repo.fullName;
  if (!t.manualNotified) {
    t.manualNotified = true;
    // neuer Prüffall: alte Bewertung und Merge-Freigabe gelten nicht mehr
    delete t.assessment;
    t.approvedMerge = false;
    log('manual', repo.name, text, url);
    if (config.notifyManual && state.initialized) {
      await pushover(`⚠️ Manuelle Prüfung: ${repo.name}`, text, { url });
    }
  }
  saveState();
}

/** Hebt die manuelle Sperre auf (Label, Eintrag in „Braucht deine Prüfung“). Bewertung bleibt erhalten. */
async function clearManual(repo: RepoInfo, key: string, pr?: PrInfo): Promise<void> {
  const t = (state.track[key] ??= { attempts: 0 });
  t.manualNotified = false;
  if (pr?.manual) {
    await gh(['pr', 'edit', String(pr.number), '-R', repo.fullName, '--remove-label', MANUAL_LABEL]);
    pr.labels = pr.labels.filter((l) => l !== MANUAL_LABEL);
    pr.manual = false;
  }
  saveState();
}

/** Mergt den PR; gibt bei Fehler die Meldung zurück, sonst null. */
async function tryMerge(repo: RepoInfo, pr: PrInfo): Promise<string | null> {
  const r = await gh(['pr', 'merge', String(pr.number), '-R', repo.fullName, `--${config.mergeMethod}`,
    '--match-head-commit', pr.headSha, '--delete-branch']);
  if (r.code === 0) {
    log('merge', repo.name, `PR #${pr.number} gemergt: ${pr.title}`, pr.url);
    noteFixMerged(repo, pr);
    repo.prs = repo.prs.filter((p) => p.number !== pr.number);
    if (config.localCheck) void checkLocalClones(repo.fullName);
    return null;
  }
  const err = (r.stderr || r.stdout).trim().slice(0, 200);
  log('error', repo.name, `Merge von PR #${pr.number} fehlgeschlagen: ${err}`, pr.url);
  return err || 'Merge fehlgeschlagen';
}

const FIXED_WAIT_H = 24;

/** Merkt sich nach dem Merge eines Fix-PRs die betroffenen Alerts, damit kein neuer Claude-Auftrag startet, bis GitHub sie schließt. */
function noteFixMerged(repo: RepoInfo, pr: PrInfo): void {
  const now = new Date().toISOString();
  for (const a of repo.alerts) {
    const covers = pr.branch === `${CLAUDE_BRANCH_PREFIX}${slug(a.pkg)}` ||
      (pr.kind === 'dependabot' && (pr.title.includes(` ${a.pkg} `) || pr.branch.includes(`/${a.pkg}-`) || pr.branch.includes(`/${slug(a.pkg)}-`)));
    if (covers) (state.track[`${repo.fullName}:alert:${a.ecosystem}:${a.pkg}`] ??= { attempts: 0 }).fixedClaimAt = now;
  }
  saveState();
  // Dependabot schließt Alerts meist innerhalb von 1–2 Minuten nach dem Merge
  setTimeout(() => void quickSync(), 90_000);
}

/** Liest die offenen Alerts eines Repos neu und entfernt geschlossene (behoben/verworfen) aus der Anzeige. */
async function refreshAlerts(repo: RepoInfo): Promise<number> {
  if (!repo.alerts.length) return 0;
  const r = await gh(['api', '--paginate', `repos/${repo.fullName}/dependabot/alerts?state=open&per_page=100`, '--jq', '.[].number']);
  if (r.code !== 0) return 0; // im Zweifel nichts entfernen
  const open = new Set(r.stdout.split('\n').map((x) => x.trim()).filter(Boolean).map(Number));
  const gone = repo.alerts.filter((a) => !open.has(a.number));
  if (!gone.length) return 0;
  repo.alerts = repo.alerts.filter((a) => open.has(a.number));
  const groups = new Map<string, AlertInfo[]>();
  for (const a of gone) groups.set(`${a.ecosystem}:${a.pkg}`, [...(groups.get(`${a.ecosystem}:${a.pkg}`) ?? []), a]);
  for (const [g, list] of groups) {
    const key = `${repo.fullName}:alert:${g}`;
    const rest = repo.alerts.filter((a) => `${a.ecosystem}:${a.pkg}` === g).length;
    if (!rest && !isQueued(key)) delete state.track[key];
    log('info', repo.name, `✓ ${list[0].pkg}: ${list.length} Alert(s) auf GitHub geschlossen${rest ? `, ${rest} noch offen` : ''}`, list[0].url);
  }
  saveState();
  return gone.length;
}

async function processScan(): Promise<void> {
  const firstRun = !state.initialized;
  const seen = new Set(state.seenAlerts);
  const newAlerts: { repo: RepoInfo; alert: AlertInfo }[] = [];
  const activeKeys = new Set<string>();

  for (const repo of repos) {
    // 1) Neue Alerts
    for (const a of repo.alerts) {
      const key = `${repo.fullName}:${a.number}`;
      if (!seen.has(key)) {
        seen.add(key);
        newAlerts.push({ repo, alert: a });
      }
    }

    // 2) PRs: mergen oder reparieren lassen
    for (const pr of [...repo.prs]) {
      const key = `${repo.fullName}#${pr.number}`;
      activeKeys.add(key);
      const t = (state.track[key] ??= { attempts: 0 });
      if (pr.manual || isQueued(key)) continue;

      // Vom Benutzer freigegeben (KI-Bewertung): mergen, sobald CI grün ist oder es keine CI gibt
      if (t.approvedMerge && pr.mergeable === 'MERGEABLE' && (pr.ci === 'success' || pr.ci === 'none')) {
        if (!(await tryMerge(repo, pr))) continue;
        t.approvedMerge = false;
        await markManual(repo, key, `PR #${pr.number}: Freigegebener Merge ist fehlgeschlagen – ${pr.title}`, pr.url, pr);
        continue;
      }

      if (pr.mergeable === 'CONFLICTING') {
        if (pr.kind === 'dependabot' && t.attempts === 0 && !t.lastResult) {
          // Dependabot kann Konflikte selbst auflösen
          await gh(['pr', 'comment', String(pr.number), '-R', repo.fullName, '--body', '@dependabot rebase']);
          t.lastResult = 'rebase angefordert';
          saveState();
        } else {
          await markManual(repo, key, `PR #${pr.number} hat Merge-Konflikte: ${pr.title}`, pr.url, pr);
        }
        continue;
      }

      if (pr.ci === 'success') {
        const allowed = pr.kind === 'dependabot' ? config.autoMergeDependabot : config.autoMergeClaude;
        if (allowed && pr.mergeable === 'MERGEABLE' && !firstRun) await tryMerge(repo, pr);
      } else if (pr.ci === 'failure') {
        if (t.lastSha === pr.headSha) continue; // diesen Stand hat Claude schon bearbeitet
        if (t.attempts >= config.maxAttempts) {
          await markManual(repo, key, `PR #${pr.number}: CI schlägt nach ${t.attempts} Claude-Versuch(en) weiter fehl – ${pr.title}`, pr.url, pr);
        } else if (config.autoFixPRs && !firstRun) {
          enqueue({ key, kind: 'pr', repo: repo.fullName, defaultBranch: repo.defaultBranch, title: pr.title, pr });
        }
      } else if (pr.ci === 'none' && pr.kind === 'dependabot') {
        const ageH = (Date.now() - Date.parse(pr.createdAt)) / 3_600_000;
        if (ageH > 2) await markManual(repo, key, `PR #${pr.number} hat keine CI-Checks – wird nicht automatisch gemergt: ${pr.title}`, pr.url);
      }
    }

    // 3) Alerts ohne passenden PR
    const groups = new Map<string, AlertInfo[]>();
    for (const a of repo.alerts) {
      const g = `${a.ecosystem}:${a.pkg}`;
      groups.set(g, [...(groups.get(g) ?? []), a]);
    }
    for (const [g, alerts] of groups) {
      const pkg = alerts[0].pkg;
      const key = `${repo.fullName}:alert:${g}`;
      activeKeys.add(key);
      const covered = repo.prs.some((p) =>
        p.branch === `${CLAUDE_BRANCH_PREFIX}${slug(pkg)}` ||
        (p.kind === 'dependabot' && (p.title.includes(` ${pkg} `) || p.branch.includes(`/${pkg}-`) || p.branch.includes(`/${slug(pkg)}-`))));
      if (covered || isQueued(key)) continue;
      const t = (state.track[key] ??= { attempts: 0 });
      const oldestH = Math.max(...alerts.map((a) => (Date.now() - Date.parse(a.createdAt)) / 3_600_000));
      const url = alerts[0].url;
      if (t.fixedClaimAt) {
        if ((Date.now() - Date.parse(t.fixedClaimAt)) / 3_600_000 < FIXED_WAIT_H) continue; // GitHub Zeit lassen
        await markManual(repo, key, `${pkg}: Der Fix ist gemergt bzw. laut Claude schon im Code, GitHub führt den Alert aber seit über ${FIXED_WAIT_H} Std weiter offen – bitte prüfen (KI-Bewertung) oder verwerfen.`, url);
        continue;
      }
      if (alerts.every((a) => !a.patched)) {
        await markManual(repo, key, `${pkg}: Sicherheitslücke ohne verfügbare Fix-Version (${alerts[0].summary})`, url);
        continue;
      }
      if (oldestH < config.alertGraceHours) continue; // Dependabot Zeit lassen
      if (t.attempts >= config.maxAttempts) {
        await markManual(repo, key, `${pkg}: Claude konnte die Lücke nach ${t.attempts} Versuch(en) nicht beheben`, url);
      } else if (config.autoFixAlerts && !firstRun) {
        enqueue({ key, kind: 'alert', repo: repo.fullName, defaultBranch: repo.defaultBranch, title: `Sicherheitsupdate ${pkg}`, alerts });
      }
    }
  }

  state.seenAlerts = [...seen].slice(-5000);
  // Erledigte PRs/Alerts aus der Nachverfolgung entfernen (nur für fehlerfrei gescannte Repos)
  const okRepos = new Set(repos.filter((r) => !r.error).map((r) => r.fullName));
  for (const key of Object.keys(state.track)) {
    const repoName = key.split(/[#:]/)[0];
    if (okRepos.has(repoName) && !activeKeys.has(key) && !isQueued(key)) delete state.track[key];
  }

  if (firstRun) {
    state.initialized = true;
    const all = repos.flatMap((r) => r.alerts);
    const ch = all.filter((a) => sevRank(a.severity) >= 3).length;
    log('info', '-', `Erster Scan: ${repos.length} Repos, ${all.length} offene Alerts (${ch} kritisch/hoch). Automatik startet ab dem nächsten Scan.`);
    await pushover('🛡️ Dependency-Wächter gestartet',
      `${repos.length} Repos überwacht\n${all.length} offene Alerts, davon ${ch} kritisch/hoch.\nAutomatische Reparaturen starten ab dem nächsten Scan.`);
  } else {
    for (const { repo, alert } of newAlerts) {
      log('alert', repo.name, `Neuer ${alert.severity}-Alert: ${alert.pkg} – ${alert.summary}`, alert.url);
      if (config.notifyNewAlert && sevRank(alert.severity) >= 3) {
        await pushover(`🚨 ${alert.severity === 'critical' ? 'Kritische' : 'Hohe'} Lücke: ${repo.name}`,
          `${alert.pkg} (${alert.ecosystem})\n${alert.summary}\n${alert.patched ? `Behoben in ${alert.patched}` : 'Noch keine Fix-Version'}`,
          { url: alert.url, priority: alert.severity === 'critical' ? 1 : 0 });
      }
    }
  }
  saveState();
}

// ── Claude-Jobs ────────────────────────────────────────────────────────

async function prepareWorktree(repo: string, defaultBranch: string, baseDir = config.workDir): Promise<string> {
  fs.mkdirSync(baseDir, { recursive: true });
  const dir = path.join(baseDir, repo.replace('/', '__'));
  if (!fs.existsSync(path.join(dir, '.git'))) {
    const r = await run(config.ghBin, ['repo', 'clone', repo, dir], { timeoutMs: 600_000 });
    if (r.code !== 0) throw new Error(`Klonen fehlgeschlagen: ${r.stderr.trim().slice(0, 300)}`);
  }
  await git(['merge', '--abort'], dir);
  await git(['rebase', '--abort'], dir);
  const steps: string[][] = [
    ['fetch', 'origin', '--prune'],
    ['reset', '--hard'],
    ['clean', '-fd'],
    ['checkout', '-B', defaultBranch, `origin/${defaultBranch}`],
  ];
  for (const s of steps) {
    const r = await git(s, dir);
    if (r.code !== 0) throw new Error(`git ${s.join(' ')}: ${r.stderr.trim().slice(0, 300)}`);
  }
  return dir;
}

async function failedLog(repo: string, pr: PrInfo): Promise<string> {
  const runIds = new Set<string>();
  for (const c of pr.failedChecks) {
    const m = c.url.match(/\/actions\/runs\/(\d+)/);
    if (m) runIds.add(m[1]);
  }
  let out = '';
  for (const id of [...runIds].slice(0, 2)) {
    const r = await gh(['run', 'view', id, '-R', repo, '--log-failed']);
    if (r.code === 0) out += tail(r.stdout, 120) + '\n';
  }
  return out.trim().slice(-12_000);
}

type PrMode = 'ci' | 'conflict' | 'verify';

function prMode(pr: PrInfo): PrMode {
  if (pr.mergeable === 'CONFLICTING') return 'conflict';
  if (pr.ci === 'failure') return 'ci';
  return 'verify';
}

async function gitIdentity(dir: string): Promise<string[]> {
  const email = await git(['config', 'user.email'], dir);
  return email.stdout.trim() ? [] : ['-c', 'user.name=Dependency-Wächter', '-c', 'user.email=dependency-waechter@localhost'];
}

function hintBlock(hint?: string): string {
  return hint?.trim()
    ? `\nHinweise aus der vorherigen KI-Bewertung (vom Benutzer freigegeben, bitte umsetzen):\n${hint.trim()}\n`
    : '';
}

const RULES = `
Regeln:
- Lies zuerst CLAUDE.md und README (falls vorhanden), um Build- und Testbefehle zu kennen.
- Die Sicherheitsupdates dürfen NICHT zurückgenommen oder auf verwundbare Versionen zurückgestuft werden.
- Nur minimale, gezielte Änderungen. Keine Refactorings, keine Formatierungsänderungen, keine neuen Features.
- Installiere Abhängigkeiten mit dem Paketmanager des Projekts und halte Lockfiles konsistent.
- Führe Build und Tests lokal aus, bevor du fertig bist.
- Führe KEIN git commit und KEIN git push aus – das übernimmt das aufrufende Skript.
- Beende deine Antwort mit einer kurzen deutschen Zusammenfassung (max. 5 Zeilen) und als allerletzte Zeile genau
  "ERGEBNIS: ERFOLG" (Build und Tests laufen) oder "ERGEBNIS: FEHLGESCHLAGEN".`;

function buildPrompt(job: Job, logText: string, conflicts: string[] = []): string {
  if (job.kind === 'pr' && job.pr) {
    const head = `Du arbeitest im Repository ${job.repo} auf dem Branch "${job.pr.branch}".
Dieser Branch gehört zu einem automatischen Abhängigkeits-Update (PR #${job.pr.number}: "${job.pr.title}").`;
    const mode = prMode(job.pr);
    if (mode === 'conflict') {
      return `${head}
Der PR hat Merge-Konflikte mit "${job.defaultBranch}". Das Skript hat "origin/${job.defaultBranch}" bereits in den Branch gemergt;
der Merge ist noch nicht abgeschlossen. Dateien mit Konflikten:
${conflicts.map((f) => `- ${f}`).join('\n') || '- (keine – Merge lief ohne Konflikte durch)'}

Aufgabe: Löse alle Konflikte so, dass sowohl die Änderungen aus "${job.defaultBranch}" als auch das Abhängigkeits-Update erhalten bleiben.
Bei Lockfiles: nimm die Version aus "${job.defaultBranch}" als Basis und löse das Lockfile mit dem Paketmanager neu auf
(statt Konfliktmarker von Hand zusammenzuführen). Entferne alle Konfliktmarker. Führe KEIN git merge --abort, git reset oder git rebase aus.
${hintBlock(job.hint)}${RULES}`;
    }
    if (mode === 'ci') {
      return `${head}
Die CI ist fehlgeschlagen. Fehlgeschlagene Checks: ${job.pr.failedChecks.map((c) => c.name).join(', ') || 'unbekannt'}.

Auszug aus dem CI-Log:
\`\`\`
${logText || '(kein Log verfügbar – führe Build und Tests selbst aus, um den Fehler zu finden)'}
\`\`\`

Aufgabe: Passe den Code so an, dass Build und Tests mit der aktualisierten Abhängigkeit wieder erfolgreich laufen.
Falls der Fehler nichts mit dem Update zu tun hat (z. B. instabiler Test, Infrastruktur), ändere nichts und erkläre das.
${hintBlock(job.hint)}${RULES}`;
    }
    return `${head}
Für diesen PR gibt es kein Ergebnis einer fehlgeschlagenen CI (${job.pr.ci === 'none' ? 'das Repo hat keine CI-Checks' : `CI-Status: ${job.pr.ci}`}).

Aufgabe: Prüfe lokal, ob Build und Tests mit der aktualisierten Abhängigkeit funktionieren, und repariere den Code, falls nicht.
Wenn alles funktioniert, ändere nichts und melde ERFOLG.
${hintBlock(job.hint)}${RULES}`;
  }
  const a = job.alerts ?? [];
  const list = a.map((x) => `- ${x.ghsa} [${x.severity}] ${x.summary} | Manifest: ${x.manifest} | Scope: ${x.scope} | verwundbar: ${x.vulnerableRange || '?'} | behoben ab: ${x.patched ?? 'unbekannt'}`).join('\n');
  const patched = a.some((x) => x.patched);
  return `Du arbeitest im Repository ${job.repo} auf einem neuen Branch auf Basis von "${job.defaultBranch}".
Für das Paket "${a[0]?.pkg}" (${a[0]?.ecosystem}) gibt es offene Sicherheitswarnungen, für die Dependabot keinen Pull Request erstellt hat
(häufig weil es eine indirekte/transitive Abhängigkeit ist):
${list}

${patched
    ? `Aufgabe: Aktualisiere die Abhängigkeiten so, dass keine verwundbare Version von "${a[0]?.pkg}" mehr verwendet wird
(z. B. direkte Abhängigkeit anheben, Elternpaket aktualisieren, Lockfile neu auflösen oder – nur wenn nötig – overrides/resolutions/constraints).
Prüfe am Ende, dass im Lockfile nur noch gepatchte Versionen aufgelöst werden.`
    : `Es gibt noch keine gepatchte Version von "${a[0]?.pkg}".
Aufgabe: Beseitige die Verwundbarkeit auf anderem Weg – z. B. das Paket durch eine sichere Alternative ersetzen, eine ungenutzte
Abhängigkeit entfernen oder das Elternpaket so ändern, dass "${a[0]?.pkg}" nicht mehr gezogen wird.`}
${hintBlock(job.hint)}${RULES}`;
}

// ── Claude-Chats der Wächter-Läufe aufräumen ───────────────────────────

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
/** So benennt Claude Code die Projektordner: jedes Zeichen außer Buchstaben/Ziffern wird zu „-“ */
const encodeProjectDir = (dir: string) => path.resolve(dir).replace(/[^a-zA-Z0-9]/g, '-');

/** Entfernt einen Projektordner, wenn er nur noch einen leeren memory-Ordner enthält. */
function removeProjectIfEmpty(projectDir: string): void {
  try {
    const rest = fs.readdirSync(projectDir);
    const onlyEmptyMemory = rest.every((e) => e === 'memory' && fs.readdirSync(path.join(projectDir, e)).length === 0);
    if (onlyEmptyMemory) fs.rmSync(projectDir, { recursive: true, force: true });
  } catch { /* egal */ }
}

/** Löscht einen abgeschlossenen Chat (Verlauf und Begleitdateien). cwd: Arbeitsordner des Laufs. */
function deleteChat(sessionId: string, cwd: string): void {
  if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return;
  const projects = path.join(CLAUDE_DIR, 'projects');
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(projects); } catch { return; }
  for (const d of dirs) {
    const pd = path.join(projects, d);
    if (!fs.existsSync(path.join(pd, `${sessionId}.jsonl`))) continue;
    fs.rmSync(path.join(pd, `${sessionId}.jsonl`), { force: true });
    fs.rmSync(path.join(pd, sessionId), { recursive: true, force: true });
    if (d === encodeProjectDir(cwd)) removeProjectIfEmpty(pd);
  }
  for (const sub of ['session-env', 'file-history']) fs.rmSync(path.join(CLAUDE_DIR, sub, sessionId), { recursive: true, force: true });
  try {
    for (const f of fs.readdirSync(path.join(CLAUDE_DIR, 'todos'))) {
      if (f.startsWith(sessionId)) fs.rmSync(path.join(CLAUDE_DIR, 'todos', f), { force: true });
    }
  } catch { /* egal */ }
}

/** Beim Start: alte Chats früherer Wächter-Läufe löschen (nur Projektordner unterhalb des Arbeitsordners). */
function cleanupOldChats(): number {
  const work = path.resolve(config.workDir);
  // Sicherheitsnetz: nur aufräumen, wenn der Arbeitsordner der eigene Datenordner ist
  if (config.keepChats || !(work + path.sep).startsWith(path.resolve(DATA_DIR) + path.sep)) return 0;
  const prefix = encodeProjectDir(work) + '-';
  const projects = path.join(CLAUDE_DIR, 'projects');
  let removed = 0;
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(projects); } catch { return 0; }
  for (const d of dirs.filter((x) => x.startsWith(prefix))) {
    const pd = path.join(projects, d);
    let files: string[] = [];
    try { files = fs.readdirSync(pd); } catch { continue; }
    for (const f of files.filter((x) => x.endsWith('.jsonl'))) {
      const id = f.slice(0, -'.jsonl'.length);
      fs.rmSync(path.join(pd, f), { force: true });
      fs.rmSync(path.join(pd, id), { recursive: true, force: true });
      for (const sub of ['session-env', 'file-history']) fs.rmSync(path.join(CLAUDE_DIR, sub, id), { recursive: true, force: true });
      removed++;
    }
    removeProjectIfEmpty(pd);
  }
  return removed;
}

/** Startet `claude -p` und liest das JSON-Ergebnis. */
async function claudeCall(prompt: string, cwd: string, extraArgs: string[], maxTurns: number, timeoutMin: number):
  Promise<{ ok: boolean; text: string; structured: any; stderr: string; cost?: number }> {
  const sessionId = randomUUID();
  const args = ['-p', prompt, '--output-format', 'json', '--max-turns', String(maxTurns), ...extraArgs];
  // Ohne Sitzungsdatei sieht CloudCLI den Arbeitsordner nicht und legt kein Projekt „rde-master__…“ an
  args.push(...(config.keepChats ? ['--session-id', sessionId] : ['--no-session-persistence']));
  if (config.claudeModel) args.push('--model', config.claudeModel);
  let r: RunResult;
  try {
    r = await run(config.claudeBin, args, { cwd, timeoutMs: timeoutMin * 60_000 });
  } finally {
    if (!config.keepChats) {
      // Reste aufräumen: evtl. doch geschriebene Sitzung und leerer Projektordner (Claude legt ihn trotzdem an)
      try {
        deleteChat(sessionId, cwd);
        removeProjectIfEmpty(path.join(CLAUDE_DIR, 'projects', encodeProjectDir(cwd)));
      } catch { /* egal */ }
    }
  }
  let text = '';
  let structured: any = null;
  let isError = r.code !== 0;
  let cost: number | undefined;
  try {
    const lines = r.stdout.trim().split('\n');
    const res = JSON.parse(lines[lines.length - 1]);
    text = String(res.result ?? '');
    structured = res.structured_output ?? null;
    isError = isError || !!res.is_error;
    cost = res.total_cost_usd;
  } catch {
    text = (r.stdout || r.stderr).trim();
  }
  return { ok: !isError, text, structured, stderr: r.stderr, cost };
}

async function runClaude(prompt: string, cwd: string): Promise<{ ok: boolean; summary: string; cost?: number }> {
  const r = await claudeCall(prompt, cwd, [
    '--permission-mode', 'acceptEdits',
    '--allowedTools', 'Bash,Read,Edit,MultiEdit,Write,Glob,Grep,TodoWrite',
    '--disallowedTools', 'Bash(git push:*),Bash(git commit:*),Bash(git merge:*),Bash(git reset:*),Bash(git rebase:*),Bash(gh:*)',
  ], config.maxTurns, config.claudeTimeoutMin);
  const { text, stderr, cost } = r;
  const ok = r.ok && /ERGEBNIS:\s*ERFOLG/i.test(text);
  const summary = text.replace(/ERGEBNIS:\s*\S+\s*$/i, '').trim().split('\n').slice(-8).join('\n').slice(0, 1500)
    || (stderr.trim().slice(-500) || 'Keine Ausgabe von Claude.');
  return { ok, summary, cost };
}

async function commitIfNeeded(dir: string, message: string): Promise<boolean> {
  const status = await git(['status', '--porcelain'], dir);
  const merging = (await git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], dir)).code === 0;
  if (!status.stdout.trim() && !merging) return false;
  await git(['add', '-A'], dir);
  const identity = await gitIdentity(dir);
  const r = await git([...identity, 'commit', '--allow-empty', '-m', message], dir);
  if (r.code !== 0) throw new Error(`Commit fehlgeschlagen: ${r.stderr.trim().slice(0, 300)}`);
  return true;
}

async function executeJob(job: Job): Promise<void> {
  const t = (state.track[job.key] ??= { attempts: 0 });
  t.attempts += 1;
  if (job.pr) t.lastSha = job.pr.headSha;
  saveState();
  const repoName = job.repo.split('/')[1];

  const dir = await prepareWorktree(job.repo, job.defaultBranch);
  let branch: string;
  if (job.kind === 'pr' && job.pr) {
    branch = job.pr.branch;
    const co = await git(['checkout', '-B', branch, `origin/${branch}`], dir);
    if (co.code !== 0) throw new Error(`Branch ${branch} nicht gefunden: ${co.stderr.trim()}`);
  } else {
    branch = `${CLAUDE_BRANCH_PREFIX}${slug(job.alerts?.[0]?.pkg ?? 'paket')}`;
    await git(['checkout', '-B', branch], dir);
  }
  const startSha = (await git(['rev-parse', 'HEAD'], dir)).stdout.trim();
  const mode = job.pr ? prMode(job.pr) : null;

  // Konfliktmodus: Standard-Branch einmergen, Claude löst die Konflikte
  let conflicts: string[] = [];
  if (mode === 'conflict') {
    const m = await git([...(await gitIdentity(dir)), 'merge', '--no-edit', `origin/${job.defaultBranch}`], dir);
    conflicts = (await git(['diff', '--name-only', '--diff-filter=U'], dir)).stdout.trim().split('\n').filter(Boolean);
    if (m.code !== 0 && !conflicts.length) throw new Error(`Merge von ${job.defaultBranch} fehlgeschlagen: ${(m.stderr || m.stdout).trim().slice(0, 300)}`);
  }

  const logText = mode === 'ci' && job.pr ? await failedLog(job.repo, job.pr) : '';
  const result = await runClaude(buildPrompt(job, logText, conflicts), dir);
  if (result.ok && conflicts.length) {
    // Sicherheitsnetz: keine Konfliktmarker committen
    const left = await git(['grep', '-l', '-E', '^(<{7}|>{7})( |$)', '--', ...conflicts], dir);
    if (left.stdout.trim()) {
      result.ok = false;
      result.summary = `Konfliktmarker noch vorhanden in: ${left.stdout.trim().split('\n').join(', ')}\n${result.summary}`;
    }
  }
  t.lastResult = result.ok ? 'erfolg' : 'fehlgeschlagen';

  if (!result.ok) {
    t.approvedMerge = false;
    await git(['reset', '--hard', startSha], dir);
    log('claude-fail', repoName, `Claude-Versuch ${t.attempts}/${config.maxAttempts} für „${job.title}“ fehlgeschlagen: ${result.summary.split('\n')[0]}`, job.pr?.url ?? job.alerts?.[0]?.url);
    if (job.pr) {
      await gh(['pr', 'comment', String(job.pr.number), '-R', job.repo, '--body',
        `🤖 **Dependency-Wächter / Claude Code – Versuch ${t.attempts} fehlgeschlagen**\n\n${result.summary}`]);
    }
    if (t.attempts >= config.maxAttempts) {
      const repo = repos.find((r) => r.fullName === job.repo);
      if (repo) {
        const url = job.pr?.url ?? job.alerts?.[0]?.url ?? repo.url;
        await markManual(repo, job.key, `Claude konnte „${job.title}“ nicht reparieren:\n${result.summary.split('\n').slice(0, 3).join('\n')}`, url, job.pr);
      }
    }
    saveState();
    return;
  }

  const pkg = job.alerts?.[0]?.pkg;
  const committed = await commitIfNeeded(dir,
    mode === 'conflict'
      ? `Merge ${job.defaultBranch} in ${branch}: Konflikte gelöst\n\n${job.title}\nAutomatisch durch Claude Code (Dependency-Wächter)`
      : job.kind === 'pr'
      ? `fix(deps): Build/Tests nach Abhängigkeits-Update repariert\n\n${job.title}\nAutomatisch durch Claude Code (Dependency-Wächter)`
      : `fix(security): ${pkg} auf gepatchte Version aktualisiert\n\n${(job.alerts ?? []).map((a) => a.ghsa).join(', ')}\nAutomatisch durch Claude Code (Dependency-Wächter)`);
  const headSha = (await git(['rev-parse', 'HEAD'], dir)).stdout.trim();

  if (!committed && headSha === startSha) {
    if (job.kind === 'pr' && job.pr && mode === 'verify') {
      log('info', repoName, `Claude hat PR #${job.pr.number} lokal geprüft – keine Änderung nötig. ${result.summary.split('\n')[0]}`, job.pr.url);
      const repo = repos.find((r) => r.fullName === job.repo);
      const pr = repo?.prs.find((p) => p.number === job.pr!.number);
      if (t.approvedMerge && repo && pr && pr.mergeable === 'MERGEABLE' && (pr.ci === 'success' || pr.ci === 'none')) {
        if (!(await tryMerge(repo, pr))) t.approvedMerge = false;
      }
    } else if (job.kind === 'pr' && job.pr) {
      // Kein Code-Problem gefunden → fehlgeschlagene Jobs neu starten
      for (const id of new Set(job.pr.failedChecks.map((c) => c.url.match(/\/actions\/runs\/(\d+)/)?.[1]).filter(Boolean) as string[])) {
        await gh(['run', 'rerun', id, '-R', job.repo, '--failed']);
      }
      t.lastSha = undefined; // nach dem Rerun erneut bewerten
      log('info', repoName, `Claude fand keinen Code-Fehler in PR #${job.pr.number} – fehlgeschlagene CI-Jobs neu gestartet. ${result.summary.split('\n')[0]}`, job.pr.url);
    } else {
      // Claude sagt „schon behoben“ → GitHub sofort neu fragen statt den Alert weiter anzuzeigen
      const repo = repos.find((r) => r.fullName === job.repo);
      if (repo) await refreshAlerts(repo);
      const eco = job.alerts?.[0]?.ecosystem;
      const stillOpen = repo?.alerts.some((a) => a.ecosystem === eco && a.pkg === pkg);
      if (stillOpen) {
        t.fixedClaimAt = new Date().toISOString();
        log('info', repoName, `${pkg}: laut Claude im Code bereits behoben – GitHub führt den Alert noch; wird bis zu ${FIXED_WAIT_H} Std beobachtet. ${result.summary.split('\n')[0]}`, job.alerts?.[0]?.url);
      } else {
        log('info', repoName, `${pkg}: bereits behoben – GitHub hat den Alert inzwischen geschlossen.`, job.alerts?.[0]?.url);
      }
    }
    saveState();
    return;
  }

  const pushArgs = job.kind === 'pr'
    ? ['push', 'origin', `HEAD:refs/heads/${branch}`]
    : ['push', '--force-with-lease', 'origin', `HEAD:refs/heads/${branch}`];
  const push = await git(pushArgs, dir);
  if (push.code !== 0) throw new Error(`Push fehlgeschlagen: ${push.stderr.trim().slice(0, 300)}`);
  t.lastSha = undefined;
  // nach einem Fix nicht bis zum regulären Scan warten, um grüne CI zu erkennen
  if (t.approvedMerge) nextScanAt = Math.min(nextScanAt, Date.now() + 15 * 60_000);

  let url = job.pr?.url ?? '';
  if (job.kind === 'pr' && job.pr) {
    await gh(['pr', 'comment', String(job.pr.number), '-R', job.repo, '--body',
      `🤖 **Dependency-Wächter / Claude Code** hat ${mode === 'conflict' ? `die Merge-Konflikte mit \`${job.defaultBranch}\` gelöst` : 'den Branch repariert'} (Versuch ${t.attempts}).\n\n${result.summary}\n\nDie CI läuft jetzt erneut; bei Erfolg wird automatisch gemergt.`]);
  } else {
    const body = `Automatisch erstellt durch **Dependency-Wächter / Claude Code**.\n\nBehebt:\n${(job.alerts ?? [])
      .map((a) => `- [${a.ghsa}](${a.url}) (${a.severity}): ${a.summary}`).join('\n')}\n\n**Claude:**\n${result.summary}`;
    const pr = await gh(['pr', 'create', '-R', job.repo, '--head', branch, '--base', job.defaultBranch,
      '--title', `fix(security): ${pkg} auf gepatchte Version aktualisieren`, '--body', body]);
    if (pr.code === 0) {
      url = pr.stdout.trim().split('\n').pop() ?? '';
    } else if (/already exists/i.test(pr.stderr)) {
      // PR für diesen Branch gibt es schon – der Push hat ihn aktualisiert
      const ex = await gh(['pr', 'list', '-R', job.repo, '--head', branch, '--state', 'open', '--json', 'url', '--jq', '.[0].url']);
      url = ex.stdout.trim();
      if (job.pr === undefined && url) {
        await gh(['pr', 'comment', url, '-R', job.repo, '--body', `🤖 **Dependency-Wächter / Claude Code** hat den Branch neu aufgebaut.\n\n${result.summary}`]);
      }
    } else {
      throw new Error(`PR anlegen fehlgeschlagen: ${pr.stderr.trim().slice(0, 300)}`);
    }
  }
  log('claude-ok', repoName, `Claude hat „${job.title}“ repariert`, url);
  if (config.notifyClaudeFixed) {
    await pushover(`🤖 Claude hat repariert: ${repoName}`, `${job.title}\n\n${result.summary.split('\n').slice(0, 4).join('\n')}`, { url });
  }
  saveState();
}

async function processQueue(): Promise<void> {
  if (runningJob) return;
  const job = queue.shift();
  if (!job) return;
  runningJob = { ...job, startedAt: new Date().toISOString() };
  try {
    await executeJob(job);
  } catch (e) {
    // ohne erfolgreichen Fix darf eine Merge-Freigabe nicht stehen bleiben
    const t = state.track[job.key];
    if (t) { t.approvedMerge = false; saveState(); }
    log('error', job.repo.split('/')[1], `Job „${job.title}“ abgebrochen: ${(e as Error).message}`);
  } finally {
    runningJob = null;
    setTimeout(() => void processQueue(), 1000);
  }
}

// ── KI-Bewertung von Prüffällen ────────────────────────────────────────

/** Findet zu einem Track-Schlüssel den aktuellen PR bzw. die Alerts. */
function resolveKey(key: string): { repo: RepoInfo; pr?: PrInfo; alerts?: AlertInfo[] } | null {
  const prM = key.match(/^(.+)#(\d+)$/);
  if (prM) {
    const repo = repos.find((r) => r.fullName === prM[1]);
    const pr = repo?.prs.find((p) => p.number === Number(prM[2]));
    return repo && pr ? { repo, pr } : null;
  }
  const i = key.indexOf(':alert:');
  if (i < 0) return null;
  const repo = repos.find((r) => r.fullName === key.slice(0, i));
  const rest = key.slice(i + ':alert:'.length);
  const j = rest.indexOf(':');
  const eco = rest.slice(0, j);
  const pkg = rest.slice(j + 1);
  const alerts = repo?.alerts.filter((a) => a.ecosystem === eco && a.pkg === pkg) ?? [];
  return repo && alerts.length ? { repo, alerts } : null;
}

const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'poetry.lock',
  'Pipfile.lock', 'uv.lock', 'Cargo.lock', 'composer.lock', 'Gemfile.lock', 'go.sum', 'packages.lock.json', 'gradle.lockfile'];

async function prContext(repo: RepoInfo, pr: PrInfo, dir: string): Promise<string> {
  const base = `origin/${repo.defaultBranch}`;
  const stat = await git(['diff', '--stat', `${base}...HEAD`], dir);
  const diff = await git(['diff', `${base}...HEAD`, '--', '.', ...LOCKFILES.map((f) => `:(exclude,glob)**/${f}`)], dir);
  let body = '';
  let comments = '';
  try {
    const v = await ghJson<any>(['pr', 'view', String(pr.number), '-R', repo.fullName, '--json', 'body,comments']);
    body = String(v?.body ?? '').slice(0, 5000);
    comments = (v?.comments ?? []).slice(-5)
      .map((c: any) => `[${c.author?.login ?? '?'}] ${String(c.body ?? '').slice(0, 1000)}`).join('\n---\n');
  } catch { /* optional */ }
  const logText = pr.ci === 'failure' ? await failedLog(repo.fullName, pr) : '';
  return `Pull Request #${pr.number}: "${pr.title}" (${pr.url})
Branch: ${pr.branch} (${pr.kind === 'dependabot' ? 'Dependabot' : 'von Claude erstellt'}) → ${repo.defaultBranch}
CI: ${pr.ci}${pr.failedChecks.length ? ` – fehlgeschlagen: ${pr.failedChecks.map((c) => c.name).join(', ')}` : ''}
Mergebar: ${pr.mergeable}
Bisherige Claude-Reparaturversuche: ${pr.attempts}

PR-Beschreibung (gekürzt, enthält bei Dependabot meist Release-Notes/Changelog):
${body || '(leer)'}

Geänderte Dateien:
${stat.stdout.trim().slice(0, 3000) || '(keine)'}

Diff ohne Lockfiles (gekürzt):
\`\`\`diff
${diff.stdout.slice(0, 14_000) || '(nur Lockfile-Änderungen)'}
\`\`\`
${logText ? `\nAuszug aus dem CI-Log:\n\`\`\`\n${logText}\n\`\`\`\n` : ''}
${comments ? `\nLetzte Kommentare im PR:\n${comments}\n` : ''}`;
}

function alertContext(alerts: AlertInfo[]): string {
  return `Offene Dependabot-Sicherheitswarnungen für das Paket "${alerts[0].pkg}" (${alerts[0].ecosystem}), für die es keinen PR gibt:
${alerts.map((a) => `- ${a.ghsa} [${a.severity}] ${a.summary}
  Manifest: ${a.manifest} · Scope: ${a.scope} · verwundbar: ${a.vulnerableRange || '?'} · behoben ab: ${a.patched ?? 'KEINE Fix-Version'} · ${a.url}`).join('\n')}`;
}

const ASSESS_SCHEMA = {
  type: 'object',
  properties: {
    empfehlung: { type: 'string', enum: ['MERGEN', 'LOESEN', 'VERWERFEN', 'MANUELL'] },
    risiko: { type: 'string', enum: ['niedrig', 'mittel', 'hoch'] },
    kurzfassung: { type: 'string', description: 'Ein Satz: Was ist das Problem und was empfiehlst du?' },
    begruendung: { type: 'string', description: 'Begründung in 3–8 Sätzen mit den konkreten Befunden' },
    plan: { type: 'string', description: 'Bei LOESEN: konkrete Arbeitsschritte für den Reparatur-Agenten. Sonst leer.' },
    verwerfen_grund: { type: 'string', enum: [...DISMISS_REASONS], description: 'Nur bei VERWERFEN' },
  },
  required: ['empfehlung', 'risiko', 'kurzfassung', 'begruendung', 'plan'],
};

function buildAssessPrompt(repo: RepoInfo, reason: string, context: string, isPr: boolean): string {
  return `Du bist Gutachter für Abhängigkeits- und Sicherheitsupdates im Repository ${repo.fullName}.
Der Dependency-Wächter hat einen Fall zur manuellen Prüfung markiert. Grund:
"${reason}"

${context}

Untersuche das Repository (Arbeitskopie im aktuellen Verzeichnis${isPr ? ', der PR-Branch ist ausgecheckt' : ''}):
Wie und wo wird das Paket genutzt? Gibt es Breaking Changes zwischen alter und neuer Version (Changelog, ggf. im Web nachsehen)?
Hängt ein CI-Fehler wirklich mit dem Update zusammen? Ist die Abhängigkeit nur für Entwicklung/Build oder auch zur Laufzeit relevant?
Du darfst KEINE Dateien ändern und nichts installieren – nur lesen und analysieren.

Wähle genau eine Empfehlung:
${isPr
    ? `- MERGEN: Der PR kann so, wie er ist, gemergt werden (z. B. harmloses Update; CI-Fehler hat nachweislich nichts mit dem Update zu tun; keine CI, aber das Update ist unkritisch).
- LOESEN: Ein Reparatur-Agent (Claude Code mit Schreibrechten) soll das Problem beheben – Code an die neue Version anpassen,
  Merge-Konflikte lösen, Lockfile neu auflösen. Danach wird bei grüner CI automatisch gemergt. Schreibe in "plan" konkrete Schritte.`
    : `- LOESEN: Ein Reparatur-Agent (Claude Code mit Schreibrechten) soll die Lücke beheben – Version anheben, Elternpaket aktualisieren,
  overrides setzen, Paket ersetzen oder ungenutzte Abhängigkeit entfernen. Er erstellt einen PR, der bei grüner CI gemergt wird.
  Schreibe in "plan" konkrete Schritte.
- VERWERFEN: Die Warnung betrifft das Projekt praktisch nicht oder das Risiko ist tragbar (z. B. nur Dev-/Build-Abhängigkeit
  ohne Angriffsfläche, verwundbare Funktion wird nachweislich nicht genutzt). Der Alert wird bei GitHub mit Begründung geschlossen.
  Setze "verwerfen_grund" (tolerable_risk, not_used, inaccurate, no_bandwidth). Nur empfehlen, wenn du dir sicher bist.`}
- MANUELL: Ein Mensch muss entscheiden (z. B. große Migration, unklare Sicherheitslage, Architekturentscheidung).

Bewerte das Risiko der empfohlenen Aktion (niedrig/mittel/hoch). Antworte auf Deutsch, knapp und konkret.`;
}

function isAssessQueued(key: string): 'queued' | 'running' | null {
  if (runningAssess?.key === key) return 'running';
  return assessQueue.some((j) => j.key === key) ? 'queued' : null;
}

function enqueueAssess(key: string): boolean {
  if (isAssessQueued(key)) return true;
  const target = resolveKey(key);
  if (!target) return false;
  assessQueue.push({
    key,
    repo: target.repo.fullName,
    title: target.pr ? `PR #${target.pr.number} ${target.pr.title}` : `Alert ${target.alerts![0].pkg}`,
  });
  void processAssessQueue();
  return true;
}

async function executeAssess(job: AssessJob): Promise<void> {
  const target = resolveKey(job.key);
  if (!target) throw new Error('Der Fall ist nicht mehr offen – bitte neu scannen.');
  const { repo, pr, alerts } = target;
  const dir = await prepareWorktree(repo.fullName, repo.defaultBranch, path.join(config.workDir, '_bewertung'));
  if (pr) {
    const co = await git(['checkout', '-B', pr.branch, `origin/${pr.branch}`], dir);
    if (co.code !== 0) throw new Error(`Branch ${pr.branch} nicht gefunden: ${co.stderr.trim().slice(0, 200)}`);
  }
  const t = (state.track[job.key] ??= { attempts: 0 });
  const context = pr ? await prContext(repo, pr, dir) : alertContext(alerts!);
  const reason = t.manualText ?? 'manuelle Prüfung angefordert';
  const r = await claudeCall(buildAssessPrompt(repo, reason, context, !!pr), dir, [
    '--json-schema', JSON.stringify(ASSESS_SCHEMA),
    '--allowedTools', [
      'Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch',
      'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git status:*)', 'Bash(git grep:*)', 'Bash(ls:*)',
      'Bash(npm ls:*)', 'Bash(npm view:*)', 'Bash(npm explain:*)', 'Bash(pnpm why:*)', 'Bash(yarn why:*)',
      'Bash(pip show:*)', 'Bash(go mod why:*)', 'Bash(cargo tree:*)',
    ].join(','),
    '--disallowedTools', 'Edit,Write,MultiEdit,NotebookEdit,Bash(git push:*),Bash(git commit:*),Bash(gh:*)',
  ], Math.min(config.maxTurns, 40), Math.min(config.claudeTimeoutMin, 20));

  let o = r.structured;
  if (!o) {
    const m = r.text.match(/\{[\s\S]*"empfehlung"[\s\S]*\}/);
    try { o = m ? JSON.parse(m[0]) : null; } catch { o = null; }
  }
  const at = new Date().toISOString();
  if (!r.ok || !o?.empfehlung) {
    const err = (r.text || r.stderr).trim().split('\n').slice(-3).join(' ').slice(0, 300) || 'Keine verwertbare Antwort von Claude.';
    t.assessment = { at, error: err, sha: pr?.headSha };
    saveState();
    throw new Error(`KI-Bewertung fehlgeschlagen: ${err}`);
  }
  let verdict: Verdict = ['MERGEN', 'LOESEN', 'VERWERFEN', 'MANUELL'].includes(o.empfehlung) ? o.empfehlung : 'MANUELL';
  if (pr && verdict === 'VERWERFEN') verdict = 'MANUELL';
  if (!pr && verdict === 'MERGEN') verdict = 'LOESEN';
  t.assessment = {
    at,
    verdict,
    risk: ['niedrig', 'mittel', 'hoch'].includes(o.risiko) ? o.risiko : 'mittel',
    summary: String(o.kurzfassung ?? '').slice(0, 500),
    reasoning: String(o.begruendung ?? '').slice(0, 4000),
    plan: String(o.plan ?? '').slice(0, 4000),
    dismissReason: DISMISS_REASONS.includes(o.verwerfen_grund) ? o.verwerfen_grund : undefined,
    sha: pr?.headSha,
  };
  saveState();
  log('assess', repo.name, `KI-Bewertung „${job.title}“: ${VERDICT_LABEL[verdict]} (Risiko ${t.assessment.risk}) – ${t.assessment.summary}`,
    pr?.url ?? alerts?.[0]?.url);
}

const VERDICT_LABEL: Record<Verdict, string> = { MERGEN: 'Mergen', LOESEN: 'Lösen lassen', VERWERFEN: 'Alert verwerfen', MANUELL: 'Manuell entscheiden' };

async function processAssessQueue(): Promise<void> {
  if (runningAssess) return;
  const job = assessQueue.shift();
  if (!job) return;
  runningAssess = { ...job, startedAt: new Date().toISOString() };
  try {
    await executeAssess(job);
  } catch (e) {
    log('error', job.repo.split('/')[1], (e as Error).message);
  } finally {
    runningAssess = null;
    setTimeout(() => void processAssessQueue(), 1000);
  }
}

/** Führt eine Aktion zu einem Prüffall aus (per Klick aus der Oberfläche). */
async function act(key: string, action: string): Promise<{ ok: boolean; message?: string; error?: string }> {
  const target = resolveKey(key);
  if (!target) return { ok: false, error: 'Der Fall ist nicht mehr offen – bitte neu scannen.' };
  const { repo, pr, alerts } = target;
  const t = (state.track[key] ??= { attempts: 0 });
  const hint = t.assessment?.verdict === 'LOESEN' || action === 'fix' ? t.assessment?.plan : undefined;
  if (isQueued(key)) return { ok: false, error: 'Claude arbeitet bereits an diesem Fall.' };

  if (action === 'merge') {
    if (!pr) return { ok: false, error: 'Mergen geht nur bei Pull Requests.' };
    await clearManual(repo, key, pr);
    if (pr.mergeable === 'CONFLICTING') {
      t.approvedMerge = true;
      saveState();
      enqueue({ key, kind: 'pr', repo: repo.fullName, defaultBranch: repo.defaultBranch, title: pr.title, pr, forced: true, hint });
      log('info', repo.name, `PR #${pr.number}: Merge freigegeben – Claude löst zuerst die Konflikte`, pr.url);
      return { ok: true, message: 'Claude löst die Konflikte – danach wird bei grüner CI gemergt.' };
    }
    if (pr.ci === 'pending' || pr.mergeable !== 'MERGEABLE') {
      t.approvedMerge = true;
      saveState();
      log('info', repo.name, `PR #${pr.number}: Merge freigegeben – wird gemergt, sobald die CI durch ist`, pr.url);
      nextScanAt = Math.min(nextScanAt, Date.now() + 10 * 60_000);
      return { ok: true, message: 'Merge freigegeben – erfolgt, sobald die CI fertig und grün ist.' };
    }
    const err = await tryMerge(repo, pr);
    if (err) {
      await markManual(repo, key, `PR #${pr.number}: Merge fehlgeschlagen – ${err}`, pr.url, pr);
      return { ok: false, error: `Merge fehlgeschlagen: ${err}` };
    }
    delete state.track[key];
    saveState();
    return { ok: true, message: `PR #${pr.number} gemergt.` };
  }

  if (action === 'fix') {
    delete t.fixedClaimAt;
    await clearManual(repo, key, pr);
    if (pr) {
      t.approvedMerge = true;
      t.lastSha = undefined;
      saveState();
      enqueue({ key, kind: 'pr', repo: repo.fullName, defaultBranch: repo.defaultBranch, title: pr.title, pr, forced: true, hint });
      log('info', repo.name, `PR #${pr.number}: Reparatur durch Claude freigegeben${hint ? ' (mit Plan aus der KI-Bewertung)' : ''}`, pr.url);
      return { ok: true, message: 'Claude-Auftrag eingeplant – nach Erfolg wird bei grüner CI gemergt.' };
    }
    enqueue({ key, kind: 'alert', repo: repo.fullName, defaultBranch: repo.defaultBranch, title: `Sicherheitsupdate ${alerts![0].pkg}`, alerts, forced: true, hint });
    log('info', repo.name, `${alerts![0].pkg}: Behebung durch Claude freigegeben${hint ? ' (mit Plan aus der KI-Bewertung)' : ''}`, alerts![0].url);
    return { ok: true, message: 'Claude-Auftrag eingeplant – es entsteht ein PR, der bei grüner CI gemergt wird.' };
  }

  if (action === 'dismiss') {
    if (!alerts) return { ok: false, error: 'Verwerfen geht nur bei Sicherheits-Alerts.' };
    const reason = t.assessment?.dismissReason ?? 'tolerable_risk';
    const comment = `Dependency-Wächter (KI-Bewertung): ${t.assessment?.summary ?? 'manuell verworfen'}`.slice(0, 280);
    const errors: string[] = [];
    for (const a of alerts) {
      const r = await gh(['api', '-X', 'PATCH', `repos/${repo.fullName}/dependabot/alerts/${a.number}`,
        '-f', 'state=dismissed', '-f', `dismissed_reason=${reason}`, '-f', `dismissed_comment=${comment}`, '--silent']);
      if (r.code !== 0) errors.push(`#${a.number}: ${(r.stderr || r.stdout).trim().slice(0, 150)}`);
    }
    if (errors.length) return { ok: false, error: `Verwerfen fehlgeschlagen: ${errors.join('; ')}` };
    log('info', repo.name, `${alerts.length} Alert(s) für ${alerts[0].pkg} verworfen (${reason})`, alerts[0].url);
    delete state.track[key];
    saveState();
    void scanAll();
    return { ok: true, message: `${alerts.length} Alert(s) verworfen.` };
  }

  return { ok: false, error: `Unbekannte Aktion: ${action}` };
}

// ── Lokale Klone auf dem Server ────────────────────────────────────────

const localBusy = new Set<string>();

/** Sucht Git-Repos in den Suchordnern (2 Ebenen) und ordnet sie GitHub-Repos zu (Schlüssel: owner/repo klein). */
async function findLocalClones(): Promise<Map<string, string[]>> {
  const skip = new Set([path.resolve(config.workDir), path.resolve(DATA_DIR)]);
  const dirs: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (fs.existsSync(path.join(dir, '.git'))) { dirs.push(dir); return; }
    if (depth === 0) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (!skip.has(p)) walk(p, depth - 1);
    }
  };
  for (const root of config.localRoots.split(',').map((x) => x.trim()).filter(Boolean)) walk(path.resolve(root), 2);
  const map = new Map<string, string[]>();
  for (const dir of dirs) {
    const url = (await run('git', ['config', '--get', 'remote.origin.url'], { cwd: dir, timeoutMs: 10_000 })).stdout.trim();
    const m = url.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
    if (!m) continue;
    const key = `${m[1]}/${m[2]}`.toLowerCase();
    map.set(key, [...(map.get(key) ?? []), dir]);
  }
  return map;
}

async function checkClone(dir: string, defaultBranch: string): Promise<LocalClone> {
  const g = (args: string[], timeoutMs = 20_000) => run('git', args, { cwd: dir, timeoutMs });
  const c: LocalClone = { path: dir, branch: '', dirty: 0, behind: 0, ahead: 0, hasUpstream: false, defaultBehind: 0, checkedAt: new Date().toISOString() };
  const f = await g(['fetch', '-q', '--prune', 'origin'], 90_000);
  if (f.code !== 0) c.error = `fetch fehlgeschlagen: ${f.stderr.trim().split('\n').pop()?.slice(0, 160)}`;
  c.branch = (await g(['branch', '--show-current'])).stdout.trim();
  c.dirty = (await g(['status', '--porcelain', '--untracked-files=no'])).stdout.split('\n').filter(Boolean).length;
  if (c.branch) {
    c.hasUpstream = (await g(['rev-parse', '-q', '--verify', `refs/remotes/origin/${c.branch}`])).code === 0;
    if (c.hasUpstream) {
      const [a, b] = (await g(['rev-list', '--left-right', '--count', `HEAD...origin/${c.branch}`])).stdout.trim().split(/\s+/).map(Number);
      c.ahead = a || 0;
      c.behind = b || 0;
    }
  }
  if (c.branch !== defaultBranch) {
    c.defaultBehind = Number((await g(['rev-list', '--count', `HEAD..origin/${defaultBranch}`])).stdout.trim()) || 0;
  }
  return c;
}

/** Prüft alle lokalen Klone (oder nur die eines Repos) und hängt das Ergebnis an die Repo-Liste. */
async function checkLocalClones(onlyRepo?: string): Promise<void> {
  try {
    const found = await findLocalClones();
    for (const repo of repos) {
      if (onlyRepo && repo.fullName !== onlyRepo) continue;
      const dirs = found.get(repo.fullName.toLowerCase()) ?? [];
      const list: LocalClone[] = [];
      for (const dir of dirs) {
        if (localBusy.has(dir)) {
          const prev = repo.local?.find((l) => l.path === dir);
          if (prev) list.push(prev);
          continue;
        }
        localBusy.add(dir);
        try { list.push(await checkClone(dir, repo.defaultBranch)); } finally { localBusy.delete(dir); }
      }
      repo.local = list;
    }
  } catch (e) {
    console.error(`[dependency-waechter] Lokale Prüfung fehlgeschlagen: ${(e as Error).message}`);
  }
}

/** Fast-Forward eines lokalen Klons – nur ohne lokale Änderungen und ohne eigene Commits. */
async function pullLocal(dir: string): Promise<{ ok: boolean; message?: string; error?: string }> {
  const repo = repos.find((r) => r.local?.some((l) => l.path === dir));
  if (!repo) return { ok: false, error: 'Unbekannter Ordner – bitte neu prüfen.' };
  if (localBusy.has(dir)) return { ok: false, error: 'Der Ordner wird gerade geprüft – bitte gleich noch einmal.' };
  localBusy.add(dir);
  try {
    const c = await checkClone(dir, repo.defaultBranch);
    if (!c.branch) return { ok: false, error: 'Kein Branch ausgecheckt (detached HEAD).' };
    if (c.dirty) return { ok: false, error: `${c.dirty} lokal geänderte Datei(en) – bitte zuerst committen oder verwerfen.` };
    if (c.ahead) return { ok: false, error: `${c.ahead} lokale(r) Commit(s), die nicht auf GitHub sind – bitte selbst zusammenführen.` };
    if (!c.behind) return { ok: true, message: 'Bereits aktuell.' };
    const r = await run('git', ['merge', '--ff-only', `origin/${c.branch}`], { cwd: dir, timeoutMs: 60_000 });
    if (r.code !== 0) return { ok: false, error: `Nachziehen fehlgeschlagen: ${(r.stderr || r.stdout).trim().slice(0, 200)}` };
    log('info', repo.name, `Lokale Kopie ${dir} (${c.branch}) um ${c.behind} Commit(s) nachgezogen`);
    return { ok: true, message: `${c.behind} Commit(s) nachgezogen.` };
  } finally {
    localBusy.delete(dir);
    await checkLocalClones(repo.fullName);
  }
}

// ── Schneller PR-Abgleich zwischen den Scans ───────────────────────────

let quickSyncing = false;
let lastQuickSync = 0;
const QUICK_SYNC_MS = 3 * 60_000;

/** Entfernt PRs und Alerts, die inzwischen gemergt/geschlossen bzw. behoben wurden – ohne vollen Scan. */
async function quickSync(): Promise<number> {
  if (quickSyncing || scanning) return 0;
  quickSyncing = true;
  lastQuickSync = Date.now();
  let removed = 0;
  try {
    for (const repo of repos.filter((r) => r.prs.length)) {
      let open: Set<number>;
      try {
        const list = await ghJson<{ number: number }[]>(['pr', 'list', '-R', repo.fullName, '--state', 'open', '--limit', '200', '--json', 'number']);
        open = new Set((list ?? []).map((p) => p.number));
      } catch {
        continue; // im Zweifel nichts entfernen
      }
      for (const pr of repo.prs.filter((p) => !open.has(p.number))) {
        const key = `${repo.fullName}#${pr.number}`;
        if (isQueued(key)) continue;
        let st = '';
        try { st = (await ghJson<any>(['pr', 'view', String(pr.number), '-R', repo.fullName, '--json', 'state']))?.state ?? ''; } catch { /* unklar */ }
        if (st !== 'MERGED' && st !== 'CLOSED') continue; // nur bei eindeutigem Zustand entfernen
        if (st === 'MERGED') noteFixMerged(repo, pr);
        repo.prs = repo.prs.filter((p) => p.number !== pr.number);
        delete state.track[key];
        removed++;
        log(st === 'MERGED' ? 'merge' : 'info', repo.name,
          `PR #${pr.number} wurde außerhalb ${st === 'MERGED' ? 'gemergt' : 'geschlossen'}: ${pr.title}`, pr.url);
        if (st === 'MERGED' && config.localCheck) void checkLocalClones(repo.fullName);
      }
    }
    for (const repo of repos.filter((r) => r.alerts.length)) removed += await refreshAlerts(repo);
    saveState();
  } finally {
    quickSyncing = false;
  }
  return removed;
}

// ── Tägliche Zusammenfassung ───────────────────────────────────────────

function summaryText(): string {
  const all = repos.flatMap((r) => r.alerts);
  const by = (s: Severity) => all.filter((a) => a.severity === s).length;
  const prs = repos.flatMap((r) => r.prs);
  const since = Date.now() - 24 * 3_600_000;
  const recent = state.history.filter((h) => Date.parse(h.time) >= since);
  const manual = repos.flatMap((r) => r.prs.filter((p) => p.manual).map((p) => `• ${r.name} #${p.number}`));
  return [
    `${repos.length} Repos · Alerts: ${by('critical')} kritisch, ${by('high')} hoch, ${by('medium')} mittel, ${by('low')} niedrig`,
    `Offene PRs: ${prs.length} (✅ ${prs.filter((p) => p.ci === 'success').length} · ❌ ${prs.filter((p) => p.ci === 'failure').length} · ⏳ ${prs.filter((p) => p.ci === 'pending').length})`,
    `Letzte 24 h: ${recent.filter((h) => h.type === 'merge').length} gemergt, ${recent.filter((h) => h.type === 'claude-ok').length} von Claude repariert, ${recent.filter((h) => h.type === 'claude-fail').length} Fehlversuche`,
    manual.length ? `Braucht dich:\n${manual.slice(0, 8).join('\n')}` : 'Nichts Manuelles offen 👍',
    ...(() => {
      const behind = repos.flatMap((r) => (r.local ?? []).filter((l) => l.behind > 0).map((l) => `• ${l.path} (${l.behind} hinter)`));
      return behind.length ? [`Lokale Kopien veraltet:\n${behind.slice(0, 8).join('\n')}`] : [];
    })(),
  ].join('\n');
}

async function maybeDailySummary(): Promise<void> {
  if (!config.notifyDailySummary || !lastScanAt) return;
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  if (now.getHours() < config.dailySummaryHour || state.lastSummaryDate === today) return;
  state.lastSummaryDate = today;
  saveState();
  await pushover('🛡️ Dependency-Wächter: Tagesbericht', summaryText());
}

// ── HTTP-API für das Frontend ──────────────────────────────────────────

function publicConfig() {
  return {
    ...config,
    pushoverUser: config.pushoverUser ? '••••' + config.pushoverUser.slice(-4) : '',
    pushoverToken: config.pushoverToken ? '••••' + config.pushoverToken.slice(-4) : '',
    pushoverConfigured: !!(config.pushoverUser && config.pushoverToken),
  };
}

function statusPayload() {
  return {
    config: publicConfig(),
    tools,
    scanning,
    lastScanAt,
    lastScanError,
    nextScanAt: new Date(nextScanAt).toISOString(),
    running: runningJob,
    queue: queue.map((j) => ({ key: j.key, repo: j.repo, title: j.title, kind: j.kind })),
    assessRunning: runningAssess,
    waitingAlerts: Object.entries(state.track).filter(([k, t]) => k.includes(':alert:') && t.fixedClaimAt).map(([k, t]) => ({ key: k, since: t.fixedClaimAt })),
    assessQueue: assessQueue.map((j) => ({ key: j.key, repo: j.repo, title: j.title })),
    repos,
    history: state.history.slice(0, 100),
    manual: Object.entries(state.track)
      .filter(([key, t]) => {
        if (!t.manualNotified) return false;
        if (resolveKey(key)) return true;
        const repo = repos.find((r) => r.fullName === key.split(/[#:]/)[0]);
        return !repo || !!repo.error; // Repo nicht (sauber) gescannt → lieber anzeigen
      })
      .map(([key, t]) => {
        const target = resolveKey(key);
        return {
          key, repo: t.manualRepo ?? key.split(/[#:]/)[0], text: t.manualText ?? '', url: t.manualUrl ?? '', attempts: t.attempts,
          kind: target?.pr ? 'pr' : target?.alerts ? 'alert' : 'unknown',
          pr: target?.pr ? { number: target.pr.number, ci: target.pr.ci, mergeable: target.pr.mergeable, headSha: target.pr.headSha } : null,
          hasPatch: target?.alerts ? target.alerts.some((a) => a.patched) : null,
          assessment: t.assessment ?? null,
          assessing: isAssessQueued(key),
          busy: isQueued(key),
        };
      }),
    initialized: state.initialized,
    dataDir: DATA_DIR,
  };
}

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); }
    });
  });
}

const NUM_KEYS: (keyof Config)[] = ['scanIntervalMin', 'alertGraceHours', 'maxAttempts', 'maxTurns', 'claudeTimeoutMin', 'dailySummaryHour'];
const BOOL_KEYS: (keyof Config)[] = ['includeForks', 'autoMergeDependabot', 'autoMergeClaude', 'autoFixPRs', 'autoFixAlerts',
  'notifyNewAlert', 'notifyClaudeFixed', 'notifyManual', 'notifyDailySummary', 'localCheck', 'keepChats'];
const STR_KEYS: (keyof Config)[] = ['owner', 'claudeModel', 'claudeBin', 'ghBin', 'workDir', 'localRoots'];

function applyConfig(body: any): void {
  const c: any = { ...config };
  for (const k of NUM_KEYS) if (body[k] !== undefined && Number.isFinite(Number(body[k]))) c[k] = Number(body[k]);
  for (const k of BOOL_KEYS) if (body[k] !== undefined) c[k] = !!body[k];
  for (const k of STR_KEYS) {
    if (typeof body[k] !== 'string') continue;
    const v = body[k].trim();
    if (v !== '' || k === 'claudeModel') c[k] = v; // Modell darf leer sein (= Standard)
  }
  if (['squash', 'merge', 'rebase'].includes(body.mergeMethod)) c.mergeMethod = body.mergeMethod;
  // Secrets nur überschreiben, wenn wirklich neu eingegeben
  for (const k of ['pushoverUser', 'pushoverToken'] as const) {
    if (typeof body[k] === 'string' && body[k].trim() && !body[k].startsWith('••••')) c[k] = body[k].trim();
    if (body[k] === null) c[k] = '';
  }
  c.scanIntervalMin = Math.max(5, c.scanIntervalMin);
  c.maxAttempts = Math.max(0, Math.min(10, c.maxAttempts));
  c.dailySummaryHour = Math.max(0, Math.min(23, c.dailySummaryHour));
  const oldInterval = config.scanIntervalMin;
  config = c;
  saveConfig();
  if (oldInterval !== config.scanIntervalMin) nextScanAt = Date.now() + config.scanIntervalMin * 60_000;
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const send = (data: unknown) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(data)); };

  if (req.method === 'GET' && p === '/status') return send(statusPayload());

  if (req.method === 'POST' && p === '/scan') {
    if (!scanning) void scanAll();
    return send({ ok: true });
  }

  if (req.method === 'POST' && p === '/config') {
    applyConfig(await readBody(req));
    return send({ ok: true, config: publicConfig() });
  }

  if (req.method === 'POST' && p === '/test-pushover') {
    const err = await pushover('🛡️ Dependency-Wächter', `Test-Nachricht – Pushover funktioniert.\n\n${summaryText()}`);
    return send(err ? { ok: false, error: err } : { ok: true });
  }

  if (req.method === 'POST' && p === '/fix') {
    const body = await readBody(req);
    const repo = repos.find((r) => r.fullName === body.repo);
    if (!repo) return send({ ok: false, error: 'Repo nicht gefunden – bitte zuerst scannen.' });
    if (body.pr) {
      const pr = repo.prs.find((x) => x.number === Number(body.pr));
      if (!pr) return send({ ok: false, error: 'PR nicht gefunden.' });
      const key = `${repo.fullName}#${pr.number}`;
      enqueue({ key, kind: 'pr', repo: repo.fullName, defaultBranch: repo.defaultBranch, title: pr.title, pr, forced: true });
    } else if (body.pkg) {
      const alerts = repo.alerts.filter((a) => a.pkg === body.pkg);
      if (!alerts.length) return send({ ok: false, error: 'Alert nicht gefunden.' });
      const key = `${repo.fullName}:alert:${alerts[0].ecosystem}:${alerts[0].pkg}`;
      if (state.track[key]) delete state.track[key].fixedClaimAt;
      enqueue({ key, kind: 'alert', repo: repo.fullName, defaultBranch: repo.defaultBranch, title: `Sicherheitsupdate ${body.pkg}`, alerts, forced: true });
    }
    return send({ ok: true });
  }

  if (req.method === 'POST' && p === '/release') {
    // Manuelle Sperre aufheben, Versuche zurücksetzen
    const body = await readBody(req);
    const key = String(body.key ?? '');
    const repoName = key.split(/[#:]/)[0];
    const prNum = key.includes('#') ? key.split('#')[1] : null;
    delete state.track[key];
    saveState();
    if (prNum) await gh(['pr', 'edit', prNum, '-R', repoName, '--remove-label', MANUAL_LABEL]);
    log('info', repoName.split('/')[1] ?? repoName, `Automatik wieder freigegeben${prNum ? ` für PR #${prNum}` : ''}`);
    void scanAll();
    return send({ ok: true });
  }

  if (req.method === 'POST' && p === '/enable-dependabot') {
    const body = await readBody(req);
    const targets = body.repo ? repos.filter((r) => r.fullName === body.repo) : repos.filter((r) => !r.alertsEnabled || !r.securityFixesEnabled);
    const errors: string[] = [];
    for (const r of targets) {
      const a = await gh(['api', '-X', 'PUT', `repos/${r.fullName}/vulnerability-alerts`, '--silent']);
      const b = await gh(['api', '-X', 'PUT', `repos/${r.fullName}/automated-security-fixes`, '--silent']);
      if (a.code !== 0 || b.code !== 0) errors.push(`${r.name}: ${(a.stderr || b.stderr).trim().slice(0, 120)}`);
      else log('info', r.name, 'Dependabot-Alerts und Security-Updates aktiviert');
    }
    void scanAll();
    return send(errors.length ? { ok: false, error: errors.join('\n') } : { ok: true, count: targets.length });
  }

  if (req.method === 'POST' && p === '/cancel-queue') {
    queue.length = 0;
    assessQueue.length = 0;
    return send({ ok: true });
  }

  if (req.method === 'POST' && p === '/sync') {
    return send({ ok: true, removed: await quickSync() });
  }

  if (req.method === 'POST' && p === '/local-check') {
    await checkLocalClones();
    return send({ ok: true });
  }

  if (req.method === 'POST' && p === '/local-pull') {
    const body = await readBody(req);
    return send(await pullLocal(String(body.path ?? '')));
  }

  if (req.method === 'POST' && p === '/assess') {
    const body = await readBody(req);
    const keys = body.all
      ? Object.entries(state.track).filter(([k, t]) => t.manualNotified && (!t.assessment || t.assessment.error) && !isQueued(k)).map(([k]) => k)
      : [String(body.key ?? '')];
    const ok = keys.filter((k) => enqueueAssess(k));
    if (!body.all && !ok.length) return send({ ok: false, error: 'Der Fall ist nicht mehr offen – bitte neu scannen.' });
    return send({ ok: true, count: ok.length });
  }

  if (req.method === 'POST' && p === '/act') {
    const body = await readBody(req);
    return send(await act(String(body.key ?? ''), String(body.action ?? '')));
  }

  res.statusCode = 404;
  send({ error: 'Not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, error: (e as Error).message }));
  });
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  if (addr && typeof addr !== 'string') {
    console.log(JSON.stringify({ ready: true, port: addr.port }));
  }
});

// Taktgeber: jede Minute prüfen, ob ein Scan oder der Tagesbericht fällig ist
setInterval(() => {
  if (!scanning && Date.now() >= nextScanAt) void scanAll();
  else if (lastScanAt && Date.now() - lastQuickSync >= QUICK_SYNC_MS) void quickSync();
  void maybeDailySummary();
}, 30_000);
setTimeout(() => void scanAll(), 3_000);
setTimeout(() => {
  const n = cleanupOldChats();
  if (n) log('info', '-', `${n} abgeschlossene Claude-Chat(s) früherer Läufe gelöscht`);
}, 1_000);

process.on('SIGTERM', () => { server.close(); process.exit(0); });
