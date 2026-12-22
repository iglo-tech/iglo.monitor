# Monitor runtime registry typing: startup benchmark on Bun 1.5.0

Date: 2026-12-22. Host: linux x64, 12 cores, shared with other workers. The 1-minute load average was 35–55 during the runs, so absolute numbers are not comparable with other hosts or with an idle machine.

Compared: `origin/main` at `aa02c370a1a2` (side `main`) and the PR head at `fd70ff44f111` (side `branch`, which contains the registry typing and the benchmark probe fix). The two trees were extracted with `git archive` to directories of the same path length, then built with `bun run build`. The generated frontend bundle is byte-identical in both trees. The binaries differ because the registry code is compiled into them.

Bun versions: the benchmark runner, the probes and the source backend ran on Bun 1.5.0 (`bunVersion` in every report). The compiled binary is built by the repository's frozen compiler (`Bun 1.4.6-canary.1+eb0ed8adb --compile --aot`, see `scripts/build/build-binary.ts`), so the `compiled-binary` row measures that runtime, not Bun 1.5.0 itself.

## Probe fix needed on Bun 1.5.0

`scripts/benchmark/probes/minimal-bun.ts` ended with `await new Promise(() => {})`. Bun 1.5.0 treats that as an unsettled top-level await and exits with code 13 right after printing its `ready` line, so `startup-memory.ts` failed before measuring anything. The probe now keeps itself alive with `setInterval(() => {}, 2 ** 31 - 1)`. Both trees used this same probe for the measurements below. `minimal-bun-serve.ts` is unchanged because `Bun.serve` keeps the process alive.

## Method

Batch A: `bun scripts/benchmark/startup-memory.ts --trials=5 --warmup-ms=1000`, run from each tree. Three interleaved pairs (main, branch, main, branch, …), all four variants.

Batch B: the same command with `--variant=source-backend --trials=8` and then `--variant=compiled-binary --trials=8`, three interleaved pairs each.

Readiness is polled every 50 ms, so readiness values come in 50 ms steps. RSS is sampled after a 1 s warm-up. Raw reports for all runs are in [monitor-runtime-registry-typing.json](./monitor-runtime-registry-typing.json).

## Results

Batch A (medians across three runs, each run median of five trials):

| Variant           | Readiness main / branch |                                             RSS main / branch (MiB) |
| ----------------- | ----------------------: | ------------------------------------------------------------------: |
| minimal-bun probe |           50 ms / 50 ms |                                                       16.00 / 16.01 |
| minimal-bun-serve |           52 ms / 51 ms |                                                       17.94 / 17.94 |
| source backend    |         167 ms / 155 ms | 47.98 / 48.50 (per run: 48.05, 47.98, 47.64 vs 49.54, 49.62, 48.19) |
| compiled binary   |         103 ms / 103 ms | 61.95 / 63.57 (per run: 61.85, 61.95, 61.95 vs 63.70, 63.59, 60.22) |

Batch B (medians across three runs, each run median of eight trials):

| Variant         | Readiness main / branch |                                             RSS main / branch (MiB) |
| --------------- | ----------------------: | ------------------------------------------------------------------: |
| source backend  |         156 ms / 158 ms | 48.16 / 48.04 (per run: 48.43, 48.01, 48.15 vs 47.86, 47.83, 49.65) |
| compiled binary |         104 ms / 103 ms | 61.52 / 60.22 (per run: 61.54, 61.35, 61.55 vs 60.11, 60.29, 60.18) |

## Reading the numbers

- Readiness is within one 50 ms poll step for the probes and the compiled binary. For the source backend the trial range under load is about 100–330 ms on both sides, which is wider than any difference between the medians.
- The RSS direction flips between batches. Compiled binary: branch is about 1.6 MiB higher in batch A and 1.3 MiB lower in batch B. Source backend: branch is about 0.5 MiB higher in batch A and 0.1 MiB lower in batch B.
- Nothing in the runtime path changed. The registry's factories, names, and `check()` validation are identical, as shown by the equivalence check below, so there is no mechanism that would give a consistent startup or memory shift.

Conclusion: with equal-length paths, the typing change shows no consistent startup or RSS difference. On this loaded host, the benchmark resolves differences of roughly ±1.5 MiB RSS and ±100 ms readiness only as noise. The unexplained ~1 MiB compiled RSS gap from the unequal-path runs stays open (see below).

An earlier attempt put the two trees at paths of different lengths (`/var/tmp/agents/perf/main` against the worktree path). The compiled binaries then differed by about 0.6 MB, and compiled RSS was higher on the branch by +1.18, +0.94 and +1.14 MiB in three rounds. Equal-length paths removed the size gap, and the RSS sign then flipped between batches. So the earlier gap may be a path or layout effect, or host noise, and this run cannot separate the two. Those unequal-path numbers are not in the raw file. Settling it needs an idle host and more trials; that is a follow-up, not something this run proves.

## Runtime equivalence

Before benchmarking, the registry was loaded from each tree with the same script. It printed the optional and core type lists, the metadata from `createMonitorTypeList()`, the concrete class each name loads, the loaded-type list, the unknown-name result, the invalid-factory error messages, and the singleton behaviour of `get()`. The two outputs were byte-identical (`diff` empty). All 23 optional monitor types load under the same names with the same class names on both trees.

The compiled-binary path is covered by `test/backend-test/notification-provider-loading.test.ts`, which builds `compiled-loader-smoke.ts` with `Bun.build({ compile })` and runs it.

## Reproduction

```bash
bun scripts/benchmark/startup-memory.ts --trials=5 --warmup-ms=1000
bun scripts/benchmark/startup-memory.ts --trials=8 --warmup-ms=1000 --variant=source-backend
bun scripts/benchmark/startup-memory.ts --trials=8 --warmup-ms=1000 --variant=compiled-binary
```

Run each command in a tree built with `bun run build`, alternate the trees, and keep the path lengths equal if you compare binaries.
