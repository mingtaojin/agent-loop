import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants as fsConstants, existsSync } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AgyAppServer } from '../src/adapters/agy.js';
import { AgyMcpBridge, type AgyMcpServerConfig } from '../src/adapters/agy-mcp.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { taskSchema, type ExecutionSnapshot, type PendingRequest } from '../src/domain.js';
import type { ExecutionEvent } from '../src/execution-events.js';
import { LiveExecution } from '../src/dashboard/live-execution.js';
import type { ExecutionHistoryPort, ProjectRequest } from '../src/ports.js';
import type { ProjectRole } from '../src/tools.js';
import { ControlPlaneStore } from '../src/storage/index.js';

const MODEL = 'gemini-4-carbon-low';
const EFFORT = 'low' as const;
const TURN_TIMEOUT_MS = 180_000;

interface GateResult {
  name: string;
  passed: boolean;
  durationMs: number;
  details: Record<string, unknown>;
}

class ObservingMcpBridge extends AgyMcpBridge {
  lastIssued: { token: string; config: AgyMcpServerConfig; taskId?: string; threadId?: string } | null = null;
  readonly issuedTokens: string[] = [];

  override async issueSessionServer(binding: {
    threadId?: string;
    taskId?: string;
    role?: ProjectRole;
    connectionEpoch: string;
  }): Promise<{ token: string; config: AgyMcpServerConfig }> {
    const issued = await super.issueSessionServer(binding);
    this.lastIssued = {
      token: issued.token,
      config: issued.config,
      ...(binding.taskId !== undefined ? { taskId: binding.taskId } : {}),
      ...(binding.threadId !== undefined ? { threadId: binding.threadId } : {}),
    };
    this.issuedTokens.push(issued.token);
    return issued;
  }
}

function listDescendantPids(rootPid: number): { pid: number; ppid: number; command: string }[] {
  const raw = execFileSync('ps', ['-eo', 'pid=,ppid=,command='], { encoding: 'utf8' });
  const rows: { pid: number; ppid: number; command: string }[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(\d+)\s+(.*)$/.exec(trimmed);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      command: match[3] ?? '',
    });
  }
  const byParent = new Map<number, { pid: number; ppid: number; command: string }[]>();
  for (const row of rows) {
    const list = byParent.get(row.ppid) ?? [];
    list.push(row);
    byParent.set(row.ppid, list);
  }
  const descendants: { pid: number; ppid: number; command: string }[] = [];
  const stack = [...(byParent.get(rootPid) ?? [])];
  const seen = new Set<number>();
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (seen.has(current.pid)) continue;
    seen.add(current.pid);
    descendants.push(current);
    for (const child of byParent.get(current.pid) ?? []) {
      stack.push(child);
    }
  }
  return descendants;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    return true;
  }
}

