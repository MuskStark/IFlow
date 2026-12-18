package fan.summer.fengyu.plugin.excel;

import fan.summer.fengyu.sdk.PluginMessages;
import org.apache.poi.ss.usermodel.Cell;

import org.apache.poi.ss.usermodel.ConditionalFormatting;
import org.apache.poi.ss.usermodel.DataFormatter;
import org.apache.poi.ss.usermodel.DataValidation;
import org.apache.poi.ss.usermodel.Row;
import org.apache.poi.ss.usermodel.Sheet;
import org.apache.poi.ss.usermodel.Workbook;
import org.apache.poi.ss.usermodel.WorkbookFactory;
import org.apache.poi.xssf.usermodel.XSSFWorkbook;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;
import java.util.concurrent.ForkJoinPool;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BiConsumer;
import java.util.function.Supplier;
import java.util.stream.Collectors;

/**
 * Core Excel splitting engine that performs file analysis and three split modes
 * ({@link SplitConfig.SplitMode#BY_SHEET}, {@link SplitConfig.SplitMode#BY_COLUMN},
 * {@link SplitConfig.SplitMode#COMPLEX}).
 *
 * <p>An {@link ExcelSplitter} instance is constructed with a {@link SplitConfig} containing
 * all parameters (source file, mode, output directory, etc.) and a progress callback. The
 * {@link #split()} method executes synchronously on the calling thread; callers should
 * typically invoke it on a background thread.
 *
 * <p>Analysis (reading headers from all sheets) is provided as a static method so the UI
 * layer can populate the configuration before the user commits to a split.
 *
 * @since 3.0.0
 * @see SplitConfig
 */
public class ExcelSplitter {

    private static final Logger logger = LoggerFactory.getLogger(ExcelSplitter.class);

    /**
     * Localized message resolver for split progress log messages, resolved once per instance from
     * this plugin's {@code i18n/messages[_zh].properties}. A field rather than a constructor param
     * so existing callers (and tests) keep working unchanged.
     */
    final PluginMessages msgs = PluginMessages.forClassLoader(PluginMessages.DEFAULT_BASE_NAME, ExcelSplitter.class);

    /**
     * Real-data-row threshold above which a sheet splits through the streaming ("sharded")
     * path: bounded-memory SAX read + SXSSF write. Sheets at or below the threshold keep the
     * DOM path, which preserves strictly more (comments, rich-text runs). Package-visible so
     * tests can force either path.
     */
    static final int STREAMING_THRESHOLD_ROWS = 200_000;

    /** Test override of {@link #STREAMING_THRESHOLD_ROWS} ({@code 0} forces the streaming path). */
    static int streamingThresholdRows = STREAMING_THRESHOLD_ROWS;

    /**
     * Result of a split operation, containing the number of output files produced and
     * the absolute paths of those files.
     *
     * @param fileCount  total output file count
     * @param outputFiles ordered list of output file paths
     */
    public record SplitResult(int fileCount, List<Path> outputFiles) {}

    final SplitConfig config;
    final BiConsumer<Double, String> progress;
    final Supplier<Boolean> shouldCancel;

    /**
     * Creates a new splitter for the given configuration and progress callback.
     *
     * @param config   split configuration (must not be null)
     * @param progress callback invoked repeatedly with (0.0–1.0 progress, status message);
     *                 may be null
     * @throws NullPointerException if config is null
     */
    public ExcelSplitter(SplitConfig config, BiConsumer<Double, String> progress) {
        this(config, progress, null);
    }

    /**
     * Creates a new splitter with an optional cooperative-cancel probe.
     *
     * <p>When {@code shouldCancel} returns {@code true} the split aborts by throwing
     * {@link InterruptedException} at the next checkpoint (between sheets, between column groups,
     * between complex-split entries). This lets a job-mode caller ({@code split_start} /
     * {@code excel_execute_start}) wire a {@code Jobs.Cancellable} into the engine without the
     * engine depending on the SDK. The synchronous RPC path passes {@code null}.
     *
     * @param config        split configuration (must not be null)
     * @param progress      callback invoked repeatedly with (0.0–1.0 progress, status message);
     *                      may be null
     * @param shouldCancel  returns {@code true} to request cooperative cancellation; may be null
     * @throws NullPointerException if config is null
     * @since 4.0.0
     */
    public ExcelSplitter(SplitConfig config, BiConsumer<Double, String> progress, Supplier<Boolean> shouldCancel) {
        this.config = Objects.requireNonNull(config);
        this.progress = progress;
        this.shouldCancel = shouldCancel;
    }

