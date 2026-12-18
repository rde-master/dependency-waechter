/**
 * Dependency-Wächter – Frontend (Tab in CloudCLI UI).
 */
import type { PluginAPI } from './types.js';

type Sev = 'critical' | 'high' | 'medium' | 'low' | 'unknown';

interface Status {
  config: any;
  tools: { gh: boolean; ghUser: string; claude: boolean; claudeVersion: string; git: boolean; checkedAt: string };
  scanning: boolean;
  lastScanAt: string | null;
  lastScanError: string | null;
  nextScanAt: string;
  running: { key: string; repo: string; title: string; kind: string; startedAt: string } | null;
  queue: { key: string; repo: string; title: string; kind: string }[];
  assessRunning: { key: string; repo: string; title: string; startedAt: string } | null;
  assessQueue: { key: string; repo: string; title: string }[];
  waitingAlerts: { key: string; since: string }[];
  repos: any[];
  history: { time: string; type: string; repo: string; text: string; url?: string }[];
  manual: Manual[];
  initialized: boolean;
  dataDir: string;
}

type Verdict = 'MERGEN' | 'LOESEN' | 'VERWERFEN' | 'MANUELL';

interface Assessment {
  at: string; verdict?: Verdict; risk?: string; summary?: string; reasoning?: string; plan?: string;
  dismissReason?: string; sha?: string; error?: string;
}

interface Manual {
  key: string; repo: string; text: string; url: string; attempts: number;
  kind: 'pr' | 'alert' | 'unknown';
  pr: { number: number; ci: string; mergeable: string; headSha: string } | null;
  hasPatch: boolean | null;
  assessment: Assessment | null;
  assessing: 'queued' | 'running' | null;
  busy: boolean;
}

const VERDICT_LABEL: Record<Verdict, string> = { MERGEN: 'Mergen', LOESEN: 'Lösen lassen', VERWERFEN: 'Alert verwerfen', MANUELL: 'Manuell entscheiden' };
const VERDICT_ACTION: Partial<Record<Verdict, string>> = { MERGEN: 'merge', LOESEN: 'fix', VERWERFEN: 'dismiss' };
const DISMISS_LABEL: Record<string, string> = {
  tolerable_risk: 'Risiko tragbar', not_used: 'wird nicht genutzt', inaccurate: 'Fehlalarm', no_bandwidth: 'keine Kapazität',
};

const SEV_LABEL: Record<Sev, string> = { critical: 'Kritisch', high: 'Hoch', medium: 'Mittel', low: 'Niedrig', unknown: '?' };
const TYPE_ICON: Record<string, string> = {
  merge: '✅', 'claude-ok': '🤖', 'claude-fail': '⚠️', manual: '🛑', alert: '🚨', assess: '🔍', info: 'ℹ️', error: '❌',
};

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

function rel(iso: string | null | undefined): string {
  if (!iso) return '–';
  const d = (Date.parse(iso) - Date.now()) / 1000;
  const a = Math.abs(d);
  const v = a < 60 ? `${Math.round(a)} s` : a < 3600 ? `${Math.round(a / 60)} Min` : a < 86400 ? `${Math.round(a / 3600)} Std` : `${Math.round(a / 86400)} Tg`;
  return d < 0 ? `vor ${v}` : `in ${v}`;
}

const CSS = `
.dw{--bg:#fff;--sf:#f7f7f9;--bd:#e4e4ea;--tx:#1b1b22;--mu:#6b6b78;--ac:#4f46e5;
  --crit:#b42318;--high:#d9480f;--med:#b08800;--low:#4b5563;--ok:#15803d;--bad:#b42318;--pend:#a16207;
  font:13px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;color:var(--tx);background:var(--bg);height:100%;overflow:auto;box-sizing:border-box;padding:16px 20px}
.dw.dark{--bg:#0f1015;--sf:#171821;--bd:#262836;--tx:#e6e6ee;--mu:#9a9aab;--ac:#8b85ff;
  --crit:#f97066;--high:#fb923c;--med:#facc15;--low:#9ca3af;--ok:#4ade80;--bad:#f97066;--pend:#fbbf24}
.dw *{box-sizing:border-box}
.dw h1{font-size:18px;margin:0}.dw h2{font-size:14px;margin:20px 0 8px}
.dw a{color:var(--ac);text-decoration:none}.dw a:hover{text-decoration:underline}
.dw .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.dw .head{justify-content:space-between;margin-bottom:4px}
.dw .mu{color:var(--mu)}
.dw button{font:inherit;border:1px solid var(--bd);background:var(--sf);color:var(--tx);border-radius:6px;padding:4px 10px;cursor:pointer}
.dw button:hover{border-color:var(--ac)}.dw button.pri{background:var(--ac);border-color:var(--ac);color:#fff}
.dw button.sm{padding:1px 7px;font-size:12px}.dw button:disabled{opacity:.5;cursor:default}
.dw .tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;margin:14px 0}
.dw .tile{background:var(--sf);border:1px solid var(--bd);border-radius:8px;padding:10px 12px}
.dw .tile b{display:block;font-size:22px;font-variant-numeric:tabular-nums}.dw .tile span{color:var(--mu);font-size:12px}
.dw .warn{border:1px solid var(--bad);color:var(--bad);border-radius:8px;padding:8px 12px;margin:10px 0}
.dw .card{background:var(--sf);border:1px solid var(--bd);border-radius:8px;padding:8px 12px;margin:6px 0}
.dw table{width:100%;border-collapse:collapse}
.dw th{text-align:left;font-weight:600;color:var(--mu);font-size:12px;padding:6px 8px;border-bottom:1px solid var(--bd)}
.dw td{padding:7px 8px;border-bottom:1px solid var(--bd);vertical-align:top}
.dw tr.repo{cursor:pointer}.dw tr.repo:hover td{background:var(--sf)}
.dw .badge{display:inline-block;border-radius:10px;padding:0 7px;font-size:11px;font-weight:600;border:1px solid currentColor;margin-right:3px;white-space:nowrap}
.dw .critical{color:var(--crit)}.dw .high{color:var(--high)}.dw .medium{color:var(--med)}.dw .low,.dw .unknown{color:var(--low)}
.dw .success{color:var(--ok)}.dw .failure{color:var(--bad)}.dw .pending{color:var(--pend)}.dw .none{color:var(--mu)}
.dw .detail td{background:var(--sf)}
.dw .sub{margin:4px 0 10px}.dw .sub .item{display:flex;gap:8px;align-items:baseline;padding:3px 0;flex-wrap:wrap}
.dw .hist .item{display:flex;gap:8px;padding:4px 0;border-bottom:1px solid var(--bd)}
.dw .hist time{color:var(--mu);white-space:nowrap;font-size:12px;min-width:70px}
.dw .toast{position:sticky;top:0;z-index:2;background:var(--ac);color:#fff;border-radius:6px;padding:6px 12px;margin-bottom:8px}
.dw .toast.err{background:var(--bad)}
.dw .set{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:6px 28px}
.dw .set label{display:flex;justify-content:space-between;gap:10px;align-items:center;padding:4px 0}
.dw .set input[type=text],.dw .set input[type=password],.dw .set input[type=number],.dw .set select{font:inherit;width:170px;padding:3px 6px;border:1px solid var(--bd);border-radius:5px;background:var(--bg);color:var(--tx)}
.dw .set h3{grid-column:1/-1;font-size:13px;margin:12px 0 0;color:var(--mu)}
.dw .filter button.on{border-color:var(--ac);color:var(--ac)}
.dw .mcard .assess{margin:8px 0 2px 24px;padding-top:8px;border-top:1px dashed var(--bd)}
.dw .mcard .assess .row{margin:4px 0}
.dw .why{white-space:pre-line;margin:6px 0;padding:6px 10px;border-left:3px solid var(--bd)}
.dw .why b{display:block;margin-top:4px}
.dw .v-MERGEN{color:var(--ok)}.dw .v-LOESEN{color:var(--ac)}.dw .v-VERWERFEN{color:var(--med)}.dw .v-MANUELL{color:var(--bad)}
.dw .dw-tip{position:fixed;z-index:1000;display:none;max-width:340px;padding:8px 10px;border-radius:6px;font-size:12px;line-height:1.45;
  background:#1f2030;color:#f1f1f6;box-shadow:0 4px 16px rgba(0,0,0,.25);pointer-events:none;white-space:normal}
.dw.dark .dw-tip{background:#e9e9f1;color:#15151c}
.dw .r-niedrig{color:var(--ok)}.dw .r-mittel{color:var(--pend)}.dw .r-hoch{color:var(--bad)}
`;

