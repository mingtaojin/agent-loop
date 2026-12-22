import type { FeishuSendRenderMode } from '../ports.js';

export type FeishuDeliveryKind = 'text' | 'post_md' | 'card_v2';
export type FeishuCardTemplate = 'blue' | 'indigo' | 'green' | 'orange';

export interface FeishuDeliverySegment {
  kind: FeishuDeliveryKind;
  msgType: 'text' | 'post' | 'interactive';
  content: string;
  fallbackText: string;
}

export interface FeishuDeliveryPlan {
  kind: FeishuDeliveryKind;
  title: string | null;
  template: FeishuCardTemplate | null;
  segments: FeishuDeliverySegment[];
}

export interface FeishuFormatOptions {
  /** Safe UTF-8 byte budget for serialized rich/card content JSON (Feishu hard limit is 30 KB). */
  maxRichContentBytes?: number;
  /** Safe UTF-8 byte budget for serialized plain text content JSON (Feishu hard limit is 150 KB). */
  maxTextContentBytes?: number;
  /** Max GFM tables allowed inside a single Card JSON 2.0 markdown element (Feishu limit is 4). */
  maxTablesPerMarkdownElement?: number;
}

const DEFAULT_MAX_RICH_CONTENT_BYTES = 22_000;
const DEFAULT_MAX_TEXT_CONTENT_BYTES = 100_000;
const DEFAULT_MAX_TABLES_PER_MARKDOWN_ELEMENT = 4;
const MAX_CARD_TITLE_CHARS = 80;
const MAX_CARD_SUMMARY_CHARS = 100;

interface FenceState {
  marker: '`' | '~';
  length: number;
  openerLine: string;
}

interface MarkdownFeatures {
  charCount: number;
  lineCount: number;
  headingCount: number;
  listItemCount: number;
  tableCount: number;
  hasCodeBlock: boolean;
  hasBlockquote: boolean;
  hasBoldOrStrike: boolean;
  hasInlineCode: boolean;
  hasLink: boolean;
  hasHr: boolean;
  hasStandaloneBoldLeadLine: boolean;
  hasAnyMarkdown: boolean;
}

const FENCE_OPEN_RE = /^(\s{0,3})(`{3,}|~{3,})([^\r\n]*)$/;
const HEADING_LINE_RE = /^\s{0,3}#{1,6}\s+\S/;
const LIST_ITEM_RE = /^\s{0,3}(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)\S/;
const BLOCKQUOTE_RE = /^\s{0,3}>\s+\S/;
const HR_LINE_RE = /^\s{0,3}(?:---+|\*\*\*+|___+)\s*$/;
const TABLE_SEPARATOR_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/;
const STANDALONE_BOLD_LINE_RE = /^\s*\*\*(?!\*)((?:(?!\*\*).)*[^\s*])\*\*\s*$/;

function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function truncateChars(value: string, maxChars: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

function updateFenceState(line: string, current: FenceState | null): { next: FenceState | null; isFenceLine: boolean } {
  if (!current) {
    const match = FENCE_OPEN_RE.exec(line);
    if (!match) return { next: null, isFenceLine: false };
    const fence = match[2]!;
    const info = match[3] ?? '';
    // Backtick fences cannot contain backticks in the info string per CommonMark.
    if (fence[0] === '`' && info.includes('`')) return { next: null, isFenceLine: false };
    return {
      next: {
        marker: fence[0] as '`' | '~',
        length: fence.length,
        openerLine: line.trim(),
      },
      isFenceLine: true,
    };
  }
  const trimmed = line.trim();
  const closeChar = current.marker;
  if (trimmed.length >= current.length && [...trimmed].every(ch => ch === closeChar)) {
    return { next: null, isFenceLine: true };
  }
  return { next: current, isFenceLine: false };
}

function isTableRowLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.includes('|')) return false;
  // Require at least two cells separated by a pipe (avoid lone trailing/leading pipe noise).
  const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|');
  return cells.length >= 2;
}

/**
 * Normalizes minor LLM Markdown glitches outside fenced and inline code spans.
 * Specifically tightens asymmetric whitespace inside `**...**` (e.g. `**Title **` -> `**Title**`)
 * which otherwise fails to close under CommonMark 0.31+.
 */
export function normalizeFeishuMarkdown(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  let fence: FenceState | null = null;

  const fixed = lines.map(line => {
    const { next, isFenceLine } = updateFenceState(line, fence);
    const insideFence = fence !== null || isFenceLine;
    fence = next;
    if (insideFence) return line;
    return tightenAsymmetricBoldInLine(line);
  });

  return fixed.join('\n');
}

