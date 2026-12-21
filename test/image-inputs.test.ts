import { testExecution } from './test-config.js';
import { testProject } from './coordinated-surfaces.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import type { AgentInput, IncomingMessage } from '../src/domain.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'agent-image-inputs-'));
  const config = configSchema.parse({ execution: testExecution, dataDir: root, projects: [testProject(root)], feishu: { userOpenId: 'owner' } });
  const codex = new CodexFake(), feishu = new FeishuFake();
  const loop = new ControlPlaneRuntime(config, { codex, feishu, github: new GitHubFake() });
  t.after(async () => { await loop.close(); await rm(root, { recursive: true, force: true }); });
  const message = (id: string, keys: string[], chatId: string): IncomingMessage => ({
    id, chatId, chatType: 'group', senderId: 'owner',
    text: 'Keep the complete description.\nAnd its second line.', createdAt: Date.now(),
    attachments: keys.map(key => ({ key, name: `${key}.png`, kind: 'image' })),
  });
  const initCoordinator = async () => {
    await loop.projects.ensure();
    await loop.tick();
    const project = loop.store.projects.project('fixture');
    assert.ok(project);
    const coordinator = loop.store.actors.task(project.coordinatorTaskId);
    assert.ok(coordinator.chatId && coordinator.threadId);
    return coordinator;
  };
  return { root, config, loop, codex, feishu, message, initCoordinator };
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
  const coordinator = await f.initCoordinator();
  const chatId = coordinator.chatId!;
  const bytes = [Buffer.from('first original image\0'), Buffer.from('second original image\0')];
  for (const [index, data] of bytes.entries()) f.feishu.resources.set(`image-${index}`, data);
  const message = f.message('initial-images', ['image-0', 'image-1'], chatId);
  await f.loop.receive(message);
  await f.loop.tick();
  const formal = f.codex.steers.filter(call => call.threadId === coordinator.threadId).at(-1)?.input;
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
  const coordinator = await f.initCoordinator();
  const chatId = coordinator.chatId!;
  const coordSteers = () => f.codex.steers.filter(call => call.threadId === coordinator.threadId);
  const coordStarts = () => f.codex.starts.filter(call => call.threadId === coordinator.threadId);
  f.feishu.resources.set('first', Buffer.from('first-image'));
  await f.loop.receive(f.message('initial', ['first'], chatId));
  await f.loop.tick();
  const steersBefore = coordSteers().length;
  f.feishu.resources.set('next', Buffer.from('next-image'));
  f.feishu.downloadFailures.add('next');
  const failed = f.message('followup', ['next'], chatId);
  await f.loop.receive(failed);
  await f.loop.tick();
  assert.equal(coordSteers().length, steersBefore);
  assert.equal(f.loop.store.mailbox.inputs(coordinator.id).at(-1)?.status, 'failed');
  assert.deepEqual(f.loop.store.mailbox.inputs(coordinator.id).at(-1)?.message, failed);
  assert.ok(f.feishu.sent.some(output => output.chatId === chatId && output.text.includes('附件准备失败')));
  f.feishu.downloadFailures.delete('next');
  await f.loop.retryAttachment(coordinator.id, failed.id);
  const input = coordSteers().at(-1)?.input; assert.ok(input);
  const refs = references(input); assert.equal(refs.length, 1);
  assert.equal(refs[0]?.messageId, failed.id);
  const ref = refs[0]!;
  assert.deepEqual(await readFile(ref.path), Buffer.from('next-image'));
  await f.loop.receive(f.message('text-only', [], chatId));
  await f.loop.tick();
  const textOnly = coordSteers().at(-1)?.input; assert.ok(textOnly);
  assert.deepEqual(references(textOnly), []);
  assert.ok(!JSON.stringify(textOnly).includes(ref.path));
  f.codex.complete(coordinator.threadId!, 'Finished'); await f.loop.tick();
  await f.loop.receive(f.message('next-turn', ['next'], chatId));
  await f.loop.tick();
  const newTurn = coordStarts().at(-1); assert.ok(newTurn);
  assert.equal(newTurn.deliveryId, 'next-turn');
  assert.equal(references(newTurn.input).length, 1);
});

test('image paths remain absolute with a relative data directory and project execution directory', async t => {
  const f = await fixture(t);
  f.config.dataDir = relative(process.cwd(), f.root);
  const coordinator = await f.initCoordinator();
  const bytes = Buffer.from('original image bytes'); f.feishu.resources.set('image', bytes);
  await f.loop.receive(f.message('workspace-image', ['image'], coordinator.chatId!));
  await f.loop.tick();
  const input = f.codex.steers.filter(call => call.threadId === coordinator.threadId).at(-1)?.input; assert.ok(input);
  const ref = references(input)[0]; assert.ok(ref);
  const cwd = f.codex.created[0]?.cwd; assert.ok(cwd);
  assert.notEqual(cwd, coordinator.contextDirectory);
  assert.deepEqual(await readFile(ref.path), bytes);
});

test('assembled input size is independent of image bytes for equal-length text and references', async t => {
  const f = await fixture(t);
  const coordinator = await f.initCoordinator();
  f.feishu.resources.set('small', Buffer.alloc(1024, 0x61));
  f.feishu.resources.set('large', Buffer.alloc(1024 * 1024, 0x62));
  await f.loop.receive(f.message('small', ['small'], coordinator.chatId!));
  await f.loop.receive(f.message('large', ['large'], coordinator.chatId!));
  await f.loop.tick();
  const inputs = f.codex.steers.filter(call => call.threadId === coordinator.threadId).map(steer => steer.input);
  assert.equal(inputs.length, 2);
  for (const input of inputs) assert.equal(references(input).length, 1);
  const sizes = inputs.map(input => Buffer.byteLength(JSON.stringify(input)));
  assert.equal(sizes[0], sizes[1]);
});
