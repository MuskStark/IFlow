package fan.summer.fengyu.plugin.excel;

import fan.summer.fengyu.sdk.PluginMessages;
import org.apache.poi.common.usermodel.HyperlinkType;
import org.apache.poi.hssf.usermodel.HSSFCellStyle;
import org.apache.poi.hssf.usermodel.HSSFEvaluationWorkbook;
import org.apache.poi.hssf.usermodel.HSSFFont;
import org.apache.poi.hssf.usermodel.HSSFWorkbook;
import org.apache.poi.hssf.util.HSSFColor;
import org.apache.poi.ss.SpreadsheetVersion;
import org.apache.poi.ss.formula.FormulaParser;
import org.apache.poi.ss.formula.FormulaRenderer;
import org.apache.poi.ss.formula.FormulaRenderingWorkbook;
import org.apache.poi.ss.formula.FormulaShifter;
import org.apache.poi.ss.formula.FormulaParsingWorkbook;
import org.apache.poi.ss.formula.FormulaType;
import org.apache.poi.ss.formula.ptg.Ptg;
import org.apache.poi.ss.usermodel.*;
import org.apache.poi.ss.util.CellRangeAddress;
import org.apache.poi.ss.util.CellRangeAddressList;
import org.apache.poi.ss.util.PaneInformation;
import org.apache.poi.xssf.model.StylesTable;
import org.apache.poi.xssf.usermodel.XSSFCell;
import org.apache.poi.xssf.usermodel.XSSFCellStyle;
import org.apache.poi.xssf.usermodel.XSSFColor;
import org.apache.poi.xssf.usermodel.XSSFEvaluationWorkbook;
import org.apache.poi.xssf.usermodel.XSSFFont;
import org.apache.poi.xssf.usermodel.XSSFHyperlink;
import org.apache.poi.xssf.usermodel.XSSFRichTextString;
import org.apache.poi.xssf.usermodel.XSSFSheet;
import org.apache.poi.xssf.usermodel.XSSFSheetConditionalFormatting;
import org.apache.poi.xssf.usermodel.XSSFWorkbook;
import org.openxmlformats.schemas.spreadsheetml.x2006.main.CTAutoFilter;
import org.openxmlformats.schemas.spreadsheetml.x2006.main.CTCfRule;
import org.openxmlformats.schemas.spreadsheetml.x2006.main.CTConditionalFormatting;
import org.openxmlformats.schemas.spreadsheetml.x2006.main.CTDxf;
import org.openxmlformats.schemas.spreadsheetml.x2006.main.CTSheetView;
import org.openxmlformats.schemas.spreadsheetml.x2006.main.CTWorksheet;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.NavigableMap;
import java.util.Set;
import java.util.TreeMap;

/**
 * Utility class for Excel file operations using Apache POI.
 * Provides methods for appending sheets, copying rows, writing data, and normalizing values.
 *
 * <p>All public methods perform no file I/O on their own unless the method signature
 * includes a file path — in-memory operations take already-loaded Workbook/Sheet objects.
 *
 * @since 3.0.0
 */
public class ExcelUtil {
    private static final Logger logger = LoggerFactory.getLogger(ExcelUtil.class);

    /** Localized message resolver for this class's thrown exceptions. */
    private static final PluginMessages MSGS = PluginMessages.forClassLoader(PluginMessages.DEFAULT_BASE_NAME, ExcelUtil.class);

    private static final Set<String> INVALID_VALUES = Set.of(
            "NA", "N/A", "NULL", "NIL", "NONE", "NAN",
            "#N/A", "#NULL!", "#REF!", "#DIV/0!", "#VALUE!", "#NAME?", "#NUM!", "#ERROR!",
            "-", "--", "—", "N.A.", "N.A"
    );

    /**
     * Appends rows from 0 to endRowIndex of the specified sheet (by name) in source file to target file.
     * Creates target file if it doesn't exist; appends to existing sheet without overwriting.
     *
     * @param sourceFilePath source file path
     * @param targetFilePath target file path (creates if not exists)
     * @param sheetName      sheet name to copy
     * @param endRowIndex    end row index (0-based, inclusive)
     */
    public static void appendSheet(String sourceFilePath, String targetFilePath,
                                   String sheetName, int endRowIndex) throws IOException {
        if (endRowIndex < 0) throw new IllegalArgumentException(MSGS.format("ex.util.endRowIndexNegative"));

        // 1. Read source file and locate sheet
        try (FileInputStream srcFis = new FileInputStream(sourceFilePath);
             Workbook sourceWorkbook = WorkbookFactory.create(srcFis)) {

            Sheet sourceSheet = sourceWorkbook.getSheet(sheetName);
            if (sourceSheet == null) {
                throw new IllegalArgumentException(MSGS.format("ex.util.sheetNotFound", sheetName, getSheetNames(sourceWorkbook)));
            }

            // 2. Load or create target workbook (try-with-resources so it is closed even on throw)
            try (Workbook targetWorkbook = loadOrCreate(targetFilePath)) {
                // 3. Target file must not have a sheet with the same name
                if (targetWorkbook.getSheet(sheetName) != null) {
                    throw new IllegalArgumentException(MSGS.format("ex.util.targetHasSheet", sheetName));
                }

                // 4. Append sheet
                copySheetRows(sourceSheet, targetWorkbook, sheetName, endRowIndex);

                // 5. Write back to target file
                try (FileOutputStream fos = new FileOutputStream(targetFilePath)) {
                    targetWorkbook.write(fos);
                }

                logger.debug("Sheet appended | sheet={}, rows=0-{}, target={}", sheetName, endRowIndex, targetFilePath);
            }
        }
    }

    /**
     * Appends rows from 0 to endRowIndex of the specified sheet (by index) in source file to target file.
     *
     * @param sourceFilePath source file path
     * @param targetFilePath target file path (creates if not exists)
     * @param sheetIndex     sheet index (0-based)
     * @param endRowIndex    end row index (0-based, inclusive)
     */
    public static void appendSheet(String sourceFilePath, String targetFilePath,
                                   int sheetIndex, int endRowIndex) throws IOException {
        if (endRowIndex < 0) throw new IllegalArgumentException(MSGS.format("ex.util.endRowIndexNegative"));

        try (FileInputStream srcFis = new FileInputStream(sourceFilePath);
             Workbook sourceWorkbook = WorkbookFactory.create(srcFis)) {

            if (sheetIndex < 0 || sheetIndex >= sourceWorkbook.getNumberOfSheets()) {
                throw new IllegalArgumentException(MSGS.format("ex.util.sheetIndexOutOfBounds", sheetIndex, sourceWorkbook.getNumberOfSheets()));
            }

            Sheet sourceSheet = sourceWorkbook.getSheetAt(sheetIndex);
            appendSheet(sourceFilePath, targetFilePath, sourceSheet.getSheetName(), endRowIndex);
        }
    }

    /**
     * Copies an entire sheet from source file to target file as-is.
     * Preserves all styles, column widths, merged regions, and formulas.
     * Unlike appendSheet which copies rows 0 to endRowIndex, this copies the entire sheet.
     *
     * @param sourceFilePath source Excel file path
     * @param targetFilePath target Excel file path (creates if not exists)
     * @param sheetName      sheet name to copy entirely
     */
    public static void copyEntireSheet(String sourceFilePath, String targetFilePath,
                                       String sheetName) throws IOException {
        try (FileInputStream srcFis = new FileInputStream(sourceFilePath);
             Workbook sourceWorkbook = WorkbookFactory.create(srcFis)) {

            Sheet sourceSheet = sourceWorkbook.getSheet(sheetName);
            if (sourceSheet == null) {
                throw new IllegalArgumentException(MSGS.format("ex.util.sheetNotFound", sheetName, getSheetNames(sourceWorkbook)));
            }

            try (Workbook targetWorkbook = loadOrCreate(targetFilePath)) {
                if (targetWorkbook.getSheet(sheetName) != null) {
                    throw new IllegalArgumentException(MSGS.format("ex.util.targetHasSheet", sheetName));
                }

                copySheetRows(sourceSheet, targetWorkbook, sheetName, sourceSheet.getLastRowNum());

                try (FileOutputStream fos = new FileOutputStream(targetFilePath)) {
                    targetWorkbook.write(fos);
                }

                logger.debug("Entire sheet copied | sheet={}, rows=0-{}, target={}",
                        sheetName, sourceSheet.getLastRowNum(), targetFilePath);
            }
        }
    }

