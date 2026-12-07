package ua.pixelbattle;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;

import java.io.IOException;
import java.util.Map;

/**
 * Public API. The site and the bots use the same one: the site is just another client.
 *
 * GET  /api/info        canvas size, palette, limits
 * GET  /api/canvas      the whole canvas: width*height bytes, each byte is a color index
 * GET  /api/canvas.png  the canvas as an image
 * GET  /api/pixel?x&y   color of one pixel
 * POST /api/pixel       place a pixel: {"x":1,"y":2,"color":3} (409 if it already has that color)
 * GET  /api/me          how many tokens your IP address has left
 * GET  /api/stats       people online and total pixels placed
 * GET  /api/stream      live stream of changes (Server-Sent Events)
 */
final class Api implements HttpHandler {

    private final Config cfg;
    private final Canvas canvas;
    private final RateLimiter limiter;
    private final StreamHub hub;
    private final String infoJson;

    Api(Config cfg, Canvas canvas, RateLimiter limiter, StreamHub hub) {
        this.cfg = cfg;
        this.canvas = canvas;
        this.limiter = limiter;
        this.hub = hub;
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
                ex.getResponseHeaders().set("Access-Control-Allow-Headers", "Content-Type");
                ex.getResponseHeaders().set("Access-Control-Max-Age", "86400");
                ex.sendResponseHeaders(204, -1);
                return;
            }
            String path = ex.getRequestURI().getPath();
            boolean get = method.equals("GET");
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
                case "/api/me" -> requireGet(ex, get, () -> me(ex));
                case "/api/stats" -> requireGet(ex, get, () -> Http.json(ex, 200,
                        "{\"online\":" + hub.online() + ",\"placed\":" + canvas.totalPlaced() + "}"));
                case "/api/stream" -> requireGet(ex, get, () -> hub.serve(ex));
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

    private void getPixel(HttpExchange ex) throws IOException {
        Map<String, String> q = Http.query(ex);
        Integer x = Http.intParam(q, "x");
        Integer y = Http.intParam(q, "y");
        if (x == null || y == null || !canvas.inBounds(x, y)) {
            Http.error(ex, 400, "bad_request", "Need x and y inside the canvas");
            return;
        }
        Http.json(ex, 200, "{\"x\":" + x + ",\"y\":" + y + ",\"color\":" + canvas.get(x, y) + "}");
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
        // Repainting a pixel with its own color changes nothing, so it is refused
        // and does not cost a token.
        if (canvas.get(x, y) == color) {
            Http.error(ex, 409, "same_color", "Pixel (" + x + ", " + y + ") already has color " + color);
            return;
        }
        RateLimiter.Status s = limiter.tryAcquire(Http.clientIp(ex, cfg.trustProxy()));
        if (!s.allowed()) {
            ex.getResponseHeaders().set("Retry-After", String.valueOf((s.retryAfterMs() + 999) / 1000));
            Http.json(ex, 429, "{\"error\":\"rate_limited\",\"retryAfterMs\":" + s.retryAfterMs() + "}");
            return;
        }
        canvas.set(x, y, color);
        Http.json(ex, 200, "{\"ok\":true,\"tokens\":" + s.tokens() + ",\"nextTokenMs\":" + s.retryAfterMs() + "}");
    }

    private void me(HttpExchange ex) throws IOException {
        RateLimiter.Status s = limiter.peek(Http.clientIp(ex, cfg.trustProxy()));
        Http.json(ex, 200, "{\"tokens\":" + s.tokens() + ",\"burst\":" + limiter.burst()
                + ",\"nextTokenMs\":" + s.retryAfterMs() + "}");
    }
}
