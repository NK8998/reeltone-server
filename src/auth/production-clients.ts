import type { ClientMetadata } from 'oidc-provider';

export const reviewsCallbackPath = '/api/reeltone/auth/callback';

const applications = [
  { env: 'STREAM', id: 'stream', name: 'ReelTone Stream', origin: 'https://stream.reeltone.online', callbackPath: '/api/auth/callback' },
  { env: 'STUDIO', id: 'studio', name: 'ReelTone Studio', origin: 'https://studio.reeltone.online', callbackPath: '/api/auth/callback' },
  { env: 'REVIEWS', id: 'reviews', name: 'ReelTone Reviews', origin: 'https://reviews.reeltone.online', callbackPath: reviewsCallbackPath },
] as const;
type Application = (typeof applications)[number]['env'];

export function registerReeltoneClients(clients: ClientMetadata[]) {
  const registrations = applications
    .filter(({ env }) => env !== 'REVIEWS' || process.env.REVIEWS_ENABLED !== '0')
    .map((application) => ({
      ...application,
      clientId: process.env[`${application.env}_OIDC_CLIENT_ID`] ||
        (application.env === 'REVIEWS' ? process.env.AUTH_CLIENT_ID?.trim() : undefined) || application.id,
    }));
  if (new Set(registrations.map(({ clientId }) => clientId)).size !== registrations.length) {
    throw new Error('ReelTone applications require distinct OIDC client IDs');
  }

  const registered: Partial<Record<Application, { id: string; origin: string }>> = {};
  for (const { env, clientId, name, origin, callbackPath } of registrations) {
    const index = clients.findIndex((client) => client?.client_id === clientId);
    const existing = clients[index];
    const secretName = `${env}_OIDC_CLIENT_SECRET`;
    const secret = process.env[secretName] || existing?.client_secret ||
      (env === 'REVIEWS' ? process.env.AUTH_CLIENT_SECRET : undefined);
    if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) {
      throw new Error(`Set ${secretName} to a secret of at least 32 bytes or provide one in OIDC_CLIENTS for ${clientId}`);
    }

    const originName = `${env}_ORIGIN`;
    const url = URL.parse(process.env[originName] || origin);
    if (!url || url.protocol !== 'https:' || url.href !== `${url.origin}/`) {
      throw new Error(`${originName} must be an HTTPS origin`);
    }
    const registration: ClientMetadata = {
      ...existing,
      client_id: clientId,
      client_name: existing?.client_name ?? name,
      client_uri: url.origin,
      client_secret: secret,
      token_endpoint_auth_method: 'client_secret_basic',
      redirect_uris: [...new Set([...(existing?.redirect_uris ?? []), `${url.origin}${callbackPath}`])],
    };
    if (index === -1) clients.push(registration);
    else clients[index] = registration;
    registered[env] = { id: clientId, origin: url.origin };
  }
  return registered;
}
