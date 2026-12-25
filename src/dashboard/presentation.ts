import type { BusinessTask, ProjectState, Task } from '../domain.js';
import { isSummaryExecutionEvent, type VisibleExecution } from '../execution-events.js';
import type { ActorOperationalView, BusinessRollupView } from './view-model.js';
import { classifyArtifactReference } from './artifacts.js';

export type DisplayTone = 'neutral' | 'ok' | 'warn' | 'info' | 'err';

export interface DisplayChip {
  readonly text: string;
  readonly tone: DisplayTone;
  readonly mono?: boolean;
}

export interface DisplayCommitRef {
  readonly repo: string | null;
  readonly branch: string | null;
  readonly sha: string;
  readonly shortSha: string;
  readonly note: string | null;
}

export interface DisplayIssueRef {
  readonly repo: string | null;
  readonly number: number;
  readonly url: string;
  readonly commentId: string | null;
  readonly label: string;
  readonly state: 'OPEN' | 'CLOSED' | null;
  readonly tags: string[];
}

export interface DisplayArtifactRef {
  readonly name: string;
  readonly rawPath: string;
  readonly relativePath: string | null;
  readonly readable: boolean;
}

export interface DisplayStructuredBlock {
  readonly title: string;
  readonly tone: 'neutral' | 'ok' | 'warn' | 'run' | 'err';
  readonly markdown: string;
}

export interface DisplayDeliverySummary {
  readonly goalOneLiner: string;
  readonly commits: DisplayCommitRef[];
  readonly codeStatusText: string;
  readonly testSummary: {
    readonly headline: string;
    readonly detail: string | null;
    readonly shortTag: string | null;
    readonly tone: DisplayTone;
  };
  readonly issue: DisplayIssueRef | null;
  readonly issueSummary: string | null;
  readonly cleanup: {
    readonly done: boolean;
    readonly label: string;
  };
  readonly nextStep: string;
  readonly caveat: string | null;
}

export interface TaskDisplayModel {
  readonly refKey: string | null;
  readonly moduleTag: string | null;
  readonly caseTags: string[];
  readonly shortTitle: string;
  readonly displayTitle: string;
  readonly roleLabel: string;
  readonly shortId: string;
  readonly oneLineSummary: string;
  readonly listChips: DisplayChip[];
  readonly blocks: DisplayStructuredBlock[];
  readonly fullReceiptMarkdown: string;
  readonly commits: DisplayCommitRef[];
  readonly issueRef: DisplayIssueRef | null;
  readonly artifacts: DisplayArtifactRef[];
}

export interface BusinessDisplayModel {
  readonly refKey: string | null;
  readonly moduleTag: string | null;
  readonly caseTags: string[];
  readonly shortTitle: string;
  readonly displayTitle: string;
  readonly shortId: string;
  readonly listSubtitle: string;
  readonly listChips: DisplayChip[];
  readonly delivery: DisplayDeliverySummary;
  readonly blocks: DisplayStructuredBlock[];
  readonly artifacts: DisplayArtifactRef[];
  readonly sourceKindLabel: string;
  readonly sourcePreview: string;
  readonly singleWorkerDeduped: boolean;
}

export type IssueLookupEntry = Pick<ProjectState['issues'][number], 'repository' | 'number' | 'title' | 'url'>;

export type IssueLookupMap = ReadonlyMap<string, IssueLookupEntry>;

const GITHUB_ISSUE_URL_RE = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)(?:#issuecomment-(\d+))?/gi;
const REPO_ISSUE_REF_RE = /\b([\w.-]+\/[\w.-]+)#(\d+)\b/g;
const STANDALONE_ISSUE_NUM_RE = /(?:Issue\s*|#)(\d{2,6})\b/i;
const CASE_TAG_RE = /\b([A-Z]\d{6})\b/g;
const FULL_SHA_RE = /\b([0-9a-f]{40})\b/g;
const FILE_MD_LINK_RE = /\[([^\]]+)\]\((file:\/\/\/[^)\s]+)\)/gi;
const BARE_FILE_URL_RE = /\b(file:\/\/\/[^\s)）"'<>]+)/gi;
const WINDOWS_TASK_PATH_RE = /\b([A-Za-z]:\\[^\s"'`<>）)]+\.(?:md|markdown|txt|log|json|yaml|yml|diff|patch|csv|tsv|png|jpe?g|gif|webp|image))/gi;

const GENERIC_USER_COMMAND_RE = /^(?:这个缺陷|这个\s*bug|该缺陷|这个\s*issue|该\s*issue|请)?\s*(?:帮我)?\s*(?:核对|核查|定位|修复|排查|看一?下|处理|分析|解决|同步修复|跟进)+(?:\s*(?:一?下|这个|该|bug|缺陷|问题|issue))+(?:\s*目前测试有最新评论.*)?$/i;

export function buildIssueLookup(issues: readonly IssueLookupEntry[]): IssueLookupMap {
  const map = new Map<string, IssueLookupEntry>();
  for (const issue of issues) {
    map.set(`${issue.repository.toLowerCase()}#${issue.number}`, issue);
    if (!map.has(`#${issue.number}`)) {
      map.set(`#${issue.number}`, issue);
    }
  }
  return map;
}

export function formatShortId(id: string): string {
  const trimmed = id.trim();
  if (trimmed.length <= 24) return trimmed;
  if (trimmed.startsWith('business:')) {
    const hash = trimmed.slice('business:'.length);
    if (hash.length > 12) return `biz:${hash.slice(0, 6)}…${hash.slice(-4)}`;
  }
  return `${trimmed.slice(0, 8)}…${trimmed.slice(-4)}`;
}

function truncateClean(text: string, maxLen: number): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLen) return compact;
  const slice = compact.slice(0, maxLen);
  const boundary = Math.max(
    slice.lastIndexOf('，'),
    slice.lastIndexOf('。'),
    slice.lastIndexOf('；'),
    slice.lastIndexOf('、'),
    slice.lastIndexOf(' '),
  );
  const cut = boundary > Math.floor(maxLen * 0.62) ? slice.slice(0, boundary) : slice;
  return cut.replace(/[，。；、,.;:：(\[（【《\-—]+$/u, '').trim() + '…';
}

function extractCaseTags(...texts: (string | null | undefined)[]): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const match of text.matchAll(CASE_TAG_RE)) {
      const code = match[1];
      if (code && !seen.has(code)) {
        seen.add(code);
        found.push(code);
      }
    }
  }
  return found.slice(0, 6);
}

