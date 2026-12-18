package fan.summer.fengyu.plugin.excel;

import org.apache.poi.openxml4j.opc.OPCPackage;
import org.apache.poi.openxml4j.opc.PackageAccess;
import org.apache.poi.openxml4j.opc.PackagePart;
import org.apache.poi.openxml4j.opc.PackageRelationship;
import org.apache.poi.openxml4j.opc.TargetMode;
import org.apache.poi.ss.usermodel.CellType;
import org.apache.poi.ss.usermodel.DataValidationConstraint;
import org.apache.poi.ss.usermodel.DateUtil;
import org.apache.poi.ss.util.CellRangeAddress;
import org.apache.poi.util.XMLHelper;
import org.apache.poi.xssf.eventusermodel.XSSFReader;
import org.apache.poi.xssf.model.StylesTable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.xml.sax.Attributes;
import org.xml.sax.InputSource;
import org.xml.sax.SAXException;
import org.xml.sax.XMLReader;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Streaming (SAX) read access to one .xlsx/.xlsm workbook: resolves sheet parts, the styles
 * table and the shared-strings table without ever building the worksheet DOM, and walks single
 * sheets through {@link SheetWalkHandler} driving a {@link ParsedSheet.RowHandler}.
 *
 * <p>This is the bounded-memory counterpart of {@code WorkbookFactory.create(file, null, true)}:
 * heap use is proportional to the styles table and the shared-strings LRU window, never to the
 * row count. Legacy .xls files have no OOXML parts and cannot use this reader — splits keep them
 * on the DOM path (with its 500,000-row cap).
 */
final class StreamingXlsxReader implements AutoCloseable {

    private static final Logger logger = LoggerFactory.getLogger(StreamingXlsxReader.class);

    private final OPCPackage pkg;
    private final StylesTable styles;
    private final LazySharedStrings sharedStrings; // null when the file has no sharedStrings part
    /** Sheet name → part, in workbook order. */
    private final LinkedHashMap<String, PackagePart> sheets = new LinkedHashMap<>();
    private final boolean date1904;

    StreamingXlsxReader(Path file) throws IOException {
        try {
            pkg = OPCPackage.open(file.toFile(), PackageAccess.READ);
        } catch (Exception e) {
            throw new IOException("could not open " + file + " for streaming: " + e, e);
        }
        boolean ok = false;
        try {
            XSSFReader xssf = new XSSFReader(pkg);
            styles = xssf.getStylesTable();
            sharedStrings = openSharedStrings(xssf);
            date1904 = readDate1904(xssf);
            XSSFReader.SheetIterator it = (XSSFReader.SheetIterator) xssf.getSheetsData();
            while (it.hasNext()) {
                it.next();
                sheets.putIfAbsent(it.getSheetName(), it.getSheetPart());
            }
            ok = true;
        } catch (Exception e) {
            throw new IOException("could not read the workbook structure of " + file + ": " + e, e);
        } finally {
            if (!ok) {
                try {
                    pkg.close();
                } catch (Exception e) {
                    logger.debug("could not close the package: {}", e.toString());
                }
            }
        }
    }

    /** True for files the streaming reader can handle: OOXML workbooks (.xlsx/.xlsm). */
    static boolean supports(Path file) {
        String name = file.getFileName().toString().toLowerCase(Locale.ROOT);
        return name.endsWith(".xlsx") || name.endsWith(".xlsm");
    }

    private static LazySharedStrings openSharedStrings(XSSFReader xssf) {
        try (InputStream in = xssf.getSharedStringsData()) {
            return LazySharedStrings.parse(in);
        } catch (Exception e) {
            logger.debug("workbook has no readable shared-strings table (inline strings only): {}", e.toString());
            return null;
        }
    }

    /** The workbook-level 1904 date system flag (date rendering in analyze follows it). */
    private static boolean readDate1904(XSSFReader xssf) {
        try (InputStream in = xssf.getWorkbookData()) {
            boolean[] flag = new boolean[1];
            XMLReader reader = XMLHelper.newXMLReader();
            reader.setContentHandler(new org.xml.sax.helpers.DefaultHandler() {
                @Override
                public void startElement(String uri, String localName, String qName, Attributes attributes) {
                    if ("workbookPr".equals(elementName(localName, qName))) {
                        String v = attr(attributes, "date1904");
                        flag[0] = "1".equals(v) || "true".equalsIgnoreCase(v);
                    }
                }
            });
            reader.parse(new InputSource(in));
            return flag[0];
        } catch (Exception e) {
            logger.debug("could not read the workbook properties: {}", e.toString());
            return false;
        }
    }

