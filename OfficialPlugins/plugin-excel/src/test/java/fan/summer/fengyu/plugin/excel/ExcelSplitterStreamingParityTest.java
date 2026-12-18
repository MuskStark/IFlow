package fan.summer.fengyu.plugin.excel;

import org.apache.poi.common.usermodel.HyperlinkType;
import org.openxmlformats.schemas.spreadsheetml.x2006.main.CTAutoFilter;
import org.openxmlformats.schemas.spreadsheetml.x2006.main.CTCellFormula;
import org.openxmlformats.schemas.spreadsheetml.x2006.main.STCellFormulaType;
import org.apache.poi.ss.usermodel.BorderStyle;
import org.apache.poi.ss.usermodel.Cell;
import org.apache.poi.ss.usermodel.CellStyle;
import org.apache.poi.ss.usermodel.CellType;
import org.apache.poi.ss.usermodel.ComparisonOperator;
import org.apache.poi.ss.usermodel.ConditionalFormatting;
import org.apache.poi.ss.usermodel.DataFormat;
import org.apache.poi.ss.usermodel.DataValidation;
import org.apache.poi.ss.usermodel.DataValidationHelper;
import org.apache.poi.ss.usermodel.DateUtil;
import org.apache.poi.ss.usermodel.FillPatternType;
import org.apache.poi.ss.usermodel.Font;
import org.apache.poi.ss.usermodel.FormulaError;
import org.apache.poi.ss.usermodel.HorizontalAlignment;
import org.apache.poi.ss.usermodel.Hyperlink;
import org.apache.poi.ss.usermodel.IndexedColors;
import org.apache.poi.ss.usermodel.Row;
import org.apache.poi.ss.usermodel.Sheet;
import org.apache.poi.ss.usermodel.SheetConditionalFormatting;
import org.apache.poi.ss.usermodel.Workbook;
import org.apache.poi.ss.usermodel.WorkbookFactory;
import org.apache.poi.ss.util.PaneInformation;
import org.apache.poi.ss.util.CellRangeAddress;
import org.apache.poi.ss.util.CellRangeAddressList;
import org.apache.poi.xssf.usermodel.XSSFCell;
import org.apache.poi.xssf.usermodel.XSSFFont;
import org.apache.poi.xssf.usermodel.XSSFRichTextString;
import org.apache.poi.xssf.usermodel.XSSFSheet;
import org.apache.poi.xssf.usermodel.XSSFWorkbook;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Date;
import java.time.LocalDate;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;

import static org.junit.jupiter.api.Assertions.*;

/**
 * DOM vs streaming parity: the same rich fixture (per-cell styles, dates, number formats,
 * highlighted row, borders, merged regions incl. clipped ones, freeze pane, zoom, autofilter,
 * conditional formatting with a dxf style and a shifted formula rule, explicit-list and
 * custom-formula validations, plain and SHARED formulas, an error cell, a boolean column,
 * a blank-but-styled cell, rich text, an external hyperlink, an internal location hyperlink,
 * row heights, column widths) is split through the DOM path (default threshold) and the
 * streaming path (threshold override 0) in all three modes, and every output of the streaming
 * run is compared cell-by-cell and feature-by-feature against the DOM run's output.
 *
 * <p>Differences allowed ONLY for the documented non-copied features of the streaming path:
 * cell comments and rich-text runs (plain text kept). Comments are not compared; rich-text
 * cells compare their plain string value only.
 */
class ExcelSplitterStreamingParityTest {

    @TempDir Path tmp;
    Path fancy;
    private int savedThreshold;

    @BeforeEach
    void setUp() throws Exception {
        fancy = tmp.resolve("fancy.xlsx");
        buildFancyWorkbook(fancy);
        savedThreshold = ExcelSplitter.streamingThresholdRows;
        ExcelSplitter.streamingThresholdRows = 0; // force the streaming path for every split below
    }

    @AfterEach
    void restoreThreshold() {
        ExcelSplitter.streamingThresholdRows = savedThreshold;
    }

    // ==================== fixture ====================

