import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import type { Config } from '../config.js';
import { errorMessage, type ProjectConfig } from '../domain.js';
import { resolveUserHome } from '../process-utils.js';
import type { ControlPlaneStore } from '../storage/index.js';

const SCAN_TIMEOUT_MS = 240_000;
const GIT_TIMEOUT_MS = 30_000;

export const bugToAutotestScanPayloadSchema = z.strictObject({
  projectId: z.string().trim().min(1).max(256).optional(),
  mode: z.enum(['recent', 'all', 'issues']).default('recent'),
  days: z.number().int().min(1).max(3650).optional(),
  issues: z.array(z.number().int().positive()).max(500).optional(),
  module: z.string().trim().max(128).optional(),
  skipTimelineCheck: z.boolean().optional(),
  fetchOrigin: z.boolean().optional(),
});
export type BugToAutotestScanPayload = z.infer<typeof bugToAutotestScanPayloadSchema>;

export interface BugToAutotestCandidateView {
  issueNumber: number;
  title: string;
  url: string;
  labels: string[];
  closedAt: string | null;
  updatedAt: string | null;
  action: string;
  intakeReason: string;
  missingBugLabel: boolean;
  triageLane: 'DEEP_AUDIT' | 'LIGHT_CHECK';
  mentionedCaseIds: string[];
  previousLedgerStatus: string | null;
  vdevGapIssue: number | null;
  vdevGapCategory: string | null;
  vdevGapSummary: string | null;
  inferredModule: string;
}

export type BugToAutotestProcessedOutcome =
  | 'implemented'
  | 'stale_refresh'
  | 'spec_committed'
  | 'covered_e2e'
  | 'covered_unit'
  | 'vdev_blocked'
  | 'manual_only'
  | 'needs_info';

export interface BugToAutotestProcessedView {
  issueNumber: number;
  title: string;
  url: string;
  status: string;
  outcome: BugToAutotestProcessedOutcome;
  outcomeLabel: string;
  cases: string[];
  module: string;
  rationale: string;
  auditedAt: string | null;
  syncedLabel: string | null;
  vdevGapIssue: number | null;
}

export interface BugToAutotestInProgressView {
  issueNumber: number;
  title: string;
  url: string;
  stage: 'waiting_approval' | 'running' | 'queued';
  stageLabel: string;
  waveTitle: string;
  node: string;
  businessTaskId: string | null;
  workerTaskId: string | null;
  decisionId: string | null;
  updatedAt: number;
}

export interface BugToAutotestStaleCaseView {
  caseId: string;
  issueNumbers: number[];
  inputPath: string;
  implementedSource: 'origin_main' | 'local';
}

export interface BugToAutotestLedgerSummary {
  updatedAt: string | null;
  sourceRepo: string;
  virtualDeviceRepo: string;
  ledgerSource: 'origin_main' | 'local';
  totalEntries: number;
  byStatus: {
    NEEDS_E2E_CASE: number;
    COVERED_BY_EXISTING_E2E: number;
    COVERED_BY_UNIT_TEST: number;
    BLOCKED_BY_VDEV_GAP: number;
    MANUAL_HARDWARE_ONLY: number;
    NEEDS_INFO: number;
  };
  byOutcome: Record<BugToAutotestProcessedOutcome, number>;
  generatedCasesTotal: number;
  generatedCasesImplemented: number;
  generatedCasesSpecCommitted: number;
  staleImplementedCount: number;
}

export interface BugToAutotestScanCacheSummary {
  fetchedIssues: number;
  excludedByIntake: number;
  filteredOutByWindow: number;
  filteredOutByModule: number;
  skippedAlreadyAudited: number;
  pendingCandidates: number;
  deepAuditCount: number;
  lightCheckCount: number;
  wakeupCount: number;
  needsInfoCount: number;
}

export interface BugToAutotestModuleBucket {
  module: string;
  count: number;
}

export interface BugToAutotestProjectSnapshot {
  projectId: string;
  projectName: string;
  supported: boolean;
  unsupportedReason: string | null;
  autotestRepo: string | null;
  sourceRepo: string;
  scriptAvailable: boolean;
  scanning: boolean;
  lastScanError: string | null;
  lastScannedAt: number | null;
  lastScanMode: 'recent' | 'all' | 'issues' | null;
  lastScanParams: {
    days?: number;
    issues?: number[];
    module?: string;
    skipTimelineCheck?: boolean;
  } | null;
  ledger: BugToAutotestLedgerSummary | null;
  scanSummary: BugToAutotestScanCacheSummary | null;
  wakeups: BugToAutotestCandidateView[];
  deepAudit: BugToAutotestCandidateView[];
  lightCheck: BugToAutotestCandidateView[];
  needsInfo: BugToAutotestCandidateView[];
  inProgress: BugToAutotestInProgressView[];
  processed: BugToAutotestProcessedView[];
  staleImplemented: BugToAutotestStaleCaseView[];
  moduleBuckets: BugToAutotestModuleBucket[];
}

export interface BugToAutotestSnapshotResponse {
  configured: boolean;
  editable: boolean;
  readonlyReason: string | null;
  selectedProjectId: string | null;
  projects: BugToAutotestProjectSnapshot[];
}

export interface BugToAutotestCompactSummary {
  configured: boolean;
  wakeupCount: number;
  deepAuditCount: number;
  lightCheckCount: number;
  inProgressCount: number;
  processedCount: number;
  staleImplementedCount: number;
  pendingTotal: number;
  lastScannedAt: number | null;
  scanning: boolean;
}

export interface BugToAutotestController {
  summary(): BugToAutotestCompactSummary;
  snapshot(options: {
    projectId?: string;
    editable: boolean;
    readonlyReason: string | null;
    store?: ControlPlaneStore | null;
  }): Promise<BugToAutotestSnapshotResponse>;
  scan(
    rawPayload: unknown,
    access: { editable: boolean; readonlyReason: string | null; store?: ControlPlaneStore | null },
  ): Promise<BugToAutotestSnapshotResponse>;
}

interface PersistedScanEnvelope {
  version: 1;
  projectId: string;
  scannedAt: number;
  mode: 'recent' | 'all' | 'issues';
  params: {
    days?: number;
    issues?: number[];
    module?: string;
    skipTimelineCheck?: boolean;
  };
  raw: RawScanOutput;
}

