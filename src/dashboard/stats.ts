import type { ProjectDeliveryQueueSnapshot } from './delivery-queue.js';
import type { BusinessTaskCard, DashboardDecision, ProjectTaskCard } from './reader.js';

export type StatsRangeKey = 'today' | '7d' | '30d';

export interface StatsTrendPoint {
  label: string;
  delivered: number;
  intervened: number;
  failed: number;
}

export interface StatsModelRow {
  key: string;
  label: string;
  runs: number;
  avgDurationMs: number;
  sharePct: number;
}

export interface StatsNodeRow {
  node: string;
  runs: number;
  successRatePct: number;
  avgDurationMs: number;
  stallCount: number;
  healthy: boolean;
}

export interface StatsAttributionRow {
  cause: string;
  count: number;
  pct: number;
}

export interface DashboardStatsBucket {
  range: StatsRangeKey;
  deliveredCount: number;
  activeCount: number;
  pendingBatchCount: number;
  openDecisionCount: number;
  p50DurationMs: number;
  p90DurationMs: number;
  firstPassRatePct: number;
  stallCount: number;
  reassignCount: number;
  avgDecisionResponseMs: number;
  decisionBreakdown: {
    recommendedPct: number;
    customPct: number;
    otherPct: number;
    totalResolved: number;
  };
  channelBreakdown: {
    localWebPct: number;
    feishuPct: number;
  };
  lifecycleBreakdown: {
    deliveredPct: number;
    runningPct: number;
    queuedPct: number;
    attentionPct: number;
    failedPct: number;
  };
  trend: StatsTrendPoint[];
  models: StatsModelRow[];
  nodes: StatsNodeRow[];
  stallAttribution: StatsAttributionRow[];
}