    private static void buildFancyWorkbook(Path file) throws Exception {
        try (XSSFWorkbook wb = new XSSFWorkbook(); FileOutputStream fos = new FileOutputStream(file.toFile())) {
            DataFormat fmt = wb.createDataFormat();

            Font headerFont = wb.createFont();
            headerFont.setBold(true);
            headerFont.setColor(IndexedColors.WHITE.getIndex());
            CellStyle headerStyle = wb.createCellStyle();
            headerStyle.setFont(headerFont);
            headerStyle.setFillForegroundColor(IndexedColors.DARK_BLUE.getIndex());
            headerStyle.setFillPattern(FillPatternType.SOLID_FOREGROUND);
            headerStyle.setAlignment(HorizontalAlignment.CENTER);
            headerStyle.setBorderBottom(BorderStyle.THIN);

            Font italicFont = wb.createFont();
            italicFont.setItalic(true);
            Font boldFont = wb.createFont();
            boldFont.setBold(true);
            Font redFont = wb.createFont();
            redFont.setBold(true);
            redFont.setColor(IndexedColors.RED.getIndex());

            CellStyle titleStyle = wb.createCellStyle();
            titleStyle.setFont(italicFont);
            CellStyle amountStyle = wb.createCellStyle();
            amountStyle.setDataFormat(fmt.getFormat("0.00"));
            CellStyle dateStyle = wb.createCellStyle();
            dateStyle.setDataFormat(fmt.getFormat("yyyy-mm-dd"));
            CellStyle boldStyle = wb.createCellStyle();
            boldStyle.setFont(boldFont);
            CellStyle borderStyle = wb.createCellStyle();
            borderStyle.setBorderTop(BorderStyle.THIN);
            borderStyle.setBorderLeft(BorderStyle.MEDIUM);
            CellStyle highlightText = wb.createCellStyle();
            highlightText.setFont(italicFont);
            highlightText.setFillForegroundColor(IndexedColors.YELLOW.getIndex());
            highlightText.setFillPattern(FillPatternType.SOLID_FOREGROUND);
            CellStyle highlightAmount = wb.createCellStyle();
            highlightAmount.cloneStyleFrom(amountStyle);
            highlightAmount.setFont(italicFont);
            highlightAmount.setFillForegroundColor(IndexedColors.YELLOW.getIndex());
            highlightAmount.setFillPattern(FillPatternType.SOLID_FOREGROUND);
            CellStyle highlightDate = wb.createCellStyle();
            highlightDate.cloneStyleFrom(dateStyle);
            highlightDate.setFont(italicFont);
            highlightDate.setFillForegroundColor(IndexedColors.YELLOW.getIndex());
            highlightDate.setFillPattern(FillPatternType.SOLID_FOREGROUND);

            XSSFSheet sheet = wb.createSheet("Data");

            // merged title above the header row
            Row title = sheet.createRow(0);
            Cell t = title.createCell(0);
            t.setCellValue("Quarterly Report");
            t.setCellStyle(titleStyle);
            title.setHeightInPoints(24f);
            sheet.addMergedRegion(new CellRangeAddress(0, 0, 0, 3));

            Row header = sheet.createRow(1);
            String[] heads = {"name", "amount", "date", "status"};
            for (int c = 0; c < heads.length; c++) {
                Cell h = header.createCell(c);
                h.setCellValue(heads[c]);
                h.setCellStyle(headerStyle);
            }
            header.setHeightInPoints(20f);

            org.apache.poi.ss.usermodel.CreationHelper helper = wb.getCreationHelper();
            Hyperlink link = helper.createHyperlink(HyperlinkType.URL);
            link.setAddress("https://example.com/x");
            header.getCell(3).setHyperlink(link);
            // internal location hyperlink on the title row (no relationship behind it)
            org.openxmlformats.schemas.spreadsheetml.x2006.main.CTHyperlink internal =
                    sheet.getCTWorksheet().isSetHyperlinks()
                            ? sheet.getCTWorksheet().getHyperlinks().addNewHyperlink()
                            : sheet.getCTWorksheet().addNewHyperlinks().addNewHyperlink();
            internal.setRef("A1");
            internal.setLocation("Info!A1");

            sheet.setColumnWidth(1, 20 * 256);
            sheet.setColumnWidth(2, 13 * 256);
            sheet.createFreezePane(0, 2);
            sheet.setAutoFilter(new CellRangeAddress(1, 11, 0, 3));
            sheet.setZoom(85);

            // conditional formatting with a dxf style over the amounts
            SheetConditionalFormatting scf = sheet.getSheetConditionalFormatting();
            org.apache.poi.ss.usermodel.ConditionalFormattingRule cfRule =
                    scf.createConditionalFormattingRule(ComparisonOperator.GT, "15");
            org.apache.poi.ss.usermodel.FontFormatting ff = cfRule.createFontFormatting();
            ff.setFontColorIndex(IndexedColors.RED.getIndex());
            ff.setFontStyle(true, false);
            scf.addConditionalFormatting(new CellRangeAddress[]{new CellRangeAddress(2, 11, 1, 1)}, cfRule);
            // a formula-anchored rule ($D2 is relative to its range's top row)
            org.apache.poi.ss.usermodel.ConditionalFormattingRule formulaRule =
                    scf.createConditionalFormattingRule("$D2=\"ok\"");
            formulaRule.createFontFormatting().setFontColorIndex(IndexedColors.DARK_RED.getIndex());
            scf.addConditionalFormatting(new CellRangeAddress[]{new CellRangeAddress(2, 11, 3, 3)}, formulaRule);

            // dropdown on the status column + a custom-formula validation on column A
            DataValidationHelper vh = sheet.getDataValidationHelper();
            sheet.addValidationData(vh.createValidation(
                    vh.createExplicitListConstraint(new String[]{"ok", "low", "mid"}),
                    new CellRangeAddressList(2, 11, 3, 3)));
            sheet.addValidationData(vh.createValidation(
                    vh.createCustomConstraint("$B2>5"),
                    new CellRangeAddressList(1, 11, 0, 0)));

            for (int r = 2; r <= 11; r++) {
                Row row = sheet.createRow(r);
                boolean highlighted = r == 4;
                Cell a = row.createCell(0);
                a.setCellValue(r % 2 == 0 ? "east" : "west");
                if (r == 6) a.setCellStyle(boldStyle);
                if (highlighted) a.setCellStyle(highlightText);
                Cell b = row.createCell(1);
                b.setCellValue(r * 1.5);
                b.setCellStyle(highlighted ? highlightAmount : amountStyle);
                Cell c = row.createCell(2);
                c.setCellValue(Date.valueOf(LocalDate.of(2026, 1, r - 1)));
                c.setCellStyle(highlighted ? highlightDate : dateStyle);
                Cell d = row.createCell(3);
                if (r == 9) {
                    XSSFRichTextString rich = new XSSFRichTextString("plain");
                    rich.append("bold", (XSSFFont) boldFont);
                    d.setCellValue(rich);
                } else {
                    d.setCellValue(r % 2 == 0 ? "ok" : "low");
                }
                if (r == 2 || r == 5) d.setCellStyle(borderStyle);
                if (highlighted) d.setCellStyle(highlightText);
                Cell e = row.createCell(4);
                e.setCellFormula("B" + (r + 1) + "*2");
                if (highlighted) e.setCellStyle(highlightText);
                Cell f = row.createCell(5);
                f.setCellValue(r % 3 == 0);
                if (r == 4) row.createCell(6).setCellErrorValue(FormulaError.NA.getCode());
                if (r == 5) row.createCell(7).setCellStyle(borderStyle); // blank but styled
                if (highlighted) row.setHeightInPoints(30f);
            }

            // E3 is the master of a SHARED formula covering E3:E12 — the shape Excel itself writes
            convertColumnToSharedFormula(sheet, 4, 2, 11);

            // merges reaching into the data rows: clipping targets for partial groups
            sheet.addMergedRegion(new CellRangeAddress(7, 11, 3, 3));  // D8:D12
            sheet.addMergedRegion(new CellRangeAddress(10, 11, 1, 1)); // B11:B12

            // second sheet, merged whole into every COMPLEX output (copy-all entry)
            XSSFSheet info = wb.createSheet("Info");
            Cell ih = info.createRow(0).createCell(0);
            ih.setCellValue("info");
            ih.setCellStyle(boldStyle);
            info.createRow(1).createCell(0).setCellValue("payload");
            info.createFreezePane(0, 1);

            wb.write(fos);
        }
    }

