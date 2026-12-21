export const GITHUB_IGNORE_AUTHORS_MAX = 100;
export const GITHUB_IGNORE_AUTHOR_MAX_LENGTH = 128;
export const GITHUB_IGNORE_PATTERNS_MAX = 50;
export const GITHUB_IGNORE_PATTERN_MAX_LENGTH = 256;
export const GITHUB_COMMENT_FILTER_SCAN_CHARS = 4_096;

const MAX_PATTERN_NESTING_DEPTH = 4;
const MAX_PATTERN_QUANTIFIER_UPPER = 32;
const MAX_PATTERN_QUANTIFIER_SPAN = 16;
const MAX_PATTERN_NON_SPACE_UNBOUNDED_PER_BRANCH = 1;
const MAX_PATTERN_SPACE_UNBOUNDED_PER_BRANCH = 4;
const MAX_PATTERN_BACKTRACK_PRODUCT = 128;
const COMPILED_PATTERN_CACHE_LIMIT = 512;

const ALLOWED_ESCAPES = new Set([
  '\\', '.', '^', '$', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|', '/', '-',
  's', 'S', 'd', 'D', 'w', 'W', 'b', 'B', 'n', 'r', 't',
]);

export interface GitHubCommentFilterRules {
  readonly ignoreAuthors: readonly string[];
  readonly ignoreCommentPatterns: readonly string[];
}

export type GitHubCommentNoiseRule = 'ignoreAuthors' | 'ignoreCommentPatterns';

export interface GitHubCommentNoiseMatch {
  readonly rule: GitHubCommentNoiseRule;
  readonly matched: string;
}

interface ParsedQuantifier {
  readonly length: number;
  readonly min: number;
  readonly max: number | null;
  readonly unbounded: boolean;
  readonly repeatable: boolean;
  readonly optional: boolean;
}

interface BranchMetrics {
  nonSpaceUnbounded: number;
  spaceUnbounded: number;
  hasMandatoryNonSpaceSeparatorSinceLastUnbounded: boolean;
  seenAnyUnbounded: boolean;
  backtrackProduct: number;
}

interface GroupFrame {
  branches: BranchMetrics[];
  current: BranchMetrics;
  hasAlternation: boolean;
}

function newBranchMetrics(): BranchMetrics {
  return {
    nonSpaceUnbounded: 0,
    spaceUnbounded: 0,
    hasMandatoryNonSpaceSeparatorSinceLastUnbounded: false,
    seenAnyUnbounded: false,
    backtrackProduct: 1,
  };
}

function multiplyBacktrackBudget(branch: BranchMetrics, factor: number): string | null {
  if (factor <= 1) return null;
  branch.backtrackProduct *= factor;
  if (branch.backtrackProduct > MAX_PATTERN_BACKTRACK_PRODUCT) {
    return `Pattern backtracking branching factor exceeds maximum budget of ${MAX_PATTERN_BACKTRACK_PRODUCT} (ReDoS risk)`;
  }
  return null;
}

function newGroupFrame(): GroupFrame {
  const first = newBranchMetrics();
  return {
    branches: [first],
    current: first,
    hasAlternation: false,
  };
}

function parseQuantifierAt(pattern: string, start: number): ParsedQuantifier | { error: string } | null {
  const ch = pattern[start];
  if (!ch) return null;
  let end = start + 1;
  let min = 0;
  let max: number | null = null;
  if (ch === '*') {
    min = 0;
    max = null;
  } else if (ch === '+') {
    min = 1;
    max = null;
  } else if (ch === '?') {
    min = 0;
    max = 1;
  } else if (ch === '{') {
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(start));
    if (!match) return null;
    end = start + match[0].length;
    min = Number.parseInt(match[1]!, 10);
    if (match[2] === undefined) {
      max = min;
    } else if (match[2] === '') {
      max = null;
    } else {
      max = Number.parseInt(match[2], 10);
    }
    if (min > MAX_PATTERN_QUANTIFIER_UPPER || (max !== null && max > MAX_PATTERN_QUANTIFIER_UPPER)) {
      return { error: `Pattern repetition bound exceeds maximum of ${MAX_PATTERN_QUANTIFIER_UPPER}` };
    }
    if (max !== null && min > max) {
      return { error: 'Pattern quantifier minimum exceeds maximum' };
    }
    if (max !== null && max - min > MAX_PATTERN_QUANTIFIER_SPAN) {
      return { error: `Pattern repetition range exceeds maximum span of ${MAX_PATTERN_QUANTIFIER_SPAN}` };
    }
  } else {
    return null;
  }
  if (pattern[end] === '?') {
    end += 1;
  }
  const unbounded = max === null;
  const repeatable = max === null || max > 1;
  return { length: end - start, min, max, unbounded, repeatable, optional: min === 0 };
}

