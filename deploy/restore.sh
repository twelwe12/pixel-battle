#!/usr/bin/env bash
# Runs ON YOUR MAC. Puts a backup made by backup.sh back on a server: the canvas, who
# painted what, leaderboards, nicknames, and the timelapse frames the server lacks.
# Use it after a server was lost (on a new one, run deploy.sh first) or to undo damage.
#
#   ./deploy/restore.sh 123.45.67.89                       the newest backup
#   ./deploy/restore.sh 123.45.67.89 ~/pixel-battle-backups/snapshots/2026-12-08_101500.tar.gz
#
# Everything painted on the server after that backup is lost, so it asks first.
# Like deploy.sh: SSH_USER=..., SSH_KEY=..., and BACKUP_DIR=... like backup.sh.
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-$HOME/pixel-battle-backups}"
DATA=/var/lib/pixel-battle
HOST="${1:?Usage: ./deploy/restore.sh <server-ip> [snapshot.tar.gz]}"
SNAP="${2:-}"
if [ -z "$SNAP" ]; then
  # shellcheck disable=SC2012
  SNAP="$(ls -1t "$BACKUP_DIR/snapshots/"*.tar.gz 2>/dev/null | head -1 || true)"
fi
if [ -z "$SNAP" ] || [ ! -f "$SNAP" ]; then
  echo "No backup found${SNAP:+ at $SNAP}. Make one with ./deploy/backup.sh <server-ip>"
  exit 1
fi
if ! tar -tzf "$SNAP" 2>/dev/null | grep 'canvas.bin$' >/dev/null; then
  echo "$SNAP is not a pixel battle backup (no canvas in it)"
  exit 1
fi

SSH_OPTS="-o ConnectTimeout=30 -o ServerAliveInterval=15"
if [ -n "${SSH_KEY:-}" ]; then
  SSH_OPTS="$SSH_OPTS -i $SSH_KEY"
fi
USER_NAME="${SSH_USER:-}"
if [ -z "$USER_NAME" ]; then
  for candidate in opc ubuntu; do
    # shellcheck disable=SC2086
    if ssh $SSH_OPTS -o BatchMode=yes "$candidate@$HOST" true 2>/dev/null; then
      USER_NAME="$candidate"
      break
    fi
  done
fi
if [ -z "$USER_NAME" ]; then
  echo "Could not log in to $HOST as opc or ubuntu. Check the IP and the SSH key, or set SSH_USER=..."
  exit 1
fi
TARGET="$USER_NAME@$HOST"
remote() {
  # shellcheck disable=SC2086
  ssh $SSH_OPTS "$TARGET" "$@"
}

echo "Backup:  $SNAP"
echo "Server:  $TARGET"
echo "The canvas, leaderboards and nicknames on the server will be replaced by this backup."
echo "Everything painted after it will be lost."
printf 'Type yes to go on: '
read -r answer
if [ "$answer" != "yes" ]; then
  echo "Nothing was changed."
  exit 1
fi

# shellcheck disable=SC2086
scp $SSH_OPTS "$SNAP" "$TARGET:~/restore.tar.gz"

# Timelapse frames the server doesn't have (it may be a new server, or it thinned them)
FRAMES_TAR=""
if [ -d "$BACKUP_DIR/timelapse" ]; then
  REMOTE_LIST="$(mktemp)"
  LOCAL_LIST="$(mktemp)"
  MISSING="$(mktemp)"
  FRAMES_TAR="$(mktemp)"
  trap 'rm -f "$REMOTE_LIST" "$LOCAL_LIST" "$MISSING" "$FRAMES_TAR"' EXIT
  remote "sudo ls -1 $DATA/timelapse 2>/dev/null || true" | grep -E '^[0-9]+\.gz$' | sort >"$REMOTE_LIST" || true
  # shellcheck disable=SC2012
  ls -1 "$BACKUP_DIR/timelapse" | grep -E '^[0-9]+\.gz$' | sort >"$LOCAL_LIST" || true
  comm -23 "$LOCAL_LIST" "$REMOTE_LIST" >"$MISSING"
  if [ -s "$MISSING" ]; then
    echo "Uploading $(wc -l <"$MISSING" | tr -d ' ') timelapse frames..."
    tar -cf "$FRAMES_TAR" -C "$BACKUP_DIR/timelapse" -T "$MISSING"
    # shellcheck disable=SC2086
    scp $SSH_OPTS "$FRAMES_TAR" "$TARGET:~/restore-frames.tar"
  else
    FRAMES_TAR=""
  fi
fi

echo "Restoring..."
remote "set -e
  sudo systemctl stop pixel-battle
  sudo mkdir -p $DATA/timelapse
  sudo tar -xzf ~/restore.tar.gz -C $DATA --no-same-owner
  if [ -f ~/restore-frames.tar ]; then sudo tar -xf ~/restore-frames.tar -C $DATA/timelapse --no-same-owner; fi
  sudo chown -R pixelbattle: $DATA
  sudo chmod 700 $DATA
  if command -v restorecon >/dev/null; then sudo restorecon -R $DATA; fi
  rm -f ~/restore.tar.gz ~/restore-frames.tar
  sudo systemctl start pixel-battle
  PORT=\$(grep -s '^PORT=' /etc/pixel-battle/env | cut -d= -f2)
  for i in \$(seq 1 30); do
    if curl -fsS -o /dev/null http://127.0.0.1:\${PORT:-80}/api/stats; then exit 0; fi
    sleep 2
  done
  echo 'The server did not start. Last log lines:'
  sudo journalctl -u pixel-battle -n 20 --no-pager -o cat
  exit 1"
echo "Restored. The site now shows the canvas from $(basename "$SNAP" .tar.gz)."
