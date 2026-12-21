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
  coordinatorActionSchema,
  coordinatorHostToolNames,
  coordinatorToolCallSchema,
  projectActionSchema,
  workerActionSchema,
  workerHostToolNames,
  workerToolCallSchema,
  type ProjectAction,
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
        execution: testExecution.worker,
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

test('project actions are discriminated strict shapes with role-scoped coordinator vs worker schemas', () => {
  const actions: ProjectAction[] = [
    { action: 'status' },
    { action: 'schedule_reminder', requestId: 'rem', dueAt: 1_700_000_000_000, text: 'Recheck.' },
    { action: 'cancel_reminder', requestId: 'cancel', reminderId: 'rem-1' },
    { action: 'dispatch', execution: testExecution.worker, requestId: 'd', prompt: 'Investigate.', role: 'worker' },
    {
      action: 'set_business_task_lifecycle', requestId: 'biz', businessTaskId: businessTaskIdSchema.parse('bt-1'), expectedVersion: 1,
      lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'Shipped.' },
    },
    { action: 'complete_task', requestId: 'done', taskId: 'worker-1', outcome: 'delivered', summary: 'Done.', deliveryReferences: [] },
    {
      action: 'request_decision', requestId: 'dec-req', title: 'Choose rollout', summary: 'Pick rollout path.',
      options: [{ id: 'a', label: 'Canary', recommended: true }, { id: 'b', label: 'Full' }], mirrorToFeishu: true,
    },
    {
      action: 'resolve_decision', requestId: 'dec-res', decisionId: decisionIdSchema.parse('decision:0123456789abcdef01234567'),
      outcome: 'resolved', selectedOptionId: 'a', note: 'Owner picked canary.',
    },
    { action: 'record', requestId: 'n', key: 'decision', text: 'CSV.', expectedVersion: 0 },
  ];
  for (const action of actions) {
    assert.deepEqual(projectActionSchema.parse(action), action);
    assert.deepEqual(coordinatorActionSchema.parse(action), action);
  }
  assert.deepEqual(projectActionSchema.parse({ action: 'dispatch', execution: testExecution.worker, requestId: 'd', prompt: 'Investigate.' }), actions[3]);
  for (const retiredOpenGroup of [
    { action: 'open_group', requestId: 'grp', taskId: 'worker-1' },
    { action: 'open_group', requestId: 'self-grp' },
  ]) {
    assert.equal(projectActionSchema.safeParse(retiredOpenGroup).success, false);
    assert.equal(coordinatorActionSchema.safeParse(retiredOpenGroup).success, false);
    assert.equal(workerActionSchema.safeParse(retiredOpenGroup).success, false);
  }
  const groupCall = { tool: 'send_group_message', arguments: { requestId: 'grp-msg', text: 'Update owner.' } };
  assert.equal(coordinatorToolCallSchema.safeParse(groupCall).success, true);
  assert.equal(workerToolCallSchema.safeParse(groupCall).success, false);
  assert.deepEqual(coordinatorHostToolNames, ['project_action', 'send_agent_message', 'send_group_message']);
  assert.deepEqual(workerHostToolNames, ['project_action', 'send_agent_message']);
  assert.deepEqual(workerActionSchema.parse({ action: 'record', requestId: 'n', key: 'note', text: 'Local.', expectedVersion: 0, scope: { kind: 'task', taskId: 'worker-1' } }),
    { action: 'record', requestId: 'n', key: 'note', text: 'Local.', expectedVersion: 0, scope: { kind: 'task', taskId: 'worker-1' } });
  for (const scope of [{ kind: 'project' }, { kind: 'coordinator' }]) {
    assert.equal(workerActionSchema.safeParse({ action: 'record', requestId: 'n', key: 'note', text: 'Global.', expectedVersion: 0, scope }).success, false);
  }
  for (const coordinatorOnly of actions.filter(item => ['dispatch', 'set_business_task_lifecycle', 'complete_task', 'request_decision', 'resolve_decision'].includes(item.action))) {
    assert.equal(workerActionSchema.safeParse(coordinatorOnly).success, false);
  }
  for (const action of actions) assert.equal(projectActionSchema.safeParse({ ...action, projectId: 'other' }).success, false);
});