    /**
     * Appends data rows to an existing sheet in target file.
     *
     * @param orgFilePath    source file path (for getting style template)
     * @param targetFilePath target file path
     * @param sheetName      target sheet name
     * @param startRowIndex  row index to start writing (typically header index)
     * @param rows           data rows to append
     */
    public static void appendDataRowsByPoi(
            String orgFilePath,
            String targetFilePath,
            String sheetName,
            int startRowIndex,
            List<Map<Integer, Object>> rows) throws IOException {
        // Get style template row from source file
        Row templateRow = null;
        try (FileInputStream srcFis = new FileInputStream(orgFilePath);
             Workbook srcWb = WorkbookFactory.create(srcFis)) {
            Sheet srcSheet = srcWb.getSheet(sheetName);
            if (srcSheet != null) {
                templateRow = srcSheet.getRow(startRowIndex);
            }
        }

        // Open target file for appending
        File file = new File(targetFilePath);
        Workbook workbook;
        try (FileInputStream fis = new FileInputStream(file)) {
            workbook = WorkbookFactory.create(fis);
        }
        try {
            Sheet sheet = workbook.getSheet(sheetName);
            Map<Integer, CellStyle> styleCache = new HashMap<>();
            final Row finalTemplateRow = templateRow;

            int rowIdx = startRowIndex;
            for (Map<Integer, Object> rowData : rows) {
                Row row = sheet.createRow(rowIdx++);
                rowData.forEach((colIdx, value) -> {
                    Cell cell = row.createCell(colIdx);

                    if (finalTemplateRow != null) {
                        Cell templateCell = finalTemplateRow.getCell(colIdx);
                        if (templateCell != null) {
                            CellStyle style = styleCache.computeIfAbsent(colIdx, k -> {
                                CellStyle newStyle = workbook.createCellStyle();
                                newStyle.cloneStyleFrom(templateCell.getCellStyle());
                                return newStyle;
                            });
                            cell.setCellStyle(style);
                        }
                    }

                    if (value instanceof Number) {
                        cell.setCellValue(((Number) value).doubleValue());
                    } else if (value instanceof Boolean) {
                        cell.setCellValue((Boolean) value);
                    } else if (value != null) {
                        cell.setCellValue(value.toString());
                    }
                });
            }

            try (FileOutputStream fos = new FileOutputStream(file)) {
                workbook.write(fos);
            }
        } finally {
            workbook.close();
        }
    }

    /**
     * Normalizes the input value by trimming whitespace, or returns "INVALID" if the value
     * is null, empty, or matches a known invalid data marker.
     *
     * @param val the input value to validate
     * @return the trimmed string if valid, or "INVALID" if null/empty/invalid marker
     */
    public static String normalizeOrInvalid(Object val) {
        if (val == null) return "INVALID";
        String str = val.toString().trim();
        if (str.isEmpty() || INVALID_VALUES.contains(str.toUpperCase())) {
            return "INVALID";
        }
        return str;
    }

    /**
     * True when a row carries at least one non-blank cell. The previous Fesod read skipped
     * fully empty rows (they never reached the listener), so split outputs skip them too,
     * keeping the data block compact; a row whose only content is styling still counts as
     * empty. Whole-sheet copies ({@link #copySheetToWorkbook}) keep such rows verbatim.
     */
    static boolean rowHasData(Row row) {
        for (int c = row.getFirstCellNum(); c >= 0 && c < row.getLastCellNum(); c++) {
            Cell cell = row.getCell(c);
            if (cell != null && cell.getCellType() != CellType.BLANK) {
                return true;
            }
        }
        return false;
    }

    /**
     * Copies rows {@code 0..headerEndRow} (inclusive) plus the selected data rows of
     * {@code srcSheet} into a newly created sheet of {@code tgtWb}, preserving each cell's
     * own formatting: style (font, fill, borders, alignment, number format), value type
     * (dates stay dates, rich text keeps its runs), hyperlinks, comments, row heights,
     * column widths/hidden flags, default row/column sizes, freeze panes, print setup,
     * zoom, conditional formatting and data validations.
     *
     * <p>The layout is the compact one the previous Fesod writer produced: the header region
     * stays at rows {@code 0..headerEndRow}, then the selected data rows follow contiguously
     * from {@code headerEndRow + 1} in ascending source order, fully empty rows skipped.
     * Everything row-position-dependent is translated onto that layout: merged regions and
     * conditional-formatting/validation/autofilter ranges (clipped, and dropped when no
     * copied row remains), formulas inside copied cells (relative row references shift by
     * each cell's own row offset — absolute references stay put), and comment anchors.
     * Formulas whose referenced rows are not in the output stay as formulas; {@code tgtWb}
     * is marked for full recalculation on open.
     *
     * <p>No file I/O is performed. Outputs are always .xlsx; when the source is a legacy
     * .xls workbook the style is cloned field by field (see {@link #safeCloneStyle}).
     *
     * @param srcSheet                already-loaded source Sheet
     * @param tgtWb                   already-open target Workbook (in memory, must be XSSF)
     * @param sheetName               name to give the new sheet in tgtWb
     * @param headerEndRow            last row index (0-based, inclusive) of the header region
     * @param dataRows                source row indexes to copy as data rows; {@code null}
     *                                copies every non-empty row after the header region
     * @param validations             source sheet's data validations, already extracted (may be
     *                                empty); {@code null} extracts them here (single-threaded
     *                                callers only — parallel writers must pre-extract)
     * @param conditionalFormattings  source sheet's conditional formattings, already extracted
     *                                (may be empty); {@code null} extracts them here
     * @return the created target sheet
     */
    public static Sheet copySplitSheet(Sheet srcSheet, Workbook tgtWb, String sheetName,
                                       int headerEndRow, Collection<Integer> dataRows,
                                       List<? extends DataValidation> validations,
                                       List<ConditionalFormatting> conditionalFormattings) {
        Sheet dstSheet = tgtWb.createSheet(sheetName);
        copySheetLayout(srcSheet, dstSheet);

        SplitCopy ctx = new SplitCopy(tgtWb, srcSheet);
        // source data row -> output row: data rows pack contiguously right after the header
        // region (the previous Fesod writer's layout), header rows keep their source indexes
        NavigableMap<Integer, Integer> rowMap = new TreeMap<>();
        int lastRow = srcSheet.getLastRowNum();
        for (int r = 0; r <= Math.min(headerEndRow, lastRow); r++) {
            Row srcRow = srcSheet.getRow(r);
            if (srcRow != null) {
                copyRow(srcRow, dstSheet.createRow(r), ctx);
            }
        }
        int next = headerEndRow + 1;
        if (dataRows == null) {
            for (int r = headerEndRow + 1; r <= lastRow; r++) {
                Row srcRow = srcSheet.getRow(r);
                if (srcRow == null || !rowHasData(srcRow)) {
                    continue; // fully empty rows are skipped, keeping the output compact
                }
                copyRow(srcRow, dstSheet.createRow(next), ctx);
                rowMap.put(r, next++);
            }
        } else {
            for (int r : dataRows) {
                if (r <= headerEndRow || r > lastRow) continue; // already part of the header region
                Row srcRow = srcSheet.getRow(r);
                if (srcRow == null) continue;
                copyRow(srcRow, dstSheet.createRow(next), ctx);
                rowMap.put(r, next++);
            }
        }

        copyMergedRegionsShifted(srcSheet, dstSheet, headerEndRow, rowMap);
        copyConditionalFormattings(srcSheet, dstSheet, conditionalFormattings, headerEndRow, rowMap);
        copyDataValidations(validations != null ? validations : srcSheet.getDataValidations(),
                dstSheet, null, headerEndRow, rowMap, ctx.shift);
        copyAutoFilterShifted(srcSheet, dstSheet, headerEndRow, rowMap);
        return dstSheet;
    }

