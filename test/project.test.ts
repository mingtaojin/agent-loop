import { testExecution } from './test-config.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { businessTaskIdSchema } from '../src/business-task.js';
import { configSchema } from '../src/config.js';
import { taskSchema, type Source, type SourceComment } from '../src/domain.js';
import { ProjectLedger, coordinatorActionSchema, matchesProjectIssue, projectActionSchema, projectConfigSchema, projectConfigInputSchema, projectStateSchema,
  workerActionSchema, type ProjectAction, type ProjectConfig, type ProjectState } from '../src/project.js';
import { Store } from '../src/store.js';

function config(id = 'alpha'): ProjectConfig {
  return projectConfigSchema.parse({ id, name: id, directory: `/projects/${id}`,
    repositories: [{ name: 'owner/frontend', labelsAny: ['project'], assigneesAny: ['alice'] },
      { name: 'owner/backend', assigneesAny: ['bob'] }] });
}
function source(fields: Partial<Source> = {}): Source {
  return { id: 'issue-1', repository: 'owner/frontend', number: 1, url: 'https://example.test/issues/1',
    title: 'Support export', body: 'Export the selected rows.', state: 'open', assignees: [], labels: ['project'],
    nativeType: 'Feature', updatedAt: '2026-11-12T01:00:00Z', isPullRequest: false, ...fields };
}
function comment(fields: Partial<SourceComment> = {}): SourceComment {
  return { id: 'comment-1', sourceId: 'issue-1', url: 'https://example.test/issues/1#comment-1',
    author: 'alice', body: 'Keep the selected order.', createdAt: '2026-11-12T02:00:00Z', updatedAt: '2026-11-12T02:00:00Z', ...fields };
}
function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'project-ledger-'));
  let store = new Store(directory);
  let ledger = new ProjectLedger(store);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return {
    directory,
    get store() { return store; }, get ledger() { return ledger; },
    create(projectConfig = config(), coordinator = 'coordinator') {
      return store.transaction(() => ledger.create(projectConfig, coordinator));
    },
    write<T>(action: (ledger: ProjectLedger) => T): T { return store.transaction(() => action(ledger)); },
    restart() { store.close(); store = new Store(directory); ledger = new ProjectLedger(store); },
    persisted(projectId = 'alpha') {
      const payload = store.meta(`project:${JSON.stringify(['state', projectId])}`);
      assert.notEqual(payload, null);
      return z.strictObject({ state: projectStateSchema,
        issueRevisions: z.array(z.object({ eventId: z.string(), source: z.object({ id: z.string(), title: z.string(), body: z.string() }) })),
        commentRevisions: z.array(z.object({ eventId: z.string(), comment: z.object({ id: z.string(), body: z.string() }) })),
      }).parse(JSON.parse(payload ?? 'null'));
    },
  };
}
function state(ledger: ProjectLedger, projectId = 'alpha'): ProjectState {
  const result = ledger.project(projectId);
  assert.ok(result);
  return result;
}

test('project config applies defaults and rejects empty selectors, duplicate repositories and unexpected settings', () => {
  const project = config();
  assert.equal(project.instructions, '');
  assert.equal('supervisionIntervalMs' in project, false);
  assert.deepEqual(project.repositories[1]?.labelsAny, []);
  const invalid: unknown[] = [
    { ...project, id: '' }, { ...project, id: ' ' }, { ...project, id: 'a\0b' },
    { ...project, name: ' ' }, { ...project, directory: '' }, { ...project, directory: 'a\0b' },
    { ...project, repositories: [{ name: 'owner/frontend' }] },
    { ...project, repositories: [{ name: 'owner/frontend', labelsAny: [' '] }] },
    { ...project, repositories: [{ name: 'invalid', labelsAny: ['project'] }] },
    { ...project, repositories: [{ name: 'owner/frontend', labelsAny: ['project'], taskTypes: ['bug'] }] },
    { ...project, repositories: [project.repositories[0], project.repositories[0]] },
    { ...project, repositories: [project.repositories[0], { ...project.repositories[0], name: 'OWNER/Frontend' }] },
    { ...project, instructions: 'a'.repeat(131_073) }, { ...project, supervisionIntervalMs: 0 },
    { ...project, supervisionIntervalMs: 1.5 }, { ...project, supervisionIntervalMs: 2_147_483_648 },
    { ...project, workflow: 'bug-fix' },
  ];
  for (const input of invalid) assert.equal(projectConfigSchema.safeParse(input).success, false);
  assert.deepEqual(projectConfigSchema.parse({ ...project, repositories: [] }).repositories, []);
});

test('automatic repositories can use criteria alone while explicit selectors remain an AND gate', () => {
  const automatic = projectConfigSchema.parse({ ...config(), repositories: [{ name: 'owner/frontend', criteria: { taskTypes: ['bug'], assigneesAny: ['alice'] } }] });
  const bug = source({ nativeType: 'Bug', labels: [], assignees: ['alice'] });
  assert.equal(matchesProjectIssue(bug, automatic), true);
  assert.equal(matchesProjectIssue({ ...bug, assignees: [] }, automatic), false);
  assert.equal(matchesProjectIssue({ ...bug, nativeType: 'Feature' }, automatic), false);
  const explicit = projectConfigSchema.parse({ ...automatic, repositories: [{ ...automatic.repositories[0], labelsAny: ['selected'] }] });
  assert.equal(matchesProjectIssue(bug, explicit), false);
  assert.equal(matchesProjectIssue({ ...bug, labels: ['selected'] }, explicit), true);
});