    /**
     * Reads all sheets of the given Excel file and returns the header row of each sheet
     * as a map of column index to header string.
     *
     * <p>OOXML files (.xlsx/.xlsm) are read with the streaming (SAX) twin of the DOM walk —
     * bounded memory, so analyzing a sheet with hundreds of thousands of rows never builds
     * the worksheet DOM; the returned map is identical to the DOM walk's (same
     * {@code cell.toString().trim()} display semantics, verified by the split parity tests).
     * Legacy .xls files keep the DOM read.
     *
     * <p>This method is static and thread-safe; it may be called from a background thread.
     *
     * @param file the path to the Excel file (.xls or .xlsx)
     * @return an ordered map keyed by sheet name; each value maps zero-based column index
     *         to the trimmed header string found in row 0
     * @throws Exception if the file cannot be opened or read (IOException, POI exception)
     */
    public static Map<String, Map<Integer, String>> analyze(Path file) throws Exception {
        if (StreamingXlsxReader.supports(file)) {
            return StreamingXlsxReader.analyze(file);
        }
        return analyzeDom(file);
    }

    /** The original full-DOM analyze, kept as the .xls path and the streaming parity reference. */
    static Map<String, Map<Integer, String>> analyzeDom(Path file) throws Exception {
        Map<String, Map<Integer, String>> result = new LinkedHashMap<>();
        try (Workbook workbook = WorkbookFactory.create(file.toFile(), null, true)) {
            for (int i = 0; i < workbook.getNumberOfSheets(); i++) {
                Sheet sheet = workbook.getSheetAt(i);
                Map<Integer, String> headers = new LinkedHashMap<>();
                Row headerRow = sheet.getRow(0);
                if (headerRow != null) {
                    for (int c = headerRow.getFirstCellNum(); c < headerRow.getLastCellNum(); c++) {
                        var cell = headerRow.getCell(c);
                        if (cell != null) {
                            headers.put(c, cell.toString().trim());
                        }
                    }
                }
                result.put(sheet.getSheetName(), headers);
            }
        }
        return result;
    }

    /**
     * Executes the configured split operation and returns the result.
     *
     * <p>This method blocks until all output files are written. The current thread
     * should therefore be a background thread to avoid freezing the UI.
     *
     * <p>Sheets above {@link #STREAMING_THRESHOLD_ROWS} real data rows split through the
     * streaming path ({@link StreamingSplitter}) with bounded memory; everything else keeps
     * the DOM path. Same RPC contract, same file naming, same grouping keys, same compact
     * layout either way.
     *
     * @return a {@link SplitResult} containing the file count and output paths
     * @throws Exception if the split fails (file access, etc.)
     */
    public SplitResult split() throws Exception {
        onProgress(0.0, msgs.format("ex.progress.starting"));
        if (StreamingSplitter.shouldStream(config)) {
            return new StreamingSplitter(this).splitByMode();
        }
        return switch (config.mode) {
            case BY_SHEET  -> splitBySheet();
            case BY_COLUMN -> splitByColumn();
            case COMPLEX   -> complexSplit();
        };
    }

    void onProgress(double pct, String msg) {
        if (progress != null) progress.accept(pct, msg);
    }

    /**
     * Cooperative cancel checkpoint. Throws {@link InterruptedException} (treated as cancellation
     * by the job wrapper) if {@code shouldCancel} is wired and reports {@code true}. No-op when
     * the splitter was constructed without a cancel probe (synchronous RPC path).
     */
    void checkCancelled() throws InterruptedException {
        if (shouldCancel != null && Boolean.TRUE.equals(shouldCancel.get())) {
            throw new InterruptedException("split cancelled");
        }
    }

    /** {@link #checkCancelled()} for use inside stream lambdas, which cannot throw checked exceptions. */
    void checkCancelledUnchecked() {
        try {
            checkCancelled();
        } catch (InterruptedException e) {
            throw new SplitCancelled(e);
        }
    }