    boolean isDate1904() {
        return date1904;
    }

    boolean hasSheet(String sheetName) {
        return sheets.containsKey(sheetName);
    }

    java.util.Set<String> sheetNames() {
        return sheets.keySet();
    }

    StylesTable styles() {
        return styles;
    }

    LazySharedStrings sharedStrings() {
        return sharedStrings;
    }

    PackagePart sheetPart(String sheetName) {
        return sheets.get(sheetName);
    }

    /** The resolved external relationship target of a sheet-part relationship id, or null. */
    String externalTarget(PackagePart sheetPart, String relId) {
        if (relId == null) {
            return null;
        }
        try {
            PackageRelationship rel = sheetPart.getRelationship(relId);
            if (rel != null && rel.getTargetMode() == TargetMode.EXTERNAL) {
                return rel.getTargetURI().toString();
            }
        } catch (Exception e) {
            logger.debug("could not resolve hyperlink relationship {}: {}", relId, e.toString());
        }
        return null;
    }

    /**
     * Counts the sheet's real data rows: rows with index {@code >= headerRows} carrying at
     * least one non-blank cell — the streaming twin of the {@link ExcelUtil#rowHasData}
     * predicate the DOM path's {@code checkRowLimit} applies. No DOM is built; shared strings
     * are not even resolved (a shared-string cell counts as data by its type alone).
     * Returns {@code -1} when the workbook has no such sheet (callers then keep the DOM path,
     * which fails with the localized unknown-sheet error).
     */
    long countDataRows(String sheetName, int headerRows) throws IOException {
        PackagePart part = sheets.get(sheetName);
        if (part == null) {
            return -1;
        }
        SheetWalkHandler handler = new SheetWalkHandler(new ParsedSheet(), null, false, -1, headerRows, sharedStrings);
        runWalk(part, handler);
        return handler.dataRows;
    }

    /**
     * Walks every row/cell of the sheet through {@code handler}, collecting the sheet-level
     * artefacts into {@code parsed} (caller-owned, so in-walk consumers such as the row writer
     * can read e.g. the default row height while streaming). Shared strings are resolved into
     * cell text when {@code resolveStrings} is set. The walk stops early (SAX abort) once a row
     * with index {@code stopAfterRowInclusive} has been closed, when that is {@code >= 0}.
     */
    void walk(String sheetName, ParsedSheet parsed, ParsedSheet.RowHandler handler,
              boolean resolveStrings, int stopAfterRowInclusive) throws IOException {
        PackagePart part = sheets.get(sheetName);
        if (part == null) {
            throw new IOException("no such sheet in the workbook: " + sheetName);
        }
        SheetWalkHandler h = new SheetWalkHandler(parsed, handler, resolveStrings, stopAfterRowInclusive, 0, sharedStrings);
        runWalk(part, h);
    }

    private static void runWalk(PackagePart part, SheetWalkHandler handler) throws IOException {
        try (InputStream in = part.getInputStream()) {
            XMLReader reader = XMLHelper.newXMLReader();
            reader.setContentHandler(handler);
            reader.parse(new InputSource(in));
        } catch (StopWalk stop) {
            // expected early abort (analyze stops after the header row)
        } catch (ExcelSplitter.SplitCancelled cancelled) {
            throw cancelled; // cooperative cancellation must surface unwrapped
        } catch (SAXException e) {
            Throwable cause = e.getCause() != null ? e.getCause() : e;
            if (cause instanceof RuntimeException re) {
                throw re; // listener failures (e.g. cancellation) surface unchanged
            }
            throw new IOException("could not parse the worksheet XML: " + e, e);
        } catch (IOException e) {
            throw e;
        } catch (Exception e) {
            throw new IOException("could not parse the worksheet XML: " + e, e);
        }
    }

    /** Internal control-flow exception for the analyze early stop (caught first in runWalk). */
    private static final class StopWalk extends RuntimeException {
        StopWalk() {
            super("analyze header row captured");
        }
    }

