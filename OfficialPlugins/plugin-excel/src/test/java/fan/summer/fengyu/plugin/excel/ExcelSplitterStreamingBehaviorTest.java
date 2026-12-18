package fan.summer.fengyu.plugin.excel;

import fan.summer.fengyu.sdk.WorkerLocale;
import org.apache.poi.hssf.usermodel.HSSFWorkbook;
import org.apache.poi.ss.usermodel.Row;
import org.apache.poi.ss.usermodel.Sheet;
import org.apache.poi.xssf.streaming.SXSSFWorkbook;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.FileOutputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.*;

/**
 * Streaming-path behaviour beyond parity: the open-target cap fails BEFORE any output is
 * written (localized), legacy .xls sources stay on the DOM path, and a mid-stream
 * cancellation leaves no partial outputs behind.
 */
class ExcelSplitterStreamingBehaviorTest {

    @TempDir
    Path tmp;

    private int savedThreshold;

    @BeforeEach
    void forceStreaming() {
        savedThreshold = ExcelSplitter.streamingThresholdRows;
        ExcelSplitter.streamingThresholdRows = 0;
    }

    @AfterEach
    void restore() {
        ExcelSplitter.streamingThresholdRows = savedThreshold;
        WorkerLocale.clear();
    }

    private Path uniqueKeyFile(String name, int rows) throws Exception {
        Path src = tmp.resolve(name);
        try (SXSSFWorkbook wb = new SXSSFWorkbook(100); var fos = Files.newOutputStream(src)) {
            var sheet = wb.createSheet("Keys");
            sheet.createRow(0).createCell(0).setCellValue("key");
            sheet.getRow(0).createCell(1).setCellValue("v");
            for (int r = 1; r <= rows; r++) {
                Row row = sheet.createRow(r);
                row.createCell(0).setCellValue("k" + r); // every row its own group
                row.createCell(1).setCellValue(r);
            }
            wb.write(fos);
            wb.dispose();
        }
        return src;
    }

    /**
     * More distinct groups than the open-target cap must fail with the localized
     * {@code ex.err.tooManyGroups} error BEFORE any output file exists (all targets would be
     * open at once, so the split is refused up front, not mid-write).
     */
    @Test
    void tooManyGroupsFailsBeforeWritingAnything() throws Exception {
        Path src = uniqueKeyFile("many.xlsx", 70); // 70 groups > the 64-target cap
        SplitConfig c = new SplitConfig();
        c.sourceFile = src;
        c.analysisResult = ExcelSplitter.analyze(src);
        c.mode = SplitConfig.SplitMode.BY_COLUMN;
        c.splitSheet = "Keys";
        c.splitColumnIndex = 0;
        c.outputDir = Files.createDirectories(tmp.resolve("out-many"));

        WorkerLocale.set("en");
        RuntimeException en = assertThrows(RuntimeException.class, () -> new ExcelSplitter(c, null).split());
        assertEquals("Splitting by this column would produce 70 files, above the 64-file limit of the streaming mode; choose another column or split by sheet first",
                en.getMessage());
        try (var files = Files.list(c.outputDir)) {
            assertEquals(0, files.count(), "a refused split must not leave any output file");
        }

        WorkerLocale.set("zh");
        RuntimeException zh = assertThrows(RuntimeException.class, () -> new ExcelSplitter(c, null).split());
        assertEquals("按该列拆分会生成 70 个文件，超过分片模式支持的上限 64 个；请换一列或先用按工作表拆分",
                zh.getMessage());

        // exactly at the cap the split succeeds (the cap is inclusive)
        Path atCap = uniqueKeyFile("atcap.xlsx", 64);
        SplitConfig ok = new SplitConfig();
        ok.sourceFile = atCap;
        ok.analysisResult = ExcelSplitter.analyze(atCap);
        ok.mode = SplitConfig.SplitMode.BY_COLUMN;
        ok.splitSheet = "Keys";
        ok.splitColumnIndex = 0;
        ok.outputDir = Files.createDirectories(tmp.resolve("out-atcap"));
        assertEquals(64, new ExcelSplitter(ok, null).split().fileCount());
    }

    /** Legacy .xls sources have no sheet XML: they keep the DOM path and still split fine. */
    @Test
    void xlsSourceStaysOnTheDomPathAndSplits() throws Exception {
        Path src = tmp.resolve("legacy.xls");
        try (HSSFWorkbook wb = new HSSFWorkbook(); FileOutputStream fos = new FileOutputStream(src.toFile())) {
            Sheet sheet = wb.createSheet("Old");
            sheet.createRow(0).createCell(0).setCellValue("dept");
            sheet.getRow(0).createCell(1).setCellValue("v");
            for (int r = 1; r <= 6; r++) {
                sheet.createRow(r).createCell(0).setCellValue(r % 2 == 0 ? "east" : "west");
                sheet.getRow(r).createCell(1).setCellValue(r);
            }
            wb.write(fos);
        }
        assertFalse(StreamingXlsxReader.supports(src), ".xls must not be classified as streamable");
        SplitConfig c = new SplitConfig();
        c.sourceFile = src;
        c.analysisResult = ExcelSplitter.analyze(src);
        c.mode = SplitConfig.SplitMode.BY_COLUMN;
        c.splitSheet = "Old";
        c.splitColumnIndex = 0;
        c.outputDir = Files.createDirectories(tmp.resolve("out-xls"));
        var res = new ExcelSplitter(c, null).split();
        assertEquals(2, res.fileCount());
        assertEquals(List.of("legacy_east.xlsx", "legacy_west.xlsx"),
                res.outputFiles().stream().map(p -> p.getFileName().toString()).sorted().toList());
    }

    /** A cancel probe tripping mid-walk aborts the split and removes every planned output. */
    @Test
    void midStreamCancellationLeavesNoPartialOutputs() throws Exception {
        Path src = uniqueKeyFile("cancel.xlsx", 500);
        SplitConfig c = new SplitConfig();
        c.sourceFile = src;
        c.analysisResult = ExcelSplitter.analyze(src);
        c.mode = SplitConfig.SplitMode.BY_COLUMN;
        c.splitSheet = "Keys";
        c.splitColumnIndex = 0;
        c.outputDir = Files.createDirectories(tmp.resolve("out-cancel"));

        AtomicInteger rows = new AtomicInteger();
        ExcelSplitter.SplitCancelled cancelled = assertThrows(ExcelSplitter.SplitCancelled.class,
                () -> new ExcelSplitter(c, null, () -> rows.incrementAndGet() > 200).split());
        // the walk's cooperative checkpoint keeps the InterruptedException as the cause
        assertInstanceOf(InterruptedException.class, cancelled.getCause());
        try (var files = Files.list(c.outputDir)) {
            assertEquals(0, files.count(), "a cancelled split must not leave partial outputs");
        }
    }
}
