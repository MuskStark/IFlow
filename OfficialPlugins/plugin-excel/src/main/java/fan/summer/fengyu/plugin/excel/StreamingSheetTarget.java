package fan.summer.fengyu.plugin.excel;

import org.openxmlformats.schemas.spreadsheetml.x2006.main.CTConditionalFormatting;
import org.openxmlformats.schemas.spreadsheetml.x2006.main.CTPageMargins;
import org.openxmlformats.schemas.spreadsheetml.x2006.main.CTPageSetup;
import org.openxmlformats.schemas.spreadsheetml.x2006.main.CTPrintOptions;
import org.openxmlformats.schemas.spreadsheetml.x2006.main.CTSheetView;
import org.openxmlformats.schemas.spreadsheetml.x2006.main.CTWorksheet;
import org.apache.poi.ss.SpreadsheetVersion;

import org.apache.poi.ss.usermodel.FormulaError;
import org.apache.poi.ss.usermodel.PrintSetup;
import org.apache.poi.ss.formula.FormulaParser;
import org.apache.poi.ss.formula.FormulaRenderer;
import org.apache.poi.ss.formula.FormulaShifter;
import org.apache.poi.ss.formula.FormulaType;
import org.apache.poi.ss.formula.SharedFormula;
import org.apache.poi.ss.formula.ptg.Ptg;
import org.apache.poi.common.usermodel.HyperlinkType;
import org.apache.poi.ss.usermodel.DataValidation;
import org.apache.poi.ss.util.CellRangeAddress;
import org.apache.poi.xssf.streaming.SXSSFCell;
import org.apache.poi.xssf.streaming.SXSSFRow;
import org.apache.poi.xssf.streaming.SXSSFSheet;
import org.apache.poi.xssf.usermodel.XSSFCreationHelper;
import org.apache.poi.xssf.usermodel.XSSFHyperlink;
import org.apache.poi.xssf.usermodel.XSSFSheet;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.util.ArrayList;
import java.util.List;

/**
 * One source sheet inside one {@link StreamingTargetFile}: rows stream through the SXSSF sheet
 * while sheet-level artefacts are applied to the underlying XSSFSheet CT. The layout and the
 * feature translations mirror {@link ExcelUtil#copySplitSheet} exactly (compact packing,
 * {@link ExcelUtil#translateRowSpan} mapping, dxf re-registration, DV rebuild), so a streamed
 * sheet is a faithful stand-in for a DOM-copied one; differences are the documented ones only
 * (comments, drawings/charts/images, rich-text runs, pivot tables, tables are NOT carried over).
 */
final class StreamingSheetTarget {

    private static final Logger logger = LoggerFactory.getLogger(StreamingSheetTarget.class);

    /** Main spreadsheetml namespace, injected into standalone CF blocks before CT parsing. */
    private static final String MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

    final StreamingTargetFile file;
    final String sourceSheetName;
    final SXSSFSheet rowsSheet;
    final XSSFSheet ctSheet;
    final int headerEndRow;
    /** Whole-sheet copy (copy-all entries): every row keeps its source position, no packing. */
    final boolean wholeSheet;

    /** Source data row → packed output row; empty for whole-sheet copies. */
    final java.util.NavigableMap<Integer, Integer> rowMap = new java.util.TreeMap<>();
    private int nextDataRow;
    /** Highest row index seen via {@link #route}, any row (DOM's getLastRowNum equivalent). */
    int maxRowSeen = -1;

    StreamingSheetTarget(StreamingTargetFile file, String sourceSheetName, SXSSFSheet rowsSheet,
                         XSSFSheet ctSheet, int headerEndRow, boolean wholeSheet) {
        this.file = file;
        this.sourceSheetName = sourceSheetName;
        this.rowsSheet = rowsSheet;
        this.ctSheet = ctSheet;
        this.headerEndRow = headerEndRow;
        this.wholeSheet = wholeSheet;
        this.nextDataRow = headerEndRow + 1;
    }

