import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parse } from 'csv-parse/sync';
import { Database } from '../dist/auth/db.js';
import { MediaAzure } from '../dist/media/azure.js';

const { values } = parseArgs({
  options: {
    'stream-dir': { type: 'string', default: '../reeltone-stream' },
    packages: { type: 'string' },
    publish: { type: 'boolean' },
  },
});
const directory = resolve(values['stream-dir']);
const { editorial } = await import(pathToFileURL(resolve(directory, 'src/features/catalog/editorial.ts')).href);
const csv = await readFile(resolve(directory, 'data/mock_data.csv'), 'utf8');
const assets = new Map(parse(csv, { columns: true, bom: true, skip_empty_lines: true })
  .map((row) => [row.video_id, row]));
const packages = values.packages ? JSON.parse(await readFile(values.packages, 'utf8')) : {};
if (!packages || typeof packages !== 'object' || Array.isArray(packages)) throw new Error('Expected a JSON map of playable IDs to Azure blob paths');
if (values.publish && !values.packages) throw new Error('--publish requires --packages');
const azure = new MediaAzure();
for (const [id, path] of Object.entries(packages)) {
  if (!assets.has(id)) throw new Error(`Unknown playable ID ${id}`);
  if (typeof path !== 'string' || !path.endsWith('.mpd') ||
      path.split('/').some((part) => !/^[\w.-]+$/.test(part) || part === '.' || part === '..')) {
    throw new Error(`Invalid Azure manifest blob path for ${id}`);
  }
  const manifest = await azure.manifestProperties(path);
  if (!manifest.contentLength || manifest.contentType?.split(';')[0] !== 'application/dash+xml') {
    throw new Error(`Set a nonempty application/dash+xml manifest for ${id}`);
  }
}

function addedAt(row) {
  return new Date(row.created_at.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'));
}

function optionalSeconds(value) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

const db = new Database();
const imported = new Set();
async function importPlayable(client, { id, titleId, episodeId, artwork, runtime }) {
  const row = assets.get(id);
  if (!row) throw new Error(`Catalog playable ${id} is missing from the asset export`);
  const metadata = {
    artwork: artwork ?? `/artwork/${id}.jpg`, encodings: JSON.parse(row.resolutions), runtime,
    introEnd: optionalSeconds(row.intro_end_seconds), recapEnd: optionalSeconds(row.recap_end_seconds),
  };
  const result = await client.query(
    `INSERT INTO media.playables AS p (id, title_id, episode_id, added_at, metadata, legacy_manifest_path)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (id) DO UPDATE
     SET legacy_manifest_path = COALESCE(EXCLUDED.legacy_manifest_path, p.legacy_manifest_path)
     WHERE p.title_id IS NOT DISTINCT FROM EXCLUDED.title_id
       AND p.episode_id IS NOT DISTINCT FROM EXCLUDED.episode_id`,
    [id, titleId ?? null, episodeId ?? null, addedAt(row), metadata, packages[id] ?? null],
  );
  if (!result.rowCount) throw new Error(`Catalog playable ${id} already belongs to another title or episode`);
  imported.add(id);
}

try {
  await db.transaction(async (client) => {
    for (const { id, slug, name, kind, artwork, seasons, ...metadata } of editorial) {
      const poster = artwork ?? `/artwork/${id}.jpg`;
      const { rows: [title] } = await client.query(
        `INSERT INTO media.titles (slug, name, kind, metadata, added_at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug RETURNING id, kind`,
        [slug, name, kind, { ...metadata, artwork: poster,
          backdrop: slug === 'the-quiet-tide' ? '/artwork/editorial-quiet-tide.jpg' : undefined }, addedAt(assets.get(id))],
      );
      if (title.kind !== kind) throw new Error(`Existing title ${slug} has a different kind`);
      if (!seasons) {
        await importPlayable(client, { id, titleId: title.id, artwork: poster, runtime: metadata.runtime });
        continue;
      }
      for (const { number, episodes } of seasons) {
        const { rows: [season] } = await client.query(
          `INSERT INTO media.seasons (title_id, number) VALUES ($1, $2)
           ON CONFLICT (title_id, number) DO UPDATE SET number = EXCLUDED.number RETURNING id`, [title.id, number],
        );
        for (const [index, episode] of episodes.entries()) {
          const { rows: [record] } = await client.query(
            `INSERT INTO media.episodes (season_id, number, name, synopsis) VALUES ($1, $2, $3, $4)
             ON CONFLICT (season_id, number) DO UPDATE SET number = EXCLUDED.number RETURNING id`,
            [season.id, index + 1, episode.name, episode.synopsis],
          );
          await importPlayable(client, { ...episode, episodeId: record.id });
        }
      }
    }
    for (const id of assets.keys()) {
      if (!imported.has(id)) await importPlayable(client, { id });
    }
    if (values.publish) {
      const { rows: playables } = await client.query(
        `UPDATE media.playables SET legacy_published = true
         WHERE id = ANY($1::text[]) AND published_job_id IS NULL AND NOT legacy_published
         RETURNING title_id, episode_id`, [Object.keys(packages)],
      );
      await client.query(
        `UPDATE media.titles t SET published_at = COALESCE(published_at, now()) WHERE t.id = ANY($1::uuid[])
           OR t.id IN (SELECT s.title_id FROM media.seasons s
             JOIN media.episodes e ON e.season_id = s.id WHERE e.id = ANY($2::uuid[]))`,
        [playables.flatMap((row) => row.title_id ?? []), playables.flatMap((row) => row.episode_id ?? [])],
      );
    }
  });
  console.log(`Imported ${editorial.length} titles and ${imported.size} playable IDs`);
} finally {
  await db.end();
}
