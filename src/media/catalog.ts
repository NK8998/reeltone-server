import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { type PoolClient, type QueryResult } from 'pg';
import { Database } from '../auth/db.js';
import { artwork, integer, invalid, list, object, slug, text, titleKind, titleMetadata, uuid } from './input.js';

function found<T>(value: T | undefined, name: string): T {
  if (!value) throw new NotFoundException(`${name} not found`);
  return value;
}

function created<T>(result: QueryResult & { rows: T[] }, message: string): T {
  if (!result.rowCount) throw new ConflictException(message);
  return result.rows[0];
}

type TitleRow = {
  id: string;
  slug: string;
  name: string;
  kind: string;
  metadata: Record<string, unknown>;
  added_at: Date;
  published_at: Date | null;
};

type SeriesRow = { id: string; slug: string; name: string; description: string; artwork: string | null };

@Injectable()
export class StudioCatalog {
  constructor(@Inject(Database) private readonly db: Database) {}

  async titles() {
    const { rows } = await this.db.query<TitleRow>('SELECT * FROM media.titles ORDER BY added_at DESC, id');
    return rows;
  }

  async title(id: string) {
    const [{ rows }, series, playables] = await Promise.all([
      this.db.query<TitleRow>('SELECT * FROM media.titles WHERE id = $1', [id]),
      this.db.query(
        `SELECT s.*, st.position FROM media.series_titles st JOIN media.series s ON s.id = st.series_id
         WHERE st.title_id = $1 ORDER BY s.name`, [id],
      ),
      this.db.query(
        `SELECT p.id, p.ready_job_id, p.published_job_id, p.legacy_published,
           (p.legacy_manifest_path IS NOT NULL) AS legacy_ready, s.id AS season_id, s.number AS season_number,
           e.id AS episode_id, e.number AS episode_number, e.name, e.synopsis,
           job.id AS job_id, job.status AS job_status
         FROM media.playables p
         LEFT JOIN media.episodes e ON e.id = p.episode_id
         LEFT JOIN media.seasons s ON s.id = e.season_id
         LEFT JOIN LATERAL (
           SELECT id, status FROM media.jobs WHERE playable_id = p.id ORDER BY created_at DESC LIMIT 1
         ) job ON true
         WHERE p.title_id = $1 OR s.title_id = $1 ORDER BY s.number, e.number`, [id],
      ),
    ]);
    const { rows: seasons } = await this.db.query(
      'SELECT id, number FROM media.seasons WHERE title_id = $1 ORDER BY number', [id],
    );
    return { ...found(rows[0], 'Title'), series: series.rows, seasons, playables: playables.rows };
  }

  async createTitle(input: unknown) {
    const data = object(input);
    const kind = titleKind(data.kind);
    const values = [slug(data.slug), text(data.name, 'name', 200), kind, titleMetadata(data)];
    return this.db.transaction(async (client) => {
      const title = created(await client.query<TitleRow>(
        `INSERT INTO media.titles (slug, name, kind, metadata) VALUES ($1, $2, $3, $4)
         ON CONFLICT (slug) DO NOTHING RETURNING *`, values,
      ), 'Title slug already exists');
      const playable = kind === 'series' ? undefined : (await client.query<{ id: string }>(
        'INSERT INTO media.playables (title_id) VALUES ($1) RETURNING id', [title.id],
      )).rows[0];
      return { ...title, playableId: playable?.id };
    });
  }

  async editTitle(id: string, input: unknown) {
    const data = object(input);
    const name = data.name === undefined ? null : text(data.name, 'name', 200);
    const { rows } = await this.db.query<TitleRow>(
      `UPDATE media.titles SET name = COALESCE($2, name), metadata = jsonb_strip_nulls(metadata || $3)
       WHERE id = $1 RETURNING *`, [id, name, titleMetadata(data)],
    );
    return found(rows[0], 'Title');
  }

