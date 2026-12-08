package ua.pixelbattle;

import com.sun.net.httpserver.HttpServer;

import java.net.InetSocketAddress;
import java.nio.file.Path;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/**
 * Pixel battle with zero dependencies: just JDK 21.
 * Run: java -jar pixel-battle.jar
 */
public final class Main {

    public static void main(String[] args) throws Exception {
        // A connection that doesn't send a complete request within 30 seconds is closed.
        // Browsers open spare connections in advance and internet scanners open idle
        // ones; without this limit each would hold a thread forever. Must be set before
        // the HTTP server classes load.
        System.setProperty("sun.net.httpserver.maxReqTime", "30");

        Config cfg = Config.fromEnv();
        Canvas canvas = new Canvas(cfg.width(), cfg.height());
        Path snapshot = cfg.dataDir().resolve("canvas.bin");
        canvas.load(snapshot);

        RateLimiter limiter = new RateLimiter(cfg.rateBurst(), cfg.ratePerSecond());
        StreamHub hub = new StreamHub(cfg.maxStreams(), cfg.maxStreamsPerIp());
        Players players = new Players();
        players.load(cfg.dataDir());
        Timelapse timelapse = new Timelapse(cfg.dataDir(), cfg.timelapseMaxFrames());

        HttpServer server = HttpServer.create(new InetSocketAddress(cfg.bind(), cfg.port()), 1024);
        // Regular (platform) threads, not virtual ones. The JDK's built-in server does its
        // socket reads and writes inside synchronized blocks, and on Java 21 that pins a
        // virtual thread to its carrier. A small VM has only 1-2 carriers, so one or two
        // silent or slow clients would freeze the whole server. With platform threads a
        // stuck client only blocks its own thread.
        server.setExecutor(Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "http");
            t.setDaemon(true);
            return t;
        }));
        server.createContext("/api/", new Api(cfg, canvas, limiter, hub, players, timelapse));
        server.createContext("/", new StaticFiles("static"));

        ScheduledExecutorService tasks = Executors.newSingleThreadScheduledExecutor();
        every(tasks, cfg.broadcastMs(), () -> {
            int[] changes = canvas.drainPending();
            if (changes != null) {
                hub.broadcast("pixels", encode(changes, canvas.width()));
            }
        });
        every(tasks, 5_000, () -> hub.broadcast("online", String.valueOf(hub.online())));
        // The top 10 bots, checked every second and sent only when something in it changed.
        // Cheap: about 0.05 ms with 1000 bots.
        String[] lastLeaderboard = {""};
        every(tasks, 1_000, () -> {
            String top = Api.leaderboardJson(canvas.owners(), 10);
            if (!top.equals(lastLeaderboard[0])) {
                lastLeaderboard[0] = top;
                hub.broadcast("leaderboard", top);
            }
        });
        every(tasks, cfg.snapshotSeconds() * 1000L, () -> {
            canvas.saveIfDirty(snapshot);
            players.saveIfDirty(cfg.dataDir());
        });
        every(tasks, 60_000, limiter::cleanup);
        if (cfg.timelapseMinutes() > 0) {
            timelapse.capture(canvas); // a first frame right away
            every(tasks, cfg.timelapseMinutes() * 60_000L, () -> timelapse.capture(canvas));
        }

        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            try {
                canvas.saveIfDirty(snapshot);
                players.saveIfDirty(cfg.dataDir());
                System.out.println("Canvas saved");
            } catch (Exception e) {
                System.err.println("Could not save canvas: " + e);
            }
        }));

        server.start();
        System.out.printf("Pixel battle on http://localhost:%d  (canvas %dx%d, %d px burst, %.2f px/s per IP)%n",
                cfg.port(), cfg.width(), cfg.height(), cfg.rateBurst(), cfg.ratePerSecond());
    }

    /** A batch of changes as a flat JSON array: [x,y,color, x,y,color, ...] */
    static String encode(int[] changes, int width) {
        StringBuilder sb = new StringBuilder(changes.length * 12 + 2).append('[');
        for (int i = 0; i < changes.length; i++) {
            int index = changes[i] >>> 8;
            int color = changes[i] & 0xFF;
            if (i > 0) {
                sb.append(',');
            }
            sb.append(index % width).append(',').append(index / width).append(',').append(color);
        }
        return sb.append(']').toString();
    }

    private interface Task {
        void run() throws Exception;
    }

    private static void every(ScheduledExecutorService ses, long ms, Task task) {
        ses.scheduleAtFixedRate(() -> {
            try {
                task.run();
            } catch (Exception e) {
                System.err.println("Background task failed: " + e);
            }
        }, ms, ms, TimeUnit.MILLISECONDS);
    }
}
