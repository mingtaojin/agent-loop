import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { posix } from 'node:path';
import type { RemoteFilesPort } from '../ports.js';

export interface SshEndpoint {
  readonly target: string;
  readonly host?: string;
  readonly args?: readonly string[];
}

const sshOptions = ['-T', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'ConnectTimeout=10'];
const defaultSshTimeoutMs = 120_000;

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function sshArguments(endpoint: SshEndpoint, remoteCommand: string): string[] {
  const hostArgs = endpoint.host ? ['-o', `HostName=${endpoint.host}`] : [];
  return [...sshOptions, ...hostArgs, ...(endpoint.args ?? []), endpoint.target, '--', remoteCommand];
}

export function remoteExecCommand(cwd: string, argv: readonly string[]): string {
  const directory = shellQuote(cwd);
  return `mkdir -p ${directory} && cd ${directory} && exec ${argv.map(shellQuote).join(' ')}`;
}

export function remoteEnsureDirectoryCommand(path: string): string {
  return `umask 077 && mkdir -p -- ${shellQuote(path)}`;
}

export function remoteWriteFileCommand(path: string, tempSuffix: string = randomUUID()): string {
  const partial = `${path}.partial.${tempSuffix}`;
  return `umask 077 && mkdir -p -- ${shellQuote(posix.dirname(path))} && tmp=${shellQuote(partial)} && trap 'rm -f -- "$tmp"' EXIT && cat > "$tmp" && mv -f -- "$tmp" ${shellQuote(path)} && trap - EXIT`;
}

export function remoteRemoveAgyConversationCommand(appDataDir: string | undefined, conversationId: string): string {
  const targets = [
    `conversations/${conversationId}.db`,
    `conversations/${conversationId}.db-wal`,
    `conversations/${conversationId}.db-shm`,
    `brain/${conversationId}`,
  ];
  return `cd "$HOME"/.gemini/${shellQuote(appDataDir ?? 'antigravity-cli')} && rm -rf -- ${targets.map(shellQuote).join(' ')}`;
}

export function runSsh(
  endpoint: SshEndpoint,
  remoteCommand: string,
  options: { env?: NodeJS.ProcessEnv; stdinFile?: string; timeoutMs?: number } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', sshArguments(endpoint, remoteCommand), {
      env: options.env ?? process.env,
      stdio: [options.stdinFile ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(stdout);
    };
    const timeoutMs = options.timeoutMs ?? defaultSshTimeoutMs;
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(new Error(`ssh ${endpoint.target} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', error => finish(error));
    child.on('exit', (code, signal) => {
      if (code === 0) finish(null);
      else finish(new Error(`ssh ${endpoint.target} failed (${signal ? `signal ${signal}` : `exit ${code}`}): ${stderr.trim()}`));
    });
    if (options.stdinFile && child.stdin) {
      const input = createReadStream(options.stdinFile);
      input.on('error', error => { child.kill('SIGTERM'); finish(error); });
      child.stdin.on('error', () => undefined);
      input.pipe(child.stdin);
    }
  });
}

export class SshRemoteFiles implements RemoteFilesPort {
  private endpoints: Record<string, SshEndpoint>;

  constructor(endpoints: Readonly<Record<string, SshEndpoint>>, private readonly env: NodeJS.ProcessEnv = process.env) {
    this.endpoints = { ...endpoints };
  }

  updateEndpoints(endpoints: Readonly<Record<string, SshEndpoint>>): void {
    this.endpoints = { ...endpoints };
  }

  endpointFor(node: string): SshEndpoint | undefined {
    return this.endpoints[node];
  }

  async ensureDirectory(node: string, path: string): Promise<void> {
    await runSsh(this.endpoint(node), remoteEnsureDirectoryCommand(path), { env: this.env });
  }

  async stageFile(node: string, localPath: string, remotePath: string): Promise<void> {
    await runSsh(this.endpoint(node), remoteWriteFileCommand(remotePath), { env: this.env, stdinFile: localPath });
  }

  private endpoint(node: string): SshEndpoint {
    const endpoint = this.endpoints[node];
    if (!endpoint) throw new Error(`Remote execution node "${node}" is not configured`);
    return endpoint;
  }
}
