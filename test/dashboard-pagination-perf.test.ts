import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startDashboard } from '../src/dashboard/server.js';
import { LiveExecution } from '../src/dashboard/live-execution.js';
import { ControlPlaneStore } from '../src/storage/index.js';

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('actor 4-way reverse cursor pagination traverses full history without gaps or duplicates, supports attachments and rejects invalid cursors', async () => {
  const dataDir = createTempDir('agent-loop-dash-page-');
  const store = new ControlPlaneStore(dataDir);
  try {
    store.projects.ensureProjectRow({
      id: 'proj-a',
      name: 'Project A',
      directory: dataDir,
      repositories: [],
      instructions: '',
    });
    const coord = store.actors.createCoordinator({
      id: 'coord-a',
      projectId: 'proj-a',
      sourceId: 'project:proj-a:coordinator',
      contextDirectory: dataDir,
      skillPath: '',
      prompt: 'Coordinator A',
      createdAt: 1_000,
    });
    store.actors.saveTask({
      ...coord,
      threadId: 'thr-coord-a',
      threadBackend: 'agy',
      threadNode: 'local',
      chatId: 'chat-a',
      status: 'idle',
      executionStatus: 'idle',
      updatedAt: 1_000,
    });
    const worker = store.actors.createWorker({
      id: 'worker-1',
      projectId: 'proj-a',
      sourceId: 'dispatch:proj-a:w1',
      contextDirectory: dataDir,
      skillPath: '',
      prompt: 'Worker One',
      dispatchedAt: 1_050,
      dispatchRequestId: 'req-w1',
      dispatchedByActorId: 'coord-a',
      capability: { backend: 'agy', model: 'gemini', reasoningEffort: 'high' },
      placement: { kind: 'bound', node: 'local' },
      createdAt: 1_050,
    });
    store.actors.saveTask({
      ...worker,
      threadId: 'thr-w1',
      threadBackend: 'agy',
      threadNode: 'local',
      status: 'idle',
      executionStatus: 'idle',
      updatedAt: 1_050,
    });

    for (let i = 1; i <= 10; i++) {
      const ts = 2_000 + i * 100;
      store.mailbox.receive('coord-a', {
        id: `in-${i}`,
        chatId: 'chat-a',
        senderId: 'user-1',
        text: `User message ${i}`,
        attachments: i === 5 ? [{ key: 'att-5', kind: 'file', name: 'spec-v2.pdf' }] : [],
        createdAt: ts,
        chatType: 'group',
      }, 'user');
    }
    for (let i = 1; i <= 8; i++) {
      const ts = 2_050 + i * 100;
      store.mailbox.receive('worker-1', {
        id: `sent-${i}`,
        chatId: '',
        senderId: 'coord-a',
        text: `Dispatch note ${i}`,
        attachments: [],
        createdAt: ts,
        chatType: 'p2p',
      }, 'source', { kind: 'agent_message', projectId: 'proj-a', fromTaskId: 'coord-a', toTaskId: 'worker-1', requestId: `req-sent-${i}`, references: [], sources: [] });
    }
    for (let i = 1; i <= 8; i++) {
      store.outbox.enqueueGroupMessage('coord-a', `Group report ${i}`, {
        request_id: `grp-req-${i}`,
        project_id: 'proj-a',
        chat_id: 'chat-a',
        generation: 1,
      });
    }
    for (let i = 1; i <= 10; i++) {
      const ts = 2_025 + i * 100;
      store.actors.recordExecutionEvent('coord-a', { backend: 'agy', node: 'local' }, {
        threadId: 'thr-coord-a',
        turnId: `turn-${i}`,
        itemId: `item-${i}`,
        kind: 'agent_message',
        label: 'Agent',
        text: `Exec answer ${i}`,
        createdAt: ts,
      });
    }

    const dashboard = await startDashboard({ dataDir, host: '127.0.0.1', port: 0 });
    try {
      const badRes = await fetch(`${dashboard.url}/api/tasks/coord-a/history?before=not-valid-base64!!!`);
      assert.equal(badRes.status, 400);

      const firstRes = await fetch(`${dashboard.url}/api/tasks/coord-a`, {
        headers: { 'X-Dashboard-Limit': '7', 'X-Dashboard-Compact': '1' },
      });
      assert.equal(firstRes.status, 200);
      const firstPage = await firstRes.json() as any;
      assert.equal(firstPage.pageInfo.hasMore, true);
      assert.equal(typeof firstPage.pageInfo.nextCursor, 'string');
      assert.equal(firstPage.inputs.length, 0, 'compact=1 omits redundant inputs array');
      assert.equal(firstPage.outputs.length, 0, 'compact=1 omits redundant outputs array');

      const allMsgIds: string[] = firstPage.messages.map((m: any) => m.id);
      const allEvIds: string[] = firstPage.timeline.map((e: any) => e.id);
      const allMsgs: any[] = [...firstPage.messages];
      let cursor: string | null = firstPage.pageInfo.nextCursor;
      let pages = 1;

      while (cursor) {
        pages++;
        assert.ok(pages <= 20, 'pagination must terminate cleanly');
        const res = await fetch(`${dashboard.url}/api/tasks/coord-a/history?before=${encodeURIComponent(cursor)}&limit=7`);
        assert.equal(res.status, 200);
        const page = await res.json() as any;
        const pageMsgIds = page.messages.map((m: any) => m.id);
        const pageEvIds = page.timeline.map((e: any) => e.id);
        for (const id of pageMsgIds) assert.ok(!allMsgIds.includes(id), `duplicate message id across pages: ${id}`);
        for (const id of pageEvIds) assert.ok(!allEvIds.includes(id), `duplicate event id across pages: ${id}`);
        allMsgIds.unshift(...pageMsgIds);
        allEvIds.unshift(...pageEvIds);
        allMsgs.unshift(...page.messages);
        cursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor : null;
      }

      assert.equal(allMsgIds.length, 26, 'all 10 inbound + 8 sent + 8 explicit_group messages traversed');
      assert.equal(allEvIds.length, 10, 'all 10 execution events traversed');

      const withAttachment = allMsgs.find(m => m.id === 'in-5');
      assert.ok(withAttachment, 'in-5 must be present');
      assert.deepEqual(withAttachment.attachments, [{ name: 'spec-v2.pdf', kind: 'file' }]);

      const fullRes = await fetch(`${dashboard.url}/api/tasks/coord-a`);
      const full = await fullRes.json() as any;
      const fullExecTimeline = full.timeline.filter((e: any) => e.type !== 'INPUT');
      assert.equal(full.messages.length, 26);
      assert.equal(fullExecTimeline.length, 10);
      assert.deepEqual(allMsgIds, full.messages.map((m: any) => m.id));
      assert.deepEqual(allEvIds, fullExecTimeline.map((e: any) => e.id));
      for (let i = 1; i < allMsgs.length; i++) {
        assert.ok(allMsgs[i]!.createdAt >= allMsgs[i - 1]!.createdAt, 'messages are monotonically ordered by createdAt');
      }
    } finally {
      await dashboard.close();
    }
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('workbench snapshot view, ETag 304 caching, write invalidation, and business task history cursor pagination', async () => {
  const dataDir = createTempDir('agent-loop-dash-etag-');
  const store = new ControlPlaneStore(dataDir);
  try {
    store.projects.ensureProjectRow({
      id: 'proj-b',
      name: 'Project B',
      directory: dataDir,
      repositories: [],
      instructions: '',
    });
    const coordB = store.actors.createCoordinator({
      id: 'coord-b',
      projectId: 'proj-b',
      sourceId: 'project:proj-b:coordinator',
      contextDirectory: dataDir,
      skillPath: '',
      prompt: 'Coord B',
      createdAt: 1_000,
    });
    store.actors.saveTask({
      ...coordB,
      threadId: 'thr-cb',
      threadBackend: 'agy',
      threadNode: 'local',
      chatId: 'chat-b',
      status: 'idle',
      executionStatus: 'idle',
      updatedAt: 1_000,
    });
    const { businessTask: biz } = store.projects.createBusinessTask({
      projectId: 'proj-b',
      coordinatorTaskId: 'coord-b',
      title: 'Optimize dashboard pagination',
      source: { kind: 'manual', createdAt: 1_050 },
      now: 1_050,
    });
    const workerB = store.actors.createWorker({
      id: 'worker-b1',
      projectId: 'proj-b',
      sourceId: 'dispatch:proj-b:wb1',
      contextDirectory: dataDir,
      skillPath: '',
      prompt: 'Worker B1',
      dispatchedAt: 1_100,
      dispatchRequestId: 'req-wb1',
      dispatchedByActorId: 'coord-b',
      businessTaskId: biz.id,
      capability: { backend: 'agy', model: 'gemini', reasoningEffort: 'high' },
      placement: { kind: 'bound', node: 'local' },
      createdAt: 1_100,
    });
    store.actors.saveTask({
      ...workerB,
      threadId: 'thr-wb1',
      threadBackend: 'agy',
      threadNode: 'local',
      status: 'running',
      executionStatus: 'running',
      updatedAt: 1_100,
    });
    store.projects.assignBusinessTask('proj-b', biz.id, 'worker-b1', 'coord-b');

    for (let i = 1; i <= 15; i++) {
      store.actors.recordExecutionEvent('worker-b1', { backend: 'agy', node: 'local' }, {
        threadId: 'thr-wb1',
        turnId: 'turn-b1',
        itemId: `w-item-${i}`,
        kind: 'agent_message',
        label: 'Agent',
        text: `Worker progress #${i}`,
        createdAt: 2_000 + i * 50,
      });
    }

    const execution = new LiveExecution();
    let invalidatedWriteCount = 0;
    const dashboard = await startDashboard({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      execution,
      commands: {
        async respondApproval() { throw new Error('unused'); },
        async controlActor() { throw new Error('unused'); },
        async setBusinessTaskLifecycle() { throw new Error('unused'); },
        async respondDecision() { throw new Error('unused'); },
        async sendWorkerMessage() { throw new Error('unused'); },
        async updateReasoningEffort() { throw new Error('unused'); },
        async upsertProjectRule() { throw new Error('unused'); },
        async archiveProjectRule() { throw new Error('unused'); },
        async sendCoordinatorMessage(input) {
          invalidatedWriteCount++;
          store.mailbox.receive('coord-b', {
            id: `dashboard:${invalidatedWriteCount}`,
            chatId: 'chat-b',
            senderId: 'dashboard',
            text: input.text,
            attachments: [],
            createdAt: Date.now(),
            chatType: 'group',
          }, 'user');
          return {
            accepted: true as const,
            duplicate: false,
            projectId: input.projectId,
            coordinatorTaskId: 'coord-b',
            businessTaskId: input.businessTaskId ?? null,
            inputId: `dashboard:${invalidatedWriteCount}`,
            status: 'accepted',
            interrupted: false,
            mirrored: false,
          };
        },
      },
    });
    try {
      const snap1 = await fetch(`${dashboard.url}/api/snapshot`, {
        headers: { 'X-Dashboard-View': 'workbench' },
      });
      assert.equal(snap1.status, 200);
      const etag1 = snap1.headers.get('etag');
      assert.ok(etag1 && etag1.includes('snap:workbench:'));
      assert.ok(Number(snap1.headers.get('x-dashboard-now')) > 0);
      const body1 = await snap1.json() as any;
      assert.equal(body1.projects.length, 1);
      assert.deepEqual(body1.projects[0].tasks, [], 'workbench view strips duplicated nested project.tasks');

      const snap304 = await fetch(`${dashboard.url}/api/snapshot`, {
        headers: { 'X-Dashboard-View': 'workbench', 'If-None-Match': etag1 },
      });
      assert.equal(snap304.status, 304);
      assert.equal(await snap304.text(), '');
      assert.ok(Number(snap304.headers.get('x-dashboard-now')) > 0);

      const postRes = await fetch(`${dashboard.url}/api/projects/proj-b/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'k-1' },
        body: JSON.stringify({ text: 'ping', mirrorToFeishu: false, interruptCurrentTurn: false }),
      });
      assert.equal(postRes.status, 200);
      const snapAfterWrite = await fetch(`${dashboard.url}/api/snapshot`, {
        headers: { 'X-Dashboard-View': 'workbench', 'If-None-Match': etag1 },
      });
      assert.equal(snapAfterWrite.status, 200);
      assert.notEqual(snapAfterWrite.headers.get('etag'), etag1);

      const badBizCursor = await fetch(`${dashboard.url}/api/business-tasks/${encodeURIComponent(biz.id)}/history?before=bad`);
      assert.equal(badBizCursor.status, 400);

      const bizFirst = await fetch(`${dashboard.url}/api/business-tasks/${encodeURIComponent(biz.id)}`, {
        headers: { 'X-Dashboard-Limit': '6' },
      });
      assert.equal(bizFirst.status, 200);
      const bizDetail = await bizFirst.json() as any;
      assert.equal(bizDetail.timeline.length, 6);
      assert.equal(bizDetail.pageInfo.hasMore, true);

      const seenIds = new Set<string>(bizDetail.timeline.map((e: any) => e.id));
      let nextBizCursor: string | null = bizDetail.pageInfo.nextCursor;
      while (nextBizCursor) {
        const res = await fetch(`${dashboard.url}/api/business-tasks/${encodeURIComponent(biz.id)}/history?before=${encodeURIComponent(nextBizCursor)}&limit=6`);
        assert.equal(res.status, 200);
        const page = await res.json() as any;
        for (const item of page.timeline) {
          assert.ok(!seenIds.has(item.id), `duplicate business timeline entry: ${item.id}`);
          seenIds.add(item.id);
        }
        nextBizCursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor : null;
      }

      const fullBiz = await (await fetch(`${dashboard.url}/api/business-tasks/${encodeURIComponent(biz.id)}`)).json() as any;
      assert.equal(seenIds.size, fullBiz.timeline.length, 'paginated traversal covers full business timeline');
    } finally {
      await dashboard.close();
    }
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

