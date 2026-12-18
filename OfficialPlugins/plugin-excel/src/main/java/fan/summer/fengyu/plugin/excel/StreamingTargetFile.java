package fan.summer.fengyu.plugin.excel;

import org.apache.poi.xssf.streaming.SXSSFSheet;
import org.apache.poi.xssf.streaming.SXSSFWorkbook;
import org.apache.poi.xssf.usermodel.XSSFSheet;
import org.apache.poi.xssf.usermodel.XSSFWorkbook;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.io.OutputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * One streaming output FILE: an {@link SXSSFWorkbook} (100-row window, compressed temp files)
 * wrapping its own {@link XSSFWorkbook}. Rows stream through the SXSSF wrapper; sheet-level
 * artefacts are applied to the underlying XSSFSheet's CT, which SXSSF serializes around the
 * streamed row data on write. Rows are created strictly in ascending order per sheet — the
 * routing callers guarantee that (header rows first, then packed data rows).
 *
 * <p>Writes the file once via {@link #write()}; {@link #close()} disposes the temp files.
 */
final class StreamingTargetFile implements AutoCloseable {

    private static final Logger logger = LoggerFactory.getLogger(StreamingTargetFile.class);

    /** Rows kept in memory per sheet before flushing to the compressed temp XML. */
    static final int WINDOW = 100;

    final SXSSFWorkbook wb;
    final XSSFWorkbook underlying;
    final Path output;
    private final Map<String, StreamingSheetTarget> sheets = new LinkedHashMap<>();
    private boolean written;

    StreamingTargetFile(Path output) {
        this.output = output;
        this.wb = new SXSSFWorkbook(new XSSFWorkbook(), WINDOW, true);
        this.underlying = wb.getXSSFWorkbook();
    }

    boolean isWritten() {
        return written;
    }

    private StreamingStyleCache styles;

    /**
     * This file's style cache (source index → cloned target style), built lazily against the
     * source workbook's styles table. One cache per file: styles dedupe across the file's
     * sheets, and each output workbook owns its own table.
     */
    StreamingStyleCache stylesFor(org.apache.poi.xssf.model.StylesTable sourceStyles) {
        if (styles == null) {
            styles = new StreamingStyleCache(sourceStyles, underlying);
        }
        return styles;
    }

    /**
     * The streaming copy target for one source sheet. A later call for the same source sheet
     * returns the existing target in append mode (a second entry feeding more rows into the
     * same sheet of this output file — DOM's {@code copySplitDataRows} counterpart).
     */
    StreamingSheetTarget sheet(String sourceSheetName, int headerEndRow, boolean wholeSheet) {
        StreamingSheetTarget existing = sheets.get(sourceSheetName);
        if (existing != null) {
            return existing;
        }
        SXSSFSheet rowsSheet = wb.createSheet(sourceSheetName);
        XSSFSheet ctSheet = underlying.getSheet(sourceSheetName);
        StreamingSheetTarget target = new StreamingSheetTarget(this, sourceSheetName, rowsSheet, ctSheet,
                headerEndRow, wholeSheet);
        sheets.put(sourceSheetName, target);
        return target;
    }

    /** All sheet targets of this file, in creation order (feature application uses it). */
    List<StreamingSheetTarget> sheetTargets() {
        return new ArrayList<>(sheets.values());
    }

    /** Flushes the streaming workbook to the output path (once). */
    void write() throws IOException {
        try (OutputStream out = Files.newOutputStream(output)) {
            wb.write(out);
        }
        written = true;
    }

    /** Disposes the SXSSF temp files and closes the workbook (idempotent, safe on failure paths). */
    @Override
    public void close() {
        // SXSSFWorkbook.close() also disposes the temporary row files backing the sheets
        try {
            wb.close();
        } catch (IOException e) {
            logger.debug("could not close the streaming workbook of {}: {}", output, e.toString());
        }
    }
}
