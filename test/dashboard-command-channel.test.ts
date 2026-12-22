import assert from 'node:assert/strict';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { LoopbackCsrfGuard, type ClientAuthGuard } from '../src/dashboard/auth-guard.js';
import { startDashboard } from '../src/dashboard/server.js';
import { createIntakeRulesController } from '../src/dashboard/intake-rules.js';
import type { PendingRequest } from '../src/domain.js';
import type { DecisionChannelAdapter } from '../src/ports.js';
import { dispatchWorker } from './coordinated-runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

function extractCsrfToken(html: string): string {
  const match = /<meta\s+name="agent-loop-local-token"\s+content="([^"]+)"/i.exec(html);
  assert.ok(match?.[1], 'Expected agent-loop-local-token meta tag in HTML');
  return match[1];
}

function sendRawHttp(
  urlString: string,
  options: {
    method: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<{ status: number; headers: IncomingMessage['headers']; body: string }> {
  return new Promise((done, reject) => {
    const req = httpRequest(
      urlString,
      {
        method: options.method,
        headers: options.headers,
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          done({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (accumulated: string) => boolean,
  timeoutMs = 3_000,
): Promise<string> {
  const decoder = new TextDecoder();
  let accumulated = '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now());
    const result = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>(resolveTimeout => {
        setTimeout(() => resolveTimeout({ done: true, value: undefined }), remaining);
      }),
    ]);
    if (result.value) {
      accumulated += decoder.decode(result.value, { stream: true });
      if (predicate(accumulated)) return accumulated;
    }
    if (result.done) break;
  }
  return accumulated;
}

function parseSseEvents(raw: string): Array<{ event: string; data: unknown }> {
  const events: Array<{ event: string; data: unknown }> = [];
  for (const frame of raw.split('\n\n')) {
    const lines = frame.split('\n').filter(Boolean);
    if (lines.length === 0) continue;
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event: ')) eventName = line.slice(7).trim();
      else if (line.startsWith('data: ')) dataLines.push(line.slice(6));
    }
    if (dataLines.length > 0) {
      events.push({ event: eventName, data: JSON.parse(dataLines.join('\n')) });
    }
  }
  return events;
}

test('LoopbackCsrfGuard enforces remote address, host header, sec-fetch-site, and timing-safe token', () => {
  const guard = new LoopbackCsrfGuard('a'.repeat(64));
  const fakeReq = (remoteAddress: string | undefined, headers: Record<string, string | string[] | undefined>) =>
    ({ socket: { remoteAddress }, headers }) as unknown as IncomingMessage;

  // Valid loopback variations
  for (const [remote, host] of [
    ['127.0.0.1', '127.0.0.1:8787'],
    ['::1', '[::1]:8787'],
    ['::ffff:127.0.0.1', 'localhost:8787'],
  ] as const) {
    const ctx = { request: fakeReq(remote, { 'x-agentloop-token': 'a'.repeat(64), 'sec-fetch-site': 'same-origin' }), host, port: 8787 };
    assert.equal(guard.isWritableClient(ctx), true);
    assert.equal(guard.getBootstrapToken(ctx), 'a'.repeat(64));
    assert.deepEqual(guard.authorizeWrite(ctx), { ok: true, channel: 'local_web', actorIdentity: 'local:owner' });
  }

  // Remote IP spoofing loopback host header MUST be rejected and never receive bootstrap token
  const spoofed = { request: fakeReq('192.168.1.50', { 'x-agentloop-token': 'a'.repeat(64) }), host: '127.0.0.1:8787', port: 8787 };
  assert.equal(guard.isWritableClient(spoofed), false);
  assert.equal(guard.getBootstrapToken(spoofed), null);
  assert.deepEqual(guard.authorizeWrite(spoofed), { ok: false, status: 403, error: '写操作仅限本机回环访问' });

  // Loopback IP with non-loopback Host header MUST be rejected
  const lanHost = { request: fakeReq('127.0.0.1', { 'x-agentloop-token': 'a'.repeat(64) }), host: '192.168.1.10:8787', port: 8787 };
  assert.equal(guard.isWritableClient(lanHost), false);
  assert.equal(guard.getBootstrapToken(lanHost), null);
  assert.equal(guard.authorizeWrite(lanHost).ok, false);

  // Cross-site Sec-Fetch-Site rejected even with valid token
  const crossSite = { request: fakeReq('127.0.0.1', { 'x-agentloop-token': 'a'.repeat(64), 'sec-fetch-site': 'cross-site' }), host: '127.0.0.1:8787', port: 8787 };
  assert.equal(guard.authorizeWrite(crossSite).ok, false);

  // Missing / wrong / mismatched-length token rejected
  assert.equal(guard.authorizeWrite({ request: fakeReq('127.0.0.1', {}), host: '127.0.0.1:8787', port: 8787 }).ok, false);
  assert.equal(guard.authorizeWrite({ request: fakeReq('127.0.0.1', { 'x-agentloop-token': 'short' }), host: '127.0.0.1:8787', port: 8787 }).ok, false);
  assert.equal(guard.authorizeWrite({ request: fakeReq('127.0.0.1', { 'x-agentloop-token': 'b'.repeat(64) }), host: '127.0.0.1:8787', port: 8787 }).ok, false);
});

test('dashboard command channel enforces auth boundaries and handles decisions, native approvals, trust updates, and SSE control events end-to-end', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-cmd-channel-')));
  const projectDir = join(root, 'workspace');
  const configPath = join(root, 'config.json');
  await mkdir(projectDir, { recursive: true });
  const config = configSchema.parse({
    dataDir: join(root, 'data'),
    dashboard: { host: '0.0.0.0', port: 8787 },
    execution: testExecution,
    feishu: { userOpenId: 'ou_owner' },
    projects: [{
      id: 'proj-alpha',
      name: 'Alpha Project',
      directory: projectDir,
      repositories: [{ name: 'example/repo' }],
    }],
  });
  await writeFile(configPath, JSON.stringify({
    dataDir: config.dataDir,
    execution: testExecution,
    feishu: { userOpenId: 'ou_owner' },
    projects: [{ id: 'proj-alpha', name: 'Alpha Project', directory: projectDir, repositories: [{ name: 'example/repo' }] }],
  }), 'utf8');

  const codex = new CodexFake();
  const feishu = new FeishuFake();
  let approvalCardSeq = 0;
  feishu.sendApproval = async input => {
    feishu.approvals.push(structuredClone(input));
    const n = ++approvalCardSeq;
    return {
      kind: 'native_approval',
      requestId: input.request.id,
      cardId: `card-native-${n}`,
      messageId: `msg-native-${n}`,
      sequence: 0,
      uuid: `uuid-native-${n}`,
    };
  };
  const runtime = new ControlPlaneRuntime(config, {
    github: new GitHubFake(),
    feishu,
    codex,
  });

  const closedDeliveries: string[] = [];
  const fakeChannel: DecisionChannelAdapter = {
    channel: 'fake_mobile',
    isEnabled: () => true,
    resolveTarget: async () => ({ targetKey: 'target:alpha' }),
    deliver: async decision => ({
      externalCardId: `ext-card-${decision.id}`,
      externalMessageId: `ext-msg-${decision.id}`,
      sequence: 1,
    }),
    closeDelivery: async decision => {
      closedDeliveries.push(decision.id);
    },
  };
  runtime.registerDecisionChannel(fakeChannel);

  const dashboard = await startDashboard({
    execution: runtime.execution,
    commands: runtime.commandPort(),
    dataDir: config.dataDir,
    host: '0.0.0.0',
    port: 0,
    intakeRules: createIntakeRulesController({
      config,
      configPath,
      hasGitHubToken: false,
    }),
  });
  const abortSse = new AbortController();
  t.after(async () => {
    abortSse.abort();
    await dashboard.close();
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });

  // Seed coordinator, business task, worker with pending native approval, and open decision interrupt
  await runtime.projects.ensure();
  const coordId = runtime.store.projects.routing('proj-alpha')!.coordinatorTaskId;
  const businessTask = runtime.store.projects.createBusinessTask('proj-alpha', coordId, {
    kind: 'coordinator-goal',
    coordinatorTaskId: coordId,
    version: 1,
    key: 'goal-1',
    text: 'Ship async decision API',
    createdAt: Date.now(),
  });
  const worker = await dispatchWorker(runtime, 'Implement unit 03', { requestId: 'w-unit03', openGroup: true });
  runtime.store.projects.assignBusinessTask('proj-alpha', businessTask.id, worker.id, coordId);
  assert.ok(worker.threadId);
  const turnId = codex.snapshot(worker.threadId).turnId!;
  const nativeReq: PendingRequest = {
    id: 'native-req-42',
    threadId: worker.threadId,
    turnId,
    connectionEpoch: 'fake-epoch',
    kind: 'approval',
    prompt: 'Approve running database migration?',
    method: 'item/commandExecution/requestApproval',
    payload: { command: 'npm run migrate' },
    isBlocking: true,
  };
  codex.snapshot(worker.threadId).requests = [nativeReq];
  await runtime.tick();

  // Connect global SSE (/api/events) AND task-scoped SSE (/api/events?taskId=...) before mutations
  const globalSseRes = await fetch(dashboard.url + '/api/events', { signal: abortSse.signal });
  assert.equal(globalSseRes.status, 200);
  assert.ok(globalSseRes.body);
  const globalSseReader = globalSseRes.body.getReader();

  const taskSseRes = await fetch(`${dashboard.url}/api/events?taskId=${encodeURIComponent(worker.id)}`, { signal: abortSse.signal });
  assert.equal(taskSseRes.status, 200);
  assert.ok(taskSseRes.body);
  const taskSseReader = taskSseRes.body.getReader();

  const created = await runtime.decisions.requestDecision({
    projectId: 'proj-alpha',
    businessTaskId: businessTask.id,
    coordinatorId: coordId,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Approve HTTP auth guard architecture',
    summary: 'Use LoopbackCsrfGuard for local writes and /api/v1/inbox.',
    recommendation: 'Proceed with Option A',
    options: [
      { id: 'opt-a', title: 'Option A: LoopbackCsrfGuard', description: 'Zero-login loopback CSRF guard' },
      { id: 'opt-b', title: 'Option B: Static password' },
    ],
    artifacts: ['specs/unit03.md'],
    requestId: 'req-dec-1',
  });
  const decisionId = created.decision.id;
  await runtime.decisions.drain();

  // Verify loopback GET / injects token meta tag and non-loopback omits it
  const loopbackHtml = await (await fetch(dashboard.url + '/')).text();
  const csrfToken = extractCsrfToken(loopbackHtml);
  const port = new URL(dashboard.url).port;

  const nonLoopbackHtmlRes = await sendRawHttp(dashboard.url + '/', {
    method: 'GET',
    headers: { host: `0.0.0.0:${port}` },
  });
  assert.equal(nonLoopbackHtmlRes.status, 200);
  assert.doesNotMatch(nonLoopbackHtmlRes.body, /agent-loop-local-token/);

  const nonLoopbackInboxRes = await sendRawHttp(dashboard.url + '/api/v1/inbox', {
    method: 'GET',
    headers: { host: `0.0.0.0:${port}` },
  });
  assert.equal(nonLoopbackInboxRes.status, 200);
  const nonLoopbackInbox = JSON.parse(nonLoopbackInboxRes.body);
  assert.deepEqual(nonLoopbackInbox.access, { writable: false, channel: null });

  // 1. ALL write routes return 403 for non-loopback requests (even with valid token!)
  const writeTargets = [
    {
      method: 'POST',
      path: `/api/v1/decisions/${encodeURIComponent(decisionId)}/resolve`,
      body: JSON.stringify({ expectedVersion: 1, action: 'approve' }),
    },
    {
      method: 'POST',
      path: `/api/v1/approvals/${encodeURIComponent(nativeReq.id)}/resolve`,
      body: JSON.stringify({ taskId: worker.id, requestId: nativeReq.id, epoch: nativeReq.connectionEpoch, threadId: worker.threadId, turnId, decision: 'approve' }),
    },
    {
      method: 'PATCH',
      path: `/api/v1/business-tasks/${encodeURIComponent(businessTask.id)}/trust`,
      body: JSON.stringify({ trustLevel: 'auto' }),
    },
    {
      method: 'PUT',
      path: '/api/intake-rules',
      body: JSON.stringify({ projectId: 'proj-alpha', repositories: [] }),
    },
    {
      method: 'POST',
      path: '/api/intake-rules/preview',
      body: JSON.stringify({ projectId: 'proj-alpha', repositories: [] }),
    },
  ];

  const nonLoopbackIp = Object.values(networkInterfaces())
    .flatMap(items => items ?? [])
    .find(item => item.family === 'IPv4' && !item.internal)?.address;

  for (const target of writeTargets) {
    // Non-loopback host header
    const remoteHostRes = await sendRawHttp(dashboard.url + target.path, {
      method: target.method,
      headers: {
        host: `0.0.0.0:${port}`,
        'content-type': 'application/json',
        'x-agentloop-token': csrfToken,
      },
      body: target.body,
    });
    assert.equal(remoteHostRes.status, 403, `Expected 403 on non-loopback host for ${target.method} ${target.path}`);

    if (nonLoopbackIp) {
      const lanRes = await fetch(`http://${nonLoopbackIp}:${port}${target.path}`, {
        method: target.method,
        headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
        body: target.body,
      });
      assert.equal(lanRes.status, 403, `Expected 403 on LAN IP for ${target.method} ${target.path}`);
    }

    // 2. Loopback requests with missing token, wrong token, or cross-site Sec-Fetch-Site return 403
    const missingTokenRes = await fetch(dashboard.url + target.path, {
      method: target.method,
      headers: { 'content-type': 'application/json' },
      body: target.body,
    });
    assert.equal(missingTokenRes.status, 403, `Expected 403 without token for ${target.method} ${target.path}`);

    const wrongTokenRes = await fetch(dashboard.url + target.path, {
      method: target.method,
      headers: { 'content-type': 'application/json', 'x-agentloop-token': 'wrong-token' },
      body: target.body,
    });
    assert.equal(wrongTokenRes.status, 403, `Expected 403 with wrong token for ${target.method} ${target.path}`);

    const crossSiteRes = await fetch(dashboard.url + target.path, {
      method: target.method,
      headers: {
        'content-type': 'application/json',
        'x-agentloop-token': csrfToken,
        'sec-fetch-site': 'cross-site',
      },
      body: target.body,
    });
    assert.equal(crossSiteRes.status, 403, `Expected 403 on cross-site Sec-Fetch-Site for ${target.method} ${target.path}`);
  }

  // Content-type, 64 KB body cap, and 405 checks
  const badContentType = await fetch(`${dashboard.url}/api/v1/decisions/${encodeURIComponent(decisionId)}/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain', 'x-agentloop-token': csrfToken },
    body: '{}',
  });
  assert.equal(badContentType.status, 415);

  const oversized = await fetch(`${dashboard.url}/api/v1/decisions/${encodeURIComponent(decisionId)}/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({ expectedVersion: 1, action: 'approve', note: 'x'.repeat(65 * 1024) }),
  });
  assert.equal(oversized.status, 413);

  assert.equal((await fetch(`${dashboard.url}/api/v1/inbox`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${dashboard.url}/api/v1/decisions/${encodeURIComponent(decisionId)}/resolve`, { method: 'GET' })).status, 405);
  assert.equal((await fetch(`${dashboard.url}/api/v1/business-tasks/${encodeURIComponent(businessTask.id)}/trust`, { method: 'POST' })).status, 405);

  // 3. Read endpoints & authorized write endpoints end-to-end
  const inboxRes = await fetch(dashboard.url + '/api/v1/inbox');
  assert.equal(inboxRes.status, 200);
  const inboxData = await inboxRes.json();
  assert.deepEqual(inboxData.access, { writable: true, channel: 'local_web' });
  assert.equal(inboxData.openDecisions.length, 1);
  assert.equal(inboxData.openDecisions[0].id, decisionId);
  assert.equal(inboxData.pendingNativeApprovals.length, 1);
  assert.equal(inboxData.pendingNativeApprovals[0].requestId, nativeReq.id);
  assert.equal(inboxData.businessTasks[0].openDecision.id, decisionId);
  assert.equal(inboxData.businessTasks[0].rollup.subLabel, '方案拍板');

  // ?projectId filter
  const emptyFilteredInbox = await (await fetch(dashboard.url + '/api/v1/inbox?projectId=nonexistent')).json();
  assert.deepEqual(emptyFilteredInbox.openDecisions, []);
  assert.deepEqual(emptyFilteredInbox.pendingNativeApprovals, []);
  assert.deepEqual(emptyFilteredInbox.businessTasks, []);

  // GET /api/v1/decisions/:id
  assert.equal((await fetch(dashboard.url + '/api/v1/decisions/unknown-id')).status, 404);
  const decDetailRes = await fetch(`${dashboard.url}/api/v1/decisions/${encodeURIComponent(decisionId)}`);
  assert.equal(decDetailRes.status, 200);
  const decDetail = await decDetailRes.json();
  assert.equal(decDetail.decision.id, decisionId);
  assert.equal(decDetail.decision.presentation.stageLabel, '方案拍板');
  assert.equal(decDetail.decision.presentation.statusTone, 'warn');
  assert.equal(decDetail.decision.presentation.list.lead, 'Use LoopbackCsrfGuard for local writes and /api/v1/inbox.');
  const mobileDelivery = decDetail.deliveries.find((d: { channel: string }) => d.channel === 'fake_mobile');
  assert.ok(mobileDelivery, 'Expected fake_mobile delivery record');
  assert.equal(mobileDelivery.state, 'sent');

  // Unknown decision -> 404
  const notFoundResolve = await fetch(`${dashboard.url}/api/v1/decisions/no-such-decision/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({ expectedVersion: 1, action: 'approve' }),
  });
  assert.equal(notFoundResolve.status, 404);
  assert.equal((await notFoundResolve.json()).outcome, 'not_found');

  // Stale expectedVersion -> 409
  const staleResolve = await fetch(`${dashboard.url}/api/v1/decisions/${encodeURIComponent(decisionId)}/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({ expectedVersion: 99, action: 'approve' }),
  });
  assert.equal(staleResolve.status, 409);
  const staleJson = await staleResolve.json();
  assert.equal(staleJson.outcome, 'stale_version');
  assert.equal(staleJson.current.version, 1);

  // Authorized decision resolution -> 200
  const okResolve = await fetch(`${dashboard.url}/api/v1/decisions/${encodeURIComponent(decisionId)}/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({
      expectedVersion: 1,
      action: 'approve_with_edits',
      optionId: 'opt-a',
      note: 'Keep CSRF token strictly loopback-only',
      idempotencyKey: 'http-idem-1',
    }),
  });
  assert.equal(okResolve.status, 200);
  const resolvedJson = await okResolve.json();
  assert.equal(resolvedJson.outcome, 'resolved');
  assert.equal(resolvedJson.decision.status, 'resolved');
  assert.equal(resolvedJson.decision.version, 2);
  assert.equal(resolvedJson.decision.resolvedChannel, 'local_web');
  assert.equal(resolvedJson.decision.resolvedActor, 'local:owner');
  assert.equal(resolvedJson.decision.resolutionOption, 'opt-a');
  assert.equal(resolvedJson.decision.resolutionNote, 'Keep CSRF token strictly loopback-only');
  await runtime.decisions.drain();
  assert.ok(closedDeliveries.includes(decisionId));

  // Duplicate resolve after already resolved -> 409
  const dupResolve = await fetch(`${dashboard.url}/api/v1/decisions/${encodeURIComponent(decisionId)}/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({ expectedVersion: 2, action: 'reject' }),
  });
  assert.equal(dupResolve.status, 409);
  const dupJson = await dupResolve.json();
  assert.equal(dupJson.outcome, 'already_resolved');
  assert.equal(dupJson.current.status, 'resolved');

  // Native approval resolution: stale epoch -> 409, valid -> 200, duplicate -> 409
  const staleApproval = await fetch(`${dashboard.url}/api/v1/approvals/${encodeURIComponent(nativeReq.id)}/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({
      taskId: worker.id,
      requestId: nativeReq.id,
      epoch: 'stale-epoch',
      threadId: worker.threadId,
      turnId,
      decision: 'approve',
    }),
  });
  assert.equal(staleApproval.status, 409);

  const okApproval = await fetch(`${dashboard.url}/api/v1/approvals/${encodeURIComponent(nativeReq.id)}/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({
      taskId: worker.id,
      epoch: nativeReq.connectionEpoch,
      threadId: worker.threadId,
      turnId,
      decision: 'approve',
    }),
  });
  assert.equal(okApproval.status, 200);
  assert.deepEqual(await okApproval.json(), { ok: true });

  const dupApproval = await fetch(`${dashboard.url}/api/v1/approvals/${encodeURIComponent(nativeReq.id)}/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({
      taskId: worker.id,
      requestId: nativeReq.id,
      epoch: nativeReq.connectionEpoch,
      threadId: worker.threadId,
      turnId,
      decision: 'reject',
    }),
  });
  assert.equal(dupApproval.status, 409);

  await runtime.tick();
  await runtime.lanes.drain();
  assert.equal(codex.approvals.length, 1);
  assert.equal(codex.approvals[0]?.decision, 'approve');

  // Trust level update: unknown -> 404, invalid -> 400, valid -> 200
  const unknownTrust = await fetch(`${dashboard.url}/api/v1/business-tasks/no-such-task/trust`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({ trustLevel: 'auto' }),
  });
  assert.equal(unknownTrust.status, 404);

  const invalidTrust = await fetch(`${dashboard.url}/api/v1/business-tasks/${encodeURIComponent(businessTask.id)}/trust`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({ trustLevel: 'invalid_mode' }),
  });
  assert.equal(invalidTrust.status, 400);

  const okTrust = await fetch(`${dashboard.url}/api/v1/business-tasks/${encodeURIComponent(businessTask.id)}/trust`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({ trustLevel: 'auto' }),
  });
  assert.equal(okTrust.status, 200);
  const trustJson = await okTrust.json();
  assert.equal(trustJson.businessTask.trustLevel, 'auto');
  assert.equal(trustJson.businessTask.trustSource, 'manual_override');

  // Inbox immediately reflects updated trust and cleared open decision & pending approval
  const postInbox = await (await fetch(dashboard.url + '/api/v1/inbox')).json();
  assert.equal(postInbox.openDecisions.length, 0);
  assert.equal(postInbox.pendingNativeApprovals.length, 0);
  assert.equal(postInbox.recentDecisions.length, 1);
  assert.equal(postInbox.businessTasks[0].trustLevel, 'auto');
  assert.equal(postInbox.businessTasks[0].trustSource, 'manual_override');

  // 4. Both global /api/events and task-scoped /api/events?taskId=... streamed decision_updated & trust_updated
  const globalRaw = await readSseUntil(
    globalSseReader,
    text => text.includes('"decision_updated"') && text.includes('"trust_updated"'),
  );
  const globalEvents = parseSseEvents(globalRaw).filter(item => item.event === 'control');
  assert.ok(globalEvents.some(item => (item.data as { kind?: string; decisionId?: string }).kind === 'decision_updated' && (item.data as { decisionId?: string }).decisionId === decisionId));
  assert.ok(globalEvents.some(item => (item.data as { kind?: string; businessTaskId?: string }).kind === 'trust_updated' && (item.data as { businessTaskId?: string }).businessTaskId === businessTask.id));

  const taskRaw = await readSseUntil(
    taskSseReader,
    text => text.includes('"decision_updated"') && text.includes('"trust_updated"'),
  );
  const taskControlEvents = parseSseEvents(taskRaw).filter(item => item.event === 'control');
  assert.ok(taskControlEvents.some(item => (item.data as { kind?: string }).kind === 'decision_updated'));
  assert.ok(taskControlEvents.some(item => (item.data as { kind?: string }).kind === 'trust_updated'));
});

