#!/usr/bin/env bash
# backup.sh - Postgres dump + Qdrant snapshot for the warranty platform.
#
# Usage (from Deployed/backend, on the host that runs docker compose):
#   ./scripts/backup.sh                      # writes to ./backups (or $BACKUP_DIR)
#   BACKUP_DIR=/home/ubuntu/backups KEEP_DAYS=14 ./scripts/backup.sh
#   BACKUP_S3_URI=s3://my-backup-bucket/warranty ./scripts/backup.sh   # also copies off-host
#
# What it does:
#   1. pg_dump -Fc of the "warranty" database (inside the warranty-postgres container)
#   2. a snapshot of every Qdrant collection (HTTP API on 127.0.0.1:6333), downloaded
#   3. if BACKUP_S3_URI is set and the aws CLI is available, copies both files there
#   4. deletes local backups older than KEEP_DAYS (default 7)
#
# Restore:
#   docker exec -i warranty-postgres pg_restore -U warranty_user -d warranty --clean --if-exists < warranty-YYYYmmdd-HHMMSS.dump
#   curl -X POST "http://127.0.0.1:6333/collections/<name>/snapshots/upload?priority=snapshot" \
#        -H 'Content-Type: multipart/form-data' -F "snapshot=@<file>.snapshot"
#
# It is NOT installed anywhere. To schedule it nightly, add a crontab line such as
#   15 3 * * * cd /home/ubuntu/Ashwini_demo_backend && ./scripts/backup.sh >> ~/backup.log 2>&1
# (only after the owner approves; never on the server without asking).
# Env: PG_CONTAINER (warranty-postgres), PG_USER (warranty_user), PG_DB (warranty),
#      QDRANT_HTTP (http://127.0.0.1:6333), QDRANT_API_KEY (optional), BACKUP_DIR, KEEP_DAYS, BACKUP_S3_URI.
set -euo pipefail

PG_CONTAINER="${PG_CONTAINER:-warranty-postgres}"
PG_USER="${PG_USER:-warranty_user}"
PG_DB="${PG_DB:-warranty}"
QDRANT_HTTP="${QDRANT_HTTP:-http://127.0.0.1:6333}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
KEEP_DAYS="${KEEP_DAYS:-7}"
STAMP="$(date -u +%Y%m%d-%H%M%S)"
OUT="${BACKUP_DIR}/${STAMP}"

mkdir -p "$OUT"
log() { echo "[backup $(date -u +%H:%M:%S)] $*"; }

# 1. Postgres
log "pg_dump ${PG_DB} -> ${OUT}/warranty-${STAMP}.dump"
docker exec "$PG_CONTAINER" pg_dump -U "$PG_USER" -d "$PG_DB" -Fc > "${OUT}/warranty-${STAMP}.dump"
test -s "${OUT}/warranty-${STAMP}.dump"

# 2. Qdrant
qcurl() {
  if [ -n "${QDRANT_API_KEY:-}" ]; then curl -fsS -H "api-key: ${QDRANT_API_KEY}" "$@"; else curl -fsS "$@"; fi
}
collections="$(qcurl "${QDRANT_HTTP}/collections" | python3 -c 'import sys,json; print(" ".join(c["name"] for c in json.load(sys.stdin)["result"]["collections"]))')"
for c in $collections; do
  log "qdrant snapshot ${c}"
  name="$(qcurl -X POST "${QDRANT_HTTP}/collections/${c}/snapshots?wait=true" | python3 -c 'import sys,json; print(json.load(sys.stdin)["result"]["name"])')"
  qcurl -o "${OUT}/qdrant-${c}-${STAMP}.snapshot" "${QDRANT_HTTP}/collections/${c}/snapshots/${name}"
  # The copy now lives in the backup folder; drop it from Qdrant's own storage.
  qcurl -X DELETE "${QDRANT_HTTP}/collections/${c}/snapshots/${name}" > /dev/null || true
done

# 3. Off-host copy
if [ -n "${BACKUP_S3_URI:-}" ]; then
  if command -v aws > /dev/null 2>&1; then
    log "copying to ${BACKUP_S3_URI}/${STAMP}/"
    aws s3 cp --recursive "$OUT" "${BACKUP_S3_URI%/}/${STAMP}/"
  else
    log "BACKUP_S3_URI is set but the aws CLI is missing; kept local only"
  fi
fi

# 4. Retention (local only; use an S3 lifecycle rule for the bucket)
find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -mtime +"$KEEP_DAYS" -exec rm -rf {} +
log "done: $(du -sh "$OUT" | cut -f1) in ${OUT}"
