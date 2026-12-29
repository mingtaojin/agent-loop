import { testExecution } from './test-config.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { configSchema } from '../src/config.js';
import {
  businessTaskIdSchema,
  decisionIdSchema,
  matchesProjectIssue,
  projectConfigSchema,
  projectStateSchema,
  type ProjectConfig,
  type ProjectState,
  type Source,
  type SourceComment,
} from '../src/domain.js';
import {
  coordinatorHostToolNames,
  coordinatorProjectBoardArgsSchema,
  coordinatorToolCallSchema,
  manageBusinessTaskArgsSchema,
  manageWorkerArgsSchema,
  projectToolCallSchema,
  workerHostToolNames,
  workerProjectBoardArgsSchema,
  workerToolCallSchema,
  type CoordinatorToolCallInput,
} from '../src/tools.js';
import { ControlPlaneStore } from '../src/storage/index.js';

function config(id = 'alpha'): ProjectConfig {
  return projectConfigSchema.parse({
    id,
    name: id,
    directory: `/projects/${id}`,
    repositories: [
      { name: 'owner/frontend', criteria: { labelsAny: ['project'], taskTypes: null } },
      { name: 'owner/backend', criteria: { assigneesAny: ['bob'], taskTypes: null } },
    ],
  });
}

function source(fields: Partial<Source> = {}): Source {
  return {
    id: 'issue-1', repository: 'owner/frontend', number: 1, url: 'https://example.test/issues/1',
    title: 'Support export', body: 'Export the selected rows.', state: 'open', assignees: [], labels: ['project'],
    nativeType: 'Feature', updatedAt: '2026-11-12T01:00:00Z', isPullRequest: false, ...fields,
  };
}

function comment(fields: Partial<SourceComment> = {}): SourceComment {
  return {
    id: 'comment-1', sourceId: 'issue-1', url: 'https://example.test/issues/1#comment-1',
    author: 'alice', body: 'Keep the selected order.', createdAt: '2026-11-12T02:00:00Z', updatedAt: '2026-11-12T02:00:00Z', ...fields,
  };
}

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'project-ledger-'));
  let store = new ControlPlaneStore(directory);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return {
    directory,
    get store() { return store; },
    get projects() { return store.projects; },
    create(projectConfig = config(), coordinator = 'coordinator'): ProjectState {
      return store.transaction(() => {
        store.projects.ensureProjectRow(projectConfig);
        const existingCoord = store.actors.coordinatorIdForProject(projectConfig.id);
        if (existingCoord) {
          if (existingCoord !== coordinator) throw new Error('Project identity conflicts with existing coordinator');
        } else {
          store.actors.createCoordinator({
            id: coordinator,
            projectId: projectConfig.id,
            sourceId: `project:${projectConfig.id}:coordinator`,
            prompt: `Coordinate ${projectConfig.name}`,
            contextDirectory: join(directory, 'tasks', coordinator),
            skillPath: null,
          });
        }
        return store.projects.project(projectConfig.id)!;
      });
    },
    addWorker(projectId: string, workerId: string, issueId?: string) {
      const coordinatorId = store.actors.coordinatorIdForProject(projectId);
      if (!coordinatorId) throw new Error(`Unknown project ${projectId}`);
      return store.actors.createWorker({
        id: workerId,
        projectId,
        sourceId: `project:${projectId}:dispatch:${workerId}`,
        prompt: `Work on ${workerId}`,
        dispatchedAt: Date.now(),
        dispatchRequestId: `req:${workerId}`,
        dispatchedByActorId: coordinatorId,
        contextDirectory: join(directory, 'tasks', workerId),
        skillPath: null,
        capability: testExecution.worker,
        placement: { kind: 'bound', node: 'local' },
        issueId: issueId ?? null,
      });
    },
    write<T>(action: () => T): T { return store.transaction(action); },
    restart() { store.close(); store = new ControlPlaneStore(directory); },
    state(projectId = 'alpha'): ProjectState {
      const result = store.projects.project(projectId);
      assert.ok(result);
      return result;
    },
  };
}

test('project config applies defaults and rejects duplicate repositories and unexpected settings', () => {
  const project = config();
  assert.equal(project.instructions, '');
  assert.equal('supervisionIntervalMs' in project, false);
  assert.deepEqual(project.repositories[1]?.criteria.labelsAny, []);
  const invalid: unknown[] = [
    { ...project, id: '' }, { ...project, id: ' ' }, { ...project, id: 'a\0b' },
    { ...project, name: ' ' }, { ...project, directory: '' }, { ...project, directory: 'a\0b' },
    { ...project, repositories: [{ name: 'invalid', criteria: {} }] },
    { ...project, repositories: [{ name: 'owner/frontend', labelsAny: ['project'] }] },
    { ...project, repositories: [project.repositories[0], project.repositories[0]] },
    { ...project, repositories: [project.repositories[0], { ...project.repositories[0], name: 'OWNER/Frontend' }] },
    { ...project, instructions: 'a'.repeat(131_073) }, { ...project, supervisionIntervalMs: 300_000 },
    { ...project, workflow: 'bug-fix' },
  ];
  for (const input of invalid) assert.equal(projectConfigSchema.safeParse(input).success, false);
  assert.deepEqual(projectConfigSchema.parse({ ...project, repositories: [] }).repositories, []);
  assert.equal(configSchema.safeParse({ execution: testExecution, feishu: { userOpenId: 'owner' }, projects: [{ ...project, supervisionIntervalMs: 300_000 }] }).success, false);
});

