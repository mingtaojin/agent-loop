import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { checkRemoteNodeSkills, computeLocalSkillDigest, syncRemoteNodeSkills } from '../src/control/skill-sync.js';
import { LoopbackCsrfGuard } from '../src/dashboard/auth-guard.js';
import { createBugToAutotestController, formatScanScriptError, inferDefectModuleLabel } from '../src/dashboard/bug-to-autotest.js';
import { createRemoteNodesController } from '../src/dashboard/remote-nodes.js';
import { startDashboard } from '../src/dashboard/server.js';
import { dashboardScript } from '../src/dashboard/ui-script.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

function extractCsrfToken(html: string): string {
  const match = /<meta\s+name="agent-loop-local-token"\s+content="([^"]+)"/i.exec(html);
  assert.ok(match?.[1], 'Expected agent-loop-local-token meta tag in HTML');
  return match[1];
}

test('dashboard frontend bundle including Track D workbench compiles with valid JS syntax', () => {
  // Compile via Function constructor without executing to ensure zero syntax errors across concatenated UI scripts.
  assert.doesNotThrow(() => {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    new Function(dashboardScript);
  });
});

test('formatScanScriptError surfaces the final Python exception instead of truncating at traceback header', () => {
  const tb = [
    'Traceback (most recent call last):',
    '  File "C:\\Users\\demo\\bug_to_autotest.py", line 2600, in <module>',
    '    raise SystemExit(main())',
    '  File "C:\\Users\\demo\\bug_to_autotest.py", line 188, in run_cmd',
    '    raise RuntimeError("Command failed (1): gh issue list — dial tcp timeout")',
    'RuntimeError: Command failed (1): gh issue list — dial tcp timeout',
  ].join('\n');
  const msg = formatScanScriptError(tb, '', 1);
  assert.match(msg, /dial tcp timeout/);
  assert.doesNotMatch(msg, /^Traceback/);
});

test('inferDefectModuleLabel classifies common OpenTest modules deterministically', () => {
  assert.equal(inferDefectModuleLabel('[Bug] 声功率双设备采集背景噪声横轴未归零', ['bug'], []), 'B07 声功率');
  assert.equal(inferDefectModuleLabel('[Bug] GO 设备详情开启 CAN 失败', ['bug'], ['B150102']), 'B15 CAN / 总线');
  assert.equal(inferDefectModuleLabel('[Bug] TEDS 灵敏度显示未格式化', [], []), 'B16 TEDS');
  assert.equal(inferDefectModuleLabel('[Bug] 指向性测量序列参数未生效', [], []), 'S 序列 / 指向性');
});

