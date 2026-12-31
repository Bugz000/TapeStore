# TapeStore

TapeStore is a local JSON document store and file archive in a single Braille tape. The storage engine is self-contained in `tape-store.js`. The document API, Web UI, Windows GUI, terminal workspace, and command-line tools use the same tape. Run them with Node.js 22 or later. There are no npm dependencies.

## Start here

| Use | Command |
| --- | --- |
| Browser workspace and HTTP API | `node tape-web.js records.tape --create` |
| Windows desktop GUI | `powershell -STA -File .\tape-gui.ps1 -Tape .\records.tape -Create` |
| Interactive terminal workspace | `node tape-db-cli.js records.tape tui` |
| Scripted JSON operations | `node tape-db-cli.js records.tape --help` |
| Pack, extract, verify, or repair files | `node tape-cli.js --help` |
| Embedded document store | `const { TapeDB } = require('./tape-db')` |
| Embedded archive engine | `const { TapeStore } = require('./tape-store')` |

The browser workspace prints its address, normally `http://127.0.0.1:8787/`. Open it yourself. Add `--port 0` for a free port, or `--read-only` to browse an existing tape without writes. The Windows GUI starts its own local backend and closes it when you close the window. Use one writer for a tape at a time. Direct CLI writes against an already open workspace can leave that workspace with a stale index until reopened. If a parity-protected tape is damaged while open, Compact reloads the physical rows and confirms the segment indexes still match before writing.

## Benchmark summary

The current [benchmark matrix](benchstats/index.html) compares UTF-16LE modes, the prior UTF-8 writer, raw files, and whole-stream gzip and Brotli. It includes a [paired quality 4 and 6 TSV](benchstats/brotli-quality.tsv) with medians from three runs per quality. Run `node tape-bench-matrix.js --large` to include 100,000-record runs. Use `--quick` for a six-mode sweep. The older 2,000-file measurements below provide the raw-file historical baseline.

On the real 2,000-file slice, raising Brotli quality from 4 to 6 reduced the protected 24-record-page tape from 3.24 MB to 3.02 MB. Median pack time rose from 623 ms to 952 ms. The first random pass, including open, moved from 134 ms to 129 ms. On the four-batch append workload, write time went from 1.18 s to 1.23 s and maintenance went from 3.48 s to 6.38 s in one comparison per quality.

With 48-record pages at quality 6, the real slice used 3.01 MB and took 145 ms for the first random pass, including open. The raw files used 8.19 MB under the 4 KiB allocation model and took 374 ms. Framed Brotli 6 used 0.35 MB for the same paths and payloads, with whole-stream extraction. For 100,000 generated tiny files, 48-record pages used 1.66 MB versus 2.77 MB with 24-record pages at the same quality. On 100,000 structured JSON files, switching from quality 4 to 6 at 24 records per page saved 0.40 MB and raised pack time from 12.9 s to 34.8 s. The whole-stream JSON comparison measured 19.65 MB for Brotli and 19.96 MB for gzip, with pack times of 8.2 s and 2.1 s respectively.

Across three real dataset slices of 2,000 files each, the default tape with parity read **2.38× as many files per second**, packed **2.10× as many files per second** as buffered raw writes, and used **41% less modeled disk allocation**. Packing includes the final tape flush. The full random pass includes tape open and page preparation.

| Historical average on the real dataset | Raw files | Prior UTF-8 tape with parity | Prior UTF-8 tape without parity |
| --- | ---: | ---: | ---: |
| Sequential read, files/s | 4,887 | 11,645 | 12,252 |
| Random pass including open | 402 ms | 195 ms | 172 ms |
| Mean of the three seek p95s | 0.308 ms | 0.044 ms | 0.045 ms |
| Modeled 4 KiB allocation per 2,000 files | 8.19 MB | 4.84 MB | 3.23 MB |
| Write 2,000 files | 1.50 s buffered / 21.27 s flushed | 0.72 s flushed | 0.56 s flushed |
| Aggregate improvement score | IM+0 | IM+101 | IM+152 |

Across all 84 benchmark cases, including the uncompressed controls, sequential reads averaged 3.01× and writes averaged 2.27× the buffered raw-file rates. The mix used 6.8% more space and took 25% longer for the full random pass. With the default protected tape, synthetic tiny text used 98.9% less space and read 13.5× as many files per second. Identical binary files used 80.4% less space and read 4.23× as many files per second. Distinct pseudorandom binary files used 58.1% more space and took 1.78× as long for the full random pass.