    /**
     * A cancellation surfacing through a context that cannot throw checked exceptions (the
     * parallel DOM writers, the streaming SAX walk). Carries the original
     * {@link InterruptedException} as its cause, so job-side cancellation handling that looks
     * for it keeps working; being a distinct type, the streaming reader can rethrow it intact
     * even when the XML parser wraps listener failures.
     */
    static final class SplitCancelled extends RuntimeException {
        SplitCancelled(InterruptedException cause) {
            super(cause);
        }
    }

    /**
     * Resolves {@code fileName} under the configured output directory and defensively verifies
     * the normalized result stays inside it. Split keys are cell values sanitized into filename
     * segments, so escaping should be impossible — this containment check is the second line
     * of defence against a regression in the sanitization.
     */
    Path resolveOutput(String fileName) {
        Path dir = config.outputDir.normalize();
        Path out = dir.resolve(fileName).normalize();
        if (!out.startsWith(dir)) {
            throw new RuntimeException(msgs.format("ex.err.outputOutsideDir", fileName));
        }
        return out;
    }

    /**
     * Bookkeeping of a split's planned output paths, so a failed or cancelled run can remove
     * every file the split created — successfully written outputs AND files abandoned mid-write
     * when the failure hit (an interrupted writer's partial file never reaches the caller's
     * completed-files list). Paths that already existed before the split are never deleted: the
     * split does not own them.
     */
    static final class OutputPlan {
        private final Set<Path> planned = new LinkedHashSet<>();
        private final Set<Path> preExisting = new HashSet<>();

        /** Registers a planned output path, snapshotting whether it already exists. */
        void add(Path p) {
            if (!planned.add(p)) return; // already planned (e.g. two keys sanitize to one name)
            if (Files.exists(p)) preExisting.add(p);
        }

        /** Best-effort removal of planned outputs this split created; deletion failures are
         *  logged and swallowed (the original error wins). */
        void deleteCreated() {
            for (Path p : planned) {
                if (preExisting.contains(p)) continue;
                try {
                    Files.deleteIfExists(p);
                } catch (Exception e) {
                    logger.warn("could not delete partial output {}: {}", p, e.toString());
                }
            }
        }
    }

    /**
     * Opens a read-only POI view of the source file. Every mode now produces its outputs by
     * copying rows out of such a view (one open per split), so per-cell styles, merged
     * regions, freeze panes, dropdowns and conditional formatting survive the split. The
     * view itself is never mutated: writers only read from it and write into their own
     * per-output workbooks.
     */
    private Workbook openSourceReadOnly() throws IOException {
        return WorkbookFactory.create(config.sourceFile.toFile(), null, true);
    }

