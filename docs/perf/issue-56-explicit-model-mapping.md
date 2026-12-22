# Explicit SQLite model mapping measurements

PR #67 replaces the global model registry with an immutable model mapping owned by each `SQLiteStore`.
These numbers replace the earlier Bun 1.3.14 report for the same change.

## Method

- Bun 1.5.0 with the pinned AOT compiler, shared 12-thread Linux x64 host. Base `baedc3dd`, branch code `b5485607`. Each binary was built with `bun run build` in its own checkout.
- 24 rounds. Each round started the base, the branch, and a second copy of the base as a control, in rotating order. Every start used a fresh data directory and a free loopback port.
- Readiness is the time from spawn to the first successful `GET /`, polled every 2 ms. RSS is read from `/proc/<pid>/status` one second later.
- The rounds held the local verification lock. One-minute load ranged from 9.0 to 15.1.
- Confidence intervals are 95% bootstrap intervals of the median paired difference.
- [Raw measurements](./issue-56-explicit-model-mapping-startup.ndjson).

RSS of this binary depends on how its file sits in the page cache. Byte-identical copies of one binary measured from
about 55 MB to 77 MB. A first run with one file per revision showed the branch 9 MB lower for that reason, and it was
discarded. The reported run cycles through six fresh copies per series, with the copy order alternated.

## Compiled startup

| Metric            | Base, median (min–max) | Branch, median (min–max) | Control, median (min–max) |
| ----------------- | ---------------------: | -----------------------: | ------------------------: |
| Readiness, ms     |      64.7 (47.5–219.1) |        59.4 (42.3–203.9) |         59.9 (48.0–204.1) |
| RSS, KB           | 57,370 (55,788–57,656) |   56,912 (55,580–57,076) |    57,296 (56,140–57,616) |
| Anonymous RSS, KB |    6,980 (6,944–7,036) |      7,022 (6,984–7,056) |       6,978 (6,924–7,056) |

| Paired difference from base | Branch, median (95% interval) | Control, median (95% interval) |
| --------------------------- | ----------------------------: | -----------------------------: |
| Readiness, ms               |           -3.4 (-5.8 to +2.9) |            -2.9 (-4.7 to +2.2) |
| RSS, KB                     |           -460 (-596 to -352) |               -48 (-84 to +40) |
| Anonymous RSS, KB           |              +40 (+28 to +54) |                  0 (-8 to +12) |

Readiness does not differ measurably. Total RSS does not regress. Anonymous memory is about 40 KB higher, which the
control does not show, so it is probably real. It is less than 0.1% of total RSS.

## Bundle closure

`Bun.build` of `src/server/server.ts` with `target: "bun"`, `splitting`, `minify`, linked source maps, and `metafile`:

| Closure      |       Base |     Branch |  Delta |
| ------------ | ---------: | ---------: | -----: |
| Inputs       |      2,734 |      2,734 |      0 |
| Input bytes  | 23,132,852 | 23,134,861 | +2,009 |
| Outputs      |        185 |        185 |      0 |
| Output bytes | 11,544,070 | 11,543,684 |   -386 |

`bean-model.ts`, `sqlite-core.ts` and `model-registry.ts` are replaced by `sqlite-model.ts`, `sqlite-store.ts` and
`sqlite-model-hydration.ts`.
