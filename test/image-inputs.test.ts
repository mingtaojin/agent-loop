import { testExecution } from './test-config.js';
import { SurfaceCodex, testProject, tickSurface } from './coordinated-surfaces.js';
import { dispatchWorker, tickWithCoordinator, workerCalls } from './coordinated-runtime.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import type { AgentInput, IncomingMessage } from '../src/domain.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { startDashboard } from '../src/dashboard/server.js';
import { dashboardScript } from '../src/dashboard/page.js';
import { FeishuFake, GitHubFake } from './fakes.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'agent-image-inputs-'));
  const config = configSchema.parse({ execution: testExecution, dataDir: root, projects: [testProject(root)], feishu: { userOpenId: 'owner' } });
  const codex = new SurfaceCodex(), feishu = new FeishuFake();
  const loop = new ControlPlaneRuntime(config, { codex, feishu, github: new GitHubFake() });
  t.after(async () => { await loop.close(); await rm(root, { recursive: true, force: true }); });
  const message = (id: string, keys: string[], chatId: string): IncomingMessage => ({
    id, chatId, chatType: 'group', senderId: 'owner',
    text: 'Keep the complete description.\nAnd its second line.', createdAt: Date.now(),
    attachments: keys.map(key => ({ key, name: `${key}.png`, kind: 'image' })),
  });
  return { root, config, loop, codex, feishu, message };
}

const referenceSchema = z.object({ messageId: z.string(), name: z.string(), path: z.string() });
function references(input: AgentInput[]): z.infer<typeof referenceSchema>[] {
  assert.ok(input.every(item => item.kind === 'text'), 'Image messages must contain only ordinary text inputs');
  return input.flatMap(item => {
    if (item.kind !== 'text' || !item.text.startsWith('Image attachment as data: ')) return [];
    const value = referenceSchema.parse(JSON.parse(item.text.slice('Image attachment as data: '.length).split('\n')[0] ?? ''));
    assert.ok(isAbsolute(value.path));
    return [{ messageId: value.messageId, name: value.name, path: value.path }];
  });
}

test('group images reach formal delivery as text references to intact local files', async t => {
  const f = await fixture(t);
  const worker = await dispatchWorker(f.loop, 'Inspect uploaded images.', { requestId: 'img-1', openGroup: true });
  const chatId = worker.chatId!;
  const bytes = [Buffer.from('first original image\0'), Buffer.from('second original image\0')];
  for (const [index, data] of bytes.entries()) f.feishu.resources.set(`image-${index}`, data);
  const message = f.message('initial-images', ['image-0', 'image-1'], chatId);
  await f.loop.receive(message);
  await f.loop.tick();
  const formal = workerCalls(f.loop, f.codex).steers.at(-1)?.input;
  assert.ok(formal);
  assert.deepEqual(formal[0], { kind: 'text', text: message.text });
  const refs = references(formal);
  assert.equal(refs.length, 2);
  assert.deepEqual(refs.map(ref => [ref.messageId, ref.name]), [['initial-images', 'image-0.png'], ['initial-images', 'image-1.png']]);
  assert.deepEqual(await Promise.all(refs.map(ref => readFile(ref.path))), bytes);
  assert.notEqual(refs[0]?.path, refs[1]?.path);
  assert.equal(f.feishu.downloads.length, 2);
});