interface ParsedTitleParts {
  refKey: string | null;
  repo: string | null;
  issueNumber: number | null;
  moduleTag: string | null;
  caseTags: string[];
  shortTitle: string;
}

function stripLeadingTags(raw: string): { moduleTag: string | null; rest: string } {
  let rest = raw.trim();
  const brackets: string[] = [];
  while (true) {
    const m = /^[\[【]([^\]】]{1,24})[\]】]\s*/.exec(rest);
    if (!m) break;
    const tag = m[1]!.trim();
    rest = rest.slice(m[0].length).trim();
    if (/^v\d+\.\d+/i.test(tag)) continue;
    if (/专项修单|缺陷闭环|当前阶段|严格边界|第一闸|第二闸|只读调查/.test(tag)) continue;
    brackets.push(tag);
  }
  const moduleTag = brackets.length ? brackets.slice(0, 2).join(' · ') : null;
  return { moduleTag, rest };
}

function cleanTitleText(raw: string): string {
  let text = raw
    .replace(/\r\n/g, '\n')
    // Strip markdown bold / inline code markers in titles
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .trim();

  // Remove trailing case-tag parenthetical like （B130085、B130106） or (B090025) when already extracted into chips
  text = text.replace(/[（(]\s*[A-Z]\d{6}(?:[、,，/\s]+[A-Z]\d{6})*\s*[）)]\s*$/u, '').trim();
  text = text.replace(/[：:]\s*[A-Z]\d{6}(?:[、,，/\s]+[A-Z]\d{6})*\s*$/u, '').trim();
  // Strip outer book-title or quote wrappers
  text = text.replace(/^[《「『"']+|["'』」》]+$/gu, '').trim();
  return truncateClean(text, 120);
}

function parseIssueRefFromTexts(texts: (string | null | undefined)[]): { repo: string | null; number: number | null; url: string | null; commentId: string | null } {
  let repo: string | null = null;
  let number: number | null = null;
  let url: string | null = null;
  let commentId: string | null = null;

  for (const text of texts) {
    if (!text) continue;
    GITHUB_ISSUE_URL_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = GITHUB_ISSUE_URL_RE.exec(text)) !== null) {
      const mRepo = m[1] ?? null;
      const mNum = m[2] ? Number(m[2]) : null;
      const mComment = m[3] ? `issuecomment-${m[3]}` : null;
      if (!url || (mComment && !commentId)) {
        repo = mRepo ?? repo;
        number = mNum ?? number;
        url = m[0];
        commentId = mComment ?? commentId;
      }
    }
  }

  if (number === null) {
    for (const text of texts) {
      if (!text) continue;
      REPO_ISSUE_REF_RE.lastIndex = 0;
      const m = REPO_ISSUE_REF_RE.exec(text);
      if (m) {
        repo = m[1] ?? null;
        number = Number(m[2]);
        break;
      }
    }
  }

  if (number === null) {
    for (const text of texts) {
      if (!text) continue;
      const m = STANDALONE_ISSUE_NUM_RE.exec(text);
      if (m) {
        number = Number(m[1]);
        break;
      }
    }
  }

  if (!url && repo && number !== null) {
    url = `https://github.com/${repo}/issues/${number}`;
  }

  return { repo, number, url, commentId };
}