test('project intake uses label OR assignee with no task-type gate, and only open issues in owned repositories', () => {
  const project = config();
  assert.equal(matchesProjectIssue(source(), project), true);
  assert.equal(matchesProjectIssue(source({ labels: [], assignees: ['ALICE'], nativeType: 'Unmapped' }), project), true);
  assert.equal(matchesProjectIssue(source({ labels: [], assignees: ['bob'], repository: 'OWNER/BACKEND' }), project), true);
  assert.equal(matchesProjectIssue(source({ labels: ['bug', 'enhancement', 'project'], nativeType: null }), project), true);
  assert.equal(matchesProjectIssue(source({ labels: [], assignees: ['other'] }), project), false);
  assert.equal(matchesProjectIssue(source({ repository: 'other/frontend', assignees: ['alice'] }), project), false);
  assert.equal(matchesProjectIssue(source({ state: 'closed' }), project), false);
  assert.equal(matchesProjectIssue(source({ isPullRequest: true }), project), false);
});

test('project intake can require an assigned account AND Bug classification', () => {
  const project = projectConfigSchema.parse({ id: 'opentest', name: 'OpenTest', directory: '/projects/opentest',
    repositories: [{ name: 'crysound/OpenTest', assigneesAny: ['mingtaojin'], criteria: {
      taskTypes: ['bug'], typeLabels: { bug: 'bug', '类型:缺陷': 'bug', enhancement: 'feature' },
    } }] });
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
    { action: 'set_business_task_lifecycle', requestId: 'biz', businessTaskId: businessTaskIdSchema.parse('bt-1'), expectedVersion: 1,
      lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'Shipped.' } },
    { action: 'complete_task', requestId: 'done', taskId: 'worker-1', outcome: 'delivered', summary: 'Done.', deliveryReferences: [] },
    { action: 'cleanup_artifacts', requestId: 'clean', taskId: 'worker-1', scopeIds: ['scope-1'] },
    { action: 'open_group', requestId: 'grp', taskId: 'worker-1' },
    { action: 'record', requestId: 'n', key: 'decision', text: 'CSV.', expectedVersion: 0 },
  ];
  for (const action of actions) {
    assert.deepEqual(projectActionSchema.parse(action), action);
    assert.deepEqual(coordinatorActionSchema.parse(action), action);
  }
  assert.deepEqual(projectActionSchema.parse({ action: 'dispatch', execution: testExecution.worker, requestId: 'd', prompt: 'Investigate.' }), actions[3]);
  assert.deepEqual(workerActionSchema.parse({ action: 'open_group', requestId: 'self-grp' }), { action: 'open_group', requestId: 'self-grp' });
  assert.equal(coordinatorActionSchema.safeParse({ action: 'open_group', requestId: 'self-grp' }).success, false);
  assert.deepEqual(workerActionSchema.parse({ action: 'record', requestId: 'n', key: 'note', text: 'Local.', expectedVersion: 0, scope: { kind: 'task', taskId: 'worker-1' } }),
    { action: 'record', requestId: 'n', key: 'note', text: 'Local.', expectedVersion: 0, scope: { kind: 'task', taskId: 'worker-1' } });
  for (const scope of [{ kind: 'project' }, { kind: 'coordinator' }]) {
    assert.equal(workerActionSchema.safeParse({ action: 'record', requestId: 'n', key: 'note', text: 'Global.', expectedVersion: 0, scope }).success, false);
  }
  for (const coordinatorOnly of actions.filter(item => ['dispatch', 'set_business_task_lifecycle', 'complete_task', 'cleanup_artifacts'].includes(item.action))) {
    assert.equal(workerActionSchema.safeParse(coordinatorOnly).success, false);
  }
  for (const action of actions) assert.equal(projectActionSchema.safeParse({ ...action, projectId: 'other' }).success, false);
});

test('status accepts optional bounded paging without injecting defaults', () => {
  const unpaged: ProjectAction = { action: 'status' };
  assert.deepEqual(projectActionSchema.parse(unpaged), unpaged);
  for (const section of ['overview', 'issues', 'comments', 'records', 'tasks', 'intakes', 'closeout', 'messages', 'business_tasks'] as const) {
    const action = { action: 'status' as const, section, offset: 0, limit: 100 };
    assert.deepEqual(projectActionSchema.parse(action), action);
  }
  for (const input of [{ section: 'all' }, { offset: -1 }, { offset: 0.5 }, { offset: Infinity },
    { offset: Number.MAX_SAFE_INTEGER + 1 }, { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: '10' }, { cursor: 'next' }])
    assert.equal(projectActionSchema.safeParse({ action: 'status', ...input }).success, false);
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
    { action: 'cleanup_artifacts', requestId: 'r', taskId: 'w', scopeIds: [] },
    { action: 'list_reminders' },
    { action: 'control', requestId: 'r', taskId: 'w', operation: 'pause' },
    { action: 'unknown' },
  ];
  for (const action of invalid) assert.equal(projectActionSchema.safeParse(action).success, false);
});

