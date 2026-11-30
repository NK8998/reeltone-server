import {
  ConflictException, Inject, Injectable, NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { Database } from '../auth/db.js';
import { MediaAzure } from './azure.js';
import { artwork, integer, list, object, text, uuid } from './input.js';

type Upload = { id: string; byte_length: string; playable_id: string };
type Job = {
  id: string;
  upload_id: string;
  playable_id: string;
  source_etag: string;
  status: 'queued' | 'running' | 'ready' | 'failed';
  attempts: number;
  attempt_id: string | null;
  available_at: Date;
  lease_until: Date | null;
  progress: number;
  error: string | null;
  result: Record<string, unknown> | null;
  created_at: Date;
  updated_at: Date;
};
type LockedJob = Job & { active: boolean; due: boolean };

const maxAttempts = 3;

function notFound<T>(value: T | undefined, entity: string): T {
  if (!value) throw new NotFoundException(`${entity} not found`);
  return value;
}

function studioJob(job: Job) {
  return {
    id: job.id, uploadId: job.upload_id, playableId: job.playable_id, status: job.status,
    attempts: job.attempts, progress: job.progress, error: job.error, result: job.result,
    createdAt: job.created_at, updatedAt: job.updated_at,
  };
}

function missingBlob(error: unknown): never {
  if ((error as { statusCode?: number })?.statusCode === 404) {
    throw new ConflictException('The blob has not been committed');
  }
  throw new ServiceUnavailableException('Azure Blob Storage is temporarily unavailable');
}

@Injectable()
export class MediaJobs {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(MediaAzure) private readonly azure: MediaAzure,
  ) {}

  async createUpload(playableId: string, input: unknown) {
    if (!this.azure.queueEnabled) throw new ServiceUnavailableException('Azure media is not configured');
    const data = object(input);
    const filename = text(data.filename, 'filename', 255);
    const bytes = integer(data.byteLength, 'byteLength', 1, 5 * 1024 ** 4);
    const { rows: [upload] } = await this.db.query<Upload>(
      `INSERT INTO media.uploads (playable_id, filename, byte_length)
       SELECT id, $2, $3 FROM media.playables WHERE id = $1 AND num_nonnulls(title_id, episode_id) = 1
       RETURNING *`, [playableId, filename, bytes],
    );
    const id = notFound(upload, 'Playable').id;
    return { id, playableId, ...await this.azure.uploadGrant(id) };
  }

  async renewUpload(id: string) {
    const { rows: [upload] } = await this.db.query<{ completed: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM media.jobs WHERE upload_id = u.id) AS completed FROM media.uploads u WHERE u.id = $1', [id],
    );
    if (notFound(upload, 'Upload').completed) throw new ConflictException('Upload already completed');
    return { id, ...await this.azure.uploadGrant(id) };
  }

  async completeUpload(id: string) {
    const { rows: [existing] } = await this.db.query<Job>('SELECT * FROM media.jobs WHERE upload_id = $1', [id]);
    if (existing) return studioJob(existing);
    const { rows } = await this.db.query<Upload>('SELECT * FROM media.uploads WHERE id = $1', [id]);
    const upload = notFound(rows[0], 'Upload');
    const properties = await this.azure.sourceProperties(id).catch(missingBlob);
    if (properties.blobType !== 'BlockBlob' || !properties.etag || properties.contentLength !== Number(upload.byte_length)) {
      throw new ConflictException('The committed block blob does not match the upload');
    }
    return this.db.transaction(async (client) => {
      // Serialize completion and manual retry by playable, including repeated completion of the same upload.
      await client.query('SELECT id FROM media.playables WHERE id = $1 FOR UPDATE', [upload.playable_id]);
      const prior = await client.query<Job>('SELECT * FROM media.jobs WHERE upload_id = $1', [id]);
      if (prior.rows[0]) return studioJob(prior.rows[0]);
      const inserted = await client.query<Job>(
        `INSERT INTO media.jobs (upload_id, playable_id, source_etag) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING RETURNING *`, [id, upload.playable_id, properties.etag],
      );
      const job = inserted.rows[0];
      if (!job) throw new ConflictException('This playable already has an active transcode');
      await this.schedule(client, job.id);
      return studioJob(job);
    });
  }

  async status(id: string) {
    const { rows } = await this.db.query<Job>('SELECT * FROM media.jobs WHERE id = $1', [id]);
    return studioJob(notFound(rows[0], 'Job'));
  }

  async retry(id: string) {
    return this.db.transaction(async (client) => {
      const { rows } = await client.query(
        `SELECT p.id FROM media.playables p JOIN media.jobs j ON j.playable_id = p.id WHERE j.id = $1 FOR UPDATE OF p`, [id],
      );
      notFound(rows[0], 'Job');
      const result = await client.query<Job>(
        `UPDATE media.jobs j SET status = 'queued', attempts = 0, attempt_id = NULL, available_at = now(),
           progress = 0, error = NULL, updated_at = now()
         WHERE j.id = $1 AND j.status = 'failed' AND NOT EXISTS (
           SELECT 1 FROM media.jobs other WHERE other.playable_id = j.playable_id AND other.status IN ('queued', 'running')
         ) RETURNING j.*`, [id],
      );
      const job = result.rows[0];
      if (!job) throw new ConflictException('Retry requires a failed job and an idle playable');
      await this.schedule(client, id);
      return studioJob(job);
    });
  }

  async claim(id: string) {
    return this.db.transaction(async (client) => {
      const { rows: [control] } = await client.query<{ draining: boolean }>(
        'SELECT draining FROM media.worker_control WHERE id FOR SHARE',
      );
      const job = await this.lockJob(client, id);
      if (job.status === 'ready' || job.status === 'failed') return { disposition: 'delete' as const };
      if (control.draining || job.active || !job.due) return { disposition: 'retry' as const };
      if (job.attempts >= maxAttempts) {
        await this.finishFailure(client, job, 'Transcode exceeded its attempt limit', false);
        return { disposition: 'delete' as const };
      }
      const { rows: [attempt] } = await client.query<{ attempt_id: string; lease_until: Date }>(
        `UPDATE media.jobs SET status = 'running', attempts = attempts + 1, attempt_id = gen_random_uuid(),
          lease_until = now() + interval '3 minutes', progress = 0, error = NULL, updated_at = now()
         WHERE id = $1 RETURNING attempt_id, lease_until`, [id],
      );
      return {
        disposition: 'work' as const, jobId: id, playableId: job.playable_id, attemptId: attempt.attempt_id,
        leaseUntil: attempt.lease_until, preset: 'default',
        source: { url: this.azure.sourceUrl(job.upload_id), etag: job.source_etag },
        output: this.azure.outputPrefix(job.playable_id, attempt.attempt_id),
      };
    });
  }

  async heartbeat(id: string, input: unknown) {
    const data = object(input);
    const attempt = uuid(data.attemptId, 'attemptId');
    const progress = integer(data.progress, 'progress', 0, 99);
    const { rows: [job] } = await this.db.query<{ lease_until: Date; progress: number }>(
      `UPDATE media.jobs SET progress = greatest(progress, $3), lease_until = now() + interval '3 minutes', updated_at = now()
       WHERE id = $1 AND attempt_id = $2 AND status = 'running' AND lease_until > now() RETURNING progress, lease_until`,
      [id, attempt, progress],
    );
    if (!job) throw new ConflictException('The worker attempt is no longer active');
    return { leaseUntil: job.lease_until, progress: job.progress };
  }

  async complete(id: string, input: unknown) {
    const data = object(input);
    const attemptId = uuid(data.attemptId, 'attemptId');
    const { rows } = await this.db.query<Job>('SELECT * FROM media.jobs WHERE id = $1', [id]);
    const existing = notFound(rows[0], 'Job');
    if (existing.status === 'ready' && existing.attempt_id === attemptId) return studioJob(existing);
    if (existing.status !== 'running' || existing.attempt_id !== attemptId) {
      throw new ConflictException('The worker attempt is no longer active');
    }
    const encodings = list(data.encodings, 'encodings', 32, (value) => {
      const entry = object(value);
      return {
        width: integer(entry.width, 'width', 1, 16384), height: integer(entry.height, 'height', 1, 16384),
        tag: text(entry.tag, 'tag', 40),
      };
    });
    if (!encodings.length) throw new ConflictException('At least one encoding is required');
    const manifestPath = this.azure.outputPrefix(existing.playable_id, attemptId).path + 'manifest.mpd';
    const manifest = await this.azure.manifestProperties(manifestPath).catch(missingBlob);
    if (!manifest.contentLength || manifest.contentType?.split(';')[0] !== 'application/dash+xml') {
      throw new ConflictException('The DASH manifest must have content type application/dash+xml');
    }
    const result = {
      manifestPath, encodings,
      artwork: data.artwork === undefined ? undefined : artwork(data.artwork),
      runtime: data.runtime === undefined ? undefined : integer(data.runtime, 'runtime in minutes', 1, 1440),
      introEnd: data.introEnd === undefined ? undefined : integer(data.introEnd, 'introEnd', 1, 86400),
      recapEnd: data.recapEnd === undefined ? undefined : integer(data.recapEnd, 'recapEnd', 1, 86400),
    };
    return this.db.transaction(async (client) => {
      await client.query('SELECT id FROM media.playables WHERE id = $1 FOR UPDATE', [existing.playable_id]);
      const job = await this.lockJob(client, id);
      if (job.status === 'ready' && job.attempt_id === attemptId) return studioJob(job);
      this.assertAttempt(job, attemptId);
      const { rows: [ready] } = await client.query<Job>(
        `UPDATE media.jobs SET status = 'ready', result = $2, progress = 100, error = NULL, lease_until = NULL,
         updated_at = now() WHERE id = $1 RETURNING *`, [id, result],
      );
      await client.query('UPDATE media.playables SET ready_job_id = $2 WHERE id = $1', [job.playable_id, id]);
      return studioJob(ready);
    });
  }

  async fail(id: string, input: unknown) {
    const data = object(input);
    const attemptId = uuid(data.attemptId, 'attemptId');
    const message = text(data.error, 'error', 1000);
    return this.db.transaction(async (client) => {
      const job = await this.lockJob(client, id);
      if (job.attempt_id === attemptId && (job.status === 'failed' || job.status === 'queued')) return studioJob(job);
      this.assertAttempt(job, attemptId);
      return studioJob(await this.finishFailure(client, job, message, data.retryable !== false));
    });
  }

  private async lockJob(client: PoolClient, id: string) {
    const { rows } = await client.query<LockedJob>(
      `SELECT *, (status = 'running' AND lease_until > now()) AS active, (available_at <= now()) AS due
       FROM media.jobs WHERE id = $1 FOR UPDATE`, [id],
    );
    return notFound(rows[0], 'Job');
  }

  private assertAttempt(job: LockedJob, attemptId: string) {
    if (!job.active || job.attempt_id !== attemptId) throw new ConflictException('The worker attempt is no longer active');
  }

  private async finishFailure(client: PoolClient, job: Job, error: string, retryable: boolean) {
    const retry = retryable && job.attempts < maxAttempts;
    const { rows: [updated] } = await client.query<Job>(
      `UPDATE media.jobs SET status = $2, error = $3, lease_until = NULL, updated_at = now(),
       available_at = now() + make_interval(secs => $4) WHERE id = $1 RETURNING *`,
      [job.id, retry ? 'queued' : 'failed', error, retry ? 30 * job.attempts : 0],
    );
    if (retry) await this.schedule(client, job.id);
    return updated;
  }

  private async schedule(client: PoolClient, id: string) {
    await client.query(
      `INSERT INTO media.queue_outbox (job_id, next_attempt_at)
       SELECT id, available_at FROM media.jobs WHERE id = $1
       ON CONFLICT (job_id) DO UPDATE SET sent_at = NULL, next_attempt_at = EXCLUDED.next_attempt_at`, [id],
    );
  }

  async recoverExpired() {
    await this.db.transaction(async (client) => {
      const { rows } = await client.query<Job>(
        `SELECT * FROM media.jobs WHERE status = 'running' AND lease_until <= now()
         ORDER BY lease_until LIMIT 20 FOR UPDATE SKIP LOCKED`,
      );
      for (const job of rows) await this.finishFailure(client, job, 'Worker heartbeat expired', true);
    });
  }

  async dispatch() {
    await this.db.transaction(async (client) => {
      const { rows: [item] } = await client.query<{ job_id: string }>(
        `SELECT o.job_id FROM media.queue_outbox o JOIN media.jobs j ON j.id = o.job_id
         WHERE o.sent_at IS NULL AND o.next_attempt_at <= now() AND j.status = 'queued' AND j.available_at <= now()
         ORDER BY o.next_attempt_at, o.job_id LIMIT 1 FOR UPDATE OF o SKIP LOCKED`,
      );
      if (!item) return;
      try {
        await this.azure.enqueue(item.job_id);
      } catch {
        await client.query(
          "UPDATE media.queue_outbox SET next_attempt_at = now() + interval '30 seconds' WHERE job_id = $1", [item.job_id],
        );
        console.error('Azure queue send failed. Job will be retried', item.job_id);
        return;
      }
      await client.query('UPDATE media.queue_outbox SET sent_at = now() WHERE job_id = $1', [item.job_id]);
    });
  }
}