test('follow-up images and retries use text paths while later text never reattaches prior images', async t => {
  const f = await fixture(t);
  const worker = await dispatchWorker(f.loop, 'Inspect follow-up images.', { requestId: 'img-2', openGroup: true });
  const chatId = worker.chatId!;
  f.feishu.resources.set('first', Buffer.from('first-image'));
  await f.loop.receive(f.message('initial', ['first'], chatId));
  await f.loop.tick();
  const steersBefore = workerCalls(f.loop, f.codex).steers.length;
  f.feishu.resources.set('next', Buffer.from('next-image'));
  f.feishu.downloadFailures.add('next');
  const failed = f.message('followup', ['next'], chatId);
  await f.loop.receive(failed);
  await f.loop.tick();
  assert.equal(workerCalls(f.loop, f.codex).steers.length, steersBefore);
  assert.equal(f.loop.store.mailbox.inputs(worker.id).at(-1)?.status, 'failed');
  assert.deepEqual(f.loop.store.mailbox.inputs(worker.id).at(-1)?.message, failed);
  assert.ok(f.feishu.sent.some(output => output.chatId === chatId && output.text.includes('附件准备失败')));
  f.feishu.downloadFailures.delete('next');
  await f.loop.retryAttachment(worker.id, failed.id);
  const input = workerCalls(f.loop, f.codex).steers.at(-1)?.input; assert.ok(input);
  const refs = references(input); assert.equal(refs.length, 1);
  assert.equal(refs[0]?.messageId, failed.id);
  const ref = refs[0]!;
  assert.deepEqual(await readFile(ref.path), Buffer.from('next-image'));
  await f.loop.receive(f.message('text-only', [], chatId));
  await f.loop.tick();
  const textOnly = workerCalls(f.loop, f.codex).steers.at(-1)?.input; assert.ok(textOnly);
  assert.deepEqual(references(textOnly), []);
  assert.ok(!JSON.stringify(textOnly).includes(ref.path));
  const threadId = f.loop.store.actors.task(worker.id).threadId!;
  f.codex.complete(threadId, 'Finished'); await tickSurface(f.loop);
  await f.loop.receive(f.message('next-turn', ['next'], chatId));
  await f.loop.tick();
  const newTurn = workerCalls(f.loop, f.codex).starts.at(-1); assert.ok(newTurn);
  assert.equal(newTurn.deliveryId, 'next-turn');
  assert.equal(references(newTurn.input).length, 1);
});

test('image paths remain absolute with a relative data directory and project execution directory', async t => {
  const f = await fixture(t);
  f.config.dataDir = relative(process.cwd(), f.root);
  const worker = await dispatchWorker(f.loop, 'Verify relative dataDir image path.', { requestId: 'img-3', openGroup: true });
  const bytes = Buffer.from('original image bytes'); f.feishu.resources.set('image', bytes);
  await f.loop.receive(f.message('workspace-image', ['image'], worker.chatId!));
  await f.loop.tick();
  const input = workerCalls(f.loop, f.codex).steers.at(-1)?.input; assert.ok(input);
  const ref = references(input)[0]; assert.ok(ref);
  const cwd = workerCalls(f.loop, f.codex).created[0]?.cwd; assert.ok(cwd);
  assert.notEqual(cwd, worker.contextDirectory);
  assert.deepEqual(await readFile(ref.path), bytes);
});

test('assembled input size is independent of image bytes for equal-length text and references', async t => {
  const f = await fixture(t);
  const workerA = await dispatchWorker(f.loop, 'Small image.', { requestId: 'img-small', openGroup: true });
  const workerB = await dispatchWorker(f.loop, 'Large image.', { requestId: 'img-large', openGroup: true });
  f.feishu.resources.set('small', Buffer.alloc(1024, 0x61));
  f.feishu.resources.set('large', Buffer.alloc(1024 * 1024, 0x62));
  await f.loop.receive(f.message('small', ['small'], workerA.chatId!));
  await f.loop.receive(f.message('large', ['large'], workerB.chatId!));
  await f.loop.tick();
  const inputs = workerCalls(f.loop, f.codex).steers.map(steer => steer.input);
  assert.equal(inputs.length, 2);
  for (const input of inputs) assert.equal(references(input).length, 1);
  const sizes = inputs.map(input => Buffer.byteLength(JSON.stringify(input)));
  assert.equal(sizes[0], sizes[1]);
});

