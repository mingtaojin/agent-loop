import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgyAppServer } from '../src/adapters/agy.js';
import { prepareSpawnCommand, resolveUserHome } from '../src/process-utils.js';
import { ResourceLeaseStore } from '../src/resource-lease.js';
import {
  buildIsolatedAgentEnv,
  detectProviderRuntimeError,
  isStrippedSecretEnvKey,
  sanitizeSecretText,
} from '../src/security.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { formatCoordinatorBatchMessage, parseIssueBatchText } from '../scripts/parse-issue-batch.js';

test('buildIsolatedAgentEnv strips remote write secrets while preserving standard OS and safe proxy vars', () => {
  const isolated = buildIsolatedAgentEnv({
    PATH: 'C:\\Windows\\System32',
    USERPROFILE: 'C:\\Users\\example',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    HTTPS_PROXY: 'http://user:supersecret@proxy.example:8080',
    GITHUB_TOKEN: 'ghp_12345678901234567890123456',
    FEISHU_APP_ID: 'cli_a12345',
    FEISHU_APP_SECRET: 'sec_abcdef',
    CUSTOM_API_KEY: 'sk-123456',
    MAGPIE_API_KEY: 'mk-secret',
    NODE_OPTIONS: '--max-old-space-size=4096',
  });

  assert.equal(isolated.PATH, 'C:\\Windows\\System32');
  assert.equal(isolated.USERPROFILE, 'C:\\Users\\example');
  assert.equal(isolated.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(isolated.NODE_OPTIONS, '--max-old-space-size=4096');
  assert.equal(isolated.GIT_TERMINAL_PROMPT, '0');
  assert.equal(isolated.GCM_INTERACTIVE, 'never');

  assert.equal(isolated.HTTPS_PROXY, undefined);
  assert.equal(isolated.GITHUB_TOKEN, undefined);
  assert.equal(isolated.FEISHU_APP_ID, undefined);
  assert.equal(isolated.FEISHU_APP_SECRET, undefined);
  assert.equal(isolated.CUSTOM_API_KEY, undefined);
  assert.equal(isolated.MAGPIE_API_KEY, undefined);
  assert.equal(isStrippedSecretEnvKey('MY_SAFE_FLAG', '1'), false);
  assert.equal(isStrippedSecretEnvKey('CUSTOM_SECRET', 'xyz', { preserveKeys: ['CUSTOM_SECRET'] }), false);
});

test('sanitizeSecretText redacts tokens, keys, and URL credentials in persisted diagnostics', async t => {
  const raw = [
    'Failed calling https://bot:topsecret@example.com/api',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'token=ghp_abcdefghijklmnopqrstuvwxyz1234',
    'app_secret="my_feishu_secret_999"',
  ].join(' | ');
  const cleaned = sanitizeSecretText(raw);
  assert.ok(!cleaned.includes('topsecret'));
  assert.ok(!cleaned.includes('eyJhbGci'));
  assert.ok(!cleaned.includes('ghp_abcdefghijklmnopqrstuvwxyz1234'));
  assert.ok(!cleaned.includes('my_feishu_secret_999'));
  assert.match(cleaned, /\[REDACTED/);

  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-diag-redact-'));
  const store = new ControlPlaneStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  store.diagnostic('security-test', raw);
  const entries = store.diagnostics();
  assert.equal(entries.length, 1);
  assert.ok(!entries[0]!.message.includes('topsecret'));
  assert.ok(!entries[0]!.message.includes('ghp_abcdefghijklmnopqrstuvwxyz1234'));
});

test('detectProviderRuntimeError catches silent quota exhaustion without false positives on substantive replies', () => {
  const hit = detectProviderRuntimeError(
    '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1m0s.',
  );
  assert.ok(hit);
  assert.equal(hit.code, 'PROVIDER_QUOTA_EXHAUSTED');
  assert.match(hit.message, /Individual quota reached.*Resets in 1m0s/);

  const normal = detectProviderRuntimeError('Fixed the bug and verified all unit tests pass.');
  assert.equal(normal, null);

  const proseWithTools = detectProviderRuntimeError(
    `${'Implemented retry logic and verified behavior. '.repeat(12)}Also documented how quota exceeded errors are surfaced.`,
    { hadToolActivity: true },
  );
  assert.equal(proseWithTools, null);
});

test('AgyAppServer converts silent quota exhaustion on end_turn into a failed turn snapshot', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-agy-quota-'));
  let sendMessage!: (line: string) => void;
  const server = new AgyAppServer(
    {
      anchorCwd: dir,
      requestTimeoutMs: 5_000,
      permissionMode: 'bypass',
      promptAckDelayMs: 5,
    },
    {
      transportFactory: async handlers => {
        sendMessage = handlers.message;
        return {
          send: async line => {
            const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
            if (msg.method === 'initialize') {
              queueMicrotask(() => sendMessage(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })));
              return;
            }
            if (msg.method === 'session/new') {
              queueMicrotask(() => sendMessage(JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: 'sess-quota-1', configOptions: [] },
              })));
              return;
            }
            if (msg.method === 'session/prompt') {
              setTimeout(() => {
                sendMessage(JSON.stringify({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: 'sess-quota-1',
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: '⚠ Individual quota reached. Resets in 2m0s.' },
                    },
                  },
                }));
                sendMessage(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));
              }, 25);
              return;
            }
            if (msg.method === 'session/close') {
              queueMicrotask(() => sendMessage(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })));
            }
          },
          close: async () => undefined,
        };
      },
    },
  );
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const threadId = await server.createThread({ cwd: dir, instructions: 'Test instructions', taskId: 't-quota', role: 'worker' });
  const events: string[] = [];
  server.setEventHandler(ev => { events.push(`${ev.kind}:${ev.text}`); });

  await server.startTurn({
    threadId,
    deliveryId: 'del-quota-1',
    input: [{ kind: 'text', text: 'Diagnose issue' }],
  });

  // Wait for prompt completion to settle into failed snapshot.
  await new Promise(resolve => setTimeout(resolve, 80));
  const snap = await server.inspect(threadId);
  assert.equal(snap.status, 'failed');
  assert.match(snap.error ?? '', /PROVIDER_QUOTA_EXHAUSTED/);
  assert.match(snap.error ?? '', /Individual quota reached/);
  assert.ok(!snap.seenInputIds.includes('del-quota-1'));
  assert.ok(events.some(entry => entry.startsWith('error:') && entry.includes('PROVIDER_QUOTA_EXHAUSTED')));
});

