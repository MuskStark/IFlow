package fan.summer.fengyu.plugin.excel;

import org.apache.poi.ss.util.CellRangeAddress;

import java.util.ArrayList;
import java.util.List;

/**
 * Model of one source worksheet as captured by the streaming SAX walk: the sheet-level
 * artefacts that live outside {@code <sheetData>} (column definitions, views, merges,
 * conditional formatting, data validations, hyperlinks, autofilter, print setup) plus the
 * per-cell {@link CellData} passed to the walk's {@link RowHandler}.
 *
 * <p>Everything here is a plain value snapshot: the DOM of the source is never built, so
 * instances stay small and, once filled, immutable. Conditional formatting blocks are kept
 * as their raw XML (they are re-parsed into POI CT beans by the target-side writer so the
 * CT copy + dxf re-registration can run exactly like the DOM path's).
 */
final class ParsedSheet {

    // ---- sheetFormatPr ----
    Double defaultRowHeight;   // points, when the attribute was present
    Double defaultColWidth;    // characters, when the attribute was present

    // ---- sheetPr / pageSetUpPr ----
    boolean fitToPage;

    // ---- sheetViews ----
    Integer zoomScale;
    Integer zoomScaleNormal;
    boolean paneSeen;          // a <pane> element was present
    int paneXSplit;            // columns frozen (XML xSplit)
    int paneYSplit;            // rows frozen (XML ySplit)
    String paneState;

    // ---- cols ----
    final List<ColDef> cols = new ArrayList<>();

    // ---- after sheetData ----
    final List<CellRangeAddress> merges = new ArrayList<>();
    final List<String> conditionalFormattingXml = new ArrayList<>();
    final List<Validation> validations = new ArrayList<>();
    final List<Hyperlink> hyperlinks = new ArrayList<>();
    String autoFilterRef;

    // ---- print ----
    Double marginLeft, marginRight, marginTop, marginBottom, marginHeader, marginFooter;
    Integer paperSize, pageScale, fitToWidth, fitToHeight;
    String orientation;
    Boolean printGridLines, printHeadings, printHorizontalCentered, printVerticalCentered;

    /** Widest column index seen in the row data, plus one (the DOM path's maxCol for width copying). */
    int maxCol;

    /**
     * Shared-formula masters seen during the walk, keyed by their {@code si} index: the master
     * cell's snapshot with its concrete formula text and shared-range origin. Filled as the
     * walk progresses, so slave cells resolving during the same walk see their master.
     */
    final java.util.Map<Integer, CellData> sharedFormulaMasters = new java.util.LinkedHashMap<>();

    /** One {@code <col>} element: {@code [min..max]} columns (1-based, inclusive), width in characters. */
    static final class ColDef {
        final int min;
        final int max;
        final double width;    // -1 when the element carries no width attribute
        final boolean hidden;

        ColDef(int min, int max, double width, boolean hidden) {
            this.min = min;
            this.max = max;
            this.width = width;
            this.hidden = hidden;
        }
    }

    /** One {@code <hyperlink>} element: the anchored cell/range and its target. */
    static final class Hyperlink {
        final String ref;
        final String relId;      // r:id of an external relationship, or null
        final String location;   // internal location target, or null

        Hyperlink(String ref, String relId, String location) {
            this.ref = ref;
            this.relId = relId;
            this.location = location;
        }
    }

    /** One {@code <dataValidation>} element, mapped onto the POI constraint vocabulary. */
    static final class Validation {
        final int type;        // POI DataValidationConstraint.ValidationType value
        final int operator;    // POI DataValidationConstraint.OperatorType value
        final String formula1;
        final String formula2;
        final boolean allowBlank;
        final boolean showErrorBox;
        final boolean showPromptBox;
        final boolean suppressDropDownArrow;
        final String errorTitle, errorText, promptTitle, promptText;
        final List<String> sqrefs;