let root: HTMLElement | null = null;
let api: PluginAPI;
let timer: ReturnType<typeof setInterval> | null = null;
let unsubCtx: (() => void) | null = null;
let last: Status | null = null;
const expanded = new Set<string>();
const openAssess = new Set<string>();
let showSettings = false;
let onlyProblems = false;
let toast: { text: string; err: boolean } | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

function flash(text: string, err = false) {
  toast = { text, err };
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast = null; render(); }, 5000);
  render();
}

async function call(method: string, path: string, body?: unknown): Promise<any> {
  try {
    const r: any = await api.rpc(method, path, body);
    if (r && r.ok === false) flash(r.error ?? 'Fehler', true);
    return r;
  } catch (e) {
    flash(`Backend nicht erreichbar: ${(e as Error).message}`, true);
    return null;
  }
}

async function refresh() {
  const s = await call('GET', '/status');
  if (s && s.repos) { last = s; render(); }
}

function sevBadges(alerts: any[]): string {
  const c: Record<string, number> = {};
  for (const a of alerts) c[a.severity] = (c[a.severity] ?? 0) + 1;
  return (['critical', 'high', 'medium', 'low'] as Sev[])
    .filter((s) => c[s]).map((s) => `<span class="badge ${s}">${c[s]} ${SEV_LABEL[s]}</span>`).join('') || '<span class="mu">–</span>';
}

function ciBadge(ci: string): string {
  const t: Record<string, string> = { success: '✓ grün', failure: '✗ rot', pending: '⏳ läuft', none: 'keine Checks' };
  return `<span class="badge ${ci}">${t[ci] ?? ci}</span>`;
}

function prBadges(prs: any[]): string {
  if (!prs.length) return '<span class="mu">–</span>';
  const n = (ci: string) => prs.filter((p) => p.ci === ci).length;
  return [['success', '✓'], ['failure', '✗'], ['pending', '⏳'], ['none', '?']]
    .filter(([c]) => n(c)).map(([c, i]) => `<span class="badge ${c}">${n(c)} ${i}</span>`).join('');
}

interface LocalClone {
  path: string; branch: string; dirty: number; behind: number; ahead: number;
  hasUpstream: boolean; defaultBehind: number; checkedAt: string; error?: string;
}

/** Zustand eines lokalen Klons: [CSS-Klasse, Kurztext, Langtext] */
function localState(l: LocalClone, defaultBranch: string): [string, string, string] {
  if (l.error) return ['failure', '⚠', l.error];
  if (!l.branch) return ['pending', 'detached', 'Kein Branch ausgecheckt (detached HEAD)'];
  const parts: string[] = [];
  if (l.behind) parts.push(`${l.behind} Commit(s) hinter GitHub`);
  if (l.ahead) parts.push(`${l.ahead} lokale(r) Commit(s) nicht auf GitHub`);
  if (l.dirty) parts.push(`${l.dirty} geänderte Datei(en)`);
  if (!l.hasUpstream) parts.push(`Branch „${l.branch}“ gibt es auf GitHub nicht`);
  if (l.branch !== defaultBranch && l.defaultBehind) parts.push(`${defaultBranch} hat ${l.defaultBehind} neue(n) Commit(s)`);
  if (l.behind && l.ahead) return ['failure', `↕ ${l.ahead}/${l.behind}`, parts.join(' · ')];
  if (l.behind) return ['pending', `↓ ${l.behind}`, parts.join(' · ')];
  if (l.ahead || l.dirty) return ['none', l.ahead ? `↑ ${l.ahead}` : '✎', parts.join(' · ')];
  if (l.branch !== defaultBranch) return ['none', `⎇ ${l.branch}`, parts.join(' · ') || `auf ${l.branch}, aktuell`];
  return ['success', '✓', 'aktuell'];
}

