package ua.pixelbattle;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Map;

/**
 * Public API. The site and the bots use the same one: the site is just another client.
 *
 * GET  /api/info        canvas size, palette, limits
 * GET  /api/canvas      the whole canvas: width*height bytes, each byte is a color index
 * GET  /api/canvas.png  the canvas as an image
 * GET  /api/pixel?x&y   color of one pixel and the bot or player that painted it
 * POST /api/pixel       place a pixel: {"x":1,"y":2,"color":3} (409 if it already has that color).
 *                       Send the header X-Bot-Name: my-bot to appear on the leaderboard.
 * GET  /api/leaderboard bots and people holding the most pixels right now
 * POST /api/nick        nickname for people on the site: {"nick":"Ostap","token":"<secret>"}
 * GET  /api/me          how many tokens your IP address has left, and its nickname
 * GET  /api/stats       people online and total pixels placed
 * GET  /api/stream      live stream of changes (Server-Sent Events)
 * GET  /api/timelapse   times (unix seconds) of the saved canvas history: {"frames":[...]}
 * GET  /api/timelapse/T the canvas as it was at time T, in the /api/canvas format
 */
final class Api implements HttpHandler {

    private final Config cfg;
    private final Canvas canvas;
    private final RateLimiter limiter;
    private final StreamHub hub;
    private final Players players;
    private final Timelapse timelapse;
    private final String infoJson;

    Api(Config cfg, Canvas canvas, RateLimiter limiter, StreamHub hub, Players players, Timelapse timelapse) {
        this.cfg = cfg;
        this.canvas = canvas;
        this.limiter = limiter;
        this.hub = hub;
        this.players = players;
        this.timelapse = timelapse;
        StringBuilder palette = new StringBuilder();
        for (int i = 0; i < Palette.SIZE; i++) {
            palette.append(i == 0 ? "" : ",").append('"').append(Palette.HEX[i]).append('"');
        }
        this.infoJson = "{\"width\":" + canvas.width()
                + ",\"height\":" + canvas.height()
                + ",\"palette\":[" + palette + "]"
                + ",\"rateLimit\":{\"burst\":" + limiter.burst() + ",\"perSecond\":" + limiter.perSecond() + "}}";
    }

    @Override
    public void handle(HttpExchange ex) throws IOException {
        try {
            ex.getResponseHeaders().set("Access-Control-Allow-Origin", "*");
            String method = ex.getRequestMethod();
            if (method.equals("OPTIONS")) {
                ex.getResponseHeaders().set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
                ex.getResponseHeaders().set("Access-Control-Allow-Headers", "Content-Type, X-Bot-Name");
                ex.getResponseHeaders().set("Access-Control-Max-Age", "86400");
                ex.sendResponseHeaders(204, -1);
                return;
            }
            String path = ex.getRequestURI().getPath();
            boolean get = method.equals("GET");
            if (path.startsWith("/api/timelapse/")) {
                requireGet(ex, get, () -> timelapseFrame(ex, path.substring("/api/timelapse/".length())));
                return;
            }
            switch (path) {
                case "/api/info" -> requireGet(ex, get, () -> Http.json(ex, 200, infoJson));
                case "/api/canvas" -> requireGet(ex, get, () -> canvasBytes(ex));
                case "/api/canvas.png" -> requireGet(ex, get, () -> {
                    ex.getResponseHeaders().set("Cache-Control", "no-store");
                    Http.send(ex, 200, "image/png", canvas.png());
                });
                case "/api/pixel" -> {
                    if (get) {
                        getPixel(ex);
                    } else if (method.equals("POST")) {
                        placePixel(ex);
                    } else {
                        Http.error(ex, 405, "method_not_allowed", "Use GET or POST");
                    }
                }
                case "/api/leaderboard" -> requireGet(ex, get, () -> {
                    Integer limit = Http.intParam(Http.query(ex), "limit");
                    int n = limit == null ? 10 : Math.max(1, Math.min(100, limit));
                    Http.json(ex, 200, leaderboardJson(canvas.owners(), n));
                });
                case "/api/nick" -> {
                    if (method.equals("POST")) {
                        setNick(ex);
                    } else {
                        Http.error(ex, 405, "method_not_allowed", "Use POST");
                    }
                }
                case "/api/me" -> requireGet(ex, get, () -> me(ex));
                case "/api/stats" -> requireGet(ex, get, () -> Http.json(ex, 200,
                        "{\"online\":" + hub.online() + ",\"placed\":" + canvas.totalPlaced() + "}"));
                case "/api/timelapse" -> requireGet(ex, get, () -> Http.json(ex, 200, timelapse.listJson()));
                case "/api/stream" -> requireGet(ex, get, () -> hub.serve(ex, Http.clientIp(ex, cfg)));
                default -> Http.error(ex, 404, "not_found", "Unknown endpoint, see GET /api/info");
            }
        } catch (Exception e) {
            try {
                Http.error(ex, 500, "internal", String.valueOf(e.getMessage()));
            } catch (Exception ignored) {
                // headers already sent, nothing more we can do
            }
        } finally {
            ex.close();
        }
    }