    /**
     * The workbook-order headers of row 0 of every sheet: the streaming twin of the DOM
     * {@code analyze}, including its {@code cell.toString().trim()} display semantics
     * (numbers/dates rendered per their format, formulas as their formula text, booleans
     * lowercase). Bounded: each sheet's XML walk aborts right after row 0.
     */
    static Map<String, Map<Integer, String>> analyze(Path file) throws IOException {
        try (StreamingXlsxReader reader = new StreamingXlsxReader(file)) {
            Map<String, Map<Integer, String>> result = new LinkedHashMap<>();
            for (Map.Entry<String, PackagePart> sheet : reader.sheets.entrySet()) {
                result.put(sheet.getKey(), reader.analyzeRowZero(sheet.getValue()));
            }
            return result;
        }
    }

    /** Headers of one sheet's row 0, replicating the DOM path's {@code cell.toString()}. */
    private Map<Integer, String> analyzeRowZero(PackagePart part) throws IOException {
        class HeaderGrabber implements ParsedSheet.RowHandler {
            final Map<Integer, String> headers = new LinkedHashMap<>();

            @Override
            public void rowStart(int sourceRow, double heightPoints, boolean customHeight, boolean hidden) {
                // not needed for headers
            }

            @Override
            public void cell(ParsedSheet.CellData cell) {
                if (cell.row == 0) {
                    headers.put(cell.col, displayString(cell).trim());
                }
            }

            @Override
            public void rowEnd(int sourceRow, boolean hasData) {
                // early stop comes from the handler's stopAfterRowInclusive
            }
        }
        SheetWalkHandler handler = new SheetWalkHandler(new ParsedSheet(), new HeaderGrabber(), true, 0, 1, sharedStrings);
        runWalk(part, handler);
        return ((HeaderGrabber) handler.rows).headers;
    }

    /** One cell's {@code cell.toString()} display string (the DOM analyze contract, untrimmed). */
    private String displayString(ParsedSheet.CellData cell) {
        return switch (cell.type) {
            case STRING -> cell.text != null ? cell.text : "";
            case NUMERIC -> {
                String fmt = formatString(cell.styleIndex);
                if (fmt != null && DateUtil.isADateFormat(cell.styleIndex, fmt)) {
                    yield DateUtil.getJavaDate(cell.numeric, date1904).toString();
                }
                yield String.valueOf(cell.numeric);
            }
            case BOOLEAN -> String.valueOf(cell.bool);
            case ERROR -> cell.errorText != null ? cell.errorText : "";
            case FORMULA -> cell.formula != null ? cell.formula : "";
            default -> "";
        };
    }

    /** The format string of a source style index, or null when unresolvable (the safeCloneStyle guard shape). */
    String formatString(int styleIndex) {
        if (styles == null || styleIndex < 0 || styleIndex >= styles.getNumCellStyles()) {
            return null;
        }
        try {
            return styles.getStyleAt(styleIndex).getDataFormatString();
        } catch (RuntimeException e) {
            logger.debug("could not resolve the format of style index {}: {}", styleIndex, e.toString());
            return null;
        }
    }

    /** The built-in/custom format ID of a source style index (0 for out-of-range). */
    int formatIndex(int styleIndex) {
        if (styles == null || styleIndex < 0 || styleIndex >= styles.getNumCellStyles()) {
            return 0;
        }
        try {
            return styles.getStyleAt(styleIndex).getDataFormat();
        } catch (RuntimeException e) {
            return 0;
        }
    }

    @Override
    public void close() throws IOException {
        if (sharedStrings != null) {
            sharedStrings.close();
        }
        try {
            pkg.close();
        } catch (IOException e) {
            throw e;
        } catch (Exception e) {
            logger.debug("could not close the package: {}", e.toString());
        }
    }

    /** Attribute lookup tolerant of namespace-less producers: exact name first, then local-name scan. */
    static String attr(Attributes a, String name) {
        String v = a.getValue(name);
        if (v != null) {
            return v;
        }
        for (int i = 0; i < a.getLength(); i++) {
            if (name.equals(a.getLocalName(i))) {
                return a.getValue(i);
            }
        }
        return null;
    }

    /** Attribute of a foreign namespace (a prefixed attribute such as {@code r:id}), by local name. */
    static String attrForeign(Attributes a, String name) {
        for (int i = 0; i < a.getLength(); i++) {
            String q = a.getQName(i);
            int colon = q.indexOf(':');
            String local = colon >= 0 ? q.substring(colon + 1) : q;
            String uri = a.getURI(i);
            if (local.equals(name) && (colon >= 0 || (uri != null && !uri.isEmpty()))) {
                return a.getValue(i);
            }
        }
        return null;
    }

