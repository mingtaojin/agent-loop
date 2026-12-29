import { executionKey, type ExecutionEvent, type ExecutionHistory } from '../src/execution-events.js';
import { writeFile } from 'node:fs/promises';
import { TurnChangedError, UncertainOperationError, type ApprovalAction, type ExecutionSnapshot, type IncomingMessage, type PendingRequest, type Source, type SourceComment } from '../src/domain.js';
export interface LegacyReport { status: 'waiting_user' | 'awaiting_review' | 'failed'; summary: string; question: string | null; prUrl: string | null; validation: string[]; limitations: string[] }
import { TaskGroupUnavailable, type Activity, type TurnIdentity, type ExecutionPort, type FeishuPort, type GitHubPort, type FeishuReconnectEvent } from '../src/ports.js';

export function issue(number: number, changes: Partial<Source> = {}): Source {
  return {
    id: `issue-${number}`, repository: 'example/project', number,
    url: `https://github.com/example/project/issues/${number}`, title: `Bug ${number}`, body: `Reproduction ${number}`,
    state: 'open', assignees: ['developer'], labels: ['bug'], nativeType: 'Bug',
    updatedAt: '2026-11-04T00:00:00Z', isPullRequest: false, ...changes,
  };
}

function matchesSince(updatedAt: string, since?: string): boolean {
  if (!since) return true;
  const sinceMs = Date.parse(since);
  if (!Number.isFinite(sinceMs)) return true;
  const updatedMs = Date.parse(updatedAt);
  if (!Number.isFinite(updatedMs)) return true;
  return updatedMs >= sinceMs;
}

export class GitHubFake implements GitHubPort {
  sources: Source[] = [];
  sourceComments: SourceComment[] = [];
  readonly listCalls: Array<{ repository: string; since?: string }> = [];
  readonly getCalls: Array<{ repository: string; number: number }> = [];
  readonly commentCalls: Array<{ repository: string; number: number; sourceId?: string; since?: string }> = [];
  readonly repositoryCommentCalls: Array<{ repository: string; since: string }> = [];
  listFailureAfter: number | null = null;
  listError: Error | null = null;
  getError: Error | null = null;
  getErrorFor: ((repository: string, number: number) => Error | null) | null = null;
  commentsError: Error | null = null;
  repositoryCommentsError: Error | null = null;

  async *comments(repository: string, number: number, options?: { sourceId?: string; since?: string }): AsyncIterable<SourceComment> {
    this.commentCalls.push({
      repository,
      number,
      ...(options?.sourceId !== undefined ? { sourceId: options.sourceId } : {}),
      ...(options?.since !== undefined ? { since: options.since } : {}),
    });
    if (this.commentsError) throw this.commentsError;
    const sourceId = options?.sourceId ?? this.sources.find(item => item.repository.toLowerCase() === repository.toLowerCase() && item.number === number)?.id;
    for (const comment of this.sourceComments.filter(item => item.sourceId === sourceId && matchesSince(item.updatedAt, options?.since))) {
      yield structuredClone(comment);
    }
  }

  async *repositoryComments(repository: string, options: { since: string }): AsyncIterable<{
    id: string;
    repository: string;
    issueNumber: number;
    url: string;
    author: string;
    body: string;
    createdAt: string;
    updatedAt: string;
  }> {
    this.repositoryCommentCalls.push({ repository, since: options.since });
    if (this.repositoryCommentsError) throw this.repositoryCommentsError;
    const issuesById = new Map<string, number>();
    for (const source of this.sources) {
      if (source.repository.toLowerCase() === repository.toLowerCase()) {
        issuesById.set(source.id, source.number);
      }
    }
    const matching = this.sourceComments.flatMap(comment => {
      const issueNumber = issuesById.get(comment.sourceId);
      if (issueNumber === undefined || !matchesSince(comment.updatedAt, options.since)) return [];
      return [{ comment, issueNumber }];
    });
    matching.sort((a, b) => {
      const aMs = Date.parse(a.comment.updatedAt);
      const bMs = Date.parse(b.comment.updatedAt);
      if (Number.isFinite(aMs) && Number.isFinite(bMs)) return aMs - bMs;
      return 0;
    });
    for (const { comment, issueNumber } of matching) {
      yield {
        id: comment.id,
        repository,
        issueNumber,
        url: comment.url,
        author: comment.author,
        body: comment.body,
        createdAt: comment.createdAt,
        updatedAt: comment.updatedAt,
      };
    }
  }

