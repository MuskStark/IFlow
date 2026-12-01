package fan.summer.fengyu.plugin.excel;

import fan.summer.fengyu.sdk.PluginMessages;
import org.apache.poi.ss.usermodel.*;
import org.apache.poi.ss.util.CellRangeAddress;
import org.apache.poi.ss.util.CellRangeAddressList;
import org.apache.poi.xssf.usermodel.XSSFWorkbook;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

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
     * Copies rows 0 to endRowIndex from sourceSheet into targetWorkbook as a new sheet.
     * No file I/O is performed — both objects must already be in memory.
     *
     * @param sourceSheet    already-loaded source Sheet
     * @param targetWorkbook already-open target Workbook (in memory)
     * @param sheetName      name to give the new sheet in targetWorkbook
     * @param endRowIndex    end row index (0-based, inclusive)
     */
    public static void copyHeaderToWorkbook(Sheet sourceSheet, Workbook targetWorkbook,
                                             String sheetName, int endRowIndex) {
        copySheetRows(sourceSheet, targetWorkbook, sheetName, endRowIndex);
    }

    /**
     * Writes data rows into an already-existing in-memory sheet, starting at startRowIndex.
     * No file I/O is performed.
     *
     * @param targetSheet    already-created Sheet inside targetWorkbook
     * @param targetWorkbook the Workbook that owns targetSheet (needed for CellStyle creation)
     * @param templateRow    row whose cell styles are used as template (may be null)
     * @param startRowIndex  first row index to write at (0-based)
     * @param rows           data rows to write
     */
    public static void writeDataRowsToSheet(Sheet targetSheet, Workbook targetWorkbook,
                                             Row templateRow, int startRowIndex,
                                             List<Map<Integer, Object>> rows) {
        Map<Integer, CellStyle> styleCache = new HashMap<>();
        int rowIdx = startRowIndex;
        for (Map<Integer, Object> rowData : rows) {
            Row row = targetSheet.createRow(rowIdx++);
            rowData.forEach((colIdx, value) -> {
                Cell cell = row.createCell(colIdx);
                if (templateRow != null) {
                    Cell templateCell = templateRow.getCell(colIdx);
                    if (templateCell != null) {
                        CellStyle style = styleCache.computeIfAbsent(colIdx,
                                k -> safeCloneStyle(targetWorkbook, templateCell.getCellStyle()));
                        cell.setCellStyle(style);
                    }
                }
                if (value instanceof Number) cell.setCellValue(((Number) value).doubleValue());
                else if (value instanceof Boolean) cell.setCellValue((Boolean) value);
                else if (value != null) cell.setCellValue(value.toString());
            });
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
        Sheet targetSheet = copySheetRows(sourceSheet, targetWorkbook, sourceSheet.getSheetName(), sourceSheet.getLastRowNum());
        // Whole-sheet copies keep the dropdowns: validations apply to the same rows/columns.
        copyDataValidations(sourceSheet, targetSheet, null);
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
     * their source positions — split outputs preserve the header row structure, so a
     * validation region that starts at the first data row stays aligned. Region columns
     * missing from {@code columnMap} (columns the split drops) are skipped; a validation
     * left with no surviving region is dropped entirely.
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
        List<? extends DataValidation> validations = sourceSheet.getDataValidations();
        if (validations.isEmpty()) {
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
            DataValidationConstraint rebuilt = rebuildConstraint(helper, constraint);
            if (rebuilt == null) {
                continue;
            }
            CellRangeAddressList regions = remapRegions(dv.getRegions(), columnMap);
            if (regions == null) {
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
     * Rebuilds {@code constraint} through {@code helper} so the new validation is owned by the
     * target workbook (constraints are workbook-agnostic value holders, but XSSF writes the
     * rebuilt constraint's formulas into the target sheet's own XML — the POI copy-safety way).
     * Returns {@code null} for constraint types this plugin does not reproduce.
     */
    private static DataValidationConstraint rebuildConstraint(DataValidationHelper helper, DataValidationConstraint c) {
        String f1 = c.getFormula1();
        String f2 = c.getFormula2();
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
     * = identity). Locations whose column does not map are dropped; a fully-dropped region
     * returns {@code null}.
     */
    private static CellRangeAddressList remapRegions(CellRangeAddressList regions, Map<Integer, Integer> columnMap) {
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
            out.addCellRangeAddress(new CellRangeAddress(addr.getFirstRow(), addr.getLastRow(), first, last));
        }
        return out.countRanges() == 0 ? null : out;
    }

    // ==================== Private Helper Methods ====================

    /**
     * Clones {@code src} into a new cell style owned by {@code targetWb}, guarding against a
     * POI cross-workbook bug.
     *
     * <p>When {@code src.getDataFormatString()} returns {@code null} (the style's number-format
     * index is not resolvable in the source styles table — i.e. effectively "General"),
     * {@link CellStyle#cloneStyleFrom} calls {@code StylesTable.putNumberFormat(null)}, which
     * inserts a {@code null} value into the target workbook's number-format map. The very next
     * clone then iterates that map in {@code StylesTable.getNumberFormatId} and throws
     * {@code NullPointerException} on {@code entry.getValue().equals(fmt)}. To avoid poisoning the
     * styles table we only clone when the data-format string is resolvable; otherwise the value is
     * still written, just without the (meaningless "General") source styling.
     *
     * @param targetWb the workbook that will own the returned style
     * @param src      the source cell style to clone (from any workbook); may be null
     * @return a new style owned by {@code targetWb}
     */
    private static CellStyle safeCloneStyle(Workbook targetWb, CellStyle src) {
        CellStyle style = targetWb.createCellStyle();
        if (src != null && src.getDataFormatString() != null) {
            style.cloneStyleFrom(src);
        }
        return style;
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
            copyCells(srcRow, dstRow, targetWorkbook, styleCache);
        }

        copyMergedRegions(sourceSheet, targetSheet, actualEnd);
        return targetSheet;
    }

    private static void copyCells(Row srcRow, Row dstRow,
                                  Workbook targetWb,
                                  Map<Integer, CellStyle> styleCache) {
        for (int col = srcRow.getFirstCellNum(); col < srcRow.getLastCellNum(); col++) {
            Cell src = srcRow.getCell(col);
            if (src == null) continue;

            Cell dst = dstRow.createCell(col);

            CellStyle style = styleCache.computeIfAbsent(
                    src.getCellStyle().hashCode(),
                    k -> safeCloneStyle(targetWb, src.getCellStyle()));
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