interface RawScanCandidate {
  issueNumber: number;
  title?: string;
  labels?: string[];
  closedAt?: string | null;
  updatedAt?: string | null;
  action?: string;
  intakeReason?: string;
  missingBugLabel?: boolean;
  triageLane?: string;
  mentionedCaseIds?: string[];
  previousLedgerStatus?: string | null;
  vdevGapIssue?: number | null;
  vdevGapCategory?: string | null;
  vdevGapSummary?: string | null;
}

interface RawScanOutput {
  summary?: Partial<BugToAutotestScanCacheSummary>;
  wakeups?: RawScanCandidate[];
  needsInfo?: RawScanCandidate[];
  candidates?: RawScanCandidate[];
}

interface LedgerEntryRaw {
  issueNumber?: number;
  title?: string;
  status?: string;
  designStatus?: string;
  rationale?: string;
  auditedAt?: string;
  syncedLabel?: string;
  vdevGapIssue?: number | null;
  vdevGapCategory?: string;
  vdevGapSummary?: string;
  unitTestEvidence?: string;
  coveredByCaseIds?: string[];
  generatedCases?: Array<{ caseId?: string; subcaseId?: string; inputPath?: string }>;
}

interface LedgerFileRaw {
  sourceRepo?: string;
  virtualDeviceRepo?: string;
  updatedAt?: string;
  entries?: LedgerEntryRaw[];
}

const MODULE_CLASSIFIERS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'S 序列 / 指向性', pattern: /\bS\d{2}\b|序列|sequence|指向性|directivity|自动化序列/i },
  { label: 'B11 声强', pattern: /\bB11\b|声强|sound\s*intensity/i },
  { label: 'B07 声功率', pattern: /\bB07\b|声功率|sound\s*power/i },
  { label: 'B09 扫频', pattern: /\bB09\b|扫频|sweep/i },
  { label: 'B13 振动', pattern: /\bB13\b|振动|vibration|阶次|order/i },
  { label: 'B15 CAN / 总线', pattern: /\bB15\b|\bCAN\b|DBC|总线/i },
  { label: 'B16 TEDS', pattern: /\bB16\b|\bTEDS\b/i },
  { label: 'B02 频谱 FFT', pattern: /\bB02\b|\bFFT\b|频谱/i },
  { label: 'B03 倍频程', pattern: /\bB03\b|倍频程|octave|\bCPB\b/i },
  { label: 'B06 信号发生器', pattern: /\bB06\b|信号发生器|signal\s*gen|\bAO\b/i },
  { label: 'B10 声学材料 / 阻抗管', pattern: /\bB10\b|声学材料|阻抗管|吸声|传声损失/i },
  { label: 'F06 Monitor / 监控', pattern: /\bF06\b|monitor|监控|meter|表头|示波|scope/i },
  { label: 'F12 报告 / 导出', pattern: /\bF12\b|报告|report|导出|export|pdf|excel/i },
  { label: 'F01-F05 工程与硬件配置', pattern: /\bF0[1-5]\b|硬件|设备|通道|校准|工程|project|setup|触发|trigger/i },
  { label: '其他 / 待甄别', pattern: /.*/ },
];

export function inferDefectModuleLabel(title: string, labels: readonly string[], mentionedCaseIds: readonly string[]): string {
  const haystack = `${title} ${labels.join(' ')} ${mentionedCaseIds.join(' ')}`;
  for (const rule of MODULE_CLASSIFIERS) {
    if (rule.pattern.test(haystack)) return rule.label;
  }
  return '其他 / 待甄别';
}

function defaultBugToAutotestScriptPath(): string {
  const home = resolveUserHome() ?? homedir();
  return join(home, '.gemini', 'config', 'skills', 'bug-to-autotest', 'scripts', 'bug_to_autotest.py');
}

function defaultExternalLatestScanPath(): string {
  const home = resolveUserHome() ?? homedir();
  return join(home, '.config', 'opentest-autotest', 'bug-to-autotest', 'scans', 'latest-scan.json');
}

function resolveAutotestRepoDir(project: ProjectConfig): string | null {
  const direct = join(project.directory, 'OpenTest-AutoTest');
  if (existsSync(join(direct, 'test-inputs'))) return direct;
  if (existsSync(join(project.directory, 'test-inputs', 'bug-coverage-ledger.json'))) {
    return project.directory;
  }
  return null;
}

function resolveSourceRepo(project: ProjectConfig, ledger: LedgerFileRaw | null): string {
  if (ledger?.sourceRepo && typeof ledger.sourceRepo === 'string') return ledger.sourceRepo;
  const first = project.repositories[0]?.name;
  return first || 'crysound/OpenTest';
}

function cachePathForProject(dataDir: string, projectId: string): string {
  const safeId = projectId.replace(/[^A-Za-z0-9_.-]+/g, '_');
  return join(dataDir, `bug-to-autotest-scan-${safeId}.json`);
}

