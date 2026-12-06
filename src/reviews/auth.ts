import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { Database } from '../auth/db.js';
import { OidcService } from '../auth/oidc.js';
import { loadReviewsConfig } from './config.js';
import { ReviewsDatabase } from './database.js';

export type Viewer = {
  id: string;
  username: string;
  firstName: string | null;
  lastName: string | null;
  imageUrl: string | null;
};
type Identity = { viewer: Viewer; email: string };

@Injectable()
export class ReviewsAuth {
  private readonly clientId = loadReviewsConfig().clientId;
  private readonly identities = new WeakMap<Request, Promise<Identity | null>>();

  constructor(
    @Inject(OidcService) private readonly oidc: OidcService,
    @Inject(Database) private readonly accounts: Database,
    @Inject(ReviewsDatabase) private readonly db: ReviewsDatabase,
  ) {}

  private async authenticate(req: Request): Promise<Identity | null> {
    const credential = /^Bearer ([a-zA-Z0-9._~+\/-]+={0,2})$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!credential || credential.length > 8192) return null;
    const token = await this.oidc.provider.AccessToken.find(credential);
    if (!token?.accountId || token.clientId !== this.clientId) return null;

    const { rows: [account] } = await this.accounts.query<Viewer & { email: string }>(
      `SELECT a.id, a.username, a.first_name AS "firstName", a.last_name AS "lastName",
              a.profile_picture_url AS "imageUrl", e.email
       FROM accounts a JOIN account_emails e ON a.id = e.account_id AND e.is_primary
       WHERE a.id = $1 AND a.status = 'active' AND e.verified_at IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM account_client_access access
           WHERE access.account_id = a.id AND access.application = 'reviews' AND NOT access.allowed)`,
      [token.accountId],
    );
    if (!account) return null;
    const { email, ...viewer } = account;
    return { email, viewer };
  }

  private identity(req: Request) {
    let identity = this.identities.get(req);
    if (!identity) {
      identity = this.authenticate(req);
      this.identities.set(req, identity);
    }
    return identity;
  }

  async viewer(req: Request): Promise<Viewer | null> {
    return (await this.identity(req))?.viewer ?? null;
  }

  async requireViewer(req: Request): Promise<Viewer> {
    const viewer = await this.viewer(req);
    if (!viewer) throw new UnauthorizedException({ error: 'Sign in to Reviews' });
    return viewer;
  }

  async enroll(req: Request): Promise<Viewer> {
    const identity = await this.identity(req);
    if (!identity) throw new UnauthorizedException({ error: 'Sign in to Reviews' });

    const { viewer, email } = identity;
    await this.db.query(
      `INSERT INTO members (user_id, username, email, pfp_url) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id) DO UPDATE SET username = EXCLUDED.username, email = EXCLUDED.email, pfp_url = EXCLUDED.pfp_url`,
      [viewer.id, viewer.username, email, viewer.imageUrl],
    );
    return viewer;
  }
}