test('dashboard supports pluggable ClientAuthGuard for custom non-loopback channels without leaking local CSRF tokens', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-custom-guard-'));
  const pairedGuard: ClientAuthGuard = {
    isWritableClient: ctx => ctx.request.headers['x-paired-device'] === 'phone-1',
    describeAccess: ctx => ctx.request.headers['x-paired-device'] === 'phone-1'
      ? { writable: true, channel: 'mobile_app' }
      : { writable: false, channel: null },
    getBootstrapToken: () => null,
    authorizeWrite: ctx => ctx.request.headers['x-paired-device'] === 'phone-1'
      ? { ok: true, channel: 'mobile_app', actorIdentity: 'device:phone-1' }
      : { ok: false, status: 401, error: 'Missing paired device token' },
  };
  let seenCall: unknown = null;
  const dashboard = await startDashboard({
    dataDir: join(root, 'empty'),
    port: 0,
    host: '127.0.0.1',
    authGuard: pairedGuard,
    commands: {
      resolveDecision: async input => {
        seenCall = input;
        return { outcome: 'not_found', current: null };
      },
      resolveNativeApproval: async () => {},
      updateBusinessTaskTrust: async () => { throw new Error('unused'); },
    },
  });
  t.after(async () => {
    await dashboard.close();
    await rm(root, { recursive: true, force: true });
  });

  const html = await (await fetch(dashboard.url + '/')).text();
  assert.doesNotMatch(html, /agent-loop-local-token/);

  const unauthRes = await fetch(dashboard.url + '/api/v1/decisions/d1/resolve', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expectedVersion: 1, action: 'approve' }),
  });
  assert.equal(unauthRes.status, 401);

  const inboxRes = await (await fetch(dashboard.url + '/api/v1/inbox', {
    headers: { 'x-paired-device': 'phone-1' },
  })).json();
  assert.deepEqual(inboxRes.access, { writable: true, channel: 'mobile_app' });

  const pairedResolve = await fetch(dashboard.url + '/api/v1/decisions/d1/resolve', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-paired-device': 'phone-1' },
    body: JSON.stringify({ expectedVersion: 1, action: 'approve' }),
  });
  assert.equal(pairedResolve.status, 404);
  assert.equal((seenCall as { channel: string }).channel, 'mobile_app');
  assert.equal((seenCall as { actorIdentity: string }).actorIdentity, 'device:phone-1');
});