test('project repository criteria filter issues by repository, state, assignees, labels and task types', () => {
  const automatic = projectConfigSchema.parse({ ...config(), repositories: [{ name: 'owner/frontend', criteria: { taskTypes: ['bug'], assigneesAny: ['alice'] } }] });
  const bug = source({ nativeType: 'Bug', labels: [], assignees: ['alice'] });
  assert.equal(matchesProjectIssue(bug, automatic), true);
  assert.equal(matchesProjectIssue({ ...bug, assignees: [] }, automatic), false);
  assert.equal(matchesProjectIssue({ ...bug, nativeType: 'Feature' }, automatic), false);
  const explicit = projectConfigSchema.parse({ ...automatic, repositories: [{ name: 'owner/frontend', criteria: { taskTypes: ['bug'], assigneesAny: ['alice'], labelsAny: ['selected'] } }] });
  assert.equal(matchesProjectIssue(bug, explicit), false);
  assert.equal(matchesProjectIssue({ ...bug, labels: ['selected'] }, explicit), true);
});

test('project intake matches configured label and assignee criteria on open non-PR issues in owned repositories', () => {
  const project = config();
  assert.equal(matchesProjectIssue(source(), project), true);
  assert.equal(matchesProjectIssue(source({ labels: [], assignees: ['bob'], repository: 'OWNER/BACKEND' }), project), true);
  assert.equal(matchesProjectIssue(source({ labels: ['bug', 'enhancement', 'project'], nativeType: null }), project), true);
  assert.equal(matchesProjectIssue(source({ labels: [], assignees: ['other'] }), project), false);
  assert.equal(matchesProjectIssue(source({ repository: 'other/frontend', assignees: ['alice'] }), project), false);
  assert.equal(matchesProjectIssue(source({ state: 'closed' }), project), false);
  assert.equal(matchesProjectIssue(source({ isPullRequest: true }), project), false);
});

test('project intake can require an assigned account AND Bug classification', () => {
  const project = projectConfigSchema.parse({
    id: 'opentest', name: 'OpenTest', directory: '/projects/opentest',
    repositories: [{
      name: 'crysound/OpenTest', criteria: {
        assigneesAny: ['mingtaojin'], taskTypes: ['bug'], typeLabels: { bug: 'bug', '类型:缺陷': 'bug', enhancement: 'feature' },
      },
    }],
  });
  const bug = source({ repository: 'crysound/OpenTest', assignees: ['mingtaojin'], nativeType: 'Bug', labels: [] });
  assert.equal(matchesProjectIssue(bug, project), true);
  assert.equal(matchesProjectIssue({ ...bug, assignees: [] }, project), false);
  assert.equal(matchesProjectIssue({ ...bug, nativeType: 'Feature' }, project), false);
  assert.equal(matchesProjectIssue({ ...bug, repository: 'crysound/OpenTest-Internal' }, project), false);
  assert.equal(matchesProjectIssue({ ...bug, nativeType: null, labels: ['类型:缺陷'] }, project), true);
  assert.equal(matchesProjectIssue({ ...bug, nativeType: null, labels: [] }, project), false);
  assert.equal(matchesProjectIssue({ ...bug, state: 'closed' }, project), false);
});

