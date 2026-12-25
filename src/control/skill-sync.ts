import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import { runSsh, shellQuote, sshArguments, type SshEndpoint } from '../adapters/ssh.js';
import { errorMessage } from '../domain.js';
import type {
  RemoteSkillsCheckResult,
  RemoteSkillsSyncResult,
  RemoteSkillStatusItem,
} from '../ports.js';
import { resolveUserHome } from '../process-utils.js';

export const DEFAULT_SYNCED_SKILLS: readonly string[] = [
  'bug-to-autotest',
  'autotest-ydk',
  'opentest-testcase-designer',
  'opentest-bug-verify',
  'opentest-deploy',
  'pr-merge-to-main',
  'heavy-resume',
  'opentest-ui-guardrails',
];

const IGNORED_DIRS = new Set(['__pycache__', '.pytest_cache', 'node_modules', '.git']);

function isIgnoredSkillFile(fileName: string): boolean {
  if (fileName === '.DS_Store') return true;
  if (fileName.endsWith('.pyc') || fileName.endsWith('.pyo') || fileName.endsWith('.tmp')) return true;
  if (fileName === 'release-cache.json' || fileName.endsWith('.lock')) return true;
  return false;
}

export function defaultLocalSkillsRoot(): string {
  const home = resolveUserHome() ?? homedir();
  return join(home, '.gemini', 'config', 'skills');
}

export interface LocalSkillDigest {
  exists: boolean;
  hash: string | null;
  fileCount: number;
  latestMtimeMs: number | null;
}

async function collectFilesSorted(rootDir: string, relPrefix = ''): Promise<string[]> {
  const entries = await readdir(rootDir, { withFileTypes: true });
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const files: string[] = [];
  for (const entry of sorted) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const subRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      files.push(...await collectFilesSorted(join(rootDir, entry.name), subRel));
    } else if (entry.isFile()) {
      if (isIgnoredSkillFile(entry.name)) continue;
      files.push(relPrefix ? `${relPrefix}/${entry.name}` : entry.name);
    }
  }
  return files;
}

