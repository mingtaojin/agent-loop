import { win32 } from 'node:path';
import type {
  DecisionChangeItem,
  DecisionFact,
  DecisionInterrupt,
  DecisionOption,
  DecisionRiskItem,
  DecisionVerificationItem,
} from '../domain.js';
import {
  DECISION_RISK_KIND_LABELS,
  DECISION_VERIFICATION_STATUS_LABELS,
  normalizeDecisionContent,
  stripMarkdownToPlainText,
  stripRecommendationSuffix,
  type NormalizedDecisionContent,
} from '../decision-content.js';
import { sanitizeSecretText } from '../security.js';
import { normalizeFeishuMarkdown } from './feishu-message-format.js';

export const DEFAULT_DECISION_CARD_MAX_BYTES = 22_000;
export const FEISHU_ELEMENT_ID_RE = /^[A-Za-z][A-Za-z0-9_]{0,19}$/;
const MIN_SAFE_DECISION_CARD_MAX_BYTES = 1_024;
const MAX_CHAT_PREVIEW_SUMMARY_CHARS = 100;

export type FeishuDecisionCardMode = 'open' | 'closed';
export type FeishuDecisionCardTemplate = 'orange' | 'blue' | 'green' | 'grey';

export type FeishuDecisionCardButton = {
  name: string;
  label: string;
  type: 'primary' | 'primary_filled' | 'danger' | 'default';
  value: Record<string, unknown>;
};

export type FeishuDecisionCardSelectOption = {
  label: string;
  value: string;
};

export type FeishuDecisionCardSelect = {
  elementId: string;
  name: string;
  placeholder: string;
  options: readonly FeishuDecisionCardSelectOption[];
};

export type FeishuDecisionCardInput =
  | {
      decision: DecisionInterrupt;
      localUrl?: string;
      mode: 'open';
      buttons: readonly FeishuDecisionCardButton[];
      select?: FeishuDecisionCardSelect;
      notePlaceholder?: string;
    }
  | {
      decision: DecisionInterrupt;
      localUrl?: string;
      mode: 'closed';
      summaryText: string;
    };

export type FeishuDecisionCardOptions = {
  maxBytes?: number;
};

export interface FeishuDecisionCardHeaderTag {
  tag: 'text_tag';
  text: { tag: 'plain_text'; content: string };
  color: string;
}

export interface FeishuDecisionCardHeader {
  title: { tag: 'plain_text'; content: string };
  template: FeishuDecisionCardTemplate;
  text_tag_list?: FeishuDecisionCardHeaderTag[];
}

interface ClosedHeaderSpec {
  template: FeishuDecisionCardTemplate;
  tag: string;
  color: string;
}

const CLOSED_RESOLVED_HEADER_SPECS: Record<NonNullable<DecisionInterrupt['resolutionAction']>, ClosedHeaderSpec> = {
  approve: { template: 'green', tag: '已批准', color: 'green' },
  approve_with_edits: { template: 'green', tag: '带意见批准', color: 'green' },
  answer: { template: 'green', tag: '已答复', color: 'green' },
  reject: { template: 'grey', tag: '已打回', color: 'neutral' },
};

const CLOSED_STATUS_HEADER_SPECS: Record<Exclude<DecisionInterrupt['status'], 'open' | 'resolved'>, ClosedHeaderSpec> = {
  superseded: { template: 'grey', tag: '已作废', color: 'neutral' },
  cancelled: { template: 'grey', tag: '已取消', color: 'neutral' },
};

function makeTextTag(content: string, color: string): FeishuDecisionCardHeaderTag {
  return {
    tag: 'text_tag',
    text: { tag: 'plain_text', content },
    color,
  };
}

