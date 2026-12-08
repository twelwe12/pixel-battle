#!/usr/bin/env bash
# Runs ON YOUR MAC. Copies the game's data from the server to this computer, so that
# nothing is lost if the server dies or is deleted.
#
#   ./deploy/backup.sh 123.45.67.89            back up now
#   ./deploy/backup.sh 123.45.67.89 --daily    back up now and then every day by itself
#   ./deploy/backup.sh --stop-daily            stop the daily backups
#
# Backups go to ~/pixel-battle-backups (set BACKUP_DIR=... for another folder):
#   snapshots/2026-12-08_101500.tar.gz the canvas, who painted what, leaderboards and
#                                      nicknames at that moment; the newest 60 are kept
#   timelapse/                         every timelapse frame ever saved, including the
#                                      ones the server later thins out
#   backup.log                         what the daily backups did
#
# Not in Downloads, Documents or Desktop on purpose: macOS doesn't let background jobs
# into those folders. Put the data back with ./deploy/restore.sh.
#
# Like deploy.sh: SSH_USER=... if the login is not opc/ubuntu, SSH_KEY=... for another key.
set -euo pipefail

LABEL="ua.pixelbattle.backup"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
SUPPORT="$HOME/Library/Application Support/pixel-battle"
BACKUP_DIR="${BACKUP_DIR:-$HOME/pixel-battle-backups}"
KEEP_SNAPSHOTS=60
DATA=/var/lib/pixel-battle

stop_daily() {
  launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
  rm -f "$PLIST" "$SUPPORT/backup.sh"
}

if [ "${1:-}" = "--stop-daily" ]; then
  stop_daily
  echo "Daily backups are off. The backups already made stay in $BACKUP_DIR"
  exit 0
fi

HOST="${1:?Usage: ./deploy/backup.sh <server-ip> [--daily]   or   ./deploy/backup.sh --stop-daily}"
DAILY=""
if [ "${2:-}" = "--daily" ]; then
  DAILY=1
elif [ -n "${2:-}" ]; then
  echo "Unknown option: $2"
  exit 1
fi

say() { echo "$(date '+%Y-%m-%d %H:%M:%S')  $*"; }

SSH_OPTS="-o BatchMode=yes -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=4"
if [ -n "${SSH_KEY:-}" ]; then
  SSH_OPTS="$SSH_OPTS -i $SSH_KEY"
fi

USER_NAME="${SSH_USER:-}"
if [ -z "$USER_NAME" ]; then
  ERRORS=""
  for candidate in opc ubuntu; do
    # shellcheck disable=SC2086
    if OUT=$(ssh $SSH_OPTS "$candidate@$HOST" true 2>&1); then
      USER_NAME="$candidate"
      break
    fi
    ERRORS="$ERRORS  $candidate: $OUT"$'\n'
  done
fi
if [ -z "$USER_NAME" ]; then
  say "FAILED: could not log in to $HOST as opc or ubuntu. SSH said:"
  printf '%s' "$ERRORS"
  echo "If your SSH key has a passphrase, let macOS remember it once:"
  echo "  ssh-add --apple-use-keychain ~/.ssh/id_ed25519"
  exit 1
fi
TARGET="$USER_NAME@$HOST"
remote() {
  # shellcheck disable=SC2086
  ssh $SSH_OPTS "$TARGET" "$@"
}

mkdir -p "$BACKUP_DIR/snapshots" "$BACKUP_DIR/timelapse"

# ---------- Snapshot of the game state ----------
# The server writes each of these files whole (to a temporary file, then renamed),
# so a copy taken while it runs never holds a half-written file.
STAMP="$(date '+%Y-%m-%d_%H%M%S')"
SNAP="$BACKUP_DIR/snapshots/$STAMP.tar.gz"
PART="$SNAP.part"
if ! remote "sudo tar -czf - -C $DATA --exclude=./timelapse --exclude='*.tmp' ." >"$PART"; then
  rm -f "$PART"
  say "FAILED: could not copy the data from $HOST"
  exit 1
fi
if ! tar -tzf "$PART" 2>/dev/null | grep 'canvas.bin$' >/dev/null; then
  rm -f "$PART"
  say "FAILED: the copy from $HOST has no canvas in it (is the game installed there?)"
  exit 1
fi
mv "$PART" "$SNAP"

