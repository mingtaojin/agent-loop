import { networkInterfaces } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { AgyAppServer } from '../adapters/agy.js';
import { AgyMcpBridge } from '../adapters/agy-mcp.js';
import { ExecutionRouter } from '../adapters/execution-router.js';
import { runSsh, shellQuote, SshRemoteFiles, type SshEndpoint } from '../adapters/ssh.js';
import { remoteNodeAgySettings, type Config } from '../config.js';
import { errorMessage } from '../domain.js';
import {
  DEFAULT_EXECUTION_NODE,
  executionRouteKey,
  parseExecutionRouteKey,
  remoteAnchorCwd,
  type ExecutionNodeConfig,
} from '../execution.js';
import type { ExecutionPort } from '../ports.js';

export interface RemoteNodeRuntimeStatus {
  activeWorkCount: number;
  mcpListeningPort: number | null;
}

export interface RemoteExecutionSyncReport {
  addedNodes: string[];
  updatedNodes: string[];
  removedNodes: string[];
  resetNodes: string[];
  deferredNodes: Array<{ name: string; activeWorkCount: number }>;
}

export interface RemoteNodeProbeInput {
  nodeName?: string;
  sshTarget: string;
  host?: string;
  sshArgs?: readonly string[];
  agyExecutable?: string;
  mcpPublicHost?: string;
  mcpListenHost?: string;
  projectDirectories?: Readonly<Record<string, string>>;
}

export interface RemoteNodeProbeProjectCheck {
  projectId: string;
  path: string;
  exists: boolean;
}

export interface RemoteNodeProbeResult {
  ok: boolean;
  latencyMs: number;
  sshOk: boolean;
  sshDetail: string;
  remoteIp: string | null;
  agyOk: boolean;
  agyVersion: string | null;
  agyDetail: string;
  mcpCallbackOk: boolean;
  mcpCallbackDetail: string;
  mcpProbePort: number | null;
  projectChecks: RemoteNodeProbeProjectCheck[];
}

export function sshEndpointForNode(node: Pick<ExecutionNodeConfig, 'sshTarget' | 'host' | 'sshArgs'>): SshEndpoint {
  return {
    target: node.sshTarget,
    ...(node.host ? { host: node.host } : {}),
    ...(node.sshArgs.length ? { args: [...node.sshArgs] } : {}),
  };
}

export function buildRemoteAgyServer(config: Config, node: ExecutionNodeConfig): AgyAppServer {
  const { mcpHost, mcpPort, mcpPublicHost } = config.execution.backends.agy;
  return new AgyAppServer({
    ...remoteNodeAgySettings(config.execution, node),
    anchorCwd: remoteAnchorCwd(node),
    transport: {
      kind: 'ssh',
      target: node.sshTarget,
      ...(node.host ? { host: node.host } : {}),
      args: [...node.sshArgs],
    },
    mcp: {
      listenHost: mcpHost,
      listenPort: mcpPort,
      ...(mcpPublicHost ? { publicHost: mcpPublicHost } : {}),
    },
  });
}

export function createRemoteExecution(config: Config): { routes: Record<string, ExecutionPort>; remoteFiles: SshRemoteFiles } {
  const nodes = Object.entries(config.execution.nodes ?? {});
  const routes: Record<string, ExecutionPort> = {};
  for (const [name, node] of nodes) {
    routes[executionRouteKey('agy', name)] = buildRemoteAgyServer(config, node);
  }
  const endpoints = Object.fromEntries(nodes.map(([name, node]) => [name, sshEndpointForNode(node)]));
  return { routes, remoteFiles: new SshRemoteFiles(endpoints) };
}

