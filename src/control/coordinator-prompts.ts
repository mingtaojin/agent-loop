import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { Config } from '../config.js';
import { errorMessage, type ProjectConfig } from '../domain.js';
import {
  DEFAULT_EXECUTION_NODE,
  executionBackendPromptGuidance,
  executionProfileRoute,
  remoteProjectDirectory,
  remoteSkillPath,
  remoteTaskDirectory,
  type ExecutionRoute,
} from '../execution.js';
import type { ControlPlaneStore } from '../storage/index.js';

export const sha256Hex = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');

export const COORDINATOR_PROMPT_LAYER_ORDER = [
  'role_prompt',
  'project_and_runtime',
  'dynamic_board_and_rules',
] as const;

export type CoordinatorPromptLayerName = typeof COORDINATOR_PROMPT_LAYER_ORDER[number];

export function builtInRolePromptPath(role: 'coordinator' | 'worker'): string {
  const prefix = import.meta.url.endsWith('.ts') ? '../../' : '../../../';
  return fileURLToPath(new URL(`${prefix}prompts/${role === 'coordinator' ? 'coordinator' : 'worker'}.md`, import.meta.url));
}

export function resolveRolePromptSource(
  config: Config,
  role: 'coordinator' | 'worker',
): { kind: 'built-in' | 'configured'; path: string } {
  const configured = role === 'coordinator' ? config.prompts?.coordinator : config.prompts?.worker;
  return configured
    ? { kind: 'configured', path: configured }
    : { kind: 'built-in', path: builtInRolePromptPath(role) };
}

export interface PromptSourceInfo {
  readonly kind: 'built-in' | 'configured';
  readonly path: string;
  readonly sha256: string;
}

export async function readValidatedPromptFile(filePath: string, label: string): Promise<{ path: string; content: string; sha256: string }> {
  await access(filePath, constants.R_OK);
  const info = await stat(filePath);
  if (!info.isFile()) {
    throw new Error(`${label} must be a readable, nonempty file: ${filePath}`);
  }
  const content = await readFile(filePath, 'utf8');
  if (!content.trim()) {
    throw new Error(`${label} must be a readable, nonempty file: ${filePath}`);
  }
  return { path: filePath, content, sha256: sha256Hex(content) };
}

export interface RuntimeContextSectionInput {
  readonly role: 'coordinator' | 'worker';
  readonly projectId: string;
  readonly taskId: string;
  readonly coordinatorTaskId: string;
  readonly directory: string;
  readonly cwd: string;
  readonly repositories: readonly string[];
  readonly projectInstructions: string;
  readonly backendGuidance?: string | null;
  readonly taskDataDirectory: string;
  readonly skillPath: string | null;
}

export function formatProjectAndRuntimeSection(input: RuntimeContextSectionInput): string {
  const lines = ['## 当前项目与运行环境', ''];
  const projectNote = input.projectInstructions.trim();
  if (projectNote) lines.push(`- 项目说明：${projectNote}`);
  const repositories = input.repositories.join(', ') || '（无）';
  lines.push(
    `- 身份与目录：角色=${input.role}；项目=${input.projectId}；当前 taskId=${input.taskId}；协调者 taskId=${input.coordinatorTaskId}；项目目录=${input.directory}；关联仓库=${repositories}`,
  );
  const environment = { cwd: input.cwd, taskDataDirectory: input.taskDataDirectory };
  lines.push(
    `- 运行环境：${JSON.stringify(environment)}（遵循当前工作目录中的项目说明${input.skillPath ? `；工程技能路径：${JSON.stringify(input.skillPath)}` : ''}）`,
  );
  if (input.backendGuidance) lines.push(`- MCP 工具：${input.backendGuidance}`);
  return lines.join('\n');
}

export interface ComposedCoordinatorPrompt {
  readonly text: string;
  readonly sha256: string;
  readonly rolePromptHash: string;
  readonly projectInstructionsHash: string;
}

export function composeCoordinatorInstructions(input: {
  readonly roleContent: string;
  readonly runtime: Omit<RuntimeContextSectionInput, 'role'>;
}): ComposedCoordinatorPrompt {
  const rolePrompt = input.roleContent.trimEnd();
  const projectAndRuntime = formatProjectAndRuntimeSection({ ...input.runtime, role: 'coordinator' });
  const text = `${rolePrompt}\n\n${projectAndRuntime}`;
  return {
    text,
    sha256: sha256Hex(text),
    rolePromptHash: sha256Hex(rolePrompt),
    projectInstructionsHash: sha256Hex(input.runtime.projectInstructions),
  };
}

export function composeWorkerInstructions(input: {
  readonly roleContent: string;
  readonly delegation: string | null;
  readonly runtime: Omit<RuntimeContextSectionInput, 'role'>;
}): string {
  const parts = [
    input.roleContent.trimEnd(),
    ...(input.delegation ? [`## 本次派单说明\n\n${input.delegation}`] : []),
    formatProjectAndRuntimeSection({ ...input.runtime, role: 'worker' }),
  ];
  return parts.join('\n\n');
}

export interface CoordinatorPromptDiagnostic {
  readonly projectId: string;
  readonly projectName: string;
  readonly coordinatorTaskId: string | null;
  readonly layerOrder: readonly CoordinatorPromptLayerName[];
  readonly sources: {
    readonly rolePrompt: PromptSourceInfo | null;
    readonly projectInstructions: {
      readonly present: boolean;
      readonly sha256: string;
    };
  };
  readonly effectiveRolePromptHash: string | null;
  readonly effectiveInstructionsHash: string | null;
  readonly deliveredInstructionsHash: string | null;
  readonly pendingRefresh: boolean | null;
  readonly errors: string[];
}