    /**
     * Routes a finished source row onto its output row: the header region keeps its source
     * index, whole-sheet copies keep every position, data rows pack contiguously after the
     * header, rows without data are skipped ({@code -1}). Called once per source row in
     * ascending order, so target rows are created ascending — SXSSF's requirement.
     */
    int route(int sourceRow, boolean hasData) {
        if (sourceRow > maxRowSeen) {
            maxRowSeen = sourceRow;
        }
        if (wholeSheet) {
            return sourceRow;
        }
        if (sourceRow <= headerEndRow) {
            return sourceRow;
        }
        if (!hasData) {
            return -1;
        }
        int target = nextDataRow++;
        rowMap.put(sourceRow, target);
        return target;
    }

    /** Writes one buffered row onto {@code targetRow} (values, styles, height, hidden flag). */
    void writeRow(int targetRow, List<ParsedSheet.CellData> cells, double heightPoints,
                  boolean hidden, StreamingWriteEnv env, ParsedSheet parsed) {
        SXSSFRow row = rowsSheet.createRow(targetRow);
        // DOM copyRow always sets the row height: the ht attribute, else the source's default
        // (sheetFormatPr precedes the row data in every valid worksheet XML, so parsed has it).
        float h = Double.isNaN(heightPoints)
                ? (parsed.defaultRowHeight != null ? parsed.defaultRowHeight.floatValue() : 15f)
                : (float) heightPoints;
        row.setHeightInPoints(h);
        row.setZeroHeight(hidden);
        this.styles = file.stylesFor(env.reader.styles());
        for (ParsedSheet.CellData c : cells) {
            writeCell(c, row, env);
        }
    }

    private StreamingStyleCache styles;

    /** One cell: style by source style index (cached), typed value or resolved formula. */
    private void writeCell(ParsedSheet.CellData c, SXSSFRow row, StreamingWriteEnv env) {
        SXSSFCell dst = row.createCell(c.col);
        dst.setCellStyle(styles.targetStyleFor(c.styleIndex));
        if (c.hasFormula) {
            writeFormula(c, dst, row, env);
        } else {
            switch (c.type) {
                case STRING -> dst.setCellValue(c.text != null ? c.text : "");
                case NUMERIC -> dst.setCellValue(c.numeric);
                case BOOLEAN -> dst.setCellValue(c.bool);
                case ERROR -> dst.setCellErrorValue(errorCode(c.errorText));
                default -> dst.setBlank(); // blank-but-styled: style kept, no value
            }
        }
        // Hyperlinks ride at sheet level (applySheetFeatures); comments/drawings are NOT
        // carried over on the streaming path (documented divergence).
    }

    /**
     * Formulas stay formulas when every sheet they reference exists in the output workbook —
     * the same rule as the DOM path — otherwise the cached result becomes a literal. Shared
     * formulas are resolved to the slave cell's concrete text first (POI's own algorithm: parse
     * the master text with the slave row as base, re-anchor via
     * {@link SharedFormula#convertSharedFormulas}); relative row references then shift by the
     * cell's own row offset with {@link FormulaShifter}, exactly like {@code ExcelUtil.copyFormula}.
     */
    private void writeFormula(ParsedSheet.CellData c, SXSSFCell dst, SXSSFRow row, StreamingWriteEnv env) {
        String formula = resolveFormulaText(c, env);
        if (formula == null || !ExcelUtil.formulaResolvableIn(formula, file.underlying)) {
            writeCachedFormulaValue(c, dst);
            return;
        }
        String out = formula;
        int delta = row.getRowNum() - c.row;
        if (delta != 0 && env.shift.parseWb() != null) {
            FormulaShifter shifter = FormulaShifter.createForRowCopy(env.shift.srcSheetIndex(),
                    env.shift.srcSheetName(), c.row, c.row, delta, SpreadsheetVersion.EXCEL2007);
            String shifted = ExcelUtil.shiftFormula(formula, env.shift.parseWb(), env.shift.renderWb(),
                    env.shift.srcSheetIndex(), shifter);
            if (shifted != null) {
                out = shifted;
            }
        }
        dst.setCellFormula(out);
        file.wb.setForceFormulaRecalculation(true);
    }

