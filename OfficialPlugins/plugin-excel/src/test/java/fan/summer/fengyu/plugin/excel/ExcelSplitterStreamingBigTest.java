package fan.summer.fengyu.plugin.excel;

import org.apache.poi.ss.usermodel.CellStyle;
import org.apache.poi.ss.usermodel.DataFormat;
import org.apache.poi.ss.usermodel.FillPatternType;
import org.apache.poi.ss.usermodel.Font;
import org.apache.poi.ss.usermodel.IndexedColors;
import org.apache.poi.ss.usermodel.Row;
import org.apache.poi.xssf.streaming.SXSSFWorkbook;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

import static org.junit.jupiter.api.Assertions.*;

/**
 * The memory proof for the streaming ("sharded") split path: a 600,000-row x 3-column styled
 * sheet (fixture itself generated with SXSSF, never DOM) splits by a two-value column under a
 * 1 GB heap, and a sampler thread asserts the peak USED heap stays far below the heap cap —
 * the DOM path needs ~5.7 KB per row for the same sheet (~3.4 GB) and could not run here.
 *
 * <p>SLOW (minutes): gated behind {@code -Dfengyu.excel.bigTest=true} so the default suite
 * stays fast. Run with {@code -DargLine=-Xmx1g}.
 */
class ExcelSplitterStreamingBigTest {

    private static final int ROWS = 600_000;

    @TempDir
    Path tmp;

    @Test
    @EnabledIfSystemProperty(named = "fengyu.excel.bigTest", matches = "true")
    void bigSheetSplitsThroughTheStreamingPathUnderAOneGigHeap() throws Exception {
        Runtime rt = Runtime.getRuntime();
        System.out.printf("[big-test] heap cap: %.0f MB%n", rt.maxMemory() / 1048576.0);

        Path src = tmp.resolve("big.xlsx");
        long genStart = System.nanoTime();
        buildBigFixture(src);
        System.out.printf("[big-test] fixture: %.1f MB in %.1f s%n",
                Files.size(src) / 1048576.0, (System.nanoTime() - genStart) / 1e9);

        // peak used-heap sampler, stopped when the split finishes
        AtomicBoolean done = new AtomicBoolean(false);
        AtomicLong peakUsed = new AtomicLong();
        Thread sampler = new Thread(() -> {
            long peak = 0;
            while (!done.get()) {
                long used = rt.totalMemory() - rt.freeMemory();
                if (used > peak) {
                    peak = used;
                    peakUsed.set(peak);
                }
                try {
                    Thread.sleep(50);
                } catch (InterruptedException e) {
                    return;
                }
            }
        });
        sampler.setDaemon(true);
        sampler.start();

        Path outDir = Files.createDirectories(tmp.resolve("out"));
        SplitConfig c = new SplitConfig();
        c.sourceFile = src;
        c.analysisResult = ExcelSplitter.analyze(src);
        c.mode = SplitConfig.SplitMode.BY_COLUMN;
        c.splitSheet = "Big";
        c.splitColumnIndex = 0;
        c.outputDir = outDir;

        long splitStart = System.nanoTime();
        try {
            ExcelSplitter.SplitResult result = new ExcelSplitter(c, null).split();
            assertEquals(2, result.fileCount());

            assertTrue(Files.exists(outDir.resolve("big_east.xlsx")), "east shard missing");
            assertTrue(Files.exists(outDir.resolve("big_west.xlsx")), "west shard missing");
            for (String shard : List.of("big_east.xlsx", "big_west.xlsx")) {
                Path shardPath = outDir.resolve(shard);
                // verify compactness and row count WITHOUT building a DOM of the shard
                try (StreamingXlsxReader reader = new StreamingXlsxReader(shardPath)) {
                    assertEquals(ROWS / 2, reader.countDataRows("Big", 1),
                            shard + " real data rows");
                }
                System.out.printf("[big-test] shard %s: %.1f MB%n", shard, Files.size(shardPath) / 1048576.0);
            }
        } finally {
            done.set(true);
            sampler.join(2000);
        }

        double seconds = (System.nanoTime() - splitStart) / 1e9;
        double peakMb = peakUsed.get() / 1048576.0;
        System.out.printf("[big-test] split: %.1f s, peak used heap: %.0f MB (cap %.0f MB)%n",
                seconds, peakMb, rt.maxMemory() / 1048576.0);
        assertTrue(peakMb < 700.0,
                "peak used heap " + peakMb + " MB must stay well under the 1 GB heap cap");
    }

    /** 600k rows x 3 columns with a styled header and per-column styles, via SXSSF. */
    private static void buildBigFixture(Path file) throws Exception {
        try (SXSSFWorkbook wb = new SXSSFWorkbook(100);
             var fos = Files.newOutputStream(file)) {
            Font headerFont = wb.createFont();
            headerFont.setBold(true);
            headerFont.setColor(IndexedColors.WHITE.getIndex());
            CellStyle headerStyle = wb.createCellStyle();
            headerStyle.setFont(headerFont);
            headerStyle.setFillForegroundColor(IndexedColors.DARK_BLUE.getIndex());
            headerStyle.setFillPattern(FillPatternType.SOLID_FOREGROUND);
            DataFormat fmt = wb.createDataFormat();
            CellStyle amountStyle = wb.createCellStyle();
            amountStyle.setDataFormat(fmt.getFormat("0.00"));
            CellStyle dateStyle = wb.createCellStyle();
            dateStyle.setDataFormat(fmt.getFormat("yyyy-mm-dd"));

            var sheet = wb.createSheet("Big");
            Row header = sheet.createRow(0);
            String[] heads = {"region", "amount", "when"};
            for (int cc = 0; cc < heads.length; cc++) {
                header.createCell(cc).setCellValue(heads[cc]);
                header.getCell(cc).setCellStyle(headerStyle);
            }
            for (int r = 1; r <= ROWS; r++) {
                Row row = sheet.createRow(r);
                row.createCell(0).setCellValue(r % 2 == 0 ? "east" : "west");
                row.createCell(1).setCellValue(r * 0.5);
                row.getCell(1).setCellStyle(amountStyle);
                row.createCell(2).setCellValue((double) r + 43831.0); // date serial, date-formatted
                row.getCell(2).setCellStyle(dateStyle);
            }
            wb.write(fos);
        }
    }
}
