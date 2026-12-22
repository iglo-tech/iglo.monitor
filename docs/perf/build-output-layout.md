# Build output moved to `out/` (#103)

Date: 2026-12-22. Linux x64, 12 threads, Bun 1.5.0, the pinned native AOT compiler. Before is `aa02c370`; after is the same tree with build output untracked and `out/embedded-assets-entry.ts` as the compile entry point.

| Metric                           |           Before |            After |
| -------------------------------- | ---------------: | ---------------: |
| Binary size, bytes               |      222,603,936 |      222,542,496 |
| `build-binary.ts`, 3 runs, s     | 47.5, 46.0, 57.8 | 40.9, 60.7, 32.0 |
| Ready, median of 5, 2 series, ms |         102, 103 |         102, 105 |
| RSS, median of 5, 2 series, KiB  |   66,668, 66,540 |   64,760, 65,300 |

The host was shared and heavily loaded (load average 27–40), so build times only show that there is no clear change. Startup series used `scripts/benchmark/startup-memory.ts --variant=compiled-binary --trials=5`.

## First start of a source run

A source run regenerates `out/kuma.db` when it creates a new database. `startup-memory.ts --variant=source-backend --trials=7` starts every trial on an empty data directory, so its readiness includes that step. Starts with an existing database and the compiled binary do not run it.

| Series | Before ready, ms | After ready, ms | Before RSS, KiB | After RSS, KiB |
| -----: | ---------------: | --------------: | --------------: | -------------: |
|      1 |              103 |             103 |          49,404 |         49,412 |
|      2 |              154 |             203 |          49,392 |         49,188 |
|      3 |              153 |             154 |          48,744 |         48,980 |

Before is `aa23e9ac`. The host was shared, with load average rising from about 4 to 24 during the runs. The generator sets `PRAGMA synchronous = OFF`: with an fsync per schema statement it took about 1.8 s on a loaded host, and source-backend readiness was 2,690 ms.