test('project creation is durable and idempotent while project and coordinator identities remain fixed', t => {
  const fx = fixture(t);
  assert.equal(fx.ledger.project('alpha'), null);
  assert.equal(fx.ledger.membership('unknown'), null);
  const created = fx.create();
  assert.equal(created.version, 0);
  assert.deepEqual(fx.ledger.membership('coordinator'), { projectId: 'alpha', role: 'coordinator' });
  assert.deepEqual(fx.create(), created);
  fx.restart();
  assert.deepEqual(fx.create(), created);
  assert.throws(() => fx.create({ ...config(), directory: '/elsewhere' }));
  assert.throws(() => fx.create(config(), 'replacement'));
  assert.throws(() => fx.create(config('beta'), 'coordinator'));
  assert.equal(fx.ledger.project('beta'), null);
});

test('membership adopts existing tasks without rewriting their payload or creating a new execution', t => {
  const fx = fixture(t);
  const task = taskSchema.parse({ id: 'existing', sourceId: 'manual-existing', source: { kind: 'manual', message: {
    id: 'original', chatId: 'existing-chat', senderId: 'owner', text: 'Existing work.', attachments: [], createdAt: 1,
  } }, contextDirectory: '/existing', resources: [], status: 'running', reason: null,
  prompt: 'Original prompt.', promptHash: 'original', skillPath: null, chatId: 'existing-chat', threadId: 'existing-thread',
  turnId: 'active-turn', lastHandledTurnId: null, requests: [], createdAt: 1, updatedAt: 2 });
  fx.store.saveTask(task);
  fx.create();
  fx.write(ledger => ledger.issue('alpha', source()));
  fx.write(ledger => ledger.addMember('alpha', task.id, 'worker', 'issue-1'));
  fx.write(ledger => ledger.addMember('alpha', task.id, 'worker', 'issue-1'));
  assert.deepEqual(fx.store.task(task.id), task);
  assert.equal(fx.store.tasks().length, 1);
  assert.equal(fx.store.inputs(task.id).length, 0);
  fx.restart();
  assert.deepEqual(fx.ledger.membership(task.id), { projectId: 'alpha', role: 'worker' });
  assert.deepEqual(state(fx.ledger).members, [{ taskId: 'coordinator', role: 'coordinator' },
    { taskId: 'existing', role: 'worker', issueId: 'issue-1' }]);
  assert.deepEqual(fx.store.task(task.id), task);
});

test('membership rejects cross-project reuse, role changes and missing issue associations', t => {
  const fx = fixture(t);
  fx.create(); fx.create(config('beta'), 'beta-coordinator');
  fx.write(ledger => ledger.addMember('alpha', 'worker', 'worker'));
  assert.throws(() => fx.write(ledger => ledger.addMember('beta', 'worker', 'worker')));
  assert.throws(() => projectActionSchema.parse({ action: 'dispatch', execution: testExecution.worker, requestId: 'v', prompt: 'Verify.', role: 'verifier', issueId: 'issue-1' }));
  assert.throws(() => fx.write(ledger => ledger.addMember('alpha', 'second-coordinator', 'coordinator')));
  assert.throws(() => fx.write(ledger => ledger.addMember('alpha', 'new-worker', 'worker', 'missing')));
  assert.throws(() => fx.write(ledger => ledger.addMember('missing', 'new-worker', 'worker')));
  assert.equal(fx.ledger.membership('new-worker'), null);
  assert.deepEqual(fx.ledger.membership('worker'), { projectId: 'alpha', role: 'worker' });
});

test('issue snapshots persist immutable semantic revisions and replay distinct changes only', t => {
  const fx = fixture(t); fx.create();
  const original = source({ labels: ['project', 'enhancement'], assignees: ['alice', 'bob'] });
  const first = fx.write(ledger => ledger.issue('alpha', original));
  assert.equal(first.changed, true);
  assert.deepEqual(fx.ledger.issue('alpha', original), { changed: false, eventId: first.eventId });
  const refresh = { ...original, labels: ['enhancement', 'project'], assignees: ['bob', 'alice'], updatedAt: '2026-11-12T02:00:00Z' };
  assert.deepEqual(fx.ledger.issue('alpha', refresh), { changed: false, eventId: first.eventId });
  assert.deepEqual(state(fx.ledger).issues, [refresh]);
  const update = { ...refresh, title: 'Export CSV', updatedAt: '2026-11-12T03:00:00Z' };
  const second = fx.ledger.issue('alpha', update);
  assert.equal(second.changed, true); assert.notEqual(second.eventId, first.eventId);
  fx.restart();
  assert.deepEqual(fx.ledger.issue('alpha', update), { changed: false, eventId: second.eventId });
  assert.equal(fx.ledger.issue('alpha', original).changed, false);
  assert.deepEqual(state(fx.ledger).issues, [update]);
  const third = fx.ledger.issue('alpha', { ...original, updatedAt: '2026-11-12T04:00:00Z' });
  assert.equal(third.changed, true); assert.notEqual(third.eventId, first.eventId);
  const document = fx.persisted();
  assert.deepEqual(document.issueRevisions.map(revision => [revision.eventId, revision.source.title]),
    [[first.eventId, 'Support export'], [second.eventId, 'Export CSV'], [third.eventId, 'Support export']]);
  assert.equal(document.state.version, 0);
});

