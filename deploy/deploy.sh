#!/usr/bin/env bash
set -euo pipefail

release_dir=$(cd -- "$(dirname -- "$0")" && pwd)
deploy_dir=/opt/reeltone-backend
domain=server.reeltone.online
image=${1:?Expected the Docker Hub release digest}
hub_user=${2:?Expected the Docker Hub username}
tls_email=${3:-}
run_migrations=${4:-true}
nginx_site=/etc/nginx/conf.d/reeltone-backend.conf
cert_dir="/etc/letsencrypt/live/$domain"

[[ $image =~ ^[a-z0-9][a-z0-9_-]*/[a-z0-9][a-z0-9._-]*@sha256:[a-f0-9]{64}$ ]]
[[ $hub_user =~ ^[a-z0-9][a-z0-9_-]*$ ]]
[[ $run_migrations == true || $run_migrations == false ]]
if [[ -n $tls_email && ! $tls_email =~ ^[A-Za-z0-9_.+_-]+@[A-Za-z0-9.-]+$ ]]; then
  echo "Set a valid CERTBOT_EMAIL for certificate issuance." >&2
  exit 1
fi

install -d -m 0700 "$deploy_dir"
exec 9>"$deploy_dir/deploy.lock"
flock 9

if [[ ! -s $deploy_dir/.env && ! -s $release_dir/initial.env ]]; then
  echo "Add $deploy_dir/.env or set REELTONE_PRODUCTION_ENV for this first deploy." >&2
  exit 1
fi

if [[ ! -s $cert_dir/fullchain.pem || ! -s $cert_dir/privkey.pem ]]; then
  if [[ -z $tls_email ]]; then
    echo "Set CERTBOT_EMAIL to issue the first TLS certificate for $domain." >&2
    exit 1
  fi
fi

bash "$release_dir/ensure-docker.sh"

if [[ -s $release_dir/initial.env ]]; then
  if [[ ! -s $deploy_dir/.env ]]; then
    install -m 0600 "$release_dir/initial.env" "$deploy_dir/.env"
  elif [[ ! -s $deploy_dir/release.env ]]; then
    postgres_volumes=$(docker volume ls --quiet --filter name=reeltone-backend_postgres-data)
    if [[ -z $postgres_volumes ]]; then
      install -m 0600 "$release_dir/initial.env" "$deploy_dir/.env"
    fi
  fi
fi

export SERVER_IMAGE="$image"
compose=(docker compose --env-file "$deploy_dir/.env" -f "$deploy_dir/compose.yml")
for file in compose.yml provision.sql; do
  install -m 0644 "$release_dir/$file" "$deploy_dir/$file"
done
"${compose[@]}" config -q

IFS= read -r hub_token || true
if [[ -n ${hub_token:-} ]]; then
  (
    export DOCKER_CONFIG
    DOCKER_CONFIG=$(mktemp -d)
    trap 'rm -f -- "$DOCKER_CONFIG/config.json"; rmdir -- "$DOCKER_CONFIG"' EXIT
    printf '%s\n' "$hub_token" | docker login --username "$hub_user" --password-stdin
    docker pull "$image"
  )
  unset hub_token
else
  docker pull "$image"
fi
"${compose[@]}" run --rm --no-deps server node --input-type=module -e '
  const { loadReviewsConfig, reviewsEnabled } = await import("./dist/reviews/config.js");
  if (reviewsEnabled) loadReviewsConfig();
'
if ! docker volume inspect reeltone-backend_postgres-data >/dev/null 2>&1; then
  if [[ $run_migrations == false ]]; then
    echo 'Database maintenance is required to provision a new PostgreSQL volume.' >&2
    exit 1
  fi
  echo "Initializing the PostgreSQL volume."
fi
"${compose[@]}" up -d --wait --wait-timeout 120 postgres
if [[ $run_migrations == true ]]; then
  "${compose[@]}" run --rm --no-deps provision-db
  "${compose[@]}" run --rm --no-deps migrate-auth
  "${compose[@]}" run --rm --no-deps migrate-reviews
else
  echo 'Skipping database provisioning and migrations for this deployment.'
fi

previous_container=$("${compose[@]}" ps -aq server)
previous_image=
if [[ -n $previous_container ]]; then
  previous_image=$(docker inspect --format '{{.Config.Image}}' "$previous_container")
fi
if ! "${compose[@]}" up -d --no-deps --wait --wait-timeout 120 server; then
  if [[ -n $previous_image && $previous_image != "$image" ]]; then
    echo "Server health check failed. Restoring the previous server image." >&2
    SERVER_IMAGE="$previous_image" "${compose[@]}" up -d --no-deps --wait --wait-timeout 120 server
  fi
  exit 1
fi

packages=()
if ! command -v curl >/dev/null; then packages+=(curl); fi
if ! command -v nginx >/dev/null; then packages+=(nginx); fi
if [[ ! -s $cert_dir/fullchain.pem || ! -s $cert_dir/privkey.pem ]] && ! command -v certbot >/dev/null; then
  packages+=(certbot)
fi
if (( ${#packages[@]} )); then
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${packages[@]}"
fi

configure_nginx() {
  local tls=$1 result
  if [[ -e $nginx_site ]] && ! grep -qFx '# Managed by ReelTone deployment.' "$nginx_site"; then
    echo "Existing Nginx configuration at $nginx_site needs to be reconciled." >&2
    return 1
  fi
  if [[ -e $nginx_site ]]; then
    cp -p "$nginx_site" "$release_dir/nginx.previous"
  fi
  cat "$release_dir/nginx-http.conf" > "$release_dir/nginx.next"
  if [[ $tls == yes ]]; then
    cat "$release_dir/nginx-https.conf" >> "$release_dir/nginx.next"
  fi
  install -m 0644 "$release_dir/nginx.next" "$nginx_site"
  if ! result=$(nginx -t 2>&1) || [[ $result == *"conflicting server name \"$domain\""* ]]; then
    if [[ -f $release_dir/nginx.previous ]]; then
      mv -f "$release_dir/nginx.previous" "$nginx_site"
    else
      rm -f -- "$nginx_site"
    fi
    printf '%s\n' "$result" >&2
    return 1
  fi
  systemctl enable --now nginx
  systemctl reload nginx
  rm -f -- "$release_dir/nginx.previous"
}

if [[ ! -s $cert_dir/fullchain.pem || ! -s $cert_dir/privkey.pem ]]; then
  install -d -m 0755 /var/lib/reeltone-acme
  configure_nginx no
  certbot certonly --webroot -w /var/lib/reeltone-acme --non-interactive --agree-tos \
    --email "$tls_email" --cert-name "$domain" -d "$domain"
fi
configure_nginx yes

if command -v certbot >/dev/null && [[ -f /etc/letsencrypt/renewal/$domain.conf ]]; then
  renewal_hook=/etc/letsencrypt/renewal-hooks/deploy/reeltone-nginx
  if [[ ! -e $renewal_hook ]]; then
    install -d -m 0755 "$(dirname "$renewal_hook")"
    cat > "$renewal_hook" <<'HOOK'
#!/bin/sh
nginx -t && systemctl reload nginx
HOOK
    chmod 0755 "$renewal_hook"
  fi
  if systemctl cat certbot.timer >/dev/null 2>&1; then
    systemctl enable --now certbot.timer
  fi
fi

curl --fail --silent --show-error --max-time 10 --resolve "$domain:443:127.0.0.1" "https://$domain/readyz"
printf '\nSERVER_IMAGE=%s\n' "$image" > "$deploy_dir/release.env"