test('bug-to-autotest controller + dashboard routes enforce auth, scan caching, stale ledger detection, and coordinator dispatch', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-bta-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  const autotestRepo = join(workspaceDir, 'OpenTest-AutoTest');
  const fakeScript = join(root, 'bug_to_autotest.py');
  await mkdir(join(autotestRepo, 'test-inputs'), { recursive: true });
  await mkdir(join(autotestRepo, 'cases'), { recursive: true });
  await writeFile(fakeScript, '# mock script\n', 'utf8');

  await writeFile(
    join(autotestRepo, 'test-inputs', 'bug-coverage-ledger.json'),
    JSON.stringify({
      schemaVersion: 1,
      sourceRepo: 'crysound/OpenTest',
      virtualDeviceRepo: 'crysound/virtual-device',
      updatedAt: '2026-12-20T00:00:00Z',
      entries: [
        {
          issueNumber: 501,
          title: 'Old bug',
          status: 'NEEDS_E2E_CASE',
          designStatus: 'SPEC_COMMITTED',
          generatedCases: [{ caseId: 'B070500', inputPath: 'test-inputs/business/B07-sound-power/B070500-demo/input.md' }],
        },
        {
          issueNumber: 86,
          title: 'Dual device sound power',
          status: 'BLOCKED_BY_VDEV_GAP',
          vdevGapIssue: 13,
        },
      ],
    }),
    'utf8',
  );
  await writeFile(
    join(autotestRepo, 'cases', 'input-map.yaml'),
    'schemaVersion: 1\ninputs:\n  - path: test-inputs/business/B07-sound-power/B070500-demo/input.md\n    caseIds:\n      - B070500\n',
    'utf8',
  );

  const config = configSchema.parse({
    dataDir,
    projects: [{
      id: 'opentest',
      name: 'OpenTest',
      directory: workspaceDir,
      repositories: [{ name: 'crysound/OpenTest' }],
    }],
    feishu: { userOpenId: 'ou_test_owner' },
    execution: testExecution,
  });
  const runtime = new ControlPlaneRuntime(config, {
    github: new GitHubFake(),
    feishu: new FeishuFake(),
    codex: new CodexFake(),
  });
  await runtime.projects.ensure();

  const btaController = createBugToAutotestController({
    config,
    dataDir,
    scriptPath: fakeScript,
    externalLatestScanPath: null,
    runProcess: async (cmd, args) => {
      if (cmd === 'git') {
        return { code: 1, stdout: '', stderr: 'no git remote' };
      }
      assert.ok(args.includes('scan'), 'Expected scan subcommand');
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          summary: {
            fetchedIssues: 20,
            excludedByIntake: 2,
            filteredOutByWindow: 0,
            filteredOutByModule: 0,
            skippedAlreadyAudited: 15,
            pendingCandidates: 3,
            deepAuditCount: 1,
            lightCheckCount: 1,
            wakeupCount: 1,
            needsInfoCount: 0,
          },
          wakeups: [
            {
              issueNumber: 86,
              title: '[Bug] 声功率双设备采集背景噪声 s 横轴未归零',
              labels: ['bug'],
              closedAt: '2026-12-10T01:00:00Z',
              updatedAt: '2026-12-18T01:00:00Z',
              action: 'REAUDIT_VDEV_RESOLVED',
              triageLane: 'DEEP_AUDIT',
              vdevGapIssue: 13,
              vdevGapCategory: '双虚拟设备',
              vdevGapSummary: '支持双机时间戳偏移',
            },
          ],
          needsInfo: [],
          candidates: [
            {
              issueNumber: 86,
              title: '[Bug] 声功率双设备采集背景噪声 s 横轴未归零',
              labels: ['bug'],
              action: 'REAUDIT_VDEV_RESOLVED',
              triageLane: 'DEEP_AUDIT',
              vdevGapIssue: 13,
            },
            {
              issueNumber: 1201,
              title: '[Bug] 扫频结果导出 CSV 缺失表头',
              labels: ['bug'],
              closedAt: '2026-12-23T02:00:00Z',
              action: 'NEW',
              triageLane: 'DEEP_AUDIT',
              mentionedCaseIds: [],
            },
            {
              issueNumber: 1202,
              title: '[Bug] B150102 CAN 配置页签残留报错',
              labels: ['bug'],
              closedAt: '2026-12-23T03:00:00Z',
              action: 'NEW',
              triageLane: 'LIGHT_CHECK',
              mentionedCaseIds: ['B150102'],
            },
          ],
        }),
      };
    },
  });

  const guard = new LoopbackCsrfGuard('b'.repeat(64));
  const dashboard = await startDashboard({
    dataDir,
    port: 0,
    host: '127.0.0.1',
    execution: runtime.execution,
    commands: runtime.commandPort(),
    authGuard: guard,
    config,
    bugToAutotest: btaController,
  });
  t.after(async () => {
    await dashboard.close();
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });

  const html = await (await fetch(dashboard.url + '/')).text();
  const token = extractCsrfToken(html);

  // 1. GET initial snapshot detects staleImplemented & processed outcomes from local input-map.yaml
  const initRes = await fetch(dashboard.url + '/api/v1/bug-to-autotest');
  assert.equal(initRes.status, 200);
  const initData = await initRes.json() as {
    configured: boolean;
    projects: Array<{
      projectId: string;
      staleImplemented: Array<{ caseId: string }>;
      processed: Array<{ issueNumber: number; outcome: string }>;
      ledger: { staleImplementedCount: number; ledgerSource: string; byOutcome: Record<string, number> };
    }>;
  };
  assert.equal(initData.configured, true);
  assert.equal(initData.projects[0]?.staleImplemented[0]?.caseId, 'B070500');
  assert.equal(initData.projects[0]?.ledger.staleImplementedCount, 1);
  assert.equal(initData.projects[0]?.ledger.ledgerSource, 'local');
  assert.equal(initData.projects[0]?.processed.length, 2);
  assert.equal(initData.projects[0]?.ledger.byOutcome.stale_refresh, 1);
  assert.equal(initData.projects[0]?.ledger.byOutcome.vdev_blocked, 1);

  // 2. Unauthorized scan rejected with 403
  const unauthScan = await fetch(dashboard.url + '/api/v1/bug-to-autotest/scan', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ projectId: 'opentest', mode: 'recent', days: 30 }),
  });
  assert.equal(unauthScan.status, 403);

  // 3. Authorized scan populates wakeups, deepAudit, lightCheck and persists summary to /api/snapshot
  const scanRes = await fetch(dashboard.url + '/api/v1/bug-to-autotest/scan', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-agentloop-token': token,
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify({ projectId: 'opentest', mode: 'recent', days: 30 }),
  });
  assert.equal(scanRes.status, 200);
  const scanData = await scanRes.json() as {
    projects: Array<{
      wakeups: Array<{ issueNumber: number; vdevGapIssue: number | null }>;
      deepAudit: Array<{ issueNumber: number; inferredModule: string }>;
      lightCheck: Array<{ issueNumber: number }>;
    }>;
  };
  assert.deepEqual(scanData.projects[0]?.wakeups.map(w => w.issueNumber), [86]);
  assert.deepEqual(scanData.projects[0]?.deepAudit.map(w => w.issueNumber), [1201]);
  assert.equal(scanData.projects[0]?.deepAudit[0]?.inferredModule, 'B09 扫频');
  assert.deepEqual(scanData.projects[0]?.lightCheck.map(w => w.issueNumber), [1202]);

  const snap = await (await fetch(dashboard.url + '/api/snapshot')).json() as {
    bugToAutotestConfigured: boolean;
    bugToAutotestSummary: { wakeupCount: number; deepAuditCount: number; lightCheckCount: number };
  };
  assert.equal(snap.bugToAutotestConfigured, true);
  assert.equal(snap.bugToAutotestSummary.wakeupCount, 1);
  assert.equal(snap.bugToAutotestSummary.deepAuditCount, 1);
  assert.equal(snap.bugToAutotestSummary.lightCheckCount, 1);

  // Pause coordinator so fake Codex does not race-consume queued Track D mailbox inputs before assertions
  await runtime.control(runtime.store.projects.routing('opentest')!.coordinatorTaskId, 'pause');

  // 4. Dispatch Track D batch into coordinator mailbox with idempotency
  const dispatchBody = {
    issueNumbers: [86, 1201],
    issueSummaries: [
      { issueNumber: 86, title: '声功率双设备采集', lane: 'DEEP_AUDIT', action: 'REAUDIT_VDEV_RESOLVED', vdevGapIssue: 13 },
      { issueNumber: 1201, title: '扫频导出表头', lane: 'DEEP_AUDIT', action: 'NEW' },
    ],
    stageGoal: 'spec_pr',
    syncStaleLedger: true,
    staleCaseIds: ['B070500'],
    syncLabels: true,
    preferredNode: 'mac-ydk',
    note: '优先用简易法 4 路',
    idempotencyKey: 'wave-1-key',
  };
  const dispRes = await fetch(dashboard.url + '/api/v1/projects/opentest/bug-to-autotest/dispatch', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-agentloop-token': token,
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify(dispatchBody),
  });
  assert.equal(dispRes.status, 202);
  const receipt = await dispRes.json() as { ok: boolean; inputId: string; coordinatorTaskId: string; accepted: boolean };
  assert.equal(receipt.ok, true);
  assert.equal(receipt.accepted, true);

  const coordInput = runtime.store.mailbox.input(receipt.coordinatorTaskId, receipt.inputId);
  assert.ok(coordInput, 'Expected coordinator mailbox input for Track D dispatch');
  assert.match(coordInput.message.text, /轨道 D/);
  assert.match(coordInput.message.text, /#86/);
  assert.match(coordInput.message.text, /#1201/);
  assert.match(coordInput.message.text, /B070500/);
  assert.match(coordInput.message.text, /优先用简易法 4 路/);

  // Idempotent replay does not enqueue duplicate message
  const replayRes = await fetch(dashboard.url + '/api/v1/projects/opentest/bug-to-autotest/dispatch', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-agentloop-token': token,
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify(dispatchBody),
  });
  assert.equal(replayRes.status, 202);
  const replay = await replayRes.json() as { accepted: boolean };
  assert.equal(replay.accepted, false);

  // 5. After dispatch, #86 and #1201 appear in inProgress (without mis-extracting vdev gap #13) and are excluded from pending
  const afterDispRes = await fetch(dashboard.url + '/api/v1/bug-to-autotest');
  assert.equal(afterDispRes.status, 200);
  const afterDisp = await afterDispRes.json() as {
    projects: Array<{
      wakeups: Array<{ issueNumber: number }>;
      deepAudit: Array<{ issueNumber: number }>;
      lightCheck: Array<{ issueNumber: number }>;
      inProgress: Array<{ issueNumber: number; stage: string }>;
    }>;
  };
  const inProgNums = afterDisp.projects[0]?.inProgress.map(i => i.issueNumber).sort((a, b) => a - b) ?? [];
  assert.deepEqual(inProgNums, [86, 1201]);
  assert.deepEqual(afterDisp.projects[0]?.wakeups, []);
  assert.deepEqual(afterDisp.projects[0]?.deepAudit, []);
  assert.deepEqual(afterDisp.projects[0]?.lightCheck.map(i => i.issueNumber), [1202]);

  // 6. Unlimited bulk parallel wave dispatch (>30 issues across 3 modules) creates managed wave-plan artifact
  const bulkIssues: number[] = [];
  const bulkSummaries: Array<{ issueNumber: number; title: string; lane: 'DEEP_AUDIT'; action: string; module: string }> = [];
  for (let i = 0; i < 35; i++) {
    const num = 2000 + i;
    const mod = i < 15 ? 'B07 声功率' : i < 27 ? 'B15 CAN / 总线' : 'B09 扫频';
    bulkIssues.push(num);
    bulkSummaries.push({ issueNumber: num, title: `Bulk bug ${num}`, lane: 'DEEP_AUDIT', action: 'NEW', module: mod });
  }
  const bulkRes = await fetch(dashboard.url + '/api/v1/projects/opentest/bug-to-autotest/dispatch', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-agentloop-token': token,
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify({
      issueNumbers: bulkIssues,
      issueSummaries: bulkSummaries,
      stageGoal: 'spec_pr',
      waveSize: 8,
      maxParallelWaves: 3,
      idempotencyKey: 'bulk-35-key',
    }),
  });
  assert.equal(bulkRes.status, 202);
  const bulkReceipt = await bulkRes.json() as { ok: boolean; inputId: string; coordinatorTaskId: string; summary: string };
  assert.equal(bulkReceipt.ok, true);
  assert.match(bulkReceipt.summary, /35 条/);
  assert.match(bulkReceipt.summary, /最大 3 路并行/);

  const bulkInput = runtime.store.mailbox.input(bulkReceipt.coordinatorTaskId, bulkReceipt.inputId);
  assert.ok(bulkInput);
  const planMatch = /完整托管分波清单文件：([^\r\n]+\.json)/.exec(bulkInput.message.text);
  assert.ok(planMatch?.[1], 'Expected managed wave plan artifact path');
  assert.equal(existsSync(planMatch[1].trim()), true);
  const planJson = JSON.parse(await readFile(planMatch[1].trim(), 'utf8')) as {
    totalIssues: number;
    maxParallelWaves: number;
    waveSize: number;
    waves: Array<{ label: string; issueNumbers: number[] }>;
  };
  assert.equal(planJson.totalIssues, 35);
  assert.equal(planJson.maxParallelWaves, 3);
  assert.equal(planJson.waveSize, 8);
  assert.equal(planJson.waves.length, 5); // 15->(8+7), 12->(8+4), 8->(8)

  // Verify all 35 issues from the wave-plan artifact are reflected as queued inProgress
  const afterBulk = await (await fetch(dashboard.url + '/api/v1/bug-to-autotest')).json() as {
    projects: Array<{ inProgress: Array<{ issueNumber: number }> }>;
  };
  const afterBulkSet = new Set(afterBulk.projects[0]?.inProgress.map(i => i.issueNumber) ?? []);
  for (const num of bulkIssues) {
    assert.ok(afterBulkSet.has(num), `Expected bulk issue #${num} in inProgress`);
  }
});

