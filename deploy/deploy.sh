#!/usr/bin/env bash
# Runs ON YOUR MAC. Builds the jar, copies it to the server and (re)starts the service.
#
#   ./deploy/deploy.sh 123.45.67.89
#   ./deploy/deploy.sh 123.45.67.89 --with-canvas   # also upload your local data/canvas.bin
#
# The login user is detected: "opc" on Oracle Linux, "ubuntu" on Ubuntu.
# Override with SSH_USER=..., and use SSH_KEY=path/to/key for a key other than your default one.
set -euo pipefail
cd "$(dirname "$0")/.."

HOST="${1:?Usage: ./deploy/deploy.sh <server-ip> [--with-canvas]}"
KEY_ARGS=""
if [ -n "${SSH_KEY:-}" ]; then
  KEY_ARGS="-i $SSH_KEY"
fi

USER_NAME="${SSH_USER:-}"
if [ -z "$USER_NAME" ]; then
  ERRORS=""
  for candidate in opc ubuntu; do
    # shellcheck disable=SC2086
    if OUT=$(ssh $KEY_ARGS -o BatchMode=yes -o ConnectTimeout=30 "$candidate@$HOST" true 2>&1); then
      USER_NAME="$candidate"
      break
    fi
    ERRORS="$ERRORS  $candidate: $OUT"$'\n'
  done
fi
if [ -z "$USER_NAME" ]; then
  echo "Could not log in to $HOST as opc or ubuntu. SSH said:"
  printf '%s' "$ERRORS"
  echo "Check the IP and the SSH key, or set SSH_USER=..."
  exit 1
fi
TARGET="$USER_NAME@$HOST"
echo "Logging in as $TARGET"

echo "Building..."
./gradlew jar -q

echo "Uploading..."
# shellcheck disable=SC2086
scp $KEY_ARGS build/libs/pixel-battle.jar deploy/pixel-battle.service deploy/setup.sh "$TARGET:~/"

echo "Setting up and restarting (the first run also downloads Java)..."
# shellcheck disable=SC2086
ssh $KEY_ARGS "$TARGET" 'bash ~/setup.sh'

if [ "${2:-}" = "--with-canvas" ] && [ -f data/canvas.bin ]; then
  echo "Uploading canvas..."
  # shellcheck disable=SC2086
  scp $KEY_ARGS data/canvas.bin "$TARGET:~/canvas.bin"
  # shellcheck disable=SC2086
  ssh $KEY_ARGS "$TARGET" 'sudo systemctl stop pixel-battle \
    && sudo install -o pixelbattle -m 644 ~/canvas.bin /var/lib/pixel-battle/canvas.bin \
    && (command -v restorecon >/dev/null && sudo restorecon /var/lib/pixel-battle/canvas.bin || true) \
    && sudo systemctl start pixel-battle'
fi

echo "Done: http://$HOST/"