test('status accepts optional bounded paging without injecting defaults', () => {
  const unpaged: ProjectAction = { action: 'status' };
  assert.deepEqual(projectActionSchema.parse(unpaged), unpaged);
  for (const section of ['overview', 'issues', 'comments', 'records', 'tasks', 'messages', 'business_tasks', 'decisions'] as const) {
    const action = { action: 'status' as const, section, offset: 0, limit: 100 };
    assert.deepEqual(projectActionSchema.parse(action), action);
  }
  for (const input of [{ section: 'all' }, { offset: -1 }, { offset: 0.5 }, { offset: Infinity },
    { offset: Number.MAX_SAFE_INTEGER + 1 }, { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: '10' }, { cursor: 'next' }]) {
    assert.equal(projectActionSchema.safeParse({ action: 'status', ...input }).success, false);
  }
  assert.deepEqual(projectActionSchema.parse({ action: 'status', offset: 20 }), { action: 'status', offset: 20 });
});

test('project actions reject blank or oversized payloads, retired actions and invalid record versions', () => {
  const invalid: unknown[] = [
    { action: 'dispatch', execution: testExecution.worker, requestId: 'd', prompt: ' ' },
    { action: 'dispatch', execution: testExecution.worker, requestId: 'd', prompt: 'p'.repeat(131_073) },
    { action: 'dispatch', execution: testExecution.worker, requestId: 'd', prompt: 'Work.', role: 'coordinator' },
    { action: 'send', requestId: '', taskId: 'w', text: 'Hello.' },
    { action: 'send', requestId: 's', taskId: 'w'.repeat(513), text: 'Hello.' },
    { action: 'send', requestId: 's', taskId: 'w', text: '' },
    { action: 'report', requestId: 'r', kind: 'approval', text: 'Approved.' },
    { action: 'record', requestId: 'n', key: 'decision', text: 'CSV.', expectedVersion: -1 },
    { action: 'record', requestId: 'n', key: 'decision', text: 'CSV.', expectedVersion: 0.5 },
    { action: 'record', requestId: 'n', key: 'decision', text: 'CSV.', expectedVersion: Number.MAX_SAFE_INTEGER + 1 },
    { action: 'open_group', requestId: ' ' },
    { action: 'open_group', requestId: 'grp', taskId: 'worker-1' },
    { action: 'open_group', requestId: 'self-grp' },
    { action: 'cleanup_artifacts', requestId: 'r', taskId: 'w', scopeIds: [] },
    { action: 'list_reminders' },
    { action: 'control', requestId: 'r', taskId: 'w', operation: 'pause' },
    { action: 'unknown' },
  ];
  for (const action of invalid) assert.equal(projectActionSchema.safeParse(action).success, false);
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
  assert.throws(() => projectActionSchema.parse({ action: 'dispatch', execution: testExecution.worker, requestId: 'v', prompt: 'Verify.', role: 'verifier', issueId: 'issue-1' }));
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
  fx.projects.saveReceipt('alpha', 'coordinator', 'same', 'dispatch-one', { taskId: 'worker', status: 'created' });
  fx.projects.saveReceipt('alpha', 'coordinator', 'same', 'dispatch-one', { status: 'created', taskId: 'worker' });
  fx.projects.saveReceipt('alpha', 'worker', 'same', 'report-one', null);
  fx.projects.saveReceipt('beta', 'beta-coordinator', 'same', 'dispatch-two', ['another-task']);
  fx.restart();
  assert.deepEqual(fx.projects.receipt('alpha', 'coordinator', 'same'),
    { fingerprint: 'dispatch-one', status: 'committed', value: { taskId: 'worker', status: 'created' } });
  assert.deepEqual(fx.projects.receipt('alpha', 'worker', 'same'), { fingerprint: 'report-one', status: 'committed', value: null });
  assert.deepEqual(fx.projects.receipt('beta', 'beta-coordinator', 'same'), { fingerprint: 'dispatch-two', status: 'committed', value: ['another-task'] });
  assert.throws(() => fx.projects.saveReceipt('alpha', 'coordinator', 'same', 'different', {}));
  assert.throws(() => fx.projects.saveReceipt('alpha', 'coordinator', 'same', 'dispatch-one', { taskId: 'different' }));
  assert.throws(() => fx.projects.receipt('beta', 'coordinator', 'same'));
  assert.throws(() => fx.projects.saveReceipt('alpha', 'outsider', 'same', 'f', {}));
});

