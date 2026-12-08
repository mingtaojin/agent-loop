import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Inbox, Store } from './store.js';

const completionSchema = z.strictObject({
  kind: z.literal('completed'),
  outcome: z.enum(['delivered', 'terminated']),
  summary: z.string(),
  deliveryReferences: z.array(z.string()),
  at: z.number(),
  operationId: z.string(),
  inboxSequence: z.number().int().nonnegative().default(0),
  pendingInputIds: z.array(z.string()).default([]),
});

const completionRecordSchema = completionSchema.extend({
  requestId: z.string(),
  callerId: z.string(),
  fingerprint: z.string(),
});

export const taskCompletionSchema = z.strictObject({
  taskId: z.string(),
  projectId: z.string().nullable(),
  lifecycle: z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('open') }), completionSchema]),
  completionHistory: z.array(completionRecordSchema).default([]),
  predecessorTaskId: z.string().nullable(),
});

export type TaskCompletionLedger = z.infer<typeof taskCompletionSchema>;

export function readTaskCompletion(store: Store, taskId: string): TaskCompletionLedger {
  const value = store.meta(`task-completion:${taskId}`);
  return value
    ? taskCompletionSchema.parse(JSON.parse(value))
    : { taskId, projectId: null, lifecycle: { kind: 'open' }, completionHistory: [], predecessorTaskId: null };
}

export function isContinuationInput(input: Inbox): boolean {
  return input.provenance.kind === 'user' || input.provenance.kind === 'agent_message' || input.provenance.kind === 'reminder';
}

export class TaskCompletion {
  private readonly statuses = new Map<string, { revision: symbol; completed: boolean }>();

  constructor(private readonly store: Store) {}

  read(taskId: string): TaskCompletionLedger {
    return readTaskCompletion(this.store, taskId);
  }

  private save(value: TaskCompletionLedger): void {
    this.store.setMeta(`task-completion:${value.taskId}`, JSON.stringify(taskCompletionSchema.parse(value)));
  }

  completed(taskId: string): boolean {
    const revision = this.store.metaRevision(`task-completion:${taskId}`);
    const cached = this.statuses.get(taskId);
    if (cached?.revision === revision) return cached.completed;
    const completed = this.read(taskId).lifecycle.kind === 'completed';
    if (this.statuses.size >= 256) this.statuses.clear();
    this.statuses.set(taskId, { revision, completed });
    return completed;
  }

  pendingInputs(taskId: string): Inbox[] {
    const completion = this.read(taskId).completionHistory.at(-1);
    const retained = new Set(completion?.pendingInputIds);
    return this.store.inputs(taskId, { statuses: ['pending', 'delivering', 'uncertain', 'held', 'failed'] })
      .filter(input => !completion || input.seq > completion.inboxSequence || retained.has(input.id)
        || input.status === 'delivering' || input.status === 'uncertain');
  }

  reopenOnInput(taskId: string): boolean {
    const state = this.read(taskId);
    if (state.lifecycle.kind !== 'completed' || this.store.task(taskId).status === 'paused') return false;
    const fresh = this.pendingInputs(taskId).some(input => (input.status === 'pending' || input.status === 'held') && isContinuationInput(input));
    if (!fresh) return false;
    state.lifecycle = { kind: 'open' };
    this.save(state);
    return true;
  }

  link(taskId: string, predecessorTaskId: string): void {
    const value = this.read(taskId);
    value.predecessorTaskId = predecessorTaskId;
    this.save(value);
  }

  complete(input: {
    taskId: string;
    callerId: string;
    projectId: string;
    requestId: string;
    fingerprint: string;
    outcome: 'delivered' | 'terminated';
    summary: string;
    deliveryReferences: string[];
  }): { operationId: string; taskId: string } {
    return this.store.transaction(() => {
      const state = this.read(input.taskId);
      if (state.projectId && state.projectId !== input.projectId) throw new Error('Task project identity changed');
      const old = state.completionHistory.find(item => item.callerId === input.callerId && item.requestId === input.requestId);
      if (old) {
        if (old.fingerprint !== input.fingerprint) throw new Error('Completion request has different content');
        return { operationId: old.operationId, taskId: input.taskId };
      }
      const completion = {
        kind: 'completed' as const,
        outcome: input.outcome,
        summary: input.summary,
        deliveryReferences: input.deliveryReferences,
        at: Date.now(),
        operationId: randomUUID(),
        inboxSequence: this.store.inputSequence(input.taskId),
        pendingInputIds: this.pendingInputs(input.taskId).filter(isContinuationInput).map(item => item.id),
      };
      state.projectId = input.projectId;
      state.lifecycle = completion;
      state.completionHistory.push({ ...completion, requestId: input.requestId, callerId: input.callerId, fingerprint: input.fingerprint });
      this.save(state);
      return { operationId: completion.operationId, taskId: input.taskId };
    });
  }
}