test('remote skill drift detection and one-click sync converge cleanly and enforce dashboard CSRF auth', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-skill-sync-'));
  const skillsRoot = join(root, 'skills');
  await mkdir(join(skillsRoot, 'bug-to-autotest', 'scripts'), { recursive: true });
  await mkdir(join(skillsRoot, 'pr-merge-to-main'), { recursive: true });
  await writeFile(join(skillsRoot, 'bug-to-autotest', 'SKILL.md'), '# skill v2\n', 'utf8');
  await writeFile(join(skillsRoot, 'bug-to-autotest', 'scripts', 'helper.py'), 'print("ok")\n', 'utf8');
  await writeFile(join(skillsRoot, 'pr-merge-to-main', 'SKILL.md'), '# pr\n', 'utf8');
  // Ignored cache files must not affect digest
  await writeFile(join(skillsRoot, 'bug-to-autotest', 'release-cache.json'), '{"ts":1}', 'utf8');

  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const digestBta = await computeLocalSkillDigest(join(skillsRoot, 'bug-to-autotest'));
  const digestPr = await computeLocalSkillDigest(join(skillsRoot, 'pr-merge-to-main'));
  assert.equal(digestBta.exists, true);
  assert.equal(digestBta.fileCount, 2);
  assert.ok(digestBta.hash);

  const remoteState: Record<string, { exists: boolean; hash: string | null; fileCount: number; latestMtimeMs: number | null }> = {
    'bug-to-autotest': { exists: true, hash: '000000000000old', fileCount: 1, latestMtimeMs: 1000 },
    'pr-merge-to-main': { exists: true, hash: digestPr.hash, fileCount: digestPr.fileCount, latestMtimeMs: digestPr.latestMtimeMs },
  };
  const pushed: string[] = [];

  const mockRunSsh = async () => `__SKILLS_JSON__=${JSON.stringify(remoteState)}\n`;
  const checkBefore = await checkRemoteNodeSkills(
    { nodeName: 'mac-ydk', endpoint: { target: 'mac-ydk' }, skills: ['bug-to-autotest', 'pr-merge-to-main'], localSkillsRoot: skillsRoot },
    { runSshImpl: mockRunSsh },
  );
  assert.equal(checkBefore.ok, false);
  assert.equal(checkBefore.summary.synced, 1);
  assert.equal(checkBefore.summary.drifted, 1);

  const syncRes = await syncRemoteNodeSkills(
    { nodeName: 'mac-ydk', endpoint: { target: 'mac-ydk' }, skills: ['bug-to-autotest', 'pr-merge-to-main'], localSkillsRoot: skillsRoot },
    {
      runSshImpl: mockRunSsh,
      pushSkillImpl: async (_ep, skillName) => {
        pushed.push(skillName);
        if (skillName === 'bug-to-autotest') {
          remoteState['bug-to-autotest'] = {
            exists: true,
            hash: digestBta.hash,
            fileCount: digestBta.fileCount,
            latestMtimeMs: digestBta.latestMtimeMs,
          };
        }
      },
    },
  );
  assert.deepEqual(pushed, ['bug-to-autotest']);
  assert.equal(syncRes.ok, true);
  assert.deepEqual(syncRes.syncedSkills, ['bug-to-autotest']);
  assert.deepEqual(syncRes.skippedSkills, ['pr-merge-to-main']);
  assert.equal(syncRes.check.summary.synced, 2);
  assert.equal(syncRes.check.summary.drifted, 0);

  // Verify HTTP endpoint auth & controller wiring
  const configPath = join(root, 'config.json');
  const dataDir = join(root, 'data');
  const cfgObj = {
    dataDir,
    feishu: { userOpenId: 'ou_test' },
    execution: {
      coordinator: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
      worker: [{ backend: 'agy', node: 'mac-ydk', model: 'gemini-4-neon', reasoningEffort: 'high' }],
      backends: { agy: { mcpPublicHost: '192.168.5.159' } },
      nodes: { 'mac-ydk': { transport: 'ssh', sshTarget: 'mac-ydk' } },
    },
  };
  await writeFile(configPath, JSON.stringify(cfgObj), 'utf8');
  const parsedCfg = configSchema.parse(cfgObj);
  const remoteController = createRemoteNodesController({
    config: parsedCfg,
    configPath,
    checkSkillsImpl: async input => checkRemoteNodeSkills(
      { ...input, skills: ['bug-to-autotest', 'pr-merge-to-main'], localSkillsRoot: skillsRoot },
      { runSshImpl: mockRunSsh },
    ),
    syncSkillsImpl: async input => syncRemoteNodeSkills(
      { ...input, skills: ['bug-to-autotest', 'pr-merge-to-main'], localSkillsRoot: skillsRoot },
      { runSshImpl: mockRunSsh, pushSkillImpl: async () => {} },
    ),
  });
  const guard = new LoopbackCsrfGuard('c'.repeat(64));
  const dashboard = await startDashboard({
    dataDir,
    port: 0,
    host: '127.0.0.1',
    authGuard: guard,
    config: parsedCfg,
    remoteNodes: remoteController,
  });
  t.after(async () => { await dashboard.close(); });

  const unauth = await fetch(dashboard.url + '/api/remote-nodes/skills/check', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nodeName: 'mac-ydk' }),
  });
  assert.equal(unauth.status, 403);

  const html = await (await fetch(dashboard.url + '/')).text();
  const token = extractCsrfToken(html);
  const okCheck = await fetch(dashboard.url + '/api/remote-nodes/skills/check', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': token, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ nodeName: 'mac-ydk' }),
  });
  assert.equal(okCheck.status, 200);
  const okBody = await okCheck.json() as { ok: boolean; summary: { synced: number } };
  assert.equal(okBody.ok, true);
  assert.equal(okBody.summary.synced, 2);
});