The figures describe the tested file workloads on one machine. Raw allocation assumes 4 KiB blocks. The results do not measure SQL, HTTP, NDJSON, or Parquet workloads. See the [box-drawn summary](tsv_summarised.tsv) and [detailed TSV](evaluation.tsv). The `IM` score is `100 × (sqrt(read throughput ratio × storage efficiency ratio) − 1)`, rounded to the nearest integer. Run `node tape-evaluate.js` to regenerate the 2,000-file comparisons, damage checks, and local Braille samples under `bench/v9-2000/`.

### Density audit

The supplied ZPAQ audit reported a 171.65 MB protected V9 tape, a 31.48 MB ZPAQ mode 1 archive, and a 23.37 MB ZPAQ mode 3 archive for 100,000 distinct small JSON files. The protected tape extracted that workload in 7.99 s versus 9.88 s and 56.79 s for the two ZPAQ modes. The audit added no external parity to ZPAQ and did not test its damage recovery. Its tape run found zero duplicate blocks, so duplicate references cannot explain the gap. The protected tape used approximately 28.5 MB for its packed logical stream and the remaining expansion came from the Braille row encoding, row metadata, and parity.

The writer stores one directory per text page. It can infer consecutive paths and sequence numbers, share content types and path prefixes, and use the exact bytes in a record to recover a hash-shaped filename. On matching canonical JSON objects, it can store the key order and constant values once, encode integer progressions by their start and step, and pack hex fields as binary. A JSON encoding is selected only if it makes the compressed page smaller. Each page can reconstruct its records and paths independently and checks the reconstructed bytes against its full SHA-256 digest.

| Protected tape, 2,000 files | Prior compact UTF-8 | Legacy default UTF-8 | UTF-8 with up to 48 records per page | UTF-16LE quality 4 | UTF-16LE quality 6 |
| --- | ---: | ---: | ---: | ---: | ---: |
| First 2,000 records from the audit generator | 2.96 MB | 2.65 MB | 2.53 MB | 1.78 MB | 1.75 MB |
| Original files from `dataset/` | 5.32 MB | 4.84 MB | 4.81 MB | 3.24 MB | 3.02 MB |

The JSON column layout was selected on all 84 default audit pages. The filename reference was selected for all 2,000 real files, cutting their legacy protected UTF-8 tape from 5.27 MB to 4.84 MB with the same page size. Run `node tape-density-benchmark.js` to regenerate the [detailed density results](density-results.tsv) using the earlier writer for the UTF-8 controls. The report separates parity from checksum-only storage and measures packing, sequential scans, the first random pass including open, a repeated random pass, and verification. It writes sample tapes under `bench/density-2000/`. The ZPAQ figures above are from the supplied Linux audit.

Scaling the quality 6 UTF-16LE audit tape linearly to 100,000 records gives about 88 MB, or 2.8× the supplied ZPAQ mode 1 size and 3.8× the mode 3 size. That estimate assumes the first 2,000 records are representative. It includes parity and is a size projection only.

## Use TapeStore as a document database

A collection contains JSON objects addressed by string ID. Use `put` for a known ID and `push` for a generated ID. `patch` merges top-level fields. Reads within the current session see staged changes. `flush` commits the staged changes together and syncs the append to disk. A successful stage is not a durable write. `discard` drops staged work. The archive uses record paths under the reserved `@tapedb/` directory for documents, so archive applications can coexist with JSON collections on the same tape.

```js
const { TapeDB } = require('./tape-db')
const db = TapeDB.open('records.tape', { create: true })
try {
  db.put('notes', 'first', { title: 'Field notes', status: 'open', score: 7 })
  const { id } = db.push('notes', { title: 'Follow-up', status: 'open', score: 9 })
  db.flush()

  console.log(db.get('notes', id))
  console.log(db.find('notes', {
    where: [{ field: 'score', op: 'gte', value: 7 }],
    sort: { field: 'score', direction: 'desc' },
    select: ['title', 'score'],
    limit: 20
  }))
  console.log(db.aggregate('notes', { groupBy: 'status', field: 'score' }))
  db.transact('notes', [
    { op: 'put', id: 'second', document: { title: 'Another note' } },
    { op: 'delete', id: 'first' }
  ])
} finally {
  db.close()
}
```

