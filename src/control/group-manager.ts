import { errorMessage, presentTaskSource, type Task } from '../domain.js';
import { GroupCreationRejected, TaskGroupBindingChanged, TaskGroupUnavailable, type FeishuPort } from '../ports.js';
import type { ControlPlaneStore } from '../storage/index.js';

export function groupGeneration(store: ControlPlaneStore, taskId: string): number {
  return store.actors.groupGeneration(taskId);
}

export function assertGroupBinding(store: ControlPlaneStore, taskId: string, chatId: string | null, generation?: number): void {
  if (store.actors.task(taskId).chatId !== chatId || (generation !== undefined && store.actors.groupGeneration(taskId) !== generation)) {
    throw new TaskGroupBindingChanged('Task group binding changed while awaiting an operation');
  }
}

export function retireTaskGroup(store: ControlPlaneStore, taskId: string, chatId: string): boolean {
  return store.transaction(() => {
    if (!store.actors.retireGroup(taskId, chatId)) return false;
    store.outbox.retirePendingOutputs(taskId);
    return true;
  });
}

export class GroupManager {
  private readonly lanes = new Map<string, Promise<string>>();

  constructor(
    private readonly store: ControlPlaneStore,
    private readonly transport: FeishuPort,
    private readonly titleForTask?: (task: Task) => Promise<string>,
  ) {}

  async open(taskId: string): Promise<string> {
    const running = this.lanes.get(taskId);
    if (running) return running;
    const operation = this.ensure(taskId);
    this.lanes.set(taskId, operation);
    try { return await operation; } finally { this.lanes.delete(taskId); }
  }

  async verify(taskId: string): Promise<void> {
    const task = this.store.actors.task(taskId);
    if (!task.chatId) throw new Error('Task group is unavailable; use open_group first');
    const generation = groupGeneration(this.store, taskId);
    await this.transport.verifyGroup(task.chatId);
    assertGroupBinding(this.store, taskId, task.chatId);
    if (groupGeneration(this.store, taskId) !== generation) throw new Error('Task group binding changed');
  }

  async isUnavailable(task: Task, error: unknown): Promise<boolean> {
    if (error instanceof TaskGroupUnavailable) return true;
    if (!task.chatId) return false;
    try { await this.transport.verifyGroup(task.chatId); }
    catch (verification) { if (verification instanceof TaskGroupUnavailable) return true; }
    return false;
  }

  retire(task: Task): void {
    if (!task.chatId) return;
    retireTaskGroup(this.store, task.id, task.chatId);
    task.chatId = this.store.actors.task(task.id).chatId;
  }

  private async ensure(taskId: string): Promise<string> {
    let task = this.store.actors.task(taskId);
    if (task.chatId) {
      const chatId = task.chatId, generation = groupGeneration(this.store, taskId);
      try {
        await this.transport.verifyGroup(chatId);
        assertGroupBinding(this.store, taskId, chatId, generation);
        return chatId;
      } catch (error) {
        if (!(error instanceof TaskGroupUnavailable)) throw error;
        retireTaskGroup(this.store, taskId, task.chatId);
        task = this.store.actors.task(taskId);
      }
    }
    const generation = groupGeneration(this.store, taskId);
    const kind = generation === 0 ? 'group' : `group:${generation}`;
    const operationId = `${taskId}:${kind}`;
    const previous = this.store.actors.operation(operationId);
    const startedAt = previous?.startedAt ?? Date.now();
    if (!previous) this.store.actors.beginOperation(operationId, taskId, kind, startedAt);
    else if (previous.error === 'rejected') this.store.actors.retryRejectedOperation(operationId);
    const { title: sourceTitle, url } = presentTaskSource(task.source, 100);
    const member = this.store.actors.membership(taskId);
    const name = member ? this.store.projects.project(member.projectId)?.name ?? member.projectId : sourceTitle;
    const title = member?.role === 'coordinator'
      ? (/协调者$/.test(name) ? name : `${name} 项目协调者`)
      : this.titleForTask ? await this.titleForTask(task) : sourceTitle;
    let chatId: string;
    try {
      chatId = previous?.status === 'confirmed' && previous.result !== null
        ? previous.result
        : await this.transport.ensureGroup({
          taskId, title, sourceUrl: url ?? '', generation,
          reconcileOnly: previous !== null && previous.error !== 'rejected',
        });
      this.store.actors.finishOperation(operationId, chatId);
      try { await this.transport.verifyGroup(chatId); }
      catch (error) {
        if (!(error instanceof TaskGroupUnavailable)) throw error;
        assertGroupBinding(this.store, taskId, null, generation);
        this.store.transaction(() => {
          this.store.actors.bindGroup(taskId, chatId, startedAt);
          retireTaskGroup(this.store, taskId, chatId);
        });
        throw error;
      }
    } catch (error) {
      if (this.store.actors.operation(operationId)?.status !== 'confirmed') {
        this.store.actors.uncertainOperation(operationId, error instanceof GroupCreationRejected ? 'rejected' : errorMessage(error));
      }
      throw error;
    }
    assertGroupBinding(this.store, taskId, null, generation);
    task = this.store.actors.task(taskId);
    this.store.transaction(() => {
      this.store.outbox.dropPendingNonApprovalOutputs(taskId, '新任务群不补发历史');
      this.store.actors.bindGroup(taskId, chatId, startedAt);
      const summary = this.store.actors.lastFinalSummary(taskId);
      this.store.outbox.enqueue(
        taskId,
        member?.role === 'coordinator'
          ? `项目协调入口已建立。\n${title}\n你可以在本群直接交办 Bug、新需求，补充文字、截图和日志。协调者负责派发和监督 Worker。`
          : `任务对话已建立。\n${title}\n当前状态：${task.status}${task.reason ? `，${task.reason}` : ''}。\n${summary ? `当前摘要：${summary.slice(0, 1500)}\n` : ''}请在本群继续交流。`,
        `welcome:group:${generation}`,
      );
    });
    return chatId;
  }
}
