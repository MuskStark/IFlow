package fan.summer.fengyu.plugin.excel;

import org.apache.poi.common.usermodel.HyperlinkType;
import org.apache.poi.ss.usermodel.Cell;
import org.apache.poi.ss.usermodel.CellStyle;
import org.apache.poi.ss.usermodel.CellType;
import org.apache.poi.ss.usermodel.Comment;
import org.apache.poi.ss.usermodel.ConditionalFormatting;
import org.apache.poi.ss.usermodel.ConditionalFormattingRule;
import org.apache.poi.ss.usermodel.ComparisonOperator;
import org.apache.poi.ss.usermodel.ClientAnchor;
import org.apache.poi.ss.usermodel.CreationHelper;
import org.apache.poi.ss.usermodel.DataFormat;
import org.apache.poi.ss.usermodel.DataValidation;
import org.apache.poi.ss.usermodel.DataValidationConstraint;
import org.apache.poi.ss.usermodel.DataValidationHelper;
import org.apache.poi.ss.usermodel.DateUtil;
import org.apache.poi.ss.usermodel.Drawing;
import org.apache.poi.ss.usermodel.FillPatternType;
import org.apache.poi.ss.usermodel.Font;
import org.apache.poi.ss.usermodel.FontFormatting;
import org.apache.poi.ss.usermodel.FormulaError;
import org.apache.poi.ss.usermodel.Hyperlink;
import org.apache.poi.ss.usermodel.HorizontalAlignment;
import org.apache.poi.ss.usermodel.BorderStyle;
import org.apache.poi.ss.usermodel.IndexedColors;
import org.apache.poi.ss.usermodel.PatternFormatting;
import org.apache.poi.ss.usermodel.RichTextString;
import org.apache.poi.ss.usermodel.Row;
import org.apache.poi.ss.usermodel.Sheet;
import org.apache.poi.ss.usermodel.SheetConditionalFormatting;
import org.apache.poi.ss.usermodel.Workbook;
import org.apache.poi.ss.usermodel.WorkbookFactory;
import org.apache.poi.ss.util.CellRangeAddress;
import org.apache.poi.ss.util.CellRangeAddressList;
import org.apache.poi.ss.util.PaneInformation;
import org.apache.poi.xssf.usermodel.XSSFRichTextString;
import org.apache.poi.xssf.usermodel.XSSFSheet;
import org.apache.poi.xssf.usermodel.XSSFSheetConditionalFormatting;
import org.apache.poi.xssf.usermodel.XSSFWorkbook;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.FileOutputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Date;
import java.time.LocalDate;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.*;

/**
 * Format preservation across all three split modes. The fixture deliberately varies formatting
 * PER CELL (highlighted row, one bold cell, borders on some cells only, per-column number/date
 * formats, rich text, blank-but-styled cell) and carries header-region artefacts (merged title,
 * freeze pane, autofilter, zoom, two conditional formattings — one with a dxf style and one
 * formula-anchored rule — header comment and hyperlink, dropdown validation) plus merges that
 * extend into the data rows so clipping can be observed.
 *
 * <p>Outputs use the compact layout the previous Fesod writer produced: the header region stays
 * in place and the selected rows follow contiguously, so {@code at} — the source→output row
 * map — is what every anchor assertion goes through. The dedicated non-contiguous test pins
 * the packing itself plus the shifting of formulas, merges, conditional formatting, dropdown
 * ranges, autofilter and comment anchors.
 */
class ExcelSplitterFormatTest {

    /** Source→output row map of the "east" outputs (even data rows packed at 1..5). */
    private static final Map<Integer, Integer> EAST_COL_AT = Map.of(2, 1, 4, 2, 6, 3, 8, 4, 10, 5);
    /** Source→output row map of the "west" outputs (odd data rows packed at 1..5). */
    private static final Map<Integer, Integer> WEST_COL_AT = Map.of(3, 1, 5, 2, 7, 3, 9, 4, 11, 5);
    /** Source→output row map of the COMPLEX outputs (header region 0..1 in place). */
    private static final Map<Integer, Integer> EAST_COMPLEX_AT =
            Map.of(0, 0, 1, 1, 2, 2, 4, 3, 6, 4, 8, 5, 10, 6);
    private static final Map<Integer, Integer> WEST_COMPLEX_AT =
            Map.of(0, 0, 1, 1, 3, 2, 5, 3, 7, 4, 9, 5, 11, 6);

    /** Identity map: the fixture has no row gaps, so BY_SHEET keeps every source position. */
    private static Map<Integer, Integer> sheetIdentityAt() {
        Map<Integer, Integer> at = new java.util.LinkedHashMap<>();
        for (int r = 0; r <= 11; r++) {
            at.put(r, r);
        }
        return at;
    }

    @TempDir Path tmp;
    Path fancy;

    @BeforeEach
    void setUp() throws Exception {
        fancy = tmp.resolve("fancy.xlsx");
        buildFancyWorkbook(fancy);
    }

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
            // highlighted-row variants: italic + yellow fill layered ON TOP of the column's
            // own number/date format — the per-cell case the old template-row writer broke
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

