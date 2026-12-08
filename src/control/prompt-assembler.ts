import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Config } from '../config.js';
import { errorMessage, ExecutionBackendMismatchError, presentTaskSource, type Task } from '../domain.js';
import { supportedExecutionBackends, type ExecutionBackend, type ExecutionProfile } from '../execution.js';
import type { ExecutionRouter } from '../adapters/execution-router.js';
import type { Store } from '../store.js';
import { fitsTaskTitle, parseTaskTitle } from '../task-title.js';
import type { ProjectConfig, ProjectLedger } from '../project.js';

export const sha256Hex = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');

export interface PromptProjectLookup {
  readonly ledger: ProjectLedger;
  config(taskId: string): ProjectConfig | null;
  executionProfile(taskId: string): ExecutionProfile | null;
  instructions(taskId: string): string;
}

export class PromptAssembler {
  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly executionRouter: ExecutionRouter,
    private readonly projects: PromptProjectLookup,
    private readonly reportProblem: (scope: string, error: unknown) => void,
  ) {}

  resolveDefaultBackend(): ExecutionBackend {
    const configured = this.config.execution.coordinator.backend as ExecutionBackend;
    if (this.executionRouter.hasBackend(configured)) return configured;
    if (this.executionRouter.hasBackend('codex')) return 'codex';
    const first = supportedExecutionBackends.find(backend => this.executionRouter.hasBackend(backend));
    if (!first) throw new Error('No execution backends are registered');
    return first;
  }

  resolveTitleBackend(): ExecutionBackend {
    const configured = this.config.execution.coordinator.backend as ExecutionBackend;
    if (this.executionRouter.hasBackend(configured)
      && typeof this.executionRouter.backendFor(configured).summarizeTitle === 'function') {
      return configured;
    }
    for (const backend of supportedExecutionBackends) {
      if (this.executionRouter.hasBackend(backend)
        && typeof this.executionRouter.backendFor(backend).summarizeTitle === 'function') {
        return backend;
      }
    }
    return this.resolveDefaultBackend();
  }

  resolveThreadBackend(threadId: string): ExecutionBackend {
    const taskBackend = this.store.taskForThread(threadId)?.threadBackend;
    if (taskBackend && (supportedExecutionBackends as readonly string[]).includes(taskBackend)) {
      return taskBackend as ExecutionBackend;
    }
    const archived = this.store.meta(`project-archived-thread-backend:${threadId}`);
    if (archived && (supportedExecutionBackends as readonly string[]).includes(archived)) {
      return archived as ExecutionBackend;
    }
    if (this.executionRouter.hasBackend('codex')) return 'codex';
    const first = supportedExecutionBackends.find(backend => this.executionRouter.hasBackend(backend));
    if (!first) throw new Error('No execution backends are registered');
    return first;
  }

  threadBackend(task: Task): ExecutionBackend {
    return (task.threadBackend ?? (task.threadId ? 'codex' : this.executionProfile(task).backend)) as ExecutionBackend;
  }

  executionProfile(task: Task): ExecutionProfile {
    const profile = this.projects.executionProfile(task.id);
    if (profile) return profile;
    throw new Error('Task has no execution role');
  }

  executionDirectory(task: Task): string {
    const project = this.projects.config(task.id);
    if (!project) throw new Error('The execution project is unavailable');
    return project.directory;
  }

  requireMember(task: Task) {
    const member = this.projects.ledger.membership(task.id);
    if (!member) throw new Error('Formal execution requires a project coordinator or delegated Worker');
    if (!this.projects.config(task.id)) throw new Error('The execution project is unavailable');
    return member;
  }

  assertThreadBackendMatches(task: Task, profile: ExecutionProfile): void {
    if (!task.threadId) return;
    const bound = task.threadBackend ?? 'codex';
    if (bound !== profile.backend) {
      throw new ExecutionBackendMismatchError(task.id, task.threadId, bound, profile.backend);
    }
  }

  deliveredInstructionsKey(taskId: string, threadId: string): string {
    return `delivered-instructions-hash:${taskId}:${threadId}`;
  }

  markInstructionsDelivered(taskId: string, threadId: string, hash: string): void {
    this.store.setMeta(this.deliveredInstructionsKey(taskId, threadId), hash);
  }

  async pendingInstructionsUpdate(task: Task, threadId: string): Promise<{ text: string; hash: string } | null> {
    if (!this.projects.ledger.membership(task.id)) return null;
    const text = await this.instructions(task);
    const hash = sha256Hex(text);
    if (this.store.meta(this.deliveredInstructionsKey(task.id, threadId)) === hash) return null;
    return { text, hash };
  }

  async rolePrompt(role: 'coordinator' | 'worker'): Promise<string> {
    const prefix = import.meta.url.endsWith('.ts') ? '../../' : '../../../';
    const builtIn = new URL(`${prefix}prompts/${role === 'coordinator' ? 'coordinator' : 'worker'}.md`, import.meta.url);
    if (role === 'worker') return readFile(builtIn, 'utf8');
    const configured = this.config.engineering?.coordinatorPromptPath;
    const source = configured ?? builtIn;
    const content = await readFile(source, 'utf8');
    if (!content.trim()) throw new Error(`Coordinator prompt file must be nonempty: ${configured ?? fileURLToPath(builtIn)}`);
    return content;
  }

  async instructions(task: Task): Promise<string> {
    const membership = this.requireMember(task);
    const rolePrompt = await this.rolePrompt(membership.role);
    const backend = this.executionProfile(task).backend;
    const backendNote = backend === 'agy'
      ? '\nThe orchestrator provides project_action, send_agent_message, and send_group_message directly as MCP tools; invoke them directly rather than shell fallback scripts. Do not create background daemon schedules that outlive the current turn.'
      : '';
    const delegation = membership.role === 'worker' && task.source.kind === 'dispatch' ? task.source.prompt : null;
    const prompt = rolePrompt + (delegation ? `\nDelegation from your project coordinator:\n${delegation}` : '')
      + this.projects.instructions(task.id) + backendNote;
    const skill = this.config.engineering?.skillPath;
    return `${prompt}\nExecution environment: ${JSON.stringify({ cwd: this.executionDirectory(task), taskDataDirectory: task.contextDirectory })}. Follow the project instructions in the current working directory.${skill ? ` Engineering skill path: ${JSON.stringify(skill)}.` : ''}`;
  }

  async groupTitle(task: Task, isStopping: () => boolean, abortSignal: AbortSignal): Promise<string> {
    const fallback = presentTaskSource(task.source, 100).title;
    const text = task.source.kind === 'dispatch' ? task.source.prompt.trim() : '';
    const hasTitleBackend = supportedExecutionBackends.some(backend =>
      this.executionRouter.hasBackend(backend) && typeof this.executionRouter.backendFor(backend).summarizeTitle === 'function');
    const titleBackend = this.resolveTitleBackend();
    const titleTimeoutMs = titleBackend === 'agy'
      ? this.config.execution.backends.agy.titleTimeoutMs
      : this.config.execution.backends.codex.titleTimeoutMs;
    if (!text || fitsTaskTitle(text) || !hasTitleBackend) return fallback;
    try {
      await mkdir(task.contextDirectory, { recursive: true, mode: 0o700 });
      const signal = AbortSignal.any([abortSignal, AbortSignal.timeout(titleTimeoutMs)]);
      return parseTaskTitle(await this.executionRouter.summarizeTitle({ taskId: task.id, cwd: task.contextDirectory, text, signal })) ?? fallback;
    } catch (error) {
      if (isStopping() || abortSignal.aborted) return fallback;
      this.reportProblem(`title:${task.id}`, `Group title summary failed; using the task text: ${errorMessage(error)}`);
      return fallback;
    }
  }
}
