# ReelTone media

Apply `npm run migration:deploy` after building the server. It adds the media schema to the server PostgreSQL database. A title with kind `series` represents a TV show in the existing Stream contract. The `media.series` table groups titles, and `media.series_titles` orders its members. A movie or an episode gets a stable playable ID when it is created.

## Azure setup

- Create an Azure Storage queue named `transcode` and a private Blob container named `originals`. Allow Studio's browser origin to upload to Blob Storage through CORS.
- Set up the playback Blob container and enable browser access to DASH manifests and segments from the Stream origin. Use public blob reads for this public-viewing release, preferably in a separate playback account. Publication controls catalog visibility. A public media URL remains accessible to anyone who already has it. Signed or entitlement-based playback requires authorization for both manifests and segments.
- Give the server VM managed identity Storage Blob Delegator at the source account, Storage Blob Data Contributor on originals, Storage Blob Data Reader on playback, and Storage Queue Data Message Sender on the queue. Give the worker identity Storage Blob Data Reader on originals, Storage Blob Data Contributor on playback, and permission to receive, renew visibility, and delete queue messages. Visibility renewal requires the `messages/write` data action.
- Set `AZURE_TRANSCODER_VM_ID` and grant the server identity VM instance-view, start, and deallocate permissions scoped to that VM. Set up the worker to start at boot. The server reconciles expired job leases, dispatches queued work, and checks that an idle VM reaches `PowerState/deallocated`.
- Register Studio with ReelTone Auth and set `STUDIO_OIDC_CLIENT_ID`. Grant editors access with `INSERT INTO media.editors (account_id) VALUES ('<ReelTone account UUID>');`. Studio's server calls the Studio API with its ReelTone access token.
- Register an Entra API audience for the worker with v2 access tokens. Set `AZURE_WORKER_TENANT_ID`, `AZURE_WORKER_AUDIENCE`, and `AZURE_WORKER_OBJECT_ID` to the tenant ID, accepted token audience, and worker identity's principal object ID. The worker sends an Entra bearer token for that API.

## Studio

Routes use the `/api/studio` prefix. Create a title with `POST /titles` using `slug`, `name`, and `kind`, plus optional metadata such as `synopsis`, `year`, `runtime` in minutes, `genres`, `language`, `director`, `cast`, `rating`, `advisory`, `credits`, `artwork`, and `backdrop`. List, read, or edit through `GET /titles`, `GET /titles/:id`, and `PATCH /titles/:id`. `GET /titles/:id` includes playables, seasons, series membership, and latest job status.

- For a TV show, use `POST /titles/:id/seasons` with `number`, then `POST /seasons/:id/episodes` with `number`, `name`, and optionally `synopsis`. Edit with `PATCH /episodes/:id`.
- Use `GET /series`, `GET /series/:id`, `POST /series`, and `PATCH /series/:id` for groups. `PUT /series/:id/titles` replaces membership with the ordered `{ "titleIds": [...] }` list. Titles can belong to multiple series.
- `POST /playables/:id/uploads` accepts `filename` and `byteLength`, and returns `id`, `uploadUrl`, and `expiresAt`. Upload directly to the signed block blob, then call `POST /uploads/:id/complete`. Use `POST /uploads/:id/renew` to renew an unfinished upload. Poll `GET /jobs/:id` for `queued`, `running`, `ready`, or `failed`. Explicitly retry a failed job with `POST /jobs/:id/retry`.
- Use `POST /titles/:id/publish` and `POST /titles/:id/unpublish` to control catalog visibility. For a TV show, first publish a ready episode with `POST /episodes/:id/publish`. Use `POST /episodes/:id/unpublish` to withdraw an episode. Withdrawing the last published episode also withdraws the show. A replacement encode becomes live when Studio publishes it.

## Stream

Routes use the `/api/stream` prefix. `GET /home` returns featured titles and rails. `GET /titles` accepts `q`, `format`, `genre`, `year`, `language`, `sort`, `offset`, and `limit`. `GET /titles/:slug` returns full metadata and published episodes. `GET /collections/:slug` returns a browse collection, while `GET /series/:slug` returns a group's published titles in Studio order. `GET /videos` and `GET /videos/:id` resolve published playable IDs. The detail endpoint includes the manifest URL and any episode and next-episode context.

## Transcoder

Each Storage Queue message is JSON containing `jobId`. Consume a single message at a time.

1. Call `POST /api/internal/transcode/jobs/:id/claim` with the Azure bearer token. For `disposition: "work"`, use the returned `source.url` with the required `If-Match` ETag, and write assets under `output.url`. For `"delete"`, acknowledge the message. For `"retry"`, release it after a delay.
2. Renew the Storage Queue message visibility and call `POST .../:id/heartbeat` with `attemptId` and a percentage `progress` from 0 to 99, at least once per minute. Use the latest queue pop receipt when settling. If the worker loses its attempt, stop processing it.
3. Upload DASH segments and `manifest.mpd` with content type `application/dash+xml`. Call `POST .../:id/complete` with `attemptId` and `encodings` containing `width`, `height`, and `tag` for each rendition. Optional fields are `artwork`, `runtime` in minutes, `introEnd`, and `recapEnd` in seconds. For a failed attempt, call `POST .../:id/fail` with `attemptId`, `error`, and optional `retryable: false`. Acknowledge after the server accepts completion or failure. Retryable failures are scheduled by the server, up to three attempts per job.

## Import an existing catalog

Run `npm run media:import` from a workspace containing the Stream checkout. The importer preserves existing slugs and playable IDs and creates drafts from Stream's editorial metadata. The source CSV's media URLs are omitted. To register migrated Azure packages, provide a JSON file mapping playable IDs to blob paths in the Azure playback container. Verify each copied DASH package plays from Azure, including all its segments, before using `--publish`.

```sh
npm run media:import -- --stream-dir ../reeltone-stream --packages ./azure-packages.json --publish
```

## Local verification

Point PostgreSQL's standard `PG*` environment variables at an empty database named `reeltone_media_test` and run `npm run test:media`. The test applies migrations, starts the NestJS server, and exercises authorization, publication, queue retries, and VM control with simulated Azure calls.