test('v9 host tools enforce strict 8 coordinator vs 3 worker tool contracts and reject retired project_action', () => {
  assert.deepEqual(coordinatorHostToolNames, [
    'send_agent_message',
    'send_group_message',
    'manage_reminder',
    'project_board',
    'manage_business_task',
    'manage_worker',
    'manage_decision',
    'manage_project_rule',
  ]);
  assert.deepEqual(workerHostToolNames, [
    'send_agent_message',
    'manage_reminder',
    'project_board',
  ]);

  const coordinatorCalls: CoordinatorToolCallInput[] = [
    { tool: 'send_agent_message', arguments: { requestId: 'msg-1', taskId: 'worker-1', text: 'Check tests.' } },
    { tool: 'send_group_message', arguments: { requestId: 'grp-1', text: 'Update owner.' } },
    { tool: 'manage_reminder', arguments: { action: 'schedule', requestId: 'rem-1', dueAt: 1_700_000_000_000, text: 'Recheck.' } },
    { tool: 'manage_reminder', arguments: { action: 'cancel', requestId: 'rem-2', reminderId: 'rem-id' } },
    { tool: 'project_board', arguments: { view: 'active', status: 'active', offset: 0, limit: 20 } },
    {
      tool: 'manage_business_task',
      arguments: {
        action: 'create',
        requestId: 'bt-create',
        title: 'Export CSV',
        status: 'open',
        source: { kind: 'manual' },
      },
    },
    {
      tool: 'manage_business_task',
      arguments: {
        action: 'close',
        requestId: 'bt-close',
        businessTaskId: businessTaskIdSchema.parse('bt-1'),
        outcome: 'delivered',
        summary: 'Shipped.',
        autoFinishWorkers: false,
      },
    },
    {
      tool: 'manage_worker',
      arguments: {
        action: 'dispatch',
        requestId: 'w-dispatch',
        title: 'Investigate export',
        prompt: 'Investigate.',
        execution: testExecution.worker,
        priority: 'normal',
        businessTaskId: businessTaskIdSchema.parse('bt-1'),
      },
    },
    {
      tool: 'manage_worker',
      arguments: {
        action: 'update_queued',
        requestId: 'w-update-queued',
        workerTaskId: 'worker-1',
        priority: 'high',
        candidateNodes: ['local'],
      },
    },
    {
      tool: 'manage_worker',
      arguments: {
        action: 'finish',
        requestId: 'w-finish',
        workerTaskId: 'worker-1',
        outcome: 'delivered',
        summary: 'Done.',
        deliverables: [],
      },
    },
    {
      tool: 'manage_worker',
      arguments: {
        action: 'reopen',
        requestId: 'w-reopen',
        workerTaskId: 'worker-1',
        reason: 'Follow-up fix needed.',
      },
    },
    {
      tool: 'manage_decision',
      arguments: {
        action: 'request',
        requestId: 'dec-req',
        title: 'Choose rollout',
        summary: 'Pick rollout path.',
        options: [{ id: 'a', label: 'Canary', recommended: true }, { id: 'b', label: 'Full' }],
        mirrorToFeishu: true,
      },
    },
    {
      tool: 'manage_decision',
      arguments: {
        action: 'resolve',
        requestId: 'dec-res',
        decisionId: decisionIdSchema.parse('decision:0123456789abcdef01234567'),
        outcome: 'resolved',
        selectedOptionId: 'a',
        note: 'Owner picked canary.',
      },
    },
    {
      tool: 'manage_project_rule',
      arguments: {
        action: 'upsert',
        requestId: 'rule-1',
        key: 'deploy-policy',
        kind: 'rule',
        scope: { kind: 'project' },
        text: 'Never deploy without approval.',
      },
    },
    {
      tool: 'manage_project_rule',
      arguments: {
        action: 'archive',
        requestId: 'rule-2',
        key: 'deploy-policy',
        scope: { kind: 'project' },
        reason: 'Replaced.',
      },
    },
  ];

  for (const call of coordinatorCalls) {
    assert.deepEqual(coordinatorToolCallSchema.parse(call), call);
    assert.deepEqual(projectToolCallSchema.parse(call), call);
  }

  for (const retired of [
    { tool: 'project_action', arguments: { action: 'status' } },
    { tool: 'project_action', arguments: { action: 'record', requestId: 'r', key: 'k', text: 't', expectedVersion: 0 } },
    { tool: 'project_action', arguments: { action: 'open_group', requestId: 'g', taskId: 'w1' } },
  ]) {
    assert.equal(projectToolCallSchema.safeParse(retired).success, false);
    assert.equal(coordinatorToolCallSchema.safeParse(retired).success, false);
    assert.equal(workerToolCallSchema.safeParse(retired).success, false);
  }

  for (const coordinatorOnly of coordinatorCalls.filter(item =>
    ['send_group_message', 'manage_business_task', 'manage_worker', 'manage_decision', 'manage_project_rule'].includes(item.tool),
  )) {
    assert.equal(workerToolCallSchema.safeParse(coordinatorOnly).success, false);
  }

  assert.equal(
    workerToolCallSchema.safeParse({ tool: 'project_board', arguments: { view: 'my_task' } }).success,
    true,
  );
  assert.equal(
    workerToolCallSchema.safeParse({ tool: 'project_board', arguments: { view: 'active' } }).success,
    false,
  );
});

test('project_board validates role-specific views, task_detail requirement, and bounded pagination', () => {
  for (const view of ['active', 'triage_issues', 'archived', 'issues', 'comments', 'messages', 'rules'] as const) {
    const parsed = coordinatorProjectBoardArgsSchema.parse({ view, offset: 0, limit: 100 });
    assert.equal(parsed.view, view);
  }
  assert.equal(coordinatorProjectBoardArgsSchema.safeParse({ view: 'task_detail' }).success, false);
  assert.equal(
    coordinatorProjectBoardArgsSchema.safeParse({ view: 'task_detail', businessTaskId: businessTaskIdSchema.parse('bt-1') }).success,
    true,
  );
  for (const view of ['my_task', 'issues', 'comments', 'messages'] as const) {
    assert.equal(workerProjectBoardArgsSchema.parse({ view }).view, view);
  }
  for (const input of [
    { view: 'all' },
    { offset: -1 },
    { offset: 0.5 },
    { offset: Infinity },
    { offset: Number.MAX_SAFE_INTEGER + 1 },
    { limit: 0 },
    { limit: 101 },
    { limit: 1.5 },
    { limit: '10' },
    { cursor: 'next' },
  ]) {
    assert.equal(coordinatorProjectBoardArgsSchema.safeParse(input).success, false);
  }
});

