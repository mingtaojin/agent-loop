import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { configSchema } from '../src/config.js';
import type { WorkbenchCommands } from '../src/dashboard/commands.js';
import { CONTROL_PLANE_API_VERSION, startDashboard, type ControlPlaneApiMeta } from '../src/dashboard/server.js';
import { testExecution } from './test-config.js';

function stubCommands(): WorkbenchCommands {
  const unsupported = async () => {
    throw new Error('stub');
  };
  return {
    respondApproval: unsupported,
    controlActor: unsupported,
    setBusinessTaskLifecycle: unsupported,
    sendCoordinatorMessage: unsupported,
    sendWorkerMessage: unsupported,
    respondDecision: unsupported,
    updateReasoningEffort: unsupported,
    upsertProjectRule: unsupported,
    archiveProjectRule: unsupported,
  };
}

test('headless API serves /api/meta and returns 404 for removed static frontend routes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-api-headless-'));
  const api = await startDashboard({ dataDir: join(root, 'empty'), port: 0, host: '127.0.0.1' });
  t.after(async () => {
    await api.close();
    await rm(root, { recursive: true, force: true });
  });

  assert.equal(api.apiVersion, CONTROL_PLANE_API_VERSION);
  assert.equal(api.mode, 'api-only');

  for (const removedRoute of ['/', '/app.css', '/app.js', '/index.html']) {
    const res = await fetch(api.url + removedRoute);
    assert.equal(res.status, 404, `${removedRoute} must return 404 in headless API mode`);
  }

  const metaRes = await fetch(api.url + '/api/meta');
  assert.equal(metaRes.status, 200);
  assert.match(metaRes.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  assert.match(metaRes.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  const meta = await metaRes.json() as ControlPlaneApiMeta;
  assert.deepEqual(meta, {
    service: 'agent-loop',
    apiVersion: 1,
    mode: 'api-only',
    interactive: false,
    capabilities: {
      snapshot: true,
      workbenchView: true,
      taskDetail: true,
      businessTaskDetail: true,
      historyPagination: true,
      sseEvents: true,
      projectRules: true,
      triageIssues: true,
      approvals: false,
      decisions: false,
      actorControl: false,
      businessLifecycle: false,
      coordinatorMessages: false,
      workerMessages: false,
      reasoningEffort: false,
      projectRuleMutations: false,
    },
    endpoints: {
      meta: '/api/meta',
      snapshot: '/api/snapshot',
      projects: '/api/projects',
      events: '/api/events',
    },
    cors: {
      enabled: false,
    },
  });
});

test('interactive API exposes write capabilities, CORS allowlist, preflight OPTIONS, and dynamic origin updates', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-api-cors-'));
  let allowedOrigins: string[] = ['http://127.0.0.1:8788'];
  const api = await startDashboard({
    dataDir: join(root, 'empty'),
    port: 0,
    host: '127.0.0.1',
    commands: stubCommands(),
    allowedOrigins: () => allowedOrigins,
  });
  t.after(async () => {
    await api.close();
    await rm(root, { recursive: true, force: true });
  });

  const preflightOk = await fetch(api.url + '/api/projects/p1/messages', {
    method: 'OPTIONS',
    headers: {
      origin: 'http://127.0.0.1:8788',
      'sec-fetch-site': 'same-site',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type, idempotency-key',
    },
  });
  assert.equal(preflightOk.status, 204);
  assert.equal(preflightOk.headers.get('access-control-allow-origin'), 'http://127.0.0.1:8788');
  assert.match(preflightOk.headers.get('access-control-allow-methods') ?? '', /POST/);
  assert.match(preflightOk.headers.get('access-control-allow-headers') ?? '', /Idempotency-Key/i);
  assert.match(preflightOk.headers.get('access-control-expose-headers') ?? '', /ETag/i);
  assert.match(preflightOk.headers.get('access-control-expose-headers') ?? '', /X-Dashboard-Runtime-Last-Seen/i);
  assert.match(preflightOk.headers.get('vary') ?? '', /origin/i);

  const metaRes = await fetch(api.url + '/api/meta', {
    headers: {
      origin: 'http://127.0.0.1:8788',
      'sec-fetch-site': 'cross-site',
    },
  });
  assert.equal(metaRes.status, 200);
  assert.equal(metaRes.headers.get('access-control-allow-origin'), 'http://127.0.0.1:8788');
  const meta = await metaRes.json() as ControlPlaneApiMeta;
  assert.equal(meta.interactive, true);
  assert.equal(meta.capabilities.approvals, true);
  assert.equal(meta.capabilities.decisions, true);
  assert.equal(meta.capabilities.reasoningEffort, true);
  assert.equal(meta.capabilities.projectRuleMutations, true);
  assert.equal(meta.cors.enabled, true);

  const blockedGet = await fetch(api.url + '/api/meta', {
    headers: { origin: 'http://127.0.0.1:9999', 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(blockedGet.status, 403);
  const blockedOptions = await fetch(api.url + '/api/meta', {
    method: 'OPTIONS',
    headers: { origin: 'http://127.0.0.1:9999', 'access-control-request-method': 'GET' },
  });
  assert.equal(blockedOptions.status, 403);

  const noOriginCrossSite = await fetch(api.url + '/api/meta', {
    headers: { 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(noOriginCrossSite.status, 403);

  allowedOrigins = ['*'];
  const devPortRes = await fetch(api.url + '/api/snapshot', {
    headers: { origin: 'http://localhost:5173', 'sec-fetch-site': 'same-site' },
  });
  assert.equal(devPortRes.status, 200);
  assert.equal(devPortRes.headers.get('access-control-allow-origin'), 'http://localhost:5173');
});

test('configSchema validates dashboard.allowedOrigins while preserving backward compatibility', () => {
  const minimal = configSchema.parse({
    execution: testExecution,
    feishu: { userOpenId: 'owner' },
  });
  assert.deepEqual(minimal.dashboard, { host: '0.0.0.0', port: 8787, allowedOrigins: [] });

  const customPortOnly = configSchema.parse({
    execution: testExecution,
    feishu: { userOpenId: 'owner' },
    dashboard: { port: 8799 },
  });
  assert.deepEqual(customPortOnly.dashboard, { host: '0.0.0.0', port: 8799, allowedOrigins: [] });

  const validCors = configSchema.parse({
    execution: testExecution,
    feishu: { userOpenId: 'owner' },
    dashboard: { allowedOrigins: ['http://127.0.0.1:8788', 'https://wb.internal.example', '*'] },
  });
  assert.deepEqual(validCors.dashboard.allowedOrigins, ['http://127.0.0.1:8788', 'https://wb.internal.example', '*']);

  for (const invalidOrigin of ['http://127.0.0.1:8788/', 'http://127.0.0.1:8788/path', 'ftp://example.com', 'not-a-url', '']) {
    assert.throws(() => configSchema.parse({
      execution: testExecution,
      feishu: { userOpenId: 'owner' },
      dashboard: { allowedOrigins: [invalidOrigin] },
    }), `Invalid origin should be rejected: ${invalidOrigin}`);
  }
});
