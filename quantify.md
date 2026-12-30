# TapeStore benchmark specification

Run `node tape-evaluate.js` from the TapeStore directory. `tsv_summarised.tsv` is the human-readable box-drawn table. `evaluation.tsv` is the tab-separated report. Both start with actual measurements of raw files. The dataset baseline reads individual files directly from `dataset/`. Every tape row is compared with the raw row for the same workload. `bench/v9-2000/evaluation.json` also includes recovery and transaction results. Each workload uses exactly 2,000 files, with up to three disjoint dataset slices and deterministic tiny, identical and unique fixtures. The tape cap is 52,000,000 bytes to accommodate uncompressed variants at this file count. The runner reuses the space for variant tapes and takes no full-dataset timings. Keep the dataset selection, settings, hardware and Node version consistent when comparing revisions.

Raw files, tapes with checksums only, and tapes with Reed–Solomon parity have separate tables. The no-parity comparison uses the same records and Braille rows, with the third cell available for payload. It detects corruption and cannot reconstruct a damaged cell. The no-compression configuration appears separately for both tape layouts.

## Improvement metric

**`IM+n`** reports the change in the equally weighted geometric mean of read throughput and storage efficiency relative to ordinary files. Use the unrounded measurements to calculate it.

```text
read_ratio  = raw sequential scan time / tape sequential scan time
space_ratio = raw modeled allocated bytes / tape modeled allocated bytes
n           = round(100 × (sqrt(read_ratio × space_ratio) − 1))
```

`IM+0` is parity on this score. `IM+25` is a 25% gain on the combined score. `IM-25` is a 25% loss. A case can score above zero while losing on either speed or space, so keep both ratios visible. Use the score to compare the same workload across revisions. Recovery, writes, verification and random access have separate measurements because their importance depends on the workload.

## Raw-file baseline

- The raw scan reads each original file with Node's `readFileSync`, including its open and close. The tape scan iterates an open store. Both validate returned bytes and report the median of three passes. Report tape open time and open plus scan time separately.
- The seek comparison reads all 2,000 paths in deterministic shuffled order. Tape lookups start just after opening a fresh store, including its normal bounded page preparation during open. This is a warm OS cache workload. Report lookup p95, opening time, and opening plus the full first random pass, so the cost of page preparation is visible. For raw files, every lookup includes opening and closing that file. The detailed TSV also reports the first lookup and repeat-pass p95.
- Model raw allocation by rounding each nonempty file up to the next 4,096 bytes. Round the whole tape once. Report allocated bytes saved, raw block padding and tape expansion compared with payload. These are modeled allocations and can differ from a real filesystem with resident files, sparse files or compression.
- Ordinary raw files have zero application header bytes. Filesystem metadata is platform dependent and excluded from the score. Measure tape frame metadata, packed index, compression dictionary, parity and deduplication separately. Report the fixed frame header reduction relative to v7. Page record metadata is counted before page compression. The page byte counts include it in both the decoded and stored sizes.
- The write comparison starts with the same 2,000 input buffers in memory. Raw measurements time creating 2,000 new files in an existing empty directory, once with buffered writes and once with each file flushed. Tape pack time includes compression, indexing, row encoding, and the final file flush. Timers exclude cleaning up raw fixtures and writing benchmark reports. The append check times one committed add and one deletion together on an existing 2,000-file tape in each parity mode and records the bytes appended.

## Measurements to retain

| Dimension | Measurements |
| --- | --- |
| Sequential reads | Raw files/s, virtual files/s, MiB/s, tape open time and open plus scan time |
| Random access | Raw and tape p50, p95 and total lookup times |
| Storage | Payload bytes, raw 4 KiB padding, allocated bytes saved, tape bytes, row count |
| Format costs | Frame metadata bytes, fixed header savings versus v7, index bytes, dictionary bytes, packed payload bytes, parity bytes |
| Deduplication | Referenced blocks and packed bytes saved |
| Write and service time | Pack time, append time and bytes, verify time |
| Recovery | Damage patterns, restored bytes, recoverable cells, missing rows, append prefix preservation and rebuild behavior |
| Scale estimate | Projected read time and allocation at 200,000 files based on each measured slice |

Treat scale estimates as linear arithmetic from the sample. They omit cold cache behavior, index growth, filesystem behavior at larger scales and changes in input distribution. Keep the small benchmark repeatable and report any aspect that has not been measured.
