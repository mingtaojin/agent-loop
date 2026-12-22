import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifyFeishuMessage,
  isRecoverableRichFormatError,
  normalizeFeishuMarkdown,
  planFeishuDelivery,
} from '../src/adapters/feishu-message-format.js';
import { appendWorkerTurnEndedNotice } from '../src/control/outbox-dispatcher.js';

test('normalizeFeishuMarkdown tightens asymmetric bold spaces outside code while preserving code and math', () => {
  const input = [
    '**Issue #769 第一闸调查汇报（仅只读分析，尚未改动代码） **',
    '3. **真实缺失结果的界面提示（待下方拍板二选一） **',
    '左空格示例：** 核心结论** 与正常 **两个叠加根因**',
    '表达式保留：2 ** 3 ** 4 与行内代码 `**not bold **`',
    '```ts',
    'const sample = "**keep inside fence **";',
    '```',
  ].join('\n');

  const actual = normalizeFeishuMarkdown(input);
  assert.equal(actual, [
    '**Issue #769 第一闸调查汇报（仅只读分析，尚未改动代码）**',
    '3. **真实缺失结果的界面提示（待下方拍板二选一）**',
    '左空格示例：**核心结论** 与正常 **两个叠加根因**',
    '表达式保留：2 ** 3 ** 4 与行内代码 `**not bold **`',
    '```ts',
    'const sample = "**keep inside fence **";',
    '```',
  ].join('\n'));
});

test('hybrid strategy routes plain text, short markdown bubbles, and structured reports cleanly', () => {
  assert.equal(classifyFeishuMessage('处理中', 'plain'), 'text');
  assert.equal(classifyFeishuMessage('### 强制纯文本\n- **不渲染**', 'plain'), 'text');
  assert.equal(classifyFeishuMessage('已收到，稍后同步进展。'), 'text');
  assert.equal(classifyFeishuMessage('   '), 'text');

  assert.equal(classifyFeishuMessage('收到，我先排查 **Issue #769** 的 `multi-record` 超时问题。'), 'post_md');
  assert.equal(classifyFeishuMessage('目前有两个小问题：\n- 接口 30s 超时\n- 配置项缺失\n先看哪一个？'), 'post_md');

  assert.equal(classifyFeishuMessage('| 模块 | 结果 |\n| --- | --- |\n| 详情 | 超时 |'), 'card_v2');
  assert.equal(classifyFeishuMessage('### 1. 根因分析\n详情耗时过长。\n\n### 2. 修复方案\n复用缓存。'), 'card_v2');
});

