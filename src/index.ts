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

/** KI-Symbol: nur auf Knöpfen, bei denen Claude tatsächlich arbeitet */
const AI_ICON = '<svg class="ai-ic" viewBox="0 0 16 16" role="img" aria-label="KI"><path d="M8 0l1.7 5.1L15 6.9l-5.3 1.8L8 14l-1.7-5.3L1 6.9l5.3-1.8z"/><path d="M13.5 10.5l.6 1.8 1.9.6-1.9.6-.6 1.9-.6-1.9-1.9-.6 1.9-.6z"/></svg>';
/** Beschriftung eines Knopfs; mit KI-Symbol, wenn Claude dabei arbeitet */
const btnLabel = (text: string, ai: boolean) => `${ai ? AI_ICON : ''}${esc(text)}`;
/** Animationsphase an die Uhr koppeln, damit das Neuzeichnen (alle 10 s) nicht ruckelt */
const phase = (periodMs: number) => `--ph:-${Date.now() % periodMs}ms`;
/** Animierte Sanduhr */
const HG = () => `<span class="hg" style="${phase(2400)}" aria-hidden="true">⏳</span>`;
/** Animiertes „Claude arbeitet“-Abzeichen */
const working = (text: string) =>
  `<span class="badge work">${AI_ICON.replace('class="ai-ic"', `class="ai-ic pulse" style="${phase(1400)}"`)}${esc(text)}<span class="dots"></span></span>`;
/** Was Claude gerade für ein Repo tut (läuft / wartet) */
function repoActivity(fullName: string, s: Status): { text: string; running: boolean } | null {
  if (s.running?.repo === fullName) return { text: `Claude repariert: ${s.running.title}`, running: true };
  if (s.assessRunning?.repo === fullName) return { text: `KI bewertet: ${s.assessRunning.title}`, running: true };
  const q = s.queue.filter((j) => j.repo === fullName).length + s.assessQueue.filter((j) => j.repo === fullName).length;
  return q ? { text: `${q} Auftrag/Aufträge in Warteschlange`, running: false } : null;
}

