package fan.summer.fengyu.plugin.excel;

import org.apache.poi.ss.usermodel.CellStyle;
import org.apache.poi.xssf.model.StylesTable;
import org.apache.poi.xssf.usermodel.XSSFCellStyle;
import org.apache.poi.xssf.usermodel.XSSFWorkbook;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.util.HashMap;
import java.util.Map;

/**
 * Per-output-file cache cloning SOURCE style indexes into the target workbook. The first cell
 * carrying a source style index clones that style's CT (with its font / fill / border / number
 * format resources re-registered on the target styles table by
 * {@link XSSFCellStyle#cloneStyleFrom}); every later cell with the same index reuses the clone,
 * so the target table grows by the number of DISTINCT styles, never by the row count.
 *
 * <p>The cache keeps the DOM path's {@code safeCloneStyle} guard: an index outside the source
 * styles table or an unresolvable data format yields a fresh (default) style instead of a
 * poisoned clone. Single-threaded; one cache per output file, keyed by source index.
 */
final class StreamingStyleCache {

    private static final Logger logger = LoggerFactory.getLogger(StreamingStyleCache.class);

    private final StylesTable sourceStyles;
    private final XSSFWorkbook targetWb;
    private final Map<Integer, CellStyle> styles = new HashMap<>();

    StreamingStyleCache(StylesTable sourceStyles, XSSFWorkbook targetWb) {
        this.sourceStyles = sourceStyles;
        this.targetWb = targetWb;
    }

    CellStyle targetStyleFor(int sourceStyleIndex) {
        return styles.computeIfAbsent(sourceStyleIndex, idx -> {
            CellStyle fresh = targetWb.createCellStyle();
            if (sourceStyles == null || idx < 0 || idx >= sourceStyles.getNumCellStyles()) {
                return fresh;
            }
            try {
                XSSFCellStyle src = sourceStyles.getStyleAt(idx);
                if (src.getDataFormatString() == null) {
                    // same guard as ExcelUtil.safeCloneStyle: an unresolvable data format would
                    // poison the target styles table; the value is written, just unstyled
                    return fresh;
                }
                fresh.cloneStyleFrom(src);
            } catch (RuntimeException e) {
                logger.debug("could not clone source style {}: {}", idx, e.toString());
            }
            return fresh;
        });
    }
}
