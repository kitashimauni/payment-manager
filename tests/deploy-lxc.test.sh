#!/usr/bin/env bash
# A hermetic deployment smoke test: no real GitHub, Docker, or PostgreSQL.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fixtures="$(mktemp -d)"
trap 'rm -rf "$fixtures"' EXIT

fail() {
  printf 'Deployment test failed: %s\n' "$*" >&2
  exit 1
}

make_fixture() {
  local name="$1"
  local root="$fixtures/$name"
  mkdir -p "$root/scripts" "$root/bin"
  cp "$repo_root/deploy.sh" "$root/deploy.sh"
  chmod +x "$root/deploy.sh"
  printf 'APP_IMAGE_TAG=oldcommit\nPOSTGRES_DB=unused\n' > "$root/.env.docker"

  # The fixture git command never accesses a remote or changes source files.
  printf '%s\n' '#!/usr/bin/env bash' \
    'case "$*" in' \
    '  "branch --show-current") echo main ;;' \
    '  "status --porcelain") ;;' \
    '  "pull --ff-only") printf "pull\\n" >> "$DEPLOY_TEST_LOG" ;;' \
    '  "rev-parse --short HEAD") echo 123abcd ;;' \
    '  *) exit 99 ;;' \
    'esac' > "$root/bin/git"

  # Record the order and interpolation tag, with controllable failures.
  printf '%s\n' '#!/usr/bin/env bash' \
    'printf "docker %s [tag=%s]\\n" "$*" "${APP_IMAGE_TAG:-}" >> "$DEPLOY_TEST_LOG"' \
    'case "$*" in' \
    '  "compose --env-file .env.docker build app migrate scheduler") stage=build ;;' \
    '  "compose --env-file .env.docker run --rm migrate") stage=migrate ;;' \
    '  "compose --env-file .env.docker up -d --no-build --wait app scheduler") stage=start ;;' \
    '  "compose --env-file .env.docker run --rm scheduler node scripts/run-recurring-scheduler.mjs --once") stage=scheduler ;;' \
    '  "compose --env-file .env.docker ps") grep -qx "APP_IMAGE_TAG=oldcommit" .env.docker || exit 43; stage=other ;;' \
    '  *) stage=other ;;' \
    'esac' \
    '[[ "${DEPLOY_FAIL_STAGE:-}" != "$stage" ]] || exit 42' > "$root/bin/docker"

  printf '%s\n' '#!/usr/bin/env bash' \
    'printf "backup\\n" >> "$DEPLOY_TEST_LOG"' \
    '[[ "${DEPLOY_FAIL_STAGE:-}" != backup ]] || exit 42' > "$root/scripts/backup-postgres.sh"
  chmod +x "$root/bin/git" "$root/bin/docker"
  printf '%s\n' "$root"
}

run_deploy() {
  local root="$1"
  shift
  DEPLOY_TEST_LOG="$root/log" PATH="$root/bin:$PATH" "$root/deploy.sh" "$@" > "$root/output" 2>&1
}

dry_root="$(make_fixture dry)"
run_deploy "$dry_root" --dry-run || fail 'dry run must succeed'
[[ ! -f "$dry_root/log" ]] || fail 'dry run invoked an external command'
grep -qx 'APP_IMAGE_TAG=oldcommit' "$dry_root/.env.docker" || fail 'dry run edited the tag'

success_root="$(make_fixture success)"
run_deploy "$success_root" || fail 'successful deployment failed'
grep -qx 'APP_IMAGE_TAG=123abcd' "$success_root/.env.docker" || fail 'tag was not persisted after success'
grep -qx 'pull' "$success_root/log" || fail 'default deployment did not fetch main'
grep -Fq 'docker compose --env-file .env.docker build app migrate scheduler [tag=123abcd]' "$success_root/log" || fail 'build did not use new tag'
grep -Fq 'docker compose --env-file .env.docker up -d --no-build --wait app scheduler [tag=123abcd]' "$success_root/log" || fail 'app and scheduler were not started'
grep -Fq 'docker compose --env-file .env.docker run --rm scheduler node scripts/run-recurring-scheduler.mjs --once [tag=123abcd]' "$success_root/log" || fail 'scheduler tick was not verified'
[[ "$(grep -n '^backup$' "$success_root/log" | cut -d: -f1)" -lt "$(grep -n 'docker compose --env-file .env.docker stop app scheduler' "$success_root/log" | cut -d: -f1)" ]] || fail 'backup did not precede downtime'
[[ "$(grep -n 'docker compose --env-file .env.docker up -d --no-build --wait app scheduler' "$success_root/log" | cut -d: -f1)" -lt "$(grep -n 'docker compose --env-file .env.docker run --rm scheduler node scripts/run-recurring-scheduler.mjs --once' "$success_root/log" | cut -d: -f1)" ]] || fail 'scheduler verification did not follow startup'

for stage in build backup migrate start scheduler; do
  root="$(make_fixture "fail-$stage")"
  if DEPLOY_FAIL_STAGE="$stage" run_deploy "$root" --no-pull; then
    fail "$stage failure was ignored"
  fi
  grep -qx 'APP_IMAGE_TAG=oldcommit' "$root/.env.docker" || fail "$stage failure persisted new tag"
  case "$stage" in
    build)
      ! grep -q '^backup$' "$root/log" || fail 'backup executed after build failure'
      ;;
    backup)
      ! grep -q 'docker compose --env-file .env.docker stop app scheduler' "$root/log" || fail 'services stopped after backup failure'
      ;;
    migrate)
      ! grep -q 'docker compose --env-file .env.docker up -d --no-build --wait app scheduler' "$root/log" || fail 'app started after migration failure'
      ;;
    scheduler)
      ! grep -q 'docker compose --env-file .env.docker ps' "$root/log" || fail 'final status ran after scheduler failure'
      ! grep -q 'Deployment complete:' "$root/output" || fail 'deployment reported success after scheduler failure'
      ;;
  esac
done

printf 'Deployment smoke tests passed.\n'