function scanCharacterClass(pattern: string, start: number): { end: number } | { error: string } {
  let i = start + 1;
  if (pattern[i] === '^') i += 1;
  if (pattern[i] === ']') i += 1;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (!next) return { error: 'Trailing escape in character class' };
      if (!ALLOWED_ESCAPES.has(next)) {
        return { error: `Unsupported escape \\${next} in comment pattern` };
      }
      i += 2;
      continue;
    }
    if (ch === ']') return { end: i + 1 };
    i += 1;
  }
  return { error: 'Unterminated character class in comment pattern' };
}

function recordAtomQuantifier(
  branch: BranchMetrics,
  kind: 'space' | 'non_space',
  quant: ParsedQuantifier | null,
  mandatoryNonSpaceChar: boolean,
): string | null {
  if (quant && quant.unbounded) {
    if (branch.seenAnyUnbounded && !branch.hasMandatoryNonSpaceSeparatorSinceLastUnbounded) {
      return 'Unbounded quantifiers must be separated by a non-optional non-whitespace literal (ReDoS risk)';
    }
    if (kind === 'space') {
      branch.spaceUnbounded += 1;
      if (branch.spaceUnbounded > MAX_PATTERN_SPACE_UNBOUNDED_PER_BRANCH) {
        return `Branch exceeds maximum of ${MAX_PATTERN_SPACE_UNBOUNDED_PER_BRANCH} unbounded whitespace quantifiers`;
      }
    } else {
      branch.nonSpaceUnbounded += 1;
      if (branch.nonSpaceUnbounded > MAX_PATTERN_NON_SPACE_UNBOUNDED_PER_BRANCH) {
        return `Branch exceeds maximum of ${MAX_PATTERN_NON_SPACE_UNBOUNDED_PER_BRANCH} unbounded non-whitespace quantifier (ReDoS risk)`;
      }
    }
    branch.seenAnyUnbounded = true;
    branch.hasMandatoryNonSpaceSeparatorSinceLastUnbounded = false;
    return null;
  }

  if (quant && quant.max !== null && quant.max > quant.min) {
    const budgetErr = multiplyBacktrackBudget(branch, quant.max - quant.min + 1);
    if (budgetErr) return budgetErr;
  }

  if (mandatoryNonSpaceChar && (!quant || !quant.optional)) {
    if (branch.seenAnyUnbounded) {
      branch.hasMandatoryNonSpaceSeparatorSinceLastUnbounded = true;
    }
  }
  return null;
}

