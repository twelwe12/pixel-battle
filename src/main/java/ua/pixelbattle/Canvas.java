package ua.pixelbattle;

import javax.imageio.ImageIO;
import java.awt.image.BufferedImage;
import java.awt.image.IndexColorModel;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.Arrays;
import java.util.zip.Deflater;
import java.util.zip.GZIPOutputStream;

/**
 * The canvas lives in memory as a byte[]: one byte = the color index of one pixel.
 * 1000×1000 takes just 1 MB.
 *
 * Every change also goes into the pending buffer, which the broadcaster drains
 * every ~100 ms and sends to all viewers as one batch.
 */
public final class Canvas {

    private final int width;
    private final int height;
    private final byte[] pixels;
    private final Owners owners;
    private final Object lock = new Object();

    /** Changes not yet sent to clients, packed as (index << 8) | color. */
    private int[] pending = new int[1024];
    private int pendingCount;

    private volatile long version;
    private volatile long totalPlaced;
    private volatile boolean dirty;

    private final Object cacheLock = new Object();
    private byte[] gzipCache;
    private long gzipVersion = -1;
    private byte[] pngCache;
    private long pngBuiltAt;

    public Canvas(int width, int height) {
        this.width = width;
        this.height = height;
        this.pixels = new byte[width * height];
        this.owners = new Owners(width * height);
        Arrays.fill(pixels, (byte) Palette.DEFAULT_COLOR);
    }

    public Owners owners() {
        return owners;
    }

    public int width() {
        return width;
    }

    public int height() {
        return height;
    }

    /** Grows by one with every change; equal versions mean an equal canvas. */
    public long version() {
        return version;
    }

    public long totalPlaced() {
        return totalPlaced;
    }

    public boolean inBounds(int x, int y) {
        return x >= 0 && y >= 0 && x < width && y < height;
    }

    public int get(int x, int y) {
        return pixels[y * width + x] & 0xFF;
    }

    /** Paints a pixel. ownerId is the bot's id from {@link Owners#idFor}, or 0 for nobody. */
    public void set(int x, int y, int color, int ownerId) {
        int index = y * width + x;
        synchronized (lock) {
            pixels[index] = (byte) color;
            owners.assign(index, ownerId);
            if (pendingCount == pending.length) {
                pending = Arrays.copyOf(pending, pending.length * 2);
            }
            pending[pendingCount++] = (index << 8) | color;
            version++;
            totalPlaced++;
            dirty = true;
        }
    }

    /** Takes the pending changes, or returns null if there are none. */
    public int[] drainPending() {
        synchronized (lock) {
            if (pendingCount == 0) {
                return null;
            }
            int[] out = Arrays.copyOf(pending, pendingCount);
            pendingCount = 0;
            if (pending.length > 1 << 16) {
                pending = new int[1024];
            }
            return out;
        }
    }

    public byte[] copyPixels() {
        synchronized (lock) {
            return pixels.clone();
        }
    }

    /**
     * The canvas compressed with gzip. The cache is used only while no pixel has
     * changed since it was built, so clients always get the current state.
     */
    public byte[] gzipped() {
        synchronized (cacheLock) {
            if (gzipCache != null && gzipVersion == version) {
                return gzipCache;
            }
            byte[] snapshot;
            long snapshotVersion;
            synchronized (lock) {
                snapshot = pixels.clone();
                snapshotVersion = version;
            }
            ByteArrayOutputStream bytes = new ByteArrayOutputStream(64 * 1024);
            try (GZIPOutputStream gz = new GZIPOutputStream(bytes, 64 * 1024) {
                {
                    def.setLevel(Deflater.BEST_SPEED);
                }
            }) {
                gz.write(snapshot);
            } catch (IOException e) {
                throw new UncheckedIOException(e);
            }
            gzipCache = bytes.toByteArray();
            gzipVersion = snapshotVersion;
            return gzipCache;
        }
    }

    /** The canvas as PNG. May lag up to 1 second, which is fine for viewing. */
    public byte[] png() {
        synchronized (cacheLock) {
            long now = System.currentTimeMillis();
            if (pngCache != null && now - pngBuiltAt < 1000) {
                return pngCache;
            }
            byte[] r = new byte[Palette.SIZE];
            byte[] g = new byte[Palette.SIZE];
            byte[] b = new byte[Palette.SIZE];
            for (int i = 0; i < Palette.SIZE; i++) {
                int rgb = Palette.rgb(i);
                r[i] = (byte) (rgb >> 16);
                g[i] = (byte) (rgb >> 8);
                b[i] = (byte) rgb;
            }
            IndexColorModel model = new IndexColorModel(8, Palette.SIZE, r, g, b);
            BufferedImage image = new BufferedImage(width, height, BufferedImage.TYPE_BYTE_INDEXED, model);
            image.getRaster().setDataElements(0, 0, width, height, copyPixels());
            ByteArrayOutputStream out = new ByteArrayOutputStream(256 * 1024);
            try {
                ImageIO.write(image, "png", out);
            } catch (IOException e) {
                throw new UncheckedIOException(e);
            }
            pngCache = out.toByteArray();
            pngBuiltAt = now;
            return pngCache;
        }
    }

    public void load(Path file) throws IOException {
        if (!Files.exists(file)) {
            return;
        }
        byte[] data = Files.readAllBytes(file);
        if (data.length != pixels.length) {
            System.err.printf("Snapshot %s has %d bytes, expected %d (canvas size changed?) — starting blank%n",
                    file, data.length, pixels.length);
            return;
        }
        synchronized (lock) {
            System.arraycopy(data, 0, pixels, 0, data.length);
            for (byte p : pixels) {
                if ((p & 0xFF) >= Palette.SIZE) {
                    Arrays.fill(pixels, (byte) Palette.DEFAULT_COLOR);
                    System.err.println("Snapshot contains invalid colors — starting blank");
                    return;
                }
            }
        }
        System.out.println("Loaded canvas from " + file);
        // Owners are saved next to the canvas and only make sense together with it
        owners.load(file.toAbsolutePath().getParent());
    }

    /** Saves the canvas (and who owns each pixel) atomically: writes a temp file, then renames it. */
    public void saveIfDirty(Path file) throws IOException {
        owners.saveIfDirty(file.toAbsolutePath().getParent());
        if (!dirty) {
            return;
        }
        dirty = false;
        Files.createDirectories(file.toAbsolutePath().getParent());
        Path tmp = file.resolveSibling(file.getFileName() + ".tmp");
        Files.write(tmp, copyPixels());
        try {
            Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException e) {
            Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING);
        }
    }
}