test('structured investigation report builds a valid Card JSON 2.0 payload with extracted title and cleaned markdown', () => {
  const report = [
    '**Issue #769 第一闸调查汇报（仅只读分析，尚未改动代码） **',
    '',
    '已结合源码、远端最新基线、Issue 附件日志与复现截图完成定位。该问题由**两个叠加根因**共同导致：',
    '',
    '### 1. 根因分析',
    '1. **整页停留在单条记录的直接原因——多记录详情耗时 31.3 秒触发前端 30 秒超时断连**:',
    '- 每次循环重建空缓存并重复解析全部 64 项结果定义。',
    '2. **记录 1 已有结果文件却被静默丢弃的功能根因**:',
    '- 非锚点记录被降级为空成员壳并静默跳过。',
    '',
    '### 2. 最小修复方案',
    '1. **消除 31.3 秒重复解析与超时断连**:',
    '- 复用请求级快照与结果定义缓存。',
    '3. **真实缺失结果的界面提示（待下方拍板二选一） **',
  ].join('\n');

  const plan = planFeishuDelivery(report, 'auto');
  assert.equal(plan.kind, 'card_v2');
  assert.equal(plan.title, 'Issue #769 第一闸调查汇报（仅只读分析，尚未改动代码）');
  assert.equal(plan.template, 'blue');
  assert.equal(plan.segments.length, 1);

  const segment = plan.segments[0]!;
  assert.equal(segment.msgType, 'interactive');
  const card = JSON.parse(segment.content) as {
    schema: string;
    config: { width_mode: string; enable_forward: boolean; summary: { content: string }; wide_screen_mode?: unknown };
    header: { title: { tag: string; content: string }; template: string };
    body: { elements: Array<{ tag: string; content: string }> };
  };

  assert.equal(card.schema, '2.0');
  assert.equal(card.config.width_mode, 'fill');
  assert.equal(card.config.enable_forward, true);
  assert.equal(card.config.wide_screen_mode, undefined);
  assert.equal(card.config.summary.content, 'Issue #769 第一闸调查汇报（仅只读分析，尚未改动代码）');
  assert.equal(card.header.title.tag, 'plain_text');
  assert.equal(card.header.title.content, 'Issue #769 第一闸调查汇报（仅只读分析，尚未改动代码）');
  assert.equal(card.header.template, 'blue');
  assert.equal(card.body.elements.length, 1);
  assert.equal(card.body.elements[0]?.tag, 'markdown');
  assert.ok(!card.body.elements[0]?.content.startsWith('**Issue #769'), 'extracted title must not be duplicated in card body');
  assert.ok(card.body.elements[0]?.content.includes('3. **真实缺失结果的界面提示（待下方拍板二选一）**'));
});

test('inline multiple bold spans on line 1 are not misclassified as a standalone card title', () => {
  const report = [
    '**方案 A**：复用缓存；**方案 B**：延长时间',
    '',
    '### 1. 对比',
    '- 方案 A 根治耗时',
    '### 2. 建议',
    '- 推荐同时落地',
  ].join('\n');

  const plan = planFeishuDelivery(report, 'auto');
  assert.equal(plan.kind, 'card_v2');
  assert.notEqual(plan.title, '方案 A**：复用缓存；**方案 B');
  const card = JSON.parse(plan.segments[0]!.content) as { body: { elements: Array<{ content: string }> } };
  assert.ok(card.body.elements[0]!.content.includes('**方案 A**：复用缓存；**方案 B**：延长时间'));
});

test('Card JSON 2.0 splits more than 4 GFM tables into separate markdown elements keeping table headings attached', () => {
  const sections = Array.from({ length: 6 }, (_, index) => [
    `### 表格 ${index + 1}`,
    '| 项目 | 值 |',
    '| --- | --- |',
    `| 项 ${index + 1} | ${index + 1} |`,
  ].join('\n'));
  const report = `# 汇总报表\n\n${sections.join('\n\n')}`;

  const plan = planFeishuDelivery(report, 'auto');
  assert.equal(plan.kind, 'card_v2');
  assert.equal(plan.segments.length, 1);
  const card = JSON.parse(plan.segments[0]!.content) as {
    body: { elements: Array<{ tag: string; content: string }> };
  };
  assert.equal(card.body.elements.length, 2);
  assert.ok(card.body.elements[0]!.content.includes('### 表格 4'));
  assert.ok(!card.body.elements[0]!.content.includes('### 表格 5'));
  assert.ok(card.body.elements[1]!.content.startsWith('### 表格 5'));
  assert.ok(card.body.elements[1]!.content.includes('### 表格 6'));
});