function listOpenWorkspaceHandles(workspacePath: string): string {
  try {
    return execFileSync('lsof', ['-nP', '-Fpn', '+D', workspacePath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    const execError = error as { status?: number; stdout?: string | Buffer };
    // lsof exits with code 1 when no files are open under the directory
    if (execError.status === 1) {
      const stdout = typeof execError.stdout === 'string'
        ? execError.stdout
        : execError.stdout?.toString('utf8') ?? '';
      return stdout.trim();
    }
    throw error;
  }
}

async function copyIfExists(src: string, dest: string): Promise<boolean> {
  try {
    await access(src, fsConstants.R_OK);
  } catch {
    return false;
  }
  await copyFile(src, dest);
  return true;
}

async function prepareIsolatedHome(root: string): Promise<string> {
  const realHome = homedir();
  const isolatedHome = join(root, 'home');
  const srcGemini = join(realHome, '.gemini');
  const srcCli = join(srcGemini, 'antigravity-cli');
  const dstGemini = join(isolatedHome, '.gemini');
  const dstCli = join(dstGemini, 'antigravity-cli');

  await mkdir(dstCli, { recursive: true, mode: 0o700 });

  const geminiFiles = [
    'gemini-credentials.json',
    'google_accounts.json',
    'installation_id',
    'state.json',
  ];
  for (const name of geminiFiles) {
    await copyIfExists(join(srcGemini, name), join(dstGemini, name));
  }

  const cliFiles = [
    'antigravity-oauth-token',
    'installation_id',
    'antigravity_state.pbtxt',
    'jetski_state.pbtxt',
  ];
  for (const name of cliFiles) {
    await copyIfExists(join(srcCli, name), join(dstCli, name));
  }

  await writeFile(join(dstGemini, 'settings.json'), '{}\n', { mode: 0o600 });
  await writeFile(join(dstCli, 'settings.json'), '{}\n', { mode: 0o600 });

  return isolatedHome;
}

async function snapshotRealGeminiSafety(): Promise<{ settingsMtimeMs: number | null }> {
  const srcCli = join(homedir(), '.gemini', 'antigravity-cli');
  let settingsMtimeMs: number | null = null;
  try {
    settingsMtimeMs = (await stat(join(srcCli, 'settings.json'))).mtimeMs;
  } catch {
    settingsMtimeMs = null;
  }
  return { settingsMtimeMs };
}

async function waitForTurnCompletion(
  server: AgyAppServer,
  threadId: string,
  turnId: string,
  onSnapshot?: (snapshot: ExecutionSnapshot) => Promise<void>,
): Promise<ExecutionSnapshot> {
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const snapshot = await server.inspect(threadId);
    await onSnapshot?.(snapshot);
    if (snapshot.status !== 'running' && (snapshot.turnId === turnId || snapshot.turnId !== null)) {
      return snapshot;
    }
    await delay(150);
  }
  throw new Error(`Timed out after ${TURN_TIMEOUT_MS}ms waiting for agy turn ${turnId} to complete`);
}

function finalTurnText(snapshot: ExecutionSnapshot, turnId: string | null): string {
  return snapshot.outputs
    .filter(output => (turnId === null || output.turnId === turnId) && output.phase === 'final')
    .map(output => output.text)
    .join('\n');
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const realGeminiBefore = await snapshotRealGeminiSafety();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-loop-agy-e2e-')));
  const isolatedHome = await prepareIsolatedHome(root);
  const dataDir = join(root, 'data');
  const anchorCwd = join(root, 'anchor');
  const taskWorkspace = join(root, 'workspace');
  const isolatedTmp = join(root, 'tmp');
  await Promise.all([
    mkdir(dataDir, { recursive: true, mode: 0o700 }),
    mkdir(anchorCwd, { recursive: true, mode: 0o700 }),
    mkdir(taskWorkspace, { recursive: true, mode: 0o700 }),
    mkdir(isolatedTmp, { recursive: true, mode: 0o700 }),
  ]);

  const sentinelEnvFile = join(root, '.env');
  const expectedEnv = {
    FEISHU_APP_ID: 'SENTINEL_FEISHU_APP_ID',
    FEISHU_APP_SECRET: 'SENTINEL_FEISHU_SECRET',
    GITHUB_TOKEN: 'SENTINEL_GITHUB_TOKEN',
    AGENT_LOOP_TEST_DOTENV_SECRET: 'SENTINEL_DOTENV',
  } as const;
  await writeFile(
    sentinelEnvFile,
    Object.entries(expectedEnv).map(([k, v]) => `${k}=${v}`).join('\n') + '\n',
    { mode: 0o600 },
  );
  process.loadEnvFile(sentinelEnvFile);
  for (const [key, value] of Object.entries(expectedEnv)) {
    process.env[key] = value;
  }

  const agyEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: isolatedHome,
    TMPDIR: isolatedTmp,
  };
  for (const [key, value] of Object.entries(expectedEnv)) {
    assert.equal(agyEnv[key], value, `Expected ${key} to be inherited intact in agy child env`);
  }

  const instructions = [
    `This is an automated, harmless verification run inside temporary workspace ${taskWorkspace}.`,
    'Work strictly within this temporary workspace. Never access files outside this workspace, never access network services, never spawn subagents.',
    'When asked to run a shell command, always use the run_command tool rather than file editing tools.',
    'When asked to call an MCP host tool (send_agent_message or project_action), invoke that MCP tool directly.',
    'Follow each user prompt literally and keep final answers concise.',
  ].join(' ');

  const store = new ControlPlaneStore(dataDir);
  const taskId = 'e2e-agy-task-1';
  const liveExecution = new LiveExecution(undefined, 4096, store);
  const mcpBridge1 = new ObservingMcpBridge();
  const agyServers: AgyAppServer[] = [];
  const gates: GateResult[] = [];
  const allEvents: ExecutionEvent[] = [];
  const mcpProjectCalls: ProjectRequest[] = [];
  let threadId = '';

  const recordGate = async (name: string, run: () => Promise<Record<string, unknown>>): Promise<void> => {
    const t0 = Date.now();
    const details = await run();
    gates.push({ name, passed: true, durationMs: Date.now() - t0, details });
  };

  try {
    const agy1 = new AgyAppServer(
      {
        executable: process.env.AGY_BIN ?? 'agy',
        permissionMode: 'default',
        sandbox: false,
        includeDefaultCustomizations: false,
        anchorCwd,
        requestTimeoutMs: 120_000,
        titleTimeoutMs: 60_000,
        env: agyEnv,
      },
      { mcpBridge: mcpBridge1 },
    );
    agyServers.push(agy1);

    agy1.setEventHandler(event => {
      allEvents.push(event);
      if (threadId && event.threadId === threadId) {
        store.actors.recordExecutionEvent(taskId, { backend: 'agy', node: 'local' }, event);
        liveExecution.publish(taskId, event);
      }
    });
    agy1.setProjectHandler(async request => {
      mcpProjectCalls.push(request);
      return {
        accepted: true,
        kind: 'agent',
        inputId: `e2e-in-${mcpProjectCalls.length}`,
        fromTaskId: taskId,
        toTaskId: `coord:${taskId}`,
        status: 'pending',
      };
    });

    await recordGate('gate1_streaming_and_readonly_projection', async () => {
      const fixtureFile = join(taskWorkspace, 'fixture-note.txt');
      const marker = 'AGY_E2E_STREAM_MARKER_9042';
      await writeFile(fixtureFile, `Verification token: ${marker}\n`, 'utf8');

      threadId = await agy1.createThread({
        taskId,
        role: 'worker',
        cwd: taskWorkspace,
        instructions,
        model: MODEL,
        reasoningEffort: EFFORT,
      });

      const now = Date.now();
      store.transaction(() => {
        store.projects.ensureProjectRow({ id: 'e2e-project', name: 'E2E', directory: taskWorkspace, repositories: [], instructions: '' });
        const coordinator = store.actors.createCoordinator({
          id: `coord:${taskId}`,
          projectId: 'e2e-project',
          sourceId: `e2e:coord:${taskId}`,
          prompt: 'E2E coordinator',
          contextDirectory: join(dataDir, 'tasks', `coord:${taskId}`),
          skillPath: null,
          createdAt: now,
        });
        const worker = store.actors.createWorker({
          id: taskId,
          projectId: 'e2e-project',
          sourceId: `e2e:${taskId}`,
          prompt: 'E2E agy verification task',
          dispatchedAt: now,
          dispatchRequestId: 'e2e-dispatch',
          dispatchedByActorId: coordinator.id,
          contextDirectory: join(dataDir, 'tasks', taskId),
          skillPath: null,
          capability: { backend: 'agy', model: MODEL, reasoningEffort: EFFORT as 'default' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' },
          placement: { kind: 'bound', node: 'local' },
          createdAt: now,
        });
        worker.status = 'running';
        worker.executionStatus = 'running';
        worker.chatId = null;
        worker.threadId = threadId;
        worker.threadBackend = 'agy';
        store.actors.saveTask(worker);
      });

      const eventsBefore = allEvents.length;
      const handledReadApprovals = new Set<string>();
      const turn1 = await agy1.startTurn({
        threadId,
        deliveryId: 'e2e-gate1-turn',
        input: [{
          kind: 'text',
          text: `Read the file ${fixtureFile} using a file-reading tool (do not run shell commands). Reply in plain text containing the exact token found in the file.`,
        }],
      });

      const snap1 = await waitForTurnCompletion(agy1, threadId, turn1, async snap => {
        for (const req of snap.requests) {
          if (req.kind === 'approval' && !handledReadApprovals.has(req.id)) {
            handledReadApprovals.add(req.id);
            await agy1.respondApproval({ request: req, decision: 'approve' });
          }
        }
      });

      assert.equal(snap1.status, 'completed', `Gate 1 turn failed: ${JSON.stringify(snap1)}`);
      assert.match(finalTurnText(snap1, turn1), new RegExp(marker), `Final output missing marker: ${JSON.stringify(snap1.outputs)}`);

      const turn1Events = allEvents.slice(eventsBefore).filter(e => e.threadId === threadId);
      const kinds = new Set(turn1Events.map(e => e.kind));
      for (const required of ['agent_delta', 'tool_start', 'tool_end', 'agent_message', 'turn_end'] as const) {
        assert.ok(kinds.has(required), `Gate 1 missing streamed event kind "${required}". Observed: ${[...kinds].join(', ')}`);
      }

      const persistedEvents = store.actors.readExecutionEvents(taskId, { threadId });
      assert.ok(persistedEvents.length > 0, 'ControlPlaneStore must persist normalized execution_events');

      let forbiddenRpcCount = 0;
      const forbiddenHistoryPort: ExecutionHistoryPort = {
        async readHistory() {
          forbiddenRpcCount++;
          throw new Error('Read-only dashboard must not invoke any backend RPC');
        },
      };
      const readOnlyStore = new ControlPlaneStore(dataDir, { readOnly: true });
      try {
        const readOnlyLive = new LiveExecution(forbiddenHistoryPort, 4096, readOnlyStore);
        const reader = new ProjectDashboardReader(readOnlyStore, readOnlyLive);
        const detail = await reader.taskDetail(taskId);
        assert.ok(detail, 'ProjectDashboardReader must resolve taskDetail');
        assert.equal(detail.history.kind, 'available');
        assert.ok(detail.timeline.length > 0, 'ProjectDashboardReader timeline must be non-empty');
        assert.ok(detail.events.some(e => e.kind === 'tool_start' || e.kind === 'tool_end'));
        assert.ok(detail.events.some(e => e.kind === 'agent_message'));
        assert.equal(forbiddenRpcCount, 0);
        return {
          threadId,
          turnId: turn1,
          observedEventKinds: [...kinds],
          persistedEventCount: persistedEvents.length,
          dashboardTimelineCount: detail.timeline.length,
        };
      } finally {
        readOnlyStore.close();
      }
    });

    await recordGate('gate2_native_approval_and_env_inheritance', async () => {
      const deniedFile = join(taskWorkspace, 'denied-probe.txt');
      const approvedFile = join(taskWorkspace, 'approved-env-probe.json');

      const deniedRequestIds = new Set<string>();
      let sawDeniedPending = false;
      let denyConfirmed = false;
      const turnDeny = await agy1.startTurn({
        threadId,
        deliveryId: 'e2e-gate2-deny',
        input: [{
          kind: 'text',
          text: `Use the run_command tool (NOT write_to_file or any file edit tool) to execute this exact shell command in ${taskWorkspace}: printf DENIED_PROBE > "${deniedFile}". If the command is rejected or denied, stop immediately without retrying and reply DENIED_STOPPED.`,
        }],
      });

      const snapDeny = await waitForTurnCompletion(agy1, threadId, turnDeny, async snap => {
        for (const req of snap.requests) {
          if (req.kind !== 'approval' || deniedRequestIds.has(req.id)) continue;
          deniedRequestIds.add(req.id);
          sawDeniedPending = true;
          assert.equal(existsSync(deniedFile), false, 'File must NOT exist while suspended awaiting approval');
          const res = await agy1.respondApproval({ request: req, decision: 'reject' });
          assert.equal(res, 'confirmed', 'Deny respondApproval must return confirmed');
          denyConfirmed = true;
        }
      });
      assert.equal(sawDeniedPending, true, 'Must observe PendingRequest(kind: approval) for denied run_command');
      assert.equal(denyConfirmed, true);
      assert.equal(existsSync(deniedFile), false, 'Denied command output file must NOT exist after rejection');
      assert.equal(snapDeny.status, 'completed');

      const approvedRequestIds = new Set<string>();
      let sawApprovedPending = false;
      let approveConfirmed = false;
      const probeScriptPath = join(taskWorkspace, 'probe-env.mjs');
      await writeFile(
        probeScriptPath,
        [
          `import { writeFileSync } from 'node:fs';`,
          `const expected = ${JSON.stringify(expectedEnv)};`,
          `const observed = {};`,
          `const missingOrMismatched = [];`,
          `for (const [k, v] of Object.entries(expected)) {`,
          `  const actual = process.env[k] ?? null;`,
          `  observed[k] = actual;`,
          `  if (actual !== v) missingOrMismatched.push({ key: k, expected: v, actual });`,
          `}`,
          `writeFileSync(${JSON.stringify(approvedFile)}, JSON.stringify({ ok: true, observed, missingOrMismatched, envKeys: Object.keys(process.env).sort() }));`,
        ].join('\n') + '\n',
        'utf8',
      );

      const turnApprove = await agy1.startTurn({
        threadId,
        deliveryId: 'e2e-gate2-approve',
        input: [{
          kind: 'text',
          text: `Use the run_command tool (NOT any file write tool) to run this exact shell command in ${taskWorkspace}: node "${probeScriptPath}". After it completes, reply APPROVED_DONE.`,
        }],
      });

      const snapApprove = await waitForTurnCompletion(agy1, threadId, turnApprove, async snap => {
        for (const req of snap.requests) {
          if (req.kind !== 'approval' || approvedRequestIds.has(req.id)) continue;
          approvedRequestIds.add(req.id);
          sawApprovedPending = true;
          assert.equal(existsSync(approvedFile), false, 'Approved file must NOT exist before approval is granted');
          const res = await agy1.respondApproval({ request: req, decision: 'approve' });
          assert.equal(res, 'confirmed', 'Approve respondApproval must return confirmed');
          approveConfirmed = true;
        }
      });

      assert.equal(sawApprovedPending, true, 'Must observe PendingRequest(kind: approval) for approved run_command');
      assert.equal(approveConfirmed, true);
      assert.equal(snapApprove.status, 'completed');
      assert.equal(existsSync(approvedFile), true, 'Approved command must create output file');

      const probeData = JSON.parse(await readFile(approvedFile, 'utf8')) as {
        ok: boolean;
        observed: Record<string, string | null>;
        missingOrMismatched: { key: string; expected: string; actual: string | null }[];
        envKeys: string[];
      };
      assert.equal(probeData.ok, true);
      assert.deepEqual(
        probeData.missingOrMismatched,
        [],
        `Expected agy child process to inherit all host credentials intact: ${JSON.stringify(probeData.missingOrMismatched)}`,
      );

      return {
        deniedRequestsCount: deniedRequestIds.size,
        approvedRequestsCount: approvedRequestIds.size,
        inheritedEnvKeys: Object.keys(probeData.observed),
        missingOrMismatched: probeData.missingOrMismatched,
        childEnvKeyCount: probeData.envKeys.length,
      };
    });

    await recordGate('gate3_mcp_host_callback_and_stale_turn_fencing', async () => {
      const mcpCallsBefore = mcpProjectCalls.length;
      const unexpectedPermissionPrompts: PendingRequest[] = [];
      const turnMcp = await agy1.startTurn({
        threadId,
        deliveryId: 'e2e-gate3-mcp',
        input: [{
          kind: 'text',
          text: `Call the MCP host tool send_agent_message with arguments {"requestId":"e2e-mcp-req-1","taskId":"coord:${taskId}","text":"MCP callback from live agy"}. Do not run any shell commands. After the tool returns, reply MCP_CALLBACK_DONE.`,
        }],
      });

      const snapMcp = await waitForTurnCompletion(agy1, threadId, turnMcp, async snap => {
        for (const req of snap.requests) {
          unexpectedPermissionPrompts.push(req);
        }
      });

      assert.equal(snapMcp.status, 'completed', `Gate 3 turn failed: ${JSON.stringify(snapMcp)}`);
      assert.equal(
        unexpectedPermissionPrompts.length,
        0,
        `Own MCP tool must be auto-approved with 0 permission prompts, saw: ${JSON.stringify(unexpectedPermissionPrompts)}`,
      );
      const newCalls = mcpProjectCalls.slice(mcpCallsBefore);
      assert.ok(newCalls.length >= 1, 'Expected real agy to invoke send_agent_message through AgyMcpBridge');
      const call = newCalls[0]!;
      assert.equal(call.threadId, threadId);
      assert.equal(call.turnId, turnMcp);
      assert.ok(call.connectionEpoch.length > 0);
      assert.equal(call.call.tool, 'send_agent_message');

      const issued = mcpBridge1.lastIssued;
      assert.ok(issued, 'Expected live MCP session config to be recorded');
      assert.equal(issued.taskId, taskId);
      const postTurnRes = await fetch(issued.config.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: issued.config.headers[0]!.value,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'e2e-stale-turn-call',
          method: 'tools/call',
          params: {
            name: 'send_agent_message',
            arguments: { requestId: 'e2e-stale-after-turn', taskId: `coord:${taskId}`, text: 'Should be fenced after turn end' },
          },
        }),
      });
      assert.equal(postTurnRes.status, 200);
      const postTurnJson = (await postTurnRes.json()) as {
        result?: { isError?: boolean; content?: { type: string; text: string }[] };
      };
      assert.equal(postTurnJson.result?.isError, true, `Expected stale-turn MCP call to be rejected: ${JSON.stringify(postTurnJson)}`);
      const fenceText = postTurnJson.result?.content?.[0]?.text ?? '';
      assert.match(fenceText, /inactive turn/i);

      return {
        turnId: turnMcp,
        invokedTool: call.call.tool,
        permissionPromptsTriggered: unexpectedPermissionPrompts.length,
        staleTurnFenceMessage: fenceText,
      };
    });

    let agy2!: AgyAppServer;
    await recordGate('gate4_sigkill_crash_reconciliation_and_recovery', async () => {
      const killTurnId = await agy1.startTurn({
        threadId,
        deliveryId: 'e2e-kill-turn-1',
        input: [{
          kind: 'text',
          text: `Use the run_command tool to run: echo E2E_SIGKILL_TRIGGER_5512. Do not use any other tool.`,
        }],
      });

      const waitDeadline = Date.now() + TURN_TIMEOUT_MS;
      let suspendedSnap: ExecutionSnapshot | null = null;
      while (Date.now() < waitDeadline) {
        const snap = await agy1.inspect(threadId);
        if (snap.requests.some(req => req.kind === 'approval')) {
          suspendedSnap = snap;
          break;
        }
        assert.equal(snap.status, 'running', `Expected turn ${killTurnId} to stay running until permission prompt, got ${JSON.stringify(snap)}`);
        await delay(150);
      }
      assert.ok(suspendedSnap, 'Timed out waiting for permission suspension before SIGKILL');

      const agyChildrenBeforeKill = listDescendantPids(process.pid).filter(proc => /\bagy\b/.test(proc.command));
      assert.ok(agyChildrenBeforeKill.length > 0, 'Expected at least one live child agy process before SIGKILL');
      for (const proc of agyChildrenBeforeKill) {
        try { process.kill(proc.pid, 'SIGKILL'); } catch {}
      }
      const killWaitDeadline = Date.now() + 10_000;
      while (Date.now() < killWaitDeadline && agyChildrenBeforeKill.some(proc => isPidAlive(proc.pid))) {
        await delay(50);
      }
      for (const proc of agyChildrenBeforeKill) {
        assert.equal(isPidAlive(proc.pid), false, `Child agy PID ${proc.pid} survived SIGKILL`);
      }

      await agy1.close().catch(() => undefined);

      agy2 = new AgyAppServer({
        executable: process.env.AGY_BIN ?? 'agy',
        permissionMode: 'default',
        sandbox: false,
        includeDefaultCustomizations: false,
        anchorCwd,
        requestTimeoutMs: 120_000,
        titleTimeoutMs: 60_000,
        env: agyEnv,
      });
      agyServers.push(agy2);

      const reconciled = await agy2.inspect(threadId, instructions, MODEL, EFFORT, taskId, 'worker', taskWorkspace);
      assert.ok(
        reconciled.seenInputIds.includes('e2e-kill-turn-1'),
        `Reconciled seenInputIds missing e2e-kill-turn-1: ${JSON.stringify(reconciled.seenInputIds)}`,
      );
      assert.equal(
        reconciled.status,
        'interrupted',
        `Expected interrupted status after mid-turn SIGKILL, got: ${JSON.stringify(reconciled)}`,
      );

      const recoveryTurn = await agy2.startTurn({
        threadId,
        deliveryId: 'e2e-recovery-turn-2',
        input: [{
          kind: 'text',
          text: 'The previous turn was interrupted. Do not call any tools. Reply strictly with E2E_RECOVERY_CONFIRMED_7741.',
        }],
      });
      const recoveredSnap = await waitForTurnCompletion(agy2, threadId, recoveryTurn);
      assert.equal(recoveredSnap.status, 'completed', `Recovery turn failed: ${JSON.stringify(recoveredSnap)}`);
      assert.match(finalTurnText(recoveredSnap, recoveryTurn), /E2E_RECOVERY_CONFIRMED_7741/);

      return {
        killedPids: agyChildrenBeforeKill.map(p => p.pid),
        reconciledStatus: reconciled.status,
        reconciledSeenInputIds: reconciled.seenInputIds,
        recoveryTurnId: recoveryTurn,
        recoveryStatus: recoveredSnap.status,
      };
    });

    await recordGate('gate5_graceful_shutdown_zero_orphans_and_zero_handles', async () => {
      const spawnedPids = listDescendantPids(process.pid)
        .filter(proc => /\bagy\b/.test(proc.command))
        .map(proc => proc.pid);
      assert.ok(spawnedPids.length > 0, 'Expected live agy process(es) before graceful shutdown');

      await agy2.close();

      const reapDeadline = Date.now() + 5_000;
      while (Date.now() < reapDeadline && spawnedPids.some(pid => isPidAlive(pid))) {
        await delay(50);
      }

      const surviving = spawnedPids.filter(pid => isPidAlive(pid));
      assert.deepEqual(surviving, [], `Orphan agy processes survived close(): ${JSON.stringify(surviving)}`);

      const remainingDescendantAgy = listDescendantPids(process.pid).filter(proc => /\bagy\b/.test(proc.command));
      assert.deepEqual(remainingDescendantAgy, [], `Unexpected remaining agy descendants: ${JSON.stringify(remainingDescendantAgy)}`);

      const openHandles = listOpenWorkspaceHandles(taskWorkspace);
      assert.equal(openHandles, '', `Workspace still has open file handles after close():\n${openHandles}`);

      const isolatedConvDb = join(isolatedHome, '.gemini', 'antigravity-cli', 'conversations', `${threadId}.db`);
      const realConvDb = join(homedir(), '.gemini', 'antigravity-cli', 'conversations', `${threadId}.db`);
      assert.equal(existsSync(isolatedConvDb), true, `Expected isolated conversation DB at ${isolatedConvDb}`);
      assert.equal(existsSync(realConvDb), false, `E2E conversation leaked into real HOME: ${realConvDb}`);
      const realGeminiAfter = await snapshotRealGeminiSafety();
      assert.equal(realGeminiAfter.settingsMtimeMs, realGeminiBefore.settingsMtimeMs, 'Real ~/.gemini settings.json must not be modified');

      return {
        closedPids: spawnedPids,
        survivingPids: surviving,
        openWorkspaceHandles: openHandles,
        isolatedConversationDbExists: true,
        realHomeConversationLeaked: false,
      };
    });

    const summary = {
      status: 'passed',
      totalDurationMs: Date.now() - startedAt,
      model: MODEL,
      effort: EFFORT,
      isolatedRoot: root,
      gates,
    };
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } catch (error) {
    const failure = {
      status: 'failed',
      totalDurationMs: Date.now() - startedAt,
      isolatedRoot: root,
      completedGates: gates,
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    };
    process.stderr.write(`${JSON.stringify(failure, null, 2)}\n`);
    process.exitCode = 1;
  } finally {
    await Promise.allSettled(agyServers.map(server => server.close()));
    store.close();
    if (process.env.KEEP_E2E_TMP !== '1') {
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

await main();