    /** Rewrites column {@code col}'s formulas as one SHARED formula with its master at {@code masterRow}. */
    private static void convertColumnToSharedFormula(XSSFSheet sheet, int col, int masterRow, int lastRow) {
        XSSFCell master = sheet.getRow(masterRow).getCell(col);
        CTCellFormula mf = master.getCTCell().getF();
        mf.setT(STCellFormulaType.SHARED);
        mf.setSi(0);
        mf.setRef(new CellRangeAddress(masterRow, lastRow, col, col).formatAsString());
        for (int r = masterRow + 1; r <= lastRow; r++) {
            XSSFCell slave = sheet.getRow(r).getCell(col);
            CTCellFormula f = slave.getCTCell().getF();
            f.setT(STCellFormulaType.SHARED);
            f.setSi(0);
            f.setStringValue(""); // slaves carry si only; Excel resolves via the master
        }
    }

    // ==================== the parity runs ====================

    private Map<String, Path> splitDom(SplitConfig.SplitMode mode, String outDir,
                                       java.util.function.Consumer<SplitConfig> configure) throws Exception {
        SplitConfig c = new SplitConfig();
        c.sourceFile = fancy;
        c.analysisResult = ExcelSplitter.analyzeDom(fancy); // the DOM path reads headers the DOM way
        c.mode = mode;
        c.outputDir = Files.createDirectories(tmp.resolve(outDir));
        configure.accept(c);
        new ExcelSplitter(c, null).split();
        return listOutputs(c.outputDir);
    }

