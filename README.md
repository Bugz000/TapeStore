# TapeStore

Experimental Node.js archive library that stores records and virtual paths in a Braille text tape. The library is self-contained in `tape-store.js` and uses Node's built-in modules.

The current v7 format uses 128 visible Braille characters per line, plus a newline. Groups contain data and Reed–Solomon repair cells; up to 16 invalid cells per group can be reconstructed when enough valid metadata remains. Individual cells use 32-bit truncated SHA-256 checks; complete records and the index use SHA-256. Row archive IDs are 16 bits and are not unique identifiers. This is an experimental format and should not yet be the only copy of important data.

Records are compressed individually and repeated 128-byte chunks of the compressed payload can be referenced. Common content types, IDs equal to their paths and lower-case 64-digit hexadecimal filenames are stored compactly. The packed source is limited to 2^40 - 1 bytes, the compressed index to 4 GiB, and writing modifications rewrites the tape. Memory and runtime may impose lower practical limits. Previous versions are not supported. Index rebuilding can recover records when index-only damage exceeds parity, but cannot recover directory-only entries or tombstones that existed only in the lost index.

Run `node tape-evaluate.js` for small comparisons and recovery checks. It writes under `bench/` and uses up to 120 files from `dataset/` when present. Results are samples, not predictions for all archives. The CLI provides `ls`, `stat`, `get`, `verify`, `maintain` and `rebuild-index` commands; run `node tape-cli.js` for syntax.

The tape's textual layout is intended to resemble physical tape, but physical device support has not been implemented or validated.
