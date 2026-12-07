package ua.pixelbattle;

import java.util.concurrent.ConcurrentHashMap;

/**
 * A token bucket per IP address: up to {@code burst} tokens, each pixel costs
 * one token, and tokens refill at {@code perSecond}. This is not bot protection,
 * it is a rule of the game: every address draws at the same speed.
 */
public final class RateLimiter {

    public record Status(boolean allowed, int tokens, long retryAfterMs) {
    }

    private static final class Bucket {
        double tokens;
        long lastNanos;

        Bucket(double tokens, long lastNanos) {
            this.tokens = tokens;
            this.lastNanos = lastNanos;
        }
    }

    private final int burst;
    private final double perSecond;
    private final ConcurrentHashMap<String, Bucket> buckets = new ConcurrentHashMap<>();

    public RateLimiter(int burst, double perSecond) {
        this.burst = burst;
        this.perSecond = perSecond;
    }

    public int burst() {
        return burst;
    }

    public double perSecond() {
        return perSecond;
    }

    /** Tries to spend one token. */
    public Status tryAcquire(String key) {
        Bucket b = buckets.computeIfAbsent(key, k -> new Bucket(burst, System.nanoTime()));
        synchronized (b) {
            refill(b);
            if (b.tokens >= 1) {
                b.tokens -= 1;
                return new Status(true, (int) b.tokens, msUntilNext(b));
            }
            return new Status(false, 0, msUntilNext(b));
        }
    }

    /** Current state without spending a token. */
    public Status peek(String key) {
        Bucket b = buckets.get(key);
        if (b == null) {
            return new Status(true, burst, 0);
        }
        synchronized (b) {
            refill(b);
            return new Status(b.tokens >= 1, (int) b.tokens, msUntilNext(b));
        }
    }

    /**
     * Drops completely full buckets: they are no different from new ones,
     * so memory does not grow from one-off visitors.
     */
    public void cleanup() {
        buckets.entrySet().removeIf(e -> {
            Bucket b = e.getValue();
            synchronized (b) {
                refill(b);
                return b.tokens >= burst;
            }
        });
    }

    private void refill(Bucket b) {
        long now = System.nanoTime();
        double add = (now - b.lastNanos) / 1e9 * perSecond;
        if (add > 0) {
            b.tokens = Math.min(burst, b.tokens + add);
            b.lastNanos = now;
        }
    }

    private long msUntilNext(Bucket b) {
        if (b.tokens >= burst) {
            return 0;
        }
        double missing = 1 - (b.tokens - Math.floor(b.tokens));
        return (long) Math.ceil(missing / perSecond * 1000);
    }
}
