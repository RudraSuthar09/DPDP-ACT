#!/usr/bin/env bash
# Production deployment for the single EC2 server.
#
# Installed by hand at /home/ubuntu/deploy/deploy-production.sh (README
# section 15); changing this repository copy does NOT update the server.
# ci.yml runs it through SSM as: sudo -u ubuntu -H <this script> <commit-sha>
#
#   deploy-production.sh <40-char commit sha>   deploy that release from ECR
#   deploy-production.sh rollback               put the :previous images back
#
# Added to the original process (nothing else changed):
#   - one lock, /run/lock/dpdp-deploy.lock, held for the whole run. Only this
#     script takes it, so it never nests: never wrap the script in flock.
#   - automatic image cleanup before the pull and after a healthy deploy;
#   - a disk-space check sized from the real images and database;
#   - :previous is set ONLY from healthy, consistent running containers, so
#     a broken release never becomes the rollback. With no safe rollback the
#     run stops before production is changed.
# Never: delete volumes, database data or backups; restore a backup.
set -euo pipefail

REGION=ap-southeast-2
REGISTRY=160895053784.dkr.ecr.ap-southeast-2.amazonaws.com
WORKDIR="${WORKDIR:-/home/ubuntu}"
COMPOSE_FILE="${COMPOSE_FILE:-/home/ubuntu/docker-compose.prod.yml}"
BACKUP_DIR="${BACKUP_DIR:-/home/ubuntu/backups}"
LOCK="${LOCK:-/run/lock/dpdp-deploy.lock}"
API_HEALTH_URL="${API_HEALTH_URL:-https://api.hhgoa.work/health}"
APP_HEALTH_URL="${APP_HEALTH_URL:-https://app.hhgoa.work}"
MIN_FREE_MB="${MIN_FREE_MB:-3072}"  # floor; the real need is computed below
HEADROOM_MB="${HEADROOM_MB:-1024}"  # left free for PostgreSQL WAL, logs and the OS
HEALTH_TRIES="${HEALTH_TRIES:-30}"  # x HEALTH_DELAY seconds
HEALTH_DELAY="${HEALTH_DELAY:-5}"

