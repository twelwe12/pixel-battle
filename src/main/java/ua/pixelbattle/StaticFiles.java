package ua.pixelbattle;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;

import java.io.IOException;
import java.io.InputStream;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

/** Serves the site files (index.html, app.js, style.css) from the jar resources. */
final class StaticFiles implements HttpHandler {

    private static final Pattern SAFE_NAME = Pattern.compile("[A-Za-z0-9._-]+");
    private static final Map<String, String> TYPES = Map.of(
            "html", "text/html; charset=utf-8",
            "js", "text/javascript; charset=utf-8",
            "css", "text/css; charset=utf-8",
            "svg", "image/svg+xml",
            "png", "image/png",
            "ico", "image/x-icon");

    private final String root;
    private final Map<String, byte[]> cache = new ConcurrentHashMap<>();

    StaticFiles(String root) {
        this.root = root;
    }

    @Override
    public void handle(HttpExchange ex) throws IOException {
        try {
            String path = ex.getRequestURI().getPath();
            String name = path.equals("/") ? "index.html" : path.substring(1);
            if (!SAFE_NAME.matcher(name).matches() || name.startsWith(".")) {
                Http.error(ex, 404, "not_found", "No such file");
                return;
            }
            byte[] data = cache.computeIfAbsent(name, this::read);
            if (data == null || data.length == 0) {
                Http.error(ex, 404, "not_found", "No such file");
                return;
            }
            String ext = name.substring(name.lastIndexOf('.') + 1);
            ex.getResponseHeaders().set("Cache-Control", "no-cache");
            Http.send(ex, 200, TYPES.getOrDefault(ext, "application/octet-stream"), data);
        } finally {
            ex.close();
        }
    }

    private byte[] read(String name) {
        try (InputStream in = StaticFiles.class.getResourceAsStream("/" + root + "/" + name)) {
            return in == null ? new byte[0] : in.readAllBytes();
        } catch (IOException e) {
            return new byte[0];
        }
    }
}
