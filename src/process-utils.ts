import { execFile, spawn, type ChildProcess, type ChildProcessByStdio, type SpawnOptions, type SpawnOptionsWithStdioTuple, type StdioNull, type StdioPipe } from 'node:child_process';
import { homedir } from 'node:os';
import type { Readable, Writable } from 'node:stream';

const WINDOWS_BATCH_EXTENSION = /\.(?:cmd|bat)$/i;

/**
 * Resolve the user's home directory across POSIX (`HOME`) and Windows (`USERPROFILE`).
 */
export function resolveUserHome(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidate = (env.HOME ?? env.USERPROFILE ?? '').trim();
  if (candidate) return candidate;
  try {
    const fallback = homedir().trim();
    return fallback || null;
  } catch {
    return null;
  }
}

/**
 * Quote a single argument for `cmd.exe /c` when invoking Windows `.cmd`/`.bat` wrappers.
 */
function quoteCmdArg(arg: string): string {
  if (!arg) return '""';
  if (!/[\s"&|<>^()!%]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

/**
 * Prepare a cross-platform command/args tuple. On Windows, `.cmd`/`.bat` wrappers
 * cannot be directly spawned without `cmd.exe` when `shell: false`, so we wrap them
 * explicitly with `cmd.exe /d /s /c` while keeping `windowsHide: true`.
 */
export function prepareSpawnCommand(
  executable: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (platform === 'win32' && WINDOWS_BATCH_EXTENSION.test(executable.trim())) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const commandLine = [quoteCmdArg(executable), ...args.map(quoteCmdArg)].join(' ');
    return {
      command: comspec,
      args: ['/d', '/s', '/c', `"${commandLine}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command: executable, args: [...args] };
}

/**
 * Spawn a background child process windowlessly on Windows (`windowsHide: true`).
 */
export function spawnHidden(
  executable: string,
  args: readonly string[],
  options: SpawnOptionsWithStdioTuple<StdioPipe, StdioPipe, StdioPipe>,
): ChildProcessByStdio<Writable, Readable, Readable>;
export function spawnHidden(
  executable: string,
  args: readonly string[],
  options: SpawnOptionsWithStdioTuple<StdioNull, StdioPipe, StdioPipe>,
): ChildProcessByStdio<null, Readable, Readable>;
export function spawnHidden(
  executable: string,
  args: readonly string[],
  options: SpawnOptions,
): ChildProcess;
export function spawnHidden(
  executable: string,
  args: readonly string[],
  options: SpawnOptions,
): ChildProcess {
  const prepared = prepareSpawnCommand(executable, args);
  return spawn(prepared.command, prepared.args, {
    ...options,
    windowsHide: true,
    ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
}

/**
 * Execute a short-lived child command windowlessly, safely handling `.cmd`/`.bat` wrappers on Windows.
 */
export function execFileHidden(
  executable: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number; cwd?: string } = {},
): Promise<{ stdout: string; stderr: string }> {
  const prepared = prepareSpawnCommand(executable, args);
  return new Promise((resolve, reject) => {
    execFile(
      prepared.command,
      prepared.args,
      {
        ...options,
        encoding: 'utf8',
        windowsHide: true,
        ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      },
      (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

function runWindowsTaskkill(pid: number): Promise<void> {
  return new Promise(resolve => {
    execFile(
      'taskkill.exe',
      ['/T', '/F', '/PID', String(pid)],
      { windowsHide: true, timeout: 5_000 },
      () => resolve(),
    );
  });
}

/**
 * Terminate a child process and its full descendant process tree.
 * On Windows, `child.kill()` only stops the direct process and can leave orphan
 * descendants behind, so we follow up with windowless `taskkill /T /F /PID`.
 */
export async function terminateProcessTree(
  child: ChildProcess,
  options: { graceMs?: number; exitPromise?: Promise<void> } = {},
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const graceMs = options.graceMs ?? 2_000;
  const exitPromise = options.exitPromise ?? new Promise<void>(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once('exit', () => resolve());
  });

  const waitExit = async (ms: number): Promise<boolean> => {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        exitPromise.then(() => true),
        new Promise<boolean>(resolve => {
          timer = setTimeout(() => resolve(false), ms);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  if (process.platform === 'win32') {
    const pid = child.pid;
    if (graceMs > 0 && await waitExit(Math.min(graceMs, 1_500))) return;
    if (typeof pid === 'number' && pid > 0) {
      await runWindowsTaskkill(pid);
    }
    try { child.kill(); } catch {}
    await waitExit(1_000);
    return;
  }

  try { child.kill('SIGTERM'); } catch {}
  if (await waitExit(graceMs)) return;
  try { child.kill('SIGKILL'); } catch {}
  await waitExit(1_000);
}