test('owned issue updates retain closure and selector changes without invoking workflow policy', t => {
  const fx = fixture(t); fx.create();
  fx.ledger.issue('alpha', source());
  const update = source({ state: 'closed', labels: [], assignees: [], body: 'Closed upstream.', updatedAt: '2026-11-12T05:00:00Z' });
  assert.equal(fx.ledger.issue('alpha', update).changed, true);
  assert.deepEqual(state(fx.ledger).issues, [update]);
  assert.throws(() => fx.ledger.issue('alpha', { ...update, repository: 'owner/other', updatedAt: '2026-11-12T06:00:00Z' }));
  assert.throws(() => fx.ledger.issue('alpha', { ...update, number: 2, updatedAt: '2026-11-12T06:00:00Z' }));
  assert.throws(() => fx.ledger.issue('alpha', { ...update, repository: 'owner/other', updatedAt: '2026-11-12T01:00:00Z' }));
  assert.deepEqual(state(fx.ledger).issues, [update]);
});

test('comment revisions preserve provenance, survive restart and deduplicate retried deliveries', t => {
  const fx = fixture(t); fx.create(); fx.ledger.issue('alpha', source());
  const original = comment();
  const first = fx.ledger.comment('alpha', original);
  assert.equal(first.changed, true);
  assert.deepEqual(fx.ledger.comment('alpha', original), { changed: false, eventId: first.eventId });
  const refresh = { ...original, updatedAt: '2026-11-12T03:00:00Z' };
  assert.deepEqual(fx.ledger.comment('alpha', refresh), { changed: false, eventId: first.eventId });
  const edit = { ...original, body: 'Preserve the original order.', updatedAt: '2026-11-12T04:00:00Z' };
  const second = fx.ledger.comment('alpha', edit);
  assert.equal(second.changed, true); assert.notEqual(second.eventId, first.eventId);
  fx.restart();
  assert.deepEqual(fx.ledger.comment('alpha', edit), { changed: false, eventId: second.eventId });
  assert.equal(fx.ledger.comment('alpha', original).changed, false);
  assert.deepEqual(state(fx.ledger).comments, [edit]);
  assert.equal(fx.ledger.comment('alpha', { ...original, updatedAt: '2026-11-12T05:00:00Z' }).changed, true);
  assert.deepEqual(fx.persisted().commentRevisions.map(revision => revision.comment.body),
    [original.body, edit.body, original.body]);
});

test('comment identity cannot move to another issue or author and unknown source references fail atomically', t => {
  const fx = fixture(t); fx.create(); fx.ledger.issue('alpha', source());
  assert.throws(() => fx.ledger.comment('alpha', comment({ sourceId: 'missing' })));
  fx.ledger.issue('alpha', source({ id: 'issue-2', number: 2 }));
  fx.ledger.comment('alpha', comment());
  assert.throws(() => fx.ledger.comment('alpha', comment({ sourceId: 'issue-2' })));
  assert.throws(() => fx.ledger.comment('alpha', comment({ author: 'mallory' })));
  assert.throws(() => fx.ledger.comment('alpha', comment({ author: 'mallory', updatedAt: '2026-11-11T01:00:00Z' })));
  assert.throws(() => fx.ledger.comment('alpha', comment({ createdAt: '2026-11-11T02:00:00Z' })));
  assert.deepEqual(state(fx.ledger).comments, [comment()]);
  assert.equal(fx.persisted().commentRevisions.length, 1);
});

test('semantic changes and reversions remain observable within the same upstream timestamp', t => {
  const fx = fixture(t); fx.create();
  const firstIssue = fx.ledger.issue('alpha', source());
  const secondIssue = fx.ledger.issue('alpha', source({ body: 'Changed.' }));
  const thirdIssue = fx.ledger.issue('alpha', source());
  assert.equal(secondIssue.changed, true); assert.equal(thirdIssue.changed, true);
  assert.notEqual(firstIssue.eventId, thirdIssue.eventId);
  assert.deepEqual(fx.ledger.issue('alpha', source()), { changed: false, eventId: thirdIssue.eventId });
  const firstComment = fx.ledger.comment('alpha', comment());
  const secondComment = fx.ledger.comment('alpha', comment({ body: 'Changed.' }));
  const thirdComment = fx.ledger.comment('alpha', comment());
  assert.equal(secondComment.changed, true); assert.equal(thirdComment.changed, true);
  assert.notEqual(firstComment.eventId, thirdComment.eventId);
  assert.deepEqual(fx.ledger.comment('alpha', comment()), { changed: false, eventId: thirdComment.eventId });
  assert.equal(fx.persisted().issueRevisions.length, 3);
  assert.equal(fx.persisted().commentRevisions.length, 3);
});

