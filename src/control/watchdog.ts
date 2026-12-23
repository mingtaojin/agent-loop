import type { Config } from '../config.js';
import type {
  Task,
  WatchdogStallKind,
  WatchdogStallLevel,
  WatchdogStallState,
  WatchdogStatusSource,
  WatchdogStuckTool,
} from '../domain.js';
import type { ExecutionEvent, VisibleExecution } from '../execution-events.js';
import type { ExecutionRouter } from '../adapters/execution-router.js';
import type { ControlPlaneStore } from '../storage/index.js';
import type { KeyedLaneQueue, RuntimeLifecycle } from './lanes.js';
import type { OutboxDispatcher } from './outbox-dispatcher.js';
import type { ProjectCommandService } from './project-commands.js';

const TOOL_TEXT_MAX_LEN = 120;
const LABEL_MAX_LEN = 64;

const ACTIVITY_KINDS = new Set<ExecutionEvent['kind']>([
  'turn_start',
  'agent_start',
  'agent_delta',
  'agent_message',
  'tool_start',
  'tool_output',
  'tool_end',
  'plan_update',
]);

interface ActiveTurnTracker {
  threadId: string;
  turnId: string;
  lastActivityAt: number;
  frozenAt: number | null;
  openTools: Map<string, WatchdogStuckTool>;
}

interface TurnNotificationState {
  turnId: string;
  notifiedKeys: Set<string>;
  mirroredFeishuKeys: Set<string>;
  diagnosticKeys: Set<string>;
  interruptAttempted: boolean;
  interruptSucceeded: boolean;
  interruptFailedError: string | null;
  interruptInFlight: boolean;
}

export interface WatchdogOptions {
  now?: () => number;
  onWorkerInterrupted?: (taskId: string) => void;
}

export function formatWatchdogDuration(ms: number): string {
  const safeMs = Math.max(0, Math.floor(ms));
  if (safeMs < 60_000) {
    return `${Math.max(1, Math.floor(safeMs / 1_000))}s`;
  }
  const totalMinutes = Math.floor(safeMs / 60_000);
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
}

export function summarizeToolText(text: string): string {
  const firstNonEmpty = text
    .split(/\r?\n/)
    .map(line => line.replace(/\s+/g, ' ').trim())
    .find(line => line.length > 0);
  if (!firstNonEmpty) return '';
  if (firstNonEmpty.length <= TOOL_TEXT_MAX_LEN) return firstNonEmpty;
  return `${firstNonEmpty.slice(0, TOOL_TEXT_MAX_LEN - 1)}…`;
}

function compactLabel(label: string): string {
  const normalized = label.replace(/\s+/g, ' ').trim();
  if (!normalized) return '工具调用';
  if (normalized.length <= LABEL_MAX_LEN) return normalized;
  return `${normalized.slice(0, LABEL_MAX_LEN - 1)}…`;
}

function toolKey(event: Pick<ExecutionEvent, 'itemId' | 'label'>): string {
  const id = event.itemId?.trim();
  if (id) return id;
  return compactLabel(event.label);
}

function earliestTool(openTools: ReadonlyMap<string, WatchdogStuckTool>): WatchdogStuckTool | null {
  let earliest: WatchdogStuckTool | null = null;
  for (const tool of openTools.values()) {
    if (!earliest || tool.startedAt < earliest.startedAt) {
      earliest = tool;
    }
  }
  return earliest;
}