export async function computeLocalSkillDigest(skillDir: string): Promise<LocalSkillDigest> {
  if (!existsSync(skillDir)) {
    return { exists: false, hash: null, fileCount: 0, latestMtimeMs: null };
  }
  const files = (await collectFilesSorted(skillDir)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const hasher = createHash('sha256');
  let latestMtimeMs: number | null = null;
  for (const rel of files) {
    const absPath = join(skillDir, ...rel.split('/'));
    const [buf, st] = await Promise.all([readFile(absPath), stat(absPath)]);
    const fileSha = createHash('sha256').update(buf).digest('hex');
    hasher.update(`${rel}:${fileSha}|`);
    const mtime = Math.floor(st.mtimeMs);
    if (latestMtimeMs === null || mtime > latestMtimeMs) latestMtimeMs = mtime;
  }
  return {
    exists: true,
    hash: hasher.digest('hex'),
    fileCount: files.length,
    latestMtimeMs,
  };
}

function buildRemoteHashPythonScript(skills: readonly string[], remoteSkillsRel = '.gemini/config/skills'): string {
  const payload = JSON.stringify({ skills: [...skills], rel: remoteSkillsRel });
  return [
    'import hashlib, json, os, pathlib',
    `cfg = json.loads(${JSON.stringify(payload)})`,
    'root = pathlib.Path.home() / cfg["rel"]',
    'ignored_dirs = {"__pycache__", ".pytest_cache", "node_modules", ".git"}',
    'def ignored_file(fn):',
    '    return fn == ".DS_Store" or fn.endswith((".pyc", ".pyo", ".tmp", ".lock")) or fn == "release-cache.json"',
    'out = {}',
    'for name in cfg["skills"]:',
    '    sdir = root / name',
    '    if not sdir.is_dir():',
    '        out[name] = {"exists": False, "hash": None, "fileCount": 0, "latestMtimeMs": None}',
    '        continue',
    '    rels = []',
    '    for r, ds, fs in os.walk(sdir):',
    '        ds[:] = sorted(d for d in ds if d not in ignored_dirs)',
    '        for fn in sorted(fs):',
    '            if ignored_file(fn): continue',
    '            p = pathlib.Path(r) / fn',
    '            rels.append((p.relative_to(sdir).as_posix(), p))',
    '    rels.sort(key=lambda x: x[0])',
    '    h = hashlib.sha256()',
    '    latest = None',
    '    for rel, p in rels:',
    '        fh = hashlib.sha256(p.read_bytes()).hexdigest()',
    '        h.update((rel + ":" + fh + "|").encode("utf-8"))',
    '        mt = int(p.stat().st_mtime * 1000)',
    '        if latest is None or mt > latest: latest = mt',
    '    out[name] = {"exists": True, "hash": h.hexdigest(), "fileCount": len(rels), "latestMtimeMs": latest}',
    'print("__SKILLS_JSON__=" + json.dumps(out))',
  ].join('\n');
}

export async function checkRemoteNodeSkills(
  input: {
    nodeName: string;
    endpoint: SshEndpoint;
    skills?: readonly string[];
    localSkillsRoot?: string;
    remoteHome?: string;
    timeoutMs?: number;
  },
  deps: {
    runSshImpl?: typeof runSsh;
  } = {},
): Promise<RemoteSkillsCheckResult> {
  const startedAt = Date.now();
  const skillsRoot = input.localSkillsRoot ?? defaultLocalSkillsRoot();
  const targetSkills = [...new Set(
    (input.skills && input.skills.length > 0 ? input.skills : DEFAULT_SYNCED_SKILLS)
      .map(s => s.trim())
      .filter(s => /^[A-Za-z0-9_.-]+$/.test(s)),
  )];
  const runSshFn = deps.runSshImpl ?? runSsh;

  const localMap = new Map<string, LocalSkillDigest>();
  await Promise.all(
    targetSkills.map(async skill => {
      localMap.set(skill, await computeLocalSkillDigest(join(skillsRoot, skill)));
    }),
  );

  try {
    const pyScript = buildRemoteHashPythonScript(targetSkills);
    const remoteCmd = `python3 -c ${shellQuote(pyScript)}`;
    const stdout = await runSshFn(input.endpoint, remoteCmd, { timeoutMs: input.timeoutMs ?? 25_000 });
    const markerLine = stdout
      .split(/\r?\n/)
      .map(line => line.trim())
      .find(line => line.startsWith('__SKILLS_JSON__='));
    if (!markerLine) {
      throw new Error('远端未返回有效的技能摘要输出（请确认远端已安装 python3）');
    }
    const remoteMap = JSON.parse(markerLine.slice('__SKILLS_JSON__='.length)) as Record<string, LocalSkillDigest>;

    const items: RemoteSkillStatusItem[] = [];
    let synced = 0;
    let drifted = 0;
    let missingRemote = 0;
    let missingLocal = 0;

    for (const skill of targetSkills) {
      const local = localMap.get(skill) ?? { exists: false, hash: null, fileCount: 0, latestMtimeMs: null };
      const remote = remoteMap[skill] ?? { exists: false, hash: null, fileCount: 0, latestMtimeMs: null };
      let status: RemoteSkillStatusItem['status'];
      if (!local.exists) {
        status = 'missing_local';
        missingLocal += 1;
      } else if (!remote.exists) {
        status = 'missing_remote';
        missingRemote += 1;
      } else if (local.hash === remote.hash) {
        status = 'synced';
        synced += 1;
      } else {
        status = 'drifted';
        drifted += 1;
      }
      items.push({
        skill,
        status,
        localHash: local.hash ? local.hash.slice(0, 12) : null,
        remoteHash: remote.hash ? remote.hash.slice(0, 12) : null,
        localFileCount: local.fileCount,
        remoteFileCount: remote.fileCount,
        localLatestMtimeMs: local.latestMtimeMs,
        remoteLatestMtimeMs: remote.latestMtimeMs,
      });
    }

    return {
      ok: drifted === 0 && missingRemote === 0,
      nodeName: input.nodeName,
      sshTarget: input.endpoint.target,
      checkedAt: Date.now(),
      latencyMs: Math.max(1, Date.now() - startedAt),
      summary: {
        total: items.length,
        synced,
        drifted,
        missingRemote,
        missingLocal,
      },
      skills: items,
    };
  } catch (error) {
    return {
      ok: false,
      nodeName: input.nodeName,
      sshTarget: input.endpoint.target,
      checkedAt: Date.now(),
      latencyMs: Math.max(1, Date.now() - startedAt),
      summary: {
        total: targetSkills.length,
        synced: 0,
        drifted: 0,
        missingRemote: 0,
        missingLocal: 0,
      },
      skills: targetSkills.map(skill => {
        const local = localMap.get(skill);
        return {
          skill,
          status: local?.exists ? 'drifted' : 'missing_local',
          localHash: local?.hash ? local.hash.slice(0, 12) : null,
          remoteHash: null,
          localFileCount: local?.fileCount ?? 0,
          remoteFileCount: 0,
          localLatestMtimeMs: local?.latestMtimeMs ?? null,
          remoteLatestMtimeMs: null,
        };
      }),
      error: `远端技能检查失败：${errorMessage(error)}`,
    };
  }
}

async function packSkillTarGz(skillDir: string, pythonBin: string): Promise<Buffer> {
  const pyCode = [
    'import io, os, pathlib, sys, tarfile',
    'src = pathlib.Path(sys.argv[1])',
    'ignored_dirs = {"__pycache__", ".pytest_cache", "node_modules", ".git"}',
    'def ignored_file(fn):',
    '    return fn == ".DS_Store" or fn.endswith((".pyc", ".pyo", ".tmp", ".lock")) or fn == "release-cache.json"',
    'buf = io.BytesIO()',
    'with tarfile.open(fileobj=buf, mode="w:gz", format=tarfile.PAX_FORMAT) as tf:',
    '    for root, dirs, files in os.walk(src):',
    '        dirs[:] = sorted(d for d in dirs if d not in ignored_dirs)',
    '        for fn in sorted(files):',
    '            if ignored_file(fn): continue',
    '            full = pathlib.Path(root) / fn',
    '            rel = full.relative_to(src).as_posix()',
    '            ti = tf.gettarinfo(str(full), arcname=rel)',
    '            ti.uid = 0; ti.gid = 0; ti.uname = ""; ti.gname = ""',
    '            with full.open("rb") as fh:',
    '                tf.addfile(ti, fh)',
    'sys.stdout.buffer.write(buf.getvalue())',
  ].join('\n');

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(pythonBin, ['-c', pyCode, skillDir], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', rejectPromise);
    child.on('exit', code => {
      if (code === 0) resolvePromise(Buffer.concat(chunks));
      else rejectPromise(new Error(`打包技能目录失败（exit ${code}）：${stderr.trim()}`));
    });
  });
}