test('receipts scope request identity by project and caller and reject conflicting retries', t => {
  const fx = fixture(t); fx.create(); fx.create(config('beta'), 'beta-coordinator');
  fx.write(ledger => ledger.addMember('alpha', 'worker', 'worker'));
  assert.equal(fx.ledger.receipt('alpha', 'coordinator', 'same'), null);
  fx.ledger.saveReceipt('alpha', 'coordinator', 'same', 'dispatch-one', { taskId: 'worker', status: 'created' });
  fx.ledger.saveReceipt('alpha', 'coordinator', 'same', 'dispatch-one', { status: 'created', taskId: 'worker' });
  fx.ledger.saveReceipt('alpha', 'worker', 'same', 'report-one', null);
  fx.ledger.saveReceipt('beta', 'beta-coordinator', 'same', 'dispatch-two', ['another-task']);
  fx.restart();
  assert.deepEqual(fx.ledger.receipt('alpha', 'coordinator', 'same'),
    { fingerprint: 'dispatch-one', value: { taskId: 'worker', status: 'created' } });
  assert.deepEqual(fx.ledger.receipt('alpha', 'worker', 'same'), { fingerprint: 'report-one', value: null });
  assert.deepEqual(fx.ledger.receipt('beta', 'beta-coordinator', 'same'), { fingerprint: 'dispatch-two', value: ['another-task'] });
  assert.throws(() => fx.ledger.saveReceipt('alpha', 'coordinator', 'same', 'different', {}));
  assert.throws(() => fx.ledger.saveReceipt('alpha', 'coordinator', 'same', 'dispatch-one', { taskId: 'different' }));
  assert.throws(() => fx.ledger.receipt('beta', 'coordinator', 'same'));
  assert.throws(() => fx.ledger.saveReceipt('alpha', 'outsider', 'same', 'f', {}));
  for (const value of [undefined, NaN, Infinity, BigInt(1), () => 1, { nested: undefined }])
    assert.throws(() => fx.ledger.saveReceipt('alpha', 'coordinator', 'invalid', 'f', value));
  assert.equal(fx.ledger.receipt('alpha', 'coordinator', 'invalid'), null);
});

test('metadata tuple keys cannot collide when task or request identifiers contain delimiters', t => {
  const fx = fixture(t); fx.create();
  fx.write(ledger => ledger.addMember('alpha', 'worker:one', 'worker'));
  fx.write(ledger => ledger.addMember('alpha', 'worker', 'worker'));
  fx.ledger.saveReceipt('alpha', 'worker:one', 'two', 'f1', 'first');
  fx.ledger.saveReceipt('alpha', 'worker', 'one:two', 'f2', 'second');
  assert.equal(fx.ledger.receipt('alpha', 'worker:one', 'two')?.value, 'first');
  assert.equal(fx.ledger.receipt('alpha', 'worker', 'one:two')?.value, 'second');
});

test('record CAS rejects stale writers and idempotent retries preserve immutable history', t => {
  const fx = fixture(t); fx.create();
  fx.write(ledger => ledger.addMember('alpha', 'worker', 'worker'));
  const original = { requestId: 'decision-1', key: 'format', text: 'CSV.', expectedVersion: 0, authorTaskId: 'coordinator' };
  const first = fx.write(ledger => ledger.record('alpha', original));
  assert.equal(first.version, 1);
  assert.equal(first.records[0]?.text, 'CSV.');
  assert.ok((first.records[0]?.createdAt ?? 0) > 0);
  assert.throws(() => fx.ledger.record('alpha', { ...original, requestId: 'stale', text: 'JSON.' }));
  const second = fx.write(ledger => ledger.record('alpha', {
    requestId: 'decision-2', key: 'format', text: 'JSON.', expectedVersion: 1, authorTaskId: 'worker',
  }));
  assert.equal(second.version, 2);
  fx.restart();
  assert.deepEqual(fx.ledger.record('alpha', original), second);
  assert.equal(state(fx.ledger).records.length, 2);
  assert.throws(() => fx.ledger.record('alpha', { ...original, key: 'other' }));
  assert.throws(() => fx.ledger.record('alpha', { ...original, text: 'Changed.' }));
  assert.throws(() => fx.ledger.record('alpha', { ...original, expectedVersion: 2 }));
  assert.throws(() => fx.ledger.record('alpha', { ...original, requestId: 'outsider', expectedVersion: 2, authorTaskId: 'unknown' }));
  assert.deepEqual(state(fx.ledger), second);
});

test('record request IDs are scoped to their author while the CAS version is project-wide', t => {
  const fx = fixture(t); fx.create();
  fx.write(ledger => ledger.addMember('alpha', 'second-worker', 'worker'));
  const input = { requestId: 'shared', key: 'evidence', text: 'Author report.', expectedVersion: 0, authorTaskId: 'coordinator' };
  fx.ledger.record('alpha', input);
  const second = fx.ledger.record('alpha', { ...input, text: 'Worker result.', expectedVersion: 1, authorTaskId: 'second-worker' });
  assert.deepEqual(second.records.map(record => [record.authorTaskId, record.version]), [['coordinator', 1], ['second-worker', 2]]);
});

