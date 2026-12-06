import 'reflect-metadata';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Database } from '../dist/auth/db.js';
import { MediaCoordinator } from '../dist/media/coordinator.js';
import { MediaJobs } from '../dist/media/jobs.js';

test('Studio, queue retries, playback publication, and VM drain', async (t) => {
  assert.match(process.env.PGDATABASE ?? '', /^reeltone_media_test(?:_[a-z0-9]+)?$/, 'Use an isolated media test database');
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const clientMetadata = (clientId) => ({
    client_id: clientId, redirect_uris: [origin + '/callback'], token_endpoint_auth_method: 'none',
  });
  Object.assign(process.env, {
    AUTH_ISSUER: origin, AUTH_SECRET: randomUUID() + randomUUID(),
    AUTH_JWKS: JSON.stringify({ keys: [{ ...privateKey.export({ format: 'jwk' }), kid: 'media-test' }] }),
    OIDC_CLIENTS: JSON.stringify(['studio', 'other'].map(clientMetadata)), STUDIO_OIDC_CLIENT_ID: 'studio',
    REVIEWS_ENABLED: '0', NODE_ENV: 'test', MAIL_TRANSPORT: 'console', MAIL_FROM: 'Media Test <test@example.test>', HOST: '127.0.0.1', PORT: String(port),
    AZURE_MEDIA_ACCOUNT: '', AZURE_TRANSCODER_VM_ID: '', MEDIA_PLAYBACK_BASE_URL: 'https://reeltone.blob.core.windows.net/playback',
    AZURE_WORKER_TENANT_ID: randomUUID(), AZURE_WORKER_AUDIENCE: randomUUID(), AZURE_WORKER_OBJECT_ID: randomUUID(),
  });
  execFileSync(process.execPath, ['dist/auth/migrate.js'], { stdio: 'pipe' });
  const db = new Database();
  t.after(() => db.end());
  const { OidcService } = await import('../dist/auth/oidc.js');
  const { provider } = new OidcService(db);
  const { rows: [account] } = await db.query(
    "INSERT INTO accounts (username, status) VALUES ($1, 'active') RETURNING id", [`media_${randomUUID().slice(0, 8)}`],
  );
  async function accessToken(id, accountId = account.id) {
    const client = await provider.Client.find(id);
    const grant = new provider.Grant({ accountId, clientId: id });
    grant.addOIDCScope('openid');
    const grantId = await grant.save();
    return new provider.AccessToken({ client, accountId, grantId, gty: 'authorization_code', scope: 'openid' }).save();
  }
  const studioToken = await accessToken('studio');
  const otherToken = await accessToken('other');
  const child = spawn(process.execPath, ['dist/main.js'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill();
    await exited;
  });
  const publicPath = '/api/stream';
  const studioPath = '/api/studio';
  const label = randomUUID().slice(0, 8);

  async function request(method, path, status, body, token) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const payload = await response.json();
    assert.equal(response.status, status, JSON.stringify(payload));
    return payload;
  }

  for (let attempt = 0; attempt < 40; attempt++) {
    const response = await fetch(origin + '/.well-known/openid-configuration', { signal: AbortSignal.timeout(1500) }).catch(() => null);
    if (response?.ok) break;
    if (attempt === 39 || child.exitCode !== null) assert.fail(`Server failed to start: ${stderr}`);
    await delay(100);
  }

  await request('GET', studioPath + '/titles', 401);
  await request('GET', studioPath + '/titles', 401, undefined, otherToken);
  await request('GET', studioPath + '/titles', 403, undefined, studioToken);
  await db.query("INSERT INTO account_client_access (account_id, application, allowed) VALUES ($1, 'studio', true)", [account.id]);
  await request('GET', studioPath + '/admin/users', 403, undefined, studioToken);
  const { rows: [admin] } = await db.query("INSERT INTO accounts (username, role) VALUES ($1, 'admin') RETURNING id", [`admin_${label}`]);
  const adminToken = await accessToken('studio', admin.id);
  const adminPath = studioPath + '/admin/users';
  const detail = await request('GET', adminPath + '/' + account.id, 200, undefined, adminToken);
  assert.equal(detail.clients.find(client => client.application === 'studio').allowed, true);
  await request('PATCH', adminPath + '/' + admin.id, 409, { version: 0, role: 'user' }, adminToken);
  const { rows: [target] } = await db.query('INSERT INTO accounts (username) VALUES ($1) RETURNING id', [`target_${label}`]);
  const targetToken = await accessToken('studio', target.id);
  await request('GET', studioPath + '/access', 403, undefined, targetToken);
  await request('PATCH', adminPath + '/' + target.id, 200, { version: 0, clients: { studio: 'allow' } }, adminToken);
  await request('GET', studioPath + '/access', 200, undefined, targetToken);
  await request('PATCH', adminPath + '/' + target.id, 200, { version: 1, clients: { studio: 'deny' } }, adminToken);
  await request('GET', studioPath + '/access', 401, undefined, targetToken);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM account_admin_events WHERE account_id = $1', [target.id])).rows[0].n, 2);
  await request('POST', `/api/internal/transcode/jobs/${randomUUID()}/claim`, 401, {}, studioToken);

  const studio = (method, path, status, body) => request(method, studioPath + path, status, body, studioToken);
  const viewer = (path, status = 200) => request('GET', publicPath + path, status);
  const movie = await studio('POST', '/titles', 201, {
    slug: `movie-${label}`, name: `Movie ${label}`, kind: 'movie', year: 2025, genres: ['Drama'],
  });
  const show = await studio('POST', '/titles', 201, {
    slug: `show-${label}`, name: `TV Show ${label}`, kind: 'series',
  });
  await studio('POST', `/titles/${movie.id}/seasons`, 400, { number: 1 });
  const season = await studio('POST', `/titles/${show.id}/seasons`, 201, { number: 1 });
  const first = await studio('POST', `/seasons/${season.id}/episodes`, 201, { number: 1, name: 'One' });
  const second = await studio('POST', `/seasons/${season.id}/episodes`, 201, { number: 2, name: 'Two' });
  const group = await studio('POST', '/series', 201, { slug: `group-${label}`, name: 'A group' });
  await studio('PUT', `/series/${group.id}/titles`, 400, { titleIds: [movie.id, movie.id] });
  await studio('PUT', `/series/${group.id}/titles`, 400, { titleIds: [movie.id, randomUUID()] });
  await studio('PUT', `/series/${group.id}/titles`, 200, { titleIds: [show.id, movie.id] });
  await studio('POST', `/titles/${show.id}/publish`, 409);
  await viewer(`/titles/${show.slug}`, 404);
  await viewer(`/series/${group.slug}`, 404);

  const messages = [];
  const actions = [];
  let state = 'PowerState/deallocated';
  let bytes = 42;
  const azure = {
    queueEnabled: true,
    sourceProperties: async () => ({ blobType: 'BlockBlob', etag: '"original"', contentLength: bytes }),
    uploadGrant: async () => ({ uploadUrl: 'https://reeltone.blob.core.windows.net/upload', expiresAt: new Date() }),
    sourceUrl: (id) => `https://reeltone.blob.core.windows.net/originals/${id}`,
    outputPrefix: (id, attempt) => ({ path: `assets/${id}/${attempt}/`, url: 'https://example.test/output' }),
    manifestProperties: async () => ({ contentLength: 50, contentType: 'application/dash+xml' }),
    enqueue: async (id) => { messages.push(id); },
    powerState: async () => state,
    startVm: async () => { actions.push('start'); state = 'PowerState/running'; },
    deallocateVm: async () => { actions.push('deallocate'); state = 'PowerState/deallocated'; },
  };
  const jobs = new MediaJobs(db, azure);
  const power = new MediaCoordinator(db, azure, jobs);

  async function upload(playableId) {
    return jobs.createUpload(playableId, { filename: 'film.mkv', byteLength: 42 });
  }
  const uploaded = await upload(movie.playableId);
  bytes = 41;
  await assert.rejects(jobs.completeUpload(uploaded.id), { status: 409 });
  bytes = 42;
  const finished = await Promise.all([jobs.completeUpload(uploaded.id), jobs.completeUpload(uploaded.id)]);
  assert.equal(finished[0].id, finished[1].id);
  assert.equal(finished[0].status, 'queued');
  const movieJob = finished[0].id;
  const rival = await upload(movie.playableId);
  await assert.rejects(jobs.completeUpload(rival.id), { status: 409 });
  await jobs.dispatch();
  assert.deepEqual(messages, [movieJob]);
  await power.reconcileVm();
  assert.deepEqual(actions, ['start']);
  const claims = await Promise.all([jobs.claim(movieJob), jobs.claim(movieJob)]);
  assert.deepEqual(claims.map((claim) => claim.disposition).sort(), ['retry', 'work']);
  const attempt = claims.find((claim) => claim.disposition === 'work');
  assert.equal(attempt.source.etag, '"original"');
  await jobs.heartbeat(movieJob, { attemptId: attempt.attemptId, progress: 25 });
  await db.query("UPDATE media.jobs SET lease_until = now() - interval '1 minute' WHERE id = $1", [movieJob]);
  await jobs.recoverExpired();
  await db.query(
    'UPDATE media.jobs SET available_at = now() WHERE id = $1', [movieJob],
  );
  const retry = await jobs.claim(movieJob);
  const output = { encodings: [{ width: 1920, height: 1080, tag: '1080p' }] };
  await assert.rejects(jobs.complete(movieJob, { attemptId: attempt.attemptId, ...output }), { status: 409 });
  await jobs.complete(movieJob, { attemptId: retry.attemptId, ...output });
  assert.equal((await jobs.complete(movieJob, { attemptId: retry.attemptId, ...output })).status, 'ready');
  await viewer(`/videos/${movie.playableId}`, 404);
  await studio('POST', `/titles/${movie.id}/publish`, 200);
  const manifest = (await viewer(`/videos/${movie.playableId}`)).manifestUrl;
  assert.match(manifest, /\.blob\.core\.windows\.net\/playback\/assets\/.+\/manifest\.mpd$/);
  const matches = await viewer(`/titles?q=${label}&genre=Drama&sort=year`);
  assert.deepEqual(matches.items.map(({ id }) => id), [movie.id]);
  assert.ok(matches.filters.genres.includes('Drama'));

  async function transcode(playable) {
    const source = await upload(playable);
    const job = await jobs.completeUpload(source.id);
    const claim = await jobs.claim(job.id);
    await jobs.complete(job.id, { attemptId: claim.attemptId, ...output });
  }
  await transcode(movie.playableId);
  assert.equal((await viewer(`/videos/${movie.playableId}`)).manifestUrl, manifest);
  await studio('POST', `/titles/${movie.id}/publish`, 200);
  assert.notEqual((await viewer(`/videos/${movie.playableId}`)).manifestUrl, manifest);

  await transcode(first.playableId);
  await transcode(second.playableId);
  await studio('POST', `/episodes/${first.id}/publish`, 200);
  await studio('POST', `/titles/${show.id}/publish`, 200);
  let showPage = await viewer(`/titles/${show.slug}`);
  assert.deepEqual(showPage.seasons[0].episodes.map(({ id }) => id), [first.id]);
  await studio('POST', `/episodes/${second.id}/publish`, 200);
  assert.equal((await viewer(`/videos/${first.playableId}`)).next.id, second.playableId);
  const seriesPage = await viewer(`/series/${group.slug}`);
  assert.deepEqual(seriesPage.titles.map(({ id }) => id), [show.id, movie.id]);
  assert.ok((await viewer('/home')).rails.length);
  await studio('POST', `/episodes/${second.id}/unpublish`, 200);
  await viewer(`/videos/${second.playableId}`, 404);
  assert.equal((await viewer(`/videos/${first.playableId}`)).next, undefined);
  await studio('POST', `/episodes/${first.id}/unpublish`, 200);
  await viewer(`/titles/${show.slug}`, 404);

  power.idleSince = Date.now() - 61000;
  await db.query('UPDATE media.worker_control SET power_requested_at = NULL WHERE id');
  await power.reconcileVm();
  assert.deepEqual(actions, ['start', 'deallocate']);
  const nextJob = await jobs.completeUpload((await upload(first.playableId)).id);
  assert.equal((await jobs.claim(nextJob.id)).disposition, 'retry');
  await jobs.dispatch();
  await power.reconcileVm();
  assert.deepEqual(actions, ['start', 'deallocate', 'start']);
  assert.equal((await jobs.claim(nextJob.id)).disposition, 'work');
});
