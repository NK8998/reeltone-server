import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Database } from '../auth/db.js';

type Title = {
  id: string;
  slug: string;
  name: string;
  kind: string;
  metadata: { genres?: string[]; artwork?: string; backdrop?: string } & Record<string, unknown>;
  added_at: Date;
};
type Playable = {
  id: string;
  added_at: Date;
  title_id: string | null;
  title_slug: string | null;
  title_name: string | null;
  episode_id: string | null;
  episode_name: string | null;
  episode_synopsis: string | null;
  episode_number: number | null;
  season_number: number | null;
  info: Record<string, unknown>;
  manifest_path: string;
};

const featuredSlugs = ['the-quiet-tide', 'northbound', 'after-the-orbit'];
const featuredFilmSlugs = ['northbound', 'after-the-orbit', 'ember-line', 'the-quiet-tide', 'blackwater', 'signal-lost', 'flight-path'];
const collections = [
  {
    slug: 'featured-films', name: 'Featured Films', description: 'A handpicked selection of stories to settle into.',
    filter: (title: Title) => featuredFilmSlugs.includes(title.slug),
  },
  {
    slug: 'recently-added', name: 'Recently Added', description: 'The latest arrivals in the ReelTone catalog.',
    filter: () => true,
  },
  {
    slug: 'independent-cinema', name: 'Independent Cinema', description: 'Personal stories and distinctive voices.',
    filter: (title: Title) => title.metadata.genres?.includes('Independent'),
  },
  {
    slug: 'animation', name: 'Animation', description: 'Stories drawn in worlds of their own.',
    filter: (title: Title) => title.kind === 'animation' || title.metadata.genres?.includes('Animation'),
  },
  {
    slug: 'documentaries', name: 'Documentaries', description: 'Curious looks at the real world.',
    filter: (title: Title) => title.kind === 'documentary',
  },
  {
    slug: 'short-films', name: 'Short Films', description: 'Small films with a lasting impression.',
    filter: (title: Title) => title.kind === 'short',
  },
];

export function playbackUrl(path: string) {
  const account = process.env.AZURE_MEDIA_PLAYBACK_ACCOUNT || process.env.AZURE_MEDIA_ACCOUNT;
  const container = process.env.AZURE_MEDIA_PLAYBACK_CONTAINER || 'playback';
  const base = (process.env.MEDIA_PLAYBACK_BASE_URL || (account && `https://${account}.blob.core.windows.net/${container}`))?.replace(/\/+$/, '');
  return base ? `${base}/${path.split('/').map(encodeURIComponent).join('/')}` : null;
}

function titleSummary(title: Title) {
  return {
    synopsis: '', genres: [], artwork: '', ...title.metadata,
    id: title.id, slug: title.slug, name: title.name, kind: title.kind, addedAt: title.added_at,
  };
}

function asset(row: Playable) {
  return {
    artwork: '', encodings: [], ...row.info, id: row.id, addedAt: row.added_at,
    manifestUrl: playbackUrl(row.manifest_path),
  };
}

function queryText(input: unknown) {
  return typeof input === 'string' ? input.trim().slice(0, 160) : '';
}

const titleOrder = 'added_at DESC, id';

@Injectable()
export class StreamCatalog {
  constructor(@Inject(Database) private readonly db: Database) {}

