import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { parseTaskTitle, taskTitleMaxWidth } from '../src/task-title.js';
import { CodexAppServer } from './helpers/codex.js';

const issueExample = 'opentest插件版本 2.4.1分支 目前不支持后处理 帮我分析定位根因';

test('model titles lose wrapping quotes, trailing punctuation and extra lines', () => {
  assert.equal(parseTaskTitle('  “2.4.1\n后处理根因定位。” '), '2.4.1 后处理根因定位');
  assert.equal(parseTaskTitle('《#12 群名精简》'), '#12 群名精简');
  assert.equal(parseTaskTitle(' 「」 '), null);
  assert.equal(parseTaskTitle('grill with doc技能触发不佳'), 'grill with doc技能触发不佳');
  assert.equal(parseTaskTitle('一二三四五六七八九十甲乙丙丁戊己庚辛'), '一二三四五六七八九十甲乙丙丁戊己');
  const displayWidth = (text: string) => [...text].reduce((width, char) => width + (char === '😀' || char === '𠀀' ? 2 : 1), 0);
  const astralCjk = parseTaskTitle('𠀀'.repeat(32)), emoji = parseTaskTitle('😀'.repeat(20)), mixed = parseTaskTitle('A😀𠀀B'.repeat(10));
  assert.ok(astralCjk && displayWidth(astralCjk) <= taskTitleMaxWidth);
  assert.ok(emoji && displayWidth(emoji) <= taskTitleMaxWidth);
  assert.ok(mixed && displayWidth(mixed) <= taskTitleMaxWidth);
});

async function titleServer(t: TestContext, mode: string) {
  const root = await mkdtemp(join(tmpdir(), 'agent-title-codex-'));
  const recordPath = join(root, 'requests.jsonl');
  const server = new CodexAppServer({ command: [process.execPath, resolve('test/fixtures/task-title-codex.mjs'), mode, recordPath], approvalPolicy: 'on-request', sandbox: 'danger-full-access', requestTimeoutMs: 5000 });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  const records = async () => (await readFile(recordPath, 'utf8')).trim().split('\n').map(line => z.object({ pid: z.number(), method: z.string().optional(), params: z.unknown().optional() }).parse(JSON.parse(line)));
  return { root, server, records };
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('title summary runs in an isolated low-effort read-only ephemeral turn and releases it', async t => {
  const f = await titleServer(t, 'title');
  assert.equal(await f.server.summarizeTitle({ taskId: 'task-1', cwd: f.root, text: issueExample }), '2.4.1 后处理根因定位');
  const rows = await f.records();
  const start = rows.find(row => row.method === 'thread/start');
  assert.deepEqual(z.object({ config: z.object({ model_reasoning_effort: z.string() }) }).parse(start?.params).config, { model_reasoning_effort: 'low' });
  assert.match(JSON.stringify(rows.find(row => row.method === 'turn/start')?.params), new RegExp(issueExample));
  assert.equal(alive(rows[0]!.pid), false);
});

for (const mode of ['malformed', 'slow']) test(`title summary rejects when the model is ${mode} and releases its process`, async t => {
  const f = await titleServer(t, mode);
  const abort = new AbortController();
  const summary = f.server.summarizeTitle({ taskId: 'task-1', cwd: f.root, text: issueExample, signal: abort.signal });
  if (mode === 'slow') {
    while (!(await f.records().catch(() => [])).some(row => row.method === 'turn/start')) await delay(10);
    abort.abort();
  }
  await assert.rejects(summary);
  const rows = await f.records();
  assert.equal(alive(rows[0]!.pid), false);
});
