package fan.summer.fengyu.plugin.excel;

import org.apache.poi.ss.usermodel.DataValidation;
import org.apache.poi.ss.usermodel.DataValidationConstraint;
import org.apache.poi.ss.util.CellRangeAddress;
import org.apache.poi.ss.util.CellRangeAddressList;

/**
 * Read-only adapter carrying one SAX-parsed {@code <dataValidation>} into POI's
 * {@link DataValidation} shape, so the streaming path can feed it through exactly the same
 * rebuild-and-translate code the DOM path uses
 * ({@link ExcelUtil#copyDataValidations}): the target workbook rebuilds the constraint and
 * regions, so nothing of the source workbook leaks into the output.
 *
 * <p>Instances are plain value holders; no workbook object backs them.
 */
final class ParsedDataValidation implements DataValidation {

    private final ParsedSheet.Validation parsed;
    private final CellRangeAddressList regions;
    private final Constraint constraint = new Constraint();

    ParsedDataValidation(ParsedSheet.Validation parsed) {
        this.parsed = parsed;
        this.regions = new CellRangeAddressList();
        if (parsed.sqrefs != null) {
            for (String ref : parsed.sqrefs) {
                try {
                    regions.addCellRangeAddress(CellRangeAddress.valueOf(ref));
                } catch (RuntimeException ignored) {
                    // malformed sqref member: skipped, like a DOM parse would drop it
                }
            }
        }
    }

    @Override
    public DataValidationConstraint getValidationConstraint() {
        return constraint;
    }

    @Override
    public CellRangeAddressList getRegions() {
        return regions;
    }

    @Override
    public boolean getEmptyCellAllowed() {
        return parsed.allowBlank;
    }

    @Override
    public boolean getSuppressDropDownArrow() {
        return parsed.suppressDropDownArrow;
    }

    @Override
    public boolean getShowErrorBox() {
        return parsed.showErrorBox;
    }

    @Override
    public boolean getShowPromptBox() {
        return parsed.showPromptBox;
    }

    @Override
    public String getErrorBoxTitle() {
        return parsed.errorTitle;
    }

    @Override
    public String getErrorBoxText() {
        return parsed.errorText;
    }

    @Override
    public String getPromptBoxTitle() {
        return parsed.promptTitle;
    }

    @Override
    public String getPromptBoxText() {
        return parsed.promptText;
    }

    @Override
    public void setErrorStyle(int errorStyle) {
        // read-only adapter: the target rebuilds its own validation
    }

    @Override
    public int getErrorStyle() {
        return 0; // ErrorStyle.STOP: adapters carry no error style; the target rebuild decides
    }

    @Override
    public void createErrorBox(String title, String text) {
        // read-only adapter: the target rebuilds its own validation
    }

    @Override
    public void createPromptBox(String title, String text) {
        // read-only adapter: the target rebuilds its own validation
    }

    @Override
    public void setSuppressDropDownArrow(boolean suppress) {
        // read-only adapter: the target rebuilds its own validation
    }

    @Override
    public void setShowErrorBox(boolean show) {
        // read-only adapter: the target rebuilds its own validation
    }

    @Override
    public void setShowPromptBox(boolean show) {
        // read-only adapter: the target rebuilds its own validation
    }

    @Override
    public void setEmptyCellAllowed(boolean allowed) {
        // read-only adapter: the target rebuilds its own validation
    }

    /** Constraint view of the parsed validation's type/operator/formulas. */
    private final class Constraint implements DataValidationConstraint {
        @Override
        public int getValidationType() {
            return parsed.type;
        }

        @Override
        public int getOperator() {
            return parsed.operator;
        }

        @Override
        public void setOperator(int operator) {
            // read-only adapter
        }

        @Override
        public String getFormula1() {
            return parsed.formula1;
        }

        @Override
        public String getFormula2() {
            return parsed.formula2;
        }

        @Override
        public void setFormula1(String formula1) {
            // read-only adapter
        }

        @Override
        public void setFormula2(String formula2) {
            // read-only adapter
        }

        @Override
        public String[] getExplicitListValues() {
            return null;
        }

        @Override
        public void setExplicitListValues(String[] explicitListValues) {
            // read-only adapter
        }
    }
}
