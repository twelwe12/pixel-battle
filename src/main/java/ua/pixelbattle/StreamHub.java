package ua.pixelbattle;

import com.sun.net.httpserver.Headers;
import com.sun.net.httpserver.HttpExchange;

import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;

/**
 * Live stream of changes over Server-Sent Events (a plain HTTP request whose
 * response never ends). Browsers read it with EventSource, and almost any
 * language can read it without libraries.
 *
 * Each client gets its own thread and queue. A client that reads too
 * slowly and overflows its queue is disconnected; it reconnects and reloads
 * the canvas.
 */
public final class StreamHub {

    private static final class Client {
        final ArrayBlockingQueue<String> queue = new ArrayBlockingQueue<>(512);
        volatile boolean closed;
    }

    private final Set<Client> clients = ConcurrentHashMap.newKeySet();

    public int online() {
        return clients.size();
    }

    public void broadcast(String event, String data) {
        String message = "event: " + event + "\ndata: " + data + "\n\n";
        for (Client c : clients) {
            if (!c.queue.offer(message)) {
                c.closed = true;
            }
        }
    }

    /** Serves one SSE connection. Returns when the client disconnects. */
    public void serve(HttpExchange ex) throws IOException {
        Headers h = ex.getResponseHeaders();
        h.set("Content-Type", "text/event-stream; charset=utf-8");
        h.set("Cache-Control", "no-cache, no-transform");
        h.set("X-Accel-Buffering", "no");
        ex.sendResponseHeaders(200, 0);

        Client client = new Client();
        clients.add(client);
        OutputStream out = ex.getResponseBody();
        List<String> batch = new ArrayList<>();
        try {
            write(out, "retry: 2000\n\nevent: online\ndata: " + clients.size() + "\n\n");
            while (!client.closed) {
                String first = client.queue.poll(15, TimeUnit.SECONDS);
                if (first == null) {
                    write(out, ": ping\n\n"); // keeps proxies from closing a quiet connection
                    continue;
                }
                batch.clear();
                batch.add(first);
                client.queue.drainTo(batch);
                write(out, String.join("", batch));
            }
        } catch (IOException | InterruptedException ignored) {
            // client disconnected
        } finally {
            clients.remove(client);
        }
    }

    private static void write(OutputStream out, String s) throws IOException {
        out.write(s.getBytes(StandardCharsets.UTF_8));
        out.flush();
    }
}
