import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import type { PoolConfig } from 'pg';

let local: NodeJS.ProcessEnv = {};
try {
  local = parseEnv(readFileSync(new URL('../../reviews/.env', import.meta.url), 'utf8'));
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}

export const reviewsEnv = (key: string) => process.env[key] ?? local[key];

export function reviewsDatabaseConfig(migration = false): PoolConfig {
  const pg = (key: string) => process.env[`REVIEWS_${key}`] ?? (migration ? process.env[key] : undefined) ?? local[key];
  return {
    host: pg('PGHOST') || '127.0.0.1',
    port: Number(pg('PGPORT') || 5433),
    database: pg('PGDATABASE') || 'reeltone_reviews',
    user: pg('PGUSER') || 'reeltone_reviews',
    password: pg('PGPASSWORD'),
    options: '-c timezone=UTC',
    connectionTimeoutMillis: 5000,
  };
}