test('dispatch and send_agent_message forward image attachments without re-downloading', async t => {
  const f = await fixture(t);
  await f.loop.projects.ensure();
  await f.loop.tick();
  const state = f.loop.store.projects.project('fixture')!;
  const coord = f.loop.store.actors.task(state.coordinatorTaskId);
  const coordChat = coord.chatId!;
  const jpegA = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const pngB = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  f.feishu.resources.set('shot-a', jpegA);
  f.feishu.resources.set('shot-b', pngB);

  await f.loop.receive(f.message('coord-msg-a', ['shot-a'], coordChat));
  await f.loop.receive(f.message('coord-msg-b', ['shot-b'], coordChat));
  await f.loop.tick();
  assert.equal(f.feishu.downloads.length, 2);

  // 1. Manual input source automatically forwards its image attachment
  const manualReceipt = z.object({ taskId: z.string() }).parse(await f.loop.projectAction(state.coordinatorTaskId, {
    action: 'dispatch',
    requestId: 'disp-manual-img',
    source: { kind: 'input', inputId: 'coord-msg-a' },
    prompt: 'Fix issue shown in manual screenshot.',
    role: 'worker',
    execution: testExecution.worker,
  }));
  await tickWithCoordinator(f.loop);
  const manualWorker = f.loop.store.actors.task(manualReceipt.taskId);
  const manualStart = f.codex.starts.find(call => call.threadId === manualWorker.threadId);
  assert.ok(manualStart);
  const manualRefs = references(manualStart.input);
  assert.equal(manualRefs.length, 1);
  assert.equal(manualRefs[0]?.name, 'shot-a.png');
  assert.deepEqual(await readFile(manualRefs[0]!.path), jpegA);

  // 2. Direct dispatch with attachmentInputIds + duplicate path reference in prompt deduplicates and forwards both
  const downloadedA = f.loop.store.mailbox.attachmentDownload('coord-msg-a', 'shot-a')!;
  const explicitReceipt = z.object({ taskId: z.string() }).parse(await f.loop.projectAction(state.coordinatorTaskId, {
    action: 'dispatch',
    requestId: 'disp-explicit-img',
    prompt: `Check screenshot at ${downloadedA.path}`,
    attachmentInputIds: ['coord-msg-b'],
    role: 'worker',
    execution: testExecution.worker,
  }));
  await tickWithCoordinator(f.loop);
  const explicitWorker = f.loop.store.actors.task(explicitReceipt.taskId);
  const explicitStart = f.codex.starts.find(call => call.threadId === explicitWorker.threadId);
  assert.ok(explicitStart);
  const explicitRefs = references(explicitStart.input);
  assert.equal(explicitRefs.length, 2);
  assert.deepEqual(explicitRefs.map(r => r.name).sort(), ['shot-a.png', 'shot-b.png']);

  // 3. send_agent_message with attachmentInputIds forwards image to an existing worker
  await f.loop.projectCall(state.coordinatorTaskId, {
    tool: 'send_agent_message',
    arguments: {
      requestId: 'msg-forward-img',
      taskId: manualWorker.id,
      text: 'Supplementary screenshot from user.',
      attachmentInputIds: ['coord-msg-b'],
    },
  });
  await tickWithCoordinator(f.loop);
  const followSteer = f.codex.steers.filter(call => call.threadId === manualWorker.threadId).at(-1);
  assert.ok(followSteer);
  const followRefs = references(followSteer.input);
  assert.equal(followRefs.length, 1);
  assert.equal(followRefs[0]?.name, 'shot-b.png');
  assert.deepEqual(await readFile(followRefs[0]!.path), pngB);

  // Zero redundant Feishu downloads across dispatch and send_agent_message
  assert.equal(f.feishu.downloads.length, 2);

  // 4. Unknown attachmentInputIds is rejected without creating a worker
  const workersBefore = f.loop.tasks().length;
  await assert.rejects(() => f.loop.projectAction(state.coordinatorTaskId, {
    action: 'dispatch',
    requestId: 'disp-bad-img',
    prompt: 'Should fail.',
    attachmentInputIds: ['non-existent-input'],
    role: 'worker',
    execution: testExecution.worker,
  }), /unavailable/i);
  assert.equal(f.loop.tasks().length, workersBefore);
});