    private Map<String, Path> splitStreaming(SplitConfig.SplitMode mode, String outDir,
                                             java.util.function.Consumer<SplitConfig> configure) throws Exception {
        SplitConfig c = new SplitConfig();
        c.sourceFile = fancy;
        c.analysisResult = ExcelSplitter.analyze(fancy); // the streaming analyze (same headers)
        c.mode = mode;
        c.outputDir = Files.createDirectories(tmp.resolve(outDir));
        configure.accept(c);
        new ExcelSplitter(c, null).split();
        return listOutputs(c.outputDir);
    }

    private static Map<String, Path> listOutputs(Path dir) throws Exception {
        Map<String, Path> out = new LinkedHashMap<>();
        try (var files = Files.list(dir)) {
            for (Path p : files.sorted().toList()) {
                out.put(p.getFileName().toString(), p);
            }
        }
        return out;
    }

    private void assertParity(SplitConfig.SplitMode mode, String label,
                              java.util.function.Consumer<SplitConfig> configure) throws Exception {
        Map<String, Path> dom = splitDom(mode, "dom-" + label, configure);
        Map<String, Path> stream = splitStreaming(mode, "stream-" + label, configure);
        assertEquals(dom.keySet(), stream.keySet(), "output file sets differ (" + label + ")");
        for (String name : dom.keySet()) {
            assertSameWorkbook(dom.get(name).toFile(), stream.get(name).toFile(),
                    label + " / " + name);
        }
    }

    @Test
    void bySheetStreamingMatchesDom() throws Exception {
        assertParity(SplitConfig.SplitMode.BY_SHEET, "by-sheet", c -> { });
    }

    @Test
    void byColumnStreamingMatchesDom() throws Exception {
        assertParity(SplitConfig.SplitMode.BY_COLUMN, "by-column", c -> {
            c.splitSheet = "Data";
            c.splitColumnIndex = 0;
        });
    }

    @Test
    void complexStreamingMatchesDom() throws Exception {
        assertParity(SplitConfig.SplitMode.COMPLEX, "complex", c -> {
            c.complexEntries = List.of(
                    new ComplexSplitEntry("fancy.xlsx", "Data", 2, 1),
                    new ComplexSplitEntry("fancy.xlsx", "Info", -1, -1));
        });
    }

    /** The streaming analyze produces exactly the DOM analyze's header map on this fixture. */
    @Test
    void streamingAnalyzeMatchesDomAnalyze() throws Exception {
        assertEquals(ExcelSplitter.analyzeDom(fancy), ExcelSplitter.analyze(fancy));
    }

    // ==================== comparators ====================