function localBadges(r: any): string {
  const list: LocalClone[] = r.local ?? [];
  if (!list.length) return '<span class="mu">–</span>';
  return list.map((l) => {
    const [cls, short, long] = localState(l, r.defaultBranch);
    return `<span class="badge ${cls}" title="${esc(`${l.path} (${l.branch || '?'}): ${long}`)}">${esc(short)}</span>`;
  }).join('');
}

function renderLocal(r: any): string {
  const list: LocalClone[] = r.local ?? [];
  if (!last?.config.localCheck) return '';
  if (!list.length) return '<b>Lokale Kopien</b><div class="mu">Keine lokale Kopie in den Suchordnern gefunden.</div>';
  return '<b>Lokale Kopien</b>' + list.map((l) => {
    const [cls, short, long] = localState(l, r.defaultBranch);
    const canPull = !l.error && l.branch && l.behind > 0 && !l.ahead && !l.dirty;
    return `<div class="item"><span class="badge ${cls}">${esc(short)}</span><code>${esc(l.path)}</code>
      <span class="mu">${esc(l.branch || '–')} · ${esc(long)} · geprüft ${rel(l.checkedAt)}</span>
      ${canPull ? `<button class="sm" data-a="local-pull" data-path="${esc(l.path)}">Nachziehen (fast-forward)</button>` : ''}</div>`;
  }).join('');
}

/** Merge-Knopf für eine PR-Zeile; Beschriftung je nach Zustand */
function mergeButton(key: string, p: any): string {
  const [label, confirmText] = p.mergeable === 'CONFLICTING'
    ? ['Konflikte lösen & mergen', `PR #${p.number} hat Konflikte. Claude löst sie, danach wird bei grüner CI gemergt. Fortfahren?`]
    : p.ci === 'failure'
    ? ['Trotzdem mergen', `Die CI von PR #${p.number} ist rot. Trotzdem jetzt mergen?`]
    : p.ci === 'pending' || p.mergeable !== 'MERGEABLE'
    ? ['Mergen, sobald CI grün', '']
    : ['Mergen', ''];
  return `<button class="sm ${confirmText ? '' : 'pri'}" data-a="act" data-act="merge" data-key="${esc(key)}"
    ${confirmText ? `data-confirm="${esc(confirmText)}"` : ''}>${esc(label)}</button>`;
}

function renderRepoDetail(r: any, s: Status): string {
  const busy = (key: string) => s.running?.key === key || s.queue.some((q) => q.key === key);
  const prs = r.prs.map((p: any) => {
    const key = `${r.fullName}#${p.number}`;
    return `<div class="item">${ciBadge(p.ci)}${p.kind === 'claude' ? '<span class="badge none">🤖 Claude</span>' : ''}
      <a href="${esc(p.url)}" target="_blank">#${p.number} ${esc(p.title)}</a>
      <span class="mu">${p.attempts ? `${p.attempts} Claude-Versuch(e)` : ''} ${p.mergeable === 'CONFLICTING' ? '· Konflikt' : ''}</span>
      ${p.manual ? `<span class="badge failure">manuell</span><button class="sm" data-a="release" data-key="${esc(key)}">Automatik freigeben</button>` : ''}
      ${busy(key) ? '<span class="badge pending">Claude arbeitet…</span>' : `${mergeButton(key, p)}
        <button class="sm" data-a="fix-pr" data-repo="${esc(r.fullName)}" data-pr="${p.number}">Claude reparieren lassen</button>`}
    </div>`;
  }).join('') || '<div class="mu">Keine offenen Update-PRs.</div>';

  const groups = new Map<string, any[]>();
  for (const a of r.alerts) groups.set(a.pkg, [...(groups.get(a.pkg) ?? []), a]);
  const alerts = [...groups.entries()].map(([pkg, list]) => {
    const key = `${r.fullName}:alert:${list[0].ecosystem}:${pkg}`;
    const waiting = s.waitingAlerts?.find((w) => w.key === key);
    return `<div class="item">${sevBadges(list)}<b>${esc(pkg)}</b><span class="mu">${esc(list[0].ecosystem)} · ${esc(list[0].manifest)}</span>
      ${list.map((a) => `<a href="${esc(a.url)}" target="_blank" title="${esc(a.summary)}">${esc(a.ghsa || '#' + a.number)}</a>`).join(' ')}
      <span class="mu">${list[0].patched ? `Fix: ${esc(list[0].patched)}` : 'kein Fix verfügbar'}</span>
      ${busy(key) ? '<span class="badge pending">Claude arbeitet…</span>'
        : waiting ? `<span class="badge success" title="Fix gemergt bzw. laut Claude bereits im Code – Dependabot hat den Alert noch nicht geschlossen">✓ behoben, wartet auf GitHub (${rel(waiting.since)})</span>`
        : list[0].patched ? `<button class="sm" data-a="fix-alert" data-repo="${esc(r.fullName)}" data-pkg="${esc(pkg)}">Claude beheben lassen</button>` : ''}
    </div>`;
  }).join('') || '<div class="mu">Keine offenen Alerts.</div>';

  const settingsWarn = r.alertsEnabled === false || r.securityFixesEnabled === false
    ? `<div class="item"><span class="badge failure">Dependabot ${r.alertsEnabled === false ? 'Alerts aus' : 'Security-Updates aus'}</span>
       <button class="sm" data-a="enable" data-repo="${esc(r.fullName)}">Aktivieren</button></div>` : '';

  return `<tr class="detail"><td colspan="${s.config.localCheck ? 6 : 5}"><div class="sub">
    ${r.error ? `<div class="item failure">${esc(r.error)}</div>` : ''}${settingsWarn}
    <b>Pull Requests</b>${prs}<b>Sicherheits-Alerts</b>${alerts}${renderLocal(r)}</div></td></tr>`;
}

