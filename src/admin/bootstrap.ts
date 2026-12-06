import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { hash } from 'argon2';
import { adminMutationLock } from './lock.js';
import { Database } from '../auth/db.js';

const { values } = parseArgs({ options: { email: { type: 'string' }, 'create-local': { type: 'boolean' } } });
const email = values.email?.trim().toLowerCase();
if (!email || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) || email.length > 254) {
  throw new Error('Supply a valid email with --email');
}
const create = values['create-local'] === true;
if (create && (process.env.NODE_ENV !== 'development' || !email.endsWith('.test') ||
    !['localhost', '127.0.0.1'].includes(process.env.PGHOST ?? ''))) {
  throw new Error('Local account creation requires NODE_ENV=development, loopback PostgreSQL, and a .test email');
}
const password = create ? randomBytes(24).toString('base64url') : undefined;
const passwordHash = password ? await hash(password) : undefined;
const db = new Database();
try {
  await db.transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [adminMutationLock]);
    const { rows: [existing] } = await client.query<{ id: string; role: string }>(
      `SELECT a.id, a.role FROM accounts a JOIN account_emails e ON e.account_id = a.id
       WHERE e.normalized_email = $1 AND e.verified_at IS NOT NULL AND a.status = 'active' FOR UPDATE OF a`, [email]);
    if (existing?.role === 'admin' && !create) return;
    const { rowCount } = await client.query("SELECT 1 FROM accounts WHERE role = 'admin' AND status = 'active' LIMIT 1");
    if (rowCount) throw new Error('An active administrator already exists. Manage roles from Studio.');
    if (create && existing) throw new Error('This account already exists. Use its existing credentials to sign in.');
    if (!existing && !passwordHash) throw new Error('No active account with that verified email was found');
    let id = existing?.id;
    if (!id) {
      const { rows: [account] } = await client.query<{ id: string }>(
        "INSERT INTO accounts (username) VALUES ($1) RETURNING id", ['studio_admin_' + randomBytes(4).toString('hex')]);
      id = account.id;
      await client.query('INSERT INTO account_emails (account_id, email, normalized_email, verified_at, is_primary) VALUES ($1, $2, $2, now(), true)', [id, email]);
      await client.query('INSERT INTO password_credentials (account_id, password_hash) VALUES ($1, $2)', [id, passwordHash]);
    }
    await client.query("UPDATE accounts SET role = 'admin', access_version = access_version + 1, updated_at = now() WHERE id = $1", [id]);
    await client.query("INSERT INTO account_admin_events (actor_id, account_id, previous, changes) VALUES ($1, $1, '{\"role\":\"user\"}', '{\"role\":\"admin\"}')", [id]);
  });
  console.log(`Email: ${email}`);
  if (password) console.log(`Password: ${password}`);
  else console.log('Administrator access is enabled. Use your existing ReelTone credentials.');
} finally {
  await db.end();
}