  async *list(repository: Parameters<GitHubPort['list']>[0], options?: { since?: string }): AsyncIterable<Source> {
    this.listCalls.push({
      repository: repository.name,
      ...(options?.since !== undefined ? { since: options.since } : {}),
    });
    if (this.listError) throw this.listError;
    let emitted = 0;
    for (const source of this.sources.filter(item => item.repository === repository.name && matchesSince(item.updatedAt, options?.since))) {
      if (emitted === this.listFailureAfter) throw new Error('GitHub collection interrupted');
      emitted++;
      yield structuredClone(source);
    }
  }

  async get(repository: string, number: number): Promise<Source> {
    this.getCalls.push({ repository, number });
    const targetedError = this.getErrorFor?.(repository, number) ?? null;
    if (targetedError) throw targetedError;
    if (this.getError) throw this.getError;
    const source = this.sources.find(item => item.repository.toLowerCase() === repository.toLowerCase() && item.number === number);
    if (!source) throw new Error('Issue unavailable');
    return structuredClone(source);
  }
}

export class FeishuFake implements FeishuPort {
  readonly groups = new Map<string, string>();
  readonly sent: Parameters<FeishuPort['send']>[0][] = [];
  readonly approvals: Parameters<FeishuPort['sendApproval']>[0][] = [];
  readonly cardUpdates: Parameters<NonNullable<FeishuPort['updateCard']>>[0][] = [];
  async sendApproval(input: Parameters<FeishuPort['sendApproval']>[0]): ReturnType<FeishuPort['sendApproval']> { this.approvals.push(structuredClone(input)); }
  async updateCard(input: Parameters<NonNullable<FeishuPort['updateCard']>>[0]): Promise<void> { this.cardUpdates.push(structuredClone(input)); }
  readonly downloads: Parameters<FeishuPort['download']>[0][] = [];
  readonly resources = new Map<string, Uint8Array>();
  readonly downloadFailures = new Set<string>();
  downloadHook: ((destination: string) => Promise<void> | void) | null = null;
  offline: IncomingMessage[] = [];
  historyError: Error | null = null;
  historyCalls = 0;
  loseGroupAck = false;
  loseSendAck = false;
  receiver: ((message: IncomingMessage) => Promise<void>) | null = null;
  reconnect: ((event: FeishuReconnectEvent) => void) | null = null;
  async ensureGroup(input: Parameters<FeishuPort['ensureGroup']>[0]): Promise<string> {
    const key = input.generation ? `${input.taskId}:${input.generation}` : input.taskId;
    const group = this.groups.get(key) ?? `chat-${input.taskId}-${input.generation ?? 0}`;
    this.groups.set(key, group);
    if (this.loseGroupAck) { this.loseGroupAck = false; throw new UncertainOperationError('Group created; acknowledgement lost'); }
    return group;
  }
  async verifyGroup(chatId: string): Promise<void> {
    if (![...this.groups.values()].includes(chatId)) throw new TaskGroupUnavailable(232009, 'Task group unavailable');
  }
  async dissolveGroup(chatId: string): Promise<void> {
    for (const [key, group] of this.groups) if (group === chatId) this.groups.delete(key);
  }
  async send(input: Parameters<FeishuPort['send']>[0]): ReturnType<FeishuPort['send']> {
    this.sent.push(input);
    if (this.loseSendAck) { this.loseSendAck = false; throw new UncertainOperationError('Message sent; acknowledgement lost'); }
  }
  async download(input: Parameters<FeishuPort['download']>[0]): Promise<void> {
    this.downloads.push(input);
    if (this.downloadFailures.has(input.attachment.key)) throw new Error('Resource download interrupted');
    const bytes = this.resources.get(input.attachment.key);
    if (!bytes) throw new Error('Resource missing');
    await writeFile(input.destination, bytes);
    await this.downloadHook?.(input.destination);
  }
  async history(input: Parameters<FeishuPort['history']>[0]): Promise<IncomingMessage[]> {
    this.historyCalls++;
    if (this.historyError) throw this.historyError;
    return this.offline.filter(message => message.chatId === input.chatId && message.createdAt >= input.since);
  }
  async start(onMessage: (message: IncomingMessage) => Promise<void>, _onError?: (error: unknown) => void, _onAction?: (action: ApprovalAction) => Promise<void>, onReconnect?: (event: FeishuReconnectEvent) => void): Promise<void> { this.receiver = onMessage; this.reconnect = onReconnect ?? null; }
  async close(): Promise<void> { this.receiver = null; }
}