test('manage_worker and manage_business_task schemas enforce invariants and reject invalid payloads', () => {
  const invalidWorker: unknown[] = [
    // Missing both businessTaskId and newTask
    { action: 'dispatch', requestId: 'd1', title: 'Work', prompt: 'Investigate.', execution: testExecution.worker },
    // Providing both businessTaskId and newTask
    {
      action: 'dispatch',
      requestId: 'd2',
      title: 'Work',
      prompt: 'Investigate.',
      execution: testExecution.worker,
      businessTaskId: businessTaskIdSchema.parse('bt-1'),
      newTask: { title: 'New task' },
    },
    // supersedeWorkerId with newTask
    {
      action: 'dispatch',
      requestId: 'd3',
      title: 'Work',
      prompt: 'Investigate.',
      execution: testExecution.worker,
      newTask: { title: 'New task' },
      supersedeWorkerId: 'w-old',
    },
    // Blank title or prompt
    { action: 'dispatch', requestId: 'd4', title: '   ', prompt: 'Investigate.', execution: testExecution.worker, newTask: { title: 'T' } },
    { action: 'dispatch', requestId: 'd5', title: 'Work', prompt: ' ', execution: testExecution.worker, newTask: { title: 'T' } },
    { action: 'dispatch', requestId: 'd6', title: 'Work', prompt: 'p'.repeat(131_073), execution: testExecution.worker, newTask: { title: 'T' } },
    // Both taskUpdate and closeTask on finish
    {
      action: 'finish',
      requestId: 'f1',
      workerTaskId: 'w-1',
      outcome: 'delivered',
      summary: 'Done',
      taskUpdate: { summary: 'U' },
      closeTask: { outcome: 'delivered' },
    },
  ];
  for (const input of invalidWorker) {
    assert.equal(manageWorkerArgsSchema.safeParse(input).success, false);
  }

  const invalidBusinessTask: unknown[] = [
    // waiting without structured waitingCategory/waitingSummary, or blocked without statusNote
    { action: 'create', requestId: 'c1', title: 'Wait task', status: 'waiting' },
    { action: 'create', requestId: 'c1b', title: 'Wait task note only', status: 'waiting', statusNote: 'only note' },
    { action: 'create', requestId: 'c1c', title: 'Wait task too long', status: 'waiting', waitingCategory: 'resource', waitingSummary: '等'.repeat(81) },
    { action: 'create', requestId: 'c1d', title: 'Open task with waiting fields', status: 'open', waitingCategory: 'resource', waitingSummary: 'not allowed' },
    { action: 'create', requestId: 'c2', title: 'Block task', status: 'blocked', statusNote: '   ' },
    // waitForTaskIds with open status
    { action: 'create', requestId: 'c3', title: 'Bad wait', status: 'open', waitForTaskIds: ['bt-0'] },
    // close with blank summary
    { action: 'close', requestId: 'cl1', businessTaskId: 'bt-1', outcome: 'delivered', summary: '   ' },
    // deliverables + addDeliverables mutually exclusive
    { action: 'update', requestId: 'u1', businessTaskId: 'bt-1', deliverables: ['a'], addDeliverables: ['b'] },
    // issueIds + addIssueIds mutually exclusive
    { action: 'update', requestId: 'u2', businessTaskId: 'bt-1', issueIds: ['i1'], addIssueIds: ['i2'] },
  ];
  for (const input of invalidBusinessTask) {
    assert.equal(manageBusinessTaskArgsSchema.safeParse(input).success, false);
  }
});

test('project creation is durable and idempotent while project and coordinator identities remain fixed', t => {
  const fx = fixture(t);
  assert.equal(fx.projects.project('alpha'), null);
  assert.equal(fx.projects.membership('unknown'), null);
  const created = fx.create();
  assert.equal(created.version, 0);
  assert.deepEqual(fx.projects.membership('coordinator'), { projectId: 'alpha', role: 'coordinator' });
  assert.deepEqual(fx.create(), created);
  fx.restart();
  assert.deepEqual(fx.create(), created);
  assert.throws(() => fx.create({ ...config(), directory: '/elsewhere' }));
  assert.throws(() => fx.create(config(), 'replacement'));
  assert.throws(() => fx.create(config('beta'), 'coordinator'));
  assert.equal(fx.projects.project('beta'), null);
});

test('membership rejects cross-project reuse, duplicate coordinators and missing issue associations', t => {
  const fx = fixture(t);
  fx.create(); fx.create(config('beta'), 'beta-coordinator');
  fx.addWorker('alpha', 'worker');
  assert.throws(() => fx.addWorker('beta', 'worker'));
  assert.throws(() => fx.store.actors.createCoordinator({
    id: 'second-coordinator', projectId: 'alpha', sourceId: 'second-coord', prompt: 'Duplicate', contextDirectory: fx.directory, skillPath: null,
  }));
  assert.throws(() => fx.addWorker('alpha', 'new-worker', 'missing'));
  assert.throws(() => fx.addWorker('missing', 'new-worker'));
  assert.equal(fx.projects.membership('new-worker'), null);
  assert.deepEqual(fx.projects.membership('worker'), { projectId: 'alpha', role: 'worker' });
});