export function resolveDecisionCardHeader(
  decision: DecisionInterrupt,
  mode: FeishuDecisionCardMode,
  content: NormalizedDecisionContent,
): FeishuDecisionCardHeader {
  const headerTitle = `${content.stageLabel} v${decision.version}`;

  if (mode === 'open') {
    const template: FeishuDecisionCardTemplate = decision.kind === 'review' || content.cognitiveForcing.active ? 'orange' : 'blue';
    const tags: FeishuDecisionCardHeaderTag[] = [];
    if (content.cognitiveForcing.active) {
      tags.push(makeTextTag(content.categoryLabel, 'orange'));
    }
    if (content.escalationReason) {
      tags.push(makeTextTag('自动档升级', 'orange'));
    }
    if (content.risks.length > 0) {
      const hasSideEffect = content.risks.some(risk => risk.kind === 'side_effect');
      const hasHighOrSideEffect = content.risks.some(risk => risk.severity === 'high' || risk.kind === 'side_effect');
      tags.push(makeTextTag(
        hasSideEffect ? '含外部副作用' : '含待决风险',
        hasHighOrSideEffect ? 'red' : 'yellow',
      ));
    }
    const cappedTags = tags.slice(0, 3);
    return {
      title: { tag: 'plain_text', content: headerTitle },
      template,
      ...(cappedTags.length > 0 ? { text_tag_list: cappedTags } : {}),
    };
  }

  let closedSpec: ClosedHeaderSpec;
  if (decision.status === 'resolved') {
    closedSpec = decision.resolutionAction
      ? CLOSED_RESOLVED_HEADER_SPECS[decision.resolutionAction]
      : { template: 'green', tag: '已处理', color: 'green' };
  } else if (decision.status === 'superseded' || decision.status === 'cancelled') {
    closedSpec = CLOSED_STATUS_HEADER_SPECS[decision.status];
  } else {
    closedSpec = { template: 'grey', tag: '已关闭', color: 'neutral' };
  }

  return {
    title: { tag: 'plain_text', content: headerTitle },
    template: closedSpec.template,
    text_tag_list: [makeTextTag(closedSpec.tag, closedSpec.color)],
  };
}