    /**
     * Copies data rows (values, styles, heights) from {@code srcSheet}, appending them
     * contiguously to the end of the existing {@code dstSheet} — the same compact layout
     * the first call packed its own rows into. Used when a second split entry feeds more
     * data rows into a sheet that {@link #copySplitSheet} already created; sheet-level
     * artefacts (merges, validations, conditional formatting) were handled by that first
     * call and reflect its row selection.
     *
     * @param srcSheet already-loaded source Sheet
     * @param dstSheet sheet previously created by {@link #copySplitSheet}
     * @param dataRows source row indexes to copy (0-based)
     */
    public static void copySplitDataRows(Sheet srcSheet, Sheet dstSheet, Collection<Integer> dataRows) {
        SplitCopy ctx = new SplitCopy(dstSheet.getWorkbook(), srcSheet);
        int next = dstSheet.getRow(0) == null ? 0 : dstSheet.getLastRowNum() + 1;
        for (int r : dataRows) {
            Row srcRow = srcSheet.getRow(r);
            if (srcRow != null) {
                copyRow(srcRow, dstSheet.createRow(next++), ctx);
            }
        }
    }

    /**
     * Copies an entire sourceSheet into targetWorkbook as a new sheet.
     * The sheet name is taken from sourceSheet. No file I/O is performed.
     *
     * @param sourceSheet    already-loaded source Sheet
     * @param targetWorkbook already-open target Workbook (in memory)
     */
    public static void copySheetToWorkbook(Sheet sourceSheet, Workbook targetWorkbook) {
        // Everything from row 0 to the last row is the "header region" of a whole-sheet copy:
        // no data-row selection, so no merged region ever needs clipping.
        copySplitSheet(sourceSheet, targetWorkbook, sourceSheet.getSheetName(),
                sourceSheet.getLastRowNum(), null, null, null);
    }

    // ==================== Format-preserving split copying ====================

    /**
     * Per-output copy context for one {@link #copySplitSheet} call: the target workbook, its
     * style cache, the source workbook and the parse context used to shift formula row
     * references. Parallel BY_COLUMN writers each build their own — nothing here is shared
     * across writers.
     */
    private static final class SplitCopy {
        final Workbook tgt;
        final Workbook src;
        final Map<Integer, CellStyle> styles = new HashMap<>();
        final ShiftContext shift;

        SplitCopy(Workbook tgt, Sheet srcSheet) {
            this.tgt = tgt;
            this.src = srcSheet.getWorkbook();
            Workbook srcWb = srcSheet.getWorkbook();
            String sheetName = srcSheet.getSheetName();
            if (srcWb instanceof XSSFWorkbook xwb) {
                XSSFEvaluationWorkbook ewb = XSSFEvaluationWorkbook.create(xwb);
                this.shift = new ShiftContext(ewb, ewb, xwb.getSheetIndex(sheetName), sheetName);
            } else if (srcWb instanceof HSSFWorkbook hwb) {
                HSSFEvaluationWorkbook ewb = HSSFEvaluationWorkbook.create(hwb);
                this.shift = new ShiftContext(ewb, ewb, hwb.getSheetIndex(sheetName), sheetName);
            } else {
                this.shift = new ShiftContext(null, null, Math.max(0, srcWb.getSheetIndex(sheetName)), sheetName);
            }
        }
    }

    /**
     * The formula parse/render context of one source sheet: what {@link FormulaShifter} needs
     * to shift row references onto the compact output layout. Shared by the DOM and streaming
     * copy paths so both shift formulas with identical semantics; {@code parseWb} is null when
     * the source cannot parse formulas.
     */
    record ShiftContext(FormulaParsingWorkbook parseWb, FormulaRenderingWorkbook renderWb,
                        int srcSheetIndex, String srcSheetName) {}

    /**
     * Snapshot of a sheet's data validations, taken once so the (immutable afterwards) list
     * can be shared by parallel output writers without each of them re-parsing the source
     * sheet's validation XML.
     */
    public static List<? extends DataValidation> extractValidations(Sheet sheet) {
        return sheet.getDataValidations();
    }

    /**
     * Snapshot of a sheet's conditional formattings, taken once for the same reason as
     * {@link #extractValidations}. Conditional formatting is an XSSF feature for this
     * plugin's purposes: outputs are always .xlsx, so non-XSSF sources yield an empty list.
     */
    public static List<ConditionalFormatting> extractConditionalFormattings(Sheet sheet) {
        if (!(sheet instanceof XSSFSheet xssfSheet)) {
            return List.of();
        }
        XSSFSheetConditionalFormatting cf = xssfSheet.getSheetConditionalFormatting();
        List<ConditionalFormatting> out = new ArrayList<>(cf.getNumConditionalFormattings());
        for (int i = 0; i < cf.getNumConditionalFormattings(); i++) {
            out.add(cf.getConditionalFormattingAt(i));
        }
        return out;
    }

    /** Column widths, hidden flags, default sizes, freeze pane, print setup and zoom. */
    private static void copySheetLayout(Sheet srcSheet, Sheet dstSheet) {
        dstSheet.setDefaultRowHeight(srcSheet.getDefaultRowHeight());
        dstSheet.setDefaultColumnWidth(srcSheet.getDefaultColumnWidth());
        int maxCol = 0;
        for (Row row : srcSheet) {
            if (row.getLastCellNum() > maxCol) maxCol = row.getLastCellNum();
        }
        for (int c = 0; c < maxCol; c++) {
            dstSheet.setColumnWidth(c, srcSheet.getColumnWidth(c));
            dstSheet.setColumnHidden(c, srcSheet.isColumnHidden(c));
        }
        PaneInformation pane = srcSheet.getPaneInformation();
        if (pane != null && pane.isFreezePane()) {
            dstSheet.createFreezePane(pane.getVerticalSplitPosition(), pane.getHorizontalSplitPosition());
        }
        if (srcSheet instanceof XSSFSheet srcX && dstSheet instanceof XSSFSheet dstX) {
            copyXssfSheetSettings(srcX, dstX);
        }
        copyPrintSetup(srcSheet, dstSheet);
    }

    /** View zoom: no common-API getter, so this rides on the sheet CT. */
    private static void copyXssfSheetSettings(XSSFSheet src, XSSFSheet dst) {
        try {
            CTWorksheet srcCt = src.getCTWorksheet();
            CTWorksheet dstCt = dst.getCTWorksheet();
            if (srcCt.isSetSheetViews() && srcCt.getSheetViews().sizeOfSheetViewArray() > 0
                    && dstCt.isSetSheetViews() && dstCt.getSheetViews().sizeOfSheetViewArray() > 0) {
                CTSheetView srcView = srcCt.getSheetViews().getSheetViewArray(0);
                CTSheetView dstView = dstCt.getSheetViews().getSheetViewArray(0);
                if (srcView.isSetZoomScale()) dstView.setZoomScale(srcView.getZoomScale());
                if (srcView.isSetZoomScaleNormal()) dstView.setZoomScaleNormal(srcView.getZoomScaleNormal());
            }
        } catch (RuntimeException e) {
            logger.debug("could not copy zoom settings onto the split output: {}", e.toString());
        }
    }

    /** The commonly set print options: paper size, scale, orientation, fit-to-page. */
    private static void copyPrintSetup(Sheet srcSheet, Sheet dstSheet) {
        PrintSetup src = srcSheet.getPrintSetup();
        PrintSetup dst = dstSheet.getPrintSetup();
        if (src == null || dst == null) {
            return;
        }
        dst.setPaperSize(src.getPaperSize());
        dst.setScale(src.getScale());
        dst.setLandscape(src.getLandscape());
        dstSheet.setFitToPage(srcSheet.getFitToPage());
    }

