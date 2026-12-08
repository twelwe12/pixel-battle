package ua.pixelbattle;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.List;
import java.util.stream.Stream;

/**
 * Canvas history for the timelapse player. Every few minutes, if the canvas changed,
 * its gzipped bytes (the same format as GET /api/canvas) are saved as
 * {@code timelapse/<unix seconds>.gz}.
 *
 * To keep the folder from growing without end, when there are more than
 * {@code maxFrames} frames every second one is deleted. The whole history stays,
 * just with fewer frames: a long timelapse gets coarser instead of losing its start.
 */
public final class Timelapse {

    private final Path dir;
    private final int maxFrames;
    private final List<Long> frames = new ArrayList<>(); // unix seconds, oldest first; guarded by this
    private long lastVersion = -1;

    public Timelapse(Path dataDir, int maxFrames) throws IOException {
        this.dir = dataDir.resolve("timelapse");
        this.maxFrames = Math.max(10, maxFrames);
        Files.createDirectories(dir);
        try (Stream<Path> files = Files.list(dir)) {
            files.map(p -> p.getFileName().toString())
                    .filter(n -> n.matches("\\d{1,12}\\.gz"))
                    .map(n -> Long.parseLong(n.substring(0, n.length() - 3)))
                    .sorted()
                    .forEach(frames::add);
        }
        System.out.println("Timelapse: " + frames.size() + " frames");
    }

    /** Saves a frame if the canvas changed since the last one. */
    public void capture(Canvas canvas) throws IOException {
        long version = canvas.version();
        if (version == lastVersion) {
            return;
        }
        byte[] gz = canvas.gzipped();
        long now = System.currentTimeMillis() / 1000;
        synchronized (this) {
            if (!frames.isEmpty() && frames.get(frames.size() - 1) >= now) {
                return; // clock went back, or two captures in one second
            }
            Path tmp = dir.resolve(now + ".gz.tmp");
            Files.write(tmp, gz);
            Files.move(tmp, dir.resolve(now + ".gz"), StandardCopyOption.REPLACE_EXISTING);
            frames.add(now);
            lastVersion = version;
            while (frames.size() > maxFrames) {
                thin();
            }
        }
    }

    /** Deletes every second frame, keeping the first and the last. */
    private void thin() throws IOException {
        List<Long> kept = new ArrayList<>();
        for (int i = 0; i < frames.size(); i++) {
            if (i % 2 == 0 || i == frames.size() - 1) {
                kept.add(frames.get(i));
            } else {
                Files.deleteIfExists(dir.resolve(frames.get(i) + ".gz"));
            }
        }
        frames.clear();
        frames.addAll(kept);
    }

    /** {"frames":[t1,t2,...]}: unix seconds of every saved frame, oldest first. */
    public synchronized String listJson() {
        StringBuilder sb = new StringBuilder(frames.size() * 11 + 16).append("{\"frames\":[");
        for (int i = 0; i < frames.size(); i++) {
            if (i > 0) {
                sb.append(',');
            }
            sb.append(frames.get(i));
        }
        return sb.append("]}").toString();
    }

    /** The gzipped canvas saved at that time, or null if there is no such frame. */
    public byte[] frame(long time) throws IOException {
        synchronized (this) {
            if (!frames.contains(time)) {
                return null;
            }
        }
        try {
            return Files.readAllBytes(dir.resolve(time + ".gz"));
        } catch (java.nio.file.NoSuchFileException e) {
            return null; // thinned away just now
        }
    }
}