export class CodexFake implements ExecutionPort {
  onEvent?: (event: ExecutionEvent) => void;
  setEventHandler(handler: (event: ExecutionEvent) => void): void { this.onEvent = handler; }
  async readHistory(threadId: string): Promise<ExecutionHistory> {
    const snapshot = this.snapshot(threadId);
    return snapshot.outputs.map(output => {
      const event = { threadId, turnId: output.turnId, itemId: output.id, kind: 'agent_message' as const, label: '最终回答', text: output.text, createdAt: null };
      return { ...event, key: executionKey(event) };
    });
  }
  readonly nativeDenials: PendingRequest[] = [];
  uncertainNativeDenial = false;
  assertThreadCompletionAllowed(threadId: string): void {
    if (this.inspectError) throw new Error('Native request state is unavailable');
    if (this.snapshot(threadId).requests.length) throw new Error('Reconcile unresolved native requests before completion');
  }
  readonly threads = new Map<string, ExecutionSnapshot>();
  readonly created: Parameters<ExecutionPort['createThread']>[0][] = [];
  readonly starts: Parameters<ExecutionPort['startTurn']>[0][] = [];
  readonly steers: Parameters<ExecutionPort['steer']>[0][] = [];
  readonly replies: Parameters<ExecutionPort['reply']>[0][] = [];
  readonly interrupts: Parameters<ExecutionPort['interrupt']>[0][] = [];
  readonly approvals: Parameters<ExecutionPort['respondApproval']>[0][] = [];
  readonly inspected: string[] = [];
  readonly releasedThreads: string[] = [];
  recoveries = 0;
  recoveryError: Error | null = null;
  inspectError: Error | null = null;
  readonly inspectErrors = new Map<string, Error>();
  releaseError: Error | null = null;
  readonly releaseErrors = new Map<string, Error>();
  async recover(): Promise<void> { this.recoveries++; if (this.recoveryError) throw this.recoveryError; }
  async respondApproval(input: Parameters<ExecutionPort['respondApproval']>[0]): Promise<'confirmed' | 'uncertain'> {
    this.approvals.push(structuredClone(input));
    const snapshot = this.snapshot(input.request.threadId);
    snapshot.requests = snapshot.requests.filter(request => request.id !== input.request.id);
    return 'confirmed';
  }
  loseCreateAck = false;
  loseInputAck = false;
  raceOnSteer = false;
  private nextTurn = 0;
  snapshot(threadId: string): ExecutionSnapshot {
    const snapshot = this.threads.get(threadId);
    if (!snapshot) throw new Error('Thread unavailable');
    return snapshot;
  }
  complete(threadId: string, report: LegacyReport | string | null): void {
    const snapshot = this.snapshot(threadId);
    const text = typeof report === 'string' ? report : report ? [report.summary, report.question, report.prUrl, ...report.validation, ...report.limitations].filter(Boolean).join('\n') : '';
    if (text && snapshot.turnId) snapshot.outputs.push({ id: `${threadId}:${snapshot.turnId}:final`, threadId, turnId: snapshot.turnId, phase: 'final', text });
    Object.assign(snapshot, { status: 'completed', requests: [], error: null });
  }
  async createThread(input: Parameters<ExecutionPort['createThread']>[0]): Promise<string> {
    this.created.push(input);
    const id = `thread-${this.created.length}`;
    this.threads.set(id, { threadId: id, turnId: null, status: 'idle', requests: [], outputs: [], seenInputIds: [], error: null });
    if (this.loseCreateAck) { this.loseCreateAck = false; throw new UncertainOperationError('Thread created; acknowledgement lost'); }
    return id;
  }
  async executionUse(threadId: string): Promise<'idle' | 'busy' | 'unknown'> {
    if (this.inspectError) return 'unknown';
    const snapshot = this.snapshot(threadId);

    if (snapshot.requests.length || snapshot.status === 'running') return 'busy';
    return ['idle', 'completed', 'interrupted', 'failed'].includes(snapshot.status) ? 'idle' : 'unknown';
  }
  async inspect(...[threadId]: Parameters<ExecutionPort['inspect']>): Promise<ExecutionSnapshot> {
    this.inspected.push(threadId);
    const error = this.inspectErrors.get(threadId) ?? this.inspectError;
    if (error) throw error;
    return structuredClone(this.snapshot(threadId));
  }
  async activity(...args: Parameters<ExecutionPort['activity']>): Promise<Activity> {
    const [threadId] = args;
    const snapshot = await this.inspect(...args);
    if (snapshot.status !== 'running' || !snapshot.turnId) return { kind: 'reconcile' };
    return { kind: 'running', threadId, turnId: snapshot.turnId, connectionEpoch: 'fake-epoch',
      requests: structuredClone(snapshot.requests), outputs: snapshot.outputs.filter(output => output.turnId === snapshot.turnId) };
  }
  isActiveTurn(identity: TurnIdentity): boolean {
    const snapshot = this.snapshot(identity.threadId);
    return identity.connectionEpoch === 'fake-epoch' && snapshot.status === 'running' && snapshot.turnId === identity.turnId;
  }
  async startTurn(input: Parameters<ExecutionPort['startTurn']>[0]): Promise<string> {
    this.starts.push(structuredClone(input));
    const snapshot = this.snapshot(input.threadId);
    const turn = `turn-${++this.nextTurn}`;
    Object.assign(snapshot, { turnId: turn, status: 'running', error: null, requests: [] });
    snapshot.seenInputIds.push(input.deliveryId, ...input.additionalDeliveryIds ?? []);
    this.acknowledge();
    return turn;
  }
  async steer(input: Parameters<ExecutionPort['steer']>[0]): Promise<void> {
    const snapshot = this.snapshot(input.threadId);
    if (this.raceOnSteer) {
      this.raceOnSteer = false;
      this.complete(input.threadId, { status: 'waiting_user', summary: 'Needs a detail', question: 'Which device?', prUrl: null, validation: [], limitations: [] });
      throw new TurnChangedError('Expected turn ended');
    }
    if (snapshot.turnId !== input.turnId || snapshot.status !== 'running') throw new TurnChangedError('Turn no longer active');
    this.steers.push(structuredClone(input));
    snapshot.seenInputIds.push(input.deliveryId);
    this.acknowledge();
  }
  private acknowledge(): void {
    if (this.loseInputAck) { this.loseInputAck = false; throw new UncertainOperationError('Input accepted; acknowledgement lost'); }
  }
  async reply(input: Parameters<ExecutionPort['reply']>[0]): Promise<void> {
    const snapshot = this.snapshot(input.request.threadId);
    if (!snapshot.requests.some(request => request.id === input.request.id)) throw new Error('Request expired');
    this.replies.push(structuredClone(input));
    snapshot.requests = snapshot.requests.filter(request => request.id !== input.request.id);
  }
  async interrupt(input: Parameters<ExecutionPort['interrupt']>[0]): Promise<void> {
    this.interrupts.push(input);
    Object.assign(this.snapshot(input.threadId), { status: 'interrupted', requests: [] });
  }
  async releaseThread(threadId: string): Promise<void> {
    const error = this.releaseErrors.get(threadId) ?? this.releaseError;
    if (error) throw error;
    this.releasedThreads.push(threadId);
  }
  async close(): Promise<void> {}
}