    /** One row: height, hidden flag, and every cell with its own formatting. */
    private static void copyRow(Row srcRow, Row dstRow, SplitCopy ctx) {
        dstRow.setHeight(srcRow.getHeight());
        dstRow.setZeroHeight(srcRow.getZeroHeight());
        for (int c = srcRow.getFirstCellNum(); c >= 0 && c < srcRow.getLastCellNum(); c++) {
            Cell srcCell = srcRow.getCell(c);
            if (srcCell != null) {
                copyCell(srcCell, dstRow.createCell(c), ctx);
            }
        }
    }

    /** One cell: style by source style index (cached), typed value, hyperlink, comment. */
    private static void copyCell(Cell src, Cell dst, SplitCopy ctx) {
        dst.setCellStyle(cachedStyleFor(src, ctx));
        switch (src.getCellType()) {
            case STRING -> copyString(src, dst);
            case NUMERIC -> {
                if (DateUtil.isCellDateFormatted(src)) {
                    dst.setCellValue(src.getDateCellValue());
                } else {
                    dst.setCellValue(src.getNumericCellValue());
                }
            }
            case BOOLEAN -> dst.setCellValue(src.getBooleanCellValue());
            case FORMULA -> copyFormula(src, dst, ctx);
            case ERROR -> dst.setCellErrorValue(src.getErrorCellValue());
            case BLANK -> dst.setBlank();
            default -> { /* _NONE: nothing to carry over */ }
        }
        copyHyperlink(src, dst, ctx.tgt);
        copyComment(src, dst, ctx.tgt);
    }

    /**
     * The cloned style for a source cell, keyed by the source style index so an output never
     * carries more styles than the source sheet actually uses (Excel caps styles at 64,000).
     * Each output workbook owns its own cache — styles tables are not thread-safe across
     * workbooks.
     */
    private static CellStyle cachedStyleFor(Cell src, SplitCopy ctx) {
        CellStyle srcStyle = src.getCellStyle();
        return ctx.styles.computeIfAbsent((int) srcStyle.getIndex(), k -> safeCloneStyle(ctx.tgt, srcStyle, ctx.src));
    }

    /** Strings keep their rich-text runs; XSSFRichTextString formatting is inline, so it survives the move. */
    private static void copyString(Cell src, Cell dst) {
        if (src instanceof XSSFCell
                && src.getRichStringCellValue() instanceof XSSFRichTextString rich
                && rich.hasFormatting()) {
            dst.setCellValue(rich);
        } else {
            dst.setCellValue(src.getStringCellValue());
        }
    }

    /**
     * Formulas stay formulas when every sheet they reference exists in the output workbook;
     * otherwise the cached result is written as a literal — a dangling sheet reference would
     * make Excel offer to "repair" the file. Relative row references shift by the cell's own
     * row offset with POI's {@link FormulaShifter} (Excel row-copy semantics: {@code $B$4}
     * does not move, {@code B4} and mixed refs move rows); a shift that would produce
     * {@code #REF!} or cannot be parsed keeps the original formula text. Referenced rows
     * that are not in the output stay referenced as formulas, and POI writes no cached
     * results, so the target workbook is marked for full recalculation on open.
     */
    private static void copyFormula(Cell src, Cell dst, SplitCopy ctx) {
        String formula;
        try {
            formula = src.getCellFormula();
        } catch (RuntimeException parseFailure) {
            copyCachedFormulaValue(src, dst);
            return;
        }
        if (!formulaResolvableIn(formula, ctx.tgt)) {
            copyCachedFormulaValue(src, dst);
            return;
        }
        String out = formula;
        int delta = dst.getRowIndex() - src.getRowIndex();
        if (delta != 0 && ctx.shift.parseWb() != null) {
            FormulaShifter shifter = FormulaShifter.createForRowCopy(ctx.shift.srcSheetIndex(),
                    ctx.shift.srcSheetName(), src.getRowIndex(), src.getRowIndex(), delta,
                    SpreadsheetVersion.EXCEL2007);
            String shifted = shiftFormula(formula, ctx.shift.parseWb(), ctx.shift.renderWb(),
                    ctx.shift.srcSheetIndex(), shifter);
            if (shifted != null) {
                out = shifted;
            }
        }
        dst.setCellFormula(out);
        ctx.tgt.setForceFormulaRecalculation(true);
    }

    /** The typed cached result of a formula, written as a literal value. */
    private static void copyCachedFormulaValue(Cell src, Cell dst) {
        try {
            switch (src.getCachedFormulaResultType()) {
                case STRING -> copyString(src, dst);
                case NUMERIC -> {
                    if (DateUtil.isCellDateFormatted(src)) {
                        dst.setCellValue(src.getDateCellValue());
                    } else {
                        dst.setCellValue(src.getNumericCellValue());
                    }
                }
                case BOOLEAN -> dst.setCellValue(src.getBooleanCellValue());
                case ERROR -> dst.setCellErrorValue(src.getErrorCellValue());
                default -> dst.setBlank();
            }
        } catch (RuntimeException e) {
            dst.setBlank();
        }
    }

    /** True when a formula can live in {@code workbook}: sheet-qualified references require that sheet.
     *  Package-visible: the streaming copy path applies the identical resolvability rule. */
    static boolean formulaResolvableIn(String formula, Workbook workbook) {
        var sheetMatcher = SHEET_REF.matcher(formula);
        while (sheetMatcher.find()) {
            String name = sheetMatcher.group(1) != null ? sheetMatcher.group(1) : sheetMatcher.group(2);
            if (workbook.getSheet(name) == null) {
                return false;
            }
        }
        return true;
    }

    private static void copyHyperlink(Cell src, Cell dst, Workbook tgtWb) {
        if (!(src instanceof XSSFCell srcCell)) {
            return;
        }
        XSSFHyperlink link = srcCell.getHyperlink();
        if (link == null) {
            return;
        }
        Hyperlink copy = tgtWb.getCreationHelper().createHyperlink(
                link.getType() != null ? link.getType() : HyperlinkType.URL);
        if (link.getAddress() != null) {
            copy.setAddress(link.getAddress());
        }
        if (copy instanceof XSSFHyperlink xssfCopy && link.getLocation() != null) {
            xssfCopy.setLocation(link.getLocation());
        }
        dst.setHyperlink(copy);
    }

    /**
     * Comments keep author, text, visibility and their anchor position (re-anchored onto the
     * target drawing); the anchor rides on the row, so it shifts onto the output row the
     * comment moved to.
     */
    private static void copyComment(Cell src, Cell dst, Workbook tgtWb) {
        Comment srcComment = src.getCellComment();
        if (srcComment == null) {
            return;
        }
        int rowDelta = dst.getRowIndex() - src.getRowIndex();
        ClientAnchor anchor = tgtWb.getCreationHelper().createClientAnchor();
        ClientAnchor srcAnchor = srcComment.getClientAnchor();
        if (srcAnchor != null) {
            anchor.setCol1(srcAnchor.getCol1());
            anchor.setRow1(srcAnchor.getRow1() + rowDelta);
            anchor.setDx1(srcAnchor.getDx1());
            anchor.setDy1(srcAnchor.getDy1());
            anchor.setCol2(srcAnchor.getCol2());
            anchor.setRow2(srcAnchor.getRow2() + rowDelta);
            anchor.setDx2(srcAnchor.getDx2());
            anchor.setDy2(srcAnchor.getDy2());
            anchor.setAnchorType(srcAnchor.getAnchorType());
        } else {
            anchor.setCol1(dst.getColumnIndex());
            anchor.setCol2(dst.getColumnIndex() + 1);
            anchor.setRow1(dst.getRowIndex());
            anchor.setRow2(dst.getRowIndex() + 1);
        }
        Comment copy = dst.getSheet().createDrawingPatriarch().createCellComment(anchor);
        copy.setAuthor(srcComment.getAuthor());
        copy.setString(srcComment.getString());
        copy.setVisible(srcComment.isVisible());
        dst.setCellComment(copy);
    }