            CreationHelper helper = wb.getCreationHelper();
            ClientAnchor anchor = helper.createClientAnchor();
            anchor.setCol1(0);
            anchor.setRow1(1);
            anchor.setCol2(1);
            anchor.setRow2(3);
            Comment comment = sheet.createDrawingPatriarch().createCellComment(anchor);
            comment.setAuthor("tester");
            comment.setString(helper.createRichTextString("names column"));
            header.getCell(0).setCellComment(comment);
            Hyperlink link = helper.createHyperlink(HyperlinkType.URL);
            link.setAddress("https://example.com/x");
            header.getCell(3).setHyperlink(link);

            sheet.setColumnWidth(1, 20 * 256);
            sheet.setColumnWidth(2, 13 * 256);
            sheet.createFreezePane(0, 2);
            sheet.setAutoFilter(new CellRangeAddress(1, 11, 0, 3));
            sheet.setZoom(85);

            // conditional formatting with a dxf style (bold red font on grey) over the amounts
            XSSFSheetConditionalFormatting scf = sheet.getSheetConditionalFormatting();
            ConditionalFormattingRule cfRule = scf.createConditionalFormattingRule(ComparisonOperator.GT, "15");
            cfRule.createFontFormatting().setFontColorIndex(IndexedColors.RED.getIndex());
            PatternFormatting pf = cfRule.createPatternFormatting();
            pf.setFillForegroundColor(IndexedColors.GREY_25_PERCENT.getIndex());
            pf.setFillPattern(PatternFormatting.SOLID_FOREGROUND);
            scf.addConditionalFormatting(new CellRangeAddress[]{new CellRangeAddress(2, 11, 1, 1)}, cfRule);
            // a formula-anchored rule ($D2 is relative to its range's top row) so the shift of
            // the rule formula when the range moves can be observed
            ConditionalFormattingRule formulaRule = scf.createConditionalFormattingRule("$D2=\"ok\"");
            formulaRule.createFontFormatting().setFontColorIndex(IndexedColors.DARK_RED.getIndex());
            scf.addConditionalFormatting(new CellRangeAddress[]{new CellRangeAddress(2, 11, 3, 3)}, formulaRule);

            // dropdown on the status column
            DataValidationHelper vh = sheet.getDataValidationHelper();
            sheet.addValidationData(vh.createValidation(
                    vh.createExplicitListConstraint(new String[]{"ok", "low", "mid"}),
                    new CellRangeAddressList(2, 11, 3, 3)));

