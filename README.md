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

The browser workspace prints its address, normally `http://127.0.0.1:8787/`. Open it yourself. Add `--port 0` for a free port, or `--read-only` to browse an existing tape without writes. The Windows GUI starts its own local backend and closes it when you close the window. Use one writer for a tape at a time. Direct CLI writes against an already open workspace can leave that workspace with a stale index until reopened.

## Benchmark summary

Across three real dataset slices of 2,000 files each, the default tape with parity read **2.17× as many files per second**, packed **4.16× as many files per second** as buffered raw writes, and used **29% less modeled disk allocation**. Packing includes the final tape flush. The full random pass includes tape open and page preparation.

| Average on the real dataset | Raw files | Default tape with parity | Default tape without parity |
| --- | ---: | ---: | ---: |
| Sequential read, files/s | 4,714 | 10,238 | 10,988 |
| Random pass including open | 416 ms | 218 ms | 192 ms |
| Mean of the three seek p95s | 0.341 ms | 0.062 ms | 0.051 ms |
| Modeled 4 KiB allocation per 2,000 files | 8.19 MB | 5.80 MB | 3.87 MB |
| Write 2,000 files | 3.10 s buffered / 22.57 s flushed | 0.75 s flushed | 0.50 s flushed |
| Aggregate improvement score | IM+0 | IM+75 | IM+122 |

Across all 84 tape configurations, including the uncompressed controls, sequential reads averaged 2.41× and writes averaged 1.76× the buffered raw-file rates. The mix used 9.8% more space and took 9.1% longer for the full random pass. With the default protected tape, synthetic tiny text used 95% less space and read 8.5× faster. Identical binary files used 79% less space and read 4.4× faster. Distinct pseudorandom binary files used 59% more space and took 1.9× as long for the full random pass.

The figures describe the tested file workloads on one machine. Raw allocation assumes 4 KiB blocks. The results do not measure SQL, HTTP, NDJSON, or Parquet workloads. See the [box-drawn summary](tsv_summarised.tsv), [detailed TSV](evaluation.tsv), and [benchmark specification](quantify.md). Run `node tape-evaluate.js` to regenerate the 2,000-file comparisons, damage checks, and local Braille samples under `bench/v9-2000/`.

### Density audit

The supplied ZPAQ audit reported a 171.65 MB protected V9 tape, a 31.48 MB ZPAQ mode 1 archive, and a 23.37 MB ZPAQ mode 3 archive for 100,000 distinct small JSON files. The protected tape extracted that workload in 7.99 s versus 9.88 s and 56.79 s for the two ZPAQ modes. The audit added no external parity to ZPAQ and did not test its damage recovery. Its tape run found zero duplicate blocks, so duplicate references cannot explain the gap. The protected tape used approximately 28.5 MB for its packed logical stream and the remaining expansion came from the Braille row encoding, row metadata, and parity.

The current writer packs text page records more tightly, optionally stores long quoted lowercase hex runs as binary, and elides index fields that can be derived from adjacent entries. The reader uses row and cell integrity checks plus full SHA-256 digests for compact pages and indexes. Headerless UTF-8 remains the default. The optional UTF-16LE carrier stores the same 128 Braille glyphs per row with a two-byte LF and no BOM. Both layouts use the same parity geometry and recovery rules per cell and per row. A byte burst of the same length can cover more rows in the UTF-16LE carrier.

| Protected tape, 2,000 files | Previous UTF-8 | Current UTF-8 | Current UTF-16LE |
| --- | ---: | ---: | ---: |
| First 2,000 records from the audit generator | 3.43 MB | 2.96 MB | 1.99 MB |
| Original files from `dataset/` | 5.80 MB | 5.32 MB | 3.57 MB |

