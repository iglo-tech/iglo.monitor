# Effect runtime: cost and budget (FND-005)

What adding the Effect runtime and one ported job costs, and the budget for the rest of Stage F.

## Result

Before is `52750c2d`. After is `1756ac53`: `effect` and `@effect/platform-bun` 4.2.1, the runtime, and the
`clear-old-data` port. It was measured before PR #247 was rebased; in the history of `main` the same change is
`92f35549`. The control is the "before" executable under a second name, so its difference is noise.

| Metric (median)                    | Before      | After       | Paired difference (95% interval) | Control difference     |
| ---------------------------------- | ----------- | ----------- | -------------------------------- | ---------------------- |
| Executable (bytes)                 | 222,337,696 | 226,384,544 | +4,046,848 (+1.8%)               | 0                      |
| Ready (ms)                         | 58          | 70          | +7 (+5 to +18)                   | +8 (−9 to +16)         |
| Startup RSS, 1 s after ready (KiB) | 54,158      | 59,752      | +5,592 (+5,408 to +5,828)        | +48 (−36 to +80)       |
| Idle RSS, 5 s after ready (KiB)    | 54,126      | 59,752      | +5,602 (+5,380 to +5,764)        | +56 (−52 to +92)       |
| of which anonymous (KiB)           | 6,704       | 7,818       | +1,128 (+1,094 to +1,176)        | −12 (−24 to 0)         |
| RSS with 50 active monitors (KiB)  | 63,590      | 68,738      | +5,168 (+4,412 to +5,988)        | −310 (−544 to +540)    |
| of which anonymous (KiB)           | 14,856      | 16,014      | +1,022 (+248 to +1,540)          | −252 (−400 to +604)    |
| Scheduler lag, median (ms)         | 0.19        | 0.20        | +0.01 (−0.01 to +0.02)           | +0.01 (−0.03 to +0.02) |
| Scheduler lag, p95 (ms)            | 2.71        | 2.61        | +0.05 (−0.53 to +0.38)           | −0.10 (−0.36 to +0.32) |
| Scheduler lag, p99 (ms)            | 7.46        | 7.13        | +0.05 (−1.63 to +1.13)           | −0.86 (−3.46 to +0.09) |
| CPU for 30 s with 50 monitors (ms) | 1,590       | 1,550       | −10 (−40 to +30)                 | +20 (−50 to +60)       |

- **Memory grows by about 5.5 MiB when idle.** 1.1 MiB of it is anonymous. The rest is pages of the executable, which the
  kernel can drop and read again.
- **Scheduler lag and CPU did not change measurably.** The differences are as small as those of the control.
- **Startup time is inconclusive.** The control differs from the same file by as much as the change does.
- **A source run starts later:** median 303 ms against 214 ms (nine alternating pairs of `bun src/server/server.ts` on a
  busy host, no control). It affects development and tests, not the executable. Stopping takes the same time, about 2.1 s.
- Most of this is paid once, by loading the runtime. Later rewrites add their own code but not a second runtime.

### RSS depends on the page cache

An earlier version of this report said +11 MiB. It compared executables that had been written in different ways. RSS
counts the mapped pages of the executable, and how many the kernel maps at once depends on how the file entered the page
cache. The same bytes gave these values, with two copies of each file and two runs of each copy (XFS):

| State of the file                | Before, RSS (KiB) | After, RSS (KiB) | Anonymous part, before and after (KiB) |
| -------------------------------- | ----------------- | ---------------- | -------------------------------------- |
| Copied                           | 56,520 to 57,500  | 61,444 to 62,836 | 7,212 to 7,244, 8,328 to 8,372         |
| Dropped from the cache, then run | 56,288 to 57,752  | 61,388 to 62,548 | 7,200 to 7,260, 8,320 to 8,376         |
| Dropped, then read in full       | 73,180 to 79,012  | 80,796 to 85,680 | 7,196 to 7,216, 8,316 to 8,336         |

