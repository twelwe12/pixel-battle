#!/usr/bin/env bash
# Runs ON THE SERVER. deploy.sh copies it there and runs it.
# Works on Oracle Linux (Oracle Cloud's default image) and on Ubuntu.
# Safe to run again: installs what is missing, puts the new jar in place and restarts.
#
# DOMAIN=pixelbattle.duckdns.org bash setup.sh   turns on HTTPS with Caddy for that domain
# DOMAIN=off bash setup.sh                       goes back to plain http on port 80
# Without DOMAIN, the last choice (kept in /etc/pixel-battle/domain) stays.
set -euo pipefail

has() { command -v "$1" >/dev/null 2>&1; }

CONF=/etc/pixel-battle
sudo mkdir -p "$CONF"
DOMAIN="${DOMAIN:-}"
if [ "$DOMAIN" = off ]; then
  sudo rm -f "$CONF/domain"
  DOMAIN=""
elif [ -n "$DOMAIN" ]; then
  echo "$DOMAIN" | sudo tee "$CONF/domain" >/dev/null
elif [ -f "$CONF/domain" ]; then
  DOMAIN="$(cat "$CONF/domain")"
fi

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
# Each deploy also checks for a newer Java 21 release (they bring security fixes)
# and swaps it in; the server restarts onto it below.
JAVA_DIR=/opt/java21
case "$(uname -m)" in
  x86_64) ARCH=x64 ;;
  aarch64 | arm64) ARCH=aarch64 ;;
  *) echo "Unsupported CPU: $(uname -m)"; exit 1 ;;
esac
LATEST_JAVA="$(curl -fsS -m 20 "https://api.adoptium.net/v3/assets/latest/21/hotspot?architecture=$ARCH&image_type=jre&os=linux&vendor=eclipse" 2>/dev/null \
  | grep -o '"release_name" *: *"[^"]*"' | head -1 | sed 's/.*"jdk-\([^"]*\)"/\1/' || true)"
CURRENT_JAVA="$(sed -n 's/^JAVA_RUNTIME_VERSION="\(.*\)"/\1/p' "$JAVA_DIR/release" 2>/dev/null || true)"
if [ ! -x "$JAVA_DIR/bin/java" ] || { [ -n "$LATEST_JAVA" ] && [ "${CURRENT_JAVA#"$LATEST_JAVA"}" = "$CURRENT_JAVA" ]; }; then
  echo "Downloading Java ${LATEST_JAVA:-21}..."
  curl -fsSL -o /tmp/jre21.tar.gz \
    "https://api.adoptium.net/v3/binary/latest/21/ga/linux/$ARCH/jre/hotspot/normal/eclipse"
  sudo rm -rf "$JAVA_DIR.new" "$JAVA_DIR.old"
  sudo mkdir -p "$JAVA_DIR.new"
  sudo tar -xzf /tmp/jre21.tar.gz -C "$JAVA_DIR.new" --strip-components=1
  rm -f /tmp/jre21.tar.gz
  if [ -d "$JAVA_DIR" ]; then sudo mv "$JAVA_DIR" "$JAVA_DIR.old"; fi
  sudo mv "$JAVA_DIR.new" "$JAVA_DIR"
  sudo rm -rf "$JAVA_DIR.old"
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
sudo mkdir -p /etc/systemd/system/pixel-battle.service.d
sudo install -m 644 ~/pixel-battle-sandbox.conf /etc/systemd/system/pixel-battle.service.d/sandbox.conf
if has restorecon; then
  sudo restorecon -R "$JAVA_DIR" /opt/pixel-battle /var/lib/pixel-battle /etc/systemd/system/pixel-battle.service /etc/systemd/system/pixel-battle.service.d || true
fi

# Open a port in the machine's own firewall, on top of the cloud firewall
# (the VCN security list). Oracle Linux uses firewalld, Oracle's Ubuntu images use iptables.
open_port() {
  local port="$1"
  if has firewall-cmd && sudo systemctl is-active --quiet firewalld; then
    if ! sudo firewall-cmd --quiet --query-port="$port/tcp"; then
      sudo firewall-cmd --permanent --add-port="$port/tcp" >/dev/null
      sudo firewall-cmd --reload >/dev/null
    fi
  elif has iptables; then
    if ! sudo iptables -C INPUT -p tcp --dport "$port" -j ACCEPT 2>/dev/null; then
      sudo iptables -I INPUT -p tcp --dport "$port" -j ACCEPT
      if ! has netfilter-persistent && has apt-get; then
        sudo DEBIAN_FRONTEND=noninteractive apt-get install -y iptables-persistent
      fi
      if has netfilter-persistent; then
        sudo netfilter-persistent save
      fi
    fi
  fi
}
open_port 80