test('issue snapshots persist immutable semantic revisions and replay distinct changes only', t => {
  const fx = fixture(t); fx.create();
  const original = source({ labels: ['project', 'enhancement'], assignees: ['alice', 'bob'] });
  const first = fx.write(() => fx.projects.issue('alpha', original));
  assert.equal(first.changed, true);
  assert.deepEqual(fx.projects.issue('alpha', original), { changed: false, eventId: first.eventId });
  const refresh = { ...original, labels: ['enhancement', 'project'], assignees: ['bob', 'alice'], updatedAt: '2026-11-12T02:00:00Z' };
  assert.deepEqual(fx.projects.issue('alpha', refresh), { changed: false, eventId: first.eventId });
  assert.deepEqual(fx.state().issues, [refresh]);
  const update = { ...refresh, title: 'Export CSV', updatedAt: '2026-11-12T03:00:00Z' };
  const second = fx.projects.issue('alpha', update);
  assert.equal(second.changed, true); assert.notEqual(second.eventId, first.eventId);
  fx.restart();
  assert.deepEqual(fx.projects.issue('alpha', update), { changed: false, eventId: second.eventId });
  assert.equal(fx.projects.issue('alpha', original).changed, false);
  assert.deepEqual(fx.state().issues, [update]);
  const third = fx.projects.issue('alpha', { ...original, updatedAt: '2026-11-12T04:00:00Z' });
  assert.equal(third.changed, true); assert.notEqual(third.eventId, first.eventId);
  const revisions = fx.projects.revisions('alpha', 'issue');
  assert.deepEqual(revisions.map(revision => [revision.eventId, revision.snapshot.title]),
    [[first.eventId, 'Support export'], [second.eventId, 'Export CSV'], [third.eventId, 'Support export']]);
  assert.equal(fx.state().version, 0);
});

test('owned issue updates retain closure and selector changes without invoking workflow policy', t => {
  const fx = fixture(t); fx.create();
  fx.projects.issue('alpha', source());
  const update = source({ state: 'closed', labels: [], assignees: [], body: 'Closed upstream.', updatedAt: '2026-11-12T05:00:00Z' });
  assert.equal(fx.projects.issue('alpha', update).changed, true);
  assert.deepEqual(fx.state().issues, [update]);
  assert.throws(() => fx.projects.issue('alpha', { ...update, repository: 'owner/other', updatedAt: '2026-11-12T06:00:00Z' }));
  assert.throws(() => fx.projects.issue('alpha', { ...update, number: 2, updatedAt: '2026-11-12T06:00:00Z' }));
  assert.throws(() => fx.projects.issue('alpha', { ...update, repository: 'owner/other', updatedAt: '2026-11-12T01:00:00Z' }));
  assert.deepEqual(fx.state().issues, [update]);
});

test('comment revisions preserve provenance, survive restart and deduplicate retried deliveries', t => {
  const fx = fixture(t); fx.create(); fx.projects.issue('alpha', source());
  const original = comment();
  const first = fx.projects.comment('alpha', original);
  assert.equal(first.changed, true);
  assert.deepEqual(fx.projects.comment('alpha', original), { changed: false, eventId: first.eventId });
  const refresh = { ...original, updatedAt: '2026-11-12T03:00:00Z' };
  assert.deepEqual(fx.projects.comment('alpha', refresh), { changed: false, eventId: first.eventId });
  const edit = { ...original, body: 'Preserve the original order.', updatedAt: '2026-11-12T04:00:00Z' };
  const second = fx.projects.comment('alpha', edit);
  assert.equal(second.changed, true); assert.notEqual(second.eventId, first.eventId);
  fx.restart();
  assert.deepEqual(fx.projects.comment('alpha', edit), { changed: false, eventId: second.eventId });
  assert.equal(fx.projects.comment('alpha', original).changed, false);
  assert.deepEqual(fx.state().comments, [edit]);
  assert.equal(fx.projects.comment('alpha', { ...original, updatedAt: '2026-11-12T05:00:00Z' }).changed, true);
  assert.deepEqual(fx.projects.revisions('alpha', 'comment').map(revision => revision.snapshot.body),
    [original.body, edit.body, original.body]);
});

test('comment identity cannot move to another issue or author and unknown source references fail atomically', t => {
  const fx = fixture(t); fx.create(); fx.projects.issue('alpha', source());
  assert.throws(() => fx.projects.comment('alpha', comment({ sourceId: 'missing' })));
  fx.projects.issue('alpha', source({ id: 'issue-2', number: 2 }));
  fx.projects.comment('alpha', comment());
  assert.throws(() => fx.projects.comment('alpha', comment({ sourceId: 'issue-2' })));
  assert.throws(() => fx.projects.comment('alpha', comment({ author: 'mallory' })));
  assert.throws(() => fx.projects.comment('alpha', comment({ author: 'mallory', updatedAt: '2026-11-11T01:00:00Z' })));
  assert.throws(() => fx.projects.comment('alpha', comment({ createdAt: '2026-11-11T02:00:00Z' })));
  assert.deepEqual(fx.state().comments, [comment()]);
  assert.equal(fx.projects.revisions('alpha', 'comment').length, 1);
});