    /** Column index of an A1-style reference ("BC23" → 54). */
    static int colIndex(String ref) {
        int col = 0;
        for (int i = 0; i < ref.length(); i++) {
            char c = ref.charAt(i);
            if (c >= 'A' && c <= 'Z') {
                col = col * 26 + (c - 'A' + 1);
            } else if (c >= 'a' && c <= 'z') {
                col = col * 26 + (c - 'a' + 1);
            } else {
                break;
            }
        }
        return col - 1;
    }

    private static String elementName(String localName, String qName) {
        if (localName != null && !localName.isEmpty()) {
            return localName;
        }
        int colon = qName.indexOf(':');
        return colon >= 0 ? qName.substring(colon + 1) : qName;
    }

    // ==================== the SAX walk itself ====================

    /**
     * Parses one worksheet part: feeds the row/cell handler, counts data rows, collects the
     * sheet-tail artefacts and the shared-formula master table. Single-threaded; one parse
     * per instance.
     */
    private static final class SheetWalkHandler extends org.xml.sax.helpers.DefaultHandler {
        private final ParsedSheet.RowHandler rows; // null for pure counting
        private final boolean resolveStrings;
        private final int stopAfterRowInclusive;
        private final int countFromRow; // count mode: rows at/after this index with data count
        private final LazySharedStrings sst;
        private long dataRows;

        /** Caller-owned: filled during the walk, readable by the row handler mid-walk. */
        private final ParsedSheet parsed;

        private int lastRowNum = -1; // for r-attribute-less rows
        private int lastCol = -1;    // for r-attribute-less cells

        // current row
        private int curRow = -1;
        private double curHeight = Double.NaN;
        private boolean curCustomHeight;
        private boolean curHidden;
        private boolean curHasData;

        // current cell
        private final ParsedSheet.CellData cell = new ParsedSheet.CellData();
        private String cellTypeAttr;
        private final StringBuilder v = new StringBuilder();
        private final StringBuilder f = new StringBuilder();
        private final StringBuilder inlineText = new StringBuilder();
        private boolean vSeen;
        private boolean inV;
        private boolean inF;
        private boolean inlineSeen;
        private boolean fSeen;
        private String fTypeAttr, fSiAttr, fRefAttr;

        // raw-capture state for <conditionalFormatting> blocks
        private int captureDepth = -1;
        private final StringBuilder capture = new StringBuilder();
        private StringBuilder captureStartPending;
        private int depth;

        // pending data validation (its <formula1>/<formula2> text children arrive separately)
        private String[] dvAttrs;
        private int dvFormulaElement; // 0 none, 1 formula1, 2 formula2
        private final StringBuilder dvFormulaText = new StringBuilder();
        private String dvFormula1, dvFormula2;

        SheetWalkHandler(ParsedSheet parsed, ParsedSheet.RowHandler rows, boolean resolveStrings,
                         int stopAfterRowInclusive, int countFromRow, LazySharedStrings sst) {
            this.parsed = parsed;
            this.rows = rows;
            this.resolveStrings = resolveStrings;
            this.stopAfterRowInclusive = stopAfterRowInclusive;
            this.countFromRow = countFromRow;
            this.sst = sst;
        }

