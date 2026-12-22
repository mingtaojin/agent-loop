import { randomUUID } from 'node:crypto';
import type { Config } from '../config.js';
import { errorMessage } from '../domain.js';
import { isSupportedExecutionBackend, supportedExecutionBackends, type ExecutionBackend, type ReasoningEffort } from '../execution.js';
import type { ExecutionEvent } from '../execution-events.js';
import type { ExecutionRouter } from '../adapters/execution-router.js';
import type { ControlPlaneEventInput } from '../dashboard/live-execution.js';
import type {
  CreateSideThreadInput,
  SendSideThreadMessageInput,
  SideThreadMessage,
  SideThreadSnapshot,
} from '../ports.js';
import type { ControlPlaneStore } from '../storage/index.js';
import type { ProjectCommandService } from './project-commands.js';

const MAX_TOTAL_SIDE_THREADS = 32;
const MAX_SCOPE_SIDE_THREADS = 8;
const MAX_CONTEXT_CHARS = 16_384;
const MAX_MESSAGE_CHARS = 32_768;

interface SideThreadRecord {
  id: string;
  scopeKey: string;
  projectId: string | null;
  anchorLabel: string;
  contextSummary: string;
  cwd: string;
  status: 'idle' | 'running' | 'error';
  error: string | null;
  backend: ExecutionBackend;
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  threadId: string | null;
  activeTurnId: string | null;
  activeAssistantMessageId: string | null;
  createdAt: number;
  updatedAt: number;
  messages: SideThreadMessage[];
}

export interface SideThreadManagerDeps {
  config: Config;
  store: ControlPlaneStore;
  projects: ProjectCommandService;
  executionRouter: ExecutionRouter;
  publishControlEvent: (event: ControlPlaneEventInput) => void;
  isStopping: () => boolean;
}

function buildSideThreadInstructions(anchorLabel: string, contextSummary: string): string {
  const trimmedSummary = contextSummary.trim().slice(0, MAX_CONTEXT_CHARS);
  return [
    'You are an isolated, ephemeral, READ-ONLY side-thread assistant inside Agent Loop.',
    'Hard rules:',
    '- NEVER edit, create, or delete files, run mutating commands, or trigger external side effects.',
    '- NEVER attempt to call project actions, send group messages, dispatch workers, or modify persistent state.',
    '- Answer the operator concisely in the language they use, grounded in the snapshot below and strictly read-only inspection when needed.',
    '- This conversation does not interrupt or alter the primary thread or its mailbox.',
    '',
    `Anchor: ${anchorLabel}`,
    trimmedSummary ? `Primary thread snapshot:\n${trimmedSummary}` : 'Primary thread snapshot: (none provided)',
  ].join('\n');
}

function toSnapshot(record: SideThreadRecord): SideThreadSnapshot {
  return {
    id: record.id,
    scopeKey: record.scopeKey,
    projectId: record.projectId,
    anchorLabel: record.anchorLabel,
    status: record.status,
    error: record.error,
    backend: record.backend,
    model: record.model,
    reasoningEffort: record.reasoningEffort,
    readOnly: true,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    messages: record.messages.map(message => ({ ...message })),
  };
}

export class SideThreadManager {
  private readonly records = new Map<string, SideThreadRecord>();
  private readonly byExecutionThread = new Map<string, string>();

  constructor(private readonly deps: SideThreadManagerDeps) {}

  list(scopeKey?: string): SideThreadSnapshot[] {
    const items = [...this.records.values()]
      .filter(record => !scopeKey || record.scopeKey === scopeKey)
      .sort((a, b) => a.createdAt - b.createdAt);
    return items.map(toSnapshot);
  }

  hasExecutionThread(threadId: string): boolean {
    return this.byExecutionThread.has(threadId);
  }