    /**
     * Copies merged regions onto the output, translating their row span onto the compact
     * layout ({@link #translateRowSpan}). A region whose rows were all clipped away is
     * dropped, as is a region that would end up covering a single cell (illegal in Excel).
     */
    private static void copyMergedRegionsShifted(Sheet src, Sheet dst, int headerEndRow,
                                                 NavigableMap<Integer, Integer> rowMap) {
        for (int i = 0; i < src.getNumMergedRegions(); i++) {
            CellRangeAddress region = src.getMergedRegion(i);
            int[] t = translateRowSpan(region.getFirstRow(), region.getLastRow(), headerEndRow, rowMap);
            if (t == null) {
                continue;
            }
            if (t[0] == t[1] && region.getFirstColumn() == region.getLastColumn()) {
                continue;
            }
            dst.addMergedRegion(new CellRangeAddress(t[0], t[1],
                    region.getFirstColumn(), region.getLastColumn()));
        }
    }

    /**
     * Maps the source row span {@code [from..to]} onto the output rows: rows inside the
     * header region keep their source indexes, data rows are translated through the compact
     * {@code rowMap}. Returns the surviving output span {@code {firstRow, lastRow}}, or
     * {@code null} when none of the span's rows was copied (the range is dropped).
     * Package-visible: the streaming copy path translates sheet-level artefacts with the exact
     * same mapping.
     */
    static int[] translateRowSpan(int from, int to, int headerEndRow,
                                  NavigableMap<Integer, Integer> rowMap) {
        int first = -1;
        int last = -1;
        int headerTop = Math.min(to, headerEndRow);
        if (from <= headerTop) {
            first = from;
            last = headerTop;
        }
        int dataFrom = Math.max(from, headerEndRow + 1);
        NavigableMap<Integer, Integer> dataPart =
                dataFrom <= to ? rowMap.subMap(dataFrom, true, to, true) : Collections.emptyNavigableMap();
        if (!dataPart.isEmpty()) {
            int dataFirst = rowMap.get(dataPart.firstKey());
            int dataLast = rowMap.get(dataPart.lastKey());
            if (first < 0) {
                first = dataFirst;
                last = dataLast;
            } else {
                first = Math.min(first, dataFirst);
                last = Math.max(last, dataLast);
            }
        }
        return first < 0 ? null : new int[]{first, last};
    }

    /** Autofilter range, translated onto the compact output rows (dropped when it clips away). */
    private static void copyAutoFilterShifted(Sheet src, Sheet dst, int headerEndRow,
                                              NavigableMap<Integer, Integer> rowMap) {
        if (!(src instanceof XSSFSheet srcX) || !(dst instanceof XSSFSheet dstX)) {
            return;
        }
        try {
            CTAutoFilter filter = srcX.getCTWorksheet().getAutoFilter();
            if (filter == null || filter.getRef() == null) {
                return;
            }
            CellRangeAddress range = CellRangeAddress.valueOf(filter.getRef());
            int[] t = translateRowSpan(range.getFirstRow(), range.getLastRow(), headerEndRow, rowMap);
            if (t != null) {
                dstX.setAutoFilter(new CellRangeAddress(t[0], t[1],
                        range.getFirstColumn(), range.getLastColumn()));
            }
        } catch (RuntimeException e) {
            logger.debug("could not copy the autofilter onto the split output: {}", e.toString());
        }
    }

    /**
     * Copies conditional formatting from {@code srcSheet} onto {@code dstSheet}, translating
     * each rule's ranges onto the compact output rows ({@link #translateCfRanges}); a rule
     * whose ranges all clip away is dropped entirely. When the first surviving range's anchor
     * moved, the rule formulas shift by the same offset (best effort). The CT copy POI
     * performs keeps each rule's {@code dxfId}, which indexes the SOURCE workbook's dxf
     * table, so every dxf is re-registered on the target styles table and the id remapped —
     * a stale id would point at the wrong (or a missing) rule style and trip Excel's repair.
     * Not supported from non-XSSF sources (outputs are always .xlsx).
     */
    private static void copyConditionalFormattings(Sheet srcSheet, Sheet dstSheet,
                                                   List<ConditionalFormatting> conditionalFormattings,
                                                   int headerEndRow, NavigableMap<Integer, Integer> rowMap) {
        if (conditionalFormattings == null) {
            conditionalFormattings = extractConditionalFormattings(srcSheet);
        }
        if (conditionalFormattings.isEmpty() || !(dstSheet instanceof XSSFSheet dstX)) {
            return;
        }
        XSSFSheetConditionalFormatting dstCf = dstX.getSheetConditionalFormatting();
        StylesTable srcStyles = srcSheet instanceof XSSFSheet srcX ? srcX.getWorkbook().getStylesSource() : null;
        StylesTable dstStyles = dstX.getWorkbook().getStylesSource();
        List<Integer> clippedAway = new ArrayList<>();
        for (ConditionalFormatting cf : conditionalFormattings) {
            int index = dstCf.addConditionalFormatting(cf); // verbatim CT copy incl. raw dxf ids
            CTConditionalFormatting copied = dstX.getCTWorksheet().getConditionalFormattingArray(index);
            int[] translation = translateCfRanges(copied, headerEndRow, rowMap);
            if (translation == null) {
                clippedAway.add(index);
                continue;
            }
            int delta = translation[0];
            if (delta != 0 && srcSheet.getWorkbook() instanceof XSSFWorkbook srcX) {
                XSSFEvaluationWorkbook ewb = XSSFEvaluationWorkbook.create(srcX);
                int sheetIndex = srcX.getSheetIndex(srcSheet.getSheetName());
                shiftCfRuleFormulas(copied, ewb, ewb, sheetIndex, srcSheet.getSheetName(),
                        translation[1], delta);
            }
            if (srcStyles != null) {
                remapCfDxfIds(copied, srcStyles, dstStyles);
            }
        }
        for (int i = clippedAway.size() - 1; i >= 0; i--) {
            dstX.getCTWorksheet().removeConditionalFormatting(clippedAway.get(i));
        }
    }

    /**
     * Re-registers every rule's {@code dxfId} of a copied conditional formatting against the
     * TARGET styles table ({@code srcStyles} holds the source table the ids index into) —
     * a stale id would point at the wrong (or a missing) rule style and trip Excel's repair.
     * Package-visible: the streaming path copies CF blocks as raw CT and remaps the same way.
     */
    static void remapCfDxfIds(CTConditionalFormatting copied, StylesTable srcStyles, StylesTable dstStyles) {
        for (CTCfRule rule : copied.getCfRuleArray()) {
            if (!rule.isSetDxfId() || rule.getDxfId() < 0) {
                continue;
            }
            try {
                CTDxf dxf = srcStyles.getDxfAt((int) rule.getDxfId());
                // putDxf returns size-after-add, i.e. index + 1 (see XSSFConditionalFormattingRule).
                rule.setDxfId(dstStyles.putDxf((CTDxf) dxf.copy()) - 1L);
            } catch (RuntimeException e) {
                logger.debug("could not remap conditional-format style {}: {}", rule.getDxfId(), e.toString());
                rule.unsetDxfId();
            }
        }
    }

    /**
     * Rewrites the copied conditional formatting's sqref onto the compact output rows.
     * Returns {@code {delta, anchorRow}} — the row offset and source anchor of the first
     * surviving range, for shifting the rule formulas — or {@code null} when every range
     * clipped away (the caller then drops the whole conditional formatting).
     */
    static int[] translateCfRanges(CTConditionalFormatting copied, int headerEndRow,
                                   NavigableMap<Integer, Integer> rowMap) {
        List<String> refs = new ArrayList<>();
        int[] translation = null;
        for (Object ref : copied.getSqref()) {
            String refStr = String.valueOf(ref);
            CellRangeAddress range;
            try {
                range = CellRangeAddress.valueOf(refStr);
            } catch (RuntimeException e) {
                refs.add(refStr); // not a cell range: ride along unchanged
                continue;
            }
            int[] t = translateRowSpan(range.getFirstRow(), range.getLastRow(), headerEndRow, rowMap);
            if (t == null) {
                continue;
            }
            refs.add(new CellRangeAddress(t[0], t[1], range.getFirstColumn(), range.getLastColumn()).formatAsString());
            if (translation == null) {
                translation = new int[]{t[0] - range.getFirstRow(), range.getFirstRow()};
            }
        }
        if (translation == null) {
            return null;
        }
        copied.setSqref(refs);
        return translation;
    }