export interface DashboardStatsSnapshot {
  generatedAt: number;
  buckets: Record<StatsRangeKey, DashboardStatsBucket>;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

function classifyStallCause(worker: ProjectTaskCard): string {
  const detail = [
    worker.watchdog?.message ?? '',
    worker.watchdog?.stuckTool?.label ?? '',
    worker.watchdog?.stuckTool?.text ?? '',
    worker.recovery.lastError ?? '',
    worker.reason ?? '',
  ].join(' ').toLowerCase();
  if (/playwright|webgl|canvas|display|screen|headed|锁屏|桌面/.test(detail)) return '远端桌面/渲染合成静默';
  if (/driver|audio|0xc000|virtual|声卡|驱动|usb|port|端口/.test(detail)) return '设备驱动或端口异常';
  if (worker.watchdog?.kind === 'stuck_tool' || /timeout|超时|stuck/.test(detail)) return '工具命令长耗时无输出';
  if (/lock|busy|slot|并发|竞争/.test(detail)) return '资源锁或节点槽位竞争';
  return '其他执行异常或超时';
}

function buildBucket(
  range: StatsRangeKey,
  sinceMs: number,
  nowMs: number,
  tasks: readonly ProjectTaskCard[],
  businessTasks: readonly BusinessTaskCard[],
  openDecisions: readonly DashboardDecision[],
  recentDecisions: readonly DashboardDecision[],
  deliveryQueues: readonly ProjectDeliveryQueueSnapshot[],
): DashboardStatsBucket {
  const workers = tasks.filter(t => t.role === 'worker');
  const inWindowWorkers = workers.filter(w => Math.max(w.updatedAt, w.createdAt) >= sinceMs);
  const inWindowBiz = businessTasks.filter(b => b.updatedAt >= sinceMs || b.lifecycle.kind === 'active');
  const inWindowDecisions = recentDecisions.filter(d => (d.resolvedAt ?? d.updatedAt) >= sinceMs);

  const deliveredBiz = inWindowBiz.filter(b => b.lifecycle.kind === 'historical' && b.lifecycle.outcome === 'delivered');
  const deliveredWorkers = inWindowWorkers.filter(w => w.completion.kind === 'completed' && w.completion.outcome === 'delivered');
  const deliveredCount = deliveredBiz.length > 0 ? deliveredBiz.length : deliveredWorkers.length;

  const activeCount = businessTasks.filter(b => b.lifecycle.kind === 'active').length;
  const pendingBatchCount = deliveryQueues.reduce((sum, q) => sum + q.totalPendingCount, 0);

  const durations: number[] = [];
  for (const w of inWindowWorkers) {
    const endAt = w.completion.kind === 'completed' ? w.completion.at : (w.operational.status === 'running' ? nowMs : w.updatedAt);
    const dur = Math.max(0, endAt - w.createdAt);
    if (dur > 0 && dur < 7 * DAY_MS) durations.push(dur);
  }
  const p50DurationMs = percentile(durations, 50);
  const p90DurationMs = percentile(durations, 90);

  const reassignCount = inWindowWorkers.filter(w => Boolean(w.dispatchContext?.predecessor)).length;
  const stallWorkers = inWindowWorkers.filter(w => Boolean(w.watchdog) || w.operational.status === 'failed');
  const stallCount = stallWorkers.length;
  const completedTotal = inWindowWorkers.filter(w => w.completion.kind === 'completed').length;
  const cleanDelivered = inWindowWorkers.filter(
    w => w.completion.kind === 'completed' && w.completion.outcome === 'delivered' && !w.dispatchContext?.predecessor,
  ).length;
  const firstPassRatePct = completedTotal > 0
    ? Math.round((cleanDelivered / completedTotal) * 1000) / 10
    : (inWindowWorkers.length > 0 ? Math.round(((inWindowWorkers.length - stallCount) / inWindowWorkers.length) * 1000) / 10 : 100);

  // Decision response & breakdown
  const resolvedDecs = inWindowDecisions.filter(d => d.status === 'resolved');
  const respDurations = resolvedDecs
    .map(d => (d.resolvedAt !== null ? Math.max(0, d.resolvedAt - d.createdAt) : 0))
    .filter(ms => ms > 0 && ms < 7 * DAY_MS);
  const avgDecisionResponseMs = respDurations.length > 0
    ? Math.round(respDurations.reduce((a, b) => a + b, 0) / respDurations.length)
    : 0;

  let recCnt = 0;
  let customCnt = 0;
  let webCnt = 0;
  let feishuCnt = 0;
  for (const d of resolvedDecs) {
    if (d.resolutionAction === 'approve_with_edits' || (!d.resolutionOption && Boolean(d.resolutionNote?.trim()))) {
      customCnt += 1;
    } else if (d.resolutionAction === 'approve') {
      recCnt += 1;
    }
    const ch = (d.resolvedChannel ?? '').toLowerCase();
    if (ch.includes('feishu')) feishuCnt += 1;
    else webCnt += 1;
  }
  const decTotal = resolvedDecs.length;
  const recommendedPct = decTotal > 0 ? Math.round((recCnt / decTotal) * 100) : 0;
  const customPct = decTotal > 0 ? Math.round((customCnt / decTotal) * 100) : 0;
  const otherPct = decTotal > 0 ? Math.max(0, 100 - recommendedPct - customPct) : 0;
  const localWebPct = decTotal > 0 ? Math.round((webCnt / decTotal) * 100) : 100;
  const feishuPct = decTotal > 0 ? Math.max(0, 100 - localWebPct) : 0;

  // Lifecycle distribution across all business tasks
  const totalBiz = Math.max(1, businessTasks.length);
  const lcDelivered = businessTasks.filter(b => b.lifecycle.kind === 'historical').length;
  const lcRunning = businessTasks.filter(b => b.lifecycle.kind === 'active' && b.rollup.status === 'running').length;
  const lcQueued = businessTasks.filter(b => b.lifecycle.kind === 'active' && b.deliveryState === 'queued').length;
  const lcAttention = businessTasks.filter(b => b.lifecycle.kind === 'active' && b.rollup.status === 'attention').length;
  const lcFailed = businessTasks.filter(b => b.lifecycle.kind === 'active' && b.rollup.status === 'failed').length;
  const lcSum = Math.max(1, lcDelivered + lcRunning + lcQueued + lcAttention + lcFailed);

  // Trend buckets
  const trend: StatsTrendPoint[] = [];
  const bucketCount = range === 'today' ? 6 : range === '7d' ? 7 : 4;
  const spanMs = range === 'today' ? 4 * 3600_000 : range === '7d' ? DAY_MS : 7 * DAY_MS;
  for (let i = bucketCount - 1; i >= 0; i--) {
    const bEnd = nowMs - i * spanMs;
    const bStart = bEnd - spanMs;
    const d = new Date(bEnd);
    const label = range === 'today'
      ? `${String(d.getHours()).padStart(2, '0')}:00`
      : range === '7d'
        ? (i === 0 ? '今日' : `${d.getMonth() + 1}/${d.getDate()}`)
        : (i === 0 ? '本周' : `W-${i}`);
    const ok = inWindowWorkers.filter(w => {
      const at = w.completion.kind === 'completed' ? w.completion.at : 0;
      return at >= bStart && at < bEnd && w.completion.kind === 'completed' && w.completion.outcome === 'delivered';
    }).length;
    const hitl = inWindowDecisions.filter(dec => {
      const at = dec.resolvedAt ?? dec.createdAt;
      return at >= bStart && at < bEnd;
    }).length;
    const fail = inWindowWorkers.filter(w => {
      const at = w.updatedAt;
      return at >= bStart && at < bEnd && (w.operational.status === 'failed' || Boolean(w.watchdog));
    }).length;
    trend.push({ label, delivered: ok, intervened: hitl, failed: fail });
  }

  // Model & backend breakdown
  const modelMap = new Map<string, { label: string; runs: number; totalDur: number }>();
  for (const w of inWindowWorkers) {
    const backend = w.execution?.backend ?? w.threadBackend ?? 'unknown';
    const model = w.execution?.model ?? 'default';
    const key = `${backend}:${model}`;
    const label = `${backend.toUpperCase()} · ${model}`;
    const endAt = w.completion.kind === 'completed' ? w.completion.at : (w.operational.status === 'running' ? nowMs : w.updatedAt);
    const dur = Math.max(0, endAt - w.createdAt);
    const prev = modelMap.get(key) ?? { label, runs: 0, totalDur: 0 };
    prev.runs += 1;
    prev.totalDur += dur;
    modelMap.set(key, prev);
  }
  const totalRuns = Math.max(1, inWindowWorkers.length);
  const models: StatsModelRow[] = [...modelMap.entries()]
    .map(([key, v]) => ({
      key,
      label: v.label,
      runs: v.runs,
      avgDurationMs: Math.round(v.totalDur / Math.max(1, v.runs)),
      sharePct: Math.max(1, Math.round((v.runs / totalRuns) * 100)),
    }))
    .sort((a, b) => b.runs - a.runs)
    .slice(0, 6);

  // Node reliability breakdown
  const nodeMap = new Map<string, { runs: number; ok: number; totalDur: number; stalls: number }>();
  for (const w of inWindowWorkers) {
    const node = (w.threadNode && w.threadNode !== 'local')
      ? w.threadNode
      : (w.execution?.node ?? w.threadNode ?? 'local');
    const endAt = w.completion.kind === 'completed' ? w.completion.at : (w.operational.status === 'running' ? nowMs : w.updatedAt);
    const dur = Math.max(0, endAt - w.createdAt);
    const prev = nodeMap.get(node) ?? { runs: 0, ok: 0, totalDur: 0, stalls: 0 };
    prev.runs += 1;
    prev.totalDur += dur;
    const hasProblem = Boolean(w.watchdog) || w.operational.status === 'failed' || (w.completion.kind === 'completed' && w.completion.outcome === 'terminated');
    if (hasProblem) prev.stalls += 1;
    else prev.ok += 1;
    nodeMap.set(node, prev);
  }
  const nodes: StatsNodeRow[] = [...nodeMap.entries()]
    .map(([node, v]) => {
      const rate = Math.round((v.ok / Math.max(1, v.runs)) * 1000) / 10;
      return {
        node: node === 'local' ? '本地' : node,
        runs: v.runs,
        successRatePct: rate,
        avgDurationMs: Math.round(v.totalDur / Math.max(1, v.runs)),
        stallCount: v.stalls,
        healthy: rate >= 80 && v.stalls <= 1,
      };
    })
    .sort((a, b) => b.runs - a.runs);

  // Stall attribution
  const causeMap = new Map<string, number>();
  for (const w of stallWorkers) {
    const cause = classifyStallCause(w);
    causeMap.set(cause, (causeMap.get(cause) ?? 0) + 1);
  }
  const totalStalls = Math.max(1, stallWorkers.length);
  const stallAttribution: StatsAttributionRow[] = [...causeMap.entries()]
    .map(([cause, count]) => ({ cause, count, pct: Math.round((count / totalStalls) * 100) }))
    .sort((a, b) => b.count - a.count);

  return {
    range,
    deliveredCount,
    activeCount,
    pendingBatchCount,
    openDecisionCount: openDecisions.length,
    p50DurationMs,
    p90DurationMs,
    firstPassRatePct,
    stallCount,
    reassignCount,
    avgDecisionResponseMs,
    decisionBreakdown: {
      recommendedPct,
      customPct,
      otherPct,
      totalResolved: decTotal,
    },
    channelBreakdown: {
      localWebPct,
      feishuPct,
    },
    lifecycleBreakdown: {
      deliveredPct: Math.round((lcDelivered / lcSum) * 100),
      runningPct: Math.round((lcRunning / lcSum) * 100),
      queuedPct: Math.round((lcQueued / lcSum) * 100),
      attentionPct: Math.round((lcAttention / lcSum) * 100),
      failedPct: Math.round((lcFailed / lcSum) * 100),
    },
    trend,
    models,
    nodes,
    stallAttribution,
  };
}

export function buildDashboardStats(input: {
  nowMs: number;
  tasks: readonly ProjectTaskCard[];
  businessTasks: readonly BusinessTaskCard[];
  openDecisions: readonly DashboardDecision[];
  recentDecisions: readonly DashboardDecision[];
  deliveryQueues: readonly ProjectDeliveryQueueSnapshot[];
}): DashboardStatsSnapshot {
  const { nowMs, tasks, businessTasks, openDecisions, recentDecisions, deliveryQueues } = input;
  const startOfToday = new Date(nowMs);
  startOfToday.setHours(0, 0, 0, 0);
  return {
    generatedAt: nowMs,
    buckets: {
      today: buildBucket('today', startOfToday.getTime(), nowMs, tasks, businessTasks, openDecisions, recentDecisions, deliveryQueues),
      '7d': buildBucket('7d', nowMs - 7 * DAY_MS, nowMs, tasks, businessTasks, openDecisions, recentDecisions, deliveryQueues),
      '30d': buildBucket('30d', nowMs - 30 * DAY_MS, nowMs, tasks, businessTasks, openDecisions, recentDecisions, deliveryQueues),
    },
  };
}