test('save validates relational state invariants and forbids rewriting durable identities and history', t => {
  const fx = fixture(t); fx.create();
  fx.ledger.issue('alpha', source()); fx.ledger.comment('alpha', comment());
  fx.ledger.record('alpha', { requestId: 'r', key: 'decision', text: 'CSV.', expectedVersion: 0, authorTaskId: 'coordinator' });
  const original = state(fx.ledger);
  const invalid: unknown[] = [
    { ...original, unknown: true }, { ...original, directory: '/moved' },
    { ...original, coordinatorTaskId: 'different' }, { ...original, members: [] },
    { ...original, members: [...original.members, ...original.members] },
    { ...original, members: [...original.members, { taskId: 'other', role: 'coordinator' }] },
    { ...original, issues: [] }, { ...original, comments: [] },
    { ...original, issues: [source(), source({ id: 'duplicate' })] },
    { ...original, comments: [comment(), comment()] },
    { ...original, comments: [comment({ sourceId: 'missing' })] },
    { ...original, records: [], version: 0 }, { ...original, version: 2 },
    { ...original, records: original.records.map(record => ({ ...record, text: 'Changed.' })) },
    { ...original, records: original.records.map(record => ({ ...record, authorTaskId: 'outsider' })) },
    { ...original, records: original.records.map(record => ({ ...record, version: 2 })) },
  ];
  for (const input of invalid) {
    assert.throws(() => fx.write(ledger => ledger.save(projectStateSchema.parse(input))));
    assert.deepEqual(state(fx.ledger), original);
  }
  fx.write(ledger => ledger.save({ ...original, name: 'New display name' }));
  assert.equal(state(fx.ledger).name, 'New display name');
  assert.equal(fx.persisted().issueRevisions.length, 1);
  assert.equal(fx.persisted().commentRevisions.length, 1);
});

test('caller transactions atomically roll back project membership, revisions, records and receipts', t => {
  const fx = fixture(t);
  assert.throws(() => fx.write(ledger => { ledger.create(config(), 'coordinator'); throw new Error('Abort create'); }));
  assert.equal(fx.ledger.project('alpha'), null);
  assert.equal(fx.ledger.membership('coordinator'), null);
  fx.create();
  const original = state(fx.ledger);
  assert.throws(() => fx.write(ledger => {
    ledger.issue('alpha', source()); ledger.comment('alpha', comment());
    ledger.addMember('alpha', 'worker', 'worker', 'issue-1');
    ledger.record('alpha', { requestId: 'r', key: 'decision', text: 'CSV.', expectedVersion: 0, authorTaskId: 'coordinator' });
    ledger.saveReceipt('alpha', 'coordinator', 'dispatch', 'f', { taskId: 'worker' });
    throw new Error('Abort dispatch');
  }));
  assert.deepEqual(state(fx.ledger), original);
  assert.equal(fx.ledger.membership('worker'), null);
  assert.equal(fx.ledger.receipt('alpha', 'coordinator', 'dispatch'), null);
  assert.equal(fx.persisted().issueRevisions.length, 0);
  assert.equal(fx.persisted().commentRevisions.length, 0);
  fx.write(ledger => ledger.addMember('alpha', 'worker', 'worker'));
  assert.deepEqual(fx.ledger.membership('worker'), { projectId: 'alpha', role: 'worker' });
});

test('reads and returned snapshots do not alias persisted state and malformed persisted data fails validation', t => {
  const fx = fixture(t); fx.create(); fx.ledger.issue('alpha', source());
  const snapshot = state(fx.ledger);
  snapshot.members.push({ taskId: 'invented', role: 'worker' });
  snapshot.issues[0]?.labels.push('unexpected');
  assert.equal(fx.ledger.membership('invented'), null);
  assert.deepEqual(state(fx.ledger).issues, [source()]);
  const key = `project:${JSON.stringify(['state', 'alpha'])}`;
  const payload = fx.store.meta(key);
  fx.store.setMeta(key, JSON.stringify({ state: { ...state(fx.ledger), version: 9 }, issueRevisions: [], commentRevisions: [] }));
  assert.throws(() => fx.ledger.project('alpha'));
  assert.ok(payload); fx.store.setMeta(key, payload);
  fx.store.setMeta(`project:${JSON.stringify(['member', 'coordinator'])}`, JSON.stringify({ projectId: 'alpha', role: 'worker' }));
  assert.throws(() => fx.ledger.membership('coordinator'));
});

test('persisted revision history must retain its source identity and agree with the current snapshot', t => {
  const fx = fixture(t); fx.create();
  const issueEvent = fx.ledger.issue('alpha', source()).eventId;
  const commentEvent = fx.ledger.comment('alpha', comment()).eventId;
  const key = `project:${JSON.stringify(['state', 'alpha'])}`;
  const original = fx.store.meta(key);
  assert.ok(original);
  const issueRevision = { eventId: issueEvent, source: source() };
  const commentRevision = { eventId: commentEvent, comment: comment() };
  const current = state(fx.ledger);
  const variants = [
    { issueRevisions: [], commentRevisions: [commentRevision] },
    { issueRevisions: [issueRevision], commentRevisions: [] },
    { issueRevisions: [{ ...issueRevision, source: source({ body: 'Forged body.' }) }], commentRevisions: [commentRevision] },
    { issueRevisions: [{ ...issueRevision, source: source({ id: 'missing' }) }], commentRevisions: [commentRevision] },
    { issueRevisions: [issueRevision], commentRevisions: [{ ...commentRevision, comment: comment({ author: 'forged-author' }) }] },
    { issueRevisions: [issueRevision], commentRevisions: [{ ...commentRevision, comment: comment({ body: 'Forged comment.' }) }] },
    { issueRevisions: [issueRevision, { ...issueRevision, eventId: 'duplicate-content' }], commentRevisions: [commentRevision] },
    { issueRevisions: [issueRevision], commentRevisions: [{ ...commentRevision, eventId: issueEvent }] },
  ];
  for (const history of variants) {
    fx.store.setMeta(key, JSON.stringify({ state: current, ...history }));
    assert.throws(() => fx.ledger.project('alpha'));
  }
  fx.store.setMeta(key, original);
  assert.deepEqual(state(fx.ledger), current);
});

