import {
  type DecisionCategory,
  type DecisionChangeItem,
  type DecisionFact,
  type DecisionFactTone,
  type DecisionInterrupt,
  type DecisionOption,
  type DecisionRiskItem,
  type DecisionRiskKind,
  type DecisionRiskSeverity,
  type DecisionVerificationItem,
  type DecisionVerificationStatus,
} from './domain.js';
import { sanitizeSecretText } from './security.js';

export const DECISION_CATEGORY_LABELS: Record<DecisionCategory, string> = {
  product_rule_conflict: '产品规则冲突',
  scope_or_contract: '范围与契约',
  technical_plan: '技术方案',
  merge_gate: '合并把关',
  operational_blocker: '运行阻塞',
  general: '常规确认',
};

export const DECISION_RISK_KIND_LABELS: Record<DecisionRiskKind, string> = {
  side_effect: '外部副作用',
  risk: '待决风险',
  blocker: '阻塞项',
  open_question: '待澄清',
};

export const DECISION_VERIFICATION_STATUS_LABELS: Record<DecisionVerificationStatus, string> = {
  pass: '通过',
  fail: '失败',
  warn: '警告',
  skip: '跳过',
  pending: '待跑',
};

const LEGACY_ESCALATION_PREFIX_RE = /^\s*(?:\*\*)?【自动档升级原因】(?:\*\*)?\s*([^\r\n]+)(?:\r?\n\s*\r?\n|\r?\n|$)/;
const PRODUCT_RULE_CONFLICT_RE = /第\s*[23]\s*级|产品规则冲突|产品定义冲突|核心产品.*冲突|规则冲突|口径冲突|规格分歧|产品契约|冲突级别|AND\s*vs\s*OR/i;
const RECOMMENDATION_MARKER_RE = /\s*[（(\[【]\s*推荐\s*[）)\]】]/g;
const LEGACY_TIER_BOILERPLATE_RE = /(?:判定)?命中(?:产品[\/、]?(?:业务)?规则边界)?第\s*[123]\s*级(?:核心)?(?:产品规则冲突|产品定义冲突|规则冲突)?/g;
const URL_RE = /https?:\/\/\S+/gi;
const COMMIT_HASH_RE = /\b(?=[0-9a-f]{7,40}\b)(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g;
const TEST_ID_RE = /\b[A-Z]\d{5,6}\b/g;
const TEST_NAME_RE = /\b[A-Z][A-Za-z0-9_]{2,}Tests?\b/g;
const PASCAL_SYMBOL_RE = /\b[A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+\b/g;
const CAMEL_SYMBOL_RE = /\b[a-z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+\b/g;
const RULE_TIER_EXTRACT_RE = /第\s*[23]\s*级[^，。；：\n（(]*/g;
const HANDLE_SUFFIX_RE = /From[A-Z]{2,}$/;
const CHINESE_PAREN_HANDLE_RE = /[\u4e00-\u9fff]{2,6}\s*[（(]\s*([A-Za-z][A-Za-z0-9_-]*)\s*[）)]/g;
const CODE_IDENTIFIER_SUFFIX_RE = /(?:Tests?|Criterion|Manager|Service|Handler|Store|Repo|Client|Server|Controller|View|Model|Schema|Error|Utils?|Helper|Config|Parser|Builder|Factory|Adapter|Plugin|Component|Dialog|Modal|Card|Drawer|Panel|Page|Hook|Tools?|Reader|Writer|Runtime|Channel)$/i;
const NON_SYMBOL_PROPER_NOUNS = new Set([
  'OpenTest',
  'AutoTest',
  'GitHub',
  'CardKit',
  'WebSocket',
  'TypeScript',
  'JavaScript',
  'AgentLoop',
  'Feishu',
]);

export function decisionStageLabel(decision: Pick<DecisionInterrupt, 'kind' | 'reviewStage'>): string {
  if (decision.kind === 'question') return '业务追问';
  if (decision.reviewStage === 'merge') return '合并把关';
  if (decision.reviewStage === 'scope') return '范围变更';
  return '方案拍板';
}

function stripEmphasisAndEscapes(text: string): string {
  return text
    .replace(/(?<!\\)\*\*\*([^\s*](?:[^*\n]*?[^\s*])?)(?<!\\)\*\*\*/g, '$1')
    .replace(/(?<!\\)\*\*(?!\s)((?:(?!\*\*).)+?)(?<!\s)(?<!\\)\*\*/g, '$1')
    .replace(/(?<![A-Za-z0-9_\\])__(?!\s)((?:(?!__).)+?)(?<!\s)(?<!\\)__(?![A-Za-z0-9_])/g, '$1')
    .replace(/(?<!\\)~~(?!\s)((?:(?!~~).)+?)(?<!\s)(?<!\\)~~/g, '$1')
    .replace(/(?<!\\)\*([^\s*](?:[^*\n]*?[^\s*])?)(?<!\\)\*/g, '$1')
    .replace(/(?<![A-Za-z0-9_\\])_([^\s_](?:[^_\n]*?[^\s_])?)(?<!\\)_(?![A-Za-z0-9_])/g, '$1')
    .replace(/\\([\\`*_{}[\]()#+\-.!~|<>])/g, '$1');
}

function stripInlineCodeAndEmphasis(text: string): string {
  const parts: string[] = [];
  const codeSpanRe = /(?<!\\)(`+)([^`]+?)(?<!\\)\1/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = codeSpanRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(stripEmphasisAndEscapes(text.slice(lastIndex, match.index)));
    }
    parts.push(match[2]!);
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    parts.push(stripEmphasisAndEscapes(text.slice(lastIndex)));
  }
  return parts.join('');
}

export function stripMarkdownToPlainText(raw: string): string {
  let text = sanitizeSecretText(raw).replace(/\r\n?/g, '\n');
  text = text.replace(/^[ \t]*(?:`{3,}|~{3,})[^\n]*$/gm, '');
  text = text.replace(/^[ \t]*(?:-[ \t]*){3,}$|^[ \t]*(?:\*[ \t]*){3,}$|^[ \t]*(?:_[ \t]*){3,}$/gm, '');
  text = text.replace(/^[ \t]*(?:>[ \t]*)+/gm, '');
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, '').replace(/^[ \t]*#{1,6}[ \t]*$/gm, '');
  text = text.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, '');
  text = text.replace(/^[ \t]*\[(?: |x|X)\][ \t]+/gm, '');
  text = text.replace(/<\/?font\b[^>]*>/gi, '');
  text = text.replace(/(?<!\\)!\[([^\]]*)\]\((?:[^()\r\n]|\([^()\r\n]*\))*\)/g, '$1');
  text = text.replace(/(?<!\\)\[([^\]]+)\]\((?:[^()\r\n]|\([^()\r\n]*\))*\)/g, '$1');
  text = stripInlineCodeAndEmphasis(text);
  return text.replace(/\s+/g, ' ').trim();
}

export function extractLegacyEscalation(summary: string): { escalationReason: string | null; body: string } {
  const match = LEGACY_ESCALATION_PREFIX_RE.exec(summary);
  if (!match) {
    return { escalationReason: null, body: summary.trim() };
  }
  const reason = match[1]!.trim();
  const body = summary.slice(match[0].length).trim();
  return {
    escalationReason: reason.length > 0 ? reason : null,
    body,
  };
}

export function firstPlainSentence(raw: string): string {
  const plain = stripMarkdownToPlainText(raw);
  if (!plain) return '';
  const match = /^[\s\S]*?(?:[。！？]|[.!?](?=\s|$))/.exec(plain);
  return (match ? match[0] : plain).trim();
}

export function normalizeComparableText(text: string): string {
  return stripMarkdownToPlainText(text)
    .toLowerCase()
    .replace(/[\s,.;:!?'"`()（）[\]【】「」\-_—–·/\\，。；：！？、#]+/g, '');
}

function characterBigrams(text: string): Set<string> {
  const bigrams = new Set<string>();
  for (let i = 0; i < text.length - 1; i++) {
    bigrams.add(text.slice(i, i + 2));
  }
  return bigrams;
}

export function isRedundantText(candidate: string, reference: string): boolean {
  const normCandidate = normalizeComparableText(candidate);
  const normReference = normalizeComparableText(reference);
  if (!normCandidate || !normReference) return false;
  if (normCandidate === normReference) return true;
  if (normCandidate.length >= 8 && normReference.length >= 8) {
    const shorter = Math.min(normCandidate.length, normReference.length);
    const longer = Math.max(normCandidate.length, normReference.length);
    if (
      shorter / longer >= 0.75
      && (normCandidate.includes(normReference) || normReference.includes(normCandidate))
    ) {
      return true;
    }
  }
  if (normCandidate.length >= 12 && normReference.length >= 12) {
    const shorter = Math.min(normCandidate.length, normReference.length);
    const longer = Math.max(normCandidate.length, normReference.length);
    const bigramsA = characterBigrams(normCandidate);
    const bigramsB = characterBigrams(normReference);
    let intersection = 0;
    for (const gram of bigramsA) {
      if (bigramsB.has(gram)) intersection++;
    }
    const union = bigramsA.size + bigramsB.size - intersection;
    const minSize = Math.min(bigramsA.size, bigramsB.size);
    const jaccard = union > 0 ? intersection / union : 0;
    const overlap = minSize > 0 ? intersection / minSize : 0;
    if (jaccard >= 0.65 || (shorter / longer >= 0.6 && overlap >= 0.78)) {
      return true;
    }
  }
  return false;
}

export function stripRecommendationSuffix(title: string): string {
  return title
    .replace(RECOMMENDATION_MARKER_RE, '')
    .replace(/\s*[:：]\s*(?=[:：])/g, '：')
    .replace(/\s+/g, ' ')
    .trim();
}

export function inferDecisionCategory(decision: DecisionInterrupt): DecisionCategory {
  if (decision.brief?.category) return decision.brief.category;
  const searchCorpus = [
    decision.title,
    decision.brief?.headline ?? '',
    decision.summary,
    decision.escalationReason ?? '',
    ...(decision.brief?.facts ?? []).map(fact => `${fact.label} ${fact.value}`),
    ...(decision.brief?.risks ?? []).map(risk => risk.text),
  ]
    .map(part => stripMarkdownToPlainText(part))
    .join(' ');
  if (PRODUCT_RULE_CONFLICT_RE.test(searchCorpus)) {
    return 'product_rule_conflict';
  }
  if (decision.kind === 'review') {
    if (decision.reviewStage === 'merge') return 'merge_gate';
    if (decision.reviewStage === 'scope') return 'scope_or_contract';
    return 'technical_plan';
  }
  return 'general';
}

export interface DecisionCognitiveForcing {
  active: boolean;
  category: DecisionCategory;
  categoryLabel: string;
  suppressDefaultSelection: boolean;
  suppressListQuickReply: boolean;
  collapseRecommendation: boolean;
  reason: string | null;
}

export function deriveCognitiveForcing(category: DecisionCategory): DecisionCognitiveForcing {
  const active = category === 'product_rule_conflict';
  return {
    active,
    category,
    categoryLabel: DECISION_CATEGORY_LABELS[category],
    suppressDefaultSelection: active,
    suppressListQuickReply: active,
    collapseRecommendation: active,
    reason: active
      ? '涉及产品规则或口径分歧：已关闭默认勾选与一键推荐答复，请先中性对比现象、根因与双方案代价，再按需展开代理推荐意见。'
      : null,
  };
}

export interface LegacyAuditSignals {
  escalationTier: string | null;
  codeSymbols: string[];
  commitHashes: string[];
  testNames: string[];
}

function pushUnique(target: string[], seen: Set<string>, value: string): void {
  const clean = value.trim();
  if (!clean || seen.has(clean)) return;
  seen.add(clean);
  target.push(clean);
}

export function extractLegacyAuditSignals(
  decision: DecisionInterrupt,
  escalationReason: string | null,
): LegacyAuditSignals {
  const chunks = [
    decision.title,
    escalationReason ?? '',
    decision.summary,
    decision.brief?.headline ?? '',
    ...(decision.brief?.facts ?? []).map(fact => `${fact.label} ${fact.value}`),
    ...(decision.brief?.changes ?? []).map(change => change.text),
    ...(decision.brief?.risks ?? []).map(risk => risk.text),
  ]
    .map(part => stripMarkdownToPlainText(part).replace(URL_RE, ' '))
    .filter(part => part.length > 0);

  let escalationTier: string | null = null;
  const codeSymbols: string[] = [];
  const commitHashes: string[] = [];
  const testNames: string[] = [];
  const seenCode = new Set<string>();
  const seenHashes = new Set<string>();
  const seenTests = new Set<string>();

  for (const chunk of chunks) {
    const excludedHandles = new Set<string>();
    for (const match of chunk.matchAll(CHINESE_PAREN_HANDLE_RE)) {
      const candidate = match[1];
      if (candidate && !CODE_IDENTIFIER_SUFFIX_RE.test(candidate)) {
        excludedHandles.add(candidate);
      }
    }
    const isExcludedIdentifier = (token: string, matchIndex: number | undefined): boolean => {
      if (NON_SYMBOL_PROPER_NOUNS.has(token) || seenTests.has(token)) return true;
      if (HANDLE_SUFFIX_RE.test(token) || excludedHandles.has(token)) return true;
      if (matchIndex !== undefined && matchIndex > 0 && chunk[matchIndex - 1] === '@') return true;
      return false;
    };
    for (const match of chunk.matchAll(RULE_TIER_EXTRACT_RE)) {
      const tier = match[0].replace(/\s+/g, ' ').trim();
      if (tier && (!escalationTier || tier.length > escalationTier.length)) {
        escalationTier = tier;
      }
    }
    for (const match of chunk.matchAll(COMMIT_HASH_RE)) {
      pushUnique(commitHashes, seenHashes, match[0]);
    }
    for (const match of chunk.matchAll(TEST_ID_RE)) {
      pushUnique(testNames, seenTests, match[0]);
    }
    for (const match of chunk.matchAll(TEST_NAME_RE)) {
      if (!isExcludedIdentifier(match[0], match.index)) {
        pushUnique(testNames, seenTests, match[0]);
      }
    }
    for (const match of chunk.matchAll(PASCAL_SYMBOL_RE)) {
      const token = match[0];
      if (!isExcludedIdentifier(token, match.index)) {
        pushUnique(codeSymbols, seenCode, token);
      }
    }
    for (const match of chunk.matchAll(CAMEL_SYMBOL_RE)) {
      const token = match[0];
      if (!isExcludedIdentifier(token, match.index)) {
        pushUnique(codeSymbols, seenCode, token);
      }
    }
  }

  return {
    escalationTier,
    codeSymbols,
    commitHashes,
    testNames,
  };
}

function cleanLegacyPhenomenon(raw: string): string {
  const stripped = raw
    .replace(LEGACY_TIER_BOILERPLATE_RE, '')
    .replace(/^[\s，,；;：:]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped.length >= 6 ? stripped : raw;
}

function dedupePlainList(
  items: readonly string[],
  references: readonly string[],
): string[] {
  const out: string[] = [];
  for (const raw of items) {
    const clean = stripMarkdownToPlainText(raw);
    if (!clean) continue;
    if (references.some(ref => isRedundantText(clean, ref))) continue;
    if (out.some(existing => isRedundantText(clean, existing))) continue;
    out.push(clean);
  }
  return out;
}

function formatEvidenceSnapshotLabel(raw: number | string): {
  evidenceSnapshotAt: number | null;
  evidenceSnapshotLabel: string | null;
} {
  if (typeof raw === 'number') {
    const date = new Date(raw);
    return {
      evidenceSnapshotAt: Number.isFinite(raw) ? raw : null,
      evidenceSnapshotLabel: Number.isFinite(date.getTime())
        ? `${date.toISOString().replace('T', ' ').slice(0, 16)} UTC`
        : null,
    };
  }
  const clean = sanitizeSecretText(raw).trim();
  const parsed = Date.parse(clean);
  if (Number.isFinite(parsed)) {
    return {
      evidenceSnapshotAt: parsed,
      evidenceSnapshotLabel: `${new Date(parsed).toISOString().replace('T', ' ').slice(0, 16)} UTC`,
    };
  }
  return {
    evidenceSnapshotAt: null,
    evidenceSnapshotLabel: clean || null,
  };
}

export interface DecisionSbarSituation {
  observedPhenomenon: string;
  scenarioCues: string[];
  businessContext: string | null;
}

export interface DecisionSbarContrast {
  scenario: string;
  currentBehavior: string;
  expectedBehavior: string;
  divergence: string;
}

export interface DecisionSbarIbisPosition {
  id: string;
  label: string;
  stance: string;
  supportingEvidence: string[];
  opposingEvidence: string[];
}

export interface DecisionSbarIbis {
  issue: string;
  positions: DecisionSbarIbisPosition[];
  unverifiedBoundaries: string[];
  evidenceSnapshotAt: number | null;
  evidenceSnapshotLabel: string | null;
}

export interface DecisionSbarProjection {
  isStructured: boolean;
  situation: DecisionSbarSituation;
  contrastiveRootCause: DecisionSbarContrast | null;
  ibis: DecisionSbarIbis | null;
  legacySummary: string | null;
}

export interface DecisionOptionProjection {
  id: string;
  title: string;
  neutralTitle: string;
  description: string | null;
  businessConsequence: string | null;
  engineeringConsequence: string | null;
  isRecommended: boolean;
}

export interface DecisionRecommendationDisclosure {
  text: string;
  recommendedOptionId: string | null;
  recommendedOptionTitle: string | null;
  collapsedByDefault: boolean;
}

export interface DecisionAuditDrawer {
  escalationReason: string | null;
  escalationTier: string | null;
  codeSymbols: string[];
  commitHashes: string[];
  testNames: string[];
  sideEffects: Array<{ label: string; text: string; severity: DecisionRiskSeverity | null }>;
  operationalRisks: Array<{ kind: DecisionRiskKind; label: string; text: string; severity: DecisionRiskSeverity | null }>;
  technicalFacts: Array<{ label: string; value: string; mono: boolean; tone: DecisionFactTone }>;
  changes: Array<{ label: string; text: string }>;
  verification: Array<{ label: string; status: DecisionVerificationStatus; statusLabel: string; detail: string | null }>;
  summaryBadges: string[];
  hasContent: boolean;
}

export interface NormalizedDecisionContent {
  title: string;
  stageLabel: string;
  category: DecisionCategory;
  categoryLabel: string;
  cognitiveForcing: DecisionCognitiveForcing;
  headline: string;
  escalationReason: string | null;
  facts: readonly DecisionFact[];
  changes: readonly DecisionChangeItem[];
  verification: readonly DecisionVerificationItem[];
  risks: readonly DecisionRiskItem[];
  recommendation: string;
  shortRecommendation: string;
  recommendedOptionId: string | null;
  options: readonly DecisionOption[];
  artifacts: readonly string[];
  isLegacy: boolean;
  legacyBody: string | null;
  sbar: DecisionSbarProjection;
  audit: DecisionAuditDrawer;
}

function buildSbarAndAudit(
  decision: DecisionInterrupt,
  fields: {
    title: string;
    headline: string;
    escalationReason: string | null;
    facts: readonly DecisionFact[];
    changes: readonly DecisionChangeItem[];
    verification: readonly DecisionVerificationItem[];
    risks: readonly DecisionRiskItem[];
    isLegacy: boolean;
    legacyBody: string | null;
  },
): { sbar: DecisionSbarProjection; audit: DecisionAuditDrawer } {
  const brief = decision.brief;
  const isStructured = Boolean(brief?.situation || brief?.contrastiveRootCause || brief?.ibis);

  let observedPhenomenon: string;
  let scenarioCues: string[] = [];
  let businessContext: string | null = null;

  if (brief?.situation) {
    const rawObs = stripMarkdownToPlainText(brief.situation.observedPhenomenon);
    const obsDupTitle = isRedundantText(rawObs, fields.title);
    scenarioCues = dedupePlainList(
      brief.situation.scenarioCues ?? [],
      obsDupTitle ? [fields.title] : [fields.title, rawObs].filter(Boolean),
    );
    if (brief.situation.businessContext) {
      const rawCtx = stripMarkdownToPlainText(brief.situation.businessContext);
      const refs = [fields.title, obsDupTitle ? '' : rawObs, ...scenarioCues].filter(Boolean);
      businessContext = rawCtx && !refs.some(ref => isRedundantText(rawCtx, ref)) ? rawCtx : null;
    }
    observedPhenomenon = !obsDupTitle || (scenarioCues.length === 0 && !businessContext)
      ? rawObs
      : '';
  } else {
    const cleaned = cleanLegacyPhenomenon(fields.headline);
    observedPhenomenon = isRedundantText(cleaned, fields.title) ? '' : cleaned;
  }

  const contrastiveRootCause: DecisionSbarContrast | null = brief?.contrastiveRootCause
    ? {
        scenario: stripMarkdownToPlainText(brief.contrastiveRootCause.scenario),
        currentBehavior: stripMarkdownToPlainText(brief.contrastiveRootCause.currentBehavior),
        expectedBehavior: stripMarkdownToPlainText(brief.contrastiveRootCause.expectedBehavior),
        divergence: stripMarkdownToPlainText(brief.contrastiveRootCause.divergence),
      }
    : null;

  let ibis: DecisionSbarIbis | null = null;
  if (brief?.ibis) {
    const snapshot = formatEvidenceSnapshotLabel(brief.ibis.evidenceSnapshotAt);
    ibis = {
      issue: stripMarkdownToPlainText(brief.ibis.issue),
      positions: brief.ibis.positions.map((pos, index) => ({
        id: pos.id ?? `pos-${index + 1}`,
        label: stripMarkdownToPlainText(pos.label),
        stance: stripMarkdownToPlainText(pos.stance),
        supportingEvidence: dedupePlainList(pos.supportingEvidence, []),
        opposingEvidence: dedupePlainList(pos.opposingEvidence ?? [], []),
      })),
      unverifiedBoundaries: dedupePlainList(brief.ibis.unverifiedBoundaries, []),
      evidenceSnapshotAt: snapshot.evidenceSnapshotAt,
      evidenceSnapshotLabel: snapshot.evidenceSnapshotLabel,
    };
  }

  const legacySummary = fields.isLegacy
    && fields.legacyBody !== null
    && !isRedundantText(fields.legacyBody, fields.title)
    && !isRedundantText(fields.legacyBody, fields.headline)
    && (!observedPhenomenon || !isRedundantText(fields.legacyBody, observedPhenomenon))
    ? fields.legacyBody
    : null;

  const explicitAudit = brief?.audit;
  const legacySignals = explicitAudit
    ? null
    : extractLegacyAuditSignals(decision, fields.escalationReason);

  const escalationTier = explicitAudit
    ? (explicitAudit.escalationTier ? stripMarkdownToPlainText(explicitAudit.escalationTier) : null)
    : legacySignals!.escalationTier;
  const codeSymbols = explicitAudit
    ? dedupePlainList(explicitAudit.codeSymbols ?? [], [])
    : legacySignals!.codeSymbols;
  const commitHashes = explicitAudit
    ? dedupePlainList(explicitAudit.commitHashes ?? [], [])
    : legacySignals!.commitHashes;
  const testNames = explicitAudit
    ? dedupePlainList(explicitAudit.testNames ?? [], [])
    : legacySignals!.testNames;

  const sideEffects = fields.risks
    .filter(risk => risk.kind === 'side_effect')
    .map(risk => ({
      label: DECISION_RISK_KIND_LABELS.side_effect,
      text: risk.text,
      severity: risk.severity ?? null,
    }));

  for (const extraSideEffect of explicitAudit?.sideEffects ?? []) {
    const clean = stripMarkdownToPlainText(extraSideEffect);
    if (!clean) continue;
    if (sideEffects.some(item => isRedundantText(clean, item.text))) continue;
    sideEffects.push({
      label: DECISION_RISK_KIND_LABELS.side_effect,
      text: clean,
      severity: null,
    });
  }

  const operationalRisks = fields.risks
    .filter(risk => risk.kind !== 'side_effect')
    .map(risk => ({
      kind: risk.kind,
      label: DECISION_RISK_KIND_LABELS[risk.kind],
      text: risk.text,
      severity: risk.severity ?? null,
    }));

  const technicalFacts = fields.facts.map(fact => ({
    label: fact.label,
    value: fact.value,
    mono: fact.mono ?? false,
    tone: fact.tone ?? 'neutral',
  }));

  const changes = fields.changes.map(change => ({
    label: change.label,
    text: change.text,
  }));

  const verification = fields.verification.map(item => ({
    label: item.label,
    status: item.status,
    statusLabel: DECISION_VERIFICATION_STATUS_LABELS[item.status],
    detail: item.detail ?? null,
  }));

  const summaryBadges: string[] = [];
  if (fields.escalationReason || escalationTier) {
    summaryBadges.push('升级说明');
  }
  const clueCount = codeSymbols.length + commitHashes.length + testNames.length;
  if (clueCount > 0) {
    summaryBadges.push(`源码/测试线索 ${clueCount}`);
  }
  if (sideEffects.length > 0) {
    summaryBadges.push(`外部副作用 ${sideEffects.length}`);
  }
  if (operationalRisks.length > 0) {
    summaryBadges.push(`风险/待澄清 ${operationalRisks.length}`);
  }
  if (verification.length > 0) {
    summaryBadges.push(`验证项 ${verification.length}`);
  }
  if (technicalFacts.length > 0) {
    summaryBadges.push(`上下文事实 ${technicalFacts.length}`);
  }
  if (changes.length > 0) {
    summaryBadges.push(`改动点 ${changes.length}`);
  }

  const hasContent = fields.escalationReason !== null
    || escalationTier !== null
    || clueCount > 0
    || sideEffects.length > 0
    || operationalRisks.length > 0
    || technicalFacts.length > 0
    || changes.length > 0
    || verification.length > 0;

  return {
    sbar: {
      isStructured,
      situation: {
        observedPhenomenon,
        scenarioCues,
        businessContext,
      },
      contrastiveRootCause,
      ibis,
      legacySummary,
    },
    audit: {
      escalationReason: fields.escalationReason,
      escalationTier,
      codeSymbols,
      commitHashes,
      testNames,
      sideEffects,
      operationalRisks,
      technicalFacts,
      changes,
      verification,
      summaryBadges,
      hasContent,
    },
  };
}

export function normalizeDecisionContent(decision: DecisionInterrupt): NormalizedDecisionContent {
  const title = stripMarkdownToPlainText(decision.title);
  const stageLabel = decisionStageLabel(decision);
  const category = inferDecisionCategory(decision);
  const cognitiveForcing = deriveCognitiveForcing(category);
  const isLegacy = decision.brief === null;
  const legacy = isLegacy ? extractLegacyEscalation(decision.summary) : null;

  const rawEscalation = decision.escalationReason ?? legacy?.escalationReason ?? null;
  const strippedEscalation = rawEscalation !== null ? stripMarkdownToPlainText(rawEscalation) : '';
  const escalationReason = strippedEscalation.length > 0 ? strippedEscalation : null;

  const rawLegacyBody = isLegacy ? sanitizeSecretText(legacy!.body).trim() : '';
  const legacyBody = isLegacy && rawLegacyBody.length > 0 ? rawLegacyBody : null;

  const explicitHeadline = decision.brief?.headline
    ? stripMarkdownToPlainText(decision.brief.headline)
    : '';
  const explicitSituation = decision.brief?.situation?.observedPhenomenon
    ? stripMarkdownToPlainText(decision.brief.situation.observedPhenomenon)
    : '';
  const headline = decision.brief !== null
    ? (explicitHeadline || explicitSituation || title)
    : (firstPlainSentence(legacyBody ?? '') || title);

  const facts: DecisionFact[] = (decision.brief?.facts ?? []).map(fact => ({
    label: sanitizeSecretText(fact.label),
    value: sanitizeSecretText(fact.value),
    ...(fact.mono !== undefined ? { mono: fact.mono } : {}),
    ...(fact.tone !== undefined ? { tone: fact.tone } : {}),
  }));

  const changes: DecisionChangeItem[] = (decision.brief?.changes ?? []).map(change => ({
    label: sanitizeSecretText(change.label),
    text: sanitizeSecretText(change.text),
  }));

  const verification: DecisionVerificationItem[] = (decision.brief?.verification ?? []).map(item => ({
    label: sanitizeSecretText(item.label),
    status: item.status,
    ...(item.detail !== undefined ? { detail: sanitizeSecretText(item.detail) } : {}),
  }));

  const risks: DecisionRiskItem[] = (decision.brief?.risks ?? []).map(risk => ({
    kind: risk.kind,
    text: sanitizeSecretText(risk.text),
    ...(risk.severity !== undefined ? { severity: risk.severity } : {}),
  }));

  const recommendation = sanitizeSecretText(decision.recommendation).trim();
  const shortRecommendation = recommendation.length > 0 ? firstPlainSentence(recommendation) : '';
  const recommendedOptionId = decision.brief?.recommendedOptionId ?? null;
  const options: DecisionOption[] = decision.options.map(option => ({
    id: option.id,
    title: sanitizeSecretText(option.title),
    ...(option.description !== undefined ? { description: sanitizeSecretText(option.description) } : {}),
    ...(option.businessConsequence !== undefined ? { businessConsequence: sanitizeSecretText(option.businessConsequence) } : {}),
    ...(option.engineeringConsequence !== undefined ? { engineeringConsequence: sanitizeSecretText(option.engineeringConsequence) } : {}),
  }));
  const artifacts = decision.artifacts.map(artifact => sanitizeSecretText(artifact));

  const { sbar, audit } = buildSbarAndAudit(decision, {
    title,
    headline,
    escalationReason,
    facts,
    changes,
    verification,
    risks,
    isLegacy,
    legacyBody,
  });

  return {
    title,
    stageLabel,
    category,
    categoryLabel: cognitiveForcing.categoryLabel,
    cognitiveForcing,
    headline,
    escalationReason,
    facts,
    changes,
    verification,
    risks,
    recommendation,
    shortRecommendation,
    recommendedOptionId,
    options,
    artifacts,
    isLegacy,
    legacyBody,
    sbar,
    audit,
  };
}

export function projectDecisionHeadline(decision: DecisionInterrupt): string {
  const normalized = normalizeDecisionContent(decision);
  return normalized.sbar.situation.observedPhenomenon || normalized.headline;
}

export interface DecisionPresentation {
  stageLabel: string;
  statusTone: 'warn' | 'ok' | 'muted' | 'err';
  category: DecisionCategory;
  categoryLabel: string;
  cognitiveForcing: DecisionCognitiveForcing;
  list: {
    lead: string;
    recommendation: string;
    hasEscalation: boolean;
    hasSideEffects: boolean;
    riskCount: number;
    hasHighRisk: boolean;
    auditSummaryBadges: string[];
  };
  detail: {
    headline: string;
    sbar: DecisionSbarProjection;
    options: DecisionOptionProjection[];
    recommendationDisclosure: DecisionRecommendationDisclosure;
    auditDrawer: DecisionAuditDrawer;
  };
}

function resolveStatusTone(decision: Pick<DecisionInterrupt, 'status' | 'resolutionAction'>): 'warn' | 'ok' | 'muted' | 'err' {
  if (decision.status === 'open') return 'warn';
  if (decision.status === 'resolved') {
    return decision.resolutionAction === 'reject' ? 'muted' : 'ok';
  }
  return 'muted';
}

function pickNonDuplicateLead(
  normalized: NormalizedDecisionContent,
): string {
  const { title, headline, legacyBody, sbar } = normalized;
  const candidates = sbar.isStructured
    ? [
        sbar.situation.observedPhenomenon,
        sbar.contrastiveRootCause?.divergence ?? '',
        headline,
        sbar.situation.scenarioCues[0] ?? '',
      ]
    : [
        sbar.situation.observedPhenomenon,
        headline,
        legacyBody ? firstPlainSentence(legacyBody) : '',
      ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (!isRedundantText(candidate, title)) {
      return candidate;
    }
  }
  return '';
}

export function projectDecisionForDashboard(decision: DecisionInterrupt): DecisionPresentation {
  const normalized = normalizeDecisionContent(decision);
  const { cognitiveForcing, sbar, audit } = normalized;

  const listLead = pickNonDuplicateLead(normalized);
  const listRecommendation = cognitiveForcing.suppressListQuickReply
    || !normalized.shortRecommendation
    || isRedundantText(normalized.shortRecommendation, normalized.title)
    || (listLead.length > 0 && isRedundantText(normalized.shortRecommendation, listLead))
    ? ''
    : normalized.shortRecommendation;

  const projectedOptions: DecisionOptionProjection[] = normalized.options.map(option => {
    const rawTitle = stripMarkdownToPlainText(option.title);
    const neutralTitle = stripRecommendationSuffix(rawTitle);
    const displayTitle = cognitiveForcing.active ? neutralTitle : rawTitle;
    const businessConsequence = option.businessConsequence
      ? stripMarkdownToPlainText(option.businessConsequence)
      : null;
    const engineeringConsequence = option.engineeringConsequence
      ? stripMarkdownToPlainText(option.engineeringConsequence)
      : null;
    const rawDescription = option.description
      ? stripMarkdownToPlainText(option.description)
      : null;
    const suppressDescription = !rawDescription
      || isRedundantText(rawDescription, displayTitle)
      || isRedundantText(rawDescription, neutralTitle)
      || (businessConsequence !== null && isRedundantText(rawDescription, businessConsequence))
      || (engineeringConsequence !== null && isRedundantText(rawDescription, engineeringConsequence));

    return {
      id: option.id,
      title: displayTitle,
      neutralTitle,
      description: suppressDescription ? null : rawDescription,
      businessConsequence,
      engineeringConsequence,
      isRecommended: normalized.recommendedOptionId === option.id,
    };
  });

  const recommendedOption = normalized.recommendedOptionId
    ? projectedOptions.find(option => option.id === normalized.recommendedOptionId) ?? null
    : null;
  const recommendedOptionTitle = recommendedOption ? recommendedOption.neutralTitle : null;

  const recRefs = [
    normalized.title,
    sbar.situation.observedPhenomenon,
    sbar.contrastiveRootCause?.divergence ?? '',
    recommendedOptionTitle ?? '',
  ].filter(Boolean);
  const dedupedRecommendation = normalized.recommendation.length > 0
    && !recRefs.some(ref => isRedundantText(normalized.recommendation, ref))
    ? normalized.recommendation
    : '';

  const detailHeadline = isRedundantText(normalized.headline, normalized.title)
    ? ''
    : normalized.headline;

  return {
    stageLabel: normalized.stageLabel,
    statusTone: resolveStatusTone(decision),
    category: normalized.category,
    categoryLabel: normalized.categoryLabel,
    cognitiveForcing,
    list: {
      lead: listLead,
      recommendation: listRecommendation,
      hasEscalation: audit.escalationReason !== null || audit.escalationTier !== null,
      hasSideEffects: audit.sideEffects.length > 0,
      riskCount: normalized.risks.length,
      hasHighRisk: normalized.risks.some(risk => risk.severity === 'high'),
      auditSummaryBadges: audit.summaryBadges,
    },
    detail: {
      headline: detailHeadline,
      sbar,
      options: projectedOptions,
      recommendationDisclosure: {
        text: dedupedRecommendation,
        recommendedOptionId: normalized.recommendedOptionId,
        recommendedOptionTitle,
        collapsedByDefault: cognitiveForcing.collapseRecommendation,
      },
      auditDrawer: audit,
    },
  };
}
