# Deploy the backend to Azure

Run **Deploy ReelTone server** manually from the server repository's GitHub Actions tab. The workflow builds the production Docker image on the runner, pushes a commit-tagged image to Docker Hub, and deploys its digest over SSH. The VM runs the NestJS API, PostgreSQL 17, and Nginx. The Vercel frontends continue to run on Vercel.

## First release

1. Use a supported Ubuntu or Debian Linux VM with systemd and a deployment user that can use non-interactive `sudo`. The deployment installs Docker Engine and the Compose plugin from Docker's APT repository when needed. It also installs Nginx and Certbot if needed.
2. Point `server.reeltone.online` at the server VM's public IP. Allow the deployment runner to reach SSH and allow TCP ports 80 and 443 for the public endpoint and certificate challenges. Compose publishes the API on the VM's loopback port 3000. PostgreSQL is reachable on the Docker database network.
3. Fill out [production.env.example](production.env.example) and paste the whole file into the GitHub secret `REELTONE_PRODUCTION_ENV` for the first deployment, or provision `/opt/reeltone-backend/.env` on the VM with root-only permissions. A first deployment that fails before creating the PostgreSQL volume can retry with the corrected GitHub secret. After the volume exists, make configuration changes on the VM and keep the database passwords and OIDC signing keys stable across deploys.
4. Configure the Vercel projects using the settings below. Allow the Stream and Studio origins in Azure Blob CORS as needed for upload and playback. The Reviews API is enabled by default and requires `TMDB_API_KEY` in production.

### Server environment

Use the same `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, and `SMTP_PASS` format as the local `.env`. Leave `SMTP_URL` blank to use those fields and set `MAIL_FROM` to a sender verified by your SMTP provider. For a fresh issuer, use `npm run keys:generate` in a checkout without `.keys/oidc.json`. Paste the full private JSON into the single-quoted `AUTH_JWKS` field. The workflow uploads the `.env`, so the local `AUTH_JWKS_FILE` path is unavailable on the VM.

Compose supplies the production `AUTH_ISSUER`, `HOST`, `PORT`, and PostgreSQL connection fields. Leave `OIDC_CLIENTS='[]'` when deploying Stream, Studio, and Reviews. If using Google or GitHub sign-in, supply both credentials for that provider and configure the HTTPS callback listed in the template.

### Production sign-in

The deployment registers these confidential clients from the `*_ORIGIN`, `*_OIDC_CLIENT_ID`, and `*_OIDC_CLIENT_SECRET` settings in the VM environment. Each secret must be at least 32 bytes. An existing entry with the same client ID in `OIDC_CLIENTS` can supply its existing secret and redirect URIs. The deployment also accepts legacy Reviews credentials from `AUTH_CLIENT_ID` and `AUTH_CLIENT_SECRET`. It checks the registration and Reviews API settings before running database migrations.

| Vercel project | Production origin | Default client ID | Registered callback |
| --- | --- | --- | --- |
| Stream | `STREAM_ORIGIN=https://stream.reeltone.online` | `STREAM_OIDC_CLIENT_ID=stream` | `https://stream.reeltone.online/api/auth/callback` |
| Studio | `STUDIO_ORIGIN=https://studio.reeltone.online` | `STUDIO_OIDC_CLIENT_ID=studio` | `https://studio.reeltone.online/api/auth/callback` |
| Reviews | `REVIEWS_ORIGIN=https://reviews.reeltone.online` | `REVIEWS_OIDC_CLIENT_ID=reviews` | `https://reviews.reeltone.online/api/reeltone/auth/callback` |

In each Vercel project, match the corresponding origin, OIDC client ID, and client secret from the server environment. Set `STREAM_AUTH_ISSUER`, `STUDIO_AUTH_ISSUER`, or `REVIEWS_AUTH_ISSUER` to `https://server.reeltone.online`. Generate a separate session secret for each project and set its `STREAM_SESSION_SECRET`, `STUDIO_SESSION_SECRET`, or `REVIEWS_SESSION_SECRET` there.

For Stream and Studio, set `REELTONE_SERVER_URL` to `https://server.reeltone.online`. For Reviews, set `NEXT_PUBLIC_SITE_URL` to the Reviews origin and `REVIEWS_BACKEND_URL` to `https://server.reeltone.online/reviews`. Reviews forwards its ReelTone access token from Vercel and the API validates it against the issuer.

