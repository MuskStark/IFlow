package fan.summer.fengyu.plugin.excel;

import org.apache.poi.openxml4j.opc.PackagePart;
import org.apache.poi.ss.usermodel.DataFormatter;
import org.apache.poi.xssf.usermodel.XSSFEvaluationWorkbook;

/**
 * Everything one streaming walk-and-write needs beyond the row data: the source reader, the
 * source sheet part (for hyperlink relationship targets), the formula shift context over the
 * sheet-name skeleton workbook, the display formatter and the shared-formula masters captured
 * by the current walk. Per-cell styles resolve through the owning target FILE's cache
 * ({@code StreamingTargetFile.stylesFor}), so several targets sharing one env stay correct.
 * Single-threaded.
 */
final class StreamingWriteEnv {

    final StreamingXlsxReader reader;
    final PackagePart sourceSheetPart;
    final String sourceSheetName;
    final ExcelUtil.ShiftContext shift;
    final DataFormatter formatter;
    final boolean date1904;
    /** Shared-formula masters seen so far in the current walk (si → master snapshot). */
    final java.util.Map<Integer, ParsedSheet.CellData> masters = new java.util.HashMap<>();

    StreamingWriteEnv(StreamingXlsxReader reader, PackagePart sourceSheetPart, String sourceSheetName,
                      XSSFEvaluationWorkbook parseWb, int srcSheetIndex,
                      DataFormatter formatter, boolean date1904) {
        this.reader = reader;
        this.sourceSheetPart = sourceSheetPart;
        this.sourceSheetName = sourceSheetName;
        this.shift = new ExcelUtil.ShiftContext(parseWb, parseWb, srcSheetIndex, sourceSheetName);
        this.formatter = formatter;
        this.date1904 = date1904;
    }
}
