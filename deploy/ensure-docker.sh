#!/usr/bin/env bash
set -euo pipefail

install_packages() {
  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=120 install -y --no-install-recommends --no-remove "$@"
}

add_docker_repository() (
  . /etc/os-release
  if [[ ${ID:-} != ubuntu && ${ID:-} != debian ]]; then
    echo 'Automatic Docker installation requires Ubuntu or Debian.' >&2
    exit 1
  fi
  local suite=${UBUNTU_CODENAME:-${VERSION_CODENAME:-}}
  if [[ -z $suite ]]; then
    echo 'Could not identify the OS release for the Docker package repository.' >&2
    exit 1
  fi

  if grep -qE '^[[:space:]]*[^#[:space:]].*https?://download\.docker\.com/linux/' \
    /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources 2>/dev/null; then
    echo 'The configured Docker APT repository does not provide the required packages. Check its release and architecture.' >&2
    exit 1
  fi

  install_packages ca-certificates curl
  local repo="https://download.docker.com/linux/$ID"
  local keyring=/etc/apt/keyrings/reeltone-docker.asc
  local scratch
  scratch=$(mktemp -d)
  trap 'rm -f -- "$scratch/docker.asc" "$scratch/docker.sources"; rmdir -- "$scratch"' EXIT
  curl --fail --silent --show-error --location --proto '=https' \
    --retry 3 --connect-timeout 15 --max-time 60 "$repo/gpg" -o "$scratch/docker.asc"
  cat > "$scratch/docker.sources" <<EOF
Types: deb
URIs: $repo
Suites: $suite
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: $keyring
EOF
  install -d -m 0755 /etc/apt/keyrings
  install -m 0644 "$scratch/docker.asc" "$keyring"
  install -m 0644 "$scratch/docker.sources" /etc/apt/sources.list.d/reeltone-docker.sources
  apt-get -o Acquire::Retries=3 update
)

engine_missing=0
packages=()
if ! command -v docker >/dev/null || { ! command -v dockerd >/dev/null && ! docker info >/dev/null 2>&1; }; then
  engine_missing=1
  packages=(docker-ce docker-ce-cli containerd.io docker-compose-plugin)
elif ! docker compose version >/dev/null 2>&1; then
  packages=(docker-compose-plugin)
fi

if (( ${#packages[@]} )); then
  if ! command -v apt-get >/dev/null || ! command -v apt-cache >/dev/null; then
    echo 'Automatic Docker installation requires APT on Ubuntu or Debian.' >&2
    exit 1
  fi
  echo 'Installing Docker packages required for deployment.'
  apt-get -o Acquire::Retries=3 update
  for package in "${packages[@]}"; do
    if ! apt-cache show --no-all-versions "$package" >/dev/null 2>&1; then
      add_docker_repository
      break
    fi
  done
  install_packages "${packages[@]}"
fi

if (( engine_missing )) || ! docker info >/dev/null 2>&1; then
  systemctl enable --now docker
fi
docker info >/dev/null
docker compose version