/** Mögliche Aktionen eines Prüffalls: [Aktion, Beschriftung] */
function actionsFor(m: Manual): [string, string][] {
  if (m.kind === 'pr' && m.pr) {
    const merge = m.pr.mergeable === 'CONFLICTING' ? 'Konflikte lösen & mergen'
      : m.pr.ci === 'failure' ? 'Trotzdem mergen'
      : m.pr.ci === 'pending' || m.pr.mergeable !== 'MERGEABLE' ? 'Mergen, sobald CI grün' : 'Jetzt mergen';
    return [['merge', merge], ['fix', 'Claude lösen lassen']];
  }
  if (m.kind === 'alert') return [['fix', 'Claude beheben lassen'], ['dismiss', 'Alert verwerfen']];
  return [];
}

function renderAssessment(m: Manual): string {
  const a = m.assessment;
  if (m.busy) return '<div class="assess"><span class="badge pending">🤖 Claude arbeitet an diesem Fall…</span></div>';
  if (m.assessing) {
    return `<div class="assess"><span class="badge pending">🔍 ${m.assessing === 'running' ? 'KI bewertet gerade…' : 'Bewertung in Warteschlange'}</span></div>`;
  }
  if (!a) return '';
  if (a.error || !a.verdict) {
    return `<div class="assess row"><span class="badge failure">Bewertung fehlgeschlagen</span><span class="mu">${esc(a.error)}</span>
      <button class="sm" data-a="assess" data-key="${esc(m.key)}">Erneut bewerten</button></div>`;
  }
  const open = openAssess.has(m.key);
  const stale = m.pr && a.sha && a.sha !== m.pr.headSha;
  const recommended = VERDICT_ACTION[a.verdict];
  const acts = actionsFor(m);
  const primary = acts.find(([act]) => act === recommended);
  const others = acts.filter(([act]) => act !== recommended);
  const dismissNote = a.verdict === 'VERWERFEN' && a.dismissReason ? ` (${DISMISS_LABEL[a.dismissReason] ?? a.dismissReason})` : '';
  return `<div class="assess">
    <div class="row"><span class="badge v-${a.verdict}">Empfehlung: ${VERDICT_LABEL[a.verdict]}${esc(dismissNote)}</span>
      <span class="badge r-${esc(a.risk)}">Risiko ${esc(a.risk)}</span>
      <span style="flex:1">${esc(a.summary)}</span>
      <span class="mu" title="${esc(new Date(a.at).toLocaleString('de-DE'))}">🔍 ${rel(a.at)}</span>
      ${stale ? '<span class="badge pending" title="Der PR hat sich seit der Bewertung geändert">veraltet</span>' : ''}</div>
    ${open ? `<div class="why"><b>Begründung</b>${esc(a.reasoning)}${a.plan ? `<b>Plan für Claude</b>${esc(a.plan)}` : ''}</div>` : ''}
    <div class="row">
      ${primary ? `<button class="pri sm" data-a="act" data-act="${primary[0]}" data-key="${esc(m.key)}">✓ ${esc(primary[1])}</button>` : ''}
      ${others.map(([act, label]) => `<button class="sm" data-a="act" data-act="${act}" data-key="${esc(m.key)}"
          data-confirm="${esc(`Die KI empfiehlt „${VERDICT_LABEL[a.verdict!]}“. Trotzdem „${label}“ ausführen?`)}">${esc(label)}</button>`).join('')}
      <button class="sm" data-a="why" data-key="${esc(m.key)}">${open ? 'Details ▾' : 'Details ▸'}</button>
      <button class="sm" data-a="assess" data-key="${esc(m.key)}">Neu bewerten</button>
    </div></div>`;
}

function renderManualCard(m: Manual): string {
  const canAssess = !m.assessment && !m.assessing && !m.busy && m.kind !== 'unknown';
  return `<div class="card mcard"><div class="row"><span>🛑</span>
      <span style="flex:1;white-space:pre-line"><b>${esc(m.repo.split('/')[1] ?? m.repo)}</b> – ${esc(m.text)}</span>
      ${m.url ? `<a href="${esc(m.url)}" target="_blank">Öffnen</a>` : ''}
      ${canAssess ? `<button class="sm pri" data-a="assess" data-key="${esc(m.key)}">🔍 KI bewerten</button>` : ''}
      <button class="sm" data-a="release" data-key="${esc(m.key)}">Automatik freigeben</button></div>
    ${renderAssessment(m)}</div>`;
}