  async titles(input: Record<string, unknown>) {
    const limit = Math.min(100, Math.max(1, Number(queryText(input.limit)) || 30));
    const offset = Math.max(0, Math.min(1000000, Number(queryText(input.offset)) || 0));
    const term = queryText(input.q).toLowerCase();
    const format = queryText(input.format);
    const genre = queryText(input.genre);
    const year = queryText(input.year);
    const language = queryText(input.language);
    const sort = queryText(input.sort);
    const order = sort === 'title' ? 'lower(name), id'
      : sort === 'year' ? `(metadata->>'year')::int DESC NULLS LAST, ${titleOrder}`
        : term ? `CASE WHEN lower(name) = $1 THEN 0 WHEN strpos(lower(name), $1) > 0 THEN 1 ELSE 2 END, ${titleOrder}`
          : titleOrder;

    const titles = this.db.query<Title>(
      `SELECT id, slug, name, kind, metadata, added_at FROM media.titles
       WHERE published_at IS NOT NULL
         AND ($1 = '' OR NOT EXISTS (SELECT 1 FROM regexp_split_to_table($1, '[[:space:]]+') AS word
           WHERE strpos(lower(concat_ws(' ', name, metadata->>'year', metadata->>'synopsis', metadata->>'director',
             metadata->>'language', metadata->>'genres', metadata->>'cast')), word) = 0))
         AND ($2 = '' OR kind = $2 OR ($2 = 'animation' AND metadata->'genres' ? 'Animation'))
         AND ($3 = '' OR metadata->'genres' ? $3)
         AND ($4 = '' OR metadata->>'year' = $4)
         AND ($5 = '' OR metadata->>'language' = $5)
       ORDER BY ${order} LIMIT $6 OFFSET $7`,
      [term, format, genre, year, language, Math.floor(limit) + 1, Math.floor(offset)],
    );
    const [{ rows }, { rows: [filters] }] = await Promise.all([titles, this.db.query(
      `WITH published AS (SELECT metadata FROM media.titles WHERE published_at IS NOT NULL)
       SELECT ARRAY(SELECT DISTINCT jsonb_array_elements_text(metadata->'genres') AS genre
                    FROM published ORDER BY genre) AS genres,
              ARRAY(SELECT DISTINCT (metadata->>'year')::int AS year FROM published
                    WHERE metadata ? 'year' ORDER BY year DESC) AS years,
              ARRAY(SELECT DISTINCT metadata->>'language' AS language FROM published
                    WHERE metadata ? 'language' ORDER BY language) AS languages`,
    )]);
    const items = rows.slice(0, Math.floor(limit));
    return {
      items: await this.summaries(items),
      filters,
      nextOffset: rows.length > items.length ? Math.floor(offset) + items.length : null,
    };
  }

  async title(slug: string) {
    const { rows: [title] } = await this.db.query<Title>(
      'SELECT * FROM media.titles WHERE slug = $1 AND published_at IS NOT NULL', [slug],
    );
    if (!title) throw new NotFoundException('Title not found');
    const [{ rows: playables }, { rows: series }, { rows: related }] = await Promise.all([
      this.db.query<Playable>(
        `SELECT * FROM media.published_playables WHERE title_id = $1
         ORDER BY season_number, episode_number`, [title.id],
      ),
      this.db.query(
        `SELECT s.slug, s.name, s.artwork, st.position FROM media.series_titles st
         JOIN media.series s ON s.id = st.series_id WHERE st.title_id = $1 ORDER BY s.name`, [title.id],
      ),
      this.db.query<Title>(
        `WITH scored AS (
           SELECT *, (kind = $2)::int + 2 * (SELECT count(DISTINCT genre)
             FROM jsonb_array_elements_text(metadata->'genres') AS genre WHERE genre = ANY($3::text[])) AS score
           FROM media.titles WHERE published_at IS NOT NULL AND id <> $1
         ) SELECT * FROM scored WHERE score > 0 ORDER BY score DESC, added_at DESC, id LIMIT 6`,
        [title.id, title.kind, title.metadata.genres ?? []],
      ),
    ]);
    const seasons = new Map<number, { id: string; number: number; name: string; synopsis: string; asset: ReturnType<typeof asset> }[]>();
    for (const row of playables) {
      if (row.season_number === null || !row.episode_id) continue;
      const episodes = seasons.get(row.season_number) ?? [];
      episodes.push({
        id: row.episode_id, number: row.episode_number!, name: row.episode_name!,
        synopsis: row.episode_synopsis!, asset: asset(row),
      });
      seasons.set(row.season_number, episodes);
    }
    return {
      ...titleSummary(title), series, related: await this.summaries(related),
      asset: title.kind !== 'series' && playables[0] ? asset(playables[0]) : undefined,
      seasons: title.kind === 'series' ? Array.from(seasons, ([number, episodes]) => ({ number, episodes })) : undefined,
    };
  }

  async videos() {
    const { rows } = await this.db.query<Playable>(
      'SELECT * FROM media.published_playables ORDER BY added_at DESC, id',
    );
    return rows.map(asset);
  }

