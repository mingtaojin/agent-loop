import { testExecution } from './test-config.js';
import { SurfaceCodex, testProject, tickSurface } from './coordinated-surfaces.js';
import { dispatchWorker, workerCalls } from './coordinated-runtime.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import type { AgentInput, IncomingMessage } from '../src/domain.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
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