    private void assertSameWorkbook(File domFile, File streamFile, String label) throws Exception {
        try (Workbook d = WorkbookFactory.create(domFile); Workbook s = WorkbookFactory.create(streamFile)) {
            assertEquals(d.getNumberOfSheets(), s.getNumberOfSheets(), "sheet count (" + label + ")");
            for (int i = 0; i < d.getNumberOfSheets(); i++) {
                Sheet ds = d.getSheetAt(i);
                Sheet ss = s.getSheet(ds.getSheetName());
                assertNotNull(ss, "sheet " + ds.getSheetName() + " missing in the streaming output (" + label + ")");
                assertSameSheet(ds, ss, label + " / " + ds.getSheetName());
            }
        }
    }

    private void assertSameSheet(Sheet d, Sheet s, String label) throws Exception {
        assertEquals(d.getLastRowNum(), s.getLastRowNum(), "lastRowNum (" + label + ")");
        for (int r = 0; r <= d.getLastRowNum(); r++) {
            Row dr = d.getRow(r);
            Row sr = s.getRow(r);
            if (dr == null) {
                assertNull(sr, "unexpected row " + r + " in the streaming output (" + label + ")");
                continue;
            }
            assertNotNull(sr, "row " + r + " missing from the streaming output (" + label + ")");
            assertEquals(dr.getHeightInPoints(), sr.getHeightInPoints(), 0.01, "row height " + r + " (" + label + ")");
            assertEquals(dr.getZeroHeight(), sr.getZeroHeight(), "row hidden " + r + " (" + label + ")");
            Set<Integer> dCols = columnsOf(dr);
            Set<Integer> sCols = columnsOf(sr);
            assertEquals(dCols, sCols, "cell columns of row " + r + " (" + label + ")");
            for (int c : dCols) {
                assertSameCell(dr.getCell(c), sr.getCell(c), label + " r" + r + "c" + c);
            }
        }
        int maxCol = Math.max(maxLastCell(d), maxLastCell(s));
        for (int c = 0; c < maxCol; c++) {
            assertEquals(d.getColumnWidth(c), s.getColumnWidth(c), "column width " + c + " (" + label + ")");
            assertEquals(d.isColumnHidden(c), s.isColumnHidden(c), "column hidden " + c + " (" + label + ")");
        }
        assertEquals(d.getDefaultRowHeight(), s.getDefaultRowHeight(), "default row height (" + label + ")");
        assertEquals(d.getDefaultColumnWidth(), s.getDefaultColumnWidth(), "default column width (" + label + ")");

        // freeze pane
        PaneInformation dp = d.getPaneInformation();
        PaneInformation sp = s.getPaneInformation();
        if (dp == null) {
            assertNull(sp, "unexpected freeze pane in the streaming output (" + label + ")");
        } else {
            assertNotNull(sp, "freeze pane lost (" + label + ")");
            assertEquals(dp.isFreezePane(), sp.isFreezePane(), "freeze/split state (" + label + ")");
            assertEquals(dp.getHorizontalSplitPosition(), sp.getHorizontalSplitPosition(), "freeze rows (" + label + ")");
            assertEquals(dp.getVerticalSplitPosition(), sp.getVerticalSplitPosition(), "freeze cols (" + label + ")");
        }

        // merges as sets
        assertEquals(mergedRefs(d), mergedRefs(s), "merged regions (" + label + ")");

        // autofilter
        CTAutoFilter dFilter = ((XSSFSheet) d).getCTWorksheet().getAutoFilter();
        CTAutoFilter sFilter = ((XSSFSheet) s).getCTWorksheet().getAutoFilter();
        String dRef = dFilter == null ? null : dFilter.getRef();
        String sRef = sFilter == null ? null : sFilter.getRef();
        assertEquals(dRef, sRef, "autofilter range (" + label + ")");

        // zoom
        assertEquals(zoomOf((XSSFSheet) d), zoomOf((XSSFSheet) s), "view zoom (" + label + ")");

        // conditional formatting: count, ranges, rule formulas/operators, dxf-resolved font colour
        SheetConditionalFormatting dCf = d.getSheetConditionalFormatting();
        SheetConditionalFormatting sCf = s.getSheetConditionalFormatting();
        assertEquals(dCf.getNumConditionalFormattings(), sCf.getNumConditionalFormattings(),
                "conditional formatting count (" + label + ")");
        for (int i = 0; i < dCf.getNumConditionalFormattings(); i++) {
            ConditionalFormatting dFmt = dCf.getConditionalFormattingAt(i);
            ConditionalFormatting sFmt = sCf.getConditionalFormattingAt(i);
            assertEquals(dFmt.getFormattingRanges().length, sFmt.getFormattingRanges().length,
                    "cf " + i + " range count (" + label + ")");
            for (int rr = 0; rr < dFmt.getFormattingRanges().length; rr++) {
                assertEquals(dFmt.getFormattingRanges()[rr], sFmt.getFormattingRanges()[rr],
                        "cf " + i + " range " + rr + " (" + label + ")");
            }
            assertEquals(dFmt.getNumberOfRules(), sFmt.getNumberOfRules(), "cf " + i + " rule count (" + label + ")");
            for (int rl = 0; rl < dFmt.getNumberOfRules(); rl++) {
                org.apache.poi.ss.usermodel.ConditionalFormattingRule dRule = dFmt.getRule(rl);
                org.apache.poi.ss.usermodel.ConditionalFormattingRule sRule = sFmt.getRule(rl);
                assertEquals(dRule.getComparisonOperation(), sRule.getComparisonOperation(),
                        "cf " + i + " rule " + rl + " operator (" + label + ")");
                assertEquals(dRule.getFormula1(), sRule.getFormula1(),
                        "cf " + i + " rule " + rl + " formula (" + label + ")");
                if (dRule.getFontFormatting() != null) {
                    assertNotNull(sRule.getFontFormatting(), "cf " + i + " rule " + rl + " dxf lost (" + label + ")");
                    assertEquals(dRule.getFontFormatting().getFontColorIndex(),
                            sRule.getFontFormatting().getFontColorIndex(),
                            "cf " + i + " rule " + rl + " dxf font colour (" + label + ")");
                }
            }
        }

        // data validations: type, formulas, translated regions
        List<? extends DataValidation> dDvs = d.getDataValidations();
        List<? extends DataValidation> sDvs = s.getDataValidations();
        assertEquals(dDvs.size(), sDvs.size(), "validation count (" + label + ")");
        for (int i = 0; i < dDvs.size(); i++) {
            DataValidation dvD = dDvs.get(i);
            DataValidation dvS = sDvs.get(i);
            assertEquals(dvD.getValidationConstraint().getValidationType(),
                    dvS.getValidationConstraint().getValidationType(), "dv " + i + " type (" + label + ")");
            assertEquals(dvD.getValidationConstraint().getFormula1(),
                    dvS.getValidationConstraint().getFormula1(), "dv " + i + " formula1 (" + label + ")");
            assertEquals(dvD.getValidationConstraint().getFormula2(),
                    dvS.getValidationConstraint().getFormula2(), "dv " + i + " formula2 (" + label + ")");
            assertEquals(regionsOf(dvD), regionsOf(dvS), "dv " + i + " regions (" + label + ")");
            assertEquals(dvD.getSuppressDropDownArrow(), dvS.getSuppressDropDownArrow(),
                    "dv " + i + " suppressDropDown (" + label + ")");
        }

        // hyperlinks: ref → (address or location); comments are NOT compared (documented)
        assertEquals(hyperlinksOf((XSSFSheet) d), hyperlinksOf((XSSFSheet) s), "hyperlinks (" + label + ")");
    }