test('src/dashboard/* statically imports zero modules from src/control/* or src/ingress/*', async () => {
  const dashboardDir = resolve('src/dashboard');
  const entries = await readdir(dashboardDir, { withFileTypes: true });
  const files = entries
    .filter(entry => entry.isFile() && /\.(ts|mts|cts)$/.test(entry.name))
    .map(entry => join(dashboardDir, entry.name));
  assert.ok(files.length > 0);

  for (const file of files) {
    const content = await readFile(file, 'utf8');
    const pre = ts.preProcessFile(content, true, true);
    const fileDirRel = posix.dirname(file.replaceAll('\\', '/').replace(/^.*\/src\//, 'src/'));
    for (const imp of pre.importedFiles) {
      const spec = imp.fileName;
      if (spec.startsWith('.')) {
        const resolved = posix.normalize(posix.join(fileDirRel, spec));
        assert.equal(
          resolved.startsWith('src/control/') || resolved.startsWith('src/ingress/'),
          false,
          `Forbidden static import ${spec} (resolves to ${resolved}) in ${file}`,
        );
      }
      assert.doesNotMatch(
        spec,
        /(?:^|\/)(?:control|ingress)(?:\/|$)/,
        `Forbidden static import ${spec} in ${file}`,
      );
    }
  }
});