test('semantic changes and reversions remain observable within the same upstream timestamp', t => {
  const fx = fixture(t); fx.create();
  const firstIssue = fx.projects.issue('alpha', source());
  const secondIssue = fx.projects.issue('alpha', source({ body: 'Changed.' }));
  const thirdIssue = fx.projects.issue('alpha', source());
  assert.equal(secondIssue.changed, true); assert.equal(thirdIssue.changed, true);
  assert.notEqual(firstIssue.eventId, thirdIssue.eventId);
  assert.deepEqual(fx.projects.issue('alpha', source()), { changed: false, eventId: thirdIssue.eventId });
  const firstComment = fx.projects.comment('alpha', comment());
  const secondComment = fx.projects.comment('alpha', comment({ body: 'Changed.' }));
  const thirdComment = fx.projects.comment('alpha', comment());
  assert.equal(secondComment.changed, true); assert.equal(thirdComment.changed, true);
  assert.notEqual(firstComment.eventId, thirdComment.eventId);
  assert.deepEqual(fx.projects.comment('alpha', comment()), { changed: false, eventId: thirdComment.eventId });
  assert.equal(fx.projects.revisions('alpha', 'issue').length, 3);
  assert.equal(fx.projects.revisions('alpha', 'comment').length, 3);
});

test('receipts scope request identity by project and caller and reject conflicting retries', t => {
  const fx = fixture(t); fx.create(); fx.create(config('beta'), 'beta-coordinator');
  fx.addWorker('alpha', 'worker');
  assert.equal(fx.projects.receipt('alpha', 'coordinator', 'same'), null);
  fx.projects.saveReceipt('alpha', 'coordinator', 'same', 'dispatch-one', { taskId: 'worker', status: 'created' }, 'manage_worker', 'dispatch');
  fx.projects.saveReceipt('alpha', 'coordinator', 'same', 'dispatch-one', { status: 'created', taskId: 'worker' }, 'manage_worker', 'dispatch');
  fx.projects.saveReceipt('alpha', 'worker', 'same', 'report-one', null, 'send_agent_message', null);
  fx.projects.saveReceipt('beta', 'beta-coordinator', 'same', 'dispatch-two', ['another-task'], 'manage_worker', 'dispatch');
  fx.restart();
  assert.deepEqual(fx.projects.receipt('alpha', 'coordinator', 'same'),
    { fingerprint: 'dispatch-one', status: 'committed', value: { taskId: 'worker', status: 'created' } });
  assert.deepEqual(fx.projects.receipt('alpha', 'worker', 'same'), { fingerprint: 'report-one', status: 'committed', value: null });
  assert.deepEqual(fx.projects.receipt('beta', 'beta-coordinator', 'same'), { fingerprint: 'dispatch-two', status: 'committed', value: ['another-task'] });
  assert.throws(() => fx.projects.saveReceipt('alpha', 'coordinator', 'same', 'different', {}, 'manage_worker', 'dispatch'));
  assert.throws(() => fx.projects.saveReceipt('alpha', 'coordinator', 'same', 'dispatch-one', { taskId: 'different' }, 'manage_worker', 'dispatch'));
  assert.throws(() => fx.projects.receipt('beta', 'coordinator', 'same'));
  assert.throws(() => fx.projects.saveReceipt('alpha', 'outsider', 'same', 'f', {}, 'manage_worker', 'dispatch'));
});

test('relational receipt composite primary key cannot collide on identifiers containing delimiters', t => {
  const fx = fixture(t); fx.create();
  fx.addWorker('alpha', 'worker:one');
  fx.addWorker('alpha', 'worker');
  fx.projects.saveReceipt('alpha', 'worker:one', 'two', 'f1', 'first', 'send_agent_message', null);
  fx.projects.saveReceipt('alpha', 'worker', 'one:two', 'f2', 'second', 'send_agent_message', null);
  assert.equal(fx.projects.receipt('alpha', 'worker:one', 'two')?.value, 'first');
  assert.equal(fx.projects.receipt('alpha', 'worker', 'one:two')?.value, 'second');
});

