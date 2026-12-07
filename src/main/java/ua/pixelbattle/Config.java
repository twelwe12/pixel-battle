package ua.pixelbattle;

import java.nio.file.Path;

/**
 * All settings come from environment variables, so they are easy
 * to change on a host without rebuilding.
 */
public record Config(
        int port,
        int width,
        int height,
        int rateBurst,
        double ratePerSecond,
        Path dataDir,
        boolean trustProxy,
        int broadcastMs,
        int snapshotSeconds) {

    public static Config fromEnv() {
        int width = intEnv("CANVAS_WIDTH", 1000);
        int height = intEnv("CANVAS_HEIGHT", 1000);
        if (width < 16 || height < 16 || width > 2048 || height > 2048) {
            throw new IllegalArgumentException("CANVAS_WIDTH/CANVAS_HEIGHT must be between 16 and 2048");
        }
        return new Config(
                intEnv("PORT", 8080),
                width,
                height,
                Math.max(1, intEnv("RATE_BURST", 10)),
                Math.max(0.01, doubleEnv("RATE_PER_SECOND", 0.5)),
                Path.of(env("DATA_DIR", "data")),
                Boolean.parseBoolean(env("TRUST_PROXY", "false")),
                Math.max(16, intEnv("BROADCAST_MS", 100)),
                Math.max(5, intEnv("SNAPSHOT_SECONDS", 30)));
    }

    private static String env(String name, String def) {
        String v = System.getenv(name);
        return v == null || v.isBlank() ? def : v.trim();
    }

    private static int intEnv(String name, int def) {
        return Integer.parseInt(env(name, String.valueOf(def)));
    }

    private static double doubleEnv(String name, double def) {
        return Double.parseDouble(env(name, String.valueOf(def)));
    }
}
