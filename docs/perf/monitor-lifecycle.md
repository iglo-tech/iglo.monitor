# Monitor lifecycle service: cost of a start, a pause and a shutdown (#112)

What moving the start, pause and stop of monitors into the Effect service `MonitorLifecycle` costs.

Before is `5d0439d8`, after is `95a07b1e`, which adds the service to it. Both are compiled binaries for Linux x64. The
control is the "before" binary under a second name, so its difference is noise. The later commits of the same pull
request are not in the "after" binary: the check of monitor IDs, and the merges of `main`.

## Starts, pauses and the shutdown

Six rounds on a shared 12-core host that was quiet at the time, load 2 to 4. Each round uses a new
database with 200 HTTP monitors and a local target. One client sends all 200 commands at once. A resume ends when the
first check of every monitor is stored.

Median, with the lowest and highest round. The last column is the median of the differences within a round:

| 200 monitors             | Before           | Control          | After            | After − before |
| ------------------------ | ---------------- | ---------------- | ---------------- | -------------- |
| First resume, time (ms)  | 265 (260–275)    | 268 (260–287)    | 273 (270–280)    | +7.5           |
| First resume, CPU (ms)   | 220 (210–230)    | 220 (210–240)    | 230 (230–240)    | +15            |
| Pause, time (ms)         | 70 (62–72)       | 67 (62–72)       | 77 (72–82)       | +10            |
| Pause, CPU (ms)          | 70 (60–70)       | 70 (60–70)       | 70 (60–80)       | +5             |
| Second resume, time (ms) | 208 (203–208)    | 206 (198–214)    | 216 (208–235)    | +8             |
| Second resume, CPU (ms)  | 175 (170–190)    | 170 (170–180)    | 190 (180–210)    | +10            |
| Shutdown, time (ms)      | 2015 (2015–2023) | 2019 (2016–2024) | 2023 (2007–2024) | +4             |

- A pause or a resume takes about 0.05 ms longer per monitor when 200 are sent at once. The CPU time is counted in steps
  of 10 ms, so its differences are rough.
- The shutdown did not change measurably. 2 s of it are a fixed wait.

## Size, start and idle memory

Twelve rounds with an empty database, load 2 to 92, because other work on the host had just ended:

| Metric (median)                 | Before      | After       | Paired difference (95% interval) | Control difference |
| ------------------------------- | ----------- | ----------- | -------------------------------- | ------------------ |
| Executable (bytes)              | 217,057,952 | 217,549,472 | +491,520 (+0.2%)                 | 0                  |
| Ready (ms)                      | 76          | 75          | +1 (−5 to +15)                   | 0 (−3 to +7)       |
| Idle RSS, 5 s after ready (KiB) | 61,420      | 61,522      | +110 (−48 to +206)               | +26 (−80 to +216)  |
| of which anonymous (KiB)        | 9,116       | 9,146       | +36 (−46 to +60)                 | +8 (−58 to +46)    |

- Only the size changed measurably. It uses 0.5 MB of the [Stage F budget](effect-runtime.md#budget-for-stage-f), which
  allows 11.1 MB. Of the 4 MiB for anonymous memory it uses nothing that these rounds can show.
- The time until the server is ready is inconclusive: the budget asks for a quiet host, and this one was not.

## Not measured

- The check loop was still the old one at that time, so scheduler lag, memory with 50 monitors and the cost of a check were not
  measured again. See [the check loop](monitor-loop.md) for them.
- A server start with 200 active monitors was not timed: it waits 300 to 1000 ms between two monitors on purpose.

## Reproduce

The raw results are in `monitor-lifecycle.ndjson` and `monitor-lifecycle-startup.ndjson`. With the two binaries in the
current directory, alternate the first command over `before`, `control` (the "before" binary) and `after`. The second
command ran three times. Join the three outputs in `startup.ndjson` and number their rounds on from 0 to 11, because the
summary pairs the runs by round:

```bash
IGLO_MONITOR_BINARY=$PWD/before bun scripts/benchmark/monitor-lifecycle.ts before
bun scripts/benchmark/compiled-pairs.ts startup --rounds=4 --template=out/kuma.db \
    before=$PWD/before control=$PWD/before after=$PWD/after > batch-1.ndjson
bun scripts/benchmark/compiled-pairs-summary.ts startup.ndjson before
```
