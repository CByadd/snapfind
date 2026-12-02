#!/usr/bin/env bash
# Hourly: copy media to Google Drive; once a day also dump + encrypt the database.
# NEVER `rclone sync`: it mirrors deletions, so a wiped disk would wipe the backup too. `copy` only adds.
# Event deletion removes an event's Drive folder explicitly (see apps/api/src/retention.ts).
set -euo pipefail

MEDIA=${MEDIA_DIR:-/var/lib/snapfind/media}
DUMPS=/var/backups/snapfind
STAMP=${BACKUP_STAMP_FILE:-/var/lib/snapfind/last_backup_ok}
export RCLONE_CONFIG=${RCLONE_CONFIG:-/etc/snapfind/rclone.conf}

mkdir -p "$DUMPS"

# photos + videos (thumbnails are regenerable, temp files are junk)
rclone copy "$MEDIA" "${DRIVE_REMOTE:-gdrive:SnapFind/media}" --exclude 'thumb_*' --exclude '.tmp-*'

# daily encrypted DB dump (embeddings are biometric data -> only the rclone `crypt` remote gets them)
TODAY=$(date +%F)
if [ ! -f "$DUMPS/$TODAY.sql.gz" ]; then
  sudo -u postgres pg_dump snapfind | gzip > "$DUMPS/$TODAY.sql.gz.part"
  mv "$DUMPS/$TODAY.sql.gz.part" "$DUMPS/$TODAY.sql.gz"
fi
rclone copy "$DUMPS" gdrive-crypt:db --include '*.sql.gz'
rclone delete gdrive-crypt:db --min-age 7d
find "$DUMPS" -name '*.sql.gz' -mtime +7 -delete

# the admin UI reads this file's mtime ("Last backup")
touch "$STAMP"
