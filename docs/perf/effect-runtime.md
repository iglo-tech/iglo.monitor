# Effect runtime: cost and budget (FND-005)

What adding the Effect runtime and one ported job costs, and the budget for the rest of Stage F.

## Result

Before is `a23bebb8`. After is `891000a1`: `effect` and `@effect/platform-bun` 4.2.1, the runtime, and the
`clear-old-data` port. The control is a byte-identical copy of the "before" executable, so its difference is noise.

| Metric (median)                    | Before      | After       | Paired difference (95% interval) | Control difference      |
| ---------------------------------- | ----------- | ----------- | -------------------------------- | ----------------------- |
| Executable (bytes)                 | 222,337,696 | 226,073,248 | +3,735,552 (+1.7%)               | 0                       |
| Ready (ms)                         | 106         | 126         | +17 (−8 to +58)                  | −3 (−18 to +26)         |
| Startup RSS, 1 s after ready (KiB) | 54,452      | 65,940      | +11,366 (+10,194 to +11,878)     | +180 (+6 to +262)       |
| Idle RSS, 5 s after ready (KiB)    | 54,452      | 65,454      | +11,038 (+10,162 to +11,920)     | +122 (−6 to +282)       |
| of which anonymous (KiB)           | 6,684       | 7,804       | +1,128 (+1,090 to +1,168)        | +4 (−6 to +12)          |
| RSS with 50 active monitors (KiB)  | 64,284      | 73,506      | +9,040 (+4,908 to +12,772)       | −590 (−1,740 to +816)   |
| Scheduler lag, median (ms)         | 0.51        | 0.46        | −0.01 (−0.07 to +0.03)           | +0.01 (−0.05 to +0.05)  |
| Scheduler lag, p95 (ms)            | 8.14        | 8.40        | +0.16 (−0.63 to +1.47)           | +0.89 (+0.04 to +2.88)  |
| Scheduler lag, p99 (ms)            | 26.12       | 27.60       | +1.67 (−10.38 to +5.40)          | +3.99 (−0.05 to +11.37) |
| CPU for 30 s with 50 monitors (ms) | 2,040       | 2,065       | −20 (−60 to +20)                 | −15 (−40 to +30)        |

- **Memory is the real cost:** about 11 MiB, on every pair. About 10 MiB of it is pages of the executable that the
  kernel can drop and read again. The anonymous part, which it cannot drop, grows by about 1.1 MiB.
- **Scheduler lag did not change measurably.** The difference is smaller than the one between two identical files.
- **Startup time is inconclusive.** The interval includes zero.
- **A source run starts later:** median 303 ms against 214 ms (nine alternating pairs of `bun src/server/server.ts`, same
  busy host, no control). It affects development and tests, not the executable. Stopping takes the same time, about 2.1 s.
- Most of this is paid once, by loading the runtime. Later rewrites add their own code but not a second runtime.

### Import style

`import { Effect } from "effect"` loads the whole package. The `root-import` variant is the same change written that way.
It adds 3,244,032 more bytes to the executable, about 2 MiB more startup RSS, and 0.5 MiB more anonymous memory.
[The house style](../effect.md#imports) therefore imports each module by its path.

## Budget for Stage F

**Proposed, waiting for the owner's confirmation.** The Stage F gate (#120) checks the finished rewrite against these
limits, with `a23bebb8` as the base and a control copy in the same run.

| Metric                     | Limit                                                | Now                  |
| -------------------------- | ---------------------------------------------------- | -------------------- |
| Executable                 | +5% (233.5 MB)                                       | +1.7%                |
| Startup and idle RSS       | +20 MiB                                              | +11 MiB              |
| Anonymous part of idle RSS | +4 MiB                                               | +1.1 MiB             |
| Ready                      | +50 ms on a quiet host                               | +17 ms, inconclusive |
| Scheduler lag, p95 and p99 | No increase that is distinguishable from the control | None                 |

The memory limits leave room for the remaining rewrites and keep the idle process under 75 MiB, about 7% of the 1 GB
host in the [scale envelope](../north-star.md#scale-envelope).

## Two older questions

- **RSS after SCOPE-001 (#224) rose by 3.67%, cause unknown.** Still unknown. Here 88% of startup RSS is pages of the
  executable, so a change in code layout can move it without any new allocation. That fits the finding but does not
  prove it. The base of this report already contains the increase, so it is part of the baseline.
- **Startup after the socket handler extraction (#68).** Still open. It needs a quiet host, and the load average here
  was never below 35.

## Method

Linux x64, Ubuntu 26.04.1, Ryzen 5 5600 (6 cores, 12 threads), 30 GiB RAM, Bun 1.5.0, native AOT executables from
`bun run build`. The host is shared and was busy: the load average was 35 to 79 and is recorded with every run. That
makes times noisy. Memory is steady, as the control shows.

- **Startup:** 20 rounds, one process at a time, in an order that rotates and reverses. Each run has a fresh copy of the
  database template and no monitors. Ready means the first 200 response from `/`. Memory comes from `/proc`.
- **Scheduler lag:** 8 rounds. 50 HTTP monitors with a 1 s interval check a local server, which records when requests
  arrive. Lag is the gap between two checks of one monitor minus the interval. Recording starts 45 s after the start,
  when all monitors run, and lasts 30 s, about 1,450 checks. The three variants run at the same time, so that outside
  load hits all of them. The startup rounds ran during the first scheduler rounds.
- Round −1 warms the cache and is not counted. Intervals are 95% bootstrap intervals of the median paired difference.
- This is a synthetic load on one machine. It does not cover ingest, browser checks, arm64 or musl.

Raw data: [startup](effect-runtime-startup.ndjson), [scheduler](effect-runtime-scheduler.ndjson).

## Reproduction

In separate clean clones of both commits, with `D` as an empty directory on disk:

```bash
bun install --frozen-lockfile && bun run build --outfile="$D/base.bin"     # at a23bebb8
bun install --frozen-lockfile && bun run build --outfile="$D/effect.bin"   # at 891000a1
cp "$D/base.bin" "$D/control.bin"
bun scripts/benchmark/compiled-pairs.ts startup --rounds=20 \
  base="$D/base.bin" control="$D/control.bin" effect="$D/effect.bin" > startup.ndjson
bun scripts/benchmark/compiled-pairs.ts scheduler --rounds=8 \
  base="$D/base.bin" control="$D/control.bin" effect="$D/effect.bin" > scheduler.ndjson
bun scripts/benchmark/compiled-pairs-summary.ts startup.ndjson base
```

For `root-import`, replace every `import * as X from "effect/X"` in `src/server/` with `import { X } from "effect"`.