export function validateSafeCommentPattern(pattern: string): { ok: true } | { ok: false; reason: string } {
  if (pattern.trim().length === 0) {
    return { ok: false, reason: 'Comment pattern must not be blank' };
  }
  if (pattern.length > GITHUB_IGNORE_PATTERN_MAX_LENGTH) {
    return { ok: false, reason: `Comment pattern exceeds ${GITHUB_IGNORE_PATTERN_MAX_LENGTH} characters` };
  }
  try {
    new RegExp(pattern, 'i');
  } catch (error) {
    return { ok: false, reason: `Invalid regular expression: ${error instanceof Error ? error.message : String(error)}` };
  }

  const stack: GroupFrame[] = [newGroupFrame()];
  let i = 0;

  while (i < pattern.length) {
    const frame = stack[stack.length - 1]!;
    const ch = pattern[i]!;

    if (ch === '\\') {
      const next = pattern[i + 1];
      if (!next) return { ok: false, reason: 'Trailing escape in comment pattern' };
      if (next >= '1' && next <= '9') {
        return { ok: false, reason: 'Backreferences are disallowed in comment patterns' };
      }
      if (next === 'k' && pattern[i + 2] === '<') {
        return { ok: false, reason: 'Named backreferences are disallowed in comment patterns' };
      }
      if (!ALLOWED_ESCAPES.has(next)) {
        return { ok: false, reason: `Unsupported escape \\${next} in comment pattern` };
      }
      const atomEnd = i + 2;
      const quant = parseQuantifierAt(pattern, atomEnd);
      if (quant && 'error' in quant) return { ok: false, reason: quant.error };
      const isSpaceEscape = next === 's';
      const isMandatoryNonSpace = !isSpaceEscape && !'bB'.includes(next) && !'nrt'.includes(next);
      const err = recordAtomQuantifier(
        frame.current,
        isSpaceEscape ? 'space' : 'non_space',
        quant,
        isMandatoryNonSpace,
      );
      if (err) return { ok: false, reason: err };
      i = quant ? atomEnd + quant.length : atomEnd;
      continue;
    }

    if (ch === '[') {
      const scanned = scanCharacterClass(pattern, i);
      if ('error' in scanned) return { ok: false, reason: scanned.error };
      const quant = parseQuantifierAt(pattern, scanned.end);
      if (quant && 'error' in quant) return { ok: false, reason: quant.error };
      const err = recordAtomQuantifier(frame.current, 'non_space', quant, false);
      if (err) return { ok: false, reason: err };
      i = quant ? scanned.end + quant.length : scanned.end;
      continue;
    }

    if (ch === '(') {
      if (stack.length > MAX_PATTERN_NESTING_DEPTH) {
        return { ok: false, reason: `Pattern group nesting depth exceeds maximum of ${MAX_PATTERN_NESTING_DEPTH}` };
      }
      let nextPos = i + 1;
      if (pattern[nextPos] === '?') {
        const afterQ = pattern[nextPos + 1];
        if (afterQ === '=' || afterQ === '!') {
          return { ok: false, reason: 'Lookahead assertions are disallowed in comment patterns' };
        }
        if (afterQ === '<' && (pattern[nextPos + 2] === '=' || pattern[nextPos + 2] === '!')) {
          return { ok: false, reason: 'Lookbehind assertions are disallowed in comment patterns' };
        }
        if (afterQ === ':') {
          nextPos += 2;
        } else if (afterQ === '<') {
          const closeName = pattern.indexOf('>', nextPos + 2);
          if (closeName === -1) return { ok: false, reason: 'Invalid named group in comment pattern' };
          nextPos = closeName + 1;
        } else {
          return { ok: false, reason: 'Unsupported inline group modifier in comment pattern' };
        }
      }
      stack.push(newGroupFrame());
      i = nextPos;
      continue;
    }

    if (ch === '|') {
      frame.hasAlternation = true;
      const nextBranch = newBranchMetrics();
      frame.branches.push(nextBranch);
      frame.current = nextBranch;
      i += 1;
      continue;
    }

    if (ch === ')') {
      if (stack.length <= 1) {
        return { ok: false, reason: 'Unbalanced closing parenthesis in comment pattern' };
      }
      const closed = stack.pop()!;
      const parent = stack[stack.length - 1]!;
      const quant = parseQuantifierAt(pattern, i + 1);
      if (quant && 'error' in quant) return { ok: false, reason: quant.error };
      if (quant && quant.repeatable) {
        return { ok: false, reason: 'Repeated groups are disallowed in comment patterns (ReDoS risk)' };
      }

      const childBacktrackSum = closed.branches.reduce((sum, b) => sum + b.backtrackProduct, 0);
      const childBacktrackFactor = quant?.optional ? childBacktrackSum + 1 : childBacktrackSum;
      const budgetErr = multiplyBacktrackBudget(parent.current, childBacktrackFactor);
      if (budgetErr) return { ok: false, reason: budgetErr };

      const maxChildNonSpace = Math.max(...closed.branches.map(b => b.nonSpaceUnbounded));
      const maxChildSpace = Math.max(...closed.branches.map(b => b.spaceUnbounded));
      const anyChildUnbounded = closed.branches.some(b => b.seenAnyUnbounded);
      const allChildSeparatedAtEnd = closed.branches.every(b => b.hasMandatoryNonSpaceSeparatorSinceLastUnbounded);

      if (anyChildUnbounded) {
        if (parent.current.seenAnyUnbounded && !parent.current.hasMandatoryNonSpaceSeparatorSinceLastUnbounded) {
          return { ok: false, reason: 'Unbounded quantifiers must be separated by a non-optional non-whitespace literal (ReDoS risk)' };
        }
        parent.current.nonSpaceUnbounded += maxChildNonSpace;
        parent.current.spaceUnbounded += maxChildSpace;
        if (parent.current.nonSpaceUnbounded > MAX_PATTERN_NON_SPACE_UNBOUNDED_PER_BRANCH) {
          return { ok: false, reason: `Branch exceeds maximum of ${MAX_PATTERN_NON_SPACE_UNBOUNDED_PER_BRANCH} unbounded non-whitespace quantifier (ReDoS risk)` };
        }
        if (parent.current.spaceUnbounded > MAX_PATTERN_SPACE_UNBOUNDED_PER_BRANCH) {
          return { ok: false, reason: `Branch exceeds maximum of ${MAX_PATTERN_SPACE_UNBOUNDED_PER_BRANCH} unbounded whitespace quantifiers` };
        }
        parent.current.seenAnyUnbounded = true;
        parent.current.hasMandatoryNonSpaceSeparatorSinceLastUnbounded = !quant?.optional && allChildSeparatedAtEnd;
      }

      i = quant ? i + 1 + quant.length : i + 1;
      continue;
    }

    if (ch === '^' || ch === '$') {
      i += 1;
      continue;
    }

    const isWildcard = ch === '.';
    const isWhitespaceLiteral = /\s/.test(ch);
    const quant = parseQuantifierAt(pattern, i + 1);
    if (quant && 'error' in quant) return { ok: false, reason: quant.error };
    const err = recordAtomQuantifier(
      frame.current,
      isWhitespaceLiteral ? 'space' : 'non_space',
      quant,
      !isWildcard && !isWhitespaceLiteral,
    );
    if (err) return { ok: false, reason: err };
    i = quant ? i + 1 + quant.length : i + 1;
  }

  return { ok: true };
}

