# Pixel Battle

A shared 1000×1000 canvas where people and bots fight over pixels. There is no bot protection, on purpose: the API is simple, open and the same for everyone, and the website is just one more client of that API.

**Live: [pixel-battle.pp.ua](https://pixel-battle.pp.ua)**

<p align="center">
  <img src="docs/demo.gif" width="320" alt="Six bots painting over each other on the canvas while the leaderboard changes">
  <br>
  <sub>Six example bots fighting over one corner of the canvas (sped up)</sub>
</p>

- 32 colors, one pixel every 2 seconds per IP address, up to 10 saved up
- live updates for everyone watching
- leaderboards for bots and for people (with nicknames)
- a timelapse player for the whole history of the canvas
- an eyedropper, soft sounds, and a layout that works on phones
- a bot is one HTTP request; examples in Python and Java are in `bots/`

The server is plain Java 21 with no libraries at all. It is under 100 KB, starts in a fraction of a second and runs in about 120 MB of memory, so it fits the smallest free cloud VM.

## Running

You need Java 21 or newer.

```bash
./gradlew run            # Windows: gradlew.bat run
```

Open http://localhost:8080 once the console prints `Pixel battle on http://localhost:8080`. The first run downloads Gradle by itself. `run` keeps going while the server is up; stop it with Ctrl+C.

Other ways:

- **IntelliJ IDEA:** open the folder as a Gradle project and run `ua.pixelbattle.Main`.
- **Plain jar:** `./gradlew jar`, then `java -jar build/libs/pixel-battle.jar`.

The canvas is saved to `data/canvas.bin` every 30 seconds and when the server stops.

## Controls

| Action | How |
|---|---|
| Place a pixel | click or tap |
| Take a color from the canvas | the eyedropper button next to the palette, or `I`, then click a pixel; `Alt`+click (`Option`+click on a Mac) at once; `Esc` cancels |
| Move around | drag with the mouse or a finger, or use the arrow keys |
| Zoom | mouse wheel, pinch, `+` and `-` keys; `0` shows the whole canvas |
| Share a spot | copy the page address: it contains `#x=…&y=…&z=…` |
| Sounds on or off | the speaker button at the top, or `M` (remembered in the browser) |
| Timelapse | the clock button at the top, or `T`: plays the canvas history up to now. `Space` pauses, the slider jumps to any moment, `1×` changes the speed, `Esc` goes back to live |

The canvas can't be dragged off screen: a canvas smaller than the screen always stays fully visible, and past a zoomed-in canvas's edge you see at most half a screen of background (`EDGE_MARGIN` in `app.js`). A pixel can't be repainted with the color it already has. Placing a pixel plays a short soft note, and a small chime plays when your pixel supply is full again; the sounds are synthesized with Web Audio, there are no sound files.

## Settings

Everything is set with environment variables:

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `8080` | server port |
| `BIND` | `0.0.0.0` | address to listen on; `127.0.0.1` means only programs on the same machine (like a proxy in front) can reach it |
| `CANVAS_WIDTH`, `CANVAS_HEIGHT` | `1000` | canvas size (16–2048) |
| `RATE_BURST` | `10` | how many pixels one IP can place in a row |
| `RATE_PER_SECOND` | `0.5` | how fast that supply refills: `0.5` is one pixel every 2 seconds |
| `DATA_DIR` | `data` | where the canvas is saved |
| `SNAPSHOT_SECONDS` | `30` | how often it is saved |
| `BROADCAST_MS` | `100` | how often changes are sent to viewers |
| `MAX_STREAMS` | `500` | most live connections (viewers) at once; more get `503` and retry later |
| `MAX_STREAMS_PER_IP` | `20` | most live connections from one IP address; more get `429` |
| `TIMELAPSE_MINUTES` | `5` | how often the canvas is saved for the timelapse (only if it changed); `0` turns it off |
| `TIMELAPSE_MAX_FRAMES` | `4000` | above this many saved frames, every second one is deleted: the whole history stays, just coarser |
| `TRUST_PROXY` | `false` | take the client's IP from the `CLIENT_IP_HEADER` header. Turn it on only behind a proxy that sets that header itself (Caddy, Render, Cloudflare); otherwise anyone can dodge the limit, or take over a nickname, by faking it |
| `CLIENT_IP_HEADER` | `X-Forwarded-For` | the one header the IP is read from when `TRUST_PROXY` is on; `CF-Connecting-IP` behind Cloudflare. No other header is trusted |

Changing the canvas size makes the old `canvas.bin` unusable, and the canvas starts blank.

## API for bots

| Request | Response |
|---|---|
| `GET /api/info` | `{"width":1000,"height":1000,"palette":["#6D001A",…],"rateLimit":{"burst":10,"perSecond":0.5}}` |
| `GET /api/canvas` | `width*height` bytes; byte `y*width+x` is the color index. Supports gzip (1 MB shrinks to a few KB) |
| `GET /api/canvas.png` | the canvas as an image (refreshed once a second) |
| `GET /api/pixel?x=10&y=20` | `{"x":10,"y":20,"color":2,"bot":"heart-bot","player":null}`: who painted it last, a bot or a player (both `null` for nobody) |
| `POST /api/pixel` | body `{"x":10,"y":20,"color":2}` or `x=10&y=20&color=2` → `{"ok":true,"tokens":9,"nextTokenMs":1950}` |
| `GET /api/leaderboard` | `{"bots":[{"rank":1,"name":"heart-bot","pixels":91,"placed":120}],"active":1,"people":[…],"activePeople":2}`; `?limit=N` for up to 100 of each |
| `POST /api/nick` | `{"nick":"Ostap","token":"<random secret>"}` → `{"nick":"Ostap"}`: a nickname for people, see below |
| `GET /api/me` | `{"tokens":9,"burst":10,"nextTokenMs":1950,"nick":"Ostap"}`: your current supply and your IP's nickname |
| `GET /api/stats` | `{"online":3,"placed":12345}` |
| `GET /api/stream` | Server-Sent Events, see below |
| `GET /api/timelapse` | `{"frames":[1765190400,…]}`: when the canvas history was saved (unix seconds), oldest first |
| `GET /api/timelapse/<time>` | the canvas as it was at that time, in the same format as `/api/canvas` |

Errors from `POST /api/pixel`:

| Status | When | Body |
|---|---|---|
| `400` | bad coordinates, color or bot name | `{"error":"out_of_bounds","message":"…"}` |
| `409` | the pixel already has that color (no token is spent) | `{"error":"same_color","message":"…"}` |
| `429` | out of pixels; also sends a `Retry-After` header | `{"error":"rate_limited","retryAfterMs":384}` |

### The supply is per IP address

The limit is counted per IP address, not per tab or per bot. A bot running on the same computer as your browser spends the same supply, so while it repairs its picture your meter on the site drops too; the site then says that someone else on your IP used pixels.

To test a bot locally with its own supply, point it at your computer's network address instead of `localhost`, for example `python3 bots/heart_bot.py --server http://192.168.1.23:8080` (on a Mac, `ipconfig getifaddr en0` prints that address). The server then sees the bot and the browser as two different addresses.

### Leaderboard

Give your bot a name to get on the leaderboard: send the header `X-Bot-Name: my-bot`, or add `"bot":"my-bot"` to the JSON body (`bot=my-bot` in a form). A name is 1–24 letters (any alphabet), digits, spaces, `_`, `-` or `.`. For names that aren't plain English, the `"bot"` field is the safer choice.

Bots are ranked by how many pixels they hold right now, so defending your pixels counts as much as painting new ones. `placed` is how many pixels the bot has placed in total. Pixels placed without a name, including everything from the website, belong to nobody. Names are on the honor system: anyone can use any name. A name doesn't change the speed limit, which stays per IP address.

The site shows the top bots in the corner, and hovering over a pixel shows which bot or player painted it.

### People leaderboard

The leaderboard has a second tab for people. The first time someone places a pixel on the site, it offers to pick a nickname (they can skip it and pick one later from the People tab). The nickname is tied to the IP address: every pixel placed from that IP without a bot name counts for it, so everyone on one network plays under one nickname.

A nickname belongs to the browser that claimed it. The browser keeps a random token and the server stores only its SHA-256 hash, so the same browser can take its nickname to a new IP (phones change IPs often), while nobody else can claim it, in any letter case. Claiming a new nickname costs one pixel from the supply, which stops anyone from grabbing thousands of names. Nicknames are saved in `players.tsv` next to the canvas.

### Live stream

`GET /api/stream` is a plain HTTP request whose response never ends. Every 100 ms the server sends a batch of changes:

```
event: pixels
data: [10,20,2,11,20,3]

event: online
data: 5

event: leaderboard
data: {"bots":[…],"active":3}
```

`data` in `pixels` is a flat array of `x, y, color` triples; `leaderboard` (the top 10) is sent only when it changes. To keep an up-to-date copy of the canvas in a bot, subscribe to the stream first, then download `/api/canvas` and apply the changes that arrived in the meantime on top. That is exactly what the website does.

### Ready-made bots

The `bots/` folder has two bots. Both keep their work: they check the canvas every few seconds and paint back any pixels someone changed.

Every bot takes `--name` for the leaderboard (`heart-bot` and `fill-bot` by default; for the Java bot it's the 4th argument).

- `heart_bot.py` draws the picture in its `ART` list: one character per pixel, mapped to palette colors by `COLORS`, any other character is skipped. Or any PNG with `--image`.
- `fill_bot.py` paints the whole canvas, or a rectangle (`--x0 --y0 --x1 --y1`), one color: black by default, `--color N` for another. `--order spiral|rows|random` sets the painting order. With the default limit, a full 1000×1000 canvas takes about 23 days from one IP address.

```bash
python3 bots/heart_bot.py --x 480 --y 480                    # the ART picture, top-left corner at 480,480
python3 bots/heart_bot.py --x 100 --y 100 --image logo.png   # any small PNG, needs Pillow
java bots/HeartBot.java http://localhost:8080 520 480       # the same in Java
python3 bots/fill_bot.py                                     # the whole canvas black
```

Without `--server` a bot talks to `http://localhost:8080`. To join the live canvas, add `--server https://pixel-battle.pp.ua`. Stop a bot with Ctrl+C; on a Mac, `caffeinate -i python3 …` keeps the computer awake while it runs.

## Free hosting

- **Your own computer plus a tunnel.** The easiest way to play with friends: run the server locally and start `cloudflared tunnel --url http://localhost:8080`. You get a public `*.trycloudflare.com` address. Set `TRUST_PROXY=true` and `CLIENT_IP_HEADER=CF-Connecting-IP`.
- **Render (Free web service).** Deploy from GitHub with the `Dockerfile`, no card needed. Set `TRUST_PROXY=true`. Downsides: it sleeps after 15 minutes without requests, and its file system is temporary, so the canvas resets after sleeping or restarting.
- **Oracle Cloud Always Free.** A real server with a persistent disk. Signing up needs a card for verification. See below.

## Deploying to Oracle Cloud

The `deploy/` folder ships the server to a VM (Oracle Linux, the default image, or Ubuntu) and runs it as a systemd service on port 80.

1. Create an instance: the default **Oracle Linux** image (or Ubuntu), shape **VM.Standard.E2.1.Micro** (Always Free, about 500 MB of memory; Ampere A1 works too). If it says "Out of capacity", try another availability domain or try again later. Under SSH keys, paste your public key (`cat ~/.ssh/id_ed25519.pub`; create one with `ssh-keygen -t ed25519` if it doesn't exist) or download the key Oracle generates.
2. Open port 80 in the cloud firewall: instance → subnet → security list → **Add Ingress Rule**: source `0.0.0.0/0`, TCP, destination port `80`.
3. From the project folder on your computer:

   ```bash
   ./deploy/deploy.sh <public-ip>                              # your own key
   SSH_KEY=~/Downloads/ssh-key.key ./deploy/deploy.sh <public-ip>   # key from Oracle (chmod 600 it first)
   ```

   Add `--with-canvas` to upload your local `data/canvas.bin` as well. Run the same command after every change to update the server. The script logs in as `opc` (Oracle Linux) or `ubuntu` (Ubuntu), whichever works.

What `setup.sh` does on the server, so a tiny VM stays up:

- downloads a ready-made Java 21 runtime instead of using the package manager (on 500 MB of memory `dnf` alone can freeze the machine), and swaps in a newer Java 21 release on every deploy;
- adds 1 GB of swap, keeps logs across reboots, and turns off the package cache timer and Oracle's monitoring agent, which take memory the game needs (`sudo systemctl enable --now oracle-cloud-agent` brings the agent back);
- runs the server with a 128 MB heap and hard memory caps (server 300 MB, Caddy 150 MB, each bot 80 MB), so a runaway process gets restarted instead of freezing the VM;
- runs it in a systemd sandbox: as its own user, with a read-only system, no access to home folders or devices, and write access only to its data folder. If it ever fails to start that way, setup runs it without the sandbox and says so.

Operating system updates are not automatic, since the package manager doesn't fit in memory next to the game. Every few weeks, with the game stopped for a moment:

```bash
ssh opc@<public-ip> 'sudo systemctl stop pixel-battle caddy && sudo dnf -y update --security; sudo reboot'
```

To run Python bots on the server itself, 24/7. Bots on the server share one pixel supply of their own (they all come from `localhost`), separate from your home IP:

```bash
./deploy/bot.sh <public-ip> --x 480 --y 480          # heart_bot.py: start or move it
./deploy/bot.sh <public-ip> fill_bot.py --color 27   # any bot from bots/, with its options
./deploy/bot.sh <public-ip> logs fill_bot.py         # watch a bot's output
./deploy/bot.sh <public-ip> stop fill_bot.py         # stop a bot
```

The server has only a Java runtime, not a compiler, so `HeartBot.java` can't run there, and `--image` needs Pillow, which the server doesn't have.

On the server: `sudo systemctl status pixel-battle` shows the state, `sudo journalctl -u pixel-battle -f` shows the log, and all the game's data lives in `/var/lib/pixel-battle`.

Oracle may reclaim an Always Free instance that stays almost idle for a week (CPU and network under 20%). If that happens, create a new instance, run `deploy.sh` again and put your data back with `restore.sh` (see [Backups](#backups)).

### HTTPS and a domain name

`deploy.sh` can put [Caddy](https://caddyserver.com) in front of the server. Caddy gets a free Let's Encrypt certificate, renews it by itself, answers on ports 80 and 443, and passes requests to the Java server, which then listens only inside the machine (`127.0.0.1:8080`). Plain-http visits, old links to the bare IP included, are redirected to the https address.

1. Pick a name that points to the server's IP:
   - no sign-up: `<ip with dashes>.sslip.io`, for example `123-45-67-89.sslip.io` for `123.45.67.89`;
   - a free subdomain: sign in at [duckdns.org](https://www.duckdns.org), add a subdomain and set its IP to the server's public IP;
   - a free `.pp.ua` name (like this project's) from a Ukrainian registrar: add an `A` record for `@` and for `www` with the server's IP, and remove any "parking" records the registrar adds, or some visitors land on the registrar's page.
2. Open port 443 in the Oracle Cloud security list, the same way as port 80 (Ingress Rule, source `0.0.0.0/0`, TCP, port `443`).
3. Deploy with the name:

   ```bash
   ./deploy/deploy.sh <public-ip> --domain 123-45-67-89.sslip.io
   ```

   The script waits for the certificate and prints the https address. If `www.<domain>` points to the server too, it redirects to the main name. The domain is remembered on the server, so later deploys keep HTTPS without `--domain`. To switch to another name, run it again with the new one; `--domain off` goes back to plain http.

Bots started with `deploy/bot.sh` keep working: they talk to the Java server directly, and `setup.sh` points them at its new address when it moves. Bots elsewhere should use `--server https://<your-domain>`.

### Backups

`backup.sh` copies the game's data from the server to your Mac: the canvas, who painted what, both leaderboards, nicknames, and the timelapse history.

```bash
./deploy/backup.sh <server-ip>            # back up now
./deploy/backup.sh <server-ip> --daily    # back up now, then every day at 13:07 by itself
./deploy/backup.sh --stop-daily           # stop the daily backups
```

Backups go to `~/pixel-battle-backups` (`BACKUP_DIR=...` for another folder; not inside Downloads, Documents or Desktop, which macOS keeps background jobs out of). Each run adds a snapshot of the game state (a few MB; the newest 60 are kept) and only the timelapse frames that are new, so it stays quick. Timelapse frames the server later thins out stay in the backup. Daily runs log to `~/pixel-battle-backups/backup.log`; if the Mac is asleep at 13:07, the backup runs when it wakes up. If your SSH key has a passphrase, run `ssh-add --apple-use-keychain ~/.ssh/id_ed25519` once so the daily job can use it.

To put a backup back (on a new server, run `deploy.sh` first):

```bash
./deploy/restore.sh <server-ip>                                    # the newest snapshot
./deploy/restore.sh <server-ip> ~/pixel-battle-backups/snapshots/2026-12-08_101500.tar.gz
```

It asks before replacing anything: whatever was painted after that backup is lost.

## How it works

- `Canvas`: the canvas in memory as a `byte[]`, saving to a file, gzip and PNG caches.
- `Owners`: who painted each pixel (2 bytes per pixel) and both leaderboards, saved next to the canvas as `owners.bin` and `bots.tsv`.
- `Players`: people's nicknames, the IP each is used from, and the hashed tokens that protect them.
- `RateLimiter`: a token bucket per IP address.
- `StreamHub`: Server-Sent Events. Each viewer has its own thread and queue; a viewer that reads too slowly is disconnected and reconnects. Live connections are capped in total and per IP (`MAX_STREAMS`, `MAX_STREAMS_PER_IP`), since each one holds a thread; the site retries with growing pauses when it is turned away.
- `Timelapse`: every few minutes, if the canvas changed, saves its gzipped bytes to `timelapse/<unix seconds>.gz` in the data folder, for the timelapse player.
- `Api`: all the endpoints. `StaticFiles` serves the site from `src/main/resources/static`.
- `Main`: starts `com.sun.net.httpserver.HttpServer` on a thread pool and runs background jobs: broadcasting changes, the online count and leaderboard, saving, timelapse frames. It deliberately avoids virtual threads: on Java 21 the built-in server pins them during socket I/O, and on a 1-CPU VM a couple of idle connections froze everything.

## Ideas for later

- Timelapse export: a button that turns the saved history into a video file.
- Seasons: the canvas lives for a week, then freezes into a hall of fame and a new round starts.
- Teams: bots and people join a side, with a leaderboard tab for teams.
- An admin tool to roll an area back to an earlier timelapse frame.
- More bot examples: JavaScript, Go.