        Validation(int type, int operator, String formula1, String formula2,
                   boolean allowBlank, boolean showErrorBox, boolean showPromptBox,
                   boolean suppressDropDownArrow,
                   String errorTitle, String errorText, String promptTitle, String promptText,
                   List<String> sqrefs) {
            this.type = type;
            this.operator = operator;
            this.formula1 = formula1;
            this.formula2 = formula2;
            this.allowBlank = allowBlank;
            this.showErrorBox = showErrorBox;
            this.showPromptBox = showPromptBox;
            this.suppressDropDownArrow = suppressDropDownArrow;
            this.errorTitle = errorTitle;
            this.errorText = errorText;
            this.promptTitle = promptTitle;
            this.promptText = promptText;
            this.sqrefs = sqrefs;
        }
    }

    /**
     * One cell as captured by the walk. The handler reuses ONE instance per walk and hands
     * it to {@link RowHandler#cell} — handlers must consume it before the next cell callback.
     */
    static final class CellData {
        int row;
        int col;
        int styleIndex;    // the raw s attribute, 0 when absent

        /** Effective value type: NUMERIC, STRING, BOOLEAN, ERROR, FORMULA or BLANK. */
        org.apache.poi.ss.usermodel.CellType type;
        /** For FORMULA cells: the cached result type (NUMERIC/STRING/BOOLEAN/ERROR/BLANK). */
        org.apache.poi.ss.usermodel.CellType cachedType;

        double numeric;
        String text;       // STRING text, or the cached string of a FORMULA
        boolean bool;
        String errorText;

        boolean hasFormula;
        String formula;    // concrete text (non-shared), or the master text (shared master)
        int sharedIndex = -1;
        int sharedFirstRow = -1;   // master cells only: origin of the shared range
        int sharedFirstCol = -1;
        boolean sharedMaster;

        void reset(int row, int col, int styleIndex) {
            this.row = row;
            this.col = col;
            this.styleIndex = styleIndex;
            type = org.apache.poi.ss.usermodel.CellType.BLANK;
            cachedType = org.apache.poi.ss.usermodel.CellType.BLANK;
            numeric = 0.0;
            text = null;
            bool = false;
            errorText = null;
            hasFormula = false;
            formula = null;
            sharedIndex = -1;
            sharedFirstRow = -1;
            sharedFirstCol = -1;
            sharedMaster = false;
        }

        /** A standalone copy — the walk handler reuses ONE instance, so buffering rows copies. */
        CellData copy() {
            CellData c = new CellData();
            c.row = row;
            c.col = col;
            c.styleIndex = styleIndex;
            c.type = type;
            c.cachedType = cachedType;
            c.numeric = numeric;
            c.text = text;
            c.bool = bool;
            c.errorText = errorText;
            c.hasFormula = hasFormula;
            c.formula = formula;
            c.sharedIndex = sharedIndex;
            c.sharedFirstRow = sharedFirstRow;
            c.sharedFirstCol = sharedFirstCol;
            c.sharedMaster = sharedMaster;
            return c;
        }
    }

    /** Row/cell callbacks of a sheet walk. Single-threaded; one walk per handler instance. */
    interface RowHandler {
        /**
         * A {@code <row>} element was opened. {@code heightPoints} is the row's ht attribute
         * or {@code NaN} when absent (the target then uses its default row height).
         */
        void rowStart(int sourceRow, double heightPoints, boolean customHeight, boolean hidden);

        /** One captured cell (a reused instance — consume before the next callback). */
        void cell(CellData cell);

        /** The {@code <row>} element was closed. */
        void rowEnd(int sourceRow, boolean hasData);

        /**
         * A shared-formula master ({@code <f t="shared" si=..>text</f>}) was captured, as a
         * standalone snapshot. Masters precede their slaves in document order, so slaves
         * resolving later in the same walk can read their master from here.
         */
        default void sharedMaster(CellData master) {
            // only write-mode handlers resolve shared formulas
        }
    }
}
