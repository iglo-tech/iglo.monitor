# Check loop in fibers: punctuality, CPU and memory (#112)

What it costs to run the check loop of each monitor in an Effect fiber instead of a chain of timers.

Before is `7360c79e`, after is `50b9251f`, the check loop on top of it. Both are compiled binaries for Linux x64. The
control is the "before" binary under a second name, so its difference is noise.

## 50 monitors with an interval of one second

Three rounds on a shared 12-core host, load 4 to 12. In each round the three servers run at the same time. Every value
covers 30 s and about 1,450 checks. The table shows medians. A difference is the median of the differences within a
round, with the lowest and the highest one:

| Metric                     | Before | Control | After  | After − before            | Control − before       |
| -------------------------- | ------ | ------- | ------ | ------------------------- | ---------------------- |
| Scheduler lag, median (ms) | 0.16   | 0.10    | 0.25   | +0.04 (+0.02 to +0.10)    | 0.00 (−0.07 to +0.01)  |
| Scheduler lag, p95 (ms)    | 1.12   | 1.08    | 1.15   | +0.03 (+0.03 to +0.22)    | +0.01 (−0.05 to +0.14) |
| Scheduler lag, p99 (ms)    | 3.97   | 6.11    | 3.54   | −0.23 (−0.43 to +0.70)    | +0.24 (−0.39 to +3.36) |
| CPU in 30 s (ms)           | 1,730  | 1,720   | 1,780  | +50 (+10 to +50)          | −10 (−40 to 0)         |
| RSS (KiB)                  | 73,160 | 72,604  | 70,788 | −2,124 (−5,048 to −1,256) | −556 (−1,360 to −412)  |
| of which anonymous (KiB)   | 19,420 | 19,112  | 17,408 | −2,012 (−4,620 to −980)   | −620 (−1,432 to −240)  |

- **The number of checks is the same, and none is noticeably late.** Both versions made 1,449 to 1,450 checks in each
  round. The lag grows by a few hundredths of a millisecond. The
  [Stage F budget](effect-runtime.md#budget-for-stage-f) allows 2 ms at p95.
- **CPU grows by up to 3%,** about 0.03 ms for each check. It was higher in all three rounds, so it is probably real.
  The budget allows 10% for all of Stage F.
- **Memory does not grow.** It was lower in all three rounds, but three rounds are too few to promise a saving.

## Without monitors

Two rounds, load about 3, one server at a time:

| Metric (median)                 | Before      | Control     | After       |
| ------------------------------- | ----------- | ----------- | ----------- |
| Executable (bytes)              | 217,746,080 | 217,746,080 | 217,746,080 |
| Ready (ms)                      | 47          | 49          | 50          |
| Idle RSS, 5 s after ready (KiB) | 63,060      | 62,918      | 62,662      |
| of which anonymous (KiB)        | 10,402      | 10,350      | 10,362      |

Nothing changed measurably. The two executables differ, but the size of the file moves in larger steps.

## Limits

- Three and two rounds show a large change, not a small one.
- The `readyMs` values in the scheduler file say nothing about the server. The benchmark starts its three servers one
  after the other in the same process, and the one that it starts first is noticed last.
- A start, a pause and a shutdown with many monitors were not measured again. They were for the
  [lifecycle service](monitor-lifecycle.md).

## Reproduce

The raw results are in `monitor-loop-scheduler.ndjson` and `monitor-loop-startup.ndjson`. Round −1 is a warm-up and is not
counted.

```bash
bun scripts/benchmark/compiled-pairs.ts scheduler --rounds=3 before=./before after=./after control=./before
bun scripts/benchmark/compiled-pairs.ts startup --rounds=2 before=./before after=./after control=./before
bun scripts/benchmark/compiled-pairs-summary.ts results.ndjson before
```