# Security updates for the operating system, installed automatically every night.
# The first install of the updater takes a while on this small VM, so it runs in the
# background and the deploy does not wait for it. It is set up to stay out of the
# server's way: lowest CPU and disk priority, and limited memory.
AUTOUPDATE=/usr/local/sbin/pixel-battle-autoupdate-setup
sudo tee "$AUTOUPDATE" >/dev/null <<'AUTO'
#!/usr/bin/env bash
set -eu
if command -v dnf >/dev/null 2>&1; then
  rpm -q dnf-automatic >/dev/null 2>&1 || dnf -y -q install dnf-automatic
  sed -i -e 's/^upgrade_type *=.*/upgrade_type = security/' \
         -e 's/^apply_updates *=.*/apply_updates = yes/' /etc/dnf/automatic.conf
  mkdir -p /etc/systemd/system/dnf-automatic.service.d /etc/systemd/system/dnf-automatic.timer.d
  printf '[Service]\nNice=19\nIOSchedulingClass=idle\nMemoryHigh=400M\n' \
    > /etc/systemd/system/dnf-automatic.service.d/gentle.conf
  printf '[Timer]\nOnCalendar=\nOnCalendar=*-*-* 04:00\nRandomizedDelaySec=45m\n' \
    > /etc/systemd/system/dnf-automatic.timer.d/night.conf
  systemctl daemon-reload
  systemctl enable --now dnf-automatic.timer
elif command -v apt-get >/dev/null 2>&1; then
  dpkg -s unattended-upgrades >/dev/null 2>&1 || DEBIAN_FRONTEND=noninteractive apt-get install -y -q unattended-upgrades
  printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' \
    > /etc/apt/apt.conf.d/20auto-upgrades
fi
echo "Automatic security updates are on."
AUTO
sudo chmod 755 "$AUTOUPDATE"
if systemctl is-enabled --quiet dnf-automatic.timer 2>/dev/null || [ -f /etc/apt/apt.conf.d/20auto-upgrades ]; then
  : # already on
elif ! systemctl is-active --quiet pixel-battle-autoupdate-setup; then
  sudo systemctl reset-failed pixel-battle-autoupdate-setup >/dev/null 2>&1 || true
  sudo systemd-run --quiet --unit=pixel-battle-autoupdate-setup --nice=19 \
    -p IOSchedulingClass=idle -p MemoryHigh=400M "$AUTOUPDATE"
  echo "Turning on automatic security updates in the background."
  echo "  Progress: sudo journalctl -u pixel-battle-autoupdate-setup -f"
fi

sudo systemctl daemon-reload
sudo systemctl enable pixel-battle >/dev/null 2>&1

# Bots running on this server (deploy/bot.sh) talk to the Java server directly.
# When it moves between port 80 and 127.0.0.1:8080, point them at the new place.
update_bots() {
  local url="$1" unit
  for unit in /etc/systemd/system/pixel-*-bot.service; do
    [ -f "$unit" ] || continue
    if ! grep -q -- "--server $url\( \|$\)" "$unit"; then
      sudo sed -i "s#--server [^ ]*#--server $url#" "$unit"
      sudo systemctl daemon-reload
      sudo systemctl try-restart "$(basename "$unit")"
      echo "Bot $(basename "$unit" .service) now talks to $url"
    fi
  done
}

wait_for() { # wait_for <url> [curl options...]: up to ~60 s
  local url="$1"
  shift
  for _ in $(seq 1 30); do
    if curl -fsS -o /dev/null "$@" "$url" 2>/dev/null; then
      return 0
    fi
    sleep 2
  done
  return 1
}

# Restarts the server and waits until <url> answers. If it does not start inside its
# sandbox, tries once more without the sandbox so the site stays up, and says so.
start_app() {
  local url="$1" sandbox=/etc/systemd/system/pixel-battle.service.d/sandbox.conf
  sudo systemctl restart pixel-battle
  if wait_for "$url"; then
    return 0
  fi
  if [ -f "$sandbox" ]; then
    echo "Server did not start inside its sandbox. Last log lines:"
    sudo journalctl -u pixel-battle -n 20 --no-pager -o cat
    sudo rm -f "$sandbox"
    sudo systemctl daemon-reload
    sudo systemctl restart pixel-battle
    if wait_for "$url"; then
      echo
      echo "WARNING: the server is running WITHOUT its sandbox. Send the log lines above"
      echo "         to whoever maintains it."
      echo
      return 0
    fi
  fi
  echo "Server did not answer. Last log lines:"
  sudo journalctl -u pixel-battle -n 30 --no-pager
  return 1
}

if [ -z "$DOMAIN" ]; then
  # Plain http: the Java server itself answers on port 80
  if systemctl list-unit-files caddy.service >/dev/null 2>&1; then
    sudo systemctl disable --now caddy >/dev/null 2>&1 || true
  fi
  : | sudo tee "$CONF/env" >/dev/null
  start_app "http://localhost/api/stats" || exit 1
  update_bots "http://127.0.0.1"
  echo "Server is running on plain http (no domain set)."
  exit 0
fi