function collapseWhitespace(text: string): string {
  return sanitizeSecretText(text).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function escapeSingleLineMarkdown(text: string): string {
  return collapseWhitespace(text)
    .replace(/\\/g, '\\\\')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([`*_~[\]])/g, '\\$1');
}

function formatInlineCode(text: string): string {
  return `\`${collapseWhitespace(text).replace(/`/g, "'")}\``;
}

const FENCE_OPEN_RE = /^(\s{0,3})(`{3,}|~{3,})([^\r\n]*)$/;
const STANDALONE_RULE_OR_SETEXT_RE = /^\s{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|-+|=+)\s*$/;
const LIST_ITEM_RE = /^\s{0,3}(?:[-*+]\s+|(?:\d+[.)]\s+))/;
const INDENTED_LINE_RE = /^\s{2,}\S/;
const BLOCKQUOTE_RE = /^\s{0,3}>/;

interface FenceState {
  marker: '`' | '~';
  length: number;
}

function stepFence(line: string, current: FenceState | null): { next: FenceState | null; isFenceBoundary: boolean } {
  if (!current) {
    const match = FENCE_OPEN_RE.exec(line);
    if (!match) return { next: null, isFenceBoundary: false };
    const fence = match[2]!;
    const info = match[3] ?? '';
    if (fence[0] === '`' && info.includes('`')) return { next: null, isFenceBoundary: false };
    return {
      next: { marker: fence[0] as '`' | '~', length: fence.length },
      isFenceBoundary: true,
    };
  }
  const trimmed = line.trim();
  if (trimmed.length >= current.length && [...trimmed].every(ch => ch === current.marker)) {
    return { next: null, isFenceBoundary: true };
  }
  return { next: current, isFenceBoundary: false };
}

function shouldInsertBlankLineBetween(prevLine: string, currLine: string): boolean {
  const prevIsList = LIST_ITEM_RE.test(prevLine);
  const currIsList = LIST_ITEM_RE.test(currLine);
  const prevIsIndented = INDENTED_LINE_RE.test(prevLine);
  const currIsIndented = INDENTED_LINE_RE.test(currLine);
  if ((prevIsList || prevIsIndented) && (currIsList || currIsIndented)) {
    return false;
  }
  if (BLOCKQUOTE_RE.test(prevLine) && BLOCKQUOTE_RE.test(currLine)) {
    return false;
  }
  if (prevLine.includes('|') && currLine.includes('|')) {
    return false;
  }
  return true;
}

export function formatLegacyMarkdownSafe(raw: string): string {
  const normalized = normalizeFeishuMarkdown(sanitizeSecretText(raw));
  const lines = normalized.split('\n');
  const tagged: Array<{ text: string; insideFence: boolean }> = [];
  let fence: FenceState | null = null;

  for (const line of lines) {
    const { next, isFenceBoundary } = stepFence(line, fence);
    const insideFence = fence !== null || isFenceBoundary;
    fence = next;
    const text = !insideFence && STANDALONE_RULE_OR_SETEXT_RE.test(line) ? '' : line;
    tagged.push({ text, insideFence });
  }

  const out: string[] = [];
  let prev: { text: string; insideFence: boolean } | null = null;

  for (const curr of tagged) {
    if (!curr.insideFence && curr.text.trim() === '') {
      if (out.length === 0 || out[out.length - 1]!.trim() === '') {
        prev = { text: '', insideFence: false };
        continue;
      }
      out.push('');
      prev = { text: '', insideFence: false };
      continue;
    }

    if (prev !== null) {
      const bothNonBlank = prev.text.trim().length > 0 && curr.text.trim().length > 0;
      if (bothNonBlank && !prev.insideFence && !curr.insideFence && shouldInsertBlankLineBetween(prev.text, curr.text)) {
        out.push('');
      }
    }

    out.push(curr.text);
    prev = curr;
  }

  while (out.length > 0 && out[out.length - 1]!.trim() === '') {
    out.pop();
  }

  return out.join('\n');
}

function formatRecommendationMarkdown(raw: string): string {
  if (!raw.trim()) return '';
  const sanitized = sanitizeSecretText(raw).replace(/\r\n?/g, '\n');
  const paragraphs = sanitized
    .split('\n')
    .filter(line => !STANDALONE_RULE_OR_SETEXT_RE.test(line))
    .map(line => escapeSingleLineMarkdown(line))
    .filter(line => line.length > 0);
  return paragraphs.join('\n\n');
}

function truncateChars(value: string, maxChars: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

function formatArtifactBasename(artifactPath: string): string {
  const base = win32.basename(artifactPath);
  const clean = collapseWhitespace(base || artifactPath).replace(/`/g, "'");
  return `\`${clean}\``;
}

interface RenderCardState {
  title: string;
  headline: string;
  sbarSituation: string;
  sbarBusinessContext: string | null;
  sbarContrast: {
    scenario: string;
    currentBehavior: string;
    expectedBehavior: string;
    divergence: string;
  } | null;
  sbarIbis: {
    issue: string;
    positions: Array<{ label: string; stance: string }>;
    unverifiedBoundaries: string[];
  } | null;
  escalationReason: string | null;
  risks: DecisionRiskItem[];
  facts: DecisionFact[];
  verification: Array<Pick<DecisionVerificationItem, 'label' | 'status'> & { detail?: string }>;
  changes: DecisionChangeItem[];
  legacyBody: string | null;
  recommendation: string;
  options: Array<Pick<DecisionOption, 'id' | 'title'> & { description?: string }>;
  optionsTotal: number;
  artifacts: string[];
  artifactsTotal: number;
  summaryText: string;
  omitted: boolean;
}

function buildBodySections(
  state: RenderCardState,
  content: NormalizedDecisionContent,
  localUrl: string | undefined,
  includeOptions: boolean,
  factsAsColumnSet: boolean,
): Array<Record<string, unknown>> {
  const elements: Array<Record<string, unknown>> = [];

  const titleMd = escapeSingleLineMarkdown(state.title);
  if (content.sbar.isStructured) {
    const leadLines: string[] = [];
    if (titleMd) leadLines.push(`**${titleMd}**`);
    if (state.sbarSituation) leadLines.push(escapeSingleLineMarkdown(state.sbarSituation));
    if (state.sbarBusinessContext) leadLines.push(`<font color='grey'>${escapeSingleLineMarkdown(state.sbarBusinessContext)}</font>`);
    elements.push({
      tag: 'markdown',
      element_id: 'card_lead',
      content: leadLines.join('\n\n') || titleMd,
    });
  } else {
    const headlineMd = escapeSingleLineMarkdown(state.headline);
    const leadContent = !titleMd
      ? headlineMd
      : !headlineMd || titleMd === headlineMd
        ? `**${titleMd}**`
        : `**${titleMd}**\n\n${headlineMd}`;
    elements.push({
      tag: 'markdown',
      element_id: 'card_lead',
      content: leadContent,
    });
  }

  if (state.escalationReason) {
    elements.push({
      tag: 'markdown',
      element_id: 'card_escalation',
      content: `**自动档升级原因**\n\n${escapeSingleLineMarkdown(state.escalationReason)}`,
    });
  }

  if (state.sbarContrast) {
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'markdown',
      element_id: 'card_sbar_contrast',
      content: [
        `**原因对比（${escapeSingleLineMarkdown(state.sbarContrast.scenario)}）**`,
        `- **现行实现**：${escapeSingleLineMarkdown(state.sbarContrast.currentBehavior)}`,
        `- **预期口径**：${escapeSingleLineMarkdown(state.sbarContrast.expectedBehavior)}`,
        `- **核心分歧**：${escapeSingleLineMarkdown(state.sbarContrast.divergence)}`,
      ].join('\n'),
    });
  }

  if (state.sbarIbis) {
    elements.push({ tag: 'hr' });
    const ibisLines = [`**裁决焦点**：${escapeSingleLineMarkdown(state.sbarIbis.issue)}`];
    for (const pos of state.sbarIbis.positions) {
      ibisLines.push(`- **${escapeSingleLineMarkdown(pos.label)}**：${escapeSingleLineMarkdown(pos.stance)}`);
    }
    if (state.sbarIbis.unverifiedBoundaries.length > 0) {
      ibisLines.push(`- **未验证边界**：${state.sbarIbis.unverifiedBoundaries.map(escapeSingleLineMarkdown).join('；')}`);
    }
    elements.push({
      tag: 'markdown',
      element_id: 'card_sbar_ibis',
      content: ibisLines.join('\n'),
    });
  }

  if (state.risks.length > 0) {
    elements.push({ tag: 'hr' });
    const riskLines = state.risks.map(risk =>
      `- **${DECISION_RISK_KIND_LABELS[risk.kind]}${risk.severity === 'high' ? ' · 高' : ''}** ${escapeSingleLineMarkdown(risk.text)}`,
    );
    elements.push({
      tag: 'markdown',
      element_id: 'card_risks',
      content: `**外部副作用与待决风险**\n\n${riskLines.join('\n')}`,
    });
  }

  if (state.facts.length > 0) {
    elements.push({ tag: 'hr' });
    if (factsAsColumnSet) {
      for (let i = 0; i < state.facts.length; i += 2) {
        const left = state.facts[i]!;
        const right = state.facts[i + 1];
        const buildFactColumn = (fact: DecisionFact) => ({
          tag: 'column',
          width: 'weighted',
          weight: 1,
          elements: [
            {
              tag: 'markdown',
              content: `<font color='grey'>${escapeSingleLineMarkdown(fact.label)}</font>  ${fact.mono ? formatInlineCode(fact.value) : escapeSingleLineMarkdown(fact.value)}`,
            },
          ],
        });
        elements.push({
          tag: 'column_set',
          flex_mode: right ? 'bisect' : 'none',
          horizontal_spacing: 'small',
          columns: right ? [buildFactColumn(left), buildFactColumn(right)] : [buildFactColumn(left)],
        });
      }
    } else {
      const factLines = state.facts.map(fact =>
        `- <font color='grey'>${escapeSingleLineMarkdown(fact.label)}</font>  ${fact.mono ? formatInlineCode(fact.value) : escapeSingleLineMarkdown(fact.value)}`,
      );
      elements.push({
        tag: 'markdown',
        element_id: 'card_facts',
        content: `**关键信息**\n\n${factLines.join('\n')}`,
      });
    }
  }

  if (state.verification.length > 0) {
    elements.push({ tag: 'hr' });
    const verifyLines = state.verification.map(item =>
      `- **${DECISION_VERIFICATION_STATUS_LABELS[item.status]}** ${escapeSingleLineMarkdown(item.label)}${item.detail ? `：${escapeSingleLineMarkdown(item.detail)}` : ''}`,
    );
    elements.push({
      tag: 'markdown',
      element_id: 'card_verification',
      content: `**验证结果**\n\n${verifyLines.join('\n')}`,
    });
  }

  if (state.changes.length > 0) {
    elements.push({ tag: 'hr' });
    const changeLines = state.changes.map(change =>
      `- **${escapeSingleLineMarkdown(change.label)}** ${escapeSingleLineMarkdown(change.text)}`,
    );
    elements.push({
      tag: 'markdown',
      element_id: 'card_changes',
      content: `**改动要点**\n\n${changeLines.join('\n')}`,
    });
  }

  if (state.legacyBody !== null) {
    const legacyMd = formatLegacyMarkdownSafe(state.legacyBody);
    if (legacyMd.length > 0) {
      elements.push({ tag: 'hr' });
      elements.push({
        tag: 'markdown',
        element_id: 'card_legacy_body',
        content: legacyMd,
      });
    }
  }

  if (state.recommendation.length > 0) {
    const recMd = formatRecommendationMarkdown(state.recommendation);
    if (recMd.length > 0) {
      elements.push({ tag: 'hr' });
      elements.push({
        tag: 'markdown',
        element_id: 'card_recommendation',
        content: `**推荐结论**\n\n${recMd}`,
      });
    }
  }

  if (includeOptions && state.optionsTotal > 0) {
    elements.push({ tag: 'hr' });
    const collapsed = state.optionsTotal - state.options.length;
    let optionContent: string;
    if (state.options.length > 0) {
      const suppressRec = content.cognitiveForcing.active;
      const optionLines = state.options.map((opt, idx) => {
        const isRec = !suppressRec && opt.id === content.recommendedOptionId;
        const optTitle = suppressRec ? stripRecommendationSuffix(opt.title) : opt.title;
        const desc = opt.description ? ` — ${escapeSingleLineMarkdown(opt.description)}` : '';
        return `${idx + 1}. **${escapeSingleLineMarkdown(optTitle)}**${isRec ? '（推荐）' : ''}${desc}`;
      });
      optionContent = `**候选方案**\n\n${optionLines.join('\n')}`;
      if (collapsed > 0) {
        optionContent += `\n\n<font color='grey'>另有 ${collapsed} 个候选方案，请点击详审链接查看。</font>`;
      }
    } else {
      optionContent = `**候选方案**\n\n<font color='grey'>共 ${state.optionsTotal} 个候选方案，请点击详审链接查看。</font>`;
    }
    elements.push({
      tag: 'markdown',
      element_id: 'card_options',
      content: optionContent,
    });
  }

  if (state.omitted) {
    elements.push({
      tag: 'markdown',
      element_id: 'card_omitted_notice',
      content: localUrl
        ? "<font color='grey'>部分低优先级细节因卡片长度限制已省略，请点击下方详审链接查看完整内容。</font>"
        : "<font color='grey'>部分低优先级细节因卡片长度限制已省略，请前往本机决策收件箱查看完整内容。</font>",
    });
  }

  if (state.artifactsTotal > 0 || localUrl) {
    elements.push({ tag: 'hr' });
    const footerParts: string[] = [];
    if (state.artifactsTotal > 0) {
      if (state.artifacts.length > 0) {
        const names = state.artifacts.map(formatArtifactBasename);
        const extra = state.artifactsTotal > state.artifacts.length ? ` 等 ${state.artifactsTotal} 个产物` : '';
        footerParts.push(`产物：${names.join(' ')}${extra}`);
      } else {
        footerParts.push(`产物：共 ${state.artifactsTotal} 个产物（见详审链接）`);
      }
    }
    if (localUrl) {
      const safeUrl = localUrl.replace(/\(/g, '%28').replace(/\)/g, '%29');
      footerParts.push(`[本机详情与详审](${safeUrl})`);
    }
    elements.push({
      tag: 'markdown',
      element_id: 'card_footer',
      content: footerParts.join('\n\n'),
    });
  }

  return elements;
}

function resolveMaxBytes(options?: FeishuDecisionCardOptions): number {
  const requested = options?.maxBytes;
  if (requested === undefined || !Number.isFinite(requested)) {
    return DEFAULT_DECISION_CARD_MAX_BYTES;
  }
  return Math.max(MIN_SAFE_DECISION_CARD_MAX_BYTES, Math.floor(requested));
}

function trimFieldByBinarySearch(
  original: string,
  apply: (candidate: string) => void,
  fitsCurrent: () => boolean,
): void {
  const chars = Array.from(original);
  let low = 0;
  let high = chars.length;
  let best = '';
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = mid === 0
      ? ''
      : mid >= chars.length
        ? original
        : `${chars.slice(0, mid).join('')}…`;
    apply(candidate);
    if (fitsCurrent()) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  apply(best);
  fitsCurrent();
}

function fitDecisionCardToBudget(
  input: FeishuDecisionCardInput,
  options: FeishuDecisionCardOptions | undefined,
  renderPayload: (
    state: RenderCardState,
    header: FeishuDecisionCardHeader,
    content: NormalizedDecisionContent,
  ) => Record<string, unknown>,
): Record<string, unknown> {
  const maxBytes = resolveMaxBytes(options);
  const content = normalizeDecisionContent(input.decision);
  const header = resolveDecisionCardHeader(input.decision, input.mode, content);
  const includeOptions = input.mode === 'open';

  const state: RenderCardState = {
    title: content.title,
    headline: content.sbar.isStructured ? '' : content.headline,
    sbarSituation: content.sbar.isStructured
      ? (content.sbar.situation.observedPhenomenon || content.sbar.situation.scenarioCues.join(' · '))
      : '',
    sbarBusinessContext: content.sbar.isStructured ? content.sbar.situation.businessContext : null,
    sbarContrast: content.sbar.isStructured && content.sbar.contrastiveRootCause
      ? { ...content.sbar.contrastiveRootCause }
      : null,
    sbarIbis: content.sbar.isStructured && content.sbar.ibis
      ? {
          issue: content.sbar.ibis.issue,
          positions: content.sbar.ibis.positions.map(pos => ({ label: pos.label, stance: pos.stance })),
          unverifiedBoundaries: [...content.sbar.ibis.unverifiedBoundaries],
        }
      : null,
    escalationReason: content.escalationReason,
    risks: [...content.risks],
    facts: [...content.facts],
    verification: content.verification.map(item => ({ ...item })),
    changes: [...content.changes],
    legacyBody: content.legacyBody !== null && stripMarkdownToPlainText(content.legacyBody) !== content.headline
      ? content.legacyBody
      : null,
    recommendation: content.recommendation,
    options: includeOptions ? content.options.map(option => ({ ...option })) : [],
    optionsTotal: includeOptions ? content.options.length : 0,
    artifacts: [...content.artifacts],
    artifactsTotal: content.artifacts.length,
    summaryText: input.mode === 'closed' ? input.summaryText : '',
    omitted: false,
  };

  let lastPayload: Record<string, unknown> = {};
  const fitsCurrent = (): boolean => {
    lastPayload = renderPayload(state, header, content);
    return Buffer.byteLength(JSON.stringify(lastPayload), 'utf8') <= maxBytes;
  };

  if (fitsCurrent()) return lastPayload;

  state.omitted = true;

  if (state.legacyBody !== null) {
    state.legacyBody = null;
    if (fitsCurrent()) return lastPayload;
  }

  while (state.changes.length > 0) {
    state.changes.pop();
    if (fitsCurrent()) return lastPayload;
  }

  for (let i = state.verification.length - 1; i >= 0; i--) {
    if (state.verification[i]!.detail !== undefined) {
      delete state.verification[i]!.detail;
      if (fitsCurrent()) return lastPayload;
    }
  }
  while (state.verification.length > 0) {
    state.verification.pop();
    if (fitsCurrent()) return lastPayload;
  }

  while (state.facts.length > 0) {
    state.facts.pop();
    if (fitsCurrent()) return lastPayload;
  }

  while (state.artifacts.length > 0) {
    state.artifacts.pop();
    if (fitsCurrent()) return lastPayload;
  }

  for (let i = state.options.length - 1; i >= 0; i--) {
    if (state.options[i]!.description !== undefined) {
      delete state.options[i]!.description;
      if (fitsCurrent()) return lastPayload;
    }
  }
  while (state.options.length > 0) {
    state.options.pop();
    if (fitsCurrent()) return lastPayload;
  }

  while (true) {
    let dropIndex = -1;
    for (let i = state.risks.length - 1; i >= 0; i--) {
      const risk = state.risks[i]!;
      if (risk.kind !== 'side_effect' && risk.severity !== 'high') {
        dropIndex = i;
        break;
      }
    }
    if (dropIndex === -1) break;
    state.risks.splice(dropIndex, 1);
    if (fitsCurrent()) return lastPayload;
  }
  while (state.risks.length > 0) {
    state.risks.pop();
    if (fitsCurrent()) return lastPayload;
  }

  if (state.sbarIbis && state.sbarIbis.unverifiedBoundaries.length > 0) {
    state.sbarIbis.unverifiedBoundaries = [];
    if (fitsCurrent()) return lastPayload;
  }
  if (state.sbarIbis !== null) {
    state.sbarIbis = null;
    if (fitsCurrent()) return lastPayload;
  }
  if (state.sbarContrast !== null) {
    state.sbarContrast = null;
    if (fitsCurrent()) return lastPayload;
  }
  if (state.sbarBusinessContext !== null) {
    state.sbarBusinessContext = null;
    if (fitsCurrent()) return lastPayload;
  }
  if (state.escalationReason !== null) {
    state.escalationReason = null;
    if (fitsCurrent()) return lastPayload;
  }

  if (
    state.recommendation.length > 0
    && content.shortRecommendation.length > 0
    && content.shortRecommendation.length < state.recommendation.length
  ) {
    state.recommendation = content.shortRecommendation;
    if (fitsCurrent()) return lastPayload;
  }
  if (state.recommendation.length > 0) {
    state.recommendation = '';
    if (fitsCurrent()) return lastPayload;
  }

  for (const field of ['sbarSituation', 'headline', 'summaryText', 'title'] as const) {
    const prev = state[field];
    if (prev.length === 0) continue;
    state[field] = '';
    if (fitsCurrent()) {
      trimFieldByBinarySearch(prev, val => { state[field] = val; }, fitsCurrent);
      return lastPayload;
    }
  }

  return lastPayload;
}

export function buildFeishuDecisionCard(
  input: FeishuDecisionCardInput,
  options?: FeishuDecisionCardOptions,
): Record<string, unknown> {
  if (input.mode === 'open' && input.select && !FEISHU_ELEMENT_ID_RE.test(input.select.elementId)) {
    throw new Error(
      `Invalid Feishu CardKit element_id "${input.select.elementId}": must start with a letter, contain only [A-Za-z0-9_], and be at most 20 characters`,
    );
  }
  return fitDecisionCardToBudget(input, options, (state, header, content) => {
    const elements = buildBodySections(state, content, input.localUrl, input.mode === 'open', true);

    if (input.mode === 'open') {
      const formElements: Array<Record<string, unknown>> = [];
      if (input.select && input.select.options.length > 0) {
        formElements.push({
          tag: 'select_static',
          element_id: input.select.elementId,
          name: input.select.name,
          required: false,
          width: 'fill',
          placeholder: { tag: 'plain_text', content: collapseWhitespace(sanitizeSecretText(input.select.placeholder)) },
          options: input.select.options.map(opt => ({
            text: { tag: 'plain_text', content: truncateChars(collapseWhitespace(sanitizeSecretText(opt.label)), 60) },
            value: opt.value,
          })),
        });
      }
      formElements.push(
        {
          tag: 'input',
          element_id: 'decision_note_input',
          name: 'decision_note',
          required: false,
          width: 'fill',
          placeholder: { tag: 'plain_text', content: input.notePlaceholder ?? '可选：输入简短微调意见、答复或打回原因' },
        },
        {
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_spacing: 'small',
          columns: input.buttons.map(button => ({
            tag: 'column',
            width: 'auto',
            elements: [
              {
                tag: 'button',
                name: button.name,
                text: { tag: 'plain_text', content: collapseWhitespace(button.label) },
                type: button.type,
                form_action_type: 'submit',
                behaviors: [{ type: 'callback', value: button.value }],
              },
            ],
          })),
        },
      );
      elements.push({
        tag: 'form',
        element_id: 'card_actions',
        name: 'decision_form',
        elements: formElements,
      });
    } else {
      elements.push({ tag: 'hr' });
      elements.push({
        tag: 'markdown',
        element_id: 'card_receipt',
        content: `**状态**：${escapeSingleLineMarkdown(state.summaryText)}`,
      });
    }

    const headerTitle = header.title.content;
    const chatPreviewBase = state.title.length > 0 ? `${headerTitle} · ${state.title}` : headerTitle;

    return {
      schema: '2.0',
      config: {
        update_multi: true,
        width_mode: 'fill',
        summary: { content: truncateChars(chatPreviewBase, MAX_CHAT_PREVIEW_SUMMARY_CHARS) },
      },
      header,
      body: { elements },
    };
  });
}

export function buildLegacyFeishuDecisionCard(
  input: Extract<FeishuDecisionCardInput, { mode: 'open' }>,
  options?: FeishuDecisionCardOptions,
): Record<string, unknown> {
  return fitDecisionCardToBudget(input, options, (state, header, content) => {
    const elements = buildBodySections(state, content, input.localUrl, true, false);
    elements.push({
      tag: 'action',
      actions: input.buttons.map(button => ({
        tag: 'button',
        text: { tag: 'plain_text', content: collapseWhitespace(button.label) },
        type: button.type === 'primary_filled' ? 'primary' : button.type,
        value: button.value,
      })),
    });

    return {
      config: { wide_screen_mode: true },
      header: { title: header.title, template: header.template },
      elements,
    };
  });
}
