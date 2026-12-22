import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DECISION_CATEGORY_LABELS,
  DECISION_RISK_KIND_LABELS,
  DECISION_VERIFICATION_STATUS_LABELS,
  decisionStageLabel,
  deriveCognitiveForcing,
  extractLegacyAuditSignals,
  extractLegacyEscalation,
  firstPlainSentence,
  inferDecisionCategory,
  isRedundantText,
  normalizeDecisionContent,
  projectDecisionForDashboard,
  projectDecisionHeadline,
  stripMarkdownToPlainText,
  stripRecommendationSuffix,
} from '../src/decision-content.js';
import type { DecisionInterrupt } from '../src/domain.js';

function makeDecision(overrides: Partial<DecisionInterrupt> = {}): DecisionInterrupt {
  return {
    id: 'dec-1',
    projectId: 'proj-1',
    businessTaskId: 'bt-1' as DecisionInterrupt['businessTaskId'],
    coordinatorId: 'coord-1',
    kind: 'review',
    reviewStage: 'plan',
    title: 'Approve refactor plan',
    summary: 'Splits API handler from storage layer.',
    recommendation: 'Approve split. Keeps rollback simple.',
    escalationReason: null,
    brief: null,
    options: [
      { id: 'opt-a', title: 'Approve split', description: 'Recommended' },
      { id: 'opt-b', title: 'Keep monolith' },
    ],
    artifacts: ['artifacts/plan.md'],
    requestId: 'req-1',
    version: 1,
    status: 'open',
    supersededById: null,
    resolutionAction: null,
    resolutionOption: null,
    resolutionNote: null,
    resolvedChannel: null,
    resolvedActor: null,
    resolvedRef: null,
    resolvedAt: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

test('stripMarkdownToPlainText strips rich markdown syntax, redacts secrets, and preserves identifiers', () => {
  const input = [
    '# Heading **Title**',
    '> Quoted _note_ with ~~old~~ and ***both***',
    '- [x] Check `decision_interrupts` and `brief_json`',
    '1. Open [report (v2)](https://example.com/a_(b)) and ![diagram](img.png)',
    '---',
    '<font color="red">Warning</font>: Bearer ghp_123456789012345678901234567890',
    '```ts',
    'const value = 42;',
    '```',
    'Escaped \\*literal\\* and snake_case_identifier',
  ].join('\n');

  const result = stripMarkdownToPlainText(input);
  assert.equal(
    result,
    'Heading Title Quoted note with old and both Check decision_interrupts and brief_json Open report (v2) and diagram Warning: Bearer [REDACTED_GITHUB_TOKEN] const value = 42; Escaped *literal* and snake_case_identifier',
  );
  assert.equal(result.includes('\n'), false);
  assert.equal(result.includes('**'), false);
  assert.equal(result.includes('<font'), false);
  assert.equal(result.includes('```'), false);
  assert.equal(result.includes('ghp_1234567890'), false);
});

test('firstPlainSentence handles Chinese/English sentence boundaries without splitting decimals, versions, or truncating', () => {
  assert.equal(
    firstPlainSentence('Timeout dropped to 1154.8 ms on v2.5.1. Next section covers deployment.'),
    'Timeout dropped to 1154.8 ms on v2.5.1.',
  );
  assert.equal(
    firstPlainSentence('已完成接口拆分并保留 v2.5.1 兼容性！后续再推进前端切换。'),
    '已完成接口拆分并保留 v2.5.1 兼容性！',
  );
  assert.equal(firstPlainSentence('是否需要现在推送？需要人工确认。'), '是否需要现在推送？');
  assert.equal(firstPlainSentence('Wait?! Really? Yes.'), 'Wait?!');

  const longSingleSentence = 'This single plain sentence intentionally exceeds eighty characters by quite a margin to verify there is no arbitrary character truncation applied anywhere.';
  assert.equal(firstPlainSentence(longSingleSentence), longSingleSentence);
  assert.equal(firstPlainSentence('   \n\t  '), '');
});

test('extractLegacyEscalation extracts 【自动档升级原因】 prefix cleanly', () => {
  assert.deepEqual(
    extractLegacyEscalation('【自动档升级原因】涉及 UI 文案变更\n\n正文第一句。正文第二句。'),
    { escalationReason: '涉及 UI 文案变更', body: '正文第一句。正文第二句。' },
  );
  assert.deepEqual(
    extractLegacyEscalation('**【自动档升级原因】** 需要确认公共契约\n正文内容'),
    { escalationReason: '需要确认公共契约', body: '正文内容' },
  );
  assert.deepEqual(
    extractLegacyEscalation('【自动档升级原因】仅原因无正文'),
    { escalationReason: '仅原因无正文', body: '' },
  );
  assert.deepEqual(
    extractLegacyEscalation('Plain summary without escalation prefix.'),
    { escalationReason: null, body: 'Plain summary without escalation prefix.' },
  );
});

test('decisionStageLabel covers all decision kinds and review stages', () => {
  assert.equal(decisionStageLabel({ kind: 'question', reviewStage: null }), '业务追问');
  assert.equal(decisionStageLabel({ kind: 'question', reviewStage: 'merge' }), '业务追问');
  assert.equal(decisionStageLabel({ kind: 'review', reviewStage: 'plan' }), '方案拍板');
  assert.equal(decisionStageLabel({ kind: 'review', reviewStage: 'merge' }), '合并把关');
  assert.equal(decisionStageLabel({ kind: 'review', reviewStage: 'scope' }), '范围变更');
  assert.equal(decisionStageLabel({ kind: 'review', reviewStage: 'other' }), '方案拍板');
  assert.equal(decisionStageLabel({ kind: 'review', reviewStage: null }), '方案拍板');
});

test('normalizeDecisionContent and projectDecisionForDashboard project structured brief without legacySummary', () => {
  const decision = makeDecision({
    kind: 'review',
    reviewStage: 'merge',
    title: '**Merge** PR #42',
    summary: 'Legacy fallback ignored by headline',
    recommendation: 'Merge **now**. Keeps main green.',
    escalationReason: '**Breaking** API change with token ghp_secret12345678901234567890',
    brief: {
      headline: 'All 18 checks pass on `main` v2.5.1. Ready to merge.',
      facts: [
        { label: 'Branch', value: 'feat/cope-phase1', mono: true, tone: 'info' },
        { label: 'Owner', value: 'coordinator' },
      ],
      changes: [
        { label: 'Storage', text: 'Migrate v6 -> v7' },
      ],
      verification: [
        { label: 'Unit tests', status: 'pass', detail: '42/42 passed in 1154.8 ms' },
        { label: 'Lint', status: 'warn', detail: '1 pre-existing warning' },
        { label: 'Manual QA', status: 'pending' },
      ],
      risks: [
        { kind: 'side_effect', text: 'Bumps SQLite schema to v7', severity: 'high' },
        { kind: 'open_question', text: 'Confirm release timing' },
      ],
      recommendedOptionId: 'opt-a',
    },
  });

  const normalized = normalizeDecisionContent(decision);
  assert.equal(normalized.isLegacy, false);
  assert.equal(normalized.legacyBody, null);
  assert.equal(normalized.title, 'Merge PR #42');
  assert.equal(normalized.stageLabel, '合并把关');
  assert.equal(normalized.headline, 'All 18 checks pass on main v2.5.1. Ready to merge.');
  assert.equal(normalized.escalationReason, 'Breaking API change with token [REDACTED_GITHUB_TOKEN]');
  assert.equal(normalized.shortRecommendation, 'Merge now.');
  assert.equal(normalized.recommendedOptionId, 'opt-a');
  assert.equal(projectDecisionHeadline(decision), normalized.headline);

  const presentation = projectDecisionForDashboard(decision);
  assert.equal(presentation.stageLabel, '合并把关');
  assert.equal(presentation.statusTone, 'warn');
  assert.equal(presentation.category, 'merge_gate');
  assert.equal(presentation.categoryLabel, DECISION_CATEGORY_LABELS.merge_gate);
  assert.equal(presentation.cognitiveForcing.active, false);
  assert.deepEqual(presentation.list, {
    lead: 'All 18 checks pass on main v2.5.1. Ready to merge.',
    recommendation: 'Merge now.',
    hasEscalation: true,
    hasSideEffects: true,
    riskCount: 2,
    hasHighRisk: true,
    auditSummaryBadges: [
      '升级说明',
      '外部副作用 1',
      '风险/待澄清 1',
      '验证项 3',
      '上下文事实 2',
      '改动点 1',
    ],
  });
  assert.equal(presentation.detail.sbar.legacySummary, null);
  assert.equal(presentation.detail.auditDrawer.hasContent, true);
  assert.equal(presentation.detail.recommendationDisclosure.collapsedByDefault, false);
  assert.equal(presentation.detail.recommendationDisclosure.recommendedOptionId, 'opt-a');
  assert.equal('escalationReason' in presentation.detail, false);
  assert.equal('risks' in presentation.detail, false);
  assert.equal('facts' in presentation.detail, false);
  assert.equal('changes' in presentation.detail, false);
  assert.equal('verification' in presentation.detail, false);
  assert.equal('recommendation' in presentation.detail, false);
  assert.equal('recommendedOptionId' in presentation.detail, false);
  assert.equal('legacySummary' in presentation.detail, false);
  assert.deepEqual(presentation.detail.auditDrawer.technicalFacts, [
    { label: 'Branch', value: 'feat/cope-phase1', mono: true, tone: 'info' },
    { label: 'Owner', value: 'coordinator', mono: false, tone: 'neutral' },
  ]);
  assert.deepEqual(presentation.detail.auditDrawer.changes, [
    { label: 'Storage', text: 'Migrate v6 -> v7' },
  ]);
  assert.deepEqual(presentation.detail.auditDrawer.verification, [
    {
      label: 'Unit tests',
      status: 'pass',
      statusLabel: DECISION_VERIFICATION_STATUS_LABELS.pass,
      detail: '42/42 passed in 1154.8 ms',
    },
    {
      label: 'Lint',
      status: 'warn',
      statusLabel: DECISION_VERIFICATION_STATUS_LABELS.warn,
      detail: '1 pre-existing warning',
    },
    {
      label: 'Manual QA',
      status: 'pending',
      statusLabel: DECISION_VERIFICATION_STATUS_LABELS.pending,
      detail: null,
    },
  ]);
  assert.deepEqual(presentation.detail.auditDrawer.sideEffects, [
    {
      label: DECISION_RISK_KIND_LABELS.side_effect,
      text: 'Bumps SQLite schema to v7',
      severity: 'high',
    },
  ]);
  assert.deepEqual(presentation.detail.auditDrawer.operationalRisks, [
    {
      kind: 'open_question',
      label: DECISION_RISK_KIND_LABELS.open_question,
      text: 'Confirm release timing',
      severity: null,
    },
  ]);

  // Verify statusTone mapping across resolved / cancelled / superseded states.
  assert.equal(projectDecisionForDashboard(makeDecision({ status: 'resolved', resolutionAction: 'approve' })).statusTone, 'ok');
  assert.equal(projectDecisionForDashboard(makeDecision({ status: 'resolved', resolutionAction: 'approve_with_edits' })).statusTone, 'ok');
  assert.equal(projectDecisionForDashboard(makeDecision({ status: 'resolved', resolutionAction: 'answer' })).statusTone, 'ok');
  assert.equal(projectDecisionForDashboard(makeDecision({ status: 'resolved', resolutionAction: 'reject' })).statusTone, 'muted');
  assert.equal(projectDecisionForDashboard(makeDecision({ status: 'cancelled' })).statusTone, 'muted');
  assert.equal(projectDecisionForDashboard(makeDecision({ status: 'superseded' })).statusTone, 'muted');
});

test('legacy plain-text decisions extract escalation prefix, strip markdown, and deduplicate one-liner legacySummary', () => {
  const singleSentenceLegacy = makeDecision({
    brief: null,
    escalationReason: null,
    summary: '【自动档升级原因】涉及产品边界\n\n**All** checks passed on `v2.5.1`.',
  });
  const singlePresentation = projectDecisionForDashboard(singleSentenceLegacy);
  assert.equal(singlePresentation.list.hasEscalation, true);
  assert.equal(singlePresentation.list.lead, 'All checks passed on v2.5.1.');
  assert.equal(singlePresentation.detail.auditDrawer.escalationReason, '涉及产品边界');
  assert.equal(singlePresentation.detail.sbar.legacySummary, null);

  const multiSentenceLegacy = makeDecision({
    brief: null,
    escalationReason: null,
    summary: 'First sentence finishes here. Second sentence adds context with [docs](https://example.com).',
  });
  const multiNormalized = normalizeDecisionContent(multiSentenceLegacy);
  assert.equal(multiNormalized.isLegacy, true);
  assert.equal(multiNormalized.headline, 'First sentence finishes here.');

  const multiPresentation = projectDecisionForDashboard(multiSentenceLegacy);
  assert.equal(multiPresentation.list.hasEscalation, false);
  assert.equal(
    multiPresentation.detail.sbar.legacySummary,
    'First sentence finishes here. Second sentence adds context with [docs](https://example.com).',
  );
});

test('structured SBAR brief projects Endsley L1/L2/L3, normalizes timestamps, and isolates Layer 2 audit drawer', () => {
  const decision = makeDecision({
    kind: 'question',
    reviewStage: null,
    title: '固定框线高级规则判定语义确认',
    summary: 'Ignored legacy summary',
    escalationReason: '需要产品负责人拍板统一口径',
    recommendation: '建议优先交由产品负责人裁决。',
    brief: {
      category: 'product_rule_conflict',
      situation: {
        observedPhenomenon: '在固定框线模式下，当仅超限点数超标而偏差总和未超标时，当前判定为 PASS 而待定工单期望判 FAIL。',
        scenarioCues: ['固定框线模式', '仅点数超限，偏差总和未超限'],
        businessContext: '影响同一场景下的 PASS/FAIL 结果与客户序列兼容性。',
      },
      contrastiveRootCause: {
        scenario: '同一测试序列：超限点数=5（超限），偏差总和=0.2（未超限）',
        currentBehavior: '要求超限点数与偏差总和同时超限才判 FAIL（AND）。',
        expectedBehavior: '待定工单口径主张任一项超限即判 FAIL（OR）。',
        divergence: '多条件组合逻辑是 AND 还是 OR 存在规格分歧。',
      },
      ibis: {
        issue: '固定框线多指标组合应维持 AND 还是改为 OR',
        positions: [
          {
            id: 'pos-and',
            label: '维持 AND 语义',
            stance: '保持全链路及序列用例既有口径一致',
            supportingEvidence: ['既有回归用例全部通过', '与浮窗拦截口径一致'],
            opposingEvidence: ['与工单引用测试主张不一致'],
          },
          {
            id: 'pos-or',
            label: '切换为 OR 短路',
            stance: '任一高级规则超限即判 FAIL',
            supportingEvidence: ['手工用例断言'],
            opposingEvidence: ['与现行序列用例直接互斥'],
          },
        ],
        unverifiedBoundaries: ['历史导出序列文件的向后兼容语义'],
        evidenceSnapshotAt: '2026-12-18T03:44:00Z',
      },
      audit: {
        escalationTier: '第 3 级核心产品规则冲突',
        codeSymbols: ['RangeLineJudgmentCriterion'],
        commitHashes: ['96befb35e'],
        testNames: ['S330016', 'LimitAndCurveNaNJudgmentRegressionTest'],
        sideEffects: ['切换口径将改变现有产线判定通过率'],
      },
      facts: [{ label: 'Issue', value: 'crysound/OpenTest#1097', mono: true }],
      verification: [{ label: '既有回归', status: 'pass', detail: '14/14 passed' }],
      risks: [{ kind: 'open_question', text: '需确认是否保留历史兼容开关', severity: 'medium' }],
      recommendedOptionId: 'opt-and',
    },
    options: [
      {
        id: 'opt-and',
        title: '维持现行 AND 语义（推荐）',
        description: '维持现行 AND 语义',
        businessConsequence: '不破坏现有产线序列判定口径',
        engineeringConsequence: '零源码改动，补充说明后由产品确认关闭工单',
      },
      {
        id: 'opt-or',
        title: '切换为 OR 短路并重写基线',
        businessConsequence: '固定框线判定收紧，历史模板需重审',
        engineeringConsequence: '修改判定核心实现并更新多处回归单测',
      },
    ],
  });

  const presentation = projectDecisionForDashboard(decision);
  assert.equal(presentation.category, 'product_rule_conflict');
  assert.equal(presentation.categoryLabel, '产品规则冲突');
  assert.equal(presentation.cognitiveForcing.active, true);
  assert.equal(presentation.cognitiveForcing.suppressDefaultSelection, true);
  assert.equal(presentation.cognitiveForcing.suppressListQuickReply, true);
  assert.equal(presentation.cognitiveForcing.collapseRecommendation, true);
  assert.ok(presentation.cognitiveForcing.reason);

  // List hides quick recommendation under Cognitive Forcing and surfaces clean phenomenon lead.
  assert.equal(presentation.list.recommendation, '');
  assert.match(presentation.list.lead, /固定框线模式下/);

  // Detail SBAR fields & timestamp normalization.
  assert.equal(presentation.detail.sbar.isStructured, true);
  assert.deepEqual(presentation.detail.sbar.situation.scenarioCues, ['固定框线模式', '仅点数超限，偏差总和未超限']);
  assert.equal(presentation.detail.sbar.contrastiveRootCause?.divergence, '多条件组合逻辑是 AND 还是 OR 存在规格分歧。');
  assert.equal(presentation.detail.sbar.ibis?.positions.length, 2);
  assert.deepEqual(presentation.detail.sbar.ibis?.unverifiedBoundaries, ['历史导出序列文件的向后兼容语义']);
  assert.equal(presentation.detail.sbar.ibis?.evidenceSnapshotAt, Date.parse('2026-12-18T03:44:00Z'));
  assert.equal(presentation.detail.sbar.ibis?.evidenceSnapshotLabel, '2026-12-18 03:44 UTC');

  // Options strip （推荐）, suppress redundant description, and expose L3 consequences.
  assert.equal(presentation.detail.options[0]?.title, '维持现行 AND 语义');
  assert.equal(presentation.detail.options[0]?.neutralTitle, '维持现行 AND 语义');
  assert.equal(presentation.detail.options[0]?.description, null);
  assert.equal(presentation.detail.options[0]?.businessConsequence, '不破坏现有产线序列判定口径');
  assert.equal(presentation.detail.options[1]?.engineeringConsequence, '修改判定核心实现并更新多处回归单测');

  // Recommendation collapsed by default & uses neutral option title.
  assert.equal(presentation.detail.recommendationDisclosure.collapsedByDefault, true);
  assert.equal(presentation.detail.recommendationDisclosure.recommendedOptionId, 'opt-and');
  assert.equal(presentation.detail.recommendationDisclosure.recommendedOptionTitle, '维持现行 AND 语义');
  assert.equal(presentation.detail.recommendationDisclosure.text, '建议优先交由产品负责人裁决。');

  // Layer 2 audit drawer holds all technical/audit signals.
  assert.equal(presentation.detail.auditDrawer.hasContent, true);
  assert.equal(presentation.detail.auditDrawer.escalationTier, '第 3 级核心产品规则冲突');
  assert.deepEqual(presentation.detail.auditDrawer.codeSymbols, ['RangeLineJudgmentCriterion']);
  assert.deepEqual(presentation.detail.auditDrawer.commitHashes, ['96befb35e']);
  assert.deepEqual(presentation.detail.auditDrawer.testNames, ['S330016', 'LimitAndCurveNaNJudgmentRegressionTest']);
  assert.equal(presentation.detail.auditDrawer.sideEffects.length, 1);
  assert.equal(presentation.detail.auditDrawer.operationalRisks.length, 1);
  assert.equal(presentation.detail.auditDrawer.technicalFacts.length, 1);
  assert.equal(presentation.detail.auditDrawer.verification.length, 1);
  assert.ok(presentation.detail.auditDrawer.summaryBadges.length >= 4);
});

test('strict card-wide deduplication suppresses identical or near-duplicate title/headline/observedPhenomenon/recommendation/option', () => {
  const dupDecision = makeDecision({
    kind: 'review',
    reviewStage: 'plan',
    title: 'Approve retry backoff policy',
    recommendation: 'Approve retry backoff policy.',
    brief: {
      category: 'technical_plan',
      headline: 'Approve retry backoff policy',
      situation: {
        observedPhenomenon: 'Approve retry backoff policy!',
        scenarioCues: ['Approve retry backoff policy', '3 consecutive timeouts on Feishu'],
      },
      contrastiveRootCause: {
        scenario: 'Timeout',
        currentBehavior: 'Fails fast',
        expectedBehavior: 'Retries 3 times',
        divergence: 'Missing backoff retry loop',
      },
      ibis: {
        issue: 'Choose retry cap',
        positions: [{ label: 'Cap 3', stance: '3 tries', supportingEvidence: ['Soak clean'] }],
        unverifiedBoundaries: [],
        evidenceSnapshotAt: 1_700_000_000_000,
      },
      recommendedOptionId: 'opt-1',
    },
    options: [
      { id: 'opt-1', title: 'Approve retry backoff policy', description: 'Approve retry backoff policy' },
    ],
  });

  assert.equal(isRedundantText('Approve retry backoff policy!', 'Approve retry backoff policy'), true);
  const pres = projectDecisionForDashboard(dupDecision);
  // observedPhenomenon repeated title, so it is deduped and list.lead falls back to non-duplicate divergence!
  assert.equal(pres.detail.sbar.situation.observedPhenomenon, '');
  assert.deepEqual(pres.detail.sbar.situation.scenarioCues, ['3 consecutive timeouts on Feishu']);
  assert.equal(pres.detail.headline, '');
  assert.equal(pres.list.lead, 'Missing backoff retry loop');
  assert.equal(pres.list.recommendation, '');
  assert.equal(pres.detail.recommendationDisclosure.text, '');
  assert.equal(pres.detail.options[0]?.description, null);
});

test('legacy persisted #1097-like SQLite row triggers Cognitive Forcing and extracts audit clues into Layer 2', () => {
  const legacyConflict = makeDecision({
    kind: 'question',
    reviewStage: null,
    title: '#1097 固定框线超限点数与偏差总和判定规则冲突（AND vs OR）拍板',
    summary: '#1097 固定框线高级规则判定命中第 3 级核心产品规则冲突（AND vs OR），需拍板是否转派黄凯定口径',
    escalationReason: '命中产品/业务规则边界第 3 级：现行全链路 AND 语义、LimitAndCurveNaNJudgmentRegressionTest 及 S330016 与 B040317 OR 主张正面冲突',
    recommendation: '推荐将 #1097 转派给黄凯先定统一产品契约。',
    brief: {
      headline: '#1097 固定框线高级规则判定命中第 3 级核心产品规则冲突（AND vs OR），需拍板是否转派黄凯定口径',
      facts: [
        { label: '现行实现与单测', value: 'RangeLineJudgmentCriterion、提交 96befb35e、javaLogPath 与 setAutoTedsScan 均保持既有校验', tone: 'warn' },
      ],
      risks: [
        { kind: 'side_effect', text: '未经确认改码会破坏 OpenTest-AutoTest 基线', severity: 'high' },
      ],
      recommendedOptionId: 'opt-assign',
    },
    options: [
      { id: 'opt-assign', title: '转派黄凯定统一口径（推荐）' },
      { id: 'opt-or', title: '直接按 B040317 改 OR' },
    ],
  });

  assert.equal(inferDecisionCategory(legacyConflict), 'product_rule_conflict');
  assert.equal(deriveCognitiveForcing('product_rule_conflict').active, true);
  assert.equal(stripRecommendationSuffix('转派黄凯定统一口径（推荐）'), '转派黄凯定统一口径');

  const signals = extractLegacyAuditSignals(legacyConflict, legacyConflict.escalationReason);
  assert.equal(signals.escalationTier, '第 3 级核心产品规则冲突');
  assert.ok(signals.codeSymbols.includes('RangeLineJudgmentCriterion'));
  assert.ok(signals.codeSymbols.includes('javaLogPath'));
  assert.ok(signals.codeSymbols.includes('setAutoTedsScan'));
  assert.ok(signals.commitHashes.includes('96befb35e'));
  assert.ok(signals.testNames.includes('S330016'));
  assert.ok(signals.testNames.includes('B040317'));
  assert.ok(signals.testNames.includes('LimitAndCurveNaNJudgmentRegressionTest'));
  // Product names must not leak as testNames/codeSymbols.
  assert.equal(signals.testNames.includes('OpenTest'), false);
  assert.equal(signals.testNames.includes('AutoTest'), false);

  const pres = projectDecisionForDashboard(legacyConflict);
  assert.equal(pres.category, 'product_rule_conflict');
  assert.equal(pres.cognitiveForcing.active, true);
  assert.equal(pres.list.recommendation, '');
  assert.equal(pres.detail.recommendationDisclosure.collapsedByDefault, true);
  assert.equal(pres.detail.recommendationDisclosure.recommendedOptionTitle, '转派黄凯定统一口径');
  assert.equal(pres.detail.options[0]?.title, '转派黄凯定统一口径');
  assert.doesNotMatch(pres.detail.sbar.situation.observedPhenomenon, /命中第\s*3\s*级/);
  assert.equal(pres.detail.auditDrawer.escalationTier, '第 3 级核心产品规则冲突');
  assert.ok(pres.detail.auditDrawer.codeSymbols.includes('RangeLineJudgmentCriterion'));
  assert.ok(pres.detail.auditDrawer.commitHashes.includes('96befb35e'));
  assert.ok(pres.detail.auditDrawer.testNames.includes('S330016'));
});

test('precision refinements: Chinese bigram deduplication, strict commit-hash/handle filtering, and non-empty Section S fallback', () => {
  assert.equal(
    isRedundantText(
      '#1097 固定框线超限点数与偏差总和判定规则冲突（AND vs OR）拍板',
      '#1097 固定框线超限点数与偏差总和判定规则冲突（AND vs OR）最终确认',
    ),
    true,
  );
  assert.equal(
    isRedundantText(
      '在固定框线模式下仅超限点数超标时当前判定为 PASS',
      '切换为 OR 短路后会收紧历史序列模板的通过标准',
    ),
    false,
  );

  const noisyLegacy = makeDecision({
    title: 'AgentLoop 与 Feishu 通知规则确认',
    summary: '转派黄凯（KyleHuangFromHZ）与 @AliceDev 处理；beheaded 与 decafed 于 2026 年提及，提交 96befb35e 修复 现行实现（RangeLineJudgmentCriterion）。',
    escalationReason: null,
  });
  const signals = extractLegacyAuditSignals(noisyLegacy, null);
  assert.equal(signals.codeSymbols.includes('AgentLoop'), false);
  assert.equal(signals.codeSymbols.includes('Feishu'), false);
  assert.equal(signals.codeSymbols.includes('KyleHuangFromHZ'), false);
  assert.equal(signals.codeSymbols.includes('AliceDev'), false);
  assert.equal(signals.codeSymbols.includes('RangeLineJudgmentCriterion'), true);
  assert.deepEqual(signals.commitHashes, ['96befb35e']);

  const emptySGuardDecision = makeDecision({
    title: '固定框线高级规则判定规则确认',
    brief: {
      category: 'technical_plan',
      situation: {
        observedPhenomenon: '固定框线高级规则判定规则最终确认',
        scenarioCues: [],
      },
      contrastiveRootCause: {
        scenario: 'S',
        currentBehavior: 'C',
        expectedBehavior: 'E',
        divergence: 'D',
      },
      ibis: {
        issue: 'I',
        positions: [{ label: 'P1', stance: 'S1', supportingEvidence: ['E1'] }],
        unverifiedBoundaries: [],
        evidenceSnapshotAt: 1_700_000_000_000,
      },
    },
  });
  const preservedS = projectDecisionForDashboard(emptySGuardDecision);
  assert.equal(preservedS.detail.sbar.situation.observedPhenomenon, '固定框线高级规则判定规则最终确认');

  const withCueDecision = makeDecision({
    ...emptySGuardDecision,
    brief: {
      ...emptySGuardDecision.brief!,
      situation: {
        observedPhenomenon: '固定框线高级规则判定规则最终确认',
        scenarioCues: ['固定框线模式与超限点数=5'],
      },
    },
  });
  const suppressedS = projectDecisionForDashboard(withCueDecision);
  assert.equal(suppressedS.detail.sbar.situation.observedPhenomenon, '');
  assert.deepEqual(suppressedS.detail.sbar.situation.scenarioCues, ['固定框线模式与超限点数=5']);
});