test('oversized markdown payloads split within byte budget and keep fenced code blocks balanced', () => {
  const codeLines = Array.from({ length: 40 }, (_, i) => `console.log("line-${i}-${'x'.repeat(30)}");`);
  const report = [
    '# 超长日志分析报告',
    '',
    '### 关键代码片段',
    '```ts',
    ...codeLines,
    '```',
    '',
    '### 总结',
    '- 已定位完成。',
  ].join('\n');

  const maxRichContentBytes = 1200;
  const plan = planFeishuDelivery(report, 'auto', { maxRichContentBytes });
  assert.equal(plan.kind, 'card_v2');
  assert.ok(plan.segments.length >= 2);

  for (let i = 0; i < plan.segments.length; i++) {
    const segment = plan.segments[i]!;
    assert.ok(Buffer.byteLength(segment.content, 'utf8') <= maxRichContentBytes);
    const card = JSON.parse(segment.content) as {
      header: { title: { content: string } };
      body: { elements: Array<{ content: string }> };
    };
    assert.ok(card.header.title.content.endsWith(`(${i + 1}/${plan.segments.length})`));
    const body = card.body.elements.map(el => el.content).join('\n');
    const fenceCount = body.split('\n').filter(line => /^\s*```/.test(line)).length;
    assert.equal(fenceCount % 2, 0, `segment ${i} must have balanced code fences`);
  }
});

test('short markdown uses Feishu post md payload without redundant title wrapper', () => {
  const plan = planFeishuDelivery('请检查 **配置文件** 中的 `timeoutMs` 参数。', 'auto');
  assert.equal(plan.kind, 'post_md');
  assert.equal(plan.segments.length, 1);
  assert.equal(plan.segments[0]?.msgType, 'post');
  const parsed = JSON.parse(plan.segments[0]!.content) as {
    zh_cn: { title?: string; content: Array<Array<{ tag: string; text: string }>> };
  };
  assert.equal(parsed.zh_cn.title, undefined);
  assert.deepEqual(parsed.zh_cn.content, [[{ tag: 'md', text: '请检查 **配置文件** 中的 `timeoutMs` 参数。' }]]);
});

test('recoverable Feishu rich format error codes are classified accurately', () => {
  assert.equal(isRecoverableRichFormatError(230001), true);
  assert.equal(isRecoverableRichFormatError(230025), true);
  assert.equal(isRecoverableRichFormatError(230099), true);
  assert.equal(isRecoverableRichFormatError(200550), true);
  assert.equal(isRecoverableRichFormatError(232009), false);
  assert.equal(isRecoverableRichFormatError(99991400), false);
});

test('merged worker turn-ended suffix renders cleanly across short plain text, short markdown, and card_v2 reports without disrupting titles or tables', () => {
  // 1) Short plain text upgrades cleanly to lightweight post_md bubble (not heavy card_v2).
  const plainPlan = planFeishuDelivery(appendWorkerTurnEndedNotice('已检查 PR #1398 并推进合入。'), 'auto');
  assert.equal(plainPlan.kind, 'post_md');
  assert.equal(plainPlan.segments.length, 1);
  assert.ok(plainPlan.segments[0]!.fallbackText.endsWith('\n\n---\n本轮已结束'));

  // 2) Short markdown stays post_md bubble without card wrapper.
  const shortMdPlan = planFeishuDelivery(appendWorkerTurnEndedNotice('已核对 **PR #1398** 门禁，全部通过。'), 'auto');
  assert.equal(shortMdPlan.kind, 'post_md');
  assert.equal(shortMdPlan.segments.length, 1);

  // 3) Structured card_v2 report preserves extracted title, template color, table formatting, and trailing divider.
  const report = [
    '**PR #1398 合并验证完成**',
    '',
    '### 检查项',
    '| 检查项 | 状态 |',
    '| --- | --- |',
    '| CI 门禁 | 通过 |',
  ].join('\n');
  const cardPlan = planFeishuDelivery(appendWorkerTurnEndedNotice(report), 'auto');
  assert.equal(cardPlan.kind, 'card_v2');
  assert.equal(cardPlan.title, 'PR #1398 合并验证完成');
  assert.equal(cardPlan.template, 'green');
  assert.equal(cardPlan.segments.length, 1);
  const card = JSON.parse(cardPlan.segments[0]!.content) as { body: { elements: Array<{ content: string }> } };
  assert.ok(card.body.elements.at(-1)?.content.endsWith('| CI 门禁 | 通过 |\n\n---\n本轮已结束'));
});