function extractCoreSubjectFromPrompt(rawText: string): string {
  const normalized = rawText.replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';

  // Pattern 1: "业务任务：GitHub Issue org/repo#785（<subject>）"
  const bizParen = /^业务任务[：:]\s*(?:GitHub\s*Issue\s*)?(?:[\w.-]+\/[\w.-]+)?#\d+\s*[（(]([^）)\n]+)[）)]/i.exec(normalized);
  if (bizParen?.[1]) return bizParen[1].trim();

  // Pattern 2: "《<subject>》" inside dispatch prompts like "负责 GitHub Issue ...（https://...，《[B13]...》）的端到端缺陷处理"
  const bookQuote = /《([^》\n]{4,180})》/.exec(normalized);
  if (bookQuote?.[1]) return bookQuote[1].trim();

  // Strip boilerplate header lines and stale phase / gate / constraint sections
  const lines = normalized.split('\n').map(line => line.trim()).filter(Boolean);
  const cleanedLines: string[] = [];
  for (const line of lines) {
    if (/^【(?:专项修单|当前阶段|严格边界|第一闸|第二闸|特殊约束|阶段要求|严禁)/.test(line)) break;
    if (/^[-*]\s*(?:来源消息|特殊约束|当前阶段|下一步|严禁)[：:]/.test(line)) continue;
    if (/^【[^】]+】$/.test(line)) continue;
    cleanedLines.push(line);
  }

  const first = (cleanedLines[0] ?? lines[0] ?? '')
    .replace(/^【[^】]+】\s*/g, '')
    .replace(/^业务任务[：:]\s*/i, '')
    .replace(/^负责\s*(?:GitHub\s*)?Issue\s*(?:[\w.-]+\/[\w.-]+)?#?\d+\s*/i, '')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[（(]\s*[）)]/g, ' ')
    .replace(/的端到端缺陷(?:处理|调查与评估|修复|闭环)[。.!！]?$/u, '')
    .replace(/\s+/g, ' ')
    .trim();

  return first;
}

function extractTitleParts(
  rawSourceText: string,
  extraContextTexts: (string | null | undefined)[],
  issueLookup: IssueLookupMap,
  explicitIssue?: { repository: string; number: number; title: string; url: string } | null,
): ParsedTitleParts {
  const issueHint = explicitIssue
    ? { repo: explicitIssue.repository, number: explicitIssue.number, url: explicitIssue.url, commentId: null }
    : parseIssueRefFromTexts([rawSourceText, ...extraContextTexts]);

  const refKey = issueHint.number !== null ? `#${issueHint.number}` : null;
  const lookupHit = explicitIssue
    ?? (issueHint.repo && issueHint.number !== null ? issueLookup.get(`${issueHint.repo.toLowerCase()}#${issueHint.number}`) : null)
    ?? (issueHint.number !== null ? issueLookup.get(`#${issueHint.number}`) : null)
    ?? null;

  const extractedSubject = extractCoreSubjectFromPrompt(rawSourceText);
  const useLookupTitle = Boolean(
    lookupHit?.title && (
      !extractedSubject
      || GENERIC_USER_COMMAND_RE.test(extractedSubject)
      || extractedSubject.length < 10
      || /^https?:\/\//i.test(rawSourceText.trim())
    ),
  );

  const chosenRaw = useLookupTitle && lookupHit
    ? lookupHit.title
    : (extractedSubject || lookupHit?.title || rawSourceText);

  const { moduleTag, rest } = stripLeadingTags(chosenRaw);
  const caseTags = extractCaseTags(chosenRaw, rawSourceText, lookupHit?.title, ...extraContextTexts);
  const cleaned = cleanTitleText(rest || chosenRaw);

  // If the cleaned title still starts with redundant "#785 " or "GitHub Issue ...#785 ", strip it since refKey carries it cleanly
  const dedupedShort = refKey
    ? cleaned.replace(new RegExp(`^(?:GitHub\\s*Issue\\s*)?(?:[\\w.-]+\\/[\\w.-]+)?${refKey.replace('#', '#')}\\s*[：:·—-]?\\s*`, 'i'), '').trim() || cleaned
    : cleaned;

  return {
    refKey,
    repo: issueHint.repo ?? lookupHit?.repository ?? null,
    issueNumber: issueHint.number,
    moduleTag,
    caseTags,
    shortTitle: dedupedShort || truncateClean(rawSourceText, 78),
  };
}

function extractCommits(references: readonly string[], texts: (string | null | undefined)[]): DisplayCommitRef[] {
  const map = new Map<string, DisplayCommitRef>();

  const upsert = (sha: string, repo: string | null, branch: string | null, note: string | null) => {
    const key = sha.slice(0, 7).toLowerCase();
    const existing = map.get(key);
    if (!existing) {
      map.set(key, { repo, branch, sha, shortSha: sha.slice(0, 7), note });
      return;
    }
    map.set(key, {
      repo: existing.repo ?? repo,
      branch: existing.branch ?? branch,
      sha: sha.length > existing.sha.length ? sha : existing.sha,
      shortSha: existing.shortSha,
      note: existing.note ?? note,
    });
  };

  // Priority 1: structured deliveryReferences like "OpenTest-Plugins-Internal feature/v2.5.0 commit 51bad8b..."
  for (const ref of references) {
    const structured = /^([\w.-]+)\s+([\w./-]+)\s+commit\s+([0-9a-f]{7,40})\b/i.exec(ref.trim());
    if (structured) {
      upsert(structured[3]!, structured[1]!, structured[2]!, null);
      continue;
    }
    FULL_SHA_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = FULL_SHA_RE.exec(ref)) !== null) {
      upsert(m[1]!, null, null, null);
    }
  }

  // Priority 2: prose mentions in summaries / final answers
  for (const text of texts) {
    if (!text) continue;
    const branchMatch = /\b(feature\/[\w.-]+|main|master|release\/[\w.-]+|hotfix\/[\w.-]+)\b/.exec(text);
    const defaultBranch = branchMatch?.[1] ?? null;

    // Pattern like "OpenTest（1fe3846c2）" or "OpenTest-Plugins-Internal feature/v2.5.0（51bad8b）"
    const pairedRe = /\b(OpenTest(?:-[\w-]+)?)\s*(?:(feature\/[\w.-]+|main|release\/[\w.-]+)\s*)?[（(]([0-9a-f]{7,40})[）)]/g;
    let pm: RegExpExecArray | null;
    while ((pm = pairedRe.exec(text)) !== null) {
      upsert(pm[3]!, pm[1]!, pm[2] ?? defaultBranch, null);
    }

    FULL_SHA_RE.lastIndex = 0;
    let fm: RegExpExecArray | null;
    while ((fm = FULL_SHA_RE.exec(text)) !== null) {
      upsert(fm[1]!, null, defaultBranch, null);
    }
  }

  return [...map.values()].slice(0, 6);
}

function extractArtifacts(
  dataDir: string | null | undefined,
  references: readonly string[],
  texts: (string | null | undefined)[],
): DisplayArtifactRef[] {
  const seen = new Set<string>();
  const result: DisplayArtifactRef[] = [];

  const pushRaw = (rawPath: string, preferredName?: string) => {
    const trimmed = rawPath.trim().replace(/[。.,;；）)]+$/, '');
    if (!trimmed) return;
    if (/^https?:\/\//i.test(trimmed)) return;
    const info = classifyArtifactReference(dataDir, trimmed);
    const dedupeKey = info.relativePath ?? info.normalizedPath.toLowerCase();
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    result.push({
      name: preferredName?.trim() || info.name,
      rawPath: info.relativePath ? info.relativePath : info.normalizedPath,
      relativePath: info.relativePath,
      readable: info.readable,
    });
  };

  for (const ref of references) {
    if (/^https?:\/\//i.test(ref) || /\bcommit\s+[0-9a-f]{7,40}\b/i.test(ref)) continue;
    if (/[\\/]/.test(ref) || /^file:\/\//i.test(ref)) {
      pushRaw(ref);
    }
  }

  for (const text of texts) {
    if (!text) continue;
    FILE_MD_LINK_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = FILE_MD_LINK_RE.exec(text)) !== null) {
      pushRaw(m[2]!, m[1]!);
    }
    BARE_FILE_URL_RE.lastIndex = 0;
    while ((m = BARE_FILE_URL_RE.exec(text)) !== null) {
      pushRaw(m[1]!);
    }
    WINDOWS_TASK_PATH_RE.lastIndex = 0;
    while ((m = WINDOWS_TASK_PATH_RE.exec(text)) !== null) {
      pushRaw(m[1]!);
    }
  }

  return result.slice(0, 16);
}

