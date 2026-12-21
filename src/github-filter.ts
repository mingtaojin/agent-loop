export const GITHUB_IGNORE_AUTHORS_MAX = 100;
export const GITHUB_IGNORE_AUTHOR_MAX_LENGTH = 128;
export const GITHUB_IGNORE_PATTERNS_MAX = 50;
export const GITHUB_IGNORE_PATTERN_MAX_LENGTH = 256;
export const GITHUB_COMMENT_FILTER_SCAN_CHARS = 4_096;

const MAX_PATTERN_NESTING_DEPTH = 4;
const MAX_PATTERN_QUANTIFIER_UPPER = 64;
const MAX_PATTERN_UNBOUNDED_QUANTIFIERS = 6;
const COMPILED_PATTERN_CACHE_LIMIT = 512;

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
}

interface GroupFrame {
  hasQuantifier: boolean;
  hasUnboundedQuantifier: boolean;
  hasAlternation: boolean;
  branches: BranchState[];
  currentBranch: BranchState;
  prevAtomUnbounded: boolean;
  unboundedWildcardsInBranch: number;
}

interface BranchState {
  literalOnly: boolean;
  literalText: string;
}

function newBranch(): BranchState {
  return { literalOnly: true, literalText: '' };
}

function newGroupFrame(): GroupFrame {
  const first = newBranch();
  return {
    hasQuantifier: false,
    hasUnboundedQuantifier: false,
    hasAlternation: false,
    branches: [first],
    currentBranch: first,
    prevAtomUnbounded: false,
    unboundedWildcardsInBranch: 0,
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
  } else {
    return null;
  }
  if (pattern[end] === '?') {
    end += 1;
  }
  const unbounded = max === null;
  const repeatable = max === null || max > 1;
  return { length: end - start, min, max, unbounded, repeatable };
}

function areRepeatedAlternationBranchesSafe(branches: readonly BranchState[]): boolean {
  if (branches.length < 2) return true;
  const literals: string[] = [];
  for (const branch of branches) {
    if (!branch.literalOnly || branch.literalText.length === 0) {
      return false;
    }
    literals.push(branch.literalText.toLowerCase());
  }
  for (let i = 0; i < literals.length; i++) {
    for (let j = i + 1; j < literals.length; j++) {
      const left = literals[i]!;
      const right = literals[j]!;
      if (left === right || left.startsWith(right) || right.startsWith(left)) {
        return false;
      }
    }
  }
  return true;
}