    /** The concrete formula text of a cell (shared slaves resolved against their master). */
    private String resolveFormulaText(ParsedSheet.CellData c, StreamingWriteEnv env) {
        if (!c.hasFormula) {
            return null;
        }
        if (!c.sharedMaster && c.sharedIndex < 0) {
            return c.formula;
        }
        if (c.sharedMaster) {
            return c.formula; // master cells carry their own concrete text
        }
        ParsedSheet.CellData master = env.masters.get(c.sharedIndex);
        if (master == null || master.sharedFirstRow < 0 || master.formula == null) {
            logger.debug("shared formula si={} has no usable master; the cell falls back to its cached value",
                    c.sharedIndex);
            return null;
        }
        try {
            // POI's XSSFCell.convertSharedFormula algorithm verbatim: the master text parses
            // with the SLAVE's row as the relative base, then re-anchors by the master range
            // origin, giving the slave's own concrete formula text.
            Ptg[] ptgs = FormulaParser.parse(master.formula, env.shift.parseWb(), FormulaType.CELL,
                    env.shift.srcSheetIndex(), c.row);
            Ptg[] mapped = new SharedFormula(SpreadsheetVersion.EXCEL2007)
                    .convertSharedFormulas(ptgs, c.row - master.sharedFirstRow, c.col - master.sharedFirstCol);
            return FormulaRenderer.toFormulaString(env.shift.renderWb(), mapped);
        } catch (RuntimeException e) {
            logger.debug("could not resolve shared formula si={} for {}: {}", c.sharedIndex, c.row, e.toString());
            return null;
        }
    }

    /** The typed cached result of a formula, written as a literal value. */
    private void writeCachedFormulaValue(ParsedSheet.CellData c, SXSSFCell dst) {
        try {
            switch (c.cachedType) {
                case STRING -> dst.setCellValue(c.text != null ? c.text : "");
                case NUMERIC -> dst.setCellValue(c.numeric);
                case BOOLEAN -> dst.setCellValue(c.bool);
                case ERROR -> dst.setCellErrorValue(errorCode(c.errorText));
                default -> dst.setBlank();
            }
        } catch (RuntimeException e) {
            dst.setBlank();
        }
    }

    private byte errorCode(String errorText) {
        try {
            return FormulaError.forString(errorText != null ? errorText : "").getCode();
        } catch (RuntimeException e) {
            return FormulaError.VALUE.getCode();
        }
    }

    // ==================== sheet-level artefacts ====================

    /** Header end row for feature translation: whole-sheet copies anchor at their last row. */
    private int featureHeaderEndRow() {
        return wholeSheet ? Math.max(maxRowSeen, headerEndRow) : headerEndRow;
    }

    // ---- walk-to-finalize lifecycle ----

    private ParsedSheet tail;
    private StreamingWriteEnv env;
    private boolean finalized;

    /** The parsed sheet tail + the walk env, attached when the sheet's walk completes. */
    void attach(ParsedSheet parsed, StreamingWriteEnv walkEnv) {
        this.tail = parsed;
        this.env = walkEnv;
    }

    /**
     * Applies the sheet-level artefacts once, after every row of this sheet is in (the row
     * mapping must be complete before merges/CF/DV/autofilter can translate). Multi-entry
     * appends attach the same tail to the appended target — a single application still covers
     * it.
     */
    void finalizeSheet() {
        if (finalized || tail == null) {
            return;
        }
        finalized = true;
        applySheetFeatures(tail, env);
    }

