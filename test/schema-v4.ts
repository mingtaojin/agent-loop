import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export async function createV4Database(dir: string, seed?: (db: DatabaseSync) => void): Promise<void> {
  await mkdir(dir, { recursive: true });
  const ddl = await readFile(new URL('./fixtures/schema-v4.sql', import.meta.url), 'utf8');
  const db = new DatabaseSync(join(dir, 'tasks.sqlite'));
  try {
    db.exec('PRAGMA foreign_keys=ON; BEGIN');
    db.exec(ddl);
    seed?.(db);
    db.exec('PRAGMA user_version = 4; COMMIT');
  } finally {
    db.close();
  }
}