test('ResourceLeaseStore enforces 3-slot local cap, manual reservation, TTL expiry, fencing tokens, and FIFO wait', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-lease-'));
  const store = new ResourceLeaseStore(join(dir, 'resource-leases.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const now = 1_700_000_000_000;
  const r1 = store.tryAcquire({ ownerId: 'w-1', totalSlots: 3, ttlMs: 10_000, nowMs: now });
  const r2 = store.tryAcquire({ ownerId: 'w-2', totalSlots: 3, ttlMs: 10_000, nowMs: now });
  const r3 = store.tryAcquire({ ownerId: 'w-3', totalSlots: 3, ttlMs: 10_000, nowMs: now });
  const r4 = store.tryAcquire({ ownerId: 'w-4', totalSlots: 3, ttlMs: 10_000, nowMs: now });

  assert.equal(r1.acquired, true);
  assert.equal(r2.acquired, true);
  assert.equal(r3.acquired, true);
  assert.equal(r4.acquired, false);
  assert.equal(r4.snapshot.activeSlots, 3);
  assert.equal(r4.snapshot.freeSlots, 0);

  // Heartbeat increments fencing token and rejects stale token.
  assert.ok(r1.acquired);
  const renewed = store.heartbeat(r1.lease.leaseId, { fencingToken: 1, ttlMs: 20_000, nowMs: now + 1_000 });
  assert.equal(renewed.fencingToken, 2);
  assert.throws(() => store.heartbeat(r1.lease.leaseId, { fencingToken: 1, nowMs: now + 2_000 }), /Stale fencing token/);

  // Expired leases (w-2, w-3) are reclaimed automatically while renewed w-1 stays active.
  const afterExpiry = store.status('windows-desktop-app', { totalSlots: 3, reservedManual: 1, nowMs: now + 15_000 });
  assert.equal(afterExpiry.effectiveCapacity, 2);
  assert.equal(afterExpiry.activeSlots, 1);
  assert.equal(afterExpiry.freeSlots, 1);

  // Release w-1 and verify acquireWithWait unblocks when a slot frees up.
  store.release(r1.lease.leaseId, 'w-1');
  const hold = store.tryAcquire({ ownerId: 'holder', totalSlots: 1, ttlMs: 60_000 });
  assert.equal(hold.acquired, true);
  assert.ok(hold.acquired);
  setTimeout(() => {
    store.release(hold.lease.leaseId, 'holder');
  }, 80);
  const waited = await store.acquireWithWait({ ownerId: 'waiter', totalSlots: 1, ttlMs: 60_000 }, { waitTimeoutMs: 2_000, pollIntervalMs: 30 });
  assert.equal(waited.acquired, true);
  if (waited.acquired) store.release(waited.lease.leaseId, 'waiter');
});

test('process-utils resolves Windows USERPROFILE fallback and wraps .cmd binaries safely', () => {
  assert.equal(resolveUserHome({ USERPROFILE: 'C:\\Users\\demo' }), 'C:\\Users\\demo');
  assert.equal(resolveUserHome({ HOME: '/home/demo', USERPROFILE: 'C:\\Users\\demo' }), '/home/demo');

  const wrapped = prepareSpawnCommand('C:\\Tools\\mock-codex.cmd', ['app-server', 'daemon', 'version'], 'win32');
  assert.match(wrapped.command.toLowerCase(), /cmd\.exe$/);
  assert.equal(wrapped.windowsVerbatimArguments, true);
  assert.deepEqual(wrapped.args.slice(0, 3), ['/d', '/s', '/c']);

  const direct = prepareSpawnCommand('C:\\Tools\\agy.exe', ['acp'], 'win32');
  assert.equal(direct.command, 'C:\\Tools\\agy.exe');
  assert.equal(direct.windowsVerbatimArguments, undefined);
});

test('parseIssueBatchText extracts deduplicated issue links and formats coordinator summary', () => {
  const parsed = parseIssueBatchText(
    [
      'https://github.com/owner/repo/issues/651 导出失败',
      'owner/repo#675 CAN 空单位异常',
      '#651 重复项应自动去重',
      '#700 补充单测',
    ].join('\n'),
    'owner/repo',
  );
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed.map(i => i.issueNumber), [651, 675, 700]);
  const msg = formatCoordinatorBatchMessage(parsed);
  assert.match(msg, /3 个 Issue/);
  assert.match(msg, /owner\/repo#675/);
});
