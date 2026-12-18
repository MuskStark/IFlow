package fan.summer.fengyu.plugin.excel;

import org.junit.jupiter.api.Test;

import java.util.LinkedHashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

/**
 * Pins the listener's row cap behaviour: rows up to {@link NoModelDataListener#MAX_ROWS} are
 * buffered, but a sheet that would exceed the cap fails LOUDLY instead of being silently
 * truncated (the old batch-flush dropped every row past 500k while callers still reported
 * success, so big sheets split "successfully" with missing data).
 */
class NoModelDataListenerTest {

    private static final Map<Integer, Object> ROW = Map.of(0, "v");

    @Test
    void acceptsRowsUpToTheCapThenFailsLoudly() {
        NoModelDataListener listener = new NoModelDataListener();
        for (int i = 0; i < NoModelDataListener.MAX_ROWS; i++) {
            listener.invoke(ROW, null);
        }
        assertEquals(NoModelDataListener.MAX_ROWS, listener.getCachedDataList().size());

        IllegalStateException e = assertThrows(IllegalStateException.class,
            () -> listener.invoke(ROW, null));
        // MessageFormat renders the Integer limit with EN grouping; the error must name the cap.
        assertTrue(e.getMessage().contains("500,000"), e.getMessage());
    }

    @Test
    void clearResetsTheRowBudgetBetweenReads() {
        NoModelDataListener listener = new NoModelDataListener();
        listener.invoke(ROW, null);
        listener.clear();
        // Without the reset the very first (MAX_ROWS-th overall) invoke would throw.
        for (int i = 0; i < NoModelDataListener.MAX_ROWS; i++) {
            listener.invoke(ROW, null);
        }
        assertEquals(NoModelDataListener.MAX_ROWS, listener.getCachedDataList().size());
    }

    /**
     * A styled-but-empty row must never count toward the cap nor reach the cached rows —
     * the same predicate the split copier applies ({@link ExcelUtil#rowHasData}). Fesod's
     * default {@code ignoreEmptyRow=true} filters such rows today, but empty maps can still
     * surface (null-filled column gaps, a future default flip), so the listener guards itself.
     */
    @Test
    void skipsFullyEmptyRowsBeforeCounting() {
        NoModelDataListener listener = new NoModelDataListener();
        listener.invoke(new LinkedHashMap<>(), null);
        listener.invoke(null, null);
        listener.invoke(nullGapsRow(), null);
        assertEquals(0, listener.getCachedDataList().size());

        // The empty rows never consumed the cap: MAX_ROWS real rows still fit.
        for (int i = 0; i < NoModelDataListener.MAX_ROWS; i++) {
            listener.invoke(ROW, null);
        }
        assertEquals(NoModelDataListener.MAX_ROWS, listener.getCachedDataList().size());
        // One row past the cap fails with the real count (500,001) AND the cap.
        IllegalStateException e = assertThrows(IllegalStateException.class,
            () -> listener.invoke(ROW, null));
        assertTrue(e.getMessage().contains("500,001"), e.getMessage());
        assertTrue(e.getMessage().contains("500,000"), e.getMessage());
    }

    /** The no-data shape a parsed row takes when blank cells fill its gaps with nulls. */
    private static Map<Integer, Object> nullGapsRow() {
        Map<Integer, Object> row = new LinkedHashMap<>();
        row.put(0, null);
        row.put(1, null);
        row.put(2, null);
        return row;
    }
}
