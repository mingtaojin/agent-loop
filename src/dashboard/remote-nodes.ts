import { randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { applyReloadableConfig, configSchema, loadConfig, remoteNodeAgySettings, type Config } from '../config.js';
import type { ExecutionRouter } from '../adapters/execution-router.js';
import type { SshRemoteFiles } from '../adapters/ssh.js';
import {
  collectRemoteNodeRuntimeStatus,
  listLocalLanIpv4Addresses,
  probeRemoteNode,
  syncRemoteExecutionRuntime,
  type RemoteExecutionSyncReport,
  type RemoteNodeProbeResult,
} from '../control/remote-sync.js';
import {
  DEFAULT_EXECUTION_NODE,
  executionNodeHostSchema,
  executionNodeNameSchema,
  isWildcardHost,
  normalizeExecutionNode,
  type ExecutionNodeConfig,
} from '../execution.js';

const optionalTrimmedString = z.string().trim().optional().transform(value => (value && value.length > 0 ? value : undefined));

const absolutePosixPathOptional = optionalTrimmedString.refine(
  value => value === undefined || posix.isAbsolute(value),
  '远端路径必须为 POSIX 绝对路径（以 / 开头）',
);

const nodeHostOptional = optionalTrimmedString.refine(
  value => value === undefined || executionNodeHostSchema.safeParse(value).success,
  '远端主机/IP 格式无效（不能含空格或以 - 开头）',
);

const updateNodeEntrySchema = z.strictObject({
  sshTarget: z.string().trim().min(1, 'SSH 目标不能为空').refine(value => !value.startsWith('-'), 'SSH 目标不能以 - 开头'),
  host: nodeHostOptional,
  sshArgs: z.array(z.string().trim().min(1)).max(32).optional(),
  remoteHome: absolutePosixPathOptional,
  remoteDataDir: absolutePosixPathOptional,
  remoteSkillPath: absolutePosixPathOptional,
  projectDirectories: z.record(z.string().trim().min(1), z.string().trim()).optional(),
  agyExecutable: optionalTrimmedString,
});

const updateRemoteNodesPayloadSchema = z.strictObject({
  mcpPublicHost: optionalTrimmedString,
  nodes: z.record(z.string(), updateNodeEntrySchema),
});

const probeRemoteNodePayloadSchema = z.strictObject({
  nodeName: optionalTrimmedString,
  sshTarget: z.string().trim().min(1, 'SSH 目标不能为空').refine(value => !value.startsWith('-'), 'SSH 目标不能以 - 开头'),
  host: nodeHostOptional,
  sshArgs: z.array(z.string().trim().min(1)).max(32).optional(),
  agyExecutable: optionalTrimmedString,
  mcpPublicHost: optionalTrimmedString,
  projectDirectories: z.record(z.string().trim().min(1), z.string().trim()).optional(),
});

export interface RemoteNodeView {
  name: string;
  transport: 'ssh';
  sshTarget: string;
  host: string;
  sshArgs: string[];
  remoteHome: string;
  remoteDataDir: string;
  remoteSkillPath: string;
  projectDirectories: Record<string, string>;
  agyExecutable: string;
  workerProfilesEnabled: boolean;
  activeWorkCount: number;
  mcpListeningPort: number | null;
}

export interface RemoteNodesSnapshot {
  configured: boolean;
  editable: boolean;
  readonlyReason: string | null;
  localLanIps: string[];
  mcpCallback: {
    listenHost: string;
    listenPort: number;
    publicHost: string;
  };
  projects: Array<{ id: string; name: string; directory: string }>;
  nodes: RemoteNodeView[];
}

export interface SaveRemoteNodesResult {
  ok: true;
  snapshot: RemoteNodesSnapshot;
  sync: RemoteExecutionSyncReport;
  note: string;
}

export interface RemoteNodesController {
  snapshot(options: { editable: boolean; readonlyReason: string | null }): RemoteNodesSnapshot;
  save(rawPayload: unknown, access: { editable: boolean; readonlyReason: string | null }): Promise<SaveRemoteNodesResult>;
  probe(rawPayload: unknown): Promise<RemoteNodeProbeResult>;
}

function formatZodError(error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) return '远端节点与网络配置校验失败';
  const path = first.path.join('.');
  return path ? `${path}: ${first.message}` : first.message;
}

