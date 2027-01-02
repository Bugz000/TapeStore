# TapeStore

## Getting started

TapeStore keeps thousands of small files and JSON records in one compact, searchable archive. You can still browse folders, open one file by its original name, edit records, or extract the entire tree. Tapes include recovery data by default, so the reader can reconstruct damaged bytes within the parity budget.

Use TapeStore for local document collections, backups of directories full of small files, and archives you expect to inspect repeatedly. Shared content is stored once where deduplication applies. One tape also avoids the overhead of opening thousands of files and allocating a separate disk block to each one.

**Start with Node.js 22 or later.** TapeStore uses no npm dependencies.

```sh
node tape-web.js records.tape --create
```

Open the printed address, usually [http://127.0.0.1:8787/](http://127.0.0.1:8787/). To open an existing tape, omit `--create`. To start in the tape picker, use `node tape-web.js --library ./archives`.

Press Ctrl+C in the server terminal to close the Web UI. A maintenance operation already running finishes before the process exits.

- **Tables** lets you find, save, merge, and delete JSON records or transfer them as NDJSON. Use **Batch edits** to review a set of changes before committing.
- **Files** lets you upload folders, browse or search their contents, preview files, download, move, and delete them. Open a supported SQLite file to work with its tables and rows.
- **Tape map** stays open beside every workspace view. Hover over a file or folder to isolate its stored rows. Opening a folder clears the selection. **Whole tape** returns to the first physical row. Scroll through the full tape while the viewer loads the nearby rows. Hover over a glyph or hex byte to see its owners. Choose **File bytes** to see the exact contents of one file in a shared compressed page. **Auto** fits the Braille or hex columns to the pane. Fixed widths split each 128-byte stored row into equal lines, and blank Braille cells occupy a full column.
- **Maintenance** verifies, repairs, and compacts a tape. **Compact** repairs damage and upgrades older tapes automatically. Legacy Braille tapes become binary at the same path, with a backup kept beside the tape. **Update to binary** is available when you want a separate copy.

The Web UI fills the window. On a wide screen the record editor sits beside the table, and the file preview sits beside the file list. The navigation, active view, and tape map scroll independently. On small screens the tape map docks below the workspace.

The **Tape status** strip stays visible across desktop workspace views. It shows what the server is doing, including upload bytes, queued requests, import progress, and maintenance phases. Open another tab or reload to see the same state. A lock the server cannot attribute appears as unknown.

Open **Maintenance → Live log** for the request-by-request feed. Search by endpoint, request ID, or text, or filter for HTTP API, PostgREST, tape activity, maintenance, and errors. Expand an event to see its details. Select its request ID to trace that request from arrival through packing, writes, and response.

Tapes created with the deployed V9 release will remain readable in future TapeStore releases. Open them as usual and run **Compact tape** when a storage upgrade is available.

### How it performed on 2,000 real files

The protected binary tape used **82% less modeled disk space** than the loose files. It completed a shuffled lookup pass **2.9× as fast**, including opening the tape, and wrote the complete archive in **0.99 s** versus **1.41 s** for buffered loose-file writes. Switching from legacy UTF-16LE Braille to native binary cut the same protected tape’s size by **50.4%**, with identical stored records, checksums, and recovery data.

| Same 2,000 files | Modeled disk space | Random pass, including open | Random files/s | IM |
| --- | ---: | ---: | ---: | ---: |
| **Raw files** | 8.19 MB | 359.8 ms | 5,559 | IM+0 |
| Legacy Braille tape with parity | 3.02 MB | 135.0 ms | 14,810 | IM+176 |
| **Native binary tape with parity** | **1.50 MB** | **123.0 ms** | **16,260** | **IM+300** |

The loose files contained 5.08 MB before 4 KiB allocation rounding. These are medians from five local passes using the OS file cache. Results vary with workload and hardware. [Full measurement TSV](benchstats/native-binary.tsv).

## Technical reference

### Tools and entry points

| Use | Command |
| --- | --- |
| Browser workspace and HTTP API | `node tape-web.js records.tape --create` |
| Windows desktop GUI | `powershell -STA -File .\tape-gui.ps1 -Tape .\records.tape -Create` |
| Interactive terminal workspace | `node tape-db-cli.js records.tape tui` |
| Scripted JSON operations | `node tape-db-cli.js records.tape --help` |
| Pack, extract, verify, or repair files | `node tape-cli.js --help` |
| Embedded document store | `const { TapeDB } = require('./tape-db')` |
| Self-contained archive engine | `const { TapeStore } = require('./tape-store')` |

Add `--port 0` for a free port or `--read-only` to browse without writes. Use one writer per tape. Reopen independent readers after external writes. If a parity-protected tape is damaged while open, maintenance reloads the physical rows and confirms the segment indexes still match before writing.

### Benchmark summary

Run `node tape-native-benchmark.js <legacy-braille-tape> <dataset-directory> <binary-output>` against the same 2,000-file source. The harness checks each original file against both tapes and records median sorted and shuffled indexed read times, including opening the tape. The read comparison uses the same logical rows in both carriers. The three write trials repack the same inputs with the same writer and Brotli quality for both tape carriers. Tape packing flushes the packed output. The raw control uses buffered writes. Full verification took 153.7 ms for the native binary tape and 195.3 ms for the Braille tape in this run.

The historical [benchmark matrix](benchstats/index.html) compares UTF-16LE modes, the prior UTF-8 writer, raw files, and whole-stream gzip and Brotli. It includes a [paired quality 4 and 6 TSV](benchstats/brotli-quality.tsv) with medians from three runs per quality. `node tape-bench-matrix.js --quick` runs a limited mode sweep. The older 2,000-file measurements below provide write metrics and additional file workloads.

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

#### Density audit

The supplied ZPAQ audit reported a 171.65 MB protected V9 tape, a 31.48 MB ZPAQ mode 1 archive, and a 23.37 MB ZPAQ mode 3 archive for 100,000 distinct small JSON files. The protected tape extracted that workload in 7.99 s versus 9.88 s and 56.79 s for the two ZPAQ modes. The audit added no external parity to ZPAQ and did not test its damage recovery. Its tape run found zero duplicate blocks, so duplicate references cannot explain the gap. The protected tape used approximately 28.5 MB for its packed logical stream and the remaining expansion came from the Braille row encoding, row metadata, and parity.

The writer stores one directory per text page. It can infer consecutive paths and sequence numbers, share content types and path prefixes, and use the exact bytes in a record to recover a hash-shaped filename. On matching canonical JSON objects, it can store the key order and constant values once, encode integer progressions by their start and step, and pack hex fields as binary. A JSON encoding is selected only if it makes the compressed page smaller. Each page can reconstruct its records and paths independently and checks the reconstructed bytes against its full SHA-256 digest.

| Protected tape, 2,000 files | Prior compact UTF-8 | Legacy default UTF-8 | UTF-8 with up to 48 records per page | UTF-16LE quality 4 | UTF-16LE quality 6 |
| --- | ---: | ---: | ---: | ---: | ---: |
| First 2,000 records from the audit generator | 2.96 MB | 2.65 MB | 2.53 MB | 1.78 MB | 1.75 MB |
| Original files from `dataset/` | 5.32 MB | 4.84 MB | 4.81 MB | 3.24 MB | 3.02 MB |

The JSON column layout was selected on all 84 default audit pages. The filename reference was selected for all 2,000 real files, cutting their legacy protected UTF-8 tape from 5.27 MB to 4.84 MB with the same page size. Run `node tape-density-benchmark.js` to regenerate the [detailed density results](density-results.tsv) using the earlier writer for the UTF-8 controls. The report separates parity from checksum-only storage and measures packing, sequential scans, the first random pass including open, a repeated random pass, and verification. It writes sample tapes under `bench/density-2000/`. The ZPAQ figures above are from the supplied Linux audit.

Scaling the quality 6 UTF-16LE audit tape linearly to 100,000 records gives about 88 MB, or 2.8× the supplied ZPAQ mode 1 size and 3.8× the mode 3 size. That estimate assumes the first 2,000 records are representative. It includes parity and is a size projection only.

### Document database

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
| `storeFiles([{ path, data }])` | Commit a batch of file buffers immediately. Use `putFile` and `flush` to commit files together with staged documents. |
| `info`, `verify`, `repair`, `compact` | Inspect and verify the tape, restore its recoverable data, or repair and compact it together. Flush or discard staged writes before repair or compaction. |
| `maintenance`, `queueMaintenance` | Read applied and desired settings and workspace eligibility. Pass a settings object to queue changes, or `null` to cancel them. |

Collection names are 1–64 letters, digits, dots, underscores, or hyphens, starting with a letter or digit. IDs support valid Unicode up to 512 UTF-8 bytes. Documents are capped at 8 MiB. Pending writes are capped at 64 MiB and 10,000 keys. Query pages are capped at 1,000 rows. Use batches for write-heavy workloads. A flush with changes adds one tape segment.

Both `flush()` and `storeFiles()` skip a file whose path, content type, and bytes match the committed file. An exact file-only retry succeeds with zero changed records and zero appended bytes. A mixed flush still commits new or changed files and staged document operations together.

TapeDB covers local keyed records, field queries, grouped statistics, staged updates, and import and export. It has no SQL parser, foreign keys, join planner, shared-server transactions, or native Parquet reader and writer. NDJSON is the interchange format for migrating tabular or document data. Flushing syncs the append, subject to the host filesystem. A process interruption during the final append copy can leave an incomplete segment.

#### Command line and TUI

```text
node tape-db-cli.js records.tape init
node tape-db-cli.js records.tape put notes first ./first.json
node tape-db-cli.js records.tape push notes ./another.json
node tape-db-cli.js records.tape get notes first
node tape-db-cli.js records.tape import notes ./notes.ndjson
node tape-db-cli.js records.tape export notes
node tape-db-cli.js records.tape tui
```

One-shot `put`, `push`, `patch`, `delete`, and `batch` commands flush on success. Use `-` in place of a file to read standard input. `get` exits with status 2 for an absent document. In the TUI, `save first {"title":"A note"}` and `delete first` commit immediately. Use `put`, `patch`, `push`, or `stage-delete` with `staged`, `unstage`, and `flush` for batches. Type `help` for file upload and download, rename, settings, verification, repair, compaction, and `preview hex`. TUI commands that take a bare ID accept IDs without spaces. The Node and HTTP APIs support IDs with spaces.

Press Ctrl+C in the TUI to exit and discard unflushed changes.

#### Browser UI and Windows GUI

In the browser, **Save record**, **Merge fields**, **Delete record**, and file uploads commit their changes directly. Unrelated staged records stay staged. For a native table, use the JSON filter, ID prefix, sort, aggregation, and session equality index controls. Use directory packing for empty directories and complete directory extraction.

In **Files**, select another folder or batch of files while an upload is running. Selections queue in order and keep the tape and directory you chose for each one. Folder uploads preserve relative paths. The Uploads panel tracks bytes sent and files committed to tape. The queue continues if a job fails. Individual files can exceed 4 GiB. TapeStore uploads and downloads those files in bounded chunks while showing them as a single file with their original name.

Downloads support byte ranges for resuming transfers. The browser can seek within supported audio and video in the file preview.

Use **Upload files** or the streaming `put` command for very large files. For example, `node tape-cli.js put records.tape backups/export.zip ./export.zip` archives one ZIP, and `node tape-cli.js extract records.tape ./restored` restores it. A nearly incompressible 14 GB ZIP uses approximately 28 GB on a binary tape with default recovery enabled, plus bounded temporary space while writing.

The Windows GUI provides lookup, filtering, direct editing and deletion, and staged writes. Its archive tab packs and extracts directories, uploads and downloads files, deletes files, previews Braille or hex, verifies, repairs, and compacts. It runs its own local backend and can open the full Web workspace on that same backend. The native script requires Windows PowerShell with WinForms.

The SQLite browser supports self-contained SQLite files up to 32 MiB on Node builds that include `node:sqlite`. It reads tables and views and edits rows in ordinary tables with a row ID or usable primary key. Checkpoint SQLite WAL data before archiving. Other database files can be downloaded. Use NDJSON import to edit their exported records as native TapeStore tables.

#### Local JSON HTTP API

The server listens on loopback for one local user. Write requests under `/api/` require `X-TapeStore-Request: local`. JSON requests use `Content-Type: application/json`. The browser sets these headers automatically.

| Method and route | Inputs and result |
| --- | --- |
| `GET /api/info`, `/api/collections` | Status and collection names. |
| `GET /api/tapes`; `POST /api/tape/open`, `/create`, `/eject` | List a local library directory and switch tapes. Open and create take `{"path":"sub/records.tape"}`. |
| `GET /api/document` | Query parameters `collection` and `id`. Returns `{id, document}` or 404. |
| `POST`, `PATCH`, `DELETE /api/document` | Save, merge, or delete one record and commit immediately. |
| `POST /api/put`, `/api/push`, `/api/patch`, `/api/delete` | Query `collection`, and `id` except for push. Bodies use `document` for put/push and `changes` for patch. |
| `POST /api/batch`, `/api/transact` | Query `collection`, body `{operations: [...]}`. `batch` stages and `transact` flushes. |
| `POST /api/get-many`, `/api/find`, `/api/aggregate`, `/api/index` | Query `collection`. Bodies use `ids`, the find/aggregate options, or `field`. |
| `POST /api/flush`, `/api/discard`, `/api/verify`, `/api/repair` | No body. Verification reads committed data. |
| `POST /api/maintenance/live` | Streams NDJSON progress and a final result for `{ "operation": "verify" }`, `"repair"`, `"compact"`, or `"recover"`. Compaction accepts `workspaceBytes`. Recovery takes a new `destination` path within the library and opens the verified copy. |
| `GET /api/maintenance/status` | Read maintenance and HTTP activity, write queue, lock, and recent outcomes. `GET /api/info` includes the same snapshot under `maintenance`. |
| `GET /api/maintenance/log` | Read the server's in-memory live log. Pass the last returned `cursor` as `after` and `server_id` as `server` to continue reading. |
| `GET /api/staged`, `POST /api/unstage` | Review staged work or remove one staged key. |
| `GET /api/maintenance` | Applied settings, desired settings, and a suffix plan. `plan.format_upgrade` describes a pending upgrade and estimates candidate bytes. Optional query parameter `workspace` is in bytes. |
| `POST /api/maintenance-settings`, `/api/compact` | Queue a settings object or cancel with JSON `null`. Compact takes optional `{ "workspaceBytes": 67108864 }`. If it upgrades the tape, both compaction endpoints return `format_upgrade` and the `previous` backup path. |
| `GET /api/export`, `POST /api/import` | Query `collection`. Export streams NDJSON. Import takes a raw NDJSON body of up to 32 MiB. |
| `GET /api/files`, `GET /api/file`, `POST /api/file`, `POST /api/remove-file` | Browse with `directory` and optional `after`. For file operations use `path`. `POST /api/file` stages raw bytes within the shared 64 MiB draft budget. |
| `GET /api/search-files`, `/api/file-preview`, `/api/file-inline` | Search files or inspect a file at `path`. Inline playback is available for recognized passive media formats. |
| `HEAD /api/file`, `HEAD /api/file-inline` | Return the file's length, type, range support, and content ETag without a body. Both `GET` routes accept single `Range: bytes=…` requests. Send `If-Range` with the ETag to resume only when the bytes still match. |
| `POST /api/upload`, `/api/move-file`; `DELETE /api/file` | Commit uploads, moves, or deletions. Upload uses multipart parts `paths` (JSON array) and matching `files`. Identical bytes at the same path count toward accepted `files` and leave `commit.changed` at zero for those files. Set the optional `X-TapeStore-Mount` header to the `mountId` from `/api/info` to require the same tape mount. |
| `PUT /api/file` | Stream a raw-byte upload at `path` and publish it after the final chunk commits. Use this route for large files. Also supports `X-TapeStore-Mount`. |
| `GET`, `POST`, `DELETE /api/sqlite` | List SQLite tables and page or edit rows. The browser docs give the key, revision, and value formats. |
| `GET /api/preview` | First 1–200 rows, using `format=braille` or `format=hex`. |
| `GET /api/tape-map` | Row bytes and annotated column spans. Use `from` for a zero-based position in whole-tape physical order. Optional `path` selects a file, with `directory=true` for a folder. Use `lens=decoded` for exact file bytes. |
| `GET /api/tape-map/cell` | Inspect a zero-based `segment`, `sequence`, and `column`. Returns file owners for a data byte or for the entire group protected by a parity byte. Pass the map’s `revision` to check for a stale view. Use `next` as `offset` to page through owners. |
| `GET /api/tape-map/range` | Locate a moved physical byte range using `start` and `length`. Returns the rows and affected files. Pass the relocation event’s `fingerprint` as `hash` to verify that the same row bytes are still there. |

For example in PowerShell, with the server running:

```powershell
$api = 'http://127.0.0.1:8787/api'
$headers = @{ 'X-TapeStore-Request' = 'local' }
Invoke-RestMethod "$api/put?collection=notes&id=first" -Method Post -Headers $headers -ContentType 'application/json' -Body '{"document":{"title":"Field notes","score":7}}'
Invoke-RestMethod "$api/flush" -Method Post -Headers $headers
Invoke-RestMethod "$api/document?collection=notes&id=first"
```

#### PostgREST-style clients

Point a local HTTP client at `http://127.0.0.1:8787/rest/v1`. Each collection is a resource. The adapter supports GET and HEAD, inserts with POST, and PATCH or DELETE for a single `id=eq.<id>`. Writes commit before success is returned. Resolve staged workspace writes before using this endpoint. It accepts `select`, a single field `order`, `limit`, `offset`, and item `Range` headers. Filters include `eq`, `neq`, `lt`, `lte`, `gt`, `gte`, `is.null`, `is.true`, `is.false`, and `like.prefix*`. Numeric and Boolean literals are parsed as JSON scalars. Quote a literal to force a string. IDs can be supplied or generated. Upsert preferences work on `id`, and `Prefer: count=exact` returns counts in `Content-Range`.

```powershell
$rest = 'http://127.0.0.1:8787/rest/v1'
$headers = @{ Prefer = 'return=representation' }
Invoke-RestMethod "$rest/notes" -Method Post -Headers $headers -ContentType 'application/json' -Body '{"id":"first","title":"Field notes","score":7}'
Invoke-RestMethod "$rest/notes?score=gte.5&select=id,title&order=score.desc&limit=20"
Invoke-RestMethod "$rest/notes?id=eq.first" -Method Patch -Headers $headers -ContentType 'application/json' -Body '{"score":8}'
```

This is a subset of the [PostgREST table API](https://docs.postgrest.org/en/stable/references/api/tables_views.html), [pagination](https://docs.postgrest.org/en/stable/references/api/pagination_count.html), and [preferences](https://docs.postgrest.org/en/stable/references/api/preferences.html). It has no PostgreSQL schema, roles, JWT enforcement, RPC, joins, embedded resources, or unrestricted bulk update and delete. It preserves the localhost and same-origin restrictions. Check your client against the listed routes before migrating.

### Archive full directories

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
node tape-cli.js preview notes.tape 3 braille
node tape-cli.js preview notes.tape 3 hex
node tape-cli.js verify notes.tape
node tape-cli.js rebuild-index notes.tape
node tape-cli.js repair notes.tape
node tape-cli.js compact notes.tape 64
node tape-cli.js settings notes.tape '{"compressionMethod":"brotli","pageRecords":48}'
node tape-cli.js migrate-binary legacy.tape converted.bin
node tape-cli.js recover-binary damaged.tape recovered.bin
```

Packing reads the source tree and records file bytes, relative paths and empty directories. It skips symbolic links and special files. Extract to a fresh destination to restore committed files and empty directories. Extraction defaults to exclusive file creation. Use `get` for stdout and `extract` for restoring binary files. `append` writes files under their basenames. `put` accepts an explicit virtual path. Documents stored through TapeDB use reserved encoded paths in a full archive extraction. Use NDJSON export for readable document interchange.

### Tape format and recovery

New V9 tapes are a contiguous stream of 128-byte binary rows. There is no file header, trailer, BOM, or row delimiter. Records and the index occupy the same row format. Repeated row metadata locates the index, and each segment's logical groups are rotated and interleaved. UTF-8 and UTF-16LE Braille tapes remain readable, repairable, and appendable in their original format.

| Column, inclusive | Protected rows | Checksum-only rows |
| --- | --- | --- |
| 0–31 | Data A | Data A |
| 32–63 | Data B | Data B |
| 64–95 | Reed–Solomon parity | Data C |
| 96–111 | Version, stripe, segment, group, logical and index lengths | Same |
| 112–127 | Three cell CRC32s and the metadata CRC32 | Same |

A 16-row group occupies 2,048 physical bytes, carrying up to 1,024 logical bytes with parity or 1,536 with checksums alone. The binary reader can resynchronize through inserted or missing bytes using validated row metadata. The Braille renderer maps each byte to `U+2800 + byte`. Hex displays the same values as two digits per byte.

Unicode six-dot and eight-dot Braille both use two bytes per glyph in UTF-16LE and three in UTF-8. Six-dot stores six bits per glyph, so it takes one-third more rows to carry the same bytes. Re-encoding the benchmark tape's full symbol stream grew the UTF-16LE file from 1.49 MB to 1.98 MB. ASCII Base64 used 0.99 MB and would need a viewer to render it as Braille. Run `node tape-carrier-benchmark.js` after the matrix to regenerate the [carrier-density TSV](benchstats/carrier-density.tsv). This experiment uses the original length for decoding and tests the symbol round trip and serialization size. See the [Unicode Braille chart](https://www.unicode.org/charts/PDF/U2800.pdf) and [Unicode encoding FAQ](https://www.unicode.org/faq/utf_bom.html).

The raw binary experiment preserved all 128 bytes per row. The 1,486,080-byte UTF-16LE sample became 737,280 bytes, a 50.39% reduction. This carrier became the default on-disk representation. The benchmark writes the complete binary stream and ten-row display samples under `bench/carrier/`.

The same benchmark renders those bytes as 2×4 Unicode octant blocks. Each byte maps to one block, with 128 blocks per row. Most octants cost four bytes in UTF-8 and UTF-16LE. The benchmark sample grew to 2,778,010 bytes in UTF-16LE and 2,780,199 bytes in UTF-8. Both encodings recovered the same raw bytes. The benchmark writes a ten-row UTF-8 octant sample alongside the binary files. A viewer can also draw the octants directly from those raw bytes. See the [Unicode octant chart](https://www.unicode.org/charts/PDF/Unicode-17.0/U170-1CC00.pdf).

Each group protects 32 data cells with 16 Reed–Solomon parity cells. Up to 16 invalid cells in a group can be reconstructed when enough row metadata survives. Groups are interleaved in physical windows of up to 16 groups, spreading consecutive row damage across multiple parity groups. Row metadata and cells use CRC32. Record frames carry a 128-bit SHA-256 prefix and the index carries a full SHA-256 digest. Verify counts missing rows, damaged rows, and affected cells separately. Repair patches recoverable physical slots and continues checking later groups when one exceeds parity capacity.

Parity is enabled by default. Use `--no-parity` to create an archive with checksums alone, or `{ redundancy: false }` through the library. Use `migrate-binary` or `TapeStore.migrateBinary(source, destination)` for a healthy legacy tape. Use `recover-binary` or `TapeStore.recoverBinary(destination)` on an open store for a damaged tape. Recovery preserves every segment and index when parity can reconstruct the full stream. If a data region exceeds parity capacity, recovery copies independently verified files and reports the omitted paths. It can rebuild an unreadable index when the record frame stream can still be scanned. Both operations verify the binary output before publishing a new path and preserve the source. The destination filesystem must support hard links for exclusive publication. `migrate-utf16le` remains available for converting UTF-8 Braille to UTF-16LE Braille.

On a healthy tape, opening probes segment boundaries and loads their compressed indexes. Scans and verification use bounded read windows and seek directly within those windows. Appending writes a new segment and leaves prior tape bytes intact. It uses bounded 128-byte block references within the segment. A small protected binary transaction consumes at least one 2,048-byte group. A process interruption during the final ordinary append copy can leave an incomplete segment. A segment's packed source is limited to just under 1 TiB. Its index and memory can impose lower limits.

New writes default to Brotli quality 6 for pages and standalone records. Set `compressionLevel: 4` for the previous quality. Small text records share pages of up to 24 records and 64 KiB before compression. Use `pageRecords: 48` to give the compressor more neighboring records at the cost of a larger page to decode on a cache miss. The full SHA-256 page digest covers the directory and original payloads. Standalone frames carry a record digest. The implicit index infers consecutive sequences, IDs equal to paths, shared prefixes, and adjacent frame and page offsets. It carries the same full index digest as the classic index. Reads use cell checks and Reed–Solomon recovery when rows are damaged. Binary files and groups that fail the page size or compression checks use standalone frames with bounded block deduplication. Set `pagePacking: false` to use standalone compression throughout, with optional shared dictionary training. `compressionMethod: 'none'` switches off compression, `dictionary: false` skips training, and `deduplicateBlocks: false` disables block references.

#### Deferred maintenance

**Compact tape** audits committed rows, repairs recoverable cells and packs the eligible suffix. Within that suffix, it can deduplicate exact files across pages and append segments. A reference points directly to an immutable frame or page payload. The alias keeps its own path, ID, sequence and content type. A later deletion of the original path leaves the shared payload readable for surviving aliases. The optional similar-file mode stores an exact prefix or suffix from one canonical record with the changed bytes inline. On the shifted-binary fixture it cut a 1.84 MB tape to 136 KB. On the real sample it found zero useful deltas. Ordinary append stays on the local compression path.

The default workspace is 64 MiB, with an 8 MiB source suffix limit. The Web UI shows the eligible region and the journal growth bound. After verifying the candidate, TapeStore writes a Reed–Solomon-protected redo region and seal inside the tape. Once the seal is durable it writes and verifies the destination, then truncates the journal and obsolete suffix. A writable open resumes a sealed transaction after interruption. Keep a single writer and reopen independent readers after compaction.

Repairing a deleted row can shift the entire remaining archive. Repair and Compact automatically handle that case by writing and verifying a replacement, keeping the old tape as a backup, and replacing the active path. If damage exceeds parity, the candidate contains the independently verified files and the operation reports any losses. Structural repair needs temporary disk space for the candidate. Ordinary compaction continues to use the bounded in-place suffix transaction.

The live view receives events from a maintenance worker while the production engine writes and verifies the tape. It shows actual parity inputs, reconstructed cells, and compaction writes as they happen. The result reports which files were restored or lost.

The JSON and live maintenance routes share the same worker lifecycle. `GET /api/maintenance/status` reports `idle`, `running`, `completed`, `failed`, or `unknown`. `server_id` identifies the server runtime, `mount_id` identifies the attached tape session, and `sequence` orders observations. `active` includes the operation ID, tape path, current phase, start and last-update timestamps in Unix milliseconds, and a progress counter when available. Counters identify their unit and have `total: null` when the engine cannot report a total. Counts apply to the reported phase or segment. The API retains the latest result or error for the current mount until the server restarts. Use the original maintenance response for detailed repair and omission lists.

Closing a tab leaves a server maintenance job running. A fresh server runtime starts with a new `server_id`. If a tape lock is present without a registered job, the status is `unknown` and `lock.state` reports `live`, `stale`, or `unknown` based on the lock owner. A live lock only establishes that the recorded process exists. Checking status leaves the lock in place. Verification run outside the Web server does not publish progress to the Web UI.

#### Live log

The live log captures requests served by this process, including workspace assets, HTTP API calls, and PostgreSQL-style HTTP calls to `/rest/v1/`. The `X-TapeStore-Request-Id` response header also appears on related tape and maintenance events. For writes the existing `X-TapeStore-Operation` header uses the same ID. Tape events include staged records, codecs, index packing, offsets, written row and cell counts, syncs, and rollback. Large writes report batches with measured counters and byte offsets. Maintenance jobs report their worker phases.

Expand **Read summary** to see index lookups and ordered seeks, decoded records, cache hits and misses, chunk reads, and any parity reconstruction during a request. File I/O counters cover the tape read windows and row fallback reads, with a sample of their byte offsets. Read timing measures the file calls and includes any benefit from the host's filesystem cache. Each request gets one summary, even when it scans many records.

There are **2,048 recent events** in memory. The feed reports expired events if a reader falls behind. Request previews capture up to 8 KiB, with multipart paths and sizes listed separately and binary bodies shown as a 64-byte hex sample. JSON previews redact credential-like field names, and the request header list excludes credentials. The log can still contain local data from payloads. Use the NDJSON and file tools when you need complete contents. The feed covers PostgreSQL-style traffic handled over HTTP. Native PostgreSQL connections and operations run by separate CLI processes are outside this server's feed.

#### HTTP activity and write queue

Read `activity` from `GET /api/maintenance/status` or `maintenance.activity` from `GET /api/info`. The existing maintenance fields continue to report maintenance. `activity` covers the server's serialized HTTP requests, including uploads, NDJSON imports, and maintenance. Use the `X-TapeStore-Operation` response header to match a request to its job ID.

- `state` is `idle`, `queued`, `running`, `blocked`, `failed`, `completed`, or `unknown`. Status reads bypass the write queue.
- `active` and `queue.next` describe the current and next job. Each includes its ID, mount, route, operation, phase, collection when supplied, and timestamps in Unix milliseconds. `queue.count` counts all waiting jobs. `last_progress_at` only advances on reported progress.
- `progress` counts request bytes received, records committed during NDJSON import, or the current maintenance phase. A completed upload reports files accepted. A known positive total adds `percent`. Receiving all bytes is a transport milestone. The job completes after TapeStore finishes processing them.
- `last`, `last_failure`, and `last_success_at` retain the latest outcome, latest failure, and time of the latest success for the mounted tape in this server runtime. A failure includes its operation ID, route, phase, and `error` with `code`, `http_status`, and `message`.
- `lock` is `null` if no lock is observed. It reports the observed PID, age since the lock file was written, and whether the lock is tied to this server's streaming upload. An unattributed lock has `source: "untracked"` and `operation_id: null`. Use the originating tool's own progress counters for external extractors and direct library clients.

An idle server has no active or queued job.

```json
{"state":"idle","active":null,"queue":{"count":0,"next":null},"last":null,"last_failure":null,"last_success_at":null,"lock":null}
```

While receiving an upload, the active job can report partial request bytes.

```json
{"state":"running","active":{"id":"upload-id","route":"PUT /api/file","phase":"receiving","last_progress_at":1798848000000,"progress":{"unit":"bytes","completed":1024,"total":4096,"percent":25}},"queue":{"count":0,"next":null}}
```

A request rejected during maintenance appears under `last_failure`. The maintenance job remains active.

```json
{"state":"running","active":{"id":"maintenance-id","operation":"compact"},"last_failure":{"id":"request-id","route":"POST /api/import","state":"blocked","blocked_by":"maintenance-id","error":{"code":"MAINTENANCE_ACTIVE","http_status":409,"message":"wait for tape maintenance to finish"}}}
```

Queued settings are tape records. The Web UI controls codec, level, page record limit, structural encodings, deduplication and parity. The Balanced preset uses Brotli quality 6. Previously saved maintenance settings remain authoritative until a new setting is queued. A partial suffix pass keeps whole-tape settings pending. A pass that would expand the selected region or exceed the workspace reports deferral. `node --test tape-maintenance.test.js` exercises actual process exits, journal corruption, tail reclamation, settings and legacy migration.

This implementation can reclaim a bounded suffix. Interior free-space reuse, store-wide deduplication across retained regions and bounded-memory indexing for tens of terabytes still require a region catalog. Standalone index salvage remains a separate backup-producing rewrite.

#### Format compatibility

Commit [`354ac03`](https://github.com/Bugz000/TapeStore/commit/354ac03) establishes the deployed V9 compatibility baseline. Keep the reader and recovery support for every released format from this baseline forward. For a future incompatible storage change, add a versioned reader and a compaction upgrade for supported older tapes. Appends use a compatible encoding until upgrade. Preserve live bytes, virtual paths, record IDs and content types, empty directories, and the effects of deletions. Preserve protection and queued settings through conversion.

The compatibility tests generate their archives under `bench/` with the deployed writer from Git history. Run them from a Git checkout that includes that history. Keep the writer pinned as new formats are released. Tape archives and their maintenance copies are ignored by Git.

V9 binary tapes already use the current protocol and carrier. For UTF-8 and UTF-16LE V9 Braille tapes, Compact first writes a binary candidate, verifies its records and indexes, and publishes it at the original path by atomic replacement. The original is retained as a `.before-upgrade-*.bak` hard link. This step needs free space for the candidate and filesystem support for hard links and atomic replacement. After conversion, the ordinary workspace budget governs suffix packing. A carrier upgrade can succeed even when suffix packing has to defer.

Opening a single aligned segment up to 8 MiB can read it in one pass and prepare up to 192 indexed text pages, with an 8 MiB decoded-page budget. This trades some open time for faster subsequent random lookups. Larger tapes and multi-segment tapes load pages on demand and retain up to eight decoded pages per active segment. Set `prefetchPages: false` on `TapeStore.open()` to open without read-ahead or page preparation. Full verification reads the tape and checks parity independently of the lookup cache.

An HTTP byte range reduces the bytes sent to the client. TapeStore verifies each record it reads before sending its bytes. Standalone frames larger than the block cache skip eager cache population, and referenced blocks are still loaded on demand.

#### Large-file storage

`await store.writeFile(path, readable, { size })` accepts a Node readable or an iterable of byte buffers. `store.openFile(path)` returns metadata and a synchronous `read(start, end)` iterator over a half-open byte range. Use it for large reads. `store.get(path)` remains the buffer-returning API for smaller records.

Streaming writes store files above 16 MiB as ordinary V9 records with a compact manifest. The manifest records the logical length, the whole-file SHA-256, and the digest of every chunk. Downloads seek directly to the relevant chunk positions and verify those chunks. New code reads tapes written by the deployed V9 release. Readers need large-file support to open files written through this extension.

Chunks receive the tape’s existing parity policy. An upload publishes its filename only after all chunks are written. A temporary upload journal beside the tape lets a writable reopen undo an interrupted transfer. Archive deletion and replacement retire the old chunks. Use `PUT /api/file` for streamed API uploads. Multipart batches and the `pack` and `append` CLI paths still buffer their inputs.