        @Override
        public void startElement(String uri, String localName, String qName, Attributes attributes) {
            depth++;
            String el = elementName(localName, qName);
            if (captureDepth >= 0) {
                capture.append('<').append(qName);
                for (int i = 0; i < attributes.getLength(); i++) {
                    capture.append(' ').append(attributes.getQName(i)).append("=\"")
                            .append(xmlEscape(attributes.getValue(i))).append('"');
                }
                capture.append('>');
            }
            switch (el) {
                case "row" -> {
                    String r = attr(attributes, "r");
                    // XML row numbers are 1-based (first row is r="1"); POI row indexes are 0-based
                    curRow = r != null ? parseOr(r, 1) - 1 : lastRowNum + 1;
                    lastRowNum = curRow;
                    lastCol = -1;
                    String ht = attr(attributes, "ht");
                    curHeight = parseDoubleOr(ht, Double.NaN);
                    curCustomHeight = isTrue(attr(attributes, "customHeight"));
                    curHidden = isTrue(attr(attributes, "hidden"));
                    curHasData = false;
                    if (rows != null) {
                        rows.rowStart(curRow, curHeight, curCustomHeight, curHidden);
                    }
                }
                case "c" -> {
                    String ref = attr(attributes, "r");
                    int col = ref != null ? colIndex(ref) : lastCol + 1;
                    lastCol = col;
                    String s = attr(attributes, "s");
                    cell.reset(curRow, col, parseOr(s, 0));
                    cellTypeAttr = attr(attributes, "t");
                    v.setLength(0);
                    f.setLength(0);
                    inlineText.setLength(0);
                    vSeen = false;
                    inV = false;
                    inF = false;
                    inlineSeen = false;
                    fSeen = false;
                    fTypeAttr = null;
                    fSiAttr = null;
                    fRefAttr = null;
                }
                case "v" -> {
                    v.setLength(0);
                    vSeen = true;
                    inV = true;
                }
                case "f" -> {
                    f.setLength(0);
                    fSeen = true;
                    fTypeAttr = attr(attributes, "t");
                    fSiAttr = attr(attributes, "si");
                    fRefAttr = attr(attributes, "ref");
                }
                case "is" -> {
                    inlineText.setLength(0);
                    inlineSeen = true;
                }
                case "formula1" -> {
                    if (dvAttrs != null) {
                        dvFormulaElement = 1;
                        dvFormulaText.setLength(0);
                    }
                }
                case "formula2" -> {
                    if (dvAttrs != null) {
                        dvFormulaElement = 2;
                        dvFormulaText.setLength(0);
                    }
                }
                default -> collectTailElement(el, attributes);
            }
            if (captureStartPending != null) {
                captureDepth = depth;
                capture.append(captureStartPending);
                captureStartPending = null;
            }
        }

        @Override
        public void endElement(String uri, String localName, String qName) {
            String el = elementName(localName, qName);
            if (captureDepth >= 0 && !"conditionalFormatting".equals(el)) {
                capture.append("</").append(qName).append('>');
            }
            switch (el) {
                case "v" -> inV = false;
                case "f" -> {
                    inF = false;
                    formulaFinished();
                }
                case "c" -> cellFinished();
                case "row" -> {
                    if (curHasData && curRow >= countFromRow) {
                        dataRows++;
                    }
                    if (rows != null) {
                        rows.rowEnd(curRow, curHasData);
                    }
                    if (stopAfterRowInclusive >= 0 && curRow >= stopAfterRowInclusive) {
                        throw new StopWalk();
                    }
                    curRow = -1;
                }
                case "formula1" -> {
                    if (dvFormulaElement == 1) {
                        dvFormula1 = dvFormulaText.toString();
                        dvFormulaElement = 0;
                    }
                }
                case "formula2" -> {
                    if (dvFormulaElement == 2) {
                        dvFormula2 = dvFormulaText.toString();
                        dvFormulaElement = 0;
                    }
                }
                case "dataValidation" -> validationFinished();
                case "conditionalFormatting" -> {
                    parsed.conditionalFormattingXml.add(capture.toString());
                    capture.setLength(0);
                    captureDepth = -1;
                }
                default -> { /* any other tail element closes itself */ }
            }
            depth--;
        }

        @Override
        public void characters(char[] ch, int start, int length) {
            if (length == 0) {
                return;
            }
            String text = new String(ch, start, length);
            if (inV) {
                v.append(text);
            }
            if (inF) {
                f.append(text);
            }
            if (inlineSeen) {
                inlineText.append(text);
            }
            if (dvFormulaElement != 0) {
                dvFormulaText.append(text);
            }
            if (captureDepth >= 0) {
                capture.append(xmlEscape(text));
            }
        }

