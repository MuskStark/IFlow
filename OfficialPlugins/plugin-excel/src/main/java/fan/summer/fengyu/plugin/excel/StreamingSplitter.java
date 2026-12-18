package fan.summer.fengyu.plugin.excel;

import org.apache.poi.ss.SpreadsheetVersion;
import org.apache.poi.ss.usermodel.CellType;
import org.apache.poi.ss.usermodel.DataFormatter;
import org.apache.poi.xssf.usermodel.XSSFEvaluationWorkbook;
import org.apache.poi.xssf.usermodel.XSSFWorkbook;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * The streaming ("sharded") split path. Sheets whose real data-row count exceeds
 * {@link ExcelSplitter#streamingThresholdRows} (default 200,000) split through here instead of
 * the DOM path: the source is read sheet-by-sheet with POI's event API (SAX over the sheet XML
 * inside the zip, shared strings resolved lazily through {@link LazySharedStrings}, styles
 * cloned per source index through {@link StreamingStyleCache}), and outputs are written with
 * {@link org.apache.poi.xssf.streaming.SXSSFWorkbook} targets (100-row window, compressed temp
 * files), one workbook per output file. Bounded memory: nothing in this path scales with the
 * row count.
 *
 * <p>The upper bound on this path is Excel's own sheet limit: splits refuse above
 * {@link #STREAMING_ROW_LIMIT} real data rows (plus header = 1,048,576 sheet rows) with the
 * existing localized limit error. Splits that would keep more than {@link #MAX_OPEN_TARGETS}
 * SXSSF workbooks open at once (BY_COLUMN groups / COMPLEX output files) fail before writing
 * anything with the localized {@code ex.err.tooManyGroups} error.
 *
 * <p>BY_COLUMN and COMPLEX run their writers SERIALLY here (no parallel target workbooks):
 * one pass per source sheet routes each row to its open targets, then every target file is
 * finalized and flushed once. Legacy .xls sources never reach this class (see {@code shouldStream}).
 *
 * <p>Not carried over from the source (documented divergence from the DOM path): cell
 * comments, drawings/images/charts, rich-text runs inside strings (plain text kept), pivot
 * tables and {@code <tableParts>} tables. Everything else — values, types, per-cell styles,
 * row heights, column widths, freeze panes, zoom, merges, conditional formatting (with dxf
 * re-registration), data validations, autofilter, hyperlinks (external targets), print setup —
 * is translated with the DOM path's own helpers, so streamed outputs match DOM outputs.
 */
final class StreamingSplitter {

    private static final Logger logger = LoggerFactory.getLogger(StreamingSplitter.class);

    /** Real-data-row cap on the streaming path: +1 header = Excel's 1,048,576 rows per sheet. */
    static final int STREAMING_ROW_LIMIT = 1_048_575;

    /** Maximum concurrently open SXSSF target workbooks (each keeps temp files on disk). */
    static final int MAX_OPEN_TARGETS = 64;

    private final ExcelSplitter owner;
    private final SplitConfig config;

    StreamingSplitter(ExcelSplitter owner) {
        this.owner = owner;
        this.config = owner.config;
    }

    // ==================== threshold decision ====================

    /**
     * True when any sheet this split touches holds more than
     * {@link ExcelSplitter#streamingThresholdRows} real data rows. Missing sheets count as
     * small — the DOM path then produces the localized unknown-sheet error, exactly as before.
     */
    static boolean shouldStream(SplitConfig config) throws IOException {
        if (!StreamingXlsxReader.supports(config.sourceFile)) {
            return false;
        }
        try (StreamingXlsxReader reader = new StreamingXlsxReader(config.sourceFile)) {
            int threshold = ExcelSplitter.streamingThresholdRows;
            switch (config.mode) {
                case BY_SHEET -> {
                    for (String sheet : selectedSheets(config)) {
                        if (reader.countDataRows(sheet, 1) > threshold) {
                            return true;
                        }
                    }
                    return false;
                }
                case BY_COLUMN -> {
                    return reader.countDataRows(config.splitSheet, 1) > threshold;
                }
                case COMPLEX -> {
                    if (config.complexEntries == null) {
                        return false;
                    }
                    for (ComplexSplitEntry entry : config.complexEntries) {
                        boolean copyAll = entry.headerIndex() == -1 && entry.columnIndex() == -1;
                        int headerRows = copyAll ? 0 : entry.headerIndex();
                        if (reader.countDataRows(entry.sheetName(), headerRows) > threshold) {
                            return true;
                        }
                    }
                    return false;
                }
                default -> {
                    return false;
                }
            }
        }
    }

    private static List<String> selectedSheets(SplitConfig config) {
        return config.selectedSheets != null && !config.selectedSheets.isEmpty()
                ? config.selectedSheets
                : new ArrayList<>(config.analysisResult.keySet());
    }

    // ==================== mode dispatch ====================

    /** Runs the configured mode on the streaming path ({@code ExcelSplitter.split()} dispatches here). */
    ExcelSplitter.SplitResult splitByMode() throws Exception {
        return switch (config.mode) {
            case BY_SHEET -> splitBySheet();
            case BY_COLUMN -> splitByColumn();
            case COMPLEX -> complexSplit();
        };
    }

    // ==================== BY_SHEET ====================

    /** One output file per selected sheet; each sheet streams into its own SXSSF workbook. */
    ExcelSplitter.SplitResult splitBySheet() throws Exception {
        List<String> sheets = selectedSheets(config);
        logger.info("Split by sheet (streaming) | file={}, sheets={}", config.sourceFile.getFileName(), sheets.size());

        List<Path> outputs = new ArrayList<>();
        ExcelSplitter.OutputPlan plan = new ExcelSplitter.OutputPlan();
        try (StreamingXlsxReader reader = new StreamingXlsxReader(config.sourceFile);
             Skeleton skeleton = skeletonOf(reader)) {
            XSSFEvaluationWorkbook ewb = XSSFEvaluationWorkbook.create(skeleton.wb);
            for (int i = 0; i < sheets.size(); i++) {
                String sheetName = sheets.get(i);
                owner.checkCancelled();
                if (config.analysisResult.get(sheetName) == null || !reader.hasSheet(sheetName)) {
                    // stale selection, or a sheet absent from the file: localized error, as on the DOM path
                    throw new RuntimeException(owner.msgs.format("ex.err.unknownSheet", sheetName));
                }
                long count = reader.countDataRows(sheetName, 1);
                if (count > STREAMING_ROW_LIMIT) {
                    throw new IllegalStateException(owner.msgs.format("ex.err.rowLimitExceeded", count, STREAMING_ROW_LIMIT));
                }
                owner.onProgress((double) i / sheets.size(),
                        owner.msgs.format("ex.progress.processingSheet", sheetName));

                Path out = owner.resolveOutput(owner.outputFileName(sheetName));
                plan.add(out);
                streamSheetToNewFile(reader, ewb, skeleton.wb, sheetName, out, 0, false);
                outputs.add(out);
            }
        } catch (Exception e) {
            plan.deleteCreated();
            throw e;
        }

        owner.onProgress(1.0, owner.msgs.format("ex.progress.done"));
        logger.info("Split by sheet completed (streaming) | files={}", outputs.size());
        return new ExcelSplitter.SplitResult(outputs.size(), outputs);
    }

    // ==================== BY_COLUMN ====================

    /** One output file per group; a single pass routes rows to their group's open target. */
    ExcelSplitter.SplitResult splitByColumn() throws Exception {
        String sheetName = config.splitSheet;
        int colIdx = config.splitColumnIndex;
        if (config.analysisResult.get(sheetName) == null) {
            throw new RuntimeException(owner.msgs.format("ex.err.unknownSheet", sheetName));
        }
        logger.info("Split by column (streaming) | file={}, sheet={}, colIdx={}",
                config.sourceFile.getFileName(), sheetName, colIdx);

        try (StreamingXlsxReader reader = new StreamingXlsxReader(config.sourceFile);
             Skeleton skeleton = skeletonOf(reader)) {
            XSSFEvaluationWorkbook ewb = XSSFEvaluationWorkbook.create(skeleton.wb);
            if (!reader.hasSheet(sheetName)) {
                throw new RuntimeException(owner.msgs.format("ex.err.unknownSheet", sheetName));
            }

            // Pass 1: real data-row count + group plan (one cheap walk).
            Grouping grouping = groupSheet(reader, sheetName, colIdx, 0);
            if (grouping.dataRows > STREAMING_ROW_LIMIT) {
                throw new IllegalStateException(owner.msgs.format("ex.err.rowLimitExceeded",
                        grouping.dataRows, STREAMING_ROW_LIMIT));
            }
            int total = grouping.keys.size();
            if (total > MAX_OPEN_TARGETS) {
                throw new RuntimeException(owner.msgs.format("ex.err.tooManyGroups", total, MAX_OPEN_TARGETS));
            }

            // Plan every output path BEFORE any write (cleanup contract identical to the DOM path).
            List<Path> planned = new ArrayList<>(total);
            ExcelSplitter.OutputPlan plan = new ExcelSplitter.OutputPlan();
            for (String key : grouping.keys) {
                String suffix = FileNameUtil.getFileName(config.sourceFile.getFileName().toString())
                        + "_" + FileNameUtil.sanitizeSegment(key);
                Path out = owner.resolveOutput(owner.outputFileName(suffix));
                planned.add(out);
                plan.add(out);
            }

            // Source row -> packed target row per group (ascending pack, same as copySplitSheet).
            int[] rowTarget = new int[grouping.rowGroup.length];
            int[] cursors = new int[total];
            Arrays.fill(cursors, 1); // header region is row 0 only; data packs from 1
            for (int r = 0; r < grouping.rowGroup.length; r++) {
                int g = grouping.rowGroup[r];
                rowTarget[r] = g >= 0 ? cursors[g]++ : -1;
            }

            List<StreamingTargetFile> files = new ArrayList<>(total);
            List<StreamingSheetTarget> targets = new ArrayList<>(total);
            List<Path> outputs = new ArrayList<>(total);
            try {
                for (int g = 0; g < total; g++) {
                    StreamingTargetFile file = new StreamingTargetFile(planned.get(g));
                    files.add(file);
                    targets.add(file.sheet(sheetName, 0, false));
                }
                StreamingWriteEnv env = writeEnv(reader, ewb, skeleton.wb, sheetName);
                ParsedSheet parsed = new ParsedSheet();
                WriteRowHandler handler = new WriteRowHandler(env, parsed) {
                    @Override
                    protected List<Route> route(List<ParsedSheet.CellData> cells, int sourceRow, boolean hasData) {
                        if (sourceRow <= 0) {
                            // header region rides in every group's output, at its source position
                            List<Route> routes = new ArrayList<>(targets.size());
                            for (StreamingSheetTarget t : targets) {
                                int row = t.route(sourceRow, hasData);
                                if (row >= 0) {
                                    routes.add(new Route(t, row));
                                }
                            }
                            return routes;
                        }
                        int g = grouping.rowGroup[sourceRow];
                        if (g < 0) {
                            return null;
                        }
                        StreamingSheetTarget t = targets.get(g);
                        int row = t.route(sourceRow, hasData);
                        return row >= 0 ? List.of(new Route(t, row)) : null;
                    }
                };
                reader.walk(sheetName, parsed, handler, true, -1);

                // Finalize in group (first-appearance) order: features, flush, progress — the
                // progress shape of the DOM path's per-group writers.
                for (int g = 0; g < total; g++) {
                    owner.checkCancelled();
                    StreamingTargetFile file = files.get(g);
                    for (StreamingSheetTarget t : file.sheetTargets()) {
                        t.finalizeSheet();
                    }
                    file.write();
                    outputs.add(planned.get(g));
                    owner.onProgress((double) (g + 1) / total,
                            owner.msgs.format("ex.progress.writing", grouping.keys.get(g)));
                }
            } catch (Exception e) {
                plan.deleteCreated();
                throw e;
            } finally {
                for (StreamingTargetFile file : files) {
                    file.close(); // idempotent: disposes temp files; written files are already flushed
                }
            }

            owner.onProgress(1.0, owner.msgs.format("ex.progress.done"));
            logger.info("Split by column completed (streaming) | groups={}", total);
            return new ExcelSplitter.SplitResult(outputs.size(), outputs);
        }
    }

    // ==================== COMPLEX ====================

    /** Output files from per-config grouping, written serially; copy-all sheets merged in. */
    ExcelSplitter.SplitResult complexSplit() throws Exception {
        List<ComplexSplitEntry> splitConfigs = config.complexEntries;
        List<ComplexSplitEntry> normalConfigs = new ArrayList<>();
        List<ComplexSplitEntry> copyAllConfigs = new ArrayList<>();
        for (ComplexSplitEntry cfg : splitConfigs) {
            if (cfg.headerIndex() == -1 && cfg.columnIndex() == -1) {
                copyAllConfigs.add(cfg);
            } else {
                normalConfigs.add(cfg);
            }
        }

        logger.info("Complex split (streaming) | file={}, normalConfigs={}, copyAllConfigs={}",
                config.sourceFile.getFileName(), normalConfigs.size(), copyAllConfigs.size());

        try (StreamingXlsxReader reader = new StreamingXlsxReader(config.sourceFile);
             Skeleton skeleton = skeletonOf(reader)) {
            XSSFEvaluationWorkbook ewb = XSSFEvaluationWorkbook.create(skeleton.wb);

            // Phase 1: per normal config, one grouping walk (count + groups + base names).
            List<Grouping> configGroups = new ArrayList<>();
            for (int i = 0; i < normalConfigs.size(); i++) {
                ComplexSplitEntry cfg = normalConfigs.get(i);
                owner.checkCancelled();
                owner.onProgress(0.05 + 0.3 * i / Math.max(1, normalConfigs.size()),
                        owner.msgs.format("ex.progress.reading", cfg.sheetName()));
                if (!reader.hasSheet(cfg.sheetName())) {
                    continue; // matches the DOM phase's null-sheet skip
                }
                long count = reader.countDataRows(cfg.sheetName(), cfg.headerIndex());
                if (count > STREAMING_ROW_LIMIT) {
                    throw new IllegalStateException(owner.msgs.format("ex.err.rowLimitExceeded", count, STREAMING_ROW_LIMIT));
                }
                configGroups.add(groupSheet(reader, cfg.sheetName(), cfg.columnIndex() - 1,
                        cfg.headerIndex() - 1));
            }

            // Plan: same baseName logic as the DOM phase — multiple entries feeding the same
            // key append into one file (multi-entry appends).
            record WriteTask(Grouping source, int groupOrdinal) {}
            Map<String, List<WriteTask>> plan = new LinkedHashMap<>();
            for (Grouping cg : configGroups) {
                for (int g = 0; g < cg.keys.size(); g++) {
                    String baseName = FileNameUtil.getFileName(config.sourceFile.getFileName().toString())
                            + "_" + FileNameUtil.sanitizeSegment(cg.keys.get(g)) + ".xlsx";
                    cg.baseNameByOrdinal.put(g, baseName);
                    plan.computeIfAbsent(baseName, k -> new ArrayList<>()).add(new WriteTask(cg, g));
                }
            }
            int totalFiles = plan.size();
            if (totalFiles > MAX_OPEN_TARGETS) {
                throw new RuntimeException(owner.msgs.format("ex.err.tooManyGroups", totalFiles, MAX_OPEN_TARGETS));
            }

            List<Path> createdFiles = new ArrayList<>();
            ExcelSplitter.OutputPlan outputPlan = new ExcelSplitter.OutputPlan();
            Map<String, StreamingTargetFile> openFiles = new LinkedHashMap<>();
            try {
                // Open every planned file and its sheet targets (no rows written yet).
                for (Map.Entry<String, List<WriteTask>> entry : plan.entrySet()) {
                    Path outPath = owner.resolveOutput(entry.getKey());
                    outputPlan.add(outPath);
                    StreamingTargetFile file = new StreamingTargetFile(outPath);
                    openFiles.put(entry.getKey(), file);
                    for (WriteTask task : entry.getValue()) {
                        file.sheet(task.source.sheetName, task.source.headerEndRow, false);
                    }
                }

                // One pass per config: routes that config's sheet rows into ALL their group
                // files (header region rides in each; data rows land on their packed rows).
                for (Grouping cg : configGroups) {
                    owner.checkCancelled();
                    for (int g = 0; g < cg.keys.size(); g++) {
                        StreamingTargetFile file = openFiles.get(cg.baseNameByOrdinal.get(g));
                        cg.targetByOrdinal.put(g, file.sheet(cg.sheetName, cg.headerEndRow, false));
                    }
                    walkConfigRowsInto(reader, ewb, skeleton.wb, cg);
                }

                // copy-all sheets merge before the single write (the DOM path reopens written
                // files; the streaming file is still open here, which is what keeps this bounded)
                if (!copyAllConfigs.isEmpty()) {
                    for (StreamingTargetFile file : openFiles.values()) {
                        owner.checkCancelled();
                        for (ComplexSplitEntry copyConfig : copyAllConfigs) {
                            if (reader.hasSheet(copyConfig.sheetName())
                                    && file.underlying.getSheet(copyConfig.sheetName()) == null) {
                                streamWholeSheetIntoFile(reader, ewb, skeleton.wb, file, copyConfig.sheetName());
                            }
                        }
                    }
                }

                // Finalize: features per sheet, then one flush per file — the DOM phase-2
                // progress shape.
                int writeDone = 0;
                for (Map.Entry<String, List<WriteTask>> entry : plan.entrySet()) {
                    owner.checkCancelled();
                    StreamingTargetFile file = openFiles.get(entry.getKey());
                    for (StreamingSheetTarget t : file.sheetTargets()) {
                        t.finalizeSheet();
                    }
                    file.write();
                    createdFiles.add(file.output);
                    writeDone++;
                    owner.onProgress(0.35 + 0.5 * writeDone / Math.max(1, totalFiles),
                            owner.msgs.format("ex.progress.writing", entry.getKey()));
                }
            } catch (Exception e) {
                outputPlan.deleteCreated();
                throw e;
            } finally {
                for (StreamingTargetFile file : openFiles.values()) {
                    file.close(); // idempotent: disposes temp files of still-unwritten targets
                }
            }

            List<Path> outputPaths = createdFiles.stream()
                    .sorted(java.util.Comparator.comparing(Path::getFileName))
                    .collect(java.util.stream.Collectors.toList());

            owner.onProgress(1.0, owner.msgs.format("ex.progress.done"));
            logger.info("Complex split completed (streaming) | normalConfigs={}, copyAllConfigs={}, outputFiles={}",
                    normalConfigs.size(), copyAllConfigs.size(), outputPaths.size());
            return new ExcelSplitter.SplitResult(outputPaths.size(), outputPaths);
        }
    }

    // ==================== sheet streaming helpers ====================

    /** A skeleton workbook holding only the source's sheet names: the formula parse context. */
    private static XSSFWorkbook skeletonOfRaw(StreamingXlsxReader reader) {
        XSSFWorkbook skeleton = new XSSFWorkbook();
        for (String name : reader.sheetNames()) {
            skeleton.createSheet(name);
        }
        return skeleton;
    }

    /** Closeable wrapper so every split run closes its skeleton workbook. */
    private static final class Skeleton implements AutoCloseable {
        final XSSFWorkbook wb;

        Skeleton(XSSFWorkbook wb) {
            this.wb = wb;
        }

        @Override
        public void close() {
            try {
                wb.close();
            } catch (Exception e) {
                logger.debug("could not close the formula skeleton workbook: {}", e.toString());
            }
        }
    }

    private static Skeleton skeletonOf(StreamingXlsxReader reader) {
        return new Skeleton(skeletonOfRaw(reader));
    }

    private StreamingWriteEnv writeEnv(StreamingXlsxReader reader, XSSFEvaluationWorkbook ewb,
                                       XSSFWorkbook skeleton, String sheetName) {
        return new StreamingWriteEnv(reader, reader.sheetPart(sheetName), sheetName,
                ewb, skeleton.getSheetIndex(sheetName), new DataFormatter(), reader.isDate1904());
    }

    /** One output file receiving a whole source sheet (BY_SHEET data sheets). */
    private void streamSheetToNewFile(StreamingXlsxReader reader, XSSFEvaluationWorkbook ewb,
                                      XSSFWorkbook skeleton, String sheetName, Path out,
                                      int headerEndRow, boolean wholeSheet) throws IOException {
        StreamingTargetFile file = new StreamingTargetFile(out);
        try {
            StreamingSheetTarget target = file.sheet(sheetName, headerEndRow, wholeSheet);
            walkSheetIntoTarget(reader, ewb, skeleton, target);
            target.finalizeSheet();
            file.write();
        } finally {
            file.close();
        }
    }

    /** Streaming whole-sheet copy of {@code sheetName} into an already-open target file. */
    private void streamWholeSheetIntoFile(StreamingXlsxReader reader, XSSFEvaluationWorkbook ewb,
                                          XSSFWorkbook skeleton, StreamingTargetFile file,
                                          String sheetName) throws IOException {
        StreamingSheetTarget target = file.sheet(sheetName, 0, true);
        walkSheetIntoTarget(reader, ewb, skeleton, target);
    }

    /** Reads one source sheet and buffers-routes its rows into {@code target}, then attaches the tail. */
    private void walkSheetIntoTarget(StreamingXlsxReader reader, XSSFEvaluationWorkbook ewb,
                                     XSSFWorkbook skeleton, StreamingSheetTarget target) throws IOException {
        String sheetName = target.sourceSheetName;
        StreamingWriteEnv env = writeEnv(reader, ewb, skeleton, sheetName);
        ParsedSheet parsed = new ParsedSheet();
        WriteRowHandler handler = new WriteRowHandler(env, parsed) {
            @Override
            protected List<Route> route(List<ParsedSheet.CellData> cells, int sourceRow, boolean hasData) {
                int row = target.route(sourceRow, hasData);
                return row >= 0 ? List.of(new Route(target, row)) : null;
            }
        };
        reader.walk(sheetName, parsed, handler, true, -1);
        target.attach(parsed, env);
    }

    /**
     * The single pass over one COMPLEX config's sheet: routes header rows into every group
     * file the config feeds and data rows onto their packed positions, then attaches the
     * shared parsed tail + env to every touched target (features apply per target at finalize).
     */
    private void walkConfigRowsInto(StreamingXlsxReader reader, XSSFEvaluationWorkbook ewb,
                                    XSSFWorkbook skeleton, Grouping cg) throws IOException {
        StreamingWriteEnv env = writeEnv(reader, ewb, skeleton, cg.sheetName);
        ParsedSheet parsed = new ParsedSheet();
        WriteRowHandler handler = new WriteRowHandler(env, parsed) {
            @Override
            protected List<Route> route(List<ParsedSheet.CellData> cells, int sourceRow, boolean hasData) {
                if (sourceRow <= cg.headerEndRow) {
                    List<Route> routes = new ArrayList<>(cg.keys.size());
                    for (int g = 0; g < cg.keys.size(); g++) {
                        StreamingSheetTarget t = cg.targetByOrdinal.get(g);
                        int row = t.route(sourceRow, hasData);
                        if (row >= 0) {
                            routes.add(new Route(t, row));
                        }
                    }
                    return routes;
                }
                int g = cg.rowGroup[sourceRow];
                if (g < 0) {
                    return null;
                }
                StreamingSheetTarget t = cg.targetByOrdinal.get(g);
                int row = t.route(sourceRow, hasData);
                return row >= 0 ? List.of(new Route(t, row)) : null;
            }
        };
        reader.walk(cg.sheetName, parsed, handler, true, -1);
        for (StreamingSheetTarget t : cg.targetByOrdinal.values()) {
            t.attach(parsed, env);
        }
    }

    // ==================== grouping (pass 1) ====================

    /**
     * Group plan of one source sheet for a split column: keys in first-appearance order, one
     * int per possible row (source row → group ordinal, -1 for header/no-data rows).
     */
    static final class Grouping {
        final String sheetName;
        final int headerEndRow;
        final long dataRows;
        final List<String> keys = new ArrayList<>();
        final int[] rowGroup;
        /** group ordinal → output file target, wired after the output plan exists. */
        final Map<Integer, StreamingSheetTarget> targetByOrdinal = new LinkedHashMap<>();
        /** group ordinal → the planned output file base name. */
        final Map<Integer, String> baseNameByOrdinal = new LinkedHashMap<>();

        Grouping(String sheetName, int headerEndRow, long dataRows, int[] rowGroup) {
            this.sheetName = sheetName;
            this.headerEndRow = headerEndRow;
            this.dataRows = dataRows;
            this.rowGroup = rowGroup;
        }
    }

    /**
     * Pass 1 over one sheet: counts real data rows below the header, groups data rows by the
     * split column's Excel-display string ({@link DataFormatter}, exactly the DOM grouping's
     * key shape) and records each row's group ordinal. Bounded: one int per possible row.
     */
    private Grouping groupSheet(StreamingXlsxReader reader, String sheetName, int keyCol,
                                int headerEndRow) throws IOException {
        int maxRows = SpreadsheetVersion.EXCEL2007.getLastRowIndex() + 1;
        int[] rowGroup = new int[maxRows];
        Arrays.fill(rowGroup, -1);
        LinkedHashMap<String, Integer> ordinals = new LinkedHashMap<>();
        long[] dataRows = new long[1];
        StreamingWriteEnv env = new StreamingWriteEnv(reader, reader.sheetPart(sheetName), sheetName,
                null, -1, new DataFormatter(), reader.isDate1904());
        ParsedSheet parsed = new ParsedSheet();
        ParsedSheet.RowHandler handler = new ParsedSheet.RowHandler() {
            private String pendingKey;

            @Override
            public void rowStart(int sourceRow, double heightPoints, boolean customHeight, boolean hidden) {
                pendingKey = null;
            }

            @Override
            public void cell(ParsedSheet.CellData cell) {
                if (cell.col == keyCol) {
                    pendingKey = splitKeyValue(cell, env);
                }
            }

            @Override
            public void rowEnd(int sourceRow, boolean hasData) {
                owner.checkCancelledUnchecked();
                if (sourceRow > headerEndRow && hasData) {
                    dataRows[0]++;
                    Integer ordinal = ordinals.get(ExcelUtil.normalizeOrInvalid(pendingKey));
                    if (ordinal == null) {
                        ordinal = ordinals.size();
                        ordinals.put(ExcelUtil.normalizeOrInvalid(pendingKey), ordinal);
                    }
                    rowGroup[sourceRow] = ordinal;
                }
            }
        };
        reader.walk(sheetName, parsed, handler, true, -1);
        Grouping grouping = new Grouping(sheetName, headerEndRow, dataRows[0], rowGroup);
        grouping.keys.addAll(ordinals.keySet());
        return grouping;
    }

    /**
     * The split-column key of one captured cell — the streaming twin of the DOM path's
     * {@code splitKeyValue}: strings verbatim, booleans lowercase, numbers/dates through
     * {@link DataFormatter} (dates keep their formatted display via the cell's number format),
     * formulas through their cached result, blank cells → null ("INVALID" after normalization).
     */
    private static String splitKeyValue(ParsedSheet.CellData c, StreamingWriteEnv env) {
        if (c == null) {
            return null;
        }
        if (c.type == CellType.FORMULA) {
            // formulas group by their CACHED result, like the DOM DataFormatter read
            return switch (c.cachedType) {
                case STRING -> c.text != null ? c.text : "";
                case NUMERIC -> formattedNumber(c, env);
                case BOOLEAN -> c.bool ? "TRUE" : "FALSE";
                case ERROR -> c.errorText != null ? c.errorText : "";
                default -> null;
            };
        }
        return switch (c.type) {
            case STRING -> c.text != null ? c.text : "";
            case BOOLEAN -> String.valueOf(c.bool);
            case NUMERIC -> formattedNumber(c, env);
            case ERROR -> c.errorText != null ? c.errorText : "";
            default -> null; // BLANK: grouping key "INVALID", matching the DOM read
        };
    }

    /** A numeric cell's display string through its own number format (dates included). */
    private static String formattedNumber(ParsedSheet.CellData c, StreamingWriteEnv env) {
        String format = env.reader.formatString(c.styleIndex);
        int formatIndex = env.reader.formatIndex(c.styleIndex);
        return env.formatter.formatRawCellContents(c.numeric, formatIndex,
                format != null ? format : "General");
    }

    // ==================== the row write handler ====================

    /**
     * Buffers one source row's cells, then at the row's end routes it (possibly to several
     * outputs — header regions ride in every group file) and writes. Buffering one row is what
     * lets the streaming path honour the DOM packing rule (skip rows without data) without
     * ever holding more than a single row.
     */
    private abstract class WriteRowHandler implements ParsedSheet.RowHandler {
        private final List<ParsedSheet.CellData> buffer = new ArrayList<>();
        private final StreamingWriteEnv env;
        private final ParsedSheet parsed;
        private double curHeight = Double.NaN;
        private boolean curHidden;

        WriteRowHandler(StreamingWriteEnv env, ParsedSheet parsed) {
            this.env = env;
            this.parsed = parsed;
        }

        /** The output route(s) of a finished row, or null to skip it entirely. */
        protected abstract List<Route> route(List<ParsedSheet.CellData> cells, int sourceRow, boolean hasData);

        @Override
        public void rowStart(int sourceRow, double heightPoints, boolean customHeight, boolean hidden) {
            buffer.clear();
            curHeight = heightPoints;
            curHidden = hidden;
        }

        @Override
        public void cell(ParsedSheet.CellData cell) {
            buffer.add(cell.copy());
        }

        @Override
        public void sharedMaster(ParsedSheet.CellData master) {
            env.masters.put(master.sharedIndex, master);
        }

        @Override
        public void rowEnd(int sourceRow, boolean hasData) {
            owner.checkCancelledUnchecked();
            List<Route> routes = route(buffer, sourceRow, hasData);
            if (routes != null) {
                for (Route r : routes) {
                    r.target().writeRow(r.row(), buffer, curHeight, curHidden, env, parsed);
                }
            }
        }
    }

    /** One routed row: target sheet + the output row to create. */
    private record Route(StreamingSheetTarget target, int row) {}
}