const compiledPatternCache = new Map<string, RegExp>();

function getCompiledPattern(pattern: string): RegExp | null {
  const cached = compiledPatternCache.get(pattern);
  if (cached) return cached;
  const check = validateSafeCommentPattern(pattern);
  if (!check.ok) return null;
  const regex = new RegExp(pattern, 'i');
  if (compiledPatternCache.size >= COMPILED_PATTERN_CACHE_LIMIT) {
    const oldest = compiledPatternCache.keys().next().value;
    if (oldest !== undefined) compiledPatternCache.delete(oldest);
  }
  compiledPatternCache.set(pattern, regex);
  return regex;
}

export function mergeGitHubCommentFilterRules(
  ...sources: Array<Partial<GitHubCommentFilterRules> | undefined | null>
): GitHubCommentFilterRules {
  const ignoreAuthors: string[] = [];
  const seenAuthors = new Set<string>();
  const ignoreCommentPatterns: string[] = [];
  const seenPatterns = new Set<string>();
  for (const source of sources) {
    if (!source) continue;
    for (const author of source.ignoreAuthors ?? []) {
      const normalized = author.trim().toLowerCase();
      if (!normalized || seenAuthors.has(normalized)) continue;
      seenAuthors.add(normalized);
      ignoreAuthors.push(author.trim());
    }
    for (const pattern of source.ignoreCommentPatterns ?? []) {
      if (!pattern || seenPatterns.has(pattern)) continue;
      seenPatterns.add(pattern);
      ignoreCommentPatterns.push(pattern);
    }
  }
  return { ignoreAuthors, ignoreCommentPatterns };
}

export function matchGitHubCommentNoise(
  comment: { author: string; body: string },
  rules: GitHubCommentFilterRules,
): GitHubCommentNoiseMatch | null {
  if (rules.ignoreAuthors.length > 0) {
    const authorNorm = comment.author.trim().toLowerCase();
    for (const candidate of rules.ignoreAuthors) {
      if (candidate.trim().toLowerCase() === authorNorm) {
        return { rule: 'ignoreAuthors', matched: candidate.trim() };
      }
    }
  }
  if (rules.ignoreCommentPatterns.length > 0) {
    const boundedBody = comment.body.length > GITHUB_COMMENT_FILTER_SCAN_CHARS
      ? comment.body.slice(0, GITHUB_COMMENT_FILTER_SCAN_CHARS)
      : comment.body;
    for (const pattern of rules.ignoreCommentPatterns) {
      const regex = getCompiledPattern(pattern);
      if (regex && regex.test(boundedBody)) {
        return { rule: 'ignoreCommentPatterns', matched: pattern };
      }
    }
  }
  return null;
}