    /**
     * Shifts every formula of one conditional formatting's rules by {@code delta} rows.
     * Relative references move wholesale (Excel row-copy semantics, anchored at the rule's
     * range); a formula that cannot be parsed or that would turn a reference into
     * {@code #REF!} keeps its original text. {@code parseWb}/{@code renderWb} parse against
     * the SOURCE workbook (the DOM path builds them from the open source view; the streaming
     * path passes a sheet-name skeleton that resolves the same sheet names).
     */
    static void shiftCfRuleFormulas(CTConditionalFormatting copied, FormulaParsingWorkbook parseWb,
                                    FormulaRenderingWorkbook renderWb, int sheetIndex,
                                    String srcSheetName, int anchorRow, int delta) {
        FormulaShifter shifter = FormulaShifter.createForRowCopy(sheetIndex, srcSheetName,
                anchorRow, SpreadsheetVersion.EXCEL2007.getLastRowIndex(), delta,
                SpreadsheetVersion.EXCEL2007);
        for (CTCfRule rule : copied.getCfRuleArray()) {
            for (int f = 0; f < rule.sizeOfFormulaArray(); f++) {
                String shifted = shiftFormula(rule.getFormulaArray(f), parseWb, renderWb, sheetIndex, shifter);
                if (shifted != null) {
                    rule.setFormulaArray(f, shifted);
                }
            }
        }
    }

    /**
     * Re-parses {@code formula} against the source workbook, applies {@code shifter} and
     * renders the result. Returns {@code null} when the formula cannot be parsed, references
     * no shifted row, or the shift would break a reference into {@code #REF!} — the caller
     * then keeps the original formula text.
     */
    static String shiftFormula(String formula, FormulaParsingWorkbook parseWb,
                               FormulaRenderingWorkbook renderWb, int sheetIndex,
                               FormulaShifter shifter) {
        if (formula == null || formula.isBlank()) {
            return null;
        }
        try {
            Ptg[] ptgs = FormulaParser.parse(formula, parseWb, FormulaType.CELL, sheetIndex);
            if (!shifter.adjustFormula(ptgs, sheetIndex)) {
                return null; // nothing referenced a shifted row
            }
            String shifted = FormulaRenderer.toFormulaString(renderWb, ptgs);
            if (shifted.contains("#REF!") && !formula.contains("#REF!")) {
                return null; // the shift would break a reference: keep the original
            }
            return shifted;
        } catch (RuntimeException e) {
            return null;
        }
    }

    // ==================== Data Validation (dropdown) copying ====================

    /** Matches {@code Sheet2!A1} or {@code 'My Sheet'!A1} sheet references inside a validation formula. */
    private static final java.util.regex.Pattern SHEET_REF = java.util.regex.Pattern.compile("(?:'([^']*)'|([A-Za-z_][A-Za-z0-9_.]*))!");

    /**
     * Copies the data validations (dropdowns, 数据有效性) of {@code sourceSheet} into
     * {@code targetSheet}, remapping the validated column positions through {@code columnMap}.
     *
     * <p>{@code columnMap} translates source column indexes to target column indexes; pass
     * {@code null} for an identity mapping (target keeps the source grid). Rows are kept at
     * their source positions (this overload copies whole-grid sheets); the split path uses
     * the compact-layout variant that also translates rows. Region columns missing from
     * {@code columnMap} (columns the split drops) are skipped; a validation left with no
     * surviving region is dropped entirely.
     *
     * <p>A validation whose formula references a sheet or named range that does not exist
     * in the target workbook is skipped rather than copied: Excel treats such dangling
     * references as damage and offers to "repair" the file. Explicit literal lists are
     * always self-contained and always copied.
     *
     * @param sourceSheet sheet holding the original validations
     * @param targetSheet sheet in the (possibly different) target workbook to receive them
     * @param columnMap   source column → target column, or {@code null} for identity
     * @return the number of validations added to the target sheet
     */
    public static int copyDataValidations(Sheet sourceSheet, Sheet targetSheet, Map<Integer, Integer> columnMap) {
        return copyDataValidations(sourceSheet.getDataValidations(), targetSheet, columnMap);
    }

    /**
     * Same as {@link #copyDataValidations(Sheet, Sheet, Map)} but operating on a validation
     * list extracted beforehand via {@link #extractValidations(Sheet)} — parallel output
     * writers share the pre-extracted snapshot instead of re-parsing the source sheet.
     *
     * @param validations validations of the source sheet (may be empty)
     * @param targetSheet sheet in the target workbook to receive them
     * @param columnMap   source column → target column, or {@code null} for identity
     * @return the number of validations added to the target sheet
     */
    public static int copyDataValidations(List<? extends DataValidation> validations, Sheet targetSheet,
                                          Map<Integer, Integer> columnMap) {
        return copyDataValidations(validations, targetSheet, columnMap, 0, null, null);
    }

    /**
     * Core validation copy: as the public overload, plus the validated row ranges are
     * translated onto the compact output layout through {@code rowMap} (pass {@code null}
     * for the identity mapping used by whole-grid copies). When the first region's anchor
     * row moved, relative row references inside the constraint formulas shift by the same
     * offset (Excel anchors a validation's relative refs at the applied range's top-left);
     * absolute references never move. {@code ctx} is the source sheet's formula shift context
     * ({@code null} keeps constraint formulas verbatim). Package-visible: the streaming path
     * feeds SAX-parsed validations through this exact method.
     *
     * @return the number of validations added to the target sheet
     */
    static int copyDataValidations(List<? extends DataValidation> validations, Sheet targetSheet,
                                   Map<Integer, Integer> columnMap,
                                   int headerEndRow, NavigableMap<Integer, Integer> rowMap,
                                   ShiftContext ctx) {
        if (validations == null || validations.isEmpty()) {
            return 0;
        }
        DataValidationHelper helper = targetSheet.getDataValidationHelper();
        int added = 0;
        for (DataValidation dv : validations) {
            DataValidationConstraint constraint = dv.getValidationConstraint();
            if (!formulaResolvable(constraint.getFormula1(), targetSheet.getWorkbook())
                    || !formulaResolvable(constraint.getFormula2(), targetSheet.getWorkbook())) {
                logger.debug("skipping validation: formula references a sheet/range absent from the target workbook");
                continue;
            }
            CellRangeAddressList regions = translateRegions(dv.getRegions(), columnMap, headerEndRow, rowMap);
            if (regions == null) {
                continue;
            }
            int[] anchorDelta = regionAnchorDelta(dv.getRegions(), columnMap, headerEndRow, rowMap);
            String f1 = shiftedDvFormula(constraint.getFormula1(), ctx, anchorDelta);
            String f2 = shiftedDvFormula(constraint.getFormula2(), ctx, anchorDelta);
            DataValidationConstraint rebuilt = rebuildConstraint(helper, constraint, f1, f2);
            if (rebuilt == null) {
                continue;
            }
            DataValidation copy = helper.createValidation(rebuilt, regions);
            copy.setEmptyCellAllowed(dv.getEmptyCellAllowed());
            copy.setShowErrorBox(dv.getShowErrorBox());
            copy.setShowPromptBox(dv.getShowPromptBox());
            copy.setSuppressDropDownArrow(dv.getSuppressDropDownArrow());
            if (dv.getErrorBoxTitle() != null || dv.getErrorBoxText() != null) {
                copy.createErrorBox(dv.getErrorBoxTitle(), dv.getErrorBoxText());
            }
            if (dv.getPromptBoxTitle() != null || dv.getPromptBoxText() != null) {
                copy.createPromptBox(dv.getPromptBoxTitle(), dv.getPromptBoxText());
            }
            targetSheet.addValidationData(copy);
            added++;
        }
        return added;
    }