test('project rules and notes upsert/archive without expectedVersion lock, preserve immutable history, and remain idempotent', t => {
  const fx = fixture(t); fx.create();
  fx.addWorker('alpha', 'worker');

  const first = fx.write(() => fx.projects.upsertProjectNote('alpha', {
    requestId: 'rule-1',
    authorTaskId: 'coordinator',
    key: 'format',
    kind: 'rule',
    scope: { kind: 'project' },
    text: 'CSV.',
  }));
  assert.equal(first.version, 1);
  assert.equal(first.kind, 'rule');
  assert.equal(first.status, 'active');
  assert.equal(first.text, 'CSV.');
  assert.ok(first.createdAt > 0);

  // Overwriting same key without expectedVersion succeeds and increments version
  const second = fx.write(() => fx.projects.upsertProjectNote('alpha', {
    requestId: 'rule-2',
    authorTaskId: 'coordinator',
    key: 'format',
    kind: 'rule',
    scope: { kind: 'project' },
    text: 'JSON.',
  }));
  assert.equal(second.version, 2);

  // Worker cannot publish project/coordinator rules
  assert.throws(() => fx.projects.upsertProjectNote('alpha', {
    requestId: 'worker-forbidden',
    authorTaskId: 'worker',
    key: 'format',
    kind: 'rule',
    scope: { kind: 'project' },
    text: 'Forbidden.',
  }), /Only the coordinator/);

  // Archive records a new immutable archived version while keeping prior history
  const archived = fx.write(() => fx.projects.archiveProjectNote('alpha', {
    requestId: 'rule-archive-1',
    authorTaskId: 'coordinator',
    key: 'format',
    scope: { kind: 'project' },
    reason: 'Format rule retired',
  }));
  assert.equal(archived.version, 3);
  assert.equal(archived.status, 'archived');
  assert.match(archived.text, /Format rule retired/);

  fx.restart();

  // Idempotent retries replay original records cleanly
  assert.deepEqual(fx.projects.upsertProjectNote('alpha', {
    requestId: 'rule-1',
    authorTaskId: 'coordinator',
    key: 'format',
    kind: 'rule',
    scope: { kind: 'project' },
    text: 'CSV.',
  }), first);
  assert.deepEqual(fx.projects.archiveProjectNote('alpha', {
    requestId: 'rule-archive-1',
    authorTaskId: 'coordinator',
    key: 'format',
    scope: { kind: 'project' },
    reason: 'Format rule retired',
  }), archived);

  // Conflicting retry with same requestId fails
  assert.throws(() => fx.projects.upsertProjectNote('alpha', {
    requestId: 'rule-1',
    authorTaskId: 'coordinator',
    key: 'format',
    kind: 'rule',
    scope: { kind: 'project' },
    text: 'Changed.',
  }));
  assert.throws(() => fx.projects.upsertProjectNote('alpha', {
    requestId: 'outsider-req',
    authorTaskId: 'unknown',
    key: 'format',
    kind: 'rule',
    scope: { kind: 'project' },
    text: 'Nope.',
  }));

  assert.equal(fx.state().records.length, 3);
  assert.deepEqual(fx.projects.listCurrentNotes('alpha', { status: 'active' }), []);
  assert.equal(fx.projects.listCurrentNotes('alpha', { status: 'archived' }).length, 1);
});

test('projectStateSchema validates structural invariants', t => {
  const fx = fixture(t); fx.create();
  fx.projects.issue('alpha', source()); fx.projects.comment('alpha', comment());
  fx.projects.upsertProjectNote('alpha', {
    requestId: 'r',
    key: 'decision',
    kind: 'rule',
    scope: { kind: 'project' },
    text: 'CSV.',
    authorTaskId: 'coordinator',
  });
  const original = fx.state();
  const invalid: unknown[] = [
    { ...original, unknown: true },
    { ...original, coordinatorTaskId: 'different' }, { ...original, members: [] },
    { ...original, members: [...original.members, ...original.members] },
    { ...original, members: [...original.members, { taskId: 'other', role: 'coordinator' }] },
    { ...original, issues: [source(), source({ id: 'duplicate' })] },
    { ...original, comments: [comment(), comment()] },
    { ...original, comments: [comment({ sourceId: 'missing' })] },
    { ...original, version: 2 },
    { ...original, records: original.records.map(record => ({ ...record, authorTaskId: 'outsider' })) },
    { ...original, records: original.records.map(record => ({ ...record, version: 2 })) },
  ];
  for (const input of invalid) {
    assert.equal(projectStateSchema.safeParse(input).success, false);
  }
});

test('caller transactions atomically roll back project membership, revisions, records and receipts', t => {
  const fx = fixture(t);
  assert.throws(() => fx.write(() => { fx.create(); throw new Error('Abort create'); }));
  assert.equal(fx.projects.project('alpha'), null);
  assert.equal(fx.projects.membership('coordinator'), null);
  fx.create();
  const original = fx.state();
  assert.throws(() => fx.write(() => {
    fx.projects.issue('alpha', source()); fx.projects.comment('alpha', comment());
    fx.addWorker('alpha', 'worker', 'issue-1');
    fx.projects.upsertProjectNote('alpha', {
      requestId: 'r',
      key: 'decision',
      kind: 'rule',
      scope: { kind: 'project' },
      text: 'CSV.',
      authorTaskId: 'coordinator',
    });
    fx.projects.saveReceipt('alpha', 'coordinator', 'dispatch', 'f', { taskId: 'worker' }, 'manage_worker', 'dispatch');
    throw new Error('Abort dispatch');
  }));
  assert.deepEqual(fx.state(), original);
  assert.equal(fx.projects.membership('worker'), null);
  assert.equal(fx.projects.receipt('alpha', 'coordinator', 'dispatch'), null);
  assert.equal(fx.projects.revisions('alpha', 'issue').length, 0);
  assert.equal(fx.projects.revisions('alpha', 'comment').length, 0);
  fx.addWorker('alpha', 'worker');
  assert.deepEqual(fx.projects.membership('worker'), { projectId: 'alpha', role: 'worker' });
});