    /**
     * Applies everything that lives outside the row data, translated onto this target's
     * compact layout the same way {@code ExcelUtil.copySplitSheet} translates it: default
     * sizes, column widths/hidden, freeze pane, zoom, print setup (+ margins/options
     * verbatim), merged regions, conditional formatting (CT copy + dxf remap), data
     * validations, autofilter and hyperlinks (external targets only).
     */
    void applySheetFeatures(ParsedSheet parsed, StreamingWriteEnv env) {
        applyLayout(parsed);
        applyViews(parsed);
        applyPrint(parsed);
        applyMerges(parsed);
        applyConditionalFormatting(parsed, env);
        applyValidations(parsed, env);
        applyAutoFilter(parsed);
        applyHyperlinks(parsed, env);
    }

    /** Column widths, hidden flags, default sizes (the DOM copySheetLayout equivalents). */
    private void applyLayout(ParsedSheet parsed) {
        rowsSheet.setDefaultRowHeightInPoints(
                parsed.defaultRowHeight != null ? parsed.defaultRowHeight.floatValue() : 15f);
        int defaultChars = parsed.defaultColWidth != null ? (int) (double) parsed.defaultColWidth : 8;
        rowsSheet.setDefaultColumnWidth(defaultChars);
        int maxCol = parsed.maxCol;
        for (int c = 0; c < maxCol; c++) {
            ParsedSheet.ColDef def = colDefFor(parsed, c);
            double widthChars = def != null && def.width >= 0 ? def.width : defaultChars;
            rowsSheet.setColumnWidth(c, (int) Math.round(widthChars * 256));
            rowsSheet.setColumnHidden(c, def != null && def.hidden);
        }
    }

    /** First col definition covering {@code column} (1-based ranges), or null. */
    private static ParsedSheet.ColDef colDefFor(ParsedSheet parsed, int column) {
        for (ParsedSheet.ColDef def : parsed.cols) {
            if (def.min <= column + 1 && column + 1 <= def.max) {
                return def;
            }
        }
        return null;
    }

    /** Freeze pane and view zoom (CT-level, same as the DOM copyXssfSheetSettings). */
    private void applyViews(ParsedSheet parsed) {
        if (parsed.paneSeen && parsed.paneState != null
                && ("frozen".equals(parsed.paneState) || "frozenSplit".equals(parsed.paneState))) {
            ctSheet.createFreezePane(parsed.paneXSplit, parsed.paneYSplit);
        }
        try {
            CTWorksheet ct = ctSheet.getCTWorksheet();
            org.openxmlformats.schemas.spreadsheetml.x2006.main.CTSheetViews views =
                    ct.isSetSheetViews() ? ct.getSheetViews() : ct.addNewSheetViews();
            CTSheetView view = views.sizeOfSheetViewArray() > 0
                    ? views.getSheetViewArray(0)
                    : views.addNewSheetView();
            view.setWorkbookViewId(0); // schema-required attribute
            if (parsed.zoomScale != null) {
                view.setZoomScale(parsed.zoomScale);
            }
            if (parsed.zoomScaleNormal != null) {
                view.setZoomScaleNormal(parsed.zoomScaleNormal);
            }
        } catch (RuntimeException e) {
            logger.debug("could not copy zoom settings onto the streaming output: {}", e.toString());
        }
    }