| API | Behavior |
| --- | --- |
| `put`, `push`, `patch`, `delete`, `batch` | Stage writes in memory. `batch` validates its operations before adding any of them. |
| `transact(collection, operations)` | On a clean session, stage and flush one batch. It rejects an existing pending batch. |
| `flush`, `discard`, `close` | `flush` commits. `discard` cancels pending writes. Use `close({ flush: true })` to commit at close. The default close discards pending writes. |
| `get`, `getMany` | Indexed ID lookup. Missing documents return `null`. Multi-get preserves request order. |
| `find` | `where` is an equality object or an array of clauses. Operators are `eq`, `ne`, `lt`, `lte`, `gt`, `gte`, `in`, `prefix`, and `exists`. Fields use dot paths. `prefix` filters the ID. `select` projects top-level keys. |
| `find` pagination and order | Use the returned `next` ID as `after` with the same options. Default order is by ID. A field sort scans matching records and keeps a bounded result page. Run a fresh query after changes if you need consistent pagination. |
| `aggregate` | Count all matches, or group by a scalar field. For a numeric field it reports count, sum, min, max, and average. |
| `index(collection, field)` | Build an equality index for this process. Writes in the collection invalidate it, and the next indexed query rebuilds it. It does not persist across openings. |
| `importJSONL`, `exportJSONL` | Stream line-delimited JSON. Exports have `{id, document}` per line. Import accepts that shape or a bare document and commits in batches. An error can leave earlier batches committed. |
| `getFile`, `putFile`, `deleteFile`, `listFiles` | Read or stage archive files outside the document namespace. Exact reads see staged changes. Directory listings show the committed view. |
| `info`, `verify`, `repair`, `compact` | Inspect and verify the tape, repair known damaged slots, or compact a bounded suffix. Flush or discard before compaction. |
| `maintenance`, `queueMaintenance` | Read applied and desired settings and workspace eligibility. Pass a settings object to queue changes, or `null` to cancel them. |

Collection names are 1–64 letters, digits, dots, underscores, or hyphens, starting with a letter or digit. IDs support valid Unicode up to 512 UTF-8 bytes. Documents are capped at 8 MiB. Pending writes are capped at 64 MiB and 10,000 keys. Query pages are capped at 1,000 rows. Use batches for write-heavy workloads. Each flush adds a tape segment.

TapeDB covers local keyed records, field queries, grouped statistics, staged updates, and import and export. It has no SQL parser, foreign keys, join planner, shared-server transactions, or native Parquet reader and writer. NDJSON is the interchange format for migrating tabular or document data. Flushing syncs the append, subject to the host filesystem. A process interruption during the final append copy can leave an incomplete segment.

### Command line and TUI

```text
node tape-db-cli.js records.tape init
node tape-db-cli.js records.tape put notes first ./first.json
node tape-db-cli.js records.tape push notes ./another.json
node tape-db-cli.js records.tape get notes first
node tape-db-cli.js records.tape import notes ./notes.ndjson
node tape-db-cli.js records.tape export notes
node tape-db-cli.js records.tape tui
```

One-shot `put`, `push`, `patch`, `delete`, and `batch` commands flush on success. Use `-` in place of a file to read standard input. `get` exits with status 2 for an absent document. In the TUI, use `use notes`, `put first {"title":"A note"}`, `find {"where":{"title":"A note"}}`, then `flush`. Type `help` for commands including `aggregate`, `index`, `files`, `verify`, and `compact`. The TUI accepts IDs without spaces for commands that take a bare ID. The Node and HTTP APIs support IDs with spaces.

### Browser UI and Windows GUI

In the browser, open a collection by name, enter an ID for lookup, or run a JSON filter. Click a search result to edit it. Use **Stage put**, **Push new ID**, **Stage patch**, or **Stage delete**, then **Flush writes**. The browser can import and export NDJSON, build an equality index for the server session, aggregate fields, browse and download files, upload files or browser-selected folder contents, preview the Braille rows, verify, and compact. Browser folder uploads preserve relative file paths. Use directory packing to keep empty directories and archive a complete tree.