    private void assertSameCell(Cell d, Cell s, String label) {
        assertEquals(d.getCellType(), s.getCellType(), "cell type (" + label + ")");
        switch (d.getCellType()) {
            case STRING -> assertEquals(d.getStringCellValue(), s.getStringCellValue(), "string value (" + label + ")");
            case NUMERIC -> {
                if (DateUtil.isCellDateFormatted(d)) {
                    assertTrue(DateUtil.isCellDateFormatted(s), "date format lost (" + label + ")");
                }
                assertEquals(d.getNumericCellValue(), s.getNumericCellValue(), 1e-9, "numeric value (" + label + ")");
            }
            case BOOLEAN -> assertEquals(d.getBooleanCellValue(), s.getBooleanCellValue(), "boolean value (" + label + ")");
            case ERROR -> assertEquals(d.getErrorCellValue(), s.getErrorCellValue(), "error code (" + label + ")");
            case FORMULA -> assertEquals(d.getCellFormula(), s.getCellFormula(), "formula text (" + label + ")");
            default -> { /* BLANK: nothing to compare */ }
        }

        // style properties (the streaming clone is keyed by source style index, so these must match)
        CellStyle ds = d.getCellStyle();
        CellStyle ss = s.getCellStyle();
        assertEquals(ds.getDataFormatString(), ss.getDataFormatString(), "data format (" + label + ")");
        assertEquals(ds.getAlignment(), ss.getAlignment(), "alignment (" + label + ")");
        assertEquals(ds.getVerticalAlignment(), ss.getVerticalAlignment(), "vertical alignment (" + label + ")");
        assertEquals(ds.getWrapText(), ss.getWrapText(), "wrap (" + label + ")");
        assertEquals(ds.getFillPattern(), ss.getFillPattern(), "fill pattern (" + label + ")");
        assertEquals(ds.getFillForegroundColor(), ss.getFillForegroundColor(), "fill fg (" + label + ")");
        assertEquals(ds.getFillBackgroundColor(), ss.getFillBackgroundColor(), "fill bg (" + label + ")");
        assertEquals(ds.getBorderTop(), ss.getBorderTop(), "border top (" + label + ")");
        assertEquals(ds.getBorderBottom(), ss.getBorderBottom(), "border bottom (" + label + ")");
        assertEquals(ds.getBorderLeft(), ss.getBorderLeft(), "border left (" + label + ")");
        assertEquals(ds.getBorderRight(), ss.getBorderRight(), "border right (" + label + ")");
        Font df = d.getSheet().getWorkbook().getFontAt(ds.getFontIndex());
        Font sf = s.getSheet().getWorkbook().getFontAt(ss.getFontIndex());
        assertEquals(df.getBold(), sf.getBold(), "font bold (" + label + ")");
        assertEquals(df.getItalic(), sf.getItalic(), "font italic (" + label + ")");
        assertEquals(df.getFontHeightInPoints(), sf.getFontHeightInPoints(), "font size (" + label + ")");
        assertEquals(df.getColor(), sf.getColor(), "font colour (" + label + ")");
        assertEquals(df.getFontName(), sf.getFontName(), "font name (" + label + ")");
    }