test('relational receipt composite primary key cannot collide on identifiers containing delimiters', t => {
  const fx = fixture(t); fx.create();
  fx.addWorker('alpha', 'worker:one');
  fx.addWorker('alpha', 'worker');
  fx.projects.saveReceipt('alpha', 'worker:one', 'two', 'f1', 'first');
  fx.projects.saveReceipt('alpha', 'worker', 'one:two', 'f2', 'second');
  assert.equal(fx.projects.receipt('alpha', 'worker:one', 'two')?.value, 'first');
  assert.equal(fx.projects.receipt('alpha', 'worker', 'one:two')?.value, 'second');
});

test('record CAS rejects stale writers and idempotent retries preserve immutable history', t => {
  const fx = fixture(t); fx.create();
  fx.addWorker('alpha', 'worker');
  const original = { requestId: 'decision-1', key: 'format', text: 'CSV.', expectedVersion: 0, authorTaskId: 'coordinator' };
  const first = fx.write(() => fx.projects.record('alpha', original));
  assert.equal(first.version, 1);
  assert.equal(first.records[0]?.text, 'CSV.');
  assert.ok((first.records[0]?.createdAt ?? 0) > 0);
  assert.throws(() => fx.projects.record('alpha', { ...original, requestId: 'stale', text: 'JSON.' }));
  const second = fx.write(() => fx.projects.record('alpha', {
    requestId: 'decision-2', key: 'format', text: 'JSON.', expectedVersion: 1, authorTaskId: 'worker',
  }));
  assert.equal(second.version, 2);
  fx.restart();
  assert.deepEqual(fx.projects.record('alpha', original), second);
  assert.equal(fx.state().records.length, 2);
  assert.throws(() => fx.projects.record('alpha', { ...original, key: 'other' }));
  assert.throws(() => fx.projects.record('alpha', { ...original, text: 'Changed.' }));
  assert.throws(() => fx.projects.record('alpha', { ...original, expectedVersion: 2 }));
  assert.throws(() => fx.projects.record('alpha', { ...original, requestId: 'outsider', expectedVersion: 2, authorTaskId: 'unknown' }));
  assert.deepEqual(fx.state(), second);
});

test('record request IDs are scoped to their author while the CAS version is project-wide', t => {
  const fx = fixture(t); fx.create();
  fx.addWorker('alpha', 'second-worker');
  const input = { requestId: 'shared', key: 'evidence', text: 'Author report.', expectedVersion: 0, authorTaskId: 'coordinator' };
  fx.projects.record('alpha', input);
  const second = fx.projects.record('alpha', { ...input, text: 'Worker result.', expectedVersion: 1, authorTaskId: 'second-worker' });
  assert.deepEqual(second.records.map(record => [record.authorTaskId, record.version]), [['coordinator', 1], ['second-worker', 2]]);
});

test('projectStateSchema validates structural invariants', t => {
  const fx = fixture(t); fx.create();
  fx.projects.issue('alpha', source()); fx.projects.comment('alpha', comment());
  fx.projects.record('alpha', { requestId: 'r', key: 'decision', text: 'CSV.', expectedVersion: 0, authorTaskId: 'coordinator' });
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
    fx.projects.record('alpha', { requestId: 'r', key: 'decision', text: 'CSV.', expectedVersion: 0, authorTaskId: 'coordinator' });
    fx.projects.saveReceipt('alpha', 'coordinator', 'dispatch', 'f', { taskId: 'worker' });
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
    fx.projects.record('alpha', { requestId: 'record', key: 'decision', text: 'Preserve history.', expectedVersion: 0, authorTaskId: 'coordinator' });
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