The Windows GUI provides collection lookup, filtering, editing, staging, and flushing in the Documents tab. The Archive and maintenance tab packs a selected directory into a new tape, extracts the currently committed tape, lists files, previews Braille rows, verifies, and compacts. The native script needs Windows PowerShell with WinForms. Use the browser workspace on other systems.

### Local JSON HTTP API

The server listens on loopback and is meant for one local user. It has no authentication or tenant isolation. API `POST` requests require `X-TapeStore-Request: local`; JSON requests also use `Content-Type: application/json`. The browser sets these headers automatically.

| Method and route | Inputs and result |
| --- | --- |
| `GET /api/info`, `/api/collections` | Status and collection names. |
| `GET /api/document` | Query parameters `collection` and `id`. Returns `{id, document}` or 404. |
| `POST /api/put`, `/api/push`, `/api/patch`, `/api/delete` | Query `collection`, and `id` except for push. Bodies use `document` for put/push and `changes` for patch. |
| `POST /api/batch`, `/api/transact` | Query `collection`, body `{operations: [...]}`. `batch` stages and `transact` flushes. |
| `POST /api/get-many`, `/api/find`, `/api/aggregate`, `/api/index` | Query `collection`. Bodies use `ids`, the find/aggregate options, or `field`. |
| `POST /api/flush`, `/api/discard`, `/api/verify`, `/api/repair` | No body. Verification reads committed data. |
| `GET /api/maintenance` | Applied settings, desired settings and a suffix plan. Optional query parameter `workspace` is in bytes. |
| `POST /api/maintenance-settings`, `/api/compact` | Queue a settings object or cancel with JSON `null`. Compact takes optional `{ "workspaceBytes": 67108864 }`. |
| `GET /api/export`, `POST /api/import` | Query `collection`. Export streams NDJSON. Import takes a raw NDJSON body of up to 32 MiB. |
| `GET /api/files`, `GET /api/file`, `POST /api/file`, `POST /api/remove-file` | Browse with `directory` and optional `after`. For file operations use `path`. Upload takes a raw body up to 12 MiB and stages it. |
| `GET /api/preview` | The first eight Braille rows. |

For example in PowerShell, with the server running:

```powershell
$api = 'http://127.0.0.1:8787/api'
$headers = @{ 'X-TapeStore-Request' = 'local' }
Invoke-RestMethod "$api/put?collection=notes&id=first" -Method Post -Headers $headers -ContentType 'application/json' -Body '{"document":{"title":"Field notes","score":7}}'
Invoke-RestMethod "$api/flush" -Method Post -Headers $headers
Invoke-RestMethod "$api/document?collection=notes&id=first"
```

### PostgREST-style clients

Point a local HTTP client at `http://127.0.0.1:8787/rest/v1`. Each collection is a resource. The adapter supports GET and HEAD, inserts with POST, and PATCH or DELETE for a single `id=eq.<id>`. Writes commit before success is returned. Resolve staged workspace writes before using this endpoint. It accepts `select`, a single field `order`, `limit`, `offset`, and item `Range` headers. Filters include `eq`, `neq`, `lt`, `lte`, `gt`, `gte`, `is.null`, `is.true`, `is.false`, and `like.prefix*`. Numeric and Boolean literals are parsed as JSON scalars. Quote a literal to force a string. IDs can be supplied or generated. Upsert preferences work on `id`, and `Prefer: count=exact` returns counts in `Content-Range`.

```powershell
$rest = 'http://127.0.0.1:8787/rest/v1'
$headers = @{ Prefer = 'return=representation' }
Invoke-RestMethod "$rest/notes" -Method Post -Headers $headers -ContentType 'application/json' -Body '{"id":"first","title":"Field notes","score":7}'
Invoke-RestMethod "$rest/notes?score=gte.5&select=id,title&order=score.desc&limit=20"
Invoke-RestMethod "$rest/notes?id=eq.first" -Method Patch -Headers $headers -ContentType 'application/json' -Body '{"score":8}'
```

