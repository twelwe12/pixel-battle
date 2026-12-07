package ua.pixelbattle;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Who owns each pixel, for the leaderboards of bots and of people.
 *
 * A bot names itself with the X-Bot-Name header; a person picks a nickname on the
 * site (see {@link Players}). Each name gets a small number (id), and every pixel
 * remembers the id of whoever painted it last: a char[] of 2 bytes per pixel, 2 MB
 * for 1000×1000. Id 0 means nobody (blank, or placed without a name). Bots and people
 * have separate names: a bot and a person can both be called "Ostap".
 *
 * Lock order: Canvas takes its own lock and then calls {@link #assign}, which locks
 * this object. Nothing here ever calls back into Canvas, so there is no deadlock.
 */
public final class Owners {

    public static final int MAX_NAME_LENGTH = 24;
    private static final int MAX_IDS = Character.MAX_VALUE; // ids 1..65535

    private final char[] owner;
    private final int[] holding = new int[MAX_IDS + 1];   // pixels each id holds right now
    private final long[] placed = new long[MAX_IDS + 1];  // pixels each id ever placed
    private final String[] names = new String[MAX_IDS + 1];
    private final Kind[] kinds = new Kind[MAX_IDS + 1];
    private final Map<String, Integer> ids = new HashMap<>();
    private int nextId = 1;
    private int recycleCursor = 1;
    private boolean dirty;

    public enum Kind { BOT, PERSON }

    public record Entry(String name, int pixels, long placed) {
    }

    public record Owner(String name, Kind kind) {
    }

    public Owners(int pixelCount) {
        owner = new char[pixelCount];
        holding[0] = pixelCount;
    }

    /**
     * Checks a bot name: 1..24 letters, digits, spaces, '_', '-' or '.'.
     * Returns the trimmed name, or null if it is not allowed.
     */
    public static String cleanName(String raw) {
        if (raw == null) {
            return null;
        }
        String name = raw.strip().replaceAll("\\s+", " ");
        int length = name.codePointCount(0, name.length());
        if (length < 1 || length > MAX_NAME_LENGTH) {
            return null;
        }
        boolean ok = name.codePoints().allMatch(cp -> Character.isLetterOrDigit(cp) || " _-.".indexOf(cp) >= 0);
        return ok ? name : null;
    }

    private static String key(Kind kind, String name) {
        return kind.ordinal() + ":" + name;
    }

    /** The id for a name, registering it if new. 0 if every id is taken by names that still hold pixels. */
    public synchronized int idFor(Kind kind, String name) {
        Integer known = ids.get(key(kind, name));
        if (known != null) {
            return known;
        }
        int id;
        if (nextId <= MAX_IDS) {
            id = nextId++;
        } else {
            id = findRecyclable();
            if (id == 0) {
                return 0;
            }
            ids.remove(key(kinds[id], names[id]));
            placed[id] = 0;
        }
        names[id] = name;
        kinds[id] = kind;
        ids.put(key(kind, name), id);
        dirty = true;
        return id;
    }

    /** All ids are used: reuse one whose bot no longer holds any pixel. */
    private int findRecyclable() {
        for (int i = 0; i < MAX_IDS; i++) {
            int id = recycleCursor;
            recycleCursor = recycleCursor % MAX_IDS + 1;
            if (holding[id] == 0) {
                return id;
            }
        }
        return 0;
    }

    /** Called by Canvas, under its lock, whenever a pixel is painted. */
    synchronized void assign(int index, int id) {
        int old = owner[index];
        if (old != id) {
            holding[old]--;
            holding[id]++;
            owner[index] = (char) id;
        }
        if (id != 0) {
            placed[id]++;
        }
        dirty = true;
    }

    /** Who painted this pixel last, or null. */
    public synchronized Owner ownerAt(int index) {
        int id = owner[index];
        return id == 0 ? null : new Owner(names[id], kinds[id]);
    }

    /** Bots or people that hold at least one pixel, most pixels first. */
    public synchronized List<Entry> top(Kind kind, int limit) {
        List<Entry> all = new ArrayList<>();
        for (int id = 1; id < nextId; id++) {
            if (names[id] != null && kinds[id] == kind && holding[id] > 0) {
                all.add(new Entry(names[id], holding[id], placed[id]));
            }
        }
        all.sort((a, b) -> a.pixels() != b.pixels()
                ? Integer.compare(b.pixels(), a.pixels())
                : Long.compare(b.placed(), a.placed()));
        return all.size() > limit ? new ArrayList<>(all.subList(0, limit)) : all;
    }

    /** How many bots (or people) hold at least one pixel. */
    public synchronized int active(Kind kind) {
        int n = 0;
        for (int id = 1; id < nextId; id++) {
            if (names[id] != null && kinds[id] == kind && holding[id] > 0) {
                n++;
            }
        }
        return n;
    }

    // ---------- Saving and loading ----------
    // owners.bin: 2 bytes per pixel (the id);
    // bots.tsv: "id<TAB>kind<TAB>name<TAB>placed" per line, kind is b (bot) or p (person).

    public void saveIfDirty(Path dir) throws IOException {
        byte[] ownerBytes;
        StringBuilder tsv = new StringBuilder();
        synchronized (this) {
            if (!dirty) {
                return;
            }
            dirty = false;
            ByteBuffer buf = ByteBuffer.allocate(owner.length * 2);
            buf.asCharBuffer().put(owner);
            ownerBytes = buf.array();
            for (int id = 1; id < nextId; id++) {
                if (names[id] != null) {
                    tsv.append(id).append('\t').append(kinds[id] == Kind.PERSON ? 'p' : 'b')
                            .append('\t').append(names[id]).append('\t').append(placed[id]).append('\n');
                }
            }
        }
        Files.createDirectories(dir);
        writeAtomically(dir.resolve("owners.bin"), ownerBytes);
        writeAtomically(dir.resolve("bots.tsv"), tsv.toString().getBytes(StandardCharsets.UTF_8));
    }

    /** Loads saved owners. Call only when the canvas itself was loaded from the same snapshot. */
    public synchronized void load(Path dir) throws IOException {
        Path ownersFile = dir.resolve("owners.bin");
        Path botsFile = dir.resolve("bots.tsv");
        if (!Files.exists(ownersFile) || !Files.exists(botsFile)) {
            return;
        }
        byte[] data = Files.readAllBytes(ownersFile);
        if (data.length != owner.length * 2) {
            System.err.println("owners.bin does not match the canvas size, starting the leaderboard from zero");
            return;
        }
        String[] loadedNames = new String[MAX_IDS + 1];
        Kind[] loadedKinds = new Kind[MAX_IDS + 1];
        long[] loadedPlaced = new long[MAX_IDS + 1];
        int maxId = 0;
        for (String line : Files.readAllLines(botsFile, StandardCharsets.UTF_8)) {
            String[] parts = line.split("\t");
            // older files have no kind column: "id<TAB>name<TAB>placed", all bots
            if (parts.length == 3) {
                parts = new String[]{parts[0], "b", parts[1], parts[2]};
            }
            if (parts.length != 4) {
                continue;
            }
            try {
                int id = Integer.parseInt(parts[0]);
                String name = cleanName(parts[2]);
                if (id < 1 || id > MAX_IDS || name == null) {
                    continue;
                }
                loadedNames[id] = name;
                loadedKinds[id] = parts[1].equals("p") ? Kind.PERSON : Kind.BOT;
                loadedPlaced[id] = Long.parseLong(parts[3]);
                maxId = Math.max(maxId, id);
            } catch (NumberFormatException ignored) {
                // skip a damaged line
            }
        }
        ByteBuffer.wrap(data).asCharBuffer().get(owner);
        java.util.Arrays.fill(holding, 0);
        for (int i = 0; i < owner.length; i++) {
            int id = owner[i];
            if (id != 0 && loadedNames[id] == null) {
                owner[i] = 0; // pixel of an unknown id: treat as nobody's
                id = 0;
            }
            holding[id]++;
        }
        ids.clear();
        for (int id = 1; id <= maxId; id++) {
            names[id] = loadedNames[id];
            kinds[id] = loadedKinds[id];
            placed[id] = loadedPlaced[id];
            if (names[id] != null) {
                ids.put(key(kinds[id], names[id]), id);
            }
        }
        nextId = maxId + 1;
        System.out.println("Loaded " + ids.size() + " bot and player names");
    }

    private static void writeAtomically(Path file, byte[] data) throws IOException {
        Path tmp = file.resolveSibling(file.getFileName() + ".tmp");
        Files.write(tmp, data);
        try {
            Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException e) {
            Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING);
        }
    }
}