(These runs started at the same time, so RSS is a little higher than in the main table.) Therefore `compiled-pairs.ts`
copies every executable the same way first, a control that disagrees makes an RSS comparison invalid, and the hard limit
below is on anonymous memory, which does not depend on the cache.

### Import style

`import { Effect } from "effect"` loads the whole package. The `root` variant is `891000a1` written that way, compared
with `891000a1` itself. It adds 3,244,032 bytes to the executable, 2.0 MiB of startup RSS (1.8 to 2.3), and 0.5 MiB of
anonymous memory. [The house style](../effect.md#imports) therefore imports each module by its path.

## Budget for Stage F

**Agreed on 2026-12-23.** The limits cover the growth over all of Stage F. The Stage F gate (#120) checks the
finished rewrite against them, with `52750c2d` as the base, a control in the same run, and all executables prepared alike.

| Metric                                         | Before   | Now                  | Limit                           |
| ---------------------------------------------- | -------- | -------------------- | ------------------------------- |
| Anonymous memory, idle (**hard limit**)        | 6.5 MiB  | +1.1 MiB             | +4 MiB                          |
| Anonymous memory, 50 monitors (**hard limit**) | 14.5 MiB | +1.0 MiB             | +6 MiB                          |
| Executable                                     | 222.3 MB | +4.0 MB (+1.8%)      | +5% (233.5 MB)                  |
| Idle RSS                                       | 52.9 MiB | +5.5 MiB             | +12 MiB                         |
| CPU, 50 monitors with a 1 s interval           | 5.3%     | No measurable change | +10% of the value before (5.8%) |
| Scheduler lag, p95                             | 2.7 ms   | No measurable change | +2 ms                           |
| Ready                                          | 58 ms    | +7 ms, inconclusive  | +50 ms, on a quiet host only    |

- Each rewrite uses a part of the limits; they are not per rewrite. CPU is the share of one core.
- The larger allowance with 50 monitors leaves about 40 KiB for the fibers and state of each monitor.
- They keep the idle process under about 65 MiB, 6% of the 1 GB, 1 vCPU host in the
  [scale envelope](../north-star.md#scale-envelope).
- The lag allowance is fixed, because "no measurable increase" depends on the noise of the day: in an earlier run on this
  host the control alone differed by +0.9 ms at p95. A failed lag result on a loaded host means "measure
  again", not that the limit is exceeded.

### Interim state on 2026-12-26

After is `f0165622`, which has the same files as `c7243ddd` on `main`: the first parts of #112 to #116 and #119. Measured
with the method below. Growth is the median of the paired differences with its 95% interval.

| Metric (median)               | Base     | After     | Growth                     | Control                 | Limit   |
| ----------------------------- | -------- | --------- | -------------------------- | ----------------------- | ------- |
| Anonymous memory, idle        | 8.46 MiB | 10.40 MiB | +1.95 MiB (+1.91 to +2.02) | 0.00 MiB                | +4 MiB  |
| Anonymous memory, 50 monitors | 15.6 MiB | 17.6 MiB  | +1.9 MiB (+1.7 to +4.4)    | +0.1 MiB (−0.2 to +1.9) | +6 MiB  |
| Idle RSS                      | 54.6 MiB | 62.6 MiB  | +8.0 MiB (+7.7 to +8.0)    | 0.0 MiB                 | +12 MiB |
| CPU for 30 s with 50 monitors | 880 ms   | 910 ms    | +15 ms (0 to +50), 1.7%    | 0 ms (−10 to +20)       | +10%    |
| Scheduler lag, p95            | 0.89 ms  | 0.92 ms   | +0.03 ms (−0.01 to +0.07)  | −0.01 ms                | +2 ms   |
| Ready                         | 43 ms    | 50 ms     | +7 ms (+5 to +9)           | 0 ms (−4 to +2)         | +50 ms  |
| Executable                    | 222.3 MB | 218.9 MB  | −3.4 MB                    | 0                       | +5%     |

**Compare only the growth over the base from the same run with a limit, never a total.** The base itself needs 8.46 MiB
here, not the 6.5 MiB of the table above. The same machine measured both values, three days apart, and the cause is not
known. In a separate run, whose raw data is not kept, a second machine gave 6.3 MiB for the base and almost the same
growth, +1.9 MiB. A total of 10.4 MiB is therefore not "close to 6.5 + 4".

Idle anonymous memory after each step, in the same run:

| `main` at                                        | Growth over the base |
| ------------------------------------------------ | -------------------- |
| `885cb8b6`: the Effect runtime (#108)            | +1.12 MiB            |
| `fcb9bc0a`: also #110 and #111                   | +1.58 MiB            |
| `4706a996`: also the first part of #112          | +1.71 MiB            |
| `55266d99`: also the first parts of #113 to #116 | +1.91 MiB            |
| `c7243ddd`                                       | +1.95 MiB            |

- More than half of the growth came with the runtime. The steps also contain fixes that were merged between them, so
  the numbers are not the cost of the rewrites alone.
- Idle RSS has used the largest part of its limit, two thirds.
- The host was not quiet during the startup rounds, so take Ready as a rough value. The load average was 0.3 to 8.6 then,
  and below 1.2 during the scheduler rounds.

There were 10 startup rounds and 8 scheduler rounds. Raw data: [startup](effect-runtime-interim-startup.ndjson),
[scheduler](effect-runtime-interim-scheduler.ndjson).

## Two older questions

- **RSS after SCOPE-001 (#224) did not rise.** The reported +3.67% came from executables in different states. With both
  prepared alike, `aa02c370` uses 1.9 MiB **less** startup RSS than its parent `8bd044d4` (interval 1.8 to 2.2 MiB less,
  6 of 6 pairs, control −0.01 MiB), and 0.7 MiB less anonymous memory.
- **Startup after the socket handler extraction (#68).** Still open. It needs a quiet host, and the load average here
  was never below 13.

## Method

Linux x64, Ubuntu 26.04.1, Ryzen 5 5600 (6 cores, 12 threads), 30 GiB RAM, XFS, Bun 1.5.0, native AOT executables from
`bun run build`. The host is shared and was busy: the load average was 13 to 78 during the startup rounds and
15 to 124 during the scheduler rounds, and is recorded with every run. That makes times noisy. Memory is steady, as
the control shows.

- **Startup:** 16 rounds, one process at a time, in an order that rotates and reverses. Each run has a fresh copy of the
  database template and no monitors. Ready means the first 200 response from `/`. Memory comes from `/proc`.
- **Scheduler lag:** 8 rounds. 50 HTTP monitors with a 1 s interval check a local server, which records when requests
  arrive. Lag is the gap between two checks of one monitor minus the interval. Recording starts 45 s after the start,
  when all monitors run, and lasts 30 s, about 1,450 checks. The three variants run at the same time, so that outside
  load hits all of them. The startup rounds ran during the first scheduler rounds.
- **Import style and SCOPE-001:** 6 startup rounds each.
- Round −1 warms the cache and is not counted. Intervals are 95% bootstrap intervals of the median paired difference.
- This is a synthetic load on one machine. It does not cover ingest, browser checks, arm64 or musl.

Raw data: [startup](effect-runtime-startup.ndjson), [scheduler](effect-runtime-scheduler.ndjson),
[import style](effect-runtime-import-style.ndjson), [SCOPE-001](effect-runtime-scope-001.ndjson).

## CPU of a single operation

`compiled-pairs.ts` measures a whole server, and on a busy host its CPU time moves by more than one changed call costs.
[`cpu-per-operation.ts`](../../scripts/benchmark/cpu-per-operation.ts) runs a fixed number of operations in one process
instead, with the variants in alternating order and the baseline twice. The difference between the two baselines is the
noise, so the result says itself how far to trust it. An instruction count would be steadier still, but reading it needs
a permission that our hosts do not give.

There are two modes. `dense` calls in a loop. `paced` pauses for 1 ms before each call, as in a server that is mostly
idle. Read them like this:

- **Compare variants, never single values.** A `paced` value contains the cost of the pause itself: an empty call shows
  about 14 to 18 µs. Always include an empty call, and subtract it or the baseline.
- **`paced` also enlarges the difference.** After a pause the caches are cold and other threads of the process run too. A
  call that takes 1 µs in a loop adds about 4 µs there. So take `dense` as the lower and `paced` as the upper estimate.
- **A small difference says nothing.** The two baselines differed by 1 to 3 µs in `paced`. Treat a difference of a few
  µs there as none, and look at `dense`.

For the maintenance gate (#403), the medians were:

| Variant      | `dense` (µs) | `paced` (µs) |
| ------------ | -----------: | -----------: |
| Empty call   |          0.2 |           18 |
| Without gate |          0.9 |           22 |
| With gate    |         12.9 |           65 |
| Gate alone   |           12 |     about 40 |

The gate therefore costs between 12 and about 40 µs for each check of a monitor, 0.8% to 2.5% of the about 1,580 µs that a
check takes.

## The database in a layer (#110)

Compiled binaries, 12 alternating rounds with a database of the current version and no monitors. Before is `ebc36b85`,
after is the change of #110 shortly before its last corrections. The control is "before" a second time.

| Metric (median)                     | Before    | After     | Paired difference (95% interval) | Control difference |
| ----------------------------------- | --------- | --------- | -------------------------------- | ------------------ |
| Executable                          | 217.23 MB | 216.95 MB | −0.28 MB                         | 0                  |
| Ready                               | 129 ms    | 109 ms    | −23 ms (−68 to −5)               | −25 ms (−62 to −5) |
| Idle, anonymous memory              | 8.65 MiB  | 8.83 MiB  | +0.13 MiB (+0.10 to +0.19)       | +0.01 MiB          |
| Idle RSS                            | 59.3 MiB  | 59.4 MiB  | +0.16 MiB (+0.09 to +0.29)       | −0.08 MiB          |
| Stop, nothing runs (source)         | 2.03 s    | 2.03 s    | none                             | not measured       |
| Stop, a request runs 4.5 s (source) | 4.51 s    | 4.51 s    | none                             | not measured       |

The host was busy (load about 80), so only the comparison with the control counts: the start takes as long as before. The
stop was measured in three rounds. Raw data of the start: [startup](database-layer-startup.ndjson).

## The notification core and three providers (#117)

Compiled binaries, with the other providers still in their old form. Before is `ec26cf5a`, after is `39a1f2d9`. The
control is "before" a second time.

| Metric (median)               | Before   | After    | Paired difference (95% interval) | Control difference          |
| ----------------------------- | -------- | -------- | -------------------------------- | --------------------------- |
| Executable                    | 217.3 MB | 217.3 MB | −64 KiB                          | 0                           |
| Ready                         | 68 ms    | 70 ms    | +4 ms (−4 to +8)                 | −1 ms (−3 to +20)           |
| Idle, anonymous memory        | 8.90 MiB | 8.88 MiB | +12 KiB (−80 to +36)             | +68 KiB (−84 to +124)       |
| Idle RSS                      | 59.7 MiB | 59.8 MiB | +122 KiB (−40 to +308)           | −22 KiB (−92 to +116)       |
| 50 monitors, anonymous memory | 17.5 MiB | 17.3 MiB | −232 KiB (−668 to +204)          | −1,386 KiB (−3,492 to +720) |
| CPU for 30 s with 50 monitors | 1,270 ms | 1,275 ms | +5 ms (0 to +10)                 | +30 ms (+10 to +50)         |
| Scheduler lag, p95            | 0.98 ms  | 0.94 ms  | −0.03 ms (−0.06 to −0.01)        | −0.01 ms (−0.02 to +0.01)   |

Nothing changed measurably. The start has 8 rounds. **The run with 50 monitors has only 2**, so its intervals are just
the two values: it rules out a jump, but not a difference below about 1.5 MiB. The load average was 4 to 8. No message
was sent during the measurement, so it does not cover the cost of a delivery. Raw data:
[startup](notification-core-startup.ndjson), [scheduler](notification-core-scheduler.ndjson).

## The check of a monitor (#112)

Compiled binaries, 50 monitors with a 1 s interval, 16 rounds. Before is `acf907b7`. "R1" is `30b168d2`, the first part of
#115, which the check needs. After is `3a28751b`: R1 and the check, the pushes and the alerts in Effect, before the last
merges. The control is "before" a second time.

| Metric (median)    | Before    | After     | Paired difference (95% interval) | R1 alone                    | Control difference         |
| ------------------ | --------- | --------- | -------------------------------- | --------------------------- | -------------------------- |
| Executable         | 218.42 MB | 218.26 MB | −160 KiB                         | −128 KiB                    | 0                          |
| CPU for 30 s       | 1,295 ms  | 1,290 ms  | 0 ms (−40 to +20)                | +5 ms (−20 to +20)          | −5 ms (−20 to 0)           |
| Anonymous memory   | 19.2 MiB  | 20.9 MiB  | +778 KiB (+206 to +3,944)        | +914 KiB (−188 to +1,950)   | −8 KiB (−1,235 to +3,820)  |
| RSS                | 71.7 MiB  | 73.3 MiB  | +618 KiB (+276 to +3,840)        | +1,126 KiB (−212 to +1,992) | +62 KiB (−1,382 to +3,964) |
| Scheduler lag, p95 | 1.20 ms   | 1.25 ms   | +0.05 ms (+0.02 to +0.20)        | +0.02 ms (−0.03 to +0.08)   | +0.02 ms (−0.02 to +0.05)  |

- **CPU did not change measurably:** about 0.89 ms for each check, before and after.
- **Other jobs ran at the same time in the second half**, with a load average of up to 28. In the first 8 rounds, which
  were almost undisturbed, the check and R1 together took 0.5% more CPU.
- **Memory is less certain.** It was higher in 12 of 16 rounds, but the control varies as much as the whole interval.
- **The time until the server is ready is left out**, because the control differs by more than a second.

Raw data: [scheduler](monitor-check-scheduler.ndjson).

## The running maintenances (#112)

Compiled binaries, 12 alternating rounds on a quiet host (load below 1.5 in the median), without monitors. Before is
`cad35792`, after is `4d972192`, which has the maintenances in a service. The control is "before" a second time.

| Metric (median)                          | Before    | After     | Paired difference (95% interval) | Control difference     |
| ---------------------------------------- | --------- | --------- | -------------------------------- | ---------------------- |
| Executable                               | 218.57 MB | 218.67 MB | +96 KiB                          | 0                      |
| Ready, no maintenance                    | 48.4 ms   | 48.5 ms   | +0.2 ms (−1.7 to +0.4)           | +0.2 ms (−0.2 to +2.4) |
| Ready, 200 active maintenances           | 95.6 ms   | 101 ms    | +5.2 ms (+4.1 to +6.1)           | −0.7 ms (−2.0 to +0.7) |
| Idle, anonymous memory, no maintenance   | 10.1 MiB  | 10.1 MiB  | +34 KiB (+10 to +62)             | +10 KiB (−14 to +34)   |
| Idle, anonymous memory, 200 maintenances | 31.2 MiB  | 31.3 MiB  | +84 KiB (−74 to +250)            | +56 KiB (−210 to +142) |
| Idle RSS, no maintenance                 | 62.0 MiB  | 62.6 MiB  | +648 KiB (+506 to +742)          | −46 KiB (−84 to +32)   |
| Idle RSS, 200 maintenances               | 83.9 MiB  | 84.6 MiB  | +754 KiB (+494 to +876)          | −46 KiB (−168 to +116) |

- **The start costs about 26 µs more for each active maintenance.** 100 of the 200 had an open window.
- **The higher RSS is almost only mapped pages of the executable.** Anonymous memory hardly changes.

Raw data: [no maintenance](maintenances-startup.ndjson), [200 maintenances](maintenances-startup-200.ndjson).

## All notification providers (#117)

Compiled binaries, after the last provider and the removal of the old code. Before is `ec26cf5a`, as in the section
above, after is `2bf776a6`. The control is "before" a second time.

| Metric (median)               | Before   | After    | Paired difference (95% interval) | Control difference        |
| ----------------------------- | -------- | -------- | -------------------------------- | ------------------------- |
| Executable                    | 217.3 MB | 218.1 MB | +0.8 MB                          | 0                         |
| Ready                         | 49 ms    | 52 ms    | +2 ms (0 to +7)                  | +2 ms (−2 to +17)         |
| Idle, anonymous memory        | 9.99 MiB | 10.1 MiB | +32 KiB (−12 to +84)             | −4 KiB (−136 to +20)      |
| Idle RSS                      | 60.6 MiB | 61.9 MiB | +1,278 KiB (+1,140 to +1,336)    | −78 KiB (−220 to +152)    |
| 50 monitors, anonymous memory | 18.6 MiB | 16.9 MiB | −1,698 KiB (−2,572 to +2,308)    | −124 KiB (−740 to −36)    |
| CPU for 30 s with 50 monitors | 990 ms   | 1,015 ms | +25 ms (0 to +40)                | −20 ms (−30 to 0)         |
| Scheduler lag, p95            | 0.83 ms  | 0.86 ms  | +0.03 ms (+0.01 to +0.05)        | +0.01 ms (−0.02 to +0.13) |

- The idle RSS grows by 1.2 MiB. These are file-backed pages, not anonymous memory.
- Every difference is within what the [budget](#budget-for-stage-f) allows for all of Stage F.
- "After" also contains the other changes on `main` between the two commits, so not all of the growth comes from the
  providers.
- The start has 8 rounds, at a load average of 3 to 13. The run with 50 monitors has 4 rounds, at 0.2 to 1.5. No message was
  sent, so the cost of a delivery is not covered.

The executable over the course of the rewrite, with a limit of 233.5 MB:

| Commit                                      | Executable |
| ------------------------------------------- | ---------- |
| `ec26cf5a`, before                          | 217.3 MB   |
| `39a1f2d9`, the core and three providers    | 217.3 MB   |
| `800b116d`, 48 of 94 providers              | 217.9 MB   |
| `2bf776a6`, all providers, old code removed | 218.1 MB   |
| `3334e04d`, with later changes of `main`    | 218.7 MB   |

The size halfway through the batches (`800b116d`, 217,860,768 bytes) was measured afterwards, from a build of that commit of
`main`.

The backend suite, which includes the contract suite, passes on `3334e04d`: 6,564 tests passed, 7 skipped, none failed.
Raw data: [startup](notification-final-startup.ndjson), [scheduler](notification-final-scheduler.ndjson).

## Reproduction

In separate clean clones of both commits, with `D` as an empty directory on disk:

```bash
bun install --frozen-lockfile && bun run build --outfile="$D/base.bin"     # at 52750c2d
bun install --frozen-lockfile && bun run build --outfile="$D/effect.bin"   # at 1756ac53
bun scripts/benchmark/compiled-pairs.ts startup --rounds=16 \
  base="$D/base.bin" control="$D/base.bin" effect="$D/effect.bin" > startup.ndjson
bun scripts/benchmark/compiled-pairs.ts scheduler --rounds=8 \
  base="$D/base.bin" control="$D/base.bin" effect="$D/effect.bin" > scheduler.ndjson
bun scripts/benchmark/compiled-pairs-summary.ts startup.ndjson base
```

For SCOPE-001, build `8bd044d4` and `aa02c370` the same way. For `root`, replace every `import * as X from "effect/X"`
in `src/server/` with `import { X } from "effect"`. To drop a file from the page cache, run
`sync FILE && dd of=FILE oflag=nocache conv=notrunc,fdatasync count=0`.