  async createSeason(titleId: string, input: unknown) {
    const number = integer(object(input).number, 'season number', 1, 1000);
    const { rows } = await this.db.query<TitleRow>('SELECT kind FROM media.titles WHERE id = $1', [titleId]);
    if (found(rows[0], 'Title').kind !== 'series') invalid('Seasons belong to TV shows');
    return created(await this.db.query(
      `INSERT INTO media.seasons (title_id, number) VALUES ($1, $2)
       ON CONFLICT (title_id, number) DO NOTHING RETURNING id, number`, [titleId, number],
    ), 'Season already exists');
  }

  async createEpisode(seasonId: string, input: unknown) {
    const data = object(input);
    const values = [seasonId, integer(data.number, 'episode number', 1, 10000),
      text(data.name, 'name', 200), text(data.synopsis ?? '', 'synopsis', 5000, true)];
    return this.db.transaction(async (client) => {
      const season = await client.query('SELECT id FROM media.seasons WHERE id = $1', [seasonId]);
      found(season.rows[0], 'Season');
      const episode = created(await client.query<{ id: string }>(
        `INSERT INTO media.episodes (season_id, number, name, synopsis) VALUES ($1, $2, $3, $4)
         ON CONFLICT (season_id, number) DO NOTHING RETURNING *`, values,
      ), 'Episode already exists');
      const { rows: [playable] } = await client.query<{ id: string }>(
        'INSERT INTO media.playables (episode_id) VALUES ($1) RETURNING id', [episode.id],
      );
      return { ...episode, playableId: playable.id };
    });
  }

  async editEpisode(id: string, input: unknown) {
    const data = object(input);
    const name = data.name === undefined ? null : text(data.name, 'name', 200);
    const synopsis = data.synopsis === undefined ? null : text(data.synopsis, 'synopsis', 5000, true);
    const { rows } = await this.db.query(
      `UPDATE media.episodes SET name = COALESCE($2, name), synopsis = COALESCE($3, synopsis)
       WHERE id = $1 RETURNING *`, [id, name, synopsis],
    );
    return found(rows[0], 'Episode');
  }

  async publishTitle(id: string) {
    return this.db.transaction(async (client) => {
      const { rows } = await client.query<TitleRow>('SELECT * FROM media.titles WHERE id = $1 FOR UPDATE', [id]);
      const title = found(rows[0], 'Title');
      if (title.kind === 'series') {
        const { rowCount } = await client.query(
          `SELECT 1 FROM media.playables p JOIN media.episodes e ON e.id = p.episode_id
           JOIN media.seasons s ON s.id = e.season_id
           WHERE s.title_id = $1 AND (p.published_job_id IS NOT NULL OR p.legacy_published) LIMIT 1`, [id],
        );
        if (!rowCount) throw new ConflictException('Publish a ready episode before publishing the TV show');
      } else {
        await this.publishPlayable(client, 'title_id', id);
      }
      const result = await client.query<TitleRow>(
        'UPDATE media.titles SET published_at = COALESCE(published_at, now()) WHERE id = $1 RETURNING *', [id],
      );
      return result.rows[0];
    });
  }

  async unpublishTitle(id: string) {
    const { rows } = await this.db.query<TitleRow>(
      'UPDATE media.titles SET published_at = NULL WHERE id = $1 RETURNING *', [id],
    );
    return found(rows[0], 'Title');
  }

  publishEpisode(id: string) {
    return this.db.transaction(async (client) => {
      await this.lockEpisodeTitle(client, id);
      return this.publishPlayable(client, 'episode_id', id);
    });
  }

  unpublishEpisode(id: string) {
    return this.db.transaction(async (client) => {
      const titleId = await this.lockEpisodeTitle(client, id);
      const { rows } = await client.query<{ id: string }>(
        `UPDATE media.playables SET published_job_id = NULL, legacy_published = false
         WHERE episode_id = $1 RETURNING id`, [id],
      );
      await client.query(
        `UPDATE media.titles t SET published_at = NULL WHERE t.id = $1 AND NOT EXISTS (
           SELECT 1 FROM media.seasons s JOIN media.episodes e ON e.season_id = s.id
           JOIN media.playables p ON p.episode_id = e.id
           WHERE s.title_id = t.id AND (p.published_job_id IS NOT NULL OR p.legacy_published)
         )`, [titleId],
      );
      return { playableId: found(rows[0], 'Playable').id, publishedJobId: null };
    });
  }