function skipCharacterClass(pattern: string, start: number): number {
  let i = start + 1;
  if (pattern[i] === '^') i += 1;
  if (pattern[i] === ']') i += 1;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === ']') return i + 1;
    i += 1;
  }
  return pattern.length;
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
  let totalUnboundedQuantifiers = 0;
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
      let atomEnd = i + 2;
      let isMetaClass = false;
      if (next === 'u' && pattern[i + 2] === '{') {
        const closeBrace = pattern.indexOf('}', i + 3);
        atomEnd = closeBrace === -1 ? pattern.length : closeBrace + 1;
      } else if (next === 'u') {
        atomEnd = Math.min(pattern.length, i + 6);
      } else if (next === 'x') {
        atomEnd = Math.min(pattern.length, i + 4);
      } else if (next === 'p' || next === 'P') {
        const closeBrace = pattern.indexOf('}', i + 2);
        atomEnd = closeBrace === -1 ? pattern.length : closeBrace + 1;
        isMetaClass = true;
      } else if ('dDsSwWbB'.includes(next)) {
        isMetaClass = true;
      }

      const quant = parseQuantifierAt(pattern, atomEnd);
      if (quant && 'error' in quant) return { ok: false, reason: quant.error };
      if (quant) {
        frame.hasQuantifier = true;
        frame.currentBranch.literalOnly = false;
        if (quant.unbounded) {
          frame.hasUnboundedQuantifier = true;
          totalUnboundedQuantifiers += 1;
          if (totalUnboundedQuantifiers > MAX_PATTERN_UNBOUNDED_QUANTIFIERS) {
            return { ok: false, reason: `Pattern exceeds maximum of ${MAX_PATTERN_UNBOUNDED_QUANTIFIERS} unbounded quantifiers` };
          }
          if (frame.prevAtomUnbounded) {
            return { ok: false, reason: 'Adjacent unbounded quantifiers are disallowed (ReDoS risk)' };
          }
          frame.prevAtomUnbounded = true;
        } else {
          frame.prevAtomUnbounded = false;
        }
        i = atomEnd + quant.length;
      } else {
        if (isMetaClass) {
          frame.currentBranch.literalOnly = false;
        } else if (frame.currentBranch.literalOnly) {
          frame.currentBranch.literalText += next;
        }
        frame.prevAtomUnbounded = false;
        i = atomEnd;
      }
      continue;
    }

    if (ch === '[') {
      const classEnd = skipCharacterClass(pattern, i);
      frame.currentBranch.literalOnly = false;
      const quant = parseQuantifierAt(pattern, classEnd);
      if (quant && 'error' in quant) return { ok: false, reason: quant.error };
      if (quant) {
        frame.hasQuantifier = true;
        if (quant.unbounded) {
          frame.hasUnboundedQuantifier = true;
          totalUnboundedQuantifiers += 1;
          if (totalUnboundedQuantifiers > MAX_PATTERN_UNBOUNDED_QUANTIFIERS) {
            return { ok: false, reason: `Pattern exceeds maximum of ${MAX_PATTERN_UNBOUNDED_QUANTIFIERS} unbounded quantifiers` };
          }
          if (frame.prevAtomUnbounded) {
            return { ok: false, reason: 'Adjacent unbounded quantifiers are disallowed (ReDoS risk)' };
          }
          frame.prevAtomUnbounded = true;
        } else {
          frame.prevAtomUnbounded = false;
        }
        i = classEnd + quant.length;
      } else {
        frame.prevAtomUnbounded = false;
        i = classEnd;
      }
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
      frame.currentBranch.literalOnly = false;
      frame.prevAtomUnbounded = false;
      stack.push(newGroupFrame());
      i = nextPos;
      continue;
    }

    if (ch === '|') {
      frame.hasAlternation = true;
      frame.prevAtomUnbounded = false;
      frame.unboundedWildcardsInBranch = 0;
      const next = newBranch();
      frame.branches.push(next);
      frame.currentBranch = next;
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

      if (quant) {
        if (quant.repeatable && closed.hasQuantifier) {
          return { ok: false, reason: 'Nested quantifiers are disallowed in comment patterns (ReDoS risk)' };
        }
        if (quant.repeatable && closed.hasAlternation && !areRepeatedAlternationBranchesSafe(closed.branches)) {
          return { ok: false, reason: 'Repeated ambiguous alternation is disallowed in comment patterns (ReDoS risk)' };
        }
        parent.hasQuantifier = true;
        if (quant.unbounded) {
          parent.hasUnboundedQuantifier = true;
          totalUnboundedQuantifiers += 1;
          if (totalUnboundedQuantifiers > MAX_PATTERN_UNBOUNDED_QUANTIFIERS) {
            return { ok: false, reason: `Pattern exceeds maximum of ${MAX_PATTERN_UNBOUNDED_QUANTIFIERS} unbounded quantifiers` };
          }
          if (parent.prevAtomUnbounded) {
            return { ok: false, reason: 'Adjacent unbounded quantifiers are disallowed (ReDoS risk)' };
          }
          parent.prevAtomUnbounded = true;
        } else {
          parent.prevAtomUnbounded = false;
        }
        i = i + 1 + quant.length;
      } else {
        parent.prevAtomUnbounded = false;
        i += 1;
      }

      if (closed.hasQuantifier) parent.hasQuantifier = true;
      if (closed.hasUnboundedQuantifier) parent.hasUnboundedQuantifier = true;
      continue;
    }

    if (ch === '^' || ch === '$') {
      frame.currentBranch.literalOnly = false;
      frame.prevAtomUnbounded = false;
      i += 1;
      continue;
    }

    const isWildcard = ch === '.';
    if (isWildcard) {
      frame.currentBranch.literalOnly = false;
    }
    const quant = parseQuantifierAt(pattern, i + 1);
    if (quant && 'error' in quant) return { ok: false, reason: quant.error };
    if (quant) {
      frame.hasQuantifier = true;
      frame.currentBranch.literalOnly = false;
      if (quant.unbounded) {
        frame.hasUnboundedQuantifier = true;
        totalUnboundedQuantifiers += 1;
        if (totalUnboundedQuantifiers > MAX_PATTERN_UNBOUNDED_QUANTIFIERS) {
          return { ok: false, reason: `Pattern exceeds maximum of ${MAX_PATTERN_UNBOUNDED_QUANTIFIERS} unbounded quantifiers` };
        }
        if (frame.prevAtomUnbounded) {
          return { ok: false, reason: 'Adjacent unbounded quantifiers are disallowed (ReDoS risk)' };
        }
        if (isWildcard) {
          frame.unboundedWildcardsInBranch += 1;
          if (frame.unboundedWildcardsInBranch > 1) {
            return { ok: false, reason: 'Multiple unbounded wildcards in one branch are disallowed (ReDoS risk)' };
          }
        }
        frame.prevAtomUnbounded = true;
      } else {
        frame.prevAtomUnbounded = false;
      }
      i = i + 1 + quant.length;
    } else {
      if (!isWildcard && frame.currentBranch.literalOnly) {
        frame.currentBranch.literalText += ch;
      }
      frame.prevAtomUnbounded = false;
      i += 1;
    }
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