    private interface IoAction {
        void run() throws IOException;
    }

    private static void requireGet(HttpExchange ex, boolean get, IoAction action) throws IOException {
        if (get) {
            action.run();
        } else {
            Http.error(ex, 405, "method_not_allowed", "Use GET");
        }
    }

    private void canvasBytes(HttpExchange ex) throws IOException {
        var h = ex.getResponseHeaders();
        h.set("Cache-Control", "no-store");
        h.set("X-Width", String.valueOf(canvas.width()));
        h.set("X-Height", String.valueOf(canvas.height()));
        h.set("Access-Control-Expose-Headers", "X-Width, X-Height");
        if (Http.acceptsGzip(ex)) {
            h.set("Content-Encoding", "gzip");
            Http.send(ex, 200, "application/octet-stream", canvas.gzipped());
        } else {
            Http.send(ex, 200, "application/octet-stream", canvas.copyPixels());
        }
    }

    private void timelapseFrame(HttpExchange ex, String time) throws IOException {
        byte[] gz = time.matches("\\d{1,12}") ? timelapse.frame(Long.parseLong(time)) : null;
        if (gz == null) {
            Http.error(ex, 404, "not_found", "No such frame, see GET /api/timelapse");
            return;
        }
        var h = ex.getResponseHeaders();
        h.set("Cache-Control", "public, max-age=31536000, immutable"); // a frame never changes
        if (Http.acceptsGzip(ex)) {
            h.set("Content-Encoding", "gzip");
            Http.send(ex, 200, "application/octet-stream", gz);
        } else {
            try (var in = new java.util.zip.GZIPInputStream(new java.io.ByteArrayInputStream(gz))) {
                Http.send(ex, 200, "application/octet-stream", in.readAllBytes());
            }
        }
    }

    private void getPixel(HttpExchange ex) throws IOException {
        Map<String, String> q = Http.query(ex);
        Integer x = Http.intParam(q, "x");
        Integer y = Http.intParam(q, "y");
        if (x == null || y == null || !canvas.inBounds(x, y)) {
            Http.error(ex, 400, "bad_request", "Need x and y inside the canvas");
            return;
        }
        Owners.Owner owner = canvas.owners().ownerAt(y * canvas.width() + x);
        String bot = owner != null && owner.kind() == Owners.Kind.BOT ? owner.name() : null;
        String player = owner != null && owner.kind() == Owners.Kind.PERSON ? owner.name() : null;
        Http.json(ex, 200, "{\"x\":" + x + ",\"y\":" + y + ",\"color\":" + canvas.get(x, y)
                + ",\"bot\":" + (bot == null ? "null" : Http.jsonString(bot))
                + ",\"player\":" + (player == null ? "null" : Http.jsonString(player)) + "}");
    }