    /**
     * The row offset of the first region's anchor ({@code {newAnchor - oldAnchor, oldAnchor}}),
     * for shifting a validation's relative constraint formulas; {@code null} when nothing
     * moved or the region was dropped.
     */
    private static int[] regionAnchorDelta(CellRangeAddressList regions, Map<Integer, Integer> columnMap,
                                           int headerEndRow, NavigableMap<Integer, Integer> rowMap) {
        if (rowMap == null || regions == null || regions.countRanges() == 0) {
            return null;
        }
        CellRangeAddress first = regions.getCellRangeAddresses()[0];
        int[] t = translateRowSpan(first.getFirstRow(), first.getLastRow(), headerEndRow, rowMap);
        if (t == null || t[0] == first.getFirstRow()) {
            return null;
        }
        return new int[]{t[0] - first.getFirstRow(), first.getFirstRow()};
    }

    /**
     * A validation constraint formula with its relative row references shifted by the
     * region anchor's move ({@code anchorDelta} from {@link #regionAnchorDelta}); unchanged
     * when the formula is empty, purely absolute, unparseable, or would turn a reference
     * into {@code #REF!}.
     */
    private static String shiftedDvFormula(String formula, ShiftContext ctx, int[] anchorDelta) {
        if (ctx == null || ctx.parseWb() == null || anchorDelta == null
                || formula == null || formula.isBlank()) {
            return formula;
        }
        FormulaShifter shifter = FormulaShifter.createForRowCopy(ctx.srcSheetIndex(), ctx.srcSheetName(),
                anchorDelta[1], SpreadsheetVersion.EXCEL2007.getLastRowIndex(), anchorDelta[0],
                SpreadsheetVersion.EXCEL2007);
        String shifted = shiftFormula(formula, ctx.parseWb(), ctx.renderWb(), ctx.srcSheetIndex(), shifter);
        return shifted != null ? shifted : formula;
    }

    /**
     * Rebuilds {@code constraint} through {@code helper} so the new validation is owned by the
     * target workbook (constraints are workbook-agnostic value holders, but XSSF writes the
     * rebuilt constraint's formulas into the target sheet's own XML — the POI copy-safety way).
     * {@code f1}/{@code f2} are the (possibly anchor-shifted) constraint formulas. Returns
     * {@code null} for constraint types this plugin does not reproduce.
     */
    private static DataValidationConstraint rebuildConstraint(DataValidationHelper helper,
                                                              DataValidationConstraint c, String f1, String f2) {
        return switch (c.getValidationType()) {
            case DataValidationConstraint.ValidationType.LIST -> {
                // POI stores explicit lists as a quoted "a,b,c" literal; anything else is a range/formula.
                if (f1 != null && f1.startsWith("\"") && f1.endsWith("\"")) {
                    yield helper.createExplicitListConstraint(f1.substring(1, f1.length() - 1).split(",", -1));
                }
                yield helper.createFormulaListConstraint(f1);
            }
            case DataValidationConstraint.ValidationType.DATE -> helper.createDateConstraint(c.getOperator(), f1, f2, null);
            case DataValidationConstraint.ValidationType.TIME -> helper.createTimeConstraint(c.getOperator(), f1, f2);
            case DataValidationConstraint.ValidationType.DECIMAL, DataValidationConstraint.ValidationType.INTEGER ->
                    helper.createNumericConstraint(c.getValidationType(), c.getOperator(), f1, f2);
            case DataValidationConstraint.ValidationType.TEXT_LENGTH -> helper.createTextLengthConstraint(c.getOperator(), f1, f2);
            case DataValidationConstraint.ValidationType.FORMULA -> helper.createCustomConstraint(f1);
            default -> null;
        };
    }

    /**
     * True when a validation formula can live in {@code workbook}: explicit quoted lists are
     * self-contained; sheet-qualified references require that sheet to exist; bare names are
     * named ranges and require a matching defined name; plain literals/cell refs pass. {@code null}
     * formulas (half of an unused operator pair) pass.
     */
    private static boolean formulaResolvable(String formula, Workbook workbook) {
        if (formula == null || formula.isBlank() || formula.startsWith("\"")) {
            return true;
        }
        var sheetMatcher = SHEET_REF.matcher(formula);
        if (sheetMatcher.find()) {
            String name = sheetMatcher.group(1) != null ? sheetMatcher.group(1) : sheetMatcher.group(2);
            return workbook.getSheet(name) != null;
        }
        // No sheet qualification — a bare identifier is a named range.
        String trimmed = formula.trim();
        if (trimmed.matches("[A-Za-z_][A-Za-z0-9_.]*")) {
            return workbook.getName(trimmed) != null;
        }
        return true;
    }

    /**
     * Rebuilds {@code regions} with columns translated through {@code columnMap} ({@code null}
     * = identity) and rows translated onto the compact output layout through {@code rowMap}
     * ({@code null} = keep source rows, used by whole-grid copies). Locations whose column
     * does not map or whose rows were all clipped away are dropped; a fully-dropped region
     * returns {@code null}.
     */
    private static CellRangeAddressList translateRegions(CellRangeAddressList regions, Map<Integer, Integer> columnMap,
                                                         int headerEndRow, NavigableMap<Integer, Integer> rowMap) {
        if (regions == null) {
            return null;
        }
        CellRangeAddressList out = new CellRangeAddressList();
        for (CellRangeAddress addr : regions.getCellRangeAddresses()) {
            Integer first = columnMap == null ? addr.getFirstColumn() : columnMap.get(addr.getFirstColumn());
            Integer last = columnMap == null ? addr.getLastColumn() : columnMap.get(addr.getLastColumn());
            if (first == null || last == null || first > last) {
                continue;
            }
            int firstRow = addr.getFirstRow();
            int lastRow = addr.getLastRow();
            if (rowMap != null) {
                int[] t = translateRowSpan(firstRow, lastRow, headerEndRow, rowMap);
                if (t == null) {
                    continue;
                }
                firstRow = t[0];
                lastRow = t[1];
            }
            out.addCellRangeAddress(new CellRangeAddress(firstRow, lastRow, first, last));
        }
        return out.countRanges() == 0 ? null : out;
    }

    // ==================== Private Helper Methods ====================

    /**
     * Clones {@code src} into a new cell style owned by {@code targetWb}, guarding against two
     * known POI hazards.
     *
     * <p>First, a cross-workbook bug: when {@code src.getDataFormatString()} returns {@code null}
     * (the style's number-format index is not resolvable in the source styles table — i.e.
     * effectively "General"), {@link CellStyle#cloneStyleFrom} calls
     * {@code StylesTable.putNumberFormat(null)}, which inserts a {@code null} value into the
     * target workbook's number-format map. The very next clone then iterates that map in
     * {@code StylesTable.getNumberFormatId} and throws {@code NullPointerException} on
     * {@code entry.getValue().equals(fmt)}. To avoid poisoning the styles table we only clone
     * when the data-format string is resolvable; otherwise the value is still written, just
     * without the (meaningless "General") source styling.
     *
     * <p>Second, a cross-format limitation: {@code cloneStyleFrom} only works between styles of
     * the same binary format, so cloning an HSSF (.xls) source style into an XSSF (.xlsx) output
     * would throw {@code IllegalArgumentException}. For that case the style is carried over
     * field by field instead (see {@link #cloneHssfStyleToXssf}).
     *
     * @param targetWb the workbook that will own the returned style
     * @param src      the source cell style to clone (from any workbook); may be null
     * @param srcWb    the workbook owning {@code src} (source of palette/font colours)
     * @return a new style owned by {@code targetWb}
     */
    private static CellStyle safeCloneStyle(Workbook targetWb, CellStyle src, Workbook srcWb) {
        CellStyle style = targetWb.createCellStyle();
        if (src instanceof XSSFCellStyle && targetWb instanceof XSSFWorkbook
                && src.getDataFormatString() != null) {
            style.cloneStyleFrom(src);
        } else if (src instanceof HSSFCellStyle hsrc && targetWb instanceof XSSFWorkbook xwb
                && srcWb instanceof HSSFWorkbook hwb) {
            try {
                cloneHssfStyleToXssf((XSSFCellStyle) style, hsrc, hwb, xwb);
            } catch (RuntimeException e) {
                logger.debug("could not clone an .xls cell style; the cell keeps its value "
                        + "with default styling: {}", e.toString());
            }
        }
        return style;
    }