  async video(id: string) {
    const { rows: [row] } = await this.db.query<Playable>('SELECT * FROM media.published_playables WHERE id = $1', [id]);
    if (!row) throw new NotFoundException('Video not found');
    const next = row.episode_id && (await this.db.query<{ id: string; name: string }>(
      `SELECT id, episode_name AS name FROM media.published_playables
       WHERE title_id = $1 AND (season_number, episode_number) > ($2, $3)
       ORDER BY season_number, episode_number LIMIT 1`,
      [row.title_id, row.season_number, row.episode_number],
    )).rows[0];
    return {
      ...asset(row),
      title: row.title_id ? { id: row.title_id, slug: row.title_slug, name: row.title_name } : undefined,
      season: row.season_number ?? undefined,
      episode: row.episode_id ? { id: row.episode_id, number: row.episode_number, name: row.episode_name,
        synopsis: row.episode_synopsis } : undefined,
      next: next || undefined,
    };
  }

  async series(slug: string) {
    const { rows: [series] } = await this.db.query(
      `SELECT s.slug, s.name, s.description, s.artwork FROM media.series s
       WHERE s.slug = $1 AND EXISTS (SELECT 1 FROM media.series_titles st JOIN media.titles t ON t.id = st.title_id
         WHERE st.series_id = s.id AND t.published_at IS NOT NULL)`, [slug],
    );
    if (!series) throw new NotFoundException('Series not found');
    const { rows: titles } = await this.db.query<Title>(
      `SELECT t.* FROM media.series_titles st JOIN media.series s ON s.id = st.series_id
       JOIN media.titles t ON t.id = st.title_id WHERE s.slug = $1 AND t.published_at IS NOT NULL
       ORDER BY st.position`, [slug],
    );
    return { ...series, titles: await this.summaries(titles) };
  }

  private async summaries(titles: Title[]) {
    if (!titles.length) return [];
    const { rows } = await this.db.query<Playable>(
      `SELECT DISTINCT ON (title_id) * FROM media.published_playables WHERE title_id = ANY($1::uuid[])
       ORDER BY title_id, season_number, episode_number`, [titles.map((title) => title.id)],
    );
    const playables = new Map(rows.map((row) => [row.title_id, asset(row)]));
    return titles.map((title) => ({ ...titleSummary(title), playable: playables.get(title.id) }));
  }

  private async publishedTitles() {
    return (await this.db.query<Title>(
      `SELECT * FROM media.titles WHERE published_at IS NOT NULL ORDER BY ${titleOrder}`,
    )).rows;
  }

  private collectionTitles(collection: typeof collections[number], titles: Title[]) {
    const selected = titles.filter(collection.filter);
    if (collection.slug === 'featured-films') {
      selected.sort((a, b) => featuredFilmSlugs.indexOf(a.slug) - featuredFilmSlugs.indexOf(b.slug));
    }
    return selected;
  }

  async collection(slug: string) {
    const collection = collections.find((item) => item.slug === slug);
    if (!collection) throw new NotFoundException('Collection not found');
    const titles = this.collectionTitles(collection, await this.publishedTitles());
    return { slug, name: collection.name, description: collection.description, titles: await this.summaries(titles) };
  }

  async home() {
    const titles = await this.publishedTitles();
    const bySlug = new Map(titles.map((title) => [title.slug, title]));
    const editorial = featuredSlugs.flatMap((slug) => bySlug.get(slug) ?? []);
    const featured = editorial.length ? editorial : titles.slice(0, 3);
    const rails = collections.filter((collection) => collection.slug !== 'short-films').map((collection) => ({
      slug: collection.slug, name: collection.name, titles: this.collectionTitles(collection, titles).slice(0, 12),
    })).filter((rail) => rail.titles.length);
    const unique = Array.from(new Set([...featured, ...rails.flatMap((rail) => rail.titles)]));
    const summaries = new Map((await this.summaries(unique)).map((title) => [title.id, title]));
    return {
      featured: featured.map((title) => ({
        title: summaries.get(title.id), backdrop: title.metadata.backdrop ?? title.metadata.artwork,
      })),
      rails: rails.map((rail) => ({ ...rail, titles: rail.titles.map((title) => summaries.get(title.id)) })),
    };
  }
}
