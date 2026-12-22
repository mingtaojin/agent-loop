import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export interface ClientAuthContext {
  request: IncomingMessage;
  host: string;
  port: number;
}

export type ClientAuthResult =
  | { ok: true; channel: string; actorIdentity: string }
  | { ok: false; status: 401 | 403; error: string };

export interface ClientAccessDescriptor {
  writable: boolean;
  channel: string | null;
}

export interface ClientAuthGuard {
  isWritableClient(ctx: ClientAuthContext): boolean;
  authorizeWrite(ctx: ClientAuthContext): ClientAuthResult;
  getBootstrapToken?(ctx: ClientAuthContext): string | null;
  describeAccess?(ctx: ClientAuthContext): ClientAccessDescriptor;
}

export function isLoopbackRemoteAddress(address: string | undefined): boolean {
  if (!address) return false;
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

export function isLoopbackHostHeader(host: string, port: number): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === `127.0.0.1:${port}`
    || normalized === `localhost:${port}`
    || normalized === `[::1]:${port}`;
}

export class LoopbackCsrfGuard implements ClientAuthGuard {
  private readonly token: string;

  constructor(tokenOrOptions?: string | { token?: string }) {
    const provided = typeof tokenOrOptions === 'string'
      ? tokenOrOptions
      : tokenOrOptions?.token;
    if (provided !== undefined) {
      if (typeof provided !== 'string' || provided.trim().length === 0) {
        throw new Error('LoopbackCsrfGuard token must be a non-empty string');
      }
      this.token = provided;
    } else {
      this.token = randomBytes(32).toString('hex');
    }
  }

  isWritableClient(ctx: ClientAuthContext): boolean {
    return isLoopbackRemoteAddress(ctx.request.socket?.remoteAddress)
      && isLoopbackHostHeader(ctx.host, ctx.port);
  }

  describeAccess(ctx: ClientAuthContext): ClientAccessDescriptor {
    return this.isWritableClient(ctx)
      ? { writable: true, channel: 'local_web' }
      : { writable: false, channel: null };
  }

  getBootstrapToken(ctx: ClientAuthContext): string | null {
    return this.isWritableClient(ctx) ? this.token : null;
  }

  authorizeWrite(ctx: ClientAuthContext): ClientAuthResult {
    if (!this.isWritableClient(ctx)) {
      return { ok: false, status: 403, error: '写操作仅限本机回环访问' };
    }
    const fetchSite = ctx.request.headers['sec-fetch-site'];
    if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      return { ok: false, status: 403, error: '拒绝跨站写入请求' };
    }
    const rawToken = ctx.request.headers['x-agentloop-token'];
    if (typeof rawToken !== 'string') {
      return { ok: false, status: 403, error: '缺少或无效的本机安全令牌' };
    }
    const provided = Buffer.from(rawToken, 'utf8');
    const expected = Buffer.from(this.token, 'utf8');
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      return { ok: false, status: 403, error: '缺少或无效的本机安全令牌' };
    }
    return { ok: true, channel: 'local_web', actorIdentity: 'local:owner' };
  }
}