# Keep only the newest snapshots
# shellcheck disable=SC2012
ls -1t "$BACKUP_DIR/snapshots/"*.tar.gz 2>/dev/null | tail -n +$((KEEP_SNAPSHOTS + 1)) | while read -r old; do
  rm -f "$old"
done

# ---------- Timelapse frames: only the ones not copied yet ----------
REMOTE_LIST="$(mktemp)"
LOCAL_LIST="$(mktemp)"
MISSING="$(mktemp)"
trap 'rm -f "$REMOTE_LIST" "$LOCAL_LIST" "$MISSING"' EXIT
remote "sudo ls -1 $DATA/timelapse 2>/dev/null || true" | grep -E '^[0-9]+\.gz$' | sort >"$REMOTE_LIST" || true
# shellcheck disable=SC2012
ls -1 "$BACKUP_DIR/timelapse" | grep -E '^[0-9]+\.gz$' | sort >"$LOCAL_LIST" || true
comm -23 "$REMOTE_LIST" "$LOCAL_LIST" >"$MISSING"
NEW_FRAMES=$(wc -l <"$MISSING" | tr -d ' ')
if [ "$NEW_FRAMES" -gt 0 ]; then
  # A frame the server thins out between the listing and the copy is simply skipped
  if ! remote "sudo tar -cf - --ignore-failed-read -C $DATA/timelapse -T -" <"$MISSING" \
    | tar -xf - -C "$BACKUP_DIR/timelapse"; then
    say "WARNING: some timelapse frames were not copied; the next backup will try again"
  fi
fi
ALL_FRAMES=$(ls -1 "$BACKUP_DIR/timelapse" | grep -c '\.gz$' || true)

say "Backup done: snapshots/$STAMP.tar.gz ($(du -h "$SNAP" | cut -f1 | tr -d ' ')), $NEW_FRAMES new timelapse frames ($ALL_FRAMES in total), in $BACKUP_DIR"

# ---------- Daily backups with launchd ----------
if [ -n "$DAILY" ]; then
  # launchd runs a copy of this script: macOS would not let it read the original in Downloads
  mkdir -p "$SUPPORT" "$HOME/Library/LaunchAgents"
  cp "$0" "$SUPPORT/backup.sh"
  chmod 755 "$SUPPORT/backup.sh"
  ENV_XML="<key>SSH_USER</key><string>$USER_NAME</string>
      <key>BACKUP_DIR</key><string>$BACKUP_DIR</string>
      <key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin</string>"
  if [ -n "${SSH_KEY:-}" ]; then
    ENV_XML="$ENV_XML
      <key>SSH_KEY</key><string>$SSH_KEY</string>"
  fi
  # Every day at 13:07. If the Mac is asleep then, launchd runs it as soon as it wakes.
  cat >"$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$SUPPORT/backup.sh</string>
    <string>$HOST</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
      $ENV_XML
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>13</integer>
    <key>Minute</key><integer>7</integer>
  </dict>
  <key>StandardOutPath</key><string>$BACKUP_DIR/backup.log</string>
  <key>StandardErrorPath</key><string>$BACKUP_DIR/backup.log</string>
</dict>
</plist>
PLIST
  launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"

  # Run it once the way launchd will, to be sure it works without you
  echo "Checking that the daily backup works on its own..."
  LOG="$BACKUP_DIR/backup.log"
  BEFORE=0
  if [ -f "$LOG" ]; then BEFORE=$(wc -l <"$LOG" | tr -d ' '); fi
  launchctl kickstart "gui/$(id -u)/$LABEL"
  for _ in $(seq 1 60); do
    sleep 2
    if tail -n +$((BEFORE + 1)) "$LOG" 2>/dev/null | grep -E 'Backup done|FAILED' >/dev/null; then
      break
    fi
  done
  if tail -n +$((BEFORE + 1)) "$LOG" 2>/dev/null | grep 'Backup done' >/dev/null; then
    echo "Daily backups are on: every day at 13:07, or as soon as the Mac wakes up after that."
    echo "Log: $LOG"
  else
    echo "The test run did not succeed. What it said:"
    tail -n +$((BEFORE + 1)) "$LOG" 2>/dev/null || true
    stop_daily
    echo "Daily backups were NOT turned on. Fix the problem above and run this again."
    exit 1
  fi
fi