# ---------- HTTPS with Caddy ----------
# Caddy answers on 80 and 443, gets and renews a free Let's Encrypt certificate by
# itself, and passes requests to the Java server, which now listens only inside the
# machine. Caddy replaces any X-Forwarded-For a client sends with the real address,
# so the server can trust that one header.
echo "Setting up HTTPS for $DOMAIN..."
# The domain must point only to this server. Registrars often add a "parking" record
# of their own; then visitors land on the registrar's page part of the time.
MY_IP="$(curl -fsS -m 10 https://api.ipify.org || true)"
DOMAIN_IPS="$(getent ahostsv4 "$DOMAIN" | awk '{print $1}' | sort -u)"
if [ -n "$MY_IP" ] && [ -n "$DOMAIN_IPS" ] && [ "$DOMAIN_IPS" != "$MY_IP" ]; then
  echo
  echo "WARNING: $DOMAIN points to: $(echo $DOMAIN_IPS)"
  echo "         but this server is $MY_IP. Delete the other A records at your registrar,"
  echo "         or visitors (and Let's Encrypt) will sometimes reach someone else's server."
  echo
fi
open_port 443

if [ ! -x /usr/local/bin/caddy ]; then
  case "$(uname -m)" in
    x86_64) CARCH=amd64 ;;
    aarch64 | arm64) CARCH=arm64 ;;
    *) echo "Unsupported CPU: $(uname -m)"; exit 1 ;;
  esac
  echo "Downloading Caddy..."
  curl -fsSL -o /tmp/caddy "https://caddyserver.com/api/download?os=linux&arch=$CARCH"
  sudo install -m 755 /tmp/caddy /usr/local/bin/caddy
  rm -f /tmp/caddy
fi
/usr/local/bin/caddy version | head -1

if ! id caddy >/dev/null 2>&1; then
  sudo useradd --system --home-dir /var/lib/caddy --create-home --shell /sbin/nologin caddy
fi
sudo mkdir -p /etc/caddy /var/lib/caddy
sudo chown caddy: /var/lib/caddy
# The second block sends every other plain-http visit (old links to the bare IP, for
# example) to the https address. Requests for the domain itself and Let's Encrypt's
# checks are handled by the first block, which is more specific.
# www.<domain> gets its own redirect, but only if its DNS points to this server too;
# otherwise Caddy would keep failing to get a certificate for it.
WWW_BLOCK=""
domain_ips="$(getent ahostsv4 "$DOMAIN" | awk '{print $1}' | sort -u | tr '\n' ' ')"
www_ips="$(getent ahostsv4 "www.$DOMAIN" | awk '{print $1}' | sort -u | tr '\n' ' ')"
if [ -n "$www_ips" ] && [ "$www_ips" = "$domain_ips" ]; then
  WWW_BLOCK="www.$DOMAIN {
	redir https://$DOMAIN{uri} 308
}
"
  echo "www.$DOMAIN points here too: it will redirect to $DOMAIN"
fi
sudo tee /etc/caddy/Caddyfile >/dev/null <<CADDY
$DOMAIN {
	reverse_proxy 127.0.0.1:8080
}

${WWW_BLOCK}
http:// {
	redir https://$DOMAIN{uri} 308
}
CADDY
sudo install -m 644 ~/caddy.service /etc/systemd/system/caddy.service
if has restorecon; then
  sudo restorecon -R /usr/local/bin/caddy /etc/caddy /var/lib/caddy /etc/systemd/system/caddy.service || true
fi

# Check the configuration before touching anything that is running
if ! sudo /usr/local/bin/caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>/tmp/caddy-validate.log; then
  echo "Caddy rejected its configuration, nothing was changed:"
  tail -5 /tmp/caddy-validate.log
  exit 1
fi

# Move the Java server off port 80 first, then start Caddy there
printf 'PORT=8080\nBIND=127.0.0.1\nTRUST_PROXY=true\nCLIENT_IP_HEADER=X-Forwarded-For\n' | sudo tee "$CONF/env" >/dev/null
start_app "http://127.0.0.1:8080/api/stats" || exit 1
update_bots "http://127.0.0.1:8080"
sudo systemctl daemon-reload
sudo systemctl enable caddy >/dev/null 2>&1
sudo systemctl restart caddy

echo "Waiting for the certificate (up to a minute)..."
# --resolve sends the request to this machine while checking the certificate for the domain
if wait_for "https://$DOMAIN/api/stats" --resolve "$DOMAIN:443:127.0.0.1"; then
  echo "Server is running: https://$DOMAIN/"
  exit 0
fi
echo "Caddy could not get a certificate yet. Last log lines:"
sudo journalctl -u caddy -n 25 --no-pager -o cat
echo
echo "Check that $DOMAIN points to this server's public IP, and that ports 80 and 443"
echo "are open in the Oracle Cloud security list (Ingress Rules, TCP, source 0.0.0.0/0)."
exit 1