    /** Print setup (paper size, scale, orientation, fit-to-page) plus margins/options verbatim. */
    private void applyPrint(ParsedSheet parsed) {
        try {
            PrintSetup ps = ctSheet.getPrintSetup();
            if (ps != null) {
                if (parsed.paperSize != null) {
                    ps.setPaperSize(parsed.paperSize.shortValue());
                }
                if (parsed.pageScale != null) {
                    ps.setScale(parsed.pageScale.shortValue());
                }
                if (parsed.orientation != null) {
                    ps.setLandscape("landscape".equals(parsed.orientation));
                }
            }
            ctSheet.setFitToPage(parsed.fitToPage);
            CTWorksheet ct = ctSheet.getCTWorksheet();
            if (parsed.marginLeft != null || parsed.marginRight != null || parsed.marginTop != null
                    || parsed.marginBottom != null || parsed.marginHeader != null || parsed.marginFooter != null) {
                CTPageMargins margins = ct.isSetPageMargins() ? ct.getPageMargins() : ct.addNewPageMargins();
                if (parsed.marginLeft != null) margins.setLeft(parsed.marginLeft);
                if (parsed.marginRight != null) margins.setRight(parsed.marginRight);
                if (parsed.marginTop != null) margins.setTop(parsed.marginTop);
                if (parsed.marginBottom != null) margins.setBottom(parsed.marginBottom);
                if (parsed.marginHeader != null) margins.setHeader(parsed.marginHeader);
                if (parsed.marginFooter != null) margins.setFooter(parsed.marginFooter);
            }
            if (parsed.fitToWidth != null || parsed.fitToHeight != null) {
                CTPageSetup setup = ct.isSetPageSetup() ? ct.getPageSetup() : ct.addNewPageSetup();
                if (parsed.fitToWidth != null) {
                    setup.setFitToWidth(parsed.fitToWidth);
                }
                if (parsed.fitToHeight != null) {
                    setup.setFitToHeight(parsed.fitToHeight);
                }
            }
            if (parsed.printGridLines != null || parsed.printHeadings != null
                    || parsed.printHorizontalCentered != null || parsed.printVerticalCentered != null) {
                CTPrintOptions options = ct.isSetPrintOptions() ? ct.getPrintOptions() : ct.addNewPrintOptions();
                if (parsed.printGridLines != null) options.setGridLines(parsed.printGridLines);
                if (parsed.printHeadings != null) options.setHeadings(parsed.printHeadings);
                if (parsed.printHorizontalCentered != null) options.setHorizontalCentered(parsed.printHorizontalCentered);
                if (parsed.printVerticalCentered != null) options.setVerticalCentered(parsed.printVerticalCentered);
            }
        } catch (RuntimeException e) {
            logger.debug("could not copy print setup onto the streaming output: {}", e.toString());
        }
    }

    /** Merged regions, translated and clipped via the shared row-span mapping. */
    private void applyMerges(ParsedSheet parsed) {
        int headerEnd = featureHeaderEndRow();
        for (CellRangeAddress region : parsed.merges) {
            int[] t = ExcelUtil.translateRowSpan(region.getFirstRow(), region.getLastRow(), headerEnd, rowMap);
            if (t == null) {
                continue;
            }
            if (t[0] == t[1] && region.getFirstColumn() == region.getLastColumn()) {
                continue; // a single remaining cell cannot carry a merge
            }
            rowsSheet.addMergedRegion(new CellRangeAddress(t[0], t[1],
                    region.getFirstColumn(), region.getLastColumn()));
        }
    }

    /**
     * Conditional formatting: each captured block is parsed back into its CT bean and appended
     * verbatim (the same CT copy the DOM path performs), then its sqref ranges are translated,
     * its rule formulas shifted with the first surviving range's anchor, and its dxf styles
     * re-registered on the target styles table — all through the DOM path's own helpers.
     */
    private void applyConditionalFormatting(ParsedSheet parsed, StreamingWriteEnv env) {
        if (parsed.conditionalFormattingXml.isEmpty()) {
            return;
        }
        int headerEnd = featureHeaderEndRow();
        CTWorksheet ct = ctSheet.getCTWorksheet();
        org.apache.poi.xssf.model.StylesTable srcStyles = env.reader.styles();
        org.apache.poi.xssf.model.StylesTable dstStyles = file.underlying.getStylesSource();
        List<Integer> clippedAway = new ArrayList<>();
        for (String xml : parsed.conditionalFormattingXml) {
            CTConditionalFormatting ctcf;
            try {
                ctcf = CTConditionalFormatting.Factory.parse(withMainNamespace(xml));
            } catch (Exception e) {
                logger.debug("could not re-parse a conditional formatting block (skipped): {}", e.toString());
                continue;
            }
            ct.addNewConditionalFormatting().set(ctcf.copy());
            int index = ct.sizeOfConditionalFormattingArray() - 1;
            CTConditionalFormatting copied = ct.getConditionalFormattingArray(index);
            int[] translation = ExcelUtil.translateCfRanges(copied, headerEnd, rowMap);
            if (translation == null) {
                clippedAway.add(index);
                continue;
            }
            int delta = translation[0];
            if (delta != 0 && env.shift.parseWb() != null) {
                ExcelUtil.shiftCfRuleFormulas(copied, env.shift.parseWb(), env.shift.renderWb(),
                        env.shift.srcSheetIndex(), env.shift.srcSheetName(), translation[1], delta);
            }
            if (srcStyles != null) {
                ExcelUtil.remapCfDxfIds(copied, srcStyles, dstStyles);
            }
        }
        for (int i = clippedAway.size() - 1; i >= 0; i--) {
            ct.removeConditionalFormatting(clippedAway.get(i));
        }
    }

