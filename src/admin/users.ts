import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { allowsClient, applicationClientId, applications, revokeAccountTokens,
  type AccountRole, type AccountStatus, type Application } from '../auth/access.js';
import { Database } from '../auth/db.js';
import { integer, object, text } from '../media/input.js';
import { adminMutationLock } from './lock.js';

type UserRow = {
  id: string; username: string; email: string | null; verified: boolean;
  role: AccountRole; status: AccountStatus; version: number;
  access: Partial<Record<Application, boolean>>;
};
type Policy = 'default' | 'allow' | 'deny';
const pageSize = 25;
const userQuery = `SELECT a.id, a.username, e.email, (e.verified_at IS NOT NULL) AS verified,
  a.role, a.status, a.access_version AS version,
  COALESCE((SELECT jsonb_object_agg(application, allowed) FROM account_client_access WHERE account_id = a.id), '{}') AS access
  FROM accounts a LEFT JOIN account_emails e ON e.account_id = a.id AND e.is_primary`;

function describe(user: UserRow) {
  return {
    id: user.id, username: user.username, email: user.email, verified: user.verified, role: user.role, status: user.status,
    version: user.version,
    clients: applications.flatMap(application => {
      const clientId = applicationClientId(application);
      const override = user.access[application];
      const policy: Policy = override === undefined ? 'default' : override ? 'allow' : 'deny';
      return clientId ? [{ application, clientId, policy, allowed: allowsClient(user.role, user.status, application, override) }] : [];
    }),
  };
}

function choice<T extends string>(raw: unknown, options: readonly T[], label: string): T {
  const value = options.find(option => option === raw);
  if (!value) throw new BadRequestException(`Invalid ${label}`);
  return value;
}

function readUpdate(raw: unknown) {
  const input = object(raw);
  if (Object.keys(input).some(key => !['version', 'role', 'status', 'clients'].includes(key))) {
    throw new BadRequestException('Unexpected account field');
  }
  const version = integer(input.version, 'version', 0, 2147483647);
  const role = input.role === undefined ? undefined : choice(input.role, ['user', 'admin'], 'role');
  const status = input.status === undefined ? undefined : choice(input.status, ['active', 'disabled'], 'status');
  const clients = Object.entries(input.clients === undefined ? {} : object(input.clients)).map(([key, value]) => {
    const app = choice(key, applications, 'client');
    if (!applicationClientId(app)) throw new BadRequestException('This client is unavailable');
    return [app, choice(value, ['default', 'allow', 'deny'], 'client policy')] as const;
  });
  return { version, role, status, clients };
}

@Injectable()
export class AccountAdministration {
  constructor(@Inject(Database) private readonly db: Database) {}

  async list(query: Record<string, unknown>) {
    const term = query.q === undefined ? '' : text(query.q, 'search', 254, true);
    const role = query.role === undefined ? null : choice(query.role, ['user', 'admin'], 'role');
    const status = query.status === undefined ? null : choice(query.status, ['active', 'disabled'], 'status');
    const client = query.client === undefined ? null : choice(query.client, applications, 'client');
    if (client && !applicationClientId(client)) throw new BadRequestException('This client is unavailable');
    if (query.offset !== undefined && (typeof query.offset !== 'string' || !/^\d{1,9}$/.test(query.offset))) {
      throw new BadRequestException('Invalid page');
    }
    const offset = Number(query.offset ?? 0);
    const { rows } = await this.db.query<UserRow>(
      `${userQuery}
       WHERE ($1 = '' OR strpos(lower(a.username), lower($1)) > 0 OR strpos(lower(e.email), lower($1)) > 0)
         AND ($2::text IS NULL OR a.role = $2) AND ($3::text IS NULL OR a.status = $3)
         AND ($4::text IS NULL OR (a.status = 'active' AND (
           ($4 = 'studio' AND a.role = 'admin') OR COALESCE((SELECT allowed FROM account_client_access
             WHERE account_id = a.id AND application = $4), $4 <> 'studio'))))
       ORDER BY lower(a.username), a.id LIMIT $5 OFFSET $6`, [term, role, status, client, pageSize + 1, offset],
    );
    return { users: rows.slice(0, pageSize).map(describe), nextOffset: rows.length > pageSize ? offset + pageSize : null,
      applications: applications.filter(app => applicationClientId(app)) };
  }

  private async lookup(db: Pick<PoolClient, 'query'>, id: string, lock = false) {
    const { rows: [user] } = await db.query<UserRow>(`${userQuery} WHERE a.id = $1 ${lock ? 'FOR UPDATE OF a' : ''}`, [id]);
    if (!user) throw new NotFoundException('Account not found');
    return user;
  }

  async detail(id: string) {
    return describe(await this.lookup(this.db, id));
  }

  async update(actorId: string, id: string, raw: unknown) {
    const patch = readUpdate(raw);
    return this.db.transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock($1::bigint)', [adminMutationLock]);
      const { rowCount } = await db.query("SELECT 1 FROM accounts WHERE id = $1 AND role = 'admin' AND status = 'active'", [actorId]);
      if (!rowCount) throw new ForbiddenException('Studio administrator access required');
      const previous = await this.lookup(db, id, true);
      if (previous.version !== patch.version) throw new ConflictException('Account access changed. Reload the account and try again.');
      const next = { ...previous, role: patch.role ?? previous.role, status: patch.status ?? previous.status, access: { ...previous.access } };
      if (next.role === 'admin' && previous.role !== 'admin' && !next.verified) throw new BadRequestException('An admin needs a verified email');
      if (previous.role === 'admin' && previous.status === 'active' && (next.role !== 'admin' || next.status !== 'active')) {
        const { rowCount } = await db.query("SELECT 1 FROM accounts WHERE id <> $1 AND role = 'admin' AND status = 'active' LIMIT 1", [id]);
        if (!rowCount) throw new ConflictException('ReelTone needs at least one active administrator');
      }
      const changedClients: Application[] = [];
      for (const [application, policy] of patch.clients) {
        const allowed = policy === 'default' ? undefined : policy === 'allow';
        if (allowed === previous.access[application]) continue;
        changedClients.push(application);
        if (allowed === undefined) {
          delete next.access[application];
          await db.query('DELETE FROM account_client_access WHERE account_id = $1 AND application = $2', [id, application]);
        } else {
          next.access[application] = allowed;
          await db.query(`INSERT INTO account_client_access (account_id, application, allowed) VALUES ($1, $2, $3)
                         ON CONFLICT (account_id, application) DO UPDATE SET allowed = EXCLUDED.allowed`, [id, application, allowed]);
        }
      }
      if (next.role === previous.role && next.status === previous.status && !changedClients.length) return describe(previous);
      next.version++;
      await db.query('UPDATE accounts SET role = $2, status = $3, access_version = $4, updated_at = now() WHERE id = $1',
        [id, next.role, next.status, next.version]);
      if (next.status === 'disabled' && previous.status === 'active') {
        await revokeAccountTokens(db, id);
      } else {
        for (const application of applications) {
          const clientId = applicationClientId(application);
          if (clientId && allowsClient(previous.role, previous.status, application, previous.access[application]) &&
              !allowsClient(next.role, next.status, application, next.access[application])) await revokeAccountTokens(db, id, clientId);
        }
      }
      const snapshot = ({ role, status, access }: UserRow) => JSON.stringify({ role, status, access });
      await db.query('INSERT INTO account_admin_events (actor_id, account_id, previous, changes) VALUES ($1, $2, $3, $4)',
        [actorId, id, snapshot(previous), snapshot(next)]);
      return describe(next);
    });
  }
}