test('project input compatibility validates and strips only the retired supervision interval', () => {
  const current = config();
  for (const interval of [undefined, 1, 300_000, 2_147_483_647]) {
    const input = interval === undefined ? current : { ...current, supervisionIntervalMs: interval };
    assert.deepEqual(projectConfigInputSchema.parse(input), current);
    const parsed = configSchema.parse({ execution: testExecution, feishu: { userOpenId: 'owner' }, projects: [input] });
    assert.deepEqual(parsed.projects, [current]);
    assert.equal('supervisionIntervalMs' in parsed.projects[0]!, false);
  }
  assert.equal(projectConfigSchema.safeParse({ ...current, supervisionIntervalMs: 300_000 }).success, false);
  for (const interval of [0, -1, 1.5, 2_147_483_648, '300000', null]) {
    const input = { ...current, supervisionIntervalMs: interval };
    assert.equal(projectConfigInputSchema.safeParse(input).success, false);
    assert.equal(configSchema.safeParse({ feishu: { userOpenId: 'owner' }, projects: [input] }).success, false);
  }
  for (const input of [
    { ...current, supervisionIntervalMs: 300_000, unexpected: true },
    { ...current, repositories: [current.repositories[0], current.repositories[0]], supervisionIntervalMs: 300_000 },
  ]) assert.equal(projectConfigInputSchema.safeParse(input).success, false);
});


test('an open reader observes committed project changes and rejects corruption after a valid read', t => {
  const fx = fixture(t); fx.create(); fx.ledger.issue('alpha', source());
  const reader = new Store(fx.directory, { readOnly: true });
  t.after(() => reader.close());
  const ledger = new ProjectLedger(reader);
  assert.equal(state(ledger).name, 'alpha');
  fx.write(writer => writer.save({ ...state(writer), name: 'Renamed project' }));
  assert.equal(state(ledger).name, 'Renamed project');
  assert.throws(() => fx.write(writer => {
    writer.save({ ...state(writer), name: 'Uncommitted rename' });
    assert.equal(state(writer).name, 'Uncommitted rename');
    assert.equal(state(ledger).name, 'Renamed project');
    throw new Error('Abort rename');
  }));
  assert.equal(state(fx.ledger).name, 'Renamed project');
  assert.equal(state(ledger).name, 'Renamed project');
  const key = 'project:["state","alpha"]';
  const payload = fx.store.meta(key); assert.ok(payload);
  fx.store.setMeta(key, JSON.stringify({ ...fx.persisted(), issueRevisions: [] }));
  assert.throws(() => ledger.project('alpha'));
  fx.store.setMeta(key, payload);
  assert.equal(state(ledger).name, 'Renamed project');
});

test('a rolled-back cached document cannot leak into the next transaction', t => {
  const fx = fixture(t); fx.create();
  assert.throws(() => fx.write(ledger => {
    ledger.save({ ...state(ledger), name: 'Rolled back' });
    assert.equal(state(ledger).name, 'Rolled back');
    throw new Error('Abort');
  }), /Abort/);
  fx.write(ledger => {
    assert.equal(state(ledger).name, 'alpha');
    ledger.save({ ...state(ledger), name: 'Committed next' });
  });
  assert.equal(state(fx.ledger).name, 'Committed next');
});