    private void placePixel(HttpExchange ex) throws IOException {
        Map<String, String> params = Http.body(ex);
        params.putAll(Http.query(ex));
        Integer x = Http.intParam(params, "x");
        Integer y = Http.intParam(params, "y");
        Integer color = Http.intParam(params, "color");
        if (x == null || y == null || color == null) {
            Http.error(ex, 400, "bad_request", "Send x, y and color, e.g. {\"x\":10,\"y\":20,\"color\":2}");
            return;
        }
        if (!canvas.inBounds(x, y)) {
            Http.error(ex, 400, "out_of_bounds",
                    "x must be 0.." + (canvas.width() - 1) + ", y must be 0.." + (canvas.height() - 1));
            return;
        }
        if (color < 0 || color >= Palette.SIZE) {
            Http.error(ex, 400, "bad_color", "color must be 0.." + (Palette.SIZE - 1));
            return;
        }
        // Optional bot name for the leaderboard: the X-Bot-Name header, or a "bot" field
        String rawName = ex.getRequestHeaders().getFirst("X-Bot-Name");
        if (rawName != null) {
            // Header bytes arrive as Latin-1; clients that send UTF-8 (e.g. Cyrillic) need re-decoding
            rawName = new String(rawName.getBytes(StandardCharsets.ISO_8859_1), StandardCharsets.UTF_8);
        }
        if (rawName == null) {
            rawName = params.get("bot");
        }
        String botName = Owners.cleanName(rawName);
        if (rawName != null && !rawName.isBlank() && botName == null) {
            Http.error(ex, 400, "bad_name", "A bot name is 1.." + Owners.MAX_NAME_LENGTH
                    + " letters, digits, spaces, '_', '-' or '.'");
            return;
        }
        // Repainting a pixel with its own color changes nothing, so it is refused
        // and does not cost a token.
        if (canvas.get(x, y) == color) {
            Http.error(ex, 409, "same_color", "Pixel (" + x + ", " + y + ") already has color " + color);
            return;
        }
        String ip = Http.clientIp(ex, cfg);
        RateLimiter.Status s = limiter.tryAcquire(ip);
        if (!s.allowed()) {
            ex.getResponseHeaders().set("Retry-After", String.valueOf((s.retryAfterMs() + 999) / 1000));
            Http.json(ex, 429, "{\"error\":\"rate_limited\",\"retryAfterMs\":" + s.retryAfterMs() + "}");
            return;
        }
        // A named bot counts for itself; anything else counts for the nickname of this IP, if any
        int ownerId = 0;
        if (botName != null) {
            ownerId = canvas.owners().idFor(Owners.Kind.BOT, botName);
        } else {
            String nick = players.nickFor(ip);
            if (nick != null) {
                ownerId = canvas.owners().idFor(Owners.Kind.PERSON, nick);
            }
        }
        canvas.set(x, y, color, ownerId);
        Http.json(ex, 200, "{\"ok\":true,\"tokens\":" + s.tokens() + ",\"nextTokenMs\":" + s.retryAfterMs() + "}");
    }

    /**
     * {"bots":[{"rank":1,"name":"heart-bot","pixels":91,"placed":120},...],"active":3,
     *  "people":[...],"activePeople":2}
     */
    static String leaderboardJson(Owners owners, int limit) {
        StringBuilder sb = new StringBuilder("{\"bots\":");
        appendTop(sb, owners, Owners.Kind.BOT, limit);
        sb.append(",\"active\":").append(owners.active(Owners.Kind.BOT)).append(",\"people\":");
        appendTop(sb, owners, Owners.Kind.PERSON, limit);
        return sb.append(",\"activePeople\":").append(owners.active(Owners.Kind.PERSON)).append('}').toString();
    }

    private static void appendTop(StringBuilder sb, Owners owners, Owners.Kind kind, int limit) {
        sb.append('[');
        int rank = 0;
        for (Owners.Entry e : owners.top(kind, limit)) {
            sb.append(rank == 0 ? "" : ",")
                    .append("{\"rank\":").append(++rank)
                    .append(",\"name\":").append(Http.jsonString(e.name()))
                    .append(",\"pixels\":").append(e.pixels())
                    .append(",\"placed\":").append(e.placed()).append('}');
        }
        sb.append(']');
    }

    private void setNick(HttpExchange ex) throws IOException {
        Map<String, String> params = Http.body(ex);
        String ip = Http.clientIp(ex, cfg);
        String nick = params.get("nick");
        // Claiming a new nickname costs one pixel from the supply, so nobody can grab thousands
        if (players.isFree(nick) && Owners.cleanName(nick) != null) {
            RateLimiter.Status s = limiter.tryAcquire(ip);
            if (!s.allowed()) {
                Http.json(ex, 429, "{\"error\":\"rate_limited\",\"retryAfterMs\":" + s.retryAfterMs() + "}");
                return;
            }
        }
        switch (players.setNick(ip, nick, params.get("token"))) {
            case CLAIMED, MOVED -> Http.json(ex, 200, "{\"nick\":" + Http.jsonString(players.nickFor(ip)) + "}");
            case TAKEN -> Http.error(ex, 409, "nick_taken", "This nickname belongs to someone else");
            case BAD_NAME -> Http.error(ex, 400, "bad_name", "A nickname is 1.." + Owners.MAX_NAME_LENGTH
                    + " letters, digits, spaces, '_', '-' or '.'");
            case BAD_TOKEN -> Http.error(ex, 400, "bad_token", "Send a random token of 16..128 characters");
        }
    }

    private void me(HttpExchange ex) throws IOException {
        String ip = Http.clientIp(ex, cfg);
        RateLimiter.Status s = limiter.peek(ip);
        String nick = players.nickFor(ip);
        Http.json(ex, 200, "{\"tokens\":" + s.tokens() + ",\"burst\":" + limiter.burst()
                + ",\"nextTokenMs\":" + s.retryAfterMs()
                + ",\"nick\":" + (nick == null ? "null" : Http.jsonString(nick)) + "}");
    }
}