function renderMain(s: Status): string {
  const repos = s.repos;
  const alerts = repos.flatMap((r) => r.alerts);
  const prs = repos.flatMap((r) => r.prs);
  const cnt = (sev: Sev) => alerts.filter((a) => a.severity === sev).length;
  const disabled = repos.filter((r) => r.alertsEnabled === false || r.securityFixesEnabled === false);
  const warns: string[] = [];
  if (s.tools.checkedAt && !s.tools.gh) warns.push('gh-CLI fehlt oder ist nicht angemeldet. Auf dem Server als CloudCLI-Benutzer <code>gh auth login</code> ausführen.');
  if (s.tools.checkedAt && !s.tools.claude) warns.push(`Claude Code nicht gefunden (<code>${esc(s.config.claudeBin)}</code>). Pfad in den Einstellungen setzen.`);
  if (s.lastScanError) warns.push(`Letzter Scan fehlgeschlagen: ${esc(s.lastScanError)}`);
  if (!s.config.pushoverConfigured) warns.push('Pushover ist noch nicht eingerichtet – in den Einstellungen User-Key und App-Token eintragen.');

  const localOn = !!s.config.localCheck;
  const localStale = localOn ? repos.flatMap((r) => (r.local ?? []).filter((l: LocalClone) => l.behind > 0 || l.error)) : [];
  const visible = onlyProblems
    ? repos.filter((r) => r.alerts.length || r.prs.some((p: any) => p.ci !== 'success') || r.error || r.alertsEnabled === false || r.securityFixesEnabled === false
      || (localOn && (r.local ?? []).some((l: LocalClone) => l.behind > 0 || l.error)))
    : repos;

  const rows = visible.map((r) => {
    const open = expanded.has(r.fullName);
    const lastEv = s.history.find((h) => h.repo === r.name);
    const dep = r.alertsEnabled === false || r.securityFixesEnabled === false
      ? '<span class="badge failure">aus</span>' : r.alertsEnabled ? '<span class="badge success">aktiv</span>' : '<span class="mu">?</span>';
    return `<tr class="repo" data-a="toggle" data-repo="${esc(r.fullName)}">
      <td>${open ? '▾' : '▸'} <b>${esc(r.name)}</b> ${r.private ? '<span class="mu">🔒</span>' : ''} ${r.error ? '<span class="failure">⚠</span>' : ''}</td>
      <td>${dep}</td><td>${sevBadges(r.alerts)}</td><td>${prBadges(r.prs)}</td>${localOn ? `<td>${localBadges(r)}</td>` : ''}
      <td class="mu">${lastEv ? `${TYPE_ICON[lastEv.type] ?? ''} ${esc(lastEv.text.slice(0, 70))} · ${rel(lastEv.time)}` : '–'}</td></tr>
      ${open ? renderRepoDetail(r, s) : ''}`;
  }).join('');

  const manual = s.manual.map(renderManualCard).join('');
  const unassessed = s.manual.filter((m) => (!m.assessment || m.assessment.error) && !m.assessing && !m.busy && m.kind !== 'unknown').length;

  const waiting = s.queue.length + s.assessQueue.length;
  const work = [
    s.running ? `<div class="card row"><span class="badge pending">🤖 läuft seit ${rel(s.running.startedAt).replace('vor ', '')}</span><b>${esc(s.running.repo)}</b> ${esc(s.running.title)}</div>` : '',
    s.assessRunning ? `<div class="card row"><span class="badge pending">🔍 bewertet seit ${rel(s.assessRunning.startedAt).replace('vor ', '')}</span><b>${esc(s.assessRunning.repo)}</b> ${esc(s.assessRunning.title)}</div>` : '',
    waiting ? `<div class="row"><span class="mu">${s.queue.length} Reparatur(en) und ${s.assessQueue.length} Bewertung(en) in Warteschlange</span><button class="sm" data-a="cancel-queue">Warteschlangen leeren</button></div>` : '',
  ].join('');

  const hist = s.history.slice(0, 40).map((h) => `<div class="item"><time title="${esc(new Date(h.time).toLocaleString('de-DE'))}">${rel(h.time)}</time>
      <span>${TYPE_ICON[h.type] ?? ''}</span><span><b>${esc(h.repo)}</b> ${esc(h.text)} ${h.url ? `<a href="${esc(h.url)}" target="_blank">↗</a>` : ''}</span></div>`).join('')
    || '<div class="mu">Noch keine Ereignisse.</div>';

  return `
    ${toast ? `<div class="toast ${toast.err ? 'err' : ''}">${esc(toast.text)}</div>` : ''}
    <div class="row head"><h1>🛡️ Dependency-Wächter</h1>
      <div class="row">
        <span class="mu">${s.scanning ? '⏳ Scan läuft…' : `Scan ${rel(s.lastScanAt)} · nächster ${rel(s.nextScanAt)}`}</span>
        <button class="pri" data-a="scan" ${s.scanning ? 'disabled' : ''}>Jetzt prüfen</button>
        <button data-a="settings">${showSettings ? 'Einstellungen schließen' : 'Einstellungen'}</button>
      </div></div>
    <div class="mu">${esc(s.config.owner)} · ${repos.length} Repos · gh: ${s.tools.gh ? esc(s.tools.ghUser) : '✗'} · Claude: ${s.tools.claude ? esc(s.tools.claudeVersion) : '✗'}
      ${!s.initialized ? ' · <b>Erster Scan: Automatik startet danach</b>' : ''}</div>
    ${warns.map((w) => `<div class="warn">${w}</div>`).join('')}
    <div id="dw-settings-slot"></div>
    <div class="tiles">
      <div class="tile"><b class="critical">${cnt('critical')}</b><span>Kritisch</span></div>
      <div class="tile"><b class="high">${cnt('high')}</b><span>Hoch</span></div>
      <div class="tile"><b class="medium">${cnt('medium') + cnt('low')}</b><span>Mittel / Niedrig</span></div>
      <div class="tile"><b class="success">${prs.filter((p) => p.ci === 'success').length}</b><span>PRs grün</span></div>
      <div class="tile"><b class="failure">${prs.filter((p) => p.ci === 'failure').length}</b><span>PRs rot</span></div>
      <div class="tile"><b class="pending">${prs.filter((p) => p.ci === 'pending').length + (s.running ? 1 : 0) + s.queue.length + (s.assessRunning ? 1 : 0) + s.assessQueue.length}</b><span>In Arbeit</span></div>
      <div class="tile"><b>${s.manual.length}</b><span>Braucht dich</span></div>
      ${localOn ? `<div class="tile"><b class="${localStale.length ? 'pending' : 'success'}">${localStale.length}</b><span>Lokal veraltet</span></div>` : ''}
    </div>
    ${work}
    ${manual ? `<div class="row head"><h2>Braucht deine Prüfung</h2>
        ${unassessed ? `<button class="sm" data-a="assess-all">🔍 Alle bewerten (${unassessed})</button>` : ''}</div>${manual}` : ''}
    <div class="row head"><h2>Repositories</h2>
      <div class="row filter">
        ${disabled.length ? `<button class="sm" data-a="enable-all">Dependabot in ${disabled.length} Repo(s) aktivieren</button>` : ''}
        ${localOn ? '<button class="sm" data-a="local-check">Lokale Kopien prüfen</button>' : ''}
        <button class="sm ${!onlyProblems ? 'on' : ''}" data-a="filter" data-v="all">Alle</button>
        <button class="sm ${onlyProblems ? 'on' : ''}" data-a="filter" data-v="problems">Nur mit Handlungsbedarf</button>
      </div></div>
    <table><thead><tr><th>Repo</th><th>Dependabot</th><th>Alerts</th><th>Update-PRs</th>${localOn ? '<th title="Lokale Kopien auf dem Server im Vergleich zu GitHub">Lokal</th>' : ''}<th>Letztes Ereignis</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="${localOn ? 6 : 5}" class="mu">${s.lastScanAt ? 'Keine Repos.' : 'Noch kein Scan abgeschlossen…'}</td></tr>`}</tbody></table>
    <h2>Verlauf</h2><div class="hist">${hist}</div>`;
}

function renderSettings(c: any): string {
  const chk = (k: string, l: string) => `<label>${l}<input type="checkbox" name="${k}" ${c[k] ? 'checked' : ''}></label>`;
  const num = (k: string, l: string, min = 0) => `<label>${l}<input type="number" min="${min}" name="${k}" value="${esc(c[k])}"></label>`;
  const txt = (k: string, l: string, ph = '') => `<label>${l}<input type="text" name="${k}" value="${esc(c[k])}" placeholder="${esc(ph)}"></label>`;
  const pw = (k: string, l: string) => `<label>${l}<input type="password" name="${k}" value="" placeholder="${c[k] ? esc(c[k]) + ' (gesetzt)' : 'nicht gesetzt'}" autocomplete="off"></label>`;
  return `<div class="card"><form class="set" id="dw-form">
    <h3>GitHub</h3>
    ${txt('owner', 'Konto / Organisation')}${chk('includeForks', 'Forks einbeziehen')}
    ${num('scanIntervalMin', 'Scan-Intervall (Min)', 5)}
    <label>Merge-Methode<select name="mergeMethod">${['squash', 'merge', 'rebase'].map((m) => `<option ${c.mergeMethod === m ? 'selected' : ''}>${m}</option>`).join('')}</select></label>
    ${chk('autoMergeDependabot', 'Dependabot-PRs bei grüner CI mergen')}${chk('autoMergeClaude', 'Claude-PRs bei grüner CI mergen')}
    <h3>Claude Code</h3>
    ${chk('autoFixPRs', 'Rote Update-PRs reparieren')}${chk('autoFixAlerts', 'Alerts ohne PR beheben')}
    ${num('alertGraceHours', 'Alerts: Dependabot Vorlauf (Std)')}${num('maxAttempts', 'Max. Versuche pro PR/Alert')}
    ${num('maxTurns', 'Max. Turns pro Lauf', 5)}${num('claudeTimeoutMin', 'Timeout pro Lauf (Min)', 5)}
    ${txt('claudeModel', 'Modell', 'Standard')}${txt('claudeBin', 'Pfad zu claude')}${txt('ghBin', 'Pfad zu gh')}${txt('workDir', 'Arbeitsordner')}
    <h3>Lokale Kopien auf dem Server</h3>
    ${chk('localCheck', 'Mit GitHub vergleichen und anzeigen')}${txt('localRoots', 'Suchordner (Komma-getrennt)', '/root')}
    <h3>Pushover</h3>
    ${pw('pushoverUser', 'User-Key')}${pw('pushoverToken', 'App-Token')}
    ${chk('notifyNewAlert', 'Neuer kritischer/hoher Alert')}${chk('notifyClaudeFixed', 'Claude hat repariert')}
    ${chk('notifyManual', 'Manuelle Prüfung nötig')}${chk('notifyDailySummary', 'Tägliche Zusammenfassung')}
    ${num('dailySummaryHour', 'Tagesbericht um (Uhr)')}
    <div class="row" style="grid-column:1/-1;margin-top:8px">
      <button type="button" class="pri" data-a="save">Speichern</button>
      <button type="button" data-a="test-pushover">Pushover testen</button>
      <span class="mu">Daten: ${esc(last?.dataDir ?? '')}</span>
    </div></form></div>`;
}

function render() {
  if (!root || !last) {
    if (root) root.querySelector('.dw-main')!.innerHTML = '<div class="mu">Lade…</div>';
    return;
  }
  const main = root.querySelector('.dw-main') as HTMLElement;
  // Einstellungsformular beim Neuzeichnen erhalten (Eingaben nicht verlieren)
  const form = root.querySelector('#dw-form')?.closest('.card') as HTMLElement | null;
  const scroll = root.scrollTop;
  main.innerHTML = renderMain(last);
  const slot = main.querySelector('#dw-settings-slot') as HTMLElement;
  if (showSettings) {
    if (form) slot.replaceWith(form);
    else slot.innerHTML = renderSettings(last.config);
  }
  root.scrollTop = scroll;
}

function readForm(): Record<string, unknown> {
  const f = root!.querySelector('#dw-form') as HTMLFormElement;
  const out: Record<string, unknown> = {};
  f.querySelectorAll('input,select').forEach((el) => {
    const i = el as HTMLInputElement;
    if (i.type === 'checkbox') out[i.name] = i.checked;
    else if (i.type === 'password') { if (i.value.trim()) out[i.name] = i.value.trim(); }
    else out[i.name] = i.value;
  });
  return out;
}

// ── Erklärungen zu den Knöpfen (Pop-up beim Darüberfahren) ─────────────

const MERGE_TIPS: Record<string, string> = {
  'Mergen': 'Mergt den PR sofort auf GitHub (Merge-Methode aus den Einstellungen, der Branch wird danach gelöscht). '
    + 'Abgesichert: Hat sich der PR seit dem letzten Scan geändert, wird nicht gemergt.',
  'Jetzt mergen': 'Mergt den PR sofort auf GitHub (Merge-Methode aus den Einstellungen, der Branch wird danach gelöscht). '
    + 'Abgesichert: Hat sich der PR seit dem letzten Scan geändert, wird nicht gemergt.',
  'Mergen, sobald CI grün': 'Gibt den Merge frei, mergt aber noch nicht sofort: Sobald die CI grün ist (oder es keine CI gibt) '
    + 'und GitHub den PR als mergebar meldet, mergt der Wächter automatisch. Wird die CI rot, wird nicht gemergt.',
  'Trotzdem mergen': 'Mergt den PR jetzt, obwohl die CI rot ist – du übernimmst die Verantwortung. '
    + 'Branch-Regeln auf GitHub können den Merge trotzdem verhindern. Es kommt vorher eine Rückfrage.',
  'Konflikte lösen & mergen': 'Claude mergt den Standard-Branch in den PR-Branch, löst die Konflikte (Lockfiles werden neu aufgelöst), '
    + 'baut und testet lokal; der Wächter committet und pusht. Danach wird automatisch gemergt, sobald die CI grün ist. '
    + 'Es kommt vorher eine Rückfrage.',
};

const ASSESS_TIP = 'Claude untersucht diesen Fall nur lesend – Diff, Changelog, CI-Log und wie das Paket im Code genutzt wird – '
  + 'und empfiehlt „Mergen“, „Lösen lassen“, „Alert verwerfen“ oder „Manuell entscheiden“, mit Risiko und Begründung. '
  + 'Dabei wird nichts geändert, gemergt oder gepusht. Danach kannst du die Empfehlung mit einem Klick ausführen.';

const TIPS: Record<string, string> = {
  scan: 'Startet sofort einen vollständigen Scan aller Repos: Alerts, Update-PRs und CI-Status werden neu eingelesen, '
    + 'grüne PRs gemergt und nötige Claude-Aufträge eingeplant – genau wie der automatische Scan, nur jetzt. '
    + 'Beim allerersten Scan wird nur bestandsaufgenommen.',
  settings: 'Öffnet bzw. schließt die Einstellungen (GitHub-Konto, Automatik, Claude, Pushover, lokale Kopien). '
    + 'Änderungen gelten erst nach „Speichern“.',
  'assess-all': 'Lässt die KI alle offenen Prüffälle ohne (gültige) Bewertung nacheinander bewerten. '
    + 'Claude liest dabei nur – es wird nichts geändert, gemergt oder gepusht.',
  assess: ASSESS_TIP,
  release: 'Hebt die Sperre „manuelle Prüfung“ auf: Das Label am PR wird entfernt, Versuchszähler und KI-Bewertung werden zurückgesetzt '
    + 'und ein Scan startet. Danach behandelt der Wächter den Fall wieder automatisch (mergen bei grüner CI, Claude-Reparaturen).',
  why: 'Zeigt oder verbirgt die ausführliche Begründung der KI und den Plan, den Claude beim „Lösen lassen“ als Anleitung bekommt.',
  'fix-pr': 'Plant sofort einen Claude-Auftrag für diesen PR: Bei roter CI wird der Code an die neue Version angepasst, bei Konflikten '
    + 'werden diese gelöst, sonst wird lokal gebaut und getestet. Commit und Push übernimmt der Wächter. '
    + 'Gemergt wird danach nur nach den normalen Regeln (grüne CI + Automatik in den Einstellungen).',
  'fix-alert': 'Plant sofort einen Claude-Auftrag: Die Abhängigkeit wird auf eine gepatchte Version angehoben (ggf. über das Elternpaket '
    + 'oder overrides), das Lockfile neu aufgelöst, gebaut und getestet. Danach legt der Wächter einen PR an.',
  enable: 'Schaltet auf GitHub für dieses Repo die Dependabot-Sicherheitswarnungen und die automatischen Security-Update-PRs ein.',
  'enable-all': 'Schaltet auf GitHub in allen Repos, in denen es noch aus ist, die Dependabot-Sicherheitswarnungen und die '
    + 'automatischen Security-Update-PRs ein.',
  'local-check': 'Sucht die lokalen Klone deiner Repos auf dem Server, führt dort „git fetch“ aus und vergleicht sie mit GitHub '
    + '(hinter/voraus, geänderte Dateien, Branch). Es werden keine Dateien verändert.',
  'local-pull': 'Holt die neuen Commits von GitHub in diese lokale Kopie (git merge --ff-only). Geht nur ohne lokale Änderungen und '
    + 'ohne eigene Commits – dabei kann nichts verloren gehen.',
  'cancel-queue': 'Entfernt alle wartenden Claude-Reparaturen und KI-Bewertungen aus den Warteschlangen. '
    + 'Ein gerade laufender Auftrag wird nicht abgebrochen.',
  'filter:all': 'Zeigt alle Repos in der Liste.',
  'filter:problems': 'Zeigt nur Repos mit Handlungsbedarf: offene Alerts, nicht grüne PRs, Scan-Fehler, ausgeschaltetes Dependabot '
    + 'oder eine lokale Kopie, die hinter GitHub liegt.',
  save: 'Speichert die Einstellungen. Pushover-Schlüssel werden nur überschrieben, wenn du ein Feld neu ausfüllst.',
  'test-pushover': 'Speichert die Einstellungen und schickt eine Test-Nachricht mit der aktuellen Zusammenfassung an Pushover.',
  'act:fix:pr': 'Claude bekommt den Auftrag, diesen PR zu reparieren (CI-Fehler beheben, Konflikte lösen oder lokal bauen und testen) – '
    + 'mit dem Plan aus der KI-Bewertung als Anleitung. Die manuelle Sperre wird aufgehoben; nach Erfolg wird automatisch gemergt, '
    + 'sobald die CI grün ist.',
  'act:fix:alert': 'Claude bekommt den Auftrag, die Lücke zu beheben (Version anheben, Elternpaket aktualisieren, overrides setzen oder '
    + 'das Paket ersetzen/entfernen) – mit dem Plan aus der KI-Bewertung. Es entsteht ein PR, der bei grüner CI automatisch gemergt wird.',
  'act:dismiss': 'Schließt die Alerts dieses Pakets auf GitHub als „verworfen“ – mit dem Grund und der Kurzfassung aus der KI-Bewertung. '
    + 'Die Lücke bleibt im Code; nur sinnvoll, wenn sie das Projekt nachweislich nicht betrifft.',
};

function tipFor(el: HTMLElement): string {
  const d = el.dataset;
  if (d.tip) return d.tip;
  if (d.a === 'filter') return TIPS[`filter:${d.v}`] ?? '';
  if (d.a === 'act') {
    if (d.act === 'merge') return MERGE_TIPS[(el.textContent ?? '').replace('✓', '').trim()] ?? MERGE_TIPS['Mergen'];
    if (d.act === 'fix') return TIPS[(d.key ?? '').includes(':alert:') ? 'act:fix:alert' : 'act:fix:pr'];
    return TIPS[`act:${d.act}`] ?? '';
  }
  return TIPS[d.a ?? ''] ?? '';
}

let tipEl: HTMLElement | null = null;
let tipTimer: ReturnType<typeof setTimeout> | null = null;

function hideTip() {
  if (tipTimer) { clearTimeout(tipTimer); tipTimer = null; }
  if (tipEl) tipEl.style.display = 'none';
}

function showTip(btn: HTMLElement) {
  const text = tipFor(btn);
  if (!text || !tipEl) return hideTip();
  if (tipTimer) clearTimeout(tipTimer);
  tipTimer = setTimeout(() => {
    if (!tipEl || !btn.isConnected) return;
    tipEl.textContent = text;
    tipEl.style.display = 'block';
    const b = btn.getBoundingClientRect();
    const t = tipEl.getBoundingClientRect();
    const left = Math.max(8, Math.min(b.left + b.width / 2 - t.width / 2, window.innerWidth - t.width - 8));
    const below = b.bottom + 8 + t.height <= window.innerHeight;
    tipEl.style.left = `${left}px`;
    tipEl.style.top = `${below ? b.bottom + 8 : Math.max(8, b.top - t.height - 8)}px`;
  }, 350);
}

function onTipOver(ev: Event) {
  const btn = (ev.target as HTMLElement).closest?.('button') as HTMLElement | null;
  if (btn) showTip(btn); else hideTip();
}

async function onClick(ev: Event) {
  const el = (ev.target as HTMLElement).closest('[data-a]') as HTMLElement | null;
  if (!el) return;
  if ((ev.target as HTMLElement).closest('a')) return; // Links normal öffnen
  const a = el.dataset.a;
  const d = el.dataset;
  switch (a) {
    case 'toggle':
      expanded.has(d.repo!) ? expanded.delete(d.repo!) : expanded.add(d.repo!);
      render();
      break;
    case 'scan':
      await call('POST', '/scan');
      flash('Scan gestartet');
      setTimeout(refresh, 1500);
      break;
    case 'settings':
      showSettings = !showSettings;
      render();
      break;
    case 'save': {
      const r = await call('POST', '/config', readForm());
      if (r?.ok) { showSettings = false; flash('Einstellungen gespeichert'); await refresh(); }
      break;
    }
    case 'test-pushover': {
      const body = readForm();
      await call('POST', '/config', body);
      const r = await call('POST', '/test-pushover');
      if (r?.ok) flash('Test-Nachricht gesendet');
      break;
    }
    case 'fix-pr':
      if ((await call('POST', '/fix', { repo: d.repo, pr: Number(d.pr) }))?.ok) flash('Claude-Auftrag eingeplant');
      await refresh();
      break;
    case 'fix-alert':
      if ((await call('POST', '/fix', { repo: d.repo, pkg: d.pkg }))?.ok) flash('Claude-Auftrag eingeplant');
      await refresh();
      break;
    case 'release':
      if ((await call('POST', '/release', { key: d.key }))?.ok) flash('Automatik freigegeben');
      await refresh();
      break;
    case 'enable':
    case 'enable-all': {
      el.setAttribute('disabled', '');
      const r = await call('POST', '/enable-dependabot', a === 'enable' ? { repo: d.repo } : {});
      if (r?.ok) flash(`Dependabot aktiviert (${r.count} Repo(s))`);
      await refresh();
      break;
    }
    case 'assess': {
      el.setAttribute('disabled', '');
      if ((await call('POST', '/assess', { key: d.key }))?.ok) flash('KI-Bewertung eingeplant');
      await refresh();
      break;
    }
    case 'assess-all': {
      el.setAttribute('disabled', '');
      const r = await call('POST', '/assess', { all: true });
      if (r?.ok) flash(`${r.count} Bewertung(en) eingeplant`);
      await refresh();
      break;
    }
    case 'why':
      openAssess.has(d.key!) ? openAssess.delete(d.key!) : openAssess.add(d.key!);
      render();
      break;
    case 'act': {
      if (d.confirm && !window.confirm(d.confirm)) break;
      el.setAttribute('disabled', '');
      const r = await call('POST', '/act', { key: d.key, action: d.act });
      if (r?.ok) flash(r.message ?? 'Erledigt');
      await refresh();
      break;
    }
    case 'local-check':
      el.setAttribute('disabled', '');
      flash('Lokale Kopien werden geprüft…');
      if ((await call('POST', '/local-check'))?.ok) flash('Lokale Kopien geprüft');
      await refresh();
      break;
    case 'local-pull': {
      el.setAttribute('disabled', '');
      const r = await call('POST', '/local-pull', { path: d.path });
      if (r?.ok) flash(r.message ?? 'Nachgezogen');
      await refresh();
      break;
    }
    case 'cancel-queue':
      await call('POST', '/cancel-queue');
      await refresh();
      break;
    case 'filter':
      onlyProblems = d.v === 'problems';
      render();
      break;
  }
}

export function mount(container: HTMLElement, pluginApi: PluginAPI): void {
  api = pluginApi;
  container.innerHTML = `<div class="dw ${api.context.theme === 'dark' ? 'dark' : ''}"><style>${CSS}</style><div class="dw-main"></div><div class="dw-tip" role="tooltip"></div></div>`;
  root = container.querySelector('.dw') as HTMLElement;
  tipEl = root.querySelector('.dw-tip');
  root.addEventListener('click', (ev) => { hideTip(); void onClick(ev); });
  root.addEventListener('mouseover', onTipOver);
  root.addEventListener('focusin', onTipOver);
  root.addEventListener('mouseleave', hideTip);
  root.addEventListener('focusout', hideTip);
  root.addEventListener('scroll', hideTip, { passive: true });
  unsubCtx = api.onContextChange((ctx) => root?.classList.toggle('dark', ctx.theme === 'dark'));
  render();
  void refresh();
  // beim Öffnen sofort prüfen, ob PRs inzwischen außerhalb gemergt/geschlossen wurden
  void call('POST', '/sync').then((r) => { if (r?.removed) void refresh(); });
  timer = setInterval(refresh, 10_000);
}

export function unmount(container: HTMLElement): void {
  if (timer) clearInterval(timer);
  unsubCtx?.();
  hideTip();
  tipEl = null;
  root = null;
  last = null;
  container.innerHTML = '';
}