The compact audit index was 4,264 bytes versus 22,900 bytes before. The real dataset index was 76,273 bytes versus 90,970. Run `node tape-density-benchmark.js` for the 2,000-file comparison with and without parity, including pack, open, scan, seek and verify timings. It writes [density-results.tsv](density-results.tsv) and sample tapes under `bench/density-2000/`. These timings compare TapeStore configurations locally. The ZPAQ figures above are from the supplied Linux audit and were not rerun on this machine.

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
| `info`, `verify`, `compact` | Inspect the tape, verify committed data, or rewrite live data with a backup. Flush or discard before compaction. |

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
| `POST /api/flush`, `/api/discard`, `/api/verify`, `/api/compact` | No body. Verification reads committed data. |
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
node tape-cli.js compact notes.tape
```

Packing reads the source tree and records file bytes, relative paths and empty directories. It skips symbolic links and special files. Extract to a fresh destination to restore committed files and empty directories. Extraction defaults to exclusive file creation. Use `get` for stdout and `extract` for restoring binary files. `append` writes files under their basenames. `put` accepts an explicit virtual path. Documents stored through TapeDB use reserved encoded paths in a full archive extraction. Use NDJSON export for readable document interchange.

## Tape format and recovery

V9 defaults to UTF-8 with no byte order mark. Every physical line contains exactly 128 Braille characters and one LF, including the first and last lines. The protected data stream contains records and its index inside ordinary rows. Rows repeat the information needed to locate the index, and logical groups are rotated to keep the index inside the row stream. V8 and earlier formats are unsupported. This release can read earlier V9 tapes. Older readers need updating for compact pages, implicit indexes and UTF-16LE carriers.

Each group protects 32 data cells with 16 Reed–Solomon cells. Up to 16 invalid cells in a group can be reconstructed when enough row metadata survives. The format interleaves neighboring groups to spread local damage. Row metadata and cells use CRC32. Record frames carry a 128-bit SHA-256 prefix and the index carries a full SHA-256 digest. Files, empty directories and deletion markers are recoverable from frames when only the index is lost. `repair` and `rebuild-index` rewrite the tape and retain the previous file as a backup.

Parity is enabled by default. `node tape-cli.js pack notes.tape ./notes --no-parity` creates a tape that uses the third cell in each row for payload. It keeps checksums and the 128-glyph layout. Checksums detect damage and the reader reports an error when affected payload cannot be read. Use `{ redundancy: false }` to select this layout through the library. Add `--utf16le` to `pack`, `create`, `tape-db-cli.js … init`, or `tape-web.js … --create` to select the denser text encoding. The library option is `{ rowEncoding: 'utf16le' }`. Append and compaction keep the tape's parity setting and row encoding. TapeStore detects both encodings automatically. For a raw text editor, select UTF-16LE explicitly if needed, or use `node tape-cli.js preview notes.tape 3`.

On a healthy tape, opening probes segment boundaries and loads their compressed indexes. Scans and verification use bounded read windows and seek directly within those windows. Appending writes a new protected segment. It reuses the existing in-memory index and leaves prior tape bytes intact. Deduplication uses bounded 128-byte back references inside each segment, so an append does not search the previous payloads. `compact` can consolidate segments and deduplicate again. Small transactions still consume at least one 6,160-byte protected group. A process interruption during the final append copy can leave an incomplete segment. A segment's packed source is limited to just under 1 TiB. Its index and memory can impose lower limits.

Records use compact IDs, content types and hash filenames. By default, a write compresses neighboring small text records together in pages of at most 24 records and 64 KiB before compression. Compact page records omit their individual digest because the full SHA-256 page digest covers their data and metadata. Standalone frames retain their record digest. Frames retain the paths needed to rebuild an index. A smaller implicit index can infer consecutive sequences, IDs equal to paths, shared prefixes, and adjacent frame and page offsets. It carries the same full index digest as the classic index. An index probe and page lookup decode Braille by read window and verify the index or page digest. On damage, reads fall back to the cell checks and Reed–Solomon recovery. Binary files and groups that fail the page size or compression checks use standalone frames. Bounded block deduplication remains available for those frames. Set `pagePacking: false` to use standalone compression throughout, with optional shared dictionary training. `compressionMethod: 'none'` switches off compression, `dictionary: false` skips training, and `deduplicateBlocks: false` disables block references. For an earlier V9 reader, write with `compactPageRecords: false`, `binaryHexPages: false`, `implicitIndex: false`, and `rowEncoding: 'utf8'`.

Opening a single aligned segment up to 8 MiB can read it in one pass and prepare up to 192 indexed text pages, with an 8 MiB decoded-page budget. This trades some open time for faster subsequent random lookups. Larger tapes and multi-segment tapes load pages on demand and retain up to eight decoded pages per active segment. Set `prefetchPages: false` on `TapeStore.open()` to open without read-ahead or page preparation. Full verification reads the tape and checks parity independently of the lookup cache.