  async create(input: CreateSideThreadInput): Promise<SideThreadSnapshot> {
    if (this.deps.isStopping()) throw new Error('Agent Loop is closing');
    const resolved = this.resolveTargetContext(input.taskId, input.projectId);
    const profile = this.resolveExecutionProfile(input.taskId);
    this.evictIfNeeded(input.scopeKey);

    const now = Date.now();
    const record: SideThreadRecord = {
      id: `side:${randomUUID()}`,
      scopeKey: input.scopeKey.trim(),
      projectId: resolved.projectId,
      anchorLabel: input.anchorLabel.trim().slice(0, 160) || '当前线程快照',
      contextSummary: input.contextSummary.trim().slice(0, MAX_CONTEXT_CHARS),
      cwd: resolved.cwd,
      status: 'idle',
      error: null,
      backend: profile.backend,
      model: profile.model,
      reasoningEffort: profile.reasoningEffort,
      threadId: null,
      activeTurnId: null,
      activeAssistantMessageId: null,
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    this.records.set(record.id, record);
    this.notify(record);

    const initial = input.initialMessage?.trim();
    if (initial) {
      return await this.sendMessage({
        sideThreadId: record.id,
        text: initial,
        channel: input.channel,
        actorIdentity: input.actorIdentity,
      });
    }
    return toSnapshot(record);
  }

  async sendMessage(input: SendSideThreadMessageInput): Promise<SideThreadSnapshot> {
    if (this.deps.isStopping()) throw new Error('Agent Loop is closing');
    const record = this.records.get(input.sideThreadId);
    if (!record) throw new Error('旁支会话不存在或已丢弃');
    if (record.status === 'running') throw new Error('该旁支会话正在响应中，请稍候');

    const text = input.text.trim();
    if (!text) throw new Error('消息内容不能为空');
    if (text.length > MAX_MESSAGE_CHARS) throw new Error('消息内容超出长度限制');

    const now = Date.now();
    record.messages.push({
      id: `sm:${randomUUID()}`,
      role: 'user',
      text,
      createdAt: now,
    });
    record.status = 'running';
    record.error = null;
    record.activeAssistantMessageId = null;
    record.updatedAt = now;
    this.notify(record);

    try {
      if (!record.threadId) {
        const instructions = buildSideThreadInstructions(record.anchorLabel, record.contextSummary);
        const threadId = await this.deps.executionRouter.createThread({
          backend: record.backend,
          cwd: record.cwd,
          instructions,
          ...(record.model !== null ? { model: record.model } : {}),
          ...(record.reasoningEffort !== null ? { reasoningEffort: record.reasoningEffort } : {}),
          readOnly: true,
          ephemeral: true,
        });
        if (!this.records.has(record.id)) {
          await this.deps.executionRouter.releaseThread(threadId).catch(() => undefined);
          return toSnapshot(record);
        }
        record.threadId = threadId;
        this.byExecutionThread.set(threadId, record.id);
      }

      const deliveryId = `side-msg:${randomUUID()}`;
      const turnId = await this.deps.executionRouter.startTurn({
        threadId: record.threadId,
        input: [{ kind: 'text', text }],
        deliveryId,
      });
      record.activeTurnId = turnId;
      record.updatedAt = Date.now();
      this.notify(record);
      return toSnapshot(record);
    } catch (error) {
      record.status = 'error';
      record.error = errorMessage(error);
      record.activeTurnId = null;
      record.updatedAt = Date.now();
      this.notify(record);
      throw error;
    }
  }

  async remove(sideThreadId: string): Promise<boolean> {
    const record = this.records.get(sideThreadId);
    if (!record) return false;
    this.records.delete(sideThreadId);
    const threadId = record.threadId;
    const turnId = record.activeTurnId;
    if (threadId) {
      this.byExecutionThread.delete(threadId);
      if (turnId && record.status === 'running') {
        await this.deps.executionRouter.interrupt({ threadId, turnId }).catch(() => undefined);
      }
      await this.deps.executionRouter.releaseThread(threadId).catch(() => undefined);
    }
    this.notify(record);
    return true;
  }

  onExecutionEvent(event: ExecutionEvent): boolean {
    const sideId = this.byExecutionThread.get(event.threadId);
    if (!sideId) return false;
    const record = this.records.get(sideId);
    if (!record) return false;

    const now = Date.now();
    if (event.kind === 'agent_start' || event.kind === 'agent_delta') {
      const existing = this.ensureAssistantMessage(record, event.createdAt || now);
      if (event.kind === 'agent_delta') {
        existing.text += event.text;
      } else if (event.text) {
        existing.text = event.text;
      }
      existing.streaming = true;
      record.status = 'running';
      record.updatedAt = now;
      this.notify(record);
      return true;
    }

    if (event.kind === 'agent_message') {
      const existing = this.ensureAssistantMessage(record, event.createdAt || now);
      existing.text = event.text;
      existing.streaming = false;
      record.activeAssistantMessageId = null;
      record.updatedAt = now;
      this.notify(record);
      return true;
    }

    if (event.kind === 'turn_end') {
      if (record.activeAssistantMessageId) {
        const msg = record.messages.find(item => item.id === record.activeAssistantMessageId);
        if (msg) msg.streaming = false;
        record.activeAssistantMessageId = null;
      }
      if (record.status === 'running') {
        record.status = 'idle';
      }
      record.activeTurnId = null;
      record.updatedAt = now;
      this.notify(record);
      return true;
    }

    if (event.kind === 'error') {
      if (record.activeAssistantMessageId) {
        const msg = record.messages.find(item => item.id === record.activeAssistantMessageId);
        if (msg) msg.streaming = false;
        record.activeAssistantMessageId = null;
      }
      record.status = 'error';
      record.error = event.text || '旁支执行出错';
      record.activeTurnId = null;
      record.updatedAt = now;
      this.notify(record);
      return true;
    }

    return true;
  }

  async close(): Promise<void> {
    const ids = [...this.records.keys()];
    await Promise.allSettled(ids.map(id => this.remove(id)));
  }

  private ensureAssistantMessage(record: SideThreadRecord, createdAt: number): SideThreadMessage {
    if (record.activeAssistantMessageId) {
      const found = record.messages.find(item => item.id === record.activeAssistantMessageId);
      if (found) return found;
    }
    const created: SideThreadMessage = {
      id: `sm:${randomUUID()}`,
      role: 'assistant',
      text: '',
      streaming: true,
      createdAt,
    };
    record.messages.push(created);
    record.activeAssistantMessageId = created.id;
    return created;
  }

  private resolveTargetContext(taskId?: string, projectId?: string): { projectId: string | null; cwd: string } {
    if (taskId) {
      const task = this.deps.store.actors.findTask(taskId);
      if (task) {
        const member = this.deps.store.actors.membership(task.id);
        const cfg = member ? this.deps.projects.projectConfig(member.projectId) : null;
        return {
          projectId: member?.projectId ?? projectId ?? null,
          cwd: cfg?.directory ?? this.deps.config.projects[0]?.directory ?? this.deps.config.dataDir,
        };
      }
    }
    if (projectId) {
      const cfg = this.deps.projects.projectConfig(projectId);
      if (cfg) return { projectId: cfg.id, cwd: cfg.directory };
    }
    const first = this.deps.config.projects[0];
    return { projectId: first?.id ?? null, cwd: first?.directory ?? this.deps.config.dataDir };
  }

  private resolveExecutionProfile(taskId?: string): {
    backend: ExecutionBackend;
    model: string | null;
    reasoningEffort: ReasoningEffort | null;
  } {
    if (taskId) {
      const profile = this.deps.projects.executionProfile(taskId);
      if (profile && isSupportedExecutionBackend(profile.backend) && this.deps.executionRouter.hasBackend(profile.backend)) {
        return {
          backend: profile.backend,
          model: profile.model ?? null,
          reasoningEffort: profile.reasoningEffort ?? null,
        };
      }
    }
    const coordinator = this.deps.config.execution.coordinator;
    if (isSupportedExecutionBackend(coordinator.backend) && this.deps.executionRouter.hasBackend(coordinator.backend)) {
      return {
        backend: coordinator.backend,
        model: coordinator.model ?? null,
        reasoningEffort: coordinator.reasoningEffort ?? null,
      };
    }
    const fallback = supportedExecutionBackends.find(backend => this.deps.executionRouter.hasBackend(backend));
    if (!fallback) throw new Error('没有可用的执行后端');
    return { backend: fallback, model: null, reasoningEffort: null };
  }

  private evictIfNeeded(scopeKey: string): void {
    const scopeItems = [...this.records.values()]
      .filter(item => item.scopeKey === scopeKey && item.status !== 'running')
      .sort((a, b) => a.updatedAt - b.updatedAt);
    while (scopeItems.length >= MAX_SCOPE_SIDE_THREADS) {
      const victim = scopeItems.shift();
      if (victim) void this.remove(victim.id);
    }
    const allIdle = [...this.records.values()]
      .filter(item => item.status !== 'running')
      .sort((a, b) => a.updatedAt - b.updatedAt);
    while (this.records.size >= MAX_TOTAL_SIDE_THREADS && allIdle.length > 0) {
      const victim = allIdle.shift();
      if (victim) void this.remove(victim.id);
    }
  }

  private notify(record: SideThreadRecord): void {
    this.deps.publishControlEvent({
      kind: 'side_thread_updated',
      projectId: record.projectId ?? '',
      sideThreadId: record.id,
      scopeKey: record.scopeKey,
    });
  }
}