            for (int r = 2; r <= 11; r++) {
                Row row = sheet.createRow(r);
                boolean highlighted = r == 4;
                Cell a = row.createCell(0);
                a.setCellValue(r % 2 == 0 ? "east" : "west");
                if (r == 6) a.setCellStyle(boldStyle); // one individually bold cell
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
                    rich.append("bold", (org.apache.poi.xssf.usermodel.XSSFFont) boldFont);
                    d.setCellValue(rich);
                } else {
                    d.setCellValue(r % 2 == 0 ? "ok" : "low");
                }
                if (r == 2 || r == 5) d.setCellStyle(borderStyle); // borders on some cells only
                if (highlighted) d.setCellStyle(highlightText);
                Cell e = row.createCell(4);
                e.setCellFormula("B" + (r + 1) + "*2"); // formulas stay formulas
                Cell f = row.createCell(5);
                f.setCellValue(r % 3 == 0);
                if (r == 4) row.createCell(6).setCellErrorValue(FormulaError.NA.getCode());
                if (r == 5) row.createCell(7).setCellStyle(borderStyle); // blank but styled
                if (highlighted) row.setHeightInPoints(30f);
            }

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

    private SplitConfig baseConfig(SplitConfig.SplitMode mode, Path outDir) throws Exception {
        SplitConfig c = new SplitConfig();
        c.sourceFile = fancy;
        c.analysisResult = ExcelSplitter.analyze(fancy);
        c.mode = mode;
        c.outputDir = Files.createDirectories(outDir);
        return c;
    }

    private static boolean hasMergedRegion(Sheet sheet, String ref) {
        for (int i = 0; i < sheet.getNumMergedRegions(); i++) {
            if (sheet.getMergedRegion(i).formatAsString().equals(ref)) {
                return true;
            }
        }
        return false;
    }

    // ==================== shared formatting assertions ====================

    /**
     * Asserts the fixture's formatting on a split output sheet. {@code at} maps every copied
     * source row to its (compact) output row, so per-cell anchors are read through it; the
     * expected ranges are the source ranges translated onto that layout. {@code expectedCfRows}
     * is the translated row span of the two conditional formattings, or null when both clip
     * away; {@code expectedCfFormula} is the formula-anchored rule's text after its shift.
     */
    private static void assertFormattingPreserved(Sheet out, Map<Integer, Integer> at,
                                                  CellRangeAddress expectedAutoFilter,
                                                  CellRangeAddress expectedCfRange,
                                                  String expectedCfFormula,
                                                  CellRangeAddress expectedDvRegion) {
        Workbook wb = out.getWorkbook();

        // header line (source row 1): part of the header region for BY_SHEET/COMPLEX and of the
        // "name" group for BY_COLUMN — absent from the east/west groups of BY_COLUMN
        Integer headerAt = at.get(1);
        if (headerAt != null) {
            Row headerLine = out.getRow(headerAt);
            // header row: bold white-on-dark-blue, centered, bottom border
            Cell h = headerLine.getCell(0);
            assertEquals("name", h.getStringCellValue());
            Font hf = wb.getFontAt(h.getCellStyle().getFontIndex());
            assertTrue(hf.getBold(), "header font not bold");
            assertEquals(IndexedColors.WHITE.getIndex(), hf.getColor(), "header font not white");
            assertEquals(IndexedColors.DARK_BLUE.getIndex(), h.getCellStyle().getFillForegroundColor());
            assertEquals(FillPatternType.SOLID_FOREGROUND, h.getCellStyle().getFillPattern());
            assertEquals(HorizontalAlignment.CENTER, h.getCellStyle().getAlignment());
            assertEquals(BorderStyle.THIN, h.getCellStyle().getBorderBottom());

            // header comment and hyperlink
            Comment cmt = h.getCellComment();
            assertNotNull(cmt, "header comment lost");
            assertEquals("tester", cmt.getAuthor());
            assertTrue(cmt.getString().getString().contains("names column"));
            Hyperlink hl = ((XSSFSheet) out).getHyperlink(headerAt, 3);
            assertNotNull(hl, "header hyperlink lost");
            assertEquals("https://example.com/x", hl.getAddress());
            assertEquals(20f, headerLine.getHeightInPoints(), 0.01);
        }

        // merged title row above the header (present in every output, never moves)
        Cell title = out.getRow(0).getCell(0);
        assertEquals("Quarterly Report", title.getStringCellValue());
        assertTrue(wb.getFontAt(title.getCellStyle().getFontIndex()).getItalic(), "title font not italic");
        assertTrue(hasMergedRegion(out, "A1:D1"), "title merged region lost");

        // row heights and column widths
        assertEquals(24f, out.getRow(0).getHeightInPoints(), 0.01);
        assertEquals(20 * 256, out.getColumnWidth(1));
        assertEquals(13 * 256, out.getColumnWidth(2));

        // freeze pane over title + header rows (kept as in the source)
        PaneInformation pane = out.getPaneInformation();
        assertNotNull(pane, "freeze pane lost");
        assertTrue(pane.isFreezePane());
        assertEquals(2, pane.getHorizontalSplitPosition());
        assertEquals(0, pane.getVerticalSplitPosition());

        // autofilter range and view zoom
        assertEquals(expectedAutoFilter,
                CellRangeAddress.valueOf(((XSSFSheet) out).getCTWorksheet().getAutoFilter().getRef()));
        assertEquals(85, ((XSSFSheet) out).getCTWorksheet().getSheetViews().getSheetViewArray(0).getZoomScale());

        // conditional formatting: dxf remap, translated ranges, shifted rule formula
        SheetConditionalFormatting cf = out.getSheetConditionalFormatting();
        int expectedCfCount = expectedCfRange == null ? 0 : 2;
        assertEquals(expectedCfCount, cf.getNumConditionalFormattings(), "conditional formatting count");
        if (expectedCfRange != null) {
            ConditionalFormatting amounts = cf.getConditionalFormattingAt(0);
            assertEquals(1, amounts.getNumberOfRules());
            assertEquals(new CellRangeAddress(expectedCfRange.getFirstRow(), expectedCfRange.getLastRow(), 1, 1),
                    amounts.getFormattingRanges()[0]);
            ConditionalFormattingRule rule = amounts.getRule(0);
            assertEquals(ComparisonOperator.GT, rule.getComparisonOperation());
            assertEquals("15", rule.getFormula1());
            // Reading the rule's formatting resolves the dxf against THIS workbook's styles table:
            // non-null + correct colour proves the dxf was re-registered (a stale source id would
            // resolve to the wrong style or throw).
            FontFormatting ff = rule.getFontFormatting();
            assertNotNull(ff, "rule dxf not remapped into the output workbook");
            assertEquals(IndexedColors.RED.getIndex(), ff.getFontColorIndex());

            ConditionalFormatting formulaCf = cf.getConditionalFormattingAt(1);
            assertEquals(new CellRangeAddress(expectedCfRange.getFirstRow(), expectedCfRange.getLastRow(), 3, 3),
                    formulaCf.getFormattingRanges()[0]);
            assertEquals(expectedCfFormula, formulaCf.getRule(0).getFormula1());
        }

        // dropdown validation: list kept, region translated onto the output rows
        List<? extends DataValidation> dvs = out.getDataValidations();
        int expectedDvCount = expectedDvRegion == null ? 0 : 1;
        assertEquals(expectedDvCount, dvs.size(), "dropdown validation count");
        if (expectedDvRegion != null) {
            DataValidation dv = dvs.get(0);
            assertEquals(DataValidationConstraint.ValidationType.LIST, dv.getValidationConstraint().getValidationType());
            String f1 = dv.getValidationConstraint().getFormula1();
            assertTrue(f1.contains("ok") && f1.contains("low") && f1.contains("mid"), "dropdown list: " + f1);
            CellRangeAddress region = dv.getRegions().getCellRangeAddresses()[0];
            assertEquals(expectedDvRegion, new CellRangeAddress(region.getFirstRow(), region.getLastRow(),
                    region.getFirstColumn(), region.getLastColumn()));
        }

        // ---- per-cell anchors, asserted only when the source row is part of this output ----

        if (at.containsKey(2)) {
            Row row2 = out.getRow(at.get(2));
            Cell b = row2.getCell(1);
            assertEquals(3.0, b.getNumericCellValue(), 1e-9, "amount value");
            assertEquals("0.00", b.getCellStyle().getDataFormatString(), "amount number format");
            Cell c = row2.getCell(2);
            assertTrue(DateUtil.isCellDateFormatted(c), "date cell lost its date format");
            assertEquals(DateUtil.getExcelDate(Date.valueOf(LocalDate.of(2026, 1, 1))),
                    c.getNumericCellValue(), 1e-9, "date value");
            Cell d = row2.getCell(3);
            assertEquals(BorderStyle.THIN, d.getCellStyle().getBorderTop());
            assertEquals(BorderStyle.MEDIUM, d.getCellStyle().getBorderLeft());
            Cell e = row2.getCell(4);
            assertEquals(CellType.FORMULA, e.getCellType(), "formula became a literal");
            assertEquals("B" + (at.get(2) + 1) + "*2", e.getCellFormula());
            Cell f = row2.getCell(5);
            assertEquals(CellType.BOOLEAN, f.getCellType());
            assertFalse(f.getBooleanCellValue());
        }
        if (at.containsKey(3)) {
            // borders stay per-cell: source row 3 has none
            assertEquals(BorderStyle.NONE, out.getRow(at.get(3)).getCell(3).getCellStyle().getBorderTop());
            Cell f = out.getRow(at.get(3)).getCell(5);
            assertEquals(CellType.BOOLEAN, f.getCellType());
            assertTrue(f.getBooleanCellValue());
        }
        if (at.containsKey(4)) {
            Row row4 = out.getRow(at.get(4));
            assertEquals(30f, row4.getHeightInPoints(), 0.01, "highlighted row height");
            // highlight layered per cell, with the column formats intact underneath
            Cell a = row4.getCell(0);
            assertTrue(wb.getFontAt(a.getCellStyle().getFontIndex()).getItalic(), "highlight font not italic");
            assertEquals(IndexedColors.YELLOW.getIndex(), a.getCellStyle().getFillForegroundColor());
            Cell b = row4.getCell(1);
            assertTrue(wb.getFontAt(b.getCellStyle().getFontIndex()).getItalic());
            assertEquals(IndexedColors.YELLOW.getIndex(), b.getCellStyle().getFillForegroundColor());
            assertEquals("0.00", b.getCellStyle().getDataFormatString());
            assertTrue(DateUtil.isCellDateFormatted(row4.getCell(2)));
            assertEquals(CellType.ERROR, row4.getCell(6).getCellType());
        }
        if (at.containsKey(5)) {
            assertEquals(BorderStyle.THIN, out.getRow(at.get(5)).getCell(3).getCellStyle().getBorderTop());
            Cell blank = out.getRow(at.get(5)).getCell(7);
            assertNotNull(blank, "blank-but-styled cell dropped");
            assertEquals(CellType.BLANK, blank.getCellType());
            assertEquals(BorderStyle.MEDIUM, blank.getCellStyle().getBorderLeft());
        }
        if (at.containsKey(6)) {
            assertTrue(wb.getFontAt(out.getRow(at.get(6)).getCell(0).getCellStyle().getFontIndex()).getBold(),
                    "individually bold cell lost its bold font");
        }
        if (at.containsKey(9)) {
            RichTextString rich = out.getRow(at.get(9)).getCell(3).getRichStringCellValue();
            assertInstanceOf(XSSFRichTextString.class, rich);
            assertEquals(2, rich.numFormattingRuns(), "rich-text runs lost");
            assertEquals("plainbold", rich.getString());
        }
    }

    // ==================== mode tests ====================

    @Test
    void bySheetPreservesPerCellFormatting() throws Exception {
        SplitConfig c = baseConfig(SplitConfig.SplitMode.BY_SHEET, tmp.resolve("out-fmt-sheet"));
        var res = new ExcelSplitter(c, null).split();
        assertEquals(2, res.fileCount());
        try (Workbook wb = WorkbookFactory.create(c.outputDir.resolve("Data.xlsx").toFile())) {
            Sheet out = wb.getSheet("Data");
            // no gaps in the fixture: every data row keeps its source position
            Map<Integer, Integer> at = sheetIdentityAt();
            assertFormattingPreserved(out, at,
                    new CellRangeAddress(1, 11, 0, 3),   // autofilter unchanged
                    new CellRangeAddress(2, 11, 1, 1),   // conditional formatting unchanged
                    "$D2=\"ok\"",                        // formula rule: anchor did not move
                    new CellRangeAddress(2, 11, 3, 3));  // dropdown region unchanged
            // whole-sheet copy keeps every merged region verbatim
            assertTrue(hasMergedRegion(out, "D8:D12"));
            assertTrue(hasMergedRegion(out, "B11:B12"));
            assertTrue(wb.getNumCellStyles() <= 24,
                    "style count inflated: " + wb.getNumCellStyles());
        }
        assertTrue(Files.exists(c.outputDir.resolve("Info.xlsx")));
    }

    @Test
    void byColumnPreservesFormattingAndPacksRowsCompactly() throws Exception {
        SplitConfig c = baseConfig(SplitConfig.SplitMode.BY_COLUMN, tmp.resolve("out-fmt-col"));
        c.splitSheet = "Data";
        c.splitColumnIndex = 0;
        var res = new ExcelSplitter(c, null).split();
        // BY_COLUMN's default header is row 0 only, so the styled header line (row 1) is a
        // data row whose "name" value forms its own group — same as the previous Fesod read.
        assertEquals(3, res.fileCount());

        Path east = c.outputDir.resolve("fancy_east.xlsx");
        Path west = c.outputDir.resolve("fancy_west.xlsx");
        Path name = c.outputDir.resolve("fancy_name.xlsx");
        assertTrue(Files.exists(east));
        assertTrue(Files.exists(west));
        assertTrue(Files.exists(name));

        try (Workbook wb = WorkbookFactory.create(east.toFile())) {
            Sheet out = wb.getSheet("Data");
            assertFormattingPreserved(out, EAST_COL_AT,
                    new CellRangeAddress(1, 5, 0, 3),    // autofilter translated onto 1..5
                    new CellRangeAddress(1, 5, 1, 1),    // conditional formatting rows
                    "$D1=\"ok\"",                        // formula rule shifted with its range
                    new CellRangeAddress(1, 5, 3, 3));   // dropdown region translated
            // compact packing: east's rows 2,4,6,8,10 land at 1..5 with no gaps
            for (int t = 1; t <= 5; t++) {
                assertNotNull(out.getRow(t), "packed row " + t);
            }
            assertNull(out.getRow(6), "output not compact: trailing row present");
            assertEquals("east", out.getRow(1).getCell(0).getStringCellValue());
            assertEquals("east", out.getRow(5).getCell(0).getStringCellValue());
            // the D8:D12 merge translates to its copied members (targets 4..5 = D5:D6); the
            // B11:B12 merge would clip to a single cell and is dropped entirely
            assertTrue(hasMergedRegion(out, "D5:D6"), "merge not translated");
            assertFalse(hasMergedRegion(out, "D8:D12"));
            assertFalse(hasMergedRegion(out, "B11:B12"));
            assertTrue(wb.getNumCellStyles() <= 24, "style count inflated: " + wb.getNumCellStyles());
        }
        try (Workbook wb = WorkbookFactory.create(west.toFile())) {
            Sheet out = wb.getSheet("Data");
            assertFormattingPreserved(out, WEST_COL_AT,
                    new CellRangeAddress(1, 5, 0, 3),
                    new CellRangeAddress(1, 5, 1, 1),
                    "$D1=\"ok\"",
                    new CellRangeAddress(1, 5, 3, 3));
            for (int t = 1; t <= 5; t++) {
                assertNotNull(out.getRow(t), "packed row " + t);
            }
            assertNull(out.getRow(6), "output not compact: trailing row present");
            // west holds the last data row, but the B11:B12 merge loses all but one cell and
            // is dropped; D8:D12 keeps its three west members (targets 3..5 = D4:D6)
            assertTrue(hasMergedRegion(out, "D4:D6"));
            assertFalse(hasMergedRegion(out, "D8:D12"));
            assertFalse(hasMergedRegion(out, "B11:B12"));
        }
        try (Workbook wb = WorkbookFactory.create(name.toFile())) {
            Sheet out = wb.getSheet("Data");
            // the "name" group holds only the header line (row 1 -> row 1): everything past
            // row 1 clipped away — conditional formatting and the dropdown clip to nothing
            assertFormattingPreserved(out, Map.of(0, 0, 1, 1),
                    new CellRangeAddress(1, 1, 0, 3),
                    null, null, null);
            assertNotNull(out.getRow(1), "header-line row missing from the name group");
            assertNull(out.getRow(2), "data row leaked into the name group");
            assertTrue(hasMergedRegion(out, "A1:D1"));
            assertFalse(hasMergedRegion(out, "D8:D12"));
            assertFalse(hasMergedRegion(out, "B11:B12"));
        }
    }

    @Test
    void complexSplitPreservesFormattingAndClipsMerges() throws Exception {
        SplitConfig c = baseConfig(SplitConfig.SplitMode.COMPLEX, tmp.resolve("out-fmt-complex"));
        c.complexEntries = List.of(
                // 1-based: header region is rows 0..1, split column is A ("name")
                new ComplexSplitEntry("fancy.xlsx", "Data", 2, 1),
                new ComplexSplitEntry("fancy.xlsx", "Info", -1, -1));
        var res = new ExcelSplitter(c, null).split();
        assertEquals(2, res.fileCount());

        Path east = c.outputDir.resolve("fancy_east.xlsx");
        Path west = c.outputDir.resolve("fancy_west.xlsx");
        for (Path out : List.of(east, west)) {
            assertTrue(Files.exists(out), "expected " + out);
        }

        try (Workbook wb = WorkbookFactory.create(east.toFile())) {
            Sheet data = wb.getSheet("Data");
            assertNotNull(data);
            assertFormattingPreserved(data, EAST_COMPLEX_AT,
                    new CellRangeAddress(1, 6, 0, 3),
                    new CellRangeAddress(2, 6, 1, 1),
                    "$D2=\"ok\"", // the range's top row is also the first data row: no shift
                    new CellRangeAddress(2, 6, 3, 3));
            // D8:D12's east members (targets 5..6) and the clipped-away B11:B12
            assertTrue(hasMergedRegion(data, "D6:D7"));
            assertFalse(hasMergedRegion(data, "B11:B12"));
            // east rows are packed right after the header region
            for (int t = 2; t <= 6; t++) {
                assertNotNull(data.getRow(t), "packed row " + t);
            }
            assertNull(data.getRow(7), "output not compact: trailing row present");

            // copy-all sheet rides along with its own formatting and freeze pane
            Sheet info = wb.getSheet("Info");
            assertNotNull(info, "copy-all sheet missing");
            Cell ih = info.getRow(0).getCell(0);
            assertEquals("info", ih.getStringCellValue());
            assertTrue(wb.getFontAt(ih.getCellStyle().getFontIndex()).getBold());
            assertEquals("payload", info.getRow(1).getCell(0).getStringCellValue());
            PaneInformation pane = info.getPaneInformation();
            assertNotNull(pane);
            assertTrue(pane.isFreezePane());
            assertEquals(1, pane.getHorizontalSplitPosition());
        }
        try (Workbook wb = WorkbookFactory.create(west.toFile())) {
            Sheet data = wb.getSheet("Data");
            assertNotNull(data);
            assertFormattingPreserved(data, WEST_COMPLEX_AT,
                    new CellRangeAddress(1, 6, 0, 3),
                    new CellRangeAddress(2, 6, 1, 1),
                    "$D2=\"ok\"",
                    new CellRangeAddress(2, 6, 3, 3));
            // D8:D12's three west members (targets 4..6)
            assertTrue(hasMergedRegion(data, "D5:D7"));
            assertFalse(hasMergedRegion(data, "B11:B12"));
            assertNotNull(wb.getSheet("Info"));
        }
    }

    /**
     * A group whose source rows are non-contiguous: the output must be a compact table (no
     * blank gaps), and every row-position-dependent artefact must shift by each row's own
     * offset — formulas, merges, conditional formatting ranges and rule formulas, dropdown
     * regions, autofilter, comment anchors.
     */
    @Test
    void nonContiguousGroupIsPackedAndArtefactsShift() throws Exception {
        Path gap = tmp.resolve("gap.xlsx");
        try (XSSFWorkbook wb = new XSSFWorkbook(); FileOutputStream fos = new FileOutputStream(gap.toFile())) {
            XSSFSheet sheet = wb.createSheet("Data");
            CellStyle blankStyled = wb.createCellStyle();
            blankStyled.setBorderLeft(BorderStyle.DASHED);
            Row header = sheet.createRow(0);
            header.createCell(0).setCellValue("dept");
            header.createCell(1).setCellValue("val");
            // deptA rows 1,3,6,8; deptB rows 2,7,9; row 4 is blank-but-styled (skipped, like
            // the previous Fesod read skipped it) and row 5 is never created.
            int[] deptA = {1, 3, 6, 8};
            int[] deptB = {2, 7, 9};
            for (int r : deptA) fillRow(sheet.createRow(r), "deptA", r);
            for (int r : deptB) fillRow(sheet.createRow(r), "deptB", r);
            Row blank = sheet.createRow(4);
            blank.createCell(3).setCellStyle(blankStyled); // blank key must NOT form a group
            // one extra merged region set + rule-anchored conditional formatting
            sheet.addMergedRegion(new CellRangeAddress(0, 3, 0, 0)); // A1:A4, crosses the header
            sheet.addMergedRegion(new CellRangeAddress(2, 5, 2, 2)); // C3:C6, data-only partial
            sheet.addMergedRegion(new CellRangeAddress(6, 9, 4, 4)); // E7:E10
            XSSFSheetConditionalFormatting scf = sheet.getSheetConditionalFormatting();
            ConditionalFormattingRule rule = scf.createConditionalFormattingRule("$B3>50");
            rule.createFontFormatting().setFontColorIndex(IndexedColors.RED.getIndex());
            scf.addConditionalFormatting(new CellRangeAddress[]{new CellRangeAddress(3, 9, 1, 1)}, rule);
            DataValidationHelper vh = sheet.getDataValidationHelper();
            sheet.addValidationData(vh.createValidation(
                    vh.createExplicitListConstraint(new String[]{"deptA", "deptB"}),
                    new CellRangeAddressList(0, 9, 0, 0)));
            // a constraint formula whose relative ref anchors at the region's top-left row:
            // when the region is translated, the ref must shift with it
            sheet.addValidationData(vh.createValidation(
                    vh.createCustomConstraint("$B2>5"),
                    new CellRangeAddressList(3, 9, 3, 3)));
            sheet.setAutoFilter(new CellRangeAddress(0, 9, 0, 3));
            // a comment anchored onto source row 3's cell (rows 3..5)
            CreationHelper helper = wb.getCreationHelper();
            ClientAnchor anchor = helper.createClientAnchor();
            anchor.setCol1(0);
            anchor.setRow1(3);
            anchor.setCol2(1);
            anchor.setRow2(5);
            Comment comment = sheet.createDrawingPatriarch().createCellComment(anchor);
            comment.setAuthor("gap");
            comment.setString(helper.createRichTextString("row 3"));
            sheet.getRow(3).getCell(0).setCellComment(comment);
            // a data row whose split key is blank: "INVALID" group, same as the old read
            Row stray = sheet.createRow(10);
            stray.createCell(1).setCellValue("stray");
            wb.write(fos);
        }

        SplitConfig c = new SplitConfig();
        c.sourceFile = gap;
        c.analysisResult = ExcelSplitter.analyze(gap);
        c.mode = SplitConfig.SplitMode.BY_COLUMN;
        c.splitSheet = "Data";
        c.splitColumnIndex = 0;
        c.outputDir = Files.createDirectories(tmp.resolve("out-gap"));
        var res = new ExcelSplitter(c, null).split();
        // deptA, deptB and INVALID (the blank-key row); row 4 formed no group
        assertEquals(3, res.fileCount());
        assertTrue(Files.exists(c.outputDir.resolve("gap_deptA.xlsx")));
        assertTrue(Files.exists(c.outputDir.resolve("gap_deptB.xlsx")));
        assertTrue(Files.exists(c.outputDir.resolve("gap_INVALID.xlsx")));

        try (Workbook wb = WorkbookFactory.create(c.outputDir.resolve("gap_deptA.xlsx").toFile())) {
            Sheet out = wb.getSheet("Data");
            // compact: header row 0, then source rows 1,3,6,8 packed at 1..4 — nothing else
            assertEquals(4, out.getLastRowNum(), "output not compact");
            for (int t = 1; t <= 4; t++) {
                assertEquals("deptA", out.getRow(t).getCell(0).getStringCellValue(), "packed row " + t);
            }
            assertNull(out.getRow(5), "output not compact");
            assertEquals(10.0, out.getRow(1).getCell(1).getNumericCellValue(), 1e-9);
            assertEquals(30.0, out.getRow(2).getCell(1).getNumericCellValue(), 1e-9);
            assertEquals(60.0, out.getRow(3).getCell(1).getNumericCellValue(), 1e-9);
            assertEquals(80.0, out.getRow(4).getCell(1).getNumericCellValue(), 1e-9);
            assertEquals(25f, out.getRow(2).getHeightInPoints(), 0.01, "source row height moved with the row");

            // own-row formulas shift by each cell's offset (source -> target deltas 0,-1,-3,-4)
            assertEquals("B2*10", out.getRow(1).getCell(2).getCellFormula());
            assertEquals("B3*10", out.getRow(2).getCell(2).getCellFormula(), "source row 3 (B4*10)");
            assertEquals("B4*10", out.getRow(3).getCell(2).getCellFormula(), "source row 6 (B7*10)");
            assertEquals("B5*10", out.getRow(4).getCell(2).getCellFormula(), "source row 8 (B9*10)");
            // mixed refs move rows only; absolute rows stay put (B$2 keeps its row)
            assertEquals("B$2+B3", out.getRow(2).getCell(3).getCellFormula(), "source B$2+B4");

            // merges: A1:A4 keeps its header part and maps rows 1,3 -> 1..2; C3:C6 clips to
            // the single copied row 3 and is dropped; E7:E10 maps rows 6,8 -> 3..4
            assertTrue(hasMergedRegion(out, "A1:A3"), "cross-header merge not translated");
            assertFalse(hasMergedRegion(out, "C3:C6"), "single-cell merge not dropped");
            assertTrue(hasMergedRegion(out, "E4:E5"), "merge not translated onto packed rows");

            // conditional formatting range shifts and its rule formula shifts with it
            SheetConditionalFormatting cf = out.getSheetConditionalFormatting();
            assertEquals(1, cf.getNumConditionalFormattings());
            ConditionalFormatting cfm = cf.getConditionalFormattingAt(0);
            assertEquals(new CellRangeAddress(2, 4, 1, 1), cfm.getFormattingRanges()[0]);
            assertEquals("$B2>50", cfm.getRule(0).getFormula1());

            // dropdown region keeps its header part and maps the data part
            List<? extends DataValidation> dvs = out.getDataValidations();
            assertEquals(2, dvs.size());
            CellRangeAddress region = dvs.get(0).getRegions().getCellRangeAddresses()[0];
            assertEquals(new CellRangeAddress(0, 4, 0, 0),
                    new CellRangeAddress(region.getFirstRow(), region.getLastRow(), 0, 0));
            // the relative constraint formula shifts with its region's anchor (row 3 -> 2)
            assertEquals("$B1>5", dvs.get(1).getValidationConstraint().getFormula1());
            CellRangeAddress customRegion = dvs.get(1).getRegions().getCellRangeAddresses()[0];
            assertEquals(new CellRangeAddress(2, 4, 3, 3), new CellRangeAddress(
                    customRegion.getFirstRow(), customRegion.getLastRow(), 3, 3));

            // autofilter translated onto the packed rows
            assertEquals(new CellRangeAddress(0, 4, 0, 3),
                    CellRangeAddress.valueOf(((XSSFSheet) out).getCTWorksheet().getAutoFilter().getRef()));

            // the comment anchor moved with its cell (source rows 3..5 -> 2..4)
            Comment moved = out.getRow(2).getCell(0).getCellComment();
            assertNotNull(moved, "comment lost in packing");
            assertEquals(2, moved.getClientAnchor().getRow1());
            assertEquals(4, moved.getClientAnchor().getRow2());
        }
        try (Workbook wb = WorkbookFactory.create(c.outputDir.resolve("gap_deptB.xlsx").toFile())) {
            Sheet out = wb.getSheet("Data");
            assertEquals(3, out.getLastRowNum(), "output not compact");
            for (int t = 1; t <= 3; t++) {
                assertEquals("deptB", out.getRow(t).getCell(0).getStringCellValue(), "packed row " + t);
            }
            // source rows 2,7,9 packed at 1..3: own-row refs shift by 0,-4,-6
            assertEquals("B2*10", out.getRow(1).getCell(2).getCellFormula());
            assertEquals("B3*10", out.getRow(2).getCell(2).getCellFormula(), "source row 7 (B8*10)");
            assertEquals("B4*10", out.getRow(3).getCell(2).getCellFormula(), "source row 9 (B10*10)");
            // A1:A4 keeps header + source row 2 -> 0..1; C3:C6 clips away entirely
            assertTrue(hasMergedRegion(out, "A1:A2"));
            assertTrue(hasMergedRegion(out, "E3:E4"), "source rows 7,9 packed at 2..3");
            SheetConditionalFormatting cf = out.getSheetConditionalFormatting();
            assertEquals(1, cf.getNumConditionalFormattings());
            assertEquals(new CellRangeAddress(2, 3, 1, 1), cf.getConditionalFormattingAt(0).getFormattingRanges()[0]);
            assertEquals("$B2>50", cf.getConditionalFormattingAt(0).getRule(0).getFormula1());
            assertEquals(new CellRangeAddress(0, 3, 0, 3),
                    CellRangeAddress.valueOf(((XSSFSheet) out).getCTWorksheet().getAutoFilter().getRef()));
            // the relative constraint formula shifts with its region's anchor (row 3 -> 2)
            List<? extends DataValidation> dvs = out.getDataValidations();
            assertEquals(2, dvs.size());
            assertEquals("$B1>5", dvs.get(1).getValidationConstraint().getFormula1());
            CellRangeAddress customRegion = dvs.get(1).getRegions().getCellRangeAddresses()[0];
            assertEquals(new CellRangeAddress(2, 3, 3, 3), new CellRangeAddress(
                    customRegion.getFirstRow(), customRegion.getLastRow(), 3, 3));
        }
        try (Workbook wb = WorkbookFactory.create(c.outputDir.resolve("gap_INVALID.xlsx").toFile())) {
            Sheet out = wb.getSheet("Data");
            // the blank-key row lands alone after the header, value preserved
            assertEquals(1, out.getLastRowNum());
            assertEquals("stray", out.getRow(1).getCell(1).getStringCellValue());
            assertNull(out.getRow(1).getCell(0));
        }
    }

    /** One fixture data row for the gap workbook: key, numeric, own-row formula, height. */
    private static void fillRow(Row row, String dept, int r) {
        row.createCell(0).setCellValue(dept);
        row.createCell(1).setCellValue(r * 10.0);
        row.createCell(2).setCellFormula("B" + (r + 1) + "*10"); // own-row relative ref
        if (r == 3) {
            row.createCell(3).setCellFormula("B$2+B" + (r + 1)); // absolute + mixed own-row refs
            row.setHeightInPoints(25f);
        }
    }

    @Test
    void thousandRowsWithOneSharedStyleStayStyleCompact() throws Exception {
        Path flat = tmp.resolve("flat.xlsx");
        try (XSSFWorkbook wb = new XSSFWorkbook(); FileOutputStream fos = new FileOutputStream(flat.toFile())) {
            XSSFSheet sheet = wb.createSheet("Flat");
            sheet.createRow(0).createCell(0).setCellValue("key");
            sheet.getRow(0).createCell(1).setCellValue("value");
            CellStyle shared = wb.createCellStyle();
            shared.setDataFormat(wb.createDataFormat().getFormat("0.00"));
            for (int r = 1; r <= 1000; r++) {
                Row row = sheet.createRow(r);
                row.createCell(0).setCellValue(r % 2 == 0 ? "alpha" : "beta");
                Cell v = row.createCell(1);
                v.setCellValue(r * 0.5);
                v.setCellStyle(shared); // one style shared by a thousand cells
            }
            wb.write(fos);
        }

        SplitConfig c = new SplitConfig();
        c.sourceFile = flat;
        c.analysisResult = ExcelSplitter.analyze(flat);
        c.mode = SplitConfig.SplitMode.BY_COLUMN;
        c.splitSheet = "Flat";
        c.splitColumnIndex = 0;
        c.outputDir = Files.createDirectories(tmp.resolve("out-fmt-flat"));
        var res = new ExcelSplitter(c, null).split();
        assertEquals(2, res.fileCount());

        // alpha = the 500 even rows, packed at 1..500 and written in parallel by the
        // BY_COLUMN pool; values typed and the style table nowhere near per-cell size
        try (Workbook wb = WorkbookFactory.create(c.outputDir.resolve("flat_alpha.xlsx").toFile())) {
            Sheet out = wb.getSheet("Flat");
            assertTrue(wb.getNumCellStyles() <= 6, "style count inflated: " + wb.getNumCellStyles());
            assertEquals("key", out.getRow(0).getCell(0).getStringCellValue());
            assertEquals(500, out.getLastRowNum(), "output not compact");
            for (int t = 1; t <= 500; t++) {
                assertNotNull(out.getRow(t), "missing packed row " + t);
            }
            assertNull(out.getRow(501), "odd row leaked into the alpha output");
            Cell v = out.getRow(500).getCell(1);
            assertEquals(500.0, v.getNumericCellValue(), 1e-9, "source row 1000 packed at 500");
            assertEquals("0.00", v.getCellStyle().getDataFormatString());
        }
        try (Workbook wb = WorkbookFactory.create(c.outputDir.resolve("flat_beta.xlsx").toFile())) {
            Sheet out = wb.getSheet("Flat");
            assertTrue(wb.getNumCellStyles() <= 6, "style count inflated: " + wb.getNumCellStyles());
            assertEquals(500, out.getLastRowNum(), "output not compact");
            assertNotNull(out.getRow(500));
            assertEquals(499.5, out.getRow(500).getCell(1).getNumericCellValue(), 1e-9);
            assertNull(out.getRow(501), "even row leaked into the beta output");
        }
    }
}