function extractIssueDetails(
  issueHint: { repo: string | null; number: number | null; url: string | null; commentId: string | null },
  texts: (string | null | undefined)[],
): { issue: DisplayIssueRef | null; summary: string | null } {
  if (issueHint.number === null || !issueHint.url) {
    return { issue: null, summary: null };
  }
  const combined = texts.filter(Boolean).join('\n');
  const tags: string[] = [];
  if (/\bneeds-qa\b/i.test(combined)) tags.push('needs-qa');
  if (
    /(?:添加|加上|新增|保留|带有)[^，。；\n]{0,10}`?ready-for-agent`?/i.test(combined)
    && !/(?:移除|删除|摘除|清除|去掉|原无|无)[^，。；\n]{0,12}`?ready-for-agent`?/i.test(combined)
  ) {
    tags.push('ready-for-agent');
  }

  const state: 'OPEN' | 'CLOSED' | null = /保持\s*(?:OPEN|打开)|保打开/i.test(combined)
    ? 'OPEN'
    : /已关闭\s*Issue|closed/i.test(combined)
      ? 'CLOSED'
      : 'OPEN';

  const label = issueHint.commentId
    ? `#${issueHint.number} · 回执评论`
    : `#${issueHint.number}`;

  let summary: string | null = null;
  if (issueHint.commentId) {
    summary = /脱敏回执|脱敏回复/.test(combined)
      ? `已发布脱敏回执${state === 'OPEN' ? ' · 保持 OPEN' : ''}`
      : '已回写 Issue 评论';
  } else if (/第一闸|只读调查/.test(combined)) {
    summary = '只读调查阶段，尚未回写 Issue';
  }

  return {
    issue: {
      repo: issueHint.repo,
      number: issueHint.number,
      url: issueHint.url,
      commentId: issueHint.commentId,
      label,
      state,
      tags,
    },
    summary,
  };
}

function extractTestAndCaveat(
  texts: (string | null | undefined)[],
  isDelivered: boolean,
  isRunning: boolean,
): {
  testSummary: DisplayDeliverySummary['testSummary'];
  caveat: string | null;
} {
  const combined = texts.filter(Boolean).join('\n');
  const highlights: string[] = [];
  const shortParts: string[] = [];

  const backendMatch = /后端[^，。；\n]{0,16}?(\d+)\s*项\s*0\s*失败/.exec(combined);
  if (backendMatch) {
    highlights.push(`后端 ${backendMatch[1]}/${backendMatch[1]}`);
    shortParts.push(`后端 ${backendMatch[1]}`);
  }

  const frontendMatch = /前端[^，。；\n]{0,16}?(\d+)\s*项?(?:用例)?全(?:绿|通过)/.exec(combined);
  if (frontendMatch) {
    highlights.push(`前端 ${frontendMatch[1]}/${frontendMatch[1]}`);
    shortParts.push(`前端 ${frontendMatch[1]}`);
  }

  const ratioMatches = [...combined.matchAll(/(?:单测|复测|压测|删查)[^0-9\n]{0,8}(\d+\/\d+)/g)];
  for (const rm of ratioMatches) {
    const val = rm[1]!;
    if (!highlights.some(h => h.includes(val))) {
      const prefix = rm[0].includes('压测') || rm[0].includes('删查') ? '并发压测' : '单测';
      highlights.push(`${prefix} ${val}`);
      if (shortParts.length < 2) shortParts.push(`${prefix} ${val}`);
    }
  }

  const realCases = extractCaseTags(combined);
  if (/实机[^，。；\n]{0,20}全绿|实机复测(?:通过|全绿)|双语[^，。；\n]{0,10}实机/.test(combined)) {
    const caseLabel = realCases.length ? `实机 ${realCases.slice(0, 2).join('/')} 全绿` : '实机复测全绿';
    highlights.push(caseLabel);
    shortParts.push('实机');
  } else if (/正反向实机复测|实机复测/.test(combined)) {
    highlights.push(realCases.length ? `实机 ${realCases[0]} 复测完成` : '实机复测完成');
    shortParts.push('实机');
  }

  // Detect honest disclosures / BLOCKED caveats
  let caveat: string | null = null;
  const blockedMatch = /(?:并如实披露|如实披露|同步披露|注意[：:])([^）)。\n]{6,120})/.exec(combined)
    ?? /([A-Z]\d{6}[^，。；\n]{0,40}BLOCKED[^，。；\n]{0,30})/i.exec(combined);
  if (blockedMatch) {
    caveat = blockedMatch[1]!.trim();
  }

  if (highlights.length > 0) {
    const headline = highlights.slice(0, 3).join(' · ');
    const shortTag = caveat
      ? `${shortParts[0] ?? '验证'} · 含披露`
      : `${shortParts.slice(0, 2).join(' · ')} ✓`;
    return {
      testSummary: {
        headline,
        detail: caveat ? `已披露边界：${caveat}` : null,
        shortTag,
        tone: caveat ? 'warn' : 'ok',
      },
      caveat,
    };
  }

  if (isDelivered) {
    return {
      testSummary: {
        headline: /全量单测|复测/.test(combined) ? '单测与实机复测全通过' : '已完成验证并正式交付',
        detail: null,
        shortTag: '验证 ✓',
        tone: caveat ? 'warn' : 'ok',
      },
      caveat,
    };
  }

  if (isRunning) {
    return {
      testSummary: {
        headline: /第一闸|只读调查/.test(combined) ? '第一闸只读调查中' : '任务推进中，待执行验证',
        detail: null,
        shortTag: /第一闸|只读调查/.test(combined) ? '第一闸调查中' : '推进中',
        tone: 'info',
      },
      caveat,
    };
  }

  return {
    testSummary: {
      headline: '尚无验证计数记录',
      detail: null,
      shortTag: null,
      tone: 'neutral',
    },
    caveat,
  };
}

