#!/usr/bin/env bash
# Runs ON YOUR MAC. Puts a Python bot from bots/ on the server and runs it there 24/7
# as a systemd service. Bots talk to the server through localhost, so together they
# get one pixel supply of their own, separate from your home IP. They connect to the
# Java server directly, also when Caddy handles HTTPS in front of it.
#
#   ./deploy/bot.sh <server-ip> --x 480 --y 480                  # heart_bot.py (the default)
#   ./deploy/bot.sh <server-ip> fill_bot.py --color 27           # any bot from bots/, with its options
#   ./deploy/bot.sh <server-ip> logs [fill_bot.py]               # follow what a bot prints
#   ./deploy/bot.sh <server-ip> stop [fill_bot.py]               # stop a bot for good
set -euo pipefail
cd "$(dirname "$0")/.."

HOST="${1:?Usage: ./deploy/bot.sh <server-ip> [bot.py] [bot options] | logs [bot.py] | stop [bot.py]}"
shift

ACTION="run"
case "${1:-}" in
  logs | stop) ACTION="$1"; shift ;;
esac
BOT_FILE="heart_bot.py"
case "${1:-}" in
  *.py) BOT_FILE="$(basename "$1")"; shift ;;
esac
if [ ! -f "bots/$BOT_FILE" ]; then
  echo "No such bot: bots/$BOT_FILE"
  exit 1
fi
# heart_bot.py -> pixel-heart-bot
SERVICE="pixel-$(basename "$BOT_FILE" .py | tr '_' '-')"
KEY_ARGS=""
if [ -n "${SSH_KEY:-}" ]; then
  KEY_ARGS="-i $SSH_KEY"
fi

USER_NAME="${SSH_USER:-}"
if [ -z "$USER_NAME" ]; then
  for candidate in opc ubuntu; do
    # shellcheck disable=SC2086
    if ssh $KEY_ARGS -o BatchMode=yes -o ConnectTimeout=30 "$candidate@$HOST" true 2>/dev/null; then
      USER_NAME="$candidate"
      break
    fi
  done
fi
if [ -z "$USER_NAME" ]; then
  echo "Could not log in to $HOST as opc or ubuntu. Try: ssh opc@$HOST"
  exit 1
fi
TARGET="$USER_NAME@$HOST"

case "$ACTION" in
  stop)
    # shellcheck disable=SC2086
    ssh $KEY_ARGS "$TARGET" "sudo systemctl disable --now $SERVICE 2>/dev/null; echo 'Stopped $BOT_FILE.'"
    exit 0
    ;;
  logs)
    echo "Showing the output of $BOT_FILE, Ctrl+C to quit."
    # shellcheck disable=SC2086
    ssh -t $KEY_ARGS "$TARGET" "sudo journalctl -u $SERVICE -f -n 20 -o cat"
    exit 0
    ;;
esac

# Everything after the IP goes to the bot, e.g. --x 480 --y 480
BOT_ARGS=""
for arg in ${1+"$@"}; do  # ${1+...}: safe with set -u on macOS bash 3.2
  case "$arg" in
    --server*) echo "On the server the bot always talks to the local Java server; drop --server."; exit 1 ;;
    *[!A-Za-z0-9._=-]*) echo "Unsupported argument: $arg"; exit 1 ;;
  esac
  BOT_ARGS="$BOT_ARGS $arg"
done

echo "Uploading ${BOT_FILE}..."
# shellcheck disable=SC2086
scp $KEY_ARGS "bots/$BOT_FILE" "$TARGET:~/$BOT_FILE"

# shellcheck disable=SC2086
ssh $KEY_ARGS "$TARGET" "BOT_FILE='$BOT_FILE' SERVICE='$SERVICE' BOT_ARGS='$BOT_ARGS' bash -s" <<'REMOTE'
set -euo pipefail
sudo install -d /opt/pixel-battle/bots
sudo install -m 644 ~/"$BOT_FILE" "/opt/pixel-battle/bots/$BOT_FILE"
# An earlier version of this script named the heart bot's service "pixel-bot"
if [ "$BOT_FILE" = heart_bot.py ] && [ -f /etc/systemd/system/pixel-bot.service ]; then
  sudo systemctl disable --now pixel-bot >/dev/null 2>&1 || true
  sudo rm -f /etc/systemd/system/pixel-bot.service
fi
PY="$(command -v python3)"
# Talk to the Java server directly: port 80 normally, 127.0.0.1:8080 when Caddy handles HTTPS
APP_PORT="$(grep -s '^PORT=' /etc/pixel-battle/env | cut -d= -f2)"
APP_URL="http://127.0.0.1${APP_PORT:+:$APP_PORT}"
sudo tee "/etc/systemd/system/$SERVICE.service" >/dev/null <<UNIT
[Unit]
Description=Pixel Battle bot $BOT_FILE
After=pixel-battle.service

[Service]
User=pixelbattle
ExecStart=$PY -u /opt/pixel-battle/bots/$BOT_FILE --server $APP_URL$BOT_ARGS
Restart=always
RestartSec=5
MemoryMax=80M
# Sandbox: a bot only needs the network
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true

[Install]
WantedBy=multi-user.target
UNIT
if command -v restorecon >/dev/null 2>&1; then
  sudo restorecon -R /opt/pixel-battle "/etc/systemd/system/$SERVICE.service" || true
fi
sudo systemctl daemon-reload
sudo systemctl enable "$SERVICE" >/dev/null 2>&1
sudo systemctl restart "$SERVICE"
sleep 4
sudo journalctl -u "$SERVICE" -n 5 --no-pager -o cat
REMOTE

echo "$BOT_FILE is running on the server. Its output: ./deploy/bot.sh $HOST logs $BOT_FILE"