    /**
     * Manual HSSF→XSSF style clone for legacy .xls sources. Font, number format, alignment,
     * vertical alignment, wrap, indention, rotation and lock/hide flags, fill and borders are
     * carried over field by field. Colours ride the RGB triplet where the source colour
     * carries one (custom-palette colours survive as RGB); border colours come from the
     * standard palette index and fall back to the default colour for a custom index.
     */
    private static void cloneHssfStyleToXssf(XSSFCellStyle dst, HSSFCellStyle src, HSSFWorkbook srcWb,
                                             XSSFWorkbook tgt) {
        HSSFFont hFont = src.getFont(srcWb);
        XSSFFont font = tgt.createFont();
        font.setFontName(hFont.getFontName());
        font.setFontHeightInPoints(hFont.getFontHeightInPoints());
        font.setBold(hFont.getBold());
        font.setItalic(hFont.getItalic());
        font.setStrikeout(hFont.getStrikeout());
        font.setUnderline(hFont.getUnderline());
        font.setTypeOffset(hFont.getTypeOffset());
        font.setColor(xssfColorFromHssf(hFont.getHSSFColor(srcWb)));
        dst.setFont(font);

        dst.setDataFormat(tgt.createDataFormat().getFormat(src.getDataFormatString()));
        dst.setAlignment(src.getAlignment());
        dst.setVerticalAlignment(src.getVerticalAlignment());
        dst.setWrapText(src.getWrapText());
        dst.setIndention(src.getIndention());
        dst.setRotation(src.getRotation());
        dst.setLocked(src.getLocked());
        dst.setHidden(src.getHidden());

        dst.setFillPattern(src.getFillPattern());
        dst.setFillForegroundColor(xssfColorFromHssf(src.getFillForegroundColorColor()));
        dst.setFillBackgroundColor(xssfColorFromHssf(src.getFillBackgroundColorColor()));

        dst.setBorderTop(src.getBorderTop());
        dst.setBorderBottom(src.getBorderBottom());
        dst.setBorderLeft(src.getBorderLeft());
        dst.setBorderRight(src.getBorderRight());
        dst.setTopBorderColor(xssfColorForPaletteIndex(src.getTopBorderColor()));
        dst.setBottomBorderColor(xssfColorForPaletteIndex(src.getBottomBorderColor()));
        dst.setLeftBorderColor(xssfColorForPaletteIndex(src.getLeftBorderColor()));
        dst.setRightBorderColor(xssfColorForPaletteIndex(src.getRightBorderColor()));
    }

    /**
     * An XSSF colour carrying the same RGB as the HSSF colour, or {@code null} when the
     * source colour has no RGB triplet (the target keeps the default colour).
     */
    private static XSSFColor xssfColorFromHssf(HSSFColor color) {
        if (color == null || color.getTriplet() == null) {
            return null;
        }
        short[] triplet = color.getTriplet();
        return new XSSFColor(new byte[]{(byte) triplet[0], (byte) triplet[1], (byte) triplet[2]});
    }

    /**
     * The standard-palette colour for an HSSF palette index, or {@code null} for a custom
     * index (the border then keeps the default colour).
     */
    private static XSSFColor xssfColorForPaletteIndex(short index) {
        return xssfColorFromHssf(HSSFColor.getIndexHash().get((int) index));
    }

    /**
     * Loads an existing XSSFWorkbook from the given path, or creates a new empty one
     * if the file does not yet exist or is empty.
     *
     * @param targetFilePath path to the target Excel file
     * @return a Workbook ( caller must close)
     * @throws IOException if an I/O error occurs opening the file
     */
    private static Workbook loadOrCreate(String targetFilePath) throws IOException {
        File file = new File(targetFilePath);
        if (file.exists() && file.length() > 0) {
            try (FileInputStream fis = new FileInputStream(file)) {
                return WorkbookFactory.create(fis);
            }
        }
        return new XSSFWorkbook();
    }

    /**
     * Copies rows 0 to {@code endRowIndex} from {@code sourceSheet} to a newly created
     * sheet in {@code targetWorkbook}. Cell styles, column widths, row heights, and
     * merged regions are all preserved. No file is written.
     *
     * @param sourceSheet    already-loaded source Sheet
     * @param targetWorkbook already-open target Workbook (in memory)
     * @param targetSheetName name to give the new sheet in targetWorkbook
     * @param endRowIndex    end row index (0-based, inclusive); the source sheet's
     *                       {@code lastRowNum} is used as the upper bound if this value
     *                       exceeds it
     */
    private static Sheet copySheetRows(Sheet sourceSheet, Workbook targetWorkbook,
                                      String targetSheetName, int endRowIndex) {
        Sheet targetSheet = targetWorkbook.createSheet(targetSheetName);
        copyColumnWidths(sourceSheet, targetSheet);
        targetSheet.setDefaultRowHeight(sourceSheet.getDefaultRowHeight());

        Map<Integer, CellStyle> styleCache = new HashMap<>();
        int actualEnd = Math.min(endRowIndex, sourceSheet.getLastRowNum());

        for (int rowIdx = 0; rowIdx <= actualEnd; rowIdx++) {
            Row srcRow = sourceSheet.getRow(rowIdx);
            if (srcRow == null) continue;
            Row dstRow = targetSheet.createRow(rowIdx);
            dstRow.setHeight(srcRow.getHeight());
            copyCells(srcRow, dstRow, targetWorkbook, sourceSheet.getWorkbook(), styleCache);
        }

        copyMergedRegions(sourceSheet, targetSheet, actualEnd);
        return targetSheet;
    }

    private static void copyCells(Row srcRow, Row dstRow,
                                  Workbook targetWb, Workbook sourceWb,
                                  Map<Integer, CellStyle> styleCache) {
        for (int col = srcRow.getFirstCellNum(); col < srcRow.getLastCellNum(); col++) {
            Cell src = srcRow.getCell(col);
            if (src == null) continue;

            Cell dst = dstRow.createCell(col);

            CellStyle style = styleCache.computeIfAbsent(
                    src.getCellStyle().hashCode(),
                    k -> safeCloneStyle(targetWb, src.getCellStyle(), sourceWb));
            dst.setCellStyle(style);

            switch (src.getCellType()) {
                case STRING:
                    dst.setCellValue(src.getStringCellValue());
                    break;
                case NUMERIC:
                    if (DateUtil.isCellDateFormatted(src)) {
                        dst.setCellValue(src.getDateCellValue());
                    } else {
                        dst.setCellValue(src.getNumericCellValue());
                    }
                    break;
                case BOOLEAN:
                    dst.setCellValue(src.getBooleanCellValue());
                    break;
                case FORMULA:
                    dst.setCellFormula(src.getCellFormula());
                    break;
                case BLANK:
                    dst.setBlank();
                    break;
                case ERROR:
                    dst.setCellErrorValue(src.getErrorCellValue());
                    break;
                default:
                    break;
            }
        }
    }

    private static void copyColumnWidths(Sheet src, Sheet dst) {
        int maxCol = 0;
        for (Row row : src) {
            if (row.getLastCellNum() > maxCol) maxCol = row.getLastCellNum();
        }
        dst.setDefaultColumnWidth(src.getDefaultColumnWidth());
        for (int i = 0; i < maxCol; i++) {
            dst.setColumnWidth(i, src.getColumnWidth(i));
        }
    }

    private static void copyMergedRegions(Sheet src, Sheet dst, int endRow) {
        for (int i = 0; i < src.getNumMergedRegions(); i++) {
            CellRangeAddress region = src.getMergedRegion(i);
            if (region.getLastRow() <= endRow) {
                dst.addMergedRegion(region.copy());
            }
        }
    }

    private static String getSheetNames(Workbook workbook) {
        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < workbook.getNumberOfSheets(); i++) {
            if (i > 0) sb.append(", ");
            sb.append(workbook.getSheetName(i));
        }
        return sb.append("]").toString();
    }
}