function extractCleanupStatus(texts: (string | null | undefined)[], isDelivered: boolean): { done: boolean; label: string } {
  const combined = texts.filter(Boolean).join('\n');
  if (/(?:临时)?(?:独立)?工作树.*?(?:彻底)?(?:清理|回收|移除)|隔离实例.*?清场|测试实例.*?(?:彻底)?(?:清理|释放)/.test(combined)) {
    return { done: true, label: '临时工作树、分支与隔离测试实例已彻底清理' };
  }
  if (/未修改(?:业务)?代码|仅允许执行只读调查|只读模式/.test(combined)) {
    return { done: true, label: '只读边界运行，未修改代码或遗留临时环境' };
  }
  if (isDelivered) {
    return { done: true, label: '任务已正式收口归档' };
  }
  return { done: false, label: '执行中或待收口，尚未执行最终清场' };
}

function deriveNextStep(input: {
  rollup: BusinessRollupView;
  lifecycle: BusinessTask['lifecycle'];
  issue: DisplayIssueRef | null;
  combinedText: string;
  guidanceHeadline: string | null;
  nextReminderText: string | null;
  caveat: string | null;
}): string {
  if (input.rollup.status === 'attention') {
    return input.guidanceHeadline
      ? `前往外部群处置：${input.guidanceHeadline}`
      : '等待人工审批或回复后继续推进';
  }
  if (input.rollup.status === 'failed') {
    return '查看异常诊断与实时日志，并在外部群确认恢复方式';
  }
  if (input.lifecycle.kind === 'historical') {
    if (input.lifecycle.outcome === 'terminated') {
      return '任务已终止归档，无需继续推进';
    }
    if (input.issue?.tags.includes('needs-qa')) {
      const suffix = input.caveat ? '（留意已披露边界）' : '';
      return `等待 QA 按 needs-qa 复测后关闭 Issue #${input.issue.number}${suffix}`;
    }
    const waitMatch = /等待([^，。；\n]{4,45})/.exec(input.combinedText);
    if (waitMatch) {
      return `等待${waitMatch[1]!.trim()}`;
    }
    return '已正式交付归档，无待办动作';
  }
  if (input.rollup.subLabel === '待验收归档') {
    return '子 Worker 已完工，等待项目协调者确认验收并归档';
  }
  if (input.rollup.subLabel === '待派发') {
    return '等待项目协调者评估并派发执行 Worker';
  }
  if (input.nextReminderText) {
    return `定时唤醒继续：${truncateClean(input.nextReminderText, 48)}`;
  }
  if (input.rollup.status === 'running') {
    if (/第一闸|只读调查/.test(input.combinedText)) {
      return '等待 Worker 输出第一闸根因与方案报告后提交开工确认';
    }
    return 'Worker 正在推进执行，可切至实时日志流跟进进展';
  }
  return input.rollup.note || '等待协调者或外部输入推进';
}

/**
 * Parse a structured Worker receipt or summary into Structured Block Layout slots
 * instead of rendering an unbroken wall of prose.
 */
