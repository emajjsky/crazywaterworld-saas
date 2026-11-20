#!/usr/bin/env bash
# 每晚备份数据目录（crontab: 0 3 * * * /opt/crazywaterworld/deploy/backup.sh）
set -euo pipefail

APP_DIR=/opt/crazywaterworld
BACKUP_DIR="$APP_DIR/backups"
KEEP_DAYS=14
STAMP=$(date +%Y%m%d-%H%M%S)

mkdir -p "$BACKUP_DIR"
tar -czf "$BACKUP_DIR/data-$STAMP.tar.gz" -C "$APP_DIR" data
find "$BACKUP_DIR" -name 'data-*.tar.gz' -mtime +"$KEEP_DAYS" -delete
echo "备份完成: $BACKUP_DIR/data-$STAMP.tar.gz"