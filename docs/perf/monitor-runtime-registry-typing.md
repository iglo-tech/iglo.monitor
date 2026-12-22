# Monitor runtime registry typing: startup benchmark on Bun 1.5.0

Date: 2026-12-22. Host: linux x64, 12 cores, shared with other workers. The 1-minute load average was 28.5–55.1 across the logged benchmark runs (36 readings: before and after each batch A run, and before each batch B run), so absolute numbers are not comparable with other hosts or with an idle machine.

Compared: `origin/main` at `aa02c370a1a2` (side `main`) and the branch at `fd70ff44f111` (side `branch`), the commit that was benchmarked. It contains the registry typing and the probe fix. Later commits on the branch change only types, tests and docs, plus the `isLoadedMonitor` predicate, which returns the same result. They were not benchmarked again. The two trees were extracted with `git archive` to directories of the same path length, then built with `bun run build`. The generated frontend bundle is byte-identical in both trees. The binaries differ because the registry code is compiled into them.

Bun versions: the benchmark runner, the probes and the source backend ran on Bun 1.5.0 (`bunVersion` in every report). The compiled binary is built by the repository's frozen compiler (`Bun 1.4.6-canary.1+eb0ed8adb --compile --aot`, see `scripts/build/build-binary.ts`), so the `compiled-binary` row measures that runtime, not Bun 1.5.0 itself.

## Probe fix needed on Bun 1.5.0

`scripts/benchmark/probes/minimal-bun.ts` ended with `await new Promise(() => {})`. Bun 1.5.0 treats that as an unsettled top-level await and exits with code 13 right after printing its `ready` line, so `startup-memory.ts` failed before measuring anything. The probe now keeps itself alive with `setInterval(() => {}, 2 ** 31 - 1)`. Both trees used this same probe for the measurements below. `minimal-bun-serve.ts` is unchanged because `Bun.serve` keeps the process alive.

## Method

Batch A: `bun scripts/benchmark/startup-memory.ts --trials=5 --warmup-ms=1000`, run from each tree. Three interleaved pairs (main, branch, main, branch, …), all four variants.

Batch B: the same command with `--variant=source-backend --trials=8` and then `--variant=compiled-binary --trials=8`, three interleaved pairs each.

Readiness is polled every 50 ms, so readiness values come in 50 ms steps. RSS is sampled after a 1 s warm-up. Raw reports for all runs are in [monitor-runtime-registry-typing.json](./monitor-runtime-registry-typing.json).

## Results

Batch A (median of all 15 trials per side, pooled across the three runs; values in parentheses are each run's median of five trials):

| Variant           | Readiness, main / branch                        | RSS MiB, main / branch                                    |
| ----------------- | ----------------------------------------------- | --------------------------------------------------------- |
| minimal-bun probe | 50 ms (50, 50, 50) / 50 ms (50, 50, 50)         | 16.00 (16.00, 16.02, 16.00) / 16.01 (16.00, 16.02, 16.01) |
| minimal-bun-serve | 52 ms (51, 52, 54) / 51 ms (51, 53, 51)         | 17.94 (17.89, 17.93, 17.95) / 17.94 (17.95, 17.93, 17.93) |
| source backend    | 167 ms (154, 170, 211) / 155 ms (153, 245, 112) | 47.98 (48.05, 47.98, 47.64) / 48.50 (49.54, 49.62, 48.19) |
| compiled binary   | 103 ms (103, 102, 103) / 103 ms (103, 105, 102) | 61.95 (61.85, 61.95, 61.95) / 63.57 (63.70, 63.59, 60.22) |

Batch B (median of all 24 trials per side, pooled across the three runs; values in parentheses are each run's median of eight trials):

| Variant         | Readiness, main / branch                                    | RSS MiB, main / branch                                    |
| --------------- | ----------------------------------------------------------- | --------------------------------------------------------- |
| source backend  | 156 ms (153.5, 154.5, 158.5) / 158 ms (156.5, 160.5, 162.0) | 48.16 (48.43, 48.01, 48.15) / 48.04 (47.86, 47.83, 49.65) |
| compiled binary | 104 ms (105.0, 103.0, 104.0) / 103 ms (104.5, 103.0, 103.0) | 61.52 (61.54, 61.35, 61.55) / 60.22 (60.11, 60.29, 60.18) |

## Reading the numbers

- Readiness is within one 50 ms poll step for the probes and the compiled binary. For the source backend, individual trials range from 102 to 254 ms on main and from 102 to 331 ms on the branch (all 39 trials per side, batches A and B), far wider than the difference between the medians.
- The RSS direction flips between batches. Compiled binary: branch is about 1.6 MiB higher in batch A and 1.3 MiB lower in batch B. Source backend: branch is about 0.5 MiB higher in batch A and 0.1 MiB lower in batch B. The same branch binary measured 63.7 and 63.6 MiB in its first two runs and 60.1–60.3 MiB in its last four, while main stayed at 61.4–62.0 MiB.
- The registry's factories, names and `check()` validation behave the same (see the equivalence check below). The compiled binaries still differ, so this does not rule out a layout effect.

Conclusion: these runs show no consistent startup or RSS difference, but they cannot bound one tightly: one unchanged binary moved by about 3.5 MiB between runs, more than any main/branch difference. A compiled RSS difference of 1 to 1.6 MiB is neither shown nor ruled out, and the gap from the unequal-path runs stays open (see below).

An earlier attempt put the two trees at paths of different lengths (`/var/tmp/agents/perf/main` against the worktree path). The compiled binaries then differed by about 0.6 MB, and compiled RSS was higher on the branch by +1.18, +0.94 and +1.14 MiB in three rounds. Equal-length paths removed the size gap, and the RSS sign then flipped between batches. So the earlier gap may be a path or layout effect, or host noise, and this run cannot separate the two. Those unequal-path numbers are not in the raw file. Settling it needs an idle host and more trials; that is a follow-up, not something this run proves.

## Runtime equivalence

Before benchmarking, the registry was loaded from each tree with the same script. It printed the optional and core type lists, the metadata from `createMonitorTypeList()`, the concrete class each name loads, the loaded-type list, the unknown-name result, the invalid-factory error messages, and the singleton behaviour of `get()`. The two outputs were byte-identical (`diff` empty). All 23 optional monitor types load under the same names with the same class names on both trees.

The same script was rerun after the later type and predicate commits, and its output is still identical to main.

The compiled-binary path is covered by `test/backend-test/notification-provider-loading.test.ts`, which builds `compiled-loader-smoke.ts` with `Bun.build({ compile })` and runs it.

## Reproduction

```bash
bun scripts/benchmark/startup-memory.ts --trials=5 --warmup-ms=1000
bun scripts/benchmark/startup-memory.ts --trials=8 --warmup-ms=1000 --variant=source-backend
bun scripts/benchmark/startup-memory.ts --trials=8 --warmup-ms=1000 --variant=compiled-binary
```

Run each command in a tree built with `bun run build`, alternate the trees, and keep the path lengths equal if you compare binaries.