async function atomicWriteJson(targetPath: string, value: unknown): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = join(dirname(targetPath), `.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmpPath, JSON.stringify(value, null, 2) + '\n', 'utf8');
    await rename(tmpPath, targetPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

export interface ProcessRunnerResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type ProcessRunner = (
  command: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs: number },
) => Promise<ProcessRunnerResult>;

export function defaultProcessRunner(
  command: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs: number },
): Promise<ProcessRunnerResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (err: Error | null, code = 0) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectPromise(err);
      else resolvePromise({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      finish(new Error(`命令超时（>${Math.round(options.timeoutMs / 1000)}s）：${command} ${args.slice(0, 3).join(' ')}`));
    }, options.timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', err => finish(err));
    child.on('exit', code => finish(null, code ?? 1));
  });
}

function parseInputMapCaseIds(yamlText: string): Set<string> {
  const implemented = new Set<string>();
  for (const line of yamlText.split(/\r?\n/)) {
    const m = /^\s*-\s+([BFS]\d{6})\b/i.exec(line);
    if (m?.[1]) implemented.add(m[1].toUpperCase());
  }
  return implemented;
}

async function readImplementedCaseIds(
  autotestRepo: string,
  runner: ProcessRunner,
): Promise<{ ids: Set<string>; source: 'origin_main' | 'local' }> {
  try {
    const gitRes = await runner(
      'git',
      ['-C', autotestRepo, 'show', 'origin/main:cases/input-map.yaml'],
      { timeoutMs: 5_000 },
    );
    if (gitRes.code === 0 && gitRes.stdout.trim()) {
      return { ids: parseInputMapCaseIds(gitRes.stdout), source: 'origin_main' };
    }
  } catch {
    // fallback to local file
  }
  const localMap = join(autotestRepo, 'cases', 'input-map.yaml');
  if (existsSync(localMap)) {
    const text = await readFile(localMap, 'utf8').catch(() => '');
    if (text) return { ids: parseInputMapCaseIds(text), source: 'local' };
  }
  return { ids: new Set<string>(), source: 'local' };
}

function readLocalLedgerSync(autotestRepo: string): LedgerFileRaw | null {
  const ledgerPath = join(autotestRepo, 'test-inputs', 'bug-coverage-ledger.json');
  if (!existsSync(ledgerPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(ledgerPath, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as LedgerFileRaw) : null;
  } catch {
    return null;
  }
}

async function readLedgerRaw(
  autotestRepo: string,
  runner: ProcessRunner,
): Promise<{ ledger: LedgerFileRaw | null; source: 'origin_main' | 'local' }> {
  try {
    const gitRes = await runner(
      'git',
      ['-C', autotestRepo, 'show', 'origin/main:test-inputs/bug-coverage-ledger.json'],
      { timeoutMs: 5_000 },
    );
    if (gitRes.code === 0 && gitRes.stdout.trim()) {
      const parsed = JSON.parse(gitRes.stdout) as unknown;
      if (parsed && typeof parsed === 'object') {
        return { ledger: parsed as LedgerFileRaw, source: 'origin_main' };
      }
    }
  } catch {
    // fallback to local file
  }
  return { ledger: readLocalLedgerSync(autotestRepo), source: 'local' };
}

function summarizeLedgerAndProcessed(
  ledger: LedgerFileRaw | null,
  ledgerSource: 'origin_main' | 'local',
  implementedIds: Set<string>,
  implementedSource: 'origin_main' | 'local',
  sourceRepo: string,
): {
  summary: BugToAutotestLedgerSummary | null;
  staleImplemented: BugToAutotestStaleCaseView[];
  processed: BugToAutotestProcessedView[];
} {
  if (!ledger || !Array.isArray(ledger.entries)) {
    return { summary: null, staleImplemented: [], processed: [] };
  }
  const byStatus = {
    NEEDS_E2E_CASE: 0,
    COVERED_BY_EXISTING_E2E: 0,
    COVERED_BY_UNIT_TEST: 0,
    BLOCKED_BY_VDEV_GAP: 0,
    MANUAL_HARDWARE_ONLY: 0,
    NEEDS_INFO: 0,
  };
  const byOutcome: Record<BugToAutotestProcessedOutcome, number> = {
    implemented: 0,
    stale_refresh: 0,
    spec_committed: 0,
    covered_e2e: 0,
    covered_unit: 0,
    vdev_blocked: 0,
    manual_only: 0,
    needs_info: 0,
  };
  const caseState = new Map<string, { issueNumbers: Set<number>; inputPath: string; designStatus: string }>();
  const processed: BugToAutotestProcessedView[] = [];

  for (const entry of ledger.entries) {
    const st = String(entry.status || '');
    if (st in byStatus) {
      byStatus[st as keyof typeof byStatus] += 1;
    }
    const issueNum = Number(entry.issueNumber || 0);
    const title = String(entry.title || '').trim();
    const genCases = Array.isArray(entry.generatedCases) ? entry.generatedCases : [];
    const genIds: string[] = [];
    if (st === 'NEEDS_E2E_CASE') {
      const designStatus = String(entry.designStatus || 'SPEC_COMMITTED');
      for (const gc of genCases) {
        const cid = String(gc.caseId || '').trim().toUpperCase();
        if (!cid) continue;
        if (!genIds.includes(cid)) genIds.push(cid);
        let rec = caseState.get(cid);
        if (!rec) {
          rec = { issueNumbers: new Set<number>(), inputPath: String(gc.inputPath || ''), designStatus };
          caseState.set(cid, rec);
        }
        if (issueNum > 0) rec.issueNumbers.add(issueNum);
        if (!rec.inputPath && gc.inputPath) rec.inputPath = String(gc.inputPath);
        if (designStatus === 'IMPLEMENTED') rec.designStatus = 'IMPLEMENTED';
      }
    }

    if (issueNum > 0) {
      let outcome: BugToAutotestProcessedOutcome;
      let outcomeLabel: string;
      let cases: string[] = [];

      if (st === 'NEEDS_E2E_CASE') {
        const designStatus = String(entry.designStatus || 'SPEC_COMMITTED');
        cases = genIds;
        if (designStatus === 'IMPLEMENTED') {
          outcome = 'implemented';
          outcomeLabel = '已产例 · 已固化';
        } else if (genIds.length > 0 && genIds.every(cid => implementedIds.has(cid))) {
          outcome = 'stale_refresh';
          outcomeLabel = '已固化 · 待刷新台账';
        } else {
          outcome = 'spec_committed';
          outcomeLabel = '原文已落盘待固化';
        }
      } else if (st === 'COVERED_BY_EXISTING_E2E') {
        outcome = 'covered_e2e';
        outcomeLabel = '已有 E2E 覆盖';
        cases = Array.isArray(entry.coveredByCaseIds) ? entry.coveredByCaseIds.map(String) : [];
      } else if (st === 'COVERED_BY_UNIT_TEST') {
        outcome = 'covered_unit';
        outcomeLabel = '单测已兜底';
        cases = entry.unitTestEvidence ? ['回归单测'] : [];
      } else if (st === 'BLOCKED_BY_VDEV_GAP') {
        outcome = 'vdev_blocked';
        outcomeLabel = '虚拟设备阻塞';
        cases = typeof entry.vdevGapIssue === 'number' ? [`virtual-device#${entry.vdevGapIssue}`] : ['待提缺口单'];
      } else if (st === 'MANUAL_HARDWARE_ONLY') {
        outcome = 'manual_only';
        outcomeLabel = '仅真机人工';
      } else {
        outcome = 'needs_info';
        outcomeLabel = '待补充信息';
      }

      byOutcome[outcome] += 1;
      processed.push({
        issueNumber: issueNum,
        title,
        url: `https://github.com/${sourceRepo}/issues/${issueNum}`,
        status: st,
        outcome,
        outcomeLabel,
        cases,
        module: inferDefectModuleLabel(title, [], cases),
        rationale: String(entry.rationale || entry.vdevGapSummary || entry.unitTestEvidence || '').trim(),
        auditedAt: typeof entry.auditedAt === 'string' ? entry.auditedAt : null,
        syncedLabel: typeof entry.syncedLabel === 'string' ? entry.syncedLabel : null,
        vdevGapIssue: typeof entry.vdevGapIssue === 'number' ? entry.vdevGapIssue : null,
      });
    }
  }

  let generatedCasesImplemented = 0;
  let generatedCasesSpecCommitted = 0;
  const staleImplemented: BugToAutotestStaleCaseView[] = [];
  for (const [caseId, rec] of [...caseState.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (rec.designStatus === 'IMPLEMENTED') {
      generatedCasesImplemented += 1;
    } else {
      generatedCasesSpecCommitted += 1;
      if (implementedIds.has(caseId)) {
        staleImplemented.push({
          caseId,
          issueNumbers: [...rec.issueNumbers].sort((a, b) => a - b),
          inputPath: rec.inputPath,
          implementedSource,
        });
      }
    }
  }

  // Sort processed: stale_refresh first, then newest auditedAt / highest issueNumber
  const outcomePriority: Record<BugToAutotestProcessedOutcome, number> = {
    stale_refresh: 0,
    spec_committed: 1,
    vdev_blocked: 2,
    implemented: 3,
    covered_e2e: 4,
    covered_unit: 5,
    manual_only: 6,
    needs_info: 7,
  };
  processed.sort((a, b) => {
    const pa = outcomePriority[a.outcome] ?? 9;
    const pb = outcomePriority[b.outcome] ?? 9;
    if (pa !== pb) return pa - pb;
    const da = a.auditedAt ?? '';
    const db = b.auditedAt ?? '';
    if (da !== db) return db.localeCompare(da);
    return b.issueNumber - a.issueNumber;
  });

  return {
    summary: {
      updatedAt: typeof ledger.updatedAt === 'string' ? ledger.updatedAt : null,
      sourceRepo: typeof ledger.sourceRepo === 'string' ? ledger.sourceRepo : sourceRepo,
      virtualDeviceRepo: typeof ledger.virtualDeviceRepo === 'string' ? ledger.virtualDeviceRepo : 'crysound/virtual-device',
      ledgerSource,
      totalEntries: ledger.entries.length,
      byStatus,
      byOutcome,
      generatedCasesTotal: caseState.size,
      generatedCasesImplemented,
      generatedCasesSpecCommitted,
      staleImplementedCount: staleImplemented.length,
    },
    staleImplemented,
    processed,
  };
}

