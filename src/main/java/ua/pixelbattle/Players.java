package ua.pixelbattle;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.Locale;
import java.util.Map;

/**
 * Nicknames of people playing on the site, tied to their IP address.
 *
 * Pixels placed from an IP that has a nickname count for that nickname on the people
 * leaderboard. Everyone behind one IP (a home network, a dorm) shares the nickname.
 *
 * A nickname belongs to the browser that claimed it first: that browser keeps a random
 * secret token, and the server stores only its SHA-256 hash. With the token, the same
 * person can move the nickname to a new IP (phones change IPs all the time); without
 * it, nobody else can take the nickname.
 */
public final class Players {

    public enum Result { CLAIMED, MOVED, TAKEN, BAD_NAME, BAD_TOKEN }

    private record Claim(String nick, String tokenHash) {
    }

    private final Map<String, String> nickByIp = new HashMap<>();
    private final Map<String, Claim> claims = new HashMap<>(); // key: nickname in lower case
    private boolean dirty;

    /**
     * Ties a nickname to an IP. CLAIMED: a new nickname. MOVED: an existing nickname
     * of this browser, now also used from this IP. TAKEN: someone else's nickname.
     */
    public synchronized Result setNick(String ip, String rawNick, String token) {
        String nick = Owners.cleanName(rawNick);
        if (nick == null) {
            return Result.BAD_NAME;
        }
        if (token == null || token.length() < 16 || token.length() > 128) {
            return Result.BAD_TOKEN;
        }
        String key = nick.toLowerCase(Locale.ROOT);
        String hash = sha256(token);
        Claim claim = claims.get(key);
        Result result;
        if (claim == null) {
            claims.put(key, new Claim(nick, hash));
            result = Result.CLAIMED;
        } else if (claim.tokenHash().equals(hash)) {
            nick = claim.nick(); // keep the spelling it was claimed with
            result = Result.MOVED;
        } else {
            return Result.TAKEN;
        }
        nickByIp.put(ip, nick);
        dirty = true;
        return result;
    }

    /** True if this nickname is not claimed yet (or not valid at all). */
    public synchronized boolean isFree(String rawNick) {
        String nick = Owners.cleanName(rawNick);
        return nick == null || !claims.containsKey(nick.toLowerCase(Locale.ROOT));
    }

    /** The nickname used from this IP, or null. */
    public synchronized String nickFor(String ip) {
        return nickByIp.get(ip);
    }

    // ---------- Saving and loading ----------
    // players.tsv: "C<TAB>nick<TAB>tokenHash" for each claim, "B<TAB>ip<TAB>nick" for each IP.

    public void saveIfDirty(Path dir) throws IOException {
        StringBuilder tsv = new StringBuilder();
        synchronized (this) {
            if (!dirty) {
                return;
            }
            dirty = false;
            claims.values().forEach(c -> tsv.append("C\t").append(c.nick()).append('\t').append(c.tokenHash()).append('\n'));
            nickByIp.forEach((ip, nick) -> tsv.append("B\t").append(ip).append('\t').append(nick).append('\n'));
        }
        Files.createDirectories(dir);
        Path file = dir.resolve("players.tsv");
        Path tmp = dir.resolve("players.tsv.tmp");
        Files.writeString(tmp, tsv, StandardCharsets.UTF_8);
        try {
            Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException e) {
            Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING);
        }
    }

    public synchronized void load(Path dir) throws IOException {
        Path file = dir.resolve("players.tsv");
        if (!Files.exists(file)) {
            return;
        }
        for (String line : Files.readAllLines(file, StandardCharsets.UTF_8)) {
            String[] p = line.split("\t");
            if (p.length != 3) {
                continue;
            }
            String nick = Owners.cleanName(p[p[0].equals("C") ? 1 : 2]);
            if (nick == null) {
                continue;
            }
            if (p[0].equals("C")) {
                claims.put(nick.toLowerCase(Locale.ROOT), new Claim(nick, p[2]));
            } else if (p[0].equals("B")) {
                nickByIp.put(p[1], nick);
            }
        }
        System.out.println("Loaded " + claims.size() + " player nicknames");
    }

    private static String sha256(String s) {
        try {
            byte[] d = MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(d);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
