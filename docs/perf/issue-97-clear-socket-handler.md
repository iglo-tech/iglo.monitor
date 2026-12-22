# Clear socket handler extraction: startup performance (#97, PR #65)

The `clearEvents`, `clearHeartbeats` and `clearStatistics` socket handlers move out of `src/server/server.ts` into
`src/server/socket-handlers/clear-socket-handler.ts`. The change is a move with explicit arguments. It does not change
what runs at startup beyond one extra module import and one registration call per socket connection.

## Setup

- Bun `1.5.0` (Linux x64), one shared host with other workers running, so run-to-run noise is expected.
- Benchmark: `scripts/benchmark/startup-memory.ts --variant=source-backend --trials=3`, which starts
  `src/server/server.ts` on a free loopback port and reads readiness (first successful `GET /`) and external process RSS
  after a 1 s warm-up.
- Baseline: `main` at `aa02c370`. After: the PR branch at `88ad9e02` (code identical to `51baf444` plus the type-only
  change in `88ad9e02`).
- Five alternating rounds, main then branch, three trials each, 15 samples per revision. All runs were taken while
  holding `/var/tmp/agents/iglo-monitor-verify.lock`, so other verify runs on the host did not overlap them.
- Raw rows: [issue-97-clear-socket-handler-startup.ndjson](./issue-97-clear-socket-handler-startup.ndjson).

## Results

| Revision            | Readiness median (min–max) | Ready RSS median (min–max) | Forced kills |
| ------------------- | -------------------------- | -------------------------- | ------------ |
| `main` (`aa02c370`) | 103 ms (102–163)           | 49,060 KB (48,164–50,324)  | 0 of 15      |
| branch (`88ad9e02`) | 103 ms (101–155)           | 49,160 KB (48,180–50,824)  | 0 of 15      |

Delta: readiness median 0.0%; RSS median +100 KB (+0.20%).

## Reading

The difference is within noise. Both revisions show the same readiness outliers (154–163 ms in some rounds), and the RSS
ranges overlap almost completely. The extraction adds no work on the startup path. The handlers still register once per
connection, as before.

PR #68 recorded its stack-level numbers (+3.46% startup, +0.11% RSS, both called noise) on a different host, so they are
not comparable with this report. This report covers only PR #65.