async function pushTarGzToRemoteSkill(
  endpoint: SshEndpoint,
  skillName: string,
  archive: Buffer,
  timeoutMs = 60_000,
): Promise<void> {
  const safeName = posix.basename(skillName);
  if (!safeName || safeName !== skillName || !/^[A-Za-z0-9_.-]+$/.test(safeName)) {
    throw new Error(`非法技能名称：${skillName}`);
  }
  const remoteCmd = [
    'set -e',
    'mkdir -p "$HOME/.gemini/config/skills"',
    `target="$HOME/.gemini/config/skills/${safeName}"`,
    'tmp="${target}.sync-tmp-$$"',
    'rm -rf "$tmp"',
    'mkdir -p "$tmp"',
    'tar -xzf - -C "$tmp"',
    'rm -rf "$target"',
    'mv "$tmp" "$target"',
  ].join('; ');

  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn('ssh', sshArguments(endpoint, remoteCmd), {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    let settled = false;
    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectPromise(err);
      else resolvePromise();
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(new Error(`同步技能 ${skillName} 超时（>${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', err => finish(err));
    child.on('exit', code => {
      if (code === 0) finish(null);
      else finish(new Error(`远端解压技能 ${skillName} 失败（exit ${code}）：${stderr.trim()}`));
    });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(archive);
  });
}

export async function syncRemoteNodeSkills(
  input: {
    nodeName: string;
    endpoint: SshEndpoint;
    skills?: readonly string[];
    forceAll?: boolean;
    localSkillsRoot?: string;
    pythonExecutable?: string;
  },
  deps: {
    runSshImpl?: typeof runSsh;
    pushSkillImpl?: (endpoint: SshEndpoint, skillName: string, localDir: string) => Promise<void>;
  } = {},
): Promise<RemoteSkillsSyncResult> {
  const startedAt = Date.now();
  const skillsRoot = input.localSkillsRoot ?? defaultLocalSkillsRoot();
  const pythonBin = input.pythonExecutable ?? (process.platform === 'win32' ? 'python' : 'python3');

  const preCheck = await checkRemoteNodeSkills(
    {
      nodeName: input.nodeName,
      endpoint: input.endpoint,
      skills: input.skills,
      localSkillsRoot: skillsRoot,
    },
    { runSshImpl: deps.runSshImpl },
  );
  if (preCheck.error) {
    throw new Error(preCheck.error);
  }

  const syncedSkills: string[] = [];
  const skippedSkills: string[] = [];
  const failedSkills: Array<{ skill: string; error: string }> = [];

  for (const item of preCheck.skills) {
    if (item.status === 'missing_local') {
      skippedSkills.push(item.skill);
      continue;
    }
    if (!input.forceAll && item.status === 'synced') {
      skippedSkills.push(item.skill);
      continue;
    }
    const localDir = join(skillsRoot, item.skill);
    try {
      if (deps.pushSkillImpl) {
        await deps.pushSkillImpl(input.endpoint, item.skill, localDir);
      } else {
        const archive = await packSkillTarGz(localDir, pythonBin);
        await pushTarGzToRemoteSkill(input.endpoint, item.skill, archive);
      }
      syncedSkills.push(item.skill);
    } catch (error) {
      failedSkills.push({ skill: item.skill, error: errorMessage(error) });
    }
  }

  const postCheck = await checkRemoteNodeSkills(
    {
      nodeName: input.nodeName,
      endpoint: input.endpoint,
      skills: input.skills,
      localSkillsRoot: skillsRoot,
    },
    { runSshImpl: deps.runSshImpl },
  );

  const note = failedSkills.length > 0
    ? `节点 ${input.nodeName} 技能同步部分完成：成功 ${syncedSkills.length} 项，失败 ${failedSkills.length} 项。`
    : syncedSkills.length > 0
      ? `已将 ${syncedSkills.length} 项技能同步至节点 ${input.nodeName} 并回检一致（${syncedSkills.join('、')}）。`
      : `节点 ${input.nodeName} 全部托管技能已与本机完全一致，无需同步。`;

  return {
    ok: failedSkills.length === 0 && postCheck.ok,
    nodeName: input.nodeName,
    sshTarget: input.endpoint.target,
    syncedAt: Date.now(),
    latencyMs: Math.max(1, Date.now() - startedAt),
    syncedSkills,
    skippedSkills,
    failedSkills,
    check: postCheck,
    note,
  };
}