function formatClock(epochMs: number): string {
  const date = new Date(epochMs);
  if (Number.isNaN(date.getTime())) return '--:--';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function buildWarnMessage(
  kind: WatchdogStallKind,
  level: Extract<WatchdogStallLevel, 'warn' | 'hard_warn'>,
  idleMs: number,
  lastActivityAt: number,
  stuckTool: WatchdogStuckTool | null,
  hardReasonNote?: string,
): string {
  const dur = formatWatchdogDuration(idleMs);
  const clock = formatClock(lastActivityAt);
  if (level === 'hard_warn') {
    const note = hardReasonNote ?? '当前策略仅告警不自动中断';
    if (stuckTool) {
      const cmd = stuckTool.text ? `（${stuckTool.text}）` : '';
      return `已连续 ${dur} 无进展，工具「${stuckTool.label}」${cmd} 仍未结束（最近活动 ${clock}，${note}）。`;
    }
    return `已连续 ${dur} 无任何模型输出或工具活动（最近活动 ${clock}，超出硬超时阈值，${note}）。`;
  }
  if (kind === 'stuck_tool' && stuckTool) {
    const cmd = stuckTool.text ? `（${stuckTool.text}）` : '';
    return `工具「${stuckTool.label}」${cmd} 已持续 ${dur} 未返回结束事件（最近活动 ${clock}）。`;
  }
  return `已连续 ${dur} 无任何模型输出或工具活动（最近活动 ${clock}）。`;
}

function unfreezeTracker(tracker: ActiveTurnTracker, untilMs: number): void {
  if (tracker.frozenAt === null) return;
  const frozenAt = tracker.frozenAt;
  const delta = Math.max(0, untilMs - frozenAt);
  if (tracker.lastActivityAt <= frozenAt) {
    tracker.lastActivityAt = Math.min(untilMs, tracker.lastActivityAt + delta);
  }
  for (const tool of tracker.openTools.values()) {
    if (tool.startedAt <= frozenAt) {
      tool.startedAt = Math.min(untilMs, tool.startedAt + delta);
    }
  }
  tracker.frozenAt = null;
}

function buildInterruptMessage(
  idleMs: number,
  turnId: string,
  stuckTool: WatchdogStuckTool | null,
): string {
  const dur = formatWatchdogDuration(idleMs);
  if (stuckTool) {
    const cmd = stuckTool.text ? `（${stuckTool.text}）` : '';
    return `Watchdog 检测到连续 ${dur} 无进展（未结束工具「${stuckTool.label}」${cmd}），已自动中断回合 ${turnId}，等待协调者接管处理。`;
  }
  return `Watchdog 检测到连续 ${dur} 无任何活动，已自动中断回合 ${turnId}，等待协调者接管处理。`;
}

function shouldBumpRevision(prev: WatchdogStallState | undefined, next: WatchdogStallState): boolean {
  if (!prev) return true;
  if (prev.level !== next.level) return true;
  if (prev.kind !== next.kind) return true;
  if (prev.turnId !== next.turnId) return true;
  if (prev.threadId !== next.threadId) return true;
  if ((prev.stuckTool?.itemId ?? null) !== (next.stuckTool?.itemId ?? null)) return true;
  if (prev.interruptedAt !== next.interruptedAt) return true;
  return Math.floor(prev.idleMs / 60_000) !== Math.floor(next.idleMs / 60_000);
}

export class ControlPlaneWatchdog implements WatchdogStatusSource {
  private readonly now: () => number;
  private readonly onWorkerInterrupted: ((taskId: string) => void) | undefined;
  private readonly trackers = new Map<string, ActiveTurnTracker>();
  private readonly stalls = new Map<string, WatchdogStallState>();
  private readonly turnStates = new Map<string, TurnNotificationState>();
  private readonly inFlight = new Set<Promise<void>>();
  private rev = 0;

  constructor(
    private readonly config: Config,
    private readonly store: ControlPlaneStore,
    private readonly executionRouter: ExecutionRouter,
    private readonly projects: ProjectCommandService,
    private readonly outbox: OutboxDispatcher,
    private readonly lanes: KeyedLaneQueue,
    private readonly lifecycle: RuntimeLifecycle,
    private readonly reportProblem: (scope: string, error: unknown) => void,
    options?: WatchdogOptions,
  ) {
    this.now = options?.now ?? (() => Date.now());
    this.onWorkerInterrupted = options?.onWorkerInterrupted;
  }

  revision(): number {
    return this.rev;
  }

  get(taskId: string): WatchdogStallState | null {
    return this.stalls.get(taskId) ?? null;
  }

  snapshot(): ReadonlyMap<string, WatchdogStallState> {
    return new Map(this.stalls);
  }

  clearActor(taskId: string): void {
    this.trackers.delete(taskId);
    this.turnStates.delete(taskId);
    if (this.stalls.delete(taskId)) {
      this.rev++;
    }
  }

  recordEvent(taskId: string, event: ExecutionEvent): void {
    if (!this.config.watchdog.enabled) return;
    if (!event.threadId) return;
    if (event.turnId?.startsWith('reconciled:')) return;
    if (event.kind !== 'turn_end' && !ACTIVITY_KINDS.has(event.kind)) return;

    const task = this.store.actors.findTask(taskId);
    if (this.store.actors.isCompleted(taskId) || task?.status === 'paused') {
      this.clearActor(taskId);
      return;
    }
    const turnId = event.turnId ?? task?.turnId ?? null;
    if (!turnId) return;

    const existingStallBefore = this.stalls.get(taskId);
    const existingTurnState = this.turnStates.get(taskId);
    if (
      (existingStallBefore?.level === 'interrupted' && existingStallBefore.turnId === turnId)
      || (existingTurnState?.turnId === turnId && existingTurnState.interruptSucceeded)
    ) {
      return;
    }

    const eventTs = Number.isFinite(event.createdAt) ? event.createdAt : this.now();

    if (event.kind === 'turn_end') {
      this.trackers.delete(taskId);
      const existingStall = this.stalls.get(taskId);
      if (existingStall && !(existingStall.level === 'interrupted' && existingStall.turnId === turnId)) {
        this.stalls.delete(taskId);
        this.rev++;
      }
      return;
    }

    let tracker = this.trackers.get(taskId);
    if (!tracker || tracker.threadId !== event.threadId || tracker.turnId !== turnId) {
      if (event.kind === 'turn_start') {
        tracker = {
          threadId: event.threadId,
          turnId,
          lastActivityAt: eventTs,
          frozenAt: null,
          openTools: new Map(),
        };
        this.trackers.set(taskId, tracker);
      } else {
        tracker = this.seedTrackerFromHistory(taskId, event.threadId, turnId, eventTs);
      }
      if (this.stalls.delete(taskId)) {
        this.rev++;
      }
    }

    if (tracker.frozenAt !== null && (!task || task.requests.length === 0)) {
      unfreezeTracker(tracker, eventTs);
    }

    tracker.lastActivityAt = Math.max(tracker.lastActivityAt, eventTs);

    if (event.kind === 'tool_start') {
      const key = toolKey(event);
      tracker.openTools.set(key, {
        itemId: key,
        label: compactLabel(event.label),
        text: summarizeToolText(event.text),
        startedAt: eventTs,
      });
      const existingStall = this.stalls.get(taskId);
      if (existingStall) {
        if (existingStall.kind === 'inactivity' || existingStall.level === 'interrupted') {
          this.stalls.delete(taskId);
          this.rev++;
        } else if (existingStall.level === 'hard_warn') {
          const openTool = earliestTool(tracker.openTools);
          const stuckMs = openTool ? Math.max(0, eventTs - openTool.startedAt) : existingStall.idleMs;
          this.stalls.set(taskId, {
            ...existingStall,
            level: 'warn',
            lastActivityAt: tracker.lastActivityAt,
            idleMs: stuckMs,
            message: buildWarnMessage('stuck_tool', 'warn', stuckMs, tracker.lastActivityAt, openTool),
          });
          this.rev++;
        }
      }
      return;
    }

    if (event.kind === 'tool_end') {
      const key = toolKey(event);
      tracker.openTools.delete(key);
      const existingStall = this.stalls.get(taskId);
      if (existingStall) {
        const remaining = earliestTool(tracker.openTools);
        const remainingStuckMs = remaining ? Math.max(0, eventTs - remaining.startedAt) : 0;
        if (!remaining || remainingStuckMs < this.config.watchdog.stuckToolWarnMs) {
          this.stalls.delete(taskId);
          this.rev++;
        } else if (existingStall.stuckTool?.itemId !== remaining.itemId || existingStall.level === 'hard_warn') {
          this.stalls.set(taskId, {
            ...existingStall,
            kind: 'stuck_tool',
            level: 'warn',
            sinceAt: remaining.startedAt,
            lastActivityAt: tracker.lastActivityAt,
            idleMs: remainingStuckMs,
            stuckTool: remaining,
            message: buildWarnMessage(
              'stuck_tool',
              'warn',
              remainingStuckMs,
              tracker.lastActivityAt,
              remaining,
            ),
          });
          this.rev++;
        }
      }
      return;
    }

    const existingStall = this.stalls.get(taskId);
    if (existingStall) {
      if (existingStall.kind === 'inactivity' || existingStall.level === 'interrupted') {
        this.stalls.delete(taskId);
        this.rev++;
      } else if (existingStall.level === 'hard_warn') {
        const openTool = earliestTool(tracker.openTools);
        const stuckMs = openTool ? Math.max(0, eventTs - openTool.startedAt) : existingStall.idleMs;
        this.stalls.set(taskId, {
          ...existingStall,
          level: 'warn',
          lastActivityAt: tracker.lastActivityAt,
          idleMs: stuckMs,
          message: buildWarnMessage('stuck_tool', 'warn', stuckMs, tracker.lastActivityAt, openTool),
        });
        this.rev++;
      } else {
        this.stalls.set(taskId, {
          ...existingStall,
          lastActivityAt: tracker.lastActivityAt,
        });
      }
    }
  }

  async check(nowMs?: number): Promise<void> {
    if (this.lifecycle.isStopping()) return;
    const cfg = this.config.watchdog;
    if (!cfg.enabled) {
      this.trackers.clear();
      if (this.stalls.size > 0) {
        this.stalls.clear();
        this.rev++;
      }
      return;
    }

    const now = nowMs ?? this.now();
    const tasks = this.store.actors.tasks();
    const existingIds = new Set(tasks.map(task => task.id));

    for (const id of [...this.trackers.keys()]) {
      if (!existingIds.has(id)) this.trackers.delete(id);
    }
    for (const id of [...this.turnStates.keys()]) {
      if (!existingIds.has(id)) this.turnStates.delete(id);
    }
    let prunedStall = false;
    for (const id of [...this.stalls.keys()]) {
      if (!existingIds.has(id)) {
        this.stalls.delete(id);
        prunedStall = true;
      }
    }
    if (prunedStall) this.rev++;

    const pendingWork: Promise<void>[] = [];

    for (const task of tasks) {
      if (this.lifecycle.isStopping()) break;

      if (
        task.requests.length === 0
        && (task.status !== 'running' || task.executionStatus !== 'running' || !task.threadId || !task.turnId)
        && !this.trackers.has(task.id)
        && !this.stalls.has(task.id)
      ) {
        continue;
      }

      const isCompleted = this.store.actors.isCompleted(task.id);
      if (isCompleted || task.status === 'paused' || task.status === 'failed') {
        this.trackers.delete(task.id);
        this.clearStall(task.id);
        continue;
      }

      if (task.requests.length > 0) {
        this.clearStall(task.id);
        if (task.status === 'running' && task.executionStatus === 'running' && task.threadId && task.turnId) {
          const tracker = this.ensureTracker(task);
          if (tracker.frozenAt === null) {
            tracker.frozenAt = now;
          }
        } else {
          const existing = this.trackers.get(task.id);
          if (existing && existing.frozenAt === null) {
            existing.frozenAt = now;
          }
        }
        continue;
      }

      if (task.status !== 'running' || task.executionStatus !== 'running' || !task.threadId || !task.turnId) {
        this.trackers.delete(task.id);
        const existingStall = this.stalls.get(task.id);
        const keepInterrupted = Boolean(
          existingStall
          && existingStall.level === 'interrupted'
          && task.status === 'idle'
          && task.executionStatus === 'interrupted'
          && task.turnId === existingStall.turnId,
        );
        if (!keepInterrupted) {
          this.clearStall(task.id);
        }
        continue;
      }

      const tracker = this.ensureTracker(task);
      if (tracker.frozenAt !== null) {
        unfreezeTracker(tracker, now);
      }

      const openTool = earliestTool(tracker.openTools);
      const inactivityMs = Math.max(0, now - tracker.lastActivityAt);
      const stuckToolMs = openTool ? Math.max(0, now - openTool.startedAt) : 0;
      const inactivityWarned = inactivityMs >= cfg.inactivityWarnMs;
      const stuckToolWarned = openTool !== null && stuckToolMs >= cfg.stuckToolWarnMs;
      const hardTimedOut = inactivityMs >= cfg.hardTimeoutMs;

      if (!inactivityWarned && !stuckToolWarned && !hardTimedOut) {
        this.clearStall(task.id);
        continue;
      }

      const kind: WatchdogStallKind = stuckToolWarned ? 'stuck_tool' : 'inactivity';
      const sinceAt = stuckToolWarned && openTool ? openTool.startedAt : tracker.lastActivityAt;
      const idleMs = stuckToolWarned ? stuckToolMs : inactivityMs;
      const role = this.store.actors.membership(task.id)?.role ?? null;
      const turnState = this.turnStateFor(task.id, task.turnId);

      if (!hardTimedOut) {
        const message = buildWarnMessage(kind, 'warn', idleMs, tracker.lastActivityAt, openTool);
        this.upsertStall(task, {
          taskId: task.id,
          threadId: task.threadId,
          turnId: task.turnId,
          kind,
          level: 'warn',
          sinceAt,
          lastActivityAt: tracker.lastActivityAt,
          detectedAt: this.stalls.get(task.id)?.detectedAt ?? now,
          idleMs,
          stuckTool: openTool ? { ...openTool } : null,
          interruptedAt: null,
          message,
        });

        const warnKey = `warn:${kind}`;
        if (!turnState.notifiedKeys.has(warnKey)) {
          turnState.notifiedKeys.add(warnKey);
          this.projects.observe(task, `watchdog:stalled:${task.turnId}:${kind}`, message, 'execution_status');
        }
        if (cfg.mirrorWarnToFeishu && !turnState.mirroredFeishuKeys.has(warnKey)) {
          turnState.mirroredFeishuKeys.add(warnKey);
          const mirrorWork = this.mirrorToCoordinatorFeishu(
            task,
            `【看门狗预警】Actor ${task.id}（${kind === 'stuck_tool' ? '工具卡顿' : '无活动'}）\n${message}`,
            `watchdog:warn:${task.id}:${task.turnId}:${kind}`,
          );
          if (mirrorWork) pendingWork.push(mirrorWork);
        }
        continue;
      }

      if (cfg.hardAction === 'warn_only' || role !== 'worker') {
        const message = buildWarnMessage(kind, 'hard_warn', inactivityMs, tracker.lastActivityAt, openTool);
        this.upsertStall(task, {
          taskId: task.id,
          threadId: task.threadId,
          turnId: task.turnId,
          kind,
          level: 'hard_warn',
          sinceAt,
          lastActivityAt: tracker.lastActivityAt,
          detectedAt: this.stalls.get(task.id)?.detectedAt ?? now,
          idleMs: Math.max(idleMs, inactivityMs),
          stuckTool: openTool ? { ...openTool } : null,
          interruptedAt: null,
          message,
        });

        if (role === 'worker' && !turnState.notifiedKeys.has('hard_warn')) {
          turnState.notifiedKeys.add('hard_warn');
          this.projects.observe(task, `watchdog:hard_warn:${task.turnId}`, message, 'execution_status');
        }
        if (!turnState.diagnosticKeys.has('hard_warn')) {
          turnState.diagnosticKeys.add('hard_warn');
          this.store.diagnostic(`watchdog:${task.id}`, message);
        }
        if (cfg.mirrorWarnToFeishu && !turnState.mirroredFeishuKeys.has('hard_warn')) {
          turnState.mirroredFeishuKeys.add('hard_warn');
          const mirrorWork = this.mirrorToCoordinatorFeishu(
            task,
            `【看门狗严重卡顿】Actor ${task.id}（${role === 'coordinator' ? '协调者' : 'Worker'}）\n${message}`,
            `watchdog:hard_warn:${task.id}:${task.turnId}`,
          );
          if (mirrorWork) pendingWork.push(mirrorWork);
        }
        continue;
      }

      if (turnState.interruptInFlight) {
        continue;
      }

      if (turnState.interruptAttempted) {
        if (!turnState.interruptSucceeded) {
          const reasonNote = turnState.interruptFailedError
            ? `自动中断尝试失败（${turnState.interruptFailedError}），已停止重复中断，请人工或协调者介入`
            : '自动中断未完成，请人工或协调者介入';
          const message = buildWarnMessage(kind, 'hard_warn', inactivityMs, tracker.lastActivityAt, openTool, reasonNote);
          this.upsertStall(task, {
            taskId: task.id,
            threadId: task.threadId,
            turnId: task.turnId,
            kind,
            level: 'hard_warn',
            sinceAt,
            lastActivityAt: tracker.lastActivityAt,
            detectedAt: this.stalls.get(task.id)?.detectedAt ?? now,
            idleMs: Math.max(idleMs, inactivityMs),
            stuckTool: openTool ? { ...openTool } : null,
            interruptedAt: null,
            message,
          });
        }
        continue;
      }

      if (this.lanes.has(task.id)) {
        const message = buildWarnMessage(kind, 'hard_warn', inactivityMs, tracker.lastActivityAt, openTool, '任务通道忙碌，待下轮执行自动中断');
        this.upsertStall(task, {
          taskId: task.id,
          threadId: task.threadId,
          turnId: task.turnId,
          kind,
          level: 'hard_warn',
          sinceAt,
          lastActivityAt: tracker.lastActivityAt,
          detectedAt: this.stalls.get(task.id)?.detectedAt ?? now,
          idleMs: Math.max(idleMs, inactivityMs),
          stuckTool: openTool ? { ...openTool } : null,
          interruptedAt: null,
          message,
        });
        continue;
      }

      turnState.interruptInFlight = true;
      const expectedThreadId = task.threadId;
      const expectedTurnId = task.turnId;
      const work = this.trackInFlight(
        this.lanes.run(task.id, async () => {
          try {
            await this.executeHardInterrupt(task.id, expectedThreadId, expectedTurnId, kind, now, turnState);
          } catch (error) {
            this.reportProblem(`watchdog:${task.id}`, error);
          } finally {
            turnState.interruptInFlight = false;
          }
        }),
      );
      pendingWork.push(work);
    }

    if (pendingWork.length > 0) {
      await Promise.allSettled(pendingWork);
    }
  }

  async drain(): Promise<void> {
    if (this.inFlight.size === 0) return;
    await Promise.allSettled([...this.inFlight]);
  }

  private async executeHardInterrupt(
    taskId: string,
    expectedThreadId: string,
    expectedTurnId: string,
    kind: WatchdogStallKind,
    checkNow: number,
    turnState: TurnNotificationState,
  ): Promise<void> {
    if (this.lifecycle.isStopping()) return;
    if (!this.config.watchdog.enabled || this.config.watchdog.hardAction !== 'interrupt_and_report') return;
    if (turnState.interruptAttempted) return;
    if (this.store.actors.membership(taskId)?.role !== 'worker') return;
    if (this.store.actors.isCompleted(taskId)) return;

    const latest = this.store.actors.findTask(taskId);
    if (!latest) return;
    if (latest.status !== 'running' || latest.executionStatus !== 'running') return;
    if (latest.threadId !== expectedThreadId || latest.turnId !== expectedTurnId) return;
    if (latest.requests.length > 0) return;

    const tracker = this.trackers.get(taskId);
    if (!tracker || tracker.threadId !== expectedThreadId || tracker.turnId !== expectedTurnId) return;
    if (tracker.frozenAt !== null) return;

    const inactivityMs = Math.max(0, checkNow - tracker.lastActivityAt);
    if (inactivityMs < this.config.watchdog.hardTimeoutMs) return;

    const openTool = earliestTool(tracker.openTools);
    const sinceAt = kind === 'stuck_tool' && openTool ? openTool.startedAt : tracker.lastActivityAt;
    const interruptMessage = buildInterruptMessage(inactivityMs, expectedTurnId, openTool);

    turnState.interruptAttempted = true;
    try {
      await this.executionRouter.interrupt({ threadId: expectedThreadId, turnId: expectedTurnId });
    } catch (error) {
      const errText = error instanceof Error ? error.message : String(error);
      turnState.interruptFailedError = errText;
      this.reportProblem(`watchdog:${taskId}`, error);
      const reasonNote = `自动中断尝试失败（${errText}），已停止重复中断，请人工或协调者介入`;
      const fallbackMessage = buildWarnMessage(kind, 'hard_warn', inactivityMs, tracker.lastActivityAt, openTool, reasonNote);
      this.upsertStall(latest, {
        taskId,
        threadId: expectedThreadId,
        turnId: expectedTurnId,
        kind,
        level: 'hard_warn',
        sinceAt,
        lastActivityAt: tracker.lastActivityAt,
        detectedAt: this.stalls.get(taskId)?.detectedAt ?? checkNow,
        idleMs: inactivityMs,
        stuckTool: openTool ? { ...openTool } : null,
        interruptedAt: null,
        message: fallbackMessage,
      });
      if (!turnState.notifiedKeys.has('interrupt_failed')) {
        turnState.notifiedKeys.add('interrupt_failed');
        this.projects.observe(latest, `watchdog:interrupt_failed:${expectedTurnId}`, fallbackMessage, 'execution_status');
      }
      if (this.config.watchdog.mirrorWarnToFeishu && !turnState.mirroredFeishuKeys.has('interrupt_failed')) {
        turnState.mirroredFeishuKeys.add('interrupt_failed');
        const mirrorWork = this.mirrorToCoordinatorFeishu(
          latest,
          `【看门狗自动中断失败】Worker ${taskId}\n${fallbackMessage}`,
          `watchdog:interrupt_failed:${taskId}:${expectedTurnId}`,
        );
        if (mirrorWork) await mirrorWork;
      }
      return;
    }

    turnState.interruptSucceeded = true;

    const afterInterrupt = this.store.actors.findTask(taskId);
    if (
      !afterInterrupt
      || this.store.actors.isCompleted(taskId)
      || afterInterrupt.threadId !== expectedThreadId
      || afterInterrupt.turnId !== expectedTurnId
    ) {
      this.trackers.delete(taskId);
      return;
    }

    afterInterrupt.status = 'idle';
    afterInterrupt.executionStatus = 'interrupted';
    afterInterrupt.lastHandledTurnId = expectedTurnId;
    afterInterrupt.reason = interruptMessage;
    afterInterrupt.updatedAt = checkNow;
    this.store.actors.saveTask(afterInterrupt);

    this.trackers.delete(taskId);
    this.upsertStall(afterInterrupt, {
      taskId,
      threadId: expectedThreadId,
      turnId: expectedTurnId,
      kind,
      level: 'interrupted',
      sinceAt,
      lastActivityAt: tracker.lastActivityAt,
      detectedAt: this.stalls.get(taskId)?.detectedAt ?? checkNow,
      idleMs: inactivityMs,
      stuckTool: openTool ? { ...openTool } : null,
      interruptedAt: checkNow,
      message: interruptMessage,
    });

    this.store.diagnostic(`watchdog:${taskId}`, interruptMessage);
    this.projects.observe(afterInterrupt, `watchdog:interrupted:${expectedTurnId}`, interruptMessage, 'execution_status');
    try {
      this.onWorkerInterrupted?.(taskId);
    } catch (error) {
      this.reportProblem(`watchdog:slot-release:${taskId}`, error);
    }

    if (this.config.watchdog.mirrorWarnToFeishu && !turnState.mirroredFeishuKeys.has('interrupted')) {
      turnState.mirroredFeishuKeys.add('interrupted');
      const mirrorWork = this.mirrorToCoordinatorFeishu(
        afterInterrupt,
        `【看门狗已自动中断】Worker ${taskId}\n${interruptMessage}`,
        `watchdog:interrupted:${taskId}:${expectedTurnId}`,
      );
      if (mirrorWork) await mirrorWork;
    }
  }

  private ensureTracker(task: Task): ActiveTurnTracker {
    const threadId = task.threadId!;
    const turnId = task.turnId!;
    const existing = this.trackers.get(task.id);
    if (existing && existing.threadId === threadId && existing.turnId === turnId) {
      return existing;
    }
    return this.seedTrackerFromHistory(task.id, threadId, turnId, task.updatedAt);
  }

  private seedTrackerFromHistory(
    taskId: string,
    threadId: string,
    turnId: string,
    fallbackActivityAt: number,
  ): ActiveTurnTracker {
    const persisted = this.store.actors.readExecutionEvents(taskId, { threadId });
    const matching = selectCurrentTurnEvents(persisted, turnId);
    let lastActivityAt = fallbackActivityAt;
    const openTools = new Map<string, WatchdogStuckTool>();

    if (matching.length > 0) {
      const numericTimes = matching
        .map(item => item.createdAt)
        .filter((ts): ts is number => typeof ts === 'number' && Number.isFinite(ts));
      if (numericTimes.length > 0) {
        lastActivityAt = Math.max(...numericTimes);
      }
      const hasTurnEnd = matching.some(item => item.kind === 'turn_end');
      if (!hasTurnEnd) {
        for (const item of matching) {
          if (item.kind !== 'tool_start') continue;
          const label = compactLabel(item.label);
          const mapKey = item.itemId?.trim() || label;
          const itemId = item.itemId?.trim() || item.key;
          const startedAt = typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)
            ? item.createdAt
            : lastActivityAt;
          openTools.set(mapKey, {
            itemId,
            label,
            text: summarizeToolText(item.text),
            startedAt,
          });
        }
      }
    }

    const tracker: ActiveTurnTracker = {
      threadId,
      turnId,
      lastActivityAt,
      frozenAt: null,
      openTools,
    };
    this.trackers.set(taskId, tracker);
    return tracker;
  }

  private turnStateFor(taskId: string, turnId: string): TurnNotificationState {
    const existing = this.turnStates.get(taskId);
    if (existing && existing.turnId === turnId) {
      return existing;
    }
    const created: TurnNotificationState = {
      turnId,
      notifiedKeys: new Set(),
      mirroredFeishuKeys: new Set(),
      diagnosticKeys: new Set(),
      interruptAttempted: false,
      interruptSucceeded: false,
      interruptFailedError: null,
      interruptInFlight: false,
    };
    this.turnStates.set(taskId, created);
    return created;
  }

  private upsertStall(_task: Task, next: WatchdogStallState): void {
    const prev = this.stalls.get(next.taskId);
    this.stalls.set(next.taskId, next);
    if (shouldBumpRevision(prev, next)) {
      this.rev++;
    }
  }

  private clearStall(taskId: string): void {
    if (this.stalls.delete(taskId)) {
      this.rev++;
    }
  }

  private mirrorToCoordinatorFeishu(task: Task, text: string, key: string): Promise<void> | null {
    const member = this.store.actors.membership(task.id);
    if (!member) return null;
    const coordinatorId = member.role === 'coordinator'
      ? task.id
      : this.store.actors.coordinatorIdForProject(member.projectId);
    if (!coordinatorId) return null;
    const coordinator = this.store.actors.findTask(coordinatorId);
    if (!coordinator || !coordinator.chatId) return null;
    if (this.store.actors.membership(coordinator.id)?.role !== 'coordinator') return null;

    this.outbox.notify(coordinator, text, key);
    if (this.lanes.has(coordinator.id) || this.lifecycle.isStopping()) {
      return null;
    }
    return this.trackInFlight(
      this.lanes.run(coordinator.id, async () => {
        try {
          const latestCoord = this.store.actors.findTask(coordinator.id);
          if (latestCoord && latestCoord.chatId) {
            await this.outbox.flush(latestCoord);
          }
        } catch (error) {
          this.reportProblem(`watchdog:feishu:${coordinator.id}`, error);
        }
      }),
    );
  }

  private trackInFlight(promise: Promise<void>): Promise<void> {
    this.inFlight.add(promise);
    const cleanup = () => { this.inFlight.delete(promise); };
    void promise.then(cleanup, cleanup);
    return promise;
  }
}

function selectCurrentTurnEvents(events: readonly VisibleExecution[], turnId: string): VisibleExecution[] {
  const exact = events.filter(item => item.turnId === turnId);
  if (exact.length > 0) return exact;
  const latest = events.at(-1);
  if (latest && latest.turnId === null) {
    return [latest];
  }
  return [];
}