        /** Elements outside the row/cell state machine, in any position of the worksheet XML. */
        private void collectTailElement(String el, Attributes attributes) {
            switch (el) {
                case "conditionalFormatting" -> captureStartPending = openTag("conditionalFormatting", attributes);
                case "mergeCell" -> {
                    String ref = attr(attributes, "ref");
                    if (ref != null) {
                        try {
                            parsed.merges.add(CellRangeAddress.valueOf(ref));
                        } catch (RuntimeException e) {
                            logger.debug("ignoring malformed merged region {}", ref);
                        }
                    }
                }
                case "autoFilter" -> parsed.autoFilterRef = attr(attributes, "ref");
                case "hyperlink" -> parsed.hyperlinks.add(new ParsedSheet.Hyperlink(
                        attr(attributes, "ref"), attrForeign(attributes, "id"), attr(attributes, "location")));
                case "col" -> {
                    int min = parseOr(attr(attributes, "min"), 1);
                    int max = parseOr(attr(attributes, "max"), min);
                    String width = attr(attributes, "width");
                    parsed.cols.add(new ParsedSheet.ColDef(min, max,
                            width != null ? parseDoubleOr(width, -1.0) : -1.0,
                            isTrue(attr(attributes, "hidden"))));
                }
                case "sheetView" -> {
                    if (parsed.zoomScale == null) { // first sheetView only, like the DOM path
                        String zoom = attr(attributes, "zoomScale");
                        if (zoom != null) {
                            parsed.zoomScale = parseOr(zoom, 100);
                        }
                        String zoomNormal = attr(attributes, "zoomScaleNormal");
                        if (zoomNormal != null) {
                            parsed.zoomScaleNormal = parseOr(zoomNormal, 100);
                        }
                    }
                }
                case "pane" -> {
                    parsed.paneSeen = true;
                    parsed.paneXSplit = parseOr(attr(attributes, "xSplit"), 0);
                    parsed.paneYSplit = parseOr(attr(attributes, "ySplit"), 0);
                    parsed.paneState = attr(attributes, "state");
                }
                case "sheetFormatPr" -> {
                    String h = attr(attributes, "defaultRowHeight");
                    if (h != null) {
                        parsed.defaultRowHeight = parseDoubleOr(h, Double.NaN);
                    }
                    String w = attr(attributes, "defaultColWidth");
                    if (w != null) {
                        parsed.defaultColWidth = parseDoubleOr(w, Double.NaN);
                    }
                }
                case "pageSetUpPr" -> parsed.fitToPage = isTrue(attr(attributes, "fitToPage"));
                case "dataValidation" -> {
                    dvAttrs = new String[]{
                            attr(attributes, "type"), attr(attributes, "operator"),
                            attr(attributes, "allowBlank"), attr(attributes, "showErrorMessage"),
                            attr(attributes, "showInputMessage"), attr(attributes, "suppressDropDown"),
                            attr(attributes, "errorTitle"), attr(attributes, "error"),
                            attr(attributes, "promptTitle"), attr(attributes, "prompt"),
                            attr(attributes, "sqref")
                    };
                    dvFormula1 = null;
                    dvFormula2 = null;
                }
                case "pageMargins" -> {
                    parsed.marginLeft = doubleAttrOrNull(attributes, "left");
                    parsed.marginRight = doubleAttrOrNull(attributes, "right");
                    parsed.marginTop = doubleAttrOrNull(attributes, "top");
                    parsed.marginBottom = doubleAttrOrNull(attributes, "bottom");
                    parsed.marginHeader = doubleAttrOrNull(attributes, "header");
                    parsed.marginFooter = doubleAttrOrNull(attributes, "footer");
                }
                case "pageSetup" -> {
                    // deliberately no r:id: printer-settings relationships are not carried over
                    String paper = attr(attributes, "paperSize");
                    if (paper != null) parsed.paperSize = parseOr(paper, 0);
                    String scale = attr(attributes, "scale");
                    if (scale != null) parsed.pageScale = parseOr(scale, 100);
                    parsed.orientation = attr(attributes, "orientation");
                    String ftw = attr(attributes, "fitToWidth");
                    if (ftw != null) parsed.fitToWidth = parseOr(ftw, 1);
                    String fth = attr(attributes, "fitToHeight");
                    if (fth != null) parsed.fitToHeight = parseOr(fth, 1);
                }
                case "printOptions" -> {
                    parsed.printGridLines = boolAttrOrNull(attributes, "gridLines");
                    parsed.printHeadings = boolAttrOrNull(attributes, "headings");
                    parsed.printHorizontalCentered = boolAttrOrNull(attributes, "horizontalCentered");
                    parsed.printVerticalCentered = boolAttrOrNull(attributes, "verticalCentered");
                }
                default -> { /* sheetPr body, dimension, sheetProtection, ...: not carried over */ }
            }
        }

