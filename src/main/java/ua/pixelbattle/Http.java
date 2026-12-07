package ua.pixelbattle;

import com.sun.net.httpserver.HttpExchange;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Small HTTP helpers, no third-party libraries. */
final class Http {

    private static final Pattern JSON_INT = Pattern.compile("\"(\\w+)\"\\s*:\\s*(-?\\d+)");

    static void send(HttpExchange ex, int status, String contentType, byte[] body) throws IOException {
        ex.getResponseHeaders().set("Content-Type", contentType);
        ex.sendResponseHeaders(status, body.length == 0 ? -1 : body.length);
        if (body.length > 0) {
            try (OutputStream out = ex.getResponseBody()) {
                out.write(body);
            }
        }
    }

    static void json(HttpExchange ex, int status, String json) throws IOException {
        ex.getResponseHeaders().set("Cache-Control", "no-store");
        send(ex, status, "application/json; charset=utf-8", json.getBytes(StandardCharsets.UTF_8));
    }

    static void error(HttpExchange ex, int status, String code, String message) throws IOException {
        json(ex, status, "{\"error\":\"" + code + "\",\"message\":\"" + message.replace("\"", "'") + "\"}");
    }

    static Map<String, String> query(HttpExchange ex) {
        return parseForm(ex.getRequestURI().getRawQuery());
    }

    static Map<String, String> parseForm(String raw) {
        Map<String, String> map = new HashMap<>();
        if (raw == null || raw.isEmpty()) {
            return map;
        }
        for (String pair : raw.split("&")) {
            int eq = pair.indexOf('=');
            String k = eq < 0 ? pair : pair.substring(0, eq);
            String v = eq < 0 ? "" : pair.substring(eq + 1);
            map.put(URLDecoder.decode(k, StandardCharsets.UTF_8), URLDecoder.decode(v, StandardCharsets.UTF_8));
        }
        return map;
    }

    /**
     * Parses the request body: JSON like {"x":1,"y":2,"color":3}
     * or a form like x=1&y=2&color=3. Reads at most 4 KB.
     */
    static Map<String, String> body(HttpExchange ex) throws IOException {
        byte[] data;
        try (InputStream in = ex.getRequestBody()) {
            data = in.readNBytes(4096);
        }
        String text = new String(data, StandardCharsets.UTF_8).trim();
        if (text.startsWith("{")) {
            Map<String, String> map = new HashMap<>();
            Matcher m = JSON_INT.matcher(text);
            while (m.find()) {
                map.put(m.group(1), m.group(2));
            }
            return map;
        }
        return parseForm(text);
    }

    static Integer intParam(Map<String, String> params, String name) {
        String v = params.get(name);
        if (v == null) {
            return null;
        }
        try {
            return Integer.parseInt(v.trim());
        } catch (NumberFormatException e) {
            return null;
        }
    }

    /** Client IP. Behind a proxy (Render, Cloudflare, ...) it comes from X-Forwarded-For. */
    static String clientIp(HttpExchange ex, boolean trustProxy) {
        if (trustProxy) {
            String cf = ex.getRequestHeaders().getFirst("CF-Connecting-IP");
            if (cf != null && !cf.isBlank()) {
                return cf.trim();
            }
            String fwd = ex.getRequestHeaders().getFirst("X-Forwarded-For");
            if (fwd != null && !fwd.isBlank()) {
                return fwd.split(",")[0].trim();
            }
        }
        return ex.getRemoteAddress().getAddress().getHostAddress();
    }

    static boolean acceptsGzip(HttpExchange ex) {
        String enc = ex.getRequestHeaders().getFirst("Accept-Encoding");
        return enc != null && enc.contains("gzip");
    }

    private Http() {
    }
}
