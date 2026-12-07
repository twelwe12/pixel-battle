package ua.pixelbattle;

/** 32 colors. The color index (0..31) is what each pixel stores. */
public final class Palette {

    public static final String[] HEX = {
            "#6D001A", "#BE0039", "#FF4500", "#FFA800", "#FFD635", "#FFF8B8", "#00A368", "#00CC78",
            "#7EED56", "#00756F", "#009EAA", "#00CCC0", "#2450A4", "#3690EA", "#51E9F4", "#493AC1",
            "#6A5CFF", "#94B3FF", "#811E9F", "#B44AC0", "#E4ABFF", "#DE107F", "#FF3881", "#FF99AA",
            "#6D482F", "#9C6926", "#FFB470", "#000000", "#515252", "#898D90", "#D4D7D9", "#FFFFFF"
    };

    public static final int SIZE = HEX.length;

    /** Color of a fresh canvas (white). */
    public static final int DEFAULT_COLOR = SIZE - 1;

    public static int rgb(int index) {
        return Integer.parseInt(HEX[index].substring(1), 16);
    }

    private Palette() {
    }
}
