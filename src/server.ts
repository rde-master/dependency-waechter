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
}

interface HistoryEntry {
  time: string;
  type: 'merge' | 'claude-ok' | 'claude-fail' | 'manual' | 'alert' | 'info' | 'error';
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
    repos = result;
    lastScanAt = new Date().toISOString();
    await processScan();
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
    log('manual', repo.name, text, url);
    if (config.notifyManual && state.initialized) {
      await pushover(`⚠️ Manuelle Prüfung: ${repo.name}`, text, { url });
    }
  }
  saveState();
}

async function tryMerge(repo: RepoInfo, pr: PrInfo): Promise<void> {
  const r = await gh(['pr', 'merge', String(pr.number), '-R', repo.fullName, `--${config.mergeMethod}`,
    '--match-head-commit', pr.headSha, '--delete-branch']);
  if (r.code === 0) {
    log('merge', repo.name, `PR #${pr.number} gemergt: ${pr.title}`, pr.url);
    repo.prs = repo.prs.filter((p) => p.number !== pr.number);
  } else {
    log('error', repo.name, `Merge von PR #${pr.number} fehlgeschlagen: ${(r.stderr || r.stdout).trim().slice(0, 200)}`, pr.url);
  }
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

async function prepareWorktree(repo: string, defaultBranch: string): Promise<string> {
  fs.mkdirSync(config.workDir, { recursive: true });
  const dir = path.join(config.workDir, repo.replace('/', '__'));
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

function buildPrompt(job: Job, logText: string): string {
  if (job.kind === 'pr' && job.pr) {
    return `Du arbeitest im Repository ${job.repo} auf dem Branch "${job.pr.branch}".
Dieser Branch gehört zu einem automatischen Abhängigkeits-Update (PR #${job.pr.number}: "${job.pr.title}").
Die CI ist fehlgeschlagen. Fehlgeschlagene Checks: ${job.pr.failedChecks.map((c) => c.name).join(', ') || 'unbekannt'}.

Auszug aus dem CI-Log:
\`\`\`
${logText || '(kein Log verfügbar – führe Build und Tests selbst aus, um den Fehler zu finden)'}
\`\`\`

Aufgabe: Passe den Code so an, dass Build und Tests mit der aktualisierten Abhängigkeit wieder erfolgreich laufen.
Falls der Fehler nichts mit dem Update zu tun hat (z. B. instabiler Test, Infrastruktur), ändere nichts und erkläre das.
${RULES}`;
  }
  const a = job.alerts ?? [];
  const list = a.map((x) => `- ${x.ghsa} [${x.severity}] ${x.summary} | Manifest: ${x.manifest} | behoben ab: ${x.patched ?? 'unbekannt'}`).join('\n');
  return `Du arbeitest im Repository ${job.repo} auf einem neuen Branch auf Basis von "${job.defaultBranch}".
Für das Paket "${a[0]?.pkg}" (${a[0]?.ecosystem}) gibt es offene Sicherheitswarnungen, für die Dependabot keinen Pull Request erstellt hat
(häufig weil es eine indirekte/transitive Abhängigkeit ist):
${list}

Aufgabe: Aktualisiere die Abhängigkeiten so, dass keine verwundbare Version von "${a[0]?.pkg}" mehr verwendet wird
(z. B. direkte Abhängigkeit anheben, Elternpaket aktualisieren, Lockfile neu auflösen oder – nur wenn nötig – overrides/resolutions/constraints).
Prüfe am Ende, dass im Lockfile nur noch gepatchte Versionen aufgelöst werden.
${RULES}`;
}

async function runClaude(prompt: string, cwd: string): Promise<{ ok: boolean; summary: string; cost?: number }> {
  const args = [
    '-p', prompt,
    '--output-format', 'json',
    '--permission-mode', 'acceptEdits',
    '--allowedTools', 'Bash,Read,Edit,MultiEdit,Write,Glob,Grep,TodoWrite',
    '--disallowedTools', 'Bash(git push:*),Bash(git commit:*),Bash(gh:*)',
    '--max-turns', String(config.maxTurns),
  ];
  if (config.claudeModel) args.push('--model', config.claudeModel);
  const r = await run(config.claudeBin, args, { cwd, timeoutMs: config.claudeTimeoutMin * 60_000 });
  let text = '';
  let isError = r.code !== 0;
  let cost: number | undefined;
  try {
    const lines = r.stdout.trim().split('\n');
    const res = JSON.parse(lines[lines.length - 1]);
    text = String(res.result ?? '');
    isError = isError || !!res.is_error;
    cost = res.total_cost_usd;
  } catch {
    text = (r.stdout || r.stderr).trim();
  }
  const ok = !isError && /ERGEBNIS:\s*ERFOLG/i.test(text);
  const summary = text.replace(/ERGEBNIS:\s*\S+\s*$/i, '').trim().split('\n').slice(-8).join('\n').slice(0, 1500)
    || (r.stderr.trim().slice(-500) || 'Keine Ausgabe von Claude.');
  return { ok, summary, cost };
}

async function commitIfNeeded(dir: string, message: string): Promise<boolean> {
  const status = await git(['status', '--porcelain'], dir);
  if (!status.stdout.trim()) return false;
  await git(['add', '-A'], dir);
  const email = await git(['config', 'user.email'], dir);
  const identity = email.stdout.trim() ? [] : ['-c', 'user.name=Dependency-Wächter', '-c', 'user.email=dependency-waechter@localhost'];
  const r = await git([...identity, 'commit', '-m', message], dir);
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

  const logText = job.kind === 'pr' && job.pr ? await failedLog(job.repo, job.pr) : '';
  const result = await runClaude(buildPrompt(job, logText), dir);
  t.lastResult = result.ok ? 'erfolg' : 'fehlgeschlagen';

  if (!result.ok) {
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
    job.kind === 'pr'
      ? `fix(deps): Build/Tests nach Abhängigkeits-Update repariert\n\n${job.title}\nAutomatisch durch Claude Code (Dependency-Wächter)`
      : `fix(security): ${pkg} auf gepatchte Version aktualisiert\n\n${(job.alerts ?? []).map((a) => a.ghsa).join(', ')}\nAutomatisch durch Claude Code (Dependency-Wächter)`);
  const headSha = (await git(['rev-parse', 'HEAD'], dir)).stdout.trim();

  if (!committed && headSha === startSha) {
    if (job.kind === 'pr' && job.pr) {
      // Kein Code-Problem gefunden → fehlgeschlagene Jobs neu starten
      for (const id of new Set(job.pr.failedChecks.map((c) => c.url.match(/\/actions\/runs\/(\d+)/)?.[1]).filter(Boolean) as string[])) {
        await gh(['run', 'rerun', id, '-R', job.repo, '--failed']);
      }
      t.lastSha = undefined; // nach dem Rerun erneut bewerten
      log('info', repoName, `Claude fand keinen Code-Fehler in PR #${job.pr.number} – fehlgeschlagene CI-Jobs neu gestartet. ${result.summary.split('\n')[0]}`, job.pr.url);
    } else {
      log('info', repoName, `Claude: keine Änderung nötig für ${pkg}. ${result.summary.split('\n')[0]}`, job.alerts?.[0]?.url);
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

  let url = job.pr?.url ?? '';
  if (job.kind === 'pr' && job.pr) {
    await gh(['pr', 'comment', String(job.pr.number), '-R', job.repo, '--body',
      `🤖 **Dependency-Wächter / Claude Code** hat den Branch repariert (Versuch ${t.attempts}).\n\n${result.summary}\n\nDie CI läuft jetzt erneut; bei Erfolg wird automatisch gemergt.`]);
  } else {
    const body = `Automatisch erstellt durch **Dependency-Wächter / Claude Code**.\n\nBehebt:\n${(job.alerts ?? [])
      .map((a) => `- [${a.ghsa}](${a.url}) (${a.severity}): ${a.summary}`).join('\n')}\n\n**Claude:**\n${result.summary}`;
    const pr = await gh(['pr', 'create', '-R', job.repo, '--head', branch, '--base', job.defaultBranch,
      '--title', `fix(security): ${pkg} auf gepatchte Version aktualisieren`, '--body', body]);
    if (pr.code !== 0) throw new Error(`PR anlegen fehlgeschlagen: ${pr.stderr.trim().slice(0, 300)}`);
    url = pr.stdout.trim().split('\n').pop() ?? '';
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
    log('error', job.repo.split('/')[1], `Job „${job.title}“ abgebrochen: ${(e as Error).message}`);
  } finally {
    runningJob = null;
    setTimeout(() => void processQueue(), 1000);
  }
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
    repos,
    history: state.history.slice(0, 100),
    manual: Object.entries(state.track)
      .filter(([, t]) => t.manualNotified)
      .map(([key, t]) => ({ key, repo: t.manualRepo ?? key.split(/[#:]/)[0], text: t.manualText ?? '', url: t.manualUrl ?? '', attempts: t.attempts })),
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
  'notifyNewAlert', 'notifyClaudeFixed', 'notifyManual', 'notifyDailySummary'];
const STR_KEYS: (keyof Config)[] = ['owner', 'claudeModel', 'claudeBin', 'ghBin', 'workDir'];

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
    return send({ ok: true });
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
  void maybeDailySummary();
}, 30_000);
setTimeout(() => void scanAll(), 3_000);

process.on('SIGTERM', () => { server.close(); process.exit(0); });
