package fan.summer.fengyu.plugin.excel;

import org.apache.poi.util.XMLHelper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.xml.sax.Attributes;
import org.xml.sax.InputSource;
import org.xml.sax.XMLReader;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.LinkedHashMap;

/**
 * Lazily-resolved access to an .xlsx shared-strings table, bounded in memory.
 *
 * <p>The strings of a huge workbook cannot be materialised: POI's eager
 * {@code SharedStringsTable}/{@code ReadOnlySharedStringsTable} hold every entry in the heap,
 * which is exactly the memory the streaming split path must not spend. Instead the table is
 * streamed once into a disk-backed temp file (each entry length-prefixed, UTF-8, entity-decoded
 * plain text) plus an in-memory offset array of one long per entry. Entries are then resolved
 * on demand through a bounded LRU cache ({@link #LRU_SIZE}); a miss is an O(1) file seek.
 *
 * <p>Rich-text runs are stored as their concatenated plain text — the streaming path keeps
 * plain text only (documented divergence from the DOM path). Instances are single-threaded.
 */
final class LazySharedStrings implements AutoCloseable {

    private static final Logger logger = LoggerFactory.getLogger(LazySharedStrings.class);

    /** Distinct strings kept in the heap; a miss costs one file seek. */
    static final int LRU_SIZE = 2048;

    /** Growable offset array: entry i spans {@code [offsets[i], offsets[i+1])} in the temp file. */
    private long[] offsets = new long[1024];
    private int count;

    private final Path tempFile;
    private final java.nio.channels.FileChannel channel;
    private final LinkedHashMap<Integer, String> cache =
            new LinkedHashMap<>(256, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(java.util.Map.Entry<Integer, String> eldest) {
                    return size() > LRU_SIZE;
                }
            };

    private LazySharedStrings(Path tempFile, java.nio.channels.FileChannel channel) {
        this.tempFile = tempFile;
        this.channel = channel;
    }

    /**
     * Streams {@code sharedStringsXml} once into a new disk-backed table. The XML is decoded
     * with a plain SAX pass: every {@code <si>} element is written to the temp file as
     * length-prefixed UTF-8 of its concatenated text ({@code <r>} runs joined, entities
     * resolved by the parser).
     */
    static LazySharedStrings parse(InputStream sharedStringsXml) throws IOException {
        Path tempFile = Files.createTempFile("fengyu-sst-", ".sst");
        Builder builder = null;
        try {
            builder = new Builder(tempFile);
            XMLReader reader = XMLHelper.newXMLReader();
            reader.setContentHandler(builder);
            reader.parse(new InputSource(sharedStringsXml));
            return builder.build();
        } catch (Exception e) {
            if (builder != null) {
                builder.abort();
            }
            Files.deleteIfExists(tempFile);
            throw new IOException("could not read the workbook's shared-strings table: " + e, e);
        }
    }

    /** Number of entries in the table. */
    int count() {
        return count;
    }

    /** True when no entry was seen (files without a shared-strings part never reach here, but an empty part is legal). */
    boolean isEmpty() {
        return count == 0;
    }

    /**
     * The plain text of entry {@code index}, resolved through the LRU cache (a miss reads the
     * entry from the temp file).
     */
    String getEntry(int index) throws IOException {
        if (index < 0 || index >= count) {
            throw new IOException("shared string index " + index + " outside the table (0.." + (count - 1) + ")");
        }
        String cached = cache.get(index);
        if (cached != null) {
            return cached;
        }
        long start = offsets[index];
        int size = Math.toIntExact(offsets[index + 1] - start);
        java.nio.ByteBuffer buf = java.nio.ByteBuffer.allocate(size);
        while (buf.hasRemaining()) {
            if (channel.read(buf, start + buf.position()) < 0) {
                throw new IOException("unexpected end of the shared-strings temp file");
            }
        }
        buf.flip();
        String text = StandardCharsets.UTF_8.decode(buf).toString();
        cache.put(index, text);
        return text;
    }

    @Override
    public void close() throws IOException {
        channel.close();
        Files.deleteIfExists(tempFile);
    }

    /**
     * The single-pass SAX builder: appends entry text bytes to the temp channel while walking
     * {@code <si>} elements and records entry boundaries into the offset array.
     */
    private static final class Builder extends org.xml.sax.helpers.DefaultHandler {
        private final Path tempFile;
        private final java.nio.channels.FileChannel channel;
        /** scratch buffer for one write batch of decoded entry text */
        private java.io.ByteArrayOutputStream pending = new java.io.ByteArrayOutputStream(4096);
        private long[] offsets = new long[1024];
        private int count;
        private boolean inSi;
        /** first I/O failure during the parse; rethrown by {@link #build()} */
        private IOException failure;

        Builder(Path tempFile) throws IOException {
            this.tempFile = tempFile;
            // createTempFile already created the file: truncate it, delete on close
            this.channel = java.nio.channels.FileChannel.open(tempFile,
                    java.nio.file.StandardOpenOption.READ, java.nio.file.StandardOpenOption.WRITE,
                    java.nio.file.StandardOpenOption.TRUNCATE_EXISTING, java.nio.file.StandardOpenOption.DELETE_ON_CLOSE);
        }

        void abort() {
            try {
                channel.close();
            } catch (IOException e) {
                logger.debug("could not close the shared-strings temp file: {}", e.toString());
            }
        }

        LazySharedStrings build() throws IOException {
            if (failure != null) {
                abort();
                throw failure;
            }
            flushPending();
            LazySharedStrings table = new LazySharedStrings(tempFile, channel);
            table.offsets = offsets;
            table.count = count;
            return table;
        }

        /** SAX callbacks must not throw IOException: record the first failure and keep parsing. */
        private void record(IOException e) {
            if (failure == null) {
                failure = e;
            }
            inSi = false;
        }

        private long written; // total bytes pushed to the channel so far

        private void ensureOffsetSlot(int index) {
            if (index >= offsets.length) {
                long[] grown = new long[Math.max(index + 1, offsets.length * 2)];
                System.arraycopy(offsets, 0, grown, 0, offsets.length);
                offsets = grown;
            }
        }

        private void flushPending() throws IOException {
            if (pending.size() == 0) {
                return;
            }
            byte[] bytes = pending.toByteArray();
            java.nio.ByteBuffer buf = java.nio.ByteBuffer.wrap(bytes);
            while (buf.hasRemaining()) {
                channel.write(buf, written + (bytes.length - buf.remaining()));
            }
            written += bytes.length;
            pending.reset();
        }

        @Override
        public void startElement(String uri, String localName, String qName, Attributes attributes) {
            if ("si".equals(qName)) {
                inSi = true;
            }
        }

        @Override
        public void characters(char[] ch, int start, int length) {
            if (!inSi || length == 0) {
                return;
            }
            try {
                byte[] bytes = new String(ch, start, length).getBytes(StandardCharsets.UTF_8);
                pending.write(bytes, 0, bytes.length);
                if (pending.size() >= 8192) {
                    flushPending();
                }
            } catch (IOException e) {
                record(e);
            }
        }

        @Override
        public void endElement(String uri, String localName, String qName) {
            if (!"si".equals(qName)) {
                return;
            }
            inSi = false;
            try {
                ensureOffsetSlot(count + 2);
                flushPending();
                // Entry i spans [offsets[i], offsets[i+1]); offsets[count] already holds this
                // entry's start (== previous entry's end, writes are contiguous).
                offsets[count + 1] = written;
                count++;
            } catch (IOException e) {
                record(e);
            }
        }
    }
}
