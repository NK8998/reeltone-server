import type { PoolClient } from 'pg';
import { config } from './config.js';

export const applications = ['stream', 'studio', 'reviews'] as const;
export type Application = (typeof applications)[number];
export type AccountRole = 'user' | 'admin';
export type AccountStatus = 'active' | 'disabled';

export function applicationClientId(app: Application) {
  const prefix = app.toUpperCase() as Uppercase<Application>;
  const explicit = config.reeltoneClients?.[prefix]?.id || process.env[`${prefix}_OIDC_CLIENT_ID`] ||
    (app === 'reviews' ? process.env.AUTH_CLIENT_ID?.trim() : undefined);
  return config.clients.find(({ client_id }) => explicit ? client_id === explicit : client_id === app || client_id === `${app}-local`)?.client_id;
}

export function clientApplication(clientId: string | undefined) {
  return clientId ? applications.find(app => applicationClientId(app) === clientId) : undefined;
}

export function allowsClient(role: AccountRole, status: AccountStatus, app: Application, override?: boolean | null) {
  return status === 'active' && ((app === 'studio' && role === 'admin') || (override ?? app !== 'studio'));
}

export async function revokeAccountTokens(db: PoolClient, accountId: string, clientId?: string) {
  await db.query(
    `WITH grants AS (
       SELECT id FROM oidc_artifacts WHERE model = 'Grant' AND payload->>'accountId' = $1
        AND ($2::text IS NULL OR payload->>'clientId' = $2)
     )
     DELETE FROM oidc_artifacts WHERE grant_id IN (SELECT id FROM grants)
       OR (payload->>'accountId' = $1 AND ($2::text IS NULL OR payload->>'clientId' = $2))`,
    [accountId, clientId ?? null],
  );
}