This is a subset of the [PostgREST table API](https://docs.postgrest.org/en/stable/references/api/tables_views.html), [pagination](https://docs.postgrest.org/en/stable/references/api/pagination_count.html), and [preferences](https://docs.postgrest.org/en/stable/references/api/preferences.html). It has no PostgreSQL schema, roles, JWT enforcement, RPC, joins, embedded resources, or unrestricted bulk update and delete. It preserves the localhost and same-origin restrictions. Check your client against the listed routes before migrating.

## Archive full directories

```text
node tape-cli.js pack notes.tape ./notes
node tape-cli.js ls notes.tape
node tape-cli.js ls notes.tape project
node tape-cli.js stat notes.tape project/today.txt
node tape-cli.js get notes.tape project/today.txt
node tape-cli.js put notes.tape project/today.txt ./today.txt
node tape-cli.js append notes.tape ./one.txt ./two.bin
node tape-cli.js mv notes.tape one.txt project/one.txt
node tape-cli.js rm notes.tape two.bin
node tape-cli.js extract notes.tape ./restored-notes
node tape-cli.js preview notes.tape 3
node tape-cli.js verify notes.tape
node tape-cli.js rebuild-index notes.tape
node tape-cli.js repair notes.tape
node tape-cli.js compact notes.tape 64
node tape-cli.js settings notes.tape '{"compressionMethod":"brotli","pageRecords":48}'
node tape-cli.js migrate-utf16le legacy.tape converted.tape
```

Packing reads the source tree and records file bytes, relative paths and empty directories. It skips symbolic links and special files. Extract to a fresh destination to restore committed files and empty directories. Extraction defaults to exclusive file creation. Use `get` for stdout and `extract` for restoring binary files. `append` writes files under their basenames. `put` accepts an explicit virtual path. Documents stored through TapeDB use reserved encoded paths in a full archive extraction. Use NDJSON export for readable document interchange.

## Tape format and recovery

New V9 tapes use BOM-free UTF-16LE. Every physical line contains exactly 128 Braille characters and one LF, including the first and last lines. The protected data stream contains records and its index inside ordinary rows. Rows repeat the information needed to locate the index, and logical groups are rotated to keep the index inside the row stream. Legacy UTF-8 tapes remain readable and use UTF-8 for subsequent appends.

Unicode six-dot and eight-dot Braille both use two bytes per glyph in UTF-16LE and three in UTF-8. Six-dot stores six bits per glyph, so it takes one-third more rows to carry the same bytes. Re-encoding the benchmark tape's full symbol stream grew the UTF-16LE file from 1.49 MB to 1.98 MB. ASCII Base64 used 0.99 MB and would need a viewer to render it as Braille. Run `node tape-carrier-benchmark.js` after the matrix to regenerate the [carrier-density TSV](benchstats/carrier-density.tsv). This experiment uses the original length for decoding and tests the symbol round trip and serialization size. See the [Unicode Braille chart](https://www.unicode.org/charts/PDF/U2800.pdf) and [Unicode encoding FAQ](https://www.unicode.org/faq/utf_bom.html).

The raw binary experiment keeps all 128 payload, parity, and metadata bytes per row at fixed offsets. The 1,486,080-byte UTF-16LE sample became 737,280 bytes, a 50.39% reduction. On the real 2,000-file sample, the same conversion went from 3,021,696 to 1,499,136 bytes. The benchmark writes the complete binary stream and its first ten rows under `bench/carrier/` and reconstructs the original UTF-16LE tape byte for byte. These files are carrier experiments. TapeStore's standard reader opens the Braille representation.

The same benchmark renders those bytes as 2×4 Unicode octant blocks. Each byte maps to one block, with 128 blocks per row. Most octants cost four bytes in UTF-8 and UTF-16LE. The benchmark sample grew to 2,778,010 bytes in UTF-16LE and 2,780,199 bytes in UTF-8. Both encodings recovered the same raw bytes. The benchmark writes a ten-row UTF-8 octant sample alongside the binary files. A viewer can also draw the octants directly from those raw bytes. See the [Unicode octant chart](https://www.unicode.org/charts/PDF/Unicode-17.0/U170-1CC00.pdf).

Each group protects 32 data cells with 16 Reed–Solomon cells. Up to 16 invalid cells in a group can be reconstructed when enough row metadata survives. The format interleaves neighboring groups to spread local damage. Row metadata and cells use CRC32. Record frames carry a 128-bit SHA-256 prefix and the index carries a full SHA-256 digest. `repair` audits the tape and patches only recoverable bytes in known physical slots. It reports physically deleted or displaced slots it cannot restore without moving data. `rebuild-index` is an explicit salvage rewrite. It reconstructs files, empty directories and deletion markers from frames and keeps the original as a backup.

Parity is enabled by default. `node tape-cli.js pack notes.tape ./notes --no-parity` creates a tape that uses the third cell in each row for payload. It keeps checksums and the 128-glyph layout. Checksums detect damage and the reader reports an error when affected payload cannot be read. Use `{ redundancy: false }` to select this layout through the library. `migrate-utf16le` verifies a healthy legacy tape, streams its rows through a bounded buffer, verifies the new destination, and publishes it without modifying the source. Allow destination space for a complete UTF-16LE tape. TapeStore and its previews detect both encodings automatically. In an editor, select UTF-16LE explicitly if needed.

On a healthy tape, opening probes segment boundaries and loads their compressed indexes. Scans and verification use bounded read windows and seek directly within those windows. Appending writes a new segment and leaves prior tape bytes intact. It uses bounded 128-byte block references within the segment. A small protected UTF-16LE transaction consumes at least one 4,128-byte group. A process interruption during the final ordinary append copy can leave an incomplete segment. A segment's packed source is limited to just under 1 TiB. Its index and memory can impose lower limits.

New writes default to Brotli quality 6 for pages and standalone records. Set `compressionLevel: 4` for the previous quality. Small text records share pages of up to 24 records and 64 KiB before compression. Use `pageRecords: 48` to give the compressor more neighboring records at the cost of a larger page to decode on a cache miss. The full SHA-256 page digest covers the directory and original payloads. Standalone frames carry a record digest. The implicit index infers consecutive sequences, IDs equal to paths, shared prefixes, and adjacent frame and page offsets. It carries the same full index digest as the classic index. Reads use cell checks and Reed–Solomon recovery when rows are damaged. Binary files and groups that fail the page size or compression checks use standalone frames with bounded block deduplication. Set `pagePacking: false` to use standalone compression throughout, with optional shared dictionary training. `compressionMethod: 'none'` switches off compression, `dictionary: false` skips training, and `deduplicateBlocks: false` disables block references.

### Deferred maintenance

**Compact tape** audits committed rows, repairs recoverable cells and packs the eligible suffix. Within that suffix, it can deduplicate exact files across pages and append segments. A reference points directly to an immutable frame or page payload. The alias keeps its own path, ID, sequence and content type. A later deletion of the original path leaves the shared payload readable for surviving aliases. The optional similar-file mode stores an exact prefix or suffix from one canonical record with the changed bytes inline. On the shifted-binary fixture it cut a 1.84 MB tape to 136 KB. On the real sample it found zero useful deltas. Ordinary append stays on the local compression path.

The default workspace is 64 MiB, with an 8 MiB source suffix limit. The Web UI shows the eligible region and the journal growth bound. After verifying the candidate, TapeStore writes a Reed–Solomon-protected redo region and seal inside the tape. Once the seal is durable it writes and verifies the destination, then truncates the journal and obsolete suffix. A writable open resumes a sealed transaction after interruption. Keep a single writer and reopen independent readers after compaction.

Queued settings are tape records. The Web UI controls codec, level, page record limit, structural encodings, deduplication and parity. The Balanced preset uses Brotli quality 6. Previously saved maintenance settings remain authoritative until a new setting is queued. A partial suffix pass keeps whole-tape settings pending. A pass that would expand the selected region or exceed the workspace reports deferral. `node --test tape-maintenance.test.js` exercises actual process exits, journal corruption, tail reclamation, settings and legacy migration.

This implementation can reclaim a bounded suffix. Interior free-space reuse, store-wide deduplication across retained regions and bounded-memory indexing for tens of terabytes still require a region catalog. Standalone index salvage remains a separate backup-producing rewrite. Ordinary maintenance operates within one physical Unicode encoding.

Opening a single aligned segment up to 8 MiB can read it in one pass and prepare up to 192 indexed text pages, with an 8 MiB decoded-page budget. This trades some open time for faster subsequent random lookups. Larger tapes and multi-segment tapes load pages on demand and retain up to eight decoded pages per active segment. Set `prefetchPages: false` on `TapeStore.open()` to open without read-ahead or page preparation. Full verification reads the tape and checks parity independently of the lookup cache.