async function atomicWriteJsonFile(targetPath: string, content: string): Promise<void> {
  const tmpPath = join(dirname(targetPath), `.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmpPath, content, 'utf8');
    await rename(tmpPath, targetPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

function cleanProjectDirectories(input: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawId, rawPath] of Object.entries(input ?? {})) {
    const id = rawId.trim();
    const value = rawPath.trim();
    if (!id || !value) continue;
    if (!posix.isAbsolute(value)) {
      throw new Error(`项目 ${id} 的远端目录「${value}」必须是 POSIX 绝对路径（以 / 开头）`);
    }
    out[id] = value;
  }
  return out;
}

function buildNodeRawConfig(
  existingRaw: Record<string, unknown> | undefined,
  input: z.infer<typeof updateNodeEntrySchema>,
): Record<string, unknown> {
  const next: Record<string, unknown> = existingRaw ? structuredClone(existingRaw) : {};
  next.transport = 'ssh';
  next.sshTarget = input.sshTarget;
  if (input.host) next.host = input.host;
  else delete next.host;

  if (input.sshArgs && input.sshArgs.length > 0) next.sshArgs = input.sshArgs;
  else delete next.sshArgs;

  if (input.remoteHome) next.remoteHome = input.remoteHome;
  else delete next.remoteHome;

  if (input.remoteDataDir) next.remoteDataDir = input.remoteDataDir;
  else delete next.remoteDataDir;

  if (input.remoteSkillPath) next.remoteSkillPath = input.remoteSkillPath;
  else delete next.remoteSkillPath;

  const projectDirs = cleanProjectDirectories(input.projectDirectories);
  if (Object.keys(projectDirs).length > 0) next.projectDirectories = projectDirs;
  else delete next.projectDirectories;

  const existingAgy = next.agy && typeof next.agy === 'object' && !Array.isArray(next.agy)
    ? structuredClone(next.agy as Record<string, unknown>)
    : {};
  if (input.agyExecutable) {
    existingAgy.executable = input.agyExecutable;
    next.agy = existingAgy;
  } else {
    delete existingAgy.executable;
    if (Object.keys(existingAgy).length > 0) next.agy = existingAgy;
    else delete next.agy;
  }
  return next;
}

export function createRemoteNodesController(options: {
  config: Config;
  configPath: string;
  executionRouter?: ExecutionRouter;
  remoteFiles?: SshRemoteFiles;
  listLocalIps?: () => string[];
  probeNode?: typeof probeRemoteNode;
  onSynced?: (report: RemoteExecutionSyncReport) => void | Promise<void>;
}): RemoteNodesController {
  let writeChain = Promise.resolve();
  const serializeWrite = <T>(work: () => Promise<T>): Promise<T> => {
    const next = writeChain.then(work, work);
    writeChain = next.then(() => undefined, () => undefined);
    return next;
  };
  const getLocalIps = options.listLocalIps ?? listLocalLanIpv4Addresses;
  const runProbe = options.probeNode ?? probeRemoteNode;

  const buildSnapshot = (access: { editable: boolean; readonlyReason: string | null }): RemoteNodesSnapshot => {
    const runtimeStatus = options.executionRouter ? collectRemoteNodeRuntimeStatus(options.executionRouter) : {};
    const enabledWorkerNodes = new Set(
      options.config.execution.worker
        .map(profile => normalizeExecutionNode(profile.node))
        .filter(node => node !== DEFAULT_EXECUTION_NODE),
    );
    const nodes: RemoteNodeView[] = Object.entries(options.config.execution.nodes ?? {}).map(([name, node]) => {
      const agy = remoteNodeAgySettings(options.config.execution, node);
      const status = runtimeStatus[name] ?? { activeWorkCount: 0, mcpListeningPort: null };
      return {
        name,
        transport: node.transport,
        sshTarget: node.sshTarget,
        host: node.host ?? '',
        sshArgs: [...node.sshArgs],
        remoteHome: node.remoteHome ?? '',
        remoteDataDir: node.remoteDataDir ?? '',
        remoteSkillPath: node.remoteSkillPath ?? '',
        projectDirectories: { ...node.projectDirectories },
        agyExecutable: node.agy?.executable ?? agy.executable,
        workerProfilesEnabled: enabledWorkerNodes.has(name),
        activeWorkCount: status.activeWorkCount,
        mcpListeningPort: status.mcpListeningPort,
      };
    });
    return {
      configured: true,
      editable: access.editable,
      readonlyReason: access.readonlyReason,
      localLanIps: getLocalIps(),
      mcpCallback: {
        listenHost: options.config.execution.backends.agy.mcpHost,
        listenPort: options.config.execution.backends.agy.mcpPort,
        publicHost: options.config.execution.backends.agy.mcpPublicHost ?? '',
      },
      projects: options.config.projects.map(project => ({
        id: project.id,
        name: project.name,
        directory: project.directory,
      })),
      nodes,
    };
  };

  return {
    snapshot(access) {
      return buildSnapshot(access);
    },

    async probe(rawPayload) {
      const parsed = probeRemoteNodePayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        throw new Error(formatZodError(parsed.error));
      }
      const data = parsed.data;
      const publicHost = data.mcpPublicHost ?? options.config.execution.backends.agy.mcpPublicHost;
      if (publicHost && isWildcardHost(publicHost)) {
        throw new Error('本机回调 IP 不能填写通配地址（0.0.0.0 或 ::），请填写具体局域网 IP');
      }
      const projectDirs = cleanProjectDirectories(data.projectDirectories);
      return await runProbe(
        {
          ...(data.nodeName ? { nodeName: data.nodeName } : {}),
          sshTarget: data.sshTarget,
          ...(data.host ? { host: data.host } : {}),
          ...(data.sshArgs ? { sshArgs: data.sshArgs } : {}),
          ...(data.agyExecutable ? { agyExecutable: data.agyExecutable } : {}),
          ...(publicHost ? { mcpPublicHost: publicHost } : {}),
          mcpListenHost: options.config.execution.backends.agy.mcpHost,
          projectDirectories: projectDirs,
        },
        { executionRouter: options.executionRouter },
      );
    },

    async save(rawPayload, access) {
      const parsed = updateRemoteNodesPayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        throw new Error(formatZodError(parsed.error));
      }
      const { mcpPublicHost, nodes: incomingNodes } = parsed.data;

      return serializeWrite(async () => {
        const normalizedNodes: Record<string, z.infer<typeof updateNodeEntrySchema>> = {};
        for (const [rawName, entry] of Object.entries(incomingNodes)) {
          const name = rawName.trim();
          if (name === DEFAULT_EXECUTION_NODE) {
            throw new Error(`节点名 "${DEFAULT_EXECUTION_NODE}" 为本机保留名称，不能用作远端节点`);
          }
          if (!executionNodeNameSchema.safeParse(name).success) {
            throw new Error(`远端节点名称「${name}」格式无效，仅允许小写字母、数字、点、下划线或连字符`);
          }
          if (Object.prototype.hasOwnProperty.call(normalizedNodes, name)) {
            throw new Error(`远端节点名称「${name}」重复`);
          }
          normalizedNodes[name] = entry;
        }

        const incomingNames = new Set(Object.keys(normalizedNodes));
        const runtimeStatus = options.executionRouter ? collectRemoteNodeRuntimeStatus(options.executionRouter) : {};
        for (const existingName of Object.keys(options.config.execution.nodes ?? {})) {
          if (!incomingNames.has(existingName) && (runtimeStatus[existingName]?.activeWorkCount ?? 0) > 0) {
            throw new Error(`远端节点「${existingName}」当前仍有 ${runtimeStatus[existingName]!.activeWorkCount} 个进行中任务，暂不可删除`);
          }
        }

        if (incomingNames.size > 0) {
          if (!mcpPublicHost) {
            throw new Error('已配置远端执行节点时，必须填写本机局域网回调 IP（mcpPublicHost）');
          }
          if (isWildcardHost(mcpPublicHost) || /\s/.test(mcpPublicHost)) {
            throw new Error('本机局域网回调 IP 不能是 0.0.0.0 / :: 或包含空格');
          }
        } else if (mcpPublicHost && (isWildcardHost(mcpPublicHost) || /\s/.test(mcpPublicHost))) {
          throw new Error('本机局域网回调 IP 不能是 0.0.0.0 / :: 或包含空格');
        }

        const rawText = await readFile(options.configPath, 'utf8');
        let rawConfig: unknown;
        try {
          rawConfig = JSON.parse(rawText);
        } catch {
          throw new Error('本地配置文件当前不是有效的 JSON，请先修复后再保存');
        }
        if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
          throw new Error('本地配置文件根节点格式无效');
        }

        const candidate = structuredClone(rawConfig) as Record<string, unknown>;
        const execution = (candidate.execution && typeof candidate.execution === 'object' && !Array.isArray(candidate.execution)
          ? structuredClone(candidate.execution as Record<string, unknown>)
          : {}) as Record<string, unknown>;

        const rawNodes = (execution.nodes && typeof execution.nodes === 'object' && !Array.isArray(execution.nodes)
          ? execution.nodes as Record<string, Record<string, unknown>>
          : {});

        const nextRawNodes: Record<string, Record<string, unknown>> = {};
        for (const [name, entry] of Object.entries(normalizedNodes)) {
          nextRawNodes[name] = buildNodeRawConfig(rawNodes[name], entry);
        }
        if (Object.keys(nextRawNodes).length > 0) {
          execution.nodes = nextRawNodes;
        } else {
          delete execution.nodes;
        }

        // Remove worker profiles referencing deleted nodes; auto-clone local agy profiles for newly added nodes.
        const prevNames = new Set(Object.keys(options.config.execution.nodes ?? {}));
        if (Array.isArray(execution.worker)) {
          const filteredWorkers = execution.worker.filter(item => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return true;
            const node = (item as Record<string, unknown>).node;
            if (typeof node !== 'string' || !node || node === DEFAULT_EXECUTION_NODE) return true;
            return incomingNames.has(node);
          });
          const localAgyTemplates = filteredWorkers.filter(item => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
            const rec = item as Record<string, unknown>;
            return rec.backend === 'agy' && (!rec.node || rec.node === DEFAULT_EXECUTION_NODE);
          }) as Record<string, unknown>[];
          for (const addedName of incomingNames) {
            if (prevNames.has(addedName)) continue;
            const alreadyHasProfile = filteredWorkers.some(item =>
              item && typeof item === 'object' && !Array.isArray(item) && (item as Record<string, unknown>).node === addedName,
            );
            if (!alreadyHasProfile && localAgyTemplates.length > 0) {
              for (const template of localAgyTemplates) {
                filteredWorkers.push({
                  backend: 'agy',
                  node: addedName,
                  model: template.model,
                  reasoningEffort: template.reasoningEffort,
                });
              }
            }
          }
          execution.worker = filteredWorkers;
        }

        const backends = (execution.backends && typeof execution.backends === 'object' && !Array.isArray(execution.backends)
          ? structuredClone(execution.backends as Record<string, unknown>)
          : {}) as Record<string, unknown>;
        const agyBackend = (backends.agy && typeof backends.agy === 'object' && !Array.isArray(backends.agy)
          ? structuredClone(backends.agy as Record<string, unknown>)
          : {}) as Record<string, unknown>;
        if (mcpPublicHost) {
          agyBackend.mcpPublicHost = mcpPublicHost;
          if (!agyBackend.mcpHost) agyBackend.mcpHost = '0.0.0.0';
          if (agyBackend.mcpPort === undefined) agyBackend.mcpPort = 0;
        } else {
          delete agyBackend.mcpPublicHost;
        }
        backends.agy = agyBackend;
        execution.backends = backends;
        candidate.execution = execution;

        const validated = configSchema.safeParse(candidate);
        if (!validated.success) {
          throw new Error(formatZodError(validated.error));
        }

        const prevNodesSnapshot: Record<string, ExecutionNodeConfig> = options.config.execution.nodes ?? {};
        const prevPublicHost = options.config.execution.backends.agy.mcpPublicHost ?? '';
        const nothingChanged = isDeepStrictEqual(prevNodesSnapshot, validated.data.execution.nodes ?? {})
          && prevPublicHost === (validated.data.execution.backends.agy.mcpPublicHost ?? '');

        if (nothingChanged) {
          return {
            ok: true,
            snapshot: buildSnapshot(access),
            sync: { addedNodes: [], updatedNodes: [], removedNodes: [], resetNodes: [], deferredNodes: [] },
            note: '远端节点与网络配置未发生变化，保持当前生效配置。',
          };
        }

        const formatted = JSON.stringify(candidate, null, 2) + '\n';
        await atomicWriteJsonFile(options.configPath, formatted);

        const reloaded = await loadConfig(options.configPath);
        applyReloadableConfig(options.config, reloaded);

        let sync: RemoteExecutionSyncReport = {
          addedNodes: [],
          updatedNodes: [],
          removedNodes: [],
          resetNodes: [],
          deferredNodes: [],
        };
        if (options.executionRouter) {
          sync = await syncRemoteExecutionRuntime(options.config, options.executionRouter, options.remoteFiles);
          await options.onSynced?.(sync);
        }

        const details: string[] = [];
        if (sync.addedNodes.length) details.push(`新增节点 ${sync.addedNodes.join('、')}`);
        if (sync.resetNodes.length) details.push(`已刷新空闲连接 ${sync.resetNodes.join('、')}`);
        if (sync.removedNodes.length) details.push(`已移除节点 ${sync.removedNodes.join('、')}`);
        if (sync.deferredNodes.length) {
          details.push(
            `保留在途任务不中断（${sync.deferredNodes.map(item => `${item.name} 有 ${item.activeWorkCount} 个进行中任务`).join('，')}，新派单与后续重连立即使用新地址）`,
          );
        }
        const note = details.length > 0
          ? `远端节点与局域网配置已保存并立即热生效（无需重启）：${details.join('；')}。`
          : '远端节点与局域网配置已保存并立即热生效（无需重启，新派发任务将直接使用最新地址）。';

        return {
          ok: true,
          snapshot: buildSnapshot(access),
          sync,
          note,
        };
      });
    },
  };
}