usage() {
  echo "usage: $0 <40-character lowercase commit sha> | rollback" >&2
  exit 2
}
[[ $# -eq 1 ]] || usage
if [[ "$1" == rollback ]]; then
  MODE=rollback TAG=
elif [[ "$1" =~ ^[0-9a-f]{40}$ ]]; then
  MODE=deploy TAG="$1"
else
  usage
fi
cd "$WORKDIR"

log() { echo "[$(date -u +%H:%M:%S)] $*"; }
compose() { docker compose -f "$COMPOSE_FILE" "$@"; }
up() { compose up -d --no-build; }
image_id() { docker image inspect --format '{{.Id}}' "$1" 2>/dev/null || true; }
image_mb() { # size of a local image in MB, 0 if unknown
  local b
  b=$(docker image inspect --format '{{.Size}}' "$1" 2>/dev/null || echo 0)
  echo $((b / 1048576))
}
service_image() { # image ID of a service's running container, empty if none
  local c
  c=$(compose ps -q "$1" 2>/dev/null | head -n 1 || true)
  [[ -n "$c" ]] && docker inspect --format '{{.Image}}' "$c" 2>/dev/null || true
}
free_mb() { df -Pm / | awk 'NR == 2 {print $4}'; }
healthy() {
  curl -fsS --max-time 10 -o /dev/null "$API_HEALTH_URL" &&
    curl -fsS --max-time 10 -o /dev/null "$APP_HEALTH_URL"
}
wait_healthy() {
  local i
  for ((i = 1; i <= HEALTH_TRIES; i++)); do
    healthy && return 0
    sleep "$HEALTH_DELAY"
  done
  return 1
}
disk_report() {
  log "Disk usage $1:"
  df -h / | sed 's/^/    /'
  docker system df | sed 's/^/    /'
}
# The running containers must be the expected release, worker included.
running_is() { # <backend-id> <frontend-id>
  local be fe wk
  be=$(service_image backend)
  wk=$(service_image worker)
  fe=$(service_image frontend)
  [[ "$be" == "$1" && "$wk" == "$1" && "$fe" == "$2" ]]
}

# Remove dpdp images nothing needs. Keeps every image used by a container,
# dpdp-*:prod, dpdp-*:previous and the release being deployed. Never -f.
cleanup_images() {
  local keep list ref id removed=0
  keep=$({
    docker ps -aq | xargs -r docker inspect --format '{{.Image}}'
    for ref in dpdp-backend:prod dpdp-backend:previous dpdp-frontend:prod dpdp-frontend:previous; do
      image_id "$ref"
    done
    if [[ -n "$TAG" ]]; then
      image_id "$REGISTRY/dpdp-backend:$TAG"
      image_id "$REGISTRY/dpdp-frontend:$TAG"
    fi
  } | sed '/^$/d' | sort -u)
  [[ -n "$keep" ]] || return 1 # never guess: no protected set means no cleanup
  list=$(docker images --no-trunc --format '{{.Repository}}:{{.Tag}} {{.ID}}') || return 1
  while read -r ref id; do
    [[ "$ref" =~ (^|/)(dpdp-backend|dpdp-frontend):[^:/]+$ && "$ref" != *'<none>'* ]] || continue
    grep -qxF "$id" <<<"$keep" && continue
    if docker rmi "$ref" >/dev/null; then
      log "Removed image $ref"
      removed=$((removed + 1))
    else
      log "Could not remove $ref, left in place."
    fi
  done <<<"$list"
  docker image prune -f >/dev/null || true # dangling layers only
  log "Removed $removed obsolete image tag(s) and dangling layers."
}

# Point :prod at the given images and recreate the containers. Returns
# non-zero instead of exiting, so callers decide what happens next.
switch_to() { # <backend-id> <frontend-id>
  docker image tag "$1" dpdp-backend:prod || return 1
  docker image tag "$2" dpdp-frontend:prod || return 1
  up || return 1
  wait_healthy || return 1
  running_is "$1" "$2"
}

# ---- one lock for the whole run ------------------------------------------
if ! { [[ -e "$LOCK" ]] || : >"$LOCK"; } 2>/dev/null || [[ ! -r "$LOCK" ]]; then
  echo "Cannot create or read the lock file $LOCK as $(id -un). Nothing was changed." >&2
  exit 1
fi
exec 9<"$LOCK"
if ! flock -w 300 9; then
  echo "Another deployment or rollback holds $LOCK. Nothing was changed." >&2
  exit 1
fi
log "Deployment lock acquired."

if [[ "$MODE" == rollback ]]; then
  prev_be=$(image_id dpdp-backend:previous)
  prev_fe=$(image_id dpdp-frontend:previous)
  if [[ -z "$prev_be" || -z "$prev_fe" ]]; then
    echo "No :previous images to roll back to. Nothing was changed." >&2
    exit 1
  fi
  log "Rolling back to backend ${prev_be:7:12}, frontend ${prev_fe:7:12}."
  if switch_to "$prev_be" "$prev_fe"; then
    log "Rollback healthy."
    exit 0
  fi
  echo "Rollback finished but production is not healthy." >&2
  exit 1
fi

# ---- 1. what is really running --------------------------------------------
run_be=$(service_image backend)
run_wk=$(service_image worker)
run_fe=$(service_image frontend)
prod_be=$(image_id dpdp-backend:prod)
prod_fe=$(image_id dpdp-frontend:prod)
consistent=no
if [[ -n "$run_be" && -n "$run_fe" && "$run_wk" == "$run_be" ]]; then
  consistent=yes
else
  log "Running containers are incomplete or inconsistent (worker must use the backend image)."
fi
[[ "$prod_be" == "$run_be" && "$prod_fe" == "$run_fe" ]] ||
  log "Note: the :prod tags differ from the running containers; the running containers are used."
was_healthy=no
[[ "$consistent" == yes ]] && healthy && was_healthy=yes
log "Deploying $TAG. Running release healthy and consistent: $was_healthy."

# ---- 2. make room, then check it is enough ---------------------------------
disk_report "before cleanup"
cleanup_images || log "Image cleanup skipped or incomplete; the space check below decides."
disk_report "after cleanup"
db_mb=$(compose exec -T postgres sh -c \
  'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "select pg_database_size(current_database()) / 1048576"' |
  tr -d '[:space:]')
[[ "$db_mb" =~ ^[0-9]+$ ]] || {
  echo "Could not read the database size. Nothing was changed." >&2
  exit 1
}
# A pull needs the compressed download plus the unpacked image; the running
# release's unpacked size is the estimate, doubled as an upper bound (shared
# layers only make the real need smaller). The backup is at most the database
# size (-Fc compresses).
img_mb=$(($(image_mb "$run_be") + $(image_mb "$run_fe")))
need=$((2 * img_mb + db_mb + HEADROOM_MB))
((need < MIN_FREE_MB)) && need=$MIN_FREE_MB
free=$(free_mb)
log "Space: ${free} MB free; need ${need} MB (images 2 x ${img_mb}, database ${db_mb}, headroom ${HEADROOM_MB})."
if ((free < need)); then
  echo "Not enough free disk space. Deployment stopped; production was not changed." >&2
  exit 1
fi

# ---- 3. pull ---------------------------------------------------------------
aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "$REGISTRY" >/dev/null
docker pull "$REGISTRY/dpdp-backend:$TAG"
docker pull "$REGISTRY/dpdp-frontend:$TAG"
new_be=$(image_id "$REGISTRY/dpdp-backend:$TAG")
new_fe=$(image_id "$REGISTRY/dpdp-frontend:$TAG")

# ---- 4. decide the rollback before production changes ----------------------
prev_be=$(image_id dpdp-backend:previous)
prev_fe=$(image_id dpdp-frontend:previous)
set_previous=no
if [[ "$was_healthy" == yes ]]; then
  if [[ "$new_be" == "$run_be" && "$new_fe" == "$run_fe" && -n "$prev_be" && -n "$prev_fe" ]]; then
    log "$TAG is already running: the existing :previous is kept."
  else
    set_previous=yes # the healthy running release becomes the rollback
  fi
elif [[ -n "$prev_be" && -n "$prev_fe" ]]; then
  log "Running release is not healthy: the existing :previous is kept as the rollback."
else
  echo "No safe rollback: production is not healthy and there are no :previous images. Deployment stopped; production was not changed." >&2
  exit 1
fi

# ---- 5. database backup (full database, verified) -------------------------
free=$(free_mb)
if ((free < db_mb + HEADROOM_MB)); then
  echo "Only ${free} MB free after the pull; the backup needs ${db_mb} MB plus ${HEADROOM_MB} MB headroom. Deployment stopped; production was not changed." >&2
  exit 1
fi
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
backup="$BACKUP_DIR/pre-deploy-$STAMP.dump"
compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' >"$backup"
test -s "$backup"
compose exec -T postgres pg_restore --list <"$backup" >/dev/null
log "Database backup verified: $backup ($(du -h "$backup" | cut -f1))."

# ---- 6. rollback tags, then the release ------------------------------------
if [[ "$set_previous" == yes ]]; then
  docker image tag "$run_be" dpdp-backend:previous
  docker image tag "$run_fe" dpdp-frontend:previous
  log "Rollback images: :previous = the healthy running containers (backend ${run_be:7:12}, frontend ${run_fe:7:12})."
fi
docker image tag "$new_be" dpdp-backend:prod
docker image tag "$new_fe" dpdp-frontend:prod

if ! compose --profile tools run --rm migrate; then
  # Containers were not touched: point :prod back at what was there.
  docker image tag "${prod_be:-$run_be}" dpdp-backend:prod || true
  docker image tag "${prod_fe:-$run_fe}" dpdp-frontend:prod || true
  echo "Migrations failed. The running release was left in place. No database backup was restored; if needed, restore $backup by hand (README section 16)." >&2
  exit 1
fi

# ---- 7. switch and verify; any failure goes to the rollback ---------------
if up && wait_healthy && running_is "$new_be" "$new_fe"; then
  log "Release $TAG is healthy; backend, worker and frontend run the new images."
else
  log "Deployment of $TAG failed (compose up, health check or container images). Restoring :previous."
  if switch_to "$(image_id dpdp-backend:previous)" "$(image_id dpdp-frontend:previous)"; then
    log "Previous release restored and healthy."
  else
    log "Previous release restored but NOT healthy: check now."
  fi
  echo "Deployment of $TAG failed. No database backup was restored; if this release migrated the database, decide on restoring $backup by hand (README section 16)." >&2
  exit 1
fi

# ---- 8. clean up after a healthy release (never fails the deploy) ---------
cleanup_images || log "WARNING: post-deploy image cleanup failed; the next deployment retries it."
disk_report "after deployment" || true
log "Deployment complete."
