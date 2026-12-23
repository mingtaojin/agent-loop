import {
  DEFAULT_DISPATCH_CONTEXT_POLICY,
  currentRecords,
  type BusinessTask,
  type DispatchBrief,
  type DispatchContextManifest,
  type DispatchContextPolicy,
  type ProjectConfig,
  type ProjectState,
  type Source,
  type SourceComment,
  type Task,
  type TaskCompletionLedger,
  type WorkerAccessMode,
} from '../domain.js';
import type { VisibleExecution } from '../execution-events.js';
import { matchGitHubCommentNoise, mergeGitHubCommentFilterRules } from '../github-filter.js';

export const OVERRIDE_RECORD_KEY_PATTERN = /^(?:override|directive):/i;
const SPECIFIC_ISSUE_KEY_PATTERN = /(?:^|[:_\-/\s#])(?:issue[:_\-#]?)?(\d{2,})(?:$|[:_\-/\s])/giu;
const MANUAL_SOURCE_MAX_CHARS = 12_000;
const PREDECESSOR_SUMMARY_MAX_CHARS = 2_000;
const PREDECESSOR_EVENT_MAX_CHARS = 600;
const OVERRIDE_TEXT_MAX_CHARS = 2_000;

export function deriveDispatchDisplayTitle(input: {
  readonly title?: string | null;
  readonly brief?: DispatchBrief | null;
}): string | null {
  const explicit = input.title?.trim();
  if (explicit) return explicit;
  const goal = input.brief?.goal?.replace(/\s+/g, ' ').trim();
  if (!goal) return null;
  return goal.length > 120 ? `${goal.slice(0, 119)}…` : goal;
}

function extractExplicitIssueNumbersFromKey(key: string): number[] {
  const numbers: number[] = [];
  SPECIFIC_ISSUE_KEY_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SPECIFIC_ISSUE_KEY_PATTERN.exec(key)) !== null) {
    const parsed = Number.parseInt(match[1]!, 10);
    if (Number.isFinite(parsed) && parsed > 0) numbers.push(parsed);
  }
  return numbers;
}

export function selectMatchingUserOverrides(
  records: ProjectState['records'],
  context: {
    readonly businessTaskId?: string | null;
    readonly issueNumber?: number | null;
    readonly relevantTaskIds?: readonly string[];
  },
): ProjectState['records'] {
  const relevantTasks = new Set((context.relevantTaskIds ?? []).filter(Boolean));
  const activeOverrides = currentRecords(records).filter(
    record => record.archived !== true && OVERRIDE_RECORD_KEY_PATTERN.test(record.key),
  );
  const matched: ProjectState['records'][number][] = [];
  for (const record of activeOverrides) {
    if (record.scope?.kind === 'task') {
      if (relevantTasks.has(record.scope.taskId)) {
        matched.push(record);
      }
      continue;
    }
    const keyIssueNumbers = extractExplicitIssueNumbersFromKey(record.key);
    if (keyIssueNumbers.length > 0) {
      if (context.issueNumber !== null && context.issueNumber !== undefined && keyIssueNumbers.includes(context.issueNumber)) {
        matched.push(record);
      }
      continue;
    }
    if (context.businessTaskId && record.key.includes(context.businessTaskId)) {
      matched.push(record);
      continue;
    }
    // Project-wide / coordinator-wide override or directive without another task's explicit issue key.
    matched.push(record);
  }
  return matched
    .sort((a, b) => a.version - b.version)
    .slice(-12);
}

function clipText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: `${text.slice(0, maxChars)}\n...[truncated ${text.length - maxChars} chars]`,
    truncated: true,
  };
}

function hasAnyBriefField(brief: DispatchBrief | undefined | null): brief is DispatchBrief {
  if (!brief) return false;
  return Boolean(
    brief.goal?.trim()
    || (brief.acceptanceCriteria && brief.acceptanceCriteria.length > 0)
    || (brief.boundaries && brief.boundaries.length > 0)
    || (brief.artifactPaths && brief.artifactPaths.length > 0),
  );
}

export interface PredecessorHandoffContext {
  readonly completion: TaskCompletionLedger;
  readonly task: Task | null;
  readonly recentEvents: readonly VisibleExecution[];
}

