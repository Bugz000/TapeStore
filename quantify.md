# TapeStore benchmark specification

Run `node tape-evaluate.js` from the TapeStore directory. `tsv_summary.txt` is the box-drawn view. `tsv_summarised.tsv` gives raw and default-tape rows for each workload. `evaluation.tsv` includes every configuration with the principal comparisons first. All three start with the actual measurements of raw files. The dataset baseline reads individual files directly from `dataset/`. Every tape row is compared with the raw row for the same workload. `bench/v9/evaluation.json` also includes recovery and transaction results. Each tape is capped at 5,000,000 bytes and the runner stops starting cases before the five minute limit. It samples up to 180 files from `dataset/` and adds deterministic tiny, identical and unique fixtures. Keep the dataset selection, settings, hardware and Node version consistent when comparing revisions.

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
- The seek comparison uses a deterministic order of up to 32 paths. Tape lookup uses a newly opened store and grows its normal cache during the pass. This is a warm OS cache workload. Time includes reading and decoding file data. Report the median, p95 and total time. The detailed TSV also reports the first seek and the repeat-pass p95 after decoded pages have been cached. The summary uses first-pass p95.
- Model raw allocation by rounding each nonempty file up to the next 4,096 bytes. Round the whole tape once. Report allocated bytes saved, raw block padding and tape expansion compared with payload. These are modeled allocations and can differ from a real filesystem with resident files, sparse files or compression.
- Ordinary raw files have zero application header bytes. Filesystem metadata is platform dependent and excluded from the score. Measure tape frame metadata, packed index, compression dictionary, parity and deduplication separately. Report the fixed frame header reduction relative to v7. Page record metadata is counted before page compression. The page byte counts include it in both the decoded and stored sizes.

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