        /** Builds the validation from the attributes captured at its open tag. */
        private void validationFinished() {
            if (dvAttrs == null) {
                return;
            }
            List<String> refs = new ArrayList<>();
            String sqref = dvAttrs[10];
            if (sqref != null && !sqref.isBlank()) {
                for (String part : sqref.trim().split("\\s+")) {
                    refs.add(part);
                }
            }
            int type = switch (dvAttrs[0] == null ? "" : dvAttrs[0]) {
                case "whole" -> DataValidationConstraint.ValidationType.INTEGER;
                case "decimal" -> DataValidationConstraint.ValidationType.DECIMAL;
                case "date" -> DataValidationConstraint.ValidationType.DATE;
                case "time" -> DataValidationConstraint.ValidationType.TIME;
                case "textLength" -> DataValidationConstraint.ValidationType.TEXT_LENGTH;
                case "custom" -> DataValidationConstraint.ValidationType.FORMULA;
                default -> DataValidationConstraint.ValidationType.LIST; // list/none: POI's rebuild path decides
            };
            int operator = switch (dvAttrs[1] == null ? "" : dvAttrs[1]) {
                case "notBetween" -> DataValidationConstraint.OperatorType.NOT_BETWEEN;
                case "equal" -> DataValidationConstraint.OperatorType.EQUAL;
                case "notEqual" -> DataValidationConstraint.OperatorType.NOT_EQUAL;
                case "lessThan" -> DataValidationConstraint.OperatorType.LESS_THAN;
                case "lessThanOrEqual" -> DataValidationConstraint.OperatorType.LESS_OR_EQUAL;
                case "greaterThan" -> DataValidationConstraint.OperatorType.GREATER_THAN;
                case "greaterThanOrEqual" -> DataValidationConstraint.OperatorType.GREATER_OR_EQUAL;
                default -> DataValidationConstraint.OperatorType.BETWEEN;
            };
            parsed.validations.add(new ParsedSheet.Validation(type, operator, dvFormula1, dvFormula2,
                    isTrue(dvAttrs[2]), isTrue(dvAttrs[3]), isTrue(dvAttrs[4]), isTrue(dvAttrs[5]),
                    dvAttrs[6], dvAttrs[7], dvAttrs[8], dvAttrs[9], refs));
            dvAttrs = null;
        }

        /** Finishes the current cell's <f> element: formula text + shared-formula classification. */
        private void formulaFinished() {
            String text = f.toString();
            cell.hasFormula = true;
            cell.type = CellType.FORMULA;
            if ("shared".equals(fTypeAttr) && fSiAttr != null) {
                int si = parseOr(fSiAttr, -1);
                if (!text.isEmpty()) {
                    // master: carries the concrete formula text and the shared range origin
                    int firstRow = -1;
                    int firstCol = -1;
                    if (fRefAttr != null) {
                        try {
                            CellRangeAddress range = CellRangeAddress.valueOf(fRefAttr);
                            firstRow = range.getFirstRow();
                            firstCol = range.getFirstColumn();
                        } catch (RuntimeException e) {
                            logger.debug("shared formula master with malformed ref {}: {}", fRefAttr, e.toString());
                        }
                    }
                    cell.formula = text;
                    cell.sharedIndex = si;
                    cell.sharedMaster = true;
                    cell.sharedFirstRow = firstRow;
                    cell.sharedFirstCol = firstCol;
                    ParsedSheet.CellData master = snapshotMaster();
                    parsed.sharedFormulaMasters.put(si, master);
                    if (rows != null) {
                        rows.sharedMaster(master);
                    }
                    return;
                }
                // slave: si only
                cell.sharedIndex = si;
                return;
            }
            cell.formula = text;
        }

        /** A standalone master snapshot for the shared-formula table (the cell object is reused). */
        private ParsedSheet.CellData snapshotMaster() {
            ParsedSheet.CellData m = new ParsedSheet.CellData();
            m.reset(cell.row, cell.col, cell.styleIndex);
            m.hasFormula = true;
            m.formula = cell.formula;
            m.sharedIndex = cell.sharedIndex;
            m.sharedMaster = true;
            m.sharedFirstRow = cell.sharedFirstRow;
            m.sharedFirstCol = cell.sharedFirstCol;
            return m;
        }

