import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import type { Config } from '../config.js';
import { errorMessage, ExecutionBackendMismatchError, presentTaskSource, type ProjectConfig, type Task } from '../domain.js';
import {
  DEFAULT_EXECUTION_NODE,
  executionProfileRoute,
  executionRouteKey,
  normalizeExecutionNode,
  remoteProjectDirectory,
  remoteSkillPath,
  remoteTaskDirectory,
  supportedExecutionBackends,
  type ExecutionBackend,
  type ExecutionNodeConfig,
  type ExecutionProfile,
  type ExecutionRoute,
} from '../execution.js';
import type { ExecutionRouter } from '../adapters/execution-router.js';
import type { ControlPlaneStore } from '../storage/index.js';
import { fitsTaskTitle, parseTaskTitle } from '../task-title.js';
import {
  builtInRolePromptPath,
  composeCoordinatorInstructions,
  composeWorkerInstructions,
  CoordinatorPromptRegistry,
  sha256Hex,
} from './coordinator-prompts.js';

export { sha256Hex };

export interface PromptProjectLookup {
  config(taskId: string): ProjectConfig | null;
  executionProfile(taskId: string): ExecutionProfile | null;
  runtimeDescriptor(taskId: string): {
    role: 'coordinator' | 'worker';
    projectId: string;
    taskId: string;
    coordinatorTaskId: string;
    directory: string;
    repositories: string[];
    projectInstructions: string;
  } | null;
}

export class PromptAssembler {
  private readonly coordinatorPrompts = new CoordinatorPromptRegistry();

  constructor(
    private readonly config: Config,
    private readonly store: ControlPlaneStore,
    private readonly executionRouter: ExecutionRouter,
    private readonly projects: PromptProjectLookup,
    private readonly reportProblem: (scope: string, error: unknown) => void,
  ) {}

  async prime(): Promise<void> {
    await this.coordinatorPrompts.prime(this.config, this.reportProblem);
  }

  resolveDefaultBackend(): ExecutionBackend {
    const configured = this.config.execution.coordinator.backend as ExecutionBackend;
    if (this.executionRouter.hasBackend(configured)) return configured;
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

  resolveThreadRoute(threadId: string): ExecutionRoute {
    return this.store.actors.resolveThreadRoute(threadId) ?? { backend: this.resolveDefaultBackend(), node: DEFAULT_EXECUTION_NODE };
  }

  threadRoute(task: Task): ExecutionRoute {
    if (task.threadBackend) return { backend: task.threadBackend as ExecutionBackend, node: normalizeExecutionNode(task.threadNode) };
    if (!task.threadId) return this.executionRoute(task);
    throw new Error(`Thread ${task.threadId} on task ${task.id} is missing persisted threadBackend`);
  }

  executionProfile(task: Task): ExecutionProfile {
    const profile = this.projects.executionProfile(task.id);
    if (profile) return profile;
    throw new Error('Task has no execution role');
  }

  executionRoute(task: Task): ExecutionRoute {
    return executionProfileRoute(this.executionProfile(task));
  }

  remoteExecutionNode(task: Task): { name: string; config: ExecutionNodeConfig } | null {
    const { node } = this.executionRoute(task);
    if (node === DEFAULT_EXECUTION_NODE) return null;
    const config = this.config.execution.nodes?.[node];
    if (!config) throw new Error(`Execution node "${node}" is not configured`);
    return { name: node, config };
  }

  executionDirectory(task: Task): string {
    const project = this.projects.config(task.id);
    if (!project) throw new Error('The execution project is unavailable');
    const remote = this.remoteExecutionNode(task);
    return remote ? remoteProjectDirectory(remote.config, project.id, project.directory, homedir()) : project.directory;
  }

  executionContextDirectory(task: Task): string {
    const remote = this.remoteExecutionNode(task);
    return remote ? remoteTaskDirectory(remote.config, task.id) : task.contextDirectory;
  }

  executionSkillPath(task: Task): string | null {
    const skill = this.config.engineering?.skillPath;
    if (!skill) return null;
    const remote = this.remoteExecutionNode(task);
    return remote ? remoteSkillPath(remote.config, skill, homedir()) : skill;
  }

  requireMember(task: Task) {
    const member = this.store.actors.membership(task.id);
    if (!member) throw new Error('Formal execution requires a project coordinator or delegated Worker');
    if (!this.projects.config(task.id)) throw new Error('The execution project is unavailable');
    return member;
  }

  assertThreadRouteMatches(task: Task, profile: ExecutionProfile): void {
    if (!task.threadId) return;
    const bound = this.threadRoute(task);
    const expected = executionProfileRoute(profile);
    const boundKey = executionRouteKey(bound.backend, bound.node);
    const expectedKey = executionRouteKey(expected.backend, expected.node);
    if (boundKey !== expectedKey) {
      throw new ExecutionBackendMismatchError(task.id, task.threadId, boundKey, expectedKey);
    }
  }

  markInstructionsDelivered(taskId: string, hash: string): void {
    this.store.actors.setDeliveredInstructionsHash(taskId, hash);
  }

  async pendingInstructionsUpdate(task: Task): Promise<{ text: string; hash: string } | null> {
    if (!this.store.actors.membership(task.id)) return null;
    const text = await this.instructions(task);
    const hash = sha256Hex(text);
    if (this.store.actors.deliveredInstructionsHash(task.id) === hash) return null;
    return { text, hash };
  }

  async instructions(task: Task): Promise<string> {
    const membership = this.requireMember(task);
    const project = this.projects.config(task.id);
    const descriptor = this.projects.runtimeDescriptor(task.id);
    if (!project || !descriptor) throw new Error('Project configuration unavailable');
    const route = this.executionRoute(task);
    const backendGuidance = this.executionRouter.promptGuidanceFor(route.backend, route.node) ?? null;
    const runtime = {
      projectId: descriptor.projectId,
      taskId: descriptor.taskId,
      coordinatorTaskId: descriptor.coordinatorTaskId,
      directory: descriptor.directory,
      cwd: this.executionDirectory(task),
      repositories: descriptor.repositories,
      projectInstructions: descriptor.projectInstructions,
      backendGuidance,
      taskDataDirectory: this.executionContextDirectory(task),
      skillPath: this.executionSkillPath(task),
    };
    if (membership.role === 'coordinator') {
      const base = await this.coordinatorPrompts.resolveBase(this.config, this.reportProblem);
      const overlay = await this.coordinatorPrompts.resolveOverlay(project, this.reportProblem);
      return composeCoordinatorInstructions({
        baseContent: base.layer.content,
        overlayContent: overlay.layer?.content ?? null,
        runtime,
      }).text;
    }
    const workerBaseContent = await readFile(builtInRolePromptPath('worker'), 'utf8');
    const delegation = task.source.kind === 'dispatch' ? task.source.prompt : null;
    return composeWorkerInstructions({ workerBaseContent, delegation, runtime });
  }

  async groupTitle(task: Task, isStopping: () => boolean, abortSignal: AbortSignal): Promise<string> {
    const fallback = presentTaskSource(task.source, 100).title;
    const text = task.source.kind === 'dispatch' ? task.source.prompt.trim() : '';
    const hasTitleBackend = supportedExecutionBackends.some(backend =>
      this.executionRouter.hasBackend(backend) && typeof this.executionRouter.backendFor(backend).summarizeTitle === 'function');
    const titleBackend = this.resolveTitleBackend();
    const titleTimeoutMs = this.executionRouter.titleTimeoutMsFor(titleBackend)
      ?? this.config.execution.backends[titleBackend].titleTimeoutMs;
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
