#!/usr/bin/env bash
# Runs ON THE SERVER. deploy.sh copies it there and runs it.
# Works on Oracle Linux (Oracle Cloud's default image) and on Ubuntu.
# Safe to run again: installs what is missing, puts the new jar in place and restarts.
set -euo pipefail

PORT=80

has() { command -v "$1" >/dev/null 2>&1; }

# The smallest Always Free VM has 1 GB of memory. Without swap, a memory spike
# (the package manager refreshing its cache, for example) can freeze the whole
# machine, SSH included. Add a 1 GB swap file once.
if [ "$(awk '/MemTotal/ {print $2}' /proc/meminfo)" -lt 2000000 ] && ! sudo swapon --show | grep -q .; then
  echo "Adding 1 GB of swap…"
  sudo dd if=/dev/zero of=/swapfile bs=1M count=1024 status=none
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null
  sudo swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

# Oracle Linux refreshes the dnf package cache on a timer; on a 1 GB VM that alone
# can eat all the memory. We don't use dnf, so switch it off.
if systemctl list-unit-files dnf-makecache.timer >/dev/null 2>&1; then
  sudo systemctl disable --now dnf-makecache.timer >/dev/null 2>&1 || true
fi

# Java 21 runtime: a ready-made Eclipse Temurin JRE archive. Package managers on the
# smallest Always Free VM can spend 10+ minutes just reading their repository lists.
JAVA_DIR=/opt/java21
if [ ! -x "$JAVA_DIR/bin/java" ]; then
  case "$(uname -m)" in
    x86_64) ARCH=x64 ;;
    aarch64 | arm64) ARCH=aarch64 ;;
    *) echo "Unsupported CPU: $(uname -m)"; exit 1 ;;
  esac
  echo "Downloading Java 21…"
  curl -fsSL -o /tmp/jre21.tar.gz \
    "https://api.adoptium.net/v3/binary/latest/21/ga/linux/$ARCH/jre/hotspot/normal/eclipse"
  sudo mkdir -p "$JAVA_DIR"
  sudo tar -xzf /tmp/jre21.tar.gz -C "$JAVA_DIR" --strip-components=1
  rm -f /tmp/jre21.tar.gz
fi
JAVA_BIN="$JAVA_DIR/bin/java"
"$JAVA_BIN" -version 2>&1 | head -1

# A system user without a login shell runs the server
if ! id pixelbattle >/dev/null 2>&1; then
  sudo useradd --system --home-dir /opt/pixel-battle --shell /sbin/nologin pixelbattle
fi
sudo mkdir -p /opt/pixel-battle /var/lib/pixel-battle
sudo chown pixelbattle: /var/lib/pixel-battle

sudo install -m 644 ~/pixel-battle.jar /opt/pixel-battle/pixel-battle.jar
# Use this machine's java path in the service file
sed "s#/usr/bin/java#$JAVA_BIN#" ~/pixel-battle.service | sudo tee /etc/systemd/system/pixel-battle.service >/dev/null
if has restorecon; then
  sudo restorecon -R "$JAVA_DIR" /opt/pixel-battle /var/lib/pixel-battle /etc/systemd/system/pixel-battle.service || true
fi

# Open the port in the machine's own firewall, on top of the cloud firewall
# (the VCN security list). Oracle Linux uses firewalld, Oracle's Ubuntu images use iptables.
if has firewall-cmd && sudo systemctl is-active --quiet firewalld; then
  if ! sudo firewall-cmd --quiet --query-port="$PORT/tcp"; then
    sudo firewall-cmd --permanent --add-port="$PORT/tcp"
    sudo firewall-cmd --reload
  fi
elif has iptables; then
  if ! sudo iptables -C INPUT -p tcp --dport "$PORT" -j ACCEPT 2>/dev/null; then
    sudo iptables -I INPUT -p tcp --dport "$PORT" -j ACCEPT
    if ! has netfilter-persistent && has apt-get; then
      sudo DEBIAN_FRONTEND=noninteractive apt-get install -y iptables-persistent
    fi
    if has netfilter-persistent; then
      sudo netfilter-persistent save
    fi
  fi
fi

sudo systemctl daemon-reload
sudo systemctl enable pixel-battle >/dev/null 2>&1
sudo systemctl restart pixel-battle

for _ in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS "http://localhost:$PORT/api/stats" >/dev/null 2>&1; then
    echo "Server is running."
    exit 0
  fi
  sleep 2
done
echo "Server did not answer. Last log lines:"
sudo journalctl -u pixel-battle -n 30 --no-pager
exit 1
