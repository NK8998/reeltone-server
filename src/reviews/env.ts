import type { PoolConfig } from 'pg';

export function reviewsDatabaseConfig(migration = false): PoolConfig {
  const pg = (key: string) => process.env[`REVIEWS_${key}`] ?? (migration ? process.env[key] : undefined);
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