test('dashboard exposes safe image previews and attaches them to task inputs and timeline', async t => {
  // Ensure dashboard client script remains syntactically valid JS
  assert.doesNotThrow(() => new Function(dashboardScript));

  const f = await fixture(t);
  await f.loop.projects.ensure();
  await f.loop.tick();
  const state = f.loop.store.projects.project('fixture')!;
  const coordChat = f.loop.store.actors.task(state.coordinatorTaskId).chatId!;
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  f.feishu.resources.set('dash-shot', jpegBytes);

  await f.loop.receive(f.message('dash-msg', ['dash-shot'], coordChat));
  await f.loop.tick();

  // Also queue an undownloaded image message to verify pending status in detail payload
  f.loop.store.mailbox.receive(state.coordinatorTaskId, f.message('pending-msg', ['not-yet'], coordChat), 'user', {
    kind: 'user',
    message: f.message('pending-msg', ['not-yet'], coordChat),
  });

  // Write a disguised SVG under .image to confirm magic-byte rejection
  const fakeImgDir = join(f.root, 'attachments', 'fake');
  await mkdir(fakeImgDir, { recursive: true });
  await writeFile(join(fakeImgDir, 'xss.image'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');

  const dashboard = await startDashboard({ execution: f.loop.execution, dataDir: f.root, port: 0, host: '127.0.0.1' });
  try {
    const pageRes = await fetch(dashboard.url + '/');
    await pageRes.text();
    assert.match(pageRes.headers.get('content-security-policy') ?? '', /img-src 'self'/);

    const detailRes = await fetch(`${dashboard.url}/api/tasks/${encodeURIComponent(state.coordinatorTaskId)}`);
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json() as {
      inputs: Array<{ id: string; attachments: Array<{ name: string; kind: string; previewUrl: string | null; artifactPath: string | null; downloaded: boolean }> }>;
      timeline: Array<{ id: string; type: string; attachments?: Array<{ name: string; previewUrl: string | null }> }>;
    };

    const deliveredInput = detail.inputs.find(i => i.id === 'dash-msg');
    assert.ok(deliveredInput);
    assert.equal(deliveredInput.attachments.length, 1);
    assert.equal(deliveredInput.attachments[0]?.downloaded, true);
    assert.ok(deliveredInput.attachments[0]?.previewUrl?.startsWith('/api/artifacts/raw?path='));
    assert.ok(deliveredInput.attachments[0]?.artifactPath?.startsWith('attachments/'));

    const timelineEntry = detail.timeline.find(e => e.id === 'input:dash-msg');
    assert.ok(timelineEntry);
    assert.equal(timelineEntry.attachments?.length, 1);
    assert.equal(timelineEntry.attachments?.[0]?.previewUrl, deliveredInput.attachments[0]?.previewUrl);

    const pendingInput = detail.inputs.find(i => i.id === 'pending-msg');
    assert.equal(pendingInput?.attachments[0]?.downloaded, false);
    assert.equal(pendingInput?.attachments[0]?.previewUrl, null);

    // Meta endpoint returns kind='image' and raw endpoint serves image/jpeg bytes
    const metaRes = await fetch(`${dashboard.url}/api/artifacts?path=${encodeURIComponent(deliveredInput.attachments[0]!.artifactPath!)}`);
    assert.equal(metaRes.status, 200);
    const meta = await metaRes.json() as { kind: string; mimeType: string; sizeBytes: number };
    assert.equal(meta.kind, 'image');
    assert.equal(meta.mimeType, 'image/jpeg');
    assert.equal(meta.sizeBytes, jpegBytes.byteLength);

    const rawRes = await fetch(dashboard.url + deliveredInput.attachments[0]!.previewUrl!);
    assert.equal(rawRes.status, 200);
    assert.equal(rawRes.headers.get('content-type'), 'image/jpeg');
    assert.equal(rawRes.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await rawRes.arrayBuffer()), jpegBytes);

    // Disguised SVG and path traversal are blocked
    const svgRes = await fetch(`${dashboard.url}/api/artifacts/raw?path=${encodeURIComponent('attachments/fake/xss.image')}`);
    await svgRes.text();
    assert.equal(svgRes.status, 415);
    const travRes = await fetch(`${dashboard.url}/api/artifacts/raw?path=${encodeURIComponent('attachments/../../secret.png')}`);
    await travRes.text();
    assert.equal(travRes.status, 403);
  } finally {
    await dashboard.close();
  }
});