const TRACK_D_MARKER_RE = /(轨道\s*D|bug-to-autotest|缺陷转自动化用例|已修复缺陷转自动化)/i;
const ISSUE_HASH_RE = /#(\d{1,7})\b/g;
const PLAN_ARTIFACT_RE = /完整托管分波清单文件：([^\r\n]+\.json)/;

function extractIssueNumsFromText(text: string): number[] {
  const sanitized = text.replace(/(?:虚拟设备缺口|缺口|virtual-device|vdevGapIssue)\s*[#:=]?\s*\d+\b/gi, '');
  const nums: number[] = [];
  for (const m of sanitized.matchAll(ISSUE_HASH_RE)) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > 0 && n < 1_000_000) nums.push(n);
  }
  return nums;
}

function extractIssueNumsFromWavePlanArtifact(text: string): Array<{ issueNumber: number; waveLabel: string }> {
  const match = PLAN_ARTIFACT_RE.exec(text);
  if (!match?.[1]) return [];
  const planPath = match[1].trim();
  if (!planPath || !existsSync(planPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(planPath, 'utf8')) as {
      waves?: Array<{ waveIndex?: number; label?: string; issueNumbers?: unknown[] }>;
    };
    const out: Array<{ issueNumber: number; waveLabel: string }> = [];
    for (const w of parsed.waves ?? []) {
      const waveLabel = w.label ? `第 ${w.waveIndex ?? '?'} 波 · ${w.label}` : '等待协调者分波派单';
      for (const rawNum of w.issueNumbers ?? []) {
        const n = Math.trunc(Number(rawNum));
        if (Number.isFinite(n) && n > 0 && n < 1_000_000) {
          out.push({ issueNumber: n, waveLabel });
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

function collectInProgressTrackDItems(
  store: ControlPlaneStore | null | undefined,
  projectId: string,
  sourceRepo: string,
  candidateTitleMap: Map<number, string>,
): BugToAutotestInProgressView[] {
  if (!store) return [];
  const byIssue = new Map<number, BugToAutotestInProgressView>();
  try {
    const activeBiz = store.projects.listBusinessTasks(projectId).filter(biz => biz.lifecycle.kind === 'active');
    const openDecisions = store.decisions.listOpen(projectId);
    const decisionByBizId = new Map(openDecisions.map(d => [d.businessTaskId, d]));

    for (const biz of activeBiz) {
      const workers = biz.workerTaskIds
        .map(wid => store.actors.findTask(wid))
        .filter((t): t is NonNullable<typeof t> => Boolean(t));
      const combinedText = [
        biz.title,
        biz.source.kind === 'manual' ? biz.source.text : '',
        ...workers.map(w => `${w.source.kind === 'dispatch' ? (w.source.title ?? '') : ''} ${w.source.prompt ?? ''}`),
      ].join('\n');
      if (!TRACK_D_MARKER_RE.test(combinedText)) continue;

      const openDec = decisionByBizId.get(biz.id) ?? null;
      const latestWorker = workers[workers.length - 1] ?? null;
      const node = latestWorker?.workerExecution?.profile?.node ?? latestWorker?.threadNode ?? 'local';
      const stage: BugToAutotestInProgressView['stage'] = openDec ? 'waiting_approval' : 'running';
      const stageLabel = openDec ? '待预览拍板' : '三层审计 / 落盘中';
      const issueNums = new Set<number>(extractIssueNumsFromText(combinedText));
      if (biz.source.kind === 'issue') issueNums.add(biz.source.number);

      for (const num of issueNums) {
        if (byIssue.has(num)) continue;
        byIssue.set(num, {
          issueNumber: num,
          title: candidateTitleMap.get(num) || biz.title || `#${num}`,
          url: `https://github.com/${sourceRepo}/issues/${num}`,
          stage,
          stageLabel,
          waveTitle: biz.title,
          node,
          businessTaskId: biz.id,
          workerTaskId: latestWorker?.id ?? null,
          decisionId: openDec?.id ?? null,
          updatedAt: openDec?.updatedAt ?? latestWorker?.updatedAt ?? biz.updatedAt,
        });
      }
    }

    // Also inspect pending/delivering coordinator mailbox items (and freshly delivered ones while coordinator is still running)
    const routing = store.projects.routing(projectId);
    if (routing) {
      const coordTask = store.actors.findTask(routing.coordinatorTaskId);
      const coordRunning = Boolean(coordTask && (coordTask.status === 'running' || coordTask.executionStatus === 'running'));
      const nowMs = Date.now();
      const historicalBizIssues = new Set<number>();
      for (const biz of store.projects.listBusinessTasks(projectId)) {
        if (biz.lifecycle.kind !== 'active') {
          if (biz.source.kind === 'issue') historicalBizIssues.add(biz.source.number);
          for (const n of extractIssueNumsFromText(biz.title)) historicalBizIssues.add(n);
        }
      }
      const queuedInputs = store.mailbox.inputs(routing.coordinatorTaskId).filter(inp => (
        inp.status === 'pending'
        || inp.status === 'delivering'
        || inp.status === 'held'
        || (
          inp.status === 'delivered'
          && coordRunning
          && inp.id.startsWith('bug-to-autotest:')
          && (nowMs - inp.message.createdAt) < 10 * 60_000
        )
      ));
      for (const inp of queuedInputs) {
        if (!TRACK_D_MARKER_RE.test(inp.message.text)) continue;
        const stageLabel = inp.status === 'delivered' ? '协调者排波中' : '已入协调者队列';
        const fromPlan = extractIssueNumsFromWavePlanArtifact(inp.message.text);
        if (fromPlan.length > 0) {
          for (const entry of fromPlan) {
            if (byIssue.has(entry.issueNumber) || historicalBizIssues.has(entry.issueNumber)) continue;
            byIssue.set(entry.issueNumber, {
              issueNumber: entry.issueNumber,
              title: candidateTitleMap.get(entry.issueNumber) || `#${entry.issueNumber}`,
              url: `https://github.com/${sourceRepo}/issues/${entry.issueNumber}`,
              stage: 'queued',
              stageLabel,
              waveTitle: entry.waveLabel,
              node: 'coordinator',
              businessTaskId: null,
              workerTaskId: routing.coordinatorTaskId,
              decisionId: null,
              updatedAt: inp.message.createdAt,
            });
          }
        }
        for (const num of extractIssueNumsFromText(inp.message.text)) {
          if (byIssue.has(num) || historicalBizIssues.has(num)) continue;
          byIssue.set(num, {
            issueNumber: num,
            title: candidateTitleMap.get(num) || `#${num}`,
            url: `https://github.com/${sourceRepo}/issues/${num}`,
            stage: 'queued',
            stageLabel,
            waveTitle: '等待协调者派单',
            node: 'coordinator',
            businessTaskId: null,
            workerTaskId: routing.coordinatorTaskId,
            decisionId: null,
            updatedAt: inp.message.createdAt,
          });
        }
      }
    }
  } catch {
    // Non-fatal: dashboard read-only store might be empty
  }
  return [...byIssue.values()].sort((a, b) => {
    const p = { waiting_approval: 0, running: 1, queued: 2 };
    if (p[a.stage] !== p[b.stage]) return p[a.stage] - p[b.stage];
    return b.updatedAt - a.updatedAt;
  });
}

function normalizeCandidate(
  raw: RawScanCandidate,
  sourceRepo: string,
  opts?: { isWakeup?: boolean; fallbackTitleMap?: Map<number, string> },
): BugToAutotestCandidateView {
  const num = Number(raw.issueNumber || 0);
  const rawTitle = String(raw.title || '').trim();
  const title = rawTitle || (opts?.fallbackTitleMap?.get(num) ?? '');
  const labels = Array.isArray(raw.labels) ? raw.labels.map(String) : [];
  const mentionedCaseIds = Array.isArray(raw.mentionedCaseIds) ? raw.mentionedCaseIds.map(String) : [];
  const lane: 'DEEP_AUDIT' | 'LIGHT_CHECK' = raw.triageLane === 'LIGHT_CHECK' ? 'LIGHT_CHECK' : 'DEEP_AUDIT';
  const rawAction = String(raw.action || '').trim();
  const action = opts?.isWakeup
    ? (rawAction && rawAction !== 'NEW' ? rawAction : 'REAUDIT_VDEV_RESOLVED')
    : (rawAction || 'NEW');
  return {
    issueNumber: num,
    title,
    url: `https://github.com/${sourceRepo}/issues/${num}`,
    labels,
    closedAt: raw.closedAt ?? null,
    updatedAt: raw.updatedAt ?? null,
    action,
    intakeReason: String(raw.intakeReason || ''),
    missingBugLabel: Boolean(raw.missingBugLabel),
    triageLane: lane,
    mentionedCaseIds,
    previousLedgerStatus: raw.previousLedgerStatus ?? null,
    vdevGapIssue: typeof raw.vdevGapIssue === 'number' ? raw.vdevGapIssue : null,
    vdevGapCategory: typeof raw.vdevGapCategory === 'string' ? raw.vdevGapCategory : null,
    vdevGapSummary: typeof raw.vdevGapSummary === 'string' ? raw.vdevGapSummary : null,
    inferredModule: inferDefectModuleLabel(title, labels, mentionedCaseIds),
  };
}

function normalizeScanOutput(
  raw: RawScanOutput | null,
  sourceRepo: string,
  excludeIssues: Set<number> = new Set(),
  fallbackTitleMap?: Map<number, string>,
): {
  scanSummary: BugToAutotestScanCacheSummary | null;
  wakeups: BugToAutotestCandidateView[];
  deepAudit: BugToAutotestCandidateView[];
  lightCheck: BugToAutotestCandidateView[];
  needsInfo: BugToAutotestCandidateView[];
  moduleBuckets: BugToAutotestModuleBucket[];
  titleMap: Map<number, string>;
} {
  const titleMap = new Map<number, string>();
  if (!raw || typeof raw !== 'object') {
    return {
      scanSummary: null,
      wakeups: [],
      deepAudit: [],
      lightCheck: [],
      needsInfo: [],
      moduleBuckets: [],
      titleMap,
    };
  }
  const rawCandidates = (Array.isArray(raw.candidates) ? raw.candidates : [])
    .map(item => normalizeCandidate(item, sourceRepo, { fallbackTitleMap }))
    .filter(item => item.issueNumber > 0);
  const candidateByNum = new Map(rawCandidates.map(c => [c.issueNumber, c]));
  const combinedFallback = new Map<number, string>(fallbackTitleMap ?? []);
  for (const c of rawCandidates) {
    if (c.title) {
      titleMap.set(c.issueNumber, c.title);
      if (!combinedFallback.has(c.issueNumber)) combinedFallback.set(c.issueNumber, c.title);
    }
  }
  const rawWakeups = (Array.isArray(raw.wakeups) ? raw.wakeups : [])
    .map(item => {
      const normalized = normalizeCandidate(item, sourceRepo, { isWakeup: true, fallbackTitleMap: combinedFallback });
      const sibling = candidateByNum.get(normalized.issueNumber);
      if (sibling) {
        if (!normalized.title && sibling.title) normalized.title = sibling.title;
        if (!normalized.closedAt && sibling.closedAt) normalized.closedAt = sibling.closedAt;
        if (normalized.labels.length === 0 && sibling.labels.length > 0) normalized.labels = sibling.labels;
        if (normalized.inferredModule === '其他 / 待甄别' && normalized.title) {
          normalized.inferredModule = inferDefectModuleLabel(normalized.title, normalized.labels, normalized.mentionedCaseIds);
        }
      }
      return normalized;
    })
    .filter(item => item.issueNumber > 0);
  for (const w of rawWakeups) {
    if (w.title) titleMap.set(w.issueNumber, w.title);
  }

  const wakeups = rawWakeups.filter(item => !excludeIssues.has(item.issueNumber));
  const wakeupSet = new Set(rawWakeups.map(item => item.issueNumber));
  const allCandidates = rawCandidates.filter(item => !wakeupSet.has(item.issueNumber) && !excludeIssues.has(item.issueNumber));
  const deepAudit = allCandidates.filter(item => item.triageLane === 'DEEP_AUDIT');
  const lightCheck = allCandidates.filter(item => item.triageLane === 'LIGHT_CHECK');
  const needsInfo = (Array.isArray(raw.needsInfo) ? raw.needsInfo : [])
    .map(item => normalizeCandidate(item, sourceRepo))
    .filter(item => item.issueNumber > 0);

  const moduleCounts = new Map<string, number>();
  for (const item of [...wakeups, ...deepAudit, ...lightCheck]) {
    moduleCounts.set(item.inferredModule, (moduleCounts.get(item.inferredModule) ?? 0) + 1);
  }
  const moduleBuckets: BugToAutotestModuleBucket[] = [...moduleCounts.entries()]
    .map(([module, count]) => ({ module, count }))
    .sort((a, b) => b.count - a.count || a.module.localeCompare(b.module, 'zh-CN'));

  const s = raw.summary ?? {};
  const scanSummary: BugToAutotestScanCacheSummary = {
    fetchedIssues: Number(s.fetchedIssues ?? 0),
    excludedByIntake: Number(s.excludedByIntake ?? 0),
    filteredOutByWindow: Number(s.filteredOutByWindow ?? 0),
    filteredOutByModule: Number(s.filteredOutByModule ?? 0),
    skippedAlreadyAudited: Number(s.skippedAlreadyAudited ?? 0),
    pendingCandidates: wakeups.length + deepAudit.length + lightCheck.length,
    deepAuditCount: deepAudit.length,
    lightCheckCount: lightCheck.length,
    wakeupCount: wakeups.length,
    needsInfoCount: needsInfo.length,
  };

  return { scanSummary, wakeups, deepAudit, lightCheck, needsInfo, moduleBuckets, titleMap };
}

function readPersistedScanSync(cachePath: string): PersistedScanEnvelope | null {
  if (!existsSync(cachePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as PersistedScanEnvelope;
    return parsed && typeof parsed === 'object' && parsed.raw ? parsed : null;
  } catch {
    return null;
  }
}

async function readPersistedScanAsync(cachePath: string, externalLatestPath?: string): Promise<PersistedScanEnvelope | null> {
  let primary: PersistedScanEnvelope | null = null;
  if (existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(await readFile(cachePath, 'utf8')) as PersistedScanEnvelope;
      if (parsed && typeof parsed === 'object' && parsed.raw) primary = parsed;
    } catch {
      primary = null;
    }
  }
  if (externalLatestPath && existsSync(externalLatestPath)) {
    try {
      const st = await stat(externalLatestPath);
      if (!primary || st.mtimeMs > primary.scannedAt) {
        const extRaw = JSON.parse(await readFile(externalLatestPath, 'utf8')) as RawScanOutput;
        if (extRaw && typeof extRaw === 'object' && Array.isArray(extRaw.candidates)) {
          return {
            version: 1,
            projectId: primary?.projectId ?? '',
            scannedAt: Math.floor(st.mtimeMs),
            mode: 'recent',
            params: {},
            raw: extRaw,
          };
        }
      }
    } catch {
      // ignore invalid external draft
    }
  }
  return primary;
}

export function formatScanScriptError(stderr: string, stdout: string, exitCode: number): string {
  const raw = (stderr || stdout || `exit code ${exitCode}`).trim();
  if (!raw) return `exit code ${exitCode}`;
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (raw.includes('Traceback (most recent call last):') && lines.length > 0) {
    const tail = lines.slice(-3).join(' | ');
    return tail.length > 420 ? tail.slice(-420) : tail;
  }
  const compact = lines.join(' | ');
  return compact.length > 420 ? compact.slice(0, 420) : compact;
}

function parseJsonFromStdout(stdout: string): RawScanOutput {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error('扫描脚本未输出任何 JSON 结果');
  try {
    return JSON.parse(trimmed) as RawScanOutput;
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1)) as RawScanOutput;
    }
    throw new Error('扫描脚本输出不是有效的 JSON 格式');
  }
}

export function createBugToAutotestController(options: {
  config: Config;
  dataDir: string;
  scriptPath?: string;
  pythonExecutable?: string;
  externalLatestScanPath?: string | null;
  runProcess?: ProcessRunner;
  onScanUpdated?: (projectId: string) => void;
}): BugToAutotestController {
  const scriptPath = resolve(options.scriptPath ?? defaultBugToAutotestScriptPath());
  const pythonBin = options.pythonExecutable ?? (process.platform === 'win32' ? 'python' : 'python3');
  const externalLatestPath = options.externalLatestScanPath === undefined
    ? defaultExternalLatestScanPath()
    : (options.externalLatestScanPath ?? undefined);
  const runner = options.runProcess ?? defaultProcessRunner;

  const scanningProjects = new Set<string>();
  const lastErrors = new Map<string, string>();
  const cachedSummaries = new Map<string, {
    wakeupCount: number;
    deepAuditCount: number;
    lightCheckCount: number;
    inProgressCount: number;
    processedCount: number;
    staleImplementedCount: number;
    lastScannedAt: number | null;
  }>();

  const warmCompactCacheFromDisk = () => {
    for (const project of options.config.projects) {
      const autotestRepo = resolveAutotestRepoDir(project);
      if (!autotestRepo) continue;
      const cachePath = cachePathForProject(options.dataDir, project.id);
      const persisted = readPersistedScanSync(cachePath);
      const ledger = readLocalLedgerSync(autotestRepo);
      const sourceRepo = resolveSourceRepo(project, ledger);
      const normalized = normalizeScanOutput(persisted?.raw ?? null, sourceRepo);
      cachedSummaries.set(project.id, {
        wakeupCount: normalized.wakeups.length,
        deepAuditCount: normalized.deepAudit.length,
        lightCheckCount: normalized.lightCheck.length,
        inProgressCount: 0,
        processedCount: Array.isArray(ledger?.entries) ? ledger.entries.length : 0,
        staleImplementedCount: 0,
        lastScannedAt: persisted?.scannedAt ?? null,
      });
    }
  };
  warmCompactCacheFromDisk();

  const buildProjectSnapshot = async (
    project: ProjectConfig,
    store?: ControlPlaneStore | null,
  ): Promise<BugToAutotestProjectSnapshot> => {
    const autotestRepo = resolveAutotestRepoDir(project);
    const scriptAvailable = existsSync(scriptPath);
    if (!autotestRepo) {
      return {
        projectId: project.id,
        projectName: project.name,
        supported: false,
        unsupportedReason: '未在项目目录下检测到 OpenTest-AutoTest/test-inputs 目录',
        autotestRepo: null,
        sourceRepo: resolveSourceRepo(project, null),
        scriptAvailable,
        scanning: scanningProjects.has(project.id),
        lastScanError: lastErrors.get(project.id) ?? null,
        lastScannedAt: null,
        lastScanMode: null,
        lastScanParams: null,
        ledger: null,
        scanSummary: null,
        wakeups: [],
        deepAudit: [],
        lightCheck: [],
        needsInfo: [],
        inProgress: [],
        processed: [],
        staleImplemented: [],
        moduleBuckets: [],
      };
    }

    const [{ ledger: ledgerRaw, source: ledgerSource }, { ids: implementedIds, source: implementedSource }] = await Promise.all([
      readLedgerRaw(autotestRepo, runner),
      readImplementedCaseIds(autotestRepo, runner),
    ]);
    const sourceRepo = resolveSourceRepo(project, ledgerRaw);
    const { summary: ledger, staleImplemented, processed } = summarizeLedgerAndProcessed(
      ledgerRaw,
      ledgerSource,
      implementedIds,
      implementedSource,
      sourceRepo,
    );
    const cachePath = cachePathForProject(options.dataDir, project.id);
    const persisted = await readPersistedScanAsync(cachePath, externalLatestPath);

    // Pre-extract title map before filtering in-progress issues
    const ledgerTitleMap = new Map<number, string>();
    for (const p of processed) {
      if (p.title) ledgerTitleMap.set(p.issueNumber, p.title);
    }
    const preliminary = normalizeScanOutput(persisted?.raw ?? null, sourceRepo, new Set(), ledgerTitleMap);
    for (const [num, title] of ledgerTitleMap) {
      if (!preliminary.titleMap.has(num)) preliminary.titleMap.set(num, title);
    }
    const inProgress = collectInProgressTrackDItems(store, project.id, sourceRepo, preliminary.titleMap);
    const inProgressNums = new Set(inProgress.map(item => item.issueNumber));
    // Exclude any issue that is already in-progress or finalized in the authoritative origin/main ledger
    // (vdev_blocked / needs_info remain eligible for wakeups / re-audit).
    const finalizedProcessedNums = processed
      .filter(p => p.outcome !== 'vdev_blocked' && p.outcome !== 'needs_info')
      .map(p => p.issueNumber);
    const excludeFromPending = new Set<number>([...inProgressNums, ...finalizedProcessedNums]);

    const normalized = normalizeScanOutput(persisted?.raw ?? null, sourceRepo, excludeFromPending, ledgerTitleMap);

    cachedSummaries.set(project.id, {
      wakeupCount: normalized.wakeups.length,
      deepAuditCount: normalized.deepAudit.length,
      lightCheckCount: normalized.lightCheck.length,
      inProgressCount: inProgress.length,
      processedCount: processed.length,
      staleImplementedCount: staleImplemented.length,
      lastScannedAt: persisted?.scannedAt ?? null,
    });

    return {
      projectId: project.id,
      projectName: project.name,
      supported: true,
      unsupportedReason: scriptAvailable ? null : `未找到本地扫描脚本：${scriptPath}`,
      autotestRepo,
      sourceRepo,
      scriptAvailable,
      scanning: scanningProjects.has(project.id),
      lastScanError: lastErrors.get(project.id) ?? null,
      lastScannedAt: persisted?.scannedAt ?? null,
      lastScanMode: persisted?.mode ?? null,
      lastScanParams: persisted?.params ?? null,
      ledger,
      scanSummary: normalized.scanSummary,
      wakeups: normalized.wakeups,
      deepAudit: normalized.deepAudit,
      lightCheck: normalized.lightCheck,
      needsInfo: normalized.needsInfo,
      inProgress,
      processed,
      staleImplemented,
      moduleBuckets: normalized.moduleBuckets,
    };
  };

  const buildSnapshotResponse = async (opts: {
    projectId?: string;
    editable: boolean;
    readonlyReason: string | null;
    store?: ControlPlaneStore | null;
  }): Promise<BugToAutotestSnapshotResponse> => {
    const projects = await Promise.all(options.config.projects.map(project => buildProjectSnapshot(project, opts.store)));
    const supported = projects.find(p => p.supported);
    const selected = opts.projectId && projects.some(p => p.projectId === opts.projectId)
      ? opts.projectId
      : (supported?.projectId ?? projects[0]?.projectId ?? null);
    return {
      configured: projects.some(p => p.supported),
      editable: opts.editable,
      readonlyReason: opts.readonlyReason,
      selectedProjectId: selected,
      projects,
    };
  };

  return {
    summary(): BugToAutotestCompactSummary {
      let configured = false;
      let wakeupCount = 0;
      let deepAuditCount = 0;
      let lightCheckCount = 0;
      let inProgressCount = 0;
      let processedCount = 0;
      let staleImplementedCount = 0;
      let lastScannedAt: number | null = null;
      for (const project of options.config.projects) {
        if (resolveAutotestRepoDir(project)) configured = true;
        const entry = cachedSummaries.get(project.id);
        if (!entry) continue;
        wakeupCount += entry.wakeupCount;
        deepAuditCount += entry.deepAuditCount;
        lightCheckCount += entry.lightCheckCount;
        inProgressCount += entry.inProgressCount;
        processedCount += entry.processedCount;
        staleImplementedCount += entry.staleImplementedCount;
        if (entry.lastScannedAt !== null && (lastScannedAt === null || entry.lastScannedAt > lastScannedAt)) {
          lastScannedAt = entry.lastScannedAt;
        }
      }
      return {
        configured,
        wakeupCount,
        deepAuditCount,
        lightCheckCount,
        inProgressCount,
        processedCount,
        staleImplementedCount,
        pendingTotal: wakeupCount + deepAuditCount + lightCheckCount,
        lastScannedAt,
        scanning: scanningProjects.size > 0,
      };
    },

    snapshot(opts) {
      return buildSnapshotResponse(opts);
    },

    async scan(rawPayload, access) {
      const parsed = bugToAutotestScanPayloadSchema.safeParse(rawPayload ?? {});
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        throw new Error(first ? `${first.path.join('.') || 'payload'}: ${first.message}` : '扫描参数校验失败');
      }
      const data = parsed.data;
      const project = data.projectId
        ? options.config.projects.find(p => p.id === data.projectId)
        : (options.config.projects.find(p => Boolean(resolveAutotestRepoDir(p))) ?? options.config.projects[0]);
      if (!project) {
        throw new Error(`未找到目标项目：${data.projectId ?? '(default)'}`);
      }
      const autotestRepo = resolveAutotestRepoDir(project);
      if (!autotestRepo) {
        throw new Error(`项目「${project.name}」目录下未找到 OpenTest-AutoTest 仓库`);
      }
      if (!existsSync(scriptPath)) {
        throw new Error(`未找到 bug-to-autotest 扫描脚本：${scriptPath}`);
      }
      if (scanningProjects.has(project.id)) {
        throw new Error(`项目「${project.name}」正在执行扫描，请稍候完成后再试`);
      }

      scanningProjects.add(project.id);
      lastErrors.delete(project.id);
      try {
        if (data.fetchOrigin !== false) {
          await runner('git', ['-C', autotestRepo, 'fetch', 'origin', 'main', '--quiet'], {
            timeoutMs: GIT_TIMEOUT_MS,
          }).catch(() => undefined);
        }

        const { ledger: ledgerRaw } = await readLedgerRaw(autotestRepo, runner);
        const sourceRepo = resolveSourceRepo(project, ledgerRaw);
        const args: string[] = [
          scriptPath,
          'scan',
          '--autotest-repo',
          autotestRepo,
          '--ledger-ref',
          'origin/main',
          '--repo',
          sourceRepo,
        ];
        if (data.mode === 'issues') {
          if (!data.issues || data.issues.length === 0) {
            throw new Error('按指定单号扫描时必须至少提供一个 Issue 编号');
          }
          args.push('--issues', data.issues.join(','));
        } else if (data.mode === 'all') {
          args.push('--limit', '3000');
          if (data.skipTimelineCheck !== false) {
            args.push('--skip-timeline-check');
          }
        } else {
          const days = data.days ?? 30;
          args.push('--days', String(days), '--limit', '500');
          if (data.skipTimelineCheck) {
            args.push('--skip-timeline-check');
          }
        }
        if (data.module) {
          args.push('--module', data.module);
        }

        const result = await runner(pythonBin, args, {
          cwd: autotestRepo,
          timeoutMs: SCAN_TIMEOUT_MS,
        });
        if (result.code !== 0) {
          throw new Error(`执行扫描脚本失败：${formatScanScriptError(result.stderr, result.stdout, result.code)}`);
        }
        const rawOutput = parseJsonFromStdout(result.stdout);
        const envelope: PersistedScanEnvelope = {
          version: 1,
          projectId: project.id,
          scannedAt: Date.now(),
          mode: data.mode,
          params: {
            ...(data.days !== undefined ? { days: data.days } : {}),
            ...(data.issues !== undefined ? { issues: data.issues } : {}),
            ...(data.module ? { module: data.module } : {}),
            ...(data.skipTimelineCheck !== undefined ? { skipTimelineCheck: data.skipTimelineCheck } : {}),
          },
          raw: rawOutput,
        };
        await atomicWriteJson(cachePathForProject(options.dataDir, project.id), envelope);
        options.onScanUpdated?.(project.id);
      } catch (error) {
        lastErrors.set(project.id, errorMessage(error));
        throw error;
      } finally {
        scanningProjects.delete(project.id);
      }

      return buildSnapshotResponse({
        projectId: project.id,
        editable: access.editable,
        readonlyReason: access.readonlyReason,
        store: access.store,
      });
    },
  };
}