`server.reeltone.online` hosts the OpenID provider. If `reeltone.online` later hosts its own sign-in flow, register that application's exact HTTPS callback as a separate client.

### First Studio administrator

Apply the Auth migration using the workflow’s database maintenance option before deploying the Studio admin UI. On the VM, promote an existing active ReelTone account by its verified email.

```bash
sudo docker exec reeltone-backend-server-1 node dist/admin/bootstrap.js --email you@example.com
```

Sign in to Studio with that account and open **Manage users** from the account menu. The bootstrap command is for the initial admin. After that, manage roles in Studio.

### GitHub production environment

| Variable | Purpose |
| --- | --- |
| `DOCKERHUB_USERNAME` | Docker Hub user and image namespace |
| `DOCKERHUB_REPOSITORY` | Repository name, defaults to `reeltone-server` |
| `VM_SSH_HOST`, `VM_SSH_USER` | Backend VM address and SSH user |
| `VM_SSH_PORT` | Optional, defaults to 22 |
| `VM_PLATFORM` | Optional, defaults to `linux/amd64`. Use `linux/arm64` for an Arm VM |
| `CERTBOT_EMAIL` | Contact email for the first certificate |

| Secret | Purpose |
| --- | --- |
| `DOCKERHUB_TOKEN` | Docker Hub token with push access to the repository |
| `DOCKERHUB_PULL_TOKEN` | Optional read token for the VM when the image is private |
| `VM_SSH_PRIVATE_KEY` | SSH key for the deployment account |
| `VM_SSH_KNOWN_HOSTS` | Verified host key entry for the VM, including the port for a nonstandard port |
| `REELTONE_PRODUCTION_ENV` | First-deploy environment, including retries before PostgreSQL is provisioned |

The project uses the `reeltone-backend_postgres-data` Docker volume. The first release creates it and provisions the databases. Later releases reuse it and apply pending migrations before replacing the API container. Keep Docker's volume data on persistent disk and back up both databases. On the 1 GB VM, the deployment sets PostgreSQL shared buffers to 64 MB and bounds Node's old-space heap. Observe memory while testing real Auth and API traffic.

The deployment installs a managed Nginx site for `server.reeltone.online`, serves or obtains its TLS certificate, and checks the local HTTPS proxy. GitHub Actions also checks the public health endpoint and OIDC issuer after the SSH step.

The server container logs HTTP requests and OpenID events in production. On the VM, use `sudo docker logs --since 15m --follow reeltone-backend-server-1`. For a Reviews sign-in failure, search the Reviews Vercel runtime logs for `reviews.signin_failed`. When present, `backendRequestId` matches the server log's `requestId`.

The provisioning and migration services use the `maintenance` Compose profile. A plain `docker compose up` starts the app and PostgreSQL. The workflow explicitly runs the one-shot services by default. For an app-only release on an already provisioned VM, clear **Run database provisioning and migrations** when dispatching the workflow.

## Queue and transcoder access

Create the `transcode` queue in the Azure Storage account in **South Africa North**. Use the same account and queue name in both applications. The queue endpoint is `https://<account>.queue.core.windows.net/transcode`. Each VM authenticates directly to Azure with its own managed identity.

| Identity | Azure permissions |
| --- | --- |
| Server VM | **Storage Queue Data Message Sender** scoped to `transcode`. Assign Blob permissions for direct upload grants and playback checks. Allow start, instance-view, and deallocate operations on the worker VM. |
| Transcoder VM | **Storage Queue Data Contributor** scoped to `transcode` covers receive, visibility renewal, and deletion. A custom role can limit this to the required message actions. Give it Blob read access to originals and write access to playback. |

Set `AZURE_MEDIA_ACCOUNT`, `AZURE_MEDIA_QUEUE`, and `AZURE_TRANSCODER_VM_ID` on the server. Set the worker's queue endpoint and configure its managed identity to obtain tokens for the server's Entra worker API audience. The worker service starts on boot, reads one job, renews visibility while processing, and deletes the message after the API accepts its result. The server starts the worker VM for runnable jobs and deallocates it when it is idle.

If Storage network access is restricted, allow both VM subnets through the Storage firewall or configure a queue private endpoint and private DNS reachable from both VNets. Check Blob connectivity separately so browser uploads and playback can reach their delivery endpoints.

See the [media API contract](../streaming/README.md) for Blob role assignments, worker tokens, and upload and completion endpoints.
