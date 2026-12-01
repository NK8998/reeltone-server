import { config as authConfig } from '../auth/config.js';
import { reviewsEnv } from './env.js';

const value = (key: string) => reviewsEnv(key)?.trim() || undefined;
const origin = (input: string) => {
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Expected an HTTP(S) origin without a path, query, or credentials');
  }
  return url.origin;
};

export const reviewsEnabled = reviewsEnv('REVIEWS_ENABLED') !== '0';

export function loadReviewsConfig() {
  const registered = authConfig.reeltoneClients?.REVIEWS;
  const reviewsOrigin = registered?.origin ?? origin(value('REVIEWS_ORIGIN') ?? 'http://localhost:3101');
  const production = (value('APP_ENV') ?? process.env.NODE_ENV) === 'production';
  const tmdbKey = value('TMDB_API_KEY');
  if (reviewsEnabled && production) {
    if (!authConfig.secure || !reviewsOrigin.startsWith('https://')) {
      throw new Error('Production Reviews and Auth must use HTTPS origins');
    }
    if (!tmdbKey) throw new Error('TMDB_API_KEY must be configured in production');
  }
  return {
    origin: reviewsOrigin, production, tmdbKey,
    clientId: registered?.id ?? value('REVIEWS_OIDC_CLIENT_ID') ?? value('AUTH_CLIENT_ID') ?? 'reviews-local',
    adminIds: new Set((value('REVIEWS_ADMIN_IDS') ?? '').split(/\s+/)),
    imageBase: (value('TMDB_IMAGE_BASE_URL') ?? 'https://image.tmdb.org/t/p').replace(/\/+$/, ''),
  };
}
