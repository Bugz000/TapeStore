# TapeStore

Experimental Node.js archive library that stores records and virtual paths in a Braille text tape. The library is self-contained in `tape-store.js` and uses Node's built-in modules.

V9 is UTF-8 with no byte order mark. Every physical line contains exactly 128 Braille characters and one LF, including the first and last lines. The protected data stream contains records and its index inside ordinary rows. Rows repeat the information needed to locate the index, and logical groups are rotated to keep the index inside the row stream. V8 and earlier formats are unsupported.

Each group protects 32 data cells with 16 Reed–Solomon cells. Up to 16 invalid cells in a group can be reconstructed when enough row metadata survives. The format interleaves neighboring groups to spread local damage. Row metadata and cells use CRC32. Record frames carry a 128-bit SHA-256 prefix and the index carries a full SHA-256 digest. Files, empty directories and deletion markers are recoverable from frames when only the index is lost. `repair` and `rebuild-index` rewrite the tape and retain the previous file as a backup.

Parity is enabled by default. `node tape-cli.js pack notes.tape ./notes --no-parity` creates a tape that uses the third cell in each row for payload. It keeps checksums and the 128-glyph layout. Checksums detect damage and the reader reports an error when affected payload cannot be read. Use `{ redundancy: false }` to select this layout through the library. Append and compaction keep the tape's current setting.

On a healthy tape, opening probes segment boundaries and loads their compressed indexes. Scans and verification use bounded read windows and seek directly within those windows. Appending writes a new protected segment. It reuses the existing in-memory index and leaves prior tape bytes intact. Deduplication uses bounded 128-byte back references inside each segment, so an append does not search the previous payloads. `compact` can consolidate segments and deduplicate again. Small transactions still consume at least one 6,160-byte protected group. A process interruption during the final append copy can leave an incomplete segment. A segment's packed source is limited to just under 1 TiB. Its index and memory can impose lower limits.

Records use compact IDs, content types and hash filenames. By default, a write compresses neighboring small text records together in pages of at most 24 records and 64 KiB before compression. An index probe and page lookup decode Braille by read window and check the index or page digest. On damage, reads fall back to the cell checks and Reed–Solomon recovery. Binary files and groups that fail the page size or compression checks use standalone frames. Bounded block deduplication remains available for those frames. Set `pagePacking: false` to use standalone compression throughout, with optional shared dictionary training. `compressionMethod: 'none'` switches off compression, `dictionary: false` skips training, and `deduplicateBlocks: false` disables block references.

Opening a single aligned segment up to 8 MiB can read it in one pass and prepare up to 192 indexed text pages, with an 8 MiB decoded-page budget. This trades some open time for faster subsequent random lookups. Larger tapes and multi-segment tapes load pages on demand and retain up to eight decoded pages per active segment. Set `prefetchPages: false` on `TapeStore.open()` to open without read-ahead or page preparation. Full verification reads the tape and checks parity independently of the lookup cache.

```text
node tape-cli.js pack notes.tape ./notes
node tape-cli.js put notes.tape project/today.txt ./today.txt
node tape-cli.js ls notes.tape project
node tape-cli.js verify notes.tape
node tape-cli.js preview notes.tape 3
```

Run `node tape-cli.js --help` for creation, batch append, move, deletion, extraction, repair and compaction. Run `node tape-evaluate.js` for 2,000 files per workload, including three disjoint slices of `dataset/` when enough files are available. It refreshes the [box-drawn summary](tsv_summarised.tsv) and [detailed TSV](evaluation.tsv) at the project root. The JSON report and tape sample go to `bench/v9-2000/`. See [quantify.md](quantify.md) for the raw-file baseline and `IM` specification.