        /** Classifies the finished cell per its captured children (t attr + v/f/is). */
        private void cellFinished() {
            if (dvAttrs != null) {
                validationFinished(); // a malformed <dataValidation> without closing tags self-heals here
            }
            if (inlineSeen) {
                cell.type = CellType.STRING;
                cell.text = inlineText.toString();
            } else if (fSeen) {
                // formula cell: type already FORMULA; classify the cached result per the t attr
                if (vSeen) {
                    String t = cellTypeAttr == null ? "n" : cellTypeAttr;
                    switch (t) {
                        case "str" -> {
                            cell.cachedType = CellType.STRING;
                            cell.text = v.toString();
                        }
                        case "b" -> {
                            cell.cachedType = CellType.BOOLEAN;
                            String raw = v.toString();
                            cell.bool = "1".equals(raw) || "true".equalsIgnoreCase(raw);
                        }
                        case "e" -> {
                            cell.cachedType = CellType.ERROR;
                            cell.errorText = v.toString();
                        }
                        default -> {
                            cell.cachedType = CellType.NUMERIC;
                            cell.numeric = parseDoubleOr(v.toString(), 0.0);
                        }
                    }
                }
            } else if (vSeen) {
                String t = cellTypeAttr == null ? "n" : cellTypeAttr;
                switch (t) {
                    case "s" -> {
                        cell.type = CellType.STRING;
                        if (resolveStrings) {
                            cell.text = sharedString(v.toString());
                        }
                    }
                    case "str" -> { // string result without a formula element: kept as a plain string
                        cell.type = CellType.STRING;
                        cell.text = v.toString();
                    }
                    case "b" -> {
                        cell.type = CellType.BOOLEAN;
                        String raw = v.toString();
                        cell.bool = "1".equals(raw) || "true".equalsIgnoreCase(raw);
                    }
                    case "e" -> {
                        cell.type = CellType.ERROR;
                        cell.errorText = v.toString();
                    }
                    default -> {
                        cell.type = CellType.NUMERIC;
                        cell.numeric = parseDoubleOr(v.toString(), 0.0);
                    }
                }
            }
            if (cell.type != CellType.BLANK) {
                curHasData = true;
                if (cell.col + 1 > parsed.maxCol) {
                    parsed.maxCol = cell.col + 1;
                }
            }
            if (rows != null) {
                rows.cell(cell);
            }
        }

        private String sharedString(String raw) {
            if (sst == null) {
                logger.debug("cell references a shared string but the workbook has no shared-strings table");
                return "";
            }
            try {
                return sst.getEntry(Integer.parseInt(raw.trim()));
            } catch (Exception e) {
                logger.debug("could not resolve shared string {}: {}", raw, e.toString());
                return "";
            }
        }

        private static boolean isTrue(String v) {
            return "1".equals(v) || "true".equalsIgnoreCase(v);
        }

        private static int parseOr(String v, int dflt) {
            if (v == null) {
                return dflt;
            }
            try {
                return Integer.parseInt(v.trim());
            } catch (NumberFormatException e) {
                return dflt;
            }
        }

        private static double parseDoubleOr(String v, double dflt) {
            if (v == null) {
                return dflt;
            }
            try {
                return Double.parseDouble(v.trim());
            } catch (NumberFormatException e) {
                return dflt;
            }
        }

        private static Double doubleAttrOrNull(Attributes a, String name) {
            String v = attr(a, name);
            return v == null ? null : parseDoubleOr(v, Double.NaN);
        }

        private static Boolean boolAttrOrNull(Attributes a, String name) {
            String v = attr(a, name);
            return v == null ? null : isTrue(v);
        }

        /** An XML-escaped chunk for raw-captured CF blocks. */
        private static String xmlEscape(String s) {
            if (s.indexOf('&') < 0 && s.indexOf('<') < 0 && s.indexOf('>') < 0 && s.indexOf('"') < 0) {
                return s;
            }
            StringBuilder sb = new StringBuilder(s.length() + 8);
            for (int i = 0; i < s.length(); i++) {
                char c = s.charAt(i);
                switch (c) {
                    case '&' -> sb.append("&amp;");
                    case '<' -> sb.append("&lt;");
                    case '>' -> sb.append("&gt;");
                    case '"' -> sb.append("&quot;");
                    default -> sb.append(c);
                }
            }
            return sb.toString();
        }

        /** Serializes an open tag (attributes escaped) — starts a raw CF capture. */
        private static StringBuilder openTag(String name, Attributes attributes) {
            StringBuilder sb = new StringBuilder(128);
            sb.append('<').append(name);
            for (int i = 0; i < attributes.getLength(); i++) {
                sb.append(' ').append(attributes.getQName(i)).append("=\"")
                        .append(xmlEscape(attributes.getValue(i))).append('"');
            }
            return sb.append('>');
        }
    }
}