export interface AssembleWorkerDispatchInput {
  readonly now: number;
  readonly prompt: string;
  readonly brief?: DispatchBrief;
  readonly accessMode: WorkerAccessMode;
  readonly policy?: DispatchContextPolicy;
  readonly projectConfig?: ProjectConfig | null;
  readonly state: ProjectState;
  readonly business?: BusinessTask | null;
  readonly issue?: Source | null;
  readonly forwardedImageCount: number;
  readonly predecessor?: PredecessorHandoffContext | null;
}

export interface AssembledWorkerDispatchPackage {
  readonly initialMessageText: string;
  readonly manifest: DispatchContextManifest;
}

export function assembleWorkerDispatchPackage(
  input: AssembleWorkerDispatchInput,
): AssembledWorkerDispatchPackage {
  const policy = input.policy ?? DEFAULT_DISPATCH_CONTEXT_POLICY;
  const sections: string[] = [];

  const relevantTaskIds: string[] = [];
  if (input.predecessor?.completion.taskId) relevantTaskIds.push(input.predecessor.completion.taskId);
  if (input.business?.workerTaskIds) relevantTaskIds.push(...input.business.workerTaskIds);

  // 1. Highest-priority user overrides (override:/directive: records).
  const matchedOverrides = policy.includeUserOverrides
    ? selectMatchingUserOverrides(input.state.records, {
        businessTaskId: input.business?.id ?? null,
        issueNumber: input.issue?.number ?? null,
        relevantTaskIds,
      })
    : [];
  if (matchedOverrides.length > 0) {
    const lines = [
      '## Active User Overrides (Highest Priority — Supersedes Default Workflows)',
      ...matchedOverrides.map(record => {
        const clipped = clipText(record.text.trim(), OVERRIDE_TEXT_MAX_CHARS);
        return `- **${record.key}** (v${record.version}): ${clipped.text}`;
      }),
    ];
    sections.push(lines.join('\n'));
  }

  // 2. Structured brief (if provided) + coordinator prompt.
  const structured = hasAnyBriefField(input.brief);
  const artifactPaths: string[] = [];
  if (structured) {
    const briefLines = ['## Structured Delegation Brief'];
    if (input.brief.goal?.trim()) {
      briefLines.push(`### Goal\n${input.brief.goal.trim()}`);
    }
    if (input.brief.acceptanceCriteria?.length) {
      briefLines.push(`### Acceptance Criteria\n${input.brief.acceptanceCriteria.map(item => `- ${item}`).join('\n')}`);
    }
    if (input.brief.boundaries?.length) {
      briefLines.push(`### Boundaries & Guardrails\n${input.brief.boundaries.map(item => `- ${item}`).join('\n')}`);
    }
    if (input.brief.artifactPaths?.length) {
      artifactPaths.push(...input.brief.artifactPaths);
      briefLines.push(`### Reference Artifacts\n${input.brief.artifactPaths.map(item => `- ${item}`).join('\n')}`);
    }
    sections.push(briefLines.join('\n\n'));
    sections.push(`## Coordinator Instructions\n${input.prompt}`);
  } else {
    sections.push(input.prompt);
  }

  // 3. Authoritative primary GitHub Issue + filtered recent comments.
  let issueManifest: DispatchContextManifest['issue'] = null;
  if (policy.includeIssueDetails && input.issue) {
    const issue = input.issue;
    const repoCriteria = input.projectConfig?.repositories.find(
      candidate => candidate.name.toLowerCase() === issue.repository.toLowerCase(),
    )?.criteria;
    const filterRules = mergeGitHubCommentFilterRules(input.projectConfig?.githubFilter, repoCriteria);
    const allIssueComments: SourceComment[] = input.state.comments
      .filter(comment => comment.sourceId === issue.id)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

    let commentsFilteredOut = 0;
    const signalComments: SourceComment[] = [];
    for (const comment of allIssueComments) {
      if (matchGitHubCommentNoise({ author: comment.author, body: comment.body }, filterRules)) {
        commentsFilteredOut++;
        continue;
      }
      signalComments.push(comment);
    }

    const selectedComments = policy.maxIssueComments > 0
      ? signalComments.slice(-policy.maxIssueComments)
      : [];
    const commentsOmitted = Math.max(0, signalComments.length - selectedComments.length);

    const rawBody = issue.body.trim();
    const clippedBody = rawBody.length > 0
      ? clipText(rawBody, policy.maxIssueBodyChars)
      : { text: '(empty)', truncated: false };

    const issueLines = [
      '## Primary GitHub Issue (Authoritative Source)',
      `- Issue: ${issue.repository}#${issue.number} (${issue.state})`,
      `- Title: ${issue.title}`,
      ...(issue.url ? [`- URL: ${issue.url}`] : []),
      ...(issue.labels.length > 0 ? [`- Labels: ${issue.labels.join(', ')}`] : []),
      ...(issue.assignees.length > 0 ? [`- Assignees: ${issue.assignees.join(', ')}`] : []),
      '',
      '### Issue Description',
      clippedBody.text,
    ];

    if (clippedBody.truncated) {
      issueLines.push('(Full issue body is available via project_action(action: "status", section: "issues").)');
    }

    if (selectedComments.length > 0) {
      const metaNotes: string[] = [`showing ${selectedComments.length} of ${signalComments.length} relevant comment(s)`];
      if (commentsOmitted > 0) metaNotes.push(`${commentsOmitted} older omitted`);
      if (commentsFilteredOut > 0) metaNotes.push(`${commentsFilteredOut} noise filtered`);
      issueLines.push('', `### Recent Issue Comments (${metaNotes.join('; ')})`);
      for (const comment of selectedComments) {
        const clippedComment = clipText(comment.body.trim() || '(empty)', policy.maxCommentChars);
        issueLines.push(`- [${comment.createdAt}] @${comment.author}:\n${clippedComment.text}`);
      }
      if (commentsOmitted > 0) {
        issueLines.push('(Older comments are available via project_action(action: "status", section: "comments").)');
      }
    } else if (signalComments.length > 0 && policy.maxIssueComments === 0) {
      issueLines.push('', `(${signalComments.length} issue comment(s) omitted by policy; query status section "comments" if needed.)`);
    }

    sections.push(issueLines.join('\n'));
    issueManifest = {
      id: issue.id,
      repository: issue.repository,
      number: issue.number,
      bodyIncluded: true,
      bodyTruncated: clippedBody.truncated,
      commentsIncluded: selectedComments.length,
      commentsFilteredOut,
      commentsOmitted,
    };
  }

  // 4. Authoritative original user request (manual source) if not already verbatim in prompt.
  let manualSourceIncluded = false;
  if (input.business?.source.kind === 'manual') {
    const manualText = input.business.source.text.trim();
    if (manualText.length > 0 && !input.prompt.includes(manualText)) {
      const clippedManual = clipText(manualText, MANUAL_SOURCE_MAX_CHARS);
      sections.push([
        '## Original User Request (Authoritative Source)',
        `- Message ID: ${input.business.source.messageId}`,
        clippedManual.text,
      ].join('\n'));
      manualSourceIncluded = true;
    }
  }

  // 5. Enriched predecessor handoff & failure reassignment package.
  let predecessorManifest: DispatchContextManifest['predecessor'] = null;
  if (input.predecessor) {
    const { completion, task: predTask, recentEvents } = input.predecessor;
    const outcome: 'open' | 'delivered' | 'terminated' =
      completion.lifecycle.kind === 'completed' ? completion.lifecycle.outcome : 'open';
    const deliveryReferences = completion.lifecycle.kind === 'completed'
      ? completion.lifecycle.deliveryReferences
      : [];

    if (policy.includePredecessorHandoff) {
      const errorEvents = recentEvents.filter(event => event.kind === 'error').slice(-3);
      const tailEvent = [...recentEvents]
        .reverse()
        .find(event => (event.kind === 'agent_message' || event.kind === 'tool_end') && event.text.trim().length > 0);
      const hasFailureDetails = Boolean(
        predTask?.reason
        || predTask?.recovery.lastError
        || errorEvents.length > 0
        || outcome === 'terminated',
      );

      const handoffLines = [
        `## Predecessor Handoff (${completion.taskId})`,
        `- Completed predecessor ${completion.taskId}: outcome=${outcome}${completion.lifecycle.kind === 'completed' && completion.lifecycle.deliveryReady ? ', deliveryReady=true' : ''}`,
      ];
      if (completion.lifecycle.kind === 'completed' && completion.lifecycle.summary.trim()) {
        handoffLines.push(`- Conclusion Summary: ${clipText(completion.lifecycle.summary.trim(), PREDECESSOR_SUMMARY_MAX_CHARS).text}`);
      }
      if (deliveryReferences.length > 0) {
        handoffLines.push(`- Delivery References:\n${deliveryReferences.map(ref => `  - ${ref}`).join('\n')}`);
      }
      if (predTask) {
        handoffLines.push(`- Predecessor Runtime State: status=${predTask.status}, executionStatus=${predTask.executionStatus}, recoveryAttempts=${predTask.recovery.attempts}`);
        if (predTask.contextDirectory) {
          handoffLines.push(`- Predecessor Task Data Directory (artifacts/notes): ${predTask.contextDirectory}`);
        }
        if (predTask.reason) {
          handoffLines.push(`- Predecessor Reason: ${clipText(predTask.reason, PREDECESSOR_EVENT_MAX_CHARS).text}`);
        }
        if (predTask.recovery.lastError) {
          handoffLines.push(`- Predecessor Last Recovery Error: ${clipText(predTask.recovery.lastError, PREDECESSOR_EVENT_MAX_CHARS).text}`);
        }
      }
      if (errorEvents.length > 0) {
        handoffLines.push('- Predecessor Recent Error Events:');
        for (const event of errorEvents) {
          handoffLines.push(`  - [${event.label}] ${clipText(event.text.trim(), PREDECESSOR_EVENT_MAX_CHARS).text}`);
        }
      }
      if (tailEvent) {
        handoffLines.push(`- Predecessor Latest Output Clue (${tailEvent.kind}/${tailEvent.label}): ${clipText(tailEvent.text.trim(), PREDECESSOR_EVENT_MAX_CHARS).text}`);
      }
      sections.push(handoffLines.join('\n'));
      predecessorManifest = {
        taskId: completion.taskId,
        outcome,
        hasFailureDetails,
        deliveryReferenceCount: deliveryReferences.length,
      };
    } else {
      sections.push(`Completed predecessor ${completion.taskId}: ${JSON.stringify(completion.lifecycle)}.`);
      predecessorManifest = {
        taskId: completion.taskId,
        outcome,
        hasFailureDetails: false,
        deliveryReferenceCount: deliveryReferences.length,
      };
    }
  }

  const manifest: DispatchContextManifest = {
    assembledAt: input.now,
    accessMode: input.accessMode,
    hasStructuredBrief: structured,
    ...(structured && input.brief ? { brief: input.brief } : {}),
    workerPromptPath: input.projectConfig?.workerPromptPath ?? null,
    issue: issueManifest,
    manualSourceIncluded,
    forwardedImageCount: input.forwardedImageCount,
    overrideKeys: matchedOverrides.map(record => record.key),
    predecessor: predecessorManifest,
    artifactPaths,
    recordPolicy: {
      workerRecordLimit: policy.workerRecordLimit,
      workerPinnedRecordLimit: policy.workerPinnedRecordLimit,
      recordTextLimit: policy.recordTextLimit,
    },
  };

  return {
    initialMessageText: sections.join('\n\n'),
    manifest,
  };
}

export function buildWorkerRelevanceTerms(input: {
  readonly taskId: string;
  readonly displayTitle?: string | null;
  readonly businessTask?: BusinessTask | null;
  readonly issue?: Source | null;
}): string[] {
  const terms: string[] = [input.taskId];
  if (input.businessTask) {
    terms.push(input.businessTask.id);
    for (const token of extractTitleTokens(input.businessTask.title)) {
      terms.push(token);
    }
  }
  if (input.issue) {
    terms.push(`#${input.issue.number}`, `issue-${input.issue.number}`, String(input.issue.number), input.issue.repository);
    for (const token of extractTitleTokens(input.issue.title)) {
      terms.push(token);
    }
  }
  if (input.displayTitle) {
    for (const token of extractTitleTokens(input.displayTitle)) {
      terms.push(token);
    }
  }
  return terms;
}

function extractTitleTokens(title: string): string[] {
  const tokens = title
    .split(/[\s,.;:!?()[\]{}<>/\\|"'`~=+*，。；：！？（）【】《》、]+/u)
    .map(part => part.trim())
    .filter(part => part.length >= 2 && part.length <= 48);
  return tokens.slice(0, 12);
}