    /** Data validations rebuilt through the target helper via the DOM path's core method. */
    private void applyValidations(ParsedSheet parsed, StreamingWriteEnv env) {
        if (parsed.validations.isEmpty()) {
            return;
        }
        List<DataValidation> adapters = new ArrayList<>(parsed.validations.size());
        for (ParsedSheet.Validation v : parsed.validations) {
            adapters.add(new ParsedDataValidation(v));
        }
        ExcelUtil.copyDataValidations(adapters, ctSheet, null, featureHeaderEndRow(), rowMap, env.shift);
    }

    /** Autofilter range, translated onto the compact output rows (dropped when it clips away). */
    private void applyAutoFilter(ParsedSheet parsed) {
        if (parsed.autoFilterRef == null) {
            return;
        }
        try {
            CellRangeAddress range = CellRangeAddress.valueOf(parsed.autoFilterRef);
            int[] t = ExcelUtil.translateRowSpan(range.getFirstRow(), range.getLastRow(),
                    featureHeaderEndRow(), rowMap);
            if (t != null) {
                ctSheet.setAutoFilter(new CellRangeAddress(t[0], t[1],
                        range.getFirstColumn(), range.getLastColumn()));
            }
        } catch (RuntimeException e) {
            logger.debug("could not copy the autofilter onto the streaming output: {}", e.toString());
        }
    }

    /**
     * Hyperlinks: relationship-backed links are copied as EXTERNAL targets only (the target's
     * address is the resolved relationship URI); internal {@code location} links copy their
     * location. Comments, drawings and printer-settings relationships are not carried over.
     */
    private void applyHyperlinks(ParsedSheet parsed, StreamingWriteEnv env) {
        for (ParsedSheet.Hyperlink h : parsed.hyperlinks) {
            if (h.ref == null) {
                continue;
            }
            try {
                XSSFCreationHelper helper = file.underlying.getCreationHelper();
                XSSFHyperlink link;
                if (h.relId != null) {
                    String target = env.reader.externalTarget(env.sourceSheetPart, h.relId);
                    if (target == null) {
                        continue; // internal/missing relationship: nothing external to copy
                    }
                    link = helper.createHyperlink(HyperlinkType.URL);
                    link.setAddress(target);
                } else if (h.location != null) {
                    link = helper.createHyperlink(HyperlinkType.DOCUMENT);
                    link.setLocation(h.location);
                } else {
                    continue;
                }
                ctSheet.addHyperlink(link);
            } catch (RuntimeException e) {
                logger.debug("could not copy hyperlink {}: {}", h.ref, e.toString());
            }
        }
    }

    /** Injects the main namespace into a captured CF block so XMLBeans parses it standalone. */
    private static String withMainNamespace(String xml) {
        if (xml.contains("xmlns")) {
            return xml;
        }
        if (!xml.startsWith("<conditionalFormatting")) {
            throw new IllegalStateException("captured conditional formatting block has an unexpected root tag");
        }
        return xml.replaceFirst("<conditionalFormatting", "<conditionalFormatting xmlns=\"" + MAIN_NS + "\"");
    }
}