export function extractStructuredBlocks(
  markdownText: string,
  fallbackTitle: string,
  defaultTone: DisplayStructuredBlock['tone'] = 'neutral',
): DisplayStructuredBlock[] {
  const normalized = markdownText.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  const blocks: DisplayStructuredBlock[] = [];
  const lines = normalized.split('\n');

  // Pattern A: numbered or bulleted items with bold lead-in like "1. **变基与复测**：..." or "- **变基复测与推送**：..."
  const leadItemRe = /^(?:\d+\.\s+|[-*]\s+)\*\*([^*]{2,32})\*\*[：:\s]*(.+)$/;
  let currentBlock: { title: string; lines: string[]; tone: DisplayStructuredBlock['tone'] } | null = null;
  const preambleLines: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^#{1,4}\s+/.test(trimmed)) {
      // Skip purely organizational headings like "### 收口结果（measured）" when followed by structured items
      continue;
    }
    const m = leadItemRe.exec(trimmed);
    if (m) {
      if (currentBlock) {
        blocks.push({ title: currentBlock.title, tone: currentBlock.tone, markdown: currentBlock.lines.join('\n') });
      }
      const title = m[1]!.replace(/`([^`]+)`/g, '$1').trim();
      const body = m[2]!.trim();
      const sanitizedForWarn = (title + ' ' + body)
        .replace(/\b0\s*(?:项|个)?\s*(?:失败|异常|报错|errors?|failures?)/gi, '')
        .replace(/零(?:失败|异常|报错)/g, '');
      const tone: DisplayStructuredBlock['tone'] = /阻塞|风险|失败|异常|BLOCKED|披露/i.test(sanitizedForWarn)
        ? 'warn'
        : /推送|直推|复测|验证|清理|清场|回执|回写|交付|通过|全绿|评论|核实|核验|边界/i.test(title + body)
          ? 'ok'
          : defaultTone;
      currentBlock = { title, lines: [body], tone };
    } else if (currentBlock) {
      currentBlock.lines.push(trimmed);
    } else {
      preambleLines.push(trimmed);
    }
  }
  if (currentBlock) {
    blocks.push({ title: currentBlock.title, tone: currentBlock.tone, markdown: currentBlock.lines.join('\n') });
  }

  if (blocks.length >= 2) {
    return blocks.slice(0, 6);
  }

  // Pattern B: Chinese sentence / semicolon summary from completion ledger
  // e.g. "已完成双闸确认与全量收口：..."
  const colonIdx = normalized.indexOf('：');
  if (colonIdx > 4 && colonIdx < 48 && !normalized.includes('\n')) {
    const lead = normalized.slice(0, colonIdx).trim();
    const body = normalized.slice(colonIdx + 1).trim();
    const parts = body.split(/[，,]\s*/).filter(Boolean);
    if (parts.length >= 3) {
      return [
        {
          title: truncateClean(lead, 24),
          tone: /BLOCKED|失败|异常|披露/i.test(body) ? 'warn' : defaultTone,
          markdown: parts.map(item => `- ${item.replace(/[。.]$/, '')}`).join('\n'),
        },
      ];
    }
  }

  return [
    {
      title: fallbackTitle,
      tone: /BLOCKED|失败|异常|报错/i.test(normalized) ? 'warn' : defaultTone,
      markdown: normalized,
    },
  ];
}

function deriveWorkerRoleLabel(input: {
  role: 'coordinator' | 'worker' | null;
  status: ActorOperationalView['status'];
  formalCompletion: 'open' | 'delivered' | 'terminated';
  promptText: string;
  receiptText: string;
  hasCommits: boolean;
}): string {
  if (input.role === 'coordinator') return '项目协调者';
  if (input.formalCompletion === 'delivered') {
    if (!input.hasCommits && /排查评论|根因调查|调查/.test(input.receiptText)) return '只读排查与评论收口';
    if (!input.hasCommits && /未修改代码|起源核实|核对/.test(input.receiptText)) return '核实复测与回复收口';
    if (/双仓/.test(input.receiptText)) return '双仓修复与实机收口';
    return '缺陷修复与收口交付';
  }
  if (input.formalCompletion === 'terminated') return '已终止执行代理';
  if (input.status === 'attention') return '等待人工介入';
  if (input.status === 'failed') return '执行异常中断';
  if (input.status === 'running') {
    if (/第一闸|只读调查/.test(input.promptText) && !/第二闸|直推|变基/.test(input.receiptText)) {
      return '第一闸 · 只读根因调查';
    }
    return '执行推进中';
  }
  return '执行代理';
}

function sanitizeEventPreview(
  text: string | null | undefined,
  kind: VisibleExecution['kind'] | null | undefined,
): string {
  const raw = (text ?? '').trim();
  if (!raw) return '';
  if (kind !== undefined && kind !== null && !isSummaryExecutionEvent({ kind, text: raw })) {
    return '';
  }
  // Fallback for direct callers without event kind: drop noisy shell prologue lines from summaries
  if (kind == null && /^\$\s*(?:\$ErrorActionPreference\s*=|Set-StrictMode|Write-Host\s*"===|Write-Output\s*"===)/i.test(raw)) {
    return '';
  }
  return raw;
}

function formatOneLineSummary(raw: string): string {
  return truncateClean(
    raw
      .replace(/^#{1,4}\s+/gm, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1'),
    120,
  );
}

function resolveBlockStyle(
  status: ActorOperationalView['status'],
  formalCompletion: 'open' | 'delivered' | 'terminated',
): { defaultTone: DisplayStructuredBlock['tone']; fallbackTitle: string } {
  const defaultTone: DisplayStructuredBlock['tone'] = status === 'failed'
    ? 'err'
    : status === 'attention'
      ? 'warn'
      : status === 'running'
        ? 'run'
        : formalCompletion === 'delivered'
          ? 'ok'
          : 'neutral';
  const fallbackTitle = status === 'attention'
    ? '需人工介入说明'
    : status === 'failed'
      ? '异常原因'
      : formalCompletion === 'delivered'
        ? '交付收口摘要'
        : status === 'running'
          ? '当前进展'
          : '最近动态';
  return { defaultTone, fallbackTitle };
}

export function buildTaskDisplayModel(input: {
  task: Task;
  role: 'coordinator' | 'worker' | null;
  projectName?: string | null;
  operational: ActorOperationalView;
  formalCompletion: 'open' | 'delivered' | 'terminated';
  completionSummary: string | null;
  deliveryReferences: readonly string[];
  latestEventText: string | null;
  latestEventLabel: string | null;
  latestEventKind?: VisibleExecution['kind'] | null;
  waitingReason: string | null;
  nextReminderText: string | null;
  issueLookup: IssueLookupMap;
  explicitIssue?: { repository: string; number: number; title: string; url: string } | null;
  dataDir?: string | null;
}): TaskDisplayModel {
  const cleanedLatestEvent = sanitizeEventPreview(input.latestEventText, input.latestEventKind);
  const { defaultTone: blockDefaultTone, fallbackTitle: blockFallbackTitle } = resolveBlockStyle(
    input.operational.status,
    input.formalCompletion,
  );

  if (input.role === 'coordinator') {
    const projectName = input.projectName?.trim() || null;
    const coordinatorTitle = projectName ? `${projectName} · 项目协调者` : '项目协调者';
    const receiptMarkdown = (cleanedLatestEvent || input.waitingReason || '').trim();
    const primaryBlockSource = input.operational.guidance?.prompt
      || receiptMarkdown
      || (input.nextReminderText ? `定时唤醒：${input.nextReminderText}` : '');
    const blocks = extractStructuredBlocks(primaryBlockSource, blockFallbackTitle, blockDefaultTone);
    const oneLineSource = input.operational.guidance?.prompt
      || cleanedLatestEvent
      || input.waitingReason
      || (input.nextReminderText ? `定时唤醒：${input.nextReminderText}` : '')
      || input.operational.subLabel.trim()
      || '常驻值守';

    return {
      refKey: null,
      moduleTag: null,
      caseTags: [],
      shortTitle: coordinatorTitle,
      displayTitle: coordinatorTitle,
      roleLabel: '项目协调者',
      shortId: formatShortId(input.task.id),
      oneLineSummary: formatOneLineSummary(oneLineSource),
      listChips: [],
      blocks,
      fullReceiptMarkdown: receiptMarkdown,
      commits: [],
      issueRef: null,
      artifacts: [],
    };
  }

  const promptText = input.task.source.prompt;
  const receiptMarkdown = (
    (cleanedLatestEvent && cleanedLatestEvent.length >= (input.completionSummary?.length ?? 0)
      ? cleanedLatestEvent
      : input.completionSummary)
    || cleanedLatestEvent
    || input.completionSummary
    || input.waitingReason
    || ''
  ).trim();

  const titleParts = extractTitleParts(
    promptText,
    [input.completionSummary, cleanedLatestEvent || null, ...input.deliveryReferences],
    input.issueLookup,
    input.explicitIssue ?? null,
  );

  const displayTitle = titleParts.refKey
    ? `${titleParts.refKey} ${titleParts.shortTitle}`
    : titleParts.shortTitle;

  const issueHint = parseIssueRefFromTexts([
    ...input.deliveryReferences,
    receiptMarkdown,
    input.completionSummary,
    promptText,
    input.explicitIssue?.url,
  ]);
  const { issue: issueRef } = extractIssueDetails(issueHint, [
    ...input.deliveryReferences,
    receiptMarkdown,
    input.completionSummary,
  ]);

  const commits = extractCommits(input.deliveryReferences, [input.completionSummary, receiptMarkdown]);
  const artifacts = extractArtifacts(input.dataDir, input.deliveryReferences, [receiptMarkdown, input.completionSummary]);
  const { testSummary } = extractTestAndCaveat(
    [input.completionSummary, receiptMarkdown],
    input.formalCompletion === 'delivered',
    input.operational.status === 'running',
  );

  const roleLabel = deriveWorkerRoleLabel({
    role: input.role,
    status: input.operational.status,
    formalCompletion: input.formalCompletion,
    promptText,
    receiptText: receiptMarkdown || input.completionSummary || '',
    hasCommits: commits.length > 0,
  });

  const primaryBlockSource = input.operational.guidance?.prompt
    || receiptMarkdown
    || (input.nextReminderText ? `定时唤醒：${input.nextReminderText}` : '');

  const blocks = extractStructuredBlocks(primaryBlockSource, blockFallbackTitle, blockDefaultTone);

  const oneLineSource = input.operational.guidance?.prompt
    || input.completionSummary
    || cleanedLatestEvent
    || input.waitingReason
    || (input.nextReminderText ? `定时唤醒：${input.nextReminderText}` : '')
    || input.operational.subLabel;

  const oneLineSummary = formatOneLineSummary(oneLineSource);

  const listChips: DisplayChip[] = [];
  if (commits[0]) {
    const prefix = commits[0].branch ? `${commits[0].branch}@` : '';
    const extra = commits.length > 1 ? ` +${commits.length - 1}` : '';
    listChips.push({ text: `${prefix}${commits[0].shortSha}${extra}`, tone: 'ok', mono: true });
  }
  if (testSummary.shortTag) {
    listChips.push({ text: testSummary.shortTag, tone: testSummary.tone });
  }
  if (issueRef?.tags.includes('needs-qa')) {
    listChips.push({ text: 'needs-qa', tone: 'neutral' });
  }

  return {
    refKey: titleParts.refKey,
    moduleTag: titleParts.moduleTag,
    caseTags: titleParts.caseTags,
    shortTitle: titleParts.shortTitle,
    displayTitle,
    roleLabel,
    shortId: formatShortId(input.task.id),
    oneLineSummary,
    listChips: listChips.slice(0, 3),
    blocks,
    fullReceiptMarkdown: receiptMarkdown,
    commits,
    issueRef,
    artifacts,
  };
}

export function buildBusinessDisplayModel(input: {
  business: BusinessTask;
  rollup: BusinessRollupView;
  workers: readonly {
    id: string;
    operational: ActorOperationalView;
    formalCompletion: 'open' | 'delivered' | 'terminated';
    completionSummary: string | null;
    deliveryReferences: readonly string[];
    latestEventText: string | null;
    nextReminderText: string | null;
    display: TaskDisplayModel;
  }[];
  issueLookup: IssueLookupMap;
  dataDir?: string | null;
}): BusinessDisplayModel {
  const { business, rollup, workers } = input;
  const rawSourceText = business.source.kind === 'issue' ? business.source.title : business.source.text;
  const explicitIssue = business.source.kind === 'issue'
    ? { repository: business.source.repository, number: business.source.number, title: business.source.title, url: business.source.url }
    : null;

  const lifecycleSummary = business.lifecycle.summary?.trim() ?? '';
  const nonPlaceholderSummary = lifecycleSummary && lifecycleSummary !== 'Registered by coordinator'
    ? lifecycleSummary
    : '';

  const workerTexts = workers.flatMap(w => [w.completionSummary, w.latestEventText, w.display.fullReceiptMarkdown]);
  const allRefs = workers.flatMap(w => [...w.deliveryReferences]);

  const titleParts = extractTitleParts(
    rawSourceText,
    [nonPlaceholderSummary, ...workerTexts, ...allRefs],
    input.issueLookup,
    explicitIssue,
  );

  // If the manual intake text is only a generic command like "帮我定位修复这个bug" and the
  // linked Worker extracted a richer issue title from its dispatch prompt, adopt the richer subject.
  const matchingWorkerTitle = workers.find(w =>
    w.display.shortTitle.length > titleParts.shortTitle.length + 4
    && (!titleParts.refKey || !w.display.refKey || w.display.refKey === titleParts.refKey),
  );
  const effectiveShortTitle = (
    (GENERIC_USER_COMMAND_RE.test(titleParts.shortTitle) || /^https?:\/\//i.test(rawSourceText.trim()))
    && matchingWorkerTitle
  )
    ? matchingWorkerTitle.display.shortTitle
    : titleParts.shortTitle;

  const effectiveModuleTag = titleParts.moduleTag ?? matchingWorkerTitle?.display.moduleTag ?? null;
  const effectiveCaseTags = titleParts.caseTags.length > 0
    ? titleParts.caseTags
    : (matchingWorkerTitle?.display.caseTags ?? []);

  const displayTitle = titleParts.refKey
    ? `${titleParts.refKey} ${effectiveShortTitle}`
    : effectiveShortTitle;

  const issueHint = parseIssueRefFromTexts([
    ...allRefs,
    nonPlaceholderSummary,
    ...workerTexts,
    explicitIssue?.url,
    rawSourceText,
  ]);
  const { issue, summary: issueSummary } = extractIssueDetails(issueHint, [
    ...allRefs,
    nonPlaceholderSummary,
    ...workerTexts,
  ]);

  const commits = extractCommits(allRefs, [nonPlaceholderSummary, ...workerTexts]);
  const artifacts = extractArtifacts(input.dataDir, allRefs, [nonPlaceholderSummary, ...workerTexts]);

  const isDelivered = business.lifecycle.kind === 'historical' && business.lifecycle.outcome === 'delivered';
  const isRunning = rollup.status === 'running';
  const workerRoleHints = workers.map(w => w.display.roleLabel);
  const combinedEvidenceText = [nonPlaceholderSummary, ...workerTexts, ...workerRoleHints].filter(Boolean).join('\n');

  const { testSummary, caveat } = extractTestAndCaveat(
    [nonPlaceholderSummary, ...workerTexts, ...workerRoleHints],
    isDelivered,
    isRunning,
  );
  const cleanup = extractCleanupStatus([nonPlaceholderSummary, ...workerTexts], isDelivered);

  const leadWorker = (() => {
    const pickLatest = <T>(list: readonly T[]): T | undefined => list[list.length - 1];
    const openActive = workers.filter(w =>
      w.formalCompletion === 'open'
      && (w.operational.status === 'running' || w.operational.status === 'attention'),
    );
    if (openActive.length > 0) return pickLatest(openActive);
    const openAny = workers.filter(w => w.formalCompletion === 'open');
    if (openAny.length > 0) return pickLatest(openAny);
    const deliveredAny = workers.filter(w => w.formalCompletion === 'delivered');
    if (deliveredAny.length > 0) return pickLatest(deliveredAny);
    return pickLatest(workers);
  })();

  const leadGuidance = workers.find(w => w.formalCompletion === 'open' && w.operational.guidance)?.operational.guidance
    ?? workers.find(w => w.operational.guidance)?.operational.guidance
    ?? null;
  const leadReminder = workers.find(w => w.formalCompletion === 'open' && w.nextReminderText)?.nextReminderText
    ?? workers.find(w => w.nextReminderText)?.nextReminderText
    ?? null;

  const nextStep = deriveNextStep({
    rollup,
    lifecycle: business.lifecycle,
    issue,
    combinedText: combinedEvidenceText || rawSourceText,
    guidanceHeadline: leadGuidance?.headline ?? null,
    nextReminderText: leadReminder,
    caveat,
  });

  const codeStatusText = commits.length > 0
    ? `已推送 ${commits.length} 笔提交`
    : isDelivered
      ? (/未修改代码|仅核实|核对/.test(combinedEvidenceText) ? '无代码提交（仅核实与复测）' : '无独立提交哈希记录')
      : isRunning && /第一闸|只读调查/.test(combinedEvidenceText || rawSourceText)
        ? '第一闸只读阶段，尚未修改代码'
        : '尚无代码推送记录';

  const goalOneLiner = truncateClean(
    (nonPlaceholderSummary || leadWorker?.display.oneLineSummary || effectiveShortTitle)
      .replace(/^GitHub\s*Issue\s*[\w.-]+\/[\w.-]+#\d+\s*/i, ''),
    108,
  );

  // Build concise Scheme A micro-pills for the left task list (max 3 chips)
  const listChips: DisplayChip[] = [];
  if (commits[0]) {
    const branchPart = commits[0].branch ? `${commits[0].branch}@` : '';
    const extra = commits.length > 1 ? ` +${commits.length - 1}` : '';
    listChips.push({ text: `${branchPart}${commits[0].shortSha}${extra}`, tone: 'ok', mono: true });
  } else if (isDelivered && /未修改代码|仅核实|核对/.test(combinedEvidenceText)) {
    listChips.push({ text: '无代码改动', tone: 'neutral' });
  }
  if (testSummary.shortTag) {
    listChips.push({ text: testSummary.shortTag, tone: testSummary.tone });
  }
  if (issue?.tags.includes('needs-qa')) {
    listChips.push({ text: 'needs-qa', tone: 'neutral' });
  } else if (rollup.status === 'attention') {
    listChips.push({ text: rollup.subLabel || '待人工介入', tone: 'warn' });
  } else if (rollup.status === 'failed') {
    listChips.push({ text: rollup.subLabel || '执行失败', tone: 'err' });
  } else if (rollup.status === 'running' && listChips.length === 0) {
    listChips.push({ text: workers.length > 1 ? `${workers.length} 个并发 Worker` : '推进中', tone: 'info' });
  }

  const listSubtitle = truncateClean(
    nonPlaceholderSummary
      || leadGuidance?.prompt
      || leadWorker?.display.oneLineSummary
      || nextStep,
    110,
  );

  const blocks = extractStructuredBlocks(
    nonPlaceholderSummary || rollup.note || '',
    isDelivered ? '最终交付结论' : '阶段态势结论',
    isDelivered ? 'ok' : rollup.status === 'attention' ? 'warn' : rollup.status === 'running' ? 'run' : 'neutral',
  );

  const sourceKindLabel = business.source.kind === 'issue'
    ? `GitHub · ${business.source.repository}#${business.source.number}`
    : business.source.kind === 'manual'
      ? `原始请求 · ${formatShortId(business.source.messageId)}`
      : business.source.kind === 'received-goal'
        ? `协作目标 · ${formatShortId(business.source.inputId)}`
        : `协调者目标 · ${business.source.key} v${business.source.version}`;

  const sourcePreview = truncateClean(rawSourceText, 54);

  // Deduplicate parent conclusion vs single-worker receipt when single worker is already represented by the top delivery card
  const singleWorkerDeduped = workers.length === 1 && (
    workers[0]!.operational.status === rollup.status
    || (business.lifecycle.kind === 'historical' && workers[0]!.formalCompletion === business.lifecycle.outcome)
  );

  return {
    refKey: titleParts.refKey,
    moduleTag: effectiveModuleTag,
    caseTags: effectiveCaseTags,
    shortTitle: effectiveShortTitle,
    displayTitle,
    shortId: formatShortId(business.id),
    listSubtitle,
    listChips: listChips.slice(0, 3),
    delivery: {
      goalOneLiner,
      commits,
      codeStatusText,
      testSummary,
      issue,
      issueSummary,
      cleanup,
      nextStep,
      caveat,
    },
    blocks,
    artifacts,
    sourceKindLabel,
    sourcePreview,
    singleWorkerDeduped,
  };
}
