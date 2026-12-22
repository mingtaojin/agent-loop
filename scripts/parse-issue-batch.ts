import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export interface ParsedIssueRef {
  readonly repository: string | null;
  readonly issueNumber: number;
  readonly url: string | null;
  readonly note: string;
}

const GITHUB_ISSUE_URL_RE = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/(\d+)(?:[^\s)）]*)?/gi;
const REPO_HASH_RE = /\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)\b/g;
const BARE_HASH_RE = /(?:^|[\s,，;；(（])#(\d+)\b/g;

/**
 * Extract deduplicated GitHub Issue references from pasted free-form text
 * (URLs, `owner/repo#123`, or `#123` with an optional default repository).
 */
export function parseIssueBatchText(rawText: string, defaultRepo?: string): ParsedIssueRef[] {
  const results: ParsedIssueRef[] = [];
  const seen = new Set<string>();
  const normalizedDefault = defaultRepo?.trim() || null;

  const pushRef = (repository: string | null, issueNumber: number, url: string | null, note: string) => {
    const repo = repository ?? normalizedDefault;
    const key = `${(repo ?? '').toLowerCase()}#${issueNumber}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({
      repository: repo,
      issueNumber,
      url: url ?? (repo ? `https://github.com/${repo}/issues/${issueNumber}` : null),
      note: note.trim(),
    });
  };

  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    let matchedLine = false;
    for (const match of line.matchAll(GITHUB_ISSUE_URL_RE)) {
      matchedLine = true;
      const repo = match[1]!;
      const num = Number.parseInt(match[2]!, 10);
      const note = line.replace(match[0], '').replace(/^[-*•\s:：]+/, '').trim();
      pushRef(repo, num, match[0], note);
    }

    if (!matchedLine) {
      for (const match of line.matchAll(REPO_HASH_RE)) {
        matchedLine = true;
        const repo = match[1]!;
        const num = Number.parseInt(match[2]!, 10);
        const note = line.replace(match[0], '').replace(/^[-*•\s:：]+/, '').trim();
        pushRef(repo, num, null, note);
      }
    }

    if (!matchedLine) {
      for (const match of line.matchAll(BARE_HASH_RE)) {
        const num = Number.parseInt(match[1]!, 10);
        const note = line.replace(`#${num}`, '').replace(/^[-*•\s:：]+/, '').trim();
        pushRef(null, num, null, note);
      }
    }
  }

  return results;
}

export function formatCoordinatorBatchMessage(items: readonly ParsedIssueRef[]): string {
  if (!items.length) return '未识别到有效 Issue 编号或链接。';
  const lines = [`请批量评估并按规则分流处理以下 ${items.length} 个 Issue：`];
  items.forEach((item, index) => {
    const ref = item.repository ? `${item.repository}#${item.issueNumber}` : `#${item.issueNumber}`;
    const suffix = item.note ? ` — ${item.note}` : '';
    const link = item.url ? ` (${item.url})` : '';
    lines.push(`${index + 1}. ${ref}${suffix}${link}`);
  });
  return lines.join('\n');
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

const isEntrypoint = Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1]!)).href === import.meta.url;

if (isEntrypoint) {
  const parsed = parseArgs({
    options: {
      repo: { type: 'string' },
      file: { type: 'string' },
      format: { type: 'string', default: 'markdown' },
    },
    allowPositionals: true,
  });

  const text = parsed.values.file
    ? await readFile(parsed.values.file, 'utf8')
    : parsed.positionals.length > 0
      ? parsed.positionals.join('\n')
      : await readStdin();

  const items = parseIssueBatchText(text, parsed.values.repo);
  if (parsed.values.format === 'json') {
    process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatCoordinatorBatchMessage(items)}\n`);
  }
}
