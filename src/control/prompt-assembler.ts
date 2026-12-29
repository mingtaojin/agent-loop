import { homedir } from 'node:os';
import type { Config } from '../config.js';
import { ExecutionBackendMismatchError, type ProjectConfig, type Task } from '../domain.js';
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
import {
  composeCoordinatorInstructions,
  composeWorkerInstructions,
  readValidatedPromptFile,
  resolveRolePromptSource,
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
  constructor(
    private readonly config: Config,
    private readonly store: ControlPlaneStore,
    private readonly executionRouter: ExecutionRouter,
    private readonly projects: PromptProjectLookup,
    private readonly reportProblem: (scope: string, error: unknown) => void,
  ) {}

  async prime(): Promise<void> {
    for (const role of ['coordinator', 'worker'] as const) {
      try {
        const source = resolveRolePromptSource(this.config, role);
        await readValidatedPromptFile(source.path, `${role} role prompt`);
      } catch (error) {
        this.reportProblem(`prompt:${role}`, error);
      }
    }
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
    if (task.workerExecution?.placement.kind === 'unbound') {
      throw new Error(`Worker ${task.id} has not been bound to an execution node yet`);
    }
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
    const backendGuidance = this.executionRouter.promptGuidanceFor(route.backend, route.node, membership.role) ?? null;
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
    const roleSource = resolveRolePromptSource(this.config, membership.role);
    const rolePrompt = await readValidatedPromptFile(
      roleSource.path,
      `${membership.role} role prompt`,
    );
    if (membership.role === 'coordinator') {
      return composeCoordinatorInstructions({
        roleContent: rolePrompt.content,
        runtime,
      }).text;
    }
    const delegation = task.source.kind === 'dispatch' ? task.source.prompt : null;
    return composeWorkerInstructions({ roleContent: rolePrompt.content, delegation, runtime });
  }
}
