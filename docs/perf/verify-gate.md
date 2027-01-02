# How long the gate takes

Measured on 2027-01-02. The budget is 10 minutes each for `scripts/verify --full`, a CI run on `main` and a release build.

## Why it got slow

The gate is bound by CPU time, not by waiting. Between 2026-12-22 and 2026-12-26 the browser tests grew from 43 to 195 declarations (231 tests), and the backend and contract tests grew too. The browser tests are half of the CPU time of the gate, about 5 CPU seconds each. The shards were even, and no single file or real wait stood out: a test that takes 5 s alone takes 25 s when 30 processes want 6 CPU threads.

## Full gate on a host with 6 CPU threads

Other work kept the load average at 8 to 10 before each run, so compare the CPU seconds rather than the wall time.

| Job                          | Before: wall | Before: CPU | After: wall | After: CPU |
| ---------------------------- | -----------: | ----------: | ----------: | ---------: |
| lint, typecheck, ratchet     |         47 s |             |        27 s |            |
| build                        |         50 s |             |        52 s |      146 s |
| Effect check                 |        124 s |       135 s |       160 s |      138 s |
| backend                      |        280 s |       675 s |       302 s |      676 s |
| end-to-end                   |        484 s |      1230 s |       432 s |     1087 s |
| compiled binary              |        174 s |       186 s |       182 s |      189 s |
| rate limits (source, binary) |              |             |        24 s |            |
| **whole gate**               |   **582 s**¹ |  **2439 s** |   **509 s** | **2364 s** |

¹ The run ended before the rate-limit tests, because the host had no `ping`. They add about 24 s.

What changed: the build runs next to lint and typecheck instead of after them, a host with 6 threads gets 4 shards instead of 3, and the app has no blur behind its dialogs any more. The numbers above are from a run that turned that blur off in the browser tests only; the app removed it for everyone right after.

## What to know before changing it

- Chromium draws without a GPU in the tests. The blur behind an open dialog was half of the CPU time of its compositor, about 20% of a test that opens dialogs. That is one more reason for the rule in `AGENTS.md` against blur. `blur(0px)` saves nothing. Check `backdrop-filter` and large animated effects first if browser tests get slower.
- These made no measurable difference: turning off the traces, which have no snapshots, and `--disable-gpu`.
- The fixed waits in the browser tests prove that something does not happen. They are about 20 s in all shards together.
- Measure CPU seconds per job with a cgroup per job (`cpu.stat`); wall time on a shared host mostly shows what else runs there.
- Check the Bun version that the gate prints. A run that had picked up Bun 1.4.5 failed in about 20 tests that passed in the next one with 1.5.0, and it looked like load.

## Release build

`release.yml` started by hand builds and smoke-tests all three binaries without publishing: 84 s in total on 2027-01-02 (x64 75 s, x64 musl 62 s, arm64 61 s). The last release, v1.0.0-beta.7, took 103 s with publishing.