  private async lockEpisodeTitle(client: PoolClient, id: string) {
    const { rows } = await client.query<{ id: string }>(
      `SELECT t.id FROM media.titles t JOIN media.seasons s ON s.title_id = t.id
       JOIN media.episodes e ON e.season_id = s.id WHERE e.id = $1 FOR UPDATE OF t`, [id],
    );
    return found(rows[0], 'Episode').id;
  }

  private async publishPlayable(client: PoolClient, column: 'title_id' | 'episode_id', id: string) {
    const { rows } = await client.query<{ id: string; ready_job_id: string | null; legacy_manifest_path: string | null }>(
      `SELECT id, ready_job_id, legacy_manifest_path FROM media.playables WHERE ${column} = $1 FOR UPDATE`, [id],
    );
    const playable = found(rows[0], 'Playable');
    if (!playable.ready_job_id && !playable.legacy_manifest_path) {
      throw new ConflictException('A ready playback asset is required');
    }
    await client.query(
      'UPDATE media.playables SET published_job_id = ready_job_id, legacy_published = ready_job_id IS NULL WHERE id = $1',
      [playable.id],
    );
    return { playableId: playable.id, publishedJobId: playable.ready_job_id };
  }

  async listSeries() {
    return (await this.db.query<SeriesRow>('SELECT * FROM media.series ORDER BY name, id')).rows;
  }

  async getSeries(id: string) {
    const [series, members] = await Promise.all([
      this.db.query<SeriesRow>('SELECT * FROM media.series WHERE id = $1', [id]),
      this.db.query(
        `SELECT t.id, t.slug, t.name, t.kind, t.published_at, st.position
         FROM media.series_titles st JOIN media.titles t ON t.id = st.title_id
         WHERE st.series_id = $1 ORDER BY st.position`, [id],
      ),
    ]);
    return { ...found(series.rows[0], 'Series'), titles: members.rows };
  }

  async createSeries(input: unknown) {
    const data = object(input);
    return created(await this.db.query<SeriesRow>(
      `INSERT INTO media.series (slug, name, description, artwork) VALUES ($1, $2, $3, $4)
       ON CONFLICT (slug) DO NOTHING RETURNING *`,
      [slug(data.slug), text(data.name, 'name', 200), text(data.description ?? '', 'description', 5000, true),
        data.artwork == null ? null : artwork(data.artwork)],
    ), 'Series slug already exists');
  }

  async editSeries(id: string, input: unknown) {
    const data = object(input);
    const { rows } = await this.db.query<SeriesRow>(
      `UPDATE media.series SET name = COALESCE($2, name), description = COALESCE($3, description),
         artwork = CASE WHEN $4 THEN $5 ELSE artwork END WHERE id = $1 RETURNING *`,
      [id, data.name === undefined ? null : text(data.name, 'name', 200),
        data.description === undefined ? null : text(data.description, 'description', 5000, true),
        Object.hasOwn(data, 'artwork'), data.artwork == null ? null : artwork(data.artwork)],
    );
    return found(rows[0], 'Series');
  }

  async replaceSeriesTitles(id: string, input: unknown) {
    const ids = list(object(input).titleIds, 'titleIds', 500, (value) => uuid(value, 'title id'));
    if (new Set(ids).size !== ids.length) invalid('Series titles must be unique');
    await this.db.transaction(async (client) => {
      const series = await client.query('SELECT id FROM media.series WHERE id = $1 FOR UPDATE', [id]);
      found(series.rows[0], 'Series');
      const titles = await client.query('SELECT id FROM media.titles WHERE id = ANY($1::uuid[]) FOR KEY SHARE', [ids]);
      if (titles.rowCount !== ids.length) invalid('One or more titles do not exist');
      await client.query('DELETE FROM media.series_titles WHERE series_id = $1', [id]);
      await client.query(
        `INSERT INTO media.series_titles (series_id, title_id, position)
         SELECT $1, title_id, position FROM unnest($2::uuid[]) WITH ORDINALITY AS members(title_id, position)`,
        [id, ids],
      );
    });
    return this.getSeries(id);
  }
}
