import {
  ForbiddenException, Inject, Injectable, ServiceUnavailableException, UnauthorizedException,
  type CanActivate, type ExecutionContext,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { allowsClient, applicationClientId, type AccountRole, type AccountStatus } from '../auth/access.js';
import { Database } from '../auth/db.js';
import { OidcService } from '../auth/oidc.js';

function bearer(req: Request) {
  const match = /^Bearer ([a-zA-Z0-9._~+\/-]+={0,2})$/i.exec(req.headers.authorization ?? '');
  if (!match || match[1].length > 8192) throw new UnauthorizedException('Bearer token required');
  return match[1];
}

@Injectable()
export class StudioAccess implements CanActivate {
  constructor(
    @Inject(OidcService) private readonly oidc: OidcService,
    @Inject(Database) private readonly db: Database,
  ) {}

  async canActivate(context: ExecutionContext) {
    const clientId = applicationClientId('studio');
    if (!clientId) throw new ServiceUnavailableException('Studio sign-in is not configured');
    const credential = bearer(context.switchToHttp().getRequest<Request>());
    const token = await this.oidc.provider.AccessToken.find(credential);
    if (!token?.accountId || token.clientId !== clientId) throw new UnauthorizedException('Invalid Studio access token');

    const { rows: [account] } = await this.db.query<{ role: AccountRole; status: AccountStatus; allowed: boolean | null }>(
      `SELECT a.role, a.status, access.allowed FROM accounts a
       LEFT JOIN account_client_access access ON access.account_id = a.id AND access.application = 'studio'
       WHERE a.id = $1`, [token.accountId],
    );
    if (!account || !allowsClient(account.role, account.status, 'studio', account.allowed)) {
      throw new ForbiddenException('Studio editor access required');
    }
    context.switchToHttp().getResponse<Response>().locals.studioAccount = { id: token.accountId, role: account.role } satisfies StudioAccount;
    return true;
  }
}

export type StudioAccount = { id: string; role: AccountRole };

@Injectable()
export class AdminAccess implements CanActivate {
  canActivate(context: ExecutionContext) {
    const { studioAccount } = context.switchToHttp().getResponse<Response>().locals;
    if (studioAccount?.role !== 'admin') throw new ForbiddenException('Studio administrator access required');
    return true;
  }
}

@Injectable()
export class WorkerAccess implements CanActivate {
  private readonly tenant = process.env.AZURE_WORKER_TENANT_ID;
  private readonly audience = process.env.AZURE_WORKER_AUDIENCE;
  private readonly principal = process.env.AZURE_WORKER_OBJECT_ID;
  private readonly keys = this.tenant && /^[\da-f-]{36}$/i.test(this.tenant)
    ? createRemoteJWKSet(new URL(`https://login.microsoftonline.com/${this.tenant}/discovery/v2.0/keys`))
    : undefined;

  async canActivate(context: ExecutionContext) {
    if (!this.keys || !this.audience || !this.principal) {
      throw new ServiceUnavailableException('Worker access is not configured');
    }
    const credential = bearer(context.switchToHttp().getRequest<Request>());
    const claims = await jwtVerify(credential, this.keys, {
      issuer: `https://login.microsoftonline.com/${this.tenant}/v2.0`,
      audience: this.audience,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat', 'oid', 'tid'],
    }).then(({ payload }) => payload).catch(() => null);
    if (!claims || claims.tid !== this.tenant || claims.oid !== this.principal) {
      throw new UnauthorizedException('Invalid worker access token');
    }
    return true;
  }
}