test('a warm writer sees external replacement, deletion and corruption, including a write during save', t => {
  const fx = fixture(t); fx.create();
  const external = new DatabaseSync(join(fx.directory, 'tasks.sqlite'));
  t.after(() => external.close());
  const key = 'project:["state","alpha"]';
  const original = fx.store.meta(key); assert.ok(original);
  const replace = (payload: string) => external.prepare('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, payload);
  assert.equal(state(fx.ledger).name, 'alpha');
  const changed = JSON.stringify({ ...JSON.parse(original), state: { ...state(fx.ledger), name: 'External replacement' } });
  replace(changed); assert.equal(state(fx.ledger).name, 'External replacement');
  external.prepare('DELETE FROM meta WHERE key=?').run(key); assert.equal(fx.ledger.project('alpha'), null);
  replace('{'); assert.throws(() => fx.ledger.project('alpha'));
  replace(original); assert.equal(state(fx.ledger).name, 'alpha');
  fx.store.deleteMeta(key); assert.equal(fx.ledger.project('alpha'), null);
  fx.store.setMeta(key, original); assert.equal(state(fx.ledger).name, 'alpha');
  const setMeta = fx.store.setMeta.bind(fx.store);
  fx.store.setMeta = (name, payload) => { setMeta(name, payload); if (name === key) replace(changed); };
  fx.ledger.save({ ...state(fx.ledger), name: 'Local save' });
  assert.equal(state(fx.ledger).name, 'External replacement');
});

test('an external commit during a payload read is visible on the next cached lookup', t => {
  const fx = fixture(t); fx.create();
  const external = new DatabaseSync(join(fx.directory, 'tasks.sqlite'));
  t.after(() => external.close());
  const key = 'project:["state","alpha"]', read = fx.store.meta.bind(fx.store);
  let changed = false;
  fx.store.meta = name => {
    const payload = read(name);
    if (name === key && payload && !changed) {
      changed = true;
      const document = JSON.parse(payload); document.state.name = 'Committed during read';
      external.prepare('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify(document), key);
    }
    return payload;
  };
  const reader = new ProjectLedger(fx.store);
  assert.equal(state(reader).name, 'alpha');
  assert.equal(state(reader).name, 'Committed during read');
});

test('routing snapshots contain only independent project identity and ownership facts', t => {
  const fx = fixture(t);
  assert.equal(fx.ledger.routing('alpha'), null);
  fx.create();
  fx.write(ledger => {
    ledger.issue('alpha', source());
    ledger.comment('alpha', comment());
    ledger.addMember('alpha', 'worker', 'worker', 'issue-1');
    ledger.record('alpha', { requestId: 'record', key: 'decision', text: 'Preserve history.', expectedVersion: 0, authorTaskId: 'coordinator' });
  });
  const full = state(fx.ledger);
  const expected = { id: 'alpha', directory: '/projects/alpha', coordinatorTaskId: 'coordinator',
    issues: [{ id: 'issue-1', repository: 'owner/frontend', number: 1 }],
    members: [{ taskId: 'coordinator', role: 'coordinator' }, { taskId: 'worker', role: 'worker', issueId: 'issue-1' }] };
  const snapshot = fx.ledger.routing('alpha'); assert.ok(snapshot);
  assert.deepEqual(snapshot, expected);
  snapshot.id = 'changed'; snapshot.directory = '/changed'; snapshot.coordinatorTaskId = 'changed';
  const issue = snapshot.issues[0]; assert.ok(issue); issue.id = 'changed'; issue.repository = 'other/repo'; issue.number = 7;
  const member = snapshot.members[1]; assert.ok(member); member.taskId = 'changed'; member.role = 'coordinator'; member.issueId = 'changed';
  snapshot.issues.splice(0); snapshot.members.push({ taskId: 'invented', role: 'worker' });
  assert.deepEqual(fx.ledger.routing('alpha'), expected);
  assert.deepEqual(state(fx.ledger), full);
  const clone = t.mock.method(globalThis, 'structuredClone');
  for (let i = 0; i < 5; i++) assert.deepEqual(fx.ledger.routing('alpha'), expected);
  assert.equal(clone.mock.callCount(), 0);
});

test('routing snapshots observe local commits and discard observed rolled-back routes', t => {
  const fx = fixture(t); fx.create();
  const original = fx.ledger.routing('alpha'); assert.ok(original);
  fx.write(ledger => ledger.issue('alpha', source()));
  const committed = fx.ledger.routing('alpha'); assert.ok(committed);
  assert.equal(committed.issues.length, 1);
  assert.equal(original.issues.length, 0);
  assert.throws(() => fx.write(ledger => {
    ledger.issue('alpha', source({ id: 'issue-2', number: 2 }));
    ledger.addMember('alpha', 'temporary', 'worker', 'issue-2');
    assert.equal(ledger.routing('alpha')?.issues.length, 2);
    assert.equal(ledger.routing('alpha')?.members.length, 2);
    throw new Error('Abort routes');
  }), /Abort routes/);
  assert.deepEqual(fx.ledger.routing('alpha'), committed);
  fx.write(ledger => ledger.addMember('alpha', 'worker', 'worker', 'issue-1'));
  assert.equal(fx.ledger.routing('alpha')?.members.length, 2);
  assert.equal(committed.members.length, 1);
});

test('routing snapshots observe external replacement and deletion and reject changed corrupt data', t => {
  const fx = fixture(t); fx.create();
  const key = 'project:["state","alpha"]';
  const original = fx.store.meta(key); assert.ok(original);
  const before = fx.ledger.routing('alpha'); assert.ok(before);
  fx.write(ledger => ledger.issue('alpha', source()));
  const replacement = fx.store.meta(key); assert.ok(replacement);
  const expected = fx.ledger.routing('alpha'); assert.ok(expected);
  fx.store.setMeta(key, original);
  assert.deepEqual(fx.ledger.routing('alpha'), before);
  const external = new DatabaseSync(join(fx.directory, 'tasks.sqlite'));
  t.after(() => external.close());
  const replace = (payload: string) => external.prepare('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, payload);
  replace(replacement); assert.deepEqual(fx.ledger.routing('alpha'), expected);
  external.prepare('DELETE FROM meta WHERE key=?').run(key); assert.equal(fx.ledger.routing('alpha'), null);
  replace('{'); assert.throws(() => fx.ledger.routing('alpha'));
  replace(JSON.stringify({ ...JSON.parse(original), state: { ...JSON.parse(original).state, directory: 42 } }));
  assert.throws(() => fx.ledger.routing('alpha'));
  replace(original); assert.deepEqual(fx.ledger.routing('alpha'), before);
  fx.store.deleteMeta(key); assert.equal(fx.ledger.routing('alpha'), null);
  fx.store.setMeta(key, replacement); assert.deepEqual(fx.ledger.routing('alpha'), expected);
});
