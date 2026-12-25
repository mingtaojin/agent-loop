import { testExecution } from './test-config.js';
import assert from 'node:assert/strict';
import { z } from 'zod';
import type { ControlPlaneRuntime } from '../src/control/runtime.js';
import { projectConfigSchema } from '../src/domain.js';
import type { CodexFake, FeishuFake } from './fakes.js';
import type { ExecutionProfile } from '../src/execution.js';
import type { Task } from '../src/domain.js';
import { setTimeout as delay } from 'node:timers/promises';

export function testProject(directory: string) {
  return projectConfigSchema.parse({ id: 'fixture', name: 'Fixture', directory, repositories: [] });
}

export async function dispatchWorker(
  loop: ControlPlaneRuntime,
  prompt: string,
  options: { requestId?: string; issueId?: string; title?: string; businessTaskId?: string; execution?: ExecutionProfile } = {},
): Promise<Task> {
  await loop.projects.ensure();
  await loop.tick();
  const project = loop.config.projects[0];
  assert.ok(project, 'The fixture must define a project');
  const state = loop.store.projects.project(project.id);
  assert.ok(state, 'Project state must be initialized');
  const requestId = options.requestId ?? `dispatch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const normalizedTitle = (options.title ?? prompt.replace(/\s+/g, ' ').trim()).slice(0, 120) || 'Worker task';
  const receipt = z.object({ taskId: z.string() }).parse(await loop.projectCall(state.coordinatorTaskId, {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId,
      title: normalizedTitle,
      prompt,
      execution: options.execution ?? testExecution.worker,
      ...(options.businessTaskId
        ? { businessTaskId: options.businessTaskId as never }
        : {
          newTask: {
            title: normalizedTitle,
            ...(options.issueId ? { issueIds: [options.issueId], source: { kind: 'issue' as const, issueId: options.issueId } } : { source: { kind: 'manual' as const } }),
          },
        }),
    },
  }));
  await tickWithCoordinator(loop);
  return loop.store.actors.task(receipt.taskId);
}

export async function tickWithCoordinator(loop: ControlPlaneRuntime) {
  await loop.projects.ensure();
  for (let attempt = 0; attempt < 200; attempt++) {
    await loop.tick();
    const unsettled = loop.tasks().some(task => loop.store.projects.membership(task.id)?.role === 'worker'
      && task.status !== 'failed' && task.status !== 'paused'
      && (task.executionStatus === 'unbound'
        || loop.store.mailbox.inputs(task.id).some(input => input.status === 'pending' || input.status === 'delivering')));
    if (!unsettled) break;
    await delay(2);
  }
}

export function workerGroupCount(loop: ControlPlaneRuntime, feishu: FeishuFake) {
  return [...feishu.groups.keys()].filter(taskId => loop.store.projects.membership(taskId)?.role === 'worker').length;
}

export async function instructWorker(loop: ControlPlaneRuntime, taskId: string, requestId: string, text: string) {
  const member = loop.store.projects.membership(taskId);
  assert.ok(member);
  const project = loop.store.projects.project(member.projectId);
  assert.ok(project);
  const receipt = z.object({ inputId: z.string() }).parse(await loop.projectCall(project.coordinatorTaskId,
    { tool: 'send_agent_message', arguments: { requestId, taskId, text } }));
  for (let attempt = 0; attempt < 200; attempt++) {
    await loop.tick();
    const status = loop.store.mailbox.input(taskId, receipt.inputId)?.status;
    if (status && !['pending', 'delivering'].includes(status)) return;
    await delay(2);
  }
  throw new Error('Worker message did not settle');
}

export function workerCalls(loop: ControlPlaneRuntime, codex: CodexFake) {
  const tasks = loop.tasks();
  const threads = new Set(tasks.filter(task => loop.store.projects.membership(task.id)?.role === 'worker').map(task => task.threadId));
  return {
    starts: codex.starts.filter(call => threads.has(call.threadId)),
    steers: codex.steers.filter(call => threads.has(call.threadId)),
    created: codex.created.filter(call => call.instructions.includes('\nProject role: worker.')),
    interrupts: codex.interrupts.filter(call => threads.has(call.threadId)),
    replies: codex.replies.filter(call => threads.has(call.request.threadId)),
  };
}
