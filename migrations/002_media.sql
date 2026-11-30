CREATE SCHEMA media;

CREATE TABLE media.editors (
  account_id uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE
);

CREATE TABLE media.titles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('movie', 'series', 'documentary', 'animation', 'short')),
  metadata jsonb NOT NULL DEFAULT '{}',
  added_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);

CREATE TABLE media.series (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  artwork text
);

CREATE TABLE media.series_titles (
  series_id uuid NOT NULL REFERENCES media.series(id) ON DELETE CASCADE,
  title_id uuid NOT NULL REFERENCES media.titles(id) ON DELETE CASCADE,
  position int NOT NULL CHECK (position > 0),
  PRIMARY KEY (series_id, title_id),
  UNIQUE (series_id, position)
);
CREATE INDEX series_titles_title_idx ON media.series_titles (title_id);

CREATE TABLE media.seasons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title_id uuid NOT NULL REFERENCES media.titles(id) ON DELETE CASCADE,
  number int NOT NULL CHECK (number > 0),
  UNIQUE (title_id, number)
);

CREATE TABLE media.episodes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id uuid NOT NULL REFERENCES media.seasons(id) ON DELETE CASCADE,
  number int NOT NULL CHECK (number > 0),
  name text NOT NULL,
  synopsis text NOT NULL DEFAULT '',
  UNIQUE (season_id, number)
);

CREATE TABLE media.playables (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  title_id uuid UNIQUE REFERENCES media.titles(id) ON DELETE CASCADE,
  episode_id uuid UNIQUE REFERENCES media.episodes(id) ON DELETE CASCADE,
  added_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NOT NULL DEFAULT '{}',
  ready_job_id uuid,
  published_job_id uuid,
  CHECK (num_nonnulls(title_id, episode_id) <= 1)
);

CREATE TABLE media.uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  playable_id text NOT NULL REFERENCES media.playables(id),
  byte_length bigint NOT NULL CHECK (byte_length > 0),
  filename text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, playable_id)
);

CREATE TABLE media.jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  upload_id uuid NOT NULL UNIQUE,
  playable_id text NOT NULL,
  source_etag text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'ready', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  attempt_id uuid,
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  progress smallint NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  error text,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (upload_id, playable_id) REFERENCES media.uploads(id, playable_id),
  UNIQUE (playable_id, id)
);
CREATE UNIQUE INDEX one_active_job_per_playable ON media.jobs (playable_id) WHERE status IN ('queued', 'running');
CREATE INDEX media_jobs_pending_idx ON media.jobs (available_at) WHERE status = 'queued';
ALTER TABLE media.playables
  ADD FOREIGN KEY (id, ready_job_id) REFERENCES media.jobs(playable_id, id),
  ADD FOREIGN KEY (id, published_job_id) REFERENCES media.jobs(playable_id, id);

CREATE TABLE media.queue_outbox (
  job_id uuid PRIMARY KEY REFERENCES media.jobs(id) ON DELETE CASCADE,
  sent_at timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX media_outbox_pending_idx ON media.queue_outbox (next_attempt_at) WHERE sent_at IS NULL;

CREATE TABLE media.worker_control (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  draining boolean NOT NULL DEFAULT false,
  power_requested_at timestamptz
);
INSERT INTO media.worker_control DEFAULT VALUES;

ALTER TABLE media.playables
  ADD COLUMN legacy_manifest_path text,
  ADD COLUMN legacy_published boolean NOT NULL DEFAULT false,
  ADD CHECK (NOT legacy_published OR legacy_manifest_path IS NOT NULL);

CREATE VIEW media.published_playables AS
SELECT p.id, p.added_at, p.metadata, t.id AS title_id, t.slug AS title_slug, t.name AS title_name,
       e.id AS episode_id, e.name AS episode_name, e.synopsis AS episode_synopsis,
       e.number AS episode_number, s.number AS season_number,
       COALESCE(j.result->>'manifestPath', p.legacy_manifest_path) AS manifest_path,
       (jsonb_strip_nulls(jsonb_build_object('artwork', t.metadata->>'artwork')) ||
         p.metadata || COALESCE(j.result, '{}'::jsonb)) - 'manifestPath' AS info
FROM media.playables p
LEFT JOIN media.jobs j ON j.id = p.published_job_id
LEFT JOIN media.episodes e ON e.id = p.episode_id
LEFT JOIN media.seasons s ON s.id = e.season_id
LEFT JOIN media.titles t ON t.id = COALESCE(p.title_id, s.title_id)
WHERE (j.id IS NOT NULL OR p.legacy_published)
  AND (t.published_at IS NOT NULL OR (p.title_id IS NULL AND p.episode_id IS NULL));