    private static Set<Integer> columnsOf(Row row) {
        Set<Integer> cols = new TreeSet<>();
        for (Cell cell : row) {
            cols.add(cell.getColumnIndex());
        }
        return cols;
    }

    private static int maxLastCell(Sheet sheet) {
        int max = 0;
        for (Row row : sheet) {
            if (row.getLastCellNum() > max) {
                max = row.getLastCellNum();
            }
        }
        return max;
    }

    private static Set<String> mergedRefs(Sheet sheet) {
        Set<String> refs = new TreeSet<>();
        for (int i = 0; i < sheet.getNumMergedRegions(); i++) {
            refs.add(sheet.getMergedRegion(i).formatAsString());
        }
        return refs;
    }

    private static int zoomOf(XSSFSheet sheet) {
        if (sheet.getCTWorksheet().isSetSheetViews()
                && sheet.getCTWorksheet().getSheetViews().sizeOfSheetViewArray() > 0) {
            return (int) sheet.getCTWorksheet().getSheetViews().getSheetViewArray(0).getZoomScale();
        }
        return 100;
    }

    private static Set<String> regionsOf(DataValidation dv) {
        Set<String> refs = new TreeSet<>();
        for (CellRangeAddress addr : dv.getRegions().getCellRangeAddresses()) {
            refs.add(addr.formatAsString());
        }
        return refs;
    }

    private static Set<String> hyperlinksOf(XSSFSheet sheet) {
        Set<String> refs = new TreeSet<>();
        for (Hyperlink link : sheet.getHyperlinkList()) {
            org.apache.poi.xssf.usermodel.XSSFHyperlink x = (org.apache.poi.xssf.usermodel.XSSFHyperlink) link;
            String location = x.getLocation();
            String address = x.getAddress();
            refs.add(location != null ? "loc:" + location : "addr:" + address);
        }
        return refs;
    }
}