test('reads and returned snapshots do not alias persisted state', t => {
  const fx = fixture(t); fx.create(); fx.projects.issue('alpha', source());
  const snapshot = fx.state();
  snapshot.members.push({ taskId: 'invented', role: 'worker' });
  snapshot.issues[0]?.labels.push('unexpected');
  assert.equal(fx.projects.membership('invented'), null);
  assert.deepEqual(fx.state().issues, [source()]);
});

test('an open reader observes committed project changes and rejects uncommitted rollbacks', t => {
  const fx = fixture(t); fx.create(); fx.projects.issue('alpha', source());
  const reader = new ControlPlaneStore(fx.directory, { readOnly: true });
  t.after(() => reader.close());
  assert.equal(reader.projects.project('alpha')?.name, 'alpha');
  fx.store.db.prepare('UPDATE projects SET name = ? WHERE id = ?').run('Renamed project', 'alpha');
  assert.equal(reader.projects.project('alpha')?.name, 'Renamed project');
  assert.throws(() => fx.write(() => {
    fx.store.db.prepare('UPDATE projects SET name = ? WHERE id = ?').run('Uncommitted rename', 'alpha');
    assert.equal(fx.state().name, 'Uncommitted rename');
    assert.equal(reader.projects.project('alpha')?.name, 'Renamed project');
    throw new Error('Abort rename');
  }));
  assert.equal(fx.state().name, 'Renamed project');
  assert.equal(reader.projects.project('alpha')?.name, 'Renamed project');
});

test('routing snapshots contain only independent project identity and ownership facts', t => {
  const fx = fixture(t);
  assert.equal(fx.projects.routing('alpha'), null);
  fx.create();
  fx.write(() => {
    fx.projects.issue('alpha', source());
    fx.projects.comment('alpha', comment());
    fx.addWorker('alpha', 'worker', 'issue-1');
    fx.projects.upsertProjectNote('alpha', {
      requestId: 'record',
      key: 'decision',
      kind: 'rule',
      scope: { kind: 'project' },
      text: 'Preserve history.',
      authorTaskId: 'coordinator',
    });
  });
  const full = fx.state();
  const expected = {
    id: 'alpha', directory: '/projects/alpha', coordinatorTaskId: 'coordinator',
    issues: [{ id: 'issue-1', repository: 'owner/frontend', number: 1 }],
    members: [{ taskId: 'coordinator', role: 'coordinator' }, { taskId: 'worker', role: 'worker', issueId: 'issue-1' }],
  };
  const snapshot = fx.projects.routing('alpha'); assert.ok(snapshot);
  assert.deepEqual(snapshot, expected);
  snapshot.id = 'changed'; snapshot.directory = '/changed'; snapshot.coordinatorTaskId = 'changed';
  const issueItem = snapshot.issues[0]; assert.ok(issueItem); issueItem.id = 'changed'; issueItem.repository = 'other/repo'; issueItem.number = 7;
  const member = snapshot.members[1]; assert.ok(member); member.taskId = 'changed'; member.role = 'coordinator'; member.issueId = 'changed';
  snapshot.issues.splice(0); snapshot.members.push({ taskId: 'invented', role: 'worker' });
  assert.deepEqual(fx.projects.routing('alpha'), expected);
  assert.deepEqual(fx.state(), full);
});

test('routing snapshots observe local commits, rollbacks and external updates', t => {
  const fx = fixture(t); fx.create();
  const original = fx.projects.routing('alpha'); assert.ok(original);
  fx.write(() => fx.projects.issue('alpha', source()));
  const committed = fx.projects.routing('alpha'); assert.ok(committed);
  assert.equal(committed.issues.length, 1);
  assert.equal(original.issues.length, 0);
  assert.throws(() => fx.write(() => {
    fx.projects.issue('alpha', source({ id: 'issue-2', number: 2 }));
    fx.addWorker('alpha', 'temporary', 'issue-2');
    assert.equal(fx.projects.routing('alpha')?.issues.length, 2);
    assert.equal(fx.projects.routing('alpha')?.members.length, 2);
    throw new Error('Abort routes');
  }), /Abort routes/);
  assert.deepEqual(fx.projects.routing('alpha'), committed);
  fx.addWorker('alpha', 'worker', 'issue-1');
  assert.equal(fx.projects.routing('alpha')?.members.length, 2);
  const external = new DatabaseSync(join(fx.directory, 'tasks.sqlite'));
  t.after(() => external.close());
  external.prepare("UPDATE projects SET canonical_directory = '/external/alpha' WHERE id = 'alpha'").run();
  assert.equal(fx.projects.routing('alpha')?.directory, '/external/alpha');
});