export function collectRemoteNodeRuntimeStatus(executionRouter: ExecutionRouter): Record<string, RemoteNodeRuntimeStatus> {
  const out: Record<string, RemoteNodeRuntimeStatus> = {};
  for (const key of executionRouter.routeKeys()) {
    const route = parseExecutionRouteKey(key);
    if (route.node === DEFAULT_EXECUTION_NODE || route.backend !== 'agy') continue;
    const port = executionRouter.portFor('agy', route.node);
    if (port instanceof AgyAppServer) {
      out[route.node] = {
        activeWorkCount: port.activeWorkCount(),
        mcpListeningPort: port.currentMcpListeningPort(),
      };
    } else {
      out[route.node] = { activeWorkCount: 0, mcpListeningPort: null };
    }
  }
  return out;
}

export function listLocalLanIpv4Addresses(): string[] {
  const seen = new Set<string>();
  const preferred: string[] = [];
  const other: string[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const address = entry.address.trim();
      if (!address || address.startsWith('169.254.') || seen.has(address)) continue;
      seen.add(address);
      if (
        address.startsWith('192.168.')
        || address.startsWith('10.')
        || /^172\.(1[6-9]|2\d|3[0-1])\./.test(address)
      ) {
        preferred.push(address);
      } else {
        other.push(address);
      }
    }
  }
  return [...preferred, ...other];
}

export async function syncRemoteExecutionRuntime(
  config: Config,
  executionRouter: ExecutionRouter,
  remoteFiles?: SshRemoteFiles,
): Promise<RemoteExecutionSyncReport> {
  const configuredNodes = config.execution.nodes ?? {};
  const configuredNames = new Set(Object.keys(configuredNodes));
  const { mcpPublicHost } = config.execution.backends.agy;

  const addedNodes: string[] = [];
  const updatedNodes: string[] = [];
  const removedNodes: string[] = [];
  const resetNodes: string[] = [];
  const deferredNodes: Array<{ name: string; activeWorkCount: number }> = [];

  for (const [name, node] of Object.entries(configuredNodes)) {
    const existing = executionRouter.portFor('agy', name);
    if (existing instanceof AgyAppServer) {
      const settings = remoteNodeAgySettings(config.execution, node);
      const result = await existing.reconfigure({
        transport: {
          kind: 'ssh',
          target: node.sshTarget,
          ...(node.host ? { host: node.host } : {}),
          args: [...node.sshArgs],
        },
        executable: settings.executable,
        permissionMode: settings.permissionMode,
        sandbox: settings.sandbox,
        includeDefaultCustomizations: settings.includeDefaultCustomizations,
        appDataDir: settings.appDataDir,
        anchorCwd: remoteAnchorCwd(node),
        requestTimeoutMs: settings.requestTimeoutMs,
        titleTimeoutMs: settings.titleTimeoutMs,
        ...(mcpPublicHost ? { mcp: { publicHost: mcpPublicHost } } : {}),
      });
      if (result.changed) {
        updatedNodes.push(name);
        if (result.transportReset) resetNodes.push(name);
        if (result.deferredReset) deferredNodes.push({ name, activeWorkCount: result.activeWorkCount });
      }
    } else {
      const server = buildRemoteAgyServer(config, node);
      executionRouter.registerRoute('agy', name, server);
      addedNodes.push(name);
    }
  }

  for (const key of [...executionRouter.routeKeys()]) {
    const route = parseExecutionRouteKey(key);
    if (route.node === DEFAULT_EXECUTION_NODE || route.backend !== 'agy') continue;
    if (configuredNames.has(route.node)) continue;
    const port = executionRouter.portFor('agy', route.node);
    if (port instanceof AgyAppServer && port.hasActiveWork()) {
      deferredNodes.push({ name: route.node, activeWorkCount: port.activeWorkCount() });
      continue;
    }
    await executionRouter.unregisterRoute('agy', route.node);
    removedNodes.push(route.node);
  }

  if (remoteFiles) {
    const endpoints = Object.fromEntries(
      Object.entries(configuredNodes).map(([name, node]) => [name, sshEndpointForNode(node)]),
    );
    remoteFiles.updateEndpoints(endpoints);
  }

  return { addedNodes, updatedNodes, removedNodes, resetNodes, deferredNodes };
}

function formatUrlHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

export function sameRemoteNodeNetworkConfig(left: ExecutionNodeConfig, right: ExecutionNodeConfig): boolean {
  return isDeepStrictEqual(left, right);
}

export async function probeRemoteNode(
  input: RemoteNodeProbeInput,
  options: {
    executionRouter?: ExecutionRouter;
    timeoutMs?: number;
    runSshImpl?: typeof runSsh;
  } = {},
): Promise<RemoteNodeProbeResult> {
  const startedAt = Date.now();
  const endpoint: SshEndpoint = {
    target: input.sshTarget.trim(),
    ...(input.host?.trim() ? { host: input.host.trim() } : {}),
    ...(input.sshArgs?.length ? { args: [...input.sshArgs] } : {}),
  };
  const agyBin = input.agyExecutable?.trim() || 'agy';
  const publicHost = input.mcpPublicHost?.trim() || '';
  const projectEntries = Object.entries(input.projectDirectories ?? {});
  const runSshFn = options.runSshImpl ?? runSsh;
  const timeoutMs = options.timeoutMs ?? 15_000;

  let tempBridge: AgyMcpBridge | null = null;
  let mcpProbePort: number | null = null;
  let mcpProbeUrl: string | null = null;

  try {
    if (publicHost) {
      const existingPort = input.nodeName ? options.executionRouter?.portFor('agy', input.nodeName) : undefined;
      if (existingPort instanceof AgyAppServer) {
        mcpProbePort = await existingPort.ensureMcpBridgeListening();
      } else {
        tempBridge = new AgyMcpBridge(undefined, {
          listenHost: input.mcpListenHost || '0.0.0.0',
          listenPort: 0,
          publicHost,
        });
        mcpProbePort = await tempBridge.ensureBridgeListening();
      }
      mcpProbeUrl = `http://${formatUrlHost(publicHost)}:${mcpProbePort}/mcp/probe`;
    }

    const lines: string[] = [
      'echo "__SSH_OK__=1"',
      'IP=$(ifconfig 2>/dev/null | awk \'/inet / && $2 != "127.0.0.1" {print $2; exit}\' || hostname -I 2>/dev/null | awk \'{print $1}\' || true)',
      'echo "__REMOTE_IP__=$IP"',
      `if AGY_VER=$(${shellQuote(agyBin)} --version 2>&1); then echo "__AGY_OK__=1"; echo "__AGY_VER__=$(printf "%s" "$AGY_VER" | head -n 1)"; else echo "__AGY_OK__=0"; echo "__AGY_VER__=$(printf "%s" "$AGY_VER" | head -n 1)"; fi`,
    ];

    for (const [projectId, remoteDir] of projectEntries) {
      lines.push(
        `if [ -d ${shellQuote(remoteDir)} ]; then echo "__PROJ_DIR__=${projectId}|1"; else echo "__PROJ_DIR__=${projectId}|0"; fi`,
      );
    }

    if (mcpProbeUrl) {
      lines.push(
        `if command -v curl >/dev/null 2>&1; then CODE=$(curl -sS --max-time 5 --noproxy '*' -o /dev/null -w '%{http_code}' -X POST ${shellQuote(mcpProbeUrl)} 2>&1 || true); echo "__MCP_CODE__=$CODE"; elif command -v python3 >/dev/null 2>&1; then CODE=$(python3 -c 'import urllib.request,urllib.error,sys; req=urllib.request.Request(sys.argv[1], method="POST");\ntry:\n r=urllib.request.urlopen(req, timeout=5); print(r.status)\nexcept urllib.error.HTTPError as e:\n print(e.code)\nexcept Exception as e:\n print(e)' ${shellQuote(mcpProbeUrl)} 2>&1 || true); echo "__MCP_CODE__=$CODE"; else echo "__MCP_CODE__=no_probe_client"; fi`,
      );
    }

    const stdout = await runSshFn(endpoint, lines.join('; '), { timeoutMs });
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const kv = new Map<string, string>();
    const projStatus = new Map<string, boolean>();
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('__PROJ_DIR__=')) {
        const payload = line.slice('__PROJ_DIR__='.length);
        const sep = payload.lastIndexOf('|');
        if (sep > 0) {
          projStatus.set(payload.slice(0, sep), payload.slice(sep + 1) === '1');
        }
        continue;
      }
      const eq = line.indexOf('=');
      if (eq > 0 && line.startsWith('__')) {
        kv.set(line.slice(0, eq), line.slice(eq + 1));
      }
    }

    const sshOk = kv.get('__SSH_OK__') === '1';
    const remoteIp = kv.get('__REMOTE_IP__')?.trim() || null;
    const agyOk = kv.get('__AGY_OK__') === '1';
    const agyVersion = kv.get('__AGY_VER__')?.trim() || null;
    const projectChecks: RemoteNodeProbeProjectCheck[] = projectEntries.map(([projectId, path]) => ({
      projectId,
      path,
      exists: projStatus.get(projectId) === true,
    }));

    let mcpCallbackOk = false;
    let mcpCallbackDetail = '未配置本机局域网回调地址（mcpPublicHost）';
    if (mcpProbeUrl) {
      const rawCode = kv.get('__MCP_CODE__')?.trim() ?? '';
      if (rawCode === '403' || rawCode === '200' || rawCode === '400') {
        mcpCallbackOk = true;
        mcpCallbackDetail = `远端成功直连本机回调桥 ${publicHost}:${mcpProbePort}（HTTP ${rawCode}）`;
      } else if (rawCode === 'no_probe_client') {
        mcpCallbackOk = false;
        mcpCallbackDetail = '远端未找到 curl 或 python3，无法自动探测局域网回调';
      } else {
        mcpCallbackOk = false;
        mcpCallbackDetail = `远端访问 http://${publicHost}:${mcpProbePort} 失败（${rawCode || '超时或被防火墙拦截'}），请确认本机回调 IP、防火墙或远端代理白名单`;
      }
    }

    const allDirsOk = projectChecks.every(check => check.exists);
    const ok = sshOk && agyOk && (!mcpProbeUrl || mcpCallbackOk) && allDirsOk;

    return {
      ok,
      latencyMs,
      sshOk,
      sshDetail: sshOk
        ? `SSH 连通正常（${latencyMs} ms${remoteIp ? ` · 远端 IP ${remoteIp}` : ''}）`
        : 'SSH 返回结果异常',
      remoteIp,
      agyOk,
      agyVersion: agyOk ? agyVersion : null,
      agyDetail: agyOk
        ? `远端 AGY 可用（${agyVersion || agyBin}）`
        : `远端 AGY 不可用（${agyVersion || `未找到 ${agyBin}`}）`,
      mcpCallbackOk,
      mcpCallbackDetail,
      mcpProbePort,
      projectChecks,
    };
  } catch (error) {
    const latencyMs = Math.max(1, Date.now() - startedAt);
    return {
      ok: false,
      latencyMs,
      sshOk: false,
      sshDetail: `SSH 连接失败：${errorMessage(error)}`,
      remoteIp: null,
      agyOk: false,
      agyVersion: null,
      agyDetail: '因 SSH 未连通，未检查远端 AGY',
      mcpCallbackOk: false,
      mcpCallbackDetail: '因 SSH 未连通，未检查局域网 MCP 回调',
      mcpProbePort,
      projectChecks: projectEntries.map(([projectId, path]) => ({ projectId, path, exists: false })),
    };
  } finally {
    if (tempBridge) {
      await tempBridge.close().catch(() => undefined);
    }
  }
}
