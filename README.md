# TapeStore

Experimental Node.js archive library that stores records and virtual paths in a Braille text tape. The library is self-contained in `tape-store.js` and uses Node's built-in modules.

The current v6 format uses 128 visible Braille characters per line, plus a newline. Groups contain data and Reed–Solomon repair cells; up to 16 invalid cells per group can be reconstructed when enough valid metadata remains. Individual cells use 32-bit truncated SHA-256 checks; complete records and the index use SHA-256. This is an experimental format and should not yet be the only copy of important data.

Records are compressed individually and repeated 128-byte chunks of the compressed payload can be referenced. Common content types and IDs equal to their paths are stored compactly. The format currently limits packed source data to 16 GiB, and writing modifications rewrites the tape. Previous versions are not supported.

Run `node tape-evaluate.js` for small comparisons and recovery checks. It writes under `bench/` and uses up to 40 files from `dataset/` when present. Results are samples, not predictions for all archives. The CLI provides `ls`, `stat`, `get`, `verify`, `maintain` and `rebuild-index` commands; run `node tape-cli.js` for syntax.

The tape's textual layout is intended to resemble physical tape, but physical device support has not been implemented or validated.
