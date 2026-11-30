#!/usr/bin/env bash
# Update an existing Proxmox LXC / Docker Compose installation safely.
# This script never removes containers, images, or database volumes.
set -Eeuo pipefail
umask 077

cd "$(dirname "${BASH_SOURCE[0]}")"

usage() {
  printf 'Usage: %s [--dry-run] [--no-pull]\n' "$0"
  printf '  --dry-run  Show the deployment plan without changing files or services.\n'
  printf '  --no-pull  Deploy the current local main commit without fetching.\n'
}

dry_run=false
no_pull=false
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=true ;;
    --no-pull) no_pull=true ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

phase="preflight"
on_exit() {
  local code=$?
  if (( code != 0 )); then
    printf '\nDeployment stopped during %s (exit %s).\n' "$phase" "$code" >&2
    printf 'Do not delete the database volume or blindly revert a migration.\n' >&2
    printf 'Inspect logs and the verified backup before retrying or rolling back.\n' >&2
    printf 'The persistent APP_IMAGE_TAG was not changed unless deployment completed.\n' >&2
  fi
}
trap on_exit EXIT

command -v git >/dev/null || die 'git is required'
if ! "$dry_run"; then
  command -v docker >/dev/null || die 'Docker Compose is required'
fi
[[ -f .env.docker ]] || die 'Missing .env.docker; configure the existing installation first'
[[ "$(git branch --show-current)" == "main" ]] || die 'Switch to the main branch before deploying'
[[ -z "$(git status --porcelain)" ]] || die 'Git worktree is not clean; review local changes before deploying'

tag_lines="$(awk '/^APP_IMAGE_TAG=/{count++} END {print count+0}' .env.docker)"
[[ "$tag_lines" == 1 ]] || die 'Expected exactly one APP_IMAGE_TAG= line in .env.docker'
previous_tag="$(sed -n 's/^APP_IMAGE_TAG=//p' .env.docker)"

if "$dry_run"; then
  printf 'Dry run: no git pull, Docker operation, database backup or file edit will run.\n'
  printf 'Current commit: %s; configured image tag: %s\n' "$(git rev-parse --short HEAD)" "$previous_tag"
  printf 'Plan: pull main (unless --no-pull), build app/migrate/scheduler, wait for db,\n'
  printf '      verify a PostgreSQL backup, stop app/scheduler, migrate, restart with --wait,\n'
  printf '      run one scheduler tick, and save the commit tag only after successful checks.\n'
  exit 0
fi

if ! "$no_pull"; then
  phase="git pull"
  git pull --ff-only
fi

new_tag="$(git rev-parse --short HEAD)"
[[ "$new_tag" =~ ^[[:xdigit:]]{7,40}$ ]] || die 'Unable to determine a commit-based image tag'
# Shell variables take priority over --env-file for Compose interpolation.
# Keep the previous tag on disk until the new app is healthy.
export APP_IMAGE_TAG="$new_tag"
printf 'Deploying commit %s (previous tag: %s).\n' "$new_tag" "$previous_tag"

phase="Compose validation"
docker compose --env-file .env.docker config -q

phase="building images"
docker compose --env-file .env.docker build app migrate scheduler

phase="database readiness"
docker compose --env-file .env.docker up -d --wait db

phase="verified database backup"
bash scripts/backup-postgres.sh .env.docker

# After this point, a failure may require a deliberate operator recovery.
# Never restart the old app automatically against a potentially newer schema.
phase="stopping application services"
docker compose --env-file .env.docker stop app scheduler

phase="database migration"
docker compose --env-file .env.docker run --rm migrate

phase="starting application services"
docker compose --env-file .env.docker up -d --no-build --wait app scheduler

# The long-running scheduler logs DB failures and retries without exiting.
# A successful `up --wait` alone therefore does not prove that its job works.
# This one-shot tick exits nonzero on processing failure and is safe to retry:
# per-user DB locks and occurrence uniqueness prevent duplicate payments.
phase="scheduler one-shot verification"
docker compose --env-file .env.docker run --rm scheduler node scripts/run-recurring-scheduler.mjs --once

phase="final status"
docker compose --env-file .env.docker ps

phase="persisting image tag"
sed -i "s/^APP_IMAGE_TAG=.*/APP_IMAGE_TAG=${new_tag}/" .env.docker

printf '\nDeployment complete: %s.\n' "$new_tag"
printf 'Inspect scheduler logs with: docker compose --env-file .env.docker logs --tail=100 scheduler\n'