function tightenAsymmetricBoldInLine(line: string): string {
  if (!line.includes('**')) return line;
  // Split around inline code spans so backtick code is never altered.
  const segments = line.split(/(`+[^`]*?`+)/g);
  return segments.map((segment, index) => {
    if (index % 2 === 1) return segment;
    // Match `**...**` where at least one side hugs non-whitespace and the other side has stray spaces,
    // avoiding arithmetic expressions like `2 ** 3 ** 4` where both sides have spaces.
    return segment.replace(/(?<!\*)\*\*(?!\*)([^\n*]+?)\*\*(?!\*)/g, (match, inner: string) => {
      const hasLeadingSpace = /^[ \t]+/.test(inner);
      const hasTrailingSpace = /[ \t]+$/.test(inner);
      if (hasLeadingSpace === hasTrailingSpace) return match;
      const trimmed = inner.trim();
      if (!trimmed) return match;
      return `**${trimmed}**`;
    });
  }).join('');
}

function stripInlineCode(line: string): string {
  return line.replace(/`+[^`]*?`+/g, '');
}

function analyzeMarkdown(text: string): MarkdownFeatures {
  const lines = text.split('\n');
  let fence: FenceState | null = null;
  let headingCount = 0;
  let listItemCount = 0;
  let tableCount = 0;
  let hasCodeBlock = false;
  let hasBlockquote = false;
  let hasBoldOrStrike = false;
  let hasInlineCode = false;
  let hasLink = false;
  let hasHr = false;
  let hasStandaloneBoldLeadLine = false;
  let checkedFirstNonEmpty = false;
  let inTable = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const { next, isFenceLine } = updateFenceState(line, fence);
    if (isFenceLine && !fence && next) hasCodeBlock = true;
    const insideCode = fence !== null || isFenceLine;
    fence = next;
    if (insideCode) {
      inTable = false;
      continue;
    }

    const trimmed = line.trim();
    if (!checkedFirstNonEmpty && trimmed.length > 0) {
      checkedFirstNonEmpty = true;
      const boldMatch = STANDALONE_BOLD_LINE_RE.exec(trimmed);
      if (boldMatch) {
        const inner = boldMatch[1]!.trim();
        if (inner.length > 0 && inner.length <= 90 && !/[。！？.!?]$/.test(inner)) {
          hasStandaloneBoldLeadLine = true;
        }
      }
    }

    if (HEADING_LINE_RE.test(line)) headingCount++;
    if (LIST_ITEM_RE.test(line)) listItemCount++;
    if (BLOCKQUOTE_RE.test(line)) hasBlockquote = true;
    if (HR_LINE_RE.test(line)) hasHr = true;

    const nextLine = lines[i + 1];
    if (!inTable && nextLine !== undefined && isTableRowLine(line) && TABLE_SEPARATOR_RE.test(nextLine)) {
      tableCount++;
      inTable = true;
    } else if (inTable && !isTableRowLine(line) && !TABLE_SEPARATOR_RE.test(line)) {
      inTable = false;
    }

    if (/`[^`\n]+`/.test(line)) hasInlineCode = true;
    const withoutCode = stripInlineCode(line);
    if (/(?<!\*)\*\*[^\s*\n](?:[^\n*]*?[^\s*\n])?\*\*(?!\*)/.test(withoutCode) || /~~[^\s~\n](?:[^\n~]*?[^\s~\n])?~~/.test(withoutCode)) {
      hasBoldOrStrike = true;
    }
    if (/\[[^\]\n]+\]\(https?:\/\/[^\s)\n]+\)/.test(withoutCode)) {
      hasLink = true;
    }
  }

  const hasAnyMarkdown = headingCount > 0
    || listItemCount > 0
    || tableCount > 0
    || hasCodeBlock
    || hasBlockquote
    || hasBoldOrStrike
    || hasInlineCode
    || hasLink
    || hasHr;

  return {
    charCount: Array.from(text.trim()).length,
    lineCount: lines.length,
    headingCount,
    listItemCount,
    tableCount,
    hasCodeBlock,
    hasBlockquote,
    hasBoldOrStrike,
    hasInlineCode,
    hasLink,
    hasHr,
    hasStandaloneBoldLeadLine,
    hasAnyMarkdown,
  };
}

export function classifyFeishuMessage(text: string, renderMode: FeishuSendRenderMode = 'auto'): FeishuDeliveryKind {
  if (renderMode === 'plain' || !text.trim()) return 'text';
  const features = analyzeMarkdown(text);
  if (!features.hasAnyMarkdown) return 'text';

  const hasStrongReportStructure = features.tableCount > 0
    || features.headingCount >= 2
    || ((features.headingCount >= 1 || features.hasStandaloneBoldLeadLine)
      && (features.charCount >= 260 || features.lineCount >= 6 || features.listItemCount >= 2 || features.hasCodeBlock || features.hasBlockquote))
    || (features.charCount >= 450
      && (features.listItemCount >= 3 || features.hasCodeBlock || features.hasBlockquote || features.lineCount >= 8));

  return hasStrongReportStructure ? 'card_v2' : 'post_md';
}

function cleanPlainTitle(raw: string): string {
  const plain = raw
    .replace(/^\s*#{1,6}\s+/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateChars(plain, MAX_CARD_TITLE_CHARS);
}

function inferDefaultCardTitle(text: string): string {
  const head = text.slice(0, 300);
  if (/(失败|报错|异常|阻塞|中断|未通过)/.test(head)) return '阻塞与异常说明';
  if (/(拍板|待确认|二选一|三选一|请确认|待决定|方案选择)/.test(text.slice(0, 800))) return '方案与待确认';
  if (/(汇报|调查|根因|定位|分析)/.test(head)) return '进展汇报';
  if (/(完成|已修复|交付|验收|总结|结论)/.test(head)) return '结果汇总';
  return '详细回复';
}

function selectCardTemplate(title: string, body: string): FeishuCardTemplate {
  if (/(失败|报错|异常|阻塞|中断|未通过|告警|风险)/.test(title)) return 'orange';
  if (/(拍板|待确认|待决定|需确认|二选一|方案选择)/.test(title)) return 'indigo';
  if (/(完成|通过|已修复|已合并|已交付|验证通过)/.test(title)) return 'green';
  if (/(汇报|调查|定位|分析|方案)/.test(title)) return 'blue';
  if (/(待.*拍板|请确认|二选一|三选一)/.test(body)) return 'indigo';
  return 'blue';
}

function extractCardHeaderAndBody(text: string): { title: string; body: string; template: FeishuCardTemplate } {
  const lines = text.split('\n');
  const firstIndex = lines.findIndex(line => line.trim().length > 0);
  if (firstIndex === -1) {
    return { title: '详细回复', body: text, template: 'blue' };
  }

  const firstLine = lines[firstIndex]!.trim();
  let extractedTitle: string | null = null;
  if (HEADING_LINE_RE.test(firstLine)) {
    extractedTitle = cleanPlainTitle(firstLine);
  } else {
    const boldMatch = STANDALONE_BOLD_LINE_RE.exec(firstLine);
    if (boldMatch) {
      const candidate = cleanPlainTitle(boldMatch[1]!);
      if (candidate.length > 0 && candidate.length <= 90 && !/[。！？.!?]$/.test(candidate)) {
        extractedTitle = candidate;
      }
    }
  }

  if (extractedTitle) {
    const remaining = lines.slice(firstIndex + 1).join('\n').replace(/^\n+/, '');
    if (remaining.trim().length > 0) {
      return {
        title: extractedTitle,
        body: remaining,
        template: selectCardTemplate(extractedTitle, remaining),
      };
    }
  }

  const fallbackTitle = inferDefaultCardTitle(text);
  return {
    title: fallbackTitle,
    body: text,
    template: selectCardTemplate(fallbackTitle, text),
  };
}

function serializeTextContent(text: string): string {
  return JSON.stringify({ text });
}

function serializePostMdContent(markdown: string): string {
  return JSON.stringify({
    zh_cn: {
      content: [[{ tag: 'md', text: markdown }]],
    },
  });
}

function splitMarkdownForTableLimit(markdown: string, maxTables: number): string[] {
  const lines = markdown.split('\n');
  let fence: FenceState | null = null;
  const tableStartLines: number[] = [];
  let inTable = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const { next, isFenceLine } = updateFenceState(line, fence);
    const insideCode = fence !== null || isFenceLine;
    fence = next;
    if (insideCode) {
      inTable = false;
      continue;
    }
    const nextLine = lines[i + 1];
    if (!inTable && nextLine !== undefined && isTableRowLine(line) && TABLE_SEPARATOR_RE.test(nextLine)) {
      tableStartLines.push(i);
      inTable = true;
    } else if (inTable && !isTableRowLine(line) && !TABLE_SEPARATOR_RE.test(line)) {
      inTable = false;
    }
  }

  if (tableStartLines.length <= maxTables) return [markdown];

  const blocks: string[] = [];
  let start = 0;
  for (let idx = maxTables; idx < tableStartLines.length; idx += maxTables) {
    let splitAt = tableStartLines[idx]!;
    // Keep an immediately preceding heading attached to its table when possible.
    let probe = splitAt - 1;
    while (probe > start && lines[probe]!.trim() === '') probe--;
    if (probe > start && HEADING_LINE_RE.test(lines[probe]!)) {
      splitAt = probe;
    }
    const piece = lines.slice(start, splitAt).join('\n').trim();
    if (piece) blocks.push(piece);
    start = splitAt;
  }
  const tail = lines.slice(start).join('\n').trim();
  if (tail) blocks.push(tail);
  return blocks.length > 0 ? blocks : [markdown];
}

function serializeCardV2Content(
  title: string,
  template: FeishuCardTemplate,
  markdown: string,
  maxTablesPerElement: number,
): string {
  const elements = splitMarkdownForTableLimit(markdown, maxTablesPerElement).map(content => ({
    tag: 'markdown' as const,
    content,
  }));
  return JSON.stringify({
    schema: '2.0',
    config: {
      width_mode: 'fill',
      enable_forward: true,
      summary: {
        content: truncateChars(title, MAX_CARD_SUMMARY_CHARS),
      },
    },
    header: {
      title: {
        tag: 'plain_text',
        content: truncateChars(title, MAX_CARD_TITLE_CHARS),
      },
      template,
    },
    body: {
      elements,
    },
  });
}

function splitLongLineByPredicate(line: string, fits: (candidate: string) => boolean): string[] {
  const chars = Array.from(line);
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < chars.length) {
    let low = 1;
    let high = chars.length - cursor;
    let best = 1;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = chars.slice(cursor, cursor + mid).join('');
      if (fits(candidate)) {
        best = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    parts.push(chars.slice(cursor, cursor + best).join(''));
    cursor += best;
  }
  return parts;
}

/**
 * Splits plain text into ordered chunks whose serialized payload stays within `maxBytes`.
 */
export function splitPlainTextByBudget(text: string, maxBytes = DEFAULT_MAX_TEXT_CONTENT_BYTES): string[] {
  const fits = (candidate: string) => utf8ByteLength(serializeTextContent(candidate)) <= maxBytes;
  if (fits(text)) return [text];

  const lines = text.split('\n');
  const chunks: string[] = [];
  let current = '';

  const flushCurrent = () => {
    if (current.length > 0) {
      chunks.push(current);
      current = '';
    }
  };

  for (const line of lines) {
    const candidate = current ? `${current}\n${line}` : line;
    if (fits(candidate)) {
      current = candidate;
      continue;
    }
    flushCurrent();
    if (fits(line)) {
      current = line;
      continue;
    }
    const pieces = splitLongLineByPredicate(line, fits);
    for (let i = 0; i < pieces.length - 1; i++) {
      chunks.push(pieces[i]!);
    }
    current = pieces[pieces.length - 1] ?? '';
  }
  flushCurrent();
  return chunks.length > 0 ? chunks : [text];
}

/**
 * Splits Markdown into chunks that stay within a serializer's UTF-8 byte budget while
 * keeping fenced code blocks balanced across chunk boundaries.
 */
export function splitMarkdownBySerializerBudget(
  markdown: string,
  serialize: (candidate: string) => string,
  maxBytes: number,
): string[] {
  const fits = (candidate: string) => utf8ByteLength(serialize(candidate)) <= maxBytes;
  if (fits(markdown)) return [markdown];

  const lines = markdown.split('\n');
  const chunks: string[] = [];
  let currentLines: string[] = [];
  let activeFence: FenceState | null = null;

  const closingFenceLine = (state: FenceState) => state.marker.repeat(state.length);

  const renderCandidate = (candidateLines: string[], fenceAtEnd: FenceState | null): string => {
    if (!fenceAtEnd) return candidateLines.join('\n');
    return [...candidateLines, closingFenceLine(fenceAtEnd)].join('\n');
  };

  const commitChunk = (fenceAtEnd: FenceState | null) => {
    if (currentLines.length === 0) return;
    chunks.push(renderCandidate(currentLines, fenceAtEnd));
    currentLines = fenceAtEnd ? [fenceAtEnd.openerLine] : [];
  };

  for (const line of lines) {
    if (currentLines.length === 0 && chunks.length > 0 && !activeFence && line.trim() === '') {
      continue;
    }
    const { next: nextFence, isFenceLine } = updateFenceState(line, activeFence);
    const trialLines = [...currentLines, line];
    if (fits(renderCandidate(trialLines, nextFence))) {
      currentLines = trialLines;
      activeFence = nextFence;
      continue;
    }

    // Current chunk cannot absorb this line. Prefer flushing before starting a new heading/block.
    if (currentLines.length > 0 && !(activeFence && currentLines.length === 1 && currentLines[0] === activeFence.openerLine)) {
      commitChunk(activeFence);
      const retryLines = [...currentLines, line];
      if (fits(renderCandidate(retryLines, nextFence))) {
        currentLines = retryLines;
        activeFence = nextFence;
        continue;
      }
    }

    // Single line itself exceeds the budget: split it safely by code points while respecting open fence framing.
    if (isFenceLine) {
      // Unlikely oversized fence opener line; fall back to keeping it trimmed.
      const trimmedLine = truncateChars(line, 256);
      currentLines = [...currentLines, trimmedLine];
      activeFence = updateFenceState(trimmedLine, activeFence).next;
      continue;
    }

    const prefixLines = currentLines;
    const pieceFits = (piece: string) => fits(renderCandidate([...prefixLines, piece], nextFence));
    const pieces = splitLongLineByPredicate(line, pieceFits);
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]!;
      currentLines = [...currentLines, piece];
      activeFence = nextFence;
      if (i < pieces.length - 1) {
        commitChunk(activeFence);
      }
    }
  }

  if (currentLines.length > 0 && !(activeFence && currentLines.length === 1 && currentLines[0] === activeFence.openerLine)) {
    chunks.push(renderCandidate(currentLines, activeFence));
  }

  return chunks.length > 0 ? chunks : [markdown];
}

function formatPartTitle(baseTitle: string, partIndex: number, totalParts: number): string {
  if (totalParts <= 1) return baseTitle;
  const suffix = ` (${partIndex + 1}/${totalParts})`;
  const maxBase = Math.max(1, MAX_CARD_TITLE_CHARS - Array.from(suffix).length);
  return `${truncateChars(baseTitle, maxBase)}${suffix}`;
}

export function planFeishuDelivery(
  rawText: string,
  renderMode: FeishuSendRenderMode = 'auto',
  options: FeishuFormatOptions = {},
): FeishuDeliveryPlan {
  const maxRichBytes = options.maxRichContentBytes ?? DEFAULT_MAX_RICH_CONTENT_BYTES;
  const maxTextBytes = options.maxTextContentBytes ?? DEFAULT_MAX_TEXT_CONTENT_BYTES;
  const maxTables = options.maxTablesPerMarkdownElement ?? DEFAULT_MAX_TABLES_PER_MARKDOWN_ELEMENT;

  const normalized = renderMode === 'plain' ? rawText : normalizeFeishuMarkdown(rawText);
  const kind = classifyFeishuMessage(normalized, renderMode);

  if (kind === 'text') {
    const chunks = splitPlainTextByBudget(rawText, maxTextBytes);
    return {
      kind: 'text',
      title: null,
      template: null,
      segments: chunks.map(chunk => ({
        kind: 'text',
        msgType: 'text',
        content: serializeTextContent(chunk),
        fallbackText: chunk,
      })),
    };
  }

  if (kind === 'post_md') {
    const chunks = splitMarkdownBySerializerBudget(normalized, serializePostMdContent, maxRichBytes);
    return {
      kind: 'post_md',
      title: null,
      template: null,
      segments: chunks.map(chunk => ({
        kind: 'post_md',
        msgType: 'post',
        content: serializePostMdContent(chunk),
        fallbackText: chunk,
      })),
    };
  }

  const { title, body, template } = extractCardHeaderAndBody(normalized);
  // Reserve headroom for multi-part title suffix like " (10/10)".
  const sizingTitle = formatPartTitle(title, 9, 10);
  const chunks = splitMarkdownBySerializerBudget(
    body,
    candidate => serializeCardV2Content(sizingTitle, template, candidate, maxTables),
    maxRichBytes,
  );
  const totalParts = chunks.length;

  return {
    kind: 'card_v2',
    title,
    template,
    segments: chunks.map((chunk, index) => {
      const partTitle = formatPartTitle(title, index, totalParts);
      const fallbackText = index === 0 && !chunk.startsWith(title)
        ? `${partTitle}\n\n${chunk}`
        : totalParts > 1
          ? `${partTitle}\n\n${chunk}`
          : chunk;
      return {
        kind: 'card_v2',
        msgType: 'interactive',
        content: serializeCardV2Content(partTitle, template, chunk, maxTables),
        fallbackText,
      };
    }),
  };
}

/**
 * Returns true when a Feishu API error code represents a recoverable content/format/size
 * rejection for rich post or interactive card payloads (safe to fall back to plain text).
 */
export function isRecoverableRichFormatError(code: number): boolean {
  return code === 230001
    || code === 230025
    || code === 230099
    || (code >= 200000 && code < 201000);
}
