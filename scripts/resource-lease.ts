import { parseArgs } from 'node:util';
import { join, resolve } from 'node:path';
import {
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_POOL_NAME,
  DEFAULT_TOTAL_SLOTS,
  ResourceLeaseStore,
} from '../src/resource-lease.js';

const USAGE = `Agent Loop Local Resource Lease CLI (enforces local 3-slot desktop/app concurrency)

Usage:
  npm run lease -- status [--db <path>] [--pool <name>] [--total <n>] [--reserved-manual <n>]
  npm run lease -- acquire --owner <id> [--label <text>] [--pool <name>] [--slots <n>] [--total <n>] [--ttl-sec <n>] [--wait-sec <n>] [--db <path>]
  npm run lease -- heartbeat --lease-id <id> [--token <n>] [--ttl-sec <n>] [--db <path>]
  npm run lease -- release --lease-id <id> [--owner <id>] [--db <path>]
  npm run lease -- reconcile [--pool <name>] [--db <path>]
`;

function output(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function intOpt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) throw new Error(`无效整数参数: ${raw}`);
  return parsed;
}

async function main(): Promise<void> {
  const parsed = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      db: { type: 'string' },
      pool: { type: 'string', default: DEFAULT_POOL_NAME },
      owner: { type: 'string' },
      label: { type: 'string' },
      'lease-id': { type: 'string' },
      slots: { type: 'string' },
      total: { type: 'string' },
      'reserved-manual': { type: 'string' },
      'external-manual': { type: 'string' },
      'ttl-sec': { type: 'string' },
      'wait-sec': { type: 'string' },
      token: { type: 'string' },
    },
    allowPositionals: true,
  });

  const command = parsed.positionals[0];
  if (parsed.values.help || !command) {
    process.stdout.write(USAGE);
    return;
  }

  const dbPath = resolve(parsed.values.db || join('data', 'resource-leases.sqlite'));
  const poolName = parsed.values.pool || DEFAULT_POOL_NAME;
  const totalSlots = intOpt(parsed.values.total, DEFAULT_TOTAL_SLOTS);
  const reservedManual = intOpt(parsed.values['reserved-manual'], 0);
  const externalManualUsed = intOpt(parsed.values['external-manual'], 0);
  const ttlMs = intOpt(parsed.values['ttl-sec'], Math.round(DEFAULT_LEASE_TTL_MS / 1000)) * 1000;

  const store = new ResourceLeaseStore(dbPath);
  try {
    if (command === 'status') {
      output(store.status(poolName, { totalSlots, reservedManual, externalManualUsed }));
      return;
    }
    if (command === 'reconcile') {
      output(store.reconcile(parsed.values.pool ? poolName : undefined));
      return;
    }
    if (command === 'acquire') {
      const ownerId = (parsed.values.owner || '').trim();
      if (!ownerId) throw new Error('acquire 需要提供 --owner <id>');
      const waitMs = intOpt(parsed.values['wait-sec'], 0) * 1000;
      const result = await store.acquireWithWait(
        {
          poolName,
          ownerId,
          holderLabel: parsed.values.label || ownerId,
          slots: intOpt(parsed.values.slots, 1),
          totalSlots,
          reservedManual,
          externalManualUsed,
          ttlMs,
        },
        { waitTimeoutMs: waitMs },
      );
      output(result);
      if (!result.acquired) process.exitCode = 2;
      return;
    }
    if (command === 'heartbeat') {
      const leaseId = (parsed.values['lease-id'] || '').trim();
      if (!leaseId) throw new Error('heartbeat 需要提供 --lease-id <id>');
      const token = parsed.values.token !== undefined ? intOpt(parsed.values.token, 1) : undefined;
      output(store.heartbeat(leaseId, { ...(token !== undefined ? { fencingToken: token } : {}), ttlMs }));
      return;
    }
    if (command === 'release') {
      const leaseId = (parsed.values['lease-id'] || '').trim();
      if (!leaseId) throw new Error('release 需要提供 --lease-id <id>');
      output(store.release(leaseId, parsed.values.owner?.trim() || undefined));
      return;
    }
    throw new Error(`未知子命令: ${command}`);
  } finally {
    store.close();
  }
}

main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