/** Arbeitet Claude bei dieser Aktion? (Lösen/Beheben, Konflikte lösen) */
const actUsesAi = (act: string, label: string) => act === 'fix' || (act === 'merge' && label.startsWith('Konflikte'));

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
.dw .warn{border:1px solid var(--bad);color:var(--bad);border-radius:8px;padding:8px 12px;margin:10px 0}
.dw .card{background:var(--sf);border:1px solid var(--bd);border-radius:8px;padding:8px 12px;margin:6px 0}
.dw .badge{display:inline-block;border-radius:10px;padding:0 7px;font-size:11px;font-weight:600;border:1px solid currentColor;margin-right:3px;white-space:nowrap}
.dw .critical{color:var(--crit)}.dw .high{color:var(--high)}.dw .medium{color:var(--med)}.dw .low,.dw .unknown{color:var(--low)}
.dw .success{color:var(--ok)}.dw .failure{color:var(--bad)}.dw .pending{color:var(--pend)}.dw .none{color:var(--mu)}
.dw .hist{padding:4px 12px}.dw .hist .item{display:flex;gap:8px;padding:5px 0;border-bottom:1px solid var(--bd)}.dw .hist .item:last-child{border-bottom:0}
.dw .hist time{color:var(--mu);white-space:nowrap;font-size:12px;min-width:70px}
.dw .toast{position:sticky;top:0;z-index:2;background:var(--ac);color:#fff;border-radius:6px;padding:6px 12px;margin-bottom:8px}
.dw .toast.err{background:var(--bad)}
.dw .set{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:6px 28px}
.dw .set label{display:flex;justify-content:space-between;gap:10px;align-items:center;padding:4px 0}
.dw .set input[type=text],.dw .set input[type=password],.dw .set input[type=number],.dw .set select{font:inherit;width:170px;padding:3px 6px;border:1px solid var(--bd);border-radius:5px;background:var(--bg);color:var(--tx)}
.dw .set h3{grid-column:1/-1;font-size:13px;margin:12px 0 0;color:var(--mu)}
.dw .filter button.on{border-color:var(--ac);color:var(--ac)}
.dw .why{white-space:pre-line;margin:6px 0;padding:6px 10px;border-left:3px solid var(--bd)}
.dw .why b{display:block;margin-top:4px}
.dw .v-MERGEN{color:var(--ok)}.dw .v-LOESEN{color:var(--ac)}.dw .v-VERWERFEN{color:var(--med)}.dw .v-MANUELL{color:var(--bad)}
.dw .dw-tip{position:fixed;z-index:1000;display:none;max-width:340px;padding:8px 10px;border-radius:6px;font-size:12px;line-height:1.45;
  background:#1f2030;color:#f1f1f6;box-shadow:0 4px 16px rgba(0,0,0,.25);pointer-events:none;white-space:normal}
.dw.dark .dw-tip{background:#e9e9f1;color:#15151c}
.dw .small{font-size:12px}
.dw .ai-ic{width:12px;height:12px;fill:currentColor;vertical-align:-2px;margin-right:5px;flex:none}
/* Animationen; --ph koppelt die Phase an die Uhr, damit das Neuzeichnen nicht ruckelt */
.dw .hg{display:inline-block;animation:dw-flip 2.4s ease-in-out infinite;animation-delay:var(--ph,0s)}
@keyframes dw-flip{0%,35%{transform:rotate(0)}50%,85%{transform:rotate(180deg)}100%{transform:rotate(360deg)}}
.dw .ai-ic.pulse{animation:dw-pulse 1.4s ease-in-out infinite;animation-delay:var(--ph,0s);transform-origin:center}
@keyframes dw-pulse{0%,100%{opacity:.55;transform:scale(.85)}50%{opacity:1;transform:scale(1.15)}}
.dw .badge.work{color:var(--ac);display:inline-flex;align-items:center}
.dw .dots::after{content:'';display:inline-block;width:1.1em;text-align:left;animation:dw-dots 1.2s steps(1) infinite}
@keyframes dw-dots{0%{content:''}25%{content:'.'}50%{content:'..'}75%{content:'...'}}
.dw .t.busy{position:relative;overflow:hidden;animation:dw-glow 1.6s ease-in-out infinite;animation-delay:var(--ph,0s)}
.dw .t.busy::before{content:'';position:absolute;left:0;right:0;top:0;height:3px;
  background:linear-gradient(90deg,transparent,var(--ac),transparent) no-repeat;background-size:35% 100%;
  animation:dw-bar 1.6s linear infinite;animation-delay:var(--ph,0s)}
@keyframes dw-bar{from{background-position:-50% 0}to{background-position:150% 0}}
@keyframes dw-glow{0%,100%{box-shadow:0 0 0 1px rgba(99,102,241,.25)}50%{box-shadow:0 0 0 3px rgba(99,102,241,.35)}}
.dw .activity{display:block}.dw .activity .badge{white-space:normal;text-align:left}
@media (prefers-reduced-motion:reduce){.dw .hg,.dw .ai-ic.pulse,.dw .dots::after,.dw .t.busy,.dw .t.busy::before{animation:none}}
.dw .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin:16px 0 6px}
.dw .kpi{background:var(--sf);border:1px solid var(--bd);border-radius:10px;padding:10px 14px;display:flex;flex-direction:column;gap:2px}
.dw .kpi b{font-size:24px;line-height:1.15;font-variant-numeric:tabular-nums}.dw .kpi span{color:var(--mu);font-size:12px}
.dw .sec{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin:26px 0 10px}.dw .sec h2{margin:0;font-size:15px}
.dw .count{color:var(--mu);font-weight:400;margin-left:4px}
.dw .grid{display:grid;gap:12px;align-items:start}
.dw .grid.m{grid-template-columns:repeat(auto-fill,minmax(320px,1fr))}
.dw .grid.r{grid-template-columns:repeat(auto-fill,minmax(250px,1fr))}
.dw .grid.w{grid-template-columns:repeat(auto-fill,minmax(280px,1fr))}
.dw .t{background:var(--sf);border:1px solid var(--bd);border-left:4px solid var(--bd);border-radius:10px;padding:12px 14px;
  display:flex;flex-direction:column;gap:8px;min-width:0}
.dw .t.mt{align-self:stretch}
.dw .t.tone-bad,.dw .t.tv-MANUELL{border-left-color:var(--bad)}.dw .t.tone-warn{border-left-color:var(--pend)}.dw .t.tone-ok,.dw .t.tv-MERGEN{border-left-color:var(--ok)}
.dw .t.tv-LOESEN{border-left-color:var(--ac)}.dw .t.tv-VERWERFEN{border-left-color:var(--med)}
.dw .t.open{grid-column:1/-1}
.dw .t-head{display:flex;justify-content:space-between;align-items:center;gap:8px;min-width:0}
.dw .t-title{font-weight:600;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dw .chip{font-size:11px;padding:1px 8px;border-radius:10px;background:var(--bg);border:1px solid var(--bd);color:var(--mu);white-space:nowrap}
.dw a.chip:hover{color:var(--ac);text-decoration:none;border-color:var(--ac)}
.dw .headline{font-weight:600}
.dw .subject{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.dw .clamp{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;white-space:pre-line}
.dw .actions{display:flex;gap:6px;flex-wrap:wrap;margin-top:auto;padding-top:2px}
.dw .ai{background:var(--bg);border:1px solid var(--bd);border-radius:8px;padding:8px 10px;display:flex;flex-direction:column;gap:6px}
.dw button.rsum{display:flex;flex-direction:column;gap:9px;width:100%;padding:0;border:0;border-radius:0;background:none;text-align:left;color:inherit}
.dw button.rsum:focus-visible{outline:2px solid var(--ac);outline-offset:4px;border-radius:4px}
.dw .kv{display:grid;grid-template-columns:78px 1fr;gap:5px 8px;font-size:12px;align-items:center}.dw .kv .k{color:var(--mu)}
.dw .t-foot{font-size:12px;color:var(--mu);border-top:1px solid var(--bd);padding-top:7px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dw .t-body{display:flex;flex-direction:column;gap:10px;border-top:1px solid var(--bd);padding-top:10px}
.dw .details{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:10px;align-items:start}
.dw .panel{background:var(--bg);border:1px solid var(--bd);border-radius:8px;padding:10px 12px}
.dw .panel h4{margin:0 0 4px;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--mu)}
.dw .entry{padding:8px 0;border-top:1px solid var(--bd);display:flex;flex-direction:column;gap:5px}.dw .panel h4+.entry{border-top:0}
.dw .pe{display:grid;grid-template-columns:230px 1fr;gap:14px;padding:12px 14px}
@media (max-width:760px){.dw .pe{grid-template-columns:1fr}}
.dw .pe-list{display:flex;flex-direction:column;gap:3px}
.dw .pe-list h4{margin:8px 0 2px;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--mu)}.dw .pe-list h4:first-child{margin-top:0}
.dw .pe-list button{text-align:left;display:flex;justify-content:space-between;gap:6px;align-items:center;background:var(--bg)}
.dw .pe-list button.on{border-color:var(--ac);color:var(--ac)}
.dw .pe-ed{display:flex;flex-direction:column;gap:8px;min-width:0}
.dw .pe-ed textarea{font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;width:100%;min-height:340px;resize:vertical;
  padding:8px 10px;border:1px solid var(--bd);border-radius:6px;background:var(--bg);color:var(--tx);tab-size:2}
.dw .pe-ed textarea:focus{outline:none;border-color:var(--ac)}
.dw .pe-vars{display:flex;flex-wrap:wrap;gap:5px;align-items:center}
.dw .pe-vars button{font:11px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;padding:1px 7px;border-radius:10px;background:var(--bg)}
.dw .pe-tail{white-space:pre-wrap;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--mu);
  background:var(--bg);border:1px dashed var(--bd);border-radius:6px;padding:6px 10px;margin:0}
.dw .pe-warn{color:var(--pend);font-size:12px}.dw .pe-warn:empty{display:none}
.dw .dot-c{color:var(--ac);font-size:11px;white-space:nowrap}.dw .dot-d{color:var(--pend);font-size:11px;white-space:nowrap}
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
let showPrompts = false;

interface PromptT {
  key: string; group: string; title: string; description: string; vars: { name: string; desc: string }[];
  default: string; text: string; custom: boolean; fixedTail: string;
}
let prompts: PromptT[] | null = null;
let promptKey = 'rules';
/** Ungespeicherte Änderungen je Vorlage (überleben das Wechseln zwischen Vorlagen) */
const promptDrafts: Record<string, string> = {};
let onlyProblems = false;
let histAll = false;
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
  const t: Record<string, string> = { success: '✓ grün', failure: '✗ rot', pending: `${HG()} läuft`, none: 'keine Checks' };
  return `<span class="badge ${ci}">${t[ci] ?? ci}</span>`;
}

function prBadges(prs: any[]): string {
  if (!prs.length) return '<span class="mu">–</span>';
  const n = (ci: string) => prs.filter((p) => p.ci === ci).length;
  return [['success', '✓'], ['failure', '✗'], ['pending', HG()], ['none', '?']]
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
  if (!list.length) return '<div class="mu">Keine lokale Kopie in den Suchordnern gefunden.</div>';
  return list.map((l) => {
    const [cls, short, long] = localState(l, r.defaultBranch);
    const canPull = !l.error && l.branch && l.behind > 0 && !l.ahead && !l.dirty;
    return `<div class="entry"><div class="row"><span class="badge ${cls}">${esc(short)}</span><code>${esc(l.path)}</code></div>
      <span class="mu small">${esc(l.branch || '–')} · ${esc(long)} · geprüft ${rel(l.checkedAt)}</span>
      ${canPull ? `<div class="actions"><button class="sm" data-a="local-pull" data-path="${esc(l.path)}">Nachziehen (fast-forward)</button></div>` : ''}</div>`;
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
    ${confirmText ? `data-confirm="${esc(confirmText)}"` : ''}>${btnLabel(label, actUsesAi('merge', label))}</button>`;
}

const REPO_TIP = 'Klappt diese Kachel auf bzw. zu: Pull Requests, Sicherheits-Alerts und lokale Kopien des Repos mit allen Knöpfen.';

/** Kurze Überschrift für einen Prüffall aus dem Grundtext */
function manualHeadline(text: string): string {
  if (/Merge-Konflikt/i.test(text)) return 'Merge-Konflikt';
  if (/keine CI-Checks/i.test(text)) return 'Keine CI – Merge nur nach Freigabe';
  if (/CI schlägt/i.test(text)) return 'CI rot trotz Claude-Versuchen';
  if (/ohne verfügbare Fix-Version/i.test(text)) return 'Noch keine Fix-Version';
  if (/Merge fehlgeschlagen|Merge ist fehlgeschlagen/i.test(text)) return 'Merge blockiert';
  if (/GitHub führt den Alert/i.test(text)) return 'Alert bleibt auf GitHub offen';
  if (/nicht beheben|nicht reparieren/i.test(text)) return 'Claude ist gescheitert';
  return 'Prüfung nötig';
}

/** Zustand einer Repo-Kachel: bad (rot), warn (gelb), ok (grün) */
function repoTone(r: any, s: Status): 'bad' | 'warn' | 'ok' {
  const sev = (x: string) => r.alerts.some((a: any) => a.severity === x);
  const manual = s.manual.some((m) => m.repo === r.fullName);
  if (r.error || sev('critical') || sev('high') || manual || r.prs.some((p: any) => p.ci === 'failure')) return 'bad';
  if (r.alerts.length || r.prs.length || r.alertsEnabled === false || r.securityFixesEnabled === false
    || (s.config.localCheck && (r.local ?? []).some((l: LocalClone) => l.behind > 0 || l.error))) return 'warn';
  return 'ok';
}

function repoScore(r: any, s: Status): number {
  const n = (x: string) => r.alerts.filter((a: any) => a.severity === x).length;
  return n('critical') * 1000 + n('high') * 100 + s.manual.filter((m) => m.repo === r.fullName).length * 80
    + r.prs.filter((p: any) => p.ci === 'failure').length * 50 + n('medium') * 5 + n('low') + r.prs.length;
}

function renderRepoDetail(r: any, s: Status): string {
  const busy = (key: string) => s.running?.key === key || s.queue.some((q) => q.key === key);
  const prs = r.prs.map((p: any) => {
    const key = `${r.fullName}#${p.number}`;
    return `<div class="entry">
      <div class="row">${ciBadge(p.ci)}${p.kind === 'claude' ? '<span class="chip">🤖 Claude</span>' : '<span class="chip">Dependabot</span>'}
        ${p.mergeable === 'CONFLICTING' ? '<span class="badge failure">Konflikt</span>' : ''}${p.manual ? '<span class="badge failure">manuell</span>' : ''}</div>
      <a href="${esc(p.url)}" target="_blank">#${p.number} ${esc(p.title)}</a>
      ${p.attempts ? `<span class="mu small">${p.attempts} Claude-Versuch(e)</span>` : ''}
      <div class="actions">${busy(key) ? working('Claude arbeitet') : `${mergeButton(key, p)}
        <button class="sm" data-a="fix-pr" data-repo="${esc(r.fullName)}" data-pr="${p.number}">${btnLabel('Claude reparieren lassen', true)}</button>
        ${p.manual ? `<button class="sm" data-a="release" data-key="${esc(key)}">Automatik freigeben</button>` : ''}`}</div>
    </div>`;
  }).join('') || '<div class="mu">✓ Keine offenen Update-PRs.</div>';

  const groups = new Map<string, any[]>();
  for (const a of r.alerts) groups.set(a.pkg, [...(groups.get(a.pkg) ?? []), a]);
  const alerts = [...groups.entries()].map(([pkg, list]) => {
    const key = `${r.fullName}:alert:${list[0].ecosystem}:${pkg}`;
    const waiting = s.waitingAlerts?.find((w) => w.key === key);
    return `<div class="entry">
      <div class="row"><b>${esc(pkg)}</b>${sevBadges(list)}</div>
      <span class="mu small">${esc(list[0].ecosystem)} · ${esc(list[0].manifest)} · ${list[0].patched ? `Fix: ${esc(list[0].patched)}` : 'kein Fix verfügbar'}</span>
      <span class="small">${list.map((a) => `<a href="${esc(a.url)}" target="_blank" title="${esc(a.summary)}">${esc(a.ghsa || '#' + a.number)}</a>`).join(' · ')}</span>
      <div class="actions">${busy(key) ? working('Claude arbeitet')
        : waiting ? `<span class="badge success" title="Fix gemergt bzw. laut Claude bereits im Code – Dependabot hat den Alert noch nicht geschlossen">✓ behoben, wartet auf GitHub (${rel(waiting.since)})</span>`
        : list[0].patched ? `<button class="sm" data-a="fix-alert" data-repo="${esc(r.fullName)}" data-pkg="${esc(pkg)}">${btnLabel('Claude beheben lassen', true)}</button>` : ''}</div>
    </div>`;
  }).join('') || '<div class="mu">✓ Keine offenen Alerts.</div>';

  const settingsWarn = r.alertsEnabled === false || r.securityFixesEnabled === false
    ? `<div class="row"><span class="badge failure">Dependabot ${r.alertsEnabled === false ? 'Alerts aus' : 'Security-Updates aus'}</span>
       <button class="sm" data-a="enable" data-repo="${esc(r.fullName)}">Aktivieren</button></div>` : '';

  return `<div class="t-body">
    ${r.error ? `<div class="warn">${esc(r.error)}</div>` : ''}${settingsWarn}
    <div class="details">
      <div class="panel"><h4>Pull Requests (${r.prs.length})</h4>${prs}</div>
      <div class="panel"><h4>Sicherheits-Alerts (${r.alerts.length})</h4>${alerts}</div>
      ${s.config.localCheck ? `<div class="panel"><h4>Lokale Kopien</h4>${renderLocal(r)}</div>` : ''}
    </div>
    <div class="row"><a href="${esc(r.url)}" target="_blank">Auf GitHub öffnen ↗</a></div>
  </div>`;
}

function renderRepoTile(r: any, s: Status): string {
  const open = expanded.has(r.fullName);
  const lastEv = s.history.find((h) => h.repo === r.name);
  const localOn = !!s.config.localCheck;
  const dep = r.alertsEnabled === false || r.securityFixesEnabled === false ? '<span class="badge failure">aus</span>'
    : r.alertsEnabled ? '<span class="badge success">aktiv</span>' : '<span class="mu">?</span>';
  const act = repoActivity(r.fullName, s);
  return `<div class="t tone-${repoTone(r, s)} ${open ? 'open' : ''} ${act?.running ? 'busy' : ''}" style="${phase(1600)}">
    <button class="rsum" data-a="toggle" data-repo="${esc(r.fullName)}" data-tip="${esc(REPO_TIP)}">
      <span class="t-head"><span class="t-title">${esc(r.name)} ${r.private ? '<span class="mu">🔒</span>' : ''} ${r.error ? '<span class="failure">⚠</span>' : ''}</span>
        <span class="mu">${open ? '▾' : '▸'}</span></span>
      <span class="kv">
        <span class="k">Alerts</span><span>${sevBadges(r.alerts)}</span>
        <span class="k">PRs</span><span>${prBadges(r.prs)}</span>
        ${localOn ? `<span class="k">Lokal</span><span>${localBadges(r)}</span>` : ''}
        <span class="k">Dependabot</span><span>${dep}</span>
      </span>
      ${act ? `<span class="activity">${act.running ? working(act.text) : `<span class="badge pending">${HG()} ${esc(act.text)}</span>`}</span>` : ''}
      <span class="t-foot">${lastEv ? `${TYPE_ICON[lastEv.type] ?? ''} ${esc(lastEv.text)} · ${rel(lastEv.time)}` : 'Noch keine Ereignisse'}</span>
    </button>
    ${open ? renderRepoDetail(r, s) : ''}
  </div>`;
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
  if (m.busy) return `<div class="ai">${working('Claude arbeitet an diesem Fall')}</div>`;
  if (m.assessing) {
    return `<div class="ai">${m.assessing === 'running' ? working('KI bewertet gerade') : `<span class="badge pending">${HG()} Bewertung in Warteschlange</span>`}</div>`;
  }
  if (!a) return '';
  if (a.error || !a.verdict) {
    return `<div class="ai"><div class="row"><span class="badge failure">Bewertung fehlgeschlagen</span></div>
      <span class="mu small clamp">${esc(a.error)}</span></div>`;
  }
  const open = openAssess.has(m.key);
  const stale = m.pr && a.sha && a.sha !== m.pr.headSha;
  const dismissNote = a.verdict === 'VERWERFEN' && a.dismissReason ? ` (${DISMISS_LABEL[a.dismissReason] ?? a.dismissReason})` : '';
  return `<div class="ai">
    <div class="row"><span class="badge v-${a.verdict}">Empfehlung: ${VERDICT_LABEL[a.verdict]}${esc(dismissNote)}</span>
      <span class="badge r-${esc(a.risk)}">Risiko ${esc(a.risk)}</span>
      ${stale ? '<span class="badge pending" title="Der PR hat sich seit der Bewertung geändert">veraltet</span>' : ''}
      <span class="mu small" title="${esc(new Date(a.at).toLocaleString('de-DE'))}">🔍 ${rel(a.at)}</span></div>
    <span class="${open ? '' : 'clamp'}">${esc(a.summary)}</span>
    ${open ? `<div class="why"><b>Begründung</b>${esc(a.reasoning)}${a.plan ? `<b>Plan für Claude</b>${esc(a.plan)}` : ''}</div>` : ''}
  </div>`;
}

function renderManualTile(m: Manual, s: Status): string {
  const a = m.assessment;
  const repoName = m.repo.split('/')[1] ?? m.repo;
  const repo = s.repos.find((r) => r.fullName === m.repo);
  const pr = m.pr ? repo?.prs.find((p: any) => p.number === m.pr!.number) : null;
  const pkg = m.kind === 'alert' ? m.key.split(':').slice(3).join(':') : '';
  const alerts = pkg ? (repo?.alerts ?? []).filter((x: any) => x.pkg === pkg) : [];
  const chip = m.kind === 'pr' && m.pr ? `PR #${m.pr.number}` : m.kind === 'alert' ? 'Alert' : 'Fall';
  const subject = pr ? `${ciBadge(pr.ci)} ${esc(pr.title)}` : pkg ? `<b>${esc(pkg)}</b> ${sevBadges(alerts)}` : '';
  const tone = a?.verdict ? `tv-${a.verdict}` : 'tone-bad';

  const valid = a?.verdict && !a.error && !m.busy && !m.assessing;
  const acts = actionsFor(m);
  const recommended = valid ? VERDICT_ACTION[a!.verdict!] : undefined;
  const primary = acts.find(([act]) => act === recommended);
  const others = valid ? acts.filter(([act]) => act !== recommended) : [];
  const canAssess = !m.busy && !m.assessing && m.kind !== 'unknown';
  const confirmOther = (label: string) => `Die KI empfiehlt „${VERDICT_LABEL[a!.verdict!]}“. Trotzdem „${label}“ ausführen?`;

  const tileBusy = m.busy || m.assessing === 'running';
  return `<div class="t mt ${tone} ${tileBusy ? 'busy' : ''}" style="${phase(1600)}">
    <div class="t-head"><span class="t-title">${esc(repoName)}</span>
      ${m.url ? `<a class="chip" href="${esc(m.url)}" target="_blank" title="Auf GitHub öffnen">${chip} ↗</a>` : `<span class="chip">${chip}</span>`}</div>
    <div class="headline">🛑 ${esc(manualHeadline(m.text))}</div>
    ${subject ? `<div class="subject">${subject}</div>` : ''}
    <div class="mu small clamp" title="${esc(m.text)}">${esc(m.text)}</div>
    ${renderAssessment(m)}
    <div class="actions">
      ${primary ? `<button class="pri sm" data-a="act" data-act="${primary[0]}" data-key="${esc(m.key)}">${btnLabel(`✓ ${primary[1]}`, actUsesAi(primary[0], primary[1]))}</button>` : ''}
      ${others.map(([act, label]) => `<button class="sm" data-a="act" data-act="${act}" data-key="${esc(m.key)}"
          data-confirm="${esc(confirmOther(label))}">${btnLabel(label, actUsesAi(act, label))}</button>`).join('')}
      ${valid ? `<button class="sm" data-a="why" data-key="${esc(m.key)}">${openAssess.has(m.key) ? 'Details ▾' : 'Details ▸'}</button>` : ''}
      ${canAssess ? `<button class="sm ${a ? '' : 'pri'}" data-a="assess" data-key="${esc(m.key)}">${btnLabel(a ? (a.error ? 'Erneut bewerten' : 'Neu bewerten') : 'KI bewerten', true)}</button>` : ''}
      <button class="sm" data-a="release" data-key="${esc(m.key)}">Automatik freigeben</button>
    </div>
  </div>`;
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
  const inWork = (s.running ? 1 : 0) + s.queue.length + (s.assessRunning ? 1 : 0) + s.assessQueue.length;
  const visible = (onlyProblems ? repos.filter((r) => repoTone(r, s) !== 'ok') : [...repos])
    .sort((a, b) => repoScore(b, s) - repoScore(a, s) || a.name.localeCompare(b.name));

  const kpi = (value: number, label: string, cls: string, hot = value > 0) =>
    `<div class="kpi ${hot ? 'hot' : ''}"><b class="${hot ? cls : 'mu'}">${value}</b><span>${label}</span></div>`;

  const manual = s.manual.map((m) => renderManualTile(m, s)).join('');
  const unassessed = s.manual.filter((m) => (!m.assessment || m.assessment.error) && !m.assessing && !m.busy && m.kind !== 'unknown').length;

  const work = [
    s.running ? `<div class="t tone-warn busy" style="${phase(1600)}"><div class="t-head"><span class="t-title">${working('Claude repariert')}</span><span class="chip">seit ${rel(s.running.startedAt).replace('vor ', '')}</span></div>
      <div><b>${esc(s.running.repo.split('/')[1])}</b> · ${esc(s.running.title)}</div></div>` : '',
    s.assessRunning ? `<div class="t tone-warn busy" style="${phase(1600)}"><div class="t-head"><span class="t-title">${working('KI bewertet')}</span><span class="chip">seit ${rel(s.assessRunning.startedAt).replace('vor ', '')}</span></div>
      <div><b>${esc(s.assessRunning.repo.split('/')[1])}</b> · ${esc(s.assessRunning.title)}</div></div>` : '',
    s.queue.length + s.assessQueue.length ? `<div class="t"><div class="t-head"><span class="t-title">${HG()} Warteschlange</span></div>
      <div>${s.queue.length} Reparatur(en) · ${s.assessQueue.length} Bewertung(en)</div>
      <div class="actions"><button class="sm" data-a="cancel-queue">Warteschlangen leeren</button></div></div>` : '',
  ].join('');

  const histItems = s.history.slice(0, histAll ? 100 : 12);
  const hist = histItems.map((h) => `<div class="item"><time title="${esc(new Date(h.time).toLocaleString('de-DE'))}">${rel(h.time)}</time>
      <span>${TYPE_ICON[h.type] ?? ''}</span><span><b>${esc(h.repo)}</b> ${esc(h.text)} ${h.url ? `<a href="${esc(h.url)}" target="_blank">↗</a>` : ''}</span></div>`).join('')
    || '<div class="mu">Noch keine Ereignisse.</div>';

  return `
    ${toast ? `<div class="toast ${toast.err ? 'err' : ''}">${esc(toast.text)}</div>` : ''}
    <div class="row head"><div><h1>🛡️ Dependency-Wächter</h1>
        <div class="mu small">${esc(s.config.owner)} · ${repos.length} Repos · gh ${s.tools.gh ? '✓' : '✗'} · Claude ${s.tools.claude ? '✓' : '✗'}
        ${!s.initialized ? ' · <b>Erster Scan: Automatik startet danach</b>' : ''}</div></div>
      <div class="row">
        <span class="mu small">${s.scanning ? `${HG()} Scan läuft…` : `Scan ${rel(s.lastScanAt)} · nächster ${rel(s.nextScanAt)}`}</span>
        <button class="pri" data-a="scan" ${s.scanning ? 'disabled' : ''}>Jetzt prüfen</button>
        <button data-a="prompts">${showPrompts ? 'Prompts schließen' : 'Prompts'}</button>
        <button data-a="settings">${showSettings ? 'Einstellungen schließen' : 'Einstellungen'}</button>
      </div></div>
    ${warns.map((w) => `<div class="warn">${w}</div>`).join('')}
    <div id="dw-settings-slot"></div>
    <div id="dw-prompts-slot"></div>
    <div class="kpis">
      ${kpi(cnt('critical'), 'Kritisch', 'critical')}
      ${kpi(cnt('high'), 'Hoch', 'high')}
      ${kpi(cnt('medium') + cnt('low'), 'Mittel / Niedrig', 'medium')}
      ${kpi(prs.length, `Offene PRs${prs.length ? ` · ${prs.filter((p) => p.ci === 'failure').length} rot` : ''}`, 'pending')}
      ${kpi(s.manual.length, 'Braucht dich', 'failure')}
      ${kpi(inWork, inWork ? `${HG()} In Arbeit` : 'In Arbeit', 'pending')}
      ${localOn ? kpi(localStale.length, 'Lokal veraltet', 'pending') : ''}
    </div>
    ${work ? `<div class="sec"><h2>Läuft gerade</h2></div><div class="grid w">${work}</div>` : ''}
    ${manual ? `<div class="sec"><h2>Braucht deine Prüfung <span class="count">${s.manual.length}</span></h2>
        ${unassessed ? `<button class="sm" data-a="assess-all">${btnLabel(`Alle bewerten (${unassessed})`, true)}</button>` : ''}</div>
      <div class="grid m">${manual}</div>` : ''}
    <div class="sec"><h2>Repositories <span class="count">${visible.length}${onlyProblems ? ` von ${repos.length}` : ''}</span></h2>
      <div class="row filter">
        ${disabled.length ? `<button class="sm" data-a="enable-all">Dependabot in ${disabled.length} Repo(s) aktivieren</button>` : ''}
        ${localOn ? '<button class="sm" data-a="local-check">Lokale Kopien prüfen</button>' : ''}
        <button class="sm ${!onlyProblems ? 'on' : ''}" data-a="filter" data-v="all">Alle</button>
        <button class="sm ${onlyProblems ? 'on' : ''}" data-a="filter" data-v="problems">Nur mit Handlungsbedarf</button>
      </div></div>
    <div class="grid r">${visible.map((r) => renderRepoTile(r, s)).join('')
      || `<div class="mu">${s.lastScanAt ? (onlyProblems ? '✓ Kein Repo mit Handlungsbedarf.' : 'Keine Repos.') : 'Noch kein Scan abgeschlossen…'}</div>`}</div>
    <div class="sec"><h2>Verlauf</h2>
      ${s.history.length > 12 ? `<button class="sm" data-a="hist-more">${histAll ? 'Weniger anzeigen' : 'Mehr anzeigen'}</button>` : ''}</div>
    <div class="card hist">${hist}</div>`;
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
    ${chk('keepChats', 'Chats der Läufe behalten (erscheinen als Projekte „rde-master__…“)')}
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

// ── Prompt-Editor ──────────────────────────────────────────────────────

/** {{rules}} gibt es nur in Reparatur-Vorlagen (Bewertungen arbeiten nur lesend) */
const withRules = (p: PromptT) => p.group === 'Reparatur' && p.key !== 'rules';

function promptVarNames(p: PromptT): Set<string> {
  return new Set([...p.vars.map((v) => v.name), ...(withRules(p) ? ['rules'] : [])]);
}

function unknownVars(p: PromptT, text: string): string[] {
  const known = promptVarNames(p);
  return [...new Set([...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]))].filter((n) => !known.has(n));
}

function promptWarn(p: PromptT, text: string): string {
  const u = unknownVars(p, text);
  return u.length ? `Unbekannte Platzhalter bleiben unverändert im Text: ${u.map((n) => `{{${n}}}`).join(', ')}` : '';
}

function renderPromptsInner(): string {
  if (!prompts) return '<div class="mu">Lade Vorlagen…</div>';
  const p = prompts.find((x) => x.key === promptKey) ?? prompts[0];
  const text = promptDrafts[p.key] ?? p.text;
  const dirty = p.key in promptDrafts;
  const groups = [...new Set(prompts.map((x) => x.group))];
  const list = groups.map((g) => `<h4>${esc(g)}</h4>${prompts!.filter((x) => x.group === g).map((x) => `
      <button class="sm ${x.key === p.key ? 'on' : ''}" data-a="prompt-pick" data-key="${esc(x.key)}" data-tip="${esc(x.description)}">
        <span>${esc(x.title)}</span>${x.key in promptDrafts ? '<span class="dot-d">● ungespeichert</span>' : x.custom ? '<span class="dot-c">angepasst</span>' : ''}</button>`).join('')}`).join('');
  const vars = [...p.vars, ...(withRules(p) ? [{ name: 'rules', desc: 'Die Vorlage „Gemeinsame Regeln“' }] : [])]
    .filter((v, i, a) => a.findIndex((w) => w.name === v.name) === i);
  return `<div class="pe-list">${list}</div>
    <div class="pe-ed">
      <div class="t-head"><div><div class="headline">${esc(p.title)} ${p.custom ? '<span class="chip">angepasst</span>' : '<span class="chip">Standard</span>'}</div>
        <div class="mu small">${esc(p.description)}</div></div></div>
      ${vars.length ? `<div class="pe-vars"><span class="mu small">Platzhalter einfügen:</span>${vars.map((v) =>
        `<button type="button" data-a="pvar" data-v="${esc(v.name)}" data-tip="${esc(v.desc)}">{{${esc(v.name)}}}</button>`).join('')}</div>` : ''}
      <textarea id="dw-ptext" spellcheck="false" data-key="${esc(p.key)}">${esc(text)}</textarea>
      <div class="pe-warn" id="dw-pwarn">${esc(promptWarn(p, text))}</div>
      ${p.fixedTail ? `<div><div class="mu small">Wird immer angehängt (nicht bearbeitbar – der Wächter braucht das zum Auswerten):</div>
        <pre class="pe-tail">${esc(p.fixedTail)}</pre></div>` : ''}
      ${p.group === 'Bewertung' ? '<div class="mu small">Die Antwortform (Empfehlung, Risiko, Begründung, Plan) gibt der Wächter fest vor; erlaubte Empfehlungen werden im Code geprüft.</div>' : ''}
      <div class="row">
        <button type="button" class="pri" data-a="prompt-save" ${dirty ? '' : 'disabled'}>Speichern</button>
        <button type="button" data-a="prompt-discard" ${dirty ? '' : 'disabled'}>Änderungen verwerfen</button>
        <button type="button" data-a="prompt-reset" ${p.custom || dirty ? '' : 'disabled'}>Auf Standard zurücksetzen</button>
        <span class="mu small">Gilt ab dem nächsten Claude-Lauf · gespeichert in ${esc(last?.dataDir ?? '')}/prompts.json</span>
      </div>
    </div>`;
}

function renderPromptsPanel() {
  const el = root?.querySelector('#dw-prompts') as HTMLElement | null;
  if (!el) return;
  const ta = el.querySelector('#dw-ptext') as HTMLTextAreaElement | null;
  const keep = ta && document.activeElement === ta && ta.dataset.key === promptKey
    ? { a: ta.selectionStart, b: ta.selectionEnd, top: ta.scrollTop } : null;
  el.innerHTML = renderPromptsInner();
  if (keep) {
    const n = el.querySelector('#dw-ptext') as HTMLTextAreaElement;
    n.focus(); n.setSelectionRange(keep.a, keep.b); n.scrollTop = keep.top;
  }
}

async function loadPrompts() {
  const r = await call('GET', '/prompts');
  if (r?.ok) { prompts = r.prompts; renderPromptsPanel(); }
}

function onPromptInput(ta: HTMLTextAreaElement) {
  const p = prompts?.find((x) => x.key === ta.dataset.key);
  if (!p) return;
  const wasDirty = p.key in promptDrafts;
  if (ta.value === p.text) delete promptDrafts[p.key]; else promptDrafts[p.key] = ta.value;
  const isDirty = p.key in promptDrafts;
  if (wasDirty !== isDirty) renderPromptsPanel();
  else (root!.querySelector('#dw-pwarn') as HTMLElement).textContent = promptWarn(p, ta.value);
}

function render() {
  if (!root || !last) {
    if (root) root.querySelector('.dw-main')!.innerHTML = '<div class="mu">Lade…</div>';
    return;
  }
  const main = root.querySelector('.dw-main') as HTMLElement;
  // Einstellungsformular beim Neuzeichnen erhalten (Eingaben nicht verlieren)
  const form = root.querySelector('#dw-form')?.closest('.card') as HTMLElement | null;
  const pe = root.querySelector('#dw-prompts') as HTMLElement | null;
  const peFocus = pe?.contains(document.activeElement) ? document.activeElement as HTMLTextAreaElement : null;
  const peSel = peFocus?.id === 'dw-ptext' ? [peFocus.selectionStart, peFocus.selectionEnd] : null;
  const scroll = root.scrollTop;
  main.innerHTML = renderMain(last);
  const slot = main.querySelector('#dw-settings-slot') as HTMLElement;
  if (showSettings) {
    if (form) slot.replaceWith(form);
    else slot.innerHTML = renderSettings(last.config);
  }
  // Prompt-Editor als Ganzes erhalten (Cursor, Scrollposition, Eingaben)
  const pslot = main.querySelector('#dw-prompts-slot') as HTMLElement;
  if (showPrompts) {
    if (pe) pslot.replaceWith(pe);
    else { pslot.outerHTML = '<div class="card pe" id="dw-prompts"></div>'; renderPromptsPanel(); }
  }
  if (peFocus?.isConnected) {
    peFocus.focus({ preventScroll: true });
    if (peSel) peFocus.setSelectionRange(peSel[0], peSel[1]);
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
  'filter:all': 'Zeigt alle Repos – Kacheln mit Problemen stehen immer vorne.',
  'hist-more': 'Zeigt mehr bzw. weniger Einträge im Verlauf (bis zu 100).',
  'filter:problems': 'Zeigt nur Repos mit Handlungsbedarf: offene Alerts, nicht grüne PRs, Scan-Fehler, ausgeschaltetes Dependabot '
    + 'oder eine lokale Kopie, die hinter GitHub liegt.',
  prompts: 'Öffnet bzw. schließt den Prompt-Editor: Hier legst du fest, welche Anweisungen Claude für Reparaturen und KI-Bewertungen bekommt.',
  'prompt-save': 'Speichert diese Vorlage. Sie gilt ab dem nächsten Claude-Lauf; laufende Aufträge behalten ihren Prompt.',
  'prompt-discard': 'Verwirft die ungespeicherten Änderungen an dieser Vorlage und zeigt wieder den gespeicherten Stand.',
  'prompt-reset': 'Löscht deine Anpassung und stellt den mitgelieferten Standardtext wieder her (mit Rückfrage). '
    + 'Spätere Verbesserungen am Standard in neuen Plugin-Versionen gelten dann wieder automatisch.',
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
  if (d.a === 'pvar') return `Fügt {{${d.v}}} an der Cursorposition ein: ${d.tip ?? ''}`;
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
    case 'prompts':
      showPrompts = !showPrompts;
      render();
      if (showPrompts) await loadPrompts();
      break;
    case 'prompt-pick':
      promptKey = d.key!;
      renderPromptsPanel();
      break;
    case 'pvar': {
      const ta = root!.querySelector('#dw-ptext') as HTMLTextAreaElement | null;
      if (!ta) break;
      const ins = `{{${d.v}}}`;
      ta.focus();
      ta.setRangeText(ins, ta.selectionStart, ta.selectionEnd, 'end');
      onPromptInput(ta);
      break;
    }
    case 'prompt-discard':
      delete promptDrafts[promptKey];
      renderPromptsPanel();
      break;
    case 'prompt-save':
    case 'prompt-reset': {
      const p = prompts?.find((x) => x.key === promptKey);
      if (!p) break;
      const reset = a === 'prompt-reset';
      if (reset && !confirm(`„${p.title}“ auf den Standardtext zurücksetzen? Deine Anpassung geht verloren.`)) break;
      const r = await call('POST', '/prompts', { key: p.key, text: reset ? null : promptDrafts[p.key] ?? p.text });
      if (r?.ok) {
        delete promptDrafts[p.key];
        prompts = r.prompts;
        renderPromptsPanel();
        flash(reset ? 'Vorlage auf Standard zurückgesetzt' : 'Vorlage gespeichert');
      }
      break;
    }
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
    case 'hist-more':
      histAll = !histAll;
      render();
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
  root.addEventListener('input', (ev) => {
    const t = ev.target as HTMLElement;
    if (t.id === 'dw-ptext') onPromptInput(t as HTMLTextAreaElement);
  });
  root.addEventListener('focusin', onTipOver);
  root.addEventListener('mouseleave', hideTip);
  root.addEventListener('focusout', hideTip);
  root.addEventListener('scroll', hideTip, { passive: true });
  unsubCtx = api.onContextChange((ctx) => root?.classList.toggle('dark', ctx.theme === 'dark'));
  render();
  void refresh();
  if (showPrompts) void loadPrompts();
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