    /**
     * Writes one split output: a fresh XSSF workbook holding a format-preserving copy of the
     * selected source rows, flushed to disk once. The {@code dataRows}/{@code validations}/
     * {@code conditionalFormattings} contracts are documented on
     * {@link ExcelUtil#copySplitSheet}. I/O failures surface as {@link UncheckedIOException}
     * so the BY_COLUMN parallel writers (which cannot throw checked exceptions) can use this
     * unchanged; the surrounding split catches any exception and cleans up planned outputs.
     */
    private static void writeSplitOutput(Sheet srcSheet, String sheetName, Path out,
                                         int headerEndRow, Collection<Integer> dataRows,
                                         List<? extends DataValidation> validations,
                                         List<ConditionalFormatting> conditionalFormattings) {
        try (XSSFWorkbook tgtWb = new XSSFWorkbook()) {
            ExcelUtil.copySplitSheet(srcSheet, tgtWb, sheetName, headerEndRow, dataRows,
                    validations, conditionalFormattings);
            try (FileOutputStream fos = new FileOutputStream(out.toFile())) {
                tgtWb.write(fos);
            }
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }

    /**
     * Same data-row cap the Fesod listener enforced ({@link NoModelDataListener#MAX_ROWS}),
     * applied to the sheet's real data-row count so huge sheets still fail loudly with the
     * localized limit error instead of exhausting memory on the read-only source view.
     */
    private void checkRowLimit(Sheet sheet, int headerRows) {
        checkRowLimit(sheet, headerRows, NoModelDataListener.MAX_ROWS);
    }

    /**
     * Fails with the localized limit error when the sheet's real data rows exceed
     * {@code maxRows}. The count uses exactly the predicate the copier applies when it skips
     * rows ({@link ExcelUtil#rowHasData}): {@code getLastRowNum()} is the POSITION of the last
     * row, not a row count — a stray styled/blank cell far below the data (a touched-but-empty
     * region, a stale used range) can make it report hundreds of thousands of rows for a sheet
     * with a few thousand real ones, so deriving the count from it wrongly failed legitimate
     * sheets with the bogus limit error. Rows are visited via {@code rowIterator()}, which
     * yields only the rows physically present in the file, so the walk is proportional to the
     * real row count (not the used range) and allocates nothing per visited row.
     * The injectable cap + package visibility exist so tests can exercise the failure
     * without materialising half a million rows.
     */
    void checkRowLimit(Sheet sheet, int headerRows, int maxRows) {
        long dataRows = 0;
        for (Iterator<Row> it = sheet.rowIterator(); it.hasNext(); ) {
            Row row = it.next();
            if (row.getRowNum() >= headerRows && ExcelUtil.rowHasData(row)) {
                dataRows++;
            }
        }
        if (dataRows > maxRows) {
            throw new IllegalStateException(msgs.format("ex.err.rowLimitExceeded", dataRows, maxRows));
        }
    }

    /**
     * The grouping key of one POI cell, mirroring what the previous Fesod read delivered:
     * no-model rows carry each cell's Excel-display string (numbers and dates rendered through
     * their data format), so the normalized keys — and therefore the output file names — stay
     * the same shape as before the switch to POI. Booleans keep their lowercase form; blank or
     * missing cells map to {@code null}, which {@link ExcelUtil#normalizeOrInvalid} turns into
     * "INVALID", exactly like the previous map-lookup miss. Main-thread only (planning);
     * {@link DataFormatter} is not shared across the parallel writers.
     */
    private static final DataFormatter CELL_FORMATTER = new DataFormatter();

    private static String splitKeyValue(Cell cell) {
        if (cell == null) {
            return null;
        }
        return switch (cell.getCellType()) {
            case STRING -> cell.getStringCellValue();
            case BOOLEAN -> String.valueOf(cell.getBooleanCellValue());
            case NUMERIC, FORMULA, ERROR -> CELL_FORMATTER.formatCellValue(cell);
            default -> null; // BLANK: grouping key "INVALID", matching the previous read
        };
    }

    private SplitResult splitBySheet() throws Exception {
        List<String> sheets = (config.selectedSheets != null && !config.selectedSheets.isEmpty())
                ? config.selectedSheets
                : new ArrayList<>(config.analysisResult.keySet());

        logger.info("Split by sheet | file={}, sheets={}", config.sourceFile.getFileName(), sheets.size());

        List<Path> outputs = new ArrayList<>();
        OutputPlan plan = new OutputPlan();
        // One read-only source view for the whole split; every output is a verbatim POI copy
        // (styles, merges, freeze panes, dropdowns, conditional formatting ride along), so
        // there is no post-processing pass at all.
        try (Workbook srcWb = openSourceReadOnly()) {
            for (int i = 0; i < sheets.size(); i++) {
                String sheetName = sheets.get(i);
                checkCancelled();
                Map<Integer, String> headerMap = config.analysisResult.get(sheetName);
                if (headerMap == null) {
                    // Stale selection (e.g. the sheet list outlived a re-analyze): fail with a
                    // clear localized error instead of producing an output with wrong content.
                    throw new RuntimeException(msgs.format("ex.err.unknownSheet", sheetName));
                }
                Sheet srcSheet = srcWb.getSheet(sheetName);
                if (srcSheet == null) {
                    throw new RuntimeException(msgs.format("ex.err.unknownSheet", sheetName));
                }
                onProgress((double) i / sheets.size(), msgs.format("ex.progress.processingSheet", sheetName));
                checkRowLimit(srcSheet, 1); // the analyzed header row is row 0

                Path out = resolveOutput(outputFileName(sheetName));
                plan.add(out);
                // Whole sheet: header row 0, then every non-empty row packed contiguously
                // from row 1 — the compact layout the previous Fesod writer produced.
                writeSplitOutput(srcSheet, sheetName, out, 0, null,
                        ExcelUtil.extractValidations(srcSheet),
                        ExcelUtil.extractConditionalFormattings(srcSheet));

                outputs.add(out);
            }
        } catch (Exception e) {
            // A failed/cancelled run must not leave partial outputs that look complete.
            plan.deleteCreated();
            throw e;
        }

        onProgress(1.0, msgs.format("ex.progress.done"));
        logger.info("Split by sheet completed | files={}", outputs.size());
        return new SplitResult(outputs.size(), outputs);
    }

    private SplitResult splitByColumn() throws Exception {
        String sheetName = config.splitSheet;
        int colIdx = config.splitColumnIndex;
        Map<Integer, String> headerMap = config.analysisResult.get(sheetName);
        if (headerMap == null) {
            // Stale selection (e.g. the sheet name outlived a re-analyze): fail with a clear
            // localized error instead of silently producing an empty output.
            throw new RuntimeException(msgs.format("ex.err.unknownSheet", sheetName));
        }

        logger.info("Split by column | file={}, sheet={}, colIdx={}", config.sourceFile.getFileName(), sheetName, colIdx);

        try (Workbook srcWb = openSourceReadOnly()) {
            Sheet srcSheet = srcWb.getSheet(sheetName);
            if (srcSheet == null) {
                throw new RuntimeException(msgs.format("ex.err.unknownSheet", sheetName));
            }
            checkRowLimit(srcSheet, 1); // the analyzed header row is row 0

            // Group source row indexes by the split column's normalized display value. Each
            // group's rows are then written contiguously right after the header region — the
            // compact layout the previous Fesod writer produced — and every row-position-
            // dependent artefact (merges, formulas, validations, conditional formatting,
            // autofilter, comment anchors) is translated onto that layout by copySplitSheet.
            Map<Object, List<Integer>> groups = new LinkedHashMap<>();
            for (int r = 1; r <= srcSheet.getLastRowNum(); r++) {
                Row row = srcSheet.getRow(r);
                if (row == null || !ExcelUtil.rowHasData(row)) {
                    continue; // the Fesod read never delivered fully empty rows either
                }
                groups.computeIfAbsent(ExcelUtil.normalizeOrInvalid(splitKeyValue(row.getCell(colIdx))),
                        k -> new ArrayList<>()).add(r);
            }

            // Plan every output path BEFORE any write: on failure the cleanup must also remove
            // files abandoned mid-write by an interrupted sibling writer (which never reach
            // `outputs`), while never touching files that pre-date this split.
            Map<Object, Path> plannedByKey = new LinkedHashMap<>();
            OutputPlan plan = new OutputPlan();
            for (Object key : groups.keySet()) {
                String suffix = FileNameUtil.getFileName(config.sourceFile.getFileName().toString())
                        + "_" + FileNameUtil.sanitizeSegment(key.toString());
                Path out = resolveOutput(outputFileName(suffix));
                plannedByKey.put(key, out);
                plan.add(out);
            }

            int total = groups.size();
            AtomicInteger current = new AtomicInteger(0);
            List<Path> outputs = Collections.synchronizedList(new ArrayList<>());
            // Per-sheet artefacts are snapshot HERE, on the planning thread, before the parallel
            // writers start: the writers then only read those snapshots and the shared
            // read-only source view, while every mutable structure (workbook, styles table,
            // style cache) is owned by exactly one writer.
            List<? extends DataValidation> validations = ExcelUtil.extractValidations(srcSheet);
            List<ConditionalFormatting> conditionalFormattings =
                    ExcelUtil.extractConditionalFormattings(srcSheet);

            // HSSF (.xls) sources keep lazily-built shared state on read (HSSFWorkbook.fonts,
            // the record-stream position InternalWorkbook.getExFormatAt walks) and corrupt
            // under concurrent reads — their writers run one at a time. Correctness beats speed.
            int threads = srcWb instanceof org.apache.poi.hssf.usermodel.HSSFWorkbook
                    ? 1
                    : Math.min(4, Math.max(1, Runtime.getRuntime().availableProcessors() - 1));
            ForkJoinPool pool = new ForkJoinPool(threads);
            checkCancelled();
            try {
                pool.submit(() ->
                    groups.entrySet().parallelStream().forEach(e -> {
                        // Cooperative checkpoint inside the write loop so a cancel is honoured
                        // per group, not only once for the whole parallel phase.
                        checkCancelledUnchecked();
                        Object key = e.getKey();
                        Path out = plannedByKey.get(key);
                        writeSplitOutput(srcSheet, sheetName, out, 0, e.getValue(),
                                validations, conditionalFormattings);
                        outputs.add(out);
                        int n = current.incrementAndGet();
                        onProgress((double) n / total, msgs.format("ex.progress.writing", key));
                    })
                ).get();
            } catch (Exception e) {
                // A failed/cancelled run must not leave completed partial outputs: stop sibling
                // writers still in flight (an interrupted writer abandons a partial file that
                // never reaches `outputs`), wait for the pool to quiesce, then remove every
                // planned output this split created (best-effort).
                pool.shutdownNow();
                try {
                    pool.awaitTermination(5, TimeUnit.SECONDS);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                }
                plan.deleteCreated();
                throw e;
            } finally {
                pool.shutdown();
            }

            onProgress(1.0, msgs.format("ex.progress.done"));
            logger.info("Split by column completed | groups={}", total);
            return new SplitResult(outputs.size(), outputs);
        }
    }

    private SplitResult complexSplit() throws Exception {
        List<ComplexSplitEntry> splitConfigs = config.complexEntries;
        if (splitConfigs == null || splitConfigs.isEmpty()) {
            throw new RuntimeException(msgs.format("ex.err.noComplexEntries"));
        }

        List<ComplexSplitEntry> normalConfigs = new ArrayList<>();
        List<ComplexSplitEntry> copyAllConfigs = new ArrayList<>();
        for (ComplexSplitEntry cfg : splitConfigs) {
            if (cfg.headerIndex() == -1 && cfg.columnIndex() == -1) {
                copyAllConfigs.add(cfg);
            } else {
                normalConfigs.add(cfg);
            }
        }

        // === Phase 1: group source row indexes per normal config, build output plan ===
        record WriteTask(ComplexSplitEntry cfg, List<Integer> rows) {}
        Map<String, List<WriteTask>> plan = new LinkedHashMap<>();

        try (Workbook groupingWb = openSourceReadOnly()) {
            for (int i = 0; i < normalConfigs.size(); i++) {
                ComplexSplitEntry cfg = normalConfigs.get(i);
                checkCancelled();
                onProgress(0.05 + 0.3 * i / Math.max(1, normalConfigs.size()),
                        msgs.format("ex.progress.reading", cfg.sheetName()));

                Sheet srcSheet = groupingWb.getSheet(cfg.sheetName());
                if (srcSheet == null) continue; // matches Phase 2's null-sheet skip
                checkRowLimit(srcSheet, cfg.headerIndex());

                int headerEndRow = cfg.headerIndex() - 1; // 0-based, inclusive
                int colKey = cfg.columnIndex() - 1;       // 1-based config → 0-based column
                Map<String, List<Integer>> groups = new LinkedHashMap<>();
                for (int r = headerEndRow + 1; r <= srcSheet.getLastRowNum(); r++) {
                    Row row = srcSheet.getRow(r);
                if (row == null || !ExcelUtil.rowHasData(row)) {
                    continue; // the Fesod read never delivered fully empty rows either
                }
                groups.computeIfAbsent(ExcelUtil.normalizeOrInvalid(splitKeyValue(row.getCell(colKey))),
                        k -> new ArrayList<>()).add(r);
                }
                groups.forEach((key, rows) -> {
                    String baseName = FileNameUtil.getFileName(config.sourceFile.getFileName().toString())
                            + "_" + FileNameUtil.sanitizeSegment(key) + ".xlsx";
                    plan.computeIfAbsent(baseName, k -> new ArrayList<>())
                            .add(new WriteTask(cfg, rows));
                });
            }
        }

        // === Phase 2 & 3: source opened ONCE for both write + copyAll ===
        int totalFiles = plan.size();
        int writeDone = 0;

        // Track only the files we create, so Phase 3 doesn't corrupt pre-existing files
        List<Path> createdFiles = new ArrayList<>();
        // Cleanup bookkeeping: covers completed files AND the one abandoned mid-write when a
        // failure hits (createdFiles only records successful writes).
        OutputPlan outputPlan = new OutputPlan();

        try (FileInputStream srcFis = new FileInputStream(config.sourceFile.toFile());
             Workbook srcWb = WorkbookFactory.create(srcFis)) {

            // Phase 2: one XSSFWorkbook per output file, flushed to disk once
            for (Map.Entry<String, List<WriteTask>> entry : plan.entrySet()) {
                checkCancelled();
                String baseName = entry.getKey();
                Path outPath = resolveOutput(baseName);
                outputPlan.add(outPath);

                try (XSSFWorkbook tgtWb = new XSSFWorkbook()) {
                    for (WriteTask task : entry.getValue()) {
                        Sheet srcSheet = srcWb.getSheet(task.cfg().sheetName());
                        if (srcSheet == null) continue;
                        Sheet tgtSheet = tgtWb.getSheet(task.cfg().sheetName());
                        if (tgtSheet == null) {
                            // First task on this sheet: header region, layout, merges,
                            // conditional formatting and dropdowns are copied with the rows.
                            tgtSheet = ExcelUtil.copySplitSheet(srcSheet, tgtWb, task.cfg().sheetName(),
                                    task.cfg().headerIndex() - 1, task.rows(),
                                    ExcelUtil.extractValidations(srcSheet),
                                    ExcelUtil.extractConditionalFormattings(srcSheet));
                        } else {
                            // A second entry feeding the same sheet of the same output file:
                            // the sheet skeleton already exists, only copy the extra rows.
                            ExcelUtil.copySplitDataRows(srcSheet, tgtSheet, task.rows());
                        }
                    }
                    try (FileOutputStream fos = new FileOutputStream(outPath.toFile())) {
                        tgtWb.write(fos);
                    }
                }

                createdFiles.add(outPath);
                writeDone++;
                onProgress(0.35 + 0.5 * writeDone / Math.max(1, totalFiles), msgs.format("ex.progress.writing", baseName));
            }

            // Phase 3: copyAll sheets — only merge into files created by Phase 2
            if (!copyAllConfigs.isEmpty()) {
                for (int i = 0; i < createdFiles.size(); i++) {
                    checkCancelled();
                    File targetFile = createdFiles.get(i).toFile();
                    try (FileInputStream tgtFis = new FileInputStream(targetFile);
                         Workbook tgtWb = WorkbookFactory.create(tgtFis)) {
                        for (ComplexSplitEntry copyConfig : copyAllConfigs) {
                            Sheet srcSheet = srcWb.getSheet(copyConfig.sheetName());
                            if (srcSheet != null && tgtWb.getSheet(copyConfig.sheetName()) == null) {
                                ExcelUtil.copySheetToWorkbook(srcSheet, tgtWb);
                            }
                        }
                        try (FileOutputStream fos = new FileOutputStream(targetFile)) {
                            tgtWb.write(fos);
                        }
                    }
                    onProgress(0.85 + 0.15 * (i + 1) / Math.max(1, createdFiles.size()),
                            msgs.format("ex.progress.copyingSheets", targetFile.getName()));
                }
            }
        } catch (Exception e) {
            // A failed/cancelled run must not leave partial outputs that look complete —
            // files mid-rewrite in Phase 3 are still partial (missing copy-all sheets).
            outputPlan.deleteCreated();
            throw e;
        }

        List<Path> outputPaths = createdFiles.stream()
                .sorted(java.util.Comparator.comparing(Path::getFileName))
                .collect(Collectors.toList());

        onProgress(1.0, msgs.format("ex.progress.done"));
        logger.info("Complex split completed | normalConfigs={}, copyAllConfigs={}, outputFiles={}",
                normalConfigs.size(), copyAllConfigs.size(), outputPaths.size());
        return new SplitResult(outputPaths.size(), outputPaths);
    }

    String outputFileName(String suffix) {
        String prefix = (config.filePrefix == null || config.filePrefix.isBlank())
                ? "" : config.filePrefix + "_";
        return prefix + suffix + ".xlsx";
    }
}