export interface CoordinatorPromptDiagnosticsSummary {
  readonly layerOrder: readonly CoordinatorPromptLayerName[];
  readonly rolePrompt: PromptSourceInfo | null;
  readonly rolePromptError: string | null;
  readonly workerRolePrompt: PromptSourceInfo | null;
  readonly workerRolePromptError: string | null;
  readonly coordinators: CoordinatorPromptDiagnostic[];
}

function resolveDiagnosticRuntimePaths(
  config: Config,
  project: ProjectConfig,
  task: { id: string; contextDirectory: string },
  storedDirectory: string,
  route: ExecutionRoute,
): { directory: string; cwd: string; taskDataDirectory: string; skillPath: string | null } {
  const remoteNode = route.node !== DEFAULT_EXECUTION_NODE ? config.execution.nodes?.[route.node] : undefined;
  const localHome = homedir();
  const directory = remoteNode
    ? remoteProjectDirectory(remoteNode, project.id, storedDirectory, localHome)
    : storedDirectory;
  const cwd = remoteNode
    ? remoteProjectDirectory(remoteNode, project.id, project.directory, localHome)
    : project.directory;
  const taskDataDirectory = remoteNode
    ? remoteTaskDirectory(remoteNode, task.id)
    : task.contextDirectory;
  const configuredSkill = config.engineering?.skillPath ?? null;
  const skillPath = configuredSkill
    ? (remoteNode ? remoteSkillPath(remoteNode, configuredSkill, localHome) : configuredSkill)
    : null;
  return { directory, cwd, taskDataDirectory, skillPath };
}

export async function inspectCoordinatorPrompts(
  config: Config,
  store?: ControlPlaneStore | null,
): Promise<CoordinatorPromptDiagnosticsSummary> {
  const coordSourceSpec = resolveRolePromptSource(config, 'coordinator');
  let roleSnapshot: { path: string; content: string; sha256: string } | null = null;
  let rolePromptError: string | null = null;
  try {
    roleSnapshot = await readValidatedPromptFile(coordSourceSpec.path, 'Coordinator role prompt');
  } catch (error) {
    rolePromptError = errorMessage(error);
  }
  const roleSource: PromptSourceInfo | null = roleSnapshot
    ? { kind: coordSourceSpec.kind, path: roleSnapshot.path, sha256: roleSnapshot.sha256 }
    : null;

  const workerSourceSpec = resolveRolePromptSource(config, 'worker');
  let workerSnapshot: { path: string; content: string; sha256: string } | null = null;
  let workerRolePromptError: string | null = null;
  try {
    workerSnapshot = await readValidatedPromptFile(workerSourceSpec.path, 'Worker role prompt');
  } catch (error) {
    workerRolePromptError = errorMessage(error);
  }
  const workerRolePrompt: PromptSourceInfo | null = workerSnapshot
    ? { kind: workerSourceSpec.kind, path: workerSnapshot.path, sha256: workerSnapshot.sha256 }
    : null;

  const route = executionProfileRoute(config.execution.coordinator);
  const backendGuidance = executionBackendPromptGuidance(route.backend, 'coordinator');
  const coordinators: CoordinatorPromptDiagnostic[] = [];

  for (const project of config.projects) {
    const errors: string[] = [];
    if (rolePromptError) errors.push(`rolePrompt: ${rolePromptError}`);

    const routing = store ? store.projects.routing(project.id) : null;
    const coordinatorTaskId = routing?.coordinatorTaskId ?? null;
    const coordinatorTask = store && coordinatorTaskId ? store.actors.findTask(coordinatorTaskId) : null;
    const deliveredInstructionsHash = store && coordinatorTaskId
      ? store.actors.deliveredInstructionsHash(coordinatorTaskId)
      : null;

    const effectiveRolePromptHash = roleSnapshot ? sha256Hex(roleSnapshot.content.trimEnd()) : null;

    let effectiveInstructionsHash: string | null = null;
    if (roleSnapshot && routing && coordinatorTask) {
      const runtimePaths = resolveDiagnosticRuntimePaths(config, project, coordinatorTask, routing.directory, route);
      const composed = composeCoordinatorInstructions({
        roleContent: roleSnapshot.content,
        runtime: {
          projectId: routing.id,
          taskId: coordinatorTask.id,
          coordinatorTaskId: routing.coordinatorTaskId,
          directory: runtimePaths.directory,
          cwd: runtimePaths.cwd,
          repositories: project.repositories.map(item => item.name),
          projectInstructions: project.instructions,
          backendGuidance,
          taskDataDirectory: runtimePaths.taskDataDirectory,
          skillPath: runtimePaths.skillPath,
        },
      });
      effectiveInstructionsHash = composed.sha256;
    }

    const pendingRefresh = effectiveInstructionsHash !== null && coordinatorTaskId !== null
      ? deliveredInstructionsHash !== effectiveInstructionsHash
      : null;

    coordinators.push({
      projectId: project.id,
      projectName: project.name,
      coordinatorTaskId,
      layerOrder: COORDINATOR_PROMPT_LAYER_ORDER,
      sources: {
        rolePrompt: roleSource,
        projectInstructions: {
          present: project.instructions.trim().length > 0,
          sha256: sha256Hex(project.instructions),
        },
      },
      effectiveRolePromptHash,
      effectiveInstructionsHash,
      deliveredInstructionsHash,
      pendingRefresh,
      errors,
    });
  }

  return {
    layerOrder: COORDINATOR_PROMPT_LAYER_ORDER,
    rolePrompt: roleSource,
    rolePromptError,
    workerRolePrompt,
    workerRolePromptError,
    coordinators,
  };
}
